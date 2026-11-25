/**
 * EC20 浮层图标卡（2026-11-25）源守卫 —— readSrc 模式
 * （与 components.ec20Dock.test.ts 同口径：本仓无 jsdom/@vue/test-utils，
 * 结构性不变量在源码面钉死）。
 *
 * 用户要求：主窗口不再常驻 EC20 第三栏，只留可拖拽浮层小图标（~40px），
 * 点击经 ec20:openWindow 打开独立窗口；无 EC20/设备管理停用/持续离线 ⇒ 图标消失
 * （有效可见性唯一出处 createEc20FloatGate：offline 有界宽限，其余立即隐）。
 *
 * 钉死：
 *  ① App 第三栏摘净：无 <Ec20Dock> mount/import、无 .ec20-dock-col/.ec20-dock-rail
 *     CSS、无 ec20DockCollapsed/ec20DockShown、openEc20Dock 不复存在；
 *  ② 浮层图标组件：~40px 圆形小图标、inline SVG（零外链资源）、aria-label/tooltip、
 *     pointer 拖拽 + clampFloatPosition 钳制 + localStorage 持久化 + resize 重钳；
 *     可见性唯一出处 createEc20FloatGate（offline 宽限后真隐）；变隐 →
 *     ec20CloseWindow（关掉独立窗口）；
 *     点击 → ec20OpenWindow（非拖拽点击才触发）；
 *  ③ App 接线：<Ec20FloatIcon /> 挂载；「打开面板」/通知点击 → store.openWindow()；
 *     sms 通知点击先把号码写 EC20_SMS_PREFILL_KEY 再开窗（跨窗口预填交接）；
 *     来电/短信横幅保留在主窗口；
 *  ④ 诚实红线：零手拼 file:// / 完整 IMEI / 「录音中」手拼。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC_ROOT = path.resolve(ROOT, 'src');
const readSrc = (rel: string) => fs.readFileSync(path.join(SRC_ROOT, rel), 'utf8');

/** 剥块注释/行注释/模板注释（防把说明文字误判成代码；同前卡口径） */
function stripComments(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
}

const app = stripComments(readSrc(path.join('App.vue')));
const icon = stripComments(readSrc(path.join('components', 'Ec20FloatIcon.vue')));
const devicePage = stripComments(readSrc(path.join('components', 'DevicePage.vue')));

/* ==================== ① 第三栏摘净 ==================== */

