/**
 * 设置页「内部版本」底行静态接线守卫（2026-11-19 任务书 §2 readSrc 先例，
 * helperPromptWiring/lcCompatWiring 同模式；零 IO、不起组件）。
 *
 * 契约：
 *  ① SettingsPage 模板底部有常显版本行容器（class 含 app-version-footer 或
 *     绑定 appVersionLine 的节点），常显 = 无 v-if 门控；
 *  ② 行文案零字面量：模板只消费 formatAppVersionLine 计算值（import 自
 *     rendererUtil/appInfoDisplay），模板内不得出现「内部版本」字样；
 *  ③ onMounted 调 settingsStore.loadAppInfo()（不依赖 init 成败）；
 *  ④ 组件零 electronAPI 直调（不变量 12 同口径）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const page = readSrc('src/components/SettingsPage.vue');
const script = page.slice(page.indexOf('<script'));

describe('设置页内部版本行 · 接线', () => {
  it('模板有版本行容器且绑定 formatAppVersionLine 计算值', () => {
    expect(page).toContain('app-version-footer');
    expect(page).toMatch(/appVersionLine/);
    // 常显：行节点上不得有 v-if（常显语义钉）
    const line = page.split('\n').find((l) => l.includes('app-version-footer')) ?? '';
    expect(line).not.toContain('v-if');
  });

  it('文案零字面量：import display 函数；模板不出现「内部版本：」字面量', () => {
    expect(script).toMatch(/import\s*\{\s*formatAppVersionLine\s*\}\s*from\s*'\.\.\/rendererUtil\/appInfoDisplay'/);
    const template = page.slice(0, page.indexOf('<script'));
    expect(template).not.toContain('内部版本');
  });

  it('onMounted 内调 settingsStore.loadAppInfo()', () => {
    const mounted = script.slice(script.indexOf('onMounted('));
    expect(mounted).toContain('loadAppInfo');
    expect(script).toContain('settingsStore.loadAppInfo()');
  });

  it('组件零 electronAPI 直调（数据全走 settingsForms store）', () => {
    expect(script).not.toContain('window.electronAPI');
    expect(script).not.toContain('electronAPI');
    expect(script).toContain('settingsStore.appInfo');
  });
});
