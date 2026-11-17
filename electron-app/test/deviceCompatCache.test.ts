/**
 * L-A 缓存层单测：deviceCompatCache.ts（注入时钟 + 假探测，零 adb 零时间炸弹）。
 * 钉：键口径（canonical 优先）、TTL、在途合流、失败/全 unknown 不落缓存、
 * waitMs 超时不丢回填、绝不拿 canonical 串当 serial 发探测。
 */
import { describe, it, expect, vi } from 'vitest';
import { COMPAT_CACHE_TTL_MS, DeviceCompatCache } from '../src/deviceCompatCache';
import { decideDeviceCapabilities, type DeviceCapabilities } from '../src/deviceCompat';

const CANON = 'android:SERIAL1';
const SERIAL = 'SERIAL1';

function caps(over: Record<string, unknown> = {}): DeviceCapabilities {
  return decideDeviceCapabilities({
    sdk: null,
    requested: null,
    granted: null,
    contentProbes: null,
    miuiDirOk: null,
    ...over,
  } as never);
}
const SUPPORTED = caps({ sdk: 33 });
const ALL_UNKNOWN = caps({});

function clocked(start: number = 1_000_000) {
  let nowMs = start;
  return {
    now: () => nowMs,
    advance: (ms: number) => { nowMs += ms; },
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe('keyOf 键口径', () => {
  it('canonical 优先；target 空白串视同缺失回落 serial；两者皆空 ⇒ null', () => {
    expect(DeviceCompatCache.keyOf(CANON, SERIAL)).toBe(CANON);
    expect(DeviceCompatCache.keyOf('  ', SERIAL)).toBe(SERIAL);
    expect(DeviceCompatCache.keyOf(null, ' S ')).toBe('S');
    expect(DeviceCompatCache.keyOf(null, '')).toBeNull();
    expect(DeviceCompatCache.keyOf(undefined, undefined)).toBeNull();
  });
});

describe('peek：只认新鲜条目', () => {
  it('写入后 TTL 内可 peek；过期 ⇒ null（且过期不删条目，由下次 get 重探覆盖）', async () => {
    const clock = clocked();
    const cache = new DeviceCompatCache(COMPAT_CACHE_TTL_MS, clock.now);
    const probe = vi.fn(async () => SUPPORTED);
    await cache.get({ target: CANON, serial: SERIAL, probe });
    expect(cache.peek(CANON, SERIAL)).not.toBeNull();
    clock.advance(COMPAT_CACHE_TTL_MS - 1);
    expect(cache.peek(CANON, SERIAL)).not.toBeNull();
    clock.advance(2);
    expect(cache.peek(CANON, SERIAL)).toBeNull();
    await cache.get({ target: CANON, serial: SERIAL, probe });
    expect(probe).toHaveBeenCalledTimes(2); // 过期 ⇒ 重探
  });

  it('新鲜命中 ⇒ 零探测（三消费点共享一次 adb 的意义所在）', async () => {
    const clock = clocked();
    const cache = new DeviceCompatCache(COMPAT_CACHE_TTL_MS, clock.now);
    const probe = vi.fn(async () => SUPPORTED);
    await cache.get({ target: CANON, serial: SERIAL, probe });
    const r = await cache.get({ target: CANON, serial: SERIAL, probe });
    expect(r).toBe(SUPPORTED);
    expect(probe).toHaveBeenCalledTimes(1);
  });
});

describe('在途合流与 refresh', () => {
  it('并发 get 只发起一次探测，两路共享同一结果；结束后在途清空', async () => {
    const cache = new DeviceCompatCache(COMPAT_CACHE_TTL_MS, clocked().now);
    const d = deferred<DeviceCapabilities>();
    const probe = vi.fn(() => d.promise);
    const p1 = cache.get({ target: CANON, serial: SERIAL, probe });
    const p2 = cache.get({ target: CANON, serial: SERIAL, probe });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(cache.hasInflight(CANON, SERIAL)).toBe(true);
    d.resolve(SUPPORTED);
    expect(await p1).toBe(SUPPORTED);
    expect(await p2).toBe(SUPPORTED);
    expect(cache.hasInflight(CANON, SERIAL)).toBe(false);
  });

  it('refresh=true 丢弃条目重探；命中在途时合流到在途（并发共享新结果）', async () => {
    const cache = new DeviceCompatCache(COMPAT_CACHE_TTL_MS, clocked().now);
    const d1 = deferred<DeviceCapabilities>();
    const probe1 = vi.fn(() => d1.promise);
    const pA = cache.get({ target: CANON, serial: SERIAL, probe: probe1 });
    const pB = cache.get({ target: CANON, serial: SERIAL, refresh: true, probe: probe1 });
    expect(probe1).toHaveBeenCalledTimes(1); // refresh 遇到在途 ⇒ 合流不重发
    d1.resolve(SUPPORTED);
    expect(await pA).toBe(SUPPORTED);
    expect(await pB).toBe(SUPPORTED);
  });

  it('缓存已有条目时 refresh=true ⇒ 第二次探测覆盖结果', async () => {
    const cache = new DeviceCompatCache(COMPAT_CACHE_TTL_MS, clocked().now);
    const probe = vi.fn(async () => SUPPORTED);
    await cache.get({ target: CANON, serial: SERIAL, probe });
    const other = caps({ sdk: 28, contentProbes: { sms: 'permission-denied' } });
    probe.mockResolvedValueOnce(other);
    const r = await cache.get({ target: CANON, serial: SERIAL, refresh: true, probe });
    expect(r).toBe(other);
    expect(probe).toHaveBeenCalledTimes(2);
  });
});

describe('失败不落缓存（红线：unknown 不得被固化）', () => {
  it('探测返回 null ⇒ 不登记条目，下轮重新探测', async () => {
    const cache = new DeviceCompatCache(COMPAT_CACHE_TTL_MS, clocked().now);
    const probe = vi.fn(async () => null);
    expect(await cache.get({ target: CANON, serial: SERIAL, probe })).toBeNull();
    expect(cache.peek(CANON)).toBeNull();
    await cache.get({ target: CANON, serial: SERIAL, probe });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('探测抛错 ⇒ get 不 reject（回 null），同样不落条目', async () => {
    const cache = new DeviceCompatCache(COMPAT_CACHE_TTL_MS, clocked().now);
    const probe = vi.fn(async () => { throw new Error('adb died'); });
    await expect(cache.get({ target: CANON, serial: SERIAL, probe })).resolves.toBeNull();
    expect(cache.peek(CANON)).toBeNull();
  });

  it('全 unknown 快照 ⇒ 不落缓存（一次 adb 抖动 ≠ 十分钟假化石）', async () => {
    const cache = new DeviceCompatCache(COMPAT_CACHE_TTL_MS, clocked().now);
    const probe = vi.fn(async () => ALL_UNKNOWN);
    expect(await cache.get({ target: CANON, serial: SERIAL, probe })).toBeNull();
    expect(cache.peek(CANON)).toBeNull();
    await cache.get({ target: CANON, serial: SERIAL, probe });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('部分 unsupported（非全 unknown）⇒ 落缓存', async () => {
    const cache = new DeviceCompatCache(COMPAT_CACHE_TTL_MS, clocked().now);
    const partial = caps({ sdk: 28, contentProbes: { sms: 'permission-denied' } });
    const probe = vi.fn(async () => partial);
    expect(await cache.get({ target: CANON, serial: SERIAL, probe })).toBe(partial);
    expect(cache.peek(CANON)).toBe(partial);
  });
});

describe('serial 纪律与只读口', () => {
  it('无 transport serial（保活态）⇒ 探测绝不发起，也绝不拿 canonical 串当 serial', async () => {
    const cache = new DeviceCompatCache(COMPAT_CACHE_TTL_MS, clocked().now);
    const probe = vi.fn(async () => SUPPORTED);
    expect(await cache.get({ target: CANON, serial: null, probe })).toBeNull();
    expect(probe).not.toHaveBeenCalled();
  });

  it('无 probe ⇒ 只读语义：既有条目可读出，缺条目回 null', async () => {
    const cache = new DeviceCompatCache(COMPAT_CACHE_TTL_MS, clocked().now);
    const warm = vi.fn(async () => SUPPORTED);
    await cache.get({ target: CANON, serial: SERIAL, probe: warm });
    expect(await cache.get({ target: CANON, serial: SERIAL })).toBe(SUPPORTED);
    expect(await cache.get({ target: 'android:OTHER', serial: null })).toBeNull();
  });

  it('target 缺失时以裸 serial 为键（legacy 实例路径）', async () => {
    const cache = new DeviceCompatCache(COMPAT_CACHE_TTL_MS, clocked().now);
    const probe = vi.fn(async () => SUPPORTED);
    await cache.get({ serial: SERIAL, probe });
    expect(probe).toHaveBeenCalledWith(SERIAL);
    expect(cache.peek(null, SERIAL)).toBe(SUPPORTED);
    expect(cache.peek(SERIAL)).toBe(SUPPORTED);
  });
});

describe('waitMs 有界等待', () => {
  it('超时先回 null，在途探测照常完成并回填缓存（副作用不丢）', async () => {
    const cache = new DeviceCompatCache(); // 真实时钟 + 真实定时器
    const slow = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 30));
      return SUPPORTED;
    });
    const t0 = Date.now();
    expect(await cache.get({ target: CANON, serial: SERIAL, probe: slow, waitMs: 10 })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(cache.peek(CANON)).toBeNull(); // 此刻仍在途
    await new Promise((r) => setTimeout(r, 80));
    expect(cache.peek(CANON)).toBe(SUPPORTED); // 回填完成
    // 第二次调用吃缓存，零新探测
    expect(await cache.get({ target: CANON, serial: SERIAL, probe: slow, waitMs: 10 })).toBe(SUPPORTED);
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it('探测在窗口内完成 ⇒ 直接给快照（timer 被清）', async () => {
    const cache = new DeviceCompatCache();
    const probe = vi.fn(async () => SUPPORTED);
    expect(await cache.get({ target: CANON, serial: SERIAL, probe, waitMs: 500 })).toBe(SUPPORTED);
  });

  it('无 serial 且无既有条目 ⇒ waitMs 也不空等：立即 null', async () => {
    const cache = new DeviceCompatCache();
    const probe = vi.fn(async () => SUPPORTED);
    const t0 = Date.now();
    expect(await cache.get({ target: CANON, serial: null, probe, waitMs: 500 })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(200);
    expect(probe).not.toHaveBeenCalled();
  });
});

/* ==================== 评审轮 P2：waitInflight（只等不发起）与 refresh 防守 ==================== */

describe('waitInflight：直采能力闸专用——只等既有，绝不发起新探测', () => {
  it('冷缓存（无快照无在途）⇒ 立即 null（unknown fail-open），不烧 adb', async () => {
    const cache = new DeviceCompatCache(COMPAT_CACHE_TTL_MS, clocked().now);
    const t0 = Date.now();
    expect(await cache.waitInflight(CANON, SERIAL, 2000)).toBeNull();
    expect(Date.now() - t0).toBeLessThan(200);
    expect(cache.hasInflight(CANON, SERIAL)).toBe(false); // 没被偷偷发起一路
  });

  it('键都缺 ⇒ null（无从等起）', async () => {
    const cache = new DeviceCompatCache(COMPAT_CACHE_TTL_MS, clocked().now);
    expect(await cache.waitInflight(null, null, 100)).toBeNull();
  });

  it('新鲜快照在手 ⇒ 立即给出（零等待）', async () => {
    const cache = new DeviceCompatCache(COMPAT_CACHE_TTL_MS, clocked().now);
    await cache.get({ target: CANON, serial: SERIAL, probe: async () => SUPPORTED });
    const t0 = Date.now();
    expect(await cache.waitInflight(CANON, SERIAL, 2000)).toBe(SUPPORTED);
    expect(Date.now() - t0).toBeLessThan(200);
  });

  it('有在途 ⇒ 等它完成吃结果（合流，不另发探测）', async () => {
    const cache = new DeviceCompatCache(COMPAT_CACHE_TTL_MS, clocked().now);
    const d = deferred<DeviceCapabilities>();
    const p = cache.get({ target: CANON, serial: SERIAL, probe: () => d.promise });
    const w = cache.waitInflight(CANON, SERIAL, 500);
    d.resolve(SUPPORTED);
    expect(await w).toBe(SUPPORTED);
    expect(await p).toBe(SUPPORTED);
  });

  it('在途超 waitMs ⇒ 超时 null，在途照常完成回填（不取消）', async () => {
    const cache = new DeviceCompatCache(); // 真定时器：超时分支需要真 setTimeout
    let release: ((c: DeviceCapabilities) => void) | null = null;
    const p = cache.get({ target: CANON, serial: SERIAL, probe: () => new Promise<DeviceCapabilities>((r) => { release = r; }) });
    expect(await cache.waitInflight(CANON, SERIAL, 5)).toBeNull();
    release!(SUPPORTED);
    expect(await p).toBe(SUPPORTED);
    expect(cache.peek(CANON)).toBe(SUPPORTED); // 回填没被等待超时打断
  });

  it('过期快照按「无快照」处理 ⇒ null（宁吃 unknown 不吃旧化石，与 peek 同口径）', async () => {
    const clock = clocked();
    const cache = new DeviceCompatCache(COMPAT_CACHE_TTL_MS, clock.now);
    await cache.get({ target: CANON, serial: SERIAL, probe: async () => SUPPORTED });
    clock.advance(COMPAT_CACHE_TTL_MS + 1);
    expect(await cache.waitInflight(CANON, SERIAL, 100)).toBeNull();
  });
});

describe('refresh 防守（评审轮 P2：保活态点「重新检测」不销毁可用证据）', () => {
  it('refresh 但没带 probe ⇒ 不删条目，回最后已知快照', async () => {
    const cache = new DeviceCompatCache(COMPAT_CACHE_TTL_MS, clocked().now);
    await cache.get({ target: CANON, serial: SERIAL, probe: async () => SUPPORTED });
    expect(await cache.get({ target: CANON, serial: SERIAL, refresh: true })).toBe(SUPPORTED);
    expect(cache.peek(CANON)).toBe(SUPPORTED); // 修复前：先删条目 ⇒ 证据自毁
  });

  it('refresh 但无 transport serial（保活态）⇒ 不发探测也不删条目', async () => {
    const cache = new DeviceCompatCache(COMPAT_CACHE_TTL_MS, clocked().now);
    const probe = vi.fn(async () => SUPPORTED);
    await cache.get({ target: CANON, serial: SERIAL, probe });
    expect(await cache.get({ target: CANON, serial: null, refresh: true, probe })).toBe(SUPPORTED);
    expect(probe).toHaveBeenCalledTimes(1); // 第二路探测从未发起（绝不拿 canonical 串当 serial）
    expect(cache.peek(CANON)).toBe(SUPPORTED);
  });

  it('refresh 恰有在途 ⇒ 合流到在途，不另发第二路、不动既有', async () => {
    const cache = new DeviceCompatCache(COMPAT_CACHE_TTL_MS, clocked().now);
    await cache.get({ target: CANON, serial: SERIAL, probe: async () => SUPPORTED }); // 既有条目
    const d = deferred<DeviceCapabilities>();
    const second = vi.fn(() => d.promise);
    const inflight = cache.get({ target: CANON, serial: SERIAL, probe: second });
    const pB = cache.get({ target: CANON, serial: SERIAL, refresh: true, probe: second });
    expect(second).toHaveBeenCalledTimes(1); // refresh 遇在途 ⇒ 合流不重发
    d.resolve(SUPPORTED);
    expect(await inflight).toBe(SUPPORTED);
    expect(await pB).toBe(SUPPORTED);
  });
});
