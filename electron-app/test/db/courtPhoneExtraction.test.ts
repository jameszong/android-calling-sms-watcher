/**
 * D14-3：法院电话写入路径集成测试（真实 SQLite 临时库，零网络/零设备）。
 *
 * 纯函数层（正则/部门/归一）已由 test/phoneExtractor.test.ts 覆盖；本文件只钉
 * **写库语义**——即 documentService 的电话提取实现体与 court_numbers 的交互：
 *
 *  A. 号码入库：归一后落库（去连字符）、department/confidence/source_doc_id 三扩展字段回填；
 *  B. 去重：同一文书重复提取、不同文书同号 ⇒ 同 (court_id, normalized_number) 只一行；
 *  C. 人工数据保护：verified=1 的行不被自动提取覆写 department（D14-1 语义）；
 *  D. 跳过分支：文书未归案 / 案件无当前法院 / 未 OCR / 文书不存在；
 *  E. 无号码文本 ⇒ success:true saved:0（不是失败）。
 *
 * 模式沿用 test/db/caseDomainCourtNumbers.test.ts：vi.mock('electron') + 真 initDb +
 * better-sqlite3 直连临时库。
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-d143-phones-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

const dbFile = path.join(tmpDir, 'android_monitor.db');

// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const dbMod: { initDb: () => void } = await import('../../src/database.js');

const ds = await import('../../src/db/documentService');
const cd = await import('../../src/db/caseDomain');
const { upsertCaseFromCaseNumber } = await import('../../src/db/caseService');

type SqliteDb = InstanceType<typeof Database>;

function open(): SqliteDb {
  return new Database(dbFile);
}
function run(sql: string, ...p: unknown[]): void {
  const db = open();
  try {
    db.prepare(sql).run(...p);
  } finally {
    db.close();
  }
}
function get<T>(sql: string, ...p: unknown[]): T | undefined {
  const db = open();
  try {
    return db.prepare(sql).get(...p) as T | undefined;
  } finally {
    db.close();
  }
}
function all<T>(sql: string, ...p: unknown[]): T[] {
  const db = open();
  try {
    return db.prepare(sql).all(...p) as T[];
  } finally {
    db.close();
  }
}

/** 建法院（名称唯一计数器防撞 court.name UNIQUE） */
let courtSeq = 0;
function mkCourt(): number {
  courtSeq += 1;
  const r = cd.saveCourt({ name: `D143法院${courtSeq}` }, dbFile) as { courtId?: number; error?: string };
  if (r.courtId === undefined) throw new Error(`saveCourt 失败：${JSON.stringify(r)}`);
  return r.courtId;
}

