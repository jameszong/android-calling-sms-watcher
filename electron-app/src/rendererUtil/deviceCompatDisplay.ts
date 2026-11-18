/**
 * 老机型兼容（L-C，2026-11-13）面向用户的文案与判据投影 —— 零运行时依赖纯函数，单一出处。
 *
 * 背景（docs/开发任务书-老机型兼容-Android9-2026-11-12.md §12）：后端 L-A 已把
 * 「版本先验 + 实测证据」合成 DeviceCapabilities（唯一事实源 src/deviceCompat.ts），
 * 同步 summary 各相位带 queryFailed/queryError；但这些结构化事实**不得**在组件里各写
 * 一遍判定——本模块是「能力三态 → 标签/颜色/指引」「queryFailed → 同步失败汇总」
 * 「MIUI 导入件 → 来源/单声道/时间轴呈现文案」的唯一出口（CLAUDE.md「一件事只允许一个出处」）。
 *
 * **M2 语义翻案（2026-11-13）**：后端 asrQueue 接通 MIUI 导入件的 MP3 帧切片转写
 * （存量 skipped 占位行启动迁移翻回 'none' 并入自动取数窗，见
 * src/db/callRecordingService.migrateMiuiSkippedPlaceholders），本模块「导入件不可转写」
 * 文案族（miuiTranscribeDisabledReason / miuiAsrSkippedLabel / miuiBatchTranscribeNote）
 * **整体退役**——复活它们即回归（test/components.lcCompatWiring.test.ts 文面禁词钉）。
 * 保留的 MIUI 呈现面全是 M2 后依然成立的事实：来源徽标、单声道注、时间轴空态/整片提示句、
 * 失败证据句与不冒充可播句。
 *
 * 硬性纪律：
 *  - 组件/stores 只 import 本模块函数转发，禁止另写 capability 判定或同步失败判定；
 *    （L-C 评审 P2-5 后「App 事件流同步完成一行」的拼装也收进本模块 syncCompletedEventParts，
 *    App.vue 只剩转发。）
 *  - **B2 辅助 APK（APM 辅助读取器）呈现同样单源在本模块**：helper 状态四态判定
 *    （已授权/待授权/未安装/未检测）、via='helper' 能力项标签后缀、系统通道被拒时的
 *    「辅助 APK 可读（授权后）」指引句、应用名/包名常量，组件零字面量（L-C 前端卡）。
 *    红线：available=false（本轮够不着设备）绝不渲染成「未安装/未授权」——后端
 *    decideHelperItem 把无证据归 unknown，本模块对应物是「未检测」中性态（不伪造）。
 *  - 文案不得承诺 `pm grant` / 「USB 调试（安全设置）」可修复——Android 9 实测被拒，
 *    工具侧不存在开通口（deviceCompat.ts 头注 D2 裁决）；
 *  - unknown 一律中性呈现（fail-open），不得渲染成「不可用」承诺；
 *  - 与后端固定文案同串的两个出口（miuiRecordingSingleChannelNote /
 *    MIUI_BUILTIN_AUDIO_SOURCE）由
 *    test/rendererUtil.deviceCompatDisplay.test.ts 的文面 pin 看住，
 *    改一处必红另一处（D7-6B 跨模块字节等价钉先例；M2 起第三串
 *    miuiTranscribeDisabledReason 随转写解禁退役）。
 *
 * type-only 导入编译期即擦除（F-6 先例）：不引入运行时依赖，vitest node 环境可直接跑。
 */
import type { CapabilityItem, CapabilityState } from '../deviceCompat';
import type { SyncCompletedSummary } from '../deviceIdentity/syncProgress';

/* ==================== 通用形状 ==================== */

/** Element Plus el-tag 的 type 值域（渲染层零依赖声明，与 Element 对齐） */
export type CapabilityTagTone = 'success' | 'warning' | 'danger' | 'info';

/** 能力项键（与 DeviceCapabilities 的五项对齐；后端加第六项时此处编译即红由接线钉兜住） */
export type CapabilityKind =
  | 'smsHistory'
  | 'callLogHistory'
  | 'mmsHistory'
  | 'callAudio'
  | 'miuiRecordingImport';

/** 单项能力的展示输入：kind + 三态 +（可选）后端 reason（仅排障线索，不做判定） */
export interface CapabilityView {
  kind: CapabilityKind;
  state: CapabilityState;
  reason?: string;
  /** B2：该项 supported 的实际出处是辅助 APK 通道（判据唯一出处 deviceCompat.applyHelperOverlay） */
  via?: 'helper';
}

/**
 * B2 辅助 APK 条目的最小消费形（与 deviceCompat.ts HelperCapabilityInfo 结构相容，
 * 只声明呈现用到的判定输入；字段全可选＝表驱动测试可构造残缺夹具）。
 * 判定纪律：providerOk=已授权；available=false＝够不着设备（**不是**未安装）；
 * installed∧¬providerOk＝装而未授权；available∧¬installed＝证实未安装。
 */
export interface HelperLike {
  available?: boolean;
  installed?: boolean;
  providerOk?: boolean;
  /** 后端 decideHelperItem 的权威判定（supported/unsupported/unknown；呈现侧以其为准细分四态） */
  state?: string;
  /** 后端 /status 聚合读数（-1/缺省＝该侧未授权或聚合失败，不得渲染成计数 0） */
  smsCount?: number | null;
  callCount?: number | null;
  reason?: string;
}

/** 一台设备能力快照的最小消费形（只声明用到的字段，便于表驱动测试构造夹具） */
export interface CapsLike {
  smsHistory?: CapabilityItem | null;
  callLogHistory?: CapabilityItem | null;
  mmsHistory?: CapabilityItem | null;
  callAudio?: CapabilityItem | null;
  miuiRecordingImport?: CapabilityItem | null;
  /** B2：辅助 APK 条目；旧缓存快照无此键 ⇒ undefined（helper 呈现整体缺席，零新告警） */
  helper?: HelperLike | null;
}

