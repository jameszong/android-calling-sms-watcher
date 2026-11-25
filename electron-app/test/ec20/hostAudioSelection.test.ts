/**
 * EC20 宿主音频端点自动选择（2026-11-25，严格 TDD：本文件先于实现编写并跑红）。
 *
 * 背景：EC20 硬件没有 AUX，宿主侧只能用本机声卡。系统默认端点若正是 EC20 的
 * UAC 端点或虚拟声卡（Steam/VB-Audio/Voicemeeter/NVIDIA Broadcast…），依赖默认
 * 会把声音接错（回环/无声）。因此自动规则必须是：
 *  - EC20 UAC 端点**永远不是候选**；
 *  - 虚拟设备不参与自动推荐；
 *  - 物理默认端点优先（非 EC20、非虚拟）；
 *  - 否则按确定性评分选一个物理候选（不再因「多个候选」失败）；
 *  - 只有**没有任何可用的非 EC20 物理候选**时才 fail loud；
 *  - 显式 selector 保持既有门禁：拒绝 default / 仅显示名 / EC20；
 *  - 通话链与设置/测试面共用本模块（单一出处）。
 */
import { describe, it, expect } from 'vitest';
import type { AudioDevice } from '../../src/ec20/audioBridge';
import {
  hostDeviceDisplayLabel,
  isVirtualAudioDevice,
  resolveHostSelection,
  selectAutoHostDevice,
} from '../../src/ec20/hostAudioSelection';

const EC20_MIC = '{EC20-MIC-GUID}';
const EC20_SPK = '{EC20-SPK-GUID}';
const HOST_MIC = '{HOST-MIC-GUID}';
const HOST_SPK = '{HOST-SPK-GUID}';

function device(
  guid: string | null,
  kind: 'input' | 'output',
  over: Partial<AudioDevice> = {},
): AudioDevice {
  return {
    id: guid ? `wasapi:{0.0.1.00000000}.${guid}` : 'raw-device',
    guid,
    name: `${kind}-${guid ?? 'null'}`,
    index: 1,
    kind,
    isDefault: false,
    ...over,
  };
}

const ec20Mic = device(EC20_MIC, 'input', { isDefault: false });
const ec20Spk = device(EC20_SPK, 'output', { isDefault: false });
const headsetMic = device(HOST_MIC, 'input');
const headsetSpk = device(HOST_SPK, 'output');

const EC20_GUIDS = new Set([EC20_MIC, EC20_SPK]);

/* ============================== 虚拟设备启发式 ============================== */

describe('isVirtualAudioDevice：保守虚拟声卡判定', () => {
  const cases: Array<[string, boolean]> = [
    ['Steam Streaming Speakers', true],
    ['Steam Streaming Microphone', true],
    ['CABLE Input (VB-Audio Virtual Cable)', true],
    ['CABLE Output (VB-Audio Virtual Cable)', true],
    ['Voicemeeter Input', true],
    ['VoiceMeeter Aux Output', true],
    ['NVIDIA Broadcast', true],
    ['Stereo Mix (Realtek(R) Audio)', true],
    ['Microphone (Realtek(R) Audio)', false],
    ['Headset Earphone (Jabra Evolve2 65)', false],
    ['扬声器 (Realtek USB Audio)', false],
    ['耳机麦克风 (USB Audio Device)', false],
  ];

  for (const [name, expected] of cases) {
    it(`${name} → ${expected ? '虚拟' : '物理'}`, () => {
      expect(isVirtualAudioDevice(device(HOST_MIC, 'input', { name }))).toBe(expected);
    });
  }

  it('注册表友好名同样参与判定（decibri 名中性但 FriendlyName 是虚拟产品）', () => {
    const d = device(HOST_MIC, 'input', { name: '输入设备 2' });
    const names = new Map([[HOST_MIC, 'Steam Streaming Microphone']]);
    expect(isVirtualAudioDevice(d, names)).toBe(true);
  });
});

/* ============================== 自动选择 ============================== */

