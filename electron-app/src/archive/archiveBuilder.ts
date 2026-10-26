/**
 * archiveBuilder — 一键卷宗归档。
 *
 * 编排（见 docs/开发任务书-文书卷宗.md §1.2）：
 *   按归档项排序 → 内容哈希去重 → 合并 4-卷宗材料.pdf（带页码）
 *   → 生成 1-封面 / 2-登记表 / 3-卷内目录 docx
 *   → 输出到 <outRoot>/<案号>/归档/YYYY-MM-DD/（重名加 -2）。
 *
 * 核心纯逻辑 buildArchiveFromGroups 通过 deps 注入文件 IO / PDF 合并 /
 * docx 生成，便于单测；buildArchive 为主进程入口，可直接打开本地 SQLite
 * 读取 court_documents（彻底本地化，不联网）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { openDb } from '../db/connection';
import { sanitizePathSegment } from '../pathUtil';
import { mergePdfsWithPageNumbers } from '../pdfKit';
import { assembleArchivePdf, type AssembleItem } from './pdfAssemble';
import { writeArchiveDocx } from './docGenerate';
import {
  getChecklist,
  type ArchiveDeps,
  type ArchiveDocumentInput,
  type ArchiveGroup,
  type ArchiveTemplate,
  type BuildArchiveOptions,
  type BuildArchiveResult,
  type CatalogEntry,
  type ProducedFile,
} from './archiveTypes';

/**
 * Windows/macOS 非法文件名字符清洗。
 * 统一使用 pathUtil 的实现（案号进文件路径的所有地方共用一套规则）。
 */
export { sanitizePathSegment } from '../pathUtil';

function isPdfFile(p: string): boolean {
  return p.toLowerCase().endsWith('.pdf');
}

/**
 * 把文书行按归档清单分组：
 * - 清单内 code 命中的归入对应组；
 * - 未命中/空 code 的归入末尾兜底组「其他材料」；
 * - 组按清单顺序排列，组内按 sort_order、document_name、id 排序。
 */
export function groupDocuments(
  docs: ArchiveDocumentInput[],
  template: ArchiveTemplate,
): ArchiveGroup[] {
  const checklist = getChecklist(template);
  const materialItems = checklist.filter((c) => !c.generated);

  const byCode = new Map<string, ArchiveGroup>();
  for (const item of materialItems) {
    byCode.set(item.code, {
      itemCode: item.code,
      itemName: item.name,
      required: item.required,
      docs: [],
    });
  }
  const fallback: ArchiveGroup = {
    itemCode: 'other',
    itemName: '其他材料',
    required: false,
    docs: [],
  };

  for (const doc of docs) {
    const code = doc.archive_item || '';
    const group = byCode.get(code) ?? fallback;
    group.docs.push(doc);
  }

  const orderKey = (d: ArchiveDocumentInput): [number, string, number] => [
    d.sort_order || 0,
    d.document_name || '',
    d.id,
  ];
  const groups = [...byCode.values()];
  for (const g of groups) g.docs.sort((a, b) => compareTuple(orderKey(a), orderKey(b)));
  fallback.docs.sort((a, b) => compareTuple(orderKey(a), orderKey(b)));
  if (fallback.docs.length > 0) groups.push(fallback);
  return groups;
}

function compareTuple(a: [number, string, number], b: [number, string, number]): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
  return a[2] - b[2];
}

/** 计算缺失的必需清单项（模板生成项除外）。 */
export function findMissingRequired(groups: ArchiveGroup[], template: ArchiveTemplate): string[] {
  const present = new Set(groups.filter((g) => g.docs.length > 0).map((g) => g.itemCode));
  return getChecklist(template)
    .filter((c) => !c.generated && c.required && !present.has(c.code))
    .map((c) => c.name);
}

