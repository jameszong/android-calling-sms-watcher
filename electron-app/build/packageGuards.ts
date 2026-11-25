/**
 * 打包期守卫（T3）——forge.config.js 的 prePackage hook 与 vitest 共同引用的**纯函数**模块。
 *
 * 设计约束（项目纪律）：
 * - 本文件零 IO：文件清单、进程清单全部由调用方注入，可单测、不依赖真实进程/文件系统；
 * - forge.config.js 是 CJS，Node ≥ 23.6 原生支持 `require('./build/packageGuards.ts')`
 *   （类型擦除，本文件只用可擦除语法：无 enum / 无 namespace / 无参数属性）；
 * - 报错文案面向用户，中文，且必须带 PID/路径与下一步动作。
 *
 * 背景：docs/交接-断连补同步与ADB自愈-2026-09-16.md §1 问题②——
 * `npm run package` EBUSY 的真锁源是在 out/ 内运行的打包版 app 与 scrcpy.exe
 * （asar:false 散文件，打包要覆写它们）；旧 package.ps1 用 `*Android*` 通配杀进程
 * 会误杀 Android Studio。守卫按 **ExecutablePath 前缀** 精确识别，绝不通配。
 * 另按坑5（docs/交接文档-通话录音.md §5.1）拦截 resources/scrcpy/ 混入 adb.exe 全家桶。
 *
 * 守卫c（2026-10-26）：nativeModules 复制清单完备性——external 模块若靠平台 optionalDependency
 * 提供原生二进制，该平台子包必须在清单里。本文件只做**元数据集合运算**，绝不 require 任何产物：
 * 在 out/ 目录内 require 会向上回溯命中源码 worktree 的 node_modules，是假绿（2026-10-26 实证）。
 */

import path from 'node:path';

/** 禁止出现在 resources/scrcpy/ 下的文件（坑5：打包 adb.exe 会让 scrcpy 用自带新版重启 adb server，打断用户设备连接） */
export const FORBIDDEN_SCRCPY_FILE_NAMES: readonly string[] = ['adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll'];

/** 命中坑5时指向的文档位置 */
export const PITFALL5_DOC_REF = '坑5，见 docs/交接文档-通话录音.md §5.1';

function baseName(p: string): string {
  const parts = p.split(/[\\/]/);
  return parts[parts.length - 1] ?? p;
}

/**
 * 在扫描到的相对路径清单里找禁止文件（按文件名、大小写不敏感，支持嵌套子目录）。
 * 返回命中项（保持传入顺序），不抛错——抛错与否由 assert* 决定，便于单测两种口径。
 */
export function findForbiddenScrcpyFiles(relFiles: string[]): string[] {
  const banned = new Set(FORBIDDEN_SCRCPY_FILE_NAMES.map((n) => n.toLowerCase()));
  return relFiles.filter((rel) => banned.has(baseName(rel).toLowerCase()));
}

/** 命中即 throw（中文错误：列命中文件 + 指向坑5文档 + 提示删除后重打包） */
export function assertNoForbiddenScrcpyFiles(relFiles: string[]): void {
  const hits = findForbiddenScrcpyFiles(relFiles);
  if (hits.length === 0) return;
  throw new Error(buildAdbGuardErrorMessage(hits));
}

export function buildAdbGuardErrorMessage(hits: string[]): string {
  return [
    '[prePackage] 打包被拒绝：resources/scrcpy/ 下检测到禁止随包分发的文件（共 ' + hits.length + ' 个）：',
    ...hits.map((h) => '  - ' + h),
    '随包 adb.exe/AdbWinApi.dll/AdbWinUsbApi.dll 会让 scrcpy 使用自带新版重启 adb server，打断用户正在进行的设备连接与通话录音（' + PITFALL5_DOC_REF + '）。',
    '请删除以上文件后重新打包（npm run package）。',
  ].join('\n');
}

/** Get-CimInstance Win32_Process 输出的最小投影 */
export interface Win32ProcessInfo {
  ProcessId: number;
  Name?: string;
  ExecutablePath?: string | null;
}

export interface LockedProcess {
  pid: number;
  name: string;
  executablePath: string;
}

/** win32 路径归一：统一分隔符为反斜杠、压缩连续分隔符、小写（Windows 路径大小写不敏感） */
function normalizeWinPath(p: string): string {
  return p.replace(/[\\/]+/g, '\\').toLowerCase();
}

function normalizePrefix(p: string): string {
  let n = normalizeWinPath(p.trim());
  if (!n.endsWith('\\')) n += '\\';
  return n;
}

/**
 * 精确前缀匹配（目录边界安全）：`D:\app\out` 前缀命中 `D:\app\out\x\y.exe`，
 * 但**不得**命中 `D:\app\output\y.exe`；忽略大小写与正/反斜杠差异；
 * ExecutablePath 缺失（系统进程/无权限查询返回 null）一律跳过。
 */
export function findProcessesUnderPrefixes(
  processes: Win32ProcessInfo[],
  prefixes: string[],
): LockedProcess[] {
  const normPrefixes = prefixes.map(normalizePrefix);
  const hits: LockedProcess[] = [];
  for (const proc of processes) {
    const exe = proc && proc.ExecutablePath;
    if (!exe) continue;
    const n = normalizeWinPath(exe);
    if (normPrefixes.some((p) => n.startsWith(p))) {
      hits.push({ pid: proc.ProcessId, name: proc.Name ?? '', executablePath: exe });
    }
  }
  return hits;
}

