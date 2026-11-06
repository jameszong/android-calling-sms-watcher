/**
 * D15-2：通话录音 ↔ 案件 关联引擎（三层递进，设计 §二）。
 *
 *   第一层  号码匹配：call_recordings.number 归一后命中 court_numbers.normalized_number
 *            └ 该法院**恰好 1 个在办案件** ⇒ 自动关联 confidence=0.9（single_case_auto）
 *            └ **多个在办案件**       ⇒ 标记待确认 confidence=0（ambiguous，进第二层）
 *            └ 0 个在办案件           ⇒ 落 no_match（有绑定、无案可挂：不是歧义，不进 LLM）
 *   第二层  LLM 判断：对 ambiguous 录音，把**通话纪要/转写** + 候选案件列表投给文本模型
 *            └ 模型回 { case_id, confidence, reason }；confidence ≥ 0.8 ⇒ 自动关联（llm_judgment）
 *            └ < 0.8 ⇒ 保留建议（confidence 照实落库，reason 仍为 'llm_judgment'），等人工确认
 *   第三层  人工确认：`callAudio:confirmMatch` 直接写 case_id + confidence=1.0（manual_confirm）
 *
 * ## 数据边界（为什么本文件一条「域表」SQL 都没有）
 *
 * `court_numbers` / `case_court` / `court` / `case_number` 的 SQL 级引用被
 * `test/db/domainGrepGuard.test.ts` 钉在白名单文件内。故域侧读投影放在
 * `src/db/caseDomain.ts`（`listCourtNumberMatchSources` / `listActiveCasesForCourt` /
 * `caseExistsForMatch`），`call_recordings` 的读写放在
 * `src/db/callRecordingService.ts`（`SELECT *` 的唯一出处）。本模块只做**编排与判定**：
 * 归一、串行队列、阈值、LLM prompt、结果落库调用——全部经由上面两个服务。白名单不扩。
 *
 * ## 归一唯一出处
 *
 * 号码归一调 `db/partyContact.normalizePhoneNumber`，**不抄第二套**。
 * `call_recordings.number` 是零归一的裸串（历史行可能带 +86/0086，实测还有
 * `+86 138 0013 8000` 这类带空格/连字符写法的），因此第一层**不做 SQL 号码窗**：
 * 由服务层拉 `id, number` 两列、JS 侧逐行归一比对（设计 §四 的量级下代价可忽略，
 * 而 IN 窗会静默漏掉带分隔符的历史行——D15-2 测试实锤）。
 *
 * ## 幂等
 *
 * - 「已关联」的判定口径 = **`case_id IS NOT NULL`**（不是 court_phone_id：歧义行也写
 *   court_phone_id 只为记录依据，case 仍空）。已归案行在第一层跳过；`force=true` 才重算。
 * - 反过来说：歧义 / no_match 行**每轮重算**（第一层零成本），这样用户事后才配 AI key
 *   时第二层仍有机会判断它们——若按 court_phone_id 跳过就会永久漏掉。
 * - 第二层只消费「本轮第一层判为 ambiguous」的 id，不扫全表，重跑不会重复烧 LLM 额度。
 * - 人工确认（`manual_confirm`）写了 case_id ⇒ 后续轮次自然跳过。
 *
 * ## 异步（不让主进程假死，D8-0 先例）
 *
 * 第一层是同步 SQLite 批量写；每 `MATCH_YIELD_EVERY` 行 await 一次**宏任务**让出
 * （复用 `callAudio/mp3Encode.yieldToEventLoop`，微任务不算让出，单测有钉）。
 * 第二层串行逐条请求，天然在 await 处让出。
 */
import {
  listActiveCasesForCourt,
  caseExistsForMatch,
  listCourtNumberMatchSources,
  type CaseMatchCandidateRow as DomainCaseMatchCandidateRow,
  type CourtNumberMatchSourceRow as DomainCourtNumberMatchSourceRow,
} from '../db/caseDomain';
import {
  applyCourtPhoneLink,
  countCourtPhoneLinked,
  listCourtPhoneMatchCandidates,
  getMatchFields,
  type CourtPhoneMatchFields,
} from '../db/callRecordingService';
import { normalizePhoneNumber } from '../db/partyContact';
import { callTextChatJson, type VisionApiConfig } from '../aiPdf';
import { yieldToEventLoop } from './mp3Encode';

