/**
 * EC20 音频设置/测试 UI 显示投影（2026-11-25 A2 卡）——纯函数表驱动先红测试。
 *
 * 用户诉求：
 *  1. 端点标签必须可区分：friendlyName + GUID/id 短尾 + 默认/虚拟/EC20 徽标；
 *     三台同名「扬声器」不得再不可区分；EC20 UAC 端点**永不**作为宿主选项；
 *  2. 默认面「自动选择（推荐）」+ 推荐 displayLabel；后端元数据不可用 ⇒ 如实
 *     警告、不假推荐（registryAvailable=false / 推荐 null 两条路径文案不同源）；
 *  3. 试麦电平条诚实：hasData=false ⇒「无数据」（不冒充静音/假电平），0 ⇒「静音」，
 *     钳位 0..100%；
 *  4. 音频测试与通话互斥：callActive ⇒ 禁用 + 真实原因；
 *  5. EC20 录音开关 tooltip：通话进行中 ⇒ 明示「下一通生效」。
 *
 * mock 零 IPC：纯函数，全部本地形状。
 */
import { describe, it, expect } from 'vitest';
import {
  ec20AudioEndpointGuidTail,
  ec20HostAudioModeView,
  ec20HostAudioOptionLabel,
  ec20HostAudioOptions,
  ec20MicLevelView,
  ec20RecordingTip,
  ec20AudioTestCallBlock,
  type Ec20HostAudioDevice,
} from '../src/rendererUtil/ec20Display';

function device(over: Partial<Ec20HostAudioDevice> = {}): Ec20HostAudioDevice {
  return {
    id: 'wasapi:{0.0.1.00000000}.{11111111-2222-3333-4444-AAAAAAAAAAAA}',
    guid: '{11111111-2222-3333-4444-AAAAAAAAAAAA}',
    name: ' Speakers ',
    friendlyName: '扬声器',
    kind: 'output',
    isDefault: false,
    isEc20: false,
    isVirtual: false,
    ...over,
  };
}

/* ==================== ① GUID/id 短尾 ==================== */

describe('ec20AudioEndpointGuidTail：短尾可区分（绝不整串 GUID）', () => {
  it('标准 GUID → 末段最后 4 位', () => {
    expect(ec20AudioEndpointGuidTail('{11111111-2222-3333-4444-AAAAAAAA}')).toBe('AAAA');
    expect(
      ec20AudioEndpointGuidTail('{0.0.1.00000000}.{12345678-ABCD-1234-EF01-1A2B3C4D5E6F}'),
    ).toBe('5E6F');
  });
  it('guid 缺失 → 回退 id 尾 4 位', () => {
    expect(ec20AudioEndpointGuidTail(null, 'endpoint-id-9F8E')).toBe('9F8E');
  });
  it('两者皆空 → 空串（调用方省略尾段，不编造）', () => {
    expect(ec20AudioEndpointGuidTail(null, '')).toBe('');
    expect(ec20AudioEndpointGuidTail('', '')).toBe('');
  });
});

/* ==================== ② 可区分选项标签 ==================== */

describe('ec20HostAudioOptionLabel：同名端点靠短尾+徽标区分', () => {
  it('三台同名「扬声器」标签两两不同（仅 guid 不同）', () => {
    const labels = [
      device({ guid: '{A1-A1-A1-0001}', id: 'id-1', name: 'Speakers (Realtek)' }),
      device({ guid: '{A1-A1-A1-0002}', id: 'id-2', name: 'Speakers (Realtek)' }),
      device({ guid: '{A1-A1-A1-0003}', id: 'id-3', name: 'Speakers (Realtek)' }),
    ].map((d) => ec20HostAudioOptionLabel(d));
    expect(new Set(labels).size).toBe(3);
    for (const label of labels) expect(label).toContain('扬声器');
  });
  it('friendlyName 缺失回退 decibri name，再缺失 → 未命名设备（绝不空白）', () => {
    expect(ec20HostAudioOptionLabel(device({ friendlyName: '', name: 'Headset X' }))).toContain(
      'Headset X',
    );
    expect(ec20HostAudioOptionLabel(device({ friendlyName: '', name: '  ' }))).toContain('未命名');
  });
  it('徽标：默认/虚拟各如实标注（EC20 徽标位保留，但候选永不含 EC20）', () => {
    expect(ec20HostAudioOptionLabel(device({ isDefault: true }))).toContain('默认');
    expect(ec20HostAudioOptionLabel(device({ isVirtual: true }))).toContain('虚拟');
    expect(ec20HostAudioOptionLabel(device({ isEc20: true }))).toContain('EC20');
  });
  it('红线：标签不回显完整 GUID（只许短尾）', () => {
    const label = ec20HostAudioOptionLabel(
      device({ guid: '{12345678-ABCD-1234-EF01-1A2B3C4D5E6F}' }),
    );
    expect(label).not.toContain('12345678-ABCD-1234-EF01-1A2B3C4D5E6F');
    expect(label).toContain('5E6F');
  });
});