describe('selectAutoHostDevice：物理默认优先，其次确定性评分', () => {
  it('系统默认是非 EC20、非虚拟设备 ⇒ 直接选默认（即使另一个候选叫 Headset）', () => {
    const r = selectAutoHostDevice({
      devices: [
        device(HOST_MIC, 'input', { name: '整机麦克风', isDefault: true }),
        device('{HEADSET-MIC}', 'input', { name: 'USB Headset Microphone' }),
        ec20Mic,
      ],
      kind: 'input',
      ec20Guids: EC20_GUIDS,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.device.guid).toBe(HOST_MIC);
    expect(r.reasonCode).toBe('system-default');
    expect(r.origin).toBe('auto');
  });

  it('系统默认是 EC20 自身 UAC ⇒ 排除默认，选物理候选', () => {
    const r = selectAutoHostDevice({
      devices: [device(EC20_MIC, 'input', { isDefault: true }), headsetMic],
      kind: 'input',
      ec20Guids: EC20_GUIDS,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.device.guid).toBe(HOST_MIC);
    expect(r.reasonCode).toBe('only-candidate');
  });

  it('系统默认是虚拟设备 ⇒ 跳过默认，选物理候选', () => {
    const r = selectAutoHostDevice({
      devices: [
        device('{VIRTUAL-MIC}', 'input', { name: 'Steam Streaming Microphone', isDefault: true }),
        headsetMic,
      ],
      kind: 'input',
      ec20Guids: EC20_GUIDS,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.device.guid).toBe(HOST_MIC);
    expect(r.reasonCode).toBe('only-candidate');
  });

  it('多个物理候选：名称匹配耳机的得分更高（不再 ambiguous）', () => {
    const r = selectAutoHostDevice({
      devices: [
        device('{GENERIC-MIC}', 'input', { name: 'USB Microphone', index: 1 }),
        device(HOST_MIC, 'input', { name: 'USB Headset Microphone', index: 9 }),
      ],
      kind: 'input',
      ec20Guids: EC20_GUIDS,
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.device.guid).toBe(HOST_MIC);
    expect(r.reasonCode).toBe('headset-name');
  });

  it('同分候选按 index 升序，再按 id 字典序（完全确定性）', () => {
    const byIndex = selectAutoHostDevice({
      devices: [
        device('{LATE}', 'input', { name: 'USB Microphone', index: 5 }),
        device('{EARLY}', 'input', { name: 'USB Audio', index: 2 }),
      ],
      kind: 'input',
      ec20Guids: EC20_GUIDS,
    });
    expect(byIndex.ok).toBe(true);
    if (byIndex.ok) expect(byIndex.device.guid).toBe('{EARLY}');

    const sameIndex = selectAutoHostDevice({
      devices: [
        device(null, 'input', { id: 'id-b', name: 'USB Microphone', index: 3 }),
        device(null, 'input', { id: 'id-a', name: 'USB Audio', index: 3 }),
      ],
      kind: 'input',
      ec20Guids: EC20_GUIDS,
    });
    expect(sameIndex.ok).toBe(true);
    if (sameIndex.ok) expect(sameIndex.device.id).toBe('id-a');
  });

  it('EC20 UAC 永远不是候选（即便它是唯一「物理」设备）', () => {
    const r = selectAutoHostDevice({
      devices: [ec20Mic, device(HOST_MIC, 'input', { name: 'CABLE Input (VB-Audio)' })],
      kind: 'input',
      ec20Guids: EC20_GUIDS,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('missing');
    expect(r.message).toMatch(/EC20/);
  });

  it('没有任何非 EC20 可用的物理候选 ⇒ fail loud（不猜、不回退 EC20/虚拟）', () => {
    const r = selectAutoHostDevice({
      devices: [
        ec20Mic,
        device('{VIRTUAL-MIC}', 'input', { name: 'Voicemeeter Input' }),
      ],
      kind: 'input',
      ec20Guids: EC20_GUIDS,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe('missing');
    expect(r.message).toMatch(/EC20/);
    expect(r.message).toMatch(/虚拟/);
  });
});

/* ============================== 显式选择 ============================== */

describe('resolveHostSelection：显式 selector 保持既有门禁', () => {
  const devices = [
    headsetMic,
    device('{SECOND-MIC}', 'input', { name: 'USB Microphone' }),
    ec20Mic,
  ];

  it('显式 id 优先于自动默认（用户选择永远第一）', () => {
    const withDefault = [device(HOST_MIC, 'input', { isDefault: true }), devices[1], ec20Mic];
    const r = resolveHostSelection({
      devices: withDefault,
      kind: 'input',
      ec20Guids: EC20_GUIDS,
      selector: { kind: 'id', id: withDefault[1].id },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.device.id).toBe(withDefault[1].id);
    expect(r.origin).toBe('explicit');
    expect(r.reasonCode).toBe('explicit');
  });

  it('default / 仅显示名 / EC20 一律拒绝', () => {
    const asDefault = resolveHostSelection({
      devices,
      kind: 'input',
      ec20Guids: EC20_GUIDS,
      selector: { kind: 'default' },
    });
    expect(asDefault.ok).toBe(false);
    if (!asDefault.ok) expect(asDefault.reason).toBe('default');

    const labelOnly = resolveHostSelection({
      devices,
      kind: 'input',
      ec20Guids: EC20_GUIDS,
      selector: { label: 'USB Headset Microphone' } as never,
    });
    expect(labelOnly.ok).toBe(false);
    if (!labelOnly.ok) expect(labelOnly.reason).toBe('label-only');

    const ec20 = resolveHostSelection({
      devices,
      kind: 'input',
      ec20Guids: EC20_GUIDS,
      selector: { kind: 'guid', guid: EC20_MIC },
    });
    expect(ec20.ok).toBe(false);
    if (!ec20.ok) expect(ec20.reason).toBe('ec20');
  });

  it('未知 id ⇒ missing；同 GUID 多匹配 ⇒ ambiguous', () => {
    const missing = resolveHostSelection({
      devices,
      kind: 'input',
      ec20Guids: EC20_GUIDS,
      selector: { kind: 'id', id: 'nope' },
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toBe('missing');

    const dup = [...devices, device(HOST_MIC, 'input')];
    const ambiguous = resolveHostSelection({
      devices: dup,
      kind: 'input',
      ec20Guids: EC20_GUIDS,
      selector: { kind: 'guid', guid: HOST_MIC },
    });
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) expect(ambiguous.reason).toBe('ambiguous');
  });

  it('selector 为 null/undefined = 自动选择', () => {
    for (const selector of [null, undefined] as const) {
      const r = resolveHostSelection({
        devices: [ec20Mic, headsetMic],
        kind: 'input',
        ec20Guids: EC20_GUIDS,
        selector,
      });
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.device.guid).toBe(HOST_MIC);
    }
  });
});

/* ============================== 显示名 ============================== */

describe('hostDeviceDisplayLabel：UI 友好名（注册表优先，绝不回退 id/GUID）', () => {
  it('注册表 FriendlyName 优先，GUID 大小写/花括号宽容', () => {
    const names = new Map([['HOST-MIC-GUID', '麦克风 (Jabra Evolve2 65)']]);
    const d = device(HOST_MIC, 'input', { name: '输入设备 2' });
    expect(hostDeviceDisplayLabel(d, names)).toBe('麦克风 (Jabra Evolve2 65)');
    const braced = new Map([[HOST_MIC, '麦克风 (Jabra Evolve2 65)']]);
    expect(hostDeviceDisplayLabel(d, braced)).toBe('麦克风 (Jabra Evolve2 65)');
  });

  it('注册表缺名时回退 decibri 名', () => {
    expect(hostDeviceDisplayLabel(headsetMic, new Map())).toBe(headsetMic.name);
  });

  it('两者都为空时用中性文案，绝不把 id/GUID 当显示名', () => {
    const d = device(HOST_MIC, 'input', { name: '' });
    const label = hostDeviceDisplayLabel(d);
    expect(label).toBe('未命名音频设备');
    expect(label).not.toContain('{');
    expect(label).not.toContain('wasapi');
  });
});

/* ============================== 隐私边界 ============================== */

describe('选择结果隐私边界：id 可含 GUID，displayLabel/reason 不含 GUID', () => {
  const guid = '{A1B2C3D4-1111-2222-3333-444455556666}';
  const mic = device(guid, 'input', { name: '麦克风 (Jabra Evolve2 65)' });

  it('自动/显式选择：稳定 id 保留 GUID，展示文案零 GUID', () => {
    for (const selector of [null, { kind: 'id' as const, id: mic.id }]) {
      const r = resolveHostSelection({
        devices: [mic],
        kind: 'input',
        ec20Guids: new Set<string>(),
        selector,
      });
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      // 选择器必须可定位到稳定端点（id 含 GUID 是设计，不是泄漏）。
      expect(r.device.id).toBe(mic.id);
      for (const text of [r.displayLabel, r.reason]) {
        expect(text).not.toContain(guid);
        expect(text.replace(/[{}]/g, '')).not.toContain(guid.replace(/[{}]/g, ''));
        expect(text).not.toMatch(/\{[0-9A-F-]{8,}\}/i);
        expect(text).not.toMatch(/wasapi:/i);
      }
    }
  });
});