/**
 * call-recording 行的最小消费形（audio_source/status 是判定输入；
 * 与 CallRecordingRow / CallRecordingListRow 结构相容，两处都能直接传）。
 */
export interface RowLike {
  audio_source?: string | null;
  status?: string | null;
}

/* ==================== 能力三态：标签 / 颜色 / 指引 ==================== */

/** 每项能力的用户可见名词（标签前缀） */
const KIND_NOUN: Record<CapabilityKind, string> = {
  smsHistory: '短信历史',
  callLogHistory: '通话记录',
  mmsHistory: '彩信',
  callAudio: '通话录音',
  miuiRecordingImport: 'MIUI 系统录音导入',
};

/**
 * kind × 三态标签文案表（表驱动测试逐字钉）。
 * 措辞纪律：读取类说「可读/未读取/未检测」；录音直采说「可用/不可用/未检测」；
 * 不写「失败」「损坏」这类会把 unknown 或系统限制说成故障的词。
 */
const KIND_STATE_LABEL: Record<CapabilityKind, Record<CapabilityState, string>> = {
  smsHistory: { supported: '短信历史可读', unsupported: '短信历史不可读', unknown: '短信历史未检测' },
  callLogHistory: { supported: '通话记录可读', unsupported: '通话记录不可读', unknown: '通话记录未检测' },
  mmsHistory: { supported: '彩信可读', unsupported: '彩信不可读', unknown: '彩信未检测' },
  callAudio: { supported: '录音直采可用', unsupported: '录音直采不可用', unknown: '录音直采未检测' },
  miuiRecordingImport: {
    supported: 'MIUI 导入可用',
    unsupported: 'MIUI 导入不可用',
    unknown: 'MIUI 导入未检测',
  },
};

/**
 * kind × unsupported 的指引（红色态下 hover/详情页的说明句）。
 * 红线：不承诺工具侧可开通/可修复（实测被拒，工具侧无开通口）；
 * 「新到达仍可实时采集」只对短信/通话成立（L-B 通路），彩信不承诺。
 */
const KIND_UNSUPPORTED_GUIDANCE: Record<CapabilityKind, string> = {
  smsHistory:
    '这台手机的系统不允许 ADB 读取历史短信（Android 版本限制，工具侧无法开通）。' +
    '新到达的短信仍会实时采集入库；如需历史短信，请在手机上用系统「备份/导出」类功能处理。',
  callLogHistory:
    '这台手机的系统不允许 ADB 读取历史通话记录（Android 版本限制，工具侧无法开通）。' +
    '之后新发生的通话仍会被实时监控采集。',
  mmsHistory:
    '这台手机的系统不允许 ADB 读取历史彩信（ADB 通道无法读取；辅助 APK 当前未提供彩信通道）。',
  callAudio:
    '通话录音直采需要 Android 11 及以上系统（Android 版本限制，工具侧无法开通）。' +
    'MIUI 机型可在手机拨号器开启自动录音，改由「MIUI 系统录音导入」获取录音。',
  miuiRecordingImport:
    '未读到 MIUI 通话录音目录：可能是手机未在拨号器开启自动录音，或该机不是 MIUI。' +
    '开启自动录音后可重新检测。',
};

/** unknown 中性指引：fail-open，什么都不承诺、什么都不宣判 */
const UNKNOWN_GUIDANCE =
  '本轮检测没有拿到有效结果（设备无响应或证据不足），暂不下结论；现有功能不受影响，可稍后点「重新检测」。';

/** supported 一句话说明（给 tooltip 的确认信息，不是判定输入） */
const KIND_SUPPORTED_NOTE: Record<CapabilityKind, string> = {
  smsHistory: '检测可读：历史短信可同步到本机。',
  callLogHistory: '检测可读：历史通话记录可同步到本机。',
  mmsHistory: '检测可读：历史彩信可同步到本机。',
  callAudio: '本机支持 scrcpy 通话音频直采。',
  miuiRecordingImport: 'MIUI 录音目录可读，可自动/手动导入系统录音。',
};

/**
 * via='helper' 项标签（任务书①示例逐字：名词+「（辅助 APK）」后缀）。
 * 只有 smsHistory/callLogHistory 可能被 applyHelperOverlay 标 via（mms/callAudio/miui
 * 永不）；表外的 kind 落回缺省标签＝保留既有 via 缺省逻辑（直采/系统）。
 */
const KIND_HELPER_LABEL: Partial<Record<CapabilityKind, string>> = {
  smsHistory: '短信历史（辅助 APK）',
  callLogHistory: '通话记录（辅助 APK）',
};
/**
 * via='helper' 项指引（任务书④：该态**不得**再说「不可读/系统限制」——能力已实际可读；
 * 「已授权」字样也不在此重复，helper 自身状态由 helper 标签行说）。
 */
const KIND_HELPER_GUIDANCE: Partial<Record<CapabilityKind, string>> = {
  smsHistory: '短信历史辅助 APK 可读（授权后）：历史短信经只读辅助通道同步到本机，工具自动走该通道。',
  callLogHistory: '通话记录辅助 APK 可读（授权后）：历史通话记录经只读辅助通道同步到本机，工具自动走该通道。',
};

export function capabilityLabel(view: CapabilityView): string {
  // via='helper' 只在 supported 态生效（后端 applyHelperOverlay 只产出 supported+via；
  // 脏组合 unsupported+via 不得渲染成「不可读（辅助 APK）」自相矛盾串）
  if (view.via === 'helper' && view.state === 'supported') {
    const viaLabel = KIND_HELPER_LABEL[view.kind];
    if (viaLabel) return viaLabel;
  }
  return KIND_STATE_LABEL[view.kind]?.[view.state] ?? `${KIND_NOUN[view.kind] ?? view.kind}未检测`;
}

