/**
 * 案号纯函数（T18/M1，PRD v0.4 §2.2 / §2.6 / §5.1）。
 *
 * 零 IO、零 electron 依赖：界面/迁移/后续 service 一律调用本模块，
 * 禁止各抄一份代字表（PRD §2.6 规则 3）。表驱动测试见 test/db/caseNumber.test.ts。
 *
 * 收编说明（任务书 §4）：`normalizeCaseNumber` 与 `inferCaseTypeAndStage` 的
 * 实现自 caseService.ts 原样迁入本文件（行为逐字节不变），
 * caseService.ts 保留同名转发/再导出，所有既有消费方（database.js、
 * legalDocUpload.js、documentService 等）import 路径不变。
 */
import type { CaseStage, CaseType } from './types';

/* ========================= 案号规范化（原 caseService） ========================= */

/** 标准案号子串（与 courtPdfDownloader.js 的 CASE_NUMBER_REGEX 保持同一口径） */
const CASE_NUMBER_EXTRACT =
  /（\d{4}）[京津沪渝蒙晋冀辽吉黑苏浙皖闽赣鲁豫鄂湘粤桂琼川黔云滇藏陕甘宁青新]\d{4}[民行刑执][初终申再撤赔恢保异]{0,2}\d+号/;

/**
 * 案号规范化（全仓唯一入口）。
 *
 * 不规范化会导致同一真实案件分裂为多条 cases（全/半角括号、内部空格差异），
 * 并使 `WHERE case_number = ?` 精确匹配的文书/开庭静默漏出案件与卷宗。
 *
 * 规则：去首尾空白 → 内部空白全删 → 半角 () 转全角（） → 若能从串中抽取
 * 标准案号子串则用抽取结果（AI/用户粘贴的长串也能归一）。
 *
 * ⚠ 抽取正则保持旧口径不扩写：财保/立/诉前调等代字无法从长文本中抽取
 * （旧行为如此，扩写会改变既有归一结果集，属破坏性变更）。这类案号作为
 * 独立串输入时仍然原样归一（去空白/转全角），四要素解析见 parseCaseNumberParts。
 */
export function normalizeCaseNumber(raw: string | null | undefined): string {
  if (!raw) return '';
  let s = String(raw).trim().replace(/\s+/g, '').replace(/\(/g, '（').replace(/\)/g, '）');
  const m = CASE_NUMBER_EXTRACT.exec(s);
  if (m) s = m[0];
  return s;
}

/* ========================= 旧类型/阶段推断（原样迁入） ========================= */

/**
 * 从案号汉字推断案件类型与审理阶段（旧 cases 表口径，逐字节保留）。
 * - 类型优先级：破产 > 刑事 > 行政 > 执行 > 民事（"行"须在"民"前判定）；
 * - "执保"是民事财产保全，不归执行；"执"（执恢/执异等）才是执行；
 * - 阶段：执保=preservation，执=enforcement，终=二审，再=再审，初=一审。
 *
 * 新程序案号请改用 stageFromTypeCode（PRD §2.2 新枚举）；本函数仅供
 * 旧 cases.case_type / cases.stage 读写路径（caseService 转发调用）。
 */
export function inferLegacyTypeAndStage(caseNumber: string): {
  case_type: CaseType;
  stage: CaseStage;
} {
  const n = (caseNumber || '').replace(/\s/g, '');
  if (!n) return { case_type: 'unknown', stage: 'unknown' };

  const isPreservation = n.includes('执保');
  const isEnforcementChar = !isPreservation && n.includes('执');

  let caseType: CaseType;
  if (n.includes('破')) caseType = 'bankruptcy';
  else if (n.includes('刑')) caseType = 'criminal';
  else if (n.includes('行')) caseType = 'administrative';
  else if (isEnforcementChar) caseType = 'enforcement';
  // "执保"是民事案件的财产保全（案号常写作"粤0605执保88号"，不含"民"字）
  else if (n.includes('民') || isPreservation) caseType = 'civil';
  else caseType = 'unknown';

  let stage: CaseStage;
  if (isPreservation) stage = 'preservation';
  else if (isEnforcementChar) stage = 'enforcement';
  else if (n.includes('终')) stage = 'second_trial';
  else if (n.includes('再')) stage = 'retrial';
  else if (n.includes('初')) stage = 'first_trial';
  else stage = caseType === 'unknown' ? 'unknown' : 'other';

  return { case_type: caseType, stage };
}

