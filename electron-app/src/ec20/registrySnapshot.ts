/**
 * EC20 Windows 音频注册表快照（P1-S3a）。
 *
 * endpointResolver（P0 纯函数）需要三张表才能把 AT 口解析成 UAC 端点 GUID：
 *  1. `Enum\USB\VID_2C7C&PID_0125&MI_05\<instance>` 的 ContainerID；
 *  2. `Enum\SWD\MMDEVAPI` 各子键的 ContainerID；
 *  3. decibri 枚举出的 WASAPI 端点（id 形如 `wasapi:{0.0.1.00000000}.{GUID}`）。
 *
 * 本模块只做「reg query /s 文本 → 结构化表 → RegistrySnapshot」与注入式 exec；
 * 默认实现调用系统 `reg.exe`（只读查询），单测一律注入假 exec、绝不碰真实注册表。
 *
 * 失败语义：任何查询失败抛 typed `Ec20AudioRegistryError`，上层据此 fail closed
 * （宁可拨不出去，也不能把声音接到错端点）。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AudioDevice } from './audioBridge.js';
import type { RegistrySnapshot } from './endpointResolver.js';

/** EC20 的 UAC 音频接口键（Quectel 复合设备固定 MI_05）。 */
export const WINDOWS_USB_MI05_KEY =
  'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Enum\\USB\\VID_2C7C&PID_0125&MI_05';
/** WASAPI 端点注册表根（子键 = `{0.0.1.00000000}.{GUID}`）。 */
export const WINDOWS_SWD_MMDEVAPI_KEY =
  'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Enum\\SWD\\MMDEVAPI';

export class Ec20AudioRegistryError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'Ec20AudioRegistryError';
  }
}

/** `reg query /s` 的一个键块。 */
export interface RegKeyBlock {
  key: string;
  values: Record<string, string>;
}

/** 注册表原始两表（后续与 decibri 端点合成 RegistrySnapshot）。 */
export interface WindowsAudioRegistryRaw {
  /** 设备实例路径（大写、已剥 `HKEY...\Enum\` 前缀）→ ContainerID */
  usbContainers: Record<string, string>;
  /** SWD 子键（大写、已剥 `HKEY...\Enum\` 前缀）→ ContainerID */
  swdContainers: Record<string, string>;
  /**
   * SWD 子键（同口径规范化）→ 端点显示名（`FriendlyName` 优先，`DeviceDesc` 兜底）。
   * 只读元数据，供设置面用友好名展示/评分；**不参与** ContainerID 解析。
   * 可选：旧快照/测试夹具没有这一列时按「无友好名」处理（绝不编造）。
   */
  swdFriendlyNames?: Record<string, string>;
}

/** 解析 `reg query <key> /s` 的块式输出（大小写/空白宽容）。 */
export function parseRegQueryBlocks(stdout: string): RegKeyBlock[] {
  const blocks: RegKeyBlock[] = [];
  let current: RegKeyBlock | null = null;
  for (const rawLine of String(stdout ?? '').split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, '');
    if (!line) continue;
    const keyMatch = /^\s*(HKEY_[A-Z_]+\\[^\r\n]*)$/i.exec(line);
    if (keyMatch) {
      current = { key: keyMatch[1].trim(), values: {} };
      blocks.push(current);
      continue;
    }
    if (!current) continue;
    const valueMatch = /^\s+([A-Za-z0-9_]+)\s+REG_[A-Z_]+\s+(.*)$/.exec(line);
    if (valueMatch) {
      current.values[valueMatch[1]] = valueMatch[2].trim();
    }
  }
  return blocks;
}

/**
 * `reg query` 回显的是 HIVE 全路径；endpointResolver 消费的 pnpId 是设备实例路径
 * （`USB\VID...&MI_05\<inst>`）。两处口径必须在**这里**归一，否则
 * `resolveEc20AudioEndpoint` 的 `startsWith('USB\VID...&MI_05\')` 永远匹配不上
 * （2026-11-24 生产事故：硬件健康却恒报 no-audio-interface）。
 * 只剥固定的 Enum 根，尾部接口键/实例原样保留（大小写统一由上面的 toUpperCase 负责）。
 */
const REG_ENUM_PREFIX_RE = /^(?:HKEY_LOCAL_MACHINE|HKLM)\\SYSTEM\\CURRENTCONTROLSET\\ENUM\\/;

function normalizeRegKey(key: string): string {
  return key.replaceAll('/', '\\').toUpperCase().replace(REG_ENUM_PREFIX_RE, '');
}

/**
 * 注册表显示名归一：
 *  - 直接字符串（`扬声器 (USB Audio)`）原样使用；
 *  - 间接资源串（`@wdma_usb.inf,%usb\class_01.devicedesc%;USB Audio Device`）
 *    只取分号后的可读回退段；取不到可读段就返回空串（不猜、不展示资源路径）。
 */
