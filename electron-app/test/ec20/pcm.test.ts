/**
 * pcm 单测：16bit LE mono 转换、立体声交织/解交织、帧切分、48k↔8k 线性重采样、
 * 字节流分帧器 MonoChunker 与 L/R 对齐器 StereoFramer。
 *
 * 全部是精确样本向量（不用容差），含奇数字节/奇数长度边界帧。
 * 生产优先 8k 原生；重采样只是设备不支持 8k 时的安全网（见 pcm.ts JSDoc）。
 */
import { describe, it, expect } from 'vitest';
import {
  int16LeToSamples,
  samplesToInt16Le,
  interleaveStereo,
  deinterleaveStereo,
  chunkFrames,
  resampleLinear,
  MonoChunker,
  StereoFramer,
} from '../../src/ec20/pcm.js';

describe('int16LeToSamples / samplesToInt16Le', () => {
  it('小端解码：1, -1, 300', () => {
    const bytes = Buffer.from([0x01, 0x00, 0xff, 0xff, 0x2c, 0x01]);
    expect(Array.from(int16LeToSamples(bytes))).toEqual([1, -1, 300]);
  });

  it('奇数字节：尾部半个样本被丢弃（5 字节 → 2 样本）', () => {
    const bytes = Buffer.from([0x01, 0x00, 0xff, 0xff, 0x2c]);
    expect(Array.from(int16LeToSamples(bytes))).toEqual([1, -1]);
  });

  it('空输入 → 空数组', () => {
    expect(int16LeToSamples(Buffer.alloc(0)).length).toBe(0);
  });

  it('编码与解码互为逆运算，字节精确', () => {
    const samples = Int16Array.from([0, 1, -1, 32767, -32768]);
    const bytes = samplesToInt16Le(samples);
    expect(bytes).toEqual(
      Buffer.from([0x00, 0x00, 0x01, 0x00, 0xff, 0xff, 0xff, 0x7f, 0x00, 0x80]),
    );
    expect(Array.from(int16LeToSamples(bytes))).toEqual([0, 1, -1, 32767, -32768]);
  });

  it('Buffer 奇数字节偏移也能解码（不要求 2 字节对齐）', () => {
    const raw = Buffer.from([0xaa, 0x01, 0x00, 0xff, 0xff]);
    const view = raw.subarray(1);
    expect(Array.from(int16LeToSamples(view))).toEqual([1, -1]);
  });
});

describe('interleaveStereo / deinterleaveStereo', () => {
  it('等长 L/R 精确交织：L 在前 R 在后', () => {
    const out = interleaveStereo(Int16Array.from([1, 2, 3]), Int16Array.from([-1, -2, -3]));
    expect(Array.from(out)).toEqual([1, -1, 2, -2, 3, -3]);
  });

  it('长度不等：短的一侧尾部补零（奇数长度）', () => {
    const out = interleaveStereo(Int16Array.from([1, 2, 3]), Int16Array.from([-1]));
    expect(Array.from(out)).toEqual([1, -1, 2, 0, 3, 0]);
  });

  it('解交织：丢弃尾部不完整帧', () => {
    const { left, right } = deinterleaveStereo(Int16Array.from([1, -1, 2, -2, 3]));
    expect(Array.from(left)).toEqual([1, 2]);
    expect(Array.from(right)).toEqual([-1, -2]);
  });

  it('交织→解交织往返（等长）', () => {
    const left = Int16Array.from([7, 8, 9, 10]);
    const right = Int16Array.from([-7, -8, -9, -10]);
    const back = deinterleaveStereo(interleaveStereo(left, right));
    expect(Array.from(back.left)).toEqual(Array.from(left));
    expect(Array.from(back.right)).toEqual(Array.from(right));
  });
});

describe('chunkFrames', () => {
  it('1000 样本按 320 切：320/320/320/40', () => {
    const samples = Int16Array.from({ length: 1000 }, (_, i) => i);
    const frames = chunkFrames(samples, 320);
    expect(frames.map((f) => f.length)).toEqual([320, 320, 320, 40]);
    expect(frames[0][0]).toBe(0);
    expect(frames[2][319]).toBe(959);
    expect(frames[3][39]).toBe(999);
  });

  it('恰好整除时无空尾帧', () => {
    const frames = chunkFrames(Int16Array.from({ length: 640 }, (_, i) => i), 320);
    expect(frames.length).toBe(2);
  });

  it('空输入 → 无帧', () => {
    expect(chunkFrames(new Int16Array(0), 320)).toEqual([]);
  });
});

