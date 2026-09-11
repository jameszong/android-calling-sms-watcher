/**
 * 数据层共享类型（2026-09 文书卷宗能力新增）。
 *
 * 本文件由数据层（db/*）维护案件 / 文书 / 卷宗相关的行类型与接口；
 * 分类器（classifier/*）可 `import type` 引用，不得在此写业务逻辑。
 */

/* ============================ 案件 cases ============================ */

export type CaseType =
  | 'civil'
  | 'criminal'
  | 'administrative'
  | 'enforcement'
  | 'bankruptcy'
  | 'unknown';

export type CaseStage =
  | 'first_trial'
  | 'second_trial'
  | 'retrial'
  | 'enforcement'
  | 'preservation'
  | 'other'
  | 'unknown';

export type CaseStatus = 'active' | 'closed';

export type PartyRole = 'plaintiff' | 'defendant' | 'third_party' | 'unknown';

export interface CaseParty {
  name: string;
  role: PartyRole;
}

/** cases 表行 */
export interface CaseRow {
  id: number;
  /** 规范化后的案号，唯一 */
  case_number: string;
  court_name: string | null;
  case_type: CaseType;
  stage: CaseStage;
  /** 案由/案件名称 */
  title: string | null;
  /** JSON 字符串：CaseParty[] */
  parties_json: string;
  status: CaseStatus;
  /** 绑定的案件文件夹绝对路径 */
  folder_path: string | null;
  next_hearing_at: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

export interface CaseListOptions {
  status?: CaseStatus | '';
  limit?: number;
  offset?: number;
  keyword?: string;
}

/* ====================== 法院文书 court_documents ====================== */

/** 分类来源；与归档规则 source 语义一致 */
export type DocumentClassifierSource = 'builtin' | 'learned' | 'manual' | 'ai';

/**
 * court_documents 表行（含 2026-09 新增的分类列）。
 * doc_type 的取值见 classifier/rules.ts 的 DocType（此处用 string 避免跨模块循环依赖）。
 */
export interface DocumentRow {
  id: number;
  sms_id: number | null;
  original_url: string | null;
  document_name: string | null;
  file_path: string | null;
  file_size: number;
  download_time: string | null;
  status: string | null;
  case_number: string | null;
  source_type: string | null;

  // —— 2026-09 新增列 ——
  /** 文书种类 code（DocType） */
  doc_type: string | null;
  /** 规范标题（区别于法院原始文件名） */
  doc_title: string | null;
  /** 归档项 code：当前仅实用版 p01..p10（评查版编码因 ELv2 派生问题已废弃，不得新写） */
  archive_item: string | null;
  /** 文件内容 SHA-256（hex），用于去重 */
  content_hash: string | null;
  sort_order: number;
  classifier_src: DocumentClassifierSource | null;
  case_id: number | null;
  /** 文书载明日期（YYYY-MM-DD），用于时间线排序；可空 */
  /** 文书载明日期（原预留列，已撤除；如需再引入必须同时给出写入方） */
}

export interface ClassificationPatch {
  item_code: string;
  doc_type: string;
  doc_title: string;
  source: DocumentClassifierSource;
}

export interface DocumentGroup {
  itemCode: string;
  itemName: string;
  docs: DocumentRow[];
}

/* ========================= 归档学习规则 ========================= */

export type ArchiveRuleSource = 'builtin' | 'learned' | 'manual';

/** archive_rules 表行 */
export interface ArchiveRuleRow {
  id: number;
  /** '*' 表示通用，否则为 CaseType */
  scope: string;
  keyword: string;
  item_code: string;
  hit_count: number;
  source: ArchiveRuleSource;
  created_at: string;
  updated_at: string;
}

/* ============================ 时间线 ============================ */

export type TimelineEventKind = 'sms' | 'document' | 'hearing';

export interface TimelineEvent {
  kind: TimelineEventKind;
  /** ISO/YYYY-MM-DD HH:mm:ss 形式的统一时间戳，用于排序与展示 */
  at: string;
  title: string;
  meta?: Record<string, unknown>;
  refId: number;
}

/* ============================ 卷宗生成 ============================ */

/**
 * 归档相关类型统一以 classifier/checklist（清单）与 archive/archiveTypes
 * （选项/结果）为单一事实源；本文件只转发，不再重复定义，
 * 避免历史上“三处定义不一致”靠人肉对齐（npx tsc 查不出互相矛盾）。
 */
export type { ArchiveTemplate, ChecklistItem } from '../classifier/checklist';
export type {
  BuildArchiveOptions,
  BuildArchiveResult,
  ProducedFile,
  ArchiveOutFile,
  ArchiveOutFileKind,
} from '../archive/archiveTypes';