/**
 * 域侧投影行类型（**纯转发**，唯一出处在 src/db/caseDomain.ts）：
 * 关联引擎的调用方与测试按本模块取类型即可，不必知道域读数在哪个文件。
 */
export type CaseMatchCandidateRow = DomainCaseMatchCandidateRow;
export type CourtNumberMatchSourceRow = DomainCourtNumberMatchSourceRow;

/* ==================== 口径常量（阈值单一出处） ==================== */

/** 第一层：单案件自动关联的置信度（设计 §二，用户拍板） */
export const CONFIDENCE_SINGLE_CASE_AUTO = 0.9;

/** 第二层：LLM 自动关联下限；低于此值保留建议等人工确认（设计 §二） */
export const LLM_AUTO_LINK_THRESHOLD = 0.8;

/** 第二层：写入 prompt 的候选案件上限（防止 prompt 爆长；候选按 caseId 升序截断） */
export const LLM_MAX_CANDIDATES = 20;

/** 第二层：转写正文送模型的最大字符数（超出截断并标注，控制 token 成本 ≤ ¥0.01/条） */
export const LLM_TRANSCRIPT_MAX_CHARS = 2000;

/** 第一层批间让出粒度（每 N 行让出一次事件循环） */
export const MATCH_YIELD_EVERY = 10;

/** 关联理由枚举（落库列 court_match_reason 的**唯一词表**；UI 文案由渲染层再映射） */
export type CourtMatchReason =
  | 'single_case_auto'
  | 'llm_judgment'
  | 'manual_confirm'
  | 'ambiguous'
  | 'no_match';

/* ==================== 对外形状 ==================== */

/** 关联结果（单条录音的一轮判定结果） */
export interface CourtPhoneMatchResult {
  recordingId: number;
  courtPhoneId: number | null;
  caseId: number | null;
  confidence: number;
  reason: CourtMatchReason;
}

/** `runCourtPhoneMatch` 汇总（IPC `callAudio:matchCourtPhones` 的返回体） */
export interface CourtPhoneMatchReport {
  /** 第一层 + 第二层实际写入了 case_id 的录音数 */
  matched: number;
  /** 判为歧义、仍在等人工确认的录音数（第一层标 ambiguous 且第二层未达阈值/未跑） */
  ambiguous: number;
  /** 进入第二层 LLM 队列的录音数（= 第一层 ambiguous 数，供 UI 说明成本） */
  llm_queued: number;
  /** 第二层实际完成的条数与失败条数（失败不阻塞其余条目） */
  llm_succeeded: number;
  llm_failed: number;
  /** 第一层因「已归案」（case_id 非空）被跳过的录音数（幂等证据；与预筛同谓词） */
  skipped_linked: number;
  /** 未配 AI key 时是否跳过了第二层（诚实记账：没跑 ≠ 跑了没结果） */
  llm_skipped_no_key: boolean;
  /** 域表未就位等前置失败（此时各计数为 0） */
  error?: string;
}

/* ==================== 第一层：号码匹配（纯判定 + 批量执行） ==================== */

/** 单条录音在第一层的输入（call_recordings 侧投影，number 为裸串） */
export interface RecordingNumberRow {
  id: number;
  number: string | null;
}

/**
 * 纯判定：给定「归一号码 → 号码绑定行」与「court_id → 在办案件数」，算出一条录音的第一层结论。
 * 零 IO，表驱动可测。
 *
 * 语义要点：
 *  - 同一归一号码可能被**多个法院**绑定（不同法院的总机号撞号）：取并集判定。
 *    全部命中法院的在办案件合计 1 ⇒ 自动关联到该案（并挑出唯一绑定行）；
 *    合计 > 1 ⇒ ambiguous；合计 0 ⇒ no_match。
 *  - 这比「逐绑定行各自判定」更安全：后者会在撞号时给同一录音写两次相反结论，
 *    后写者覆盖先写者，结果取决于遍历顺序。
 *  - 返回值里的 courtPhoneId：自动关联时取**该案所属法院**的绑定行（若同号被该法院
 *    多行绑定，取 id 最小者，保证结果确定）；歧义/无案时为 null。
 */
