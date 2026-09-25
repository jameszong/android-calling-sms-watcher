/**
 * 时间轴视图布局引擎（D7-1，2026-09-23）。
 *
 * **零 IO 纯函数**：唯一 import 是 dialogue.ts（同为零 IO），为的是钉住
 * 「排序唯一出处 = orderSegments」这条仓规（CLAUDE.md：一件事只允许一个出处）。
 * 算法移植自 `docs/最终方案-录音转写HTML时间轴视图-裁决版-2026-09-22.html`
 * 的 `<script id="core">`（overlapsOf :407 / packRows :462），并按裁决融合方案
 * `docs/最终设计-时间轴视图-裁决融合-2026-09-22.md` 落实三层正交：
 *
 *  ① 事实层  buildTurns —— 原始话轮不可变（文本零改写），行号严格单调；
 *  ② 关系层  buildOverlaps —— **重叠 = 话轮之间的关系**（跨说话人区间交集），
 *     端点相接（交集长度 ≤ 0）**不算重叠**；chip 数据按行分发且天然对称；
 *  ③ 阅读层  行号 / 时间格式化（formatTurnClock）归本模块，说话人 label 归
 *     transcriptExport.speakerViewLabels（单一出处，组件只转发）；
 *  ④ 对轨层  packRows —— 贪心区间着色，固定两条道（左 self / 右 peer），
 *     带 maxSpan（防「一行吞全通」）与 maxPerCol（防单道无限堆叠）双上限；
 *  ⑤ 导航层  buildMiniBars / buildMiniOverlapBands（迷你图色段数据，颜色由渲染侧给）、
 *     jumpOverlapIndex（上一处/下一处重叠跳转索引，越界返回 -1 供按钮真禁用）。
 *
 * D7-2（2026-09-23）追加：⑥ 搜索/筛选/警示/校验（searchTurns/nextHitIndex/matchesFilter/
 * turnWarnReasons/buildWarnIndex/auditTimeline，全部零 IO 表驱动可单测）。
 * D7-3B（2026-09-23）追加：auditTimeline 第 8 项「重叠覆盖完备性」（T2-6 吸收）；
 * ⑦ 校订草稿载荷序列化 correctionsPayloadOf（Y-A 三规则，confirm 的 correctionsJson 唯一构造点）
 * 与「已校订」徽标文案单源（行级/件级两处消费；修复轮 2 F-4 起该文案搬家 dialogue.ts，本文件 re-export）。
 * D7-3B 修复轮 2（2026-09-23）追加：buildTombstones 删空占位行（tombstone）——与 buildTurns
 * 的剔除口径严格互补的另一半，只在笔录视图作恢复入口；事实层契约不动（清空句不是话轮）。
 * 本文件不做的事（后卡射程）：字级卡拉OK高亮、words 并集高亮区（union）、
 * reconstructTurns（旧库碎片还原——生产上游已停用 split，库里就是完整句，还原无对象）。
 */
import {
  orderSegments,
  parseCorrections,
  segmentKey,
  type CorrectionEntry,
  type DialogueSegment,
  type DialogueWord,
} from './dialogue';

/* ============================ ① 事实层 ============================ */

/** 不可变话轮行模型。lineNo 从 1 起严格单调（= 排序后的行号，永不复用/跳号）。 */
export interface TimelineTurn {
  lineNo: number;
  /** 0=物理 L(本端)/槽位0、1=物理 R(对端)/槽位1；语义命名走 speakerViewLabels */
  ch: 0 | 1;
  startSec: number;
  endSec: number;
  /** 原文，**永不改写**（不 trim、不拼接；空白对用户不可见，渲染 white-space:pre-wrap） */
  text: string;
  words?: DialogueWord[];
  /** words 存在且非空 */
  hasWords: boolean;
  /** words.join('') === text：通过才允许字级渲染，否则整句降级（裁决版 §3-1） */
  wordsValid: boolean;
}

/**
 * segments → 话轮行。排序 = dialogue.orderSegments（唯一出处）；
 * 空文本片段剔除（parseDialogue 已过滤，这里兜底外部直调）；行号按最终顺序重编。
 */
