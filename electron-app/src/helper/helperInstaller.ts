/**
 * B5（老机型兼容，2026-11-13）：辅助 APK 的初始化能力 —— 检测 / 安装 / 打开授权页。
 * src/helper/helperInstaller.ts。
 *
 * 背景：B1 已把只读辅助 APK 构建进 `resources/helper/android-phone-monitor-helper.apk`
 * （helper-apk/build.ps1，README §安装 记录的正是本卡要自动化的人工三步）；
 * B2 接好 PC 端读取链（helperClient.ts）。B5 交付三个 IPC 的实装：
 *  - helper:apkInfo       随包 APK 元数据（path/size/sha256）：检测与排障；
 *  - helper:install       `adb -s <serial> install -r <随包 APK>`：一键安装；
 *  - helper:openSettings  `am start` 打开辅助 APK 的「应用信息」页：MIUI 一次性授权入口。
 *
 * 红线（本卡的全部意义在这几道边界）：
 *  1. **可安装 APK 只来自 resolveHelperApkPath() 的固定两候选枚举**（打包态
 *     `<process.resourcesPath>/helper/…`、dev 态 `<app.getAppPath()>/resources/helper/…`），
 *     零用户输入拼接；installHelper/openHelperSettings 只收设备选择子 target
 *     （canonicalId | 裸 serial），**永不接受渲染层传入路径或 APK 字节**。
 *  2. 命令走**参数数组**（注入的 runAdb ⇒ adb.js spawn(args)，无 shell 字符串拼接，
 *     含空格路径天然安全）；install 超时 120s（12KB 级 APK 实为秒级，预算留给
 *     慢设备/旧 adb 的传输与优化阶段）。
 *  3. openSettings 只发 `am start -a android.settings.APPLICATION_DETAILS_SETTINGS
 *     -d package:<HELPER_PACKAGE>` 这一条（打开授权页 ≠ 代开权限：appops/写设置
 *     一律不碰，用户亲手点，与 B2 卡「不伪造可点性」同诚实口径）。
 *  4. 选路复用 registry：main.js 注入既有 isKnownCanonicalId/resolveActiveTransport
 *     （与 device:capabilities/监控同一通道解析出处），helperInstaller 不实现第二套。
 *
 * 分层与 helperClient.ts 同纪律：IO 全经注入 host（单测全假件，零真实 adb/零真实 fs，
 * 严禁真实设备/子进程进测试）；成败判定是纯谓词（parseInstallOutput /
 * parseOpenSettingsOutcome，表驱动直钉）。
 *
 * 依赖接线：main.js 模块顶层 initHelperInstaller(...)（同 settingsService/ruleService
 * 先例）；未接线时各函数 fail-safe（无 serial / adb 未接线 ⇒ 结构化错误，绝不 throw 到 IPC）。
 */
import fsp from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
// 包名与 adb 执行器形状 = B2 读取链同源（禁止手抄第二串；deviceCompatDisplay 的
// 双端文面钉守的是渲染层，本模块直接 import 常量即无漂移可能）。
import { HELPER_PACKAGE, type HelperRunAdb } from './helperClient';

/* ==================== 常量 ==================== */

/** 随包 APK 文件名（helper-apk/build.ps1 产物名 = 打包契约，唯一出处） */
export const HELPER_APK_FILE_NAME = 'android-phone-monitor-helper.apk';
/** 打包态资源子目录（forge.config.js extraResource './resources/helper' 的对端） */
export const HELPER_RESOURCE_SUBDIR = 'helper';

/** adb install 超时（秒）：见头注释红线 2 */
const INSTALL_TIMEOUT_SEC = 120;
/** am start 超时（秒）：shell 轻命令，与 helperClient TIMEOUT_PM/STATUS 同档 */
const SETTINGS_TIMEOUT_SEC = 10;

/** 随包 APK 缺失的结构化错误（三处共用同一串，文案不双写） */
const APK_MISSING_ERROR =
  `未找到随包辅助 APK（resources/${HELPER_RESOURCE_SUBDIR}/${HELPER_APK_FILE_NAME}）：` +
  '安装包不完整或 dev 态未构建（helper-apk/build.ps1）';
/** 无可用通道的结构化错误（与任务书文案逐字一致；渲染层只透传展示） */
const NO_CHANNEL_ERROR = '设备离线或暂无可用通道';

/* ==================== 返回形状（types.d.ts type-only 转发的单一事实源） ==================== */

export interface HelperApkInfo {
  ok: boolean;
  /** 命中的随包 APK 绝对路径（ok=true 必有；读取失败也带——排障要看它找对了哪） */
  path?: string;
  /** 字节数 */
  size?: number;
  /** 文件 SHA-256（hex 小写；与 helper-apk/README 构建期打印值可交叉核对） */
  sha256?: string;
  error?: string;
}

export interface HelperInstallResult {
  ok: boolean;
  /** 实际安装的随包 APK 路径（进了安装步才有） */
  apkPath?: string;
  /** 失败成因（超时/设备离线/APK 缺失/adb 原文摘要 ≤200 字符） */
  error?: string;
}