export function decideNumericMatch(
  row: RecordingNumberRow,
  bindingsByNumber: ReadonlyMap<string, readonly CourtNumberMatchSourceRow[]>,
  activeCasesByCourt: (courtId: number) => readonly CaseMatchCandidateRow[],
): CourtPhoneMatchResult {
  const norm = normalizePhoneNumber(row.number);
  const bindings = norm ? bindingsByNumber.get(norm) ?? [] : [];
  if (!bindings.length) {
    // 号码不属于任何「有文书来源/已核实」的法院号：不写任何结论（保持 NULL 待下次）
    return {
      recordingId: row.id,
      courtPhoneId: null,
      caseId: null,
      confidence: 0,
      reason: 'no_match',
    };
  }

  // 并集：court_id → 该法院在办案件（同 court_id 多绑定行不重复计案）
  const courtIds = [...new Set(bindings.map((b) => b.court_id))].sort((a, b) => a - b);
  const cases = courtIds.flatMap((cid) => activeCasesByCourt(cid).map((c) => ({ courtId: cid, c })));

  if (cases.length === 1) {
    const only = cases[0];
    // 自动关联到唯一案件：绑定行取该案法院下 id 最小者（同号同院多行时结果确定）
    const binding = bindings
      .filter((b) => b.court_id === only.courtId)
      .sort((a, b) => a.court_phone_id - b.court_phone_id)[0];
    return {
      recordingId: row.id,
      courtPhoneId: binding.court_phone_id,
      caseId: only.c.caseId,
      confidence: CONFIDENCE_SINGLE_CASE_AUTO,
      reason: 'single_case_auto',
    };
  }

  if (cases.length > 1) {
    // 多案件：标记待确认。court_phone_id 取第一个绑定行只为记录「依据哪个号」，
    // 语义上仍是待确认（confidence=0），第二层/人工会改写 case_id。
    return {
      recordingId: row.id,
      courtPhoneId: bindings[0].court_phone_id,
      caseId: null,
      confidence: 0,
      reason: 'ambiguous',
    };
  }

  // 有绑定、无在办案件：明确记 no_match（该号属于已结案法院/案件已归档）。
  // court_phone_id 保留绑定行，便于 UI 显示「属于某法院但无在办案件」。
  return {
    recordingId: row.id,
    courtPhoneId: bindings[0].court_phone_id,
    caseId: null,
    confidence: 0,
    reason: 'no_match',
  };
}

/**
 * 第一层批量执行（含幂等跳过与批间让出）。
 *
 * @param force 已关联行是否重算（缺省 false = 幂等跳过）
 * @param sinceMs D15-3 反向匹配的时间窗：只匹配 `call_start_ms >= sinceMs` 的录音。
 *        缺省 = 全量（D15-2 批量匹配口径不变）。**不做兜底扩窗**：窗外录音一律不看。
 * @param includePhoneId 把「本次刚添加的号码行」纳入可比对集合（D15-3）。理由见
 *        `caseDomain.listCourtNumberMatchSources` 的 JSDoc：手动添加行固定是
 *        `verified = 0 / source_doc_id = NULL`，不开这个口子反向匹配恒为空转。
 * @returns 本轮第一层产生的结论（含被跳过的行不入结果）与统计
 */
