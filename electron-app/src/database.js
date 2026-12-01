import Database from 'better-sqlite3-multiple-ciphers';
import path from 'node:path';
import fs from 'node:fs';
import { app } from 'electron';
// 2026-09 文书卷宗能力：案件实体 / 文书分类学习服务（TypeScript，esbuild 直接编译）。
// 两模块仅依赖 node 内置、better-sqlite3（external）与纯分类器，不触发 WASM/electron 惰性路径。
import { migrateDocumentsToCases, normalizeCaseNumber } from './db/caseService';
// T18/M1 领域数据层（PRD v0.4 M1）：新表 DDL 与 cases 一次性重建在
// src/db/domainMigration.ts（可单测），此处只做接线；存量迁移挂 boot 后
// runPostSchemaMigrations（见下）。重建例外说明见 domainMigration 头注释与 CLAUDE.md 第 4 节。
import { applyDomainSchema, backfillSuggestionSuppression, migrateCasesToDomain } from './db/domainMigration';
// 性能索引（任务 C）：18 条读路径索引的 DDL 单一出处 = schema.ts 的 PERF_INDEXES，
// 此处只做幂等执行（必须在 ensureCallRecordingSchema + applyDomainSchema 之后，
// 索引列涉及 call_recordings / case_court / court_numbers / party_membership）。
import { PERF_INDEXES } from './db/schema.ts';
import { backfillDocumentHashesAndClassification, scheduleEnrichOnInsert, scheduleDocumentHash, findDocumentByHash, dedupCourtDocumentsByHash, backfillSmsDocCaseNumbers } from './db/documentService';
// 卡⑨（2026-09-20 夜终裁）：案件法院短信回填（启动自愈链第 6 块）；口径出处 src/db/courtBackfill.ts。
import { backfillCaseCourtsFromSms } from './db/courtBackfill';
// 卡⑥（2026-09-20）：入库哈希去重用的同步分块哈希（hashUtil 注释即为此用途预留）。
import { sha256FileSync } from './hashUtil';
// 通话录音（2026-09-11）：call_recordings 的 DDL 单一事实源在 src/db/schema.ts，此处只做幂等执行。
import { ensureCallRecordingSchema } from './db/callRecordingService';
// EC20 虚拟设备 P1-D1（2026-11-23）：ec20_devices / ec20_sms_outbox 新表与 calls
// 三列幂等 ALTER。DDL 单一出处 = src/ec20/schema.ts，此处只做接线；
// 表读写唯一出处 = src/ec20/store.ts（服务层不得散落 SQL）。
import { ensureEc20Schema } from './ec20/schema';
// 设备身份归一 T5b1：写入路径 canonical 两列与内容级孪生判定的纯函数事实源
// （零 IO，.js 直接 import .ts，esbuild 编译）。规则口径见
// src/deviceIdentity/writeCanonical.ts 与任务书 T5b1。
import { withCanonical, dedupeKey, sameBusinessRow } from './deviceIdentity/writeCanonical';
// T10 settings 单一出口：court_download_dir 解析收敛到 settingsService（零依赖模块，无循环）。
import { resolveCourtDownloadDir } from './settingsService';

// Case number pattern (案号), e.g. （2026）云2504民初1928号
// Used to derive case_number from file paths / document names
const CASE_NUMBER_PATTERN = /（\d{4}）[京津沪渝蒙晋冀辽吉黑苏浙皖闽赣鲁豫鄂湘粤桂琼川黔云滇藏陕甘宁青新]\d{4}[民行刑执][初终申再撤赔恢保异]{0,2}\d+号/;

function extractCaseNumber(text) {
  if (!text) return '';
  const m = String(text).match(CASE_NUMBER_PATTERN);
  return m ? m[0] : '';
}

// T13 ④a 通信读排序**唯一出处**（任务书《开发任务书-通信组-M3.md》§3.3）：
// 新 query 族（querySms/queryCalls/queryMms）与旧读通道 getMms/
// getSmsByNumber/searchSms 一律引用本常量。getMms 由 `id DESC`
// 改为本口径是 H 裁决的 B2 行为变更（iOS 导入/批量回填后时间序才正确），
// vitest 用「id 序 ≠ time 序」样本钉死防回退（任务书 §8.10）。
// ④ parity 收口（2026-09-19）：旧通道 getCalls/getCallsCount/getMmsCount 三层删净、
// 同名 database 函数一并删除（call:query / mms 计数唯一读口=query 族）。
// 不适用：getSmsGroups 的 pin 优先排序（不同语义，§3.3 明示不套）；
// by-device 族与 getSms（④a 终裁后 getSms 通道已删，函数仅 importer.test 消费，不动）。
const COMM_QUERY_ORDER = 'time DESC, id DESC';

// Database file path
const DB_FILE = path.join(app.getPath('userData'), 'android_monitor.db');

/**
 * Initialize database and create tables
 */
