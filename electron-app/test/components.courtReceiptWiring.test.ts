/**
 * 法院签收回执 v2（2026-12-01，任务书 §4）前端三件套静态接线守卫
 * （readSrc 先例同 components.settingsAboutWiring）。
 *
 * 契约：
 *  ① SettingsPage「下载后向法院确认」开关保留且文案升级为「实时接收的法院短信 +
 *     文书库批量重新下载成功后自动标记已查阅；依次尝试本机号码后 4 位与原告
 *     证件号后 4 位」（D6 开关语义扩展到批量，文案单源）；
 *  ② 补签收区块已移除：模板/脚本/CSS 不得再出现补签收输入框、按钮、
 *     receiptUrl/receiptSending/receiptResult/onReceiptSend/receipt-result、
 *     settingsStore.receiptSend（旧手动补签 IPC/桥/类型已整链删除，回归面由
 *     removedContractSurfaces 全仓守卫）；
 *  ③ DeviceListPanel「本机号码」列显示双号（ownNumber / ownNumber2，「未设置」
 *     兜底）；编辑走 el-dialog 双输入（SIM1/SIM2）+「自动读取」按钮；
 *     保存调 store.setOwnNumbers，自动读取调 store.autoPhoneNumbers；
 *     旧单号写口不得在组件出现；
 *  ④ DocumentsPage 批量下载结果面板含「签收」摘要行（receipts 派生，
 *     摘要文案出自 documentsDisplay 纯函数 batchReceiptSummaryText）；
 *  ⑤ 三组件零 electronAPI 直调（不变量 12 同口径）。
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
const documentsPage = readSrc('src/components/DocumentsPage.vue');
const documentsScript = documentsPage.slice(documentsPage.indexOf('<script'));
const settingsFormsSrc = readSrc('src/stores/settingsForms.ts');
const devicesStoreSrc = readSrc('src/stores/devices.ts');
const deviceDisplaySrc = readSrc('src/deviceIdentity/display.ts');
const documentsDisplaySrc = readSrc('src/components/documentsDisplay.ts');

describe('设置页「下载后向法院确认」开关 · 接线（v2）', () => {
  it('court 仓有 court_receipt_enabled 开关（v-model 绑定 + true/false 值）', () => {
    const switchLine = settingsPage.split('\n').find(
      (l) => l.includes('court_receipt_enabled') && l.includes('el-switch'),
    );
    expect(switchLine).toBeTruthy();
    expect(switchLine).toContain('v-model');
    expect(switchLine).toContain('active-value="true"');
    expect(switchLine).toContain('inactive-value="false"');
  });

  it('开关说明文案：实时短信 + 批量重新下载 + 本机号码后 4 位与原告证件号后 4 位', () => {
    // v2 文案单源（任务书 §4.2）：旧「仅实时接收的短信自动执行」不得复活
    expect(settingsPage).toContain('批量重新下载');
    expect(settingsPage).toContain('法院送达系统');
    expect(settingsPage).toContain('本机号码后 4 位');
    expect(settingsPage).toContain('证件号后 4 位');
    expect(settingsPage).not.toContain('仅实时接收的短信自动执行');
  });
});

describe('设置页「补签收」已移除（v2 D1：并入批量下载）', () => {
  it('模板/脚本无补签收区块、状态与处理函数', () => {
    expect(settingsPage).not.toContain('补签收');
    expect(settingsPage).not.toContain('receiptUrl');
    expect(settingsPage).not.toContain('receiptSending');
    expect(settingsPage).not.toContain('receiptResult');
    expect(settingsPage).not.toContain('onReceiptSend');
    expect(settingsPage).not.toContain('receipt-result');
    // 组件层不得再调 store.receiptSend / 直调 electronAPI
    expect(settingsScript).not.toContain('receiptSend');
    expect(settingsScript).not.toContain('window.electronAPI');
  });

  it('settingsForms store 无 receiptSend 动作（补签唯一入口=批量下载）', () => {
    expect(settingsFormsSrc).not.toContain('receiptSend');
    expect(settingsFormsSrc).not.toContain('courtReceipt' + 'Send');
  });
});

describe('DeviceListPanel「本机号码」双卡列 · 接线（v2 A1/D2）', () => {
  it('列显示双号：ownNumber/ownNumber2 参与 + 未设置兜底（文案单源 display.ts）', () => {
    expect(devicePanel).toContain('ownNumber');
    expect(devicePanel).toContain('ownNumber2');
    // 显示文案单源（deviceIdentity/display.ts 纯函数）：组件引用 ownNumbersLabel，
    // 「未设置」兜底文本在该纯函数内（表驱动测试另钉死）。
    expect(devicePanel).toContain('ownNumbersLabel');
    expect(deviceDisplaySrc).toContain('ownNumbersLabel');
    expect(deviceDisplaySrc).toContain('未设置');
  });

  it('编辑为 el-dialog 双输入（SIM1/SIM2）+「自动读取」按钮', () => {
    // 对话框存在（el-dialog 属性跨行，按锚定子串断言）
    expect(devicePanel).toContain('el-dialog');
    expect(devicePanel).toContain('v-model="ownNumDialog"');
    // 双输入（v-model 绑 primary/secondary 字段）
    expect(devicePanel).toContain('ownNumPrimary');
    expect(devicePanel).toContain('ownNumSecondary');
    // 自动读取按钮
    expect(devicePanel).toContain('自动读取');
    // 说明文案（任务书 §4.1 精确口径）
    expect(devicePanel).toContain('可填两个卡号');
    expect(devicePanel).toContain('身份核验');
  });

  it('保存调 store.setOwnNumbers、自动读取调 store.autoPhoneNumbers；旧单号写口不出现', () => {
    expect(deviceScript).toContain('store.setOwnNumbers(');
    expect(deviceScript).toContain('store.autoPhoneNumbers(');
    // 旧单号写口不得复活（注意 setOwnNumbers 含子串，需钉到调用点形态）
    expect(deviceScript).not.toMatch(new RegExp('store\\.setOwn' + 'Number\\('));
    // store 侧新增两动作存在
    expect(devicesStoreSrc).toContain('setOwnNumbers');
    expect(devicesStoreSrc).toContain('autoPhoneNumbers');
    // store 走新桥通道
    expect(devicesStoreSrc).toContain('deviceOwnNumbersSet');
    expect(devicesStoreSrc).toContain('deviceAutoPhoneNumbers');
  });

  it('组件零 electronAPI 直调（数据全走 devices store）', () => {
    expect(deviceScript).not.toContain('electronAPI');
  });
});

describe('DocumentsPage 批量结果「签收」摘要 · 接线（v2 D1/B 卡）', () => {
  it('批量结果面板含 receipts 派生与「签收」摘要行', () => {
    expect(documentsPage).toContain('receipts');
    expect(documentsPage).toContain('签收');
    // 摘要文案唯一出处：rendererUtil/batchReceiptDisplay 纯函数
    expect(documentsPage).toContain('batchReceiptSummaryText');
    expect(documentsScript).toContain('batchResult');
    // 明细 tag 逐 sdbh 渲染（status/verify 字段透出）
    expect(documentsPage).toContain('sdbh');
  });

  it('明细 tag 文案唯一出处 documentsDisplay.receiptItemLabel，且透出核验方式 verifyMethod（Tom P2）', () => {
    // 组件只调单一出处渲染明细 tag，不内联「核验:」拼接（单一出处红线）
    expect(documentsPage).toContain('receiptItemLabel');
    expect(documentsPage).not.toContain('核验:');
    // 单一出处实现须透出 verifyMethod（sjhm/zjhm，任务书 §6.7 / Tom P2：面板须体现核验方式）
    expect(documentsDisplaySrc).toContain('verifyMethod');
  });

  it('组件零 electronAPI 直调（批量下载走 documents store）', () => {
    expect(documentsScript).not.toContain('electronAPI');
  });
});
