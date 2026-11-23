/**
 * wavSink 单测：44B 占位头、异步追加、定期回写长度、flush/close 幂等、
 * 崩溃后走 wavUtil.repairWav 可修复。
 *
 * 全部走注入的内存文件与假时钟：不碰真实文件系统、不用真实定时器。
 */
import { describe, it, expect } from 'vitest';
import { WavSink, WavSinkError, buildWavHeader } from '../../src/ec20/wavSink.js';
import { parseWav, repairWav, readPcm16 } from '../../src/callAudio/wavUtil.js';
import { MemoryWavFile, memoryFileOpener } from './fakes.js';

const RATE = 8000;

/** 每次 writeAt 最多只落 `maxChunk` 字节（模拟短写） */
class ShortWriteFile extends MemoryWavFile {
  constructor(private readonly maxChunk: number) {
    super();
  }

  override async writeAt(buffer: Buffer, offset: number): Promise<number> {
    const part = buffer.subarray(0, Math.min(this.maxChunk, buffer.length));
    await super.writeAt(part, offset);
    return part.length;
  }
}

/** 打开后把 `stalled` 打开，writeAt 返回 0 字节（模拟写入无进展） */
class StalledWriteFile extends MemoryWavFile {
  stalled = false;

  override async writeAt(buffer: Buffer, offset: number): Promise<number> {
    if (this.stalled) return 0;
    return super.writeAt(buffer, offset);
  }
}

/** 读 44 字节头的关键字段（小端） */
function headerFields(buf: Buffer): { riff: string; riffSize: number; wave: string; fmt: string; channels: number; rate: number; bits: number; data: string; dataSize: number } {
  return {
    riff: buf.toString('ascii', 0, 4),
    riffSize: buf.readUInt32LE(4),
    wave: buf.toString('ascii', 8, 12),
    fmt: buf.toString('ascii', 12, 16),
    channels: buf.readUInt16LE(22),
    rate: buf.readUInt32LE(24),
    bits: buf.readUInt16LE(34),
    data: buf.toString('ascii', 36, 40),
    dataSize: buf.readUInt32LE(40),
  };
}

describe('buildWavHeader', () => {
  it('44 字节规范 PCM16 立体声头，长度字段按 dataBytes 计算', () => {
    const h = buildWavHeader(16, RATE);
    expect(h.length).toBe(44);
    expect(headerFields(h)).toEqual({
      riff: 'RIFF',
      riffSize: 36 + 16,
      wave: 'WAVE',
      fmt: 'fmt ',
      channels: 2,
      rate: RATE,
      bits: 16,
      data: 'data',
      dataSize: 16,
    });
    // byteRate = rate * 2ch * 2B = 32000；blockAlign = 4
    expect(h.readUInt32LE(28)).toBe(RATE * 4);
    expect(h.readUInt16LE(32)).toBe(4);
  });
});

