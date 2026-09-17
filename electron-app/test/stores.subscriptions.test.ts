/**
 * T15a：preload 反订阅补齐后的「订阅搬家」store 级回归。
 * 钉死三件事：
 *  ① devices/cases store 的 attach() 对每个频道**恰好注册一次**监听器，
 *     detach() 把注册时拿到的全部 unsubscribe **逐一调用**；
 *  ② detach→再 attach（以及 attach 未 detach 就重复 attach）**不叠监听**：
 *     活处理器恒为 1，一次事件只回调一次；
 *  ③ devices.attach 的回调在 handleSyncEvent 状态写**之后**同步触发，
 *     progress→completed 链与 T11a 时序不变量一致（回调里能读到已写入的终态）。
 * mock window.electronAPI（environment=node），零真实 IPC。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useDevicesStore } from '../src/stores/devices';
import { useCasesStore } from '../src/stores/cases';

type Handler = (data: any) => void;

/**
 * 假事件桥：仿 preload 的 on*（注册并返回 unsubscribe）。
 * counts = 注册次数；live = 当前活处理器；offs = unsubscribe 被调用次数。
 */
function makeBridge() {
  const live: Record<string, Handler[]> = {};
  const counts: Record<string, number> = {};
  const offs: Record<string, number> = {};
  function on(channel: string) {
    return (cb: Handler) => {
      live[channel] = live[channel] ?? [];
      live[channel].push(cb);
      counts[channel] = (counts[channel] ?? 0) + 1;
      let called = false;
      return () => {
        if (called) return;
        called = true;
        offs[channel] = (offs[channel] ?? 0) + 1;
        live[channel] = live[channel].filter((h) => h !== cb);
      };
    };
  }
  return {
    live,
    counts,
    offs,
    fire(channel: string, data: unknown) {
      for (const h of [...(live[channel] ?? [])]) h(data);
    },
    makeApi(extra: Record<string, unknown> = {}) {
      return {
        onSyncProgress: on('sync-progress'),
        onSyncCompleted: on('sync-completed'),
        onSyncError: on('sync-error'),
        onDeviceError: on('device-error'),
        onCasesChanged: on('cases-changed'),
        onCourtDocsArrived: on('court-docs-arrived'),
        onLegalDocsUploaded: on('legal-docs-uploaded'),
        ...extra,
      };
    },
  };
}

let prevWindow: unknown;
function setApi(api: unknown) {
  (globalThis as Record<string, unknown>).window = { electronAPI: api };
}

beforeEach(() => {
  prevWindow = (globalThis as Record<string, unknown>).window;
  setActivePinia(createPinia());
});
afterEach(() => {
  (globalThis as Record<string, unknown>).window = prevWindow;
});

/* ------------------------------------------------------------------ */
/* devices store：同步三事件 + device-error                              */
/* ------------------------------------------------------------------ */

describe('T15a · devices store attach/detach', () => {
  const CHANNELS = ['sync-progress', 'sync-completed', 'sync-error', 'device-error'] as const;

  it('attach()：每频道恰好注册一次；detach()：每个注册的 unsubscribe 恰好调用一次', () => {
    const b = makeBridge();
    setApi(b.makeApi());
    const store = useDevicesStore();
    store.attach({});
    for (const ch of CHANNELS) {
      expect(b.counts[ch], ch).toBe(1);
      expect(b.live[ch]).toHaveLength(1);
    }
    store.detach();
    for (const ch of CHANNELS) {
      expect(b.offs[ch], ch).toBe(1);
      expect(b.live[ch]).toHaveLength(0);
    }
  });

  it('detach→再 attach 不叠监听（活处理器计数仍 1）；attach 未 detach 就重复调用同样不叠', () => {
    const b = makeBridge();
    setApi(b.makeApi());
    const store = useDevicesStore();
    store.attach({});
    store.detach();
    store.attach({});
    store.attach({}); // 幂等：内部先卸再装
    let cbCount = 0;
    store.attach({ onSyncError: () => (cbCount += 1) });
    b.fire('sync-error', { serial: 'S', canonicalId: null, error: 'x' });
    expect(cbCount).toBe(1); // 一次事件只回调一次 ⇒ 监听未叠加
    for (const ch of CHANNELS) expect(b.live[ch], ch).toHaveLength(1);
  });

  it('回调在状态写之后同步触发：progress→completed 链（T11a 时序不变量）', () => {
    const b = makeBridge();
    setApi(b.makeApi());
    const store = useDevicesStore();
    const seq: string[] = [];
    store.attach({
      onSyncProgress: (data, key) => {
        seq.push(`progress:${key}:${store.syncProgress[key]?.phase}`);
        void data;
      },
      onSyncCompleted: (data, key) => {
        // 回调触发时终态必须已写入（若先回调后写，这里读到的还是进行中）
        seq.push(`completed:${key}:${store.syncProgress[key]?.phase}`);
        void data;
      },
      onSyncError: (_data, key) => {
        seq.push(`error:${key}:${store.syncProgress[key]?.phase}`);
      },
    });
    b.fire('sync-progress', { serial: 'S1', canonicalId: 'C1', phase: 'calls', current: 1, total: 2 });
    b.fire('sync-progress', { serial: 'S1', canonicalId: 'C1', phase: 'sms', current: 2, total: 4, pdfCount: 1 });
    b.fire('sync-completed', {
      serial: 'S1',
      canonicalId: 'C1',
      calls: { inserted: 5, skipped: 0 },
      sms: { inserted: 3, skipped: 1, pdfCount: 1 },
      mms: { inserted: 0, skipped: 0 },
    });
    b.fire('sync-error', { serial: 'S2', canonicalId: null, error: 'boom' });
    expect(seq).toEqual([
      'progress:C1:calls',
      'progress:C1:sms',
      'completed:C1:completed',
      'error:S2:error',
    ]);
    // 键口径 = canonicalId || serial（handleSyncEvent 唯一出处，行为不变）
    expect(store.syncProgress.C1.completed).toEqual({
      calls: { inserted: 5, skipped: 0 },
      sms: { inserted: 3, skipped: 1, pdfCount: 1 },
      mms: { inserted: 0, skipped: 0 },
      cancelled: undefined,
    });
    expect(store.syncProgress.C1.pdfCount).toBe(1);
  });

  it('device-error 载荷原样转发；detach 后不再收（反订阅生效）', () => {
    const b = makeBridge();
    setApi(b.makeApi());
    const store = useDevicesStore();
    let deviceErr: unknown = null;
    store.attach({ onDeviceError: (d) => (deviceErr = d) });
    b.fire('device-error', { serial: 'S9', error: 'adb offline' });
    expect(deviceErr).toEqual({ serial: 'S9', error: 'adb offline' });
    store.detach();
    b.fire('device-error', { serial: 'S9', error: 'again' });
    expect(deviceErr).toEqual({ serial: 'S9', error: 'adb offline' }); // detach 后不再收
  });
});

