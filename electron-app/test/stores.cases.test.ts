/**
 * T11b：stores/cases.ts deleteRule 收口（CasesPage 不再直调 docRulesDelete）。
 * 钉死两件事：① 返回主进程结果（recomputedDocs 供组件组织文案）；
 * ② 删除成功后 store 内 reload 规则列表（旧直调路径漏刷新 ⇒ 已修）。
 * mock window.electronAPI（environment=node），零真实 IPC。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useCasesStore } from '../src/stores/cases';

let prevWindow: unknown;

function mockElectronAPI(handlers: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).window = { electronAPI: handlers };
}

describe('cases store：deleteRule（T11b 唯一删除出口 + reload）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });

  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('删除成功：返回主进程结果（deleted/recomputedDocs 透传）', async () => {
    mockElectronAPI({
      docRulesDelete: async (id: number) => ({ deleted: true, recomputedDocs: 3, id }),
      docRulesList: async () => [],
    });
    const store = useCasesStore();
    const r = await store.deleteRule(7);
    expect(r).toEqual({ deleted: true, recomputedDocs: 3, id: 7 });
  });

  it('删除后 store 内 reload 规则列表：rules 反映删除后的服务端状态', async () => {
    let delCalls = 0;
    mockElectronAPI({
      docRulesDelete: async () => {
        delCalls += 1;
        return { deleted: true, recomputedDocs: 0 };
      },
      // 删除前列表有一行、删除后为空：只有 store 里真正 reload 才能观察到
      docRulesList: async () =>
        delCalls === 0
          ? [{ id: 1, keyword: '传票', item_code: 'p01', scope: 'global', hit_count: 2 }]
          : [],
    });
    const store = useCasesStore();
    await store.loadRules();
    expect(store.rules).toHaveLength(1);
    await store.deleteRule(1);
    expect(store.rules).toHaveLength(0); // 旧组件直调路径做不到这一步
    expect(delCalls).toBe(1);
  });

  it('主进程返回 deleted:false（规则已不存在）：不抛错，仍刷新列表', async () => {
    let listCalls = 0;
    mockElectronAPI({
      docRulesDelete: async () => ({ deleted: false, recomputedDocs: 0 }),
      docRulesList: async () => {
        listCalls += 1;
        return [];
      },
    });
    const store = useCasesStore();
    const r = await store.deleteRule(99);
    expect(r.deleted).toBe(false);
    expect(listCalls).toBe(1); // deleteRule 内部至少刷新了一次
  });
});

/* ------------------------------------------------------------------ */
/* ①b V2 守卫：列表错误态 / 工作区默认选号 / 时间线预筛选与诉前口径 / 案号冲突不刷新 */
/* ------------------------------------------------------------------ */

/** 最小 CaseWorkspaceDetail 桩（形状按 src/db/caseDomain.ts；未用到的字段省略即可——测试 mock 不经类型） */
function wsFixture(caseNumbers: { id: number; case_number: string; is_primary: number }[]) {
  return {
    case: { id: 5, title: '测试案', status: 'active', close_method: null, our_role: null, cause: null, subject_amount: null, current_stage: 'first', folder_path: null, created_at: '2026-09-01 00:00:00' },
    case_numbers: caseNumbers.map((n) => ({
      ...n, year: 2026, court_code: '京0105', type_code: '民初', seq_no: '1', stage: 'first', court_id: null, court_name: null, opened_at: null, closed_at: null,
    })),
    parties: { plaintiff: [], defendant: [], third_party: [] },
    case_courts: [],
  };
}

