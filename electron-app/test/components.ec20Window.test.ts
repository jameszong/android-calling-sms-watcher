/**
 * EC20 独立窗口渲染根 + 设备卡连接开关 源守卫（2026-11-25）—— readSrc 模式。
 *
 * 用户要求：点击浮层图标打开独立 EC20 窗口；窗口在设备管理停用/无启用行时
 * 自行关闭（瞬态 absent/重连不关）；设备管理加「连接开关」（通话中停用被拒
 * 如实报错，不伪造关态）；「打开面板」走新窗口。
 *
 * 钉死：
 *  ① 路由：renderer.js 按 isEc20WindowRoute(location.search) 选根组件
 *     —— ec20Window=1 → Ec20Window；其余 → App（不再起第二个主 App）；
 *  ② Ec20Window：挂 <Ec20Dock standalone>、store.start()+startCallPoll()（轮询
 *     tick 同刷 status+list——跨窗口停用同步）、createEc20FloatGate 有效可见性
 *     变隐 → window.close()（offline 有界宽限，no-device/disabled 立即）；
 *     挂载消费 EC20_SMS_PREFILL_KEY（localStorage 交接，读后即删）＋
 *     storage 事件监听（窗已开时的实时交接）→ store.notificationClick 复用
 *     dock 既有预填链（不假造预填能力）；
 *  ③ Ec20Dock standalone prop：standalone 隐藏折叠钮 + 「短信记录」跳转
 *     （跨窗无短信 tab——不伪造可导航性）；通话/短信能力不变；
 *  ④ Ec20DeviceCard：el-switch 绑定解析行 enabled（:model-value 非 v-model
 *     乐观态）；@change → store.setEnabled({imeiMasked, enabled})；失败
 *     ElMessage 真实错误（不伪造关态）；「打开面板」→ store.openWindow()；
 *  ⑤ 诚实红线：开关/面板不直调桥、不露完整 IMEI。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC_ROOT = path.resolve(ROOT, 'src');
const readSrc = (rel: string) => fs.readFileSync(path.join(SRC_ROOT, rel), 'utf8');

function stripComments(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
}

const renderer = stripComments(readSrc('renderer.js'));
const win = stripComments(readSrc(path.join('components', 'Ec20Window.vue')));
const dock = stripComments(readSrc(path.join('components', 'Ec20Dock.vue')));
const card = stripComments(readSrc(path.join('components', 'Ec20DeviceCard.vue')));
const storeSrc = stripComments(readSrc(path.join('stores', 'ec20.ts')));

/* ==================== ① 路由分叉 ==================== */