function initDb() {
  const db = new Database(DB_FILE);

  // 建表/ALTER 也可能与设备轮询写并发；默认 busy timeout 为 0 会直接抛 SQLITE_BUSY
  db.pragma('busy_timeout = 5000');
  
  // Enable WAL mode for better concurrency
  db.pragma('journal_mode = WAL');
  
  // Create calls table
  db.exec(`
    CREATE TABLE IF NOT EXISTS calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      time TEXT,
      direction TEXT,
      number TEXT,
      duration TEXT,
      device_id TEXT,
      recording_file TEXT
    )
  `);
  
  // Create sms table
  db.exec(`
    CREATE TABLE IF NOT EXISTS sms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      time TEXT,
      direction TEXT,
      number TEXT,
      content TEXT,
      device_id TEXT
    )
  `);

  // Create sms_pins table (置顶的短信号码)
  db.exec(`
    CREATE TABLE IF NOT EXISTS sms_pins (
      number TEXT PRIMARY KEY,
      pinned_at TEXT DEFAULT (datetime('now'))
    )
  `);
  
  // Create settings table
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    )
  `);
  
  // Create sms_forward_rules table
  db.exec(`
    CREATE TABLE IF NOT EXISTS sms_forward_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_serial TEXT,
      sender_number TEXT,
      wecom_agentid TEXT,
      wecom_secret TEXT,
      wecom_name TEXT,
      wecom_corpid TEXT,
      wecom_users TEXT
    )
  `);
  
  // Create mms table
  db.exec(`
    CREATE TABLE IF NOT EXISTS mms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      time TEXT,
      direction TEXT,
      number TEXT,
      subject TEXT,
      content TEXT,
      attachment_count INTEGER DEFAULT 0,
      device_id TEXT
    )
  `);

  // Create mms_attachments table
  db.exec(`
    CREATE TABLE IF NOT EXISTS mms_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mms_id INTEGER,
      part_id TEXT,
      content_type TEXT,
      filename TEXT,
      filepath TEXT,
      file_size INTEGER DEFAULT 0
    )
  `);

  // Create device_names table
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_names (
      serial TEXT PRIMARY KEY,
      display_name TEXT
    )
  `);

  // Create ios_devices table (iPhone MobileSync backups)
  db.exec(`
    CREATE TABLE IF NOT EXISTS ios_devices (
      udid TEXT PRIMARY KEY,
      ios_version TEXT,
      device_name TEXT,
      backup_dir TEXT,
      first_import_at TEXT,
      last_import_at TEXT,
      last_sms_count INTEGER,
      last_call_count INTEGER
    )
  `);

  // Create court_documents table
  db.exec(`
    CREATE TABLE IF NOT EXISTS court_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sms_id INTEGER,
      original_url TEXT,
      document_name TEXT,
      file_path TEXT,
      file_size INTEGER DEFAULT 0,
      download_time TEXT,
      status TEXT DEFAULT 'completed'
    )
  `);

  // Create court_hearings table (开庭日历)
  db.exec(`
    CREATE TABLE IF NOT EXISTS court_hearings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      court_name TEXT NOT NULL,
      case_number TEXT NOT NULL,
      hearing_time TEXT NOT NULL,
      hearing_location TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      source_type TEXT DEFAULT 'manual',
      source_sms_id INTEGER,
      source_pdf_path TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )
  `);

  // Migration: Add columns if they don't exist
  try {
    db.exec('ALTER TABLE calls ADD COLUMN device_id TEXT');
  } catch (e) {
    // Column already exists
  }

  try {
    db.exec('ALTER TABLE calls ADD COLUMN recording_file TEXT');
  } catch (e) {
    // Column already exists
  }

  try {
    db.exec('ALTER TABLE sms ADD COLUMN device_id TEXT');
  } catch (e) {
    // Column already exists
  }

  // Migration: Add android_id columns for reliable dedup (historical sync)
  try {
    db.exec('ALTER TABLE calls ADD COLUMN android_id TEXT');
  } catch (e) {
    // Column already exists
  }
  try {
    db.exec('ALTER TABLE sms ADD COLUMN android_id TEXT');
  } catch (e) {
    // Column already exists
  }
  try {
    db.exec('ALTER TABLE mms ADD COLUMN android_id TEXT');
  } catch (e) {
    // Column already exists
  }

  // Migration: Add case_number column to court_documents
  try {
    db.exec('ALTER TABLE court_documents ADD COLUMN case_number TEXT');
  } catch (e) {
    // Column already exists
  }

  // Migration: Add source_type column to court_documents (sms / manual_upload / test_download / batch_download)
  try {
    db.exec("ALTER TABLE court_documents ADD COLUMN source_type TEXT DEFAULT 'sms'");
  } catch (e) {
    // Column already exists
  }
  // Backfill: existing rows.
  //   - sms_id NOT NULL          → 'sms' (came from the auto-downloader)
  //   - sms_id NULL + original_url containing zxfw.court.gov.cn → 'test_download'
  //   - sms_id NULL + original_url containing extractCourtUrls result → 'batch_download'
  //   - sms_id NULL + no URL at all                         → 'manual_upload' (new module, shouldn't exist yet but be safe)
  try {
    db.exec("UPDATE court_documents SET source_type = 'sms' WHERE source_type IS NULL AND sms_id IS NOT NULL");
    db.exec("UPDATE court_documents SET source_type = 'test_download' WHERE source_type IS NULL AND sms_id IS NULL AND (original_url LIKE '%zxfw.court.gov.cn%' OR original_url LIKE '%court.gov.cn%')");
    // The batch-download and test-download paths both use the same URL pattern;
    // we can't perfectly disambiguate historical records, so the conservative
    // choice is to leave them as 'test_download' (the more common case).
    db.exec("UPDATE court_documents SET source_type = 'manual_upload' WHERE source_type IS NULL AND sms_id IS NULL AND (original_url IS NULL OR original_url = '')");
  } catch (e) {
    // ignore
  }

  // Index for fast source-type filtering
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_court_documents_source ON court_documents(source_type)
  `);

  // Backfill case_number for existing court documents (derived from file path / document name / url)
  const backfillDocs = db.prepare(
    "SELECT id, file_path, document_name, original_url FROM court_documents WHERE case_number IS NULL OR case_number = ''"
  ).all();
  if (backfillDocs.length > 0) {
    const updCase = db.prepare('UPDATE court_documents SET case_number = ? WHERE id = ?');
    const tx = db.transaction((rows) => {
      for (const doc of rows) {
        const caseNumber = extractCaseNumber(
          `${doc.file_path || ''} ${doc.document_name || ''} ${doc.original_url || ''}`
        );
        if (caseNumber) updCase.run(caseNumber, doc.id);
      }
    });
    tx(backfillDocs);
    console.log(`[DB] Backfilled case_number for ${backfillDocs.length} court document(s)`);
  }

  // Unique indexes for android_id + device_id dedup（旧写入路径专用）。
  // T5b1（决策 E）：这三个旧索引在下方 T5a 列就位后被 DROP 并就地重建为
  // “只管 legacy 行”的部分唯一索引（索引名保持不变），故此处不再创建——
  // 旧库升级与全新建库统一走下方迁移块。

  // ==========================================================================
  // 2026-09 文书卷宗能力迁移（幂等，与 src/db/schema.ts 等价；详见
  // docs/开发任务书-文书卷宗.md §1.1）。不删除/不重定义任何旧表。
  // ==========================================================================

  // 1) 新表：cases 案件实体、archive_rules 分类学习规则
  db.exec(`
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
  `);
  db.exec(`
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
  `);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_cases_status ON cases(status)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_cases_next_hearing ON cases(next_hearing_at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_archive_rules_scope_kw ON archive_rules(scope, keyword)`);

  // 2) court_documents 新增分类列（SQLite 无 ADD COLUMN IF NOT EXISTS，逐条 try/catch）
  const newDocColumns = [
    'doc_type TEXT',
    'doc_title TEXT',
    'archive_item TEXT',
    'content_hash TEXT',
    "sort_order INTEGER NOT NULL DEFAULT 0",
    "classifier_src TEXT NOT NULL DEFAULT 'builtin'",
    'case_id INTEGER',
    'fee_deadline TEXT',
    'fee_amount TEXT',
  ];
  for (const colDef of newDocColumns) {
    try {
      db.exec(`ALTER TABLE court_documents ADD COLUMN ${colDef}`);
    } catch (e) {
      // 只吐“列已存在”，其余错误（如 SQLITE_BUSY / 磁盘满）必须冒出来，
      // 否则可能静默进入“表结构与代码不一致”的半迁移状态。
      if (!/duplicate column name|already exists/i.test(e.message || '')) throw e;
    }
  }
  for (const idxSql of [
    `CREATE INDEX IF NOT EXISTS idx_court_documents_hash ON court_documents(content_hash)`,
    `CREATE INDEX IF NOT EXISTS idx_court_documents_case ON court_documents(case_id)`,
    `CREATE INDEX IF NOT EXISTS idx_court_documents_archive_item ON court_documents(archive_item)`,
  ]) {
    try {
      db.exec(idxSql);
    } catch (e) {
      // 索引缺失只影响性能，不阻断启动，但必须留痕
      console.error('[DB] index creation failed:', idxSql, e && e.message);
    }
  }

  // 2b) 2026-10-20 缴费金额修复：旧正则最左匹配命中「其他诉讼费0元」而非「合计244元」，
  // 存量 fee_amount='0元' 记录是错误提取。置 NULL 让 scheduleFeeExtraction 重新提取。
  // 幂等：无匹配行时 UPDATE 是 no-op。
  try {
    db.exec("UPDATE court_documents SET fee_deadline = NULL, fee_amount = NULL WHERE fee_amount = '0元'");
  } catch (e) {
    // 迁移失败不阻断启动（court_documents 表可能因其他原因不可用，但不应阻止应用加载）
    console.error('[DB] fee_amount=0元 reset migration failed:', e && e.message);
  }

  // 3) 通话录音（2026-09-11）：建表 + 索引。DDL 由 src/db/schema.ts 单一提供，本文件不再
  //    重复一份建表语句，避免两处结构漂移。失败直接抛：宁可走已有的“启动失败”弹窗，
  //    也不让录音功能静默半失效（表不存在时所有查询都会报错）。
  ensureCallRecordingSchema(db);

  // ==========================================================================
  // 2026-09-14 物理设备身份归一（T2，依据设计方案 §4.1/§4.2/§9）：
  // devices 物理设备 / device_transports 通道 / device_sync_state 同步水位。
  // 只追加新表，不删改任何旧表旧列旧索引（device_names、sync_completed_*
  // 旧 KV 保留一个发布周期只读）。数据访问全部走
  // src/deviceIdentity/deviceRepository.ts，本文件只放 DDL。
  // ==========================================================================
  db.exec(`
    CREATE TABLE IF NOT EXISTS devices (
      canonical_id      TEXT PRIMARY KEY,
      display_name      TEXT,
      own_number        TEXT,
      own_number2       TEXT,
      identity_source   TEXT,
      confidence        TEXT,
      fingerprint_json  TEXT,
      identity_epoch    INTEGER NOT NULL DEFAULT 0,
      route_preference  TEXT NOT NULL DEFAULT 'usb-first',
      created_at        TEXT,
      updated_at        TEXT,
      last_seen_at      TEXT
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_transports (
      transport_serial  TEXT PRIMARY KEY,
      canonical_id      TEXT NOT NULL,
      kind              TEXT,
      endpoint          TEXT,
      state             TEXT,
      first_seen_at     TEXT,
      last_seen_at      TEXT
    )
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_device_transports_canonical
      ON device_transports(canonical_id)
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_sync_state (
      canonical_id      TEXT NOT NULL,
      data_type         TEXT NOT NULL,
      last_android_id   INTEGER,
      last_tick_at      TEXT,
      completed_at      TEXT,
      PRIMARY KEY (canonical_id, data_type)
    )
  `);
  // T7a-sync-cursor：date 水位列（epoch ms）——手动「同步历史」按
  // date > 游标-重叠窗 增量拉取；写位与「只进不退」合并语义的唯一出处在
  // deviceRepository.upsertSyncState / syncWatermark.recordSyncCompletion。
  // 幂等 ALTER（只吞 duplicate column，真错误照抛），与 T5A_ADD_COLUMNS 同模式。
  try {
    db.exec('ALTER TABLE device_sync_state ADD COLUMN last_max_date INTEGER');
  } catch (e) {
    if (!/duplicate column name|already exists/i.test(e.message || '')) throw e;
  }
  // 2026-12-01 法院签收回执 v2（A1）：devices.own_number2（双卡副号）。
  // 幂等 ALTER（只吞 duplicate column，真错误照抛），与 T5A_ADD_COLUMNS 同模式；
  // 写面唯一出处 = deviceRepository.setOwnNumbers（回填只写主号 own_number）。
  try {
    db.exec('ALTER TABLE devices ADD COLUMN own_number2 TEXT');
  } catch (e) {
    if (!/duplicate column name|already exists/i.test(e.message || '')) throw e;
  }

  // ==========================================================================
  // 2026-09-16 T11-A：mDNS FQDN 尾点存量清理（真机 SM-G9880 实证：部分 adb 把
  // 无线 transport 列成 `adb-…_adb-tls-connect._tcp.` 带 DNS 根点形态，曾被
  // 持久化成 unknown 通道行且与无尾点同名服务字符串不等，同址合并失效）。
  // 解析层归一见 src/deviceIdentity/identity.ts normalizeTransportSerial（唯一
  // 出处）；这里只清存量脏行。幂等迁移：库干净时三条语句命中 0 行，可反复执行；
  // 不删表不重定义。transport_serial 是主键，顺序保证 UPDATE 不撞约束：
  //  1) 剥点后同名行已存在 → DELETE 尾点行（保留规范名行）；
  //  2) 否则 UPDATE 原地剥掉末尾一个根点；
  //  3) 尾点存续期间 kind 被记成 unknown/NULL 的规范 connect 名行补正为
  //     wifi-mdns（upsertTransport 冲突时不改 kind，不补 UI 仍显示"未知通道"）。
  // LIKE 里 `_` 是通配符，用 ESCAPE '!' 逐字面化，绝不误伤别的形态。
  // ==========================================================================
  {
    const dottedConnect = '%.!_adb-tls-connect.!_tcp.';
    const dottedPairing = '%.!_adb-tls-pairing.!_tcp.';
    const isDottedRootForm =
      `(transport_serial LIKE '${dottedConnect}' ESCAPE '!' OR transport_serial LIKE '${dottedPairing}' ESCAPE '!')`;
    const t11a = db.transaction(() => {
      // 子查询里必须显式限定外层 device_transports.transport_serial：
      // 裸列名会优先解析到子查询自身（别名 keep），条件恒假，删除永不生效。
      db.prepare(
        `DELETE FROM device_transports
         WHERE ${isDottedRootForm}
           AND EXISTS (
             SELECT 1 FROM device_transports keep
             WHERE keep.transport_serial = substr(
               device_transports.transport_serial,
               1, length(device_transports.transport_serial) - 1
             )
           )`
      ).run();
      db.prepare(
        `UPDATE device_transports
         SET transport_serial = substr(transport_serial, 1, length(transport_serial) - 1)
         WHERE ${isDottedRootForm}`
      ).run();
      db.prepare(
        `UPDATE device_transports
         SET kind = 'wifi-mdns'
         WHERE (kind IS NULL OR kind = 'unknown')
           AND transport_serial LIKE 'adb-%.!_adb-tls-connect.!_tcp' ESCAPE '!'`
      ).run();
    });
    t11a();
  }

  // ==========================================================================
  // 2026-09-16 T11-B1：device_names 存量名字种子回填 devices.display_name
  //（用户拍板：别名唯一真源 = devices.display_name，默认兜底 = 型号名；
  // 旧表保留只读 + setDeviceAlias 的 iOS udid 兜底写，读侧统一 T9a 收敛）。
  // 关联路径：device_names.serial → device_transports.transport_serial →
  // canonical_id → devices。幂等守卫：仅 display_name IS NULL 才回填，
  // 绝不覆盖用户已显式设置的别名；纯空白名不算名。不删旧表不改旧表结构。
  // ⚠ 边界（T11-R1）：本迁移每次启动都跑 ⇒ canonical 侧改名/“恢复默认”必须
  // 走 deviceRepository.applyDisplayNameCanonical（`device:setDisplayName` IPC 与
  // setDeviceAlias 的 mapped 分支共用它）——成功后同步删除该 canonical 名下的
  // device_names 旧行才不回灌。直接调 deviceRepository.setDisplayName(null)
  // 只清列、不清旧表，旧别名会在下次启动复活（后来者勿绕开该组合）。
  // ==========================================================================
  {
    const t11b1 = db.transaction(() => {
      db.prepare(
        `UPDATE devices
         SET display_name = (
           SELECT TRIM(dn.display_name)
           FROM device_names dn
           JOIN device_transports dt ON dt.transport_serial = dn.serial
           WHERE dt.canonical_id = devices.canonical_id
             AND dn.display_name IS NOT NULL AND TRIM(dn.display_name) <> ''
           LIMIT 1
         ),
         updated_at = ?
         WHERE display_name IS NULL
           AND EXISTS (
             SELECT 1 FROM device_names dn
             JOIN device_transports dt ON dt.transport_serial = dn.serial
             WHERE dt.canonical_id = devices.canonical_id
               AND dn.display_name IS NOT NULL AND TRIM(dn.display_name) <> ''
           )`
      ).run(new Date().toISOString());
    });
    t11b1();
  }

  // ==========================================================================
  // 2026-09-15 物理设备身份归一 T5a（任务书 T5 / 设计方案 §4.2 / P2 架构拍板）：
  // 业务表加列 + 部分唯一索引。只追加 schema，本轮**不**改任何写入路径
  // （deviceMonitor/syncManager/database 的 add* 函数仍写旧列，新列靠
  // DEFAULT 0/NULL 兜底）。
  //   - calls/sms/mms 冗余 physical_device_id + identity_epoch：去重键
  //     (physical_device_id, identity_epoch, android_id) 自包含、免 join；
  //     恢复出厂后安卓 _id 从 1 重来，epoch 隔离不撞历史行。
  //   - call_recordings 只加 physical_device_id（不加 epoch）：录音行经
  //     call_id 关联话单，纪元隔离在话单侧一处完成；其列定义放在 DDL
  //     单一事实源 src/db/schema.ts 的 CALL_RECORDINGS_ADD_COLUMNS，
  //     由 ensureCallRecordingSchema(db)（上方已调用）幂等执行。
  //   - sms_forward_rules 加 canonical_id（T6 才接线，device_serial 保留）。
  // 旧索引 idx_{calls,sms,mms}_android_id：T5b1（主代理决策 E，对 D4 的受控修订）
  // 由全表唯一索引就地收窄为“只管 legacy 行”的部分唯一索引，索引名保持不变。
  // ==========================================================================

  // SQLite 无 ADD COLUMN IF NOT EXISTS：逐条 ALTER + 只吞 duplicate
  // （沿用 court_documents / CALL_RECORDINGS_ADD_COLUMNS 模式；
  // SQLITE_BUSY/磁盘满等真错误必须冒出来，不允许静默半迁移）。
  const T5A_ADD_COLUMNS = [
    'ALTER TABLE calls ADD COLUMN physical_device_id TEXT',
    'ALTER TABLE calls ADD COLUMN identity_epoch INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE sms ADD COLUMN physical_device_id TEXT',
    'ALTER TABLE sms ADD COLUMN identity_epoch INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE mms ADD COLUMN physical_device_id TEXT',
    'ALTER TABLE mms ADD COLUMN identity_epoch INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE sms_forward_rules ADD COLUMN canonical_id TEXT',
  ];
  for (const sql of T5A_ADD_COLUMNS) {
    try {
      db.exec(sql);
    } catch (e) {
      if (!/duplicate column name|already exists/i.test(e.message || '')) throw e;
    }
  }

  // T5b1 决策 E：旧唯一索引 (android_id, device_id) 会拦截恢复出厂场景
  // （同 device_id、同 android_id、epoch 0 vs 1 的两行 canonical）。DROP 后
  // 用原名重建为部分唯一索引——保护面收窄到 physical_device_id IS NULL 的
  // legacy 写入路径；canonical 行只受下方 idx_<t>_phys_dedup 约束。
  // 必须放在 T5A_ADD_COLUMNS 之后（WHERE 引用 physical_device_id）；
  // DROP + CREATE 对全新建库同样幂等（IF EXISTS / IF NOT EXISTS）。
  const T5B1_LEGACY_INDEXES = [
    ['idx_calls_android_id', 'calls'],
    ['idx_sms_android_id', 'sms'],
    ['idx_mms_android_id', 'mms'],
  ];
  const indexSqlStmt = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type='index' AND name = ?"
  );
  for (const [indexName, table] of T5B1_LEGACY_INDEXES) {
    // 只在“索引不存在”或“仍是 D4 全表旧形态”时重建；已是部分索引则跳过，
    // 避免每次启动全表重建（生产库 calls/sms 各近两千行，且徒增 WAL 抖动）。
    const existing = indexSqlStmt.get(indexName);
    const existingSql = existing && existing.sql ? existing.sql : '';
    if (/physical_device_id IS NULL/i.test(existingSql)) continue;
    db.exec(`DROP INDEX IF EXISTS ${indexName}`);
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS ${indexName} ON ${table}(android_id, device_id)
      WHERE android_id IS NOT NULL AND physical_device_id IS NULL
    `);
  }

  // 部分唯一索引：只约束“已归一 + 有安卓侧 _id”的行。
  //  WHERE android_id IS NOT NULL AND physical_device_id IS NOT NULL 保证：
  //   - 老数据 / 尚未拿到映射的裸写行（两列皆空）完全不进索引，升级零撞键；
  //   - 不同 physical_device_id 各自独立 _id 空间（两台机同 _id 不冲突）；
  //   - 同机 epoch 0 vs 1（恢复出厂）互不冲突。
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_calls_phys_dedup
      ON calls(physical_device_id, identity_epoch, android_id)
      WHERE android_id IS NOT NULL AND physical_device_id IS NOT NULL
  `);
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sms_phys_dedup
      ON sms(physical_device_id, identity_epoch, android_id)
      WHERE android_id IS NOT NULL AND physical_device_id IS NOT NULL
  `);
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mms_phys_dedup
      ON mms(physical_device_id, identity_epoch, android_id)
      WHERE android_id IS NOT NULL AND physical_device_id IS NOT NULL
  `);

  // ==========================================================================
  // 2026-09-17 T18/M1 领域数据层（PRD v0.4 M1，任务书 docs/开发任务书-领域数据层-M1.md）：
  // 13 张领域新表（party/party_alias/party_membership/agent_representation/
  // contact/party_contacts/case_number/court/court_alias/case_court/
  // link_suggestion/merge_log/related_case）幂等建表，
  // court_documents/court_hearings 追加 case_number_id 列（幂等 ALTER），
  // 以及 cases 表一次性重建（PRD D7 唯一例外：case_number 去 NOT NULL/UNIQUE +
  // our_role/cause/subject_amount/current_stage 四新列）。
  // 检测幂等：sqlite_master 里 cases 的 CREATE 仍含 UNIQUE 才重建，重跑 = no-op；
  // 行数校验不等则事务回滚抛错。实现与例外注释在 src/db/domainMigration.ts。
  // M1 对旧界面不可见：不新增 IPC，旧 cases 读取路径行为不变。
  // ==========================================================================
  applyDomainSchema(db);

  // 修复卡 C-2（2026-09-22）：「规则建议忽略空操作」bug 的遗留态一次性幂等回填——
  // 同 subject 与 dismissed 并存的遗留 open 行翻回 dismissed（恢复用户最近一次
  // 显式意图，零误伤论证与幂等语义见 domainMigration.backfillSuggestionSuppression）。
  // 紧随 applyDomainSchema：同连接、link_suggestion 表已就位；每 boot 跑，首跑后恒 0 行。
  const suggestionLegacyRows = backfillSuggestionSuppression(db);
  if (suggestionLegacyRows > 0) {
    console.log(`[DB] 建议忽略遗留态回填：${suggestionLegacyRows} 行 open 翻为 dismissed`);
  }

  // ==========================================================================
  // 2026-11-23 EC20 虚拟设备 P1-D1：ec20_devices / ec20_sms_outbox 新表 +
  // calls 的 call_status / call_end_ms / joined_mid_call 三列（幂等 ALTER）。
  // 只追加：不重建 calls、不修改/删除既有表与行、不新增 marker 表；重跑 no-op。
  // DDL 单一出处 = src/ec20/schema.ts（ensureEc20Schema）；读写单口 = src/ec20/store.ts。
  // ==========================================================================
  ensureEc20Schema(db);

  // 注意：耗时的存量迁移（读文件算哈希）不在这里跑，由主进程在窗口创建后
  // 调用 runPostSchemaMigrations()，避免老库升级后首次启动“双击没反应”。

  // ==========================================================================
  // 性能索引（任务 C）：18 条读路径索引，DDL 单一出处 = src/db/schema.ts 的 PERF_INDEXES。
  // 位置必须在 applyDomainSchema 之后：索引列涉及 call_recordings（ensureCallRecordingSchema）、
  // case_court / court_numbers / party_membership（applyDomainSchema），此前这些表/列才落位。
  // 幂等：全部 IF NOT EXISTS，已建库每次启动只付一次 sqlite_master 查询的代价。
  //
  // 失败纪律：索引只影响性能、不阻断启动，单条失败记日志继续（与上方 court_documents
  // 索引块同口径）。但**必须**在最后做一次齐全性核对——只记日志不核对时，
  // 「某条一直失败」与「某条一直成功」在启动日志之外完全不可区分（静默降级）。
  // 单条重试一次：大库首次建索引可能与设备轮询写并发偶发 SQLITE_BUSY（本连接有
  // busy_timeout 5s，重试只兜「超时后仍失败」的抖动态）。
  // ==========================================================================
  const indexExistsStmt = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='index' AND name = ?"
  );
  for (const sql of PERF_INDEXES) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        db.exec(sql);
        break;
      } catch (e) {
        if (attempt === 1) {
          console.error('[DB] perf index creation failed:', sql, e && e.message);
        }
      }
    }
  }
  // 齐全性核对独立于上面的错误分支：错误被吞、索引却也没建成的情形必须可见。
  const missingIndexes = PERF_INDEXES.map(
    (sql) => (/CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+(\w+)/i.exec(sql) || [])[1]
  ).filter((name) => name && !indexExistsStmt.get(name));
  if (missingIndexes.length > 0) {
    console.warn(
      `[DB] 性能索引缺失 ${missingIndexes.length}/${PERF_INDEXES.length}：${missingIndexes.join(', ')}`
    );
  }

  db.close();
  console.log('Database initialized:', DB_FILE);
}

