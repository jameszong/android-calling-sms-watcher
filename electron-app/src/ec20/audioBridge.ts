/**
 * audioBridge：EC20 与宿主 PC 之间的四路音频桥（S2）。
 *
 * 四路流（任务书 S2 / 需求规格 §音频）：
 *  1. PC 默认麦克风 ──播放──▶ EC20 speaker（我方说话经 EC20 上行）
 *  2. EC20 麦克风 ──播放──▶ PC 默认扬声器（对方声音从 PC 出声）
 *  3. 上述两路 PCM **同时旁路**给录音汇：**L=我方（PC mic）/ R=对方（EC20 mic）**
 *
 * 纪律：
 *  - 音频端口是**注入的窄接口**（listInputs/listOutputs/startInput/startOutput），
 *    真实 decibri 适配器只在 `createDecibriAudioPort()` 里 lazy import，
 *    单测永不打开设备；
 *  - 端点只按**稳定 id / WASAPI GUID / 显式 index / default** 选择，
 *    **绝不按本地化显示名**（Windows 显示名随系统语言变化），仅显示名 → 拒绝；
 *  - 缺失 / 歧义 / 占用一律 **fail closed**（typed error），不猜端点；
 *  - 四个角色解析后必须**互不重复**（本地麦≠远端麦、本地扬声器≠远端扬声器），
 *    否则同一物理端点会形成回环（P1-3）；
 *  - 只有四路全部就绪才进入 `running`，启动中/失败时不得谎报可用；
 *  - 音频回调**绝不阻塞**：播放只进有界异步队列（writeAsync/drainAsync），
 *    队列满即丢块并上报，高水位暂停输入采集、排空后恢复（P1-2）；
 *  - 输入/输出错误都走 `failStream`：整桥**只失败一次**并停掉全部流（P1-1）；
 *  - 收尾逆序、每个句柄只 settle 一次，stop 幂等；stop/failed 后必须显式 reset
 *    才能再次 start（P2-8）；录音汇由桥关闭，空闲停止不产空 WAV（P2-9）。
 *  - 生产优先 8k 原生；设备只能以 48k 等打开时用 `pcm.resampleLinear` 兜底。
 *
 * 不 import 任何 adb / deviceMonitor / callAudioService / scrcpyRunner 模块。
 */
import { MonoChunker, StereoFramer, resampleLinear, samplesToInt16Le } from './pcm.js';
import type { StereoPair } from './pcm.js';

/* ================================ 类型 ================================ */

/** 一个可枚举的音频端点（decibri MicrophoneInfo/SpeakerInfo 的裁剪投影） */
export interface AudioDevice {
  /** 稳定 per-host id（decibri：`wasapi:{0.0.1.00000000}.{GUID}` 等） */
  id: string;
  /** WASAPI 端点 GUID（从 id 尾部提取；非 WASAPI/无 GUID 为 null） */
  guid: string | null;
  /** 本地化显示名，仅用于日志/诊断，**不参与选择** */
  name: string;
  index: number;
  kind: 'input' | 'output';
  isDefault: boolean;
}

/**
 * 端点选择描述。只有这四种；未列出的形状（尤其仅 `label`/`name`）在运行时被拒绝。
 */
export type EndpointSelector =
  | { kind: 'id'; id: string }
  | { kind: 'guid'; guid: string }
  | { kind: 'index'; index: number }
  | { kind: 'default' };

/** 端口层错误 code（适配器把 decibri 的 DecibriError.code 映射到这里） */
export type AudioPortErrorCode = 'device-not-found' | 'device-ambiguous' | 'device-busy' | 'device-failed';

export class AudioPortError extends Error {
  readonly code: AudioPortErrorCode;

  constructor(code: AudioPortErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AudioPortError';
    this.code = code;
  }
}

export interface StartInputOptions {
  /** null = 系统默认输入设备 */
  deviceId: string | null;
  sampleRate: number;
  channels: 1;
  onData: (chunk: Buffer) => void;
  onError: (err: Error) => void;
}

export interface StartOutputOptions {
  deviceId: string | null;
  sampleRate: number;
  channels: 1;
  /**
   * 播放流错误回调（对应 decibri Speaker 的 'error' 事件）。
   * 适配器必须把原生错误映射成 `AudioPortError` 再回调；桥据此整体失败关闭。
   */
  onError: (err: Error) => void;
}

export interface AudioInputHandle {
  /** 实际打开速率（可能因设备限制与请求值不同 → 桥用重采样兜底） */
  readonly sampleRate: number;
  /**
   * 硬件采集溢出计数（decibri `Microphone.overrunCount`；不可用则 undefined）。
   * 桥在停流前采样，收尾后仍可从 stats 读到。
   */
  readonly overrunCount?: number;
  /** 背压时暂停采集（decibri Readable.pause；不支持的端口可省略） */
  pause?(): void;
  /** 与 pause 配对：输出队列排空后恢复采集 */
  resume?(): void;
  /** 幂等；重复调用不得重复释放 */
  stop(): Promise<void>;
}

export interface AudioOutputHandle {
  readonly sampleRate: number;
  /**
   * 异步入队（decibri `Speaker.writeAsync` 等价）：音频回调路径**只允许**走它，
   * 该 Promise 在样本进入设备队列后 resolve。禁止在音频回调里同步写。
   */
  writeAsync(pcm: Buffer): Promise<void>;
  /** 等待已排队样本播完（decibri `Speaker.drainAsync` 等价） */
  drainAsync(): Promise<void>;
  /** 硬件播放欠载计数（decibri `Speaker.underrunCount`；不可用则 undefined） */
  readonly underrunCount?: number;
  stop(): Promise<void>;
}