export async function matchByNumber(
  options: { force?: boolean; dbPath?: string; sinceMs?: number; includePhoneId?: number } = {},
): Promise<{
  results: CourtPhoneMatchResult[];
  ambiguousIds: number[];
  skippedLinked: number;
  error?: string;
}> {
  const force = options.force === true;
  const bindings = listCourtNumberMatchSources(options.dbPath, {
    includePhoneId: options.includePhoneId,
  });
  if (!Array.isArray(bindings)) {
    // DomainError（域表未就位）
    return { results: [], ambiguousIds: [], skippedLinked: 0, error: bindings.error };
  }

  // 号码绑定索引：归一号码 → 行集（court_numbers.normalized_number 已是归一串）
  const bindingsByNumber = new Map<string, CourtNumberMatchSourceRow[]>();
  for (const b of bindings) {
    const arr = bindingsByNumber.get(b.normalized_number) ?? [];
    arr.push(b);
    bindingsByNumber.set(b.normalized_number, arr);
  }
  if (!bindingsByNumber.size) {
    return { results: [], ambiguousIds: [], skippedLinked: 0 };
  }

  // 拉带号录音（id, number 两列，见服务层注释：不用 IN 窗，形态太杂会漏行）。
  // 归一判定在 JS 侧（normalizePhoneNumber 单一出处）。
  // sinceMs 是 D15-3 的时间窗（窗外行**不参与本轮**：既不改写也不写 no_match）。
  const rows = listCourtPhoneMatchCandidates({
    excludeLinked: !force,
    sinceMs: options.sinceMs,
    dbPath: options.dbPath,
  });

  // 「在办案件」按法院缓存：同一法院的多条录音不重复查（也是唯一出处调用，判定不外泄）
  const caseCache = new Map<number, CaseMatchCandidateRow[]>();
  const activeCasesByCourt = (courtId: number): readonly CaseMatchCandidateRow[] => {
    const hit = caseCache.get(courtId);
    if (hit) return hit;
    const r = listActiveCasesForCourt(courtId, options.dbPath);
    const rowsForCourt = Array.isArray(r) ? r : [];
    caseCache.set(courtId, rowsForCourt);
    return rowsForCourt;
  };

  const results: CourtPhoneMatchResult[] = [];
  const ambiguousIds: number[] = [];
  let skippedLinked = 0;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const res = decideNumericMatch(row, bindingsByNumber, activeCasesByCourt);
    results.push(res);
    if (res.reason === 'ambiguous') ambiguousIds.push(res.recordingId);
    if (res.reason === 'single_case_auto') {
      applyCourtPhoneLink(
        {
          recordingId: res.recordingId,
          caseId: res.caseId,
          courtPhoneId: res.courtPhoneId,
          confidence: res.confidence,
          reason: res.reason,
        },
        options.dbPath,
      );
    } else {
      // ambiguous / no_match：只写匹配元数据（case_id 保持 NULL），供 UI 显示「待确认」
      applyCourtPhoneLink(
        {
          recordingId: res.recordingId,
          caseId: null,
          courtPhoneId: res.courtPhoneId,
          confidence: res.confidence,
          reason: res.reason,
        },
        options.dbPath,
      );
    }
    // 批间让出：宏任务（mp3Encode.yieldToEventLoop，微任务不算——D8-0 有钉）
    if ((i + 1) % MATCH_YIELD_EVERY === 0 && i + 1 < rows.length) {
      await yieldToEventLoop();
    }
  }

  // 跳过计数：与预筛同一谓词（court_phone_id IS NOT NULL 且已有结论），只做汇报
  // 跳过计数：与预筛同一谓词（court_phone_id 非空且有 reason），只做汇报。
  // 在**本轮 rows 之外**另查一次，因为预筛已把已关联行排除（excludeLinked）。
  // SQL 留在服务层：本模块只做判定，不写 call_recordings 语句（守卫测试钉）。
  if (!force) skippedLinked = countCourtPhoneLinked(options.dbPath);

  return { results, ambiguousIds, skippedLinked };
}

/* ==================== 第二层：LLM 判断 ==================== */

/** 候选案件在 prompt 里的编号行（1-based；模型回 case_id 原值，编号只作阅读锚） */
function candidateBlock(candidates: readonly CaseMatchCandidateRow[]): string {
  return candidates
    .map((c, i) => {
      const number = c.primaryCaseNumber ?? (c.caseNumbers[0] ?? '（无案号）');
      const parties = c.partyNames.length ? c.partyNames.join('、') : '（未录入当事人）';
      const court = c.courtName ?? '（未知法院）';
      return `${i + 1}. case_id=${c.caseId} 案号 ${number} 当事人 ${parties} 法院 ${court}`;
    })
    .join('\n');
}

/**
 * 第二层 prompt（纯函数，可表驱动测）：
 *  - 明确「只能从候选取一个」与「都不像就回 0」，避免模型硬编一个 case_id；
 *  - 要求低置信度照实给（阈值判定在代码侧，不在 prompt 里许诺自动关联）；
 *  - 输入转写截断（LLM_TRANSCRIPT_MAX_CHARS）并显式标注截断，避免模型以为全文完。
 */
