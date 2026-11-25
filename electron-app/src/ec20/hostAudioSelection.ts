/**
 * EC20 宿主音频端点选择（2026-11-25）：自动推荐 + 显式门禁的**唯一出处**。
 *
 * 为什么需要本模块：EC20 硬件没有 AUX，宿主麦克风/扬声器只能来自本机声卡。
 * 系统默认端点可能正是 EC20 的 UAC 端点（回环）或虚拟声卡（Steam/VB-Audio/
 * Voicemeeter/NVIDIA Broadcast…，无声/延迟不可控），所以自动规则必须：
 *  1. EC20 自身 UAC 端点（GUID 来自只读注册表 collectEc20UacGuids）**永不候选**；
 *  2. 虚拟设备不参与自动推荐（手动显式选择仍允许）；
 *  3. 非 EC20、非虚拟的系统默认端点优先；
 *  4. 否则按确定性评分选**一个**物理候选——存在最佳候选时绝不因“多个”失败；
 *  5. 只有完全没有可用物理候选（全被 EC20/虚拟/空 id 排除）才 fail loud。
 *
 * 调用方（同一套规则，不得各写一份）：
 *  - 通话链 `audioRouting.resolveEc20CallAudioPlan`（hostMic/hostSpeaker 为空 = 自动）；
 *  - 设置面 `audioDevices.recommendEc20HostEndpoints`（ec20:audioDevices 推荐）。
 *
 * 纯函数、零 IO：设备表/EC20 GUID 名单/注册表友好名全部由调用方注入。
 */
import {
  AudioBridgeError,
  resolveEndpoint,
  type AudioDevice,
  type EndpointSelector,
} from './audioBridge.js';

/* ============================== 类型（唯一出处） ============================== */

export type HostDeviceKind = 'input' | 'output';

/** 注册表友好名来源：GUID → 显示名（Map 或普通对象均可）。 */
export type FriendlyNameSource =
  | ReadonlyMap<string, string>
  | Readonly<Record<string, string>>;

/** 自动选择的原因闭集（UI 展示“为什么选它”，也便于测试钉口径）。 */
export type HostSelectionReasonCode =
  | 'system-default'
  | 'headset-name'
  | 'only-candidate'
  | 'best-candidate'
  | 'explicit';

export type HostSelectionFailureReason =
  | 'default'
  | 'label-only'
  | 'missing'
  | 'ambiguous'
  | 'ec20'
  | 'invalid';

export interface HostSelectionSuccess {
  ok: true;
  device: AudioDevice;
  origin: 'auto' | 'explicit';
  reasonCode: HostSelectionReasonCode;
  /** 面向用户的中文原因（不回显 GUID） */
  reason: string;
  /** UI 友好显示名（注册表 FriendlyName 优先，decibri 名兜底） */
  displayLabel: string;
}

export interface HostSelectionFailure {
  ok: false;
  reason: HostSelectionFailureReason;
  message: string;
}

export type HostSelectionResult = HostSelectionSuccess | HostSelectionFailure;

export interface AutoHostSelectionInput {
  devices: readonly AudioDevice[];
  kind: HostDeviceKind;
  /** EC20 自身 UAC 端点 GUID（大写带花括号；匹配时大小写/花括号宽容） */
  ec20Guids: ReadonlySet<string>;
  friendlyNames?: FriendlyNameSource | null;
  /** 注入虚拟设备判定；缺省 = isVirtualAudioDevice（同一出处） */
  isVirtual?: ((device: AudioDevice) => boolean) | null;
  /** 角色文案（错误/原因前缀），缺省按 kind 生成「宿主麦克风/宿主扬声器」 */
  role?: string;
}

export interface HostSelectionInput extends AutoHostSelectionInput {
  /** null/undefined = 自动；显式 selector 走既有 default/label-only/EC20 门禁 */
  selector?: EndpointSelector | null;
}

export type ExplicitHostEndpointFailureReason =
  | 'default'
  | 'label-only'
  | 'missing'
  | 'ambiguous'
  | 'ec20'
  | 'invalid';

export type ExplicitHostEndpointResolution =
  | { ok: true; device: AudioDevice }
  | { ok: false; reason: ExplicitHostEndpointFailureReason; message: string };

/* ============================== GUID / 名称工具 ============================== */

function normGuid(guid: string | null | undefined): string {
  return typeof guid === 'string' ? guid.trim().toUpperCase() : '';
}

