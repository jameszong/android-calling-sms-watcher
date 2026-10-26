/**
 * M4 待办规则纯函数（五切片②a 后端契约卡，2026-09-18，任务书 §3.3/§4.3/§4.4）。
 *
 * 职责（全部零 IO、可表驱动单测；SQL 取快照与覆盖读写在 caseDomain）：
 *  - computeDerivedTodos：十一类待办中派生十类的实时计算（D6：派生不入库；
 *    2026-10-08 起含 fee_payment_due 交费通知书缴费待办；
 *    2026-10-12 起含 doc_download_failed 法院链接下载失败占位待办）；
 *  - computeSuggestions：A 层规则建议两族（文书归案多候选/无案、代字法院缺失），
 *    engine='rule'、零网络；幂等由调用方以 suppressedSubjects 传入抑制窗口主题（open+dismissed；
 *    三态契约唯一出处 = caseDomain.persistRuleSuggestions JSDoc）；
 *  - kind 优先级 / 排序 / 标题模板（§3.9 展示口径唯一出处，组件不另写映射）；
 *  - 阈值常量 HEARING_SOON_DAYS(N=3) / NEW_NUMBER_MIN_COMMS(K=3)（§2 裁决，测试可注入）。
 *
 * 时区（§3.8）：due_at 复用 caseService 的 toEpochMs / fromEpochMsCst 单一出处，
 * 不抄第二份。import 环 caseDomain→todoRules→caseService→caseDomain 与既有
 * caseService⇄caseDomain 环同理：两侧顶层只有函数声明、不求值对方导出，环安全。
 */
import { getChecklist } from '../classifier/checklist';
import { isProgrammaticNoticeDoc } from '../classifier/rules';
import { toEpochMs, fromEpochMsCst } from './caseService';
import { normalizeCaseNumber, parseCaseNumberParts, courtCodeFromCaseNumber } from './caseNumber';
import { normalizePhoneNumber, isServiceNumber } from './partyContact';

/**
 * 源对象类型（§4.1 ref_kind 注释枚举 document|recording|hearing|case_number|number，
 * 另加 'case'：checklist_missing 的源对象是案件本体——DDL 无 CHECK 约束，
 * 卡文注释枚举未含该值，已记入回报偏差清单）。
 */
export type TodoRefKind = 'document' | 'recording' | 'hearing' | 'case_number' | 'number' | 'case' | null;

/* ============================ kind 与常量（§4.3 / §2） ============================ */

export const TODO_KINDS = [
  'doc_unlinked',
  // 2026-10-12：法院链接下载失败占位行（court_documents.status='failed'）派生待办
  'doc_download_failed',
  'rec_pending',
  'rec_asr_failed',
  'checklist_missing',
  'hearing_soon',
  'fee_payment_due',
  'summons_unscheduled',
  'court_pending',
  'new_number_claim',
  'manual',
] as const;
export type TodoKind = (typeof TODO_KINDS)[number];

/**
 * 无 due_at 行的 kind 排列优先级（§4.2 排序：due_at 非空升序在前，其余按 kind 优先级、created_at）。
 * 口径：时效动作（开庭/缴费/传票）＞ 新到未归案 ＞ 录音待办 ＞ 归属待办 ＞ 清单齐备 ＞ 手动。
 */
export const TODO_KIND_PRIORITY: readonly TodoKind[] = [
  'hearing_soon',
  'fee_payment_due',
  'summons_unscheduled',
  'doc_unlinked',
  'doc_download_failed',
  'rec_pending',
  'rec_asr_failed',
  'court_pending',
  'new_number_claim',
  'checklist_missing',
  'manual',
];

/** N：开庭临近判定窗口（天），§2 裁决表末行；测试可注入覆盖。 */
export const HEARING_SOON_DAYS = 3;
/** K：陌生号码通信条数认领阈值，§2 裁决表「新号待认领」；测试可注入覆盖。 */
export const NEW_NUMBER_MIN_COMMS = 3;
/** deferred 默认延后天数（§4.2 todo:setStatus days?=7）。 */
export const DEFER_DEFAULT_DAYS = 7;

/* ============================ 快照输入形状（§3.3） ============================ */

