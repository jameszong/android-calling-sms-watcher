/**
 * src/deviceMonitor.js 已核对的导出子集类型声明（T5b2）。
 *
 * deviceMonitor.js 是历史 .js 模块（不在 tsconfig.include 内，不被 tsc 直接检查）。
 * 本文件只声明 T5b2 单测与主进程接线实际用到的导出形状：
 *  - DeviceMonitor：legacy `new DeviceMonitor(serial)` 与 canonical options 两种构造
 *    （T5c-1 起 options 多 syncStateStore，summary 每阶段多 queryFailed）；
 *  - DeviceMonitorManager：legacy serial 实例 + canonical 物理设备实例分账。
 *
 * 其余成员维持无类型的 JS 使用面；等该模块整体收编为 TS 时删除本文件。
 */

// T5b2 r1：显式 import 后本文件成为标准模块，避免不同 TS 版本把文件内对
// EventEmitter 的全局（UMD 模块）引用报成隐式 any / 模块外引用错误。
import { EventEmitter } from 'node:events';

/**
 * syncManager.syncAll() 的 summary 形状（T5c-1：每阶段新增 queryFailed 布尔）。
 * 只含**实际跑过**的阶段（SyncManager 按 types 裁剪时未跑的阶段无键）。
 */
export interface SyncPhaseSummary {
  inserted?: number;
  skipped?: number;
  pdfCount?: number;
  /**
   * 本阶段查询/通道失败（无可用通道、adb 失败、空响应、解析异常）。
   * 「查到 0 行」是 false（设备确实没有该类历史）。
   * true ⇒ 该 data_type 不写 device_sync_state 水位，下次恢复/重启只补该类。
   */
  queryFailed?: boolean;
  /**
   * L-A（老机型兼容）：查询报错（权限拒绝 / provider 报错特征命中）时的首行摘录。
   * 只在 queryFailed=true 且命中归类时出现；成功对象零新键（既有 toEqual 兼容前提）。
   */
  queryError?: string;
  /**
   * T7a-sync-cursor：本阶段设备原始 date（epoch ms）最大值；失败/0 行/全部缺 date
   * ⇒ null。写位与合并口径见 deviceIdentity/syncWatermark.ts（recordSyncCompletion）。
   */
  maxDate?: number | null;
}

export interface SyncSummary {
  calls?: SyncPhaseSummary;
  sms?: SyncPhaseSummary;
  mms?: SyncPhaseSummary;
  /** 用户取消：syncAll 中途早退时置位 */
  cancelled?: boolean;
  /** SyncManager 内部捕获的异常消息（仍 return summary，不 rethrow） */
  error?: string;
}

/** transport-* 事件 / getMonitoredPhysicalDevices 的载荷 */
export interface TransportEventMeta {
  /** 物理设备 canonical id；legacy 实例为 null */
  canonicalId: string | null;
  /**
   * 事件发生时的 active transport serial；拿不到时回退构造期 serial（legacy 与 canonical
   * 实例一视同仁：`serial ?? this.serial ?? null`），两者皆无才为 null。
   */
  serial: string | null;
}

/** canonical 形态构造参数 */
export interface DeviceMonitorOptions {
  /** 物理设备 canonical id（形如 'android:<serialno>'）；非法值退回 legacy 写入 */
  canonicalId: string;
  /** 构造瞬间的初始 transport serial（仅用于日志标签/旧列兜底） */
  initialTransportSerial?: string | null;
  /** 每条 adb 命令执行瞬间解析当前 active transport；返回 null = 物理机全离线 */
  getActiveTransportSerial?: () => string | null;
  /** 写入瞬间取 identity_epoch（devices.identity_epoch 快照）；缺失/异常按 0 */
  getEpoch?: () => number;
  /**
   * T5c-1：device_sync_state 读端口（自动同步水位的唯一来源）。缺省走 deviceRepository
   * （真库），单测注入假端口；类型与判定规则见 deviceIdentity/syncWatermark.ts。
   */
  syncStateStore?: import('./deviceIdentity/syncWatermark').SyncStateStore;
  /**
   * L-A（老机型兼容）：设备能力探测端口（生产接线＝deviceCompatProbe.
   * probeDeviceCapabilities 的偏函数包装，main.js 注入）。不传 ⇒ 本实例
   * 能力逻辑全旁路，行为与接入前逐字节一致。
   */
  capabilityProbe?: (serial: string) => Promise<import('./deviceCompat').DeviceCapabilities | null | undefined>;
  /** 能力缓存实例注入点（单测隔离用）；缺省共享进程级单例（同机合流一次探测） */
  compatCache?: import('./deviceCompatCache').DeviceCompatCache;
  /**
   * B2（辅助 APK，2026-11-13）：读取端口（main.js 用 helperClient + runAdb 适配器组装）。
   * 不传 ⇒ 本实例 helper 逻辑全旁路（红线：A13 零回归）；消费判定唯一出处
   * = deviceCompat.historyReadViaHelper（能力快照来自 capabilityProbe/共享缓存）。
   */
  helperQueries?: HelperQueries;
}