describe('cases store（V2）：列表错误态 / 工作区 / 时间线 / 案号冲突', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('loadList 成功：写 rows/total 并清 listError；DomainError：置错误态且保留旧行（交接⑥可重试）', async () => {
    let mode = 'ok';
    mockElectronAPI({
      caseListV2: async () =>
        mode === 'ok'
          ? { rows: [{ id: 1, status: 'active', case_type: 'civil', case_numbers: [], party_summary: { plaintiff: 0, defendant: 0, third_party: 0, agents: 0, label: '' } }], total: 1 }
          : { error: '案件域表未就位' },
    });
    const store = useCasesStore();
    await store.loadList();
    expect(store.rows).toHaveLength(1);
    expect(store.total).toBe(1);
    expect(store.listError).toBeNull();
    mode = 'err';
    await store.loadList();
    expect(store.listError).toBe('案件域表未就位');
    expect(store.rows).toHaveLength(1); // 不清旧行，界面可重试不白屏
  });

  it('openWorkspace：默认选主案号，文书分组按选号串取数；无案号（诉前）currentNumberId=null 且不调分组', async () => {
    const groupKeys: unknown[] = [];
    mockElectronAPI({
      caseWorkspace: async () => wsFixture([{ id: 12, case_number: '（2026）京0105民初2号', is_primary: 0 }, { id: 11, case_number: '（2026）京0105民初1号', is_primary: 1 }]),
      caseTimelineV2: async () => [],
      docGroupsByCase: async (n: unknown) => {
        groupKeys.push(n);
        return [];
      },
    });
    const store = useCasesStore();
    await store.openWorkspace(5);
    expect(store.currentNumberId).toBe(11); // 主案号优先，而非第一条
    expect(groupKeys).toEqual(['（2026）京0105民初1号']);
    store.closeWorkspace();

    mockElectronAPI({
      caseWorkspace: async () => wsFixture([]),
      caseTimelineV2: async () => [],
      docGroupsByCase: async (n: unknown) => {
        groupKeys.push(n);
        return [];
      },
    });
    await store.openWorkspace(6);
    expect(store.currentNumberId).toBeNull();
    expect(store.groups).toEqual([]);
    expect(groupKeys).toHaveLength(1); // 零案号不再发第二路分组取数
  });

  it('屏 2 注 1：点案号标记进工作区 → 时间线按该案号预筛选；整行进 → 全部（无 caseNumberId）', async () => {
    const tlOpts: Record<string, unknown>[] = [];
    mockElectronAPI({
      caseWorkspace: async () => wsFixture([{ id: 11, case_number: 'A号', is_primary: 1 }]),
      caseTimelineV2: async (input: Record<string, unknown>) => {
        tlOpts.push(input);
        return [];
      },
      docGroupsByCase: async () => [],
    });
    const store = useCasesStore();
    await store.openWorkspace(5);
    expect(tlOpts[0].caseNumberId).toBeUndefined();
    await store.openWorkspace(5, { numberId: 11 });
    expect(store.timelineNumber).toBe(11);
    expect(tlOpts[1].caseNumberId).toBe(11);
  });

  it('「诉前材料」筛选唯一口径在 store：case_number_id===null 补刀，组件零二次过滤', async () => {
    const ev = (id: number | null) => ({ at: '2026-09-01 00:00:00', epoch_ms: 0, kind: 'sms' as const, case_number_id: id, case_number_label: id ? '民初' : '诉前', court_name: null, text: 'x', ref_kind: 'sms', ref_id: id ?? 1 });
    mockElectronAPI({
      caseWorkspace: async () => wsFixture([{ id: 11, case_number: 'A号', is_primary: 1 }]),
      caseTimelineV2: async () => [ev(null), ev(11)],
      docGroupsByCase: async () => [],
    });
    const store = useCasesStore();
    await store.openWorkspace(5);
    expect(store.timeline).toHaveLength(2);
    await store.setTimelineNumber('pre');
    expect(store.timeline.map((e) => e.case_number_id)).toEqual([null]);
    await store.setTimelineNumber('all');
    expect(store.timeline).toHaveLength(2);
  });

  it('addNumber 冲突：返回 conflictCaseId 提示文案，且【不】触发 refreshWorkspace / loadList', async () => {
    let wsCalls = 0;
    let listCalls = 0;
    mockElectronAPI({
      caseWorkspace: async () => {
        wsCalls += 1;
        return wsFixture([{ id: 11, case_number: 'A号', is_primary: 1 }]);
      },
      caseTimelineV2: async () => [],
      docGroupsByCase: async () => [],
      caseListV2: async () => {
        listCalls += 1;
        return { rows: [], total: 0 };
      },
      caseNumberAdd: async () => ({ conflictCaseId: 9, canonical: '（2026）京0105民初9号' }),
    });
    const store = useCasesStore();
    await store.openWorkspace(5);
    wsCalls = 0;
    listCalls = 0;
    const r = await store.addNumber('（2026）京0105民初9号');
    expect(r.ok).toBe(false);
    expect(r.conflictCaseId).toBe(9);
    expect(r.error).toContain('归属调整');
    expect(wsCalls).toBe(0); // 冲突是纯提示路径：不得刷新工作区
    expect(listCalls).toBe(0);
  });
});
