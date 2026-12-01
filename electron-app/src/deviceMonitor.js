import { exec } from 'child_process';
import { promisify } from 'util';
import path from 'node:path';
import fs from 'node:fs';
import { app } from 'electron';
import { runAdbCommand, runAdbExecOut, pingAdbDevice, isWirelessSerial } from './adb.js';
import { adbCommandHead } from './adbPath';
import { EventEmitter } from 'events';
import { addCall, addSms, addMms, addMmsAttachment, updateMmsAttachmentFilepath, addCourtDocument, getSetting, setSetting } from './database.js';
import { pushNotification, forwardSmsViaRules, sendTelegramDocument, sendWecomWebhook } from './pusher.js';
import { checkAndProcessCourtLinks, extractCaseNumber } from './courtPdfDownloader.js';
import { SyncManager } from './syncManager.js';
import { isCanonicalId } from './deviceIdentity/identity';
import { resolveDeviceLabel } from './deviceIdentity/deviceLabels';
import * as deviceRepository from './deviceIdentity/deviceRepository';
import {
  missingSyncTypes,
  recordSyncCompletion,
  syncSummaryCompleted,
  legacySyncKey,
  invalidateUnsupportedCompletion,
  SYNC_DATA_TYPES,
} from './deviceIdentity/syncWatermark';
// T5-sync-relax：彩信转发文案唯一出处（实时与历史同步增量共用，防两处各写一遍分叉）
import { buildMmsForwardMessage } from './syncIncrement';
// L-A（老机型兼容）：能力判定映射唯一出处 + 进程级共享缓存 + 有界等待缺省值
// L-B：content query 失败归类也收编到 deviceCompat 唯一出处（classifyContentQueryFailure），
// 不在 deviceMonitor 里另抄一份错误特征正则（「一件事只允许一个出处」）。
// B2（辅助 APK，2026-11-13）：historyReadViaHelper 是「该类此刻是否走 helper 通道」的
// 唯一谓词（判据在 deviceCompat.applyHelperOverlay，本文件绝不重抄 providerOk/state 组合）。
import { CAPABILITY_KEY_FOR_SYNC_TYPE, classifyContentQueryFailure, historyReadViaHelper } from './deviceCompat';
import { getSharedCompatCache } from './deviceCompatCache';
// L-B（实时兜底）：通知栏短信解析 / 实况通话元数据（零 IO 纯函数，落库与接线在本文件）
import {
  parseSmsNotifications,
  notificationFingerprint,
  pickLatest,
  smsNumberFromNotification,
  smsBodyFromNotification,
  notifAndroidId,
} from './liveSmsNotification';
import { parseLiveCallMeta, formatLiveCallDurationHms } from './liveCallMeta';
// A1（2026-11-13 任务）：telecom 方向补全（零 IO 纯函数；只读 dumpsys 接线在本文件）
import {
  parseTelecomCalls,
  pickTelecomCallForWindow,
  telecomDirectionOf,
} from './liveCallTelecom';
// B3（辅助 APK 兜底重复行清理，2026-11-13）：清理本体（纯 SQL、幂等、零 adb）在
// src/db/helperDedup.ts；本文件只做**接线与门禁**（判定仍走 deviceCompat 唯一谓词）。
import { dedupeHelperFallbacks } from './db/helperDedup';
// EC20 P1-D2：新短信三连（push/forward/court）抽为共享管线，ADB 链与 EC20 链同一出处。
import { afterNewSms } from './smsPipeline';
// 2026-11-27 长短信修复/复审收口：content query 解析与投影串唯一出处
// （body 含真实换行时不再按 \n 截断；投影 body 必须末列）。
import { parseSmsContentQuery, SMS_CONTENT_QUERY_PROJECTION } from './smsContentQuery';

/**
 * 生产环境的 device_sync_state 端口（短连接，与 deviceRepository 其余函数一致）。
 * 单测可经构造参数 syncStateStore 注入假端口（不碰真库）。
 */
const DEFAULT_SYNC_STATE_STORE = {
  getSyncState: (canonicalId, dataType) => deviceRepository.getSyncState(canonicalId, dataType),
  upsertSyncState: (canonicalId, dataType, input) => deviceRepository.upsertSyncState(canonicalId, dataType, input),
  listTransports: (canonicalId) => deviceRepository.listTransports(canonicalId),
  resetSyncState: (canonicalId, dataType) => deviceRepository.resetSyncState(canonicalId, dataType),
};

const execAsync = promisify(exec);

/**
 * L-A：自动/手动同步起跑前对能力快照的**有界等待**上限（ms）。
 * 探不到就按 unknown 走现行路径（fail-open），绝不因为探测把首次同步拖慢；
 * 探测本身继续完成并回填共享缓存（水位去毒挂在全量 Promise 上，不随等待超时丢失）。
 *
 * E4A（2026-11-16）：2000 → 15000。Jerry 真机实测（任务书 §8.1）：A9 能力探测
 * 单轮 5608–6368ms（冷启动逐条合计 9438ms、单条 adb 最慢 1574ms），而启动时
 * `_kickCapabilityProbe()` 与 `_maybeAutoSync()` 紧邻、合流同一在途探测 ⇒ 旧 2s
 * 上限**必**超时拿 null：mms 不被裁剪、`_helperSyncOptions(null)` 也不接辅助 APK，
 * 三个 provider 裸查询全被 SecurityException 拒 ⇒ 同步对话框红色彩信行且 mms 无
 * 水位每次启动重试。15s = 冷启动实测上限 9.4s + 慢机余量；仍是有界等待（探测吊死
 * 不会把同步永久挂住），超时后 fail-open 旧行为原样保留，兜底转换见
 * _postSyncConvertUnsupportedMms。
 */
const CAPABILITY_SYNC_WAIT_MS = 15000;

/**
 * L-A 评审轮 P2：轮询热路径窥视缓存落空（TTL 10 分钟过期且无在途）时的**低频续探**
 * 冷却（ms）。此前探测只在首个可用通道触发一次（_capabilityResolved 闩），静置超过
 * TTL 后 peek 恒 null ⇒ A9 必败 content query 回归、arm 直采闸静默失效。修复=poll 侧
 * 落空即踢后台重探（fire-and-forget），冷却防「探测持续失败时每 3s 一轮 adb 风暴」。
 */
const CAPABILITY_REKICK_COOLDOWN_MS = 60_000;

/**
 * Device Monitor - Monitors a single Android device for calls and SMS
 *
 * T5b2：构造支持两种形态（向后兼容）：
 *   new DeviceMonitor(serial)                                      —— legacy：
 *     吃死一个裸 transport serial，写入走旧路径（不带 physical_device_id）；
 *   new DeviceMonitor({ canonicalId, initialTransportSerial,
 *                       getActiveTransportSerial, getEpoch, syncStateStore })  —— canonical：
 *     监控绑定物理设备（canonicalId），每条 adb 命令在**执行瞬间**通过
 *     getActiveTransportSerial() 取当前 active transport；该物理机全部
 * *     transport 离线时返回 null，监控进入“暂停轮询保活”而非刷红字。
 *     syncStateStore 缺省走 deviceRepository（device_sync_state 水位），单测可注入。
 */
class DeviceMonitor extends EventEmitter {
  constructor(serialOrOptions) {
    super();
    const options = serialOrOptions && typeof serialOrOptions === 'object'
      ? serialOrOptions
      : null;
    // legacy 形态：new DeviceMonitor(serial) / new DeviceMonitor()
    this.serial = options ? (options.initialTransportSerial ?? null) : serialOrOptions;
    /** 物理设备 id；null = legacy 裸 serial 实例（写入走旧路径） */
    this.canonicalId = null;
    /** 执行瞬间返回当前 active transport serial（null = 该物理机无可用通道） */
    this.getActiveTransportSerial = null;
    /**
     * 2026-12-01 法院签收回执卡（v2/A2 改复数）：本机号码候选解析注入位
     * （主进程 = main.js resolveDeviceOwnNumbers，双卡 ≤2；单测可注入假件/不注入）。
     * 仅实时法院链传 receipt:true；取不到号仍继续签收（与证件号兜底解耦），
     * 绝不阻断下载。
     * @type {((serial: string) => string[]|Promise<string[]>) | null}
     */
    const resolveReceiptPhones = options ? options.resolveReceiptPhones : null;
    this.resolveReceiptPhones = typeof resolveReceiptPhones === 'function'
      ? resolveReceiptPhones
      : null;
    /** 执行瞬间返回当前 identity_epoch（devices.identity_epoch 快照） */
    this.getEpoch = null;
    if (options) {
      const id = options.canonicalId == null ? null : String(options.canonicalId);
      // 只认真合法形态的 canonicalId；非法值不静默裸写（writeCanonical fail-closed
      // 同一口径），退回 legacy 写入并计数日志，由调用方/真机验收发现。
      if (id && isCanonicalId(id)) {
        this.canonicalId = id;
      } else if (id) {
        console.error(`[Monitor] 非法 canonicalId（${id}），退回 legacy 写入路径`);
      }
      if (typeof options.getActiveTransportSerial === 'function') {
        this.getActiveTransportSerial = options.getActiveTransportSerial;
      }
      if (typeof options.getEpoch === 'function') {
        this.getEpoch = options.getEpoch;
      }
    }
    this.running = false;
    this.lastCallState = -1;
    this.lastSmsId = null;
    this.lastMmsId = null;
    /**
     * L-B（实时短信兜底）：上一轮通知栏解析结果的变更指纹（notificationFingerprint）。
     * null = 首轮观察（只播种不落库——启动瞬间 dump 里的存量历史通知不许被写成
     * time=now 的新短信，沿用 Android 7 旧通知栏回退的首观测播种语义）；去重双闸的
     * 第一闸，第二闸是 addSms 的 android_id（`notif:` 前缀）去重。
     * **整批落库完成后才推进**（L-B 评审轮 P2-4：addSms 抛错时不推进，下轮重试）。
     */
    this.lastNotifFingerprint = null;
    /**
     * L-B（实时通话兜底）：本实例在途通话台账（null = 无在途）。
     * 由 checkCallState 每轮按 parseLiveCallMeta 更新，IDLE 收尾（fetchAndSaveCallLog
     * 失败且（能力 callLogHistory=unsupported **或** 本轮查询被权限拒绝））时消费
     * 生成兜底话单行并清空。
     * 字段：startMs（首次观测到 state>0 的墙钟）、incomingNumber（非空才覆盖）、
     * sawRinging/sawDialing（方向证据累积）、offhookAtMs（首次 state===2 的墙钟）。
     */
    this.liveCall = null;
    /**
     * L-B 呼出修复（任务书 §4 任务 2，2026-11-13）：本通电话收尾轮的
     * call_log content query 是否被系统**显式权限拒绝**（classifyContentQueryFailure
     * === 'permission-denied'）。这是兜底话单的第二触发证据：能力快照可能还是
     * unknown/过期，但本轮查询亲口被拒 ⇒ 真话单这轮必没落库，补兜底行不会重复。
     * 纪律：每通电话**建账时**（_trackLiveCall）与**收尾消费时**（_finalizeLiveCall）
     * 双重复位，绝不跨通话残留。
     */
    this._lastCallLogPermissionDenied = false;
    this.lastSmsData = null;
    this.lastCallData = null;
    /**
     * 下一次 poll 的间隔（ms）。**这是排期真正消费的那个值**（见 start() 的
     * scheduleNext），由 _applyPollPace 按上一轮是否检测到活动在
     * pollActiveInterval / pollIdleInterval 之间切换。
     * 构造值 3000 = 首跳（第一次排期发生在初始 poll 出结果之前，保持旧节奏 3s）。
     * 注意：stop→start 不清档，重启后的首跳沿用上一轮算出的档位（那是最近的实测
     * 活动状态，比盲目回到 3s 更准）；同一实例的 _lastPaceActive 也不复位，
     * 因此只有**档位真的变化**时才会再打日志。
     */
    this.pollInterval = 3000;
    /**
     * 自适应节奏（性能优化 任务 E）：有活动（新短信/新彩信/通话状态翻转或通话在途）
     * ⇒ 2s（尽快看到后续事件；通话结束要尽早拿到话单）；无活动 ⇒ 5s（空闲退避，
     * 把固定 3s 的 adb 调用量降到约 60%）。
     *
     * 实测依据（R5CN90784DH，2026-10-24）：单条 adb 调用固定开销 ≈1.0s（echo ping）
     * ~2.2s（content query），与返回行数几乎无关；因此**调用次数**才是 adb 压力的
     * 主因，空闲时拉长间隔与把三条探测并发（见 poll）是本章的两个杠杆。
     */
    this.pollActiveInterval = 2000;
    this.pollIdleInterval = 5000;
    /** 上一轮 poll 是否检测到活动（可观测字段，供日志/测试读取） */
    this.lastPollHadActivity = false;
    /** 上一次**已落定**的节奏档（null = 尚未落定，首轮必打一行翻转日志） */
    this._lastPaceActive = null;
    this.intervalId = null;
    this.consecutiveFailures = 0;
    // 方案 D（2026-10-19 无线稳定性评审）：连续探活失败判死阈值按传输形态差异化。
    // 构造默认 3（USB 档，向后兼容）；start() 按启动瞬间形态设一次，poll() **每轮**再按
    // 当前 serial 形态现取重设（P1-2：canonical 实例随通道切换不重建，只在 start 快照
    // 会把 USB→WiFi 的阈值冻死在 3；无线 IP:port/mDNS ⇒ 5，谓词单一出处 = adb.isWirelessSerial）。
    this.maxFailures = 3;
    /**
     * 方案 D P1-1（2026-10-19 Tom 评审必修）：poll 链世代令牌。
     * start() 每调用一次递增一次；链上 finally 续排前比对「创建本 scheduleNext 闭包
     * 时的世代」=== 当前世代，不等即不续排。堵死竞态：stop→start 落在 poll 在途窗口时，
     * 在途旧 poll 完成时 running 已复真 ⇒ 旧闭包的 !running 守卫放行、合法续排 ⇒ 新旧两条
     * 链并行（僵尸链常驻）。世代令牌让「旧闭包」在新 start 递增后自认过期、主动断链。
     */
    this._chainGen = 0;
    this.syncManager = null; // For historical sync
    /**
     * E4C（2026-11-16，修正 E4A 闩语义）：手动同步意图旗标。进入 syncAllHistory 的
     * canonical 准备区时置位（try/finally 覆盖全部出口——异常、空集早退与「自动
     * 让路后本次已退」也必清，绝不留成下一次进入的脏旗标）。用途单一：**让**
     * **已等过能力快照、还没构造 SyncManager 的自动同步**看见用户点了「同步历史」
     * ⇒ 自动静默让路（见下方调用来源约定）。
     *
     * 为什么不是 E4A 那种「准备中闩」：启动自动同步会在能力等待窗口里停 6–9s，
     * 占着闩的这段时间用户点「同步历史」会被「同步已在进行中」误挡——E4A 的
     * _syncPreparing 已废除。新语义换成「手动进入即声明意图」：真正已在
     * running 的第二路由 syncManager.running 检查兜住（双路收敛见 syncAllHistory），
     * 自动让路窗口只剩「快照已到手还没 new」这一小段同步代码。
     */
    this._manualSyncRequested = false;
    /**
     * E4C：与 _manualSyncRequested 同纪律的**构造段微闩**。只在 await 快照之后的
     * 同步构造段内置位（不跨 await），用途是防「同一同步段内第二路并发构造」——
     * 理论上单线程 JS 里这一段不会有第二个调用插进来，但保留它作为构造段边界
     * 的显式标注与最后一道闸（finally 必清）。绝不跨 await：跨 await 就退化成
     * E4A 那种把手动挡在门外的长闩。
     */
    this._syncConstructing = false;
    /**
     * T5c-1：device_sync_state 读端口（canonical 实例的水位唯一来源）。
     * 默认走 deviceRepository（真库），单测注入假端口。
     * @type {import('./deviceIdentity/syncWatermark').SyncStateStore}
     */
    this.syncStateStore = (options && options.syncStateStore) || DEFAULT_SYNC_STATE_STORE;
    /**
     * 保活状态机（仅 canonical 实例）：
     *   'available'   —— 有可用通道（active 非 null），正常轮询；
     *   'unavailable' —— getActiveTransportSerial() 返回 null（物理机全离线），
     *                    实例保留、游标保留，poll 直接 return，不按 maxFailures
     *                    反复刷 error；只在 available→unavailable 跳变时 emit 一次
     *                    'transport-unavailable'，首次恢复时 emit 一次
     *                    'transport-restored' 并补触发一次首次历史同步。
     * legacy 实例恒为 'available'（无 provider，currentSerial 回退 this.serial）。
     */
    this.transportState = 'available';
    /**
     * T5b2 r1 P2-1 最小守卫（水位统一留给 T5c）：canonical 实例以
     * initialTransportSerial=null 启动（保活态）时，start() 不得同步——此时
     * new SyncManager(null) 会退化成裸 `adb shell`，若另一台设备正连着会把别人
     * 的历史灌进本库（device_id NULL legacy 行）还被标记已同步。改为“上膛”：
     * null→首次恢复（ping 成功）时在 poll 的恢复分支补触发一次；**退膛由
     * _maybeAutoSync 在“确认本轮有通道可用”之后自行完成**（T5c-0 P2-1：早先在
     * poll 里先退膛再调用，若调用方与 _maybeAutoSync 之间 provider 翻 null，
     * 本次补同步被跳过而膛已退 ⇒ 本进程内首次全量永不再补），再 null→再恢复
     * 不重复跑。幂等的第二道闸自 T5c-1 起是 **canonical 逐类水位**（device_sync_state
     * + 旧 KV 桥接证据，见 _maybeAutoSync）：三类都有位 ⇒ 退膛；无效完成时
     * _maybeAutoSync 会重新上膛（≤ 3 次，P2-1r）。保活态绝不误同步的守卫不变。
     */
    this._autoSyncArmed = false;
    /**
     * T5c-1（P2-1r）：本进程内已发起过几次自动全量。无效完成（summary 早退 /
     * 部分类查询失败）时只在 **< 3 次** 的前提下重新上膛，避免旧行为“一次部分
     * 失败就退膛 ⇒ 本进程永不再补”与另一极端“每 3s 无限重试”两个窗口。
     */
    this._autoSyncAttempts = 0;
    /**
     * L-A（老机型兼容）：设备能力探测端口（deviceCompatProbe.probeDeviceCapabilities
     * 的偏函数包装）。不传 ⇒ 本实例所有能力逻辑旁路，行为与接入前逐字节一致
     *（红线：A13 支持机与未接线场景零变化）。
     */
    this.capabilityProbe = (options && typeof options.capabilityProbe === 'function') ? options.capabilityProbe : null;
    /** 能力缓存注入点（单测隔离用）；缺省共享进程级单例（同机三消费点合流一次探测） */
    this.compatCache = (options && options.compatCache) || null;
    /** 本进程内是否已拿到过一次非 null 能力快照（探测只在首个可用通道触发一次的闩） */
    this._capabilityResolved = false;
    /** L-A 评审轮 P2：轮询侧低频续探的冷却记账（ms 时间戳；只增不清，运行态） */
    this._lastCapabilityKickAtMs = 0;
    /**
     * B2（辅助 APK，2026-11-13）：读取端口（main.js 用 helperClient + runAdb 适配器
     * 组装，形如 { querySms, queryCalls, querySmsMax, queryCallsMax }，签名同
     * src/helper/helperClient.ts 导出）。不传 ⇒ 本实例 helper 逻辑全旁路，
     * 行为与接入前逐字节一致（红线：A13 零回归）。
     * @type {{
     *   querySms?: (serial: string, sinceId: number|null, opts?: import('./helper/helperClient').HelperQueryOpts)
     *     => Promise<import('./helper/helperClient').HelperQueryResult<import('./helper/helperClient').HelperSmsLogData>>,
     *   queryCalls?: (serial: string, sinceId: number|null, opts?: import('./helper/helperClient').HelperQueryOpts)
     *     => Promise<import('./helper/helperClient').HelperQueryResult<import('./helper/helperClient').HelperCallLogData>>,
     *   querySmsMax?: (serial: string) => Promise<number|null>,
     *   queryCallsMax?: (serial: string) => Promise<number|null>,
     * } | null}
     */
    this.helperQueries = (options && options.helperQueries && typeof options.helperQueries === 'object')
      ? options.helperQueries
      : null;
    /**
     * B2：helper 通话记录增量游标（设备侧 call_log 的 max(_id)，数字）。
     * 与 lastSmsId 同一 _id 空间（helper 代理读的就是系统 provider），但话单
     * provider 路径历史上无游标概念 ⇒ 单列一个，绝不从 lastCallData 猜位。
     * null = 未播种（首次 helper 收尾播种：status max，缺则一次 DESC query）。
     */
    this.lastCallLogId = null;
    /**
     * B2：本轮 helper 话单查询是否失败（fetchAndSaveCallLogViaHelper 记账，
     * _finalizeLiveCall 收尾消费）。helper 失败 ⇒ 允许回退 live:/telecom 兜底链
     *（能力快照经 overlay 已把 calls 标 supported，_capabilityUnsupported 不再
     * 命中，本旗标是兜底的第三触发证据）；建账（_trackLiveCall）与收尾双重复位，
     * 绝不跨通话残留（与 _lastCallLogPermissionDenied 同纪律）。
     */
    this._lastCallHelperFailed = false;
    /**
     * B3（辅助 APK 兜底重复行清理，2026-11-13）：本进程内本设备各**触发面**是否已跑过。
     * 清理是**一次性存量手术**（幂等，第二遍恒 0 删）。两面对各记一闩而不是共用一闩，
     * 理由（顺序坑）：attach 面（能力快照首次确认）在同进程里**早于** helper 全量完成
     * ——syncAllHistory 取快照时就已触发它。若共用一闩，attach 面会在 helper: 行还不存在
     * 时空跑一次并把闩吃掉，真正需要的「导入后清理」反而永不发生。
     *  - sync：helper 路由的全量同步完成后（权威行刚落地，主路径）；
     *  - attach：首次确认该类确经辅助 APK 读取时（上一进程已导入、本进程不再全量的场景）。
     * 闩挂在实例上 = 每进程每设备一次（同 canonicalId 永远只有一个实例，
     * 见 DeviceMonitorManager.startPhysicalDevice）。
     * @type {{sync: boolean, attach: boolean}}
     */
    this._helperFallbackDedupeDone = { sync: false, attach: false };
  }