export function capabilityTagType(view: CapabilityView): CapabilityTagTone {
  if (view.state === 'supported') return 'success';
  if (view.state === 'unsupported') return 'danger';
  return 'info';
}

export function capabilityGuidance(view: CapabilityView): string {
  if (view.via === 'helper' && view.state === 'supported') {
    const viaNote = KIND_HELPER_GUIDANCE[view.kind];
    if (viaNote) return viaNote;
  }
  if (view.state === 'unsupported') return KIND_UNSUPPORTED_GUIDANCE[view.kind] ?? '';
  if (view.state === 'supported') return KIND_SUPPORTED_NOTE[view.kind] ?? '';
  return UNKNOWN_GUIDANCE;
}

/** 从能力快照取某一项的展示输入；缺项（caps 未取到）⇒ null，组件按「未检测」灰显降级 */
export function capabilityViewOf(
  caps: CapsLike | null | undefined,
  kind: CapabilityKind,
): CapabilityView | null {
  const item = caps?.[kind];
  if (!item || typeof item.state !== 'string') return null;
  return {
    kind,
    state: item.state,
    reason: item.reason,
    // B2：via 只认后端唯一生产者（applyHelperOverlay）写的 'helper'，脏值一律丢回缺省逻辑
    via: item.via === 'helper' ? 'helper' : undefined,
  };
}

/* ==================== B2 辅助 APK（APM 辅助读取器） ==================== */

/** 应用名（与 B1 产物 helper-apk/res/values/strings.xml app_name 同串，readSrc 文面钉看住） */
export const HELPER_APP_NAME = 'APM 辅助读取器';
/** 包名（与 src/helper/helperClient.ts HELPER_PACKAGE 字节等价，双端文面钉；改一处必红另一处） */
export const HELPER_PACKAGE_NAME = 'com.zongxin.androidphonemonitor.helper';

/** 授权路径句（任务书逐字措辞；pending 指引 / 信息卡「授权路径」行的唯一文案出处） */
export function helperGrantPath(): string {
  return '请在手机设置→应用管理→APM 辅助读取器→权限，允许短信/通话记录';
}

/** 能力通道说明（诚实口径：B1 provider 只读且只暴露 /sms /calllog——**无**发送短信、无录音；
 *  声称「发送短信」＝伪造能力，红线，见测试防复活钉） */
export function helperChannelNote(): string {
  return '通过只读 ContentProvider 读取短信历史与通话记录（不发送短信、不录音、不修改设备端任何数据）';
}

/** 安装事实句（APK 随包、工具不静默安装、授权由用户手机端一次性完成；未安装态与卡面共用） */
export function helperInstallNote(): string {
  return (
    `APK 已随本工具分发，不会自动安装：请在手机上安装「${HELPER_APP_NAME}」，` +
    `然后${helperGrantPath()}，老机型的历史短信/通话记录即可读取`
  );
}

/* ==================== B5 辅助 APK 初始化引导（2026-11-13）文案单源 ==================== */

/**
 * 待授权行的指引句（任务书逐字措辞）。与 helperGrantPath 的差（「允许读取短信信息/读取通话记录」
 * vs 「允许短信/通话记录」）是**两张呈现面各自的定稿句**，各自被测试逐字钉，互不复写对方。
 */
export function helperPendingGrantNote(): string {
  return `请在手机设置→应用管理→${HELPER_APP_NAME}→权限，允许读取短信信息/读取通话记录`;
}

/**
 * 安装确认框正文（红线：必须明确本地随包 APK 与权限范围）。四事实缺一不可：
 * ① APK 随本工具本地分发（不联网下载）；② 无 INTERNET 权限（helper-apk/AndroidManifest.xml
 * 实证只有 READ_SMS/READ_CALL_LOG/READ_PHONE_STATE 三项只读）；③ 仅读取短信/通话记录；
 * ④ 安装会修改手机应用列表。少写任何一条＝向用户隐瞒副作用。
 */
export function helperInstallConfirmMessage(): string {
  return (
    `将把本工具随包的本地 APK「${HELPER_APP_NAME}」安装到该手机：不联网下载、APK 无 INTERNET 权限，` +
    '仅声明读取短信与通话记录（外加通话状态）的只读权限；安装会修改手机的应用列表，' +
    `安装后还需在手机手动授权：${helperPendingGrantNote()}。`
  );
}

/** 安装成功提示（工具侧只保证「装上」，授权成不成功以刷新后的 helper 状态为准，不在此谎报） */
export function helperInstallDoneText(): string {
  return '已安装，请授权';
}

/** 打开授权页面成功提示（「已在手机上打开」＝对后端启动该设置页这一事实的转述，不承诺已授权） */
export function helperOpenSettingsDoneText(): string {
  return '已在手机上打开应用授权页面；完成授权后点「刷新状态」确认。';
}

/** 离线设备操作禁用说明（安装/授权/刷新三钮共用一句；措辞单源，组件零字面量） */
export function helperOfflineDisabledHint(): string {
  return '设备离线：连接手机（USB 调试）后可操作';
}

/** helperApkInfo 信封的最小消费形（Nick B5 后端契约：ok/path?/sha256?/size?/error?） */
export interface HelperApkInfoLike {
  ok?: boolean;
  path?: string;
  sha256?: string;
  size?: number;
  error?: string;
}

/**
 * 卡顶「随包 APK」行：只转述后端事实（路径校验和前 12 位 + 大小），读不到就明说读不到，
 * **不得**把「未读取/未定位」渲染成「未安装」（与 helper 四态同款不伪造纪律）。
 */
