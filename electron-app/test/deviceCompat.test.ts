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
  historyReadViaHelper,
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

/* ==================== B2：辅助 APK overlay（2026-11-13） ==================== */

const HELPER_OK = {
  available: true,
  installed: true,
  providerOk: true,
  smsMaxId: 100,
  smsCount: 50,
  callMaxId: 20,
  callCount: 8,
  reason: '辅助 APK 已授权（status 探测可读）',
};
/** A9 形态的系统证据：sms/callLog 实测被拒、mms 也被拒 */
const A9_DENIED = { sdk: 28, contentProbes: { sms: 'permission-denied' as const, callLog: 'permission-denied' as const, mms: 'permission-denied' as const } };

describe('B2 applyHelperOverlay：providerOk 只把系统 unsupported 改写为 supported+via=helper', () => {
  it('A9 三类全被拒 + helper 授权 ⇒ sms/calls 标 supported(via=helper)，mms 不动（B1 无彩信通道）', () => {
    const caps = decideDeviceCapabilities(evidence({ ...A9_DENIED, helper: HELPER_OK }));
    expect(caps.smsHistory.state).toBe('supported');
    expect(caps.smsHistory.via).toBe('helper');
    expect(caps.callLogHistory.state).toBe('supported');
    expect(caps.callLogHistory.via).toBe('helper');
    expect(caps.mmsHistory.state).toBe('unsupported');
    expect(caps.mmsHistory.via).toBeUndefined();
    expect(caps.smsHistory.reason).toContain('辅助 APK 已授权');
    expect(caps.helper.state).toBe('supported');
  });

  it('单侧 status 不可读（-1 归 null）⇒ 该侧不 overlay——providerOk 整体 true 也不谎报该侧', () => {
    const caps = decideDeviceCapabilities(evidence({
      ...A9_DENIED,
      helper: { ...HELPER_OK, smsMaxId: null, smsCount: null },
    }));
    expect(caps.smsHistory.state).toBe('unsupported');
    expect(caps.smsHistory.via).toBeUndefined();
    expect(caps.callLogHistory.state).toBe('supported');
    expect(caps.callLogHistory.via).toBe('helper');
  });

  it('系统通道本来就 supported/unknown ⇒ 一律不动（A13 零回归 + fail-open 纪律）', () => {
    const supported = decideDeviceCapabilities(evidence({
      sdk: 33, contentProbes: { sms: 'ok', callLog: 'ok', mms: 'ok' }, helper: HELPER_OK,
    }));
    expect(supported.smsHistory.state).toBe('supported');
    expect(supported.smsHistory.via).toBeUndefined(); // supported 来自实测系统通道，不带 helper 标记
    const unknown = decideDeviceCapabilities(evidence({
      sdk: null, contentProbes: { sms: 'provider-error', callLog: null, mms: null }, helper: HELPER_OK,
    }));
    expect(unknown.smsHistory.state).toBe('unknown'); // provider-error ⇒ 不借 helper 翻案
    expect(unknown.smsHistory.via).toBeUndefined();
    expect(unknown.callLogHistory.state).toBe('unknown'); // 无实测证据 + sdk null ⇒ 先验也缺位
    expect(unknown.callLogHistory.via).toBeUndefined();
  });

  it('无 helper 证据（L-A 老调用方）⇒ 五项与 via 形状逐字节不变 + helper 条目 unknown', () => {
    const caps = decideDeviceCapabilities(evidence(A9_DENIED));
    expect(caps.smsHistory.via).toBeUndefined();
    expect(caps.smsHistory.state).toBe('unsupported');
    expect(caps.helper.state).toBe('unknown');
    expect(caps.helper.providerOk).toBe(false);
    expect(caps.helper.installed).toBe(false);
    expect(caps.helper.reason).toContain('未探测');
  });

  it('helper 条目四态判定（supported/unknown-未授权/unknown-够不着/unsupported-未装）', () => {
    expect(decideDeviceCapabilities(evidence({ ...A9_DENIED, helper: HELPER_OK })).helper.state).toBe('supported');
    expect(decideDeviceCapabilities(evidence({
      ...A9_DENIED, helper: { ...HELPER_OK, providerOk: false },
    })).helper.state).toBe('unknown');
    expect(decideDeviceCapabilities(evidence({
      ...A9_DENIED, helper: { ...HELPER_OK, providerOk: false, available: false },
    })).helper.state).toBe('unknown');
    expect(decideDeviceCapabilities(evidence({
      ...A9_DENIED, helper: { ...HELPER_OK, providerOk: false, installed: false },
    })).helper.state).toBe('unsupported');
  });
});

