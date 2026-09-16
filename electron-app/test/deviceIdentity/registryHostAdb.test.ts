/**
 * T2-adb-rescan：registryHost 接线测试（启动接管 → 首帧顺序 → 自动 rescan →
 * 守卫/冷却 → UI 诊断快照）。
 *
 * 零真机：discovery（假 vi.fn）/ repository（T2 同款临时库）/ serverControl
 * （假 exec + probePort，绝不碰真 adb 与真端口）全注入。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-identity-host-adb-test-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

import { setTestDbPath, openDb } from '../../src/db/connection.js';
import * as repository from '../../src/deviceIdentity/deviceRepository.js';
import {
  initRegistryHost,
  resetRegistryHostForTest,
  whenRegistryHostStarted,
  manualRescanAdb,
  getAdbDiagnostic,
  isAdbServerOwnedByApp,
} from '../../src/deviceIdentity/registryHost';
import type {
  FingerprintResult,
  ListMdnsResult,
  ListTransportsResult,
} from '../../src/deviceIdentity/adbDiscovery';
import type { AdbDiscovery } from '../../src/deviceIdentity/adbDiscovery';
import type { RawMdnsService, RawTransport } from '../../src/deviceIdentity/adbParsers';
import type { RunAdbCommandResult } from '../../src/adb.js';
import type { AdbRunner } from '../../src/deviceIdentity/adbDiscovery';

setTestDbPath(path.join(tmpDir, 'android_monitor.db'));

// @ts-expect-error TS7016 database.js 无类型声明
const dbMod: { initDb: () => void } = await import('../../src/database.js');

beforeAll(() => {
  dbMod.initDb();
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function resetTables() {
  const db = openDb();
  db.exec('DELETE FROM device_sync_state; DELETE FROM device_transports; DELETE FROM devices;');
  db.close();
}

// ---------------------------------------------------------------------------
// 假件
// ---------------------------------------------------------------------------

interface FakeEnv {
  discovery: AdbDiscovery;
  serverCalls: Array<{ args: string[]; timeout?: number }>;
  /** server 命令假执行器（记录调用；返回值由 script 决定） */
  exec: AdbRunner;
  script: RunAdbCommandResult | ((args: string[]) => RunAdbCommandResult);
}

function makeEnv(): FakeEnv {
  const transports: RawTransport[] = [];
  const services: RawMdnsService[] = [];
  const serverCalls: FakeEnv['serverCalls'] = [];
  const OK_LIST: ListTransportsResult = { ok: true, transports: [], reason: null };
  const OK_MDNS: ListMdnsResult = { ok: true, services: [], reason: null };
  const env: FakeEnv = {
    discovery: {
      listRawTransports: vi.fn(async (): Promise<ListTransportsResult> => ({ ...OK_LIST, transports })),
      listMdnsServices: vi.fn(async (): Promise<ListMdnsResult> => ({ ...OK_MDNS, services })),
      readFingerprint: vi.fn(async (): Promise<FingerprintResult> => ({
        ok: false,
        fingerprint: null,
        reason: 'not-ready',
      })),
    },
    serverCalls,
    script: { success: true, output: '* daemon started successfully *' },
    exec: async (args: string[], options?: { timeout?: number }): Promise<RunAdbCommandResult> => {
      serverCalls.push({ args, timeout: options?.timeout });
      return typeof env.script === 'function' ? env.script(args) : env.script;
    },
  };
  return env;
}

/** 等 tracker 的 fire-and-forget rescan 链落定（多轮微任务 + 真实 adb 假 promise） */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

// ---------------------------------------------------------------------------