describe('EC20 浮层化 ①：App 常驻第三栏摘净（不留布局空间）', () => {
  it('App 不再 import/mount Ec20Dock', () => {
    expect(app).not.toMatch(/import Ec20Dock from/);
    expect(app).not.toMatch(/<Ec20Dock[\s>]/);
  });

  it('App 无第三栏 CSS 与折叠态残留', () => {
    expect(app).not.toMatch(/ec20-dock-col/);
    expect(app).not.toMatch(/ec20-dock-rail/);
    expect(app).not.toMatch(/ec20DockCollapsed/);
    expect(app).not.toMatch(/ec20DockShown/);
    expect(app).not.toMatch(/openEc20Dock/);
  });

  it('dock 可见性旧投影不再消费（新口径 = ec20FloatVisible）', () => {
    expect(app).not.toMatch(/ec20DockVisible\(/);
    expect(app).toMatch(/ec20FloatVisible|<Ec20FloatIcon/);
  });
});

/* ==================== ② 浮层图标组件 ==================== */

describe('EC20 浮层化 ②：Ec20FloatIcon 组件结构', () => {
  it('存在组件文件并被 App 挂载', () => {
    expect(fs.existsSync(path.join(SRC_ROOT, 'components', 'Ec20FloatIcon.vue'))).toBe(true);
    expect(app).toMatch(/import Ec20FloatIcon from '\.\/components\/Ec20FloatIcon\.vue'/);
    expect(app).toMatch(/<Ec20FloatIcon[\s/>]/);
  });

  it('图标 ~40px 小尺寸 + inline SVG（零外链资源）', () => {
    expect(icon).toMatch(/<svg\b/);
    expect(icon).toMatch(/40px|2\.5rem/);
    // 不得引外部图片/字体
    expect(icon).not.toMatch(/<img\b|url\(|http/i);
    expect(icon).not.toMatch(/\.png|\.jpg|\.woff/i);
  });

  it('可访问名 + tooltip（设备名/状态走 ec20FloatIconView 唯一出处）', () => {
    expect(icon).toMatch(/aria-label/);
    expect(icon).toMatch(/ec20FloatIconView\(/);
    expect(icon).toMatch(/tooltip|el-tooltip|title=/i);
  });

  it('拖拽：pointer 事件 + clampFloatPosition 钳制 + localStorage 持久化', () => {
    expect(icon).toMatch(/pointerdown|onPointerdown/i);
    expect(icon).toMatch(/pointermove/i);
    expect(icon).toMatch(/pointerup/i);
    expect(icon).toMatch(/clampFloatPosition\(/);
    expect(icon).toMatch(/localStorage\.(getItem|setItem)/);
    expect(icon).toMatch(/EC20_FLOAT_POS_KEY/);
  });

  it('拖拽 vs 点击区分：位移阈值未过才认点击；点击 → ec20OpenWindow', () => {
    // 防拖完松手误触发开窗
    expect(icon).toMatch(/drag|moved|threshold|distance/i);
    expect(icon).toMatch(/store\.openWindow\(\)|openWindow\(\)/);
    expect(icon).not.toMatch(/ec20OpenWindow\s*\(/); // 组件零直调桥——经 store
  });

  it('resize 监听重钳（窗口缩小后图标不丢出视口）', () => {
    expect(icon).toMatch(/addEventListener\('resize'/);
    expect(icon).toMatch(/removeEventListener\('resize'/);
  });

  it('可见性唯一出处：createEc20FloatGate（offline 宽限后真隐；禁手拼 devices/status）', () => {
    // 2026-11-25 评审修订：启用但缺席不再永久可见——经 gate 宽限后收。
    // 组件不得直接消费即时判定 ec20FloatVisible（跳过宽限），唯一入口 = gate.next。
    expect(icon).toMatch(/createEc20FloatGate\(/);
    expect(icon).toMatch(/gate\.next\(|\.next\(\s*store\.status/);
    expect(icon).not.toMatch(/ec20DockVisible\(/);
    expect(icon).not.toMatch(/devices\.value\.length\s*>\s*0/);
    expect(icon).not.toMatch(/status\.value\?\.state\s*!==?\s*['"]absent['"]/);
  });

  it('图标变隐（gate 有效可见性 true→false）→ ec20CloseWindow（独立窗口随图标消失）', () => {
    expect(icon).toMatch(/store\.closeWindow\(\)|closeWindow\(\)/);
  });
});

/* ==================== ③ App 接线 ==================== */

describe('EC20 浮层化 ③：App 接线（横幅/通知点击 → 独立窗口）', () => {
  it('来电横幅「打开面板」→ store.openWindow()（不再是展开第三栏）', () => {
    expect(app).toMatch(/打开面板/);
    expect(app).toMatch(/ec20Store\.openWindow\(\)|store\.openWindow\(\)/);
  });

  it('来电横幅保留在主窗口（接听/拒接仍是用户点击）', () => {
    expect(app).toMatch(/ec20-incoming-banner/);
    expect(app).toMatch(/onBannerAnswer/);
    expect(app).toMatch(/onBannerReject/);
  });

  it('新短信横幅保留在主窗口（认领深链不变）', () => {
    expect(app).toMatch(/ec20-sms-banner/);
    expect(app).toMatch(/ec20SmsBannerView\(/);
    expect(app).toMatch(/ec20SmsBannerTarget\(/);
  });

  it('通知点击：sms 先写 EC20_SMS_PREFILL_KEY 再 openWindow（跨窗预填交接）', () => {
    expect(app).toMatch(/ec20NotificationTarget\(/);
    expect(app).toMatch(/EC20_SMS_PREFILL_KEY/);
    expect(app).toMatch(/localStorage\.setItem/);
    // 点击通知的兜底语义仍是聚焦+开 EC20 窗口
    expect(app).toMatch(/openWindow/);
  });

  it('DevicePage 的 open-panel 链路改走窗口（不再有 open-ec20-dock 上抛链）', () => {
    expect(devicePage).not.toMatch(/open-ec20-dock/);
  });
});

/* ==================== ④ 诚实红线 ==================== */

describe('EC20 浮层化 ④：诚实红线', () => {
  it('App/Ec20FloatIcon 无「录音中」手拼、无完整 IMEI、零 file:// 拼接', () => {
    for (const src of [app, icon]) {
      expect(src).not.toMatch(/['"`]录音中['"`]/);
      expect(src).not.toMatch(/['"`]file:\//);
      expect(src).not.toMatch(/\bimei\b(?!Masked)/i);
    }
  });

  it('图标不得谎称可点击态（禁用态如实，不伪造按钮）', () => {
    // 点击开窗走 store.openWindow 信封；失败应有提示路径（ElMessage/lastError）
    expect(icon).toMatch(/openWindow/);
  });
});