  /**
   * 执行瞬间要使用的 transport serial。
   *  - canonical 实例：调用注入的 getActiveTransportSerial()；它返回 null
   *    （物理机全离线）时本 getter 也返回 null——**不回退**到旧 serial，
   *    否则会对死通道发 adb 命令、把“无通道”误判成“设备卡死”刷红字。
   *    provider 抛异常（读库 SQLITE_BUSY 等）同样保守视为无通道。
   *  - legacy 实例（无 provider）：返回构造时的 this.serial（旧行为逐字保留）。
   */
  get currentSerial() {
    if (!this.getActiveTransportSerial) return this.serial;
    try {
      const active = this.getActiveTransportSerial();
      if (active === null || active === undefined) return null;
      return String(active);
    } catch (e) {
      console.error(`[${this.label}] getActiveTransportSerial 失败，本轮按无通道处理:`, e && e.message);
      return null;
    }
  }

  /**
   * 「当前有没有可用通道」的唯一判定口径（T5c-0 P2-1 收口）：
   * null / undefined / 空串都算**无通道**。此前 start() 用 `== null`、poll 用
   * 三值比较，两处口径不一致（provider 返回 '' 时 start 会立刻同步、poll 会保活）。
   */
  _hasSerial(serial) {
    return serial !== null && serial !== undefined && serial !== '';
  }

  /** 日志/溯源标签：canonical 实例带物理 id，legacy 用裸 serial */
  get label() {
    return this.canonicalId ? `${this.canonicalId}@${this.serial ?? '?'}` : String(this.serial);
  }

  /**
   * canonical 写入两列；legacy（无 canonicalId）返回 null，调用方走旧写入。
   * getEpoch 缺失/异常按 0（devices.identity_epoch 默认即 0）。
   */
  canonicalWriteColumns() {
    if (!this.canonicalId) return null;
    let epoch = 0;
    try {
      const value = this.getEpoch ? this.getEpoch() : 0;
      if (Number.isInteger(value) && value >= 0) epoch = value;
    } catch (e) {
      console.error(`[${this.label}] getEpoch 失败，本轮 epoch 按 0:`, e && e.message);
    }
    return { physical_device_id: this.canonicalId, identity_epoch: epoch };
  }

  /**
   * content query 命令串（Windows 下走 exec，见 adb.js 封装约定）。
   * 优先用调用方在本轮执行瞬间解析好的 serial（命令与写入同源，避免同函数内
   * 两次取 currentSerial 跨切换窗口）；未传入时回退到**拼串瞬间**的
   * currentSerial；null 时退化为不带 -s（单设备/旧行为）。
   */
  buildContentQueryCommand(uri, projection, extra = '', serial = this.currentSerial) {
    const tail = extra ? ` ${extra}` : '';
    const projectionPart = projection ? ` --projection ${projection}` : '';
    const inner = `content query --uri ${uri}${projectionPart}${tail}`;
    // adb 前缀唯一出处 = adbPath.adbCommandHead()（系统优先/自带兜底，含空格自动加引号）
    const head = adbCommandHead();
    return serial ? `${head} -s ${serial} shell "${inner}"` : `${head} shell "${inner}"`;
  }

  /**
   * Start monitoring the device
   */
  start() {
    if (this.running) return;

    this.running = true;
    console.log(`[${this.serial}] Starting device monitor...`);

    // 方案 D（2026-10-19 无线稳定性评审）：判死阈值按传输形态设定，与探活超时预算
    // 同源（adb.isWirelessSerial）。USB 3 次（行为逐字不变）；WiFi 5 次——配合下方
    // 串行化调度，判死窗口 ≈ 5×(3s+探活耗时)，可覆盖实测 10–15s 的 WiFi 抖动，
    // 不再「9 秒凑 3 次」误判。读**启动瞬间**的 currentSerial：canonical 保活态
    // （provider 返回 null/getter 异常已保守归 null）落 USB 档 3，该档此时并不计数
    // （保活分支直接 return），阈值只在「通道在但 ping 不通」时被消费。
    this.maxFailures = isWirelessSerial(this.currentSerial) ? 5 : 3;

    // 方案 D P1-1：本次 start 的链世代号——链上 scheduleNext 闭包捕获此刻的 gen，
    // 下次 start 递增后旧闭包比对失配即自断（详见构造函数 _chainGen 注释）。
    this._chainGen++;
    const gen = this._chainGen;

    // T5c-0b 复审 P2-7：poll 内部的意外异常不得变成 unhandledRejection
    //（调度回调不 await，无 .catch 时 Node 默认告警并可能终止进程）——串行化后照旧兜住。
    // 方案 D：setInterval 不等待 async poll 完成，WiFi 设备 3s 间隔 + 最长 3s 探活
    // 超时会在一个抖动窗口里连续压进 3 次失败。改为 setTimeout 递归：上一次**链上**
    // poll 完成（成功/失败都算）后隔 pollInterval 再排下一次，实际节奏
    // = pollInterval + poll 耗时，链上永不重叠。
    // 守卫一（running）：stop() 恰落在 poll 在途窗口时 clearTimeout 对已触发句柄是空操
    // 作，靠 !running 拦住 finally 的续排。守卫二（世代 P1-1）：若 stop→start 竞态让
    // running 复真，光看 running 会放行旧链续排 ⇒ 新旧双链并行；gen !== this._chainGen
    // 让旧闭包自认过期断链（否则僵尸链常驻、stop→start 叠加双链）。
    const scheduleNext = () => {
      if (!this.running || gen !== this._chainGen) return;
      this.intervalId = setTimeout(() => {
        this.poll()
          .catch(e => console.error(`[${this.label}] poll failed:`, e && e.message))
          .finally(scheduleNext);
      }, this.pollInterval);
    };
    scheduleNext();

    // Initial poll
    this.poll().catch(e => console.error(`[${this.label}] initial poll failed:`, e && e.message));

    // L-A：启动即有通道 ⇒ 首个可用传输上触发一次能力探测（fire-and-forget，
    // 永不阻断 start；无探测端口时该调用直接返回，行为零变化）。
    this._kickCapabilityProbe();

    // Trigger auto-sync for historical data on first connection (fire-and-forget)。
    // T5b2 r1 P2-1：canonical 实例启动瞬间无可用通道（currentSerial=null）时绝不
    // 同步（裸 adb shell 会误采同机其他设备），改为上膛，等通道首次恢复时由
    // poll 恢复分支补触发；serial 非空（legacy / canonical 启动即在线）照旧立即跑。
    if (this.canonicalId && !this._hasSerial(this.currentSerial)) {
      this._autoSyncArmed = true;
      console.log(`[${this.label}] 启动时无可用通道，首次历史同步推迟到通道首次恢复`);
    } else {
      // T5c-0b P2-6：fire-and-forget 也必须兜住异常（无 .catch 时 Promise rejection
      // 会成 unhandledRejection，主进程可能以非零码退出）。语义不变，仅补日志。
      this._maybeAutoSync().catch(e =>
        console.error(`[${this.label}] auto-sync failed:`, e && e.message),
      );
    }
  }

  /**
   * Stop monitoring the device
   */
  stop() {
    if (!this.running) return;
    
    this.running = false;
    console.log(`[${this.serial}] Stopping device monitor...`);
    
    if (this.intervalId) {
      // 方案 D：排期已改为 setTimeout 链；Node 中 clearTimeout/clearInterval 等价，
      // 这里用与排期手段一致的 clearTimeout。句柄若已触发（stop 恰在 poll 在途窗口）
      // 则是空操作——在途 poll 的 finally 续排由 scheduleNext 的 running 守卫拦截。
      clearTimeout(this.intervalId);
      this.intervalId = null;
    }
  }

  /**
   * Main polling loop（对外入口）：**返回本轮是否检测到活动**，并把节奏写回
   * pollInterval 供 start() 的 scheduleNext 排下一跳（性能优化 任务 E）。
   *
   * 返回值契约：true ⇒ 本轮有新短信/新彩信/通话状态翻转或通话在途；false ⇒
   * 无事发生（含保活态、探活失败等早退）。
   *
   * 为什么节奏在**完成时**算而不是事先定：活动是上一轮 poll 的观察结果，
   * 只有等这一轮真正跑完才能知道下一跳该快还是慢（旧 setInterval 固定 3s，
   * 空闲时纯白跑 adb）。
   */
  async poll() {
    let hadActivity = false;
    try {
      hadActivity = (await this._pollOnce()) === true;
    } finally {
      // 异常路径也更新节奏（异常按“无活动”退避，避免失败时高频重试压垮 adb）
      this._applyPollPace(hadActivity);
    }
    return hadActivity;
  }

  /**
   * 自适应节奏（性能优化 任务 E）：按上一轮是否检测到活动切换下一跳间隔。
   *  - 有活动 ⇒ pollActiveInterval（2s）：事件往往成串到达（例如通话结束紧接
   *    话单入库、多条短信连发），快节奏能及时跟上；
   *  - 无活动 ⇒ pollIdleInterval（5s）：adb 压力与**调用次数**成正比（实测单次
   *    固定开销 1.0–2.2s，与返回行数几乎无关），空闲退避把稳态轮询量降到约 60%。
   * 只在档位翻转时打一行日志，避免 2s/5s 级日志刷屏；翻转日志就是真机验证
   * “频率确实随活动变化”的观察点。
   * @private
   */
  _applyPollPace(hadActivity) {
    const active = hadActivity === true;
    this.lastPollHadActivity = active;
    this.pollInterval = active ? this.pollActiveInterval : this.pollIdleInterval;
    if (active !== this._lastPaceActive) {
      this._lastPaceActive = active;
      console.log(
        `[${this.label}] 轮询节奏 → ${active ? '活跃' : '空闲'}档（下一跳 ${this.pollInterval}ms）`,
      );
    }
  }

  /**
   * 单轮轮询主体（异常仍由本方法内的 try/catch 兜住，与旧 poll 逐字一致）。
   * @returns {Promise<boolean>} 本轮是否检测到活动
   * @private
   */
  async _pollOnce() {
    if (!this.running) return false;

    // T5b2 保活状态机：serial 在**本轮执行瞬间**解析。
    // provider 返回 null（物理机全离线）→ 不发任何 adb 命令、不刷红字，
    // 实例与游标原地保留，只在跳变时 emit 一次 'transport-unavailable'。
    const serial = this.currentSerial;
    if (!this._hasSerial(serial)) {
      this.consecutiveFailures = 0;
      if (this.transportState !== 'unavailable') {
        this.transportState = 'unavailable';
        console.log(`[${this.label}] 无可用通道，暂停轮询保活（实例/游标保留）`);
        this.emit('transport-unavailable', this.eventMeta());
      }
      // 保活态：无 adb 调用、无事发生 ⇒ 按空闲档退避（避免无通道时仍 2s 空转）
      return false;
    }

    // 方案 D P1-2（2026-10-19 Tom 评审必修）：阈值按**本轮当前 serial** 形态现取，
    // 而非只在 start() 快照一次——canonical 实例随通道切换不重建，冻结快照会把
    // USB 起步后切 WiFi 的判死阈值一直留在 3（抖动窗口里过早误杀）。与探活超时预算
    // 同源（adb.isWirelessSerial，每轮现取）。档位翻转时清连续计数：防「旧档已攒的
    // 失败数带进新档」跨档混算（如 USB 攒 2 次 + 首见 WiFi 即凑满旧档、误在 WiFi 第 1 次报死）。
    const newMaxFailures = isWirelessSerial(serial) ? 5 : 3;
    if (newMaxFailures !== this.maxFailures) {
      this.consecutiveFailures = 0;
      this.maxFailures = newMaxFailures;
    }

    try {
      // Health check
      const healthSuccess = await this.healthCheck(serial);
      if (!healthSuccess) {
        // 通道在但 ping 不通（设备卡死/adb 抖动）：这才是真异常，走 maxFailures
        // 判死（方案 D：阈值每轮由 poll 按当前 serial 现取设定——USB 3／WiFi 5，P1-2；
        // 配合串行化调度后 WiFi 判死窗口 ≈25s+）。注意：处于保活态时 active 突然非 null 但
        // ping 仍失败，也按真异常处理（通道未真正恢复，不发 transport-restored）。
        this.consecutiveFailures++;
        if (this.consecutiveFailures >= this.maxFailures) {
          console.log(`[${this.label}] Device appears unresponsive, pausing monitoring...`);
          this.emit('error', new Error('Device unresponsive'));
          this.consecutiveFailures = 0;
        }
        // 探活失败 = 无活动（空闲退避；不按“失败 ⇒ 快重试”处理，避免抖动时压垮 adb）
        return false;
      }

      // active 非 null 且 ping 成功 = 通道真正恢复（不重建实例、不重置游标）；
      // 只在跳变时 emit 一次 'transport-restored'。canonical 实例若在 start() 时
      // 处于保活态（_autoSyncArmed），在首次恢复这里补触发一次首次历史同步；
      // 退膛在 _maybeAutoSync 内部完成，后续 null→恢复不重复跑（同步完成键
      // sync_completed_<serial> 是第二道幂等闸；水位统一为 canonical 键是 T5c 的事）。
      if (this.transportState === 'unavailable') {
        this.transportState = 'available';
        console.log(`[${this.label}] 通道恢复，自动恢复轮询`);
        this.emit('transport-restored', this.eventMeta(serial));
        // L-A：保活态启动的实例在**首次恢复**时补触发能力探测（与首次自动同步同代；
        // 已解析过则闩自行短路，零重复 adb）。
        this._kickCapabilityProbe(serial);
        if (this._autoSyncArmed) {
          // T5c-0 P2-1：把本轮已解析的 serial 传进去（不让 _maybeAutoSync 二次
          // 解析——healthCheck await 期间 provider 可能翻 null），且**不在这里退膛**，
          // 由 _maybeAutoSync 确认有通道可用后自行退膛。
          // T5c-0b P2-6：fire-and-forget 补 .catch（poll 自己的 try/catch 接不住
          // 一个未 await 的 promise）。
          this._maybeAutoSync(serial).catch(e =>
            console.error(`[${this.label}] auto-sync failed:`, e && e.message),
          );
        }
      }
      this.consecutiveFailures = 0;

      // 读侧同样透传本轮 serial（消除同轮多次取 currentSerial 的不一致）。
      //
      // 性能优化 任务 E（批量查询合并）：三条探测**并发**下发，不再串行 await。
      // 实测（R5CN90784DH，USB，2026-10-24）单条 adb 调用的固定开销 ≈1.0s（echo ping）
      // ~2.2s（content query），几乎与返回行数无关；三者并发实测 ≈2.4s，而串行
      // ≈5.4s ⇒ 每轮省 ~3s。三条命令互不依赖（ping 已在上面单独做过，通道已确认可用），
      // 各 check 内部自行兜住失败（查询失败只影响本条，不抛）。
      // 注意：判死仍由上面的 healthCheck 独占（超时预算按 transport 形态），
      // 并发探测的失败**不**计入 consecutiveFailures ⇒ 不会引入 WiFi 误判死。
      const [callActive, smsActive, mmsActive] = await Promise.all([
        this.checkCallState(serial),
        this.checkSmsState(serial),
        this.checkMmsState(serial),
      ]);
      return callActive === true || smsActive === true || mmsActive === true;

    } catch (error) {
      console.error(`[${this.label}] Poll error:`, error);
      this.emit('error', error);
      return false;
    }
  }

  /** manager 转发 transport-* 事件用的载荷（legacy 实例 canonicalId 为 null） */
  eventMeta(serial = this.currentSerial) {
    return { canonicalId: this.canonicalId, serial: serial ?? this.serial ?? null };
  }

  /**
   * Quick health check. serial 由调用方在本轮执行瞬间传入（poll 已解析一次，
   * 避免同轮两次 provider 取值跨通道）。
   * T6：口径收编到 adb.pingAdbDevice（同命令、超时预算同一出处），与 TransportRegistry
   * 的 health 判死共用唯一出处，两侧判定必然一致。
   * 方案 A（2026-10-19 无线稳定性评审）：超时按 transport 形态差异化
   * （无线 IP:port/mDNS 3s／USB 1s，见 adb.getHealthCheckTimeoutMs），USB 行为不变。
   */
  async healthCheck(serial = this.currentSerial) {
    return await pingAdbDevice(serial);
  }

  /**
   * Run shell command with proper quoting
   */
  async runShellCommand(cmd) {
    try {
      const { stdout, stderr } = await execAsync(cmd, {
        timeout: 5000,
        windowsHide: true,
        encoding: 'utf8'
      });
      return { success: true, output: stdout || stderr };
    } catch (error) {
      return { success: false, output: error.message };
    }
  }

