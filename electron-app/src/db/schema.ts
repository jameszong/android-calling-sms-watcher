/**
 * 2026-09 文书卷宗能力的 DDL 契约。
 *
 * 由接线层（src/database.js 的 initDb）幂等执行：
 *   - CREATE 语句均带 IF NOT EXISTS，可重复执行；
 *   - court_documents 的新增列用 ALTER + try/catch（SQLite 不支持 ADD COLUMN IF NOT EXISTS）；
 * 不得删除或重定义任何旧表（见 CLAUDE.md 开发约定）。
 */

/** cases 案件实体表 */
export const CREATE_CASES_TABLE = `
CREATE TABLE IF NOT EXISTS cases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_number TEXT NOT NULL UNIQUE,
  court_name TEXT,
  case_type TEXT NOT NULL DEFAULT 'unknown',
  stage TEXT NOT NULL DEFAULT 'unknown',
  title TEXT,
  parties_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active',
  folder_path TEXT,
  next_hearing_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  closed_at TEXT
)
`;

/** archive_rules 归档分类学习规则表 */
export const CREATE_ARCHIVE_RULES_TABLE = `
CREATE TABLE IF NOT EXISTS archive_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL DEFAULT '*',
  keyword TEXT NOT NULL,
  item_code TEXT NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'learned',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(scope, keyword)
)
`;

export const CREATE_CASES_INDEXES: string[] = [
  `CREATE INDEX IF NOT EXISTS idx_cases_status ON cases(status)`,
  `CREATE INDEX IF NOT EXISTS idx_cases_next_hearing ON cases(next_hearing_at)`,
];

export const CREATE_ARCHIVE_RULES_INDEXES: string[] = [
  `CREATE INDEX IF NOT EXISTS idx_archive_rules_scope_kw ON archive_rules(scope, keyword)`,
];

/**
 * court_documents 新增列的幂等 ALTER 语句。
 * 接线层需逐条 try/catch（列已存在时 SQLite 会抛错，忽略即可）。
 */
export const COURT_DOCUMENTS_ADD_COLUMNS: string[] = [
  `ALTER TABLE court_documents ADD COLUMN doc_type TEXT`,
  `ALTER TABLE court_documents ADD COLUMN doc_title TEXT`,
  `ALTER TABLE court_documents ADD COLUMN archive_item TEXT`,
  `ALTER TABLE court_documents ADD COLUMN content_hash TEXT`,
  `ALTER TABLE court_documents ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE court_documents ADD COLUMN classifier_src TEXT NOT NULL DEFAULT 'builtin'`,
  `ALTER TABLE court_documents ADD COLUMN case_id INTEGER`,
  // event_date 曾作为预留列入内，因无任何写入点已撤除（本期新增列，未随版本发布，无数据风险）
];

/** 新列索引（CREATE IF NOT EXISTS，可直接执行） */
export const COURT_DOCUMENTS_ADD_INDEXES: string[] = [
  `CREATE INDEX IF NOT EXISTS idx_court_documents_hash ON court_documents(content_hash)`,
  `CREATE INDEX IF NOT EXISTS idx_court_documents_case ON court_documents(case_id)`,
  `CREATE INDEX IF NOT EXISTS idx_court_documents_archive_item ON court_documents(archive_item)`,
];

/**
 * 通话录音（2026-09 新增）。
 *
 * 多手机是第一维度：device_serial 必填且所有查询按其分列，禁止跨设备串号。
 * 一条记录 = 一通电话的一次采集，含「原始件」与「主档」两套路径/哈希：
 *   raw_*    = scrcpy 产出的 48kHz 立体声（修复头之后），保留 rawKeepDays 天；
 *   master_* = 16kHz 单声道归一化，长期保留，用于试听与 ASR。
 * 证据链要求：raw 文件被清理后，其 sha256/size 仍永久留在本表。
 */
