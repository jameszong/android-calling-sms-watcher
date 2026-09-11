/**
 * WAV（RIFF/PCM）纯处理工具 —— 零 IO、零依赖，可单测。
 *
 * 为什么需要这个模块（来自 `docs/通话录音实测记录-2026-09-11.md` §5/§6）：
 *  1. scrcpy 用 ffmpeg 写 WAV，`RIFF size` 与 `data size` **只在收尾时回填**。
 *     进程被杀或仍在运行时，头部长度是占位值，播放器按 0 长度处理 →
 *     **不报错也不发声**，看起来完全等同于"根本没录到"。因此无论是否优雅退出，
 *     都必须由本模块按实际字节数回填，才允许把文件交给 UI 或 ASR。
 *  2. 真实产物的 `fmt ` 之后还夹了一个 `LIST` 元数据块（实测 58 字节），
 *     真正的 `data` 在 offset 102 而不是 44。**任何按固定 offset 读采样的做法
 *     都会把元数据当音频**（本次调研就因此产生过一个假结论）。所以本模块
 *     一律按 RIFF 块链遍历定位 `data`。
 *  3. `VOICE_CALL`/`VOICE_DOWNLINK` 采集源在静音期根本不产帧，
 *     所以「音频包时长」小于「通话墙钟时长」是正常现象，两者要分开记账。
 */

/** 一个 RIFF 子块的位置信息 */
export interface RiffChunk {
  /** 4 字节 ASCII 类型，如 'fmt ' / 'LIST' / 'data' */
  id: string;
  /** 块 ID 起始偏移 */
  offset: number;
  /** 块数据起始偏移（offset + 8） */
  dataOffset: number;
  /** 头部声明的数据长度（可能大于文件实际可用字节） */
  size: number;
}

export interface WavInfo {
  /** 音频格式，1 = PCM */
  audioFormat: number;
  sampleRate: number;
  channels: number;
  bitDepth: number;
  byteRate: number;
  blockAlign: number;
  /** `data` 块头的偏移 */
  dataHeaderOffset: number;
  /** `data` 块声明的字节数 */
  dataDeclared: number;
  /** 实际可读的字节数（受文件末尾裁剪） */
  dataUsable: number;
  /** 采样帧数（已按声道折算） */
  frames: number;
  /** 实际可播放时长（秒） */
  durationSec: number;
  chunks: RiffChunk[];
}

/** 非 WAV / 不支持的编码时抛出，调用方据此把记录标成 failed，而不是静默降级 */
export class WavFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WavFormatError';
  }
}

/**
 * 遍历 RIFF 块链。子块按 `8 + size`（size 为奇数时补 1 字节填充）前进，
 * 遇到 `LIST` 这类聚合块同样按声明长度跳过——它自带子结构，我们不需要展开。
 */
export function walkRiffChunks(buf: Buffer): RiffChunk[] {
  const out: RiffChunk[] = [];
  if (buf.length < 12) return out;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return out;
  }
  let p = 12;
  // 防御：最多 512 个块，避免畸形文件把循环拖死
  for (let guard = 0; p + 8 <= buf.length && guard < 512; guard++) {
    const id = buf.toString('ascii', p, p + 4);
    const size = buf.readUInt32LE(p + 4);
    const dataOffset = p + 8;
    out.push({ id, offset: p, dataOffset, size });
    // `data` 按惯例是最后一个块，它之后的字节全是 PCM 采样。
    // 必须在此停下：未 finalize 时 `data size` 是占位值 0，继续走会把
    // 头 4 个音频字节误当成下一个块名，算出一个假块把可用数据长度卡成 0。
    if (id === 'data') break;
    if (dataOffset + size <= buf.length + 1) {
      p = dataOffset + size + (size % 2);
    } else {
      // 声明长度已越过文件尾（进程被杀时的典型形态）：后面的块无从解析
      break;
    }
  }
  return out;
}

/**
 * 解析 WAV。不是 WAV 抛 `WavFormatError`。
 *
 * **可用字节只认“到下一个块 / 到文件尾”，不信任头部声明长度**：
 * scrcpy/ffmpeg 在收尾前把 `data size` 写成占位值（实测为 0），
 * 而进程被杀时声明长度又会大于实际字节数。两种情形下唯一可信的事实是
 * “从 `data` 到下一个块（或 EOF）之间有多少字节”。
 * `dataDeclared` 仅用于判断是否缺尾（truncated），不参与可用量计算。
 */