export function buildMatchPrompt(transcript: string, candidates: readonly CaseMatchCandidateRow[]): string {
  const text = (transcript || '').trim();
  const clipped = [...text].slice(0, LLM_TRANSCRIPT_MAX_CHARS).join('');
  const wasClipped = [...text].length > LLM_TRANSCRIPT_MAX_CHARS;
  const list = candidates.slice(0, LLM_MAX_CANDIDATES);
  const truncatedCandidates = candidates.length > list.length;

  return [
    '你是律师助理，要根据通话转写判断这通电话最可能属于哪个案件。',
    '规则：',
    '1. 只能从下方候选案件中选择；如果一个都不像，case_id 返回 0，confidence 返回 0。',
    '2. 依据转写中出现的案号、当事人姓名、法院、程序事项（开庭/送达/缴费/执行）判断，不要凭猜测。',
    '3. confidence 给 0 到 1 之间的小数，表示你的把握程度；不确定就如实给低分。',
    '4. 只返回 JSON，不要 markdown 代码块，不要任何解释文字。',
    '',
    '返回格式：{"case_id": 案件ID, "confidence": 0到1的小数, "reason": "一句话判断理由"}',
    '',
    '候选案件：',
    candidateBlock(list),
    ...(truncatedCandidates
      ? [`（候选过多，仅列出前 ${list.length} 个，共 ${candidates.length} 个）`]
      : []),
    '',
    '通话转写：',
    clipped || '（无转写文本）',
    ...(wasClipped ? [`（转写过长，以上为前 ${LLM_TRANSCRIPT_MAX_CHARS} 字）`] : []),
  ].join('\n');
}

/**
 * 纯函数：模型返回 → 关联判定。
 *
 * 防御式归一（模型输出不可信）：
 *  - case_id 必须是**候选列表里真实存在**的整数（模型编 id / 回 0 / 回字符串数字都要过）；
 *  - confidence 取 [0,1]，非有限数 → 0；
 *  - 达阈值才自动关联；未达阈值也**保留建议**（case_id 落库、reason 仍 llm_judgment），
 *    供 UI「建议关联到 X（75%）」——这正是第三层要消费的形态。
 *  - reason 文本不进 court_match_reason 列（那列是枚举词表）；模型理由只放在返回值里，
 *    将来若要留存可走 link_suggestion.reasons_json，不在本卡扩列。
 */
export function interpretLlmMatch(
  recordingId: number,
  data: Record<string, unknown>,
  candidates: readonly CaseMatchCandidateRow[],
  courtPhoneId: number | null,
): { result: CourtPhoneMatchResult; accepted: boolean; modelReason: string } {
  const rawId = Number(data.case_id);
  const allowed = new Set(candidates.map((c) => c.caseId));
  const caseId = Number.isInteger(rawId) && rawId > 0 && allowed.has(rawId) ? rawId : null;
  const rawConf = Number(data.confidence);
  const confidence = Number.isFinite(rawConf)
    ? Math.min(1, Math.max(0, rawConf))
    : 0;
  const modelReason = typeof data.reason === 'string' ? data.reason.slice(0, 200) : '';

  if (caseId === null) {
    // 模型认定「都不像」（或给了非法 id）：保持歧义，不写任何 case
    return {
      result: { recordingId, courtPhoneId, caseId: null, confidence: 0, reason: 'ambiguous' },
      accepted: false,
      modelReason,
    };
  }

  const accepted = confidence >= LLM_AUTO_LINK_THRESHOLD;
  return {
    result: {
      recordingId,
      courtPhoneId,
      caseId,
      confidence,
      reason: 'llm_judgment',
    },
    accepted,
    modelReason,
  };
}

/** 第二层单条所需输入（录音侧投影） */
export interface LlmMatchInput {
  recordingId: number;
  courtPhoneId: number | null;
  /** 送模型的文本：优先人工确认过的纪要，其次整片转写 */
  transcript: string;
  candidates: CaseMatchCandidateRow[];
}

/**
 * 第二层：对第一层判为 ambiguous 的录音逐条调用文本模型（串行，失败不阻塞后续）。
 *
 * @param pending 由调用方准备（含转写与候选）；`runCourtPhoneMatch` 负责从库里取数
 * @param config  用户自配 AI 配置（未配 key 由调用方在触网前拦截）
 */
