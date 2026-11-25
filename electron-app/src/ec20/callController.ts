/**
 * EC20 通话控制器（P1-S3a）：RING/+CLIP/+CLCC/ATA/ATD/CHUP + 四路音频 + 录音落库。
 *
 * 数据流（接听）：
 *   RING → calls 行（呼入/ringing，不自动接听）
 *   +CLIP → 回填号码
 *   answer() → 解析四路端点 → 开 WavSink + AudioBridge（四路全 running）
 *     → AT+QPCMV=1,2 → ATA → CLCC stat=0/1 → calls active + insertCapturing
 *   NO CARRIER/CHUP → 桥 stop（L=我方/R=对方 WAV 封口）→ QPCMV=0
 *     → finalizeRecording（无音频帧 ⇒ failed，绝不伪造 finalized）→ calls 结束态
 *
 * 数据流（外呼）：
 *   dial(number) → 号码白名单 → 音频四路就绪 → calls 行（呼出/ringing，拨号开始即落库）
 *     → QPCMV=1,2 → ATD<number>; → CLCC stat=0/1 → active + 录音行
 *   BUSY/NO ANSWER/NO CARRIER/CHUP → 诚实结果；未接通不产录音行
 *
 * 硬纪律：
 *  - 本文件零 adb/deviceMonitor/syncManager/callAudioService/scrcpyRunner/bootstrap 依赖；
 *    录音只经 db/callRecordingService 的 insertCapturing/finalizeRecording 单口；
 *  - 命令口/音频/计时器全部注入；单测零真实串口/音频设备/生产库；
 *  - 音频端点 fail closed：宿主端点缺失/歧义/默认/EC20 自身、或 EC20 mic 缺失 ⇒
 *    **绝不 ATA/ATD**（不存在仅监听；QPCMV 失败同样不接听/不拨号）；
 *  - 只有 CLCC mode=0 且 stat=0/1 才 promote active（ATA/ATD 成功不等于接通）；
 *  - stop/reinit 后 disposed=true，任何动作/URC 都不再碰串口；进行中录音以 aborted 收尾。
 */
import { existsSync } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import type { AtCommandResult, AtTimer, CommandOptions, UrcEvent } from './atEngine.js';
import type { ClccRecord } from './atLines.js';
import {
  AT_CALL_ANSWER,
  AT_CALL_CLCC,
  AT_CALL_CLIP_ON,
  AT_CALL_HANGUP,
  AT_CALL_QPCMV_OFF,
  AT_CALL_QPCMV_ON,
  atDialCommand,
} from './constants';
import {
  AudioBridge,
  createDecibriAudioPort,
  type AudioBridgeError,
  type AudioPort,
  type EndpointSelector,
  type StereoFrameSink,
} from './audioBridge.js';
import { fsWavFileOpener, WavSink, type WavFileOpener } from './wavSink.js';
import { buildRecordingPaths, type RecordingPaths } from '../callAudio/paths';
import { normalizePhoneNumber } from '../db/partyContact';
import {
  finalizeRecording,
  insertCapturing,
  type FinalizeInput,
  type InsertCapturingInput,
} from '../db/callRecordingService';
import type { CallRecordingIntegrity, CallRecordingStatus } from '../db/types';
import {
  createEc20Call,
  ec20DeviceId,
  ec20DisplayName,
  updateCallOutcome,
  updateEc20CallNumber,
  type CallOutcomePatch,
  type CreateEc20CallInput,
  type Ec20CallRow,
  type Ec20CallStatus,
} from './store.js';
import {
  CallAudioGateError,
  resolveEc20CallAudioPlan,
  type Ec20CallAudioPlan,
} from './audioRouting';
import {
  buildRegistrySnapshot,
  readWindowsAudioRegistryRaw,
  type WindowsAudioRegistryRaw,
} from './registrySnapshot';
import {
  clccSignals,
  describeCallCommandFailure,
  formatCallDuration,
  hangupTerminalStatus,
  parseClipNumber,
  parseClccRecords,
  terminalStatusForUrc,
  validateDialNumber,
  type Ec20TerminalUrc,
} from './callState';
import {
  ec20CallFailure,
  type Ec20CallActionResult,
  type Ec20CallAudioState,
  type Ec20CallController,
  type Ec20CallDialInput,
  type Ec20CallPhase,
  type Ec20CallShutdownOptions,
  type Ec20CallStateView,
  type Ec20CallTerminalReason,
  type Ec20IncomingCallEvent,
  type Ec20TerminalCallStatus,
} from './callTypes';

/* ============================== 默认参数（单一出处） ============================== */

/** CLCC 轮询周期：只在 ringing/answering/dialing/active 期间跑。 */
export const EC20_CLCC_POLL_MS = 2_000;
/** CLCC 轮询次数上限（约 30 分钟；到此停轮询，URC 仍是唯一可靠的终止信号）。 */
export const EC20_CLCC_MAX_POLLS = 900;
/** 音频桥统一速率（EC20 原生）。 */
export const EC20_CALL_SAMPLE_RATE = 8_000;
/** 录音帧长（与 audioBridge 默认一致；帧数 × 帧长 = 音频秒数）。 */
export const EC20_CALL_FRAME_MS = 40;

/**
 * 退出/断线收尾总预算（技术方案 §5-11：before-quit ≤5s，留 1s 给串口关闭/宿主）。
 * 超时不会让退出吊死：未完成的阶段下次启动由 P1-4 对账兜底。
 */
export const EC20_CALL_SHUTDOWN_TIMEOUT_MS = 4_000;
/** 收尾阶段单条 AT（CHUP / QPCMV=0）的等待上限（正常 modem 亚秒级）。 */
export const EC20_CALL_SHUTDOWN_COMMAND_TIMEOUT_MS = 500;

const TERMINAL_STATUSES: ReadonlySet<Ec20CallStatus> = new Set([
  'ended',
  'missed',
  'rejected',
  'failed',
  'busy',
  'no_answer',
]);

/** 终止 URC → 终态来源（机器可读；面向用户文案仍走 call_status）。 */
const TERMINAL_URC_REASONS: Readonly<Record<Ec20TerminalUrc, Ec20CallTerminalReason>> = {
  BUSY: 'remote-busy',
  NO_ANSWER: 'remote-no-answer',
  NO_CARRIER: 'remote-no-carrier',
};

const systemAtTimer: AtTimer = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms) as unknown as number,
  clearTimeout: (id) => globalThis.clearTimeout(id),
};

/* ============================== 注入端口 ============================== */

/** calls 表写口（P1-D1 store 单口；测试可注入内存假件）。 */
export interface Ec20CallStorePort {
  createCall(input: CreateEc20CallInput): Ec20CallRow;
  updateOutcome(callId: number, patch: CallOutcomePatch): Ec20CallRow;
  updateNumber(callId: number, number: string): Ec20CallRow;
}

/** 录音持久化写口（生产 = db/callRecordingService；SQL 不散落在控制器）。 */
export interface Ec20CallRecordingStorePort {
  insertCapturing(input: InsertCapturingInput): number;
  finalizeRecording(id: number, patch: FinalizeInput): void;
}

