/**
 * pdfjsPaths.ts 表驱动单测（P1：pdfjs-dist 路径解析，2026-10-26）。
 *
 * 为什么必须新建而不是沿用 `test/pdfKit.test.ts`：
 * 后者从 `../src/pdfKit` 导入 ⇒ 运行期 `__dirname` = `<worktree>/src` ⇒ 候选 1
 * `<worktree>/node_modules/pdfjs-dist` **真实存在** ⇒ 无论路径逻辑写成单层还是多层都绿。
 * 这正是该缺陷潜伏 5 天（D13-1 → 首次打包）的结构性盲点。
 *
 * 本文件用**临时目录夹具**重建三种布局（在 tmpdir 下造出 `node_modules/pdfjs-dist`
 * 与 `legacy/build/pdf.worker.mjs`、`cmaps/`、`standard_fonts/` 哨兵），
 * 断言命中预期的候选、且**不会**命中不存在的层（如 `.vite/node_modules`）。
 * 变异钉：
 *  - M-A 改回固定单层 `'../node_modules/pdfjs-dist'` → dev/打包用例红；
 *  - M-B 把候选 2 排到候选 1 前 → 「首个存在者胜出」用例红（source 不符）；
 *  - M-C 把 requirePdfjsDistBase 的 throw 改成静默返回 → 「全落空」用例红；
 *  - M-D 把 cMapUrl 改回 `pathToFileURL(...).href` → 形态钉（纯函数 + 源码钉）红；
 *  - M-E 把 pdfKit.ts 两处接线退回单层 `'../node_modules/pdfjs-dist'` → 源码钉红；
 *  - M-F 删掉 getDocument 的 `wasmUrl` → 源码钉红。
 *
 * 源码钉先 `plain()` 剥注释再断言（本仓先例 test/callAudioSpliceDisplay.test.ts）：
 * 注释里天然会讨论 `pathToFileURL` 与单层路径（「不能改成」），只有真代码里出现才是缺陷。
 */
import { afterAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PDFJS_WORKER_REL_PATH,
  hasPdfjsWorkerFile,
  pdfjsDataUrls,
  requirePdfjsDistBase,
  resolvePdfjsDistBase,
  toPdfjsFactoryUrl,
} from '../src/pdfjsPaths';

const roots: string[] = [];

/** 每个用例一个独立根目录（用例间零共享，可并行） */
function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfjs-paths-'));
  roots.push(root);
  return root;
}

afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

/**
 * 在给定包根下造出 pdfjs-dist 的最小哨兵结构。
 * P2-4 起解析判据是 `<root>/legacy/build/pdf.worker.mjs`（不再是「包根目录存在」），
 * 所以哨兵**必须**含 worker 文件——本函数本来就写了它，故既有 11 例无需改夹具。
 */
function installPdfjs(packageRoot: string): void {
  fs.mkdirSync(path.join(packageRoot, 'legacy', 'build'), { recursive: true });
  fs.mkdirSync(path.join(packageRoot, 'cmaps'), { recursive: true });
  fs.mkdirSync(path.join(packageRoot, 'standard_fonts'), { recursive: true });
  fs.mkdirSync(path.join(packageRoot, 'wasm'), { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'legacy', 'build', 'pdf.worker.mjs'), '');
  fs.writeFileSync(path.join(packageRoot, 'cmaps', 'Adobe-Japan1-UCS2.bcmap'), '');
  fs.writeFileSync(path.join(packageRoot, 'standard_fonts', 'FoxitSans.pfb'), '');
  fs.writeFileSync(path.join(packageRoot, 'wasm', 'openjpeg.wasm'), '');
}

/** 只复制了壳：包根目录在、worker 不在（P2-4 的假成功形态） */
function installPdfjsShell(packageRoot: string): void {
  fs.mkdirSync(path.join(packageRoot, 'cmaps'), { recursive: true });
}

/** 真实存在性判定（夹具都落在真实磁盘上，不用假想路径） */
const exists = (p: string) => fs.existsSync(p);