/** 注入的窄音频端口：镜像 decibri 的枚举/开流/停流能力 */
export interface AudioPort {
  listInputs(): AudioDevice[];
  listOutputs(): AudioDevice[];
  startInput(options: StartInputOptions): Promise<AudioInputHandle>;
  startOutput(options: StartOutputOptions): Promise<AudioOutputHandle>;
}

/** 录音汇（wavSink 满足此契约；测试用内存假件） */
export interface StereoFrameSink {
  appendStereoFrame(left: Int16Array, right: Int16Array): void | Promise<void>;
  flush?(): void | Promise<void>;
  /**
   * 关闭录音汇（生命周期归桥所有，见 P2-9）。`removeIfEmpty` 为 true 表示
   * 本次会话一帧未落（如启动后立刻停止）→ 实现方应删除空文件而不是留下空 WAV 头。
   */
  close?(options?: { removeIfEmpty?: boolean }): void | Promise<void>;
}

/** 溢出来源：sink=录音汇积压丢弃；output=播放队列满丢弃 */
export type AudioOverflowKind = 'sink' | 'output';

export type AudioBridgeErrorCode =
  | 'endpoint-missing'
  | 'endpoint-ambiguous'
  | 'endpoint-label-only'
  | 'invalid-endpoint'
  | 'endpoint-duplicate-role'
  | 'endpoint-occupied'
  | 'start-failed'
  | 'already-started'
  | 'invalid-state'
  | 'stream-failed';

export class AudioBridgeError extends Error {
  readonly code: AudioBridgeErrorCode;
  /** 出错时正在处理的角色（localMic/remoteMic/localSpeaker/remoteSpeaker） */
  readonly role: string | undefined;

  constructor(code: AudioBridgeErrorCode, message: string, role?: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AudioBridgeError';
    this.code = code;
    this.role = role;
  }
}

export type AudioBridgeState = 'idle' | 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';

export interface AudioBridgeOptions {
  port: AudioPort;
  /** 录音汇；省略则只做双向桥不落盘。传入即把生命周期（flush/close）交给桥。 */
  sink?: StereoFrameSink;
  localMic: EndpointSelector;
  localSpeaker: EndpointSelector;
  remoteMic: EndpointSelector;
  remoteSpeaker: EndpointSelector;
  /** 桥内部统一速率，默认 8000（EC20 原生） */
  sampleRate?: number;
  /** 帧长毫秒，默认 40ms（8k → 320 样本/帧） */
  frameMs?: number;
  /** 录音汇允许积压的帧数上限，超出即丢弃并计数，默认 50 帧（约 2s） */
  maxPendingFrames?: number;
  /**
   * 播放输出队列的硬上限（块数，通常一块 = 一帧 40ms），默认 50。
   * 队列满即丢块并计数上报（onOverflow kind='output'），**绝不阻塞音频回调**。
   */
  maxOutputQueueFrames?: number;
  /** 收尾等待播放队列排空的上限毫秒（0 = 不设上限），默认 1000 */
  outputDrainTimeoutMs?: number;
  onError?: (err: AudioBridgeError) => void;
  /** 溢出丢弃回调（一次回调给出本轮丢弃块数，避免逐帧刷屏；kind 区分录音汇/播放队列） */
  onOverflow?: (droppedFrames: number, kind: AudioOverflowKind) => void;
}

/** 桥的会话统计（reset() 清零；停流后仍可读，硬件计数在收尾时采样） */
export interface AudioBridgeStats {
  /** 录音汇积压丢弃的立体声帧数 */
  droppedFrames: number;
  /** 播放队列满丢弃的块数（P1-2） */
  outputDroppedFrames: number;
  /** 已产出的立体声帧数（L=我方 / R=对方）；用于判断是否落过盘 */
  leftFrames: number;
  rightFrames: number;
  /** 因输出背压暂停采集的次数 */
  inputPauses: number;
  /** 采集侧硬件溢出（decibri Microphone.overrunCount 之和） */
  inputOverruns: number;
  /** 播放侧硬件欠载（decibri Speaker.underrunCount 之和） */
  outputUnderruns: number;
}

/* ============================ 端点解析 ============================ */

function normGuid(guid: string): string {
  return guid.trim().toUpperCase();
}

/**
 * 从 decibri 的设备 id 提取 WASAPI 端点 GUID（`wasapi:{0.0.1.xxx}.{GUID}` → `{GUID}`）。
 * 非 WASAPI 或没有 GUID 段 → null（调用方应改用 `kind:'id'` 全串匹配）。
 */
export function extractWasapiGuid(id: string): string | null {
  if (!id.toLowerCase().startsWith('wasapi:')) return null;
  const m = /\{[0-9a-fA-F-]+\}\s*$/.exec(id);
  return m ? m[0] : null;
}

/**
 * 解析端点。**纯函数**：只读注入的设备表，不枚举真实设备。
 * 匹配 0 个 → endpoint-missing；>1 → endpoint-ambiguous；仅显示名 → endpoint-label-only。
 */