  /**
   * Check call state via dumpsys telephony.registry
   * @param {string|null} [serial] 本轮已解析的 active serial（缺省才回退到读取瞬间的 currentSerial）
   * @returns {Promise<boolean>} 本轮是否检测到活动（通话状态翻转 / 通话在途）。
   *   通话在途（state !== 0）也算活动：此时应保持快节奏，以便尽早拿到挂断后的话单。
   */
  async checkCallState(serial = this.currentSerial) {
    const { success, output } = await runAdbCommand(
      ['shell', 'dumpsys', 'telephony.registry'],
      { serial }
    );

    if (success) {
      // L-B：先按实况元数据记在途通话台账（只读旁账——不消费、不改下面既有
      // parseCallState 的状态翻转/活动判定/发射节奏；红线：supported 机行为零变化）。
      this._trackLiveCall(parseLiveCallMeta(output));
      const state = this.parseCallState(output);
      if (state !== -1 && state !== this.lastCallState) {
        // Only emit state change if this is not the initial idle state
        if (this.lastCallState !== -1 || state !== 0) {
          // If call ended (state 0 from non-0), fetch and save call log, THEN emit
          if (state === 0 && this.lastCallState !== 0 && this.lastCallState !== -1) {
            this.lastCallState = state;
            // T5c-0b 复审第 8 条：本轮已解析的 serial 透传给 fetch（与 MMS 同形状），
            // 不再让 fetchAndSaveCallLog 二次取 currentSerial（两次取值可跨切换窗口）。
            const fetched = await this.fetchAndSaveCallLog(serial);
            // L-B：IDLE 收尾消费在途台账——fetch 成功 ⇒ 真话单已落，清账即走；
            // fetch 失败**且**（能力判 callLogHistory=unsupported **或** 本轮查询被
            // 权限拒绝）⇒ 才用台账写兜底行（supported+unknown 且无权限拒绝证据一律
            // 不兜底，避免与真实话单重复，见方法注释）。
            // 放在 emit 之前：lastCallData 已被兜底路径更新，既有 emit 照常带出，**无双 emit**。
            // A1（2026-11-13）：改为 async 并 await——兜底行方向证据不足时收尾**一次**
            // dumpsys telecom 只读补全；发射顺序不变（finalize 完成后才 emit 同一次）。
            await this._finalizeLiveCall(serial, fetched);
            this.emit('callStateChanged', state, this.lastCallData);
          } else {
            this.lastCallState = state;
            this.emit('callStateChanged', state);
          }
          return true; // 状态翻转 = 活动
        } else {
          // This is the initial state, just set it without emitting
          this.lastCallState = state;
        }
      }
      // 状态未翻转，但通话仍在进行（非 0）⇒ 仍算活动（保持快节奏等挂断话单）
      return state !== -1 && state !== 0;
    }
    return false;
  }

  /**
   * L-B：每轮按 parseLiveCallMeta 更新在途通话台账 this.liveCall（纯旁账，不发事件不写库）。
   * parseLiveCallMeta 现按 AOSP 0..8 全枚举解析（任务书 §4 任务 2 呼出修复）：
   *  - state>0（含 3..8）：无 pending ⇒ 建账（startMs=观测时刻，并复位上一通的
   *    _lastCallLogPermissionDenied；sawRinging=meta.ringing（state 1/5）；
   *    sawDialing=meta.dialing（state 3 或 mForegroundCallState=3）；meta.offhook
   *    （state 2）当场记 offhookAtMs）；有 pending ⇒ 累积
   *    （号码非空才覆盖——idle 空值不许洗掉已拿到的号码；旗标只置真不置假；
   *    offhookAtMs 首次为 2 时记，之后不动）。4/6/7/8 不置任何方向证据，
   *    但保证「呼出一接通（甚至只观测到 ALERTING/WAITING）就能落 pending」。
   *  - state===0：**不清账**。收尾统一走 IDLE 翻转分支的 _finalizeLiveCall
   *    （那里才有「先试真话单、失败才兜底」的顺序），防双写。
   *  - state===-1（脏 dump 无意见）：不动。
   * @private
   */
  _trackLiveCall(meta) {
    if (!meta || meta.state <= 0) return;
    const nowMs = Date.now();
    if (!this.liveCall) {
      // 新一通电话开始：上一轮收尾的消费残留证据不得跨通话泄漏
      this._lastCallLogPermissionDenied = false;
      // B2：helper 失败证据同纪律复位（兜底触发三证据中的最后一个进账本）
      this._lastCallHelperFailed = false;
      this.liveCall = {
        startMs: nowMs,
        incomingNumber: meta.incomingNumber || null,
        sawRinging: meta.ringing === true,
        sawDialing: meta.dialing === true,
        offhookAtMs: meta.offhook === true ? nowMs : null,
      };
      return;
    }
    const pending = this.liveCall;
    if (meta.incomingNumber) pending.incomingNumber = meta.incomingNumber;
    if (meta.ringing) pending.sawRinging = true;
    if (meta.dialing) pending.sawDialing = true;
    if (meta.offhook && pending.offhookAtMs === null) pending.offhookAtMs = nowMs;
  }

  /**
   * L-B：IDLE 收尾消费在途台账。任何路径都**清空台账**（fetched=true 时真话单已
   * 落库，兜底账作废；残留会把下一通电话的账混进上一通），并**复位本轮消费的
   * _lastCallLogPermissionDenied**（与 _trackLiveCall 建账复位构成双闸门）。
   * 兜底行写入门槛（全部满足才写）：
   *  1. 有台账（没观测到 state>0 就没有这通电话的账，宁缺毋造；state 现按 0..8
   *     全枚举解析，呼出链只观测到 3..8 也建账——任务书 §4 任务 2 呼出修复）；
   *  2. fetchAndSaveCallLog 本轮返回 false（真话单没拿到——true 时绝不补第二行）；
   *  3. 能力快照**显式**判 callLogHistory=unsupported（_capabilityUnsupported('calls')）
   *     **或** 本轮查询被系统权限拒绝（_lastCallLogPermissionDenied 证据，
   *     任务书 §4 任务 2：unknown 能力 + query 成功不兜底，unknown + 亲见 Permission
   *     Denial 才兜底——真话单这轮必没落库，补行不会重复；provider-error/超时等
   *     其它失败类不兜底，保留现有重试语义）**或** 本轮 helper 话单查询失败
   *     （_lastCallHelperFailed，B2 2026-11-13：calls 已被 overlay 标 supported，
   *     前两个证据都不命中，helper 失败必须能回退 live:/telecom 兜底链）；
   *  4. 本轮 serial 可用（_hasSerial；绝不写 device_id NULL 的溯源行，T5b2 P2-4 同纪律）。
   * 字段口径：missed = sawRinging && offhookAtMs===null（响铃但从未接通，用户报修
   * 2026-11-13）；direction = missed ? '未接'（与 provider 行 type=3 的中文口径同源，
   * deviceMonitor 话单 typeMap）: sawRinging ? '呼入' : (sawDialing ? '呼出' : '未知')
   * ——任务书严格口径「先见 RINGING⇒呼入；先见 dialing⇒呼出；其余未知（仍写行，
   * 方向未知不等于丢行）」，offhook 本身**不是**方向证据（L-B 评审轮 P1-2）；
   * number = incomingNumber || '未知'；
   * duration = (本地 missed **或** A1 telecom 补出「未接」) ? '0:00:00'
   *   （未接通话未开始计费，振铃时长不是通话时长；2026-11-13 收口小修：补全口径与
   *   本地未接同源）: (offhookAtMs ?? startMs)→现在的墙钟（h:mm:ss，与 provider 行同格式；
   *   补全为 呼入/呼出 时仍保留墙钟，不受影响）；
   * time = new Date(startMs).toISOString()；
   * android_id = 'live:' + startMs（前缀可识别，红线；与 provider 纯数字 _id 永不撞）；
   * isNew ⇒ pushNotification('📞 通话记录') 与 fetchAndSaveCallLog 同形状。
   * A1 方向补全（2026-11-13 任务）：上面口径算出 direction 仍为「未知」（既无 ringing
   * 也无 dialing 证据，只观测到 offhook/4..8）时，收尾**一次** `dumpsys telecom` 只读
   * 补全（_telecomDirectionFor，零轮询增频；supported 机走真话单路径不达此处）：
   * OUTGOING⇒呼出、INCOMING⇒呼入、INCOMING+MISSED⇒未接（优先级 未接>呼入/呼出）。
   * 补全只动方向与「未接」时长：号码仍 '未知'（dump 里被掩码，红线不伪造）；
   * 补出「未接」⇒ 时长归零 '0:00:00'（2026-11-13 收口小修：与本地未接口径同源，
   * 旧「不强制归零勿顺手改」措辞作废）；补全为 呼入/呼出 ⇒ 时长仍按墙钟口径不动。
   * 读取失败/超时/无匹配/方向 UNKNOWN ⇒ 保持「未知」，兜底行照常写，永不阻断。
   * 已知边界（3s 轮询的固有盲区，如实记录勿「修回」）：接通且挂断都发生在相邻两轮
   * 采样之间（极短通话）⇒ 只观测到 ringing、从未见到 state===2 ⇒ 误判「未接 0:00:00」；
   * 反向不可能误判（offhook 一经观测即定格，不会把已接通判成未接）。
   * @param {string|null} serial 本轮已解析的 active serial（与 fetch 同源）
   * @param {boolean} fetched fetchAndSaveCallLog 的返回
   * @returns {Promise<void>} 清账与证据复位为同步段；仅兜底写行与 telecom 补全是 await
   * @private
   */
  async _finalizeLiveCall(serial, fetched) {
    const pending = this.liveCall;
    const permDenied = this._lastCallLogPermissionDenied;
    // B2：helper 本轮失败证据（provider 机恒 false——只有 fetchAndSaveCallLogViaHelper
    // 会置位，而它只在 helper 通道被启用判定时才运行；A13 行为零变化）
    const helperFailed = this._lastCallHelperFailed;
    // 收尾复位（无论走到哪个分支）：证据只属于本通话轮次
    this._lastCallLogPermissionDenied = false;
    this._lastCallHelperFailed = false;
    if (!pending) return;
    this.liveCall = null;
    if (fetched) return;
    if (!this._capabilityUnsupported('calls') && !permDenied && !helperFailed) return;
    if (!this._hasSerial(serial)) return;
    try {
      const nowMs = Date.now();
      // 未接判定只在「响过铃且从未接通」时成立（呼出未接通仍记呼出，见 JSDoc）
      const missed = pending.sawRinging && pending.offhookAtMs === null;
      let direction = missed
        ? '未接'
        : (pending.sawRinging
            ? '呼入'
            : (pending.sawDialing ? '呼出' : '未知'));
      // A1（2026-11-13）：本地方向证据不足（仍「未知」）⇒ 收尾一次 dumpsys telecom
      // 只读补全。既有证据充分（呼入/未接/呼出）绝不覆盖；补全失败保持「未知」。
      // 收口小修（2026-11-13）：补出「未接」时时长与本地 missed 同口径归零（telecomMissed）。
      let telecomMissed = false;
      if (direction === '未知') {
        const telecomDir = await this._telecomDirectionFor(serial, pending.startMs, nowMs);
        if (telecomDir) {
          direction = telecomDir;
          telecomMissed = telecomDir === '未接';
        }
      }
      const number = pending.incomingNumber || '未知';
      const duration = missed || telecomMissed
        ? '0:00:00'
        : formatLiveCallDurationHms(pending.offhookAtMs ?? pending.startMs, nowMs);
      const time = new Date(pending.startMs).toISOString();
      const androidId = 'live:' + pending.startMs;
      const result = addCall({
        ...(this.canonicalWriteColumns() || {}),
        time,
        direction,
        number,
        duration,
        device_id: serial,
        recording_file: null,
        android_id: androidId,
      });
      this.lastCallData = {
        direction,
        number,
        duration,
        time,
        android_id: androidId,
        isNew: result.isNew,
      };
      if (result.isNew) {
        console.log(`[${this.serial}] Live call fallback saved (id=${result.id})`);
        // B2：话单推送载荷唯一出处（与 provider/helper 链同源；原「fallback」catch
        // 日志文案并入单源，纯日志面差异已在卡报告留档）
        this._pushCallNotice(serial, {
          direction,
          number,
          duration,
          displayTime: new Date(pending.startMs).toLocaleString('zh-CN'),
        });
      } else {
        console.log(`[${this.serial}] Live call fallback already exists, skipping push`);
      }
    } catch (error) {
      console.error(`[${this.serial}] Error saving live call fallback:`, error);
    }
  }

  /**
   * A1（2026-11-13 任务）：兜底收尾**一次**的 `dumpsys telecom` 方向补全（零 IO 解析在
   * liveCallTelecom.ts，这里只做只读接线）。仅在本地方向证据算出「未知」时被调用——
   * 不新增轮询频率、supported 机不达（真话单路径提前返回）。
   * 读取失败 / 超时 / 无匹配 / 方向 UNKNOWN ⇒ null（调用方保持「未知」）；
   * 本方法**永不 throw**，绝不阻断兜底行写入。
   * 红线：不解析号码（dump 中被掩码 `tel:***********`，不可得 ⇒ 绝不伪造）。
   * @param {string|null} serial 本轮已解析的 active serial
   * @param {number} startMs 台账振铃/首观测起点
   * @param {number} endMs 收尾墙钟（选「最接近挂断时刻」的一条）
   * @returns {Promise<'未接'|'呼入'|'呼出'|null>}
   * @private
   */
  async _telecomDirectionFor(serial, startMs, endMs) {
    try {
      const { success, output } = await runAdbCommand(
        ['shell', 'dumpsys', 'telecom'],
        { serial }
      );
      if (!success || !output) return null;
      const hit = pickTelecomCallForWindow(parseTelecomCalls(output), startMs, endMs);
      return hit ? telecomDirectionOf(hit) : null;
    } catch (error) {
      console.error(`[${this.serial}] Telecom direction lookup failed:`, error && error.message);
      return null;
    }
  }

  /**
   * Check SMS state via content query
   * @param {string|null} [serial] 本轮已解析的 active serial
   * @returns {Promise<boolean>} 本轮是否检测到活动（新短信入库 / 通知栏变化）
   */
  async checkSmsState(serial = this.currentSerial) {
    // B2（辅助 APK）：系统 sms 通道实测不可读且 helper providerOk ⇒ 实时增量走
    // helper（含**发送的短信**，通知栏拿不到的方向）。helper providerOk 时**禁用通知栏
    // 回退**（同一批短信两条链各写一份 = 重复呈现；红线：不重复）。谓词唯一出处
    // = deviceCompat.historyReadViaHelper（热路径只吃同步缓存，零 await adb）。
    if (this._helperReads('sms')) {
      return await this.checkSmsViaHelper(serial);
    }
    // L-A：能力已判「短信历史不可读」⇒ 不再每轮发注定失败的 content query，
    // 直接走通知栏回退（A9 实时短信的正路）；unknown/supported 零变化。
    if (this._capabilityUnsupported('sms')) {
      return await this.checkSmsViaNotification(serial);
    }
    const cmd = this.buildContentQueryCommand('content://sms', '_id', "--sort 'date DESC'", serial);

    const { success, output } = await this.runShellCommand(cmd);

    if (success && output.includes('Row: 0')) {
      const latestId = this.parseLatestSmsId(output);
      if (this.lastSmsId === null) {
        this.lastSmsId = latestId; // initialize on first run
      } else if (latestId && latestId !== this.lastSmsId) {
        const prevId = this.lastSmsId;
        console.log(`[${this.serial}] New SMS detected (id=${latestId}, prev=${prevId})`);

        // Fetch, save, push, THEN emit so renderer refreshes after DB is updated
        // T5c-0b 复审第 8 条：透传本轮 serial（命令与写入 device_id/转发同源）。
        const fetchSuccess = await this.fetchAndSaveSmsLog(serial);
        if (fetchSuccess) {
          this.lastSmsId = latestId; // Only advance ID on successful fetch
          this.emit('smsArrived', this.lastSmsData);
          return true;
        } else {
          console.error(`[${this.serial}] Failed to fetch/save SMS (id=${latestId}), will retry next poll`);
        }
      }
    } else if (!success || this._notificationFallbackTriggered(output)) {
      // Fallback for Android 7 / L-B Android 9: poll dumpsys notification and persist
      return await this.checkSmsViaNotification(serial);
    }
    return false;
  }

  /**
   * L-B：content query 失败是否值得转通知栏回退。谓词收编 deviceCompat
   * .classifyContentQueryFailure（唯一出处），命中权限拒绝 / provider 报错两类
   *（旧实现只认 'Permission Denial'，真机 A9 的 'SecurityException' /
   * 'Error while accessing provider' 曾落到「什么都不做」的黑洞；归类射程含
   * 'requires android.permission.' 形态，较任务书三特征略宽，均为权限/provider 类）。
   * 'unknown'（非空但无特征）与空输出 ⇒ false ⇒ Row:0 成功路径与旧行为逐字节不变。
   * @private
   */
  _notificationFallbackTriggered(output) {
    const kind = classifyContentQueryFailure(output);
    return kind === 'permission-denied' || kind === 'provider-error';
  }

  /**
   * Check SMS via notification dumpsys（Android 7 旧回退 + L-B Android 9 实时正路）。
   *
   * L-B 行为（任务书 2)）：
   *  - dumpsys notification --noredact → liveSmsNotification.parseSmsNotifications；
   *  - 与上一轮指纹（lastNotifFingerprint）相同 ⇒ 不做；**首轮只播种不落库**
   *   （启动瞬间 dump 里的存量通知不许被写成 time=now 的新短信——沿用 Android 7
   *    旧通知栏回退的首观测播种语义）；
   *  - 变化 ⇒ 对每条通知 addSms 落库（android_id = notifAndroidId 'notif:' 前缀可识别；
   *    addSms 按 android_id 自身去重 = 双闸的第二闸，同一条通知跨轮询不重复写）；
   *    指纹在**整批落库完成后**才推进，批内有 addSms 抛错则不推进（L-B 评审轮 P2-4），
   *    下一轮重试整批——addSms 幂等，已入库行 isNew=false 只查重不重推；
   *  - isNew ⇒ 后续动作走 `_afterNewSms` 单源（L-B 评审轮 P1-3：与
   *    fetchAndSaveSmsLog 共用，pushNotification / forwardSmsViaRules /
   *    processCourtLinks 全部 fire-and-forget + catch；smsArrived **仅在有新行时
   *    emit 一次**（取 pickLatest 命中的那条，多通知同轮变化也只 emit 一次）。
   * 红线：本路径只在「能力 unsupported」或「content query 失败归类命中」时到达，
   * supported 设备有 Row:0 时绝不进这里；无可用通道（保活态/裸调 null）直接 false，
   * 绝不写 device_id NULL 行（T5b2 P2-4 同纪律），且**不播种**（下轮再来）。
   * @param {string|null} [serial] 本轮已解析的 active serial
   * @returns {Promise<boolean>} 本轮是否写入新兜底短信（= 活动）
   */
  async checkSmsViaNotification(serial = this.currentSerial) {
    if (!this._hasSerial(serial)) return false;
    const { success, output } = await runAdbCommand(
      ['shell', 'dumpsys', 'notification', '--noredact'],
      { serial }
    );

    if (!success) return false;
    const items = parseSmsNotifications(output);
    const fingerprint = notificationFingerprint(items);
    if (this.lastNotifFingerprint === null) {
      this.lastNotifFingerprint = fingerprint;
      return false;
    }
    if (fingerprint === this.lastNotifFingerprint) return false;
    console.log(`[${this.serial}] SMS notification changed (items=${items.length})`);

    const newItems = [];
    let saveFailed = false;
    for (const item of items) {
      const content = smsBodyFromNotification(item);
      if (!content) continue; // 剥尽后无正文：不写「有号码没内容」的假短信
      const number = smsNumberFromNotification(item) || '未知';
      let result;
      try {
        result = addSms({
          ...(this.canonicalWriteColumns() || {}),
          time: new Date().toISOString(),
          direction: '接收',
          number,
          content,
          device_id: serial,
          android_id: notifAndroidId(item),
        });
      } catch (error) {
        // 单条写库异常不阻断其余通知；**本批有抛错 ⇒ 指纹不推进**（见循环后 P2-4 注释），
        // 下一轮重试整批（addSms 按 android_id 幂等，已入库行只查重、不重复推送）。
        saveFailed = true;
        console.error(`[${this.serial}] SMS notification save failed:`, error);
        continue;
      }
      this.lastSmsData = { number, content, isNew: result.isNew };
      if (result.isNew) {
        newItems.push({ item, number, content, id: result.id });
      } else {
        console.log(`[${this.serial}] SMS notification already exists, skipping push/forward`);
      }
    }

    // L-B 评审轮 P2-4：指纹推进移到**整批落库完成之后**。旧实现在落库前推进，
    // addSms 抛错的行会被「指纹相同 ⇒ 不做」永久挡住、永不重试（当时的注释
    // 「下一轮仍会再试」与事实相反）。抛错时保持旧指纹 ⇒ 下轮重试整批，
    // 成功行由 addSms 的 android_id 去重幂等吸收（isNew=false ⇒ 不重复 push）。
    if (!saveFailed) this.lastNotifFingerprint = fingerprint;

    if (newItems.length === 0) return false;

    // emit 选最新一条（pickLatest；全部提不出 id 时退列表末位），与 lastSmsData 口径一致
    const chosen = newItems.find((n) => n.item === pickLatest(newItems.map((n) => n.item)))
      || newItems[newItems.length - 1];
    this.lastSmsData = { number: chosen.number, content: chosen.content, isNew: true };

    for (const row of newItems) {
      // 三连副作用（push/转发规则/法院文书链）唯一出处 = _afterNewSms（L-B 评审轮
      // P1-3）：与 fetchAndSaveSmsLog 共用，两链对同一输入产生同一组参数。
      this._afterNewSms(serial, {
        id: row.id,
        number: row.number,
        content: row.content,
        displayTime: new Date().toLocaleString(),
        direction: '接收',
      });
    }

    this.emit('smsArrived', this.lastSmsData);
    return true;
  }

