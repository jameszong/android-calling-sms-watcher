/**
 * 设备能力模型（老机型兼容 L-A，2026-11-12）——零 IO 纯函数，唯一事实源。
 *
 * 背景（docs/开发任务书-老机型兼容-Android9-2026-11-12.md §1/§2，真机取证
 * Mi Note 3 / Android 9）：AOSP 里 `com.android.shell` 自身的权限清单逐版本不同——
 * 老机型上 `adb shell content query` 读不到短信/通话记录、scrcpy 也采不到通话音频。
 * 本模块把「版本先验 + 实测证据」合成一份判定（DeviceCapabilities）供全链路消费。
 *
 * 硬性规则：
 *  - **实测优先于先验**：content 探测 / dumpsys 权限快照 / MIUI 录音目录探测，
 *    有证据一律按证据办；证据缺失才回落 SDK 版本矩阵；全都没有 ⇒ unknown。
 *  - **unknown = fail-open**：消费方（自动同步裁剪 / 轮询短路 / 直采闸 / IPC）只能
 *    对显式 `unsupported` 主动降级，绝不得凭 unknown 猜测做坏事。
 *  - 没有「repairable」字段、没有「一键授权」：`pm grant com.android.shell …` 在
 *    Android 9 实测被拒（INJECT_EVENTS SecurityException），工具侧不存在开通口，
 *    承诺可修复只会误导（任务书 D2 裁决）。
 *  - 本文件零 IO（不碰 adb/fs/网络；时间戳由调用方注入，缺省才取 Date.now），
 *    全部判定可表驱动单测。IO 在 deviceCompatProbe.ts，缓存/并发合流在
 *    deviceCompatCache.ts，面向用户的展示文案归渲染层（L-C 另卡）。
 */

/* ==================== 类型 ==================== */

export type CapabilityState = 'supported' | 'unsupported' | 'unknown';

/** 单项能力判定结果（reason 是给日志/IPC 的朴素说明，最终用户文案由 L-C 映射） */
export interface CapabilityItem {
  state: CapabilityState;
  reason: string;
  /** 本结论的取证时刻（ms 时间戳） */
  checkedAt: number;
}

/**
 * 一次 `content query` 探测的结局（按 stderr/输出归类；见 classifyContentQueryFailure）：
 *  - 'ok'               成功执行（有行或空集都算可读）；
 *  - 'permission-denied' 系统权限拒绝（Permission Denial / SecurityException / requires…）；
 *  - 'provider-error'    provider 报错但非权限成因（Error while accessing provider）；
 *  - null                本轮没拿到可用证据（adb 失败/超时），不表态。
 */
export type ContentProbeOutcome = 'ok' | 'permission-denied' | 'provider-error' | null;

export interface ContentProbes {
  sms: ContentProbeOutcome;
  callLog: ContentProbeOutcome;
  mms: ContentProbeOutcome;
}

/** 一台物理设备的能力快照（进程级缓存的值对象；IPC device:capabilities 直接回传它） */
export interface DeviceCapabilities {
  /** 取证时的 transport serial（裸串，仅溯源展示用） */
  serial: string | null;
  /** ro.build.version.sdk；读不到 = null */
  sdk: number | null;
  release: string | null;
  model: string | null;
  smsHistory: CapabilityItem;
  callLogHistory: CapabilityItem;
  mmsHistory: CapabilityItem;
  callAudio: CapabilityItem;
  miuiRecordingImport: CapabilityItem;
  /** 整份快照的取证时刻（各 item 的 checkedAt 同值） */
  checkedAt: number;
}

/** decideDeviceCapabilities 的证据入参（形状与设备取证层产出对齐） */
export interface CapabilityEvidence {
  serial?: string | null;
  /** SDK 整数或 null（脏值/读不到一律先归一成 null 再进判定） */
  sdk: number | null;
  release?: string | null;
  model?: string | null;
  /** com.android.shell dumpsys 里出现的权限短名集合（剥 android.permission. 前缀）；null = 无证据 */
  requested: Set<string> | null;
  /** 其中 granted=true 的子集；null = 无证据 */
  granted: Set<string> | null;
  /** 三类 content 探测的实测结局 */
  contentProbes?: Partial<ContentProbes> | null;
  /** MIUI 通话录音目录 shell 可读（true/false）；null = 没探到（设备无响应） */
  miuiDirOk: boolean | null;
  /** 取证时刻（测试注入定值；缺省 Date.now()） */
  checkedAt?: number;
}