export function helperApkInfoText(info: HelperApkInfoLike | null | undefined): string {
  if (!info) return '随包 APK：未读取（点「刷新状态」重读）';
  if (info.ok !== true) return `随包 APK：未定位到（${info.error || '后端未返回原因'}）`;
  const sha = typeof info.sha256 === 'string' && info.sha256.length > 0 ? info.sha256.slice(0, 12) : '校验值未读到';
  const size =
    typeof info.size === 'number' && Number.isFinite(info.size) && info.size > 0
      ? ` · ${Math.round(info.size / 1024)} KB`
      : '';
  return `随包 APK 已定位（SHA-256 前 12 位 ${sha}${size}）`;
}

export type HelperStatusKey = 'ready' | 'pending' | 'absent' | 'unknown';

export interface HelperStatusView {
  key: HelperStatusKey;
  /** 标签全文（「辅助 APK：…」族，组件零字面量） */
  text: string;
  type: CapabilityTagTone;
  guidance: string;
}

const HELPER_READY_VIEW: HelperStatusView = {
  key: 'ready',
  text: '辅助 APK：已授权',
  type: 'success',
  guidance: '辅助 APK 已授权可读：历史短信/通话记录经辅助 APK 通道同步，工具自动走该通道。',
};
const HELPER_PENDING_VIEW: HelperStatusView = {
  key: 'pending',
  text: '辅助 APK：待授权',
  type: 'warning',
  guidance: `${helperGrantPath()}；授权后历史短信/通话记录即可经辅助 APK 读取，工具会自动走该通道。`,
};
const HELPER_ABSENT_VIEW: HelperStatusView = {
  key: 'absent',
  text: '辅助 APK：未安装',
  type: 'info',
  guidance: `辅助 APK 未安装——${helperInstallNote()}`,
};
/** 无证据态（够不着设备/本轮未探）：后端 decideHelperItem 归 unknown，呈现侧对应物
 *  必须也是中性「未检测」——把它渲染成「未安装/待授权」就是伪造授权状态（红线） */
const HELPER_UNKNOWN_VIEW: HelperStatusView = {
  key: 'unknown',
  text: '辅助 APK：未检测',
  type: 'info',
  guidance: '本轮未能确认辅助 APK 状态（设备无响应或未探测），不代表未安装或未授权；设备连接后可「重新检测」。',
};

/**
 * helper 条目 → 四态呈现。判定**以 state 为权威**（deviceCompat.decideHelperItem 是唯一
 * 判据出处），installed 只用于把后端的 unknown 细分成「待授权（装而未授权）」与
 * 「未检测（够不着/无证据）」——这正是不伪造红线的分界，不重算 providerOk 组合条件。
 * helper 键缺失（B2 之前的旧缓存快照）⇒ null（消费方整体缺席 helper 呈现，零新告警）。
 */
export function helperStatusView(helper: HelperLike | null | undefined): HelperStatusView | null {
  if (!helper || typeof helper !== 'object') return null;
  if (helper.providerOk === true || helper.state === 'supported') return HELPER_READY_VIEW;
  if (helper.state === 'unsupported') return HELPER_ABSENT_VIEW;
  if (helper.installed === true) return HELPER_PENDING_VIEW;
  return HELPER_UNKNOWN_VIEW;
}

/** 信息卡变体：helper 缺键/无快照也必出中性「未检测」（与上表同源，组件零兜底字面量） */
export function helperStatusViewOrUnknown(caps: CapsLike | null | undefined): HelperStatusView {
  return helperStatusView(caps?.helper) ?? HELPER_UNKNOWN_VIEW;
}

/** 卡面空态引导（无设备/该设备未探能力两种；措辞唯一出处） */
export function helperNoDeviceHint(): string {
  return '尚未发现设备：连接手机（USB 调试）并在设备列表点「重新检测」后，这里会显示辅助 APK 状态。';
}
export function helperProbeHint(): string {
  return '该设备尚未完成能力检测：在上方设备列表点「重新检测」（或开启监控后自动检测），检完即显示辅助 APK 状态。';
}

/**
 * 历史读取项被系统拒 × helper 可救 ⇒ 能力项 tooltip 的救援补句（任务书②④）。
 * helper 已授权时该项已被改写为 supported+via（不走本句）；ready/unknown 返回空串
 * （unknown＝够不着设备，无证据不指路＝fail-open）。mms/callAudio/miui 无 helper 通道 ⇒ 空串。
 */
export function helperRescueLine(kind: CapabilityKind, status: HelperStatusKey): string {
  if (kind !== 'smsHistory' && kind !== 'callLogHistory') return '';
  if (status === 'pending') return `如需历史数据：辅助 APK 可读（授权后）——${helperGrantPath()}。`;
  if (status === 'absent') return `如需历史数据：辅助 APK 可读（安装并授权后）——${helperInstallNote()}`;
  return '';
}

/**
 * 页头 alert 的逐设备 helper 指引行（空串 ⇒ 不出行）。
 * **调用侧门控**（unsupportedNoticeLines）：仅当该机 sms/call 确有系统 unsupported 项
 * 且 helper 处于 pending/absent 才产行——helper 已授权（无 unsupported）或 A13 支持机
 * （helper 未装也无妨）都不出行＝零新告警噪音红线。
 */
export function helperAlertLine(label: string, status: HelperStatusKey): string {
  if (status === 'pending') {
    return `${label}：辅助 APK 待授权——${helperGrantPath()}；授权后历史短信/通话记录即可经辅助 APK 读取，工具会自动走该通道。`;
  }
  if (status === 'absent') return `${label}：辅助 APK 未安装——${helperInstallNote()}`;
  return '';
}

/**
 * /status 读数行（providerOk 才谈计数；单侧 null＝该侧未授权/聚合失败，
 * **不冒充 0**；全缺给可读事实句，绝不造数）。
 */
