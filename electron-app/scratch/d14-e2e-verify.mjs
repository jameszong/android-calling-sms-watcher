/**
 * D14 端到端验证（只读）。
 * 用法: node scratch/d14-e2e-verify.mjs [dbPath]
 * 只开 readonly 连接，绝不写入（不设 journal_mode，不建表，不跑迁移）。
 */
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3-multiple-ciphers');

const dbPath =
  process.argv[2] ||
  path.join(os.homedir(), 'AppData', 'Roaming', 'Android Phone Monitor', 'android_monitor.db');

const out = [];
const log = (...a) => out.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x, null, 2))).join(' '));

let db;
try {
  db = new Database(dbPath, { readonly: true, fileMustExist: true });
} catch (e) {
  console.error('打开数据库失败:', e.message);
  process.exit(2);
}
log('DB:', dbPath);

const hasTable = (t) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
const cols = (t) =>
  hasTable(t) ? db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name) : [];

/* ---------- 0. 环境 ---------- */
const settings = {};
if (hasTable('settings')) {
  for (const r of db.prepare('SELECT key, value FROM settings').all()) settings[r.key] = r.value;
}
const keyLike = Object.keys(settings).filter((k) => /api.?key|apikey|vision|ocr|ai/i.test(k));
log('\n=== 0. 环境 ===');
log('settings 中 AI 相关键:', keyLike.map((k) => `${k}=${settings[k] ? `[len ${String(settings[k]).length}]` : '(空)'}`));
log('court_documents 列:', cols('court_documents').join(', '));
log('court_numbers 列:', cols('court_numbers').join(', '));

/* ---------- 1. 找测试文书（按名字 + 最近 id，再兜底按 doc_type/时间） ---------- */
log('\n=== 1. 模拟文书 ===');
const doc =
  db
    .prepare(
      `SELECT * FROM court_documents
        WHERE document_name = '测试受理通知书.pdf'
        ORDER BY id DESC LIMIT 1`,
    )
    .get() ||
  db
    .prepare(
      `SELECT * FROM court_documents
        WHERE document_name LIKE '%测试%' OR file_path LIKE '%测试受理%'
        ORDER BY id DESC LIMIT 1`,
    )
    .get();

if (!doc) {
  log('!! 未找到「测试受理通知书.pdf」');
  const recent = db
    .prepare(
      `SELECT id, document_name, doc_type, ocr_status, case_id, download_time
         FROM court_documents ORDER BY id DESC LIMIT 8`,
    )
    .all();
  log('最近 8 条文书:', recent);
  log(
    'court_numbers 现状:',
    hasTable('court_numbers')
      ? db
          .prepare(
            `SELECT id, court_id, normalized_number, department, confidence, verified,
                    source_doc_id, created_at FROM court_numbers ORDER BY id DESC LIMIT 10`,
          )
          .all()
      : '(无表)',
  );
  finish();
}
if (!doc) throw new Error('unreachable');

log('命中文书:', {
  id: doc.id,
  document_name: doc.document_name,
  doc_type: doc.doc_type,
  case_id: doc.case_id,
  file_path: doc.file_path,
  content_hash: doc.content_hash,
  ocr_status: doc.ocr_status,
  ocr_model: doc.ocr_model,
  ocr_at: doc.ocr_at,
  ocr_text_len: doc.ocr_text ? doc.ocr_text.length : 0,
  download_time: doc.download_time,
});
const ocrText = doc.ocr_text || '';
const TARGET = '08745678901';
log('ocr_text 含 0874-5678901 :', /0874[-\s]?5678901/.test(ocrText));
log('ocr_text 含 宣威市人民法院 :', ocrText.includes('宣威市人民法院'));

/* ---------- 2. 数字边界/正文扫描：所有座机候选 ---------- */
const candidates = [...new Set(ocrText.match(/(?<!\d)0\d{2,3}-\d{7,8}(?!\d)/g) || [])];
log('正文中正则座机候选:', candidates);

/* ---------- 3. court_numbers 提取结果 ---------- */
log('\n=== 3. court_numbers ===');
const phonesByDoc = hasTable('court_numbers')
  ? db
      .prepare(
        `SELECT cn.id, cn.court_id, cn.normalized_number, cn.department, cn.confidence,
                cn.verified, cn.note, cn.source_doc_id, cn.created_at, ct.name AS court_name
           FROM court_numbers cn LEFT JOIN court ct ON ct.id = cn.court_id
          WHERE cn.source_doc_id = ?
          ORDER BY cn.id`,
      )
      .all(doc.id)
  : [];
log(`source_doc_id=${doc.id} 的电话行数:`, phonesByDoc.length);
for (const p of phonesByDoc) log('  ', p);

// 兜底：该法院下所有号码（看是否有行被写但 source_doc_id 未回填）
let courtId = null;
if (doc.case_id && hasTable('case_court')) {
  const cc = db
    .prepare('SELECT court_id, is_current FROM case_court WHERE case_id = ? ORDER BY is_current DESC')
    .all(doc.case_id);
  log(`case_court(case_id=${doc.case_id}):`, cc);
  courtId = cc.find((r) => r.is_current === 1)?.court_id ?? cc[0]?.court_id ?? null;
}
if (courtId != null && hasTable('court_numbers')) {
  const all = db
    .prepare(
      `SELECT id, normalized_number, department, confidence, verified, source_doc_id, created_at
         FROM court_numbers WHERE court_id = ? ORDER BY id`,
    )
    .all(courtId);
  log(`court_id=${courtId} 下全部号码 (${all.length}):`, all);
}

/* ---------- 4. 时间轴事件（caseDomain timelineV2 的 court_phone 投影） ---------- */
log('\n=== 4. 时间轴 court_phone 投影 ===');
if (doc.case_id && hasTable('court_numbers') && hasTable('case_court')) {
  const ev = db
    .prepare(
      `SELECT cn.id, cn.normalized_number, cn.department, cn.confidence, cn.source_doc_id,
              cn.court_id, cc.case_id, cc.is_current, d.document_name, d.ocr_at
         FROM court_numbers cn
         JOIN case_court cc ON cc.court_id = cn.court_id
         LEFT JOIN court_documents d ON d.id = cn.source_doc_id
        WHERE cc.case_id = ? AND cc.is_current = 1 AND cn.source_doc_id IS NOT NULL
        ORDER BY cn.id`,
    )
    .all(doc.case_id);
  log(`case_id=${doc.case_id} 的 court_phone 事件数:`, ev.length);
  for (const e of ev) log('  ', e);
} else {
  log('跳过：文书未归案或无相关表');
}

/* ---------- 5. OCR 队列残留 ---------- */
log('\n=== 5. OCR 状态分布 & 其他新文书 ===');
if (hasTable('court_documents')) {
  log(
    'ocr_status 分布:',
    db.prepare('SELECT ocr_status, COUNT(*) n FROM court_documents GROUP BY ocr_status').all(),
  );
  log(
    '最近 5 条文书:',
    db
      .prepare(
        `SELECT id, document_name, doc_type, ocr_status, case_id, ocr_at, download_time
           FROM court_documents ORDER BY id DESC LIMIT 5`,
      )
      .all(),
  );
}

finish();

function finish() {
  db.close();
  console.log(out.join('\n'));
  process.exit(0);
}
