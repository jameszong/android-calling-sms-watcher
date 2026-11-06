/**
 * ⑩a 录音页交互守卫（main 线 ⑩a 卡：统计条可点化 + 归案对话框收敛）
 *
 * readSrc 静态守卫模式（components.documentsGroupedView.test.ts 先例；零 IO、不起组件）。
 * 背景两类回归都要钉死：
 *  - 「选既有案件+就地新建」块曾在复核弹窗与录音页去归案各写一份、其一未升级
 *    （P4 一个出处）——收敛后正向钉共用组件、负向钉两份内联块不再回来；
 *  - 统计条可点项若被改回纯 span（或退回不可点的假 tab），用户反馈的原始 bug 即复活。
 *    2026-10-26 改钉：D13-4（main 0dbe367）已把五项 el-link 换成 el-radio-group +
 *    el-radio-button，改对象保意图（五项可点各归各的筛选；两项只读仍不可点）。
 *    2026-11-06 扩为六项：「已丢弃=回收箱」独立 tab（丢弃行退出总计等活动视图，
 *    stats.discarded 单列计数），第六钮同族钉法。
 *
 * 行为面（pendingOnly 查询参数、showPending 口径）另有
 * test/stores.callRecordings.test.ts「⑩a pendingOnly 口径」动态用例，这里不重复。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('CallRecordingsPage · 统计条六项可点（⑩a §3 + 2026-11-06 回收箱）', () => {
  const src = readSrc('src/components/CallRecordingsPage.vue');
  const statsBlock = src.slice(src.indexOf('class="cr-stats"'), src.indexOf('<!-- 批量操作 -->'));

  it('总计/今日/待确认/已保存/已丢弃/失败 = 六个 el-radio-button，统一走 onStatsFilterChange 分派', () => {
    // D13-4（main 0dbe367）假 tab 修复后的新形态：钉「六钮在场 + 分派不断线」
    // 2026-11-06「已丢弃=回收箱」加第六钮（放「已保存」之后，与统计条口径同序）
    expect(statsBlock.match(/<el-radio-button/g) ?? []).toHaveLength(6);
    expect(statsBlock).toContain('<el-radio-group v-model="activeFilter"');
    expect(statsBlock).toContain('@change="onStatsFilterChange"');
    for (const v of ['all', 'today', 'pending', 'kept', 'discarded', 'failed']) expect(statsBlock).toContain(`value="${v}"`);
    // 回收箱角标必须吃 store.stats.discarded（后端单列计数），不得复用 total 减出来的本地推算
    expect(statsBlock).toContain('store.stats?.discarded');
    // 分派体：六个目标必须都被引用（组件在、分派断线＝假元件）
    const from = src.indexOf('function onStatsFilterChange');
    const to = src.indexOf('function filterAll');
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    const dispatch = src.slice(from, to);
    for (const fn of ['filterAll', 'filterToday', 'pendingFilter', 'filterKept', 'filterDiscarded', 'filterAsrFailed']) expect(dispatch).toContain(`${fn}()`);
  });

  it('Q5 拍板：「转写中/排队」「占用」保持纯统计（只读 span，不可点）', () => {
    expect(statsBlock).toContain('<span class="cr-stat-readonly">转写中/排队');
    expect(statsBlock).toContain('<span class="cr-stat-readonly">占用');
    // 负向钉：六个按钮元素体（含子内容）里都不得出现这两处字样＝没被包进可点组件
    const els = statsBlock.match(/<el-radio-button[\s\S]*?<\/el-radio-button>/g) ?? [];
    expect(els).toHaveLength(6);
    for (const el of els) expect(el).not.toMatch(/转写中\/排队|占用/);
  });

  it('六个 handler 都在脚本层存在且先清筛选（resetFilters / showPending）', () => {
    for (const fn of ['function filterAll', 'function filterToday', 'function filterKept', 'function filterDiscarded', 'function filterAsrFailed']) {
      expect(src).toContain(fn);
    }
    // ⑩-0B 收口注记：旧终点锚 'async function toggleEnabled' 随全局录音开关面删除；
    // 第二终点锚 'async function doTranscribe' 亦随 D8-1 失效（indexOf=-1 ⇒ slice 到文件尾、
    // 失去局部性，2026-11-06 评审轮 F-3 抓获）——改钉现存稳定锚 'async function doKeep'：
    // 统计条六个 handler 全部落在「统计条可点项」段与 doKeep 之间，切片恢复为精确函数段。
    const fns = src.slice(src.indexOf('/* ---- 统计条可点项'), src.indexOf('async function doKeep'));
    expect(src.indexOf('async function doKeep')).toBeGreaterThan(src.indexOf('/* ---- 统计条可点项'));
    // 除 pendingFilter 转 store.showPending 外，其余五个清筛选调用齐备
    expect(fns.match(/store\.resetFilters\(\)/g)?.length).toBeGreaterThanOrEqual(3);
    expect(fns).toContain('store.showPending()');
    expect(fns).toContain("filters.decision = ");
    expect(fns).toContain("filters.asrStatus = ");
    expect(fns).toContain('filters.range = [day, day]');
  });

  it('「今日」日期串走共享 util（formatDateDay，不手抄 YYYY-MM-DD）', () => {
    expect(src).toMatch(/import \{[^}]*formatDateDay[^}]*\} from '\.\.\/rendererUtil\/format'/);
    expect(src).not.toMatch(/getFullYear\(\)[^\n]*getMonth[^\n]*统计/);
  });
});

describe('CallRecordingsPage · 旧案号自由文本 prompt 已除（⑩a §4 负向钉）', () => {
  const src = readSrc('src/components/CallRecordingsPage.vue');

  it('不再有「输入案号」prompt 与本地缓存全等匹配（findCaseRowByNumber 归零）', () => {
    expect(src).not.toMatch(/ElMessageBox\.prompt\(\s*['"]输入案号/);
    expect(src).not.toContain('findCaseRowByNumber');
    expect(src).not.toContain('请先在「案件」页创建');
  });

  it('唯一保留的 prompt 调用 = 手动补号（onSetNumber），不许顺手删过头（钉调用形态，注释提及不算）', () => {
    expect(src.match(/await ElMessageBox\.prompt\(/g) ?? []).toHaveLength(1);
    expect(src).toContain('输入对方号码');
  });

  it('两入口（保存→去归案 / 更多→归入案件…）都走 CaseAssignDialog', () => {
    expect(src).toContain("import CaseAssignDialog from './CaseAssignDialog.vue'");
    expect(src).toContain('<CaseAssignDialog');
    expect(src).toContain('openCaseAssign(row)');
    expect(src).not.toContain('openCasePicker');
  });
});

describe('CaseAssignDialog / CasePickerField · 共用块存在与纪律（⑩a §4）', () => {
  const dialog = readSrc('src/components/CaseAssignDialog.vue');
  const field = readSrc('src/components/CasePickerField.vue');

  it('对话框：标题带 #id + 当前案件提示 + CasePickerField + 确认走 store.assignCase', () => {
    expect(dialog).toContain('<script setup lang="ts">');
    expect(dialog).toMatch(/归入案件 · #\$\{recordingId/);
    expect(dialog).toContain('未归案');
    expect(dialog).toContain("import CasePickerField from './CasePickerField.vue'");
    expect(dialog).toContain('<CasePickerField');
    expect(dialog).toContain('store.assignCase(');
    // 清空=移出案件语义
    expect(dialog).toContain('移出案件');
  });

  it('选案字段：远程搜索 + ＋新建就地建档；取数一律经 cases store（组件层零直调 IPC）', () => {
    expect(field).toContain('<script setup lang="ts">');
    expect(field).toContain(':remote-method="search"');
    expect(field).toContain('casesStore.searchCaseOptions(');
    expect(field).toContain('casesStore.ensureCaseByNumber(');
    expect(field).toContain('＋ 新建');
    expect(field).toContain('建案并选中');
    // ⑩a 收编 CallRecordingReviewDialog 的 api() any 桥先例：组件层不得出现 electronAPI
    expect(field).not.toContain('electronAPI');
    // 展示口径唯一出口（不自拼标签）
    expect(field).toContain("from './caseOptionDisplay'");
    expect(field).toContain('caseOptionFullLabel(');
  });
});

describe('复核宿主（D8-1 起=CallRecordingWorkspace） · 内联搜索块已收敛（⑩a §4 负向钉，改对象保意图）', () => {
  const src = readSrc('src/components/CallRecordingWorkspace.vue');

  it('不再内联 caseListV2/caseEnsureByNumber 直调，api() any 桥不许随迁移复活', () => {
    expect(src).not.toContain('caseListV2');
    expect(src).not.toContain('caseEnsureByNumber');
    expect(src).not.toContain('(window as any).electronAPI');
    expect(src).not.toContain('function api()');
  });

  it('归入案件块沿用共用组件（行为等价的载体在 CasePickerField）', () => {
    expect(src).toContain("import CasePickerField from './CasePickerField.vue'");
    expect(src).toContain('<CasePickerField v-model="caseId"');
  });
});

describe('stores/cases · ⑩a 薄转发出口存在', () => {
  const src = readSrc('src/stores/cases.ts');

  it('searchCaseOptions 转发 caseListV2、ensureCaseByNumber 转发 caseEnsureByNumber，且已导出', () => {
    const search = src.slice(src.indexOf('async function searchCaseOptions'), src.indexOf('async function ensureCaseByNumber'));
    expect(search).toContain('caseListV2');
    expect(search).toContain('limit = 30');
    const ensure = src.slice(src.indexOf('async function ensureCaseByNumber'), src.indexOf('// ==================== 文书 / 卷宗'));
    expect(ensure).toContain('caseEnsureByNumber');
    expect(src).toContain('searchCaseOptions, ensureCaseByNumber,');
  });
});

describe('stores/callRecordings · ⑩a pendingOnly 静态钉（动态面见 stores.callRecordings.test.ts）', () => {
  const src = readSrc('src/stores/callRecordings.ts');

  it('Filters 含 pendingOnly；buildOpts 映射；showPending 改置 pendingOnly（不再 decision=pending）', () => {
    expect(src).toContain('pendingOnly: boolean');
    const build = src.slice(src.indexOf('function buildOpts'), src.indexOf('async function load('));
    expect(build).toContain('opts.pendingOnly = true');
    const show = src.slice(src.indexOf('async function showPending'), src.indexOf('async function goPage'));
    expect(show).toContain('filters.pendingOnly = true');
    expect(show).not.toContain("filters.decision = 'pending'");
    const reset = src.slice(src.indexOf('function resetFilters'), src.indexOf('async function showPending'));
    expect(reset).toContain('filters.pendingOnly = false');
  });
});