export function helperCountsText(helper: HelperLike | null | undefined): string {
  if (!helper || helper.providerOk !== true) return '';
  const parts: string[] = [];
  if (typeof helper.smsCount === 'number' && Number.isFinite(helper.smsCount)) parts.push(`短信 ${helper.smsCount} 条`);
  if (typeof helper.callCount === 'number' && Number.isFinite(helper.callCount)) parts.push(`话单 ${helper.callCount} 条`);
  return parts.length > 0 ? `辅助最近读数：${parts.join('、')}` : '辅助通道可读（本轮读数未返回计数）';
}

/* ==================== 通话录音合并视图（直采 × MIUI 导入） ==================== */

export interface CallAudioCapabilityView {
  /** 标签文案 */
  text: string;
  type: CapabilityTagTone;
  /** 一句指引（合并态必须含「需在手机拨号器开启自动录音」） */
  guidance: string;
}

/**
 * 通话录音的**唯一合并口径**：callAudio=unsupported 且 miuiRecordingImport=supported
 * ⇒ 显示「MIUI 系统录音导入」而不是「完全不可用」（直采不可是事实，导入可用也是事实，
 * 合并呈现才是诚实的）；其余情形按 callAudio 三态原样。
 * caps 缺失 ⇒ null（调用方灰显「未检测」，不得凭空判可用）。
 */
export function callAudioCapabilityView(
  caps: CapsLike | null | undefined,
): CallAudioCapabilityView | null {
  const audio = capabilityViewOf(caps, 'callAudio');
  if (!audio) return null;
  const miui = capabilityViewOf(caps, 'miuiRecordingImport');
  if (audio.state === 'unsupported' && miui?.state === 'supported') {
    return {
      text: KIND_NOUN.miuiRecordingImport,
      type: 'warning',
      guidance:
        '通话音频直采不可用（Android 版本限制），本工具改从 MIUI 系统自动录音导入获取录音；' +
        '需在手机拨号器开启自动录音，录音保留在手机，工具只复制导入。',
    };
  }
  return { text: capabilityLabel(audio), type: capabilityTagType(audio), guidance: capabilityGuidance(audio) };
}

/**
 * 设置页变体：能力还没测到时也要显示一枚中性「未检测」标签（文案出自同一张
 * KIND_STATE_LABEL 表，组件不得另写「录音直采未检测」字面量＝双出处违宪）。
 * 与 callAudioCapabilityView 的区别只在 caps 缺失时的兜底：null ⇒ unknown 视图。
 */
export function callAudioCapabilityViewOrUnknown(
  caps: CapsLike | null | undefined,
): CallAudioCapabilityView {
  const view = callAudioCapabilityView(caps);
  if (view) return view;
  const unknown: CapabilityView = { kind: 'callAudio', state: 'unknown' };
  return {
    text: capabilityLabel(unknown),
    type: capabilityTagType(unknown),
    guidance: capabilityGuidance(unknown),
  };
}

/* ==================== 设备行能力标签集（一次构造，组件只循环） ==================== */

export interface CapabilityTagView {
  key: string;
  text: string;
  type: CapabilityTagTone;
  tooltip: string;
}

/**
 * 设备行「能力」列要渲染的标签数组（短信历史/通话记录/彩信/通话录音=合并视图 ＋ B2 辅助 APK 行）。
 * caps 整个缺失 ⇒ null（列显示「未检测」+ 重新检测入口）；
 * 单项缺失 ⇒ 该项跳过（形状异常不崩表）；helper 键缺失（旧缓存）⇒ 不出该行（零新告警）。
 */
export function capabilityTags(caps: CapsLike | null | undefined): CapabilityTagView[] | null {
  if (!caps) return null;
  const out: CapabilityTagView[] = [];
  const helper = helperStatusView(caps.helper);
  for (const kind of ['smsHistory', 'callLogHistory', 'mmsHistory'] as const) {
    const view = capabilityViewOf(caps, kind);
    if (!view) continue;
    // 系统通道被拒 × helper 可救（待授权/未安装）⇒ tooltip 补救援句（任务书④：不止宣判「不可读」）
    const rescue = view.state === 'unsupported' && helper ? helperRescueLine(kind, helper.key) : '';
    out.push({
      key: kind,
      text: capabilityLabel(view),
      type: capabilityTagType(view),
      tooltip:
        `${capabilityGuidance(view)}` +
        `${rescue ? `\n${rescue}` : ''}` +
        `${view.state === 'unsupported' && view.reason ? `\n（检测记录：${view.reason}）` : ''}`,
    });
  }
  const audio = callAudioCapabilityView(caps);
  if (audio) out.push({ key: 'callAudio', text: audio.text, type: audio.type, tooltip: audio.guidance });
  if (helper) out.push({ key: 'helper', text: helper.text, type: helper.type, tooltip: helper.guidance });
  return out;
}

/**
 * 页头常驻 alert 的逐设备行（任务书 §12：仅**已监控**设备有 unsupported 时呈现）。
 * unknown/supported 不产生行（A13 支持机零告警噪音红线）。
 * 通话录音一项走**合并口径**：直采 unsupported 但 MIUI 导入 supported ⇒ 不产生
 * 「不可读」行（能力列已橙色标「MIUI 系统录音导入」给出替代通路；页头再宣判一次
 * 就是同一事实两种严重度，必然被读成故障）。仅无替代通路的真 unsupported 出行。
 * B2 追加：该机短信/话单确被系统拒 ∧ helper 待授权/未安装 ⇒ 末尾补一条指引行
 * （helper 已授权＝项已 supported+via 不出行；unknown/与短信话单无关 ⇒ 不出行）。
 */
