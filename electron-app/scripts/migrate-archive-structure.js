#!/usr/bin/env node
/**
 * 存量文书目录结构迁移脚本
 * =========================
 *
 * 背景：D11-5 之前下载的法院文书直接落在下载根目录下的「归档项文件夹」里
 *       （`X:\法院文书\01-立案受理\传票.pdf`），缺少案号这一层；现行管线写
 *       `X:\法院文书\<案号>\<归档项>\<文件名>`，无案号时写
 *       `X:\法院文书\未识别案号\<归档项>\<文件名>`。
 *       本脚本把存量扁平文件搬进新结构，并同步 court_documents.file_path。
 *
 * 流程（与任务书步骤一一对应）：
 *   1. 扫描 <root> 顶层归档项文件夹（`NN-名称` / `pNN-名称`），逐文件算 SHA-256，
 *      按 file_path 在 court_documents 里定位 doc_id；
 *   2. 生成迁移清单 scratch/migration-manifest.json；
 *   3. 生成回退脚本 scratch/rollback-migration.ps1 / scratch/rollback-migration.sql；
 *   4. 默认 dry-run（不动文件、不改库），`--apply` 才真正执行。
 *
 * 安全约束：
 *   - 永不覆盖目标位置已存在的文件（记为冲突并跳过）；
 *   - --apply 前先 WAL checkpoint 并备份整库到 <db>.bak（已有 .bak 先归档为带时间戳副本）；
 *   - --apply 逐条重新校验 SHA-256，与清单不一致即跳过该条；
 *   - 文件移动成功才写库；写库失败把文件搬回原位（保持「文件与库一致」）；
 *   - dry-run 以只读方式打开数据库。
 *
 * 用法：
 *   node scripts/migrate-archive-structure.js                  # dry-run（默认）
 *   node scripts/migrate-archive-structure.js --apply          # 真正执行
 *   node scripts/migrate-archive-structure.js --by-case-number # 目标目录改用库中案号（见下）
 *   node scripts/migrate-archive-structure.js --root "X:\法院文书" --db "<...>\android_monitor.db"
 *
 * 目标目录口径：
 *   - 默认（与任务书一致）：`<root>\未识别案号\<归档项>\<文件名>`；
 *   - `--by-case-number`：库中该行有案号、且案号不含 Windows 非法字符时，目标为
 *     `<root>\<案号>\<归档项>\<文件名>`，否则仍落「未识别案号」。
 *     磁盘上 33 个案号目录与库里案号串逐字一致；切换前请先跑 dry-run 核对冲突条数。
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

/** 无案号文件的第一层目录名（与 courtPdfDownloader/legalDocUpload 同口径） */
const UNRECOGNIZED_CASE_FOLDER = '未识别案号';

/**
 * 顶层归档项文件夹名：`01-立案受理`…`09-送达与通知`，以及 p10 的
 * `p10-其他材料`（`getArchiveItemFolder('p10')` 因 `replace('p0','')` 不命中而
 * 产出 `p10-` 前缀，磁盘实际目录名如此，必须一并纳入）。
 */
const ARCHIVE_FOLDER_RE = /^(?:\d{2}|p\d{2})-/;

/** 数据库文件名（与 database.js 的 DB_FILE 一致） */
const DB_FILENAME = 'android_monitor.db';

/** Windows 路径比较键：统一分隔符 + 小写 */
function normalizePathKey(p) {
  return String(p || '').replace(/\\/g, '/').toLowerCase();
}

/** 是否顶层归档项文件夹名 */
function isArchiveItemFolderName(name) {
  return ARCHIVE_FOLDER_RE.test(name);
}

/**
 * 案号能否直接作为目录名（只做 fail-closed 判断，不做消毒改写）：
 * 含 Windows 非法字符/控制字符、尾随点或空格、空串、超长 ⇒ 不可用。
 * 不复制 pathUtil.sanitizePathSegment 的改写逻辑——一次性脚本不承担第二出处，
 * 判断不通过就落「未识别案号」，人工再归案。
 */
