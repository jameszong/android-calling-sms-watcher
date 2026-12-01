// 单一事实源：通话录音的行/统计/设置/列表参数类型一律派生自 src/db/types.ts。
// 2026-09 评审发现手抄副本已漂移（bridge 侧曾声明运行时不存在的 storage.bytes/files、
// asr_attempts 可空性不一致）。要改这些形状请改 src/db/types.ts，不要在这里加第二份。
import type {
  PhysicalDeviceView as DiPhysicalDeviceView,
  PendingTransportView as DiPendingTransportView,
  TickResult as DiTickResult,
  RegistryEvent as DiRegistryEvent,
} from './deviceIdentity/transportRegistry';
import type { RoutePreference as DiRoutePreference } from './deviceIdentity/deviceRepository';
import type {
  AdbDiagnostic as DiAdbDiagnostic,
  AdbRescanOutcome as DiAdbRescanOutcome,
} from './deviceIdentity/registryHost';
import type {
  CallRecordingRow as DbCallRecordingRow,
  CallRecordingStats as DbCallRecordingStats,
  StorageStats as DbStorageStats,
  CallRecordingListOptions as DbCallRecordingListOptions,
  CallAudioSettingsView as DbCallAudioSettingsView,
} from './db/types';
import type { CaseNumberParts as DbCaseNumberParts } from './db/caseNumber';
// 任务 D（IPC 投影裁剪）：列表行/大文本行的形状单一出处＝callRecordingService
// （列表不含 asr_text/asr_dialogue_json/summary_text），这里只做别名转发。
import type {
  CallRecordingListRow as DbCallRecordingListRow,
  CallRecordingAsrTextRow as DbCallRecordingAsrTextRow,
} from './db/callRecordingService';
// P3 设备自适应探针形状：唯一事实源＝src/callAudio/deviceProbe.ts / deviceProfile.ts，
// 这里只做别名转发（不手抄，防漂移；渲染层也可直接 import 这些模块类型——deviceProbe 零 runtime node 依赖，Vite 图安全）。
import type {
  StaticProbeResult as _StaticProbeResult,
  DryRunProbeResult as _DryRunProbeResult,
  CallProbeResult as _CallProbeResult,
} from './callAudio/deviceProbe';
// M1（2026-11-12）MIUI 系统录音导入信封形状：唯一事实源＝src/callAudio/miuiImportService.ts，
// 这里只做别名转发（不手抄，防漂移；同 deviceProbe 先例）。
import type {
  MiuiScanSummary as _MiuiScanSummary,
  MiuiImportStateView as _MiuiImportStateView,
} from './callAudio/miuiImportService';
// L-A（老机型兼容，2026-11-12）设备能力快照：唯一事实源＝src/deviceCompat.ts，
// 这里只做 type-only 转发（不手抄字段，防漂移；同 _MiuiScanSummary 先例）。
// 评审轮 P2：只转发渲染层消费的顶层形状（CapabilityItem/CapabilityState 曾 import
// 后未使用，删除——成员类型经 DeviceCapabilities 结构化推导即得）。
import type { DeviceCapabilities as _DeviceCapabilities } from './deviceCompat';
// B5（老机型兼容，2026-11-13）辅助 APK 初始化三件的信封形状：唯一事实源＝
// src/helper/helperInstaller.ts，这里只做 type-only 转发（不手抄，防漂移；
// 同 _DeviceCapabilities 先例）。
import type {
  HelperApkInfo as _HelperApkInfo,
  HelperInstallResult as _HelperInstallResult,
  HelperOpenSettingsResult as _HelperOpenSettingsResult,
} from './helper/helperInstaller';
// app:info（2026-11-19，设置页内部版本显示）：信封形状唯一事实源＝src/appInfo.ts，
// 这里只做 type-only 转发（不手抄字段，防漂移；同 _HelperApkInfo 先例）。
import type { AppInfoEnvelope as _AppInfoEnvelope } from './appInfo';
// EC20 虚拟设备 P1-S1（2026-11-23）：服务状态快照与 IPC 信封形状唯一事实源＝
// src/ec20/status.ts（type-only 转发，不手抄字段，防漂移；同 _AppInfoEnvelope 先例）。
// 完整 IMEI 绝不在该形状中（只有 imeiMasked 尾 4 位）。
import type {
  Ec20Status as _Ec20Status,
  Ec20StatusEnvelope as _Ec20StatusEnvelope,
  Ec20ReconnectResult as _Ec20ReconnectResult,
  Ec20DeviceView as _Ec20DeviceView,
  Ec20DeviceListEnvelope as _Ec20DeviceListEnvelope,
} from './ec20/status';
// EC20 设备连接开关 + 独立窗口（2026-11-25）：形状唯一事实源＝src/ec20/enableControl.ts
// （type-only 转发，不手抄字段，防漂移）。入参只含 imeiMasked，完整 IMEI 不跨 IPC。
import type {
  Ec20SetEnabledInput as _Ec20SetEnabledInput,
  Ec20SetEnabledResult as _Ec20SetEnabledResult,
  Ec20WindowResult as _Ec20WindowResult,
} from './ec20/enableControl';
// EC20 每设备录音开关（2026-11-25）：形状唯一事实源＝src/ec20/recordingControl.ts
// （type-only 转发，不手抄字段）。入参只含 imeiMasked，完整 IMEI 不跨 IPC。
import type {
  Ec20SetRecordingEnabledInput as _Ec20SetRecordingEnabledInput,
  Ec20SetRecordingEnabledResult as _Ec20SetRecordingEnabledResult,
} from './ec20/recordingControl';
// EC20-U2/A3（2026-11-25）：设备改名信封唯一事实源＝src/ec20/service.ts。
// SIM 身份/手工本机号码（2026-11-25）：ec20:simPhoneSet 入参/信封同源。
import type {
  Ec20RenameResult as _Ec20RenameResult,
  Ec20SimPhoneSetInput as _Ec20SimPhoneSetInput,
  Ec20SimPhoneSetResult as _Ec20SimPhoneSetResult,
} from './ec20/service';
// EC20 P1-U2（2026-11-25）：宿主音频端点只读枚举与 Windows 通知点击兜底载荷。
// 形状唯一事实源＝src/ec20/audioDevices.ts / src/ec20/notificationClick.ts
// （type-only 转发，不手抄字段，防漂移）。
import type {
  Ec20AudioDeviceView as _Ec20AudioDeviceView,
  Ec20AudioDevicesEnvelope as _Ec20AudioDevicesEnvelope,
  Ec20AudioRecommendation as _Ec20AudioRecommendation,
} from './ec20/audioDevices';
import type { Ec20NotificationClickPayload as _Ec20NotificationClickPayload } from './ec20/notificationClick';
// EC20 A1（2026-11-25）：音频设置/测试（试麦/试听）形状唯一事实源＝src/ec20/audioTest.ts
// （type-only 转发，不手抄字段，防漂移）。信封永不 reject；不含完整 IMEI/业务录音。
import type {
  Ec20AudioTestLevelEvent as _Ec20AudioTestLevelEvent,
  Ec20AudioTestMicStartInput as _Ec20AudioTestMicStartInput,
  Ec20AudioTestMicStartResult as _Ec20AudioTestMicStartResult,
  Ec20AudioTestMicStopResult as _Ec20AudioTestMicStopResult,
  Ec20AudioTestSpeakerInput as _Ec20AudioTestSpeakerInput,
  Ec20AudioTestSpeakerResult as _Ec20AudioTestSpeakerResult,
} from './ec20/audioTest';
// EC20 P1-S2b（2026-11-23）：出站短信入参/信封形状唯一事实源＝src/ec20/smsOutbound.ts
// （type-only 转发，不手抄字段，防漂移）。信封永不 reject。
import type {
  Ec20SmsSendInput as _Ec20SmsSendInput,
  Ec20SmsSendResult as _Ec20SmsSendResult,
} from './ec20/smsOutbound';
// EC20 P1-S3a（2026-11-23）：通话状态/动作信封/拨号入参形状唯一事实源＝src/ec20/callTypes.ts
// （type-only 转发，不手抄字段，防漂移）。信封永不 reject；视图不含完整 IMEI。
import type {
  Ec20CallActionResult as _Ec20CallActionResult,
  Ec20CallDialInput as _Ec20CallDialInput,
  Ec20CallStateEnvelope as _Ec20CallStateEnvelope,
  Ec20CallStateView as _Ec20CallStateView,
} from './ec20/callTypes';
// EC20 P1-S2c（2026-11-24）：全局新短信事件载荷形状唯一事实源＝src/ec20/smsInbound.ts
// （type-only 转发，不手抄字段，防漂移）。只含截断预览与脱敏设备 id，
// 完整 IMEI/全文绝不跨 IPC。
import type { Ec20SmsArrivedPayload as _Ec20SmsArrivedPayload } from './ec20/smsInbound';
// L-C 评审 P1-2（2026-11-13）：sync-completed 各相位形状单一出处＝src/deviceIdentity/syncProgress.ts
// 的 SyncCompletedSummary（含 queryFailed/queryError）。曾手抄窄形状丢两键 ⇒ 事件流/对话框
// 把「未读取」说成绿色 0；改为 type-only 转发，形状权威恒在 syncProgress 层（不手抄，防漂移）。
import type { SyncCompletedSummary as _SyncCompletedSummary } from './deviceIdentity/syncProgress';
// ④a 通信组形状（第五红线同口径）：唯一事实源＝src/db/types.ts，
// 这里只做别名转发进全局，渲染层不得 import ../db/*。
import type {
  CallRow as _CommCallRow,
  SmsRow as _CommSmsRow,
  MmsRow as _CommMmsRow,
  MmsAttachmentRow as _MmsAttachmentRow,
  CommQueryInput as _CommQueryInput,
  CommQueryResult as _CommQueryResult,
  NumberIdentityRow as _NumberIdentityRow,
  NumberIdentityBinding as _NumberIdentityBinding,
  NumberIdentityCourtBinding as _NumberIdentityCourtBinding,
  // D14-1：court_numbers 扩展字段行形状（单一事实源＝src/db/types.ts）
  CourtNumberRow as _CourtNumberRow,
} from './db/types';
// D14-4B：法院电话 CRUD 信封形状（单一事实源＝src/db/courtPhoneService，纯转发防漂移）
import type { CourtPhoneWriteResult as _CourtPhoneWriteResult } from './db/courtPhoneService';
// D15-2：关联引擎的形状（单一事实源＝src/callAudio/courtPhoneMatcher，纯转发防漂移）。
// 只转发渲染层消费的两张面：建议形状 + 理由枚举（回显/文案映射用）。
import type {
  MatchSuggestion as _MatchSuggestion,
  CourtMatchReason as _CourtMatchReason,
} from './callAudio/courtPhoneMatcher';
// 第五红线配套（①b ambient 统一）：M2 形状**唯一事实源仍是 src/db/caseDomain.ts**，
// 这里只做别名转发进全局，.vue/组件层不再（也不得）import ../db/*。
// 注意本文件是模块（顶部 import + 尾部 export {}），模块顶层接口全局不可见——
// 必须在 declare global 里以别名形态暴露。
import type {
  CaseListV2Result as _CaseListV2Result,
  CaseListRowV2 as _CaseListRowV2,
  CaseNumberBrief as _CaseNumberBrief,
  PartyMembershipRow as _PartyMembershipRow,
  CaseWorkspaceDetail as _CaseWorkspaceDetail,
  CaseCommsResult as _CaseCommsResult,
  CaseCommCourtMark as _CaseCommCourtMark,
  CourtNumberWriteResult as _CourtNumberWriteResult,
  CourtNumberWriteFailure as _CourtNumberWriteFailure,
  TimelineEventV2 as _TimelineEventV2,
  CourtRow as _CourtRow,
  PartyLibraryRow as _PartyLibraryRow,
  TodoRow as _TodoRow,
  SuggestionRow as _SuggestionRow,
  WorkbenchTodoListResult as _WorkbenchTodoListResult,
} from './db/caseDomain';
// T17③a 文书库形状（第五红线同口径）：唯一事实源＝src/db/documentService.ts，
// 这里只做别名转发进全局，渲染层不得 import ../db/*。
import type {
  DocumentQueryOptions as _DocumentQueryOptions,
  DocumentQueryResult as _DocumentQueryResult,
  DocumentCountOptions as _DocumentCountOptions,
  DecoratedDocRow as _DecoratedDocRow,
  DocumentGroupRow as _DocumentGroupRow,
  DocumentOcrTextRow as _DocumentOcrTextRow,
} from './db/documentService';
// ⑤a 转发规则形状（第五红线同口径）：唯一事实源＝src/ruleService.ts，
// 这里只做别名转发进全局，渲染层不得 import ../ruleService。
import type {
  ForwardRuleView as _ForwardRuleView,
  ForwardRuleInput as _ForwardRuleInput,
} from './ruleService';

