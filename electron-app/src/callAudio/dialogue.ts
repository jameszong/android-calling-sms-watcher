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
// P2 类型收编：只借 asrLanguage 的语种联合类型（type-only，运行时零依赖、不成环）。
import type { AsrLanguageSetting } from './asrLanguage';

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
  /**
   * 缓存身份（P0-4，2026-11-26）：`asrLanguage.asrRunKey` 的产物，**每次快照**
   * （partial 与 done）都写当前值。断点续传只复用 runKey 完全匹配的旧片段——
   * 改语种/模型/供应商后旧片段不得跨身份复用（否则文本与请求语义打架）。
   * 旧 JSON 无此字段（升级前存量）⇒ 一律视为不可复用，全量重发（一次性费用）。
   */
  runKey?: string;
  /** 生成本条时**实际生效**的设置语种（auto/zh/en，审计用；与 runKey 同写） */
  language?: AsrLanguageSetting;
  /**
   * 说话人归属诚实度（P0-5，仅豆包单声道写入）：
   *  - full/partial/none = 已请求说话人分离时，服务端对非空句的返回覆盖度；
   *  - not-requested = 语种/开关决定本条根本没请求说话人分离。
   * 旧 JSON 无字段 ⇒ UI/导出不提示（不得倒推）。
   */
  speakerAttribution?: SpeakerAttribution;
  /** 聚类号去重计数（speakerAttribution=none 时为 0；not-requested 时不写） */
  speakerCount?: number;
}

export type SpeakerAttribution = 'full' | 'partial' | 'none' | 'not-requested';

/**
 * 说话人归属提示的**唯一文案出处**（P0-5，2026-11-26）。
 * UI 时间轴与 txt 导出表头都只调本函数，禁止另写第二份文案。
 *  - full / 旧数据（undefined/null）⇒ null（不提示，旧 JSON 文本零变化）；
 *  - none / partial ⇒ 明说「占位不是真实双方」，避免把结构占位 `'1'` 当成人；
 *  - not-requested ⇒ 说清是**没请求**（语种/开关），不是请求失败。
 */
