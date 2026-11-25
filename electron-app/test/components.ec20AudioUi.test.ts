/**
 * EC20 音频设置/测试 UI（A2，2026-11-25）源守卫 —— readSrc 模式
 * （本仓无 jsdom/@vue/test-utils，结构性不变量在源码面钉死；
 *  components.ec20Dock / workbenchEc20 同口径）。
 *
 * 用户诉求：
 *  1. dock 诊断（独立窗复用）音频默认面 =「自动选择（推荐）」+ 推荐端点友好名，
 *     无需手动挑选；手动覆盖只出现在高级/折叠区，且有明确「恢复自动」动作
 *     （清 ec20_host_mic/speaker）；EC20 UAC 端点**永不**出现在宿主选项里；
 *  2. Zoom 式音频测试面板：试麦（按钮+实时电平条+5s 自动停+手动停，走 A1
 *     ec20:audioTest* 与电平事件，绝不吃假电平）；试听（低音量测试音，
 *     通话中禁用并给原因）；自动用推荐 id、手动用覆盖 id；不产生业务录音；
 *  3. 组件零直调 IPC（全走 store）；文案/判定零本地口径（全走 rendererUtil）。
 *  4. 评审小修：Workbench EC20 录音 tooltip 通话中提示「下一通生效」；
 *     EC20 独立窗 focus 回窗刷新（手动复插自愈，不伪造 ready）。
 *  5. 三栏回归钉：App 不复活第三栏（dock 仍只由 Ec20Window 挂）。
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

const panelPath = path.join('components', 'Ec20AudioSettings.vue');
const panel = stripComments(readSrc(panelPath));
const dock = stripComments(readSrc(path.join('components', 'Ec20Dock.vue')));
const win = stripComments(readSrc(path.join('components', 'Ec20Window.vue')));
const wb = stripComments(readSrc(path.join('components', 'WorkbenchPage.vue')));
const app = stripComments(readSrc('App.vue'));

/* ==================== ① 组件存在性与接线 ==================== */

describe('Ec20AudioSettings 组件（A2-①）', () => {
  it('组件文件存在', () => {
    expect(fs.existsSync(path.join(SRC_ROOT, panelPath))).toBe(true);
  });

  it('Ec20Dock 挂 <Ec20AudioSettings>（独立窗经 dock 复用同一实现）', () => {
    expect(dock).toMatch(/import Ec20AudioSettings from '\.\/Ec20AudioSettings\.vue'/);
    expect(dock).toMatch(/<Ec20AudioSettings/);
  });

  it('dock 旧的裸下拉/保存按钮区已迁出（dock-audio-prefs / 保存端点 不再在 dock 内）', () => {
    expect(dock).not.toMatch(/dock-audio-prefs/);
    expect(dock).not.toMatch(/保存端点/);
  });
});

/* ==================== ② 默认面：自动选择（推荐） ==================== */