export function buildTurns(segments: DialogueSegment[]): TimelineTurn[] {
  const ordered = orderSegments(segments).filter((s) => s.text.trim() !== '');
  return ordered.map((s, i) => {
    const hasWords = Array.isArray(s.words) && s.words.length > 0;
    return {
      lineNo: i + 1,
      ch: s.ch,
      startSec: s.startSec,
      endSec: s.endSec,
      text: s.text,
      ...(hasWords ? { words: s.words } : {}),
      hasWords,
      wordsValid: hasWords && (s.words as DialogueWord[]).map((w) => w.text).join('') === s.text,
    };
  });
}

/**
 * 删空占位行（tombstone，D7-3B 修复轮 2 F-1）：有效读后 `text.trim()===''` 的段——
 * 与 buildTurns 的剔除口径（`!== ''`）**严格互补**：它留下的恰是 buildTurns 剔掉的，
 * 零重叠零遗漏（表驱动钉）。存在理由：清空句保存后 turns 无此行 ⇒ 双击编辑入口消失，
 * 唯一「恢复」手段只剩重新转写（updateAsr 同一 UPDATE 清**全部**校订，毁其余句人工成果）——
 * 证据工具不可接受。占位行只在笔录视图作恢复入口，复用既有双击编辑机制，零新状态机。
 * 事实层契约不动：turns/overlaps/packRows/mini/search/audit 全部维持「清空句不是话轮」。
 */
export interface TimelineTombstone {
  ch: 0 | 1;
  startSec: number;
  endSec: number;
  /** 有效文本（恒 trim 后为空；**永不含 ASR 原文**——原文只在编辑态 hint 出现，清空动机常为出件去名） */
  text: string;
  /** 键=dialogue.segmentKey 单源（勿另造格式）：该键必在草稿/存量里（t:'' 校订命中记录） */
  key: string;
}

/** segments（applyCorrections 有效读之后）→ 删空占位行列表，序=orderSegments 唯一出处。 */
export function buildTombstones(segments: DialogueSegment[]): TimelineTombstone[] {
  return orderSegments(segments)
    .filter((s) => s.text.trim() === '')
    .map((s) => ({
      ch: s.ch,
      startSec: s.startSec,
      endSec: s.endSec,
      text: s.text,
      key: segmentKey(s.ch, s.startSec, s.endSec),
    }));
}

/* ============================ ② 关系层：重叠 ============================

   ε 语义（裁决版实测口径）：
    - `b.startSec >= a.endSec - 1e-9` 即可停止向后扫描（已按 start 升序）；
    - 交集 `to - from <= 1e-9` **不算重叠**（端点相接 = 话轮衔接，不是同时说话）；
    - `dur >= minOverlapSec(0.15s)` 才是「实质重叠」（进 list/chip/迷你图），
      更短的边缘接触只影响扫描正确性，不打扰用户。
*/

export const DEFAULT_MIN_OVERLAP_SEC = 0.15;

export interface TimelineOverlap {
  /** 双方 lineNo（a < b 恒成立：a 是排序靠前的一行） */
  a: number;
  b: number;
  from: number;
  to: number;
  /** to - from（恒 > 0，端点相接已被排除） */
  dur: number;
  /** 后开口一方（= 插话方）的 lineNo；同刻起读归 b */
  interrupter: number;
}

/** 某一行的重叠 chip（阅读层消费；fromSec 即 chip 点击的 seek 目标） */
export interface OverlapChip {
  /** 与本行重叠的**对方行**行号 */
  otherLineNo: number;
  dur: number;
  fromSec: number;
  /** 本行是插话方还是被插话方（时间几何描述，不是过错定性——裁决版 §4） */
  role: 'interrupter' | 'interrupted';
}

export interface OverlapModel {
  /** 实质重叠（dur ≥ minOverlapSec），按 a 再按 b 升序 */
  list: TimelineOverlap[];
  /** lineNo → 该行参与的 chip 列表（对称：一条重叠同时出现在 a、b 两行） */
  chipsByLine: Map<number, OverlapChip[]>;
  /** list 各重叠起点的升序数组（播放条「上一处/下一处」跳转用） */
  starts: number[];
}