interface ElectronAPI {
  // ⑤ parity 收口（2026-09-19）：旧成员 getDevices / connectDevice / pairDevice /
  // disconnectDevice / getDevicePhoneNumber / startMonitoring / stopMonitoring /
  // getMonitoredDevices / getMonitoredPhysicalDevices 随通道整链删除（handler/preload 桥/
  // 本声明/LEGACY_WHITELIST 四处同步；渲染层零消费取证见 parity 回报单）。
  // 设备域唯一出口 = device:* 成员块（下方 ⑤a/T4/T5b2 声明，rows/success 形状原样承接）。
  // ④ parity 收口（2026-09-19）：getCalls / getCallsCount / getMmsCount / getMmsAttachments
  // 四通道整链删净（handler + preload 桥 + 本声明 + T12-B 白名单条目；渲染层零消费，
  // 读口=callQuery / mmsQuery / mmsAttachments）。database.js 侧同名函数中仅
  // getMmsAttachments 保留为 queryMmsAttachments（mms:attachments）内部实现体（不 export）；
  // getCalls / getCallsCount / getMmsCount 函数体一并删除。
  // ④a 终裁（D-1）：getSms / getSmsCount 通道三层（preload 桥 + handler + 本声明）已删；
  // database.js 同名函数仅 test/ios/importer.test.js 直引消费（随测试卡收编）。
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getMms: (limit?: number, offset?: number) => Promise<any[]>;
  // —— ④a K 裁决：通信族既有 6 桥补声明（原 preload 有桥、types 无成员；④b SmsPage 仍是
  //    消费者，通道保留为 T13 薄转发地位）。行为与 preload 现状一字不差，仅收编守卫。——
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getSmsGroups: (limit?: number, offset?: number) => Promise<any[]>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getSmsGroupsCount: () => Promise<number>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getSmsByNumber: (number: string, limit?: number) => Promise<any[]>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  searchSms: (keyword: string, limit?: number) => Promise<any[]>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  pinSmsNumber: (number: string) => Promise<{ success: boolean }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  unpinSmsNumber: (number: string) => Promise<{ success: boolean }>;
  /**
   * T13 ④a 短信统一读（sms:query）。q 命中 number OR content；排序唯一 time DESC, id DESC。
   * rows=CommSmsRow（全列不裁剪）；total=过滤后全量计数；非法 limit/offset 回 { error }。
   */
  smsQuery: (input?: CommQueryInput) => Promise<CommQueryResult<CommSmsRow> | CaseDomainError>;
  /** T13 ④a 通话统一读（call:query）。q 只命中 number（通话无正文字段）。信封同 smsQuery。 */
  callQuery: (input?: CommQueryInput) => Promise<CommQueryResult<CommCallRow> | CaseDomainError>;
  /** T13 ④a 彩信统一读（mms:query）。q 命中 number OR subject OR content。信封同 smsQuery。 */
  mmsQuery: (input?: CommQueryInput) => Promise<CommQueryResult<CommMmsRow> | CaseDomainError>;
  /**
   * T13 ④a 彩信附件（mms:attachments）：rows 按 id 升序自然序（④a 起 SQL 钉死），
   * total=rows.length。④a 终裁 D-5：mmsId 非正整数回 { error }（不再让 SQL 绑参异常
   * 冒泡成 rejected promise），调用方按 `'error' in res` 判别。
   */
  mmsAttachments: (input: { mmsId: number }) => Promise<CommQueryResult<MmsAttachmentRow> | CaseDomainError>;
  // ⑤ parity 收口（2026-09-19，T 裁决）：旧成员 getSettings（全表原始 KV 含密钥）与
  // getRules / saveSettings / addRule / updateRule / deleteRule 随通道整链删除
  // （回读唯一出口 settingsGet、写入 settingsSave、规则 CRUD rule* 成员；取证见 parity 回报单）。
  /**
   * T10 新通道（domain:action + envelope）：masked 设置快照。
   * 非白名单键一律掩码（`••••`+后4位，格式同 callAudio 链路 maskKey）；
   * 仅 SETTINGS_PLAIN_WHITELIST（设置表单需回显原值的 14 键，⑤a F-1 读写同集；定义与逐键来源见
   * src/settingsService.ts）保留原值。失败时 ok=false + error，settings 为 {}。
   */
  settingsGet: () => Promise<{ ok: boolean; settings: Record<string, string>; error?: string }>;
  /**
   * app:info（2026-11-19，设置页内部版本显示）：应用/运行时版本快照。
   * {ok:true, info:{version,electron,chrome,node,platform,arch,isPackaged}} | {ok:false,error}；
   * 形状唯一事实源＝src/appInfo.ts（type-only 转发）。version=app.getVersion()
   * （打包态 = package.json 版本）；handler 任何异常收敛为 {ok:false,error}，永不 reject。
   */
  appInfo: () => Promise<_AppInfoEnvelope>;
  /**
   * EC20 虚拟设备 P1-S1（2026-11-23）：进程内串口服务状态快照。
   * 形状唯一事实源＝src/ec20/status.ts（type-only 转发）：{ok:true,status} |
   * {ok:false,status,error}。服务未启动/设备缺席也返回合法 status
   * （state='stopped'/'absent'），永不 reject；status 不含完整 IMEI。
   */
  ec20Status: () => Promise<_Ec20StatusEnvelope>;
  /**
   * EC20 手动重连：重新枚举 COM 口 → 打开 → 重放初始化（有界退避计数清零）。
   * {ok,status,error}；失败也带当前快照，永不 reject。
   */
  ec20Reconnect: () => Promise<_Ec20ReconnectResult>;
  /**
   * EC20 设备列表（P1-1）：全部已登记设备，**含缺席/离线**（只读 D1 store，
   * 不依赖活动 COM 口）。形状唯一事实源＝src/ec20/status.ts（type-only 转发）：
   * {ok:true,devices} | {ok:false,devices:[],error}；devices 只带脱敏 IMEI
   * （imeiMasked 尾 4 位），完整 IMEI 绝不跨 IPC。永不 reject。
   */
  ec20List: () => Promise<_Ec20DeviceListEnvelope>;
  /**
   * EC20-U2/A3（2026-11-25）：设备改名。displayName 是用户唯一名称源
   * （ec20_devices.display_name）；成功后 status/list 立即刷新。空名/含完整 IMEI/
   * 未连接/持久化失败 → {ok:false,error}，永不 reject。完整 IMEI 不跨 IPC。
   */
  ec20Rename: (displayName: string) => Promise<_Ec20RenameResult>;
  /**
   * EC20 SIM 身份/手工本机号码（2026-11-25）：号码绑定**当前 SIM**（ICCID 优先、
   * IMSI 兜底），绝不绑 IMEI/device_id，也绝不写 settings.ec20_phone_number。
   * 入参 {phone}：空串 = 清空；无 SIM 身份/号码形态非法 → fail closed。
   * 返回 {ok:true,status}|{ok:false,error}（形状唯一事实源＝src/ec20/service.ts），
   * status 的 phone/phoneSource/simIdentity 立即反映（完整 SIM 身份不跨 IPC）。
   */
  ec20SimPhoneSet: (input: _Ec20SimPhoneSetInput) => Promise<_Ec20SimPhoneSetResult>;
  /**
   * EC20 设备管理「连接开关」（2026-11-25）。入参 {imeiMasked?, enabled}：只接受
   * 脱敏 IMEI（status/list 的 imeiMasked），完整 IMEI 不跨 IPC；省略时按当前活动
   * 设备/唯一已登记设备解析，多台歧义 fail loud。停用前若通话非 idle 一律拒绝
   * （绝不切断通话）：成功则停服务/串口并关闭 EC20 窗口；启用则启动/重连服务。
   * 返回 {ok,enabled}|{ok:false,error}（形状唯一事实源＝src/ec20/enableControl.ts），
   * 永不 reject。可见性（浮层图标是否显示）由 status/list 的 enabled/state 计算。
   */
  ec20SetEnabled: (input: _Ec20SetEnabledInput) => Promise<_Ec20SetEnabledResult>;
  /**
   * EC20 采集状态卡「录音」开关（2026-11-25）。入参 {imeiMasked?, enabled}：
   * 只接受脱敏 IMEI，完整 IMEI 不跨 IPC；与连接开关独立（设备停用也可切换）。
   * 关闭后 EC20 通话/音频/短信照常，但不起 WAV、不建 call_recordings、不入 ASR；
   * 通话中切换只影响下一通。返回 {ok,enabled}|{ok:false,error}
   * （形状唯一事实源＝src/ec20/recordingControl.ts），永不 reject。
   */
  ec20SetRecordingEnabled: (input: _Ec20SetRecordingEnabledInput) => Promise<_Ec20SetRecordingEnabledResult>;
  /**
   * 打开独立 EC20 窗口（2026-11-25）：模块级单例，已打开则 restore/show/focus；
   * 复用同一 preload/渲染 bundle，query 标记 ec20Window=1。窗口不是主窗口子窗口；
   * 关闭它不影响主窗口/浮层图标/串口服务。信封永不 reject。
   */
  ec20OpenWindow: () => Promise<_Ec20WindowResult>;
  /**
   * 关闭 EC20 独立窗口（幂等）。应用退出或主窗口销毁时主进程也会自动关闭；
   * 信封永不 reject。
   */
  ec20CloseWindow: () => Promise<_Ec20WindowResult>;
  /**
   * EC20 宿主音频端点只读枚举（P1-U2）：decibri 惰性适配器，只列输入/输出端点
   * （**不开任何流**）。形状唯一事实源＝src/ec20/audioDevices.ts（type-only 转发）：
   * {ok:true,inputs,outputs} | {ok:false,inputs:[],outputs:[],error}；
   * 原生模块缺失/枚举异常全部收敛进信封，永不 reject。每条只含
   * id/guid/name/friendlyName/isDefault/isEc20/hostSelectable/isVirtual/kind
   * （index 等内部字段不跨 IPC；registryAvailable=false 时全部 hostSelectable=false）。
   */
  ec20AudioDevices: () => Promise<_Ec20AudioDevicesEnvelope>;
  /**
   * EC20 A1（2026-11-25）：试麦。显式选择宿主输入端点（稳定 id / WASAPI GUID），
   * 5s 自动停、100ms 推送 RMS 电平（`onEc20AudioTestLevel`）；通话中/默认端点/
   * 仅显示名/EC20 UAC 端点一律拒绝。信封永不 reject，失败形如
   * {ok:false,code,error}（形状唯一事实源＝src/ec20/audioTest.ts）。
   */
  ec20AudioTestMicStart: (input: _Ec20AudioTestMicStartInput) => Promise<_Ec20AudioTestMicStartResult>;
  /** 停止试麦（幂等；未在测试时也返回 {ok:true}）。 */
  ec20AudioTestMicStop: () => Promise<_Ec20AudioTestMicStopResult>;
  /**
   * 试听：显式选择宿主输出端点播放 500–1000ms 低音量测试音（ding/sine），
   * **绝不改变系统默认端点**。通话中拒绝。信封永不 reject。
   */
  ec20AudioTestSpeaker: (input: _Ec20AudioTestSpeakerInput) => Promise<_Ec20AudioTestSpeakerResult>;
  /**
   * 试麦电平/结束事件（`ec20:audio-test-level`）：done=false 为周期电平，
   * done=true 表示流已释放；失败结束时带 code/error。返回反订阅函数。
   * 形状唯一事实源＝src/ec20/audioTest.ts（type-only 转发）。
   */
  onEc20AudioTestLevel: (callback: (data: _Ec20AudioTestLevelEvent) => void) => () => void;
  /**
   * EC20 发送短信（P1-S2b）：入参 {destination,text,outboxId?}。
   * 返回形状唯一事实源＝src/ec20/smsOutbound.ts（type-only 转发）：
   * {ok,outboxId,smsId?,status,error?}；校验失败/未就绪/串口错误全部收敛进
   * 信封，永不 reject。发送号码只允许 + / 00 国际前缀或纯数字，紧急号码拒绝；
   * outbox 先落库再 CMGS，已提交分片绝不重发。
   */
  ec20SmsSend: (input: _Ec20SmsSendInput) => Promise<_Ec20SmsSendResult>;
  /**
   * EC20 通话（P1-S3a）：实时视图 + 接听/拒接/挂断/拨号。
   * 形状唯一事实源＝src/ec20/callTypes.ts（type-only 转发）；全部永不 reject。
   * 视图只有 phase/callStatus/number/audio/recording 等运行态，不含完整 IMEI。
   */
  ec20CallState: () => Promise<_Ec20CallStateEnvelope>;
  ec20CallDial: (input: Ec20CallDialInput) => Promise<_Ec20CallActionResult>;
  ec20CallAnswer: () => Promise<_Ec20CallActionResult>;
  ec20CallReject: () => Promise<_Ec20CallActionResult>;
  ec20CallHangup: () => Promise<_Ec20CallActionResult>;
  /**
   * EC20 全局新短信事件（P1-S2c）：任意页面横幅的数据源。
   * 只在完整消息首次持久化成功后由主进程广播；CMGL 历史补收不广播（防排空风暴）。
   * 载荷形状唯一事实源＝src/ec20/smsInbound.ts：{smsId,number,preview,time,
   * displayName,deviceIdMasked}；preview 已截断、deviceId 已脱敏，
   * 完整 IMEI/全文绝不跨 IPC。返回反订阅函数（T15a 同口径）。
   */
  onEc20SmsArrived: (callback: (data: _Ec20SmsArrivedPayload) => void) => () => void;
  /**
   * EC20 Windows 通知点击兜底（P1-U2）：部分机器 Toast 不派发 action/reply，
   * 主进程在通知 click 时已聚焦主窗口并广播 `ec20:notification-click`
   * （{kind:'call'|'sms', number, displayName}；形状唯一事实源＝
   * src/ec20/notificationClick.ts）。渲染层据此开 EC20 dock（来电横幅/短信预填），
   * **绝不自动接听**。返回反订阅函数（T15a 同口径）。
   */
  onEc20NotificationClick: (callback: (data: _Ec20NotificationClickPayload) => void) => () => void;
  /**
   * ⑤ parity 取证定夺（2026-09-19）：setDeviceName / getAllDeviceNames 零消费取证**未通过**
   * （iOS udid 无 canonical 族，stores/iosImport.ts 经 IosBridge 活消费）→ 保留 @deprecated。
   * @deprecated 旧通道（T12 守卫标注）：canonical 域新代码用 deviceSetDisplayName / deviceList 行内 label
   */
  setDeviceName: (serial: string, displayName: string) => Promise<{ success: boolean }>;
  /** @deprecated 旧通道（T12 守卫标注）：canonical 域别名读口 = deviceList 行内 label */
  getAllDeviceNames: () => Promise<Record<string, string>>;
  /** T15a：返回反订阅函数 */
  onCallStateChanged: (callback: (data: { state: number; serial: string }) => void) => () => void;
  /** T15a：返回反订阅函数 */
  onSmsArrived: (callback: (data: { serial: string }) => void) => () => void;
  /** T15a：返回反订阅函数 */
  onMmsArrived: (callback: (data: { serial: string; data: any }) => void) => () => void;
  /** T15a：返回反订阅函数 */
  onDeviceError: (callback: (data: { serial: string; error: string }) => void) => () => void;
  onCourtDocsArrived: (callback: (data: { serial: string; smsId: number; count: number }) => void) => () => void;
  /** T15a：返回反订阅函数 */
  onWindowShown: (callback: () => void) => () => void;
  // ⑤ parity 收口（2026-09-19）：旧成员 startSync / cancelSync 随通道整链删除。
  // 原 startSync JSDoc 钉死的时序/兜底口径（T5c-1/T5-sync-relax/T1：事件先于 promise
  // resolve 发出、消费端不得用 promise 结果覆写已写入终态、事件缺失时用 summary
  // 落终态、代开监控保持运行）**语义不变**，唯一出处迁至 deviceSyncStart 成员注释。
  /**
   * T1：同步事件载荷。serial = 事件发出瞬间的 active 裸 serial；canonicalId =
   * 物理设备键（legacy 实例为 null）。渲染层进度键统一为 canonicalId || serial
   *（deviceIdentity/syncProgress.ts 单一出处）。
   */
  /** T15a：返回反订阅函数 */
  onSyncProgress: (callback: (data: { serial: string; canonicalId?: string | null; phase: string; current: number; total: number; pdfCount?: number }) => void) => () => void;
  /** T15a：返回反订阅函数；L-C 评审 P1-2：completed 各相位=_SyncCompletedSummary 转发形状（queryFailed/queryError 不得在消费端重建时丢弃） */
  onSyncCompleted: (callback: (data: _SyncCompletedSummary & { serial: string; canonicalId?: string | null }) => void) => () => void;
  /** T15a：返回反订阅函数 */
  onSyncError: (callback: (data: { serial: string; canonicalId?: string | null; error: string }) => void) => () => void;
  // ③b parity 摘除（2026-09-18）：getCourtDocuments / getCourtDocumentsCount 成员声明已删
  // （main.js handler 与 preload 桥同卡摘除；读面唯一出口 documentsQuery/documentsCount）。
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getCourtDocumentsBySms: (smsId: number) => Promise<any[]>;
  /**
   * @deprecated 旧通道（③a 补声明缺口）：薄转发 documents:query({ caseNumber, onlySubpoena: true })，
   * T17③a 起返回装饰行（纯增量列）；新代码请用 documentsQuery。
   */
  getSubpoenaDocumentsByCaseNumber: (caseNumber: string, limit?: number) => Promise<DecoratedDocRow[]>;
  /**
   * ④a parity（2026-09-18）：main.js 同名死通道 'getCourtDocCountsBySms' 已删（G 裁决），
   * 本成员**不再是旧通道名**而是 preload 旧名桥 → 通道 documents:smsCounts（在用的改名薄转发），
   * 故摘 @deprecated 标注（T12-B 三方一致：标注集合==旧通道∩成员）。
   * 现消费者 App.vue 短信角标（④b 经 stores/sms 换源；本桥去留归 parity 收口卡 James 裁决）。
   */
  getCourtDocCountsBySms: (smsIds: number[]) => Promise<Record<number, number>>;
  // 打开目录选择对话框并返回所选路径（取消为 null）
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  openCourtDownloadDir: () => Promise<string | null>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  testCourtDownload: (url: string) => Promise<{ success: boolean; count?: number; files?: Array<{name: string; size: number}>; hasSubpoena?: boolean; message?: string }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  batchDownloadCourtPdfs: (text: string) => Promise<{
    success: boolean;
    urlCount?: number;
    pdfCount?: number;
    caseNumber?: string | null;
    files?: Array<{ name: string; size: number; path: string }>;
    hasSubpoena?: boolean;
    errors?: Array<{ url: string; error: string }>;
    /**
     * 批量补签收结果（2026-12-01 法院签收回执 v2 / B 卡，任务书 §3.5）：
     * 开关关 / 无 wssd 链接时为空数组；`skipped` 表示库内已 sent 的幂等跳过。
     */
    receipts?: Array<{
      sdbh: string;
      status: 'sent' | 'failed' | 'skipped_partial';
      verify?: string | null;
      /**
       * 本次/库内核验方式（2026-12-01 P2 收口）：sjhm=手机号后 4 位，
       * zjhm=原告证件号后 4 位；未核验（partial/无候选等）时缺省。
       */
      verifyMethod?: 'sjhm' | 'zjhm' | null;
      lastError?: string;
      skipped?: boolean;
    }>;
    message?: string;
  }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  repairMissingCourtDocuments: () => Promise<{
    success: boolean;
    error?: string;
    count?: number;
    downloaded?: number;
    failed?: number;
    results?: Array<{
      id: number;
      document_name: string;
      status: 'ok' | 'no-files' | 'skip' | 'error';
      reason?: string;
      error?: string;
      case_number?: string | null;
      files?: Array<{ name: string; filePath: string; fileSize: number }>;
    }>;
    verifyResult?: { repaired: number; missing: number; downloadDir: string } | null;
  }>;
  onRepairProgress: (cb: (payload: { phase: string; total?: number; index?: number; id?: number; document_name?: string; downloaded?: number; failed?: number }) => void) => () => void;
  /**
   * @deprecated 旧通道（③b 补声明缺口，同 ③a getCourtDocumentsCount 先例）：文书库「校验文件位置」
   * 现用通道；③a 契约无等价 domain:action，缺口已列 ③b 回报单（待 James 裁决后随通道一并退役）。
   */
  verifyCourtDocumentPaths: () => Promise<{
    total: number;
    downloadDir?: string;
    repaired: Array<{ id: number; document_name: string; old_path: string | null; new_path: string }>;
    missing: Array<{ id: number; document_name: string; file_path: string | null }>;
  }>;
  /**
   * @deprecated 旧通道（③b 补声明缺口）：既有案件/未归案文书的案号候选（手动归案/编辑/上传抽屉下拉）；
   * 新契约的「案号候选」通道待立（③b 回报单），届时本通道退役。
   */
  getAllCaseNumbers: (limit?: number) => Promise<string[]>;