export function parseWav(buf: Buffer): WavInfo {
  const chunks = walkRiffChunks(buf);
  if (!chunks.length) throw new WavFormatError('不是合法的 RIFF/WAVE 文件');
  const dataIdx = chunks.findIndex((c) => c.id === 'data');
  const fmt = chunks.find((c) => c.id === 'fmt ');
  const data = dataIdx >= 0 ? chunks[dataIdx] : undefined;
  if (!fmt || !data) throw new WavFormatError('缺少 fmt 或 data 块');
  if (fmt.size < 16 || fmt.dataOffset + 16 > buf.length) {
    throw new WavFormatError('fmt 块长度异常');
  }
  const audioFormat = buf.readUInt16LE(fmt.dataOffset);
  const channels = buf.readUInt16LE(fmt.dataOffset + 2);
  const sampleRate = buf.readUInt32LE(fmt.dataOffset + 4);
  const byteRate = buf.readUInt32LE(fmt.dataOffset + 8);
  const blockAlign = buf.readUInt16LE(fmt.dataOffset + 12);
  const bitDepth = buf.readUInt16LE(fmt.dataOffset + 14);
  if (audioFormat !== 1) {
    throw new WavFormatError(`仅支持 PCM(1)，实际 audioFormat=${audioFormat}`);
  }
  if (bitDepth !== 16) {
    throw new WavFormatError(`仅支持 16bit，实际 bitDepth=${bitDepth}`);
  }
  if (channels < 1 || sampleRate < 8000) {
    throw new WavFormatError(`声道/采样率非法 ch=${channels} rate=${sampleRate}`);
  }
  const align = blockAlign || channels * (bitDepth / 8);
  const next = chunks[dataIdx + 1];
  const hardCap = next ? Math.min(next.offset, buf.length) : buf.length;
  let available = Math.max(0, hardCap - data.dataOffset);
  // 声明长度大于可用量→肯定是没收尾或文件被截，只能用可用量；
  // 但声明长度**小于**可用量时，说明 data 后面还有尾部垃圾（后写的 fact/LIST、
  // 填充或下一次写入的残留），此时唯一可信的就是声明值。
  // （walkRiffChunks 在 data 处 break，拿不到“下一个块”，必须靠这条规则兼容）
  if (data.size > 0 && data.size < available && data.size + (data.size % 2) <= available) {
    available = data.size;
  }
  const dataUsable = available - (available % align);
  const frames = Math.floor(dataUsable / align);
  return {
    audioFormat,
    channels,
    sampleRate,
    bitDepth,
    byteRate: byteRate || sampleRate * align,
    blockAlign: align,
    dataHeaderOffset: data.offset,
    dataDeclared: data.size,
    dataUsable,
    frames,
    durationSec: frames / sampleRate,
    chunks,
  };
}

/** 把 (startSample, endSample) 区间写成规范 44 头单声道/多声道 WAV */
export function encodeWav(samples: Int16Array, sampleRate: number, channels = 1): Buffer {
  const align = channels * 2;
  const totalData = samples.length * 2;
  const out = Buffer.alloc(44 + totalData);
  out.write('RIFF', 0);
  out.writeUInt32LE(36 + totalData, 4);
  out.write('WAVE', 8);
  out.write('fmt ', 12);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); // PCM
  out.writeUInt16LE(channels, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * align, 28);
  out.writeUInt16LE(align, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36);
  out.writeUInt32LE(totalData, 40);
  for (let i = 0; i < samples.length; i++) {
    out.writeInt16LE(samples[i], 44 + i * 2);
  }
  return out;
}

export interface RepairResult {
  /** 规范化后的完整文件（44 字节头 + data）；无需返工时与原 buffer 内容一致 */
  buffer: Buffer;
  info: WavInfo;
  /** 是否真的改写了头部长度字段 */
  repaired: boolean;
  /** 因文件提前结束而丢失的秒数（0 = 完整） */
  lostSec: number;
  /** 头声明长度 > 实际可用字节（强杀导致的缺尾） */
  truncated: boolean;
  /** 头部从未回填过长度（占位值 0 或 0xFFFFFFFF） */
  headerNeverFinalized: boolean;
}

/**
 * 回填头部长度并抹平多余子块（输出规范 44 头）。
 * 截断的文件只保住已有数据，不臆造缺失部分。
 */
