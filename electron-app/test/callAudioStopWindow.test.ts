/**
 * 方案 C（2026-10-19 无线稳定性评审）：scrcpy 采集停止的优雅关闭窗口按 transport 形态差异化。
 *
 * 评审发现：无线链路上 scrcpy 优雅收尾（stdin 'q' / taskkill WM_CLOSE → ffmpeg 回填
 * WAV 尾长度字段）走 TCP 往返，RTT P95 可达 1500–2000ms，固定 1500ms 窗口常在回填
 * 完成前就走到强杀分支 ⇒ header 未回填（真机 ENOENT/坏件面）。修复：无线默认 3000ms，
 * USB 维持 1500ms 零变更。
 *
 * 钉三件事：
 *  1. isWirelessSerial 形态判定表驱动（纯函数）；
 *  2. A/C 两出处对齐表：isWirelessSerial ⇔ adb.getHealthCheckTimeoutMs > 1s
 *     （跨 JS/TS 语言层有意不互相 import，同规则靠本表防「改一处忘另一处」）；
 *  3. stopCapture 默认窗口：USB 1500ms（零回归钉）／无线 3000ms（1500ms 处**不得**
 *     触发——那正是被修掉的误杀点）；显式 opts.gracefulMs 永远优先于形态默认。
 *
 * 零设备零 spawn：registerChild 注入假 child（close 永不触发，让两段窗口都走满），
 * runner 全 mock（taskkill 与设备侧 adb 扫描都记账）。差一钉纪律：budget−1 不发、+1 才发。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ChildProcess } from 'node:child_process';
import {
  isWirelessSerial,
  registerChild,
  stopCapture,
  killAllLiveChildren,
  type CaptureSession,
  type StopResult,
} from '../src/callAudio/scrcpyRunner';

// 方案 A 预算出处（adb.js 真实模块：vitest 环境无 process.resourcesPath ⇒ 不预热、零 spawn）
const { getHealthCheckTimeoutMs } = await import('../src/adb.js');
const budgetOf = getHealthCheckTimeoutMs as (serial: string | null | undefined) => number;

/* ============================ serial 形态表（三处钉共用同一份样本） ============================ */