  // Court hearings (开庭日历)
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  addCourtHearing: (data: CourtHearingInput) => Promise<number>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  updateCourtHearing: (id: number, data: CourtHearingInput) => Promise<{ success: boolean }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  deleteCourtHearing: (id: number) => Promise<{ success: boolean }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getCourtHearings: (limit?: number, offset?: number) => Promise<CourtHearing[]>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getCourtHearingsCount: () => Promise<number>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getCourtHearingsByMonth: (year: number, month: number) => Promise<CourtHearing[]>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getUpcomingHearings: (limit?: number) => Promise<CourtHearing[]>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  openPdfPicker: () => Promise<string | null>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  extractHearingFromPdf: (pdfPath: string) => Promise<{ success: boolean; data?: CourtHearingInput; error?: string }>;
  /** T15a：返回反订阅函数 */
  onSubpoenaDownloaded: (callback: (data: SubpoenaDownloadedData) => void) => () => void;

  // Manual legal document upload (法律文书模块)
  // ③b parity 摘除（2026-09-18）：legal 写族五成员（pickLegalDocFiles/uploadLegalDocuments/
  // deleteLegalDocument/updateLegalDocument/refreshLegalDocumentCaseNumber）声明已删；
  // 写面唯一出口是 documents* 成员（见下 documents 区段），返回形状逐字沿用。
  onLegalDocsUploaded: (callback: (data: { uploaded: LegalDocRecord[]; subpoenas: LegalDocRecord[] }) => void) => () => void;
}

interface LegalDocRecord {
  id: number;
  file_path: string;
  document_name: string;
  case_number: string | null;
  is_subpoena: boolean;
  file_size: number;
}

