/**
 * M2（2026-11-13）mp3Util 表驱动单测：零 IO 纯函数的帧遍历/时长/按帧边界切分。
 * 全部用**合成帧**（禁真实号码/音频夹具，miuiRecorder.test 同纪律）：
 *  - 合成 CBR/VBR/pad/ID3v2/ID3v1/末尾残帧/前导噪声；
 *  - 切片不变式：片间拼接=原字节（零丢零重）、非首片必始于合法帧头（不跨帧）、
 *    每片完整帧时长 ≤maxSec（单帧超限的独占一片除外）、时长账与 probeMp3 同口径；
 *  - probeMp3 与 M1 冻结语义：数值逐一等价（收编为转发后行为零改动）；
 *  - 单源守卫：probeMp3 对象同一（miuiRecorder 转发≠复制）+ miuiRecorder 无第二份帧长表。
 */
import { describe, expect, it } from 'vitest';
import {
  probeMp3,
  readMp3FrameHeader,
  splitMp3ByDuration,
  splitMp3ByDurationDetailed,
  walkMp3Frames,
} from '../../src/callAudio/mp3Util';
import { probeMp3 as probeMp3ViaRecorder } from '../../src/callAudio/miuiRecorder';

/* ==================== 合成帧夹具（与 miuiRecorder.test 同族构造） ==================== */

/** MPEG1 LayerIII 帧（b1=0xFB 无 CRC）；mono b3=0xC4（mode=11） */
function mpeg1Frame(frameLen: number, b2: number, b3 = 0xc4): Buffer {
  const f = Buffer.alloc(frameLen, 0);
  f[0] = 0xff;
  f[1] = 0xfb;
  f[2] = b2;
  f[3] = b3;
  return f;
}
/** 32kbps@48kHz：帧长 floor(144*32000/48000)=96，帧时长 0.024s */
const B2_32K_48K = 0x14;
/** 40kbps@48kHz：120B（VBR 混帧用） */
const B2_40K_48K = 0x24;
const FRAME_SEC_32K_48K = 1152 / 48000; // 0.024

function cbrFile(n: number, frame: () => Buffer = () => mpeg1Frame(96, B2_32K_48K)): Buffer {
  const parts: Buffer[] = [];
  for (let i = 0; i < n; i++) parts.push(frame());
  return Buffer.concat(parts);
}

/** ID3v2 头（size=8 ⇒ 总长 18B） */
function id3v2(): Buffer {
  const h = Buffer.alloc(18, 0);
  h[0] = 0x49; h[1] = 0x44; h[2] = 0x33; // 'ID3'
  h[3] = 3; h[4] = 0; h[5] = 0;           // v2.3 无 footer
  h[6] = 0; h[7] = 0; h[8] = 0; h[9] = 8; // synchsafe size=8
  return h;
}
/** ID3v1 尾标（128B，'TAG' 开头） */
function id3v1(): Buffer {
  const t = Buffer.alloc(128, 0x20);
  t[0] = 0x54; t[1] = 0x41; t[2] = 0x47; // 'TAG'
  return t;
}

/* ==================== walkMp3Frames / probeMp3（收编等价） ==================== */

