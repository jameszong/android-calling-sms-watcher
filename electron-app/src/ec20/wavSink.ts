/**
 * wavSink：EC20 录音的**异步 append-only** 16-bit 立体声 WAV 落盘器。
 *
 * 为什么要这套形状：
 *  - 音频回调里不能做同步大 IO（会顶住采集线程，产生爆音/丢帧）；
 *  - 进程随时可能被强杀（Windows 上 scrcpy 的先例已证明优雅停机不可依赖），
 *    所以头部用 44 字节占位 + **定期回写长度**，最坏情况丢的只是最后一次回写前的
 *    长度字段，PCM 数据仍在文件里，可走 `wavUtil.repairWav` 修复（见测试「崩溃后」）；
 *  - 「每次 append 都回写头」会让写放大 22 倍（44B 头 / 8B 一帧），故默认 1s 一次。
 *
 * 注入面：`open()` 返回一个与 `fs.promises.FileHandle` 同形的异步文件
 * （`writeAt`→bytesWritten / `sync` / `close` / 可选 `remove`）与 `now()` 时钟。
 * 单测用内存文件与假时钟，不碰真实文件系统、不装真实定时器。
 *
 * 写入完整性（P2-6）：`writeAt` 允许短写，`writeFully` 循环补齐；任一轮 0 字节
 * 即判 write-failed，绝不把丢样本当成功。空闲收尾（P2-9）：`close({removeIfEmpty:true})`
 * 在一帧未写时删除文件，不留下"合法但为空"的 WAV 头。
 */
import { interleaveStereo, samplesToInt16Le } from './pcm.js';

/** 与 fs.promises.FileHandle 同形的异步文件（测试用内存实现） */
export interface AsyncWavFile {
  /**
   * 在绝对偏移写入 buffer，返回**实际写入的字节数**（P2-6：短写必须可见）。
   * 与 `FileHandle.write` 的 `bytesWritten` 同口径；0 表示写入无进展。
   */
  writeAt(buffer: Buffer, offset: number): Promise<number>;
  /** 落盘（fsync） */
  sync(): Promise<void>;
  close(): Promise<void>;
  /** 删除文件（关闭之后调用；P2-9 空闲收尾删掉空 WAV）。不支持则省略。 */
  remove?(): Promise<void>;
}

export type WavFileOpener = () => Promise<AsyncWavFile>;

export type WavSinkErrorCode = 'open-failed' | 'closed' | 'write-failed';

export class WavSinkError extends Error {
  readonly code: WavSinkErrorCode;

  constructor(code: WavSinkErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'WavSinkError';
    this.code = code;
  }
}

/** close 的收尾选项 */
export interface WavCloseOptions {
  /**
   * 从未写入任何样本时删除文件而不是留下 44B 空头（P2-9「idle stop 不产空 WAV」）。
   * 默认 false（保留文件，向后兼容）。
   */
  removeIfEmpty?: boolean;
}

export interface WavSinkOptions {
  /** 打开输出文件（生产用 fsWavFileOpener(path)，测试用内存文件） */
  open: WavFileOpener;
  /** 采样率，默认 8000（EC20 原生） */
  sampleRate?: number;
  /** 立体声声道数固定 2；仅保留参数以便未来扩展，默认 2 */
  channels?: 2;
  /** 注入时钟（毫秒），默认 Date.now */
  now?: () => number;
  /** 头部长度回写间隔，默认 1000ms */
  headerRewriteIntervalMs?: number;
  /** 周期 fsync 间隔；0 = 只在 flush/close 时 fsync，默认 5000ms */
  syncIntervalMs?: number;
}

const HEADER_BYTES = 44;

