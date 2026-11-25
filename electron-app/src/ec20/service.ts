/**
 * EC20 服务（P1-S1）：进程内状态机 + 初始化 + 10s 状态刷新 + needs-reinit 恢复。
 *
 * 状态机（任务书 §3 S1）：
 *   absent → discovering → connecting → ready
 *   ready --(命令超时/io-error)--> needs-reinit --(close→重新枚举→重开→重放)--> ready
 *   重试耗尽 / 配置性失败 → error；宿主退出 → stopped
 *
 * 硬契约：
 *  - 初始化只发 ATE0 / CMEE=2 / ATI / AT+GSN / CPIN? / CSQ / CEREG? / COPS? /
 *    QURCCFG 读取；**绝不写 CFUN/usbcfg/QURCCFG、不拨号、不发短信**；
 *  - QURCCFG 的 urcport 不是 usbat 时 fail-loud（否则 RING/+CMTI/+CDS 不会到本口）；
 *  - IMEI 必须 15 位才 upsert（D1 store 单口），否则 typed imei-invalid；
 *  - 10s 刷新单飞（AtEngine 天然串行 + 本层 in-flight 闩）；
 *  - 命令超时/io-error：close → **重新枚举**（COM 号可能变化）→ 重开 → 重放初始化；
 *    有界退避；绝不把失败命令盲发一遍；
 *  - **absent 不是终点（P1-2）**：每 absentPollMs（默认 5s）只重新枚举一次（不开串口、
 *    不消耗重连预算）；stop() 取消它；系统 resume 由宿主调 wake() 主动重连；
 *  - **error 也不是终点（EC20 重连自愈）**：needs-reinit 退避耗尽 → error/reinit-exhausted
 *    后仍排同一 5s 低成本发现轮询；缺席期间如实保持 error（不伪装 absent/discovering，
 *    不清 lastError），发现端口即清零重试预算并自动重连；stop()/reconnect() 取消它。
 *  - **有界 IO（P2-d）**：listPorts/openTransport 都有可注入超时（默认 10s），
 *    驱动挂起不会让 discovering/connecting 永挂；超时后迟到的串口句柄立刻释放；
 *  - **reconnect 单飞（P2-g）**：并发调用共用同一次尝试（双击不并发跑两路）；
 *  - **身份与会话绑定（P2-b/c）**：每次尝试开始先清空旧身份；落库失败清 device 行；
 *    stop() 清空身份——模块互换绝不把旧显示名/号码配到新 IMEI 上；
 *  - 全部依赖注入（transport/discovery/store/timer），单测零真实串口/生产库/网络；
 *  - start() 永不 throw：失败写进 status.state/lastError（app 不因 EC20 崩）。
 *
 * 本卡不做短信/通话/音频（S2/S3）。
 */
import {
  createAtEngine,
  type AtCommandResult,
  type AtEngine,
  type AtTimer,
  type CommandOptions,
  type NeedsReinitInfo,
  type UrcEvent,
} from './atEngine.js';
import { discoverEc20AtPort, Ec20DiscoveryError, type ListPortsFn, type Ec20PortMatch } from './discovery';
import {
  listSerialPorts,
  openSerialTransport,
  type SerialTransport,
} from './serialTransport';
import {
  getEc20Device,
  getEc20SimProfile,
  getEc20SimProfileByIccid,
  listEc20Devices,
  markEc20Seen,
  maskImei,
  migrateEc20SimProfile,
  setEc20RecordingEnabled,
  setEc20SimPhone,
  upsertEc20Device,
  ec20DisplayName,
  type Ec20DeviceRow,
  type Ec20SeenPatch,
  type Ec20SimProfileRow,
  type MigrateEc20SimProfileInput,
  type SetEc20SimPhoneInput,
  type UpsertEc20DeviceInput,
} from './store';
import {
  createSmsSendFailureResult,
  type Ec20SmsSendInput,
  type Ec20SmsSendResult,
} from './smsOutbound';
import {
  ec20CallFailure,
  ec20CallIdleState,
  type Ec20CallActionResult,
  type Ec20CallContext,
  type Ec20CallController,
  type Ec20CallDialInput,
  type Ec20CallStateView,
} from './callTypes';
import {
  parseAtiFirmware,
  parseCereg,
  parseCimi,
  parseCnum,
  parseCopsOperator,
  parseCpin,
  parseCsq,
  parseImei,
  parseQccid,
  parseQurcCfgPort,
  projectEc20DeviceView,
  projectEc20Status,
  type Ec20DeviceListEnvelope,
  type Ec20DeviceView,
  type Ec20Status,
} from './status';
import {
  setEc20RecordingEnabledWithStore,
  type Ec20RecordingControlStore,
  type Ec20SetRecordingEnabledInput,
  type Ec20SetRecordingEnabledResult,
} from './recordingControl';
import {
  deriveSimIdentity,
  projectSimIdentity,
  resolveEffectivePhone,
  resolveSimIdentityTransition,
  validateOwnPhone,
  type Ec20PhoneSource,
  type Ec20SimIdentity,
  type Ec20SimIdentityResolution,
  type Ec20SimIdentityView,
} from './simIdentity';

/* ============================== 默认参数（单一出处） ============================== */

/** 状态刷新周期（任务书：10s）。 */
export const EC20_REFRESH_INTERVAL_MS = 10_000;
/** needs-reinit 退避：base * 2^attempt，封顶 max。 */
export const EC20_BACKOFF_BASE_MS = 1_000;
export const EC20_BACKOFF_MAX_MS = 8_000;
/** 自动重连尝试上限（超过 → error；仍保留低成本发现轮询，模块重插后自愈）。 */
export const EC20_MAX_REINIT_ATTEMPTS = 3;
/**
 * 低成本发现周期（P1-2 / 重连自愈）：模块随时可能被插入，缺席或重连耗尽后
 * 只做低成本枚举轮询。
 * 只 list 串口（不开串口、不建 transport、不消耗重连预算）。
 */
export const EC20_ABSENT_POLL_MS = 5_000;
/**
 * 单次 IO（串口枚举 / 打开）的等待上限（P2-d）：驱动挂起时必须有界失败，
 * 否则 discovering/connecting 永挂、界面永远转圈且用户无法重试。
 */
export const EC20_IO_TIMEOUT_MS = 10_000;
/**
 * 退出总预算（P1-3）：含通话控制器 shutdown（停采/封 WAV/写库/CHUP/QPCMV）与关串口。
 * main before-quit 另有 5s 硬上限；本层 4.5s 留 0.5s 给宿主日志/收尾。
 */
export const EC20_SERVICE_STOP_TIMEOUT_MS = 4_500;
/** 重连/needs-reinit 断线时收尾通话控制器的预算（比退出短，避免拖慢重连）。 */
export const EC20_CALL_DETACH_TIMEOUT_MS = 2_000;

/** 真实计时器（测试注入假件；Node setTimeout 返回 Timeout，按 AtTimer 契约收为 number）。 */
const systemAtTimer: AtTimer = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms) as unknown as number,
  clearTimeout: (id) => globalThis.clearTimeout(id),
};

/* ============================== 注入端口 ============================== */

/** 设备持久化单口（生产 = D1 store；测试 = 内存假件）。 */
export interface Ec20DeviceStorePort {
  getDevice(imei: string): Ec20DeviceRow | null;
  upsertDevice(input: UpsertEc20DeviceInput): Ec20DeviceRow;
  markSeen(imei: string, patch?: Ec20SeenPatch): Ec20DeviceRow;
  /** 全部已登记设备行（含缺席/离线；`ec20:list` 的唯一读数口，SQL 只在 store.ts）。 */
  list(): Ec20DeviceRow[];
  /** 每设备录音开关（2026-11-25）：只写 record_enabled，不改 enabled。 */
  setRecordingEnabled(imei: string, enabled: boolean): Ec20DeviceRow;
  /** SIM 档案读写（2026-11-25）：SQL 只经 store.ts；完整 SIM 身份不跨 IPC。 */
  getSimProfile(simKey: string): Ec20SimProfileRow | null;
  getSimProfileByIccid(iccid: string): Ec20SimProfileRow | null;
  setSimPhone(input: SetEc20SimPhoneInput): Ec20SimProfileRow;
  /** IMSI 兜底档案 → ICCID 优先 key 的 alias（目标号码优先，删除旧行）。 */
  migrateSimProfile(input: MigrateEc20SimProfileInput): Ec20SimProfileRow | null;
}

export type Ec20OpenTransportFn = (path: string) => Promise<SerialTransport>;

/** 入站短信控制器拿到的连接上下文（生产 = smsInbound 控制器；测试 = 假件）。 */
export interface Ec20InboundSmsContext {
  /** 完整 IMEI（控制器据此派生 device_id/android_id；不跨 IPC） */
  imei: string;
  /** D1 display_name（或尾号兜底）：推送展示/日志的唯一来源 */
  displayName: string;
  /** AT 口 pnpId（P1-S3a 音频端点解析用；短信控制器不消费） */
  atPnpId?: string | null;
  /** ready 守卫的 AT 命令口：stop/reinit 后立即 rejected，不再写串口 */
  command: (cmd: string, opts?: CommandOptions) => Promise<AtCommandResult>;
  /** 本连接尝试是否仍有效（stop/reinit 后 false） */
  isAlive: () => boolean;
}

/**
 * 入站短信控制器生命周期（P1-S2a）：
 *  - ready 时 start()：配置 CMGF/CNMI 并补收 CMGL=4；
 *  - URC 经 AtEngine.onUrc 派发到 handleUrc；
 *  - stop/reinit/error 时 dispose()：此后不得再写库/删设备侧消息。
 */
export interface Ec20InboundSmsController {
  start(): Promise<void>;
  handleUrc(e: UrcEvent): void | Promise<void>;
  dispose(): void;
}