describe('walkMp3Frames 与 probeMp3（M1 冻结语义等价钉）', () => {
  it('CBR 10 帧：frameCount/时长/采样率/码率/声道逐键与 M1 数学一致', () => {
    const buf = cbrFile(10);
    const p = probeMp3(buf)!;
    expect(p).toMatchObject({ sampleRate: 48000, bitrateKbps: 32, channels: 1, frameCount: 10, truncated: false });
    expect(p.durationSec).toBeCloseTo(10 * FRAME_SEC_32K_48K, 6);
    const w = walkMp3Frames(buf);
    expect(w.frames).toHaveLength(10);
    expect(w.frames[0].pos).toBe(0);
    expect(w.frames[1].pos).toBe(96);
  });

  it('垃圾/空/短输入 ⇒ walk 空帧 + probe null；4 字节以下不抛', () => {
    expect(walkMp3Frames(Buffer.alloc(0)).frames).toHaveLength(0);
    expect(probeMp3(Buffer.from([1, 2, 3]))).toBeNull();
    expect(probeMp3(Buffer.alloc(64, 0x01))).toBeNull();
    expect(probeMp3(null)).toBeNull();
    expect(probeMp3(undefined)).toBeNull();
  });

  it('末尾残帧 ⇒ truncated:true 且帧数只计完整帧', () => {
    const buf = Buffer.concat([cbrFile(4), mpeg1Frame(96, B2_32K_48K).subarray(0, 40)]);
    const p = probeMp3(buf)!;
    expect(p.frameCount).toBe(4);
    expect(p.truncated).toBe(true);
  });

  it('ID3v2 前缀与 ID3v1 尾巴不吃进帧账（与 M1 行为一致）', () => {
    const body = cbrFile(6);
    const p = probeMp3(Buffer.concat([id3v2(), body, id3v1()]))!;
    expect(p.frameCount).toBe(6);
    expect(p.durationSec).toBeCloseTo(6 * FRAME_SEC_32K_48K, 6);
  });
});

/* ==================== splitMp3ByDuration ==================== */

