import { describe, it, expect } from 'vitest';
import {
  transportKindLabel,
  transportStateTagType,
  transportStateLabel,
  confidenceLabel,
  confidenceTagType,
  pendingReasonLabel,
  ROUTE_PREFERENCE_OPTIONS,
  routePreferenceLabel,
  shortCanonicalLabel,
  formatRelativeSeenAt,
} from '../../src/deviceIdentity/display';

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
