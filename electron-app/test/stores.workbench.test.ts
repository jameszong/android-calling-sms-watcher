/**
 * 切片②b：stores/workbench + stores/hearings + workbenchDisplay 守卫测试。
 *
 * 钉死四件事（任务书 §6.6）：
 *  1. 统计分组：stageBuckets 口径（含未知阶段追加）与 workbench store 的投影一致；
 *  2. 新到材料 24h 窗口：doc/rec/mms 三源合并、超窗剔除、时间倒序、limit；
 *  3. 开庭单读面：upcoming 由 getCourtHearings 同一行集派生——**getUpcomingHearings /
 *     getCourtHearingsCount 通道一次都不许被调**（旧双查询徽标对不上的病根）；
 *  4. attach 独立性：workbench.refreshAll 不需要 callRecordings/devices 任何 attach
 *     （不注册监听、不等别的 store；devices 行集在 deviceList 未落地时为空而非抛错）。
 *
 * mock window.electronAPI（environment=node），零真实 IPC。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useWorkbenchStore } from '../src/stores/workbench';
import { useHearingsStore } from '../src/stores/hearings';
import {
  ARRIVAL_WINDOW_MS,
  arrivalNav,
  docArrivals,
  mergeArrivals,
  mmsArrivals,
  recordingStatsView,
  singletonSuggestions,
  stageBuckets,
  suggestionGroups,
  suggestionsForCase,
  todoNavTarget,
  todosForCase,
  windowDays,
  hearingDaysUntil,
  upcomingHearings,
} from '../src/components/workbenchDisplay';

let prevWindow: unknown;

function mockElectronAPI(handlers: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).window = { electronAPI: handlers };
}

/** CST 墙钟毫秒：'YYYY-MM-DD HH:mm:ss' 按 +08:00 解释 */
function cstMs(s: string): number {
  return Date.parse(s.replace(' ', 'T') + '+08:00');
}

beforeEach(() => {
  prevWindow = (globalThis as Record<string, unknown>).window;
  setActivePinia(createPinia());
});

afterEach(() => {
  (globalThis as Record<string, unknown>).window = prevWindow;
});

/* ==================== 1. 时间窗与统计分组 ==================== */

describe('workbenchDisplay：windowDays / stageBuckets', () => {
  it('窗口映射：week=7 / month=30 / all=null（todo:list 的 windowDays 口径唯一出处）', () => {
    expect(windowDays('week')).toBe(7);
    expect(windowDays('month')).toBe(30);
    expect(windowDays('all')).toBeNull();
  });

  it('stageBuckets 按 STAGE_OPTIONS 顺序输出，未知阶段追加在后，空行集全 0', () => {
    const rows = [
      { current_stage: 'filed' },
      { current_stage: 'trial' },
      { current_stage: null },
    ];
    const buckets = stageBuckets(rows);
    // 只保留非零桶：三个桶（filed/trial/other）
    expect(buckets.every((b) => b.count > 0)).toBe(true);
    // 已知阶段顺序稳定（前端 chip 顺序不随数据到达顺序抖动）：filed 在 trial 前
    expect(buckets.findIndex((b) => b.stage === 'filed'))
      .toBeLessThan(buckets.findIndex((b) => b.stage === 'trial'));
    expect(buckets.find((b) => b.stage === 'filed')?.count).toBe(1);
    expect(buckets.find((b) => b.stage === 'trial')?.count).toBe(1);
    // 未知/空阶段不丢账：计数总和 === 行总数
    expect(buckets.reduce((s, b) => s + b.count, 0)).toBe(rows.length);
    expect(stageBuckets([])).toEqual([]);
  });

  it('recordingStatsView：stats=null → 全 0；pendingAsr = asrQueued + asrRunning', () => {
    expect(recordingStatsView(null, null).total).toBe(0);
    const view = recordingStatsView(
      { total: 10, pending: 1, asrRunning: 2, asrFailed: 1, asrQueued: 3 } as never,
      { masterBytes: 5 * 1024 * 1024 } as never,
    );
    expect(view.total).toBe(10);
    expect(view.pendingAsr).toBe(5);
  });
});

/* ==================== 2. 新到材料 24h 窗口 ==================== */

