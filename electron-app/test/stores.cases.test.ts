/**
 * stores/cases.ts 单测（V2 列表/工作区/时间线/事件）。
 * ③b：原 T11b「deleteRule 唯一删除出口 + reload」describe 随学习规则域迁往
 * stores/documents（doc:rules:* 唯一消费面＝文书库页），等价断言见
 * test/stores.documents.test.ts（透传 {deleted,recomputedDocs}、删后 reload、
 * deleted:false 不抛错仍刷新——三条一一迁移）。
 * mock window.electronAPI（environment=node），零真实 IPC。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useCasesStore } from '../src/stores/cases';

let prevWindow: unknown;

function mockElectronAPI(handlers: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).window = { electronAPI: handlers };
}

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

  it('D15 角标：allCount/activeCount/closedCount 取后端全库计数，切换标签不联动（37-31-6 恒守）', async () => {
    // 后端按 status 返回不同 rows/total，但三个角标恒为全库事实（37 / 31 / 6）。
    // 旧缺陷：角标从 rows 过滤而来 ⇒ 切「在办」变 31-31-0、切「已结」变 6-0-6。
    const activeRows = Array.from({ length: 31 }, (_, i) => ({
      id: i + 1, status: 'active', case_type: 'civil', case_numbers: [],
      party_summary: { plaintiff: 0, defendant: 0, third_party: 0, agents: 0, label: '' },
    }));
    const closedRows = Array.from({ length: 6 }, (_, i) => ({
      id: 100 + i, status: 'closed', case_type: 'civil', case_numbers: [],
      party_summary: { plaintiff: 0, defendant: 0, third_party: 0, agents: 0, label: '' },
    }));
    mockElectronAPI({
      caseListV2: async (opts: { status?: string }) => {
        const rows = opts?.status === 'closed' ? closedRows : opts?.status === 'active' ? activeRows : [...activeRows, ...closedRows];
        return { rows, total: rows.length, allCount: 37, activeCount: 31, closedCount: 6 };
      },
    });
    const store = useCasesStore();

    for (const [status, wantTotal] of [['', 37], ['active', 31], ['closed', 6]] as const) {
      store.statusFilter = status;
      await store.loadList();
      // total 随筛选走（它是「当前筛选命中数」，页脚用）
      expect(store.total).toBe(wantTotal);
      // 三个角标恒定，一个都不许变
      expect([store.allCount, store.activeCount, store.closedCount]).toEqual([37, 31, 6]);
    }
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

  it('打开工作区即预取 comms/hearings（tab 角标不再恒 0），失败不抛不留上一案件计数', async () => {
    const calls: string[] = [];
    mockElectronAPI({
      caseWorkspace: async () => wsFixture([{ id: 11, case_number: 'A号', is_primary: 1 }]),
      caseTimelineV2: async () => [],
      docGroupsByCase: async () => [],
      caseComms: async (input: { caseId: number }) => {
        calls.push(`comms:${input.caseId}`);
        return {
          calls: [{ id: 1 }, { id: 2 }],
          sms: [{ id: 3 }],
          mms: [],
          recordings: [{ id: 4 }],
        };
      },
      caseHearings: async (input: { caseId: number }) => {
        calls.push(`hearings:${input.caseId}`);
        return [{ id: 1, hearing_time: '2026-11-01 09:00:00' }];
      },
    });
    const store = useCasesStore();
    await store.openWorkspace(5);
    // openWorkspace 只等待 workspace 聚合；两个预取是 fire-and-forget，需让微任务跑完
    await new Promise((r) => setTimeout(r, 0));

    // 角标数据在打开时就位（无需切 tab）
    expect(store.comms?.calls).toHaveLength(2);
    expect(store.comms?.sms).toHaveLength(1);
    expect(store.comms?.recordings).toHaveLength(1);
    expect(store.hearings).toHaveLength(1);
    expect(calls.sort()).toEqual(['comms:5', 'hearings:5']);
    // 预取不得改变当前 tab（角标预取 ≠ 自动跳转）
    expect(store.activeTab).toBe('timeline');
  });

  it('预取失败（桥缺失/IPC 拒绝）不产生未处理拒绝，并清空上一案件数据', async () => {
    let fail = false;
    mockElectronAPI({
      caseWorkspace: async () => wsFixture([{ id: 11, case_number: 'A号', is_primary: 1 }]),
      caseTimelineV2: async () => [],
      docGroupsByCase: async () => [],
      caseComms: async () => {
        if (fail) throw new Error('ipc broken');
        return { calls: [{ id: 1 }], sms: [], mms: [], recordings: [] };
      },
      caseHearings: async () => {
        if (fail) throw new Error('ipc broken');
        return [{ id: 1 }];
      },
    });
    const store = useCasesStore();
    await store.openWorkspace(5);
    await new Promise((r) => setTimeout(r, 0));
    expect(store.comms?.calls).toHaveLength(1);

    fail = true;
    await store.openWorkspace(7);
    await new Promise((r) => setTimeout(r, 0));
    // A 案的通信/开庭不得挂在 B 案名下（角标归零而不是报旧数）
    expect(store.comms).toBeNull();
    expect(store.hearings).toEqual([]);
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
