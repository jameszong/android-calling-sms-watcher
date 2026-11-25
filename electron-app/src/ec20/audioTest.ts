/**
 * EC20 音频设置/测试后端（A1，2026-11-25）。
 *
 * 职责（只做宿主耳机端点的「试麦/试听」，不参与正式通话）：
 *  - 麦克风测试：在**显式选择的输入端点**上短时采集，按固定间隔把 RMS 电平
 *    （0..1）推给渲染层，5s 自动停止；stop 幂等，结束/异常必定释放输入流；
 *  - 扬声器测试：在**显式选择的输出端点**上播放 500–1000ms 的低音量短音
 *    （ding/sine）；只打开该端点，**绝不改系统默认端点**；
 *  - 两者都**不落任何业务录音/DB 行**（本文件不 import DB/录音/文件系统），
 *    也不占用 EC20 自身 UAC 端点（拒绝名单由调用方从只读注册表快照注入）。
 *
 * 端点规则唯一出处 = hostAudioSelection.resolveExplicitHostEndpoint（与通话链同源；
 * audioRouting 仅保留兼容再导出）：
 *  - 默认端点选择器 / 仅显示名 / EC20 UAC 端点一律拒绝；
 *  - 缺失/歧义 fail closed（绝不猜端点）；
 *  - 通话中拒绝测试；测试期间通话开始 → 下一个电平周期自动停止（互斥）。
 *
 * 可测性：端口/计时器/EC20 GUID 名单/通话态全部注入；单测不加载 decibri
 * 原生绑定、不碰真实设备/注册表/DB。生产端口经 audioBridge.createDecibriAudioPort
 * 惰性加载（默认工厂，模块顶层不 import decibri）。
 *
 * 失败一律 typed envelope `{ok:false,code,error}`，IPC 注册点再包一层 try/catch；
 * 本模块方法自身也不向调用方抛错。
 */
import {
  AudioPortError,
  createDecibriAudioPort,
  type AudioDevice,
  type AudioInputHandle,
  type AudioOutputHandle,
  type AudioPort,
  type EndpointSelector,
} from './audioBridge.js';
import {
  resolveExplicitHostEndpoint,
  type ExplicitHostEndpointFailureReason,
} from './hostAudioSelection.js';
import { chunkFrames, int16LeToSamples, samplesToInt16Le } from './pcm.js';

/* ============================== 常量 ============================== */

/** 渲染层电平事件通道（与 ec20:sms-arrived 同 kebab-case 事件命名）。 */
export const EC20_AUDIO_TEST_LEVEL_CHANNEL = 'ec20:audio-test-level';
/** 麦克风测试最长时长（任务书：5s 自动停）。 */
export const EC20_AUDIO_TEST_TIMEOUT_MS = 5000;
/** 电平推送间隔（5s 约 50 个点，足够顺滑且不刷屏）。 */
export const EC20_AUDIO_TEST_LEVEL_INTERVAL_MS = 100;
/** 测试端口采样率（与通话桥优先 8k 同口径；设备实际速率以句柄为准）。 */
export const EC20_AUDIO_TEST_SAMPLE_RATE = 8000;
/** 测试音时长边界（任务书 A1：500–1000ms）。 */
export const EC20_AUDIO_TEST_TONE_MIN_MS = 500;
export const EC20_AUDIO_TEST_TONE_MAX_MS = 1000;
export const EC20_AUDIO_TEST_TONE_DEFAULT_MS = 700;
/** 低音量峰值（相对满幅）：约 -20 dBFS，足够听清又不刺耳。 */
export const EC20_AUDIO_TEST_LOW_TONE_AMPLITUDE = 0.1;

const TONE_FREQUENCY: Record<Ec20AudioTestTone, number> = { sine: 440, ding: 1046.5 };
const TONE_AMPLITUDE: Record<Ec20AudioTestVolume, number> = { low: EC20_AUDIO_TEST_LOW_TONE_AMPLITUDE };

/* ============================== 类型（IPC 形状唯一出处） ============================== */

export type Ec20AudioTestErrorCode =
  | 'invalid-input'
  | 'call-active'
  | 'call-state-unknown'
  | 'port-unavailable'
  | 'ec20-guard-unavailable'
  | 'endpoint-default'
  | 'endpoint-label-only'
  | 'endpoint-missing'
  | 'endpoint-ambiguous'
  | 'endpoint-ec20'
  | 'endpoint-invalid'
  | 'endpoint-occupied'
  | 'device-gone'
  | 'mic-already-running'
  | 'mic-start-failed'
  | 'mic-stop-failed'
  | 'speaker-busy'
  | 'speaker-start-failed'
  | 'speaker-play-failed';