/**
 * 重叠 = 跨说话人话轮区间的交集。**不是片段属性**：同一行可与多行重叠，
 * chipsByLine 对每条重叠在双方行各放一枚 chip（对称性有表驱动测试钉）。
 */
export function buildOverlaps(turns: TimelineTurn[], minOverlapSec = DEFAULT_MIN_OVERLAP_SEC): OverlapModel {
  const list: TimelineOverlap[] = [];
  for (let i = 0; i < turns.length; i++) {
    const a = turns[i];
    for (let j = i + 1; j < turns.length; j++) {
      const b = turns[j];
      if (b.startSec >= a.endSec - 1e-9) break; // start 升序：后面只会更晚
      if (a.ch === b.ch) continue;
      const from = Math.max(a.startSec, b.startSec);
      const to = Math.min(a.endSec, b.endSec);
      const dur = to - from;
      if (dur <= 1e-9) continue; // 端点相接/零交集不算重叠
      if (dur < minOverlapSec) continue;
      list.push({
        a: a.lineNo,
        b: b.lineNo,
        from,
        to,
        dur,
        interrupter: b.startSec > a.startSec ? b.lineNo : a.startSec > b.startSec ? a.lineNo : b.lineNo,
      });
    }
  }
  const chipsByLine = new Map<number, OverlapChip[]>();
  const put = (line: number, chip: OverlapChip): void => {
    const arr = chipsByLine.get(line);
    if (arr) arr.push(chip);
    else chipsByLine.set(line, [chip]);
  };
  for (const o of list) {
    put(o.a, { otherLineNo: o.b, dur: o.dur, fromSec: o.from, role: o.interrupter === o.a ? 'interrupter' : 'interrupted' });
    put(o.b, { otherLineNo: o.a, dur: o.dur, fromSec: o.from, role: o.interrupter === o.b ? 'interrupter' : 'interrupted' });
  }
  const starts = list.map((o) => o.from).sort((x, y) => x - y);
  return { list, chipsByLine, starts };
}

/* ============================ ④ 对轨层：packRows ============================ */

export const DEFAULT_MAX_SPAN_SEC = 45;
export const DEFAULT_MAX_PER_LANE = 3;

export interface TimelinePackRow {
  /** 行槽（1 起，渲染 key） */
  rowNo: number;
  startSec: number;
  endSec: number;
  /** [ch0 道, ch1 道]：同道内按 startSec 升序，**互不交叠**（有测试钉） */
  lanes: [TimelineTurn[], TimelineTurn[]];
}

/**
 * 贪心区间着色（移植裁决版 :462）：按 start 升序逐句尝试塞进已有行
 * （条件：行仍与本句时间相交、行跨度不超 maxSpan、目标道不超 maxPerCol、
 * 同道无区间冲突），全部失败才新开一行。**每句必有行**（新行无条件容纳），
 * 两条道固定（左=ch0、右=ch1，行跨度上限防「一行吞全通」）。
 */
export function packRows(
  turns: TimelineTurn[],
  opts: { maxSpan?: number; maxPerCol?: number } = {},
): TimelinePackRow[] {
  const maxSpan = opts.maxSpan ?? DEFAULT_MAX_SPAN_SEC;
  const maxPerCol = opts.maxPerCol ?? DEFAULT_MAX_PER_LANE;
  const rows: TimelinePackRow[] = [];
  for (const seg of orderSegments(turns)) {
    let placed: TimelinePackRow | null = null;
    for (const row of rows) {
      if (row.endSec <= seg.startSec + 1e-6) continue; // 行已收口
      if (seg.endSec - row.startSec > maxSpan) continue; // 跨度上限
      const lane = row.lanes[seg.ch];
      if (lane.length >= maxPerCol) continue; // 单道堆叠上限
      if (lane.some((s) => s.startSec < seg.endSec - 1e-6 && seg.startSec < s.endSec - 1e-6)) continue; // 同道冲突
      placed = row;
      break;
    }
    if (!placed) {
      placed = {
        rowNo: rows.length + 1,
        startSec: seg.startSec,
        endSec: seg.endSec,
        lanes: [[], []],
      };
      rows.push(placed);
    }
    placed.lanes[seg.ch].push(seg);
    placed.startSec = Math.min(placed.startSec, seg.startSec);
    placed.endSec = Math.max(placed.endSec, seg.endSec);
  }
  return rows;
}

