/**
 * 转写文本导出：行号 + 每句「录音位置」时分秒区间。
 *
 * 零依赖、零 IO：渲染层（复制/Blob 下载）与主进程（确定性落盘）共用同一份规则。
 * 数据来自 DialogueSegment——豆包 ASR 的时间戳是模型在完整音频上产出的真实语义边界；
 * MiMo 路径的坐标来自本地切片。两种来源这里都只做渲染。
 *
 * 时间语义（防误导硬规范）：区间是**录音文件内位置**，不是通话墙钟；
 * voice-call 源静音期不产帧，故文件时间与墙钟可能不一致——表头必须写明。
 */
import { orderSegments, speakerOf, type DialogueSegment } from './dialogue';

/** 秒 → 满位时钟 HH:MM:SS（导出与 SRT 共用；UI 角标仍用 dialogue.secToClock） */
export function secToHms(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(h)}:${p(m)}:${p(r)}`;
}

/** 毫秒 → SRT 时钟 HH:MM:SS,mmm */
export function msToSrtTime(ms: number): string {
  const v = Math.max(0, Math.round(ms));
  const h = Math.floor(v / 3_600_000);
  const m = Math.floor((v % 3_600_000) / 60_000);
  const s = Math.floor((v % 60_000) / 1000);
  const mmm = v % 1000;
  const p = (n: number, w = 2): string => String(n).padStart(w, '0');
  return `${p(h)}:${p(m)}:${p(s)},${p(mmm, 3)}`;
}

/** 表头元信息（缺省字段允许空串，渲染时跳过空行） */
export interface TranscriptHeaderInfo {
  caseNumber?: string;
  peerNumber?: string;
  /** 通话开始墙钟（可呈现文本） */
  callStartText?: string;
  /** 通话墙钟时长（可呈现文本） */
  callDurationText?: string;
  /** 录音文件名 */
  fileName?: string;
  /** 录音文件时长（可呈现文本） */
  fileDurationText?: string;
  deviceName?: string;
}

export interface LinedTranscriptOptions {
  header: TranscriptHeaderInfo;
  /** 行号位宽，默认 4（0001） */
  lineWidth?: number;
}

export interface TranscriptLine {
  no: number;
  startSec: number;
  endSec: number;
  ch: 0 | 1;
  speaker: string;
  text: string;
}

/** segments → 导出行（排序 + 空文本过滤） */
export function toTranscriptLines(segments: DialogueSegment[]): TranscriptLine[] {
  return orderSegments(segments)
    .filter((s) => s.text.trim())
    .map((s, i) => ({
      no: i + 1,
      startSec: s.startSec,
      endSec: s.endSec,
      ch: s.ch,
      speaker: speakerOf(s.ch),
      text: s.text.trim(),
    }));
}

function renderHeader(h: TranscriptHeaderInfo): string[] {
  const rows = [
    '通话录音转写',
    h.caseNumber ? `案号：${h.caseNumber}` : '',
    h.peerNumber ? `对方号码：${h.peerNumber}` : '',
    h.callStartText ? `通话开始：${h.callStartText}${h.callDurationText ? `（时长 ${h.callDurationText}）` : ''}` : '',
    h.fileName ? `录音文件：${h.fileName}${h.fileDurationText ? `（文件时长 ${h.fileDurationText}）` : ''}` : '',
    h.deviceName ? `设备：${h.deviceName}` : '',
    '说明：下列时间为「录音位置」（相对录音文件；静音期不产帧，故与通话墙钟可能不一致）。',
  ];
  return rows.filter((r) => r.length > 0);
}

/**
 * 生成行式转写文本。tab 分隔，一行一句（一个发言片段）。
 * 调用方写文件时加 UTF-8 BOM（Windows 记事本兼容）。
 */
export function buildLinedTranscript(
  segments: DialogueSegment[],
  opts: LinedTranscriptOptions,
): { text: string; lines: TranscriptLine[] } {
  const lineWidth = opts.lineWidth ?? 4;
  const lines = toTranscriptLines(segments);
  const body = lines.map((l) => {
    const no = String(l.no).padStart(lineWidth, '0');
    return `${no}\t[${secToHms(l.startSec)}-${secToHms(l.endSec)}]\t${l.speaker}：${l.text}`;
  });
  return {
    text: [...renderHeader(opts.header), ''.padEnd(60, '-'), ...body].join('\n') + '\n',
    lines,
  };
}

/**
 * 生成 SRT 字幕。一个片段一条字幕（无说话人列：字幕里可含说话人前缀）。
 * partial 数据由调用方决定是否允许（只含成功片段）。
 */
export function buildSrt(segments: DialogueSegment[]): string {
  return toTranscriptLines(segments)
    .map((l) => {
      const startMs = Math.round(l.startSec * 1000);
      let endMs = Math.round(l.endSec * 1000);
      if (endMs <= startMs) endMs = startMs + 200;
      return `${l.no}\n${msToSrtTime(startMs)} --> ${msToSrtTime(endMs)}\n${l.speaker}：${l.text}`;
    })
    .join('\n\n') + '\n';
}
