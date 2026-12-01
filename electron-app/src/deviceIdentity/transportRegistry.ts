/**
 * TransportRegistry（T3b，依据设计方案 §5.2/§6/§7 与任务书 T3）。
 *
 * 设备折叠 / 选路 / 故障切换的运行时核心。**纯逻辑 + 注入式 IO**：
 *  - discovery（T3a adbDiscovery 接口）：listRawTransports/listMdnsServices/readFingerprint；
 *  - repository（T2 deviceRepository 函数集合）：全部持久化经它，本类不写 SQL；
 *  - health(serial)：可选 echo ping，不注入即“在线即健康”，永不判死；
 *  - now()：可注入固定时钟（测试控制连接先后与失败计数时序）。
 *
 * 构造函数**禁止 IO**：tick() 是单次轮询，由外部定时器驱动
 * （start(intervalMs)/stop() 只是 setInterval 薄封装）。
 *
 * 硬性边界：
 *  - D5：本文件绝不调用 adb connect（不允许出现 connectDevice 之类调用），
 *    mDNS 只“认”不“连”；
 *  - D6：Registry 只识别并发事件，不启动 DeviceMonitor / 同步（同步是 T5）；
 *  - pairing 服务（._adb-tls-pairing._tcp）过不了 T1 parseMdnsServiceName，
 *    绝不产生别名、绝不据此预绑定身份（pairing 端口≠connect 端口）。
 */
import {
  classifyTransportKind,
  endpointFromSerial,
  formatEndpoint,
  parseMdnsServiceName,
  resolveIdentity,
  sameEndpoint,
  sentinelToNull,
  type DeviceFingerprint,
  type Endpoint,
  type IdentityConfidence,
  type IdentitySource,
  type TransportKind,
} from './identity';
import type { AdbDiscovery, DiscoveryFailureReason } from './adbDiscovery';
import type { RawMdnsService, RawTransport, RawTransportState } from './adbParsers';
import type {
  DeviceRow,
  RoutePreference,
  TransportRow,
  TransportState,
  UpsertDeviceInput,
} from './deviceRepository';
import { displayNameFromRow } from './deviceLabels';

// ---------------------------------------------------------------------------
// 注入依赖
// ---------------------------------------------------------------------------

export interface HealthChecker {
  /**
   * 对指定 transport serial 做一次轻量探活（echo ping）。
   * 无线 3s 超时由**调用方**在实现里配，Registry 只按布尔结果记账：
   * 连续 3 次 false 才判死；抛异常视同 false（绝不让探活炸轮询）。
   */
  (serial: string): Promise<boolean>;
}

/** 计时器注入（测试可传假表；默认 globalThis） */
export interface RegistryTimers {
  setInterval: (handler: () => void, intervalMs: number) => ReturnType<typeof setInterval>;
  clearInterval: (handle: ReturnType<typeof setInterval>) => void;
}

/**
 * T2 仓储的最小函数面（结构类型，直接把 deviceRepository 模块传进来即可：
 * 这些导出都不吃 this，可选尾参 dbPath 在函数类型里省略不影响赋值兼容性）。
 */
export interface RegistryRepository {
  upsertDevice(canonicalId: string, input?: UpsertDeviceInput): DeviceRow;
  getDevice(canonicalId: string): DeviceRow | null;
  listDevices(): DeviceRow[];
  updateFingerprint(
    canonicalId: string,
    sample: {
      serialno?: string | null;
      androidId?: string | null;
      manufacturer?: string | null;
      model?: string | null;
    },
  ): DeviceRow | null;
  touchSeen(canonicalId: string): boolean;
  upsertTransport(
    serial: string,
    canonicalId: string,
    kind: TransportKind,
    endpoint: string | null,
    state: TransportState,
  ): TransportRow;
  markTransportsOfflineExcept(canonicalId: string, onlineSerials: readonly string[]): number;
  listTransports(canonicalId?: string | null): TransportRow[];
  getCanonicalByTransport(
    serial: string,
  ): { canonicalId: string; transport: TransportRow } | null;
  setRoutePreference(canonicalId: string, preference: RoutePreference): DeviceRow;
}

/**
 * T2-adb-rescan：每 tick 结束后向宿主回灌的「发现层观测」（纯数据、零 IO）。
 * registryHost 据此做 UI 诊断（空表/失败原因）与自动 rescan 计数；
 * 观测回调抛错绝不影响 tick 本体。
 */
export interface TickObservation {
  /** adb devices 这一路是否可信（false = 命令失败/超时，不是「空表」） */
  devicesOk: boolean;
  /** devices 路的结构化失败原因（成功或 reject 兜底时为 null/'exec-failed' 由调用方分类） */
  devicesFailReason: DiscoveryFailureReason | null;
  /** devices 成功时的 raw transport 行数 */
  deviceCount: number;
  /** mdns 服务数（失败/不支持按 0 计） */
  mdnsCount: number;
  /** 本 tick 在线 canonical 数（persist 拒绝/失败已剔除后的口径） */
  onlineCount: number;
}

/** tick() 的可选参数（在途合流时后来者沿用已在途那轮的参数） */
export interface TickOptions {
  /**
   * 发现命令（devices/mdns）超时毫秒。缺省不传 = 发现层常态 5s；
   * 首发/重扫后的 tick 传 10s（可能含 server 冷启动，T2 要求参数化）。
   */
  discoveryTimeoutMs?: number;
}

export interface TransportRegistryDeps {
  discovery: AdbDiscovery;
  repository: RegistryRepository;
  now?: () => number;
  health?: HealthChecker | null;
  timers?: Partial<RegistryTimers>;
  /** T2：tick 观测回灌（诊断/自动 rescan）；每 tick 恰好一次，异常被吞 */
  observeTick?: (observation: TickObservation) => void;
}

// ---------------------------------------------------------------------------
// 事件与对外视图
// ---------------------------------------------------------------------------

export type RegistryEventType =
  | 'device-online'
  | 'device-offline'
  | 'device-pending'
  | 'transport-changed';

/** transport 摘要（事件载荷与折叠视图共用同一形状，T4 UI 可直接渲染） */
export interface TransportSummary {
  /** 规范 transport serial（持久化主键；同址合并后只有它落库） */
  serial: string;
  kind: TransportKind | 'unknown';
  endpoint: string | null;
  state: TransportState;
  /** 最近一次见到的时间（device_transports.last_seen_at，T4 明细展示） */
  lastSeenAt: string | null;
  /**
   * 同一条 transport 的其他可达名字（含 mDNS 服务名、同址合并掉的另一行
   * raw serial）。命令通道任一名字都可达；mDNS 名仅作别名与展示提示
   * （其 6 位随机组每次无线调试都变，不是持久主键，持久主键优先）。
   */
  aliases: string[];
}

export interface DeviceEventPayload {
  canonicalId: string;
  displayName: string | null;
  confidence: IdentityConfidence | null;
  transports: TransportSummary[];
  activeTransportSerial: string | null;
}

export type DevicePendingReason = 'unauthorized' | 'identity-conflict' | 'resolving';

export interface DevicePendingPayload {
  /** 未落定身份时为 null（unauthorized / conflict 一律不预绑） */
  canonicalId: string | null;
  transportSerial: string;
  reason: DevicePendingReason;
  transports: TransportSummary[];
  activeTransportSerial: null;
}

export interface TransportChangedPayload {
  canonicalId: string;
  transports: TransportSummary[];
  activeTransportSerial: string;
  /** 切走的旧 active（首次选出 active 时为 null，不发本事件） */
  previousTransportSerial: string | null;
}

export type RegistryEvent =
  | { type: 'device-online' } & DeviceEventPayload
  | { type: 'device-offline' } & DeviceEventPayload
  | { type: 'device-pending' } & DevicePendingPayload
  | { type: 'transport-changed' } & TransportChangedPayload;

