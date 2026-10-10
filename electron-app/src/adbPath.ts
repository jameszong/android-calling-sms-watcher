/**
 * ADB 路径解析唯一出处（2026-10-10 自带 ADB 兜底卡）。
 *
 * 背景：绿色包在没有 platform-tools 的 PC 上直接报「未找到 adb 命令」。
 * 现在随包携带 `resources/platform-tools/`（adb.exe + AdbWinApi.dll +
 * AdbWinUsbApi.dll）作后备：
 *  - 系统 adb 可用 → 返回 `'adb'`（走 PATH，与机器上其它工具的 adb server 同一条，零冲突）；
 *  - 系统不可用且自带件存在 → 返回自带 adb.exe 的**绝对路径**；
 *  - 两者都不行 → 返回 `'adb'`，让后续失败走原有 `no-adb` 诊断文案。
 *
 * 使用纪律（一件事一个出处）：
 *  - 检测每进程只跑一次：`adb.js` 模块加载即调 `initAdbPath()` 预热（异步、不阻塞启动）；
 *  - spawn 调用点一律 `getAdbPathSync()`；拼 cmd.exe 命令串的场景（content query 等
 *  历史 .js 路径）一律 `adbCommandHead()`（自带路径含空格时自动加引号）；
 *  - 禁止再在任何调用点写死 `'adb'` 字面量或自拼 adb 路径。
 *
 * 候选根**刻意不含 cwd 与 `__dirname`**：vitest 的 cwd 恰好是项目根、本机
 * `resources/platform-tools/adb.exe` 真实存在，若作为候选会让单测里的命令串
 * 随环境漂移（deviceMonitor/syncManager 测试钉的是 `'adb -s …'` 系统形态）；
 * `__dirname` 在 Vite 打包后指向构建输出目录而非 src/，且 vitest ESM 环境未定义。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { app } from 'electron';

/** 系统 adb 探测预算（毫秒）：spawn 挂起即按不可用处理 */
const SYSTEM_PROBE_TIMEOUT_MS = 3000;

/** 可注入依赖（单测零真实子进程；缺省为真实实现） */
export interface AdbPathDeps {
  /** 探测系统 adb 是否可用 */
  probeSystemAdb?: () => Promise<boolean>;
  /** 自带 adb.exe 候选绝对路径（按优先级排列） */
  bundledCandidates?: () => string[];
  /** 存在性判定 */
  exists?: (p: string) => boolean;
}

/**
 * 系统 adb 是否可用：`adb version` 退出码 0 才算。
 * 任何 error / 非零退出 / 超时 / spawn 同步抛（含测试 mock 返回 undefined）
 * 一律 resolve(false)，**本函数永不 reject、永不悬挂定时器**。
 */
export function checkSystemAdb(): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(ok);
    };
    try {
      const child = spawn('adb', ['version'], { windowsHide: true });
      timer = setTimeout(() => {
        finish(false);
        try {
          child.kill();
        } catch {
          /* 已退出 */
        }
      }, SYSTEM_PROBE_TIMEOUT_MS);
      child.on('error', () => finish(false));
      child.on('close', (code: number | null) => finish(code === 0));
    } catch {
      finish(false);
    }
  });
}

/** 自带 adb.exe 候选：打包态 `process.resourcesPath/platform-tools/adb.exe` 优先，
 *  开发态（npm start，app.getAppPath()=项目根）`<root>/resources/platform-tools/adb.exe` 兜后。
 *  非 Electron 环境（vitest）两者都取不到 → 空数组，任何测试都不会命中本机自带件。 */
function defaultBundledCandidates(): string[] {
  const out: string[] = [];
  const rp = (process as unknown as { resourcesPath?: string }).resourcesPath;
  if (typeof rp === 'string' && rp) out.push(path.join(rp, 'platform-tools', 'adb.exe'));
  try {
    const root = typeof app?.getAppPath === 'function' ? app.getAppPath() : '';
    if (root) {
      const p = path.join(root, 'resources', 'platform-tools', 'adb.exe');
      if (!out.includes(p)) out.push(p);
    }
  } catch {
    /* 非 Electron / app 不可用：跳过开发态候选 */
  }
  return out;
}

/** 解析规则本体（无缓存，依赖全注入）：系统 → 自带 → 回退 'adb' */
export async function resolveAdbPathWith(deps: AdbPathDeps = {}): Promise<string> {
  const probe = deps.probeSystemAdb ?? checkSystemAdb;
  const exists = deps.exists ?? existsSync;
  const candidates = deps.bundledCandidates ?? defaultBundledCandidates;
  if (await probe()) return 'adb';
  for (const c of candidates()) {
    if (exists(c)) return c;
  }
  return 'adb';
}

let cachedPath: string | null = null;
let inflight: Promise<string> | null = null;

/** 解析 ADB 路径：首次检测后缓存（并发合流，探测至多一次） */
export function resolveAdbPath(deps?: AdbPathDeps): Promise<string> {
  if (cachedPath !== null) return Promise.resolve(cachedPath);
  if (!inflight) {
    inflight = resolveAdbPathWith(deps).then(
      (p) => {
        cachedPath = p;
        inflight = null;
        return p;
      },
      (err: unknown) => {
        inflight = null;
        throw err;
      },
    );
  }
  return inflight;
}

/**
 * 同步读取（spawn 是同步调用点，无法 await）。
 * 预热未完成 / 非 Electron（单测）时回退 `'adb'` = 改动前行为。
 */
export function getAdbPathSync(): string {
  return cachedPath ?? 'adb';
}

/** 预热（应用启动时调用，避免首次 adb 调用时的检测延迟） */
export function initAdbPath(): Promise<string> {
  return resolveAdbPath();
}

/**
 * 拼进 cmd.exe 命令串的 adb 前缀（content query 等 exec 字符串路径的唯一出处）。
 * 系统形态 'adb' 原样；自带绝对路径含空格（如 Program Files）时加双引号。
 */
export function adbCommandHead(): string {
  const p = getAdbPathSync();
  return p.includes(' ') ? `"${p}"` : p;
}

/** 仅供测试：重置进程内缓存与在途探测 */
export function resetAdbPathCacheForTest(): void {
  cachedPath = null;
  inflight = null;
}