interface LegalDocUploadResult {
  success: boolean;
  uploaded: LegalDocRecord[];
  failed: Array<{ sourcePath: string; error: string }>;
  subpoenas: LegalDocRecord[];
}

interface CourtHearingInput {
  court_name: string;
  case_number: string;
  hearing_time: string;
  hearing_location?: string;
  notes?: string;
  source_type?: string;
  source_sms_id?: number | null;
  source_pdf_path?: string;
}

interface CourtHearing {
  id: number;
  court_name: string;
  case_number: string;
  hearing_time: string;
  hearing_location: string;
  notes: string;
  source_type: string;
  source_sms_id: number | null;
  source_pdf_path: string;
  created_at: string;
  updated_at: string;
}

interface SubpoenaDownloadedData {
  files: Array<{ name: string; filePath: string }>;
}

// ===== 2026-09 文书卷宗能力（与 src/db/types.ts 、src/archive/archiveTypes.ts 保持一致）=====
interface CaseRow {
  id: number;
  case_number: string;
  court_name: string | null;
  case_type: 'civil' | 'criminal' | 'administrative' | 'enforcement' | 'bankruptcy' | 'unknown';
  stage: 'first_trial' | 'second_trial' | 'retrial' | 'enforcement' | 'preservation' | 'other' | 'unknown';
  title: string | null;
  parties_json: string;
  status: 'active' | 'closed';
  folder_path: string | null;
  next_hearing_at: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  // T18/M1 重建新列 + M2 close_method（旧形状库行不含 ⇒ 可选；与 src/db/types.ts 同步）
  our_role?: string | null;
  cause?: string | null;
  subject_amount?: number | null;
  current_stage?: string | null;
  close_method?: string | null;
  alias?: string | null;
}

interface ArchiveRuleRow {
  id: number;
  scope: string;
  keyword: string;
  item_code: string;
  hit_count: number;
  source: 'builtin' | 'learned' | 'manual';
  created_at: string;
  updated_at: string;
}

interface CourtDocumentRow {
  id: number;
  sms_id: number | null;
  original_url: string | null;
  document_name: string | null;
  file_path: string | null;
  file_size: number;
  download_time: string | null;
  status: string | null;
  case_number: string | null;
  source_type: string | null;
  doc_type: string | null;
  doc_title: string | null;
  archive_item: string | null;
  content_hash: string | null;
  sort_order: number;
  classifier_src: 'builtin' | 'learned' | 'manual' | 'ai' | null;
  case_id: number | null;

  // —— D14-1 新增列（OCR 全量文本提取）——
  // 可选：旧库行在幂等 ALTER 之前不含这些键。
  /** OCR 全量文本（纯文本，视觉模型提取） */
  ocr_text?: string | null;
  /** OCR 状态：pending/processing/completed/failed */
  ocr_status?: string | null;
  /** OCR 模型名称（如 'doubao-vision-pro-32k'） */
  ocr_model?: string | null;
  /** OCR 完成时间（datetime 格式） */
  ocr_at?: string | null;
}

interface CourtDocGroup {
  itemCode: string;
  itemName: string;
  docs: CourtDocumentRow[];
}

interface ArchiveBuildResult {
  ok: boolean;
  outDir?: string;
  files?: { path: string; kind: 'cover' | 'register' | 'catalog' | 'merged_pdf' }[];
  missingRequired?: string[];
  warnings?: string[];
  pages?: number;
  error?: string;
}

interface ArchiveChecklistItem {
  code: string;
  name: string;
  required: boolean;
  generated?: boolean;
}

// ===== M2 案件工作区（五切片①a 后端契约）：M2 形状单一出处＝src/db/caseDomain.ts / caseNumber.ts，经文件底部 declare global 纯转发别名暴露给渲染层；①a 曾在此手抄局部接口，①b 评审 P2 收口后删除（防双抄漂移）
interface CaseDomainError {
  error: string;
}

interface ElectronAPI {
  // 案件数据变化事件；返回反订阅函数
  onCasesChanged: (callback: (data?: unknown) => void) => () => void;

  // 本地文件/目录打开（仅本机 shell，不联网）
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  openFilePath: (filePath: string) => Promise<{ success: boolean; error?: string }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  openFilePathInFolder: (filePath: string) => Promise<{ success: boolean; error?: string }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  openFolderPath: (dirPath: string) => Promise<{ success: boolean; error?: string }>;

  // 案件
  // ③b：caseList 成员随旧 case:list 通道摘除（录音域换源 caseListV2 后 grep 归零）；
  // CaseRow 声明保留（caseEnsureByNumber/caseUpdate 等仍回旧形状）。
  /** 取已有案件，不存在则按案号建（失败时返回 { error }） */
  caseEnsureByNumber: (caseNumber: string) => Promise<CaseRow | { error: string }>;
  caseUpdate: (id: number, patch: Partial<CaseRow>) => Promise<{ success: boolean }>;
  /** M2 扩展：可选结案方式（判决/调解/撤诉/终本/执结），省略=不写 close_method */
  caseClose: (id: number, method?: string | null) => Promise<{ success: boolean }>;
  caseReopen: (id: number) => Promise<{ success: boolean }>;
  caseMigrateNow: () => Promise<{
    casesCreated: number;
    docsLinked: number;
    normalized: number;
    mergedCases: number;
  }>;

  // ---- M2 案件工作区（五切片①a；实现在 src/db/caseDomain.ts）----
  caseListV2: (opts?: { keyword?: string; status?: 'active' | 'closed' | ''; stage?: string; courtId?: number; limit?: number; offset?: number }) => Promise<CaseListV2Result | CaseDomainError>;
  caseWorkspace: (input: { caseId: number }) => Promise<CaseWorkspaceDetail | CaseDomainError>;
  caseCreate: (input: { title: string; cause?: string | null; ourRole?: string | null; subjectAmount?: number | null }) => Promise<{ caseId: number } | CaseDomainError>;
  caseNumberAdd: (input: { caseId: number; rawNumber: string }) => Promise<{ numberId: number; canonical: string; courtId: number | null; courtPending: boolean } | { conflictCaseId: number; canonical: string } | CaseDomainError>;
  caseNumberSetPrimary: (input: { caseId: number; numberId: number }) => Promise<{ ok: true } | CaseDomainError>;
  caseNumberReassign: (input: { numberId: number; toCaseId: number }) => Promise<{ ok: true } | CaseDomainError>;
  /** 四要素纯解析预览（①b 增补：零写无副作用；形状 = db/caseNumber.CaseNumberParts 单一出处） */
  caseNumberParse: (raw: string) => Promise<DbCaseNumberParts>;
  casePartyAdd: (input: { caseId: number; side: 'plaintiff' | 'defendant' | 'third_party'; partyId?: number; newParty?: { name: string; kind?: string | null; idKind?: string | null; idNumber?: string | null }; thirdPartyKind?: string | null; agentPartyIds?: number[] }) => Promise<{ membershipId: number; partyId: number; existed?: boolean } | { conflictPartyId: number; error: string } | CaseDomainError>;
  casePartyExit: (input: { membershipId: number; exitStatus: 'withdrawn' | 'dismissed' }) => Promise<{ ok: true } | CaseDomainError>;
  casePartyAgents: (input: { membershipId: number; agentPartyIds: number[]; scope: 'general' | 'special' }) => Promise<{ ok: true } | CaseDomainError>;
  caseCourtSet: (input: { caseId: number; courtId: number; proceeding?: string | null }) => Promise<{ ok: true } | CaseDomainError>;
  partySave: (input: { id?: number; name: string; kind?: string | null; idKind?: string | null; idNumber?: string | null; gender?: string | null; address?: string | null; note?: string | null; legalRepresentative?: string | null; orgName?: string | null }) => Promise<{ partyId: number } | { conflictPartyId: number } | CaseDomainError>;
  partyList: (opts?: { keyword?: string; limit?: number }) => Promise<{ rows: PartyLibraryRow[]; total: number }>;
  partyVerify: (input: { partyId: number; idKind: string; idNumber: string }) => Promise<{ ok: true } | { ok: false; conflictPartyId: number } | CaseDomainError>;
  partyMerge: (input: { fromId: number; toId: number }) => Promise<{ ok: true } | CaseDomainError>;
  partyContactAdd: (input: { partyId: number; rawNumber: string; label?: string | null }) => Promise<{ contactId: number; existed?: boolean } | CaseDomainError>;
  /** ④a 终裁 D-2.3：changed = UPDATE 实际失效行数（0 = 无生效绑可撤，不再静默吞） */
  partyContactRevoke: (input: { partyId: number; contactId: number }) => Promise<{ ok: true; changed: number } | CaseDomainError>;
  courtList: (opts?: { keyword?: string }) => Promise<{ rows: CourtRow[]; total: number }>;
  courtSave: (input: { id?: number; name: string; level?: string | null; standardCode?: string | null; region?: string | null; phone?: string | null; address?: string | null; note?: string | null }) => Promise<{ courtId: number } | { conflictName: number } | { conflictCode: number } | CaseDomainError>;
  courtAliasAdd: (input: { courtId: number; alias: string }) => Promise<{ ok: true } | CaseDomainError>;
  /**
   * D14-4B：法院电话 CRUD（手动增改删；实现＝src/db/courtPhoneService）。
   * 行形状＝CourtNumberRow（db/types 单一出处，含 D14-1 五扩展列）；
   * 列表排序 verified DESC, confidence DESC, created_at DESC。
   * 非法 courtId 抛出（而非静默空数组）；增改删一律回信封不抛。
   * 自动提取与时间轴不上轴的手动行区分见 D14-3/D14-4（source_doc_id 谓词）。
   */
  courtListPhones: (courtId: number) => Promise<CourtNumberRow[]>;
  /** 归一（partyContact 单一出处）→ INSERT OR IGNORE 去重；重复号码回 { success:false, error:'该号码已存在' } */
  courtAddPhone: (input: {
    courtId: number;
    phoneNumber: string;
    department?: string | null;
    sourceDocId?: number | null;
    confidence?: number | null;
    note?: string | null;
  }) => Promise<CourtPhoneWriteResult>;
  /** 只更新出现的键（department/confidence/verified/note）；号码本身不可改 */
  courtUpdatePhone: (
    phoneId: number,
    updates: {
      department?: string | null;
      confidence?: number | null;
      verified?: boolean | number;
      note?: string | null;
    },
  ) => Promise<CourtPhoneWriteResult>;
  courtDeletePhone: (phoneId: number) => Promise<CourtPhoneWriteResult>;
  // D14-4：objectType 白名单与后端 TimelineEventV2['kind'] 同步扩 'court_phone'
  // （只做契约声明；筛选下拉/图标等 UI 面归 D14-5）。
  // N1（2026-10-28）：再同步扩 'recording'（归案录音上轴）与 'case_created'（建案事件）。
  // 编译期护栏：后端 kind 联合扩了而这里漏扩，store/组件传新值即 tsc 红。
  // 'call' 仍**不在**白名单（通话上轴属 M3 §7）。
  caseTimelineV2: (input: { caseId: number; objectType?: 'document' | 'hearing' | 'sms' | 'court_phone' | 'recording' | 'case_created'; caseNumberId?: number }) => Promise<TimelineEventV2[] | CaseDomainError>;
  caseComms: (input: { caseId: number; limit?: number }) => Promise<CaseCommsResult | CaseDomainError>;
  caseHearings: (input: { caseId: number }) => Promise<Record<string, unknown>[] | CaseDomainError>;
  /**
   * ④a 号码身份批量反查（case:numberIdentity，任务书 §4.1-5 + ④a 终裁 D-2/D-3/D-4）：
   * trim→去重→上限 500（超限回 { error:'号码数量超过上限' }）；归一失败号码丢弃；
   * rows 含「有生效当事人绑定 ∪ 服务号 ∪ **有法院绑定（⑩c-1，courtBindings 非空）**」
   * ——不在 rows 中 = 未绑定/未解析（前端徽标口径；⑩c-1 起「法院号」为第四徽标态）；
   * number=归一后号码，rawNumbers=收敛到它的全部输入原始串（store 按其建 map，
   * 禁 import ../db/* 归一）；bindings 经终态重定向（合并留行绑号在终态名下），
   * 解绑键 = binding.boundPartyId + binding.contactId（勿用终态 partyId 对准行）；
   * courtBindings（⑩c-1 纯增量，无绑定=空数组）：courtId/courtName/caseCount
   * （caseCount=该法院**当前归属**案件数，is_current=1 口径，形状单一出处
   * db/types.NumberIdentityCourtBinding）。
   */
  caseNumberIdentity: (input: { numbers: string[] }) => Promise<{ rows: NumberIdentityRow[] } | CaseDomainError>;
  /**
   * ⑩c-1 号码级法院绑定（设计 §5.3 态 2；实现 src/db/caseDomain.bindCourtNumber）。
   * 归一在 service 层（partyContact 单一出处，渲染层零归一）；重复绑定 =
   * { ok:true, changed:false }；校验失败（courtId 非正整数/court 查无/空号/归一失败）
   * = { ok:false, error }（无 changed 键，⑩-0A 信封先例）。
   */
  caseCourtNumberBind: (input: { courtId: number; number: string }) => Promise<CourtNumberWriteResult | CourtNumberWriteFailure>;
  /** ⑩c-1 解除法院绑定：按归一键解（'+86…' 与裸号解同一行）；重复解绑 changed:false */
  caseCourtNumberUnbind: (input: { courtId: number; number: string }) => Promise<CourtNumberWriteResult | CourtNumberWriteFailure>;

