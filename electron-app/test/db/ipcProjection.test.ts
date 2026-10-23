/**
 * 任务 D · IPC 投影裁剪（Nick，2026-10-24）。
 *
 * 钉的不变量（三条，全部是「载荷」而非「功能」）：
 *  1. `documents:query` / `doc:groupsByCase` 的行**不含 ocr_text**（列表投影），
 *     但其余列一个不少——渲染层现成消费者不许静默缺字段；
 *  2. `callAudio:list` 的行**不含 asr_text / asr_dialogue_json / summary_text**，
 *     改为 `asr_brief`（substr 120 字），且 `q` 检索仍能命中 asr_text 全文（SQL 侧不受投影影响）；
 *  3. 两条详情通道（documents:getOcrText / callAudio:getAsrText）能取回全文，
 *     行不存在返回 null（不是抛错）；五层接线（service → main → preload → types）齐备。
 *
 * 零网络/设备/electron：临时 SQLite + setTestDbPath（documentService 先例）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3-multiple-ciphers';
import { setTestDbPath } from '../../src/db/connection';
import {
  CREATE_CASES_TABLE,
  CREATE_ARCHIVE_RULES_TABLE,
  CREATE_CASES_INDEXES,
  CREATE_ARCHIVE_RULES_INDEXES,
  COURT_DOCUMENTS_ADD_COLUMNS,
  COURT_DOCUMENTS_ADD_INDEXES,
} from '../../src/db/schema';
import {
  DOC_LIST_COLUMNS,
  queryDocuments,
  getDocumentsGroupedByArchiveItem,
  getDocumentOcrText,
} from '../../src/db/documentService';
import { ensureCallRecordingSchema } from '../../src/db/callRecordingService';
import {
  CR_LIST_COLUMNS,
  insertCapturing,
  finalizeRecording,
  updateAsr,
  updateSummaryText,
  listCallRecordings,
  getCallRecording,
  getCallRecordingAsrText,
} from '../../src/db/callRecordingService';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let tmpDir: string;
let dbFile: string;

/** 与 test/db/documentsQuery.test.ts 同构：base 表 + 幂等迁移列（测试库＝生产库形状） */
function makeTempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-proj-'));
  const file = path.join(dir, 'test.db');
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE sms (
      id INTEGER PRIMARY KEY AUTOINCREMENT, time TEXT, direction TEXT,
      number TEXT, content TEXT, device_id TEXT, android_id TEXT
    );
    CREATE TABLE calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT, time TEXT, direction TEXT, number TEXT,
      duration TEXT, device_id TEXT, recording_file TEXT, android_id TEXT
    );
    CREATE TABLE court_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT, sms_id INTEGER, original_url TEXT,
      document_name TEXT, file_path TEXT, file_size INTEGER DEFAULT 0,
      download_time TEXT, status TEXT DEFAULT 'completed',
      case_number TEXT, source_type TEXT DEFAULT 'sms'
    );
  `);
  db.exec(CREATE_CASES_TABLE);
  db.exec(CREATE_ARCHIVE_RULES_TABLE);
  for (const alter of COURT_DOCUMENTS_ADD_COLUMNS) {
    try {
      db.exec(alter);
    } catch {
      /* 列已存在，幂等 */
    }
  }
  for (const s of [...CREATE_CASES_INDEXES, ...CREATE_ARCHIVE_RULES_INDEXES, ...COURT_DOCUMENTS_ADD_INDEXES]) {
    db.exec(s);
  }
  ensureCallRecordingSchema(db);
  db.close();
  return file;
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-proj-root-'));
  dbFile = makeTempDb();
  setTestDbPath(dbFile);
});

afterEach(() => {
  setTestDbPath(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(path.dirname(dbFile), { recursive: true, force: true });
});

function insertDoc(over: { name?: string; caseNumber?: string | null; ocrText?: string | null; archiveItem?: string | null } = {}): number {
  const db = new Database(dbFile);
  try {
    const r = db
      .prepare(
        `INSERT INTO court_documents
           (document_name, file_path, download_time, case_number, source_type, doc_type, ocr_text, ocr_status, archive_item)
         VALUES (?, ?, '2026-01-01T00:00:00.000Z', ?, 'sms', 'judgment', ?, 'completed', ?)`,
      )
      .run(
        over.name ?? 'doc.pdf',
        'D:\\d\\doc.pdf',
        over.caseNumber === undefined ? '（2026）测1号' : over.caseNumber,
        over.ocrText ?? null,
        over.archiveItem ?? null,
      );
    return Number(r.lastInsertRowid);
  } finally {
    db.close();
  }
}

function seedRecording(over: { number?: string } = {}): number {
  const id = insertCapturing(
    {
      device_serial: 'SERIAL_PROJ',
      device_name: '测试机',
      number: over.number ?? '02112368',
      direction: 'out',
      call_start_ms: 1789090927969,
      audio_source: 'voice-call',
      tmp_path: path.join(tmpDir, 'cap.raw.wav'),
    },
    dbFile,
  );
  finalizeRecording(
    id,
    {
      status: 'finalized',
      call_end_ms: 1789090927969 + 38000,
      bill_duration_sec: 38,
      captured_sec: 33.2,
      raw_path: path.join(tmpDir, `${id}.raw.wav`),
      raw_size: 1_000_000,
      raw_sha256: 'a'.repeat(64),
      master_path: path.join(tmpDir, `${id}.wav`),
      master_size: 500_000,
      master_sha256: 'b'.repeat(64),
      sample_rate: 16000,
      channels: 1,
      raw_expires_ms: Date.now() + 7 * 864e5,
    },
    dbFile,
  );
  return id;
}

/* ================================================================== */
/* ① documentService 列表投影                                          */
/* ================================================================== */

describe('任务 D · documentService 列表投影', () => {
  it('queryDocuments 行不含 ocr_text，但列表消费列一个不少', () => {
    const huge = 'OCR'.repeat(50_000);
    const id = insertDoc({ name: 'A判决书.pdf', ocrText: huge });
    const res = queryDocuments({});
    expect('error' in res).toBe(false);
    const row = (res as unknown as { rows: Record<string, unknown>[] }).rows.find((r) => r.id === id)!;
    expect(row).toBeTruthy();
    expect('ocr_text' in row).toBe(false);
    // 列表页/短信页/传票缓存真消费的列必须都在
    for (const k of [
      'id', 'document_name', 'doc_title', 'doc_type', 'archive_item', 'classifier_src',
      'case_number', 'case_id', 'download_time', 'file_path', 'file_size',
      'content_hash', 'source_type', 'sms_id', 'original_url', 'status', 'sort_order',
      'ocr_status', 'ocr_model', 'ocr_at',
    ]) {
      expect(Object.prototype.hasOwnProperty.call(row, k), `缺列 ${k}`).toBe(true);
    }
    // 装饰列仍由出口强制附加
    expect(row).toHaveProperty('doc_type_label');
    expect(row).toHaveProperty('archive_item_name');
  });

  it('doc:groupsByCase 走同一投影（分组行同样不含 ocr_text）', () => {
    insertDoc({ name: '甲.pdf', caseNumber: '（2026）测2号', ocrText: 'OCR全文', archiveItem: 'p02' });
    const groups = getDocumentsGroupedByArchiveItem('（2026）测2号');
    const docs = groups.flatMap((g) => g.docs) as unknown as Array<Record<string, unknown>>;
    expect(docs).toHaveLength(1);
    expect('ocr_text' in docs[0]).toBe(false);
    expect(docs[0].document_name).toBe('甲.pdf');
  });

  it('DOC_LIST_COLUMNS 常量为显式列名，且不含 ocr_text（反向钉：防止有人加回 *）', () => {
    expect(DOC_LIST_COLUMNS).not.toMatch(/\*/);
    expect(DOC_LIST_COLUMNS).not.toContain('ocr_text');
    // 只在生产库存在的列不得进投影（测试夹具不建，会 no such column）
    for (const risky of ['fee_deadline', 'fee_amount', 'case_number_id']) {
      expect(DOC_LIST_COLUMNS).not.toContain(risky);
    }
  });

  it('getDocumentOcrText：按需读回全文 / 状态；行不存在 → null（不抛）', () => {
    const id = insertDoc({ name: 'B.pdf', ocrText: '这是全文' });
    const row = getDocumentOcrText(id);
    expect(row).not.toBeNull();
    expect(row!.ocr_text).toBe('这是全文');
    expect(row!.ocr_status).toBe('completed');
    expect(getDocumentOcrText(999_999)).toBeNull();
    expect(getDocumentOcrText(Number.NaN)).toBeNull();
  });
});

/* ================================================================== */
/* ② callRecordingService 列表投影                                     */
/* ================================================================== */

describe('任务 D · callRecordingService 列表投影', () => {
  it('listCallRecordings 行不含三列大文本，改带 asr_brief 摘要', () => {
    const id = seedRecording();
    const longText = '转'.repeat(500);
    updateAsr(id, { asr_status: 'done', asr_text: longText }, dbFile);
    const row = listCallRecordings({}, dbFile).rows.find((r) => r.id === id)!;
    expect(row).toBeTruthy();
    for (const k of ['asr_text', 'asr_dialogue_json', 'summary_text']) {
      expect(k in row, `列表行不该带 ${k}`).toBe(false);
    }
    expect(row.asr_brief).toHaveLength(120);
    expect(row.asr_brief).toBe(longText.slice(0, 120));
  });

  it('列表投影保留列表/工作区真消费的列（时长、可播、关联、完整性、校订）', () => {
    const id = seedRecording();
    updateAsr(id, {
      asr_status: 'done',
      asr_text: '甲乙',
      asr_dialogue_json: JSON.stringify({ mode: 'dialogue', segments: [] }),
    }, dbFile);
    const row = listCallRecordings({}, dbFile).rows.find((r) => r.id === id)! as Record<string, unknown>;
    for (const k of [
      'id', 'device_serial', 'number', 'contact_name', 'direction', 'call_start_ms',
      'bill_duration_sec', 'captured_sec', 'status', 'keep_decision', 'asr_status', 'asr_error',
      'case_id', 'master_path', 'integrity_json', 'truncated', 'channels',
      'court_phone_id', 'court_match_confidence', 'court_match_reason',
      'raw_path', 'raw_sha256', 'master_sha256', 'corrections_json', 'summary_status',
    ]) {
      expect(Object.prototype.hasOwnProperty.call(row, k), `缺列 ${k}`).toBe(true);
    }
  });

  it('q 检索仍命中 asr_text 全文（投影只影响传输列，不影响 WHERE）', () => {
    const hit = seedRecording({ number: '13800000001' });
    const miss = seedRecording({ number: '13800000002' });
    updateAsr(hit, { asr_status: 'done', asr_text: '请按一继续' }, dbFile);
    updateAsr(miss, { asr_status: 'done', asr_text: '完全无关内容' }, dbFile);
    const ids = listCallRecordings({ q: '请按一' }, dbFile).rows.map((r) => r.id);
    expect(ids).toEqual([hit]);
  });

  it('asr_text 为 NULL 时 asr_brief 退化为空串（不是 null，模板可直接 v-if）', () => {
    const id = seedRecording();
    const row = listCallRecordings({}, dbFile).rows.find((r) => r.id === id)!;
    expect(row.asr_brief).toBe('');
  });

  it('CR_LIST_COLUMNS 常量为显式列名，不含三列大文本', () => {
    expect(CR_LIST_COLUMNS).not.toMatch(/\*/);
    for (const k of ['asr_text', 'asr_dialogue_json', 'summary_text']) {
      // 只允许作为 substr 参数出现（asr_brief 的取数式）
      const bare = new RegExp(`(^|[^_\\w])${k}(?![\\w])`);
      const hit = CR_LIST_COLUMNS.match(new RegExp(`${k}`, 'g')) ?? [];
      if (hit.length) expect(CR_LIST_COLUMNS).toContain(`substr(IFNULL(${k}, '')`);
      expect(bare.test(CR_LIST_COLUMNS.replace(`substr(IFNULL(${k}, '')`, ''))).toBe(false);
    }
  });

  it('getCallRecordingAsrText：读回全文/分段/纪要/校订；行不存在 → null', () => {
    const id = seedRecording();
    updateAsr(id, {
      asr_status: 'done',
      asr_text: '整片全文',
      asr_dialogue_json: JSON.stringify({ mode: 'dialogue', segments: [] }),
    }, dbFile);
    updateSummaryText(id, '纪要全文', dbFile);
    const row = getCallRecordingAsrText(id);
    expect(row).not.toBeNull();
    expect(row!.asr_text).toBe('整片全文');
    expect(row!.asr_dialogue_json).toContain('dialogue');
    expect(row!.summary_text).toBe('纪要全文');
    expect(row!.corrections_json).toBeNull();
    expect(getCallRecordingAsrText(999_999)).toBeNull();
    expect(getCallRecordingAsrText(Number.NaN)).toBeNull();
  });

  it("详情通道（callAudio:get）不受影响：getCallRecording 仍是完整行", () => {
    const id = seedRecording();
    updateAsr(id, { asr_status: 'done', asr_text: '全文在详情' }, dbFile);
    const row = getCallRecording(id)!;
    expect(row.asr_text).toBe('全文在详情');
    expect(row).toHaveProperty('asr_dialogue_json');
    expect(row).toHaveProperty('summary_text');
  });
});

/* ================================================================== */
/* ③ 五层接线（service → main → preload → types）                       */
/* ================================================================== */

describe('任务 D · 五层接线守卫', () => {
  it('main.js：两个详情 handler 注册且薄转发（零 SQL、零整形）', () => {
    const main = readSrc('src/main.js');
    for (const [ch, fn] of [
      ['documents:getOcrText', 'getDocumentOcrText'],
      ['callAudio:getAsrText', 'callAudioGetAsrText'],
    ] as const) {
      const idx = main.indexOf(`ipcMain.handle('${ch}'`);
      expect(idx, `缺 ${ch} handler`).toBeGreaterThan(-1);
      const body = main.slice(idx, main.indexOf(');', idx) + 2);
      expect(body).toContain(fn);
      expect(body).not.toMatch(/SELECT|\.map\(|\.filter\(/);
    }
  });

  it('preload：两桥就位且通道名逐字一致', () => {
    const preload = readSrc('src/preload.js');
    expect(preload).toContain("documentsGetOcrText: (id) => ipcRenderer.invoke('documents:getOcrText', id)");
    expect(preload).toContain("callAudioGetAsrText: (id) => ipcRenderer.invoke('callAudio:getAsrText', id)");
  });

  it('types.d.ts：两成员声明 + 形状别名转发就位', () => {
    const types = readSrc('src/types.d.ts');
    expect(types).toContain('documentsGetOcrText: (id: number) => Promise<DocumentOcrTextRow | null>');
    expect(types).toContain('callAudioGetAsrText: (id: number) => Promise<{ ok: boolean; error?: string; row: CallRecordingAsrTextRow | null }>');
    expect(types).toContain('DocumentOcrTextRow as _DocumentOcrTextRow');
    expect(types).toContain('type DocumentOcrTextRow = _DocumentOcrTextRow;');
    expect(types).toContain('CallRecordingListRow as DbCallRecordingListRow');
    // 列表桥的行类型必须是投影行（不是完整行）
    expect(types).toContain('rows: CallRecordingListRow[]');
    expect(types).not.toContain('rows: CallAudioListRow[]');
  });

  it('service 侧无第二份 SELECT *：两个列表读点都用投影常量', () => {
    const docSvc = readSrc('src/db/documentService.ts');
    expect(docSvc).toContain('SELECT ${DOC_LIST_COLUMNS} FROM court_documents${whereSql}');
    expect(docSvc).toContain('SELECT ${DOC_LIST_COLUMNS} FROM court_documents\n          WHERE case_number = ?');
    const crSvc = readSrc('src/db/callRecordingService.ts');
    expect(crSvc).toContain('SELECT ${CR_LIST_COLUMNS} FROM call_recordings ${whereSql}');
  });
});
