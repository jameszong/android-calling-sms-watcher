/**
 * wavUtil 单测。
 *
 * 重点覆盖两个实测换来的坑：
 *  - `fmt ` 后夹 `LIST` 块时 `data` 不在 offset 44（必须按块链找）；
 *  - 进程被杀时头部长度是占位值（必须回填才允许播放）。
 */
import { describe, it, expect } from 'vitest';
import {
  WavFormatError,
  base64Length,
  billGapSentence,
  billGapWarns,
  downmixMono,
  encodeWav,
  fitsBase64Limit,
  normalizePeak,
  parseWav,
  planAsrChunks,
  readPcm16,
  repairWav,
  resample,
  sliceWav,
  toMasterWav,
  walkRiffChunks,
  wavDurationSec,
  channelSliceWav,
  prepareChannelSource,
  sliceFromSource,
} from '../src/callAudio/wavUtil.js';

/** 构造一个 WAV，可选择是否模仿 ffmpeg 在 fmt 后插入 LIST 元数据块、以及故意写错长度 */
function makeWav(opts: {
  samples: Int16Array;
  sampleRate?: number;
  channels?: number;
  withListChunk?: boolean;
  /** 覆盖 data 块声明长度（模拟未 finalize 的占位值） */
  declareDataSize?: number;
  /** 覆盖 RIFF 声明长度 */
  declareRiffSize?: number;
}): Buffer {
  const sampleRate = opts.sampleRate ?? 48000;
  const channels = opts.channels ?? 2;
  const dataSize = opts.declareDataSize ?? opts.samples.length * 2;

  const fmt = Buffer.alloc(8 + 16);
  fmt.write('fmt ', 0);
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8); // PCM
  fmt.writeUInt16LE(channels, 10);
  fmt.writeUInt32LE(sampleRate, 12);
  fmt.writeUInt32LE(sampleRate * channels * 2, 16);
  fmt.writeUInt16LE(channels * 2, 20);
  fmt.writeUInt16LE(16, 22);

  // LIST = 'LIST' + size + 'INFO' + 子块
  let list: Buffer | null = null;
  if (opts.withListChunk) {
    const payload = Buffer.from('Lavf61.1\0', 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE(payload.length, 0);
    const inner = Buffer.concat([Buffer.from('ISFT', 'ascii'), lenBuf, payload]);
    const content = Buffer.concat([Buffer.from('INFO', 'ascii'), inner]);
    const head = Buffer.alloc(8);
    head.write('LIST', 0);
    head.writeUInt32LE(content.length, 4);
    // RIFF 觨定：块数据奇数字节时要补 1 个 pad 字节（不计入 size），
    // 下一个块必须落在偶偏移。故意用奇数长度覆盖这个分支。
    const pad = content.length % 2 ? Buffer.from([0]) : Buffer.alloc(0);
    list = Buffer.concat([head, content, pad]);
  }

  const dataHead = Buffer.alloc(8);
  dataHead.write('data', 0);
  dataHead.writeUInt32LE(dataSize, 4);

  const body = Buffer.alloc(opts.samples.length * 2);
  for (let i = 0; i < opts.samples.length; i++) body.writeInt16LE(opts.samples[i], i * 2);

  const rest = list
    ? Buffer.concat([fmt, list, dataHead, body])
    : Buffer.concat([fmt, dataHead, body]);

  const header = Buffer.alloc(12);
  header.write('RIFF', 0);
  header.writeUInt32LE(opts.declareRiffSize ?? 4 + rest.length, 4);
  header.write('WAVE', 8);
  return Buffer.concat([header, rest]);
}

/** 生成一段正弦-ish 测试波形（确定性，无随机） */
function tone(cycles: number, amp: number, perCycle = 48): Int16Array {
  const n = cycles * perCycle;
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.round(amp * Math.sin((2 * Math.PI * i) / perCycle));
  return out;
}