export interface RuleDocRow {
  id: number;
  documentName: string | null;
  docTitle: string | null;
  /** 库内案号原串（可能是「未识别案号」目录的任意串） */
  caseNumber: string | null;
  caseId: number | null;
  caseNumberId: number | null;
  /** 卡⑧裁决 C：来源是否短信（court_documents.sms_id 非空）→「未识别案号」分支豁免产待办 */
  sourceSms: boolean;
  /** 传票检测旗标：服务侧用 courtPdfDownloader.isSubpoenaFile 实测（检测口径唯一出处） */
  isSubpoena: boolean;
  /** 文书种类列（court_documents.doc_type）；'fee_notice' 驱动 fee_payment_due */
  docType: string | null;
  /**
   * 入库状态列（court_documents.status）；'failed' = 法院链接下载失败占位行
   * （file_path 为空、无实际文件），驱动 doc_download_failed。
   */
  status: string | null;
  /** 缴费截止日 `YYYY-MM-DD`（装配侧把 '' 哨兵归一为 null：''=扫描过未提取到，NULL=未扫描） */
  feeDeadline: string | null;
  /** 缴费金额含单位串（如 `520元`；'' 哨兵同上归一为 null） */
  feeAmount: string | null;
  /** 预计算兜底 due_at：sms.time + 7d，其次 download_time + 7d；两者皆无/解析失败 = null */
  fallbackDueAt: string | null;
}

export interface RuleRecordingRow {
  id: number;
  /** NULL=待确认 */
  keepDecision: number | null;
  status: string | null;
  asrStatus: string | null;
  number: string | null;
  contactName: string | null;
}

export interface RuleHearingRow {
  id: number;
  /** 原始时间串（naive 东八区），due_at 归一在规则内（复用 caseService 单一出处） */
  hearingTime: string | null;
  /** 归属解析后案件 id（case_number_id→case_id，旧串兜底；解析不出 = null） */
  caseId: number | null;
  caseNumberId: number | null;
}

export interface RuleCaseRow {
  id: number;
  title: string | null;
  /** 主案号下已归档 distinct archive_item 清单（缺项 = checklist 全集 − 本集合） */
  doneItems: string[];
  /** 有主案号 = listV2 checklist 口径可用（无主案号 = null 语义，不产缺项待办） */
  hasPrimaryNumber: boolean;
}

export interface RuleCaseNumberRow {
  id: number;
  caseId: number;
  caseNumber: string;
}

/** 号码通信计数快照（SQL 粗窗 + 规则内归一合并；rawNumber 为库内裸串） */
export interface RuleCommRow {
  rawNumber: string | null;
  calls: number;
  sms: number;
  mms: number;
}

/** 规范案号串 → 案件映射（文书归案建议的候选来源；一案一号一行） */
export interface NumberCaseRow {
  caseNumber: string;
  caseId: number;
  caseTitle: string | null;
  numberBrief: string;
  /** case_number 域行 id；旧 cases 缓存串兜底行无域行 = null */
  numberId: number | null;
}

export interface TodoRulesInput {
  /** 窗口内全部文书（含未归案 + 已归案传票；服务侧按时间窗预筛） */
  docs: RuleDocRow[];
  /** 窗口内「待确认 + 转写失败」录音（服务侧 SQL 预筛状态集） */
  recordings: RuleRecordingRow[];
  /** 全部开庭（行小；hearing_soon 用未来窗，summons 配对用全集） */
  hearings: RuleHearingRow[];
  /** 在办案件 + 清单项齐备度（cases.status='active'） */
  activeCases: RuleCaseRow[];
  /** court_id IS NULL 的程序案号（numberAdd 返回、至今未处理） */
  courtPendingNumbers: RuleCaseNumberRow[];
  /** 窗口内三表号码计数（未归一原串分组） */
  comms: RuleCommRow[];
  /** 规范案号串→案件全量映射（含 case_number 域行与旧 cases 缓存串） */
  numberCases: NumberCaseRow[];
  /** court 主数据（代字三态解析输入；standard_code 可空） */
  courts: Array<{ id: number; standard_code: string | null }>;
  /** contact.is_service=1 的归一号码（公用号不产认领待办） */
  serviceNumbers: string[];
  /** party_contacts 当前有效绑定的归一号码（valid_to IS NULL）；调用方另并入 court_numbers（⑩c-1） */
  boundNumbers: string[];
}

