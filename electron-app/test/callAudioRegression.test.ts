/**
 * 事故回归用例（两组，来自 docs/开发任务书-通话录音.md §6 与两份评审结论）。
 *
 * 回归①：畸形 WAV 必须「显式失败」或「按可用字节保守解析」，
 *        绝不允许假成功（否则会出现"看起来录了、其实播放器不报错也不发声"）。
 * 回归②：后端对 status < finalized 的记录绝不返回 playable=true 或可播路径。
 *
 * 零设备、零网络。
 */
import { describe, it, expect } from 'vitest';
import {
  WavFormatError,
  parseWav,
  repairWav,
  encodeWav,
  toMasterWav,
  readPcm16,
  sliceWav,
  walkRiffChunks,
  wavDurationSec,
} from '../src/callAudio/wavUtil.js';
import { isPlayable, CallAudioService } from '../src/callAudio/callAudioService.js';
import type { CallRecordingRow, CallRecordingStatus } from '../src/db/types.js';

/* ---------------- 手工构造器（刻意造畸形，不走 encodeWav 的"好路径"） ---------------- */

interface RawOpts {
  samples?: Int16Array;
  sampleRate?: number;
  channels?: number;
  bitDepth?: number;
  audioFormat?: number;
  /** 在 fmt 之后插入一个给定字节数的额外块（用于造奇数块 / LIST / 尾部垃圾） */
  extraChunk?: { id: string; body: Buffer; afterData?: boolean };
  /** 覆盖 data 块声明长度 */
  declareDataSize?: number;
  /** 截断文件到该总长度（模拟进程被杀） */
  truncateTo?: number;
}

function rawWav(o: RawOpts = {}): Buffer {
  const sr = o.sampleRate ?? 48000;
  const ch = o.channels ?? 2;
  const bd = o.bitDepth ?? 16;
  const af = o.audioFormat ?? 1;
  const smp = o.samples ?? new Int16Array(0);
  const body = Buffer.alloc(smp.length * 2);
  for (let i = 0; i < smp.length; i++) body.writeInt16LE(smp[i], i * 2);
  const parts: Buffer[] = [];
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(af, 0);
  fmt.writeUInt16LE(ch, 2);
  fmt.writeUInt32LE(sr, 4);
  fmt.writeUInt32LE((sr * ch * bd) / 8, 8);
  fmt.writeUInt16LE((ch * bd) / 8, 12);
  fmt.writeUInt16LE(bd, 14);
  const mid = o.extraChunk && !o.extraChunk.afterData
    ? Buffer.concat([
        Buffer.from(o.extraChunk.id, 'ascii'),
        (() => { const b = Buffer.alloc(4); b.writeUInt32LE(o.extraChunk!.body.length, 0); return b; })(),
        o.extraChunk.body,
        ...(o.extraChunk.body.length % 2 ? [Buffer.alloc(1)] : []),
      ])
    : Buffer.alloc(0);
  const tail = o.extraChunk && o.extraChunk.afterData
    ? Buffer.concat([
        Buffer.from(o.extraChunk.id, 'ascii'),
        (() => { const b = Buffer.alloc(4); b.writeUInt32LE(o.extraChunk!.body.length, 0); return b; })(),
        o.extraChunk.body,
        ...(o.extraChunk.body.length % 2 ? [Buffer.alloc(1)] : []),
      ])
    : Buffer.alloc(0);
  const dataHdr = Buffer.alloc(8);
  dataHdr.write('data', 0);
  dataHdr.writeUInt32LE(o.declareDataSize ?? body.length, 4);
  const inner = Buffer.concat([
    Buffer.from('WAVE', 'ascii'),
    Buffer.from('fmt ', 'ascii'),
    (() => { const b = Buffer.alloc(4); b.writeUInt32LE(16, 0); return b; })(),
    fmt,
    mid,
    dataHdr,
    body,
    tail,
  ]);
  const head = Buffer.alloc(8);
  head.write('RIFF', 0);
  head.writeUInt32LE(inner.length, 4);
  const full = Buffer.concat([head, inner]);
  return o.truncateTo != null ? full.subarray(0, o.truncateTo) : full;
}

const tone = (sec: number, sr = 48000, ch = 2): Int16Array => {
  const n = Math.round(sec * sr) * ch;
  const a = new Int16Array(n);
  for (let i = 0; i < n; i++) a[i] = Math.round(Math.sin((2 * Math.PI * 300 * i) / sr) * 5000);
  return a;
};

