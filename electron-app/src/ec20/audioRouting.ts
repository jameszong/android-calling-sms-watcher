/**
 * EC20 通话音频端点选择（P1-S3a，纯函数）。
 *
 * 四路角色（与 audioBridge 的物理路由一一对应）：
 *   localMic     = 宿主耳机麦克风（我方说话）→ remoteSpeaker（EC20 speaker，上行）
 *   remoteMic    = EC20 麦克风（对方声音）→ localSpeaker（宿主耳机扬声器，下行）
 *   sink         = 旁路录音，L=我方 / R=对方
 *
 * 硬纪律：
 *  - EC20 两路由 endpointResolver 从 AT 口 pnpId + ContainerID 解析成 WASAPI GUID；
 *  - 宿主两路**只能显式选择**：稳定 id / GUID / index 均可，但
 *    **`{kind:'default'}` 与仅显示名一律拒绝**（Windows 默认端点可能正是 EC20，
 *    依赖默认会把声音接错端点/形成回环）；
 *  - 未显式配置时只接受「唯一的非默认、非 EC20 端点」——0 个或多于 1 个都 fail closed；
 *  - 无 EC20 麦克风（captureGuid=null）⇒ 拒绝（本产品不存在仅监听模式）；
 *  - 任一端点缺失/歧义/重复角色 ⇒ typed error，绝不猜。
 *
 * 本文件零 IO：设备表/注册表快照全部由调用方注入。
 */
import {
  AudioBridgeError,
  resolveEndpoint,
  type AudioDevice,
  type EndpointSelector,
} from './audioBridge.js';
import { resolveEc20AudioEndpoint, type RegistrySnapshot } from './endpointResolver.js';

export type Ec20CallAudioGateCode =
  | 'audio-not-configured'
  | 'recording-not-configured'
  | 'no-at-pnp-id'
  | 'ec20-endpoint-rejected'
  | 'ec20-capture-missing'
  | 'host-mic-default'
  | 'host-speaker-default'
  | 'host-mic-label-only'
  | 'host-speaker-label-only'
  | 'host-mic-missing'
  | 'host-speaker-missing'
  | 'host-mic-ambiguous'
  | 'host-speaker-ambiguous'
  | 'host-mic-ec20'
  | 'host-speaker-ec20'
  | 'host-mic-invalid'
  | 'host-speaker-invalid'
  | 'duplicate-role';

export class CallAudioGateError extends Error {
  readonly code: Ec20CallAudioGateCode;
  readonly role: string | undefined;

  constructor(code: Ec20CallAudioGateCode, message: string, role?: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CallAudioGateError';
    this.code = code;
    this.role = role;
  }
}

export interface Ec20CallAudioPlan {
  localMic: EndpointSelector;
  localSpeaker: EndpointSelector;
  remoteMic: EndpointSelector;
  remoteSpeaker: EndpointSelector;
  localMicDevice: AudioDevice;
  localSpeakerDevice: AudioDevice;
  remoteMicDevice: AudioDevice;
  remoteSpeakerDevice: AudioDevice;
  containerId: string;
}

function rolePrefix(role: 'localMic' | 'localSpeaker'): 'host-mic' | 'host-speaker' {
  return role === 'localMic' ? 'host-mic' : 'host-speaker';
}

function normGuid(guid: string | null | undefined): string {
  return typeof guid === 'string' ? guid.trim().toUpperCase() : '';
}

/** 两个 AudioDevice 是否同一物理端点（id 或 WASAPI GUID 相同）。 */
export function sameAudioEndpoint(a: AudioDevice, b: AudioDevice): boolean {
  if (a.id.trim().toLowerCase() === b.id.trim().toLowerCase()) return true;
  const ga = normGuid(a.guid);
  const gb = normGuid(b.guid);
  return !!ga && ga === gb;
}

function isEc20Device(device: AudioDevice, ec20Guids: ReadonlySet<string>): boolean {
  const guid = normGuid(device.guid);
  return !!guid && ec20Guids.has(guid);
}

/**
 * 自动选择宿主端点（仅当调用方未显式配置时）：
 * 排除系统默认（`isDefault=true`）与 EC20 的 GUID；必须恰好一个候选。
 * 这是「显式选择」的保守形态：不猜、不用 OS 默认，歧义即失败。
 */
export function selectHostEndpoint(
  devices: readonly AudioDevice[],
  kind: 'input' | 'output',
  ec20Guids: ReadonlySet<string>,
  role: 'localMic' | 'localSpeaker',
): AudioDevice {
  const prefix = rolePrefix(role);
  const candidates = devices.filter(
    (d) =>
      d.kind === kind &&
      d.isDefault !== true &&
      typeof d.id === 'string' &&
      d.id.trim() !== '' &&
      !isEc20Device(d, ec20Guids),
  );
  if (candidates.length === 0) {
    throw new CallAudioGateError(
      `${prefix}-missing`,
      `${role}: 未找到可用的宿主${kind === 'input' ? '麦克风' : '扬声器'}端点；` +
        '系统默认端点不得使用，请在设置中显式选择宿主耳机端点',
      role,
    );
  }
  if (candidates.length > 1) {
    throw new CallAudioGateError(
      `${prefix}-ambiguous`,
      `${role}: 有 ${candidates.length} 个非默认宿主${kind === 'input' ? '麦克风' : '扬声器'}端点，` +
        '拒绝猜测，请显式选择',
      role,
    );
  }
  return candidates[0];
}