  // ---- M4 工作台待办中心（五切片②a；实现在 src/db/caseDomain.ts，纯逻辑 src/db/todoRules.ts）----
  /** windowDays：缺省=7；0/null=不限（②b「全部」档） */
  todoList: (opts?: { windowDays?: number | null }) => Promise<WorkbenchTodoListResult | CaseDomainError>;
  todoManualAdd: (input: { title: string; caseId?: number | null; dueAt?: string | null; note?: string | null }) => Promise<{ todoKey: string } | CaseDomainError>;
  todoManualUpdate: (input: { todoKey: string; patch: { title?: string; caseId?: number | null; dueAt?: string | null; note?: string | null } }) => Promise<{ ok: true } | CaseDomainError>;
  todoManualDelete: (input: { todoKey: string }) => Promise<{ ok: true } | CaseDomainError>;
  /** done 仅手动行（②b「完成」）；派生行 dismissed/deferred/open（open=清覆盖） */
  todoSetStatus: (input: { todoKey: string; status: 'dismissed' | 'deferred' | 'open' | 'done'; days?: number }) => Promise<{ ok: true } | CaseDomainError>;
  linkAccept: (input: { suggestionId: number; overrides?: { caseId?: number | null; courtId?: number | null } }) => Promise<{ ok: true; effectCaseId: number | null } | CaseDomainError>;
  linkDismiss: (input: { suggestionId: number }) => Promise<{ ok: true } | CaseDomainError>;
  /** 按 subject 过滤的建议子集；返回形状与 todo:list 的 suggestions 字段完全同形 */
  documentsSuggestions: (input?: { subjectKind?: 'court_document' | 'case_number'; subjectId?: number | null; windowDays?: number | null }) => Promise<SuggestionRow[] | CaseDomainError>;

  // ---- T17③a 文书库后端契约（实现＝src/db/documentService.queryDocuments/countDocuments；
  // 行读唯一通道 documents:query，形状单一出处 documentService，经本文件底部 declare global 别名转发）----
  /** court_documents 行读唯一通道（未识别口径＝case_id IS NULL；排序 download_time DESC, id DESC） */
  documentsQuery: (opts?: DocumentQueryOptions) => Promise<DocumentQueryResult | CaseDomainError>;
  /** 总数唯一出口（unlinked/sourceType 可组合；缺省=全表计数） */
  documentsCount: (opts?: DocumentCountOptions) => Promise<number>;
  /**
   * 文书 OCR 全文（任务 D：列表通道已裁掉 ocr_text，按需读）。null＝行不存在。
   * 形状单一出处＝documentService.getDocumentOcrText。
   */
  documentsGetOcrText: (id: number) => Promise<DocumentOcrTextRow | null>;
  /**
   * 按案号分组汇总（main 线收尾卡③；组键＝case_number 原始串，case_number:null＝案号串空未识别组；
   * 排序 last_download=MAX(download_time) DESC；limit 默认 200。组内行读仍走 documentsQuery）
   */
  documentsGroups: (opts?: { limit?: number }) => Promise<DocumentGroupRow[] | CaseDomainError>;
  /** 按短信 id 批量聚合文书数（旧 getCourtDocCountsBySms 改名薄转发；④ 通信组接手） */
  documentsSmsCounts: (smsIds: number[]) => Promise<Record<number, number>>;
  /** 上传文书入库（旧 uploadLegalDocuments 的新名；渲染层新代码只准用本桥） */
  documentsUpload: (items: Array<{ sourcePath: string; caseNumber?: string | null; displayName?: string }>) => Promise<LegalDocUploadResult>;
  /** 删除文书（旧 deleteLegalDocument 的新名） */
  documentsDelete: (id: number, removeFile?: boolean) => Promise<{ id: number; file_path: string | null; removed_file: boolean } | null>;
  /** 编辑文书记录（旧 updateLegalDocument 的新名） */
  documentsUpdate: (id: number, fields: { document_name?: string; case_number?: string | null; status?: string }) => Promise<{ success: boolean }>;
  /** 重侦案号（旧 refreshLegalDocumentCaseNumber 的新名） */
  documentsRefreshCaseNumber: (id: number) => Promise<{ id: number; case_number: string | null; changed: boolean } | null>;
  /** AI OCR 识别案号并归案（旧 autoArchiveCourtDocument 的新名） */
  documentsAutoArchive: (docId: number, pdfPath: string) => Promise<{ success: boolean; caseNumber?: string; message?: string }>;
  /** 手动归案（旧 updateCourtDocumentCaseNumber 的新名） */
  documentsAssign: (docId: number, caseNumber: string) => Promise<{ success: boolean }>;
  /** 文件选择对话框（旧 pickLegalDocFiles 的新名） */
  documentsPickFiles: () => Promise<string[] | null>;
  /**
   * D14-2：手动触发文书 OCR 全量文本提取（自动触发在入库富化路径）。
   * completed 行直接返回库内文本（cached:true）；processing 行返回失败「正在处理中」；
   * 同 content_hash 复用既有结果时亦带 cached:true。
   */
  documentsOcrFullText: (docId: number) => Promise<{ success: boolean; text?: string; error?: string; cached?: boolean }>;

  /**
   * D14-3：手动触发法院电话提取（自动触发在 OCR 成功分支之后，异步不阻塞 OCR 队列）。
   * saved = 本次实际写入 court_numbers 的行数（重复绑定不计）；extracted = 正则命中的唯一号码数。
   * 失败原因：文书不存在 / 文书未 OCR / 文书未归案 / 案件未关联法院。
   */
  documentsExtractPhones: (docId: number) => Promise<{
    success: boolean;
    saved?: number;
    extracted?: number;
    error?: string;
  }>;

  // 文书分类与学习规则
  docClassifyAll: () => Promise<{ hashed: number; classified: number }>;
  docReclassify: (docId: number, itemCode: string) => Promise<{ success: boolean }>;
  docGroupsByCase: (caseNumber: string) => Promise<CourtDocGroup[]>;
  docRulesList: () => Promise<ArchiveRuleRow[]>;
  /** 删学习规则并回退重算非人工行（③a 订正 T11 P2 不实声明：实为 {deleted, recomputedDocs}） */
  docRulesDelete: (id: number) => Promise<{ deleted: boolean; recomputedDocs: number }>;
  // 一键卷宗
  archiveBuild: (opts: { caseNumber: string; template?: 'practical'; outRoot?: string }) => Promise<ArchiveBuildResult>;
  archiveChecklist: (template?: 'practical') => Promise<ArchiveChecklistItem[]>;
  onArchiveProgress: (callback: (data: { caseNumber: string; phase: 'group' | 'merge' | 'docx' | 'done'; done: number; total: number }) => void) => () => void;

