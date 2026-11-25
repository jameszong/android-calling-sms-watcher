/**
 * S2 单测假件：内存音频端口 / 内存立体声帧汇 / 内存异步文件。
 *
 * 纪律：只实现 audioBridge / wavSink 注入面所需的最小能力，
 * **绝不打开真实音频设备、不碰真实文件系统、不装真实定时器**。
 * 假件形状刻意与 decibri 的枚举/流语义同形（id/sampleRate/channels/stop），
 * 让 S3 的真实适配器只需按本文件注释实现同一张契约。
 */
import type {
  AudioDevice,
  AudioInputHandle,
  AudioOutputHandle,
  AudioPort,
  StartInputOptions,
  StartOutputOptions,
  StereoFrameSink,
} from '../../src/ec20/audioBridge.js';
import type { AsyncWavFile } from '../../src/ec20/wavSink.js';

export interface FakeStartRecord {
  kind: 'input' | 'output';
  deviceId: string | null;
  sampleRate: number;
  channels: number;
}

/** 假音频端口：记录启动顺序/写入/停止顺序，允许注入启动失败与延迟启动。 */
export class FakeAudioPort implements AudioPort {
  inputs: AudioDevice[] = [];
  outputs: AudioDevice[] = [];
  /** 按调用顺序记录 startInput/startOutput（断言四路路由与启动顺序） */
  starts: FakeStartRecord[] = [];
  /** 停止顺序（断言逆序收尾） */
  stopLog: string[] = [];
  /** 播放侧收到的原始字节（断言直通不被改写） */
  outputWrites: Array<{ deviceId: string | null; bytes: Buffer }> = [];
  /** writeAsync 被调用次数（音频回调路径必须走它，而不是同步 write） */
  asyncWriteCount = 0;
  /** drainAsync 被调用次数（A1 测试音必须在 stop 前排空） */
  drainCount = 0;
  /** 注入启动失败（模拟设备被占用等） */
  failOnStart: ((kind: 'input' | 'output', deviceId: string | null) => Error | null) | null = null;
  /** 让端口报告与请求不同的实际采样率（模拟设备原生 48k 回退） */
  inputSampleRateOverride: number | null = null;
  outputSampleRateOverride: number | null = null;
  /** 为 true 时下一次 startOutput 挂起，直到 releaseDeferredOutputs() */
  deferNextOutputStart = false;

  /** 输入 pause/resume 记录（背压流控断言；键为 deviceId 或 'default'） */
  inputPauseLog: string[] = [];
  inputResumeLog: string[] = [];
  /** 每设备硬件计数（对应 decibri Microphone.overrunCount / Speaker.underrunCount） */
  private inputOverrunByDevice = new Map<string, number>();
  private outputUnderrunByDevice = new Map<string, number>();
  /** 为 true 时 writeAsync 返回挂起 Promise，直到 releaseBlockedOutputWrites() */
  blockOutputWrites = false;

  private inputOptions = new Map<string, StartInputOptions>();
  private outputOptions = new Map<string, StartOutputOptions>();
  private deferred: Array<{ opts: StartOutputOptions; resolve: (h: AudioOutputHandle) => void }> = [];
  private blockedWrites: Array<() => void> = [];

  listInputs(): AudioDevice[] {
    return this.inputs;
  }

  listOutputs(): AudioDevice[] {
    return this.outputs;
  }

  async startInput(opts: StartInputOptions): Promise<AudioInputHandle> {
    const err = this.failOnStart?.('input', opts.deviceId);
    if (err) throw err;
    const key = opts.deviceId ?? 'default';
    this.inputOptions.set(key, opts);
    this.starts.push({
      kind: 'input',
      deviceId: opts.deviceId,
      sampleRate: opts.sampleRate,
      channels: opts.channels,
    });
    const actualRate = this.inputSampleRateOverride ?? opts.sampleRate;
    // 句柄 getter 里的 this 指向句柄本身：先捕获不可变引用（避免 this 别名）
    const overruns = this.inputOverrunByDevice;
    const pauseLog = this.inputPauseLog;
    const resumeLog = this.inputResumeLog;
    const stopLog = this.stopLog;
    return {
      sampleRate: actualRate,
      get overrunCount(): number {
        return overruns.get(key) ?? 0;
      },
      pause: () => {
        pauseLog.push(key);
      },
      resume: () => {
        resumeLog.push(key);
      },
      stop: async () => {
        stopLog.push(`input:${key}`);
      },
    };
  }

  async startOutput(opts: StartOutputOptions): Promise<AudioOutputHandle> {
    const err = this.failOnStart?.('output', opts.deviceId);
    if (err) throw err;
    this.starts.push({
      kind: 'output',
      deviceId: opts.deviceId,
      sampleRate: opts.sampleRate,
      channels: opts.channels,
    });
    if (this.deferNextOutputStart) {
      this.deferNextOutputStart = false;
      return new Promise<AudioOutputHandle>((resolve) => {
        this.deferred.push({ opts, resolve });
      });
    }
    return this.makeOutputHandle(opts);
  }

  releaseDeferredOutputs(): void {
    for (const d of this.deferred.splice(0)) d.resolve(this.makeOutputHandle(d.opts));
  }

  /** 向某输入口注入 PCM 字节（走桥注册的 onData 回调，等价 decibri 的 'data'） */
  emitInput(deviceId: string | null, bytes: Uint8Array | Buffer): void {
    const opts = this.inputOptions.get(deviceId ?? 'default');
    if (!opts) throw new Error(`FakeAudioPort: input "${deviceId ?? 'default'}" not started`);
    opts.onData(Buffer.from(bytes));
  }

