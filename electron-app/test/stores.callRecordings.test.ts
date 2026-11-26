/**
 * T11c：录音设置读写与首页 recent 归口 stores/callRecordings.ts。
 * 钉死：① getSettings/updateSettings/testCapture/loadRecent 的 IPC 转发形状
 * 与原组件直调路径逐字段一致（masked 密钥回读只是透传，不改写不解读）；
 * ② updateSettings 成功后 view 回传 + 运行态 settings 同步；
 * ③ loadRecent 固定 limit=3/order=desc、失败清空的旧行为。
 * mock window.electronAPI（environment=node），零真实 IPC。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useCallRecordingsStore, type CallAudioState } from '../src/stores/callRecordings';

let prevWindow: unknown;

function mockElectronAPI(handlers: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).window = { electronAPI: handlers };
}

const VIEW = {
  enabled: true,
  source: 'voice-call',
  dir: 'D:\\录音',
  rawKeepDays: 7,
  scrcpyPath: '',
  asrEnabled: false,
  asrBase: 'https://api.xiaomimimo.com/v1',
  asrModel: 'mimo-v2.5-asr',
  asrLanguage: 'zh',
  asrMaxSec: 180,
  asrDialogue: true,
  asrRpm: 80,
  asrTpm: 9000,
  asrConsentAt: '',
  warnOnConflict: true,
  pauseMirrorHint: true,
  uplinkMode: 'off',
  asrApiKeyMasked: '••••9abc',
  asrKeyConfigured: true,
};

describe('callRecordings store：设置读写归口（T11c）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });

  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('getSettings 薄转发后端信封：view 原样透传（masked 字段不改写不解读）', async () => {
    mockElectronAPI({ callAudioGetSettings: async () => ({ ok: true, view: VIEW }) });
    const store = useCallRecordingsStore();
    const res = await store.getSettings();
    expect(res.ok).toBe(true);
    expect(res.view!.asrApiKeyMasked).toBe('••••9abc');
    expect(res.view!.asrKeyConfigured).toBe(true);
  });

  it('updateSettings 成功：{ok, view} 回传 + 运行态 settings 就地同步（不再多发一次 get-state）', async () => {
    let stateCalls = 0;
    mockElectronAPI({
      callAudioUpdateSettings: async () => ({ ok: true, error: null, view: { ...VIEW, enabled: false } }),
      callAudioGetState: async () => {
        stateCalls += 1;
        return { ok: true };
      },
    });
    const store = useCallRecordingsStore();
    store.state = { enabled: true, settings: VIEW } as unknown as CallAudioState;
    const res = await store.updateSettings({ enabled: false });
    expect(res.ok).toBe(true);
    expect(res.view!.enabled).toBe(false); // 组件用 view 刷新草稿基线
    expect(store.state!.settings.enabled).toBe(false);
    expect(stateCalls).toBe(0);
  });

  it('updateSettings 失败：{ok:false, error} + 回读运行态兜底', async () => {
    let stateCalls = 0;
    mockElectronAPI({
      callAudioUpdateSettings: async () => ({ ok: false, error: '门禁未过', view: VIEW }),
      callAudioGetState: async () => {
        stateCalls += 1;
        return { ok: true };
      },
    });
    const store = useCallRecordingsStore();
    const res = await store.updateSettings({ asrEnabled: true });
    expect(res.ok).toBe(false);
    expect(res.error).toBe('门禁未过');
    expect(stateCalls).toBe(1);
  });

  it('testCapture 信封原样转发（含失败原因；自检行组织留在组件）', async () => {
    const seen: unknown[] = [];
    mockElectronAPI({
      callAudioTestCapture: async (args: unknown) => {
        seen.push(args);
        return { ok: false, error: '设备未连接', result: undefined };
      },
    });
    const store = useCallRecordingsStore();
    const res = await store.testCapture('S1', 5, 'voice-call');
    expect(res.ok).toBe(false);
    expect(res.error).toBe('设备未连接');
    expect(seen).toEqual([{ serial: 'S1', seconds: 5, source: 'voice-call' }]);
  });

  describe('loadRecent（首页最近 3 条，原 HomeCard 直调 callAudioList 逐字收口）', () => {
    it('ok：固定 limit=3 / order=desc 查询，结果截到 3 条', async () => {
      let args: Record<string, unknown> | null = null;
      mockElectronAPI({
        callAudioList: async (opts: Record<string, unknown>) => {
          args = opts;
          return { ok: true, rows: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }], total: 4 };
        },
      });
      const store = useCallRecordingsStore();
      await store.loadRecent();
      expect(args).toEqual({ limit: 3, order: 'desc' });
      expect(store.recent.map((r) => r.id)).toEqual([1, 2, 3]);
    });

    // 表驱动：失败面一律清空（与旧组件 catch / ok:false 分支一致）
    const failCases: Array<{ name: string; handlers: Record<string, unknown> }> = [
      {
        name: 'ok:false',
        handlers: { callAudioList: async () => ({ ok: false, error: 'db busy', rows: [], total: 0 }) },
      },
      {
        name: 'IPC 抛错',
        handlers: {
          callAudioList: async () => {
            throw new Error('ipc blown');
          },
        },
      },
    ];
    for (const c of failCases) {
      it(`失败面（${c.name}）：recent 清空、不冒出异常`, async () => {
        mockElectronAPI(c.handlers);
        const store = useCallRecordingsStore();
        store.recent = [{ id: 9 }] as never;
        await store.loadRecent();
        expect(store.recent).toEqual([]);
      });
    }
  });
});

/**
 * P0-5（2026-11-26）：transcribe 透传 forceResubmit；updateSettings 返回 clearedTaskIds。
 * 后端契约：callAudioTranscribe(id, {now?, forceResubmit?})；callAudioUpdateSettings
 * 返回 {ok,error,view,clearedTaskIds?}（仅在语种实际变化时出现）。
 */