/**
 * 存量数据迁移（重 IO，必须在窗口创建后调）：
 *  a. 从 court_documents.case_number 生成/关联 cases（含案号归一与分裂案件合并）；
 *  b. 回填 content_hash 与内置分类；
 *  c. 存量文书哈希去重（卡⑥，须在 b 之后：哈希补齐才能判重）。
 * 可重入；完成与否在 settings 落标记，便于诊断。
 */
async function runPostSchemaMigrations() {
  const report = {
    casesCreated: 0,
    docsLinked: 0,
    normalized: 0,
    mergedCases: 0,
    hashed: 0,
    classified: 0,
    dedupGroups: 0,
    dedupRemoved: 0,
    errors: [],
  };
  try {
    const caseMigration = migrateDocumentsToCases();
    Object.assign(report, caseMigration);
    console.log(
      `[DB] cases migration: ${caseMigration.casesCreated} created, ${caseMigration.docsLinked} linked, ${caseMigration.normalized} normalized, ${caseMigration.mergedCases} merged`
    );
  } catch (e) {
    report.errors.push('cases migration: ' + (e && e.message ? e.message : String(e)));
    console.error('[DB] cases migration failed:', e && e.message ? e.message : e);
  }
  // T18/M1 领域迁移：旧 cases 行 → case_number/party/membership/court/case_court
  // + 回填 case_number_id。必须在 migrateDocumentsToCases 之后（案件行先合并归一）。
  // 幂等可重跑；单行脏数据只计数不炸整体。
  try {
    const domain = migrateCasesToDomain();
    report.domainMigration = domain;
    if (domain.failed > 0 && domain.errors.length > 0) {
      console.warn('[DB] 领域迁移单行失败 ' + domain.failed + ' 条:', domain.errors.slice(0, 5));
    }
    console.log(
      `[DB] domain migration: ${domain.caseNumbersCreated} case_number, ${domain.partiesCreated} party (reuse ${domain.partiesReused}), ${domain.membershipsCreated} membership, ${domain.courtsCreated} court, ${domain.caseCourtsCreated} case_court, backfill doc/hearing ${domain.docBackfilled}/${domain.hearingBackfilled}, failed ${domain.failed}`
    );
  } catch (e) {
    report.errors.push('domain migration: ' + (e && e.message ? e.message : String(e)));
    console.error('[DB] domain migration failed:', e && e.message ? e.message : e);
  }
  try {
    // 回填现在是异步分片任务：不阻塞主进程事件循环
    const backfill = await backfillDocumentHashesAndClassification();
    report.hashed = backfill.hashed;
    report.classified = backfill.classified;
    console.log(
      `[DB] document backfill: ${backfill.hashed} hashed, ${backfill.classified} classified`
    );
    setSetting('doc_backfill_last_run', new Date().toISOString());
  } catch (e) {
    report.errors.push('document backfill: ' + (e && e.message ? e.message : String(e)));
    console.error('[DB] document backfill failed:', e && e.message ? e.message : e);
  }
  // 卡⑥（2026-09-20 裁决 E）：存量文书哈希去重——同（规范 case_number, content_hash）
  // 双非空分组保 MIN(id)、删其余行；保留行分类为空时从被删兄弟行回填五字段。
  // **只删库行，绝不删磁盘文件**（用户证据目录，自动删文件越权）。
  // 每启动执行（幂等自愈、无 settings 标志）；必须在 backfill 之后（哈希先补齐才能判重）。
  try {
    const dedup = dedupCourtDocumentsByHash();
    report.dedupGroups = dedup.groups;
    report.dedupRemoved = dedup.removed;
    if (dedup.removed > 0) {
      console.log('[DB] 文书哈希去重：清理 ' + dedup.removed + ' 行（' + dedup.groups + ' 组）');
    }
  } catch (e) {
    report.errors.push('document dedup: ' + (e && e.message ? e.message : String(e)));
    console.error('[DB] document dedup failed:', e && e.message ? e.message : e);
  }
  // 卡⑧（2026-09-20 裁决 E）：案号继承存量回填——case_id IS NULL 的文书按批
  // （sms_id 分组/单文档组）抽取，批内案号集唯一 ⇒ UPDATE case_number(若空)+case_id
  // （经 upsertCaseOnDb，与入库富化同一语义）。**只改库行、不碰文件、无 DELETE**；
  // 每启动执行（幂等自愈，只触未归案行，二跑 linked=0）。须在 ⑥ dedup 之后：
  // 重复行先收敛，继承结果不复发。口径出处：src/db/batchCaseNumber.ts。
  try {
    const inherit = backfillSmsDocCaseNumbers();
    report.caseNumberInheritance = inherit;
    if (inherit.linked > 0) {
      console.log(
        `[DB] 案号继承回填: 关联 ${inherit.linked} 行（${inherit.batches} 批）/ 歧义跳过 ${inherit.ambiguousSkipped} 行 / 无案号来源 ${inherit.noSource} 行`
      );
    }
  } catch (e) {
    report.errors.push('case number inheritance backfill: ' + (e && e.message ? e.message : String(e)));
    console.error('[DB] case number inheritance backfill failed:', e && e.message ? e.message : e);
  }
  // 卡⑨（2026-09-20 夜终裁 + 裁决 C-⑨）：案件法院两级回填——只补「案号法院与
  // 案件法院双无」的案件（交集谓词，保护手动/legacy/代字三类既有法院设置）：
  // 一级=主案号代字精确匹配 court.standard_code（确定性，恒 ≤1 命中，
  // source='case-number'，补 ⑦ 导入前写空的历史欠账）；一级未命中才走
  // 二级=关联短信（court_documents 的 DISTINCT sms_id）正文宽松抽取法院名 →
  // 严格解析**只连既有 court 行（绝不造行）**→ 案件级恰 1 个 distinct 才写
  // 域三连（source='sms-backfill'，禁直写 cases.court_name）。每启动执行
  // （幂等自愈，二跑 updated=0）；须在第 5 块⑧归案之后——先归案再补法院。
  // 日志每次启动恒打一行（§2-G 终裁：复测自证，二跑 N=0 属预期）。
  // 口径出处：src/db/courtBackfill.ts。
  try {
    const courtBackfill = backfillCaseCourtsFromSms();
    report.caseCourtBackfill = courtBackfill;
    console.log(
      `[DB] 法院回填: 关联 ${courtBackfill.updated} 案（代字 ${courtBackfill.updatedByCode} / 短信 ${courtBackfill.updatedBySms}；扫描 ${courtBackfill.casesScanned} 案 / 歧义跳过 ${courtBackfill.ambiguous} / 无来源 ${courtBackfill.noSource} / 未匹配候选 ${courtBackfill.unmatchedCandidates}）`
    );
  } catch (e) {
    report.errors.push('case court backfill: ' + (e && e.message ? e.message : String(e)));
    console.error('[DB] case court backfill failed:', e && e.message ? e.message : e);
  }
  // 2026-12-01 法院签收回执卡：devices.own_number 启动回填（幂等）。
  // 遍历旧 device_names：display_name 通过手机号形态校验（looksLikeMobile）且
  // 对应 canonical 的 own_number 为空 ⇒ 回填（三星 15580082668 由此进入设备库）。
  // 只填空值，绝不覆盖用户配置；首跑后恒 0 行。放在窗口创建后的本函数（非 initDb 重 IO 段）。
  try {
    const { backfillOwnNumbersFromDisplayNames } = await import('./deviceIdentity/deviceRepository');
    const ownNumbersBackfilled = backfillOwnNumbersFromDisplayNames();
    report.ownNumbersBackfilled = ownNumbersBackfilled;
    if (ownNumbersBackfilled > 0) {
      console.log(`[DB] own_number 回填：${ownNumbersBackfilled} 台（来源设备别名里的手机号）`);
    }
  } catch (e) {
    report.errors.push('own number backfill: ' + (e && e.message ? e.message : String(e)));
    console.error('[DB] own number backfill failed:', e && e.message ? e.message : e);
  }
  return report;
}

