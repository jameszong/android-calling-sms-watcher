/**
 * EC20 宿主音频端点只读枚举（P1-U2，`ec20:audioDevices`）。
 *
 * 用途：设置面需要列出宿主耳机麦克风/扬声器，让用户显式选择
 * `ec20_host_mic` / `ec20_host_speaker`（稳定 id 或 WASAPI GUID）。
 *
 * 硬纪律：
 *  - **只读**：只调用 decibri 适配器的 listInputs/listOutputs，**绝不开流**
 *    （枚举在通话前后都可安全调用；不占用/不激活任何端点）；
 *  - **惰性**：decibri 经 audioBridge.createDecibriAudioPort 惰性 import，
 *    加载本模块不加载原生绑定；
 *  - **永不 throw 到 IPC**：原生模块缺失/枚举异常一律收敛成
 *    `{ok:false,inputs:[],outputs:[],error}`（绝不回半份列表）；
 *  - 对外形状只有 id/guid/name/isDefault/kind（decibri 的 index 等内部字段不跨 IPC）；
 *  - 本模块不做选择裁决（默认/EC20 端点过滤仍在 audioRouting.selectHostEndpoint，
 *    唯一出处），这里只如实枚举。
 */
import {
  createDecibriAudioPort,
  type AudioDevice,
  type AudioPort,
} from './audioBridge';

/** `ec20:audioDevices` 单条端点（IPC 唯一对外形状）。 */
export interface Ec20AudioDeviceView {
  /** decibri 稳定 id（settings 存这个即可；`wasapi:{0.0.1.xx}.{GUID}` 形态） */
  id: string;
  /** WASAPI 端点 GUID（`{...}`；非 WASAPI/无 GUID 为 null） */
  guid: string | null;
  /** 本地化显示名，仅展示/诊断，**不参与选择** */
  name: string;
  /** 系统默认端点标记（默认端点不得被选作宿主端点，规则仍在 audioRouting） */
  isDefault: boolean;
  kind: 'input' | 'output';
}

/** 只读枚举所需的端口能力（不包含 startInput/startOutput，类型层面钉死不开流）。 */
export type Ec20AudioDeviceLister = Pick<AudioPort, 'listInputs' | 'listOutputs'>;

/**
 * `ec20:audioDevices` 的返回形状（IPC 五层契约：types.d.ts type-only 转发）。
 * 失败时 inputs/outputs 恒为空数组 + error——绝不回半份列表让人误以为设备丢了。
 */
export type Ec20AudioDevicesEnvelope =
  | { ok: true; inputs: Ec20AudioDeviceView[]; outputs: Ec20AudioDeviceView[] }
  | { ok: false; inputs: []; outputs: []; error: string };

function toMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 单条 AudioDevice → IPC 视图（index 等内部字段绝不透出）。 */
export function projectEc20AudioDevice(device: AudioDevice): Ec20AudioDeviceView {
  return {
    id: typeof device.id === 'string' ? device.id : '',
    guid: typeof device.guid === 'string' && device.guid.trim() !== '' ? device.guid : null,
    name: typeof device.name === 'string' ? device.name : '',
    isDefault: device.isDefault === true,
    kind: device.kind === 'input' ? 'input' : 'output',
  };
}

/**
 * 从注入的端口枚举（纯函数，测试用假件；生产由 listEc20AudioDevices 注入 decibri 适配器）。
 * 任一列表读取失败 ⇒ 整体失败信封（不部分返回）。
 */
export function ec20AudioDevicesFromPort(port: Ec20AudioDeviceLister): Ec20AudioDevicesEnvelope {
  try {
    const inputs = port.listInputs().map(projectEc20AudioDevice);
    const outputs = port.listOutputs().map(projectEc20AudioDevice);
    return { ok: true, inputs, outputs };
  } catch (e) {
    return { ok: false, inputs: [], outputs: [], error: toMessage(e) };
  }
}

/**
 * 生产入口：惰性创建 decibri 适配器 → 只读枚举。
 * 适配器创建失败（原生绑定缺失等）同样收敛成失败信封，永不 reject。
 */
export async function listEc20AudioDevices(
  createPort: () => Promise<Ec20AudioDeviceLister> = createDecibriAudioPort,
): Promise<Ec20AudioDevicesEnvelope> {
  try {
    const port = await createPort();
    return ec20AudioDevicesFromPort(port);
  } catch (e) {
    return { ok: false, inputs: [], outputs: [], error: toMessage(e) };
  }
}