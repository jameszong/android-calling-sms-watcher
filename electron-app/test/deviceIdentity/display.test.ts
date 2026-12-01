import { describe, it, expect } from 'vitest';
import {
  transportKindLabel,
  transportStateTagType,
  transportStateLabel,
  confidenceLabel,
  confidenceTagType,
  monitoredLabel,
  onlineChannelLabels,
  pendingReasonLabel,
  pendingReasonShortLabel,
  physicalChannelSummary,
  ROUTE_PREFERENCE_OPTIONS,
  routePreferenceLabel,
  routeAutoSwitchHint,
  routeAutoSwitchHintShort,
  shortCanonicalLabel,
  formatRelativeSeenAt,
  buildDeviceLabelMap,
  labelForDevice,
  CANONICAL_ID_SHAPE_RE,
  adbFailureReasonLabel,
  adbDiagnosticTitle,
  adbRescanResultLabel,
  ownNumbersLabel,
  autoReadFailLabel,
} from '../../src/deviceIdentity/display';
import { CANONICAL_ID_RE } from '../../src/deviceIdentity/identity';
import type { PhysicalDeviceView } from '../../src/deviceIdentity/transportRegistry';

describe('transportKindLabel 表驱动', () => {
  const cases: Array<[Parameters<typeof transportKindLabel>[0], string]> = [
    ['usb', 'USB'],
    ['wifi-mdns', '无线 mDNS'],
    ['wifi-ip', '无线 IP'],
    ['unknown', '未知通道'],
  ];
  it.each(cases)('%s → %s', (kind, expected) => {
    expect(transportKindLabel(kind)).toBe(expected);
  });
});

describe('transportState 徽标', () => {
  it.each([
    ['online', '在线', 'success'],
    ['pending', '待授权', 'warning'],
    ['offline', '离线', 'info'],
  ] as const)('%s → %s/%s', (state, label, tagType) => {
    expect(transportStateLabel(state)).toBe(label);
    expect(transportStateTagType(state)).toBe(tagType);
  });
});

describe('confidence 徽标', () => {
  it.each([
    ['high', '身份明确', 'success'],
    ['medium', '身份推定', 'warning'],
    ['conflict', '身份冲突', 'danger'],
  ] as const)('%s → %s/%s', (confidence, label, tagType) => {
    expect(confidenceLabel(confidence)).toBe(label);
    expect(confidenceTagType(confidence)).toBe(tagType);
  });

  it('null 不显示徽标但给中性 tag type', () => {
    expect(confidenceLabel(null)).toBeNull();
    expect(confidenceTagType(null)).toBe('info');
  });
});

describe('pendingReasonLabel', () => {
  it.each([
    ['unauthorized', '请在手机上允许 USB/无线调试'],
    ['identity-conflict', expect.stringContaining('冲突')],
    ['resolving', expect.stringContaining('识别')],
  ] as const)('%s', (reason, expected) => {
    expect(pendingReasonLabel(reason)).toEqual(expected);
  });
});

describe('pendingReasonShortLabel 仪表盘紧凑行', () => {
  it.each([
    ['unauthorized', '待授权'],
    ['identity-conflict', '身份冲突'],
    ['resolving', '识别中'],
  ] as const)('%s → %s', (reason, expected) => {
    expect(pendingReasonShortLabel(reason)).toBe(expected);
  });
});

function physicalRow(
  transports: PhysicalDeviceView['transports'],
): PhysicalDeviceView {
  return {
    canonicalId: 'android:SERIAL',
    displayName: null,
    confidence: null,
    online: transports.some((t) => t.state === 'online' || t.state === 'pending'),
    activeTransportSerial: transports.find((t) => t.state === 'online')?.serial ?? null,
    routePreference: 'usb-first',
    transports,
  };
}

function t(partial: Partial<PhysicalDeviceView['transports'][number]>): PhysicalDeviceView['transports'][number] {
  return {
    serial: partial.serial ?? 's',
    kind: partial.kind ?? 'usb',
    endpoint: partial.endpoint ?? null,
    state: partial.state ?? 'online',
    lastSeenAt: partial.lastSeenAt ?? null,
    aliases: partial.aliases ?? [],
  };
}

