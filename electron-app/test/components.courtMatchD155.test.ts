/**
 * D15-5：法院关联三态判定/文案（纯函数表驱动）+ 前端接线守卫。
 *
 * 钉四组：
 *  1. `courtMatchState` 三条落库形态全覆盖（已关联 / 待确认两形态 / 未关联），
 *     且与后端 `getMatchSuggestion().resolved` 的判定式**逐条同构**；
 *  2. 阈值**漂移钉**：渲染层不能 import courtPhoneMatcher（会拖入 db/*，触碰第五红线），
 *     故常量在组件层复述一份——本测试直接读后端源码断言数值相等，改后端不改前端即红；
 *  3. 文案函数（置信度 0 是合法值、未知理由原样回显、空理由不出假信息）；
 *  4. 接线守卫：列表页三态判定只走 courtMatchDisplay、三个关联动作只走 store
 *     （组件零直调 IPC），通信 tab 的关联录音归并只在 store 内发生。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  COURT_MATCH_LLM_THRESHOLD,
  COURT_MATCH_SINGLE_CASE_AUTO,
  COURT_MATCH_STATE_TAG,
  COURT_MATCH_STATE_TEXT,
  courtMatchState,
  isCourtMatchResolved,
  matchConfidenceText,
  matchReasonText,
  showsMatchSuggestion,
} from '../src/components/courtMatchDisplay';

const ROOT = path.resolve(__dirname, '..');
const readSrc = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const stripComments = (text: string): string =>
  text
    .replace(/(^|\s)\/\*[\s\S]*?\*\//g, '$1 ')
    .replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');

describe('courtMatchState · 三态判定（后端三条落库形态全覆盖）', () => {
  it.each([
    // [说明, row, 期望]
    ['单案自动关联（0.9 达阈值）', { case_id: 7, court_match_confidence: 0.9, court_match_reason: 'single_case_auto' }, 'linked'],
    ['LLM 达阈值自动关联', { case_id: 7, court_match_confidence: 0.8, court_match_reason: 'llm_judgment' }, 'linked'],
    ['人工确认（置信度恒 1.0）', { case_id: 7, court_match_confidence: 1, court_match_reason: 'manual_confirm' }, 'linked'],
    ['人工确认即使置信度缺失也算终态', { case_id: 7, court_match_confidence: null, court_match_reason: 'manual_confirm' }, 'linked'],
    ['单案自动但置信度不足（脏行）⇒ 待确认', { case_id: 7, court_match_confidence: 0.5, court_match_reason: 'single_case_auto' }, 'pending'],
    ['LLM 低置信（0.75，设计「< 0.8 待人工确认」）', { case_id: 7, court_match_confidence: 0.75, court_match_reason: 'llm_judgment' }, 'pending'],
    ['LLM 判为都不像（case_id 空、confidence 0）', { case_id: null, court_match_confidence: 0, court_match_reason: 'llm_judgment' }, 'pending'],
    ['歧义：该法院多起在办案件', { case_id: null, court_match_confidence: 0, court_match_reason: 'ambiguous' }, 'pending'],
    ['号码属法院但无在办案件', { case_id: null, court_match_confidence: 0, court_match_reason: 'no_match' }, 'unlinked'],
    ['从未跑过匹配（三列皆空）', {}, 'unlinked'],
    ['三列 NULL（老库 ALTER 后的行）', { case_id: null, court_match_confidence: null, court_match_reason: null }, 'unlinked'],
    ['case_id 为 0（不是合法案件 id）', { case_id: 0, court_match_confidence: 1, court_match_reason: 'manual_confirm' }, 'unlinked'],
    ['置信度是脏串', { case_id: 7, court_match_confidence: 'abc' as unknown as number, court_match_reason: 'llm_judgment' }, 'pending'],
    ['置信度超出 1（历史脏值夹紧）', { case_id: 7, court_match_confidence: 3, court_match_reason: 'llm_judgment' }, 'linked'],
  ] as const)('%s → %s', (_label, row, want) => {
    expect(courtMatchState(row)).toBe(want);
    expect(showsMatchSuggestion(row)).toBe(want === 'pending');
  });

  it('三态词表/配色键覆盖完整（组件直接索引，缺键会渲染 undefined）', () => {
    for (const s of ['linked', 'pending', 'unlinked'] as const) {
      expect(COURT_MATCH_STATE_TEXT[s]).toBeTruthy();
      expect(COURT_MATCH_STATE_TAG[s]).toBeTruthy();
    }
  });
});

describe('阈值漂移钉（渲染层常量必须与后端 courtPhoneMatcher 同值）', () => {
  it('LLM 自动关联下限 = 后端 LLM_AUTO_LINK_THRESHOLD', () => {
    const src = readSrc(path.join('src', 'callAudio', 'courtPhoneMatcher.ts'));
    const m = /export const LLM_AUTO_LINK_THRESHOLD\s*=\s*([0-9.]+)/.exec(src);
    expect(m, '后端常量已改名/移走：请同步 courtMatchDisplay 与本测试').not.toBeNull();
    expect(Number(m![1])).toBe(COURT_MATCH_LLM_THRESHOLD);
  });

  it('单案自动关联置信度 = 后端 CONFIDENCE_SINGLE_CASE_AUTO', () => {
    const src = readSrc(path.join('src', 'callAudio', 'courtPhoneMatcher.ts'));
    const m = /export const CONFIDENCE_SINGLE_CASE_AUTO\s*=\s*([0-9.]+)/.exec(src);
    expect(m, '后端常量已改名/移走：请同步 courtMatchDisplay 与本测试').not.toBeNull();
    expect(Number(m![1])).toBe(COURT_MATCH_SINGLE_CASE_AUTO);
  });

  it('isCourtMatchResolved 与后端 resolved 判定式同构（后端源码仍含三条件）', () => {
    const src = readSrc(path.join('src', 'callAudio', 'courtPhoneMatcher.ts'));
    // 后端判定式的三个分支：manual_confirm / LLM 阈值 / 单案阈值
    expect(src).toMatch(/reason === 'manual_confirm'/);
    expect(src).toMatch(/confidence >= LLM_AUTO_LINK_THRESHOLD/);
    expect(src).toMatch(/reason === 'single_case_auto' && confidence >= CONFIDENCE_SINGLE_CASE_AUTO/);
    // 反向：本层把「case_id 必须为正整数」也判了（后端 caseId !== null 由 SQL 列类型保证）
    expect(isCourtMatchResolved({ case_id: 0, court_match_confidence: 1, court_match_reason: 'manual_confirm' })).toBe(false);
    expect(isCourtMatchResolved({ case_id: 3, court_match_confidence: 1, court_match_reason: 'manual_confirm' })).toBe(true);
  });
});

describe('文案函数', () => {
  it.each([
    [0, '0%'],
    [0.75, '75%'],
    [0.8, '80%'],
    [1, '100%'],
    [null, '—'],
    [undefined, '—'],
    [Number.NaN, '—'],
    [-1, '0%'],
    [2, '100%'],
  ])('置信度 %s → %s（0 是合法值，缺失才占位）', (input, want) => {
    expect(matchConfidenceText(input as number | null | undefined)).toBe(want);
  });

  it.each([
    ['single_case_auto', true],
    ['llm_judgment', true],
    ['manual_confirm', true],
    ['ambiguous', true],
    ['no_match', true],
    [null, false],
    ['', false],
    ['   ', false],
  ])('理由 %s 有文案：%s', (input, hasText) => {
    const text = matchReasonText(input as string | null);
    expect(Boolean(text)).toBe(hasText);
    if (hasText) expect(text).not.toContain('undefined');
  });

  it('未知理由原样回显（后端加枚举时不至于显示空/崩溃）', () => {
    expect(matchReasonText('some_future_reason')).toBe('some_future_reason');
  });
});

describe('D15-5 前端接线守卫', () => {
  const page = stripComments(readSrc(path.join('src', 'components', 'CallRecordingsPage.vue')));
  const recStore = stripComments(readSrc(path.join('src', 'stores', 'callRecordings.ts')));
  const casesStore = stripComments(readSrc(path.join('src', 'stores', 'cases.ts')));

  it('列表页三态判定只走 courtMatchDisplay（不得就地自写阈值/理由比较）', () => {
    expect(page).toMatch(/courtMatchState\(/);
    expect(page).toMatch(/COURT_MATCH_STATE_TEXT\[/);
    expect(page).toMatch(/COURT_MATCH_STATE_TAG\[/);
    // 反向钉：页面不得自己再比一次 reason/confidence（阈值与判定式唯一出处）
    expect(page).not.toMatch(/court_match_reason\s*===/);
    expect(page).not.toMatch(/court_match_confidence\s*>=/);
    expect(page).not.toMatch(/\b0\.8\b/);
  });

  it('三个关联动作组件零直调 IPC（一律走 stores/callRecordings）', () => {
    expect(page).not.toMatch(/electronAPI/);
    for (const fn of ['matchCourtPhones', 'loadMatchSuggestion', 'confirmMatch']) {
      expect(recStore, fn).toMatch(new RegExp(`function ${fn}\\(`));
      expect(page, fn).toMatch(new RegExp(`store\\.${fn}\\(`));
    }
    // 通道名只在 store 出现（组件写通道名即绕过 store 的第二实现）
    for (const ch of ['callAudioMatchCourtPhones', 'callAudioGetMatchSuggestion', 'callAudioConfirmMatch']) {
      expect(page, ch).not.toContain(ch);
      expect(recStore, ch).toContain(ch);
    }
  });

  it('批量匹配带防连点门（matchBusy）且 force 恒 false（不冲人工确认结论）', () => {
    expect(recStore).toMatch(/if \(matchBusy\.value\)/);
    expect(recStore).toMatch(/callAudioMatchCourtPhones\(\{ force: false \}\)/);
    expect(page).toMatch(/:loading="store\.matchBusy"/);
  });

  it('批量匹配失败也刷列表（第一层可能已部分写入，界面必须回到库值）', () => {
    // finally 块内 load()：与 matchBusy 复位同一处
    expect(recStore).toMatch(/finally \{\s*matchBusy\.value = false;[\s\S]{0,200}await load\(\);/);
  });

  it('确认关联后刷新列表（徽标/建议钮随库值收敛）', () => {
    expect(recStore).toMatch(/callAudioConfirmMatch[\s\S]{0,200}await load\(\)/);
  });

  it('建议对话框有空态文案与选案入口（ambiguous 行 caseId 恒 null，必须能自己挑案）', () => {
    expect(page).toContain('暂无关联建议');
    expect(page).toMatch(/<CasePickerField/);
    expect(page).toMatch(/pickedCaseId/);
  });

  it('通信 tab 归并只在 cases store 内（组件不自行拼第二路）', () => {
    expect(casesStore).toMatch(/mergeLinkedRecordings\(/);
    expect(casesStore).toMatch(/listLinkedByCase\(/);
    // 归并失败退回原投影（不把通信 tab 打成错误态）
    expect(casesStore).toMatch(/if \(!r\.ok\) return base;/);
    // 切案竞态：await 后必须复核 currentCaseId
    expect(casesStore).toMatch(/if \(currentCaseId\.value !== caseId\) return;/);
    // 反向钉：不得加「绑号窗为空就不补」的门控——法院号码径录音几乎总是只出现在关联窗里，
    // 加门控会让本卡要修的场景（只经法院电话关联）一条都看不到。
    expect(casesStore).not.toMatch(/if \(!boundRows\.length\) return base;/);
    // 去重优先级：绑号行原样保留（带 party_name），不因关联窗命中就被覆盖
    expect(casesStore).not.toMatch(/linkedHere \? \{ \.\.\.r, via_match: true \}/);
  });

  it('通信 tab 关联行不出空 party 标签（via_match 走自己的来源标）', () => {
    const ws = stripComments(readSrc(path.join('src', 'components', 'CaseWorkspace.vue')));
    expect(ws).toMatch(/via_match/);
    expect(ws).toContain('经法院关联');
  });
});
