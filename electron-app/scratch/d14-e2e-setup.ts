/**
 * D14 端到端测试夹具：把「宣威市人民法院 受理通知书」注入用户库，跑通
 * OCR → 法院电话提取 → 时间轴 全链。
 *
 * 为什么这样注入（而不是走 addCourtDocument）：
 *  - `src/database.js` 顶层就调 `app.getPath('userData')`，纯 Node 下无法 import；
 *  - `enrichDocumentOnInsert`（生产入库编排）会顺带 `moveFileToCorrectArchiveFolder`
 *    把 PDF 从 scratch 挪到下载目录——夹具文件应当留在原地可复查；
 *  - 因此本脚本用 SQL 插入行（幂等：先按 content_hash / document_name 查重），
 *    再调 **与自动队列同一个执行体** `ocrDocumentFullText()`，其内部成功后仍会
 *    `scheduleCourtPhoneExtraction()`（D14-3 真实链路，未走捷径）。
 *
 * 注意：真实的「自动 OCR」只在入库编排点触发；直接 SQL 注入的行不会被启动扫描
 * 拾起（documentService 明确不做启动全库 OCR）。故这里显式调用一次执行体。
 */
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from '../src/db/connection';
import {
  sha256File,
  ocrDocumentFullText,
  flushCourtPhoneExtractionQueue,
} from '../src/db/documentService';
import { ensureCaseFromCaseNumber, getCaseTimelineV2 } from '../src/db/caseDomain';
import { initSettingsService, loadVisionApiConfig } from '../src/settingsService';

const CASE_NUMBER = '（2026）云0381民初1234号';
const COURT_NAME = '宣威市人民法院';
const TARGET_PHONE = '08745678901';
const PDF_PATH = path.resolve('scratch/test-d14-acceptance.pdf');

const dbPath = path.join(process.env.APPDATA as string, 'Android Phone Monitor', 'android_monitor.db');
if (!fs.existsSync(dbPath)) throw new Error(`用户库不存在: ${dbPath}`);
if (!fs.existsSync(PDF_PATH)) throw new Error(`PDF 不存在: ${PDF_PATH}`);

/* ---------- 接线 settingsService（OCR 执行体从这里读 AI 配置） ---------- */
// 与 main.js 的接线同口径：从 settings 表读；userDataDir 用同一目录。
const readSetting = (key: string, def = ''): string => {
  const db = openDb(dbPath);
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : def;
  } finally {
    db.close();
  }
};
initSettingsService({
  getSetting: readSetting,
  getAllSettings: () => {
    const db = openDb(dbPath);
    try {
      const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>;
      return Object.fromEntries(rows.map((r) => [r.key, r.value]));
    } finally {
      db.close();
    }
  },
  userDataDir: () => path.dirname(dbPath),
  setSetting: (key, value) => {
    const db = openDb(dbPath);
    try {
      db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
    } finally {
      db.close();
    }
  },
});

/* ---------- 1) 法院（已存在则不建） ---------- */
let db = openDb(dbPath);
let courtId: number;
try {
  const existing = db.prepare('SELECT id FROM court WHERE name = ?').get(COURT_NAME) as
    | { id: number }
    | undefined;
  if (existing) {
    courtId = existing.id;
  } else {
    const info = db
      .prepare(
        `INSERT INTO court (name, level, standard_code, created_source, created_at, updated_at)
         VALUES (?, '基层人民法院', '云0381', 'test_fixture', datetime('now'), datetime('now'))`,
      )
      .run(COURT_NAME);
    courtId = Number(info.lastInsertRowid);
  }
} finally {
  db.close();
}

/* ---------- 2) 案件（唯一建档入口；按代字自动挂当前法院） ---------- */
const caseRow = ensureCaseFromCaseNumber(CASE_NUMBER, { court_name: COURT_NAME }, dbPath);
const caseId = caseRow.id;

// 当前法院保险：如果代字没能解析出法院，显式补一条 case_court 当前行
db = openDb(dbPath);
try {
  const cur = db
    .prepare('SELECT court_id FROM case_court WHERE case_id = ? AND is_current = 1')
    .get(caseId) as { court_id: number } | undefined;
  if (!cur) {
    db.prepare(
      `INSERT INTO case_court (case_id, court_id, is_current, valid_from, source)
       VALUES (?, ?, 1, datetime('now'), 'test_fixture')`,
    ).run(caseId, courtId);
  } else if (cur.court_id !== courtId) {
    console.warn(`注意：本案当前法院为 ${cur.court_id}（与夹具法院 ${courtId} 不同），以案件为准`);
  }
} finally {
  db.close();
}

// 主案号行 id（时间轴文书事件想挂到具体案号上时需要；缺失不影响 D14 验收）
db = openDb(dbPath);
let caseNumberId: number | null = null;
try {
  const cn = db
    .prepare('SELECT id FROM case_number WHERE case_id = ? AND is_primary = 1')
    .get(caseId) as { id: number } | undefined;
  caseNumberId = cn?.id ?? null;
} finally {
  db.close();
}