describe('walkRiffChunks / parseWav：按块链定位 data', () => {
  it.each([
    { name: '无 LIST 块（规范 44 头）', withListChunk: false, expectDataAt: 36 },
    // fmt(12..35) 之后是 LIST 再 data；带 LIST 时 data 块头一定不在 36
    { name: '带 LIST 块（scrcpy/ffmpeg 实测形态）', withListChunk: true, expectDataAt: -1 },
  ])('$name：解析出的采样率/声道/时长正确', ({ withListChunk, expectDataAt }) => {
    const mono = tone(10, 8000);
    const stereo = new Int16Array(mono.length * 2);
    for (let i = 0; i < mono.length; i++) {
      stereo[i * 2] = mono[i];
      stereo[i * 2 + 1] = mono[i];
    }
    const buf = makeWav({ samples: stereo, sampleRate: 48000, channels: 2, withListChunk });
    const chunks = walkRiffChunks(buf);
    const dataChunk = chunks.find((c) => c.id === 'data');
    expect(dataChunk).toBeTruthy();
    const info = parseWav(buf);
    expect(info.sampleRate).toBe(48000);
    expect(info.channels).toBe(2);
    expect(info.bitDepth).toBe(16);
    expect(info.frames).toBe(mono.length);
    expect(info.durationSec).toBeCloseTo(mono.length / 48000, 8);
    if (expectDataAt > 0) expect(dataChunk?.offset).toBe(expectDataAt);
    else {
      // 带 LIST 时 data 一定不在 36（块头），即"offset=44 读采样"必然错位
      expect(dataChunk!.offset).toBeGreaterThan(36);
      expect(dataChunk!.dataOffset).not.toBe(44);
    }
  });

  it('两声道完全相同时，downmix 与取单声道结果一致', () => {
    const mono = tone(4, 12000);
    const stereo = new Int16Array(mono.length * 2);
    for (let i = 0; i < mono.length; i++) {
      stereo[i * 2] = mono[i];
      stereo[i * 2 + 1] = mono[i];
    }
    const buf = makeWav({ samples: stereo, channels: 2 });
    const info = parseWav(buf);
    const down = downmixMono(info, readPcm16(buf, info));
    expect(Array.from(down)).toEqual(Array.from(mono));
  });

  it('downmix 取均值', () => {
    const samples = Int16Array.from([100, -100, 200, 0, 300, 100]);
    const buf = makeWav({ samples, channels: 2, sampleRate: 16000 });
    const info = parseWav(buf);
    expect(Array.from(downmixMono(info, readPcm16(buf, info)))).toEqual([0, 100, 200]);
  });

  it.each([
    ['非 WAV', Buffer.from('not a wav at all........'), WavFormatError],
    ['RIFF 但缺 data', Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.from('fmt '), Buffer.alloc(4)]), WavFormatError],
  ])('非法输入抛 WavFormatError：%s', (_name, buf) => {
    expect(() => parseWav(buf)).toThrow(WavFormatError);
  });

  it('拒绝非 PCM 与 8bit', () => {
    const b = makeWav({ samples: tone(2, 100), channels: 1 });
    const asFloat = Buffer.from(b);
    asFloat.writeUInt16LE(3, 20); // audioFormat = IEEE float
    expect(() => parseWav(asFloat)).toThrow(/仅支持 PCM/);
    const as8 = Buffer.from(b);
    as8.writeUInt16LE(8, 34);
    expect(() => parseWav(as8)).toThrow(/仅支持 16bit/);
  });
});

