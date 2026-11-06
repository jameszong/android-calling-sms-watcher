/**
 * M2 前端卡（2026-10-28）：话单→录音跳转 + 案件时间线 recording/case_created 渲染。
 *
 * 钉四组：
 *  1. commDirectionLabel 方向词表单一出处：话单历史值（incoming/outgoing）、录音裸值
 *     （in/out）、历史 missed 三套并存都要认；空值「—」、未知裸值原样回显。
 *  2. timelineKindType 配色唯一出处：既有口径逐字不变，新 kind 落 info。
 *  3. 时间线两表（LABELS/ICONS）含 recording/case_created 且键集相等。
 *  4. 接线守卫：录音工作区方向词只转发、话单页/案件页/App 的 recordingId 跳转链在位
 *     （组件零直调 electronAPI 的红线由 frontend.commGuards 既有用例覆盖）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  TIMELINE_KIND_ICONS,
  TIMELINE_KIND_LABELS,
  commDirectionLabel,
  fmtDurationSec,
  recordingLinkDisplay,
  timelineKindType,
} from '../src/components/caseDisplay';

const ROOT = path.resolve(__dirname, '..');
const readSrc = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('commDirectionLabel · 方向词表单一出处', () => {
  it.each([
    ['incoming', '呼入'],
    ['outgoing', '呼出'],
    ['in', '来电'],
    ['out', '去电'],
    ['missed', '未接'],
    ['', '—'],
    [null, '—'],
    [undefined, '—'],
    ['weird', 'weird'],
  ])('%s → %s', (input, want) => {
    expect(commDirectionLabel(input)).toBe(want);
  });
});

describe('timelineKindType · 节点配色单一出处', () => {
  it.each([
    ['hearing', 'danger'],
    ['document', 'primary'],
    ['sms', 'info'],
    ['court_phone', 'info'],
    ['recording', 'info'],
    ['case_created', 'info'],
    ['unknown_kind', 'info'],
  ])('%s → %s', (kind, want) => {
    expect(timelineKindType(kind)).toBe(want);
  });
});

/**
 * P2-2：时长 null 不得显示「0秒」。NULL 语义＝没有话单/已解绑（不是 0 秒），
 * 必须在格式化器本体统一归「—」（全仓唯一消费者＝CaseWorkspace 三处，均属无数据面）。
 */
describe('fmtDurationSec · 缺失值不冒充 0 秒', () => {
  it.each([
    [null, '—'],
    [undefined, '—'],
    ['', '—'],
    [Number.NaN, '—'],
    [Number.POSITIVE_INFINITY, '—'],
    [-1, '—'],
    [0, '0秒'],
    [59, '59秒'],
    [60, '1分'],
    [125, '2分5秒'],
  ])('%s → %s', (input, want) => {
    expect(fmtDurationSec(input)).toBe(want);
  });
});

/**
 * P2-3：话单行「录音」列派生（筛选 capturing / 计数文案 / 取首条）抽为零 IO 纯函数，
 * CallsPage 只转发。首条＝筛选后的输入顺序第一条（后端 call_start_ms DESC，不在前端重排）。
 */
describe('recordingLinkDisplay · 话单行录音链接派生', () => {
  const link = (id: number, status: string) => ({ id, call_id: 1, status, keep_decision: null });

  it.each([
    { name: '空集不渲染按钮', links: [] as ReturnType<typeof link>[], label: '', firstId: null, n: 0 },
    { name: '单条「查看录音」', links: [link(7, 'finalized')], label: '查看录音', firstId: 7, n: 1 },
    {
      name: '多条「N 段录音」，首条取输入顺序第一条',
      links: [link(9, 'ready'), link(8, 'finalized')],
      label: '2 段录音',
      firstId: 9,
      n: 2,
    },
    {
      name: 'capturing 剔除（录制中不可复核）',
      links: [link(3, 'capturing'), link(4, 'finalized')],
      label: '查看录音',
      firstId: 4,
      n: 1,
    },
    { name: '全部 capturing ⇒ 不渲染', links: [link(3, 'capturing')], label: '', firstId: null, n: 0 },
    {
      name: '计数只算可复核行',
      links: [link(1, 'capturing'), link(2, 'ready'), link(3, 'ready')],
      label: '2 段录音',
      firstId: 2,
      n: 2,
    },
  ])('$name', ({ links, label, firstId, n }) => {
    const d = recordingLinkDisplay(links);
    expect(d.reviewable).toHaveLength(n);
    expect(d.label).toBe(label);
    expect(d.firstId).toBe(firstId);
  });
});