/* ============================ 回归① ============================ */

describe('回归①：畸形 WAV 不得假成功、不得崩溃', () => {
  it('非 RIFF 文件 → 抛 WavFormatError（不是返回"0 秒所以成功"）', () => {
    expect(() => parseWav(Buffer.from('not a wav file at all', 'ascii'))).toThrow(WavFormatError);
  });

  it('缺 data 块 → 抛错（有合法 fmt 也不行）', () => {
    const b = rawWav({ samples: new Int16Array(0) });
    const noData = b.subarray(0, 12 + 8 + 16); // 只留 RIFF/WAVE/fmt
    expect(() => parseWav(noData)).toThrow(WavFormatError);
  });

  it('缺 fmt 块 → 抛错', () => {
    const inner = Buffer.concat([Buffer.from('WAVE'), Buffer.from('data'), (() => { const x = Buffer.alloc(4); x.writeUInt32LE(0, 0); return x; })()]);
    const head = Buffer.alloc(8);
    head.write('RIFF', 0);
    head.writeUInt32LE(inner.length, 4);
    expect(() => parseWav(Buffer.concat([head, inner]))).toThrow(WavFormatError);
  });

  it('audioFormat=3（IEEE float）→ 抛错，不当 PCM 解析', () => {
    expect(() => parseWav(rawWav({ samples: tone(1), audioFormat: 3 }))).toThrow(/PCM/);
  });

  it('bitDepth=8 → 抛错', () => {
    expect(() => parseWav(rawWav({ samples: tone(1), bitDepth: 8 }))).toThrow(/16bit/);
  });

  it('channels=0 / sampleRate<8000 → 抛错', () => {
    expect(() => parseWav(rawWav({ samples: new Int16Array(4), channels: 0 }))).toThrow(WavFormatError);
    expect(() => parseWav(rawWav({ samples: new Int16Array(4), sampleRate: 4000 }))).toThrow(WavFormatError);
  });

  it('声明长度大于实际（进程被杀）→ 保守按可用字节解析并标 truncated/lostSec，不抛', () => {
    const samples = tone(2); // 2s @48k 立体声
    const bodyBytes = samples.length * 2;
    const b = rawWav({ samples, declareDataSize: bodyBytes });
    expect(b.length).toBe(44 + bodyBytes);
    const cut = b.subarray(0, b.length - 20000); // 实际少 20000 字节
    const info = parseWav(cut);
    expect(info.dataDeclared).toBe(bodyBytes);
    expect(info.dataUsable).toBe(bodyBytes - 20000);
    const r = repairWav(cut);
    expect(r.repaired).toBe(true);
    expect(r.truncated).toBe(true);
    expect(r.lostSec).toBeGreaterThan(0);
    expect(() => readPcm16(cut, info)).not.toThrow();
    // 修复后的文件必须自洽：长度等于声明，且不再标截断
    const after = parseWav(r.buffer);
    expect(after.dataDeclared).toBe(after.dataUsable);
    expect(repairWav(r.buffer).truncated).toBe(false);
  });

  it('占位长度 0xFFFFFFFF（ffmpeg"长度待定"）→ 不得算出天文数字 lostSec', () => {
    const b = rawWav({ samples: tone(1), declareDataSize: 0xffffffff });
    const r = repairWav(b);
    expect(r.headerNeverFinalized).toBe(true);
    expect(r.lostSec).toBe(0);
    expect(r.truncated).toBe(false);
  });

  it('占位长度 0 → 同样视为未收尾，lostSec=0', () => {
    const b = rawWav({ samples: tone(1), declareDataSize: 0 });
    const r = repairWav(b);
    expect(r.headerNeverFinalized).toBe(true);
    expect(r.lostSec).toBe(0);
  });

  it('fmt 之后夹 LIST 块 → data 不在 offset 44，时长仍算对', () => {
    const b = rawWav({ samples: tone(1), extraChunk: { id: 'LIST', body: Buffer.alloc(58) } });
    const info = parseWav(b);
    expect(info.dataHeaderOffset).toBeGreaterThan(36);
    expect(info.durationSec).toBeCloseTo(1, 2);
  });

  it('奇数长度的中间块 → 按 RIFF 规范补 1 字节对齐，块链不错位', () => {
    const b = rawWav({ samples: tone(1), extraChunk: { id: 'LIST', body: Buffer.alloc(57) } });
    const info = parseWav(b);
    expect(info.durationSec).toBeCloseTo(1, 2);
    const chunks = walkRiffChunks(b);
    expect(chunks.some((c) => c.id === 'data')).toBe(true);
  });

  it('data 之后有尾部垃圾 → 采信声明长度，不把垃圾当 PCM（时长不虚高）', () => {
    const clean = rawWav({ samples: tone(1) });
    const withJunk = rawWav({ samples: tone(1), extraChunk: { id: 'LIST', body: Buffer.alloc(4000, 0x7f), afterData: true } });
    expect(parseWav(withJunk).dataUsable).toBe(parseWav(clean).dataUsable);
    expect(parseWav(withJunk).durationSec).toBeCloseTo(1, 2);
    expect(wavDurationSec(withJunk)).toBeCloseTo(1, 2);
    // 主档也不能被垃圾撑大
    expect(toMasterWav(withJunk).buffer.length).toBe(toMasterWav(clean).buffer.length);
  });

  it('只有 44 字节头、0 字节数据 → 不抛，frames=0，主档为空数据', () => {
    const b = rawWav({ samples: new Int16Array(0) });
    const info = parseWav(b);
    expect(info.frames).toBe(0);
    expect(info.durationSec).toBe(0);
    expect(() => repairWav(b)).not.toThrow();
    expect(() => toMasterWav(b)).not.toThrow();
  });

  it('头部就被截断（连 fmt 都不完整）→ 抛错而非返回半截成功', () => {
    const b = rawWav({ samples: tone(1) });
    expect(() => parseWav(b.subarray(0, 20))).toThrow(WavFormatError);
  });

  it('分片越界 → 空/截断而不是崩溃或返回整段', () => {
    const b = encodeWav(tone(3, 16000, 1), 16000, 1); // 3 秒单声道 16k
    expect(parseWav(b).durationSec).toBeCloseTo(3, 2);
    expect(() => sliceWav(b, 2.5, 10)).not.toThrow();
    const s = sliceWav(b, 2.5, 10);
    expect(parseWav(s).durationSec).toBeCloseTo(0.5, 1);
  });
});

