/**
 * WorkbenchAcceptDialog · court 分支下拉回归守卫（main 线收尾卡②，⑦ 挂账兑现）
 *
 * 背景：court 建议采纳弹窗旧实现对 3710 个法院行一次性渲染 el-option 全量 DOM，
 * 打开卡顿 1–3s（⑦ 挂账「WorkbenchAcceptDialog 全量 3710 option 残留」，
 * 用户真机报告兑现）。修复：el-select-v2（虚拟化）+ computed courtOptions。
 *
 * 按 ipcGuards / components.workbenchAcceptDialog 的 readSrc 口径读源码文本，
 * 钉死三件事（零 IO 副作用）：
 *  1. court 分支用 el-select-v2 且选项来自 computed courtOptions（非模板内联 map）；
 *  2. 全量 courts 的 <el-option v-for> 模式不得复活（case 分支的
 *     el-option v-for="o in draft.caseOptions" 是受控小列表，不在禁列范围）；
 *  3. 清空语义钉 null（value-on-clear），防 undefined/'' 泄漏进 number|null 的
 *     draft.selectedCourtId（EP 2.14.2 el-select-v2 不设该 prop 时清空产 undefined）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('WorkbenchAcceptDialog · court 分支虚拟化下拉（收尾卡②）', () => {
  it('court 分支用 el-select-v2 + computed courtOptions', () => {
    const src = readSrc('src/components/WorkbenchAcceptDialog.vue');
    // 虚拟化控件与选项绑定
    expect(src).toMatch(/<el-select-v2[^>]*:options="courtOptions"/s);
    expect(src).toMatch(/v-model="draft\.selectedCourtId"/);
    // computed 出处：casesStore.courts → {value:id,label:name} 纯映射
    expect(src).toMatch(
      /const courtOptions = computed\(\(\) =>\s*casesStore\.courts\.map\(\(c\) => \(\{ value: c\.id, label: c\.name \}\)\)/,
    );
  });

  it('全量 courts 的 el-option v-for 不得复活（3710 DOM 卡顿根因守卫）', () => {
    const src = readSrc('src/components/WorkbenchAcceptDialog.vue');
    expect(src).not.toMatch(/v-for="c in casesStore\.courts"/);
    // court 分支模板段内不得出现任何 el-option（case 分支的受控候选列表除外）：
    // 从 case 分支 v-if 之后取第一个 v-else 起（外层 v-else 在 case v-if 之前，跳过）
    const caseStart = src.indexOf('mode === \'case\'">');
    expect(caseStart).toBeGreaterThan(-1);
    const courtBranch = src.slice(src.indexOf('<template v-else>', caseStart));
    expect(courtBranch).toContain('el-select-v2'); // 切片定位自检：确在 court 分支
    expect(courtBranch).not.toContain('<el-option');
  });

  it('清空钉 value-on-clear=null（number|null 声明类型不被 undefined 泄漏）', () => {
    const src = readSrc('src/components/WorkbenchAcceptDialog.vue');
    expect(src).toMatch(/<el-select-v2[^>]*:value-on-clear="null"/s);
  });
});
