/**
 * adbPath.ts 表驱动单测（2026-10-10 自带 ADB 兜底卡）。
 *
 * 零真实子进程：`node:child_process` 与 `electron` 全部 vi.mock。
 * 钉四类行为：
 *  1. checkSystemAdb 三态 + 超时 + **加固**（spawn 返回 undefined / 同步抛不炸进程，
 *     这是对派发样例代码的防御性修正——旧写法在测试 mock 环境下会二次抛未捕获异常）；
 *  2. resolveAdbPathWith 解析优先级：系统 → 自带候选（按序取首个存在）→ 回退 'adb'；
 *  3. resolveAdbPath 缓存：探测至多一次、并发合流、reset 后重探；
 *  4. adbCommandHead：cmd.exe 命令串前缀（含空格加引号，系统形态原样）。
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cp = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock('node:child_process', () => ({ spawn: cp.spawn }));
vi.mock('electron', () => ({ app: { getAppPath: () => '/fake/app/root' } }));

import {
  adbCommandHead,
  checkSystemAdb,
  getAdbPathSync,
  initAdbPath,
  resetAdbPathCacheForTest,
  resolveAdbPath,
  resolveAdbPathWith,
} from '../src/adbPath';

/** 可控假子进程：EventEmitter + kill  spy */
function fakeChild(): EventEmitter & { kill: ReturnType<typeof vi.fn> } {
  const ee = new EventEmitter() as EventEmitter & { kill: ReturnType<typeof vi.fn> };
  ee.kill = vi.fn();
  return ee;
}