  // ===== 通话录音（2026-09-11；字段与 src/db/types.ts、src/callAudio/* 对齐）=====
  callAudioGetState: () => Promise<{ ok: boolean; error?: string } & Partial<CallAudioState>>;
  callAudioList: (opts?: CallAudioListOpts) => Promise<{ ok: boolean; error?: string; rows: CallRecordingListRow[]; total: number }>;
  callAudioGet: (id: number) => Promise<{ ok: boolean; error?: string; row: CallRecordingRow | null; playable: boolean; path: string | null }>;
  /**
   * 录音大文本三列（任务 D：列表已裁剪，按需读）。null＝行不存在。
   * 形状单一出处＝callRecordingService.getCallRecordingAsrText。
   */
  callAudioGetAsrText: (id: number) => Promise<{ ok: boolean; error?: string; row: CallRecordingAsrTextRow | null }>;
  callAudioConfirm: (id: number, input: { keep: boolean; caseId?: number | null; asrText?: string | null; note?: string | null; correctionsJson?: string | null }) => Promise<{ ok: boolean; error: string | null }>;
  callAudioAssignCase: (id: number, caseId: number | null) => Promise<{ ok: boolean; error: string | null }>;
  /**
   * 触发/重试一次转写。后端门禁不满足回 gating 原因，不发网络请求。
   * M2（2026-11-13）：`audio_source='miui-builtin'` 导入行**不再被拒**——MP3 按帧边界
   * 切片直送用户配置的 ASR（单声道，无分轨对话）；M1 时代的
   * `{ok:false, error:MIUI_IMPORTED_ASR_NOTE}` 拒绝信封已退役，成败由 asr_status/asr_error 如实记账。
   * P0-4（2026-11-26）：`forceResubmit` = 先清行上旧 task_id 再入队（仅 legacy 任务号/显式确认后
   * 使用；行在跑时后端拒绝）。缺省 false 保持「有 task_id 只 query」契约。
   */
  callAudioTranscribe: (id: number, opts?: { now?: boolean; forceResubmit?: boolean }) => Promise<{ ok: boolean; error?: string }>;
  callAudioDelete: (id: number) => Promise<{ ok: boolean; error?: string; rawPath?: string | null; masterPath?: string | null }>;
  /** R1：重跑话单匹配（先清关联再按时间最近，保留已手动补过的号码） */
  callAudioRelink: (id: number) => Promise<{ ok: boolean; error?: string; linked?: boolean; number?: string | null }>;
  /** R4：手动补号（写回 number 并按真号改名，顺手再跑一次匹配） */
  callAudioSetNumber: (id: number, number: string) => Promise<{ ok: boolean; error?: string; linked?: boolean; number?: string | null }>;
  callAudioStats: () => Promise<{ ok: boolean; error?: string; stats?: CallRecordingStats; storage?: CallStorageStats }>;
  callAudioGetSettings: () => Promise<{ ok: boolean; view: CallAudioSettingsView }>;
  /**
   * 两把独立 key（D-ASR 二选一契约）：asrApiKey=MiMo / asrApiKeyDoubao=豆包语音；空 key 保存会被后端守卫拒存。
   * P0-4（2026-11-26）：语种**实际变化**且写库成功时，同响应带 `clearedTaskIds`——
   * 被清除旧 task_id 的 queued 行 id（未变语种/失败路径不出现该字段）。设置页据此做
   * 0/1/N 三态提示（0 不弹），不新增 IPC 通道。
   */
  callAudioUpdateSettings: (patch: Partial<CallAudioSettingsView> & { asrApiKey?: string; asrApiKeyDoubao?: string }) => Promise<{ ok: boolean; error: string | null; view: CallAudioSettingsView; clearedTaskIds?: number[] }>;
  callAudioOpen: (id: number, mode: 'file' | 'folder') => Promise<{ ok: boolean; error: string | null }>;
  callAudioTestCapture: (args: { serial: string; seconds?: number; source?: string }) => Promise<{ ok: boolean; error?: string; result?: CallAudioTestResult }>;
  /** 投影模式：开（或换）镜像窗口。单实例——同设备幂等，异设备先收旧窗口 */
  callAudioMirrorStart: (serial: string) => Promise<{ ok: boolean; error?: string | null; state?: CallAudioMirrorState; alreadyRunning?: boolean; movedFrom?: string | null }>;
  /** 投影模式：收掉本工具自己开的镜像窗口 */
  callAudioMirrorStop: () => Promise<{ ok: boolean; error?: string | null; state?: CallAudioMirrorState }>;
  /**
   * 生成转写并确定性落盘（D7-4A 加 format）：
   * 'txt'（缺省，向后兼容=既有调用零行为变更）带行号+时间区间的行式件；
   * 'srt' 字幕件（主进程按白名单归一，非 'srt' 值一律落 'txt'）。
   */
  callAudioSaveTranscript: (id: number, format?: 'txt' | 'srt') => Promise<{ ok: boolean; error?: string | null; path?: string }>;
  /** 失败纪要手动重试 */
  callAudioRetrySummary: (id: number) => Promise<{ ok: boolean; error?: string | null }>;
  /**
   * D9-1：纪要手动编辑——不经 LLM，直接写用户文本，保存后立即生效（通道 `summary:update`）。
   * 落库前 trim；空内容 ⇒ `{ok:false, error:'纪要内容不能为空'}`，未知 id ⇒
   * `{ok:false, error:'录音不存在'}`；两者都不得当作「已保存」处理。无长度上限。
   * 服务实现唯一出处 src/db/callRecordingService.ts 的 updateSummaryText。
   */
  updateSummaryText: (id: number, text: string) => Promise<{ ok: boolean; error?: string }>;
  /**
   * D9-2：按指令二次调整纪要（通道 `summary:refine`）——把「原始转写 + 当前纪要 + 用户指令」
   * 交给 LLM 重出一版纪要（消耗一次 API 调用）。信封只报「这次请求本身」的成败：
   * 前置不满足（无转写文本/无现有纪要/录音不存在）⇒ `{ok:false, error}`；未配 AI key ⇒
   * `{ok:true, skipped:true, note}`（**不是** ok:false：一次请求都没发出去）。
   * **失败与 skipped 都零改动行状态**（F-1：保 done + 旧正文、不发 summary-event）——
   * 渲染层据信封给反馈，不看行状态；成功才落新正文（发 done 事件）。
   * **LLM 请求结束后才 resolve**（实现 await 完整请求）⇒ 调用方的「正在调整…」态覆盖整个窗口；
   * 结果正文不回信封，回显走行字段（store 写后回读）。
   */
  refineSummary: (id: number, instruction: string) => Promise<{ ok: boolean; error?: string; skipped?: boolean; note?: string }>;
  /**
   * M1（2026-11-12）：立即手动扫描并导入 MIUI 系统通话录音（通道 `callAudio:miuiScanNow`）。
   * 入参 `{ serial }`。信封口径（实现唯一出处 bootstrap.callAudioMiuiScanNow）：
   *  - `ok:true`＝本轮完整走完（**单文件级失败在 summary.errors 里如实带出，不当失败**）；
   *  - 开关关闭 / 设备不可达 / 无 MIUI 录音目录 ⇒ `ok:false` + 结构化 error（机型/配置现状，
   *    不是程序错误；summary 仍带回）；同 serial 并发调用在合流为同一趟扫描。
   */
  callAudioMiuiScanNow: (input: { serial: string }) => Promise<{ ok: boolean; summary?: _MiuiScanSummary; error?: string }>;
  /**
   * M1：某设备导入状态回显（通道 `callAudio:miuiImportState`）。
   * state＝纯内存读；enabled＝MIUI 导入总开关当前生效值（L-C 前置小补丁 2026-11-13：
   * 与写面 `callAudioMiuiSetEnabled` 同一读出处 readMiuiImportEnabled，供设置页开关初始回显）。
   * 信封唯一出处 bootstrap.callAudioMiuiImportState；开关读取异常 ⇒ {ok:false, error} 不抛。
   */
  callAudioMiuiImportState: (input: { serial: string }) => Promise<{ ok: boolean; enabled?: boolean; state?: _MiuiImportStateView; error?: string }>;
  /**
   * L-C（2026-11-13）：MIUI 导入总开关写入（通道 `callAudio:miuiSetEnabled`）。
   * 入参 `{ enabled }`（**只收 boolean**，非 boolean ⇒ ok:false 不猜）。
   * 成功回显 `enabled` = 写后回读的生效值（裸键 miuiImportEnabled，读面真相）；
   * 落库异常 ⇒ `{ ok:false, error }`，不抛（信封唯一出处 bootstrap.callAudioMiuiSetEnabled）。
   */
  callAudioMiuiSetEnabled: (input: { enabled: boolean }) => Promise<{ ok: boolean; enabled?: boolean; error?: string }>;
  /**
   * D15-2：存量/手动触发的批量关联（第一层号码匹配 + 第二层 LLM 判断）。
   * 幂等：已关联行（court_phone_id 非空且有 reason）默认跳过，`{force:true}` 才重算。
   * 未配 AI key ⇒ 只跑第一层并回 `llm_skipped_no_key: true`（不是失败：一条请求都没发）。
   * 域表未就位等前置失败 ⇒ `ok:false` + error，各计数为 0。
   * 计数口径：matched=写入 case_id 的条数；ambiguous=仍待人工确认；llm_queued=进第二层的条数。
   */
  callAudioMatchCourtPhones: (opts?: { force?: boolean }) => Promise<{ ok: boolean; error?: string; matched?: number; ambiguous?: number; llm_queued?: number; llm_succeeded?: number; llm_failed?: number; skipped_linked?: number; llm_skipped_no_key?: boolean }>;
  /**
   * D15-2：某录音的关联建议（三层中的「建议」面）。
   * 录音不存在/参数非法 ⇒ `suggestion: null`（不是错误）。
   * `resolved=false` 表示置信度未达阈值，UI 应给「确认/改选」入口；
   * `resolved=true` 表示已可视为终态（人工确认或达自动阈值）。
   */
  callAudioGetMatchSuggestion: (recordingId: number) => Promise<{ ok: boolean; suggestion: MatchSuggestion | null }>;
  /**
   * D15-2：人工确认关联（第三层兜底）。写 case_id + court_phone_id + confidence=1.0 +
   * reason='manual_confirm'（让「这通电话是谁找到的」可复盘）。
   * 与 callAudioAssignCase 的区别：assignCase 归案时同时置 keep_decision=1 并恢复
   * status 'discarded'→'finalized'（移出案件只清 case_id），本通道同时落匹配元数据、不写 keep。
   */
  callAudioConfirmMatch: (recordingId: number, caseId: number) => Promise<{ ok: boolean; error?: string }>;
  /**
   * ⑩-0A（R4）：单设备录音开/关。canonicalId 入参（与首页设备行同维），主进程边界解析为
   * active serial；无通道（未监测/离线）时只落 KV，接入时承接。persisted=false 表示
   * legacy 裸 serial 且 registry 查无 canonical、未持久化。回显走 callAudioGetState().deviceEnabled。
   * 校验失败（canonicalId/enabled 非法、设备不存在）=调用未达写层，不返回 persisted/polling
   * （收口 D2：声明与实返对齐，同邻 callAudioMirrorStart 的可缺字段先例）；消费方 falsy 兜底。
   */
  callAudioSetDeviceEnabled: (input: { canonicalId: string; enabled: boolean }) => Promise<{ ok: boolean; error: string | null; persisted?: boolean; polling?: boolean }>;
  /**
   * P1 设备自适应：读单设备录音档案（canonicalId 进，与首页设备行同维）。
   * 无键/脏形状 ⇒ `{ok:true, profile:null}` = 未校准（采集走全局兜底）；
   * canonicalId 非法（空/非串）⇒ `{ok:false, error}`。回显走 callAudioGetState().deviceProfiles。
   */
  callAudioGetDeviceProfile: (canonicalId: string) => Promise<{ ok: boolean; error: string | null; profile: DeviceRecordingProfile | null }>;
  /**
   * 写单档案（整对象单键写）。主进程先过 normalizeDeviceProfile 闸（与读侧同一函数）：
   * 形状不合法 ⇒ `{ok:false, error}` 且**零触库**；成功回显**归一后的落库形**（可能与入参
   * 不同形：未知字段/脏 probe 被剥掉，后续以此为准）。
   */
  callAudioSetDeviceProfile: (profile: DeviceRecordingProfile) => Promise<{ ok: boolean; error: string | null; profile: DeviceRecordingProfile | null }>;
  /** 列全部档案（UI 概览/审计面；脏行已在主进程读侧逐条丢弃） */
  callAudioListDeviceProfiles: () => Promise<{ ok: boolean; error: string | null; profiles: DeviceRecordingProfile[] }>;
  // P3 设备自适应：校准探针 + arm 暂停 + 收口落库（探针复用 callAudio:testCapture 的同一测量入口）
  callAudioPauseArm: (serial: string) => Promise<{ ok: boolean; error: string | null }>;
  callAudioResumeArm: (serial: string) => Promise<{ ok: boolean; error: string | null }>;
  callAudioRunStaticProbe: (input: { canonicalId: string; serial: string }) => Promise<{ ok: boolean; error: string | null; result: _StaticProbeResult | null }>;
  callAudioRunDryRunProbe: (input: { canonicalId: string; serial: string; source: CallAudioDeviceSource }) => Promise<{ ok: boolean; error: string | null; result: _DryRunProbeResult | null }>;
  callAudioRunCallProbe: (input: { canonicalId: string; serial: string; source: CallAudioDeviceSource }) => Promise<{ ok: boolean; error: string | null; result: _CallProbeResult | null }>;
  callAudioFinishCalibration: (input: { canonicalId: string; chosen?: { audioSource: CallAudioDeviceSource; micFallback: boolean } }) => Promise<{ ok: boolean; error: string | null; profile: DeviceRecordingProfile | null }>;
  callAudioCancelCalibration: (canonicalId: string) => Promise<{ ok: boolean; error: string | null }>;
  onCallRecordingEvent: (callback: (ev: CallRecordingEvent) => void) => () => void;

  // ===== T4 设备身份归一（物理设备折叠视图；⑤ parity 后旧 getDevices 已删，本块为设备读唯一出口）=====
  /** 物理设备 + pending transport 合成视图；读库失败回 ok:false，不抛 */
  deviceList: () => Promise<{
    ok: boolean;
    error?: string;
    devices: DiPhysicalDeviceView[];
    pending: DiPendingTransportView[];
  }>;
  deviceRefresh: () => Promise<{ ok: boolean; error?: string; tick: DiTickResult | null }>;
  deviceSetRoutePreference: (
    canonicalId: string,
    preference: DiRoutePreference,
  ) => Promise<{ ok: boolean; error?: string }>;
  /** T11-B1 别名唯一真源 devices.display_name；displayName=null 清空恢复型号兜底 */
  deviceSetDisplayName: (
    canonicalId: string,
    displayName: string | null,
  ) => Promise<{ ok: boolean; error?: string }>;
  /**
   * 2026-12-01 法院签收回执 v2 / A1：设备双卡本机号码编辑/清空
   * （唯一落点 devices.own_number / own_number2）。
   * deviceId 可为 canonical id 或 transport serial；primary/secondary：
   * 字符串（归一后落库）、null/''（清空）、undefined（本次不改该号）。
   * 返回写后回读的两号（主/副均可能为 null）。
   */
  deviceOwnNumbersSet: (input: {
    deviceId: string;
    primary?: string | null;
    secondary?: string | null;
  }) => Promise<
    | { ok: true; canonicalId: string; primary: string | null; secondary: string | null }
    | { ok: false; error: string }
  >;
  /**
   * 2026-12-01 法院签收回执 v2 / A1：自动读取设备当前 SIM 号码（只读）。
   * 数据源 dumpsys isub + `service call iphonesubinfo 16`（失败降级 code 1 /
   * settings line1_number）；全失败 numbers=[]，绝不回退 serial。
   * deviceId = canonical id 或 transport serial（ec20: 设备走状态机，返回 []）。
   */
  deviceAutoPhoneNumbers: (input: { deviceId: string }) => Promise<
    | { ok: true; numbers: Array<{ subId: number; slotIndex: number; number: string }> }
    | { ok: false; error: string }
  >;
  /** registry 全事件（载荷自带 type 自分发）；返回反订阅函数 */
  onDeviceEvent: (callback: (event: DiRegistryEvent) => void) => () => void;
  /** T2-adb-rescan：ADB 服务诊断快照（diagnostic=null 表示一切正常） */
  deviceAdbStatus: () => Promise<{ ok: boolean; diagnostic: DiAdbDiagnostic | null }>;
  /** T2-adb-rescan：手动「重启 ADB 服务」（kill-server → start-server → 立即 tick） */
  deviceAdbRescan: () => Promise<DiAdbRescanOutcome>;