  /** 注入捕获流错误（等价 decibri 'error' 事件） */
  emitInputError(deviceId: string | null, err: Error): void {
    const opts = this.inputOptions.get(deviceId ?? 'default');
    if (!opts) throw new Error(`FakeAudioPort: input "${deviceId ?? 'default'}" not started`);
    opts.onError(err);
  }

  /** 注入播放流错误（等价 decibri speaker 'error' 事件） */
  emitOutputError(deviceId: string | null, err: Error): void {
    const opts = this.outputOptions.get(deviceId ?? 'default');
    if (!opts) throw new Error(`FakeAudioPort: output "${deviceId ?? 'default'}" not started`);
    opts.onError(err);
  }

  setInputOverrun(deviceId: string | null, count: number): void {
    this.inputOverrunByDevice.set(deviceId ?? 'default', count);
  }

  setOutputUnderrun(deviceId: string | null, count: number): void {
    this.outputUnderrunByDevice.set(deviceId ?? 'default', count);
  }

  /**
   * 放行输出写入：解除阻塞模式（后续 writeAsync 立即 resolve）并唤醒当前挂起的写入。
   * 这样排空过程能一次走完，不会每写一块又挂住。
   */
  releaseBlockedOutputWrites(): void {
    this.blockOutputWrites = false;
    for (const resolve of this.blockedWrites.splice(0)) resolve();
  }

  private makeOutputHandle(opts: StartOutputOptions): AudioOutputHandle {
    const key = opts.deviceId ?? 'default';
    this.outputOptions.set(key, opts);
    // getter 需要捕获不可变引用（句柄内 this ≠ 端口）
    const underruns = this.outputUnderrunByDevice;
    const writes = this.outputWrites;
    const blocked = this.blockedWrites;
    return {
      sampleRate: this.outputSampleRateOverride ?? opts.sampleRate,
      writeAsync: (pcm: Buffer) => {
        this.asyncWriteCount++;
        writes.push({ deviceId: opts.deviceId, bytes: Buffer.from(pcm) });
        if (!this.blockOutputWrites) return Promise.resolve();
        return new Promise<void>((resolve) => blocked.push(resolve));
      },
      drainAsync: () => {
        this.drainCount++;
        return Promise.resolve();
      },
      get underrunCount(): number {
        return underruns.get(key) ?? 0;
      },
      stop: async () => {
        this.stopLog.push(`output:${key}`);
      },
    };
  }
}

/** 假立体声帧汇：按帧记录 L/R，flush/close 计数。 */
export class FakeStereoFrameSink implements StereoFrameSink {
  frames: Array<{ left: number[]; right: number[] }> = [];
  flushCount = 0;
  closeCount = 0;
  closeOptions: Array<{ removeIfEmpty?: boolean } | undefined> = [];

  appendStereoFrame(left: Int16Array, right: Int16Array): void {
    this.frames.push({ left: Array.from(left), right: Array.from(right) });
  }

  flush(): void {
    this.flushCount++;
  }

  close(options?: { removeIfEmpty?: boolean }): void {
    this.closeCount++;
    this.closeOptions.push(options);
  }
}

/** 可控帧汇：让第一次 append 永不 settle，用于触发桥的溢出/背压丢弃。 */
export class BlockingFrameSink implements StereoFrameSink {
  frames: Array<{ left: number[]; right: number[] }> = [];
  private resolvers: Array<() => void> = [];
  flushCount = 0;

  appendStereoFrame(left: Int16Array, right: Int16Array): Promise<void> {
    this.frames.push({ left: Array.from(left), right: Array.from(right) });
    return new Promise<void>((resolve) => this.resolvers.push(resolve));
  }

  releaseAll(): void {
    for (const r of this.resolvers.splice(0)) r();
  }

  flush(): void {
    this.flushCount++;
  }
}

/**
 * 内存异步文件：写入按绝对偏移落到 `data`，`sync`/`close`/`remove` 计数。
 * 与生产 fs.promises.FileHandle 的 writeAt(→bytesWritten)/sync/close 同形。
 */
export class MemoryWavFile implements AsyncWavFile {
  data: Buffer = Buffer.alloc(0);
  syncCount = 0;
  closeCount = 0;
  removeCount = 0;
  removed = false;
  closed = false;
  writes: Array<{ offset: number; length: number }> = [];

  async writeAt(buffer: Buffer, offset: number): Promise<number> {
    if (this.closed) throw new Error('MemoryWavFile: write after close');
    const end = offset + buffer.length;
    if (end > this.data.length) {
      const grown = Buffer.alloc(end);
      this.data.copy(grown, 0);
      this.data = grown;
    }
    buffer.copy(this.data, offset);
    this.writes.push({ offset, length: buffer.length });
    return buffer.length;
  }

  async sync(): Promise<void> {
    if (this.closed) throw new Error('MemoryWavFile: sync after close');
    this.syncCount++;
  }

  async close(): Promise<void> {
    this.closeCount++;
    this.closed = true;
  }

  async remove(): Promise<void> {
    this.removeCount++;
    this.removed = true;
  }
}

/** 打开一个内存文件并把句柄交给调用方（wavSink 只通过注入的 open 取句柄）。 */
export function memoryFileOpener(file: MemoryWavFile): () => Promise<MemoryWavFile> {
  return async () => file;
}