export interface HelperOpenSettingsResult {
  ok: boolean;
  error?: string;
}

/* ==================== 注入 host（main.js 接线；单测替换） ==================== */

export interface HelperInstallerHost {
  /** canonicalId → 是否已知物理设备（registryHost.isKnownCanonicalId 注入） */
  isKnownCanonicalId: (id: string) => boolean;
  /** canonicalId → 当前 active transport serial（registryHost.resolveActiveTransport；null=暂无通道） */
  resolveActiveTransport: (canonicalId: string) => string | null;
  /** adb 执行器（与 helperClient.HelperRunAdb 同形状；生产 = main.js 的 deviceCompatProbeRunAdb） */
  runAdb: HelperRunAdb;
  /** 打包态资源根（process.resourcesPath；null ⇒ 非打包态跳过该候选） */
  resourcesPath: () => string | null;
  /** dev 态应用根（app.getAppPath()；null ⇒ 跳过该候选） */
  appPath: () => string | null;
  /** 存在性探测（单测注入点；默认 fs.existsSync） */
  existsSync: (p: string) => boolean;
  /** 文件读取（单测注入点；默认 fs.promises.readFile，整读做哈希） */
  readFile: (p: string) => Promise<Buffer>;
}

/** 未接线时的安全默认：一切失败路径都落成结构化错误，不 throw、不猜路径 */
const host: HelperInstallerHost = {
  isKnownCanonicalId: () => false,
  resolveActiveTransport: () => null,
  runAdb: async () => ({
    ok: false,
    output: 'helperInstaller 未接线：main.js 需在模块顶层调用 initHelperInstaller（B5）',
  }),
  resourcesPath: () => (typeof process.resourcesPath === 'string' ? process.resourcesPath : null),
  appPath: () => null,
  existsSync: (p) => fsSync.existsSync(p),
  readFile: (p) => fsp.readFile(p),
};

/** 接线（同 initSettingsService 先例：只覆盖显式给出的键） */
export function initHelperInstaller(deps: Partial<HelperInstallerHost>): void {
  if (deps.isKnownCanonicalId) host.isKnownCanonicalId = deps.isKnownCanonicalId;
  if (deps.resolveActiveTransport) host.resolveActiveTransport = deps.resolveActiveTransport;
  if (deps.runAdb) host.runAdb = deps.runAdb;
  if (deps.resourcesPath) host.resourcesPath = deps.resourcesPath;
  if (deps.appPath) host.appPath = deps.appPath;
  if (deps.existsSync) host.existsSync = deps.existsSync;
  if (deps.readFile) host.readFile = deps.readFile;
}

/* ==================== 随包 APK 定位（零用户输入） ==================== */

/**
 * 候选绝对路径（按序：打包态 extraResource 落地 → dev 态仓内 resources/）。
 * 只有常量参与拼接；导出供测试钉两布局的形状。
 */
export function helperApkCandidates(): string[] {
  const out: string[] = [];
  const rp = host.resourcesPath();
  if (typeof rp === 'string' && rp.trim() !== '') {
    out.push(path.join(rp, HELPER_RESOURCE_SUBDIR, HELPER_APK_FILE_NAME));
  }
  const ap = host.appPath();
  if (typeof ap === 'string' && ap.trim() !== '') {
    out.push(path.join(ap, 'resources', HELPER_RESOURCE_SUBDIR, HELPER_APK_FILE_NAME));
  }
  return out;
}

/** 第一个存在的候选；都不在 ⇒ null（缺 APK 是结构化错误，不是异常） */
export function resolveHelperApkPath(): string | null {
  for (const p of helperApkCandidates()) {
    try {
      if (host.existsSync(p)) return p;
    } catch {
      // 存在性探测抛错（权限/坏挂载）⇒ 视作该候选不可用，继续下一个
    }
  }
  return null;
}

/** 随包 APK 元数据：helper:apkInfo 后端（只读；哈希用整读——12KB 量级，无流式必要） */
export async function helperApkInfo(): Promise<HelperApkInfo> {
  const apkPath = resolveHelperApkPath();
  if (!apkPath) return { ok: false, error: APK_MISSING_ERROR };
  try {
    const buf = await host.readFile(apkPath);
    return {
      ok: true,
      path: apkPath,
      size: buf.length,
      sha256: createHash('sha256').update(buf).digest('hex'),
    };
  } catch (e) {
    return { ok: false, path: apkPath, error: `随包 APK 读取失败：${errMessage(e)}` };
  }
}

/* ==================== 选路（registry 复用，零第二套） ==================== */

/**
 * target（canonicalId | 裸 serial）→ adb 用 serial。
 *  - canonical ⇒ 执行瞬间解析 active transport（null=暂无通道，不猜旧 serial）；
 *  - 非 canonical（legacy 表格/调试输入的裸 serial）⇒ trim 后原样；
 *  - 空/非字符串 ⇒ null。
 */