/* ============ B2 微修（2026-11-13）：按侧可读证据 smsOk/callOk 独立 overlay ============ */

describe('B2 微修 applyHelperOverlay：status 聚合被拒但逐行可读 ⇒ 该侧照样升级', () => {
  /** 真机形态：status 通话侧 -1（callMaxId 由逐行 DESC 取回 113），短信侧 status 正常 */
  const HELPER_CALL_ROWS_ONLY = {
    ...HELPER_OK,
    smsOk: true,
    callOk: true,
    callMaxId: 113,
    callCount: null,
    reason: '辅助 APK 已授权（通话侧 status 聚合不可用，逐行可读）',
  };
  it('status call=-1 + calllog 逐行 max 成功 ⇒ callLogHistory supported(via=helper)，mms 仍不动', () => {
    const caps = decideDeviceCapabilities(evidence({ ...A9_DENIED, helper: HELPER_CALL_ROWS_ONLY }));
    expect(caps.callLogHistory.state).toBe('supported');
    expect(caps.callLogHistory.via).toBe('helper');
    expect(caps.smsHistory.state).toBe('supported');
    expect(caps.smsHistory.via).toBe('helper');
    expect(caps.mmsHistory.state).toBe('unsupported');
    expect(caps.mmsHistory.via).toBeUndefined();
    expect(caps.helper.state).toBe('supported');
    expect(historyReadViaHelper(caps, 'calls')).toBe(true);
    expect(historyReadViaHelper(caps, 'sms')).toBe(true);
    expect(historyReadViaHelper(caps, 'mms')).toBe(false);
  });

  it('按侧独立：callOk=false 不牵连 smsOk=true（各自判各自的，不连坐也不谎报）', () => {
    const caps = decideDeviceCapabilities(evidence({
      ...A9_DENIED,
      helper: { ...HELPER_OK, smsOk: true, callOk: false, callMaxId: null, callCount: null },
    }));
    expect(caps.smsHistory.state).toBe('supported');
    expect(caps.smsHistory.via).toBe('helper');
    expect(caps.callLogHistory.state).toBe('unsupported');
    expect(caps.callLogHistory.via).toBeUndefined();
    expect(historyReadViaHelper(caps, 'calls')).toBe(false);
  });

  it('status 全 -1 且逐行也失败（providerOk=false + 两侧 ok=false）⇒ helper unknown、两项 unsupported', () => {
    const caps = decideDeviceCapabilities(evidence({
      ...A9_DENIED,
      helper: {
        available: true, installed: true, providerOk: false,
        smsOk: false, callOk: false,
        smsMaxId: null, smsCount: null, callMaxId: null, callCount: null,
        reason: '辅助 APK provider 查询未放行：请在手机「权限中心」为它开启读取权限（一次性授权）',
      },
    }));
    expect(caps.helper.state).toBe('unknown');
    expect(caps.smsHistory.state).toBe('unsupported');
    expect(caps.callLogHistory.state).toBe('unsupported');
    expect(caps.smsHistory.via).toBeUndefined();
    expect(caps.callLogHistory.via).toBeUndefined();
    expect(historyReadViaHelper(caps, 'sms')).toBe(false);
    expect(historyReadViaHelper(caps, 'calls')).toBe(false);
  });

  it('空库逐行（max=0 + ok=true）⇒ 该侧升级：0 是合法读数，不是「无证据」', () => {
    const caps = decideDeviceCapabilities(evidence({
      ...A9_DENIED,
      helper: { ...HELPER_OK, smsOk: true, callOk: true, smsMaxId: 0, smsCount: 0, callMaxId: 0, callCount: 0 },
    }));
    expect(caps.callLogHistory.state).toBe('supported');
    expect(caps.callLogHistory.via).toBe('helper');
    expect(caps.smsHistory.via).toBe('helper');
  });

  it('矛盾证据（providerOk=false 但 ok=true）⇒ 不升级（门槛 fail-closed，红线：不伪造可读）', () => {
    const caps = decideDeviceCapabilities(evidence({
      ...A9_DENIED,
      helper: { ...HELPER_OK, providerOk: false, smsOk: true, callOk: true },
    }));
    expect(caps.smsHistory.state).toBe('unsupported');
    expect(caps.callLogHistory.state).toBe('unsupported');
  });

  it('ok 旗标缺位（老证据形状/老缓存快照）⇒ 回落 status max 原口径，逐字节等价 B2 主波', () => {
    // smsMaxId=null 且无 smsOk ⇒ 不升级（与上方旧测试同一断言）
    const legacy = decideDeviceCapabilities(evidence({ ...A9_DENIED, helper: { ...HELPER_OK, smsMaxId: null } }));
    expect(legacy.smsHistory.state).toBe('unsupported');
    expect(legacy.callLogHistory.via).toBe('helper');
    // 同样缺旗标、max 有值 ⇒ 升级（旧口径的正路）
    const legacyOk = decideDeviceCapabilities(evidence({ ...A9_DENIED, helper: { ...HELPER_OK } }));
    expect(legacyOk.smsHistory.via).toBe('helper');
    // 旗标显式 false 而 max 有值（新证据优先于旧回落）⇒ 不升级
    const veto = decideDeviceCapabilities(evidence({ ...A9_DENIED, helper: { ...HELPER_OK, smsOk: false } }));
    expect(veto.smsHistory.state).toBe('unsupported');
    expect(veto.smsHistory.via).toBeUndefined();
  });

  it('A13 零回归：系统通道 supported 时 smsOk/callOk 一律不改道（谓词恒 false）', () => {
    const a13 = decideDeviceCapabilities(evidence({
      sdk: 33, contentProbes: { sms: 'ok', callLog: 'ok', mms: 'ok' }, helper: HELPER_CALL_ROWS_ONLY,
    }));
    expect(a13.smsHistory.via).toBeUndefined();
    expect(a13.callLogHistory.via).toBeUndefined();
    expect(historyReadViaHelper(a13, 'sms')).toBe(false);
    expect(historyReadViaHelper(a13, 'calls')).toBe(false);
  });
});