export function resolveEndpoint(
  devices: readonly AudioDevice[],
  selector: EndpointSelector,
  kind: 'input' | 'output',
  role: string,
): AudioDevice {
  const raw = selector as unknown as Record<string, unknown> | null;
  const selKind = raw && typeof raw === 'object' ? raw.kind : undefined;
  const candidates = devices.filter((d) => d.kind === kind);
  let matches: AudioDevice[];

  switch (selKind) {
    case 'default':
      matches = candidates.filter((d) => d.isDefault);
      break;
    case 'id': {
      const id = String(raw?.id ?? '').trim().toLowerCase();
      matches = id ? candidates.filter((d) => d.id.toLowerCase() === id) : [];
      break;
    }
    case 'guid': {
      const guid = normGuid(String(raw?.guid ?? ''));
      matches = guid ? candidates.filter((d) => d.guid !== null && normGuid(d.guid) === guid) : [];
      break;
    }
    case 'index': {
      const index = Number(raw?.index);
      matches = Number.isInteger(index) ? candidates.filter((d) => d.index === index) : [];
      break;
    }
    default:
      // 「只给了显示名」是最危险的调用方式：Windows 显示名随语言/驱动更新漂移，
      // 选错端点可能把 EC20 的语音播到别的声卡，或把本地麦克风当远端录音。
      if (raw && typeof raw === 'object' && ('label' in raw || 'name' in raw || 'displayName' in raw)) {
        throw new AudioBridgeError(
          'endpoint-label-only',
          `${role}: 拒绝仅用显示名选择音频端点（请用稳定 id 或 WASAPI GUID）`,
          role,
        );
      }
      throw new AudioBridgeError('invalid-endpoint', `${role}: 未知的端点描述`, role);
  }

  if (matches.length === 0) {
    throw new AudioBridgeError('endpoint-missing', `${role}: 找不到匹配的${kind === 'input' ? '输入' : '输出'}端点`, role);
  }
  if (matches.length > 1) {
    throw new AudioBridgeError(
      'endpoint-ambiguous',
      `${role}: 匹配到 ${matches.length} 个${kind === 'input' ? '输入' : '输出'}端点，拒绝猜测`,
      role,
    );
  }
  return matches[0];
}

/* ============================ 桥 ============================ */

type StreamName = 'localMic' | 'remoteMic' | 'localSpeaker' | 'remoteSpeaker';
type CaptureSide = 'local' | 'remote';
type OutputName = 'localSpeaker' | 'remoteSpeaker';

/** 逆序收尾顺序：先停输入（不再来数据）→ 播放输出最后停 */
const TEARDOWN_ORDER: readonly StreamName[] = ['remoteMic', 'localMic', 'remoteSpeaker', 'localSpeaker'];

