/**
 * EC20 宿主音频端点只读枚举（ec20:audioDevices）——严格 TDD（本文件先于实现）。
 *
 * 契约（2026-11-25 自动宿主端点）：
 *  - 返回**宿主输入/输出端点**，每条暴露 id / guid / name / friendlyName /
 *    isDefault / isEc20 / hostSelectable / isVirtual / kind；
 *  - **只读**：只调 decibri 适配器的 listInputs/listOutputs（不开任何流），
 *    注册表只走只读快照（FriendlyName/DeviceDesc）；
 *  - EC20 自身 UAC 端点（collectEc20UacGuids）与虚拟声卡不参与自动推荐；
 *    EC20 UAC 端点 hostSelectable=false（手动也不可选）；
 *  - 信封带 recommendedMic/recommendedSpeaker（id + 显示名 + 原因），必须
 *    与通话链 resolveEc20CallAudioPlan 的自动选择一致；
 *  - 注册表不可用时仍然枚举设备，但明确 warning + registryAvailable=false +
 *    推荐 null + 所有端点 hostSelectable=false（无法排除 EC20，手动候选同样不可信）；
 *  - 适配器 lazy import decibri：加载/枚举失败收敛成 `{ok:false,...}`，绝不 throw 到 IPC；
 *  - 不暴露完整 IMEI/ICCID/IMSI；GUID 只作为 id/guid 字段与选择依据，不进推荐文案。
 *
 * 源码守卫（零运行时副作用）：main.js 注册通道、preload 暴露桥、types 声明。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AudioDevice } from '../../src/ec20/audioBridge';
import {
  ec20AudioDevicesFromPort,
  listEc20AudioDevices,
  projectEc20AudioDevice,
  recommendEc20HostEndpoints,
  type Ec20AudioEndpointMetadata,
} from '../../src/ec20/audioDevices';
import { buildRegistrySnapshot, type WindowsAudioRegistryRaw } from '../../src/ec20/registrySnapshot';
import { resolveEc20CallAudioPlan } from '../../src/ec20/audioRouting';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const HOST_MIC_GUID = '{HOST-MIC-GUID}';
const HOST_SPK_GUID = '{HOST-SPK-GUID}';
const EC20_MIC_GUID = '{EC20-MIC-GUID}';
const EC20_SPK_GUID = '{EC20-SPK-GUID}';
const EC20_CONTAINER = '{EC20-CONTAINER}';

function dev(over: Partial<AudioDevice> = {}): AudioDevice {
  return {
    id: `wasapi:{0.0.1.00000000}.${HOST_MIC_GUID}`,
    guid: HOST_MIC_GUID,
    name: '耳机麦克风',
    index: 3,
    kind: 'input',
    isDefault: false,
    ...over,
  };
}

const ec20Mic = dev({
  id: `wasapi:{0.0.1.00000000}.${EC20_MIC_GUID}`,
  guid: EC20_MIC_GUID,
  name: '麦克风 (2- AC Interface)',
  isDefault: true,
});
const ec20Spk = dev({
  id: `wasapi:{0.0.0.00000000}.${EC20_SPK_GUID}`,
  guid: EC20_SPK_GUID,
  name: '扬声器 (2- AC Interface)',
  isDefault: true,
  kind: 'output',
});
const hostMic = dev();
const hostSpk = dev({
  id: `wasapi:{0.0.0.00000000}.${HOST_SPK_GUID}`,
  guid: HOST_SPK_GUID,
  name: '耳机扬声器',
  kind: 'output',
});

function metadata(over: Partial<Ec20AudioEndpointMetadata> = {}): Ec20AudioEndpointMetadata {
  return {
    ec20Guids: new Set([EC20_MIC_GUID, EC20_SPK_GUID]),
    friendlyNames: new Map([[HOST_MIC_GUID, '麦克风 (Jabra Evolve2 65)']]),
    ...over,
  };
}

/* ============================== 投影 ============================== */