export interface TodoRulesOptions {
  nowMs?: number;
  hearingSoonDays?: number;
  newNumberMinComms?: number;
}

/* ============================ 派生计算（§4.3 v1 全集） ============================ */

/** 内部派生行（caseDomain 叠加 caseTitle/numberBrief、挂接覆盖后成 TodoRow） */
export interface DerivedTodoItem {
  todoKey: string;
  kind: TodoKind;
  caseId: number | null;
  refKind: TodoRefKind;
  refId: number | null;
  title: string;
  detail: string | null;
  /** 东八区 `YYYY-MM-DD HH:mm:ss`（hearing_soon 与 fee_payment_due 有——后者 feeDeadline 可为 date-only `YYYY-MM-DD` 原串透传；手动行由 manual:<id> 路径另管） */
  dueAt: string | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const checklistRequiredPool = () => getChecklist('practical').filter((c) => !c.generated);

function docDisplayName(d: RuleDocRow): string {
  return d.docTitle || d.documentName || `文书#${d.id}`;
}

function recordingName(r: RuleRecordingRow): string {
  return r.contactName || r.number || `录音#${r.id}`;
}

/** 该案清单项缺集（口径与 listV2 checklist 同一：主案号下 distinct archive_item） */
function missingChecklistItems(c: RuleCaseRow): string[] {
  if (!c.hasPrimaryNumber) return [];
  const done = new Set(c.doneItems);
  return checklistRequiredPool()
    .filter((item) => !done.has(item.code))
    .map((item) => item.name);
}

/**
 * 派生十类实时计算（manual 不在此，由 caseDomain 读物化表行）。
 * 输入快照已由服务侧完成窗口预筛；规则内不再做时间窗二次过滤
 * （hearing_soon/新号计数等口径以 nowMs 注入为准，保证测试可复现）。
 */
export function computeDerivedTodos(
  input: TodoRulesInput,
  opts: TodoRulesOptions = {},
): DerivedTodoItem[] {
  const nowMs = opts.nowMs ?? Date.now();
  const soonDays = opts.hearingSoonDays ?? HEARING_SOON_DAYS;
  const minComms = opts.newNumberMinComms ?? NEW_NUMBER_MIN_COMMS;
  const out: DerivedTodoItem[] = [];

  // 在办案件索引（checklist / hearing_soon 共用）
  const caseById = new Map<number, RuleCaseRow>();
  for (const c of input.activeCases) caseById.set(c.id, c);
  const missingByCase = new Map<number, string[]>();
  for (const c of input.activeCases) {
    const missing = missingChecklistItems(c);
    if (missing.length > 0) missingByCase.set(c.id, missing);
  }

  // 1) doc_unlinked：case_id IS NULL（含未识别案号 + 有号未归案，§4.3）。
  //    卡⑧裁决 C：「未识别案号」子分支（caseNumber 为空）双豁免——
  //    短信源文件必随批有号可继承/回填（噪声源），程序化告知书天然无号，
  //    两者不产；手动/测试源且未命中清单者仍产。「有号未归案」分支不变。
  for (const d of input.docs) {
    if (d.caseId != null) continue;
    if (!d.caseNumber) {
      if (d.sourceSms) continue;
      if (isProgrammaticNoticeDoc(d.documentName || '')) continue;
    }
    out.push({
      todoKey: `doc_unlinked:${d.id}`,
      kind: 'doc_unlinked',
      caseId: null,
      refKind: 'document',
      refId: d.id,
      title: `文书未归案：${docDisplayName(d)}`,
      detail: d.caseNumber ? `案号：${d.caseNumber}` : '未识别案号',
      dueAt: null,
    });
  }

  // 1.5) doc_download_failed：法院链接下载失败占位行（status='failed'）。
  //    独立于 doc_unlinked——占位行通常在建案后 case_id 非空，后者要求 case_id IS NULL。
  //    文案模板是本类展示口径的唯一出处（组件不另写映射）；无 due_at：不做时效承诺，
  //    靠用户忽略/延后覆盖，故服务侧对它同样豁免到达窗（与 fee_notice 同口径）。
  for (const d of input.docs) {
    if (d.status !== 'failed') continue;
    out.push({
      todoKey: `doc_download_failed:${d.id}`,
      kind: 'doc_download_failed',
      caseId: d.caseId,
      refKind: 'document',
      refId: d.id,
      title: d.caseNumber ? `文书下载失败：${d.caseNumber}` : '文书下载失败（未识别案号）',
      detail: '法院链接无法自动下载（可能已过期），请查看短信手动获取',
      dueAt: null,
    });
  }

  // 2) rec_pending / 3) rec_asr_failed
  for (const r of input.recordings) {
    if (r.keepDecision == null && (r.status === 'finalized' || r.status === 'ready')) {
      out.push({
        todoKey: `rec_pending:${r.id}`,
        kind: 'rec_pending',
        caseId: null,
        refKind: 'recording',
        refId: r.id,
        title: `录音待确认：${recordingName(r)}`,
        detail: null,
        dueAt: null,
      });
    }
    if (r.asrStatus === 'failed') {
      out.push({
        todoKey: `rec_asr_failed:${r.id}`,
        kind: 'rec_asr_failed',
        caseId: null,
        refKind: 'recording',
        refId: r.id,
        title: `录音转写失败：${recordingName(r)}`,
        detail: null,
        dueAt: null,
      });
    }
  }

  // 4) checklist_missing：在办 + 有主案号 + 缺项非空；detail=缺项名单（§4.3）
  for (const c of input.activeCases) {
    const missing = missingByCase.get(c.id);
    if (!missing || missing.length === 0) continue;
    out.push({
      todoKey: `checklist:${c.id}`,
      kind: 'checklist_missing',
      caseId: c.id,
      refKind: 'case',
      refId: c.id,
      title: `卷宗材料缺 ${missing.length} 项：${c.title || `案件#${c.id}`}`,
      detail: missing.join('、'),
      dueAt: null,
    });
  }

  // 5) hearing_soon：now < time ≤ now+N天 且该案清单不齐（§2 裁决末行）
  for (const h of input.hearings) {
    const ms = toEpochMs(h.hearingTime);
    if (ms == null || ms <= nowMs) continue;
    if (ms - nowMs > soonDays * DAY_MS) continue;
    if (h.caseId == null) continue;
    if (!missingByCase.has(h.caseId)) continue;
    const c = caseById.get(h.caseId);
    out.push({
      todoKey: `hearing_soon:${h.id}`,
      kind: 'hearing_soon',
      caseId: h.caseId,
      refKind: 'hearing',
      refId: h.id,
      title: `${soonDays} 日内开庭且材料不齐：${c?.title || `案件#${h.caseId}`}`,
      detail: null,
      dueAt: fromEpochMsCst(ms),
    });
  }

  // 6.5) fee_payment_due：已归案的交费通知书（doc_type='fee_notice'）。
  //    due_at = 提取到的缴费截止日，缺失则兜底（快照装配预计算：sms.time+7d 优先，
  //    其次 download_time+7d）；未归案由 doc_unlinked 承载（一因一行，不重复产）。
  for (const d of input.docs) {
    if (d.docType !== 'fee_notice') continue;
    if (d.caseId == null) continue;
    const dueAt = d.feeDeadline ?? d.fallbackDueAt;
    const amountPart = d.feeAmount ? `（${d.feeAmount}）` : '';
    out.push({
      todoKey: `fee_payment:${d.id}`,
      kind: 'fee_payment_due',
      caseId: d.caseId,
      refKind: 'document',
      refId: d.id,
      title: `缴费待处理：${docDisplayName(d)}${amountPart}`,
      detail: d.caseNumber ? `案号：${d.caseNumber}` : null,
      dueAt,
    });
  }

  // 6) summons_unscheduled：已归案传票 且 同 case_number_id/case_id 无开庭。
  //    未归案传票不产本类（其未归案事实已由 doc_unlinked 承载，一因一行）。
  for (const d of input.docs) {
    if (!d.isSubpoena) continue;
    if (d.caseId == null && d.caseNumberId == null) continue;
    const paired = input.hearings.some(
      (h) =>
        (d.caseNumberId != null && h.caseNumberId === d.caseNumberId) ||
        (d.caseId != null && h.caseId != null && h.caseId === d.caseId),
    );
    if (paired) continue;
    out.push({
      todoKey: `summons:${d.id}`,
      kind: 'summons_unscheduled',
      caseId: d.caseId,
      refKind: 'document',
      refId: d.id,
      title: `传票未安排开庭：${docDisplayName(d)}`,
      detail: d.caseNumber ? `案号：${d.caseNumber}` : null,
      dueAt: null,
    });
  }

  // 7) court_pending：case_number.court_id IS NULL（numberAdd 未处理代字法院）
  for (const n of input.courtPendingNumbers) {
    out.push({
      todoKey: `court_pending:${n.id}`,
      kind: 'court_pending',
      caseId: n.caseId,
      refKind: 'case_number',
      refId: n.id,
      title: `代字法院待确认：${n.caseNumber}`,
      detail: null,
      dueAt: null,
    });
  }

  // 8) new_number_claim：非 service 陌生号码（不在有效绑定）通信合计 ≥K 条。
  //    三形态裸串先归一再合并计数（判定口径唯一在 partyContact，SQL 只是预筛窗）。
  const bound = new Set(input.boundNumbers);
  const countByNorm = new Map<string, { calls: number; sms: number; mms: number }>();
  for (const row of input.comms) {
    const norm = normalizePhoneNumber(row.rawNumber);
    if (!norm) continue; // 「未知」/空串等不可归一行不计数
    let agg = countByNorm.get(norm);
    if (!agg) {
      agg = { calls: 0, sms: 0, mms: 0 };
      countByNorm.set(norm, agg);
    }
    agg.calls += row.calls;
    agg.sms += row.sms;
    agg.mms += row.mms;
  }
  for (const [norm, agg] of countByNorm) {
    if (bound.has(norm)) continue;
    if (isServiceNumber(norm, input.serviceNumbers)) continue;
    const total = agg.calls + agg.sms + agg.mms;
    if (total < minComms) continue;
    out.push({
      todoKey: `new_number:${norm}`,
      kind: 'new_number_claim',
      caseId: null,
      refKind: 'number',
      refId: null,
      title: `陌生号码待认领：${norm}（${total} 次通信）`,
      detail: `通话 ${agg.calls} / 短信 ${agg.sms} / 彩信 ${agg.mms}`,
      dueAt: null,
    });
  }

  return out;
}

/* ============================ A 层规则建议（§4.4 两族） ============================ */

export type SuggestionSubjectKind = 'court_document' | 'case_number';

export interface SuggestionCandidateCase {
  caseId: number;
  title: string | null;
  numberBrief: string;
}

export interface SuggestionDraft {
  subjectKind: SuggestionSubjectKind;
  subjectId: number;
  suggestedCaseId: number | null;
  suggestedCaseNumberId: number | null;
  suggestedCourtId: number | null;
  engine: 'rule';
  confidence: number;
  score: number;
  reasons: string[];
  candidates: SuggestionCandidateCase[];
}

/**
 * 建议两族实时计算（幂等去重输入：抑制窗口主题集，服务侧查出传入；
 * 三态契约唯一出处 = caseDomain.persistRuleSuggestions JSDoc，此处不复述）。
 * - 文书归案：案号可规范化为串但候选 ≠ 1 才产（唯一案件＝高确定路径已覆盖，
 *   卡文 §4.4「唯一案件 → 引擎跳过」照做；未识别案号不产——无建议可采纳）；
 * - 代字法院缺失：courtCodeFromCaseNumber 三态（known→建议该法院；
 *   unknown→NULL 需手工建；ambiguous→NULL + 理由列候选数，走人工选择）。
 */
export function computeSuggestions(
  input: TodoRulesInput,
  suppressedSubjects: ReadonlyArray<{ subjectKind: string; subjectId: number }>,
): SuggestionDraft[] {
  const suppressedSet = new Set(suppressedSubjects.map((s) => `${s.subjectKind}:${s.subjectId}`));
  const out: SuggestionDraft[] = [];

  // 族 1：文书归案（§4.4「案号可解析」＝parseCaseNumberParts.matched；
  // 「未识别案号」目录串解析不出 → 不产建议，无采纳可言）
  for (const d of input.docs) {
    if (d.caseId != null) continue;
    const canon = normalizeCaseNumber(d.caseNumber);
    if (!canon || !parseCaseNumberParts(canon).matched) continue;
    const candidates = input.numberCases.filter((nc) => nc.caseNumber === canon);
    if (candidates.length === 1) continue; // 唯一案件＝高确定归案路径职责
    const key = `court_document:${d.id}`;
    if (suppressedSet.has(key)) continue;
    if (candidates.length === 0) {
      out.push({
        subjectKind: 'court_document',
        subjectId: d.id,
        suggestedCaseId: null,
        suggestedCaseNumberId: null,
        suggestedCourtId: null,
        engine: 'rule',
        confidence: 1.0,
        score: 1.0,
        reasons: [`案号「${canon}」尚无对应案件，采纳后自动建档并归案`],
        candidates: [],
      });
    } else {
      out.push({
        subjectKind: 'court_document',
        subjectId: d.id,
        suggestedCaseId: null,
        suggestedCaseNumberId: null,
        suggestedCourtId: null,
        engine: 'rule',
        confidence: 1.0,
        score: 1.0,
        reasons: [`案号「${canon}」命中 ${candidates.length} 个已有案件，需人工选择归案案件`],
        candidates: candidates.map((nc) => ({ caseId: nc.caseId, title: nc.caseTitle, numberBrief: nc.numberBrief })),
      });
    }
  }

  // 族 2：代字法院缺失
  for (const n of input.courtPendingNumbers) {
    const key = `case_number:${n.id}`;
    if (suppressedSet.has(key)) continue;
    const res = courtCodeFromCaseNumber(n.caseNumber, input.courts);
    const parts = parseCaseNumberParts(n.caseNumber);
    const codeLabel = parts.courtCode ?? res.courtCode ?? '（不可解析）';
    if (res.status === 'known') {
      out.push({
        subjectKind: 'case_number',
        subjectId: n.id,
        suggestedCaseId: n.caseId,
        suggestedCaseNumberId: n.id,
        suggestedCourtId: res.courtIds[0],
        engine: 'rule',
        confidence: 1.0,
        score: 1.0,
        reasons: [`案号「${n.caseNumber}」代字 ${codeLabel} 唯一命中法院主数据`],
        candidates: [],
      });
    } else if (res.status === 'ambiguous') {
      out.push({
        subjectKind: 'case_number',
        subjectId: n.id,
        suggestedCaseId: n.caseId,
        suggestedCaseNumberId: n.id,
        suggestedCourtId: null,
        engine: 'rule',
        confidence: 0.5,
        score: 0.5,
        reasons: [`案号「${n.caseNumber}」代字 ${codeLabel} 命中 ${res.courtIds.length} 个法院（歧义），请人工选择`],
        candidates: [],
      });
    } else {
      out.push({
        subjectKind: 'case_number',
        subjectId: n.id,
        suggestedCaseId: n.caseId,
        suggestedCaseNumberId: n.id,
        suggestedCourtId: null,
        engine: 'rule',
        confidence: 0.5,
        score: 0.5,
        reasons: [`案号「${n.caseNumber}」代字 ${codeLabel} 未命中法院主数据，需手工新建或选择法院`],
        candidates: [],
      });
    }
  }

  return out;
}

/* ============================ 排序（§4.2 todo:list） ============================ */

/** 排序最小行形状（caseDomain 装配出的 TodoRow 是其超集，不反向 import） */
export interface SortableTodoRow {
  todoKey: string;
  kind: TodoKind | string;
  dueAt: string | null;
  createdAt?: string | null;
}

/**
 * 合并后待办排序：due_at 非空按时间升序在前，其余按 kind 优先级、created_at、todo_key。
 * 输入为已装配的 TodoRow（含覆盖后派生行 + 手动行）。
 */
export function sortTodoRows<T extends SortableTodoRow>(rows: T[]): T[] {
  const rank = new Map<TodoKind, number>();
  TODO_KIND_PRIORITY.forEach((k, i) => rank.set(k, i));
  const kindRank = (k: string): number => rank.get(k as TodoKind) ?? TODO_KIND_PRIORITY.length;
  return [...rows].sort((a, b) => {
    const da = toEpochMs(a.dueAt);
    const db = toEpochMs(b.dueAt);
    if (da != null && db != null) return da - db || a.todoKey.localeCompare(b.todoKey);
    if (da != null) return -1;
    if (db != null) return 1;
    return (
      kindRank(a.kind) - kindRank(b.kind) ||
      String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) ||
      a.todoKey.localeCompare(b.todoKey)
    );
  });
}