describe('自动推荐默认面（A2-①②）', () => {
  it('默认面走 ec20HostAudioModeView（唯一出处），零本地文案', () => {
    expect(panel).toMatch(/ec20HostAudioModeView\(/);
    expect(panel).toMatch(/from '\.\.\/rendererUtil\/ec20Display'/);
  });
  it('手动选项走 ec20HostAudioOptions（内部已剔除 EC20 端点；组件不得自行放宽）', () => {
    expect(panel).toMatch(/ec20HostAudioOptions\(/);
    // 反向钉：组件不得把信封里 isEc20=true 端点列成选项（不手拼 devices 直出 label）
    expect(panel).not.toMatch(/isEc20\s*===\s*true[^]*el-option/);
  });
  it('「恢复自动」按钮走 store.resetHostAudioToAuto（清两键并持久化）', () => {
    expect(panel).toMatch(/resetHostAudioToAuto/);
  });
  it('手动选择保存走 store.saveEc20Prefs（settings:save 唯一出口）', () => {
    expect(panel).toMatch(/saveEc20Prefs/);
  });
  it('手动覆盖区默认折叠（高级区），非默认展开', () => {
    const openRef = panel.match(/(const|let)\s+(\w*[Aa]dvanced\w*)\s*=\s*ref\(([^)]*)\)/);
    expect(openRef, 'advanced 折叠状态 ref 必须存在且默认 false').toBeTruthy();
    expect(openRef![3].trim()).toBe('false');
  });
});

/* ==================== ③ 音频测试面板诚实红线 ==================== */

describe('音频测试面板（A2-③）', () => {
  it('试麦：start/stop 走 store（无 window.electronAPI 直调）', () => {
    expect(panel).toMatch(/store\.startMicTest\(/);
    expect(panel).toMatch(/store\.stopMicTest\(/);
    expect(panel).not.toMatch(/window\.electronAPI/);
  });
  it('电平条走 ec20MicLevelView（无数据≠静音；5s 自动停是后端契约，UI 只展示）', () => {
    expect(panel).toMatch(/ec20MicLevelView\(/);
  });
  it('红线：绝不本地生成假电平（零 Math.random/自造 interval 喂 level）', () => {
    expect(panel).not.toMatch(/Math\.random/);
    expect(panel).not.toMatch(/setInterval\([^)]*level/i);
  });
  it('事件 id 守卫：只消费当前 testId 的事件（防陈旧测试串台）', () => {
    expect(panel).toMatch(/audioTestTestId/);
  });
  it('试听：playSpeakerTest 走 store；通话中禁用与原因走 ec20AudioTestCallBlock', () => {
    expect(panel).toMatch(/store\.playSpeakerTest\(/);
    expect(panel).toMatch(/ec20AudioTestCallBlock\(/);
  });
  it('测试目标 id：自动=推荐 id，手动=覆盖 id（绝不本地猜）', () => {
    // micTargetId/speakerTargetId computed 必须同时读 hostMicId/audioRecommendedMic
    expect(panel).toMatch(/hostMicId\s*\|\||\?\?|hostMicId\.value/);
    expect(panel).toMatch(/audioRecommendedMic/);
    expect(panel).toMatch(/audioRecommendedSpeaker/);
  });
  it('卸载即停麦（防窗口关闭后测试继续采集）', () => {
    expect(panel).toMatch(/onBeforeUnmount\(/);
    const unmountBlock = panel.match(/onBeforeUnmount\(\(\)\s*=>\s*\{[\s\S]*?\}\)/)?.[0] ?? '';
    expect(unmountBlock).toMatch(/stopMicTest|detachAudioTestLevel/);
  });
  it('订阅/退订电平事件配对（attach/detach，同 T15a 口径）', () => {
    expect(panel).toMatch(/attachAudioTestLevel\(\)/);
    expect(panel).toMatch(/detachAudioTestLevel\(\)/);
  });
  it('诚实说明：测试不产生业务录音（与后端 audioTest 红线同口径，UI 不谎称）', () => {
    expect(panel).toMatch(/不产生任何通话录音/);
  });
});

/* ==================== ④ 评审小修 ==================== */

describe('评审修复小项（A2-④）', () => {
  it('Workbench EC20 录音 tooltip 走 ec20RecordingTip 唯一出处（通话中提示下一通生效）', () => {
    expect(wb).toMatch(/ec20RecordingTip\(/);
    expect(wb).toMatch(/from '\.\.\/rendererUtil\/ec20Display'/);
    // 组件本地函数版本已删（双出处=必然不一致）
    expect(wb).not.toMatch(/function ec20RecordingTip\(/);
  });
  it('Workbench 录音 tooltip 传 callActive（callState.phase 非 idle）', () => {
    const tipCall = wb.match(/ec20RecordingTip\(\{[\s\S]*?\}\)/)?.[0] ?? '';
    expect(tipCall).toMatch(/callActive/);
    expect(tipCall).toMatch(/phase/);
  });
  it('Ec20Window focus 回窗刷新（visibilitychange 之外补 focus；仍不伪造 ready）', () => {
    expect(win).toMatch(/addEventListener\('focus'/);
    expect(win).toMatch(/removeEventListener\('focus'/);
    const focusFn = win.match(/function onVisibilityRefresh[\s\S]*?\n\}/)?.[0] ?? '';
    expect(focusFn).toMatch(/refreshStatus/);
    expect(focusFn).toMatch(/refreshDevices/);
    // 诚实：刷新只走既有 store 读面，不得写假状态
    expect(win).not.toMatch(/status\.value\s*=/);
  });
});

/* ==================== ⑤ 评审修复（BLOCKER/MAJOR/F5/降级） ==================== */

describe('评审修复（A2-⑤）', () => {
  it('BLOCKER: 恢复自动失败走 ElMessage.warning（折叠区外可见）+ saveMsg 兜底', () => {
    // 组件必须 import ElMessage 并在 resetToAuto 路径调用
    expect(panel).toMatch(/import\s+\{[^}]*ElMessage[^}]*\}\s+from\s+'element-plus'/);
    const resetFn = panel.match(/async function resetToAuto[\s\S]*?\n\}/)?.[0] ?? '';
    expect(resetFn).toMatch(/ElMessage\.(warning|error)/);
  });
  it('BLOCKER: 恢复自动成功也反馈（ElMessage.success 或 saveMsg 非空路径）', () => {
    const resetFn = panel.match(/async function resetToAuto[\s\S]*?\n\}/)?.[0] ?? '';
    expect(resetFn).toMatch(/ElMessage\.success|saveMsg\.value\s*=/);
  });
  it('MAJOR: store.audioTestError 渲染在测试面板（异步失败对用户可见）', () => {
    expect(panel).toMatch(/store\.audioTestError/);
  });
  it('F5: 恢复自动按钮不再依附麦克风行——独立行或标「恢复两路自动」', () => {
    // 按钮文案必须明确是两路，或按钮在独立 .audio-mode-actions 容器里
    const hasRow = panel.includes('audio-mode-actions');
    const hasLabel = panel.includes('恢复两路自动');
    expect(
      hasRow || hasLabel,
      '恢复自动按钮必须脱离麦克风行（独立容器）或改名「恢复两路自动」',
    ).toBe(true);
  });
  it('降级: registryAvailable=false 时手动 select 禁用 + 诚实说明', () => {
    expect(panel).toMatch(/:disabled="!metadata\.registryAvailable"/);
  });
});

/* ==================== ⑥ 三栏回归钉（不得被本卡破坏） ==================== */

describe('三栏回归钉（A2-⑥）', () => {
  it('App 不复活第三栏 dock；dock 仍只由 Ec20Window 挂载', () => {
    expect(app).not.toMatch(/<Ec20Dock[\s>]/);
    expect(app).not.toMatch(/import Ec20Dock from/);
    expect(win).toMatch(/<Ec20Dock[^>]*standalone/);
  });
  it('dock 通话/短信/SIM/改名能力未被本卡动过（handler 与投影 import 仍在）', () => {
    for (const h of ['onDial', 'onAnswer', 'onReject', 'onHangup', 'send', 'reconnect', 'submitRename', 'onSimPhoneSave']) {
      expect(dock, h).toMatch(new RegExp(`function ${h}\\(`));
    }
    expect(dock).toMatch(/ec20SimPhoneEditorState\(/);
    expect(dock).toMatch(/ec20SignalView\(/);
  });
});
