/**
 * M2 案件域读写服务（五切片①a 后端契约卡，2026-09-17）。
 *
 * 职责（任务书《开发任务书-案件工作区-M2.md》§2/§3）：
 *  - 案件聚合读：listCasesV2 / getCaseWorkspace / getCaseTimelineV2 / getCaseComms / getCaseHearings；
 *  - 案号原子操作：addCaseNumber / setPrimaryCaseNumber / reassignCaseNumber；
 *  - 唯一建档入口：ensureCaseFromCaseNumber（caseService.upsertCaseFromCaseNumber 改薄转发到这里，
 *    行为等价：旧列写入不变，追加 case_number 行幂等确保 + 代字命中则 case_court 移转）；
 *  - 当事人 / 号码 / 法院主数据写：addCaseParty … saveCourt …；
 *  - 双写缓存不变量（§3.1）：cases.case_number = 主案号规范串、cases.court_name = 当前法院名，
 *    唯一同步出处 syncLegacyCachesOnDb；**域表是事实源，旧列是缓存**；
 *  - M4 工作台待办（五切片②a，2026-09-18，任务书《开发任务书-工作台待办中心-M4.md》）：
 *    listWorkbenchTodos / manualAddTodo / manualUpdateTodo / manualDeleteTodo / setTodoStatus /
 *    acceptSuggestion / dismissSuggestion / listDocumentSuggestions。
 *    任务书 §5.1（2026-09-18 校准）：todoService.ts 撤销——todo 物化表与 link_suggestion 的
 *    全部域表 SQL 归位本文件（白名单不扩）；纯逻辑（派生八类 + A 层两族建议 + 排序/文案模板）
 *    在 todoRules.ts，本文件只做「SQL 取快照 → 纯函数 → 覆盖读写」装配（任务书 §3.3）。
 *
 * 纪律：
 *  - 纯 SQL + 既有纯函数（caseNumber.ts / partyContact.ts），零网络、零 UI；
 *  - 时间归一复用 caseService 的 toEpochMs / fromEpochMsCst（§3.8；caseService⇄caseDomain
 *    的 import 环是卡文设计的必然：caseService 转发建档到本模块、本模块复用其时区函数。
 *    两侧顶层都只声明函数、不求值对方导出，ESM/rollup 环安全）；
 *  - 未跑 T18 迁移的旧形状库（存量测试库）上 ensure 走 **legacy 降级路径**（无域表 = 纯旧行为），
 *    保证 db.test.ts 等既有零修改全绿；
 *  - 本文件是 15 张表（13 域表 + M4 todo + ⑩c-1 court_numbers）SQL 的合法出处之一
 *    （domainGrepGuard 白名单，任务书 M2 §3.7 / M4 §3.6「13→14」/ ⑩c-1「14→15」）。
 */
import path from 'node:path';
import { openDb, type DB } from './connection';
import {
  normalizeCaseNumber,
  parseCaseNumberParts,
  stageFromTypeCode,
  courtCodeFromCaseNumber,
  inferLegacyTypeAndStage,
  type CaseTypeCode,
} from './caseNumber';
import {
  normalizeIdNumber,
  normalizePhoneNumber,
  isServiceNumber,
  numberRawVariants,
} from './partyContact';
import { insertMergeLog } from './domainMigration';
import { toEpochMs, fromEpochMsCst, getDownloadDir } from './caseService';
import { getChecklist } from '../classifier/checklist';
import { sanitizePathSegment } from '../pathUtil';
import { isSubpoenaFile } from '../courtPdfDownloader.js';
import {
  computeDerivedTodos,
  computeSuggestions,
  sortTodoRows,
  DEFER_DEFAULT_DAYS,
  type DerivedTodoItem,
  type NumberCaseRow,
  type RuleCaseNumberRow,
  type RuleCaseRow,
  type RuleCommRow,
  type RuleDocRow,
  type RuleHearingRow,
  type RuleRecordingRow,
  type TodoKind,
  type TodoRefKind,
  type TodoRulesInput,
} from './todoRules';
import type {
  CaseRow,
  CaseType,
  CaseStage,
  NumberIdentityRow,
  NumberIdentityBinding,
  NumberIdentityCourtBinding,
} from './types';

/* ============================ 对外形状（§4） ============================ */

export interface CaseListV2Options {
  keyword?: string;
  /** '' / undefined = 不限 */
  status?: 'active' | 'closed' | '';
  stage?: string;
  courtId?: number;
  limit?: number;
  offset?: number;
}

export interface CaseNumberBrief {
  id: number;
  case_number: string;
  type_code: string | null;
  stage: string | null;
  is_primary: 0 | 1;
}

export interface PartySummary {
  plaintiff: number;
  defendant: number;
  third_party: number;
  agents: number;
  /** 「原告名(s) → 被告名(s)」，缺组省略 */
  label: string;
}

/**
 * listV2 返回形状。
 *
 * 两个计数口径必须分开（D15 计数 bug 根修）：
 *  - `total` = **当前筛选**命中数（status/stage/courtId/keyword 全部生效，分页上限无关）；
 *  - `allCount`/`activeCount`/`closedCount` = **全库**计数（不带任何 WHERE），供列表页
 *    三个状态标签的角标使用。角标若取 `total` 或前端从 `rows` 计数，切换标签时
 *    其余两个数字会跟着变（旧缺陷：37-31-6 → 选「在办」变 31-31-0）。
 */
export interface CaseListV2Result {
  rows: CaseListRowV2[];
  /** 当前筛选命中数（`rows` 的完整集大小，不受 limit/offset 影响） */
  total: number;
  /** 全库案件数（无筛选） */
  allCount: number;
  /** 全库在办数（status='active'，无筛选） */
  activeCount: number;
  /** 全库已结数（status='closed'，无筛选） */
  closedCount: number;
}

export interface CaseListRowV2 {
  id: number;
  title: string | null;
  status: string;
  close_method: string | null;
  our_role: string | null;
  cause: string | null;
  /** 卡文写 string|null；DB 是 REAL，如实返回 number|null（回报出入） */
  subject_amount: number | null;
  current_stage: string | null;
  /** 旧列只读展示（§3.2 冻结） */
  case_type: string;
  case_numbers: CaseNumberBrief[];
  party_summary: PartySummary;
  current_court_name: string | null;
  next_hearing_at: string | null;
  /** 主案号口径（§3.9）；无主案号 → null（UI 显示「—」） */
  checklist: { total: number; done: number } | null;
  /** 统一时间线最近 2 条短标（时间 DESC，最新在前） */
  latest_events: { at: string; kind: string; text: string }[];
  folder_path: string | null;
  alias: string | null;
}

export interface CasePartyBrief {
  id: number;
  name: string;
  kind: string | null;
  verified: boolean;
  legal_representative: string | null;
  org_name: string | null;
}

export interface PartyMembershipRow {
  membership_id: number;
  side: string;
  third_party_kind: string | null;
  side_index: number | null;
  joined_via: string | null;
  exit_status: string | null;
  sealed: number;
  party: CasePartyBrief;
  agents: { party_id: number; name: string; scope: string | null; phone: string | null }[];
  contacts: {
    contact_id: number;
    number: string;
    label: string | null;
    valid_from: string | null;
    valid_to: string | null;
    source: string | null;
  }[];
}

export interface CaseWorkspaceDetail {
  case: {
    id: number;
    title: string | null;
    status: string;
    close_method: string | null;
    our_role: string | null;
    cause: string | null;
    subject_amount: number | null;
    current_stage: string | null;
    folder_path: string | null;
    created_at: string;
    alias: string | null;
  };
  case_numbers: {
    id: number;
    case_number: string;
    year: number | null;
    court_code: string | null;
    type_code: string | null;
    seq_no: string | null;
    stage: string | null;
    is_primary: number;
    court_id: number | null;
    court_name: string | null;
    opened_at: string | null;
    closed_at: string | null;
  }[];
  parties: {
    plaintiff: PartyMembershipRow[];
    defendant: PartyMembershipRow[];
    third_party: PartyMembershipRow[];
  };
  case_courts: {
    case_court_id: number;
    court_id: number;
    court_name: string | null;
    court_level: string | null;
    proceeding: string | null;
    is_current: number;
    valid_from: string | null;
    valid_to: string | null;
  }[];
}

export interface TimelineEventV2 {
  /** 东八区展示串（无时间则空串） */
  at: string;
  epoch_ms: number | null;
  /**
   * court_phone（D14-4）：从文书 OCR 自动提取的法院部门电话上轴；
   * recording（N1，2026-10-28 用户裁决）：归案录音上轴；
   * case_created（N1）：建案事件（仅 created_source !== 'unknown' 时出）。
   */
  kind: 'document' | 'hearing' | 'sms' | 'court_phone' | 'recording' | 'case_created';
  /** null = 诉前材料 */
  case_number_id: number | null;
  /** 「民初2841」或「诉前」 */
  case_number_label: string;
  court_name: string | null;
  text: string;
  ref_kind: string;
  ref_id: number;
  /*
   * —— N1（2026-10-28）：以下四个可选字段**仅 `kind === 'recording'` 携带**。
   * 后端只给最小事实串（`通话录音 <号码>`）+ 这些裸字段，**方向词/时长词不在此拼**：
   * 方向词表单一出处是渲染层 `caseDisplay.ts`（commDirectionLabel 认 in/out），
   * 后端拼词会造第二出处（CLAUDE.md「一件事只允许一个出处」）。
   * 渲染层按需组合（灰显等由前端按字段自行判定，后端不做 keep_decision 过滤）。
   */
  /** 'in' | 'out' | 其它历史裸值（写路径零归一，见 partyContact 注释同源） */
  direction?: string | null;
  /** 话单时长（秒）——**计费口径**，与采集到的音频时长正交 */
  bill_duration_sec?: number | null;
  /** call_recordings.status（capturing/finalized/ready/failed/discarded…） */
  recording_status?: string | null;
  /** 人工确认结果：1=保存、0=丢弃、null=待确认 */
  keep_decision?: number | null;
}

export interface CaseCommsResult {
  calls: Record<string, unknown>[];
  sms: Record<string, unknown>[];
  mms: Record<string, unknown>[];
  recordings: Record<string, unknown>[];
}

/**
 * ⑩c-1（设计 §5.3 态 2「法院号」传导）：getCaseComms **法院窗独占命中行**的身份标记
 * （字段形态单一出处；循 ⑩c via_recording 先例=布尔+携带归属信息）。
 * **只在被标记的行上出现这三个键**——其余行（绑号窗/⑩c 派生窗/正文窗/未绑定）形态
 * 与本卡之前逐字一致（纯增量，既有测试原样绿）。
 * 标记条件＝归一号码命中本案当前法院（case_court is_current=1）的 court_numbers 绑定集，
 * 且**不在绑号窗**（calls 还须不在 ⑩c 派生集）——双窗同命中不标，绑号窗优先（⑩c 同构）。
 */
export interface CaseCommCourtMark {
  via_court: true;
  courtId: number;
  courtName: string;
}

/** ⑩c-1 写通道（case:courtNumberBind / case:courtNumberUnbind）成功信封 */
export interface CourtNumberWriteResult {
  ok: true;
  /** changed = 实际写入/删除行数 > 0；重复绑定 = { ok:true, changed:false } */
  changed: boolean;
}

/** ⑩c-1 写通道失败信封（⑩-0A 先例：未达写层 = { ok:false, error }，**无 changed 键**） */
export interface CourtNumberWriteFailure {
  ok: false;
  error: string;
}

export interface CourtRow {
  id: number;
  name: string;
  level: string | null;
  standard_code: string | null;
  region: string | null;
  phone: string | null;
  address: string | null;
  note: string | null;
  created_source: string;
  aliases: string[];
}

export interface PartyLibraryRow {
  id: number;
  kind: string | null;
  name: string;
  id_kind: string | null;
  id_number: string | null;
  verified: boolean;
  gender: string | null;
  address: string | null;
  note: string | null;
  legal_representative: string | null;
  org_name: string | null;
  case_count: number;
  merged_into: number | null;
  numbers: {
    contact_id: number;
    number: string;
    label: string | null;
    valid_from: string | null;
    valid_to: string | null;
    source: string | null;
  }[];
}

/** 写操作统一错误形态（卡文只给了 conflict 系列字段；{error} 沿用 case:ensureByNumber 先例，见回报） */
export interface DomainError {
  error: string;
}

const isErr = (x: object): x is DomainError => 'error' in x;

/* ============================ 内部工具 ============================ */

const CASE_COLS_13 = `id, case_number, court_name, case_type, stage, title, parties_json, status,
  folder_path, next_hearing_at, created_at, updated_at, closed_at`;
const nowCst = (): string => fromEpochMsCst(Date.now());

function err(msg: string): DomainError {
  return { error: msg };
}

/**
 * 域表是否就位（旧形状测试库 / 半迁移库 → false，ensure 走 legacy 降级路径）。
 * 以 case_number + court + case_court 三张必要表同时存在为准。
 */
function domainTablesReady(db: DB): boolean {
  try {
    const r = db
      .prepare(
        `SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table'
           AND name IN ('case_number', 'court', 'case_court')`,
      )
      .get() as { c: number };
    return r.c === 3;
  } catch {
    return false;
  }
}

function caseExists(db: DB, caseId: number): boolean {
  try {
    return !!db.prepare('SELECT 1 AS x FROM cases WHERE id = ?').get(caseId);
  } catch {
    return false;
  }
}

/**
 * cases 新列（T18 四列 + M2 close_method + N1 created_source）按**实际表结构**取用。
 * 不能假设「域表在 ⇒ 新列必在」：既有测试库（getAllCaseNumbers T14 损坏回退用例）
 * 会在域表健在时把 cases 手动还原成 M1 裸形状；生产库 applyDomainSchema 保证齐。
 * 列清单缓存挂在连接上（openDb 每操作短连接，一次 PRAGMA 开销可忽略）。
 */
const CASE_M2_EXTRA_COLS = [
  'our_role',
  'cause',
  'subject_amount',
  'current_stage',
  'close_method',
  'alias',
  // N1（2026-10-28）：建案来源（manual|auto|unknown），时间线 case_created 事件依据
  'created_source',
] as const;
const caseColCache = new WeakMap<DB, Set<string>>();

function caseColumnsPresent(db: DB): Set<string> {
  let have = caseColCache.get(db);
  if (!have) {
    const info = db.prepare('PRAGMA table_info(cases)').all() as { name: string }[];
    have = new Set(info.map((c) => c.name));
    caseColCache.set(db, have);
  }
  return have;
}

function caseHasColumn(db: DB, col: string): boolean {
  return caseColumnsPresent(db).has(col);
}

/** 案件行显式列清单（避免 SELECT *，守卫 D 口径） */
function caseSelectCols(db: DB): string {
  const extras = CASE_M2_EXTRA_COLS.filter((c) => caseColumnsPresent(db).has(c));
  return extras.length ? `${CASE_COLS_13}, ${extras.join(', ')}` : CASE_COLS_13;
}

/** 读取案件行（按实际列形态；旧形状 13 列 / 新形状含 M2 列均可） */
function readCaseRow(db: DB, caseId: number): CaseRow | null {
  return (
    (db.prepare(`SELECT ${caseSelectCols(db)} FROM cases WHERE id = ?`).get(caseId) as
      | CaseRow
      | undefined) ?? null
  );
}

function loadCaseNumberRows(db: DB, caseId: number): CaseNumberBrief[] {
  return db
    .prepare(
      `SELECT id, case_number, type_code, stage, is_primary FROM case_number
        WHERE case_id = ? ORDER BY is_primary DESC, id ASC`,
    )
    .all(caseId) as CaseNumberBrief[];
}

/** 案号串 → 「民初2841」式短标（无法拆四要素时回退原串） */
function caseNumberLabelOf(parts: { typeCode: CaseTypeCode; seqNo: string | null }, raw: string): string {
  return parts.seqNo ? `${parts.typeCode}${parts.seqNo}` : raw;
}

/* ==================== 并入重定向（P1-2 唯一出处） ==================== */

/**
 * 并入重定向后的终态主体 id。链深 ≤1：mergeParties 已挡「已并主体不能再并」与
 * 「目标不得已被并走」，一跳 merged_into 即等价递归，无需 CTE。
 * 四个读面（listV2 成员行 / workspace 三组卡 / comms 绑号集 / agents phone）
 * **必须先经本函数落到终态主体**，再取姓名、号码（留行是同一人的另一条路径，
 * merge 后终态号码集为留行号码的超集）；只有 listParties 保持 merged_into 排除。
 */
function resolvePartyTerminal(db: DB, partyId: number): number {
  const hit = db
    .prepare('SELECT merged_into FROM party WHERE id = ?')
    .get(partyId) as { merged_into: number | null } | undefined;
  return hit?.merged_into ?? partyId;
}

/** raw ids → 终态 id 批量映射（读面共用；同 id 只查一跳一次） */
function resolveTerminalMap(db: DB, partyIds: Iterable<number>): Map<number, number> {
  const map = new Map<number, number>();
  for (const id of new Set(partyIds)) map.set(id, resolvePartyTerminal(db, id));
  return map;
}

/** 批量取 party.name（读面重定向后按终态 id 集合一次查齐） */
function loadPartyNames(db: DB, partyIds: number[]): Map<number, string> {
  const map = new Map<number, string>();
  if (!partyIds.length) return map;
  const rows = db
    .prepare(`SELECT id, name FROM party WHERE id IN (${partyIds.map(() => '?').join(',')})`)
    .all(...partyIds) as Array<{ id: number; name: string }>;
  for (const r of rows) map.set(r.id, r.name);
  return map;
}

/* ==================== 事务内哨兵错误（P1-1 / 17b） ==================== */

/**
 * better-sqlite3 语义：事务回调 **return 即 COMMIT**。写后校验若要中止必须 throw
 * 触发回滚，外层捕获转 {error}。以下两个哨兵都服务于此（评审裁决口径）。
 */
class SelfAgentError extends Error {}
class BindTimestampError extends Error {}
/** M4 link:accept 写后校验失败哨兵（评审 P1-1 同口径：事务内 return=COMMIT，中止必须 throw） */
class LinkAcceptAbortError extends Error {}

/* ==================== 双写缓存同步（§3.1 唯一出处） ==================== */

/**
 * 把「主案号串 / 当前法院名」从域事实源刷进旧列缓存。
 *
 * 规则（回报口径）：
 *  - 案件在 case_number 表**有行** → cases.case_number = 主案号串（无主案号 = NULL）；
 *    一条行都没有（未迁移旧行）→ 保留现值不清空（存量读路径不能被新域逻辑误伤）；
 *  - 案件在 case_court 表**有行** → cases.court_name = 当前法院名（无 current = NULL）；
 *    没有任何行 → 保留现值（旧库/旧 upsert 直接写 court_name  extras 的行为等价所需）；
 *  - 两列都无变化时不写（不 bump updated_at，保住列表「最近更新」排序信号）。
 */