/**
 * Get database connection
 */
function getDb() {
  const db = new Database(DB_FILE);
  // WAL 下写写冲突仍可能 SQLITE_BUSY；better-sqlite3 默认 busy timeout 为 0（不重试），
  // 而设备轮询会与本模块并发写，必须给一个合理的等待窗口。
  db.pragma('busy_timeout = 5000');
  return db;
}

// ============================================================================
// T5b1：canonical 写入去重（calls/sms/mms 六个 add* 函数的唯一事实源）。
// 兼容契约：调用方（deviceMonitor/syncManager，T5b2 才改）不传
// physical_device_id 时，六个函数走**完全旧逻辑**（旧 (android_id,device_id)
// 索引 + 旧 device_id 内容 fallback），新两列分别落 NULL / DEFAULT 0。
// ============================================================================

/**
 * android_id 入库/查重绑定的唯一口径（T5c-1 深评 P1-3）：与
 * writeCanonical.dedupeKey 完全同判据——null/undefined/空串/纯空白 → NULL
 * （视为取不到 _id），否则一律 String(v)（数字 0 是合法 _id，'0' 不被吞）。
 * 旧写法 `android_id || null` 会把数字 0 吞成 NULL，与 dedupeKey 按 '0' 查
 * 活行的口径分叉 ⇒ findCanonicalLiveRow 查不到、插入落 NULL、脱离
 * idx_*_phys_dedup 折叠约束，重复静默累积。
 * @param {unknown} v
 * @returns {string | null}
 */
function normalizeAndroidId(v) {
  if (v === null || v === undefined) return null;
  const s = String(v);
  return s.trim() === '' ? null : s;
}

/**
 * 从一行待入库数据提取 canonical 两列并做 fail-closed 校验。
 * @returns {{ canonicalId: string, epoch: number } | null}
 *   null = 未归一（旧调用），调用方必须走旧逻辑；
 *   非 null = 已归一；physical_device_id 给了但不是 android:/anon: 合法形态
 *   （或 epoch 不是非负整数）→ withCanonical 直接抛 TypeError，禁止静默落脏键。
 * 注意：只有 physical_device_id 真的给了值才认；null/undefined/空串/纯空白
 * 一律视为旧调用（identity_epoch 单独给了也不算归一——两列必须成对出现）。
 */
function resolveCanonicalRow(row) {
  const physical = row && row.physical_device_id;
  if (physical === null || physical === undefined || String(physical).trim() === '') {
    return null;
  }
  // withCanonical 不可变、自带 isCanonicalId 与 epoch 校验；不消费其返回值，
  // 仅复用唯一校验口径（避免 database.js 再抄一份正则）。
  withCanonical({}, String(physical), row.identity_epoch == null ? 0 : row.identity_epoch);
  return {
    canonicalId: String(physical),
    epoch: row.identity_epoch == null ? 0 : row.identity_epoch,
  };
}

/** 各表插入前的字段规整（与旧 add* 内联的 || 兜底保持逐字一致） */
function canonicalContentFields(kind, row) {
  if (kind === 'calls') {
    return {
      time: row.time, direction: row.direction, number: row.number,
    };
  }
  if (kind === 'sms') {
    return {
      time: row.time, direction: row.direction, number: row.number, content: row.content,
    };
  }
  return {
    time: row.time || '', direction: row.direction || '未知', number: row.number || '',
    subject: row.subject || '', content: row.content || '',
  };
}

/**
 * canonical 路径的活行判定（仅在 physical_device_id 已归一时使用）：
 *  1) 有安卓侧 _id → 查新部分唯一索引同源键
 *     (physical_device_id, identity_epoch, android_id)，跨 transport 折叠；
 *  2) 取不到 _id（老版本/通知栏降级）→ 按同 physical_device_id + 同时间窗口
 *     捞出候选，再用 sameBusinessRow 做内容级判定（口径唯一事实源在
 *     writeCanonical.ts，calls: time+number+direction；
 *     sms: time+number+content+direction；mms: time+number+subject+content）。
 * @returns {Record<string, unknown> | null} 命中的活行（含 id / recording_file）
 */
function findCanonicalLiveRow(db, kind, row, canonical) {
  const table = kind; // 'calls' | 'sms' | 'mms'，表名硬编码不可注入
  const androidKey = dedupeKey(canonical.canonicalId, canonical.epoch, row.android_id);
  if (androidKey) {
    return db.prepare(
      `SELECT * FROM ${table}
       WHERE physical_device_id = ? AND identity_epoch = ? AND android_id = ?
       LIMIT 1`
    ).get(androidKey.canonicalId, androidKey.epoch, androidKey.androidId) || null;
  }
  const content = canonicalContentFields(kind, row);
  const candidates = db.prepare(
    `SELECT * FROM ${table}
     WHERE physical_device_id = ? AND time IS ? AND number IS ?`
  ).all(canonical.canonicalId, content.time, content.number);
  return candidates.find((cand) => sameBusinessRow(kind, content, cand)) || null;
}

/**
 * Settings operations
 *
 * 性能（阶段 A）：settings 是**读多写少**的小表，热路径（设备轮询 / 推送 / 3s 轮询的
 * 提醒判定）原先每次 getSetting 都新开一条 SQLite 连接，建连开销远大于查询本身。
 * 这里用 module 作用域快照缓存整表（键数很少，几条到几十条），把 N 次建连压成 1 次。
 *
 * 失效纪律（唯一）：**本文件内的写入函数在写成功后置 null**，下次读重建快照。
 * 因此凡是写 settings 的代码都必须走 setSetting（或本文件后续新增的写函数），
 * 直接 SQL 写库会绕过失效缓存（见 callRecordingService.ts 的 `callAudio.*` 写点：
 * 那些键不经 getSetting 读，暂无观测面；若将来要经 getSetting 读，必须先接失效）。
 */
/** @type {Map<string, string> | null} 整表快照；null = 未加载/已失效 */
let settingsCache = null;

function getSetting(key, defaultValue = '') {
  if (!settingsCache) {
    const db = getDb();
    try {
      settingsCache = new Map(
        db.prepare('SELECT key, value FROM settings')
          .all()
          .map((r) => [r.key, r.value])
      );
    } finally {
      db.close();
    }
  }
  // 语义与旧实现逐字等价：行存在但 value 为 NULL 时返回 null（不回落默认值），
  // 仅「键不存在」才返回 defaultValue。
  const v = settingsCache.get(key);
  return v === undefined ? defaultValue : v;
}

function setSetting(key, value) {
  const db = getDb();
  try {
    const stmt = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
    stmt.run(key, value);
    settingsCache = null;
  } finally {
    db.close();
  }
}

// ⑤ parity（2026-09-19，T 裁决）：旧 getSettings IPC handler 已删，本函数**导出保留**——
// 唯一活消费者 = main.js initSettingsService DI 注入（settingsService 为零 import DI 设计，
// readSettingsMasked 经注入读本表；摘 export 即断启动，与 ④ parity queryMmsAttachments
// 「同文件内部消费降级」形态不同，偏差自报见 parity 回报单）。函数体不动。
function getAllSettings() {
  const db = getDb();
  const stmt = db.prepare('SELECT key, value FROM settings');
  const rows = stmt.all();
  db.close();
  
  const settings = {};
  for (const row of rows) {
    settings[row.key] = row.value;
  }
  return settings;
}

/**
 * Call operations
 */
