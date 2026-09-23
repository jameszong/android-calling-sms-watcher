/**
 * D7-1 时间轴布局引擎表驱动单测（零 IO、零 DOM、零网络）。
 *
 * 必须钉住的不变量（裁决融合方案 §5 + 任务书红线）：
 *  1. buildTurns：行号严格单调、排序=orderSegments 口径（start 升序、同 start ch 小在前）、
 *     文本永不改写（不 trim 不拼接）、空文本剔除、wordsValid 只在逐字全等时为真；
 *  2. buildOverlaps：端点相接不算重叠；同 ch 不算重叠；a<b 且 from<to（区间有序）；
 *     chip 对称（一条重叠在双方行各出现一次，otherLineNo 互指）；minDur 阈值真实生效；
 *  3. packRows：全部话轮被分配（不吞不丢）；同道同行内区间两两不相交；道数恒 ≤2；
 *     maxSpan 防「一行吞全通」、maxPerCol 防单道无限堆叠；空输入给空输出；
 *  4. jumpOverlapIndex：前/后最近目标、越界 -1（渲染侧据此真禁用按钮）；
 *  5. formatTurnClock / formatLineNo / timestampPrecisionLabel：边界值表驱动。
 *
 * D7-2 追加钉（工具栏纯函数层）：
 *  6. searchTurns / nextHitIndex：只认正文、空白 query 诚实空集、跳转不环绕（到头 -1 ⇒ 真禁用）；
 *  7. matchesFilter：五态只决定可见性；「含警示」= 行级警示集合（整录级警示不在其中）；
 *  8. turnWarnReasons / buildWarnIndex：字级降级 ∪ 句尾超界（容差 0.5s；cap 未知不查不编造）；
 *  9. auditTimeline：八项恒在（D7-3B 增第 8 项「重叠覆盖完备性」=T2-6）、失败项必须点名、
 *     未知=第三态 pass:null（Y-1：未知≠通过）；
 *  10. overlapPrintSnippet：重叠清单页文本列两侧**各自**截断（Y-4：A 超长不得吞 B）；
 *  11. correctionsPayloadOf：Y-A 三规则全分支（空草稿+无存量⇒null／清空⇒''／永不'{}'）、
 *      全量替换非合并、落库值形 {t,at} 逆序列化、键升序稳定、等价抑制（裸保存零写不误标校订）；
 *  12. buildTombstones（D7-3B 修复轮 2 F-1）：与 buildTurns 剔除口径**严格互补**
 *      （turn keys ∪ tomb keys = 全集定序、两两不相交），trim 同口径、序=orderSegments、
 *      键=segmentKey 单源、text 永不 trim（事实层不改写同款纪律）。
 */
import { describe, it, expect } from 'vitest';
import {
  buildTurns,
  buildTombstones,
  buildOverlaps,
  packRows,
  jumpOverlapIndex,
  formatTurnClock,
  formatLineNo,
  timestampPrecisionLabel,
  buildMiniBars,
  buildMiniOverlapBands,
  searchTurns,
  nextHitIndex,
  matchesFilter,
  buildWarnIndex,
  turnWarnReasons,
  auditTimeline,
  overlapPrintSnippet,
  correctionsPayloadOf,
  correctedBadgeLabel,
  CORRECTED_BADGE_LABEL,
  WARN_OVERRUN_TOL_SEC,
  DEFAULT_MIN_OVERLAP_SEC,
  type FilterContext,
  type OverlapModel,
  type TimelineTurn,
} from '../src/callAudio/timelineLayout';
import { orderSegments, segmentKey } from '../src/callAudio/dialogue';
import type { CorrectionEntry, DialogueSegment, DialogueWord } from '../src/callAudio/dialogue';

/* ---------- 造数据工具 ---------- */

function seg(ch: 0 | 1, startSec: number, endSec: number, text: string, rawSpeaker?: string): DialogueSegment {
  return { ch, startSec, endSec, text, ...(rawSpeaker != null ? { rawSpeaker } : {}) };
}

/** 均匀字级时间戳：join(words)===text 恒成立（除非调用方故意破坏） */
function wordsOf(text: string, startSec: number, endSec: number): DialogueWord[] {
  const chars = [...text];
  const step = (endSec - startSec) / chars.length;
  return chars.map((c, i) => ({ text: c, startSec: startSec + i * step, endSec: startSec + (i + 1) * step }));
}

function turn(lineNo: number, ch: 0 | 1, startSec: number, endSec: number): TimelineTurn {
  return { lineNo, ch, startSec, endSec, text: `句${lineNo}`, hasWords: false, wordsValid: false };
}

/* ============================ buildTurns ============================ */

