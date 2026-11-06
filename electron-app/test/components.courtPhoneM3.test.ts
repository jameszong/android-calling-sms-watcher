/**
 * M3 卡（2026-11-06）：法院电话「确认」入口可达性 + 核实后时间轴刷新。
 *
 * 用户 2026-10-28 报修「我在哪里点确认」：头部「N 个待确认」原为纯 span 不可点，
 * 且核实后工作区时间轴不刷新（手动行要 verified=1 才上轴，谓词出处
 * src/db/caseDomain.ts:2801-2811，本测试不复制该 SQL，只钉前端编排链）。
 *
 * 钉三组：
 *  1. unverifiedCountText 表驱动（计数短语唯一出处），与 hasUnverifiedPhone 同源对齐。
 *  2. store.courtVerifyPhone 行为（mock window.electronAPI，手法同 test/stores.cases.test.ts）：
 *     成功链顺序 update → list → caseWorkspace、update 失败零后续、工作区不可见不刷、
 *     刷新失败仍 ok:true（核实是成功事实）。
 *  3. 源守卫（stripComments 手法同 test/components.courtPhoneD145.test.ts）：
 *     计数控件可点且绑定打开管理弹窗、verify 经 store 单一动作、「个待确认」字面计数、
 *     tooltip 常量消费、store 动作体内不另调 loadTimeline/loadGroups。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import fs from 'node:fs';
import path from 'node:path';
import { useCasesStore } from '../src/stores/cases';
import {
  UNVERIFIED_PHONE_TOOLTIP,
  hasUnverifiedPhone,
  unverifiedCountText,
  unverifiedPhoneCount,
} from '../src/components/courtPhoneDisplay';

/* ------------------------------------------------------------------ */
/* 1. unverifiedCountText 表驱动                                        */
/* ------------------------------------------------------------------ */

describe('courtPhoneDisplay.unverifiedCountText · 计数短语唯一出处', () => {
  type VRow = { verified?: number | boolean | null };
  const CASES: Array<[VRow[] | null | undefined, string]> = [
    [[], '0 个待确认'],
    [[{ verified: 1 }], '0 个待确认'],
    [[{ verified: 0 }], '1 个待确认'],
    [[{ verified: 1 }, { verified: 0 }], '1 个待确认'],
    [[{ verified: 0 }, { verified: null }, { verified: false }], '3 个待确认'],
    [[{ verified: true }, { verified: 1 }], '0 个待确认'],
    [undefined, '0 个待确认'],
    [null, '0 个待确认'],
  ];
  it.each(CASES)('%s → %s', (rows, want) => {
    expect(unverifiedCountText(rows)).toBe(want);
  });

  it('与 hasUnverifiedPhone / unverifiedPhoneCount 同源：计数 0 ⇔ false，≥1 ⇔ true', () => {
    const ALIGN: VRow[][] = [
      [],
      [{ verified: 1 }],
      [{ verified: 0 }],
      [{ verified: 1 }, { verified: 0 }, { verified: null }],
    ];
    for (const rows of ALIGN) {
      const n = unverifiedPhoneCount(rows);
      expect(unverifiedCountText(rows)).toBe(`${n} 个待确认`);
      expect(hasUnverifiedPhone(rows)).toBe(n > 0);
      expect(hasUnverifiedPhone(rows)).toBe(n !== 0);
    }
  });

  it('UNVERIFIED_PHONE_TOOLTIP 指路两处入口（计数提示 + 管理电话），不含旧「请确认后标记」措辞', () => {
    expect(UNVERIFIED_PHONE_TOOLTIP).toContain('待确认');
    expect(UNVERIFIED_PHONE_TOOLTIP).toContain('管理电话');
    expect(UNVERIFIED_PHONE_TOOLTIP).not.toContain('请确认后标记');
  });
});

/* ------------------------------------------------------------------ */
/* 2. store.courtVerifyPhone 行为                                       */
/* ------------------------------------------------------------------ */

let prevWindow: unknown;

function mockElectronAPI(handlers: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).window = { electronAPI: handlers };
}

/** 最小 CaseWorkspaceDetail 桩（形状按 src/db/caseDomain.ts；同 test/stores.cases.test.ts:24-33） */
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

const ROW_OLD = { id: 3, court_id: 9, normalized_number: '010-12345678', department: '立案庭', confidence: 0.9, verified: 0, source_doc_id: null, note: null, created_at: '2026-10-01 00:00:00' };
const ROW_NEW = { ...ROW_OLD, verified: 1 };