/* ============================ ⑤ 导航层 ============================ */

/** 迷你图色段（Canvas 绘制在后续卡；这里只给时间→段数据，颜色由渲染侧按 ch 语义给） */
export interface MiniBar {
  ch: 0 | 1;
  lineNo: number;
  startSec: number;
  endSec: number;
}
export interface MiniBand {
  startSec: number;
  endSec: number;
}

export function buildMiniBars(turns: TimelineTurn[]): MiniBar[] {
  return turns.map((t) => ({ ch: t.ch, lineNo: t.lineNo, startSec: t.startSec, endSec: t.endSec }));
}

export function buildMiniOverlapBands(model: OverlapModel): MiniBand[] {
  return model.list.map((o) => ({ startSec: o.from, endSec: o.to }));
}

/**
 * 上一处/下一处重叠跳转索引（裁决版 :1033 jumpOverlap 的纯函数化）：
 *  - dir=+1：第一个 `> currentSec + eps` 的起点；dir=-1：最后一个 `< currentSec - eps`；
 *  - 返回 starts 的下标；**无目标返回 -1**（渲染侧据此真禁用按钮，不做假跳转）。
 */
export function jumpOverlapIndex(starts: number[], currentSec: number, dir: 1 | -1, eps = 0.05): number {
  if (!starts.length) return -1;
  if (dir > 0) {
    for (let i = 0; i < starts.length; i++) if (starts[i] > currentSec + eps) return i;
    return -1;
  }
  for (let i = starts.length - 1; i >= 0; i--) if (starts[i] < currentSec - eps) return i;
  return -1;
}

/* ============================ 阅读层辅助（纯展示映射） ============================ */

/**
 * 秒 → `MM:SS.ss`（超一小时补时位）。出处：裁决版 clock()，
 * 与 dialogue.secToClock（气泡角标 mm:ss）刻意不同——时间轴要百分秒精度。
 *
 * **cs 截断（floor，刻意选择，勿改回 toFixed）**：原型 toFixed(2) 四舍五入会把
 * 59.995–59.999 显示成 `01:00.00` 的邻居假象甚至跨分钟（原型实测有 `00:60.00` bug）；
 * 截断保证显示值 ≤ 真实位置，质证时「显示的时间」永不越过「实际的时间」。
 */
export function formatTurnClock(sec: number): string {
  const v = Number.isFinite(sec) ? Math.max(0, sec) : 0;
  const whole = Math.floor(v);
  const cs = Math.floor((v - whole) * 100);
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = whole % 60;
  const p = (n: number): string => String(n).padStart(2, '0');
  const tail = `${p(m)}:${p(s)}.${p(cs)}`;
  return h > 0 ? `${h}:${tail}` : tail;
}

/** 行号定宽显示（裁决版 pad(i+1,4)；重叠 chip 里指「与第 0042 行」同一格式） */
export function formatLineNo(lineNo: number): string {
  return String(Math.max(1, Math.floor(lineNo) || 1)).padStart(4, '0');
}

/** 时间语义声明（证据可信度条常驻文案；裁决版 §4 原文） */
export const TIMELINE_TIME_SEMANTIC_NOTE =
  '坐标为录音文件内位置，非通话墙钟；静音期不产生时间帧。';

/**
 * 时间戳精度来源（证据可信度条一格）：由话轮 words 实测形态派生，**不得**按供应商标注——
 * 豆包可能整批无字级、MiMo 恒无字级，说谎的只能是自己数出来的数。
 */
export function timestampPrecisionLabel(turns: TimelineTurn[]): string {
  if (!turns.length) return '';
  const withWords = turns.filter((t) => t.hasWords).length;
  if (withWords === 0) return '切片估计（无字级时间戳）';
  const valid = turns.filter((t) => t.wordsValid).length;
  if (valid === turns.length) return '字级（ASR 逐字时间戳）';
  return `字级部分可用（${valid}/${turns.length} 句逐字一致，其余整句降级）`;
}

