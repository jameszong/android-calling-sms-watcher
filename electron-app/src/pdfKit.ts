/**
 * pdfKit — 纯 JS/WASM 的 PDF 能力层（禁止 Python / 本机额外运行时）。
 *
 * - 渲染首页 PNG、文本提取、页数：pdfjs-dist (Apache-2.0) + @napi-rs/canvas (MIT)
 * - PDF 合并 + 底部居中页码：pdf-lib (MIT)
 *
 * D13-1（2026-10-21）：mupdf (AGPL) 替换为 pdfjs-dist + @napi-rs/canvas，消除许可证冲突。
 *
 * 打包注意：pdfjs-dist 的 worker 为 .mjs 文件，需在 Node.js 环境通过 file:// URL 加载。
 * **包根路径必须走 `pdfjsPaths.resolvePdfjsDistBase` 的多候选探测**（P1，2026-10-26）：
 * 单层 `../node_modules` 只在 vitest（从 `src/` 导入）成立，dev 与打包态 chunk 都在
 * `.vite/build/` 下会解析到不存在的 `.vite/node_modules`；见该模块注释的布局表。
 * 本文件**刻意不在顶层 import electron**（以便纯 Node/Vitest 下可引用）：
 * `process.resourcesPath` 在运行期守卫式读取（同 adbPath.ts 形态）。
 * @napi-rs/canvas 为 NAPI 原生模块，需加入 forge external 和 postPackage 复制；
 * **它只是 JS 壳、包内没有 .node**，原生二进制在它的平台 optionalDependency
 * （win32-x64 → `@napi-rs/canvas-win32-x64-msvc` 里的 skia.win32-x64-msvc.node + icudtl.dat）。
 * 只列壳不列平台子包 ⇒ 绿色版启动即崩（D13-1 漏项，2026-10-26 隔离态实证）；
 * 平台子包名由 build/packageGuards.ts 从各包 optionalDependencies 推导，勿手抄清单。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';
import { PDFDocument, StandardFonts, rgb, type PDFPage } from 'pdf-lib';
import { sha256File as sha256FileAsync } from './hashUtil';
import { pdfjsDataUrls, requirePdfjsDistBase } from './pdfjsPaths';

/* ==================== pdfjs-dist 类型与加载 ==================== */

/** pdfjs-dist 的最小类型声明（避免直接依赖其庞大的 .d.ts） */
interface PdfjsTextItem {
  str: string;
  transform: number[];  // [scaleX, skewY, skewX, scaleY, translateX, translateY]
}
interface PdfjsTextContent {
  items: PdfjsTextItem[];
}
interface PdfjsPage {
  getViewport(params: { scale: number }): { width: number; height: number };
  getTextContent(): Promise<PdfjsTextContent>;
  render(params: { canvasContext: unknown; viewport: unknown }): { promise: Promise<void> };
}
interface PdfjsDocument {
  numPages: number;
  getPage(index: number): Promise<PdfjsPage>;
  loadingTask: { destroy(): Promise<void> };
}
interface PdfjsModule {
  getDocument(params: { data: Uint8Array; password?: string; cMapUrl?: string; cMapPacked?: boolean; standardFontDataUrl?: string; wasmUrl?: string }): { promise: Promise<PdfjsDocument> };
  GlobalWorkerOptions: { workerSrc: string };
  PasswordException: new (msg: string, code: number) => Error;
  InvalidPDFException: new (msg: string) => Error;
}

/**
 * 动态加载 pdfjs-dist legacy 构建（ESM .mjs）。
 * 缓存模块实例，避免重复初始化 WASM；**失败态不缓存**（见下方 catch）。
 */
let pdfjsPromise: Promise<PdfjsModule> | null = null;

/**
 * pdfjs-dist 包根目录：worker 路径与 cMaps/standard_fonts 的**唯一出处**。
 * 解析成功才缓存；失败保持 null ⇒ 下次调用重试（一次瞬时失败不得固化成永久失败）。
 */
let pdfjsDistBaseDir: string | null = null;

/**
 * 取 pdfjs-dist 包根（首次解析后缓存）。
 *
 * 入参注入形态：chunkDir 来自 import.meta.url；打包态 `process.resourcesPath` 运行期
 * 守卫读取（不在模块顶层 import electron）。全候选落空由 requirePdfjsDistBase fail-loud。
 */
function resolvePdfjsDistBaseDir(): string {
  if (pdfjsDistBaseDir) return pdfjsDistBaseDir;
  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath;
  pdfjsDistBaseDir = requirePdfjsDistBase({
    chunkDir: path.dirname(fileURLToPath(import.meta.url)),
    resourcesPath: typeof resourcesPath === 'string' && resourcesPath ? resourcesPath : undefined,
    exists: (p) => fs.existsSync(p),
  });
  return pdfjsDistBaseDir;
}

