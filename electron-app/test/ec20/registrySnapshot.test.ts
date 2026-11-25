/**
 * EC20 P1-S3a Windows 音频注册表快照（严格 TDD：本文件先于实现编写并跑红）。
 *
 * endpointResolver 是纯函数，生产必须先拿到真实的 USB/SWD/MMDEVAPI 快照：
 *  - USB MI_05 实例键 → ContainerID；
 *  - SWD\MMDEVAPI 子键 → ContainerID；
 *  - decibri 枚举出的 WASAPI 端点（id/guid/flow）与上面两表合成 RegistrySnapshot。
 *
 * 本文件只测「reg query /s 文本 → 快照」的解析与注入式 exec（零真实注册表/进程）。
 */
import { describe, it, expect } from 'vitest';
import {
  Ec20AudioRegistryError,
  buildRegistrySnapshot,
  buildWindowsAudioRegistryRaw,
  parseRegQueryBlocks,
  readWindowsAudioRegistryRaw,
  swdFriendlyNamesByGuid,
  WINDOWS_SWD_MMDEVAPI_KEY,
  WINDOWS_USB_MI05_KEY,
} from '../../src/ec20/registrySnapshot';
import type { AudioDevice } from '../../src/ec20/audioBridge';

const USB_KEY = 'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Enum\\USB\\VID_2C7C&PID_0125&MI_05';
const SWD_KEY = 'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Enum\\SWD\\MMDEVAPI';
const A = '{CONTAINER-A}';
const B = '{CONTAINER-B}';
const RENDER = '{RENDER-GUID}';
const CAPTURE = '{CAPTURE-GUID}';

const USB_OUT = `
HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Enum\\USB\\VID_2C7C&PID_0125&MI_05\\6&ABC&0&5
    ContainerID    REG_SZ    ${A}

HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Enum\\USB\\VID_2C7C&PID_0125&MI_05\\6&DEF&0&5
    ContainerID    REG_SZ    ${B}
`;

const SWD_OUT = `
HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Enum\\SWD\\MMDEVAPI\\{0.0.1.00000000}.${RENDER}
    ContainerID    REG_SZ    ${A}

HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Enum\\SWD\\MMDEVAPI\\{0.0.1.00000000}.${CAPTURE}
    ContainerID    REG_SZ    ${A}
`;

const inputs: AudioDevice[] = [
  {
    id: `wasapi:{0.0.1.00000000}.${CAPTURE}`,
    guid: CAPTURE,
    name: 'Quectel EC20 Microphone',
    index: 1,
    kind: 'input',
    isDefault: true,
  },
  {
    id: 'alsa:hw:0',
    guid: null,
    name: 'non-wasapi',
    index: 2,
    kind: 'input',
    isDefault: false,
  },
];
const outputs: AudioDevice[] = [
  {
    id: `wasapi:{0.0.1.00000000}.${RENDER}`,
    guid: RENDER,
    name: 'Quectel EC20 Earphone',
    index: 3,
    kind: 'output',
    isDefault: true,
  },
];

describe('parseRegQueryBlocks：reg query /s 的块式输出', () => {
  it('每个键块带 ContainerID（大小写/空白宽容）', () => {
    const blocks = parseRegQueryBlocks(USB_OUT);
    expect(blocks).toHaveLength(2);
    expect(blocks[0].key.toUpperCase()).toContain('MI_05\\6&ABC&0&5');
    expect(blocks[0].values.ContainerID).toBe(A);
    expect(blocks[1].values.ContainerID).toBe(B);
  });

  it('空输出/无值键块不炸', () => {
    expect(parseRegQueryBlocks('')).toEqual([]);
    expect(parseRegQueryBlocks('HKEY_LOCAL_MACHINE\\X\n\n')).toEqual([{ key: 'HKEY_LOCAL_MACHINE\\X', values: {} }]);
  });
});

describe('buildWindowsAudioRegistryRaw：USB/SWD 两表', () => {
  it('只取 MI_05 实例键与 SWD 子键，键规范化', () => {
    const raw = buildWindowsAudioRegistryRaw(USB_OUT, SWD_OUT);
    expect(Object.keys(raw.usbContainers)).toHaveLength(2);
    expect(Object.values(raw.usbContainers).sort()).toEqual([A, B].sort());
    expect(Object.keys(raw.swdContainers)).toHaveLength(2);
    const keys = Object.keys(raw.swdContainers).map((k) => k.toUpperCase());
    expect(keys.some((k) => k.endsWith(`${RENDER}`.toUpperCase()))).toBe(true);
  });
});

describe('buildRegistrySnapshot：decibri 端点 + 注册表容器', () => {
  it('WASAPI 端点按 GUID 关联到 ContainerID；非 WASAPI（guid=null）跳过', () => {
    const raw = buildWindowsAudioRegistryRaw(USB_OUT, SWD_OUT);
    const snap = buildRegistrySnapshot(raw, inputs, outputs);
    expect(snap.wasapiEndpoints).toHaveLength(2);
    const render = snap.wasapiEndpoints.find((e) => e.flow === 'render');
    const capture = snap.wasapiEndpoints.find((e) => e.flow === 'capture');
    expect(render?.guid).toBe(RENDER);
    expect(render?.containerId).toBe(A);
    expect(render?.state).toBe('active');
    expect(capture?.guid).toBe(CAPTURE);
    expect(capture?.containerId).toBe(A);
    expect(snap.wasapiEndpoints.some((e) => e.guid === null)).toBe(false);
  });

  it('SWD 缺该 GUID 时 containerId 为空串（不会误匹配 EC20 容器）', () => {
    const raw = buildWindowsAudioRegistryRaw(USB_OUT, '');
    const snap = buildRegistrySnapshot(raw, inputs, outputs);
    expect(snap.wasapiEndpoints.every((e) => e.containerId === '')).toBe(true);
  });
});