describe('repairWav：回填头部长度（播放器可读的前提）', () => {
  it('规范 44 头文件不动它', () => {
    const mono = tone(5, 6000);
    const buf = encodeWav(mono, 16000, 1);
    const r = repairWav(buf);
    expect(r.repaired).toBe(false);
    expect(r.truncated).toBe(false);
    expect(r.buffer.equals(buf)).toBe(true);
  });

  it('带 LIST 块时重写为规范头，且 data 长度与实际一致', () => {
    const mono = tone(5, 6000);
    const stereo = new Int16Array(mono.length * 2);
    for (let i = 0; i < mono.length; i++) {
      stereo[i * 2] = mono[i];
      stereo[i * 2 + 1] = mono[i];
    }
    const buf = makeWav({ samples: stereo, withListChunk: true });
    const r = repairWav(buf);
    expect(r.repaired).toBe(true);
    expect(r.buffer.length).toBe(44 + stereo.length * 2);
    const after = parseWav(r.buffer);
    expect(after.dataDeclared).toBe(after.dataUsable);
    expect(after.durationSec).toBeCloseTo(mono.length / 48000, 8);
    expect(Array.from(readPcm16(r.buffer, after))).toEqual(Array.from(stereo));
  });

  it('占位长度（未 finalize）：不信任声明值，按实际字节回填', () => {
    const mono = tone(8, 9000);
    // 模拟 ffmpeg 收尾前：data 声明 0，RIFF 声明极小值
    const buf = makeWav({ samples: mono, channels: 1, declareDataSize: 0, declareRiffSize: 36 });
    const info = parseWav(buf);
    // 声明值仍是占位 0（真实播放器据此会按 0 长度“静默失败”），
    // 但我们的解析器只信“到文件尾有多少字节”
    expect(info.dataDeclared).toBe(0);
    expect(info.frames).toBe(mono.length);
    // wavDurationSec 走的是同一套“不信声明”的逻辑，与播放器看到 0 长度的行为形成对比
    expect(wavDurationSec(buf)).toBeCloseTo(mono.length / 48000, 8);
    const r = repairWav(buf);
    expect(r.repaired).toBe(true);
    expect(r.truncated).toBe(false);
    const after = parseWav(r.buffer);
    expect(after.dataDeclared).toBe(after.dataUsable);
    expect(after.durationSec).toBeCloseTo(mono.length / 48000, 8);
    // 修复后 RIFF 头长度字段也必须自洽，否则播放器仍读不到完整时长
    expect(r.buffer.readUInt32LE(4)).toBe(r.buffer.length - 8);
  });

  it('真机实测形态：ffmpeg 用 0xFFFFFFFF 占位，不得误判成缺尾', () => {
    const mono = tone(8, 9000);
    const buf = makeWav({ samples: mono, channels: 1, declareDataSize: 0xffffffff });
    const info = parseWav(buf);
    expect(info.dataDeclared).toBe(0xffffffff);
    expect(info.frames).toBe(mono.length); // 仍按实际字节解析
    const r = repairWav(buf);
    expect(r.headerNeverFinalized).toBe(true);
    expect(r.truncated).toBe(false); // 关键：不是“缺了 4GB”，而是“从未回填”
    expect(r.lostSec).toBe(0);
    expect(parseWav(r.buffer).dataDeclared).toBe(mono.length * 2);
  });

  it('真缺尾（声明值合理但文件短了）仍要报 truncated', () => {
    const mono = tone(10, 7000);
    const full = makeWav({ samples: mono, channels: 1 });
    const truncated = full.subarray(0, full.length - 400);
    const r = repairWav(truncated);
    expect(r.headerNeverFinalized).toBe(false);
    expect(r.truncated).toBe(true);
    expect(r.lostSec).toBeCloseTo(200 / 48000, 6);
  });

  it('文件缺尾：保住已有数据并报告 lostSec/truncated', () => {
    const mono = tone(10, 7000);
    const full = makeWav({ samples: mono, channels: 1 });
    const truncated = full.subarray(0, full.length - 400); // 少了 200 个采样
    const r = repairWav(truncated);
    expect(r.truncated).toBe(true);
    expect(r.lostSec).toBeCloseTo(200 / 48000, 6);
    const after = parseWav(r.buffer);
    expect(after.frames).toBe(mono.length - 200);
  });
});

describe('resample / normalizePeak', () => {
  it('48k→16k 整数抽取长度与取样点', () => {
    const src = Int16Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const out = resample(src, 48000, 16000);
    expect(out.length).toBe(4);
    expect(Array.from(out)).toEqual([0, 3, 6, 9]); // 每 3 个取第 1 个
  });

  it('非整数比走线性插值且长度符合比例', () => {
    const src = tone(20, 10000, 48);
    const out = resample(src, 44100, 16000);
    expect(out.length).toBe(Math.floor(src.length / (44100 / 16000)));
    expect(out.length).toBeGreaterThan(0);
  });

  it('同率与空数组直接返回', () => {
    const src = Int16Array.from([5, 6, 7]);
    expect(resample(src, 16000, 16000)).toBe(src);
    expect(resample(new Int16Array(0), 48000, 16000).length).toBe(0);
  });

  it('峰值归一化到 −0.5dBFS 且不越界', () => {
    const src = Int16Array.from([100, -100, 50, 200]);
    const r = normalizePeak(src, -0.5);
    const ceiling = 32767;
    expect(r.peakBefore).toBe(200);
    expect(r.gain).toBeCloseTo((Math.pow(10, -0.5 / 20) * ceiling) / 200, 3);
    expect(Math.max(...Array.from(r.samples.map((v) => Math.abs(v))))).toBeLessThanOrEqual(ceiling);
    expect(r.peakAfter).toBeGreaterThan(30000);
  });

  it('大增益也不削顶越界（−30dB 信号放大 31 倍）', () => {
    const src = Int16Array.from([1000, -1000, 1000]);
    const r = normalizePeak(src, -0.5);
    expect(r.gain).toBeGreaterThan(30);
    for (const v of r.samples) expect(Math.abs(v)).toBeLessThanOrEqual(32767);
  });

  it('全零信号不放大、增益为 1', () => {
    const src = new Int16Array(100);
    const r = normalizePeak(src);
    expect(r.gain).toBe(1);
    expect(r.peakBefore).toBe(0);
    expect(r.peakAfter).toBe(0);
  });
});

