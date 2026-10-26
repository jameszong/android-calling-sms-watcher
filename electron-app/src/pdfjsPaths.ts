/**
 * pdfjs-dist 包根目录解析（**零 IO 纯函数**，存在性判定通过注入的 `exists` 完成）。
 *
 * P1 背景（2026-10-26）：D13-1（eb3ebc1）把 mupdf 换成 pdfjs-dist 时，worker 与
 * cMaps/standard_fonts 的路径写成 `path.resolve(__dirname, '../node_modules/pdfjs-dist')`。
 * 这个单层 `../` 只在「直接跑源码」时成立：
 *
 * | 布局 | 运行期 __dirname | `../node_modules/pdfjs-dist` | 结果 |
 * |---|---|---|---|
 * | vitest（从 `src/` 导入） | `<worktree>/src` | 存在（含 worker，P2-4 判据） | OK（**结构性假绿**） |
 * | dev（npm start → `.vite/build/`） | `<worktree>/.vite/build` | 不存在 | FAIL |
 * | 打包（`resources/app/.vite/build/`） | `<app>/resources/app/.vite/build` | 不存在 | FAIL |
 *
 * 错误表现为 `Setting up fake worker failed: Cannot find module '...\.vite\node_modules\...'`
 * ——实测把 workerSrc 显式设成**不存在**的路径比不设更糟（不设时 pdfjs 会自行回退 fake worker）；
 * 而 cMapUrl 缺失会让中文 PDF 提取出空白且没有任何提示。
 *
 * 因此**不能用固定层数**（没有任何单一层数同时满足三种布局），改为「候选列表 + 首个可用者胜出」，
 * 全落空时 fail-loud 并列出试过的路径（本仓纪律：不静默降级）。候选各自覆盖的布局：
 *
 *  1. `'source-tree'`：`<chunkDir>/../node_modules/pdfjs-dist`
 *     源码直跑 —— vitest 的 `src/` 的上一级就是仓根。
 *  2. `'build-tree'`：`<chunkDir>/../../node_modules/pdfjs-dist`
 *     dev 与打包 —— 两者 chunk 都落在 `.vite/build/`，上一级是应用根
 *     （dev = `<worktree>/`，打包 = `<app>/resources/app/`）。
 *  3. `'packaged-resources'`：`<resourcesPath>/app/node_modules/pdfjs-dist`
 *     打包态显式候选 —— `process.resourcesPath` 是打包产物的权威根，
 *     覆盖「将来 chunk 目录层级变化」的情况（真实产物内该目录含 legacy/build、
 *     cmaps/、standard_fonts/、iccs/，2026-10-26 实测在位）。
 *
 * 与 `callAudio/paths.ts` 同族：入参注入、零隐式全局、可表驱动单测。
 * **本模块刻意不 import electron / node:fs**：调用方（pdfKit.ts）注入 exists，
 * 打包态的 `process.resourcesPath` 由调用方守卫式读取，保持本模块纯计算。
 *
 * 本模块同时是「pdfjs 数据目录 URL 形态」的**唯一出处**（`pdfjsDataUrls`）：Node/Electron 主进程下
 * pdfjs 把数据目录 url 字符串直接交给 fs 读，形态与浏览器语义不同（见该函数注释）。
 */
import path from 'node:path';

/** worker 相对包根的路径（fake worker 的 ESM 入口，也是「包根可用」的最小判据） */
export const PDFJS_WORKER_REL_PATH = 'legacy/build/pdf.worker.mjs';

/**
 * 包根是否真有可用布局：`<root>/legacy/build/pdf.worker.mjs` 存在。
 *
 * P2-4（2026-10-26）：旧实现只校验**包根目录存在**。若将来只复制了壳（目录在、worker 不在），
 * 解析会「成功」，随后 pdfjs 内部再报 fake worker failed —— 错误点离根因很远。
 * 加强到 worker 文件后，残缺副本会被跳过、落到下一个候选；全残缺则 fail-loud 列候选。
 */
export function hasPdfjsWorkerFile(
  packageRoot: string,
  exists: (p: string) => boolean,
): boolean {
  return exists(path.join(packageRoot, ...PDFJS_WORKER_REL_PATH.split('/')));
}

export interface PdfjsDistResolveInput {
  /** 运行期 chunk 所在目录（= 运行期 `__dirname`，由调用方从 import.meta.url 推出） */
  chunkDir: string;
  /** 打包态 `process.resourcesPath`；非打包/非 Electron 传 undefined */
  resourcesPath?: string;
  /** 存在性判定（注入以便单测；生产传 fs.existsSync） */
  exists: (p: string) => boolean;
}

/** 命中的候选种类（与上方布局表一一对应） */
export type PdfjsDistSource = 'source-tree' | 'build-tree' | 'packaged-resources';

export interface PdfjsDistResolution {
  /** 首个可用（含 legacy/build/pdf.worker.mjs）的 pdfjs-dist 包根；全候选落空为 null */
  baseDir: string | null;
  /** 命中的候选种类；全落空为 'none' */
  source: PdfjsDistSource | 'none';
  /** 依序试过的候选（去重；诊断与错误消息用） */
  tried: string[];
}

/**
 * 依序探测候选，返回**第一个可用**的 pdfjs-dist 包根。
 *
 * 判定对象是「包根下 `legacy/build/pdf.worker.mjs` 存在」（不是「拼出来的路径就采用」——
 * 那正是原缺陷的根因；也不是「目录在就算」——那只复制了壳的副本会让解析假成功，P2-4）。
 * 重复候选（打包态下候选 2 与候选 3 常是同一路径）只探测/记录一次。
 *
 * 挂账（P2-5，本卡不改逻辑）：候选 1 在 dev/打包态也会先探 `.vite/node_modules`——
 * 脏构建残留若恰好是**完整**副本（含 worker），会静默命中过期版本；根治需按运行态显式选候选。
 */
