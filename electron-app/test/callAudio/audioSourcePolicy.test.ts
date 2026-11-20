/**
 * 音频源策略（单源裁决 2026-11-20）：一台设备同一时刻只用一种音频源——
 * scrcpy 直采能录到就不用系统录音文件；MIUI 文件扫描只是回落
 * （直采 unsupported 或本次直采失败）。本文件钉纯函数 shouldUseFileSource：
 *  - caps 缺失 / callAudio=unknown ⇒ false（fail-open 走直采，不扫文件）；
 *  - miuiRecordingImport≠supported ⇒ 恒 false（三星等无 MIUI 文件源）；
 *  - force=true（本次直采失败）⇒ true（但前提是 MIUI 文件源 supported）；
 *  - 仅 callAudio=unsupported ⇒ true；supported ⇒ false。
 */
import { describe, expect, it } from 'vitest';
import type { CapabilityState, DeviceCapabilities } from '../../src/deviceCompat.js';
import { shouldUseFileSource } from '../../src/callAudio/audioSourcePolicy.js';

const item = (state: CapabilityState) => ({ state, reason: `r-${state}`, checkedAt: 1 });

function capsOf(callAudio: CapabilityState, miui: CapabilityState): DeviceCapabilities {
  return {
    serial: 'S',
    sdk: 29,
    release: '9',
    model: 'Mi Note 3',
    smsHistory: item('unknown'),
    callLogHistory: item('unknown'),
    mmsHistory: item('unknown'),
    callAudio: item(callAudio),
    miuiRecordingImport: item(miui),
    helper: {
      state: 'unknown', available: false, installed: false, providerOk: false,
      smsMaxId: null, smsCount: null, callMaxId: null, callCount: null, reason: '', checkedAt: 1,
    },
    checkedAt: 1,
  };
}

describe('shouldUseFileSource 纯函数（音频源唯一裁决）', () => {
  const rows: Array<{ name: string; caps: DeviceCapabilities | null | undefined; force?: boolean; want: boolean }> = [
    // 无证据/未知 ⇒ false（直采 fail-open，文件源不是凭空猜测）
    { name: 'caps=null ⇒ false', caps: null, want: false },
    { name: 'caps=undefined ⇒ false', caps: undefined, want: false },
    { name: 'callAudio unknown + miui supported ⇒ false（unknown 不等于 unsupported）', caps: capsOf('unknown', 'supported'), want: false },
    // 文件源本身不存在 ⇒ 恒 false（三星无 MIUI 录音目录，force 也救不回来）
    { name: 'miui unsupported + callAudio unsupported ⇒ false（三星不扫）', caps: capsOf('unsupported', 'unsupported'), want: false },
    { name: 'miui unknown + callAudio unsupported ⇒ false', caps: capsOf('unsupported', 'unknown'), want: false },
    { name: 'miui unsupported + force=true ⇒ false（文件源不存时 force 无效）', caps: capsOf('supported', 'unsupported'), force: true, want: false },
    { name: 'miui unknown + force=true ⇒ false', caps: capsOf('supported', 'unknown'), force: true, want: false },
    // 无 force：仅 callAudio unsupported ⇒ true；supported/unknown ⇒ false
    { name: 'callAudio unsupported + miui supported ⇒ true（A9 老机型唯一音源）', caps: capsOf('unsupported', 'supported'), want: true },
    { name: 'callAudio supported + miui supported ⇒ false（能录到就不扫）', caps: capsOf('supported', 'supported'), want: false },
    { name: 'callAudio unknown + miui supported、无 force ⇒ false', caps: capsOf('unknown', 'supported'), want: false },
    // force=true（本次直采失败）：MIUI 文件源在 ⇒ true（绕开 callAudio=supported 的判定）
    { name: 'callAudio supported + miui supported + force ⇒ true（本次失败回落）', caps: capsOf('supported', 'supported'), force: true, want: true },
    { name: 'callAudio unsupported + miui supported + force ⇒ true', caps: capsOf('unsupported', 'supported'), force: true, want: true },
    { name: 'callAudio unknown + miui supported + force ⇒ true', caps: capsOf('unknown', 'supported'), force: true, want: true },
  ];
  for (const r of rows) {
    it(r.name, () => {
      expect(shouldUseFileSource(r.caps, { force: r.force })).toBe(r.want);
    });
  }

  it('opts 缺省 = force:false（与 {force:false} 逐果等价）', () => {
    const c = capsOf('unsupported', 'supported');
    expect(shouldUseFileSource(c)).toBe(true);
    expect(shouldUseFileSource(c, {})).toBe(true);
    expect(shouldUseFileSource(c, { force: false })).toBe(true);
    const s = capsOf('supported', 'supported');
    expect(shouldUseFileSource(s)).toBe(false);
    expect(shouldUseFileSource(s, {})).toBe(false);
  });

  it('caps 为 null 时 force=true 仍 false（无证据不可乱扫）', () => {
    expect(shouldUseFileSource(null, { force: true })).toBe(false);
  });

  it('双设备独立：同一张表下两份不同 caps 各自裁决（per-serial 不串）', () => {
    const miuiA9 = capsOf('unsupported', 'supported'); // Mi Note 3
    const samsung = capsOf('supported', 'unsupported'); // SM-G9880
    expect(shouldUseFileSource(miuiA9)).toBe(true);
    expect(shouldUseFileSource(samsung)).toBe(false);
    expect(shouldUseFileSource(samsung, { force: true })).toBe(false);
    expect(shouldUseFileSource(miuiA9, { force: true })).toBe(true);
  });
});