describe('toMasterWav：原始 48k 立体声 → 16k 单声道主档', () => {
  it('时长保持、格式正确、可直接解析', () => {
    const mono = tone(10000, 5000); // 10000 周期 × 48 采样/周期 = 480000 = 10s @48k
    const stereo = new Int16Array(mono.length * 2);
    for (let i = 0; i < mono.length; i++) {
      stereo[i * 2] = mono[i];
      stereo[i * 2 + 1] = mono[i];
    }
    const raw = makeWav({ samples: stereo, withListChunk: true });
    const m = toMasterWav(raw);
    expect(m.sampleRate).toBe(16000);
    expect(m.channels).toBe(1);
    expect(m.durationSec).toBeCloseTo(10, 5);
    expect(m.bytesPerSec).toBe(32000);
    const info = parseWav(m.buffer);
    expect(info.channels).toBe(1);
    expect(info.sampleRate).toBe(16000);
    expect(info.dataDeclared).toBe(info.dataUsable);
  });

  it('跳过归一化时 gain=1', () => {
    const raw = makeWav({ samples: tone(480, 500), channels: 1, withListChunk: true });
    const m = toMasterWav(raw, { targetDbfs: null });
    expect(m.gain).toBe(1);
  });
});

describe('sliceWav / 分片规划', () => {
  // 10s @16k 单声道 = 160000 采样
  const raw16k = makeWav({ samples: tone(5000, 4000, 32), channels: 1, sampleRate: 16000 });

  it.each([
    ['整段内', 0, 5, 5],
    ['中间段', 2, 4, 2],
    ['越界裁剪', 3, 999, 7],
    ['起点越界', 999, 9999, 0],
    ['倒序区间', 5, 1, 0],
  ])('%s', (_name, s, e, expectSec) => {
    const slice = sliceWav(raw16k, s, e);
    expect(parseWav(slice).durationSec).toBeCloseTo(expectSec, 6);
  });

  it.each([
    ['0 秒', 0, 180, 0],
    ['短于上限', 30, 180, 1],
    ['正好等于上限', 180, 180, 1],
    ['200 秒 → 180+20 两片', 200, 180, 2],
    ['400 秒', 400, 180, 3],
    ['整除 360 秒', 360, 180, 2],
    ['不整除 550 秒', 550, 180, 4],
  ])('planAsrChunks %s', (_name, total, max, expectCount) => {
    const plans = planAsrChunks(total, max);
    expect(plans.length).toBe(expectCount);
    if (plans.length) {
      expect(plans[0].startSec).toBe(0);
      expect(plans[plans.length - 1].endSec).toBeCloseTo(total, 6);
      // 无缝无重叠
      for (let i = 1; i < plans.length; i++) {
        expect(plans[i].startSec).toBeCloseTo(plans[i - 1].endSec, 9);
        expect(plans[i].endSec - plans[i].startSec).toBeLessThanOrEqual(max + 1e-6);
      }
    }
  });

  it('base64 上限换算：180s 在限内，400s 超限；maxSecondsForLimit 与实际一致', async () => {
    expect(base64Length(180 * 32000)).toBeLessThan(10_000_000);
    expect(fitsBase64Limit(180)).toBe(true);
    expect(fitsBase64Limit(400)).toBe(false);
    const { maxSecondsForLimit } = await import('../src/callAudio/mimoAsr.js');
    const max = maxSecondsForLimit();
    expect(max).toBeGreaterThanOrEqual(230);
    expect(max).toBeLessThan(240);
    expect(fitsBase64Limit(max)).toBe(true);
    expect(fitsBase64Limit(max + 1)).toBe(false);
  });
});

/* ===================== 话单缺口判定（D7-1 评审 P1-1：三处拷贝收编为唯一出处） ===================== */

