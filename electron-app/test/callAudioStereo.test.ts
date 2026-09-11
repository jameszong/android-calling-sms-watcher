import { describe, it, expect } from 'vitest';
import {
  interleaveStereo,
  toStereoMasterWav,
  toMonoWavForAsr,
  encodeWav,
  parseWav,
  readPcm16,
  planAsrChunks,
  base64Length,
} from '../src/callAudio/wavUtil';
import { parseDialingActive } from '../src/callAudio/callAudioService';

/** 造一段单声道 raw（48k 立体声，两声道相同，模拟 scrcpy 产物） */
function fakeRaw(rate: number, seconds: number, amp: number): Buffer {
  const n = Math.floor(rate * seconds);
  const mono = new Int16Array(n);
  for (let i = 0; i < n; i++) mono[i] = Math.round(Math.sin((i / 8) * 2) * amp);
  // 复制成立体声以贴近 scrcpy 实际输出
  const st = new Int16Array(n * 2);
  for (let i = 0; i < n; i++) { st[i * 2] = mono[i]; st[i * 2 + 1] = mono[i]; }
  return encodeWav(st, rate, 2);
}

describe('interleaveStereo', () => {
  it('L/R 位序正确', () => {
    const L = Int16Array.from([1, 2, 3]);
    const R = Int16Array.from([-1, -2, -3]);
    expect(Array.from(interleaveStereo(L, R))).toEqual([1, -1, 2, -2, 3, -3]);
  });

  it('长度不等时较短一路尾部补零，不整体错位', () => {
    const out = interleaveStereo(Int16Array.from([5, 6, 7, 8, 9]), Int16Array.from([1, 2]));
    expect(out.length).toBe(10);
    expect(Array.from(out)).toEqual([5, 1, 6, 2, 7, 0, 8, 0, 9, 0]);
  });

  it('左路更短也补齐', () => {
    const out = interleaveStereo(Int16Array.from([1]), Int16Array.from([7, 8, 9]));
    expect(Array.from(out)).toEqual([1, 7, 0, 8, 0, 9]);
  });

  it('两路皆空得到空数组', () => {
    expect(interleaveStereo(new Int16Array(0), new Int16Array(0)).length).toBe(0);
  });
});

describe('双路墙钟对齐（评审 P1-5：后起一路必须按墙钟差补头部静音）', () => {
  const rate = 16000;
  const mk = (sec: number, amp: number, ch = 1) => {
    const n = sec * 48000;
    const mono = Int16Array.from({ length: n }, (_, i) => (i % 40 < 20 ? amp : -amp));
    if (ch === 1) return encodeWav(mono, 48000, 1);
    const st2 = new Int16Array(n * 2);
    for (let i = 0; i < n; i++) { st2[i * 2] = mono[i]; st2[i * 2 + 1] = mono[i]; }
    return encodeWav(st2, 48000, 2);
  };
  const pcm = (buf: Buffer, rate2: number) => {
    const info = parseWav(buf) as unknown as { dataOffset?: number; dataHeaderOffset: number; dataLength?: number; channels: number };
    const off = info.dataOffset ?? info.dataHeaderOffset + 8;      // data 块头偏移 + 8 字节块头
    const len = info.dataLength ?? (buf.length - off);
    const out: number[] = [];
    for (let i = 0; i < len / 2; i++) out.push(buf.readInt16LE(off + i * 2));
    return { frames: out.length / info.channels, rate: rate2, ch: info.channels, s: out };
  };

  it('legStartOffsetMs=1000 → 左路头部多出约 1 秒静音，右路不补', () => {
    const mic = mk(2, 12000, 2);       // 我方 2s（48k 立体声 raw）
    const far = mk(2, 8000, 1);        // 对方 2s
    const a = pcm(toStereoMasterWav(mic, far).buffer, rate);
    const b = pcm(toStereoMasterWav(mic, far, { legStartOffsetMs: 1000 }).buffer, rate);
    expect(b.frames - a.frames).toBeGreaterThanOrEqual(rate - 200);   // 总长多约 1s
    // 补零后左路前 1s 必须是静音，而右路一开始就有声
    let silent = 0;
    for (let i = 0; i < rate; i++) if (b.s[i * 2] === 0) silent++;
    expect(silent).toBeGreaterThan(rate * 0.95);
    let farOn = 0;
    for (let i = 0; i < 400; i++) if (b.s[i * 2 + 1] !== 0) farOn++;
    expect(farOn).toBeGreaterThan(200);
  });

  it('lateLeg=right 时补的是右路', () => {
    const b = pcm(toStereoMasterWav(mk(2, 12000, 2), mk(2, 8000, 1), { legStartOffsetMs: 500, lateLeg: 'right' }).buffer, rate);
    let silent = 0;
    for (let i = 0; i < rate / 2; i++) if (b.s[i * 2 + 1] === 0) silent++;
    expect(silent).toBeGreaterThan(rate / 2 * 0.95);
  });

  it('一路先退出：两路时长差被如实记录（不假装同长）', () => {
    const r = toStereoMasterWav(mk(4, 12000, 2), mk(1, 8000, 1));
    expect(r.legSeconds.left).toBeGreaterThan(3.5);
    expect(r.legSeconds.right).toBeLessThan(1.5);
    // 上层据此写 legGapSec / minLegSec，并把 captured_sec 取成两路都在的秒数
    expect(Math.round((r.legSeconds.left - r.legSeconds.right) * 10) / 10).toBeGreaterThan(2.5);
  });
});

