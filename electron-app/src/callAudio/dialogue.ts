/**
 * 对话式转写（微信气泡视图）的数据层：预算、分片阶梯、结构定义、气泡分组。
 *
 * 为什么需要它（用户 2026-09-14 提，09-15 复盘修订）：主档能分左右声道
 * （`coverage=stereo-self-peer`：物理 L=本端、R=对端），文字却转成一坨没有说话人的日志。
 *
 * 关键约束（不是偷懒，是接口事实）：**MiMo ASR 只回一段纯文本，不给词级/句级时间戳**。
 * 所以"谁在何时说了什么"只能靠**按声道 + 按发声片段分别送 ASR**，时间坐标 = 切片位置。
 *
 * 09-15 用户拍板的两处纠正（原实现都错了）：
 *  1. **不要用自造的固定段数上限顶替限流**。旧值 60 是在 30 秒测试件上拍的，
 *     一通 4 分半的正常电话实测 62 段 ⇒ 只差 2 段就被降级成整片。
 *     现在：预算按内容长度给（Q2=A）+ 合并阈值阶梯自动放宽（Q3=A）+
 *     真正的额度控制交给 `asrRateLimit.ts` 的 RPM/TPM 滑窗（Q1=A）。
 *  2. **气泡左右按 UI 惯例：对端在左、本端在右**。旧实现按物理声道位置排（L 在左），
 *     那是把采集约定当成交互惯例。左右映射只在 `bubbleSide()` 一处。
 *
 * 本文件零依赖：主进程与渲染层共用同一份规则（渲染层不 import wavUtil）。
 */

/** 一个说话片段：ch 0=物理左声道(本端)、1=物理右声道(对端)，时间相对主档起点 */
export interface DialogueWord {
  text: string;
  startSec: number;
  endSec: number;
  blankSec?: number;
}

export interface DialogueSegment {
  ch: 0 | 1;
  startSec: number;
  endSec: number;
  text: string;
  /** 豆包 ASR：字级时间戳（MiMo 路径无） */
  words?: DialogueWord[];
  /** 单声道聚类时豆包给的原始说话人编号（身份待人工绑定） */
  rawSpeaker?: string;
}

/** 存在 `call_recordings.asr_dialogue_json` 里的结构 */
export interface DialogueTranscript {
  /** 生成时的模式；mono = 没走对话路径，UI 要说明为什么 */
  mode: 'dialogue' | 'mono';
  /** ASR 供应商标识（豆包/MiMo） */
  provider?: 'doubao' | 'mimo';
  /** 豆包资源 ID */
  resourceId?: string;
  /** 降级/未走对话的原因（mode=mono 时必填，UI 原样呈现） */
  reason?: DialogueFallbackReason | '';
  /** 声道语义（写给事后读库的人看，不要靠猜） */
  speakers?: { self: string; peer: string };
  segments: DialogueSegment[];
  /** 命中的合并阈值档（Q3=A 的阶梯） */
  mergeLabel?: string;
  /** 本通预算段数与实际送出音频秒数（成本可见） */
  budget?: number;
  audioSec?: number;
  /** 送 ASR 的片段数（≠ 气泡数：同侧相邻片段会合并成一格） */
  requests?: number;
  /** 被丢弃的空结果片段数（静音段/噪声段 ASR 返回空） */
  droppedEmpty?: number;
  /**
   * 断点续传用（Q5=A）：计划里的全部片段 + 已成功的键。
   * 一段失败不重跑全通，已花出去的额度不白费。
   */
  plan?: Array<{ ch: 0 | 1; startSec: number; endSec: number }>;
  /** 整条未完成（有片段失败）：UI 必须显示"已完成 x/y 段"，不得当作完整转写 */
  partial?: boolean;
}

/** 降级为普通整片转写的原因（必须能原样呈现给用户） */
export type DialogueFallbackReason =
  | 'not-stereo'          // 主档不是可分离双声道（只有对端 / 复制轨 / 降级件）
  | 'disabled'            // 设置里关了对话式转写
  | 'too-many-segments'   // 走完阶梯仍超预算：退回整片
  | 'no-voiced'           // 两个声道都没测到发声片段
  | 'asr-failed'          // 片段请求失败（保留已得片段，标 partial）
  | 'no-voice-skip';      // 整条无有效语音 ⇒ 根本不该送 ASR（Q6=A）

export interface LadderTry {
  label: string;
  segments: number;
  budget: number;
}

export interface DialogueDecision {
  mode: 'dialogue' | 'mono';
  reason: DialogueFallbackReason | '';
  /** 时间升序的待送 ASR 片段 */
  items: Array<{ ch: 0 | 1; startSec: number; endSec: number }>;
  /** 命中的阶梯档 */
  attempt?: MergeAttempt;
  /** 阶梯上每一档各切出多少段（降级时也要能说清"试过什么"） */
  tried?: LadderTry[];
  budget?: number;
  audioSec?: number;
}

