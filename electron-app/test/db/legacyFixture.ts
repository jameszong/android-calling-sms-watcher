/**
 * T18/M1 旧库 fixture 生成器（非测试文件；vitest include 只收 *.test.*）。
 *
 * 造出 **M1 之前形状** 的 SQLite 库（cases 旧 DDL NOT NULL UNIQUE、
 * court_documents/court_hearings 无 case_number_id），供：
 *  1. test/db/domainMigration.test.ts 的「旧库三态」用例；
 *  2. §6.1 副本升级验收：需要一份"旧形状"库做对照源时，运行
 *     `APM_WRITE_LEGACY_FIXTURE=<输出文件路径> npx vitest run test/db/legacyFixtureWrite.test.ts`
 *     生成带样例行的旧库文件（真实用户旧库仍优先，本工具仅兜底/演示）。
 *  3. P0 回归护栏（@5057f8c）：call_recordings（case_id REFERENCES cases(id)，
 *     全仓唯一 cases 外键子表）随 schema.ts 生产 DDL 一并建出——用户真实库
 *     （callAudio 09-11 上线、M1 09-17 之前的过渡窗口）正是「legacy cases +
 *     引用行俱在」的形状在 FK=ON 下被 DROP TABLE 拦截崩溃的。缺了这张表，
 *     domainMigration.test.ts 的重建用例永远复现不了该前提。
 *
 * 用法（代码内）：
 *   const file = path.join(dir, 'legacy.db');
 *   const db = createLegacyDb(file);        // 建旧形状 + 可选 seed
 *   seedLegacyRows(db, { cases: [...], docs: [...], hearings: [...] });
 *   db.close();
 *   applyDomainSchema(reopen(file));        // 模拟 initDb：新表 + ALTER + cases 重建
 *   migrateCasesToDomain(file);             // boot 存量迁移
 */
import Database from 'better-sqlite3-multiple-ciphers';
import fs from 'node:fs';
import path from 'node:path';
import { CREATE_CALL_RECORDINGS_TABLE, CREATE_CASES_TABLE } from '../../src/db/schema';

export type LegacyDb = InstanceType<typeof Database>;

/** 旧形状（M1 前）的全部相关表。列与 database.js 历史版本一致，缺 case_number_id。 */
export function createLegacySchema(db: LegacyDb): void {
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS sms (
      id INTEGER PRIMARY KEY AUTOINCREMENT, time TEXT, direction TEXT,
      number TEXT, content TEXT, device_id TEXT, android_id TEXT
    );
    CREATE TABLE IF NOT EXISTS court_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sms_id INTEGER, original_url TEXT, document_name TEXT, file_path TEXT,
      file_size INTEGER DEFAULT 0, download_time TEXT, status TEXT DEFAULT 'completed',
      case_number TEXT, source_type TEXT DEFAULT 'sms',
      doc_type TEXT, doc_title TEXT, archive_item TEXT, content_hash TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0, classifier_src TEXT NOT NULL DEFAULT 'builtin',
      case_id INTEGER
    );
    CREATE TABLE IF NOT EXISTS court_hearings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      court_name TEXT NOT NULL, case_number TEXT NOT NULL, hearing_time TEXT NOT NULL,
      hearing_location TEXT DEFAULT '', notes TEXT DEFAULT '',
      source_type TEXT DEFAULT 'manual', source_sms_id INTEGER,
      source_pdf_path TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS archive_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL DEFAULT '*', keyword TEXT NOT NULL, item_code TEXT NOT NULL,
      hit_count INTEGER NOT NULL DEFAULT 1, source TEXT NOT NULL DEFAULT 'learned',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(scope, keyword)
    );
  `);
  // cases 旧形状（schema.ts CREATE_CASES_TABLE：case_number TEXT NOT NULL UNIQUE）
  db.exec(CREATE_CASES_TABLE);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_cases_status ON cases(status)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_cases_next_hearing ON cases(next_hearing_at)`);
  // P0 回归护栏（@5057f8c）：直接用 schema.ts 生产 DDL（单一出处，含
  // `case_id INTEGER REFERENCES cases(id)`），保证外键形态与真库逐字一致。
  // 不建 call_recordings 索引——护栏用例不按索引查询。建在 cases 之后只是沿用
  // 生产 initDb 的建表序（真正吃外键的是 INSERT 与 DROP，非 CREATE）。
  db.exec(CREATE_CALL_RECORDINGS_TABLE);
}

export function createLegacyDb(file: string): LegacyDb {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  createLegacySchema(db);
  return db;
}