function addCall(callData) {
  const db = getDb();
  try {
    const canonical = resolveCanonicalRow(callData);

    if (canonical) {
      // T5b1 canonical 路径：按物理设备去重（跨 transport），device_id 旧列照写溯源。
      const live = findCanonicalLiveRow(db, 'calls', callData, canonical);
      if (live) {
        // recording_file 回填语义保留：活行无文件而新数据带文件时 UPDATE 活行。
        if (!live.recording_file && callData.recording_file) {
          db.prepare('UPDATE calls SET recording_file = ? WHERE id = ?')
            .run(callData.recording_file, live.id);
        }
        return { id: live.id, isNew: false };
      }

      const result = db.prepare(`
        INSERT INTO calls (time, direction, number, duration, device_id, recording_file, android_id,
                           physical_device_id, identity_epoch)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        callData.time,
        callData.direction,
        callData.number,
        callData.duration,
        callData.device_id,
        callData.recording_file || null,
        normalizeAndroidId(callData.android_id),
        canonical.canonicalId,
        canonical.epoch
      );
      return { id: result.lastInsertRowid, isNew: true };
    }

    // Dedup: prefer android_id + device_id unique index
    const androidId = normalizeAndroidId(callData.android_id);
    if (androidId) {
      const byAndroid = db.prepare(
        'SELECT id, recording_file FROM calls WHERE android_id = ? AND device_id = ?'
      ).get(androidId, callData.device_id);
      if (byAndroid) {
        if (!byAndroid.recording_file && callData.recording_file) {
          db.prepare('UPDATE calls SET recording_file = ? WHERE id = ?').run(callData.recording_file, byAndroid.id);
        }
        return { id: byAndroid.id, isNew: false };
      }
    }

    // Fallback dedup: same time + number + device_id
    const existing = db.prepare(
      'SELECT id, recording_file FROM calls WHERE time = ? AND number = ? AND device_id = ?'
    ).get(callData.time, callData.number, callData.device_id);
    if (existing) {
      if (!existing.recording_file && callData.recording_file) {
        db.prepare('UPDATE calls SET recording_file = ? WHERE id = ?').run(callData.recording_file, existing.id);
      }
      return { id: existing.id, isNew: false };
    }

    const stmt = db.prepare(`
      INSERT INTO calls (time, direction, number, duration, device_id, recording_file, android_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(
      callData.time,
      callData.direction,
      callData.number,
      callData.duration,
      callData.device_id,
      callData.recording_file || null,
      androidId
    );
    return { id: result.lastInsertRowid, isNew: true };
  } finally {
    db.close();
  }
}

// ④ parity 收口（2026-09-19）：旧 getCalls / getCallsCount 函数随通道三层一并删除
// （渲染层零消费，通话唯一读口 call:query=queryCalls，排序同 COMM_QUERY_ORDER 口径）。

function getCallsByDevice(deviceId, limit = 100) {
  const db = getDb();
  const stmt = db.prepare(`
    SELECT * FROM calls
    WHERE device_id = ?
    ORDER BY id DESC
    LIMIT ?
  `);
  const rows = stmt.all(deviceId, limit);
  db.close();
  return rows;
}

function updateCallRecordingFile(callId, recordingFile) {
  const db = getDb();
  const stmt = db.prepare('UPDATE calls SET recording_file = ? WHERE id = ?');
  stmt.run(recordingFile, callId);
  db.close();
}

/**
 * SMS operations
 */
function addSms(smsData) {
  const db = getDb();
  try {
    const canonical = resolveCanonicalRow(smsData);

    if (canonical) {
      // T5b1 canonical 路径：同物理设备跨 transport 只活一行。
      const live = findCanonicalLiveRow(db, 'sms', smsData, canonical);
      if (live) {
        return { id: live.id, isNew: false };
      }

      const result = db.prepare(`
        INSERT INTO sms (time, direction, number, content, device_id, android_id,
                         physical_device_id, identity_epoch)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        smsData.time,
        smsData.direction,
        smsData.number,
        smsData.content,
        smsData.device_id,
        normalizeAndroidId(smsData.android_id),
        canonical.canonicalId,
        canonical.epoch
      );
      return { id: result.lastInsertRowid, isNew: true };
    }

    // Dedup: prefer android_id + device_id unique index
    const androidId = normalizeAndroidId(smsData.android_id);
    if (androidId) {
      const byAndroid = db.prepare(
        'SELECT id FROM sms WHERE android_id = ? AND device_id = ?'
      ).get(androidId, smsData.device_id);
      if (byAndroid) {
        return { id: byAndroid.id, isNew: false };
      }
    }

    // Fallback dedup: same time + number + content + device_id
    const existing = db.prepare(
      'SELECT id FROM sms WHERE time = ? AND number = ? AND content = ? AND device_id = ?'
    ).get(smsData.time, smsData.number, smsData.content, smsData.device_id);
    if (existing) {
      return { id: existing.id, isNew: false };
    }

    const stmt = db.prepare(`
      INSERT INTO sms (time, direction, number, content, device_id, android_id)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(
      smsData.time,
      smsData.direction,
      smsData.number,
      smsData.content,
      smsData.device_id,
      androidId
    );
    return { id: result.lastInsertRowid, isNew: true };
  } finally {
    db.close();
  }
}

// ④a 终裁：通道三层（handler/preload 桥/types 声明）已删，本函数仅测试消费
// （test/ios/importer.test.js 直引 database.js，不走 IPC），随测试卡收编。
function getSms(limit = 100, offset = 0) {
  const db = getDb();
  const stmt = db.prepare(`
    SELECT * FROM sms
    ORDER BY id DESC
    LIMIT ? OFFSET ?
  `);
  const rows = stmt.all(limit, offset);
  db.close();
  return rows;
}

// ④a 终裁：通道三层已删，本函数仅测试消费（importer.test.js），随测试卡收编。
function getSmsCount() {
  const db = getDb();
  const row = db.prepare('SELECT COUNT(*) as total FROM sms').get();
  db.close();
  return row ? row.total : 0;
}

/**
 * Group SMS records by phone number (conversation view).
 */
function getSmsGroups(limit = 100, offset = 0) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT
      s.number,
      COUNT(*) AS count,
      MAX(s.time) AS last_time,
      (SELECT content FROM sms s2 WHERE s2.number = s.number ORDER BY id DESC LIMIT 1) AS last_content,
      (SELECT direction FROM sms s3 WHERE s3.number = s.number ORDER BY id DESC LIMIT 1) AS last_direction,
      MAX(s.device_id) AS device_id,
      p.pinned_at
    FROM sms s
    LEFT JOIN sms_pins p ON p.number = s.number
    GROUP BY s.number
    ORDER BY (p.pinned_at IS NOT NULL) DESC, p.pinned_at DESC, last_time DESC
    LIMIT ? OFFSET ?
  `).all(limit, offset);
  db.close();
  return rows;
}

function getSmsGroupsCount() {
  const db = getDb();
  const row = db.prepare('SELECT COUNT(DISTINCT number) as total FROM sms').get();
  db.close();
  return row ? row.total : 0;
}

/**
 * Get SMS messages for a single number (chronological order for chat view).
 * Strictly newest-first: ORDER BY time DESC, id DESC.
 */
function getSmsByNumber(number, limit = 500) {
  const db = getDb();
  // ④a §3.3：值不变（本就是 time DESC, id DESC），仅排序出处归一到 COMM_QUERY_ORDER
  const rows = db.prepare(
    `SELECT * FROM sms WHERE number = ? ORDER BY ${COMM_QUERY_ORDER} LIMIT ?`
  ).all(number, limit);
  db.close();
  return rows;
}

function pinSmsNumber(number) {
  if (!number) return;
  const db = getDb();
  db.prepare('INSERT OR REPLACE INTO sms_pins (number, pinned_at) VALUES (?, datetime(\'now\'))').run(number);
  db.close();
}

function unpinSmsNumber(number) {
  if (!number) return;
  const db = getDb();
  db.prepare('DELETE FROM sms_pins WHERE number = ?').run(number);
  db.close();
}

/**
 * Search SMS messages by content keyword (also matches number).
 * Newest-first.
 */
function searchSms(keyword, limit = 500) {
  const db = getDb();
  const like = `%${keyword}%`;
  // ④a §3.3：值不变（本就是 time DESC, id DESC），仅排序出处归一到 COMM_QUERY_ORDER
  const rows = db.prepare(`
    SELECT * FROM sms
    WHERE content LIKE ? OR number LIKE ?
    ORDER BY ${COMM_QUERY_ORDER}
    LIMIT ?
  `).all(like, like, limit);
  db.close();
  return rows;
}

function getSmsByDevice(deviceId, limit = 100) {
  const db = getDb();
  const stmt = db.prepare(`
    SELECT * FROM sms 
    WHERE device_id = ?
    ORDER BY id DESC 
    LIMIT ?
  `);
  const rows = stmt.all(deviceId, limit);
  db.close();
  return rows;
}

/**
 * MMS operations
 */
function addMms(mmsData) {
  const db = getDb();
  try {
    const canonical = resolveCanonicalRow(mmsData);

    if (canonical) {
      // T5b1 canonical 路径：同物理设备跨 transport 只活一行。
      // android_id 统一走 normalizeAndroidId 口径（P1-3 修复：数字 0 是合法
      // _id，与 findCanonicalLiveRow 内部 dedupeKey 的 '0' 判定不再分叉）。
      const live = findCanonicalLiveRow(db, 'mms', mmsData, canonical);
      if (live) {
        return { id: live.id, isNew: false };
      }

      const result = db.prepare(`
        INSERT INTO mms (time, direction, number, subject, content, attachment_count, device_id, android_id,
                         physical_device_id, identity_epoch)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        mmsData.time || '',
        mmsData.direction || '未知',
        mmsData.number || '',
        mmsData.subject || '',
        mmsData.content || '',
        mmsData.attachment_count || 0,
        mmsData.device_id || '',
        normalizeAndroidId(mmsData.android_id),
        canonical.canonicalId,
        canonical.epoch
      );
      return { id: result.lastInsertRowid, isNew: true };
    }

    // Dedup: prefer android_id + device_id unique index
    const androidId = normalizeAndroidId(mmsData.android_id);
    if (androidId) {
      const byAndroid = db.prepare(
        'SELECT id FROM mms WHERE android_id = ? AND device_id = ?'
      ).get(androidId, mmsData.device_id || '');
      if (byAndroid) {
        return { id: byAndroid.id, isNew: false };
      }
    }

    // Fallback dedup: same time + number + subject + device_id
    const existing = db.prepare(
      "SELECT id FROM mms WHERE time = ? AND number = ? AND COALESCE(subject, '') = ? AND device_id = ?"
    ).get(mmsData.time || '', mmsData.number || '', mmsData.subject || '', mmsData.device_id || '');
    if (existing) {
      return { id: existing.id, isNew: false };
    }

    const stmt = db.prepare(`
      INSERT INTO mms (time, direction, number, subject, content, attachment_count, device_id, android_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(
      mmsData.time || '',
      mmsData.direction || '未知',
      mmsData.number || '',
      mmsData.subject || '',
      mmsData.content || '',
      mmsData.attachment_count || 0,
      mmsData.device_id || '',
      androidId
    );
    return { id: result.lastInsertRowid, isNew: true };
  } finally {
    db.close();
  }
}

function getMms(limit = 100, offset = 0) {
  const db = getDb();
  // ④a H 裁决：id DESC → COMM_QUERY_ORDER（行为变更，见常量注释）
  const stmt = db.prepare(`
    SELECT * FROM mms
    ORDER BY ${COMM_QUERY_ORDER}
    LIMIT ? OFFSET ?
  `);
  const rows = stmt.all(limit, offset);
  db.close();
  return rows;
}

// ④ parity 收口（2026-09-19）：旧 getMmsCount 函数随通道三层一并删除
// （渲染层零消费，彩信计数唯一读口 mms:query=queryMms 的 total）。

function getMmsByDevice(deviceId, limit = 100) {
  const db = getDb();
  const stmt = db.prepare(`
    SELECT * FROM mms
    WHERE device_id = ?
    ORDER BY id DESC
    LIMIT ?
  `);
  const rows = stmt.all(deviceId, limit);
  db.close();
  return rows;
}

/**
 * Update MMS record with full details after header-only insert.
 * Used by sync manager to fill in direction/number/content/attachments.
 */
function updateMmsDetails(id, details) {
  const db = getDb();
  const stmt = db.prepare(`
    UPDATE mms SET direction = ?, number = ?, content = ?, attachment_count = ?
    WHERE id = ?
  `);
  stmt.run(
    details.direction || '未知',
    details.number || '',
    details.content || '',
    details.attachment_count || 0,
    id
  );
  db.close();
}

function addMmsAttachment(attData) {
  const db = getDb();
  const stmt = db.prepare(`
    INSERT INTO mms_attachments (mms_id, part_id, content_type, filename, filepath, file_size)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const result = stmt.run(
    attData.mms_id,
    attData.part_id || '',
    attData.content_type || '',
    attData.filename || '',
    attData.filepath || null,
    attData.file_size || 0
  );
  db.close();
  return result.lastInsertRowid;
}

// ④ parity 收口（2026-09-19）：旧 IPC 通道（main handler + preload 桥 + types 声明 + 白名单）
// 已删净；本函数降级为 queryMmsAttachments（mms:attachments 信封）唯一实现体，
// 不再对外 export（存活消费者取证：仅 database.js 内部 queryMmsAttachments 直调）。
function getMmsAttachments(mmsId) {
  const db = getDb();
  // ④a T13 缺口就地修：原无 ORDER BY（附件无顺序语义 → id 升序=自然序，行为变更可接受）。
  // mms:attachments 信封经本 SQL 取得排序唯一实现点。
  const stmt = db.prepare('SELECT * FROM mms_attachments WHERE mms_id = ? ORDER BY id');
  const rows = stmt.all(mmsId);
  db.close();
  return rows;
}

/* ==================== T13 ④a 统一通信查询通道（任务书 §4.1） ==================== */

/** 分页默认上限（§4.1：limit 默认 200；offset 默认 0）。测试/演进引用本常量，勿另抄字面量。 */
const COMM_QUERY_DEFAULT_LIMIT = 200;

/**
 * limit/offset 校验（与 documentService.queryDocuments 同口径）：
 * null/undefined = 走默认；非负整数以外回 { error }（渲染层按 `'error' in res` 判别）。
 */
function validateCommPaging(input) {
  const isNonNegInt = (v) =>
    v === undefined || v === null || (typeof v === 'number' && Number.isInteger(v) && v >= 0);
  if (!isNonNegInt(input?.limit)) return { error: 'limit 必须为非负整数' };
  if (!isNonNegInt(input?.offset)) return { error: 'offset 必须为非负整数' };
  return null;
}

/**
 * 三通道共用的统一查询骨架（envelope/排序/条件组装唯一实现点；
 * querySms/queryCalls/queryMms 只传表名与 q 命中列集）。
 *  - input { limit?=200, offset?=0, number?, q? } → { rows, total }（§3.2 信封；
 *    rows=该表 SELECT * 全列不裁剪；total=过滤后**全量** COUNT(*)，非当前页行数）；
 *  - 排序唯一出处 COMM_QUERY_ORDER（§3.3）；
 *  - number：number 列精确匹配（null/undefined/'' = 不限；参数绑定保证类型一致）；
 *  - q：列集 OR 朴素 LIKE `%kw%`——与库内既有搜索写法同款（searchSms /
 *    queryDocuments / listCourts 均不转义 %/_/单引号：绑定参数防注入，通配符误伤
 *    在律师单机数据量级可容忍——任务书 §4.1-1 口径）。
 */
function queryCommTable(table, qColumns, input) {
  const bad = validateCommPaging(input);
  if (bad) return bad;
  const limit = input?.limit ?? COMM_QUERY_DEFAULT_LIMIT;
  const offset = input?.offset ?? 0;
  const conds = [];
  const params = [];
  if (input?.number != null && input.number !== '') {
    conds.push('number = ?');
    params.push(String(input.number));
  }
  const q = input?.q == null ? '' : String(input.q).trim();
  if (q) {
    conds.push(`(${qColumns.map((c) => `${c} LIKE ?`).join(' OR ')})`);
    params.push(...qColumns.map(() => `%${q}%`));
  }
  const whereSql = conds.length ? ` WHERE ${conds.join(' AND ')}` : '';
  const db = getDb();
  try {
    const totalRow = db.prepare(`SELECT COUNT(*) AS total FROM ${table}${whereSql}`).get(...params);
    const rows = db.prepare(
      `SELECT * FROM ${table}${whereSql} ORDER BY ${COMM_QUERY_ORDER} LIMIT ? OFFSET ?`
    ).all(...params, limit, offset);
    return { rows, total: totalRow ? totalRow.total : 0 };
  } finally {
    db.close();
  }
}

/** sms:query —— q 命中 number OR content（§4.1-1） */
function querySms(input = {}) {
  return queryCommTable('sms', ['number', 'content'], input);
}

/** call:query —— q 只命中 number（通话无正文字段；direction/duration 不参与，§4.1-1） */
function queryCalls(input = {}) {
  return queryCommTable('calls', ['number'], input);
}

/** mms:query —— q 命中 number OR subject OR content（§4.1-1） */
function queryMms(input = {}) {
  return queryCommTable('mms', ['number', 'subject', 'content'], input);
}

/**
 * mms:attachments 信封（§4.1-4）：input { mmsId } → { rows, total: rows.length }；
 * 排序=getMmsAttachments 的 id 升序自然序（附件无时间语义，不套 COMM_QUERY_ORDER）。
 * ④a 终裁 D-5：mmsId 非正整数回 { error }（validateCommPaging 同口径），
 * 不再让 better-sqlite3 绑参异常冒泡成 rejected promise。
 */
function queryMmsAttachments(input = {}) {
  const mmsId = input?.mmsId;
  if (!(typeof mmsId === 'number' && Number.isInteger(mmsId) && mmsId > 0)) {
    return { error: 'mmsId 必须为正整数' };
  }
  const rows = getMmsAttachments(mmsId);
  return { rows, total: rows.length };
}

function updateMmsAttachmentFilepath(attId, filepath, fileSize) {
  const db = getDb();
  const stmt = db.prepare('UPDATE mms_attachments SET filepath = ?, file_size = ? WHERE id = ?');
  stmt.run(filepath, fileSize || 0, attId);
  db.close();
}

/**
 * SMS forward rules operations
 */
function addRule(ruleData) {
  const db = getDb();
  const stmt = db.prepare(`
    INSERT INTO sms_forward_rules (device_serial, sender_number, wecom_agentid, wecom_secret, wecom_name, wecom_corpid, wecom_users)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const result = stmt.run(
    ruleData.device_serial,
    ruleData.sender_number,
    ruleData.wecom_agentid,
    ruleData.wecom_secret,
    ruleData.wecom_name,
    ruleData.wecom_corpid,
    ruleData.wecom_users
  );
  db.close();
  return result.lastInsertRowid;
}

function updateRule(id, ruleData) {
  const db = getDb();
  const stmt = db.prepare(`
    UPDATE sms_forward_rules 
    SET device_serial = ?, sender_number = ?, wecom_agentid = ?, wecom_secret = ?, 
        wecom_name = ?, wecom_corpid = ?, wecom_users = ?
    WHERE id = ?
  `);
  stmt.run(
    ruleData.device_serial,
    ruleData.sender_number,
    ruleData.wecom_agentid,
    ruleData.wecom_secret,
    ruleData.wecom_name,
    ruleData.wecom_corpid,
    ruleData.wecom_users,
    id
  );
  db.close();
}

function deleteRule(id) {
  const db = getDb();
  const stmt = db.prepare('DELETE FROM sms_forward_rules WHERE id = ?');
  stmt.run(id);
  db.close();
}

function getRules() {
  const db = getDb();
  const stmt = db.prepare('SELECT * FROM sms_forward_rules');
  const rows = stmt.all();
  db.close();
  return rows;
}

function getRulesByDevice(deviceSerial) {
  const db = getDb();
  const stmt = db.prepare('SELECT * FROM sms_forward_rules WHERE device_serial = ?');
  const rows = stmt.all(deviceSerial);
  db.close();
  return rows;
}

/**
 * Device name operations —— T10 起本文件不再直接触碰 device_names 旧表：
 *  - 读：唯一出处 deviceLabels.resolveDeviceLabel（其第三级兜底）；
 *  - 写：唯一出口 deviceRepository.setDeviceAlias（仅 iOS udid 未映射键兜底写旧表，
 *    及映射竞态 D1 降级退写）；原测试用 setDeviceName/getDeviceName 已删，
 *    test/ios/database.test.js 相应改走 setDeviceAlias/resolveDeviceLabel 生产函数；
 *  - getAllDeviceNames IPC 读侧改走 deviceLabels.resolveAllDeviceLabels。
 * 新代码不要再接管旧表写入。
 */

/**
 * iOS device registration operations.
 * An iPhone "device" is identified by its MobileSync backup folder name (UDID).
 */

function getIosDevices() {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM ios_devices ORDER BY last_import_at DESC').all();
  db.close();
  return rows;
}

function getIosDevice(udid) {
  if (!udid) return null;
  const db = getDb();
  const row = db.prepare('SELECT * FROM ios_devices WHERE udid = ?').get(udid);
  db.close();
  return row || null;
}

/**
 * Insert or update an iOS device row. Only provided fields change;
 * first_import_at is preserved from the existing row.
 * @param {string} udid - backup folder name (40-hex device UDID)
 * @param {{ ios_version?: string|null, device_name?: string|null, backup_dir?: string|null, last_sms_count?: number|null, last_call_count?: number|null }} fields
 */
function upsertIosDevice(udid, fields = {}) {
  if (typeof udid !== 'string' || udid.length === 0) {
    throw new Error('upsertIosDevice: udid must be a non-empty string');
  }
  const db = getDb();
  const now = new Date().toISOString();
  const existing = db.prepare('SELECT * FROM ios_devices WHERE udid = ?').get(udid);
  const merged = {
    ios_version: fields.ios_version !== undefined ? fields.ios_version : (existing ? existing.ios_version : null),
    device_name: fields.device_name !== undefined ? fields.device_name : (existing ? existing.device_name : null),
    backup_dir: fields.backup_dir !== undefined ? fields.backup_dir : (existing ? existing.backup_dir : null),
    first_import_at: existing ? existing.first_import_at : now,
    last_import_at: now,
    last_sms_count: fields.last_sms_count !== undefined ? fields.last_sms_count : (existing ? existing.last_sms_count : null),
    last_call_count: fields.last_call_count !== undefined ? fields.last_call_count : (existing ? existing.last_call_count : null),
  };
  db.prepare(`
    INSERT INTO ios_devices (udid, ios_version, device_name, backup_dir, first_import_at, last_import_at, last_sms_count, last_call_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(udid) DO UPDATE SET
      ios_version = excluded.ios_version,
      device_name = excluded.device_name,
      backup_dir = excluded.backup_dir,
      last_import_at = excluded.last_import_at,
      last_sms_count = excluded.last_sms_count,
      last_call_count = excluded.last_call_count
  `).run(udid, merged.ios_version, merged.device_name, merged.backup_dir,
    merged.first_import_at, merged.last_import_at, merged.last_sms_count, merged.last_call_count);
  db.close();
  return getIosDevice(udid);
}

/**
 * Remove an iOS device registration only — imported history (calls/sms/mms
 * rows keyed by device_id) is intentionally left in place.
 */
function deleteIosDevice(udid) {
  const db = getDb();
  const result = db.prepare('DELETE FROM ios_devices WHERE udid = ?').run(udid);
  db.close();
  return result.changes > 0;
}

/**
 * Court document operations
 */
function addCourtDocument(docData) {
  const db = getDb();
  const rawCaseNumber = docData.case_number
    || extractCaseNumber(`${docData.file_path || ''} ${docData.document_name || ''} ${docData.original_url || ''}`);
  // 写入即规范化：下游所有读取（时间线/分组/卷宗取料）都是规范值精确匹配，
  // 这里不规范化会让半角括号/带空格的文书在案件页与卷宗里永久隐身。
  const caseNumber = normalizeCaseNumber(rawCaseNumber);
  // 卡⑥（2026-09-20 裁决 C/D）：入库哈希去重——**规范 case_number + 文件内容 SHA-256**
  // 双键命中既有行则不再 INSERT，直接返回既有 id（12368 重复推送/手动重复上传同文件）。
  // 仅当案号非空且文件存在时判重（无案号或文件缺失的行交给写后异步哈希链兜底）。
  // 查重复用 findDocumentByHash（唯一口径出处，禁在本文件另写 hash+case_number 查询）。
  //
  // D15 紧急修复：**先查候选集，再决定要不要同步算哈希**。
  // 同步哈希实测 4–11MB 扫描件要 144–367ms（31MB/s，且下载目录可能在网络盘），
  // 一条 12368 短信带 3–5 份就会把主进程冻 0.5–1.5s（用户侧「收到短信后 app 卡死」）。
  // 等价性论证：findDocumentByHash 的查询条件是 `content_hash = ? AND case_number = ?`，
  // 故**库里若没有任何同案号且 content_hash 非空的行，无论哈希算成什么都不可能命中**。
  // 因此同案号 + 同文件大小的候选不存在时跳过哈希，判重结果与原先逐字等价
  // （新案号首次来文＝零候选＝零开销；真正的重复推送仍有候选，哈希照算、照旧命中）。
  // 文件大小是安全的收敛条件：内容相同 ⇒ 字节数必须相同；大小未知（0）的行不参与收敛。
  if (caseNumber && docData.file_path && fs.existsSync(docData.file_path)) {
    const newSize = Number(docData.file_size) || 0;
    const candidate = db
      .prepare(
        `SELECT 1 AS x FROM court_documents
          WHERE case_number = ? AND content_hash IS NOT NULL AND content_hash <> ''
            ${newSize > 0 ? 'AND (IFNULL(file_size, 0) = 0 OR file_size = ?)' : ''}
          LIMIT 1`,
      )
      .get(...(newSize > 0 ? [caseNumber, newSize] : [caseNumber]));
    const hash = candidate ? sha256FileSync(docData.file_path) : null;
    const existing = hash ? findDocumentByHash(hash, caseNumber) : null;
    if (existing) {
      console.log('[DB] 文书哈希去重：跳过入库，已有 id=' + existing.id + '（同案号同哈希，新文件=' + docData.file_path + '）');
      // 新文件与既有行落盘路径不同 → 删除刚落盘的新副本，防孤儿文件。
      // 安全条件（卡⑥ 偏差报告 D-1）：既有行 file_path 为空或已不在盘上时**不删**——
      // 此时新文件是唯一实拷贝，删之等于销毁用户证据（既有行反而是失效引用）。
      if (existing.file_path !== docData.file_path) {
        if (existing.file_path && fs.existsSync(existing.file_path)) {
          // 卡⑥ 收口修复 2：同一物理文件（大小写/短名/分隔符差异）不得 unlink 唯一实拷贝
          let samePhysical = false;
          try {
            samePhysical = fs.realpathSync(existing.file_path) === fs.realpathSync(docData.file_path);
            if (!samePhysical) {
              // 实测（本机 NTFS）：realpathSync 与 .native 均不归一末段大小写，
              // 「DD-x.pdf ↔ dd-x.pdf」同物理异串拦不住 → 再用 stat 的 dev+ino 物理身份兜底。
              const stOld = fs.statSync(existing.file_path);
              const stNew = fs.statSync(docData.file_path);
              samePhysical = stOld.ino > 0 && stOld.ino === stNew.ino && stOld.dev === stNew.dev;
            }
          } catch { /* realpath/stat 失败退回字符串比较口径（现状行为） */ }
          if (!samePhysical) {
            try {
              fs.unlinkSync(docData.file_path);
            } catch (e) {
              console.error('[DB] 文书哈希去重：删除重复新文件失败（孤儿文件留存，不阻断返回）:', docData.file_path, e && e.message ? e.message : e);
            }
          }
        } else {
          console.log('[DB] 文书哈希去重：既有行 id=' + existing.id + ' 文件缺失或路径为空，保留新副本 ' + docData.file_path + ' 为唯一实拷贝（不删不修，路径修复归 verifyAndRepairCourtDocumentPaths 启动链）');
        }
      }
      db.close();
      return existing.id;
    }
  }
  const stmt = db.prepare(`
    INSERT INTO court_documents (sms_id, original_url, document_name, file_path, file_size, download_time, status, case_number, source_type)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const result = stmt.run(
    docData.sms_id || null,
    docData.original_url || '',
    docData.document_name || '',
    docData.file_path || '',
    docData.file_size || 0,
    docData.download_time || new Date().toISOString(),
    docData.status || 'completed',
    caseNumber || null,
    docData.source_type || (docData.sms_id ? 'sms' : 'manual_upload')
  );

  // 写入即富化：算分类、建案并关联、排入 OCR。
  // 以前这些列只在启动回填里写，导致刚收到的文书在“案件”页看不到、
  // 也没有种类标鉴，必须重启才生效。
  //
  // D15 紧急修复：改为**异步排入串行队列**，不在本函数的同步栈上执行。
  // 本函数位于「收到短信 → 下载文书 → 入库」路径（courtPdfDownloader.processSmsCourtLinks
  // 循环调用），同步跑富化会把主进程事件循环占住 ⇒ 短信到达后渲染层 IPC 全部排队，
  // 用户侧表现为 app 完全卡死。queue 自行开连接（本函数 1648 行即 close，不得复用）。
  // 富化失败不阻断写入主流程（既有纪律），失败日志由队列尾部统一输出。
  scheduleEnrichOnInsert({
    docId: Number(result.lastInsertRowid),
    filePath: docData.file_path || '',
    documentName: docData.document_name || '',
    caseNumber: caseNumber || null,
    sourceType: docData.source_type || (docData.sms_id ? 'sms' : 'manual_upload'),
  });

  db.close();

  // 内容哈希走异步流式计算（法院扫描件常见 5–30MB，同步读会卡主进程事件循环）
  try {
    scheduleDocumentHash(Number(result.lastInsertRowid));
  } catch (e) {
    console.error('[DB] 排入异步哈希失败:', e && e.message ? e.message : e);
  }

  return result.lastInsertRowid;
}

/**
 * 法院链接下载失败占位行（2026-10-12 12368 dxqm 兼容卡）。
 * 链接取不到 PDF（过期/72h 签字窗口关闭/端点变更）时留一条可见痕迹：
 * 文书库该行带红 tag、下载/卷宗取料跳过、工作台派生待办 doc_download_failed。
 * 幂等：同 (sms_id, original_url) 且 status='failed' 命中既有行即返回其 id，
 * 重复同步（同一条短信被再次处理/重扫）不重复占位。
 * sms_id 用 `IS ?`（SQLite null 安全比较）：无 sms 源时 NULL 哨兵同样命中，
 * 否则幂等在这些行上恒失效。
 * 建案由 addCourtDocument → enrichDocumentOnInsert 的既有链承担（案号非空即建档关联），
 * 与 processSmsCourtLinks 的显式建案互为冗余保险。
 * @param {{ sms_id?: number|null, original_url: string, case_number?: string|null, document_name?: string }} docData
 * @returns {number} 占位行 id（既有或新建）
 */
function addFailedCourtDocument(docData) {
  const smsId = docData.sms_id != null ? docData.sms_id : null;
  const originalUrl = docData.original_url || '';
  const db = getDb();
  try {
    const existing = db
      .prepare(`SELECT id FROM court_documents WHERE sms_id IS ? AND original_url = ? AND status = 'failed'`)
      .get(smsId, originalUrl);
    if (existing) return existing.id;
  } finally {
    db.close();
  }
  return addCourtDocument({
    sms_id: smsId,
    original_url: originalUrl,
    // file_path='' 让 addCourtDocument 的哈希去重分支（以 file_path 为门）自然跳过
    document_name: docData.document_name || '下载失败（法院链接）',
    file_path: '',
    file_size: 0,
    download_time: new Date().toISOString(),
    status: 'failed',
    case_number: docData.case_number || null,
  });
}

/**
 * Update court document fields. Only the provided fields are modified.
 * Used by the manual-upload page to let users edit document_name / case_number after upload.
 * @param {number} id
 * @param {{ document_name?: string, case_number?: string|null, status?: string }} fields
 */
function updateCourtDocument(id, fields) {
  const db = getDb();
  const sets = [];
  const vals = [];
  if (fields.document_name !== undefined) { sets.push('document_name = ?'); vals.push(fields.document_name); }
  if (fields.case_number !== undefined) {
    // 与其他写入点同口径归一：这里漏归一会让半角案号的文书永久匹配不到案件
    const canon = normalizeCaseNumber(fields.case_number);
    sets.push('case_number = ?');
    vals.push(canon || null);
  }
  if (fields.status !== undefined) { sets.push('status = ?'); vals.push(fields.status); }
  if (sets.length === 0) { db.close(); return; }
  vals.push(id);
  db.prepare(`UPDATE court_documents SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  db.close();
}

/**
 * Delete a court document by id. Returns the deleted row's file_path so the
 * caller can also delete the file from disk if requested.
 * @param {number} id
 * @returns {{ id: number, file_path: string|null } | null}
 */
function deleteCourtDocument(id) {
  const db = getDb();
  const row = db.prepare('SELECT id, file_path FROM court_documents WHERE id = ?').get(id);
  if (!row) { db.close(); return null; }
  db.prepare('DELETE FROM court_documents WHERE id = ?').run(id);
  db.close();
  return row;
}

/**
 * Get court documents filtered by source_type. Useful for the dedicated
 * "manual_upload" view that hides SMS-downloaded documents.
 * @param {string} sourceType - e.g. 'manual_upload', 'sms'
 * @param {number} [limit=500]
 */
function getCourtDocumentsBySource(sourceType, limit = 500) {
  const db = getDb();
  const rows = db.prepare(
    'SELECT * FROM court_documents WHERE source_type = ? ORDER BY id DESC LIMIT ?'
  ).all(sourceType, limit);
  db.close();
  return rows;
}

/**
 * Group court documents by case number for a given source_type. Used by the
 * "法律文书" page so SMS-downloaded docs don't leak into the manual-upload view.
 */
function getCourtDocumentGroupsBySource(sourceType, limit = 500) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT
      COALESCE(NULLIF(case_number, ''), '未识别案号') AS case_number,
      COUNT(*) AS count,
      MAX(download_time) AS last_download
    FROM court_documents
    WHERE source_type = ?
    GROUP BY COALESCE(NULLIF(case_number, ''), '未识别案号')
    ORDER BY last_download DESC
    LIMIT ?
  `).all(sourceType, limit);
  db.close();
  return rows;
}

/**
 * Count court documents filtered by source_type. Used by the dashboard tile
 * for the "法律文书" stat. Cheap to compute (a single COUNT with an index hit).
 */
function getCourtDocumentsCountBySource(sourceType) {
  const db = getDb();
  const row = db.prepare('SELECT COUNT(*) AS total FROM court_documents WHERE source_type = ?').get(sourceType);
  db.close();
  return row ? row.total : 0;
}

function getCourtDocuments(limit = 100) {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM court_documents ORDER BY id DESC LIMIT ?').all(limit);
  db.close();
  return rows;
}

/**
 * Fetch a single court document by id. Returns undefined when not found.
 * Used by the manual-upload page to re-detect a case number after a file
 * is renamed on disk.
 */
function getCourtDocument(id) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM court_documents WHERE id = ?').get(id);
  db.close();
  return row;
}

function getCourtDocumentsCount() {
  const db = getDb();
  const row = db.prepare('SELECT COUNT(*) as total FROM court_documents').get();
  db.close();
  return row ? row.total : 0;
}

/**
 * Verify court document file paths against the download directory.
 * For records whose file no longer exists at the recorded path, try to locate the file
 * by name inside the download directory and update the record. Returns repair summary.
 *
 * Lookup order when the original file_path is missing:
 *   1. If the record has a `case_number`, look inside `<downloadDir>/<case_number>/` for
 *      an exact match on `document_name` (also tolerates the `_smsId` suffix that
 *      `courtPdfDownloader` appends to avoid collisions when multiple SMS share
 *      a case number). This is the most common case after the user has changed
 *      the download directory and the old files were moved (rather than deleted).
 *   2. Fall back to a global fuzzy match by basename (existing behaviour).
 */
function verifyAndRepairCourtDocumentPaths() {
  // T10：目录解析收敛到 settingsService（口径逐字不变）
  const downloadDir = resolveCourtDownloadDir();
  const db = getDb();
  const docs = db.prepare('SELECT * FROM court_documents').all();
  const repaired = [];
  const missing = [];
  const updateStmt = db.prepare('UPDATE court_documents SET file_path = ? WHERE id = ?');

  // Build an index of all PDF files under the download directory (by lowercase filename)
  const fileIndex = new Map();
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.name.toLowerCase().endsWith('.pdf')) {
        const key = ent.name.toLowerCase();
        if (!fileIndex.has(key)) fileIndex.set(key, full);
      }
    }
  };
  if (fs.existsSync(downloadDir)) walk(downloadDir);

  const findCandidate = (doc) => {
    const fname = doc.document_name ? path.basename(doc.document_name) : '';
    if (!fname) return null;

    // (1) Case-number-scoped exact match. This catches the most common
    //     scenario: user changed `court_download_dir` from D:\Download\法院文书
    //     to e.g. X:\法院文书 and moved the case subfolders. The file is now at
    //     `<newDir>/<case_number>/<document_name>` (possibly with an `_smsId`
    //     suffix that the auto-downloader appends).
    if (doc.case_number) {
      const caseDir = path.join(downloadDir, doc.case_number);
      if (fs.existsSync(caseDir)) {
        const fnameLc = fname.toLowerCase();
        const stemLc = fnameLc.replace(/\.pdf$/i, '');
        try {
          const entries = fs.readdirSync(caseDir);
          for (const ent of entries) {
            const entLc = ent.toLowerCase();
            if (!entLc.endsWith('.pdf')) continue;
            if (entLc === fnameLc) return path.join(caseDir, ent);
            // Tolerate the `_smsId` suffix: e.g. 传票.pdf ↔ 传票_12368.pdf
            const entStem = entLc.replace(/\.pdf$/i, '');
            if (entStem === stemLc || entStem.startsWith(stemLc + '_')) return path.join(caseDir, ent);
          }
        } catch (_) { /* unreadable case dir, fall through */ }
      }
    }

    // (2) Global exact match by basename.
    const exact = fileIndex.get(fname.toLowerCase());
    if (exact) return exact;
    // (3) Global fuzzy: match by basename without extension.
    const base = fname.replace(/\.pdf$/i, '').toLowerCase();
    for (const [key, p] of fileIndex) {
      const kb = path.basename(key).replace(/\.pdf$/i, '');
      if (kb.includes(base) || base.includes(kb)) return p;
    }
    return null;
  };

  for (const doc of docs) {
    if (doc.file_path && fs.existsSync(doc.file_path)) continue;
    const candidate = findCandidate(doc);
    if (candidate) {
      updateStmt.run(candidate, doc.id);
      repaired.push({
        id: doc.id,
        document_name: doc.document_name,
        old_path: doc.file_path,
        new_path: candidate,
      });
    } else {
      missing.push({
        id: doc.id,
        document_name: doc.document_name,
        file_path: doc.file_path,
      });
    }
  }

  db.close();
  return {
    total: docs.length,
    downloadDir,
    repaired,
    missing,
  };
}

/**
 * Return all court_documents whose file is missing on disk, joined with the
 * originating SMS so the caller can re-download from the embedded 12368 URL.
 *
 * Used by the "修复历史法院文书" feature: when a user changes the download
 * directory (e.g. from D:\Download\法院文书\ to X:\法院文书\), the file_path
 * field in the DB still points at the old location. The DB row will be
 * re-paired with the freshly downloaded file (which lands under the *new*
 * download directory) by running `verifyAndRepairCourtDocumentPaths`
 * afterwards.
 *
 * status='failed' 占位行**不在射程**（2026-10-12 修复轮 R1）：占位行从未下载到
 * 文件（file_path 恒空串 ⇒ 无过滤会被恒判「缺失」），且维修的 findCandidate 按
 * document_name（合成串「下载失败（法院链接）」）永远匹配不上 ⇒ 每轮维修白重试
 * 并报失败，永久噪音。口径：维修只针对「曾下载、文件后来丢失/搬移」的语义。
 * （status 列 DEFAULT 'completed'，全仓唯一写入点 addCourtDocument 以
 * `status || 'completed'` 归一，NULL 不可达，`!=` 比较安全。）
 */
function getMissingCourtDocuments() {
  const db = getDb();
  const rows = db.prepare(`
    SELECT
      d.id,
      d.sms_id,
      d.original_url,
      d.document_name,
      d.case_number,
      d.file_path,
      d.source_type,
      s.content  AS sms_content,
      s.time     AS sms_time,
      s.number   AS sms_number
    FROM court_documents d
    LEFT JOIN sms s ON s.id = d.sms_id
    WHERE d.status != 'failed'
  `).all();
  db.close();
  return rows.filter(r => !r.file_path || !fs.existsSync(r.file_path));
}

/**
 * Group court documents by case number, ordered by most recent download.
 * Documents without a case number are grouped under '未识别案号'.
 */
function getCourtDocumentGroups(limit = 200) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT
      COALESCE(NULLIF(case_number, ''), '未识别案号') AS case_number,
      COUNT(*) AS count,
      MAX(download_time) AS last_download
    FROM court_documents
    GROUP BY COALESCE(NULLIF(case_number, ''), '未识别案号')
    ORDER BY last_download DESC
    LIMIT ?
  `).all(limit);
  db.close();
  return rows;
}

/**
 * Get court documents for a specific case number.
 * Pass '未识别案号' to fetch documents without a case number.
 */
function getCourtDocumentsByCaseNumber(caseNumber, limit = 200) {
  const db = getDb();
  let rows;
  if (caseNumber === '未识别案号') {
    rows = db.prepare(
      "SELECT * FROM court_documents WHERE case_number IS NULL OR case_number = '' ORDER BY id DESC LIMIT ?"
    ).all(limit);
  } else {
    rows = db.prepare(
      'SELECT * FROM court_documents WHERE case_number = ? ORDER BY id DESC LIMIT ?'
    ).all(caseNumber, limit);
  }
  db.close();
  return rows;
}

/**
 * Search court documents by case number (fuzzy), document name or file path.
 */
function searchCourtDocumentsByCaseNumber(keyword, limit = 500) {
  const db = getDb();
  const like = `%${keyword}%`;
  const rows = db.prepare(`
    SELECT * FROM court_documents
    WHERE case_number LIKE ? OR document_name LIKE ? OR file_path LIKE ?
    ORDER BY id DESC
    LIMIT ?
  `).all(like, like, like, limit);
  db.close();
  return rows;
}

/**
 * Get 传票 (subpoena) PDF documents for a case number.
 */
function getSubpoenaDocumentsByCaseNumber(caseNumber, limit = 20) {
  const db = getDb();
  const rows = db.prepare(
    "SELECT * FROM court_documents WHERE case_number = ? AND document_name LIKE '%传票%' ORDER BY id DESC LIMIT ?"
  ).all(caseNumber, limit);
  db.close();
  return rows;
}

/**
 * All distinct case numbers, sorted (for manual assignment dropdown).
 *
 * T14（架构审计卡）改源：候选 = 旧 cases 表非空案号 ∪ 未归案文书
 * （court_documents.case_id IS NULL）的非空原始案号，逐条过
 * normalizeCaseNumber 归一后去重排序（同一真实案号的全/半角变体归一后
 * 合并为一个规范串是预期行为）。只读旧 cases / court_documents 两表，
 * 不碰 T18 新域表（domainGrepGuard 红线）。
 * fallback（卡文风险口径）：未迁移存量用户 cases 表无可用案号（表为空或
 * 全 NULL——T18 后 case_number 可空）时，回退旧 court_documents DISTINCT
 * 查询；新源 SQL 结构性异常（如半迁移库缺列）同样回退，下拉永不断供。
 * 两条路径共用同一归一/去重/排序管线，保证「旧查询每个值归一后必在新列表」
 * 的超集验收。消费方与 IPC 契约不变：string[] + limit。
 */
function getAllCaseNumbers(limit = 1000) {
  const db = getDb();
  const legacyRows = () => db.prepare(
    "SELECT DISTINCT case_number FROM court_documents WHERE case_number IS NOT NULL AND case_number != '' ORDER BY case_number"
  ).all();
  let rows;
  try {
    const caseRows = db.prepare(
      "SELECT case_number FROM cases WHERE case_number IS NOT NULL AND case_number != ''"
    ).all();
    rows = caseRows.length === 0 ? legacyRows() : db.prepare(`
      SELECT case_number FROM cases
       WHERE case_number IS NOT NULL AND case_number != ''
      UNION
      SELECT case_number FROM court_documents
       WHERE case_id IS NULL AND case_number IS NOT NULL AND case_number != ''
    `).all();
  } catch (e) {
    // 结构性异常（表/列缺失等半迁移态）：回退旧查询，与 fallback 同口径；
    // 留痕以便损坏库诊断（打包后无控制台，至少落主进程日志）
    console.warn('[DB] getAllCaseNumbers 新源异常，已回退旧查询:', e && e.message ? e.message : e);
    rows = legacyRows();
  } finally {
    db.close();
  }
  const seen = new Set();
  for (const r of rows) {
    const canon = normalizeCaseNumber(r.case_number);
    if (canon) seen.add(canon);
  }
  return [...seen].sort().slice(0, limit);
}

/**
 * Manually assign/reassign a court document to a case number.
 */
function updateCourtDocumentCaseNumber(docId, caseNumber) {
  const db = getDb();
  const canon = normalizeCaseNumber(caseNumber);
  db.prepare('UPDATE court_documents SET case_number = ? WHERE id = ?').run(canon || null, docId);
  db.close();
  return canon || null;
}

function getCourtDocumentsBySms(smsId) {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM court_documents WHERE sms_id = ? ORDER BY id DESC').all(smsId);
  db.close();
  return rows;
}

function getCourtDocCountsBySms(smsIds) {
  if (!smsIds || smsIds.length === 0) return {};
  const db = getDb();
  const placeholders = smsIds.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT sms_id, COUNT(*) as count FROM court_documents WHERE sms_id IN (${placeholders}) GROUP BY sms_id`
  ).all(...smsIds);
  db.close();
  const map = {};
  for (const r of rows) map[r.sms_id] = r.count;
  return map;
}

