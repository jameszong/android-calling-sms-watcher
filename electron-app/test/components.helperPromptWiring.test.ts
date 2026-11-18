/**
 * H1（2026-11-19）· HelperApkPrompt.vue + App.vue 根挂载的静态接线守卫
 *（readSrc 模式，lcCompatWiring/appSyncOpenE4d 先例；零 IO、不起组件）。
 *
 * 任务书 §2.2 契约：
 *  ① App.vue 根挂载（import + 一行标签，零逻辑）；
 *  ② 组件数据全走 devices store（devices/capabilities/installHelper/
 *     openHelperSettings/loadCapabilities），零 electronAPI 直调；
 *  ③ 判定/文案零双出处（helperPromptPlan + display 文案族）；
 *  ④ 同一时刻只弹一个设备；`${target}:${kind}` 本会话稍后抑制（内存 Set）；
 *  ⑤ 安装成功 ⇒ ElMessage + loadCapabilities(target,true) 强刷；
 *     授权页成功 ⇒ ElMessage 转述；失败 ⇒ error 原文上浮；
 *  ⑥ 假元件：所有 @click 有真 handler、离线设备不弹、不伪造状态。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  helperPromptPlan,
  HELPER_PROMPT_TITLE,
  HELPER_PROMPT_ACTION_INSTALL,
  HELPER_PROMPT_ACTION_OPEN_SETTINGS,
  HELPER_PROMPT_ACTION_LATER,
} from '../src/rendererUtil/helperPrompt';
import {
  helperInstallDoneText,
  helperOpenSettingsDoneText,
} from '../src/rendererUtil/deviceCompatDisplay';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const prompt = readSrc('src/components/HelperApkPrompt.vue');
const app = readSrc('src/App.vue');
const helperCard = readSrc('src/components/HelperApkCard.vue');

describe('H1 · App.vue 根挂载（import + 一行标签，零逻辑）', () => {
  it('App.vue import HelperApkPrompt 且模板挂载', () => {
    expect(app).toMatch(/import HelperApkPrompt from '\.\/components\/HelperApkPrompt\.vue'/);
    expect(app).toContain('<HelperApkPrompt');
  });
  it('App.vue 只挂一次（零重复实例）', () => {
    expect((app.match(/<HelperApkPrompt/g) ?? []).length).toBe(1);
  });
});

describe('H1 · 组件零直调 IPC / 数据全走 store', () => {
  it('无 window.electronAPI 直调、无 helper*/deviceCapabilities 裸调用', () => {
    expect(prompt).not.toContain('window.electronAPI.');
    expect(prompt).not.toContain('electronAPI');
  });
  it('三动作全经 store（installHelper/openHelperSettings/loadCapabilities）', () => {
    expect(prompt).toContain('store.installHelper(');
    expect(prompt).toContain('store.openHelperSettings(');
    expect(prompt).toContain('store.loadCapabilities(');
  });
  it('数据源=store.devices + store.capabilities（键 canonicalId||activeTransportSerial）', () => {
    expect(prompt).toContain('useDevicesStore');
    expect(prompt).toContain('store.devices');
    expect(prompt).toContain('store.capabilities.get(');
    // 键口径（canonicalId 优先退 serial）与 online 门在 nextHelperPromptSlot 单源内，
    // 由 test/rendererUtil.helperPrompt.test.ts 的离线/无 target 用例钉住
  });
});

describe('H1 · 判定/文案零双出处', () => {
  it('触发判定唯一走 helperPromptPlan（组件不重算 sdk/state 组合）', () => {
    // 队列选择单源=nextHelperPromptSlot（其内调 helperPromptPlan），组件零自写判定
    expect(prompt).toContain('nextHelperPromptSlot');
    expect(prompt).not.toContain('helperPromptPlan({'); // 不直接构造 plan 输入
    // 组件不得内联 helper 四态判定（单源在 helperPrompt/display）
    expect(prompt).not.toContain('helperStatusView');
  });
  it('文案族全 import：标题/动作词常量 + display 成功提示；禁词不现于组件模板字面量', () => {
    for (const s of [
      HELPER_PROMPT_TITLE,
      helperInstallDoneText(),
      helperOpenSettingsDoneText(),
      '自动授权',
      '自动安装',
      '一键授权',
    ]) {
      expect(prompt).not.toContain(`>${s}<`);
      expect(prompt).not.toContain(`"${s}"`);
      expect(prompt).not.toContain(`'${s}'`);
    }
  });
  it('按钮文案走常量（零裸字面量动作词）', () => {
    expect(prompt).toMatch(/plan\?\.confirmText|plan\.confirmText/);
    expect(prompt).toMatch(/plan\?\.laterText|plan\.laterText/);
    expect(prompt).not.toMatch(/>(安装辅助 APK|打开手机授权页面|稍后)</);
  });
});