function normalizeRegistryDisplayName(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (!raw.startsWith('@')) return raw;
  const semicolon = raw.lastIndexOf(';');
  if (semicolon < 0) return '';
  const fallback = raw.slice(semicolon + 1).trim();
  return fallback && !fallback.startsWith('@') ? fallback : '';
}

/**
 * SWD\MMDEVAPI 的只读友好名表：`FriendlyName` 优先，`DeviceDesc` 兜底。
 * 只收非空显示名；无值的键（例如 `\Properties` 子键）不进入表。
 */
function collectSwdFriendlyNames(swdStdout: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const block of parseRegQueryBlocks(swdStdout)) {
    const name =
      normalizeRegistryDisplayName(block.values.FriendlyName) ||
      normalizeRegistryDisplayName(block.values.DeviceDesc);
    if (!name) continue;
    out[normalizeRegKey(block.key)] = name;
  }
  return out;
}

/**
 * USB/SWD 两份输出 → 原始两表 + 只读友好名表。只接受带 ContainerID 的键；
 * 键统一规范化（endpointResolver 内部也按大写/反斜杠比对）。
 */
export function buildWindowsAudioRegistryRaw(
  usbStdout: string,
  swdStdout: string,
): WindowsAudioRegistryRaw {
  const collect = (stdout: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const block of parseRegQueryBlocks(stdout)) {
      const container = block.values.ContainerID?.trim();
      if (!container) continue;
      out[normalizeRegKey(block.key)] = container;
    }
    return out;
  };
  return {
    usbContainers: collect(usbStdout),
    swdContainers: collect(swdStdout),
    swdFriendlyNames: collectSwdFriendlyNames(swdStdout),
  };
}

/** GUID 统一按「大写、带花括号」作为显示名表键（与 SWD 子键尾部同形）。 */
function regGuidKey(guid: string): string {
  const upper = String(guid ?? '').trim().toUpperCase();
  if (!upper) return '';
  return upper.startsWith('{') ? upper : `{${upper}}`;
}

/** SWD 子键尾部 `{...}` → 大写 GUID（`\Properties` 等无 GUID 子键返回 null）。 */
function guidFromSwdKey(key: string): string | null {
  const match = /\{[^{}]+\}\s*$/.exec(String(key ?? '').trim());
  return match ? match[0].toUpperCase() : null;
}

/**
 * 只读投影：GUID（大写带花括号）→ 注册表显示名。
 * 同 GUID 多条只取第一条（注册表键不应重复；重复时不猜）。
 */
export function swdFriendlyNamesByGuid(
  raw: WindowsAudioRegistryRaw | null | undefined,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(raw?.swdFriendlyNames ?? {})) {
    const guid = guidFromSwdKey(key);
    const name = normalizeRegistryDisplayName(value);
    if (!guid || !name || out.has(guid)) continue;
    out.set(guid, name);
  }
  return out;
}

/** 按 GUID 查注册表友好名；查不到返回 null（调用方回退 decibri 名）。 */
export function swdFriendlyNameForGuid(
  raw: WindowsAudioRegistryRaw | null | undefined,
  guid: string,
): string | null {
  const key = regGuidKey(guid);
  if (!key) return null;
  return swdFriendlyNamesByGuid(raw).get(key) ?? null;
}

/** 从 SWD 表里按 `{0.0.1.00000000}.{GUID}` 后缀找 ContainerID。 */
function containerForGuid(
  swdContainers: Record<string, string>,
  guid: string,
): string {
  const suffix = `.${guid.replace(/[{}]/g, '').toUpperCase()}`;
  for (const [key, container] of Object.entries(swdContainers)) {
    const upper = key.toUpperCase();
    if (upper.endsWith(suffix) || upper.endsWith(`.${guid.toUpperCase()}`)) {
      return (container ?? '').trim();
    }
  }
  return '';
}

/** EC20 UAC 音频接口键（VID_2C7C / PID_0125 / MI_05；与 endpointResolver 同一硬件口径）。 */
const EC20_UAC_PNP_RE = /^USB\\VID_2C7C&PID_0125&MI_05(?:\\|$)/i;

/**
 * 从注册表两表收集**全部** EC20 UAC 端点 GUID（拒绝名单，不参与选择）。
 *
 * 用途：音频设置/测试面必须在开流前拒绝「EC20 自身 UAC 端点」，
 * 否则会把宿主麦克风/扬声器接到模块回环上。按 MI_05 容器精确匹配
 * （不依赖 AT 口 pnpId，因此多模块/服务未连接时同样有效），
 * 再从 SWD\MMDEVAPI 子键尾部提取端点 GUID。
 *
 * 只读、纯函数；查不到就返回空集（调用方据此 fail closed，不猜名称）。
 */
