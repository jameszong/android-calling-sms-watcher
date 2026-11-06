/**
 * 2026-11-06 录音列表「已丢弃」回收箱 + 跨页刷新（用户报修「归案后案件下看不到录音」）。
 *
 * 钉两组：
 *  1. 源守卫（零 IO，不起组件）：回收箱视图唯一放开 excludeDiscarded（谓词/计数单源
 *     在后端 listCallRecordings/statsCallRecordings，本文件只钉渲染层接线）；跨页
 *     写点（CaseAssignDialog / CallRecordingsPage doKeep·doDiscard·doBatch·移出下拉·
 *     confirmMatchSuggestion·runMatchCourtPhones / CallRecordingWorkspace save·discard）
 *     一律经唯一编排口 refreshOpenCaseWorkspace，
 *     组件不得各自拼 refreshWorkspace+loadComms（「一件事只允许一个出处」）。
 *     统计条六钮形态/分派细钉见 components.caseAssignI10a.test.ts，这里不重复。
 *  2. helper 行为（pinia + mock electronAPI）：工作区开着 ⇒ 重取 caseWorkspace（时间轴
 *     含在 refreshWorkspace 内）+ 通信 tab；未打开/无当前案件 ⇒ 零 IPC；重取信封失败 ⇒
 *     不上抛、workspaceError 自呈现（写成功是事实，不被刷新出错翻转——courtVerifyPhone 先例）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setActivePinia, createPinia } from 'pinia';
import { refreshOpenCaseWorkspace } from '../src/rendererUtil/refreshOpenCaseWorkspace';
import { useCasesStore } from '../src/stores/cases';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let prevWindow: unknown;
function mockElectronAPI(handlers: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).window = { electronAPI: handlers };
}

/* ==================== 1. 源守卫 ==================== */

describe('回收箱 · 源守卫（2026-11-06）', () => {
  it('统计条有第 6 项 value="discarded"，角标吃后端单列计数 store.stats?.discarded', () => {
    const page = readSrc('src/components/CallRecordingsPage.vue');
    expect(page).toContain('value="discarded"');
    expect(page).toContain('已丢弃 <b>{{ store.stats?.discarded ?? 0 }}</b>');
    // 回收箱视图 = 唯一放开 excludeDiscarded 的入口（分派不断线）
    expect(page).toContain("case 'discarded': filterDiscarded(); break;");
    expect(page).toContain('function filterDiscarded()');
  });

  it('buildOpts 的 excludeDiscarded 以 decision !== \'discarded\' 为条件（活动视图一律排除丢弃行）', () => {
    const src = readSrc('src/stores/callRecordings.ts');
    const build = src.slice(src.indexOf('function buildOpts'), src.indexOf('async function load('));
    expect(build).toContain('excludeDiscarded');
    expect(build).toContain("if (filters.decision !== 'discarded') opts.excludeDiscarded = true;");
  });

  it('跨页写点全部接线唯一编排口（计数钉死＝假接线/漏点当场红）', () => {
    const callRe = /refreshOpenCaseWorkspace\(\)/g;
    // Page：doKeep 两分支 + doDiscard + doBatch + 移出下拉（uncase）
    //       + confirmMatchSuggestion + runMatchCourtPhones（2026-11-06 评审轮 F-1 新增两处）＝7 处
    expect(readSrc('src/components/CallRecordingsPage.vue').match(callRe)?.length).toBe(7);
    // Workspace：save + discard ＝ 2 处
    expect(readSrc('src/components/CallRecordingWorkspace.vue').match(callRe)?.length).toBe(2);
    // Dialog：submit 成功路径（target 任意，含移出）＝ 1 处
    expect(readSrc('src/components/CaseAssignDialog.vue').match(callRe)?.length).toBe(1);
  });

  // 片断钉（防「只凑总数」：计数绿≠接在对的函数里）。区间＝函数头到下一个 async function。
  it('片断钉：confirmMatchSuggestion 成功路径接线编排口（确认关联实写 case_id）', () => {
    const page = readSrc('src/components/CallRecordingsPage.vue');
    const start = page.indexOf('async function confirmMatchSuggestion');
    expect(start).toBeGreaterThanOrEqual(0);
    const fn = page.slice(start, page.indexOf('async function', start + 1));
    expect(fn).toContain('refreshOpenCaseWorkspace()');
    // 接线在对话框关闭之后（F-1 规定落点），且在 r.ok 早退之后的成功路径上
    expect(fn.indexOf('matchDlgVisible.value = false')).toBeLessThan(fn.indexOf('refreshOpenCaseWorkspace()'));
    expect(fn.indexOf('if (!r.ok)')).toBeLessThan(fn.indexOf('refreshOpenCaseWorkspace()'));
  });

  it('片断钉：runMatchCourtPhones 仅在 matched>0 时接线（ambiguous 不写 case_id 不刷）', () => {
    const page = readSrc('src/components/CallRecordingsPage.vue');
    const start = page.indexOf('async function runMatchCourtPhones');
    expect(start).toBeGreaterThanOrEqual(0);
    const fn = page.slice(start, page.indexOf('async function', start + 1));
    expect(fn).toContain('matched > 0');
    expect(fn).toContain('refreshOpenCaseWorkspace()');
    // 调用被 matched>0 条件守卫：同句形如 if (r.matched > 0) await refreshOpenCaseWorkspace();
    expect(fn.indexOf('matched > 0')).toBeLessThan(fn.indexOf('refreshOpenCaseWorkspace()'));
  });

  it('负向钉：跨页组件不得各自拼 refreshWorkspace/loadComms（唯一编排口之外零拼线）', () => {
    for (const rel of [
      'src/components/CallRecordingsPage.vue',
      'src/components/CallRecordingWorkspace.vue',
      'src/components/CaseAssignDialog.vue',
    ]) {
      const src = readSrc(rel);
      expect(src).not.toContain('.refreshWorkspace(');
      expect(src).not.toContain('.loadComms(');
      expect(src).toContain("from '../rendererUtil/refreshOpenCaseWorkspace'");
    }
  });

  it('cases store：open/close 都复位 timelineKind（筛选不跨案泄漏）', () => {
    const src = readSrc('src/stores/cases.ts');
    const open = src.slice(src.indexOf('async function openWorkspace'), src.indexOf('await refreshWorkspace(opts?.numberId)'));
    expect(open).toContain("timelineKind.value = '';");
    const close = src.slice(src.indexOf('function closeWorkspace'), src.indexOf('/** 切当前选号'));
    expect(close).toContain("timelineKind.value = '';");
  });
});