/* ---------- 3) SHA-256 + 文书行（幂等） ---------- */
const contentHash = sha256File(PDF_PATH);
if (!contentHash) throw new Error('content_hash 计算失败');
const fileSize = fs.statSync(PDF_PATH).size;

db = openDb(dbPath);
let docId: number;
let insertedNew = false;
try {
  const byHash = db
    .prepare('SELECT id FROM court_documents WHERE content_hash = ? LIMIT 1')
    .get(contentHash) as { id: number } | undefined;
  const byName = db
    .prepare(`SELECT id FROM court_documents WHERE document_name = '测试受理通知书.pdf' AND file_path = ? LIMIT 1`)
    .get(PDF_PATH) as { id: number } | undefined;

  const hit = byHash ?? byName;
  if (hit) {
    docId = hit.id;
    // 已存在（夹具重跑）：只校正路径/大小/归案，其余字段不覆盖
    db.prepare(
      `UPDATE court_documents
          SET file_path = ?, file_size = ?, case_id = ?, case_number_id = ?, case_number = ?
        WHERE id = ?`,
    ).run(PDF_PATH, fileSize, caseId, caseNumberId, CASE_NUMBER, docId);
    console.log(`[fixture] 复用已有文书 #${docId}（content_hash 已存在）`);
  } else {
    const info = db
      .prepare(
        `INSERT INTO court_documents
           (document_name, file_path, file_size, download_time, status, source_type,
            case_number, case_id, case_number_id, doc_type, doc_title, archive_item,
            classifier_src, content_hash, sort_order, ocr_status)
         VALUES (?, ?, ?, datetime('now','localtime'), 'completed', 'manual_upload',
                 ?, ?, ?, 'acceptance', '受理通知书', 'p01',
                 'manual', ?, 0, 'pending')`,
      )
      .run('测试受理通知书.pdf', PDF_PATH, fileSize, CASE_NUMBER, caseId, caseNumberId, contentHash);
    docId = Number(info.lastInsertRowid);
    insertedNew = true;
  }
} finally {
  db.close();
}

/* ---------- 4) 触发 OCR（与自动队列同一执行体） ---------- */
const cfg = loadVisionApiConfig();
console.log(`[fixture] AI 配置：${cfg.apiKey ? '已配置 key' : '未配置 key'}，model=${cfg.model}`);

const before = (() => {
  const d = openDb(dbPath);
  try {
    return d.prepare('SELECT ocr_status, ocr_text FROM court_documents WHERE id = ?').get(docId) as {
      ocr_status: string | null;
      ocr_text: string | null;
    };
  } finally {
    d.close();
  }
})();

// 夹具重跑时若已 completed，先复位让 OCR 真跑一次（否则执行体会幂等跳过）
if (before.ocr_status === 'completed') {
  const d = openDb(dbPath);
  try {
    d.prepare(`UPDATE court_documents SET ocr_status = 'pending', ocr_text = NULL WHERE id = ?`).run(docId);
  } finally {
    d.close();
  }
}

const ocrOutcome = await ocrDocumentFullText(docId, dbPath);
await flushCourtPhoneExtractionQueue();

/* ---------- 5) 结果核验 ---------- */
db = openDb(dbPath);
const docAfter = db
  .prepare('SELECT ocr_status, ocr_model, ocr_at, length(ocr_text) AS text_len FROM court_documents WHERE id = ?')
  .get(docId);
const numbers = db
  .prepare(
    `SELECT id, court_id, normalized_number, department, confidence, verified, source_doc_id
       FROM court_numbers WHERE court_id = ? ORDER BY id`,
  )
  .all(courtId);
const caseCourtCur = db
  .prepare('SELECT court_id, is_current, source FROM case_court WHERE case_id = ? AND is_current = 1')
  .get(caseId);
db.close();

const timeline = getCaseTimelineV2({ caseId }, dbPath);
const phoneEvents = Array.isArray(timeline)
  ? timeline.filter((e: { kind: string }) => e.kind === 'court_phone')
  : timeline;

const target = (numbers as Array<{ normalized_number: string }>).find((n) =>
  n.normalized_number.includes(TARGET_PHONE),
);

console.log(
  JSON.stringify(
    {
      dbPath,
      pdfPath: PDF_PATH,
      contentHash,
      fileSize,
      docId,
      insertedNew,
      courtId,
      caseId,
      caseNumberId,
      caseCourtCurrent: caseCourtCur,
      ocr: { outcome: ocrOutcome, row: docAfter },
      courtNumbers: numbers,
      targetPhoneFound: !!target,
      timelinePhoneEvents: phoneEvents,
      assertions: {
        'ocr_status=completed': (docAfter as { ocr_status: string }).ocr_status === 'completed',
        'court_numbers 含 08745678901': !!target,
        "department='立案庭'":
          (target as { department: string | null } | undefined)?.department === '立案庭',
        'confidence=0.7':
          Math.abs(((target as { confidence: number } | undefined)?.confidence ?? 0) - 0.7) < 1e-9,
        'source_doc_id=docId':
          (target as { source_doc_id: number } | undefined)?.source_doc_id === docId,
        '时间轴出现 court_phone 事件': Array.isArray(phoneEvents) && phoneEvents.length > 0,
      },
    },
    null,
    2,
  ),
);
