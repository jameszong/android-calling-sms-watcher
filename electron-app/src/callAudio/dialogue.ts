/**
 * 对话式转写（微信气泡视图）的数据层：片段切分规划、结构定义、气泡分组。
 *
 * 为什么需要它（用户 2026-09-14 提）：主档能分左右声道（`coverage=stereo-self-peer`：
 * L=我方、R=对方），却把整通电话转成一坨没有说话人的日志似文本，看不出谁说了什么。
 *
 * 关键约束（不是偷懒，是接口事实）：**MiMo ASR 只回一段纯文本，不给词级/句级时间戳**
 * （见 docs/开发任务书-通话录音.md §2.4 的实测响应体）。所以"按说话时序左右分开"
 * 只有一条路：**按声道 + 按发声片段分别送 ASR**，时间戳由切片位置决定。
 * 于是这里所有判定都是纯函数，成本与降级理由都必须显式说出来，绝不悄悄退化成日志样式。
 *
 * 本文件零依赖：主进程与渲染层共用同一份规则（渲染层不 import wavUtil）。
 */

/** 一个说话片段：ch 0=左声道(我方)、1=右声道(对方)，时间相对主档起点 */
export interface DialogueSegment {
  ch: 0 | 1;
  startSec: number;
  endSec: number;
  text: string;
}

/** 存在 `call_recordings.asr_dialogue_json` 里的结构 */
export interface DialogueTranscript {
  /** 生成时的模式；mono = 没走对话路径，UI 要说明为什么 */
  mode: 'dialogue';
  /** 声道归属约定（写给事后读库的人看，不要靠猜） */
  speakers: { left: string; right: string };
  segments: DialogueSegment[];
  /** 送 ASR 的片段数（≠ 气泡数：同侧相邻片段会合并） */
  requests: number;
  /** 被丢弃的空结果片段数（静音段/噪声段 ASR 返回空） */
  droppedEmpty: number;
}

/** 降级为普通整片转写的原因（必须能原样呈现给用户） */
export type DialogueFallbackReason =
  | 'not-stereo'          // 主档不是可分离双声道（只有对端 / 复制轨 / 降级件）
  | 'disabled'            // 设置里关了对话式转写
  | 'too-many-segments'   // 片段数超上限：请求数会爆炸，退回整片转写
  | 'no-voiced'           // 两个声道都没测到发声片段
  | 'asr-failed';         // 片段请求失败（沿用整条的重试/终态语义）

export interface DialogueDecision {
  mode: 'dialogue' | 'mono';
  reason: DialogueFallbackReason | '';
  /** 时间升序的待送 ASR 片段 */
  items: Array<{ ch: 0 | 1; startSec: number; endSec: number }>;
}

/** 单条录音最多送多少个片段（超了就退回整片转写：宁可样式退化成日志，不要静默放大成本） */
export const DIALOGUE_MAX_SEGMENTS = 60;
/** 两侧声道名（写进 json，也用于气泡左右归属） */
export const DIALOGUE_SPEAKERS = { left: '我方', right: '对方（对端）' } as const;

/** 发声片段（由 wavUtil.splitVoicedRuns 产出，这里只声明形状） */
export interface VoicedRun {
  startSec: number;
  endSec: number;
}

/**
 * 决定这一条走"分轨分句对话转写"还是退回"整片单声道转写"。
 * 纯函数，所有降级理由都要能被 UI 原样说出来——"为什么这条不是气泡"必须可回答。
 */
export function planDialogue(input: {
  /** coverage === 'stereo-self-peer' 且主档确实是 2 声道 */
  stereoSeparable: boolean;
  /** 设置项 callAudio.asrDialogue */
  enabled: boolean;
  left: VoicedRun[];
  right: VoicedRun[];
  maxSegments?: number;
}): DialogueDecision {
  if (!input.stereoSeparable) return { mode: 'mono', reason: 'not-stereo', items: [] };
  if (!input.enabled) return { mode: 'mono', reason: 'disabled', items: [] };
  const cap = input.maxSegments ?? DIALOGUE_MAX_SEGMENTS;
  const items = [
    ...input.left.map((r) => ({ ch: 0 as const, startSec: r.startSec, endSec: r.endSec })),
    ...input.right.map((r) => ({ ch: 1 as const, startSec: r.startSec, endSec: r.endSec })),
  ].sort((a, b) => a.startSec - b.startSec || a.ch - b.ch);
  if (!items.length) return { mode: 'mono', reason: 'no-voiced', items: [] };
  if (items.length > cap) return { mode: 'mono', reason: 'too-many-segments', items: [] };
  return { mode: 'dialogue', reason: '', items };
}