export function resolveTargetSerial(target: unknown): string | null {
  const t = typeof target === 'string' ? target.trim() : '';
  if (!t) return null;
  if (host.isKnownCanonicalId(t)) return host.resolveActiveTransport(t);
  return t;
}

/* ==================== 纯谓词：adb 输出判定 ==================== */

/**
 * install 成败判据：输出含 `Success` ⇒ 成。
 * 故意**只看文本不信退出码**：旧 adb 对 `Failure [INSTALL_FAILED_*]` 也回 exit 0
 * （helper-apk/README 手装流程同观察）；反之 exit 非 0 且文本 Success 的形态不存在，
 * 文本是权威信号（任务书口径）。
 */
export function parseInstallOutput(output: string): boolean {
  return /Success/.test(typeof output === 'string' ? output : '');
}

/**
 * openSettings 成败判据。`am start` 成功打「Starting: Intent {…}」，被拦截/Activity
 * 不存在打「Error: …」；**Error 优先于 exit code**（am 经 shell 包装后 exit 码不可靠）。
 * 返回 null=成功，字符串=失败成因（已含原文摘要）。
 */
export function parseOpenSettingsOutcome(r: { ok: boolean; output: string }): string | null {
  const output = typeof r.output === 'string' ? r.output : '';
  if (/Error\s*:/i.test(output)) return `打开授权页失败：${summarizeOutput(output)}`;
  if (!r.ok) {
    return output.trim()
      ? `打开授权页失败：${summarizeOutput(output)}`
      : '设备无响应或命令超时，未能打开授权页';
  }
  return null;
}

/* ==================== IO：安装 / 打开授权页 ==================== */

/**
 * helper:install 后端。前置两道闸（都不烧 adb）：
 *  1. serial 解析不到 ⇒ NO_CHANNEL_ERROR；
 *  2. 随包 APK 不在 ⇒ APK_MISSING_ERROR；
 * 然后 `adb -s <serial> install -r <apkPath>`（参数数组经注入 runAdb 到 spawn，
 * 路径含空格天然安全）。错误文本取 adb 原文首有效行（≤200 字符）供排障。
 * 永不 reject（IPC 契约：失败走 { ok:false, error }）。
 */
export async function installHelper(target: unknown): Promise<HelperInstallResult> {
  const serial = resolveTargetSerial(target);
  if (!serial) return { ok: false, error: NO_CHANNEL_ERROR };
  const apkPath = resolveHelperApkPath();
  if (!apkPath) return { ok: false, error: APK_MISSING_ERROR };
  let r: { ok: boolean; output: string };
  try {
    r = await host.runAdb(serial, ['install', '-r', apkPath], INSTALL_TIMEOUT_SEC);
  } catch (e) {
    return { ok: false, apkPath, error: `adb install 执行失败：${errMessage(e)}` };
  }
  const output = typeof r?.output === 'string' ? r.output : '';
  if (parseInstallOutput(output)) return { ok: true, apkPath };
  if (/command timeout/i.test(output)) {
    return { ok: false, apkPath, error: `安装超时（${INSTALL_TIMEOUT_SEC}s）：设备无响应，检查连接后重试` };
  }
  const summary = summarizeOutput(output);
  return { ok: false, apkPath, error: summary ? `安装失败：${summary}` : '安装失败（adb 无输出）' };
}

/**
 * helper:openSettings 后端：打开手机端辅助 APK 的「应用信息」页（授权入口）。
 * 只发这一条 am start；打开 ≠ 代授权（红线 3）。serial 解析失败 ⇒ NO_CHANNEL_ERROR。
 */
export async function openHelperSettings(target: unknown): Promise<HelperOpenSettingsResult> {
  const serial = resolveTargetSerial(target);
  if (!serial) return { ok: false, error: NO_CHANNEL_ERROR };
  let r: { ok: boolean; output: string };
  try {
    r = await host.runAdb(serial, [
      'shell', 'am', 'start',
      '-a', 'android.settings.APPLICATION_DETAILS_SETTINGS',
      '-d', `package:${HELPER_PACKAGE}`,
    ], SETTINGS_TIMEOUT_SEC);
  } catch (e) {
    return { ok: false, error: `adb 执行失败：${errMessage(e)}` };
  }
  const fail = parseOpenSettingsOutcome({
    ok: r?.ok === true,
    output: typeof r?.output === 'string' ? r.output : '',
  });
  return fail ? { ok: false, error: fail } : { ok: true };
}

/* ==================== 小工具（本模块私有；helperClient 的同名件是模块私有不可 import） ==================== */

/** adb 原文摘要：首个非空行（剥 \r），≤200 字符——错误串要进 IPC 回显，不可整包 stdout */
function summarizeOutput(text: string): string {
  const line = (text || '')
    .split('\n')
    .map((l) => l.replace(/\r$/, '').trim())
    .find(Boolean);
  return (line ?? '').slice(0, 200);
}

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e ?? '');
}