/* ========================= 类型代字字典（PRD §1.2 / 任务书 §4） ========================= */

/**
 * 类型代字全集（含兜底 other）。字典扩展自旧 [民行刑执][初终申再撤赔恢保异] 组合，
 * 覆盖 PRD §1.2 程序阶段表：民初/财保/执保/民终/民申/民再/执/执恢/执异/立/诉前调，
 * 无法识别的一律 'other'（不猜）。
 */
export const CASE_TYPE_CODES = [
  '民初',
  '财保',
  '执保',
  '民终',
  '民申',
  '民再',
  '执',
  '执恢',
  '执异',
  '立',
  '诉前调',
  'other',
] as const;

export type CaseTypeCode = (typeof CASE_TYPE_CODES)[number];

/** PRD §2.2 stage 枚举（程序案号专用，与旧 cases.stage 的 CaseStage 是两套口径） */
export type CaseProgramStage =
  | 'pre_litigation'
  | 'first'
  | 'preservation_review'
  | 'preservation_exec'
  | 'second'
  | 'retrial'
  | 'enforcement'
  | 'enforcement_resume'
  | 'enforcement_objection'
  | 'other';

const STAGE_BY_TYPE_CODE: Record<CaseTypeCode, CaseProgramStage> = {
  民初: 'first',
  财保: 'preservation_review',
  执保: 'preservation_exec',
  民终: 'second',
  民申: 'retrial',
  民再: 'retrial',
  执: 'enforcement',
  执恢: 'enforcement_resume',
  执异: 'enforcement_objection',
  立: 'pre_litigation',
  诉前调: 'pre_litigation',
  other: 'other',
};

/** 类型代字 → 程序阶段枚举（PRD §2.2）。未收录代字归 other。 */
export function stageFromTypeCode(typeCode: CaseTypeCode): CaseProgramStage {
  return STAGE_BY_TYPE_CODE[typeCode] ?? 'other';
}

/**
 * 已知程序链代字集（PRD §5.1 ②：民初↔财保/执保↔民终↔执/执恢，扩展含
 * 民申/民再/执异）。同一案件跨程序阶段的案号必落在此集合内且两两视为
 * 同链；立/诉前调（诉前端）与 other 不参与链关联。
 */
const CHAIN_CODES = new Set<CaseTypeCode>([
  '民初',
  '财保',
  '执保',
  '民终',
  '民申',
  '民再',
  '执',
  '执恢',
  '执异',
]);

/** 两类型代字是否属同一已知程序链（纯判定，matchCaseNumberToCase 用） */
export function isSameProcedureChain(a: CaseTypeCode, b: CaseTypeCode): boolean {
  return CHAIN_CODES.has(a) && CHAIN_CODES.has(b);
}

/* ========================= 四要素解析（PRD §1.2 / §2.2） ========================= */

export interface CaseNumberParts {
  /** normalizeCaseNumber 之后的输入串 */
  normalized: string;
  /** 收案年度；解析失败 null */
  year: number | null;
  /** 法院代字（省简称 + 4 位数字，如 云0111）；解析失败 null */
  courtCode: string | null;
  /** 类型代字（字典值或 other） */
  typeCode: CaseTypeCode;
  /** 案号中原样的类型代字片段（未识别时保留取证用；matched=false 时 null） */
  typeRaw: string | null;
  /** 案件编号（数字串原文，保留前导零） */
  seqNo: string | null;
  /** 是否完整匹配（年）法院代字+类型代字+编号+号 */
  matched: boolean;
}