/* ==================== 版本矩阵（先验；AOSP 源码对账引用） ==================== */

/**
 * `adb shell content query content://sms` 可读的最低 SDK = com.android.shell 首次声明
 * READ_SMS 的版本（Android 10）。逐 release 对比 packages/Shell/AndroidManifest.xml：
 *  - android10-release 起含 `<uses-permission android:name="android.permission.READ_SMS"/>`；
 *  - android9-release (P) 没有 READ_SMS / READ_CALL_LOG / CAPTURE_AUDIO_OUTPUT。
 * 引用：https://cs.android.com/android/platform/superproject/+/android10-release:packages/Shell/AndroidManifest.xml
 */
export const SMS_HISTORY_MIN_SDK = 29;

/** READ_CALL_LOG 首次进入 shell 的版本（Android 12，AOSP 12-release 同 URL 换 release 分支） */
export const CALL_LOG_HISTORY_MIN_SDK = 31;

/**
 * scrcpy 通话音频直采的最低 SDK = shell 首次声明 RECORD_AUDIO + CAPTURE_AUDIO_OUTPUT
 * 的版本（Android 11）。scrcpy 自身在 A10- 打印
 * `Audio disabled: it is not supported before Android 11`（任务书 §2 实测一致）。
 */
export const CALL_AUDIO_MIN_SDK = 30;

/** 权限短名（与 parseShellPermissionDump 剥前缀后的名字一致） */
const PERM_READ_SMS = 'READ_SMS';
const PERM_READ_CALL_LOG = 'READ_CALL_LOG';
const PERM_CAPTURE_AUDIO_OUTPUT = 'CAPTURE_AUDIO_OUTPUT';
const PERM_RECORD_AUDIO = 'RECORD_AUDIO';

/**
 * sync data_type ⇄ 能力项键的唯一映射（deviceMonitor 自动同步裁剪/水位去毒、
 * 任何按 data_type 查能力的消费方都走这里，禁止各处再抄一份 switch）。
 */
export const CAPABILITY_KEY_FOR_SYNC_TYPE: Record<'sms' | 'calls' | 'mms', keyof DeviceCapabilities> = {
  sms: 'smsHistory',
  calls: 'callLogHistory',
  mms: 'mmsHistory',
};

/* ==================== content query 失败归类 ==================== */

/**
 * 把一次 content query 的输出/stderr 归类成结构化失败。
 *
 * ⚠ 坑根源（任务书 §1.2）：Android 的 `content` 命令**吞掉一切异常并照常 exit 0**，
 * 错误文本走 stderr，旧代码按「exit 0 ⇒ 成功」把错误当 0 行数据落账
 * （被污染成「0 条已同步」水位）。判定顺序有意：**权限特征先于 provider 泛化特征**
 * （真实 A9 stderr 同时含「Error while accessing provider」与 SecurityException，
 * 归权限更准）。
 * @returns 命中错误特征时的类别；空/无文本 ⇒ null（压根没东西可归类）；
 *          非空但无特征 ⇒ 'unknown'（调用方自行决定：探测层不当权限失败，同步层不当错误文本）
 */
export function classifyContentQueryFailure(
  text: string | null | undefined,
): 'permission-denied' | 'provider-error' | 'unknown' | null {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (!t) return null;
  if (/Permission Denial|SecurityException|requires\s+android\.permission\./i.test(t)) {
    return 'permission-denied';
  }
  if (/Error while accessing provider/i.test(t)) {
    return 'provider-error';
  }
  return 'unknown';
}

/* ==================== shell 权限 dump 解析 ==================== */

export interface ShellPermissionSnapshot {
  /** dump 里出现的 android.permission.* 短名（视为「已声明/已请求」） */
  requested: Set<string>;
  /** 其中 `granted=true` 的子集 */
  granted: Set<string>;
}

