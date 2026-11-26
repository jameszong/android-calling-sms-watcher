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
import {
  orderSegments,
  speakerAttributionNotice,
  speakerOf,
  type DialogueSegment,
  type SpeakerAttribution,
} from './dialogue';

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
  /**
   * 「已校订 N 句（最近一次 …）」审计行（D7-3A）。文本由
   * dialogue.correctionsAuditNote 单点产出，渲染层/主进程只透传不自造；缺省不加行。
   */
  correctionsNote?: string;
  /**
   * 说话人归属诚实度（P0-5）：提示文案唯一出处 = dialogue.speakerAttributionNotice；
   * full/undefined（旧 JSON）⇒ 不加行、文本逐字节不变；none/partial/not-requested ⇒ 加一行。
   * SRT 无表头概念，不受本字段影响。
   */
  speakerAttribution?: SpeakerAttribution;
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

/* ===================== 说话人命名（D-ASR 裁决 7：数据面红线 → 呈现面） ===================== */

/**
 * 片段里是否出现声纹聚类号：`rawSpeaker` 只在豆包**单声道聚类**模式产生
 * （asrQueue → utterancesToSegments('cluster')）。该模式下 ch 0/1 只是**首现序展示槽位**，
 * 聚类号不是身份结论——呈现/导出面严禁译成「我方/对方」（导出是出卷宗的外发材料，
 * 把聚类号写成「我方」就是把未经确认的身份暗示进证据材料）。
 * 同形谓词说明（修复轮 F-4，反向点名）：dialogue.segmentsToAsrText 内有一行**同形**
 * 谓词（用途=asr_text 整片投影，本函数=导出标签/表头注记）；刻意各存一份不合并——
 * dialogue 是本文件 import 的依赖底层，反向 import 成环。改判定口径须两处同改。
 */
export function hasClusterSegments(segments: Array<Pick<DialogueSegment, 'rawSpeaker'>>): boolean {
  return segments.some((s) => (s.rawSpeaker ?? '').trim() !== '');
}

/**
 * 导出行说话人标签：有聚类号 → 「说话人N」；无聚类号（物理声道立体声，
 * L=本端 R=对端 由 coverage 实测背书）→ dialogue.speakerOf。
 */
export function speakerLabelOfSegment(s: Pick<DialogueSegment, 'ch' | 'rawSpeaker'>): string {
  const raw = (s.rawSpeaker ?? '').trim();
  return raw ? `说话人${raw}` : speakerOf(s.ch);
}

/** 导出表头的聚类说明（仅当片段出现聚类号时追加；纯分轨立体声件不带，避免无意义的自我否定） */
export const CLUSTER_HEADER_NOTE =
  '说明：正文「说话人N」为模型声纹聚类所得编号，身份未经确认（无法据此判断哪一方是机主本人）。';

/**
 * 气泡侧的展示槽位命名（气泡载体 CallTranscriptDialogue 已在 D8-1 退役、本函数暂无活UI消费者，
 * 后续视图切换小卡若复活气泡须引本出处、不得另写一份；与导出行的「说话人N」同口径，
 * UI 面追加身份未确认注记）：
 *  - 槽位只含一个聚类号 → 「说话人N（身份待确认）」；
 *  - ≥3 簇时 toBubbles 按同 ch 合并会把多个聚类号并进同一槽 → 「多个说话人（身份待确认）」，
 *    不挑一个编号谎称该气泡只有一个说话人；
 *  - 聚类模式下槽位竟无有效聚类号（数据异常）→ 泛称「说话人（身份待确认）」，**不回落**我方/对方。
 */
export function clusterLabelForCh(segments: DialogueSegment[], ch: 0 | 1): string {
  const ids = new Set(
    segments
      .filter((s) => s.ch === ch && (s.rawSpeaker ?? '').trim() !== '')
      .map((s) => (s.rawSpeaker as string).trim()),
  );
  if (ids.size === 1) return `说话人${[...ids][0]}（身份待确认）`;
  if (ids.size > 1) return '多个说话人（身份待确认）';
  return '说话人（身份待确认）';
}