describe('billGapWarns / billGapSentence · 缺口阈值判定与句子单一出处', () => {
  it.each([
    ['恰等于容差 3s（严格大于才告警）', 3, false],
    ['略超容差', 3.1, true],
    ['无法比较 null', null, false],
    ['字段缺失 undefined', undefined, false],
    ['负差（实收比话单长，不是缺口）', -5, false],
    ['非有限数 NaN', Number.NaN, false],
  ])('%s → warns=%s', (_name, input, expected) => {
    expect(billGapWarns(input)).toBe(expected);
  });

  it('缺口句模板钉（句子本体唯一出处；各布局只能加前后缀）', () => {
    expect(billGapSentence(12.6)).toBe('实收音频比话单少 13 秒');
    expect(billGapSentence(3)).toBe(''); // 非缺口 → 空串，与 warns 成对
    expect(billGapSentence(null)).toBe('');
  });
});

/* ============ 任务 H（2026-10-24）：memcpy 批量路径与逐样本路径的字节等价 ============ */

/**
 * 改前的逐样本实现，原样保留作参照系。memcpy 版不得改变任何一个字节：
 * `raw_sha256` / `master_sha256` 是取证账，流水线重写必须字节级可复现。
 */
function refReadPcm16(buf: Buffer, info: ReturnType<typeof parseWav>): Int16Array {
  const dataStart = info.dataHeaderOffset + 8;
  const n = Math.floor(info.dataUsable / 2);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(dataStart + i * 2);
  return out;
}

function refEncodeWav(samples: Int16Array, sampleRate: number, channels = 1): Buffer {
  const align = channels * 2;
  const totalData = samples.length * 2;
  const out = Buffer.alloc(44 + totalData);
  out.write('RIFF', 0);
  out.writeUInt32LE(36 + totalData, 4);
  out.write('WAVE', 8);
  out.write('fmt ', 12);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * align, 28);
  out.writeUInt16LE(align, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36);
  out.writeUInt32LE(totalData, 40);
  for (let i = 0; i < samples.length; i++) out.writeInt16LE(samples[i], 44 + i * 2);
  return out;
}

describe('readPcm16 / encodeWav：memcpy 与逐样本逐字节等价（任务 H 准入条件）', () => {
  /** 覆盖全值域的确定性样本：0 / ±1 / 最小 / 最大 / 随机 */
  const wide = (n: number): Int16Array => {
    const out = new Int16Array(n);
    for (let i = 0; i < n; i++) {
      if (i % 7 === 0) out[i] = 0;
      else if (i % 7 === 1) out[i] = 1;
      else if (i % 7 === 2) out[i] = -1;
      else if (i % 7 === 3) out[i] = 32767;
      else if (i % 7 === 4) out[i] = -32768;
      else out[i] = ((i * 2654435761) % 65536) - 32768;
    }
    return out;
  };

  it.each([
    ['空样本（0 采样）', new Int16Array(0)],
    ['单采样', new Int16Array([-32768])],
    ['全值域 1 万采样', wide(10_000)],
  ])('encodeWav %s 与逐样本写入 bytes 完全相同', (_name, samples) => {
    for (const channels of [1, 2]) {
      const got = encodeWav(samples, 16000, channels);
      const want = refEncodeWav(samples, 16000, channels);
      expect(got.length).toBe(want.length);
      expect(got.equals(want)).toBe(true);
    }
  });

  it('encodeWav 头 44 字节一字不改（allocUnsafe 不泄漏未初始化内存）', () => {
    const samples = wide(4096);
    const got = encodeWav(samples, 48000, 2);
    // 头部逐字节等于参照实现；data 区又恰好被整段 copy 覆盖 ⇒ 不存在未初始化字节
    expect(got.subarray(0, 44).equals(refEncodeWav(samples, 48000, 2).subarray(0, 44))).toBe(true);
    expect(got.length).toBe(44 + samples.length * 2);
  });

  it.each([
    ['规范 44 头单声道', { withListChunk: false, channels: 1 }],
    ['带 LIST 块立体声（data 不在 44）', { withListChunk: true, channels: 2 }],
    ['占位长度未 finalize', { withListChunk: false, channels: 2, declareDataSize: 0 }],
  ])('readPcm16 %s 与逐样本读取逐元素相同', (_name, opts) => {
    const samples = wide(4096 * (opts.channels ?? 1));
    const buf = makeWav({ samples, sampleRate: 48000, ...opts });
    const info = parseWav(buf);
    const got = readPcm16(buf, info);
    const want = refReadPcm16(buf, info);
    expect(got.length).toBe(want.length);
    expect(Array.from(got)).toEqual(Array.from(want));
  });

  it('源 Buffer 在奇数字节偏移上（readPcm16 用字节级 set，不构造对齐视图）', () => {
    const samples = wide(1000);
    const inner = makeWav({ samples, sampleRate: 48000, channels: 1 });
    // 前置 1 字节 ⇒ 整个 WAV 落在奇地址；Buffer.subarray 的 byteOffset 为奇数
    const shifted = Buffer.concat([Buffer.from([0]), inner]).subarray(1);
    expect(shifted.byteOffset % 2).toBe(1);
    const info = parseWav(shifted);
    expect(Array.from(readPcm16(shifted, info))).toEqual(Array.from(samples));
  });

  it('data 区尾部的奇数补位字节不被当成采样（可用量按 2 向下取整）', () => {
    const samples = wide(101);
    const buf = makeWav({ samples, sampleRate: 48000, channels: 1 });
    const info = parseWav(buf);
    expect(info.dataUsable % 2).toBe(0);
    expect(readPcm16(buf, info).length).toBe(samples.length);
  });
});