export async function matchByLLM(
  pending: readonly LlmMatchInput[],
  config: VisionApiConfig,
  dbPath?: string,
): Promise<{
  results: CourtPhoneMatchResult[];
  succeeded: number;
  failed: number;
}> {
  const results: CourtPhoneMatchResult[] = [];
  let succeeded = 0;
  let failed = 0;

  for (const item of pending) {
    if (!item.candidates.length) {
      // 无可投喂候选（本轮第一层复核后法院已无在办案子）：不触网，保持歧义
      results.push({
        recordingId: item.recordingId,
        courtPhoneId: item.courtPhoneId,
        caseId: null,
        confidence: 0,
        reason: 'ambiguous',
      });
      continue;
    }
    try {
      const data = await callTextChatJson(config, buildMatchPrompt(item.transcript, item.candidates));
      const { result } = interpretLlmMatch(item.recordingId, data, item.candidates, item.courtPhoneId);
      // 无论是否达阈值都落库：达阈值 ⇒ 自动关联；未达 ⇒ case_id 保留为建议（第三层展示）
      applyCourtPhoneLink(
        {
          recordingId: result.recordingId,
          caseId: result.caseId,
          courtPhoneId: result.courtPhoneId,
          confidence: result.confidence,
          reason: result.reason,
        },
        dbPath,
      );
      results.push(result);
      succeeded += 1;
    } catch (e) {
      // 单条失败不阻塞其余（网络/限流/模型输出坏）：保持该行原状（ambiguous）
      failed += 1;
      const msg = e instanceof Error ? e.message : String(e);
      console.warn(`[D15-2 matchByLLM] 录音 ${item.recordingId} 判断失败：${msg}`);
      results.push({
        recordingId: item.recordingId,
        courtPhoneId: item.courtPhoneId,
        caseId: null,
        confidence: 0,
        reason: 'ambiguous',
      });
    }
    // 串行节流：每条之间让出（天然 await 已让出，此处额外一跳保护 IPC 响应性）
    await yieldToEventLoop();
  }

  return { results, succeeded, failed };
}

/* ==================== 编排：完整匹配流程 ==================== */

/**
 * 执行完整匹配流程（第一层 + 第二层）。
 *
 * @param input 字符串 = dbPath（规格书签名）；对象 = { dbPath, config, force }
 * @param cfg.dbPath 测试注入
 * @param cfg.config 文本模型配置；由调用方（main.js）用 loadVisionApiConfig 组装
 *                   ——本模块不 import settingsService，保持纯 Node 可测。
 *                   未提供或 apiKey 为空 ⇒ 只跑第一层，`llm_skipped_no_key = true`。
 * @param cfg.force  已关联行是否重算
 */
export interface CourtPhoneMatchOptions {
  dbPath?: string;
  config?: VisionApiConfig;
  force?: boolean;
}

export async function runCourtPhoneMatch(
  input: string | CourtPhoneMatchOptions = {},
): Promise<CourtPhoneMatchReport> {
  // 兼容两种入参（派单规格书写 `runCourtPhoneMatch(dbPath?)`，main.js 传配置对象）：
  // 字符串 = dbPath 简写；对象 = 完整选项。归一后只走一条逻辑。
  const options: CourtPhoneMatchOptions = typeof input === 'string' ? { dbPath: input } : input;
  const numeric = await matchByNumber({ force: options.force, dbPath: options.dbPath });
  if (numeric.error) {
    return {
      matched: 0,
      ambiguous: 0,
      llm_queued: 0,
      llm_succeeded: 0,
      llm_failed: 0,
      skipped_linked: 0,
      llm_skipped_no_key: false,
      error: numeric.error,
    };
  }

  let matched = numeric.results.filter((r) => r.reason === 'single_case_auto').length;
  let ambiguous = numeric.ambiguousIds.length;
  const llmQueued = numeric.ambiguousIds.length;

  let llmSucceeded = 0;
  let llmFailed = 0;
  let llmSkippedNoKey = false;

  const key = (options.config?.apiKey || '').trim();
  if (llmQueued > 0 && !key) {
    // 宪法①：未配 key 一律不触网。诚实记账（没跑 ≠ 跑了没结果，D-SUM 同口径）
    llmSkippedNoKey = true;
  } else if (llmQueued > 0 && options.config) {
    // 只把「有判断依据」的条目送模型：无转写的录音给模型只会得到幻觉，
    // 白烧一次额度（设计 §九 成本口径）。没送的条目保持 ambiguous，等人工。
    const pending = buildLlmPending(numeric.ambiguousIds, options.dbPath).filter(
      (p) => p.transcript.trim() !== '',
    );
    if (pending.length) {
      const llm = await matchByLLM(pending, options.config, options.dbPath);
      llmSucceeded = llm.succeeded;
      llmFailed = llm.failed;
      // 只有**达阈值被采纳**的才算 matched；低于阈值的 case_id 只是「建议」，
      // 仍留在 ambiguous（否则报告会说「已关联 N 条」而 UI 还挂着待确认）。
      const accepted = llm.results.filter(
        (r) => r.caseId !== null && r.confidence >= LLM_AUTO_LINK_THRESHOLD,
      ).length;
      matched += accepted;
      // ambiguous 的语义 = 「仍需人工看一眼」：达阈值的移出，其余（低于阈值、
      // 请求失败、无转写没送模型）全部留下。
      ambiguous = Math.max(0, ambiguous - accepted);
    }
  }

  return {
    matched,
    ambiguous,
    llm_queued: llmQueued,
    llm_succeeded: llmSucceeded,
    llm_failed: llmFailed,
    skipped_linked: numeric.skippedLinked,
    llm_skipped_no_key: llmSkippedNoKey,
  };
}