/** 消费链断言：解析出的包根必须能推出真实存在的 worker 文件 */
function expectWorkerPresent(baseDir: string | null): void {
  expect(baseDir).toBeTruthy();
  expect(fs.existsSync(path.join(baseDir as string, 'legacy', 'build', 'pdf.worker.mjs'))).toBe(true);
}

describe('resolvePdfjsDistBase：三种布局（表驱动，真实磁盘夹具）', () => {
  it('vitest 源码布局（<worktree>/src）→ 候选 1 source-tree，不落到任何上一层', () => {
    const root = makeRoot();
    const chunkDir = path.join(root, 'worktree', 'src');
    fs.mkdirSync(chunkDir, { recursive: true });
    const expected = path.join(root, 'worktree', 'node_modules', 'pdfjs-dist');
    installPdfjs(expected);

    const res = resolvePdfjsDistBase({ chunkDir, exists });

    expect(res.baseDir).toBe(expected);
    expect(res.source).toBe('source-tree');
    // 首个就命中 ⇒ 不应再去探测二层
    expect(res.tried).toEqual([expected]);
    expectWorkerPresent(res.baseDir);
  });

  it('dev 布局（<worktree>/.vite/build）→ 跳过不存在的 .vite/node_modules，命中 ../../（回归钉）', () => {
    const root = makeRoot();
    const chunkDir = path.join(root, 'worktree', '.vite', 'build');
    fs.mkdirSync(chunkDir, { recursive: true });
    // 缺陷原貌会拼出这个路径；它必须不存在，且必须被跳过
    const broken = path.join(root, 'worktree', '.vite', 'node_modules', 'pdfjs-dist');
    const expected = path.join(root, 'worktree', 'node_modules', 'pdfjs-dist');
    installPdfjs(expected);

    const res = resolvePdfjsDistBase({ chunkDir, exists });

    expect(fs.existsSync(broken)).toBe(false);
    expect(res.baseDir).toBe(expected);
    expect(res.baseDir).not.toBe(broken);
    expect(res.source).toBe('build-tree');
    // 先试过单层（不存在），再试二层（存在）——改回固定单层时这里与 baseDir 同时变红
    expect(res.tried).toEqual([broken, expected]);
    expectWorkerPresent(res.baseDir);
  });

  it('打包布局（resources/app/.vite/build）→ 命中 resources/app/node_modules（候选 2 与 3 同路径去重）', () => {
    const root = makeRoot();
    const resourcesPath = path.join(root, 'app', 'resources');
    const chunkDir = path.join(resourcesPath, 'app', '.vite', 'build');
    fs.mkdirSync(chunkDir, { recursive: true });
    const expected = path.join(resourcesPath, 'app', 'node_modules', 'pdfjs-dist');
    installPdfjs(expected);

    const res = resolvePdfjsDistBase({ chunkDir, resourcesPath, exists });

    expect(res.baseDir).toBe(expected);
    // 候选 2（chunk 上一层）先于候选 3（resourcesPath 显式）命中
    expect(res.source).toBe('build-tree');
    // 候选 3 与候选 2 同路径 ⇒ 去重后只记录一次
    expect(res.tried).toEqual([
      path.join(resourcesPath, 'app', '.vite', 'node_modules', 'pdfjs-dist'),
      expected,
    ]);
    expectWorkerPresent(res.baseDir);
  });

  it('打包布局层级变化（chunk 更深）→ resourcesPath 显式候选兜底 source-tree→packaged-resources', () => {
    const root = makeRoot();
    const resourcesPath = path.join(root, 'app', 'resources');
    // 模拟将来 chunk 目录层级变化：前两个相对候选都会落空
    const chunkDir = path.join(resourcesPath, 'app', '.vite', 'build', 'chunks', 'deep');
    fs.mkdirSync(chunkDir, { recursive: true });
    const expected = path.join(resourcesPath, 'app', 'node_modules', 'pdfjs-dist');
    installPdfjs(expected);

    const res = resolvePdfjsDistBase({ chunkDir, resourcesPath, exists });

    expect(res.baseDir).toBe(expected);
    expect(res.source).toBe('packaged-resources');
    expect(res.tried).toHaveLength(3);
    expectWorkerPresent(res.baseDir);
  });

  it('非打包（resourcesPath 未定义）不产生候选 3', () => {
    const root = makeRoot();
    const chunkDir = path.join(root, 'worktree', '.vite', 'build');
    fs.mkdirSync(chunkDir, { recursive: true });
    const res = resolvePdfjsDistBase({ chunkDir, exists });
    expect(res.baseDir).toBeNull();
    expect(res.tried).toHaveLength(2);
    expect(res.tried.every((p) => p.includes('node_modules'))).toBe(true);
  });
});