describe('onlineChannelLabels / physicalChannelSummary', () => {
  it('三个 transport 折叠为去重保序的通道类型标签', () => {
    const row = physicalRow([
      t({ serial: 'usb-s', kind: 'usb', state: 'online' }),
      t({ serial: 'mdns-s', kind: 'wifi-mdns', state: 'online' }),
      t({ serial: 'ip-s', kind: 'wifi-ip', state: 'pending' }),
    ]);
    expect(onlineChannelLabels(row)).toEqual(['USB', '无线 mDNS', '无线 IP']);
    expect(physicalChannelSummary(row)).toBe('USB / 无线 mDNS / 无线 IP');
  });

  it('同类型多 transport 只出现一次（两条 online USB + 一条无线）', () => {
    const row = physicalRow([
      t({ serial: 'usb-a', kind: 'usb', state: 'online' }),
      t({ serial: 'usb-b', kind: 'usb', state: 'online' }),
      t({ serial: 'mdns-s', kind: 'wifi-mdns', state: 'online' }),
    ]);
    expect(onlineChannelLabels(row)).toEqual(['USB', '无线 mDNS']);
    expect(physicalChannelSummary(row)).toBe('USB / 无线 mDNS');
  });

  it('三种不同 kind 各出现一次（USB / 无线 mDNS / 无线 IP）', () => {
    const row = physicalRow([
      t({ serial: 'usb-s', kind: 'usb', state: 'online' }),
      t({ serial: 'mdns-s', kind: 'wifi-mdns', state: 'online' }),
      t({ serial: 'ip-s', kind: 'wifi-ip', state: 'online' }),
    ]);
    expect(onlineChannelLabels(row)).toEqual(['USB', '无线 mDNS', '无线 IP']);
    expect(physicalChannelSummary(row)).toBe('USB / 无线 mDNS / 无线 IP');
  });

  it('全部离线时为空数组 / “未连接”', () => {
    const row = physicalRow([
      t({ serial: 'usb-s', kind: 'usb', state: 'offline' }),
    ]);
    expect(onlineChannelLabels(row)).toEqual([]);
    expect(physicalChannelSummary(row)).toBe('未连接');
  });
});

describe('monitoredLabel', () => {
  it.each([[true, '监控中'], [false, '未监控']] as const)('%s → %s', (monitored, expected) => {
    expect(monitoredLabel(monitored)).toBe(expected);
  });
});

describe('routePreference 选项', () => {
  it('固定三档且与持久化值一一对应', () => {
    expect(ROUTE_PREFERENCE_OPTIONS.map((o) => o.value)).toEqual([
      'usb-first',
      'usb-only',
      'wireless-only',
    ]);
  });

  it.each([
    ['usb-first', 'USB 优先'],
    ['usb-only', '仅 USB'],
    ['wireless-only', '仅无线'],
  ] as const)('%s → %s', (value, label) => {
    expect(routePreferenceLabel(value)).toBe(label);
  });
});

describe('shortCanonicalLabel', () => {
  it.each([
    ['android:R5CN90784DH', 'R5CN90784DH'],
    ['anon:abcdef0123456789', '未识别设备 abcdef01'],
    ['manual:something', 'manual:something'],
    ['', '未命名设备'],
    [null, '未命名设备'],
    [undefined, '未命名设备'],
    ['android:', '未命名设备'],
    ['  ', '未命名设备'],
  ])('%j → %j', (input, expected) => {
    expect(shortCanonicalLabel(input)).toBe(expected);
  });
});

describe('formatRelativeSeenAt', () => {
  const now = Date.parse('2026-09-14T12:00:00.000Z');
  it.each([
    ['2026-09-14T11:59:30.000Z', '刚刚'],
    ['2026-09-14T11:55:00.000Z', '5 分钟前'],
    ['2026-09-14T10:00:00.000Z', '2 小时前'],
    ['2026-09-12T12:00:00.000Z', '2 天前'],
    ['2026-08-01T12:00:00.000Z', '2026-08-01'],
    [null, ''],
    ['not-a-date', ''],
  ])('%j → %j', (iso, expected) => {
    expect(formatRelativeSeenAt(iso, now)).toBe(expected);
  });

  it('时钟之后（轻微漂移）显示刚刚', () => {
    expect(formatRelativeSeenAt('2026-09-14T12:00:05.000Z', now)).toBe('刚刚');
  });
});

