/**
 * syncProgress.test.ts — T1 同步入口 canonical 化：进度键统一 / 终态判定 /
 * summary 落终态（交接文档:184 多窗口边角）/ store 转发与按键记账。
 *
 * 纯函数部分零依赖；store 部分 mock window.electronAPI（vitest environment=node）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import {
  buildCompletedEntry,
  initialSyncEntry,
  isSyncTerminal,
  syncProgressKey,
} from '../../src/deviceIdentity/syncProgress';
import type { SyncProgressEntry } from '../../src/deviceIdentity/syncProgress';
import { useDevicesStore } from '../../src/stores/devices';

describe('syncProgressKey（统一进度键：canonicalId 优先，legacy 回落裸 serial）', () => {
  it('canonicalId 存在时取 canonicalId', () => {
    expect(syncProgressKey({ serial: 'ABC123', canonicalId: 'candev_1' })).toBe('candev_1');
  });

  it('legacy 实例 canonicalId=null 时回落裸 serial', () => {
    expect(syncProgressKey({ serial: 'ABC123', canonicalId: null })).toBe('ABC123');
  });

  it('未携带 canonicalId 字段时回落裸 serial', () => {
    expect(syncProgressKey({ serial: 'ABC123' })).toBe('ABC123');
  });

  it('空串 canonicalId 视为缺失（falsy 回落）', () => {
    expect(syncProgressKey({ serial: 'ABC123', canonicalId: '' })).toBe('ABC123');
  });
});

describe('isSyncTerminal（按钮 :loading 复原的唯一依据）', () => {
  it('null / undefined 非终态', () => {
    expect(isSyncTerminal(null)).toBe(false);
    expect(isSyncTerminal(undefined)).toBe(false);
  });

  it('进行中的各阶段非终态', () => {
    for (const phase of ['starting', 'calls', 'sms', 'mms']) {
      expect(isSyncTerminal({ phase })).toBe(false);
    }
  });

  it('completed / error 是终态', () => {
    expect(isSyncTerminal({ phase: 'completed' })).toBe(true);
    expect(isSyncTerminal({ phase: 'error', error: 'x' })).toBe(true);
  });
});

describe('initialSyncEntry', () => {
  it('三阶段 0/0，phase=starting', () => {
    const e = initialSyncEntry();
    expect(e.phase).toBe('starting');
    expect(e.calls).toEqual({ current: 0, total: 0 });
    expect(e.sms).toEqual({ current: 0, total: 0 });
    expect(e.mms).toEqual({ current: 0, total: 0 });
    expect(e.serial).toBeUndefined();
  });

  it('可选 serial 记录裸 serial（旧表反查用）', () => {
    expect(initialSyncEntry('ABC123').serial).toBe('ABC123');
  });
});

describe('buildCompletedEntry（res.summary 直接落终态，交接文档:184）', () => {
  it('实际跑过的阶段：current == total == inserted + skipped（✓ 成立）', () => {
    const e = buildCompletedEntry({
      calls: { inserted: 3, skipped: 1 },
      sms: { inserted: 2, skipped: 0, pdfCount: 1 },
      mms: { inserted: 0, skipped: 0 },
    });
    expect(e.phase).toBe('completed');
    expect(e.calls).toEqual({ current: 4, total: 4 });
    expect(e.sms).toEqual({ current: 2, total: 2 });
    expect(e.mms).toEqual({ current: 0, total: 0 });
    expect(e.pdfCount).toBe(1);
    expect(e.completed?.calls?.inserted).toBe(3);
  });

  it('queryFailed=true 的阶段不标 ✓（0/0）', () => {
    const e = buildCompletedEntry({
      calls: { inserted: 0, skipped: 0, queryFailed: true },
      sms: { inserted: 5, skipped: 0 },
    });
    expect(e.calls).toEqual({ current: 0, total: 0 });
    expect(e.sms).toEqual({ current: 5, total: 5 });
  });

  it('summary 未含的阶段（水位裁剪没跑）为 0/0', () => {
    const e = buildCompletedEntry({ calls: { inserted: 1, skipped: 0 } });
    expect(e.calls).toEqual({ current: 1, total: 1 });
    expect(e.sms).toEqual({ current: 0, total: 0 });
    expect(e.mms).toEqual({ current: 0, total: 0 });
  });

  it('summary=null → completed=null、全 0/0（防御：success 但无 summary）', () => {
    const e = buildCompletedEntry(null);
    expect(e.phase).toBe('completed');
    expect(e.completed).toBeNull();
    expect(e.calls).toEqual({ current: 0, total: 0 });
  });

  it('cancelled 透传到 completed', () => {
    const e = buildCompletedEntry({ cancelled: true, sms: { inserted: 1, skipped: 0 } });
    expect(e.completed?.cancelled).toBe(true);
  });

  it('可选 serial 记录到条目', () => {
    expect(buildCompletedEntry({ calls: { inserted: 1, skipped: 0 } }, 'S1').serial).toBe('S1');
  });

  it('E3A：skippedByCapability 随 completed 透传；被剔除类仍 0/0（skip ≠ queryFailed）', () => {
    const e = buildCompletedEntry({
      calls: { inserted: 12, skipped: 3 },
      sms: { inserted: 40, skipped: 0 },
      skippedByCapability: ['mms'],
    });
    expect(e.completed?.skippedByCapability).toEqual(['mms']);
    // mms 没有 phase 键 ⇒ 0/0，与 queryFailed 同列但语义不同（前端靠
    // skippedByCapability 分开展现「跳过」中性 tag，不进失败告警）
    expect(e.mms).toEqual({ current: 0, total: 0 });
    expect(e.calls).toEqual({ current: 15, total: 15 });
  });
});

describe('devices store：syncHistory / cancelSync / syncingDevices（T1）', () => {
  let prevWindow: unknown;

  // ⑤b 换装（清单外扩授权自报，D-2.3 先例）：store 的 sync/cancel 已走 device:syncStart /
  // device:syncCancel（参数对象 {target}，envelope {ok,summary?} 取代 {success}）；
  // 本守卫钉的是**时序不变量与 summary 兜底语义**，与桥名无关——mock 同步换名，断言一字不动。
  function mockElectronAPI(overrides: Record<string, unknown> = {}) {
    (globalThis as Record<string, unknown>).window = {
      electronAPI: {
        deviceMonitored: async () => ({ rows: [] }),
        deviceMonitoredPhysical: async () => ({ rows: [] }),
        deviceSyncStart: async (_p: { target: string }) => ({ ok: true, summary: { calls: { inserted: 2, skipped: 1 } } }),
        deviceSyncCancel: async (_p: { target: string }) => ({ ok: true }),
        ...overrides,
      },
    };
  }

  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
    mockElectronAPI();
  });

  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('success 且事件缺失（多窗口迟注册边角）：用 res.summary 落 completed 终态', async () => {
    const store = useDevicesStore();
    const r = await store.syncHistory('candev_1');
    expect(r.ok).toBe(true);
    const e = store.syncProgress['candev_1'];
    expect(e).toBeDefined();
    expect(e!.phase).toBe('completed');
    expect(e!.calls).toEqual({ current: 3, total: 3 }); // inserted 2 + skipped 1
    expect(store.syncingDevices.has('candev_1')).toBe(false); // 终态 ⇒ 按钮复原
  });

  it('事件已先写终态：不得用 summary 反向覆盖（事件为准）', async () => {
    const store = useDevicesStore();
    store.syncProgress['candev_1'] = {
      phase: 'completed',
      serial: 'ABC123',
      calls: { current: 9, total: 9 },
      completed: { calls: { inserted: 8, skipped: 1 } },
    } as SyncProgressEntry;
    const r = await store.syncHistory('candev_1');
    expect(r.ok).toBe(true);
    const e = store.syncProgress['candev_1'];
    expect(e!.calls).toEqual({ current: 9, total: 9 }); // 事件数据保留
    expect(e!.completed?.calls?.inserted).toBe(8);
  });

  it('事件停在非终态（completed 事件丢失）：summary 接管落终态', async () => {
    const store = useDevicesStore();
    store.syncProgress['candev_1'] = {
      phase: 'calls',
      calls: { current: 1, total: 50 },
    } as SyncProgressEntry;
    await store.syncHistory('candev_1');
    expect(store.syncProgress['candev_1']!.phase).toBe('completed');
  });

  it('E4B：事件缺失时 res.summary 兜底落终态——skippedByCapability 同字段透传', async () => {
    const store = useDevicesStore();
    mockElectronAPI({
      deviceSyncStart: async (_p: { target: string }) => ({
        ok: true,
        summary: {
          calls: { inserted: 3, skipped: 0 },
          sms: { inserted: 5, skipped: 1 },
          skippedByCapability: ['mms'],
        },
      }),
    });
    const r = await store.syncHistory('c1');
    expect(r.ok).toBe(true);
    const e = store.syncProgress['c1']!;
    expect(e.phase).toBe('completed');
    expect(e.completed?.skippedByCapability).toEqual(['mms']);
  });

  it('IPC 失败（无通道/未监控）：ok:false + error，不写进度条目', async () => {
    const store = useDevicesStore();
    mockElectronAPI({
      // ⑤a 主进程失败语义：message||error 已归并进 error（④a D-3 三层删除后唯一字段）
      deviceSyncStart: async (_p: { target: string }) => ({ ok: false, error: '设备未处于监控状态' }),
    });
    const r = await store.syncHistory('candev_1');
    expect(r).toEqual({ ok: false, error: '设备未处于监控状态' });
    expect(Object.keys(store.syncProgress)).toHaveLength(0);
  });

  it('IPC 抛错（context 异常）：捕获为 {ok:false,error}，不冒出 rejection', async () => {
    const store = useDevicesStore();
    mockElectronAPI({
      deviceSyncStart: async () => {
        throw new Error('ipc blown');
      },
    });
    const r = await store.syncHistory('candev_1');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('ipc blown');
  });

  it('cancelSync 转发 target', async () => {
    const calls: string[] = [];
    mockElectronAPI({
      deviceSyncCancel: async (p: { target: string }) => {
        calls.push(p.target);
        return { ok: true };
      },
    });
    const store = useDevicesStore();
    const r = await store.cancelSync('candev_1');
    expect(r.ok).toBe(true);
    expect(calls).toEqual(['candev_1']);
  });

  it('syncingDevices：进行中条目同时含 target 键与事件裸 serial 键（旧裸表反查）', () => {
    const store = useDevicesStore();
    store.syncProgress['candev_1'] = {
      phase: 'sms',
      serial: 'ABC123',
      calls: { current: 0, total: 0 },
      sms: { current: 3, total: 20 },
    } as SyncProgressEntry;
    store.syncProgress['legacy_serial_X'] = {
      phase: 'calls',
      calls: { current: 1, total: 9 },
    } as SyncProgressEntry;
    store.syncProgress['done_dev'] = {
      phase: 'completed',
      completed: null,
    } as SyncProgressEntry;
    expect(store.syncingDevices.has('candev_1')).toBe(true);
    expect(store.syncingDevices.has('ABC123')).toBe(true); // 裸 serial 反查
    expect(store.syncingDevices.has('legacy_serial_X')).toBe(true);
    expect(store.syncingDevices.has('done_dev')).toBe(false); // 终态不占位
  });
});

/**
 * T11a：同步事件写入唯一入口 handleSyncEvent（原 App.vue 三个监听的状态写
 * 逻辑收口进 store）。表驱动钉死：阶段进度写入、三终态链
 * （progress→completed / progress→cancelled / progress→error）、
 * 「promise 结果不得覆写事件终态」回归、事件缺失时 summary 落终态链。
 */