/** GUID 查询键：原样 / 大写 / 带花括号 / 去花括号（注册表键大小写与花括号宽容）。 */
function guidLookupKeys(guid: string | null | undefined): string[] {
  const trimmed = typeof guid === 'string' ? guid.trim() : '';
  if (!trimmed) return [];
  const upper = trimmed.toUpperCase();
  const bare = upper.replace(/[{}]/g, '');
  if (!bare) return [trimmed, upper];
  return [...new Set([trimmed, upper, `{${bare}}`, bare])];
}

function readFriendlyName(source: FriendlyNameSource | null | undefined, key: string): string {
  if (!source) return '';
  if (source instanceof Map) {
    const value = source.get(key);
    return typeof value === 'string' ? value.trim() : '';
  }
  const value = (source as Readonly<Record<string, string>>)[key];
  return typeof value === 'string' ? value.trim() : '';
}

/** GUID → 注册表友好名；缺名/空串一律 ''（调用方回退 decibri 名）。 */
export function lookupFriendlyName(
  friendlyNames: FriendlyNameSource | null | undefined,
  guid: string | null | undefined,
): string {
  for (const key of guidLookupKeys(guid)) {
    const name = readFriendlyName(friendlyNames, key);
    if (name) return name;
  }
  return '';
}

/**
 * 从 RegistrySnapshot.wasapiEndpoints 形状提取 GUID → 友好名。
 * 空 guid/空名跳过；同 GUID 只取第一条（不猜）。
 */
export function friendlyNamesFromWasapiEndpoints(
  endpoints: readonly { guid?: string | null; friendlyName?: string | null }[] | null | undefined,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const endpoint of endpoints ?? []) {
    const guid = normGuid(endpoint?.guid);
    const name = typeof endpoint?.friendlyName === 'string' ? endpoint.friendlyName.trim() : '';
    if (!guid || !name || out.has(guid)) continue;
    out.set(guid, name);
  }
  return out;
}

/** UI 显示名：注册表 FriendlyName → decibri name → 中性文案；**绝不回显 id/GUID**。 */
export function hostDeviceDisplayLabel(
  device: Pick<AudioDevice, 'guid' | 'name'>,
  friendlyNames?: FriendlyNameSource | null,
): string {
  const friendly = lookupFriendlyName(friendlyNames, device?.guid);
  if (friendly) return friendly;
  const name = typeof device?.name === 'string' ? device.name.trim() : '';
  return name || '未命名音频设备';
}

/* ============================== 虚拟设备判定 ============================== */

/**
 * 虚拟声卡名称模式：只收**明确属于虚拟音频产品**的标识，避免误伤物理设备
 * （例如普通 USB 声卡/蓝牙耳机）。新增前先问：正常用户会不会给物理设备起这个名字？
 */
const VIRTUAL_NAME_PATTERNS: readonly RegExp[] = [
  /steam\s*streaming/i,
  /virtual\s+audio\s+cable/i,
  /\bvirtual\b/i,
  /vb[- ]?audio/i,
  /\bvb[- ]?cable\b/i,
  /\bcable\s+(?:input|output)\b/i,
  /voicemeeter/i,
  /nvidia\s+broadcast/i,
  /\bwave\s+link\b/i,
  /\bstereo\s+mix\b/i,
  /what\s+u\s+hear/i,
  /\bloopback\b/i,
];

export function isVirtualAudioDeviceName(name: string | null | undefined): boolean {
  const text = typeof name === 'string' ? name.trim() : '';
  if (!text) return false;
  return VIRTUAL_NAME_PATTERNS.some((pattern) => pattern.test(text));
}

/** 虚拟设备判定：decibri 名与注册表友好名任一命中即视为虚拟。 */
export function isVirtualAudioDevice(
  device: Pick<AudioDevice, 'guid' | 'name'>,
  friendlyNames?: FriendlyNameSource | null,
): boolean {
  if (isVirtualAudioDeviceName(device?.name)) return true;
  return isVirtualAudioDeviceName(lookupFriendlyName(friendlyNames, device?.guid));
}

/** 端点是否 EC20 自身 UAC（GUID 名单唯一来源 = collectEc20UacGuids）。 */
export function isEc20AudioDevice(
  device: Pick<AudioDevice, 'guid'>,
  ec20Guids: ReadonlySet<string>,
): boolean {
  const guid = normGuid(device?.guid);
  if (!guid || !ec20Guids || typeof ec20Guids.has !== 'function') return false;
  for (const key of guidLookupKeys(guid)) {
    if (ec20Guids.has(key)) return true;
  }
  // 名单里可能是不带花括号的形态：逐项规范化后再比一次。
  for (const candidate of ec20Guids) {
    if (normGuid(candidate).replace(/[{}]/g, '') === guid.replace(/[{}]/g, '')) return true;
  }
  return false;
}