beforeEach(() => {
  resetAdbPathCacheForTest();
  cp.spawn.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('checkSystemAdb：系统 adb 探测（永不 reject、永不悬挂）', () => {
  it('close 退出码 0 → true', async () => {
    const child = fakeChild();
    cp.spawn.mockReturnValue(child);
    const p = checkSystemAdb();
    child.emit('close', 0);
    await expect(p).resolves.toBe(true);
    expect(cp.spawn).toHaveBeenCalledWith('adb', ['version'], { windowsHide: true });
  });

  it('close 退出码非 0 → false', async () => {
    const child = fakeChild();
    cp.spawn.mockReturnValue(child);
    const p = checkSystemAdb();
    child.emit('close', 1);
    await expect(p).resolves.toBe(false);
  });

  it('error 事件（ENOENT = PATH 无 adb）→ false', async () => {
    const child = fakeChild();
    cp.spawn.mockReturnValue(child);
    const p = checkSystemAdb();
    child.emit('error', Object.assign(new Error('spawn adb ENOENT'), { code: 'ENOENT' }));
    await expect(p).resolves.toBe(false);
  });

  it('error 先到 close 后到：只按首个终态 resolve（done 闩）', async () => {
    const child = fakeChild();
    cp.spawn.mockReturnValue(child);
    const p = checkSystemAdb();
    child.emit('error', new Error('boom'));
    child.emit('close', 0);
    await expect(p).resolves.toBe(false);
  });

  it('3s 超时：resolve false 且 kill 子进程，定时器不悬挂', async () => {
    vi.useFakeTimers();
    const child = fakeChild();
    cp.spawn.mockReturnValue(child);
    const p = checkSystemAdb();
    vi.advanceTimersByTime(3000);
    await expect(p).resolves.toBe(false);
    expect(child.kill).toHaveBeenCalledTimes(1);
    // 超时后再来 close 也不允许二次 resolve
    child.emit('close', 0);
    await expect(p).resolves.toBe(false);
  });

  it('加固：spawn 返回 undefined（测试 mock 形态）→ false，不抛未捕获异常', async () => {
    cp.spawn.mockReturnValue(undefined);
    await expect(checkSystemAdb()).resolves.toBe(false);
  });

  it('加固：spawn 同步抛 → false', async () => {
    cp.spawn.mockImplementation(() => {
      throw new Error('spawn exploded');
    });
    await expect(checkSystemAdb()).resolves.toBe(false);
  });
});

describe('resolveAdbPathWith：解析优先级（系统 → 自带 → 回退）', () => {
  const BUNDLED = 'C:\\Apps\\Monitor\\resources\\platform-tools\\adb.exe';

  it('系统可用 → "adb"，且不看自带候选', async () => {
    const candidates = vi.fn(() => [BUNDLED]);
    const exists = vi.fn(() => true);
    const r = await resolveAdbPathWith({
      probeSystemAdb: async () => true,
      bundledCandidates: candidates,
      exists,
    });
    expect(r).toBe('adb');
    expect(candidates).not.toHaveBeenCalled();
    expect(exists).not.toHaveBeenCalled();
  });

  it('系统不可用 + 首个候选存在 → 自带绝对路径', async () => {
    const r = await resolveAdbPathWith({
      probeSystemAdb: async () => false,
      bundledCandidates: () => [BUNDLED],
      exists: (p) => p === BUNDLED,
    });
    expect(r).toBe(BUNDLED);
  });

  it('候选按序取首个存在（打包态在前、开发态在后）', async () => {
    const first = 'D:\\packaged\\resources\\platform-tools\\adb.exe';
    const second = 'D:\\repo\\resources\\platform-tools\\adb.exe';
    const r = await resolveAdbPathWith({
      probeSystemAdb: async () => false,
      bundledCandidates: () => [first, second],
      exists: (p) => p === second,
    });
    expect(r).toBe(second);
  });

  it('系统不可用且自带件缺失 → 回退 "adb"（走原 no-adb 诊断路径）', async () => {
    const r = await resolveAdbPathWith({
      probeSystemAdb: async () => false,
      bundledCandidates: () => [BUNDLED],
      exists: () => false,
    });
    expect(r).toBe('adb');
  });
});

describe('resolveAdbPath / initAdbPath / getAdbPathSync：进程内缓存', () => {
  it('预热前 getAdbPathSync() 回退 "adb"', () => {
    expect(getAdbPathSync()).toBe('adb');
  });

  it('首次解析后缓存：第二次不再探测', async () => {
    const probe = vi.fn(async () => false);
    const deps = {
      probeSystemAdb: probe,
      bundledCandidates: () => ['X:\\a\\adb.exe'],
      exists: () => true,
    };
    expect(await resolveAdbPath(deps)).toBe('X:\\a\\adb.exe');
    expect(await resolveAdbPath(deps)).toBe('X:\\a\\adb.exe');
    expect(await initAdbPath()).toBe('X:\\a\\adb.exe');
    expect(probe).toHaveBeenCalledTimes(1);
    expect(getAdbPathSync()).toBe('X:\\a\\adb.exe');
  });

  it('并发调用合流：探测同样只跑一次', async () => {
    const probe = vi.fn(async () => true);
    const [a, b] = await Promise.all([resolveAdbPath({ probeSystemAdb: probe }), resolveAdbPath({ probeSystemAdb: probe })]);
    expect(a).toBe('adb');
    expect(b).toBe('adb');
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('resetAdbPathCacheForTest 后重新探测', async () => {
    const probe = vi.fn(async () => true);
    await resolveAdbPath({ probeSystemAdb: probe });
    resetAdbPathCacheForTest();
    expect(getAdbPathSync()).toBe('adb');
    await resolveAdbPath({ probeSystemAdb: probe });
    expect(probe).toHaveBeenCalledTimes(2);
  });
});

describe('adbCommandHead：cmd.exe 命令串前缀（content query 拼串唯一出处）', () => {
  it('未缓存 / 系统形态 → 原样 "adb"', async () => {
    expect(adbCommandHead()).toBe('adb');
    await resolveAdbPath({ probeSystemAdb: async () => true });
    expect(adbCommandHead()).toBe('adb');
  });

  it('自带路径含空格 → 加双引号', async () => {
    const spaced = 'C:\\Program Files\\Monitor\\resources\\platform-tools\\adb.exe';
    await resolveAdbPath({
      probeSystemAdb: async () => false,
      bundledCandidates: () => [spaced],
      exists: () => true,
    });
    expect(adbCommandHead()).toBe(`"${spaced}"`);
  });

  it('自带路径无空格 → 不加引号', async () => {
    const plain = 'D:\\Monitor\\resources\\platform-tools\\adb.exe';
    await resolveAdbPath({
      probeSystemAdb: async () => false,
      bundledCandidates: () => [plain],
      exists: () => true,
    });
    expect(adbCommandHead()).toBe(plain);
  });
});