  /**
   * L-B 评审轮 P1-3：新短信入库后的三连动作（pushNotification / forwardSmsViaRules /
   * processCourtLinks）**唯一出处**。provider 链（fetchAndSaveSmsLog）与通知栏链
   *（checkSmsViaNotification）共用——此前两条链各抄一遍且已分叉三处（push 时间来源、
   * forward 号码是否把「未知」伪装成号码、catch 文案），收编后不再可能再分叉。
   * 调用纪律（两条链均已满足）：仅 `result.isNew` 时调用、每条新行恰好一次。
   * 口径：
   *  - push：设备/方向/号码/短信内容/时间；号码空或「未知」统一显示「未知」；
   *    时间由调用方传（provider 链 = logData.formatted_display_time；通知链 =
   *    new Date().toLocaleString() 的调用结果），未传时兜底 new Date().toLocaleString()
   *    （与旧 provider 链 `formatted_display_time || …` 逐字等价）；
   *  - forward：**未知不伪装号码** ⇒ `number && number !== '未知' ? number : ''`
   *   （provider 链旧写法 `logData.number || ''` 的行为等价保留；T6 转发规则匹配键不动）；
   *  - court：processCourtLinks(id, content, serial)，异常文案统一
   *    'Court PDF processing error'；
   *  - 全部 fire-and-forget + catch（T5c-0b P2-6 纪律：未 await 的 promise 必须兜
   *    .catch；push 异常不阻断 forward/court）。
   * @param {string} serial 本轮已解析的 active serial（与 addSms.device_id 同源）
   * @param {{id: number, number: string, content: string, displayTime?: string,
   *   direction?: string, forward?: boolean, court?: boolean}} row
   *   forward/court（B2，2026-11-13）：三连动作的**射程参数**，缺省 true=true ⇒
   *   provider/通知栏两链行为逐字节不变。helper 发送短信（type=2→方向'发送'）传
   *   false：自己外发的回复里即便带法院链接，取件权威在对方收件箱，工具二次下载
   *   只会造成重复拉取（任务书 B2 口径：发送可仅落库+推送）；push 恒跑。
   * 实现委托 `src/smsPipeline.ts` 的 `afterNewSms`（EC20 P1-D2 共享管线单一出处），
   * 本方法只负责注入本实例的动作与事件出口。
   * @private
   */
  _afterNewSms(serial, { id, number, content, displayTime, direction, forward = true, court = true } = {}) {
    // EC20 P1-D2：三连本体、射程与失败隔离唯一出处 = src/smsPipeline.ts（行为逐字等价）。
    // 日志前缀沿用 this.serial（与抽取前一致）；动作入参沿用本轮 serial（与 addSms 同源）。
    afterNewSms(serial, { id, number, content, displayTime, direction, forward, court, source: 'live' }, {
      pushNotification,
      forwardSmsViaRules,
      processCourtLinks: (smsId, smsContent, deviceSerial, meta) =>
        this.processCourtLinks(smsId, smsContent, deviceSerial, meta),
      resolveDeviceLabel,
      emitError: (error) => this.emit('error', error),
      logSerial: this.serial,
    });
  }

  /* ==================== B2：辅助 APK 通道（2026-11-13） ==================== */

  /**
   * 「📞 通话记录」推送载荷**唯一出处**（B2 收编：provider 话单链、live: 兜底链、
   * helper: 话单链原各抄一份同构字段，收编后不可能再分叉；口径逐字段等价：
   * 方向/号码缺省「未知」、时长缺省 '0:00:00'、时间由调用方按各自来源传，
   * 缺省兜底 new Date().toLocaleString()）。fire-and-forget + catch（P2-6 纪律）。
   * @private
   */
  _pushCallNotice(serial, { direction, number, duration, displayTime } = {}) {
    pushNotification('📞 通话记录', {
      '设备': resolveDeviceLabel(serial) || serial,
      '方向': direction || '未知',
      '号码': number || '未知',
      '时长': duration || '0:00:00',
      '时间': displayTime || new Date().toLocaleString(),
    }).catch(e => console.error(`[${this.serial}] Push call notification error:`, e.message));
  }

  /**
   * B2：该类历史此刻是否经辅助 APK 读取（热路径同步窥视）。
   *  - helperQueries 未接线 / 无新鲜缓存 ⇒ false（fail-open，现行路径逐字保留；
   *    与 _capabilityUnsupported 同一 peek 纪律，3s 轮询里绝不 await adb）；
   *  - 谓词唯一出处 = deviceCompat.historyReadViaHelper（判据蕴含：系统该类实测
   *    unsupported + helper providerOk + 该侧 status 可读）。
   */
  _helperReads(type) {
    if (!this.helperQueries) return false;
    const caps = this._compat().peek(
      this.canonicalId || null,
      this._hasSerial(this.currentSerial) ? this.currentSerial : null,
    );
    return historyReadViaHelper(caps, type);
  }

  /**
   * B2：helper 游标播种（sms ⇒ lastSmsId / calls ⇒ lastCallLogId）。
   * 优先吃 caps.helper 的 /status max（零 adb；快照本来就在共享缓存里）；
   * 该侧为 null（单侧 -1 / status 无行）⇒ 一次 `_id DESC` query 取 max，并把游标
   * **减一**（Math.max(0, max-1)）：DESC 顶行往往就是「刚发生的那一条」（通话刚挂断/
   * 短信刚落地），不减一会被游标吞掉永不入库；减一重读那行由 android_id `helper:`
   * 幂等去重吸收（isNew=false ⇒ 不推送），零副作用。
   * @returns {Promise<number|null>} 播种值；null ⇒ 未落账，下轮重试（绝不假装已初始化）
   * @private
   */
  async _seedHelperCursor(serial, kind) {
    if (!this._hasSerial(serial) || !this.helperQueries) return null;
    let value = null;
    const caps = this._compat().peek(this.canonicalId || null, serial);
    const statusVal = caps && caps.helper ? (kind === 'sms' ? caps.helper.smsMaxId : caps.helper.callMaxId) : null;
    if (Number.isSafeInteger(statusVal) && statusVal >= 0) {
      value = statusVal;
    } else {
      try {
        const fn = kind === 'sms' ? this.helperQueries.querySmsMax : this.helperQueries.queryCallsMax;
        if (typeof fn === 'function') {
          const max = await fn(serial);
          if (Number.isSafeInteger(max) && max >= 0) value = Math.max(0, max - 1);
        }
      } catch (e) {
        console.error(`[${this.label}] helper ${kind} 游标播种失败:`, e && e.message);
      }
    }
    if (value === null) return null;
    if (kind === 'sms') this.lastSmsId = value;
    else this.lastCallLogId = value;
    console.log(`[${this.label}] helper ${kind} 游标已播种为 ${value}`);
    return value;
  }

  /**
   * B2：短信实时增量经辅助 APK（A9 授权后的正路；历史 + 实时 + **发送的短信**全覆盖）。
   * 纪律（与 provider/通知栏两链对齐，不新发明语义）：
   *  - 首轮（游标 null）只播种不落行——历史全量归 syncManager，实时从 max 之后开始
   *    （provider 路径「lastSmsId 首轮只初始化」的同款语义）；
   *  - 查询失败 ⇒ 游标不推、**不转通知栏**（helper providerOk 时禁用 notif 回退，
   *    同一批短信两条链各写一份=重复呈现；下轮成功自动补齐，设备侧数据不会消失）；
   *  - 逐行 addSms（android_id='helper:'+_id，跨轮幂等）；接收行 ⇒ _afterNewSms 三连
   *    全跑；发送行 ⇒ 仅推送（forward/court=false，射程参数见 _afterNewSms——单源
   *    不另抄一份 push 代码）；
   *  - 整批落库全部成功才推游标（L-B P2-4 同纪律：addSms 抛错 ⇒ 不推，下轮重试，
   *    已入库行由去重吸收）；
   *  - 本轮有新行才 emit 'smsArrived' 一次（取最新一条，载荷形状与两链一致）。
   * @param {string|null} [serial] 本轮已解析的 active serial
   * @returns {Promise<boolean>} 本轮是否写入新短信
   */
  async checkSmsViaHelper(serial = this.currentSerial) {
    if (!this._hasSerial(serial)) return false;
    const q = this.helperQueries && this.helperQueries.querySms;
    if (typeof q !== 'function') return false;
    if (this.lastSmsId === null) {
      const seeded = await this._seedHelperCursor(serial, 'sms');
      if (seeded === null) console.log(`[${this.label}] helper 短信游标播种未成功，下轮再试`);
      return false; // 播种轮不落行不 emit（历史全量归 syncManager）
    }
    const since = Number(this.lastSmsId);
    if (!Number.isSafeInteger(since) || since < 0) {
      this.lastSmsId = null; // 脏游标 ⇒ 复位重播种，绝不带病推进
      return false;
    }
    let r = null;
    try {
      r = await q(serial, since);
    } catch (e) {
      console.error(`[${this.label}] helper 短信增量查询抛错:`, e && e.message);
    }
    if (!r || r.error) {
      console.error(`[${this.label}] helper 短信增量查询失败（${(r && r.error) || '无结果'}），游标保持在 ${this.lastSmsId}，下轮补齐`);
      return false;
    }
    let hadNew = false;
    let saveFailed = false;
    let newestNew = null;
    for (const row of r.rows || []) {
      if (!row || !row._id) continue; // 无 _id 脏行：不写无溯源行（与 syncManager helper 分支同纪律）
      try {
        const result = addSms({
          ...(this.canonicalWriteColumns() || {}),
          time: row.formatted_time || new Date().toISOString(),
          direction: row.direction || '未知',
          number: row.number || '未知',
          content: row.body || '',
          device_id: serial,
          android_id: 'helper:' + row._id,
        });
        this.lastSmsData = { number: row.number || '未知', content: row.body || '', isNew: result.isNew };
        if (result.isNew) {
          hadNew = true;
          newestNew = row;
          const isSent = row.direction === '发送';
          this._afterNewSms(serial, {
            id: result.id,
            number: row.number,
            content: row.body || '',
            displayTime: row.formatted_display_time,
            direction: row.direction,
            // B2：发送短信不跑转发规则/法院文书链（理由见 _afterNewSms 射程参数），推送照跑
            forward: !isSent,
            court: !isSent,
          });
        } else {
          console.log(`[${this.label}] helper SMS already exists (id=helper:${row._id}), skipping push/forward`);
        }
      } catch (error) {
        saveFailed = true;
        console.error(`[${this.label}] helper 短信落库失败 (id=${row._id}):`, error && error.message);
      }
    }
    // 整批成功才推游标（L-B P2-4 同纪律；失败行下轮重读由 helper: 去重吸收）
    if (!saveFailed && Number.isSafeInteger(r.maxId)) this.lastSmsId = r.maxId;
    if (hadNew && newestNew) {
      this.lastSmsData = { number: newestNew.number || '未知', content: newestNew.body || '', isNew: true };
      this.emit('smsArrived', this.lastSmsData);
      return true;
    }
    return false;
  }

  /**
   * B2：通话记录收尾增量经辅助 APK（方向/号码/时长全部为设备真实值，比 live: 兜底
   * 台账的墙钟估算准确——任务书「helper 成功则不写 live: 兜底，helper 失败才回退
   * live:/telecom 兜底链」）。
   *  - 游标 null ⇒ 先播种；播种失败 ⇒ 置 _lastCallHelperFailed 返回 false（本轮兜底）；
   *  - 查询 error ⇒ 置旗标返回 false（_finalizeLiveCall 第三触发证据成立 ⇒ live: 兜底）；
   *  - **查询成功但 0 行**（话单尚未落设备侧，provider 毫秒级滞后）⇒ 返回 true 且
   *    游标不动：不写 live:（避免与后到的 helper: 行组成双账——比晚一拍更差），
   *    下一通收尾 `_id > cursor` 自然补上；
   *  - 有行 ⇒ 逐行 addCall（android_id='helper:'+_id 跨轮幂等），lastCallData 取
   *    本轮最新行（真实方向/号码/时长），仅对**新行**经 _pushCallNotice 推送；
   *    整批成功才推游标。
   * ⚠ 偏离说明（任务书写 addCallsBatch）：addCallsBatch 无 newRecords/isNew 返回，
   * 撑不起「仅新行推送 + lastCallData.isNew」的与 provider 收尾路径对齐语义，
   * 故单通收尾用逐行 addCall；历史全量仍走 addCallsBatch（syncManager 域，无此需求）。
   * @param {string|null} serial 本轮已解析的 active serial
   * @returns {Promise<boolean>} 布尔口径与 fetchAndSaveCallLog 一致（true=采过/false=没采到）
   */
  async fetchAndSaveCallLogViaHelper(serial) {
    const q = this.helperQueries && this.helperQueries.queryCalls;
    if (typeof q !== 'function') return false;
    if (this.lastCallLogId === null) {
      const seeded = await this._seedHelperCursor(serial, 'calls');
      if (seeded === null) {
        this._lastCallHelperFailed = true;
        return false;
      }
    }
    const since = Number(this.lastCallLogId);
    if (!Number.isSafeInteger(since) || since < 0) {
      this.lastCallLogId = null;
      this._lastCallHelperFailed = true;
      return false;
    }
    let r = null;
    try {
      r = await q(serial, since);
    } catch (e) {
      console.error(`[${this.label}] helper 话单查询抛错:`, e && e.message);
    }
    if (!r || r.error) {
      this._lastCallHelperFailed = true;
      console.error(`[${this.label}] helper 话单查询失败（${(r && r.error) || '无结果'}），游标保持在 ${this.lastCallLogId}，本轮转兜底链`);
      return false;
    }
    const rows = (r.rows || []).filter((row) => row && row._id);
    if (rows.length === 0) {
      console.log(`[${this.label}] helper 话单暂无新行（_id > ${since} 为空），下一通收尾补齐`);
      return true;
    }
    let hadNew = false;
    let saveFailed = false;
    let newest = null;
    for (const row of rows) {
      try {
        const result = addCall({
          ...(this.canonicalWriteColumns() || {}),
          time: row.formatted_time || new Date().toISOString(),
          direction: row.direction || '未知',
          number: row.number || '未知',
          duration: row.formatted_duration || '0:00:00',
          device_id: serial,
          recording_file: null,
          android_id: 'helper:' + row._id,
        });
        this.lastCallData = {
          direction: row.direction || '未知',
          number: row.number || '未知',
          duration: row.formatted_duration || '0:00:00',
          // 通话录音挂账两字段（findCallIdNear）口径与 provider 链逐字一致
          time: row.formatted_time || new Date().toISOString(),
          android_id: 'helper:' + row._id,
          isNew: result.isNew,
        };
        if (result.isNew) {
          hadNew = true;
          newest = row;
        } else {
          console.log(`[${this.label}] helper call-log already exists (id=helper:${row._id}), skipping push`);
        }
      } catch (error) {
        saveFailed = true;
        console.error(`[${this.label}] helper 话单落库失败 (id=${row._id}):`, error && error.message);
      }
    }
    if (!saveFailed && Number.isSafeInteger(r.maxId)) this.lastCallLogId = r.maxId;
    if (hadNew && newest) {
      console.log(`[${this.label}] helper call-log saved (id=helper:${newest._id})`);
      this._pushCallNotice(serial, {
        direction: newest.direction,
        number: newest.number,
        duration: newest.formatted_duration,
        displayTime: newest.formatted_display_time,
      });
    }
    return true;
  }