// export 按卡⑨ §2-F 终裁开放（courtBackfill 组装域三连复用；零行为变化，
// 本体不动——「一件事只允许一个出处」，link:accept 内联三连收敛挂账另卡）。
export function syncLegacyCachesOnDb(db: DB, caseId: number): void {
  const nums = db
    .prepare('SELECT case_number, is_primary FROM case_number WHERE case_id = ?')
    .all(caseId) as { case_number: string; is_primary: number }[];
  const ccs = db
    .prepare(
      `SELECT cc.is_current AS is_current, ct.name AS name
         FROM case_court cc JOIN court ct ON ct.id = cc.court_id
        WHERE cc.case_id = ?`,
    )
    .all(caseId) as { is_current: number; name: string }[];

  let newNum: string | null | undefined;
  if (nums.length > 0) {
    const primary = nums.find((n) => n.is_primary === 1);
    newNum = primary ? primary.case_number : null;
  }
  let newCourt: string | null | undefined;
  if (ccs.length > 0) {
    const cur = ccs.find((c) => c.is_current === 1);
    newCourt = cur ? cur.name : null;
  }
  if (newNum === undefined && newCourt === undefined) return;

  const curRow = db
    .prepare('SELECT case_number, court_name FROM cases WHERE id = ?')
    .get(caseId) as { case_number: string | null; court_name: string | null } | undefined;
  if (!curRow) return;

  const sets: string[] = [];
  const values: unknown[] = [];
  if (newNum !== undefined && (curRow.case_number ?? null) !== newNum) {
    sets.push('case_number = ?');
    values.push(newNum);
  }
  if (newCourt !== undefined && (curRow.court_name ?? null) !== newCourt) {
    sets.push('court_name = ?');
    values.push(newCourt);
  }
  if (sets.length === 0) return;
  db.prepare(`UPDATE cases SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(
    ...values,
    caseId,
  );
}

/** 缓存同步的独立入口（IPC 不需要；测试与后续卡复用） */
export function syncLegacyCaches(caseId: number, dbPath?: string): void {
  const db = openDb(dbPath);
  try {
    syncLegacyCachesOnDb(db, caseId);
  } finally {
    db.close();
  }
}

/* ==================== 案号行幂等确保 + 法院移转 ==================== */

/**
 * 单当前法院移转：旧 current 置 valid_to/is_current=0，新行置 current（§3.3）。
 * export 按卡⑨ §2-F 终裁开放（courtBackfill 域三连复用；零行为变化，本体不动）。
 */
export function transferCaseCourtOnDb(
  db: DB,
  caseId: number,
  courtId: number,
  proceeding: string | null,
  source: string,
): void {
  const cur = db
    .prepare('SELECT id, court_id FROM case_court WHERE case_id = ? AND is_current = 1')
    .get(caseId) as { id: number; court_id: number } | undefined;
  if (cur && cur.court_id === courtId) {
    // 已是当前法院：仅补 proceeding（若有），不移转
    if (proceeding) db.prepare('UPDATE case_court SET proceeding = ? WHERE id = ?').run(proceeding, cur.id);
    return;
  }
  if (cur) {
    db.prepare('UPDATE case_court SET is_current = 0, valid_to = ? WHERE id = ?').run(nowCst(), cur.id);
  }
  db.prepare(
    `INSERT INTO case_court (case_id, court_id, proceeding, is_current, valid_from, source)
     VALUES (?, ?, ?, 1, ?, ?)`,
  ).run(caseId, courtId, proceeding, nowCst(), source);
}

/** 案号 → court 主数据命中（代字三态走 courtCodeFromCaseNumber，§3.6） */
function resolveCourtForNumber(
  db: DB,
  canon: string,
): { courtId: number | null; courtPending: boolean } {
  const courts = db
    .prepare('SELECT id, standard_code FROM court WHERE standard_code IS NOT NULL')
    .all() as Array<{ id: number; standard_code: string | null }>;
  // 三态解析在纯函数内部完成（其自身会再 parse 一次，本函数不重复拆）
  const res = courtCodeFromCaseNumber(canon, courts);
  if (res.status === 'known') return { courtId: res.courtIds[0], courtPending: false };
  return { courtId: null, courtPending: true };
}

interface EnsureNumberResult {
  numberId: number;
  created: boolean;
  courtId: number | null;
  courtPending: boolean;
}

/**
 * case_number 行幂等确保：
 *  - 已存在（全局唯一串）→ 不写（归属检查在调用方）；
 *  - 缺行 → 插入；本案无主案号时自动 is_primary=1 并派生 current_stage（§3.2）；
 *  - 代字 known 命中 court 主数据 → case_court 移转（§5.1 ensure 语义；unknown/ambiguous 不动）。
 */
function ensureNumberRowOnDb(db: DB, caseId: number, canon: string): EnsureNumberResult {
  const existing = db
    .prepare('SELECT id, court_id FROM case_number WHERE case_number = ?')
    .get(canon) as { id: number; court_id: number | null } | undefined;
  if (existing) {
    return {
      numberId: existing.id,
      created: false,
      courtId: existing.court_id,
      courtPending: existing.court_id == null,
    };
  }
  const parts = parseCaseNumberParts(canon);
  const typeCode: CaseTypeCode = parts.matched ? parts.typeCode : 'other';
  const stage = stageFromTypeCode(typeCode);
  const hasPrimary = !!db
    .prepare('SELECT 1 AS x FROM case_number WHERE case_id = ? AND is_primary = 1')
    .get(caseId);
  const isPrimary: 0 | 1 = hasPrimary ? 0 : 1;
  const { courtId, courtPending } = resolveCourtForNumber(db, canon);

  const info = db
    .prepare(
      `INSERT INTO case_number
         (case_id, case_number, year, court_code, type_code, seq_no, stage, court_id, is_primary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(caseId, canon, parts.year, parts.courtCode, typeCode, parts.seqNo, stage, courtId, isPrimary);

  if (isPrimary === 1 && caseHasColumn(db, 'current_stage')) {
    db.prepare(`UPDATE cases SET current_stage = ?, updated_at = datetime('now') WHERE id = ?`).run(
      stage,
      caseId,
    );
  }
  if (courtId != null) {
    transferCaseCourtOnDb(db, caseId, courtId, null, 'case-number');
  }
  return { numberId: Number(info.lastInsertRowid), created: true, courtId, courtPending };
}

/* ==================== 唯一建档入口 ensureCaseFromCaseNumber ==================== */

/** 旧形状库（无域表）上的逐字节旧行为（= caseService.upsertCaseOnDb 原体的移植） */
function legacyUpsertCase(db: DB, num: string, extras: Partial<CaseRow>): CaseRow {
  const existing = db
    .prepare(`SELECT ${CASE_COLS_13} FROM cases WHERE case_number = ?`)
    .get(num) as CaseRow | undefined;
  if (existing) {
    if (existing.case_type === 'unknown' || existing.stage === 'unknown') {
      const inf = inferLegacyTypeAndStage(num);
      db.prepare(
        `UPDATE cases
            SET case_type = CASE WHEN case_type = 'unknown' THEN ? ELSE case_type END,
                stage = CASE WHEN stage = 'unknown' THEN ? ELSE stage END,
                updated_at = datetime('now')
          WHERE id = ?`,
      ).run(inf.case_type, inf.stage, existing.id);
      return db.prepare(`SELECT ${CASE_COLS_13} FROM cases WHERE id = ?`).get(existing.id) as CaseRow;
    }
    return existing;
  }
  const inf = inferLegacyTypeAndStage(num);
  const folder = getDownloadDir(db);
  const nowIso = new Date().toISOString();
  // N1：legacy 降级路径（无域表的旧形状库）同样是**自动归案**——它是
  // 「短信/文书带案号 ⇒ 建案」的旧行为移植，非用户手填。
  // 只在列存在时写（旧形状测试库无 created_source 列，硬写会 SQL 报错）。
  const hasSource = caseHasColumn(db, 'created_source');
  const row: Record<string, unknown> = {
    case_number: num,
    court_name: extras.court_name ?? null,
    case_type: extras.case_type && extras.case_type !== 'unknown' ? extras.case_type : inf.case_type,
    stage: extras.stage && extras.stage !== 'unknown' ? extras.stage : inf.stage,
    title: extras.title ?? null,
    parties_json: extras.parties_json ?? '[]',
    status: extras.status ?? 'active',
    folder_path: extras.folder_path ?? (folder ? path.join(folder, sanitizePathSegment(num)) : null),
    next_hearing_at: extras.next_hearing_at ?? null,
    created_at: nowIso,
    updated_at: nowIso,
    closed_at: extras.closed_at ?? null,
    ...(hasSource ? { created_source: 'auto' } : {}),
  };
  const cols = [
    'case_number', 'court_name', 'case_type', 'stage', 'title', 'parties_json', 'status',
    'folder_path', 'next_hearing_at', 'created_at', 'updated_at', 'closed_at',
    ...(hasSource ? ['created_source'] : []),
  ];
  const info = db
    .prepare(
      `INSERT INTO cases (${cols.join(', ')})
       VALUES (${cols.map((c) => `@${c}`).join(', ')})`,
    )
    .run(row);
  return db.prepare(`SELECT ${CASE_COLS_13} FROM cases WHERE id = ?`).get(info.lastInsertRowid) as CaseRow;
}

/** 域库上的新建案件（INSERT 列与旧实现逐字节一致；current_stage/域行由后续步骤补） */
function insertCaseRowOnDb(db: DB, num: string, extras: Partial<CaseRow>): number {
  const inf = inferLegacyTypeAndStage(num);
  const folder = getDownloadDir(db);
  const nowIso = new Date().toISOString();
  // N1（2026-10-28）：本函数是「短信/文书带案号 ⇒ 自动建案」的唯一落点 ⇒ created_source='auto'。
  // 只在列存在时写（半迁移库/旧形状库无此列；主库由 applyDomainSchema 保证有）。
  const hasSource = caseHasColumn(db, 'created_source');
  const row: Record<string, unknown> = {
    case_number: num,
    court_name: extras.court_name ?? null,
    case_type: extras.case_type && extras.case_type !== 'unknown' ? extras.case_type : inf.case_type,
    stage: extras.stage && extras.stage !== 'unknown' ? extras.stage : inf.stage,
    title: extras.title ?? null,
    parties_json: extras.parties_json ?? '[]',
    status: extras.status ?? 'active',
    folder_path: extras.folder_path ?? (folder ? path.join(folder, sanitizePathSegment(num)) : null),
    next_hearing_at: extras.next_hearing_at ?? null,
    created_at: nowIso,
    updated_at: nowIso,
    closed_at: extras.closed_at ?? null,
    ...(hasSource ? { created_source: 'auto' } : {}),
  };
  const cols = [
    'case_number', 'court_name', 'case_type', 'stage', 'title', 'parties_json', 'status',
    'folder_path', 'next_hearing_at', 'created_at', 'updated_at', 'closed_at',
    ...(hasSource ? ['created_source'] : []),
  ];
  const info = db
    .prepare(
      `INSERT INTO cases (${cols.join(', ')})
       VALUES (${cols.map((c) => `@${c}`).join(', ')})`,
    )
    .run(row);
  return Number(info.lastInsertRowid);
}

/**
 * 全仓**唯一建档入口**（任务书 §5.1）：
 *  - 域表未就位 → 纯旧行为（legacy 降级，db.test.ts 等既有测试库逐字节不变）；
 *  - 域表就位 → 单事务：域案号行优先定位归属（全局唯一串是事实源），
 *    旧缓存串次之；补建/补挂 + unknown 补全 + syncLegacyCaches。
 * 返回形状与旧 upsertCaseFromCaseNumber 一致（CaseRow）。
 */
export function ensureCaseFromCaseNumber(
  caseNumber: string,
  extras: Partial<CaseRow> = {},
  dbPath?: string,
): CaseRow {
  const db = openDb(dbPath);
  try {
    return ensureCaseFromCaseNumberOnDb(db, caseNumber, extras);
  } finally {
    db.close();
  }
}

export function ensureCaseFromCaseNumberOnDb(
  db: DB,
  caseNumber: string,
  extras: Partial<CaseRow> = {},
): CaseRow {
  const num = normalizeCaseNumber(caseNumber);
  if (!num) throw new Error('caseNumber 不能为空');
  if (!domainTablesReady(db)) return legacyUpsertCase(db, num, extras);

  const run = db.transaction((): CaseRow => {
    // 1) 域事实源：该规范串已登记在哪个案件（全局唯一）
    const cnHit = db
      .prepare('SELECT id, case_id FROM case_number WHERE case_number = ?')
      .get(num) as { id: number; case_id: number } | undefined;
    if (cnHit) {
      fillUnknownLegacyTypeStage(db, cnHit.case_id, num);
      syncLegacyCachesOnDb(db, cnHit.case_id);
      return readCaseRow(db, cnHit.case_id) as CaseRow;
    }
    // 2) 旧缓存串命中（未迁移的旧行 / T18 迁移跳过的行）
    const legacy = db
      .prepare('SELECT id FROM cases WHERE case_number = ? ORDER BY id LIMIT 1')
      .get(num) as { id: number } | undefined;
    const caseId = legacy ? legacy.id : insertCaseRowOnDb(db, num, extras);
    fillUnknownLegacyTypeStage(db, caseId, num);
    // 3) 追加域行（幂等确保 + 主案号/阶段/法院移转）
    ensureNumberRowOnDb(db, caseId, num);
    syncLegacyCachesOnDb(db, caseId);
    return readCaseRow(db, caseId) as CaseRow;
  });
  return run();
}

/** 旧行为：case_type/stage 仍为 unknown 时用最新推断补全，不覆盖人工值 */
function fillUnknownLegacyTypeStage(db: DB, caseId: number, num: string): void {
  const row = db
    .prepare('SELECT case_type, stage FROM cases WHERE id = ?')
    .get(caseId) as { case_type: string; stage: string } | undefined;
  if (!row) return;
  if (row.case_type === 'unknown' || row.stage === 'unknown') {
    const inf = inferLegacyTypeAndStage(num);
    db.prepare(
      `UPDATE cases
          SET case_type = CASE WHEN case_type = 'unknown' THEN ? ELSE case_type END,
              stage = CASE WHEN stage = 'unknown' THEN ? ELSE stage END,
              updated_at = datetime('now')
        WHERE id = ?`,
    ).run(inf.case_type, inf.stage, caseId);
  }
}

/* ==================== 案件聚合读（listV2 / workspace / create） ==================== */

export function listCasesV2(
  opts: CaseListV2Options = {},
  dbPath?: string,
): CaseListV2Result | DomainError {
  const limit = opts.limit ?? 300;
  const offset = opts.offset ?? 0;
  const db = openDb(dbPath);
  try {
    // P2-4：与文件内其余读写面一致的域表门禁（旧形状库上 SQL 会引用 case_number/case_court）。
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.status) {
      where.push('c.status = ?');
      params.push(opts.status);
    }
    if (opts.stage) {
      where.push('c.current_stage = ?');
      params.push(opts.stage);
    }
    if (opts.courtId) {
      where.push(
        'EXISTS (SELECT 1 FROM case_court f WHERE f.case_id = c.id AND f.is_current = 1 AND f.court_id = ?)',
      );
      params.push(opts.courtId);
    }
    const kw = String(opts.keyword ?? '').trim();
    if (kw) {
      const like = `%${kw}%`;
      where.push(
        `(IFNULL(c.case_number, '') LIKE ? OR IFNULL(c.title, '') LIKE ? OR IFNULL(c.court_name, '') LIKE ?
          OR EXISTS (SELECT 1 FROM case_number f WHERE f.case_id = c.id AND f.case_number LIKE ?))`,
      );
      params.push(like, like, like, like);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (
      db.prepare(`SELECT COUNT(*) AS c FROM cases c ${whereSql}`).get(...params) as { c: number }
    ).c;
    // D15：三个状态标签的角标口径 = **全库**计数，与上面的筛选集彻底解耦。
    // 一次聚合查询取齐（单表扫描，idx_cases_status 覆盖 status 分组），
    // 不按 status 逐条 COUNT，也不在渲染层从 rows 反推（rows 是筛选后的一页）。
    const statusCounts = db
      .prepare(`SELECT status, COUNT(*) AS c FROM cases GROUP BY status`)
      .all() as Array<{ status: string; c: number }>;
    let allCount = 0;
    let activeCount = 0;
    let closedCount = 0;
    for (const r of statusCounts) {
      allCount += r.c;
      if (r.status === 'active') activeCount = r.c;
      else if (r.status === 'closed') closedCount = r.c;
    }
    // M2/T18 新列按实际表结构取用（半迁移库不炸；缺列时行内值为 undefined → null）
    // N1：created_source 已并入 CASE_M2_EXTRA_COLS（缺列时不出现在 SELECT 里）；
    // created_at 是 13 列基线自带的，显式带出供 case_created 事件用（下方传 caseMeta，
    // 避免 collectCaseEvents 再查一次 cases 行）。
    const extraCols = CASE_M2_EXTRA_COLS.filter((c) => caseColumnsPresent(db).has(c)).map((c) => `c.${c}`);
    const base = db
      .prepare(
        `SELECT c.id, c.title, c.status, c.case_type, c.next_hearing_at, c.folder_path, c.updated_at, c.created_at${
          extraCols.length ? `, ${extraCols.join(', ')}` : ''
        }
           FROM cases c ${whereSql}
          ORDER BY CASE WHEN IFNULL(c.next_hearing_at, '') = '' THEN 1 ELSE 0 END ASC,
                   c.next_hearing_at ASC, c.updated_at DESC
          LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Array<Record<string, unknown> & { id: number }>;

    const ids = base.map((r) => r.id);
    const rows = ids.length ? assembleListRows(db, ids, base) : [];
    return { rows, total, allCount, activeCount, closedCount };
  } finally {
    db.close();
  }
}

/** 列表页派生数据批量装配（一次拿全案号/当事人/法院/清单，latest_events 逐案走统一时间线） */
function assembleListRows(
  db: DB,
  ids: number[],
  base: Array<Record<string, unknown> & { id: number }>,
): CaseListRowV2[] {
  const ph = ids.map(() => '?').join(',');

  const numberRows = db
    .prepare(
      `SELECT id, case_id, case_number, type_code, stage, is_primary FROM case_number
        WHERE case_id IN (${ph}) ORDER BY case_id, is_primary DESC, id ASC`,
    )
    .all(...ids) as Array<{ case_id: number } & CaseNumberBrief>;
  const numbersByCase = new Map<number, CaseNumberBrief[]>();
  for (const r of numberRows) {
    const arr = numbersByCase.get(r.case_id) ?? [];
    arr.push({
      id: r.id,
      case_number: r.case_number,
      type_code: r.type_code,
      stage: r.stage,
      is_primary: r.is_primary as 0 | 1,
    });
    numbersByCase.set(r.case_id, arr);
  }

  // P1-2：成员姓名按**终态主体**取名——被并主体的留行 membership 重定向到目标；
  // 计数（plaintiff/defendant/agents）维持逐行统计不变。
  const memberRowsRaw = db
    .prepare(
      `SELECT m.case_id, m.party_id, m.side, m.exit_status,
              (SELECT COUNT(*) FROM agent_representation ar WHERE ar.membership_id = m.id) AS agent_count
         FROM party_membership m
        WHERE m.case_id IN (${ph})`,
    )
    .all(...ids) as Array<{
    case_id: number;
    party_id: number;
    side: string | null;
    exit_status: string | null;
    agent_count: number;
  }>;
  const memberTerminal = resolveTerminalMap(db, memberRowsRaw.map((r) => r.party_id));
  const memberNames = loadPartyNames(db, [...new Set(memberTerminal.values())]);
  const memberRows = memberRowsRaw.map((r) => ({
    ...r,
    name: memberNames.get(memberTerminal.get(r.party_id) ?? r.party_id) ?? '',
  }));
  interface Agg {
    plaintiff: number;
    defendant: number;
    third_party: number;
    agents: number;
    names: Record<'plaintiff' | 'defendant', string[]>;
  }
  const aggByCase = new Map<number, Agg>();
  for (const r of memberRows) {
    let a = aggByCase.get(r.case_id);
    if (!a) {
      a = { plaintiff: 0, defendant: 0, third_party: 0, agents: 0, names: { plaintiff: [], defendant: [] } };
      aggByCase.set(r.case_id, a);
    }
    a.agents += r.agent_count;
    if (r.exit_status) continue; // 退出的人不计
    if (r.side === 'plaintiff') {
      a.plaintiff += 1;
      a.names.plaintiff.push(r.name);
    } else if (r.side === 'defendant') {
      a.defendant += 1;
      a.names.defendant.push(r.name);
    } else if (r.side === 'third_party') {
      a.third_party += 1;
    }
  }

  const courtRows = db
    .prepare(
      `SELECT cc.case_id, ct.name FROM case_court cc JOIN court ct ON ct.id = cc.court_id
        WHERE cc.case_id IN (${ph}) AND cc.is_current = 1`,
    )
    .all(...ids) as Array<{ case_id: number; name: string }>;
  const courtByCase = new Map<number, string>();
  for (const r of courtRows) courtByCase.set(r.case_id, r.name);

  // 清单齐备度（§3.9）：主案号名下 distinct 归档项命中数（archive_item 即 doc_type→清单项
  // 的落库形态，分类唯一出处 classifier/rules.ts；不另建第二套映射，见回报）。
  const checklistByCase = new Map<number, number>();
  const cl = db
    .prepare(
      `SELECT cn.case_id AS case_id, COUNT(DISTINCT d.archive_item) AS done
         FROM case_number cn JOIN court_documents d ON d.case_number_id = cn.id
        WHERE cn.case_id IN (${ph}) AND cn.is_primary = 1
          AND d.archive_item IS NOT NULL
        GROUP BY cn.case_id`,
    )
    .all(...ids) as Array<{ case_id: number; done: number }>;
  for (const r of cl) checklistByCase.set(r.case_id, r.done);

  const checklistTotal = getChecklist('practical').filter((c) => !c.generated).length;

  return base.map((b) => {
    const caseId = b.id;
    const numbers = numbersByCase.get(caseId) ?? [];
    const primary = numbers.find((n) => n.is_primary === 1);
    const a = aggByCase.get(caseId);
    const summary: PartySummary = {
      plaintiff: a?.plaintiff ?? 0,
      defendant: a?.defendant ?? 0,
      third_party: a?.third_party ?? 0,
      agents: a?.agents ?? 0,
      label: buildPartyLabel(a),
    };
    // 最新动态：统一时间线最近 2 条（时间 DESC，无时间的事件不入选）
    // N1：传 caseMeta（base 行已读到的三列）避免 collectCaseEvents 再查一次 cases。
    const events = collectCaseEvents(db, caseId, numbers, {
      createdAt: (b.created_at as string | null) ?? null,
      createdSource: (b.created_source as string | null | undefined) ?? null,
      title: (b.title as string | null) ?? null,
    })
      .filter((e) => e.epoch_ms != null)
      .sort((x, y) => (y.epoch_ms as number) - (x.epoch_ms as number))
      .slice(0, 2);
    return {
      id: caseId,
      title: (b.title as string | null) ?? null,
      status: b.status as string,
      close_method: (b.close_method as string | null) ?? null,
      our_role: (b.our_role as string | null) ?? null,
      cause: (b.cause as string | null) ?? null,
      subject_amount: (b.subject_amount as number | null) ?? null,
      current_stage: (b.current_stage as string | null) ?? null,
      case_type: b.case_type as string,
      case_numbers: numbers,
      party_summary: summary,
      current_court_name: courtByCase.get(caseId) ?? null,
      next_hearing_at: (b.next_hearing_at as string | null) ?? null,
      checklist: primary ? { total: checklistTotal, done: checklistByCase.get(caseId) ?? 0 } : null,
      latest_events: events.map((e) => ({ at: e.at, kind: e.kind, text: e.text })),
      folder_path: (b.folder_path as string | null) ?? null,
      alias: (b.alias as string | null) ?? null,
    };
  });
}

function buildPartyLabel(a?: {
  names: Record<'plaintiff' | 'defendant', string[]>;
}): string {
  if (!a) return '';
  const groups: string[] = [];
  if (a.names.plaintiff.length) groups.push(a.names.plaintiff.join('、'));
  if (a.names.defendant.length) groups.push(a.names.defendant.join('、'));
  return groups.join(' → ');
}

export function getCaseWorkspace(
  input: { caseId: number },
  dbPath?: string,
): CaseWorkspaceDetail | DomainError {
  const db = openDb(dbPath);
  try {
    const caseId = Number(input?.caseId);
    const row = readCaseRow(db, caseId);
    if (!row) return err('案件不存在');
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）'); // P2-4

    const numbers = db
      .prepare(
        `SELECT cn.id, cn.case_number, cn.year, cn.court_code, cn.type_code, cn.seq_no, cn.stage,
                cn.is_primary, cn.court_id, ct.name AS court_name, cn.opened_at, cn.closed_at
           FROM case_number cn LEFT JOIN court ct ON ct.id = cn.court_id
          WHERE cn.case_id = ? ORDER BY cn.is_primary DESC, cn.id ASC`,
      )
      .all(caseId) as CaseWorkspaceDetail['case_numbers'];

    const members = db
      .prepare(
        `SELECT m.id AS membership_id, m.side, m.third_party_kind, m.side_index, m.joined_via,
                m.exit_status, m.sealed, m.party_id
           FROM party_membership m
          WHERE m.case_id = ? ORDER BY IFNULL(m.side, ''), m.side_index ASC, m.id ASC`,
      )
      .all(caseId) as Array<{
      membership_id: number;
      side: string | null;
      third_party_kind: string | null;
      side_index: number | null;
      joined_via: string | null;
      exit_status: string | null;
      sealed: number;
      party_id: number;
    }>;

    const membershipIds = members.map((m) => m.membership_id);
    const agentRows = membershipIds.length
      ? (db
          .prepare(
            `SELECT ar.membership_id, ar.agent_party_id, ar.scope
               FROM agent_representation ar
              WHERE ar.membership_id IN (${membershipIds.map(() => '?').join(',')})`,
          )
          .all(...membershipIds) as Array<{
          membership_id: number;
          agent_party_id: number;
          scope: string | null;
        }>)
      : [];

    // P1-2（读面 2/4）：当事人卡、代理人条与 phone 一律先重定向到**终态主体**再取名下
    // 姓名/证件/号码。旧版 agent phone 子查询直接按 ar.agent_party_id 取绑——被并代理人的
    // 号码会随 merge 迁到终态名下而留行为空，故 phone 也改为按终态 id 从同一批绑号里取
    // （口径不变：valid_to IS NULL 中 pc.id 最大的一条）。
    const terminalOf = resolveTerminalMap(
      db,
      [...members.map((m) => m.party_id), ...agentRows.map((a) => a.agent_party_id)],
    );
    const displayIds = [...new Set(terminalOf.values())];
    interface PartyDisplay {
      id: number;
      name: string;
      kind: string | null;
      normalized_id_number: string | null;
      legal_representative: string | null;
      org_name: string | null;
    }
    const partyById = new Map<number, PartyDisplay>();
    if (displayIds.length) {
      const prows = db
        .prepare(
          `SELECT id, name, kind, normalized_id_number, legal_representative, org_name
             FROM party WHERE id IN (${displayIds.map(() => '?').join(',')})`,
        )
        .all(...displayIds) as PartyDisplay[];
      for (const p of prows) partyById.set(p.id, p);
    }
    const contactRows = displayIds.length
      ? (db
          .prepare(
            `SELECT pc.party_id, pc.id AS contact_id, c.normalized_number AS number, c.label,
                    pc.valid_from, pc.valid_to, pc.source
               FROM party_contacts pc JOIN contact c ON c.id = pc.contact_id
              WHERE pc.party_id IN (${displayIds.map(() => '?').join(',')})
              ORDER BY pc.id ASC`,
          )
          .all(...displayIds) as Array<{
          party_id: number;
          contact_id: number;
          number: string;
          label: string | null;
          valid_from: string | null;
          valid_to: string | null;
          source: string | null;
        }>)
      : [];
    const courts = db
      .prepare(
        `SELECT cc.id AS case_court_id, cc.court_id, ct.name AS court_name, ct.level AS court_level,
                cc.proceeding, cc.is_current, cc.valid_from, cc.valid_to
           FROM case_court cc JOIN court ct ON ct.id = cc.court_id
          WHERE cc.case_id = ? ORDER BY cc.is_current DESC, cc.id ASC`,
      )
      .all(caseId) as CaseWorkspaceDetail['case_courts'];

    const groups: CaseWorkspaceDetail['parties'] = { plaintiff: [], defendant: [], third_party: [] };
    const activePhone = (terminalId: number): string | null => {
      const active = contactRows.filter((c) => c.party_id === terminalId && c.valid_to == null);
      return active.length ? active[active.length - 1].number : null;
    };
    for (const m of members) {
      const key = m.side === 'plaintiff' || m.side === 'defendant' || m.side === 'third_party' ? m.side : null;
      if (!key) continue; // side NULL（旧迁移代理人/unknown）不进三组卡（见回报）
      const terminalId = terminalOf.get(m.party_id) ?? m.party_id;
      const p = partyById.get(terminalId);
      if (!p) continue; // party 无删除通道，理论不可达；留空卡不如跳行（见回报）
      groups[key].push({
        membership_id: m.membership_id,
        side: m.side ?? key,
        third_party_kind: m.third_party_kind,
        side_index: m.side_index,
        joined_via: m.joined_via,
        exit_status: m.exit_status,
        sealed: m.sealed,
        party: {
          id: terminalId,
          name: p.name,
          kind: p.kind,
          verified: p.normalized_id_number != null,
          legal_representative: p.legal_representative,
          org_name: p.org_name,
        },
        agents: agentRows
          .filter((r) => r.membership_id === m.membership_id)
          .map((r) => {
            const at = terminalOf.get(r.agent_party_id) ?? r.agent_party_id;
            return {
              party_id: at,
              name: partyById.get(at)?.name ?? '',
              scope: r.scope,
              phone: activePhone(at),
            };
          }),
        contacts: contactRows
          .filter((r) => r.party_id === terminalId)
          .map((r) => ({
            contact_id: r.contact_id,
            number: r.number,
            label: r.label,
            valid_from: r.valid_from,
            valid_to: r.valid_to,
            source: r.source,
          })),
      });
    }

    return {
      case: {
        id: row.id,
        title: row.title,
        status: row.status,
        close_method: row.close_method ?? null,
        our_role: row.our_role ?? null,
        cause: row.cause ?? null,
        subject_amount: row.subject_amount ?? null,
        current_stage: row.current_stage ?? null,
        folder_path: row.folder_path,
        created_at: row.created_at,
        alias: row.alias ?? null,
      },
      case_numbers: numbers,
      parties: groups,
      case_courts: courts,
    };
  } finally {
    db.close();
  }
}

export function createCase(
  input: { title: string; cause?: string | null; ourRole?: string | null; subjectAmount?: number | null },
  dbPath?: string,
): { caseId: number } | DomainError {
  const title = String(input?.title ?? '').trim();
  if (!title) return err('案件名称不能为空');
  const db = openDb(dbPath);
  try {
    const nowIso = new Date().toISOString();
    // P2-6 统一口径：新建案件尚无案号行 =「无主案号」⇒ current_stage 直接置 pre_litigation
    // （半迁移库无此列则跳过，与文件内其余 current_stage 写入口径一致）。
    const hasStage = caseHasColumn(db, 'current_stage');
    // N1（2026-10-28）：createCase 是**用户手填**建案的唯一入口 ⇒ created_source='manual'。
    // 同 hasStage 的形态：半迁移库无该列则跳过（生产库 applyDomainSchema 保证有）。
    const hasSource = caseHasColumn(db, 'created_source');
    const info = db
      .prepare(
        `INSERT INTO cases
           (case_number, court_name, case_type, stage, title, parties_json, status,
            folder_path, next_hearing_at, created_at, updated_at, our_role, cause, subject_amount${
              hasStage ? ', current_stage' : ''
            }${hasSource ? ', created_source' : ''})
         VALUES (NULL, NULL, 'unknown', 'unknown', @title, '[]', 'active',
                 NULL, NULL, @created_at, @updated_at, @our_role, @cause, @subject_amount${
                   hasStage ? ", 'pre_litigation'" : ''
                 }${hasSource ? ", 'manual'" : ''})`,
      )
      .run({
        title,
        created_at: nowIso,
        updated_at: nowIso,
        our_role: input?.ourRole ? String(input.ourRole) : null,
        cause: input?.cause ? String(input.cause) : null,
        subject_amount: typeof input?.subjectAmount === 'number' ? input.subjectAmount : null,
      });
    return { caseId: Number(info.lastInsertRowid) };
  } finally {
    db.close();
  }
}

/* ==================== 案号原子操作 ==================== */

export function addCaseNumber(
  input: { caseId: number; rawNumber: string },
  dbPath?: string,
):
  | { numberId: number; canonical: string; courtId: number | null; courtPending: boolean }
  | { conflictCaseId: number; canonical: string }
  | DomainError {
  const db = openDb(dbPath);
  try {
    const caseId = Number(input?.caseId);
    const canon = normalizeCaseNumber(input?.rawNumber);
    // 显式添加通道必须可解析四要素（ensure 旧路径不校验，行为等价不动它）
    if (!canon || !parseCaseNumberParts(canon).matched) return err('无法识别案号：输入为空或不符合案号格式');
    if (!caseExists(db, caseId)) return err('案件不存在');
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    const run = db.transaction(() => {
      const existing = db
        .prepare('SELECT id, case_id FROM case_number WHERE case_number = ?')
        .get(canon) as { id: number; case_id: number } | undefined;
      if (existing && existing.case_id !== caseId) {
        return { conflictCaseId: existing.case_id, canonical: canon };
      }
      const r = ensureNumberRowOnDb(db, caseId, canon);
      syncLegacyCachesOnDb(db, caseId);
      return { numberId: r.numberId, canonical: canon, courtId: r.courtId, courtPending: r.courtPending };
    });
    return run();
  } finally {
    db.close();
  }
}

export function setPrimaryCaseNumber(
  input: { caseId: number; numberId: number },
  dbPath?: string,
): { ok: true } | DomainError {
  const db = openDb(dbPath);
  try {
    const caseId = Number(input?.caseId);
    const numberId = Number(input?.numberId);
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    const row = db
      .prepare('SELECT id, case_id, type_code, is_primary FROM case_number WHERE id = ?')
      .get(numberId) as { id: number; case_id: number; type_code: string | null; is_primary: number } | undefined;
    if (!row) return err('案号不存在');
    if (row.case_id !== caseId) return err('案号不属于本案');
    // P2-5：主案号未变 → 不写标记、**不重派 current_stage**（保护 D5 人工改过的阶段值）。
    if (row.is_primary) return { ok: true };
    const run = db.transaction(() => {
      db.prepare('UPDATE case_number SET is_primary = 0 WHERE case_id = ? AND is_primary = 1').run(caseId);
      db.prepare('UPDATE case_number SET is_primary = 1 WHERE id = ?').run(numberId);
      const stage = stageFromTypeCode((row.type_code ?? 'other') as CaseTypeCode);
      if (caseHasColumn(db, 'current_stage')) {
        db.prepare(`UPDATE cases SET current_stage = ?, updated_at = datetime('now') WHERE id = ?`).run(
          stage,
          caseId,
        );
      }
      syncLegacyCachesOnDb(db, caseId);
      return { ok: true } as const;
    });
    return run();
  } finally {
    db.close();
  }
}

export function reassignCaseNumber(
  input: { numberId: number; toCaseId: number },
  dbPath?: string,
): { ok: true } | DomainError {
  const db = openDb(dbPath);
  try {
    const numberId = Number(input?.numberId);
    const toCaseId = Number(input?.toCaseId);
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    if (!caseExists(db, toCaseId)) return err('目标案件不存在');
    const row = db
      .prepare('SELECT id, case_id, case_number, type_code, is_primary FROM case_number WHERE id = ?')
      .get(numberId) as
      | { id: number; case_id: number; case_number: string; type_code: string | null; is_primary: number }
      | undefined;
    if (!row) return err('案号不存在');
    if (row.case_id === toCaseId) return { ok: true };
    const run = db.transaction(() => {
      const targetHasPrimary = !!db
        .prepare('SELECT 1 AS x FROM case_number WHERE case_id = ? AND is_primary = 1')
        .get(toCaseId);
      // 三态主案号规则（§5.2）：目标无主 → 自动升主；目标已有主 → 保持 0；
      // 源案失去主案号 → 允许无主案号。单条 UPDATE 完成，
      // 部分唯一索引 idx_case_number_primary 在任何时点都不被触碰。
      const promoted = !targetHasPrimary;
      db.prepare('UPDATE case_number SET case_id = ?, is_primary = ? WHERE id = ?').run(
        toCaseId,
        promoted ? 1 : 0,
        numberId,
      );
      // P2-6/7（任务书 §3.2「主案号**变更**时重派生」——只在两种变更情形动，
      // 非主号迁出/接收非主号两侧 current_stage 一律不碰，保住 D5 人工覆盖）：
      //  - 源案：被迁号正是源案主号（迁前 is_primary=1）⇒ 源案必失主（一案一主不变量）
      //    ⇒ 无主案号 ⇒ 'pre_litigation'（D5 零号特例，「末号迁走」分支）；
      //  - 目标案：本次 promoted（迁前无主，被迁号自动升主）⇒ 按新主 type_code 重派生；
      //  - 派生仍只走 stageFromTypeCode 一处。
      if (caseHasColumn(db, 'current_stage') && row.is_primary === 1) {
        db.prepare(`UPDATE cases SET current_stage = 'pre_litigation', updated_at = datetime('now') WHERE id = ?`).run(
          row.case_id,
        );
      }
      if (caseHasColumn(db, 'current_stage') && promoted) {
        db.prepare(`UPDATE cases SET current_stage = ?, updated_at = datetime('now') WHERE id = ?`).run(
          stageFromTypeCode((row.type_code ?? 'other') as CaseTypeCode),
          toCaseId,
        );
      }
      // P1-3：源案域行清零后，syncLegacyCaches 走「无域行 → 保留现值」分支，
      // 缓存里会留下**已被他案持有**的串（两案同串，getCaseByNumber 按 id 撞错案）。
      // 此处显式断掉残留：仅当缓存串 == 被迁串才置 NULL；court_name 侧不动。
      const srcLeft = (
        db.prepare('SELECT COUNT(*) AS c FROM case_number WHERE case_id = ?').get(row.case_id) as { c: number }
      ).c;
      if (srcLeft === 0) {
        const srcCache = db.prepare('SELECT case_number FROM cases WHERE id = ?').get(row.case_id) as
          | { case_number: string | null }
          | undefined;
        if (srcCache && (srcCache.case_number ?? null) === row.case_number) {
          db.prepare(`UPDATE cases SET case_number = NULL, updated_at = datetime('now') WHERE id = ?`).run(
            row.case_id,
          );
        }
      }
      insertMergeLog(db, {
        kind: 'case_number',
        fromId: row.case_id,
        toId: toCaseId,
        reason: '案号归属调整',
        createdBy: 'manual',
      });
      syncLegacyCachesOnDb(db, toCaseId);
      syncLegacyCachesOnDb(db, row.case_id);
      return { ok: true } as const;
    });
    return run();
  } finally {
    db.close();
  }
}

/* ==================== 当事人（案件侧） ==================== */

const SIDES = new Set(['plaintiff', 'defendant', 'third_party']);
const EXIT_STATUSES = new Set(['withdrawn', 'dismissed']);
const AGENT_SCOPES = new Set(['general', 'special']);

/** idKind → party.kind 粗映射（D1「补证件号归一」；未知取值 NULL 不猜，见回报） */
function deriveKindFromIdKind(idKind: string | null | undefined): string | null {
  const k = String(idKind ?? '').trim();
  if (['身份证', '居民身份证', '公民身份号码', 'person', '自然人'].includes(k)) return 'person';
  if (['统一社会信用代码', 'org', '法人', '组织'].includes(k)) return 'org';
  return null;
}

export function addCaseParty(
  input: {
    caseId: number;
    side: string;
    partyId?: number;
    newParty?: { name: string; kind?: string | null; idKind?: string | null; idNumber?: string | null };
    thirdPartyKind?: string | null;
    agentPartyIds?: number[];
  },
  dbPath?: string,
): { membershipId: number; partyId: number; existed?: boolean } | DomainError | ({ conflictPartyId: number } & DomainError) {
  const db = openDb(dbPath);
  try {
    const caseId = Number(input?.caseId);
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    if (!caseExists(db, caseId)) return err('案件不存在');
    if (!SIDES.has(input?.side)) return err('side 必须是 plaintiff/defendant/third_party');
    // third_party 的有独三/无独三子标（thirdPartyKind）缺失**不拦**：列留 NULL，最小摩擦（回报口径）

    // P1-1：代理人的「去重 / ≤2 / 存在性」三查移到事务**前**——此刻零写入，return err 安全。
    // 旧实现放在 party/membership 插入**之后**，事务回调 return = COMMIT（better-sqlite3 语义），
    // 半提交后重试又走 existed 分支返回 existed:true 永不补代理人 ⇒ 永久不一致。
    const agentIds = [...new Set((input.agentPartyIds ?? []).map(Number).filter((n) => Number.isFinite(n) && n > 0))];
    if (agentIds.length > 2) return err('代理人最多 2 人');
    for (const aid of agentIds) {
      if (!db.prepare('SELECT 1 AS x FROM party WHERE id = ?').get(aid)) return err(`代理人主体不存在：${aid}`);
    }

    const run = db.transaction((): { membershipId: number; partyId: number; existed?: boolean } | DomainError | ({ conflictPartyId: number } & DomainError) => {
      let partyId: number;
      if (input.partyId != null) {
        const hit = db.prepare('SELECT id FROM party WHERE id = ?').get(Number(input.partyId)) as
          | { id: number }
          | undefined;
        if (!hit) return err('主体不存在');
        partyId = hit.id;
      } else {
        const name = String(input.newParty?.name ?? '').trim();
        if (!name) return err('当事人名称不能为空（或需选择已有主体）');
        const norm = normalizeIdNumber(input.newParty?.idNumber);
        if (norm) {
          const conflict = db
            .prepare('SELECT id FROM party WHERE normalized_id_number = ? LIMIT 1')
            .get(norm) as { id: number } | undefined;
          if (conflict) return { error: '该证件号已存在于其他主体', conflictPartyId: conflict.id };
        }
        const kind = input.newParty?.kind ?? deriveKindFromIdKind(input.newParty?.idKind);
        const info = db
          .prepare(
            `INSERT INTO party (kind, name, id_kind, id_number, normalized_id_number, created_source)
             VALUES (?, ?, ?, ?, ?, 'manual')`,
          )
          .run(
            kind,
            name,
            input.newParty?.idKind ?? null,
            input.newParty?.idNumber ?? null,
            norm,
          );
        partyId = Number(info.lastInsertRowid);
      }

      // 「非本人」校验唯一留在事务内的一处：newParty 分支要等**新行 id** 才能比。
      // 必须 throw（事务内 return err = COMMIT），外层捕获转 err ⇒ 整体回滚。
      if (agentIds.includes(partyId)) throw new SelfAgentError();

      const existing = db
        .prepare('SELECT id FROM party_membership WHERE case_id = ? AND party_id = ?')
        .get(caseId, partyId) as { id: number } | undefined;
      if (existing) return { membershipId: existing.id, partyId, existed: true };

      const idxRow = db
        .prepare(
          `SELECT COALESCE(MAX(side_index), 0) + 1 AS n FROM party_membership
            WHERE case_id = ? AND IFNULL(side, '') = ?`,
        )
        .get(caseId, input.side) as { n: number };
      const mInfo = db
        .prepare(
          `INSERT INTO party_membership (case_id, party_id, side, third_party_kind, side_index, joined_via)
           VALUES (?, ?, ?, ?, ?, 'manual')`,
        )
        .run(
          caseId,
          partyId,
          input.side,
          input.side === 'third_party' ? input.thirdPartyKind ?? null : null,
          idxRow.n,
        );
      const membershipId = Number(mInfo.lastInsertRowid);

      // 三查已在事务前完成（去重/≤2/存在性），此处只剩「已存在主体作代理人」的幂等插行。
      for (const aid of agentIds) {
        db.prepare('INSERT INTO agent_representation (membership_id, agent_party_id) VALUES (?, ?)').run(
          membershipId,
          aid,
        );
      }
      return { membershipId, partyId };
    });
    try {
      return run();
    } catch (e) {
      if (e instanceof SelfAgentError) return err('本人不能作为自己的代理人');
      throw e;
    }
  } finally {
    db.close();
  }
}

export function exitCaseParty(
  input: { membershipId: number; exitStatus: string },
  dbPath?: string,
): { ok: true } | DomainError {
  const db = openDb(dbPath);
  try {
    const status = String(input?.exitStatus ?? '');
    if (!EXIT_STATUSES.has(status)) return err('exitStatus 必须是 withdrawn 或 dismissed');
    const info = db
      .prepare('UPDATE party_membership SET exit_status = ? WHERE id = ?')
      .run(status, Number(input?.membershipId));
    if (info.changes === 0) return err('当事人记录不存在');
    return { ok: true };
  } finally {
    db.close();
  }
}

export function setPartyAgents(
  input: { membershipId: number; agentPartyIds: number[]; scope: string },
  dbPath?: string,
): { ok: true } | DomainError {
  const db = openDb(dbPath);
  try {
    const membershipId = Number(input?.membershipId);
    if (!AGENT_SCOPES.has(input?.scope)) return err('scope 必须是 general 或 special');
    const m = db
      .prepare('SELECT id, party_id FROM party_membership WHERE id = ?')
      .get(membershipId) as { id: number; party_id: number } | undefined;
    if (!m) return err('当事人记录不存在');
    const ids = [...new Set((input?.agentPartyIds ?? []).map(Number).filter((n) => Number.isFinite(n) && n > 0))];
    // 「1–2 人校验，超限报错」：>2 拒绝；0 = 清空授权（回报取舍）
    if (ids.length > 2) return err('代理人最多 2 人');
    const run = db.transaction(() => {
      for (const aid of ids) {
        if (aid === m.party_id) return err('本人不能作为自己的代理人');
        if (!db.prepare('SELECT 1 AS x FROM party WHERE id = ?').get(aid)) return err(`代理人主体不存在：${aid}`);
      }
      db.prepare('DELETE FROM agent_representation WHERE membership_id = ?').run(membershipId);
      for (const aid of ids) {
        db.prepare(
          'INSERT INTO agent_representation (membership_id, agent_party_id, scope) VALUES (?, ?, ?)',
        ).run(membershipId, aid, input.scope);
      }
      return { ok: true } as const;
    });
    return run();
  } finally {
    db.close();
  }
}

/* ==================== 案件法院移转 ==================== */

export function setCaseCourt(
  input: { caseId: number; courtId: number; proceeding?: string | null },
  dbPath?: string,
): { ok: true } | DomainError {
  const db = openDb(dbPath);
  try {
    const caseId = Number(input?.caseId);
    const courtId = Number(input?.courtId);
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    if (!caseExists(db, caseId)) return err('案件不存在');
    if (!db.prepare('SELECT 1 AS x FROM court WHERE id = ?').get(courtId)) return err('法院不存在');
    const run = db.transaction(() => {
      transferCaseCourtOnDb(db, caseId, courtId, input?.proceeding ?? null, 'manual');
      syncLegacyCachesOnDb(db, caseId);
      return { ok: true } as const;
    });
    return run();
  } finally {
    db.close();
  }
}

/* ==================== 主体库（party 主数据） ==================== */

export function saveParty(
  input: {
    id?: number;
    name: string;
    kind?: string | null;
    idKind?: string | null;
    idNumber?: string | null;
    gender?: string | null;
    address?: string | null;
    note?: string | null;
    legalRepresentative?: string | null;
    orgName?: string | null;
  },
  dbPath?: string,
): { partyId: number } | { conflictPartyId: number } | DomainError {
  const db = openDb(dbPath);
  try {
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    const name = String(input?.name ?? '').trim();
    if (!name) return err('主体名称不能为空');
    const id = input?.id != null ? Number(input.id) : null;
    // P2-9：空串视为「无证件号」→ NULL（不让 id_number='' 幽灵值参与检索与后续判定）
    const idNumber = input?.idNumber === '' ? null : input?.idNumber;
    let existing: Record<string, unknown> | undefined;
    if (id != null) {
      existing = db
        .prepare(
          `SELECT id, kind, name, id_kind, id_number, normalized_id_number, merged_into
             FROM party WHERE id = ?`,
        )
        .get(id) as Record<string, unknown> | undefined;
      if (!existing) return err('主体不存在');
    }
    const norm = input?.idNumber !== undefined && input?.idNumber !== null
      ? normalizeIdNumber(input.idNumber)
      : ((existing?.normalized_id_number as string | null | undefined) ?? null);
    if (norm) {
      const conflict = db
        .prepare('SELECT id FROM party WHERE normalized_id_number = ? AND id <> ? LIMIT 1')
        .get(norm, id ?? -1) as { id: number } | undefined;
      if (conflict) return { conflictPartyId: conflict.id };
    }
    const run = db.transaction(() => {
      if (id != null && existing) {
        const kind =
          input.kind !== undefined ? input.kind : (existing.kind as string | null) ?? deriveKindFromIdKind(input.idKind ?? (existing.id_kind as string | null));
        db.prepare(
          `UPDATE party SET name = ?, kind = ?, id_kind = ?, id_number = ?, normalized_id_number = ?,
                  gender = ?, address = ?, note = ?, legal_representative = ?, org_name = ?,
                  updated_at = datetime('now')
             WHERE id = ?`,
        ).run(
          name,
          kind,
          input.idKind !== undefined ? input.idKind : (existing.id_kind as string | null),
          input.idNumber !== undefined ? idNumber ?? null : (existing.id_number as string | null),
          norm,
          input.gender !== undefined ? input.gender : (existing.gender as string | null),
          input.address !== undefined ? input.address : (existing.address as string | null),
          input.note !== undefined ? input.note : (existing.note as string | null),
          input.legalRepresentative !== undefined
            ? input.legalRepresentative
            : (existing.legal_representative as string | null),
          input.orgName !== undefined ? input.orgName : (existing.org_name as string | null),
          id,
        );
        return { partyId: id };
      }
      const info = db
        .prepare(
          `INSERT INTO party
             (kind, name, id_kind, id_number, normalized_id_number, gender, address, note,
              legal_representative, org_name, created_source)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual')`,
        )
        .run(
          input.kind ?? deriveKindFromIdKind(input.idKind),
          name,
          input.idKind ?? null,
          idNumber ?? null,
          norm,
          input.gender ?? null,
          input.address ?? null,
          input.note ?? null,
          input.legalRepresentative ?? null,
          input.orgName ?? null,
        );
      return { partyId: Number(info.lastInsertRowid) };
    });
    return run();
  } finally {
    db.close();
  }
}