/* ============================ ⑥ D7-2：搜索 / 筛选 / 警示 / 校验（零 IO 纯函数） ============================
   裁决版对应物：#q input（:1075 搜索 outline）、applyFilter（:1055 五态）、dataset.warn（:809 行级警示）、
   checkInvariants（:669 审计）。生产移植差异（报告列明）：
    - 搜索只认**正文**（原型 textContent 连行号/时间/chip 一起命中，属演示脏口径）；
    - 行级警示 = 可落到**单行**的纯判定（字级降级 ∪ 句尾超界）；话单缺口/截断等**整录级**警示
      不并入行级（否则「含警示」筛选=全匹配=假筛选），改由 auditTimeline 第 7 项承载并显在抽屉里。
*/

/** 搜索命中行号列表（升序）；空白 query → 空数组（诚实 0/0，不做「全匹配」） */
export function searchTurns(turns: TimelineTurn[], query: string): number[] {
  const q = query.trim();
  if (!q) return [];
  return turns.filter((t) => t.text.includes(q)).map((t) => t.lineNo);
}

/**
 * 上/下一处命中的下标推进（不做环绕：到头就是 -1，渲染侧真禁用按钮）；
 * currentIdx < 0（还没定位过）→ 从首/末进入。
 */
export function nextHitIndex(hits: number[], currentIdx: number, dir: 1 | -1): number {
  if (!hits.length) return -1;
  if (currentIdx < 0) return dir > 0 ? 0 : hits.length - 1;
  const n = currentIdx + dir;
  return n >= 0 && n < hits.length ? n : -1;
}

export type TimelineFilterMode = 'all' | 'ov' | 'self' | 'peer' | 'warn';

export interface FilterContext {
  /** 参与实质重叠的行号（chipsByLine 键集） */
  overlapLines: Set<number>;
  /** 有行级警示的行号（buildWarnIndex 键集） */
  warnLines: Set<number>;
}

/** 筛选谓词唯一出处：**只决定可见性，绝不重排/改写行号**（隐藏行跳号可见 = 事实层不变） */
export function matchesFilter(t: TimelineTurn, mode: TimelineFilterMode, ctx: FilterContext): boolean {
  switch (mode) {
    case 'all':
      return true;
    case 'ov':
      return ctx.overlapLines.has(t.lineNo);
    case 'self':
      return t.ch === 0;
    case 'peer':
      return t.ch === 1;
    case 'warn':
      return ctx.warnLines.has(t.lineNo);
  }
}

/** 句尾超界容差（秒）：ASR 尾字时间与 WAV 尾部取整之间本就 <0.5s 的毛刺 */
export const WARN_OVERRUN_TOL_SEC = 0.5;

/**
 * 单行警示理由（行级、纯判定，与 auditTimeline/checks 同一口径）：
 *  - 有字级数据但 `join(words)!==text` → 「字级不一致·已降级」（裁决版 chip.warn 同义，正文仍原文）；
 *  - `endSec > capturedSec + 容差` → 句尾超文件时长（转写覆盖与文件不符，须人工核对）。
 */
export function turnWarnReasons(t: TimelineTurn, opts: { capturedSec?: number | null } = {}): string[] {
  const out: string[] = [];
  if (t.hasWords && !t.wordsValid) out.push('字级不一致·已降级');
  const cap = opts.capturedSec;
  if (cap != null && Number.isFinite(cap) && cap > 0 && t.endSec > cap + WARN_OVERRUN_TOL_SEC) {
    out.push(`句尾超文件时长 ${(t.endSec - cap).toFixed(1)}s`);
  }
  return out;
}

/** 警示索引（「含警示」筛选与行内 ⚠ chip 的单一数据源） */
export function buildWarnIndex(turns: TimelineTurn[], opts: { capturedSec?: number | null } = {}): Map<number, string[]> {
  const m = new Map<number, string[]>();
  for (const t of turns) {
    const r = turnWarnReasons(t, opts);
    if (r.length) m.set(t.lineNo, r);
  }
  return m;
}

export interface AuditCheck {
  name: string;
  /**
   * 三态（Y-1，评审终裁）：true=通过 / false=不通过 / **null=未检查（前提数据未知）**。
   * null 不是通过——渲染侧必须三分支（✓ 绿 / ✗ 红 / — 中性），不得把未知染绿。
   */
  pass: boolean | null;
  detail: string;
}