describe('toStereoMasterWav', () => {
  const mic = fakeRaw(48000, 2, 12000);   // 我方：响
  const far = fakeRaw(48000, 1, 800);     // 对方：轻很多

  it('产出 16k 立体声，时长取较长一路', () => {
    const m = toStereoMasterWav(mic, far);
    expect(m.sampleRate).toBe(16000);
    expect(m.channels).toBe(2);
    expect(m.durationSec).toBeCloseTo(2, 1);
    expect(m.legSeconds.left).toBeCloseTo(2, 1);
    expect(m.legSeconds.right).toBeCloseTo(1, 1);
  });

  it('MIC 落 L、下行落 R（互换即严重缺陷，必须被这条抓住）', () => {
    const m = toStereoMasterWav(mic, far);
    const info = parseWav(m.buffer);
    const s = readPcm16(m.buffer, info);
    const L = new Int16Array(Array.from({ length: s.length / 2 }, (_, i) => s[i * 2]));
    const R = new Int16Array(Array.from({ length: s.length / 2 }, (_, i) => s[i * 2 + 1]));
    const rms = (a: Int16Array) => Math.sqrt(a.reduce((t, v) => t + v * v, 0) / a.length);
    // 两路各自独立归一化，所以都远高于原始比值；用包络频率区分：MIC 是 2s，下行是 1s
    const zc = (a: Int16Array) => {
      let c = 0;
      for (let i = 1; i < a.length; i++) if ((a[i] > 0) !== (a[i - 1] > 0)) c++;
      return c / a.length;
    };
    expect(rms(L)).toBeGreaterThan(1000);
    expect(rms(R)).toBeGreaterThan(1000);
    // L 覆盖满 2 秒（尾部无补零），R 只有 1 秒 → 后半段右声道必须为静音
    const half = Math.floor(R.length / 2);
    expect(rms(new Int16Array(R.subarray(half)))).toBe(0);
    expect(zc(L)).toBeGreaterThan(0);
  });

  it('两路独立归一化：轻的一路不被共同增益压没', () => {
    const m = toStereoMasterWav(mic, far);
    expect(m.gains.left).toBeLessThan(m.gains.right); // far 原始更轻 → 增益更大
    const info = parseWav(m.buffer);
    const s = readPcm16(m.buffer, info);
    let pkL = 0; let pkR = 0;
    for (let i = 0; i < s.length / 2; i++) {
      pkL = Math.max(pkL, Math.abs(s[i * 2]));
      pkR = Math.max(pkR, Math.abs(s[i * 2 + 1]));
    }
    // 两路峰值都接近满刻度
    expect(pkL).toBeGreaterThan(28000);
    expect(pkR).toBeGreaterThan(28000);
  });

  it('任一路为 null 时降级为单声道主档', () => {
    const onlyFar = toStereoMasterWav(null, far);
    expect(onlyFar.channels).toBe(1);
    const onlyMic = toStereoMasterWav(mic, null);
    expect(onlyMic.channels).toBe(1);
  });

  it('两路都缺 → 抛错，不静默产出空文件', () => {
    expect(() => toStereoMasterWav(null, null)).toThrow();
  });
});

describe('toMonoWavForAsr', () => {
  it('立体声混成单声道，体积减半且仍可解析', () => {
    const st = toStereoMasterWav(fakeRaw(16000, 1, 9000), fakeRaw(16000, 1, 3000));
    const mono = toMonoWavForAsr(st.buffer);
    const info = parseWav(mono);
    expect(info.channels).toBe(1);
    expect(mono.length).toBeLessThan(st.buffer.length);
    expect(info.dataDeclared).toBe(info.dataUsable);
  });

  it('单声道原样返回（不重采样、不改字节）', () => {
    const one = encodeWav(Int16Array.from([1, 2, 3, 4]), 16000, 1);
    expect(toMonoWavForAsr(one).equals(one)).toBe(true);
  });

  it('不可解析时原样交给上游报错，不在这里静默改数据', () => {
    const junk = Buffer.from('not a wav at all');
    expect(toMonoWavForAsr(junk).equals(junk)).toBe(true);
  });

  it('立体声若不混单声道，180s 分片会超接口 base64 上限', () => {
    const sec = 180;
    const stereoBytes = sec * 16000 * 2 * 2 + 44;
    const monoBytes = sec * 16000 * 1 * 2 + 44;
    expect(base64Length(stereoBytes)).toBeGreaterThan(10_000_000); // 不修就会超限
    expect(base64Length(monoBytes)).toBeLessThan(10_000_000);
    expect(planAsrChunks(600, 180).length).toBe(4); // 长通话确实需要分片
  });
});

describe('parseDialingActive（去电提前起录）', () => {
  it('mForegroundCallState=1 视为 dialing', () => {
    expect(parseDialingActive('  mForegroundCallState= 1\n  mCallState= 0')).toBe(true);
  });
  it('空格写法也能识别', () => {
    expect(parseDialingActive('mForegroundCallState 1')).toBe(true);
  });
  it('ACTIVE(4)/IDLE(0)/HELD(5) 不算 dialing', () => {
    for (const v of ['0', '2', '3', '4', '5']) {
      expect(parseDialingActive(`mForegroundCallState= ${v}`)).toBe(false);
    }
  });
  it('双卡多行时任一 foreground 为 1 即 true', () => {
    expect(parseDialingActive('mForegroundCallState= 0\nmForegroundCallState= 1')).toBe(true);
  });
  it('空/缺字段返回 false（探测失败绝不误起录）', () => {
    expect(parseDialingActive('')).toBe(false);
    expect(parseDialingActive(null)).toBe(false);
    expect(parseDialingActive('mCallState= 2')).toBe(false);
  });
});