  // ===== ⑤a 设备/设置组后端契约（任务书 §4.1；O/P/J/K/F 裁决）=====
  // 入参一律对象形态；envelope 统一 {ok}/{error}。成功判定/白名单校验全在主进程。

  // —— 设备域（O 裁决：无线连接/配对成功判定移主进程，渲染层零字符串嗅探）——
  /** 无线连接 adb connect（address='ip:port'）；ok=false 时 error=adb 输出 */
  deviceConnect: (input: { address: string }) => Promise<{ ok: boolean; error?: string }>;
  /** 无线配对 adb pair（port=配对端口！「配对并连接」= 本通道成功后再 deviceConnect(连接端口)） */
  devicePair: (input: { ip: string; port: string | number; code: string }) => Promise<{ ok: boolean; error?: string }>;
  deviceDisconnect: (input: { target: string }) => Promise<{ ok: boolean; error?: string }>;
  /** adb 取本机号码；取不到时主进程回退返回 serial 本身（现状语义） */
  devicePhoneNumber: (input: { serial: string }) => Promise<{ phone?: string; ok?: false; error?: string }>;
  /** target = canonicalId（对齐 devices store 现有入参） */
  deviceMonitorStart: (input: { target: string }) => Promise<{ ok: boolean; error?: string }>;
  deviceMonitorStop: (input: { target: string }) => Promise<{ ok: boolean; error?: string }>;
  /** 监控中的 serial 列表（legacy serial + canonical 实例当前 active serial；保活态不入列） */
  deviceMonitored: () => Promise<{ rows: string[] }>;
  /** 物理设备监控态 [{canonicalId, available}]；available=false=无通道保活中 */
  deviceMonitoredPhysical: () => Promise<{ rows: Array<{ canonicalId: string; available: boolean }> }>;
  /**
   * 启动（并等待）一轮历史同步。target = canonicalId（物理设备）| legacy 裸 serial；
   * 主进程 resolveSyncMonitor 双支持。promise 在同步**完成后**才 resolve；实时进度/终态
   * 仍走 onSyncProgress / onSyncCompleted / onSyncError 事件（sync 三事件频道名与 payload
   * 不变=不变量 7），且这些事件在 promise resolve **之前**就已发出。消费端
   *（stores/devices.ts syncHistory）因此不得用 promise 结果覆写 syncProgress 里事件已写入的
   * completed/error 终态，只能对无记录/进行中的 target 条件初始化；事件缺失时（多窗口迟
   * 注册）用 summary 直接落终态（T1，交接文档:184 边角）。目标无监控实例但设备在线 ⇒
   * 自动代开监控并等通道（~10s 预算，代开的监控保持运行）；完全离线维持拒绝语义。
   * ⑤ parity：本注释 = 上述口径唯一出处（原旧 startSync 成员 JSDoc 随通道删除迁入，语义不变）。
   */
  deviceSyncStart: (input: { target: string }) => Promise<{
    ok: boolean;
    error?: string;
    message?: string;
    summary?: {
      calls?: { inserted?: number; skipped?: number; queryFailed?: boolean; queryError?: string };
      sms?: { inserted?: number; skipped?: number; pdfCount?: number; queryFailed?: boolean; queryError?: string };
      mms?: { inserted?: number; skipped?: number; queryFailed?: boolean; queryError?: string };
      cancelled?: boolean;
      error?: string;
    };
  }>;
  deviceSyncCancel: (input: { target: string }) => Promise<{ ok: boolean; error?: string }>;

  /**
   * L-A（老机型兼容，2026-11-12）：读一台设备的能力快照（短信/话单/彩信历史、
   * 音频直采、MIUI 导入五项）。input.target = canonicalId | 裸 serial；
   * refresh=true 丢弃缓存重探。形状唯一事实源＝src/deviceCompat.ts（type-only 转发）。
   * 离线/探测失败 ⇒ {ok:false,error}，永不 reject。渲染层消费者在 L-C 卡接入（本卡零前端）。
   * B2（2026-11-13）：capabilities 追加 **helper** 字段（辅助 APK 通道条目：
   * state/installed/providerOk/counts/maxIds/reason，type-only 自动随 DeviceCapabilities
   * 流到这里，渲染层按需消费归 Mary 另卡）；smsHistory/callLogHistory 经 helper 授权时
   * 会带 `via:'helper'` 标记（判据唯一出处 deviceCompat.historyReadViaHelper）。
   */
  deviceCapabilities: (input: { target: string; refresh?: boolean }) => Promise<
    { ok: true; capabilities: _DeviceCapabilities } | { ok: false; error: string }
  >;

  // —— B5 辅助 APK 初始化域（2026-11-13）：检测 / 安装 / 打开授权页 ——
  /** 随包 APK 元数据（path/size/sha256，sha=hex 小写，与 helper-apk 构建期打印可交叉核对）；
   *  随包文件缺失/不可读 ⇒ {ok:false,error}，永不 reject */
  helperApkInfo: () => Promise<_HelperApkInfo>;
  /** 安装随包辅助 APK（adb install -r）。input.target = canonicalId | 裸 serial；
   *  **契约无路径参数**——可安装源唯一 = 主进程内候选枚举（渲染层传什么都无处安放）。
   *  ⚠ 未来若扩入参（如 --no-incremental 类开关），照 D7-4A format 白名单先例在
   *  main.js 注册点归一（本域唯一运行时字面量出处），不得把裸值透进 helperInstaller。
   *  成功判据 = adb 输出含 Success；失败 error 带 adb 原文摘要（首行 ≤200 字符） */
  helperInstall: (input: { target: string }) => Promise<_HelperInstallResult>;
  /** 打开手机端辅助 APK 的「应用信息」页（MIUI 一次性授权入口）。只开页面，
   *  授权仍由用户亲手点（不做 appops/写设置代开＝不越权） */
  helperOpenSettings: (input: { target: string }) => Promise<_HelperOpenSettingsResult>;

  // —— 设置域（P 裁决：键白名单 14 键 + 值必须 string，整批拒绝不部分写）——
  /** 返回键 = 实际写入键序；非白名单键/非 string 值 ⇒ {ok:false,error}（零写入） */
  settingsSave: (input: { kv: Record<string, string> }) => Promise<
    { ok: true; saved: string[] } | { ok: false; error: string }
  >;

  // —— 转发规则域（F/Q 裁决：wecom_users 数组⇄JSON 唯一出处 ruleService；schema 零变更）——
  /** rows.wecom_users 已解析 string[]|null（损坏→null）；device_serial null=全部设备（显示逻辑在渲染层） */
  ruleList: () => Promise<{ rows: ForwardRuleView[]; total: number }>;
  ruleAdd: (rule: ForwardRuleInput) => Promise<{ ok: true; id: number } | { ok: false; error: string }>;
  ruleUpdate: (input: ForwardRuleInput & { id: number }) => Promise<
    { ok: true; changed: boolean } | { ok: false; changed?: false; error: string }
  >;
  ruleDelete: (input: { id: number }) => Promise<
    { ok: true; changed: boolean } | { ok: false; changed?: false; error: string }
  >;

  // —— 开庭提醒 / 立即推送（J/K 裁决）——
  /** 「立即同步全部开庭到企微」：pushed=成功条数；未配置智能表格 webhook 时 ok=false */
  hearingPushNow: () => Promise<{ ok: boolean; pushed: number; error?: string; total?: number; failed?: number }>;
}


// ===== 通话录音（2026-09-11）=====






type CallRecordingRow = DbCallRecordingRow;
/** 列表行（任务 D 投影）：去掉三列大文本，加 asr_brief 摘要。唯一出处＝db/callRecordingService */
type CallRecordingListRow = DbCallRecordingListRow;
type CallRecordingAsrTextRow = DbCallRecordingAsrTextRow;
type CallRecordingStats = DbCallRecordingStats;
type CallStorageStats = DbStorageStats;
type CallAudioListOpts = DbCallRecordingListOptions;
type CallAudioSettingsView = DbCallAudioSettingsView;

interface CallAudioActiveInfo {
  serial: string;
  recordingId: number;
  startedAt: number;
  preArmed: boolean;
  source: string;
  outPath: string;
  /** 检测到其它 scrcpy 会话，并发捕获可能致静音 */
  conflictSuspect: boolean;
  /** D7-6：已定格的采集段数（0＝从未断连的正常单路） */
  sealedSegments: number;
  /** D7-6：本通话已发起的自动重启次数（上限是后端常量，**不在渲染层复写数字**） */
  restartAttempts: number;
  /** D7-6：当前是否处于变盲区（设备失联/采集器死，等重连决定重启） */
  blind: boolean;
  /** D7-6（F-5）：本通重启额度已尽且不会再重试（＝盲区中且重启次数已达上限） */
  giveUp: boolean;
}

/**
 * P1 设备自适应：采集源白名单镜像（权威出处 = src/callAudio/deviceProfile.ts 的 AUDIO_SOURCES，
 * 漂移由 test/callAudio/deviceProfile.test.ts 的接线守卫钉死——两处必须逐字同集）。
 */
type CallAudioDeviceSource =
  | 'voice-call'
  | 'voice-call-uplink'
  | 'voice-call-downlink'
  | 'voice-performance'
  | 'output'
  | 'playback'
  | 'mic';

/**
 * P1 设备自适应：每设备录音档案（settings KV `callAudio.profile.<canonicalId>` 的归一后形状；
 * 与 src/callAudio/deviceProfile.ts 的 DeviceRecordingProfile 对齐）。
 * 语义分层（设计文档 §6.1）：档案只决定「下一次采集用哪个源/MIC 伴生开不开」，
 * 每条录音的 coverage/verdict 永远按当次文件实测，档案绝不参与口径判定。
 */
interface DeviceRecordingProfile {
  /** JSON 版本；主进程读侧对未知版本一律按「无档案」回落全局 */
  version: 1;
  canonicalId: string;
  deviceModel?: string;
  audioSource: CallAudioDeviceSource;
  /** MIC 伴生（= 现行全局 uplinkMode 的每设备版；audioSource='mic' 时主进程决策侧强制 false） */
  micFallback: boolean;
  /** 校准落库时间（ISO；P2 校准向导写入） */
  calibratedAt?: string;
  /** builtin=仅内置先验（不影响采集）/ calibrated=校准产物 / observed=被动观察（三期）/ manual=用户手动指定 */
  confidence: 'builtin' | 'calibrated' | 'observed' | 'manual';
  /** 校准探针证据摘要（数字与字符串摘要，**不含音频、不含号码**；P2/P3 写入）。
   *  recommended/score **可选**=对齐 deviceProfile.ts P1 决策 2（dispatch 形状有、
   *  设计文档 §4.1 富形状无——存在即校验、缺席不强迫）；P2 起 store 按模块类型直接
   *  传参编译，镜像必填/可选不一致会即红（漂移钉见 deviceProfileDisplay.test.ts）。 */
  probe?: {
    perSource: Array<{ source: CallAudioDeviceSource; verdict: string; coverage: string; voicedSec: number }>;
    recommended?: CallAudioDeviceSource;
    score?: number;
  };
}