describe('buildTurns：事实层', () => {
  it('空输入 → 空话轮', () => {
    expect(buildTurns([])).toEqual([]);
  });

  it('单句 → 行号 1，字段原样', () => {
    const [t] = buildTurns([seg(0, 2.25, 3.69, '喂')]);
    expect(t).toMatchObject({ lineNo: 1, ch: 0, startSec: 2.25, endSec: 3.69, text: '喂' });
  });

  it.each([
    {
      name: '乱序输入按 start 升序重编行号（同 start 时 ch 小在前）',
      input: [seg(1, 5, 9, 'B'), seg(0, 0, 3, 'A'), seg(0, 5, 8, 'C')],
      want: [
        { lineNo: 1, text: 'A' },
        { lineNo: 2, text: 'C' },
        { lineNo: 3, text: 'B' },
      ],
    },
    {
      name: '空文本片段剔除且不占行号',
      input: [seg(0, 0, 1, '有'), seg(1, 1, 2, '   '), seg(0, 2, 3, '也')],
      want: [
        { lineNo: 1, text: '有' },
        { lineNo: 2, text: '也' },
      ],
    },
  ])('$name', ({ input, want }) => {
    const out = buildTurns(input);
    expect(out.map((t) => ({ lineNo: t.lineNo, text: t.text }))).toEqual(want);
    // 行号严格单调
    for (let i = 1; i < out.length; i++) expect(out[i].lineNo).toBe(out[i - 1].lineNo + 1);
  });

  it('文本永不改写：前后空格原样保留（法律文本零改字红线）', () => {
    const [t] = buildTurns([seg(0, 0, 1, '  喂  ')]);
    expect(t.text).toBe('  喂  ');
  });

  it.each([
    { name: '无 words', text: '喂', words: undefined, hasWords: false, valid: false },
    { name: 'words 为空数组', text: '喂', words: [], hasWords: false, valid: false },
    { name: 'words 逐字全等', text: '喂你好', words: wordsOf('喂你好', 0, 3), hasWords: true, valid: true },
    { name: 'words 拼接≠text（必须降级，不得改字）', text: '喂你好', words: [seg(0, 0, 1, '喂').text].map((x) => ({ text: x, startSec: 0, endSec: 1 })), hasWords: true, valid: false },
  ])('wordsValid：$name', ({ text, words, hasWords, valid }) => {
    const s = seg(0, 0, 3, text);
    if (words) s.words = words;
    const [t] = buildTurns([s]);
    expect(t.hasWords).toBe(hasWords);
    expect(t.wordsValid).toBe(valid);
  });
});

/* ============================ buildOverlaps ============================ */

describe('buildOverlaps：重叠=话轮间关系', () => {
  it.each([
    {
      name: '端点相接（b.start === a.end）不算重叠',
      turns: [turn(1, 0, 0, 5), turn(2, 1, 5, 10)],
      wantCount: 0,
    },
    {
      name: '同 ch 重叠不算话轮间关系（气泡/分轨件各自内部）',
      turns: [turn(1, 0, 0, 10), turn(2, 0, 2, 8)],
      wantCount: 0,
    },
    {
      name: '跨 ch 真重叠 1s → 1 处',
      turns: [turn(1, 0, 0, 10), turn(2, 1, 4, 5)],
      wantCount: 1,
    },
    {
      name: '全重叠（一短居一长之中）',
      turns: [turn(1, 0, 0, 10), turn(2, 1, 2, 8)],
      wantCount: 1,
    },
    {
      name: '一行与多行重叠 → 每对一条（chip 各归各行的数量）',
      turns: [turn(1, 1, 6.37, 15.97), turn(2, 0, 9.13, 9.57), turn(3, 0, 14.21, 19.37)],
      wantCount: 2,
    },
  ])('$name', ({ turns, wantCount }) => {
    expect(buildOverlaps(turns).list).toHaveLength(wantCount);
  });

  it('交集区间有序：a<b、from=max(start)、to=min(end)、from<to', () => {
    const model = buildOverlaps([turn(1, 1, 6.37, 15.97), turn(2, 0, 9.13, 9.57), turn(3, 0, 14.21, 19.37)]);
    for (const o of model.list) {
      expect(o.a).toBeLessThan(o.b);
      expect(o.from).toBeLessThan(o.to);
      expect(Math.abs(o.dur - (o.to - o.from))).toBeLessThan(1e-9);
    }
    // 靶例数字（裁决版 §5-2 的实测锚点）
    expect(model.list[0]).toMatchObject({ a: 1, b: 2, from: 9.13, to: 9.57 });
    expect(model.list[1]).toMatchObject({ a: 1, b: 3, from: 14.21, to: 15.97 });
    expect(model.list[0].dur).toBeCloseTo(0.44, 2);
    expect(model.list[1].dur).toBeCloseTo(1.76, 2);
  });

  it('chip 对称：一条重叠在双方行各一枚，otherLineNo 互指，fromSec 同值', () => {
    const model = buildOverlaps([turn(1, 0, 0, 10), turn(2, 1, 4, 6)]);
    const ca = model.chipsByLine.get(1) ?? [];
    const cb = model.chipsByLine.get(2) ?? [];
    expect(ca).toHaveLength(1);
    expect(cb).toHaveLength(1);
    expect(ca[0].otherLineNo).toBe(2);
    expect(cb[0].otherLineNo).toBe(1);
    expect(ca[0].fromSec).toBe(cb[0].fromSec);
    expect(ca[0].dur).toBe(cb[0].dur);
  });

  it('插话方 = 后开口一行；双方 chip 的 role 互反', () => {
    const model = buildOverlaps([turn(1, 1, 6, 16), turn(2, 0, 9, 10)]);
    const o = model.list[0];
    expect(o.interrupter).toBe(2); // 第 2 行后开口
    expect(model.chipsByLine.get(2)?.[0].role).toBe('interrupter');
    expect(model.chipsByLine.get(1)?.[0].role).toBe('interrupted');
  });

  it.each([
    { name: '0.12s < 默认阈值 0.15s → 不进 list，也不给 chip', dur: 0.12, inList: false },
    { name: '0.2s ≥ 阈值 → 进 list 且双行各一枚 chip', dur: 0.2, inList: true },
  ])('minDur 阈值：$name', ({ dur, inList }) => {
    const model = buildOverlaps([turn(1, 0, 0, 10), turn(2, 1, 5, 5 + dur)]);
    expect(model.list.length).toBe(inList ? 1 : 0);
    expect(model.chipsByLine.size).toBe(inList ? 2 : 0);
  });

  it('dur 恰等于阈值（0.15）→ 边界语义为**含**（≥ 进 list，两行各一枚 chip）', () => {
    // 同区间 [0, 0.15]：from=max(0,0)=0、to=min(0.15,0.15)=0.15，dur=0.15−0 与字面量逐位相等，
    // 不引入 5.15−5 那类减法漂移，真正的「恰界」用例（评审 P2-6②）。
    const model = buildOverlaps([turn(1, 0, 0, 0.15), turn(2, 1, 0, 0.15)]);
    expect(model.list).toHaveLength(1);
    expect(model.list[0].dur).toBe(DEFAULT_MIN_OVERLAP_SEC);
    expect(model.chipsByLine.size).toBe(2);
  });

  it('startSec 全等（同刻开口）→ interrupter 兜底归 b（行号靠后一行），role 仍互反', () => {
    const model = buildOverlaps([turn(1, 0, 0, 5), turn(2, 1, 0, 3)]);
    expect(model.list[0].interrupter).toBe(2);
    expect(model.chipsByLine.get(2)?.[0].role).toBe('interrupter');
    expect(model.chipsByLine.get(1)?.[0].role).toBe('interrupted');
  });

  it('一行与两行各重叠 → 该行恰得 2 枚 chip、对方行各 1 枚（全枚举例，评审 P2-6③）', () => {
    const model = buildOverlaps([turn(1, 1, 6.37, 15.97), turn(2, 0, 9.13, 9.57), turn(3, 0, 14.21, 19.37)]);
    expect(model.chipsByLine.get(1)?.map((c) => c.otherLineNo)).toEqual([2, 3]); // list 序：按 b 升序
    expect(model.chipsByLine.get(1)?.map((c) => c.role)).toEqual(['interrupted', 'interrupted']);
    expect(model.chipsByLine.get(2)?.map((c) => c.otherLineNo)).toEqual([1]);
    expect(model.chipsByLine.get(3)?.map((c) => c.otherLineNo)).toEqual([1]);
    expect(model.chipsByLine.get(2)?.[0].role).toBe('interrupter');
    expect(model.chipsByLine.get(3)?.[0].role).toBe('interrupter');
  });

  it('自定义 minDur 生效（阈值口径不写死）', () => {
    const turns = [turn(1, 0, 0, 10), turn(2, 1, 5, 5.2)];
    expect(buildOverlaps(turns, DEFAULT_MIN_OVERLAP_SEC).list).toHaveLength(1); // 0.2s ≥ 0.15
    expect(buildOverlaps(turns, 0.25).list).toHaveLength(0); // 自定义阈值收紧 → 出局
  });

  it('starts 升序（跳转序列的有序性前提）', () => {
    const model = buildOverlaps([
      turn(1, 0, 0, 30),
      turn(2, 1, 5, 7),
      turn(3, 1, 20, 22),
      turn(4, 1, 27, 29),
    ]);
    expect(model.starts).toHaveLength(3);
    expect(model.starts).toEqual([...model.starts].sort((a, b) => a - b));
  });
});

