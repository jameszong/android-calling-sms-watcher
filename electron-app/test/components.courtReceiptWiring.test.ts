/**
 * 设置页「下载后向法院确认」开关 + 「补签收」区块 / DeviceListPanel「本机号码」
 * 静态接线守卫（2026-12-01 法院签收回执卡，readSrc 先例同 components.settingsAboutWiring）。
 *
 * 契约：
 *  ① SettingsPage「文书下载与存储」仓有 court_receipt_enabled 开关（v-model 绑定，
 *     active-value="true" inactive-value="false"），说明文案含「法院送达系统」；
 *  ② 同仓有补签收区块：输入框 + 按钮，点击先 ElMessageBox.confirm（文案含「已查阅」或
 *     「已签收」），确认后调 store.receiptSend（不得直调 electronAPI）；
 *  ③ DeviceListPanel 每设备显示「本机号码」（row.ownNumber ?? '未设置'），提供编辑/
 *     清空（对话框或行内输入均可），保存调 store.setOwnNumber；说明文案含「身份核验」；
 *  ④ 组件零 electronAPI 直调（不变量 12 同口径）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const settingsPage = readSrc('src/components/SettingsPage.vue');
const settingsScript = settingsPage.slice(settingsPage.indexOf('<script'));
const devicePanel = readSrc('src/components/DeviceListPanel.vue');
const deviceScript = devicePanel.slice(devicePanel.indexOf('<script'));

describe('设置页「下载后向法院确认」开关 · 接线', () => {
  it('court 仓有 court_receipt_enabled 开关（v-model 绑定 + true/false 值）', () => {
    // 开关行：v-model 绑定 + active-value/inactive-value
    const switchLine = settingsPage.split('\n').find(
      (l) => l.includes('court_receipt_enabled') && l.includes('el-switch'),
    );
    expect(switchLine).toBeTruthy();
    expect(switchLine).toContain('v-model');
    expect(switchLine).toContain('active-value="true"');
    expect(switchLine).toContain('inactive-value="false"');
  });

  it('开关说明文案：法院送达系统 / 本机号码后 4 位', () => {
    const hint = settingsPage.split('\n').find(
      (l) => l.includes('法院送达系统') && l.includes('本机号码'),
    );
    expect(hint).toBeTruthy();
    // 说明「仅实时短信自动执行」
    expect(settingsPage).toContain('仅实时接收的短信自动执行');
  });
});

describe('设置页「补签收」区块 · 接线', () => {
  it('有补签收输入框（v-model 绑定）与按钮', () => {
    // 输入框：placeholder 或 label 含「法院短信链接」/「法院链接」
    const inputLine = settingsPage.split('\n').find(
      (l) => (l.includes('法院短信链接') || l.includes('法院链接')) && l.includes('el-input'),
    );
    expect(inputLine).toBeTruthy();
    expect(inputLine).toContain('v-model');
    // 按钮：文本含「补签收」（el-button 与文本可能跨行，搜全文即可）
    expect(settingsPage).toContain('补签收（仅对已下载文书）');
  });

  it('点击先 ElMessageBox.confirm（文案含已查阅/已签收），确认后调 store.receiptSend', () => {
    // 组件内必须有 confirm 调用
    expect(settingsScript).toContain('ElMessageBox.confirm');
    // confirm 文案唯一片段（不得恒真兜底）：
    expect(settingsScript).toContain('将向法院侧标记该送达批次为已查阅/已签收');
    expect(settingsScript).toContain('请确认文书已下载');
    // 确认后调 store.receiptSend（不是直调 electronAPI）
    expect(settingsScript).toContain('settingsStore.receiptSend');
    // 不得直调 electronAPI（不变量 12）
    expect(settingsScript).not.toContain('window.electronAPI');
  });

  it('confirm 在 receiptSend 之前；取消时 return 在发送前', () => {
    // 函数体切片（onReceiptSend → 下一函数）
    const fnStart = settingsScript.indexOf('async function onReceiptSend');
    const fnEnd = settingsScript.indexOf('async function onBrowseCourtDir');
    const fnBody = fnStart >= 0 ? settingsScript.slice(fnStart, fnEnd > fnStart ? fnEnd : undefined) : '';
    expect(fnBody.length).toBeGreaterThan(0);
    // confirm 出现在 receiptSend 之前
    const confirmIdx = fnBody.indexOf('await ElMessageBox.confirm');
    const sendIdx = fnBody.indexOf('settingsStore.receiptSend');
    expect(confirmIdx).toBeGreaterThan(-1);
    expect(sendIdx).toBeGreaterThan(confirmIdx);
    // 取消路径：catch 内 return 出现在发送动作之前
    const returnIdx = fnBody.indexOf('return; // user cancelled');
    const sendingIdx = fnBody.indexOf('receiptSending.value = true');
    expect(returnIdx).toBeGreaterThan(-1);
    expect(sendingIdx).toBeGreaterThan(returnIdx);
    // 兜底：receiptSend 也在 return 之后（即确认通过才发）
    expect(sendIdx).toBeGreaterThan(returnIdx);
  });
});

describe('DeviceListPanel「本机号码」列 · 接线', () => {
  it('每设备显示 ownNumber（?? 未设置），有编辑/清空操作', () => {
    // ownNumber 绑定
    const ownLine = devicePanel.split('\n').find(
      (l) => l.includes('ownNumber'),
    );
    expect(ownLine).toBeTruthy();
    // 未设置兜底显示
    expect(devicePanel).toContain('未设置');
    // 编辑/清空入口（按钮或对话框）：精确锚定 ownNumber 编辑按钮及其点击处理
    expect(devicePanel).toContain(`row.ownNumber ? '编辑' : '设置'`);
    expect(devicePanel).toContain('@click="editOwnNumber(row)"');
  });

  it('编辑调 store.setOwnNumber；说明文案含「身份核验」', () => {
    expect(deviceScript).toContain('store.setOwnNumber');
    // 说明文案（tooltip/alert/label 均可）含「身份核验」
    expect(devicePanel).toContain('身份核验');
  });

  it('组件零 electronAPI 直调（数据全走 devices store）', () => {
    expect(deviceScript).not.toContain('window.electronAPI');
    expect(deviceScript).not.toContain('electronAPI');
  });
});
