/**
 * pdfKit — 纯 JS/WASM 的 PDF 能力层（禁止 Python / 本机额外运行时）。
 *
 * - 渲染首页 PNG、文本提取、页数：mupdf（官方 WASM 包，Node 主进程可用）
 * - PDF 合并 + 底部居中页码：pdf-lib
 *
 * 打包注意（见 CLAUDE.md / docs/开发任务书-文书卷宗.md）：
 *   mupdf 在运行时通过 `import.meta.url` 相对路径以 fs.readFileSync 加载
 *   `dist/mupdf-wasm.wasm`，因此 vite 主进程构建必须把 `mupdf` 外部化，
 *   forge postPackage 再把整个 node_modules/mupdf 复制进 app 目录。
 *   mupdf 使用顶层 await，必须以动态 import 加载。
 *
 * License 提示：npm `mupdf` 包为 AGPL-3.0-or-later（可向 Artifex 购买商业许可）。
 * pdf-lib 为 MIT。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PDFDocument, StandardFonts, rgb, type PDFPage } from 'pdf-lib';
import { sha256File as sha256FileAsync } from './hashUtil';

/** mupdf 的类型声明未随包导出为命名模块类型，按需最小化声明。 */
interface MupdfPixmap {
  getWidth(): number;
  getHeight(): number;
  asPNG(): Uint8Array;
}
interface MupdfStructuredText {
  asText(): string;
}
interface MupdfPage {
  getBounds(): [number, number, number, number];
  toPixmap(matrix: unknown, colorspace: unknown, alpha: boolean): MupdfPixmap;
  toStructuredText(options: unknown): MupdfStructuredText;
}
interface MupdfDocument {
  countPages(): number;
  loadPage(index: number): MupdfPage;
  /** 加密 PDF 返回 true：首页会渲染成空白，必须识别并报错而不是静默送空图给模型 */
  needsPassword?(): boolean;
  destroy(): void;
}
interface MupdfModule {
  Document: {
    openDocument(
      data: Uint8Array | ArrayBuffer | Buffer,
      magic?: string,
    ): MupdfDocument;
  };
  Matrix: { scale(sx: number, sy: number): unknown };
  ColorSpace: { DeviceRGB: unknown };
}

/**
 * 动态加载 mupdf（含顶层 await，且被 vite external 后走 Node ESM 解析）。
 * 缓存模块实例，避免重复初始化 10MB 的 wasm 模块。
 */
let mupdfPromise: Promise<MupdfModule> | null = null;
function loadMupdf(): Promise<MupdfModule> {
  if (!mupdfPromise) {
    mupdfPromise = import('mupdf') as unknown as Promise<MupdfModule>;
  }
  return mupdfPromise;
}

function readPdfBytes(pdfPath: string): Buffer {
  if (!fs.existsSync(pdfPath)) {
    throw new Error(`PDF 文件不存在: ${pdfPath}`);
  }
  return fs.readFileSync(pdfPath);
}

/**
 * 打开 PDF 并拦截须口令的加密件。
 *
 * 加密文档在 mupdf 下 countPages/loadPage 不报错但渲染为空白页，
 * 静默送空白图给视觉模型会导致“AI 识别不出传票信息”这种难以排查的现象。
 */
async function openPdfDoc(pdfPath: string): Promise<{ mupdf: MupdfModule; doc: MupdfDocument }> {
  const mupdf = await loadMupdf();
  const doc = mupdf.Document.openDocument(readPdfBytes(pdfPath), 'application/pdf');
  if (doc.needsPassword?.()) {
    doc.destroy();
    throw new Error(`PDF 已加密，需口令后才能读取: ${pdfPath}`);
  }
  return { mupdf, doc };
}

export interface RenderedPage {
  /** PNG 数据（base64，无 data URI 前缀） */
  data: string;
  width: number;
  height: number;
}

/**
 * 将 PDF 首页渲染为 PNG（base64），供视觉模型识别。
 * @param pdfPath PDF 绝对路径
 * @param dpi 分辨率，默认 150（与旧 PyMuPDF 方案保持一致）
 */