/* ============================ packRows ============================ */

describe('packRows：对轨层贪心着色', () => {
  function allAssigned(rows: ReturnType<typeof packRows>): TimelineTurn[] {
    return rows.flatMap((r) => [...r.lanes[0], ...r.lanes[1]]);
  }

  it('空输入 → 空行集', () => {
    expect(packRows([])).toEqual([]);
  });

  it.each([
    {
      name: '顺序无交叠两句 → 各占一行（行收口后不再塞）',
      turns: [turn(1, 0, 0, 4), turn(2, 1, 6, 10)],
      wantRows: 2,
    },
    {
      name: '跨 ch 交叠两句 → 同一行两道',
      turns: [turn(1, 0, 0, 10), turn(2, 1, 4, 6)],
      wantRows: 1,
    },
    {
      name: '单句自成一通',
      turns: [turn(1, 1, 3, 9)],
      wantRows: 1,
    },
    {
      name: 'maxPerCol=3：一条长句撑住行窗口，同 ch 四句不交叠 → 第 4 句溢出开新行',
      turns: [turn(1, 1, 0, 12), turn(2, 0, 0, 2), turn(3, 0, 3, 5), turn(4, 0, 6, 8), turn(5, 0, 9, 11)],
      wantRows: 2,
    },
    {
      name: '同 ch 互叠的三句 → 各自开一行（同道相交是硬禁，不是堆叠上限的功劳）',
      turns: [turn(1, 0, 0, 40), turn(2, 0, 1, 39), turn(3, 0, 2, 38)],
      wantRows: 3,
    },
    {
      name: 'maxSpan：0–40 与 4–60（跨度将超 45）→ 强制分行，防一行吞全通',
      turns: [turn(1, 0, 0, 40), turn(2, 1, 4, 60)],
      wantRows: 2,
    },
  ])('$name', ({ turns, wantRows }) => {
    const rows = packRows(turns, { maxSpan: 45, maxPerCol: 3 });
    expect(rows).toHaveLength(wantRows);
  });

  it('不变量：全部话轮被分配（不吞不丢）、行号集合相等', () => {
    const turns = [
      turn(1, 0, 0, 10), turn(2, 1, 2, 4), turn(3, 0, 3, 20),
      turn(4, 1, 12, 30), turn(5, 1, 15, 16), turn(6, 0, 25, 50),
    ];
    const rows = packRows(turns);
    const assigned = allAssigned(rows).map((t) => t.lineNo).sort((a, b) => a - b);
    expect(assigned).toEqual(turns.map((t) => t.lineNo).sort((a, b) => a - b));
  });

  it('不变量：同道同行内区间两两不相交；道数恒 ≤2', () => {
    const turns: TimelineTurn[] = [];
    // 铺 60 句交叠迷宫（0.5s 抖动起止）
    for (let i = 0; i < 60; i++) {
      turns.push(turn(i + 1, (i % 2) as 0 | 1, i * 1.0, i * 1.0 + 5 + (i % 3) * 0.5));
    }
    const maxSpan = 12;
    const rows = packRows(turns, { maxSpan, maxPerCol: 4 });
    expect(rows.length).toBeGreaterThan(1);
    for (const r of rows) {
      expect(r.lanes).toHaveLength(2);
      for (const lane of r.lanes) {
        const sorted = [...lane].sort((a, b) => a.startSec - b.startSec);
        for (let i = 1; i < sorted.length; i++) {
          expect(sorted[i].startSec).toBeGreaterThanOrEqual(sorted[i - 1].endSec - 1e-6);
        }
      }
      // 行跨度不变量（评审 P2-6①）：窗口 ≤ maxSpan，唯一合法例外是行内**单个话轮**
      // 自己就超 maxSpan（>45s 长句自成一行是新行无条件容纳的既定语义）。
      const longestTurn = Math.max(...allAssigned([r]).map((t) => t.endSec - t.startSec));
      expect(r.endSec - r.startSec).toBeLessThanOrEqual(Math.max(maxSpan, longestTurn) + 1e-6);
    }
  });

  it('行号 rowNo 从 1 连续', () => {
    const rows = packRows([turn(1, 0, 0, 4), turn(2, 0, 6, 10), turn(3, 1, 12, 16)]);
    expect(rows.map((r) => r.rowNo)).toEqual([1, 2, 3]);
  });
});