interface ChunkerAtRate {
  rate: number;
  chunker: MonoChunker;
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function countOf(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * 两个角色是否解析到同一个物理端点（P1-3）：
 * 同 id（大小写不敏感）或同 WASAPI GUID 即视为同一端点——
 * 例如 Windows 默认输出恰好切到 Quectel Headset Earphone 时，localSpeaker 与
 * remoteSpeaker 会是同一设备，形成回环（本机听不到对方、EC20 收到自己的回声）。
 */
function samePhysicalEndpoint(a: AudioDevice, b: AudioDevice): boolean {
  if (a.id.trim().toLowerCase() === b.id.trim().toLowerCase()) return true;
  return a.guid !== null && b.guid !== null && normGuid(a.guid) === normGuid(b.guid);
}

interface OutputQueueOptions {
  handle: AudioOutputHandle;
  /** 硬上限（块）；满即丢，不阻塞 */
  maxFrames: number;
  /** 高水位：到达即请求暂停生产者（输入采集） */
  pauseFrames: number;
  /** 低水位：回落到该深度即恢复生产者 */
  resumeFrames: number;
  onHighWater: () => void;
  onDrained: () => void;
  onError: (err: unknown) => void;
}

/**
 * 播放输出有界异步队列（P1-2）。
 *
 * 音频回调里只 `enqueue`（同步、O(1)），真正的设备写入由 `writeAsync` 的
 * Promise 链驱动，**永不阻塞事件循环**。队列满 → 丢块（桥计数并经 onOverflow
 * 上报）；高水位 → 回调上层暂停对应输入采集（背压），排空 → 恢复。
 */
class AsyncOutputQueue {
  private readonly pending: Buffer[] = [];
  private inFlight = false;
  private aborted = false;
  private producerPaused = false;
  private readonly idleWaiters: Array<() => void> = [];

  constructor(private readonly opts: OutputQueueOptions) {}

  /** 已排队 + 在途（正在 writeAsync）块数 */
  get depth(): number {
    return this.pending.length + (this.inFlight ? 1 : 0);
  }

  /** 入队；队列满或已中止 → false（调用方计数上报）。永不阻塞、永不等待。 */
  enqueue(pcm: Buffer): boolean {
    if (this.aborted) return false;
    if (this.pending.length >= this.opts.maxFrames) return false;
    this.pending.push(pcm);
    if (!this.producerPaused && this.depth >= this.opts.pauseFrames) {
      this.producerPaused = true;
      this.opts.onHighWater();
    }
    this.pump();
    return true;
  }

  /** 立即中止：丢弃积压并唤醒等待者（失败收尾不再等死设备） */
  stopNow(): void {
    this.aborted = true;
    this.pending.length = 0;
    this.settleIfIdle();
  }

  /** 队列（含在途写入）排空即 resolve；中止/写入失败同样 resolve */
  waitIdle(): Promise<void> {
    if (!this.inFlight && this.pending.length === 0) return Promise.resolve();
    return new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  private pump(): void {
    if (this.aborted || this.inFlight) return;
    const next = this.pending.shift();
    if (!next) {
      this.settleIfIdle();
      return;
    }
    this.inFlight = true;
    let write: Promise<unknown>;
    try {
      write = this.opts.handle.writeAsync(next);
    } catch (err) {
      this.inFlight = false;
      this.abort(err);
      return;
    }
    write.then(
      () => {
        this.inFlight = false;
        this.afterWrite();
        this.pump();
      },
      (err: unknown) => {
        this.inFlight = false;
        this.abort(err);
      },
    );
  }

  private afterWrite(): void {
    if (this.producerPaused && this.depth <= this.opts.resumeFrames) {
      this.producerPaused = false;
      this.opts.onDrained();
    }
  }

  private abort(err: unknown): void {
    if (!this.aborted) {
      this.aborted = true;
      this.pending.length = 0;
      this.opts.onError(err);
    }
    this.settleIfIdle();
  }

  private settleIfIdle(): void {
    if (this.inFlight || this.pending.length > 0) return;
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }
}

export class AudioBridge {
  private readonly port: AudioPort;
  private readonly sink: StereoFrameSink | null;
  private readonly localMic: EndpointSelector;
  private readonly localSpeaker: EndpointSelector;
  private readonly remoteMic: EndpointSelector;
  private readonly remoteSpeaker: EndpointSelector;
  private readonly sampleRate: number;
  private readonly frameMs: number;
  private readonly frameSamples: number;
  private readonly maxPendingFrames: number;
  private readonly maxOutputQueueFrames: number;
  private readonly outputDrainTimeoutMs: number;
  private readonly onError: ((err: AudioBridgeError) => void) | undefined;
  private readonly onOverflow: ((droppedFrames: number, kind: AudioOverflowKind) => void) | undefined;

  private framer: StereoFramer;
  private streams: {
    localMic: AudioInputHandle | null;
    remoteMic: AudioInputHandle | null;
    localSpeaker: AudioOutputHandle | null;
    remoteSpeaker: AudioOutputHandle | null;
  } = {
    localMic: null,
    remoteMic: null,
    localSpeaker: null,
    remoteSpeaker: null,
  };
  private outputQueues: Record<OutputName, AsyncOutputQueue | null> = {
    localSpeaker: null,
    remoteSpeaker: null,
  };
  private recordChunker: Record<CaptureSide, ChunkerAtRate | null> = { local: null, remote: null };
  private playChunker: Record<CaptureSide, ChunkerAtRate | null> = { local: null, remote: null };

  private stateValue: AudioBridgeState = 'idle';
  private startPromise: Promise<void> | null = null;
  private cleanupPromise: Promise<void> | null = null;
  private readonly stopped = new Set<AudioInputHandle | AudioOutputHandle>();
  private pendingFrames = 0;
  private droppedFrames = 0;
  private outputDroppedFrames = 0;
  private leftFrames = 0;
  private rightFrames = 0;
  private inputPauses = 0;
  private inputOverrunsSampled = 0;
  private outputUnderrunsSampled = 0;
  /** 交给录音汇的原始字节数（判断本会话是否落过盘；不足一帧的尾巴也算） */
  private sinkReceivedBytes = 0;

  constructor(options: AudioBridgeOptions) {
    this.port = options.port;
    this.sink = options.sink ?? null;
    this.localMic = options.localMic;
    this.localSpeaker = options.localSpeaker;
    this.remoteMic = options.remoteMic;
    this.remoteSpeaker = options.remoteSpeaker;
    this.sampleRate = options.sampleRate ?? 8000;
    this.frameMs = options.frameMs ?? 40;
    this.frameSamples = this.frameSamplesAt(this.sampleRate);
    this.maxPendingFrames = options.maxPendingFrames ?? 50;
    this.maxOutputQueueFrames = Math.max(1, options.maxOutputQueueFrames ?? 50);
    this.outputDrainTimeoutMs = options.outputDrainTimeoutMs ?? 1000;
    this.onError = options.onError;
    this.onOverflow = options.onOverflow;
    this.framer = new StereoFramer(this.frameSamples);
  }

  get state(): AudioBridgeState {
    return this.stateValue;
  }

  /** 四路全部就绪才为 true（启动中/失败/收尾中一律 false） */
  get running(): boolean {
    return this.stateValue === 'running';
  }

  /** 失败关闭后的显式状态（P1-1：不谎报 running） */
  get failed(): boolean {
    return this.stateValue === 'failed';
  }

  get stats(): AudioBridgeStats {
    return {
      droppedFrames: this.droppedFrames,
      outputDroppedFrames: this.outputDroppedFrames,
      leftFrames: this.leftFrames,
      rightFrames: this.rightFrames,
      inputPauses: this.inputPauses,
      inputOverruns:
        this.inputOverrunsSampled +
        countOf(this.streams.localMic?.overrunCount) +
        countOf(this.streams.remoteMic?.overrunCount),
      outputUnderruns:
        this.outputUnderrunsSampled +
        countOf(this.streams.localSpeaker?.underrunCount) +
        countOf(this.streams.remoteSpeaker?.underrunCount),
    };
  }

  /**
   * 启动四路。顺序：解析全部端点（失败则一路都不开）→ 开两个输出 → 开两个输入。
   * 任一步失败：逆序关闭已开流，状态 failed，抛 typed error。
   */
  start(): Promise<void> {
    if (this.startPromise || this.stateValue !== 'idle') {
      return Promise.reject(new AudioBridgeError('already-started', `音频桥状态为 ${this.stateValue}，不能重复启动`));
    }
    this.stateValue = 'starting';
    this.startPromise = this.doStart();
    return this.startPromise;
  }

  /** 逆序收尾；幂等（同一 Promise）。未启动时是空操作。 */
  stop(): Promise<void> {
    return this.cleanup();
  }

  /**
   * 显式重置（P2-8）。桥是**单次使用**的：stop/failed 收尾完成后必须先 reset
   * 才能再次 start（未 reset 的 start 会得到 already-started，避免把上一会话的
   * 句柄/统计/分帧余量带进新会话）。运行中/启动中/收尾中 reset → invalid-state。
   */
  async reset(): Promise<void> {
    if (this.stateValue === 'starting' || this.stateValue === 'running' || this.stateValue === 'stopping') {
      throw new AudioBridgeError('invalid-state', `音频桥状态为 ${this.stateValue}，不能 reset（先 stop）`);
    }
    if (this.cleanupPromise) {
      try {
        await this.cleanupPromise;
      } catch {
        // 收尾错误不影响显式重置
      }
    }
    this.startPromise = null;
    this.cleanupPromise = null;
    this.streams = { localMic: null, remoteMic: null, localSpeaker: null, remoteSpeaker: null };
    this.outputQueues = { localSpeaker: null, remoteSpeaker: null };
    this.recordChunker = { local: null, remote: null };
    this.playChunker = { local: null, remote: null };
    this.stopped.clear();
    this.framer = new StereoFramer(this.frameSamples);
    this.pendingFrames = 0;
    this.droppedFrames = 0;
    this.outputDroppedFrames = 0;
    this.leftFrames = 0;
    this.rightFrames = 0;
    this.inputPauses = 0;
    this.inputOverrunsSampled = 0;
    this.outputUnderrunsSampled = 0;
    this.sinkReceivedBytes = 0;
    this.stateValue = 'idle';
  }

  private async doStart(): Promise<void> {
    try {
      // 1) 先解析全部端点：任何缺失/歧义都在开流之前失败（不留下半开的设备）
      const inputs = this.port.listInputs();
      const outputs = this.port.listOutputs();
      const localMicDev = resolveEndpoint(inputs, this.localMic, 'input', 'localMic');
      const localSpeakerDev = resolveEndpoint(outputs, this.localSpeaker, 'output', 'localSpeaker');
      const remoteMicDev = resolveEndpoint(inputs, this.remoteMic, 'input', 'remoteMic');
      const remoteSpeakerDev = resolveEndpoint(outputs, this.remoteSpeaker, 'output', 'remoteSpeaker');

      // 1b) 跨角色唯一性（P1-3）：本地麦与远端麦、本地扬声器与远端扬声器
      //     解析到同一端点时必须 fail closed——否则形成回环（本机无声、EC20 自听）。
      if (samePhysicalEndpoint(localMicDev, remoteMicDev)) {
        throw new AudioBridgeError(
          'endpoint-duplicate-role',
          `localMic 与 remoteMic 解析到同一端点（${localMicDev.id}），会形成回环，拒绝启动`,
          'localMic',
        );
      }
      if (samePhysicalEndpoint(localSpeakerDev, remoteSpeakerDev)) {
        throw new AudioBridgeError(
          'endpoint-duplicate-role',
          `localSpeaker 与 remoteSpeaker 解析到同一端点（${localSpeakerDev.id}），会形成回环，拒绝启动`,
          'localSpeaker',
        );
      }

      // 2) 输出先开：先有播放端，采集到的声音才不会在没人消费时被扔掉
      this.streams.localSpeaker = await this.port.startOutput({
        deviceId: this.portDeviceId(this.localSpeaker, localSpeakerDev),
        sampleRate: this.sampleRate,
        channels: 1,
        onError: (err) => this.failStream(err, 'localSpeaker'),
      });
      this.outputQueues.localSpeaker = this.createOutputQueue('localSpeaker', this.streams.localSpeaker);
      this.streams.remoteSpeaker = await this.port.startOutput({
        deviceId: this.portDeviceId(this.remoteSpeaker, remoteSpeakerDev),
        sampleRate: this.sampleRate,
        channels: 1,
        onError: (err) => this.failStream(err, 'remoteSpeaker'),
      });
      this.outputQueues.remoteSpeaker = this.createOutputQueue('remoteSpeaker', this.streams.remoteSpeaker);

      // 3) 再开两路采集；回调内按实际打开速率决定直通或重采样
      this.streams.localMic = await this.port.startInput({
        deviceId: this.portDeviceId(this.localMic, localMicDev),
        sampleRate: this.sampleRate,
        channels: 1,
        onData: (chunk) => this.handleCapture('local', chunk),
        onError: (err) => this.failStream(err, 'localMic'),
      });
      this.streams.remoteMic = await this.port.startInput({
        deviceId: this.portDeviceId(this.remoteMic, remoteMicDev),
        sampleRate: this.sampleRate,
        channels: 1,
        onData: (chunk) => this.handleCapture('remote', chunk),
        onError: (err) => this.failStream(err, 'remoteMic'),
      });

      if (this.stateValue !== 'starting') {
        // 启动过程中流就报错并触发了收尾：不能报 running。
        // 收尾可能发生在某个句柄赋值之前，这里补一次幂等 stop，避免泄漏后开的流。
        for (const name of TEARDOWN_ORDER) await this.stopHandle(name);
        throw new AudioBridgeError('stream-failed', '启动期间音频流失败');
      }
      this.stateValue = 'running';
    } catch (err) {
      const bridgeErr = toBridgeError(err);
      if (this.stateValue !== 'failed') this.stateValue = 'failed';
      await this.cleanup();
      throw bridgeErr;
    }
  }

  /** 为某路输出建一个有界异步队列；高水位暂停对应输入，排空后恢复 */
  private createOutputQueue(name: OutputName, handle: AudioOutputHandle): AsyncOutputQueue {
    return new AsyncOutputQueue({
      handle,
      maxFrames: this.maxOutputQueueFrames,
      pauseFrames: Math.max(1, Math.floor(this.maxOutputQueueFrames / 2)),
      resumeFrames: Math.max(0, Math.floor(this.maxOutputQueueFrames / 4)),
      onHighWater: () => this.setProducerPaused(name, true),
      onDrained: () => this.setProducerPaused(name, false),
      onError: (err) => this.failStream(err, name),
    });
  }

  /** 输出 name 的采集生产者：PC 麦喂 EC20 喇叭，EC20 麦喂 PC 喇叭 */
  private setProducerPaused(output: OutputName, paused: boolean): void {
    if (this.stateValue !== 'running' && this.stateValue !== 'starting') return;
    const input = output === 'remoteSpeaker' ? this.streams.localMic : this.streams.remoteMic;
    if (!input) return;
    try {
      if (paused) {
        if (!input.pause) return;
        input.pause();
        this.inputPauses++;
      } else {
        input.resume?.();
      }
    } catch (err) {
      this.failStream(err);
    }
  }

  /** default 选择传 null（跟随系统默认）；其余传解析到的稳定 id */
  private portDeviceId(selector: EndpointSelector, resolved: AudioDevice): string | null {
    return selector.kind === 'default' ? null : resolved.id;
  }

  private frameSamplesAt(rate: number): number {
    return Math.max(1, Math.round((rate * this.frameMs) / 1000));
  }

  private handleCapture(side: CaptureSide, chunk: Buffer): void {
    // 收尾开始后设备可能还会吐最后几帧：此时录音汇已 flush，不能再写入
    // （否则会出现「flush 之后又落了一帧」的尾差）。启动中允许：本地麦可能先于另一路出声。
    if (this.stateValue !== 'running' && this.stateValue !== 'starting') return;
    const inputHandle = side === 'local' ? this.streams.localMic : this.streams.remoteMic;
    const outputName: OutputName = side === 'local' ? 'remoteSpeaker' : 'localSpeaker';
    const outputHandle = this.streams[outputName];
    const queue = this.outputQueues[outputName];
    if (!inputHandle || !outputHandle || !queue) return;
    const inputRate = inputHandle.sampleRate;

    // 播放：**只入有界异步队列**（P1-2），设备写入在 Promise 链上完成，
    // 音频回调绝不因设备背压而阻塞。同率直接透传原始字节（零改写、零额外延迟）；
    // 只有设备拒绝了 8k、以别的速率打开时才走缓冲+线性重采样兜底。
    const droppedBefore = this.outputDroppedFrames;
    try {
      if (inputRate === outputHandle.sampleRate) {
        this.enqueuePlayback(queue, chunk);
      } else {
        const play = this.getChunker(this.playChunker, side, inputRate);
        for (const frame of play.push(chunk)) {
          this.enqueuePlayback(queue, samplesToInt16Le(resampleLinear(frame, inputRate, outputHandle.sampleRate)));
        }
      }
    } catch (err) {
      this.failStream(err);
      return;
    }
    const droppedNow = this.outputDroppedFrames - droppedBefore;
    if (droppedNow > 0) this.emitOverflow(droppedNow, 'output');
    // 播放侧同步失败（队列同步抛/重采样异常）会经 failStream 置 failed：
    // 此时不再往即将 flush 的录音汇里追加（与整桥失败关闭口径一致）。
    if (this.stateValue !== 'running' && this.stateValue !== 'starting') return;

    // 录音 tee：与播放同源，但统一到桥速率后按 L/R 对齐
    if (!this.sink) return;
    if (chunk.byteLength > 0) this.sinkReceivedBytes += chunk.byteLength;
    const record = this.getChunker(this.recordChunker, side, inputRate);
    const produced: StereoPair[] = [];
    for (const frame of record.push(chunk)) {
      const atBridge = inputRate === this.sampleRate ? frame : resampleLinear(frame, inputRate, this.sampleRate);
      if (side === 'local') {
        this.leftFrames++;
        produced.push(...this.framer.pushLeft(atBridge));
      } else {
        this.rightFrames++;
        produced.push(...this.framer.pushRight(atBridge));
      }
    }
    this.pushFrames(produced);
  }

  /** 入队一播放块；返回 false（队列满/中止）即计入播放丢弃 */
  private enqueuePlayback(queue: AsyncOutputQueue, pcm: Buffer): void {
    if (!queue.enqueue(pcm)) this.outputDroppedFrames++;
  }

  private emitOverflow(droppedFrames: number, kind: AudioOverflowKind): void {
    try {
      this.onOverflow?.(droppedFrames, kind);
    } catch {
      // 用户回调异常不得影响音频路径
    }
  }

  private getChunker(
    store: Record<CaptureSide, ChunkerAtRate | null>,
    side: CaptureSide,
    rate: number,
  ): MonoChunker {
    const existing = store[side];
    if (existing && existing.rate === rate) return existing.chunker;
    const chunker = new MonoChunker(this.frameSamplesAt(rate));
    store[side] = { rate, chunker };
    return chunker;
  }

  /** 把对齐好的 L/R 帧交给录音汇；超过积压上限即丢弃并计数 */
  private pushFrames(frames: StereoPair[]): void {
    if (!this.sink || frames.length === 0) return;
    const droppedBefore = this.droppedFrames;
    for (const frame of frames) {
      if (this.pendingFrames >= this.maxPendingFrames) {
        this.droppedFrames++;
        continue;
      }
      this.pendingFrames++;
      let result: void | Promise<void>;
      try {
        result = this.sink.appendStereoFrame(frame.left, frame.right);
      } catch (err) {
        this.pendingFrames--;
        this.failStream(err);
        return;
      }
      if (result && typeof result.then === 'function') {
        result.then(
          () => {
            this.pendingFrames--;
          },
          (err: unknown) => {
            this.pendingFrames--;
            this.failStream(err);
          },
        );
      } else {
        this.pendingFrames--;
      }
    }
    const droppedNow = this.droppedFrames - droppedBefore;
    if (droppedNow > 0) this.emitOverflow(droppedNow, 'sink');
  }

  /**
   * 整桥失败关闭（P1-1）：**只结算一次**——先把状态置 failed 再回调，
   * 重入调用直接返回；随后停掉全部流。
   */
  private failStream(cause: unknown, role?: string): void {
    if (this.stateValue !== 'running' && this.stateValue !== 'starting') return;
    this.stateValue = 'failed';
    const err = new AudioBridgeError('stream-failed', `音频流失败：${describeError(cause)}`, role, { cause });
    try {
      this.onError?.(err);
    } catch {
      // 用户回调异常不得影响收尾
    }
    void this.cleanup();
  }

  /** 收尾：停输入 → 冲刷录音余量 → 排空播放 → 停输出 → 关闭录音汇。每个句柄只 settle 一次。 */
  private cleanup(): Promise<void> {
    if (this.cleanupPromise) return this.cleanupPromise;
    const wasFailed = this.stateValue === 'failed';
    this.cleanupPromise = (async () => {
      if (!wasFailed) this.stateValue = 'stopping';
      for (const name of TEARDOWN_ORDER) {
        if (name === 'localMic' || name === 'remoteMic') await this.stopHandle(name);
      }
      this.flushRecordingTail();
      try {
        await this.sink?.flush?.();
      } catch {
        // 汇的收尾错误不阻断音频收尾
      }
      if (wasFailed) {
        // 失败收尾不等待已死/挂死的设备写入：直接丢弃积压，避免 stop 永不返回。
        this.outputQueues.localSpeaker?.stopNow();
        this.outputQueues.remoteSpeaker?.stopNow();
      } else {
        await this.drainOutputs();
      }
      for (const name of TEARDOWN_ORDER) {
        if (name === 'localSpeaker' || name === 'remoteSpeaker') await this.stopHandle(name);
      }
      await this.closeSink();
      if (!wasFailed) this.stateValue = 'stopped';
    })();
    return this.cleanupPromise;
  }

  /** 排空播放队列并等待设备播完；有界等待，防止挂死的设备写入把 stop 永久卡住 */
  private async drainOutputs(): Promise<void> {
    const queues = [this.outputQueues.localSpeaker, this.outputQueues.remoteSpeaker].filter(
      (q): q is AsyncOutputQueue => q !== null,
    );
    if (queues.length === 0) return;
    const handles = [this.streams.localSpeaker, this.streams.remoteSpeaker].filter(
      (h): h is AudioOutputHandle => h !== null,
    );
    const drained = Promise.all(queues.map((q) => q.waitIdle())).then(() =>
      Promise.all(handles.map((h) => h.drainAsync())).then(() => undefined),
    );
    await this.withTimeout(drained, this.outputDrainTimeoutMs);
  }

  private withTimeout(work: Promise<unknown>, ms: number): Promise<void> {
    if (!(ms > 0)) {
      return work.then(
        () => undefined,
        () => undefined,
      );
    }
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => resolve(), ms);
      timer.unref();
      const finish = (): void => {
        clearTimeout(timer);
        resolve();
      };
      work.then(finish, finish);
    });
  }

