/**
 * EC20 宿主音频端点只读枚举（P1-U2；2026-11-25 自动宿主端点）。
 *
 * 用途：设置面需要列出宿主麦克风/扬声器，并给出**与通话链一致**的自动推荐
 * （`recommendedMic` / `recommendedSpeaker`），让用户不必理解 GUID/默认端点。
 * `ec20_host_mic` / `ec20_host_speaker` 为空 = 自动；显式选择仍可覆盖。
 *
 * 硬纪律：
 *  - **只读**：只调用 decibri 适配器的 listInputs/listOutputs（**绝不开流**），
 *    注册表只读 `reg query /s` 快照（FriendlyName/DeviceDesc），绝不写注册表；
 *  - **惰性**：decibri 经 audioBridge.createDecibriAudioPort 惰性 import，
 *    加载本模块不加载原生绑定；
 *  - **永不 throw 到 IPC**：原生模块缺失/枚举异常一律收敛成
 *    `{ok:false,inputs:[],outputs:[],error}`（绝不回半份列表）；
 *  - 端点判定与选择规则唯一出处 = hostAudioSelection（isEc20/isVirtual/自动推荐）；
 *    本模块只做投影与编排；
 *  - EC20 UAC 端点照常列出（isEc20=true）但**永不**进入自动推荐/手动候选；
 *  - 注册表不可用 ⇒ 照常枚举设备，但推荐停用 + `registryAvailable=false` +
 *    warnings，且每条 `hostSelectable=false`（无法证明任何端点不是 EC20，
 *    手动候选同样不可信）；通话链仍独立 fail closed，绝不因降级放宽；
 *  - 对外字段不含完整 IMEI/ICCID/IMSI；GUID 只作为 id/guid 与选择依据，
 *    推荐文案（displayLabel/reason）不回显 GUID。
 */
import {
  createDecibriAudioPort,
  type AudioDevice,
  type AudioPort,
} from './audioBridge';
import {
  hostDeviceDisplayLabel,
  isEc20AudioDevice,
  isVirtualAudioDevice,
  resolveHostSelection,
  type FriendlyNameSource,
  type HostSelectionReasonCode,
} from './hostAudioSelection';
import {
  collectEc20UacGuids,
  readWindowsAudioRegistryRaw,
  swdFriendlyNamesByGuid,
  type WindowsAudioRegistryRaw,
} from './registrySnapshot';

/** `ec20:audioDevices` 单条端点（IPC 唯一对外形状）。 */
export interface Ec20AudioDeviceView {
  /** decibri 稳定 id（settings 存这个即可；`wasapi:{0.0.1.xx}.{GUID}` 形态） */
  id: string;
  /** WASAPI 端点 GUID（`{...}`；非 WASAPI/无 GUID 为 null） */
  guid: string | null;
  /** decibri 原始名（诊断用；不是注册表友好名） */
  name: string;
  /** UI 友好名：注册表 SWD FriendlyName/DeviceDesc 优先，缺读回退 decibri 名 */
  friendlyName: string;
  /** 系统默认端点标记 */
  isDefault: boolean;
  /** EC20 自身 UAC 端点（只读注册表精确匹配；自动推荐/手动候选均永不入列） */
  isEc20: boolean;
  /**
   * 能否作为**手动宿主候选**（设置面板下拉）。false 时 UI 必须禁用该选项：
   *  - `isEc20=true`（选了会回环）；
   *  - `registryAvailable=false`（无法证明它不是 EC20，手动选择同样不可信）；
   *  - 稳定 id 为空（无法作为选择器保存）。
   * 虚拟设备不影响本标记（手动选择仍允许）。
   */
  hostSelectable: boolean;
  /** 虚拟声卡（保守启发式；不参与自动推荐，手动显式选择仍允许） */
  isVirtual: boolean;
  kind: 'input' | 'output';
}

/** 自动推荐结果（id + UI 显示名 + 原因；UI 必须能解释“为什么选它”）。 */
export interface Ec20AudioRecommendation {
  id: string;
  displayLabel: string;
  reason: string;
  reasonCode: HostSelectionReasonCode;
}

/** 只读端点元数据（GUID 名单 + 友好名）。 */
export interface Ec20AudioEndpointMetadata {
  ec20Guids: ReadonlySet<string>;
  friendlyNames: FriendlyNameSource;
  /**
   * 注册表只读查询是否成功。false = 无法排除 EC20 自身端点 ⇒ 推荐停用，
   * 且投影出的每条 `hostSelectable=false`（手动候选同样不可信）；
   * 省略按 true 处理（纯函数调用方已自行提供完整元数据）。
   */
  registryAvailable?: boolean;
}

