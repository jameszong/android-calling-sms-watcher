/**
 * ⑩a 录音页交互守卫（main 线 ⑩a 卡：统计条可点化 + 归案对话框收敛）
 *
 * readSrc 静态守卫模式（components.documentsGroupedView.test.ts 先例；零 IO、不起组件）。
 * 背景两类回归都要钉死：
 *  - 「选既有案件+就地新建」块曾在复核弹窗与录音页去归案各写一份、其一未升级
 *    （P4 一个出处）——收敛后正向钉共用组件、负向钉两份内联块不再回来；
 *  - 统计条五项可点若被改回纯 span，用户反馈的原始 bug 即复活。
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

describe('CallRecordingsPage · 统计条五项可点（⑩a §3）', () => {
  const src = readSrc('src/components/CallRecordingsPage.vue');
  const statsBlock = src.slice(src.indexOf('class="cr-stats"'), src.indexOf('<!-- 批量操作 -->'));

  it('总计/今日/待确认/已保存/失败 = 五个 el-link，各挂自己的 handler', () => {
    const links = statsBlock.match(/<el-link/g) ?? [];
    expect(links).toHaveLength(5);
    for (const fn of ['filterAll', 'filterToday', 'pendingFilter', 'filterKept', 'filterAsrFailed']) {
      expect(statsBlock).toContain(`@click="${fn}"`);
    }
  });

  it('Q5 拍板：「转写中/排队」「占用」保持纯统计（span，不可点）', () => {
    expect(statsBlock).toContain('<span>转写中/排队');
    expect(statsBlock).toContain('<span>占用');
    expect(statsBlock).not.toMatch(/转写中\/排队[\s\S]{0,40}?el-link/);
  });

  it('五个 handler 都在脚本层存在且先清筛选（resetFilters / showPending）', () => {
    for (const fn of ['function filterAll', 'function filterToday', 'function filterKept', 'function filterAsrFailed']) {
      expect(src).toContain(fn);
    }
    // ⑩-0B 收口注记：旧终点锚 'async function toggleEnabled' 随全局录音开关面删除，
    // 终点改钉下一个存活函数 doTranscribe（切片语义不变：统计条可点项函数段）
    const fns = src.slice(src.indexOf('/* ---- 统计条可点项'), src.indexOf('async function doTranscribe'));
    // 除 pendingFilter 转 store.showPending 外，其余四个清筛选调用齐备
    expect(fns.match(/store\.resetFilters\(\)/g)?.length).toBeGreaterThanOrEqual(3);
    expect(fns).toContain('store.showPending()');
    expect(fns).toContain('filters.decision = ');
    expect(fns).toContain('filters.asrStatus = ');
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