// ---------------------------------------------------------------------------
// T11-B2 buildDeviceLabelMap / labelForDevice（渲染层 serial→别名 映射单一出处）
// ---------------------------------------------------------------------------

function dev(
  canonicalId: string,
  displayName: string | null,
  transports: PhysicalDeviceView['transports'],
): PhysicalDeviceView {
  return {
    canonicalId,
    displayName,
    confidence: null,
    online: true,
    activeTransportSerial: transports.find((x) => x.state === 'online')?.serial ?? null,
    routePreference: 'usb-first',
    transports,
  };
}

describe('buildDeviceLabelMap', () => {
  it('canonicalId / 每个 transport serial / 每个别名 都反查到 displayName', () => {
    const devices = [
      dev('android:SERIAL_A', '老王的一加', [
        t({ serial: 'SERIAL_A', kind: 'usb', aliases: ['mdns-old-a'] }),
        t({ serial: 'a.b.c.d:5555', kind: 'wifi-ip', aliases: [] }),
      ]),
      dev('anon:abcdef0123456789', '测试机', [
        t({ serial: 'R5CN90784DH', kind: 'usb', aliases: ['pixel-7-1234'] }),
      ]),
    ];
    const map = buildDeviceLabelMap(devices);
    expect(labelForDevice(map, 'android:SERIAL_A')).toBe('老王的一加');
    expect(labelForDevice(map, 'SERIAL_A')).toBe('老王的一加');
    expect(labelForDevice(map, 'mdns-old-a')).toBe('老王的一加');
    expect(labelForDevice(map, 'a.b.c.d:5555')).toBe('老王的一加');
    expect(labelForDevice(map, 'anon:abcdef0123456789')).toBe('测试机');
    expect(labelForDevice(map, 'R5CN90784DH')).toBe('测试机');
    expect(labelForDevice(map, 'pixel-7-1234')).toBe('测试机');
  });

  it('displayName 为 null/空白时登记 shortCanonicalLabel 兜底', () => {
    const map = buildDeviceLabelMap([
      dev('android:R5CN90784DH', null, [t({ serial: 'R5CN90784DH' })]),
      dev('anon:abcdef0123456789', '   ', []),
    ]);
    expect(labelForDevice(map, 'android:R5CN90784DH')).toBe('R5CN90784DH');
    expect(labelForDevice(map, 'anon:abcdef0123456789')).toBe('未识别设备 abcdef01');
  });

  it('同键冲突先到先得（脏数据：别名撞另一台的 serial 不覆盖）', () => {
    const devices = [
      dev('android:AAA', '先注册的', [t({ serial: 'AAA', aliases: ['BBB'] })]),
      dev('android:BBB', '后注册的', [t({ serial: 'BBB' })]),
    ];
    const map = buildDeviceLabelMap(devices);
    expect(labelForDevice(map, 'BBB')).toBe('先注册的'); // 别名先登记，第二台 serial 键被跳过
    expect(labelForDevice(map, 'android:BBB')).toBe('后注册的'); // 自己的 canonicalId 不受影响
  });

  it('空列表 / 键 trim：空白键不登记', () => {
    const map = buildDeviceLabelMap([]);
    expect(map.size).toBe(0);
    const m2 = buildDeviceLabelMap([
      dev('android:AAA', '甲', [t({ serial: '  ', aliases: ['', ' alias-x '] })]),
    ]);
    expect(m2.has('')).toBe(false);
    expect(labelForDevice(m2, 'alias-x')).toBe('甲');
  });
});

describe('正则镜像防漂移守卫（T11-R2）', () => {
  it('display.CANONICAL_ID_SHAPE_RE 与 identity.CANONICAL_ID_RE 形态必须逐字一致', () => {
    // display.ts 是渲染层安全的本地镜像（不能引 identity.ts 运行时的 node:crypto）；
    // 任何一侧单独改动 canonical 形态即在此失败，强制两处同改。
    expect(CANONICAL_ID_SHAPE_RE.source).toBe(CANONICAL_ID_RE.source);
  });
});