/**
 * 为歧义录音准备 LLM 输入（转写文本 + 候选案件）。
 *
 * 候选集合 = 该录音命中绑定行所属法院的在办案件（与第一层同一出口 `listActiveCasesForCourt`）；
 * 一条录音可能因撞号命中多个法院，则候选取并集（prompt 里带法院名，模型可据此消歧）。
 * 无转写的录音**也**进队列（由 buildLlmPending 调用方决定）：本函数不做成本判断，
 * 只负责取数——「没转写就别烧额度」的判定在 runCourtPhoneMatch（见该函数注释）。
 */
export function buildLlmPending(ambiguousIds: readonly number[], dbPath?: string): LlmMatchInput[] {
  const out: LlmMatchInput[] = [];
  if (!ambiguousIds.length) return out;
  // 绑定行一次取齐（court_phone_id → court_id 归属在域侧解析，本模块不写域表 SQL）
  const bindings = listCourtNumberMatchSources(dbPath);
  const courtIdByPhone = new Map<number, number>();
  const courtIdsByNumber = new Map<string, number[]>();
  if (Array.isArray(bindings)) {
    for (const b of bindings) {
      courtIdByPhone.set(b.court_phone_id, b.court_id);
      const arr = courtIdsByNumber.get(b.normalized_number) ?? [];
      arr.push(b.court_id);
      courtIdsByNumber.set(b.normalized_number, arr);
    }
  }

  for (const id of ambiguousIds) {
    const fields = getMatchFields(id, dbPath);
    if (!fields) continue;
    const candidates = candidatesForRecording(fields, courtIdByPhone, courtIdsByNumber, dbPath);
    out.push({
      recordingId: id,
      courtPhoneId: fields.court_phone_id ?? null,
      transcript: fields.summary_text?.trim() || fields.asr_text || '',
      candidates,
    });
  }
  return out;
}

/**
 * 某录音的候选案件并集：court_phone_id 指向的绑定行所属法院 + 同号码命中的其它法院。
 * 走 domain 投影，本模块零域表 SQL。
 */
function candidatesForRecording(
  fields: CourtPhoneMatchFields,
  courtIdByPhone: ReadonlyMap<number, number>,
  courtIdsByNumber: ReadonlyMap<string, readonly number[]>,
  dbPath?: string,
): CaseMatchCandidateRow[] {
  const courtIds = new Set<number>();
  const boundCourt = fields.court_phone_id != null ? courtIdByPhone.get(fields.court_phone_id) : undefined;
  if (boundCourt != null) courtIds.add(boundCourt);
  // 同号被其他法院绑定时也纳入候选（第一层已按并集判歧义，这里保持同一口径）
  const norm = normalizePhoneNumber(fields.number);
  if (norm) {
    for (const cid of courtIdsByNumber.get(norm) ?? []) courtIds.add(cid);
  }
  const byCase = new Map<number, CaseMatchCandidateRow>();
  for (const cid of [...courtIds].sort((a, b) => a - b)) {
    const rows = listActiveCasesForCourt(cid, dbPath);
    if (!Array.isArray(rows)) continue;
    for (const c of rows) if (!byCase.has(c.caseId)) byCase.set(c.caseId, c);
  }
  return [...byCase.values()].sort((a, b) => a.caseId - b.caseId);
}

