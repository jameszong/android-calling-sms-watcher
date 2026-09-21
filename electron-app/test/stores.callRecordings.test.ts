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