/* ============================ 预算与阶梯（Q2/Q3） ============================ */

/**
 * 每通预算段数 = `ceil(有声总秒数 / 2)`，再加保险闸。
 * 一通正常对话约 2 秒人声算一个话轮；保险闸只防异常长通话把请求数顶天。
 */
export const SEGMENT_BUDGET_HARD_CAP = 200;
export const SEGMENT_BUDGET_SEC_PER_SEGMENT = 2;

export function segmentBudget(voicedTotalSec: number, hardCap = SEGMENT_BUDGET_HARD_CAP): number {
  const v = Number.isFinite(voicedTotalSec) ? Math.max(0, voicedTotalSec) : 0;
  return Math.max(1, Math.min(hardCap, Math.ceil(v / SEGMENT_BUDGET_SEC_PER_SEGMENT)));
}

/** 合并阈值阶梯：先 1.2s；仍超就 2.0s + 丢弃 <0.6s 碎片；再超才退回整片 */
export interface MergeAttempt {
  label: string;
  mergeGapSec: number;
  minSec: number;
}

export const MERGE_LADDER: MergeAttempt[] = [
  { label: 'gap≤1.2s', mergeGapSec: 1.2, minSec: 0.3 },
  { label: 'gap≤2.0s·弃<0.6s', mergeGapSec: 2.0, minSec: 0.6 },
];

/** 发声片段（由 wavUtil.splitVoicedRuns 产出，这里只声明形状） */
export interface VoicedRun {
  startSec: number;
  endSec: number;
}

function mergeRuns(runs: VoicedRun[], ch: 0 | 1) {
  return runs.map((r) => ({ ch, startSec: r.startSec, endSec: r.endSec }));
}

function sortItems(
  xs: Array<{ ch: 0 | 1; startSec: number; endSec: number; text?: string }>,
): Array<{ ch: 0 | 1; startSec: number; endSec: number; text?: string }> {
  return orderSegments(xs as Array<{ ch: 0 | 1; startSec: number }>) as typeof xs;
}

/**
 * 决定这一条走"分轨分句对话转写"还是退回"整片单声道转写"，并按阶梯自动放宽合并阈值。
 * 纯函数；`cut(attempt)` 由调用方提供（切片在 wavUtil，这里只做规划），
 * 所以整条决策可单测、零文件零网络。
 */
export function planDialogueLadder(input: {
  /** coverage === 'stereo-self-peer' 且主档确实是 2 声道 */
  stereoSeparable: boolean;
  /** 设置项 callAudio.asrDialogue */
  enabled: boolean;
  /** 两声道各自测到的人声秒数之和 ⇒ 决定预算 */
  voicedTotalSec: number;
  cut: (attempt: MergeAttempt) => { left: VoicedRun[]; right: VoicedRun[] };
  ladder?: MergeAttempt[];
  hardCap?: number;
}): DialogueDecision {
  if (!input.stereoSeparable) return { mode: 'mono', reason: 'not-stereo', items: [], tried: [] };
  if (!input.enabled) return { mode: 'mono', reason: 'disabled', items: [], tried: [] };
  const ladder = input.ladder ?? MERGE_LADDER;
  const budget = segmentBudget(input.voicedTotalSec, input.hardCap);
  const tried: LadderTry[] = [];
  for (const attempt of ladder) {
    const c = input.cut(attempt);
    const items = sortItems([...mergeRuns(c.left, 0), ...mergeRuns(c.right, 1)]);
    const audioSec = sumSec(c.left) + sumSec(c.right);
    tried.push({ label: attempt.label, segments: items.length, budget });
    if (!items.length) return { mode: 'mono', reason: 'no-voiced', items: [], tried, budget };
    if (items.length <= budget) {
      return { mode: 'dialogue', reason: '', items, attempt, tried, budget, audioSec };
    }
  }
  return { mode: 'mono', reason: 'too-many-segments', items: [], tried, budget };
}

/** 若干段的总秒数 */
export function sumSec(runs: VoicedRun[]): number {
  return runs.reduce((a, r) => a + (r.endSec - r.startSec), 0);
}

/* ============================ 声道语义与气泡 ============================ */

/**
 * 语义标签。**UI 惯例：对方在左、本端在右**；物理声道是 L=本端、R=对方，
 * 两者的映射只在 `bubbleSide()` 一处，别在组件里各写一遍。
 */
export const DIALOGUE_SPEAKERS = { self: '我方', peer: '对方（对端）' } as const;

/** 声道下标 → 语义归属（0=物理 L=本端；1=物理 R=对端） */
export function speakerOf(ch: 0 | 1): string {
  return ch === 0 ? DIALOGUE_SPEAKERS.self : DIALOGUE_SPEAKERS.peer;
}