export async function renderPdfFirstPageBase64(
  pdfPath: string,
  dpi = 150,
): Promise<RenderedPage> {
  const { mupdf, doc } = await openPdfDoc(pdfPath);
  try {
    if (doc.countPages() < 1) {
      throw new Error(`PDF 无有效页面: ${pdfPath}`);
    }
    const page = doc.loadPage(0);
    const scale = dpi / 72;
    const pixmap = page.toPixmap(
      mupdf.Matrix.scale(scale, scale),
      mupdf.ColorSpace.DeviceRGB,
      false,
    );
    const pngBytes = pixmap.asPNG();
    return {
      data: Buffer.from(pngBytes).toString('base64'),
      width: pixmap.getWidth(),
      height: pixmap.getHeight(),
    };
  } finally {
    doc.destroy();
  }
}

/**
 * 提取 PDF 文本（前若干页，默认全部，0/负数视为全部）。
 * 扫描件/无文本层 PDF 返回空字符串。
 */
export async function extractPdfText(
  pdfPath: string,
  maxPages = 0,
): Promise<string> {
  const { doc } = await openPdfDoc(pdfPath);
  try {
    const total = doc.countPages();
    const limit = maxPages && maxPages > 0 ? Math.min(maxPages, total) : total;
    const parts: string[] = [];
    for (let i = 0; i < limit; i += 1) {
      const stext = doc.loadPage(i).toStructuredText('preserve-whitespace');
      parts.push(stext.asText());
    }
    return parts.join('\n').trim();
  } finally {
    doc.destroy();
  }
}

/** 获取 PDF 页数。 */
export async function getPdfPageCount(pdfPath: string): Promise<number> {
  const { doc } = await openPdfDoc(pdfPath);
  try {
    return doc.countPages();
  } finally {
    doc.destroy();
  }
}

/** 计算文件 SHA-256（十六进制，小写），用于内容去重。失败抛错。 */
export async function sha256File(filePath: string): Promise<string> {
  const hex = await sha256FileAsync(filePath);
  if (hex == null) throw new Error(`无法读取文件计算哈希: ${filePath}`);
  return hex;
}

export interface MergeSource {
  filePath: string;
  /** 可选标题（卷宗目录/日志用，当前不影响合并本身） */
  title?: string;
}

export interface MergeResult {
  /** 合并后总页数 */
  pages: number;
  /** 每个输入文件贡献的页数（与 sources 顺序一致；0 = 该文件未并入） */
  perFilePages: number[];
  /** 未能并入的文件与原因（调用方必须写进 warnings，不能静默丢页） */
  failed: { filePath: string; reason: string }[];
  /** 因 /Rotate 未画页码的页数（需告知用户校对） */
  pagesWithoutNumber: number;
}

export interface MergeOptions {
  /** 起始页码，默认 1 */
  startNumber?: number;
  /** 页码字号，默认 10 */
  fontSize?: number;
  /**
   * 每处理完一个源文件回调一次（合并是整个流程里最慢的阶段，
   * 没有逐文件进度就退化成 0%→100% 跳变）。
   */
  onFileDone?: (done: number, total: number) => void;
}

/**
 * 合并多个 PDF 为一个文件，并在每页底部居中加阿拉伯数字页码。
 *
 * - 非 PDF 输入会被跳过并记录（卷宗场景调用方应先过滤）；
 * - 页码跨文件连续（startNumber 起）；
 * - 字体用 Helvetica（只渲染数字，无中文问题）；
 * - 不修改源文件，结果写入 outPath（目录不存在则创建）。
 */
