/**
 * T6：registryHost 生产接线 health 判死的 host 级注入测试（零真机）。
 *
 * 补的是交接文档 §7「health×3 判死空转」技术债的**接线证明**：
 *  - 缺省（不传 adapters.health）时 registry 用的就是 adb.pingAdbDevice
 *    （adb.js 模块 mock 钉调用，不 spawn 真 adb）；显式 null 回到旧语义；
 *  - 首选路连续 3 次 false → 判死换热备（registry tick 5s ⇒ 约 15s 内换路）；
 *  - 报障死锁场景：坏无线在“无热备”期攒满 failures 后，USB 出现/偏好换回
 *    必须能抢占（T6 删去 branch2 currentDead 死护栏的回归钉）；
 *  - 判死路恢复（ping 转 true）后计数清零、可再被选中；
 *  - 冻结期不切只记 pending；
 *  - health 抛异常按失败计，tick 不炸。
 *
 * 夹具与 registryHostAdb.test.ts 同款：electron mock → 临时库 + 真
 * deviceRepository + 假 discovery + 假 serverControl；health 用可编排假函数。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-registry-health-test-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

// adb.js 整体 mock：既拦住“缺省 health=pingAdbDevice”路径的真实 spawn，
// 也让 adbDiscovery 即便被间接加载也碰不到真 adb（registryHost 顶层 import
// pingAdbDevice 走的就是这个 mock，缺省接线断言直接看它的调用记录）。
const adbMock = vi.hoisted(() => ({
  pingAdbDevice: vi.fn(async (_serial: string): Promise<boolean> => true),
}));
vi.mock('../../src/adb.js', () => ({
  runAdbCommand: vi.fn(async () => ({ success: false, output: 'test: real adb must not run' })),
  runAdbExecOut: vi.fn(async () => ({ success: false, data: null })),
  pingAdbDevice: adbMock.pingAdbDevice,
  getAdbDevices: vi.fn(async () => ({})),
  pairDevice: vi.fn(),
  connectDevice: vi.fn(),
  disconnectDevice: vi.fn(),
  getDevicePhoneNumber: vi.fn(async () => ''),
}));

import { setTestDbPath, openDb } from '../../src/db/connection.js';
import * as repository from '../../src/deviceIdentity/deviceRepository.js';
import {
  initRegistryHost,
  resetRegistryHostForTest,
  whenRegistryHostStarted,
} from '../../src/deviceIdentity/registryHost';
import type { TransportRegistry, HealthChecker, RegistryEvent } from '../../src/deviceIdentity/transportRegistry';
import type {
  AdbDiscovery,
  FingerprintResult,
  ListMdnsResult,
  ListTransportsResult,
} from '../../src/deviceIdentity/adbDiscovery';
import type { RawMdnsService, RawTransport } from '../../src/deviceIdentity/adbParsers';
import type { RunAdbCommandResult } from '../../src/adb.js';
import type { DeviceFingerprint } from '../../src/deviceIdentity/identity';

// @ts-expect-error TS7016 database.js 无类型声明
const dbMod: { initDb: () => void } = await import('../../src/database.js');

setTestDbPath(path.join(tmpDir, 'android_monitor.db'));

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
// 夹具
// ---------------------------------------------------------------------------

const CANON_A = 'android:R5CN90784DH';
const USB_A = 'R5CN90784DH';
const IP_A1 = '192.168.100.175:43013';

const FP_A: DeviceFingerprint = {
  serialno: USB_A,
  bootSerialno: USB_A,
  manufacturer: 'samsung',
  model: 'SM-G9880',
  androidId: 'c2b1b4a5f3407f29',
};

function raw(serial: string): RawTransport {
  return { serial, state: 'device' };
}

interface HostEnv {
  registry: TransportRegistry;
  events: RegistryEvent[];
  setTransports: (list: RawTransport[]) => void;
  tick: () => Promise<import('../../src/deviceIdentity/transportRegistry').TickResult>;
  activeSerial: () => string | null;
}

async function makeHost(health: HealthChecker | null | undefined): Promise<HostEnv> {
  let transports: RawTransport[] = [];
  const OK_LIST: ListTransportsResult = { ok: true, transports: [], reason: null };
  const OK_MDNS: ListMdnsResult = { ok: true, services: [], reason: null };
  const discovery: AdbDiscovery = {
    listRawTransports: vi.fn(async (): Promise<ListTransportsResult> => ({
      ...OK_LIST,
      transports,
    })),
    listMdnsServices: vi.fn(async (): Promise<ListMdnsResult> => ({ ...OK_MDNS, services: [] as RawMdnsService[] })),
    readFingerprint: vi.fn(async (serial: string): Promise<FingerprintResult> =>
      serial === USB_A || serial === IP_A1
        ? { ok: true, fingerprint: FP_A, reason: null }
        : { ok: false, fingerprint: null, reason: 'timeout' },
    ),
  };
  const exec = async (): Promise<RunAdbCommandResult> => ({
    success: true,
    output: 'Android Debug Bridge version 1.0.41',
  });
  const events: RegistryEvent[] = [];
  const registry = initRegistryHost((_channel, payload) => events.push(payload as RegistryEvent), {
    discovery,
    repository,
    health,
    serverControl: { exec, probePort: async () => true },
  });
  await whenRegistryHostStarted();
  // 吸收 start() 立即打出的首帧 tick（此刻 transports 还空）：若不合流吸收，
  // 测试的第一次 tick() 会撞上在途闩拿到空表结果，计数时序整体漂移。
  await registry.tick();
  events.length = 0;
  return {
    registry,
    events,
    setTransports: (list) => {
      transports = list;
    },
    tick: () => registry.tick(),
    activeSerial: () => registry.listPhysicalDevices()[0]?.activeTransportSerial ?? null,
  };
}

/** 判死健康假件：deadSet 里的 serial 返回 false（可中途翻转模拟恢复） */
function makeHealth(deadSet: Set<string>, opts: { throwOnFail?: boolean } = {}): HealthChecker & {
  calls: string[];
} {
  const fn = (async (serial: string): Promise<boolean> => {
    fn.calls.push(serial);
    if (!deadSet.has(serial)) return true;
    if (opts.throwOnFail) throw new Error(`health boom for ${serial}`);
    return false;
  }) as HealthChecker & { calls: string[] };
  fn.calls = [];
  return fn;
}