describe('devices store：handleSyncEvent（T11a 单写入点 + 时序不变量）', () => {
  let prevWindow: unknown;

  // ⑤b 换装：桥名同步更新（见上一 describe 注释；断言语义一字不动）
  function mockElectronAPI(overrides: Record<string, unknown> = {}) {
    (globalThis as Record<string, unknown>).window = {
      electronAPI: {
        deviceMonitored: async () => ({ rows: [] }),
        deviceMonitoredPhysical: async () => ({ rows: [] }),
        deviceSyncStart: async (_p: { target: string }) => ({ ok: true, summary: { calls: { inserted: 2, skipped: 1 } } }),
        deviceSyncCancel: async (_p: { target: string }) => ({ ok: true }),
        ...overrides,
      },
    };
  }

  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
    mockElectronAPI();
  });

  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  type ProgressStep = { serial: string; canonicalId?: string | null; phase: string; current: number; total: number; pdfCount?: number };

  it('返回进度键 = canonicalId || serial（App 事件流/toast 与 store 同一键口径）', () => {
    const store = useDevicesStore();
    expect(
      store.handleSyncEvent('error', { serial: 'ABC123', canonicalId: 'candev_1', error: 'x' }),
    ).toBe('candev_1');
    expect(
      store.handleSyncEvent('error', { serial: 'LEGACY', canonicalId: null, error: 'x' }),
    ).toBe('LEGACY');
  });

  it('无条目时以 initialSyncEntry 建条目（三阶段 0/0 + 裸 serial 记录）', () => {
    const store = useDevicesStore();
    store.handleSyncEvent('progress', {
      serial: 'ABC123', canonicalId: 'candev_1', phase: 'starting', current: 0, total: 0,
    });
    const e = store.syncProgress['candev_1']!;
    expect(e.serial).toBe('ABC123');
    expect(e.calls).toEqual({ current: 0, total: 0 });
    expect(e.sms).toEqual({ current: 0, total: 0 });
    expect(e.mms).toEqual({ current: 0, total: 0 });
  });

  // 表驱动：进度事件按阶段写入对应槽位（与收口前 App.vue 监听逐字段一致）
  const progressCases: Array<{ name: string; steps: ProgressStep[]; expect: (e: SyncProgressEntry) => void }> = [
    {
      name: 'calls 阶段只写 calls 槽，其余保持初始 0/0',
      steps: [{ serial: 'S1', canonicalId: 'c1', phase: 'calls', current: 7, total: 20 }],
      expect: (e) => {
        expect(e.phase).toBe('calls');
        expect(e.calls).toEqual({ current: 7, total: 20 });
        expect(e.sms).toEqual({ current: 0, total: 0 });
        expect(e.pdfCount).toBeUndefined();
      },
    },
    {
      name: 'sms 阶段写 sms 槽并顺带 pdfCount',
      steps: [{ serial: 'S1', canonicalId: 'c1', phase: 'sms', current: 3, total: 9, pdfCount: 2 }],
      expect: (e) => {
        expect(e.phase).toBe('sms');
        expect(e.sms).toEqual({ current: 3, total: 9 });
        expect(e.pdfCount).toBe(2);
      },
    },
    {
      name: 'sms 后续事件无 pdfCount 时不覆盖已有值',
      steps: [
        { serial: 'S1', canonicalId: 'c1', phase: 'sms', current: 3, total: 9, pdfCount: 2 },
        { serial: 'S1', canonicalId: 'c1', phase: 'sms', current: 4, total: 9 },
      ],
      expect: (e) => {
        expect(e.sms).toEqual({ current: 4, total: 9 });
        expect(e.pdfCount).toBe(2);
      },
    },
    {
      name: 'mms 阶段只写 mms 槽，calls 水位保留',
      steps: [
        { serial: 'S1', canonicalId: 'c1', phase: 'calls', current: 7, total: 20 },
        { serial: 'S1', canonicalId: 'c1', phase: 'mms', current: 1, total: 5 },
      ],
      expect: (e) => {
        expect(e.mms).toEqual({ current: 1, total: 5 });
        expect(e.calls).toEqual({ current: 7, total: 20 });
      },
    },
    {
      name: '未知阶段只改 phase（防御，同旧行为）',
      steps: [
        { serial: 'S1', canonicalId: 'c1', phase: 'mms', current: 1, total: 5 },
        { serial: 'S1', canonicalId: 'c1', phase: 'weird', current: 0, total: 0 },
      ],
      expect: (e) => {
        expect(e.phase).toBe('weird');
        expect(e.mms).toEqual({ current: 1, total: 5 });
      },
    },
  ];
  for (const c of progressCases) {
    it(`progress：${c.name}`, () => {
      const store = useDevicesStore();
      for (const s of c.steps) store.handleSyncEvent('progress', s);
      c.expect(store.syncProgress['c1']!);
    });
  }

  it('终态链 progress→completed：completed 事件落权威终态（汇总写入 + 三阶段水位保留）', () => {
    const store = useDevicesStore();
    store.handleSyncEvent('progress', { serial: 'S1', canonicalId: 'c1', phase: 'calls', current: 5, total: 5 });
    store.handleSyncEvent('completed', {
      serial: 'S1', canonicalId: 'c1',
      calls: { inserted: 4, skipped: 1 },
      sms: { inserted: 2, skipped: 0, pdfCount: 1 },
      mms: { inserted: 0, skipped: 0 },
    });
    const e = store.syncProgress['c1']!;
    expect(e.phase).toBe('completed');
    expect(isSyncTerminal(e)).toBe(true);
    expect(e.completed).toEqual({
      calls: { inserted: 4, skipped: 1 },
      sms: { inserted: 2, skipped: 0, pdfCount: 1 },
      mms: { inserted: 0, skipped: 0 },
      cancelled: undefined,
    });
    expect(e.calls).toEqual({ current: 5, total: 5 }); // 进度水位不被终态事件抹掉
  });

  it('E4B：completed 事件完整透传 summary——skippedByCapability 不再被手工挑键丢掉', () => {
    const store = useDevicesStore();
    store.handleSyncEvent('progress', { serial: 'S1', canonicalId: 'c1', phase: 'sms', current: 2, total: 2 });
    store.handleSyncEvent('completed', {
      serial: 'S1', canonicalId: 'c1',
      calls: { inserted: 4, skipped: 1 },
      sms: { inserted: 2, skipped: 0, pdfCount: 1 },
      skippedByCapability: ['mms'],
    });
    const e = store.syncProgress['c1']!;
    expect(e.phase).toBe('completed');
    // 事件路径（T11a 唯一写入点）必须保留 E3A 的能力跳过字段——E3B 灰「已跳过」行的唯一数据源
    expect(e.completed?.skippedByCapability).toEqual(['mms']);
    // mms 槽仍 0/0（被剔除类从未发起查询，skip ≠ queryFailed）
    expect(e.mms).toEqual({ current: 0, total: 0 });
  });

  it('E4B：completed 事件无 additive 字段 ⇒ 旧形状等价（calls/sms/mms/cancelled/error 不丢）', () => {
    const store = useDevicesStore();
    store.handleSyncEvent('completed', {
      serial: 'S1', canonicalId: 'c1',
      calls: { inserted: 4, skipped: 1 },
      sms: { inserted: 2, skipped: 0, pdfCount: 1 },
      mms: { inserted: 0, skipped: 0 },
      cancelled: true,
      error: 'sms phase aborted',
    });
    const e = store.syncProgress['c1']!;
    // 完整 summary 落库（serial/canonicalId 传输壳剔除）；含 error/cancelled 等全字段
    expect(e.completed).toEqual({
      calls: { inserted: 4, skipped: 1 },
      sms: { inserted: 2, skipped: 0, pdfCount: 1 },
      mms: { inserted: 0, skipped: 0 },
      cancelled: true,
      error: 'sms phase aborted',
    });
  });

  it('终态链 progress→cancelled：completed 事件带 cancelled:true ⇒ 终态且汇总标记取消', () => {
    const store = useDevicesStore();
    store.handleSyncEvent('progress', { serial: 'S1', canonicalId: 'c1', phase: 'sms', current: 1, total: 50 });
    store.handleSyncEvent('completed', {
      serial: 'S1', canonicalId: 'c1',
      calls: { inserted: 0, skipped: 0 },
      sms: { inserted: 1, skipped: 0, pdfCount: 0 },
      mms: { inserted: 0, skipped: 0 },
      cancelled: true,
    });
    const e = store.syncProgress['c1']!;
    expect(e.phase).toBe('completed');
    expect(e.completed?.cancelled).toBe(true);
    expect(store.syncingDevices.has('c1')).toBe(false); // 取消也算终态，按钮复原
  });

  it('终态链 progress→error：error 事件落终态 + 错误文本', () => {
    const store = useDevicesStore();
    store.handleSyncEvent('progress', { serial: 'S1', canonicalId: 'c1', phase: 'calls', current: 2, total: 8 });
    store.handleSyncEvent('error', { serial: 'S1', canonicalId: 'c1', error: 'adb offline' });
    const e = store.syncProgress['c1']!;
    expect(e.phase).toBe('error');
    expect(e.error).toBe('adb offline');
    expect(isSyncTerminal(e)).toBe(true);
  });

  // ---- 时序不变量回归：事件先于 promise 到达，promise 侧不得覆写事件终态 ----

  it('不变量：completed 事件先到，syncHistory 后 resolve ⇒ 事件数据原样保留', async () => {
    const store = useDevicesStore();
    mockElectronAPI({
      deviceSyncStart: async (_p: { target: string }) => ({
        ok: true,
        summary: { calls: { inserted: 999, skipped: 0 } }, // 与事件不一致的“陷阱”数据
      }),
    });
    store.handleSyncEvent('progress', { serial: 'S1', canonicalId: 'c1', phase: 'calls', current: 5, total: 5 });
    store.handleSyncEvent('completed', {
      serial: 'S1', canonicalId: 'c1',
      calls: { inserted: 5, skipped: 0 },
      sms: { inserted: 0, skipped: 0, pdfCount: 0 },
      mms: { inserted: 0, skipped: 0 },
    });
    const r = await store.syncHistory('c1'); // promise 在事件之后才 resolve
    expect(r.ok).toBe(true);
    const e = store.syncProgress['c1']!;
    expect(e.calls).toEqual({ current: 5, total: 5 });
    expect(e.completed?.calls?.inserted).toBe(5); // 未被 999 覆写
  });

  it('不变量：error 事件先到，syncHistory 后 resolve ⇒ 不被 summary 翻成 completed', async () => {
    const store = useDevicesStore();
    mockElectronAPI({
      deviceSyncStart: async (_p: { target: string }) => ({
        ok: true,
        summary: { calls: { inserted: 1, skipped: 0 } },
      }),
    });
    store.handleSyncEvent('progress', { serial: 'S1', canonicalId: 'c1', phase: 'calls', current: 1, total: 9 });
    store.handleSyncEvent('error', { serial: 'S1', canonicalId: 'c1', error: 'boom' });
    await store.syncHistory('c1');
    const e = store.syncProgress['c1']!;
    expect(e.phase).toBe('error');
    expect(e.error).toBe('boom');
  });

  it('事件缺失（多窗口迟注册）：progress/completed 都没到 ⇒ syncHistory 用 res.summary 直接落终态', async () => {
    const store = useDevicesStore();
    mockElectronAPI({
      deviceSyncStart: async (_p: { target: string }) => ({
        ok: true,
        summary: { calls: { inserted: 3, skipped: 2 }, cancelled: false },
      }),
    });
    const r = await store.syncHistory('c1');
    expect(r.ok).toBe(true);
    const e = store.syncProgress['c1']!;
    expect(e.phase).toBe('completed');
    expect(e.calls).toEqual({ current: 5, total: 5 });
  });
});