export type OccupancyVerdict =
  | { action: 'skip-platform'; hits: [] }            // 非 win32：无 Win32_Process 可查，跳过
  | { action: 'skip-query-failed'; hits: [] }         // 查询失败（无权限/超时等）：宁漏报勿卡死
  | { action: 'ok'; hits: [] }
  | { action: 'locked'; hits: LockedProcess[] };

/** 占用检查决策（纯函数）：调用方按 verdict 执行 throw 或 warn */
export function evaluateOccupancy(
  platform: string,
  processes: Win32ProcessInfo[] | null,
  prefixes: string[],
): OccupancyVerdict {
  if (platform !== 'win32') return { action: 'skip-platform', hits: [] };
  if (!Array.isArray(processes)) return { action: 'skip-query-failed', hits: [] };
  const hits = findProcessesUnderPrefixes(processes, prefixes);
  return hits.length > 0 ? { action: 'locked', hits } : { action: 'ok', hits: [] };
}

export function buildOccupancyErrorMessage(hits: LockedProcess[], prefixes: string[]): string {
  return [
    '[prePackage] 打包被拒绝：以下进程的映像位于打包产物目录内，会锁定 out/ 导致 EBUSY（共 ' + hits.length + ' 个）：',
    ...hits.map((h) => '  - PID ' + h.pid + '  ' + (h.name || '(无名)') + '  ' + h.executablePath),
    '检查前缀：' + prefixes.join('；'),
    '请先关闭 Android Phone Monitor/scrcpy（正在运行的打包版 app），或运行 npm run package:clean（只按 ExecutablePath 前缀精确结束 out\\ 下的进程，绝不通配）。',
  ].join('\n');
}

/* ==================== 守卫c：nativeModules 复制清单完备性 ==================== */

/**
 * 缺陷来历（2026-10-26 隔离态实证，P0）：
 * D13-1（eb3ebc1）把 mupdf(AGPL) 换成 pdfjs-dist + @napi-rs/canvas 时，只把 `@napi-rs/canvas`
 * 加进 postPackage 的 nativeModules 清单，**漏了平台子包**。`@napi-rs/canvas` 只是 JS 壳
 * （包内无 .node），真正的原生二进制 skia.win32-x64-msvc.node(27MB) + icudtl.dat(10MB)
 * 住在它的 optionalDependency `@napi-rs/canvas-win32-x64-msvc`；@electron/packager 的 prune
 * 不复制 optional 平台包 ⇒ 绿色版解压后启动即崩——src/pdfKit.ts 顶层 import canvas，
 * 主进程一 require 就抛 `Cannot find native binding`，不是「PDF 功能坏」而是**应用起不来**。
 *
 * 为什么守卫必须是**纯元数据运算**、绝不能 require 产物：
 * 产物 out/ 位于源码 worktree 内部，Node 的模块解析会向上回溯命中源码目录的 node_modules，
 * 于是「在 out/ 里 require('@napi-rs/canvas')」会**假绿**通过（2026-10-26 首次探针即如此）；
 * 用户机解压到任意位置没有这个后门。故本守卫只做「名字集合运算」，与产物运行环境无关。
 */

/** 单个 external 模块的元数据投影（由调用方读 node_modules/<mod>/package.json 后注入；本模块零 IO） */
export interface ExternalModuleMeta {
  /** 模块名，与 vite.main.config.mjs 的 external 项一致 */
  module: string;
  /** 该模块 package.json 的 optionalDependencies **键集合**（无则 []） */
  optionalDependencies: string[];
  /**
   * 该模块 package.json 的 dependencies **键集合**（正常运行时依赖；无则 []）。
   * P1-P1（2026-11-23）：serialport 的原生二进制在普通依赖 `@serialport/bindings-cpp` 里，
   * 不在 optionalDependencies，故复制清单必须沿 dependencies 递归展开，不能只看平台子包。
   */
  dependencies?: string[];
  /**
   * 模块自身包内是否含 `.node`（自带二进制 ⇒ 不依赖平台子包）。例：
   * better-sqlite3-multiple-ciphers 的 prebuilds/<platform>-<arch>.node 随包目录整份复制。
   * 为 true 时该模块整条豁免（不再看 optionalDependencies）。
   */
  hasOwnNativeBinary?: boolean;
}

/** 目标平台元数据（Electron Forge postPackage 回传的 platform/arch） */
export interface NativeTargetEnv {
  platform: string;
  arch: string;
}

/** 缺失项：某 external 模块在当前平台本应随包的平台子包一个都不在 nativeModules 里 */
export interface MissingNativeModule {
  module: string;
  /** 该模块对当前平台的候选平台子包（linux 有 gnu/musl 两个候选，命中任一即算通过） */
  candidates: string[];
}

/**
 * 从 optionalDependencies 键集合里挑出「对应 platform-arch 的平台子包」候选名。
 *
 * 判定规则（**不手抄平台清单**，单一出处＝各包自己的 package.json）：
 * 1. 依赖名末段须以 `<模块末段>-` 开头（`@napi-rs/canvas` → `@napi-rs/canvas-win32-x64-msvc`）；
 * 2. 前缀之后按 `-` 切词，必须**同时**出现与 platform、arch 两词整词相等的 token
 *    （整词相等 ⇒ `arm` 不会误中 `arm64`）。
 * 于是 win32+x64 只命中 msvc 包，linux+x64 命中 gnu/musl 两个（调用方按「命中任一」处理），
 * darwin 不会命中任何 win32 包。
 */
