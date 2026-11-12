/**
 * L-A（老机型兼容，2026-11-12）：设备能力模型 deviceCompat.ts 表驱动单测（零 IO 零设备）。
 * 钉三件事：版本矩阵先验、实测优先于先验、unknown 一律 fail-open（不硬判）。
 */
import { describe, it, expect } from 'vitest';
import {
  CALL_AUDIO_MIN_SDK,
  CALL_LOG_HISTORY_MIN_SDK,
  CAPABILITY_KEY_FOR_SYNC_TYPE,
  SMS_HISTORY_MIN_SDK,
  classifyContentQueryFailure,
  decideDeviceCapabilities,
  isAllUnknownCaps,
  parseShellPermissionDump,
  type CapabilityEvidence,
} from '../src/deviceCompat';

/** Mi Note 3 / Android 9 实测 stderr（任务书 §1.2，脱敏：无案号无号码） */
const A9_SMS_STDERR = [
  'Error while accessing provider:sms',
  'java.lang.SecurityException: Permission Denial: opening provider com.android.providers.telephony.SmsProvider',
  'from ProcessRecord{c0defad 1234:com.android.shell/10069} (pid=1234, uid=10069) requires android.permission.READ_SMS',
  '\tat android.os.Parcel.createException(Parcel.java:2071)',
].join('\n');
const PROVIDER_ONLY_STDERR = 'Error while accessing provider:call_log\nandroid.database.SQLException: temporary failure';
const HARMLESS_WARN = 'warning: skipped 1 entry with no permission info';

describe('classifyContentQueryFailure（错误归类唯一出处）', () => {
  it.each([
    ['A9 真实 stderr（provider+SecurityException 混排）⇒ 权限优先', A9_SMS_STDERR, 'permission-denied'],
    ['纯 Permission Denial', 'Permission Denial: not allowed', 'permission-denied'],
    ['requires android.permission.X', 'requires android.permission.READ_CALL_LOG to access', 'permission-denied'],
    ['SecurityException 单行', 'java.lang.SecurityException: nope', 'permission-denied'],
    ['provider 报错但非权限成因', PROVIDER_ONLY_STDERR, 'provider-error'],
    ['无害杂音 ⇒ unknown（不当错误也不当成功证据）', HARMLESS_WARN, 'unknown'],
    ['空串 ⇒ null（压根没文本）', '   ', null],
    ['非字符串 ⇒ null', undefined, null],
  ] as const)('%s', (_name, text, want) => {
    expect(classifyContentQueryFailure(text as string | undefined)).toBe(want);
  });

  it('权限特征必须先于 provider 泛化特征命中（两者同串时归权限）', () => {
    const mixed = 'Error while accessing provider:mms\nPermission Denial: blah';
    expect(classifyContentQueryFailure(mixed)).toBe('permission-denied');
  });
});

describe('parseShellPermissionDump（AOSP/MIUI 排版容忍）', () => {
  const AOSP_DUMP = [
    'Package com.android.shell [com.android.shell] (tertiary):',
    '  requested permissions:',
    '    android.permission.INTERNET',
    '    android.permission.ACCESS_NETWORK_STATE',
    '  install permissions:',
    '    android.permission.INTERNET: granted=true',
    '    android.permission.CAMERA: granted=false',
  ].join('\n');
  // MIUI 12 上 dump 更深缩进 + runtime permissions 节（真机取证形态，脱敏）
  const MIUI_DUMP = [
    '  Package com.android.shell [...]:',
    '      requested permissions:',
    '          android.permission.READ_EXTERNAL_STORAGE',
    '      runtime permissions:',
    '        android.permission.READ_EXTERNAL_STORAGE: granted=false, flags=[ USER_SENSITIVE_WHEN_GRANTED] ',
    '      install permissions:',
    '            android.permission.INTERNET: granted=true, flags=[ has-ui ]',
  ].join('\n');

  it('AOSP 形态：裸名进 requested；granted=true/false 后缀正确分流', () => {
    const { requested, granted } = parseShellPermissionDump(AOSP_DUMP);
    expect(requested.has('INTERNET')).toBe(true);
    expect(requested.has('CAMERA')).toBe(true);
    expect(granted.has('INTERNET')).toBe(true);
    expect(granted.has('CAMERA')).toBe(false);
  });
  it('MIUI 深缩进 + flags 后缀同形解析（英文权限名）', () => {
    const { requested, granted } = parseShellPermissionDump(MIUI_DUMP);
    expect(requested.has('READ_EXTERNAL_STORAGE')).toBe(true);
    expect(granted.has('READ_EXTERNAL_STORAGE')).toBe(false);
    expect(granted.has('INTERNET')).toBe(true);
  });
  it('空/非字符串 ⇒ 双空集（无证据与否由调用方判，见 probe 层 extract 守卫）', () => {
    expect(parseShellPermissionDump('').requested.size).toBe(0);
    expect(parseShellPermissionDump(null).granted.size).toBe(0);
  });
});