export function repairWav(buf: Buffer): RepairResult {
  const info = parseWav(buf);
  const declaredMissing = Math.max(0, info.dataDeclared - info.dataUsable);
  // ffmpeg 写 WAV 时用 0xFFFFFFFF 表示“长度待定”（真机强杀实测就是这个值），
  // 占位也见过 0。两者都不得当成“缺尾”，否则 lostSec 会算出几万年。
  const headerNeverFinalized = info.dataDeclared === 0 || info.dataDeclared >= 0xfffffff0;
  const lostSec = headerNeverFinalized ? 0 : declaredMissing / (info.sampleRate * info.blockAlign);
  const alreadyCanonical =
    info.chunks.length === 2 &&
    !headerNeverFinalized &&
    info.dataDeclared === info.dataUsable &&
    buf.length === 44 + info.dataUsable;
  if (alreadyCanonical) {
    return {
      buffer: buf,
      info,
      repaired: false,
      lostSec: 0,
      truncated: false,
      headerNeverFinalized: false,
    };
  }
  // 走 readPcm16 逐个读，不用 Int16Array 视图包裹 Buffer 的 ArrayBuffer：
  // Buffer 的 byteOffset 不保证 2 字节对齐，视图构造会抛 RangeError。
  return {
    buffer: encodeWav(readPcm16(buf, info), info.sampleRate, info.channels),
    info,
    repaired: true,
    lostSec,
    truncated: !headerNeverFinalized && declaredMissing > 0,
    headerNeverFinalized,
  };
}

/** 取多声道均值降为单声道（实测两声道完全相同，均值等价于取一路） */
export function downmixMono(info: WavInfo, samples: Int16Array): Int16Array {
  if (info.channels === 1) return samples;
  const frames = Math.floor(samples.length / info.channels);
  const out = new Int16Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < info.channels; c++) sum += samples[i * info.channels + c];
    out[i] = Math.round(sum / info.channels);
  }
  return out;
}

/**
 * 抽取/插值重采样。整数比（48k→16k，decim=3）走整倍抽取。
 *
 * 不做抗混叠低通是有意的：电话通路实测在 4.5kHz 以上已衰减 >77dB
 * （见实测记录 §3.2），16k 的奈奎斯特 8kHz 之上基本没有能量可折返。
 */
export function resample(samples: Int16Array, srcRate: number, dstRate: number): Int16Array {
  if (srcRate === dstRate || samples.length === 0) return samples;
  const ratio = srcRate / dstRate;
  const outLen = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Int16Array(outLen);
  const integral = Number.isInteger(ratio) && ratio > 1;
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    if (integral) {
      out[i] = samples[Math.min(samples.length - 1, pos)];
    } else {
      const i0 = Math.floor(pos);
      const i1 = Math.min(samples.length - 1, i0 + 1);
      const frac = pos - i0;
      out[i] = Math.round(samples[i0] * (1 - frac) + samples[i1] * frac);
    }
  }
  return out;
}

export interface NormalizeResult {
  samples: Int16Array;
  /** 施加的线性增益（1 = 未动） */
  gain: number;
  peakBefore: number;
  peakAfter: number;
}

/** 峰值归一化到 targetDbfs（默认 −0.5dBFS）。实测采集峰值偏低，不归一化会让安静句段 ASR 失准。 */
export function normalizePeak(samples: Int16Array, targetDbfs = -0.5): NormalizeResult {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > peak) peak = a;
  }
  const ceiling = 32767;
  if (peak === 0) {
    return { samples, gain: 1, peakBefore: 0, peakAfter: 0 };
  }
  const target = Math.pow(10, targetDbfs / 20) * ceiling;
  const gain = target / peak;
  const out = new Int16Array(samples.length);
  let peakAfter = 0;
  for (let i = 0; i < samples.length; i++) {
    // 削顶保护：任何情况下不越界（增益再大也只是推到天花板）
    const v = Math.max(-ceiling, Math.min(ceiling, Math.round(samples[i] * gain)));
    out[i] = v;
    const a = Math.abs(v);
    if (a > peakAfter) peakAfter = a;
  }
  return { samples: out, gain, peakBefore: peak, peakAfter };
}

/** 读取为 Int16Array（按实际可用字节，不越界） */
export function readPcm16(buf: Buffer, info: WavInfo): Int16Array {
  const dataStart = info.dataHeaderOffset + 8;
  const n = Math.floor(info.dataUsable / 2);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(dataStart + i * 2);
  return out;
}

export interface MasterOptions {
  /** 目标采样率，默认 16000 */
  targetRate?: number;
  /** 归一化目标，默认 −0.5dBFS；传 null 跳过归一化 */
  targetDbfs?: number | null;
}

