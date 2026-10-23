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
  const out = Buffer.allocUnsafe(44 + totalData);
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
  // 一次 memcpy 替代逐样本 writeInt16LE：Int16Array 的内存布局就是小端 PCM16，
  // Buffer.from(view) 零拷贝包出同一段内存，.copy 走原生 memcpy。
  // 头 44 字节已逐字段写满、data 区恰好 totalData 字节全部被 copy 覆盖，
  // 所以 allocUnsafe 不会漏出未初始化内存。
  Buffer.from(samples.buffer, samples.byteOffset, totalData).copy(out, 44);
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

/**
 * 拆为每声道一条采样。与 `downmixMono` 相反：**不合并**。
 *
 * 为什么需要（真机离线复算 2026-09-11）：本机 HAL 在**单条** `voice-call` 流里
 * 就把双方分好了声道（`190236…raw.wav`：48kHz 立体声，L 基频 122Hz=男声（我方）、
 * R 基频 236Hz=女声（IVR），两声道相关系数 0、相同样本比 0.00）。
 * 无条件 `downmixMono` 会当场销毁这个分离信息，而且共用一个峰值增益时
 * 响的一方（RMS 约为 L 的 1.9 倍）会把轻的一方压到听不见 ——
 * 这就是用户报告“只有机器人声音”的真因。
 */
export function splitChannels(info: WavInfo, samples: Int16Array): Int16Array[] {
  const out: Int16Array[] = [];
  for (let c = 0; c < info.channels; c++) {
    const one = new Int16Array(info.frames);
    for (let i = 0; i < info.frames; i++) one[i] = samples[i * info.channels + c];
    out.push(one);
  }
  return out;
}

/** 取多声道均值降为单声道（仅当分析判定两路内容相同/不可分离时才用） */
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

/**
 * 运行平台是否小端。Int16Array 按内存序解释字节，而 WAV PCM16 规定小端，
 * 二者只在 LE 平台上同构——批量 memcpy 路径的前提就是这个常量。
 * 全平台实测目标（Windows x64 / arm64）恒为 true；BE 保留逐样本回退，不改语义。
 */
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** 读取为 Int16Array（按实际可用字节，不越界） */
export function readPcm16(buf: Buffer, info: WavInfo): Int16Array {
  const dataStart = info.dataHeaderOffset + 8;
  const n = Math.floor(info.dataUsable / 2);
  const out = new Int16Array(n);
  if (!LITTLE_ENDIAN) {
    for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(dataStart + i * 2);
    return out;
  }
  // 一次字节级 memcpy 替代逐样本 readInt16LE：目标是自己新建的 Int16Array
  // （byteOffset 恒 0、长度 n），源是 Buffer 的子视图，两侧都只是 Uint8Array，
  // 不存在「用非 2 字节对齐的 byteOffset 构造 Int16Array 视图」的 RangeError 风险
  // （`set` 逐字节拷贝，对齐无关）。小端平台上与 readInt16LE 逐位等价。
  Buffer.from(out.buffer, 0, n * 2).set(buf.subarray(dataStart, dataStart + n * 2));
  return out;
}

export interface MasterOptions {
  /** 目标采样率，默认 16000 */
  targetRate?: number;
  /**
   * 声道布局：`auto`（默认）按实测判定决定；`mono` 强制单声道；`stereo` 强制保留两声道。
   * auto 下只有实测判定为 `separable-speakers`（两声道确属两个说话人）才保留立体声，
   * 其余（复制轨/双方混在同一路/单侧有声）一律降单声道，不白付一倍体积。
   */
  channelMode?: 'auto' | 'mono' | 'stereo';
  /** 增益模式，默认 `adaptive`（分帧独立增益 + 限幅）；`none` 原样输出 */
  gainMode?: 'adaptive' | 'peak' | 'none';
  /** 归一化目标 dBFS：adaptive 为帧 RMS 目标（默认 −20），peak 为峰值目标（默认 −0.5）；
   *  传 `null` 等价于 gainMode:'none'（不做任何增益），兼容旧调用方 */
  targetDbfs?: number | null;
}

export interface MasterResult {
  buffer: Buffer;
  sampleRate: number;
  channels: number;
  frames: number;
  durationSec: number;
  /** 各声道实际用到的最大线性增益（多声道取其一） */
  gain: number;
  /** 每声道每秒字节数，用于估算体积 */
  bytesPerSec: number;
  /** 声道形态实测结论（唯一真值来源，UI / integrity 必须按它标注，不得自行推定） */
  analysis: ChannelAnalysis;
  /** 主档最终采用的布局 */
  layout: 'mono' | 'stereo';
  /** 每声道实际增益范围，写进 integrity 供事后校听 */
  channelGains: Array<{ min: number; max: number }>;
  /** 有声总时长（秒），来自 analysis */
  voicedSec: number;
  /**
   * 串音实测：对**单声道主档内容**跑 detectSpeakers；立体声主档为 null
   * （两方已经分轨，不需要也不得再报“疑似串音”）。调用方不得自己另算一套。
   */
  bleed: SpeakerDetection | null;
}

/** 多条声道求均值（调用方已重采样到同一采样率，长度按最短路算） */
export function mixChannelsMono(channels: Int16Array[]): Int16Array {
  if (!channels.length) return new Int16Array(0);
  if (channels.length === 1) return channels[0];
  const n = Math.min(...channels.map((c) => c.length));
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let c = 0; c < channels.length; c++) s += channels[c][i];
    out[i] = Math.round(s / channels.length);
  }
  return out;
}

