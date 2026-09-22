/**
 * 通话录音 → MP3（纯 JS 编码，@breezystack/lamejs，无 node-gyp，符合架构宪法②）。
 *
 * 为什么：豆包录音文件识别支持 mp3 容器；16k 语音在 24kbps/声道下体积仅为 PCM 的约 5%
 * （实测：106s 立体声 6.6MB→311KB），使得几乎所有通话都能「一通一个 submit 任务」，
 * 从根上消除分片并发问题。
 *
 * 注意：lamejs 为 **LGPL-3.0**——动态链接（npm 依赖）允许专有/闭源分发，
 * 但必须随附许可证声明与可获取源码的途径，打包时在 about/许可证页列出。
 */
import { Mp3Encoder } from '@breezystack/lamejs';

export interface Mp3EncodeOptions {
  channels: number;
  sampleRate: number;
  /** 交织 PCM（与 WavInfo.data 同布局） */
  samples: Int16Array;
  /** 每声道码率 kbps，默认 24（电话语音足够清晰） */
  kbps?: number;
}

/**
 * 编码 MP3。输入为解码后的交织 PCM（立体声 L/R 帧交织）。
 */
/**
 * 默认码率（lamejs 的 kbps = **总码率**：立体声时两声道合计，非每声道）：
 * 立体声 48kbps（≈24/声道，语音可懂）、单声道 24kbps。
 * MPEG2/16kHz 每帧 576 采样/声道。
 */
export function defaultMp3Kbps(channels: number): number {
  return channels === 2 ? 48 : 24;
}

export function encodeMp3FromPcm(input: Mp3EncodeOptions): Buffer {
  const { channels, sampleRate, samples } = input;
  const kbps = input.kbps ?? defaultMp3Kbps(channels);
  if (channels !== 1 && channels !== 2) throw new Error('MP3 仅支持 1/2 声道');
  // 构造器严格 3 参数：多传会触发「not specified」降级（1ch/44.1k/128k）
  const enc = new Mp3Encoder(channels, sampleRate, kbps);
  const frameCount = Math.floor(samples.length / channels);
  const left = new Int16Array(frameCount);
  const right = channels === 2 ? new Int16Array(frameCount) : null;
  for (let i = 0; i < frameCount; i++) {
    left[i] = samples[i * channels];
    if (right) right[i] = samples[i * channels + 1];
  }
  const chunks: Uint8Array[] = [];
  const blockSize = 1152;
  for (let i = 0; i < frameCount; i += blockSize) {
    const l = left.subarray(i, i + blockSize);
    const out = right
      ? enc.encodeBuffer(l, right.subarray(i, i + blockSize))
      : enc.encodeBuffer(l);
    if (out.length) chunks.push(out);
  }
  const end = enc.flush();
  if (end.length) chunks.push(end);
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}
