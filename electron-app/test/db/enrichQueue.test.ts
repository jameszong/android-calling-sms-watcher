/**
 * D15 紧急修复回归：文书入库富化改为异步串行队列。
 *
 * 背景（用户报障）：收到短信后 app 完全卡死。根因链
 * deviceMonitor → processCourtLinks → processSmsCourtLinks → addCourtDocument
 * → enrichDocumentOnInsert（同步跑分类/建案/排 OCR）压在设备轮询的同步栈上。
 *
 * 本测试钉住两条不变量：
 *  1. **写入返回时富化尚未执行**（addCourtDocument 不占同步栈）；
 *  2. **flush 后富化确实落库**（分类 + 建案关联，异步化不等于丢失）。
 * 另钉队列消费点的行存在性守卫：为已删除的行排队不得凭空建案。
 *
 * 模式 = test/db/docDedup.test.ts：vi.mock('electron') + 真 initDb + 临时库。
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-enrichq-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

const dbFile = path.join(tmpDir, 'android_monitor.db');

// @ts-expect-error TS7016 database.js 无类型声明
const dbMod: { initDb: () => void; addCourtDocument: (d: Record<string, unknown>) => number } = await import('../../src/database.js');
const ds = await import('../../src/db/documentService');
const conn = await import('../../src/db/connection');
conn.setTestDbPath(dbFile);

const CASE_A = '（2026）云0111民初1001号';

function q<T>(sql: string, ...params: unknown[]): T[] {
  const db = new Database(dbFile);
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

beforeAll(() => {
  dbMod.initDb();
});

afterEach(async () => {
  await ds.flushEnrichQueue();
  await ds.flushOcrExtractionQueue();
  const db = new Database(dbFile);
  try {
    db.exec('DELETE FROM court_documents');
    db.exec('DELETE FROM cases');
  } finally {
    db.close();
  }
});

describe('D15 入库富化异步队列', () => {
  it('addCourtDocument 返回时未跑富化（不占同步栈），flush 后分类与建案落库', async () => {
    const id = dbMod.addCourtDocument({
      sms_id: null,
      original_url: '',
      document_name: '开庭传票.pdf',
      file_path: '', // 无文件：不排 OCR，只验分类与建案
      file_size: 1,
      download_time: '2026-04-01T00:00:00.000Z',
      status: 'completed',
      case_number: CASE_A,
      source_type: 'sms',
    });

    // 1) 同步路径已让开：入库即刻两列都还是空的
    const before = q<{ archive_item: string | null; case_id: number | null }>(
      'SELECT archive_item, case_id FROM court_documents WHERE id = ?',
      id,
    )[0];
    expect(before.archive_item).toBeFalsy();
    expect(before.case_id).toBeNull();

    // 2) 队列排空后富化照常落库（异步 ≠ 丢失）
    await ds.flushEnrichQueue();
    const after = q<{ archive_item: string | null; doc_type: string | null; case_id: number | null }>(
      'SELECT archive_item, doc_type, case_id FROM court_documents WHERE id = ?',
      id,
    )[0];
    expect(after.archive_item).toBeTruthy();
    expect(after.doc_type).toBeTruthy();
    expect(after.case_id).not.toBeNull();
    // 建案确实发生（案件行存在且案号一致）
    const cases = q<{ id: number; case_number: string }>(
      'SELECT id, case_number FROM cases WHERE case_number = ?',
      CASE_A,
    );
    expect(cases).toHaveLength(1);
    expect(cases[0].id).toBe(after.case_id);
  });

  it('为不存在的文书排队 → 行存在性守卫生效，不凭空建案、不抛错', async () => {
    const orphanCase = '（2026）云0111民初7777号';
    ds.scheduleEnrichOnInsert({
      docId: 987654, // 从未入库
      filePath: '',
      documentName: '传票.pdf',
      caseNumber: orphanCase,
      sourceType: 'sms',
    });
    await ds.flushEnrichQueue();
    expect(q<{ n: number }>('SELECT COUNT(*) AS n FROM cases WHERE case_number = ?', orphanCase)[0].n).toBe(0);
  });
});