describe('callRecordings store：P0-5 transcribe forceResubmit + clearedTaskIds', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('transcribe(id, {now:true, forceResubmit:true})：opts 原样透传到 IPC', async () => {
    let args: Record<string, unknown> | null = null;
    mockElectronAPI({
      callAudioTranscribe: async (_id: number, opts: Record<string, unknown>) => {
        args = opts;
        return { ok: true };
      },
      callAudioGetState: async () => ({ ok: true }),
    });
    const store = useCallRecordingsStore();
    const res = await store.transcribe(42, { now: true, forceResubmit: true });
    expect(res.ok).toBe(true);
    expect(args).not.toBeNull();
    expect(args).toEqual({ now: true, forceResubmit: true });
  });

  it('transcribe(id, {now:true})：不带 forceResubmit 时该键为 undefined（不伪造）', async () => {
    let args: Record<string, unknown> | null = null;
    mockElectronAPI({
      callAudioTranscribe: async (_id: number, opts: Record<string, unknown>) => {
        args = opts;
        return { ok: true };
      },
      callAudioGetState: async () => ({ ok: true }),
    });
    const store = useCallRecordingsStore();
    await store.transcribe(42, { now: true });
    expect(args).toEqual({ now: true });
    expect(args!.forceResubmit).toBeUndefined();
  });

  it('updateSettings 成功且带 clearedTaskIds：原样透传到返回值', async () => {
    mockElectronAPI({
      callAudioUpdateSettings: async () => ({
        ok: true,
        error: null,
        view: VIEW,
        clearedTaskIds: [7, 9],
      }),
      callAudioGetState: async () => ({ ok: true }),
    });
    const store = useCallRecordingsStore();
    const res = await store.updateSettings({ asrLanguage: 'auto' });
    expect(res.ok).toBe(true);
    expect(res.clearedTaskIds).toEqual([7, 9]);
  });

  it('updateSettings 成功但无 clearedTaskIds：返回 undefined（不吞字段语义）', async () => {
    mockElectronAPI({
      callAudioUpdateSettings: async () => ({ ok: true, error: null, view: VIEW }),
      callAudioGetState: async () => ({ ok: true }),
    });
    const store = useCallRecordingsStore();
    const res = await store.updateSettings({ rawKeepDays: 30 });
    expect(res.ok).toBe(true);
    expect(res.clearedTaskIds).toBeUndefined();
  });
});

