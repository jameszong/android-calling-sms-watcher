/**
 * 卡⑥（2026-09-20）文书哈希去重测试：
 *  - ⑥-2 入库判重：database.js addCourtDocument（同规范 case_number + 同 content_hash
 *    → 不 INSERT、返回既有行 id、best-effort 删新副本文件）；
 *  - ⑥-3 存量清理：documentService dedupCourtDocumentsByHash（分组保 MIN(id) 删其余、
 *    分类五字段回填、只删库行不删磁盘文件、幂等二跑 removed=0）。
 *
 * 模式 = test/db/caseDomain.test.ts：vi.mock('electron') + 真 initDb + 真 SQL 临时库，
 * 零网络零设备零用户真库。哈希链（scheduleDocumentHash）为 fire-and-forget，
 * 判重依赖既有行 content_hash 已落库，故跨用例统一先 flushDocumentHashQueue()。
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-docdedup-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

const dbFile = path.join(tmpDir, 'android_monitor.db');
const filesDir = path.join(tmpDir, 'files');
fs.mkdirSync(filesDir, { recursive: true });

// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const dbMod: { initDb: () => void; addCourtDocument: (d: Record<string, unknown>) => number } = await import('../../src/database.js');
const ds = await import('../../src/db/documentService');
// connection.ts 用 createRequire('electron') 兜底取 userData（ESM 的 vi.mock 拦不住），
// 故显式注入测试库路径（deviceAliasConvergence.test.ts 先例）；
// 生产 addCourtDocument 调 findDocumentByHash/scheduleDocumentHash 不传 dbPath，
// 走的正是这条 testDbPath 兜底，与真库「同一 DB_FILE」的语义一致。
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

/** 造一个落盘文件（内容决定哈希），返回绝对路径 */
function makeFile(name: string, content: string): string {
  const p = path.join(filesDir, name);
  fs.writeFileSync(p, content);
  return p;
}

/** 直插 court_documents 行（存量清理用例：精确控制 hash/case_number/分类字段） */
function insertDoc(row: {
  id: number;
  case_number: string | null;
  content_hash: string | null;
  file_path?: string;
  doc_type?: string | null;
  doc_title?: string | null;
  archive_item?: string | null;
  classifier_src?: string | null;
  case_id?: number | null;
}): void {
  const db = open();
  try {
    db.prepare(
      `INSERT INTO court_documents
         (id, document_name, file_path, case_number, content_hash, status,
          doc_type, doc_title, archive_item, classifier_src, case_id, download_time)
       VALUES (?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, '2026-04-01T00:00:00.000Z')`,
    ).run(
      row.id,
      path.basename(row.file_path ?? `doc-${row.id}.pdf`),
      row.file_path ?? '',
      row.case_number,
      row.content_hash,
      row.doc_type ?? null,
      row.doc_title ?? null,
      row.archive_item ?? null,
      row.classifier_src ?? '', // 列 NOT NULL DEFAULT 'builtin'（schema.ts:65）；''=未分类哨兵
      row.case_id ?? null,
    );
  } finally {
    db.close();
  }
}

const CASE_A = '（2026）云0111民初1001号';
const CASE_B = '（2026）云0111民初2002号';

function addDoc(filePath: string, caseNumber: string | null, name?: string): number {
  return dbMod.addCourtDocument({
    sms_id: null,
    original_url: '',
    document_name: name ?? path.basename(filePath),
    file_path: filePath,
    file_size: 1,
    download_time: '2026-04-01T00:00:00.000Z',
    status: 'completed',
    case_number: caseNumber,
    source_type: 'manual_upload',
  });
}

beforeAll(() => {
  dbMod.initDb();
});

afterEach(async () => {
  await ds.flushDocumentHashQueue(); // 排干异步哈希，防止跨用例串写
  const db = open();
  try {
    db.exec('DELETE FROM court_documents');
    db.exec('DELETE FROM cases');
    db.exec('DELETE FROM case_number');
  } finally {
    db.close();
  }
});

/* ==================== ⑥-2 入库判重 ==================== */