/* ============================== 评分 ============================== */

/** 名称匹配耳机/耳麦/头戴：最可能是用户实际佩戴的宿主端点。 */
const HEADSET_NAME_PATTERNS: readonly RegExp[] = [
  /headset/i,
  /headphone/i,
  /earphone/i,
  /earbud/i,
  /耳机/,
  /耳麦/,
  /头戴/,
];

function looksLikeHeadset(label: string): boolean {
  return HEADSET_NAME_PATTERNS.some((pattern) => pattern.test(label));
}

const SCORE_HEADSET_NAME = 100;
const SCORE_STABLE_GUID = 10;

/** 确定性评分：耳机名 > WASAPI 稳定 GUID；同分由 index/id 决出，绝不随机。 */
function scoreDevice(device: AudioDevice, label: string): number {
  let score = 0;
  if (looksLikeHeadset(label)) score += SCORE_HEADSET_NAME;
  if (normGuid(device.guid)) score += SCORE_STABLE_GUID;
  return score;
}

function candidateSortKey(device: AudioDevice): string {
  return typeof device.id === 'string' ? device.id.trim().toLowerCase() : '';
}

/** 高分为先；同分 index 小为先；再同则 id 字典序（与 locale 无关）。 */
function compareCandidates(a: AudioDevice, b: AudioDevice, aLabel: string, bLabel: string): number {
  const scoreDiff = scoreDevice(b, bLabel) - scoreDevice(a, aLabel);
  if (scoreDiff !== 0) return scoreDiff;
  const ai = Number.isFinite(a.index) ? a.index : Number.MAX_SAFE_INTEGER;
  const bi = Number.isFinite(b.index) ? b.index : Number.MAX_SAFE_INTEGER;
  if (ai !== bi) return ai - bi;
  const ak = candidateSortKey(a);
  const bk = candidateSortKey(b);
  if (ak === bk) return 0;
  return ak < bk ? -1 : 1;
}

/* ============================== 选择 ============================== */

function kindLabel(kind: HostDeviceKind): string {
  return kind === 'input' ? '麦克风' : '扬声器';
}

function roleLabel(input: AutoHostSelectionInput): string {
  const role = typeof input.role === 'string' ? input.role.trim() : '';
  return role || `宿主${kindLabel(input.kind)}`;
}

function autoFailureMessage(input: AutoHostSelectionInput): string {
  return (
    `${roleLabel(input)}: 未找到可用的宿主${kindLabel(input.kind)}端点` +
    '（已排除 EC20 UAC 与虚拟设备）；请在设置中显式选择宿主耳机端点'
  );
}

function isUsablePhysicalDevice(
  device: AudioDevice,
  input: AutoHostSelectionInput,
  virtualFn: (device: AudioDevice) => boolean,
): boolean {
  if (!device || device.kind !== input.kind) return false;
  if (typeof device.id !== 'string' || device.id.trim() === '') return false;
  if (isEc20AudioDevice(device, input.ec20Guids)) return false;
  if (virtualFn(device)) return false;
  return true;
}

/**
 * 自动选择宿主端点（**纯函数**）。EC20 UAC / 虚拟设备 / 空 id 永不候选；
 * 物理默认优先，否则确定性评分选一个；无候选才失败。
 */
