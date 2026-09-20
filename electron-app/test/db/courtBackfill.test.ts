/**
 * 卡⑧（2026-09-20，裁决 E，交付 8-4）案号继承存量回填测试。
 *
 * 模式 = test/db/docDedup.test.ts：vi.mock('electron') + 真 initDb + 真 SQL 临时库，
 * 零网络零设备零用户真库。行用直插 SQL（精确构造 case_number/case_id 存量形态，
 * 不走 addCourtDocument 的入库派生/富化）。
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-caseinherit-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

const dbFile = path.join(tmpDir, 'android_monitor.db');

// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const dbMod: { initDb: () => void } = await import('../../src/database.js');
const ds = await import('../../src/db/documentService');
// connection.ts 生产路径惰性取 userData（ESM 的 vi.mock 拦不住），显式注入临时库
// （docDedup.test.ts 先例）。被测函数一律显式传 dbFile，双保险指向同一测试库。
const conn = await import('../../src/db/connection');
conn.setTestDbPath(dbFile);

type SqliteDb = InstanceType<typeof Database>;

function open(): SqliteDb {
  return new Database(dbFile);
}

function q<T>(sql: string, ...params: unknown[]): T[] {
  const db = open();
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

const N1 = '（2026）云2504民初2495号';
const N2 = '（2026）京0105民初1号';

/** 直插 sms 行（回填的正文案号来源） */
function insertSms(id: number, content: string): void {
  const db = open();
  try {
    db.prepare('INSERT INTO sms (id, time, direction, number, content) VALUES (?, ?, ?, ?, ?)').run(
      id,
      '2026-04-01 10:00:00',
      1,
      '12368',
      content,
    );
  } finally {
    db.close();
  }
}

/** 直插 court_documents 未归案行（存量形态模拟：case_id 一律 NULL 起步） */
function insertDoc(row: {
  id: number;
  document_name: string;
  sms_id?: number | null;
  original_url?: string | null;
  file_path?: string | null;
  case_number?: string | null;
  source_type?: string | null;
}): void {
  const db = open();
  try {
    db.prepare(
      `INSERT INTO court_documents
         (id, sms_id, original_url, document_name, file_path, file_size, download_time,
          status, case_number, source_type, case_id, classifier_src)
       VALUES (?, ?, ?, ?, ?, 1, '2026-04-01 10:00:00', 'completed', ?, ?, NULL, 'builtin')`,
    ).run(
      row.id,
      row.sms_id ?? null,
      row.original_url ?? '',
      row.document_name,
      row.file_path ?? '',
      row.case_number ?? null,
      row.source_type ?? (row.sms_id != null ? 'sms' : 'manual_upload'),
    );
  } finally {
    db.close();
  }
}

type DocState = {
  id: number;
  case_number: string | null;
  case_id: number | null;
  case_number_id: number | null;
};

function docState(id: number): DocState {
  return q<DocState>('SELECT id, case_number, case_id, case_number_id FROM court_documents WHERE id = ?', id)[0];
}

function caseIdOf(num: string): number | undefined {
  return q<{ id: number }>('SELECT id FROM cases WHERE case_number = ?', num)[0]?.id;
}

beforeAll(() => {
  dbMod.initDb();
});

afterEach(() => {
  const db = open();
  try {
    db.exec('DELETE FROM court_documents');
    db.exec('DELETE FROM case_number');
    db.exec('DELETE FROM cases');
    db.exec('DELETE FROM sms');
  } finally {
    db.close();
  }
});