describe('addCourtDocument 入库哈希去重', () => {
  it('(a) 同内容+同案号重复入库 → 1 行、返回既有 id、新副本被删（无孤儿）；同路径重放不删共享文件', async () => {
    const f1 = makeFile('dd-a-1.pdf', 'DDUP-A-CONTENT');
    const id1 = addDoc(f1, CASE_A);
    await ds.flushDocumentHashQueue(); // 既有行 content_hash 落库（异步链）
    const f2 = path.join(filesDir, 'dd-a-2.pdf');
    fs.copyFileSync(f1, f2);
    const id2 = addDoc(f2, CASE_A);
    expect(id2).toBe(id1);
    expect(q<{ n: number }>('SELECT COUNT(*) AS n FROM court_documents')[0].n).toBe(1);
    expect(q<{ id: number }>('SELECT id FROM court_documents')[0].id).toBe(id1);
    expect(fs.existsSync(f2)).toBe(false); // 新副本被清理
    expect(fs.existsSync(f1)).toBe(true); // 既有行文件不动
    // 同路径重放：路径与既有行相同 → 不删（那是既有行自己的文件）
    const id3 = addDoc(f1, CASE_A);
    expect(id3).toBe(id1);
    expect(fs.existsSync(f1)).toBe(true);
  });

  it('(b) 同内容不同案号 → 各自入库（判重限同案号）', async () => {
    const f1 = makeFile('dd-b-1.pdf', 'DDUP-B-CONTENT');
    const f2 = makeFile('dd-b-2.pdf', 'DDUP-B-CONTENT');
    const id1 = addDoc(f1, CASE_A);
    const id2 = addDoc(f2, CASE_B);
    expect(id2).not.toBe(id1);
    expect(q<{ n: number }>('SELECT COUNT(*) AS n FROM court_documents')[0].n).toBe(2);
    expect(fs.existsSync(f1) && fs.existsSync(f2)).toBe(true);
  });

  it('(c) 同案号不同内容 → 各自入库', async () => {
    const f1 = makeFile('dd-c-1.pdf', 'DDUP-C-ONE');
    const f2 = makeFile('dd-c-2.pdf', 'DDUP-C-TWO');
    const id1 = addDoc(f1, CASE_A);
    const id2 = addDoc(f2, CASE_A);
    expect(id2).not.toBe(id1);
    expect(q<{ n: number }>('SELECT COUNT(*) AS n FROM court_documents')[0].n).toBe(2);
  });

  it('(d) 文件不存在 → 不判重（fallback 原路径），两行并存', async () => {
    const ghost1 = path.join(filesDir, 'dd-d-missing-1.pdf');
    const ghost2 = path.join(filesDir, 'dd-d-missing-2.pdf');
    const id1 = addDoc(ghost1, CASE_A);
    await ds.flushDocumentHashQueue();
    const id2 = addDoc(ghost2, CASE_A);
    expect(id2).not.toBe(id1);
    expect(q<{ n: number }>('SELECT COUNT(*) AS n FROM court_documents')[0].n).toBe(2);
  });

  it('案号为空 → 不判重（裁决 C：双键缺一不可）', async () => {
    const f1 = makeFile('dd-e-1.pdf', 'DDUP-E-CONTENT');
    const f2 = makeFile('dd-e-2.pdf', 'DDUP-E-CONTENT');
    const id1 = addDoc(f1, null);
    await ds.flushDocumentHashQueue();
    const id2 = addDoc(f2, null);
    expect(id2).not.toBe(id1);
    expect(q<{ n: number }>('SELECT COUNT(*) AS n FROM court_documents')[0].n).toBe(2);
  });
});

/* ==================== ⑥-3 存量清理 ==================== */