function loadPdfjs(): Promise<PdfjsModule> {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      // 先解析包根再 import：路径缺失时错误直指缺什么，而不是 pdfjs 内部的
      // "fake worker failed"（后者不告诉用户该把 pdfjs-dist 放在哪）。
      const baseDir = resolvePdfjsDistBaseDir();
      const mod = await import('pdfjs-dist/legacy/build/pdf.mjs') as unknown as PdfjsModule;
      // 配置 worker 路径：Node.js 环境需要 file:// URL（fake worker 走 import(workerSrc)，
      // ESM 需要 URL）。**这是唯一必须用 file:// 的路径**：cMapUrl/standardFontDataUrl/wasmUrl
      // 走 pdfjsDataUrls 的正斜杠 fs 形态（NodeBinaryDataFactory 把它们直接交给 fs.readFile，
      // file:// 会 ENOENT）——勿把本行「统一」成同一形态（2026-10-26 Tom 评审实测）。
      mod.GlobalWorkerOptions.workerSrc = pathToFileURL(
        path.join(baseDir, 'legacy', 'build', 'pdf.worker.mjs'),
      ).href;
      return mod;
    })().catch((e: unknown) => {
      // 失败态不固化：清掉缓存，让后续调用重试（否则本进程生命周期内 PDF 能力永久失效）。
      pdfjsPromise = null;
      throw e;
    });
  }
  return pdfjsPromise;
}

/**
 * pdfjs-dist 数据目录（cMap + standardFonts + wasm），CJK 文本提取与扫描件解码必需。
 *
 * **形态是「正斜杠 fs 路径 + 尾斜杠」，不是 file:// URL**（2026-10-26 Tom 评审实测）：
 * Node/Electron 主进程下 pdfjs 走 `NodeBinaryDataFactory._fetch(url, kind)` →
 * `node_utils_fetchData(url)` → **`fs.promises.readFile(url)`**，url 字符串直接当文件路径；
 * `file:///D:/…` ⇒ ENOENT（实测），裸 fs 路径 ⇒ 正常读取（43366 B）。
 * 反斜杠 + 尾斜杠会被 pdfjs `getFactoryUrlProp` 判 `Invalid factory url`（必须尾斜杠）。
 * 形态唯一出处 = `pdfjsPaths.pdfjsDataUrls`，本函数只转发（勿在此自拼第二份）。
 * `workerSrc` 是**唯一例外**：fake worker 走 `import()`，ESM 需要 file:// URL（见 loadPdfjs）。
 *
 * 缺 wasmUrl 的后果（实测）：CCITT/JBIG2 扫描件两条路同时断（WASM 报未提供，
 * JS 回退又去同一 baseUrl 找 `*_nowasm_fallback.js`）⇒ 渲染纯白、无文本。
 */
function getFontDataPaths() {
  // 与 loadPdfjs 共用同一次解析结果（pdfjsDistBaseDir 缓存）——一件事一个出处。
  return pdfjsDataUrls(resolvePdfjsDistBaseDir());
}

/**
 * Buffer → Uint8Array **零拷贝视图**（避免 `new Uint8Array(buf)` 双拷贝）。
 * 仅当 Buffer 独占整个 ArrayBuffer 时安全：小文件（< 4KB）来自 Node 内存池的切片，
 * 把池的 ArrayBuffer 交给下游库（pdfjs 可能 transfer 给 worker）会连带 detach 整块池，
 * 所以这类退回拷贝——几 KB 的代价可忽略。
 */
function asByteView(buf: Buffer): Uint8Array {
  return buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength
    ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    : new Uint8Array(buf);
}

/**
 * 读 PDF 字节（异步，任务 I）：法院扫描件常见 5–30MB，同步读会阻塞主进程事件循环。
 */
async function readPdfBytes(pdfPath: string): Promise<Uint8Array> {
  try {
    return asByteView(await fs.promises.readFile(pdfPath));
  } catch (e) {
    // 不做 existsSync 预检（那是又一次同步 syscall）：ENOENT 直接映射为原有中文文案，
    // 其余错误（EACCES/EBUSY…）原样抛，保留真实原因。
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`PDF 文件不存在: ${pdfPath}`, { cause: e });
    }
    throw e;
  }
}

/**
 * 打开 PDF 并拦截加密件。
 *
 * pdfjs-dist 对加密 PDF 抛出 PasswordException；
 * 静默送空白图给视觉模型会导致"AI 识别不出传票信息"这种难以排查的现象。
 */
