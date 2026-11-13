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
 *  - **B2（2026-11-13）辅助 APK**：helper providerOk 且系统通道判 unsupported 时，
 *    smsHistory/callLogHistory 标 supported + via='helper'（applyHelperOverlay 唯一
 *    出处；消费谓词 historyReadViaHelper）。**按侧独立**（B2 微修）：helper 证据带
 *    smsOk/callOk，某侧 status 聚合被 MIUI 拒（call_max_id=-1）但逐行查询读通 ⇒ 该侧
 *    照样升级。helper 不覆盖 mms（B1 无彩信通道）；
 *    「装而未授权/够不着」归 unknown 不误报可读。IO 在 src/helper/helperClient.ts，
 *    deviceCompatProbe 每轮取证注入 evidence.helper。
 *  - 本文件零 IO（不碰 adb/fs/网络；时间戳由调用方注入，缺省才取 Date.now），
 *    全部判定可表驱动单测。IO 在 deviceCompatProbe.ts，缓存/并发合流在
 *    deviceCompatCache.ts，面向用户的展示文案归渲染层（L-C 另卡）。
 */

/* ==================== 类型 ==================== */

export type CapabilityState = 'supported' | 'unsupported' | 'unknown';

/**
 * 单项能力判定结果（reason 是给日志/IPC 的朴素说明，最终用户文案由 L-C 映射）。
 * via='helper'（B2，2026-11-13）：该项 supported 的**实际出处是辅助 APK 通道**
 * （系统 provider 仍被拒）。缺省 = 无此标记（系统通道判定，L-A 语义逐字节不变）。
 * 消费方（deviceMonitor 轮询路由 / SyncManager helper 分支）只认
 * `state==='supported' && via==='helper'`，判定唯一出处 = 本文件的 applyHelperOverlay。
 */
