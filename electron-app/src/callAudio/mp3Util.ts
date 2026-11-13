/**
 * 纯 MP3 帧能力（**零 IO 单源**，M2 2026-11-13 老机型兼容）：帧头解析、帧遍历、
 * 时长探测（probeMp3，自 M1 `miuiRecorder.ts` 收编——行为逐字节不变，原 import 路径经
 * miuiRecorder 转发保持不动）与**按 MP3 帧边界切分**（splitMp3ByDuration）。
 *
 * 为什么必须单源：M1 的 probeMp3 与 M2 的切片都要同一张 bitrate/采样率表与同一个
 * 帧头谓词；两处各写一遍是 CLAUDE.md「一件事只允许一个出处」明令禁止的（本仓已两次
 * 靠评审才捞回来）。帧长表来源：ISO 11172-3 / ISO 13818-3（评审 P2 修正过
 * MPEG-2.5 中间档 12000≠12250，勿回退）。
 *
 * 用途边界（红线）：
 *  - 只解析帧头算边界，**不解码音频**（无第三方依赖、无 Python——宪法②）；
 *  - 切分产物只在用户自配 key 的 ASR 请求里出站（宪法①既有通道，不开新端点）；
 *  - 末尾残帧/ID3v1 尾巴**保留进最后一片**（不丢字节；帧数与时长只计完整帧）。
 */

/** MPEG-1 Layer III 帧头 bitrate 索引表（idx 1..14；0=free、15=bad） */
const BITRATE_MPEG1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
/** MPEG-2 / 2.5 Layer III */
const BITRATE_MPEG2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const SR_MPEG1 = [44100, 48000, 32000];
const SR_MPEG2 = [22050, 24000, 16000];
/** MPEG-2.5 中间档＝**12000**（评审 P2：旧值 12250 不在 ISO 11172/ISO 13818-3 表上） */
const SR_MPEG25 = [11025, 12000, 8000];
const MAX_FRAMES = 2_000_000;

export interface Mp3FrameInfo {
  frameLen: number;
  samplesPerFrame: number;
  sampleRate: number;
  bitrateKbps: number;
  channels: 1 | 2;
  /** 本帧时长（秒）＝ samplesPerFrame / sampleRate */
  durationSec: number;
}

/** 解析一个候选帧头（pos 处 ≥4 字节）；非法 ⇒ null。语义与 M1 私有实现逐字节一致。 */
export function readMp3FrameHeader(buf: Buffer, pos: number): Mp3FrameInfo | null {
  const b1 = buf[pos + 1];
  const b2 = buf[pos + 2];
  const b3 = buf[pos + 3];
  // 版本 2bit：11=MPEG1, 10=MPEG2, 00=MPEG2.5, 01=保留
  const ver = (b1 >> 3) & 0x03;
  if (ver === 1) return null;
  // 层 2bit：只收 Layer III（01）；本工具面对的 MIUI 产物恒为 L3
  const layer = (b1 >> 1) & 0x03;
  if (layer !== 0x01) return null;
  const brIdx = (b2 >> 4) & 0x0f;
  const srIdx = (b2 >> 2) & 0x03;
  const pad = (b2 >> 1) & 0x01;
  if (srIdx === 0x03 || brIdx === 0 || brIdx === 0x0f) return null; // free 头不可算长度
  const brTable = ver === 3 ? BITRATE_MPEG1_L3 : BITRATE_MPEG2_L3;
  const srTable = ver === 3 ? SR_MPEG1 : ver === 2 ? SR_MPEG2 : SR_MPEG25;
  const bitrate = brTable[brIdx];
  const sampleRate = srTable[srIdx];
  const samplesPerFrame = ver === 3 ? 1152 : 576;
  const frameLen = Math.floor((samplesPerFrame / 8) * bitrate * 1000 / sampleRate) + pad;
  if (!(frameLen >= 24)) return null;
  const mode = (b3 >> 6) & 0x03;
  return {
    frameLen,
    samplesPerFrame,
    sampleRate,
    bitrateKbps: bitrate,
    channels: mode === 3 ? 1 : 2,
    durationSec: samplesPerFrame / sampleRate,
  };
}