  /** 录音汇归桥所有：收尾关闭一次；本会话一帧未落时要求汇删除空文件（P2-9） */
  private async closeSink(): Promise<void> {
    const sink = this.sink;
    if (!sink) return;
    try {
      await sink.close?.({
        removeIfEmpty: this.leftFrames === 0 && this.rightFrames === 0 && this.sinkReceivedBytes === 0,
      });
    } catch {
      // 汇的收尾错误不阻断音频收尾
    }
  }

  private async stopHandle(name: StreamName): Promise<void> {
    const handle = this.streams[name];
    if (!handle || this.stopped.has(handle)) return;
    this.stopped.add(handle);
    // 硬件计数必须在 stop 前采样（decibri 停流后计数归零）；同时置空句柄，
    // 杜绝收尾期间再来一帧 / 统计重复相加。
    if (name === 'localMic' || name === 'remoteMic') {
      this.inputOverrunsSampled += countOf((handle as AudioInputHandle).overrunCount);
    } else {
      this.outputUnderrunsSampled += countOf((handle as AudioOutputHandle).underrunCount);
    }
    this.streams[name] = null;
    try {
      await handle.stop();
    } catch {
      // 单路停止失败不阻断其余流的收尾（最终状态仍要落地）
    }
  }

  /** 把两个采集分帧器的余量、播放余量、立体声对齐器的余量全部冲刷出去 */
  private flushRecordingTail(): void {
    for (const side of ['local', 'remote'] as const) {
      const play = this.playChunker[side];
      const outputName: OutputName = side === 'local' ? 'remoteSpeaker' : 'localSpeaker';
      const output = this.streams[outputName];
      const queue = this.outputQueues[outputName];
      if (!play || !output || !queue) continue;
      for (const frame of play.chunker.flush()) {
        queue.enqueue(samplesToInt16Le(resampleLinear(frame, play.rate, output.sampleRate)));
      }
    }

    const produced: StereoPair[] = [];
    const left = this.recordChunker.local;
    if (left) {
      for (const frame of left.chunker.flush()) {
        produced.push(...this.framer.pushLeft(this.atBridgeRate(frame, left.rate)));
      }
    }
    const right = this.recordChunker.remote;
    if (right) {
      for (const frame of right.chunker.flush()) {
        produced.push(...this.framer.pushRight(this.atBridgeRate(frame, right.rate)));
      }
    }
    produced.push(...this.framer.flush());
    this.pushFrames(produced);
  }

