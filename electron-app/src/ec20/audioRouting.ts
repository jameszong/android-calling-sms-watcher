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
 *  - 宿主两路：设置键 ec20_host_mic / ec20_host_speaker 为空（null/空串）时走
 *    hostAudioSelection 的**自动选择**——EC20 UAC 与虚拟设备永不候选，物理默认
 *    优先，否则确定性评分选最佳物理候选；没有可用物理候选才 fail closed；
 *  - 显式选择（稳定 id / GUID / index）仍拒绝 `{kind:'default'}` 与仅显示名，
 *    并拒绝 EC20 自身 UAC 端点（规则唯一出处 = hostAudioSelection）；
 *  - 无 EC20 麦克风（captureGuid=null）⇒ 拒绝（本产品不存在仅监听模式）；
 *  - 任一端点缺失/显式歧义/重复角色 ⇒ typed error，绝不猜。
 *
 * 本文件零 IO：设备表/注册表快照全部由调用方注入。
 */
import {
  resolveEndpoint,
  type AudioDevice,
  type EndpointSelector,
} from './audioBridge.js';
import {
  friendlyNamesFromWasapiEndpoints,
  resolveHostSelection,
  selectAutoHostDevice,
  resolveExplicitHostEndpoint,
  type ExplicitHostEndpointFailureReason,
  type ExplicitHostEndpointResolution,
  type FriendlyNameSource,
} from './hostAudioSelection.js';
import { resolveEc20AudioEndpoint, type RegistrySnapshot } from './endpointResolver.js';
import { collectEc20UacGuids } from './registrySnapshot.js';

// 显式门禁唯一实现已迁至 hostAudioSelection（通话链/设置/测试共用）；
// 这里保留原导出路径，避免调用方与既有测试漂移。
export { resolveExplicitHostEndpoint };
export type { ExplicitHostEndpointFailureReason, ExplicitHostEndpointResolution };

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

/**
 * 自动选择宿主端点（仅当调用方未显式配置时）。
 *
 * 规则唯一出处 = hostAudioSelection.selectAutoHostDevice：
 *  - EC20 UAC / 虚拟设备 / 空 id 永不候选；
 *  - 非 EC20、非虚拟的系统默认端点优先；
 *  - 否则按确定性评分选最佳物理候选（存在最佳候选时不再因“多个”失败）；
 *  - 只有完全没有可用物理候选才 fail loud（host-*-missing）。
 */
export function selectHostEndpoint(
  devices: readonly AudioDevice[],
  kind: 'input' | 'output',
  ec20Guids: ReadonlySet<string>,
  role: 'localMic' | 'localSpeaker',
): AudioDevice {
  const verdict = selectAutoHostDevice({ devices, kind, ec20Guids, role });
  if (!verdict.ok) {
    throw new CallAudioGateError(`${rolePrefix(role)}-missing`, verdict.message, role);
  }
  return verdict.device;
}

function resolveHostDevice(
  devices: readonly AudioDevice[],
  kind: 'input' | 'output',
  selector: EndpointSelector | null | undefined,
  ec20Guids: ReadonlySet<string>,
  role: 'localMic' | 'localSpeaker',
  friendlyNames?: FriendlyNameSource | null,
): AudioDevice {
  const prefix = rolePrefix(role);
  const verdict = resolveHostSelection({
    devices,
    kind,
    selector: selector ?? null,
    ec20Guids,
    friendlyNames,
    role,
  });
  if (!verdict.ok) {
    throw new CallAudioGateError(
      `${prefix}-${verdict.reason}` as Ec20CallAudioGateCode,
      verdict.message,
      role,
    );
  }
  return verdict.device;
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

  // 拒绝名单取**全部** EC20 UAC 端点（多模块/历史实例，不只本次解析到的两路）；
  // 再并上本次解析结果兜底（快照缺 MI_05/容器映射时仍不会把当前 EC20 当宿主）。
  const ec20Guids = collectEc20UacGuids(input.snapshot);
  ec20Guids.add(normGuid(resolved.renderGuid));
  ec20Guids.add(normGuid(resolved.captureGuid));

  // 注册表友好名参与自动评分（与 ec20:audioDevices 推荐同源）。
  const friendlyNames = friendlyNamesFromWasapiEndpoints(input.snapshot.wasapiEndpoints);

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
    friendlyNames,
  );
  const localSpeakerDevice = resolveHostDevice(
    input.outputs,
    'output',
    input.hostSpeaker,
    ec20Guids,
    'localSpeaker',
    friendlyNames,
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