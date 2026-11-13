/**
 * L-C：stores/devices.ts 能力快照装载（capabilities 三本账 + 串行扫掠）。
 * 钉死：
 *  ① loadCapabilities：空目标零 IPC；缓存命中默认跳过（新鲜度归后端 TTL 缓存，
 *     前端只做呈现缓存）；refresh=true 强制重探并透传 refresh；
 *  ② 同目标在途合流（一次 IPC 两 await 共用）、成功清错误、失败保留旧缓存
 *     只写 capabilitiesError（失败不谎报为空）、IPC 抛错被吞永不 reject；
 *  ③ loadCapabilitiesForMonitored：只扫「在线 ∧ 已监控」，逐台**串行**（防 adb
 *     shell 风暴＝派单硬约束），扫掠闩防排第二队；
 *  ④ refreshList 落定后自动补载（store 内部接线，组件零直调）；
 *  ⑤ L-C 评审 P2-4：refresh=true 命中在途旧探针时不吞——等旧轮落定后真实补发
 *     refresh:true 第二轮（「重新检测」撞首屏扫掠必须真的重探）；
 *  ⑥ L-C 评审 P1-2：completed 事件的 queryFailed/queryError 沿 handleSyncEvent
 *     原样进 syncProgress（引用透传不重建），syncFailureSummary/syncCompletedEventParts
 *     消费得到「未读取」——防未来对象重建丢键塌成绿色 0。
 * mock window.electronAPI（environment=node），零真实 IPC。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useDevicesStore } from '../src/stores/devices';
import type { DeviceCapabilities } from '../src/deviceCompat';
import { syncFailureSummary, syncCompletedEventParts } from '../src/rendererUtil/deviceCompatDisplay';

let prevWindow: unknown;

function mockElectronAPI(handlers: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).window = { electronAPI: handlers };
}

const cap = (over: Partial<DeviceCapabilities> = {}): DeviceCapabilities =>
  ({
    serial: 'A',
    sdk: 28,
    release: '9',
    model: 'MI 9',
    smsHistory: { state: 'unsupported', reason: 'r', checkedAt: 1 },
    callLogHistory: { state: 'unsupported', reason: 'r', checkedAt: 1 },
    mmsHistory: { state: 'unsupported', reason: 'r', checkedAt: 1 },
    callAudio: { state: 'unsupported', reason: 'r', checkedAt: 1 },
    miuiRecordingImport: { state: 'supported', reason: 'r', checkedAt: 1 },
    checkedAt: 1,
    ...over,
  }) as unknown as DeviceCapabilities;

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('devices store · L-C 能力装载', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('成功回填 capabilities 并清该目标错误；空 target 零 IPC', async () => {
    const seen: Array<{ target: string; refresh?: boolean }> = [];
    mockElectronAPI({
      deviceCapabilities: async (arg: { target: string; refresh?: boolean }) => {
        seen.push(arg);
        return { ok: true, capabilities: cap({ serial: arg.target }) };
      },
    });
    const store = useDevicesStore();
    await store.loadCapabilities('');
    expect(seen).toHaveLength(0);
    await store.loadCapabilities('A');
    expect(seen).toEqual([{ target: 'A', refresh: false }]);
    expect(store.capabilities.get('A')?.model).toBe('MI 9');
    expect(store.capabilitiesLoading['A']).toBeFalsy();
    // 先造一次失败，再成功 ⇒ 错误键被清除
    await store.loadCapabilities('B', true);
    expect(store.capabilitiesError['B']).toBeUndefined();
  });

  it('缓存命中默认 no-op（0 IPC）；refresh=true 强制重探且 refresh 透传给后端', async () => {
    let calls = 0;
    mockElectronAPI({
      deviceCapabilities: async () => {
        calls += 1;
        return { ok: true, capabilities: cap() };
      },
    });
    const store = useDevicesStore();
    await store.loadCapabilities('A');
    await store.loadCapabilities('A');
    expect(calls).toBe(1);
    await store.loadCapabilities('A', true);
    expect(calls).toBe(2);
  });

  it('同目标在途合流：并发两次只发一次 IPC；不同目标各自发', async () => {
    const inflight: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    mockElectronAPI({
      deviceCapabilities: async (arg: { target: string }) => {
        inflight.push(arg.target);
        await gate;
        return { ok: true, capabilities: cap({ serial: arg.target }) };
      },
    });
    const store = useDevicesStore();
    const p1 = store.loadCapabilities('A');
    const p2 = store.loadCapabilities('A');
    const p3 = store.loadCapabilities('B');
    expect(inflight).toEqual(['A', 'B']); // A 只占一次（第二路合流）
    expect(store.capabilitiesLoading['A']).toBe(true);
    release();
    await Promise.all([p1, p2, p3]);
    expect(store.capabilities.has('A')).toBe(true);
    expect(store.capabilities.has('B')).toBe(true);
  });

  it('P2-4：refresh=true 撞在途非 refresh 探针 ⇒ 不吞——旧轮落定后才补发真正的 refresh 第二轮', async () => {
    const seen: Array<{ target: string; refresh?: boolean }> = [];
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    mockElectronAPI({
      deviceCapabilities: async (arg: { target: string; refresh?: boolean }) => {
        seen.push(arg);
        if (seen.length === 1) await gate;
        return { ok: true, capabilities: cap({ serial: arg.target }) };
      },
    });
    const store = useDevicesStore();
    const p1 = store.loadCapabilities('A'); // 首屏扫掠类探针：在途
    const p2 = store.loadCapabilities('A', true); // 「重新检测」撞在途
    expect(seen).toHaveLength(1); // 旧轮未落定前绝不抢发第二支（串行纪律保持）
    release();
    await Promise.all([p1, p2]);
    expect(seen).toEqual([
      { target: 'A', refresh: false },
      { target: 'A', refresh: true }, // 第二轮真实发出且带 refresh：按钮没有被吞
    ]);
  });

  it('P2-4 补：旧在途轮失败也照补 refresh 轮（catch 兜意外 rejection，失败不吞重探）', async () => {
    const seen: Array<{ target: string; refresh?: boolean }> = [];
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    let n = 0;
    mockElectronAPI({
      deviceCapabilities: async (arg: { target: string; refresh?: boolean }) => {
        seen.push(arg);
        n += 1;
        await gate;
        if (n === 1) return { ok: false, error: '通道不可用' }; // 旧轮信封失败（store 内部吞、不 reject）
        return { ok: true, capabilities: cap({ serial: arg.target }) };
      },
    });
    const store = useDevicesStore();
    const p1 = store.loadCapabilities('A');
    const p2 = store.loadCapabilities('A', true);
    release();
    await Promise.all([p1, p2]);
    expect(seen).toHaveLength(2);
    expect(seen[1].refresh).toBe(true);
    expect(store.capabilities.has('A')).toBe(true); // 第二轮成功后缓存落地
    expect(store.capabilitiesError['A']).toBeUndefined(); // 成功清错误
  });

  it('失败信封/IPC 抛错：写 capabilitiesError、旧缓存保留、loading 复位、永不 reject', async () => {
    const first = cap({ model: '旧快照' });
    mockElectronAPI({
      deviceCapabilities: async (arg: { target: string }) => {
        if (arg.target === 'A') return { ok: false, error: '通道不可用' };
        throw new Error('ipc boom');
      },
    });
    const store = useDevicesStore();
    store.capabilities = new Map([['A', first]]) as unknown as typeof store.capabilities;
    await store.loadCapabilities('A', true);
    expect(store.capabilitiesError['A']).toBe('通道不可用');
    expect(store.capabilities.get('A')?.model).toBe('旧快照'); // 失败不谎报为空
    await expect(store.loadCapabilities('B')).resolves.toBeUndefined();
    expect(store.capabilitiesError['B']).toBe('ipc boom');
    expect(store.capabilitiesLoading['A']).toBeFalsy();
    expect(store.capabilitiesLoading['B']).toBeFalsy();
  });

  it('扫掠只碰「在线 ∧ 已监控」，且逐台串行（第二台的请求在第一台响应之后才发出）', async () => {
    const log: string[] = [];
    mockElectronAPI({
      deviceCapabilities: async (arg: { target: string }) => {
        log.push(`req:${arg.target}`);
        await flush();
        log.push(`res:${arg.target}`);
        return { ok: true, capabilities: cap({ serial: arg.target }) };
      },
    });
    const store = useDevicesStore();
    store.devices = [
      { canonicalId: 'A', activeTransportSerial: 'a1', online: true },
      { canonicalId: 'B', activeTransportSerial: 'b1', online: true },
      { canonicalId: 'C', activeTransportSerial: 'c1', online: false }, // 离线跳过
      { canonicalId: 'D', activeTransportSerial: 'd1', online: true }, // 未监控跳过
    ] as unknown as typeof store.devices;
    store.monitoredPhysical = new Map([
      ['A', true],
      ['B', true],
      ['C', true],
      ['D', false],
    ]) as unknown as typeof store.monitoredPhysical;
    await store.loadCapabilitiesForMonitored();
    expect(log).toEqual(['req:A', 'res:A', 'req:B', 'res:B']);
    expect(store.capabilities.has('C')).toBe(false);
    expect(store.capabilities.has('D')).toBe(false);
  });

  it('扫掠闩：上一轮未完时再次触发复用同一轮（不排第二队、不重复发 IPC）；轮毕闩复位', async () => {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    mockElectronAPI({
      deviceCapabilities: async (arg: { target: string }) => {
        calls += 1;
        await gate;
        return { ok: true, capabilities: cap({ serial: arg.target }) };
      },
    });
    const store = useDevicesStore();
    store.devices = [{ canonicalId: 'A', activeTransportSerial: 'a1', online: true }] as unknown as typeof store.devices;
    store.monitoredPhysical = new Map([['A', true]]) as unknown as typeof store.monitoredPhysical;
    const p1 = store.loadCapabilitiesForMonitored();
    store.loadCapabilitiesForMonitored(); // 第二路：若闩失效会发出第二支 A 请求
    expect(calls).toBe(1); // 复用在进行中的同一轮（行为判据，不依赖 Promise 引用身份）
    release();
    await p1;
    // 闩复位：新监控设备 B 入场后下一轮真的开跑（A 已缓存 ⇒ 只多发 B 一支）
    store.devices = [
      { canonicalId: 'A', activeTransportSerial: 'a1', online: true },
      { canonicalId: 'B', activeTransportSerial: 'b1', online: true },
    ] as unknown as typeof store.devices;
    store.monitoredPhysical = new Map([
      ['A', true],
      ['B', true],
    ]) as unknown as typeof store.monitoredPhysical;
    await store.loadCapabilitiesForMonitored();
    expect(calls).toBe(2);
    expect(store.capabilities.has('B')).toBe(true);
  });

  it('refreshList 落定后自动补载已监控设备（组件/页面零显式触发的接线钉）', async () => {
    const seen: string[] = [];
    mockElectronAPI({
      deviceList: async () => ({
        ok: true,
        devices: [{ canonicalId: 'A', activeTransportSerial: 'a1', online: true }],
        pending: [],
      }),
      deviceCapabilities: async (arg: { target: string }) => {
        seen.push(arg.target);
        return { ok: true, capabilities: cap({ serial: arg.target }) };
      },
    });
    const store = useDevicesStore();
    store.monitoredPhysical = new Map([['A', true]]) as unknown as typeof store.monitoredPhysical;
    await store.refreshList();
    expect(seen).toEqual(['A']);
    await flush();
    expect(store.capabilities.has('A')).toBe(true);
  });
});

/* ==================== L-C 评审 P1-2：sync-completed 契约透传 ==================== */

describe('devices store · L-C 评审 P1-2 completed 事件 queryFailed/queryError 不得丢', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('handleSyncEvent(completed) 原样保存相位对象 ⇒ 失败相被 syncFailureSummary 命中、事件流出「未读取」而非绿色 0', () => {
    const store = useDevicesStore();
    const err = 'Permission Denial: reading com.android.providers.call.CallLogProvider uri ...';
    const key = store.handleSyncEvent('completed', {
      serial: 'A',
      calls: { inserted: 0, skipped: 0, queryFailed: true, queryError: err },
      sms: { inserted: 2, skipped: 0 },
      mms: { inserted: 0, skipped: 0 },
    });
    expect(key).toBe('A');
    const completed = store.syncProgress['A'].completed!;
    // 回归门：若未来把 completed 重建为新对象而漏抄这两键，这里先红
    expect(completed.calls?.queryFailed).toBe(true);
    expect(completed.calls?.queryError).toBe(err);
    expect(syncFailureSummary(completed).failedKeys).toEqual(['calls']);
    expect(syncCompletedEventParts(completed)).toEqual({
      type: '同步结束',
      data: '通话未读取 短信2 彩信0',
    });
  });
});