  private atBridgeRate(frame: Int16Array, rate: number): Int16Array {
    return rate === this.sampleRate ? frame : resampleLinear(frame, rate, this.sampleRate);
  }
}

function toBridgeError(err: unknown): AudioBridgeError {
  if (err instanceof AudioBridgeError) return err;
  if (err instanceof AudioPortError) {
    switch (err.code) {
      case 'device-busy':
        return new AudioBridgeError('endpoint-occupied', `音频端点被占用：${err.message}`, undefined, { cause: err });
      case 'device-not-found':
        return new AudioBridgeError('endpoint-missing', `音频端点已消失：${err.message}`, undefined, { cause: err });
      case 'device-ambiguous':
        return new AudioBridgeError('endpoint-ambiguous', `音频端点歧义：${err.message}`, undefined, { cause: err });
      default:
        return new AudioBridgeError('start-failed', `音频端点启动失败：${err.message}`, undefined, { cause: err });
    }
  }
  return new AudioBridgeError('start-failed', `音频端点启动失败：${describeError(err)}`, undefined, { cause: err });
}

/* ======================== 真实 decibri 适配器 ======================== */

/**
 * 生产适配器：把 decibri 的 Microphone/Speaker 包成 AudioPort。
 *
 * **只允许生产代码调用**；单测绝不触发（`await import('decibri')` 是 lazy 的，
 * 加载本模块不会加载原生绑定）。
 *
 * 采样率：默认请求 8k（EC20 原生）；decibri/cpal 若拒绝会抛错，上层据此
 * 退回设备 `defaultSampleRate` 再试（重采样安全网在 AudioBridge 内）。
 */