export function listParties(
  opts: { keyword?: string; limit?: number } = {},
  dbPath?: string,
): { rows: PartyLibraryRow[]; total: number } {
  const db = openDb(dbPath);
  try {
    const limit = opts.limit ?? 100;
    const kw = String(opts.keyword ?? '').trim();
    const where: string[] = ['p.merged_into IS NULL'];
    const params: unknown[] = [];
    if (kw) {
      const like = `%${kw}%`;
      where.push(
        `(p.name LIKE ? OR IFNULL(p.id_number, '') LIKE ? OR IFNULL(p.normalized_id_number, '') LIKE ?
          OR EXISTS (SELECT 1 FROM party_alias pa WHERE pa.party_id = p.id AND pa.alias LIKE ?))`,
      );
      params.push(like, like, like, like);
    }
    const whereSql = `WHERE ${where.join(' AND ')}`;
    const total = (
      db.prepare(`SELECT COUNT(*) AS c FROM party p ${whereSql}`).get(...params) as { c: number }
    ).c;
    const rows = db
      .prepare(
        `SELECT p.id, p.kind, p.name, p.id_kind, p.id_number, p.normalized_id_number, p.gender,
                p.address, p.note, p.legal_representative, p.org_name, p.merged_into,
                (SELECT COUNT(*) FROM party_membership m WHERE m.party_id = p.id) AS case_count
           FROM party p ${whereSql}
          ORDER BY p.updated_at DESC, p.id DESC LIMIT ?`,
      )
      .all(...params, limit) as Array<Record<string, unknown> & { id: number }>;
    const ids = rows.map((r) => r.id);
    const contactRows = ids.length
      ? (db
          .prepare(
            `SELECT pc.party_id, pc.id AS contact_id, c.normalized_number AS number, c.label,
                    pc.valid_from, pc.valid_to, pc.source
               FROM party_contacts pc JOIN contact c ON c.id = pc.contact_id
              WHERE pc.party_id IN (${ids.map(() => '?').join(',')}) ORDER BY pc.id ASC`,
          )
          .all(...ids) as Array<{
          party_id: number;
          contact_id: number;
          number: string;
          label: string | null;
          valid_from: string | null;
          valid_to: string | null;
          source: string | null;
        }>)
      : [];
    return {
      rows: rows.map((r) => ({
        id: r.id,
        kind: (r.kind as string | null) ?? null,
        name: r.name as string,
        id_kind: (r.id_kind as string | null) ?? null,
        id_number: (r.id_number as string | null) ?? null,
        verified: r.normalized_id_number != null,
        gender: (r.gender as string | null) ?? null,
        address: (r.address as string | null) ?? null,
        note: (r.note as string | null) ?? null,
        legal_representative: (r.legal_representative as string | null) ?? null,
        org_name: (r.org_name as string | null) ?? null,
        case_count: r.case_count as number,
        merged_into: (r.merged_into as number | null) ?? null,
        numbers: contactRows
          .filter((c) => c.party_id === r.id)
          .map((c) => ({
            contact_id: c.contact_id,
            number: c.number,
            label: c.label,
            valid_from: c.valid_from,
            valid_to: c.valid_to,
            source: c.source,
          })),
      })),
      total,
    };
  } finally {
    db.close();
  }
}