describe('ec20HostAudioOptions（新口径：EC20 永不入列；默认/虚拟仍可手动指定）', () => {
  const mic = (over: Partial<Ec20HostAudioDevice> = {}) =>
    device({ kind: 'input', id: 'mic-' + Math.random().toString(16).slice(2), ...over });

  it('EC20 UAC 端点被剔除（用户红线：永不作为宿主选择）', () => {
    const opts = ec20HostAudioOptions(
      [mic({ id: 'mic-ok' }), mic({ id: 'mic-ec20', isEc20: true })],
      'input',
    );
    expect(opts.map((o) => o.value)).toEqual(['mic-ok']);
  });
  it('系统默认端点保留在手动候选里（自动口径已改为「优先默认」，手动不再禁默认）', () => {
    const opts = ec20HostAudioOptions([mic({ id: 'mic-def', isDefault: true })], 'input');
    expect(opts.map((o) => o.value)).toEqual(['mic-def']);
    expect(opts[0].label).toContain('默认');
  });
  it('虚拟设备保留在手动候选里（仅不参与自动推荐）', () => {
    const opts = ec20HostAudioOptions([mic({ id: 'mic-vb', isVirtual: true })], 'input');
    expect(opts).toHaveLength(1);
    expect(opts[0].label).toContain('虚拟');
  });
  it('空 id / kind 不符剔除；按 id 稳定排序；label=可区分标签', () => {
    const opts = ec20HostAudioOptions(
      [
        mic({ id: 'id-b', guid: '{X-0002}', friendlyName: '', name: 'B 麦' }),
        mic({ id: 'id-a', guid: '{X-0001}', friendlyName: '', name: 'A 麦' }),
        mic({ id: '  ' }),
        device({ id: 'spk-1', kind: 'output' }),
      ],
      'input',
    );
    expect(opts.map((o) => o.value)).toEqual(['id-a', 'id-b']);
    expect(opts[0].label).toContain('A 麦');
  });
});

/* ==================== ③ 自动选择模式视图 ==================== */

const REC = {
  id: 'wasapi:mic-rec',
  displayLabel: ' headset 耳机 ',
  reason: '宿主麦克风: 采用系统默认麦克风（非 EC20、非虚拟设备）',
  reasonCode: 'system-default' as const,
};
const OPTS = [
  { value: 'id-a', label: 'A · 尾号 1A2B' },
  { value: 'id-b', label: 'B · 尾号 3C4D' },
];

describe('ec20HostAudioModeView：默认面「自动选择（推荐）」，绝不假推荐', () => {
  it('未手动覆盖 + 推荐可用 → 自动选择（推荐）+ displayLabel + 原因提示', () => {
    const v = ec20HostAudioModeView('', OPTS, REC, { registryAvailable: true, warnings: [] });
    expect(v.mode).toBe('auto');
    expect(v.headline).toBe('自动选择（推荐）');
    expect(v.detail).toBe('headset 耳机');
    expect(v.available).toBe(true);
    expect(v.hint).toContain('系统默认');
    // displayLabel 不得是 GUID/id 整串
    expect(v.detail).not.toContain('wasapi:');
  });
  it('未手动覆盖 + registryAvailable=false → 元数据不可用，如实警告、available=false', () => {
    const v = ec20HostAudioModeView('', OPTS, null, {
      registryAvailable: false,
      warnings: ['Windows 音频注册表不可用：reg 拒绝访问'],
    });
    expect(v.mode).toBe('auto');
    expect(v.available).toBe(false);
    expect(v.detail).toContain('不可用');
    expect(v.hint).toContain('注册表不可用');
  });
  it('未手动覆盖 + 无可用候选 → 如实「未检测到可用端点」', () => {
    const v = ec20HostAudioModeView('', [], null, { registryAvailable: true, warnings: [] });
    expect(v.available).toBe(false);
    expect(v.detail).toContain('未检测到');
  });
  it('手动覆盖命中选项 → 手动指定 + 选项标签', () => {
    const v = ec20HostAudioModeView('id-b', OPTS, REC, { registryAvailable: true, warnings: [] });
    expect(v.mode).toBe('manual');
    expect(v.headline).toBe('手动指定');
    expect(v.detail).toBe('B · 尾号 3C4D');
    expect(v.available).toBe(true);
  });
  it('手动覆盖命中「系统默认端点」选项 → 如实显示（后端显式 id 选默认合法，不得误报不可用）', () => {
    const opts = [{ value: 'spk-def', label: '扬声器 · 尾号 9E0F [默认]' }];
    const v = ec20HostAudioModeView('spk-def', opts, null, { registryAvailable: true, warnings: [] });
    expect(v.mode).toBe('manual');
    expect(v.available).toBe(true);
    expect(v.detail).toBe('扬声器 · 尾号 9E0F [默认]');
  });
  it('手动覆盖指向已拔出设备 → 如实「当前不可用」，不冒充已接设备', () => {
    const v = ec20HostAudioModeView('id-gone', OPTS, null, { registryAvailable: true, warnings: [] });
    expect(v.mode).toBe('manual');
    expect(v.available).toBe(false);
    expect(v.detail).toContain('不可用');
  });
  it('枚举失败（enumerateError）→ 如实「无法读取音频设备列表」，hint 带原始错误', () => {
    const v = ec20HostAudioModeView('', [], null, {
      registryAvailable: false,
      warnings: [],
      enumerateError: 'native module missing',
    });
    expect(v.available).toBe(false);
    expect(v.detail).toContain('无法读取');
    expect(v.hint).toContain('native module missing');
  });
});

