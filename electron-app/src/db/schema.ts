/**
 * 2026-09 文书卷宗能力的 DDL 契约。
 *
 * 由接线层（src/database.js 的 initDb）幂等执行：
 *   - CREATE 语句均带 IF NOT EXISTS，可重复执行；
 *   - court_documents 的新增列用 ALTER + try/catch（SQLite 不支持 ADD COLUMN IF NOT EXISTS）；
 * 不得删除或重定义任何旧表（见 CLAUDE.md 开发约定）。
 * 唯一例外：PRD D7 的 cases 一次性重建（2026-09-17 用户拍板，检测幂等），
 * 新形状见 CREATE_CASES_M1_TABLE，执行体在 src/db/domainMigration.ts。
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

/**
 * cases(case_number) 的读路径索引：建库 / 升级重建恢复 / 性能索引三处共用同一条语句。
 * 单独抽出是因为 cases 表会在升级路径里被 DROP+RENAME 重建（PRD D7 例外），
 * 索引随之消失——语句写三份就会有「改了其中两份、第三份漏改」的静默分叉。
 */
const IDX_CASES_CASE_NUMBER = `CREATE INDEX IF NOT EXISTS idx_cases_case_number ON cases(case_number)`;

export const CREATE_CASES_INDEXES: string[] = [
  `CREATE INDEX IF NOT EXISTS idx_cases_status ON cases(status)`,
  `CREATE INDEX IF NOT EXISTS idx_cases_next_hearing ON cases(next_hearing_at)`,
  IDX_CASES_CASE_NUMBER,
];

export const CREATE_ARCHIVE_RULES_INDEXES: string[] = [
  `CREATE INDEX IF NOT EXISTS idx_archive_rules_scope_kw ON archive_rules(scope, keyword)`,
];

/**
 * D14-1（2026-10-21）court_documents 的 OCR 全量文本提取列。
 *
 * 独立导出供两处消费，语句只写一份：
 *  - `COURT_DOCUMENTS_ADD_COLUMNS`（下方展开并入，测试夹具消费全量列）；
 *  - `applyDomainSchema()` 生产接线（database.js 的 court_documents 建列另有
 *    历史私有数组，不引用本文件 —— 故新列必须由 applyDomainSchema 兜底执行，
 *    否则生产库不建列、仅测试可见）。
 *
 * ocr_status 取值 pending|processing|completed|failed；建列时 DEFAULT 'pending'
 * 会把既有行一并回填为待处理。ocr_at = 完成时间（datetime 文本）。
 */
export const COURT_DOCUMENTS_OCR_ADD_COLUMNS: string[] = [
  `ALTER TABLE court_documents ADD COLUMN ocr_text TEXT`,
  `ALTER TABLE court_documents ADD COLUMN ocr_status TEXT DEFAULT 'pending'`,
  `ALTER TABLE court_documents ADD COLUMN ocr_model TEXT`,
  `ALTER TABLE court_documents ADD COLUMN ocr_at TEXT`,
];

/** D14-1：OCR 状态索引（同样两处消费，语句只写一份） */
export const COURT_DOCUMENTS_OCR_ADD_INDEXES: string[] = [
  `CREATE INDEX IF NOT EXISTS idx_court_documents_ocr_status ON court_documents(ocr_status)`,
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
  ...COURT_DOCUMENTS_OCR_ADD_COLUMNS,
];

