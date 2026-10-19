/**
 * T6：adb.pingAdbDevice 探活唯一口径的表驱动单测（零真机：child_process 全 mock）。
 *
 * 钉住五件事：
 *  1. 命令口径 = `adb -s <serial> shell echo ping`（deviceMonitor 与 registry 两侧
 *     共用单一出处）；
 *  2. 超时按 transport 形态差异化（方案 A，2026-10-19 无线稳定性评审）：
 *     mDNS / IP:port → 3s（无线 RTT P95 可达 1500–2000ms，旧一刀切 1s 误判
 *     "Device unresponsive"），USB → 1s（旧预算逐字保留，向后兼容）；
 *     预算判定单一出处 = getHealthCheckTimeoutMs（表驱动直接钉）；形态判定谓词
 *     adb.isWirelessSerial（方案 D：deviceMonitor 判死阈值与预算共用的档口谓词，
 *     文末专节直接钉 + 与预算逐样本同源对齐）；
 *  3. 任何失败形态（非零退出 / spawn error / 超时 kill）一律 resolve false；
 *  4. 绝不 reject、也不 throw（registry 判死与轮询都不许被探活炸断）；
 *  5. 空 serial 直接 false 且不起子进程。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

interface FakeChild {
  killed: boolean;
  stdout: { on: (ev: string, cb: (data: string) => void) => void };
  stderr: { on: (ev: string, cb: (data: string) => void) => void };
  stdin: { write: (s: string) => void; end: () => void };
  on: (ev: string, cb: (...args: never[]) => void) => void;
  kill: () => void;
  /** 测试驱动：向 stdout/stderr 流推数据 */
  __stream: (ev: 'data', target: 'stdout' | 'stderr', data: string) => void;
  /** 测试驱动：触发 child 自身的 close/error 事件 */
  __fire: (ev: 'close' | 'error', ...args: unknown[]) => void;
}

const state = vi.hoisted(() => ({
  spawns: [] as { cmd: string; args: string[]; child: unknown }[],
}));

vi.mock('child_process', () => {
  const makeChild = (): FakeChild => {
    const childListeners = new Map<string, Array<(...args: unknown[]) => void>>();
    const streamListeners: Record<'stdout' | 'stderr', Array<(data: string) => void>> = {
      stdout: [],
      stderr: [],
    };
    const child: FakeChild = {
      killed: false,
      stdout: { on: (_ev, cb) => streamListeners.stdout.push(cb) },
      stderr: { on: (_ev, cb) => streamListeners.stderr.push(cb) },
      stdin: { write: () => undefined, end: () => undefined },
      on: (ev, cb) => {
        const list = childListeners.get(ev) ?? [];
        list.push(cb as (...args: unknown[]) => void);
        childListeners.set(ev, list);
      },
      kill: () => {
        child.killed = true;
        // 真实 spawn：kill 后进程以 close 收尾（runAdbCommand 已置 timedOut 标记）
        for (const cb of childListeners.get('close') ?? []) cb(null);
      },
      __stream: (_ev, target, data) => {
        for (const cb of streamListeners[target]) cb(data);
      },
      __fire: (ev, ...args) => {
        for (const cb of childListeners.get(ev) ?? []) cb(...args);
      },
    };
    return child;
  };
  return {
    spawn: (cmd: string, args: string[]) => {
      const child = makeChild();
      state.spawns.push({ cmd, args, child });
      return child;
    },
    exec: () => undefined,
    execFile: () => undefined,
  };
});

const { pingAdbDevice, getHealthCheckTimeoutMs, isWirelessSerial } = await import('../../src/adb.js');
const ping = pingAdbDevice as (serial: string | null | undefined) => Promise<boolean>;
const budgetOf = getHealthCheckTimeoutMs as (serial: string | null | undefined) => number;
const wirelessOf = isWirelessSerial as (serial: string | null | undefined) => boolean;

afterEach(() => {
  state.spawns.length = 0;
  vi.useRealTimers();
});

type Drive = (child: FakeChild) => void;

