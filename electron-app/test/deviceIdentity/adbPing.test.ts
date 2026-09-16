/**
 * T6：adb.pingAdbDevice 探活唯一口径的表驱动单测（零真机：child_process 全 mock）。
 *
 * 钉住四件事：
 *  1. 命令口径 = `adb -s <serial> shell echo ping`，超时 1s（与旧
 *     deviceMonitor.healthCheck 逐字等价，两侧共用单一出处）；
 *  2. 任何失败形态（非零退出 / spawn error / 超时 kill）一律 resolve false；
 *  3. 绝不 reject、也不 throw（registry 判死与轮询都不许被探活炸断）；
 *  4. 空 serial 直接 false 且不起子进程。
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

const { pingAdbDevice } = await import('../../src/adb.js');
const ping = pingAdbDevice as (serial: string | null | undefined) => Promise<boolean>;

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

  it('超时 1s ⇒ kill 子进程并 resolve false（预算与旧 healthCheck 相同）', async () => {
    vi.useFakeTimers();
    const p = ping('R5CN90784DH');
    await vi.advanceTimersByTimeAsync(999);
    expect(state.spawns[0].child as FakeChild).toMatchObject({ killed: false });
    await vi.advanceTimersByTimeAsync(1);
    await expect(p).resolves.toBe(false);
    expect(state.spawns[0].child as FakeChild).toMatchObject({ killed: true });
  });

  it('空/缺省 serial ⇒ 直接 false，不起子进程（旧 healthCheck 的 !serial 早返回）', async () => {
    await expect(ping('')).resolves.toBe(false);
    await expect(ping(null)).resolves.toBe(false);
    await expect(ping(undefined)).resolves.toBe(false);
    expect(state.spawns).toHaveLength(0);
  });
});