/** 新列索引（CREATE IF NOT EXISTS，可直接执行） */
export const COURT_DOCUMENTS_ADD_INDEXES: string[] = [
  `CREATE INDEX IF NOT EXISTS idx_court_documents_hash ON court_documents(content_hash)`,
  `CREATE INDEX IF NOT EXISTS idx_court_documents_case ON court_documents(case_id)`,
  `CREATE INDEX IF NOT EXISTS idx_court_documents_archive_item ON court_documents(archive_item)`,
  ...COURT_DOCUMENTS_OCR_ADD_INDEXES,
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

/**
 * 索引 DDL。⚠ 必须在 `CALL_RECORDINGS_ADD_COLUMNS` 的 ALTER 全部执行**之后**运行：
 * `idx_cr_court_phone` 的索引列 court_phone_id 只由 ALTER 落地（未写进 CREATE TABLE），
 * 先建索引会在老库上直接抛 `no such column: court_phone_id`，且不是 duplicate 可吞类错误。
 * 执行顺序的唯一出处 = callRecordingService.ensureCallRecordingSchema。
 */
export const CREATE_CALL_RECORDINGS_INDEXES: string[] = [
  `CREATE INDEX IF NOT EXISTS idx_cr_dev_time ON call_recordings(device_serial, call_start_ms)`,
  `CREATE INDEX IF NOT EXISTS idx_cr_pending ON call_recordings(keep_decision, status)`,
  `CREATE INDEX IF NOT EXISTS idx_cr_asr ON call_recordings(asr_status, asr_next_retry_ms)`,
  `CREATE INDEX IF NOT EXISTS idx_cr_case ON call_recordings(case_id)`,
  `CREATE INDEX IF NOT EXISTS idx_cr_call ON call_recordings(call_id)`,
  // D15-1：通话录音按法院电话反查
  `CREATE INDEX IF NOT EXISTS idx_cr_court_phone ON call_recordings(court_phone_id)`,
  // D15-2：关联引擎按号码反查（number 列写路径零归一=裸串，索引只加速等值/前缀命中，
  // 归一比对仍在 JS 侧走 partyContact.normalizePhoneNumber 单一出处）
  `CREATE INDEX IF NOT EXISTS idx_cr_number ON call_recordings(number)`,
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
  // 豆包 ASR：submit 返回的任务 UUID（= X-Api-Request-Id），重启后只 query 不重提。
  'asr_task_id TEXT',
  // 异步纪要（none/queued/running/done/failed）。
  "summary_status TEXT DEFAULT 'none'",
  'summary_text TEXT',
  'summary_error TEXT',
  'summary_requested_at INTEGER',
  'summary_completed_at INTEGER',
  // D7-3A 校对持久化（2026-09-23）：对话分段的逐句校订旁路 JSON。
  // 键 = dialogue.segmentKey(ch,startSec,endSec)，值 = {t,at?}（形状权威见
  // dialogue.ts parseCorrections JSDoc）。唯一写入口 = confirmCallRecording；
  // 任何写 asr_dialogue_json 的 UPDATE（updateAsr 单点）同句清 NULL——
  // 校订绑定「该次识别」的段身份，段换了旧校订就是失配死数据（用户拍板②）。
  'corrections_json TEXT',
  // —— D15-1（2026-10-22）通话录音关联案件 ——
  // 关联的 court_numbers.id（NULL = 未关联）。刻意不加 REFERENCES court_numbers(id)：
  // initDb 里 call_recordings 建表/补列在第 377 行（ensureCallRecordingSchema），
  // 而 court_numbers 建表晚得多——第 618 行 applyDomainSchema 内（CREATE IF NOT EXISTS）。
  // 带上外键后，任何在本窗口内触碰子表的语句（含 DDL 后的写/索引重建）都会撞
  // `no such table: main.court_numbers`。清理孤儿引用由服务层做：
  // courtPhoneService.deleteCourtPhone 删号时同步置 NULL（P1-1 修复）。
  'court_phone_id INTEGER',
  // 关联置信度（0-1），阈值见 docs/设计方案-通话录音关联案件.md
  'court_match_confidence REAL',
  // 关联理由（如"单案件自动关联"、"LLM判断"、"人工确认"），供 UI 说明与复盘
  'court_match_reason TEXT',
];

/* ==========================================================================
 * T18/M1 领域数据层（PRD v0.4 M1）：13 张新表 + cases 一次性重建的新形状。
 *
 * 由 src/database.js 的 initDb() 幂等执行（DOMAIN_CREATE_STATEMENTS 逐条
 * CREATE IF NOT EXISTS）；cases 重建在 src/db/domainMigration.ts
 * （rebuildCasesTableIfLegacy）。旧表读路径不变；M1 除迁移外无写入方。
 * ========================================================================== */

/**
 * cases 一次性重建的目标形状（PRD D7）：
 *  - case_number 去 NOT NULL / 去 UNIQUE（可空 = 诉前案件零案号；唯一性迁入
 *    case_number 表的字符串唯一约束）；
 *  - 新增 our_role / cause / subject_amount / current_stage 四列（M1 全 NULL，
 *    值由 M2 的领域服务首写）。
 * ⚠ 本 DDL 不得再出现 UNIQUE 字样——initDb 的重建检测以「旧 CREATE 语句含
 *   UNIQUE」为条件（任务书 §2.1），掺入 UNIQUE 会导致每次启动无限重建。
 */
export const CREATE_CASES_M1_TABLE = `
CREATE TABLE cases_m1 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_number TEXT,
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
  closed_at TEXT,
  our_role TEXT,
  cause TEXT,
  subject_amount REAL,
  current_stage TEXT
)
`;

/**
 * cases 重建改名后要恢复的索引（索引随 DROP TABLE 消失，须重建）。
 * ⚠ 凡是加在 cases 表上的索引都必须同时出现在这里：否则升级重建后索引丢失，
 * 且 `CREATE INDEX IF NOT EXISTS`（PERF_INDEXES）在重建当次启动之后不会再执行，
 * 只能等下一次版本迭代才补回来。idx_cases_case_number 即属此类（性能索引）。
 */
export const CASES_M1_INDEXES: string[] = [
  `CREATE INDEX IF NOT EXISTS idx_cases_status ON cases(status)`,
  `CREATE INDEX IF NOT EXISTS idx_cases_next_hearing ON cases(next_hearing_at)`,
  IDX_CASES_CASE_NUMBER,
];

/**
 * 法院文书签收回执（2026-12-01，任务书《法院文书签收回执》§3.4）。
 *
 * 一个 sdbh（送达批次号）一行；只记录**实际进入回执编排**的批次：
 * 设置关闭/非实时/dxqm 不落行（不产生噪音）；部分文件下载失败落 skipped_partial。
 *  - status：pending|sent|failed|skipped_partial
 *  - verify_result：ok|fail|no_credential|not_required|check_error
 *    （历史 `no_phone` 仅只读兼容：v2 起由 no_credential 取代，不再写入）
 *  - verify_method：sjhm|zjhm（核验方式；未核验为 NULL）
 *  - jyz_last4：只存核验用的后 4 位，绝不存完整号码
 * 读写唯一出处 = src/db/courtReceiptService.ts（本文件只出 DDL）。
 */
export const CREATE_COURT_RECEIPTS_TABLE = `
CREATE TABLE IF NOT EXISTS court_receipts (
  sdbh TEXT PRIMARY KEY,
  qdbh TEXT,
  sdsin TEXT,
  sms_id INTEGER,
  device_id TEXT,
  case_number TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  verify_method TEXT,
  verify_result TEXT,
  jyz_last4 TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  attempted_at TEXT,
  sent_at TEXT
)`;

/** 领域 13 表的幂等建表 + 索引（部分唯一索引全部带 WHERE 子句，D1/D7/D8 口径） */
export const DOMAIN_CREATE_STATEMENTS: string[] = [
  // —— party：未验证主体 kind=NULL 可多个同名；(kind, 归一证件号) 部分唯一 ——
  `
  CREATE TABLE IF NOT EXISTS party (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT,
    name TEXT NOT NULL,
    id_kind TEXT,
    id_number TEXT,
    normalized_id_number TEXT,
    gender TEXT,
    address TEXT,
    note TEXT,
    legal_representative TEXT,
    org_name TEXT,
    created_source TEXT NOT NULL DEFAULT 'manual',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_party_kind_idnum
     ON party(kind, normalized_id_number)
     WHERE normalized_id_number IS NOT NULL`,
  `
  CREATE TABLE IF NOT EXISTS party_alias (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    party_id INTEGER NOT NULL,
    alias TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_party_alias_alias ON party_alias(alias)`,
  `
  CREATE TABLE IF NOT EXISTS party_membership (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    case_id INTEGER NOT NULL,
    party_id INTEGER NOT NULL,
    side TEXT,
    third_party_kind TEXT,
    side_index INTEGER,
    joined_at TEXT NOT NULL DEFAULT (datetime('now')),
    joined_via TEXT,
    sealed INTEGER NOT NULL DEFAULT 0,
    exit_status TEXT,
    UNIQUE (case_id, party_id)
  )`,
  `
  CREATE TABLE IF NOT EXISTS agent_representation (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    membership_id INTEGER NOT NULL,
    agent_party_id INTEGER NOT NULL,
    scope TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (membership_id, agent_party_id)
  )`,
  // —— contact：号码归一串唯一；is_service=公用号不绑当事人 ——
  `
  CREATE TABLE IF NOT EXISTS contact (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    normalized_number TEXT NOT NULL UNIQUE,
    label TEXT,
    is_service INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `
  CREATE TABLE IF NOT EXISTS party_contacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    party_id INTEGER NOT NULL,
    contact_id INTEGER NOT NULL,
    valid_from TEXT,
    valid_to TEXT,
    confidence REAL,
    source TEXT,
    UNIQUE (party_id, contact_id, valid_from)
  )`,
  // —— case_number：全库案号唯一；一案一个主案号（部分唯一）——
  `
  CREATE TABLE IF NOT EXISTS case_number (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    case_id INTEGER NOT NULL,
    case_number TEXT NOT NULL UNIQUE,
    year INTEGER,
    court_code TEXT,
    type_code TEXT,
    seq_no TEXT,
    stage TEXT,
    court_id INTEGER,
    opened_at TEXT,
    closed_at TEXT,
    is_primary INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_case_number_primary
     ON case_number(case_id) WHERE is_primary = 1`,
  // —— court：主数据（D8）；name 唯一、standard_code 非空时唯一 ——
  `
  CREATE TABLE IF NOT EXISTS court (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    level TEXT,
    standard_code TEXT,
    region TEXT,
    phone TEXT,
    address TEXT,
    note TEXT,
    created_source TEXT NOT NULL DEFAULT 'manual',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_court_standard_code
     ON court(standard_code) WHERE standard_code IS NOT NULL`,
  `
  CREATE TABLE IF NOT EXISTS court_alias (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    court_id INTEGER NOT NULL,
    alias TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_court_alias_alias ON court_alias(alias)`,
  `
  CREATE TABLE IF NOT EXISTS case_court (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    case_id INTEGER NOT NULL,
    court_id INTEGER NOT NULL,
    proceeding TEXT,
    is_current INTEGER NOT NULL DEFAULT 0,
    valid_from TEXT,
    valid_to TEXT,
    source TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_case_court_current
     ON case_court(case_id) WHERE is_current = 1`,
  `CREATE INDEX IF NOT EXISTS idx_case_court_case ON case_court(case_id)`,
  // —— link_suggestion：智能关联建议（PRD §3），M1 只建表 ——
  `
  CREATE TABLE IF NOT EXISTS link_suggestion (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    subject_kind TEXT NOT NULL,
    subject_id INTEGER NOT NULL,
    suggested_case_id INTEGER,
    suggested_case_number_id INTEGER,
    suggested_party_id INTEGER,
    suggested_contact_id INTEGER,
    suggested_court_id INTEGER,
    engine TEXT,
    confidence REAL,
    score REAL,
    reasons_json TEXT,
    candidates_json TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    decided_by TEXT,
    decided_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    reviewed_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_link_suggestion_subject
     ON link_suggestion(subject_kind, subject_id, status)`,
  // —— merge_log：合并审计（M1 建表 + 最小写函数，M2 起用）——
  `
  CREATE TABLE IF NOT EXISTS merge_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    from_id INTEGER NOT NULL,
    to_id INTEGER NOT NULL,
    reason TEXT,
    created_by TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    reverted_at TEXT
  )`,
  // —— related_case：v1 只建表不写入（PRD §5.3 留口子）——
  `
  CREATE TABLE IF NOT EXISTS related_case (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    case_id_a INTEGER NOT NULL,
    case_id_b INTEGER NOT NULL,
    relation TEXT,
    note TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  // —— 法院文书签收回执（2026-12-01 卡）：DDL 单一出处；读写唯一出处
  //    src/db/courtReceiptService.ts（模板常量见上）——
  CREATE_COURT_RECEIPTS_TABLE,
];

/** court_documents / court_hearings 挂程序案号的外键列（幂等 ALTER，逐条 try/catch） */
export const DOMAIN_M1_ADD_COLUMNS: string[] = [
  'ALTER TABLE court_documents ADD COLUMN case_number_id INTEGER',
  'ALTER TABLE court_hearings ADD COLUMN case_number_id INTEGER',
];

/* ==========================================================================
 * M2（五切片①a 案件工作区后端契约，2026-09-17）追加列与索引。
 * 仍由 applyDomainSchema()（initDb 接线）幂等执行；写路径唯一出处 src/db/caseDomain.ts。
 * ========================================================================== */

/**
 * M2 幂等 ALTER（逐条 try/catch，只吞 duplicate column）：
 *  - cases.close_method  结案方式（判决/调解/撤诉/终本/执结；case:close method 参数写入）
 *  - party.merged_into   主体合并指针（from → to；NULL=未并档；party:merge 写入。
 *    ⚠ 卡文 §2 的 party:merge 要求该列，但 T18 的 party DDL 未含——本卡按
 *    「新列只能走幂等 ALTER」补齐，已在回报中记录出入。）
 */
export const DOMAIN_M2_ADD_COLUMNS: string[] = [
  'ALTER TABLE cases ADD COLUMN close_method TEXT',
  'ALTER TABLE party ADD COLUMN merged_into INTEGER',
];

/**
 * M2 读投影/聚合所需索引（CREATE IF NOT EXISTS，直跑）。
 * 已逐一核对既有索引：case_number 只有串唯一 + (case_id) 部分唯一（不覆盖普通
 * case_id 查询）；court_documents 只有 hash/case_id/archive_item；court_hearings
 * 无 case_number_id 索引；party_membership 的 UNIQUE(case_id, party_id) 自带
 * case_id 前缀索引，无需再加。
 */
export const DOMAIN_M2_INDEXES: string[] = [
  `CREATE INDEX IF NOT EXISTS idx_case_number_case ON case_number(case_id)`,
  `CREATE INDEX IF NOT EXISTS idx_court_documents_cn ON court_documents(case_number_id)`,
  `CREATE INDEX IF NOT EXISTS idx_court_hearings_cn ON court_hearings(case_number_id)`,
];

/* ==========================================================================
 * N1（2026-10-28）：cases.created_source —— 建案来源判别列。
 *
 * 为什么需要它：时间线的 `case_created` 事件要区分「用户手动建档」与「系统自动归案」，
 * 而 cases 表此前**没有任何**判别列（folder_path 是用户可改的业务字段，不能当代理）。
 * 既有先例：party.created_source / court.created_source（本文件 :302/:389）。
 *
 * 取值集：`manual | auto | unknown`
 *  - manual  = createCase（用户在「新建案件」里手填）
 *  - auto    = 自动归案（insertCaseRowOnDb / legacyUpsertCase 两条建档路径）
 *  - unknown = **仅存量回填**产生（迁移批 30 行，真实建案时刻不可恢复）；
 *              新写路径**不得**产 unknown。
 *
 * ⚠ 只 ALTER 不重建表：cases 重建是 PRD D7 的一次性宪法例外（domainMigration.ts
 * rebuildCasesTableIfLegacy），**严禁**复用来加列。执行点＝applyDomainSchema 的
 * 既有 ALTER 序列之后（与 DOMAIN_M2_ADD_COLUMNS 同族位置）。
 * ========================================================================== */
export const DOMAIN_CASES_ADD_COLUMNS: string[] = [
  'ALTER TABLE cases ADD COLUMN created_source TEXT',
];

/**
 * N1 存量回填分档锚点：T18 migrateCasesToDomain 写 created_at 的时刻。
 *
 * 来历（Jerry 取证 2026-10-28）：生产 40 行 cases 中 30 行的 created_at 落在
 * **2026-09-10T12:16:02.8xx** 同一批——那是迁移函数执行的墙钟时刻，不是真实建案时刻
 * （反证：case 14 的文书早到 2026-06-23）。故该时刻及之前一律 `unknown`。
 *
 * 上界取「批内最后一毫秒 + 1s」的整秒串 `2026-09-10T12:16:03`，比较用串字典序。
 * ⚠ 比较边界：cases.created_at 有两种历史形态——ISO-Z（`new Date().toISOString()`，
 * 建案写路径）与 naive CST（`datetime('now')`，旧 DDL 默认值）。两者在**日期不同**时
 * 字典序 ≡ 时间序（前缀即日期）；同一日期内 `' '`(0x20) < `'T'`(0x54) 会让 naive 串
 * 偏小 ⇒ 落到 unknown。这是安全方向（宁缺勿谎），且同批行本就该是 unknown。
 * 改本值等于改存量判别口径，必须重新取证，不得凭印象调整。
 */
export const CASES_MIGRATION_BATCH_END = '2026-09-10T12:16:03';

/* ==========================================================================
 * M4（五切片② 工作台待办中心，2026-09-18）：todo 物化表。
 *
 * D6 不变量：**只承载**派生待办的 ignore/defer 状态覆盖行 + 手动待办实体；
 * 派生类待办不落库（todo:list 每次实时计算）。
 * 由 applyDomainSchema()（initDb 接线）幂等执行；读写唯一出处 src/db/caseDomain.ts
 * （任务书 §5.1 校准 2026-09-18：todoService.ts 撤销，域表 SQL 全部归位 caseDomain，
 *  纯逻辑在 src/db/todoRules.ts）。
 * ========================================================================== */

export const CREATE_TODO_TABLE = `
CREATE TABLE IF NOT EXISTS todo (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  todo_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,            -- doc_unlinked|doc_download_failed|rec_pending|rec_asr_failed|checklist_missing|hearing_soon|fee_payment_due|summons_unscheduled|court_pending|new_number_claim|manual（无 CHECK 约束，新增 kind 只改 todoRules.TODO_KINDS 单一出处）
  case_id INTEGER,               -- 可空（new_number_claim 无案）
  ref_kind TEXT, ref_id INTEGER, -- 源对象：document|recording|hearing|case_number|number|case（checklist_missing 源对象是案件本体）
  title TEXT NOT NULL,
  detail TEXT,
  due_at TEXT,
  source TEXT NOT NULL DEFAULT 'derived',   -- derived|manual
  status TEXT NOT NULL DEFAULT 'open',      -- open|done|dismissed|deferred
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT
)
`;

/** idx_todo_status：todo:list 覆盖行检索（status, kind）与 deferred 到期判定 */
export const TODO_INDEXES: string[] = [
  `CREATE INDEX IF NOT EXISTS idx_todo_status ON todo(status, kind)`,
];

/* ==========================================================================
 * ⑩c-1（2026-09-21 代办流程细化设计 §5.3 态 2，用户拍板 Q2）：court_numbers
 * 号码级法院绑定——与 party_contacts 同类的**号码级持久绑定**，主体从当事人换成法院
 * （诉讼服务号/承办法官/书记员座机等「这号是哪个法院的」身份）。
 *
 * 由 applyDomainSchema()（initDb 接线）幂等执行；读写唯一出处 src/db/caseDomain.ts
 * （domainGrepGuard 白名单不扩）。归一单一出处 db/partyContact.normalizePhoneNumber，
 * 本表只存归一后串（④ contact.normalized_number 同口径）。
 *
 * FK：`REFERENCES court(id)` 为默认 RESTRICT——本驱动 foreign_keys 默认 ON
 * （⑤ P0 修复已取证）；**现状全仓无 court 表删除路径**（saveCourt 只插/改、
 * 法院合并未实现），故 FK 暂无实际拦截面，留作未来删除路径的护栏：
 * court 行被绑号引用时欲删 ⇒ SQLITE_CONSTRAINT_FOREIGNKEY，绝不级联删绑定。
 * ========================================================================== */

export const CREATE_COURT_NUMBERS_TABLE = `
CREATE TABLE IF NOT EXISTS court_numbers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  court_id INTEGER NOT NULL REFERENCES court(id),
  normalized_number TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(court_id, normalized_number)
)
`;

/** idx_court_numbers_norm：case:numberIdentity / getCaseComms 法院窗按归一号反查 */
export const COURT_NUMBERS_INDEXES: string[] = [
  `CREATE INDEX IF NOT EXISTS idx_court_numbers_norm ON court_numbers(normalized_number)`,
];

/**
 * D14-1：court_numbers 扩展字段（法院部门电话）。
 *
 * 用户裁决：复用 court_numbers 表（不新建 court_phone 表），语义从「短信归案号码绑定」
 * 扩展为「法院号码绑定」（含部门电话）。
 *
 * 接线层需逐条 try/catch（列已存在时 SQLite 报 duplicate column，忽略即可）；
 * 实现在 domainMigration.applyDomainSchema()。
 */
export const COURT_NUMBERS_ADD_COLUMNS: string[] = [
  // 部门名称：如「立案庭」/「审判庭」/「执行局」/「财务室」
  `ALTER TABLE court_numbers ADD COLUMN department TEXT`,
  // 来源文书 ID（关联 court_documents.id）；NULL = 手动添加
  `ALTER TABLE court_numbers ADD COLUMN source_doc_id INTEGER`,
  // 置信度（0-1）：正则匹配 0.7，LLM 确认 0.9，手动添加 1.0
  `ALTER TABLE court_numbers ADD COLUMN confidence REAL`,
  // 是否已核实（0=未核实，1=已核实）
  `ALTER TABLE court_numbers ADD COLUMN verified INTEGER DEFAULT 0`,
  // 备注（人工标注）
  `ALTER TABLE court_numbers ADD COLUMN note TEXT`,
];

/* ==========================================================================
 * 性能索引（任务 C）：18 条读路径索引，覆盖通信/文书/开庭/附件/D15 反查。
 *
 * 由 initDb() 末尾（applyDomainSchema 之后）逐条幂等执行——顺序有意义：
 * case_court / court_numbers / party_membership / call_recordings 的
 * 列与表都要先由 ensureCallRecordingSchema + applyDomainSchema 落位。
 *
 * 为什么是这些列：
 *  - 通信三表读口一律 `ORDER BY time DESC, id DESC`（COMM_QUERY_ORDER 单一出处），
 *    故索引列序同口径写死，否则 SQLite 仍要建临时 B 树排序；
 *    `(number, time DESC, id DESC)` 覆盖「按号码取最近 N 条」的等值+时序双谓词。
 *  - court_documents 的 (case_number, content_hash, file_size) 三元组是入库去重
 *    与按案号分组的实际谓词形状（见 documentService.findDocumentByHash）。
 *  - D15 反查方向与既有索引相反：idx_case_court_case 按 case_id，
 *    idx_case_court_court 按 court_id 走「这法院有哪些案件」。
 *
 * ⚠ cases 上的索引（idx_cases_case_number）必须同时进 CASES_M1_INDEXES：
 *   升级路径里 cases 表被 DROP+RENAME 重建，索引随之消失。
 * ⚠ 大库首次建索引耗时 1–3s：本条在 initDb（窗口创建前）执行，
 *   若用户库极大，可后续挪到 runPostSchemaMigrations；当前实测可接受。
 * ========================================================================== */
export const PERF_INDEXES: string[] = [
  // 通信三表同构：等值+时序 与 纯时序 各一条
  `CREATE INDEX IF NOT EXISTS idx_sms_number_time ON sms(number, time DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_sms_time ON sms(time DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_sms_device ON sms(device_id)`,
  `CREATE INDEX IF NOT EXISTS idx_calls_number_time ON calls(number, time DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_calls_time ON calls(time DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_mms_number_time ON mms(number, time DESC, id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_mms_time ON mms(time DESC, id DESC)`,
  // 案号热列
  `CREATE INDEX IF NOT EXISTS idx_court_documents_case_number ON court_documents(case_number)`,
  `CREATE INDEX IF NOT EXISTS idx_court_documents_cn_hash ON court_documents(case_number, content_hash, file_size)`,
  `CREATE INDEX IF NOT EXISTS idx_court_documents_sms ON court_documents(sms_id)`,
  IDX_CASES_CASE_NUMBER,
  `CREATE INDEX IF NOT EXISTS idx_court_hearings_case_number ON court_hearings(case_number)`,
  `CREATE INDEX IF NOT EXISTS idx_court_hearings_time ON court_hearings(hearing_time)`,
  `CREATE INDEX IF NOT EXISTS idx_mms_attachments_mms ON mms_attachments(mms_id, id)`,
  `CREATE INDEX IF NOT EXISTS idx_cr_time ON call_recordings(call_start_ms DESC, id DESC)`,
  // D15 反向查询（按法院反查）
  `CREATE INDEX IF NOT EXISTS idx_case_court_court ON case_court(court_id, is_current)`,
  `CREATE INDEX IF NOT EXISTS idx_court_numbers_court ON court_numbers(court_id)`,
  `CREATE INDEX IF NOT EXISTS idx_party_membership_party ON party_membership(party_id)`,
];