describe('caseDisplay · 时间线 recording/case_created 两表同键', () => {
  it('新 kind 两侧都有，且键集仍相等（漏一边＝筛选按钮空图标）', () => {
    expect(TIMELINE_KIND_LABELS.recording).toContain('录音');
    expect(TIMELINE_KIND_LABELS.case_created).toContain('建案');
    expect(TIMELINE_KIND_ICONS.recording).toBeTruthy();
    expect(TIMELINE_KIND_ICONS.case_created).toBeTruthy();
    const iconKeys = Object.keys(TIMELINE_KIND_ICONS).sort();
    const labelKeys = Object.keys(TIMELINE_KIND_LABELS)
      .filter((k) => k !== '')
      .sort();
    expect(iconKeys).toEqual(labelKeys);
  });
});

describe('接线守卫 · 方向词与 recordingId 跳转链', () => {
  it('录音工作区方向词只转发 commDirectionLabel（本地映射表已删）', () => {
    const src = readSrc('src/components/CallRecordingWorkspace.vue');
    expect(src).toContain("import { commDirectionLabel } from './caseDisplay'");
    expect(src).toContain("commDirectionLabel(row.value?.direction)");
    expect(src).not.toContain("d === 'in' ? '来电'");
  });

  it('话单页经 store 批量取关联并按 recordingId 冒泡（无直调 IPC）', () => {
    const src = readSrc('src/components/CallsPage.vue');
    expect(src).toContain('loadLinksByCallIds');
    expect(src).toContain("emit('navigate', { tab: 'call-recordings', recordingId: firstId })");
    expect(src).not.toMatch(/electronAPI\s*\./);
  });

  it('话单页录音链接派生只转发纯函数（筛选/文案不在组件内重写）', () => {
    const src = readSrc('src/components/CallsPage.vue');
    expect(src).toContain("import { recordingLinkDisplay } from './caseDisplay'");
    expect(src).toContain('recordingLinkDisplay(linksByCallId.value[callId])');
    expect(src).not.toContain("status !== 'capturing'");
    expect(src).not.toContain('段录音');
  });

  it('案件工作区仅 recording 可点，经 CasesPage 冒泡；App 消费 recordingId', () => {
    const ws = readSrc('src/components/CaseWorkspace.vue');
    expect(ws).toContain('timelineKindType');
    expect(ws).toContain("if (e.kind !== 'recording') return");
    expect(ws).toContain("recordingId: e.ref_id");
    expect(readSrc('src/components/CasesPage.vue')).toContain('@navigate=');
    const app = readSrc('src/App.vue');
    expect(app).toContain('openReviewWorkspace(nav.recordingId)');
    expect(app).toMatch(/<CallsPage[^>]*@navigate="onWbNavigate"/);
    expect(app).toMatch(/<CasesPage[^>]*@navigate="onWbNavigate"/);
  });

  /**
   * P2-4：App 的 recordingId 防御分支（工作区已开着另一条时先 close 再 nextTick 重开，
   * 让它重新挂载走 onMounted 取数）。切到该分支切片后再断言，避免注释/else 分支假命中。
   * 变异口径：只删 if 防御块（保留 else）⇒ 本钉必须红。
   */
  it('App recordingId 分支：换目标时 close + nextTick 重开（防御分支在位）', () => {
    const app = readSrc('src/App.vue');
    const start = app.indexOf('nav.recordingId != null');
    const end = app.indexOf('const onCallStateChangedUi');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const branch = app.slice(start, end);
    expect(branch).toContain('reviewId !== nav.recordingId');
    expect(branch).toContain('closeReviewWorkspace()');
    expect(branch).toContain('nextTick(');
  });
});