/**
 * B2：辅助 APK 查询端口形状（生产实现 = src/helper/helperClient.ts 的导出，
 * main.js 薄包装绑定 runAdb；单测注入假件，零真实设备）。
 */
export interface HelperQueries {
  querySms?: (
    serial: string,
    sinceId: number | null,
    opts?: import('./helper/helperClient').HelperQueryOpts,
  ) => Promise<import('./helper/helperClient').HelperQueryResult<import('./helper/helperClient').HelperSmsLogData>>;
  queryCalls?: (
    serial: string,
    sinceId: number | null,
    opts?: import('./helper/helperClient').HelperQueryOpts,
  ) => Promise<import('./helper/helperClient').HelperQueryResult<import('./helper/helperClient').HelperCallLogData>>;
  /** DESC 单查询取 max(_id)（status 全 -1 时的游标播种兜底） */
  querySmsMax?: (serial: string) => Promise<number | null>;
  queryCallsMax?: (serial: string) => Promise<number | null>;
}

export type TransportState = 'available' | 'unavailable';

/**
 * L-B（实时通话兜底）：在途通话台账形状（DeviceMonitor.liveCall）。
 * 墙钟毫秒记账；offhookAtMs 首次观测到 offhook（mCallState=2）时定格，null = 尚未接通。
 * 方向口径（L-B 评审轮 P1-2 严格化 + 2026-11-13 未接口径 + 任务书 §4 任务 2 呼出修复）：
 *  sawRinging = mCallState 1(RINGING)/5(INCOMING)；sawDialing = mCallState 3(DIALING)
 *  或 mForegroundCallState=3；4/6/7/8（ALERTING/WAITING/DISCONNECTED/DISCONNECTING）
 *  只建账不置证据旗标；
 *  sawRinging 且 offhookAtMs===null ⇒ 未接（时长记 0:00:00，振铃不是通话）；
 *  否则 sawRinging ⇒ 呼入；否则 sawDialing ⇒ 呼出；其余 ⇒ 未知（仍写行，不丢账；
 *  A1 2026-11-13：收尾用 dumpsys telecom 只读补全一次方向，号码仍未知不伪造）。
 */
export interface LiveCallPending {
  startMs: number;
  incomingNumber: string | null;
  sawRinging: boolean;
  sawDialing: boolean;
  offhookAtMs: number | null;
}

/**
 * syncAllHistory 期间挂在本实例上的 SyncManager（src/syncManager.js）。
 * 主进程只读 `running`（“已在进行”守卫）并调 cancel/on/syncAll；
 * 除 running 外均可选，便于单测伪造最小实例（见 test/deviceIdentity/deviceMonitor.test.ts）。
 */
export interface SyncManagerHandle {
  running: boolean;
  cancelled?: boolean;
  serial?: string | null;
  canonicalId?: string | null;
  types?: string[] | null;
  cancel?(): void;
  on?(event: string, listener: (...args: any[]) => unknown): unknown;
  syncAll?(): Promise<SyncSummary>;
}

/** 单台设备监控实例（legacy 或 canonical 物理设备） */
export class DeviceMonitor extends EventEmitter {
  constructor(serialOrOptions?: string | DeviceMonitorOptions);