export interface AuditResult {
  checks: AuditCheck[];
  stats: {
    turnCount: number;
    overlapCount: number;
    warnLineCount: number;
    wordsMismatchCount: number;
  };
}

/**
 * 数据校验（裁决版 checkInvariants 的生产移植）：证据一致性检查，纯函数、零 IO。
 * 原型的「还原彻底/上游破坏实测」三项依赖 split→reconstruct 演示管线（生产已一票否决停用
 * split，库里就是完整句），不照搬；改钉生产数据真正可满足的检查项——**恒 8 项**（D7-2 建卡时
 * 恒 7；D7-3B 吸收 T2-6 追加第 8 项「重叠覆盖完备性」）。校验抽屉是律师核验面：
 * 漏算重叠＝证据结构缺角，必须 ✗ 点名而不是静默通过。
 * `recordingHints` = 整录级完整性警示（store.integrityHints 输出注入，本函数不读 store）。
 */
export function auditTimeline(
  turns: TimelineTurn[],
  model: OverlapModel,
  rows: TimelinePackRow[],
  input: { capturedSec?: number | null; minOverlapSec?: number; recordingHints?: string[] } = {},
): AuditResult {
  const checks: AuditCheck[] = [];
  const minDur = input.minOverlapSec ?? DEFAULT_MIN_OVERLAP_SEC;

  let lnOk = true;
  turns.forEach((t, i) => {
    if (t.lineNo !== i + 1) lnOk = false;
  });
  checks.push({
    name: '行号严格单调且从 1 连续（事实层永不复用/跳号）',
    pass: lnOk,
    detail: lnOk ? `${turns.length} 行逐一对齐` : '存在跳号或重复',
  });

  const badTime = turns.filter((t) => !(t.startSec >= 0 && t.endSec >= t.startSec));
  checks.push({
    name: '时间合法（0 ≤ start ≤ end）',
    pass: badTime.length === 0,
    detail: badTime.length ? `违规行 ${badTime.map((t) => formatLineNo(t.lineNo)).join('、')}` : '全部合法',
  });

  let ovOk = true;
  for (const o of model.list) {
    if (!(o.a < o.b && o.from < o.to && Math.abs(o.dur - (o.to - o.from)) <= 1e-9 && o.dur >= minDur - 1e-9)) {
      ovOk = false;
    }
  }
  let chipTotal = 0;
  for (const arr of model.chipsByLine.values()) chipTotal += arr.length;
  if (chipTotal !== model.list.length * 2) ovOk = false;
  let startsOk = true;
  for (let i = 1; i < model.starts.length; i++) {
    if (model.starts[i] < model.starts[i - 1]) startsOk = false;
  }
  checks.push({
    name: `重叠结构自洽（a<b、from<to、dur≥${minDur}s、每处恰两枚 chip 互指、starts 升序）`,
    pass: ovOk && startsOk,
    detail: `${model.list.length} 处重叠 · ${chipTotal} 枚 chip`,
  });

  const assigned = rows.flatMap((r) => [...r.lanes[0], ...r.lanes[1]]);
  let laneOk = true;
  for (const r of rows) {
    for (const lane of r.lanes) {
      const s = [...lane].sort((x, y) => x.startSec - y.startSec);
      for (let i = 1; i < s.length; i++) {
        if (s[i].startSec < s[i - 1].endSec - 1e-6) laneOk = false;
      }
    }
  }
  checks.push({
    name: '对轨投影一致（全部话轮被分配 + 同道同行不相交）',
    pass: assigned.length === turns.length && laneOk,
    detail: `${rows.length} 行承载 ${assigned.length}/${turns.length} 话轮`,
  });

  const mism = turns.filter((t) => t.hasWords && !t.wordsValid);
  checks.push({
    name: "字级一致性 words.join('')===text（不一致必须降级、正文永不改字）",
    pass: mism.length === 0,
    detail: mism.length ? `${mism.length} 句不一致 → 已降级为整句显示` : '全部一致',
  });

  const cap = input.capturedSec;
  if (cap != null && Number.isFinite(cap) && cap > 0) {
    const over = turns.filter((t) => t.endSec > cap + WARN_OVERRUN_TOL_SEC);
    checks.push({
      name: `句尾不超文件时长（容差 ${WARN_OVERRUN_TOL_SEC}s）`,
      pass: over.length === 0,
      detail: over.length ? `超出 ${over.length} 句：转写覆盖与文件不符，须人工核对` : `全部落在 ${cap.toFixed(1)}s 内`,
    });
  } else {
    checks.push({
      name: `句尾不超文件时长（容差 ${WARN_OVERRUN_TOL_SEC}s）`,
      pass: null, // 未知态（Y-1）：不判通过也不判失败
      detail: '文件时长未知，未检查（不为未知编造通过依据）',
    });
  }

  const hints = input.recordingHints ?? [];
  checks.push({
    name: '整录完整性警示为空（截断/非优雅停止/话单缺口等，口径=integrityHints 注入）',
    pass: hints.length === 0,
    detail: hints.length ? hints.join('；') : '无',
  });

  // 第 8 项（D7-3B 吸收 T2-6）：重叠**覆盖完备性**——全部跨 ch 实质交集必须落在重叠并集内。
  // 第 3 项只验「列出的重叠自洽」（记了的对不对），本项验「该记的没漏」（漏算即 ✗）：
  // 完整 O(n²) 重算交集（**不做** buildOverlaps 的 start 提前 break，互为独立性检查），
  // dur < minDur 的边缘接触按定义不算实质重叠、不进射程（与第 3 项同一 minDur 口径）。
  const merged: Array<[number, number]> = [];
  for (const iv of [...model.list].map((o) => [o.from, o.to] as [number, number]).sort((x, y) => x[0] - y[0])) {
    const last = merged[merged.length - 1];
    if (last && iv[0] <= last[1] + 1e-9) last[1] = Math.max(last[1], iv[1]);
    else merged.push([iv[0], iv[1]]);
  }
  const covered = (from: number, to: number): boolean =>
    merged.some(([mf, mt]) => mf <= from + 1e-9 && to <= mt + 1e-9);
  const missedPairs: string[] = [];
  for (let i = 0; i < turns.length; i++) {
    for (let j = i + 1; j < turns.length; j++) {
      const a = turns[i];
      const b = turns[j];
      if (a.ch === b.ch) continue;
      const from = Math.max(a.startSec, b.startSec);
      const to = Math.min(a.endSec, b.endSec);
      // F-3（修复轮 P2）：与第 3 项 buildOverlaps 的 `dur < minDur` **严格同集**——
      // 曾写 `< minDur - 1e-9`，在 [minDur−1e-9, minDur) 窗内把第 3 项视为「非实质重叠」的
      // 交集多判为「应覆盖」＝理论假红窗；改严后漏算指控只可能来自真漏算。
      if (to - from < minDur) continue;
      if (!covered(from, to) && missedPairs.length < 8) missedPairs.push(`${formatLineNo(a.lineNo)}↔${formatLineNo(b.lineNo)}`);
    }
  }
  checks.push({
    name: `重叠覆盖完备（全部跨通道 ≥${minDur}s 交集都在重叠并集内，漏算即 ✗）`,
    pass: missedPairs.length === 0,
    detail: missedPairs.length ? `漏算交集：${missedPairs.join('、')}${missedPairs.length >= 8 ? '…' : ''}` : `并集 ${merged.length} 段全覆盖`,
  });

  return {
    checks,
    stats: {
      turnCount: turns.length,
      overlapCount: model.list.length,
      warnLineCount: buildWarnIndex(turns, { capturedSec: cap }).size,
      wordsMismatchCount: mism.length,
    },
  };
}

