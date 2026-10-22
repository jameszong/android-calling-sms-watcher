/**
 * Manual Legal Document Upload Module
 * ----------------------------------
 * Handles user-initiated uploads of legal documents (PDFs, images, etc.)
 * received through channels other than SMS — e.g. WeChat, email, in-person.
 *
 * Workflow:
 *   1. User picks one or more files (or drops them on the UI).
 *   2. Each file is copied into the configured download directory, organised
 *      by case number (one subfolder per case number) so the layout matches
 *      what the auto-downloader produces.
 *   3. A row is inserted into `court_documents` with `source_type='manual_upload'`.
 *   4. Subpoena files (those whose name contains "传票") are flagged so the UI
 *      can highlight them, and can be picked up by the hearing calendar.
 *
 * The module is intentionally side-effect free except for file-system and DB
 * operations, so it's safe to call from the main process.
 */

import fs from 'node:fs';
import path from 'node:path';
import { extractCaseNumber, isSubpoenaFile } from './courtPdfDownloader.js';
import { resolveCourtDownloadDir } from './settingsService';
import { sanitizePathSegment } from './pathUtil';
import { normalizeCaseNumber } from './db/caseService';
import { shouldSkipImport, matchBuiltin } from './classifier/rules';
import { getArchiveItemFolder } from './classifier/checklist';
import {
  addCourtDocument,
  updateCourtDocument,
  getCourtDocument,
  getCourtDocumentsBySource,
  getCourtDocumentGroupsBySource,
  deleteCourtDocument,
  getAllCaseNumbers,
} from './database.js';

// Allowed file extensions for upload. PDFs are always supported; images and
// Office files are accepted as well so users can keep the original artwork
// (e.g. a WeChat photo of a paper document) alongside the structured PDFs.
const ALLOWED_EXTENSIONS = new Set([
  '.pdf',
  '.png', '.jpg', '.jpeg', '.bmp', '.webp', '.tiff', '.tif', '.gif',
  '.doc', '.docx', '.odt',
  '.xls', '.xlsx', '.ods',
  '.txt', '.rtf',
]);

/**
 * Resolve the active court-document download directory.
 * T10：一行转发 settingsService.resolveCourtDownloadDir（单一出口；
 * 无设置时回退 `<userData>/court_downloads` 的口径也收敛到那边）。
 */
function getDownloadDir() {
  return resolveCourtDownloadDir();
}

/**
 * Sanitise a candidate filename so it's safe to use across Windows / macOS / Linux.
 * Strips path separators and reserved characters, collapses whitespace, trims.
 */