  // ---- 构造解析后的公开状态 ----
  /** 构造时的初始/legacy transport serial */
  serial: string | null;
  /** 物理设备 id；null = legacy 裸 serial 实例 */
  canonicalId: string | null;
  getActiveTransportSerial: (() => string | null) | null;
  getEpoch: (() => number) | null;
  running: boolean;
  transportState: TransportState;
  /**
   * 下一次 poll 的间隔（ms）。**排期实际消费的就是这个值**（start() 的 scheduleNext），
   * 每轮 poll 结束时由 _applyPollPace 按「上一轮是否检测到活动」在
   * pollActiveInterval / pollIdleInterval 之间切换。
   * 构造值 3000（首跳，初始 poll 出结果前的旧节奏）。
   */
  pollInterval: number;
  /** 活跃档间隔（ms）：上一轮检测到活动时采用，默认 2000 */
  pollActiveInterval: number;
  /** 空闲档间隔（ms）：上一轮无活动时采用，默认 5000 */
  pollIdleInterval: number;
  /** 上一轮 poll 是否检测到活动（新短信/新彩信/通话状态翻转或通话在途） */
  lastPollHadActivity: boolean;
  /**
   * 连续探活失败判死阈值（方案 D，2026-10-19 无线稳定性评审）：构造默认 3（USB 档，
   * 向后兼容），start() 时按 currentSerial 形态重设——无线（IP:port/mDNS）⇒ 5，
   * USB/保活态（null）⇒ 3。形态判定与探活超时预算同源（adb.isWirelessSerial）；
   * 配合 poll 串行化调度（setTimeout 链），WiFi 判死窗口 ≈ 5×(3s+探活耗时)。
   */
  maxFailures: number;
  /**
   * canonical 保活态启动后“上膛”的首次同步：start() 时无通道置 true，
   * null→首次恢复（ping 成功）触发一次后置 false；再 null→恢复不重复。
   * T5c-1：无效完成（早退 / 部分类 queryFailed）时在 _autoSyncAttempts < 3 的前提下
   * **重新上膛**（P2-1r），等下一次 transport-restored 或进程重启。
   */
  _autoSyncArmed: boolean;
  /** T5c-1（P2-1r）：本进程内已发起的自动全量次数（重新上膛上限 3 次） */
  _autoSyncAttempts: number;
  /** device_sync_state 水位端口（缺省 deviceRepository，单测可注入） */
  syncStateStore: import('./deviceIdentity/syncWatermark').SyncStateStore;
  /** L-A：能力探测端口（null = 未接线，能力逻辑全旁路） */
  capabilityProbe: ((serial: string) => Promise<import('./deviceCompat').DeviceCapabilities | null | undefined>) | null;
  /** L-A：能力缓存注入点（null = 用共享单例） */
  compatCache: import('./deviceCompatCache').DeviceCompatCache | null;
  /** L-A：本进程是否已拿到过一次非 null 能力快照（探测闩） */
  _capabilityResolved: boolean;
  /** L-A 评审轮 P2：热路径保鲜续探的上次发起时刻（Date.now ms；0=未发起过） */
  _lastCapabilityKickAtMs: number;
  /** B2：辅助 APK 查询端口（null = 未接线，helper 逻辑全旁路，行为与接入前逐字节一致） */
  helperQueries: HelperQueries | null;
  /**
   * B2：helper 话单增量游标（设备侧 call_log max(_id)，数字；null = 未播种）。
   * 与 lastSmsId 同一 _id 空间（helper 代理读的就是系统 provider）；
   * provider 路径不消费本值。播种规则见 _seedHelperCursor 实现侧 JSDoc。
   */
  lastCallLogId: number | null;
  /**
   * B2：本轮 helper 话单查询失败证据（fetchAndSaveCallLogViaHelper 记账，
   * _finalizeLiveCall 收尾消费）。兜底链**第三**触发证据（calls 能力已被 overlay
   * 标 supported，前两证不命中时 helper 失败必须仍能回退 live:/telecom）；
   * 建账与收尾双重复位，绝不跨通话残留。
   */
  _lastCallHelperFailed: boolean;
  /** 首次同步进行中的 SyncManager；未开始/已结束为 null（守卫只读 running） */
  syncManager: SyncManagerHandle | null;
  /**
   * provider 路径 = 系统 content query 的 max _id（字符串）；
   * B2 helper 路径 = 数字游标（同一 _id 空间，播种自 /status max 或 DESC query max−1）。
   * 两路混用时 Number() 归一比较（脏值复位重播种）。
   */
  lastSmsId: string | number | null;
  lastMmsId: string | null;
  lastCallState: number;
  /**
   * L-B（实时短信兜底）：上一轮通知栏解析指纹（notificationFingerprint）。
   * null = 首轮观察只播种不落库；'' = 无短信通知（也是合法指纹）。
   * L-B 评审轮 P2-4：**整批 addSms 落库完成后才推进**；批内有抛错则不推进，
   * 下一轮重试整批（addSms 按 android_id 幂等，已入库行不重复推送）。
   */
  lastNotifFingerprint: string | null;
  /**
   * L-B（实时通话兜底）：在途通话台账（null = 无在途）。checkCallState 每轮经
   * _trackLiveCall 更新，IDLE 收尾经 _finalizeLiveCall 消费并清空。
   */
  liveCall: LiveCallPending | null;
  /**
   * L-B 呼出修复（任务书 §4 任务 2）：本通电话收尾轮的 call_log content query
   * 是否被系统显式权限拒绝（classifyContentQueryFailure === 'permission-denied'，
   * fetchAndSaveCallLog 记账）。兜底话单第二触发证据：能力=unsupported **或** 本旗标
   * ⇒ 兜底；建账（_trackLiveCall）与收尾消费（_finalizeLiveCall）双重复位。
   */
  _lastCallLogPermissionDenied: boolean;

