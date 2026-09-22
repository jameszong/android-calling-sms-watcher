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
 * 本文件不做的事（后卡射程）：字级卡拉OK高亮、words 并集高亮区（union）、
 * 数据校验统计（checkInvariants）、reconstructTurns（旧库碎片还原）。
 */
import { orderSegments, type DialogueSegment, type DialogueWord } from './dialogue';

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