/**
 * ⑩a §3：统计条「待确认」改走后端现成参数 pendingOnly（与 stats.pending 同 SQL 口径）。
 * 钉三件事：showPending 置位且清其余筛选、buildOpts 仅在该位时产 pendingOnly、
 * resetFilters 复位该位（旧 decision='pending' 深链口径不再复用）。
 */
describe('callRecordings store：⑩a pendingOnly 口径', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('showPending：清其余筛选 + 发 pendingOnly:true，不再发 keepDecision:null', async () => {
    let opts: Record<string, unknown> | null = null;
    mockElectronAPI({
      callAudioList: async (o: Record<string, unknown>) => {
        opts = o;
        return { ok: true, rows: [], total: 0 };
      },
    });
    const store = useCallRecordingsStore();
    store.filters.deviceSerial = 'S1';
    store.filters.decision = 'discarded';
    await store.showPending();
    expect(opts).not.toBeNull();
    expect(opts!.pendingOnly).toBe(true);
    expect('keepDecision' in opts!).toBe(false);
    expect(opts!.deviceSerial).toBeUndefined();
    expect(store.filters.deviceSerial).toBe('');
    expect(store.filters.decision).toBe('');
    expect(store.filters.pendingOnly).toBe(true);
  });

  it('普通 load 不带 pendingOnly 键；decision=pending（下拉旧筛选项）仍走 keepDecision:null', async () => {
    const seen: Array<Record<string, unknown>> = [];
    mockElectronAPI({
      callAudioList: async (o: Record<string, unknown>) => {
        seen.push(o);
        return { ok: true, rows: [], total: 0 };
      },
    });
    const store = useCallRecordingsStore();
    await store.load();
    store.filters.decision = 'pending';
    await store.load();
    expect('pendingOnly' in seen[0]).toBe(false);
    expect(seen[1].keepDecision).toBeNull();
    expect('pendingOnly' in seen[1]).toBe(false);
  });

  it('resetFilters 复位 pendingOnly（「总计」点击回全量）', async () => {
    mockElectronAPI({ callAudioList: async () => ({ ok: true, rows: [], total: 0 }) });
    const store = useCallRecordingsStore();
    await store.showPending();
    store.resetFilters();
    expect(store.filters.pendingOnly).toBe(false);
    await store.load();
    expect(store.filters.pendingOnly).toBe(false);
  });
});

/**
 * 2026-11-06「已丢弃 = 回收箱」：buildOpts 对所有活动视图（decision ≠ 'discarded'）
 * 一律带 excludeDiscarded:true，只有显式回收箱视图放开该键（省略＝不限，后端语义）。
 * 谓词 `(keep_decision IS NULL OR keep_decision = 1)` 单源在后端 listCallRecordings，
 * 本文件只钉渲染层传参形状——与 keepDecision 精确过滤 AND 叠加、互不覆盖。
 */
describe('callRecordings store：2026-11-06 excludeDiscarded 回收箱放开', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  /** 捕获一次 load() 实际下发的查询参数 */
  async function captureOpts(mutate?: (f: ReturnType<typeof useCallRecordingsStore>['filters']) => void) {
    let opts: Record<string, unknown> | null = null;
    mockElectronAPI({
      callAudioList: async (o: Record<string, unknown>) => {
        opts = o;
        return { ok: true, rows: [], total: 0 };
      },
    });
    const store = useCallRecordingsStore();
    mutate?.(store.filters);
    await store.load();
    return opts!;
  }

  it('默认 filters（总计视图）⇒ 下发 excludeDiscarded:true', async () => {
    const opts = await captureOpts();
    expect(opts.excludeDiscarded).toBe(true);
  });

  it('回收箱视图 decision=discarded ⇒ 不下发 excludeDiscarded（放开；keepDecision:0 保留）', async () => {
    const opts = await captureOpts((f) => { f.decision = 'discarded'; });
    expect('excludeDiscarded' in opts).toBe(false);
    expect(opts.keepDecision).toBe(0);
  });

  it('活动视图 decision=kept ⇒ 仍带 excludeDiscarded:true（与 keepDecision:1 AND 叠加）', async () => {
    const opts = await captureOpts((f) => { f.decision = 'kept'; });
    expect(opts.excludeDiscarded).toBe(true);
    expect(opts.keepDecision).toBe(1);
  });

  it('待确认深链 showPending ⇒ pendingOnly 与 excludeDiscarded 同发（待确认属活动视图）', async () => {
    let opts: Record<string, unknown> | null = null;
    mockElectronAPI({
      callAudioList: async (o: Record<string, unknown>) => {
        opts = o;
        return { ok: true, rows: [], total: 0 };
      },
    });
    const store = useCallRecordingsStore();
    await store.showPending();
    expect(opts!.pendingOnly).toBe(true);
    expect(opts!.excludeDiscarded).toBe(true);
  });
});