describe('prepareChannelSource / sliceFromSource：解码一次、切片 N 次与单段路径字节等价', () => {
  const stereoRate = 48000;
  const stereoBuf = (): Buffer => {
    const n = 3 * stereoRate;
    const l = new Int16Array(n);
    const r = new Int16Array(n);
    for (let i = 0; i < n; i++) {
      l[i] = Math.round(8000 * Math.sin((2 * Math.PI * i) / 48));
      r[i] = Math.round(6000 * Math.sin((2 * Math.PI * i) / 96));
    }
    const inter = new Int16Array(n * 2);
    for (let i = 0; i < n; i++) { inter[i * 2] = l[i]; inter[i * 2 + 1] = r[i]; }
    return encodeWav(inter, stereoRate, 2);
  };

  it('N 段批量切（共用一次解码）与 N 次 channelSliceWav 每个字节都相同', () => {
    const buf = stereoBuf();
    const src = prepareChannelSource(buf);
    const plans = [
      { ch: 0 as const, startSec: 0, endSec: 0.5 },
      { ch: 1 as const, startSec: 0.5, endSec: 1.25 },
      { ch: 0 as const, startSec: 1.25, endSec: 2.0 },
      { ch: 1 as const, startSec: 2.0, endSec: 99 },   // 越界裁剪
      { ch: 0 as const, startSec: 0, endSec: 0.02 },   // 极短段
    ];
    for (const p of plans) {
      const batched = sliceFromSource(src, p.ch, p.startSec, p.endSec);
      const single = channelSliceWav(buf, p.ch, p.startSec, p.endSec);
      expect(batched.equals(single)).toBe(true);
    }
  });

  it('越界/零长边界与 channelSliceWav 同口径：右端至少 from+1、左端 ≥0', () => {
    const buf = stereoBuf();
    const src = prepareChannelSource(buf);
    // 语义要点（改前改后一致，均为既有行为，不在本卡变更）：
    //  - 负起点钳到 0；终点早于起点时右端仍取 from+1（至少 1 个采样）；
    //  - 起点本身已越过文件末尾时 from === length，右端被 length 钳住 ⇒ 0 长片段。
    for (const [s, e, minSamples] of [
      [-5, -1, 1], [0, 0, 1], [2.9, 2.1, 1], [3, 3.5, 0],
    ] as const) {
      const a = sliceFromSource(src, 0, s, e);
      const b = channelSliceWav(buf, 0, s, e);
      expect(a.equals(b)).toBe(true);
      expect(parseWav(a).dataUsable / 2).toBe(minSamples);
    }
  });

  it('source.sampleRate = 目标采样率（默认 16k），切片按它换算帧号', () => {
    const src = prepareChannelSource(stereoBuf());
    expect(src.sampleRate).toBe(16000);
    expect(src.channels.length).toBe(2);
    const one = sliceFromSource(src, 0, 0, 1);
    const info = parseWav(one);
    expect(info.sampleRate).toBe(16000);
    expect(info.channels).toBe(1);
    expect(info.dataUsable / 2 / 16000).toBeCloseTo(1, 2);
  });

  it('只解一次：同一 source 反复切片不改变 source（纯函数，无累积状态）', () => {
    const src = prepareChannelSource(stereoBuf());
    const before = Array.from(src.channels[0].slice(0, 64));
    sliceFromSource(src, 0, 0, 2);
    sliceFromSource(src, 1, 0, 2);
    expect(Array.from(src.channels[0].slice(0, 64))).toEqual(before);
  });
});