/** 构造 44 字节规范 PCM16 头（`dataBytes` 为已写 PCM 字节数） */
export function buildWavHeader(dataBytes: number, sampleRate: number, channels = 2): Buffer {
  const blockAlign = channels * 2;
  const head = Buffer.allocUnsafe(HEADER_BYTES);
  head.write('RIFF', 0, 'ascii');
  head.writeUInt32LE(36 + dataBytes, 4);
  head.write('WAVE', 8, 'ascii');
  head.write('fmt ', 12, 'ascii');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); // PCM
  head.writeUInt16LE(channels, 22);
  head.writeUInt32LE(sampleRate, 24);
  head.writeUInt32LE(sampleRate * blockAlign, 28);
  head.writeUInt16LE(blockAlign, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'ascii');
  head.writeUInt32LE(dataBytes, 40);
  return head;
}

/**
 * 生产文件打开器：`w+` 创建/截断，用绝对偏移写，避免依赖文件末尾语义。
 * （Electron 主进程环境；单测不调用本函数。）
 */
export function fsWavFileOpener(path: string): WavFileOpener {
  return async () => {
    const { open, unlink } = await import('node:fs/promises');
    const handle = await open(path, 'w+');
    return {
      writeAt: async (buffer: Buffer, offset: number) => {
        const { bytesWritten } = await handle.write(buffer, 0, buffer.length, offset);
        return bytesWritten;
      },
      sync: async () => {
        await handle.sync();
      },
      close: async () => {
        await handle.close();
      },
      remove: async () => {
        await unlink(path);
      },
    };
  };
}

export class WavSink {
  private readonly file: AsyncWavFile;
  private readonly sampleRate: number;
  private readonly channels: number;
  private readonly now: () => number;
  private readonly headerRewriteIntervalMs: number;
  private readonly syncIntervalMs: number;

  /** 串行队列：所有写/回写/flush/close 都在同一条链上，天然不乱序 */
  private tail: Promise<unknown> = Promise.resolve();
  private dataBytes = 0;
  private frames = 0;
  private lastHeaderAt: number;
  private lastSyncAt: number;
  private closing = false;
  private closedFlag = false;
  private closePromise: Promise<void> | null = null;

  private constructor(file: AsyncWavFile, options: WavSinkOptions) {
    this.file = file;
    this.sampleRate = options.sampleRate ?? 8000;
    this.channels = options.channels ?? 2;
    this.now = options.now ?? Date.now;
    this.headerRewriteIntervalMs = options.headerRewriteIntervalMs ?? 1000;
    this.syncIntervalMs = options.syncIntervalMs ?? 5000;
    this.lastHeaderAt = this.now();
    this.lastSyncAt = this.lastHeaderAt;
  }

  /** 打开文件并写 44B 占位头。失败时抛 WavSinkError('open-failed') 并尽力关闭句柄。 */
  static async open(options: WavSinkOptions): Promise<WavSink> {
    let file: AsyncWavFile;
    try {
      file = await options.open();
    } catch (err) {
      throw new WavSinkError('open-failed', '无法打开 WAV 输出文件', { cause: err });
    }
    const sink = new WavSink(file, options);
    try {
      await sink.writeFully(buildWavHeader(0, sink.sampleRate, sink.channels), 0);
    } catch (err) {
      try {
        await file.close();
      } catch {
        // 打开阶段已失败：关闭错误不覆盖原始原因
      }
      throw new WavSinkError('open-failed', '写入 WAV 占位头失败', { cause: err });
    }
    return sink;
  }

  get bytesWritten(): number {
    return this.dataBytes;
  }

  get framesWritten(): number {
    return this.frames;
  }

  get closed(): boolean {
    return this.closedFlag;
  }

