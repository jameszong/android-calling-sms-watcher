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
 */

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