describe('dedupCourtDocumentsByHash 存量清理', () => {
  it('(e) 同 (case,hash) 3 行 + 异案组 + 空哈希/NULL 哈希/空案号组 → 保 MIN(id)、边界组不动、只删库行不删文件、分类回填、二跑零删', () => {
    // 组 A：CASE_A × hash 'h1' 三行（文件真实落盘 → 清理后必须仍在）
    const fa1 = makeFile('dd-f-a1.pdf', 'X');
    const fa2 = makeFile('dd-f-a2.pdf', 'X');
    const fa3 = makeFile('dd-f-a3.pdf', 'X');
    insertDoc({ id: 101, case_number: CASE_A, content_hash: 'h1', file_path: fa1 });
    insertDoc({ id: 102, case_number: CASE_A, content_hash: 'h1', file_path: fa2, doc_type: '判决书', doc_title: '判决甲', archive_item: 'p02', classifier_src: 'builtin', case_id: 7 });
    insertDoc({ id: 103, case_number: CASE_A, content_hash: 'h1', file_path: fa3, doc_type: '调解书', doc_title: '调解乙', archive_item: 'p03', classifier_src: 'learned', case_id: 8 });
    // 组 B：同 hash 异案号 → 独立组，也删 1 保 1
    insertDoc({ id: 201, case_number: CASE_B, content_hash: 'h1', file_path: makeFile('dd-f-b1.pdf', 'Y') });
    insertDoc({ id: 202, case_number: CASE_B, content_hash: 'h1', file_path: makeFile('dd-f-b2.pdf', 'Y') });
    // 边界组：空哈希 ×2（同案号）、NULL 哈希 ×2、空案号同 hash ×2 —— 一律不动
    insertDoc({ id: 301, case_number: CASE_A, content_hash: '', file_path: makeFile('dd-f-c1.pdf', 'Z1') });
    insertDoc({ id: 302, case_number: CASE_A, content_hash: '', file_path: makeFile('dd-f-c2.pdf', 'Z2') });
    insertDoc({ id: 303, case_number: CASE_A, content_hash: null, file_path: makeFile('dd-f-c3.pdf', 'Z3') });
    insertDoc({ id: 304, case_number: CASE_A, content_hash: null, file_path: makeFile('dd-f-c4.pdf', 'Z4') });
    insertDoc({ id: 305, case_number: null, content_hash: 'h1', file_path: makeFile('dd-f-c5.pdf', 'Z5') });
    insertDoc({ id: 306, case_number: null, content_hash: 'h1', file_path: makeFile('dd-f-c6.pdf', 'Z6') });

    const r1 = ds.dedupCourtDocumentsByHash(dbFile);
    expect(r1).toEqual({ groups: 2, removed: 3 }); // A 删 102/103，B 删 202
    const kept = q<{ id: number }>('SELECT id FROM court_documents ORDER BY id').map((r) => r.id);
    expect(kept).toEqual([101, 201, 301, 302, 303, 304, 305, 306]);
    // 只删库行不删磁盘文件
    expect([fa1, fa2, fa3].every((f) => fs.existsSync(f))).toBe(true);
    // 分类回填：保留行 101 原 doc_type 空 → 取被删兄弟中 id 最小且非空者（102 判决甲）
    const k101 = q<{ doc_type: string; doc_title: string; archive_item: string; classifier_src: string; case_id: number }>(
      'SELECT doc_type, doc_title, archive_item, classifier_src, case_id FROM court_documents WHERE id = 101',
    )[0];
    expect(k101).toEqual({ doc_type: '判决书', doc_title: '判决甲', archive_item: 'p02', classifier_src: 'builtin', case_id: 7 });
    // 幂等二跑：零组零删
    const r2 = ds.dedupCourtDocumentsByHash(dbFile);
    expect(r2).toEqual({ groups: 0, removed: 0 });
  });

  it('保留行已有 doc_type / manual 行 → 兄弟分类均不覆盖保留行', () => {
    insertDoc({ id: 401, case_number: CASE_A, content_hash: 'h9', doc_type: '裁定书', doc_title: '保留丙', archive_item: 'p04', classifier_src: 'learned', case_id: 9 });
    insertDoc({ id: 402, case_number: CASE_A, content_hash: 'h9', doc_type: '判决书', doc_title: '兄弟丁', archive_item: 'p02', classifier_src: 'builtin', case_id: 10 });
    // 411=manual（空 doc_type 哨兵 + 学习分类并存的历史形态，schema.ts:65 默认 'manual' 合法）
    insertDoc({ id: 411, case_number: CASE_B, content_hash: 'h9', doc_type: '', doc_title: '存量丁', archive_item: 'p05', classifier_src: 'manual', case_id: 12 });
    insertDoc({ id: 412, case_number: CASE_B, content_hash: 'h9', doc_type: '调解书', doc_title: '兄弟戊', archive_item: 'p03', classifier_src: 'learned', case_id: 11 });
    const r = ds.dedupCourtDocumentsByHash(dbFile);
    expect(r).toEqual({ groups: 2, removed: 2 });
    const k401 = q<{ doc_type: string; doc_title: string }>('SELECT doc_type, doc_title FROM court_documents WHERE id = 401')[0];
    expect(k401).toEqual({ doc_type: '裁定书', doc_title: '保留丙' }); // 已有分类不被兄弟覆盖
    const k411 = q<{ doc_type: string; classifier_src: string; doc_title: string }>('SELECT doc_type, classifier_src, doc_title FROM court_documents WHERE id = 411')[0];
    expect(k411).toEqual({ doc_type: '', classifier_src: 'manual', doc_title: '存量丁' }); // manual 保护不变量
  });
});