export type RegistryListener = (event: RegistryEvent) => void;

/** listPhysicalDevices 的一台物理机视图（T4/IPC 直接用） */
export interface PhysicalDeviceView {
  canonicalId: string;
  displayName: string | null;
  /**
   * 用户配置/回填的本机号码（devices.own_number；2026-12-01 法院签收回执卡）。
   * 仅本地存储；设备页可编辑/清空。null = 未配置（法院核验时回退自动读取）。
   */
  ownNumber?: string | null;
  /**
   * 第二张 SIM 的本机号码（devices.own_number2；2026-12-01 法院签收回执 v2 / A1）。
   * 仅本地存储；设备页可编辑/清空。null = 未配置（核对时只用主号/自动读取）。
   */
  ownNumber2?: string | null;
  confidence: IdentityConfidence | null;
  online: boolean;
  activeTransportSerial: string | null;
  /** 当前选路偏好（devices.route_preference，T4 下拉双向绑定） */
  routePreference: RoutePreference;
  transports: TransportSummary[];
}

export interface PendingTransportView {
  transportSerial: string;
  reason: DevicePendingReason;
  kind: TransportKind | 'unknown';
  endpoint: string | null;
  aliases: string[];
}

/** tick() 单次结果（部分失败时 ok:false 但不抛，返回已处理部分） */
export interface TickResult {
  ok: boolean;
  devicesOk: boolean;
  mdnsOk: boolean;
  onlineCanonicalIds: string[];
  /** 本次仍卡 pending 的 transport（reason 去重后） */
  pending: Array<{ transportSerial: string; reason: DevicePendingReason }>;
  /** 本次发生的 active 切换 */
  changedActive: Array<{ canonicalId: string; from: string | null; to: string }>;
  errors: string[];
}

// ---------------------------------------------------------------------------
// 内部运行时结构（不持久化；每 tick 重建，可跨 tick 继承缓存）
// ---------------------------------------------------------------------------

interface RuntimeGroup {
  /** 规范 transport serial（同址合并后选定的那一个） */
  canonicalSerial: string;
  kind: TransportKind;
  /** 同址合并进来的全部 raw 行 serial（canonicalSerial 是其中之一） */
  members: string[];
  /** mDNS 服务名别名（在服务列表里出现、但没有对应 raw 行的名字） */
  serviceAliases: string[];
  endpoint: Endpoint | null;
  /** 合并后的对外状态：任一成员 device 即 device；否则取最强状态 */
  rawStates: RawTransportState[];
  /** 从 mDNS 名解出的硬件序列号（android:<serial> 预绑定来源） */
  mdnsSerialHint: string | null;
  /** 该组首次在当前连续在线期间出现的时钟（同级选路“新者胜”用） */
  connectedAt: number;
  /** 成功取到的指纹缓存（transport 重连只在缺失/序列号变化时重取） */
  fingerprint: DeviceFingerprint | null;
  /**
   * endpoint-only（纯 wifi-ip、无 mDNS/USB 序列号锚点）且与上一 tick **成员不
   * 连续**（无共同成员名，仅 endpoint 同址兜底命中）时置 true：同址不证明实体
   * 连续，本 tick 必须作废继承身份并重取一次指纹（P2-4 防同址冒名）。同一
   * ip:port 成员连续出现时不置位（纯手动 connect IP 长期无 mDNS 的真实场景
   * 吃缓存，不每 tick 打 shell）。
   */
  needsRefetchOnReconnect: boolean;
  /** 本 tick 解析出的身份（null = 未落定） */
  canonicalId: string | null;
  confidence: IdentityConfidence | null;
  identitySource: IdentitySource | null;
  /** 未落定原因（state=device 但身份解析不出来时） */
  pendingReason: DevicePendingReason | null;
}

const KIND_RANK: Record<TransportKind, number> = {
  usb: 0,
  'wifi-mdns': 1,
  'wifi-ip': 2,
  unknown: 3,
};

const WIRELESS_FINGERPRINT_TIMEOUT_MS = 8000;
/** health 连续失败多少次判死（方案 §6.2：3 次） */
const HEALTH_DEATH_THRESHOLD = 3;
/** 默认轮询间隔（任务书 §5.2：5s） */
export const DEFAULT_TICK_INTERVAL_MS = 5000;

/**
 * T11-B1：兜底链抽到 deviceLabels.displayNameFromRow（单一出处），
 * 与推送/通知文本侧 resolveDeviceLabel 永远同口径；此处仅保留薄转发。
 */