export function collectEc20UacGuids(raw: WindowsAudioRegistryRaw): Set<string> {
  const containers = new Set<string>();
  for (const [key, container] of Object.entries(raw?.usbContainers ?? {})) {
    const normalized = String(key).replaceAll('/', '\\').trim();
    if (!EC20_UAC_PNP_RE.test(normalized)) continue;
    const id = String(container ?? '').trim().toUpperCase();
    if (id) containers.add(id);
  }
  const guids = new Set<string>();
  if (containers.size === 0) return guids;
  for (const [key, container] of Object.entries(raw?.swdContainers ?? {})) {
    if (!containers.has(String(container ?? '').trim().toUpperCase())) continue;
    const match = /\{[^{}]+\}\s*$/.exec(String(key).trim());
    if (match) guids.add(match[0].toUpperCase());
  }
  return guids;
}

/**
 * 注入的设备枚举 + 注册表两表 → endpointResolver 消费的完整快照。
 * 非 WASAPI（guid=null）的端点不进入快照（不会参与 EC20 容器匹配）。
 */
export function buildRegistrySnapshot(
  raw: WindowsAudioRegistryRaw,
  inputs: readonly AudioDevice[],
  outputs: readonly AudioDevice[],
): RegistrySnapshot {
  const wasapiEndpoints: RegistrySnapshot['wasapiEndpoints'] = [];
  const seen = new Set<string>();
  // 注册表显示名（只读）：FriendlyName/DeviceDesc 优先，缺读回退 decibri 名。
  const friendlyNames = swdFriendlyNamesByGuid(raw);
  for (const device of [...inputs, ...outputs]) {
    const guid = typeof device.guid === 'string' ? device.guid.trim() : '';
    if (!guid) continue;
    const key = `${device.kind}:${guid.toUpperCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    wasapiEndpoints.push({
      guid,
      containerId: containerForGuid(raw.swdContainers, guid),
      friendlyName: friendlyNames.get(regGuidKey(guid)) ?? device.name,
      state: 'active',
      flow: device.kind === 'input' ? 'capture' : 'render',
    });
  }
  return {
    usbContainers: { ...raw.usbContainers },
    swdContainers: { ...raw.swdContainers },
    wasapiEndpoints,
  };
}

/** 注入的 reg 执行器：key + args → stdout。 */
export type ExecRegFn = (key: string, args: string[]) => Promise<string>;

/**
 * reg.exe stdout 解码（纯函数、零 IO）。
 *
 * 中文 Windows 的 `reg query` 通过 ANSI/OEM 代码页（CP936/GBK）向管道输出，
 * 旧实现按 UTF-8 读 stdout 会把「内部 AUX」变成替换字符（2026-11-25 生产缺陷）。
 * 顺序：严格 UTF-8（英文 / 65001 系统）→ GB18030（中文 ANSI/OEM）
 * → 宽容 UTF-8 兜底（怪字节/缺解码器时也绝不抛，采集失败应走显式错误路径）。
 */
export function decodeRegStdout(stdout: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(stdout);
  } catch {
    // 不是合法 UTF-8：大概率是中文 Windows 的 ANSI/OEM（GBK/CP936）输出。
  }
  try {
    return new TextDecoder('gb18030').decode(stdout);
  } catch {
    // 运行环境无 gb18030 解码器：最后一次兜底，宁可出现替换字符也不抛。
    return new TextDecoder('utf-8').decode(stdout);
  }
}

const execFileAsync = promisify(execFile);

const defaultExecReg: ExecRegFn = async (key, args) => {
  const { stdout } = await execFileAsync('reg', ['query', key, ...args], {
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    // 关键：不要用 encoding:'utf8'——中文 Windows 的 reg.exe 输出是 GBK/GB18030，
    // 必须取原始字节交给 decodeRegStdout 按代码页还原（见上方注释）。
    encoding: 'buffer',
  });
  return decodeRegStdout(stdout);
};

/**
 * 只读查询 USB MI_05 与 SWD\MMDEVAPI 两个根键（`/s` 递归）。
 * 任一查询失败 ⇒ typed Ec20AudioRegistryError（不吞、不返回半份快照）。
 */
export async function readWindowsAudioRegistryRaw(
  exec: ExecRegFn = defaultExecReg,
): Promise<WindowsAudioRegistryRaw> {
  let usbStdout: string;
  let swdStdout: string;
  try {
    usbStdout = await exec(WINDOWS_USB_MI05_KEY, ['/s']);
  } catch (e) {
    throw new Ec20AudioRegistryError(
      `读取 EC20 UAC 注册表失败（${WINDOWS_USB_MI05_KEY}）：${e instanceof Error ? e.message : String(e)}`,
      { cause: e },
    );
  }
  try {
    swdStdout = await exec(WINDOWS_SWD_MMDEVAPI_KEY, ['/s']);
  } catch (e) {
    throw new Ec20AudioRegistryError(
      `读取 WASAPI 注册表失败（${WINDOWS_SWD_MMDEVAPI_KEY}）：${e instanceof Error ? e.message : String(e)}`,
      { cause: e },
    );
  }
  return buildWindowsAudioRegistryRaw(usbStdout, swdStdout);
}