describe('候选顺序：首个存在者胜出（顺序钉，防候选倒序）', () => {
  it('vitest 布局下祖先目录也有 node_modules 时，仍命中候选 1', () => {
    const root = makeRoot();
    const chunkDir = path.join(root, 'worktree', 'src');
    fs.mkdirSync(chunkDir, { recursive: true });
    const near = path.join(root, 'worktree', 'node_modules', 'pdfjs-dist');
    const far = path.join(root, 'node_modules', 'pdfjs-dist');
    installPdfjs(near);
    installPdfjs(far);

    const res = resolvePdfjsDistBase({ chunkDir, exists });

    expect(res.baseDir).toBe(near);
    expect(res.source).toBe('source-tree');
    expect(res.tried).toEqual([near]); // 命中即停，不探测 far
  });

  it('dev 布局下 .vite/node_modules 若存在也优先于 ../../node_modules', () => {
    const root = makeRoot();
    const chunkDir = path.join(root, 'worktree', '.vite', 'build');
    fs.mkdirSync(chunkDir, { recursive: true });
    const near = path.join(root, 'worktree', '.vite', 'node_modules', 'pdfjs-dist');
    const far = path.join(root, 'worktree', 'node_modules', 'pdfjs-dist');
    installPdfjs(near);
    installPdfjs(far);

    const res = resolvePdfjsDistBase({ chunkDir, exists });

    expect(res.baseDir).toBe(near);
    expect(res.source).toBe('source-tree');
  });

  it('打包布局下候选 2/3 指向同一目录时只探测一次（去重，错误清单不重复）', () => {
    const root = makeRoot();
    const resourcesPath = path.join(root, 'app', 'resources');
    const chunkDir = path.join(resourcesPath, 'app', '.vite', 'build');
    fs.mkdirSync(chunkDir, { recursive: true });
    // 不装 pdfjs-dist：全落空，检查 tried 去重
    const res = resolvePdfjsDistBase({ chunkDir, resourcesPath, exists });
    expect(res.baseDir).toBeNull();
    expect(res.tried).toHaveLength(2);
    expect(new Set(res.tried).size).toBe(2);
  });
});

describe('全候选落空：fail-loud（不静默降级）', () => {
  it('resolve 返回 null/none，且 tried 列出全部候选', () => {
    const root = makeRoot();
    const chunkDir = path.join(root, 'worktree', '.vite', 'build');
    fs.mkdirSync(chunkDir, { recursive: true });

    const res = resolvePdfjsDistBase({ chunkDir, exists });

    expect(res.baseDir).toBeNull();
    expect(res.source).toBe('none');
    expect(res.tried).toEqual([
      path.join(root, 'worktree', '.vite', 'node_modules', 'pdfjs-dist'),
      path.join(root, 'worktree', 'node_modules', 'pdfjs-dist'),
    ]);
  });

  it('requirePdfjsDistBase 抛错，消息含说明与每条候选路径', () => {
    const root = makeRoot();
    const chunkDir = path.join(root, 'worktree', '.vite', 'build');
    fs.mkdirSync(chunkDir, { recursive: true });
    const tried = resolvePdfjsDistBase({ chunkDir, exists }).tried;

    expect(() => requirePdfjsDistBase({ chunkDir, exists })).toThrow(/未找到可用的 pdfjs-dist 包目录/);

    let message = '';
    try {
      requirePdfjsDistBase({ chunkDir, exists });
    } catch (e) {
      message = (e as Error).message;
    }
    // 每条候选都在消息里（诊断：告诉用户该把 pdfjs-dist 放哪）
    for (const p of tried) expect(message).toContain(p);
    // 并且不是“静默返回空串/null”式失败
    expect(message.length).toBeGreaterThan(0);
  });

  it('候选存在时 require 返回同一目录（与 resolve 单点一致）', () => {
    const root = makeRoot();
    const chunkDir = path.join(root, 'worktree', '.vite', 'build');
    fs.mkdirSync(chunkDir, { recursive: true });
    const expected = path.join(root, 'worktree', 'node_modules', 'pdfjs-dist');
    installPdfjs(expected);

    expect(requirePdfjsDistBase({ chunkDir, exists })).toBe(expected);
    expect(requirePdfjsDistBase({ chunkDir, exists })).toBe(
      resolvePdfjsDistBase({ chunkDir, exists }).baseDir,
    );
  });
});

