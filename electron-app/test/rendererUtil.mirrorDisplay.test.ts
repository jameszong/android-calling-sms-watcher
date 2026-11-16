/**
 * E2（2026-11-16）投影候选派生纯函数测试（零 IO、表驱动）。
 *
 * 钉的契约：
 *  - 候选 = online===true && activeTransportSerial 非空（离线/历史设备不进）；
 *  - label = displayName || labelFor(serial)（空串/纯空白 displayName 视为未命名）；
 *  - mirrorRunningLabel：命中候选用候选 label，未命中如实标「（离线）」。
 */
import { describe, it, expect } from 'vitest';
import {
  mirrorCandidates,
  mirrorRunningLabel,
  MIRROR_COMPAT_NOTE,
  type MirrorCandidate,
} from '../src/rendererUtil/mirrorDisplay';
import type { PhysicalDeviceView } from '../src/deviceIdentity/transportRegistry';

const dev = (over: Partial<PhysicalDeviceView> = {}): PhysicalDeviceView => ({
  canonicalId: 'canon-1',
  displayName: null,
  confidence: null,
  online: true,
  activeTransportSerial: 'SERIAL1',
  routePreference: 'usb-first',
  transports: [],
  ...over,
});

/** 假 labelFor：canonical 形态给短名，其余原样（对齐 display.ts 兜底语义的最小替身） */
const labelFor = (key: string): string => (key.startsWith('canon-') ? '设备' + key.slice(6) : key);

describe('mirrorCandidates · 候选派生', () => {
  it('0 台设备 ⇒ 空候选', () => {
    expect(mirrorCandidates([], labelFor)).toEqual([]);
  });

  it('1 台在线设备 ⇒ 单候选，label=displayName', () => {
    const out = mirrorCandidates([dev({ displayName: '小米Note3' })], labelFor);
    expect(out).toEqual([{ serial: 'SERIAL1', label: '小米Note3' }]);
  });

  it('displayName 为空串/纯空白 ⇒ 回落 labelFor（视为未命名）', () => {
    const out = mirrorCandidates([dev({ displayName: '   ' }), dev({ canonicalId: 'canon-2', activeTransportSerial: 'S2', displayName: null })], labelFor);
    expect(out).toEqual([
      { serial: 'SERIAL1', label: 'SERIAL1' },
      { serial: 'S2', label: 'S2' },
    ]);
  });

  it('离线设备过滤掉（旧 deviceOptions 含历史设备，本口径只收在线）', () => {
    const out = mirrorCandidates(
      [dev(), dev({ canonicalId: 'canon-2', online: false, activeTransportSerial: 'S2' })],
      labelFor,
    );
    expect(out).toEqual([{ serial: 'SERIAL1', label: 'SERIAL1' }]);
  });

  it('online=true 但 activeTransportSerial 为 null/空串 ⇒ 不进候选（保活态无 active）', () => {
    const out = mirrorCandidates(
      [dev({ activeTransportSerial: null }), dev({ canonicalId: 'canon-2', activeTransportSerial: '  ' })],
      labelFor,
    );
    expect(out).toEqual([]);
  });

  it('N 台混合：只有「在线且有 active serial」的进候选，保持入参序', () => {
    const out = mirrorCandidates(
      [
        dev({ canonicalId: 'a', activeTransportSerial: 'SA', displayName: '手机A' }),
        dev({ canonicalId: 'b', online: false, activeTransportSerial: 'SB' }),
        dev({ canonicalId: 'c', activeTransportSerial: 'SC' }),
        dev({ canonicalId: 'd', activeTransportSerial: null }),
      ],
      labelFor,
    );
    expect(out).toEqual([
      { serial: 'SA', label: '手机A' },
      { serial: 'SC', label: 'SC' },
    ]);
  });
});

describe('mirrorRunningLabel · 正在投影设备名', () => {
  const candidates: MirrorCandidate[] = [
    { serial: 'SA', label: '手机A' },
    { serial: 'SB', label: 'SB' },
  ];

  it('命中候选 ⇒ 用候选 label', () => {
    expect(mirrorRunningLabel('SA', candidates, labelFor)).toBe('手机A');
    expect(mirrorRunningLabel('SB', candidates, labelFor)).toBe('SB');
  });

  it('未命中（投影后设备离线/下线）⇒ labelFor 兜底 + 如实标（离线）', () => {
    expect(mirrorRunningLabel('GONE', candidates, labelFor)).toBe('GONE（离线）');
    expect(mirrorRunningLabel('canon-9', candidates, labelFor)).toBe('设备9（离线）');
  });

  it('候选为空也如实显示（标离线，不装在线）', () => {
    expect(mirrorRunningLabel('X', [], labelFor)).toBe('X（离线）');
  });
});

describe('MIRROR_COMPAT_NOTE', () => {
  it('老机型说明句含「仅视频不带音频」与「不影响通话录音」（任务书 §3.1 口径）', () => {
    expect(MIRROR_COMPAT_NOTE).toContain('Android 5+');
    expect(MIRROR_COMPAT_NOTE).toContain('不带音频');
    expect(MIRROR_COMPAT_NOTE).toContain('不影响通话录音');
  });
});