/* ============================ 导航层 ============================ */

describe('jumpOverlapIndex：跳重叠索引', () => {
  const starts = [2.0, 5.5, 9.0];
  it.each([
    { name: '起点之前 → 第 1 处', xs: starts, t: 0, dir: 1 as const, want: 0 },
    { name: '恰在某处（+eps 内不算下一处）→ 再下一处', xs: starts, t: 2.0, dir: 1 as const, want: 1 },
    { name: '最后之后 → -1（下一处禁用）', xs: starts, t: 12, dir: 1 as const, want: -1 },
    { name: '末尾之后向前 → 最后一处', xs: starts, t: 9.5, dir: -1 as const, want: 2 },
    { name: '第一处之前 → -1（上一处禁用）', xs: starts, t: 1, dir: -1 as const, want: -1 },
    { name: '空序列 → 两侧都 -1', xs: [] as number[], t: 3, dir: 1 as const, want: -1 },
  ])('$name', ({ xs, t, dir, want }) => {
    expect(jumpOverlapIndex(xs, t, dir)).toBe(want);
  });
});

describe('迷你图色段数据', () => {
  it('bars 与话轮一一对应、bands 与实质重叠一一对应', () => {
    const turns = [turn(1, 0, 0, 10), turn(2, 1, 4, 6)];
    const model = buildOverlaps(turns);
    expect(buildMiniBars(turns)).toHaveLength(2);
    expect(buildMiniOverlapBands(model)).toEqual([{ startSec: 4, endSec: 6 }]);
  });
});

/* ============================ 阅读层格式化 ============================ */

describe('formatTurnClock / formatLineNo', () => {
  it.each([
    [0, '00:00.00'],
    [3.5, '00:03.50'],
    [65.25, '01:05.25'],
    [3661.5, '1:01:01.50'],
    [-3, '00:00.00'],
    [Number.NaN, '00:00.00'],
    // cs 截断防回归钉（评审 P2-2）：toFixed(2) 会四舍五入成 01:00.00（原型 `00:60.00` 类跨分钟假象）
    [59.999, '00:59.99'],
  ])('formatTurnClock(%s)', (input, out) => {
    expect(formatTurnClock(input)).toBe(out);
  });

  it.each([
    [1, '0001'],
    [42, '0042'],
    [400, '0400'],
    [12345, '12345'],
  ])('formatLineNo(%s) → %s', (input, out) => {
    expect(formatLineNo(input)).toBe(out);
  });
});

describe('timestampPrecisionLabel：按话轮实测派生，不按供应商标注', () => {
  function t(hasWords: boolean, valid: boolean): TimelineTurn {
    return { ...turn(1, 0, 0, 1), hasWords, wordsValid: valid };
  }
  it.each([
    { name: '空话轮 → 空串（渲染侧显「—」）', turns: [], want: '' },
    { name: '全无字级（MiMo/切片件）', turns: [t(false, false), t(false, false)], want: '切片估计（无字级时间戳）' },
    { name: '全部逐字一致', turns: [t(true, true), t(true, true)], want: '字级（ASR 逐字时间戳）' },
    { name: '部分一致 → 报明降级面', turns: [t(true, true), t(true, false)], want: '字级部分可用（1/2 句逐字一致，其余整句降级）' },
    { name: '有 words 但全部不一致', turns: [t(true, false)], want: '字级部分可用（0/1 句逐字一致，其余整句降级）' },
  ])('$name', ({ turns, want }) => {
    expect(timestampPrecisionLabel(turns)).toBe(want);
  });
});

/* ============================ D7-2 ⑥ 造数据工具 ============================ */

/** 直接造 TimelineTurn（绕过 buildTurns，便于注入跳号/坏时间等病态数据） */
function mkTurn(lineNo: number, ch: 0 | 1, startSec: number, endSec: number, over: Partial<TimelineTurn> = {}): TimelineTurn {
  return { lineNo, ch, startSec, endSec, text: over.text ?? `句${lineNo}`, hasWords: false, wordsValid: false, ...over };
}
const EMPTY_MODEL: OverlapModel = { list: [], chipsByLine: new Map(), starts: [] };

/* ============================ D7-2 ⑥：搜索 ============================ */

describe('searchTurns：只认正文（行号/时间/chip 不参与命中——原型脏口径不移植）', () => {
  const ts = [
    mkTurn(1, 0, 0, 1, { text: '喂，你好' }),
    mkTurn(2, 1, 1, 2, { text: '你好律师' }),
    mkTurn(3, 0, 2, 3, { text: '开庭 时间 确认' }),
  ];
  it.each([
    { name: '空白 query → 诚实空集（不做全匹配假命中）', q: '   ', want: [] as number[] },
    { name: '无命中 → 空集（渲染 0/0）', q: '不存在', want: [] as number[] },
    { name: '单命中', q: '律师', want: [2] },
    { name: '多命中按行号升序', q: '你好', want: [1, 2] },
    { name: '含内部空格的查询原样匹配正文', q: '开庭 时间', want: [3] },
  ])('$name', ({ q, want }) => {
    expect(searchTurns(ts, q)).toEqual(want);
  });
});