/**
 * Court hearing (开庭日历) operations
 */

function addCourtHearing(data) {
  const db = getDb();
  const stmt = db.prepare(`
    INSERT INTO court_hearings (court_name, case_number, hearing_time, hearing_location, notes, source_type, source_sms_id, source_pdf_path)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const result = stmt.run(
    data.court_name,
    // 开庭案号同样归一，否则案件时间线按案号精确匹配时漏开庭
    normalizeCaseNumber(data.case_number) || data.case_number,
    data.hearing_time,
    data.hearing_location || '',
    data.notes || '',
    data.source_type || 'manual',
    data.source_sms_id || null,
    data.source_pdf_path || ''
  );
  db.close();
  return result.lastInsertRowid;
}

function updateCourtHearing(id, data) {
  const db = getDb();
  // 先取旧案号：开庭从 A 案改到 B 案时，A 案的 next_hearing_at 也要刷新，
  // 否则旧案件会一直显示一个已不属于自己的庭期。
  const prev = db.prepare('SELECT case_number FROM court_hearings WHERE id = ?').get(id);
  const stmt = db.prepare(`
    UPDATE court_hearings
    SET court_name = ?, case_number = ?, hearing_time = ?, hearing_location = ?,
        notes = ?, source_type = ?, source_sms_id = ?, source_pdf_path = ?,
        updated_at = datetime('now')
    WHERE id = ?
  `);
  stmt.run(
    data.court_name,
    normalizeCaseNumber(data.case_number) || data.case_number,
    data.hearing_time,
    data.hearing_location || '',
    data.notes || '',
    data.source_type || 'manual',
    data.source_sms_id || null,
    data.source_pdf_path || '',
    id
  );
  db.close();
  return { previousCaseNumber: prev && prev.case_number ? prev.case_number : null };
}

function deleteCourtHearing(id) {
  const db = getDb();
  // 先取回案号再删：调用方需要它刷新 cases.next_hearing_at。
  // （旧做法是在主进层用 getCourtHearings(500) 查找，而该查询按 hearing_time 升序
  //  LIMIT 500，取到的是最旧的 500 条——未来开庭拿不到案号，已删庭期会留在列表里。）
  const row = db.prepare('SELECT case_number FROM court_hearings WHERE id = ?').get(id);
  db.prepare('DELETE FROM court_hearings WHERE id = ?').run(id);
  db.close();
  return { caseNumber: row ? row.case_number : null };
}

function getCourtHearings(limit = 100, offset = 0) {
  const db = getDb();
  const rows = db.prepare(
    'SELECT * FROM court_hearings ORDER BY hearing_time ASC LIMIT ? OFFSET ?'
  ).all(limit, offset);
  db.close();
  return rows;
}

function getCourtHearingsCount() {
  const db = getDb();
  const row = db.prepare('SELECT COUNT(*) as total FROM court_hearings').get();
  db.close();
  return row.total;
}

function getCourtHearingsByMonth(year, month) {
  const db = getDb();
  // QW-6：改用半开区间 [月初, 次月初)，不再用 strftime('%Y-%m', hearing_time) = ?
  // —— 把列包进函数会让 hearing_time 上的索引失效。
  // hearing_time 是定宽 ISO 文本（'YYYY-MM-DD HH:mm...'），与 'YYYY-MM-01' 直接做
  // 字符串比较即等价于月份归属（字典序 = 时间序）。
  const y = Number(year);
  const m = Number(month);
  const monthStart = `${y}-${String(m).padStart(2, '0')}-01`;
  const nextMonthStart = m === 12
    ? `${y + 1}-01-01`
    : `${y}-${String(m + 1).padStart(2, '0')}-01`;
  const rows = db.prepare(
    'SELECT * FROM court_hearings WHERE hearing_time >= ? AND hearing_time < ? ORDER BY hearing_time ASC'
  ).all(monthStart, nextMonthStart);
  db.close();
  return rows;
}

function getUpcomingHearings(limit = 50) {
  const db = getDb();
  const rows = db.prepare(
    // hearing_time is stored as China local time, while SQLite's now is UTC.
    "SELECT * FROM court_hearings WHERE hearing_time >= datetime('now', '+8 hours') ORDER BY hearing_time ASC LIMIT ?"
  ).all(limit);
  db.close();
  return rows;
}

/**
 * Batch insert call records with dedup.
 * Uses a single transaction for performance.
 * @param {Array} callsArray - Array of call record objects
 * @returns {{ inserted: number, skipped: number }}
 */
function addCallsBatch(callsArray) {
  if (!callsArray || callsArray.length === 0) return { inserted: 0, skipped: 0 };
  const db = getDb();
  let inserted = 0;
  let skipped = 0;
  try {
    // T5b1：语句多带 canonical 两列；未归一的旧调用行绑 (NULL, 0)，与旧行为
    // 逐字等价（新部分索引 WHERE physical_device_id IS NOT NULL 不收这种行）。
    // 归一行撞 idx_calls_phys_dedup 时 IGNORE，changes===0 计入 skipped。
    const insertStmt = db.prepare(`
      INSERT OR IGNORE INTO calls (time, direction, number, duration, device_id, recording_file, android_id,
                                   physical_device_id, identity_epoch)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const transaction = db.transaction((records) => {
      for (const call of records) {
        // 非法 physical_device_id 在此抛 TypeError，事务整体回滚（fail-closed）。
        const canonical = resolveCanonicalRow(call);
        const result = insertStmt.run(
          call.time || '',
          call.direction || '未知',
          call.number || '未知',
          call.duration || '0:00:00',
          call.device_id || '',
          call.recording_file || null,
          normalizeAndroidId(call.android_id),
          canonical ? canonical.canonicalId : null,
          canonical ? canonical.epoch : 0
        );
        if (result.changes > 0) {
          inserted++;
        } else {
          skipped++;
        }
      }
    });

    transaction(callsArray);
    return { inserted, skipped };
  } finally {
    db.close();
  }
}