  /**
   * 追加一帧立体声。`left`/`right` 长度不等时短侧补零（与 wavUtil 同口径）。
   * 返回的 Promise 在该帧（及其后的头部/fsync 检查）完成落盘后 resolve。
   * 关闭后调用 → 立即 reject WavSinkError('closed')。
   */
  appendStereoFrame(left: Int16Array, right: Int16Array): Promise<void> {
    if (this.closing || this.closedFlag) {
      return Promise.reject(new WavSinkError('closed', 'WAV 已关闭，不能再追加'));
    }
    const interleaved = interleaveStereo(left, right);
    const bytes = samplesToInt16Le(interleaved);
    const frames = Math.max(left.length, right.length);
    return this.enqueue(async () => {
      if (this.closedFlag) throw new WavSinkError('closed', 'WAV 已关闭，不能再追加');
      const at = HEADER_BYTES + this.dataBytes;
      try {
        await this.writeFully(bytes, at);
      } catch (err) {
        throw new WavSinkError('write-failed', `写入 PCM 失败（offset=${at}）`, { cause: err });
      }
      this.dataBytes += bytes.length;
      this.frames += frames;
      const now = this.now();
      if (this.headerRewriteIntervalMs > 0 && now - this.lastHeaderAt >= this.headerRewriteIntervalMs) {
        await this.writeHeader();
        this.lastHeaderAt = now;
      }
      if (this.syncIntervalMs > 0 && now - this.lastSyncAt >= this.syncIntervalMs) {
        try {
          await this.file.sync();
        } catch (err) {
          throw new WavSinkError('write-failed', 'fsync 失败', { cause: err });
        }
        this.lastSyncAt = now;
      }
    });
  }

  /** 回写最终头并 fsync（文件保持打开）。关闭后调用 → reject。 */
  flush(): Promise<void> {
    if (this.closing || this.closedFlag) {
      return Promise.reject(new WavSinkError('closed', 'WAV 已关闭，不能 flush'));
    }
    return this.enqueue(async () => {
      await this.writeHeader();
      try {
        await this.file.sync();
      } catch (err) {
        throw new WavSinkError('write-failed', 'fsync 失败', { cause: err });
      }
      this.lastSyncAt = this.now();
    });
  }

  /**
   * 收尾：回写最终头 → fsync → close。**幂等**：重复调用返回同一个 Promise，
   * 句柄只结算一次。头写/同步失败不阻止关闭（尽力关句柄，再抛首个错误）。
   *
   * `options.removeIfEmpty`：本会话从未写入任何样本时，关闭句柄后删除文件，
   * **不写空头**（P2-9：空闲停止不应留下一个"合法但为空"的 WAV）。
   */
  close(options?: WavCloseOptions): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    const removeIfEmpty = options?.removeIfEmpty === true && this.dataBytes === 0;
    this.closePromise = this.enqueue(async () => {
      let failure: unknown = null;
      if (!removeIfEmpty) {
        try {
          await this.writeHeader();
        } catch (err) {
          failure = err;
        }
        try {
          await this.file.sync();
        } catch (err) {
          failure ??= err;
        }
      }
      try {
        await this.file.close();
      } catch (err) {
        failure ??= err;
      }
      if (removeIfEmpty) {
        try {
          await this.file.remove?.();
        } catch (err) {
          failure ??= err;
        }
      }
      this.closedFlag = true;
      if (failure) {
        throw new WavSinkError('write-failed', removeIfEmpty ? '删除空 WAV 失败' : '关闭 WAV 时收尾失败', {
          cause: failure,
        });
      }
    });
    return this.closePromise;
  }

  /**
   * 循环写满整个 buffer（P2-6）。`writeAt` 可能短写（设备/文件系统分片）；
   * 任一轮返回 0 或非法值即判失败并抛 WavSinkError，绝不静默丢弃数据。
   */
  private async writeFully(buffer: Buffer, offset: number): Promise<void> {
    let written = 0;
    while (written < buffer.length) {
      const chunk = written === 0 ? buffer : buffer.subarray(written);
      const count = await this.file.writeAt(chunk, offset + written);
      if (!Number.isInteger(count) || count <= 0) {
        throw new WavSinkError('write-failed', `WAV 写入无进展（offset=${offset + written}）`);
      }
      written += Math.min(count, chunk.length);
    }
  }

  private writeHeader(): Promise<void> {
    return this.writeFully(buildWavHeader(this.dataBytes, this.sampleRate, this.channels), 0).catch((err: unknown) => {
      throw new WavSinkError('write-failed', '回写 WAV 头失败', { cause: err });
    });
  }

  /** 串行化：前一个任务失败不影响后续任务执行（错误只回传给各自的调用方） */
  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const run = this.tail.then(op, op);
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}