/**
 * 出站短信控制器拿到的连接上下文（P1-S2b）：与入站同形（IMEI 只在进程内，
 * command 带 ready 守卫，isAlive 在 stop/reinit 后立即为 false）。
 */
export type Ec20OutboundSmsContext = Ec20InboundSmsContext;

/**
 * 出站短信控制器生命周期（P1-S2b）：
 *  - ready 时 start()：补发 status='pending' 的 outbox（submitted 绝不重发）；
 *  - sendSms 由 IPC 触发，永不 throw（结果在信封里）；
 *  - stop/reinit/error 时 dispose()：此后不再下发任何 AT 命令。
 */
export interface Ec20OutboundSmsController {
  start(): Promise<void>;
  sendSms(input: Ec20SmsSendInput): Promise<Ec20SmsSendResult>;
  dispose(): void;
}

export type Ec20RenameResult =
  | { ok: true; status: Ec20Status }
  | { ok: false; error: string };

/** `ec20:simPhoneSet` 入参：空串/纯空白 = 清空（但当前必须能识别 SIM 身份）。 */
export interface Ec20SimPhoneSetInput {
  phone: string;
}

/**
 * `ec20:simPhoneSet` 的返回形状（IPC 五层契约：types.d.ts type-only 转发）。
 * 失败不伪造成功；成功返回写后 status（有效号码/source/脱敏 SIM 身份立即反映）。
 */
export type Ec20SimPhoneSetResult =
  | { ok: true; status: Ec20Status }
  | { ok: false; error: string };

export interface Ec20ServiceOptions {
  /** 串口枚举（缺省 = serialport.list 的惰性适配） */
  listPorts?: ListPortsFn;
  /** 打开传输（缺省 = serialTransport.openSerialTransport） */
  openTransport?: Ec20OpenTransportFn;
  /** 设备 store（缺省 = D1 store 适配器；测试注入假件或临时库） */
  store?: Ec20DeviceStorePort;
  /** 计时器（刷新/退避/缺席轮询/引擎超时共用；测试注入假件） */
  timer?: AtTimer;
  refreshIntervalMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  maxReinitAttempts?: number;
  /** absent 时重新枚举周期（P1-2，默认 EC20_ABSENT_POLL_MS；测试注入短值） */
  absentPollMs?: number;
  /** listPorts/openTransport 的等待上限（P2-d，默认 EC20_IO_TIMEOUT_MS） */
  ioTimeoutMs?: number;
  /** 状态变化回调（IPC/日志）；回调异常绝不影响服务 */
  onStatus?: (status: Ec20Status) => void;
  /**
   * P1-S2a：入站短信控制器工厂。每次 ready 装配一次（新连接 = 新控制器）；
   * 缺省不装配（S2a 之前的宿主/单测零行为变化）。工厂抛错或 start() 失败只记录
   * onInboundError，绝不改变服务状态机（短信功能故障 ≠ 模块不可用）。
   */
  createInboundSms?: (ctx: Ec20InboundSmsContext) => Ec20InboundSmsController | null;
  /** 入站控制器构造/start/handleUrc 异常出口（不得回调抛穿引擎） */
  onInboundError?: (error: Error) => void;
  /**
   * P1-S2b：出站短信控制器工厂。每次 ready 装配一次（新连接 = 新控制器）；
   * 缺省不装配（不改变既有宿主/单测行为）。工厂抛错或 start() 失败只记录
   * onOutboundError，绝不改变服务状态机（短信故障 ≠ 模块不可用）。
   */
  createOutboundSms?: (ctx: Ec20OutboundSmsContext) => Ec20OutboundSmsController | null;
  /** 出站控制器构造/start/sendSms 异常出口（不得回调抛穿引擎） */
  onOutboundError?: (error: Error) => void;
  /**
   * P1-S3a：通话控制器工厂。每次 ready 装配一次（新连接 = 新控制器）；
   * 缺省不装配（S3a 之前的宿主/单测零行为变化）。工厂抛错或 start() 失败只记录
   * onCallError，绝不改变服务状态机（通话故障 ≠ 模块不可用）。
   */
  createCall?: (ctx: Ec20CallContext) => Ec20CallController | null;
  /** 通话控制器构造/start/动作异常出口（不得回调抛穿引擎） */
  onCallError?: (error: Error) => void;
}

export interface Ec20Service {
  /** 启动（幂等）。永不 throw：失败信息在返回的 status 里。 */
  start(): Promise<Ec20Status>;
  /**
   * 停止（幂等，可 await，有界）：先 await 通话控制器 shutdown（停采→封 WAV→写库
   * →CHUP→QPCMV=0），再关串口/清定时器/清空设备身份、state=stopped。
   * 总预算 EC20_SERVICE_STOP_TIMEOUT_MS，永不 reject/吊死。
   */
  stop(): Promise<void>;
  /** 手动重连：重新枚举/打开/重放初始化，重置退避计数。并发调用单飞（P2-g）。 */
  reconnect(): Promise<Ec20Status>;
  /**
   * 系统恢复（宿主 powerMonitor 'resume'）：睡眠后 COM 栈可能重建，主动重新枚举重连。
   * 永不 throw / 永不 reject；停止态是安全 no-op（不擅自拉起已停的服务）。
   */
  wake(): Promise<Ec20Status>;
  /** 立即刷新一次（单飞；生产中由 10s 定时器驱动）。 */
  refreshNow(): Promise<Ec20Status>;
  /**
   * P1-S2b：发送短信（IPC 唯一入口）。永不 throw / 永不 reject：
   * 未就绪、校验失败、串口错误都收敛成 {ok:false,...} 信封。
   */
  sendSms(input: Ec20SmsSendInput): Promise<Ec20SmsSendResult>;
  /** P1-S3a：实时通话视图（控制器缺席 = 合法 idle 快照，绝不 throw 到 IPC） */
  getCallState(): Ec20CallStateView;
  /** P1-S3a：接听/拒接/挂断/拨号（IPC 唯一入口；永不 throw，结果在信封里） */
  answerCall(): Promise<Ec20CallActionResult>;
  rejectCall(): Promise<Ec20CallActionResult>;
  hangupCall(): Promise<Ec20CallActionResult>;
  dialCall(input: Ec20CallDialInput): Promise<Ec20CallActionResult>;
  getStatus(): Ec20Status;
  /**
   * 设备改名（EC20-U2/A3）：写 ec20_devices.display_name（唯一名称源），
   * 成功后立即刷新 status/list；未连接/空名/含完整 IMEI/持久化失败均回
   * {ok:false,error}，绝不 throw 到 IPC。当前连接期间已装配的控制器保留旧
   * displayName 快照，下一次 ready/重连统一使用新名（不伪造“所有历史行已改名”）。
   */
  renameDevice(displayName: string): Promise<Ec20RenameResult>;
  /**
   * 手工本机号码（2026-11-25）：绑定**当前 SIM 身份**（ICCID 优先/IMSI 兜底），
   * 绝不写 ec20_devices.phone_number / settings.ec20_phone_number。
   *  - 当前无 SIM 身份（QCCID/CIMI 都不可读）⇒ fail closed；
   *  - 空串/纯空白 = 清空（保留档案身份行）；
   *  - 号码校验只做 own-number 形态，不套紧急号码限制；
   *  - 永不 throw：失败收敛为 {ok:false,error}。
   */
  setSimPhone(input: Ec20SimPhoneSetInput): Promise<Ec20SimPhoneSetResult>;
  /**
   * 每设备通话录音开关（2026-11-25）：只写 ec20_devices.record_enabled。
   *  - 入参只带 imeiMasked（完整 IMEI 不跨 IPC），目标解析与连接开关同口径；
   *  - 与连接开关独立：设备 enabled=0 / 服务未连接也允许切换；
   *  - 当前活动设备切换后立即反映到 status（recordingEnabled）；
   *  - 永不 throw：失败收敛为 {ok:false,error}。
   */
  setRecordingEnabled(input: Ec20SetRecordingEnabledInput): Ec20SetRecordingEnabledResult;
  /**
   * 全部已登记设备（含缺席/离线；只读 D1 store，**不依赖活动串口**）。
   * 视图只带脱敏 IMEI——完整 IMEI 绝不跨 IPC。store 读取失败会抛出，由 IPC 层收敛成
   * {ok:false, devices:[], error}。
   */
  listDevices(): Ec20DeviceView[];
}

/** 配置性/契约性失败的机器可判别原因。 */
export type Ec20ServiceErrorCode =
  | 'imei-invalid'
  | 'urc-port-mismatch'
  | 'init-command-error'
  | 'reinit-exhausted'
  | 'discovery'
  | 'open-failed'
  | 'persist'
  /** 串口枚举/打开超过 ioTimeoutMs（驱动挂起，P2-d） */
  | 'io-timeout';

export class Ec20ServiceError extends Error {
  code: Ec20ServiceErrorCode;
  constructor(code: Ec20ServiceErrorCode, message: string) {
    super(message);
    this.name = 'Ec20ServiceError';
    this.code = code;
  }
}

/* ============================== 内部类型 ============================== */

interface InitData {
  imei: string;
  firmware: string | null;
  sim: string | null;
  /** AT+QCCID 读到的 ICCID（完整值只在进程内；未读到/不支持 = null） */
  iccid: string | null;
  /** AT+CIMI 读到的 IMSI（同上） */
  imsi: string | null;
  /** AT+CNUM 读到的本机号码（已归一；未读到 = null，绝不编造） */
  phone: string | null;
  signal: number | null;
  registrationStat: number | null;
  operator: string | null;
}

type InitOutcome =
  | { kind: 'ok'; data: InitData }
  | { kind: 'needs-reinit'; reason: 'command-timeout' | 'transport-error'; message: string }
  | { kind: 'fatal'; code: Ec20ServiceErrorCode; message: string }
  | { kind: 'stopped' };