/**
 * 原始采集 → 主档：回填头 → 拆声道 → 逐声道 16k → **实测声道形态** →
 * 决定布局（可分离就保留 L=我方/R=对方，否则降单声道）→ 分帧独立增益 + 限幅 → 规范 WAV。
 *
 * 两次返工的来由（docs/通话录音实测记录 与 docs/通话录音真机缺陷诊断）：
 *  1. 旧实现无条件 `downmixMono` + 整条峰值归一化 ⇒ HAL 已经分好的左右声道当场销毁，
 *     且响的一方把轻的一方压住，用户听到"只有机器人"。
 *  2. 更早一版试图用「第二路 MIC + 墙钟差补头部静音」造立体声 ⇒ 那是拿墙钟差去补
 *     **包序号时间轴**（主路只在有声时产包），60 秒通话可漂 89.7 秒，产出的立体声是错的。
 *     现在不再混两路，也不再有那个补丁。
 */
export function toMasterWav(raw: Buffer, opts: MasterOptions = {}): MasterResult {
  const targetRate = opts.targetRate ?? 16000;
  const { channels: src } = rawToChannelsAtRate(raw, targetRate);
  const analysis = analyzeChannels(src, targetRate);
  const wantStereo =
    opts.channelMode === 'stereo' ||
    (opts.channelMode !== 'mono' && analysis.verdict === 'separable-speakers' && src.length >= 2);
  const gainMode = opts.targetDbfs === null ? 'none' : (opts.gainMode ?? 'adaptive');
  const targetDb = typeof opts.targetDbfs === 'number' ? opts.targetDbfs : undefined;
  const gains: Array<{ min: number; max: number }> = [];
  const shape = (x: Int16Array): Int16Array => {
    if (gainMode === 'none') {
      gains.push({ min: 1, max: 1 });
      return x;
    }
    if (gainMode === 'peak') {
      const r = normalizePeak(x, targetDb ?? -0.5);
      gains.push({ min: r.gain, max: r.gain });
      return r.samples;
    }
    const r = applyAdaptiveGain(x, targetRate, targetDb === undefined ? {} : { targetDbfs: targetDb });
    gains.push(r.gainApplied);
    return r.samples;
  };
  let body: Int16Array;
  let channels: number;
  let bleed: SpeakerDetection | null = null;
  if (wantStereo && src.length >= 2) {
    body = interleaveStereo(shape(src[0]), shape(src[1]));
    channels = 2;
  } else {
    const pick =
      analysis.verdict === 'one-sided' && analysis.activeChannel != null && src[analysis.activeChannel]
        ? src[analysis.activeChannel]
        : mixChannelsMono(src);
    body = shape(pick);
    channels = 1;
    // 串音检测在**施加增益之前**的原始单声道内容上做：增益会改变帧能量、
    // 把阈值以下的噪声帧抬进统计，测量结果就跟“听到什么”无关了。
    bleed = detectSpeakers(pick, targetRate);
  }
  const frames = Math.floor(body.length / channels);
  return {
    buffer: encodeWav(body, targetRate, channels),
    sampleRate: targetRate,
    channels,
    frames,
    durationSec: frames / targetRate,
    gain: Math.max(1, ...gains.map((g) => g.max)),
    bytesPerSec: targetRate * 2 * channels,
    analysis,
    layout: channels === 2 ? 'stereo' : 'mono',
    channelGains: gains,
    voicedSec: Math.max(...analysis.channels.map((c) => c.voicedSec)),
    bleed,
  };
}

/**
 * 两路 16-bit 单声道按帧交织为立体声（L=左路，R=右路）。
 * 长度不等时**较短一路尾部补零**。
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

/** 把 raw 解到目标采样率的**每声道** Int16（回填头 → 拆声道 → 逐声道重采样） */
export function rawToChannelsAtRate(raw: Buffer, targetRate: number): { channels: Int16Array[]; sampleRate: number } {
  const repaired = repairWav(raw);
  const info = repaired.info;
  const parts = splitChannels(info, readPcm16(raw, info));
  return { channels: parts.map((c) => resample(c, info.sampleRate, targetRate)), sampleRate: targetRate };
}

/* ============================ 声道形态分析（纯函数，零 IO） ============================ */

export interface ChannelStat {
  /** 有声时长（秒）：帧 RMS 超过阈值的累计 */
  voicedSec: number;
  /** 有声帧数（100ms 帧） */
  voicedFrames: number;
  rms: number;
  peak: number;
  /** 浊音帧基频中位数（Hz）；无浊音帧为 null。只用于判定与事后排障 */
  f0MedianHz: number | null;
  /** 施加的归一化增益（封存后回填） */
  gain?: number;
}

/**
 * 声道形态判定的取值（数据层唯一真值，UI 不得自行推定）：
 *  - `separable-speakers` 两声道分属两个不同说话人（L=我方 / R=对方）⇒ 主档保留立体声
 *  - `duplicated`        两声道是同一内容的复制 ⇒ 降单声道，不白付一倍体积
 *  - `one-sided`         只有一路有声（activeChannel 指出是哪路）
 *  - `mixed-in-both`     两路都有声但内容高度相关/同音高 ⇒ 分轨无价值，降单声道
 *  - `silent`            全部在阈值以下（**有字节但没声音**，必须告警）
 */
export type ChannelVerdict = 'separable-speakers' | 'duplicated' | 'one-sided' | 'mixed-in-both' | 'silent';