  /**
   * B3（辅助 APK 授权后的存量清理，2026-11-13）：把 L-B 兜底链留下的重复合成行清掉。
   * 清理本体在 src/db/helperDedup.ts（纯 SQL、幂等、零 adb、不探测设备），本方法只做
   * **门禁与接线**，四道门缺一不跑：
   *  1. `helperQueries` 已接线 ⇒ 未接线（老部署/legacy 实例）压根不会有 `helper:` 行；
   *  2. 授权门走**唯一谓词** deviceCompat.historyReadViaHelper（判据在 applyHelperOverlay，
   *     蕴含 helper providerOk）——未装 / 装而未授权 / A13 系统通道本就可读的机器恒 false
   *     ⇒ 绝不调用清理（红线：不误删；本文件不重抄 providerOk/state 组合条件）；
   *  3. 该触发面在本进程内未跑过（闩在调用**前**置位：清理是一次性存量手术，
   *     失败也不在本进程重试，等下次进程启动/下次 helper 全量再来）；
   *  4. serial 可用（device_id 与写入侧同源；无通道连「本机」都定不下来 ⇒ 宁可不跑）。
   * 失败只 log，绝不影响同步与水位（调用点都在同步完成之后，返回值不参与判定）。
   *
   * 两个触发面（各记一闩，常态下**同一进程同一设备恰好只跑一次**）：
   *  - 'sync'  = syncAllHistory 里 helper 通道的历史跑完（权威行刚落地，主路径；
   *              手动「同步历史」与自动补同步共用这一处接线）；
   *  - 'attach'= 非同步路径的能力探测拿到快照（start 的 _kickCapabilityProbe / 轮询保鲜
   *              续探 / IPC getCapabilities，都是 waitMs===0）——覆盖「上一进程已导入过
   *              历史、本进程三类水位齐备不再全量」这个 sync 面永远不会发生的场景。
   *    ⚠ 带 waitMs 的取快照（即 syncAllHistory 自己那一次）**不触发 attach**：那时
   *    helper: 行还没导入，跑了是空跑，还会把 attach 闩提前吃掉。
   *
   * ⚠ 偏离说明（供裁决）：任务书写「调用 dedupeHelperFallbacks(serial)」，本接线对
   * **本机全部已知 transport serial** 各跑一次（active serial + device_transports 登记）。
   * 理由：notif:/live:/helper: 三链的 device_id 写的都是当时的 transport serial，
   * USB↔WiFi 切换后旧 serial 名下留着的重复行按单 serial 口径永远清不掉；
   * 「同一台设备」的口径本就由 canonicalId 收敛（listTransports 只取本机登记），
   * 不是跨设备清理。legacy 实例（无 canonicalId）仍只跑裸 serial 一路。
   *
   * @param {'attach'|'sync'} trigger 触发面（决定用哪一闩）
   * @param {import('./deviceCompat').DeviceCapabilities|null} caps 判定用能力快照
   * @param {string|null} [serial] 本轮 active transport serial（缺省读 currentSerial）
   * @returns {{smsDeleted:number,callsDeleted:number,fakeDeleted:number,
   *   referencesRepointed:number,fakeSkipped:number}|null} 未触发 ⇒ null
   * @private
   */
  _maybeDedupeHelperFallbacks(trigger, caps, serial = this.currentSerial) {
    if (this._helperFallbackDedupeDone[trigger] === true) return null;
    if (!this.helperQueries) return null;
    if (!historyReadViaHelper(caps, 'sms') && !historyReadViaHelper(caps, 'calls')) return null;
    if (!this._hasSerial(serial)) return null; // 无通道 ⇒ 连「本机」都定不下来，宁可不跑
    this._helperFallbackDedupeDone[trigger] = true;

    const targets = new Set([String(serial)]);
    if (this.canonicalId) {
      try {
        for (const row of this._syncStore().listTransports(this.canonicalId) || []) {
          const transport = row && row.transport_serial;
          if (this._hasSerial(transport)) targets.add(String(transport));
        }
      } catch (e) {
        // transport 登记读不到 ⇒ 只清 active serial 一路（少清≠乱清：绝不猜别的设备的行）
        console.error(`[${this.label}] 读取本机 transport 列表失败，仅清理当前 serial:`, e && e.message);
      }
    }

    const totals = { smsDeleted: 0, callsDeleted: 0, fakeDeleted: 0, referencesRepointed: 0, fakeSkipped: 0 };
    for (const deviceSerial of targets) {
      try {
        const r = dedupeHelperFallbacks(deviceSerial);
        if (!r) continue;
        totals.smsDeleted += r.smsDeleted;
        totals.callsDeleted += r.callsDeleted;
        totals.fakeDeleted += r.fakeDeleted;
        totals.referencesRepointed += r.referencesRepointed;
        totals.fakeSkipped += r.fakeSkipped;
      } catch (e) {
        console.error(
          `[${this.label}] 兜底重复行清理失败（${trigger}，device_id=${deviceSerial}；不影响同步，下次进程再试）:`,
          e && e.message,
        );
      }
    }
    console.log(
      `[${this.label}] 兜底重复行清理（${trigger}，${targets.size} 路 transport）：短信 ${totals.smsDeleted} 行、` +
        `通话 ${totals.callsDeleted} 行、假短信 ${totals.fakeDeleted} 行、引用改挂 ${totals.referencesRepointed} 处` +
        (totals.fakeSkipped > 0 ? `、假短信被文书/开庭引用未删 ${totals.fakeSkipped} 行` : ''),
    );
    return totals;
  }

  /**
   * B2：为 SyncManager 组装 helper 通道（**按类**启用；谓词唯一出处 historyReadViaHelper）。
   *  - 只有 helperQueries 已接线且快照该类判 supported+via='helper' 才放入对应查询键；
   *  - 一键都没有 ⇒ null（SyncManager 全走 provider 路径，现行行为逐字不变）；
   *  - mms 永远不带（B1 辅助 APK 无彩信通道，_queryExtra/日期游标语义不动）。
   * @param {import('./deviceCompat').DeviceCapabilities|null} caps
   * @returns {{querySms?: Function, queryCalls?: Function}|null}
   * @private
   */
  _helperSyncOptions(caps) {
    if (!this.helperQueries || !caps) return null;
    const out = {};
    if (historyReadViaHelper(caps, 'sms') && typeof this.helperQueries.querySms === 'function') {
      out.querySms = this.helperQueries.querySms;
    }
    if (historyReadViaHelper(caps, 'calls') && typeof this.helperQueries.queryCalls === 'function') {
      out.queryCalls = this.helperQueries.queryCalls;
    }
    return Object.keys(out).length > 0 ? out : null;
  }