/** 便捷证据构造：默认「啥证据都没有」 */
function evidence(over: Partial<CapabilityEvidence> = {}): CapabilityEvidence {
  return {
    sdk: null,
    requested: null,
    granted: null,
    contentProbes: null,
    miuiDirOk: null,
    ...over,
  };
}
const EMPTY_SET = new Set<string>();

describe('decideDeviceCapabilities：版本矩阵先验（无实测证据时）', () => {
  it.each([
    // sdk, smsHistory, callLogHistory, callAudio（矩阵 29/31/30）
    [28, 'unsupported', 'unsupported', 'unsupported'],
    [29, 'supported', 'unsupported', 'unsupported'],
    [30, 'supported', 'unsupported', 'unknown'],
    [31, 'supported', 'supported', 'unknown'],
    [33, 'supported', 'supported', 'unknown'],
    [null, 'unknown', 'unknown', 'unknown'],
  ] as const)('SDK=%s ⇒ sms=%s callLog=%s callAudio=%s', (sdk, sms, callLog, callAudio) => {
    const caps = decideDeviceCapabilities(evidence({ sdk }));
    expect(caps.smsHistory.state).toBe(sms);
    expect(caps.callLogHistory.state).toBe(callLog);
    expect(caps.callAudio.state).toBe(callAudio);
    // 彩信与短信同门槛（READ_SMS），无证据时同升降
    expect(caps.mmsHistory.state).toBe(sms);
  });

  it('常量对账 AOSP 版本（改常量必须同改注释里的引用分支）', () => {
    expect(SMS_HISTORY_MIN_SDK).toBe(29);
    expect(CALL_LOG_HISTORY_MIN_SDK).toBe(31);
    expect(CALL_AUDIO_MIN_SDK).toBe(30);
  });

  it('sdk 脏值（0/负数/非整数）归一为 null ⇒ 全 unknown fail-open', () => {
    for (const dirty of [0, -1, 2.5]) {
      const caps = decideDeviceCapabilities(evidence({ sdk: dirty }));
      expect(caps.sdk).toBeNull();
      expect(isAllUnknownCaps(caps)).toBe(true);
    }
  });
});