export function verifyParty(
  input: { partyId: number; idKind: string; idNumber: string },
  dbPath?: string,
): { ok: true } | { ok: false; conflictPartyId: number } | DomainError {
  const db = openDb(dbPath);
  try {
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    const partyId = Number(input?.partyId);
    const norm = normalizeIdNumber(input?.idNumber);
    if (!norm) return err('证件号无效（仅接受 18 位身份证号或统一社会信用代码）');
    const p = db.prepare('SELECT id, kind FROM party WHERE id = ?').get(partyId) as
      | { id: number; kind: string | null }
      | undefined;
    if (!p) return err('主体不存在');
    const conflict = db
      .prepare('SELECT id FROM party WHERE normalized_id_number = ? AND id <> ? LIMIT 1')
      .get(norm, partyId) as { id: number } | undefined;
    if (conflict) return { ok: false, conflictPartyId: conflict.id };
    const kind = p.kind ?? deriveKindFromIdKind(input.idKind);
    db.prepare(
      `UPDATE party SET id_kind = ?, id_number = ?, normalized_id_number = ?, kind = ?,
              updated_at = datetime('now')
         WHERE id = ?`,
    ).run(input.idKind ?? null, input.idNumber ?? null, norm, kind, partyId);
    return { ok: true };
  } finally {
    db.close();
  }
}

export function mergeParties(
  input: { fromId: number; toId: number },
  dbPath?: string,
): { ok: true } | DomainError {
  const db = openDb(dbPath);
  try {
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    const fromId = Number(input?.fromId);
    const toId = Number(input?.toId);
    if (!Number.isFinite(fromId) || !Number.isFinite(toId)) return err('参数缺失');
    if (fromId === toId) return err('不能并入自身');
    const from = db
      .prepare('SELECT id, merged_into FROM party WHERE id = ?')
      .get(fromId) as { id: number; merged_into: number | null } | undefined;
    if (!from) return err('被并主体不存在');
    if (from.merged_into != null) return err('该主体已被并入其他主体，不能重复合并');
    const to = db.prepare('SELECT id, merged_into FROM party WHERE id = ?').get(toId) as
      | { id: number; merged_into: number | null }
      | undefined;
    if (!to) return err('目标主体不存在');
    if (to.merged_into != null) return err('目标主体已被并入其他主体');

    const run = db.transaction((): { ok: true } | DomainError => {
      // 三表迁移：membership / party_alias / party_contacts。
      // UNIQUE 撞键的同源行（目标主体同案已有 membership / 同别名 / 同号码同期绑定）
      // 留在被并主体上不清除（D2 无删除通道）。
      // P1-2 校准旧注释：**只有 listParties** 靠 `merged_into IS NULL` 排除留行；
      // listV2 / workspace 三组卡 / comms 绑号集 / agents phone 四个读面经
      // resolvePartyTerminal 重定向到目标主体（留行 = 同一人的另一条路径，
      // 展示姓名与号码集并归终态；计数不 dedupe，维持逐行口径）。
      const memberships = db
        .prepare('SELECT id, case_id FROM party_membership WHERE party_id = ?')
        .all(fromId) as Array<{ id: number; case_id: number }>;
      for (const mm of memberships) {
        const dup = db
          .prepare('SELECT 1 AS x FROM party_membership WHERE case_id = ? AND party_id = ?')
          .get(mm.case_id, toId);
        if (!dup) {
          db.prepare('UPDATE party_membership SET party_id = ? WHERE id = ?').run(toId, mm.id);
        }
      }
      const aliases = db
        .prepare('SELECT id, alias FROM party_alias WHERE party_id = ?')
        .all(fromId) as Array<{ id: number; alias: string }>;
      for (const al of aliases) {
        const dup = db.prepare('SELECT 1 AS x FROM party_alias WHERE party_id = ? AND alias = ?').get(toId, al.alias);
        if (!dup) db.prepare('UPDATE party_alias SET party_id = ? WHERE id = ?').run(toId, al.id);
      }
      const binds = db
        .prepare('SELECT id, contact_id, valid_from FROM party_contacts WHERE party_id = ?')
        .all(fromId) as Array<{ id: number; contact_id: number; valid_from: string | null }>;
      for (const b of binds) {
        const dup = db
          .prepare(
            'SELECT 1 AS x FROM party_contacts WHERE party_id = ? AND contact_id = ? AND IFNULL(valid_from, \'\') = ?',
          )
          .get(toId, b.contact_id, b.valid_from ?? '');
        if (!dup) db.prepare('UPDATE party_contacts SET party_id = ? WHERE id = ?').run(toId, b.id);
      }
      db.prepare(`UPDATE party SET merged_into = ?, updated_at = datetime('now') WHERE id = ?`).run(toId, fromId);
      insertMergeLog(db, { kind: 'party', fromId, toId, reason: '主体库人工合并', createdBy: 'manual' });
      return { ok: true };
    });
    return run();
  } finally {
    db.close();
  }
}

/* ==================== 号码（contact 主数据 + 绑定） ==================== */

export function addPartyContact(
  input: { partyId: number; rawNumber: string; label?: string | null },
  dbPath?: string,
): { contactId: number; existed?: boolean } | DomainError {
  const db = openDb(dbPath);
  try {
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    const partyId = Number(input?.partyId);
    if (!db.prepare('SELECT 1 AS x FROM party WHERE id = ?').get(partyId)) return err('主体不存在');
    const norm = normalizePhoneNumber(input?.rawNumber);
    if (!norm) return err('号码为空或无法解析');
    if (isServiceNumber(norm)) return err('法院服务号（1068/1069/12368 等）不能绑定到当事人');
    const run = db.transaction(() => {
      let c = db.prepare('SELECT id, label FROM contact WHERE normalized_number = ?').get(norm) as
        | { id: number; label: string | null }
        | undefined;
      if (!c) {
        const info = db
          .prepare('INSERT INTO contact (normalized_number, label, is_service) VALUES (?, ?, 0)')
          .run(norm, input.label ?? null);
        c = { id: Number(info.lastInsertRowid), label: input.label ?? null };
      } else if (input.label && c.label !== input.label) {
        // P2-8 口径留痕：contact 是**全局主数据**，label 后写者覆盖（任一主体带 label
        // 重绑同一号码即改写全局标签）。维持现状不做 per-party 标签，界面提示语在 ①b。
        db.prepare('UPDATE contact SET label = ? WHERE id = ?').run(input.label, c.id);
      }
      const active = db
        .prepare('SELECT 1 AS x FROM party_contacts WHERE party_id = ? AND contact_id = ? AND valid_to IS NULL')
        .get(partyId, c.id);
      if (active) return { contactId: c.id, existed: true };
      // 撤销后同秒再绑：valid_from 秒级精度会撞 UNIQUE(party_id,contact_id,valid_from)，
      // 逐秒后移直到不撞（测试暴露的真实缺陷，非仅测试现象）。
      let validFrom = nowCst();
      let free = false;
      for (let i = 0; i < 30; i++) {
        const hit = db
          .prepare('SELECT 1 AS x FROM party_contacts WHERE party_id = ? AND contact_id = ? AND valid_from = ?')
          .get(partyId, c.id, validFrom);
        if (!hit) {
          free = true;
          break;
        }
        const ms = toEpochMs(validFrom);
        if (ms == null) break;
        validFrom = fromEpochMsCst(ms + 1000);
      }
      // 17b：30 次仍撞 → 抛哨兵整体回滚（旧行为是 INSERT 裸抛 SqliteError 给 IPC 层）。
      // 不能事务内 return err：上面可能已新建 contact 行/覆盖 label，return = COMMIT 半提交。
      if (!free) throw new BindTimestampError();
      db.prepare(
        `INSERT INTO party_contacts (party_id, contact_id, valid_from, source, confidence)
         VALUES (?, ?, ?, 'manual', 1.0)`,
      ).run(partyId, c.id, validFrom);
      return { contactId: c.id };
    });
    try {
      return run();
    } catch (e) {
      if (e instanceof BindTimestampError) return err('绑定时间冲突：同秒重试窗口已用尽，请稍后再试');
      throw e;
    }
  } finally {
    db.close();
  }
}

/**
 * 解绑（④a 终裁 D-2.3）：返回 `changed` = UPDATE 实际失效的行数——零命中回
 * `{ ok: true, changed: 0 }` 而非静默 ok（双活行/重复解绑场景调用方可据此判断
 * 是否真撤掉了卡面所见的绑定；键对语义见 lookupNumberIdentity 头注释 D-2 条目）。
 */
export function revokePartyContact(
  input: { partyId: number; contactId: number },
  dbPath?: string,
): { ok: true; changed: number } | DomainError {
  const db = openDb(dbPath);
  try {
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    // 换号不删旧绑（§3.5）：只给未失效的当前绑置 valid_to
    const info = db
      .prepare(
        `UPDATE party_contacts SET valid_to = ?
          WHERE party_id = ? AND contact_id = ? AND valid_to IS NULL`,
      )
      .run(nowCst(), Number(input?.partyId), Number(input?.contactId));
    return { ok: true, changed: info.changes };
  } finally {
    db.close();
  }
}

/* ==================== 号码身份批量反查（④a 通信组，任务书 §4.1-5） ==================== */

/** 入参号码数上限（超限回 DomainError，**不静默截断**；律师单机一屏会话远小于此，护栏而非阈值） */
const NUMBER_IDENTITY_MAX = 500;

/**
 * `case:numberIdentity`：通信域「这号是谁/在哪个案子」身份卡读通道（批量反查）。
 * 归一与服务号判定与 addPartyContact **共用单一出处**（partyContact.ts，B 裁决）。
 *
 * 口径（任务书 §4.1-5 + ④a 终裁 D-2/D-3/D-4，逐条）：
 *  - 入参 trim → 原始串去重 → 上限 500（超限回 DomainError('号码数量超过上限')）；
 *  - normalizePhoneNumber 归一失败（清洗后为空串，如「未知」/纯字母）的号码**丢弃**；
 *    归一后再按 norm 去重（'+86138…' 与 '138…' 收敛为同一行）；
 *  - `number` 字段回**归一后**号码（contact.normalized_number 为键，域内读面同款口径，
 *    如 getCaseComms 的 `c.normalized_number AS number`）；
 *  - `rawNumbers`（D-3）：收敛到本归一号码的**全部**输入原始串（trim 后形态，
 *    '+86…'/'0086…'/'裸号' 三者全收，非仅首见），按入参首见序——④b store 靠它建
 *    原始串→行 的 map，**不得自行再归一**（归一唯一出处 partyContact.ts）；
 *  - rows 含「有生效当事人绑定 ∪ 服务号 ∪ 有法院绑定（⑩c-1）」（§4.2 测试口径
 *    「未绑定=不出现在 rows」；服务号必出——前端「服务号」徽标靠 isService；
 *    ⑩c-1 起纯法院绑号也出行——身份徽标第四态「法院号」的设计 §5.3 依赖，
 *    courtBindings 为空数组的行形态与 ④a 逐字一致，纯增量）；
 *    三者皆无 = 未绑定/未解析，不在 rows 中；
 *  - bindings：party_contacts(valid_to IS NULL) JOIN contact，party_id 经
 *    resolveTerminalMap **终态重定向**后取姓名（P1-2 口径：跨案合并留行绑号在终态名下）；
 *    同一号码对同一终态主体去重（合并撞双活行时只出**首见键对**，pc.id 升序=先绑行）；
 *    一号绑多主体 → 多条 binding；
 *  - 解绑键（D-2）：binding.boundPartyId（绑定行真实 party_id，合并留行时 ≠ 终态
 *    partyId）+ binding.contactId 供 partyContactRevoke 对准行；既有 partyId 是终态
 *    id，只作展示/路由。已知语义：解绑首见活行后，另一活行（不同 party_id 同 contact）
 *    仍在 → 卡面仍显绑定，需再次解绑（caseDomainNumberIdentity.test 双活行用例有断言钉死）；
 *  - side（D-4 措辞收窄）：与 getCaseComms **共用 resolveTerminalMap 重定向函数**；
 *    side 作用域不同——本函数取终态主体全部案件中 id 最小 membership 的 side，
 *    getCaseComms 为案件内首见；
 *  - caseNumbers：终态主体全部 membership 所在案件的全部 case_number 串，去重升序。
 */
export function lookupNumberIdentity(
  input: { numbers: string[] },
  dbPath?: string,
): { rows: NumberIdentityRow[] } | DomainError {
  if (!Array.isArray(input?.numbers)) return err('numbers 必须为字符串数组');
  // trim → 原始串去重 → 上限检查（先于一切重活；超限不截断）
  const trimmed = [...new Set(input.numbers.map((n) => String(n ?? '').trim()).filter((s) => s !== ''))];
  if (trimmed.length > NUMBER_IDENTITY_MAX) return err('号码数量超过上限');

  const db = openDb(dbPath);
  try {
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    // 归一并丢弃不可解析号码（norm 为空串 = 清洗后无数字，「未知」等字面量在此出局）；
    // 同时按 norm 收集**全部**收敛到它的输入原始串（D-3：trim 后形态、入参首见序，
    // trimmed 已做原始串去重故此处每形态只出现一次）——前端靠 rawNumbers 回显，禁自归一
    const norms: string[] = [];
    const rawByNorm = new Map<string, string[]>();
    for (const t of trimmed) {
      const norm = normalizePhoneNumber(t);
      if (!norm) continue;
      let raws = rawByNorm.get(norm);
      if (!raws) {
        raws = [];
        rawByNorm.set(norm, raws);
        norms.push(norm);
      }
      raws.push(t);
    }
    if (norms.length === 0) return { rows: [] };

    // 生效绑定：号码（归一键）→ 绑定行（pc.id 升序 = 先绑先出，binding 数组顺序稳定）。
    // D-2：带回 pc.id（绑定行 id，去重首见序依据）/ pc.party_id（解绑键 boundPartyId）/
    // pc.contact_id（解绑键 contactId），解绑不再要求调用方猜终态 id 对准行。
    const inPh = norms.map(() => '?').join(',');
    const bindRows = db
      .prepare(
        `SELECT c.normalized_number AS number, pc.id AS bind_id,
                pc.party_id AS party_id, pc.contact_id AS contact_id
           FROM party_contacts pc JOIN contact c ON c.id = pc.contact_id
          WHERE pc.valid_to IS NULL AND c.normalized_number IN (${inPh})
          ORDER BY pc.id ASC`,
      )
      .all(...norms) as Array<{ number: string; bind_id: number; party_id: number; contact_id: number }>;

    // 终态重定向（与 getCaseComms 共用 resolveTerminalMap 重定向函数；side 作用域不同见
    // 头注释 D-4 条目）：留行绑号落到终态主体名下再取名/取案号
    const terminalOf = resolveTerminalMap(db, bindRows.map((r) => r.party_id));
    const termIds = [...new Set(bindRows.map((r) => terminalOf.get(r.party_id) ?? r.party_id))];
    const partyNames = loadPartyNames(db, termIds);

    // 终态主体 membership：含「一跳并进终态的留行主体」（party.merged_into ∈ termIds）——
    // getCaseComms 也把重定向后的留行 membership 记在终态名下；本函数必须如此，否则合并
    // 留行独占的案件会整体漏案号。side = 终态主体全部 membership 中 id 最小（最早）那条
    // （作用域与 getCaseComms 的「案件内首见」不同，见头注释 D-4 条目）。
    const memSrcRows = termIds.length
      ? (db
          .prepare(
            `SELECT id FROM party WHERE id IN (${termIds.map(() => '?').join(',')})
               OR merged_into IN (${termIds.map(() => '?').join(',')})`,
          )
          .all(...termIds, ...termIds) as Array<{ id: number }>)
      : [];
    const memSrcIds = memSrcRows.map((r) => r.id);
    const memTerminalOf = resolveTerminalMap(db, memSrcIds);
    const memRows = memSrcIds.length
      ? (db
          .prepare(
            `SELECT party_id, case_id, side FROM party_membership
              WHERE party_id IN (${memSrcIds.map(() => '?').join(',')}) ORDER BY id ASC`,
          )
          .all(...memSrcIds) as Array<{ party_id: number; case_id: number; side: string | null }>)
      : [];
    const caseIdsByTerminal = new Map<number, number[]>();
    const sideByTerminal = new Map<number, string | null>();
    for (const m of memRows) {
      const t = memTerminalOf.get(m.party_id) ?? m.party_id;
      if (!sideByTerminal.has(t)) sideByTerminal.set(t, m.side ?? null);
      const arr = caseIdsByTerminal.get(t) ?? [];
      if (!arr.includes(m.case_id)) arr.push(m.case_id);
      caseIdsByTerminal.set(t, arr);
    }
    const allCaseIds = [...new Set(memRows.map((m) => m.case_id))];
    const numberRowsByCase = new Map<number, string[]>();
    if (allCaseIds.length) {
      const cnRows = db
        .prepare(
          `SELECT case_id, case_number FROM case_number WHERE case_id IN (${allCaseIds.map(() => '?').join(',')})`,
        )
        .all(...allCaseIds) as Array<{ case_id: number; case_number: string }>;
      for (const r of cnRows) {
        const arr = numberRowsByCase.get(r.case_id) ?? [];
        arr.push(r.case_number);
        numberRowsByCase.set(r.case_id, arr);
      }
    }
    // 终态级可缓存部分（姓名/side/案号集只由 terminalId 决定）；行级字段（contactId/
    // boundPartyId）在装配循环按首见绑定行补齐——缓存不得整条复用，否则双活行场景
    // 第二条不同来源行会带错解绑键（D-2）。
    type BindingBase = Pick<NumberIdentityBinding, 'partyId' | 'partyName' | 'side' | 'caseNumbers'>;
    const bindingCache = new Map<number, BindingBase | null>();
    const bindingOf = (terminalId: number): BindingBase | null => {
      if (bindingCache.has(terminalId)) return bindingCache.get(terminalId) ?? null;
      const partyName = partyNames.get(terminalId);
      if (!partyName) {
        bindingCache.set(terminalId, null);
        return null; // 终态主体行缺失（理论不可达）：无名可显，跳过（与 getCaseComms 一致）
      }
      const nums = new Set<string>();
      for (const cid of caseIdsByTerminal.get(terminalId) ?? []) {
        for (const n of numberRowsByCase.get(cid) ?? []) nums.add(n);
      }
      const b: BindingBase = {
        partyId: terminalId,
        partyName,
        side: sideByTerminal.get(terminalId) ?? null,
        caseNumbers: [...nums].sort(),
      };
      bindingCache.set(terminalId, b);
      return b;
    };

    const bindingsByNumber = new Map<string, NumberIdentityBinding[]>();
    for (const r of bindRows) {
      const terminalId = terminalOf.get(r.party_id) ?? r.party_id;
      const base = bindingOf(terminalId);
      if (!base) continue;
      const list = bindingsByNumber.get(r.number) ?? [];
      // 键对 (number, 终态 id) 去重，bindRows 已按 pc.id 升序 ⇒ 留「首见键对」= 先绑行。
      // D-2 已知语义：解绑该首见行后另一活行仍生效、卡面仍显绑定（头注释有述，测试有钉）。
      if (!list.some((x) => x.partyId === terminalId)) {
        list.push({ ...base, contactId: r.contact_id, boundPartyId: r.party_id });
        bindingsByNumber.set(r.number, list);
      }
    }

    // ⑩c-1（设计 §5.3 态 2）：号码级法院绑定反查（走 idx_court_numbers_norm 的
    // IN 窗形态——按归一号集合过滤，非全表扫）；caseCount 口径单一出处见
    // types.ts NumberIdentityCourtBinding 注释（is_current=1 当前归属，非历史）。
    // 同号绑多法院 → 多条（UNIQUE(court_id, normalized_number) 保证对内不重）；
    // court_id 升序 = 稳定序。court JOIN：孤儿绑定行（理论不可达，FK 拦截）不出。
    const courtBindRows = db
      .prepare(
        `SELECT cn.normalized_number AS number, cn.court_id AS court_id, ct.name AS court_name,
                (SELECT COUNT(DISTINCT cc.case_id) FROM case_court cc
                  WHERE cc.court_id = cn.court_id AND cc.is_current = 1) AS case_count
           FROM court_numbers cn JOIN court ct ON ct.id = cn.court_id
          WHERE cn.normalized_number IN (${inPh})
          ORDER BY cn.court_id ASC`,
      )
      .all(...norms) as Array<{
      number: string;
      court_id: number;
      court_name: string;
      case_count: number;
    }>;
    const courtBindingsByNumber = new Map<string, NumberIdentityCourtBinding[]>();
    for (const r of courtBindRows) {
      let list = courtBindingsByNumber.get(r.number);
      if (!list) {
        list = [];
        courtBindingsByNumber.set(r.number, list);
      }
      list.push({ courtId: r.court_id, courtName: r.court_name, caseCount: r.case_count });
    }

    // rows：按入参首见顺序装配；出「有当事人绑定 ∪ 服务号 ∪ 有法院绑定（⑩c-1）」
    // （头注释口径；⑩c-1 行集扩展——纯法院绑号不出行则「法院号」徽标态不可达）。
    const rows: NumberIdentityRow[] = [];
    for (const norm of norms) {
      const bindings = bindingsByNumber.get(norm) ?? [];
      const courtBindings = courtBindingsByNumber.get(norm) ?? [];
      const isService = isServiceNumber(norm);
      if (bindings.length === 0 && courtBindings.length === 0 && !isService) continue;
      rows.push({
        number: norm,
        isService,
        rawNumbers: rawByNorm.get(norm) ?? [],
        bindings,
        courtBindings,
      });
    }
    return { rows };
  } finally {
    db.close();
  }
}

