/**
 * EC20 通话控制器对外形状（P1-S3a 唯一出处）。
 *
 * 本文件只放**类型与零依赖信封工具**，不 import 串口/音频/数据库实现：
 *  - service.ts 只需 import 本文件（运行期零重依赖）；
 *  - main.js / preload.js / types.d.ts 的形状转发锚点；
 *  - 完整 IMEI 绝不出现在对渲染层视图里（调用侧只需号码/状态）。
 *
 * 信封永不 reject：所有失败收敛为 `{ok:false,state,error}`。
 */
import type { AtCommandResult, CommandOptions, UrcEvent } from './atEngine.js';
import type { Ec20CallDirection, Ec20CallStatus } from './store.js';

/** 通话控制器内部/对外阶段（DB 只存 call_status；阶段是进程内实时态）。 */
export const EC20_CALL_PHASES = ['idle', 'incoming', 'dialing', 'answering', 'active'] as const;
export type Ec20CallPhase = (typeof EC20_CALL_PHASES)[number];

/** 音频会话状态（off=未启动；starting=端点解析/开流中；running=四路全就绪）。 */
export const EC20_CALL_AUDIO_STATES = ['off', 'starting', 'running', 'failed'] as const;
export type Ec20CallAudioState = (typeof EC20_CALL_AUDIO_STATES)[number];

/**
 * calls.call_status 中的**终态子集**（沿用 store.ts 的闭集，只排除进行态
 * ringing/active）。终态投影字段用它，从类型上杜绝「把 active 当终态保留」。
 */
export type Ec20TerminalCallStatus = Exclude<Ec20CallStatus, 'ringing' | 'active'>;

/**
 * 终态来源（机器可读闭集，绝不编造）：
 *  - remote-busy / remote-no-answer / remote-no-carrier：modem 的终止 URC；
 *  - user-rejected / user-hangup：用户显式动作（拒接 / 挂断）；
 *  - command-failed：ATA/ATD/QPCMV 等 AT 命令失败；
 *  - audio-failed：运行中音频四路失败（诚实结束，绝不静默变单向）；
 *  - local-error：控制器内部异常（保留 lastError 原文）；
 *  - shutdown：宿主停止/断线收尾结束通话。
 * 只用于诊断/去歧义；面向用户的文案走 call_status（ec20CallStatusLabel）。
 */
export const EC20_CALL_TERMINAL_REASONS = [
  'remote-busy',
  'remote-no-answer',
  'remote-no-carrier',
  'user-rejected',
  'user-hangup',
  'command-failed',
  'audio-failed',
  'local-error',
  'shutdown',
] as const;
export type Ec20CallTerminalReason = (typeof EC20_CALL_TERMINAL_REASONS)[number];

/**
 * 新来电窄事件（RING 后 calls 行已创建；每通来电只触发一次）。
 *
 * 用途：主进程据此弹 Windows 本地通知（title 来电 + 设备别名 + 号码）。
 *  - number 取 calls 行（+CLIP 若先于 RING 到达则已归一；否则如实「未知」）；
 *  - 绝不携带完整 IMEI（displayName 已是 D1 别名）；
 *  - 只读提醒，不代表已接听（本产品绝不自动接听）。
 */
export interface Ec20IncomingCallEvent {
  /** 已落库的 calls 行 id */
  callId: number;
  /** 来电号码（库内归一形态；未知 =「未知」） */
  number: string;
  /** D1 display_name（不含完整 IMEI） */
  displayName: string;
  /** 来电开始时刻（epoch ms） */
  startedAtMs: number;
}

/**
 * 对渲染层暴露的通话实时视图（`ec20:callState`）。
 * - `phase` 是进程内阶段；`callStatus` 是对应 calls 行的真实 DB 状态（可为 null）；
 * - `audio` 只有四路全就绪才是 'running'，绝不谎报；
 * - `recording` 只在 call_recordings 行已落库后为 true；
 * - 终态投影（`terminalStatus`/`terminalReason`/`endMs`/`terminalNumber`）在通话结束后
 *   **跨 idle 保留**，直到下一次拨号/接听/新来电（或控制器重建）才清空；它只取真实终态
 *   （见 Ec20TerminalCallStatus），绝不把 ringing/active 当终态保留，也绝不伪造结果。
 *   字段在控制器/空闲快照里**恒填**（真实值或 null）；类型上标可选只是为了
 *   兼容既有的最小对象字面量（渲染层兜底/测试假件）——消费方不得把「缺失」当终态。
 */
export interface Ec20CallStateView {
  phase: Ec20CallPhase;
  callId: number | null;
  callStatus: Ec20CallStatus | null;
  direction: Ec20CallDirection | null;
  number: string | null;
  startedAtMs: number | null;
  audio: Ec20CallAudioState;
  recording: boolean;
  lastError: string | null;
  /** 最近一次通话终态（ended/missed/rejected/failed/busy/no_answer）；无则 null */
  terminalStatus?: Ec20TerminalCallStatus | null;
  /** 终态来源（机器可读闭集）；无终态为 null */
  terminalReason?: Ec20CallTerminalReason | null;
  /** 终态结束时刻（epoch ms）；无终态为 null */
  endMs?: number | null;
  /**
   * 终态通话号码（与 terminalStatus 同一生命周期）：结束瞬间取当前 calls 行号码，
   * 跨 idle 保留，下一次拨号/接听/新来电清空。供渲染层拼「上一条通话『号码』未接」；
   * +CLIP 未到达即结束如实「未知」，绝不编造。
   */
  terminalNumber?: string | null;
}