export function unsupportedNoticeLines(
  items: Array<{ label: string; caps: CapsLike | null | undefined }>,
): string[] {
  const lines: string[] = [];
  for (const it of items) {
    let historyBlocked = false;
    for (const kind of ['smsHistory', 'callLogHistory', 'mmsHistory'] as const) {
      const view = capabilityViewOf(it.caps, kind);
      if (view?.state === 'unsupported') {
        lines.push(`${it.label}：${capabilityLabel(view)}`);
        if (kind === 'smsHistory' || kind === 'callLogHistory') historyBlocked = true;
      }
    }
    const audio = callAudioCapabilityView(it.caps);
    if (audio?.type === 'danger') {
      const view = capabilityViewOf(it.caps, 'callAudio');
      if (view?.state === 'unsupported') lines.push(`${it.label}：${capabilityLabel(view)}`);
    }
    if (historyBlocked) {
      const helper = helperStatusView(it.caps?.helper);
      if (helper) {
        const line = helperAlertLine(it.label, helper.key);
        if (line) lines.push(line);
      }
    }
  }
  return lines;
}

/** 页头 alert 的诚实说明句（不含任何「可修复」承诺） */
export function unsupportedAlertText(): string {
  return (
    '以上限制由这台手机系统的 Android 版本决定：ADB Shell 未被系统授予相应读取能力，工具侧无法开通。' +
    '新到达的短信/通话仍会实时采集；MIUI 机型的通话录音可走「设置 → 通话录音 → MIUI 系统录音导入」。'
  );
}

/** 录音页常驻告警的收口指引句（与上面同族措辞；出口唯一在 display，组件零自写） */
export function unsupportedPagePointer(): string {
  return 'MIUI 机型可在「设置 → 通话录音 → MIUI 系统录音导入」获取系统自动录音；其它机型暂无替代通路。';
}

/* ==================== 同步失败汇总（queryFailed/queryError） ==================== */

export type SyncPhaseKey = 'calls' | 'sms' | 'mms';

const SYNC_PHASE_NOUN: Record<SyncPhaseKey, string> = {
  calls: '通话记录',
  sms: '短信',
  mms: '彩信',
};

export interface SyncFailureSummary {
  /** 实际读取失败的相位（completed 里存在且 queryFailed===true） */
  failedKeys: SyncPhaseKey[];
  /** 逐相位用户句：有 queryError ⇒「通话记录：未读取（系统限制）——<首行>」；无 ⇒ 中性成因句 */
  lines: string[];
  /** 本轮实际跑过的相位数（completed 中存在的 calls/sms/mms 键数） */
  attemptedCount: number;
  /** 跑过的相位全部失败 ⇒ true（绿色成功绝不能出现） */
  allFailed: boolean;
}

/** queryError 首行提取：后端已保证非空串时才带该键，这里仍防御性剥空行/trim */
function firstErrorLine(text: string | undefined): string | null {
  if (typeof text !== 'string') return null;
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t) return t;
  }
  return null;
}

/**
 * 遍历 completed 中**实际存在**的 calls/sms/mms（按水位裁剪后未跑的相位没有键，
 * 不得计入分母），收集 queryFailed 的相位与 queryError 首行。
 * 无失败 ⇒ failedKeys/lines 为空数组。永不去猜 success 相位之外的东西。
 * L-C 评审 P2-3：queryError 缺失时不判死「系统限制」——没拿到报错原文就说不清成因，
 * 措辞降为中性「本轮未读到数据（连接中断或系统限制）」；有原文才归因（尾破折号带首行）。
 *
 * skippedByCapability（E3A）**不进**本函数：被能力剔除的相位从未发起查询，phase 键天然
 * 缺席 ⇒ 不进 attemptedCount 分母、不进 failedKeys/lines——skip 不是失败，严禁在失败
 * 告警里冒充一次「未读取」。
 */
export function syncFailureSummary(
  completed: SyncCompletedSummary | null | undefined,
): SyncFailureSummary {
  const failedKeys: SyncPhaseKey[] = [];
  const lines: string[] = [];
  let attemptedCount = 0;
  if (!completed) return { failedKeys, lines, attemptedCount, allFailed: false };
  for (const key of ['calls', 'sms', 'mms'] as const) {
    const phase = completed[key];
    if (!phase) continue;
    attemptedCount += 1;
    if (phase.queryFailed === true) {
      failedKeys.push(key);
      const first = firstErrorLine(phase.queryError);
      lines.push(
        first
          ? `${SYNC_PHASE_NOUN[key]}：未读取（系统限制）——${first}`
          : `${SYNC_PHASE_NOUN[key]}：未读取——本轮未读到数据（连接中断或系统限制）`,
      );
    }
  }
  return {
    failedKeys,
    lines,
    attemptedCount,
    allFailed: failedKeys.length > 0 && failedKeys.length === attemptedCount,
  };
}

/** 全部尝试相位失败时的总标题（错误态，绝无「同步完成」字样） */
export function syncAllFailedTitle(): string {
  return '同步未完成：系统限制/设备不支持';
}

/** 部分失败时的总标题（警示态，不绿色） */
export function syncPartialFailedTitle(): string {
  return '同步结束，但部分未读取';
}

/* ==================== 能力跳过呈现（E3B，2026-11-16） ==================== */

/**
 * E3A 剔除相位的中性说明行（任务书 §5 示例逐字口径的单一出处）。
 *
 * 与 syncFailureSummary 的**分工红线**：skip ≠ 失败——被剔除的相位从未发起查询，
 * 不进 failures、不进红/黄告警、不进 allFailed；措辞只说「系统限制，已跳过（不导入）」
 * 这一事实，**绝不**出现「未读取」「失败」「错误」（那是一次根本没发生过的读取的谎报）。
 */
export function syncSkippedCapabilityLine(type: SyncPhaseKey): string {
  return `${SYNC_PHASE_NOUN[type]}：该机型系统限制，已跳过（不导入）`;
}