const PARTS_RE = /^（(\d{4})）([一-龥]\d{4})([一-龥]{1,3}?)(\d+)号$/;

function unmatchedParts(normalized: string): CaseNumberParts {
  return {
    normalized,
    year: null,
    courtCode: null,
    typeCode: 'other',
    typeRaw: null,
    seqNo: null,
    matched: false,
  };
}

/**
 * 案号四要素解析：先过 normalizeCaseNumber（全角/空白归一），再按
 * `（年）法院代字 + 类型代字 + 编号 + 号` 拆解。任何不合式的输入都不抛，
 * 返回 matched=false + typeCode='other'。
 */
export function parseCaseNumberParts(raw: string | null | undefined): CaseNumberParts {
  const normalized = normalizeCaseNumber(raw);
  if (!normalized) return unmatchedParts('');
  const m = PARTS_RE.exec(normalized);
  if (!m) return unmatchedParts(normalized);
  const typeRaw = m[3];
  const typeCode = (CASE_TYPE_CODES as readonly string[]).includes(typeRaw)
    ? (typeRaw as CaseTypeCode)
    : 'other';
  return {
    normalized,
    year: Number(m[1]),
    courtCode: m[2],
    typeCode,
    typeRaw,
    seqNo: m[4],
    matched: true,
  };
}

/* ========================= 代字 → 法院 三态判定（PRD §2.6 规则 3） ========================= */

export type CourtCodeStatus = 'known' | 'unknown' | 'ambiguous';

export interface CourtCodeResolution {
  status: CourtCodeStatus;
  /** 案号中解析出的法院代字；不可解析时 null */
  courtCode: string | null;
  /** 命中 court 主数据的 id 列表（known 恰 1 个，ambiguous ≥2，unknown 为空） */
  courtIds: number[];
}

/**
 * 案号 → 法院代字 → court 主数据行的纯判定。
 * `courts` 由调用方从库里查出现行传入（本模块零 IO）；按 standard_code
 * 精确匹配：1 条 known / 0 条 unknown（进「待确认法院」建议）/ ≥2 条
 * ambiguous（合并歧义，走 merge_log 流程）。
 */
export function courtCodeFromCaseNumber(
  rawCaseNumber: string | null | undefined,
  courts: Array<{ id: number; standard_code: string | null }>,
): CourtCodeResolution {
  const parts = parseCaseNumberParts(rawCaseNumber);
  if (!parts.courtCode) {
    return { status: 'unknown', courtCode: null, courtIds: [] };
  }
  const hits = courts.filter((c) => c.standard_code && c.standard_code === parts.courtCode);
  if (hits.length === 1) return { status: 'known', courtCode: parts.courtCode, courtIds: [hits[0].id] };
  if (hits.length === 0) return { status: 'unknown', courtCode: parts.courtCode, courtIds: [] };
  return { status: 'ambiguous', courtCode: parts.courtCode, courtIds: hits.map((h) => h.id) };
}

/* ========================= 候选案件匹配（PRD §5.1 ② 规则层） ========================= */

export interface MatchCandidateCase {
  caseId: number;
  /** 该案件已有的程序案号串（未归一也可，内部再走 normalizeCaseNumber） */
  caseNumbers: string[];
  /** 该案件当事人姓名（含代理人姓名，按 trim 后精确比较） */
  partyNames: string[];
}

export interface MatchCandidateHit {
  caseId: number;
  /** 命中的既有程序案号（归一后的串） */
  viaCaseNumber: string;
  /** 当事人交集（姓名清单） */
  overlap: string[];
  reasons: string[];
}

export interface MatchCandidateReject {
  caseId: number;
  /** year_mismatch / court_code_mismatch / not_in_chain / no_party_intersection / unparseable */
  reason: string;
}