/**
 * 解析 `adb shell dumpsys package com.android.shell` 的权限快照。
 *
 * 容忍 AOSP 与 MIUI 的排版差异：条目行缩进深度不一；`requested permissions:` /
 * `install permissions:` / `runtime permissions:` 各节都收；行形态既有裸
 * `android.permission.FOO`（requested 节），也有 `android.permission.FOO: granted=true`
 * （install/runtime 节，后缀可再挂 `, flags=[…]`）。权限名一律英文匹配、剥前缀存短名。
 * 纯文本进、集合出，解析失败给空集合（是否「无证据」由调用方按输出可用性决定，
 * 见 deviceCompatProbe 的 extract 守卫）。
 */
export function parseShellPermissionDump(
  text: string | null | undefined,
): ShellPermissionSnapshot {
  const requested = new Set<string>();
  const granted = new Set<string>();
  if (typeof text !== 'string' || !text) return { requested, granted };
  const re = /android\.permission\.([A-Za-z0-9_]+)(?:\s*[:,]\s*granted\s*=\s*(true|false))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const name = m[1];
    if (!name) continue;
    requested.add(name);
    if (m[2] === 'true') granted.add(name);
  }
  return { requested, granted };
}

/* ==================== 能力判定（纯决策） ==================== */

function sdkPriorItem(
  sdk: number | null,
  minSdk: number,
  permission: string,
  checkedAt: number,
): CapabilityItem {
  if (sdk === null) {
    return { state: 'unknown', reason: '拿不到运行时证据，也读不到系统版本（fail-open 维持现状）', checkedAt };
  }
  if (sdk >= minSdk) {
    return { state: 'supported', reason: `SDK ${sdk} ≥ ${minSdk}，${permission} 按版本矩阵先验应可用`, checkedAt };
  }
  return { state: 'unsupported', reason: `SDK ${sdk} < ${minSdk}，该版本 ADB Shell 未声明 ${permission}（版本矩阵）`, checkedAt };
}

/**
 * 历史读取类（sms/callLog/mms）的单项判定。优先级：
 * 实测 content 探测 > dumpsys 权限证据 > SDK 版本先验 > unknown。
 * mms 与 sms 共用 READ_SMS 门槛：Telephony provider 对 `content://mms` 的 shell 读
 * 同样以 READ_SMS 放行（AOSP 10 同批引入），运行期证据单独探测、各走各的。
 */
function decideContentItem(
  probe: ContentProbeOutcome,
  permission: string,
  minSdk: number,
  label: string,
  evidence: CapabilityEvidence,
  checkedAt: number,
): CapabilityItem {
  if (probe === 'ok') {
    return { state: 'supported', reason: `content query 实测可读（${label}）`, checkedAt };
  }
  if (probe === 'permission-denied') {
    return { state: 'unsupported', reason: `系统拒绝了 ADB Shell 读取${label}（content query 报权限错误）`, checkedAt };
  }
  if (probe === 'provider-error') {
    return { state: 'unknown', reason: `${label} 的 content query 本轮报错，暂不下结论（按 unknown，下轮再探）`, checkedAt };
  }
  const { requested, granted, sdk } = evidence;
  if (requested !== null) {
    if (!requested.has(permission)) {
      return {
        state: 'unsupported',
        reason: `ADB Shell 包未声明 ${permission}（${label}在系统层不可读，工具侧无法开通）`,
        checkedAt,
      };
    }
    if (granted !== null) {
      if (granted.has(permission)) {
        return { state: 'supported', reason: `ADB Shell 已授予 ${permission}（dumpsys 实测）`, checkedAt };
      }
      return { state: 'unknown', reason: `${permission} 已声明但未授予（dumpsys 实测 granted=false），保守按 unknown`, checkedAt };
    }
    // requested 有而 granted 集缺失：dump 不完整，回落先验
  }
  return sdkPriorItem(sdk, minSdk, permission, checkedAt);
}

/**
 * 直采通话音频（scrcpy）判定。任务书口径（评审轮 P2 补齐 RECORD_AUDIO 合取）：
 * supported 需 **sdk ≥ 30 且 CAPTURE_AUDIO_OUTPUT 与 RECORD_AUDIO 均在 granted** 两条同真
 * （A13 AOSP Shell 两权限都有；只有 CAPTURE 没有 RECORD 属证据异常，保守按 unknown，
 * 绝不误拦——红线：unknown fail-open）；
 * unsupported 仅当 **sdk < 30**（scrcpy 自家提示实证的硬门槛）；
 * 其余（版本读不到 / 权限证据缺失 / A11+ 但 dump 未见双授予）一律 unknown。
 */