export interface ChannelAnalysis {
  sampleRate: number;
  durationSec: number;
  channels: ChannelStat[];
  /** 全流最响一声道的有声时长（秒）——各声道值在 channels[] 里，这是跨声道最大值 */
  voicedSec: number;
  /** 两路同时有声的秒数（真实重叠，不是“输出长减主路长”这种假指标） */
  overlapSec: number;
  /** 只在**有声样本**上算的两路相同样本比（静音段两边都是 0，计入会把假 duplicated 抬到 1） */
  identicalRatio: number;
  /** 归一化互相关（lag 0） */
  correlation: number;
  verdict: ChannelVerdict;
  /** verdict=one-sided 时有声的那一路下标 */
  activeChannel: number | null;
  /**
   * 每声道的基频序列（整流等步长取样，单位 Hz）。
   * 只供串音检测与事后排障复用，**不得整块写进 integrity_json**（体积无界）。
   */
  f0Series: number[][];
}

/** 有声帧阈值：−55dBFS 与噪声地板经验值，写死为常量便于单测 */
const VOICE_FLOOR_RMS = 290;
/** 基频探测在整个流上**均匀**最多取这么多帧（不是只看开头：串音可能发生在任何时段） */
const F0_MAX_FRAMES = 200;

/** 100ms 帧的每声道统计 + 真实重叠 */
function frameStats(channels: Int16Array[], rate: number): { stats: ChannelStat[]; overlapSec: number; perVoiced: boolean[][] } {
  const frame = Math.max(1, Math.round(rate * 0.1));
  const nFrames = Math.floor(Math.min(...channels.map((c) => c.length), Infinity) / frame);
  const perVoiced: boolean[][] = channels.map(() => new Array<boolean>(nFrames).fill(false));
  const stats: ChannelStat[] = [];
  for (let c = 0; c < channels.length; c++) {
    let sum = 0, peak = 0, voiced = 0;
    const x = channels[c];
    for (let f = 0; f < nFrames; f++) {
      let e = 0;
      for (let i = 0; i < frame; i++) {
        const v = x[f * frame + i];
        e += v * v;
        const a = v < 0 ? -v : v;
        if (a > peak) peak = a;
      }
      const rms = Math.sqrt(e / frame);
      const on = rms > VOICE_FLOOR_RMS;
      perVoiced[c][f] = on;
      if (on) voiced++;
      sum += rms;
    }
    stats.push({ voicedSec: (voiced * frame) / rate, voicedFrames: voiced, rms: Math.round(sum / Math.max(1, nFrames)), peak, f0MedianHz: null });
  }
  let overlap = 0;
  for (let f = 0; f < nFrames; f++) if (perVoiced.every((v) => v[f])) overlap++;
  return { stats, overlapSec: (overlap * frame) / rate, perVoiced };
}

/** 自相关找基频（60–400Hz）；帧太轻或无显著周期返回 null */
function frameF0(x: Int16Array, start: number, len: number, rate: number): number | null {
  const w = new Float64Array(len);
  let mean = 0;
  for (let i = 0; i < len; i++) mean += x[start + i];
  mean /= len;
  let e0 = 0;
  for (let i = 0; i < len; i++) { w[i] = x[start + i] - mean; e0 += w[i] * w[i]; }
  if (e0 / len < VOICE_FLOOR_RMS * VOICE_FLOOR_RMS) return null;
  const lo = Math.max(2, Math.floor(rate / 400)), hi = Math.min(Math.floor(rate / 60), len - 8);
  let best = 0, bestLag = 0;
  for (let lag = lo; lag <= hi; lag++) {
    let ac = 0;
    for (let i = 0; i < len - lag; i++) ac += w[i] * w[i + lag];
    const v = ac / (e0 + 1e-9);
    if (v > best) { best = v; bestLag = lag; }
  }
  return best > 0.45 && bestLag > 0 ? rate / bestLag : null;
}

function median(nums: number[]): number | null {
  if (!nums.length) return null;
  const a = [...nums].sort((p, q) => p - q);
  return Math.round(a[Math.floor(a.length / 2)]);
}

/**
 * 分析声道形态。入参是**已重采样到目标率的每声道数据**（保证开销有界）。
 * 测量本身必须能同时被 testCapture 与常规封存路径复用（不得一处算一套）。
 */
