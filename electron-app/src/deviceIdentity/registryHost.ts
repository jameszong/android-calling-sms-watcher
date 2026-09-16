/**
 * TransportRegistry 单例宿主（T4，M1 收官接线层）。
 *
 * 职责（main.js 只做 IPC 注册，不在这里之外碰 registry）：
 *  - app ready、initDb() 之后懒创建单例：真实 discovery（createAdbDiscovery）
 *    + 真实 deviceRepository（模块函数集合，短连接读写 userData 生产库）；
 *  - start(DEFAULT_TICK_INTERVAL_MS)：只做识别轮询。**绝不** startMonitoring（D6）；
 *  - 把 registry 事件统一从 'device:event' 通道转发给渲染层（每事件一条消息，
 *    载荷即 RegistryEvent，与既有 webContents.send 转发风格一致）；
 *  - 给 IPC 提供 getPhysicalDevices / refresh / setRoutePreference /
 *    resolveActiveTransport；tick 外读库全部 try/catch，失败回 { ok:false,error }，
 *    绝不把 SQLITE_BUSY 之类异常抛给渲染层（任务书 §0.4 遗留待办要求）。
 *
 * 不 import electron / main.js：send 函数由 attachHost(win) 注入，保持可测与方向干净。
 */
import {
  TransportRegistry,
  DEFAULT_TICK_INTERVAL_MS,
  type PendingTransportView,
  type PhysicalDeviceView,
  type RegistryEvent,
  type TickObservation,
  type TickResult,
} from './transportRegistry';
import {
  createAdbDiscovery,
  type AdbDiscovery,
  type DiscoveryFailureReason,
} from './adbDiscovery';
import {
  createAdbServerControl,
  createAutoRescanTracker,
  ADB_SERVER_OWNED_SETTING_KEY,
  AUTO_RESCAN_COOLDOWN_MS,
  EMPTY_DIAG_THRESHOLD,
  FIRST_TICK_DISCOVERY_TIMEOUT_MS,
  type AdbServerControl,
  type AdbServerControlDeps,
  type AdbServerFailureReason,
  type AutoRescanTracker,
} from './adbServerControl';
import * as deviceRepository from './deviceRepository';
import type { RoutePreference } from './deviceRepository';
import type { HealthChecker, RegistryRepository } from './transportRegistry';
import { pingAdbDevice } from '../adb.js';

/** 渲染层订阅通道（preload onDeviceEvent），全事件一条通道，载荷带 type 自分发 */
export const DEVICE_EVENT_CHANNEL = 'device:event';

export interface PhysicalDevicesResult {
  ok: boolean;
  error?: string;
  devices: PhysicalDeviceView[];
  pending: PendingTransportView[];
}

export type EmitToRenderer = (channel: string, payload: unknown) => void;

/**
 * T2：宿主适配器。registryHost 保持零 electron/零 database 依赖（CLAUDE.md
 * 单向接线纪律），ADB server 治理所需的外围能力全部由 main.js 从这里注入：
 *  - persistOwnership：归属落盘（setSetting 转发，键见
 *    ADB_SERVER_OWNED_SETTING_KEY；T4 退出清理读它决定是否 kill-server）；
 *  - guards：禁止触发 rescan 的现场守卫（callAudio 录音活跃 / 任一设备
 *    syncAllHistory 进行中）。每次触发判定时现取；抛错按无守卫降级。
 * 测试可用 discovery/repository/serverControl/timers 全注入，不碰真 adb。
 */
export interface RegistryHostAdapters {
  persistOwnership?: (owned: boolean) => void;
  guards?: () => { recordingActive: boolean; syncActive: boolean };
  /** 注入 adb 执行器/端口探测等（缺省用真实 runAdbCommand + net 探测） */
  serverControl?: Partial<AdbServerControlDeps>;
  /**
   * T6：registry health 探活注入（判死换路）。缺省用 adb.pingAdbDevice
   * （echo ping、1s 预算，与 deviceMonitor.healthCheck 同口径单一出处）；
   * 测试可传假 health 全注入，显式传 null 则回到「在线即健康」的旧语义。
   */
  health?: HealthChecker | null;
  /** 测试注入：替换发现层/仓储（生产不传） */
  discovery?: AdbDiscovery;
  repository?: RegistryRepository;
}