const SERIAL_SHAPES: Array<{ label: string; serial: string; wireless: boolean }> = [
  { label: 'USB 序列号', serial: 'R5CN90784DH', wireless: false },
  { label: 'emulator 形态（非 IP 带冒号）', serial: 'emulator-5554', wireless: false },
  { label: '裸 IP 无端口', serial: '192.168.100.175', wireless: false },
  { label: '主机名:端口（非四段纯数字）', serial: 'phone.local:5555', wireless: false },
  { label: '端口非数字', serial: '192.168.100.175:http', wireless: false },
  { label: 'IP:port', serial: '192.168.100.175:43013', wireless: true },
  { label: 'mDNS 服务名', serial: 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp', wireless: true },
  {
    label: 'mDNS 带 DNS 根点（T11-A FQDN 形态，子串判定不误伤）',
    serial: 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp.',
    wireless: true,
  },
];

describe('方案 C isWirelessSerial（形态判定，纯函数零 IO）', () => {
  for (const s of SERIAL_SHAPES) {
    it(`${s.label} ⇒ ${s.wireless ? '无线档' : 'USB 档'}`, () => {
      expect(isWirelessSerial(s.serial)).toBe(s.wireless);
    });
  }
  it('空串 ⇒ false（防御：未知形态不放宽窗口）', () => {
    expect(isWirelessSerial('')).toBe(false);
  });
});

describe('A/C 两出处对齐表（isWirelessSerial ⇔ 探活预算>1s，防「改一处忘另一处」）', () => {
  for (const s of SERIAL_SHAPES) {
    it(`${s.label}`, () => {
      expect(isWirelessSerial(s.serial)).toBe(budgetOf(s.serial) > 1000);
    });
  }
});

/* ==================== stopCapture 默认优雅窗口（fake timers 量 taskkill 落点） ==================== */

function makeFakeChild(): { child: ChildProcess; killCalls: () => number } {
  const handlers = new Map<string, Array<(...a: unknown[]) => void>>();
  let kills = 0;
  const child = {
    once: (ev: string, cb: (...a: unknown[]) => void) => {
      const l = handlers.get(ev) ?? [];
      l.push(cb);
      handlers.set(ev, l);
    },
    stdin: { write: () => true, end: () => true },
    kill: () => {
      kills += 1;
      return true;
    },
  } as unknown as ChildProcess;
  return { child, killCalls: () => kills };
}

function sessionFor(serial: string, pid: number): CaptureSession {
  return {
    serial,
    scid: '00000000',
    pid,
    outPath: 'C:/recordings/x.wav',
    source: 'voice-call',
    kind: 'capture',
    startedAt: 1,
    conflictSuspect: false,
    foreignDeviceServers: [],
    foreignDevicePids: [],
    deviceScid: null,
    devicePids: [],
    externalPcPids: [],
  };
}

/** runner 全 mock：taskkill / 设备侧扫描一律 code 0 空输出；按 cmd 记 taskkill 次数 */
function makeRunner(): {
  runner: (cmd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
  taskkillCalls: () => number;
} {
  const cmds: string[] = [];
  const runner = async (cmd: string, _args: string[]) => {
    cmds.push(cmd);
    return { code: 0, stdout: '', stderr: '' };
  };
  return { runner, taskkillCalls: () => cmds.filter((c) => c === 'taskkill').length };
}

let pidSeq = 410_000;

afterEach(() => {
  killAllLiveChildren();
  vi.useRealTimers();
});

/** 起一路 stop：假 child 注册进 liveChildren，runner 注入；返回测量句柄 */
function startStop(serial: string, extraOpts?: { gracefulMs?: number }) {
  vi.useFakeTimers();
  const pid = ++pidSeq;
  const { child, killCalls } = makeFakeChild();
  registerChild(pid, child);
  const { runner, taskkillCalls } = makeRunner();
  const p: Promise<StopResult> = stopCapture(sessionFor(serial, pid), {
    runner,
    ...(extraOpts ?? {}),
  });
  return { p, taskkillCalls, killCalls };
}

/** 收尾：第二段窗口同样走满 ⇒ 强杀兜底 + 设备侧扫描，promise 正常闭合 */
async function finish(stop: ReturnType<typeof startStop>): Promise<StopResult> {
  await vi.runAllTimersAsync();
  const res = await stop.p;
  expect(res.graceful).toBe(false); // 假 child 永不自己 close：两段窗口都超时
  expect(res.exitedEarly).toBeUndefined(); // 叫停时进程在册，不是半路自死
  expect(res.killedDevicePids).toEqual([]);
  expect(res.untouchedDevicePids).toEqual([]);
  return res;
}

describe('方案 C stopCapture 默认优雅窗口', () => {
  it('USB serial 仍在 1500ms 触发 taskkill（零回归钉：旧值一字不动）', async () => {
    const stop = startStop('R5CN90784DH');
    await vi.advanceTimersByTimeAsync(1499);
    expect(stop.taskkillCalls()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(stop.taskkillCalls()).toBe(1);
    const res = await finish(stop);
    expect(res.graceful).toBe(false);
    expect(stop.killCalls()).toBe(1); // 第二段窗口超时后强杀兜底恰好一次
  });

  it('IP:port：旧 1500ms 处**不得**触发（正是被修掉的误杀点），3000ms 整才触发', async () => {
    const stop = startStop('192.168.100.175:43013');
    await vi.advanceTimersByTimeAsync(1500);
    expect(stop.taskkillCalls()).toBe(0);
    await vi.advanceTimersByTimeAsync(1499);
    expect(stop.taskkillCalls()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(stop.taskkillCalls()).toBe(1);
    await finish(stop);
    expect(stop.killCalls()).toBe(1);
  });

  it('mDNS 服务名同样 3000ms', async () => {
    const stop = startStop('adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp');
    await vi.advanceTimersByTimeAsync(2999);
    expect(stop.taskkillCalls()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(stop.taskkillCalls()).toBe(1);
    await finish(stop);
  });

  it('mDNS 带 DNS 根点（T11-A FQDN 持久化形态）也按无线 3000ms', async () => {
    const stop = startStop('adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp.');
    await vi.advanceTimersByTimeAsync(2999);
    expect(stop.taskkillCalls()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(stop.taskkillCalls()).toBe(1);
    await finish(stop);
  });

  it('显式 opts.gracefulMs 永远优先于形态默认（无线 serial + 指定 700ms）', async () => {
    const stop = startStop('192.168.100.175:43013', { gracefulMs: 700 });
    await vi.advanceTimersByTimeAsync(699);
    expect(stop.taskkillCalls()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(stop.taskkillCalls()).toBe(1); // 若 3000 默认生效，此刻应为 0
    await finish(stop);
  });

  it('进程在册但从不 close 的极端：两窗各走满也只 taskkill 一次、kill 一次（不重试风暴）', async () => {
    const stop = startStop('192.168.100.175:43013');
    await vi.runAllTimersAsync();
    const res = await stop.p;
    expect(stop.taskkillCalls()).toBe(1);
    expect(stop.killCalls()).toBe(1);
    expect(res.graceful).toBe(false);
  });
});