/**
 * 重叠清单页文本列（Y-4，裁决版 ovpage 语义）：**两侧各自独立截断 `limit` 字**——
 * 旧实现先拼「A / B」再整体裁剪，A 超长时 B 永不出现（清单页只剩单方证词）。
 * 单侧 ≤ limit 字不补省略号；分隔符用全角「／」避免与正文斜杠混淆。
 */
export function overlapPrintSnippet(textA: string, textB: string, limit = 26): string {
  const clip = (s: string): string => (s.length > limit ? `${s.slice(0, limit)}…` : s);
  return `${clip(textA)} ／ ${clip(textB)}`;
}

/* ============================ ⑦ D7-3B：校订草稿载荷（confirm 的 correctionsJson 唯一构造点） ============================
   草稿 Map（键=dialogue.segmentKey，值=dialogue.CorrectionEntry）→ 落库 JSON 串/null 的序列化
   **只有本函数这一个出口**，组件只转发（「一件事只允许一个出处」）。
*/

/** F-4（修复轮 2）：「已校订」文案搬家 dialogue.ts（文案家，与 correctionsAuditNote 同居——
 *  审计行=label+后缀，不再两处各写一遍；语义注释随符号同迁）。re-export 保组件与测试既有
 *  import 路径零改（caseNumber.ts 转发先例）；本模块仍是时间轴消费方的唯一 import 面。 */