export function analyzeChannels(channels: Int16Array[], sampleRate: number): ChannelAnalysis {
  const len = Math.min(...channels.map((c) => c.length));
  const { stats, overlapSec } = frameStats(channels, sampleRate);
  // F0：在整个流上**均匀**取样（有界），同时为串音检测留好原始序列
  const f0Series: number[][] = [];
  for (let c = 0; c < channels.length; c++) {
    const series = pitchSeries(channels[c], sampleRate);
    f0Series.push(series);
    stats[c].f0MedianHz = median(series);
  }
  // 全流 lag-0 相关与相同样本比（只看至少一路有声的样本）
  let num = 0, dl = 0, dr = 0, same = 0, act = 0;
  for (let i = 0; i < len; i++) {
    const a = channels[0][i], b = channels.length > 1 ? channels[1][i] : a;
    num += a * b; dl += a * a; dr += b * b;
    if (Math.abs(a) > 64 || Math.abs(b) > 64) { act++; if (a === b) same++; }
  }
  const correlation = dl > 0 && dr > 0 ? num / Math.sqrt(dl * dr) : 0;
  const identicalRatio = act > 0 ? same / act : 0;
  const durationSec = len / sampleRate;
  const voiced = stats.map((s) => s.voicedSec);
  const maxV = Math.max(...voiced), minV = Math.min(...voiced);
  let verdict: ChannelVerdict;
  let activeChannel: number | null = null;
  if (maxV < 0.3) verdict = 'silent';
  else if (channels.length < 2) verdict = 'mixed-in-both';
  else if (identicalRatio > 0.9 || correlation > 0.97) verdict = 'duplicated';
  else if (minV < 0.2 * maxV && maxV > 0.5) {
    verdict = 'one-sided';
    activeChannel = voiced[0] >= voiced[1] ? 0 : 1;
  } else {
    const f = stats.map((s) => s.f0MedianHz);
    const both = f[0] != null && f[1] != null;
    const f0Apart = both ? Math.abs(f[0]! - f[1]!) / Math.max(f[0]!, f[1]!) > 0.12 : false;
    const indepEnvelope = correlation < 0.3 || overlapSec < 0.6 * minV;
    verdict = f0Apart || indepEnvelope ? 'separable-speakers' : 'mixed-in-both';
  }
  return { sampleRate, durationSec, channels: stats, voicedSec: Math.max(...voiced), overlapSec, identicalRatio: +identicalRatio.toFixed(3), correlation: +correlation.toFixed(3), verdict, activeChannel, f0Series };
}

/**
 * 基频序列：在整个流上**等步长**取至多 F0_MAX_FRAMES 个 100ms 帧，再做**邻帧一致性剔野**。
 * 步长用 `ceil`（不是 floor）：否则 660 帧只降到 stride=1 ⇒ 长通话把 CPU 花光；
 * 上限因此严格有界，而覆盖范围仍是全流。
 *
 * 邻帧剔野是 P2-2 的补丁：`frameF0` 只取“自相关最大的那个 lag”，没有谐波/连续性约束，
 * 所以同一个人的某一帧完全可能估成倍频（真人 240Hz ↔ 480Hz 跳一下）。
 * 一串这种跳变会让 2-均值聚类分出一个“假第二人”。真人轮流说话时音高是**成段稳定**的，
 * 而估计抖动是**逐帧翻转**的 ⇒ 保留“与相邻任一帧不成倍频/半倍频关系”的孤立估计。
 */
export function pitchSeries(x: Int16Array, sampleRate: number, frameMs = 100): number[] {
  const frame = Math.max(16, Math.round((sampleRate * frameMs) / 1000));
  const n = Math.floor(x.length / frame);
  const stride = Math.max(1, Math.ceil(n / F0_MAX_FRAMES));
  const raw: number[] = [];
  for (let f = 0; f < n; f += stride) {
    const g = frameF0(x, f * frame, frame, sampleRate);
    if (g !== null) raw.push(g);
  }
  // 不在这里过滤：`detectSpeakersInSeries` 自己会过，两处各过一次只会多删样本
  return raw;
}

/** 两个音高是否成倍频/半倍频关系（八度歧义域：1.85–2.15） */
function octaveRelated(a: number, b: number): boolean {
  const hi = Math.max(a, b), lo = Math.min(a, b);
  return lo > 0 && hi / lo >= 1.85 && hi / lo <= 2.15;
}

/**
 * 丢弃“孤立且与邻帧成倍频关系”的估计：两边邻居都不支持它、而它又恰好是邻居的
 * 倍频/半倍频 ⇒ 典型八度估计错误。真第二人讲话是成段的，不会只出现在一帧里。
 */
export function dropOctaneOutliers(series: number[]): number[] {
  if (series.length < 5) return series;
  const out: number[] = [];
  for (let i = 0; i < series.length; i++) {
    const prev = series[i - 1];
    const next = series[i + 1];
    const near = [prev, next].filter((v): v is number => typeof v === 'number');
    const isOctaveOfAll = near.length > 0 && near.every((v) => octaveRelated(series[i], v));
    const agreesWithAny = near.some((v) => !octaveRelated(series[i], v));
    if (isOctaveOfAll && !agreesWithAny) continue;
    out.push(series[i]);
  }
  return out;
}

/* ============================ 串音（第二说话人）检测 ============================ */

export interface SpeakerCluster {
  centerHz: number;
  frames: number;
  /** 占浊音帧的比例 */
  share: number;
}

export interface SpeakerDetection {
  /** 参与统计的浊音帧数 */
  framesSampled: number;
  /** 0–2 个簇（按中心频率升序） */
  clusters: SpeakerCluster[];
  /** 两簇中心的分离度（高/低），不足两簇时为 0 */
  separation: number;
  /**
   * 实测到**两个基频可分开的说话人**。
   * 阀值见 SPEAKER_SEP_MIN：只能抓住音高差足够大的两人（典型男女声），
   * 同性别两人测不出来——所以它只配叫「疑似」，不得当作“确定录到双方”。
   */
  twoSpeakers: boolean;
}

/** 两簇中心至少要分开 1.6 倍（≈ 8 半音）才敢报“疑似串音”（真机标定值，见单测注释） */
export const SPEAKER_SEP_MIN = 1.6;
/** 每一簇的最小支持度：帧数与占比同时达标，防“零星噪声帧造出假第二人” */
const SPEAKER_MIN_FRAMES = 12;
const SPEAKER_MIN_SHARE = 0.15;
/**
 * 少于这么多浊音帧就**没有结论**（≈2.4 秒人声）。导出是给 UI 用的：
 * “测了、没检出”与“样本不够、没测出来”在质证时是两回事，不得共用一句话。
 */