/** 解 asr_dialogue_json：脏值/半截 JSON 一律当"没有"，不抛（UI 会退回普通文本） */
export function parseDialogue(raw: string | null | undefined): DialogueTranscript | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as DialogueTranscript;
    if (!v || v.mode !== 'dialogue' || !Array.isArray(v.segments)) return null;
    const segments = v.segments.filter(
      (s) => s && typeof s.text === 'string' && s.text.trim() && (s.ch === 0 || s.ch === 1)
        && Number.isFinite(s.startSec) && Number.isFinite(s.endSec),
    );
    return segments.length ? { ...v, segments } : null;
  } catch {
    return null;
  }
}

/** 一个气泡：同一侧、间隔足够近的相邻片段合并成一格（微信也不会每 0.4 秒发一条） */
export interface DialogueBubble {
  ch: 0 | 1;
  startSec: number;
  endSec: number;
  text: string;
  /** 合并进本格的原片段数（>1 时 UI 可提示"含 N 句"） */
  parts: number;
}

/** 同侧两次说话间隔小于这个值就并成一格 */
export const BUBBLE_MERGE_GAP_SEC = 1.5;

/**
 * 片段 → 气泡：按时间升序，同一声道且间隔 < mergeGapSec 的连续片段合并。
 * **只合并同侧**：跨声道合并会把两个人的话塞进一个气泡，那比日志更糟。
 */
export function toBubbles(
  segments: DialogueSegment[],
  mergeGapSec = BUBBLE_MERGE_GAP_SEC,
): DialogueBubble[] {
  const sorted = [...segments].sort((a, b) => a.startSec - b.startSec || a.ch - b.ch);
  const out: DialogueBubble[] = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && last.ch === s.ch && s.startSec - last.endSec <= mergeGapSec) {
      last.endSec = Math.max(last.endSec, s.endSec);
      last.text = `${last.text} ${s.text}`.trim();
      last.parts += 1;
      continue;
    }
    out.push({ ch: s.ch, startSec: s.startSec, endSec: s.endSec, text: s.text.trim(), parts: 1 });
  }
  return out;
}

/** 用对话片段拼纯文本（写回 asr_text，让列表摘要与关键词检索继续可用） */
export function dialogueToText(segments: DialogueSegment[]): string {
  return segments
    .map((s) => `${s.ch === 0 ? DIALOGUE_SPEAKERS.left : DIALOGUE_SPEAKERS.right}：${s.text.trim()}`)
    .filter((l) => !l.endsWith('：'))
    .join('\n');
}

/** mm:ss（气泡上的时间角标；超过 1 小时补时） */
export function secToClock(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(r).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** 降级理由 → 给人看的一句话（UI 与自检共用，别在各处各写一遍） */
export function dialogueFallbackText(reason: string | null | undefined): string {
  switch (reason) {
    case 'not-stereo':
      return '本条主档不是"可分离双声道"（实测只有对端通路、两声道同源，或采集时降级过），'
        + '没有左右两条轨可以分人，所以只能给整片文本。';
    case 'disabled':
      return '对话式转写在设置里是关闭状态，本条按整片转写。';
    case 'too-many-segments':
      return `本条按说话片段切分后会超过 ${DIALOGUE_MAX_SEGMENTS} 次请求上限，`
        + '为避免成倍放大云端调用量，已退回整片转写。';
    case 'no-voiced':
      return '两个声道都没测到达到噪声地板以上的发声片段。';
    case 'asr-failed':
      return '分片段转写未完成（整条已按失败/重试处理），这里是整片兜底文本。';
    default:
      return '本条没有可用的对话结构数据（早于该功能上线，或转写时未走分轨路径）。';
  }
}