export interface MasterResult {
  buffer: Buffer;
  sampleRate: number;
  channels: number;
  frames: number;
  durationSec: number;
  gain: number;
  /** 单声道 16bit 下的字节/秒，用于估算体积 */
  bytesPerSec: number;
}

/**
 * 原始采集 → 主档：回填头 → 混单声道 → 16k → 峰值归一化 → 规范 WAV。
 * 一次做完，调用方不必关心中间态。
 */
export function toMasterWav(raw: Buffer, opts: MasterOptions = {}): MasterResult {
  const targetRate = opts.targetRate ?? 16000;
  const repaired = repairWav(raw);
  const info = repaired.info;
  const mono = downmixMono(info, readPcm16(raw, info));
  const resampled = resample(mono, info.sampleRate, targetRate);
  const norm =
    opts.targetDbfs === null
      ? { samples: resampled, gain: 1 }
      : normalizePeak(resampled, opts.targetDbfs);
  const buffer = encodeWav(norm.samples, targetRate, 1);
  return {
    buffer,
    sampleRate: targetRate,
    channels: 1,
    frames: norm.samples.length,
    durationSec: norm.samples.length / targetRate,
    gain: norm.gain,
    bytesPerSec: targetRate * 2,
  };
}

/**
 * 两路 16-bit 单声道按帧交织为立体声（L=左路，R=右路）。
 * 长度不等时**较短一路尾部补零**：双路 scrcpy 的产帧起止必然不完全对齐
 * （错开启动 + 静音期不产包），不能靠截断对齐，否则会整体错位。
 */
export function interleaveStereo(left: Int16Array, right: Int16Array): Int16Array {
  const n = Math.max(left.length, right.length);
  const out = new Int16Array(n * 2);
  for (let i = 0; i < n; i++) {
    out[i * 2] = i < left.length ? left[i] : 0;
    out[i * 2 + 1] = i < right.length ? right[i] : 0;
  }
  return out;
}

/** 把 raw 解到目标采样率的单声道 Int16（回填头 → 混单声道 → 重采样） */
function rawToMonoAtRate(raw: Buffer, targetRate: number): Int16Array {
  const repaired = repairWav(raw);
  const info = repaired.info;
  const mono = downmixMono(info, readPcm16(raw, info));
  return resample(mono, info.sampleRate, targetRate);
}

export interface StereoMasterResult extends MasterResult {
  /** 两路各自的包时长（秒），供上层算重叠与空隙 */
  legSeconds: { left: number; right: number };
  /** 两路各自归一化增益 */
  gains: { left: number; right: number };
}

/**
 * 双路 raw → 立体声主档：**L=我方（MIC 路），R=对方（下行路）**。
 * 两路独立峰值归一化（下行通常比 MIC 轻很多，共用一个增益会把一路压到听不清）。
 * 任一路传 null 则降级为单声道主档（调用方必须在 integrity 里记清楚缺了哪一路，
 * 绝不允许“只有对方”却标注双向）。
 */
export interface StereoAssembleOptions {
  /** 后起一路相对先起一路的墙钟起点差（毫秒） */
  legStartOffsetMs?: number;
  /** 哪一路是后起的（默认 left = 我方 MIC 路） */
  lateLeg?: 'left' | 'right';
}

function concatInt16(a: Int16Array, b: Int16Array): Int16Array {
  const out = new Int16Array(a.length + b.length);
  out.set(a, 0); out.set(b, a.length);
  return out;
}