export interface Ec20AudioTestFailure {
  ok: false;
  code: Ec20AudioTestErrorCode;
  error: string;
}

/** `ec20:audioTestMicStart` 入参（deviceId = 稳定 id 或 WASAPI GUID 字符串）。 */
export interface Ec20AudioTestMicStartInput {
  deviceId: string;
}

export type Ec20AudioTestMicStartResult =
  | {
      ok: true;
      testId: string;
      sampleRate: number;
      levelIntervalMs: number;
      timeoutMs: number;
    }
  | Ec20AudioTestFailure;

/** stop 幂等：未在测试时也返回 {ok:true}。 */
export type Ec20AudioTestMicStopResult = { ok: true } | Ec20AudioTestFailure;

export type Ec20AudioTestTone = 'ding' | 'sine';
export type Ec20AudioTestVolume = 'low';

export interface Ec20AudioTestSpeakerInput {
  deviceId: string;
  /** 默认 'ding' */
  tone?: Ec20AudioTestTone;
  /** 500–1000ms；默认 700 */
  ms?: number;
  /** 只提供低音量档（默认 'low'；其他档位拒绝，绝不擅自放大） */
  volume?: Ec20AudioTestVolume;
}

export type Ec20AudioTestSpeakerResult =
  | {
      ok: true;
      tone: Ec20AudioTestTone;
      ms: number;
      sampleRate: number;
      volume: Ec20AudioTestVolume;
    }
  | Ec20AudioTestFailure;

/**
 * 电平事件（`ec20:audio-test-level`）：
 *  - done=false：一个电平周期；hasData=false 表示本周期没有收到 PCM
 *    （UI 不应把「没数据」当静音电平展示——诚实口径）；
 *  - done=true：测试已结束且输入流已释放；code/error 只在失败结束时出现。
 */
export interface Ec20AudioTestLevelEvent {
  testId: string;
  /** RMS 电平 0..1（无数据/静音为 0） */
  level: number;
  hasData: boolean;
  elapsedMs: number;
  atMs: number;
  done: boolean;
  code?: Ec20AudioTestErrorCode;
  error?: string;
}

/** 注入计时器（测试用手动推进；生产 = 全局定时器 + Date.now）。 */
export interface Ec20AudioTestTimer {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

/** 测试所需的最小端口能力（枚举 + 开流；类型层面不含任何录音汇能力）。 */
export type Ec20AudioTestPort = Pick<
  AudioPort,
  'listInputs' | 'listOutputs' | 'startInput' | 'startOutput'
>;

export interface Ec20AudioTestDeps {
  /** 惰性端口工厂；省略 = createDecibriAudioPort（其内部才 import decibri）。 */
  createPort?: () => Promise<Ec20AudioTestPort>;
  /** EC20 UAC 端点 GUID 拒绝名单（生产：只读注册表快照 collectEc20UacGuids）。 */
  getEc20Guids: () => Promise<ReadonlySet<string>>;
  /** 通话态（生产：ec20Service.getCallState().phase !== 'idle'）；抛错按 fail closed。 */
  isCallActive: () => boolean;
  /** 电平/结束事件出口（生产：sendToRenderer 广播）。 */
  emitLevel: (event: Ec20AudioTestLevelEvent) => void;
  sampleRate?: number;
  micTimeoutMs?: number;
  levelIntervalMs?: number;
  timer?: Ec20AudioTestTimer;
}

export interface Ec20AudioTester {
  /** 是否有麦克风测试在采集（诊断/收尾用） */
  readonly micRunning: boolean;
  startMic(input: unknown): Promise<Ec20AudioTestMicStartResult>;
  stopMic(): Promise<Ec20AudioTestMicStopResult>;
  playSpeaker(input: unknown): Promise<Ec20AudioTestSpeakerResult>;
}

/* ============================== 工具 ============================== */

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error ?? '未知错误');
}

export function ec20AudioTestFailure(
  code: Ec20AudioTestErrorCode,
  error: unknown,
): Ec20AudioTestFailure {
  return { ok: false, code, error: toMessage(error) };
}