export interface SeedCase {
  case_number: string | null;
  court_name?: string | null;
  case_type?: string;
  stage?: string;
  title?: string | null;
  parties_json?: string;
  status?: string;
}
export interface SeedDoc {
  case_number: string | null;
  document_name?: string;
}
export interface SeedHearing {
  case_number: string;
  court_name?: string;
  hearing_time?: string;
}
/** 护栏种子：只喂 call_recordings 的 NOT NULL 最小列集（FK=ON 下 case_id 必须已存在或 NULL）。 */
export interface SeedCallRecording {
  case_id: number | null;
  device_serial?: string;
  call_start_ms?: number;
  status?: string;
}

export function seedLegacyRows(
  db: LegacyDb,
  opts: { cases?: SeedCase[]; docs?: SeedDoc[]; hearings?: SeedHearing[] },
): void {
  const insCase = db.prepare(
    `INSERT INTO cases (case_number, court_name, case_type, stage, title, parties_json, status)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const c of opts.cases ?? []) {
    insCase.run(
      c.case_number,
      c.court_name ?? null,
      c.case_type ?? 'unknown',
      c.stage ?? 'unknown',
      c.title ?? null,
      c.parties_json ?? '[]',
      c.status ?? 'active',
    );
  }
  const insDoc = db.prepare(
    `INSERT INTO court_documents (document_name, case_number, status) VALUES (?, ?, 'completed')`,
  );
  for (const d of opts.docs ?? []) {
    insDoc.run(d.document_name ?? '文书.pdf', d.case_number);
  }
  const insH = db.prepare(
    `INSERT INTO court_hearings (court_name, case_number, hearing_time) VALUES (?, ?, ?)`,
  );
  for (const h of opts.hearings ?? []) {
    insH.run(h.court_name ?? '某法院', h.case_number, h.hearing_time ?? '2026-10-01 09:00:00');
  }
}

/**
 * 护栏种子（@5057f8c P0）：往 call_recordings 插引用 cases 的行。
 * 独立窄函数而非并入 seedLegacyRows 的 opts——既有消费方（不关心录音的
 * 「不自动并档」用例等）行为零扰动；需要崩溃前提的用例显式调用，意图可读。
 */
export function seedLegacyCallRecordings(db: LegacyDb, rows: SeedCallRecording[]): void {
  const ins = db.prepare(
    `INSERT INTO call_recordings (device_serial, call_start_ms, status, case_id)
     VALUES (?, ?, ?, ?)`,
  );
  for (const r of rows) {
    ins.run(
      r.device_serial ?? 'GUARD-SERIAL',
      r.call_start_ms ?? 1757000000000,
      r.status ?? 'finalized',
      r.case_id,
    );
  }
}

/** 样例旧库内容：4 条案件（含脏 parties_json）、2 文书、1 开庭、2 录音（1 挂案 1 未挂案）。 */
export function seedDemoLegacyRows(db: LegacyDb): void {
  seedLegacyRows(db, {
    cases: [
      {
        case_number: '（2026）云0111民初2841号',
        court_name: '昆明市官渡区人民法院',
        stage: 'first_trial',
        parties_json:
          '[{"name":"张某","role":"unknown"},{"name":"某公司","role":"plaintiff"},{"name":"李某","role":"被告"},{"name":"王律师","role":"代理人"}]',
      },
      {
        case_number: '（2025）京0105民初12345号',
        court_name: '北京市朝阳区人民法院',
        stage: 'second_trial',
        parties_json: '[{"name":"张某","role":"unknown"}]',
      },
      {
        case_number: '（2024）沪0111执保88号',
        court_name: null,
        stage: 'unknown',
        parties_json: '[]',
      },
      {
        case_number: '（2023）粤0605民终999号',
        court_name: '佛山市中级人民法院',
        stage: 'second_trial',
        parties_json: 'not-json', // 脏数据：单行失败计数，不炸整迁移
      },
    ],
    docs: [
      { case_number: '(2026)云0111民初2841号', document_name: '判决书.pdf' }, // 半角写法
      { case_number: '（2099）不存在0000民初1号', document_name: '无主文书.pdf' },
    ],
    hearings: [{ case_number: '（2025）京0105民初12345号' }],
  });
  // P0 护栏（@5057f8c）：真库崩溃形态=「挂案的录音行存在时重建 cases」。
  // 1 行引用 case#1（DROP TABLE cases 的拦截源），1 行未挂案（NULL 不拦，
  // 同时钉死重建不误伤非引用行）。
  seedLegacyCallRecordings(db, [{ case_id: 1 }, { case_id: null }]);
}