describe('splitMp3ByDuration 按帧边界切分（表驱动）', () => {
  /** 全部片拼回必须逐字节 = 原 buffer（零丢零重不变式） */
  const concatIsWhole = (buf: Buffer, slices: Buffer[]) => {
    expect(Buffer.concat(slices).equals(buf)).toBe(true);
  };

  it('空 buffer ⇒ []；垃圾 buffer ⇒ 整段单片透传（不假装切好，时长账记 0）', () => {
    expect(splitMp3ByDuration(Buffer.alloc(0), 10)).toEqual([]);
    const junk = Buffer.alloc(64, 0x01);
    const s = splitMp3ByDurationDetailed(junk, 10);
    expect(s).toHaveLength(1);
    expect(s[0].data.equals(junk)).toBe(true);
    expect(s[0].durationSec).toBe(0);
  });

  it('总时长 ≤ maxSec ⇒ 单片且=整段；恰好整倍边界（浮点累加）不得多切一刀', () => {
    const buf = cbrFile(10); // 0.24s
    expect(splitMp3ByDuration(buf, 1)).toHaveLength(1);
    // maxSec=0.24 恰为总时长：10 帧累加（每帧 0.024 浮点）不得因 1e-16 级漂移产生空尾片
    const exact = splitMp3ByDuration(buf, 10 * FRAME_SEC_32K_48K);
    expect(exact).toHaveLength(1);
    concatIsWhole(buf, exact);
  });

  it('maxSec ≤ 0 / NaN / Infinity ⇒ 整段一片（缺省参防御）', () => {
    const buf = cbrFile(10);
    for (const bad of [0, -1, NaN, Infinity]) {
      const s = splitMp3ByDuration(buf, bad);
      expect(s).toHaveLength(1);
      expect(s[0].equals(buf)).toBe(true);
    }
  });

  it('CBR 100 帧（2.4s）按 1s 切 ⇒ 41/41/18 帧，片间拼接=原字节，非首片始于合法帧头', () => {
    const buf = cbrFile(100);
    const s = splitMp3ByDurationDetailed(buf, 1);
    expect(s).toHaveLength(3);
    expect(s[0].data.length).toBe(41 * 96);
    expect(s[1].data.length).toBe(41 * 96);
    expect(s[2].data.length).toBe(18 * 96);
    expect(s[0].durationSec).toBeCloseTo(41 * FRAME_SEC_32K_48K, 9);
    concatIsWhole(buf, splitMp3ByDuration(buf, 1));
    // 边界都在帧头上：从偏移 41*96 起读得出合法帧头（不跨帧）
    expect(readMp3FrameHeader(buf, 41 * 96)).not.toBeNull();
    expect(readMp3FrameHeader(buf, 82 * 96)).not.toBeNull();
  });

  it('VBR 混帧（96/120B 交替）也逐帧头对齐：每片完整帧时长 ≤maxSec、边界=帧起点', () => {
    const parts: Buffer[] = [];
    for (let i = 0; i < 20; i++) parts.push(mpeg1Frame(i % 2 ? 120 : 96, i % 2 ? B2_40K_48K : B2_32K_48K));
    const buf = Buffer.concat(parts);
    const maxSec = 0.1;
    const s = splitMp3ByDurationDetailed(buf, maxSec);
    let off = 0;
    for (let i = 0; i < s.length; i++) {
      if (i > 0) expect(readMp3FrameHeader(buf, off)).not.toBeNull(); // 本片第一帧合法 ⇒ 未切进帧体
      expect(s[i].durationSec).toBeLessThanOrEqual(maxSec + 1e-9);
      off += s[i].data.length;
    }
    concatIsWhole(buf, s.map((x) => x.data));
  });

  it('单帧时长已超 maxSec ⇒ 每片独占一帧（不跨帧、不死循环、不伪造）', () => {
    const buf = cbrFile(4);
    const s = splitMp3ByDuration(buf, 0.001);
    expect(s).toHaveLength(4);
    for (const piece of s) expect(piece.length).toBe(96);
    concatIsWhole(buf, s);
  });

  it('ID3v2 前缀整体留在第一片；ID3v1 尾巴留在最后一片（残帧同随尾片）', () => {
    const body = cbrFile(6);
    const tail = mpeg1Frame(96, B2_32K_48K).subarray(0, 30); // 末尾残帧
    const buf = Buffer.concat([id3v2(), body, tail, id3v1()]);
    const s = splitMp3ByDuration(buf, 3 * FRAME_SEC_32K_48K); // 每片 3 完整帧 ⇒ 6 帧切两片
    expect(s).toHaveLength(2);
    expect(s[0].subarray(0, 3).toString()).toBe('ID3');
    expect(s[0].length).toBe(18 + 3 * 96);
    // 末片：3 完整帧 + 残帧 + ID3v1 —— 全部字节保留
    expect(s[1].length).toBe(3 * 96 + 30 + 128);
    concatIsWhole(buf, s);
    // 时长账只计完整帧（残帧不计，probeMp3 同口径）
    const d = splitMp3ByDurationDetailed(buf, 3 * FRAME_SEC_32K_48K);
    expect(d[1].durationSec).toBeCloseTo(3 * FRAME_SEC_32K_48K, 9);
  });

  it('前导噪声字节随首片保留，切片只对齐帧边界', () => {
    const junk = Buffer.alloc(10, 0x02);
    const buf = Buffer.concat([junk, cbrFile(6)]);
    expect(probeMp3(buf)!.frameCount).toBe(6); // resync 有效
    const s = splitMp3ByDuration(buf, 3 * FRAME_SEC_32K_48K);
    expect(s).toHaveLength(2);
    expect(s[0].subarray(0, 10).equals(junk)).toBe(true);
    concatIsWhole(buf, s);
  });

  it('时长账守恒：Σ各片完整帧 ≈ probeMp3 总时长（同帧数同口径）', () => {
    const buf = cbrFile(97);
    const total = probeMp3(buf)!.durationSec;
    const sum = splitMp3ByDurationDetailed(buf, 1).reduce((a, x) => a + x.durationSec, 0);
    expect(Math.abs(sum - total)).toBeLessThan(1e-6);
  });

  it('splitMp3ByDuration = detailed 的字节投影（单源双形状）', () => {
    const buf = cbrFile(50);
    expect(splitMp3ByDuration(buf, 0.5)).toEqual(splitMp3ByDurationDetailed(buf, 0.5).map((s) => s.data));
  });
});

/* ==================== 单源守卫 ==================== */

describe('单源守卫（禁止第二份帧长表/复制实现）', () => {
  it('miuiRecorder.probeMp3 就是 mp3Util.probeMp3 本体（转发≠复制）', () => {
    expect(probeMp3ViaRecorder).toBe(probeMp3);
  });
});