export async function createDecibriAudioPort(): Promise<AudioPort> {
  const decibri = await import('decibri');

  const toDevice = (
    info: { id: string; name: string; index: number; isDefault: boolean },
    kind: 'input' | 'output',
  ): AudioDevice => ({
    id: info.id,
    guid: extractWasapiGuid(info.id),
    name: info.name,
    index: info.index,
    kind,
    isDefault: info.isDefault,
  });

  return {
    listInputs: () => decibri.inputDevices().map((d) => toDevice(d, 'input')),
    listOutputs: () => decibri.outputDevices().map((d) => toDevice(d, 'output')),

    async startInput(options: StartInputOptions): Promise<AudioInputHandle> {
      let mic: import('decibri').Microphone;
      try {
        mic = await decibri.Microphone.open({
          sampleRate: options.sampleRate,
          channels: options.channels,
          dtype: 'int16',
          framesPerBuffer: Math.min(65536, Math.max(64, Math.round(options.sampleRate * 0.04))),
          ...(options.deviceId ? { device: { id: options.deviceId } } : {}),
        });
      } catch (err) {
        throw mapDecibriError(err);
      }
      mic.on('data', (chunk: Buffer) => options.onData(chunk));
      mic.on('error', (err: Error) => options.onError(err));
      let stopped = false;
      return {
        sampleRate: options.sampleRate,
        get overrunCount(): number {
          return mic.overrunCount;
        },
        pause: () => {
          // decibri 无法暂停硬件采集，只能暂停向消费者发 'data'；
          // 期间硬件侧的丢弃由 overrunCount 如实反映（不伪装成无损）。
          mic.pause();
        },
        resume: () => {
          mic.resume();
        },
        stop: async () => {
          if (stopped) return;
          stopped = true;
          mic.stop();
        },
      };
    },

    async startOutput(options: StartOutputOptions): Promise<AudioOutputHandle> {
      let speaker: import('decibri').Speaker;
      try {
        speaker = await decibri.Speaker.open({
          sampleRate: options.sampleRate,
          channels: options.channels,
          dtype: 'int16',
          ...(options.deviceId ? { device: { id: options.deviceId } } : {}),
        });
      } catch (err) {
        throw mapDecibriError(err);
      }
      return createSpeakerAudioOutputHandle(speaker, options.sampleRate, options.onError);
    },
  };
}

