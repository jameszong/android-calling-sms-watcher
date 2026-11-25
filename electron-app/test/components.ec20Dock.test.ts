/**
 * EC20 三栏化卡（2026-11-24）源守卫 —— readSrc 模式（frontend.commGuards /
 * components.taskGRefresh 先例：本仓无 jsdom/@vue/test-utils，结构性不变量在源码面钉死）。
 *
 * 钉死五条：
 *  ① ec20-panel 页面已摘：App.vue 无 'ec20-panel' tab/Ec20PanelPage 残留；
 *    src/components/ 下无 Ec20PanelPage.vue；
 *  ② dock 挂载（2026-11-25 浮层化改版）：主窗口第三栏已摘，dock 由独立
 *     EC20 窗口根 Ec20Window 以 standalone 挂载；浮层有效可见性唯一出处
 *     createEc20FloatGate（offline 有界宽限；禁手拼 devices.length/status.state 门禁）；
 *    「打开面板」链路直走 store.openWindow()（open-ec20-dock 上抛链退役）；
 *  ③ 全局横幅：来电横幅带显式 接听/拒接 按钮且走 ec20Store.answer/reject
 *     （用户点击才发 IPC——模板/脚本零 setTimeout/setInterval 自动接听）；
 *    新短信横幅走 ec20SmsBannerView + ec20Store.attachSmsArrived/detachSmsArrived
 *     配对；点击经 ec20SmsBannerTarget（认领深链唯一出处）；
 *  ④ 通话页 call_status 列：CallsPage 只经 callStatusView（唯一出处），
 *     禁行内三元翻状态/禁给非接通行 success 绿；
 *  ⑤ 诚实红线：Ec20Dock/App 不得出现「录音中」手拼文案（唯一出处
 *     ec20CallRecordingLabel）；不得声称 Windows 通知可交互接听。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC_ROOT = path.resolve(ROOT, 'src');
const readSrc = (rel: string) => fs.readFileSync(path.join(SRC_ROOT, rel), 'utf8');

/** 剥块注释/行注释/模板注释（防把说明文字误判成代码；taskGRefresh 同口径） */
function stripComments(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
}

const app = stripComments(readSrc(path.join('App.vue')));
const dock = stripComments(readSrc(path.join('components', 'Ec20Dock.vue')));
const calls = stripComments(readSrc(path.join('components', 'CallsPage.vue')));
const devicePage = stripComments(readSrc(path.join('components', 'DevicePage.vue')));
const ec20Window = stripComments(readSrc(path.join('components', 'Ec20Window.vue')));

/* ==================== ① ec20-panel 摘除 ==================== */