async function openPdfDoc(pdfPath: string): Promise<PdfjsDocument> {
  const pdfjs = await loadPdfjs();
  const fontPaths = getFontDataPaths();
  try {
    const task = pdfjs.getDocument({
      data: await readPdfBytes(pdfPath),
      cMapUrl: fontPaths.cMapUrl,
      cMapPacked: true,
      standardFontDataUrl: fontPaths.standardFontDataUrl,
      wasmUrl: fontPaths.wasmUrl,
    });
    return await task.promise;
  } catch (e) {
    // pdfjs-dist 加密件抛 PasswordException
    if (e && typeof e === 'object' && (e as { name?: string }).name === 'PasswordException') {
      throw new Error(`PDF 已加密，需口令后才能读取: ${pdfPath}`, { cause: e });
    }
    throw e;
  }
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
  const doc = await openPdfDoc(pdfPath);
  try {
    if (doc.numPages < 1) {
      throw new Error(`PDF 无有效页面: ${pdfPath}`);
    }
    const page = await doc.getPage(1);
    const scale = dpi / 72;
    const viewport = page.getViewport({ scale });

    // 用 @napi-rs/canvas 提供 canvas context
    const canvas = createCanvas(viewport.width, viewport.height);
    const ctx = canvas.getContext('2d');
    await page.render({ canvasContext: ctx, viewport }).promise;

    const pngBuffer = canvas.toBuffer('image/png');
    return {
      data: pngBuffer.toString('base64'),
      width: viewport.width,
      height: viewport.height,
    };
  } finally {
    await doc.loadingTask.destroy();
  }
}

/**
 * 从 pdfjs-dist 的 TextContent items 拼接为保留空白结构的文本。
 *
 * 策略：按 Y 坐标（transform[5]）分组同行，行内按 X 坐标（transform[4]）排序，
 * 组间用换行符、组内用空格连接。模拟 mupdf 的 'preserve-whitespace' 语义。
 */
function textContentToString(textContent: PdfjsTextContent): string {
  const items = textContent.items;
  if (!items || items.length === 0) return '';

  // 按 Y 坐标分组同行（容差 2pt）
  interface LineItem { x: number; endX: number; str: string; height: number }
  const lines: LineItem[][] = [];
  let currentY: number | null = null;
  let currentLine: LineItem[] = [];

  for (const item of items) {
    if (!item.str) continue;
    const y = Math.round(item.transform[5]);
    const x = item.transform[4];
    // transform[0] = scaleX (≈字号), str 宽度 ≈ str.length * scaleX
    const height = Math.abs(item.transform[0]) || 12;
    const endX = x + item.str.length * height;

    if (currentY !== null && Math.abs(y - currentY) > 2) {
      lines.push(currentLine);
      currentLine = [];
    }
    currentY = y;
    currentLine.push({ x, endX, str: item.str, height });
  }
  if (currentLine.length > 0) lines.push(currentLine);

  // 每行按 X 排序，近距离 items 直接拼接（无空格），远距离用空格分隔
  return lines
    .map(line => {
      const sorted = line.sort((a, b) => a.x - b.x);
      let result = sorted[0].str;
      for (let i = 1; i < sorted.length; i++) {
        const prev = sorted[i - 1];
        const cur = sorted[i];
        const gap = cur.x - prev.endX;
        // 间距 < 字号的 30% → 视为连续文本（如同一数字"108"被拆成"10"+"8"）
        if (gap < prev.height * 0.3) {
          result += cur.str;
        } else {
          result += ' ' + cur.str;
        }
      }
      return result;
    })
    .join('\n');
}

/**
 * 提取 PDF 文本（前若干页，默认全部，0/负数视为全部）。
 * 扫描件/无文本层 PDF 返回空字符串。
 */
export async function extractPdfText(
  pdfPath: string,
  maxPages = 0,
): Promise<string> {
  const doc = await openPdfDoc(pdfPath);
  try {
    const total = doc.numPages;
    const limit = maxPages && maxPages > 0 ? Math.min(maxPages, total) : total;
    const parts: string[] = [];
    for (let i = 1; i <= limit; i += 1) {
      const page = await doc.getPage(i);
      const textContent = await page.getTextContent();
      parts.push(textContentToString(textContent));
    }
    return parts.join('\n').trim();
  } finally {
    await doc.loadingTask.destroy();
  }
}

/** 获取 PDF 页数。 */
export async function getPdfPageCount(pdfPath: string): Promise<number> {
  const doc = await openPdfDoc(pdfPath);
  try {
    return doc.numPages;
  } finally {
    await doc.loadingTask.destroy();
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
    // 失败项会回传给调用方写入 warnings，否则卷内目录会出现"有目录、无正文"。
    try {
      if (!source.filePath) {
        perFilePages.push(0);
        failed.push({ filePath: '(空路径)', reason: '文件不存在' });
        opts.onFileDone?.(perFilePages.length, sources.length);
        continue;
      }
      // 一次异步读完成「存在性判定 + 取字节」（任务 I）：原写法 existsSync + readFileSync
      // 是两次同步 syscall，且大文件会把主进程事件循环按住。
      let sourceBytes: Buffer;
      try {
        sourceBytes = await fs.promises.readFile(source.filePath);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
          perFilePages.push(0);
          failed.push({ filePath: source.filePath, reason: '文件不存在' });
          opts.onFileDone?.(perFilePages.length, sources.length);
          continue;
        }
        throw e;
      }
      // 不用 ignoreEncryption：pdf-lib 无解密能力，强并会产出"有页码但内容空白"的假页面。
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

  // mkdir 的 recursive 语义本身就是「不存在则建、存在则无操作」，不必先 existsSync
  await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
  const outBytes = await merged.save();
  await fs.promises.writeFile(outPath, outBytes);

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