describe('P2-4：判据加强到 worker 文件（只复制了壳不得静默命中）', () => {
  it('worker 路径常量唯一出处：legacy/build/pdf.worker.mjs', () => {
    expect(PDFJS_WORKER_REL_PATH).toBe('legacy/build/pdf.worker.mjs');
    const root = makeRoot();
    // 判定的是「包根 + worker 相对路径」，不是包根本身
    let probed = '';
    expect(hasPdfjsWorkerFile(root, (p) => { probed = p; return false; })).toBe(false);
    expect(probed).toBe(path.join(root, 'legacy', 'build', 'pdf.worker.mjs'));
    installPdfjsShell(root);
    expect(hasPdfjsWorkerFile(root, exists)).toBe(false);
    fs.mkdirSync(path.join(root, 'legacy', 'build'), { recursive: true });
    fs.writeFileSync(path.join(root, 'legacy', 'build', 'pdf.worker.mjs'), '');
    expect(hasPdfjsWorkerFile(root, exists)).toBe(true);
  });

  it('包根在、worker 缺 ⇒ 跳过该候选，落到下一个完整副本（首个「可用」者胜出）', () => {
    const root = makeRoot();
    const chunkDir = path.join(root, 'worktree', '.vite', 'build');
    fs.mkdirSync(chunkDir, { recursive: true });
    // 候选 1 是脏构建残留：只有壳
    const shellOnly = path.join(root, 'worktree', '.vite', 'node_modules', 'pdfjs-dist');
    installPdfjsShell(shellOnly);
    // 候选 2 完整
    const expected = path.join(root, 'worktree', 'node_modules', 'pdfjs-dist');
    installPdfjs(expected);

    const res = resolvePdfjsDistBase({ chunkDir, exists });

    expect(fs.existsSync(shellOnly)).toBe(true); // 确实「目录在」
    expect(res.baseDir).toBe(expected);
    expect(res.source).toBe('build-tree');
    expect(res.tried).toEqual([shellOnly, expected]);
  });

  it('全是壳 ⇒ fail-loud（消息点明 worker 判据，不静默返回残缺包根）', () => {
    const root = makeRoot();
    const chunkDir = path.join(root, 'worktree', '.vite', 'build');
    fs.mkdirSync(chunkDir, { recursive: true });
    const shellOnly = path.join(root, 'worktree', 'node_modules', 'pdfjs-dist');
    installPdfjsShell(shellOnly);

    const res = resolvePdfjsDistBase({ chunkDir, exists });
    expect(res.baseDir).toBeNull();

    let message = '';
    try {
      requirePdfjsDistBase({ chunkDir, exists });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain(PDFJS_WORKER_REL_PATH);
    expect(message).toContain(shellOnly);
  });
});

describe('数据目录 URL 形态：正斜杠 fs 路径 + 尾斜杠（P0-1，M-D 钉）', () => {
  const WIN_BASE = 'C:\\app\\resources\\app\\node_modules\\pdfjs-dist';

  it('Windows 形态输入 ⇒ 三个 url 全是正斜杠、以 / 结尾、且不含 file://', () => {
    const urls = pdfjsDataUrls(WIN_BASE);
    for (const [key, value] of Object.entries(urls)) {
      expect(value, key).not.toContain('\\');
      expect(value, key).not.toContain('file:');
      expect(value, key).toMatch(/\/$/);
    }
    expect(urls.cMapUrl).toBe('C:/app/resources/app/node_modules/pdfjs-dist/cmaps/');
    expect(urls.standardFontDataUrl).toBe(
      'C:/app/resources/app/node_modules/pdfjs-dist/standard_fonts/',
    );
    expect(urls.wasmUrl).toBe('C:/app/resources/app/node_modules/pdfjs-dist/wasm/');
  });

  it('POSIX 形态输入不重复归一（幂等），尾斜杠不重复追加', () => {
    const base = '/home/u/app/node_modules/pdfjs-dist';
    expect(pdfjsDataUrls(base).cMapUrl).toBe(base + '/cmaps/');
    expect(toPdfjsFactoryUrl(base + '/cmaps/')).toBe(base + '/cmaps/');
    expect(toPdfjsFactoryUrl(base + '\\cmaps\\')).toBe(base + '/cmaps/');
  });

  it('尾斜杠是 pdfjs getFactoryUrlProp 的硬要求（无尾斜杠会被判 Invalid factory url）', () => {
    // 形态守则：本函数产出恒以 '/' 结尾——这是 pdfjs 唯一接受的形态
    expect(toPdfjsFactoryUrl('D:\\x\\cmaps')).toMatch(/\/$/);
    expect(toPdfjsFactoryUrl('D:\\x\\cmaps')).not.toMatch(/\\$/);
  });
});

/* ==================== 接线源码钉（P1-1 + M-D/M-F：堵「结构性假绿」） ==================== */

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/**
 * 去注释后再断言（先例 test/callAudioSpliceDisplay.test.ts 的 `plain`）：
 * 本卡新增的注释里**刻意**写了 `pathToFileURL`、单层 `'../node_modules/pdfjs-dist'`
 * （「不能改回」的说明），不剥注释就会假红/假绿双输。
 */
const plain = (s: string): string =>
  s
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

describe('源码钉：pdfKit.ts 的 pdfjs 接线路由（P1-1，M-E 钉）', () => {
  const code = plain(readSrc('src/pdfKit.ts'));

  it('包根解析走 pdfjsPaths（模块导入 + requirePdfjsDistBase 调用）', () => {
    expect(code).toContain("from './pdfjsPaths'");
    expect(code).toContain('requirePdfjsDistBase(');
  });

  it('不得回退单层 ../node_modules/pdfjs-dist（dev/打包态必失败的原始缺陷）', () => {
    expect(code).not.toMatch(/['"]\.\.\/node_modules\/pdfjs-dist['"]/);
    // 也不得自拼任何固定层数路径（如 '../../node_modules/pdfjs-dist'）
    expect(code).not.toMatch(/['"](?:\.\.\/)+node_modules\/pdfjs-dist['"]/);
  });

  it('数据目录 url 单一出处 = pdfjsDataUrls（不得就地拼 cMapUrl/standardFontDataUrl）', () => {
    expect(code).toContain('pdfjsDataUrls(');
    expect(code).not.toMatch(/cMapUrl:\s*pathToFileURL/);
    expect(code).not.toMatch(/standardFontDataUrl:\s*pathToFileURL/);
    expect(code).not.toMatch(/cMapUrl:\s*['"]file:/);
  });

  it('workerSrc 保持 file:// URL（唯一例外，不得被「统一形态」改成正斜杠 fs 路径）', () => {
    expect(code).toMatch(/workerSrc\s*=\s*pathToFileURL\(/);
  });

  it('wasmUrl 已接线到 getDocument（M-F 钉：删掉即红）', () => {
    expect(code).toMatch(/wasmUrl:\s*fontPaths\.wasmUrl/);
  });
});

describe('源码钉：pdfjsPaths.ts 不引入 pathToFileURL（形态单一出处，M-D 另一侧）', () => {
  const code = plain(readSrc('src/pdfjsPaths.ts'));

  it('形态函数不含 pathToFileURL / file:// 拼装', () => {
    expect(code).not.toContain('pathToFileURL');
    expect(code).not.toMatch(/file:\/\//);
  });

  it('反斜杠归一仍是 replace(/\\\\/g, "/") 形态（改成正斜杠以外的写法必须显式评估）', () => {
    expect(code).toContain("replace(/\\\\/g, '/')");
  });
});