function displayNameOf(row: DeviceRow): string | null {
  return displayNameFromRow(row);
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export class TransportRegistry {
  private readonly discovery: AdbDiscovery;
  private readonly repo: RegistryRepository;
  private readonly now: () => number;
  private readonly health: HealthChecker | null;
  private readonly timers: RegistryTimers;
  private readonly observeTick: ((observation: TickObservation) => void) | null;

  private readonly listeners = new Set<RegistryListener>();
  private timerHandle: ReturnType<typeof setInterval> | null = null;
  /**
   * 在途 tick 闩（T4 r1）：非 null 时表示已有一轮 tick 在执行。
   * 5s 定时器回调与手动 device:refresh 在慢 tick（无线指纹 8s 超时等）时
   * 可能交叠：后来的 tick() 必须直接 await 同一个在途 Promise（合流），
   * 不得再打一轮发现/指纹 shell。tick 落定（含抛错）后 finally 清位。
   */
  private tickInFlight: Promise<TickResult> | null = null;

  /** canonical → 当前 active transport serial（null = 已知但离线） */
  private readonly activeByDevice = new Map<string, string | null>();
  /** canonical → 最近一次对外状态（事件去重） */
  private readonly statusByDevice = new Map<string, 'online' | 'offline'>();
  /** transportSerial → 最近一次 pending reason（device-pending 去重） */
  private readonly pendingByTransport = new Map<string, DevicePendingReason>();
  /** serial → 连续 health 失败次数（成功即清零） */
  private readonly healthFailures = new Map<string, number>();
  /** canonical → 冻结状态与待切换 */
  private readonly frozenByDevice = new Map<string, { frozen: boolean; pendingSerial: string | null }>();
  /** 上一 tick 的在线组（指纹缓存/connectedAt 继承），key=canonicalSerial */
  private readonly prevGroups = new Map<string, RuntimeGroup>();
  /** 本 tick 的组（选路同级 last_seen/connectedAt 取这个，tick 结束后与 prevGroups 同值） */
  private currentGroups: readonly RuntimeGroup[] = [];

  constructor(deps: TransportRegistryDeps) {
    // 构造函数不做任何 IO：不碰 discovery/repository/timer。
    this.discovery = deps.discovery;
    this.repo = deps.repository;
    this.now = deps.now ?? (() => Date.now());
    this.health = deps.health ?? null;
    this.timers = {
      setInterval: deps.timers?.setInterval ?? ((h, ms) => setInterval(h, ms)),
      clearInterval: deps.timers?.clearInterval ?? ((h) => clearInterval(h)),
    };
    this.observeTick = deps.observeTick ?? null;
  }

  // -- 订阅 ----------------------------------------------------------------

  /** 订阅事件，返回 unsubscribe（重复注册同一 fn 只算一次） */
  on(fn: RegistryListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(event: RegistryEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {
        // 监听器异常不影响轮询与其他订阅者
      }
    }
  }

  // -- 定时薄封装（tick 才是本体） -----------------------------------------

  /**
   * 定时轮询启动。**T2 起先立即打一次 tick**（首帧不等 5s，USB 首连更快可见；
   * 首发可能含 server 冷启动，发现预算放宽到 firstTickDiscoveryTimeoutMs，
   * 常态 tick 仍是 5s 口径——发现层缺省值未动）。
   * 立即 tick 复用 tickInFlight 合流闩：外部（如 device:refresh）几乎同时手动
   * tick 时两轮自动合一，不产生并发发现。
   */
  start(intervalMs: number = DEFAULT_TICK_INTERVAL_MS, firstTickDiscoveryTimeoutMs?: number): void {
    if (this.timerHandle !== null) return;
    const ms = Number.isInteger(intervalMs) && intervalMs > 0 ? intervalMs : DEFAULT_TICK_INTERVAL_MS;
    void this
      .tick(firstTickDiscoveryTimeoutMs ? { discoveryTimeoutMs: firstTickDiscoveryTimeoutMs } : undefined)
      .catch(() => {
        /* 同上：首帧失败已记在 TickResult.errors，这里只防 unhandledRejection */
      });
    this.timerHandle = this.timers.setInterval(() => {
      void this.tick().catch(() => {
        /* tick 内部已兜底，这里只为不让 rejection 冒泡成 unhandledRejection */
      });
    }, ms);
  }

  stop(): void {
    if (this.timerHandle === null) return;
    this.timers.clearInterval(this.timerHandle);
    this.timerHandle = null;
  }

  isRunning(): boolean {
    return this.timerHandle !== null;
  }

  // -- 冻结（T7 通话中冻结切换接线点） --------------------------------------

  /**
   * 冻结/解冻 canonical 的选路切换。冻结期间 health 判死也不切 active，
   * 但会记录“待切换”；解冻后下次 selectActive()/tick() 生效。
   * @returns 调用时是否存在待切换（setFrozen(id,false) 后可据此决定是否立即重选）
   */
  setFrozen(canonicalId: string, frozen: boolean): boolean {
    const entry = this.frozenByDevice.get(canonicalId) ?? { frozen: false, pendingSerial: null };
    entry.frozen = frozen;
    this.frozenByDevice.set(canonicalId, entry);
    return entry.pendingSerial !== null;
  }

  isFrozen(canonicalId: string): boolean {
    return this.frozenByDevice.get(canonicalId)?.frozen ?? false;
  }

  // -----------------------------------------------------------------------
  // tick：方案 §5.2 五步
  // -----------------------------------------------------------------------

  /**
   * 单次轮询（在途合流）：已有 tick 在途时直接返回**同一个 Promise**，
   * 调用方 await 到同一次 TickResult，不重复执行发现/指纹 shell；
   * 否则置位启动一轮，落定后 finally 清位（runTick 设计上不抛，
   * 但抛错也必须清位，否则闩会永久锁死）。
   */
  tick(options?: TickOptions): Promise<TickResult> {
    if (this.tickInFlight !== null) return this.tickInFlight;
    const inFlight = this.runTick(options).finally(() => {
      // 只清自己这轮的登记（正常情况下登记不会指向别的 Promise）。
      if (this.tickInFlight === inFlight) this.tickInFlight = null;
    });
    this.tickInFlight = inFlight;
    return inFlight;
  }

  private async runTick(options?: TickOptions): Promise<TickResult> {
    const result: TickResult = {
      ok: true,
      devicesOk: true,
      mdnsOk: true,
      onlineCanonicalIds: [],
      pending: [],
      changedActive: [],
      errors: [],
    };

    // 步骤 a：发现（两路独立容错；devices 失败时不得把缺失误判成全离线）。
    // options.discoveryTimeoutMs：首发/重扫后的 tick 放宽发现预算（T2，含 server
    // 冷启动）；常态 tick 不传，发现层保持自己的 5s 缺省值。
    const discoveryTimeoutMs = options?.discoveryTimeoutMs;
    const [devicesResult, mdnsResult] = await Promise.allSettled([
      this.discovery.listRawTransports(discoveryTimeoutMs),
      this.discovery.listMdnsServices(discoveryTimeoutMs),
    ]);

    let rawTransports: RawTransport[] = [];
    let devicesFailReason: DiscoveryFailureReason | null = null;
    if (devicesResult.status === 'fulfilled') {
      const r = devicesResult.value;
      if (r.ok) {
        rawTransports = r.transports;
      } else {
        result.devicesOk = false;
        result.ok = false;
        devicesFailReason = r.reason ?? 'exec-failed';
        result.errors.push(`listRawTransports 失败：${r.reason ?? 'unknown'}`);
      }
    } else {
      result.devicesOk = false;
      result.ok = false;
      devicesFailReason = 'exec-failed';
      result.errors.push(`listRawTransports reject：${errorMessage(devicesResult.reason)}`);
    }

    let mdnsServices: RawMdnsService[] = [];
    if (mdnsResult.status === 'fulfilled') {
      const r = mdnsResult.value;
      // mdns unsupported / 失败：容忍，不影响 devices 路径
      mdnsServices = r.ok ? r.services : [];
      if (!r.ok) result.mdnsOk = false;
    } else {
      // mdns 抛错同样不致命（旧版 adb / 网络栈不可用）
      result.mdnsOk = false;
    }

    // 步骤 b：raw 行 + mdns 服务 → endpoint 同址合并
    const groups = this.buildGroups(rawTransports, mdnsServices);
    this.currentGroups = groups;

    // 步骤 c：身份解析（指纹缓存；unauthorized/offline 不取指纹）
    for (const group of groups) {
      await this.resolveGroup(group);
    }

    // 步骤 d+e：预绑定已在 resolveGroup 内完成（mdnsSerialHint）；持久化
    const onlineByDevice = new Map<string, RuntimeGroup[]>();
    for (const group of groups) {
      if (group.canonicalId && group.rawStates.includes('device')) {
        const list = onlineByDevice.get(group.canonicalId) ?? [];
        list.push(group);
        onlineByDevice.set(group.canonicalId, list);
      }
    }

    // persist 硬失败（仓储异常）的 canonical：本 tick 库表状态不可信，
    // 不参与离线扫描/选路/在线事件（错误进 errors，绝不炸 tick）。
    const persistFailedIds = new Set<string>();
    for (const [canonicalId, onlineGroups] of onlineByDevice) {
      const accepted = this.persistOnlineGroups(canonicalId, onlineGroups, result.errors);
      if (accepted === null) {
        persistFailedIds.add(canonicalId);
        onlineByDevice.delete(canonicalId);
        continue;
      }
      if (accepted.length === 0) {
        // 全部组 owner 冲突被拒（安全闸先于 upsertDevice）：该 canonical
        // 本 tick 实际没有任何在线 transport，移出在线集（事件阶段只发
        // identity-conflict 的 device-pending，绝不发空 device-online）。
        onlineByDevice.delete(canonicalId);
      }
    }

    // 本 tick 没见到的 online/pending transport 标 offline。
    // devices 发现失败（reject 或 ok:false）时缺失不可信，跳过：既不标
    // offline 也不发 device-offline（否则 adb 抖一下全部离线，恢复后又
    // 补发 online，事件流无意义抖动）。离线扫描整体容错：仓储抛错
    // （SQLITE_BUSY/IO）时跳过本步，不误标离线，错误进 errors（P1-1）。
    let offlineScanOk = true;
    if (result.devicesOk) {
      try {
        const onlineSet = new Set<string>(onlineByDevice.keys());
        const offlineDeviceIds: string[] = [];
        for (const device of this.repo.listDevices()) {
          if (persistFailedIds.has(device.canonical_id)) continue;
          if (onlineSet.has(device.canonical_id)) continue;
          this.repo.markTransportsOfflineExcept(device.canonical_id, []);
          offlineDeviceIds.push(device.canonical_id);
        }
        // P2-6：设备转 offline，清掉其名下 serial 的 health 失败计数，
        // 避免永久残留、回连时带旧计数。
        this.clearHealthFailures(offlineDeviceIds);
      } catch (err) {
        offlineScanOk = false;
        result.ok = false;
        result.errors.push(`离线扫描失败（跳过本步，未标任何设备离线）：${errorMessage(err)}`);
      }
    }

    // 步骤 f+g：选路 / health 判死 / 冻结（仅对本 tick 在线的 canonical）。
    // 一台设备选路失败不影响其他设备（P1-1）。
    // T6：health 接线后每设备每 tick 至多 1 次 echo ping（预算按传输形态差异化，
    // USB 1s / WiFi 3s，单一出处 `adb.js#getHealthCheckTimeoutMs`），串行 await
    // 会让多设备常态 tick 追加 N×ping（>2s）⇒ 同一 tick 内跨设备并行；
    // 每台设备的判死/换路/冻结记账仍在其 selectActive 内完成，语义不变。
    // 安全性：selectActive 的首个 await 之前已完成 rank（含 currentGroups 读取），
    // 各设备只读写自己 canonical/serial 键的 Map，互不交叉。
    await Promise.all(
      [...onlineByDevice].map(async ([canonicalId, onlineGroups]) => {
        try {
          await this.evaluateActive(canonicalId, onlineGroups, result);
        } catch (err) {
          result.ok = false;
          result.errors.push(`选路 ${canonicalId} 失败：${errorMessage(err)}`);
        }
      }),
    );

    // 步骤 h：发射事件（状态去重）。持久化后的库表是 transport 摘要唯一来源。
    // 事件阶段的仓储读取整体容错：读库失败时跳过设备在线/离线/切换事件
    // （pending 事件只依赖 runtime groups，仍照常发射），tick 仍 resolve。
    let rowsByDevice: Map<string, TransportRow[]> | null = null;
    try {
      const allRows = this.repo.listTransports();
      rowsByDevice = new Map<string, TransportRow[]>();
      for (const row of allRows) {
        const list = rowsByDevice.get(row.canonical_id) ?? [];
        list.push(row);
        rowsByDevice.set(row.canonical_id, list);
      }
    } catch (err) {
      result.ok = false;
      result.errors.push(`事件阶段 listTransports 失败（跳过设备事件）：${errorMessage(err)}`);
    }

    const liveGroupBySerial = new Map<string, RuntimeGroup>();
    for (const group of groups) {
      for (const member of [...group.members, ...group.serviceAliases]) {
        liveGroupBySerial.set(member, group);
      }
    }

    const wasOnlineByDevice = new Set<string>();
    for (const canonicalId of onlineByDevice.keys()) wasOnlineByDevice.add(canonicalId);

    if (rowsByDevice !== null) {
      // 在线/离线转换。listDevices 本身也要容错：读失败则本 tick 跳过
      // 设备状态事件（pending 不受影响）。
      let devicesForEvents: DeviceRow[] = [];
      try {
        devicesForEvents = this.repo.listDevices();
      } catch (err) {
        result.ok = false;
        result.errors.push(`事件阶段 listDevices 失败（跳过设备事件）：${errorMessage(err)}`);
      }

      for (const device of devicesForEvents) {
        const canonicalId = device.canonical_id;
        const rows = rowsByDevice.get(canonicalId) ?? [];
        const isOnline = wasOnlineByDevice.has(canonicalId);
        const wasOnline = this.statusByDevice.get(canonicalId) === 'online';

        if (isOnline) {
          // 事件载荷里的 active 以刚完成的选路结果为准（不能在 evaluateActive
          // 之前读，否则首个 tick 会发 active:null 的 online 事件）。
          const active = this.activeByDevice.get(canonicalId) ?? null;
          if (!wasOnline) {
            this.statusByDevice.set(canonicalId, 'online');
            this.emit({
              type: 'device-online',
              canonicalId,
              displayName: displayNameOf(device),
              confidence: device.confidence,
              transports: rows.map((r) => this.toSummary(r, liveGroupBySerial)),
              activeTransportSerial: active,
            });
          }
        } else if (wasOnline) {
          // 只对本 tick 发现可信（devicesOk）、离线扫描成功、且没有 persist
          // 硬失败的曾在线设备发离线；启动即见到的历史库行不刷离线，
          // 发现/扫描失败时缺失同样不判离线。
          if (result.devicesOk && offlineScanOk && !persistFailedIds.has(canonicalId)) {
            this.statusByDevice.set(canonicalId, 'offline');
            this.activeByDevice.set(canonicalId, null);
            this.emit({
              type: 'device-offline',
              canonicalId,
              displayName: displayNameOf(device),
              confidence: device.confidence,
              transports: rows.map((r) => this.toSummary(r, liveGroupBySerial)),
              activeTransportSerial: null,
            });
          }
        }
      }

      // transport-changed：只在设备**持续在线**期间 active 从一个旧值切到
      // 另一个时发。首次选出 active（from=null）随 device-online 一起告知，
      // 不额外发本事件；全离线后回连同理只发 device-online。
      for (const change of result.changedActive) {
        const canonicalId = change.canonicalId;
        if (this.statusByDevice.get(canonicalId) !== 'online') continue;
        if (change.from === null) continue;
        let device: DeviceRow | null = null;
        try {
          device = this.repo.getDevice(canonicalId);
        } catch {
          // 读不到设备行就不发本事件，不影响其他设备与 tick 结果
          device = null;
        }
        if (!device) continue;
        const rows = rowsByDevice.get(canonicalId) ?? [];
        this.emit({
          type: 'transport-changed',
          canonicalId,
          transports: rows.map((r) => this.toSummary(r, liveGroupBySerial)),
          activeTransportSerial: change.to,
          previousTransportSerial: change.from,
        });
      }
    }

    // pending：去重（同 serial+reason 状态未变不发）；身份已落定的清除待发记录。
    // offline 行不发 pending（它只是暂不可达，不是“待授权/冲突”）；同时清掉
    // pendingByTransport 旧键，使“授权→离线→再未授权”能重新发 pending（P2-1）。
    for (const group of groups) {
      if (group.canonicalId) {
        if (this.pendingByTransport.has(group.canonicalSerial)) {
          this.pendingByTransport.delete(group.canonicalSerial);
        }
        continue;
      }
      if (this.strongestState(group.rawStates) === 'offline') {
        this.pendingByTransport.delete(group.canonicalSerial);
        continue;
      }
      const reason = group.pendingReason ?? 'resolving';
      if (this.pendingByTransport.get(group.canonicalSerial) === reason) continue;
      this.pendingByTransport.set(group.canonicalSerial, reason);
      result.pending.push({ transportSerial: group.canonicalSerial, reason });
      this.emit({
        type: 'device-pending',
        canonicalId: null,
        transportSerial: group.canonicalSerial,
        reason,
        transports: [this.unresolvedSummary(group, reason)],
        activeTransportSerial: null,
      });
    }

    result.onlineCanonicalIds = [...onlineByDevice.keys()].sort();
    this.prevGroups.clear();
    for (const group of groups) this.prevGroups.set(group.canonicalSerial, group);

    // T2：tick 观测回灌（诊断 + 自动 rescan 计数）。宿主异常绝不影响轮询。
    if (this.observeTick) {
      try {
        this.observeTick({
          devicesOk: result.devicesOk,
          devicesFailReason,
          deviceCount: rawTransports.length,
          mdnsCount: mdnsServices.length,
          onlineCount: onlineByDevice.size,
        });
      } catch {
        /* 吞：观测是旁路，轮询本体优先 */
      }
    }
    return result;
  }

  // -----------------------------------------------------------------------
  // 步骤 b：raw transports + mdns services → 同址合并的运行时组
  // -----------------------------------------------------------------------

  private buildGroups(rawTransports: readonly RawTransport[], mdnsServices: readonly RawMdnsService[]): RuntimeGroup[] {
    const groups: RuntimeGroup[] = [];
    const bySerial = new Map<string, RuntimeGroup>();
    const tickNow = this.now();

    for (const raw of rawTransports) {
      const serial = raw.serial.trim();
      if (!serial || bySerial.has(serial)) continue;
      const kind = classifyTransportKind(serial);
      const group: RuntimeGroup = {
        canonicalSerial: serial,
        kind,
        members: [serial],
        serviceAliases: [],
        endpoint: endpointFromSerial(serial),
        rawStates: [raw.state],
        mdnsSerialHint: kind === 'wifi-mdns' ? parseMdnsServiceName(serial)?.serial ?? null : null,
        connectedAt: tickNow,
        fingerprint: null,
        needsRefetchOnReconnect: false,
        canonicalId: null,
        confidence: null,
        identitySource: null,
        pendingReason: null,
      };
      // inheritPrev 在 mDNS 合并与 canonicalSerial 重选**之后**统一做：
      // 纯 ip:port 行要靠 mDNS 阶段补 mdnsSerialHint（硬件锚点路径在形态
      // 变化时也直接继承缓存）；无锚点的同成员连续路径由 inheritPrev r2 覆盖。
      groups.push(group);
      bySerial.set(serial, group);
    }

    // mDNS connect 服务：pairing 服务过不了 parseMdnsServiceName（服务类型
    // 必须是 _adb-tls-connect._tcp），在此被彻底忽略——不产生别名、不预绑身份。
    for (const svc of mdnsServices) {
      const parsed = parseMdnsServiceName(svc.name);
      if (!parsed) continue;

      // 先按服务名找 raw 行（mDNS 名直接出现在 adb devices 时，endpoint 靠这里补上）
      let target = bySerial.get(svc.name) ?? null;
      // 再按同址找（手动 connect 的 ip:port 行与 mdns 服务指向同一 endpoint）
      if (!target && svc.endpoint) {
        for (const g of groups) {
          if (g.endpoint && sameEndpoint(g.endpoint, svc.endpoint)) {
            target = g;
            break;
          }
        }
      }
      if (!target) {
        // 只在 mdns 列表里、adb devices 没有对应行 = 未连接服务。
        // D5：不 connect、不建幽灵 transport、不据它预绑身份。
        continue;
      }
      if (target.canonicalSerial !== svc.name && !target.serviceAliases.includes(svc.name)) {
        target.serviceAliases.push(svc.name);
      }
      if (!target.mdnsSerialHint) target.mdnsSerialHint = parsed.serial;
      if (!target.endpoint && svc.endpoint) {
        target.endpoint = endpointFromSerial(svc.endpoint) ?? target.endpoint;
      }
    }

    // 两条 raw 行（ip:port 与 mDNS 名）经 mdns endpoint 指向同址 → 合并成一条
    this.mergeSameEndpointGroups(groups, bySerial);

    // 合并后重新选规范 serial（见 chooseCanonicalSerial 的规则注释）
    for (const g of groups) {
      g.canonicalSerial = this.chooseCanonicalSerial(g);
      g.kind = classifyTransportKind(g.canonicalSerial);
    }
    // 成员/别名/序列号提示都已定型，此时再跨 tick 继承身份与指纹缓存
    for (const g of groups) {
      this.inheritPrev(g);
    }
    return groups;
  }

  /**
   * 把 endpoint 相同的两个无线组合一（USB 无 endpoint，永不参与）。
   * 合并保留全部 members/别名与最强 raw state；connectedAt 取最早
   * （同一条路换个名字不应刷新“首次出现”，否则同级选路会抖动）。
   */
  private mergeSameEndpointGroups(groups: RuntimeGroup[], bySerial: Map<string, RuntimeGroup>): void {
    const byEndpoint = new Map<string, RuntimeGroup>();
    for (const g of [...groups]) {
      if (!g.endpoint) continue;
      const key = `${g.endpoint.host.toLowerCase()}:${g.endpoint.port}`;
      const existing = byEndpoint.get(key);
      if (!existing) {
        byEndpoint.set(key, g);
        continue;
      }
      for (const member of g.members) {
        if (!existing.members.includes(member)) existing.members.push(member);
      }
      for (const alias of g.serviceAliases) {
        if (!existing.serviceAliases.includes(alias)) existing.serviceAliases.push(alias);
      }
      for (const state of g.rawStates) {
        if (!existing.rawStates.includes(state)) existing.rawStates.push(state);
      }
      if (!existing.mdnsSerialHint && g.mdnsSerialHint) existing.mdnsSerialHint = g.mdnsSerialHint;
      existing.connectedAt = Math.min(existing.connectedAt, g.connectedAt);
      existing.fingerprint ??= g.fingerprint;
      for (const member of g.members) bySerial.set(member, existing);
      const idx = groups.indexOf(g);
      if (idx >= 0) groups.splice(idx, 1);
    }
  }

  /**
   * 同址合并后规范 transport_serial 的选择规则（持久化只落这一个）：
   *  1. 已以某个可达名字（members 或 serviceAliases，命令通道两者都可达）
   *     持久化到**本 canonical** 的 serial 优先（零 churn：mdns 随机后缀/
   *     行形态在 tick 间变化时不换主键）；当前 tick 的 live members 优先于
   *     只剩别名的旧主键；canonical 此刻可能还没解析出来，故按“已有库行且
   *     其归属与本组 mdns hint 不冲突”放宽，最终身份冲突仍在持久化阶段拦截；
   *  2. 否则按 wifi-mdns > wifi-ip > unknown 取代表（**仅首次落主键**时：
   *     两个名字命令通道都可达，取 mDNS 名是因为它自带硬件序列号提示；
   *     注意 mDNS 名的 6 位随机组每次无线调试都变，它不是、也不应当成
   *     稳定主键——一旦某个名字已持久化，规则 1 永远优先；mDNS 名同时
   *     作为别名与展示提示，另一个名字在 aliases 里）；
   *  3. 同级按 members 原序（adb 输出顺序）稳定取第一个。
   */
  private chooseCanonicalSerial(group: RuntimeGroup): string {
    if (group.members.length === 1 && group.serviceAliases.length === 0) {
      return group.members[0];
    }
    const hintedCanonical = group.mdnsSerialHint ? `android:${group.mdnsSerialHint}` : null;
    const compatiblePersisted = (name: string): string | null => {
      // 仓储读取失败（SQLITE_BUSY/IO）不得炸掉折叠：当作“没有已持久化主键”
      // 按规则 2/3 选代表，最终归属仍由持久化阶段安全闸拦截（P1-1）。
      try {
        const existing = this.repo.getCanonicalByTransport(name);
        if (!existing) return null;
        if (hintedCanonical && existing.canonicalId !== hintedCanonical) return null;
        return name;
      } catch {
        return null;
      }
    };
    // 当前 tick live 的 members 里找已持久化主键（最常见零 churn 路径）
    for (const member of group.members) {
      const pick = compatiblePersisted(member);
      if (pick) return pick;
    }
    // 再退到只在服务别名里存活的旧主键（如本期曾以 mdns 名落库、adb devices
    // 本期只列 ip:port），避免无谓换主键
    for (const alias of group.serviceAliases) {
      const pick = compatiblePersisted(alias);
      if (pick) return pick;
    }
    let best = group.members[0];
    for (const member of group.members) {
      if (KIND_RANK[classifyTransportKind(member)] < KIND_RANK[classifyTransportKind(best)]) {
        best = member;
      }
    }
    return best;
  }

  /**
   * 从上一 tick 继承指纹缓存与 connectedAt（按规范名 → 任一成员 → endpoint 匹配）。
   *
   * P2-4 防同址冒名（r2 修正：只在“实体不连续”时重取）：纯 wifi-ip 组（无
   * mDNS 内嵌 serial、无 USB 成员）的成员名本身就是 ip:port，不是硬件身份，
   * 但“同一 ip:port 连续出现”是真实用户场景（纯手动 `adb connect IP`、长期无
   * mDNS），不能每 tick 都重取指纹——否则 5s 一次 shell，且单次指纹读取超时
   * 会让已确认身份的设备掉出在线集、误发 device-offline。
   *
   * 因此 endpoint-only 组按命中方式区分连续性：
   *  - 成员连续（按 canonicalSerial 或成员名直接命中上一 tick 的组）：同一
   *    ip:port 形态连续出现，像带锚点一样继承 fingerprint/canonical 缓存，
   *    不置 needsRefetchOnReconnect（成员集合相同 ⇒ 没有“同址换实体”的证据）；
   *  - 成员不连续（本组与上一 tick 无任何共同成员名，仅靠 endpoint 同址兜底
   *    命中，如同一 ip:port 从上一组换成 v4/v4-mapped-v6 两种写法）：ip:port
   *    不证明实体连续，置 needsRefetchOnReconnect 由 resolveGroup 本 tick 重取
   *    一次；owner 安全闸再拦住“新机指纹指向别的 canonical”的冒名。
   * 带硬件锚点（mDNS serial hint / USB 成员）的路径始终直接继承。
   */
  private inheritPrev(group: RuntimeGroup): void {
    const candidates = [...this.prevGroups.values()];
    // 记录命中层级：canonicalSerial/成员名命中 = 成员连续；仅 endpoint 兜底
    // 命中 = 成员不连续（仅同址）。
    let prev: RuntimeGroup | undefined;
    let memberMatched = false;
    prev = candidates.find((g) => g.canonicalSerial === group.canonicalSerial);
    if (prev) {
      memberMatched = true;
    } else {
      prev = candidates.find((g) => g.members.some((m) => group.members.includes(m)));
      if (prev) memberMatched = true;
    }
    if (!prev && group.endpoint) {
      prev = candidates.find((g) => g.endpoint && sameEndpoint(g.endpoint, group.endpoint!));
    }
    if (!prev) return;

    group.connectedAt = prev.connectedAt;
    const hasHardwareAnchor = group.mdnsSerialHint !== null
      || group.kind === 'usb'
      || group.members.some((m) => classifyTransportKind(m) === 'usb');
    if (!hasHardwareAnchor && !memberMatched) {
      // endpoint-only 且成员不连续（仅 endpoint 同址兜底命中）：ip:port 不能
      // 证明是同一实体，作废继承身份，重取指纹重新解析（P2-4 防同址冒名）。
      group.needsRefetchOnReconnect = true;
      return;
    }
    group.fingerprint = prev.fingerprint;
    group.canonicalId = prev.canonicalId;
    group.confidence = prev.confidence;
    group.identitySource = prev.identitySource;
  }

  // -----------------------------------------------------------------------
  // 步骤 c：身份解析
  // -----------------------------------------------------------------------

  private async resolveGroup(group: RuntimeGroup): Promise<void> {
    const serialHint = this.serialHint(group);

    // 继承自上一 tick 的身份默认沿用（指纹缓存命中，端口/成员形态变化不重取）。
    // 例外 1：缓存指纹的序列号与本组序列号提示冲突（同一 ip:port 换了一台机），
    // 继承来的归属不可信，作废后重取指纹重新解析（任务书：序列号变必须重取）。
    // 例外 2：endpoint-only 重连且成员不连续（inheritPrev 置位），ip:port
    // 不是硬件身份，同样作废继承、强制重取（P2-4）。
    if (group.canonicalId && !group.needsRefetchOnReconnect) {
      const cachedSerial = group.fingerprint ? sentinelToNull(group.fingerprint.serialno) : null;
      if (serialHint !== null && cachedSerial !== null && cachedSerial !== serialHint) {
        group.canonicalId = null;
        group.confidence = null;
        group.identitySource = null;
        group.pendingReason = null;
        group.fingerprint = null;
      } else {
        return;
      }
    }
    if (group.needsRefetchOnReconnect) {
      group.canonicalId = null;
      group.confidence = null;
      group.identitySource = null;
      group.pendingReason = null;
      group.fingerprint = null;
    }

    const state = this.strongestState(group.rawStates);
    if (state === 'unauthorized') {
      // 方案 §3.2 规则 4：未授权不取指纹、不落定（即使有 mdns 名也不预绑）
      group.pendingReason = 'unauthorized';
      return;
    }
    if (state === 'offline') {
      group.pendingReason = null;
      return;
    }
    if (state !== 'device') {
      // recovery/sideload/unknown 等：不取指纹，卡 resolving
      group.pendingReason = 'resolving';
      return;
    }

    // state=device：缺失指纹、指纹序列号与 mDNS/USB 序列号提示不一致、或
    // endpoint-only 重连被 inheritPrev 标记时重取
    let fp = group.fingerprint;
    const needFetch =
      !fp || (serialHint !== null && fp.serialno !== null && fp.serialno !== serialHint);
    if (group.needsRefetchOnReconnect || needFetch) {
      const timeoutMs =
        group.kind === 'usb'
          ? undefined // 发现层默认 5000ms
          : WIRELESS_FINGERPRINT_TIMEOUT_MS;
      // 注入的假 discovery 可能 reject；真实发现层永不抛，这里双重兜底，
      // 绝不让一次指纹失败炸掉整个 tick（失败按“指纹缺失”走预绑定/pending）。
      try {
        const r = await this.discovery.readFingerprint(group.canonicalSerial, 'device', timeoutMs);
        if (r.ok && r.fingerprint) {
          fp = r.fingerprint;
          group.fingerprint = fp;
        }
      } catch {
        fp = group.fingerprint;
      }
      // 重连重取是一次性闸门：本 tick 已取过（无论成败），后续 tick
      // 成员连续后回归普通缓存路径。
      group.needsRefetchOnReconnect = false;
    }

    // 指纹在场：先走 T1 规则
    if (fp) {
      const resolved = resolveIdentity(fp);
      // 硬性冲突（ro.serialno 与 ro.boot.serialno 不一致）：卡 pending，
      // 不污染任何 canonical（方案 §7）。
      if (resolved.confidence === 'conflict' && fp.serialno !== null) {
        group.pendingReason = 'identity-conflict';
        return;
      }
      if (resolved.canonicalId) {
        group.canonicalId = resolved.canonicalId;
        group.confidence = resolved.confidence;
        group.identitySource = resolved.source;
        return;
      }
    }

    // 指纹缺失（ROM 读不到/超时/失败）：mDNS 名可预绑定 canonical
    // （parseMdnsServiceName 已保证只可能是 connect 服务）。
    if (serialHint) {
      group.canonicalId = `android:${serialHint}`;
      group.confidence = 'high';
      group.identitySource = 'serialno';
      return;
    }
    group.pendingReason = fp ? 'identity-conflict' : 'resolving';
  }

  /** 硬件序列号提示：mDNS 名内嵌段优先；USB 裸序列号本身 */
  private serialHint(group: RuntimeGroup): string | null {
    if (group.mdnsSerialHint) return group.mdnsSerialHint;
    if (group.kind === 'usb') return sentinelToNull(group.canonicalSerial);
    // 合并组里若有 USB 成员（理论上不会与无线同址，保守支持）
    const usbMember = group.members.find((m) => classifyTransportKind(m) === 'usb');
    return usbMember ? sentinelToNull(usbMember) : null;
  }

  private strongestState(states: readonly RawTransportState[]): RawTransportState {
    if (states.includes('device')) return 'device';
    if (states.includes('unauthorized')) return 'unauthorized';
    if (states.includes('offline')) return 'offline';
    return states[0] ?? 'unknown';
  }

  // -----------------------------------------------------------------------
  // 步骤 e：持久化
  // -----------------------------------------------------------------------

  /**
   * 持久化一台 canonical 本 tick 的在线组。
   *
   * **安全闸顺序（P1-2）**：owner 碰撞判定必须先于 upsertDevice——
   * 一个全新 canonical 的所有组都发现其 canonicalSerial 已归属别的
   * canonical 时，绝不能先建出空壳设备行再拒组（否则会发出 transports
   * 为空的 device-online，紧接着又发 identity-conflict 的 device-pending，
   * 自相矛盾）。
   *
   * @returns 实际接受并落库的组（空数组 = 全部被 owner 冲突拒绝，未建设备、
   *          未 touchSeen）；仓储硬失败返回 null（调用方按本 tick 不可信处理）。
   */
  private persistOnlineGroups(
    canonicalId: string,
    onlineGroups: readonly RuntimeGroup[],
    errors: string[],
  ): RuntimeGroup[] | null {
    try {
      // 1) 安全闸先于一切写入：规范 serial 已持久化到**别的** canonical
      // （异常换主板/错绑/同址换设备）时 upsertTransport 不会改指，这里转
      // identity-conflict，指纹也不许写进错的设备，绝不制造分裂归属。
      // 被拒组的 serial 不进 onlineSerials，若它上 tick 在本 canonical 名下
      // 在线，本 tick 的 markTransportsOfflineExcept 会把它标 offline
      // （owner 是别的 canonical 时由该 owner 的扫描覆盖），绝不残留 online。
      const accepted: RuntimeGroup[] = [];
      for (const group of onlineGroups) {
        const owner = this.repo.getCanonicalByTransport(group.canonicalSerial);
        if (owner && owner.canonicalId !== canonicalId) {
          group.canonicalId = null;
          group.pendingReason = 'identity-conflict';
          continue;
        }
        accepted.push(group);
      }
      if (accepted.length === 0) return [];

      // 2) 多组同 canonical（USB+无线）只建设备一次；取最高置信身份来源
      const head = accepted.slice().sort((a, b) => {
        const rank = (c: IdentityConfidence | null) => (c === 'high' ? 0 : c === 'medium' ? 1 : 2);
        return rank(a.confidence) - rank(b.confidence);
      })[0];

      const existing = this.repo.getDevice(canonicalId);
      if (!existing) {
        const input: UpsertDeviceInput = head.confidence
          ? { confidence: head.confidence, identitySource: head.identitySource }
          : {};
        this.repo.upsertDevice(canonicalId, input);
      }

      // 3) 逐组写指纹 / transport / 心跳
      for (const group of accepted) {
        if (group.fingerprint) {
          this.repo.updateFingerprint(canonicalId, {
            serialno: group.fingerprint.serialno,
            androidId: group.fingerprint.androidId,
            manufacturer: group.fingerprint.manufacturer,
            model: group.fingerprint.model,
          });
        }
        this.repo.upsertTransport(
          group.canonicalSerial,
          canonicalId,
          group.kind,
          group.endpoint ? formatEndpoint(group.endpoint) : null,
          'online',
        );
        this.repo.touchSeen(canonicalId);
      }

      // 4) 同址合并掉的其他 raw 行（含 mDNS 服务别名）也算“本 tick 在线”，
      // 防止被误标 offline（它们不各自落库，但命令名仍可达，作为主行别名存在）。
      const onlineSerials = accepted.flatMap((g) => [
        ...g.members,
        ...g.serviceAliases,
      ]);
      this.repo.markTransportsOfflineExcept(canonicalId, onlineSerials);
      // P2-6：刚被标 offline 的本 canonical 名下 serial 清掉 health 失败计数。
      this.clearHealthFailuresForDevice(canonicalId, onlineSerials);
      return accepted;
    } catch (err) {
      errors.push(`persist ${canonicalId} 失败：${errorMessage(err)}`);
      return null;
    }
  }

  /**
   * 清掉指定 canonical 名下、本 tick 不在线 serial 的 health 连续失败计数
   * （P2-6：transport/设备转 offline 后计数不得永久残留，回连时带旧计数
   * 会把一次新连接误判成“已判死”）。读库失败静默跳过——计数残留不致命。
   */
  private clearHealthFailuresForDevice(canonicalId: string, onlineSerials: readonly string[]): void {
    if (this.healthFailures.size === 0) return;
    let rows: TransportRow[];
    try {
      rows = this.repo.listTransports(canonicalId);
    } catch {
      return;
    }
    const online = new Set(onlineSerials);
    for (const row of rows) {
      if (!online.has(row.transport_serial)) this.healthFailures.delete(row.transport_serial);
    }
  }

  /** 设备整体转 offline（离线扫描路径）：清掉其名下全部 serial 的失败计数（P2-6） */
  private clearHealthFailures(canonicalIds: readonly string[]): void {
    if (this.healthFailures.size === 0 || canonicalIds.length === 0) return;
    for (const canonicalId of canonicalIds) {
      let rows: TransportRow[];
      try {
        rows = this.repo.listTransports(canonicalId);
      } catch {
        continue;
      }
      for (const row of rows) this.healthFailures.delete(row.transport_serial);
    }
  }

  // -----------------------------------------------------------------------
  // 步骤 f+g：选路 + health 判死 + 冻结
  // -----------------------------------------------------------------------

  /**
   * 计算指定 canonical 的 active（公开供 T4/T5 在需要时显式重选）。
   * 冻结期间不切换：记录待切换，返回当前 active；解冻后下次调用生效。
   *
   * 仓储读取失败（SQLITE_BUSY/IO）时返回 null（本 tick 无可用 active），
   * **绝不抛错**：tick 对每台设备单独容错（P1-1）。
   */
  async selectActive(canonicalId: string): Promise<string | null> {
    let rows: TransportRow[];
    try {
      rows = this.repo.listTransports(canonicalId).filter((r) => r.state === 'online');
    } catch {
      this.activeByDevice.set(canonicalId, null);
      return null;
    }
    if (rows.length === 0) {
      this.activeByDevice.set(canonicalId, null);
      return null;
    }
    let ranked: TransportRow[];
    try {
      ranked = this.rankTransports(rows, canonicalId);
    } catch {
      this.activeByDevice.set(canonicalId, null);
      return null;
    }
    const current = this.activeByDevice.get(canonicalId) ?? null;
    const preferred = ranked[0]?.transport_serial ?? null;

    // 偏好过滤后没有可选通道（如 usb-only 但只剩无线）：active 置空，
    // 不许违反 route_preference 留在旧路上。
    if (!preferred) {
      this.activeByDevice.set(canonicalId, null);
      return null;
    }

    const currentEligible = current !== null && ranked.some((r) => r.transport_serial === current);
    let desired = preferred;

    const checkHealth = async (serial: string): Promise<boolean> => {
      if (!this.health) return true; // 不注入 health：在线即健康
      try {
        return await this.health(serial);
      } catch {
        return false;
      }
    };

    if (currentEligible && current === preferred) {
      // 当前路仍是最优：health 成功则不动；连续 3 次 false 判死后换热备。
      if (await checkHealth(current)) {
        this.healthFailures.set(current, 0);
      } else {
        const fails = (this.healthFailures.get(current) ?? 0) + 1;
        this.healthFailures.set(current, fails);
        if (fails >= HEALTH_DEATH_THRESHOLD) {
          const standby = ranked.find((r) => r.transport_serial !== current);
          if (standby) {
            desired = standby.transport_serial;
            this.healthFailures.set(current, 0);
            this.healthFailures.set(desired, 0);
          }
          // 无热备：不切，active 保留（设备仍可能靠这条路恢复，
          // 全部离线由 tick 的离线路径另发 device-offline）。
        }
      }
    } else if (currentEligible && current !== preferred) {
      // 更优通道出现（USB 插上 / 同级更新者）。D1 抢占，护栏一条：
      // 高优路是第一次见到的新 active：注入了 health 就探一次，
      // 当场 false 不抢（连续计数，防止对抖动新路的反复横跳）。
      //
      // T6 最小修正（删去原护栏 1「current 被 health 判死过 ⇒ 不抢占」）：
      // 生产接线 health 后该护栏把真机报障（无线优先→坏 Wi-Fi 判死→换回
      // USB 优先）钉死成永久死锁——唯一能攒出 current failures≥3 的路径是
      // branch1 无热备累积，而本分支只探 preferred、永不探 current，
      // 「直到下轮探测恢复清零」的前提不成立，active 永远留在已判死的路。
      // 该护栏在旧代码中为死代码（无 health 注入时 failures 恒 0），
      // 未被任何单测钉死；删除后判死/换热备/冻结语义（branch1/2 其余）不变。
      const preferredHealthy = await checkHealth(preferred);
      if (!preferredHealthy) {
        this.healthFailures.set(preferred, (this.healthFailures.get(preferred) ?? 0) + 1);
      }
      if (!preferredHealthy) {
        desired = current;
      }
    }

    const freeze = this.frozenByDevice.get(canonicalId);
    if (freeze?.frozen) {
      // 冻结期（T7 通话中）：不切换，只记待切换，返回当前 active。
      if (desired && desired !== current) freeze.pendingSerial = desired;
      return current;
    }
    if (!freeze?.frozen && freeze?.pendingSerial) {
      // 解冻瞬间：若冻结期记过待切换且目标仍在线可用，立即补切。
      if (ranked.some((r) => r.transport_serial === freeze.pendingSerial)) {
        desired = freeze.pendingSerial;
      }
      freeze.pendingSerial = null;
    }
    if (desired && desired !== current) {
      this.activeByDevice.set(canonicalId, desired);
    }
    // 判死后无热备、或冻结期留在原路上：health 失败计数继续随 tick 累积，
    // 一旦热备出现/探测恢复，上面的分支会自然把它清掉或选回。
    return desired;
  }

  /**
   * D1 选路排序：usb > wifi-mdns > wifi-ip；同级 connectedAt（连续在线起始
   * 时钟，即“最近出现”语义）新者胜；再同级按 serial 字典序稳定。
   * route_preference：usb-only 只留 USB；wireless-only 只留无线（mDNS>IP）。
   */
  private rankTransports(rows: readonly TransportRow[], canonicalId: string): TransportRow[] {
    const preference: RoutePreference =
      this.repo.getDevice(canonicalId)?.route_preference ?? 'usb-first';
    // serial（含同址合并的成员名/服务别名）→ 本组连续在线起始时钟
    const liveConnectedAt = new Map<string, number>();
    for (const group of this.currentGroups) {
      for (const name of [group.canonicalSerial, ...group.members, ...group.serviceAliases]) {
        liveConnectedAt.set(name, group.connectedAt);
      }
    }
    return rows
      .filter((r) => {
        const kind = r.kind ?? 'unknown';
        if (preference === 'usb-only') return kind === 'usb';
        if (preference === 'wireless-only') return kind === 'wifi-mdns' || kind === 'wifi-ip';
        return true;
      })
      .slice()
      .sort((a, b) => {
        const ka = KIND_RANK[a.kind ?? 'unknown'] ?? KIND_RANK.unknown;
        const kb = KIND_RANK[b.kind ?? 'unknown'] ?? KIND_RANK.unknown;
        if (ka !== kb) return ka - kb;
        const ta = liveConnectedAt.get(a.transport_serial) ?? 0;
        const tb = liveConnectedAt.get(b.transport_serial) ?? 0;
        if (ta !== tb) return tb - ta; // 新者胜
        return a.transport_serial < b.transport_serial ? -1 : 1;
      });
  }

  private async evaluateActive(
    canonicalId: string,
    onlineGroups: readonly RuntimeGroup[],
    result: TickResult,
  ): Promise<void> {
    const from = this.activeByDevice.get(canonicalId) ?? null;
    this.currentGroups = onlineGroups;
    const to = await this.selectActive(canonicalId);
    if (to && to !== from) {
      result.changedActive.push({ canonicalId, from, to });
    }
  }

  // -----------------------------------------------------------------------
  // 折叠视图（T4 UI/IPC 直接消费）
  // -----------------------------------------------------------------------

  /** 每台物理机一项；transports 为该 canonical 全部库行（含 offline，明细展开用） */
  listPhysicalDevices(): PhysicalDeviceView[] {
    const rowsByDevice = new Map<string, TransportRow[]>();
    for (const row of this.repo.listTransports()) {
      const list = rowsByDevice.get(row.canonical_id) ?? [];
      list.push(row);
      rowsByDevice.set(row.canonical_id, list);
    }
    const liveBySerial = new Map<string, RuntimeGroup>();
    for (const group of this.prevGroups.values()) {
      for (const member of [...group.members, ...group.serviceAliases]) {
        liveBySerial.set(member, group);
      }
    }

    return this.repo.listDevices().map((device) => {
      const rows = rowsByDevice.get(device.canonical_id) ?? [];
      const status = this.statusByDevice.get(device.canonical_id);
      const online = status === 'online';
      return {
        canonicalId: device.canonical_id,
        displayName: displayNameOf(device),
        ownNumber: device.own_number ?? null,
        ownNumber2: device.own_number2 ?? null,
        confidence: device.confidence,
        online,
        activeTransportSerial: online ? this.activeByDevice.get(device.canonical_id) ?? null : null,
        routePreference: device.route_preference,
        transports: rows.map((r) => this.toSummary(r, liveBySerial)),
      };
    });
  }

  /**
   * 本 tick 仍卡 pending（未授权/冲突/解析中）的 transport，T4 灰显行用。
   * 与事件阶段同一口径（P2-1）：最强 raw state 为 offline 的组不进 pending
   * 视图——offline 只是暂不可达，不得兜底成 resolving。
   */
  listPendingTransports(): PendingTransportView[] {
    const out: PendingTransportView[] = [];
    for (const group of this.prevGroups.values()) {
      if (group.canonicalId) continue;
      if (this.strongestState(group.rawStates) === 'offline') continue;
      const reason = group.pendingReason ?? 'resolving';
      out.push({
        transportSerial: group.canonicalSerial,
        reason,
        kind: group.kind,
        endpoint: group.endpoint ? formatEndpoint(group.endpoint) : null,
        aliases: this.allAliases(group),
      });
    }
    return out;
  }

  private allAliases(group: RuntimeGroup): string[] {
    const aliases: string[] = [];
    for (const name of [...group.serviceAliases, ...group.members]) {
      if (name !== group.canonicalSerial && !aliases.includes(name)) aliases.push(name);
    }
    return aliases;
  }

  private toSummary(
    row: TransportRow,
    liveBySerial: Map<string, RuntimeGroup>,
  ): TransportSummary {
    const live = liveBySerial.get(row.transport_serial);
    // 同址合并时主行（如 mDNS 名）会以自己的名字持久化，aliases 不得
    // 再把自己的 serial 列一遍（否则 UI 上 serial 与别名重复）。
    const aliases = live
      ? this.allAliases(live).filter((name) => name !== row.transport_serial)
      : [];
    return {
      serial: row.transport_serial,
      kind: row.kind ?? 'unknown',
      endpoint: row.endpoint,
      state: row.state ?? 'offline',
      lastSeenAt: row.last_seen_at ?? null,
      aliases,
    };
  }

  private unresolvedSummary(group: RuntimeGroup, _reason: DevicePendingReason): TransportSummary {
    return {
      serial: group.canonicalSerial,
      kind: group.kind,
      endpoint: group.endpoint ? formatEndpoint(group.endpoint) : null,
      // 未授权/冲突/解析中的行在 adb 里是“见得到但不可用”，对 UI 统一呈现 pending
      state: 'pending',
      // pending 组尚未落库（无 device_transports 行），没有 last_seen_at；
      // 给当前时钟兜底会让视图误以为有持久化时间戳，故置 null。
      lastSeenAt: null,
      aliases: this.allAliases(group),
    };
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