describe('workbenchDisplay：新到材料（近 24h）', () => {
  const NOW = cstMs('2026-09-18 12:00:00');

  it('docArrivals 剔除窗外文书（download_time ISO）', () => {
    const docs = [
      { id: 1, document_name: '传票A', case_number: '（2026）京0105民初1号', case_id: 5, file_size: 100, download_time: '2026-09-18T04:00:00.000Z' }, // 12:00 CST，窗内
      { id: 2, document_name: '判决书B', case_number: null, case_id: null, file_size: 100, download_time: '2026-09-16T04:00:00.000Z' }, // 48h 前，窗外
      { id: 3, document_name: '坏时间', case_number: null, case_id: null, file_size: 0, download_time: '不是时间' }, // 解析失败剔除
    ];
    const items = docArrivals(docs, NOW);
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('传票A');
    expect(items[0].linkState).toBe('linked');
  });

  it('mmsArrivals 兼容空/坏时间（Date.parse 失败按剔除，不崩）', () => {
    const rows = [
      { id: 1, time: '2026-09-18 11:00:00', number: '13800000000', subject: '彩信一', content: 'x' },
      { id: 2, time: '不是时间', number: null, subject: null, content: null },
    ] as never;
    const items = mmsArrivals(rows, NOW);
    expect(items).toHaveLength(1);
    expect(items[0].meta).toContain('138');
  });

  it('mergeArrivals 倒序 + limit；窗口跨度 24h', () => {
    expect(ARRIVAL_WINDOW_MS).toBe(24 * 60 * 60 * 1000);
    const mk = (k: string, atMs: number): ReturnType<typeof docArrivals>[number] =>
      ({ key: k, kind: 'doc', title: k, meta: '', linkState: 'linked', caseId: null, atMs }) as never;
    const merged = mergeArrivals([[mk('b', NOW - 1000), mk('a', NOW - 2000)], [mk('c', NOW - 3000)]], 2);
    expect(merged.map((m) => m.key)).toEqual(['b', 'a']);
  });
});

/* ==================== 3. 开庭单读面：同一行集派生 ==================== */

describe('stores/hearings：单读面（即将开庭=rows 派生，不查旧通道）', () => {
  it('refresh 只调 getCourtHearings；upcoming 与旧通道同语义（>=now 升序截断）', async () => {
    const getCourtHearings = vi.fn(async () => [
      { id: 1, case_number: 'A', court_name: '甲', hearing_time: '2026-09-20 09:00:00', hearing_location: '', notes: '', source_type: 'manual', source_sms_id: null, source_pdf_path: null },
      { id: 2, case_number: 'B', court_name: '乙', hearing_time: '2026-09-17 09:00:00', hearing_location: '', notes: '', source_type: 'manual', source_sms_id: null, source_pdf_path: null },
      { id: 3, case_number: 'C', court_name: '丙', hearing_time: '2026-09-21 14:00:00', hearing_location: '', notes: '', source_type: 'manual', source_sms_id: null, source_pdf_path: null },
    ]);
    const getUpcomingHearings = vi.fn(async () => {
      throw new Error('禁止：即将开庭必须由同一行集派生，不得另查通道');
    });
    mockElectronAPI({ getCourtHearings, getUpcomingHearings, getCourtHearingsCount: getUpcomingHearings });
    const store = useHearingsStore();
    await store.refresh();
    expect(store.rows).toHaveLength(3);
    expect(store.loaded).toBe(true);

    const NOW = cstMs('2026-09-19 00:00:00');
    const up = store.upcoming(2, NOW);
    expect(up.map((h) => h.id)).toEqual([1, 3]);
    expect(getUpcomingHearings).not.toHaveBeenCalled();
    expect(getCourtHearings).toHaveBeenCalledTimes(1);

    // 与纯函数同口径（display 是唯一实现，store 只转发）
    expect(up).toEqual(upcomingHearings(store.rows, 2, '2026-09-19 00:00:00'));
  });

  it('addHearing 成功后自动 refresh（写面唯一出口，日历/工作台同一时刻收敛）', async () => {
    let listCalls = 0;
    mockElectronAPI({
      getCourtHearings: async () => {
        listCalls += 1;
        return [];
      },
      addCourtHearing: async () => 42,
    });
    const store = useHearingsStore();
    const r = await store.addHearing({
      court_name: '甲', case_number: 'A', hearing_time: '2026-09-30 09:00:00',
    } as never);
    expect(r).toEqual({ ok: true, id: 42 });
    expect(listCalls).toBe(1);
  });
});

/* ==================== 4. workbench store：attach 独立性 + 刷新编排 ==================== */