/**
 * `ec20:audioDevices` 的返回形状（IPC 五层契约：types.d.ts type-only 转发）。
 * 失败时 inputs/outputs 恒为空数组 + error——绝不回半份列表让人误以为设备丢了。
 */
export type Ec20AudioDevicesEnvelope =
  | {
      ok: true;
      inputs: Ec20AudioDeviceView[];
      outputs: Ec20AudioDeviceView[];
      recommendedMic: Ec20AudioRecommendation | null;
      recommendedSpeaker: Ec20AudioRecommendation | null;
      /** 注册表元数据是否可用；false 时推荐恒为 null 且所有端点 hostSelectable=false */
      registryAvailable: boolean;
      /** 面向用户的告警（注册表不可用/无可用候选等），无告警 = [] */
      warnings: string[];
    }
  | {
      ok: false;
      inputs: [];
      outputs: [];
      recommendedMic: null;
      recommendedSpeaker: null;
      registryAvailable: boolean;
      warnings: string[];
      error: string;
    };

/** 只读枚举所需的端口能力（不包含 startInput/startOutput，类型层面钉死不开流）。 */
export type Ec20AudioDeviceLister = Pick<AudioPort, 'listInputs' | 'listOutputs'>;

function toMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function emptyMetadata(): Ec20AudioEndpointMetadata {
  return { ec20Guids: new Set(), friendlyNames: new Map(), registryAvailable: false };
}

/** 单条 AudioDevice → IPC 视图（index 等内部字段绝不透出）。 */
export function projectEc20AudioDevice(
  device: AudioDevice,
  metadata?: Ec20AudioEndpointMetadata | null,
): Ec20AudioDeviceView {
  const id = typeof device.id === 'string' ? device.id : '';
  const isEc20 = isEc20AudioDevice(device, metadata?.ec20Guids ?? new Set());
  // 与 ec20AudioDevicesFromPort 的 registryAvailable 同口径：省略 = 调用方已提供
  // 完整元数据；显式 false = 无法排除 EC20，手动候选一律不可信。
  const registryAvailable = metadata?.registryAvailable !== false;
  return {
    id,
    guid: typeof device.guid === 'string' && device.guid.trim() !== '' ? device.guid : null,
    name: typeof device.name === 'string' ? device.name : '',
    friendlyName: hostDeviceDisplayLabel(device, metadata?.friendlyNames),
    isDefault: device.isDefault === true,
    isEc20,
    hostSelectable: registryAvailable && id.trim() !== '' && !isEc20,
    isVirtual: isVirtualAudioDevice(device, metadata?.friendlyNames),
    kind: device.kind === 'input' ? 'input' : 'output',
  };
}

function toRecommendation(
  devices: readonly AudioDevice[],
  kind: 'input' | 'output',
  metadata: Ec20AudioEndpointMetadata,
  role: string,
  warnings: string[],
): Ec20AudioRecommendation | null {
  const verdict = resolveHostSelection({
    devices,
    kind,
    ec20Guids: metadata.ec20Guids,
    friendlyNames: metadata.friendlyNames,
    role,
  });
  if (!verdict.ok) {
    warnings.push(verdict.message);
    return null;
  }
  return {
    id: verdict.device.id,
    displayLabel: verdict.displayLabel,
    reason: verdict.reason,
    reasonCode: verdict.reasonCode,
  };
}

/**
 * 自动推荐（纯函数）。规则唯一出处 = hostAudioSelection.selectAutoHostDevice；
 * 这里只把左侧/右侧结果投影成 IPC 形状并收集告警。
 *
 * **与通话链保证同一选择**：相同的 devices/EC20 GUID 名单/友好名输入，
 * `resolveEc20CallAudioPlan`（hostMic/hostSpeaker 为空）会选中同一 id。
 */
export function recommendEc20HostEndpoints(
  inputs: readonly AudioDevice[],
  outputs: readonly AudioDevice[],
  metadata: Ec20AudioEndpointMetadata,
): {
  mic: Ec20AudioRecommendation | null;
  speaker: Ec20AudioRecommendation | null;
  warnings: string[];
} {
  const warnings: string[] = [];
  const mic = toRecommendation(inputs, 'input', metadata, '宿主麦克风', warnings);
  const speaker = toRecommendation(outputs, 'output', metadata, '宿主扬声器', warnings);
  return { mic, speaker, warnings };
}

