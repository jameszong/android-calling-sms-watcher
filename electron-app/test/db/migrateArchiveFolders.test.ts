/**
 * 回归钉：`migrateFilesToArchiveFolders` 不得在案号文件夹之外创建归档子文件夹。
 *
 * 生产事故（用户报告）：`X:\法院文书\` 根目录下凭空出现 `09-送达与通知\`，
 * 里面躺着文书。根因是旧实现把「文件不在案号文件夹下」误判为「扁平目录需移动」，
 * 于是 path.join(caseDir, expectedFolder) 在**根目录** mkdir 了归档子文件夹。
 *
 * 本测试钉两条不变量：
 *  1. 文件在根目录（父级不含"号"字）→ 不建任何目录、文件原地不动、计入 skipped；
 *  2. 文件已在正确归档子目录 → 计入 skipped，不重复搬迁。
 *
 * 模式 = test/db/enrichQueue.test.ts：vi.mock('electron') + 真 initDb + 临时库。
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-archivemig-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

const dbFile = path.join(tmpDir, 'android_monitor.db');

// @ts-expect-error TS7016 database.js 无类型声明
const dbMod: { initDb: () => void } = await import('../../src/database.js');
const ds = await import('../../src/db/documentService');
const conn = await import('../../src/db/connection');
conn.setTestDbPath(dbFile);

const CASE_NUMBER = '（2026）云0111民初2002号';
/** p09 → '09-送达与通知'，即事故现场出现的目录名 */
const ARCHIVE_ITEM = 'p09';
const EXPECTED_FOLDER = '09-送达与通知';

const downloadRoot = path.join(tmpDir, '法院文书');
const caseDir = path.join(downloadRoot, CASE_NUMBER);

function writeFile(p: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, 'pdf-bytes');
}

function insertDocRow(filePath: string, archiveItem: string): number {
  const db = new Database(dbFile);
  try {
    const caseRow = db
      .prepare("SELECT id FROM cases WHERE case_number = ?")
      .get(CASE_NUMBER) as { id: number } | undefined;
    const caseId =
      caseRow?.id ??
      (db.prepare('INSERT INTO cases (case_number) VALUES (?)').run(CASE_NUMBER).lastInsertRowid as number);
    const info = db
      .prepare(
        `INSERT INTO court_documents (document_name, file_path, file_size, download_time, status, archive_item, case_id, case_number, source_type)
         VALUES (?, ?, ?, ?, 'completed', ?, ?, ?, 'sms')`,
      )
      .run('送达回证.pdf', filePath, fs.statSync(filePath).size, '2026-04-01T00:00:00.000Z', archiveItem, caseId, CASE_NUMBER);
    return Number(info.lastInsertRowid);
  } finally {
    db.close();
  }
}

/** 递归找出所有名为 EXPECTED_FOLDER 的目录 */
function findArchiveFolders(root: string): string[] {
  const hits: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const full = path.join(dir, e.name);
      if (e.name === EXPECTED_FOLDER) hits.push(full);
      walk(full);
    }
  };
  walk(root);
  return hits;
}

/** 归档目录必须挂在案号文件夹内 ⇒ 其父目录名必须含"号" */
function assertArchiveFoldersUnderCaseDirs(root: string): void {
  for (const dir of findArchiveFolders(root)) {
    expect(path.basename(path.dirname(dir))).toContain('号');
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
  fs.rmSync(downloadRoot, { recursive: true, force: true });
});

describe('migrateFilesToArchiveFolders 归档目录红线', () => {
  it('根目录下的文件 → 不在根目录创建归档子文件夹，文件原地不动', async () => {
    const rootFile = path.join(downloadRoot, '送达回证.pdf');
    writeFile(rootFile);
    const id = insertDocRow(rootFile, ARCHIVE_ITEM);

    const res = await ds.migrateFilesToArchiveFolders();

    // 1) 根目录下绝不允许出现归档子文件夹（事故复现点）
    expect(fs.existsSync(path.join(downloadRoot, EXPECTED_FOLDER))).toBe(false);
    expect(findArchiveFolders(tmpDir)).toEqual([]);
    assertArchiveFoldersUnderCaseDirs(tmpDir);
    // 2) 文件未被搬运/删除
    expect(fs.existsSync(rootFile)).toBe(true);
    const db = new Database(dbFile);
    const row = db.prepare('SELECT file_path FROM court_documents WHERE id = ?').get(id) as { file_path: string };
    db.close();
    expect(row.file_path).toBe(rootFile);
    // 3) 计入 skipped，未报错、未移动
    expect(res.skipped).toBeGreaterThanOrEqual(1);
    expect(res.moved).toBe(0);
    expect(res.errors).toBe(0);
  });

  it('扁平子目录里的文件（旧实现会在其父级按 expectedFolder 建目录）→ 不建', async () => {
    const flatDir = path.join(downloadRoot, '未识别案号');
    const flatFile = path.join(flatDir, '送达回证.pdf');
    writeFile(flatFile);
    const id = insertDocRow(flatFile, ARCHIVE_ITEM);

    const res = await ds.migrateFilesToArchiveFolders();

    // 旧实现在此场景会 mkdir downloadRoot/09-送达与通知（用户看到的事故形态）
    expect(fs.existsSync(path.join(downloadRoot, EXPECTED_FOLDER))).toBe(false);
    expect(findArchiveFolders(tmpDir)).toEqual([]);
    assertArchiveFoldersUnderCaseDirs(tmpDir);
    expect(fs.existsSync(flatFile)).toBe(true);
    const db = new Database(dbFile);
    const row = db.prepare('SELECT file_path FROM court_documents WHERE id = ?').get(id) as { file_path: string };
    db.close();
    expect(row.file_path).toBe(flatFile);
    expect(res.moved).toBe(0);
    expect(res.errors).toBe(0);
  });

  it('已在正确归档子目录 → 跳过（幂等）', async () => {
    const correctFile = path.join(caseDir, EXPECTED_FOLDER, '送达回证.pdf');
    writeFile(correctFile);
    insertDocRow(correctFile, ARCHIVE_ITEM);

    const res = await ds.migrateFilesToArchiveFolders();

    expect(fs.existsSync(correctFile)).toBe(true);
    expect(res.moved).toBe(0);
    expect(res.skipped).toBeGreaterThanOrEqual(1);
    expect(res.errors).toBe(0);
  });

  it('在案号文件夹内但子目录名不匹配 → 本函数不搬（交 moveFileToCorrectArchiveFolder）', async () => {
    const misplaced = path.join(caseDir, '01-立案受理', '送达回证.pdf');
    writeFile(misplaced);
    insertDocRow(misplaced, ARCHIVE_ITEM);

    const res = await ds.migrateFilesToArchiveFolders();

    // 本函数只计数，不动文件；且不得在案号目录外造目录
    expect(fs.existsSync(misplaced)).toBe(true);
    expect(fs.existsSync(path.join(downloadRoot, EXPECTED_FOLDER))).toBe(false);
    expect(res.moved).toBe(0);
    expect(res.skipped).toBeGreaterThanOrEqual(1);
    expect(res.errors).toBe(0);
  });
});