/** 初始化序列内部控制流异常（只在 runInitSequence 内部传播并收敛为 InitOutcome）。 */
class InitAbort extends Error {
  outcome: Exclude<InitOutcome, { kind: 'ok' }>;
  constructor(outcome: Exclude<InitOutcome, { kind: 'ok' }>) {
    super(outcome.kind);
    this.name = 'InitAbort';
    this.outcome = outcome;
  }
}

function toMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function describeNeedsReinit(info: NeedsReinitInfo): string {
  if (info.reason === 'command-timeout') {
    return `AT 命令超时（${info.cmd ?? '未知命令'}）：串口状态不可信，重开并重放初始化`;
  }
  return `串口错误：${info.error ?? '未知 IO 错误'}，重开并重放初始化`;
}

/* ============================== store 适配器 ============================== */

/** D1 store 单口适配（SQL 只在 store.ts；本层零 SQL）。 */
export function createEc20StoreAdapter(dbPath?: string): Ec20DeviceStorePort {
  return {
    getDevice: (imei) => getEc20Device(imei, dbPath),
    upsertDevice: (input) => upsertEc20Device(input, dbPath),
    markSeen: (imei, patch) => markEc20Seen(imei, patch ?? {}, dbPath),
    list: () => listEc20Devices(dbPath),
    setRecordingEnabled: (imei, enabled) => setEc20RecordingEnabled(imei, enabled, dbPath),
    getSimProfile: (simKey) => getEc20SimProfile(simKey, dbPath),
    getSimProfileByIccid: (iccid) => getEc20SimProfileByIccid(iccid, dbPath),
    setSimPhone: (input) => setEc20SimPhone(input, dbPath),
    migrateSimProfile: (input) => migrateEc20SimProfile(input, dbPath),
  };
}

/**
 * 设备列表只依赖 store 的 list 读数口（测试可注入最小假件；生产 = D1 适配器）。
 * SIM 档案反查是可选能力：最小假件没有它时退化为「只看设备行」，绝不因此丢设备。
 */
export type Ec20DeviceListStore = Pick<Ec20DeviceStorePort, 'list'> &
  Partial<Pick<Ec20DeviceStorePort, 'getSimProfileByIccid'>>;

/**
 * 服务无关的设备列表读数口（P1-S1 polish）：服务 null/构造失败/停止时，
 * `ec20:list` 仍能列出持久化设备（离线设备必须可见——「服务没起来」≠「没有设备」）。
 * SQL 只在 store.ts、脱敏只在 status.ts，本函数只做组合。
 *
 * 2026-11-25：离线设备的有效号码按「设备行 CNUM（last-known）优先，其次该行
 * last-used ICCID 对应 SIM 档案的手工号码」投影；SIM 身份只出 masked。
 */
export function listPersistedEc20DeviceViews(
  store: Ec20DeviceListStore = createEc20StoreAdapter(),
): Ec20DeviceView[] {
  return store.list().map((row) => {
    const profile =
      typeof row.iccid === 'string' && row.iccid
        ? store.getSimProfileByIccid?.(row.iccid) ?? null
        : null;
    return projectEc20DeviceView(row, profile ? { profilePhone: profile.phone_number } : null);
  });
}

/**
 * `ec20:list` 的信封收敛（IPC 层零判空/零投影）：
 *  - 服务在（含 absent/needs-reinit/stopped 快照）：沿用 service.listDevices()；
 *  - 服务缺席（null/构造失败/已停止）：回退到持久化 store 读数口；
 *  - 读取失败：{ok:false, devices:[], error}（绝不回半份列表让人误以为设备丢了）。
 */
export function ec20DeviceListEnvelope(
  service: Pick<Ec20Service, 'listDevices'> | null,
  store?: Ec20DeviceListStore,
): Ec20DeviceListEnvelope {
  try {
    const devices = service ? service.listDevices() : listPersistedEc20DeviceViews(store);
    return { ok: true, devices };
  } catch (e) {
    return { ok: false, devices: [], error: toMessage(e) };
  }
}

/**
 * `ec20:setRecordingEnabled` 的信封收敛（IPC 唯一入口）。
 *  - 服务在：委派 service（解析/落库/刷新 status 同口）；
 *  - 服务缺席（连接停用后为 null）：直接经持久化 store 解析 + 落库，
 *    录音开关必须能在停用态切换；
 *  - 任何异常收敛为 {ok:false,error}，绝不 reject 到渲染层。
 */
export function ec20SetRecordingEnabledEnvelope(
  service: Pick<Ec20Service, 'setRecordingEnabled'> | null,
  input: unknown,
  store: Ec20RecordingControlStore = createEc20StoreAdapter(),
): Ec20SetRecordingEnabledResult {
  try {
    if (service) {
      return service.setRecordingEnabled(input as Ec20SetRecordingEnabledInput);
    }
    return setEc20RecordingEnabledWithStore(input, store);
  } catch (e) {
    return { ok: false, error: toMessage(e) };
  }
}

/* ============================== 服务 ============================== */

