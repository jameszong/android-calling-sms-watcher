/**
 * EC20 Windows 音频端点全链路集成测试（2026-11-24 生产事故回归）。
 *
 * 事故形态：硬件/注册表健康（AT 口 MI_02 与音频口 MI_05 同 ContainerID，
 * SWD 有 active 的 render+capture 端点），但应用永远报
 * `no-audio-interface`。根因是两段代码各自测试、从未拼在一起跑：
 *  - registrySnapshot.buildWindowsAudioRegistryRaw 保留 `reg query /s` 的完整键
 *    （`HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Enum\USB\...`）；
 *  - endpointResolver 用 AT pnpId 推导出的短形式 `USB\VID...&MI_05\<inst>`
 *    做 startsWith。
 * 两条口径不一致 ⇒ underBase 恒空。本文件用**真实的 `reg query /s` 输出形状**
 * （取自 D:\tmp\ec20-audio-registry-2026-11-24.raw.json，含无值子键）串起
 * buildWindowsAudioRegistryRaw → buildRegistrySnapshot → resolveEc20AudioEndpoint，
 * 钉住「数据形态必须与消费方口径一致」这一跨模块契约。
 */
import { describe, it, expect } from 'vitest';
import {
  buildRegistrySnapshot,
  buildWindowsAudioRegistryRaw,
} from '../../src/ec20/registrySnapshot';
import { resolveEc20AudioEndpoint } from '../../src/ec20/endpointResolver';
import type { AudioDevice } from '../../src/ec20/audioBridge';

/** 生产事故里真正拨号失败的 AT 口（COM17，父实例 8&3a928fb1）。 */
const AT_PNPID = 'USB\\VID_2C7C&PID_0125&MI_02\\8&3A928FB1&0&0002';
const ACTIVE_AUDIO_PNPID = 'USB\\VID_2C7C&PID_0125&MI_05\\8&3A928FB1&0&0005';
const STALE_AUDIO_PNPID = 'USB\\VID_2C7C&PID_0125&MI_05\\7&35313711&0&0005';

const ACTIVE_CONTAINER = '{c6abd090-e6df-11f1-b93d-00f48dcd0934}';
const STALE_CONTAINER = '{74ce7662-d0db-11f1-b93c-00f48dcd0934}';
const ACTIVE_RENDER = '{9fa572d5-ab99-4123-8f67-0c17f82b98b7}';
const ACTIVE_CAPTURE = '{38d68d2a-cffe-4cd8-a33c-588b18a67b8f}';
const STALE_RENDER = '{ce3ede5e-2dc7-4f98-8ce0-91700f5b8640}';
const STALE_CAPTURE = '{cd836a47-ba8b-4628-9ad6-64544cdb7c74}';

/**
 * 真实 USB MI_05 查询输出：两台模块（stale 7&35313711 / 在场 8&3a928fb1），
 * 以及 reg /s 必然带出的 `Device Parameters` / `Properties` 无 ContainerID 子键。
 */