/* ------------------------------------------------------------------ */
/* cases store：cases-changed / court-docs / legal-docs（双头消除属主） */
/* ------------------------------------------------------------------ */

describe('T15a · cases store attach/detach', () => {
  const CHANNELS = ['cases-changed', 'court-docs-arrived', 'legal-docs-uploaded'] as const;

  // ①b：loadList 换源 caseListV2（注册点/顺序/回调契约不变，仅 mock 键与行形状跟随 V2）
  type CaseListFn = () => Promise<{ rows: unknown[]; total: number }>;
  function casesApi(b: ReturnType<typeof makeBridge>, caseListV2?: CaseListFn) {
    return b.makeApi({ caseListV2: caseListV2 ?? (async () => ({ rows: [], total: 0 })) });
  }

  it('attach()：每频道恰好一次；detach() 全量反订阅；重复 attach 不叠', () => {
    const b = makeBridge();
    setApi(casesApi(b));
    const store = useCasesStore();
    store.attach({});
    for (const ch of CHANNELS) expect(b.counts[ch], ch).toBe(1);
    store.attach({}); // 幂等重挂
    for (const ch of CHANNELS) expect(b.live[ch], ch).toHaveLength(1);
    store.detach();
    for (const ch of CHANNELS) {
      expect(b.offs[ch], ch).toBeGreaterThanOrEqual(1);
      expect(b.live[ch], ch).toHaveLength(0);
    }
  });

  it('court-docs / legal-docs / cases-changed 均先 store 内刷列表，再同步回调 App 副作用', async () => {
    const b = makeBridge();
    let listCalls = 0;
    setApi(
      casesApi(b, async () => {
        listCalls += 1;
        return {
          rows: [
            {
              id: 1,
              status: 'active',
              case_type: 'civil',
              case_numbers: [{ id: 10, case_number: '（2026）京0105民初1号', type_code: '民初', stage: 'first', is_primary: 1 }],
              party_summary: { plaintiff: 1, defendant: 1, third_party: 0, agents: 0, label: '原1被1' },
            },
          ],
          total: 1,
        };
      }),
    );
    const store = useCasesStore();
    const seq: string[] = [];
    store.attach({
      onCourtDocsArrived: (d) => {
        // 回调触发时 loadList 已发起（与旧「CasesPage 监听先、App 监听后」同序）
        seq.push(`docs:${d.serial}:${d.count}:${listCalls}`);
      },
      onLegalDocsUploaded: (d) => seq.push(`legal:${d.uploaded.length}:${listCalls}`),
      onCasesChanged: () => seq.push(`changed:${listCalls}`),
    });
    b.fire('court-docs-arrived', { serial: 'S1', smsId: 7, count: 2 });
    b.fire('legal-docs-uploaded', { uploaded: [1, 2].map((id) => ({ id })), subpoenas: [] });
    b.fire('cases-changed', undefined);
    expect(seq).toEqual(['docs:S1:2:1', 'legal:2:2', 'changed:3']);
    await new Promise((r) => setTimeout(r, 0));
    expect(store.rows).toHaveLength(1); // loadList 完成后行已入库
  });

  it('detach 后事件不再触发 loadList / 回调', async () => {
    const b = makeBridge();
    let listCalls = 0;
    setApi(
      casesApi(b, async () => {
        listCalls += 1;
        return { rows: [], total: 0 };
      }),
    );
    const store = useCasesStore();
    let cb = 0;
    store.attach({ onCourtDocsArrived: () => (cb += 1) });
    store.detach();
    b.fire('court-docs-arrived', { serial: 'S', smsId: 1, count: 1 });
    await Promise.resolve();
    expect(listCalls).toBe(0);
    expect(cb).toBe(0);
  });
});