export function selectAutoHostDevice(input: AutoHostSelectionInput): HostSelectionResult {
  const virtualFn =
    typeof input.isVirtual === 'function'
      ? input.isVirtual
      : (device: AudioDevice) => isVirtualAudioDevice(device, input.friendlyNames);
  const candidates = (input.devices ?? []).filter((device) =>
    isUsablePhysicalDevice(device, input, virtualFn),
  );
  if (candidates.length === 0) {
    return { ok: false, reason: 'missing', message: autoFailureMessage(input) };
  }

  const defaults = candidates.filter((device) => device.isDefault === true);
  const pool = defaults.length > 0 ? defaults : candidates;
  const labels = new Map<AudioDevice, string>();
  for (const device of pool) {
    labels.set(device, hostDeviceDisplayLabel(device, input.friendlyNames));
  }
  const best = [...pool].sort((a, b) =>
    compareCandidates(a, b, labels.get(a) ?? '', labels.get(b) ?? ''),
  )[0];
  const label = labels.get(best) ?? hostDeviceDisplayLabel(best, input.friendlyNames);

  const reasonCode: HostSelectionReasonCode =
    defaults.length > 0
      ? 'system-default'
      : candidates.length === 1
        ? 'only-candidate'
        : looksLikeHeadset(label)
          ? 'headset-name'
          : 'best-candidate';

  const reason =
    reasonCode === 'system-default'
      ? `${roleLabel(input)}: 采用系统默认${kindLabel(input.kind)}（非 EC20、非虚拟设备）`
      : reasonCode === 'only-candidate'
        ? `${roleLabel(input)}: 唯一的可用${kindLabel(input.kind)}（物理设备）`
        : reasonCode === 'headset-name'
          ? `${roleLabel(input)}: 名称匹配耳机/耳麦的可用${kindLabel(input.kind)}`
          : `${roleLabel(input)}: 评分最高的可用${kindLabel(input.kind)}（物理设备）`;

  return {
    ok: true,
    device: best,
    origin: 'auto',
    reasonCode,
    reason,
    displayLabel: label,
  };
}

/**
 * 显式宿主端点门禁（**纯函数、零抛错**，唯一出处）。
 *
 * 通话链、音频设置/测试面共用同一套规则：
 *  - `{kind:'default'}` 一律拒绝（Windows 默认端点可能正是 EC20，会形成回环）；
 *  - 仅显示名（label/name/displayName）一律拒绝（显示名随语言/驱动漂移）；
 *  - 稳定 id / GUID / index 交给 audioBridge.resolveEndpoint（0=missing，>1=ambiguous）；
 *  - 解析到 EC20 自身 UAC 端点（ec20Guids）一律拒绝。
 *
 * 返回 reason 而不是抛错，让调用方各自映射成自己的 typed code；判定逻辑只有这一份。
 */
export function resolveExplicitHostEndpoint(
  devices: readonly AudioDevice[],
  kind: HostDeviceKind,
  selector: EndpointSelector,
  ec20Guids: ReadonlySet<string>,
  role: string,
): ExplicitHostEndpointResolution {
  const raw = selector as unknown as Record<string, unknown> | null;
  if (raw && typeof raw === 'object' && raw.kind === 'default') {
    return {
      ok: false,
      reason: 'default',
      message: `${role}: 禁止使用系统默认音频端点（默认端点可能正是 EC20），请显式选择宿主耳机端点`,
    };
  }
  if (raw && typeof raw === 'object' && ('label' in raw || 'name' in raw || 'displayName' in raw)) {
    return {
      ok: false,
      reason: 'label-only',
      message: `${role}: 拒绝仅用显示名选择音频端点（请用稳定 id 或 WASAPI GUID）`,
    };
  }

  let device: AudioDevice;
  try {
    device = resolveEndpoint(devices, selector, kind, role);
  } catch (e) {
    if (e instanceof AudioBridgeError) {
      const reason: ExplicitHostEndpointFailureReason =
        e.code === 'endpoint-label-only'
          ? 'label-only'
          : e.code === 'endpoint-missing'
            ? 'missing'
            : e.code === 'endpoint-ambiguous'
              ? 'ambiguous'
              : 'invalid';
      return { ok: false, reason, message: e.message };
    }
    return {
      ok: false,
      reason: 'invalid',
      message: `${role}: 音频端点解析失败：${e instanceof Error ? e.message : String(e)}`,
    };
  }

  if (isEc20AudioDevice(device, ec20Guids)) {
    return {
      ok: false,
      reason: 'ec20',
      message: `${role}: 宿主端点解析到 EC20 自身的 UAC 端点（会形成回环），拒绝启动`,
    };
  }
  return { ok: true, device };
}

/** 统一入口：selector 为空 = 自动；否则显式门禁。 */
export function resolveHostSelection(input: HostSelectionInput): HostSelectionResult {
  if (input.selector === null || input.selector === undefined) {
    return selectAutoHostDevice(input);
  }
  const role = roleLabel(input);
  const verdict = resolveExplicitHostEndpoint(
    input.devices,
    input.kind,
    input.selector,
    input.ec20Guids,
    role,
  );
  if (!verdict.ok) return verdict;
  return {
    ok: true,
    device: verdict.device,
    origin: 'explicit',
    reasonCode: 'explicit',
    reason: `${role}: 手动指定的${kindLabel(input.kind)}`,
    displayLabel: hostDeviceDisplayLabel(verdict.device, input.friendlyNames),
  };
}