describe('projectEc20AudioDevice：只暴露枚举/判定字段', () => {
  it('id/guid/name/friendlyName/isDefault/isEc20/hostSelectable/isVirtual/kind；index 等内部字段绝不跨 IPC', () => {
    const view = projectEc20AudioDevice(hostMic, metadata());
    expect(view).toEqual({
      id: `wasapi:{0.0.1.00000000}.${HOST_MIC_GUID}`,
      guid: HOST_MIC_GUID,
      name: '耳机麦克风',
      friendlyName: '麦克风 (Jabra Evolve2 65)',
      isDefault: false,
      isEc20: false,
      hostSelectable: true,
      isVirtual: false,
      kind: 'input',
    });
    expect(Object.keys(view).sort()).toEqual([
      'friendlyName',
      'guid',
      'hostSelectable',
      'id',
      'isDefault',
      'isEc20',
      'isVirtual',
      'kind',
      'name',
    ]);
    expect(JSON.stringify(view)).not.toContain('index');
  });

  it('EC20 端点 isEc20=true；虚拟设备 isVirtual=true；friendlyName 缺读回退 decibri 名', () => {
    const ec20View = projectEc20AudioDevice(ec20Mic, metadata());
    expect(ec20View.isEc20).toBe(true);
    expect(ec20View.friendlyName).toBe(ec20Mic.name);

    const virtualView = projectEc20AudioDevice(
      dev({ name: 'CABLE Input (VB-Audio Virtual Cable)' }),
      metadata(),
    );
    expect(virtualView.isVirtual).toBe(true);

    const steamView = projectEc20AudioDevice(dev({ name: '输入设备 2' }), {
      ...metadata(),
      friendlyNames: new Map([[HOST_MIC_GUID, 'Steam Streaming Microphone']]),
    });
    expect(steamView.isVirtual).toBe(true);
  });

  it('非 WASAPI（guid=null）如实 null；isDefault 只认 true（不把缺省说成默认）', () => {
    const view = projectEc20AudioDevice(
      dev({ guid: null, isDefault: undefined as unknown as boolean, kind: 'output' }),
    );
    expect(view.guid).toBeNull();
    expect(view.isDefault).toBe(false);
    expect(view.kind).toBe('output');
  });

  it('无元数据时判定保守：isEc20=false、isVirtual 仍按名称判定、绝不编造', () => {
    const view = projectEc20AudioDevice(dev({ name: 'Voicemeeter Input' }));
    expect(view.isEc20).toBe(false);
    expect(view.isVirtual).toBe(true);
  });

  it('手动宿主候选：EC20 不可选；物理/虚拟可选（虚拟只从自动推荐排除）', () => {
    expect(projectEc20AudioDevice(ec20Mic, metadata()).hostSelectable).toBe(false);
    expect(projectEc20AudioDevice(hostMic, metadata()).hostSelectable).toBe(true);
    expect(
      projectEc20AudioDevice(dev({ name: 'Voicemeeter Input' }), metadata()).hostSelectable,
    ).toBe(true);
  });

  it('registryAvailable=false ⇒ 所有端点 hostSelectable=false（无法证明不是 EC20）', () => {
    const degraded = {
      ec20Guids: new Set<string>(),
      friendlyNames: new Map<string, string>(),
      registryAvailable: false,
    };
    for (const device of [ec20Mic, hostMic, dev({ name: 'Voicemeeter Input' })]) {
      expect(projectEc20AudioDevice(device, degraded).hostSelectable).toBe(false);
    }
  });

  it('空/空白 id 不可作为宿主候选（无法保存稳定选择器）', () => {
    expect(projectEc20AudioDevice(dev({ id: '   ' }), metadata()).hostSelectable).toBe(false);
    expect(projectEc20AudioDevice(dev({ id: '' }), metadata()).hostSelectable).toBe(false);
  });
});

/* ============================== 推荐 ============================== */

