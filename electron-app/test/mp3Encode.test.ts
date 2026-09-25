/**
 * MP3 编码器单测（D8-0「点『重新转写』整程序假死」修复的钉）。
 *
 * 根因取证件（真实主档实测，见卡内报告）：lamejs 是同步 CPU 密集实现，1545s 主档
 * 连续占住主进程 event loop 53.8s / 460s 主档 15.1s，编码期间 20ms 心跳 0 次、
 * `setImmediate` 0 轮 ⇒ 所有 IPC 停摆 = 用户看到的"假死"。本文件的钉：
 *  - 每个编码块之间**必有让出点**（计数钉，块数−1）；
 *  - 默认让出实现是**宏任务**（自续 `setImmediate` 能在编码期间推进）——微任务实现
 *    （`Promise.resolve`）不交回 event loop，照样停摆，必须拦在钉上；
 *  - 让出粒度归一：非法值钳到 1，**不存在"误传 0 就退回同步阻塞"的口子**；
 *  - 产物字节不因异步化改变（sha256 定值钉，取自改前的同步实现）。
 */
import { describe, it, expect } from 'vitest';
import {
  MP3_BLOCK_SAMPLES,
  MP3_YIELD_EVERY_BLOCKS,
  defaultMp3Kbps,
  encodeMp3FromPcm,
  normalizeYieldEveryBlocks,
  yieldToEventLoop,
} from '../src/callAudio/mp3Encode.js';

/** 造 frames 帧确定性 PCM（有真实能量，不是静音）：L=300Hz 正弦，R=半幅（2 声道时） */
function pcmOf(frames: number, channels = 1): Int16Array {
  const s = new Int16Array(frames * channels);
  for (let i = 0; i < frames; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * 300 * i) / 16000) * 6000);
    for (let c = 0; c < channels; c++) s[i * channels + c] = c === 0 ? v : Math.round(v / 2);
  }
  return s;
}

/** 编码块数（与实现同基准常量，不手抄 1152） */
const blocksOf = (frames: number): number => Math.ceil(frames / MP3_BLOCK_SAMPLES);

describe('让出粒度归一（纯函数）', () => {
  it.each([
    ['缺省 = 每块', undefined, MP3_YIELD_EVERY_BLOCKS],
    ['正整数原样', 5, 5],
    ['小数向下截断', 2.7, 2],
    ['0 钳到 1（不得成为"关掉让出"的口子）', 0, 1],
    ['负数钳到 1', -3, 1],
    ['NaN 钳到 1', Number.NaN, 1],
    ['Infinity 钳到 1', Number.POSITIVE_INFINITY, 1],
  ])('%s', (_label, input, expected) => {
    expect(normalizeYieldEveryBlocks(input as number | undefined)).toBe(expected);
  });
});

describe('默认码率（lamejs kbps = 总码率）', () => {
  it.each([
    ['立体声 48（≈24/声道）', 2, 48],
    ['单声道 24', 1, 24],
  ])('%s', (_label, channels, expected) => {
    expect(defaultMp3Kbps(channels as number)).toBe(expected);
  });
});

describe('片间让出（D8-0 核心钉：同步实现下让出计数恒为 0）', () => {
  it.each([
    ['单块：无片间，零让出', 1000, 1, 1, 0],
    ['正好两块：让出 1 次', 2 * MP3_BLOCK_SAMPLES, 1, 1, 1],
    ['1s/16k 单声道 = 14 块：让出 13 次', 16000, 1, 1, 13],
    ['粒度 5 块：14 块 ⇒ 让出 2 次', 16000, 1, 5, 2],
    ['粒度 2.7 ⇒ 截断 2：14 块 ⇒ 让出 6 次', 16000, 1, 2.7, 6],
    ['粒度 0 被钳到 1：仍是 13 次（不是 0）', 16000, 1, 0, 13],
    ['立体声同规律', 16000, 2, 1, 13],
  ])('%s', async (_label, frames, channels, every, expectedYields) => {
    let yields = 0;
    const mp3 = await encodeMp3FromPcm({
      channels: channels as number,
      sampleRate: 16000,
      samples: pcmOf(frames as number, channels as number),
      yieldEveryBlocks: every as number,
      yieldFn: async () => {
        yields += 1;
      },
    });
    expect(yields).toBe(expectedYields);
    expect(yields).toBe(Math.floor((blocksOf(frames as number) - 1) / normalizeYieldEveryBlocks(every as number)));
    expect(mp3.length).toBeGreaterThan(0);
  });

  it('默认让出实现是宏任务：编码期间自续 setImmediate 能持续推进（微任务实现会挂在这条钉上）', async () => {
    const frames = 16000;
    const blocks = blocksOf(frames);
    let spins = 0;
    let alive = true;
    const spin = (): void => {
      if (!alive) return;
      spins += 1;
      setImmediate(spin);
    };
    setImmediate(spin);
    try {
      await encodeMp3FromPcm({ channels: 1, sampleRate: 16000, samples: pcmOf(frames, 1) });
    } finally {
      alive = false;
    }
    // 改前的同步实现这里恒为 0（真机取证：编码期间 setImmediate 0 轮）；
    // 每个块边界让出一次 ⇒ 自续宏任务至少推进「块数−1」次
    expect(spins).toBeGreaterThanOrEqual(blocks - 1);
  });

  it('yieldToEventLoop 是真让出：让出前已入队的宏任务必须先跑（微任务实现不可能满足）', async () => {
    let ran = false;
    // 先入队证人宏任务：只有"让出交回 event loop"才轮得到它；
    // `Promise.resolve()` 之类的微任务实现会在同一个 turn 里恢复，证人永远没机会跑
    setImmediate(() => {
      ran = true;
    });
    await yieldToEventLoop();
    expect(ran).toBe(true);
  });
});

describe('产物字节不因异步化改变（sha256 定值取自改前的同步实现）', () => {
  it.each([
    ['单声道 1s', 1, 3240, '21e81c8c520b5dd9313d4c527250f5c3058224a23eadf9173612b0b243861b30'],
    ['立体声 1s', 2, 6480, '51725273d3139965455a7250dc7bb5ffdcd9872eb50942b7a23c2a647111e061'],
  ])('%s：长度与 sha256 逐字节一致', async (_label, channels, expectedLen, expectedSha) => {
    const { createHash } = await import('node:crypto');
    const mp3 = await encodeMp3FromPcm({
      channels: channels as number,
      sampleRate: 16000,
      samples: pcmOf(16000, channels as number),
    });
    expect(mp3.length).toBe(expectedLen);
    expect(createHash('sha256').update(mp3).digest('hex')).toBe(expectedSha);
    // MPEG 帧同步头（0xFF 后三位为 1）：产物仍是可解码 MP3 而非空壳
    expect(mp3[0]).toBe(0xff);
    expect(mp3[1] & 0xe0).toBe(0xe0);
  });
});

describe('声道门禁', () => {
  it('非 1/2 声道直接拒绝（拒绝语义与改前一致，只是变成 rejected Promise）', async () => {
    await expect(
      encodeMp3FromPcm({ channels: 3, sampleRate: 16000, samples: pcmOf(1600, 3) }),
    ).rejects.toThrow('MP3 仅支持 1/2 声道');
  });
});