function decideCallAudio(evidence: CapabilityEvidence, checkedAt: number): CapabilityItem {
  const { sdk, granted } = evidence;
  if (sdk !== null && sdk < CALL_AUDIO_MIN_SDK) {
    return {
      state: 'unsupported',
      reason: `SDK ${sdk} < ${CALL_AUDIO_MIN_SDK}，scrcpy 通话音频直采不可用（Android 11 起才支持）`,
      checkedAt,
    };
  }
  if (
    sdk !== null &&
    granted !== null &&
    granted.has(PERM_CAPTURE_AUDIO_OUTPUT) &&
    granted.has(PERM_RECORD_AUDIO)
  ) {
    return {
      state: 'supported',
      reason: 'ADB Shell 持有 CAPTURE_AUDIO_OUTPUT + RECORD_AUDIO，可直采通话音频',
      checkedAt,
    };
  }
  return { state: 'unknown', reason: '直采权限证据不足（版本或权限快照缺失），按 unknown 继续尝试', checkedAt };
}

/** MIUI 系统录音导入（M1）：目录 shell 可读是唯一证据（语义以 M1 实测为准） */
function decideMiui(miuiDirOk: boolean | null, checkedAt: number): CapabilityItem {
  if (miuiDirOk === true) {
    return { state: 'supported', reason: 'MIUI 通话录音目录 shell 可读（M1 自动录音导入可用）', checkedAt };
  }
  if (miuiDirOk === false) {
    return { state: 'unsupported', reason: '通话录音目录不存在或不可读（非 MIUI 设备或未开自动录音）', checkedAt };
  }
  return { state: 'unknown', reason: '录音目录未能探测（设备无响应），暂不下结论', checkedAt };
}

/** 归一证据里的 sdk 脏值（非正整数 ⇒ null 走无先验路径） */
function normalizeSdk(raw: number | null | undefined): number | null {
  return typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : null;
}

/**
 * 核心决策：证据 ⇒ 完整能力快照。永远不抛；证据越全结论越硬，全缺 ⇒ 全 unknown。
 */
export function decideDeviceCapabilities(evidence: CapabilityEvidence): DeviceCapabilities {
  const checkedAt = typeof evidence.checkedAt === 'number' ? evidence.checkedAt : Date.now();
  const sdk = normalizeSdk(evidence.sdk);
  const normalized: CapabilityEvidence = {
    ...evidence,
    sdk,
    requested: evidence.requested ?? null,
    granted: evidence.granted ?? null,
  };
  const probes = evidence.contentProbes ?? {};
  return {
    serial: evidence.serial ?? null,
    sdk,
    release: evidence.release ?? null,
    model: evidence.model ?? null,
    smsHistory: decideContentItem(
      probes.sms ?? null, PERM_READ_SMS, SMS_HISTORY_MIN_SDK, '短信', normalized, checkedAt,
    ),
    // 彩信与短信同权限（READ_SMS，AOSP 10 同批；见 decideContentItem 注释），但探测独立、结论独立。
    mmsHistory: decideContentItem(
      probes.mms ?? null, PERM_READ_SMS, SMS_HISTORY_MIN_SDK, '彩信', normalized, checkedAt,
    ),
    callLogHistory: decideContentItem(
      probes.callLog ?? null, PERM_READ_CALL_LOG, CALL_LOG_HISTORY_MIN_SDK, '通话记录', normalized, checkedAt,
    ),
    callAudio: decideCallAudio(normalized, checkedAt),
    miuiRecordingImport: decideMiui(evidence.miuiDirOk ?? null, checkedAt),
    checkedAt,
  };
}

/**
 * 五项全 unknown ＝ 「这台机本轮完全没探到」——缓存层据此**不落缓存条目**，
 * 防止把一次 adb 抖动固化成 10 分钟的假化石（红线：unknown 不得永久化）。
 */
export function isAllUnknownCaps(caps: DeviceCapabilities | null | undefined): boolean {
  if (!caps) return true;
  return (
    caps.smsHistory.state === 'unknown' &&
    caps.callLogHistory.state === 'unknown' &&
    caps.mmsHistory.state === 'unknown' &&
    caps.callAudio.state === 'unknown' &&
    caps.miuiRecordingImport.state === 'unknown'
  );
}