/* ==================== 读口 / 人工确认（第三层） ==================== */

/** 某录音的关联现状（IPC `callAudio:getMatchSuggestion`） */
export interface MatchSuggestion {
  courtPhoneId: number | null;
  caseId: number | null;
  confidence: number;
  reason: CourtMatchReason | null;
  /** true ⇒ 已有 case_id 且达自动/人工阈值，UI 不必再提示确认 */
  resolved: boolean;
}

/**
 * 查询某录音的关联建议。
 * 达阈值判定与第一/二层**同一常量**（CONFIDENCE_SINGLE_CASE_AUTO / LLM_AUTO_LINK_THRESHOLD），
 * 不在这里另写魔数。
 */
export function getMatchSuggestion(recordingId: number, dbPath?: string): MatchSuggestion | null {
  const id = Number(recordingId);
  if (!Number.isInteger(id) || id <= 0) return null;
  const fields = getMatchFields(id, dbPath);
  if (!fields) return null;
  const confidence = fields.court_match_confidence ?? 0;
  const caseId = fields.case_id ?? null;
  const reason = (fields.court_match_reason as CourtMatchReason | null) ?? null;
  const resolved =
    caseId !== null &&
    (reason === 'manual_confirm' ||
      confidence >= LLM_AUTO_LINK_THRESHOLD ||
      (reason === 'single_case_auto' && confidence >= CONFIDENCE_SINGLE_CASE_AUTO));
  return {
    courtPhoneId: fields.court_phone_id ?? null,
    caseId,
    confidence,
    reason,
    resolved,
  };
}

/**
 * 人工确认（第三层兜底）：把录音直接挂到用户指定的案件，confidence=1.0、reason=manual_confirm。
 *
 * 与 `callAudio:assignCase` 的区别（刻意的职责划分）：
 *  - assignCase = 录音列表/工作区的「归案」动作：归案时同时置 keep_decision=1 并恢复
 *    status 'discarded'→'finalized'（离开回收箱、恢复可播/可转写），移出案件只清 case_id；
 *  - confirmMatch = 关联引擎的建议确认，连同 case_id 一并落 court_phone_id/confidence/reason，
 *    让「这通电话是谁找到的」可复盘（设计 §七 UI 要显示置信度）；与本引擎第一、二层的
 *    **自动** applyCourtPhoneLink 一样**不写 keep_decision**（写 keep 只属于列表/工作区的
 *    归案与保存动作：assignCase / confirmCallRecording 两条人工路径）。
 *
 * @returns 成功 { ok:true }；案件不存在/参数非法 { ok:false, error }
 */
export function confirmManualMatch(
  recordingId: number,
  caseId: number,
  dbPath?: string,
): { ok: true } | { ok: false; error: string } {
  const rid = Number(recordingId);
  const cid = Number(caseId);
  if (!Number.isInteger(rid) || rid <= 0) return { ok: false, error: 'recordingId 必须是正整数' };
  if (!Number.isInteger(cid) || cid <= 0) return { ok: false, error: 'caseId 必须是正整数' };
  const fields = getMatchFields(rid, dbPath);
  if (!fields) return { ok: false, error: '录音不存在' };
  if (!caseExistsForMatch(cid, dbPath)) return { ok: false, error: '案件不存在' };

  applyCourtPhoneLink(
    {
      recordingId: rid,
      caseId: cid,
      courtPhoneId: fields.court_phone_id ?? null,
      confidence: 1.0,
      reason: 'manual_confirm',
    },
    dbPath,
  );
  return { ok: true };
}

/* ==================== 测试/诊断辅助 ==================== */

/** 已关联（court_phone_id 非空）录音计数（诊断/测试用；不挂 IPC） */
export function countRecordingsWithLink(dbPath?: string): number {
  return countCourtPhoneLinked(dbPath);
}