/** 端口错误 → typed code（device-busy 明确映射；其余按调用阶段兜底）。 */
function portFailureCode(error: unknown, fallback: Ec20AudioTestErrorCode): Ec20AudioTestErrorCode {
  if (error instanceof AudioPortError) {
    switch (error.code) {
      case 'device-busy':
        return 'endpoint-occupied';
      case 'device-not-found':
        return 'device-gone';
      case 'device-ambiguous':
        return 'endpoint-ambiguous';
      default:
        return fallback;
    }
  }
  return fallback;
}

const ENDPOINT_REASON_CODE: Record<ExplicitHostEndpointFailureReason, Ec20AudioTestErrorCode> = {
  default: 'endpoint-default',
  'label-only': 'endpoint-label-only',
  missing: 'endpoint-missing',
  ambiguous: 'endpoint-ambiguous',
  ec20: 'endpoint-ec20',
  invalid: 'endpoint-invalid',
};

function systemTimer(): Ec20AudioTestTimer {
  const unref = (handle: unknown): void => {
    (handle as { unref?: () => void } | null)?.unref?.();
  };
  return {
    now: () => Date.now(),
    setTimeout: (callback, ms) => {
      const handle = setTimeout(callback, ms);
      unref(handle);
      return handle;
    },
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    setInterval: (callback, ms) => {
      const handle = setInterval(callback, ms);
      unref(handle);
      return handle;
    },
    clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
  };
}

/* ============================== 纯逻辑：RMS / 测试音 ============================== */

function rmsFromSquares(sumSquares: number, count: number): number {
  if (!(count > 0) || !Number.isFinite(sumSquares)) return 0;
  const value = Math.sqrt(sumSquares / count);
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/** 一段 Int16 样本的 RMS 电平（按 1/32768 归一后夹到 0..1）。 */
export function computeRmsLevel(samples: Int16Array): number {
  if (samples.length === 0) return 0;
  let sumSquares = 0;
  for (let i = 0; i < samples.length; i++) {
    const value = samples[i] / 32768;
    sumSquares += value * value;
  }
  return rmsFromSquares(sumSquares, samples.length);
}

/**
 * 跨 chunk 的电平累计器：设备回调边界与电平周期无关，
 * 按周期累计平方和，`take()` 时算 RMS 并复位。
 * 半字节尾巴由 pcm.int16LeToSamples 丢弃（不产生假样本）。
 */
export class LevelAccumulator {
  private sumSquares = 0;
  private count = 0;

  add(chunk: Uint8Array): void {
    const samples = int16LeToSamples(chunk);
    for (let i = 0; i < samples.length; i++) {
      const value = samples[i] / 32768;
      this.sumSquares += value * value;
    }
    this.count += samples.length;
  }

  take(): { level: number; samples: number } {
    const result = { level: rmsFromSquares(this.sumSquares, this.count), samples: this.count };
    this.sumSquares = 0;
    this.count = 0;
    return result;
  }
}

/**
 * 生成短测试音（Int16 单声道）。
 *
 * - `sine`：440Hz 稳态正弦，10ms attack / 20ms release 防爆音；
 * - `ding`：1046.5Hz 带指数衰减的短铃，10ms attack / 20ms release；
 * - 幅度固定为低音量档（约 -20 dBFS），调用方不得放大。
 *
 * 非法采样率/时长/档位直接抛 RangeError（生产接线错误 fail loud）。
 */
export function generateTestTone(options: {
  tone: Ec20AudioTestTone;
  ms: number;
  sampleRate: number;
  volume: Ec20AudioTestVolume;
}): Int16Array {
  const { tone, ms, sampleRate, volume } = options;
  if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
    throw new RangeError(`sampleRate 必须是正整数，实际 ${String(sampleRate)}`);
  }
  if (!Number.isInteger(ms) || ms <= 0) {
    throw new RangeError(`ms 必须是正整数，实际 ${String(ms)}`);
  }
  const frequency = TONE_FREQUENCY[tone];
  if (!frequency) throw new RangeError(`未知测试音：${String(tone)}`);
  const amplitude = TONE_AMPLITUDE[volume];
  if (!amplitude) throw new RangeError(`未知音量档位：${String(volume)}`);

  const total = Math.round((sampleRate * ms) / 1000);
  const samples = new Int16Array(total);
  const attack = Math.max(1, Math.round(sampleRate * 0.01));
  const release = Math.max(1, Math.round(sampleRate * 0.02));
  const peak = 32767 * amplitude;
  for (let i = 0; i < total; i++) {
    let gain = 1;
    if (i < attack) gain = i / attack;
    const remaining = total - 1 - i;
    if (remaining < release) gain = Math.min(gain, remaining / release);
    if (tone === 'ding') gain *= Math.exp((-3 * i) / total);
    const value = Math.sin((2 * Math.PI * frequency * i) / sampleRate) * peak * gain;
    samples[i] = Math.max(-32768, Math.min(32767, Math.round(value)));
  }
  return samples;
}