describe('EC20 独立窗 ①：renderer.js 路由分叉', () => {
  it('按 isEc20WindowRoute 选根组件（ec20Window=1 → Ec20Window；否则 App）', () => {
    expect(renderer).toMatch(/isEc20WindowRoute\(/);
    expect(renderer).toMatch(/import Ec20Window from '\.\/components\/Ec20Window\.vue'/);
    expect(renderer).toMatch(/import App from '\.\/App\.vue'/);
    // 路由只挑根组件，不是两个 app
    expect(renderer.match(/createApp\(/g) ?? []).toHaveLength(1);
    expect(renderer).toMatch(/location\.search/);
  });
});

/* ==================== ② Ec20Window 根 ==================== */

describe('EC20 独立窗 ②：Ec20Window 根组件', () => {
  it('存在并挂 <Ec20Dock standalone>（隐藏折叠，独占窗宽）', () => {
    expect(fs.existsSync(path.join(SRC_ROOT, 'components', 'Ec20Window.vue'))).toBe(true);
    expect(win).toMatch(/import Ec20Dock from '\.\/Ec20Dock\.vue'/);
    expect(win).toMatch(/<Ec20Dock[^>]*standalone/);
  });

  it('挂载即启动 EC20 store（status+list 轮询 + 通话轮询）', () => {
    expect(win).toMatch(/store\.start\(\)/);
    expect(win).toMatch(/store\.startCallPoll\(\)/);
  });

  it('设备列表随 store 轮询周期刷新（跨窗口停用同步；不再另起私有定时器）', () => {
    // 评审修复后 store.start() 的 5s 轮询同时刷 status+list——本窗不另起
    // devicesTimer（重复轮询）；守卫：本窗不再持有 setInterval。
    expect(win).not.toMatch(/setInterval|setTimeout/);
    // 但轮询周期刷列表这件事必须由 store 侧担保（下方 ⑤ store 守卫钉住）。
  });

  it('gate 有效可见性变隐 → window.close() 自闭（瞬态 absent 宽限不关，持续缺席/停用才关）', () => {
    // 与主窗图标同一语义：createEc20FloatGate 给 offline 有界宽限，
    // no-device/disabled 立即隐。直接吃即时判定 ec20FloatVisible 会跳过宽限。
    expect(win).toMatch(/createEc20FloatGate\(/);
    expect(win).toMatch(/window\.close\(\)/);
  });

  it('消费 EC20_SMS_PREFILL_KEY → store.notificationClick（dock 既有预填链接管）', () => {
    expect(win).toMatch(/EC20_SMS_PREFILL_KEY/);
    expect(win).toMatch(/localStorage\.(getItem|removeItem)/);
    expect(win).toMatch(/notificationClick/);
  });

  it('已开窗口也能收短信预填：storage 事件监听 EC20_SMS_PREFILL_KEY 且读后即删', () => {
    // 主窗口写键 → ec20:openWindow 聚焦既有窗口（不再走 onMounted）；
    // 已开窗口必须经 storage 事件消费，且只在 newValue 非空时（removeItem 触发的
    // storage 事件 newValue=null，不得再预填一次）。
    expect(win).toMatch(/addEventListener\('storage'/);
    expect(win).toMatch(/removeEventListener\('storage'/);
    expect(win).toMatch(/newValue/);
  });

  it('不再挂 App 侧栏/菜单/11 页（独立窗不是第二个主 App）', () => {
    expect(win).not.toMatch(/el-aside|el-menu|DevicePage|WorkbenchPage/);
    expect(win).not.toMatch(/activeTab/);
  });
});

/* ==================== ③ Ec20Dock standalone prop ==================== */

describe('EC20 独立窗 ③：Ec20Dock standalone prop', () => {
  it('声明 standalone prop', () => {
    expect(dock).toMatch(/standalone\??:\s*boolean|standalone:\s*Boolean/);
  });

  it('standalone 隐藏折叠钮（独立窗口用原生关闭）', () => {
    // 折叠钮（dock-collapse 所在的 el-tooltip）必须受 standalone 门控
    const collapseBlock = dock.match(/<el-tooltip[^>]*收起面板[\s\S]*?<\/el-tooltip>/)?.[0] ?? '';
    expect(collapseBlock).toMatch(/v-if="!standalone"/);
    expect(collapseBlock).toMatch(/dock-collapse/);
  });

  it('standalone 隐藏「短信记录」跳转（跨窗无短信 tab——不伪造可导航性）', () => {
    const navBlock = dock.match(/<el-button[^>]*navigate-sms[^>]*>/)?.[0] ?? '';
    expect(navBlock).toMatch(/v-if="!standalone"/);
  });

  it('通话/短信能力仍在（拨号/接听/拒接/挂断/发送 handler 不删）', () => {
    for (const h of ['onDial', 'onAnswer', 'onReject', 'onHangup', 'send']) {
      expect(dock).toMatch(new RegExp(`function ${h}\\(`));
    }
  });
});

/* ==================== ④ Ec20DeviceCard 连接开关 ==================== */

describe('EC20 独立窗 ④：设备卡连接开关 + 打开面板走新窗口', () => {
  it('el-switch 绑解析行 enabled（:model-value 非 v-model 乐观态）', () => {
    expect(card).toMatch(/<el-switch\b/);
    expect(card).toMatch(/:model-value="/);
    // 不得用 v-model 到本地乐观 ref（失败后视觉必须回真实态）
    expect(card).not.toMatch(/v-model="enabledDraft|v-model="connEnabled/);
  });

  it('@change → store.setEnabled({enabled})；失败 ElMessage 真实错误', () => {
    expect(card).toMatch(/@change="/);
    expect(card).toMatch(/store\.setEnabled\(|setEnabled\(/);
    expect(card).toMatch(/ElMessage\.(warning|error)/);
    // 停用被拒（通话中）如实报错，不伪造关态
    expect(card).not.toMatch(/enabled\.value\s*=\s*false/);
  });

  it('开关入参只带 imeiMasked（完整 IMEI 绝不上 IPC）', () => {
    expect(card).toMatch(/imeiMasked/);
    // setEnabled 入参构造只允许引用 imeiMasked（不得出现裸 imei 字段/变量）
    const setEnabledBlock = card.match(/setEnabled\([\s\S]*?\)/)?.[0] ?? '';
    expect(setEnabledBlock).toMatch(/imeiMasked/);
    expect(setEnabledBlock).not.toMatch(/\bimei\b(?!Masked)/i);
  });

  it('「打开面板」→ store.openWindow()（不再上抛 open-panel）', () => {
    expect(card).toMatch(/store\.openWindow\(\)|openWindow\(\)/);
    // 旧链路：emit open-panel → DevicePage → App.openEc20Dock 已删
    expect(card).not.toMatch(/emit\('open-panel'\)/);
  });

  it('挂载即刷新设备列表（热插拔：只 start 不够——start 幂等可能已被 App 起过）', () => {
    // 评审修复：App 已 start ⇒ card 的 store.start() 是 no-op；不额外 refreshDevices
    // 的话首次插入要靠下个轮询 tick 才有行，开关会空挂数秒。挂载必须显式拉一次。
    expect(card).toMatch(/onMounted\(/);
    const mountBlock = card.match(/onMounted\(\(\)\s*=>\s*\{[\s\S]*?\}\)\s*;/)?.[0] ?? '';
    expect(mountBlock).toMatch(/refreshDevices/);
  });
});

/* ==================== ⑤ store 新桥 ==================== */

describe('EC20 独立窗 ⑤：ec20 store 新桥转发', () => {
  it('openWindow/closeWindow/setEnabled 三桥都经 store（组件零直调）', () => {
    expect(storeSrc).toMatch(/ec20OpenWindow\(\)/);
    expect(storeSrc).toMatch(/ec20CloseWindow\(\)/);
    expect(storeSrc).toMatch(/ec20SetEnabled\(/);
    for (const fn of ['openWindow', 'closeWindow', 'setEnabled']) {
      expect(storeSrc).toMatch(new RegExp(`function ${fn}\\(|const ${fn}\\s*=`));
    }
  });

  it('setEnabled 成功后刷新 devices+status（图标/卡片立即回显真实态）', () => {
    expect(storeSrc).toMatch(/refreshDevices\(\)/);
    // setEnabled 函数体内必须调用 refreshDevices + refreshStatus
    const fnBlock = storeSrc.match(/function setEnabled[\s\S]*?\n {2}\}/)?.[0] ?? '';
    expect(fnBlock).toMatch(/refreshDevices/);
    expect(fnBlock).toMatch(/refreshStatus/);
  });

  it('状态轮询每 tick 同时刷新设备列表（热插拔/跨窗停用同步唯一通道）', () => {
    // 评审修复：原实现每轮只刷 status——首插/重连后 status ready 但 devices
    // 恒空，连接开关空挂。start() 的 setInterval 回调体必须含 refreshDevices。
    const timerBlock = storeSrc.match(/setInterval\([\s\S]*?EC20_STATUS_POLL_MS/)?.[0] ?? '';
    expect(timerBlock).toMatch(/refreshStatus/);
    expect(timerBlock).toMatch(/refreshDevices/);
  });

  it('refreshDevices 失败信封不清空 last-good 列表（只记 lastError）', () => {
    // 评审修复：ok:false 时不得把 devices 覆成 []（否则图标/开关假丢设备）。
    // 守卫：devices.value 赋值必须出现在 ok 判定之后（r.ok 上下文里才赋值）。
    const fnBlock = storeSrc.match(/function refreshDevices[\s\S]*?\n {2}\}/)?.[0] ?? '';
    expect(fnBlock).not.toBe('');
    expect(fnBlock).toMatch(/r\.ok/);
    // devices.value 的无条件赋值已禁：赋值行必须先过 ok 门禁
    const assignIdx = fnBlock.indexOf('devices.value =');
    const okIdx = fnBlock.indexOf('r.ok');
    expect(assignIdx).toBeGreaterThanOrEqual(0);
    expect(assignIdx).toBeGreaterThan(okIdx);
  });
});