describe('nextHitIndex：推进不环绕（到头 -1 ⇒ 按钮真禁用，无假跳转）', () => {
  it.each([
    { name: '空命中集任何方向都是 -1', hits: [] as number[], idx: -1, dir: 1 as const, want: -1 },
    { name: '未定位（idx=-1）向后进入第一处', hits: [2, 5], idx: -1, dir: 1 as const, want: 0 },
    { name: '未定位向前进入最后一处', hits: [2, 5], idx: -1, dir: -1 as const, want: 1 },
    { name: '中段推进', hits: [2, 5, 9], idx: 1, dir: 1 as const, want: 2 },
    { name: '末位再向前 → -1（不环绕）', hits: [2, 5, 9], idx: 2, dir: 1 as const, want: -1 },
    { name: '首位再向后 → -1（不环绕）', hits: [2, 5, 9], idx: 0, dir: -1 as const, want: -1 },
  ])('$name', ({ hits, idx, dir, want }) => {
    expect(nextHitIndex(hits, idx, dir)).toBe(want);
  });
});

/* ============================ D7-2 ⑥：警示索引（行级） ============================ */

describe('turnWarnReasons / buildWarnIndex：字级降级 ∪ 句尾超界', () => {
  it.each([
    { name: '无字级数据 → 不算警示（切片估计是形态不是异常）', t: mkTurn(1, 0, 0, 1), cap: 10, want: [] as string[] },
    { name: '字级一致 → 无警示', t: mkTurn(1, 0, 0, 1, { hasWords: true, wordsValid: true }), cap: 10, want: [] as string[] },
    { name: '字级不一致 → 降级警示', t: mkTurn(1, 0, 0, 1, { hasWords: true, wordsValid: false }), cap: 10, want: ['字级不一致·已降级'] },
    { name: '句尾超界报出差值', t: mkTurn(1, 0, 0, 11.2), cap: 10, want: ['句尾超文件时长 1.2s'] },
    { name: '容差内毛刺不报（尾字取整本就 <0.5s）', t: mkTurn(1, 0, 0, 10 + WARN_OVERRUN_TOL_SEC), cap: 10, want: [] as string[] },
    { name: 'cap 未知 → 不检查不编造', t: mkTurn(1, 0, 0, 999), cap: null, want: [] as string[] },
    {
      name: '双理由并存按固定序（降级在前）',
      t: mkTurn(1, 0, 0, 12, { hasWords: true, wordsValid: false }),
      cap: 10,
      want: ['字级不一致·已降级', '句尾超文件时长 2.0s'],
    },
  ])('$name', ({ t, cap, want }) => {
    expect(turnWarnReasons(t, { capturedSec: cap })).toEqual(want);
  });

  it('buildWarnIndex 只收录有理由的行，键=行号', () => {
    const idx = buildWarnIndex(
      [mkTurn(1, 0, 0, 1), mkTurn(2, 1, 1, 12), mkTurn(3, 0, 12, 13, { hasWords: true, wordsValid: false })],
      { capturedSec: 10 },
    );
    expect([...idx.keys()]).toEqual([2, 3]);
    expect(idx.get(2)).toEqual(['句尾超文件时长 2.0s']);
  });
});

/* ============================ D7-2 ⑥：筛选五态 ============================ */

describe('matchesFilter：只决定可见性，绝不重排行号', () => {
  const ts = [mkTurn(1, 0, 0, 1), mkTurn(2, 1, 1, 2), mkTurn(3, 1, 2, 3)];
  const ctx: FilterContext = { overlapLines: new Set([2]), warnLines: new Set([3]) };
  it.each([
    { name: '全部：全可见', mode: 'all' as const, want: [1, 2, 3] },
    { name: '仅重叠：只认参与实质重叠的行', mode: 'ov' as const, want: [2] },
    { name: '仅我方（ch=0）', mode: 'self' as const, want: [1] },
    { name: '仅对方（ch=1）', mode: 'peer' as const, want: [2, 3] },
    { name: '含警示：行级警示集合（整录级不在内——否则全匹配=假筛选）', mode: 'warn' as const, want: [3] },
  ])('$mode：$name', ({ mode, want }) => {
    expect(ts.filter((t) => matchesFilter(t, mode, ctx)).map((t) => t.lineNo)).toEqual(want);
  });
  it('隐藏后行号保持原号（可见序列允许跳号）', () => {
    const shown = ts.filter((t) => matchesFilter(t, 'ov', ctx));
    expect(shown.map((t) => t.lineNo)).toEqual([2]); // 不是 [1]
  });
});

/* ============================ D7-2 ⑥：数据校验（D7-3B 起恒八项） ============================ */