/* ==================== ⑩c-1 号码级法院绑定（court_numbers，设计 §5.3 态 2） ==================== */

/**
 * 绑定/解绑共用入参守卫（**未达写层即返回 { ok:false, error }，无 changed 键**，
 * ⑩-0A 信封先例）。四分支口径：
 *  - courtId 非正整数（Number 宽容后再核整数性——IPC 层 input 是 unknown 形态）；
 *  - number trim 后为空；
 *  - normalizePhoneNumber 归一失败（清洗后无数字，如「未知」/纯字母 → 空串）。
 * 「court 表查无该行」需要库连接，归各通道内检查（同守卫消息文案）。
 * 归一**唯一出处 partyContact.normalizePhoneNumber**（红线：渲染层零归一，
 * court_numbers.normalized_number 只存本函数输出，④ contact.normalized_number 同口径）。
 */
function validateCourtNumberInput(
  input: { courtId: number; number: string } | undefined,
): { ok: true; courtId: number; norm: string } | CourtNumberWriteFailure {
  const courtId = Number(input?.courtId);
  if (!Number.isInteger(courtId) || courtId <= 0) return { ok: false, error: 'courtId 必须为正整数' };
  const raw = String(input?.number ?? '').trim();
  if (!raw) return { ok: false, error: 'number 不能为空' };
  const norm = normalizePhoneNumber(raw);
  if (!norm) return { ok: false, error: 'number 无法归一（清洗后无有效数字）' };
  return { ok: true, courtId, norm };
}

/** 归一通过后再核 court 行存在（两通道同谓词）；不存在返回错误信封 */
function courtRowGuard(db: DB, courtId: number): CourtNumberWriteFailure | null {
  const hit = db.prepare('SELECT 1 AS x FROM court WHERE id = ?').get(courtId);
  return hit ? null : { ok: false, error: '法院不存在' };
}

/**
 * `case:courtNumberBind`：把一个号码绑为某法院的号（持久、号码级，态 2）。
 * 归一（单一出处见 validateCourtNumberInput）→ `INSERT OR IGNORE`（UNIQUE(court_id,
 * normalized_number) 去重：重复绑定 = { ok:true, changed:false }，幂等）→ { ok, changed }。
 * created_at 用 nowCst（caseDomain 时间戳助手同形，域内时间口径唯一）。
 */
export function bindCourtNumber(
  input: { courtId: number; number: string },
  dbPath?: string,
): CourtNumberWriteResult | CourtNumberWriteFailure {
  const v = validateCourtNumberInput(input);
  if (!v.ok) return v;
  const db = openDb(dbPath);
  try {
    if (!domainTablesReady(db)) return { ok: false, error: '领域数据层未就位（请先完成启动迁移）' };
    const missing = courtRowGuard(db, v.courtId);
    if (missing) return missing;
    const info = db
      .prepare(
        `INSERT OR IGNORE INTO court_numbers (court_id, normalized_number, created_at)
         VALUES (?, ?, ?)`,
      )
      .run(v.courtId, v.norm, nowCst());
    return { ok: true, changed: info.changes > 0 };
  } finally {
    db.close();
  }
}

/**
 * `case:courtNumberUnbind`：解除某号的法院归属（按归一键 DELETE，与绑定同归一
 * 形态入参——'+86…' 与裸号解同一行）。重复解绑 = { ok:true, changed:false }。
 * 解绑后该号通信退出案件 comms 法院窗、new_number_claim 代办下次 todo:list 重现
 * （派生不落库，todoRules 无本卡变更）。
 */
export function unbindCourtNumber(
  input: { courtId: number; number: string },
  dbPath?: string,
): CourtNumberWriteResult | CourtNumberWriteFailure {
  const v = validateCourtNumberInput(input);
  if (!v.ok) return v;
  const db = openDb(dbPath);
  try {
    if (!domainTablesReady(db)) return { ok: false, error: '领域数据层未就位（请先完成启动迁移）' };
    const missing = courtRowGuard(db, v.courtId);
    if (missing) return missing;
    const info = db
      .prepare('DELETE FROM court_numbers WHERE court_id = ? AND normalized_number = ?')
      .run(v.courtId, v.norm);
    return { ok: true, changed: info.changes > 0 };
  } finally {
    db.close();
  }
}

/* ==================== 法院库 ==================== */

/* ------------------------------------------------------------------ *
 * D15-2（2026-10-22）关联引擎的域侧读投影。
 *
 * 为什么放在本文件而不是新的 callAudio 模块：`court_numbers` / `case_court` /
 * `court` / `case_number` 的 SQL 级引用被 test/db/domainGrepGuard.test.ts 钉在白名单
 * 文件内（含本文件）。关联引擎（callAudio/courtPhoneMatcher.ts）只消费这里的投影，
 * 自身**零域表 SQL**——口径不扩散、白名单不扩。
 *
 * 读面口径（与 getCaseComms 法院窗同源）：
 *  - 「在办案件」= case_court.is_current = 1 且 cases.status = 'active'（设计 §二）；
 *  - 号码绑定可比对集合 = court_numbers 中 source_doc_id 非空 **或** verified = 1 的行
 *    （设计 §四），即「有文书来源」或「人工核实过」的号；手填未核实的号不参与自动关联。
 *  - normalized_number 已是写路径归一的产物（addCourtPhone / bindCourtNumber 都过
 *    partyContact.normalizePhoneNumber）；本层不再二次清洗，仅原样透传给调用方。
 * ------------------------------------------------------------------ */

/** 关联引擎的号码绑定行（court_numbers 投影，只含匹配所需三列） */
export interface CourtNumberMatchSourceRow {
  court_phone_id: number;
  court_id: number;
  normalized_number: string;
}

/** 关联引擎的候选案件行（在办 + 当前法院归属 + 案号/当事人摘要，供 LLM prompt 与自动关联共用） */
export interface CaseMatchCandidateRow {
  caseId: number;
  title: string | null;
  /** 该案全部案号（主案号在前） */
  caseNumbers: string[];
  primaryCaseNumber: string | null;
  courtName: string | null;
  /** 当事人姓名（经 resolvePartyTerminal 落到终态主体，与列表读同口径） */
  partyNames: string[];
}

/**
 * D15-2：可参与号码匹配的法院号码绑定（source_doc_id 非空 或 verified = 1）。
 *
 * D15-3（反向匹配）的 `includePhoneId`：把**用户刚手动添加的那一行**纳入本轮可比对集合。
 * 为什么必须开这个口子——`addCourtPhone` 落库形态固定是 `verified = 0, source_doc_id = NULL`
 * （手动行无来源文书、等人工核实），**恰好**被上面的谓词整类排除。若反向匹配直接复用
 * 无条件版本，「添加法院电话 ⇒ 匹配近 3 天录音」会是**恒定空转**：它拿不到新号，
 * 第一层永远判 no_match。这不是放宽口径，而是把「本次动作的对象」加进来——
 * 用户刚刚亲手录入了这个号，其可信度由该动作本身提供；其余「手填未核实」行
 * 仍然不参与自动关联（设计 §四谓词不变，D15-2 既有测试继续钉住）。
 *
 * @param opts.includePhoneId 额外纳入的 court_numbers.id（D15-3 传新插入行 id）；缺省不纳入
 * @returns 行数组（按 id 升序，保证批量匹配的写入顺序稳定可复现）；域表未就位回 DomainError。
 */
export function listCourtNumberMatchSources(
  dbPath?: string,
  opts: { includePhoneId?: number } = {},
): CourtNumberMatchSourceRow[] | DomainError {
  const db = openDb(dbPath);
  try {
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    const extraId = Number(opts.includePhoneId);
    const includeExtra = Number.isInteger(extraId) && extraId > 0;
    return db
      .prepare(
        `SELECT cn.id AS court_phone_id, cn.court_id, cn.normalized_number
           FROM court_numbers cn
          WHERE cn.source_doc_id IS NOT NULL OR cn.verified = 1${
            includeExtra ? ' OR cn.id = ?' : ''
          }
          ORDER BY cn.id ASC`,
      )
      .all(...(includeExtra ? [extraId] : [])) as CourtNumberMatchSourceRow[];
  } finally {
    db.close();
  }
}

/**
 * D15-2：某法院下**恰好/可能**归属的在办案件（is_current = 1 且 status = 'active'）。
 * 调用方据 length 判「单案件自动关联（1）」/「歧义待确认（>1）」/「无可关联（0）」。
 * @returns 候选案件行（按 caseId 升序，prompt 编号稳定）；域表未就位回 DomainError。
 */
export function listActiveCasesForCourt(
  courtId: number,
  dbPath?: string,
): CaseMatchCandidateRow[] | DomainError {
  const id = Number(courtId);
  if (!Number.isInteger(id) || id <= 0) return err('courtId 必须是正整数');
  const db = openDb(dbPath);
  try {
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    const base = db
      .prepare(
        `SELECT c.id AS caseId, c.title, c.court_name AS courtName
           FROM cases c
           JOIN case_court cc ON cc.case_id = c.id
          WHERE cc.court_id = ? AND cc.is_current = 1 AND c.status = 'active'
          ORDER BY c.id ASC`,
      )
      .all(id) as Array<{ caseId: number; title: string | null; courtName: string | null }>;
    if (!base.length) return [];
    const caseIds = base.map((r) => r.caseId);
    const ph = caseIds.map(() => '?').join(',');

    // 主案号在前（is_primary DESC），同案号按 id 稳定
    const numRows = db
      .prepare(
        `SELECT case_id, case_number, is_primary FROM case_number
          WHERE case_id IN (${ph}) ORDER BY case_id, is_primary DESC, id ASC`,
      )
      .all(...caseIds) as Array<{ case_id: number; case_number: string; is_primary: number }>;
    const numbersByCase = new Map<number, { all: string[]; primary: string | null }>();
    for (const r of numRows) {
      const slot = numbersByCase.get(r.case_id) ?? { all: [], primary: null };
      slot.all.push(r.case_number);
      if (r.is_primary === 1 && slot.primary === null) slot.primary = r.case_number;
      numbersByCase.set(r.case_id, slot);
    }

    // 当事人姓名：经终态主体取（合并留行并入目标，与 listCasesV2 的 P1-2 同口径）
    const memRows = db
      .prepare(
        `SELECT m.case_id, m.party_id FROM party_membership m WHERE m.case_id IN (${ph})`,
      )
      .all(...caseIds) as Array<{ case_id: number; party_id: number }>;
    const terminalOf = resolveTerminalMap(
      db,
      memRows.map((m) => m.party_id),
    );
    const terminalIds = [...new Set(terminalOf.values())];
    const names = loadPartyNames(db, terminalIds);
    const namesByCase = new Map<number, Set<string>>();
    for (const m of memRows) {
      const name = names.get(terminalOf.get(m.party_id) ?? m.party_id);
      if (!name) continue;
      const set = namesByCase.get(m.case_id) ?? new Set<string>();
      set.add(name);
      namesByCase.set(m.case_id, set);
    }

    return base.map((r) => {
      const nums = numbersByCase.get(r.caseId);
      return {
        caseId: r.caseId,
        title: r.title,
        caseNumbers: nums?.all ?? [],
        primaryCaseNumber: nums?.primary ?? null,
        courtName: r.courtName,
        partyNames: [...(namesByCase.get(r.caseId) ?? [])],
      };
    });
  } finally {
    db.close();
  }
}

/**
 * D15-2：人工确认关联前的目标案件存在性检查（`callAudio:confirmMatch` 用）。
 * 只查存在性、**不**限定 active：人工确认是第三层兜底，用户明确指定的案件不该被
 * 状态谓词否决（与 callRecordingService.assignCase 的零状态校验同口径）。
 */
export function caseExistsForMatch(caseId: number, dbPath?: string): boolean {
  const id = Number(caseId);
  if (!Number.isInteger(id) || id <= 0) return false;
  const db = openDb(dbPath);
  try {
    return !!db.prepare('SELECT 1 AS x FROM cases WHERE id = ?').get(id);
  } catch {
    // 旧形状库（无 cases 表）⇒ 视为不存在，由调用方回失败信封
    return false;
  } finally {
    db.close();
  }
}