function isUsableCaseFolder(caseNumber) {
  const s = String(caseNumber || '').trim();
  if (!s) return false;
  if (s.length > 120) return false;
  if (/[<>:"/\\|?*\x00-\x1f]/.test(s)) return false;
  if (/[. ]$/.test(s)) return false;
  return true;
}

/** 目标路径：<root>\[案号|未识别案号]\<归档项>\<文件名> */
function targetPathFor(root, folder, fileName, caseNumber, byCaseNumber) {
  const caseFolder = byCaseNumber && isUsableCaseFolder(caseNumber) ? String(caseNumber).trim() : UNRECOGNIZED_CASE_FOLDER;
  return path.join(root, caseFolder, folder, fileName);
}

/** PowerShell 单引号字符串（字面量；内部单引号加倍） */
function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** SQL 字符串字面量（单引号加倍） */
function sqlQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** 本地日期 yyyy-mm-dd（回退脚本头注释用） */
function todayLocal() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 文件 SHA-256（流式，避免大 PDF 整件进内存） */
function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * court_documents 行 → 按 file_path 归一的索引。
 * 同一文件可能被多行引用（历史上重复入库），值为行数组。
 */
function buildDocIndex(rows) {
  const index = new Map();
  for (const row of rows) {
    const key = normalizePathKey(row.file_path);
    if (!key) continue;
    const list = index.get(key);
    if (list) list.push(row);
    else index.set(key, [row]);
  }
  return index;
}

/** 迁移清单条目（字段与任务书约定一致，另附 doc_ids/size 供回退与核对） */
function makeManifestEntry({ docRows, originalPath, targetPath, sha256, size }) {
  const rows = docRows || [];
  const docIds = rows.map((r) => r.id);
  return {
    doc_id: docIds.length > 0 ? docIds[0] : null,
    original_path: originalPath,
    sha256,
    target_path: targetPath,
    doc_ids: docIds,
    size,
  };
}

/** 回退脚本：PowerShell（文件搬回顶层） */
function renderRollbackPs1(entries, date) {
  const lines = [
    `# 回退脚本 - ${date}`,
    '# 将文件从「未识别案号/案号」目录移回顶层归档项目录',
    '# 由 scripts/migrate-archive-structure.js 自动生成；每段对应迁移清单一项。',
    '# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File rollback-migration.ps1',
    '# 先跑本脚本搬文件，再对库执行 rollback-migration.sql 复原 file_path。',
    '',
  ];
  // 源目录可能已在上次迁移中被清空/删除，逐段按需重建
  const ensuredDirs = new Set();
  for (const entry of entries) {
    const dir = path.dirname(entry.original_path);
    if (!ensuredDirs.has(dir)) {
      ensuredDirs.add(dir);
      lines.push(`if (-not (Test-Path -LiteralPath ${psQuote(dir)})) { New-Item -ItemType Directory -Path ${psQuote(dir)} | Out-Null }`);
    }
    lines.push(`# doc_id=${entry.doc_id === null ? 'null' : entry.doc_id}`);
    lines.push(
      `if (Test-Path -LiteralPath ${psQuote(entry.target_path)}) { Move-Item -LiteralPath ${psQuote(
        entry.target_path,
      )} -Destination ${psQuote(entry.original_path)} }`,
    );
  }
  lines.push('');
  lines.push('# 全部搬回并确认目标目录已无残留文件后，可手工删除空目录（本脚本不做递归删除）。');
  return `${lines.join('\n')}\n`;
}

/** 回退脚本：SQL（file_path 改回原路径；多行引用同一文件时逐 id 复原） */
function renderRollbackSql(entries, date) {
  const lines = [
    `-- 回退数据库记录 - ${date}`,
    '-- 由 scripts/migrate-archive-structure.js 自动生成',
    '-- 与 rollback-migration.ps1 配套使用：先跑 ps1 搬文件，再跑本 SQL 复原路径。',
    'BEGIN TRANSACTION;',
  ];
  for (const entry of entries) {
    const ids = entry.doc_ids && entry.doc_ids.length > 0 ? entry.doc_ids : entry.doc_id === null ? [] : [entry.doc_id];
    for (const id of ids) {
      lines.push(`UPDATE court_documents SET file_path = ${sqlQuote(entry.original_path)} WHERE id = ${id};`);
    }
  }
  lines.push('COMMIT;');
  return `${lines.join('\n')}\n`;
}

/* ============================ CLI ============================ */

function parseArgs(argv) {
  const opts = { apply: false, byCaseNumber: false, root: null, db: null, outDir: null, help: false };
  const takeValue = (arg, i) => {
    const eq = arg.indexOf('=');
    if (eq !== -1) return { value: arg.slice(eq + 1), next: i };
    if (i + 1 >= argv.length) throw new Error(`参数缺少取值: ${arg}`);
    return { value: argv[i + 1], next: i + 1 };
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--dry-run') opts.apply = false;
    else if (arg === '--by-case-number') opts.byCaseNumber = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--root' || arg.startsWith('--root=')) {
      const r = takeValue(arg, i);
      opts.root = r.value;
      i = r.next;
    } else if (arg === '--db' || arg.startsWith('--db=')) {
      const r = takeValue(arg, i);
      opts.db = r.value;
      i = r.next;
    } else if (arg === '--out' || arg.startsWith('--out=')) {
      const r = takeValue(arg, i);
      opts.outDir = r.value;
      i = r.next;
    } else {
      throw new Error(`未知参数: ${arg}（--help 查看用法）`);
    }
  }
  return opts;
}

function usage() {
  return [
    '用法: node scripts/migrate-archive-structure.js [选项]',
    '',
    '  --dry-run          只扫描并生成清单/回退脚本，不动文件、不改库（默认）',
    '  --apply            执行迁移（先备份数据库，逐条校验 SHA-256）',
    '  --by-case-number   目标目录用库中案号；缺省落「未识别案号」',
    '  --root <dir>       下载根目录（缺省读 settings.court_download_dir，再缺省 X:\\法院文书）',
    '  --db <file>        数据库文件（缺省 %APPDATA%\\Android Phone Monitor\\android_monitor.db）',
    '  --out <dir>        输出目录（缺省 <repo>/scratch）',
  ].join('\n');
}

function defaultDbPath() {
  const roaming = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(roaming, 'Android Phone Monitor', DB_FILENAME);
}

/** 惰性加载原生模块：脚本被测试 require 时不触发 NAPI 加载 */
function loadDatabaseCtor() {
  return require('better-sqlite3-multiple-ciphers');
}

/* ============================ 扫描 ============================ */

function listArchiveFolders(root) {
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && isArchiveItemFolderName(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
}

async function buildPlan({ root, docIndex, byCaseNumber, log }) {
  const entries = [];
  const conflicts = [];
  const unknownDoc = [];
  let totalBytes = 0;

  const folders = listArchiveFolders(root);
  for (const folder of folders) {
    const folderPath = path.join(root, folder);
    const files = fs
      .readdirSync(folderPath, { withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));

    for (const fileName of files) {
      const originalPath = path.join(folderPath, fileName);
      const stat = fs.statSync(originalPath);
      const sha256 = await sha256File(originalPath);
      const docRows = docIndex.get(normalizePathKey(originalPath)) || [];
      const caseNumber = docRows.find((r) => r.case_number && String(r.case_number).trim())?.case_number;
      const targetPath = targetPathFor(root, folder, fileName, caseNumber, byCaseNumber);

      if (docRows.length === 0) {
        unknownDoc.push(originalPath);
        log(`  [警告] 库中无对应 file_path 行，仍按物理位置迁移: ${originalPath}`);
      } else if (docRows.length > 1) {
        log(`  [提示] 同一文件被 ${docRows.length} 行引用（doc_ids=${docRows.map((r) => r.id).join(',')}），将同步更新全部行`);
      }

      const entry = makeManifestEntry({
        docRows,
        originalPath,
        targetPath,
        sha256,
        size: stat.size,
      });

      if (normalizePathKey(targetPath) === normalizePathKey(originalPath)) {
        conflicts.push({ entry, reason: '目标与源相同（已在目标结构）' });
        continue;
      }
      if (fs.existsSync(targetPath)) {
        conflicts.push({ entry, reason: '目标位置已存在同名文件，不覆盖' });
        continue;
      }

      entries.push(entry);
      totalBytes += stat.size;
    }
  }

  return { entries, conflicts, unknownDoc, folders, totalBytes };
}

/* ============================ 执行 ============================ */

function moveFile(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch (err) {
    // 跨卷/权限导致的 rename 失败：退化为复制 + 删除（由调用方保证目标不存在）
    if (err && (err.code === 'EXDEV' || err.code === 'EPERM' || err.code === 'EACCES')) {
      fs.copyFileSync(from, to);
      fs.unlinkSync(from);
    } else {
      throw err;
    }
  }
}

function removeDirIfEmpty(dir) {
  try {
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch {
    /* 清空目录失败不影响主流程 */
  }
}

/** 备份整库：先 checkpoint 让 .bak 单独可用，旧 .bak 归档为带时间戳副本 */
function backupDatabase(dbPath) {
  const DatabaseCtor = loadDatabaseCtor();
  const db = new DatabaseCtor(dbPath);
  try {
    db.pragma('busy_timeout = 5000');
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }

  const bak = `${dbPath}.bak`;
  if (fs.existsSync(bak)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    for (const suffix of ['', '-wal', '-shm']) {
      const from = `${bak}${suffix}`;
      if (fs.existsSync(from)) fs.renameSync(from, `${bak}.${stamp}${suffix}`);
    }
  }
  fs.copyFileSync(dbPath, bak);

  // 只读探查也不要在 .bak 旁边留下 -wal/-shm（备份件应当是单文件可直接替换）
  const probe = new DatabaseCtor(bak, { readonly: true, fileMustExist: true });
  try {
    const row = probe.prepare('SELECT COUNT(*) AS c FROM court_documents').get();
    return { bak, docCount: row ? row.c : 0 };
  } finally {
    probe.close();
    for (const suffix of ['-wal', '-shm']) {
      const stale = `${bak}${suffix}`;
      if (fs.existsSync(stale)) fs.unlinkSync(stale);
    }
  }
}

async function applyMigration({ entries, dbPath, log }) {
  const backup = backupDatabase(dbPath);
  log(`[备份] ${dbPath} -> ${backup.bak}（court_documents ${backup.docCount} 行）`);

  const DatabaseCtor = loadDatabaseCtor();
  const db = new DatabaseCtor(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  const updateStmt = db.prepare('UPDATE court_documents SET file_path = ? WHERE id = ?');

  const results = { moved: 0, failed: 0, items: [] };
  try {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const tag = `[${i + 1}/${entries.length}]`;
      try {
        if (!fs.existsSync(entry.original_path)) {
          throw new Error('源文件已不存在');
        }
        const currentHash = await sha256File(entry.original_path);
        if (currentHash !== entry.sha256) {
          throw new Error(`SHA-256 与清单不一致（清单 ${entry.sha256.slice(0, 12)}… / 实测 ${String(currentHash).slice(0, 12)}…）`);
        }
        if (fs.existsSync(entry.target_path)) {
          throw new Error('目标位置已存在同名文件，拒绝覆盖');
        }

        moveFile(entry.original_path, entry.target_path);
        try {
          const ids = entry.doc_ids && entry.doc_ids.length > 0 ? entry.doc_ids : entry.doc_id === null ? [] : [entry.doc_id];
          if (ids.length > 0) {
            const tx = db.transaction(() => {
              for (const id of ids) updateStmt.run(entry.target_path, id);
            });
            tx();
          }
        } catch (dbErr) {
          // 文件已搬走但库没写成：搬回去，保持文件与库一致
          try {
            moveFile(entry.target_path, entry.original_path);
          } catch (undoErr) {
            log(`${tag} [严重] 写库失败且回搬失败，需人工处理: ${entry.original_path} / ${undoErr && undoErr.message}`);
          }
          throw new Error(`写库失败: ${dbErr && dbErr.message}`, { cause: dbErr });
        }
        removeDirIfEmpty(path.dirname(entry.original_path));
        results.moved += 1;
        results.items.push({ doc_id: entry.doc_id, doc_ids: entry.doc_ids, original_path: entry.original_path, target_path: entry.target_path, status: 'moved' });
        log(`${tag} 已迁移: ${entry.original_path} -> ${entry.target_path}`);
      } catch (err) {
        results.failed += 1;
        results.items.push({ doc_id: entry.doc_id, doc_ids: entry.doc_ids, original_path: entry.original_path, target_path: entry.target_path, status: 'failed', error: String(err && err.message) });
        log(`${tag} [跳过] ${entry.original_path} — ${err && err.message}`);
      }
    }
  } finally {
    db.close();
  }
  return results;
}

/* ============================ main ============================ */

function formatBytes(n) {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

function readSetting(db, key, fallback) {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row && row.value ? row.value : fallback;
  } catch {
    return fallback;
  }
}

async function main(argv) {
  const log = (line) => console.log(line);
  const opts = parseArgs(argv);
  if (opts.help) {
    log(usage());
    return 0;
  }

  const dbPath = path.resolve(opts.db || defaultDbPath());
  if (!fs.existsSync(dbPath)) {
    console.error(`数据库不存在: ${dbPath}`);
    return 1;
  }

  const DatabaseCtor = loadDatabaseCtor();
  const readDb = new DatabaseCtor(dbPath, { readonly: true });
  let root;
  let rows;
  try {
    root = path.resolve(
      opts.root ||
        readSetting(readDb, 'court_download_dir', '') ||
        'X:\\法院文书',
    );
    rows = readDb
      .prepare("SELECT id, file_path, case_number, document_name FROM court_documents WHERE file_path IS NOT NULL AND file_path != ''")
      .all();
  } finally {
    readDb.close();
  }

  if (!fs.existsSync(root)) {
    console.error(`下载根目录不存在: ${root}`);
    return 1;
  }

  log('== 存量归档结构迁移 ==');
  log(`模式: ${opts.apply ? 'APPLY（移动文件 + 写库）' : 'DRY-RUN（只生成清单）'}`);
  log(`根目录: ${root}`);
  log(`数据库: ${dbPath}`);
  log(`目标口径: ${opts.byCaseNumber ? '库中案号 / 未识别案号' : `全部落「${UNRECOGNIZED_CASE_FOLDER}」`}`);
  log('');

  // 输出目录先算出来：--apply 要读的就是 dry-run 写在这里的清单
  const outDir = path.resolve(opts.outDir || path.join(__dirname, '..', 'scratch'));
  const manifestPath = path.join(outDir, 'migration-manifest.json');
  const ps1Path = path.join(outDir, 'rollback-migration.ps1');
  const sqlPath = path.join(outDir, 'rollback-migration.sql');
  const resultPath = path.join(outDir, 'migration-result.json');
  const date = todayLocal();

  // --apply 以「已核对过的清单」为唯一计划来源：不重扫、不重算目标路径。
  // 否则 dry-run 里人工核对过的 192 条与实际执行的可能是两份不同的计划。
  if (opts.apply) {
    if (!fs.existsSync(manifestPath)) {
      console.error(`找不到迁移清单: ${manifestPath}\n请先跑 dry-run 生成并核对清单，再执行 --apply。`);
      return 1;
    }
    let reviewed;
    try {
      reviewed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      console.error(`迁移清单不是合法 JSON: ${manifestPath}（${err && err.message}）`);
      return 1;
    }
    if (!Array.isArray(reviewed) || reviewed.length === 0) {
      console.error(`迁移清单为空: ${manifestPath}\n没有可执行条目（可能已经迁移完了）。`);
      return 1;
    }
    log(`== 按已核对清单执行 ==`);
    log(`清单: ${manifestPath}（${reviewed.length} 条）`);
    if (opts.byCaseNumber) {
      log('注意: --apply 以清单里的 target_path 为准，--by-case-number 在本次执行中不重新解释；');
      log('      如需案号目录口径，请先带 --by-case-number 重跑 dry-run 并核对清单。');
    }
    log(`备份: 执行前将整库复制为 ${dbPath}.bak`);
    log('');
    const results = await applyMigration({ entries: reviewed, dbPath, log });
    fs.writeFileSync(
      resultPath,
      `${JSON.stringify({ date, root, dbPath, manifestPath, moved: results.moved, failed: results.failed, items: results.items }, null, 2)}\n`,
      'utf8',
    );
    log('');
    log(`== 迁移完成 ==`);
    log(`成功: ${results.moved}，失败: ${results.failed}`);
    log(`执行记录: ${resultPath}`);
    log(`撤销方式: powershell -NoProfile -ExecutionPolicy Bypass -File ${ps1Path}，再对库执行 ${sqlPath}`);
    return results.failed === 0 ? 0 : 2;
  }

  const docIndex = buildDocIndex(rows);
  const { entries, conflicts, unknownDoc, folders, totalBytes } = await buildPlan({
    root,
    docIndex,
    byCaseNumber: opts.byCaseNumber,
    log,
  });

  log('');
  log(`== 扫描结果 ==`);
  log(`归档项目录: ${folders.length} 个 — ${folders.join(' / ')}`);
  log(`待迁移文件: ${entries.length} 个，合计 ${formatBytes(totalBytes)}`);
  log(`冲突跳过: ${conflicts.length} 个`);
  for (const c of conflicts) log(`  - ${c.reason}: ${c.entry.original_path}`);
  log(`库中无对应行: ${unknownDoc.length} 个`);
  log('');

  if (entries.length > 0) {
    log('== 将要移动的文件 ==');
    entries.forEach((entry, i) => {
      log(`[${String(i + 1).padStart(3, ' ')}] ${entry.original_path}`);
      log(`      sha256=${entry.sha256}  doc_id=${entry.doc_id === null ? 'null' : entry.doc_id}`);
      log(`      -> ${entry.target_path}`);
    });
    log('');
  }

  // 清单与回退脚本（dry-run 生成；--apply 已在上面读取同一份清单）
  fs.mkdirSync(outDir, { recursive: true });

  // 空清单不覆盖已有产物：否则「apply 之后再跑一次 dry-run」会把回退脚本重写成空文件，
  // 等于把唯一的救生艇扔了。条目为空时保留上一次的清单/回退脚本原样。
  const preserveExisting =
    entries.length === 0 && (fs.existsSync(manifestPath) || fs.existsSync(ps1Path) || fs.existsSync(sqlPath));
  if (preserveExisting) {
    log('本次扫描无可迁移条目，保留已有清单/回退脚本不覆盖：');
    log(`  迁移清单: ${manifestPath}`);
    log(`  回退脚本: ${ps1Path}`);
    log(`  回退 SQL: ${sqlPath}`);
    log('');
  } else {
    fs.writeFileSync(manifestPath, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
    // .ps1 必须带 UTF-8 BOM：Windows PowerShell 5.1 无 BOM 时按 ANSI 解码脚本，
    // 中文路径会变成乱码（实测：无 BOM 时回退脚本静默不搬文件，exit 0）。
    fs.writeFileSync(ps1Path, `\uFEFF${renderRollbackPs1(entries, date)}`, 'utf8');
    // .sql 不加 BOM：sqlite3 CLI / DB 浏览器按裸 UTF-8 解析，BOM 会污染首条语句。
    fs.writeFileSync(sqlPath, renderRollbackSql(entries, date), 'utf8');

    log(`迁移清单: ${manifestPath}`);
    log(`回退脚本: ${ps1Path}`);
    log(`回退 SQL: ${sqlPath}`);
    log('');
  }

  log('[DRY-RUN] 未移动任何文件、未改动数据库。');
  log('核对清单无误后执行: node scripts/migrate-archive-structure.js --apply');
  return 0;
}

module.exports = {
  UNRECOGNIZED_CASE_FOLDER,
  ARCHIVE_FOLDER_RE,
  isArchiveItemFolderName,
  isUsableCaseFolder,
  targetPathFor,
  psQuote,
  sqlQuote,
  normalizePathKey,
  buildDocIndex,
  makeManifestEntry,
  renderRollbackPs1,
  renderRollbackSql,
  parseArgs,
  sha256File,
  todayLocal,
};

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err && err.stack ? err.stack : String(err));
      process.exit(1);
    });
}