describe('WavSink', () => {
  it('open 写入 44B 占位头（dataSize=0）', async () => {
    const file = new MemoryWavFile();
    const sink = await WavSink.open({ open: memoryFileOpener(file), sampleRate: RATE });
    expect(file.data.length).toBe(44);
    expect(headerFields(file.data)).toMatchObject({ riff: 'RIFF', riffSize: 36, dataSize: 0, channels: 2 });
    expect(sink.framesWritten).toBe(0);
    await sink.close();
  });

  it('appendStereoFrame 在 44 偏移写精确交错字节，头暂不回写', async () => {
    const file = new MemoryWavFile();
    const sink = await WavSink.open({
      open: memoryFileOpener(file),
      sampleRate: RATE,
      now: () => 0,
      headerRewriteIntervalMs: 1000,
    });
    await sink.appendStereoFrame(Int16Array.from([1, 2]), Int16Array.from([-1, -2]));
    expect(file.writes.at(-1)).toEqual({ offset: 44, length: 8 });
    expect(file.data.subarray(44, 52)).toEqual(
      Buffer.from([0x01, 0x00, 0xff, 0xff, 0x02, 0x00, 0xfe, 0xff]),
    );
    // 头还是占位值（未到回写间隔）
    expect(headerFields(file.data).dataSize).toBe(0);
    expect(sink.framesWritten).toBe(2);
    expect(sink.bytesWritten).toBe(8);
    await sink.close();
  });

  it('到回写间隔后自动回写头长度（无需 close）', async () => {
    const file = new MemoryWavFile();
    let clock = 0;
    const sink = await WavSink.open({
      open: memoryFileOpener(file),
      sampleRate: RATE,
      now: () => clock,
      headerRewriteIntervalMs: 1000,
      syncIntervalMs: 0,
    });
    await sink.appendStereoFrame(Int16Array.from([1, 2]), Int16Array.from([-1, -2]));
    clock = 1000;
    await sink.appendStereoFrame(Int16Array.from([3, 4]), Int16Array.from([-3, -4]));
    const h = headerFields(file.data);
    expect(h.dataSize).toBe(16);
    expect(h.riffSize).toBe(36 + 16);
    // 头部写在偏移 0，长度 44
    expect(file.writes.some((w) => w.offset === 0 && w.length === 44)).toBe(true);
    await sink.close();
  });

  it('flush 回写最终头 + sync，且不关闭文件', async () => {
    const file = new MemoryWavFile();
    const sink = await WavSink.open({ open: memoryFileOpener(file), sampleRate: RATE, now: () => 0 });
    await sink.appendStereoFrame(Int16Array.from([1]), Int16Array.from([-1]));
    await sink.flush();
    expect(headerFields(file.data).dataSize).toBe(4);
    expect(file.syncCount).toBe(1);
    expect(file.closeCount).toBe(0);
    await sink.close();
  });

  it('close 幂等：第二次 close 不重复 sync/close，append 后拒绝', async () => {
    const file = new MemoryWavFile();
    const sink = await WavSink.open({ open: memoryFileOpener(file), sampleRate: RATE, now: () => 0 });
    await sink.appendStereoFrame(Int16Array.from([1]), Int16Array.from([-1]));
    await sink.close();
    const syncAfterFirst = file.syncCount;
    await sink.close();
    expect(file.closeCount).toBe(1);
    expect(file.syncCount).toBe(syncAfterFirst);
    await expect(sink.appendStereoFrame(Int16Array.from([2]), Int16Array.from([-2]))).rejects.toMatchObject({
      code: 'closed',
    });
    await expect(sink.flush()).rejects.toBeInstanceOf(WavSinkError);
  });

  it('并发 append 串行化：按调用顺序写，偏移递增不交错', async () => {
    const file = new MemoryWavFile();
    const sink = await WavSink.open({
      open: memoryFileOpener(file),
      sampleRate: RATE,
      now: () => 0,
      headerRewriteIntervalMs: 1e9,
    });
    const p1 = sink.appendStereoFrame(Int16Array.from([1, 2]), Int16Array.from([-1, -2]));
    const p2 = sink.appendStereoFrame(Int16Array.from([3, 4]), Int16Array.from([-3, -4]));
    const p3 = sink.appendStereoFrame(Int16Array.from([5, 6]), Int16Array.from([-5, -6]));
    await Promise.all([p1, p2, p3]);
    const dataWrites = file.writes.filter((w) => w.offset !== 0);
    expect(dataWrites).toEqual([
      { offset: 44, length: 8 },
      { offset: 52, length: 8 },
      { offset: 60, length: 8 },
    ]);
    expect(Array.from(readPcm16(file.data, parseWav(file.data)))).toEqual([1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6]);
    await sink.close();
  });

  it('奇数字段：L=3 R=2 时 R 补零，落盘 3 帧', async () => {
    const file = new MemoryWavFile();
    const sink = await WavSink.open({ open: memoryFileOpener(file), sampleRate: RATE, now: () => 0 });
    await sink.appendStereoFrame(Int16Array.from([1, 2, 3]), Int16Array.from([11, 12]));
    const info = parseWav(file.data);
    expect(info.frames).toBe(3);
    expect(Array.from(readPcm16(file.data, info))).toEqual([1, 11, 2, 12, 3, 0]);
    await sink.close();
  });

  it('按 syncIntervalMs 周期 fsync（假时钟驱动）', async () => {
    const file = new MemoryWavFile();
    let clock = 0;
    const sink = await WavSink.open({
      open: memoryFileOpener(file),
      sampleRate: RATE,
      now: () => clock,
      headerRewriteIntervalMs: 1e9,
      syncIntervalMs: 500,
    });
    await sink.appendStereoFrame(Int16Array.from([1]), Int16Array.from([-1]));
    expect(file.syncCount).toBe(0);
    clock = 500;
    await sink.appendStereoFrame(Int16Array.from([2]), Int16Array.from([-2]));
    expect(file.syncCount).toBe(1);
    await sink.close();
  });

  it('崩溃后（头未回填）可被 wavUtil.repairWav 修复，样本零丢失', async () => {
    const file = new MemoryWavFile();
    const sink = await WavSink.open({
      open: memoryFileOpener(file),
      sampleRate: RATE,
      now: () => 0,
      headerRewriteIntervalMs: 1e9, // 永不回写：模拟进程被杀
      syncIntervalMs: 0,
    });
    await sink.appendStereoFrame(Int16Array.from([1, 2, 3]), Int16Array.from([-1, -2, -3]));
    await sink.appendStereoFrame(Int16Array.from([4, 5]), Int16Array.from([-4, -5]));
    // 此时头 dataSize 仍是 0，等价强杀现场
    expect(headerFields(file.data).dataSize).toBe(0);
    const repaired = repairWav(file.data);
    expect(repaired.repaired).toBe(true);
    expect(repaired.info.channels).toBe(2);
    expect(repaired.info.sampleRate).toBe(RATE);
    expect(repaired.info.frames).toBe(5);
    expect(Array.from(readPcm16(repaired.buffer, repaired.info))).toEqual([
      1, -1, 2, -2, 3, -3, 4, -4, 5, -5,
    ]);
  });

  it('open 失败 → WavSinkError:open-failed，不产生半开状态', async () => {
    await expect(
      WavSink.open({
        open: async () => {
          throw new Error('EACCES');
        },
        sampleRate: RATE,
      }),
    ).rejects.toMatchObject({ code: 'open-failed' });
  });

  it('短写：writeAt 只落一部分 → 自动补齐剩余字节，数据完整', async () => {
    const file = new ShortWriteFile(3);
    const sink = await WavSink.open({ open: memoryFileOpener(file), sampleRate: RATE, now: () => 0 });
    await sink.appendStereoFrame(Int16Array.from([1, 2]), Int16Array.from([-1, -2]));
    expect(sink.bytesWritten).toBe(8);
    expect(Array.from(readPcm16(file.data, parseWav(file.data)))).toEqual([1, -1, 2, -2]);
    await sink.close();
    expect(file.closeCount).toBe(1);
  });

  it('写入无进展（0 字节）→ WavSinkError(write-failed)，dataBytes 不推进', async () => {
    const file = new StalledWriteFile();
    const sink = await WavSink.open({ open: memoryFileOpener(file), sampleRate: RATE, now: () => 0 });
    file.stalled = true;
    await expect(sink.appendStereoFrame(Int16Array.from([1]), Int16Array.from([-1]))).rejects.toMatchObject({
      code: 'write-failed',
    });
    expect(sink.bytesWritten).toBe(0);
    expect(sink.framesWritten).toBe(0);
    file.stalled = false;
    await sink.close();
  });

  it('close({removeIfEmpty:true}) 且从未写帧 → 删除文件，不回写空头', async () => {
    const file = new MemoryWavFile();
    const sink = await WavSink.open({ open: memoryFileOpener(file), sampleRate: RATE, now: () => 0 });
    const writesAfterOpen = file.writes.length; // open 写了 44B 占位头
    await sink.close({ removeIfEmpty: true });
    expect(file.removed).toBe(true);
    expect(file.removeCount).toBe(1);
    expect(file.writes.length).toBe(writesAfterOpen);
    expect(sink.closed).toBe(true);
  });

  it('close({removeIfEmpty:true}) 但已写帧 → 正常收尾、保留文件', async () => {
    const file = new MemoryWavFile();
    const sink = await WavSink.open({ open: memoryFileOpener(file), sampleRate: RATE, now: () => 0 });
    await sink.appendStereoFrame(Int16Array.from([1]), Int16Array.from([-1]));
    await sink.close({ removeIfEmpty: true });
    expect(file.removed).toBe(false);
    expect(headerFields(file.data).dataSize).toBe(4);
    expect(file.closeCount).toBe(1);
  });

  it('无 remove 能力时 close({removeIfEmpty:true}) 不抛：只收尾句柄', async () => {
    const file = new MemoryWavFile();
    const noRemove = {
      writeAt: (buffer: Buffer, offset: number) => file.writeAt(buffer, offset),
      sync: () => file.sync(),
      close: () => file.close(),
    };
    const sink = await WavSink.open({ open: async () => noRemove, sampleRate: RATE, now: () => 0 });
    await sink.close({ removeIfEmpty: true });
    expect(file.closeCount).toBe(1);
    expect(sink.closed).toBe(true);
  });
});