export function toStereoMasterWav(
  micRaw: Buffer | null,
  farRaw: Buffer | null,
  opts: MasterOptions & StereoAssembleOptions = {},
): StereoMasterResult {
  const targetRate = opts.targetRate ?? 16000;
  if (!micRaw || !farRaw) {
    const only = micRaw ?? farRaw;
    if (!only) throw new WavFormatError('双路主档需要至少一路音频');
    const m = toMasterWav(only, opts);
    return { ...m, legSeconds: { left: m.durationSec, right: m.durationSec }, gains: { left: m.gain, right: m.gain } };
  }
  // 两路并非同刻启动（主路要先出首帧才会起第二路，冷启动实测≈3.4s）。帧序号是
  // "已产包累计时长"而非墙钟，直接 1:1 交织会让后起那路相对先起那路随累计静音线性前移
  // （60 秒通话可漂到十几秒）⇒ 先按墙钟差给后起一路补头部静音。
  const padMs = Math.max(0, Math.round(opts.legStartOffsetMs ?? 0));
  const pad = padMs > 0 ? Math.round((padMs / 1000) * targetRate) : 0;
  const L0 = rawToMonoAtRate(micRaw, targetRate);
  const R0 = rawToMonoAtRate(farRaw, targetRate);
  const lateRight = opts.lateLeg === 'right';
  const L = pad > 0 && !lateRight ? concatInt16(new Int16Array(pad), L0) : L0;
  const R = pad > 0 && lateRight ? concatInt16(new Int16Array(pad), R0) : R0;
  const skip = opts.targetDbfs === null;
  const nl = skip ? { samples: L, gain: 1 } : normalizePeak(L, opts.targetDbfs ?? -0.5);
  const nr = skip ? { samples: R, gain: 1 } : normalizePeak(R, opts.targetDbfs ?? -0.5);
  const interleaved = interleaveStereo(nl.samples, nr.samples);
  const buffer = encodeWav(interleaved, targetRate, 2);
  const frames = interleaved.length / 2;
  return {
    buffer,
    sampleRate: targetRate,
    channels: 2,
    frames,
    durationSec: frames / targetRate,
    gain: Math.max(nl.gain, nr.gain),
    bytesPerSec: targetRate * 2 * 2,
    legSeconds: { left: L.length / targetRate, right: R.length / targetRate },
    gains: { left: nl.gain, right: nr.gain },
  };
}

/**
 * ASR 上传前的单声道化：立体声会使 base64 体积翻倍（180s@16k 立体声≈15.4MB，
 * 直接超接口 10MB 硬上限），且 ASR 不双声道受益。单声道输入原样返回。
 */
export function toMonoWavForAsr(buf: Buffer, targetRate?: number): Buffer {
  try {
    const info = parseWav(buf);
    if (info.channels === 1) return buf;
    const mono = downmixMono(info, readPcm16(buf, info));
    const rate = targetRate ?? info.sampleRate;
    return encodeWav(resample(mono, info.sampleRate, rate), rate, 1);
  } catch {
    return buf; // 不可解析就原样交给上游，由上游报错，不在这里静默改数据
  }
}

/** 按秒切一段，返回独立可播的 WAV（ASR 分片用）。越界自动裁剪。 */
export function sliceWav(buf: Buffer, startSec: number, endSec: number): Buffer {
  const info = parseWav(buf);
  const startFrame = Math.max(0, Math.min(info.frames, Math.floor(startSec * info.sampleRate)));
  const endFrame = Math.max(startFrame, Math.min(info.frames, Math.floor(endSec * info.sampleRate)));
  const samples = readPcm16(buf, info);
  const from = startFrame * info.channels;
  const to = endFrame * info.channels;
  return encodeWav(samples.subarray(from, to), info.sampleRate, info.channels);
}

/** 音频文件时长（秒）；解析失败返回 0，调用方自行判断 */
export function wavDurationSec(buf: Buffer): number {
  try {
    return parseWav(buf).durationSec;
  } catch {
    return 0;
  }
}

/** base64 编码后的字符数（3 字节 → 4 字符，向上取整） */
export function base64Length(byteLength: number): number {
  return Math.ceil(byteLength / 3) * 4;
}

export interface ChunkPlan {
  startSec: number;
  endSec: number;
}

/**
 * 规划 ASR 分片。MiMo 限制 base64 字符串 ≤ 10,000,000 字符；
 * 16k 单声道 PCM16 = 32000 字节/秒 → base64 约 42667 字符/秒，
 * 上限约 234 秒，因此默认按 ≤180 秒切片（留足余量，也避免单次请求过大）。
 */
export function planAsrChunks(
  totalSec: number,
  maxSec = 180,
): ChunkPlan[] {
  const duration = Math.max(0, totalSec);
  if (maxSec <= 0) return [{ startSec: 0, endSec: duration }];
  if (duration <= maxSec) {
    return duration > 0 ? [{ startSec: 0, endSec: duration }] : [];
  }
  const plans: ChunkPlan[] = [];
  let s = 0;
  while (s < duration - 1e-6) {
    const e = Math.min(duration, s + maxSec);
    // 避免产生 <1s 的尾巴（ASR 对极短片段更不稳），并回上一片
    if (duration - e > 0 && duration - e < 1) {
      plans.push({ startSec: s, endSec: duration });
      break;
    }
    plans.push({ startSec: s, endSec: e });
    s = e;
  }
  return plans;
}

/** 分片是否落在 base64 上限内（16k 单声道 PCM16） */
export function fitsBase64Limit(seconds: number, sampleRate = 16000, channels = 1, limit = 10_000_000): boolean {
  return base64Length(seconds * sampleRate * channels * 2) <= limit;
}