describe('decideDeviceCapabilities：实测优先于先验', () => {
  it('content 探测 ok ⇒ 即使 SDK 低于矩阵也判 supported（运行时证据赢）', () => {
    const caps = decideDeviceCapabilities(evidence({
      sdk: 28,
      contentProbes: { sms: 'ok', callLog: null, mms: null },
    }));
    expect(caps.smsHistory.state).toBe('supported');
    expect(caps.mmsHistory.state).toBe('unsupported'); // 未探到的仍回落先验
  });
  it('content 探测 permission-denied ⇒ 即使 SDK 高于矩阵也判 unsupported', () => {
    const caps = decideDeviceCapabilities(evidence({
      sdk: 33,
      contentProbes: { sms: 'permission-denied', callLog: null, mms: null },
    }));
    expect(caps.smsHistory.state).toBe('unsupported');
  });
  it('provider-error ⇒ unknown（本轮报错不下结论），并优先于先验 supported', () => {
    const caps = decideDeviceCapabilities(evidence({
      sdk: 33,
      contentProbes: { sms: 'provider-error', callLog: null, mms: null },
    }));
    expect(caps.smsHistory.state).toBe('unknown');
  });
  it('dumpsys 声明缺失 ⇒ unsupported（比先验更硬）', () => {
    const caps = decideDeviceCapabilities(evidence({
      sdk: 33,
      requested: EMPTY_SET,
      granted: EMPTY_SET,
    }));
    expect(caps.smsHistory.state).toBe('unsupported');
    expect(caps.callLogHistory.state).toBe('unsupported');
  });
  it('已声明未授予（granted=false）⇒ unknown，不武断判死', () => {
    const caps = decideDeviceCapabilities(evidence({
      sdk: 33,
      requested: new Set(['READ_SMS', 'READ_CALL_LOG', 'CAPTURE_AUDIO_OUTPUT']),
      granted: EMPTY_SET,
    }));
    expect(caps.smsHistory.state).toBe('unknown');
    expect(caps.callAudio.state).toBe('unknown');
  });
  it('授予实测在案 ⇒ callAudio supported（sdk≥30 + CAPTURE_AUDIO_OUTPUT ∧ RECORD_AUDIO 双条件）', () => {
    const caps = decideDeviceCapabilities(evidence({
      sdk: 33,
      requested: new Set(['CAPTURE_AUDIO_OUTPUT', 'RECORD_AUDIO']),
      granted: new Set(['CAPTURE_AUDIO_OUTPUT', 'RECORD_AUDIO']),
    }));
    expect(caps.callAudio.state).toBe('supported');
  });
  it('评审轮 P2：只授 CAPTURE_AUDIO_OUTPUT（缺 RECORD_AUDIO）⇒ unknown（双条件不齐不武断）', () => {
    const caps = decideDeviceCapabilities(evidence({
      sdk: 33,
      requested: new Set(['CAPTURE_AUDIO_OUTPUT', 'RECORD_AUDIO']),
      granted: new Set(['CAPTURE_AUDIO_OUTPUT']),
    }));
    expect(caps.callAudio.state).toBe('unknown');
  });
  it('评审轮 P2：只授 RECORD_AUDIO（缺 CAPTURE_AUDIO_OUTPUT）⇒ unknown', () => {
    const caps = decideDeviceCapabilities(evidence({
      sdk: 33,
      requested: new Set(['CAPTURE_AUDIO_OUTPUT', 'RECORD_AUDIO']),
      granted: new Set(['RECORD_AUDIO']),
    }));
    expect(caps.callAudio.state).toBe('unknown');
  });
});

describe('MIUI 录音导入三态 + 快照记账', () => {
  it.each([
    [true, 'supported'],
    [false, 'unsupported'],
    [null, 'unknown'],
  ] as const)('miuiDirOk=%s ⇒ %s', (ok, want) => {
    expect(decideDeviceCapabilities(evidence({ miuiDirOk: ok })).miuiRecordingImport.state).toBe(want);
  });
  it('checkedAt 注入定值；缺省取当下（时间由调用方注入，纯函数零 IO）', () => {
    expect(decideDeviceCapabilities(evidence({ checkedAt: 42 })).checkedAt).toBe(42);
    expect(decideDeviceCapabilities(evidence({ checkedAt: 42 })).smsHistory.checkedAt).toBe(42);
    const now = Date.now();
    expect(decideDeviceCapabilities(evidence()).checkedAt).toBeGreaterThanOrEqual(now);
  });
});

describe('isAllUnknownCaps / 映射表', () => {
  it('全 unknown ⇒ true；任何一项非 unknown ⇒ false（缓存防假化石的判据）', () => {
    expect(isAllUnknownCaps(decideDeviceCapabilities(evidence()))).toBe(true);
    expect(isAllUnknownCaps(decideDeviceCapabilities(evidence({ sdk: 33 })))).toBe(false);
    expect(isAllUnknownCaps(null)).toBe(true);
  });
  it('CAPABILITY_KEY_FOR_SYNC_TYPE：同步类型 ⇄ 能力项唯一映射', () => {
    expect(CAPABILITY_KEY_FOR_SYNC_TYPE).toEqual({
      sms: 'smsHistory',
      calls: 'callLogHistory',
      mms: 'mmsHistory',
    });
  });
});