/** 录音文件 IO（生产 = node:fs；测试 = 内存文件，绝不碰真实盘）。 */
export interface Ec20CallRecordingIo {
  ensureDir(dir: string): void | Promise<void>;
  openWavFile(tmpPath: string): WavFileOpener;
  finalizeFile(tmpPath: string, finalPath: string): Promise<{ size: number | null }>;
  removeFile(path: string): void | Promise<void>;
  /** 同名避让（buildRecordingPaths 的 exists 回调；缺省视为不存在） */
  existsFile?(path: string): boolean;
}

/** 音频端点/端口注入。 */
export interface Ec20CallAudioOptions {
  createPort?: () => Promise<AudioPort>;
  readRegistry?: () => Promise<WindowsAudioRegistryRaw>;
  /**
   * 宿主耳机麦克风：显式 id/GUID/index；null/缺省 = 自动选择（唯一出处
   * hostAudioSelection）：物理默认优先，排除 EC20 UAC 与虚拟设备；
   * 没有任何可用物理候选才 fail closed。
   */
  hostMic?: EndpointSelector | null;
  /** 宿主耳机扬声器：同上 */
  hostSpeaker?: EndpointSelector | null;
  sampleRate?: number;
  frameMs?: number;
}

export interface Ec20CallRecordingOptions {
  rootDir: string;
  store: Ec20CallRecordingStorePort;
  io: Ec20CallRecordingIo;
  /**
   * 每设备录音开关 getter（2026-11-25，来自 ec20_devices.record_enabled）。
   * 控制器在**每通电话开始时**读取一次：
   *  - false ⇒ 不启 WavSink、不建目录/WAV、不 insertCapturing、不入 ASR；
   *    双向音频桥照常运行，通话/短信完全不受影响；
   *  - 通话中切换只影响下一通（当前通话保持起录决定，绝不中途删档）；
   *  - 未注入 = 开启（兼容既有宿主）；getter 抛错 = fail closed（不录）。
   */
  isEnabled?: () => boolean;
}

export interface Ec20CallControllerDeps {
  imei: string;
  displayName?: string | null;
  atPnpId?: string | null;
  command: (cmd: string, opts?: CommandOptions) => Promise<AtCommandResult>;
  isAlive?: () => boolean;
  store?: Ec20CallStorePort;
  /** 缺省 = 不启用通话音频/录音（动作 fail closed；服务仍可只 RING 落库） */
  audio?: Ec20CallAudioOptions | null;
  recordings?: Ec20CallRecordingOptions | null;
  timer?: AtTimer;
  now?: () => number;
  clccPollMs?: number;
  clccMaxPolls?: number;
  onAudioError?: (error: Error) => void;
  /**
   * 2026-11-25：有效本机号码 getter（CNUM 优先 / SIM 手工档案兜底）。
   * 起录时写入 call_recordings.phone_number_owner；封存时只补 NULL。
   * 异常/未配置一律按 null（录音归属宁缺毋滥，绝不串号）。
   */
  getPhoneNumberOwner?: () => string | null;
  /** 录音 finalized 后的 ASR 入队钩子（本卡只暴露，绝不 import callAudioService） */
  onRecordingFinalized?: (recordingId: number, callId: number) => void;
  /**
   * 新来电窄事件（Windows 本地通知的数据源）：只在**每个新来电 RING 落库后**
   * 触发一次；重复 RING / 呼叫等待 / 接听动作均不再触发。号码取 calls 行
   * （+CLIP 若先到则已归一，否则「未知」）。回调异常被隔离，绝不影响通话链。
   * 绝不自动接听——宿主只做提醒。
   */
  onIncomingCall?: (event: Ec20IncomingCallEvent) => void;
  onError?: (error: Error) => void;
  log?: { error: (...args: unknown[]) => void };
}

/* ============================== 生产适配器 ============================== */

export function createEc20CallStoreAdapter(dbPath?: string): Ec20CallStorePort {
  return {
    createCall: (input) => createEc20Call(input, dbPath),
    updateOutcome: (callId, patch) => updateCallOutcome(callId, patch, dbPath),
    updateNumber: (callId, number) => updateEc20CallNumber(callId, number, dbPath),
  };
}

export function createEc20CallRecordingStoreAdapter(
  dbPath?: string,
): Ec20CallRecordingStorePort {
  return {
    insertCapturing: (input) => insertCapturing(input, dbPath),
    finalizeRecording: (id, patch) => finalizeRecording(id, patch, dbPath),
  };
}

/** 生产文件 IO：目录创建、WAV 打开、封口改名（tmp → master）、失败清理。 */
export function createEc20CallRecordingIo(): Ec20CallRecordingIo {
  return {
    ensureDir: async (dir) => {
      await mkdir(dir, { recursive: true });
    },
    openWavFile: (tmpPath) => fsWavFileOpener(tmpPath),
    finalizeFile: async (tmpPath, finalPath) => {
      await rename(tmpPath, finalPath);
      const info = await stat(finalPath);
      return { size: info.size };
    },
    removeFile: async (path) => {
      await rm(path, { force: true });
    },
    existsFile: (path) => existsSync(path),
  };
}

/* ============================== 内部类型 ============================== */

interface CountingSink extends StereoFrameSink {
  readonly frames: number;
  readonly bytes: number;
}

interface AudioSession {
  port: AudioPort;
  bridge: AudioBridge;
  /** 录音汇；录音开关关闭 = null（桥仍在跑，只是不落盘） */
  sink: CountingSink | null;
  /** 录音路径；录音开关关闭 = null（不建目录、不开 WAV） */
  paths: RecordingPaths | null;
  /** 本通开始时的录音开关快照（中途切换不改变本通行为） */
  recordingEnabled: boolean;
  sampleRate: number;
  frameMs: number;
  /** 桥在会话中失败（含启动阶段回调） */
  bridgeFailed: boolean;
  lastBridgeError: string | null;
}