export interface CapabilityItem {
  state: CapabilityState;
  reason: string;
  /** 本结论的取证时刻（ms 时间戳） */
  checkedAt: number;
  /** B2：supported 结论来自辅助 APK 通道时置 'helper'（其余一律不带该键） */
  via?: 'helper';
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

/**
 * B2（辅助 APK）probeHelper 的取证结果（纯数据；IO 在 src/helper/helperClient.ts）。
 *  - available  ：本轮 adb 是否真的够得着设备（false = pm path 超时/设备离线——
 *    此时**不得**把结论说成「未安装/未授权」，缓存层也不该把它当硬证据；
 *    unknown 不得永久化纪律的 helper 侧对应物）；
 *  - installed  ：`pm path` 找到 APK（available=false 时恒 false=无从证实）；
 *  - providerOk ：**至少一侧可读**（B2 微修口径；空库 0 行/0 计数也算 ok=可读）。
 *    旧证据形状里它等于「/status 可读且四字段非全 -1」，新口径是其超集（status 全通时
 *    两侧 ok 同时为真 ⇒ providerOk 逐字等价），既有消费面（decideHelperItem/overlay 门槛）
 *    语义不变；
 *  - smsOk/callOk（**additive**，2026-11-13 微修）：按侧可读证据——status 该侧 max ≥0
 *    直接成立，否则由一次 `_id DESC` 逐行查询定该案（MIUI 12 实测会拒通话侧聚合而放行
 *    逐行）。`false`=该侧 status 与逐行都不通；**缺键**=该侧没表态（老证据/老缓存快照）
 *    ⇒ 判定回落「该侧 status max 非 null」原口径（helperSideReadable 唯一出处）；
 *  - sms/call 四值：status 能给的来自 /status，status 给不了的侧由逐行查询补真值
 *    （逐行读通但空表 ⇒ max 记 0）；-1（该侧未授权/聚合失败且逐行也不通）⇒ null；
 *  - reason     ：面向日志/IPC 的朴素说明（providerOk=false 时指向具体成因；按侧兜底
 *    成功时如实写「通话侧 status 聚合不可用，逐行可读」）。
 */
export interface HelperProbeResult {
  available: boolean;
  installed: boolean;
  providerOk: boolean;
  /** 该侧可读证据（短信侧）；undefined = 未表态（老证据形状，回落 max 口径） */
  smsOk?: boolean;
  /** 该侧可读证据（通话侧）；undefined = 未表态（老证据形状，回落 max 口径） */
  callOk?: boolean;
  smsMaxId: number | null;
  smsCount: number | null;
  callMaxId: number | null;
  callCount: number | null;
  reason: string;
}

/**
 * 能力快照里的辅助 APK 条目（device:capabilities 原样透传渲染层；展示文案归 L-C）。
 * state 判定（唯一出处 = decideHelperItem）：
 *  - providerOk ⇒ supported；
 *  - 够不着设备 / 本轮没探 ⇒ unknown（fail-open）；
 *  - 装而未授权（providerOk=false 且 installed=true）⇒ unknown（可翻案，不误报可读也不判死）；
 *  - 证实未安装 ⇒ unsupported（工具不静默安装，现状如实）。
 */
export interface HelperCapabilityInfo extends HelperProbeResult {
  state: CapabilityState;
  /** 本结论的取证时刻（与其他 item 同值） */
  checkedAt: number;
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
  /**
   * B2（辅助 APK）：辅助通道的能力条目（无证据 ⇒ state='unknown'、installed/providerOk=false，
   * fail-open，消费方一切按现行路径走）。providerOk 且系统通道判 unsupported 时，
   * smsHistory/callLogHistory 会被 applyHelperOverlay **按各自的侧**标为 supported + via='helper'
   *（判定唯一出处，消费谓词 = historyReadViaHelper；一侧 status 聚合被拒而逐行可读时，
   * 只有那一侧照样升级，另一侧不受牵连）。mms 永不被 helper 覆盖（B1 无 MMS 通道）。
   */
  helper: HelperCapabilityInfo;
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
  /**
   * B2（辅助 APK）：probeHelper 的取证结果（deviceCompatProbe 每轮必带；
   * 缺省 = 老调用方/单测没接线 helper 探测 ⇒ helper 条目按 unknown fail-open，
   * 五项判定与 L-A 逐字节一致）。
   */
  helper?: HelperProbeResult | null;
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

/* ==================== B2：辅助 APK（老机型的短信/话单读取通道） ==================== */

/** 无证据时的 helper 条目（state=unknown fail-open；installed/providerOk 一律 false 不谎报） */
function unknownHelperItem(reason: string, checkedAt: number): HelperCapabilityInfo {
  return {
    state: 'unknown',
    available: false,
    installed: false,
    providerOk: false,
    smsMaxId: null,
    smsCount: null,
    callMaxId: null,
    callCount: null,
    reason,
    checkedAt,
  };
}

/**
 * helper 条目判定（证据 → state）：判定纪律见 HelperCapabilityInfo 注释。
 * 「装而未授权」与「够不着」都归 unknown（可翻案，不误报可读、也不永久判死）；
 * 「证实未安装」归 unsupported（用户自行安装前这就是事实，且工具不静默安装）。
 */
function decideHelperItem(helper: HelperProbeResult | null | undefined, checkedAt: number): HelperCapabilityInfo {
  if (!helper) return unknownHelperItem('本轮未探测辅助 APK（capability 合成时无 helper 证据）', checkedAt);
  if (helper.providerOk === true) {
    return { ...helper, state: 'supported', reason: helper.reason || '辅助 APK 已授权（status 探测可读）', checkedAt };
  }
  if (helper.available !== true) {
    return { ...helper, state: 'unknown', reason: helper.reason || '设备无响应，未能确认辅助 APK 状态（不表态）', checkedAt };
  }
  if (helper.installed === true) {
    return { ...helper, state: 'unknown', reason: helper.reason || '辅助 APK 已装但数据查询未放行（需在手机端完成一次性授权）', checkedAt };
  }
  return { ...helper, state: 'unsupported', reason: helper.reason || '未安装辅助 APK', checkedAt };
}

/**
 * 该侧是否真可读（B2 微修 2026-11-13，证据优先级唯一出处）：
 *  1. 显式按侧旗标（probeHelper 现产）：true ⇒ 可读（status 该侧给过读数，或逐行查询
 *     读通——MIUI 拒聚合不拒逐行的真机形态）；false ⇒ 不可读（status 与逐行都不通）；
 *  2. 旗标缺位（老证据形状 / 老缓存快照 / 手工构造的单测夹具）⇒ 回落 B2 主波原口径
 *     「该侧 status max 非 null」，逐字节等价，不误伤旧调用方。
 * 两种口径都是 fail-closed：拿不到该侧证据就不谎报可读，providerOk 整体 true 也不行。
 */
function helperSideReadable(
  helper: HelperProbeResult,
  sideOk: 'smsOk' | 'callOk',
  sideMax: 'smsMaxId' | 'callMaxId',
): boolean {
  const ok = helper[sideOk];
  if (ok === true) return true;
  if (ok === false) return false;
  return helper[sideMax] !== null && helper[sideMax] !== undefined;
}

/**
 * B2 叠加规则（唯一出处）：系统通道被判 **unsupported**（实测被拒/权限清单缺失）且
 * helper providerOk、**该侧可读**（helperSideReadable）⇒ 把该项改写为
 * supported + via='helper'。
 *  - unknown/supported 项不动（fail-open 纪律不变；系统本就可读的 A10+ 绝不改道，
 *    红线「A13 零回归」由此保证）；
 *  - 按侧独立：smsOk/callOk 各判各的（真机实证 MIUI 12 拒通话侧聚合而放行逐行查询，
 *    旧口径「providerOk 但某侧 max=null ⇒ 该侧不升级」会把这一侧永久埋没）；
 *  - 该侧不可读 ⇒ 不改写（证据不足不谎报可读）；
 *  - mms 永不调用本函数（B1 provider 只暴露 sms/calllog）。
 */
function applyHelperOverlay(
  item: CapabilityItem,
  helper: HelperProbeResult | null | undefined,
  sideOk: 'smsOk' | 'callOk',
  sideMax: 'smsMaxId' | 'callMaxId',
): CapabilityItem {
  if (!helper || helper.available !== true || helper.providerOk !== true) return item;
  if (item.state !== 'unsupported') return item;
  if (!helperSideReadable(helper, sideOk, sideMax)) return item;
  return {
    state: 'supported',
    reason: '辅助 APK 已授权（系统通道不可读，本项经辅助 APK 通道读取）',
    checkedAt: item.checkedAt,
    via: 'helper',
  };
}

/**
 * 该类历史此刻是否应走 helper 通道（deviceMonitor 轮询路由 / SyncManager helper 分支 /
 * 任何消费方的**唯一谓词**——判据只认 supported+via='helper'，而它只能由
 * applyHelperOverlay 产生，蕴含 providerOk 与该侧可读证据，各处不再另抄 providerOk/
 * smsOk/callOk/state 组合条件）。
 * mms 恒 false（helper 无彩信通道）。caps null ⇒ false（fail-open，现行路径逐字保留）。
 */
export function historyReadViaHelper(
  caps: DeviceCapabilities | null | undefined,
  type: 'sms' | 'calls' | 'mms',
): boolean {
  if (!caps || type === 'mms') return false;
  const item = type === 'sms' ? caps.smsHistory : caps.callLogHistory;
  return item.state === 'supported' && item.via === 'helper';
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
  const smsBase = decideContentItem(
    probes.sms ?? null, PERM_READ_SMS, SMS_HISTORY_MIN_SDK, '短信', normalized, checkedAt,
  );
  // 彩信与短信同权限（READ_SMS，AOSP 10 同批；见 decideContentItem 注释），但探测独立、结论独立。
  // ⚠ B2：helper **无彩信通道**（B1 provider 只暴露 sms/calllog），mmsHistory 永不叠加 overlay。
  const mmsBase = decideContentItem(
    probes.mms ?? null, PERM_READ_SMS, SMS_HISTORY_MIN_SDK, '彩信', normalized, checkedAt,
  );
  const callBase = decideContentItem(
    probes.callLog ?? null, PERM_READ_CALL_LOG, CALL_LOG_HISTORY_MIN_SDK, '通话记录', normalized, checkedAt,
  );
  return {
    serial: evidence.serial ?? null,
    sdk,
    release: evidence.release ?? null,
    model: evidence.model ?? null,
    smsHistory: applyHelperOverlay(smsBase, evidence.helper, 'smsOk', 'smsMaxId'),
    mmsHistory: mmsBase,
    callLogHistory: applyHelperOverlay(callBase, evidence.helper, 'callOk', 'callMaxId'),
    callAudio: decideCallAudio(normalized, checkedAt),
    miuiRecordingImport: decideMiui(evidence.miuiDirOk ?? null, checkedAt),
    helper: decideHelperItem(evidence.helper ?? null, checkedAt),
    checkedAt,
  };
}

/**
 * 五项全 unknown ＝ 「这台机本轮完全没探到」——缓存层据此**不落缓存条目**，
 * 防止把一次 adb 抖动固化成 10 分钟的假化石（红线：unknown 不得永久化）。
 * B2：helper 条目一并进判定（设备够不着时 helper 也 unknown，整份不落；
 * 证实未安装/已授权都是硬事实，允许落缓存）。旧缓存快照无 helper 字段 ⇒ 视作
 * unknown（宁重探不固化），可选链兜住 undefined。
 */
export function isAllUnknownCaps(caps: DeviceCapabilities | null | undefined): boolean {
  if (!caps) return true;
  return (
    caps.smsHistory.state === 'unknown' &&
    caps.callLogHistory.state === 'unknown' &&
    caps.mmsHistory.state === 'unknown' &&
    caps.callAudio.state === 'unknown' &&
    caps.miuiRecordingImport.state === 'unknown' &&
    (caps.helper?.state ?? 'unknown') === 'unknown'
  );
}