/** UI 诊断快照（device:adbStatus；文案口径在 display.ts，这里只给结构化事实） */
export interface AdbDiagnostic {
  level: 'error' | 'warn';
  reason: AdbServerFailureReason;
  detail: string | null;
  /** server 是否由本应用拉起（内存态） */
  ownedByApp: boolean;
  /** 距上次 rescan 是否仍在冷却（UI 可提示稍后再试；手动按钮不受限） */
  autoRescanCooling: boolean;
}

export interface AdbRescanOutcome {
  ok: boolean;
  /** 被守卫阻止（录音/同步进行中） */
  blocked: boolean;
  /** 守卫阻止项：recording / sync / both；未阻止为 null */
  blockedBy: 'recording' | 'sync' | 'both' | null;
  reason: AdbServerFailureReason | null;
  error?: string;
}

let registry: TransportRegistry | null = null;
let emit: EmitToRenderer | null = null;
let detachListeners: (() => void) | null = null;
let serverControl: AdbServerControl | null = null;
let autoRescan: AutoRescanTracker | null = null;
let adapters: RegistryHostAdapters = {};
/** 启动接管失败（降级轮询中）；任一次 devicesOk tick 即清除 */
let startupFailure: { reason: AdbServerFailureReason; detail: string | null } | null = null;
/** 最近一次 tick 的 devices 路失败（null=可信）；跨 tick 保留给 UI 轮询 */
let lastTickFailure: { reason: DiscoveryFailureReason | null; detail: string | null } | null = null;
/** 连续全空 tick 数（诊断阈值用；与 tracker 冷却计数独立） */
let emptyStreakForDiag = 0;
let lastRescanAt: number | null = null;
let rescanInFlight: Promise<AdbRescanOutcome> | null = null;
/** registry 是否已 start（接管 promise 仅供测试 await，main 不感知） */
let hostStartedPromise: Promise<void> | null = null;