describe('B2 historyReadViaHelper：消费谓词唯一出处', () => {
  it.each([
    // [type, 期望]：A9+helperOk 下 sms/calls 走 helper，mms 永远不走
    ['sms', true],
    ['calls', true],
    ['mms', false],
  ] as const)('A9+helperOk ⇒ %s ⇒ %s', (type, want) => {
    const caps = decideDeviceCapabilities(evidence({ ...A9_DENIED, helper: HELPER_OK }));
    expect(historyReadViaHelper(caps, type)).toBe(want);
  });
  it('caps null / 未授权 / A13 真 supported ⇒ 全 false（现行路径逐字保留）', () => {
    expect(historyReadViaHelper(null, 'sms')).toBe(false);
    expect(historyReadViaHelper(decideDeviceCapabilities(evidence(A9_DENIED)), 'sms')).toBe(false);
    const a13 = decideDeviceCapabilities(evidence({
      sdk: 33, contentProbes: { sms: 'ok', callLog: 'ok', mms: 'ok' }, helper: HELPER_OK,
    }));
    expect(historyReadViaHelper(a13, 'sms')).toBe(false);
    expect(historyReadViaHelper(a13, 'calls')).toBe(false);
  });
});

describe('B2 isAllUnknownCaps：helper 条目进防假化石判定', () => {
  it('其余全 unknown + helper 够不着（unknown）⇒ 仍不落缓存', () => {
    expect(isAllUnknownCaps(decideDeviceCapabilities(evidence({
      helper: { ...HELPER_OK, providerOk: false, available: false },
    })))).toBe(true);
  });
  it('其余全 unknown + helper 证实未装（unsupported 是硬事实）⇒ 允许落缓存', () => {
    expect(isAllUnknownCaps(decideDeviceCapabilities(evidence({
      helper: { ...HELPER_OK, providerOk: false, installed: false },
    })))).toBe(false);
  });
  it('旧缓存快照缺 helper 字段（undefined）⇒ 视作 unknown（宁重探不固化）', () => {
    const legacyCaps = decideDeviceCapabilities(evidence());
    delete (legacyCaps as Partial<typeof legacyCaps>).helper;
    expect(isAllUnknownCaps(legacyCaps)).toBe(true);
  });
});