function sanitizeFilename(name) {
  if (!name) return '未命名文件';
  let s = String(name).trim();
  s = s.replace(/[\\/]/g, '_');                 // path separators
  s = s.replace(/[<>:"|?*\x00-\x1F]/g, '_');    // reserved chars + control chars
  s = s.replace(/\s+/g, ' ');                    // collapse runs of whitespace
  s = s.replace(/^\.+/, '');                    // no leading dots (hidden files)
  if (!s) s = '未命名文件';
  if (s.length > 200) s = s.slice(0, 200);       // cap length
  return s;
}

/**
 * Ensure the destination file path is unique by appending a numeric suffix
 * if a file with the same name already exists in the target directory.
 *
 *   /downloads/(2026)京01民初1号/传票.pdf (exists)
 *   → /downloads/(2026)京01民初1号/传票_2.pdf
 *
 * @returns {string} A non-existing file path.
 */
function ensureUniquePath(dir, baseName) {
  const ext = path.extname(baseName);
  const stem = baseName.slice(0, baseName.length - ext.length);
  let candidate = path.join(dir, baseName);
  let counter = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${stem}_${counter}${ext}`);
    counter += 1;
    if (counter > 9999) {
      // pathological: append a timestamp fragment to guarantee uniqueness
      const stamp = Date.now().toString(36);
      candidate = path.join(dir, `${stem}_${stamp}${ext}`);
      break;
    }
  }
  return candidate;
}

/**
 * Detect the case number from a filename. Falls back to the second strategy
 * of pulling it from the parent directory name (some users organise files
 * under a folder like "(2026)京01民初1号/传票.pdf").
 */
function detectCaseNumber(originalName, parentDirName) {
  const fromName = extractCaseNumber(originalName);
  if (fromName) return fromName;
  const fromDir = extractCaseNumber(parentDirName || '');
  return fromDir || null;
}

/**
 * Internal helper: write a single upload entry to disk and the database.
 *
 * @param {string} sourcePath - absolute path of the file the user picked
 * @param {string} displayName - optional override for the stored document_name
 * @param {string|null} caseNumberOverride - explicit case number, skips auto-detect
 * @returns {Promise<{id:number, file_path:string, document_name:string, case_number:string|null, is_subpoena:boolean, file_size:number}>}
 */
async function ingestOne(sourcePath, displayName, caseNumberOverride) {
  if (!sourcePath || !fs.existsSync(sourcePath)) {
    throw new Error(`源文件不存在: ${sourcePath}`);
  }

  const stat = fs.statSync(sourcePath);
  if (!stat.isFile()) {
    throw new Error(`不是一个文件: ${sourcePath}`);
  }

  const originalName = path.basename(sourcePath);
  const ext = path.extname(originalName).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(`不支持的文件类型: ${ext || '(无后缀)'}`);
  }

  // 写入前规范化（与 cases/文书表同口径），否则半角案号会让文书在案件页与卷宗里隐身
  // 跳过词黑名单：快递单/银行卡/退费账户确认书等非案卷材料不入库。
  // 仅拦手动上传路径；短信自动下载的文书由法院发出，静默丢弃的代价更大。
  if (shouldSkipImport(originalName)) {
    throw new Error('属于免归档材料（命中跳过词），未入库：' + originalName);
  }

  const caseNumber = normalizeCaseNumber(
    (caseNumberOverride && String(caseNumberOverride))
      || detectCaseNumber(originalName, path.basename(path.dirname(sourcePath)))
      || '',
  ) || null;

  const downloadDir = getDownloadDir();
  // D11-5: 按归档分类建子目录。先做轻量分类（内置规则，无 DB），确定归档项。
  const builtinMatch = matchBuiltin(displayName || originalName);
  const archiveItem = builtinMatch?.itemCode ?? 'p10'; // 未命中归入"其他材料"
  // 案号来自用户输入/文件名，必须过 path 消毒：含 .. : / 的串会把文件写到下载目录之外
  const targetDir = caseNumber
    ? path.join(downloadDir, sanitizePathSegment(caseNumber), getArchiveItemFolder(archiveItem))
    : path.join(downloadDir, '未识别案号', getArchiveItemFolder(archiveItem));
  fs.mkdirSync(targetDir, { recursive: true });

  // Preserve the original filename when sensible, but never blindly trust the
  // user-supplied name (it can contain path traversal sequences).
  const desiredBase = sanitizeFilename(displayName || originalName);
  // Make sure the file has an extension (some scanners export without one)
  const desiredWithExt = path.extname(desiredBase) ? desiredBase : (desiredBase + ext);
  const finalPath = ensureUniquePath(targetDir, desiredWithExt);

  // Copy instead of move so the source file (e.g. an email attachment that's
  // still in the temp folder) isn't destroyed on upload failure.
  await fs.promises.copyFile(sourcePath, finalPath);

  const documentName = path.basename(finalPath);
  const fileSize = fs.statSync(finalPath).size;
  const isSubpoena = isSubpoenaFile(documentName);

  const id = addCourtDocument({
    sms_id: null,
    original_url: '',                       // no source URL — came from outside the system
    document_name: documentName,
    file_path: finalPath,
    file_size: fileSize,
    download_time: new Date().toISOString(),
    status: 'completed',
    case_number: caseNumber,
    source_type: 'manual_upload',
  });

  // 卡⑥ 收口修复 4：addCourtDocument 判重命中时 finalPath（新副本）可能已被删，
  // 载荷必须指向库行记录的存活文件；行不存在/路径为空时退回 finalPath（此时新副本未被删，仍在盘）。
  const row = getCourtDocument(id);

  return {
    id,
    file_path: (row && row.file_path) || finalPath,
    document_name: documentName,
    case_number: caseNumber,
    is_subpoena: isSubpoena,
    file_size: fileSize,
  };
}

/**
 * Ingest a batch of files. Each entry can optionally specify a `caseNumber`
 * override and a `displayName`. Failures on individual files are captured
 * instead of aborting the whole batch.
 *
 * @param {Array<{ sourcePath: string, caseNumber?: string|null, displayName?: string }>} items
 * @returns {Promise<{
 *   success: boolean,
 *   uploaded: Array<object>,        // successfully ingested entries
 *   failed: Array<{ sourcePath: string, error: string }>,
 *   subpoenas: Array<object>,       // subset of `uploaded` that contain "传票"
 * }>}
 */
async function ingestMany(items) {
  const uploaded = [];
  const failed = [];
  const subpoenas = [];

  for (const item of items || []) {
    if (!item || !item.sourcePath) {
      failed.push({ sourcePath: '(empty)', error: '缺少 sourcePath' });
      continue;
    }
    try {
      const result = await ingestOne(item.sourcePath, item.displayName, item.caseNumber);
      uploaded.push(result);
      if (result.is_subpoena) subpoenas.push(result);
    } catch (e) {
      failed.push({ sourcePath: item.sourcePath, error: e.message || String(e) });
    }
  }

  // D15：入库富化已异步化（addCourtDocument 不再同步分类/建案）。批末等队列排空，
  // 保持「返回即可见」的旧语义：上传页拿到结果时分类标签/归档项/案件关联都已落库。
  // flush 永久 resolve（失败已在队列尾部记日志），await 不阻塞 event loop。
  try {
    const { flushEnrichQueue } = await import('./db/documentService');
    await flushEnrichQueue();
  } catch {
    /* 排空失败不影响上传结果（启动回填可自愈） */
  }

  return {
    success: failed.length === 0,
    uploaded,
    failed,
    subpoenas,
  };
}

/**
 * Open the system file-picker (multi-select) and let the user choose files
 * to upload. The function does NOT copy/ingest — that's the renderer's job
 * once it has the list of paths. Returning the paths keeps the dialog
 * surface and the ingest surface decoupled.
 *
 * @returns {Promise<string[] | null>} absolute file paths, or null if the user cancelled.
 */
async function pickFiles() {
  const { dialog } = await import('electron');
  const result = await dialog.showOpenDialog({
    title: '选择要上传的法律文书',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: '法律文书', extensions: ['pdf', 'png', 'jpg', 'jpeg', 'bmp', 'webp', 'tiff', 'tif', 'gif', 'doc', 'docx', 'txt'] },
      { name: '全部文件', extensions: ['*'] },
    ],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths;
}

/**
 * Delete a single uploaded document from disk and DB.
 * @param {number} id
 * @param {boolean} [removeFile=true] - whether to delete the file from disk
 * @returns {{ id:number, file_path:string|null, removed_file:boolean } | null}
 */
function removeOne(id, removeFile = true) {
  const row = deleteCourtDocument(id);
  if (!row) return null;
  let removed = false;
  if (removeFile && row.file_path) {
    try {
      if (fs.existsSync(row.file_path)) {
        fs.unlinkSync(row.file_path);
        removed = true;
      }
    } catch (e) {
      // Don't surface the error: the DB row is already gone, and a stale
      // file in the download directory is harmless.
      console.error('[LegalDocUpload] Failed to remove file:', row.file_path, e.message);
    }
  }
  return { id: row.id, file_path: row.file_path, removed_file: removed };
}

/**
 * Re-detect the case number for an existing record. Useful after the user
 * has manually renamed a file on disk and wants the in-app record to follow,
 * or when a record was created before the case-number was known.
 *
 * Reads the row by id, extracts the case number from the file path / name,
 * and updates the DB. The renderer's "重新识别案号" button calls this.
 */
function refreshCourtDocumentCaseNumber(id) {
  const row = getCourtDocument(id);
  if (!row) return null;
  const fromPath = extractCaseNumber(row.file_path || '');
  const fromName = extractCaseNumber(row.document_name || '');
  const detected = fromPath || fromName || null;
  if (detected !== row.case_number) {
    updateCourtDocument(id, { case_number: detected });
  }
  return { id, case_number: detected, changed: detected !== row.case_number };
}

/* ============================================================================
 *  Public API exported to the main process
 * ========================================================================== */

export {
  getDownloadDir,
  detectCaseNumber,
  ingestOne,
  ingestMany,
  pickFiles,
  removeOne,
  refreshCourtDocumentCaseNumber,
  // re-exports so the main process can wire IPC handlers without re-importing
  getCourtDocumentsBySource,
  getCourtDocumentGroupsBySource,
  updateCourtDocument,
  deleteCourtDocument,
  getAllCaseNumbers,
};