/* ============================== 注册表友好名（只读） ============================== */

const NO_NAME = '{NO-NAME-GUID}';
const SWD_OUT_WITH_NAMES = `
HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Enum\\SWD\\MMDEVAPI\\{0.0.0.00000000}.${RENDER}
    ContainerID    REG_SZ    ${A}
    FriendlyName    REG_SZ    扬声器 (USB Audio)
    DeviceDesc    REG_SZ    @wdma_usb.inf,%usb\\class_01.devicedesc%;Speaker Device

HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Enum\\SWD\\MMDEVAPI\\{0.0.1.00000000}.${CAPTURE}
    ContainerID    REG_SZ    ${A}
    DeviceDesc    REG_SZ    @wdma_usb.inf,%usb\\class_01.devicedesc%;USB Audio Device

HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Enum\\SWD\\MMDEVAPI\\{0.0.1.00000000}.${NO_NAME}
    ContainerID    REG_SZ    ${B}
`;

describe('SWD FriendlyName/DeviceDesc：只读解析（无写入）', () => {
  it('FriendlyName 优先；间接 DeviceDesc 取分号后的可读段；无值键不编造', () => {
    const raw = buildWindowsAudioRegistryRaw(USB_OUT, SWD_OUT_WITH_NAMES);
    const names = Object.entries(raw.swdFriendlyNames ?? {});
    const byGuid = swdFriendlyNamesByGuid(raw);
    expect(byGuid.get(RENDER)).toBe('扬声器 (USB Audio)');
    expect(byGuid.get(CAPTURE)).toBe('USB Audio Device');
    expect(byGuid.has(NO_NAME)).toBe(false);
    // 键与 swdContainers 同口径（规范化、无 HKEY 前缀）
    expect(names.length).toBe(2);
    expect(names.every(([key]) => !key.startsWith('HKEY_'))).toBe(true);
  });

  it('buildRegistrySnapshot：注册表友好名进入 wasapiEndpoints，缺名回退 decibri 名', () => {
    const raw = buildWindowsAudioRegistryRaw(USB_OUT, SWD_OUT_WITH_NAMES);
    const withFallback = [
      ...inputs,
      {
        id: `wasapi:{0.0.1.00000000}.${NO_NAME}`,
        guid: NO_NAME,
        name: 'decibri 回退名',
        index: 9,
        kind: 'input' as const,
        isDefault: false,
      },
    ];
    const snap = buildRegistrySnapshot(raw, withFallback, outputs);
    expect(snap.wasapiEndpoints.find((e) => e.guid === RENDER)?.friendlyName).toBe(
      '扬声器 (USB Audio)',
    );
    expect(snap.wasapiEndpoints.find((e) => e.guid === CAPTURE)?.friendlyName).toBe(
      'USB Audio Device',
    );
    expect(snap.wasapiEndpoints.find((e) => e.guid === NO_NAME)?.friendlyName).toBe(
      'decibri 回退名',
    );
  });

  it('空/缺名值不产生友好名映射（不把空串当名称）', () => {
    const raw = buildWindowsAudioRegistryRaw(
      USB_OUT,
      `HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Enum\\SWD\\MMDEVAPI\\{0.0.1.0}.${RENDER}
    ContainerID    REG_SZ    ${A}
    FriendlyName    REG_SZ
    DeviceDesc    REG_SZ    `,
    );
    expect(swdFriendlyNamesByGuid(raw).has(RENDER)).toBe(false);
  });
});

describe('readWindowsAudioRegistryRaw：注入 exec，零真实注册表', () => {
  it('按固定键查询 /s，合并两份输出', async () => {
    const calls: Array<{ key: string; args: string[] }> = [];
    const raw = await readWindowsAudioRegistryRaw(async (key, args) => {
      calls.push({ key, args });
      if (key.includes('VID_2C7C&PID_0125&MI_05')) return USB_OUT;
      return SWD_OUT;
    });
    expect(calls.map((c) => c.key)).toEqual([WINDOWS_USB_MI05_KEY, WINDOWS_SWD_MMDEVAPI_KEY]);
    expect(calls.every((c) => c.args.includes('/s'))).toBe(true);
    expect(Object.values(raw.usbContainers).sort()).toEqual([A, B].sort());
    expect(Object.keys(raw.swdContainers)).toHaveLength(2);
  });

  it('reg 失败 ⇒ typed Ec20AudioRegistryError（调用方据此 fail closed）', async () => {
    await expect(
      readWindowsAudioRegistryRaw(async () => {
        throw new Error('reg.exe failed (access denied)');
      }),
    ).rejects.toBeInstanceOf(Ec20AudioRegistryError);
  });
});