/**
 * E4D（2026-11-16）· App.vue 手动同步「点击即开窗」静态接线守卫
 *（readSrc 模式，syncSkipWiring/mirrorWiring 先例；零 IO、不起组件）。
 *
 * 背景：旧 startSyncDevice 在 await syncHistory(target) 成功后才开
 * SyncProgressDialog；而 syncHistory 要等主进程能力快照（A9 实测 6-9s）
 * 甚至整轮同步才 resolve ⇒ 用户点「同步历史」数秒无反馈。本卡把
 * currentSyncTarget/showSyncDialog 置位提到 await 之前（对话框空 progress
 * 分支显示「正在准备同步...」——既有空态，不改 SyncProgressDialog）。
 *
 * 钉的契约：
 *  ① 置位先于 await：currentSyncTarget=target 与 showSyncDialog=true 必须
 *     出现在 await physicalDevices.syncHistory(target) 之前（同一函数体内
 *     按字面量位置断言，防回退到「成功才开窗」）；
 *  ② 失败才关窗：r.ok===false 分支内先判同步中集合（syncingDevices，非终态
 *     进度唯一判定出处=isSyncTerminal 的 store 投影），无在途进度才
 *     showSyncDialog=false；警告文案逐字保留 ElMessage.warning(r.error ||
 *     '启动同步失败')；
 *  ③ 成功不重复置位：r.ok 分支不得再写 showSyncDialog（避免终态 resolve
 *     后再次置真掩盖「已打开」事实——置位只有一次）；
 *  ④ 自动路径不动：onSyncProgress 事件回调仍按「!showSyncDialog && 非终态
 *     phase」开窗（五态关闭逻辑 closeSyncDialog 原样、SyncProgressDialog
 *     不被本卡触碰）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const app = readSrc('src/App.vue');
const dialog = readSrc('src/components/SyncProgressDialog.vue');

/** startSyncDevice 函数体切片（下一函数声明为界） */
const fnStart = app.indexOf('const startSyncDevice');
const fnEnd = app.indexOf('const cancelSyncDevice', fnStart);
const fn = app.slice(fnStart, fnEnd);

describe('E4D · 点击即开窗（置位先于 await）', () => {
  it('函数体存在且唯一（守卫切片前提）', () => {
    expect(fnStart).toBeGreaterThan(-1);
    expect(fnEnd).toBeGreaterThan(fnStart);
    expect(app.match(/const startSyncDevice/g) ?? []).toHaveLength(1);
  });
  it('currentSyncTarget 与 showSyncDialog 置位在 await syncHistory 之前', () => {
    const setTarget = fn.indexOf('currentSyncTarget.value = target');
    const setDialog = fn.indexOf('showSyncDialog.value = true');
    const awaitCall = fn.indexOf('await physicalDevices.syncHistory(target)');
    expect(setTarget).toBeGreaterThan(-1);
    expect(setDialog).toBeGreaterThan(-1);
    expect(awaitCall).toBeGreaterThan(-1);
    // 两个置位都必须在 await 之前（顺序断言，不依赖注释文本）
    expect(setTarget).toBeLessThan(awaitCall);
    expect(setDialog).toBeLessThan(awaitCall);
    // target 先于对话框（prop 目标先就位再开窗，防窗开错设备）
    expect(setTarget).toBeLessThan(setDialog);
  });
});

describe('E4D · 失败才关窗（在途进度护窗）', () => {
  it('失败分支：r.ok 反向判定 + 无在途进度（同步中集合）才 showSyncDialog=false', () => {
    const failIdx = fn.indexOf('if (!r.ok)');
    expect(failIdx).toBeGreaterThan(-1);
    const failBlock = fn.slice(failIdx);
    // 关闭条件=该 target 不在非终态进度集合（syncingDevices=store 的
    // isSyncTerminal 投影；不得手写第二份 entry.phase 判定）
    expect(failBlock).toContain('physicalDevices.syncingDevices.has(target)');
    const closeGuard = failBlock.indexOf('!physicalDevices.syncingDevices.has(target)');
    const closeCall = failBlock.indexOf('showSyncDialog.value = false');
    expect(closeGuard).toBeGreaterThan(-1);
    expect(closeCall).toBeGreaterThan(closeGuard);
    // 警告原文逐字保留
    expect(failBlock).toContain("ElMessage.warning(r.error || '启动同步失败')");
  });
  it('showSyncDialog=false 在函数体内恰出现一次（失败护窗之外不得有第二关窗点）', () => {
    expect(fn.match(/showSyncDialog\.value = false/g) ?? []).toHaveLength(1);
  });
});

describe('E4D · 成功不重复置位', () => {
  it('showSyncDialog.value = true 在函数体内恰一次（await 前那次；成功分支不再置位）', () => {
    expect(fn.match(/showSyncDialog\.value = true/g) ?? []).toHaveLength(1);
  });
  it('await 之后无 currentSyncTarget 重写（避免迟到的 target 覆盖事件已写的键）', () => {
    const awaitIdx = fn.indexOf('await physicalDevices.syncHistory(target)');
    const tail = fn.slice(awaitIdx);
    expect(tail).not.toContain('currentSyncTarget.value');
  });
});

describe('E4D · 不动面', () => {
  it('自动同步事件开窗逻辑原样（!showSyncDialog + 非终态 phase 才开）', () => {
    expect(app).toMatch(
      /onSyncProgress: \(data, key\) => \{\s*if \(!showSyncDialog\.value && data\.phase !== 'completed' && data\.phase !== 'error'\)/,
    );
  });
  it('closeSyncDialog 五域兜底重读原样保留（关窗后刷新不变式）', () => {
    const closeIdx = app.indexOf('const closeSyncDialog');
    expect(closeIdx).toBeGreaterThan(-1);
    const closeFn = app.slice(closeIdx, app.indexOf('// --- 全局事件挂载', closeIdx));
    expect(closeFn).toContain('showSyncDialog.value = false');
    for (const refresh of [
      'void callsStore.refresh()',
      'void smsStore.refresh()',
      'void mmsStore.refresh()',
      'void documentsStore.refreshPage()',
      'void hearingsStore.refresh()',
    ]) {
      expect(closeFn).toContain(refresh);
    }
  });
  it('SyncProgressDialog 不被本卡触碰：空态「正在准备同步...」文案原样在', () => {
    expect(dialog).toContain('正在准备同步...');
    // 反向钉：对话框仍无自开/自关逻辑（编排留 App＝L 裁决不变式）
    expect(dialog).not.toContain('syncHistory');
    expect(dialog).not.toContain('deviceSyncStart');
  });
});