function resolveHostDevice(
  devices: readonly AudioDevice[],
  kind: 'input' | 'output',
  selector: EndpointSelector | null | undefined,
  ec20Guids: ReadonlySet<string>,
  role: 'localMic' | 'localSpeaker',
): AudioDevice {
  const prefix = rolePrefix(role);
  if (selector === null || selector === undefined) {
    return selectHostEndpoint(devices, kind, ec20Guids, role);
  }
  const verdict = resolveExplicitHostEndpoint(devices, kind, selector, ec20Guids, role);
  if (!verdict.ok) {
    throw new CallAudioGateError(`${prefix}-${verdict.reason}` as Ec20CallAudioGateCode, verdict.message, role);
  }
  return verdict.device;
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

/**
 * 显式宿主端点门禁（**纯函数、零抛错**，唯一出处）。
 *
 * 通话链（resolveHostDevice）与音频设置/测试面（audioTest）共用同一套规则：
 *  - `{kind:'default'}` 一律拒绝（Windows 默认端点可能正是 EC20，会形成回环）；
 *  - 仅显示名（label/name/displayName）一律拒绝（显示名随语言/驱动漂移）；
 *  - 稳定 id / GUID / index 交给 audioBridge.resolveEndpoint（0=missing，>1=ambiguous）；
 *  - 解析到 EC20 自身 UAC 端点（ec20Guids）一律拒绝。
 *
 * 返回 reason 而不是抛错，让调用方各自映射成自己的 typed code；判定逻辑只有这一份。
 */
export function resolveExplicitHostEndpoint(
  devices: readonly AudioDevice[],
  kind: 'input' | 'output',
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

  if (isEc20Device(device, ec20Guids)) {
    return {
      ok: false,
      reason: 'ec20',
      message: `${role}: 宿主端点解析到 EC20 自身的 UAC 端点（会形成回环），拒绝启动`,
    };
  }
  return { ok: true, device };
}

function ec20EndpointError(reason: string, details: string): CallAudioGateError {
  return new CallAudioGateError(
    'ec20-endpoint-rejected',
    `EC20 音频端点解析失败（${reason}）：${details}`,
  );
}

/**
 * 解析四路端点。任何缺失/歧义/重复都在开流之前抛 typed error（fail closed）。
 */
export function resolveEc20CallAudioPlan(input: {
  atPnpId: string | null | undefined;
  snapshot: RegistrySnapshot;
  inputs: readonly AudioDevice[];
  outputs: readonly AudioDevice[];
  hostMic?: EndpointSelector | null;
  hostSpeaker?: EndpointSelector | null;
}): Ec20CallAudioPlan {
  const atPnpId = typeof input.atPnpId === 'string' ? input.atPnpId.trim() : '';
  if (!atPnpId) {
    throw new CallAudioGateError(
      'no-at-pnp-id',
      '缺少 EC20 AT 口 pnpId，无法解析 UAC 音频端点（fail closed）',
    );
  }

  const resolved = resolveEc20AudioEndpoint({ atPnpId, snapshot: input.snapshot });
  if (resolved.status !== 'resolved') {
    const diag = resolved.diagnostics;
    throw ec20EndpointError(
      resolved.reason,
      `pnpId=${diag.atPnpId}，audioPnpId=${diag.audioPnpId ?? '无'}，containerId=${diag.containerId ?? '无'}，候选=${diag.candidates ?? 0}`,
    );
  }
  if (!resolved.captureGuid) {
    throw new CallAudioGateError(
      'ec20-capture-missing',
      'EC20 UAC 麦克风端点缺失：本产品要求双向通话（不存在仅监听模式），拒绝接听/拨号',
    );
  }

  const ec20Guids = new Set([normGuid(resolved.renderGuid), normGuid(resolved.captureGuid)]);

  let remoteSpeakerDevice: AudioDevice;
  let remoteMicDevice: AudioDevice;
  try {
    remoteSpeakerDevice = resolveEndpoint(
      input.outputs,
      { kind: 'guid', guid: resolved.renderGuid },
      'output',
      'remoteSpeaker',
    );
    remoteMicDevice = resolveEndpoint(
      input.inputs,
      { kind: 'guid', guid: resolved.captureGuid },
      'input',
      'remoteMic',
    );
  } catch (e) {
    throw new CallAudioGateError(
      'ec20-endpoint-rejected',
      `EC20 端点未出现在 decibri 设备表中（${e instanceof Error ? e.message : String(e)}）`,
      undefined,
      { cause: e },
    );
  }

  const localMicDevice = resolveHostDevice(
    input.inputs,
    'input',
    input.hostMic,
    ec20Guids,
    'localMic',
  );
  const localSpeakerDevice = resolveHostDevice(
    input.outputs,
    'output',
    input.hostSpeaker,
    ec20Guids,
    'localSpeaker',
  );

  if (sameAudioEndpoint(localMicDevice, remoteMicDevice)) {
    throw new CallAudioGateError(
      'duplicate-role',
      'localMic 与 remoteMic 解析到同一物理端点（会形成回环）',
      'localMic',
    );
  }
  if (sameAudioEndpoint(localSpeakerDevice, remoteSpeakerDevice)) {
    throw new CallAudioGateError(
      'duplicate-role',
      'localSpeaker 与 remoteSpeaker 解析到同一物理端点（会形成回环）',
      'localSpeaker',
    );
  }

  return {
    // 宿主端点一律落成稳定 id（绝不把 {kind:'default'} 交给音频桥）
    localMic: { kind: 'id', id: localMicDevice.id },
    localSpeaker: { kind: 'id', id: localSpeakerDevice.id },
    remoteMic: { kind: 'guid', guid: resolved.captureGuid },
    remoteSpeaker: { kind: 'guid', guid: resolved.renderGuid },
    localMicDevice,
    localSpeakerDevice,
    remoteMicDevice,
    remoteSpeakerDevice,
    containerId: resolved.containerId,
  };
}