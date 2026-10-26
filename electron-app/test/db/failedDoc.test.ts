/**
 * addFailedCourtDocument（法院链接下载失败占位行，2026-10-12 12368 dxqm 卡）测试。
 *
 * 模式 = test/db/docDedup.test.ts：vi.mock('electron') + 真 initDb + 真 SQL 临时库 +
 * connection.setTestDbPath 注入（database.js 内部 openDb 无参路径的测试兜底），
 * 零网络零设备零用户真库。
 *
 * 覆盖：落行形状（status/file_path/file_size/document_name/sms_id/original_url/case_number 归一）、
 * 幂等（同 sms_id+original_url 二次调用返回同 id 且不新增行、sms_id 为 NULL 时同样幂等）、
 * 案号非空 → 沿既有 enrichDocumentOnInsert 链建案并关联（D15/D11 起该链走异步串行队列，
 * 断言前须 flushEnrichQueue）、无案号 → 不建档（同样在 flush 后断言，避免「排空前假绿」）、
 * getMissingCourtDocuments 排除 failed 占位行（修复轮 R1：维修语义射程只含「曾下载、
 * 文件后来丢失」，占位行永不匹配 ⇒ 每轮白重试的永久噪音）。
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-failed-doc-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

const dbFile = path.join(tmpDir, 'android_monitor.db');

type FailedDocInput = {
  sms_id?: number | null;
  original_url: string;
  case_number?: string | null;
  document_name?: string;
};

type DbMod = {
  initDb: () => void;
  addFailedCourtDocument: (d: FailedDocInput) => number;
  getMissingCourtDocuments: () => Array<{ id: number; document_name: string; file_path: string }>;
};
// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const dbMod: DbMod = await import('../../src/database.js');
// 富化队列排干句柄（形态同 test/db/enrichQueue.test.ts；模块顶层无副作用——
// 只有 `let enrichQueue = Promise.resolve()`，连接是 openDb() 惰性开，故不干扰 setTestDbPath 时序）
const ds = await import('../../src/db/documentService');
const conn = await import('../../src/db/connection');
conn.setTestDbPath(dbFile);

type SqliteDb = InstanceType<typeof Database>;

function open(): SqliteDb {
  return new Database(dbFile);
}
function g<T>(sql: string, ...p: unknown[]): T | undefined {
  const db = open();
  try {
    return db.prepare(sql).get(...p) as T | undefined;
  } finally {
    db.close();
  }
}
function q<T>(sql: string, ...p: unknown[]): T[] {
  const db = open();
  try {
    return db.prepare(sql).all(...p) as T[];
  } finally {
    db.close();
  }
}
function insert(sql: string, ...p: unknown[]): number {
  const db = open();
  try {
    return Number(db.prepare(sql).run(...p).lastInsertRowid);
  } finally {
    db.close();
  }
}

const CASE_NUMBER = '（2026）桂0721执1675号';
const DXQM_URL = `https://zxfw.court.gov.cn/zxfw/index.html#/pagesOther/pc/dxqm/index?id=${'a'.repeat(128)}`;

interface DocRow {
  id: number;
  sms_id: number | null;
  original_url: string;
  document_name: string;
  file_path: string;
  file_size: number;
  status: string;
  case_number: string | null;
  case_id: number | null;
  source_type: string | null;
}

beforeAll(() => {
  dbMod.initDb();
});

// 先排干异步富化队列再清库：在途任务若跨例落库，会把 case_id/cases 写进下一个用例的干净状态
// （D15 起 addCourtDocument 的建案/分类/OCR 全在 setImmediate 宏任务后执行）。写法同
// test/db/enrichQueue.test.ts / migrateArchiveFolders.test.ts：flush → DELETE。
afterEach(async () => {
  await ds.flushEnrichQueue();
  await ds.flushOcrExtractionQueue();
  const db = open();
  try {
    db.exec('BEGIN');
    for (const t of ['todo', 'link_suggestion', 'case_number', 'court_documents', 'cases', 'sms']) {
      db.exec(`DELETE FROM ${t}`);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    db.close();
  }
});

describe('addFailedCourtDocument：占位行落库', () => {
  it('默认形状：status=failed / file_path 空 / file_size 0 / 默认 document_name / 案号归一入库', () => {
    const smsId = insert(`INSERT INTO sms (time, direction, number, content) VALUES ('2026-10-12 16:15:00','received','12368','送达')`);

    const id = dbMod.addFailedCourtDocument({ sms_id: smsId, original_url: DXQM_URL, case_number: CASE_NUMBER });

    const row = g<DocRow>('SELECT * FROM court_documents WHERE id = ?', id)!;
    expect(row).toMatchObject({
      sms_id: smsId,
      original_url: DXQM_URL,
      document_name: '下载失败（法院链接）',
      file_path: '',
      file_size: 0,
      status: 'failed',
      case_number: CASE_NUMBER,
    });
    // download_time 必写（非空串），供到达窗/展示用
    expect(typeof g<{ download_time: string }>('SELECT download_time FROM court_documents WHERE id = ?', id)!.download_time).toBe('string');
  });

  it('半角括号案号写入即归一（下游按规范串精确匹配）', () => {
    const id = dbMod.addFailedCourtDocument({
      sms_id: 1,
      original_url: 'https://zxfw.court.gov.cn/x/1',
      case_number: '(2026)桂0721执1675号',
    });
    expect(g<{ case_number: string }>('SELECT case_number FROM court_documents WHERE id = ?', id)!.case_number).toBe(CASE_NUMBER);
  });

  it('document_name 可显式覆盖（调用方定制文案）', () => {
    const id = dbMod.addFailedCourtDocument({
      sms_id: 2,
      original_url: 'https://zxfw.court.gov.cn/x/2',
      document_name: '签字确认文书（下载失败）',
    });
    expect(g<{ document_name: string }>('SELECT document_name FROM court_documents WHERE id = ?', id)!.document_name).toBe(
      '签字确认文书（下载失败）',
    );
  });

  it('案号非空 → 沿 enrichDocumentOnInsert 既有链建案并回写 case_id（与显式建案互为冗余保险；D15 起富化异步，flush 后断言）', async () => {
    const id = dbMod.addFailedCourtDocument({ sms_id: 3, original_url: DXQM_URL, case_number: CASE_NUMBER });

    // 写入即返回（不占同步栈）⇒ 富化仍在队列里；等队列排空后断言最终形态
    await ds.flushEnrichQueue();

    const row = g<DocRow>('SELECT * FROM court_documents WHERE id = ?', id)!;
    expect(row.case_id).toBeTypeOf('number');
    const caseRow = g<{ id: number; case_number: string | null }>('SELECT id, case_number FROM cases WHERE id = ?', row.case_id)!;
    expect(caseRow.case_number, '双写缓存不变量：cases.case_number = 主案号串').toBe(CASE_NUMBER);
  });

  it('无案号 → 不建档（cases 零行），占位行仍落库（未识别案号路径）', async () => {
    const id = dbMod.addFailedCourtDocument({ sms_id: 4, original_url: 'https://zxfw.court.gov.cn/x/4' });
    // 同样 flush：否则「零行」可能只是富化没排到，属排空前假绿
    await ds.flushEnrichQueue();
    const row = g<DocRow>('SELECT * FROM court_documents WHERE id = ?', id)!;
    expect(row.case_number).toBeNull();
    expect(row.case_id).toBeNull();
    expect(q('SELECT id FROM cases')).toHaveLength(0);
  });
});

describe('addFailedCourtDocument：幂等', () => {
  it('同 (sms_id, original_url) 二次调用返回同 id 且不新增行；重同步不重复占位', () => {
    const first = dbMod.addFailedCourtDocument({ sms_id: 9, original_url: DXQM_URL, case_number: CASE_NUMBER });
    const second = dbMod.addFailedCourtDocument({ sms_id: 9, original_url: DXQM_URL, case_number: CASE_NUMBER });
    const third = dbMod.addFailedCourtDocument({ sms_id: 9, original_url: DXQM_URL });
    expect([second, third]).toEqual([first, first]);
    expect(q('SELECT id FROM court_documents')).toHaveLength(1);
  });

  it('不同 sms_id / 不同 url 各成一行（同一链接在两条短信里各留痕迹）', () => {
    const a = dbMod.addFailedCourtDocument({ sms_id: 11, original_url: DXQM_URL });
    const b = dbMod.addFailedCourtDocument({ sms_id: 12, original_url: DXQM_URL });
    const c = dbMod.addFailedCourtDocument({ sms_id: 11, original_url: 'https://zxfw.court.gov.cn/x/other' });
    expect(new Set([a, b, c]).size).toBe(3);
    expect(q('SELECT id FROM court_documents')).toHaveLength(3);
  });

  it('sms_id 为 NULL 同样幂等（IS ? 空安全比较；否则 NULL 哨兵每轮新增一行）', () => {
    const first = dbMod.addFailedCourtDocument({ original_url: DXQM_URL });
    const second = dbMod.addFailedCourtDocument({ original_url: DXQM_URL });
    expect(second).toBe(first);
    expect(q('SELECT id FROM court_documents')).toHaveLength(1);
  });

  it('幂等窗口只认 status=failed：同键既有行是 completed 时另建占位行（不误吞成功行）', () => {
    const successId = insert(
      `INSERT INTO court_documents (sms_id, original_url, document_name, file_path, download_time, status)
       VALUES (7, ?, '签字确认文书.pdf', '', '2026-10-12T08:15:00.000Z', 'completed')`,
      DXQM_URL,
    );
    const failedId = dbMod.addFailedCourtDocument({ sms_id: 7, original_url: DXQM_URL });
    expect(failedId).not.toBe(successId);
    expect(q('SELECT id FROM court_documents')).toHaveLength(2);
  });
});

describe('getMissingCourtDocuments：failed 占位行不进「缺失文书」列表（修复轮 R1）', () => {
  it('failed 占位行（file_path 恒空串）不出现在列表——否则每轮维修白重试并报失败，永久噪音', () => {
    const placeholderId = dbMod.addFailedCourtDocument({ sms_id: 31, original_url: DXQM_URL, case_number: CASE_NUMBER });
    // 前置自检：占位行形状确为「会被旧口径判缺失」（file_path=''）
    expect(g<{ file_path: string }>('SELECT file_path FROM court_documents WHERE id = ?', placeholderId)!.file_path).toBe('');

    const missing = dbMod.getMissingCourtDocuments();
    expect(missing.map(r => r.id)).not.toContain(placeholderId);
  });

  it('completed 行 file_path 指向不存在路径 → 仍出现（对照钉：过滤不得过宽吞掉真缺失）', () => {
    const ghostPath = path.join(tmpDir, 'definitely-missing-doc.pdf'); // tmp 下不存在的真实形状路径
    expect(fs.existsSync(ghostPath)).toBe(false);
    const docId = insert(
      `INSERT INTO court_documents (sms_id, original_url, document_name, file_path, download_time, status)
       VALUES (32, ?, '开庭传票.pdf', ?, '2026-10-12T08:15:00.000Z', 'completed')`,
      DXQM_URL,
      ghostPath,
    );

    const missing = dbMod.getMissingCourtDocuments();
    const hit = missing.find(r => r.id === docId);
    expect(hit).toBeDefined();
    expect(hit!.document_name).toBe('开庭传票.pdf');
  });
});