export function platformPackageCandidates(
  moduleName: string,
  optionalDependencies: string[],
  env: NativeTargetEnv,
): string[] {
  const moduleBase = moduleName.split('/').pop() ?? moduleName;
  const prefix = moduleBase + '-';
  const out: string[] = [];
  for (const dep of optionalDependencies) {
    const depBase = dep.split('/').pop() ?? dep;
    if (!depBase.startsWith(prefix)) continue;
    const tokens = depBase.slice(prefix.length).split('-');
    if (!tokens.includes(env.platform)) continue;
    if (!tokens.includes(env.arch)) continue;
    out.push(dep);
  }
  return out;
}

/**
 * 守卫c 主体（纯函数）：external 模块的「平台子包」必须出现在 nativeModules 复制清单里。
 * 返回缺失项（空数组＝通过）。linux gnu/musl 双候选时「命中任一」即通过（libc 无法静态判定）。
 *
 * ⚠ 2026-10-26（P2-1）：本函数已**从生产路径移除**，仅测试消费（规则资产）。
 * 生产清单由 `buildNativeModuleCopyList` 从**同一批** externalMeta 推导，而本函数检查的正是
 * 那批推导出来的名字 ⇒ 对生产清单数学上恒为 []（死闸＝假元件等价物）。它对**手工清单**
 * （D13-1 修复前的形态）仍能精确报缺，故保留为回归钉，不得再接线回 forge.config.js。
 */
export function findMissingNativeModules(
  externalMeta: ExternalModuleMeta[],
  nativeModules: string[],
  env: NativeTargetEnv,
): MissingNativeModule[] {
  const present = new Set(nativeModules);
  const missing: MissingNativeModule[] = [];
  for (const meta of externalMeta) {
    if (meta.hasOwnNativeBinary) continue;
    const candidates = platformPackageCandidates(meta.module, meta.optionalDependencies, env);
    if (candidates.length === 0) continue; // 纯 JS/WASM 模块（pdfjs-dist）→ 无平台包，不适用
    if (candidates.some((c) => present.has(c))) continue;
    missing.push({ module: meta.module, candidates });
  }
  return missing;
}

export function buildMissingNativeModuleErrorMessage(
  missing: MissingNativeModule[],
  env: NativeTargetEnv,
  nativeModules: string[],
): string {
  return [
    '[postPackage] 打包被拒绝：以下 external 模块的平台原生子包未进入 nativeModules 复制清单（共 ' +
      missing.length + ' 个模块），产物缺原生二进制、解压后启动即崩：',
    ...missing.flatMap((m) => m.candidates.map((c) => '  - ' + m.module + ' → 缺少 ' + c)),
    '目标平台：' + env.platform + '-' + env.arch + '；当前清单：' +
      (nativeModules.length ? nativeModules.join(', ') : '(空)'),
    '这些包只是 JS 壳，原生 .node 住在 optionalDependency 里（@electron/packager 的 prune 不复制 optional 平台包），' +
      '必须显式列入 forge.config.js 的 nativeModules。既有先例：D13-1（eb3ebc1）漏 @napi-rs/canvas-win32-x64-msvc，' +
      '2026-10-26 绿色版启动即崩（Cannot find native binding）。',
  ].join('\n');
}

/**
 * 计算 external 模块对当前平台**必须随包**的平台子包名（供复制与复制后自检独立取用）。
 * 自带原生二进制的模块（hasOwnNativeBinary）与纯 JS/WASM 模块（无平台候选）不产出任何名字。
 *
 * 为什么单独导出而不是从 buildNativeModuleCopyList 的结果里「减去本体清单」：
 * 那样一旦将来有人把平台包硬编码进本体清单，复制后自检就会把它当成本体跳过，
 * 二进制闸静默失效。本函数只看元数据，与清单内容无关。
 */
export function requiredPlatformPackages(
  externalMeta: ExternalModuleMeta[],
  env: NativeTargetEnv,
): string[] {
  const required: string[] = [];
  for (const meta of externalMeta) {
    if (meta.hasOwnNativeBinary) continue;
    for (const name of platformPackageCandidates(meta.module, meta.optionalDependencies, env)) {
      if (!required.includes(name)) required.push(name);
    }
  }
  return required;
}

/**
 * 不在 vite external 里、但必须随包的模块——**唯一允许手写的 native 复制项**。
 *
 * 为什么不能也推导：
 * - external 的语义是「Vite 不打包、运行时从 node_modules 加载」；`node-addon-api` 不在其中；
 * - 它是 better-sqlite3-multiple-ciphers 在自己 package.json 的 `dependencies` 里声明的包
 *   （binding.gyp 构建期引用其 include 头文件），**没有 optionalDependencies / 平台命名规则**
 *   可供推导，也不属于任何 external 模块的平台子包；
 * - 既有出件一直随包分发它（P0 修复只加平台子包、未改本体清单），本卡不改变产物内容。
 *
 * 若将来新增同类「不在 external 但必须随包」的模块，加在这里；**external 本身永不在此手抄**
 * ——手抄 = 第二出处，改一处忘一处就会产出缺壳的包而守卫全绿（P2-8 取证）。
 */
export const NATIVE_MODULES_OUTSIDE_EXTERNAL: readonly string[] = ['node-addon-api'];