describe('recommendEc20HostEndpoints：EC20/虚拟排除 + 默认优先 + UI 文案', () => {
  it('默认端点是 EC20 ⇒ 推荐物理宿主；EC20 永不进推荐', () => {
    const rec = recommendEc20HostEndpoints([ec20Mic, hostMic], [ec20Spk, hostSpk], metadata());
    expect(rec.mic?.id).toBe(hostMic.id);
    expect(rec.speaker?.id).toBe(hostSpk.id);
    expect(rec.mic?.id).not.toBe(ec20Mic.id);
    expect(rec.mic?.reasonCode).toBe('only-candidate');
    expect(rec.warnings).toEqual([]);
  });

  it('物理默认端点优先，并给出可读原因/显示名', () => {
    const rec = recommendEc20HostEndpoints(
      [ec20Mic, dev({ ...hostMic, isDefault: true })],
      [ec20Spk, dev({ ...hostSpk, name: 'USB Headset Speaker', isDefault: false })],
      metadata(),
    );
    expect(rec.mic?.reasonCode).toBe('system-default');
    expect(rec.mic?.reason).toMatch(/系统默认/);
    expect(rec.speaker?.reasonCode).toBe('only-candidate');
    expect(rec.mic?.displayLabel).toBe('麦克风 (Jabra Evolve2 65)');
    // id 是稳定端点标识（可含 GUID，UI 用它预选设置）；面向用户的文案绝不回显 GUID。
    expect(rec.mic?.id).toBe(hostMic.id);
    expect(rec.speaker?.id).toBe(hostSpk.id);
    for (const text of [
      rec.mic?.displayLabel,
      rec.mic?.reason,
      rec.speaker?.displayLabel,
      rec.speaker?.reason,
    ]) {
      expect(text ?? '').not.toContain('{HOST-');
      expect(text ?? '').not.toContain('{EC20-');
    }
  });

  it('默认端点是虚拟设备 ⇒ 跳过，选物理候选', () => {
    const virtual = dev({ guid: '{VIRTUAL-MIC}', name: 'Steam Streaming Microphone', isDefault: true });
    const rec = recommendEc20HostEndpoints([virtual, hostMic], [hostSpk], metadata());
    expect(rec.mic?.id).toBe(hostMic.id);
    expect(rec.mic?.reasonCode).toBe('only-candidate');
  });

  it('无可用物理候选 ⇒ 推荐为 null 且 warnings 说明原因（不猜、不回退 EC20）', () => {
    const rec = recommendEc20HostEndpoints(
      [ec20Mic, dev({ name: 'Voicemeeter Input' })],
      [ec20Spk],
      metadata(),
    );
    expect(rec.mic).toBeNull();
    expect(rec.speaker).toBeNull();
    expect(rec.warnings.join('\n')).toMatch(/麦克风/);
    expect(rec.warnings.join('\n')).toMatch(/EC20/);
    expect(rec.warnings.join('\n')).toMatch(/虚拟/);
  });

  it('推荐与通话链自动选择完全一致（默认/虚拟/多物理三种场景）', () => {
    const raw: WindowsAudioRegistryRaw = {
      usbContainers: {
        'USB\\VID_2C7C&PID_0125&MI_05\\6&ABC&0&5': EC20_CONTAINER,
      },
      swdContainers: {
        [`SWD\\MMDEVAPI\\{0.0.0.00000000}.${EC20_SPK_GUID}`]: EC20_CONTAINER,
        [`SWD\\MMDEVAPI\\{0.0.1.00000000}.${EC20_MIC_GUID}`]: EC20_CONTAINER,
      },
      swdFriendlyNames: {
        [`SWD\\MMDEVAPI\\{0.0.0.00000000}.${HOST_SPK_GUID}`]: '扬声器 (USB Headset)',
      },
    };
    const inputs = [
      ec20Mic,
      dev({ ...hostMic, isDefault: false }),
      dev({ guid: '{SECOND-MIC}', name: 'USB Headset Microphone', index: 1 }),
    ];
    const outputs = [ec20Spk, dev({ ...hostSpk, name: 'Steam Streaming Speakers' }), dev({
      guid: '{SECOND-SPK}',
      name: '扬声器 (USB Audio)',
      kind: 'output',
      index: 2,
    })];
    const meta: Ec20AudioEndpointMetadata = {
      ec20Guids: new Set([EC20_MIC_GUID, EC20_SPK_GUID]),
      friendlyNames: new Map([[HOST_SPK_GUID, '扬声器 (USB Headset)']]),
    };
    const rec = recommendEc20HostEndpoints(inputs, outputs, meta);
    const snapshot = buildRegistrySnapshot(raw, inputs, outputs);
    const plan = resolveEc20CallAudioPlan({
      atPnpId: 'USB\\VID_2C7C&PID_0125&MI_02\\6&ABC&0&2',
      snapshot,
      inputs,
      outputs,
    });
    expect(rec.mic?.id).toBe(plan.localMicDevice.id);
    expect(rec.speaker?.id).toBe(plan.localSpeakerDevice.id);
  });
});

