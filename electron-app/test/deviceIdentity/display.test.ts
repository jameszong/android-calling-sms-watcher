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
  shortCanonicalLabel,
  formatRelativeSeenAt,
} from '../../src/deviceIdentity/display';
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