/** 声道下标 → 气泡在哪一边（对端左、本端右） */
export function bubbleSide(ch: 0 | 1): 'left' | 'right' {
  return ch === 0 ? 'right' : 'left';
}

/** 片段的稳定身份键（断点续传时用它判断"这段已经成功过了，别再花钱"） */
export function segmentKey(ch: 0 | 1, startSec: number, endSec: number): string {
  return `${ch}@${startSec.toFixed(2)}-${endSec.toFixed(2)}`;
}

/**
 * 片段按时间升序排列（startSec 相同则 ch 小的在前）。**排序唯一出处**：
 * parseDialogue 只做合法性过滤不排序，写库/气泡/导出统一先过本函数。
 */
export function orderSegments<T extends { startSec: number; ch: 0 | 1 }>(segments: T[]): T[] {
  return [...segments].sort((a, b) => a.startSec - b.startSec || a.ch - b.ch);
}

/** 解 asr_dialogue_json：脏值/半截 JSON 一律当“没有”，不抛（UI 会退回整片文本） */
export function parseDialogue(raw: string | null | undefined): DialogueTranscript | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as DialogueTranscript;
    if (!v || (v.mode !== 'dialogue' && v.mode !== 'mono') || !Array.isArray(v.segments)) return null;
    const segments = orderSegments(
      v.segments.filter(
        (s) => s && typeof s.text === 'string' && s.text.trim() && (s.ch === 0 || s.ch === 1)
          && Number.isFinite(s.startSec) && Number.isFinite(s.endSec),
      ),
    );
    return segments.length ? { ...v, segments } : null;
  } catch {
    return null;
  }
}

/**
 * mono 降级结构信息（D7-1 提取）：`asr_dialogue_json` 是 mode=mono 时，
 * 给出「为什么不是分句结构」的官方 reason + 阶梯尝试 + 预算；其余一律 null。
 * 气泡视图与时间轴视图共用本出处，两屏不得各写一份 JSON 抠取逻辑。
 */
export interface MonoDegradeInfo {
  reason: string;
  tried: LadderTry[];
  budget?: number;
}

export function monoDegradeInfo(raw: string | null | undefined): MonoDegradeInfo | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as {
      mode?: unknown;
      reason?: unknown;
      budget?: unknown;
      mergeLabel?: unknown;
      tried?: unknown;
    };
    if (!v || v.mode !== 'mono') return null;
    const reason = String(v.reason ?? '');
    const budget = typeof v.budget === 'number' ? v.budget : undefined;
    let tried: LadderTry[] = [];
    if (Array.isArray(v.tried)) {
      tried = v.tried as LadderTry[];
    } else if (typeof v.mergeLabel === 'string' && v.mergeLabel) {
      // 旧数据只存了字符串标签，回推出来给用户看，不编造段数
      tried = v.mergeLabel.split(' | ').map((x) => ({ label: x, segments: 0, budget: 0 }));
    }
    return { reason, tried, budget };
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
  const out: DialogueBubble[] = [];
  for (const s of orderSegments(segments)) {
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

/** 用对话片段拼纯文本（写回 asr_text，让列表摘要与关键词 LIKE 继续可用） */
export function dialogueToText(segments: DialogueSegment[]): string {
  return segments
    .map((s) => `${speakerOf(s.ch)}：${s.text.trim()}`)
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
export function dialogueFallbackText(
  reason: string | null | undefined,
  extra?: { tried?: LadderTry[]; budget?: number },
): string {
  switch (reason) {
    case 'not-stereo':
      return '本条主档不是"可分离双声道"（实测只有对端通路、两声道同源，或采集时降级过），'
        + '没有左右两条轨可以分人，所以只能给整片文本。';
    case 'disabled':
      return '对话式转写在设置里是关闭状态，本条按整片转写。';
    case 'too-many-segments': {
      const tried = (extra?.tried ?? []).map((t) => `${t.label}→${t.segments}段`).join('，');
      return '本通电话的发言片段数超过按内容长度算出的预算'
        + (extra?.budget ? `（预算 ${extra.budget} 段）` : '')
        + (tried ? `，阶梯试过：${tried}` : '')
        + '，已退回整片转写（内容不缺，只是不再分左右）。';
    }
    case 'no-voiced':
      return '两个声道都没测到达到噪声地板以上的发声片段。';
    case 'asr-failed':
      return '分片段转写未完成：已成功的片段已保留，可点「重试转写」只补失败片段（不重跑全通）。';
    case 'no-voice-skip':
      return '本条没有采到有效语音（全段在噪声地板以下，或未接通），因此没有送云端转写。';
    default:
      return '本条没有可用的对话结构数据（早于该功能上线，或转写时未走分轨路径）。';
  }
}