export function resolvePdfjsDistBase({
  chunkDir,
  resourcesPath,
  exists,
}: PdfjsDistResolveInput): PdfjsDistResolution {
  const candidates: Array<[PdfjsDistSource, string | undefined]> = [
    ['source-tree', path.resolve(chunkDir, '../node_modules/pdfjs-dist')],
    ['build-tree', path.resolve(chunkDir, '../../node_modules/pdfjs-dist')],
    [
      'packaged-resources',
      resourcesPath ? path.join(resourcesPath, 'app', 'node_modules', 'pdfjs-dist') : undefined,
    ],
  ];
  const tried: string[] = [];
  for (const [source, dir] of candidates) {
    if (!dir || tried.includes(dir)) continue;
    tried.push(dir);
    if (hasPdfjsWorkerFile(dir, exists)) return { baseDir: dir, source, tried };
  }
  return { baseDir: null, source: 'none', tried };
}

/**
 * 解析并强制得到可用目录：全候选落空即抛错（fail-loud）。
 *
 * 不静默返回 null、也不静默跳过 workerSrc 配置：
 *  - 显式 workerSrc 指向不存在的文件 ⇒ pdfjs 抛 `Setting up fake worker failed`（实测）；
 *  - 缺 cMapUrl ⇒ 中文 PDF 文本提取出空白且无任何提示。
 * 两者都是「看起来在跑、实际不工作」，必须让调用点拿到能直接定位问题的错误。
 * 错误消息列出全部候选与最小判据（`legacy/build/pdf.worker.mjs`），用户/开发者一眼能看出
 * 该把 pdfjs-dist 放在哪、或哪个副本只复制了壳。
 */
export function requirePdfjsDistBase(input: PdfjsDistResolveInput): string {
  const res = resolvePdfjsDistBase(input);
  if (!res.baseDir) {
    throw new Error(
      '未找到可用的 pdfjs-dist 包目录（判据：包根下存在 ' + PDFJS_WORKER_REL_PATH
      + '；worker 与 cMaps/standard_fonts 均为必需文件）。已尝试：\n'
      + res.tried.map((p) => `  - ${p}`).join('\n'),
    );
  }
  return res.baseDir;
}

/* ==================== 数据目录 URL 形态（cMap / standardFonts / wasm） ==================== */

export interface PdfjsDataUrls {
  /** 预定义 CMap 目录（CJK 编码 PDF 的文本提取必需） */
  cMapUrl: string;
  /** 标准 14 字体数据目录 */
  standardFontDataUrl: string;
  /** WASM 目录（JBIG2 / OpenJPEG / QCMS 图像解码） */
  wasmUrl: string;
}

/**
 * 把目录转成 pdfjs 的 factory url：**正斜杠 fs 路径 + 尾斜杠**。
 *
 * 为什么不能是 `pathToFileURL(...).href`（Tom 2026-10-26 实测，勿改回）：
 * Node/Electron 主进程下 pdfjs 用 `NodeBinaryDataFactory._fetch(url)` →
 * `node_utils_fetchData(url)` → **`fs.promises.readFile(url)`**，url 字符串被直接当文件路径。
 * `fs.readFile('file:///D:/…/UniGB-UCS2-H.bcmap')` ⇒ ENOENT（实测）；裸 fs 路径 ⇒ 正常读到
 * 43366 B。Electron 主进程 `process.type==='browser'` ⇒ `isNodeJS=true`，不走 DOM 工厂，
 * 没有「浏览器态」回退可指望。
 *
 * 为什么尾斜杠不可省、反斜杠必须归一：pdfjs `getFactoryUrlProp` 对不以 `/` 结尾的字符串
 * 直接 `throw new Error('Invalid factory url: "…" must include trailing slash.')`；
 * Windows 反斜杠结尾（`…\cmaps\`）同样被判非法 ⇒ 统一 `\` → `/`。
 * 用 `replace(/\\/g, '/')` 而非 `split(path.sep).join('/')`：前者与运行平台无关，
 * 纯函数在任何平台（含 CI 非 Windows）都产出同一形态。
 *
 * **workerSrc 是唯一例外**（见 pdfKit.ts loadPdfjs）：fake worker 走 `import(workerSrc)`，
 * ESM 需要 file:// URL，不得按本函数形态「统一」。
 */
export function toPdfjsFactoryUrl(dir: string): string {
  const posix = dir.replace(/\\/g, '/');
  return posix.endsWith('/') ? posix : `${posix}/`;
}

/**
 * 按 pdfjs-dist 包根产出三个数据目录 url（唯一出处；pdfKit.ts 只转发）。
 *
 * 不加 `iccUrl`：pdfjs 6.4.299 的 `getDocument` 确实接受该参数（types/src/display/api.d.ts:79），
 * 但它唯一的消费者是 worker 里的 `CmykICCBasedCS`，而后者先要求 `IccColorSpace.isUsable`——
 * 该判定在 Node 下走 `fetchSync()`（XMLHttpRequest 同步 GET，Node 无此全局）必然抛错被吞成
 * warn ⇒ `iccUrl` 在主进程下**永远不可能生效**。传了只是死配置（还多一条尾斜杠约束），故不传。
 */
export function pdfjsDataUrls(baseDir: string): PdfjsDataUrls {
  return {
    cMapUrl: toPdfjsFactoryUrl(path.join(baseDir, 'cmaps')),
    standardFontDataUrl: toPdfjsFactoryUrl(path.join(baseDir, 'standard_fonts')),
    wasmUrl: toPdfjsFactoryUrl(path.join(baseDir, 'wasm')),
  };
}