interface CallAudioState {
  enabled: boolean;
  unavailable: string | null;
  devices: string[];
  active: CallAudioActiveInfo[];
  asrProcessingId: number | null;
  gating: { allowed: boolean; reason: string };
  settings: CallAudioSettingsView;
  root: string;
  /** 投影模式（单实例镜像）状态；随 getState 一起返回，前端不另开轮询 */
  mirror: CallAudioMirrorState;
  /**
   * ⑩-0A：每设备录音开关回显，键 = canonicalId（与首页设备行同维，devices store 消费）。
   * 值 = R1 生效读法（每设备键 `callAudio.enabled.<canonicalId>` ?? 旧全局键 ?? false）。
   */
  deviceEnabled: Record<string, boolean>;
  /**
   * P1 设备自适应：每设备录音档案回显，**键 = canonicalId**（与 deviceEnabled 同维）。
   * 与 deviceEnabled 的有意差异：不铺全设备表——只含**已落库**的档案；
   * 无键 = 未校准 = 采集走全局兜底（渲染层徽标据此区分，判定纯函数 deviceProfile.ts 两端共用）。
   */
  deviceProfiles: Record<string, DeviceRecordingProfile>;
}

/** 与 src/callAudio/mirrorService.ts 的 MirrorState 对齐 */
interface CallAudioMirrorState {
  status: 'off' | 'starting' | 'running' | 'error';
  serial: string | null;
  deviceName: string | null;
  pid: number | null;
  startedAt: number | null;
  error: string | null;
  instances: number;
  watchdogSec: number;
  /** status=off 但不是用户主动收起时的原因（看门狗到点 / 窗口被关） */
  endedReason?: string | null;
}

interface CallAudioTestResult {
  ok: boolean;
  bytes: number;
  durationSec: number;
  /** 最响一声道峰值（主进程实测） */
  peak: number;
  /** 最响一声道 RMS */
  rms: number;
  /** 有声时长（秒） */
  voicedSec: number;
  silent: boolean;
  error: string | null;
  source: string;
  conflictSuspect?: boolean;
  channels: number;
  /** 管线口径（与记录列表同一套词：peer-only / self-only / stereo-self-peer / both-mixed / silent） */
  coverage: string;
  /** 声道形态实测判定 */
  verdict: string;
  /** 串音实测旗标；undefined = 没结论（无麦克风/样本不足），不等于 false */
  selfBleedSuspected?: boolean;
  clustersHz: number[];
  separation: number;
  /** P3 声道归属：analyzeChannels 逐声道基频中位数（null=该声道无浊音帧） */
  f0MediansHz: (number | null)[];
}

type CallRecordingEvent =
  | { type: 'boot'; enabled: boolean; unavailable: string | null; requeuedAsr: number; repairedOnBoot: number; purgedRawFiles: number }
  | { type: 'error'; error: string }
  | { type: 'capturing'; id: number; serial: string; startedAt: number; source: string; conflictSuspect: boolean }
  | { type: 'finalized'; id: number; serial: string; masterPath: string | null; capturedSec: number; truncated: boolean;
      /** D7-6：拼接徽标数据（仅 ≥2 段的拼接件携带；单段录音三键缺省＝既有形状） */
      splice?: boolean; segmentCount?: number; gapSec?: number }
  | { type: 'capture-failed'; id: number | null; serial: string; error: string }
  | { type: 'unavailable'; serial: string; error: string }
  /** D7-6：采集变盲（设备失联/采集器已死）首观测；随后以 capture-restart 报告重启结局 */
  | { type: 'capture-blind'; id: number; serial: string; reason: 'device-lost' | 'collector-dead' }
  /** D7-6：一次自动重启的结局（segment=新一段段号；attemptsLeft=本通话剩余额度） */
  | { type: 'capture-restart'; id: number; serial: string; segment: number; ok: boolean; attemptsLeft: number }
  /**
   * L-A（老机型兼容）：能力判定「本机不支持通话音频直采」⇒ 本通开采前就地放弃
   * （不插行/不起 scrcpy/不烧 9s 等待）。每 serial 每服务生命周期一次；
   * reason 在 MIUI 导入可用时必为「工具直采不可用，已切换 MIUI 系统录音导入（M1）」。
   */
  | { type: 'unsupported'; serial: string; reason: string }
  /** 投影模式状态变更（开/收/失败）：前端只要重新拉一次 getState 就能拿到完整状态 */
  | { type: 'mirror'; status: 'off' | 'starting' | 'running' | 'error'; serial: string | null; error: string | null }
  // summary phase 全集与主侧 summaryQueue.SummaryEvent.phase 对齐（D-SUM 裁决 4：
  // 'skipped'＝未配 AI key 静默跳过，转写文本未上传；渲染层据此显示说明而非报错）
  | { type: 'summary-event'; id: number; phase: 'running' | 'done' | 'failed' | 'skipped' }
  | {
      type: 'asr-progress';
      id: number;
      phase: 'start' | 'gating-skipped' | 'chunk-start' | 'chunk-done' | 'done' | 'failed' | 'retry-scheduled';
      chunkIndex?: number;
      chunkCount?: number;
      error?: string;
    };

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }

  // ---- M2 渲染层全局形状别名（唯一出处 caseDomain/caseNumber，纯转发不复制字段）----
  type CaseListV2Result = _CaseListV2Result;
  type CaseListRowV2 = _CaseListRowV2;
  type CaseNumberBrief = _CaseNumberBrief;
  type PartyMembershipRow = _PartyMembershipRow;
  type CaseWorkspaceDetail = _CaseWorkspaceDetail;
  type CaseCommsResult = _CaseCommsResult;
  type TimelineEventV2 = _TimelineEventV2;
  type CourtRow = _CourtRow;
  type PartyLibraryRow = _PartyLibraryRow;
  type CaseNumberParts = DbCaseNumberParts;
  // ---- M4 渲染层全局形状别名（唯一出处 caseDomain，纯转发）----
  type TodoRow = _TodoRow;
  type SuggestionRow = _SuggestionRow;
  type WorkbenchTodoListResult = _WorkbenchTodoListResult;
  // ---- T17③a 文书库渲染层全局形状别名（唯一出处 documentService，纯转发）----
  type DecoratedDocRow = _DecoratedDocRow;
  type DocumentCountOptions = _DocumentCountOptions;
  type DocumentQueryOptions = _DocumentQueryOptions;
  type DocumentQueryResult = _DocumentQueryResult;
  type DocumentGroupRow = _DocumentGroupRow;
  type DocumentOcrTextRow = _DocumentOcrTextRow;
  // ---- ④a 通信组渲染层全局形状别名（唯一出处 src/db/types.ts，纯转发）----
  type CommCallRow = _CommCallRow;
  type CommSmsRow = _CommSmsRow;
  type CommMmsRow = _CommMmsRow;
  type MmsAttachmentRow = _MmsAttachmentRow;
  type CommQueryInput = _CommQueryInput;
  type CommQueryResult<T> = _CommQueryResult<T>;
  // ④a 终裁 D-3：store 按 row.rawNumbers 建 原始串→行 map，禁 import ../db/* 归一
  //（归一唯一出处 src/db/partyContact.ts，渲染层零归一逻辑）。
  type NumberIdentityRow = _NumberIdentityRow;
  type NumberIdentityBinding = _NumberIdentityBinding;
  // ⑩c-1：身份卡法院绑定投影 + comms 法院窗行标记 + 写通道信封（唯一出处 db/types / caseDomain）
  type NumberIdentityCourtBinding = _NumberIdentityCourtBinding;
  type CaseCommCourtMark = _CaseCommCourtMark;
  type CourtNumberWriteResult = _CourtNumberWriteResult;
  type CourtNumberWriteFailure = _CourtNumberWriteFailure;
  // D14-1：court_numbers 行（含部门电话扩展字段）；唯一出处 src/db/types.ts，纯转发
  type CourtNumberRow = _CourtNumberRow;
  // D14-4B：法院电话增改删信封；唯一出处 src/db/courtPhoneService，纯转发
  type CourtPhoneWriteResult = _CourtPhoneWriteResult;
  // D15-2：关联建议形状 + 理由枚举；唯一出处 src/callAudio/courtPhoneMatcher，纯转发
  type MatchSuggestion = _MatchSuggestion;
  type CourtMatchReason = _CourtMatchReason;
  // ---- ⑤a 转发规则渲染层全局形状别名（唯一出处 src/ruleService.ts，纯转发）----
  type ForwardRuleView = _ForwardRuleView;
  type ForwardRuleInput = _ForwardRuleInput;
  // ---- EC20 P1-S1 状态面（唯一出处 src/ec20/status.ts，纯转发；
  // 后续 U1 组件直接用这个别名，不手抄字段）----
  type Ec20Status = _Ec20Status;
  type Ec20DeviceView = _Ec20DeviceView;
  // ---- EC20 设备连接开关 / 独立窗口（唯一出处 src/ec20/enableControl.ts，纯转发）----
  type Ec20SetEnabledInput = _Ec20SetEnabledInput;
  type Ec20SetEnabledResult = _Ec20SetEnabledResult;
  type Ec20WindowResult = _Ec20WindowResult;
  // ---- EC20 每设备录音开关（唯一出处 src/ec20/recordingControl.ts，纯转发）----
  type Ec20SetRecordingEnabledInput = _Ec20SetRecordingEnabledInput;
  type Ec20SetRecordingEnabledResult = _Ec20SetRecordingEnabledResult;
  // ---- EC20 P1-U2 宿主音频端点 / 通知点击兜底（唯一出处 src/ec20/audioDevices.ts
  // 与 src/ec20/notificationClick.ts，纯转发）----
  type Ec20AudioDeviceView = _Ec20AudioDeviceView;
  type Ec20AudioDevicesEnvelope = _Ec20AudioDevicesEnvelope;
  type Ec20AudioRecommendation = _Ec20AudioRecommendation;
  // ---- EC20 A1 音频设置/测试（唯一出处 src/ec20/audioTest.ts，纯转发）----
  type Ec20AudioTestLevelEvent = _Ec20AudioTestLevelEvent;
  type Ec20AudioTestMicStartInput = _Ec20AudioTestMicStartInput;
  type Ec20AudioTestMicStartResult = _Ec20AudioTestMicStartResult;
  type Ec20AudioTestMicStopResult = _Ec20AudioTestMicStopResult;
  type Ec20AudioTestSpeakerInput = _Ec20AudioTestSpeakerInput;
  type Ec20AudioTestSpeakerResult = _Ec20AudioTestSpeakerResult;
  type Ec20NotificationClickPayload = _Ec20NotificationClickPayload;
  // ---- EC20 P1-S2b 出站短信形状（唯一出处 src/ec20/smsOutbound.ts，纯转发）----
  type Ec20SmsSendInput = _Ec20SmsSendInput;
  type Ec20SmsSendResult = _Ec20SmsSendResult;
  // ---- EC20 P1-S3a 通话形状（唯一出处 src/ec20/callTypes.ts，纯转发）----
  type Ec20CallStateView = _Ec20CallStateView;
  type Ec20CallStateEnvelope = _Ec20CallStateEnvelope;
  type Ec20CallActionResult = _Ec20CallActionResult;
  type Ec20CallDialInput = _Ec20CallDialInput;
  // ---- EC20 P1-S2c 全局新短信事件载荷（唯一出处 src/ec20/smsInbound.ts，纯转发）----
  type Ec20SmsArrivedPayload = _Ec20SmsArrivedPayload;
}

export {};