describe('cases store.courtVerifyPhone（M3：核实 → 重取列表 → 刷新工作区时间轴）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('成功链：update(3,verified) → list(9) → caseWorkspace 顺序钉；缓存替换为新行；ok:true', async () => {
    const calls: string[] = [];
    mockElectronAPI({
      courtUpdatePhone: async (id: number, updates: Record<string, unknown>) => {
        calls.push(`update(${id},${JSON.stringify(updates)})`);
        return { success: true };
      },
      courtListPhones: async (courtId: number) => {
        calls.push(`list(${courtId})`);
        return [ROW_NEW];
      },
      caseWorkspace: async () => {
        calls.push('caseWorkspace');
        return wsFixture([{ id: 1, case_number: '(2026)京0105民初1号', is_primary: 1 }]);
      },
      caseTimelineV2: async () => {
        calls.push('timeline');
        return [];
      },
      docGroupsByCase: async () => {
        calls.push('groups');
        return [];
      },
    });
    const store = useCasesStore();
    store.workspaceVisible = true;
    store.currentCaseId = 5;
    store.courtPhonesByCourt = { 9: [ROW_OLD] };

    const r = await store.courtVerifyPhone(3, 9);
    expect(r).toEqual({ ok: true });
    // 编排顺序唯一正确形态：先写库、后重取电话列表、再刷新工作区（时间轴随 refreshWorkspace 重取）
    expect(calls.slice(0, 3)).toEqual(['update(3,{"verified":true})', 'list(9)', 'caseWorkspace']);
    expect(calls).toEqual(['update(3,{"verified":true})', 'list(9)', 'caseWorkspace', 'timeline', 'groups']);
    expect(store.courtPhonesByCourt[9]).toEqual([ROW_NEW]);
  });

  it('update 失败：原样返回 {ok:false,error}，list/caseWorkspace 零调用（库里没变，不刷）', async () => {
    const calls: string[] = [];
    mockElectronAPI({
      courtUpdatePhone: async (id: number) => {
        calls.push(`update(${id})`);
        return { success: false, error: 'x' };
      },
      courtListPhones: async (courtId: number) => {
        calls.push(`list(${courtId})`);
        return [];
      },
      caseWorkspace: async () => {
        calls.push('caseWorkspace');
        return wsFixture([]);
      },
      caseTimelineV2: async () => [],
      docGroupsByCase: async () => [],
    });
    const store = useCasesStore();
    store.workspaceVisible = true;
    store.currentCaseId = 5;

    const r = await store.courtVerifyPhone(3, 9);
    expect(r).toEqual({ ok: false, error: 'x' });
    expect(calls).toEqual(['update(3)']);
    expect(store.courtPhonesByCourt[9]).toBeUndefined();
  });

  it('工作区不可见：update+list 有，caseWorkspace 零调用（法院库页核实不该打案件 IPC）', async () => {
    const calls: string[] = [];
    mockElectronAPI({
      courtUpdatePhone: async (id: number, updates: Record<string, unknown>) => {
        calls.push(`update(${id},${JSON.stringify(updates)})`);
        return { success: true };
      },
      courtListPhones: async (courtId: number) => {
        calls.push(`list(${courtId})`);
        return [ROW_NEW];
      },
      caseWorkspace: async () => {
        calls.push('caseWorkspace');
        return wsFixture([]);
      },
      caseTimelineV2: async () => [],
      docGroupsByCase: async () => [],
    });
    const store = useCasesStore();
    store.workspaceVisible = false;
    store.currentCaseId = 5;

    const r = await store.courtVerifyPhone(3, 9);
    expect(r.ok).toBe(true);
    expect(calls).toEqual(['update(3,{"verified":true})', 'list(9)']);
  });

  it('refreshWorkspace 失败：仍返回 ok:true（核实是成功事实），错误由 workspaceError 自呈现', async () => {
    const calls: string[] = [];
    mockElectronAPI({
      courtUpdatePhone: async () => {
        calls.push('update');
        return { success: true };
      },
      courtListPhones: async (courtId: number) => {
        calls.push(`list(${courtId})`);
        return [ROW_NEW];
      },
      caseWorkspace: async () => {
        calls.push('caseWorkspace');
        return { error: 'boom' };
      },
      caseTimelineV2: async () => [],
      docGroupsByCase: async () => [],
    });
    const store = useCasesStore();
    store.workspaceVisible = true;
    store.currentCaseId = 5;

    const r = await store.courtVerifyPhone(3, 9);
    expect(r).toEqual({ ok: true });
    expect(store.workspaceError).toBe('boom');
    // 刷新失败短路：时间线/分组不再取（refreshWorkspace 自身语义），但核实结果不回滚
    expect(calls).toEqual(['update', 'list(9)', 'caseWorkspace']);
    expect(store.courtPhonesByCourt[9]).toEqual([ROW_NEW]);
  });

  it('loadCourtPhones 吞错回 [] 不翻转结果：缓存置空仍继续刷新并 ok:true', async () => {
    const calls: string[] = [];
    mockElectronAPI({
      courtUpdatePhone: async () => {
        calls.push('update');
        return { success: true };
      },
      courtListPhones: async () => {
        calls.push('list');
        throw new Error('非法 courtId');
      },
      caseWorkspace: async () => {
        calls.push('caseWorkspace');
        return wsFixture([]);
      },
      caseTimelineV2: async () => [],
      docGroupsByCase: async () => [],
    });
    const store = useCasesStore();
    store.workspaceVisible = true;
    store.currentCaseId = 5;
    store.courtPhonesByCourt = { 9: [ROW_OLD] };

    const r = await store.courtVerifyPhone(3, 9);
    expect(r.ok).toBe(true);
    expect(store.courtPhonesByCourt[9]).toEqual([]);
    expect(calls).toEqual(['update', 'list', 'caseWorkspace']);
  });
});