describe('auditTimeline：证据一致性八项（未知≠通过）', () => {
  const clean = [mkTurn(1, 0, 0, 1), mkTurn(2, 1, 1, 2)];

  it('健康小集：八项恒在且全过；stats 计数正确', () => {
    const r = auditTimeline(clean, EMPTY_MODEL, packRows(clean), { capturedSec: 5 });
    expect(r.checks).toHaveLength(8);
    expect(r.checks.every((c) => c.pass)).toBe(true);
    expect(r.stats).toEqual({ turnCount: 2, overlapCount: 0, warnLineCount: 0, wordsMismatchCount: 0 });
  });

  it('行号跳号 → 第 1 项失败点名', () => {
    const r = auditTimeline([mkTurn(1, 0, 0, 1), mkTurn(3, 1, 1, 2)], EMPTY_MODEL, [], {});
    expect(r.checks[0].pass).toBe(false);
    expect(r.checks[0].detail).toBe('存在跳号或重复');
  });

  it('时间非法（start<0 或 end<start）→ 第 2 项失败并列出违规行号', () => {
    const bad = [mkTurn(1, 0, -1, 2), mkTurn(2, 1, 3, 2)];
    const r = auditTimeline(bad, EMPTY_MODEL, [], {});
    expect(r.checks[1].pass).toBe(false);
    expect(r.checks[1].detail).toContain('0001');
    expect(r.checks[1].detail).toContain('0002');
  });

  it('重叠阈值/双 chip 对称破坏 → 第 3 项失败', () => {
    const turns = [mkTurn(1, 0, 0, 6), mkTurn(2, 1, 4, 10)];
    const model = buildOverlaps(turns); // 真模型：4–6 重叠 2s
    expect(auditTimeline(turns, model, packRows(turns), {}).checks[2].pass).toBe(true);
    // 手工破坏：dur 与区间不符
    const broken: OverlapModel = { ...model, list: [{ ...model.list[0], dur: 0.01 }] };
    expect(auditTimeline(turns, broken, packRows(turns), {}).checks[2].pass).toBe(false);
  });

  it('字级不一致 → 第 5 项失败并声明已降级（正文不改写的口径）', () => {
    const r = auditTimeline(
      [mkTurn(1, 0, 0, 1, { hasWords: true, wordsValid: false })],
      EMPTY_MODEL,
      [],
      {},
    );
    expect(r.checks[4].pass).toBe(false);
    expect(r.checks[4].detail).toBe('1 句不一致 → 已降级为整句显示');
    expect(r.stats.wordsMismatchCount).toBe(1);
    expect(r.stats.warnLineCount).toBe(1);
  });

  it('句尾超界：cap 已知→第 6 项判；cap 未知→pass:null 第三态（明示未检查，不染绿也不判红）', () => {
    const over = [mkTurn(1, 0, 0, 20)];
    const known = auditTimeline(over, EMPTY_MODEL, [], { capturedSec: 10 });
    expect(known.checks[5].pass).toBe(false);
    const unknown = auditTimeline(over, EMPTY_MODEL, [], {});
    // Y-1：未知态必须是 null——布尔 true 会被抽屉渲染成绿色「✓通过」，与测试名自相矛盾
    expect(unknown.checks[5].pass).toBeNull();
    expect(unknown.checks[5].detail).toContain('未检查');
  });

  it('整录级警示走第 7 项（注入 integrityHints 口径），不进行级筛选', () => {
    const r = auditTimeline(clean, EMPTY_MODEL, packRows(clean), {
      recordingHints: ['录音被截断（进程异常退出或未优雅停止）'],
    });
    expect(r.checks[6].pass).toBe(false);
    expect(r.checks[6].detail).toContain('截断');
    // 第 7 项失败不影响任何行的行级警示索引（筛选「含警示」不因此全匹配）
    expect(r.stats.warnLineCount).toBe(0);
  });

  it('对轨投影：话轮漏分配 → 第 4 项失败', () => {
    const rows = packRows([clean[0]]); // 只装了第 1 行
    const r = auditTimeline(clean, EMPTY_MODEL, rows, {});
    expect(r.checks[3].pass).toBe(false);
    expect(r.checks[3].detail).toBe('1 行承载 1/2 话轮');
  });
});

/* ============================ D7-2 修复轮 Y-4：重叠清单页文本列 ============================ */

describe('overlapPrintSnippet：两侧各自截断（A 超长不得吞 B）', () => {
  const A30 = '甲'.repeat(30);
  const B10 = '乙方陈述共十个字不够';
  const short = '短句';
  it('A 超长 30 字 + B 10 字 → B 必须完整出现（旧拼接后裁剪会把 B 裁没）', () => {
    const out = overlapPrintSnippet(A30, B10);
    expect(out).toContain(B10); // B 短于 limit 不补点，原样在尾段
    expect(out).toContain('甲'.repeat(26) + '…'); // A 只留前 26 字 + 省略号
    expect(out).toMatch(/^甲{26}… ／ 乙方陈述共十个字不够$/);
  });
  it.each([
    { name: '两侧都短 → 原样并列无省略号', a: short, b: B10, want: `${short} ／ ${B10}` },
    { name: 'B 超长对称截断', a: short, b: '乙'.repeat(30), want: `${short} ／ ${'乙'.repeat(26)}…` },
    { name: '空 A 仍保留分隔与 B（信息不丢）', a: '', b: short, want: ` ／ ${short}` },
    { name: '恰 limit 字不补点（> 才截）', a: '丙'.repeat(26), b: short, want: `${'丙'.repeat(26)} ／ ${short}` },
  ])('$name', ({ a, b, want }) => {
    expect(overlapPrintSnippet(a, b)).toBe(want);
  });
});

/* ==================== D7-3B E：audit 第 8 项「重叠覆盖完备性」（T2-6 吸收） ====================
   第 3 项只验「列出的重叠自洽」，第 8 项验「该记的一个没漏」——两面独立，
   漏算必须红在覆盖项上，而不是靠结构自洽蒙混过关。 */