/**
 * 构造 nativeModules 的**本体清单**：external 清单为唯一出处，仅追加
 * `NATIVE_MODULES_OUTSIDE_EXTERNAL` 这一手写例外（去重保序）。
 *
 * 反例（本函数要消灭的第二出处）：在 forge.config.js 里直接手写
 * `['better-sqlite3-multiple-ciphers', 'node-addon-api', '@napi-rs/canvas', 'pdfjs-dist']`。
 * 手写清单与 external 之间没有任何守卫钉关系：external 将来新增模块时，平台子包守卫只推
 * 平台包、不会把**壳**补进清单 ⇒ 仍可产出缺壳的包且守卫全绿。
 * 由 external 推导后，「external 每一项都在最终复制清单里」由构造保证（接线钉见测试）。
 */
export function buildNativeModuleBaseList(
  externalModules: string[],
  modulesOutsideExternal: readonly string[],
): string[] {
  return [...new Set([...externalModules, ...modulesOutsideExternal])];
}

/**
 * 构造 postPackage 的**复制清单**：本体清单（由 buildNativeModuleBaseList 从 external 推导）
 * + 各 external 模块对当前平台的平台子包（从 optionalDependencies 推导，**不手抄 11 个平台名**）。
 *
 * 为什么按元数据推导而不是把 `@napi-rs/canvas-win32-x64-msvc` 硬编码进去：
 * 平台名的唯一出处是 `@napi-rs/canvas` 自己的 package.json（optionalDependencies 的 11 个键）。
 * 在 forge.config.js 里再抄一份平台名清单 = 第二出处，本仓已有「同一条规则写两遍必然不一致」的
 * 两次实证。硬编码还漏掉 makers 声明支持的 darwin（darwin-x64 / darwin-arm64）。
 */