describe('T2 registryHost：启动接管 / 自动 rescan / 守卫 / 诊断', () => {
  beforeEach(() => {
    resetTables();
    resetRegistryHostForTest();
  });

  it('接管成功（端口未监听）⇒ start-server 先行且 10s 预算；归属=true 落盘；随后首帧 tick 用 10s 发现预算', async () => {
    const env = makeEnv();
    const persisted: boolean[] = [];
    initRegistryHost(undefined, {
      discovery: env.discovery,
      repository,
      persistOwnership: (v) => persisted.push(v),
      serverControl: { exec: env.exec, probePort: async () => false },
    });
    await whenRegistryHostStarted();
    expect(env.serverCalls[0].args).toEqual(['start-server']);
    expect(env.serverCalls[0].timeout).toBe(10);
    expect(persisted).toEqual([true]);
    expect(isAdbServerOwnedByApp()).toBe(true);
    expect(getAdbDiagnostic()).toBeNull(); // 接管成功无诊断
    // 首帧 tick 已在 start 内发起：合流 await 即可，且发现预算 10s
    const registry = initRegistryHost(); // 幂等拿回同一实例
    await registry.tick();
    const calls = (env.discovery.listRawTransports as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls[0][0]).toBe(10_000);
  });

  it('接管失败 ⇒ 降级继续轮询（registry 仍启动）+ 诊断透出 timeout，devicesOk tick 后清除', async () => {
    const env = makeEnv();
    env.script = { success: false, output: 'Command timeout' };
    initRegistryHost(undefined, {
      discovery: env.discovery,
      repository,
      serverControl: { exec: env.exec, probePort: async () => true }, // 端口在监听但命令超时
    });
    await whenRegistryHostStarted();
    const diag = getAdbDiagnostic();
    expect(diag).toMatchObject({ level: 'error', reason: 'timeout' });
    // registry 已启动并打了首帧（降级为现状：轮询继续）
    const registry = initRegistryHost();
    await registry.tick();
    expect((env.discovery.listRawTransports as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(1);
    // 一次成功的 devices tick（空表成功）清除接管失败诊断，转入空表计数（streak 1~2 < 3 不报）
    expect(getAdbDiagnostic()).toBeNull();
  });

  it('连续 6 个全空 tick ⇒ 自动 rescan 恰好一次（kill-server 3s + start-server 10s + 立即 tick）；冷却内不循环', async () => {
    const env = makeEnv();
    initRegistryHost(undefined, {
      discovery: env.discovery,
      repository,
      serverControl: { exec: env.exec, probePort: async () => true },
    });
    const registry = initRegistryHost();
    await whenRegistryHostStarted();
    env.serverCalls.length = 0; // 只看接管之后的 rescan 调用
    // 首帧在途；await tick() 合流等其落定计观测 #1，共需 6 次完整落定
    for (let i = 0; i < 6; i++) {
      await registry.tick();
      await settle();
    }
    const kill = env.serverCalls.find((c) => c.args[0] === 'kill-server');
    const start = env.serverCalls.find((c) => c.args[0] === 'start-server');
    expect(kill?.timeout).toBe(3);
    expect(start?.timeout).toBe(10);
    // rescan 后的立即 tick（10s 发现预算）已发生
    const listCalls = (env.discovery.listRawTransports as ReturnType<typeof vi.fn>).mock.calls;
    expect(listCalls[listCalls.length - 1][0]).toBe(10_000);
    // 冷却内再灌 10 个空 tick：不循环
    const killCountAfter = env.serverCalls.filter((c) => c.args[0] === 'kill-server').length;
    for (let i = 0; i < 10; i++) {
      await registry.tick();
      await settle();
    }
    expect(env.serverCalls.filter((c) => c.args[0] === 'kill-server').length).toBe(killCountAfter);
  });

  it('守卫活跃（录音进行中）⇒ 达阈值不触发', async () => {
    const env = makeEnv();
    initRegistryHost(undefined, {
      discovery: env.discovery,
      repository,
      guards: () => ({ recordingActive: true, syncActive: false }),
      serverControl: { exec: env.exec, probePort: async () => true },
    });
    const registry = initRegistryHost();
    await whenRegistryHostStarted();
    env.serverCalls.length = 0;
    for (let i = 0; i < 12; i++) {
      await registry.tick();
      await settle();
    }
    expect(env.serverCalls.filter((c) => c.args[0] === 'kill-server')).toHaveLength(0);
  });

  it('手动 rescan：守卫同样拦（blocked 结果），放行后执行并回灌冷却；诊断空表在 streak≥3 时 warn', async () => {
    const env = makeEnv();
    let guards = { recordingActive: false, syncActive: false };
    initRegistryHost(undefined, {
      discovery: env.discovery,
      repository,
      guards: () => guards,
      serverControl: { exec: env.exec, probePort: async () => true },
    });
    const registry = initRegistryHost();
    await whenRegistryHostStarted();
    // 诊断空表阈值：3 次完整落定的空 tick（含与首帧合流那次）⇒ warn empty
    for (let i = 0; i < 3; i++) await registry.tick();
    expect(getAdbDiagnostic()).toMatchObject({ level: 'warn', reason: 'empty', ownedByApp: false });
    env.serverCalls.length = 0;
    // 守卫拦
    guards = { recordingActive: true, syncActive: true };
    const blocked = await manualRescanAdb();
    expect(blocked).toMatchObject({ ok: false, blocked: true, blockedBy: 'both' });
    expect(env.serverCalls.filter((c) => c.args[0] === 'kill-server')).toHaveLength(0);
    // 放行 ⇒ kill+start+tick
    guards = { recordingActive: false, syncActive: false };
    const res = await manualRescanAdb();
    expect(res.ok).toBe(true);
    expect(env.serverCalls.map((c) => c.args[0])).toEqual(['kill-server', 'start-server']);
    expect(isAdbServerOwnedByApp()).toBe(true); // 重启后的 server 归本应用
    // 手动回灌冷却：自动路径不再立刻补触发
    env.serverCalls.length = 0;
    for (let i = 0; i < 6; i++) {
      await registry.tick();
      await settle();
    }
    expect(env.serverCalls.filter((c) => c.args[0] === 'kill-server')).toHaveLength(0);
  });
});