describe('auditTimeline 第 8 项：重叠覆盖完备（全部跨 ch 实质交集 ∈ 重叠并集）', () => {
  const EMPTY: OverlapModel = EMPTY_MODEL;

  it('自洽全绿的空模型 ≠ 没漏：真实交集未记录 ⇒ 第 3 项过、第 8 项红并点名行对', () => {
    const ts = [mkTurn(1, 0, 0, 6), mkTurn(2, 1, 4, 10)]; // 交集 [4,6] dur 2s 实质
    const r = auditTimeline(ts, EMPTY, packRows(ts), {});
    expect(r.checks[2].pass).toBe(true); // 没记的无从自洽——正因如此才需要第 8 项
    expect(r.checks[7].pass).toBe(false);
    expect(r.checks[7].detail).toContain('0001↔0002');
  });

  it('真模型（buildOverlaps 全量记录）⇒ 全覆盖通过', () => {
    const ts = [mkTurn(1, 0, 0, 6), mkTurn(2, 1, 4, 10)];
    const r = auditTimeline(ts, buildOverlaps(ts), packRows(ts), {});
    expect(r.checks[7].pass).toBe(true);
    expect(r.checks[7].detail).toContain('全覆盖');
  });

  it('非实质交集（dur < minDur）不进射程：未记录也不算漏（与第 3 项同一 minDur 口径）', () => {
    const ts = [mkTurn(1, 0, 0, 1), mkTurn(2, 1, 0.95, 2)]; // 交集 0.05s
    const r = auditTimeline(ts, EMPTY, packRows(ts), {});
    expect(r.checks[7].pass).toBe(true);
  });

  // F-3（修复轮 P2）边界钉：第 8 项射程门槛由 `< minDur - 1e-9` 收紧为 `< minDur`，
  // 与 buildOverlaps 的 `dur < minDur` **严格同集**——旧口径在 [minDur−1e-9, minDur)
  // 窗内指控一个第 3 项根本不要求记录的交集＝理论假红窗。
  it('F-3 边界：交集恰等于 minDur ⇒ 进射程（两口径一致，未记录必红）', () => {
    const ts = [mkTurn(1, 0, 0, 10), mkTurn(2, 1, 9, 20)]; // 交集 [9,10]，dur=1 恰等门槛
    const r = auditTimeline(ts, EMPTY, packRows(ts), { minOverlapSec: 1 });
    expect(r.checks[7].pass).toBe(false);
    expect(r.checks[7].detail).toContain('0001↔0002');
  });

  it('F-3 边界：交集 dur ∈ (minDur−1e-9, minDur)（旧假红窗）⇒ 不进射程，第 8 项不假红', () => {
    // 9.00000000005 > 9 严格成立（ulp≈1.8e-15 ≪ 5e-11），10−该值 ⇒ dur≈1−5e-11 ∈ 旧窗
    const ts = [mkTurn(1, 0, 0, 10), mkTurn(2, 1, 9.00000000005, 20)];
    const r = auditTimeline(ts, EMPTY, packRows(ts), { minOverlapSec: 1 });
    expect(r.checks[7].pass).toBe(true);
  });

  it('并集按 merge 后区间覆盖：相邻两段并集盖住的交集不误报', () => {
    const ts = [mkTurn(1, 0, 2, 9), mkTurn(2, 1, 2, 5), mkTurn(3, 1, 4, 9)];
    const full: OverlapModel = {
      list: [
        { a: 1, b: 2, from: 2, to: 5, dur: 3, interrupter: 2 },
        { a: 1, b: 3, from: 4, to: 9, dur: 5, interrupter: 3 },
      ],
      chipsByLine: new Map(),
      starts: [2, 4],
    };
    expect(auditTimeline(ts, full, packRows(ts), {}).checks[7].pass).toBe(true);
  });

  it('部分记录：漏掉 [4,9] 交集 ⇒ 点名 0001↔0003，[2,5] 不误伤', () => {
    const ts = [mkTurn(1, 0, 2, 9), mkTurn(2, 1, 2, 5), mkTurn(3, 1, 4, 9)];
    const partial: OverlapModel = {
      list: [{ a: 1, b: 2, from: 2, to: 5, dur: 3, interrupter: 2 }],
      chipsByLine: new Map(),
      starts: [2],
    };
    const r = auditTimeline(ts, partial, packRows(ts), {});
    expect(r.checks[7].pass).toBe(false);
    expect(r.checks[7].detail).toContain('0001↔0003');
    expect(r.checks[7].detail).not.toContain('0001↔0002');
  });
});

/* ==================== D7-3B Y-A：校订草稿载荷序列化（三规则全分支） ==================== */