export const SPEAKER_MIN_TOTAL = 24;

function logMedian(a: number[]): number {
  const b = [...a].sort((p, q) => p - q);
  return b[Math.floor(b.length / 2)] ?? Number.NaN;
}

/** 2 均值聚类的单簇退化输出（分不开就不硬分） */
function singleCluster(v: number[], centerLog: number): SpeakerDetection {
  return {
    framesSampled: v.length,
    clusters: [{ centerHz: Math.round(2 ** centerLog), frames: v.length, share: 1 }],
    separation: 0,
    twoSpeakers: false,
  };
}

/**
 * 串音检测：在**一段音频**里找“是否存在两个基频可分开的说话人”。
 *
 * 算法：100ms 帧自相关取基频 → **log2 音高域** 2-均值聚类
 * （按下标切半初始化 ⇒ 两簇必非空；再按几何中点迭代 25 次）。
 * 真机标定（X:\电话录音 三份 raw，16k 重采样后统计）：
 *  - 只含对端 IVR（女声）的 66.3s 件：单声道 mix 分簇 195Hz×0.51 / 286Hz×0.49，**sep=1.46** → 不报
 *    （用户主诉“只听到机器人”，所以这条必须是 false，否则就是假告警）
 *  - 把同一通里确实存在的两路（L 我方男声 122Hz + R 对端 IVR 239Hz）求均值，
 *    **sep=1.84**、占比 0.38/0.62 → 报
 *  - 单人男声路 113/137Hz（sep=1.21）、单人女声路 205/271Hz（sep=1.32）→ 不报
 * 已知边界：音高差小于 ≈8 半音（同性别、尤其两个成年男声）分不出来。
 */
export function detectSpeakersInSeries(series: number[]): SpeakerDetection {
  // 先过一道邻帧一致性：否则“同一个人被估成 240/480 跳变”会被分出一个假第二人（评审 P2-2）
  const v = dropOctaneOutliers(series.filter((x) => Number.isFinite(x) && x > 0));
  if (v.length < SPEAKER_MIN_TOTAL) {
    return { framesSampled: v.length, clusters: [], separation: 0, twoSpeakers: false };
  }
  const logs = v.map((f) => Math.log2(f)).sort((p, q) => p - q);
  // 初始化用 5%/95% 分位（不是“按下标切半后取中位数”）：簇不平衡时（如 60 帧 vs 240 帧）
  // 下标切出的“下半”仍被多数簇占满，两个中心会算成同一个值而退化为单簇。
  const pct = (p: number): number => logs[Math.min(logs.length - 1, Math.max(0, Math.floor(logs.length * p)))];
  let a = pct(0.05);
  let b = pct(0.95);
  if (!(b > a)) return singleCluster(v, pct(0.5));
  for (let it = 0; it < 25; it++) {
    const mid = (a + b) / 2;
    const g1 = logs.filter((l) => l <= mid);
    const g2 = logs.filter((l) => l > mid);
    if (!g1.length || !g2.length) break;
    const na = logMedian(g1);
    const nb = logMedian(g2);
    if (na === a && nb === b) break;
    a = Math.min(na, nb);
    b = Math.max(na, nb);
  }
  const mid = (a + b) / 2;
  const nLow = logs.filter((l) => l <= mid).length;
  const nHigh = logs.length - nLow;
  if (!nLow || !nHigh) return singleCluster(v, a);
  const clusters: SpeakerCluster[] = [
    { centerHz: Math.round(2 ** a), frames: nLow, share: +(nLow / logs.length).toFixed(3) },
    { centerHz: Math.round(2 ** b), frames: nHigh, share: +(nHigh / logs.length).toFixed(3) },
  ];
  const separation = +(2 ** (b - a)).toFixed(3);
  const twoSpeakers =
    separation >= SPEAKER_SEP_MIN &&
    clusters.every((c) => c.frames >= SPEAKER_MIN_FRAMES && c.share >= SPEAKER_MIN_SHARE);
  return { framesSampled: logs.length, clusters, separation, twoSpeakers };
}

/** 对一段 PCM 直接做串音检测（内部走与 analyzeChannels 同一基频算法） */
export function detectSpeakers(samples: Int16Array, sampleRate: number): SpeakerDetection {
  return detectSpeakersInSeries(pitchSeries(samples, sampleRate));
}

/**
 * `coverage` = **管线口径**：这条主档是从哪条通路、以什么声道形态产出的。
 * 它**不回答“里面有没有我方声音”**——那是 `selfBleedSuspected`（串音实测）的职责。
 *
 * 决策 C（用户 2026-09-12 拍板，docs/通话录音真机缺陷诊断-2026-09-11.md 末节）：
 * 两个字段必须各说各事、界面上同时呈现。既不得只写 `peer-only`（把实测到的串音藏起来），
 * 也不得只写 `duplicated-mono`/`both-mixed`（拿一个测量结果去冒充分支口径，
 * 真机复算证明这会把“其实只有对端 IVR”的行说成“双方混在一轨”）。
 *
 * 历史值（仅存量行，新数据不再写）：`duplicated-mono`、`mixed-self-peer`、`peer + mic-file`。
 */
export type CoverageCaliber =
  | 'peer-only'        // 单条对端侧通路降成的单声道主档
  | 'self-only'        // 单条我方侧通路（mic / voice-call-uplink，或实测只有 L 那一路有声）
  | 'stereo-self-peer' // 实测可分离且主档保留双声道：L=我方 / R=对方
  | 'both-mixed'       // 实测可分离但被强制降成单声道 ⇒ 两方真混在一轨
  | 'silent';          // 有字节、无声音