/**
 * Batch insert SMS records with dedup.
 * Uses a single transaction for performance.
 * @param {Array} smsArray - Array of SMS record objects
 * @returns {{ inserted: number, skipped: number, newRecords: Array<{id: number, content: string, number: string, time: string | null}> }}
 */
function addSmsBatch(smsArray) {
  if (!smsArray || smsArray.length === 0) return { inserted: 0, skipped: 0, newRecords: [] };
  const db = getDb();
  let inserted = 0;
  let skipped = 0;
  const newRecords = [];
  try {
    // T5b1：同 addCallsBatch——canonical 两列入语句，归一行由 idx_sms_phys_dedup
    // 自然去重；newRecords 只在 changes>0（真正新插入）时收 lastInsertRowid。
    const insertStmt = db.prepare(`
      INSERT OR IGNORE INTO sms (time, direction, number, content, device_id, android_id,
                                 physical_device_id, identity_epoch)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const transaction = db.transaction((records) => {
      for (const sms of records) {
        const canonical = resolveCanonicalRow(sms);
        const result = insertStmt.run(
          sms.time || '',
          sms.direction || '未知',
          sms.number || '未知',
          sms.content || '',
          sms.device_id || '',
          normalizeAndroidId(sms.android_id),
          canonical ? canonical.canonicalId : null,
          canonical ? canonical.epoch : 0
        );
        if (result.changes > 0) {
          inserted++;
          // T5-sync-relax：newRecords 携带 number，供同步增量转发（与实时路径
          // forwardSmsViaRules(serial, number, body) 同源）；既有消费方只解构
          // {id, content}，多一个字段无影响。
          // P1-1（修复轮 2）：再携带 time（短信时间原样透传，不归一），供增量
          // 文书任务按短信时效门控失败占位（syncIncrement sms-court.smsTime）。
          newRecords.push({ id: result.lastInsertRowid, content: sms.content || '', number: sms.number || '', time: sms.time ?? null });
        } else {
          skipped++;
        }
      }
    });

    transaction(smsArray);
    return { inserted, skipped, newRecords };
  } finally {
    db.close();
  }
}

/**
 * Batch insert MMS records with dedup.
 * Uses a single transaction for performance.
 * @param {Array} mmsArray - Array of MMS record objects
 * @returns {{ inserted: number, skipped: number, newRecords: Array<{id: number, androidId: string | null}> }}
 */
function addMmsBatch(mmsArray) {
  if (!mmsArray || mmsArray.length === 0) return { inserted: 0, skipped: 0, newRecords: [] };
  const db = getDb();
  let inserted = 0;
  let skipped = 0;
  const newRecords = [];
  try {
    // T5b1：canonical 两列入语句，归一行由 idx_mms_phys_dedup 自然去重。
    const insertStmt = db.prepare(`
      INSERT OR IGNORE INTO mms (time, direction, number, subject, content, attachment_count, device_id, android_id,
                                 physical_device_id, identity_epoch)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const transaction = db.transaction((records) => {
      for (const mms of records) {
        const canonical = resolveCanonicalRow(mms);
        const androidId = normalizeAndroidId(mms.android_id);
        const result = insertStmt.run(
          mms.time || '',
          mms.direction || '未知',
          mms.number || '',
          mms.subject || '',
          mms.content || '',
          mms.attachment_count || 0,
          mms.device_id || '',
          androidId,
          canonical ? canonical.canonicalId : null,
          canonical ? canonical.epoch : 0
        );
        if (result.changes > 0) {
          inserted++;
          newRecords.push({ id: result.lastInsertRowid, androidId });
        } else {
          skipped++;
        }
      }
    });

    transaction(mmsArray);
    return { inserted, skipped, newRecords };
  } finally {
    db.close();
  }
}

export {
  initDb,
  runPostSchemaMigrations,
  normalizeAndroidId,
  getSetting,
  setSetting,
  getAllSettings,
  addCall,
  getCallsByDevice,
  updateCallRecordingFile,
  addSms,
  getSms,
  getSmsCount,
  getSmsGroups,
  getSmsGroupsCount,
  getSmsByNumber,
  searchSms,
  pinSmsNumber,
  unpinSmsNumber,
  getSmsByDevice,
  addMms,
  getMms,
  getMmsByDevice,
  updateMmsDetails,
  addMmsAttachment,
  updateMmsAttachmentFilepath,
  // T13 ④a 统一通信查询（sms:query/call:query/mms:query/mms:attachments 的实现体）
  // 与排序/默认值常量（测试钉死用，消费方勿另抄字面量）
  COMM_QUERY_ORDER,
  COMM_QUERY_DEFAULT_LIMIT,
  querySms,
  queryCalls,
  queryMms,
  queryMmsAttachments,
  addRule,
  updateRule,
  deleteRule,
  getRules,
  getRulesByDevice,
  getIosDevices,
  getIosDevice,
  upsertIosDevice,
  deleteIosDevice,
  addCourtDocument,
  addFailedCourtDocument,
  updateCourtDocument,
  deleteCourtDocument,
  getCourtDocument,
  getCourtDocuments,
  getCourtDocumentsCount,
  verifyAndRepairCourtDocumentPaths,
  getMissingCourtDocuments,
  getCourtDocumentGroups,
  getCourtDocumentsByCaseNumber,
  searchCourtDocumentsByCaseNumber,
  getSubpoenaDocumentsByCaseNumber,
  getAllCaseNumbers,
  updateCourtDocumentCaseNumber,
  getCourtDocumentsBySms,
  getCourtDocCountsBySms,
  getCourtDocumentsBySource,
  getCourtDocumentGroupsBySource,
  getCourtDocumentsCountBySource,
  addCourtHearing,
  updateCourtHearing,
  deleteCourtHearing,
  getCourtHearings,
  getCourtHearingsCount,
  getCourtHearingsByMonth,
  getUpcomingHearings,
  addCallsBatch,
  addSmsBatch,
  addMmsBatch,
};