/* ==================== 2. helper 行为 ==================== */

/** 最小 CaseWorkspaceDetail 桩（stores.cases.test.ts 同族；docGroupsByCase 走 'A号' 键） */
function wsFixture() {
  return {
    case: { id: 5, title: '测试案', status: 'active' },
    case_numbers: [{ id: 11, case_number: 'A号', is_primary: 1 }],
    parties: { plaintiff: [], defendant: [], third_party: [] },
    case_courts: [],
  };
}

/** 全套取数 mock，记录各通道调用次数 */
function fullMocks() {
  const calls: Record<string, number> = { caseWorkspace: 0, caseTimelineV2: 0, docGroupsByCase: 0, caseComms: 0, callAudioList: 0 };
  mockElectronAPI({
    caseWorkspace: async () => {
      calls.caseWorkspace += 1;
      return wsFixture();
    },
    caseTimelineV2: async () => {
      calls.caseTimelineV2 += 1;
      return [];
    },
    docGroupsByCase: async () => [],
    caseComms: async () => {
      calls.caseComms += 1;
      return { calls: [], sms: [], mms: [], recordings: [] };
    },
    caseHearings: async () => [],
    callAudioList: async () => {
      calls.callAudioList += 1;
      return { ok: true, rows: [] };
    },
  });
  return calls;
}

describe('refreshOpenCaseWorkspace · 唯一编排口行为（2026-11-06）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('workspaceVisible=true + currentCaseId=5 ⇒ 重取 caseWorkspace（时间轴随 refreshWorkspace）+ 通信 tab', async () => {
    const calls = fullMocks();
    const cases = useCasesStore();
    await cases.openWorkspace(5);
    await new Promise((r) => setTimeout(r, 0)); // 让 openWorkspace 的 fire-and-forget 预取落账
    const base = { ...calls };

    await refreshOpenCaseWorkspace();
    await new Promise((r) => setTimeout(r, 0)); // loadComms 是 void 发射，让微任务跑完

    expect(calls.caseWorkspace).toBe(base.caseWorkspace + 1);
    expect(calls.caseTimelineV2).toBe(base.caseTimelineV2 + 1);
    expect(calls.caseComms).toBe(base.caseComms + 1);
  });

  it('workspaceVisible=false ⇒ 直接返回，零 IPC（没开着的工作区不惊动）', async () => {
    const calls = fullMocks();
    const cases = useCasesStore();
    expect(cases.workspaceVisible).toBe(false);
    await refreshOpenCaseWorkspace();
    expect(calls.caseWorkspace).toBe(0);
    expect(calls.caseComms).toBe(0);
  });

  it('workspaceVisible=true 但 currentCaseId=null ⇒ 同样零 IPC（双门控缺一不可）', async () => {
    const calls = fullMocks();
    const cases = useCasesStore();
    cases.workspaceVisible = true;
    cases.currentCaseId = null;
    await refreshOpenCaseWorkspace();
    expect(calls.caseWorkspace).toBe(0);
  });

  it('重取信封失败 ⇒ 不上抛（写成功是事实不被翻转），workspaceError 自呈现', async () => {
    mockElectronAPI({
      caseWorkspace: async () => ({ error: '领域数据层未就位' }),
      caseTimelineV2: async () => [],
      docGroupsByCase: async () => [],
      caseComms: async () => ({ calls: [], sms: [], mms: [], recordings: [] }),
      caseHearings: async () => [],
      callAudioList: async () => ({ ok: true, rows: [] }),
    });
    const cases = useCasesStore();
    cases.workspaceVisible = true;
    cases.currentCaseId = 5;
    await expect(refreshOpenCaseWorkspace()).resolves.toBeUndefined();
    expect(cases.workspaceError).toBe('领域数据层未就位');
  });
});