/** 我方侧通路：口径直接由采集源定，不靠内容推定 */
const SELF_SIDE_SOURCES = new Set(['mic', 'voice-call-uplink']);

export interface CoverageVerdict {
  coverage: CoverageCaliber;
  /**
   * 仅在 `coverage === 'peer-only'` 时有意义：实测该单声道内容里存在
   * **两个基频可分开的说话人** ⇒ 对端通路里疑似串进了我方声音。
   * 口径上它仍是“仅对端通道”，不得因为这一面旗标就改口说“双向录音”。
   */
  selfBleedSuspected?: boolean;
  /** 串音实测证据（未测时为 null） */
  bleed: SpeakerDetection | null;
}

/**
 * 拆双字段：管线口径 + 串音检测。**这是 coverage 的唯一出口**，
 * 服务层与 UI 一律不得自行推定（“以为只录到对方”就是推定出来的错判）。
 */
export function describeCoverage(input: {
  analysis: Pick<ChannelAnalysis, 'verdict' | 'activeChannel'>;
  source: string;
  layout: 'mono' | 'stereo';
  bleed?: SpeakerDetection | null;
}): CoverageVerdict {
  const { analysis: a, source, layout } = input;
  const bleed = input.bleed ?? null;
  // 非“仅对端通路”的口径下串音判定没有意义（两方已分轨、或整条就是我方那一路），
  // 连证据一起不写：写了就会得出“旗标 false 但库里躺着两个簇”的自相矛盾行。
  const noBleed = (coverage: CoverageCaliber): CoverageVerdict => ({ coverage, bleed: null });
  if (a.verdict === 'silent') return noBleed('silent');
  if (layout === 'stereo') return noBleed('stereo-self-peer');
  if (SELF_SIDE_SOURCES.has(source)) return noBleed('self-only');
  // 约定：voice-call 家族里 L=上行（我方）、R=下行（对方）；整条只有一路有声时，
  // 口径就是“HAL 只给到了那一侧”。
  if (a.verdict === 'one-sided' && a.activeChannel === 0) {
    return noBleed('self-only');
  }
  // auto 模式下可分离内容一定保留为立体声；走到单声道 + 可分离只可能是上层强制降轨
  if (a.verdict === 'separable-speakers') return noBleed('both-mixed');
  // 三态：浊音帧不足 SPEAKER_MIN_TOTAL 时 **没有结论**（undefined），不得写成 false：
  // “测了没检出”与“样本不够、没测出来”在质证时是两回事（评审 P1-1）。
  const measured = !!bleed && bleed.framesSampled >= SPEAKER_MIN_TOTAL;
  return {
    coverage: 'peer-only',
    selfBleedSuspected: measured ? bleed.twoSpeakers : undefined,
    bleed,
  };
}

/** Buffer → 声道分析（解析失败返回 null，调用方如何处理由上层决定） */
export function analyzeWavBuffer(buf: Buffer, targetRate = 16000): ChannelAnalysis | null {
  try {
    const { channels, sampleRate } = rawToChannelsAtRate(buf, targetRate);
    return analyzeChannels(channels, sampleRate);
  } catch {
    return null;
  }
}

/* ============================ 话单缺口判定（阈值口径单一出处） ============================ */

/** 实收比话单少多少秒**以内**仍属静音期正常差（唯一阈值出处，D7-1 评审 P1-1 收编三处拷贝） */
export const BILL_GAP_TOLERANCE_SEC = 3;

/**
 * 「话单缺口需要人工留意」判定的唯一出口（口径/阈值类判定放本文件，同 describeCoverage 先例）。
 * `mismatchSec` = 话单时长 − 实收时长（数值本身由 store.mismatchSec 单源提供）：
 *  - null / undefined / 非有限数 = 无法比较 → false；
 *  - 负差（实收比话单长）不是"缺口"（多为话单挂错/墙钟误差）→ false；
 *  - 判定为**严格大于**阈值：恰等于容差值不告警。
 */
export function billGapWarns(mismatchSec: number | null | undefined): boolean {
  return (
    typeof mismatchSec === 'number' &&
    Number.isFinite(mismatchSec) &&
    mismatchSec > BILL_GAP_TOLERANCE_SEC
  );
}

/**
 * 面向用户的缺口句模板（**句子本体唯一出处**；各布局只允许加自己的前后缀语境，
 * 不得重抄句子）。非缺口/无法比较 → 空串（与 billGapWarns 成对使用）。
 */
export function billGapSentence(mismatchSec: number | null | undefined): string {
  if (mismatchSec == null || !billGapWarns(mismatchSec)) return '';
  return `实收音频比话单少 ${Math.round(mismatchSec)} 秒`;
}

/* ============================ 分帧增益 + 限幅 ============================ */

export interface AdaptiveGainOptions {
  /** 目标帧 RMS（dBFS），默认 −20 */
  targetDbfs?: number;
  /** 单帧最大提升量（dB），默认 +18：再轻也不无限抬，不然底噪会被拉出来 */
  maxGainDb?: number;
  /** 最大衰减（dB），默认 −12：已经轻到阈值下的帧不靠它抬，避开数字静音被拉成噪声 */
  minGainDb?: number;
  /** 帧长 ms，默认 50 */
  frameMs?: number;
  /** 帧间增益平滑（单极点系数，0=不平滑），默认 0.35。防“呼吸感” */
  smooth?: number;
}

