/**
 * pcm：EC20 音频桥的纯 PCM 助手（零 IO、零设备依赖）。
 *
 * 口径：
 *  - 采样一律 **16-bit 有符号小端、单声道**（decibri dtype='int16'、channels=1）；
 *  - 立体声录音固定 **L=我方（宿主 PC 麦克风）/ R=对方（EC20 麦克风）**；
 *  - 生产优先让四路流都以 **8 kHz 原生**打开（EC20 电话通路的原生速率）；
 *    `resampleLinear` 只是在设备拒绝 8k、只能以 48k 等原生率打开时的**安全网**，
 *    不是常规路径（重采样会引入两端点独立的边界误差）。
 *
 * 交织/抽取等通用实现与 `callAudio/wavUtil.ts` 保持单一出处：这里只做转发，
 * 不复制一份算法（同规则两处实现必然漂移，见 CLAUDE.md「一件事只允许一个出处」）。
 */
import { interleaveStereo as interleaveStereoImpl, resample } from '../callAudio/wavUtil.js';

/** 一帧立体声（左右等长；flush 时短侧补零） */
export interface StereoPair {
  left: Int16Array;
  right: Int16Array;
}

/**
 * 16-bit LE 字节 → 样本。**奇数字节尾部半个样本被丢弃**（调用方用
 * `MonoChunker` 跨 chunk 保留，避免真正丢样本）。
 * 用 DataView 逐样本读而不是 `Int16Array` 视图：Buffer 的 byteOffset
 * 不保证 2 字节对齐，直接建视图会抛 RangeError。
 */
export function int16LeToSamples(data: Uint8Array): Int16Array {
  const count = data.byteLength >> 1;
  const out = new Int16Array(count);
  if (count === 0) return out;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let i = 0; i < count; i++) out[i] = view.getInt16(i * 2, true);
  return out;
}

/** 样本 → 16-bit LE 字节（逐样本写，不依赖内存对齐） */
export function samplesToInt16Le(samples: Int16Array): Buffer {
  const out = Buffer.allocUnsafe(samples.length * 2);
  for (let i = 0; i < samples.length; i++) out.writeInt16LE(samples[i], i * 2);
  return out;
}

/**
 * 两路单声道按帧交织为立体声（L 在前 R 在后）。
 * 长度不等时**较短一路尾部补零**（与 wavUtil.interleaveStereo 同一实现）。
 */
export function interleaveStereo(left: Int16Array, right: Int16Array): Int16Array {
  return interleaveStereoImpl(left, right);
}

/** 交织样本 → 左右两路；尾部不完整帧（奇数个样本）丢弃 */
export function deinterleaveStereo(interleaved: Int16Array): StereoPair {
  const frames = Math.floor(interleaved.length / 2);
  const left = new Int16Array(frames);
  const right = new Int16Array(frames);
  for (let i = 0; i < frames; i++) {
    left[i] = interleaved[i * 2];
    right[i] = interleaved[i * 2 + 1];
  }
  return { left, right };
}

/** 按固定帧长切分；最后一帧可短于 frameSamples（不补零、不丢样本） */
export function chunkFrames(samples: Int16Array, frameSamples: number): Int16Array[] {
  if (!Number.isInteger(frameSamples) || frameSamples < 1) {
    throw new RangeError(`frameSamples 必须是正整数，实际 ${frameSamples}`);
  }
  const out: Int16Array[] = [];
  for (let at = 0; at < samples.length; at += frameSamples) {
    out.push(samples.slice(at, Math.min(at + frameSamples, samples.length)));
  }
  return out;
}

/**
 * 线性重采样（安全网）。整数倍降采样按整倍抽取；升采样线性插值。
 * 实现在 `wavUtil.resample`（单一出处），本函数只固定调用口径。
 */
export function resampleLinear(samples: Int16Array, srcRate: number, dstRate: number): Int16Array {
  return resample(samples, srcRate, dstRate);
}