export interface CaseMatchDecision {
  /**
   * matched = 唯一候选 → 给已有案件添加案号；
   * ambiguous = 多候选 → 交 M2 队列/人工裁决（本卡只出判定）；
   * create_new = 无候选 → 建新案件。
   */
  status: 'matched' | 'ambiguous' | 'create_new';
  /** status=matched 时的目标案件 id，否则 null */
  caseId: number | null;
  candidates: MatchCandidateHit[];
  rejected: MatchCandidateReject[];
  /** 输入案号的四要素解析 */
  input: CaseNumberParts;
}

const trimName = (s: string | null | undefined): string => String(s ?? '').trim();

/**
 * 新案号该挂已有案件还是建新案件（PRD §5.1 ② 的规则层纯判定）：
 * 同年 + 同法院代字 + 类型代字属已知程序链 + 当事人交集非空 ⇒ 候选；
 * 多于一案命中 ⇒ ambiguous（不替人工拍板）。每个被拒案件带首要拒因。
 * M2 的 upsert 服务调用本函数；本卡只提供判定，不落库。
 */
export function matchCaseNumberToCase(
  input: { caseNumber: string; partyNames: string[] },
  cases: MatchCandidateCase[],
): CaseMatchDecision {
  const parts = parseCaseNumberParts(input.caseNumber);
  if (!parts.matched) {
    return {
      status: 'create_new',
      caseId: null,
      candidates: [],
      rejected: [],
      input: parts,
    };
  }
  const inputNames = new Set((input.partyNames ?? []).map(trimName).filter(Boolean));

  const candidates: MatchCandidateHit[] = [];
  const rejected: MatchCandidateReject[] = [];
  for (const c of cases) {
    let best: MatchCandidateHit | null = null;
    let firstReason: string | null = null;
    for (const num of c.caseNumbers) {
      const p = parseCaseNumberParts(num);
      let reason: string | null = null;
      if (!p.matched) reason = 'unparseable';
      else if (p.year !== parts.year) reason = 'year_mismatch';
      else if (p.courtCode !== parts.courtCode) reason = 'court_code_mismatch';
      else if (!isSameProcedureChain(parts.typeCode, p.typeCode)) reason = 'not_in_chain';
      else {
        const cNames = new Set((c.partyNames ?? []).map(trimName).filter(Boolean));
        const overlap: string[] = [];
        for (const n of inputNames) if (cNames.has(n)) overlap.push(n);
        if (overlap.length === 0) reason = 'no_party_intersection';
        else {
          const hit: MatchCandidateHit = {
            caseId: c.caseId,
            viaCaseNumber: p.normalized,
            overlap,
            reasons: [
              `同年（${parts.year}）`,
              `同法院代字（${parts.courtCode}）`,
              `程序链内（${p.typeCode}↔${parts.typeCode}）`,
              `当事人交集 ${overlap.length} 人`,
            ],
          };
          if (!best || overlap.length > best.overlap.length) best = hit;
        }
      }
      if (reason && (!firstReason || reasonRank(reason) < reasonRank(firstReason))) {
        firstReason = reason;
      }
    }
    if (best) candidates.push(best);
    else if (firstReason) rejected.push({ caseId: c.caseId, reason: firstReason });
  }

  candidates.sort((a, b) => b.overlap.length - a.overlap.length || a.caseId - b.caseId);
  if (candidates.length === 0) {
    return { status: 'create_new', caseId: null, candidates, rejected, input: parts };
  }
  if (candidates.length === 1) {
    return {
      status: 'matched',
      caseId: candidates[0].caseId,
      candidates,
      rejected,
      input: parts,
    };
  }
  return { status: 'ambiguous', caseId: null, candidates, rejected, input: parts };
}

/** 拒因优先级：越靠前越"结构性不匹配"，作为该案的首要拒因展示 */
function reasonRank(reason: string): number {
  switch (reason) {
    case 'unparseable':
      return 0;
    case 'year_mismatch':
      return 1;
    case 'court_code_mismatch':
      return 2;
    case 'not_in_chain':
      return 3;
    case 'no_party_intersection':
      return 4;
    default:
      return 9;
  }
}