export { CORRECTED_BADGE_LABEL, correctedBadgeLabel } from './dialogue';

/** 草稿与存量按「解析后语义」等价（键集相同且每条 text/at 相同）——
 *  键序、空白差异不算差异：未动过校对面的裸保存必须零写。 */
function sameCorrections(
  draft: ReadonlyMap<string, CorrectionEntry>,
  persisted: ReadonlyMap<string, CorrectionEntry>,
): boolean {
  if (draft.size !== persisted.size) return false;
  for (const [k, v] of draft) {
    const p = persisted.get(k);
    if (!p || p.text !== v.text || (p.at ?? '') !== (v.at ?? '')) return false;
  }
  return true;
}

/**
 * **Y-A 三规则（James 裁决，违反即打回）**——confirm 入参 `correctionsJson` 的唯一构造：
 *  ① 草稿空 且 存量 NULL/undefined ⇒ 传 `null`（COALESCE 保留，零写）；
 *  ② 草稿空 且 存量**解析后**非空 ⇒ 传 `''`（真清空：用户把每句都改回了 ASR 原文）；
 *     `''`/坏 JSON 解析按空 ⇒ 走 ① 等价抑制传 `null`——若照发 `''` 会把存量的坏串洗成
 *     空列并把 note 误标「人工校订转写」，那是伪造证据信号，不是清理。
 *  ③ **永不发 `'{}'`**（谎言标识符：空对象会让「有校订记录」与「无校订」在存量上不可分辨）。
 * 草稿非空 ⇒ `JSON.stringify` **全量替换**形态（键升序稳定序列化；COALESCE 是整列替换，
 * 载荷=存量+新增−已清，**非增量合并**——增量语义在后端没有对应物）；落库值形 `{t, at}`
 * （dialogue.parseCorrections JSDoc 是形状权威，本函数是其逆操作，at 缺省/空串则省略键）。
 *
 * 等价抑制（对 ① 的收窄，行为可证等价）：草稿与存量解析后语义相同（含两者都空）⇒ 传 `null`。
 * 必要性：后端 `correctionsChanged` 按**字符串不等**判定（callRecordingService.confirm 条款 4），
 * 存量键序/空白与本地序列化不同但语义相同时，若照发全量会把裸保存误标「人工校订转写」——
 * 证据信号被伪造，比多一次写严重。规则 ②③ 的射程（有实际变更的状态）不受影响。
 * 边界指向：存量串为 `''`/坏 JSON 时解析后为空 Map，与空草稿语义相同 ⇒ 由等价抑制（①）
 * 吸收，② 的实际条件是「存量解析后非空」——坏串不得被静默洗白。
 */
export function correctionsPayloadOf(
  draft: ReadonlyMap<string, CorrectionEntry>,
  persistedJson: string | null | undefined,
): string | null {
  if (sameCorrections(draft, parseCorrections(persistedJson))) return null; // ①（含等价抑制）
  if (draft.size === 0) return ''; // ②（走到这里存量必非空）
  const obj: Record<string, { t: string; at?: string }> = {};
  for (const k of [...draft.keys()].sort()) {
    const e = draft.get(k) as CorrectionEntry;
    obj[k] = e.at ? { t: e.text, at: e.at } : { t: e.text };
  }
  return JSON.stringify(obj); // ③：draft 非空 ⇒ 输出必含 ≥1 键
}