/**
 * 帧数据区：跳过 ID3v2 头，剥离 ID3v1 尾标。返回 [start, end)。
 * 与 M1 probeMp3 的内联处理逐字节一致（含 footer 判定与 `end - start > 128` 前提）。
 */
function mp3ScanRegion(buffer: Buffer): { start: number; end: number } {
  let start = 0;
  // ID3v2：'ID3' + ver + flags + synchsafe size
  if (buffer.length >= 10 && buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33) {
    const size =
      ((buffer[6] & 0x7f) << 21) |
      ((buffer[7] & 0x7f) << 14) |
      ((buffer[8] & 0x7f) << 7) |
      (buffer[9] & 0x7f);
    const footer = buffer[3] >= 4 && (buffer[5] & 0x10) !== 0 ? 10 : 0;
    start = 10 + size + footer;
  }
  let end = buffer.length;
  // ID3v1：尾部 128 字节 'TAG'
  if (end - start > 128 && buffer[end - 128] === 0x54 && buffer[end - 127] === 0x41 && buffer[end - 126] === 0x47) {
    end -= 128;
  }
  return { start, end };
}

export interface Mp3WalkedFrame extends Mp3FrameInfo {
  /** 帧头在整段 buffer 中的字节偏移 */
  pos: number;
}

export interface Mp3WalkResult {
  /** ID3v2 之后的帧区起点（含被 resync 跳过的噪声字节） */
  regionStart: number;
  /** 帧区终点（剥 ID3v1 后） */
  regionEnd: number;
  /** 完整帧序列（偏移升序） */
  frames: Mp3WalkedFrame[];
  /** 末尾帧不完整（截断）⇒ true；帧数只计完整帧 */
  truncated: boolean;
}

/**
 * 遍历全部完整帧（probeMp3 与 splitMp3ByDuration 的**共同内核**）。
 * 语义与 M1 probeMp3 的 while 循环逐字节一致：非法同步点 resync、末尾不完整帧
 * 停止遍历并标 truncated、MAX_FRAMES 保险闸。
 */
export function walkMp3Frames(buffer: Buffer | null | undefined): Mp3WalkResult {
  const empty: Mp3WalkResult = { regionStart: 0, regionEnd: 0, frames: [], truncated: false };
  if (!buffer || buffer.length < 4) return empty;
  const { start, end } = mp3ScanRegion(buffer);
  const frames: Mp3WalkedFrame[] = [];
  let pos = start;
  let truncated = false;
  while (pos + 4 <= end && frames.length < MAX_FRAMES) {
    const b0 = buffer[pos];
    const b1 = buffer[pos + 1];
    const syncOk = b0 === 0xff && (b1 & 0xe0) === 0xe0;
    const hdr = syncOk ? readMp3FrameHeader(buffer, pos) : null;
    if (!hdr) {
      // 找下一个同步点（跳过 ID3 残块/噪声字节；正常流里几乎不进这里）
      let next = pos + 1;
      while (next + 4 <= end && !(buffer[next] === 0xff && (buffer[next + 1] & 0xe0) === 0xe0)) next++;
      if (next + 4 > end) break;
      pos = next;
      continue;
    }
    if (pos + hdr.frameLen > end) {
      truncated = true; // 末尾帧不完整：截断件，只计已完整的帧
      break;
    }
    frames.push({ pos, ...hdr });
    pos += hdr.frameLen;
  }
  return { regionStart: start, regionEnd: end, frames, truncated };
}

/* ==================== 时长探测（M1 probeMp3，收编后行为不变） ==================== */