export function speakerAttributionNotice(
  attribution: SpeakerAttribution | null | undefined,
): string | null {
  switch (attribution) {
    case 'none':
      return '说明：本条已请求说话人分离，但服务端未返回任何说话人编号；正文中的说话人标记仅为占位，不能据此判断哪一方是机主本人。';
    case 'partial':
      return '说明：本条只有部分句子返回了说话人编号，缺失处的说话人标记仅为占位，身份归属不完整，仅供参考。';
    case 'not-requested':
      return '说明：本条未请求说话人分离（当前语种或「说话人分离」开关未启用），全文不区分说话人。';
    default:
      // full 与旧数据（无字段）：不提示。
      return null;
  }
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
 * 断点续传的缓存身份判定（P0-4 单一出处）：只有旧 JSON 的 `runKey` **逐字节等于**
 * 当前身份才允许复用已完成片段。旧 JSON 无 runKey（升级前存量）、当前身份缺失、
 * 或语种/模型/供应商任一变更都会让键不同 ⇒ 全量重发。
 * 调用方不得再自写 `t.runKey === runKey` 比较（两处各写一遍必漂移）。
 */
export function dialogueResumeMatches(
  t: DialogueTranscript | null | undefined,
  runKey: string | null | undefined,
): t is DialogueTranscript & { runKey: string } {
  return !!t && !!runKey && !!t.runKey && t.runKey === runKey;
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

/**
 * **asr_text 投影单一出处（channel 感知，D7-3A 修复轮 Y-F）**：
 * D-ASR 裁决 7 红线——cluster 模式 ch 0/1 只是首现序展示槽位，**永不**译成
 * 「我方/对方」；channel 模式 ch 有物理声道实测（coverage=stereo-self-peer）背书，
 * 才走 dialogueToText 的我方/对方口径。分支依据**段自身标记**：`rawSpeaker`
 * cluster 恒有、channel 恒无（取证 = doubaoAsr.utterancesToSegments）。
 *  - cluster ⇒ 先剔空句（`text.trim()===''`，修复轮 2 F-2：校订删空的占位句不得在
 *    asr_text 投影里留悬空「说话人N：」行——CorrectionEntry 契约「导出与整片投影会剔除空句」，
 *    与 buildTurns/toTranscriptLines 同一 trim 口径；channel 分支 dialogueToText 早有等价过滤），
 *    再逐句 `说话人${rawSpeaker ?? '?'}：${text}` join('\n')，
 *    **逐字保留**旧 asrQueue done 分支的手写形态（text 不 trim、`?? '?'` 兜底）；
 *  - 纯 channel（含空数组）⇒ dialogueToText，零行为变更。
 * 消费方：asrQueue done 分支（旧手写第二副本已收编于此）+ confirmCallRecording
 * 校订重生成（cluster 件重生成体=「说话人N：」，撞红线路径已灭）。
 * 刻意豁免（修复轮 F-4）：asrQueue MiMo 对话式路径数处直调 dialogueToText **不收编**——
 * 那条路是纯 channel 的唯一权威生产者（物理分轨切片，结构上不可能带 rawSpeaker，
 * 谓词恒 false），收编只是空转，改它反而扩大回归面。
 * 谓词前提的生产侧强制（F-1）：doubaoAsr.utterancesToSegments cluster 分支
 * `(speaker ?? '').trim() || '1'` 归一保证 cluster 件恒带非空 rawSpeaker，勿回退。
 * 判定谓词与 transcriptExport.hasClusterSegments 同形但**刻意各存一份一行谓词**：
 * 用途不同（整片投影 vs 导出标签），且 dialogue 是后者的依赖底层，反向 import 成环。
 */
export function segmentsToAsrText(segments: DialogueSegment[]): string {
  const isCluster = segments.some((s) => (s.rawSpeaker ?? '').trim() !== '');
  if (!isCluster) return dialogueToText(segments);
  return segments
    .filter((s) => s.text.trim() !== '')
    .map((s) => `说话人${s.rawSpeaker ?? '?'}：${s.text}`)
    .join('\n');
}

/* ============================ 校对持久化（D7-3A，2026-09-23） ============================ */

/** corrections_json 解析后的单条校订（键=segmentKey 原文，值展开形态） */
export interface CorrectionEntry {
  /** 校订后文本。允许空串 = 用户把这句删空（导出与整片投影会剔除空句） */
  text: string;
  /** 校订时刻（ISO 串，卷宗审计用；旧数据或客户端未写时可缺） */
  at?: string;
}

/**
 * 解 `call_recordings.corrections_json`（**落库形状唯一权威在此**）：
 * ```json
 * { "0@1.00-4.00": { "t": "校订后文本", "at": "2026-09-23T12:00:00.000Z" } }
 * ```
 * 键 = `segmentKey(ch,startSec,endSec)`（断点续传先例，零新造格式）；值字段刻意用
 * 紧凑的 `t`/`at`（旁路数据随行走，省体积），解析后展开为 `text`/`at`——
 * 序列化回库时须反向写 `{t,at}`，本 Map 不是可直接回写的形态。
 * 防御性口径（**永不抛**，与 parseDialogue 同族）：null/undefined/空串/损坏 JSON/
 * 顶层非对象（数组/标量）一律按空 Map；单条值非对象或 `t` 非字符串只丢该键，
 * 不连带毒化其余键——一行脏数据不能毁掉整份校订。
 */
export function parseCorrections(json: string | null | undefined): Map<string, CorrectionEntry> {
  const out = new Map<string, CorrectionEntry>();
  if (!json) return out;
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return out;
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, raw] of Object.entries(v as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const e = raw as { t?: unknown; at?: unknown };
    if (typeof e.t !== 'string') continue;
    out.set(
      k,
      typeof e.at === 'string' && e.at ? { text: e.t, at: e.at } : { text: e.t },
    );
  }
  return out;
}

/**
 * **有效读唯一出处**（全仓不得第二处手写替换逻辑）：segments + corrections_json
 * → 应用校订后的 segments，导出/打印/整片重生成都只能经过本函数拿"用户看到的文本"。
 *  - 命中（键 = `segmentKey(seg.ch, seg.startSec, seg.endSec)`）⇒
 *    `{...seg, text: 校订文本, words: undefined}`。**被校订段 words 必清**：
 *    词级对齐是针对 ASR 原文本产出的，人工改字后逐字对齐即失定义，
 *    留着旧 words 是拿假对齐喂时间轴；words 缺失走 D7-1 既有 hasWords=false
 *    非警示路径，⚠ 面零新分支。
 *  - 失配键静默忽略：重新识别清空由写侧保证（updateAsr 写 asr_dialogue_json 的
 *    同一 UPDATE 清 corrections_json），读侧不报错也不清其余命中键。
 *  - 零命中（空 Map 或全失配）⇒ 原样返回**原数组引用**（调用方可按引用判"无变化"）。
 */
export function applyCorrections(
  segments: DialogueSegment[],
  correctionsJson: string | null | undefined,
): DialogueSegment[] {
  const corr = parseCorrections(correctionsJson);
  if (!corr.size) return segments;
  let touched = false;
  const out = segments.map((s) => {
    const hit = corr.get(segmentKey(s.ch, s.startSec, s.endSec));
    if (!hit) return s;
    touched = true;
    return { ...s, text: hit.text, words: undefined };
  });
  return touched ? out : segments;
}

/** 「已校订」徽标文案（行级 chip、件级计数与下方导出审计行**共用同一词根**；
 *  与 ⚠ 数据质量警示面完全分离。F-4 修复轮 2：自 timelineLayout §⑦ 迁入文案家） */
export const CORRECTED_BADGE_LABEL = '已校订';

/** 件级徽标文本：`已校订 N 句`（N=草稿键数=当前生效的逐句校订意图数） */
export function correctedBadgeLabel(count: number): string {
  return `${CORRECTED_BADGE_LABEL} ${count} 句`;
}

/**
 * 导出表头的「已校订」审计行（文案唯一出处；无校订返回 null，调用方不加行）。
 * N = 落库校订键数；「最近一次」取最大 `at`（ISO 串字典序即时间序）。
 * 失配键在写侧清空保证下不存在（见 corrections_json 列注释），计数无需扣失配。
 * F-4（修复轮 2）：前缀由 correctedBadgeLabel 派生（与时间轴徽标同一文案出处，
 * 两面各写一遍必漂移；无 latest 形态与旧字节等价，有 latest=「label（最近一次 at）」）。
 */
export function correctionsAuditNote(json: string | null | undefined): string | null {
  const corr = parseCorrections(json);
  if (!corr.size) return null;
  let latest = '';
  for (const e of corr.values()) {
    if (e.at && e.at > latest) latest = e.at;
  }
  return latest ? `${correctedBadgeLabel(corr.size)}（最近一次 ${latest}）` : correctedBadgeLabel(corr.size);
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
