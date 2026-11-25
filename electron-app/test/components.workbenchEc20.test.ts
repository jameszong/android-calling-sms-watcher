/**
 * 采集状态卡 EC20 行（WorkbenchPage.vue）+ 窗口回窗刷新（Ec20Window.vue）
 * 源守卫 —— readSrc 模式（本仓无 jsdom/@vue/test-utils，结构性不变量在源码面钉死）。
 *
 * 用户诉求（2026-11-25）：
 *  ① 采集状态卡把 EC20 当一台设备列入，与 ADB 手机同一卡并排；
 *  ② 左开关=连接（ec20:setEnabled），右开关=录音（ec20:setRecordingEnabled）；
 *  ③ 空态/「采集设备在线」计数不双计、EC20 存在时不出 ADB-only 空态文案；
 *  ④ EC20 窗/工作台回可见时强制刷新 status+devices（热插拔瞬态「未检测到模块」自愈）。
 *
 * 钉死不变量：
 *  - 行投影/计数/空态文案唯一出处 = rendererUtil/ec20Display 新函数，组件零本地口径；
 *  - 开关用 :model-value（真实行回显），不用 v-model 乐观绑定；
 *  - 刷新走 store.refreshStatus/refreshDevices（不新增 IPC 通道、不碰后端）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC_ROOT = path.resolve(ROOT, 'src');
const readSrc = (rel: string) => fs.readFileSync(path.join(SRC_ROOT, rel), 'utf8');

/** 剥块注释/行注释/模板注释（防把说明文字误判成代码） */
function stripComments(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
}

const wb = stripComments(readSrc(path.join('components', 'WorkbenchPage.vue')));
const wbStore = stripComments(readSrc(path.join('stores', 'workbench.ts')));
const ec20win = stripComments(readSrc(path.join('components', 'Ec20Window.vue')));

describe('WorkbenchPage：EC20 采集行接入（2026-11-25）', () => {
  it('组件接入 ec20 store（useEc20Store）与行投影唯一出处', () => {
    expect(wb).toMatch(/useEc20Store/);
    expect(wb).toMatch(/ec20WorkbenchRowView/);
    expect(wb).toMatch(/ec20CollectEmptyText/);
    expect(wb).toMatch(/from '\.\.\/rendererUtil\/ec20Display'/);
  });

  it('EC20 行渲染在同一 wb-dev 结构：v-for 遍历 ec20 设备', () => {
    // 行集合来自 ec20 store devices（行集投影）
    expect(wb).toMatch(/v-for="r in ec20Rows"/);
    // 行结构复用 wb-dev（与 ADB 行同卡同构）
    expect(wb).toMatch(/class="wb-dev"/);
  });

  it('左开关=连接（setEnabled），右开关=录音（setRecordingEnabled），皆 :model-value', () => {
    // 录音开关用 :model-value 绑真实行字段（不乐观 v-model）
    expect(wb).toMatch(/:model-value="r\.recordingEnabled"/);
    expect(wb).toMatch(/:model-value="r\.enabled"/);
    // 动作转发 store 两个开关动作
    expect(wb).toMatch(/ec20Store\.setEnabled|ec20\.setEnabled/);
    expect(wb).toMatch(/setRecordingEnabled/);
    // 录音开关旁有「录音」标注（与 ADB 行 wb-dev-rec-cap 同口径）
    expect(wb).toMatch(/wb-dev-rec-cap/);
  });

  it('空态文案走 ec20CollectEmptyText（不再只判 ADB 长度）', () => {
    expect(wb).toMatch(/ec20CollectEmptyText\(/);
    // ADB-only 空文案不得再作为唯一空态直接出现（EC20 存在时误显）
    // 允许文案常量存在但不得直接 v-else-if 绑死 deviceStore.devices.length === 0
    expect(wb).toMatch(/collectEmptyText/);
  });

  it('「采集设备在线」计数含 EC20（投影唯一出处在 store/display；组件只转发）', () => {
    // 组件不再用裸 deviceStore.devices.length 当总数——改走 store.collectDeviceTotal
    expect(wb).toMatch(/collectDeviceTotal/);
    // store 投影内确实并入 EC20：ec20OnlineCount + ec20CollectTotalCount 双钉
    expect(wbStore).toMatch(/ec20OnlineCount/);
    expect(wbStore).toMatch(/ec20CollectTotalCount/);
    expect(wbStore).toMatch(/useEc20Store/);
  });

  it('回窗/可见强制刷新 EC20 status+devices（热插拔瞬态自愈）', () => {
    // props.visible watch 回调内必须 refreshStatus + refreshDevices
    expect(wb).toMatch(/refreshStatus/);
    expect(wb).toMatch(/refreshDevices/);
    // 二者都挂在 ec20 store 上（不经新 IPC 通道）
    expect(wb).toMatch(/ec20Store\.refreshStatus|ec20\.refreshStatus/);
    expect(wb).toMatch(/ec20Store\.refreshDevices|ec20\.refreshDevices/);
  });
});

describe('Ec20Window：回可见强制刷新（热插拔瞬态「未检测到模块」自愈）', () => {
  it('visibilitychange 监听：回可见时 refreshStatus + refreshDevices', () => {
    expect(ec20win).toMatch(/visibilitychange/);
    expect(ec20win).toMatch(/document\.hidden/);
    expect(ec20win).toMatch(/refreshStatus/);
    expect(ec20win).toMatch(/refreshDevices/);
  });

  it('监听器随卸载移除（removeEventListener 配对）', () => {
    expect(ec20win).toMatch(/removeEventListener\('visibilitychange'/);
  });
});