export interface GainResult {
  samples: Int16Array;
  peakBefore: number;
  peakAfter: number;
  /** 实际用过的最大/最小线性增益，写进 integrity 供事后校听 */
  gainApplied: { min: number; max: number };
}

/**
 * 分帧独立增益 + 限幅。
 *
 * 为什么不用整条流一个峰值增益：实测 L(RMS 484) 与 R(RMS 897) 共存于一条流，
 * 共用增益时轻的一路永久比响的一路低 ~5dB；而单路内部的强弱差（IVR 播报
 * vs 人声应答）也比 10dB 大。整条归一化只照最大峰值，安静句段依旧埋着。
 * 这里逐帧算增益并平滑夹到 ±18/−12dB，最后用硬限幅兼并刹住尖峰。
 */
export function applyAdaptiveGain(samples: Int16Array, sampleRate: number, opts: AdaptiveGainOptions = {}): GainResult {
  const targetDb = opts.targetDbfs ?? -20;
  const maxGain = Math.pow(10, (opts.maxGainDb ?? 18) / 20);
  const minGain = Math.pow(10, (opts.minGainDb ?? -12) / 20);
  const frame = Math.max(16, Math.round((sampleRate * (opts.frameMs ?? 50)) / 1000));
  const smooth = Math.max(0, Math.min(0.95, opts.smooth ?? 0.35));
  const target = Math.pow(10, targetDb / 20) * 32767;
  const ceiling = 32000; // 软限幅天花板，留出余量避免写 Int16 时绕负
  let peakBefore = 0, peakAfter = 0, gMin = Infinity, gMax = 0;
  const out = new Int16Array(samples.length);
  let prev = 1;
  for (let start = 0; start < samples.length; start += frame) {
    const end = Math.min(samples.length, start + frame);
    let e = 0, fpk = 0;
    for (let i = start; i < end; i++) {
      const v = samples[i];
      e += v * v;
      const a = v < 0 ? -v : v;
      if (a > fpk) fpk = a;
      if (a > peakBefore) peakBefore = a;
    }
    const rms = Math.sqrt(e / (end - start));
    // 安静帧不抬：否则把数字静音/底噪拉成人造噪声，ASR 更容易出幻觉词
    let want = rms > VOICE_FLOOR_RMS ? target / rms : 1;
    want = Math.max(minGain, Math.min(maxGain, want));
    // 预限幅：抬完不能越天花板
    const room = fpk > 0 ? ceiling / fpk : 1;
    want = Math.min(want, room);
    const g = prev * smooth + want * (1 - smooth);
    prev = g;
    if (g < gMin) gMin = g;
    if (g > gMax) gMax = g;
    for (let i = start; i < end; i++) {
      // 软限幅：小信号原样过，接近天花板时逐次压缩（tanh 形）而非直接削平
      let v = samples[i] * g;
      const a = v > 0 ? v : -v;
      if (a > ceiling) v = (v / a) * (ceiling + (a - ceiling) * 0.25 * (1 - Math.min(1, (a - ceiling) / ceiling)));
      const cl = Math.max(-32768, Math.min(32767, Math.round(v)));
      out[i] = cl;
      const ca = cl < 0 ? -cl : cl;
      if (ca > peakAfter) peakAfter = ca;
    }
  }
  return { samples: out, peakBefore, peakAfter, gainApplied: { min: +(Number.isFinite(gMin) ? gMin : 1).toFixed(3), max: +gMax.toFixed(3) } };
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

/**
 * 多条 PCM WAV 按序拼接为一条（D7-6 断连重启的分段拼接；纯函数，零 IO）。
 *
 * 语义纪律（计划文档 §6 D7-6 基线 1/2）：
 *  - **只顺序连接 PCM 样本，零填充**：段与段之间的墙钟缺口（gap）不进入音频——
 *    缺口是数据缺失，补零＝冒充真实时间的伪造静音，禁止；
 *  - 不修改任何输入 buffer（各段原始件独立留存的契约由调用方的落盘侧保证）；
 *  - 全部段的采样率/声道数/位深必须一致（同一通话同一采集源的正常形态），不一致即抛
 *    `WavFormatError`——拼接数学没有"猜格式"的余地，静默混格式是最坏行为。
 *
 * 可用字节一律走 `parseWav.dataUsable`（不信任头部声明长度，同解析层的既有纪律）。
 */
export function concatWavPcm(bufs: Buffer[]): Buffer {
  if (!bufs.length) throw new WavFormatError('拼接段列表为空');
  const infos = bufs.map((b) => parseWav(b));
  const first = infos[0];
  for (let i = 1; i < infos.length; i++) {
    const x = infos[i];
    if (x.sampleRate !== first.sampleRate || x.channels !== first.channels || x.bitDepth !== first.bitDepth) {
      throw new WavFormatError(
        `分段格式不一致，无法拼接：段1 ${first.sampleRate}Hz/${first.channels}ch/${first.bitDepth}bit，` +
        `段${i + 1} ${x.sampleRate}Hz/${x.channels}ch/${x.bitDepth}bit`,
      );
    }
  }
  const parts = infos.map((info, k) => readPcm16(bufs[k], info));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Int16Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return encodeWav(out, first.sampleRate, first.channels);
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

/* ==================== 发声片段切分（对话式转写的切片依据） ==================== */

export interface VoicedRunOpts {
  /** 帧长 ms，默认 100 */
  frameMs?: number;
  /** 判定有声的帧 RMS 阈值（与声道分析同一个噪声地板常量） */
  floorRms?: number;
  /** 短于这么长的片段丢弃（秒）：低于 0.3s 基本只有“喂/吹”声，ASR 也不稳 */
  minSec?: number;
  /** 间隔小于此值的相邻片段合并（秒）：一句话里的微停不应拆成两句 */
  mergeGapSec?: number;
  /** 片段两头各延长的缓冲（秒）：句首句尾弱音容易被帧阈值切掉 */
  padSec?: number;
}

export interface VoicedRun { startSec: number; endSec: number }

/**
 * 按帧能量把一条单声道数据切成“有人在说话”的片段。
 *
 * 为什么需要：MiMo ASR **不返时间戳**（只有 content 文本），“谁先说、说了多久”
 * 只能由切片位置定：一片 = 一个时间坐标。所以切分必须在送 ASR 前做，
 * 而不能指望从结果里反推。本函数零 IO、纯计算，可直接单测。
 */
export function splitVoicedRuns(samples: Int16Array, sampleRate: number, opts: VoicedRunOpts = {}): VoicedRun[] {
  const frameMs = opts.frameMs ?? 100;
  const floor = opts.floorRms ?? VOICE_FLOOR_RMS;
  const minSec = opts.minSec ?? 0.3;
  const mergeGap = opts.mergeGapSec ?? 0.45;
  const pad = opts.padSec ?? 0.12;
  const frame = Math.max(16, Math.round((sampleRate * frameMs) / 1000));
  const nFrames = Math.floor(samples.length / frame);
  const totalSec = samples.length / sampleRate;
  /**
   * 一个帧 = `frameMs` 毫秒 ⇒ 帧下标转秒要乘 `frameMs/1000`。
   * 写成 `sampleRate / frameMs`（=160）会把时间轴压短 16 倍：314 帧的 31.4 秒
   * 会变成“2 秒里两段”，气泴时间全错。用真机主档算出来的（X:\电话录音 08:29 那通）。
   */
  const secPerFrame = frameMs / 1000;
  const runs: VoicedRun[] = [];
  let start = -1;
  for (let f = 0; f < nFrames; f++) {
    let e = 0;
    for (let i = 0; i < frame; i++) {
      const v = samples[f * frame + i];
      e += v * v;
    }
    const on = Math.sqrt(e / frame) > floor;
    if (on && start < 0) start = f;
    if ((!on || f === nFrames - 1) && start >= 0) {
      const end = f;
      const s0 = Math.max(0, start * secPerFrame - pad);
      const s1 = Math.min(totalSec, (end + 1) * secPerFrame + pad);
      const last = runs[runs.length - 1];
      if (last && s0 - last.endSec <= mergeGap) {
        last.endSec = s1;
      } else {
        runs.push({ startSec: s0, endSec: s1 });
      }
      start = -1;
    }
  }
  return runs.filter((r) => r.endSec - r.startSec >= minSec);
}

/**
 * 从（可能是立体声的）WAV 里取**单声道**的某一段时间，产出独立可送的 16bit WAV。
 * 对话式转写就靠它逐句送：不用先拆文件再切时间，也不得把另一声道的内容送进去
 * （混音后两个声道的语音会互相干扰，ASR 会把两边的字捣成一团）。
 *
 * 单次调用 = 一次整份解码（`rawToChannelsAtRate`）。**批量切 N 段必须改用
 * `prepareChannelSource` + `sliceFromSource`**，否则就是 N 次全量解码：
 * 90 秒 48k 立体声主档 × 60 段，等于把同一份文件拆了 60 遍。
 */
export function channelSliceWav(buf: Buffer, ch: 0 | 1, startSec: number, endSec: number, targetRate?: number): Buffer {
  return sliceFromSource(prepareChannelSource(buf, targetRate), ch, startSec, endSec);
}

/** 已解码到目标采样率的**每声道**采样：切片 N 段只解码一次的载体（纯数据，只读不改） */
export interface ChannelSource {
  channels: Int16Array[];
  sampleRate: number;
}

/**
 * 主档 → `ChannelSource`（一次解码）。对话式转写 60 段共用同一个 source。
 * 语义与 `channelSliceWav` 的解析口径完全一致（同一个 `rawToChannelsAtRate`）。
 */
export function prepareChannelSource(raw: Buffer, targetRate = 16000): ChannelSource {
  const { channels, sampleRate } = rawToChannelsAtRate(raw, targetRate);
  return { channels, sampleRate };
}

/**
 * 从已解码的 source 切一段 → 独立可播单声道 WAV。
 * 边界钳制与 `channelSliceWav` 逐字一致（左端 ≥0、右端 ≥from+1 且不超声道长度），
 * 因此终点早于起点时仍能切出至少 1 个采样；**但起点本身已越过文件末尾时**
 * 右端被长度钳住 ⇒ 产出 0 长片段（既有行为，改前改后相同；调用方按 base64 上限兜底）。
 */
export function sliceFromSource(src: ChannelSource, ch: 0 | 1, startSec: number, endSec: number): Buffer {
  const channelData = src.channels[ch] ?? src.channels[0];
  const from = Math.max(0, Math.floor(startSec * src.sampleRate));
  const to = Math.min(channelData.length, Math.max(from + 1, Math.floor(endSec * src.sampleRate)));
  return encodeWav(channelData.subarray(from, to), src.sampleRate, 1);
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