/* ==================== ④ 试麦电平视图（诚实口径） ==================== */

describe('ec20MicLevelView：无数据不当静音、0 是静音、钳位 0..100', () => {
  it('hasData=false → 「无数据」（绝不画 0% 冒充静音）', () => {
    const v = ec20MicLevelView({ level: 0, hasData: false }, true);
    expect(v.text).toBe('无数据');
    expect(v.percent).toBe(0);
  });
  it('hasData=true & level=0 → 「静音」', () => {
    const v = ec20MicLevelView({ level: 0, hasData: true }, true);
    expect(v.text).toBe('静音');
  });
  it('level 0.5 → 50%；>1 钳位 100；<0 钳位 0', () => {
    expect(ec20MicLevelView({ level: 0.5, hasData: true }, true).percent).toBe(50);
    expect(ec20MicLevelView({ level: 1.7, hasData: true }, true).percent).toBe(100);
    expect(ec20MicLevelView({ level: -0.3, hasData: true }, true).percent).toBe(0);
  });
  it('未在测试（running=false 或无事件）→ 空视图（不画残影）', () => {
    expect(ec20MicLevelView(null, true)).toEqual({ percent: 0, text: '' });
    const v = ec20MicLevelView({ level: 0.4, hasData: true }, false);
    expect(v).toEqual({ percent: 0, text: '' });
  });
});

/* ==================== ⑤ 测试互斥门禁 ==================== */

describe('ec20AudioTestCallBlock：通话中禁用测试并给原因', () => {
  it('idle → 可测试（无原因）', () => {
    expect(ec20AudioTestCallBlock('idle')).toEqual({ disabled: false, reason: '' });
  });
  it('incoming/dialing/answering/active → 禁用 + 非空真实原因', () => {
    for (const phase of ['incoming', 'dialing', 'answering', 'active'] as const) {
      const v = ec20AudioTestCallBlock(phase);
      expect(v.disabled, phase).toBe(true);
      expect(v.reason.length, phase).toBeGreaterThan(0);
    }
  });
  it('null/未知 → 保守禁用（通话态不可读不谎称可测）', () => {
    expect(ec20AudioTestCallBlock(null).disabled).toBe(true);
    expect(ec20AudioTestCallBlock('weird' as never).disabled).toBe(true);
  });
});

/* ==================== ⑥ 录音开关 tooltip（评审修复） ==================== */

describe('ec20RecordingTip：通话进行中明示「下一通生效」', () => {
  it('停用行 → 预置语义不变', () => {
    expect(ec20RecordingTip({ enabled: false, callActive: false })).toContain('已停用');
    expect(ec20RecordingTip({ enabled: false, callActive: true })).toContain('已停用');
  });
  it('启用 + 通话进行中 → 提示下一通才生效', () => {
    const t = ec20RecordingTip({ enabled: true, callActive: true });
    expect(t).toContain('下一通');
  });
  it('启用 + 无通话 → 原文案（每通自动录制）', () => {
    const t = ec20RecordingTip({ enabled: true, callActive: false });
    expect(t).toContain('每一通');
    expect(t).not.toContain('下一通');
  });
});