export function createEc20Service(options: Ec20ServiceOptions = {}): Ec20Service {
  const timer = options.timer ?? systemAtTimer;
  const listPorts: ListPortsFn = options.listPorts ?? listSerialPorts;
  const openTransportFn: Ec20OpenTransportFn =
    options.openTransport ?? ((path) => openSerialTransport({ path }));
  const store = options.store ?? createEc20StoreAdapter();
  const refreshIntervalMs = options.refreshIntervalMs ?? EC20_REFRESH_INTERVAL_MS;
  const backoffBaseMs = options.backoffBaseMs ?? EC20_BACKOFF_BASE_MS;
  const backoffMaxMs = options.backoffMaxMs ?? EC20_BACKOFF_MAX_MS;
  const maxReinitAttempts = options.maxReinitAttempts ?? EC20_MAX_REINIT_ATTEMPTS;
  const absentPollMs = options.absentPollMs ?? EC20_ABSENT_POLL_MS;
  const ioTimeoutMs = options.ioTimeoutMs ?? EC20_IO_TIMEOUT_MS;

  let state: Ec20Status['state'] = 'stopped';
  let active = false;
  let closed = true;
  /** 停止进行中：阻止新连接尝试，但保持 active/closed/state 让收尾 AT 仍可发出。 */
  let stopping = false;
  /** stop() 单飞（幂等；重复调用共用同一轮有界收尾）。 */
  let stopPromise: Promise<void> | null = null;
  /** 每次连接尝试递增；旧尝试的回调/在途命令据此失效（绝不串到新连接）。 */
  let attemptSeq = 0;

  let transport: SerialTransport | null = null;
  let engine: AtEngine | null = null;
  /** P1-S2a：当前连接的入站短信控制器（ready 装配；teardown 先 dispose 再清空） */
  let inbound: Ec20InboundSmsController | null = null;
  /** P1-S2b：当前连接的出站短信控制器（ready 装配；teardown 先 dispose 再清空） */
  let outbound: Ec20OutboundSmsController | null = null;
  /** P1-S3a：当前连接的通话控制器（ready 装配；teardown 先 dispose 再清空） */
  let callController: Ec20CallController | null = null;
  let refreshTimerId: number | null = null;
  let reinitTimerId: number | null = null;
  let absentTimerId: number | null = null;
  /**
   * 当前排队的低成本发现轮询语义（单一 5s 定时器槽位）：
   *  - 'absent'：模块缺席，state 如实为 absent；
   *  - 'error'：重连耗尽后的 error 恢复，缺席时保持 error/lastError 不变。
   */
  let discoveryPollKind: 'absent' | 'error' | null = null;
  let reinitAttempts = 0;
  let recoveryScheduled = false;
  let refreshInFlight = false;
  /** reconnect 单飞闩（P2-g）：双击不并发跑两路枚举/打开。 */
  let reconnectInFlight: Promise<Ec20Status> | null = null;

  let imei: string | null = null;
  let firmware: string | null = null;
  let sim: string | null = null;
  /** AT+CNUM 最后成功读到的本机号码（CNUM 权威；未读/失败保留上次值）。 */
  let cnumPhone: string | null = null;
  /**
   * 当前 SIM 的完整身份（含 ICCID/IMSI；只在进程内用于选档案/写库，
   * 绝不跨 IPC/日志——对外唯一出口是 projectSimIdentity 的 masked 视图）。
   */
  let simIdentity: Ec20SimIdentity | null = null;
  /** 当前 SIM 身份对应的手工号码档案（无身份/无档案 = null）。 */
  let simProfile: Ec20SimProfileRow | null = null;
  let signal: number | null = null;
  let operatorName: string | null = null;
  let registrationStat: number | null = null;
  let atPort: string | null = null;
  /** AT 口 pnpId（S3a 音频端点解析；随身份一起清空，绝不串到新模块） */
  let atPnpId: string | null = null;
  let lastError: string | null = null;
  let lastErrorCode: string | null = null;
  let lastSeenMs: number | null = null;
  let device: Ec20DeviceRow | null = null;

  /* ---------- 状态投影 ---------- */

  /**
   * 每设备录音开关的唯一解析（通话链 getter 与 status 投影共用同一事实）：
   *  - 内存行存在且属于目标 IMEI ⇒ 以内存行为准（切换后下一通/状态立即生效）；
   *  - 内存行缺失（如启动落库失败）⇒ 回读持久化行；
   *  - 无行/读失败/无 IMEI ⇒ false（fail closed：无法确认开关时绝不默认开录）。
   */
  function resolveRecordingEnabled(targetImei: string | null | undefined): boolean {
    if (device && (!targetImei || device.imei === targetImei)) {
      return device.record_enabled === 1;
    }
    if (!targetImei) return false;
    try {
      const row = store.getDevice(targetImei);
      return row ? row.record_enabled === 1 : false;
    } catch {
      return false;
    }
  }

  function getStatus(): Ec20Status {
    const effective = effectivePhone();
    return projectEc20Status({
      state,
      imei,
      device,
      // 与通话链 getRecordingEnabled 同一事实：内存行缺失时回读持久化行（fail closed），
      // 绝不让 UI 显示「开」而实际不录。
      recordingEnabled: imei ? resolveRecordingEnabled(imei) : undefined,
      phone: effective.phone,
      phoneSource: effective.source,
      simIdentity: projectSimIdentity(simIdentity),
      operator: operatorName,
      signal,
      registrationStat,
      atPort,
      firmware,
      sim,
      lastError,
      lastErrorCode,
      lastSeenMs,
    });
  }

  /** 有效本机号码（唯一投影）：CNUM 优先，当前 SIM 手工档案兜底，否则 null。 */
  function effectivePhone(): { phone: string | null; source: Ec20PhoneSource | null } {
    return resolveEffectivePhone({
      cnumPhone,
      simPhone: simProfile?.phone_number ?? null,
    });
  }

  /** 当前 SIM 身份安全视图（只含 kind+尾 4 位；完整值不跨 IPC）。 */
  function simIdentityView(): Ec20SimIdentityView | null {
    return projectSimIdentity(simIdentity);
  }

  /**
   * 应用一轮读到的 ICCID/IMSI（成对比较，唯一判定 = resolveSimIdentityTransition）。
   * previous 显式传入：init 用设备行上一 ICCID 构造，刷新用进程内当前身份，
   * 两处共用同一判定，绝不各写一份。
   * 档案读取失败只记账（信息类：服务仍 ready），不改变状态机。
   */
  function applySimIdentity(
    previous: Ec20SimIdentity | null,
    iccidValue: string | null,
    imsiValue: string | null,
  ): Ec20SimIdentityResolution {
    const resolution = resolveSimIdentityTransition(previous, iccidValue, imsiValue);
    simIdentity = resolution.identity;
    loadSimProfile(resolution.identity);
    return resolution;
  }

  /** 当前档案变更后刷新内存（setSimPhone 写库后立即反映到 status）。 */
  function loadSimProfile(identity: Ec20SimIdentity | null): void {
    if (!identity) {
      simProfile = null;
      return;
    }
    try {
      let profile = store.getSimProfile(identity.simKey);
      // IMSI 兜底 key 的历史档案：ICCID 恢复可读（或跨启动首次读到 ICCID）时
      // alias 到 ICCID 优先 key，避免重复/孤儿；目标已有号码优先，绝不覆盖。
      if (identity.kind === 'iccid' && identity.imsi) {
        const legacy = store.getSimProfile(identity.imsi);
        if (legacy && legacy.sim_kind === 'imsi' && legacy.sim_key !== identity.simKey) {
          profile = store.migrateSimProfile({
            fromSimKey: legacy.sim_key,
            simKey: identity.simKey,
            kind: identity.kind,
            iccid: identity.iccid,
            imsi: identity.imsi,
          });
        }
      }
      simProfile = profile;
    } catch (e) {
      simProfile = null;
      lastErrorCode = 'persist';
      lastError = `SIM 档案读取失败：${toMessage(e)}`;
    }
  }

  function emit(): Ec20Status {
    const status = getStatus();
    try {
      options.onStatus?.(status);
    } catch {
      /* UI/日志回调异常绝不影响状态机 */
    }
    return status;
  }

  function resetIdentity(): void {
    imei = null;
    firmware = null;
    sim = null;
    cnumPhone = null;
    simIdentity = null;
    simProfile = null;
    signal = null;
    operatorName = null;
    registrationStat = null;
    atPort = null;
    atPnpId = null;
    lastSeenMs = null;
    device = null;
  }

  /* ---------- 入站短信控制器（P1-S2a） ---------- */

  function reportInboundError(error: unknown): void {
    try {
      options.onInboundError?.(error instanceof Error ? error : new Error(String(error)));
    } catch {
      /* 错误出口异常绝不影响服务状态机 */
    }
  }

  /** 解绑当前控制器：先置空再 dispose，回调里的 isAlive 立即为 false。 */
  function detachInbound(): void {
    const current = inbound;
    inbound = null;
    if (!current) return;
    try {
      current.dispose();
    } catch (e) {
      reportInboundError(e);
    }
  }

  /**
   * ready 后装配入站控制器。命令口加 ready 守卫：stop/reinit 后不再向旧引擎写，
   * 在途命令返回 typed rejected 而不是把串口异常抛给业务链。
   */
  function attachInbound(eng: AtEngine, alive: () => boolean): void {
    detachInbound();
    if (!options.createInboundSms || !imei) return;
    const imeiValue = imei;
    const displayName = device?.display_name ?? ec20DisplayName(imeiValue);
    const isAlive = (): boolean => active && !closed && alive() && state === 'ready';
    const command = (cmd: string, opts?: CommandOptions): Promise<AtCommandResult> => {
      if (!isAlive()) {
        return Promise.resolve({ status: 'rejected', lines: [], errorCode: 'NOT-READY' });
      }
      return eng.command(cmd, opts);
    };
    try {
      const controller = options.createInboundSms({
        imei: imeiValue,
        displayName,
        command,
        isAlive,
      });
      if (!controller) return;
      inbound = controller;
      // 配置 CMGF/CNMI + 补收存量；不阻塞 ready，也绝不让失败拖垮服务
      void Promise.resolve(controller.start()).catch(reportInboundError);
    } catch (e) {
      reportInboundError(e);
    }
  }

  /* ---------- 出站短信控制器（P1-S2b） ---------- */

  function reportOutboundError(error: unknown): void {
    try {
      options.onOutboundError?.(error instanceof Error ? error : new Error(String(error)));
    } catch {
      /* 错误出口异常绝不影响服务状态机 */
    }
  }

  /** 解绑当前出站控制器：先置空再 dispose，回调里的 isAlive 立即为 false。 */
  function detachOutbound(): void {
    const current = outbound;
    outbound = null;
    if (!current) return;
    try {
      current.dispose();
    } catch (e) {
      reportOutboundError(e);
    }
  }

  /**
   * ready 后装配出站控制器。命令口加 ready 守卫：stop/reinit 后不再向旧引擎写，
   * 在途命令返回 typed rejected 而不是把串口异常抛给业务链。
   * start() 会补发 pending 发件箱（submitted 只等 +CDS，绝不重发）。
   */
  function attachOutbound(eng: AtEngine, alive: () => boolean): void {
    detachOutbound();
    if (!options.createOutboundSms || !imei) return;
    const imeiValue = imei;
    const displayName = device?.display_name ?? ec20DisplayName(imeiValue);
    const isAlive = (): boolean => active && !closed && alive() && state === 'ready';
    const command = (cmd: string, opts?: CommandOptions): Promise<AtCommandResult> => {
      if (!isAlive()) {
        return Promise.resolve({ status: 'rejected', lines: [], errorCode: 'NOT-READY' });
      }
      return eng.command(cmd, opts);
    };
    try {
      const controller = options.createOutboundSms({
        imei: imeiValue,
        displayName,
        command,
        isAlive,
      });
      if (!controller) return;
      outbound = controller;
      // 补发 pending；不阻塞 ready，也绝不让失败拖垮服务
      void Promise.resolve(controller.start()).catch(reportOutboundError);
    } catch (e) {
      reportOutboundError(e);
    }
  }

  /* ---------- 通话控制器（P1-S3a） ---------- */

  function reportCallError(error: unknown): void {
    try {
      options.onCallError?.(error instanceof Error ? error : new Error(String(error)));
    } catch {
      /* 错误出口异常绝不影响服务状态机 */
    }
  }

  /**
   * 解绑当前通话控制器（P1-3）：先置空（后续回调 isAlive 立即 false），
   * 再 **await** 有界 shutdown——绝不能 void fire-and-forget 后就关串口，
   * 否则退出/断线时 CHUP/QPCMV=0 与录音封存会被串口关闭打断。
   */
  async function detachCall(
    reason: 'quit' | 'reinit' | 'error' = 'reinit',
    timeoutMs: number = EC20_CALL_DETACH_TIMEOUT_MS,
  ): Promise<void> {
    const current = callController;
    callController = null;
    if (!current) return;
    const budget = Math.max(1, timeoutMs);
    const pending = (async (): Promise<void> => {
      await current.shutdown({ reason, timeoutMs: budget });
    })();
    // withBoundedShutdown 内部已在超时时记账；这里只需等结果（超时也继续关串口）。
    await withBoundedShutdown(pending, budget, `通话控制器收尾（${reason}）`);
  }

  /**
   * 服务层的最后一道有界闸：控制器自己也有预算，但这里保证即使实现挂死，
   * teardown 仍会继续到关串口（退出永不吊死）。计时器注入，测试可推进假时钟。
   */
  function withBoundedShutdown(
    pending: Promise<void>,
    ms: number,
    label: string,
  ): Promise<'done' | 'timeout'> {
    return new Promise((resolve) => {
      let settled = false;
      const id = timer.setTimeout(() => {
        if (settled) return;
        settled = true;
        reportCallError(new Error(`${label}超时（${ms}ms）`));
        resolve('timeout');
      }, Math.max(1, ms));
      pending.then(
        () => {
          if (settled) return;
          settled = true;
          timer.clearTimeout(id);
          resolve('done');
        },
        (e) => {
          if (settled) return;
          settled = true;
          timer.clearTimeout(id);
          reportCallError(e);
          resolve('done');
        },
      );
    });
  }

  /**
   * ready 后装配通话控制器（身份已落库；atPnpId 供 UAC 端点解析）。
   * 命令口加 ready 守卫：stop/reinit 后不再向旧引擎写。
   */
  async function attachCall(eng: AtEngine, alive: () => boolean): Promise<void> {
    // 新连接不复用旧控制器；旧控制器先有界收尾完（不再 void fire-and-forget）。
    await detachCall('reinit');
    if (!active || closed || stopping || !options.createCall || !imei) return;
    const imeiValue = imei;
    const displayName = device?.display_name ?? ec20DisplayName(imeiValue);
    const isAlive = (): boolean => active && !closed && alive() && state === 'ready';
    const command = (cmd: string, opts?: CommandOptions): Promise<AtCommandResult> => {
      if (!isAlive()) {
        return Promise.resolve({ status: 'rejected', lines: [], errorCode: 'NOT-READY' });
      }
      return eng.command(cmd, opts);
    };
    try {
      const controller = options.createCall({
        imei: imeiValue,
        displayName,
        atPnpId,
        command,
        isAlive,
        // 2026-11-25：录音 owner 的实时来源（CNUM 优先 / 当前 SIM 手工档案兜底）。
        // 控制器在起录/封存时各取一次，绝不在服务侧另写第二份 owner 判定。
        getPhoneNumberOwner: () => effectivePhone().phone,
        // 2026-11-25：每设备录音开关（与 status 投影同一解析）。控制器每通开始时
        // 读取一次；关闭只停录音，不影响音频/通话。内存行缺失（落库失败）时
        // 回读持久化 record_enabled，读不到/读失败一律 fail closed（不默认开录）。
        getRecordingEnabled: () => resolveRecordingEnabled(imeiValue),
      });
      if (!controller) return;
      callController = controller;
      // 配置 AT+CLIP=1；不阻塞 ready，失败只记录（来电仍可接，但没有号码）
      void Promise.resolve(controller.start()).catch(reportCallError);
    } catch (e) {
      reportCallError(e);
    }
  }

  /* ---------- 定时器/连接收尾 ---------- */

  function cancelRefresh(): void {
    if (refreshTimerId !== null) {
      timer.clearTimeout(refreshTimerId);
      refreshTimerId = null;
    }
  }

  function cancelReinit(): void {
    if (reinitTimerId !== null) {
      timer.clearTimeout(reinitTimerId);
      reinitTimerId = null;
    }
  }

  function cancelDiscoveryPoll(): void {
    if (absentTimerId !== null) {
      timer.clearTimeout(absentTimerId);
      absentTimerId = null;
    }
    discoveryPollKind = null;
  }

  /**
   * 低成本发现轮询（P1-2 / 重连自愈）：只重新枚举（runAttempt 的开头会再 list 一次），
   * 不开串口、不消耗重连预算（reinitAttempts 由 runAttempt 的分支清零，轮询自身不递增）。
   *
   * 两种语义共用**同一颗**定时器槽位（排新的先取消旧的，绝不叠加）：
   *  - 'absent'：模块缺席，state 可如实报 absent；
   *  - 'error'：reinit 退避耗尽后的恢复，缺席期间保持 error/lastError 不变，
   *    发现端口后清零预算并走正常连接流程。
   */
  function scheduleDiscoveryPoll(kind: 'absent' | 'error'): void {
    cancelDiscoveryPoll();
    if (!active || closed || stopping) return;
    discoveryPollKind = kind;
    absentTimerId = timer.setTimeout(() => {
      absentTimerId = null;
      if (!active || closed) return;
      const nextKind: 'absent' | 'error' = discoveryPollKind === 'error' ? 'error' : 'absent';
      discoveryPollKind = null;
      // 定时器发起的尝试没有 await 方：补最后防线，避免未预期异常成为 unhandledRejection
      void runAttempt(nextKind).catch((e) => {
        if (nextKind === 'error') {
          // 恢复轮询自己异常也不得让 error 变成死状态：如实记账并续排下一轮。
          void retainRecoveryError(e);
        } else {
          void enterError('init-command-error', `EC20 重新发现异常：${toMessage(e)}`);
        }
      });
    }, absentPollMs);
  }

  /**
   * 有界 IO（P2-d）：超时以 typed io-timeout 拒绝。定时器在正常结算时撤销；
   * **不随 stop() 撤销**——撤销会让在途 start()/reconnect() 永挂（那正是要修的缺陷），
   * 到期后 catch 分支的 alive() 判定会把结果丢弃。
   */
  function withIoTimeout<T>(pending: Promise<T>, label: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timerId = timer.setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(
          new Ec20ServiceError(
            'io-timeout',
            `${label}超时（${ioTimeoutMs}ms）：串口驱动可能挂起，已放弃本次等待`,
          ),
        );
      }, ioTimeoutMs);
      const settle = (): boolean => {
        if (settled) return false;
        settled = true;
        timer.clearTimeout(timerId);
        return true;
      };
      pending.then(
        (value) => {
          if (settle()) resolve(value);
        },
        (err) => {
          if (settle()) reject(err);
        },
      );
    });
  }

  /** 打开串口（有界）：超时后迟到的句柄立刻关闭，绝不把 COM 口秘密占住。 */
  async function openTransportBounded(path: string): Promise<SerialTransport> {
    const opening = openTransportFn(path);
    try {
      return await withIoTimeout(opening, `打开串口 ${path}`);
    } catch (e) {
      if (e instanceof Ec20ServiceError && e.code === 'io-timeout') {
        void opening.then(
          (late) => {
            try {
              late.close();
            } catch {
              /* 迟到句柄尽力释放；关不掉也不阻塞状态机 */
            }
          },
          () => {
            /* 迟到失败无需处理：超时已按失败上报 */
          },
        );
      }
      throw e;
    }
  }

  async function teardownConnection(
    reason: 'quit' | 'reinit' | 'error' = 'reinit',
    callTimeoutMs: number = reason === 'quit' ? EC20_SERVICE_STOP_TIMEOUT_MS : EC20_CALL_DETACH_TIMEOUT_MS,
  ): Promise<void> {
    // 先卸入站/出站控制器：其 isAlive 依赖 state/attemptSeq，dispose 后即使有在途
    // 命令返回也不会再写库、删设备侧消息或继续发送分片（P1-S2a/S2b）。
    detachInbound();
    detachOutbound();
    // P1-3：通话控制器必须**有界地收尾完**再关串口（CHUP/QPCMV=0/封 WAV/写库）。
    await detachCall(reason, callTimeoutMs);
    const current = transport;
    transport = null;
    engine = null;
    if (current) {
      try {
        current.close();
      } catch {
        /* 关闭失败不阻塞状态机；下一次尝试会重新打开 */
      }
    }
  }

  /* ---------- 失败路径 ---------- */

  async function enterError(code: Ec20ServiceErrorCode | string, message: string): Promise<void> {
    // stop() 正在收尾/已收尾时，错误路径不得把状态改成 error（最终应是 stopped）。
    if (stopping || (!active && state === 'stopped')) return;
    cancelRefresh();
    cancelReinit();
    // reinit-exhausted 是可恢复错误（模块可能被重新插入）：绝不在错误路径取消恢复轮询；
    // 配置性/枚举故障仍走终态，由用户手动 reconnect。
    const recoverViaDiscovery = code === 'reinit-exhausted';
    if (!recoverViaDiscovery) cancelDiscoveryPoll();
    // 状态仍是 ready/discovering 时先做有界通话收尾；state 改成 error 之后
    // 受 ready 守卫的 command 端口会拒绝 CHUP——所以顺序不能反。
    await teardownConnection('error');
    state = 'error';
    lastErrorCode = code;
    lastError = message;
    emit();
    if (recoverViaDiscovery) scheduleDiscoveryPoll('error');
  }

  /**
   * 恢复轮询里的未预期异常：保持 error 如实呈现，续排下一轮低成本发现。
   * 一次瞬态异常绝不能把自动恢复永久停掉，也绝不成为 unhandledRejection。
   */
  async function retainRecoveryError(e: unknown): Promise<void> {
    if (!active || closed || stopping) return;
    cancelRefresh();
    cancelReinit();
    await teardownConnection('error');
    state = 'error';
    lastErrorCode = 'init-command-error';
    lastError = `EC20 自动恢复异常：${toMessage(e)}`;
    emit();
    scheduleDiscoveryPoll('error');
  }

  /**
   * 引擎失效/打开失败：close → 排一次有界退避的重新发现+重开+重放。
   * 同一 attempt 内只排一次（recoveryScheduled 闩），旧 attempt 的回调被 seq 拦掉。
   */
  async function failConnection(seq: number, code: string, message: string): Promise<void> {
    if (!active || closed || stopping || seq !== attemptSeq || recoveryScheduled) return;
    recoveryScheduled = true;
    cancelRefresh();
    // P1-3：断线/重连也必须先有界封存（不把 void dispose 丢在关串口后面）。
    await teardownConnection('reinit');
    state = 'needs-reinit';
    lastErrorCode = code;
    lastError = message;
    emit();
    scheduleReinit();
  }

  function scheduleReinit(): void {
    if (!active || closed || stopping) return;
    if (reinitAttempts >= maxReinitAttempts) {
      state = 'error';
      lastErrorCode = 'reinit-exhausted';
      lastError = `EC20 重连失败：已达到自动重试上限（${maxReinitAttempts} 次），将在后台持续重新发现；也可手动重连`;
      emit();
      // error 不是终点（与 absent 同一条低成本发现通道）：保持 error 如实展示，
      // 每 absentPollMs 只枚举一次；模块重新插入即清零预算并自动重连。
      scheduleDiscoveryPoll('error');
      return;
    }
    const delay = Math.min(backoffBaseMs * 2 ** reinitAttempts, backoffMaxMs);
    reinitAttempts += 1;
    cancelReinit();
    reinitTimerId = timer.setTimeout(() => {
      reinitTimerId = null;
      // 定时器发起的尝试没有 await 方：补最后防线，避免未预期异常成为 unhandledRejection
      void runAttempt().catch((e) => {
        void enterError('init-command-error', `EC20 自动重连异常：${toMessage(e)}`);
      });
    }, delay);
  }

  /* ---------- 初始化序列 ---------- */

  async function runInitSequence(eng: AtEngine, alive: () => boolean): Promise<InitOutcome> {
    const command = async (cmd: string): Promise<AtCommandResult> => {
      const result = await eng.command(cmd);
      if (!alive()) throw new InitAbort({ kind: 'stopped' });
      if (result.status === 'timeout') {
        throw new InitAbort({
          kind: 'needs-reinit',
          reason: 'command-timeout',
          message: `${cmd} 超时：串口状态不可信`,
        });
      }
      if (result.status === 'io-error') {
        throw new InitAbort({
          kind: 'needs-reinit',
          reason: 'transport-error',
          message: `${cmd} IO 错误：${result.errorCode ?? '未知'}`,
        });
      }
      if (result.status === 'rejected') {
        throw new InitAbort({
          kind: 'needs-reinit',
          reason: 'transport-error',
          message: `${cmd} 被引擎拒绝（needs-reinit）`,
        });
      }
      return result;
    };

    const commandOk = async (cmd: string): Promise<AtCommandResult> => {
      const result = await command(cmd);
      if (result.status !== 'ok') {
        throw new InitAbort({
          kind: 'fatal',
          code: 'init-command-error',
          message: `${cmd} 失败：${result.errorCode ?? result.status}`,
        });
      }
      return result;
    };

    try {
      await commandOk('ATE0');
      await commandOk('AT+CMEE=2');
      const ati = await commandOk('ATI');
      const firmwareValue = parseAtiFirmware(ati.lines);

      const gsn = await commandOk('AT+GSN');
      const imeiValue = parseImei(gsn.lines);
      if (!imeiValue) {
        throw new InitAbort({
          kind: 'fatal',
          code: 'imei-invalid',
          message: 'IMEI 解析失败：期望 AT+GSN 返回 15 位数字',
        });
      }

      // 以下为「信息类」查询：命令级 ERROR 如实记为未知（网络/SIM 未就绪不是服务故障），
      // 但超时/io-error 仍走 needs-reinit（串口流已不可信）。
      const cpin = await command('AT+CPIN?');
      const simValue = cpin.status === 'ok' ? parseCpin(cpin.lines) : null;

      // SIM 身份（信息类，2026-11-25）：CPIN 之后读 ICCID（Quectel +QCCID）与 IMSI。
      // ERROR/空值/不支持 ⇒ null，绝不让服务失败；超时/io-error 仍走共享 needs-reinit。
      const qccid = await command('AT+QCCID');
      const iccidValue = qccid.status === 'ok' ? parseQccid(qccid.lines) : null;
      const cimi = await command('AT+CIMI');
      const imsiValue = cimi.status === 'ok' ? parseCimi(cimi.lines) : null;

      // 本机号码（信息类）：命令级 ERROR（SIM 未写号/运营商不提供）不是服务故障，
      // 如实落 null；超时/io-error 仍由共享的串口失效策略处理（needs-reinit 自愈，
      // 不把 CNUM 单独标成 fatal/error）。
      const cnum = await command('AT+CNUM');
      const phoneValue = cnum.status === 'ok' ? parseCnum(cnum.lines) : null;

      const csq = await command('AT+CSQ');
      const signalValue = csq.status === 'ok' ? parseCsq(csq.lines) : null;

      const cereg = await command('AT+CEREG?');
      const registrationValue =
        cereg.status === 'ok' ? (parseCereg(cereg.lines)?.stat ?? null) : null;

      const cops = await command('AT+COPS?');
      const operatorValue = cops.status === 'ok' ? parseCopsOperator(cops.lines) : null;

      // URC 输出端口必须是 usbat：否则 RING/+CMTI/+CDS 全到不了本 COM 口（像模块坏了）。
      const urcCfg = await commandOk('AT+QURCCFG="urcport"');
      const urcPort = parseQurcCfgPort(urcCfg.lines);
      if (!urcPort || urcPort.toLowerCase() !== 'usbat') {
        throw new InitAbort({
          kind: 'fatal',
          code: 'urc-port-mismatch',
          message: `URC 输出端口必须为 usbat（当前：${urcPort ?? '未解析'}）；否则收不到 RING/+CMTI/+CDS`,
        });
      }

      return {
        kind: 'ok',
        data: {
          imei: imeiValue,
          firmware: firmwareValue,
          sim: simValue,
          iccid: iccidValue,
          imsi: imsiValue,
          phone: phoneValue,
          signal: signalValue,
          registrationStat: registrationValue,
          operator: operatorValue,
        },
      };
    } catch (e) {
      if (e instanceof InitAbort) return e.outcome;
      throw e;
    }
  }

  /* ---------- 连接尝试 ---------- */

  async function runAttempt(poll: 'absent' | 'error' = 'absent'): Promise<Ec20Status> {
    if (!active || closed || stopping) return getStatus();
    const errorPoll = poll === 'error';
    recoveryScheduled = false;
    cancelDiscoveryPoll(); // 新尝试接管：旧的发现轮询不能再叠加一次枚举
    detachInbound(); // 新连接不复用旧控制器的组装器/队列（残片留在设备侧，下次补收重新组装）
    detachOutbound(); // 新连接重新装配出站控制器（在途分片由 isAlive 拦截）
    // P1-3：旧通话控制器先有界收尾。**必须在 attemptSeq 递增之前**——旧控制器的
    // 命令守卫绑定旧 seq，先递增会让 CHUP/QPCMV=0 被 rejected。
    await detachCall('reinit');
    if (!active || closed || stopping) return getStatus();
    const seq = ++attemptSeq;
    // P2-b：旧身份绝不带进新连接（模块互换时会把旧显示名/号码配到新 IMEI 上）
    resetIdentity();
    const alive = () => active && !closed && seq === attemptSeq;

    // P1-S1 polish：缺席轮询去抖——已 absent 时保持状态、不重复 emit
    // discovering/absent；只有结果变化（找到端口/故障）才发状态。
    // **error 恢复轮询**：缺席期间保持 error/lastError 如实呈现，绝不伪装成
    // discovering/absent（用户看到的就是真实故障，只是我们在后台继续找模块）。
    const wasAbsent = state === 'absent';
    if (!errorPoll && !wasAbsent) {
      state = 'discovering';
      lastError = null;
      lastErrorCode = null;
      emit();
    }

    let match: Ec20PortMatch;
    try {
      match = await withIoTimeout(discoverEc20AtPort(listPorts), '串口枚举');
    } catch (e) {
      if (!alive()) return getStatus();
      if (e instanceof Ec20DiscoveryError && e.code === 'not-found') {
        resetIdentity();
        reinitAttempts = 0;
        if (errorPoll) {
          // 模块仍未插回：状态/错误原样保留（不 emit、不降级成 absent），续排下一轮。
          scheduleDiscoveryPoll('error');
          return getStatus();
        }
        state = 'absent';
        lastError = null;
        lastErrorCode = null;
        // 已是 absent 的轮询：状态未变，不 emit（避免每 5s 一次 discovering/absent 抖动）
        if (!wasAbsent) emit();
        // P1-2：缺席是可持续状态（模块随时可插入），排一次低成本重新枚举
        scheduleDiscoveryPoll('absent');
        return getStatus();
      }
      if (errorPoll) {
        // 枚举本身故障（驱动挂起/权限/多模块）同样可恢复：如实更新错误并继续轮询，
        // 一次瞬态枚举失败不得让自动恢复永久停摆。
        lastErrorCode = e instanceof Ec20ServiceError ? e.code : 'discovery';
        lastError = toMessage(e);
        emit();
        scheduleDiscoveryPoll('error');
        return getStatus();
      }
      // 超时/枚举失败是故障，不是缺席：如实报错（io-timeout / discovery）
      await enterError(e instanceof Ec20ServiceError ? e.code : 'discovery', toMessage(e));
      return getStatus();
    }
    if (!alive()) return getStatus();

    // 恢复轮询命中了端口 = 模块被重新插入：给足一整轮重连预算。
    if (errorPoll) reinitAttempts = 0;

    atPort = match.path;
    atPnpId = typeof match.pnpId === 'string' && match.pnpId.trim() ? match.pnpId.trim() : null;
    state = 'connecting';
    emit();

    let opened: SerialTransport;
    try {
      opened = await openTransportBounded(match.path);
    } catch (e) {
      if (!alive()) return getStatus();
      // 超时（io-timeout）与打开失败分开记账：前者是驱动挂起，后者是权限/占用/驱动错误
      const isTimeout = e instanceof Ec20ServiceError && e.code === 'io-timeout';
      await failConnection(
        seq,
        isTimeout ? 'io-timeout' : 'open-failed',
        isTimeout ? toMessage(e) : `打开串口 ${match.path} 失败：${toMessage(e)}`,
      );
      return getStatus();
    }

    if (!alive()) {
      try {
        opened.close();
      } catch {
        /* 已被 stop/reconnect 作废：静默释放 */
      }
      return getStatus();
    }
    transport = opened;

    const eng = createAtEngine({
      transport: opened,
      timer,
      onNeedsReinit: (info) => {
        // 引擎回调不 await；failConnection 内部会先等有界收尾再关串口。
        void failConnection(seq, info.reason, describeNeedsReinit(info));
      },
      // P1-S2a：+CMTI/+CDS 等 URC 派发给当前入站控制器。绝不让控制器异常穿进
      // atLines 解析循环（那会打断 modem 数据泵、让命令队列悬挂）。
      onUrc: (e) => {
        // 本引擎仍属于当前连接尝试才派发：reinit/stop 后旧串口队列里可能还有迟到
        // 字节，绝不能把它们交给新控制器（否则会按旧索引去新连接读/删消息）。
        if (seq !== attemptSeq || !active || closed || state !== 'ready') return;
        // 入站短信与通话控制器各自消费自己关心的 URC（+CMTI vs RING/+CLIP/+CLCC/终止）。
        // 任一控制器异常都不得穿进 atLines 解析循环（会打断 modem 数据泵）。
        const smsCtl = inbound;
        if (smsCtl) {
          try {
            void Promise.resolve(smsCtl.handleUrc(e)).catch(reportInboundError);
          } catch (err) {
            reportInboundError(err);
          }
        }
        const callCtl = callController;
        if (callCtl) {
          try {
            void Promise.resolve(callCtl.handleUrc(e)).catch(reportCallError);
          } catch (err) {
            reportCallError(err);
          }
        }
      },
    });
    engine = eng;

    const outcome = await runInitSequence(eng, alive);
    if (!alive()) return getStatus();
    if (outcome.kind === 'stopped') return getStatus();
    if (outcome.kind === 'needs-reinit') {
      await failConnection(seq, outcome.reason, outcome.message);
      return getStatus();
    }
    if (outcome.kind === 'fatal') {
      await enterError(outcome.code, outcome.message);
      return getStatus();
    }

    // 初始化成功
    reinitAttempts = 0;
    imei = outcome.data.imei;
    firmware = outcome.data.firmware;
    sim = outcome.data.sim;
    signal = outcome.data.signal;
    operatorName = outcome.data.operator;
    registrationStat = outcome.data.registrationStat;
    lastSeenMs = timer.now();
    state = 'ready';
    lastError = null;
    lastErrorCode = null;

    // 2026-11-25：先落 SIM 身份/档案，再决定有效号码。
    //  - 明确换卡（成对比较：上一 ICCID 正读到且不同、IMSI 也不匹配）：旧 CNUM 属于旧 SIM，
    //    绝不带到新 SIM 上（fail closed）；
    //  - 同卡/无结论（含上一 ICCID 存在但本轮 QCCID ERROR）：沿用上次 CNUM
    //    （既有行为：未读取 ≠ 换号）。
    let priorIccid: string | null = null;
    let priorPhone: string | null = null;
    try {
      const prior = store.getDevice(imei);
      priorIccid = prior?.iccid ?? null;
      priorPhone = prior?.phone_number ?? null;
    } catch {
      /* 读旧行失败不阻断启动：按“未知”处理，后续 upsert 仍会落库 */
    }
    // 设备行只持久化 last-used ICCID（IMSI 不落库）：上一身份从 ICCID 构造。
    const priorIdentity = deriveSimIdentity(priorIccid, null);
    const resolution = applySimIdentity(priorIdentity, outcome.data.iccid, outcome.data.imsi);
    cnumPhone = outcome.data.phone ?? (resolution.swapped ? null : priorPhone);

    try {
      device = store.upsertDevice({
        imei,
        firmware,
        lastAtPort: match.path,
        lastSeenMs,
        // ICCID 仅作设备行的 last-used 诊断值（完整值不跨 IPC）。
        ...(outcome.data.iccid ? { iccid: outcome.data.iccid } : {}),
        // CNUM 只在本次真正读到或明确换卡清旧值时才写；未读到且同卡/无结论时保留既有行值。
        ...(outcome.data.phone
          ? { phoneNumber: outcome.data.phone }
          : resolution.swapped
            ? { phoneNumber: null }
            : {}),
      });
      store.markSeen(imei, { lastSeenMs, lastAtPort: match.path });
    } catch (e) {
      // P2-b：落库失败时绝不保留旧 device 行——否则模块互换后「新 IMEI + 旧显示名/号码」
      // 会被投影成同一台设备（设备名张冠李戴）。显示名退化为新 IMEI 的尾号兜底。
      device = null;
      // 落库失败不把「设备可用」谎报成「设备故障」，但必须记账（D1 store 契约错误）
      lastErrorCode = 'persist';
      lastError = `设备信息落库失败：${toMessage(e)}`;
    }

    // P1-S2a/S2b：ready 才装配短信控制器（身份已落库；displayName 取 D1 行/尾号兜底）。
    attachInbound(eng, alive);
    attachOutbound(eng, alive);
    await attachCall(eng, alive);
    // 收尾 await 期间可能被 stop/reconnect 作废：绝不把旧尝试的状态再 emit 成 ready。
    if (!alive() || stopping) return getStatus();
    emit();
    scheduleRefresh();
    return getStatus();
  }

  /* ---------- 状态刷新 ---------- */

  function scheduleRefresh(): void {
    cancelRefresh();
    if (!active || closed || stopping || state !== 'ready') return;
    refreshTimerId = timer.setTimeout(() => {
      refreshTimerId = null;
      void refreshOnce().catch((e) => {
        lastErrorCode = 'init-command-error';
        lastError = `EC20 状态刷新异常：${toMessage(e)}`;
        emit();
      });
    }, refreshIntervalMs);
  }

  async function refreshOnce(): Promise<void> {
    if (!active || closed || stopping || state !== 'ready' || refreshInFlight) return;
    const eng = engine;
    if (!eng) return;
    const seq = attemptSeq;
    const alive = () => active && !closed && seq === attemptSeq && state === 'ready';

    const query = async (cmd: string): Promise<AtCommandResult | null> => {
      const result = await eng.command(cmd);
      if (!alive()) return null;
      // 超时/io-error 已由引擎回调推进 needs-reinit；绝不在坏流上继续发命令
      if (result.status === 'timeout' || result.status === 'io-error' || result.status === 'rejected') {
        return null;
      }
      return result;
    };

    refreshInFlight = true;
    try {
      // P2-a：SIM 状态也必须刷新——否则拔卡/换卡对界面完全不可见
      const cpin = await query('AT+CPIN?');
      if (!cpin) return;
      sim = cpin.status === 'ok' ? parseCpin(cpin.lines) : null;

      // 2026-11-25：SIM 身份随卡刷新。QCCID/CIMI 都是信息类——ERROR/空值只落 null，
      // 绝不把服务打成故障；超时/io-error 仍由 query 的共享策略走 needs-reinit。
      const qccid = await query('AT+QCCID');
      if (!qccid) return;
      const iccidValue = qccid.status === 'ok' ? parseQccid(qccid.lines) : null;
      const cimi = await query('AT+CIMI');
      if (!cimi) return;
      const imsiValue = cimi.status === 'ok' ? parseCimi(cimi.lines) : null;

      // 本机号码（信息类）：换卡后号码变化要可见；ERROR/空号保持既有值（未读取 ≠ 换号）。
      const cnum = await query('AT+CNUM');
      if (!cnum) return;
      const cnumPhoneValue = cnum.status === 'ok' ? parseCnum(cnum.lines) : null;

      // 换卡判定唯一出处 = 成对比较（ICCID 或 IMSI 任一匹配即同卡；瞬态 ERROR 不翻转）。
      // 只有**明确换卡**才清旧 CNUM；同一张卡读不到 CNUM 时保留上次值（未读取 ≠ 换号）。
      const resolution = applySimIdentity(simIdentity, iccidValue, imsiValue);
      if (resolution.swapped) cnumPhone = null;
      if (cnumPhoneValue) cnumPhone = cnumPhoneValue;

      const iccidChanged = !!iccidValue && iccidValue !== (device?.iccid ?? null);
      const phoneChanged = !!cnumPhone && cnumPhone !== (device?.phone_number ?? null);
      const clearStaleDevicePhone =
        resolution.swapped && !!device?.phone_number && !cnumPhoneValue;
      if (imei && (iccidChanged || phoneChanged || clearStaleDevicePhone)) {
        try {
          device = store.upsertDevice({
            imei,
            ...(iccidValue ? { iccid: iccidValue } : {}),
            ...(cnumPhoneValue
              ? { phoneNumber: cnumPhoneValue }
              : clearStaleDevicePhone
                ? { phoneNumber: null }
                : {}),
          });
        } catch (e) {
          lastErrorCode = 'persist';
          lastError = `设备号码/ICCID 落库失败：${toMessage(e)}`;
        }
      }

      const csq = await query('AT+CSQ');
      if (!csq) return;
      signal = csq.status === 'ok' ? parseCsq(csq.lines) : null;

      const cereg = await query('AT+CEREG?');
      if (!cereg) return;
      registrationStat = cereg.status === 'ok' ? (parseCereg(cereg.lines)?.stat ?? null) : null;

      const cops = await query('AT+COPS?');
      if (!cops) return;
      operatorName = cops.status === 'ok' ? parseCopsOperator(cops.lines) : null;

      if (imei) {
        lastSeenMs = timer.now();
        try {
          device = store.markSeen(imei, { lastSeenMs, lastAtPort: atPort });
        } catch (e) {
          lastErrorCode = 'persist';
          lastError = `设备心跳落库失败：${toMessage(e)}`;
        }
      }
      emit();
    } finally {
      refreshInFlight = false;
      // 只有仍 ready 才续排；needs-reinit/error/stopped 由各自路径接管
      if (alive()) scheduleRefresh();
    }
  }

  /* ---------- 生命周期 ---------- */

  async function start(): Promise<Ec20Status> {
    if (active) return getStatus();
    // 新一轮生命周期：上一轮 stop 的单飞闩/停止标记不得遗留。
    stopPromise = null;
    stopping = false;
    active = true;
    closed = false;
    reinitAttempts = 0;
    recoveryScheduled = false;
    try {
      return await runAttempt();
    } catch (e) {
      // 最后防线：任何未预期异常都收敛成 error 状态，绝不抛穿 app 启动
      await enterError('init-command-error', `EC20 服务启动异常：${toMessage(e)}`);
      return getStatus();
    }
  }

  async function doStop(): Promise<void> {
    // 先进入 stopping（阻止新 runAttempt），但保持 active/closed/state 不变，
    // 让通话控制器在串口关闭前还能发出 CHUP/QPCMV=0。
    stopping = true;
    cancelRefresh();
    cancelReinit();
    cancelDiscoveryPoll();
    try {
      // P1-3：停采→封 WAV→写库→CHUP→QPCMV=0→关串口，全程有界。
      await teardownConnection('quit', EC20_SERVICE_STOP_TIMEOUT_MS);
    } catch (e) {
      reportCallError(e);
    }
    active = false;
    closed = true;
    attemptSeq += 1; // 作废在途尝试与旧引擎回调
    // 收尾期间可能有迟到打开的串口（start 在途）：最后再清一次，绝不留下句柄。
    const late = transport;
    transport = null;
    engine = null;
    if (late) {
      try {
        late.close();
      } catch {
        /* 已被收尾关闭/失效：静默 */
      }
    }
    // P2-c：停止后快照不得再暴露已停止设备（IMEI/显示名/号码/端口…全清）
    resetIdentity();
    reinitAttempts = 0;
    recoveryScheduled = false;
    refreshInFlight = false;
    state = 'stopped';
    lastError = null;
    lastErrorCode = null;
    stopping = false;
    emit();
  }

  /** 停止（幂等、可 await、有界；契约永不 reject）。 */
  function stop(): Promise<void> {
    if (stopPromise) return stopPromise;
    if (!active && state === 'stopped') return Promise.resolve();
    stopPromise = doStop().catch((e) => {
      // 最后防线：退出收尾异常也要落到 stopped，绝不把 reject 抛给 before-quit。
      reportCallError(e);
      active = false;
      closed = true;
      stopping = false;
      state = 'stopped';
      emit();
    });
    return stopPromise;
  }

  async function doReconnect(): Promise<Ec20Status> {
    if (stopping) return getStatus();
    stopPromise = null;
    active = true;
    closed = false;
    cancelRefresh();
    cancelReinit();
    cancelDiscoveryPoll();
    // 旧连接先有界收尾（此时 state 仍可能是 ready，CHUP/QPCMV 才发得出去），
    // 再作废旧 attempt 并重连——顺序反过来会让收尾命令被 ready 守卫拒绝。
    await teardownConnection('reinit');
    attemptSeq += 1; // 作废在途尝试与旧引擎回调
    reinitAttempts = 0;
    recoveryScheduled = false;
    refreshInFlight = false;
    try {
      return await runAttempt();
    } catch (e) {
      await enterError('init-command-error', `EC20 手动重连异常：${toMessage(e)}`);
      return getStatus();
    }
  }

  /** P2-g：并发 reconnect 共用同一次尝试（双击不会并发开两路串口）。 */
  function reconnect(): Promise<Ec20Status> {
    if (reconnectInFlight) return reconnectInFlight;
    const run = doReconnect().finally(() => {
      if (reconnectInFlight === run) reconnectInFlight = null;
    });
    reconnectInFlight = run;
    return run;
  }

  /**
   * 系统恢复唤醒（powerMonitor 'resume'）：睡眠期间 COM 栈可能被重建/换号，
   * 主动重枚举重连。永不 throw / 永不 reject；停止态 no-op。
   */
  async function wake(): Promise<Ec20Status> {
    if (!active || closed || stopping) return getStatus();
    try {
      return await reconnect();
    } catch {
      // reconnect 契约不 reject；这是最后防线（绝不把异常抛回 powerMonitor 监听器）
      return getStatus();
    }
  }

  async function refreshNow(): Promise<Ec20Status> {
    await refreshOnce();
    return getStatus();
  }

  /**
   * 发送短信（P1-S2b IPC 唯一入口）：未 ready / 控制器缺席 / 控制器内部异常
   * 一律收敛成失败信封，绝不 throw 给调用方。
   */
  async function sendSms(input: Ec20SmsSendInput): Promise<Ec20SmsSendResult> {
    const requestedId =
      input && typeof input === 'object' && typeof input.outboxId === 'string'
        ? input.outboxId.trim()
        : '';
    if (!active || closed || stopping || state !== 'ready' || !outbound) {
      return createSmsSendFailureResult(requestedId, 'EC20 未就绪，短信未发送');
    }
    const controller = outbound;
    try {
      return await controller.sendSms(input);
    } catch (e) {
      return createSmsSendFailureResult(
        requestedId,
        e instanceof Error ? e.message : String(e),
      );
    }
  }

  /* ---------- 通话动作面（P1-S3a） ---------- */

  function getCallState(): Ec20CallStateView {
    try {
      return callController ? callController.getState() : ec20CallIdleState();
    } catch {
      return ec20CallIdleState();
    }
  }

  function callUnavailable(error: string): Ec20CallActionResult {
    return ec20CallFailure(error, getCallState());
  }

  async function answerCall(): Promise<Ec20CallActionResult> {
    if (!active || closed || stopping || state !== 'ready' || !callController) {
      return callUnavailable('EC20 通话未就绪，接听未执行');
    }
    const controller = callController;
    try {
      return await controller.answer();
    } catch (e) {
      return ec20CallFailure(e, getCallState());
    }
  }

  async function rejectCall(): Promise<Ec20CallActionResult> {
    if (!active || closed || stopping || state !== 'ready' || !callController) {
      return callUnavailable('EC20 通话未就绪，拒接未执行');
    }
    const controller = callController;
    try {
      return await controller.reject();
    } catch (e) {
      return ec20CallFailure(e, getCallState());
    }
  }

  async function hangupCall(): Promise<Ec20CallActionResult> {
    if (!active || closed || stopping || state !== 'ready' || !callController) {
      return callUnavailable('EC20 通话未就绪，挂断未执行');
    }
    const controller = callController;
    try {
      return await controller.hangup();
    } catch (e) {
      return ec20CallFailure(e, getCallState());
    }
  }

  async function dialCall(input: Ec20CallDialInput): Promise<Ec20CallActionResult> {
    if (!active || closed || stopping || state !== 'ready' || !callController) {
      return callUnavailable('EC20 通话未就绪，拨号未执行');
    }
    const controller = callController;
    try {
      return await controller.dial(input);
    } catch (e) {
      return ec20CallFailure(e, getCallState());
    }
  }

  async function renameDevice(rawName: string): Promise<Ec20RenameResult> {
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    if (!name) return { ok: false, error: '设备名称不能为空' };
    if (!imei) return { ok: false, error: 'EC20 未连接，无法改名' };
    if (name.includes(imei)) {
      return { ok: false, error: '设备名称不得包含完整 IMEI' };
    }
    try {
      // D1 唯一名称源；upsert 的完整 IMEI 防泄漏校验是最后防线。
      device = store.upsertDevice({ imei, displayName: name });
      return { ok: true, status: emit() };
    } catch (e) {
      return { ok: false, error: toMessage(e) };
    }
  }

  /**
   * 手工本机号码（2026-11-25）：唯一落点 = ec20_sim_profiles（按 SIM 身份），
   * 绝不写 ec20_devices.phone_number / settings.ec20_phone_number。
   */
  async function setSimPhone(input: Ec20SimPhoneSetInput): Promise<Ec20SimPhoneSetResult> {
    try {
      const raw = input && typeof input === 'object' ? input.phone : undefined;
      if (typeof raw !== 'string') {
        return { ok: false, error: '本机号码必须是字符串' };
      }
      const identity = simIdentity;
      if (!identity) {
        // fail closed：没有 ICCID/IMSI 就没有可信的 SIM 绑定主体，绝不伪造归属。
        return { ok: false, error: '未识别到 SIM 身份（ICCID/IMSI），无法绑定本机号码' };
      }
      let phoneNumber: string | null = null;
      if (raw.trim()) {
        const validated = validateOwnPhone(raw);
        if (!validated.ok) return { ok: false, error: validated.error };
        phoneNumber = validated.phone;
      }
      simProfile = store.setSimPhone({
        simKey: identity.simKey,
        kind: identity.kind,
        iccid: identity.iccid,
        imsi: identity.imsi,
        phoneNumber,
      });
      return { ok: true, status: emit() };
    } catch (e) {
      return { ok: false, error: toMessage(e) };
    }
  }

  /**
   * 每设备录音开关（2026-11-25）：解析/落库唯一编排 = recordingControl
   * （与连接开关同一掩码解析）；这里只补「活动设备内存行同步 + emit」。
   * 与连接开关独立：不检查 enabled，不启动/停止服务。
   */
  function setRecordingEnabled(
    input: Ec20SetRecordingEnabledInput,
  ): Ec20SetRecordingEnabledResult {
    const currentImei = imei;
    const result = setEc20RecordingEnabledWithStore(
      input,
      {
        list: () => store.list(),
        setRecordingEnabled: (targetImei, enabled) => {
          const row = store.setRecordingEnabled(targetImei, enabled);
          // 当前通话控制器持有的是服务内存行 getter：切活动设备后下一通即生效。
          if (currentImei && targetImei === currentImei) device = row;
          return row;
        },
      },
      currentImei ? maskImei(currentImei) : null,
    );
    if (result.ok && currentImei && device) emit();
    return result;
  }

  function listDevices(): Ec20DeviceView[] {
    // 在线设备的身份/档案以进程内实测为准（含 IMSI 兜底 key 的场景）；
    // 离线设备退化为「行内 last-used ICCID → 档案」的反查，绝不跨设备借用号码。
    const currentImei = imei;
    const currentView = simIdentityView();
    return store.list().map((row) => {
      if (currentImei && row.imei === currentImei) {
        return projectEc20DeviceView(row, {
          profilePhone: simProfile?.phone_number ?? null,
          identity: currentView,
        });
      }
      const profile =
        typeof row.iccid === 'string' && row.iccid
          ? store.getSimProfileByIccid(row.iccid)
          : null;
      return projectEc20DeviceView(row, profile ? { profilePhone: profile.phone_number } : null);
    });
  }

  return {
    start,
    stop,
    reconnect,
    wake,
    refreshNow,
    sendSms,
    getCallState,
    answerCall,
    rejectCall,
    hangupCall,
    dialCall,
    getStatus,
    renameDevice,
    setSimPhone,
    setRecordingEnabled,
    listDevices,
  };
}