describe('resampleLinear（安全网：48000 ↔ 8000）', () => {
  it('48k→8k 整数抽取：每 6 个样本取 1 个', () => {
    const input = Int16Array.from({ length: 48 }, (_, i) => i * 10);
    const out = resampleLinear(input, 48000, 8000);
    expect(out.length).toBe(8);
    expect(Array.from(out)).toEqual([0, 60, 120, 180, 240, 300, 360, 420]);
  });

  it('8k→48k 线性插值：精确向量（含尾部平移保持）', () => {
    const out = resampleLinear(Int16Array.from([0, 60]), 8000, 48000);
    expect(Array.from(out)).toEqual([0, 10, 20, 30, 40, 50, 60, 60, 60, 60, 60, 60]);
  });

  it('同采样率原样返回', () => {
    const input = Int16Array.from([1, 2, 3]);
    expect(resampleLinear(input, 8000, 8000)).toBe(input);
  });
});

describe('MonoChunker（字节流 → 固定帧）', () => {
  it('跨 chunk 拼帧：6 字节 + 10 字节 = 8 样本 = 2 帧（帧长 4）', () => {
    const c = new MonoChunker(4);
    expect(c.push(Buffer.from([0, 0, 1, 0, 2, 0]))).toEqual([]);
    const frames = c.push(
      Buffer.from([3, 0, 4, 0, 5, 0, 6, 0, 7, 0]),
    );
    expect(frames.map((f) => Array.from(f))).toEqual([
      [0, 1, 2, 3],
      [4, 5, 6, 7],
    ]);
    expect(c.flush()).toEqual([]);
  });

  it('奇数字节跨 chunk 保留半个样本，补齐后成帧', () => {
    const c = new MonoChunker(2);
    // 4 样本 + 1 个游离字节 → 只出 2 帧，剩 1 字节
    const first = c.push(Buffer.from([0, 0, 1, 0, 2, 0, 3, 0, 0x2c]));
    expect(first.map((f) => Array.from(f))).toEqual([
      [0, 1],
      [2, 3],
    ]);
    expect(c.pendingSamples).toBe(0);
    // 尾字节 0x2c 是半个样本；补 0x01 成 300，再接 6 → 一帧 [300, 6]
    const second = c.push(Buffer.from([0x01, 0x06, 0x00]));
    expect(second.map((f) => Array.from(f))).toEqual([[300, 6]]);
  });

  it('flush 吐出不足一帧的尾部（奇数样本）', () => {
    const c = new MonoChunker(4);
    c.push(Buffer.from([0, 0, 1, 0, 2, 0]));
    expect(c.flush().map((f) => Array.from(f))).toEqual([[0, 1, 2]]);
  });

  it('空流 flush → 空', () => {
    expect(new MonoChunker(4).flush()).toEqual([]);
  });
});

describe('StereoFramer（L/R 对齐 + flush 补零）', () => {
  it('两侧都有数据才出帧，帧长固定', () => {
    const f = new StereoFramer(4);
    expect(f.pushLeft(Int16Array.from([1, 2, 3, 4, 5, 6]))).toEqual([]);
    const frames = f.pushRight(Int16Array.from([11, 12, 13, 14, 15, 16]));
    expect(frames.map((x) => [Array.from(x.left), Array.from(x.right)])).toEqual([
      [[1, 2, 3, 4], [11, 12, 13, 14]],
    ]);
    expect(f.pending).toEqual({ left: 2, right: 2 });
  });

  it('flush 把剩余两侧补齐成一帧', () => {
    const f = new StereoFramer(4);
    f.pushLeft(Int16Array.from([1, 2, 3, 4, 5, 6]));
    f.pushRight(Int16Array.from([11, 12, 13, 14, 15, 16]));
    const tail = f.flush();
    expect(tail.map((x) => [Array.from(x.left), Array.from(x.right)])).toEqual([
      [[5, 6], [15, 16]],
    ]);
    expect(f.pending).toEqual({ left: 0, right: 0 });
  });

  it('失衡 flush：短的一侧补零到长的一侧长度', () => {
    const f = new StereoFramer(4);
    f.pushLeft(Int16Array.from([1, 2, 3]));
    f.pushRight(Int16Array.from([11]));
    const tail = f.flush();
    expect(tail.length).toBe(1);
    expect(Array.from(tail[0].left)).toEqual([1, 2, 3]);
    expect(Array.from(tail[0].right)).toEqual([11, 0, 0]);
    expect(tail[0].left.length).toBe(tail[0].right.length);
  });

  it('单侧完全没有数据时 flush 不产假帧', () => {
    const f = new StereoFramer(4);
    f.pushLeft(Int16Array.from([1, 2, 3]));
    expect(f.flush()).toEqual([]);
  });
});