describe('correctionsPayloadOf：Y-A 三规则（James 裁决，违反即打回）', () => {
  const K1 = '0@1.00-2.00';
  const K2 = '1@3.00-4.50';
  const PERSIST = `{"${K1}":{"t":"存量改文","at":"2026-09-23T12:00:00.000Z"}}`;
  const m = (...e: [string, CorrectionEntry][]) => new Map<string, CorrectionEntry>(e);

  it.each([
    { name: '①草稿空 + 存量 NULL ⇒ null（COALESCE 保留，零写）', draft: m(), persisted: null as string | null | undefined, want: null },
    { name: '①草稿空 + 存量 undefined ⇒ null', draft: m(), persisted: undefined as string | null | undefined, want: null },
    // F-4（修复轮裁断同步）：`''` 解析后按空 ⇒ 归 ① 等价抑制传 null；若照发 `''`
    // 会把存量洗成空列并把 note 误标「人工校订转写」＝伪造证据信号，故传 null 是正解。
    { name: '①草稿空 + 存量 "" ⇒ null（解析后空 ⇒ 等价抑制；照发 "" 会洗坏串+伪造 note 信号）', draft: m(), persisted: '', want: null },
    { name: '②草稿空 + 存量非空 ⇒ ""（全句改回原文＝真清空）', draft: m(), persisted: PERSIST, want: '' },
    { name: '脏存量（坏 JSON）解析按空：空草稿 ⇒ null（不为脏串编造清空写）', draft: m(), persisted: '[', want: null },
  ])('$name', ({ draft, persisted, want }) => {
    expect(correctionsPayloadOf(draft, persisted)).toBe(want);
  });

  it('非空草稿 ⇒ 全量替换形态（不与存量合并：K1 不在载荷即整列替换后消失）', () => {
    const persistBoth = `{"${K1}":{"t":"甲"},"${K2}":{"t":"乙"}}`;
    const out = correctionsPayloadOf(m([K2, { text: '乙改' }]), persistBoth);
    expect(typeof out).toBe('string');
    const parsed = JSON.parse(out as string) as Record<string, { t: string }>;
    expect(Object.keys(parsed)).toEqual([K2]);
    expect(parsed[K2].t).toBe('乙改');
  });

  it('落库形状 {t,at} 逆序列化：at 有值必带，缺省/空串省略 at 键', () => {
    expect(correctionsPayloadOf(m([K1, { text: 'x', at: 'iso' }]), null)).toBe(`{"${K1}":{"t":"x","at":"iso"}}`);
    expect(correctionsPayloadOf(m([K1, { text: 'x' }]), null)).toBe(`{"${K1}":{"t":"x"}}`);
    expect(correctionsPayloadOf(m([K1, { text: 'x', at: '' }]), null)).toBe(`{"${K1}":{"t":"x"}}`);
  });

  it('改空=合法校订：t 为空串的键照样进载荷（不得静默丢弃）', () => {
    expect(correctionsPayloadOf(m([K1, { text: '' }]), null)).toBe(`{"${K1}":{"t":""}}`);
  });

  it('③永不发 "{}"：任何非空草稿的序列化键数恒 ≥1', () => {
    const out = correctionsPayloadOf(m([K1, { text: '与存量无关的新键' }]), `{"${K2}":{"t":"乙"}}`);
    expect(out).not.toBeNull();
    expect(Object.keys(JSON.parse(out as string))).toHaveLength(1);
  });

  it('键升序稳定序列化：同一草稿任意插入序字节相同', () => {
    const d1 = m([K2, { text: 'b' }], [K1, { text: 'a' }]);
    const d2 = m([K1, { text: 'a' }], [K2, { text: 'b' }]);
    expect(correctionsPayloadOf(d1, null)).toBe(correctionsPayloadOf(d2, null));
    expect(Object.keys(JSON.parse(correctionsPayloadOf(d1, null) as string))).toEqual([K1, K2]);
  });

  it('等价抑制：草稿与存量解析后语义相同（键序无关）⇒ null——裸保存零写，不触发后端字符串不等的误标', () => {
    const persistOrdered = `{"${K2}":{"t":"乙","at":"A"},"${K1}":{"t":"甲","at":"B"}}`;
    const sameDraft = m([K1, { text: '甲', at: 'B' }], [K2, { text: '乙', at: 'A' }]);
    expect(correctionsPayloadOf(sameDraft, persistOrdered)).toBeNull();
  });

  it('等价按 text/at 语义：at 漂移=有变化 ⇒ 发全量（校订时刻不被静默覆盖）', () => {
    const out = correctionsPayloadOf(m([K1, { text: '甲', at: 'B2' }]), `{"${K1}":{"t":"甲","at":"B"}}`);
    expect(out).toBe(`{"${K1}":{"t":"甲","at":"B2"}}`);
  });
});

describe('「已校订」徽标文案单源（行级 chip 与件级计数共用词根；F-4 后仍走本模块 re-export 路径）', () => {
  it('CORRECTED_BADGE_LABEL 词根 + correctedBadgeLabel 计数格式', () => {
    expect(CORRECTED_BADGE_LABEL).toBe('已校订');
    expect(correctedBadgeLabel(3)).toBe('已校订 3 句');
    expect(correctedBadgeLabel(3)).toContain(CORRECTED_BADGE_LABEL);
  });
});

/* ==================== D7-3B 修复轮 2 F-1：buildTombstones 删空占位行 ====================
   互补是生死线：占位行=buildTurns 剔掉的另一半——两侧各漂一点，笔录面就闹鬼（多占位）
   或丢行（删空句既不在 turns 也无占位 ⇒ 恢复入口消失，回到 P1 缺陷本身）。 */

describe('buildTombstones：与 buildTurns 严格互补（删空恢复占位）', () => {
  it('全删空 ⇒ buildTurns 空、占位行全覆盖且按 orderSegments 定序', () => {
    const segs = [seg(1, 5, 6, ''), seg(0, 0, 1, '  ')]; // 两态（空串/纯空白）都算删空
    expect(buildTurns(segs)).toEqual([]);
    const tombs = buildTombstones(segs);
    expect(tombs.map((b) => b.key)).toEqual(['0@0.00-1.00', '1@5.00-6.00']); // start 升序、同 start ch 小在前
    expect(tombs.every((b) => b.text.trim() === '')).toBe(true);
  });

  it('部分删空交错：占位与话轮各归一半，时间序不乱', () => {
    const segs = [seg(1, 4, 5, '乙'), seg(0, 0, 2, ''), seg(1, 7, 8, '  '), seg(0, 10, 11, '丙')];
    expect(buildTurns(segs).map((t) => t.text)).toEqual(['乙', '丙']);
    expect(buildTombstones(segs).map((b) => b.key)).toEqual(['0@0.00-2.00', '1@7.00-8.00']);
  });

  it('无删空 ⇒ 空数组（占位行不得凭空出现）', () => {
    expect(buildTombstones([seg(0, 0, 1, '甲'), seg(1, 2, 3, '乙')])).toEqual([]);
  });

  it('纯空白串按 trim 同口径算删空，但 text 原样透传不 trim（事实层不改写）', () => {
    const tombs = buildTombstones([seg(0, 0, 1, '   ')]);
    expect(tombs).toHaveLength(1);
    expect(tombs[0].text).toBe('   ');
  });

  it('互补钉：同一输入 turn keys ∪ tomb keys = 全集定序且两两不相交', () => {
    const segs = [seg(0, 0, 1, '甲'), seg(1, 2, 3, ''), seg(0, 4, 5, '  '), seg(1, 6, 7, '丁'), seg(0, 8, 9, '')];
    const turnKeys = buildTurns(segs).map((t) => segmentKey(t.ch, t.startSec, t.endSec));
    const tombKeys = buildTombstones(segs).map((b) => b.key);
    const allKeys = orderSegments(segs).map((s) => segmentKey(s.ch, s.startSec, s.endSec));
    expect([...turnKeys, ...tombKeys].sort()).toEqual([...allKeys].sort());
    expect(turnKeys.filter((k) => tombKeys.includes(k))).toEqual([]);
    expect(turnKeys.length + tombKeys.length).toBe(segs.length); // 零遗漏的计数面（每段恰归一半）
  });
});
