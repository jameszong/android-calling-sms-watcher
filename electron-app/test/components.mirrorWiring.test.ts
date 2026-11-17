/**
 * E2（2026-11-16）投影入口迁移 · 组件接线/假元件静态守卫（readSrc 模式，零 IO、不起组件）。
 *
 * 钉的契约：
 *  ① 候选派生单源：MirrorModeControl 只经 devices store + mirrorCandidates 纯函数，
 *     不再消费 callRecordingsStore.deviceOptions（离线/历史设备不得进投影候选）；
 *  ② 入口归位：首页「采集状态」卡挂 MirrorModeControl，DevicePage 无投影入口与 import；
 *  ③ 三态渲染：>1 下拉 / 1 台名单显 / 0 台禁用且有真实原因（非假按钮）；
 *  ④ 运行中：「切换到该设备」与「收起投影」各自真 handler（mirrorStart/mirrorStop）；
 *  ⑤ 文案单源：状态/提示 computed 全在组件内，零 IPC 直调。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const mmc = readSrc('src/components/MirrorModeControl.vue');
const wb = readSrc('src/components/WorkbenchPage.vue');
const devPage = readSrc('src/components/DevicePage.vue');
const recPage = readSrc('src/components/CallRecordingsPage.vue');

describe('E2 · 候选派生单源（devices store，零 deviceOptions）', () => {
  it('候选经 mirrorCandidates(devicesStore.devices, devicesStore.labelFor) 派生', () => {
    expect(mmc).toContain('mirrorCandidates(devicesStore.devices, devicesStore.labelFor)');
    expect(mmc).toContain("from '../rendererUtil/mirrorDisplay'");
  });
  it('不再消费 callRecordingsStore.deviceOptions（离线/历史设备口径已撤）', () => {
    expect(mmc).not.toContain('store.deviceOptions');
    expect(mmc).not.toContain('deviceOptions');
  });
  it('组件零直调 IPC（动作全经 store.mirrorStart / store.mirrorStop）', () => {
    expect(mmc).not.toContain('electronAPI');
    expect(mmc).toContain('store.mirrorStart(');
    expect(mmc).toContain('store.mirrorStop()');
  });
});

describe('E2 · 入口归位', () => {
  it('首页「采集状态」卡挂 MirrorModeControl（唯一组件，compact 形态）', () => {
    expect(wb).toContain("import MirrorModeControl from './MirrorModeControl.vue';");
    expect(wb).toContain('<MirrorModeControl compact />');
    // 挂载点在采集状态卡头部（卡片标题之后）
    const cardHead = wb.slice(wb.indexOf('采集状态'), wb.indexOf('deviceStore.loading'));
    expect(cardHead).toContain('<MirrorModeControl compact />');
  });
  it('DevicePage 无投影入口：无组件、无 import、无残留注释', () => {
    expect(devPage).not.toContain('MirrorModeControl');
    expect(devPage).not.toContain('投影模式');
    expect(devPage).not.toContain('mirrorStart');
  });
  it('CallRecordingsPage 工作流内入口保留（alignDefault 按筛选对齐，不回归）', () => {
    expect(recPage).toContain('<MirrorModeControl :align-default="filters.deviceSerial" />');
    expect(recPage).toContain("import MirrorModeControl from './MirrorModeControl.vue';");
  });
});

describe('E2 · 三态渲染（0/1/N 台）', () => {
  it('>1 台才渲染下拉（showDeviceSelect 阈值仍按候选数）', () => {
    expect(mmc).toContain('candidates.value.length > 1');
    expect(mmc).toMatch(/v-for="d in candidates"/);
    expect(mmc).toContain(':value="d.serial"');
  });
  it('恰 1 台：藏下拉但显示设备名（singleCandidate 分支真实存在）', () => {
    expect(mmc).toContain('singleCandidate');
    expect(mmc).toMatch(/v-else-if="singleCandidate"[\s\S]{0,200}\{\{ singleCandidate\.label \}\}/);
  });
  it('0 台：按钮禁用且 tooltip 给真实原因（不是假按钮）', () => {
    expect(mmc).toContain('没有可投影的在线设备');
    expect(mmc).toMatch(/:disabled="buttonDisabled"/);
    // 禁用判定真实：无候选且无目标即禁
    expect(mmc).toMatch(/return !target\.value;/);
  });
});

describe('E2 · 运行中语义', () => {
  it('正在投影串经 mirrorRunningLabel（命中候选用 label，未命中标离线）', () => {
    expect(mmc).toContain('mirrorRunningLabel(m.serial');
    expect(mmc).toContain('正在投影');
  });
  it('「切换到该设备」按钮：仅在 running 且 picked 异于当前投影时出现，handler 真发 mirrorStart', () => {
    expect(mmc).toContain('切换到该设备');
    expect(mmc).toContain('switchVisible');
    const sw = mmc.slice(mmc.indexOf('async function onSwitch'), mmc.indexOf('</script>'));
    expect(sw).toContain('await store.mirrorStart(serial)');
    // 失败原文上浮（不假称成功）
    expect(sw).toContain("ElMessage.error(r.error || '切换投影设备失败')");
  });
  it('「收起投影」：running 态按钮文案与 mirrorStop handler 真实', () => {
    expect(mmc).toContain('■ 收起投影');
    const click = mmc.slice(mmc.indexOf('async function onClick'), mmc.indexOf('async function onSwitch'));
    expect(click).toContain('await store.mirrorStop()');
  });
  it('busy 防连点：下拉与按钮都挂 store.mirrorBusy', () => {
    expect(mmc).toContain(':disabled="store.mirrorBusy"');
    expect(mmc).toContain(':loading="store.mirrorBusy"');
  });
});

describe('E2 · 文案单源与离线标注', () => {
  it('状态文案仍由组件内 computed 单源产出（stateText/tip 无第二出处）', () => {
    expect(mmc).toContain('const stateText = computed');
    expect(mmc).toContain('const tip = computed');
    expect(mmc).toContain('正在打开窗口…');
    expect(mmc).toContain('启动失败：');
  });
  it('老机型说明句引 MIRROR_COMPAT_NOTE 常量（零内联手抄）', () => {
    expect(mmc).toContain('MIRROR_COMPAT_NOTE');
    // 字面量不得在组件里再写一遍（双出处前兆）
    expect(mmc).not.toContain('Android 5+ 可投影');
  });
  it('picked 清理 watch 源=原始串 join（守 watch 源红线，不返回新数组）', () => {
    expect(mmc).toMatch(/\(\) => candidates\.value\.map\(\(c\) => c\.serial\)\.join\('\|'\)/);
    expect(mmc).not.toMatch(/watch\(\s*\(\) => candidates\.value,/);
  });
});