/** `ec20:callDial` 入参（号码校验/AT 拼接全在控制器，IPC 只透传原串）。 */
export interface Ec20CallDialInput {
  number: string;
}

/** 动作结果信封（answer/reject/hangup/dial 同一形状）。 */
export type Ec20CallActionResult =
  | { ok: true; state: Ec20CallStateView }
  | { ok: false; state: Ec20CallStateView; error: string };

/** `ec20:callState` 返回形状（与动作结果同构，便于渲染层统一消费）。 */
export type Ec20CallStateEnvelope = Ec20CallActionResult;

/** 空闲快照（服务未启动/未装配控制器时的合法形状）。 */
export function ec20CallIdleState(): Ec20CallStateView {
  return {
    phase: 'idle',
    callId: null,
    callStatus: null,
    direction: null,
    number: null,
    startedAtMs: null,
    audio: 'off',
    recording: false,
    lastError: null,
    terminalStatus: null,
    terminalReason: null,
    endMs: null,
    terminalNumber: null,
  };
}

/** 失败信封（state 缺省 = 当前调用方给的空闲态）。 */
export function ec20CallFailure(
  error: unknown,
  state: Ec20CallStateView = ec20CallIdleState(),
): Ec20CallActionResult {
  return {
    ok: false,
    state,
    error: error instanceof Error ? error.message : String(error ?? '未知错误'),
  };
}

/** 服务传给通话控制器的连接上下文（与入站/出站短信同形 + AT 口 pnpId）。 */
export interface Ec20CallContext {
  /** 完整 IMEI（只用于 device_id/android_id；不跨 IPC） */
  imei: string;
  /** D1 display_name（日志/录音设备名） */
  displayName: string;
  /** AT 口 pnpId（endpointResolver 用它推导 UAC 音频口；缺失则 fail closed） */
  atPnpId: string | null;
  /** ready 守卫的 AT 命令口（stop/reinit 后立即 rejected） */
  command: (cmd: string, opts?: CommandOptions) => Promise<AtCommandResult>;
  /** 本连接尝试是否仍有效 */
  isAlive: () => boolean;
  /**
   * 2026-11-25：实时有效本机号码（CNUM 优先 / SIM 手工档案兜底）。
   * 控制器在**起录时**与**封存时**各取一次：起录值写入 phone_number_owner，
   * 封存只补 NULL（绝不覆盖已有归属）。未配置/未识别 SIM = null。
   */
  getPhoneNumberOwner?: () => string | null;
  /**
   * 2026-11-25：每设备通话录音开关（ec20_devices.record_enabled，服务实时行）。
   * 控制器在**每通电话开始时（prepareAudio）读取一次**：false ⇒ 不启 WavSink、
   * 不建 call_recordings、不入 ASR；音频桥照常四路运行。通话中切换只影响下一通。
   * 未注入 = 视为开启（兼容既有宿主/单测）。
   */
  getRecordingEnabled?: () => boolean;
}

/** 有界退出/断线收尾的原因（决定超时预算与日志语义）。 */
export type Ec20CallShutdownReason = 'quit' | 'reinit' | 'error';

export interface Ec20CallShutdownOptions {
  /** 总预算（毫秒）；缺省 EC20_CALL_SHUTDOWN_TIMEOUT_MS（4s，整车退出 ≤5s 留余量） */
  timeoutMs?: number;
  reason?: Ec20CallShutdownReason;
}

/**
 * 通话控制器生命周期（P1-S3a）：
 *  - ready 时 start()：先补发 AT+QPCMV=0（best-effort），再配置 AT+CLIP=1；
 *  - URC 经 AtEngine.onUrc 派发到 handleUrc（RING/+CLIP/+CLCC/NO CARRIER/BUSY/NO ANSWER）；
 *  - 动作面由 IPC 触发，永不 throw：结果收敛在信封里；
 *  - shutdown() 可 await 且有界：停采→封 WAV→写库→AT+CHUP→AT+QPCMV=0；
 *    service 必须等它返回后才关串口（技术方案 §5-11）；
 *  - dispose() 是 shutdown({reason:'reinit'}) 的别名（兼容既有宿主/测试）。
 */
export interface Ec20CallController {
  start(): Promise<void>;
  handleUrc(e: UrcEvent): Promise<void>;
  dial(input: Ec20CallDialInput): Promise<Ec20CallActionResult>;
  answer(): Promise<Ec20CallActionResult>;
  reject(): Promise<Ec20CallActionResult>;
  hangup(): Promise<Ec20CallActionResult>;
  getState(): Ec20CallStateView;
  shutdown(options?: Ec20CallShutdownOptions): Promise<void>;
  dispose(): Promise<void>;
}