/** 仅供单测：等待启动接管完成（含 registry.start 首帧发起） */
export function whenRegistryHostStarted(): Promise<void> {
  return hostStartedPromise ?? Promise.resolve();
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** 仅供单测：重置宿主状态 */
export function resetRegistryHostForTest(): void {
  detachListeners?.();
  detachListeners = null;
  registry?.stop();
  registry = null;
  emit = null;
  serverControl = null;
  autoRescan?.reset();
  autoRescan = null;
  adapters = {};
  startupFailure = null;
  lastTickFailure = null;
  emptyStreakForDiag = 0;
  lastRescanAt = null;
  rescanInFlight = null;
  hostStartedPromise = null;
}

/**
 * 创建（仅一次）registry 并挂上事件转发；**T2 起轮询启动前先做启动接管**：
 * 探测 5037 → `adb start-server`（10s 预算）→ 记录归属（内存 + persistOwnership
 * 落盘）→ registry.start()（内部立即打首帧 tick，首发发现预算放宽 10s）。
 * 接管失败/超时不阻塞：降级为现状继续轮询，失败原因进 getAdbDiagnostic() 透出 UI。
 * 必须在 initDb() 之后调用：tick 会立刻写 devices/device_transports，
 * persistOwnership 落盘走 setSetting（main.js 注入）。
 * 本函数同步返回 registry（IPC 立即可用），接管与轮询在后台异步推进。
 */
export function initRegistryHost(
  emitToRenderer?: EmitToRenderer,
  hostAdapters?: RegistryHostAdapters,
): TransportRegistry {
  if (registry) {
    if (emitToRenderer) emit = emitToRenderer;
    return registry;
  }
  emit = emitToRenderer ?? null;
  adapters = hostAdapters ?? {};
  const observeTick = (observation: TickObservation): void => {
    handleTickObservation(observation);
  };
  registry = new TransportRegistry({
    discovery: adapters.discovery ?? createAdbDiscovery(),
    repository: adapters.repository ?? deviceRepository,
    // T6（交接 §7「health×3 判死空转」技术债）：生产注入探活，坏 transport
    // 连续 3 个 tick 判死 → 自动换次优路；不注入时 registry 按「在线即健康」
    // 永不换路（旧行为，adapters.health 显式 null 可回到该语义）。
    health: adapters.health === undefined ? pingAdbDevice : adapters.health,
    observeTick,
  });
  serverControl = createAdbServerControl({
    ...adapters.serverControl,
    persistOwnership: adapters.persistOwnership
      ? (owned) => adapters.persistOwnership?.(owned)
      : undefined,
  });
  autoRescan = createAutoRescanTracker({
    guards: adapters.guards,
    trigger: () => performRescan(),
  });
  const forward = (event: RegistryEvent): void => {
    try {
      emit?.(DEVICE_EVENT_CHANNEL, event);
    } catch {
      // 窗口已销毁等情况：转发失败不影响轮询
    }
  };
  const off = registry.on(forward);
  detachListeners = off;
  hostStartedPromise = (async () => {
    const takeover = await serverControl!.ensureOnStartup();
    if (!takeover.ok) {
      startupFailure = { reason: takeover.reason ?? 'exec-failed', detail: takeover.detail ?? null };
    }
    // 接管完成（或降级）后才启动轮询：start() 立即打首帧 tick，
    // 冷启动余量已给足（首发 10s 预算），后续 tick 回落发现层 5s 常态。
    registry!.start(DEFAULT_TICK_INTERVAL_MS, FIRST_TICK_DISCOVERY_TIMEOUT_MS);
  })();
  return registry;
}

// ---------------------------------------------------------------------------
// T2：ADB server 治理（接管 / rescan / 诊断）
// ---------------------------------------------------------------------------

/** tick 观测旁路：更新诊断态并喂自动 rescan tracker（永不抛） */
function handleTickObservation(observation: TickObservation): void {
  if (observation.devicesOk) {
    lastTickFailure = null;
    startupFailure = null; // 任何一次可信 devices 读数都说明 server 活着
    const fullyEmpty =
      observation.deviceCount === 0
      && observation.mdnsCount === 0
      && observation.onlineCount === 0;
    emptyStreakForDiag = fullyEmpty ? emptyStreakForDiag + 1 : 0;
  } else {
    lastTickFailure = { reason: observation.devicesFailReason, detail: null };
    emptyStreakForDiag = 0;
  }
  try {
    autoRescan?.observe(observation);
  } catch {
    /* tracker 内部已兜底，这里再保一层 */
  }
}

/** server 归属内存标记（T4 退出清理判定用；未接管过时为 false） */
export function isAdbServerOwnedByApp(): boolean {
  return serverControl?.isOwnedByApp() ?? false;
}

/** 归属落盘键（main.js 侧如需直接读 settings 用同一键名，防漂移） */
export { ADB_SERVER_OWNED_SETTING_KEY };

/**
 * 当前 ADB 诊断快照；一切正常返回 null（UI 不显示提示条）。
 * 优先级：启动接管失败 > 最近一次 tick devices 路失败 > 连续全空（warn）。
 */
export function getAdbDiagnostic(): AdbDiagnostic | null {
  const nowMs = Date.now();
  const base = {
    ownedByApp: serverControl?.isOwnedByApp() ?? false,
    autoRescanCooling:
      lastRescanAt !== null && nowMs - lastRescanAt < AUTO_RESCAN_COOLDOWN_MS,
  };
  if (startupFailure) {
    return { level: 'error', reason: startupFailure.reason, detail: startupFailure.detail, ...base };
  }
  if (lastTickFailure) {
    return { level: 'error', reason: lastTickFailure.reason ?? 'exec-failed', detail: lastTickFailure.detail, ...base };
  }
  if (emptyStreakForDiag >= EMPTY_DIAG_THRESHOLD) {
    return { level: 'warn', reason: 'empty', detail: null, ...base };
  }
  return null;
}

/**
 * 手动/自动共用的 rescan 编排：守卫检查 → kill-server+start-server →
 * 立即补一次 tick（10s 发现预算，覆盖重扫后的冷启动）。并发合流：rescan 在途
 * 时重复调用返回同一个 Promise（手动按钮连点/自动与手动交叠都不起第二路）。
 * 守卫在两条路径都统一过一遍（tracker 的判定是旁路快速路径，这里双保险）。
 */
function performRescan(): Promise<AdbRescanOutcome> {
  if (rescanInFlight) return rescanInFlight;
  const guard = checkRescanGuards();
  if (guard.blockedBy) {
    return Promise.resolve({
      ok: false,
      blocked: true,
      blockedBy: guard.blockedBy,
      reason: null,
      error: guard.message,
    });
  }
  // let + 赋值分离：async IIFE 的 finally 闭包引用 inFlight 时同步段早已完成赋值
  let inFlight: Promise<AdbRescanOutcome> | null = null;
  inFlight = (async (): Promise<AdbRescanOutcome> => {
    try {
      const result = await serverControl!.rescan();
      lastRescanAt = Date.now();
      autoRescan?.notifyManualTriggered();
      // 立即补一次识别 tick（任务书：rescan 原语含"立即 tick() 一次"）
      await registry?.tick({ discoveryTimeoutMs: FIRST_TICK_DISCOVERY_TIMEOUT_MS });
      return {
        ok: result.ok,
        blocked: false,
        blockedBy: null,
        reason: result.reason,
        error: result.ok ? undefined : (result.detail ?? 'ADB 服务重启失败'),
      };
    } catch (err) {
      return {
        ok: false,
        blocked: false,
        blockedBy: null,
        reason: 'exec-failed',
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (rescanInFlight === inFlight) rescanInFlight = null;
    }
  })();
  rescanInFlight = inFlight;
  return inFlight;
}

interface GuardCheck {
  blockedBy: 'recording' | 'sync' | 'both' | null;
  message?: string;
}

function checkRescanGuards(): GuardCheck {
  if (!adapters.guards) return { blockedBy: null };
  let g: { recordingActive: boolean; syncActive: boolean };
  try {
    g = adapters.guards();
  } catch {
    return { blockedBy: null }; // 守卫读取失败按无守卫降级（tracker 同口径）
  }
  if (g.recordingActive && g.syncActive) {
    return { blockedBy: 'both', message: '通话录音与历史同步进行中，暂不能重启 ADB 服务' };
  }
  if (g.recordingActive) {
    return { blockedBy: 'recording', message: '通话录音进行中，暂不能重启 ADB 服务（录音依赖 adb 通道）' };
  }
  if (g.syncActive) {
    return { blockedBy: 'sync', message: '历史同步进行中，暂不能重启 ADB 服务（会中断同步）' };
  }
  return { blockedBy: null };
}

/**
 * 手动 rescan（IPC device:adbRescan）。与自动路径共用守卫/冷却回灌，
 * 但**不受自动冷却限制**——用户点按钮是显式请求，永远执行（守卫仍拦）。
 */
export function manualRescanAdb(): Promise<AdbRescanOutcome> {
  if (!registry || !serverControl) {
    return Promise.resolve({
      ok: false,
      blocked: false,
      blockedBy: null,
      reason: null,
      error: 'registry 尚未初始化',
    });
  }
  return performRescan();
}

export function isRegistryRunning(): boolean {
  return registry?.isRunning() ?? false;
}

export function shutdownRegistryHost(): void {
  registry?.stop();
}

/** 替换渲染层转发目标（窗口重建时用） */
export function bindRendererEmitter(emitToRenderer: EmitToRenderer): void {
  emit = emitToRenderer;
}

/**
 * 主进程订阅 registry 事件（T4 r2 僵尸监控回收用）。与渲染层转发相互独立：
 * 直接挂到 TransportRegistry 同一份事件上，不经过 emit（窗口重建不影响它）。
 * registry 未初始化时返回 no-op unsubscribe。
 */
export function onRegistryEvent(fn: (event: RegistryEvent) => void): () => void {
  if (!registry) return () => undefined;
  return registry.on(fn);
}

/**
 * transport serial → canonical id（包 repository.getCanonicalByTransport，
 * tick 外读库；读不到/异常一律返回 null，绝不抛出）。
 */
export function canonicalOfTransport(serial: string): string | null {
  try {
    return deviceRepository.getCanonicalByTransport(serial)?.canonicalId ?? null;
  } catch {
    return null;
  }
}

/**
 * 物理设备 + pending transport 合成视图（IPC device:list 用）。
 * tick 外读库：撞 SQLITE_BUSY 等异常时返回 ok:false，不抛给渲染层。
 */
export function getPhysicalDevices(): PhysicalDevicesResult {
  if (!registry) {
    return { ok: false, error: 'registry 尚未初始化', devices: [], pending: [] };
  }
  try {
    return {
      ok: true,
      devices: registry.listPhysicalDevices(),
      pending: registry.listPendingTransports(),
    };
  } catch (err) {
    return { ok: false, error: errorMessage(err), devices: [], pending: [] };
  }
}

/** 立即触发一次识别轮询（IPC device:refresh 用）；tick 内部已对部分失败兜底 */
export async function refreshDevices(): Promise<{ ok: boolean; error?: string; tick: TickResult | null }> {
  if (!registry) return { ok: false, error: 'registry 尚未初始化', tick: null };
  try {
    const tick = await registry.tick();
    return { ok: tick.ok, tick, error: tick.errors.length ? tick.errors.join('; ') : undefined };
  } catch (err) {
    return { ok: false, error: errorMessage(err), tick: null };
  }
}

export function setRoutePreference(
  canonicalId: string,
  preference: RoutePreference,
): { ok: boolean; error?: string } {
  if (!registry) return { ok: false, error: 'registry 尚未初始化' };
  try {
    deviceRepository.setRoutePreference(canonicalId, preference);
    // 偏好可能立即改变 active（如仅 USB 但当前走无线），下个 tick 自会校正，
    // 这里不主动 selectActive：保持“识别轮询唯一驱动”，避免 IPC 触发 adb 探活。
    return { ok: true };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

/**
 * M1 监控适配（D6，T5 前的薄适配层）：把 canonical 解析成当前在线的
 * active transport serial，供旧 DeviceMonitor（吃裸 serial）启动。
 *
 * 保护：
 *  - 找不到 canonical（裸 serial 兼容由 main.js 先判定，不进这里）；
 *  - 设备当前不在线 / 没有 active → null（拒绝启动，不许对离线通道起监控）；
 *  - tick 外读库异常 → null（调用方按失败回 { ok:false }，不猜测）。
 */
export function resolveActiveTransport(canonicalId: string): string | null {
  if (!registry) return null;
  try {
    const device = registry
      .listPhysicalDevices()
      .find((d) => d.canonicalId === canonicalId);
    if (!device || !device.online) return null;
    return device.activeTransportSerial ?? null;
  } catch {
    return null;
  }
}

/**
 * 判断入参是不是本 registry 已知的 canonical id。
 * startMonitoring 兼容分流用：true → 走 active serial 适配；false → 旧裸 serial 旧行为。
 */
export function isKnownCanonicalId(id: string): boolean {
  if (!registry) return false;
  try {
    return registry.listPhysicalDevices().some((d) => d.canonicalId === id);
  } catch {
    return false;
  }
}