/* ============================== 输入解析 ============================== */

interface ExplicitSelectorInput {
  ok: true;
  selector: EndpointSelector;
}

type SelectorParse = ExplicitSelectorInput | Ec20AudioTestFailure;

/**
 * deviceId 字符串 => 显式 selector：
 *  - `{...}` 视为 WASAPI GUID；其余非空串视为稳定 id；
 *  - 运行时若收到对象（旧/恶意载荷），**原样交给 hostAudioSelection 门禁**，
 *    由唯一出处拒绝 default/仅显示名/缺失/歧义/EC20。
 */
function parseDeviceSelector(value: unknown): SelectorParse {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return ec20AudioTestFailure('invalid-input', '未选择音频设备');
    if (/^\{[^{}]+\}$/.test(trimmed)) return { ok: true, selector: { kind: 'guid', guid: trimmed } };
    return { ok: true, selector: { kind: 'id', id: trimmed } };
  }
  if (value && typeof value === 'object') {
    return { ok: true, selector: value as EndpointSelector };
  }
  return ec20AudioTestFailure('invalid-input', '未选择音频设备');
}

function parseMicInput(input: unknown): SelectorParse {
  if (!input || typeof input !== 'object') {
    return ec20AudioTestFailure('invalid-input', '缺少麦克风测试参数');
  }
  return parseDeviceSelector((input as { deviceId?: unknown }).deviceId);
}

interface SpeakerTestPlan {
  ok: true;
  selector: EndpointSelector;
  tone: Ec20AudioTestTone;
  ms: number;
  volume: Ec20AudioTestVolume;
}

type SpeakerParse = SpeakerTestPlan | Ec20AudioTestFailure;

function parseSpeakerInput(input: unknown): SpeakerParse {
  if (!input || typeof input !== 'object') {
    return ec20AudioTestFailure('invalid-input', '缺少扬声器测试参数');
  }
  const raw = input as Record<string, unknown>;
  const parsed = parseDeviceSelector(raw.deviceId);
  if (!parsed.ok) return parsed;

  const tone = raw.tone === undefined ? 'ding' : raw.tone;
  if (tone !== 'ding' && tone !== 'sine') {
    return ec20AudioTestFailure('invalid-input', `未知测试音：${String(tone)}`);
  }
  const ms = raw.ms === undefined ? EC20_AUDIO_TEST_TONE_DEFAULT_MS : raw.ms;
  if (
    typeof ms !== 'number' ||
    !Number.isInteger(ms) ||
    ms < EC20_AUDIO_TEST_TONE_MIN_MS ||
    ms > EC20_AUDIO_TEST_TONE_MAX_MS
  ) {
    return ec20AudioTestFailure(
      'invalid-input',
      `测试音时长必须是 ${EC20_AUDIO_TEST_TONE_MIN_MS}–${EC20_AUDIO_TEST_TONE_MAX_MS}ms 的整数`,
    );
  }
  const volume = raw.volume === undefined ? 'low' : raw.volume;
  if (volume !== 'low') {
    return ec20AudioTestFailure('invalid-input', `不支持的测试音音量：${String(volume)}`);
  }
  return { ok: true, selector: parsed.selector, tone, ms, volume };
}

/* ============================== 实现 ============================== */

interface MicSession {
  testId: string;
  handle: AudioInputHandle;
  accumulator: LevelAccumulator;
  startedAtMs: number;
  levelTimer: unknown;
  timeoutTimer: unknown;
  /** 流是否仍归本会话所有（finalize 后回调一律忽略） */
  live: boolean;
}