const USB_OUT = String.raw`
HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Enum\USB\VID_2C7C&PID_0125&MI_05\7&35313711&0&0005
    DeviceDesc    REG_SZ    @wdma_usb.inf,%usb\class_01.devicedesc%;USB Audio Device
    LocationInformation    REG_SZ    0005.0000.0003.004.000.000.000.000.000
    Capabilities    REG_DWORD    0xa0
    Address    REG_DWORD    0x9
    ContainerID    REG_SZ    ${STALE_CONTAINER}
    HardwareID    REG_MULTI_SZ    USB\VID_2C7C&PID_0125&REV_0318&MI_05\0USB\VID_2C7C&PID_0125&MI_05
    ClassGUID    REG_SZ    {4d36e96c-e325-11ce-bfc1-08002be10318}
    Service    REG_SZ    usbaudio
    FriendlyName    REG_SZ    AC Interface
    ConfigFlags    REG_DWORD    0x0

HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Enum\USB\VID_2C7C&PID_0125&MI_05\7&35313711&0&0005\Device Parameters
    VendorRevision    REG_DWORD    0x0
    RevisionId    REG_DWORD    0x318
    ExtPropDescSemaphore    REG_DWORD    0x1

HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Enum\USB\VID_2C7C&PID_0125&MI_05\7&35313711&0&0005\Device Parameters\e5b3b5ac-9725-4f78-963f-03dfb1d828c7

HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Enum\USB\VID_2C7C&PID_0125&MI_05\7&35313711&0&0005\Properties

HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Enum\USB\VID_2C7C&PID_0125&MI_05\8&3a928fb1&0&0005
    DeviceDesc    REG_SZ    @wdma_usb.inf,%usb\class_01.devicedesc%;USB Audio Device
    LocationInformation    REG_SZ    0005.0000.0003.002.001.000.000.000.000
    Capabilities    REG_DWORD    0xa0
    Address    REG_DWORD    0x6
    ContainerID    REG_SZ    ${ACTIVE_CONTAINER}
    HardwareID    REG_MULTI_SZ    USB\VID_2C7C&PID_0125&REV_0318&MI_05\0USB\VID_2C7C&PID_0125&MI_05
    ClassGUID    REG_SZ    {4d36e96c-e325-11ce-bfc1-08002be10318}
    Service    REG_SZ    usbaudio
    FriendlyName    REG_SZ    AC Interface
    ConfigFlags    REG_DWORD    0x0

HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Enum\USB\VID_2C7C&PID_0125&MI_05\8&3a928fb1&0&0005\Device Parameters
    VendorRevision    REG_DWORD    0x0
    RevisionId    REG_DWORD    0x318
    ExtPropDescSemaphore    REG_DWORD    0x1

HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Enum\USB\VID_2C7C&PID_0125&MI_05\8&3a928fb1&0&0005\Device Parameters\e5b3b5ac-9725-4f78-963f-03dfb1d828c7

HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Enum\USB\VID_2C7C&PID_0125&MI_05\8&3a928fb1&0&0005\Properties
`;

/** 真实 SWD\MMDEVAPI 输出：两台模块的端点 + 系统端点 + 无值 Properties 子键。 */
const SWD_OUT = String.raw`
HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Enum\SWD\MMDEVAPI\MicrosoftGSWavetableSynth
    ContainerID    REG_SZ    {00000000-0000-0000-ffff-ffffffffffff}
HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Enum\SWD\MMDEVAPI\MicrosoftGSWavetableSynth\Properties
HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Enum\SWD\MMDEVAPI\{0.0.0.00000000}.${ACTIVE_RENDER}
    ContainerID    REG_SZ    ${ACTIVE_CONTAINER}
    FriendlyName    REG_SZ    扬声器 (2- AC Interface)
HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Enum\SWD\MMDEVAPI\{0.0.0.00000000}.${ACTIVE_RENDER}\Properties
HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Enum\SWD\MMDEVAPI\{0.0.0.00000000}.${STALE_RENDER}
    ContainerID    REG_SZ    ${STALE_CONTAINER}
    FriendlyName    REG_SZ    扬声器 (AC Interface)
HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Enum\SWD\MMDEVAPI\{0.0.0.00000000}.${STALE_RENDER}\Properties
HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Enum\SWD\MMDEVAPI\{0.0.1.00000000}.${ACTIVE_CAPTURE}
    ContainerID    REG_SZ    ${ACTIVE_CONTAINER}
    FriendlyName    REG_SZ    麦克风 (2- AC Interface)
HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Enum\SWD\MMDEVAPI\{0.0.1.00000000}.${ACTIVE_CAPTURE}\Properties
HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Enum\SWD\MMDEVAPI\{0.0.1.00000000}.${STALE_CAPTURE}
    ContainerID    REG_SZ    ${STALE_CONTAINER}
    FriendlyName    REG_SZ    麦克风 (AC Interface)
HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Enum\SWD\MMDEVAPI\{0.0.1.00000000}.${STALE_CAPTURE}\Properties
`;