/* ============================== 只读端口 ============================== */

describe('ec20AudioDevicesFromPort：只枚举、绝不开流', () => {
  it('按 kind 分入 inputs/outputs，只调用 listInputs/listOutputs，并附推荐', () => {
    let listInputs = 0;
    let listOutputs = 0;
    let openCalls = 0;
    const port = {
      listInputs: () => {
        listInputs += 1;
        return [ec20Mic, hostMic];
      },
      listOutputs: () => {
        listOutputs += 1;
        return [ec20Spk, hostSpk];
      },
      startInput: () => {
        openCalls += 1;
        throw new Error('ec20:audioDevices 不得开输入流');
      },
      startOutput: () => {
        openCalls += 1;
        throw new Error('ec20:audioDevices 不得开输出流');
      },
    } as never;

    const envelope = ec20AudioDevicesFromPort(port, metadata());
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) throw new Error(envelope.error);
    expect(envelope.inputs).toHaveLength(2);
    expect(envelope.outputs).toHaveLength(2);
    expect(envelope.inputs[0]).toMatchObject({ isEc20: true, hostSelectable: false });
    expect(envelope.inputs[1]).toMatchObject({ isEc20: false, hostSelectable: true });
    expect(envelope.recommendedMic).toMatchObject({ id: hostMic.id });
    expect(envelope.recommendedSpeaker).toMatchObject({ id: hostSpk.id });
    expect(envelope.registryAvailable).toBe(true);
    expect(envelope.warnings).toEqual([]);
    expect(listInputs).toBe(1);
    expect(listOutputs).toBe(1);
    expect(openCalls).toBe(0);
  });

  it('注册表不可用 ⇒ 仍枚举，但推荐为 null + warning + 无任何手动候选', () => {
    const envelope = ec20AudioDevicesFromPort(
      {
        listInputs: () => [ec20Mic, hostMic],
        listOutputs: () => [ec20Spk, hostSpk],
      } as never,
      { ec20Guids: new Set(), friendlyNames: new Map(), registryAvailable: false },
    );
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    expect(envelope.recommendedMic).toBeNull();
    expect(envelope.recommendedSpeaker).toBeNull();
    expect(envelope.registryAvailable).toBe(false);
    expect(envelope.warnings.join('\n')).toMatch(/注册表/);
    expect(envelope.warnings.join('\n')).toMatch(/EC20/);
    // 设备仍如实列出，不因元数据缺失而隐藏
    expect(envelope.inputs).toHaveLength(2);
    // 无法排除 EC20 ⇒ 手动候选也不可信（UI 必须据 hostSelectable=false 禁用）
    for (const view of [...envelope.inputs, ...envelope.outputs]) {
      expect(view.hostSelectable).toBe(false);
    }
  });

  it('metadata 省略 = 注册表不可用 ⇒ 信封与逐条 hostSelectable 口径一致', () => {
    const envelope = ec20AudioDevicesFromPort({
      listInputs: () => [hostMic],
      listOutputs: () => [hostSpk],
    } as never);
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    expect(envelope.registryAvailable).toBe(false);
    expect(envelope.inputs[0]?.hostSelectable).toBe(false);
    expect(envelope.outputs[0]?.hostSelectable).toBe(false);
    expect(envelope.warnings.join('\n')).toMatch(/手动选择同样无法验证/);
  });

  it('设备表读取抛错 → 失败信封（绝不回半份列表）', () => {
    const envelope = ec20AudioDevicesFromPort(
      {
        listInputs: () => {
          throw new Error('WASAPI enumerator failed');
        },
        listOutputs: () => [],
      } as never,
      metadata(),
    );
    expect(envelope.ok).toBe(false);
    if (envelope.ok) return;
    expect(envelope.error).toBe('WASAPI enumerator failed');
    expect(envelope.inputs).toEqual([]);
    expect(envelope.outputs).toEqual([]);
    expect(envelope.recommendedMic).toBeNull();
    expect(envelope.recommendedSpeaker).toBeNull();
  });
});

/* ============================== 生产入口 ============================== */