/**
 * 视图说话人标签（D7-1 提取为单一出处）：时间轴（CallTranscriptTimeline）图例与行钮文案都出自
 * 本函数；旧气泡图例（CallTranscriptDialogue，D8-1 已退役）与本函数同口径，复活视图时不得另写判定：
 *  - 聚类件：两个槽位 = 「说话人N（身份待确认）」/「多个说话人（身份待确认）」，
 *    声道注记 = 聚类口径（单声道聚类件谈不上「采自左/右声道」）；
 *  - 物理声道件：dialogue.speakerOf（我方/对方（对端）），注记写明采自哪条声道。
 * `self`/`peer` 是**槽位键名**（ch 0/ch 1），不代表身份——身份由 isCluster 与注记说明。
 */
export interface SpeakerViewLabels {
  isCluster: boolean;
  /** ch=0 槽位显示名 */
  self: string;
  /** ch=1 槽位显示名 */
  peer: string;
  selfNote: string;
  peerNote: string;
}

export const CLUSTER_LANE_NOTE = '单声道聚类·分不出谁是谁';

export function speakerViewLabels(segments: DialogueSegment[]): SpeakerViewLabels {
  if (hasClusterSegments(segments)) {
    return {
      isCluster: true,
      self: clusterLabelForCh(segments, 0),
      peer: clusterLabelForCh(segments, 1),
      selfNote: CLUSTER_LANE_NOTE,
      peerNote: CLUSTER_LANE_NOTE,
    };
  }
  return {
    isCluster: false,
    self: speakerOf(0),
    peer: speakerOf(1),
    selfNote: '采自左声道',
    peerNote: '采自右声道',
  };
}

/** segments → 导出行（排序 + 空文本过滤；说话人命名见上） */
export function toTranscriptLines(segments: DialogueSegment[]): TranscriptLine[] {
  return orderSegments(segments)
    .filter((s) => s.text.trim())
    .map((s, i) => ({
      no: i + 1,
      startSec: s.startSec,
      endSec: s.endSec,
      ch: s.ch,
      speaker: speakerLabelOfSegment(s),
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
    // 校订审计行进表头（文案由 dialogue.correctionsAuditNote 产出，本层零自造）；
    // 位置在「时间语义说明」之前，让说明恒为表头末行
    h.correctionsNote || '',
    // P0-5：说话人归属提示同样在时间语义说明之前（文案单源 dialogue.speakerAttributionNotice）
    speakerAttributionNotice(h.speakerAttribution) ?? '',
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
  // 聚类身份说明只随聚类件出现（外发材料自带口径，读的人不依赖本工具也能明白「说话人N」是什么）
  const headerRows = renderHeader(opts.header);
  if (hasClusterSegments(segments)) headerRows.push(CLUSTER_HEADER_NOTE);
  return {
    text: [...headerRows, ''.padEnd(60, '-'), ...body].join('\n') + '\n',
    lines,
  };
}

/**
 * 转写出件格式（D7-4A 契约，单一出处=派单+计划文档 D7-4 节）：
 *  - 'txt'＝既有行式卷宗件（表头+行号+录音位置，缺省）；
 *  - 'srt'＝字幕件（无表头概念，正文即校订后文本）。
 */
export type TranscriptFormat = 'txt' | 'srt';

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

/**
 * SRT 落盘产物（D7-4A）：buildSrt + 空产物守卫收口为零 IO 纯函数。
 * 零条带时间戳分段（toTranscriptLines 已滤空文本，空行集 join 只剩换行残留）
 * ⇒ 返回 null，调用方据此拒写空文件并回既有诚实错误文案；非空 ⇒ 返回值与
 * buildSrt 逐字节相等（守卫只做判空，不改内容）。BOM 由落盘方统一加（txt 先例同）。
 */
export function buildSrtArtifact(segments: DialogueSegment[]): string | null {
  const srt = buildSrt(segments);
  return srt.trim() === '' ? null : srt;
}
