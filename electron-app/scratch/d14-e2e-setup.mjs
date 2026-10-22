#!/usr/bin/env node
/**
 * D14 端到端夹具入口（可为空跑多次，幂等）。
 *
 * 真正的逻辑在 `d14-e2e-setup.ts`（TS 是本仓新增模块的强制形态）。本文件只负责：
 *   1) 用项目自带的 esbuild 把 .ts 打成一个临时 .mjs（原生模块走 external，
 *      不与 NAPI 二进制打架）；
 *   2) 在 Node 里执行它；
 *   3) 删除临时产物。
 *
 * 用法：`node scratch/d14-e2e-setup.mjs`
 * 前置：`node scratch/_gen-d14-pdf.mjs`（先生成 scratch/test-d14-acceptance.pdf）
 * 注意：会写用户生产库（userData/android_monitor.db）；脚本开头自带备份提示，
 *      重跑复用同一文书行（按 content_hash 命中），不会重复插入。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const entry = path.join(root, 'scratch', 'd14-e2e-setup.ts');
// 临时产物必须落在项目内（不能进 %TEMP%）：bundle 里 external 的
// @napi-rs/canvas / pdfjs-dist 仍需按 node_modules 解析，离开项目根就找不到。
const tmp = path.join(root, 'scratch', `.d14-e2e-${process.pid}.mjs`);

const externals = [
  'better-sqlite3-multiple-ciphers',
  'electron',
  'pdfjs-dist',
  '@napi-rs/canvas',
].flatMap((m) => ['--external:' + m]);

const build = spawnSync(
  process.execPath,
  [
    path.join(root, 'node_modules', 'esbuild', 'bin', 'esbuild'),
    entry,
    '--bundle',
    '--platform=node',
    '--format=esm',
    '--target=node20',
    '--outfile=' + tmp,
    ...externals,
  ],
  { cwd: root, stdio: 'inherit' },
);
if (build.status !== 0) process.exit(build.status ?? 1);

const run = spawnSync(process.execPath, [tmp], { cwd: root, stdio: 'inherit' });
try {
  fs.unlinkSync(tmp);
} catch {
  /* 临时文件清理失败不影响结果 */
}
process.exit(run.status ?? 1);