describe('listEc20AudioDevices：惰性适配 + 只读注册表注入，失败收敛不 reject', () => {
  it('端口 + 注册表都成功 → 富信封（isEc20/friendlyName/推荐）', async () => {
    const raw: WindowsAudioRegistryRaw = {
      usbContainers: { 'USB\\VID_2C7C&PID_0125&MI_05\\6&ABC&0&5': EC20_CONTAINER },
      swdContainers: {
        [`SWD\\MMDEVAPI\\{0.0.1.00000000}.${EC20_MIC_GUID}`]: EC20_CONTAINER,
        [`SWD\\MMDEVAPI\\{0.0.0.00000000}.${EC20_SPK_GUID}`]: EC20_CONTAINER,
      },
      swdFriendlyNames: {
        [`SWD\\MMDEVAPI\\{0.0.1.00000000}.${HOST_MIC_GUID}`]: '麦克风 (USB Headset)',
      },
    };
    const envelope = await listEc20AudioDevices(
      async () => ({
        listInputs: () => [ec20Mic, hostMic],
        listOutputs: () => [ec20Spk, hostSpk],
      }),
      async () => raw,
    );
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    expect(envelope.inputs.find((d) => d.id === ec20Mic.id)?.isEc20).toBe(true);
    expect(envelope.inputs.find((d) => d.id === hostMic.id)?.friendlyName).toBe(
      '麦克风 (USB Headset)',
    );
    expect(envelope.recommendedMic?.id).toBe(hostMic.id);
    expect(envelope.registryAvailable).toBe(true);
  });

  it('注册表读取失败 → ok:true 设备照列 + warning + 无推荐，绝不 reject', async () => {
    const envelope = await listEc20AudioDevices(
      async () => ({
        listInputs: () => [ec20Mic, hostMic],
        listOutputs: () => [ec20Spk, hostSpk],
      }),
      async () => {
        throw new Error('reg.exe failed (access denied)');
      },
    );
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    expect(envelope.registryAvailable).toBe(false);
    expect(envelope.recommendedMic).toBeNull();
    expect(envelope.recommendedSpeaker).toBeNull();
    for (const view of [...envelope.inputs, ...envelope.outputs]) {
      expect(view.hostSelectable).toBe(false);
    }
    expect(envelope.warnings.join('\n')).toContain('reg.exe failed');
  });

  it('端口工厂失败（decibri 原生模块缺失/枚举崩）→ 失败信封，绝不 reject', async () => {
    const envelope = await listEc20AudioDevices(async () => {
      throw new Error('decibri native binding missing');
    });
    expect(envelope.ok).toBe(false);
    if (envelope.ok) return;
    expect(envelope.error).toContain('decibri native binding missing');
    expect(envelope.inputs).toEqual([]);
    expect(envelope.outputs).toEqual([]);
    expect(envelope.recommendedMic).toBeNull();
  });

  it('源码不在模块顶层 import decibri（必须经 createDecibriAudioPort 惰性加载）', () => {
    const src = readSrc('src/ec20/audioDevices.ts');
    expect(src).not.toMatch(/from\s+['"]decibri['"]/);
    expect(src).not.toMatch(/import\(\s*['"]decibri['"]\s*\)/);
    expect(src).not.toMatch(/Microphone\.open|Speaker\.open/);
  });
});

/* ============================== 隐私 ============================== */

describe('隐私：不暴露完整 SIM/设备标识，GUID 不进推荐文案', () => {
  it('推荐 id 保留带 GUID 的稳定选择器；displayLabel/reason 绝不含 GUID', () => {
    const micGuid = '{A1B2C3D4-1111-2222-3333-444455556666}';
    const spkGuid = '{0F1E2D3C-AAAA-BBBB-CCCC-DDDDEEEEFFFF}';
    const mic = dev({
      id: `wasapi:{0.0.1.00000000}.${micGuid}`,
      guid: micGuid,
      name: '麦克风 (Jabra Evolve2 65)',
    });
    const spk = dev({
      id: `wasapi:{0.0.0.00000000}.${spkGuid}`,
      guid: spkGuid,
      name: '扬声器 (Jabra Evolve2 65)',
      kind: 'output',
    });
    const rec = recommendEc20HostEndpoints([mic], [spk], {
      ec20Guids: new Set(),
      friendlyNames: new Map(),
    });
    // 选择器 = 稳定 id（可含 GUID，settings 存这个）；展示文案不得回显 GUID。
    expect(rec.mic?.id).toBe(mic.id);
    expect(rec.speaker?.id).toBe(spk.id);
    expect(rec.mic?.id).toContain(micGuid);
    const texts: Array<[string, string]> = [
      [rec.mic?.displayLabel ?? '', micGuid],
      [rec.mic?.reason ?? '', micGuid],
      [rec.speaker?.displayLabel ?? '', spkGuid],
      [rec.speaker?.reason ?? '', spkGuid],
    ];
    for (const [text, guid] of texts) {
      expect(text).not.toContain(guid);
      expect(text.replace(/[{}]/g, '')).not.toContain(guid.replace(/[{}]/g, ''));
      expect(text).not.toMatch(/\{[0-9A-F-]{8,}\}/i);
      expect(text).not.toMatch(/wasapi:/i);
    }
  });

  it('信封 JSON 不含 IMEI/ICCID/IMSI 形态的完整标识', () => {
    const envelope = ec20AudioDevicesFromPort(
      { listInputs: () => [ec20Mic, hostMic], listOutputs: () => [ec20Spk, hostSpk] } as never,
      metadata(),
    );
    const wire = JSON.stringify(envelope);
    expect(wire).not.toMatch(/\b\d{15}\b/); // IMEI/IMSI 15 位
    expect(wire).not.toMatch(/\b89\d{18}\b/); // ICCID 20 位
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    for (const rec of [envelope.recommendedMic, envelope.recommendedSpeaker]) {
      if (!rec) continue;
      expect(rec.displayLabel).not.toMatch(/\{[0-9A-F-]{8,}\}/i);
      expect(rec.reason).not.toMatch(/\{[0-9A-F-]{8,}\}/i);
    }
  });
});

/* ============================== IPC 五层接线守卫 ============================== */

describe('ec20:audioDevices IPC 接线守卫（main/preload/types）', () => {
  it('A. main.js 注册 ec20:audioDevices，一行委派给唯一实现', () => {
    const main = readSrc('src/main.js');
    expect(main).toMatch(
      /import\s*\{[^}]*\blistEc20AudioDevices\b[^}]*\}\s*from\s*'\.\/ec20\/audioDevices'/,
    );
    expect(main).toMatch(
      /ipcMain\.handle\(\s*'ec20:audioDevices'\s*,\s*async\s*\(\s*\)\s*=>\s*listEc20AudioDevices\(\s*\)\s*\)/,
    );
  });

  it('B. preload.js 暴露 ec20AudioDevices 桥并指向 ec20:audioDevices', () => {
    const preload = readSrc('src/preload.js');
    expect(preload).toMatch(
      /ec20AudioDevices\s*:\s*\(\s*\)\s*=>\s*ipcRenderer\.invoke\(\s*'ec20:audioDevices'\s*\)/,
    );
  });

  it('C. types.d.ts 声明 ec20AudioDevices 且形状 type-only 转发自 src/ec20/audioDevices.ts', () => {
    const types = readSrc('src/types.d.ts');
    expect(types).toMatch(
      /import\s+type\s*\{[\s\S]*?\bEc20AudioDevicesEnvelope\b[\s\S]*?\}\s*from\s*'\.\/ec20\/audioDevices'/,
    );
    expect(types).toMatch(
      /\bec20AudioDevices\s*:\s*\(\s*\)\s*=>\s*Promise<_Ec20AudioDevicesEnvelope>/,
    );
    expect(types).toMatch(/type\s+Ec20AudioDeviceView\s*=\s*_Ec20AudioDeviceView/);
    expect(types).toMatch(/type\s+Ec20AudioRecommendation\s*=\s*_Ec20AudioRecommendation/);
  });

  it('D. main.js 的宿主端点选择是 getter：保存设置后下一次呼叫即生效（无需重连）', () => {
    const main = readSrc('src/main.js');
    expect(main).toMatch(
      /get\s+hostMic\s*\(\s*\)\s*\{\s*return\s+ec20HostAudioSelector\(\s*'ec20_host_mic'\s*\)/,
    );
    expect(main).toMatch(
      /get\s+hostSpeaker\s*\(\s*\)\s*\{\s*return\s+ec20HostAudioSelector\(\s*'ec20_host_speaker'\s*\)/,
    );
    expect(main).toContain('ec20_host_mic');
    expect(main).toContain('ec20_host_speaker');
  });
});