  // ---- 执行瞬间解析 ----
  /** 执行瞬间 active transport serial；canonical 全离线时为 null，legacy 回退 this.serial */
  readonly currentSerial: string | null;
  readonly label: string;
  /** 「无可用通道」唯一判定口径：null / undefined / '' 均算无通道 */
  _hasSerial(serial: string | null | undefined): boolean;
  /** canonical 写入两列；legacy 返回 null */
  canonicalWriteColumns(): { physical_device_id: string; identity_epoch: number } | null;
  eventMeta(serial?: string | null): TransportEventMeta;

  /** 生命周期 / 轮询。poll 返回本轮是否检测到活动（同时更新 pollInterval 档位） */
  start(): void;
  stop(): void;
  poll(): Promise<boolean>;
  healthCheck(serial?: string | null): Promise<boolean>;
  runShellCommand(cmd: string): Promise<{ success: boolean; output: string }>;
  buildContentQueryCommand(
    uri: string,
    projection?: string,
    extra?: string,
    serial?: string | null,
  ): string;
  /** serial 缺省才读 currentSerial；poll 会透传本轮已解析的 serial（读侧同源）。
   *  返回本轮是否检测到活动（驱动自适应节奏）。 */
  checkCallState(serial?: string | null): Promise<boolean>;
  checkSmsState(serial?: string | null): Promise<boolean>;
  /**
   * L-B：通知栏短信兜底（unsupported 短路或 content query 失败归类命中时到达）。
   * 指纹播种（首轮）→ 变化时逐条 addSms（android_id `notif:` 前缀）→ 有新行才经
   * _afterNewSms 单源做 push/forward/courtLinks 并 emit 'smsArrived' 一次。
   * 指纹在整批落库完成后才推进（addSms 抛错 ⇒ 不推进，下轮重试，P2-4）。
   * 无通道直接 false 且不播种。
   */
  checkSmsViaNotification(serial?: string | null): Promise<boolean>;
  /**
   * L-B 评审轮 P1-3：新短信三连副作用（push / 转发规则 / 法院文书链）唯一出处。
   * provider 链（fetchAndSaveSmsLog）与通知链（checkSmsViaNotification）共用；
   * 调用方保证 isNew 且每行恰好一次。「未知」号码不进 forward 匹配键（不伪装号码）。
   */
  _afterNewSms(
    serial: string,
    row: {
      id: number;
      number: string;
      content: string;
      displayTime?: string;
      direction?: string;
      /** B2：转发规则射程（缺省 true=与接入前逐字一致；helper 发送短信传 false） */
      forward?: boolean;
      /** B2：法院文书链射程（同上） */
      court?: boolean;
    },
  ): void;
  /** B2：通话记录推送载荷唯一出处（provider/live:/helper: 三链共用，fire-and-forget） */
  _pushCallNotice(
    serial: string | null,
    row: { direction?: string; number?: string; duration?: string; displayTime?: string },
  ): void;
  /**
   * B2：该类历史此刻是否经辅助 APK 读取（热路径同步窥视共享缓存；
   * 谓词唯一出处 deviceCompat.historyReadViaHelper；无接线/无新鲜缓存 ⇒ false fail-open）。
   */
  _helperReads(type: 'sms' | 'calls' | 'mms'): boolean;
  /**
   * B2：短信实时增量经辅助 APK（首轮只播种不落行；查询失败游标不推且不转通知栏；
   * 整批 addSms 成功才推游标；发送行仅推送不跑转发/文书链；有新行 emit smsArrived 一次）。
   */
  checkSmsViaHelper(serial?: string | null): Promise<boolean>;
  /**
   * B2：helper 游标播种（status max 优先零 adb；该侧缺 ⇒ 一次 DESC query 取 max 并
   * 减一防吞「刚发生的那条」）。写入 lastSmsId/lastCallLogId；失败 ⇒ null 下轮重试。
   */
  _seedHelperCursor(serial: string | null, kind: 'sms' | 'calls'): Promise<number | null>;
  /**
   * B2：话单收尾增量经 helper（成功 0 行 ⇒ true 防 live:/helper: 双账，游标不动下轮补；
   * 查询失败 ⇒ false 并置 _lastCallHelperFailed ⇒ 兜底链照常）。逐行 addCall 保 isNew
   * 推送语义；android_id = 'helper:'+_id。
   */
  fetchAndSaveCallLogViaHelper(serial: string | null): Promise<boolean>;
  /**
   * B2：为 SyncManager 组装 helper 通道（按类启用，谓词唯一出处 historyReadViaHelper；
   * 一键都不满足 ⇒ null ⇒ SyncManager 全走 provider 现行路径）。
   */
  _helperSyncOptions(
    caps: import('./deviceCompat').DeviceCapabilities | null,
  ): {
    querySms?: HelperQueries['querySms'];
    queryCalls?: HelperQueries['queryCalls'];
  } | null;
  /**
   * B3（辅助 APK 兜底重复行清理，2026-11-13）：本进程内本设备各**触发面**是否已跑过清理。
   * 闩挂在实例上 = 每进程每设备一次；两面对各记一闩（attach 面早于同进程的全量完成，
   * 共用一闩会把「导入后清理」提前吃掉），口径与门禁见 src/deviceMonitor.js 实现侧 JSDoc。
   */
  _helperFallbackDedupeDone: { sync: boolean; attach: boolean };
  /**
   * B3：L-B 兜底链留下的 notif:/live: 重复行 + MIUI 假短信的一次性幂等清理接线口
   *（本体 src/db/helperDedup.ts）。四道门：helperQueries 已接线、
   * deviceCompat.historyReadViaHelper 命中（蕴含 providerOk；未授权/未装/A13 恒不触发）、
   * 该触发面未跑过、serial 可用。失败只 log，绝不影响同步与水位。
   * @returns 各 transport 累计计数；未触发 ⇒ null
   */
  _maybeDedupeHelperFallbacks(
    trigger: 'sync' | 'attach',
    caps: import('./deviceCompat').DeviceCapabilities | null,
    serial?: string | null,
  ): {
    smsDeleted: number;
    callsDeleted: number;
    fakeDeleted: number;
    referencesRepointed: number;
    fakeSkipped: number;
  } | null;
  /** L-B：content query 失败输出是否值得转通知栏回退（谓词收编 deviceCompat 归类） */
  _notificationFallbackTriggered(output: string): boolean;
  /** L-B：按 parseLiveCallMeta 结果更新在途通话台账 liveCall（纯旁账，不发事件不写库） */
  _trackLiveCall(meta: import('./liveCallMeta').LiveCallMeta): void;
  /**
   * L-B：IDLE 收尾消费台账。任何路径都清空 liveCall 并复位 _lastCallLogPermissionDenied
   * （清账/复位为同步段）；仅当 fetched=false **且**（能力显式 unsupported('calls') **或**
   * 本轮查询被权限拒绝）**且** serial 可用时写 `live:<startMs>` 兜底话单行。
   * 方向/时长口径（含 2026-11-13「未接＝响过铃且从未 offhook，时长 0:00:00」与
   * 任务书 §4 任务 2「方向未知仍写行」）见 LiveCallPending 注释与实现侧 JSDoc。
   * A1（2026-11-13）：方向仍「未知」时收尾**一次** _telecomDirectionFor 只读补全
   * （OUTGOING⇒呼出／INCOMING⇒呼入／INCOMING+MISSED⇒未接；不补号码、不改时长），
   * 故返回 Promise；读取失败/无匹配保持「未知」，兜底行照常写。
   */
  _finalizeLiveCall(serial: string | null, fetched: boolean): Promise<void>;
  /**
   * A1：dumpsys telecom 只读方向补全（仅本地证据「未知」时被 _finalizeLiveCall 调用，
   * 零轮询增频；supported 机不达）。失败/超时/无匹配 ⇒ null，永不 throw。
   */
  _telecomDirectionFor(
    serial: string | null,
    startMs: number,
    endMs: number,
  ): Promise<import('./liveCallTelecom').TelecomDirectionZh | null>;
  checkMmsState(serial?: string | null): Promise<boolean>;
  /**
   * T5c-0b 复审第 8 条：serial 由 checkCallState 透传（缺省才读 currentSerial）。
   * 返回布尔（与 sms/mms 统一）：**false = 本轮根本没采到**（无通道 / 查询失败 /
   * 解析失败），true = 采过（已写库或已存在）。话单无游标，目前仅测试断言用。
   */
  fetchAndSaveCallLog(serial?: string | null): Promise<boolean>;
  /**
   * serial 由 checkSmsState 透传（缺省才读 currentSerial）。false ⇒ 不推 lastSmsId，
   * 下轮重试（含查询/解析/写库异常）。与 fetchAndSaveMmsLog 的布尔契约差异**有意保留**：
   * 短信重采同一条只多一次查询，彩信重采同一条会死循环。
   */
  fetchAndSaveSmsLog(serial?: string | null): Promise<boolean>;
  /**
   * 入口解析一次 serial：无通道直接 return false，命令与写入 device_id 同源（P2-3）。
   * 返回布尔口径（P2-4）：false **只**表示「本轮无可用通道⇒压根没采」，调用方
   * （checkMmsState）据此不推 lastMmsId；查询/解析失败、写库异常、已存行一律 true
   * （否则同一条会被反复重采而死循环）。
   */
  fetchAndSaveMmsLog(mmsId: string, serial?: string | null): Promise<boolean>;
  queryMmsHeader(mmsId: string, serial?: string | null): Promise<{ success: boolean; output: string }>;
  queryMmsAddr(mmsId: string, serial?: string | null): Promise<{ success: boolean; output: string }>;
  queryMmsParts(mmsId: string, serial?: string | null): Promise<{ success: boolean; output: string }>;
  /**
   * serial 由调用方传入（poll 恢复分支传本轮已解析的 serial），缺省才读 currentSerial；
   * 无通道直接 return 且**不退膛**。确认将实际发起后才退膛（P2-1）。
   */
  _maybeAutoSync(serial?: string | null): Promise<void>;
  /** legacy（无 canonicalId）实例的 KV 'sync_completed_<serial>' 旧行为（逐字保留） */
  _maybeAutoSyncLegacy(serial: string): Promise<void>;
  /** device_sync_state 端口访问入口（默认 deviceRepository，单测可注入假端口） */
  _syncStore(): import('./deviceIdentity/syncWatermark').SyncStateStore;
  /** L-A：能力缓存实例（注入优先，缺省共享单例） */
  _compat(): import('./deviceCompatCache').DeviceCompatCache;
  /**
   * L-A：确保能力快照（无探测端口 ⇒ null＝行为零变化；缓存命中零 adb；
   * waitMs 有界等待超时 ⇒ null 按 unknown fail-open，探测照常回填）。
   */
  _ensureCapabilities(opts?: {
    refresh?: boolean;
    waitMs?: number;
    serial?: string | null;
  }): Promise<import('./deviceCompat').DeviceCapabilities | null>;
  /** L-A：对外能力读取口（IPC device:capabilities 复用实例缓存时用） */
  getCapabilities(opts?: { refresh?: boolean }): Promise<import('./deviceCompat').DeviceCapabilities | null>;
  /** L-A：首个可用通道上触发一次探测（fire-and-forget，探测失败不置闩） */
  _kickCapabilityProbe(serial?: string | null): void;
  /**
   * L-A 评审轮 P2：轮询热路径缓存保鲜续探（peek 落空时调用）。fire-and-forget +
   * 60s 冷却 + 在途合流 + 无真实 serial 不发 adb；3s 轮询返回绝不等 adb。
   * 效果：TTL 过期后抑制/直采闸不静默失效（拿到新快照即恢复判定）。
   */
  _maintainCapabilityProbe(): void;
  /** L-A：能力 unsupported 的 data_type 名单（映射唯一出处 deviceCompat） */
  _unsupportedHistoryTypes(caps: import('./deviceCompat').DeviceCapabilities): string[];
  /** L-A：水位去毒接线（清除被污染成「已同步」的 unsupported 类水位） */
  _repairUnsupportedWatermarks(caps: import('./deviceCompat').DeviceCapabilities | null): void;
  /** L-A：轮询热路径同步窥视（只读缓存，永不 await 探测；无证据 ⇒ false=fail-open） */
  _capabilityUnsupported(type: 'sms' | 'calls' | 'mms'): boolean;
  /**
   * 本轮 summary → 逐 data_type 写 canonical 水位（自动/手动共用唯一出口）；
   * queryFailed=true 的类不写。legacy 实例（无 canonicalId）不写位，返回空数组。
   * @returns 实际写入 completed_at 的类型
   */
  recordSyncWatermark(summary: unknown, types?: readonly string[]): string[];
  /**
   * 历史同步“有效完成”判定（转发到 deviceIdentity/syncWatermark.ts）：Σ 只累加
   * 实际跑过的 phase 对象、跳过 queryFailed 的类，且无 error / 未 cancelled 时 > 0。
   */
  _syncSummaryCompleted(summary: unknown): boolean;
  /**
   * serial 缺省时执行瞬间解析 currentSerial；无通道拒绝同步（不 new SyncManager(null)）。
   * T5c-1：canonical 实例给 SyncManager 传 provider 对象（每阶段开始时现取 active
   * serial + canonical 两列 + types 裁剪）；legacy 仍传冻结裸 serial。
   * 返回 summary（含 error/cancelled 形状）或 null（早退/异常）——P2-2。
   */
  syncAllHistory(
    serial?: string | null,
    options?: { types?: string[] },
  ): Promise<SyncSummary | null>;
  cancelSync(): void;

