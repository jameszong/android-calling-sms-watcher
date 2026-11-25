/**
 * EC20 三栏化卡（2026-11-24）源守卫 —— readSrc 模式（frontend.commGuards /
 * components.taskGRefresh 先例：本仓无 jsdom/@vue/test-utils，结构性不变量在源码面钉死）。
 *
 * 钉死五条：
 *  ① ec20-panel 页面已摘：App.vue 无 'ec20-panel' tab/Ec20PanelPage 残留；
 *    src/components/ 下无 Ec20PanelPage.vue；
 *  ② 第三栏接线：App 挂 <Ec20Dock> 且可见性唯一出处 ec20DockVisible（禁手拼
 *     devices.length/status.state 门禁）；折叠控件在 App（dock rail）；
 *    DevicePage 的 open-ec20-panel 指向 openEc20Dock（不再是切 tab）；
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

describe('EC20 三栏化 ②：dock 接线与可见性单一出处', () => {
  it('App 挂 <Ec20Dock> 且 import', () => {
    expect(app).toMatch(/import Ec20Dock from '\.\/components\/Ec20Dock\.vue'/);
    expect(app).toMatch(/<Ec20Dock[\s>]/);
  });
  it('dock 可见性唯一出处 ec20DockVisible（禁手拼门禁）', () => {
    expect(app).toMatch(/ec20DockVisible\(/);
    // 反向钉：App 不得绕开投影手拼「设备非空/state!==absent」门禁
    expect(app).not.toMatch(/ec20DockShown\s*=\s*computed\(\(\)\s*=>\s*ec20Store\.devices\.length/);
    expect(app).not.toMatch(/ec20Store\.status\?\.state\s*!==\s*['"]absent['"]/);
  });
  it('折叠控件在 App（rail + collapse emit）', () => {
    expect(app).toMatch(/ec20DockCollapsed/);
    expect(app).toMatch(/@collapse="ec20DockCollapsed = true"/);
  });
  it('P2：折叠保草稿——Ec20Dock 用 v-show 隐藏不卸载（v-if 会丢拨号/短信草稿）', () => {
    // Ec20Dock 标签上必须是 v-show（折叠不 unmount）；rail 仍 v-if（无状态）
    expect(app).toMatch(/<Ec20Dock\s+v-show="!ec20DockCollapsed"/);
    expect(app).not.toMatch(/<Ec20Dock\s+v-if=/);
  });
  it('DevicePage open-ec20-dock → openEc20Dock（不再是切 tab）', () => {
    expect(app).toMatch(/@open-ec20-dock="openEc20Dock"/);
    expect(devicePage).toMatch(/emit\('open-ec20-dock'\)/);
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
  it('dock 头显示完整手机号（不脱敏；唯一出处 ec20DockPhoneDisplay，CNUM 优先+手动兜底）', () => {
    expect(dock).toMatch(/ec20DockPhoneDisplay\(/);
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