  /**
   * Check MMS state via content query
   * @param {string|null} [serial] 本轮已解析的 active serial
   * @returns {Promise<boolean>} 本轮是否写入新彩信（= 活动）
   */
  async checkMmsState(serial = this.currentSerial) {
    // L-A：能力已判「彩信历史不可读」⇒ 彩信无通知栏回退通道，直接判无活动，
    // 不再每轮烧一条注定失败的 adb（unknown/supported 零变化）。
    if (this._capabilityUnsupported('mms')) return false;
    const cmd = this.buildContentQueryCommand('content://mms', '_id', "--sort 'date DESC'", serial);

    const { success, output } = await this.runShellCommand(cmd);

    if (success && output.includes('Row: 0')) {
      const match = output.match(/_id=(\d+)/);
      if (match) {
        const latestMmsId = match[1];
        if (this.lastMmsId === null) {
          this.lastMmsId = latestMmsId;
        } else if (latestMmsId !== this.lastMmsId) {
          console.log(`[${this.serial}] New MMS detected (id=${latestMmsId})`);

          // Fetch content, save to DB, push notifications, THEN advance cursor & emit.
          // T5c-0b P2-4（与 checkSmsState 的 fetchSuccess 口径对齐）：游标**不得早于**
          // fetch 成功推进。修复前这里先推 lastMmsId 再 await 且不读结果 ⇒ 无通道跳过
          // 时该彩信永远不再入库。fetchAndSaveMmsLog 只在「本轮无可用通道」时返回
          // false（解析/部分失败返回 true 防死循环），false ⇒ 游标原地不动，下轮补采。
          const fetched = await this.fetchAndSaveMmsLog(latestMmsId, serial);
          if (fetched === false) {
            console.log(
              `[${this.label}] 彩信 id=${latestMmsId} 本轮未采集（无可用通道），游标保持在 ${this.lastMmsId}，下轮补采`,
            );
            return false;
          }
          this.lastMmsId = latestMmsId;
          this.emit('mmsArrived', this.lastMmsData || {});
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Fetch MMS header info (subject, date, msg_box)
   * serial 默认参数保持 legacy 行为不变；fetchAndSaveMmsLog 会显式传入同一 serial。
   */
  async queryMmsHeader(mmsId, serial = this.currentSerial) {
    const cmd = this.buildContentQueryCommand('content://mms', '_id:sub:date:msg_box', `--where '_id=${mmsId}'`, serial);
    return await this.runShellCommand(cmd);
  }

  /**
   * Fetch MMS address (sender/receiver)
   */
  async queryMmsAddr(mmsId, serial = this.currentSerial) {
    const cmd = this.buildContentQueryCommand(`content://mms/${mmsId}/addr`, '', '', serial);
    return await this.runShellCommand(cmd);
  }

  /**
   * Fetch MMS parts (text, attachments)
   */
  async queryMmsParts(mmsId, serial = this.currentSerial) {
    const cmd = this.buildContentQueryCommand('content://mms/part', '_id:mid:ct:text:_data:fn', `--where 'mid=${mmsId}'`, serial);
    return await this.runShellCommand(cmd);
  }

  /**
   * Parse MMS header output from content query
   * Returns { date, subject, msg_box } or null
   */
  parseMmsHeader(output) {
    for (const line of output.split('\n')) {
      if (line.startsWith('Row: 0')) {
        const data = {};
        const parts = line.replace('Row: 0 ', '').split(', ');
        for (const p of parts) {
          const eqIdx = p.indexOf('=');
          if (eqIdx > 0) {
            data[p.slice(0, eqIdx).trim()] = p.slice(eqIdx + 1).trim();
          }
        }
        // Parse timestamp (milliseconds)
        let formattedTime = '';
        if (data.date) {
          const ts = parseInt(data.date, 10);
          if (!isNaN(ts)) {
            formattedTime = new Date(ts).toISOString();
          }
        }
        return {
          date: formattedTime,
          subject: data.sub || '',
          msg_box: parseInt(data.msg_box, 10) || 1,
        };
      }
    }
    return null;
  }

  /**
   * Parse MMS address output from content query
   * type=137 = FROM, type=151 = TO
   * Returns { number, direction } or null
   */
  parseMmsAddr(output) {
    for (const line of output.split('\n')) {
      if (line.includes('address=')) {
        const addrMatch = line.match(/address=(\S+)/);
        const typeMatch = line.match(/type=(\d+)/);
        if (addrMatch) {
          const number = addrMatch[1].replace(/,/g, '');
          const addrType = typeMatch ? parseInt(typeMatch[1], 10) : 137;
          return {
            number,
            direction: addrType === 151 ? '发送' : '接收',
          };
        }
      }
    }
    return null;
  }

  /**
   * Parse MMS parts output from content query
   * Returns { textContent: string, attachments: Array }
   */
  parseMmsParts(output) {
    let textContent = '';
    const attachments = [];

    for (const line of output.split('\n')) {
      if (!line.startsWith('Row:')) continue;

      const data = {};
      const parts = line.replace(/^Row: \d+ /, '').split(', ');
      for (const p of parts) {
        const eqIdx = p.indexOf('=');
        if (eqIdx > 0) {
          data[p.slice(0, eqIdx).trim()] = p.slice(eqIdx + 1).trim();
        }
      }

      const ct = (data.ct || '').toLowerCase();

      // text/plain → read text column
      if (ct === 'text/plain' || ct === 'text/html') {
        if (data.text && data.text !== 'null') {
          if (textContent) textContent += '\n';
          textContent += data.text;
        }
        continue;
      }

      // application/smil → skip layout descriptor
      if (ct === 'application/smil') {
        continue;
      }

      // Any other content type → attachment (image, video, audio, etc.)
      const partId = data._id || '';
      const _data = (data._data || '').trim();
      const fn = (data.fn || '').trim() || `part_${partId}`;
      attachments.push({
        partId,
        contentType: ct || 'application/octet-stream',
        filename: fn,
        _dataPath: _data !== 'null' && _data !== '' ? _data : null,
      });
    }

    return { textContent, attachments };
  }

  /**
   * Download an MMS attachment via content read
   * Returns { filepath, fileSize } or null
   */
  async downloadMmsAttachment(partId, contentType, filename) {
    const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_') || `part_${partId}`;
    const ext = this._extFromMime(contentType);
    const fileName = `${partId}_${safeName}${ext}`;

    const mmsDir = path.join(app.getPath('userData'), 'mms_attachments');
    if (!fs.existsSync(mmsDir)) {
      fs.mkdirSync(mmsDir, { recursive: true });
    }
    const destPath = path.join(mmsDir, fileName);

    try {
      // serial 在执行瞬间取 active；无通道（切换/全离线）则本轮跳过下载。
      // ⚠ T5c-0b P2-4 复核：这里**没有自愈**。游标已推进（彩信本体已入库），下轮
      // latestMmsId 不变 ⇒ 不会再进 fetchAndSaveMmsLog；即便再进来，addMms 返回
      // isNew=false 也会跳过附件。所以跳过即该附件文件永久缺档（mms_attachments 行
      // 保留 filepath=NULL），附件补下载需要后续单独任务显式做（T5c-2 候选）。
      // 口径与调用方一致：宁可少一个文件，也不发不带 -s 的裸 adb。
      const serial = this.currentSerial;
      if (!this._hasSerial(serial)) return null;
      // Use binary-safe exec-out to avoid UTF-8 encoding corruption
      const { success, data } = await runAdbExecOut(serial, [
        'content', 'read', '--uri', `content://mms/part/${partId}`,
      ]);
      if (!success || !data || data.length < 50) {
        console.log(`[${this.serial}] MMS attachment ${partId}: empty or failed, skipped`);
        return null;
      }
      fs.writeFileSync(destPath, data);
      const stats = fs.statSync(destPath);
      console.log(`[${this.serial}] MMS attachment saved: ${destPath} (${stats.size} bytes)`);
      return { filepath: destPath, fileSize: stats.size };
    } catch (e) {
      console.error(`[${this.serial}] Download MMS attachment ${partId} failed:`, e.message);
      return null;
    }
  }

  /**
   * Guess file extension from MIME type
   */
  _extFromMime(ct) {
    const map = {
      'image/jpeg': '.jpg',
      'image/png': '.png',
      'image/gif': '.gif',
      'image/webp': '.webp',
      'video/mp4': '.mp4',
      'video/3gpp': '.3gp',
      'audio/mp3': '.mp3',
      'audio/mpeg': '.mp3',
      'audio/ogg': '.ogg',
      'audio/amr': '.amr',
      'text/plain': '.txt',
      'text/html': '.html',
      'application/octet-stream': '.bin',
    };
    return map[ct] || '.bin';
  }

  /**
   * Fetch, save, push MMS log
   *
   * T5c-0 P2-3（T5c-1 起 checkCallState/checkSmsState 也透传本轮 serial，三条 fetch
   * 真正同口径）：serial **只解析一次**（poll 透传优先，缺省才读
   * currentSerial），无通道直接 return false；header/addr/parts 三条命令与写入
   * device_id 共用该 serial。修复前：
   * 入口不解析、queryMms* 各自取三次，中途翻 null 时命令退化成不带 -s 的裸 adb
   * （可能读到**另一台**设备的彩信），而 device_id 又 `?? this.serial` 回退到构造期
   * 死通道；addMms 带本机 physical_device_id 后会按 (physical,epoch,android_id)
   * 唯一索引把错误内容**占位固化**。
   *
   * T5c-0b P2-4：返回布尔，供 checkMmsState 决定游标推不推。
   *  - `false` **只**表示「本轮无可用通道 ⇒ 压根没采」，调用处回退游标下轮补采；
   *  - 查询/解析失败、写库异常、已存在（!isNew）一律 `true`：那些情况下彩信在设备
   *    侧并没有消失，重跑同一条只会再失败一次 ⇒ 不返回 false 以免死循环重采。
   *
   * @param {string} mmsId
   * @param {string|null} [serial] 本轮已解析的 active serial（poll→checkMmsState 透传，
   *   与探测命令同源）；缺省才在执行瞬间读 currentSerial（legacy 兼容）。
   */
  async fetchAndSaveMmsLog(mmsId, serial = this.currentSerial) {
    if (!this._hasSerial(serial)) {
      console.log(`[${this.label}] 当前无可用通道，跳过彩信 id=${mmsId} 的采集`);
      return false;
    }
    try {
      // Step 1: Query header (subject, date, msg_box)
      const headerRes = await this.queryMmsHeader(mmsId, serial);
      if (!headerRes.success) {
        console.log(`[${this.serial}] Failed to query MMS header for id=${mmsId}`);
        return true; // 采过但失败：算已处理，游标照常推进（防同一条死循环重采）
      }
      const header = this.parseMmsHeader(headerRes.output);
      if (!header) {
        console.log(`[${this.serial}] Could not parse MMS header for id=${mmsId}`);
        return true; // 同上
      }

      // Step 2: Query address (sender number)
      const addrRes = await this.queryMmsAddr(mmsId, serial);
      let number = '';
      let direction = '接收';
      if (addrRes.success) {
        const addr = this.parseMmsAddr(addrRes.output);
        if (addr) {
          number = addr.number;
          direction = addr.direction;
        }
      }

      // Step 3: Query parts (text content + attachments)
      const partsRes = await this.queryMmsParts(mmsId, serial);
      let textContent = '';
      const attachments = [];
      if (partsRes.success) {
        const parsed = this.parseMmsParts(partsRes.output);
        textContent = parsed.textContent;
        attachments.push(...parsed.attachments);
      }

      // Step 4: Save MMS to database
      // device_id 与三条 content query 命令同源（入口解析的 serial），不再回退构造期 this.serial；
      // canonical 两列（physical_device_id/identity_epoch）仅 canonical 实例携带。
      const writeSerial = serial;
      const result = addMms({
        ...(this.canonicalWriteColumns() || {}),
        time: header.date || new Date().toISOString(),
        direction,
        number,
        subject: header.subject || '',
        content: textContent || '',
        attachment_count: attachments.length,
        device_id: writeSerial,
      });

      this.lastMmsData = {
        direction,
        number,
        subject: header.subject || '',
        content: textContent || '',
        attachmentCount: attachments.length,
        isNew: result.isNew,
      };

      if (!result.isNew) {
        console.log(`[${this.serial}] MMS already exists in DB, skipping`);
        return true; // 已在库中 ⇒ 采集成功
      }

      console.log(`[${this.serial}] MMS saved (id=${result.id}), ${attachments.length} attachments`);

      // Step 5: Save attachment metadata and download files (async, non-blocking)
      for (const att of attachments) {
        const attId = addMmsAttachment({
          mms_id: result.id,
          part_id: att.partId,
          content_type: att.contentType,
          filename: att.filename,
          filepath: null,
          file_size: 0,
        });
        // Download attachment in background
        this.downloadMmsAttachment(att.partId, att.contentType, att.filename)
          .then(fileInfo => {
            if (fileInfo) {
              updateMmsAttachmentFilepath(attId, fileInfo.filepath, fileInfo.fileSize);
            }
          })
          .catch(e => console.error(`[${this.serial}] MMS attachment download error:`, e.message));
      }

      // Step 6: Push notification
      // T5c-0b P2-7：展示口径与 addMms.device_id / forwardSmsViaRules 同源（本轮 serial），
      // 不再用构造期 this.serial（保活/切换后是死通道，日志会指向错误的 transport）。
      const pushDict = {
        // T11-D：展示文本走别名（resolveDeviceLabel null 时退 serial）；落库/匹配仍用 writeSerial。
        '设备': resolveDeviceLabel(writeSerial) || writeSerial,
        '方向': direction,
        '号码': number || '(未知)',
        '时间': header.date || new Date().toLocaleString(),
      };
      if (textContent) {
        pushDict['内容'] = textContent;
      }
      if (attachments.length > 0) {
        pushDict['附件'] = `${attachments.length} 个文件 (${attachments.map(a => a.contentType).join(', ')})`;
      }
      if (header.subject) {
        pushDict['主题'] = header.subject;
      }

      pushNotification('📷 彩信消息', pushDict)
        .catch(e => console.error(`[${this.serial}] Push MMS notification error:`, e.message));

      // Step 7: Forward via rules — only if we have a sender number
      // T5-sync-relax：文案构造收编到 syncIncrement.buildMmsForwardMessage（字符串逐字不变），
      // 历史同步的 MMS 增量走同一出口。
      if (number) {
        const fwdMsg = buildMmsForwardMessage({ number, textContent, attachmentCount: attachments.length });
        forwardSmsViaRules(writeSerial, number, fwdMsg)
          .then(results => {
            for (const r of results) {
              if (!r.success) {
                const errMsg = typeof r.data === 'object' ? JSON.stringify(r.data) : (r.message || String(r.data));
                console.error(`[${this.serial}] MMS forward rule ${r.ruleId} failed:`, errMsg);
              }
            }
          })
          .catch(e => console.error(`[${this.serial}] MMS forward error:`, e.message));
      }

      return true;
    } catch (error) {
      console.error(`[${this.serial}] Error saving MMS:`, error);
      // 写库/推送过程异常：内容已在设备侧处理过，返回 true（游标不回收，防死循环）
      return true;
    }
  }
  /**
   * Auto-sync historical data on first connection (no push notifications).
   *
   * T5c-1 canonical 实例：完成判定从 settings KV **迁到 device_sync_state**，并且
   * **逐 data_type 独立记位**（根治旧「一次全量一个键」的四个窗口）：
   *  - 只跑缺水位的那几类（三类全有 ⇒ 跳过并退膛）；旧 KV 作为**桥接证据**
   *    （该 canonical 名下任一 transport 曾整体完成 ⇒ 升级用户不会被重灌全量）；
   *  - 本轮查询失败的那类**不写位** ⇒ 下次恢复/重启只补失败类（phase 部分失败
   *    不再永久丢补）；
   *  - 本实例已有 SyncManager 在跑 ⇒ **静默保留上膛**（不退膛，也不走
   *    syncAllHistory 的「已在进行」报错分支）⇒ 手动全量结束后通道再恢复仍会补差；
   *    E4C（2026-11-16）：第二种让路——自动路停在自己的能力等待窗口里时用户点了
   *    「同步历史」，syncAllHistory 内部等完快照后读到 _manualSyncRequested ⇒ 静默
   *    return null（不构第二路、不弹错），此处 summary 为 null ⇒ written 空 ⇒
   *    按既有「未补齐」分支处理（armed/attempts 语义不变，绝不误退膛）；
   *  - 无效完成（早退/异常/仍有失败类）⇒ `_autoSyncAttempts < 3` 时重新上膛，
   *    等下一次 transport-restored 或进程重启，不无限重跑。
   *
   * 不变项：
   *  - serial 由调用方传入（poll 恢复分支传本轮已解析的 active serial），缺省才
   *    在本瞬间解析 currentSerial；无通道直接 return 且**不退膛**（T5c-0 P2-1）；
   *  - legacy 实例仍走 KV 'sync_completed_<serial>' 旧行为（仅完成判定收口到
   *    syncWatermark.ts：新增 queryFailed 的类不计入 Σ）。
   */
  async _maybeAutoSync(serial = this.currentSerial) {
    if (!this._hasSerial(serial)) {
      console.log(`[${this.label}] 当前无可用通道，跳过自动同步（保持上膛态）`);
      return;
    }

    if (!this.canonicalId) {
      await this._maybeAutoSyncLegacy(serial);
      return;
    }

    // 抢占（T5c-0b P2-1r）：本实例已有同步在跑（手动「同步历史」或上一轮未完的自动
    // 同步）⇒ 静默保留上膛，既不另开第二路全量，也不退膛。
    if (this.syncManager && this.syncManager.running) {
      console.log(`[${this.label}] 历史同步正在进行，保留上膛态（本轮不发起第二路）`);
      return;
    }

    // L-A：能力快照（有界等待 ≤CAPABILITY_SYNC_WAIT_MS；未接线时 caps=null，
    // 后续一切按现行路径走——红线：不改 A13 支持机行为）。
    let caps = null;
    if (this.capabilityProbe) {
      caps = await this._ensureCapabilities({ waitMs: CAPABILITY_SYNC_WAIT_MS, serial });
    }

    let requested;
    try {
      requested = missingSyncTypes(this._syncStore(), { getSetting }, this.canonicalId);
    } catch (e) {
      // 水位读失败（SQLITE_BUSY 等）⇒ 保守不发起全量、也不退膛：绝不把「读不到」
      // 当成「没同步过」去重灌一遍。
      console.error(`[${this.label}] 读取同步水位失败，本轮不发起全量（保持上膛态）:`, e && e.message);
      return;
    }

    // L-A：显式 unsupported 的类不再发起必败全量（unknown/supported 一律保持现状=fail-open）。
    let skippedByCapability = [];
    if (caps) {
      skippedByCapability = requested.filter(
        (type) => caps[CAPABILITY_KEY_FOR_SYNC_TYPE[type]]?.state === 'unsupported',
      );
      if (skippedByCapability.length > 0) {
        requested = requested.filter((type) => skippedByCapability.indexOf(type) === -1);
        console.log(
          `[${this.label}] 能力判定不支持，跳过缺水位类型 [${skippedByCapability.join(',')}]（不再自动重试；手动同步仍会如实呈现失败）`,
        );
      }
    }

    if (requested.length === 0) {
      if (skippedByCapability.length > 0) {
        // L-A 评审轮 P2（Jerry 疑点 8 裁决）：空集**仅由能力裁剪造成** ⇒ 保持上膛
        // （不 disarm）。旧写法退膛＝本会话永不再检查，能力以后翻案（如后装辅助 APK、
        // 重探拿到 supported）也不会自动恢复历史同步；保持上膛则每次 transport-restored
        // 都再走这条便宜路径（吃缓存快照，仍 unsupported 就仍跳过，零 adb 增量；
        // 进程重启本就重新上膛）。裁剪之外的情形（三类均有水位）退膛纪律不变。
        this._autoSyncArmed = true;
        console.log(
          `[${this.label}] 缺水位类型均不受本机支持，跳过自动同步（保持上膛：能力翻案后通道恢复即自动补同步；手动同步仍会如实呈现失败）`,
        );
        return;
      }
      this._autoSyncArmed = false;
      this._autoSyncAttempts = 0;
      console.log(`[${this.label}] 三类均有同步水位（含旧 KV 桥接证据），跳过全量并退膛`);
      return;
    }

    // 确认本轮有通道、水位确有缺口、且无并发同步 ⇒ 此刻（而非 poll 恢复分支）退膛。
    this._autoSyncArmed = false;
    this._autoSyncAttempts += 1;
    console.log(
      `[${this.label}] 缺水位 [${requested.join(',')}]，发起历史同步（本进程第 ${this._autoSyncAttempts} 次尝试）...`,
    );
    const summary = await this.syncAllHistory(serial, { types: requested });
    const written = this.recordSyncWatermark(summary, requested);
    if (written.length === requested.length) {
      this._autoSyncAttempts = 0;
      return;
    }
    const stillMissing = requested.filter((type) => !written.includes(type));
    console.log(
      `[${this.label}] 本轮已补齐 [${written.join(',') || '无'}]，仍缺 [${stillMissing.join(',')}]（下次恢复只补这些）`,
    );
    if (this._autoSyncAttempts < 3) {
      this._autoSyncArmed = true; // 重新上膛：等 transport-restored / 进程重启
    } else {
      console.error(
        `[${this.label}] 自动同步已尝试 ${this._autoSyncAttempts} 次仍未补齐，本进程不再重试（下次启动仍会补）`,
      );
    }
  }

  /* ==================== L-A：设备能力（老机型兼容） ==================== */

  /** 能力缓存实例（注入优先，缺省进程级共享单例——三消费点同机合流一次探测） */
  _compat() {
    return this.compatCache || getSharedCompatCache();
  }

  /**
   * 确保拿到本设备的能力快照。纪律：
   *  - `capabilityProbe` 未注入 ⇒ 立即 null，一切调用方走现行路径（零行为变化）；
   *  - 缓存命中零 adb；缺失时经共享缓存发起/合流一次探测（在途合并，多消费点共享）；
   *  - waitMs>0 时有界等待，超时先返回 null（unknown，fail-open），**探测本身继续
   *    完成并回填缓存**——水位去毒挂在全量 Promise 上，不因等待超时丢失；
   *  - 探测需要真实 transport serial：保活态（currentSerial=null）只能吃既有缓存。
   */
  async _ensureCapabilities({ refresh = false, waitMs = 0, serial = this.currentSerial } = {}) {
    if (!this.capabilityProbe) return null;
    let full;
    try {
      full = this._compat().get({
        target: this.canonicalId || null,
        serial: this._hasSerial(serial) ? serial : null,
        refresh,
        probe: (s) => Promise.resolve(this.capabilityProbe(s)),
      });
    } catch (e) {
      console.error(`[${this.label}] 能力缓存入口异常（按 unknown 继续）:`, e && e.message);
      return null;
    }
    // 全量链：拿到快照后做一次性「水位去毒」+ 复位探测闩（副作用不随等待超时丢失）
    const settled = Promise.resolve(full)
      .then((caps) => {
        if (caps) {
          this._capabilityResolved = true;
          this._repairUnsupportedWatermarks(caps);
          // B3（2026-11-13）：首次确认「该类确经辅助 APK 读取」（谓词蕴含 providerOk）⇒
          // 清一次 L-B 兜底链留下的重复行。上一进程已经导入过历史、本进程三类水位齐备
          // 不再跑全量时，只有这里能把重复行清掉。闩与判定都在方法内，未授权/未装恒不触发。
          // ⚠ 只在**非同步路径**的探测（waitMs===0：start 时的 _kickCapabilityProbe、
          // 轮询保鲜续探、IPC getCapabilities）上触发：syncAllHistory 自己带 waitMs>0
          // 取同一份快照，那时 helper: 行还没导入，跑一次是空跑，且会把 attach 闩吃掉；
          // 让位给同步完成后的 sync 面 ⇒ 每进程每设备恰好一次清理。
          if (!(waitMs > 0)) this._maybeDedupeHelperFallbacks('attach', caps, serial);
        }
        return caps;
      })
      .catch(() => null);
    if (!(waitMs > 0)) return settled;
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        resolve(null); // 超时按 unknown 先走；在途探测照常完成
      }, waitMs);
      settled.then((caps) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(caps);
      });
    });
  }

  /** 对外读取口（IPC device:capabilities / 测试）；refresh=true 丢弃缓存重探 */
  async getCapabilities({ refresh = false } = {}) {
    return this._ensureCapabilities({ refresh });
  }

  /**
   * 首个可用通道上触发一次探测（fire-and-forget）。闩只在**拿到快照**后置位：
   * 探测失败保持未定，下次通道恢复还会再试（unknown 不得永久化）。
   * 快照拿到**之后**的保鲜续探不走本闩——由 _maintainCapabilityProbe（评审轮 P2）承担。
   */
  _kickCapabilityProbe(serial = this.currentSerial) {
    if (!this.capabilityProbe || this._capabilityResolved) return;
    if (!this._hasSerial(serial)) return; // 无真实 serial 不发 adb（恢复分支会再调）
    this._ensureCapabilities({ serial }).catch(() => {});
  }

  /**
   * L-A 评审轮 P2：轮询热路径的缓存保鲜续探（_capabilityUnsupported peek 落空时调用）。
   *  - fire-and-forget：_ensureCapabilities 不带 waitMs，3s 轮询的返回绝不等 adb；
   *  - 冷却 CAPABILITY_REKICK_COOLDOWN_MS（60s）：探测持续失败（缓存恒空）时
   *    不演变成每 3s 一轮的 adb 风暴；
   *  - 在途合流双保险：hasInflight 先短路，缓存层 get 同键合流是第二道；
   *  - 无真实 serial（保活态）不发 adb，与 _kickCapabilityProbe 同纪律。
   * 效果：A9 静置 >10 分钟后抑制与直采闸不静默失效（拿到新快照即恢复）；
   * A13 支持机只是每 TTL 多一轮后台只读探测，行为面零变化（不 await、不发 adb 进热路径）。
   */
  _maintainCapabilityProbe() {
    if (!this.capabilityProbe) return;
    const serial = this.currentSerial;
    if (!this._hasSerial(serial)) return;
    if (this._compat().hasInflight(this.canonicalId || null, serial)) return;
    const nowMs = Date.now();
    if (nowMs - this._lastCapabilityKickAtMs < CAPABILITY_REKICK_COOLDOWN_MS) return;
    this._lastCapabilityKickAtMs = nowMs;
    this._ensureCapabilities({ serial }).catch(() => {});
  }

  /** 能力 ⇄ 同步类型映射：unsupported 的 data_type 名单（映射唯一出处见 deviceCompat） */
  _unsupportedHistoryTypes(caps) {
    const out = [];
    for (const type of SYNC_DATA_TYPES) {
      const item = caps[CAPABILITY_KEY_FOR_SYNC_TYPE[type]];
      if (item && item.state === 'unsupported') out.push(type);
    }
    return out;
  }

  /**
   * 水位去毒：能力判定 unsupported 且水位留着（历史污染的「0 条已同步」）⇒ 删行。
   * 判定与清除口径全在 syncWatermark.invalidateUnsupportedCompletion（唯一出处），
   * 这里只接线；失败只记日志，绝不打断能力流程或同步。
   */
  _repairUnsupportedWatermarks(caps) {
    if (!this.canonicalId || !caps) return;
    const unsupported = this._unsupportedHistoryTypes(caps);
    if (unsupported.length === 0) return;
    try {
      const reset = invalidateUnsupportedCompletion(this._syncStore(), this.canonicalId, unsupported);
      if (reset.length > 0) {
        console.log(
          `[${this.label}] 已清除被历史失败污染的「已同步」水位 [${reset.join(',')}]（能力判定本机不支持该类）`,
        );
      }
    } catch (e) {
      console.error(`[${this.label}] 水位去毒失败（不影响本轮）:`, e && e.message);
    }
  }

  /**
   * 轮询热路径同步窥视：该类是否被**显式判 unsupported**（值得跳过注定失败的实时查询）。
   *  - 无探测端口 / 无新鲜缓存 / unknown ⇒ false（fail-open，现行行为逐字保留）；
   *  - 绝不在 3s 轮询里 await 探测——热路径只吃缓存；
   *  - L-A 评审轮 P2：peek 落空（未探得或 TTL 过期）⇒ 顺带踢一次**后台**续探
   *    （_maintainCapabilityProbe：60s 冷却 + 在途合流 + 不阻塞本函数返回），
   *    否则闩 + 短 TTL 会让抑制在静置 10 分钟后静默失效。
   */
  _capabilityUnsupported(type) {
    if (!this.capabilityProbe) return false;
    const caps = this._compat().peek(
      this.canonicalId || null,
      this._hasSerial(this.currentSerial) ? this.currentSerial : null,
    );
    if (!caps) {
      this._maintainCapabilityProbe();
      return false;
    }
    const item = caps[CAPABILITY_KEY_FOR_SYNC_TYPE[type]];
    return !!item && item.state === 'unsupported';
  }

  /**
   * legacy 实例的自动同步：KV 'sync_completed_<serial>' 旧行为逐字保留
   * （完成判定本体已收口到 syncWatermark.ts，此处只转发）。
   * @private
   */
  async _maybeAutoSyncLegacy(serial) {
    // 确认本轮有可用通道、将实际发起同步 ⇒ 在此（而非 poll 恢复分支）退膛：
    // 之后再 null→恢复不重复跑全量。
    this._autoSyncArmed = false;
    const key = legacySyncKey(serial);
    const synced = getSetting(key, 'false');
    if (synced === 'true') {
      console.log(`[${this.label}] Already synced, skipping auto-sync`);
      return;
    }
    console.log(`[${this.label}] First-time connection, starting auto-sync...`);
    const summary = await this.syncAllHistory(serial);
    if (this._syncSummaryCompleted(summary)) {
      setSetting(key, 'true');
      return;
    }
    console.log(
      `[${this.label}] 本次同步未有效完成（取消/失败/早退/零行），不写完成键，下次连接仍会重试`,
    );
  }

  /** device_sync_state 端口（默认 deviceRepository 真库；单测注入假端口） */
  _syncStore() {
    return this.syncStateStore || DEFAULT_SYNC_STATE_STORE;
  }

  /**
   * T7a-sync-cursor：为 syncAllHistory 逐类读 date 水位（last_max_date）组装**只读**
   * cursors。「只进不退」合并语义的唯一出处是 deviceRepository.upsertSyncState，
   * 本方法只读不写；任一读异常 ⇒ 返回 undefined = SyncManager 全量兜底（= 本卡
   * 之前的旧行为，fail-open），绝不因水位读取失败阻断同步启动。
   * 游标的消费（≥0 整数才生效、重叠窗）同样不在这里，见 SyncManager._queryExtra。
   * @param {string[]} types 本轮要跑的 data_type
   * @returns {{[type: string]: number|null}|undefined}
   */
  _cursorsForSync(types) {
    if (!this.canonicalId) return undefined;
    const cursors = {};
    try {
      const store = this._syncStore();
      for (const type of types) {
        const value = store.getSyncState(this.canonicalId, type)?.last_max_date;
        cursors[type] = typeof value === 'number' ? value : null;
      }
    } catch (e) {
      console.error(`[${this.label}] 读 date 水位失败，本轮退回全量同步:`, e && e.message);
      return undefined;
    }
    return cursors;
  }

  /**
   * 本轮 summary → **逐 data_type 写 canonical 水位**（唯一写位出口）。
   * 自动路径（_maybeAutoSync）与手动路径（main.js 的 startSync）都调本方法，
   * 判定规则本体在 deviceIdentity/syncWatermark.ts（一处出处）。
   * legacy 实例（无 canonicalId）**不写位**——手动同步的旧行为不变。
   * @param {object|null} summary SyncManager.syncAll() 的 summary（null = 早退）
   * @param {string[]} [types] 本轮实际请求的类型；缺省三类全认
   * @returns {string[]} 实际写入 completed_at 的类型
   */
  recordSyncWatermark(summary, types) {
    if (!this.canonicalId) return [];
    try {
      return recordSyncCompletion(this._syncStore(), this.canonicalId, summary, types);
    } catch (e) {
      console.error(`[${this.label}] 写同步水位失败（下轮仍会补）:`, e && e.message);
      return [];
    }
  }

  /**
   * 历史同步「有效完成」判定（转发到唯一出处 syncWatermark.ts）。
   * summary 形状：`{ calls:{inserted,skipped,queryFailed}, sms:{…,pdfCount,queryFailed},
   * mms:{…,queryFailed} }`（未跑的阶段没有键），中途取消加 `cancelled:true`，
   * 抛异常加 `error:<message>`（仍 return summary，不 rethrow）。
   * Σ 只累加三类 phase 对象并**跳过 queryFailed 的类**（与写位同一谓词）。
   */
  _syncSummaryCompleted(summary) {
    return syncSummaryCompleted(summary);
  }

  /**
   * Trigger historical sync for this device (manual or auto).
   * Fires progress/completed/error events.
   *
   * T5c-1：canonical 实例给 SyncManager 传 **provider 对象**（每个阶段开始时
   * 才解析 active serial），legacy 实例依旧传冻结的裸 serial。
   *
   * @param {string|null} [serial] 同步入口用的 transport serial（恢复补同步时传入
   *   恢复后的 currentSerial）；缺省在执行瞬间解析 currentSerial，仍为空则拒绝
   *   同步（绝不 new SyncManager(null) 走裸 adb shell，P2-1 同一守卫）。
   * @param {{types?: string[]}} [options] types = 本轮只需补的 data_type（仅 canonical
   *   生效；legacy 永远三类全跑，旧行为不变）
   * @returns {Promise<object|null>} T5c-0 P2-2：成功返回 SyncManager.syncAll() 的
   *   summary（可能带 error/cancelled 字段，由调用方判定）；任一早退/异常返回
   *   null。调用处：_maybeAutoSync / main.js startSync 据此逐类写水位。
   */
  async syncAllHistory(serial = this.currentSerial, options = {}) {
    // E4C 调用来源约定（钉死，不新增 IPC/参数）：
    //   auto   = options.types 是数组——只有 _maybeAutoSync 会带着「缺水位类型清单」进来；
    //   manual = options.types 不是数组——runManualSync 与「同步历史」按钮的唯一形态
    //            （main.js manualSyncInternal → runManualSync → monitor.syncAllHistory()
    //            不带 options）。这条约定是本方法里 auto/manual 分叉的唯一依据。
    const isAuto = Array.isArray(options.types);
    if (!this._hasSerial(serial)) {
      console.log(`[${this.label}] 当前无可用通道，拒绝启动历史同步`);
      this.emit('syncError', '设备当前无可用通道，请在通道恢复后重试');
      return null;
    }
    // E4C 双路收敛第一闸（入口、同步段）：真已在 running ⇒
    //   manual ⇒ 既有「同步已在进行中」文案原样保留（前端弹框靠它收尾）；
    //   auto   ⇒ 静默 return null——自动路不该给用户弹错（_maybeAutoSync 自己那道
    //            running 检查已先挡过一轮，这里兜的是「检查完之后又有新一路起跑」的缝）。
    // 注意：E4A 的 _syncPreparing 已废除——它在能力等待窗口里把手动挡在门外是错的。
    if (this.syncManager && this.syncManager.running) {
      if (isAuto) {
        console.log(`[${this.label}] 检测到在途同步（自动路让路，不构第二路）`);
        return null;
      }
      console.log(`[${this.label}] Sync already in progress`);
      this.emit('syncError', '同步已在进行中');
      return null;
    }

    // B3：本轮是否真的把某类历史路由给了辅助 APK（兜底重复行清理接线的唯一判据）
    let helperChannel = null;
    let helperCaps = null;
    // E3A（2026-11-16）：本轮被能力判定显式剔除的类型（canonical 专属；透传进 summary）
    let skippedByCapability = [];
    if (this.canonicalId) {
      // E4C：手动进入即声明意图——等能力快照那段窗口里若有一路**自动**同步正停着，
      // 它醒来看到本旗标就会静默让路（见下方快照返回后的检查）。try/finally 覆盖
      // 全部出口：正常构造、空集早退、取快照/构造抛错、以及「自己是自动路、检测到
      // 手动意图后让路 return」那条——旗标都属于「这一次进入」，绝不残留成脏旗标。
      const declaredManualIntent = !isAuto;
      if (declaredManualIntent) this._manualSyncRequested = true;
      try {
        // T7a-sync-cursor：逐类读 date 水位组装 cursors（undefined = 全量，旧行为不变）；
        // _maybeAutoSync 走同一入口，补跑失败类时天然享受游标。
        const wantedTypes = Array.isArray(options.types) ? options.types : [...SYNC_DATA_TYPES];
        // E3A + B2：能力快照（有界等待 ≤CAPABILITY_SYNC_WAIT_MS；缓存命中零成本；
        // 超时按 unknown fail-open=不裁剪 + 全走 provider 现行路径，与 L-A 自动同步
        // 同纪律）。探测端口接线即取（helper 未接线也要拿快照做能力裁剪）；探测本身
        // 照常回填缓存。手动「同步历史」在能力探测完成前点击也能拿到正确路由/裁剪。
        // 变量名保留 B2 原样 capsForHelper（deviceCompatWiring「组装在位」守卫钉字面量；
        // E3A 起它同时兼任能力裁剪快照——同一份 _ensureCapabilities 结果两吃，不重探）。
        const capsForHelper = this.capabilityProbe
          ? await this._ensureCapabilities({ waitMs: CAPABILITY_SYNC_WAIT_MS, serial })
          : null;

        // E4C 双路收敛第二闸（快照返回后、构造前，同一段同步代码内）：
        //  ① 自动路先查手动意图——await 期间用户点了「同步历史」⇒ 静默 return null
        //     让位（不 emit syncError、不 new 第二路；上膛语义由 _maybeAutoSync 的
        //     armed 逻辑保留，通道下次恢复照样补同步）。手动意图旗标由 finally 清，
        //     它属于手动那一路的「这一次进入」；
        //  ② 再查 running——等快照期间另有一路（无论来源）真的跑起来了 ⇒
        //     auto 静默让路 / manual 走既有报错文案。两闸都在同一个同步段里，
        //     任何一路穿过它们到 new SyncManager 都是独占的（JS 单线程保证）。
        if (isAuto && this._manualSyncRequested) {
          console.log(`[${this.label}] 检测到手动同步意图，自动路静默让路（保持上膛，不构第二路）`);
          return null;
        }
        if (this.syncManager && this.syncManager.running) {
          if (isAuto) {
            console.log(`[${this.label}] 检测到在途同步（自动路让路，不构第二路）`);
            return null;
          }
          console.log(`[${this.label}] Sync already in progress`);
          this.emit('syncError', '同步已在进行中');
          return null;
        }

        // E3A：显式 unsupported 的 wanted 类剔除——不再发起注定失败的 content query
        // （老机型 mms 权限被拒的红色「未读取（系统限制）」即源于此）。判定唯一出处
        // = _unsupportedHistoryTypes（与自动同步裁剪/水位去毒同一谓词，不抄第二份）；
        // unknown/supported 一律 fail-open 不裁。
        const unsupported = capsForHelper ? this._unsupportedHistoryTypes(capsForHelper) : [];
        skippedByCapability = wantedTypes.filter((type) => unsupported.includes(type));
        const runnableTypes = skippedByCapability.length > 0
          ? wantedTypes.filter((type) => skippedByCapability.indexOf(type) === -1)
          : wantedTypes;
        if (skippedByCapability.length > 0) {
          console.log(
            `[${this.label}] 能力判定不支持，${isAuto ? '自动' : '手动'}同步跳过 [${skippedByCapability.join(',')}]（不发起注定失败的查询；如实记入 summary.skippedByCapability）`,
          );
        }
        if (runnableTypes.length === 0) {
          // E3A：三类全被剔除 ⇒ 不构造 SyncManager、不跑任何阶段、不发任何 content
          // query，直接以正常终态返回（事件链与返回值为同一对象）。skippedByCapability
          // 非 phase 对象 ⇒ 写水位唯一出口 recordSyncCompletion 只认三类 phase 键，
          // 天然不会把被剔除类写成 completed（零额外改动）。
          const summary = { skippedByCapability: [...skippedByCapability] };
          this.emit('syncCompleted', summary);
          return summary;
        }
        const helper = this._helperSyncOptions(capsForHelper);
        // B3：同一份判定抄给清理接线用（helperChannel 非 null ⇒ 本轮确经辅助 APK 拉历史；
        // 变量名保持 B2 原样，deviceCompatWiring 的「组装在位」守卫钉的是这两行字面量）
        helperCaps = capsForHelper;
        helperChannel = helper;
        // E4C 微闩：构造段边界标注（同步段、不跨 await、finally 必清；防任何未来
        // 改动在这一段里意外引入 await 而造成双构造，闩会让第二路在下一闸被拦）。
        this._syncConstructing = true;
        try {
          this.syncManager = new SyncManager({
            // 阶段开始时现取 active serial（通道切换后不会打到死 serial）
            getSerial: () => this.currentSerial,
            canonicalId: this.canonicalId,
            // epoch 取值走 canonicalWriteColumns（与实时写入同一口径/同一容错）
            epoch: () => this.canonicalWriteColumns()?.identity_epoch ?? 0,
            // E3A：有剔除 ⇒ 只传可跑类数组（SyncManager 只跑这些阶段）；无剔除 ⇒ 保持
            // 现状口径（caller 未给 types ⇒ null 全跑；caller 给了 ⇒ 原数组直传）。
            types: skippedByCapability.length > 0
              ? runnableTypes
              : (Array.isArray(options.types) ? options.types : null),
            cursors: this._cursorsForSync(runnableTypes),
            ...(helper ? { helper } : {}),
          });
        } finally {
          this._syncConstructing = false;
        }
      } finally {
        if (declaredManualIntent) this._manualSyncRequested = false;
      }
    } else {
      // legacy：裸 serial 冻结构造、无 canonical 水位 ⇒ 永远全量（旧行为不变）。
      // E3A 只覆盖 canonical（新 UI 按物理设备同步）；裸 serial 调试表保持现状。
      this.syncManager = new SyncManager(serial);
    }

    this.syncManager.on('progress', (data) => {
      this.emit('syncProgress', data);
    });

    this.syncManager.on('completed', (summary) => {
      // E3A：本轮有类型被能力判定剔除 ⇒ 同一 summary 对象补登 skippedByCapability
      //（syncCompleted 事件与 syncAllHistory 返回值天然同字段；SyncManager 只登记
      // 实际跑过的阶段，被剔除类在 summary 里永远没有 phase 键 ⇒ 写水位不会误写）。
      if (skippedByCapability.length > 0 && summary && typeof summary === 'object') {
        summary.skippedByCapability = [...skippedByCapability];
      }
      // E4A：未知窗口起跑（起跑时 caps=null）且快照现已就绪 ⇒ mms 的 queryFailed
      // 如实改判「能力跳过」（事件转发前转换，渲染层/写水位吃到的都是同一份对象）。
      this._postSyncConvertUnsupportedMms(summary, serial);
      console.log(`[${this.label}] Historical sync completed:`, summary);
      this.emit('syncCompleted', summary);
      this.syncManager = null;
    });

    this.syncManager.on('error', (message) => {
      console.error(`[${this.label}] Historical sync error:`, message);
      this.emit('syncError', message);
    });

    // T5-sync-relax：同步增量管线的文书到达事件并入实时同款链
    // （wireMonitorEvents 统一插 serial/canonicalId → 渲染层文书列表刷新/传票弹窗）。
    this.syncManager.on('courtDocsArrived', (data) => {
      this.emit('courtDocsArrived', data);
    });

    try {
      const summary = await this.syncManager.syncAll();
      // E3A：cancelled 早退路径 syncAll 不发 'completed'（事件面不变），但返回值
      // 仍是调用方写水位/落终态的唯一依据 ⇒ skippedByCapability 在这里兜底补登；
      // 正常路径与 completed 处理器补登同一对象，幂等无副作用。
      if (skippedByCapability.length > 0 && summary && typeof summary === 'object' && !summary.skippedByCapability) {
        summary.skippedByCapability = [...skippedByCapability];
      }
      // E4A：与 'completed' 处理器同一转换在返回路径再跑一次——覆盖 syncAll 不发
      // 'completed' 的分支（取消/error；mock SyncManager 也不发事件）。方法内幂等
      //（mms 已删/已并入 skipped 后第二趟恒不动作），两次调用语义不重叠。
      this._postSyncConvertUnsupportedMms(summary, serial);
      // B3（2026-11-13）：本轮历史确实经辅助 APK 入库 ⇒ 清掉此前 L-B 兜底链留下的
      // notif:/live: 重复行与 MIUI 假短信（一次性、幂等、纯本地 SQL，内部吞错只 log，
      // 绝不影响 summary 与水位写入）。自动补同步与手动「同步历史」都走本入口
      // ⇒ 一处接线覆盖两条路径（禁止在调用方各抄一份）。
      // 取消/部分失败也照跑：清理只认「与 helper 权威行配成对」的合成行，
      // 已入库多少就清多少，剩下的等下一次触发（幂等，不会多删）。
      if (helperChannel && summary) {
        this._maybeDedupeHelperFallbacks('sync', helperCaps, serial);
      }
      // 正常返回（含 summary.error / summary.cancelled 两种“不完整”形状）：
      // 透传给调用方判定，不在这里默默写成“已完成”。
      return summary || null;
    } catch (e) {
      console.error(`[${this.serial}] Sync exception:`, e.message);
      this.emit('syncError', e.message);
      this.syncManager = null;
      return null;
    }
  }

  /**
   * E4A（2026-11-16）：完成态兜底转换——未知窗口起跑的同步，跑完后能力快照
   * 已就绪且判 mmsHistory=unsupported ⇒ mms 那行 queryFailed 如实改判为
   * 「能力跳过」而非「查询失败」：
   *  - 同步起跑时 caps=null（探测比 CAPABILITY_SYNC_WAIT_MS 还慢/尚未回填）⇒
   *    mms 未被裁剪，provider 裸查询被 SecurityException 拒 ⇒ summary.mms
   *    .queryFailed=true 的红行；同步耗时给了探测完成窗口，此刻 peek 常已就绪；
   *  - 转换=同一 summary 对象上 delete mms 键 + 把 'mms' 并入 skippedByCapability
   *    （syncCompleted 事件转发前与 syncAll() 返回后各调一次 ⇒ 事件面与返回值
   *    同一对象同字段；mms 无 phase 键 ⇒ recordSyncCompletion 天然不写水位，
   *    也就终结「无水位 ⇒ 每次启动重跑 mms 全量 ⇒ 红行循环」的回路）；
   *  - **仅 mms**：E4A 任务书明确不转换 sms/calls——那时失败是诚实结果（helper
   *    通道可救的两类失败不该伪装成跳过）；caps 仍 null / mms 非 unsupported /
   *    mms 无 queryFailed ⇒ 一律不动作；
   *  - 幂等：mms 键已删或 'mms' 已在 skippedByCapability ⇒ 第二趟恒不动作；
   *    E3A 起跑即剔除的路径（skippedByCapability 已有 mms、summary 无 mms 键）
   *    经本方法是纯 no-op。
   * @param {object|null|undefined} summary SyncManager.syncAll() 的 summary
   * @param {string|null} serial 本轮同步入口的 transport serial（peek 键与探测同源）
   * @private
   */
  _postSyncConvertUnsupportedMms(summary, serial = this.currentSerial) {
    if (!this.canonicalId || !this.capabilityProbe) return;
    if (!summary || typeof summary !== 'object') return;
    const mms = summary.mms;
    if (!mms || typeof mms !== 'object' || mms.queryFailed !== true) return;
    const caps = this._compat().peek(
      this.canonicalId,
      this._hasSerial(serial) ? serial : null,
    );
    if (!caps || caps.mmsHistory?.state !== 'unsupported') return;
    delete summary.mms;
    const skipped = Array.isArray(summary.skippedByCapability)
      ? summary.skippedByCapability
      : (summary.skippedByCapability = []);
    if (!skipped.includes('mms')) skipped.push('mms');
    console.log(
      `[${this.label}] 完成态兜底转换：能力快照已就绪（mmsHistory=unsupported），` +
        `本轮 mms 查询失败如实改判为「能力跳过」（skippedByCapability 并入 mms，不写水位）`,
    );
  }

  /**
   * Cancel an in-progress historical sync.
   */
  cancelSync() {
    if (this.syncManager) {
      this.syncManager.cancel();
    }
  }

  /**
   * Parse call state from dumpsys telephony.registry output
   * Returns: 0=IDLE, 1=ACTIVE, 2=HOLDING, 3=DIALING, 4=ALERTING, 5=INCOMING, 6=WAITING, 7=DISCONNECTED, 8=DISCONNECTING
   */
  parseCallState(dumpOutput) {
    if (!dumpOutput) return -1;
    
    let maxState = 0;
    let found = false;
    
    for (const line of dumpOutput.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.startsWith('mCallState=') || trimmed.startsWith('mCallState ')) {
        found = true;
        try {
          const parts = trimmed.split('=');
          if (parts.length > 1) {
            const valStr = parts[1].split()[0];
            const val = parseInt(valStr, 10);
            if (!isNaN(val) && val > maxState) {
              maxState = val;
            }
          }
        } catch (e) {
          // Ignore parse errors
        }
      }
    }
    
    return found ? maxState : -1;
  }

  /**
   * Parse latest SMS ID from content query output
   */
  parseLatestSmsId(output) {
    for (const line of output.split('\n')) {
      if (line.startsWith('Row: 0')) {
        const parts = line.split('_id=');
        if (parts.length > 1) {
          return parts[1].split(',')[0].trim();
        }
      }
    }
    return null;
  }

  /**
   * Fetch and save call log from device
   *
   * T5c-0b 复审第 8 条：serial 改为**可由调用方透传**（checkCallState 传本轮
   * 已解析值），默认参数保留旧行为；返回值与 sms/mms 统一成布尔口径：
   * **false = 本轮根本没采到**（无通道 / 查询失败 / 解析失败），调用方据此
   * 可以保留重试；true = 采过（已写库或已存在），话单无需游标所以目前仅测试断言。
   * L-B 呼出修复副作用：查询失败且归类为 permission-denied 时置
   * `_lastCallLogPermissionDenied = true`（由 _finalizeLiveCall 收尾消费并复位）。
   * @param {string|null} [serial] 本轮已解析的 active serial
   * @returns {Promise<boolean>}
   */
  async fetchAndSaveCallLog(serial = this.currentSerial) {
    // T5b2 r1 P2-4：serial 在函数入口只取一次（本轮优先用传入值），命令串与
    // addCall 写入同源；无通道直接 return false，绝不写 device_id NULL 的溯源行
    //（与 downloadMmsAttachment 的守卫口径一致）。
    if (!this._hasSerial(serial)) return false;
    // B2（辅助 APK）：calls 判定经 helper 读取 ⇒ 收尾增量走 fetchAndSaveCallLogViaHelper
    // （真实方向/号码/时长；成功不写 live: 兜底，失败由旗标回退兜底链）。
    if (this._helperReads('calls')) {
      return await this.fetchAndSaveCallLogViaHelper(serial);
    }
    // L-A：能力已判「通话记录不可读」⇒ 跳过挂断后的必败 content query（dumpsys
    // telephony.registry 的状态检测不受影响，callStateChanged 事件照常发射；
    // 只是老机型本就取不到话单明细，不再每通电话白烧一次 adb 30s 超时预算）。
    if (this._capabilityUnsupported('calls')) return false;
    const cmd = this.buildContentQueryCommand(
      'content://call_log/calls', '_id:date:type:number:duration', "--sort 'date DESC'", serial,
    );

    const { success, output } = await this.runShellCommand(cmd);

    if (!success || !output || !output.includes('Row: 0')) {
      // L-B 呼出修复（任务书 §4 任务 2）：被系统**显式权限拒绝**是一等证据，记账
      // 供 _finalizeLiveCall 消费（能力缓存 unknown/过期时兜底链照样闭合）。
      // 归类谓词与通知栏回退同一出处（deviceCompat.classifyContentQueryFailure）；
      // provider-error/超时/无行等其它失败类不记（防与「稍后可重试拿到的真话单」重复）。
      if (classifyContentQueryFailure(output) === 'permission-denied') {
        this._lastCallLogPermissionDenied = true;
      }
      return false;
    }
    try {
      const logData = this.parseCallLog(output);
      if (!logData) return false; // 解析失败
      const result = addCall({
        ...(this.canonicalWriteColumns() || {}),
        time: logData.formatted_time || new Date().toISOString(),
        direction: logData.direction || '未知',
        number: logData.number || '未知',
        duration: logData.formatted_duration || '0:00:00',
        device_id: serial,
        recording_file: null,
        android_id: logData._id || null
      });

      this.lastCallData = {
        direction: logData.direction || '未知',
        number: logData.number || '未知',
        duration: logData.formatted_duration || '0:00:00',
        // 通话录音需要这两个字段把录音行挂到话单行上（findCallIdNear）：
        // time 必须与 addCall 写入 calls.time 的格式一致，android_id 是去重键的一部分。
        time: logData.formatted_time || new Date().toISOString(),
        android_id: logData._id || null,
        isNew: result.isNew,
      };

      if (result.isNew) {
        console.log(`[${this.serial}] Call log saved (id=${result.id})`);

        // Push notification for call（B2 起载荷唯一出处 = _pushCallNotice；口径逐字
        // 等价：设备标识与 addCall.device_id 同源（T5c-0b P2-7）、展示文本走别名
        // （T11-D，resolveDeviceLabel 返回 null 退回 serial）、时间传
        // formatted_display_time（缺省由单源兜底 new Date().toLocaleString()））
        this._pushCallNotice(serial, {
          direction: logData.direction,
          number: logData.number,
          duration: logData.formatted_duration,
          displayTime: logData.formatted_display_time,
        });
      } else {
        console.log(`[${this.serial}] Call log already exists, skipping push`);
      }
      return true;
    } catch (error) {
      console.error(`[${this.serial}] Error saving call log:`, error);
      return false;
    }
  }

  /**
   * Fetch and save SMS log from device
   *
   * T5c-0b 复审第 8 条：serial 可由调用方透传（checkSmsState 传本轮已解析值），
   * 默认参数保留旧行为。返回布尔口径与 fetchAndSaveMmsLog 的差异**有意保留**：
   *  - 短信侧 false = 「本轮未采到 ⇒ 游标不推，下轮重试」（含查询/解析/写库异常，
   *    短信在设备侧不会消失，重采同一条只多一次查询）；
   *  - 彩信侧 false **只**表示无通道（否则同一条会被反复重采而死循环）。
   * @param {string|null} [serial] 本轮已解析的 active serial
   * @returns {Promise<boolean>}
   */
  async fetchAndSaveSmsLog(serial = this.currentSerial) {
    // T5b2 r1 P2-4：serial 在函数入口只取一次（本轮优先用传入值），命令串与 addSms
    // 写入/转发同源；无通道直接返回 false（checkSmsState 会保留下轮重试），绝不写
    // device_id NULL 的溯源行（与 downloadMmsAttachment 的守卫口径一致）。
    if (!this._hasSerial(serial)) return false;
    const cmd = this.buildContentQueryCommand(
      'content://sms', SMS_CONTENT_QUERY_PROJECTION, "--sort 'date DESC'", serial,
    );

    const { success, output } = await this.runShellCommand(cmd);

    if (success && output.includes('Row: 0')) {
      try {
        const logData = this.parseSmsLog(output);
        if (logData) {
          const result = addSms({
            ...(this.canonicalWriteColumns() || {}),
            time: logData.formatted_time || new Date().toISOString(),
            direction: logData.direction || '未知',
            number: logData.number || '未知',
            content: logData.body || '',
            device_id: serial,
            android_id: logData._id || null
          });

          this.lastSmsData = {
            number: logData.number || '未知',
            content: logData.body || '',
            isNew: result.isNew,
          };

          if (result.isNew) {
            console.log(`[${this.serial}] SMS log saved (id=${result.id})`);

            // Push + Forward + Court 三连动作唯一出处 = _afterNewSms（L-B 评审轮 P1-3）。
            // 参数口径（与收编前逐项等价）：设备标识与 addSms.device_id 同源（T5c-0b
            // P2-7）；展示走别名（T11-D）；时间传 formatted_display_time，缺省由 helper
            // 兜底 new Date().toLocaleString()；方向沿用 logData.direction（helper 内
            // `|| '未知'`）；号码/正文传原值，helper 统一「未知」呈现与 forward 归一。
            this._afterNewSms(serial, {
              id: result.id,
              number: logData.number,
              content: logData.body || '',
              displayTime: logData.formatted_display_time,
              direction: logData.direction,
            });
          } else {
            console.log(`[${this.serial}] SMS already exists, skipping push/forward`);
          }

          return true; // Successfully fetched and parsed SMS data
        }
      } catch (error) {
        console.error(`[${this.serial}] Error saving SMS log:`, error);
      }
    }
    return false; // Failed to fetch or parse SMS
  }

  /**
   * Process court document links found in SMS content.
   * Downloads PDFs, records in DB, sends notifications.
   * @param {number} smsId - SMS database record ID
   * @param {string} smsContent - SMS text content
   * @param {string} serial - Device serial number
   */
  async processCourtLinks(smsId, smsContent, serial, meta) {
    // Delegated to the shared pipeline so the iOS backup importer uses
    // identical court-link handling (download / record / notify / subpoena).
    const { processSmsCourtLinks } = await import('./courtPdfDownloader.js');
    // 2026-12-01 签收回执卡：Android 实时链传 receipt:true + 主进程注入的号码解析器。
    // 设备监控实例触发的法院链均为实时新短信（同步/iOS/手动测试下载不经本方法）。
    // P1-1（2026-12-01 收口）：provider 链（content://sms）不区分方向，发送方向的短信
    // （含转发的历史法院短信）也会进法院链；此处只关闭**自动签收**——下载行为保持
    // 不变（该对齐另记 P2），避免替用户签收历史批次。
    return processSmsCourtLinks(
      smsId,
      smsContent,
      serial,
      (evt) => this.emit('courtDocsArrived', evt),
      {
        receipt: meta?.source === 'live' && meta?.direction !== '发送',
        resolveReceiptPhones: this.resolveReceiptPhones
          ? () => this.resolveReceiptPhones(serial)
          : undefined,
      },
    );
  }

  /**
   * Parse call log from content query output
   */
  parseCallLog(output) {
    for (const line of output.split('\n')) {
      if (line.startsWith('Row: 0')) {
        const dataStr = line.replace('Row: 0 ', '');
        const parts = dataStr.split(',');
        const logData = {};
        
        for (const part of parts) {
          if (part.includes('=')) {
            const [k, v] = part.split('=', 2);
            logData[k.trim()] = v.trim();
          }
        }
        
        // Format time
        if (logData.date) {
          const timestamp = parseInt(logData.date, 10);
          if (!isNaN(timestamp)) {
            const date = new Date(timestamp);
            logData.formatted_time = date.toISOString();
            // Local time for push notification display (fixes UTC+8 timezone offset)
            logData.formatted_display_time = date.toLocaleString('zh-CN');
          }
        }
        
        // Format direction
        if (logData.type) {
          const typeMap = { '1': '呼入', '2': '呼出', '3': '未接', '5': '拒接' };
          logData.direction = typeMap[logData.type] || `其他(${logData.type})`;
        }
        
        // Format duration
        if (logData.duration) {
          const durSeconds = parseInt(logData.duration, 10);
          if (!isNaN(durSeconds)) {
            const m = Math.floor(durSeconds / 60);
            const s = durSeconds % 60;
            const h = Math.floor(m / 60);
            const min = m % 60;
            logData.formatted_duration = `${h}:${min.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
          }
        }
        
        return logData;
      }
    }
    return null;
  }

  /**
   * Parse SMS log from content query output
   *
   * 2026-11-27 长短信：解析下沉到 smsContentQuery（唯一出处），本方法只做
   * 「取首个块 + 旧字段形/时间/方向格式化」的薄映射。旧实现按 \n 逐行切，
   * body 含真实换行时只取首句；现按行首 `Row: N ` 分块，多行正文完整保留。
   * 返回形状保持不变（fetchAndSaveSmsLog 依赖 date/number/body/_id/
   * formatted_time/formatted_display_time）。
   *
   * 复审 P2：date/type/address 齐全但**缺 body= 字段**时返回 null（旧正则整体
   * 不匹配语义）——绝不能写空正文后被 android_id 去重锁死，交给下轮重试。
   * （`body=` 空值与缺字段不同：hasBody=true，仍按 '' 返回。）
   */
  parseSmsLog(output) {
    const rows = parseSmsContentQuery(output);
    if (rows.length === 0) return null;
    const row = rows[0];
    // 兼容旧口径：date/type/address 任一字段缺失时旧正则整体不匹配 ⇒ 返回 null。
    if (row.date === null || row.type === null || row.address === null) return null;
    // 缺 body 字段 ⇒ 下轮重试（不落空正文）。
    if (!row.hasBody) return null;

    const logData = {
      _id: row._id,
      date: row.date,
      type: row.type,
      number: row.address,
      body: row.body
    };

    // Format time
    const timestamp = parseInt(logData.date, 10);
    if (!isNaN(timestamp)) {
      const date = new Date(timestamp);
      logData.formatted_time = date.toISOString();
      // Local time for push notification display (fixes UTC+8 timezone offset)
      logData.formatted_display_time = date.toLocaleString('zh-CN');
    }

    // Format direction
    const typeMap = { '1': '接收', '2': '发送' };
    logData.direction = typeMap[logData.type] || `其他(${logData.type})`;

    return logData;
  }
}

/**
 * Device Monitor Manager - Manages multiple device monitors
 *
 * T5b2：两类实例分账：
 *  - legacy 裸 serial 实例（startDevice，供原始调试表格）→ this.monitors(serial→m)；
 *  - canonical 物理设备实例（startPhysicalDevice，同机永远一个）→
 *    this.physicalMonitors(canonicalId→m)，无通道时实例自暂停保活，
 *    绝不在此为其创建第二个实例。
 *
 * 事件签名（**追加末参，不破坏既有监听者**）：所有转发事件原有参数顺序不变，
 * 仅在末尾追加 canonicalId（legacy 实例追加 null）；保活事件新名
 * 'transportUnavailable'/'transportRestored'，载荷 {canonicalId, serial}。
 */
class DeviceMonitorManager extends EventEmitter {
  constructor() {
    super();
    /** @type {Map<string, DeviceMonitor>} legacy serial -> monitor */
    this.monitors = new Map();
    /** @type {Map<string, DeviceMonitor>} canonicalId -> physical monitor */
    this.physicalMonitors = new Map();
  }

  /**
   * Get a specific monitor by serial（legacy 表；canonical 实例按 serial 兜底命中）
   */
  getMonitor(serial) {
    const legacy = this.monitors.get(serial);
    if (legacy) return legacy;
    for (const monitor of this.physicalMonitors.values()) {
      if (monitor.currentSerial === serial) return monitor;
    }
    return null;
  }

  /** 按 canonicalId 取物理设备监控实例 */
  getPhysicalMonitor(canonicalId) {
    return this.physicalMonitors.get(canonicalId) || null;
  }

  /**
   * Start monitoring a physical device (canonical). 同 canonicalId 已存在实例则
   * 复用（绝不新建第二个），只更新它的 provider 引用（active serial 解析器/epoch）。
   */
  startPhysicalDevice(options) {
    const canonicalId = options && options.canonicalId ? String(options.canonicalId) : '';
    if (!canonicalId) throw new Error('startPhysicalDevice: canonicalId 不能为空');

    const existing = this.physicalMonitors.get(canonicalId);
    if (existing) {
      if (typeof options.getActiveTransportSerial === 'function') {
        existing.getActiveTransportSerial = options.getActiveTransportSerial;
      }
      if (typeof options.getEpoch === 'function') {
        existing.getEpoch = options.getEpoch;
      }
      if (options.activeTransportSerial !== undefined) {
        existing.serial = options.activeTransportSerial ?? existing.serial;
      }
      // L-A：重复 start 也刷新探测端口（main.js 每次 monitorStart 都带同一包装，
      // 幂等；未带 ⇒ 保持既有端口，不退化）。
      if (typeof options.capabilityProbe === 'function') {
        existing.capabilityProbe = options.capabilityProbe;
      }
      // 2026-12-01 签收回执卡（v2/A2 复数）：重复 start 也刷新号码解析端口（幂等）。
      if (typeof options.resolveReceiptPhones === 'function') {
        existing.resolveReceiptPhones = options.resolveReceiptPhones;
      }
      // B2：helper 读取端口同样重复刷新（main.js 每次带同一组装，幂等）
      if (options.helperQueries && typeof options.helperQueries === 'object') {
        existing.helperQueries = options.helperQueries;
      }
      console.log(`[${canonicalId}] Physical monitor already running, providers refreshed`);
      return existing;
    }

    const monitor = new DeviceMonitor({
      canonicalId,
      initialTransportSerial: options.activeTransportSerial ?? null,
      getActiveTransportSerial: options.getActiveTransportSerial,
      getEpoch: options.getEpoch,
      capabilityProbe: options.capabilityProbe,
      helperQueries: options.helperQueries,
      // 2026-12-01 法院签收回执卡（v2/A2 复数）：本机号码候选端口（主进程注入）
      resolveReceiptPhones: options.resolveReceiptPhones,
    });
    this.wireMonitorEvents(monitor, canonicalId);
    this.physicalMonitors.set(canonicalId, monitor);
    monitor.start();
    console.log(`[${canonicalId}] Physical monitor started (initial transport: ${options.activeTransportSerial ?? 'none'})`);
    return monitor;
  }

  /** 停并删物理设备实例 */
  stopPhysicalDevice(canonicalId) {
    const monitor = this.physicalMonitors.get(canonicalId);
    if (monitor) {
      monitor.stop();
      this.physicalMonitors.delete(canonicalId);
      console.log(`[${canonicalId}] Physical monitor stopped`);
    }
  }

  /**
   * 挂上事件转发。末参追加 canonicalId（调用方传入 id；legacy 传 null），
   * 既有监听者按原参数位置读取，不受影响。
   * @private
   */
  wireMonitorEvents(monitor, canonicalId) {
    // serial 转发值取 monitor 执行瞬间的 currentSerial，不能闭包旧 serial
    //（canonical 实例会随通道切换；保活态可能为 null）。
    // DeviceMonitor 的实例事件签名是 (state, callData)，而 manager 对外（main.js
    // 既有监听者）的位置约定是 (state, serial, callData)：转发时把 serial 插在
    // 第 2 参、callData 第 3 参，末尾追加 canonicalId（旧监听者多读一个末参无影响）。
    monitor.on('callStateChanged', (state, callData) => {
      this.emit('callStateChanged', state, monitor.currentSerial, callData, canonicalId);
    });

    monitor.on('smsArrived', (smsData) => {
      this.emit('smsArrived', monitor.currentSerial, smsData, canonicalId);
    });

    monitor.on('mmsArrived', (data) => {
      this.emit('mmsArrived', monitor.currentSerial, data, canonicalId);
    });

    monitor.on('courtDocsArrived', (data) => {
      this.emit('courtDocsArrived', monitor.currentSerial, data, canonicalId);
    });

    monitor.on('error', (error) => {
      // 保活态下 currentSerial 为 null：deviceError 仅代表“通道在但设备卡”
      // 的真异常，此时 serial 必定非 null（monitor 内逻辑保证）。
      this.emit('deviceError', monitor.currentSerial, error, canonicalId);
    });

    // Sync events forwarding
    monitor.on('syncProgress', (data) => {
      this.emit('syncProgress', monitor.currentSerial, data, canonicalId);
    });

    monitor.on('syncCompleted', (summary) => {
      this.emit('syncCompleted', monitor.currentSerial, summary, canonicalId);
    });

    monitor.on('syncError', (message) => {
      this.emit('syncError', monitor.currentSerial, message, canonicalId);
    });

    // T5b2 保活状态机事件（仅 canonical 实例会发；载荷已含 canonicalId）
    monitor.on('transport-unavailable', (meta) => {
      this.emit('transportUnavailable', meta);
    });
    monitor.on('transport-restored', (meta) => {
      this.emit('transportRestored', meta);
    });
  }

  /**
   * Start monitoring a device (legacy 裸 serial，供原始调试表格)
   * @param {string} serial
   * @param {{ resolveReceiptPhones?: (serial: string) => string[]|Promise<string[]> }} [options]
   */
  startDevice(serial, options = {}) {
    if (this.monitors.has(serial)) {
      console.log(`[${serial}] Already monitoring`);
      return;
    }

    const monitor = new DeviceMonitor(serial);
    if (typeof options.resolveReceiptPhones === 'function') {
      monitor.resolveReceiptPhones = options.resolveReceiptPhones;
    }
    this.wireMonitorEvents(monitor, null);

    this.monitors.set(serial, monitor);
    monitor.start();

    console.log(`[${serial}] Monitor started`);
  }

  /**
   * Stop monitoring a device（legacy 语义）。若该 serial 恰好是某个 canonical
   * 实例的当前 active serial，则按“停物理设备”处理——否则 serial 键上根本没
   * 有实例，会出现“停不掉”的假象。
   */
  stopDevice(serial) {
    const monitor = this.monitors.get(serial);
    if (monitor) {
      monitor.stop();
      this.monitors.delete(serial);
      console.log(`[${serial}] Monitor stopped`);
      return;
    }
    for (const [canonicalId, physical] of this.physicalMonitors) {
      if (physical.currentSerial === serial) {
        this.stopPhysicalDevice(canonicalId);
        return;
      }
    }
  }

  /**
   * Stop all monitors（legacy + physical）
   */
  stopAll() {
    for (const [serial, monitor] of this.monitors) {
      monitor.stop();
      console.log(`[${serial}] Monitor stopped`);
    }
    this.monitors.clear();
    for (const [canonicalId, monitor] of this.physicalMonitors) {
      monitor.stop();
      console.log(`[${canonicalId}] Physical monitor stopped`);
    }
    this.physicalMonitors.clear();
  }

  /**
   * 仅 legacy 裸 serial 监控列表（僵尸回收判定只应看这一类；canonical 实例
   * 无通道时自暂停保活，绝不参与 stop 回收）。
   */
  getLegacyMonitoredSerials() {
    return Array.from(this.monitors.keys());
  }

  /**
   * legacy 兼容：返回监控中的 serial 标识集。
   * canonical 物理设备以其**当前 active serial**（保活态为 null，跳过）入列，
   * 让旧 getMonitoredDevices IPC / 监控灯的 serial 口径继续可用。
   */
  getMonitoredDevices() {
    const serials = Array.from(this.monitors.keys());
    for (const monitor of this.physicalMonitors.values()) {
      const serial = monitor.currentSerial;
      if (serial) serials.push(serial);
    }
    return serials;
  }

  /**
   * canonical 形态监控列表（监控灯按物理设备工作）。
   * available = 执行瞬间能否解析出 active transport serial：保活态
   * （物理机全离线）为 false；ping 连续失败的短暂异常态通道仍在，计 true。
   * 不直接读 transportState：保活态下 active 突然非 null 但 ping 未恢复时
   * transportState 仍是 'unavailable'，而监控灯口径应以“通道是否回来”为准。
   *
   * T5c-0b P2-5：口径用 monitor._hasSerial（null/undefined/'' 均算无通道），而不是
   * `!= null`：provider 返回空串时旧写法计 available=true，与 poll 的保活判定不一致。
   * 谓词只在 DeviceMonitor 上（“无可用通道”的唯一出处），manager 转发不重写。
   */
  getMonitoredPhysicalDevices() {
    return Array.from(this.physicalMonitors.entries()).map(([canonicalId, monitor]) => ({
      canonicalId,
      available: monitor._hasSerial(monitor.currentSerial),
    }));
  }

  /**
   * Check if a device is being monitored（serial 或 canonicalId 命中即可）
   */
  isMonitoring(serialOrCanonicalId) {
    if (this.monitors.has(serialOrCanonicalId)) return true;
    if (this.physicalMonitors.has(serialOrCanonicalId)) return true;
    for (const monitor of this.physicalMonitors.values()) {
      if (monitor.currentSerial === serialOrCanonicalId) return true;
    }
    return false;
  }

  /**
   * T2-adb-rescan 守卫：任一设备（legacy 或 canonical 实例）的 syncAllHistory
   * 是否进行中。口径 = deviceMonitor.d.ts 约定「主进程只读 syncManager.running」；
   * 历史同步重启 adb server 会打断 Content Provider 游标，rescan 前必须问过它。
   */
  isAnySyncRunning() {
    for (const monitor of this.monitors.values()) {
      if (monitor.syncManager && monitor.syncManager.running) return true;
    }
    for (const monitor of this.physicalMonitors.values()) {
      if (monitor.syncManager && monitor.syncManager.running) return true;
    }
    return false;
  }
}

export { DeviceMonitor, DeviceMonitorManager };
