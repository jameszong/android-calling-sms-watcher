/**
 * 文书库「按案号分组」视图回归守卫（main 线收尾卡③b）
 *
 * 背景：分组视图（一案号一卡片 + 未识别案号独立 tab）曾于切片③b（@83e8f20）被整体
 * 替换为平铺表格，用户真机评审才发觉回归——本卡恢复后，用 readSrc 静态守卫钉死
 * 「分组视图再次消失」这一类结构回归（ipcGuards / components.workbenchCourtSelect 先例；
 * 零 IO、不起组件）。
 *
 * 钉四件事：
 *  1. 默认视图＝grouped（口径 K）：`viewMode = ref<'grouped' | 'list'>('grouped')`；
 *  2. 分组视图结构存在：el-tabs + court-case-card + 未识别 tab label 含「未识别案号」，
 *     且筛选控件被 viewMode === 'list' 门控（口径 G）；
 *  3. store 接线：refreshPage 含 loadGroups；afterWrite 含 resetGroupView（口径 H 写后重置）；
 *     未识别组行读走 caseNumberEmpty、其余走 caseNumber（口径 E，行读唯一通道）；
 *  4. DocumentsPage 不新增 watch（红线：watch 源保持 () => props.visible 唯一）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('DocumentsPage · 分组视图结构守卫（收尾卡③b）', () => {
  const src = readSrc('src/components/DocumentsPage.vue');

  it('默认视图＝按案号分组（口径 K，用户诉求）', () => {
    expect(src).toMatch(/const viewMode = ref<'grouped' \| 'list'>\('grouped'\)/);
  });

  it('分组视图骨架：el-tabs + 全部案号/未识别案号两 tab + court-case-card/court-doc-cards', () => {
    expect(src).toContain('<el-tabs');
    expect(src).toContain('label="全部案号"');
    // 未识别 tab label 含「未识别案号」显示串（带计数后缀模板）
    expect(src).toMatch(/:label="`未识别案号\$\{unlinkedGroup \? ' \(' \+ unlinkedGroup\.count \+ '\)' : ''\}`"/);
    expect(src).toContain('court-case-card');
    expect(src).toContain('court-doc-cards');
    // 组行操作复用既有 handler（口径 J，零新增对话框）
    expect(src).toMatch(/@click="openEditDialog\(d\)"/);
    expect(src).toMatch(/@click="removeRow\(d\)"/);
    expect(src).toMatch(/:loading="autoArchivingId === d\.id" @click="autoArchiveRow\(d\)"/);
  });

  it('口径 G：筛选控件只在 list 视图渲染；视图切换控件紧跟归案三态之后', () => {
    const toolbar = src.slice(src.indexOf('class="doc-toolbar"'), src.indexOf('store.error'));
    expect(toolbar).toContain(`v-if="viewMode === 'list'"`);
    expect(toolbar).toContain('<el-radio-button value="grouped">按案号</el-radio-button>');
    // 视图切换在 linkState 三态之后、校验文件位置之前（常驻两视图）
    const linkIdx = toolbar.indexOf('linkStateRadioLabel');
    const viewIdx = toolbar.indexOf('value="grouped"');
    const verifyIdx = toolbar.indexOf('校验文件位置');
    expect(linkIdx).toBeGreaterThan(-1);
    expect(viewIdx).toBeGreaterThan(linkIdx);
    expect(verifyIdx).toBeGreaterThan(viewIdx);
  });

  it('平铺表格与分组视图互斥（v-if/v-else 包住，结构未删）', () => {
    expect(src).toMatch(/<template v-if="viewMode === 'grouped'">/);
    expect(src).toMatch(/<template v-else>\s*<el-table/);
    expect(src).toContain('class="doc-pager"');
  });

  it('红线：不新增 watch——全文件唯一 watch 源仍是 () => props.visible', () => {
    const watches = src.match(/\bwatch\(/g) ?? [];
    expect(watches).toHaveLength(1);
    expect(src).toMatch(/watch\(\s*\(\) => props\.visible,/);
  });
});

describe('stores/documents · 分组读面接线守卫（收尾卡③b）', () => {
  const src = readSrc('src/stores/documents.ts');

  it('refreshPage 接线含 loadGroups（页面可见即拉组头，口径 H）', () => {
    const refresh = src.slice(src.indexOf('async function refreshPage'), src.indexOf('// ==================== 筛选动作'));
    expect(refresh).toContain('loadGroups()');
    // 既有读面零丢失（只加不改）
    for (const fn of ['load()', 'refreshCounts()', 'loadSuggestions()', 'refreshArrivals()']) {
      expect(refresh).toContain(fn);
    }
  });

  it('afterWrite 接线含 resetGroupView + 重拉（写后重置分组视图，口径 H）', () => {
    const after = src.slice(src.indexOf('async function afterWrite'), src.indexOf('/** 手动归案'));
    expect(after).toContain('resetGroupView()');
    expect(after).toContain('void loadGroups()');
    // 任务 G 分档：建议流/新到材料改为仅 bulk 档，行集/计数两档恒有（此处不重复钉档位
    // 明细——那是 test/stores.documents.test.ts「写后刷新分档」的属主，本处只钉不丢失）
    expect(after).toMatch(/tier === 'bulk'/);
    for (const fn of ['load()', 'refreshCounts()']) expect(after).toContain(fn);
  });

  it('loadGroups 默认展开第一组即拉其行（口径 H 落点：默认展开＝首次展开，防空壳组）', () => {
    const load = src.slice(src.indexOf('async function loadGroups'), src.indexOf('async function fetchGroupDocs'));
    expect(load).toContain('void loadGroupDocs(groupKeyOf(first))');
    expect(load).toMatch(/expandedGroups\.value = first \? \[groupKeyOf\(first\)\] : \[\]|if \(first\) \{[\s\S]*expandedGroups\.value = \[groupKeyOf\(first\)\]/);
  });

  it('口径 E：组内行读唯一走 documentsQuery——未识别键 caseNumberEmpty，其余 caseNumber', () => {
    expect(src).toMatch(/key === UNLINKED_GROUP_KEY\s*\?\s*\{ caseNumberEmpty: true, limit: DOC_GROUP_FETCH_LIMIT \}/);
    expect(src).toMatch(/\{ caseNumber: key, limit: DOC_GROUP_FETCH_LIMIT \}/);
    // 不新开行读通道（documentsGroups 只用于组头）
    expect(src.match(/api\.documentsGroups\(/g)).toHaveLength(1);
  });

  it('LEGACY 字面量边界零特判（③a 评审结论防复活：禁 ==「未识别案号」比较形态）', () => {
    // 负向钉：三个 ③b 文件均不得出现对 LEGACY 显示字面量的等值比较（合法形态仅 ?? 兜底/展示文案）
    for (const f of [
      'src/components/DocumentsPage.vue',
      'src/components/documentsDisplay.ts',
      'src/stores/documents.ts',
    ]) {
      expect(readSrc(f)).not.toMatch(/==+\s*['"]未识别案号['"]|['"]未识别案号['"]\s*==+/);
    }
    // 边界注释本身保留（人读文档钉；现文本为「**不得**写切换 caseNumberEmpty 的特判」）
    expect(readSrc('src/stores/documents.ts')).toMatch(/写切换 caseNumberEmpty 的特判/);
  });
});