describe('stores/workbench：refreshAll 不依赖任何 attach（零监听、零轮询）', () => {
  it('仅 mock 查询通道即可刷新；todo:list 只调一次；设备行集未落地不抛错', async () => {
    const todoList = vi.fn(async () => ({ todos: [], suggestions: [] }));
    // 显式不调 devices/callRecordings 的 attach/init/refresh —— 本卡要求独立可用。
    // 「零监听」取证：桥上任何 on* 事件订阅通道都不许被碰（attach 的入口全是它们）。
    const onSpy = vi.fn(() => () => {});
    mockElectronAPI({
      todoList,
      caseListV2: async () => ({ rows: [], total: 0 }),
      // ③b 收口 D-7：旧 getCourtDocuments* 读通道已随卡摘除（桥上不存）——
      // 换 documents:query/count 声明通道，顺带钉死计数换源（与侧栏 badge 同出处）
      documentsQuery: async () => ({ rows: [], total: 0 }),
      documentsCount: async (opts?: { unlinked?: boolean }) => (opts?.unlinked ? 2 : 10),
      callAudioStats: async () => ({ ok: true, stats: { total: 3, asrQueued: 0, asrRunning: 0, asrFailed: 0, pending: 0 }, storage: { masterBytes: 0, byDevice: [] } }),
      callAudioList: async () => ({ ok: true, rows: [] }),
      getMms: async () => [],
      getCourtHearings: async () => [],
      getUpcomingHearings: async () => {
        throw new Error('禁止：见 hearings 单读面用例');
      },
      onCourtDocsArrived: onSpy,
      onIosImportProgress: onSpy,
      onWindowShown: onSpy,
    });
    const store = useWorkbenchStore();
    await expect(store.refreshAll(cstMs('2026-09-18 12:00:00'))).resolves.toBeUndefined();
    expect(todoList).toHaveBeenCalledTimes(1);
    expect(todoList).toHaveBeenCalledWith({ windowDays: 7 }); // 默认窗口 week
    expect(store.hearingRows).toEqual([]);
    expect(store.deviceRows).toEqual([]); // devices store 未 init：空而非抛错
    // ③b 收口 D-7：文书统计已换源 documents:count（totalCount/unlinkedCount 直读，
    // 不再走旧「getCourtDocumentsCount 当总数」口径）
    expect(store.docsTotal).toBe(10);
    expect(store.docsUnidentified).toBe(2);
    expect(onSpy).not.toHaveBeenCalled();
  });

  it('setWindow 改变 todo:list 的 windowDays；ensureTodos 只补拉一次', async () => {
    const calls: Array<number | null> = [];
    mockElectronAPI({
      todoList: async (a: { windowDays: number | null }) => {
        calls.push(a.windowDays);
        return { todos: [], suggestions: [] };
      },
    });
    const store = useWorkbenchStore();
    await store.ensureTodos();
    await store.ensureTodos(); // 已 loaded：不得重复拉
    expect(calls).toEqual([7]);
    await store.setWindow('month');
    expect(calls).toEqual([7, 30]);
  });

  it('acceptSuggestionList：N 条 linkAccept 只配一次 todo 重拉（persist 写副作用不放大）', async () => {
    let listCalls = 0;
    let acceptCalls = 0;
    mockElectronAPI({
      todoList: async () => {
        listCalls += 1;
        return { todos: [], suggestions: [] };
      },
      linkAccept: async ({ suggestionId }: { suggestionId: number }) => {
        acceptCalls += 1;
        return suggestionId === 2 ? { error: '目标案件已删除' } : { ok: true, effectCaseId: 9 };
      },
    });
    const store = useWorkbenchStore();
    const r = await store.acceptSuggestionList([1, 2, 3]);
    expect(acceptCalls).toBe(3);
    expect(listCalls).toBe(1);
    expect(r.ok).toBe(true); // 部分失败仍算成功轮次（失败计数在 error 文案里）
    expect(r.error).toBe('目标案件已删除');
  });
});

/* ==================== 5. 待办流纯过滤（本案下一步与工作台同口径） ==================== */