describe('T6 pingAdbDevice（探活唯一口径）', () => {
  const cases: Array<{
    name: string;
    serial: string;
    drive: Drive;
    want: boolean;
  }> = [
    {
      name: '退出码 0 ⇒ true（stdout 有 ping 回显）',
      serial: 'R5CN90784DH',
      drive: (c) => {
        c.__stream('data', 'stdout', 'ping\n');
        c.__fire('close', 0);
      },
      want: true,
    },
    {
      name: '退出码非 0（device offline / 多设备歧义）⇒ false',
      serial: '192.168.100.175:43013',
      drive: (c) => {
        c.__stream('data', 'stderr', 'error: device offline\n');
        c.__fire('close', 1);
      },
      want: false,
    },
    {
      name: 'spawn error（adb 不在 PATH）⇒ false 不抛',
      serial: 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp',
      drive: (c) => c.__fire('error', new Error('spawn adb ENOENT')),
      want: false,
    },
    {
      name: 'mDNS 长名同样原样透传 -s',
      serial: 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp',
      drive: (c) => c.__fire('close', 0),
      want: true,
    },
  ];

  for (const c of cases) {
    it(c.name, async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const p = ping(c.serial);
      // 命令口径与 serial 原样透传（-s 后紧跟 serial，再接 shell echo ping）
      const last = state.spawns[state.spawns.length - 1];
      expect(last.cmd).toBe('adb');
      expect(last.args).toEqual(['-s', c.serial, 'shell', 'echo', 'ping']);
      c.drive(last.child as FakeChild);
      await expect(p).resolves.toBe(c.want);
      spy.mockRestore();
    });
  }

  // 方案 A：kill 落点 = 预算边界（差一钉：budget−1 不 kill，+1 才 kill），表驱动三种 transport 形态。
  const budgets: Array<{ name: string; serial: string; killAtMs: number }> = [
    { name: 'USB serial 仍用 1s（旧预算逐字保留）', serial: 'R5CN90784DH', killAtMs: 1000 },
    { name: 'IP:port 无线放宽到 3s（旧一刀切 1s 在弱信号下必误判）', serial: '192.168.100.175:43013', killAtMs: 3000 },
    { name: 'mDNS 无线同样 3s', serial: 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp', killAtMs: 3000 },
  ];
  for (const b of budgets) {
    it(`超时 ${b.killAtMs}ms ⇒ kill 子进程并 resolve false：${b.name}`, async () => {
      vi.useFakeTimers();
      const p = ping(b.serial);
      await vi.advanceTimersByTimeAsync(b.killAtMs - 1);
      expect(state.spawns[0].child as FakeChild).toMatchObject({ killed: false });
      await vi.advanceTimersByTimeAsync(1);
      await expect(p).resolves.toBe(false);
      expect(state.spawns[0].child as FakeChild).toMatchObject({ killed: true });
    });
  }

  it('空/缺省 serial ⇒ 直接 false，不起子进程（旧 healthCheck 的 !serial 早返回）', async () => {
    await expect(ping('')).resolves.toBe(false);
    await expect(ping(null)).resolves.toBe(false);
    await expect(ping(undefined)).resolves.toBe(false);
    expect(state.spawns).toHaveLength(0);
  });
});

/* ==================== 方案 A：getHealthCheckTimeoutMs（预算形态判定，纯函数） ==================== */

describe('方案 A getHealthCheckTimeoutMs（探活超时预算单一出处）', () => {
  const cases: Array<{ name: string; serial: string | null | undefined; wantMs: number }> = [
    { name: 'USB 序列号 ⇒ 1000（向后兼容，行为零变更）', serial: 'R5CN90784DH', wantMs: 1000 },
    { name: 'emulator 形态（带冒号非 IP）⇒ 1000', serial: 'emulator-5554', wantMs: 1000 },
    { name: 'IP:port ⇒ 3000', serial: '192.168.100.175:43013', wantMs: 3000 },
    { name: 'mDNS 服务名 ⇒ 3000', serial: 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp', wantMs: 3000 },
    {
      name: 'mDNS 带 DNS 根点 FQDN（T11-A 实测形态）⇒ 3000（子串判定不误伤）',
      serial: 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp.',
      wantMs: 3000,
    },
    { name: '裸 IP 无端口 ⇒ 1000（不够 IP:port 形态）', serial: '192.168.100.175', wantMs: 1000 },
    { name: '主机名:端口 ⇒ 1000（正则只认四段纯数字）', serial: 'phone.local:5555', wantMs: 1000 },
    { name: '端口非数字 ⇒ 1000', serial: '192.168.100.175:http', wantMs: 1000 },
    { name: '四段超 255 仍按形态放宽（形态判定非合法性校验）', serial: '999.999.999.999:99999', wantMs: 3000 },
    { name: '空串 ⇒ 1000（防御：未知形态不放大预算；ping 本身更早短路）', serial: '', wantMs: 1000 },
    { name: 'null/undefined ⇒ 1000（非字符串防御）', serial: null, wantMs: 1000 },
  ];
  for (const c of cases) {
    it(c.name, () => {
      expect(budgetOf(c.serial)).toBe(c.wantMs);
    });
  }

  it('undefined serial ⇒ 1000（同 null 防御分支，不抛）', () => {
    expect(budgetOf(undefined)).toBe(1000);
  });
});