/* ==================== 卡⑥ 收口修复（2026-09-20 双评审后三项护栏） ==================== */

describe('卡⑥ 收口：入库判重 D-1 分支与 realpath 守卫', () => {
  it('卡⑥ 收口 A：既有行文件缺失/路径为空 → 不删新副本（唯一实拷贝）、返回既有 id、既有行 file_path 不改写', async () => {
    // 既有行：真实内容哈希 + 不存在的 file_path（失效引用，模拟迁移/手工删档）
    const newFile = makeFile('dd-g-a-new.pdf', 'DEDUP-CLOSE-A-CONTENT');
    const hash = ds.sha256File(newFile);
    expect(hash).toBeTruthy();
    const ghost = path.join(filesDir, 'dd-g-a-ghost.pdf'); // 从未落盘
    insertDoc({ id: 901, case_number: CASE_A, content_hash: hash, file_path: ghost });
    expect(fs.existsSync(ghost)).toBe(false);
    // 同案号同哈希新文件入库 → 判重命中既有行
    const id2 = addDoc(newFile, CASE_A);
    expect(id2).toBe(901);
    const rows = q<{ id: number }>('SELECT id FROM court_documents WHERE case_number = ? AND content_hash = ?', CASE_A, hash);
    expect(rows.length).toBe(1);
    // D-1 安全条件：新文件是唯一实拷贝，绝不 unlink
    expect(fs.existsSync(newFile)).toBe(true);
    // 只回 id 不修引用：既有行 file_path 保持原失效值（路径修复归启动校验链）
    const kept = q<{ file_path: string }>('SELECT file_path FROM court_documents WHERE id = 901')[0];
    expect(kept.file_path).toBe(ghost);
  });

  it('卡⑥ 收口 B：空串案号组不参与存量去重（removed=0，两行并存）', () => {
    // 修复 1 钉死用例：修复前 dedup WHERE 只挡 NULL 不挡 ''，本组会被当成重复删 1 保 1 → 必挂
    const hash = ds.sha256File(makeFile('dd-g-b-src.pdf', 'DEDUP-CLOSE-B-CONTENT'));
    insertDoc({ id: 911, case_number: '', content_hash: hash, file_path: makeFile('dd-g-b-1.pdf', 'DEDUP-CLOSE-B-CONTENT') });
    insertDoc({ id: 912, case_number: '', content_hash: hash, file_path: makeFile('dd-g-b-2.pdf', 'DEDUP-CLOSE-B-CONTENT') });
    const r = ds.dedupCourtDocumentsByHash(dbFile);
    expect(r).toEqual({ groups: 0, removed: 0 });
    const kept = q<{ id: number }>('SELECT id FROM court_documents ORDER BY id').map((row) => row.id);
    expect(kept).toEqual([911, 912]);
  });

  // win32 文件系统大小写不敏感是前提（异串同物理文件），跨平台不复现 → 仅 Windows 执行
  it.runIf(process.platform === 'win32')(
    '卡⑥ 收口 C：同物理文件大小写异串重放 → realpath 守卫不删文件、返回既有 id、仅 1 行',
    async () => {
      const f1 = makeFile('DD-c-case.pdf', 'DEDUP-CLOSE-C-CONTENT');
      const id1 = addDoc(f1, CASE_A);
      await ds.flushDocumentHashQueue(); // 既有行 content_hash 落库
      const f2 = path.join(filesDir, 'dd-c-case.pdf'); // 同目录同名小写变体：字符串不等、物理文件同一
      expect(f2).not.toBe(f1);
      const id2 = addDoc(f2, CASE_A);
      expect(id2).toBe(id1); // 判重命中既有行
      expect(q<{ n: number }>('SELECT COUNT(*) AS n FROM court_documents')[0].n).toBe(1);
      // 修复 2 钉死：无 realpath 守卫时此处 unlinkSync(f2) 会删掉唯一实拷贝
      expect(fs.existsSync(f1)).toBe(true);
      expect(fs.existsSync(f2)).toBe(true);
      const kept = q<{ file_path: string }>('SELECT file_path FROM court_documents WHERE id = ?', id1)[0];
      expect(kept.file_path).toBe(f1); // 既有行仍指原始大写串路径（判重只回 id，不改写）
    },
  );
});
