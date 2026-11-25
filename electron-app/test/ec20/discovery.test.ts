/**
 * EC20 P1-S1 发现层契约（严格 TDD：本文件先于 src/ec20/discovery.ts 编写并跑红）。
 *
 * 钉死任务书 P1-S1 的发现面：
 *  - 只认 Quectel VID_2C7C + PID_0125 + MI_02 的 AT 口（按 pnpId 判定，
 *    不信 path / 不硬编码 COM 号）；
 *  - 0 个候选 = fail-loud 'not-found'（服务层映射为 absent，不是静默）；
 *  - ≥2 个候选 = fail-loud 'ambiguous'（多模块同时插入时不许瞎选一个）；
 *  - 每次发现都重新 list（COM 号变化后必须重新发现，绝不缓存路径）；
 *  - list 抛错收敛为 typed 'list-failed'；
 *  - 不 import / 不调用 adb（由 service 边界守卫另行钉死）。
 *
 * 零串口 / 零设备 / 零网络：listPorts 全部注入假件。
 */
import { describe, it, expect } from 'vitest';
import {
  EC20_AT_INTERFACE,
  EC20_PRODUCT_ID,
  QUECTEL_VENDOR_ID,
  Ec20DiscoveryError,
  discoverEc20AtPort,
  isEc20AtPort,
  selectEc20AtPort,
} from '../../src/ec20/discovery';
import type { SerialPortInfoLike } from '../../src/ec20/discovery';

/** 真实 Windows pnpId 形态（S3a 真机证据：MI_02 是 AT 口） */
const AT_PNP = 'USB\\VID_2C7C&PID_0125&MI_02\\6&2A3B4C5D&0&2';
const MI00_PNP = 'USB\\VID_2C7C&PID_0125&MI_00\\6&2A3B4C5D&0&0';
const MI01_PNP = 'USB\\VID_2C7C&PID_0125&MI_01\\6&2A3B4C5D&0&1';
const MI03_PNP = 'USB\\VID_2C7C&PID_0125&MI_03\\6&2A3B4C5D&0&3';
const FTDI_PNP = 'FTDIBUS\\VID_0403&PID_6001\\A50285BI';
const CP210X_PNP = 'USB\\VID_10C4&PID_EA60\\0001';

function port(path: string, pnpId?: string): SerialPortInfoLike {
  return { path, pnpId };
}

/** 取抛错对象上的 typed code（找不到就返回 null，避免测试静默通过） */
function errorCode(fn: () => unknown): string | null {
  try {
    fn();
  } catch (e) {
    return e instanceof Ec20DiscoveryError ? e.code : null;
  }
  return null;
}

describe('发现常量与单口判定', () => {
  it('VID/PID/MI 常量与真机证据一致（2026-11-23 S3a）', () => {
    expect(QUECTEL_VENDOR_ID).toBe('2C7C');
    expect(EC20_PRODUCT_ID).toBe('0125');
    expect(EC20_AT_INTERFACE).toBe('MI_02');
  });

  const cases: Array<{ name: string; info: SerialPortInfoLike; expected: boolean }> = [
    { name: 'AT 口 MI_02 → true', info: port('COM17', AT_PNP), expected: true },
    { name: '小写 pnpId 也匹配', info: port('COM18', AT_PNP.toLowerCase()), expected: true },
    { name: 'MI_00 诊断口 → false', info: port('COM10', MI00_PNP), expected: false },
    { name: 'MI_01 → false', info: port('COM11', MI01_PNP), expected: false },
    { name: 'MI_03 → false', info: port('COM12', MI03_PNP), expected: false },
    { name: '别的 USB 串口 → false', info: port('COM3', FTDI_PNP), expected: false },
    { name: 'CP210x → false', info: port('COM4', CP210X_PNP), expected: false },
    { name: '无 pnpId 的 COM 口 → false（不按 path 猜）', info: { path: 'COM17' }, expected: false },
    {
      name: '只有 vendorId/productId 无 pnpId → false（契约：按 pnpId 判定）',
      info: { path: 'COM17', vendorId: '2C7C', productId: '0125' },
      expected: false,
    },
    {
      name: 'MI_021 这类前缀不误判',
      info: port('COM19', 'USB\\VID_2C7C&PID_0125&MI_021\\6&2A3B4C5D&0&2'),
      expected: false,
    },
  ];

  it.each(cases)('$name', ({ info, expected }) => {
    expect(isEc20AtPort(info)).toBe(expected);
  });
});

describe('selectEc20AtPort：唯一选择 / fail-loud', () => {
  it('混合端口表中只挑 MI_02 AT 口', () => {
    const match = selectEc20AtPort([
      port('COM3', FTDI_PNP),
      port('COM10', MI00_PNP),
      port('COM17', AT_PNP),
      port('COM11', MI01_PNP),
      port('COM4', CP210X_PNP),
    ]);
    expect(match).toEqual({ path: 'COM17', pnpId: AT_PNP });
  });

  it('没有候选 → typed not-found（不是返回 null / 第一个口）', () => {
    expect(errorCode(() => selectEc20AtPort([port('COM3', FTDI_PNP), port('COM4', CP210X_PNP)]))).toBe(
      'not-found',
    );
  });

  it('空表 → typed not-found', () => {
    expect(errorCode(() => selectEc20AtPort([]))).toBe('not-found');
  });

  it('两个 MI_02 → typed ambiguous，错误消息列出全部候选口', () => {
    let err: Ec20DiscoveryError | null = null;
    try {
      selectEc20AtPort([port('COM17', AT_PNP), port('COM18', AT_PNP)]);
    } catch (e) {
      err = e as Ec20DiscoveryError;
    }
    expect(err).toBeInstanceOf(Ec20DiscoveryError);
    expect(err!.code).toBe('ambiguous');
    expect(err!.message).toContain('COM17');
    expect(err!.message).toContain('COM18');
  });

  it('同 path 重复条目仍算歧义（不靠 path 去重掩盖多模块）', () => {
    expect(errorCode(() => selectEc20AtPort([port('COM17', AT_PNP), port('COM17', AT_PNP)]))).toBe(
      'ambiguous',
    );
  });
});

describe('discoverEc20AtPort：每次重新枚举（COM 变化重新发现）', () => {
  it('连续两次发现返回各自表里的当前 COM 号，绝不缓存', async () => {
    const tables: SerialPortInfoLike[][] = [
      [port('COM17', AT_PNP)],
      [port('COM23', AT_PNP)],
    ];
    let calls = 0;
    const listPorts = async () => tables[calls++];

    const first = await discoverEc20AtPort(listPorts);
    const second = await discoverEc20AtPort(listPorts);
    expect(calls).toBe(2);
    expect(first.path).toBe('COM17');
    expect(second.path).toBe('COM23');
  });

  it('list 抛错 → typed list-failed（原始错误进 message 供诊断）', async () => {
    const err = (await discoverEc20AtPort(async () => {
      throw new Error('Access denied to serial enumeration');
    }).catch((e) => e as Ec20DiscoveryError)) as Ec20DiscoveryError;
    expect(err).toBeInstanceOf(Ec20DiscoveryError);
    expect(err.code).toBe('list-failed');
    expect(err.message).toContain('Access denied');
  });

  it('list 返回空表 → not-found（缺席是正常状态但不许静默成 undefined）', async () => {
    const err = (await discoverEc20AtPort(async () => []).catch(
      (e) => e as Ec20DiscoveryError,
    )) as Ec20DiscoveryError;
    expect(err).toBeInstanceOf(Ec20DiscoveryError);
    expect(err.code).toBe('not-found');
  });
});