beforeEach(() => {
  resetTables();
  resetRegistryHostForTest();
  adbMock.pingAdbDevice.mockClear();
});

// ---------------------------------------------------------------------------

describe('T6 registryHost：health 判死接线', () => {
  it('缺省接线：不传 health ⇒ registry 用 adb.pingAdbDevice 探活（不再“在线即健康”）', async () => {
    const h = await makeHost(undefined);
    h.setTransports([raw(USB_A)]);
    await h.tick(); // 首 tick：current null → 直接选出，不探活
    expect(h.activeSerial()).toBe(USB_A);
    expect(adbMock.pingAdbDevice).not.toHaveBeenCalled();
    await h.tick(); // 第二 tick：current===preferred → 探一次
    expect(adbMock.pingAdbDevice).toHaveBeenCalledTimes(1);
    expect(adbMock.pingAdbDevice).toHaveBeenCalledWith(USB_A);
    expect(h.activeSerial()).toBe(USB_A);
  });

  it('adapters.health = null ⇒ 回到“在线即健康”旧语义（坏路永不判死，也不 ping）', async () => {
    const h = await makeHost(null);
    h.setTransports([raw(USB_A)]);
    for (let i = 0; i < 5; i++) await h.tick();
    expect(adbMock.pingAdbDevice).not.toHaveBeenCalled();
    expect(h.activeSerial()).toBe(USB_A);
  });

  it('首选路连续 3 次 health false ⇒ 判死换热备（第 1/2 次不切），并转发 transport-changed', async () => {
    const dead = new Set<string>([USB_A]);
    const health = makeHealth(dead);
    const h = await makeHost(health);
    h.setTransports([raw(USB_A), raw(IP_A1)]);

    await h.tick(); // 选出 active=USB（无 current，不探活）
    expect(h.activeSerial()).toBe(USB_A);

    h.events.length = 0;
    await h.tick(); // false #1
    expect(h.activeSerial()).toBe(USB_A);
    await h.tick(); // false #2
    expect(h.activeSerial()).toBe(USB_A);
    expect(h.events.map((e) => e.type)).not.toContain('transport-changed');

    await h.tick(); // false #3 → 判死切热备
    expect(h.activeSerial()).toBe(IP_A1);
    const changed = h.events.filter((e) => e.type === 'transport-changed');
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({
      canonicalId: CANON_A,
      activeTransportSerial: IP_A1,
      previousTransportSerial: USB_A,
    });
    // tick 本体始终可信（health 失败不算 tick 错误）
  });

  it('报障场景（真机 2026-09-16）：坏无线“无热备”攒满判死计数后，USB 出现必须抢占（不再钉死坏路）', async () => {
    const dead = new Set<string>([IP_A1]);
    const health = makeHealth(dead);
    const h = await makeHost(health);
    // 起态：只有无线在线（选路切过去的 Wi-Fi，adbd 实际不响应）
    h.setTransports([raw(IP_A1)]);
    await h.tick(); // active=IP_A1
    expect(h.activeSerial()).toBe(IP_A1);
    for (let i = 0; i < 3; i++) await h.tick(); // failures 1→3（无热备不切，计数保留）
    expect(h.activeSerial()).toBe(IP_A1);

    // 用户换回 USB 优先/插上 USB：高优且健康的 USB 必须一步抢占
    h.events.length = 0;
    h.setTransports([raw(USB_A), raw(IP_A1)]);
    const r = await h.tick();
    expect(r.ok).toBe(true);
    expect(h.activeSerial()).toBe(USB_A); // ← T6 前的 currentDead 护栏会卡在这里
    expect(h.events.map((e) => e.type)).toContain('transport-changed');
  });

  it('坏路恢复（health 转 true）后计数清零、下次偏好可再选中它', async () => {
    const dead = new Set<string>([USB_A]);
    const health = makeHealth(dead);
    const h = await makeHost(health);
    h.setTransports([raw(USB_A), raw(IP_A1)]);
    await h.tick(); // active=USB_A
    for (let i = 0; i < 3; i++) await h.tick(); // 判死 → 切 IP_A1
    expect(h.activeSerial()).toBe(IP_A1);

    dead.clear(); // 坏路恢复
    await h.tick(); // preferred=USB ping true → D1 抢占回 USB
    expect(h.activeSerial()).toBe(USB_A);
  });

  it('冻结期连续判死也不切，只记 pending；解冻后下次 tick 补切', async () => {
    const dead = new Set<string>([USB_A]);
    const health = makeHealth(dead);
    const h = await makeHost(health);
    h.setTransports([raw(USB_A), raw(IP_A1)]);
    await h.tick(); // active=USB_A（冻结前选定）

    expect(h.registry.setFrozen(CANON_A, true)).toBe(false);
    h.events.length = 0;
    for (let i = 0; i < 4; i++) await h.tick(); // 含越过阈值的 tick
    expect(h.activeSerial()).toBe(USB_A); // 冻结语义不变
    expect(h.events.map((e) => e.type)).not.toContain('transport-changed');

    const hadPending = h.registry.setFrozen(CANON_A, false);
    expect(hadPending).toBe(true);
    h.events.length = 0;
    await h.tick(); // 解冻补切
    expect(h.activeSerial()).toBe(IP_A1);
    expect(h.events.map((e) => e.type)).toContain('transport-changed');
  });

  it('health 抛异常 ⇒ 按失败计不炸 tick（3 次后同样判死换路）', async () => {
    const dead = new Set<string>([USB_A]);
    const health = makeHealth(dead, { throwOnFail: true });
    const h = await makeHost(health);
    h.setTransports([raw(USB_A), raw(IP_A1)]);
    await h.tick();
    expect(h.activeSerial()).toBe(USB_A);
    for (let i = 0; i < 2; i++) {
      const r = await h.tick(); // throw #1/#2 → 计数、留在 USB
      expect(r.ok).toBe(true);
      expect(r.errors.filter((e) => e.includes('选路'))).toHaveLength(0);
    }
    const r3 = await h.tick(); // throw #3 → 判死换热备
    expect(r3.ok).toBe(true);
    expect(h.activeSerial()).toBe(IP_A1);
  });
});
