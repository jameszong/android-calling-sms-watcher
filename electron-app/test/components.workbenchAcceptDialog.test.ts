/**
 * WorkbenchAcceptDialog owner 路由源守卫（③b 收口 P1 · Tom D-1 修复钉死）
 *
 * 背景：建议采纳对话框被工作台与文书库共用；旧实现按「行在哪个 store 列表里」猜
 * 属主——同 id 两列表并存时恒走 wb 侧，文书库页采纳后本页不刷新（P1）。
 * 修复：调用方经 prop 显式声明 owner，confirm 按 owner 路由 acceptSuggestion。
 *
 * 本测试按 ipcGuards 的 readSrc 口径读源码文本，钉死契约三层不变量——
 * 任何「简化」回按列表成员猜属主的实现都会在这里红：
 *  1. 对话框声明 owner prop（'workbench' | 'documents'）且 confirm 按 props.owner 路由；
 *  2. 三个调用点各自显式传 owner（必填 prop，漏传 vue-tsc 红；文本守卫为
 *     「改了调用点忘传 prop」再加一道保险）。③b 收口门禁时补抓的第三调用点
 *     CaseWorkspace（本案下一步）同样钉在此。
 *
 * 零 IO 副作用：只读源码文本。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('WorkbenchAcceptDialog · owner 路由契约（③b 收口 P1）', () => {
  it('对话框声明 owner prop，confirm 写路径按 props.owner 显式路由（不按列表成员猜）', () => {
    const src = readSrc('src/components/WorkbenchAcceptDialog.vue');
    // prop 声明：显式二值类型（调用方声明，无默认值可猜）
    expect(src).toContain("owner: 'workbench' | 'documents';");
    // 写路径按 owner 分流到两个 store 的 acceptSuggestion
    expect(src).toMatch(/props\.owner === 'documents'/);
    expect(src).toContain('doc.acceptSuggestion(');
    expect(src).toContain('wb.acceptSuggestion(');
  });

  it('三个调用点显式声明属主（漏传=必填 prop 缺失）', () => {
    const docs = readSrc('src/components/DocumentsPage.vue');
    const wb = readSrc('src/components/WorkbenchPage.vue');
    const ws = readSrc('src/components/CaseWorkspace.vue');
    expect(docs).toMatch(/<WorkbenchAcceptDialog[^>]*owner="documents"/);
    expect(wb).toMatch(/<WorkbenchAcceptDialog[^>]*owner="workbench"/);
    // 本案下一步的建议流取自 wb.suggestions，属主为 workbench
    expect(ws).toMatch(/<WorkbenchAcceptDialog[^>]*owner="workbench"/);
  });
});