/** 适配器只依赖这些能力，便于单测注入假 speaker（不加载原生绑定） */
export interface SpeakerLike {
  readonly underrunCount: number;
  writeAsync(chunk: Buffer): Promise<void>;
  drainAsync(): Promise<void>;
  on(event: 'error', listener: (err: Error) => void): unknown;
  stop(): void;
}

/**
 * 把 decibri Speaker（或同形假件）包成 AudioOutputHandle（P1-1/P1-2）。
 *
 * 关键点：
 *  - **必须**挂 'error' 监听：Node EventEmitter 的 'error' 无监听会直接抛出，
 *    设备拔出/驱动故障时会把主进程炸掉；
 *  - 原生错误统一映射为 typed `AudioPortError` 再交给桥，桥据此整体 failStream；
 *  - 桥只通过 `writeAsync`（有界异步队列）写，绝不走同步 `write`。
 */
export function createSpeakerAudioOutputHandle(
  speaker: SpeakerLike,
  sampleRate: number,
  onError: (err: AudioPortError) => void,
): AudioOutputHandle {
  speaker.on('error', (err) => onError(mapDecibriError(err)));
  let stopped = false;
  return {
    sampleRate,
    writeAsync: (pcm: Buffer) => speaker.writeAsync(pcm),
    drainAsync: () => speaker.drainAsync(),
    get underrunCount(): number {
      return speaker.underrunCount;
    },
    stop: async () => {
      if (stopped) return;
      stopped = true;
      speaker.stop();
    },
  };
}

/**
 * decibri 错误 → 端口错误。注意：WASAPI 独占/被占用在 decibri 里没有独立 code，
 * 通常表现为 `STREAM_OPEN_FAILED`/`DEVICE_FAILED`，只能按消息启发式识别「busy」；
 * 识别不出也只是落成 `device-failed` → 桥同样 fail closed（不猜、不重试到错误设备）。
 */
export function mapDecibriError(err: unknown): AudioPortError {
  const code = typeof (err as { code?: unknown })?.code === 'string' ? (err as { code: string }).code : '';
  const message = describeError(err);
  if (
    code === 'MICROPHONE_NOT_FOUND' ||
    code === 'SPEAKER_NOT_FOUND' ||
    code === 'NO_MICROPHONE_FOUND' ||
    code === 'NO_SPEAKER_FOUND' ||
    code === 'NOT_AN_INPUT_DEVICE'
  ) {
    return new AudioPortError('device-not-found', message, { cause: err });
  }
  if (code === 'MULTIPLE_DEVICES_MATCH') {
    return new AudioPortError('device-ambiguous', message, { cause: err });
  }
  if ((code === 'STREAM_OPEN_FAILED' || code === 'DEVICE_FAILED') && /busy|in use|exclusive|占用/i.test(message)) {
    return new AudioPortError('device-busy', message, { cause: err });
  }
  return new AudioPortError('device-failed', message, { cause: err });
}