/* ============================ 回归② ============================ */

describe('回归②：未 finalize 的记录绝不暴露可播路径', () => {
  const row = (over: Partial<Pick<CallRecordingRow, 'status' | 'keep_decision' | 'master_path'>>): Pick<CallRecordingRow, 'status' | 'keep_decision' | 'master_path'> => ({
    status: 'finalized',
    keep_decision: null,
    master_path: 'D:/x/master.wav',
    ...over,
  });

  const NOT_PLAYABLE: CallRecordingStatus[] = ['capturing', 'captured', 'aborted', 'failed', 'discarded'];

  it('capturing / captured / aborted / failed / discarded 一律不可播', () => {
    for (const s of NOT_PLAYABLE) {
      expect(isPlayable(row({ status: s }))).toBe(false);
    }
  });

  it('finalized / ready 才允许播', () => {
    expect(isPlayable(row({ status: 'finalized' }))).toBe(true);
    expect(isPlayable(row({ status: 'ready' }))).toBe(true);
  });

  it('已丢弃（keep_decision=0）即使已封存也不可播（与前端 canPlay 同一套条件）', () => {
    expect(isPlayable(row({ keep_decision: 0 }))).toBe(false);
    expect(isPlayable(row({ keep_decision: 1 }))).toBe(true);
  });

  it('finalized 但主档路径为空 → 不可播（只有 raw 也不给）', () => {
    expect(isPlayable(row({ master_path: null }))).toBe(false);
    expect(isPlayable(row({ master_path: '' }))).toBe(false);
  });

  it('service.playablePath 对未封存行返回 null（路径不穿 IPC）', () => {
    const store = new Map<number, Record<string, unknown>>();
    store.set(1, { ...row({ status: 'captured' }), id: 1 });
    store.set(2, { ...row({ status: 'capturing' }), id: 2 });
    store.set(3, { ...row({ status: 'finalized' }), id: 3 });
    store.set(4, { ...row({ status: 'ready', keep_decision: 0 }), id: 4 });
    const self = { db: { getCallRecording: (id: number) => (store.get(id) ?? null) as CallRecordingRow | null } };
    const path = (id: number): string | null =>
      CallAudioService.prototype.playablePath.call({ deps: self }, id);
    expect(path(1)).toBe(null);
    expect(path(2)).toBe(null);
    expect(path(3)).toBe('D:/x/master.wav');
    expect(path(4)).toBe(null); // 已丢弃也不给路径
    expect(path(999)).toBe(null);
  });
});