function todayString(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 选择输出目录：<root>/归档/YYYY-MM-DD，重名追加 -2/-3。 */
async function resolveOutputDir(
  root: string,
  date: string,
  exists: (p: string) => Promise<boolean>,
): Promise<string> {
  const base = path.join(root, '归档', date);
  if (!(await exists(base))) return base;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${base}-${i}`;
    if (!(await exists(candidate))) return candidate;
  }
  return `${base}-${Date.now()}`;
}

/** 默认依赖：真实 fs / pdfKit / docGenerate（任务 I：全部走 fs.promises）。 */
export const defaultDeps: ArchiveDeps = {
  exists: (p) =>
    fs.promises.stat(p).then(
      () => true,
      () => false,
    ),
  mkdir: async (p, opts) => {
    await fs.promises.mkdir(p, { recursive: opts.recursive });
  },
  readFile: (p) => fs.promises.readFile(p),
  mergePdfsWithPageNumbers,
  writeDocx: writeArchiveDocx,
};

export interface BuildContext {
  groups: ArchiveGroup[];
  options: BuildArchiveOptions;
  deps: ArchiveDeps;
}

/**
 * 核心构建逻辑（副作用全部经 deps）。
 * 输入为已分组的材料；输出四个产物与诊断信息。
 */
export async function buildArchiveFromGroups(
  groups: ArchiveGroup[],
  options: BuildArchiveOptions,
  deps: ArchiveDeps = defaultDeps,
): Promise<BuildArchiveResult> {
  const warnings: string[] = [];
  const template: ArchiveTemplate = options.template || 'practical';
  const caseNumber = options.caseNumber || '';
  const meta = options.caseMeta ?? { caseNumber };
  const date = todayString();
  /** 进度上报（无回调时为空操作） */
  const emitProgress = options.onProgress
    ? (phase: 'group' | 'merge' | 'docx' | 'done', done: number, total: number) => {
        try {
          options.onProgress?.(phase, done, total);
        } catch {
          /* 进度失败不影响生成 */
        }
      }
    : () => {};

  const caseRoot = path.join(options.outRoot, sanitizePathSegment(caseNumber || '未识别案号'));
  const outDir = await resolveOutputDir(caseRoot, date, deps.exists);
  await deps.mkdir(outDir, { recursive: true });

  const missingRequired = findMissingRequired(groups, template);

  /* ---- 1. 哈希去重 + 文件存在性过滤 ----
   * 任务 I：原先每份文书是「existsSync → sha256File（流式读）→ 合并时整文件读」三次触碰磁盘。
   * 现在：
   *  - 有 content_hash（绝大多数行，回填过）⇒ 异步 stat 判存在 + 合并时一次读（同步→异步，触碰数不变）；
   *  - 无 content_hash ⇒ **一次读**同时得到存在性与哈希（三次降为两次）。
   * 存在性判定保留是**刻意的行为等价**：缺文件的行必须按「文件丢失，已跳过」过滤掉、
   * 不进卷内目录；若省掉这一步，它会以「⚠ 未装订」混进目录（语义变化不该夹带在性能卡里）。
   */
  const seenHashes = new Set<string>();
  const usable: { group: ArchiveGroup; doc: ArchiveDocumentInput; hash: string }[] = [];
  for (const group of groups) {
    for (const doc of group.docs) {
      if (!doc.file_path) {
        warnings.push(`文件丢失，已跳过：${doc.document_name}（id=${doc.id}）`);
        continue;
      }
      let hash = doc.content_hash || '';
      if (hash) {
        // 已有哈希：只需异步确认文件还在（不再同步 existsSync）
        if (!(await deps.exists(doc.file_path))) {
          warnings.push(`文件丢失，已跳过：${doc.document_name}（id=${doc.id}）`);
          continue;
        }
      } else {
        try {
          // 一次异步读：文件存在性 + 内容哈希同时得到（不再先 existsSync 再读一遍）
          const buf = await deps.readFile(doc.file_path);
          hash = crypto.createHash('sha256').update(buf).digest('hex');
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
            warnings.push(`文件丢失，已跳过：${doc.document_name}（id=${doc.id}）`);
            continue;
          }
          warnings.push(`哈希计算失败，按未去重处理：${doc.document_name}（${(e as Error).message}）`);
          hash = `__nohash_${doc.id}`;
        }
      }
      if (seenHashes.has(hash)) {
        warnings.push(`内容重复，已去重：${doc.document_name}`);
        continue;
      }
      seenHashes.add(hash);
      usable.push({ group, doc, hash });
    }
  }

  /* ---- 2. 合并 PDF（仅 PDF 文件）并建立页次映射 ---- */
  emitProgress('group', 1, 1);
  const pdfItems: AssembleItem[] = [];
  for (const { group, doc } of usable) {
    if (!isPdfFile(doc.file_path)) continue;
    pdfItems.push({
      filePath: doc.file_path,
      title: doc.doc_title || doc.document_name,
      itemCode: group.itemCode,
      itemName: group.itemName,
      docId: doc.id,
    });
  }

  const mergedPath = path.join(outDir, '4-卷宗材料.pdf');
  let totalPages = 0;
  let mergedPdfFailed = false;
  const failedFiles = new Set<string>();
  const rangeByDocId = new Map<number, { start: number; end: number }>();
  const files: ProducedFile[] = [];

  if (pdfItems.length > 0) {
    try {
      emitProgress('merge', 0, pdfItems.length);
      const assembled = await assembleArchivePdf(pdfItems, mergedPath, deps.mergePdfsWithPageNumbers, {
        onFileDone: (done, total) => emitProgress('merge', done, total),
      });
      totalPages = assembled.totalPages;
      for (const r of assembled.ranges) {
        if (r.docId != null) rangeByDocId.set(r.docId, { start: r.startPage, end: r.endPage });
      }
      // 逐文件失败必须点名：否则卷内目录列出该材料而正文里找不到
      for (const f of assembled.failed) {
        failedFiles.add(f.filePath);
        const name = pdfItems.find((p) => p.filePath === f.filePath)?.title || f.filePath;
        warnings.push(`未能并入卷宗正文：${name}（${f.reason}）`);
      }
      if (assembled.pagesWithoutNumber > 0) {
        warnings.push(
          `有 ${assembled.pagesWithoutNumber} 页因页面旋转未印页码，装订后请人工补写`,
        );
      }
      files.push({ path: mergedPath, kind: 'merged_pdf' });
    } catch (e) {
      mergedPdfFailed = true;
      warnings.push(`卷宗材料 PDF 合并失败：${(e as Error).message}`);
    }
  } else {
    warnings.push('没有可合并的 PDF，仅生成封面/登记表/卷内目录');
  }

  for (const { doc } of usable) {
    if (doc.file_path && !isPdfFile(doc.file_path)) {
      warnings.push(`非 PDF 文件未并入卷宗正文：${doc.document_name}`);
      if (doc.file_path) failedFiles.add(doc.file_path);
    }
  }

  /* ---- 3. 卷内目录条目（每份材料一行，序号全局连续） ----
   * 未并入正文的文件 merged=false → 页次列空白且名称前缀「⚠ 未装订」，
   * 避免按目录核对时误认为已归档。
   */
  const entries: CatalogEntry[] = usable.map(({ group, doc }, idx) => {
    const range = rangeByDocId.get(doc.id);
    const dropped = !!doc.file_path && failedFiles.has(doc.file_path);
    const merged = !!range && isPdfFile(doc.file_path) && !dropped;
    return {
      seq: idx + 1,
      itemCode: group.itemCode,
      itemName: group.itemName,
      documentName: (merged ? '' : '⚠ 未装订：') + (doc.doc_title || doc.document_name),
      startPage: merged ? range!.start : null,
      endPage: merged ? range!.end : null,
      merged,
    };
  });

  /* ---- 4. 生成三件套 docx ---- */
  const coverPath = path.join(outDir, '1-案卷封面.docx');
  const registerPath = path.join(outDir, '2-归档登记表.docx');
  const catalogPath = path.join(outDir, '3-卷内目录.docx');

  await deps.writeDocx(coverPath, { kind: 'cover', meta, date });
  files.push({ path: coverPath, kind: 'cover' });
  emitProgress('docx', 1, 3);
  await deps.writeDocx(registerPath, { kind: 'register', meta, date, pages: totalPages, missingRequired });
  files.push({ path: registerPath, kind: 'register' });
  emitProgress('docx', 2, 3);
  await deps.writeDocx(catalogPath, { kind: 'catalog', meta, date, entries, pages: totalPages });
  files.push({ path: catalogPath, kind: 'catalog' });
  emitProgress('docx', 3, 3);
  emitProgress('done', 1, 1);

  return {
    ok: !mergedPdfFailed,
    outDir,
    files,
    missingRequired,
    warnings,
    pages: totalPages,
  };
}

/* ------------------------------------------------------------------ */
/* 主进程入口：直接打开本地 SQLite 读取该案号文书                          */
/* ------------------------------------------------------------------ */

interface DbRow {
  id: number;
  document_name: string | null;
  file_path: string | null;
  archive_item: string | null;
  doc_type: string | null;
  doc_title: string | null;
  content_hash: string | null;
  sort_order: number | null;
  court_name?: string | null;
  title?: string | null;
  parties_json?: string | null;
}

function rowsToInputs(rows: DbRow[]): ArchiveDocumentInput[] {
  return rows.map((r) => ({
    id: r.id,
    document_name: r.document_name || '',
    file_path: r.file_path || '',
    archive_item: r.archive_item || null,
    doc_type: r.doc_type || null,
    doc_title: r.doc_title || null,
    content_hash: r.content_hash || null,
    sort_order: r.sort_order || 0,
  }));
}

function formatParties(partiesJson: string | null | undefined): string {
  if (!partiesJson) return '';
  try {
    const list = JSON.parse(partiesJson) as { name?: string; role?: string }[];
    if (!Array.isArray(list)) return '';
    return list.map((p) => p.name).filter(Boolean).join('、');
  } catch {
    return '';
  }
}

/**
 * 一键归档入口（主进程 IPC 调用）。
 *
 * 默认从 Electron userData 下的 android_monitor.db 读取 court_documents，
 * 也可通过 options.documents 直接传入文书行（测试/其他数据源）。
 */
export async function buildArchive(
  options: BuildArchiveOptions,
  deps: ArchiveDeps = defaultDeps,
): Promise<BuildArchiveResult> {
  let inputs: ArchiveDocumentInput[];
  let caseMeta = options.caseMeta;

  if (options.documents) {
    inputs = options.documents;
  } else {
    // 统一走 db/connection.openDb：支持 options.dbPath 与测试注入，并启用 WAL。
    // connection 本身惰性加载 electron，非 Electron 环境不会在 import 阶段报错。
    const db = openDb(options.dbPath);
    try {
      const rows = db
        .prepare(
          `SELECT id, document_name, file_path,
                  COALESCE(archive_item,'') AS archive_item,
                  COALESCE(doc_type,'') AS doc_type,
                  COALESCE(doc_title,'') AS doc_title,
                  COALESCE(content_hash,'') AS content_hash,
                  COALESCE(sort_order,0) AS sort_order
             FROM court_documents
            WHERE case_number = ?
              AND status != 'failed'
            ORDER BY sort_order, document_name, id`,
        )
        .all(options.caseNumber) as DbRow[];
      inputs = rowsToInputs(rows);

      if (!caseMeta) {
        const caseRow = db
          .prepare('SELECT court_name, title, parties_json FROM cases WHERE case_number = ?')
          .get(options.caseNumber) as DbRow | undefined;
        caseMeta = {
          caseNumber: options.caseNumber,
          courtName: caseRow?.court_name || '',
          title: caseRow?.title || '',
          parties: formatParties(caseRow?.parties_json),
        };
      }
    } finally {
      db.close();
    }
  }

  const groups = groupDocuments(inputs, options.template);
  return buildArchiveFromGroups(groups, { ...options, caseMeta }, deps);
}