/**
 * ⑩-0B：每设备录音开关写出口（首页设备行开关经 store，组件零直调 IPC）。
 * F-1 收口（契约单一出处 types.d.ts:511-512）：persisted=false ⇔ 设备身份未识别
 * （legacy 裸 serial 且 registry 查无 canonical）= 未落 KV、仅运行态 no-op——
 * 本层同样不据此判败（成败判定只看 r.ok），但必须如实上浮（组件层按 warning 呈现，
 * 不得渲染为「已保存」）；无在线通道（仅 KV 落库）的正确组合 = persisted=true +
 * polling=false，同属成功。polling 不参与本层判败（未监测时轮询由 trackDevice 在
 * 设备接入时承接）。成功/失败后都重取 getState（回显弹回真值）。
 */
describe('callRecordings store：⑩-0B setDeviceEnabled（每设备录音开关）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('入参形状：{canonicalId, enabled} 原样透传（typed electronAPI，不走 api() any 桥）', async () => {
    let args: Record<string, unknown> | null = null;
    mockElectronAPI({
      callAudioSetDeviceEnabled: async (o: Record<string, unknown>) => {
        args = o;
        return { ok: true, error: null, persisted: true, polling: true };
      },
      callAudioGetState: async () => ({ ok: true, deviceEnabled: {} }),
    });
    const store = useCallRecordingsStore();
    await store.setDeviceEnabled('CANON-1', true);
    expect(args).toEqual({ canonicalId: 'CANON-1', enabled: true });
  });

  it('polling=false + persisted=false 的成功回显：ok:true 原样上浮，不判败、不抛', async () => {
    mockElectronAPI({
      callAudioSetDeviceEnabled: async () => ({ ok: true, error: null, persisted: false, polling: false }),
      callAudioGetState: async () => ({ ok: true, deviceEnabled: { 'CANON-1': true } }),
    });
    const store = useCallRecordingsStore();
    const r = await store.setDeviceEnabled('CANON-1', true);
    expect(r.ok).toBe(true);
    expect(r.error).toBeUndefined();
    expect(r.polling).toBe(false); // 只透传事实，判定留在调用方且只准看 r.ok
    expect(r.persisted).toBe(false);
  });

  it('离线只落 KV 的正确组合（persisted=true + polling=false）：判成功不判败不抛（F-1 收口，Tom 点 8）', async () => {
    mockElectronAPI({
      callAudioSetDeviceEnabled: async () => ({ ok: true, error: null, persisted: true, polling: false }),
      callAudioGetState: async () => ({ ok: true, deviceEnabled: { 'CANON-1': true } }),
    });
    const store = useCallRecordingsStore();
    const r = await store.setDeviceEnabled('CANON-1', true);
    expect(r.ok).toBe(true);
    expect(r.error).toBeUndefined();
    expect(r.persisted).toBe(true); // 离线≠未持久化：persisted=false 只对应身份未识别（types.d.ts:511-512）
    expect(r.polling).toBe(false); // 轮询未起由 trackDevice 承接，不参与判定
  });

  it('成功后重取 callAudioGetState：deviceEnabled 视图刷新到 deviceEnabledMap', async () => {
    let stateCalls = 0;
    mockElectronAPI({
      callAudioSetDeviceEnabled: async () => ({ ok: true, error: null, persisted: true, polling: true }),
      callAudioGetState: async () => {
        stateCalls += 1;
        return { ok: true, deviceEnabled: { 'CANON-1': true, 'CANON-2': false } };
      },
    });
    const store = useCallRecordingsStore();
    await store.setDeviceEnabled('CANON-1', true);
    expect(stateCalls).toBe(1);
    expect(store.deviceEnabledMap['CANON-1']).toBe(true);
    expect(store.deviceEnabledMap['CANON-2']).toBe(false);
  });

  it('校验失败（未达写层）：ok:false + error 上浮，无 persisted/polling 键也归 undefined；仍回读 getState 弹回真值', async () => {
    let stateCalls = 0;
    mockElectronAPI({
      callAudioSetDeviceEnabled: async () => ({ ok: false, error: 'canonicalId 不能为空' }),
      callAudioGetState: async () => {
        stateCalls += 1;
        return { ok: true, deviceEnabled: { 'CANON-1': false } };
      },
    });
    const store = useCallRecordingsStore();
    const r = await store.setDeviceEnabled('', false);
    expect(r.ok).toBe(false);
    expect(r.error).toBe('canonicalId 不能为空');
    expect(r.persisted).toBeUndefined();
    expect(r.polling).toBeUndefined();
    expect(stateCalls).toBe(1);
  });

  it('deviceEnabledMap：state 未取到给恒定空对象（UI 不判空也不炸）；键缺失按 false 消费', async () => {
    mockElectronAPI({ callAudioGetState: async () => ({ ok: true }) });
    const store = useCallRecordingsStore();
    expect(store.deviceEnabledMap).toEqual({});
    await store.loadState();
    expect(store.deviceEnabledMap).toEqual({});
  });
});