export function buildNativeModuleCopyList(
  externalMeta: ExternalModuleMeta[],
  baseModules: string[],
  env: NativeTargetEnv,
): string[] {
  const out = [...baseModules];
  for (const name of requiredPlatformPackages(externalMeta, env)) {
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/* ==================== P1-P1：运行时依赖闭包（serialport / decibri） ====================
 * 缺陷来历（P0 评审 P1-4）：external 只声明 `serialport` / `decibri` 时，Vite 不打包它们、
 * 运行时从 node_modules 加载；但 serialport 的 JS 实现需要 `@serialport/bindings-cpp`、
 * `@serialport/stream`、`@serialport/parser-readline`、`debug`… 这些**正常依赖**，而真正的
 * 原生二进制在 bindings-cpp 的 `prebuilds/win32-x64/*.node`（普通依赖，不是 optional 平台包）。
 * 旧复制清单只列 external 本体 + optional 平台包 ⇒ 绿色版缺壳/缺 prebuild，解压即 MODULE_NOT_FOUND。
 *
 * 口径：闭包从各包 package.json 的 `dependencies` 递归展开（不读 devDependencies），
 * **绝不在 forge.config.js 手抄模块名清单**。本模块保持零 IO：元数据读取由调用方注入 lookup，
 * 单测用伪图、打包用真实 node_modules 元数据。
 */

/** 闭包缺失项：某依赖（或 external 根本身）在 node_modules 里读不到 package.json */
export interface DependencyClosureMissing {
  module: string;
  /** 谁需要它：父模块名；external 根缺失时为 '(vite external)' */
  requiredBy: string;
}

export interface DependencyClosureResult {
  /** 根在前、依赖按 BFS 顺序展开，去重保序 */
  modules: string[];
  /** 与 modules 同序的元数据投影（供平台包推导与复制清单构造复用，避免二次读盘） */
  metas: ExternalModuleMeta[];
  /** 空数组＝闭包完整；非空由调用方 fail-closed 中断打包 */
  missing: DependencyClosureMissing[];
}

/**
 * 从 external 根出发展开**正常运行时依赖闭包**（纯函数；lookup 负责读 package.json）。
 *
 * - 只走 `dependencies`：devDependencies 不随运行时加载，体积也不该进绿色版；
 * - optionalDependencies 不在这里递归——平台包由 requiredPlatformPackages 按 platform-arch 推导；
 * - 依赖环用 seen 集合去重，root 与依赖同名只保留首次出现；
 * - lookup 返回 null ⇒ 记入 missing（不抛、不静默跳过），由调用方中断打包。
 */
export function buildDependencyClosure(
  roots: readonly string[],
  lookup: (module: string) => ExternalModuleMeta | null,
): DependencyClosureResult {
  const modules: string[] = [];
  const metas: ExternalModuleMeta[] = [];
  const missing: DependencyClosureMissing[] = [];
  const seen = new Set<string>();
  const queue: Array<{ module: string; requiredBy: string }> = roots.map((module) => ({
    module,
    requiredBy: '(vite external)',
  }));
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    if (seen.has(item.module)) continue;
    seen.add(item.module);
    const meta = lookup(item.module);
    if (!meta) {
      missing.push({ module: item.module, requiredBy: item.requiredBy });
      continue;
    }
    modules.push(item.module);
    metas.push(meta);
    for (const dep of meta.dependencies ?? []) {
      if (!seen.has(dep)) queue.push({ module: dep, requiredBy: item.module });
    }
  }
  return { modules, metas, missing };
}

export function buildMissingDependencyMessage(missing: DependencyClosureMissing[]): string {
  return [
    '[postPackage] 打包被拒绝：运行时依赖闭包不完整（共 ' + missing.length + ' 项）：',
    ...missing.map((m) => '  - ' + m.module + '（被 ' + m.requiredBy + ' 需要）'),
    '依赖清单由各包 package.json 的 dependencies 推导；读不到元数据说明 node_modules 未装齐或被 prune。',
    '请先在主仓 worktree 跑 npm ci 并同步 node_modules 后重新打包。守卫宁停不猜：' +
      '缺依赖时继续出包，绿色版解压后会在 import 阶段直接 MODULE_NOT_FOUND。',
  ].join('\n');
}

/* ==================== P1-P1：复制后必需 .node 自检 ====================
 * 复制清单完备 ≠ 二进制真的进了产物。本节的纯函数从**源包文件清单**推导每个模块对当前
 * platform-arch 必须存在的 .node 路径，再由 forge 对**产物文件清单**逐项核对。
 *
 * 覆盖三种真实布局：
 * 1. prebuildify 目录：@serialport/bindings-cpp → prebuilds/win32-x64/@serialport+bindings-cpp.node
 *    （darwin 通用包目录名是 prebuilds/darwin-x64+arm64/，arch 用 '+' 连接）；
 * 2. prebuildify 扁平：better-sqlite3-multiple-ciphers → prebuilds/win32-x64.node；
 * 3. 平台包根目录：@decibri/decibri-win32-x64-msvc → decibri.win32-x64-msvc.node。
 * 纯 JS 包不产生要求；`prebuilds/` 存在却无当前平台产物 ⇒ files=[]，自检必然判红（fail-closed）。
 */

/** 模块目录的文件清单（相对路径，'/' 分隔；调用方递归列出注入，本模块零 IO） */
export interface ModuleFileList {
  module: string;
  files: string[];
}

/** 某模块对当前平台必须随包的 .node 文件要求 */
export interface RequiredNativeBinary {
  module: string;
  /** 目标平台 prebuild 目录（消息用；平台包根 .node 时为空串） */
  prebuildDir: string;
  /** 必须存在于产物的 .node 相对路径（全部）；空数组 = 源包有 prebuilds/ 但无本平台产物 */
  files: string[];
}

export interface MissingNativeBinary {
  module: string;
  missingFiles: string[];
  reason: 'missing-files' | 'no-target-prebuild';
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

/** prebuilds/ 下的目录名（如 win32-x64 / darwin-x64+arm64 / linux-x64-gnu）是否服务目标平台 */
function prebuildDirMatchesTarget(dirName: string, env: NativeTargetEnv): boolean {
  const dash = dirName.indexOf('-');
  if (dash <= 0) return false;
  if (dirName.slice(0, dash) !== env.platform) return false;
  // arch 可能是 '+' 组合（darwin-x64+arm64），也可能带 ABI 后缀（win32-x64-msvc）
  return dirName.slice(dash + 1).split(/[+-]/).includes(env.arch);
}

/**
 * 从源包文件清单推导必需 .node（纯函数）。
 * 不 require 任何产物：只对文件名字符串做集合运算（out/ 内 require 会向上回溯源码
 * node_modules 而假绿，2026-10-26 实证）。
 */
export function deriveRequiredNativeBinaries(
  sources: ModuleFileList[],
  env: NativeTargetEnv,
): RequiredNativeBinary[] {
  const out: RequiredNativeBinary[] = [];
  for (const src of sources) {
    // 只算本包自己的文件；嵌套 node_modules 内的 .node 属于依赖包，由依赖自身的要求覆盖
    const own = src.files.map(toPosix).filter((f) => !f.startsWith('node_modules/'));
    if (own.length === 0) continue;

    const targetFlat = ('prebuilds/' + env.platform + '-' + env.arch + '.node').toLowerCase();
    const flat = own.find((f) => f.toLowerCase() === targetFlat);
    if (flat) {
      out.push({ module: src.module, prebuildDir: 'prebuilds/' + env.platform + '-' + env.arch, files: [flat] });
      continue;
    }

    const prebuildFiles = own.filter((f) => f.startsWith('prebuilds/'));
    const dirNames: string[] = [];
    for (const f of prebuildFiles) {
      const rest = f.slice('prebuilds/'.length);
      const slash = rest.indexOf('/');
      if (slash > 0) {
        const dir = rest.slice(0, slash);
        if (!dirNames.includes(dir)) dirNames.push(dir);
      }
    }
    const targetDirs = dirNames.filter((d) => prebuildDirMatchesTarget(d, env));
    if (targetDirs.length > 0) {
      const files = prebuildFiles.filter((f) => {
        const rest = f.slice('prebuilds/'.length);
        const slash = rest.indexOf('/');
        if (slash <= 0) return false;
        return targetDirs.includes(rest.slice(0, slash)) && f.toLowerCase().endsWith('.node');
      });
      out.push({
        module: src.module,
        prebuildDir: targetDirs.length === 1
          ? 'prebuilds/' + targetDirs[0]
          : 'prebuilds/' + env.platform + '-' + env.arch,
        files,
      });
      continue;
    }
    if (prebuildFiles.length > 0) {
      // 包内有 prebuilds/ 却没有本平台产物：必须让复制后自检判红，不能因「无候选」静默放过
      out.push({ module: src.module, prebuildDir: 'prebuilds/' + env.platform + '-' + env.arch, files: [] });
      continue;
    }

    const rootNodes = own.filter((f) => !f.includes('/') && f.toLowerCase().endsWith('.node'));
    if (rootNodes.length > 0) {
      out.push({ module: src.module, prebuildDir: '', files: rootNodes });
    }
  }
  return out;
}

/** 产物文件清单核对必需 .node（纯函数）；文件比较大小写不敏感并归一分隔符。 */
export function findMissingRequiredNativeBinaries(
  required: RequiredNativeBinary[],
  copies: ModuleFileList[],
): MissingNativeBinary[] {
  const byModule = new Map<string, Set<string>>();
  for (const copy of copies) {
    const set = byModule.get(copy.module) ?? new Set<string>();
    for (const f of copy.files) set.add(toPosix(f).toLowerCase());
    byModule.set(copy.module, set);
  }
  const missing: MissingNativeBinary[] = [];
  for (const req of required) {
    if (req.files.length === 0) {
      missing.push({
        module: req.module,
        missingFiles: [(req.prebuildDir || 'prebuilds') + '/*.node'],
        reason: 'no-target-prebuild',
      });
      continue;
    }
    const present = byModule.get(req.module);
    const missingFiles = req.files.filter((f) => !present?.has(toPosix(f).toLowerCase()));
    if (missingFiles.length > 0) {
      missing.push({ module: req.module, missingFiles, reason: 'missing-files' });
    }
  }
  return missing;
}

export function buildMissingNativeBinaryMessage(
  missing: MissingNativeBinary[],
  env: NativeTargetEnv,
  appDir: string,
): string {
  const lines = [
    '[postPackage] 打包被拒绝：以下模块复制到产物后缺少必需的 .node（共 ' + missing.length + ' 个）：',
  ];
  for (const m of missing) {
    for (const f of m.missingFiles) {
      lines.push('  - ' + m.module + ' → 缺少 ' + f + (m.reason === 'no-target-prebuild' ? '（源包无本平台 prebuild）' : ''));
    }
  }
  lines.push(
    '目标平台：' + env.platform + '-' + env.arch + '；产物目录：' + appDir,
    'serialport 的原生二进制在普通依赖 @serialport/bindings-cpp 的 prebuilds/ 里，decibri 在 optional 平台包根目录；' +
      '两者都必须随包，否则打包态 import 即崩。',
    '注意：不要靠在 out/ 内 require 这些包来验证——产物位于源码 worktree 内，' +
      'Node 会向上回溯命中源码 node_modules 而假绿，用户机没有这个后门。',
  );
  return lines.join('\n');
}

/**
 * 推导失效的 fail-closed 闸（纯函数）：某模块的 optionalDependencies **明显遵循平台包命名**
 * （依赖名以 `<模块末段>-` 开头），却一个都与当前 platform-arch 匹配 ⇒ 要么上游改了命名规则
 * （`-msvc` → 别的方言），要么该平台不被支持。此时模板化推导会静默返回空、`findMissingNativeModules`
 * 也不会报（无候选可断言），打包照过而产出缺二进制的绿色版 —— 这就是本守卫唯一的假绿窗口，
 * 由本函数关掉：命中即中断打包。
 *
 * 反向不误报（重要）：pdfjs-dist 的 optionalDependency 是 `@napi-rs/canvas` 本身（与平台命名无关），
 * 前缀不命中 ⇒ 不算异常；自带 `.node` 的模块（better-sqlite3-multiple-ciphers）整条豁免。
 */
export function findUnresolvableExternalModules(
  externalMeta: ExternalModuleMeta[],
  env: NativeTargetEnv,
): string[] {
  const unresolvable: string[] = [];
  for (const meta of externalMeta) {
    if (meta.hasOwnNativeBinary) continue;
    const moduleBase = meta.module.split('/').pop() ?? meta.module;
    const prefix = moduleBase + '-';
    const followsPlatformNaming = meta.optionalDependencies.some((dep) => {
      const depBase = dep.split('/').pop() ?? dep;
      return depBase.startsWith(prefix);
    });
    if (!followsPlatformNaming) continue;
    if (platformPackageCandidates(meta.module, meta.optionalDependencies, env).length === 0) {
      unresolvable.push(meta.module);
    }
  }
  return unresolvable;
}

export function buildUnresolvableMessage(modules: string[], env: NativeTargetEnv): string {
  return [
    '[postPackage] 打包被拒绝：以下模块的平台 optionalDependency 无法被守卫推导（共 ' + modules.length + ' 个）：',
    ...modules.map((m) => '  - ' + m),
    '目标平台：' + env.platform + '-' + env.arch + '。',
    '这些模块的 optionalDependencies 看起来仍是「<模块>-<platform>-<arch>」形态，但没有一项与当前平台匹配：' +
      '要么上游改了平台包命名（需更新 build/packageGuards.ts 的 platformPackageCandidates 规则并补测试），' +
      '要么该平台本就不被这些模块支持（此时不该打该平台包）。' +
      '守卫宁可中断，也不产出缺原生二进制、解压即崩的绿色版。',
  ].join('\n');
}

/** 已复制目录的文件清单（相对路径，由调用方递归列出；本函数零 IO） */
export interface CopiedModuleFiles {
  module: string;
  files: string[];
}

/**
 * 「复制后二进制自检」该检查哪些包（纯函数）。
 *
 * 为什么不能直接把 requiredPlatformPackages 的结果全拿去查：
 * linux 按 libc 有 gnu/musl 两个候选，而 npm 只会装其中**一个**（本机 libc 决定）。
 * 若把没装的那个也拿去查 `.node`，linux 打包必然假红。故只查**源 node_modules 里真实存在**
 * 的候选；一个都不存在 ⇒ 环境本身就坏了（dev 也跑不起来），返回 noneInstalled 由调用方中断。
 *
 * win32-x64 与 darwin 各只有一个候选，此处的过滤对其是恒等变换（不改变实测路径行为）。
 */
export function selectBinaryCheckTargets(
  candidates: string[],
  installedInSource: string[],
): { toCheck: string[]; noneInstalled: string[] } {
  const installed = new Set(installedInSource);
  const toCheck = candidates.filter((c) => installed.has(c));
  if (candidates.length > 0 && toCheck.length === 0) {
    return { toCheck: [], noneInstalled: candidates };
  }
  return { toCheck, noneInstalled: [] };
}

export function buildNoneInstalledMessage(
  modules: string[],
  env: NativeTargetEnv,
  appDir: string,
): string {
  return [
    '[postPackage] 打包被拒绝：以下平台子包在源 node_modules 里一个都没安装（共 ' + modules.length + ' 个）：',
    ...modules.map((m) => '  - ' + m),
    '目标平台：' + env.platform + '-' + env.arch + '；产物目录：' + appDir,
    '这通常意味着构建机缺包（npm ci 未完成/平台包未安装到本机 libc），' +
      '此时既无法复制也谈不上自检——先修环境再打包，不要在缺原生二进制的状态下出件。',
  ].join('\n');
}

/**
 * 复制后自检（纯函数）：必须随包的平台子包里至少要有 `.node`。
 * 「清单对了但目录没复制/没安装」的第二道闸（files 为空即不合格）。
 * 只套平台子包——`@napi-rs/canvas` 本体是 JS 壳、包内本来就没有 .node，不能拿它套这条规则。
 */
export function findNativeBinarylessCopies(copies: CopiedModuleFiles[]): string[] {
  return copies
    .filter((c) => !c.files.some((f) => f.toLowerCase().endsWith('.node')))
    .map((c) => c.module);
}

export function buildNativeBinarylessMessage(modules: string[], appDir: string): string {
  return [
    '[postPackage] 打包被拒绝：以下平台原生子包已复制但目录内没有 .node（共 ' + modules.length + ' 个）：',
    ...modules.map((m) => '  - ' + m),
    '产物目录：' + appDir,
    '请检查 node_modules/<包> 是否完整（npm ci 后重试）。注意：不要靠在 out/ 内 require 这些包来验证——' +
      '产物位于源码 worktree 内，Node 会向上回溯命中源码 node_modules 而假绿，用户机没有这个后门。',
  ].join('\n');
}

/* ==================== postPackage 产物目录兜底（P2-3） ==================== */

/** 产物目录兜底选择的平台提示（来自 postPackage hook 回传的 platform/arch；可能缺失） */
export interface OutputDirTargetHint {
  platform?: string;
  arch?: string;
}

/**
 * 从 out/ 下的目录名清单里选本次产物目录（纯函数；`packageResult.outputPaths` 缺失时的兜底）。
 *
 * 缺陷来历（P2-3 放大器）：旧兜底只筛 `e.name.includes('win32')`。postPackage 签名一旦退回
 * 单参 `(packageResult)`（实收 forgeConfig），`outputPaths` 恒 undefined ⇒ 必走兜底；darwin
 * 构建（makers 已声明支持）找不到目录 ⇒ appDir=null ⇒ 提前 return，渲染层/许可证/原生模块
 * 全不复制却 exit 0 —— 「产出坏包却报成功」。故兜底改为**平台无关**：
 * 1. 有目标 platform+arch 时按 `-<platform>-<arch>` 后缀精确匹配（多平台目录并存不选错）；
 * 2. 否则（或精确匹配落空）按产物目录形态 `-<word>-<word>` 兜底。
 * 只接受字符串提示：hook 实参若退化成配置对象，其 platform/arch 不是字符串，不得参与拼接。
 * 返回 null ＝ out/ 里没有像产物目录的项，由调用方决定报错/提前返回。
 */
export function selectOutputDirName(
  dirNames: string[],
  target?: OutputDirTargetHint,
): string | null {
  const platform = target && typeof target.platform === 'string' ? target.platform : '';
  const arch = target && typeof target.arch === 'string' ? target.arch : '';
  if (platform && arch) {
    const suffix = ('-' + platform + '-' + arch).toLowerCase();
    const exact = dirNames.find((n) => n.toLowerCase().endsWith(suffix));
    if (exact) return exact;
  }
  const shaped = dirNames.find((n) => /-[a-z0-9]+-[a-z0-9]+$/i.test(n));
  return shaped ?? null;
}

/* ==================== H2：helper 源码与 APK 本体随包守卫（2026-11-19） ====================
 * 任务书 docs/开发任务书-辅助APK主动探测与随包源码-2026-11-19.md §3：
 *   绿色版必须同时带 resources/helper/android-phone-monitor-helper.apk（本体，安装面）
 *   与 helper-apk/ 全量源码（Java/manifest/README/build.ps1/keystore，重建面）。
 * 防的假绿形态：extraResource 声明了 './helper-apk' 但目录里关键源码缺失（克隆不全/误删），
 * packager 整目录复制不会查内容 ⇒ 出件缺重建面；以及 helper-apk/build/ 中间产物（.gitignore
 * 已忽略、extraResource 会整目录带入）混进发布包 ⇒ fail-closed，build/ 存在即停打包。
 */

/** helper-apk/ 下必须存在的源码关键文件（相对 helper-apk/，'/' 分隔），守卫检查项的唯一出处 */
export const HELPER_SOURCE_REQUIRED_FILES: readonly string[] = [
  'src/com/zongxin/androidphonemonitor/helper/ExportProvider.java',
  'AndroidManifest.xml',
  'README.md',
  'build.ps1',
  'debug.keystore',
];

/**
 * fail-closed 检查 helper 随包资产（零 IO：清单与大小由调用方注入）。
 * - helperSourceFiles：helper-apk/ 下真实存在的文件相对路径清单（'/' 分隔，build/ 项一并传入）；
 * - apkBytes：resources/helper/android-phone-monitor-helper.apk 的大小（不存在传 null）。
 * 返回缺失项（空数组＝通过）。build/ 混入单独由 findHelperBuildArtifacts 判，互不顶替。
 */
export function findMissingHelperAssets(
  helperSourceFiles: string[],
  apkBytes: number | null,
): string[] {
  const missing: string[] = [];
  const present = new Set(helperSourceFiles.map((f) => f.replace(/\\/g, '/')));
  for (const rel of HELPER_SOURCE_REQUIRED_FILES) {
    if (!present.has(rel)) missing.push('helper-apk/' + rel);
  }
  if (apkBytes === null || apkBytes <= 0) {
    missing.push('resources/helper/android-phone-monitor-helper.apk');
  }
  return missing;
}

/** helper-apk/build/ 中间产物（.gitignore 已忽略；extraResource 整目录复制会带入发布包） */
export function findHelperBuildArtifacts(helperSourceFiles: string[]): string[] {
  return helperSourceFiles
    .map((f) => f.replace(/\\/g, '/'))
    .filter((f) => f === 'build' || f.startsWith('build/'));
}

export function buildHelperAssetsErrorMessage(missing: string[]): string {
  return [
    '[prePackage] 打包被拒绝：辅助 APK 随包资产缺失（共 ' + missing.length + ' 项）：',
    ...missing.map((m) => '  - ' + m),
    '绿色版要求 helper-apk/ 源码（重建面）与 resources/helper/android-phone-monitor-helper.apk（本体）' +
      '同时随包；构建/授权说明见 helper-apk/README.md（任务书 ' +
      'docs/开发任务书-辅助APK主动探测与随包源码-2026-11-19.md §3）。',
    '请补齐以上文件后重新打包（npm run make）。',
  ].join('\n');
}

export function buildHelperBuildArtifactsErrorMessage(hits: string[]): string {
  return [
    '[prePackage] 打包被拒绝：helper-apk/build/ 存在构建中间产物（共 ' + hits.length + ' 项），' +
      'extraResource 会整目录复制、中间产物将混入发布包：',
    ...hits.map((h) => '  - helper-apk/' + h),
    'build/ 属 .gitignore 中间产物（aapt2/javac/d8/zipalign 过程文件与未签名 APK），不属于随包源码面。',
    '请先删除 helper-apk/build/（或重跑 helper-apk/build.ps1 后清理）再重新打包（npm run make）。',
  ].join('\n');
}

/* ==================== 许可证全文探测（2026-10-26 合规修复） ====================
 * postPackage 生成 THIRD-PARTY-NOTICES 时，旧写法只 `existsSync(<mod>/LICENSE)`。
 * 随包分发的 5 个组件里 4 个用精确名 `LICENSE`，**pdf-lib 用的是 `LICENSE.md`** ⇒
 * 产物里缺 pdf-lib 许可证全文，README 那行显示「未在本机 node_modules 中找到 LICENSE 文件」。
 * pdf-lib 是 MIT（要求分发物保留版权与许可声明）⇒ 属「干净绿色版」的合规缺口。
 * 规则唯一出处＝本节的候选列表（forge.config.js 只调用、不自拼候选）。
 * 注：本模块此前零 import，本节起顶层 `import path from 'node:path'`（拼候选路径用；
 * Node ≥23.6 的 `require('./build/packageGuards.ts')` 带 import 已实测可用，且不引入 IO）。
 */

/** 许可证全文候选文件名，按序、**首个存在者胜出** */
export const LICENSE_FILE_CANDIDATES: readonly string[] = ['LICENSE', 'LICENSE.md', 'LICENSE.txt'];

export interface LicenseFileResolution {
  /** 命中的许可证文件绝对路径；全候选落空为 null */
  file: string | null;
  /** 依序试过的候选路径（诊断用） */
  tried: string[];
}

/**
 * 在模块目录里找许可证全文（零 IO：存在性判定由调用方注入 fs.existsSync）。
 * 与 src/pdfjsPaths.ts 的 resolvePdfjsDistBase 同一套「多候选 + 首个存在者」形态。
 */
export function resolveLicenseFile(
  moduleDir: string,
  exists: (p: string) => boolean,
): LicenseFileResolution {
  const tried: string[] = [];
  for (const name of LICENSE_FILE_CANDIDATES) {
    const p = path.join(moduleDir, name);
    tried.push(p);
    if (exists(p)) return { file: p, tried };
  }
  return { file: null, tried };
}