/**
 * completed.skippedByCapability → 灰色说明行数组（对话框告警区下方渲染的单一数据源）。
 * 元素顺序按后端数组原样透传（后端按 wantedTypes 序剔除），非数组/缺键 ⇒ 空数组。
 */
export function syncSkippedCapabilityLines(
  completed: SyncCompletedSummary | null | undefined,
): string[] {
  const skipped = completed?.skippedByCapability;
  if (!Array.isArray(skipped)) return [];
  return skipped.map((t) => syncSkippedCapabilityLine(t));
}

/**
 * skippedByCapability 集合查询（相位行「跳过」tag 的唯一判定出处；
 * Set 语义消费：组件只问「这一类在不在跳过集里」，不自己扫数组）。
 */
export function syncSkippedCapabilitySet(
  completed: SyncCompletedSummary | null | undefined,
): ReadonlySet<SyncPhaseKey> {
  const skipped = completed?.skippedByCapability;
  return new Set(Array.isArray(skipped) ? skipped : []);
}

/**
 * 相位行「跳过」中性 tag 的文案与配色（对话框模板唯一出处，组件零字面量）。
 * info 灰＝中性陈述，既不是 success（没跑）也不是 warning/danger（不是失败）。
 */
export function syncSkippedPhaseTag(): { text: string; type: CapabilityTagTone } {
  return { text: '跳过', type: 'info' };
}

/* ==================== App 事件流「同步完成」一行（L-C 评审 P2-5） ==================== */

/** 事件流列宽受限的逐相位短名词（与 SYNC_PHASE_NOUN 同族，缩略形态单源在此） */
const SYNC_PHASE_EVENT_NOUN: Record<SyncPhaseKey, string> = {
  calls: '通话',
  sms: '短信',
  mms: '彩信',
};

export interface SyncCompletedEventParts {
  /** addEvent 的类型列：全成功=「同步完成」；存在 queryFailed 相位=「同步结束」（失败相位不配「完成」） */
  type: string;
  /** addEvent 的数据列：成功相位报条数；失败相位报「未读取」，绝不冒充「0 条完成」 */
  data: string;
}

/**
 * completed 相位投影 → App 事件流一行（单一出处，App.vue 只转发不拼装）。
 * 零失败路径与旧内联模板串逐字节一致（`通话N 短信N 彩信N`，stores.devices.test 的
 * eventTagType('同步完成')=info 钉不受影响）；有失败时逐相位分段，未读取相位不报数。
 */
export function syncCompletedEventParts(
  completed: SyncCompletedSummary | null | undefined,
): SyncCompletedEventParts {
  const failed = new Set<SyncPhaseKey>(syncFailureSummary(completed).failedKeys);
  if (failed.size === 0) {
    return {
      type: '同步完成',
      data: `通话${completed?.calls?.inserted || 0} 短信${completed?.sms?.inserted || 0} 彩信${completed?.mms?.inserted || 0}`,
    };
  }
  const segs: string[] = [];
  for (const key of ['calls', 'sms', 'mms'] as const) {
    if (!completed?.[key]) continue;
    segs.push(
      failed.has(key)
        ? `${SYNC_PHASE_EVENT_NOUN[key]}未读取`
        : `${SYNC_PHASE_EVENT_NOUN[key]}${completed[key]?.inserted || 0}`,
    );
  }
  return { type: '同步结束', data: segs.join(' ') };
}

/* ==================== MIUI 导入件呈现（行级） ==================== */

/**
 * 后端 audio_source 落库值（唯一后端出处 src/db/callRecordingService.ts 的 INSERT 串）。
 * 前端比对值必须与它逐字一致——由测试 readSrc 文面 pin 看住漂移。
 */
export const MIUI_BUILTIN_AUDIO_SOURCE = 'miui-builtin';

/** 该行是否为 MIUI 系统录音导入件（判据唯一出处，组件/stores 不得各自散写 === 比较） */
export function isMiuiImportedRow(row: RowLike | null | undefined): boolean {
  return !!row && row.audio_source === MIUI_BUILTIN_AUDIO_SOURCE;
}

/** 导入件来源标签（列表/工作区；明写「单声道」，绝不写「双向」，不出声道分离徽标） */
export function miuiRecordingSourceLabel(): string {
  return 'MIUI 系统录音（单声道）';
}

/** 导入件来源徽标：ready ⇒ info 中性；failed/probeFailed ⇒ danger（与失败说明同色，不成假绿） */
export function miuiRowSourceView(
  row: RowLike | null | undefined,
  probeFailed: boolean = false,
): { text: string; type: CapabilityTagTone } | null {
  if (!isMiuiImportedRow(row)) return null;
  return {
    text: miuiRecordingSourceLabel(),
    type: failedEvidenceRowText(row, probeFailed) ? 'danger' : 'info',
  };
}

/**
 * 与后端 integrity.note 同串（src/callAudio/miuiImportService.ts 写库文案）：
 * 「单声道系统录音，无法按声道区分说话人」。测试对该文件文面做包含钉。
 */
export function miuiRecordingSingleChannelNote(): string {
  return '单声道系统录音，无法按声道区分说话人';
}

/**
 * 【M2 退役说明】L-C（M1）时代的三个「导入件不可转写」文案
 * `miuiTranscribeDisabledReason` / `miuiAsrSkippedLabel` / `miuiBatchTranscribeNote`
 * 已整体删除：后端 MP3 帧切片转写照常成败、ASR 列按真实 asr_status 呈现、
 * 批量转写不再过滤导入件（三者的后端同串 MIUI_IMPORTED_ASR_NOTE 只剩存量迁移识别键，
 * 不再是展示文案）。文面禁词守卫在 test/components.lcCompatWiring.test.ts。
 */