/**
 * 字节流分帧器：设备回调的 chunk 边界与帧边界无关（甚至可能落在半个样本上），
 * 这里跨 chunk 拼出固定 `frameSamples` 的整帧，奇数字节残留到下一次。
 */
export class MonoChunker {
  private pending: Buffer = Buffer.alloc(0);

  constructor(private readonly frameSamples: number) {
    if (!Number.isInteger(frameSamples) || frameSamples < 1) {
      throw new RangeError(`frameSamples 必须是正整数，实际 ${frameSamples}`);
    }
  }

  /** 已缓冲但还不足一帧的完整样本数（半个样本不计） */
  get pendingSamples(): number {
    return this.pending.byteLength >> 1;
  }

  push(data: Uint8Array): Int16Array[] {
    const merged = this.pending.length
      ? Buffer.concat([this.pending, Buffer.from(data.buffer, data.byteOffset, data.byteLength)])
      : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const frames: Int16Array[] = [];
    let offset = 0;
    while (merged.byteLength - offset >= this.frameSamples * 2) {
      frames.push(int16LeToSamples(merged.subarray(offset, offset + this.frameSamples * 2)));
      offset += this.frameSamples * 2;
    }
    // 尾部可能是 0/1 个字节（半个样本）或不足一帧的整样本：原样保留
    this.pending = Buffer.from(merged.subarray(offset));
    return frames;
  }

  /** 吐出不足一帧的尾部（至少 1 个完整样本）；半个样本被丢弃 */
  flush(): Int16Array[] {
    const tail = this.pending;
    this.pending = Buffer.alloc(0);
    return tail.byteLength >= 2 ? [int16LeToSamples(tail)] : [];
  }
}

/**
 * 立体声对齐器：两侧独立到达，凑齐 `frameSamples` 才出帧。
 * `flush` 把两侧余量补齐成一帧（短侧补零）；**单侧悬空不产帧**，
 * 避免在对方一路完全失联时凭空写出「对方有声音但全是零」的假数据。
 */
export class StereoFramer {
  private left: Int16Array = new Int16Array(0);
  private right: Int16Array = new Int16Array(0);

  constructor(private readonly frameSamples: number) {
    if (!Number.isInteger(frameSamples) || frameSamples < 1) {
      throw new RangeError(`frameSamples 必须是正整数，实际 ${frameSamples}`);
    }
  }

  get pending(): { left: number; right: number } {
    return { left: this.left.length, right: this.right.length };
  }

  pushLeft(samples: Int16Array): StereoPair[] {
    this.left = concatSamples(this.left, samples);
    return this.drain();
  }

  pushRight(samples: Int16Array): StereoPair[] {
    this.right = concatSamples(this.right, samples);
    return this.drain();
  }

  flush(): StereoPair[] {
    const frames: StereoPair[] = [];
    if (this.left.length > 0 && this.right.length > 0) {
      const n = Math.max(this.left.length, this.right.length);
      frames.push({
        left: padTo(this.left, n),
        right: padTo(this.right, n),
      });
    }
    this.left = new Int16Array(0);
    this.right = new Int16Array(0);
    return frames;
  }

  private drain(): StereoPair[] {
    const frames: StereoPair[] = [];
    while (this.left.length >= this.frameSamples && this.right.length >= this.frameSamples) {
      frames.push({
        left: this.left.slice(0, this.frameSamples),
        right: this.right.slice(0, this.frameSamples),
      });
      this.left = this.left.slice(this.frameSamples);
      this.right = this.right.slice(this.frameSamples);
    }
    return frames;
  }
}

function concatSamples(a: Int16Array, b: Int16Array): Int16Array {
  if (a.length === 0) return b.slice();
  if (b.length === 0) return a;
  const out = new Int16Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function padTo(samples: Int16Array, length: number): Int16Array {
  if (samples.length === length) return samples;
  const out = new Int16Array(length);
  out.set(samples, 0);
  return out;
}