describe('labelForDevice 未命中兜底', () => {
  const map = buildDeviceLabelMap([dev('android:AAA', '甲', [t({ serial: 'AAA' })])]);
  it.each([
    ['anon:0123456789abcdef', '未识别设备 01234567'], // canonical 形态 → 短显
    ['manual:whatever', 'manual:whatever'], // 非 canonical 形态 → 原样
    ['R5CN90784DH', 'R5CN90784DH'], // 裸 serial 未知 → 原样，不编造
    ['', ''],
    ['   ', ''],
  ])('%j → %j', (input, expected) => {
    expect(labelForDevice(map, input)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// T9b 验收：四类兜底（displayName / 型号 / serial / 未知键）整合表驱动，
// buildDeviceLabelMap 建表 与 labelForDevice 反查 两段都断言。
// ---------------------------------------------------------------------------

describe('T9b 四类兜底整合表（建表+反查两段）', () => {
  const devices = [
    // ① displayName：用户显式别名（device:list 视图 displayName 即主进程解析结果）
    dev('android:RM01', '张法官的Pixel', [t({ serial: 'RM01', aliases: ['mdns-rm01'] })]),
    // ② 型号：无显式别名时视图 displayName 已由主进程兜底成型号名（T9a 链条）
    dev('android:RF02', 'SM-G9880', [t({ serial: 'RF02' })]),
    // ③ serial：视图连 displayName 都没有（未解析出别名/型号）→ 登记 shortCanonicalLabel
    dev('android:RN03', null, [t({ serial: 'RN03' })]),
  ];
  const map = buildDeviceLabelMap(devices);

  it('建表段：每类键都登记且值正确，未知键不登记', () => {
    expect(map.get('RM01')).toBe('张法官的Pixel');
    expect(map.get('mdns-rm01')).toBe('张法官的Pixel');
    expect(map.get('android:RM01')).toBe('张法官的Pixel');
    expect(map.get('RF02')).toBe('SM-G9880');
    expect(map.get('android:RN03')).toBe('RN03');
    expect(map.has('ZZ99-UNKNOWN')).toBe(false);
  });

  it.each([
    ['① displayName 显式别名：serial 键', 'RM01', '张法官的Pixel'],
    ['① displayName 显式别名：canonical 键', 'android:RM01', '张法官的Pixel'],
    ['① displayName 显式别名：别名键', 'mdns-rm01', '张法官的Pixel'],
    ['② 型号级（视图 displayName=型号）', 'RF02', 'SM-G9880'],
    ['③ serial 级：无名设备反查给 serial 短显', 'RN03', 'RN03'],
    ['③ serial 级：无名设备 canonical 键', 'android:RN03', 'RN03'],
    ['④ 未知裸 serial：原样返回，不编造', 'ZZ99-UNKNOWN', 'ZZ99-UNKNOWN'],
    ['④ 未知 canonical 形态：短显兜底，不编造名字', 'anon:ffffffffffffffff', '未识别设备 ffffffff'],
  ])('%s', (_name, key, expected) => {
    expect(labelForDevice(map, key)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// T2-adb-rescan：ADB 诊断文案（唯一事实源表驱动）
// ---------------------------------------------------------------------------

describe('adbFailureReasonLabel 表驱动', () => {
  const cases: Array<[string, string]> = [
    ['no-adb', '未找到 adb 命令（已尝试自带 ADB，请确认 resources/platform-tools/ 完整或手动安装 Android platform-tools）'],
    ['timeout', 'ADB 服务响应超时'],
    ['exec-failed', 'ADB 命令执行失败'],
    ['not-ready', 'ADB 服务尚未就绪'],
    ['unsupported', '当前 adb 版本不支持 mDNS 发现（建议升级 platform-tools）'],
    ['version-mismatch', 'ADB 客户端与服务端版本不一致'],
    ['empty', '设备列表为空（可能错过了 USB 枚举，可尝试重启 ADB 服务）'],
  ];
  it.each(cases)('%s → %s', (reason, expected) => {
    expect(adbFailureReasonLabel(reason as never)).toBe(expected);
  });
  it('未知原因兜底原样返回（不吞诊断）', () => {
    expect(adbFailureReasonLabel('weird')).toBe('weird');
  });
});

describe('adbDiagnosticTitle 提示条句式', () => {
  it('固定前缀「ADB 服务异常: 」+ 原因文案', () => {
    expect(adbDiagnosticTitle('timeout')).toBe('ADB 服务异常: ADB 服务响应超时');
    expect(adbDiagnosticTitle('empty').startsWith('ADB 服务异常: 设备列表为空')).toBe(true);
  });
});

describe('adbRescanResultLabel 结果提示', () => {
  it.each([
    [{ ok: true, blocked: false, blockedBy: null }, 'ADB 服务已重启，正在重新识别设备'],
    [{ ok: false, blocked: true, blockedBy: 'recording' }, '通话录音进行中，暂不能重启 ADB 服务'],
    [{ ok: false, blocked: true, blockedBy: 'sync' }, '历史同步进行中，暂不能重启 ADB 服务'],
    [{ ok: false, blocked: true, blockedBy: 'both' }, '通话录音与历史同步进行中，暂不能重启 ADB 服务'],
    [{ ok: false, blocked: true, blockedBy: null }, '通话录音与历史同步进行中，暂不能重启 ADB 服务'],
    [{ ok: false, blocked: false, blockedBy: null, error: 'Command timeout' }, 'ADB 服务重启失败：Command timeout'],
    [{ ok: false, blocked: false, blockedBy: null }, 'ADB 服务重启失败：未知原因'],
  ])('%j → %s', (outcome, expected) => {
    expect(adbRescanResultLabel(outcome)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// 2026-12-01 法院签收回执 v2 / A1：双卡本机号码列显示与自动读取失败文案（唯一出口）
// ---------------------------------------------------------------------------

describe('ownNumbersLabel 双卡号码列显示（v2 A1）', () => {
  it.each([
    [{ ownNumber: '15580082668', ownNumber2: '13800000000' }, '卡1 15580082668 / 卡2 13800000000'],
    [{ ownNumber: '15580082668', ownNumber2: null }, '卡1 15580082668'],
    [{ ownNumber: null, ownNumber2: '13800000000' }, '卡2 13800000000'],
    [{ ownNumber: null, ownNumber2: null }, '未设置'],
    [{ ownNumber: '', ownNumber2: '' }, '未设置'],
    [{}, '未设置'],
  ])('%j → %j', (row, expected) => {
    expect(ownNumbersLabel(row as { ownNumber?: string | null; ownNumber2?: string | null })).toBe(expected);
  });

  it('空白/仅空白字符串按未设置处理（trim 判空，不显示裸空白）', () => {
    expect(ownNumbersLabel({ ownNumber: '  ', ownNumber2: null })).toBe('未设置');
  });
});

describe('autoReadFailLabel 自动读取失败提示（v2 A1：唯一出口）', () => {
  it.each([
    ['设备离线', '自动读取失败：设备离线'],
    ['adb 未连接', '自动读取失败：adb 未连接'],
    ['', '自动读取未获得号码，请手动填写'],
    [null, '自动读取未获得号码，请手动填写'],
    [undefined, '自动读取未获得号码，请手动填写'],
  ])('%j → %j', (err, expected) => {
    expect(autoReadFailLabel(err)).toBe(expected);
  });
});

describe('T6 选路自动换路说明文案（唯一出口）', () => {
  const cases: Array<[string, (t: string) => boolean]> = [
    ['完整口径含“自动换”动作承诺', (t) => t.includes('自动换')],
    ['指向「通道」列的“当前”作视图口径', (t) => t.includes('当前')],
    ['点出“无可用热备”不切的边界', (t) => t.includes('热备')],
    ['非空', (t) => t.trim().length > 0],
  ];
  it.each(cases)('routeAutoSwitchHint()：%s', (_name, pred) => {
    expect(pred(routeAutoSwitchHint())).toBe(true);
  });
  it('短标签 ≤10 字且可放进 140px 列', () => {
    const s = routeAutoSwitchHintShort();
    expect(s.length).toBeGreaterThan(0);
    expect(s.length).toBeLessThanOrEqual(10);
    expect(s).toContain('换路');
  });
  it('两函数返回引用不稳定风险：同输入恒等（纯函数）', () => {
    expect(routeAutoSwitchHint()).toBe(routeAutoSwitchHint());
    expect(routeAutoSwitchHintShort()).toBe(routeAutoSwitchHintShort());
  });
});
