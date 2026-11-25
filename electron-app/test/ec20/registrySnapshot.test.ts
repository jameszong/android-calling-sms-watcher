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
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import {
  Ec20AudioRegistryError,
  buildRegistrySnapshot,
  buildWindowsAudioRegistryRaw,
  decodeRegStdout,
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

/* ============== reg.exe 输出编码（中文 Windows GBK 乱码回归 2026-11-25） ============== */

/**
 * 生产缺陷：中文 Windows 上 `reg query` 走 ANSI/OEM 代码页（CP936/GBK）输出，
 * 旧实现以 `encoding:'utf8'` 读 stdout ⇒ 「内部 AUX」在设置面显示为替换字符。
 * 解码契约：严格 UTF-8 → GB18030 → 宽容 UTF-8，任何字节都不许抛。
 */
const GBK_INTERNAL_AUX = Uint8Array.from([0xc4, 0xda, 0xb2, 0xbf, 0x20, 0x41, 0x55, 0x58]);

describe('decodeRegStdout：reg.exe 原始字节 → 字符串（表驱动）', () => {
  it.each([
    {
      name: 'GBK/CP936 中文（中文 Windows 的真实输出：内部 AUX）',
      bytes: GBK_INTERNAL_AUX,
      expected: '内部 AUX',
    },
    {
      name: 'UTF-8 中文（65001 / UTF-8 beta 系统）',
      bytes: new TextEncoder().encode('内部 AUX'),
      expected: '内部 AUX',
    },
    {
      name: '纯 ASCII（两种代码页下都按 UTF-8 通过）',
      bytes: Uint8Array.from(Buffer.from('FriendlyName    REG_SZ    Speakers\r\n', 'ascii')),
      expected: 'FriendlyName    REG_SZ    Speakers\r\n',
    },
    {
      name: 'ASCII + GBK 混排（reg query /s 的真实形态）',
      bytes: Uint8Array.from([
        ...Buffer.from('FriendlyName    REG_SZ    ', 'ascii'),
        ...GBK_INTERNAL_AUX,
        ...Buffer.from('\r\n', 'ascii'),
      ]),
      expected: 'FriendlyName    REG_SZ    内部 AUX\r\n',
    },
    {
      name: '空输出',
      bytes: new Uint8Array(0),
      expected: '',
    },
    {
      name: '非法字节不抛（宽容替换而非异常）',
      bytes: Uint8Array.from([0xff, 0x41]),
      expected: '\uFFFDA',
    },
  ])('$name', ({ bytes, expected }) => {
    expect(decodeRegStdout(bytes)).toBe(expected);
  });

  it('运行环境缺 gb18030 解码器时不抛（最后一次兜底宽容 UTF-8）', () => {
    const RealTextDecoder = globalThis.TextDecoder;
    class Gb18030UnavailableTextDecoder extends RealTextDecoder {
      constructor(label?: string, options?: TextDecoderOptions) {
        if (String(label ?? '').toLowerCase() === 'gb18030') {
          throw new RangeError(`unsupported encoding: ${label}`);
        }
        super(label ?? 'utf-8', options);
      }
    }
    vi.stubGlobal('TextDecoder', Gb18030UnavailableTextDecoder);
    try {
      const out = decodeRegStdout(GBK_INTERNAL_AUX);
      expect(typeof out).toBe('string');
      expect(out).toContain('\uFFFD');
      expect(out).toContain(' AUX');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('defaultExecReg：必须取原始字节再解码（防回退到 encoding:utf8）', () => {
  it('源码以 encoding:buffer 捕获 stdout，并在返回前经 decodeRegStdout 解码', () => {
    const source = readFileSync(
      new URL('../../src/ec20/registrySnapshot.ts', import.meta.url),
      'utf8',
    );
    const start = source.indexOf('const defaultExecReg');
    expect(start).toBeGreaterThan(-1);
    const end = source.indexOf('\n};', start);
    expect(end).toBeGreaterThan(start);
    const body = source.slice(start, end);
    expect(body).toContain("encoding: 'buffer'");
    expect(body).toContain('decodeRegStdout(');
    expect(body).not.toContain("encoding: 'utf8'");
  });
});

describe('解码后的中文经注入 exec 进入快照（不再二次损坏）', () => {
  const SWD_OUT_CN = `
HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Enum\\SWD\\MMDEVAPI\\{0.0.1.00000000}.${CAPTURE}
    ContainerID    REG_SZ    ${A}
    FriendlyName    REG_SZ    内部 AUX
`;

  it('buildWindowsAudioRegistryRaw 直接解析中文输出原样保留', () => {
    const raw = buildWindowsAudioRegistryRaw(USB_OUT, SWD_OUT_CN);
    expect(raw.swdFriendlyNames?.[Object.keys(raw.swdFriendlyNames ?? {})[0]]).toBe('内部 AUX');
    expect(swdFriendlyNamesByGuid(raw).get(CAPTURE)).toBe('内部 AUX');
  });

  it('readWindowsAudioRegistryRaw + 假 ExecRegFn（已解码中文）→ swdFriendlyNames 原样保留', async () => {
    const raw = await readWindowsAudioRegistryRaw(async (key) =>
      key.includes('VID_2C7C&PID_0125&MI_05') ? USB_OUT : SWD_OUT_CN,
    );
    expect(Object.values(raw.swdFriendlyNames ?? {})).toContain('内部 AUX');
    expect(swdFriendlyNamesByGuid(raw).get(CAPTURE)).toBe('内部 AUX');
  });
});