/**
 * P2-1：openDetail 的请求身份守卫与在途计数。
 * 现状 callAudio:get 是同步 handler + IPC FIFO，跨目标乱序不可达；但链路一旦异步化，
 * 晚到的旧应答会把 A 的行写进 B 的复核工作区＝证据错配，且布尔 loading 会被先完成者
 * 提前关掉。判据用 reviewId（全部调用点都只在 id 命中当前复核目标时发起）。
 */
describe('callRecordings store：P2-1 openDetail 身份守卫与在途计数', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  /** 可手动控制的 IPC 应答（模拟延迟/乱序） */
  function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it('并发 A/B：B 先回、A 晚到 ⇒ current 仍是 B；先完成者不提前关 loading', async () => {
    const pending: Record<number, ReturnType<typeof deferred<unknown>>> = {};
    mockElectronAPI({
      callAudioGet: (id: number) => {
        const d = deferred<unknown>();
        pending[id] = d;
        return d.promise;
      },
    });
    const store = useCallRecordingsStore();
    store.openReviewWorkspace(1);
    const pA = store.openDetail(1);
    store.openReviewWorkspace(2);
    const pB = store.openDetail(2);
    expect(store.detailLoading).toBe(true);

    pending[2].resolve({ ok: true, playable: true, row: { id: 2 } });
    await pB;
    expect(store.current?.id).toBe(2);
    expect(store.detailLoading).toBe(true); // A 仍在途：计数未归零，不得提前收 loading

    pending[1].resolve({ ok: true, playable: true, row: { id: 1 } });
    const resA = await pA;
    expect(resA.ok).toBe(true); // 被取代≠失败（不向用户弹错误）
    expect(store.current?.id).toBe(2); // 晚到的 A 不得覆盖 B
    expect(store.detailLoading).toBe(false);
  });

  it('关闭工作区后晚到的应答被丢弃（不复活 current）', async () => {
    const d = deferred<unknown>();
    mockElectronAPI({ callAudioGet: () => d.promise });
    const store = useCallRecordingsStore();
    store.openReviewWorkspace(5);
    const p = store.openDetail(5);
    store.closeReviewWorkspace();
    d.resolve({ ok: true, playable: true, row: { id: 5 } });
    const res = await p;
    expect(res.ok).toBe(true);
    expect(store.current).toBeNull();
    expect(store.detailLoading).toBe(false);
  });

  it('被取代请求的失败不上浮（不把旧目标错误报给新目标）', async () => {
    const d = deferred<unknown>();
    mockElectronAPI({ callAudioGet: () => d.promise });
    const store = useCallRecordingsStore();
    store.openReviewWorkspace(1);
    const p = store.openDetail(1);
    store.openReviewWorkspace(2);
    d.reject(new Error('ipc blown'));
    const res = await p;
    expect(res.ok).toBe(true);
    expect(store.notice).toBeNull();
    expect(store.detailLoading).toBe(false);
  });
});