describe('backfillSmsDocCaseNumbers（裁决 E）', () => {
  it('(a) 12368 批（正文无案号 + 一文名带案号 + 一文名无）→ 两行均得案号+case_id、案件创建', () => {
    insertSms(1, '电子文书已送达，请点击链接查看');
    insertDoc({ id: 101, sms_id: 1, document_name: `${N1}-合议庭组成通知书.pdf` });
    insertDoc({ id: 102, sms_id: 1, document_name: '廉政监督卡.pdf' });

    const r = ds.backfillSmsDocCaseNumbers(dbFile);
    expect(r).toEqual({ linked: 2, batches: 1, ambiguousSkipped: 0, noSource: 0, casesCreated: 1 });
    const cid = caseIdOf(N1);
    expect(cid).toBeTypeOf('number');
    for (const id of [101, 102]) {
      const d = docState(id);
      expect(d.case_number).toBe(N1);
      expect(d.case_id).toBe(cid);
      // 裁决 E：不写 case_number_id（时间线有 case_number IN 兜底，事实 5）
      expect(d.case_number_id).toBeNull();
    }
  });

  it('(b) 二跑 → 0 变更（幂等指纹：已归案行出 scope）', () => {
    insertSms(1, '电子文书已送达');
    insertDoc({ id: 111, sms_id: 1, document_name: `${N1}-判决书.pdf` });
    insertDoc({ id: 112, sms_id: 1, document_name: '告知书.pdf' });
    ds.backfillSmsDocCaseNumbers(dbFile);
    const r2 = ds.backfillSmsDocCaseNumbers(dbFile);
    expect(r2).toEqual({ linked: 0, batches: 0, ambiguousSkipped: 0, noSource: 0, casesCreated: 0 });
  });

  it('(c) 两案号批（批内文件各带不同案号）→ 歧义不猜，0 变更', () => {
    insertSms(1, '两份文书已送达');
    insertDoc({ id: 121, sms_id: 1, document_name: `${N1}-判决书.pdf` });
    insertDoc({ id: 122, sms_id: 1, document_name: `${N2}-裁定书.pdf` });
    const r = ds.backfillSmsDocCaseNumbers(dbFile);
    expect(r).toEqual({ linked: 0, batches: 0, ambiguousSkipped: 2, noSource: 0, casesCreated: 0 });
    expect(docState(121).case_id).toBeNull();
    expect(docState(122).case_number).toBeNull();
    expect(caseIdOf(N1)).toBeUndefined();
  });

  it('(d) 手动文书无案号（单文档组、名称/URL 皆无号）→ 无源可继，0 变更', () => {
    insertDoc({ id: 131, document_name: '扫描件.pdf' });
    const r = ds.backfillSmsDocCaseNumbers(dbFile);
    expect(r).toEqual({ linked: 0, batches: 0, ambiguousSkipped: 0, noSource: 1, casesCreated: 0 });
    expect(docState(131).case_id).toBeNull();
  });

  it('(e) 存量「有案号但 case_id NULL」行（手动，案号在文件名）→ 被关联，既有 case_number 不被覆写', () => {
    insertDoc({ id: 141, document_name: `${N1}-受理案件通知书.pdf`, case_number: N1 });
    const r = ds.backfillSmsDocCaseNumbers(dbFile);
    expect(r).toEqual({ linked: 1, batches: 1, ambiguousSkipped: 0, noSource: 0, casesCreated: 1 });
    const d = docState(141);
    expect(d.case_number).toBe(N1); // 「若空」才写：既有值原样保留
    expect(d.case_id).toBe(caseIdOf(N1));
    expect(d.case_number_id).toBeNull();
  });

  it('(f) 文件已删的 sms 文书（正文带案号、文件名无）→ 仍被关联（不依赖文件存在）', () => {
    insertSms(1, `案件${N1}文书已送达，请登录诉讼服务网查看`);
    const ghost = path.join(tmpDir, 'deleted', 'x.pdf'); // 从未落盘
    insertDoc({ id: 151, sms_id: 1, document_name: '民事判决书.pdf', file_path: ghost });
    insertDoc({ id: 152, sms_id: 1, document_name: '举证通知书.pdf', file_path: ghost });
    expect(fs.existsSync(ghost)).toBe(false);
    const r = ds.backfillSmsDocCaseNumbers(dbFile);
    expect(r).toEqual({ linked: 2, batches: 1, ambiguousSkipped: 0, noSource: 0, casesCreated: 1 });
    expect(docState(151).case_id).toBe(caseIdOf(N1));
    expect(docState(152).case_number).toBe(N1);
  });
});