/** decibri 的 WASAPI 枚举（真实机器上同型号两台模块的端点会同时出现）。 */
const inputs: AudioDevice[] = [
  {
    id: `wasapi:{0.0.1.00000000}.${ACTIVE_CAPTURE}`,
    guid: ACTIVE_CAPTURE,
    name: '麦克风 (2- AC Interface)',
    index: 1,
    kind: 'input',
    isDefault: false,
  },
  {
    id: `wasapi:{0.0.1.00000000}.${STALE_CAPTURE}`,
    guid: STALE_CAPTURE,
    name: '麦克风 (AC Interface)',
    index: 2,
    kind: 'input',
    isDefault: false,
  },
  {
    id: 'wasapi:default-input-without-guid',
    guid: null,
    name: '系统默认输入（非 WASAPI 形态）',
    index: 3,
    kind: 'input',
    isDefault: true,
  },
];

const outputs: AudioDevice[] = [
  {
    id: `wasapi:{0.0.0.00000000}.${ACTIVE_RENDER}`,
    guid: ACTIVE_RENDER,
    name: '扬声器 (2- AC Interface)',
    index: 4,
    kind: 'output',
    isDefault: false,
  },
  {
    id: `wasapi:{0.0.0.00000000}.${STALE_RENDER}`,
    guid: STALE_RENDER,
    name: '扬声器 (AC Interface)',
    index: 5,
    kind: 'output',
    isDefault: false,
  },
];

function snapshotFromRealRegOutput() {
  const raw = buildWindowsAudioRegistryRaw(USB_OUT, SWD_OUT);
  return { raw, snapshot: buildRegistrySnapshot(raw, inputs, outputs) };
}

describe('真实 reg 输出全链路：buildWindowsAudioRegistryRaw → buildRegistrySnapshot → resolveEc20AudioEndpoint', () => {
  it('usbContainers 键归一为 AT pnpId 同口径的短形式（剥 HKEY...\\Enum\\ 前缀）', () => {
    const { raw } = snapshotFromRealRegOutput();
    expect(Object.keys(raw.usbContainers).sort()).toEqual(
      [ACTIVE_AUDIO_PNPID, STALE_AUDIO_PNPID].sort(),
    );
    // SWD 键同样剥前缀，但尾部 GUID 原样保留（containerForGuid 的 suffix 匹配不受影响）
    expect(
      Object.keys(raw.swdContainers).some((k) =>
        k.endsWith(`{0.0.1.00000000}.${ACTIVE_CAPTURE}`.toUpperCase()),
      ),
    ).toBe(true);
  });

  it('生产事故原样复现：两台 MI_05（active/stale）按父实例前缀选中在场模块，render+capture 都解析', () => {
    const { snapshot } = snapshotFromRealRegOutput();
    const r = resolveEc20AudioEndpoint({ atPnpId: AT_PNPID, snapshot });
    expect(r.status).toBe('resolved');
    if (r.status === 'resolved') {
      expect(r.audioPnpId).toBe(ACTIVE_AUDIO_PNPID);
      expect(r.audioPnpId).not.toBe(STALE_AUDIO_PNPID);
      // resolver 契约：containerId 以 normGuid 大写形式返回
      expect(r.containerId).toBe(ACTIVE_CONTAINER.toUpperCase());
      expect(r.renderGuid).toBe(ACTIVE_RENDER);
      expect(r.captureGuid).toBe(ACTIVE_CAPTURE);
    }
  });

  it('全路径 / 短形式两种键口径都能被 resolver 消费（不会因前缀消失而回归）', () => {
    const { snapshot } = snapshotFromRealRegOutput();
    // 模拟旧快照（调用方手工构造的短形式）与生产快照（reg 全路径归一后）等价
    const legacyShort = {
      ...snapshot,
      usbContainers: {
        [ACTIVE_AUDIO_PNPID]: ACTIVE_CONTAINER,
        [STALE_AUDIO_PNPID]: STALE_CONTAINER,
      },
    };
    const a = resolveEc20AudioEndpoint({ atPnpId: AT_PNPID, snapshot });
    const b = resolveEc20AudioEndpoint({ atPnpId: AT_PNPID, snapshot: legacyShort });
    expect(a).toEqual(b);
  });
});