export const CREATE_CALL_RECORDINGS_TABLE = `
    CREATE TABLE IF NOT EXISTS call_recordings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_serial TEXT NOT NULL,
      device_name TEXT,
      phone_number_owner TEXT,
      sim_slot INTEGER,
      call_id INTEGER,
      android_call_id TEXT,
      number TEXT,
      contact_name TEXT,
      direction TEXT,
      call_start_ms INTEGER NOT NULL,
      call_end_ms INTEGER,
      bill_duration_sec INTEGER,
      captured_sec REAL,
      raw_path TEXT,
      raw_size INTEGER,
      raw_sha256 TEXT,
      master_path TEXT,
      master_size INTEGER,
      master_sha256 TEXT,
      raw_expires_ms INTEGER,
      sample_rate INTEGER,
      channels INTEGER,
      audio_source TEXT,
      status TEXT NOT NULL,
      truncated INTEGER DEFAULT 0,
      integrity_json TEXT,
      asr_status TEXT DEFAULT 'none',
      asr_text TEXT,
      asr_error TEXT,
      asr_provider TEXT,
      asr_model TEXT,
      asr_language TEXT,
      asr_chunks INTEGER,
      asr_seconds REAL,
      asr_tokens INTEGER,
      asr_attempts INTEGER DEFAULT 0,
      asr_next_retry_ms INTEGER,
      asr_requested_at INTEGER,
      asr_completed_at INTEGER,
      /*
       * 对话式转写（分轨分句）结果 JSON：{mode,speakers,segments[{ch,startSec,endSec,text}],
       * requests,droppedEmpty} 或降级时的 {mode:'mono',reason}。
       * 为什么单独一列而不是塑进 asr_text：asr_text 要保持可读纯文本（列表摘要与 LIKE 检索依旧可用），
       * 而气泡需要的“谁在何时说的”无法从纯文本反推（ASR 接口不返时间戳）。
       */
      asr_dialogue_json TEXT,
      keep_decision INTEGER,
      case_id INTEGER REFERENCES cases(id),
      note TEXT,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      updated_at TEXT DEFAULT (datetime('now','localtime'))
    )
`;

export const CREATE_CALL_RECORDINGS_INDEXES: string[] = [
  `CREATE INDEX IF NOT EXISTS idx_cr_dev_time ON call_recordings(device_serial, call_start_ms)`,
  `CREATE INDEX IF NOT EXISTS idx_cr_pending ON call_recordings(keep_decision, status)`,
  `CREATE INDEX IF NOT EXISTS idx_cr_asr ON call_recordings(asr_status, asr_next_retry_ms)`,
  `CREATE INDEX IF NOT EXISTS idx_cr_case ON call_recordings(case_id)`,
  `CREATE INDEX IF NOT EXISTS idx_cr_call ON call_recordings(call_id)`,
];

/**
 * 存库补列（幂等 ALTER）：老库上 `CREATE TABLE IF NOT EXISTS` 不会加新列，
 * 所以新列必须另走 ALTER + 吐 duplicate。与 database.js 里 court_documents 的做法一致。
 */
export const CALL_RECORDINGS_ADD_COLUMNS: string[] = [
  'asr_dialogue_json TEXT',
  // T5a（2026-09-15 物理设备身份归一，设计方案 §4.2）：录音行挂物理设备。
  // 刻意**不**加 identity_epoch——录音行经 call_id 关联话单，归属判定走
  // calls(physical_device_id, identity_epoch, android_id) 即可，epoch 冗余
  // 在此没有第二个 _id 空间要隔离，写两处只会制造口径分叉。
  'physical_device_id TEXT',
];

/** 接线层一次性顺序执行的全部迁移语句（ALTER 需逐条 try/catch） */
export function allCreateStatements(): string[] {
  return [
    CREATE_CASES_TABLE,
    CREATE_ARCHIVE_RULES_TABLE,
    ...CREATE_CASES_INDEXES,
    ...CREATE_ARCHIVE_RULES_INDEXES,
    ...COURT_DOCUMENTS_ADD_INDEXES,
    CREATE_CALL_RECORDINGS_TABLE,
    ...CREATE_CALL_RECORDINGS_INDEXES,
  ];
}