describe('workbenchDisplay：本案下一步投影（同一批纯函数，两个入口）', () => {
  const todo = (over: Record<string, unknown>) =>
    ({ todoKey: 'k', status: 'open', caseId: 1, ...over }) as never;
  const sug = (over: Record<string, unknown>) =>
    ({ id: 1, subjectKind: 'court_document', suggestedCaseId: 1, candidates: [], ...over }) as never;

  it('todosForCase 只看 open 且 caseId 命中；suggestionsForCase 按 suggestedCaseId', () => {
    const todos = [todo({ caseId: 1 }), todo({ caseId: 2 }), todo({ caseId: 1, status: 'done' })];
    expect(todosForCase(todos, 1)).toHaveLength(1);
    const sugs = [sug({}), sug({ suggestedCaseId: 2 }), sug({ suggestedCaseId: null })];
    expect(suggestionsForCase(sugs, 1)).toHaveLength(1);
  });

  it('suggestionGroups：同 suggested_case_id ≥2 成组；单例走 singletonSuggestions，互斥不重叠', () => {
    const sugs = [
      sug({ id: 1, suggestedCaseId: 7 }),
      sug({ id: 2, suggestedCaseId: 7 }),
      sug({ id: 3, suggestedCaseId: 8 }),
      sug({ id: 4, suggestedCaseId: null }),
    ];
    const groups = suggestionGroups(sugs);
    expect(groups).toHaveLength(1);
    expect(groups[0].rows.map((r) => r.id)).toEqual([1, 2]);
    const singles = singletonSuggestions(sugs);
    expect(singles.map((r) => r.id).sort()).toEqual([3, 4]);
    // 成组行不得同时出现在单例流（一条建议一个去处）
    expect(singles.some((s) => groups[0].rows.includes(s))).toBe(false);
  });

  it('hearingDaysUntil：已过期为负、今天 0（今天徽标口径）', () => {
    expect(hearingDaysUntil('2026-09-18 09:00:00', '2026-09-18')).toBe(0);
    expect(hearingDaysUntil('2026-09-17 09:00:00', '2026-09-18')).toBe(-1);
    expect(hearingDaysUntil('2026-09-20 09:00:00', '2026-09-18')).toBe(2);
  });
});

/* ==================== 6. 跳转目的地（§8 注 1「可点击带筛选跳转」验收点；②b 收口补测 Tom 缺口①） ==================== */

describe('workbenchDisplay：todoNavTarget / arrivalNav 跳转目的地', () => {
  const todo = (over: Record<string, unknown>) =>
    ({ todoKey: 'k', status: 'open', kind: 'manual', caseId: null, ...over }) as never;

  it('todoNavTarget：各 kind 既定目的地；无案号上下文时 manual/checklist 等无目的地（按钮不渲染）', () => {
    expect(todoNavTarget(todo({ kind: 'doc_unlinked' }))).toEqual({ tab: 'court-docs' });
    expect(todoNavTarget(todo({ kind: 'summons_unscheduled' }))).toEqual({ tab: 'court-docs' });
    expect(todoNavTarget(todo({ kind: 'rec_pending' }))).toEqual({ tab: 'call-recordings', preset: 'pending' });
    expect(todoNavTarget(todo({ kind: 'rec_asr_failed' }))).toEqual({ tab: 'call-recordings' });
    expect(todoNavTarget(todo({ kind: 'new_number_claim', caseId: 9 }))).toEqual({ tab: 'cases', openCaseId: 9 });
    expect(todoNavTarget(todo({ kind: 'new_number_claim' }))).toEqual({ tab: 'sms' });
    expect(todoNavTarget(todo({ kind: 'checklist_missing', caseId: 4 }))).toEqual({ tab: 'cases', openCaseId: 4 });
    expect(todoNavTarget(todo({ kind: 'manual' }))).toBeNull();
    expect(todoNavTarget(todo({ kind: 'manual', caseId: 4 }))).toEqual({ tab: 'cases', openCaseId: 4 });
  });

  it('arrivalNav：已归案→开该案；未归案 doc→文书库、recording→录音待确认、mms→彩信页（④b）', () => {
    const item = (over: Record<string, unknown>) =>
      ({ key: 'k', kind: 'doc', linkState: 'unlinked', caseId: null, atMs: 0, ...over }) as never;
    expect(arrivalNav(item({ caseId: 5 }))).toEqual({ tab: 'cases', openCaseId: 5 });
    expect(arrivalNav(item({}))).toEqual({ tab: 'court-docs' });
    expect(arrivalNav(item({ kind: 'recording' }))).toEqual({ tab: 'call-recordings', preset: 'pending' });
    expect(arrivalNav(item({ kind: 'mms' }))).toEqual({ tab: 'mms' });
  });
});
