/**
 * src/deviceMonitor.js 已核对的导出子集类型声明（T5b2）。
 *
 * deviceMonitor.js 是历史 .js 模块（不在 tsconfig.include 内，不被 tsc 直接检查）。
 * 本文件只声明 T5b2 单测与主进程接线实际用到的导出形状：
 *  - DeviceMonitor：legacy `new DeviceMonitor(serial)` 与 canonical options 两种构造；
 *  - DeviceMonitorManager：legacy serial 实例 + canonical 物理设备实例分账。
 *
 * 其余成员维持无类型的 JS 使用面；等该模块整体收编为 TS 时删除本文件。
 */

// T5b2 r1：显式 import 后本文件成为标准模块，避免不同 TS 版本把文件内对
// EventEmitter 的全局（UMD 模块）引用报成隐式 any / 模块外引用错误。
import { EventEmitter } from 'node:events';

/** syncManager.syncAll() 的 summary 形状（本卡只读判定，不改 syncManager.js） */
export interface SyncSummary {
  calls?: { inserted?: number; skipped?: number };
  sms?: { inserted?: number; skipped?: number; pdfCount?: number };
  mms?: { inserted?: number; skipped?: number };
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
}

export type TransportState = 'available' | 'unavailable';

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
   * canonical 保活态启动后“上膛”的首次同步：start() 时无通道置 true，
   * null→首次恢复（ping 成功）触发一次后置 false；再 null→恢复不重复。
   */
  _autoSyncArmed: boolean;
  lastSmsId: string | null;
  lastMmsId: string | null;
  lastCallState: number;

  // ---- 执行瞬间解析 ----
  /** 执行瞬间 active transport serial；canonical 全离线时为 null，legacy 回退 this.serial */
  readonly currentSerial: string | null;
  readonly label: string;
  /** 「无可用通道」唯一判定口径：null / undefined / '' 均算无通道 */
  _hasSerial(serial: string | null | undefined): boolean;
  /** canonical 写入两列；legacy 返回 null */
  canonicalWriteColumns(): { physical_device_id: string; identity_epoch: number } | null;
  eventMeta(serial?: string | null): TransportEventMeta;

  // ---- 生命周期 / 轮询 ----
  start(): void;
  stop(): void;
  poll(): Promise<void>;
  healthCheck(serial?: string | null): Promise<boolean>;
  runShellCommand(cmd: string): Promise<{ success: boolean; output: string }>;
  buildContentQueryCommand(
    uri: string,
    projection?: string,
    extra?: string,
    serial?: string | null,
  ): string;
  /** serial 缺省才读 currentSerial；poll 会透传本轮已解析的 serial（读侧同源） */
  checkCallState(serial?: string | null): Promise<void>;
  checkSmsState(serial?: string | null): Promise<void>;
  checkSmsViaNotification(serial?: string | null): Promise<void>;
  checkMmsState(serial?: string | null): Promise<void>;
  fetchAndSaveCallLog(): Promise<void>;
  fetchAndSaveSmsLog(): Promise<boolean>;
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
  /** 历史同步 summary 是否「有效完成」（无 error、未 cancelled、行数总和 > 0） */
  _syncSummaryCompleted(summary: unknown): boolean;
  /**
   * serial 缺省时执行瞬间解析 currentSerial；无通道拒绝同步（不 new SyncManager(null)）。
   * 返回 summary（含 error/cancelled 形状）或 null（早退/异常）——P2-2。
   */
  syncAllHistory(serial?: string | null): Promise<SyncSummary | null>;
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