/**
 * 无波形/无分句且**尚无整片正文**（none/queued/running/skipped 未产出 asr_text）时
 * 时间轴的**空态**如实句（系统录音没有 WAV 管线产物，绝不伪造波形或说话人分轨）。
 * L-C 评审 P2-6：失败证据句「文件格式未识别，已保留证据（+出口指引）」**只住播放条**
 * （miuiFailedNoPlayText）——正文与播放条各说一遍＝同一事实两句重复，正文只说分句/波形事实。
 * M2（2026-11-13）起转写已接通：本句不再承载「能力未排期」语义，「暂无分句转写」对
 * 单声道恒真（mono 结构就没有分句）；done 出正文后由 miuiTimelineMonoText 接管，
 * 空态不得盖住正文。
 */
export function miuiTimelineEmptyText(): string {
  return (
    '系统录音：单声道，无法区分说话人/无波形，且暂无分句转写。' +
    '单声道不影响转写：未开启云端转写或未配置 API Key 时不会自动转写，' +
    '到「设置 → 通话录音」开启并配置后会自动转写。'
  );
}

/**
 * M2 整片转写落库后（mono 结构恒无话轮、asr_text 有正文）时间轴的提示句：
 * 明写「单声道转写（无法区分说话人）」——mono 是容器事实不是降级，绝不伪造说话人分轨；
 * 正文的真实出口＝工作区右侧「校对 / 编辑整片文本」（无分段行的 textarea 本就渲染该行
 * asr_text，与非导入件的整片行同一族措辞，指路不落空）。
 */
export function miuiTimelineMonoText(): string {
  return '单声道转写（无法区分说话人），时间轴无话轮；正文见复核工作区右侧「校对 / 编辑整片文本」。';
}

/**
 * 单声道导入件的「无对轨」说明（B5；对轨区文案唯一出处）：
 * 听筒+麦克风混进一条单声道轨是 MIUI 系统录音的容器事实——**对轨视图/声道选择在
 * 这类行上一律不得渲染成可点控件**（空的对轨轨＝假元件、可点的声道选择＝假控件、
 * 伪造说话人归属＝红线）。呈现分工（择一展示、两句不叠）：
 *  - 对轨区（工作区时间轴上方横幅 + 时间轴「对轨模式」钮禁用态 tooltip）用本句；
 *  - 转写区（时间轴正文提示）仍用 miuiTimelineMonoText，本函数不接管正文措辞。
 */
export function miuiNoDualTrackNote(): string {
  return '该录音来自 MIUI 系统自动录音，是听筒+麦克风的单声道混音，无法区分/对轨两个声道；转写为单声道逐字稿。';
}

/**
 * 「假可播」诚实句（后端判据：MIUI 导入件 probeMp3 数不出完整帧 ⇒ status='failed'，
 * 行与本地副本保留作证据）。非导入件失败行不在本函数射程（维持既有「失败」呈现，
 * 「文件格式未识别」那句只对该语义成立）。
 */
export function failedEvidenceRowText(row: RowLike | null | undefined, probeFailed: boolean): string | null {
  if (!isMiuiImportedRow(row)) return null;
  if (!probeFailed && row?.status !== 'failed') return null;
  return '文件格式未识别，已保留证据';
}

/** 失败导入件的完整行句（诚实事实 + 真实出口指路；出口按钮在两处真实存在，见接线钉） */
export function failedEvidenceRowLine(row: RowLike | null | undefined, probeFailed: boolean): string | null {
  const t = failedEvidenceRowText(row, probeFailed);
  return t ? `${t}，可在「更多 → 打开所在目录」查看留存文件` : null;
}

/**
 * 复核工作区「录到了谁」的一句注：正常件说单声道事实（后端 integrity.note 同串），
 * 失败件说证据保留事实（工作区自己的「打开所在目录」按钮就是出口，不指「更多」路）。
 */
export function miuiWorkspaceNote(row: RowLike | null | undefined, probeFailed: boolean): string {
  const ev = failedEvidenceRowText(row, probeFailed);
  return ev ? `${ev}，可用下方「打开所在目录」查看留存文件` : miuiRecordingSingleChannelNote();
}

/** 时间轴播放区对失败导入件的诚实句：绝不出现播放器假承诺；证据出口=工作区侧栏真实按钮 */
export function miuiFailedNoPlayText(row: RowLike | null | undefined, probeFailed: boolean): string | null {
  const ev = failedEvidenceRowText(row, probeFailed);
  return ev ? `${ev}，不提供播放器；留存文件可在工作区侧栏「打开所在目录」查看。` : null;
}

/* ==================== MIUI 导入设置面文案（设置页卡片） ==================== */

/** 使用前提与数据去向说明（任务书拍板句 + 「不删原件」诚实补全） */
export function miuiImportHowToNote(): string {
  return (
    '需在手机拨号器开启自动录音。录音原件保留在手机，工具只复制导入本机（不移动、不删除设备端文件）；' +
    '导入件以「MIUI 系统录音（单声道）」呈现。'
  );
}

/** 开关回读失败提示（后端 isEnabled 缺省为开：读不回不静默判关，也不谎称已验证） */
export function miuiEnabledDefaultNote(): string {
  return '未能读回开关状态，按后端默认「开启」显示；保存一次开关即可确认真实状态。';
}

/** 扫描摘要 → 一行结果文案（数字来自后端 MiuiScanSummary，本函数只做措辞，零判定改写） */
export function miuiScanSummaryText(summary: {
  scanned: number;
  imported: number;
  skipped: number;
  errorCount: number;
}): string {
  const parts = [
    `扫描 ${summary.scanned} 个文件`,
    `导入 ${summary.imported} 条`,
    `跳过 ${summary.skipped} 条`,
  ];
  if (summary.errorCount > 0) parts.push(`失败 ${summary.errorCount} 条`);
  return parts.join('，');
}