/**
 * 创建测试器（单实例只跑一路麦克风测试 + 一路扬声器测试音）。
 *
 * 生产由 main.js 持有单例；测试可创建多个独立实例，无模块级活动会话状态。
 */
export function createEc20AudioTester(deps: Ec20AudioTestDeps): Ec20AudioTester {
  if (!deps || typeof deps.getEc20Guids !== 'function' || typeof deps.isCallActive !== 'function') {
    throw new Error('createEc20AudioTester 缺少 getEc20Guids/isCallActive 依赖');
  }
  const sampleRate = Math.max(1, Math.round(deps.sampleRate ?? EC20_AUDIO_TEST_SAMPLE_RATE));
  const micTimeoutMs = Math.max(1, Math.round(deps.micTimeoutMs ?? EC20_AUDIO_TEST_TIMEOUT_MS));
  const levelIntervalMs = Math.max(
    1,
    Math.round(deps.levelIntervalMs ?? EC20_AUDIO_TEST_LEVEL_INTERVAL_MS),
  );
  const timer = deps.timer ?? systemTimer();
  const createPort = deps.createPort ?? createDecibriAudioPort;

  let current: MicSession | null = null;
  let stopping: Promise<void> | null = null;
  let starting = false;
  let speakerPlaying = false;
  let testSeq = 0;

  function nextTestId(): string {
    testSeq += 1;
    return `ec20-audio-test-${testSeq}`;
  }

  function emit(event: Ec20AudioTestLevelEvent): void {
    try {
      deps.emitLevel(event);
    } catch {
      // 渲染层事件出口异常不得影响测试状态机/流释放
    }
  }

  function probeCallActive(): { active: boolean; error: string | null } {
    try {
      return { active: deps.isCallActive() === true, error: null };
    } catch (e) {
      return { active: false, error: toMessage(e) };
    }
  }

  /** 开流前的共同门禁：通话中/通话态不可读一律拒绝。 */
  function preflightCall(): Ec20AudioTestFailure | null {
    const probe = probeCallActive();
    if (probe.error !== null) {
      return ec20AudioTestFailure(
        'call-state-unknown',
        `无法确认通话状态（fail closed）：${probe.error}`,
      );
    }
    if (probe.active) {
      return ec20AudioTestFailure('call-active', '通话进行中，不能测试音频（测试与正式通话互斥）');
    }
    return null;
  }

  /** 解析显式宿主端点；EC20 拒绝名单不可用即失败（绝不在无名单时放行）。 */
  async function resolveTestDevice(
    kind: 'input' | 'output',
    selector: EndpointSelector,
    devices: readonly AudioDevice[],
    role: 'micTest' | 'speakerTest',
  ): Promise<{ ok: true; device: AudioDevice } | Ec20AudioTestFailure> {
    let ec20Guids: ReadonlySet<string>;
    try {
      ec20Guids = await deps.getEc20Guids();
    } catch (e) {
      return ec20AudioTestFailure(
        'ec20-guard-unavailable',
        `EC20 端点拒绝名单不可用（fail closed）：${toMessage(e)}`,
      );
    }
    if (!ec20Guids || typeof ec20Guids.has !== 'function') {
      return ec20AudioTestFailure('ec20-guard-unavailable', 'EC20 端点拒绝名单不可用（fail closed）');
    }
    const verdict = resolveExplicitHostEndpoint(devices, kind, selector, ec20Guids, role);
    if (!verdict.ok) {
      return ec20AudioTestFailure(ENDPOINT_REASON_CODE[verdict.reason], verdict.message);
    }
    return { ok: true, device: verdict.device };
  }

  async function openPort(): Promise<{ ok: true; port: Ec20AudioTestPort } | Ec20AudioTestFailure> {
    try {
      return { ok: true, port: await createPort() };
    } catch (e) {
      return ec20AudioTestFailure('port-unavailable', `音频端口不可用：${toMessage(e)}`);
    }
  }

  /**
   * 结束麦克风测试（幂等）：先摘会话/清定时器，再释放流，最后推唯一 final 事件。
   * done 事件在流释放之后才发——UI 收到 done 即可安全再次开始测试。
   */
  async function finalizeMic(
    session: MicSession,
    code?: Ec20AudioTestErrorCode,
    error?: string,
  ): Promise<Ec20AudioTestMicStopResult> {
    if (current !== session) {
      if (stopping) {
        try {
          await stopping;
        } catch {
          /* 前一次停止的异常由首个调用方拿到；幂等调用不重复报错 */
        }
      }
      return { ok: true };
    }
    current = null;
    session.live = false;
    timer.clearInterval(session.levelTimer);
    timer.clearTimeout(session.timeoutTimer);
    session.levelTimer = null;
    session.timeoutTimer = null;

    const taken = session.accumulator.take();
    const elapsedMs = Math.max(0, timer.now() - session.startedAtMs);
    const atMs = timer.now();
    let stopError: string | null = null;
    const barrier = (async () => {
      try {
        await session.handle.stop();
      } catch (e) {
        stopError = toMessage(e);
      }
    })();
    stopping = barrier;
    try {
      await barrier;
    } finally {
      if (stopping === barrier) stopping = null;
    }

    const finalCode = code ?? (stopError !== null ? 'mic-stop-failed' : undefined);
    const finalError =
      error ?? (stopError !== null ? `停止麦克风测试失败：${stopError}` : undefined);
    emit({
      testId: session.testId,
      level: taken.level,
      hasData: taken.samples > 0,
      elapsedMs,
      atMs,
      done: true,
      ...(finalCode !== undefined ? { code: finalCode } : {}),
      ...(finalError !== undefined ? { error: finalError } : {}),
    });
    if (stopError !== null) {
      return ec20AudioTestFailure('mic-stop-failed', finalError ?? stopError);
    }
    return { ok: true };
  }

  function onLevelTick(session: MicSession): void {
    if (current !== session || !session.live) return;
    const probe = probeCallActive();
    if (probe.error !== null) {
      void finalizeMic(
        session,
        'call-state-unknown',
        `无法确认通话状态，测试已停止（fail closed）：${probe.error}`,
      );
      return;
    }
    if (probe.active) {
      // 互斥红线：通话开始后 100ms 内停采释流（不等到 5s 超时）。
      void finalizeMic(session, 'call-active', '通话已开始，麦克风测试已自动停止');
      return;
    }
    const taken = session.accumulator.take();
    emit({
      testId: session.testId,
      level: taken.level,
      hasData: taken.samples > 0,
      elapsedMs: Math.max(0, timer.now() - session.startedAtMs),
      atMs: timer.now(),
      done: false,
    });
  }

  async function startMic(input: unknown): Promise<Ec20AudioTestMicStartResult> {
    const gate = preflightCall();
    if (gate) return gate;
    const parsed = parseMicInput(input);
    if (!parsed.ok) return parsed;
    if (current !== null || starting) {
      return ec20AudioTestFailure('mic-already-running', '麦克风测试已在进行中');
    }

    starting = true;
    try {
      const opened = await openPort();
      if (!opened.ok) return opened;
      const port = opened.port;
      let inputs: AudioDevice[];
      try {
        inputs = port.listInputs();
      } catch (e) {
        return ec20AudioTestFailure('port-unavailable', `枚举输入端点失败：${toMessage(e)}`);
      }
      const resolved = await resolveTestDevice('input', parsed.selector, inputs, 'micTest');
      if (!resolved.ok) return resolved;

      const accumulator = new LevelAccumulator();
      const sink = { live: true };
      const early = { error: null as Error | null };
      let bound: MicSession | null = null;
      let handle: AudioInputHandle;
      try {
        handle = await port.startInput({
          deviceId: resolved.device.id,
          sampleRate,
          channels: 1,
          onData: (chunk) => {
            if (sink.live) accumulator.add(chunk);
          },
          onError: (err) => {
            if (!sink.live) return;
            if (!bound) {
              early.error = err;
              return;
            }
            void finalizeMic(bound, 'device-gone', err.message);
          },
        });
      } catch (e) {
        sink.live = false;
        return ec20AudioTestFailure(
          portFailureCode(e, 'mic-start-failed'),
          `打开麦克风失败：${toMessage(e)}`,
        );
      }

      if (early.error !== null || !sink.live) {
        sink.live = false;
        try {
          await handle.stop();
        } catch {
          /* 启动即失败的收尾异常不再覆盖原始错误 */
        }
        return ec20AudioTestFailure(
          portFailureCode(early.error, 'mic-start-failed'),
          `麦克风采集启动失败：${toMessage(early.error ?? '已取消')}`,
        );
      }

      const session: MicSession = {
        testId: nextTestId(),
        handle,
        accumulator,
        startedAtMs: timer.now(),
        levelTimer: null,
        timeoutTimer: null,
        live: true,
      };
      bound = session;
      current = session;
      session.levelTimer = timer.setInterval(() => onLevelTick(session), levelIntervalMs);
      session.timeoutTimer = timer.setTimeout(() => {
        void finalizeMic(session);
      }, micTimeoutMs);
      return {
        ok: true,
        testId: session.testId,
        sampleRate: handle.sampleRate,
        levelIntervalMs,
        timeoutMs: micTimeoutMs,
      };
    } finally {
      starting = false;
    }
  }

  async function stopMic(): Promise<Ec20AudioTestMicStopResult> {
    const session = current;
    if (!session) {
      if (stopping) {
        try {
          await stopping;
        } catch {
          /* 已有停止流程：幂等调用不重复报错 */
        }
      }
      return { ok: true };
    }
    return finalizeMic(session);
  }

  /** 有界等待：设备 drain 挂死时不让「播放测试音」永远转圈。 */
  function withTimeout(work: Promise<void>, ms: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const handle = timer.setTimeout(() => resolve(), Math.max(1, ms));
      work.then(
        () => {
          timer.clearTimeout(handle);
          resolve();
        },
        (error: unknown) => {
          timer.clearTimeout(handle);
          reject(error);
        },
      );
    });
  }

  async function playSpeaker(input: unknown): Promise<Ec20AudioTestSpeakerResult> {
    const gate = preflightCall();
    if (gate) return gate;
    const parsed = parseSpeakerInput(input);
    if (!parsed.ok) return parsed;
    if (speakerPlaying) {
      return ec20AudioTestFailure('speaker-busy', '测试音正在播放，请稍候');
    }

    // 先置忙再开流：并发点击不会叠出第二路测试音。
    speakerPlaying = true;
    let handle: AudioOutputHandle | null = null;
    const stream = { error: null as Error | null };
    try {
      const opened = await openPort();
      if (!opened.ok) return opened;
      const port = opened.port;
      let outputs: AudioDevice[];
      try {
        outputs = port.listOutputs();
      } catch (e) {
        return ec20AudioTestFailure('port-unavailable', `枚举输出端点失败：${toMessage(e)}`);
      }
      const resolved = await resolveTestDevice('output', parsed.selector, outputs, 'speakerTest');
      if (!resolved.ok) return resolved;

      let openedHandle: AudioOutputHandle;
      try {
        openedHandle = await port.startOutput({
          deviceId: resolved.device.id,
          sampleRate,
          channels: 1,
          onError: (err) => {
            stream.error = err;
          },
        });
      } catch (e) {
        return ec20AudioTestFailure(
          portFailureCode(e, 'speaker-start-failed'),
          `打开扬声器失败：${toMessage(e)}`,
        );
      }
      handle = openedHandle;

      // 按设备实际打开速率生成（设备拒绝 8k 时仍保证音高/时长正确）。
      const actualRate = openedHandle.sampleRate > 0 ? openedHandle.sampleRate : sampleRate;
      const samples = generateTestTone({
        tone: parsed.tone,
        ms: parsed.ms,
        sampleRate: actualRate,
        volume: parsed.volume,
      });
      const frames = chunkFrames(samples, Math.max(1, Math.round(actualRate * 0.02)));
      try {
        for (const frame of frames) {
          if (stream.error !== null) throw stream.error;
          await openedHandle.writeAsync(samplesToInt16Le(frame));
        }
        await withTimeout(openedHandle.drainAsync(), parsed.ms + 1000);
        if (stream.error !== null) throw stream.error;
      } catch (e) {
        const reason = stream.error ?? e;
        return ec20AudioTestFailure(
          portFailureCode(reason, 'speaker-play-failed'),
          `播放测试音失败：${toMessage(reason)}`,
        );
      }

      return {
        ok: true,
        tone: parsed.tone,
        ms: parsed.ms,
        sampleRate: actualRate,
        volume: parsed.volume,
      };
    } finally {
      speakerPlaying = false;
      if (handle) {
        try {
          await handle.stop();
        } catch {
          /* 释放失败不改变已产生的测试结果；下次播放重新开流 */
        }
      }
    }
  }

  return {
    get micRunning(): boolean {
      return current !== null;
    },
    startMic,
    stopMic,
    playSpeaker,
  };
}