export async function mergePdfsWithPageNumbers(
  sources: MergeSource[],
  outPath: string,
  opts: MergeOptions = {},
): Promise<MergeResult> {
  const startNumber = opts.startNumber ?? 1;
  const fontSize = opts.fontSize ?? 10;
  if (!sources || sources.length === 0) {
    throw new Error('mergePdfsWithPageNumbers: sources 为空');
  }

  const merged = await PDFDocument.create();
  const font = await merged.embedFont(StandardFonts.Helvetica);
  const perFilePages: number[] = [];
  const failed: { filePath: string; reason: string }[] = [];
  let pagesWithoutNumber = 0;
  let currentPageNumber = startNumber;

  for (const source of sources) {
    // 单个源文件失败只跳过该文件并记录原因，绝不能中断整本卷宗；
    // 失败项会回传给调用方写入 warnings，否则卷内目录会出现“有目录、无正文”。
    try {
      if (!source.filePath || !fs.existsSync(source.filePath)) {
        perFilePages.push(0);
        failed.push({ filePath: source.filePath || '(空路径)', reason: '文件不存在' });
        opts.onFileDone?.(perFilePages.length, sources.length);
        continue;
      }
      const sourceBytes = fs.readFileSync(source.filePath);
      // 不用 ignoreEncryption：pdf-lib 无解密能力，强并会产出“有页码但内容空白”的假页面。
      const probe = await PDFDocument.load(sourceBytes, { ignoreEncryption: true });
      if (probe.isEncrypted) {
          perFilePages.push(0);
        failed.push({ filePath: source.filePath, reason: 'PDF 已加密（无口令），未并入正文' });
        opts.onFileDone?.(perFilePages.length, sources.length);
        continue;
      }
      const pageCount = probe.getPageCount();
      // copyPages 仅把页对象复制进目标文档，必须 addPage 才会进入页树。
      const copied = await merged.copyPages(probe, probe.getPageIndices());
      for (const page of copied) {
        merged.addPage(page);
        const pos = pageNumberPosition(page, fontSize);
        if (pos) {
          page.drawText(String(currentPageNumber), {
            ...pos,
            size: fontSize,
            font,
            color: rgb(0, 0, 0),
          });
        } else {
          // 带 /Rotate 的页不强行画码（几何补偿靠猜会把码画到页外），
          // 但必须计数上报，否则装订后才发现页码缺失。
          pagesWithoutNumber += 1;
        }
        currentPageNumber += 1;
      }
      perFilePages.push(pageCount);
      opts.onFileDone?.(perFilePages.length, sources.length);
    } catch (e) {
      // 原先 copyPages/drawText 在 try 之外，一份页对象异常会抛出导致整本卷宗丢正文
      perFilePages.push(0);
      failed.push({
        filePath: source.filePath || '(空路径)',
        reason: (e && (e as Error).message) ? (e as Error).message : '未知解析错误',
      });
      opts.onFileDone?.(perFilePages.length, sources.length);
    }
  }

  if (merged.getPageCount() === 0) {
    throw new Error('mergePdfsWithPageNumbers: 没有可合并的有效 PDF');
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const outBytes = await merged.save();
  fs.writeFileSync(outPath, outBytes);

  return { pages: merged.getPageCount(), perFilePages, failed, pagesWithoutNumber };
}

/**
 * 计算页码落点（底部居中）。
 *
 * 两个必须考虑的陷阱：
 *  1. MediaBox 原点可能非 0（如 [72 72 612 792]），pdf-lib 的 drawText 不做原点
 *     平移，旧实现固定 y:18 会把页码画到可视区外；
 *  2. 页面带 /Rotate 90/180/270 时（扫描件与手机拍照页很常见），不补偿旋转
 *     会把页码画到侧边。本期对旋转页不画码并以上报页数代替静默错画。
 *
 * @returns null 表示该页跳过画码（需要人工知晓的旋转页）
 */
function pageNumberPosition(
  page: PDFPage,
  fontSize: number,
): { x: number; y: number } | null {
  const rotation = Number(page.getRotation()?.angle ?? 0) % 360;
  if (rotation !== 0) return null;
  const box = page.getMediaBox();
  // 估宽：Helvetica 数字约 0.55em/字，居中偏移半个字串
  const textEstimate = (fontSize * 0.55) / 2;
  return {
    x: box.x + box.width / 2 - textEstimate,
    y: box.y + fontSize + 8,
  };
}
