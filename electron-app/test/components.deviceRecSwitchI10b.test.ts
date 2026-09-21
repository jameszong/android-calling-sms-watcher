/**
 * ⑩-0B 每设备录音开关·前端守卫（readSrc 静态模式，components.caseAssignI10a.test.ts 先例；零 IO、不起组件）
 *
 * 钉两类回归：
 *  - 旧「全局录音开关」三面复活（录音页横幅开关 / 设置页同义开关 / 死组件 HomeCard）——
 *    R2/R6 裁决是「同一规则只留一个入口」，任何一面复活即双写口回来了；
 *  - 首页设备行开关的硬契约：值=callAudioGetState().deviceEnabled 视图（经 store，组件零直调 IPC）、
 *    禁用条件=未监测或未在线、禁用态 tooltip 可见（span 包裹）、**polling 不参与成败判定**。
 * 行为面（setDeviceEnabled 转发/重取/不判败）另见 test/stores.callRecordings.test.ts 动态用例。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('⑩-0B · 旧全局开关面已删（负向钉）', () => {
  const page = readSrc('src/components/CallRecordingsPage.vue');
  const settings = readSrc('src/components/CallRecordingSettings.vue');

  it('录音页：无「录音总开关」el-switch 与 toggleEnabled/enabledSw 残留（全页零 el-switch）', () => {
    expect(page).not.toContain('录音总开关');
    expect(page).not.toContain('toggleEnabled');
    expect(page).not.toContain('enabledSw');
    expect(page).not.toContain('<el-switch');
    // 旧写路径 updateSettings({ enabled }) 不再从此页发起（store 动作仍供设置页用）
    expect(page).not.toMatch(/updateSettings\(\{[^}]*enabled/);
  });

  it('录音页空态文案改指首页「采集状态」（不再指右上角总开关）', () => {
    expect(page).toContain('首页');
    expect(page).toContain('采集状态');
    expect(page).not.toContain('右上角');
  });

  it('设置页：「启用通话录音」同义开关已删，且 KEYS 不再含 enabled（保存 patch 永不带旧全局键）', () => {
    expect(settings).not.toContain('启用通话录音');
    expect(settings).not.toContain('v-model="form.enabled"');
    const keys = settings.slice(settings.indexOf('const KEYS'), settings.indexOf('] as const'));
    expect(keys).not.toContain("'enabled'");
  });

  it('死组件 CallRecordingHomeCard.vue 文件已删除（R6；删除前全仓 grep 零 import 已取证）', () => {
    expect(fs.existsSync(path.join(ROOT, 'src/components/CallRecordingHomeCard.vue'))).toBe(false);
  });
});

describe('⑩-0B · 首页设备行录音开关（正向钉）', () => {
  const wb = readSrc('src/components/WorkbenchPage.vue');
  // 终点从设备行起点**之后**找（统计卡里也有 pendingTransportCount，全局 indexOf 会截空）
  const rowStart = wb.indexOf('v-for="d in deviceStore.devices"');
  const devRow = wb.slice(rowStart, wb.indexOf('pendingTransportCount', rowStart));

  it('值=deviceEnabledMap[canonicalId]（getState 视图唯一来源），写=store 动作，组件零直调 IPC', () => {
    expect(devRow).toContain('recStore.deviceEnabledMap[d.canonicalId]');
    expect(devRow).toContain('onToggleRecording(d,');
    expect(wb).toContain('recStore.setDeviceEnabled(');
    expect(wb).not.toContain('electronAPI');
  });

  it('禁用条件=未监测或未在线；禁用态 tooltip 可见（span 包裹=无害防御层，保证任意 EP 版本下有可 hover 触发节点）', () => {
    expect(wb).toMatch(/!d\.online \|\| !isMonitored\(/);
    expect(devRow).toContain(':disabled="recordingBlocked(d)"');
    expect(devRow).toContain('recordingTip(d)');
    // 禁用态提示文案在 recordingTip（script 层），模板经 :content 绑定
    // 事实（EP 2.14.2 源码级）：el-switch disabled 只落 .el-switch__input（零面积非 hover 目标），
    // 命中面 .el-switch__core 为普通 span、事件照常冒泡（同排无包裹的监测开关禁用 tooltip 亦工作=旁证）；
    // 旧注释「原生 button 不吃鼠标事件」是 el-button 结构，不适用 el-switch。span 保留为防御层。
    expect(wb).toContain('需先开启监测');
    // span 包裹：el-tooltip 与 el-switch 之间必须隔一层 <span>
    expect(devRow).toMatch(/<el-tooltip[^>]*>\s*<span>\s*<el-switch/);
  });

  it('polling 不参与成败判定：错误分支只钉 !r.ok；persisted=false 走如实 warning（F-1 收口：不得渲染为已保存）', () => {
    const toggle = wb.slice(wb.indexOf('async function onToggleRecording'), wb.indexOf('/* ==================== 新到材料'));
    expect(toggle).toContain('if (!r.ok)');
    expect(toggle).not.toMatch(/!r\.polling|r\.polling === false/);
    expect(toggle).toContain('r.persisted === false');
    expect(toggle).toMatch(/persisted === false\)\s*ElMessage\.warning/);
    expect(wb).not.toContain('设备接入时自动生效');
  });

  it('设备列表刷新后同步刷新回显（watch 源=join 出的原始串，守 watch 源红线）', () => {
    expect(wb).toMatch(/deviceStore\.devices\.map\([\s\S]*?\)\.join\('\|'\)/);
    expect(wb).toContain('void recStore.loadState()');
  });
});

describe('⑩-0B · stores/callRecordings 静态钉（动态面见 stores.callRecordings.test.ts）', () => {
  const src = readSrc('src/stores/callRecordings.ts');

  it('CallAudioState 含 deviceEnabled 视图；setDeviceEnabled 成功/失败都重取 getState 并已导出', () => {
    expect(src).toContain('deviceEnabled?: Record<string, boolean>');
    const fn = src.slice(src.indexOf('async function setDeviceEnabled'), src.indexOf('/** 采集自检薄转发'));
    expect(fn).toContain('callAudioSetDeviceEnabled({ canonicalId, enabled })');
    expect(fn).toContain('await loadState()');
    expect(src).toContain('getSettings, updateSettings, setDeviceEnabled,');
    expect(src).toContain('deviceEnabledMap,');
  });
});