/** 建案 + 当前法院 + 一份带 ocr_text 的文书；返回 { caseId, courtId, docId } */
let caseSeq = 0;
function mkCaseWithDoc(opts: {
  ocrText: string | null;
  docType?: string | null;
  withCourt?: boolean;
  caseId?: number;
  courtId?: number;
}): { caseId: number; courtId: number | null; docId: number } {
  caseSeq += 1;
  const caseId =
    opts.caseId ?? upsertCaseFromCaseNumber(`（2026）云0143民初${caseSeq}号`, {}, dbFile).id;
  let courtId: number | null = opts.courtId ?? null;
  if (opts.withCourt !== false) {
    courtId = courtId ?? mkCourt();
    const r = cd.setCaseCourt({ caseId, courtId }, dbFile) as { ok?: boolean; error?: string };
    if (!r.ok) throw new Error(`setCaseCourt 失败：${JSON.stringify(r)}`);
  }
  const db = open();
  let docId: number;
  try {
    const info = db
      .prepare(
        `INSERT INTO court_documents (document_name, case_id, doc_type, ocr_text, ocr_status)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run('D143测试文书.pdf', caseId, opts.docType ?? null, opts.ocrText, opts.ocrText ? 'completed' : 'pending');
    docId = Number(info.lastInsertRowid);
  } finally {
    db.close();
  }
  return { caseId, courtId, docId };
}

function courtNumbers(courtId: number): Array<{
  normalized_number: string;
  department: string | null;
  confidence: number | null;
  source_doc_id: number | null;
  verified: number | null;
  note: string | null;
}> {
  return all(
    `SELECT normalized_number, department, confidence, source_doc_id, verified, note
       FROM court_numbers WHERE court_id = ? ORDER BY normalized_number`,
    courtId,
  );
}

beforeAll(() => {
  dbMod.initDb();
});

beforeEach(() => {
  const db = open();
  try {
    db.exec('DELETE FROM court_numbers');
    db.exec('DELETE FROM court_documents');
  } finally {
    db.close();
  }
});

describe('D14-3 电话写入路径 · 入库与扩展字段', () => {
  it('归一后落库并回填 department/confidence/source_doc_id', async () => {
    const { courtId, docId } = mkCaseWithDoc({
      ocrText: '本院联系电话：0871-1234567，请与审判庭联系。',
      docType: 'summons',
    });
    const out = await ds.extractCourtPhonesForDocument(docId, dbFile);
    expect(out).toMatchObject({ success: true, saved: 1, extracted: 1 });

    const rows = courtNumbers(courtId!);
    expect(rows).toHaveLength(1);
    expect(rows[0].normalized_number).toBe('08711234567'); // 去连字符、保留区号 0
    expect(rows[0].department).toBe('审判庭');
    expect(rows[0].confidence).toBe(0.7);
    expect(rows[0].source_doc_id).toBe(docId);
  });

  it('交费通知书 → 财务室；受理通知书 → 立案庭', async () => {
    const a = mkCaseWithDoc({ ocrText: '010-11112222', docType: 'fee_notice' });
    expect(await ds.extractCourtPhonesForDocument(a.docId, dbFile)).toMatchObject({ saved: 1 });
    expect(courtNumbers(a.courtId!)[0].department).toBe('财务室');

    const b = mkCaseWithDoc({ ocrText: '010-33334444', docType: 'acceptance' });
    expect(await ds.extractCourtPhonesForDocument(b.docId, dbFile)).toMatchObject({ saved: 1 });
    expect(courtNumbers(b.courtId!)[0].department).toBe('立案庭');
  });

  it('文书无 doc_type 映射 ⇒ department 为 NULL 但号码照常入库', async () => {
    const { courtId, docId } = mkCaseWithDoc({ ocrText: '010-55556666', docType: 'judgment' });
    expect(await ds.extractCourtPhonesForDocument(docId, dbFile)).toMatchObject({ saved: 1 });
    const rows = courtNumbers(courtId!);
    expect(rows[0].department).toBeNull();
    expect(rows[0].confidence).toBe(0.7);
  });
});

describe('D14-3 电话写入路径 · 去重', () => {
  it('同一文书重复提取 ⇒ 仍只一行（UNIQUE 去重）', async () => {
    const { courtId, docId } = mkCaseWithDoc({ ocrText: '电话 010-12345678', docType: 'summons' });
    await ds.extractCourtPhonesForDocument(docId, dbFile);
    await ds.extractCourtPhonesForDocument(docId, dbFile);
    expect(courtNumbers(courtId!)).toHaveLength(1);
  });

  it('同一文书内号码重复出现 ⇒ 只入库一次', async () => {
    const { courtId, docId } = mkCaseWithDoc({
      ocrText: '电话 010-12345678；备用 010-12345678；再备用 010-12345678。',
      docType: 'summons',
    });
    const out = await ds.extractCourtPhonesForDocument(docId, dbFile);
    expect(out).toMatchObject({ saved: 1, extracted: 1 });
    expect(courtNumbers(courtId!)).toHaveLength(1);
  });

  it('不同文书同号 ⇒ 同法院仍只一行，source_doc_id 更新为后者', async () => {
    const first = mkCaseWithDoc({ ocrText: '电话 010-12345678', docType: 'summons' });
    await ds.extractCourtPhonesForDocument(first.docId, dbFile);

    // 同案第二份文书（同法院）：source_doc_id 被后写入的凭证刷新
    const second = mkCaseWithDoc({
      ocrText: '电话 010-12345678',
      docType: 'summons',
      caseId: first.caseId,
      courtId: first.courtId!,
      withCourt: false,
    });
    await ds.extractCourtPhonesForDocument(second.docId, dbFile);

    const rows = courtNumbers(first.courtId!);
    expect(rows).toHaveLength(1);
    expect(rows[0].source_doc_id).toBe(second.docId);
  });

  it('多号码文书 ⇒ 各号独立入库', async () => {
    const { courtId, docId } = mkCaseWithDoc({
      ocrText: '总机 010-11112222；立案 010-33334444',
      docType: 'acceptance',
    });
    expect(await ds.extractCourtPhonesForDocument(docId, dbFile)).toMatchObject({
      saved: 2,
      extracted: 2,
    });
    expect(courtNumbers(courtId!).map((r) => r.normalized_number)).toEqual([
      '01011112222',
      '01033334444',
    ]);
  });
});

describe('D14-3 电话写入路径 · 人工数据保护', () => {
  it('verified=1 的行不被自动提取覆写（department/confidence 保持人工值）', async () => {
    const { courtId, docId } = mkCaseWithDoc({ ocrText: '010-99998888', docType: 'summons' });
    // 预置人工核实行（模拟 D14-5/6 UI 人工改判）
    run(
      `INSERT INTO court_numbers (court_id, normalized_number, created_at, department, confidence, verified, note)
       VALUES (?, '01099998888', '2026-01-01T00:00:00.000Z', '人工核实部门', 1.0, 1, '人工备注')`,
      courtId,
    );
    const out = await ds.extractCourtPhonesForDocument(docId, dbFile);
    // bindCourtNumber 幂等（已存在 ⇒ changed:false）且 UPDATE 被 verified 护栏挡住
    expect(out).toMatchObject({ success: true, saved: 0, extracted: 1 });

    const rows = courtNumbers(courtId!);
    expect(rows).toHaveLength(1);
    expect(rows[0].department).toBe('人工核实部门');
    expect(rows[0].confidence).toBe(1.0);
    expect(rows[0].note).toBe('人工备注');
    expect(rows[0].source_doc_id).toBeNull();
  });
});

describe('D14-3 电话写入路径 · 跳过分支', () => {
  it('文书未归案（case_id NULL）⇒ success:false "文书未归案"，零写入', async () => {
    const db = open();
    let docId: number;
    try {
      const info = db
        .prepare(
          `INSERT INTO court_documents (document_name, case_id, ocr_text, ocr_status)
           VALUES ('未归案.pdf', NULL, '电话 010-12345678', 'completed')`,
        )
        .run();
      docId = Number(info.lastInsertRowid);
    } finally {
      db.close();
    }
    const out = await ds.extractCourtPhonesForDocument(docId, dbFile);
    expect(out).toMatchObject({ success: false, error: '文书未归案' });
    expect(all('SELECT id FROM court_numbers')).toHaveLength(0);
  });

  it('案件无当前法院 ⇒ success:false "案件未关联法院"，零写入', async () => {
    const { docId } = mkCaseWithDoc({ ocrText: '电话 010-12345678', docType: 'summons', withCourt: false });
    const out = await ds.extractCourtPhonesForDocument(docId, dbFile);
    expect(out).toMatchObject({ success: false, error: '案件未关联法院' });
    expect(all('SELECT id FROM court_numbers')).toHaveLength(0);
  });

  it('未 OCR（ocr_text 为 NULL）⇒ success:false "文书未 OCR 或不存在"', async () => {
    const { docId } = mkCaseWithDoc({ ocrText: null });
    const out = await ds.extractCourtPhonesForDocument(docId, dbFile);
    expect(out).toMatchObject({ success: false, error: '文书未 OCR 或不存在' });
  });

  it('文书不存在 / docId 非法 ⇒ success:false', async () => {
    expect(await ds.extractCourtPhonesForDocument(99999999, dbFile)).toMatchObject({
      success: false,
      error: '文书不存在',
    });
    expect(await ds.extractCourtPhonesForDocument(0, dbFile)).toMatchObject({
      success: false,
      error: '文书不存在',
    });
  });

  it('文本无座机号码 ⇒ success:true saved:0（不是失败）', async () => {
    const { courtId, docId } = mkCaseWithDoc({
      ocrText: '本院定于二〇二六年十一月一日开庭审理。',
      docType: 'summons',
    });
    const out = await ds.extractCourtPhonesForDocument(docId, dbFile);
    expect(out).toMatchObject({ success: true, saved: 0, extracted: 0 });
    expect(courtNumbers(courtId!)).toHaveLength(0);
  });
});

describe('D14-3 电话写入路径 · 队列接线', () => {
  it('scheduleCourtPhoneExtraction 排空后号码已入库（自动触发同一实现体）', async () => {
    const { courtId, docId } = mkCaseWithDoc({ ocrText: '电话 010-77776666', docType: 'fee_notice' });
    ds.scheduleCourtPhoneExtraction(docId, '电话 010-77776666', dbFile);
    await ds.flushCourtPhoneExtractionQueue();
    const rows = courtNumbers(courtId!);
    expect(rows).toHaveLength(1);
    expect(rows[0].department).toBe('财务室');
  });

  it('空文本 / 空 docId 入队为 no-op（不抛、零写入）', async () => {
    ds.scheduleCourtPhoneExtraction(0, '电话 010-12345678', dbFile);
    ds.scheduleCourtPhoneExtraction(12345, null, dbFile);
    await ds.flushCourtPhoneExtractionQueue();
    expect(all('SELECT id FROM court_numbers')).toHaveLength(0);
  });
});