  // ---- 事件重载：实例事件签名（manager 转发时插 serial，见 DeviceMonitorManager）----
  on(event: 'transport-unavailable' | 'transport-restored', listener: (meta: TransportEventMeta) => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'callStateChanged', listener: (state: number, callData?: unknown) => void): this;
  on(event: 'smsArrived' | 'mmsArrived', listener: (data: unknown) => void): this;
  on(event: string | symbol, listener: (...args: any[]) => void): this;

  emit(event: 'transport-unavailable' | 'transport-restored', meta: TransportEventMeta): boolean;
  emit(event: 'error', error: Error): boolean;
  emit(event: 'callStateChanged', state: number, callData?: unknown): boolean;
  emit(event: 'smsArrived' | 'mmsArrived', data?: unknown): boolean;
  emit(event: string | symbol, ...args: unknown[]): boolean;
}

/** startPhysicalDevice 入参 */
export interface StartPhysicalDeviceOptions {
  canonicalId: string;
  activeTransportSerial?: string | null;
  getActiveTransportSerial?: () => string | null;
  getEpoch?: () => number;
  /** L-A：能力探测端口（重复 start 也会刷新；缺省保持既有） */
  capabilityProbe?: (serial: string) => Promise<import('./deviceCompat').DeviceCapabilities | null | undefined>;
  /** B2：辅助 APK 查询端口（重复 start 也会刷新；缺省保持既有） */
  helperQueries?: HelperQueries;
}

export interface MonitoredPhysicalDevice {
  canonicalId: string;
  /** 执行瞬间能否解析出 active transport serial（保活态为 false） */
  available: boolean;
}

/**
 * 多设备监控管理器：legacy serial 实例（monitors）与 canonical 物理设备
 * 实例（physicalMonitors）分账；同 canonicalId 永远只有一个实例。
 */
export class DeviceMonitorManager extends EventEmitter {
  constructor();

  startPhysicalDevice(options: StartPhysicalDeviceOptions): DeviceMonitor;
  stopPhysicalDevice(canonicalId: string): void;
  getPhysicalMonitor(canonicalId: string): DeviceMonitor | null;
  getMonitoredPhysicalDevices(): MonitoredPhysicalDevice[];

  startDevice(serial: string): void;
  stopDevice(serial: string): void;
  getMonitor(serial: string): DeviceMonitor | null;
  getMonitoredDevices(): string[];
  getLegacyMonitoredSerials(): string[];
  isMonitoring(serialOrCanonicalId: string): boolean;
  stopAll(): void;

  on(event: 'transportUnavailable' | 'transportRestored', listener: (meta: TransportEventMeta) => void): this;
  on(event: string | symbol, listener: (...args: any[]) => void): this;
}