export function listCourts(
  opts: { keyword?: string } = {},
  dbPath?: string,
): { rows: CourtRow[]; total: number } {
  const db = openDb(dbPath);
  try {
    const kw = String(opts.keyword ?? '').trim();
    const where: string[] = [];
    const params: unknown[] = [];
    if (kw) {
      const like = `%${kw}%`;
      where.push(
        `(ct.name LIKE ? OR IFNULL(ct.standard_code, '') LIKE ? OR IFNULL(ct.region, '') LIKE ?
          OR EXISTS (SELECT 1 FROM court_alias ca WHERE ca.court_id = ct.id AND ca.alias LIKE ?))`,
      );
      params.push(like, like, like, like);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (
      db.prepare(`SELECT COUNT(*) AS c FROM court ct ${whereSql}`).get(...params) as { c: number }
    ).c;
    const rows = db
      .prepare(
        `SELECT ct.id, ct.name, ct.level, ct.standard_code, ct.region, ct.phone, ct.address,
                ct.note, ct.created_source
           FROM court ct ${whereSql} ORDER BY ct.name ASC`,
      )
      .all(...params) as Array<Record<string, unknown> & { id: number }>;
    const ids = rows.map((r) => r.id);
    const aliasRows = ids.length
      ? (db
          .prepare(`SELECT court_id, alias FROM court_alias WHERE court_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`)
          .all(...ids) as Array<{ court_id: number; alias: string }>)
      : [];
    return {
      rows: rows.map((r) => ({
        id: r.id,
        name: r.name as string,
        level: (r.level as string | null) ?? null,
        standard_code: (r.standard_code as string | null) ?? null,
        region: (r.region as string | null) ?? null,
        phone: (r.phone as string | null) ?? null,
        address: (r.address as string | null) ?? null,
        note: (r.note as string | null) ?? null,
        created_source: r.created_source as string,
        aliases: aliasRows.filter((a) => a.court_id === r.id).map((a) => a.alias),
      })),
      total,
    };
  } finally {
    db.close();
  }
}

export function saveCourt(
  input: {
    id?: number;
    name: string;
    level?: string | null;
    standardCode?: string | null;
    region?: string | null;
    phone?: string | null;
    address?: string | null;
    note?: string | null;
  },
  dbPath?: string,
): { courtId: number } | { conflictName: number } | { conflictCode: number } | DomainError {
  const db = openDb(dbPath);
  try {
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    const name = String(input?.name ?? '').trim();
    if (!name) return err('法院名称不能为空');
    const id = input?.id != null ? Number(input.id) : null;
    if (id != null && !db.prepare('SELECT 1 AS x FROM court WHERE id = ?').get(id)) return err('法院不存在');
    const code = String(input?.standardCode ?? '').trim() || null;
    const nameHit = db
      .prepare('SELECT id FROM court WHERE name = ? AND id <> ? LIMIT 1')
      .get(name, id ?? -1) as { id: number } | undefined;
    if (nameHit) return { conflictName: nameHit.id };
    if (code) {
      const codeHit = db
        .prepare('SELECT id FROM court WHERE standard_code = ? AND id <> ? LIMIT 1')
        .get(code, id ?? -1) as { id: number } | undefined;
      if (codeHit) return { conflictCode: codeHit.id };
    }
    const run = db.transaction(() => {
      if (id != null) {
        db.prepare(
          `UPDATE court SET name = ?, level = ?, standard_code = ?, region = ?, phone = ?, address = ?,
                  note = ?, updated_at = datetime('now')
             WHERE id = ?`,
        ).run(
          name,
          input.level ?? null,
          code,
          input.region ?? null,
          input.phone ?? null,
          input.address ?? null,
          input.note ?? null,
          id,
        );
        return { courtId: id };
      }
      const info = db
        .prepare(
          `INSERT INTO court (name, level, standard_code, region, phone, address, note, created_source)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'manual')`,
        )
        .run(name, input.level ?? null, code, input.region ?? null, input.phone ?? null, input.address ?? null, input.note ?? null);
      return { courtId: Number(info.lastInsertRowid) };
    });
    return run();
  } finally {
    db.close();
  }
}

export function addCourtAlias(
  input: { courtId: number; alias: string },
  dbPath?: string,
): { ok: true } | DomainError {
  const db = openDb(dbPath);
  try {
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    const courtId = Number(input?.courtId);
    const alias = String(input?.alias ?? '').trim();
    if (!alias) return err('别名不能为空');
    if (!db.prepare('SELECT 1 AS x FROM court WHERE id = ?').get(courtId)) return err('法院不存在');
    const dup = db
      .prepare('SELECT 1 AS x FROM court_alias WHERE court_id = ? AND alias = ?')
      .get(courtId, alias);
    if (!dup) db.prepare('INSERT INTO court_alias (court_id, alias) VALUES (?, ?)').run(courtId, alias);
    return { ok: true };
  } finally {
    db.close();
  }
}

/* ==================== 读投影：统一时间线 ==================== */

/**
 * N1（2026-10-28）：`collectCaseEvents` 的案件级元信息（`case_created` 事件源）。
 *
 * 为什么要传参：`collectCaseEvents` 被 `listCasesV2` 每行调用一次（N+1 既有形态），
 * 若函数内再 `SELECT … FROM cases WHERE id = ?` 就是**第二条**读 cases 行的查询。
 * 调用方（listCasesV2 的 base 行 / getCaseTimelineV2 的 readCaseRow）本来就把
 * 这些列读出来了，传进来即可。未传时函数内兜底查一次（注释见实现处）。
 *
 * 三个字段都可为 null：半迁移库缺列、created_at 为脏值等。
 */
export interface CaseTimelineMeta {
  createdAt: string | null;
  /** `manual | auto | unknown`（存量行可能仍是 null = 本次迁移前未回填） */
  createdSource: string | null;
  title: string | null;
}

/**
 * 本案统一时间线事件源（§4 口径，从近到远返回（2026-09-20 卡⑨ 裁决 H 翻序）；
 * 无时间的事件仍排末尾）：
 *  - documents：case_id 直挂 OR case_number_id IN 本案号 OR 旧串匹配（未回填行兜底）；
 *  - hearings：case_number_id IN OR 旧串匹配；
 *  - sms：**单径**——正文 LIKE 本案任一规范案号（2026-09-20 卡⑥ 裁决 A：
 *    linkedSms（被本案文书 sms_id 引用）径整径移除，见下方注释）；
 *  - court_phone（D14-4）：当前法院下的 **自动提取**（source_doc_id IS NOT NULL）
 *    或 **人工已核实**（verified = 1）court_numbers 行；未核实的手动添加行不上轴
 *    （D15：旧口径漏了 verified 支，手动核实过的号码在时间轴看不见，见下方 4) 块注释）。
 *  - recording（N1，2026-10-28 用户裁决）：`call_recordings.case_id` 直挂的归案录音；
 *  - case_created（N1）：建案事件，`created_source !== 'unknown'` 才出（见 6) 块）。
 * 通话/彩信上轴仍是 M3（§7）范围，本函数零引用。
 */
function collectCaseEvents(
  db: DB,
  caseId: number,
  numbers?: CaseNumberBrief[],
  caseMeta?: CaseTimelineMeta,
): TimelineEventV2[] {
  const nums =
    numbers ??
    db
      .prepare('SELECT id, case_number, type_code, seq_no FROM case_number WHERE case_id = ?')
      .all(caseId) as CaseNumberBrief[];
  const ids = nums.map((n) => n.id);
  const serials = nums.map((n) => n.case_number);
  const labelOf = new Map<number, string>();
  for (const n of nums) {
    labelOf.set(n.id, caseNumberLabelOf(parseCaseNumberParts(n.case_number), n.case_number));
  }
  labelOf.set(-1, '诉前'); // case_number_id NULL 的兜底标
  const events: TimelineEventV2[] = [];

  const orNums = (col: string): string =>
    ids.length > 0 ? ` OR ${col} IN (${ids.map(() => '?').join(',')})` : '';

  // 1) 文书
  const docRows = db
    .prepare(
      `SELECT id, document_name, doc_title, download_time, case_number_id, case_number
         FROM court_documents
        WHERE case_id = ?${orNums('case_number_id')}${serials.length ? ` OR case_number IN (${serials.map(() => '?').join(',')})` : ''}`,
    )
    .all(caseId, ...ids, ...serials) as Array<{
    id: number;
    document_name: string | null;
    doc_title: string | null;
    download_time: string | null;
    case_number_id: number | null;
    case_number: string | null;
  }>;
  // P2-3 回填件：本案 serial→号行 id 映射（也供 P2-2 正文命中的短信取归属）。
  // **只查本案行，不跨案全局反查**（评审校准 2026-09-17：串可被 reassign 迁走，
  // 全局反查会把本案文书的 id 回填成**他案号行**）；本案无此行 → 维持 null 标「诉前」。
  const serialOwnId = new Map<string, number>();
  for (const n of nums) serialOwnId.set(n.case_number, n.id);
  const labelForCnid = (cnid: number | null): string => {
    if (cnid == null) return '诉前';
    return labelOf.get(cnid) ?? '诉前';
  };
  const resolveDocCnid = (d: { case_number_id: number | null; case_number: string | null }): number | null => {
    if (d.case_number_id != null) return d.case_number_id;
    const s = String(d.case_number ?? '').trim();
    if (!s) return null;
    return serialOwnId.get(s) ?? null; // 本案行命中才补；否则维持 null（「诉前」）
  };

  const courtByNumberId = new Map<number, string | null>();
  for (const d of docRows) {
    const cnid = resolveDocCnid(d);
    let courtName: string | null = null;
    if (cnid != null) {
      if (!courtByNumberId.has(cnid)) {
        const c = db
          .prepare('SELECT ct.name FROM case_number cn JOIN court ct ON ct.id = cn.court_id WHERE cn.id = ?')
          .get(cnid) as { name: string | null } | undefined;
        courtByNumberId.set(cnid, c?.name ?? null);
      }
      courtName = courtByNumberId.get(cnid) ?? null;
    }
    events.push({
      at: '',
      epoch_ms: toEpochMs(d.download_time),
      kind: 'document',
      case_number_id: cnid,
      case_number_label: labelForCnid(cnid),
      court_name: courtName,
      text: `文书：${d.doc_title || d.document_name || '未命名文书'}`,
      ref_kind: 'court_document',
      ref_id: d.id,
    });
  }

  // 2) 开庭
  const hearingRows = db
    .prepare(
      `SELECT id, court_name, hearing_time, hearing_location, case_number_id FROM court_hearings
        WHERE 1 = 0${orNums('case_number_id')}${serials.length ? ' OR (case_number_id IS NULL AND case_number IN (' + serials.map(() => '?').join(',') + '))' : ''}`,
    )
    .all(...ids, ...serials) as Array<{
    id: number;
    court_name: string;
    hearing_time: string | null;
    hearing_location: string | null;
    case_number_id: number | null;
  }>;
  for (const h of hearingRows) {
    events.push({
      at: '',
      epoch_ms: toEpochMs(h.hearing_time),
      kind: 'hearing',
      case_number_id: h.case_number_id,
      case_number_label: h.case_number_id != null ? labelOf.get(h.case_number_id) ?? '诉前' : '诉前',
      court_name: h.court_name,
      text: `开庭：${h.court_name}${h.hearing_location ? `（${h.hearing_location}）` : ''}`,
      ref_kind: 'court_hearing',
      ref_id: h.id,
    });
  }

  // 3) 短信：单径＝正文含本案任一规范案号
  // 2026-09-20 卡⑥ 裁决 A：linkedSms 径（旧 P2-2「被本案文书 sms_id 引用即上轴」）整径移除。
  // 原因=用户复测：12368 重发/多链接通知短信正文无案号，但其内文书行归属本案，
  // 整条无关短信被拖上本案时间线。文书事件本身仍上轴，「来自哪条短信」可追溯
  // 不再是上轴要求。归属口径：正文命中本案某规范串 → 该案号行 id；
  // 「诉前」兜底标（labelForCnid）文书/开庭路径仍用，保留。
  if (serials.length > 0) {
    const smsRows: Array<{ id: number; time: string | null; content: string | null; cnid: number | null }> = [];
    const seen = new Set<number>();
    for (const s of serials) {
      const hits = db
        .prepare('SELECT id, time, content FROM sms WHERE content LIKE ?')
        .all(`%${s}%`) as Array<{ id: number; time: string | null; content: string | null }>;
      for (const r of hits) {
        // seen：同一短信正文含本案多个案号（如一审+二审两串）时只上轴 1 行
        if (!seen.has(r.id)) {
          seen.add(r.id);
          smsRows.push({ ...r, cnid: serialOwnId.get(s) ?? null });
        }
      }
    }
    for (const s of smsRows) {
      events.push({
        at: '',
        epoch_ms: toEpochMs(s.time),
        kind: 'sms',
        case_number_id: s.cnid,
        case_number_label: labelForCnid(s.cnid),
        court_name: null,
        text: (s.content ?? '').slice(0, 80),
        ref_kind: 'sms',
        ref_id: s.id,
      });
    }
  }

  // 4) 法院电话（D14-4）：聚合**自动提取行**（source_doc_id IS NOT NULL）与
  //    **人工已核实行**（verified = 1）。
  //    D15 修复：旧谓词只认 source_doc_id，手动添加的电话（source_doc_id NULL）
  //    即使标了「已核实」也上不了轴 ⇒ 时间轴「法院电话」标签空。已核实 = 用户
  //    确认过的事实，与自动提取同样是「本案法院可联系的号码」，应当上轴；
  //    未核实的纯手动行仍不上轴（未被确认的号码不当成发现事实）。
  //    归属口径＝本案**当前法院**（case_court is_current=1，与 getCaseComms 法院窗
  //    同一谓词；idx_case_court_current 部分唯一 ⇒ 至多一行），故当前法院的全部
  //    court_numbers 行都在窗内，靠下方谓词收敛。
  //    时间口径：来源文书下载时间优先，其次号码创建时间（有文书但无下载时间时
  //    落到 created_at，与文书事件自身的 null 垫尾口径不同=本事件有兜底时间；
  //    手动行无来源文书 ⇒ 走 created_at）。
  //    court_name 与号码同取 court 主数据名（JOIN 同一 court_id，零额外查询）。
  //    case_number_id=null ⇒ 标「诉前」：法院电话是**法院级**事实，不属任何单个案号行。
  const phoneRows = db
    .prepare(
      `SELECT cn.id, cn.normalized_number, cn.department, cn.created_at, cn.source_doc_id,
              cd.download_time, ct.name AS court_name
         FROM court_numbers cn
         JOIN case_court cc ON cc.court_id = cn.court_id
         JOIN court ct ON ct.id = cn.court_id
         LEFT JOIN court_documents cd ON cd.id = cn.source_doc_id
        WHERE cc.case_id = ? AND cc.is_current = 1
          AND (cn.source_doc_id IS NOT NULL OR cn.verified = 1)
        ORDER BY cn.id`,
    )
    .all(caseId) as Array<{
    id: number;
    normalized_number: string;
    department: string | null;
    created_at: string;
    source_doc_id: number | null;
    download_time: string | null;
    court_name: string | null;
  }>;
  for (const p of phoneRows) {
    const deptText = p.department ? `（${p.department}）` : '';
    events.push({
      at: '',
      epoch_ms: toEpochMs(p.download_time || p.created_at),
      kind: 'court_phone',
      case_number_id: null,
      case_number_label: '诉前',
      court_name: p.court_name,
      text: `发现法院电话：${p.normalized_number}${deptText}`,
      ref_kind: 'court_phone',
      ref_id: p.id,
    });
  }

  // 5) 录音（N1，2026-10-28 用户裁决：设计文档 M2:171「通话/录音/彩信不上轴」在此变更）
  //
  // 谓词 = `case_id = 本案` **不加 status / keep_decision 过滤**：与 getCaseComms 的
  // ⑩c 派生集（注释「录音归案⇒通话传导」处）同口径「丢弃、失败仍传导」——录音一旦
  // 归案就是本案发生过的事实，「要不要采用这段录音」是前端按携带字段灰显的事，
  // 不是隐藏事件的理由。
  //
  // ⚠ epoch_ms **直接取 call_start_ms 数值**，禁止过 toEpochMs：该列是 13 位
  // epoch 毫秒（INTEGER），过 toEpochMs 会走 Date.parse 的未知语义
  // （new Date(1772000000000) 之外还有"是字符串还是数字"的形态分支），纯属自作聪明。
  // 函数末尾的回填循环对非 null 值统一写 `at`，本分支无需自己拼展示串。
  //
  // ⚠ text 只给最小事实串（号码裸串，写路径零归一），**方向/时长不在后端拼词**：
  // 方向词表单一出处是渲染层 caseDisplay.ts（commDirectionLabel 认 in/out），
  // 后端另拼一份必然与前端分叉（CLAUDE.md 第 4 节）。
  // case_number_id=null + 标「诉前」与 court_phone 同构：录音是**案件级**事实，
  // 不归属任何单个案号行（"诉前筛选会筛出案件级事件"的既有语义偏差本卡不扩面）。
  const recRows = db
    .prepare(
      `SELECT id, call_start_ms, direction, number, bill_duration_sec, status, keep_decision
         FROM call_recordings WHERE case_id = ? ORDER BY call_start_ms DESC`,
    )
    .all(caseId) as Array<{
    id: number;
    call_start_ms: number;
    direction: string | null;
    number: string | null;
    bill_duration_sec: number | null;
    status: string;
    keep_decision: number | null;
  }>;
  for (const r of recRows) {
    events.push({
      at: '',
      epoch_ms: r.call_start_ms,
      kind: 'recording',
      case_number_id: null,
      case_number_label: '诉前',
      court_name: null,
      text: `通话录音 ${r.number ?? ''}`.trimEnd(),
      ref_kind: 'recording',
      ref_id: r.id,
      direction: r.direction,
      bill_duration_sec: r.bill_duration_sec,
      recording_status: r.status,
      keep_decision: r.keep_decision,
    });
  }

  // 6) 建案事件（N1，2026-10-28 用户裁决：所有来源已知的建案都显示）
  //
  // 为什么排除 'unknown'：T18 migrateCasesToDomain 的 30 行存量案 created_at 被写成
  // 同一个迁移时刻（2026-09-10T12:16:02.8xx），**不是真实建案时刻**（生产 case 14
  // 的文书早到 2026-06-23）。给它们造一个"建案"事件就是编造时间线事实——宁缺勿谎。
  // created_source 为 null（迁移未跑/半迁移库）同样不出：无判别依据即当 unknown 处理。
  //
  // 时间口径 created_at 走 toEpochMs（ISO-Z，caseService.ts:50-70 单一出处），
  // 与 recording 的裸 epoch 数值不同源、不冲突。
  if (caseMeta === undefined) {
    // 兜底：调用方未传 ⇒ 自读一次。正常路径（listV2 / getCaseTimelineV2）都会传，
    // 这里只为「新增调用方忘了传」时不静默丢事件（多一次短查询，代价可忽略）。
    // created_source 按实际表结构取（半迁移库无该列 ⇒ 视作 unknown，不炸 SQL）。
    const hasSrc = caseHasColumn(db, 'created_source');
    const row = db
      .prepare(`SELECT created_at, title${hasSrc ? ', created_source' : ''} FROM cases WHERE id = ?`)
      .get(caseId) as
      | { created_at: string | null; title: string | null; created_source?: string | null }
      | undefined;
    caseMeta = {
      createdAt: row?.created_at ?? null,
      createdSource: row?.created_source ?? null,
      title: row?.title ?? null,
    };
  }
  const createdSrc = caseMeta.createdSource;
  if (createdSrc === 'manual' || createdSrc === 'auto') {
    const kindText = createdSrc === 'manual' ? '手动建档' : '自动归案';
    const title = caseMeta.title;
    events.push({
      at: '',
      epoch_ms: toEpochMs(caseMeta.createdAt),
      kind: 'case_created',
      case_number_id: null,
      case_number_label: '诉前',
      court_name: null,
      text: `建案（${kindText}）${title ? `：${title}` : ''}`,
      ref_kind: 'case',
      ref_id: caseId,
    });
  }

  events.sort((a, b) => {
    // 从近到远（2026-09-20 用户指令）；无时间事件仍垫尾（null 分支与
    // 同 epoch tie-break 均不动=未知时间不霸占头部、确定性保序）。
    if (a.epoch_ms == null && b.epoch_ms == null) return a.ref_id - b.ref_id;
    if (a.epoch_ms == null) return 1;
    if (b.epoch_ms == null) return -1;
    return b.epoch_ms - a.epoch_ms;
  });
  for (const e of events) if (e.epoch_ms != null) e.at = fromEpochMsCst(e.epoch_ms);
  return events;
}

export function getCaseTimelineV2(
  input: { caseId: number; objectType?: string; caseNumberId?: number },
  dbPath?: string,
): TimelineEventV2[] | DomainError {
  const db = openDb(dbPath);
  try {
    const caseId = Number(input?.caseId);
    if (!caseExists(db, caseId)) return err('案件不存在');
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    // N1：案号集与案件元信息一次读出传参（避免 collectCaseEvents 内二次查询）。
    const row = readCaseRow(db, caseId);
    let events = collectCaseEvents(db, caseId, undefined, {
      createdAt: row?.created_at ?? null,
      createdSource: row?.created_source ?? null,
      title: row?.title ?? null,
    });
    if (input?.objectType) {
      const kind = input.objectType as TimelineEventV2['kind'];
      // 'call' 仍非法（通话上轴属 M3 §7，本卡只收 recording）；未知值一律报错。
      if (
        kind !== 'document' &&
        kind !== 'hearing' &&
        kind !== 'sms' &&
        kind !== 'court_phone' &&
        kind !== 'recording' &&
        kind !== 'case_created'
      ) {
        return err('objectType 非法');
      }
      events = events.filter((e) => e.kind === kind);
    }
    if (input?.caseNumberId != null) {
      const cnid = Number(input.caseNumberId);
      events = events.filter((e) => e.case_number_id === cnid);
    }
    return events;
  } finally {
    db.close();
  }
}

/* ==================== 读投影：通信（号码集只读，§4/§7） ==================== */

/**
 * 号码集＝本案当事人全部曾绑号码（valid_to 不限期，简单匹配）。
 * 「按发生时间匹配当时绑定」= ②/M3 规则层口径（任务书 §4 注释留痕，此处按
 * 现行绑过即命中，party_name 取任一命中当事人）。
 * P1-2：绑号集与归属姓名先经 resolvePartyTerminal 落到终态主体（留行号码并入）。
 * P2-1（任务书 §4 CaseCommsResult 注释口径）：
 *  - 四表号码预筛（禁全表扫描窗）：`number IN (numberRawVariants(绑号集) 展平去重)`。
 *    三形态必要的理由：number 列的写路径（deviceMonitor.js:1183 等
 *    `number: logData.number || '未知'`，从 content provider/通知栏解析直取；
 *    database.js addCalls/addSms/addMms 原样透传）**零归一**——库内是裸串，
 *    可带 +86/0086 前缀，甚至字面量「未知」，SQL 窗必须把三种历史形态都罩住；
 *  - recordings 只出绑号行（IN 窗后 JS 归一判定，未绑号不出）；calls = 绑号行 ∪
 *    ⑩c 派生行（本案归案录音 call_id 命中的通话，读时派生 union、通话侧零写；
 *    派生独有行归属取案件当事人、标 via_recording=true，双窗同命中不标）；
 *  - ⑩c-1（设计 §5.3 态 2）**第三窗＝法院窗**（读时派生零写）：本案当前法院
 *    （case_court is_current=1，单一出处见实现内注释）的 court_numbers 归一集三形态
 *    变体并入号码预筛窗，**calls/sms/mms 三表共用**（recordings 仍绑号专用）；
 *    法院窗**独占**命中行（不在绑号窗；calls 还须不在 ⑩c 派生集）加法院身份标记
 *    `via_court/courtId/courtName`（形态单一出处 CaseCommCourtMark），双窗同命中不标
 *    （绑号窗优先，⑩c 先例逐字同构）；无 current 法院行 ⇒ 法院窗空＝本卡前行为；
 *  - sms/mms 另 `OR content LIKE '%本案任一规范案号%'`：绑号行与正文行取**并集**
 *    （屏 3 通信 tab「行显当事人标记」要求绑号个人短信必出；服务号走 content 径，
 *    party_name=null 显示「未绑定」）；绑号集为空退化为纯 LIKE，两者皆空不发查询；
 *  - 命中行的归属判定仍走 JS normalizePhoneNumber（T12 规则：判定口径唯一在
 *    partyContact，SQL 只是匹配窗；+86/0086 形态归一后与主形态互盖，三窗合一判）。
 *    每类各取 limit 条，time DESC。
 */
export function getCaseComms(
  input: { caseId: number; limit?: number },
  dbPath?: string,
): CaseCommsResult | DomainError {
  const db = openDb(dbPath);
  try {
    const caseId = Number(input?.caseId);
    if (!caseExists(db, caseId)) return err('案件不存在');
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    const limit = input?.limit ?? 200;

    // P1-2（comms 侧）：membership 先重定向到终态主体，**再按终态 id 取名下号码**——
    // 跨案合并时留行 membership 的原绑号已迁到终态名下，按原 id 取会整体漏号（评审卡文：
    // 终态是留行号码的超集）。同串多 membership 首见为准（side 随首见 membership）。
    const memRows = db
      .prepare('SELECT m.party_id AS party_id, m.side AS side FROM party_membership m WHERE m.case_id = ?')
      .all(caseId) as Array<{ party_id: number; side: string | null }>;
    const terminalOf = resolveTerminalMap(db, memRows.map((r) => r.party_id));
    const termIds = [...new Set(terminalOf.values())];
    const boundNames = loadPartyNames(db, termIds);
    const boundContactRows = termIds.length
      ? (db
          .prepare(
            `SELECT pc.party_id AS terminal_id, c.normalized_number AS number
               FROM party_contacts pc JOIN contact c ON c.id = pc.contact_id
              WHERE pc.party_id IN (${termIds.map(() => '?').join(',')})
              ORDER BY pc.id ASC`,
          )
          .all(...termIds) as Array<{ terminal_id: number; number: string }>)
      : [];
    const contactsByTerminal = new Map<number, string[]>();
    for (const r of boundContactRows) {
      const arr = contactsByTerminal.get(r.terminal_id) ?? [];
      arr.push(r.number);
      contactsByTerminal.set(r.terminal_id, arr);
    }
    const bound = new Map<string, { name: string; side: string | null }>();
    for (const m of memRows) {
      const t = terminalOf.get(m.party_id) ?? m.party_id;
      const name = boundNames.get(t);
      if (!name) continue;
      for (const num of contactsByTerminal.get(t) ?? []) {
        if (!bound.has(num)) bound.set(num, { name, side: m.side });
      }
    }
    const serials = (
      db.prepare('SELECT case_number FROM case_number WHERE case_id = ?').all(caseId) as Array<{
        case_number: string;
      }>
    ).map((r) => r.case_number);
    // §4：四表号码列是写路径直存的裸串（零归一，见函数头注释），SQL 窗用三形态展平去重。
    const numWindow = [...new Set([...bound.keys()].flatMap((n) => numberRawVariants(n)))];

    // ⑩c-1（设计 §5.3 态 2 号码级法院归属落地后的传导）：**第三窗＝法院窗**，
    // 读时派生、零写 calls/sms/mms。案件法院归属单一出处（James 终裁，注释钉死）
    // = `case_court WHERE case_id=? AND is_current=1` 的 court_id（与 caseCourtTransfer
    // 的 current 判定同一谓词；idx_case_court_current 部分唯一 ⇒ 至多一行）。
    // 案件无 current 法院行 ⇒ 法院窗空（本块全部退化，行为=⑩c 收口态逐字）。
    // 法院号集 = 该法院 court_numbers 归一绑定的 numberRawVariants 三形态展平去重
    // （与绑号窗 numWindow 构造处同形技术，**三表共用**——calls/sms/mms 合一个预筛窗；
    // recordings 窗仍绑号专用零变更）。
    const courtOwn = db
      .prepare(
        `SELECT ct.id AS court_id, ct.name AS court_name
           FROM case_court cc JOIN court ct ON ct.id = cc.court_id
          WHERE cc.case_id = ? AND cc.is_current = 1
          LIMIT 1`,
      )
      .get(caseId) as { court_id: number; court_name: string } | undefined;
    const courtByNorm = new Map<string, { courtId: number; courtName: string }>();
    if (courtOwn) {
      const courtNumRows = db
        .prepare('SELECT normalized_number FROM court_numbers WHERE court_id = ?')
        .all(courtOwn.court_id) as Array<{ normalized_number: string }>;
      for (const r of courtNumRows) {
        courtByNorm.set(r.normalized_number, { courtId: courtOwn.court_id, courtName: courtOwn.court_name });
      }
    }
    const courtWindow = [...new Set([...courtByNorm.keys()].flatMap((n) => numberRawVariants(n)))];
    // 三表共用的预筛窗＝绑号窗 ∪ 法院窗（去重）；recordings 仍用绑号窗 numWindow。
    const commsWindow = [...new Set([...numWindow, ...courtWindow])];
    const inPh = commsWindow.map(() => '?').join(',');
    const boundPh = numWindow.map(() => '?').join(',');

    const pickParty = (raw: string | null | undefined) => {
      const n = normalizePhoneNumber(raw);
      const hit = bound.get(n);
      return hit ? { party_name: hit.name, party_side: hit.side } : { party_name: null, party_side: null };
    };
    const contentHit = (content: string | null | undefined) => {
      if (!content || serials.length === 0) return false;
      const text = String(content);
      return serials.some((s) => text.includes(s));
    };

    // ⑩c：录音归案⇒通话传导，读时派生 union（通话侧零写；裁决：不加 keep_decision/status
    // 条件——丢弃、失败录音仍传导；撤销归案走显式「移出案件」、删录音行，天然收敛。
    // call_id IS NULL（匹配 miss）不传导，回收口=UI「重跑匹配/手动补号」）。
    // 多采集行对同一通话（同 call_id）经 Set 收成一份；分属不同案时各案 comms 各自 union。
    const recCallIds = new Set(
      (
        db
          .prepare(
            'SELECT call_id FROM call_recordings WHERE case_id = ? AND call_id IS NOT NULL',
          )
          .all(caseId) as Array<{ call_id: number }>
      ).map((r) => r.call_id),
    );
    // ⑩c 规格 3：派生集独有行的归属 = 归案案件当事人（谓词已是 case_id 等值，
    // **勿再套 pickParty**——录音侧 number 可为「未知」/裸串零归一，号码归属不成立；
    // 取本案任一位当事人，与函数头注释绑号窗「party_name 取任一命中当事人」同口径）。
    const caseParty: { party_name: string | null; party_side: string | null } = (() => {
      for (const m of memRows) {
        const t = terminalOf.get(m.party_id) ?? m.party_id;
        const name = boundNames.get(t);
        if (name) return { party_name: name, party_side: m.side };
      }
      return { party_name: null, party_side: null };
    })();

    const calls: Record<string, unknown>[] = [];
    if (commsWindow.length || recCallIds.size) {
      // 单查询 OR 双窗（号码窗＝绑号∪法院合一预筛窗 + ⑩c 派生 id 窗）：合并与去重
      //（按 calls.id）由 SQL 天然完成，time DESC 与 limit 截断对合并后集合统一生效
      //（沿用「每类各取 limit 条」口径）。
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (commsWindow.length) {
        clauses.push(`number IN (${inPh})`);
        params.push(...commsWindow);
      }
      if (recCallIds.size) {
        clauses.push(`id IN (${[...recCallIds].map(() => '?').join(',')})`);
        params.push(...recCallIds);
      }
      const rows = db
        .prepare(
          `SELECT id, time, direction, number, duration, recording_file FROM calls
            WHERE ${clauses.join(' OR ')} ORDER BY time DESC LIMIT ?`,
        )
        .all(...params, limit) as Array<Record<string, unknown>>;
      for (const r of rows) {
        const p = pickParty(r.number as string | null);
        const courtHit = courtByNorm.get(normalizePhoneNumber(r.number as string | null));
        if (p.party_name) {
          // 绑号窗命中即走号码径归属；同时在派生集也**不标** via_recording
          //（号码归属已覆盖该行的案件来源，标记无增量信息——⑩c 规格 2）；
          // 同时在法院窗也不标 via_court（绑号窗优先，⑩c 先例逐字同构，双窗同命中不标）。
          calls.push({ ...r, ...p, via_recording: false });
        } else if (recCallIds.has(r.id as number)) {
          // 仅经派生集进来（number 未绑/「未知」/IN 窗判不出）→ 案件当事人 + 标记；
          // 派生行即便号码也在法院窗，归属信息 via_recording 优先（分支序钉死）。
          calls.push({ ...r, ...caseParty, via_recording: true });
        } else if (courtHit) {
          // ⑩c-1 法院窗独占命中（不在绑号窗、不在派生集）→ 法院身份标记（CaseCommCourtMark
          // 形态单一出处）；party_name 保持未绑定态（号码归属当事人不成立）。
          calls.push({
            ...r,
            party_name: null,
            party_side: null,
            via_court: true,
            courtId: courtHit.courtId,
            courtName: courtHit.courtName,
          });
        }
        // 三窗皆判不出（理论不可达：OR 窗只含这三集）→ 不出行，沿用旧 continue 兜底语义。
      }
    }

    // sms/mms：绑号行 ∪ 正文含本案串行（§4 并集口径）；归属按 JS 判定填。
    const withContent = (table: 'sms' | 'mms') => {
      const out: Record<string, unknown>[] = [];
      const cols =
        table === 'sms'
          ? 'id, time, direction, number, content'
          : 'id, time, direction, number, subject, content, attachment_count';
      if (commsWindow.length === 0 && serials.length === 0) return out;
      const clauses: string[] = [];
      const params: unknown[] = [];
      if (commsWindow.length) {
        clauses.push(`number IN (${inPh})`);
        params.push(...commsWindow);
      }
      for (const s of serials) {
        clauses.push('content LIKE ?');
        params.push(`%${s}%`);
      }
      const rows = db
        .prepare(`SELECT ${cols} FROM ${table} WHERE ${clauses.join(' OR ')} ORDER BY time DESC LIMIT ?`)
        .all(...params, limit) as Array<Record<string, unknown>>;
      for (const r of rows) {
        const p = pickParty(r.number as string | null);
        const courtHit = courtByNorm.get(normalizePhoneNumber(r.number as string | null));
        if (p.party_name) {
          out.push({ ...r, ...p }); // 绑号径（或绑号+正文/法院多窗命中）→ 当事人优先，不标 via_court
        } else if (courtHit) {
          // ⑩c-1 法院窗命中且非绑号行 → 法院身份标记（正文串同时命中时法院标记优先——
          // 携带比「未绑定」更多的身份信息，party_name 两态同为 null，无归属损失）。
          out.push({
            ...r,
            party_name: null,
            party_side: null,
            via_court: true,
            courtId: courtHit.courtId,
            courtName: courtHit.courtName,
          });
        } else if (contentHit(r.content as string | null)) {
          out.push({ ...r, party_name: null, party_side: null }); // 正文径未绑 → 「未绑定」
        }
        // IN 窗命中但归一判不出归属（既非绑号也非法院号）且正文无串：理论不可达
        //（IN 窗只含绑号∪法院两集变体），不出行。
      }
      return out;
    };

    const recordings: Record<string, unknown>[] = [];
    // ⑩c-1 零变更：recordings 窗仍绑号专用（法院窗三表共用不含录音表，任务书 §4；
    // pickParty 判不出的行照旧不出——即便号码也在法院窗，本块 IN 只含绑号变体）。
    // ⑩cB 传导裁决不变——WHERE/行集零变更，keep_decision 入投影仅供渲染侧可播谓词
    // （appmedia 协议门禁 = isPlayable 单一出处含 keep_decision!==0；SELECT 加列不改行集）。
    if (numWindow.length) {
      const rows = db
        .prepare(
          `SELECT id, device_serial, number, call_id, direction, call_start_ms, bill_duration_sec,
                  master_path, status, keep_decision, asr_status, asr_text
             FROM call_recordings WHERE number IN (${boundPh}) ORDER BY call_start_ms DESC LIMIT ?`,
        )
        .all(...numWindow, limit) as Array<Record<string, unknown>>;
      for (const r of rows) {
        const p = pickParty(r.number as string | null);
        if (!p.party_name) continue;
        recordings.push({ ...r, ...p });
      }
    }

    return { calls, sms: withContent('sms'), mms: withContent('mms'), recordings };
  } finally {
    db.close();
  }
}

/* ==================== 读投影：历次开庭 ==================== */

export function getCaseHearings(
  input: { caseId: number },
  dbPath?: string,
): Array<Record<string, unknown>> | DomainError {
  const db = openDb(dbPath);
  try {
    const caseId = Number(input?.caseId);
    if (!caseExists(db, caseId)) return err('案件不存在');
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    const nums = loadCaseNumberRows(db, caseId);
    const ids = nums.map((n) => n.id);
    const serials = nums.map((n) => n.case_number);
    if (ids.length === 0 && serials.length === 0) return [];
    const rows = db
      .prepare(
        `SELECT id, case_number_id, case_number, court_name, hearing_time, hearing_location, notes, source_type
           FROM court_hearings
          WHERE 1 = 0${ids.length ? ` OR case_number_id IN (${ids.map(() => '?').join(',')})` : ''}${
          serials.length ? ` OR (case_number_id IS NULL AND case_number IN (${serials.map(() => '?').join(',')}))` : ''
        }`,
      )
      .all(...ids, ...serials) as Array<Record<string, unknown> & { hearing_time: string | null }>;
    return rows
      .sort((a, b) => (toEpochMs(String(b.hearing_time ?? '')) ?? -1) - (toEpochMs(String(a.hearing_time ?? '')) ?? -1))
      .map((r) => ({ ...r }));
  } finally {
    db.close();
  }
}

/* ==================== M4 工作台待办（任务书《开发任务书-工作台待办中心-M4.md》§4） ==================== */

/**
 * 装配纪律（§3.3）：service 只做「SQL 取快照 → todoRules 纯函数 → 覆盖读写」。
 * D6：todo 物化表只承载派生行的 dismissed/deferred 覆盖 + 手动实体；
 * 派生九类每次 list 实时计算，无缓存、无双写（2026-10-08 起含 fee_payment_due）。
 */

/** 待办行（§4.2 TodoRow 形状；可空字段显式给 null 而非省略，②b 渲染口径更稳） */
export interface TodoRow {
  todoKey: string;
  kind: TodoKind;
  caseId: number | null;
  caseTitle: string | null;
  /** 该案主案号「民初2841」式短标（§3.9 展示口径复用 caseNumberLabelOf） */
  numberBrief: string | null;
  refKind: TodoRefKind;
  refId: number | null;
  title: string;
  detail: string | null;
  /** 东八区 `YYYY-MM-DD HH:mm:ss` */
  dueAt: string | null;
  source: 'derived' | 'manual';
  status: 'open' | 'done' | 'dismissed' | 'deferred';
  /** §4.2 排序键（created_at）；派生行无落库时间恒 null。卡文形状未列，实现按超集返回（见回报） */
  createdAt: string | null;
}

/** 建议候选案（candidates_json 落库与出参同一形状） */
export interface SuggestionCandidateRow {
  caseId: number;
  title: string | null;
  numberBrief: string;
}

/** 建议行（§4.2 SuggestionRow 形状，status='open' 的 link_suggestion 带展示字段） */
export interface SuggestionRow {
  id: number;
  subjectKind: string;
  subjectId: number;
  /** 源对象显示名（文书标题 / 案号串） */
  subjectTitle: string | null;
  suggestedCaseId: number | null;
  suggestedCaseTitle: string | null;
  suggestedCourtId: number | null;
  reasons: string[];
  candidates: SuggestionCandidateRow[];
  confidence: number | null;
  score: number | null;
  createdAt: string | null;
}

export interface WorkbenchTodoListResult {
  todos: TodoRow[];
  suggestions: SuggestionRow[];
}

const M4_DAY_MS = 24 * 60 * 60 * 1000;

function todoTablesReady(db: DB): boolean {
  try {
    const r = db
      .prepare(
        `SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table'
           AND name IN ('todo', 'link_suggestion')`,
      )
      .get() as { c: number };
    return r.c === 2;
  } catch {
    return false;
  }
}

function parseJsonArray<T>(raw: string | null | undefined): T[] {
  try {
    const v = JSON.parse(String(raw ?? '[]')) as unknown;
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

/** 快照 + 装配所需映射（一次取数，todos 与 suggestions 共用） */
interface WorkbenchSnapshot {
  input: TodoRulesInput;
  caseTitleById: Map<number, string | null>;
  /** 案件 → 主案号短标（无主案号缺项） */
  numberBriefByCase: Map<number, string>;
  /** case_number 域行 id → 串（建议 subjectTitle 用） */
  numberStrById: Map<number, string>;
  /** 窗口内文书 id → 显示名（建议 subjectTitle 用；窗外遗留建议回退 `文书#id`） */
  docTitleById: Map<number, string | null>;
}

/**
 * 采集派生计算快照（§4.3 九类口径的取数侧）。
 * 时间窗（§4.2 windowDays）只作用于「到达类」kind（文书/录音/新号通信），
 * 状态类（checklist/court_pending/hearing 未来窗）不随窗过期——§4.3 时机列口径。
 * download_time/sms.time 是 ISO-Z、hearing_time 是 naive 东八区——**混合格式串
 * 字典序不可靠**：SQL 只做两形态日期取小者的粗筛下界，精确判定唯一走
 * toEpochMs（caseService 单一出处，§3.8）。时间为空/不可解析的行按窗内处理
 * （不静默藏旧数据；见回报实现选择）。windowDays：undefined=7、0/null=不限
 * （②b「全部」档，卡文只钉默认 7，见回报偏差）。
 */
/**
 * fee_payment_due 兜底 due_at（快照装配唯一计算点）：优先 sms.time + 7d，
 * 其次 download_time + 7d；两者皆无或解析失败返回 null（规则层据此产无期行）。
 */
function computeFallbackDueAt(smsTime: string | null, downloadTime: string | null): string | null {
  const base = smsTime || downloadTime;
  if (!base) return null;
  const ms = toEpochMs(base);
  if (ms == null) return null;
  return fromEpochMsCst(ms + 7 * M4_DAY_MS);
}

function collectWorkbenchSnapshot(db: DB, windowDays: number | null | undefined, nowMs: number): WorkbenchSnapshot {
  const wd = windowDays === undefined ? 7 : Number(windowDays) || 0;
  const cutoffMs = wd > 0 ? nowMs - wd * M4_DAY_MS : null;
  const coarseLower =
    cutoffMs == null
      ? null
      : [fromEpochMsCst(cutoffMs).slice(0, 10), new Date(cutoffMs).toISOString().slice(0, 10)].sort()[0];
  const inWindow = (t: string | null | undefined): boolean => {
    if (cutoffMs == null) return true;
    const ms = toEpochMs(t);
    if (ms == null) return true;
    return ms >= cutoffMs;
  };

  // —— 案件 / 案号基础映射 ——
  const caseRows = db
    .prepare('SELECT id, title, case_number, status FROM cases')
    .all() as Array<{ id: number; title: string | null; case_number: string | null; status: string }>;
  const numberRows = db
    .prepare('SELECT id, case_id, case_number, is_primary FROM case_number ORDER BY id ASC')
    .all() as Array<{ id: number; case_id: number; case_number: string; is_primary: number }>;
  const caseTitleById = new Map<number, string | null>();
  for (const c of caseRows) caseTitleById.set(c.id, c.title ?? null);
  const caseIdByNumberId = new Map<number, number>();
  const numberStrById = new Map<number, string>();
  const numberRowByCanon = new Map<string, { id: number; caseId: number }>();
  const numberBriefByCase = new Map<number, string>();
  const primaryCaseSet = new Set<number>();
  for (const r of numberRows) {
    caseIdByNumberId.set(r.id, r.case_id);
    numberStrById.set(r.id, r.case_number);
    if (!numberRowByCanon.has(r.case_number)) {
      numberRowByCanon.set(r.case_number, { id: r.id, caseId: r.case_id });
    }
    if (r.is_primary === 1) {
      primaryCaseSet.add(r.case_id);
      numberBriefByCase.set(r.case_id, caseNumberLabelOf(parseCaseNumberParts(r.case_number), r.case_number));
    }
  }
  const caseIdByLegacyCanon = new Map<string, number>();
  for (const c of caseRows) {
    if (!c.case_number) continue;
    const k = normalizeCaseNumber(c.case_number);
    if (k && !caseIdByLegacyCanon.has(k)) caseIdByLegacyCanon.set(k, c.id);
  }

  // —— 文书（到达类，窗口；LEFT JOIN sms 取源短信时间供 fee 兜底 due_at）——
  // 修复轮 P1-3：fee_notice 豁免到达窗（SQL 粗筛与下方 JS 精判同步放行，两处口径一致）。
  // 理由：缴费期限待办自带 due_at（提取值或到达+7d 兜底），7 天到达窗会把到期待办在
  // 恰该看见时过滤掉；期限类文书的时间约束由 due_at 承担，不重复吃到达窗。
  // 2026-10-12（12368 dxqm 卡）：status='failed' 的下载失败占位行同口径豁免到达窗——
  // 「这个文件没拿到」恒可见直到用户忽略/延后，不因超窗静默消失。
  const docRowsRaw = db
    .prepare(
      `SELECT cd.id, cd.document_name, cd.doc_title, cd.case_number, cd.case_id, cd.case_number_id,
              cd.sms_id, cd.download_time, cd.doc_type, cd.fee_deadline, cd.fee_amount, cd.status,
              s.time AS sms_time
         FROM court_documents cd
         LEFT JOIN sms s ON s.id = cd.sms_id${coarseLower ? " WHERE cd.download_time IS NULL OR cd.download_time >= ? OR cd.doc_type = 'fee_notice' OR cd.status = 'failed'" : ''}`,
    )
    .all(...(coarseLower ? [coarseLower] : [])) as Array<{
    id: number;
    document_name: string | null;
    doc_title: string | null;
    case_number: string | null;
    case_id: number | null;
    case_number_id: number | null;
    sms_id: number | null;
    download_time: string | null;
    doc_type: string | null;
    fee_deadline: string | null;
    fee_amount: string | null;
    status: string | null;
    sms_time: string | null;
  }>;
  const docs: RuleDocRow[] = [];
  const docTitleById = new Map<number, string | null>();
  for (const r of docRowsRaw) {
    docTitleById.set(r.id, r.doc_title || r.document_name || null);
    // 修复轮 P1-3：fee_notice 豁免到达窗（与上方 SQL 粗筛同一口径，期限待办自带 due_at）
    // 2026-10-12：status='failed' 占位行同上豁免（下载失败事实恒可见）
    if (!inWindow(r.download_time) && r.doc_type !== 'fee_notice' && r.status !== 'failed') continue;
    docs.push({
      id: r.id,
      documentName: r.document_name,
      docTitle: r.doc_title,
      caseNumber: r.case_number,
      caseId: r.case_id,
      caseNumberId: r.case_number_id,
      // 卡⑧裁决 C：短信源旗标（sms_id 非空）→「未识别案号」待办豁免
      sourceSms: r.sms_id != null,
      isSubpoena: isSubpoenaFile(r.document_name),
      docType: r.doc_type ?? null,
      status: r.status ?? null,
      // '' 收敛哨兵（扫描过未提取到，出处 documentService.runFeeExtraction）→ 读侧归一 null
      feeDeadline: r.fee_deadline || null,
      feeAmount: r.fee_amount || null,
      fallbackDueAt: computeFallbackDueAt(r.sms_time, r.download_time),
    });
  }

  // —— 开庭（全量小表；归属解析：域行 id → 规范串域行 → 旧缓存串）——
  const hearingRows = db
    .prepare('SELECT id, hearing_time, case_number, case_number_id FROM court_hearings')
    .all() as Array<{
    id: number;
    hearing_time: string | null;
    case_number: string | null;
    case_number_id: number | null;
  }>;
  const hearings: RuleHearingRow[] = [];
  for (const h of hearingRows) {
    let numberId = h.case_number_id ?? null;
    let caseId = numberId != null ? caseIdByNumberId.get(numberId) ?? null : null;
    const canon = normalizeCaseNumber(h.case_number);
    if (numberId == null && canon) {
      const hit = numberRowByCanon.get(canon);
      if (hit) {
        numberId = hit.id;
        caseId = hit.caseId;
      }
    }
    if (caseId == null && canon) caseId = caseIdByLegacyCanon.get(canon) ?? null;
    hearings.push({ id: h.id, hearingTime: h.hearing_time, caseId, caseNumberId: numberId });
  }

  // —— 录音（到达类，call_start_ms 数值窗，精确）——
  const recRows = db
    .prepare(
      `SELECT id, keep_decision, status, asr_status, number, contact_name FROM call_recordings
        WHERE ((keep_decision IS NULL AND status IN ('finalized', 'ready')) OR asr_status = 'failed')
          ${cutoffMs != null ? 'AND call_start_ms >= ?' : ''}`,
    )
    .all(...(cutoffMs != null ? [cutoffMs] : [])) as Array<{
    id: number;
    keep_decision: number | null;
    status: string | null;
    asr_status: string | null;
    number: string | null;
    contact_name: string | null;
  }>;
  const recordings: RuleRecordingRow[] = recRows.map((r) => ({
    id: r.id,
    keepDecision: r.keep_decision,
    status: r.status,
    asrStatus: r.asr_status,
    number: r.number,
    contactName: r.contact_name,
  }));

  // —— 在办案件 + 清单齐备度（口径与 listV2 §3.9 同一：主案号下 distinct archive_item）——
  const doneByCase = new Map<number, Set<string>>();
  const doneRows = db
    .prepare(
      `SELECT cn.case_id AS case_id, d.archive_item AS archive_item
         FROM case_number cn JOIN court_documents d ON d.case_number_id = cn.id
        WHERE cn.is_primary = 1 AND d.archive_item IS NOT NULL`,
    )
    .all() as Array<{ case_id: number; archive_item: string }>;
  for (const r of doneRows) {
    let set = doneByCase.get(r.case_id);
    if (!set) {
      set = new Set<string>();
      doneByCase.set(r.case_id, set);
    }
    set.add(r.archive_item);
  }
  const activeCases: RuleCaseRow[] = [];
  for (const c of caseRows) {
    if (c.status !== 'active') continue;
    activeCases.push({
      id: c.id,
      title: c.title ?? null,
      doneItems: [...(doneByCase.get(c.id) ?? [])],
      hasPrimaryNumber: primaryCaseSet.has(c.id),
    });
  }

  // —— 代字法院待确认（numberAdd 未处理；状态类不随窗过期）——
  const cpRows = db
    .prepare('SELECT id, case_id, case_number FROM case_number WHERE court_id IS NULL ORDER BY id ASC')
    .all() as Array<{ id: number; case_id: number; case_number: string }>;
  const courtPendingNumbers: RuleCaseNumberRow[] = cpRows.map((r) => ({
    id: r.id,
    caseId: r.case_id,
    caseNumber: r.case_number,
  }));

  // —— 通信计数（到达类，窗口；SQL 粗下界 + JS toEpochMs 精判，按裸串分组，
  //    归一与 service/绑定判定全在 todoRules——判定口径唯一在 partyContact）——
  const commsAgg = new Map<string, { calls: number; sms: number; mms: number }>();
  for (const table of ['calls', 'sms', 'mms'] as const) {
    const rows = db
      .prepare(
        `SELECT number AS raw_number, time FROM ${table}${coarseLower ? ' WHERE time IS NULL OR time >= ?' : ''}`,
      )
      .all(...(coarseLower ? [coarseLower] : [])) as Array<{ raw_number: string | null; time: string | null }>;
    for (const r of rows) {
      if (!inWindow(r.time)) continue;
      const raw = r.raw_number == null ? '' : String(r.raw_number);
      let agg = commsAgg.get(raw);
      if (!agg) {
        agg = { calls: 0, sms: 0, mms: 0 };
        commsAgg.set(raw, agg);
      }
      agg[table] += 1;
    }
  }
  const comms: RuleCommRow[] = [];
  for (const [rawNumber, a] of commsAgg) {
    comms.push({ rawNumber, calls: a.calls, sms: a.sms, mms: a.mms });
  }

  // —— 规范案号串 → 案件（候选来源；域行为事实源，旧缓存串只补未迁移行）——
  const numberCases: NumberCaseRow[] = [];
  const seenCanon = new Set<string>();
  for (const r of numberRows) {
    if (seenCanon.has(r.case_number)) continue;
    seenCanon.add(r.case_number);
    numberCases.push({
      caseNumber: r.case_number,
      caseId: r.case_id,
      caseTitle: caseTitleById.get(r.case_id) ?? null,
      numberBrief: caseNumberLabelOf(parseCaseNumberParts(r.case_number), r.case_number),
      numberId: r.id,
    });
  }
  for (const c of caseRows) {
    if (!c.case_number) continue;
    const canon = normalizeCaseNumber(c.case_number);
    if (!canon || seenCanon.has(canon)) continue;
    seenCanon.add(canon);
    numberCases.push({
      caseNumber: canon,
      caseId: c.id,
      caseTitle: c.title ?? null,
      numberBrief: caseNumberLabelOf(parseCaseNumberParts(canon), canon),
      numberId: null,
    });
  }

  const courts = db.prepare('SELECT id, standard_code FROM court').all() as Array<{
    id: number;
    standard_code: string | null;
  }>;
  const serviceNumbers = (
    db.prepare('SELECT normalized_number FROM contact WHERE is_service = 1').all() as Array<{
      normalized_number: string;
    }>
  ).map((r) => r.normalized_number);
  // ⑩c-1 代办抑制（设计 §5.3 态 2「绑定后代办自动消失」）：new_number_claim 的
  // 「非已绑号」输入集**并入法院绑定**——号码级法院归属与当事人绑定同为已认领态。
  // todoRules 谓词零变更（boundNumbers 只加料不分支，输入集扩展=调用方职责）；
  // 解绑后集合回落 → 代办下次 todo:list 重现（派生不落库，现机制）。
  const boundNumbers = [
    ...(
      db
        .prepare(
          `SELECT c.normalized_number AS n FROM party_contacts pc JOIN contact c ON c.id = pc.contact_id
            WHERE pc.valid_to IS NULL`,
        )
        .all() as Array<{ n: string }>
    ).map((r) => r.n),
    ...(
      db.prepare('SELECT normalized_number AS n FROM court_numbers').all() as Array<{ n: string }>
    ).map((r) => r.n),
  ];

  const input: TodoRulesInput = {
    docs,
    recordings,
    hearings,
    activeCases,
    courtPendingNumbers,
    comms,
    numberCases,
    courts,
    serviceNumbers,
    boundNumbers,
  };
  return { input, caseTitleById, numberBriefByCase, numberStrById, docTitleById };
}

/**
 * A 层两族建议幂等落库（§4.4）：抑制窗口 = status IN ('open','dismissed')，三态契约：
 * - `open`＝进行中，阻止重产；
 * - `dismissed`＝用户已忽略，**永不重产**（与派生待办忽略的 D6 语义对齐：用户决策＝持久抑制）。
 *   2026-09-22 用户报修：旧窗口只挡 open，忽略后 store 自拉 todo:list 即「下一轮」，
 *   同 subject 立即重产新行＝忽略按钮对规则建议是空操作；
 * - `accepted`＝**仍允许重新命中再产**（采纳会消解源条件：文书归案后 case_id 非空、
 *   案号补法院后 court_id 非空，规则自然不再命中；仅当源条件日后真重现时才再产新一轮）。
 * engine='rule'、零网络。存量库无需迁移：旧窗口遗留的同 subject dismissed+open 并存行
 * 下 open 照常显示、dismissed 成惰性历史。
 */
function persistRuleSuggestions(db: DB, input: TodoRulesInput, nowMs: number): void {
  const suppressed = (
    db
      .prepare("SELECT subject_kind, subject_id FROM link_suggestion WHERE status IN ('open', 'dismissed')")
      .all() as Array<{ subject_kind: string; subject_id: number }>
  ).map((r) => ({ subjectKind: r.subject_kind, subjectId: r.subject_id }));
  const drafts = computeSuggestions(input, suppressed);
  if (drafts.length === 0) return;
  const ins = db.prepare(
    `INSERT INTO link_suggestion
       (subject_kind, subject_id, suggested_case_id, suggested_case_number_id,
        suggested_court_id, engine, confidence, score, reasons_json, candidates_json, status, created_at)
     VALUES (?, ?, ?, ?, ?, 'rule', ?, ?, ?, ?, 'open', ?)`,
  );
  const created = fromEpochMsCst(nowMs);
  const run = db.transaction(() => {
    for (const d of drafts) {
      ins.run(
        d.subjectKind,
        d.subjectId,
        d.suggestedCaseId,
        d.suggestedCaseNumberId,
        d.suggestedCourtId,
        d.confidence,
        d.score,
        JSON.stringify(d.reasons),
        JSON.stringify(d.candidates),
        created,
      );
    }
  });
  run();
}

/** open 建议 → SuggestionRow（带展示字段；reasons/candidates 解 JSON，坏 JSON 按空集容错） */
function readOpenSuggestions(db: DB, snap: WorkbenchSnapshot): SuggestionRow[] {
  const rows = db
    .prepare(
      `SELECT id, subject_kind, subject_id, suggested_case_id, suggested_case_number_id,
              suggested_court_id, confidence, score, reasons_json, candidates_json, created_at
         FROM link_suggestion
        WHERE status = 'open'
        ORDER BY id ASC`,
    )
    .all() as Array<{
    id: number;
    subject_kind: string;
    subject_id: number;
    suggested_case_id: number | null;
    suggested_case_number_id: number | null;
    suggested_court_id: number | null;
    confidence: number | null;
    score: number | null;
    reasons_json: string | null;
    candidates_json: string | null;
    created_at: string | null;
  }>;
  return rows.map((r) => {
    let subjectTitle: string | null = null;
    if (r.subject_kind === 'court_document') {
      subjectTitle = snap.docTitleById.get(r.subject_id) ?? `文书#${r.subject_id}`;
    } else if (r.subject_kind === 'case_number') {
      subjectTitle = snap.numberStrById.get(r.subject_id) ?? `案号#${r.subject_id}`;
    }
    return {
      id: r.id,
      subjectKind: r.subject_kind,
      subjectId: r.subject_id,
      subjectTitle,
      suggestedCaseId: r.suggested_case_id,
      suggestedCaseTitle:
        r.suggested_case_id != null ? snap.caseTitleById.get(r.suggested_case_id) ?? null : null,
      suggestedCourtId: r.suggested_court_id,
      reasons: parseJsonArray<string>(r.reasons_json),
      candidates: parseJsonArray<SuggestionCandidateRow>(r.candidates_json),
      confidence: r.confidence,
      score: r.score,
      createdAt: r.created_at,
    };
  });
}

function derivedToTodoRow(item: DerivedTodoItem, snap: WorkbenchSnapshot): TodoRow {
  return {
    todoKey: item.todoKey,
    kind: item.kind,
    caseId: item.caseId,
    caseTitle: item.caseId != null ? snap.caseTitleById.get(item.caseId) ?? null : null,
    numberBrief: item.caseId != null ? snap.numberBriefByCase.get(item.caseId) ?? null : null,
    refKind: item.refKind,
    refId: item.refId,
    title: item.title,
    detail: item.detail,
    dueAt: item.dueAt,
    source: 'derived',
    status: 'open',
    createdAt: null,
  };
}

/**
 * `todo:list`（§4.2）：派生实时计算 − dismissed 覆盖 − 未到期 deferred（到期重现为 open）
 * ∪ manual open 行，排序 due_at 升序在前、其余 kind 优先级、created_at、todo_key。
 */
export function listWorkbenchTodos(
  opts: { windowDays?: number | null } = {},
  dbPath?: string,
): WorkbenchTodoListResult | DomainError {
  const db = openDb(dbPath);
  try {
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    if (!todoTablesReady(db)) return err('待办表未就位（请先完成启动迁移）');
    const nowMs = Date.now();
    const snap = collectWorkbenchSnapshot(db, opts?.windowDays, nowMs);
    persistRuleSuggestions(db, snap.input, nowMs);
    const suggestions = readOpenSuggestions(db, snap);

    const derived = computeDerivedTodos(snap.input, { nowMs });
    const coverRows = db
      .prepare(
        `SELECT todo_key, status, due_at FROM todo
          WHERE source = 'derived' AND status IN ('dismissed', 'deferred')`,
      )
      .all() as Array<{ todo_key: string; status: string; due_at: string | null }>;
    const covers = new Map(coverRows.map((r) => [r.todo_key, r]));
    const todos: TodoRow[] = [];
    for (const item of derived) {
      const cover = covers.get(item.todoKey);
      if (cover && cover.status === 'dismissed') continue;
      if (cover && cover.status === 'deferred') {
        const due = toEpochMs(cover.due_at);
        if (due != null && due > nowMs) continue; // 未到期仍藏；到期重现（open 口径）
      }
      todos.push(derivedToTodoRow(item, snap));
    }

    const manualRows = db
      .prepare(
        `SELECT todo_key, kind, case_id, ref_kind, ref_id, title, detail, due_at, status, created_at
           FROM todo
          WHERE source = 'manual' AND status = 'open'
          ORDER BY id ASC`,
      )
      .all() as Array<{
      todo_key: string;
      kind: string;
      case_id: number | null;
      ref_kind: string | null;
      ref_id: number | null;
      title: string;
      detail: string | null;
      due_at: string | null;
      status: string;
      created_at: string | null;
    }>;
    for (const m of manualRows) {
      todos.push({
        todoKey: m.todo_key,
        kind: (m.kind || 'manual') as TodoKind,
        caseId: m.case_id,
        caseTitle: m.case_id != null ? snap.caseTitleById.get(m.case_id) ?? null : null,
        numberBrief: m.case_id != null ? snap.numberBriefByCase.get(m.case_id) ?? null : null,
        refKind: m.ref_kind as TodoRefKind,
        refId: m.ref_id,
        title: m.title,
        detail: m.detail,
        dueAt: m.due_at,
        source: 'manual',
        status: 'open',
        createdAt: m.created_at,
      });
    }

    return { todos: sortTodoRows(todos), suggestions };
  } finally {
    db.close();
  }
}

/**
 * `documents:suggestions`（任务书 §4.2，②a 预建 ③ 文书库屏接手，② 内无消费者）：按 subject 过滤的建议子集，
 * 返回形状与 todo:list 的 suggestions 字段完全同形（同一装配函数，无第二套投影）。
 */
export function listDocumentSuggestions(
  input: { subjectKind?: string; subjectId?: number | null; windowDays?: number | null } = {},
  dbPath?: string,
): SuggestionRow[] | DomainError {
  const db = openDb(dbPath);
  try {
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    if (!todoTablesReady(db)) return err('待办表未就位（请先完成启动迁移）');
    const nowMs = Date.now();
    const snap = collectWorkbenchSnapshot(db, input?.windowDays, nowMs);
    persistRuleSuggestions(db, snap.input, nowMs);
    let rows = readOpenSuggestions(db, snap);
    if (input?.subjectKind) {
      if (input.subjectKind !== 'court_document' && input.subjectKind !== 'case_number') {
        return err('subjectKind 仅支持 court_document | case_number');
      }
      rows = rows.filter((r) => r.subjectKind === input.subjectKind);
    }
    if (input?.subjectId != null) {
      const sid = Number(input.subjectId);
      rows = rows.filter((r) => r.subjectId === sid);
    }
    return rows;
  } finally {
    db.close();
  }
}

/* -------------------- 手动待办 CRUD（§4.2，仅 source='manual'） -------------------- */

/** dueAt 入参归一哨兵：不可解析时返回该串（调用方先查 'DUE_BAD' 再消费 string 值） */
const DUE_BAD = 'DUE_BAD';
/** dueAt 入参归一（任何可解析形态 → 东八区串）；undefined=不动；null/''=清空；不可解析 → DUE_BAD */
function normDueAtInput(v: unknown): string | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || String(v).trim() === '') return null;
  const ms = toEpochMs(String(v));
  if (ms == null) return DUE_BAD;
  return fromEpochMsCst(ms);
}

/** `todo:manualAdd`：插入 + 事务内回填 todo_key='manual:<id>'（§3.2） */
export function manualAddTodo(
  input: { title: string; caseId?: number | null; dueAt?: string | null; note?: string | null },
  dbPath?: string,
): { todoKey: string } | DomainError {
  const title = String(input?.title ?? '').trim();
  if (!title) return err('标题不能为空');
  const caseId = input?.caseId == null ? null : Number(input.caseId);
  const dueRaw = normDueAtInput(input?.dueAt);
  if (dueRaw === DUE_BAD) return err('dueAt 无法解析为时间');
  const dueAt = typeof dueRaw === 'string' ? dueRaw : null;
  const detail = input?.note == null ? null : String(input.note);
  const db = openDb(dbPath);
  try {
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    if (!todoTablesReady(db)) return err('待办表未就位（请先完成启动迁移）');
    if (caseId != null && !caseExists(db, caseId)) return err('案件不存在');
    const run = db.transaction((): { todoKey: string } => {
      const info = db
        .prepare(
          `INSERT INTO todo (todo_key, kind, case_id, ref_kind, ref_id, title, detail, due_at, source, status)
           VALUES ('manual:_pending', 'manual', ?, NULL, NULL, ?, ?, ?, 'manual', 'open')`,
        )
        .run(caseId, title, detail, dueAt);
      const id = Number(info.lastInsertRowid);
      const todoKey = `manual:${id}`;
      db.prepare("UPDATE todo SET todo_key = ?, updated_at = datetime('now') WHERE id = ?").run(todoKey, id);
      return { todoKey };
    });
    return run();
  } finally {
    db.close();
  }
}

/** `todo:manualUpdate`：仅 manual 行；patch 缺省字段不动（显式 null 清空 caseId/dueAt/note） */
export function manualUpdateTodo(
  input: {
    todoKey: string;
    patch: { title?: string; caseId?: number | null; dueAt?: string | null; note?: string | null };
  },
  dbPath?: string,
): { ok: true } | DomainError {
  const todoKey = String(input?.todoKey ?? '');
  if (!todoKey) return err('todoKey 不能为空');
  const patch = input?.patch ?? {};
  const sets: string[] = [];
  const values: unknown[] = [];
  if (patch.title !== undefined) {
    const t = String(patch.title).trim();
    if (!t) return err('标题不能为空');
    sets.push('title = ?');
    values.push(t);
  }
  if (patch.caseId !== undefined) {
    const cid = patch.caseId == null ? null : Number(patch.caseId);
    if (cid != null && !Number.isInteger(cid)) return err('caseId 非法');
    sets.push('case_id = ?');
    values.push(cid);
  }
  if (patch.dueAt !== undefined) {
    const dueRaw = normDueAtInput(patch.dueAt);
    if (dueRaw === DUE_BAD) return err('dueAt 无法解析为时间');
    sets.push('due_at = ?');
    values.push(typeof dueRaw === 'string' ? dueRaw : null);
  }
  if (patch.note !== undefined) {
    sets.push('detail = ?');
    values.push(patch.note == null ? null : String(patch.note));
  }
  const db = openDb(dbPath);
  try {
    if (!todoTablesReady(db)) return err('待办表未就位（请先完成启动迁移）');
    const row = db.prepare('SELECT source FROM todo WHERE todo_key = ?').get(todoKey) as
      | { source: string }
      | undefined;
    if (!row) return err('待办不存在');
    if (row.source !== 'manual') return err('仅手动待办可修改（派生行只能忽略/延后）');
    if (typeof patch.caseId === 'number' && !caseExists(db, patch.caseId)) return err('案件不存在');
    if (sets.length === 0) return { ok: true };
    db.prepare(`UPDATE todo SET ${sets.join(', ')}, updated_at = datetime('now') WHERE todo_key = ?`).run(
      ...values,
      todoKey,
    );
    return { ok: true };
  } finally {
    db.close();
  }
}

/** `todo:manualDelete`：仅 manual 行可物理删（派生行拒收，§2 裁决表） */
export function manualDeleteTodo(input: { todoKey: string }, dbPath?: string): { ok: true } | DomainError {
  const todoKey = String(input?.todoKey ?? '');
  if (!todoKey) return err('todoKey 不能为空');
  const db = openDb(dbPath);
  try {
    if (!todoTablesReady(db)) return err('待办表未就位（请先完成启动迁移）');
    const row = db.prepare('SELECT source FROM todo WHERE todo_key = ?').get(todoKey) as
      | { source: string }
      | undefined;
    if (!row) {
      return err(todoKey.startsWith('manual:') ? '手动待办不存在' : '该待办已不存在');
    }
    if (row.source !== 'manual') return err('派生待办不可删除（只能忽略/延后，D6）');
    db.prepare('DELETE FROM todo WHERE todo_key = ?').run(todoKey);
    return { ok: true };
  } finally {
    db.close();
  }
}

/**
 * `todo:setStatus`：派生行写/清 dismissed|deferred 覆盖（open=删覆盖）；
 * manual 行直接改 status（open/done/dismissed；deferred 拒绝——手动行延后无重排需求，②b 只有完成/删除）。
 * 卡文 §4.2 状态集只有 dismissed|deferred|open；'done' 为②b「手动完成」所需的最小扩展（见回报）。
 */
export function setTodoStatus(
  input: { todoKey: string; status: 'dismissed' | 'deferred' | 'open' | 'done'; days?: number },
  dbPath?: string,
): { ok: true } | DomainError {
  const todoKey = String(input?.todoKey ?? '');
  if (!todoKey) return err('todoKey 不能为空');
  const status = input?.status;
  if (status !== 'dismissed' && status !== 'deferred' && status !== 'open' && status !== 'done') {
    return err("status 仅支持 'dismissed' | 'deferred' | 'open' | 'done'");
  }
  const days = Number.isFinite(Number(input?.days)) && Number(input.days) > 0 ? Number(input.days) : DEFER_DEFAULT_DAYS;
  const nowMs = Date.now();
  const db = openDb(dbPath);
  try {
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    if (!todoTablesReady(db)) return err('待办表未就位（请先完成启动迁移）');
    const existing = db.prepare('SELECT source FROM todo WHERE todo_key = ?').get(todoKey) as
      | { source: string }
      | undefined;
    if (existing && existing.source === 'manual') {
      if (status === 'deferred') return err('手动待办不支持延后（只有完成/恢复/忽略）');
      db.prepare("UPDATE todo SET status = ?, updated_at = datetime('now') WHERE todo_key = ?").run(status, todoKey);
      return { ok: true };
    }
    if (status === 'done') return err('派生待办只能忽略或延后（D6）');
    if (status === 'open') {
      // 清覆盖即重现（派生行不存状态，删行=恢复，幂等）
      db.prepare("DELETE FROM todo WHERE todo_key = ? AND source = 'derived'").run(todoKey);
      return { ok: true };
    }
    // dismissed/deferred：覆盖行必须挂在**当前仍派生存在**的键上（源对象消失则拒写，防孤儿覆盖）
    const snap = collectWorkbenchSnapshot(db, 0, nowMs); // 不限窗：全量派生集
    const item = computeDerivedTodos(snap.input, { nowMs }).find((i) => i.todoKey === todoKey);
    if (!item) return err('该待办已不存在（源对象已处理）');
    const dueAt = status === 'deferred' ? fromEpochMsCst(nowMs + days * M4_DAY_MS) : null;
    db.prepare(
      `INSERT INTO todo
         (todo_key, kind, case_id, ref_kind, ref_id, title, detail, due_at, source, status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'derived', ?, datetime('now'))
       ON CONFLICT(todo_key) DO UPDATE SET
         status = excluded.status,
         due_at = excluded.due_at,
         title = excluded.title,
         detail = excluded.detail,
         updated_at = datetime('now')`,
    ).run(
      item.todoKey,
      item.kind,
      item.caseId,
      item.refKind,
      item.refId,
      item.title,
      item.detail,
      dueAt,
      status,
    );
    return { ok: true };
  } finally {
    db.close();
  }
}

/* -------------------- link_suggestion 采纳/忽略（§3.4 状态机 + 单事务效果写） -------------------- */

const ACCEPT_STATUS_SQL = `UPDATE link_suggestion
      SET status = 'accepted', decided_by = 'user', decided_at = ?
    WHERE id = ? AND status = 'open'`;

/**
 * `link:accept`（§3.4 / §4.2）：单事务「效果写 + status=accepted + decided_by/decided_at」。
 * 效果写全部复用既有域写路径（不写第二套）：
 *  - 文书归案＝新双列写 case_id + case_number_id（不复用 updateCourtDocumentCaseNumber；
 *    案号域行缺失走 ensureNumberRowOnDb，含代字 known 的 case_court 移转）；
 *  - 无案建议＝案号可解析 → ensureCaseFromCaseNumberOnDb 唯一建档入口，否则 {error:'需先建档'}；
 *  - 法院＝case_number.court_id 直写 + transferCaseCourtOnDb（courtSet 同一移转实现）+ syncLegacyCaches。
 * 写前校验全量前置（{error} 不触写）；写后竞态用哨兵 throw 回滚（P1-1 先例）。
 */
export function acceptSuggestion(
  input: { suggestionId: number; overrides?: { caseId?: number | null; courtId?: number | null } },
  dbPath?: string,
): { ok: true; effectCaseId: number | null } | DomainError {
  const id = Number(input?.suggestionId);
  if (!Number.isInteger(id) || id <= 0) return err('suggestionId 非法');
  const overrides = input?.overrides ?? {};
  const db = openDb(dbPath);
  try {
    if (!domainTablesReady(db)) return err('领域数据层未就位（请先完成启动迁移）');
    if (!todoTablesReady(db)) return err('待办表未就位（请先完成启动迁移）');
    const row = db
      .prepare(
        `SELECT id, subject_kind, subject_id, suggested_case_id, suggested_court_id, candidates_json, status
           FROM link_suggestion WHERE id = ?`,
      )
      .get(id) as
      | {
          id: number;
          subject_kind: string;
          subject_id: number;
          suggested_case_id: number | null;
          suggested_court_id: number | null;
          candidates_json: string | null;
          status: string;
        }
      | undefined;
    if (!row) return err('建议不存在');
    if (row.status !== 'open') return err('该建议已处理（仅 open 可采纳）');
    const decidedAt = nowCst();

    if (row.subject_kind === 'court_document') {
      const doc = db.prepare('SELECT id, case_number, case_id FROM court_documents WHERE id = ?').get(row.subject_id) as
        | { id: number; case_number: string | null; case_id: number | null }
        | undefined;
      if (!doc) return err('建议源文书不存在');
      // 文书已归案：不重复写，仅关闭建议（幂等）
      if (doc.case_id != null) {
        const run0 = db.transaction(() => {
          const info = db.prepare(ACCEPT_STATUS_SQL).run(decidedAt, row.id);
          if (info.changes !== 1) throw new LinkAcceptAbortError('该建议已处理');
          return { ok: true as const, effectCaseId: doc.case_id as number };
        });
        try {
          return run0();
        } catch (e) {
          if (e instanceof LinkAcceptAbortError) return err(e.message);
          throw e;
        }
      }
      // 效果是双列写（case_id + case_number_id）：案号解析不出就没有 number 行可挂，
      // 无论有无 overrides.caseId 都拒（卡文 §4.2「无案建议→需先建档」的同一 error 口径）。
      const canon = normalizeCaseNumber(doc.case_number);
      if (!canon || !parseCaseNumberParts(canon).matched) return err('需先建档');
      let targetCaseId: number | null =
        typeof overrides.caseId === 'number' && Number.isInteger(overrides.caseId)
          ? overrides.caseId
          : row.suggested_case_id ?? null;
      if (targetCaseId != null && !caseExists(db, targetCaseId)) return err('目标案件不存在');
      if (targetCaseId == null) {
        const cands = parseJsonArray<{ caseId?: number }>(row.candidates_json);
        const validCands = cands.filter((c) => typeof c?.caseId === 'number');
        if (validCands.length === 1) {
          targetCaseId = validCands[0].caseId as number;
          if (!caseExists(db, targetCaseId)) return err('候选案件已不存在');
        } else if (validCands.length > 1) {
          return err('存在多个候选案件，请在 overrides.caseId 指定归案案件');
        }
      }
      // 串已被他案持有 → 拒（写前校验；ensure 语义不会跨案抢号）
      if (canon) {
        const holder = db.prepare('SELECT case_id FROM case_number WHERE case_number = ?').get(canon) as
          | { case_id: number }
          | undefined;
        if (holder && targetCaseId != null && holder.case_id !== targetCaseId) {
          return err('该案号已被其他案件持有，请先改挂或另选案件');
        }
      }
      const run = db.transaction((): { ok: true; effectCaseId: number } => {
        let caseId: number;
        if (targetCaseId == null) {
          // 无案建议：唯一建档入口（内部自嵌套事务=savepoint，与外层同生共死）
          const created = ensureCaseFromCaseNumberOnDb(db, canon, {});
          caseId = Number(created.id);
        } else {
          caseId = targetCaseId;
        }
        const numRes = ensureNumberRowOnDb(db, caseId, canon);
        // 既有案分支可能新建号行并翻 is_primary/current_stage/法院移转 → 旧列缓存必须同步
        // （另两调用点 :685/:1165 的成对口径，②a 评审 P1-1）；ensure 新建分支内部已同步，重跑幂等
        syncLegacyCachesOnDb(db, caseId);
        const info = db
          .prepare('UPDATE court_documents SET case_id = ?, case_number_id = ? WHERE id = ? AND case_id IS NULL')
          .run(caseId, numRes.numberId, doc.id);
        if (info.changes !== 1) throw new LinkAcceptAbortError('文书归案失败（可能已被其他路径归案）');
        const st = db.prepare(ACCEPT_STATUS_SQL).run(decidedAt, row.id);
        if (st.changes !== 1) throw new LinkAcceptAbortError('该建议已处理');
        return { ok: true, effectCaseId: caseId };
      });
      try {
        return run();
      } catch (e) {
        if (e instanceof LinkAcceptAbortError) return err(e.message);
        throw e;
      }
    }

    if (row.subject_kind === 'case_number') {
      const numRow = db.prepare('SELECT id, case_id, case_number FROM case_number WHERE id = ?').get(row.subject_id) as
        | { id: number; case_id: number; case_number: string }
        | undefined;
      if (!numRow) return err('建议源案号不存在');
      const courtId =
        typeof overrides.courtId === 'number' && Number.isInteger(overrides.courtId)
          ? overrides.courtId
          : row.suggested_court_id;
      if (courtId == null) return err('需提供 courtId（先新建或选择法院）');
      if (!db.prepare('SELECT 1 AS x FROM court WHERE id = ?').get(courtId)) return err('法院不存在');
      const run = db.transaction((): { ok: true; effectCaseId: number } => {
        const info = db.prepare('UPDATE case_number SET court_id = ? WHERE id = ?').run(courtId, numRow.id);
        if (info.changes !== 1) throw new LinkAcceptAbortError('案号法院写入失败');
        // courtSet 同一实现（transferCaseCourtOnDb + syncLegacyCaches），不另写第二套
        transferCaseCourtOnDb(db, numRow.case_id, courtId, null, 'link-suggestion');
        syncLegacyCachesOnDb(db, numRow.case_id);
        const st = db.prepare(ACCEPT_STATUS_SQL).run(decidedAt, row.id);
        if (st.changes !== 1) throw new LinkAcceptAbortError('该建议已处理');
        return { ok: true, effectCaseId: numRow.case_id };
      });
      try {
        return run();
      } catch (e) {
        if (e instanceof LinkAcceptAbortError) return err(e.message);
        throw e;
      }
    }

    return err('未知建议主题类型');
  } finally {
    db.close();
  }
}

/** `link:dismiss`（§4.2）：open→dismissed，负例留痕（decided_by/decided_at 必写，§3.4） */
export function dismissSuggestion(input: { suggestionId: number }, dbPath?: string): { ok: true } | DomainError {
  const id = Number(input?.suggestionId);
  if (!Number.isInteger(id) || id <= 0) return err('suggestionId 非法');
  const db = openDb(dbPath);
  try {
    if (!todoTablesReady(db)) return err('待办表未就位（请先完成启动迁移）');
    const info = db
      .prepare(
        `UPDATE link_suggestion
            SET status = 'dismissed', decided_by = 'user', decided_at = ?
          WHERE id = ? AND status = 'open'`,
      )
      .run(nowCst(), id);
    if (info.changes === 1) return { ok: true };
    const exists = db.prepare('SELECT status FROM link_suggestion WHERE id = ?').get(id) as
      | { status: string }
      | undefined;
    return err(exists ? '该建议已处理' : '建议不存在');
  } finally {
    db.close();
  }
}

/* ==================== 内部用：案件行读取（给 ①b 之外的服务） ==================== */

export { isErr };
export type { CaseType, CaseStage };