describe('H1 · 单弹 + 会话抑制', () => {
  it('同一时刻只弹一个设备（current 单槽，非数组队列渲染）', () => {
    expect(prompt).toMatch(/const current\s*=\s*computed/);
    // 弹窗绑定单一计划（不是 v-for 多窗）
    expect(prompt).not.toMatch(/v-for=.*plan/);
    expect(prompt).toMatch(/v-model(:visible)?="visible"/);
  });
  it('稍后抑制键=`${target}:${kind}`，本会话内存 Set（不持久化）', () => {
    expect(prompt).toMatch(/`\$\{[^}]*target\}:\$\{[^}]*kind\}`|`?\$\{t\}:\$\{k\}?/s);
    // 响应式 ref<Set>（非普通 Set——修复点：computed 必须能追踪抑制变化）
    expect(prompt).toMatch(/ref<Set<string>>\(new Set/);
    expect(prompt).toMatch(/suppressed\.value\s*=\s*new Set/); // 替换引用触发响应式
    expect(prompt).not.toContain('localStorage');
    expect(prompt).not.toContain('sessionStorage');
  });
  it('离线设备不弹：online 门在 nextHelperPromptSlot 单源内（rendererUtil 测试钉住）', () => {
    // 队列过滤（online/target/suppressed）单源=nextHelperPromptSlot，组件只消费；
    // 离线/无 target/caps 未装载的行为钉见 test/rendererUtil.helperPrompt.test.ts
    expect(prompt).toContain('nextHelperPromptSlot(');
    expect(prompt).toContain('store.devices');
  });
});

describe('H1 · 动作接线（真 handler，失败原文上浮）', () => {
  it('安装：confirm 即 installHelper → 成功 ElMessage(helperInstallDoneText)+loadCapabilities(target,true)；失败 error 原文', () => {
    expect(prompt).toMatch(/async function onInstall|const onInstall/);
    expect(prompt).toContain('await store.installHelper(');
    expect(prompt).toMatch(/ElMessage\.success\(helperInstallDoneText\(\)\)/);
    expect(prompt).toMatch(/await store\.loadCapabilities\([^,]+,\s*true\)/);
    expect(prompt).toMatch(/ElMessage\.error\(res\.error/);
  });
  it('授权：openHelperSettings → 成功 ElMessage(helperOpenSettingsDoneText)；失败 error 原文', () => {
    expect(prompt).toMatch(/async function onOpenAuth|const onOpenAuth/);
    expect(prompt).toContain('await store.openHelperSettings(');
    expect(prompt).toMatch(/ElMessage\.success\(helperOpenSettingsDoneText\(\)\)/);
    expect(prompt).toMatch(/ElMessage\.error\(res\.error/);
  });
  it('「稍后」：关弹并记抑制键（真 handler，非假按钮）', () => {
    expect(prompt).toMatch(/function onLater|const onLater/);
    expect(prompt).toMatch(/suppress|suppressed|dismissed/i);
  });
  it('@click 集合封闭（只允许三 handler：install/openAuth/later）', () => {
    expect(prompt).not.toMatch(/@click="(?!onInstall|onOpenAuth|onLater)/);
  });
});

describe('H1 · 既有面不动（HelperApkCard 手动路径仍是出口）', () => {
  it('HelperApkCard 未被本卡触碰（设备管理页四态/按钮原样）', () => {
    for (const s of [
      "v-if=\"row.actionKey === 'absent'\"",
      "v-if=\"row.actionKey === 'pending'\"",
      'store.installHelper(',
      'store.openHelperSettings(',
    ]) {
      expect(helperCard).toContain(s);
    }
  });
  it('helperPromptPlan 出口形状：kind 二值 + 三文案键（组件按形消费）', () => {
    const install = helperPromptPlan({
      deviceLabel: 'T',
      caps: {
        sdk: 28,
        release: '9',
        model: null,
        smsHistory: { state: 'unsupported' },
        callLogHistory: { state: 'unsupported' },
        helper: { available: true, installed: false, providerOk: false, state: 'unsupported' },
      },
    });
    expect(install).toMatchObject({ kind: 'install' });
    expect(typeof install?.title).toBe('string');
    expect(typeof install?.body).toBe('string');
    expect(typeof install?.confirmText).toBe('string');
    expect(typeof install?.laterText).toBe('string');
    const pending = helperPromptPlan({
      deviceLabel: 'T',
      caps: {
        sdk: 28,
        release: '9',
        model: null,
        smsHistory: { state: 'unsupported' },
        callLogHistory: { state: 'unsupported' },
        helper: { available: true, installed: true, providerOk: false, state: 'unknown' },
      },
    });
    expect(pending).toMatchObject({ kind: 'pending' });
  });
});