/* ------------------------------------------------------------------ */
/* 3. 源守卫                                                            */
/* ------------------------------------------------------------------ */

const ROOT = path.resolve(__dirname, '..');
const readSrc = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');
// 剥注释手法与 test/components.courtPhoneD145.test.ts:28-38 逐字一致
const stripComments = (text: string): string =>
  text
    .replace(/(^|\s)\/\*[\s\S]*?\*\//g, '$1 ')
    .replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');

describe('M3 源守卫', () => {
  const WORKSPACE = stripComments(readSrc('src/components/CaseWorkspace.vue'));
  const MANAGER = stripComments(readSrc('src/components/CourtPhoneManager.vue'));
  const DISPLAY = stripComments(readSrc('src/components/courtPhoneDisplay.ts'));
  const STORE = stripComments(readSrc('src/stores/cases.ts'));
  const countLiteral = (hay: string, needle: string): number => hay.split(needle).length - 1;

  it('CaseWorkspace 消费 unverifiedCountText，旧「{{ unverifiedPhoneCount(courtPhones) }} 个待确认」字面绝迹', () => {
    expect(WORKSPACE).toContain('unverifiedCountText(courtPhones)');
    expect(WORKSPACE).not.toContain('{{ unverifiedPhoneCount(courtPhones) }} 个待确认');
  });

  it('计数控件＝可点按钮且绑定打开管理弹窗（最小片断钉，不许全文件凑命中）', () => {
    const idx = WORKSPACE.indexOf('unverifiedCountText(courtPhones)');
    expect(idx).toBeGreaterThan(-1);
    const start = WORKSPACE.lastIndexOf('<el-button', idx);
    const end = WORKSPACE.indexOf('</el-button>', idx);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(idx);
    const frag = WORKSPACE.slice(start, end);
    expect(frag).toContain('@click="phoneDlgVisible = true"');
    expect(frag).toContain('unverifiedCountText(courtPhones)');
  });

  it('CourtPhoneManager.verify 经 store.courtVerifyPhone 单一动作，不再直调 courtUpdatePhone', () => {
    const idx = MANAGER.indexOf('async function verify');
    expect(idx).toBeGreaterThan(-1);
    const end = MANAGER.indexOf('async function remove', idx);
    expect(end).toBeGreaterThan(idx);
    const frag = MANAGER.slice(idx, end);
    expect(frag).toContain('store.courtVerifyPhone(');
    expect(frag).not.toContain('courtUpdatePhone');
  });

  it('「个待确认」字面：两个组件零命中，courtPhoneDisplay 恰好一次（唯一出处）', () => {
    expect(countLiteral(WORKSPACE, '个待确认')).toBe(0);
    expect(countLiteral(MANAGER, '个待确认')).toBe(0);
    expect(countLiteral(DISPLAY, '个待确认')).toBe(1);
  });

  it('CaseWorkspace 消费 UNVERIFIED_PHONE_TOOLTIP（tooltip 与计数文案同挂单源）', () => {
    expect(WORKSPACE).toContain('UNVERIFIED_PHONE_TOOLTIP');
    expect(WORKSPACE).not.toContain('content="未核实电话，请确认后标记"');
  });

  it('store 动作定义并在 return 暴露，体内不另调 loadTimeline()/loadGroups()（刷新只经 refreshWorkspace 一次）', () => {
    expect(countLiteral(STORE, 'courtVerifyPhone')).toBeGreaterThanOrEqual(2);
    const idx = STORE.indexOf('async function courtVerifyPhone');
    expect(idx).toBeGreaterThan(-1);
    const end = STORE.indexOf('async function loadCourtPhonesFor', idx);
    expect(end).toBeGreaterThan(idx);
    const frag = STORE.slice(idx, end);
    expect(frag).toContain('refreshWorkspace()');
    expect(frag).not.toContain('loadTimeline()');
    expect(frag).not.toContain('loadGroups()');
  });

  it('CourtPhoneManager 未关联法院警告文案本文件内单源（verify 与 openEdit 复用同一常量）', () => {
    expect(countLiteral(MANAGER, 'NO_COURT_WARNING')).toBeGreaterThanOrEqual(3); // 1 定义 + 2 消费
    expect(countLiteral(MANAGER, '当前案件未关联法院，无法管理电话')).toBe(1);
  });
});
