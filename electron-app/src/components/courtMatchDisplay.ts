/**
 * D15-5：通话录音「法院关联」三态的判定与文案**唯一出口**（零依赖纯函数、可单测）。
 *
 * 为什么单独一层：列表列、「待确认」按钮显隐、建议对话框的提示语三处都要判同一件事
 * （已关联 / 待确认 / 未关联），各写一遍必然不一致（CLAUDE.md「一件事只允许一个出处」）。
 *
 * ## 判定口径（与后端 courtPhoneMatcher 同源，这里**只读行字段**、零 IO）
 *
 * 行字段来自 `call_recordings`（D15-1 三列）：`case_id` / `court_match_confidence` /
 * `court_match_reason`。后端 `getMatchSuggestion().resolved` 的判定式是
 * ```
 * caseId !== null && (reason === 'manual_confirm'
 *                     || confidence >= LLM_AUTO_LINK_THRESHOLD
 *                     || (reason === 'single_case_auto' && confidence >= CONFIDENCE_SINGLE_CASE_AUTO))
 * ```
 * 本层 `isResolved` **逐条同构**——渲染层不能 import courtPhoneMatcher（它 import db/*，
 * 触碰第五红线且会把 SQLite 依赖拖进渲染包），故两个阈值常量在此复述并由
 * `test/components.courtMatchD155.test.ts` 的**漂移钉**（读后端源码断言数值相等）看住。
 * 改后端阈值而不改本文件 ⇒ 该测试立刻红，不会静默分叉。
 *
 * ## 三态语义（覆盖设计 §二的三条落库形态）
 *
 *  - `linked`   已关联：`resolved` 为真（人工确认 / 单案自动 / LLM 达阈值自动）。
 *  - `pending`  待确认：**有指向但未达终态**——三种形态都要给「查看建议」入口：
 *      ① `reason='ambiguous'` 且 case_id 为空（该法院下多个在办案件，需人工挑）；
 *      ② `reason='llm_judgment'` 且 case_id 非空但置信度未达阈值（设计 §二「< 0.8 标记待人工确认」，
 *         后端刻意把 case_id 落库以供 UI 显示「建议关联到 X（75%）」）；
 *      ③ **case_id 非空但未达终态的其他脏/历史行**（如 `single_case_auto` 却带着低置信度）。
 *         这类行必须落在 pending：列表另一列「决策 / 案件」已经在显示案号，
 *         此处若说「未关联」就是同一屏两列互相打脸。判据因此以 **case_id 是否存在**为准，
 *         理由枚举只用来补「有歧义但无目标」这一种（①）。
 *  - `unlinked` 未关联：既无 case_id，也不是歧义/LLM 判过——`no_match`（号码属于某法院
 *    但无在办案件）或从未跑过匹配（三列皆空）。
 */

/** 第二层 LLM 自动关联下限（**必须**与 src/callAudio/courtPhoneMatcher.ts 同值；漂移钉看住） */
export const COURT_MATCH_LLM_THRESHOLD = 0.8;
/** 第一层单案件自动关联置信度（同上；漂移钉看住） */
export const COURT_MATCH_SINGLE_CASE_AUTO = 0.9;

/** 三态（组件 template 直接 switch 的稳定词表） */
export type CourtMatchState = 'linked' | 'pending' | 'unlinked';

/** 本层消费的最小行形状（避免把 CallRecordingRow 全量拖进来） */
export interface CourtMatchRowLike {
  case_id?: number | null;
  court_match_confidence?: number | null;
  court_match_reason?: string | null;
}

/** 置信度归一：非有限数 → 0；夹到 [0,1]（后端落库前已夹过，此处只防历史脏行/NULL） */
function confidenceOf(row: CourtMatchRowLike): number {
  const raw = Number(row.court_match_confidence ?? 0);
  if (!Number.isFinite(raw)) return 0;
  return Math.min(1, Math.max(0, raw));
}

/**
 * 是否已达终态（与后端 `getMatchSuggestion().resolved` **逐条同构**，改动须同步两侧）。
 * 注意 `case_id` 必须是正整数——0/NaN/NULL 一律视为未归案。
 */
export function isCourtMatchResolved(row: CourtMatchRowLike): boolean {
  const caseId = row.case_id;
  if (caseId == null || !Number.isInteger(Number(caseId)) || Number(caseId) <= 0) return false;
  const reason = row.court_match_reason ?? null;
  const confidence = confidenceOf(row);
  return (
    reason === 'manual_confirm' ||
    confidence >= COURT_MATCH_LLM_THRESHOLD ||
    (reason === 'single_case_auto' && confidence >= COURT_MATCH_SINGLE_CASE_AUTO)
  );
}

/**
 * 三态判定。**唯一出处**：列表列徽标、行内「查看建议」按钮显隐、建议对话框标题都调本函数。
 */
export function courtMatchState(row: CourtMatchRowLike): CourtMatchState {
  if (isCourtMatchResolved(row)) return 'linked';
  // 未达终态但有指向 = 待确认。判据以「是否已落 case_id」为主（列表另一列已在显示案号，
  // 这里说「未关联」会自相矛盾）；`ambiguous` 是另一种「有歧义但无目标」的待确认形态。
  const caseId = Number(row.case_id ?? 0);
  if (Number.isInteger(caseId) && caseId > 0) return 'pending';
  const reason = row.court_match_reason ?? null;
  if (reason === 'ambiguous' || reason === 'llm_judgment') return 'pending';
  return 'unlinked';
}

/** 三态徽标文案（列表列 / 对话框标题共用，别在组件里再写一遍） */
export const COURT_MATCH_STATE_TEXT: Record<CourtMatchState, string> = {
  linked: '已关联',
  pending: '待确认',
  unlinked: '未关联',
};

/** 三态徽标配色（Element Plus tag type；unlinked 用 info 而非空串，语义更稳） */
export const COURT_MATCH_STATE_TAG: Record<CourtMatchState, 'success' | 'warning' | 'info'> = {
  linked: 'success',
  pending: 'warning',
  unlinked: 'info',
};

/** 关联理由的中文呈现（`court_match_reason` 列是枚举词表，词表唯一出处在后端；此处只做人话映射） */
const REASON_TEXT: Record<string, string> = {
  single_case_auto: '该号码所属法院下只有一起在办案件，已自动关联',
  llm_judgment: 'AI 依据通话内容判断',
  manual_confirm: '人工确认',
  ambiguous: '该号码所属法院下有多起在办案件，需要你选定具体案件',
  no_match: '该号码属于法院，但当前没有在办案件可关联',
};

/** 理由文案（未知枚举原样回显；空值给空串，调用方据此省略该行——不出「未知识别」这类假信息） */
export function matchReasonText(reason: string | null | undefined): string {
  const key = String(reason ?? '').trim();
  if (!key) return '';
  return REASON_TEXT[key] ?? key;
}

/**
 * 置信度文案：`75%`；**0 是合法值**（第一层判歧义时 confidence 恒为 0），
 * 缺失/非有限数才给占位 `—`（courtPhoneDisplay 的置信度口径同族，勿在此改成 falsy 判断）。
 */
export function matchConfidenceText(value: number | null | undefined): string {
  if (value == null) return '—';
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return `${Math.round(Math.min(1, Math.max(0, n)) * 100)}%`;
}

/** 待确认行是否值得给「查看建议」入口（= 三态判定的转发，组件只读这一个布尔） */
export function showsMatchSuggestion(row: CourtMatchRowLike): boolean {
  return courtMatchState(row) === 'pending';
}