/**
 * 从注入的端口枚举（纯函数，测试用假件；生产由 listEc20AudioDevices 注入 decibri 适配器）。
 * 任一列表读取失败 ⇒ 整体失败信封（不部分返回）。
 *
 * metadata 省略/registryAvailable=false ⇒ 推荐停用 + warning，且所有端点
 * `hostSelectable=false`：没有注册表快照就无法证明某个端点不是 EC20 UAC，
 * 自动选择与手动候选都必须 fail safe（通话/测试路径另行 fail closed）。
 */
export function ec20AudioDevicesFromPort(
  port: Ec20AudioDeviceLister,
  metadata?: Ec20AudioEndpointMetadata | null,
): Ec20AudioDevicesEnvelope {
  const registryAvailable = !!metadata && metadata.registryAvailable !== false;
  // 投影与推荐必须基于同一份元数据：metadata 缺省 = 注册表不可用（不是「已证明无 EC20」），
  // 因此所有端点 hostSelectable=false。
  const effectiveMetadata: Ec20AudioEndpointMetadata = metadata ?? emptyMetadata();
  try {
    // 单次枚举：投影与推荐必须基于同一份设备表（避免两次枚举漂移/多余 IO）。
    const rawInputs = port.listInputs();
    const rawOutputs = port.listOutputs();
    const inputs = rawInputs.map((device) => projectEc20AudioDevice(device, effectiveMetadata));
    const outputs = rawOutputs.map((device) => projectEc20AudioDevice(device, effectiveMetadata));
    const warnings: string[] = [];
    let recommendedMic: Ec20AudioRecommendation | null = null;
    let recommendedSpeaker: Ec20AudioRecommendation | null = null;
    if (!registryAvailable) {
      warnings.push(
        'Windows 音频注册表不可用：无法排除 EC20 自身 UAC 端点，自动推荐已停用，' +
          '手动选择同样无法验证（通话/测试会拒绝启动）；请修复注册表访问后重试',
      );
    } else {
      const rec = recommendEc20HostEndpoints(
        rawInputs,
        rawOutputs,
        metadata as Ec20AudioEndpointMetadata,
      );
      recommendedMic = rec.mic;
      recommendedSpeaker = rec.speaker;
      warnings.push(...rec.warnings);
    }
    return {
      ok: true,
      inputs,
      outputs,
      recommendedMic,
      recommendedSpeaker,
      registryAvailable,
      warnings,
    };
  } catch (e) {
    return {
      ok: false,
      inputs: [],
      outputs: [],
      recommendedMic: null,
      recommendedSpeaker: null,
      registryAvailable,
      warnings: [],
      error: toMessage(e),
    };
  }
}

/**
 * 生产入口：惰性创建 decibri 适配器 → 只读枚举 → 只读注册表元数据（EC20 GUID/友好名）。
 * 适配器/注册表失败均收敛成合法信封，永不 reject：
 *  - 端口失败 ⇒ ok:false（没设备列表可用）；
 *  - 注册表失败 ⇒ ok:true + 设备照列 + warnings + 无推荐（fail safe）。
 */
export async function listEc20AudioDevices(
  createPort: () => Promise<Ec20AudioDeviceLister> = createDecibriAudioPort,
  readRegistry: () => Promise<WindowsAudioRegistryRaw> = readWindowsAudioRegistryRaw,
): Promise<Ec20AudioDevicesEnvelope> {
  let port: Ec20AudioDeviceLister;
  try {
    port = await createPort();
  } catch (e) {
    return {
      ok: false,
      inputs: [],
      outputs: [],
      recommendedMic: null,
      recommendedSpeaker: null,
      registryAvailable: false,
      warnings: [],
      error: toMessage(e),
    };
  }

  let metadata: Ec20AudioEndpointMetadata = emptyMetadata();
  let registryError: string | null = null;
  try {
    const raw = await readRegistry();
    metadata = {
      ec20Guids: collectEc20UacGuids(raw),
      friendlyNames: swdFriendlyNamesByGuid(raw),
      registryAvailable: true,
    };
  } catch (e) {
    registryError = toMessage(e);
  }

  const envelope = ec20AudioDevicesFromPort(port, metadata);
  if (registryError && envelope.ok) {
    envelope.warnings.unshift(`Windows 音频注册表不可用：${registryError}`);
  }
  return envelope;
}