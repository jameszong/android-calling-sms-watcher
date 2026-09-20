/**
 * T15a：preload 反订阅补齐后的「订阅搬家」store 级回归。
 * ③b 归属迁移：court-docs-arrived / legal-docs-uploaded 的注册点从 cases store
 * 迁到 documents store——cases 段新增「文书两频道零注册」守卫，documents 段复刻同口径。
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
import { useDocumentsStore } from '../src/stores/documents';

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

/* ------------------------------------------------------------------ */
/* cases store：③b 后只挂 cases-changed（文书两事件迁往 documents store） */
/* ------------------------------------------------------------------ */

describe('T15a/③b · cases store attach/detach', () => {
  // ①b：loadList 换源 caseListV2（注册点/顺序/回调契约不变，仅 mock 键与行形状跟随 V2）
  type CaseListFn = () => Promise<{ rows: unknown[]; total: number }>;
  function casesApi(b: ReturnType<typeof makeBridge>, caseListV2?: CaseListFn) {
    return b.makeApi({ caseListV2: caseListV2 ?? (async () => ({ rows: [], total: 0 })) });
  }

  it('attach() 只注册 cases-changed 一频道；文书两频道零注册（旧监听归属不得回归）；detach 全卸、重挂不叠', () => {
    const b = makeBridge();
    setApi(casesApi(b));
    const store = useCasesStore();
    store.attach({});
    expect(b.counts['cases-changed']).toBe(1);
    expect(b.counts['court-docs-arrived'] ?? 0).toBe(0);
    expect(b.counts['legal-docs-uploaded'] ?? 0).toBe(0);
    store.attach({}); // 幂等重挂
    expect(b.live['cases-changed']).toHaveLength(1);
    store.detach();
    expect(b.offs['cases-changed']).toBeGreaterThanOrEqual(1);
    expect(b.live['cases-changed']).toHaveLength(0);
  });

  it('cases-changed 先 store 内 loadList 再同步回调；detach 后事件不再触发', async () => {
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
      onCasesChanged: () => seq.push(`changed:${listCalls}`),
    });
    b.fire('cases-changed', undefined);
    expect(seq).toEqual(['changed:1']); // 回调触发时 loadList 已发起（同序不变）
    await new Promise((r) => setTimeout(r, 0));
    expect(store.rows).toHaveLength(1); // loadList 完成后行已入库
    store.detach();
    b.fire('cases-changed', undefined);
    expect(listCalls).toBe(1); // 反订阅生效
  });
});

/* ------------------------------------------------------------------ */
/* ③b：文书事件归属 documents store（注册点迁移后的同口径守卫）           */
/* ------------------------------------------------------------------ */

describe('T15a/③b · documents store attach/detach', () => {
  const CHANNELS = ['court-docs-arrived', 'legal-docs-uploaded'] as const;

  function docsApi(b: ReturnType<typeof makeBridge>, query?: () => Promise<unknown>) {
    return b.makeApi({
      caseListV2: async () => ({ rows: [], total: 0 }),
      documentsQuery: query ?? (async () => ({ rows: [], total: 0 })),
      documentsCount: async () => 0,
      documentsSuggestions: async () => [],
      docRulesList: async () => [],
    });
  }

  it('attach()：文书两频道恰好各一次；重复 attach 不叠；cases-changed 零注册（归属互斥）', () => {
    const b = makeBridge();
    setApi(docsApi(b));
    const store = useDocumentsStore();
    store.attach({});
    for (const ch of CHANNELS) expect(b.counts[ch], ch).toBe(1);
    expect(b.counts['cases-changed'] ?? 0).toBe(0);
    store.attach({}); // 幂等重挂（先卸再装）
    for (const ch of CHANNELS) expect(b.live[ch], ch).toHaveLength(1);
    store.detach();
    for (const ch of CHANNELS) {
      expect(b.offs[ch], ch).toBeGreaterThanOrEqual(1);
      expect(b.live[ch], ch).toHaveLength(0);
    }
  });

  it('court-docs / legal-docs 均先 store 内 refreshPage（文书读面自刷），再同步回调 App 副作用，载荷透传', async () => {
    const b = makeBridge();
    let queryCalls = 0;
    setApi(
      docsApi(b, async () => {
        queryCalls += 1;
        return { rows: [], total: 0 };
      }),
    );
    const store = useDocumentsStore();
    const seq: string[] = [];
    store.attach({
      onCourtDocsArrived: (d) => {
        // 回调触发时 refreshPage 已发起（App 侧案件列表/传票缓存挂在此回调后，序不变）
        seq.push(`docs:${d.serial}:${d.count}:${queryCalls}`);
      },
      onLegalDocsUploaded: (d) => seq.push(`legal:${d.uploaded.length}:${queryCalls}`),
    });
    b.fire('court-docs-arrived', { serial: 'S1', smsId: 7, count: 2 });
    b.fire('legal-docs-uploaded', { uploaded: [1, 2].map((id) => ({ id })), subpoenas: [] });
    // refreshPage = load + refreshArrivals 各发起一次 documentsQuery（回调前已同步发出）；
    // 数字为回调时点的 queryCalls 快照（第二次 fire 落在 in-flight 去重内，仍为 2）
    expect(seq).toHaveLength(2);
    expect(seq[0]).toMatch(/^docs:S1:2:([2-9]|\d{2,})$/);
    expect(seq[1]).toMatch(/^legal:2:/);
    await new Promise((r) => setTimeout(r, 0));
    store.detach();
  });

  it('detach 后事件不再触发读面刷新 / 回调', async () => {
    const b = makeBridge();
    let queryCalls = 0;
    setApi(
      docsApi(b, async () => {
        queryCalls += 1;
        return { rows: [], total: 0 };
      }),
    );
    const store = useDocumentsStore();
    let cb = 0;
    store.attach({ onCourtDocsArrived: () => (cb += 1) });
    store.detach();
    b.fire('court-docs-arrived', { serial: 'S', smsId: 1, count: 1 });
    await Promise.resolve();
    expect(queryCalls).toBe(0);
    expect(cb).toBe(0);
  });
});