describe('EC20 三栏化 ①：ec20-panel 页面摘除', () => {
  it('App.vue 无 ec20-panel tab / Ec20PanelPage 残留', () => {
    expect(app).not.toContain('ec20-panel');
    expect(app).not.toContain('Ec20PanelPage');
    expect(app).not.toContain('goEc20Panel');
  });
  it('src/components/ 下无 Ec20PanelPage.vue', () => {
    expect(fs.existsSync(path.join(SRC_ROOT, 'components', 'Ec20PanelPage.vue'))).toBe(false);
  });
  it('侧栏菜单无 ec20 入口（dock 不占菜单位）', () => {
    expect(app).not.toMatch(/el-menu-item[^>]*index="ec20/);
  });
});

/* ==================== ② 第三栏接线 ==================== */

describe('EC20 浮层化 ②：dock 挂载迁至独立窗（2026-11-25）', () => {
  it('Ec20Window 挂 <Ec20Dock standalone>（App 不再挂 dock——第三栏已摘）', () => {
    expect(ec20Window).toMatch(/import Ec20Dock from '\.\/Ec20Dock\.vue'/);
    expect(ec20Window).toMatch(/<Ec20Dock[^>]*standalone/);
    // 反向钉：主窗口不得复活第三栏 dock
    expect(app).not.toMatch(/<Ec20Dock[\s>]/);
    expect(app).not.toMatch(/import Ec20Dock from/);
  });
  it('浮层可见性走 gate（createEc20FloatGate；dock 旧投影不再在 App 消费）', () => {
    expect(app).not.toMatch(/ec20DockVisible\(/);
    // 反向钉：App 不得绕开投影手拼「设备非空/state!==absent」门禁
    expect(app).not.toMatch(/ec20FloatShown\s*=\s*computed\(\(\)\s*=>\s*ec20Store\.devices\.length/);
    expect(app).not.toMatch(/ec20Store\.status\?\.state\s*!==\s*['"]absent['"]/);
  });
  it('折叠钮仍在 dock（非 standalone 时）；App 不再有 collapse/rail 编排', () => {
    expect(dock).toMatch(/dock-collapse/);
    expect(dock).toMatch(/emit\('collapse'\)/);
    expect(app).not.toMatch(/ec20DockCollapsed/);
  });
  it('DevicePage open-panel 链路退役（「打开面板」直走 store.openWindow）', () => {
    expect(devicePage).not.toMatch(/open-ec20-dock/);
    expect(app).not.toMatch(/@open-ec20-dock/);
  });
  it('Ec20Dock 承接通话+短信能力（拨号/接听/拒接/挂断/发短信各有真实 handler）', () => {
    for (const handler of ['onDial', 'onAnswer', 'onReject', 'onHangup', 'send', 'reconnect']) {
      expect(dock, handler).toMatch(new RegExp(`function ${handler}\\(|const ${handler}\\s*=`));
    }
    // 按钮可点性唯一出处 ec20CallButtons（带模块门禁第二参）
    expect(dock).toMatch(/ec20CallButtons\(/);
    expect(dock).toMatch(/ec20CallButtons\(callState\.value \?\? CALL_STATE_FALLBACK, gate\.value\)/);
  });
  it('P2：idle 恢复端点诚实说明（唯一出处 ec20CallAudioEndpointNote，不编造设备列表）', () => {
    expect(dock).toMatch(/ec20CallAudioEndpointNote\(\)/);
    expect(dock).toMatch(/audioEndpointNote/);
    expect(dock).not.toMatch(/Realtek|Speaker|Headset \d/i);
  });
  it('dock 头显示完整手机号（不脱敏；唯一出处 ec20DockPhoneLabel——status.phone 单一有效源）', () => {
    // 2026-11-25 评审修复：status.phone 已是后端合并后的有效号（CNUM 优先+SIM 手工
    // 兜底经 resolveEffectivePhone 完成），渲染层不再吃死字段 store.manualPhone。
    expect(dock).toMatch(/ec20DockPhoneLabel\(/);
    // 死字段 manualPhone 已移除——不得再出现
    expect(dock).not.toMatch(/manualPhone/);
    // 头区不得直写 imeiMasked（IMEI 只在诊断区）
    const headerBlock = dock.match(/dock-sub[\s\S]*?<\/div>/)?.[0] ?? '';
    expect(headerBlock).not.toMatch(/imeiMasked/);
    // 手机号不脱敏——头区不得出现 * 号拼接
    expect(headerBlock).not.toMatch(/\*{2,}/);
  });
  it('解释性文字折叠为 ⓘ 图标 + el-tooltip（不占段落；键盘可聚焦）', () => {
    // 音频端点说明走图标+tooltip，不再裸露段落
    expect(dock).toMatch(/InfoFilled/);
    expect(dock).toMatch(/el-tooltip[\s\S]*audioEndpointNote/);
    // 不再出现独立的 dock-audio-note 段落
    expect(dock).not.toMatch(/dock-audio-note/);
    // tooltip 可聚焦（tabindex 或 focusable）
    expect(dock).toMatch(/tabindex|focusable/i);
  });
  it('诊断区含模块识别（尾号）行；头区不直露 imeiMasked', () => {
    const diagBlock = dock.match(/dock-diag-grid[\s\S]*?<\/div>/)?.[0] ?? '';
    expect(diagBlock).toMatch(/imeiMasked/i);
    expect(diagBlock).toMatch(/尾号|识别/);
  });
  it('EC20 header diagnostics 卡（2026-11-24）：诊断区并入 dock-header，折叠于 InfoFilled/chevron 按钮后', () => {
    // 头区必含 displayName + 完整手机号 + 状态徽标
    const headerBlock = dock.match(/dock-header[\s\S]*?<\/div>\s*<\/div>/)?.[0] ?? '';
    expect(headerBlock).toMatch(/deviceLabel/);
    expect(headerBlock).toMatch(/phoneLabel/);
    expect(headerBlock).toMatch(/stateText|stateType/);
    // 折叠按钮：aria-expanded 绑定 diagOpen，可访问（button 或 tabindex）
    expect(dock).toMatch(/aria-expanded/);
    expect(dock).toMatch(/InfoFilled|ArrowDown|ArrowUp|CaretTop|CaretBottom/);
    // 诊断 grid 不再作为独立 dock-section 底部块（头区之下、通话区之上）
    const diagIdx = dock.indexOf('dock-diag-grid');
    const callIdx = dock.indexOf('dock-section-head');
    expect(diagIdx).toBeGreaterThan(-1);
    expect(callIdx).toBeGreaterThan(-1);
    expect(diagIdx).toBeLessThan(callIdx);
    // 不得残留独立的「状态/诊断」 dock-section（诊断区已并入头区）
    const diagSection = dock.match(/dock-section-head[^>]*>[\s\S]*?状态\/诊断[\s\S]*?<\/div>/)?.[0] ?? '';
    expect(diagSection).toBe('');
  });
});

/* ==================== ⑥ SIM 手工号码 + 信号/运营商图标 ==================== */

describe('EC20 SIM 手工号码与信号/运营商图标（2026-11-25）', () => {
  it('信号行用 SVG 格条图标（唯一出处 ec20SignalView），不再纯文本', () => {
    expect(dock).toMatch(/ec20SignalView\(/);
    // 头区信号段含 svg 元素（4 格条）
    const signalBlock = dock.match(/dock-signal[\s\S]*?<\/div>/)?.[0] ?? '';
    expect(signalBlock).toMatch(/<svg/);
    // 保留 tooltip 原始数值
    expect(signalBlock).toMatch(/aria-label|title/);
    // 不再用旧的纯文本 ec20SignalText
    expect(signalBlock).not.toMatch(/ec20SignalText\(/);
  });

  it('运营商徽标（唯一出处 ec20OperatorBadge），中性 SVG 无商标', () => {
    expect(dock).toMatch(/ec20OperatorBadge\(/);
    const signalBlock = dock.match(/dock-signal[\s\S]*?<\/div>/)?.[0] ?? '';
    expect(signalBlock).toMatch(/<svg/);
  });

  it('注册态指示点（唯一出处 ec20RegistrationDot）', () => {
    expect(dock).toMatch(/ec20RegistrationDot\(/);
  });

  it('SIM 手工号编辑器迁出头区/诊断区，绑定当前 SIM（唯一出处 ec20SimPhoneEditorState）', () => {
    expect(dock).toMatch(/ec20SimPhoneEditorState\(/);
    // 编辑器不再在诊断面板内（诊断 grid 不含 manual-phone input）
    const diagBlock = dock.match(/dock-diag-grid[\s\S]*?<\/div>\s*<\/div>/)?.[0] ?? '';
    expect(diagBlock).not.toMatch(/dock-manual-phone/);
  });

  it('本机号码走 ec20SimPhoneSet IPC，不再经 settings:save', () => {
    // store 侧：setSimPhone 存在
    const storeSrc = stripComments(readSrc(path.join('stores', 'ec20.ts')));
    expect(storeSrc).toMatch(/ec20SimPhoneSet\(/);
    // dock 侧：不再把 manualPhone 写进 settings:save 的 kv
    expect(dock).not.toMatch(/ec20_phone_number/);
    // 死字段 manualPhone 已彻底移出 store（评审修复 2026-11-25：单一有效源=status.phone）
    expect(storeSrc).not.toMatch(/manualPhone/);
  });

  it('SIM 手工号输入框无死绑定（评审修复：Enter 走 onSimPhoneSave，blur 不自动保存）', () => {
    // SIM input 块内不得绑定 @blur/@keyup.enter 到空 handler 或自动保存
    const simInput = dock.match(/<el-input[^>]*dock-sim-input[^>]*>/)?.[0] ?? '';
    expect(simInput).not.toMatch(/@blur=/);
    // Enter 应绑到真正的保存（onSimPhoneSave），不是空 blur handler
    if (/@keyup\.enter/.test(simInput)) {
      expect(simInput).toMatch(/@keyup\.enter="onSimPhoneSave"/);
    }
    // 空 handler onSimPhoneBlur 已删
    expect(dock).not.toMatch(/function onSimPhoneBlur\(\)/);
  });

  it('SIM 手工号输入框有可访问名（aria-label），号码原样可见不脱敏', () => {
    const simInput = dock.match(/<el-input[^>]*dock-sim-input[^>]*>/)?.[0] ?? '';
    expect(simInput).toMatch(/aria-label|placeholder/);
    // 号码不脱敏：输入值走 simPhoneDraft 原值（不是 masked）
    expect(simInput).toMatch(/v-model="simPhoneDraft"/);
  });

  it('SIM 身份未知时编辑器禁用并如实给原因（ec20SimPhoneEditorState 投影响应）', () => {
    // enabled=false 分支必须渲染 disableReason 而非输入框
    expect(dock).toMatch(/v-else-if="simEditor\.disableReason"/);
    expect(dock).toMatch(/dock-sim-disabled-reason/);
  });

  it('诊断面板保留原始 signal/operator/registration 数值（调试可见）', () => {
    const diagBlock = dock.match(/dock-diag-grid[\s\S]*?<\/div>/)?.[0] ?? '';
    expect(diagBlock).toMatch(/signal|operator|registration/i);
  });
});

/* ==================== ③ 全局横幅 ==================== */

describe('EC20 三栏化 ③：来电/新短信全局横幅', () => {
  it('来电横幅：显式 接听/拒接 按钮，走 ec20Store.answer/reject（用户点击才发意图）', () => {
    expect(app).toMatch(/@click="onBannerAnswer"/);
    expect(app).toMatch(/@click="onBannerReject"/);
    expect(app).toMatch(/ec20Store\.answer\(\)/);
    expect(app).toMatch(/ec20Store\.reject\(\)/);
    // 拒绝自动接听：App 脚本零定时器驱动的 answer 调用
    expect(app).not.toMatch(/setInterval|setTimeout/);
  });
  it('新短信横幅：投影唯一出处 ec20SmsBannerView；订阅配对 attach/detach', () => {
    expect(app).toMatch(/ec20SmsBannerView\(/);
    expect(app).toMatch(/ec20Store\.attachSmsArrived\(\)/);
    expect(app).toMatch(/ec20Store\.detachSmsArrived\(\)/);
  });
  it('短信横幅点击 → ec20SmsBannerTarget 认领深链（切 sms tab + smsClaim）', () => {
    expect(app).toMatch(/ec20SmsBannerTarget\(/);
    expect(app).toMatch(/activeTab\.value = 'sms'/);
    expect(app).toMatch(/smsClaim\.value = \{ number: target\.claim\.number, hint: target\.claim\.hint \}/);
  });
  it('store 订阅 ec20:sms-arrived 走 onEc20SmsArrived（形状唯一出处通道）', () => {
    const storeSrc = stripComments(readSrc(path.join('stores', 'ec20.ts')));
    expect(storeSrc).toMatch(/onEc20SmsArrived\(/);
    expect(storeSrc).toMatch(/attachSmsArrived/);
    expect(storeSrc).toMatch(/detachSmsArrived/);
  });
});

/* ==================== ④ 通话页 call_status 列 ==================== */

describe('EC20 三栏化 ④：通话页状态列诚实显示', () => {
  it('CallsPage 状态列只经 callStatusView（唯一出处 import）', () => {
    expect(calls).toMatch(/callStatusView\(row\)/);
  });
  it('CallsPage 不得手拼 call_status 文案（绝无双出处）', () => {
    expect(calls).not.toMatch(/已拒接|未接通|无应答|对方忙/);
    expect(calls).not.toMatch(/call_status\s*===\s*['"]/);
  });
  it('P2：方向列只经 callRowDirectionTag（EC20 未接通行不染绿；不再裸用 callDirectionTag）', () => {
    expect(calls).toMatch(/import \{ callRowDirectionTag, callStatusView \} from '\.\.\/rendererUtil\/callStatusDisplay'/);
    expect(calls).toMatch(/callRowDirectionTag\(row\)/);
    expect(calls).not.toMatch(/callDirectionTag\(/);
  });
});

/* ==================== ⑤ 诚实红线 ==================== */

describe('EC20 三栏化 ⑤：诚实红线（无假按钮/假录音/通知承诺）', () => {
  it('Ec20Dock/App 不手拼「录音中」（唯一出处 ec20CallRecordingLabel）', () => {
    expect(dock).not.toMatch(/['"`]录音中['"`]/);
    expect(app).not.toMatch(/['"`]录音中['"`]/);
    expect(dock).toMatch(/ec20CallRecordingLabel\(/);
  });
  it('Ec20Dock/App 无「系统通知可接听/通知栏接听」话术', () => {
    for (const src of [app, dock]) {
      expect(src).not.toMatch(/通知栏接听|系统通知可直接|通知可直接接听/);
    }
  });
  it('横幅/面板任何串不得含 15 位完整 IMEI 拼接', () => {
    // IMEI 只允许 imeiMasked 消费面（脱敏尾 4）；App/dock 零 imei 裸字段
    expect(app).not.toMatch(/\bimei\b(?!Masked)/i);
    expect(dock).not.toMatch(/\bimei\b(?!Masked)/i);
  });
  it('dock 不得再 claim「屏幕投影」能力标签（ec20CapabilityTags 已标不支持，组件零改判）', () => {
    expect(dock).toMatch(/ec20CapabilityTags\(/);
    expect(dock).not.toMatch(/屏幕投影：支持/);
  });
});