export interface MiuiMp3Probe {
  durationSec: number;
  sampleRate: number;
  /** 1=单声道（MIUI 自动录音恒为此值，但按帧头 mode 位实测写） */
  channels: 1 | 2;
  /** 首帧头声明码率 kbps（CBR 即全程；VBR 时是标称值，时长仍按逐帧累加） */
  bitrateKbps: number;
  frameCount: number;
  /** 末尾帧不完整（截断）⇒ true；帧数只计完整帧 */
  truncated: boolean;
}

/**
 * MP3 探测：跳过 ID3v2 头，剥离 ID3v1 尾标，遍历 Layer III 帧头累加时长。
 * CBR/VBR 都按帧头逐帧计算（时长＝Σ samplesPerFrame/sampleRate）。
 * 一个完整帧都数不出来 ⇒ null（调用方如实呈现，绝不猜时长）。
 */
export function probeMp3(buffer: Buffer | null | undefined): MiuiMp3Probe | null {
  const w = walkMp3Frames(buffer);
  if (w.frames.length === 0) return null;
  const first = w.frames[0];
  let durationSec = 0;
  for (const f of w.frames) durationSec += f.durationSec;
  // 首帧后仍一路有效，但流里若存在双采样率跳变（罕见），sampleRate 以首帧如实报
  return {
    durationSec: Math.round(durationSec * 1000) / 1000,
    sampleRate: first.sampleRate,
    channels: first.channels,
    bitrateKbps: first.bitrateKbps,
    frameCount: w.frames.length,
    truncated: w.truncated,
  };
}

/* ==================== 按帧边界切分（M2 外部 MP3 直接 ASR 用） ==================== */

export interface Mp3Slice {
  /** 该片原始字节（首片含 ID3v2/前导噪声，末片含末尾残帧与 ID3v1——零丢字节） */
  data: Buffer;
  /** 该片**完整帧**时长和（秒；不含末尾残帧——账与 probeMp3 同口径） */
  durationSec: number;
}

/**
 * 按 MP3 **帧边界**把整段切成若干 ≤maxSec 的片（CBR/VBR 都按帧头逐帧累加，绝不切进
 * 帧体——半截帧会被解码器丢弃或产生爆音）。规则：
 *  - 单帧就超上限时该片只装这一帧（不跨帧、不伪造静音补齐）；
 *  - `maxSec` 非有限数或 ≤0 ⇒ 不切，整段一片（调用方缺省参语义）；
 *  - 数不出完整帧（空/垃圾）⇒ 整段一片原样透传，**不假装切好**（时长记 0，
 *    由调用方的 probeMp3 门禁决定送不送）；
 *  - 全部片按序拼回 = 原 buffer（不变式，测试逐字节钉）。
 */
export function splitMp3ByDurationDetailed(buffer: Buffer, maxSec: number): Mp3Slice[] {
  if (!buffer || buffer.length === 0) return [];
  const w = walkMp3Frames(buffer);
  if (w.frames.length === 0) return [{ data: buffer, durationSec: 0 }];
  const limit = Number.isFinite(maxSec) && maxSec > 0 ? maxSec : Infinity;
  const out: Mp3Slice[] = [];
  let chunkStart = 0;
  let acc = 0;
  for (const f of w.frames) {
    // 1e-9 容差防浮点累加在整倍边界上的假越界（0.024×41 一类）
    if (acc > 0 && acc + f.durationSec - limit > 1e-9) {
      out.push({ data: buffer.subarray(chunkStart, f.pos), durationSec: acc });
      chunkStart = f.pos;
      acc = 0;
    }
    acc += f.durationSec;
  }
  // 末片吃到 buffer 结尾：保留/附带末尾残帧与 ID3v1（「末尾残帧可保留」裁决）
  out.push({ data: buffer.subarray(chunkStart), durationSec: acc });
  return out;
}

/** 任务书契约形状：只要字节片（时长账用 splitMp3ByDurationDetailed，同一实现单源） */
export function splitMp3ByDuration(buffer: Buffer, maxSec: number): Buffer[] {
  return splitMp3ByDurationDetailed(buffer, maxSec).map((s) => s.data);
}
