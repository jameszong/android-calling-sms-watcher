/**
 * 通话录音 → MP3（纯 JS 编码，@breezystack/lamejs，无 node-gyp，符合架构宪法②）。
 *
 * 为什么：豆包录音文件识别支持 mp3 容器；16k 语音在 24kbps/声道下体积仅为 PCM 的约 5%
 * （实测：106s 立体声 6.6MB→311KB），使得几乎所有通话都能「一通一个 submit 任务」，
 * 从根上消除分片并发问题。
 *
 * 注意：lamejs 为 **LGPL-3.0**——动态链接（npm 依赖）允许专有/闭源分发，
 * 但必须随附许可证声明与可获取源码的途径，打包时在 about/许可证页列出。
 *
 * ## 协作让出（D8-0，2026-09-24 用户真机报障「点『重新转写』程序假死」）
 *
 * lamejs 是**同步 CPU 密集**实现（实测吞吐 ≈28–31x 实时）：编码 1545s 主档要连续占用
 * 调用线程约 54s（460s 主档 ≈15s），而这条路径跑在**主进程**（`asrQueue` 的豆包分支）——
 * 同步跑法期间所有 IPC / 定时器 / 窗口消息一律停摆，用户看到的就是整程序"假死"
 * （实测取证：编码期间 20ms 心跳 0 次、`setImmediate` 0 轮）。
 *
 * 因此本函数 **async，且在每个编码块之间 await 一次真让出**：单块（1152 采样）实测
 * ~5.2ms@16k 立体声，按块让出即可把最长连续占用压进一帧预算内（`yieldEveryBlocks` 可调）。
 * 让出实现必须是**宏任务**（`setImmediate`）：`await Promise.resolve()` 之类的微任务
 * 不把控制权交回 event loop，主进程照样停摆（`test/mp3Encode.test.ts` 有钉）。
 * 产物字节与旧同步实现逐字节一致（同一块序、同一 `encodeBuffer` 调用序）。
 */
import { Mp3Encoder } from '@breezystack/lamejs';

/** MPEG 每帧采样数（1152）：块大小与让出粒度的共同基准 */
export const MP3_BLOCK_SAMPLES = 1152;

/** 默认让出粒度：每个编码块让出一次（单块实测 ~5.2ms@16k 立体声，最细可得粒度） */
export const MP3_YIELD_EVERY_BLOCKS = 1;

export interface Mp3EncodeOptions {
  channels: number;
  sampleRate: number;
  /** 交织 PCM（与 WavInfo.data 同布局） */
  samples: Int16Array;
  /** 每声道码率 kbps，默认 24（电话语音足够清晰） */
  kbps?: number;
  /** 每多少个编码块让出一次（默认 1；<1 或非整数一律钳到 1，**没有"关掉让出"的口子**） */
  yieldEveryBlocks?: number;
  /** 让出实现（默认 `yieldToEventLoop`）；单测注入计数假实现即可钉「片间必有让出点」 */
  yieldFn?: () => Promise<void>;
}

/**
 * 把连续 CPU 切成可呼吸的小段：让出一次 event loop（`setImmediate` 是宏任务，
 * 主进程能在两次让出之间处理 IPC 与定时器）。
 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * 默认码率（lamejs 的 kbps = **总码率**：立体声时两声道合计，非每声道）：
 * 立体声 48kbps（≈24/声道，语音可懂）、单声道 24kbps。
 * MPEG2/16kHz 每帧 576 采样/声道。
 */
export function defaultMp3Kbps(channels: number): number {
  return channels === 2 ? 48 : 24;
}

/** 让出粒度归一（纯函数，表驱动可测）：非法值一律钳到 1 ⇒ 不存在误传 0 就退回同步阻塞 */
export function normalizeYieldEveryBlocks(n: number | undefined): number {
  const v = Math.trunc(n ?? MP3_YIELD_EVERY_BLOCKS);
  return Number.isFinite(v) && v >= 1 ? v : 1;
}

/**
 * 编码 MP3。输入为解码后的交织 PCM（立体声 L/R 帧交织）。
 * 片间让出见文件头「协作让出」；调用方**必须 await**（否则又回到同步阻塞的老路）。
 */
export async function encodeMp3FromPcm(input: Mp3EncodeOptions): Promise<Buffer> {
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
  const every = normalizeYieldEveryBlocks(input.yieldEveryBlocks);
  const yieldNow = input.yieldFn ?? yieldToEventLoop;
  let block = 0;
  for (let i = 0; i < frameCount; i += MP3_BLOCK_SAMPLES) {
    const l = left.subarray(i, i + MP3_BLOCK_SAMPLES);
    const out = right
      ? enc.encodeBuffer(l, right.subarray(i, i + MP3_BLOCK_SAMPLES))
      : enc.encodeBuffer(l);
    if (out.length) chunks.push(out);
    block += 1;
    // 片间让出（最后一块之后不再空出一跳）：主进程 event loop 在每个块边界都能呼吸
    if (block % every === 0 && i + MP3_BLOCK_SAMPLES < frameCount) await yieldNow();
  }
  const end = enc.flush();
  if (end.length) chunks.push(end);
  // lamejs 返回的是 Int8Array（Buffer.concat 只收 Uint8Array，直接传会 TypeError）；
  // 用视图包裹免掉一次全量拷贝：concat 会在本语句内立刻把字节复制进结果 Buffer，
  // 因此不依赖 lamejs 每次是否返回新缓冲区。
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
}