function createCountingSink(inner: WavSink): CountingSink {
  let frames = 0;
  let bytes = 0;
  return {
    get frames() {
      return frames;
    },
    get bytes() {
      return bytes;
    },
    appendStereoFrame(left, right) {
      frames += 1;
      bytes += (left.length + right.length) * 2;
      return inner.appendStereoFrame(left, right);
    },
    flush: () => inner.flush(),
    close: (options) => inner.close(options),
  };
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isTerminal(
  status: Ec20CallStatus | null | undefined,
): status is Ec20TerminalCallStatus {
  return !!status && TERMINAL_STATUSES.has(status);
}

function toRecordingDirection(direction: string | null | undefined): 'in' | 'out' {
  return direction === '呼入' ? 'in' : 'out';
}

/**
 * 有效本机号码快照（录音归属唯一来源）：
 * getter 异常/空串一律 null；号码不是敏感脱敏对象（用户要求完整保留）。
 */
function readPhoneOwner(deps: Ec20CallControllerDeps): string | null {
  try {
    const value = deps.getPhoneNumberOwner?.();
    const s = typeof value === 'string' ? value.trim() : '';
    return s || null;
  } catch {
    return null;
  }
}

/**
 * 每通电话开始时的录音开关快照（唯一读取点）。
 * 未注入 getter = 开启（兼容既有宿主）；getter 抛错 = fail closed：
 * 无法确认开关状态时绝不在用户不知情的情况下录音。
 */
function readRecordingEnabled(recordings: Ec20CallRecordingOptions): boolean {
  if (!recordings.isEnabled) return true;
  try {
    return recordings.isEnabled() !== false;
  } catch {
    return false;
  }
}

/* ============================== 控制器 ============================== */

export function createEc20CallController(deps: Ec20CallControllerDeps): Ec20CallController {
  const imei = String(deps.imei ?? '').trim();
  if (!imei) throw new Error('EC20 通话控制器需要 IMEI');
  const displayName = String(deps.displayName ?? '').trim() || ec20DisplayName(imei);
  const atPnpId = typeof deps.atPnpId === 'string' && deps.atPnpId.trim() ? deps.atPnpId.trim() : null;
  const store = deps.store ?? createEc20CallStoreAdapter();
  const timer = deps.timer ?? systemAtTimer;
  const now = deps.now ?? (() => Date.now());
  const clccPollMs = deps.clccPollMs ?? EC20_CLCC_POLL_MS;
  const clccMaxPolls = deps.clccMaxPolls ?? EC20_CLCC_MAX_POLLS;
  const sampleRate = deps.audio?.sampleRate ?? EC20_CALL_SAMPLE_RATE;
  const frameMs = deps.audio?.frameMs ?? EC20_CALL_FRAME_MS;

  let phase: Ec20CallPhase = 'idle';
  let call: Ec20CallRow | null = null;
  let number: string | null = null;
  let pendingClip: string | null = null;
  let callStartedAtMs: number | null = null;
  let audioState: Ec20CallAudioState = 'off';
  let audioSession: AudioSession | null = null;
  let recordingId: number | null = null;
  let lastError: string | null = null;
  /**
   * 最近一次通话终态投影（S3b）：endCall 写入，**跨 idle 保留**，
   * 仅在下一次拨号/接听/新来电时清空。只装真实终态（Ec20TerminalCallStatus），
   * 绝不把 ringing/active 当终态保留（P1：旧实现 idle 后全清，UI 永远看不到结果）。
   */
  let terminalStatus: Ec20TerminalCallStatus | null = null;
  let terminalReason: Ec20CallTerminalReason | null = null;
  let terminalEndMs: number | null = null;
  /**
   * 终态号码（与终态三字段同一生命周期）：结束瞬间取当前 calls 行号码，
   * 跨 idle 保留，下一次拨号/接听/新来电清空。供渲染层拼
   * 「上一条通话『号码』未接」；+CLIP 未到即结束如实「未知」。
   */
  let terminalNumber: string | null = null;

  let started = false;
  let disposed = false;
  /** 当前退出收尾的 in-flight Promise（shutdown/dispose 幂等，同一轮只跑一次）。 */
  let shutdownPromise: Promise<void> | null = null;
  /**
   * 拒接等「用户意图终态」：必须在 CHUP 之前记下，否则 CHUP 期间先到的
   * NO CARRIER 会被诚实映射成 missed，把 rejected 竞态写丢（P2）。
   */
  let pendingTerminalStatus: Ec20TerminalCallStatus | null = null;
  let ending = false;
  let actionInFlight = false;
  let audioStarting = false;
  let answerSent = false;
  let dialSent = false;
  let callSeq = 0;
  let pollTimerId: number | null = null;
  let pollCount = 0;
  let pollInFlight = false;

  function alive(): boolean {
    if (disposed) return false;
    try {
      return deps.isAlive ? deps.isAlive() : true;
    } catch {
      return false;
    }
  }

  function report(error: unknown, label?: string): void {
    const err = error instanceof Error ? error : new Error(String(error));
    lastError = label ? `${label}：${err.message}` : err.message;
    try {
      deps.log?.error('[EC20 通话]', label ?? '', err.message);
    } catch {
      /* 日志出口异常绝不影响通话链 */
    }
    try {
      deps.onError?.(err);
    } catch {
      /* 回调异常绝不影响通话链 */
    }
  }

  function rememberTerminal(
    status: Ec20TerminalCallStatus,
    reason: Ec20CallTerminalReason,
    endMs: number,
    callNumber: string,
  ): void {
    terminalStatus = status;
    terminalReason = reason;
    terminalEndMs = endMs;
    terminalNumber = String(callNumber ?? '').trim() || null;
  }

  /** 新一通电话开始（拨号/接听/来电）才清上一条终态；idle 期间一直保留。 */
  function clearTerminal(): void {
    terminalStatus = null;
    terminalReason = null;
    terminalEndMs = null;
    terminalNumber = null;
  }

  function getState(): Ec20CallStateView {
    const idle = phase === 'idle';
    return {
      phase,
      callId: idle ? null : (call?.id ?? null),
      callStatus: idle ? null : (call?.call_status ?? null),
      direction: idle ? null : ((call?.direction as '呼入' | '呼出' | undefined) ?? null),
      number: idle ? null : number,
      startedAtMs: idle ? null : callStartedAtMs,
      audio: audioState,
      recording: recordingId !== null,
      lastError,
      // 终态是独立投影：idle 后仍保留（不混进 callStatus/callId，也不伪装 active）
      terminalStatus,
      terminalReason,
      endMs: terminalEndMs,
      terminalNumber,
    };
  }

  async function command(cmd: string, opts?: CommandOptions): Promise<AtCommandResult> {
    if (!alive()) return { status: 'rejected', lines: [], errorCode: 'NOT-READY' };
    try {
      return await deps.command(cmd, opts);
    } catch (e) {
      return { status: 'io-error', lines: [], errorCode: errText(e) };
    }
  }

  /**
   * 收尾命令口：shutdown 已把 disposed 置位，但仍必须在关串口前把 CHUP/QPCMV=0
   * 发出去。这里绕开 alive() 守卫（串口是否还可用由上层 command 端口的 stop 守卫决定）。
   */
  async function rawCommand(cmd: string, timeoutMs?: number): Promise<AtCommandResult> {
    try {
      return await deps.command(cmd, timeoutMs === undefined ? undefined : { timeoutMs });
    } catch (e) {
      return { status: 'io-error', lines: [], errorCode: errText(e) };
    }
  }

  /**
   * 有界等待：ms 到期返回 {timedOut:true}（永不 reject）。
   * 计时器用注入的 AtTimer（生产=系统计时器，测试=fake 计时器）。
   */
  function withBudget<T>(
    pending: Promise<T>,
    ms: number,
  ): Promise<{ timedOut: boolean; value?: T; error?: unknown }> {
    if (!(ms > 0)) return Promise.resolve({ timedOut: true });
    return new Promise((resolve) => {
      let settled = false;
      const id = timer.setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve({ timedOut: true });
      }, ms);
      pending.then(
        (value) => {
          if (settled) return;
          settled = true;
          timer.clearTimeout(id);
          resolve({ timedOut: false, value });
        },
        (error) => {
          if (settled) return;
          settled = true;
          timer.clearTimeout(id);
          resolve({ timedOut: false, error });
        },
      );
    });
  }

  /* ---------- CLCC 轮询 ---------- */

  function cancelPoll(): void {
    if (pollTimerId !== null) {
      timer.clearTimeout(pollTimerId);
      pollTimerId = null;
    }
  }

  function pollable(): boolean {
    return phase === 'incoming' || phase === 'answering' || phase === 'dialing' || phase === 'active';
  }

  function schedulePoll(): void {
    cancelPoll();
    if (disposed || !alive() || !pollable()) return;
    if (pollCount >= clccMaxPolls) return;
    pollTimerId = timer.setTimeout(() => {
      pollTimerId = null;
      void pollClcc();
    }, clccPollMs);
  }

  async function pollClcc(): Promise<void> {
    if (disposed || !alive() || !pollable() || pollInFlight) {
      schedulePoll();
      return;
    }
    pollCount += 1;
    pollInFlight = true;
    try {
      const result = await command(AT_CALL_CLCC);
      if (disposed || !alive() || !pollable()) return;
      if (result.status === 'ok') {
        for (const record of parseClccRecords(result.lines)) onClccRecord(record);
      }
    } catch (e) {
      report(e, 'CLCC 轮询异常');
    } finally {
      pollInFlight = false;
      schedulePoll();
    }
  }

  function onClccRecord(record: ClccRecord | null | undefined): void {
    if (!record || !record.voice) return;
    if (!Number.isInteger(record.stat) || record.stat < 0 || record.stat > 5) return;
    if (!call) return;
    // 单通话控制器：CLCC 行必须属于当前这路（方向一致；号码两边都已知时归一后一致）。
    // 这条守卫防的是「另一路已存在的 mode=0 通话把当前行误 promote 成 active」（No false active）。
    const expectedDir = call.direction === '呼入' ? 1 : 0;
    if (record.dir !== expectedDir) return;
    const currentNumber = String(call.number ?? '').trim();
    const recordNumber = String(record.number ?? '').trim();
    if (recordNumber && currentNumber && currentNumber !== '未知') {
      const normalizedRecord = normalizePhoneNumber(recordNumber) || recordNumber;
      if (normalizedRecord !== currentNumber) return;
    }
    const signals = clccSignals(record);
    // 呼叫等待首期不建第二路（单通话控制器）；绝不把等待中的第二路伪装成 current。
    if (signals.waiting) return;
    if (!signals.active) return;
    void maybeActivate();
  }

  /* ---------- 状态迁移 ---------- */

  async function maybeActivate(): Promise<void> {
    if (!call || phase === 'active' || ending) return;
    if (phase !== 'answering' && phase !== 'dialing') return;
    const setupOk = call.direction === '呼入' ? answerSent : dialSent;
    if (!setupOk) return; // ATA/ATD 尚未成功：绝不只凭 CLCC 幽灵行/外部状态报接通
    if (!audioSession || !audioSession.bridge.running || audioSession.bridge.failed) return;

    try {
      call = store.updateOutcome(call.id, { callStatus: 'active' });
    } catch (e) {
      report(e, '通话接通状态落库失败');
      return;
    }
    phase = 'active';
    startRecording(call);
  }

  function startRecording(current: Ec20CallRow): void {
    const recordings = deps.recordings;
    const session = audioSession;
    if (!recordings || !session || recordingId !== null) return;
    // 录音开关在本通开始时已快照：关闭 ⇒ 绝不 insertCapturing（也不产生失败行）。
    if (!session.recordingEnabled) return;
    const paths = session.paths;
    if (!paths) {
      report(new Error('录音路径未初始化（录音已开启）'), '录音行建立失败');
      return;
    }
    const startMs = callStartedAtMs ?? now();
    try {
      recordingId = recordings.store.insertCapturing({
        device_serial: ec20DeviceId(imei),
        device_name: displayName,
        phone_number_owner: readPhoneOwner(deps),
        number: current.number,
        direction: toRecordingDirection(current.direction),
        call_start_ms: startMs,
        audio_source: 'ec20-uac',
        tmp_path: paths.tmpPath,
        integrity: {
          coverage: 'stereo-self-peer',
          streamMode: 'stereo-self-peer',
        },
      });
    } catch (e) {
      recordingId = null;
      lastError = `录音行落库失败：${errText(e)}`;
      try {
        deps.onError?.(e instanceof Error ? e : new Error(String(e)));
      } catch {
        /* 回调异常不影响通话 */
      }
    }
  }

  /* ---------- 音频准备/收尾 ---------- */

  async function prepareAudio(
    direction: '呼入' | '呼出',
    rawNumber: string,
    startMs: number,
    seq: number,
  ): Promise<AudioSession> {
    const audio = deps.audio;
    if (!audio) {
      throw new CallAudioGateError(
        'audio-not-configured',
        'EC20 通话音频未配置（本产品要求宿主耳机双向通话，不存在仅监听）',
      );
    }
    const recordings = deps.recordings;
    if (!recordings) {
      throw new CallAudioGateError(
        'recording-not-configured',
        'EC20 通话录音未配置（内部接线错误）',
      );
    }
    // 每通开始时读取一次；关闭只影响录音，不影响音频/通话。
    const recordingEnabled = readRecordingEnabled(recordings);

    audioStarting = true;
    audioState = 'starting';
    let sink: WavSink | null = null;
    let bridge: AudioBridge | null = null;
    let paths: RecordingPaths | null = null;
    let sessionRef: AudioSession | null = null;

    try {
      const port = await (audio.createPort ?? createDecibriAudioPort)();
      const inputs = port.listInputs();
      const outputs = port.listOutputs();
      const raw =
        audio.readRegistry !== undefined
          ? await audio.readRegistry()
          : await readWindowsAudioRegistryRaw();
      const snapshot = buildRegistrySnapshot(raw, inputs, outputs);
      const plan: Ec20CallAudioPlan = resolveEc20CallAudioPlan({
        atPnpId,
        snapshot,
        inputs,
        outputs,
        hostMic: audio.hostMic ?? null,
        hostSpeaker: audio.hostSpeaker ?? null,
      });

      // 录音开关关闭：不建目录、不开 WAV、不建计数汇；桥仍以无 sink 模式运行。
      if (recordingEnabled) {
        paths = buildRecordingPaths(
          recordings.rootDir,
          displayName,
          { number: rawNumber, direction: direction === '呼入' ? 'in' : 'out', startMs },
          recordings.io.existsFile ?? (() => false),
        );
        await recordings.io.ensureDir(paths.dir);
        sink = await WavSink.open({
          open: recordings.io.openWavFile(paths.tmpPath),
          sampleRate,
          channels: 2,
        });
      }
      const counting = sink ? createCountingSink(sink) : null;

      bridge = new AudioBridge({
        port,
        ...(counting ? { sink: counting } : {}),
        localMic: plan.localMic,
        localSpeaker: plan.localSpeaker,
        remoteMic: plan.remoteMic,
        remoteSpeaker: plan.remoteSpeaker,
        sampleRate,
        frameMs,
        onError: (e: AudioBridgeError) => {
          if (sessionRef) {
            sessionRef.bridgeFailed = true;
            sessionRef.lastBridgeError = e.message;
          }
          report(e, '音频流失败');
          try {
            deps.onAudioError?.(e);
          } catch {
            /* 回调异常不影响通话 */
          }
          // 启动阶段的失败由 prepareAudio 收敛（此时可能还没有 calls 行）；
          // 运行中失败意味着无法继续双向通话 ⇒ 诚实结束，绝不静默变单向/仅监听。
          if (!audioStarting && !disposed && phase !== 'idle' && !ending) {
            audioState = 'failed';
            void endCall('failed', { endMs: now(), reason: 'audio-failed' });
          }
        },
      });
      await bridge.start();
      if (!alive() || seq !== callSeq || disposed) {
        throw new Error('通话已结束，音频启动作废');
      }
      const session: AudioSession = {
        port,
        bridge,
        sink: counting,
        paths,
        recordingEnabled,
        sampleRate,
        frameMs,
        bridgeFailed: bridge.failed,
        lastBridgeError: null,
      };
      sessionRef = session;
      // start() 只在四路全 running 时 resolve；这里再复核一次（防启动后瞬间失败）。
      if (!bridge.running || bridge.failed) {
        throw new Error('音频四路未全部就绪（拒绝在缺路状态下接听/拨号）');
      }
      return session;
    } catch (e) {
      try {
        if (bridge) await bridge.stop();
        else if (sink) await sink.close({ removeIfEmpty: true });
      } catch {
        /* 尽力收尾 */
      }
      if (paths) {
        try {
          await recordings.io.removeFile(paths.tmpPath);
        } catch {
          /* 清理失败不覆盖原始原因 */
        }
      }
      throw e;
    } finally {
      audioStarting = false;
      if (audioState === 'starting') audioState = 'off';
    }
  }

  async function rollbackAudio(
    session: AudioSession | null,
    sendQpcmv0: boolean,
  ): Promise<void> {
    if (sendQpcmv0) await command(AT_CALL_QPCMV_OFF);
    if (!session) {
      audioState = 'off';
      return;
    }
    try {
      await session.bridge.stop();
    } catch (e) {
      report(e, '音频收尾失败');
    }
    if (session.paths) {
      try {
        await deps.recordings?.io.removeFile(session.paths.tmpPath);
      } catch {
        /* 尽力清理 */
      }
    }
    audioState = 'off';
  }

  /* ---------- 结束/封存 ---------- */

  function fileExists(path: string | null | undefined): boolean {
    if (!path) return false;
    try {
      return deps.recordings?.io.existsFile?.(path) === true;
    } catch {
      return false;
    }
  }

  async function stopAndFinalize(
    session: AudioSession,
    callRow: Ec20CallRow,
    endMs: number,
    mode: 'normal' | 'failed' | 'aborted',
  ): Promise<void> {
    // 停桥会 flush 分帧余量并关闭 WavSink：帧数/统计必须在 stop 之后读，
    // 否则短通话的尾帧被漏计，明明有音频却误判 failed（P2）。
    try {
      await session.bridge.stop(); // 桥负责 flush/close 录音汇（WavSink）
    } catch (e) {
      report(e, '音频桥收尾失败');
    }
    const stats = session.bridge.stats;
    const frames = session.sink?.frames ?? 0;
    const bridgeFailed = session.bridge.failed || session.bridgeFailed;
    const capturedSec = Math.max(0, (frames * session.frameMs) / 1000);
    const callStart = callStartedAtMs ?? endMs;
    const wallSec = Math.max(0, (endMs - callStart) / 1000);
    const streamError = session.lastBridgeError ?? null;

    const id = recordingId;
    recordingId = null;
    const paths = session.paths;
    // 录音开关关闭（本通快照）或路径未建：没有 WAV/录音行，绝不 finalize 空行；
    // 若存在残留 tmp（录音开启但 insert 失败），仍按「无 row 才删」清理。
    if (id === null || !session.recordingEnabled || !paths) {
      if (paths) {
        try {
          await deps.recordings?.io.removeFile(paths.tmpPath);
        } catch {
          /* 清理失败不影响通话结果 */
        }
      }
      return;
    }

    let status: CallRecordingStatus =
      mode === 'aborted'
        ? 'aborted'
        : mode === 'failed' || bridgeFailed || frames === 0
          ? 'failed'
          : 'finalized';

    let finalPath: string | null = null;
    let finalSize: number | null = null;

    if (frames > 0) {
      // P1-2：只要真的录到帧，失败/中断也必须封口并保留证据（raw/master 路径），
      // 不能在退出/断线/桥故障时把 WAV 删掉让 repair 无从恢复。
      try {
        const sealed = await (deps.recordings?.io.finalizeFile(
          paths.tmpPath,
          paths.masterPath,
        ) ?? Promise.resolve({ size: null }));
        finalPath = paths.masterPath;
        finalSize = sealed.size ?? null;
      } catch (e) {
        // rename 成功、stat/后续失败：master 已在盘上，绝不删 tmp、也绝不把 DB 留空
        // 让她变成孤儿文件。反之 rename 前失败：tmp 仍是唯一证据，保留并落路径。
        if (fileExists(paths.masterPath)) {
          // rename 已成功（只是 stat/后续失败）：文件已是封口主档，finalized 仍诚实。
          finalPath = paths.masterPath;
        } else if (fileExists(paths.tmpPath)) {
          // rename 未发生：tmp 是唯一证据，保留并落路径；但绝不能宣称 finalized
          //（扩展名与主档语义都不对，ASR/播放链不得拿它当封存件）。
          finalPath = paths.tmpPath;
          status = 'failed';
          lastError = `录音封存失败（已保留原件）：${errText(e)}`;
        } else {
          status = 'failed';
          lastError = `录音封存失败：${errText(e)}`;
        }
        if (finalPath && status !== 'failed') {
          lastError = `录音封存告警（已保留文件）：${errText(e)}`;
        }
      }
    } else {
      // 一帧都没有：没有证据可留，删 tmp 并清空可能指向已删文件的路径。
      try {
        await deps.recordings?.io.removeFile(paths.tmpPath);
      } catch {
        /* 清理失败不伪造成功 */
      }
    }
    if (status === 'finalized' && frames > 0 && !finalPath) status = 'failed';

    const integrity: CallRecordingIntegrity = {
      coverage: 'stereo-self-peer',
      streamMode: 'stereo-self-peer',
      wallSec,
      ec20: {
        frames,
        durationSec: capturedSec,
        droppedFrames: stats.droppedFrames,
        outputDroppedFrames: stats.outputDroppedFrames,
        inputPauses: stats.inputPauses,
        inputOverruns: stats.inputOverruns,
        outputUnderruns: stats.outputUnderruns,
        ...(bridgeFailed ? { bridgeFailed: true } : {}),
      },
      ...(status === 'failed'
        ? {
            error:
              streamError ??
              (frames === 0 ? '未采集到任何音频帧' : '录音未封存成功（原件已保留）'),
          }
        : status === 'aborted'
          ? { error: '应用停止/通话中断，录音未封存（原件已保留）' }
          : {}),
    };

    try {
      deps.recordings?.store.finalizeRecording(id, {
        status,
        call_end_ms: endMs,
        captured_sec: capturedSec,
        raw_path: finalPath,
        raw_size: finalSize,
        master_path: finalPath,
        master_size: finalSize,
        sample_rate: session.sampleRate,
        channels: 2,
        truncated: stats.droppedFrames > 0 || bridgeFailed || status !== 'finalized',
        integrity,
        call_id: callRow.id,
        number: callRow.number,
        direction: toRecordingDirection(callRow.direction),
        // 2026-11-25：起录后才拿到的有效本机号码在封存时补写；
        // finalize 的 SQL 是 COALESCE，已有 owner 绝不会被覆盖。
        phone_number_owner: readPhoneOwner(deps),
        ...(frames === 0 ? { clear_paths: true } : {}),
      });
      if (status === 'finalized') {
        try {
          deps.onRecordingFinalized?.(id, callRow.id);
        } catch (e) {
          report(e, '录音 finalized 回调异常');
        }
      }
    } catch (e) {
      report(e, '录音封存落库失败');
    }
  }

  /**
   * 结束当前通话：只在第一次调用生效（并发 URC/动作共用）。
   * 先 QPCMV=0（若桥曾启动或调用方要求），再停桥封录音，最后写 calls 结果。
   */
  async function endCall(
    status: Ec20TerminalCallStatus,
    opts: {
      endMs?: number;
      aborted?: boolean;
      skipQpcmv?: boolean;
      forceQpcmv?: boolean;
      error?: string;
      /** 终态来源（必填：每个结束路径必须如实说明为什么结束） */
      reason: Ec20CallTerminalReason;
    },
  ): Promise<boolean> {
    if (ending) return false;
    const current = call;
    if (!current) {
      phase = 'idle';
      audioState = 'off';
      return false;
    }
    if (isTerminal(current.call_status)) return false;

    ending = true;
    const endMs = opts.endMs ?? now();
    callSeq += 1;
    cancelPoll();
    const session = audioSession;
    audioSession = null;
    const shouldQpcmv = opts.skipQpcmv !== true && (session !== null || opts.forceQpcmv === true);
    if (shouldQpcmv) await command(AT_CALL_QPCMV_OFF);
    if (opts.error) lastError = opts.error;

    if (session) {
      try {
        await stopAndFinalize(
          session,
          current,
          endMs,
          opts.aborted === true ? 'aborted' : opts.error ? 'failed' : 'normal',
        );
      } catch (e) {
        // 收尾异常绝不能把 ending 闩住（否则此后没有任何通话能结束/重建）。
        report(e, '录音收尾失败');
      }
    }
    audioState = 'off';

    try {
      call = store.updateOutcome(current.id, {
        callStatus: status,
        callEndMs: endMs,
        duration: formatCallDuration(callStartedAtMs, endMs),
      });
    } catch (e) {
      // 落库失败不改变「这通电话确实以该终态结束」的事实；原因在 lastError 里如实暴露，
      // 终态仍投影给渲染层（绝不把已结束的通话说成仍在进行）。
      report(e, '通话结果落库失败');
    }

    // 终态投影必须在清空当前通话之前落定，并跨 idle 保留（S3b）。
    // 号码与终态同一生命周期：取当前 calls 行（+CLIP 已回填则用回填值）。
    rememberTerminal(status, opts.reason, endMs, current.number);

    phase = 'idle';
    number = null;
    pendingClip = null;
    pendingTerminalStatus = null;
    callStartedAtMs = null;
    answerSent = false;
    dialSent = false;
    ending = false;
    return true;
  }

  /* ---------- 来电 ---------- */

  async function onRing(): Promise<void> {
    if (disposed || !alive()) return;
    if (phase !== 'idle') return; // 重复 RING/呼叫等待：首期只维护一路

    // 新一轮来电：上一条终态不再代表当前，清掉（终态只跨 idle 保留）。
    clearTerminal();
    const startMs = now();
    callSeq += 1;
    const seq = callSeq;
    const candidate = pendingClip ?? '未知';
    try {
      call = store.createCall({
        imei,
        seed: `ring:${startMs}:${seq}`,
        direction: '呼入',
        number: candidate,
        callStatus: 'ringing',
        time: new Date(startMs).toISOString(),
      });
    } catch (e) {
      call = null;
      report(e, '来电落库失败');
      return;
    }
    phase = 'incoming';
    number = call.number;
    callStartedAtMs = startMs;
    answerSent = false;
    dialSent = false;
    pendingTerminalStatus = null;
    pollCount = 0;
    lastError = null;

    // Windows 本地通知：每个新来电（新 RING）只回调一次——重复 RING / 呼叫等待 / 接听
    // 都在上方 phase !== 'idle' 或动作面被挡住。号码取已落库的 calls 行
    //（+CLIP 若先于 RING 到达已归一；否则如实「未知」，绝不编造）。
    // 回调异常隔离：通知失败绝不影响落库/响铃。
    try {
      deps.onIncomingCall?.({
        callId: call.id,
        number: call.number,
        displayName,
        startedAtMs: startMs,
      });
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      try {
        deps.log?.error('[EC20 通话]', '来电通知回调异常', err.message);
      } catch {
        /* 日志出口异常绝不影响通话链 */
      }
      try {
        deps.onError?.(err);
      } catch {
        /* 回调异常绝不影响通话链 */
      }
    }
    schedulePoll();
  }

  async function applyClip(raw: string): Promise<void> {
    pendingClip = raw;
    if (!call || isTerminal(call.call_status)) return;
    try {
      call = store.updateNumber(call.id, raw);
      number = call.number;
    } catch (e) {
      report(e, '来电号码回填失败');
    }
  }

  /* ---------- 动作 ---------- */

  function busyOrNotReady(): Ec20CallActionResult | null {
    if (disposed || !alive()) return ec20CallFailure('EC20 未就绪，通话操作未执行', getState());
    if (actionInFlight) return ec20CallFailure('另一个通话操作正在进行，请稍后再试', getState());
    return null;
  }

  async function answer(): Promise<Ec20CallActionResult> {
    const blocked = busyOrNotReady();
    if (blocked) return blocked;
    if (phase !== 'incoming' || !call || call.direction !== '呼入') {
      return ec20CallFailure('当前没有可接听的来电', getState());
    }
    // 接听也是一通新通话的起点：清掉上一条终态（正常已由 RING 清过，这里幂等兜底）。
    clearTerminal();
    actionInFlight = true;
    const seq = callSeq;
    const current = call;
    let session: AudioSession | null = null;
    lastError = null;
    phase = 'answering';
    try {
      session = await prepareAudio('呼入', current.number, callStartedAtMs ?? now(), seq);
      if (disposed || !alive() || seq !== callSeq || phase !== 'answering') {
        await rollbackAudio(session, false);
        return ec20CallFailure('通话已结束，接听未执行', getState());
      }
      audioSession = session;
      audioState = 'running';

      const pcmv = await command(AT_CALL_QPCMV_ON);
      if (disposed || !alive() || seq !== callSeq || phase !== 'answering') {
        await rollbackAudio(session, false);
        audioSession = null;
        return ec20CallFailure('通话已结束，接听未执行', getState());
      }
      if (pcmv.status !== 'ok') {
        const msg = describeCallCommandFailure('音频通路开启', pcmv);
        await rollbackAudio(session, true);
        audioSession = null;
        phase = 'incoming';
        return ec20CallFailure(msg, getState());
      }

      const ata = await command(AT_CALL_ANSWER);
      if (disposed || !alive() || seq !== callSeq || phase !== 'answering') {
        await rollbackAudio(audioSession, false);
        audioSession = null;
        return ec20CallFailure('通话已结束，接听结果未知', getState());
      }
      if (ata.status !== 'ok') {
        const msg = describeCallCommandFailure('接听', ata);
        await rollbackAudio(audioSession, true);
        audioSession = null;
        phase = 'incoming';
        return ec20CallFailure(msg, getState());
      }

      answerSent = true;
      pollCount = 0;
      schedulePoll();
      return { ok: true, state: getState() };
    } catch (e) {
      if (session && audioSession === session) {
        await rollbackAudio(session, true);
        audioSession = null;
      } else if (session) {
        await rollbackAudio(session, false);
      }
      phase = call && !isTerminal(call.call_status) ? 'incoming' : 'idle';
      report(e, '接听失败');
      return ec20CallFailure(e, getState());
    } finally {
      actionInFlight = false;
    }
  }

  async function dial(input: Ec20CallDialInput): Promise<Ec20CallActionResult> {
    const blocked = busyOrNotReady();
    if (blocked) return blocked;
    if (phase !== 'idle') return ec20CallFailure('当前已有通话，不能拨号', getState());

    let raw: string;
    try {
      raw = validateDialNumber(input?.number);
    } catch (e) {
      // 校验失败没有发起新通话：保留上一条终态（不因一次非法输入抹掉真实结果）。
      return ec20CallFailure(e, getState());
    }

    // 真正开始拨号 = 新一通电话起点：上一条终态到此为止（S3b）。
    clearTerminal();
    actionInFlight = true;
    const startMs = now();
    callSeq += 1;
    const seq = callSeq;
    phase = 'dialing';
    lastError = null;
    let session: AudioSession | null = null;
    try {
      session = await prepareAudio('呼出', raw, startMs, seq);
      if (disposed || !alive() || seq !== callSeq || phase !== 'dialing') {
        await rollbackAudio(session, false);
        phase = 'idle';
        return ec20CallFailure('EC20 已停止，拨号未执行', getState());
      }
      audioSession = session;
      audioState = 'running';

      try {
        call = store.createCall({
          imei,
          seed: `dial:${startMs}:${seq}`,
          direction: '呼出',
          number: raw,
          callStatus: 'ringing',
          time: new Date(startMs).toISOString(),
        });
      } catch (e) {
        await rollbackAudio(session, false);
        audioSession = null;
        phase = 'idle';
        return ec20CallFailure(e, getState());
      }
      number = call.number;
      callStartedAtMs = startMs;
      dialSent = false;
      pendingTerminalStatus = null;

      const pcmv = await command(AT_CALL_QPCMV_ON);
      if (disposed || !alive() || seq !== callSeq || phase !== 'dialing') {
        return ec20CallFailure('通话已结束，拨号结果未知', getState());
      }
      if (pcmv.status !== 'ok') {
        const msg = describeCallCommandFailure('音频通路开启', pcmv);
        await endCall('failed', {
          endMs: now(),
          error: msg,
          forceQpcmv: true,
          reason: 'command-failed',
        });
        return ec20CallFailure(msg, getState());
      }

      const atd = await command(atDialCommand(raw));
      if (disposed || !alive() || seq !== callSeq || phase !== 'dialing') {
        return ec20CallFailure('通话已结束，拨号结果未知', getState());
      }
      if (atd.status !== 'ok') {
        const msg = describeCallCommandFailure('拨号', atd);
        await endCall('failed', {
          endMs: now(),
          error: msg,
          forceQpcmv: true,
          reason: 'command-failed',
        });
        return ec20CallFailure(msg, getState());
      }

      dialSent = true;
      pollCount = 0;
      schedulePoll();
      return { ok: true, state: getState() };
    } catch (e) {
      if (session && audioSession === session) {
        await rollbackAudio(session, true);
        audioSession = null;
      } else if (session) {
        await rollbackAudio(session, false);
      }
      if (call && !isTerminal(call.call_status)) {
        await endCall('failed', {
          endMs: now(),
          error: errText(e),
          forceQpcmv: true,
          reason: 'local-error',
        });
      } else {
        phase = 'idle';
        audioState = 'off';
      }
      report(e, '拨号失败');
      return ec20CallFailure(e, getState());
    } finally {
      actionInFlight = false;
    }
  }

  async function chupAndEnd(target: 'auto' | 'rejected'): Promise<Ec20CallActionResult> {
    const blocked = busyOrNotReady();
    if (blocked) return blocked;
    if (!call || isTerminal(call.call_status) || phase === 'idle') {
      return { ok: true, state: getState() };
    }
    actionInFlight = true;
    const seq = callSeq;
    const direction = call.direction as '呼入' | '呼出';
    // 用户意图终态先于 CHUP 记下；CHUP 期间先到的 NO CARRIER 必须写同一终态
    //（拒接竞态先例）。同时区分「拒接 / 接听后未接通 / 振铃挂断 / 已接通挂断」：
    // answered=true 而 call_status 仍非 active ⇒ failed（未接通），绝不写 rejected/ended。
    const pendingIntent = hangupTerminalStatus({
      target,
      callStatus: call.call_status,
      direction,
      answered: answerSent,
    });
    pendingTerminalStatus = pendingIntent;
    try {
      const res = await command(AT_CALL_HANGUP);
      if (disposed || !alive()) {
        return ec20CallFailure('EC20 已停止，挂断结果未知', getState());
      }
      if (!call || isTerminal(call.call_status) || seq !== callSeq) {
        // 终止 URC 已先到：以 URC 的结果为准（不覆盖）
        return { ok: true, state: getState() };
      }
      if (res.status !== 'ok') {
        pendingTerminalStatus = null;
        const msg = describeCallCommandFailure('挂断', res);
        lastError = msg;
        return ec20CallFailure(msg, getState());
      }
      // CHUP 往返期间 CLCC 可能刚好 promote active：以**响应返回时**的 DB 状态
      // 重算（决不能用点击瞬间的快照把已接通的通话写成 failed）。
      const finalStatus = hangupTerminalStatus({
        target,
        callStatus: call.call_status,
        direction,
        answered: answerSent,
      });
      // 终态来源与结果同口径：rejected=用户拒接；其余（含 failed 未接通）=用户主动挂断。
      const reason: Ec20CallTerminalReason =
        finalStatus === 'rejected' ? 'user-rejected' : 'user-hangup';
      await endCall(finalStatus, { endMs: now(), forceQpcmv: true, reason });
      return { ok: true, state: getState() };
    } catch (e) {
      pendingTerminalStatus = null;
      report(e, '挂断失败');
      return ec20CallFailure(e, getState());
    } finally {
      // CHUP 未成功且通话仍在：用户意图未生效，清掉覆盖，后续 URC 按真实上下文映射。
      if (call && !isTerminal(call.call_status)) pendingTerminalStatus = null;
      actionInFlight = false;
    }
  }

  async function reject(): Promise<Ec20CallActionResult> {
    if (phase !== 'incoming' || !call || call.direction !== '呼入') {
      if (!call || phase === 'idle') return { ok: true, state: getState() };
      return ec20CallFailure('当前没有可拒接的来电', getState());
    }
    return chupAndEnd('rejected');
  }

  async function hangup(): Promise<Ec20CallActionResult> {
    return chupAndEnd('auto');
  }

  /* ---------- URC / 生命周期 ---------- */

  async function handleUrc(e: UrcEvent): Promise<void> {
    if (disposed || !alive() || !e) return;
    switch (e.urc) {
      case 'RING':
        await onRing();
        return;
      case 'CLIP': {
        const value = parseClipNumber(e.fields, e.text);
        if (value) await applyClip(value);
        return;
      }
      case 'CLCC': {
        const records = e.clcc ? [e.clcc] : parseClccRecords([e.text]);
        for (const record of records) onClccRecord(record);
        return;
      }
      case 'NO_CARRIER':
      case 'BUSY':
      case 'NO_ANSWER': {
        if (!call || isTerminal(call.call_status)) return;
        const active = phase === 'active' || call.call_status === 'active';
        // BUSY/NO ANSWER 是**呼叫建立阶段**的结果；已接通后到达（呼叫等待/残留 URC）
        // 不得把进行中的通话改写成 busy/no_answer。
        if (active && (e.urc === 'BUSY' || e.urc === 'NO_ANSWER')) return;
        const status =
          pendingTerminalStatus ??
          terminalStatusForUrc(e.urc, {
            active,
            direction: (call.direction as '呼入' | '呼出' | null) ?? null,
          });
        // 拒接竞态：用户意图已先记下（pendingTerminalStatus），来源必须是用户动作，
        // 不得把随后的 NO CARRIER 说成远端结束。
        const reason: Ec20CallTerminalReason =
          pendingTerminalStatus === 'rejected'
            ? 'user-rejected'
            : TERMINAL_URC_REASONS[e.urc];
        await endCall(status, { endMs: now(), reason });
        return;
      }
      default:
        return;
    }
  }

  async function start(): Promise<void> {
    if (disposed || started) return;
    started = true;
    // 技术方案 §5-11：启动/崩溃恢复先补发 QPCMV=0，清掉上次崩溃遗留的音频通路。
    // best-effort：失败只记日志，绝不让 QPCMV 配置拖垮 ready。
    const qpcmvOff = await command(AT_CALL_QPCMV_OFF, {
      timeoutMs: EC20_CALL_SHUTDOWN_COMMAND_TIMEOUT_MS,
    });
    if (disposed || !alive()) return;
    if (qpcmvOff.status !== 'ok') {
      try {
        deps.log?.error('[EC20 通话] 启动补发 QPCMV=0 失败:', qpcmvOff.errorCode ?? qpcmvOff.status);
      } catch {
        /* 日志出口异常不影响服务 */
      }
    }
    const res = await command(AT_CALL_CLIP_ON);
    if (disposed || !alive()) return;
    if (res.status !== 'ok') {
      lastError = `来电显示（AT+CLIP=1）配置失败：${res.errorCode ?? res.status}`;
    }
  }

  /**
   * 退出/断线有界收尾（P1-3，技术方案 §5-11）：
   *   停采 → 封 WAV → 写库 → AT+CHUP → AT+QPCMV=0
   * 全程受 totalMs 预算约束；任何阶段超时只记录，绝不把退出吊死。
   * 串口关闭由 service 在 await 本函数之后执行。
   */
  async function doShutdown(
    totalMs: number,
    reason: NonNullable<Ec20CallShutdownOptions['reason']>,
  ): Promise<void> {
    const deadline = now() + Math.max(1, totalMs);
    disposed = true;
    cancelPoll();
    callSeq += 1;
    const endMs = now();
    const current = call;
    const session = audioSession;
    const remaining = (): number => Math.max(0, deadline - now());

    // 1) 停采 → 封 WAV → 写库
    if (current && !isTerminal(current.call_status)) {
      // 保留 audioSession 给 endCall 消费（它会 stopAndFinalize 并置空）。
      // 终态与用户挂断同一出处（hangupTerminalStatus）：active→ended；
      // 呼入未接听→rejected；呼入已 ATA 未 active→failed（不是 missed）；
      // 呼出未接通→no_answer（不是 ended）。绝不把接听过的通话写成 missed，
      // 也绝不把从未 active 的通话写成 ended。
      const finalStatus: Ec20TerminalCallStatus = hangupTerminalStatus({
        target: 'auto',
        callStatus: current.call_status,
        direction: (current.direction as '呼入' | '呼出' | null) ?? null,
        answered: answerSent,
      });
      const pending = endCall(finalStatus, {
        endMs,
        aborted: true,
        skipQpcmv: true, // QPCMV=0 按规范放在封存/写库之后、串口关闭之前
        reason: 'shutdown',
      }).then(() => undefined);
      const r = await withBudget(pending, remaining());
      if (r.timedOut) report(new Error(`通话收尾超时（${reason}）`), '退出收尾');
      else if (r.error) report(r.error, '退出收尾失败');
    } else if (current) {
      audioSession = null;
      const pending = session
        ? stopAndFinalize(session, current, endMs, 'aborted').catch((e) => {
            report(e, '录音收尾失败');
          })
        : Promise.resolve();
      const r = await withBudget(pending, remaining());
      if (r.timedOut) report(new Error(`通话收尾超时（${reason}）`), '退出收尾');
      else if (r.error) report(r.error, '退出收尾失败');
    } else if (session) {
      audioSession = null;
      const pending = (async (): Promise<void> => {
        try {
          await session.bridge.stop();
        } catch (e) {
          report(e, '音频收尾失败');
        }
        // 没有录音行 / 录音关闭 ⇒ 无证据可落库，删除 tmp（「无 row 才删」）
        if (session.paths) {
          try {
            await deps.recordings?.io.removeFile(session.paths.tmpPath);
          } catch {
            /* 尽力清理 */
          }
        }
      })();
      const r = await withBudget(pending, remaining());
      if (r.timedOut) report(new Error(`音频收尾超时（${reason}）`), '退出收尾');
    }

    // 2) CHUP → QPCMV=0（必须在 service 关串口之前发出；单条也有界）
    const sendFinal = async (cmd: string, label: string): Promise<void> => {
      const budget = Math.min(EC20_CALL_SHUTDOWN_COMMAND_TIMEOUT_MS, remaining());
      if (budget <= 0) return;
      const r = await withBudget(rawCommand(cmd, budget), budget);
      if (r.timedOut) {
        report(new Error(`${label}超时（${budget}ms）`), '退出收尾');
        return;
      }
      if (r.value && r.value.status !== 'ok' && r.value.status !== 'rejected') {
        try {
          deps.log?.error('[EC20 通话]', `${label}失败:`, r.value.errorCode ?? r.value.status);
        } catch {
          /* 日志出口异常不影响退出 */
        }
      }
    };
    await sendFinal(AT_CALL_HANGUP, '挂断（AT+CHUP）');
    await sendFinal(AT_CALL_QPCMV_OFF, '关闭音频通路（AT+QPCMV=0）');

    phase = 'idle';
    audioState = 'off';
    call = null;
    number = null;
    pendingClip = null;
    pendingTerminalStatus = null;
    callStartedAtMs = null;
    answerSent = false;
    dialSent = false;
    ending = false;
    recordingId = null;
  }

  /** 可 await 的有界退出（幂等）。契约永不 reject。 */
  function shutdown(options: Ec20CallShutdownOptions = {}): Promise<void> {
    if (shutdownPromise) return shutdownPromise;
    const reason = options.reason ?? 'quit';
    const totalMs = options.timeoutMs ?? EC20_CALL_SHUTDOWN_TIMEOUT_MS;
    shutdownPromise = doShutdown(totalMs, reason).catch((e) => {
      report(e, '退出收尾异常');
    });
    return shutdownPromise;
  }

  function dispose(): Promise<void> {
    return shutdown({ reason: 'reinit' });
  }

  return { start, handleUrc, dial, answer, reject, hangup, getState, shutdown, dispose };
}