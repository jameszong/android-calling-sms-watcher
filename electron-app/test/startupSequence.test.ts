/**
 * 任务 F（2026-10-24，启动序列）守卫测试 —— readSrc 静态模式（零 IO、不起 electron）。
 *
 * 钉住三条不可回退的次序/契约，防止后续「顺手调整启动代码」静默破坏：
 *
 *  A. 窗口先出：createWindow() 的调用点必须在 initDb() **之前**，且窗口仍是
 *     `show:false` + `ready-to-show` + 有超时兜底（兜底存在＝加载异常时不会「进程
 *     驻留但没界面」）。
 *  B. 延迟批边界：设备识别（initRegistryHost）与开庭提醒（startHearingReminder）
 *     必须在延迟批内（不在 whenReady 同步段）；托盘**不得**延迟（窗口 close 的
 *     「隐藏到托盘」语义依赖它已存在）。
 *  C. 假故障防线：所有按 canonical id 分流的 device:* / callAudio:setDeviceEnabled
 *     通道都必须 await whenDeferredServicesReady()——漏一处，registry 未就绪时
 *     会把 canonical id 当 legacy 裸 serial，或把内部错误当真实故障弹给用户。
 *
 * 为什么用源码守卫而不是启动 electron：main.js 依赖 electron 主进程与真实窗口，
 * 在 vitest 里无法启动；次序本身是**代码拓扑属性**，静态断言更精确（同仓先例：
 * test/ipcGuards.test.ts、test/callAudioSpliceDisplay.test.ts readSrc 守卫）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const main = readSrc('src/main.js');

/** whenReady 回调体（从 `app.whenReady().then(` 到 `}).catch((err) => {`） */
function whenReadyBody(): string {
  const start = main.indexOf('app.whenReady().then(');
  expect(start, 'main.js 应存在 app.whenReady().then(').toBeGreaterThan(-1);
  const end = main.indexOf('}).catch((err) => {', start);
  expect(end, 'whenReady 回调应有 .catch 兜底').toBeGreaterThan(start);
  return main.slice(start, end);
}

/** scheduleDeferredServices 函数体 */
function deferredBody(): string {
  const start = main.indexOf('function scheduleDeferredServices()');
  expect(start, '应存在 scheduleDeferredServices').toBeGreaterThan(-1);
  const end = main.indexOf('function whenDeferredServicesReady()', start);
  expect(end).toBeGreaterThan(start);
  return main.slice(start, end);
}

describe('A. 窗口先出（任务 F / QW-5）', () => {
  it('createWindow() 调用点先于 initDb()', () => {
    const body = whenReadyBody();
    const win = body.indexOf('createWindow();');
    const db = body.indexOf('initDb();');
    expect(win, 'whenReady 内应有 createWindow() 调用').toBeGreaterThan(-1);
    expect(db, 'whenReady 内应有 initDb() 调用').toBeGreaterThan(-1);
    expect(win, '窗口必须先创建（渲染进程立刻开始加载 bundle，与 initDb 并行）').toBeLessThan(db);
  });

  it('窗口 show:false + ready-to-show 显示 + 超时兜底（加载异常也要出窗）', () => {
    expect(main).toMatch(/show:\s*false/);
    expect(main).toContain("mainWindow.once('ready-to-show'");
    // 兜底必须是 setTimeout + isVisible 判定（不能只靠 ready-to-show）
    expect(main).toMatch(/setTimeout\(\(\) => \{\s*\n\s*if \(mainWindow && !mainWindow\.isVisible\(\)\) mainWindow\.show\(\);/);
  });

  it('兜底超时 ≥ 1000ms（过早触发会把「隐藏等首帧」退化成显示纯底色）', () => {
    const m = /if \(mainWindow && !mainWindow\.isVisible\(\)\) mainWindow\.show\(\);\s*\n\s*\}, (\d+)\);/.exec(
      main,
    );
    expect(m, '应能以「isVisible 兜底 + 紧随的超时毫秒」形态解析').not.toBeNull();
    expect(Number(m![1])).toBeGreaterThanOrEqual(1000);
  });
});

describe('B. 延迟批边界（非关键服务不进首屏路径）', () => {
  it('设备识别与开庭提醒在延迟批内，不在 whenReady 同步段', () => {
    const ready = whenReadyBody();
    const deferred = deferredBody();
    for (const call of ['initRegistryHost(', 'startHearingReminder()']) {
      expect(deferred, `${call} 应在 scheduleDeferredServices 内`).toContain(call);
      expect(ready, `${call} 不应留在 whenReady 同步段`).not.toContain(call);
    }
  });

  it('托盘**不延迟**：close 事件的「隐藏到托盘」语义依赖 tray 已存在', () => {
    const ready = whenReadyBody();
    expect(ready, 'createTray() 必须在 whenReady 同步段').toContain('createTray();');
    expect(deferredBody(), 'createTray() 不得进延迟批').not.toContain('createTray();');
    // 语义前提本身也钉住：close 分支按 `if (tray)` 决定是否 preventDefault
    expect(main).toMatch(/mainWindow\.on\('close', \(e\) => \{\s*\n\s*if \(tray\) \{/);
  });

  it('延迟批整体被 before-quit 取消并放行等待方（退出时不新生 adb 子进程 / 不悬挂 Promise）', () => {
    const quit = main.slice(main.indexOf("app.on('before-quit'"));
    expect(quit).toContain('clearTimeout(deferredServicesTimer)');
    expect(quit).toMatch(/for \(const resolve of deferredServicesWaiters\.splice\(0\)\) resolve\(\);/);
  });

  it('延迟批每项独立 try/catch（单点失败不得吞掉其余，也不得阻断已可见窗口）', () => {
    const deferred = deferredBody();
    expect(deferred).toContain('设备识别服务初始化失败');
    expect(deferred).toContain('开庭提醒启动失败');
  });
});

describe('C. 假故障防线：按 canonical 分流的通道都等延迟批就绪', () => {
  /** 从 `ipcMain.handle('<channel>'` 到下一个 `ipcMain.handle(` 之间的注册体 */
  function handlerBody(channel: string): string {
    const start = main.indexOf(`ipcMain.handle('${channel}'`);
    expect(start, `应存在 ${channel} handler`).toBeGreaterThan(-1);
    const next = main.indexOf('ipcMain.handle(', start + 1);
    return main.slice(start, next > -1 ? next : main.length);
  }

  const channels = [
    'device:list',
    'device:refresh',
    'device:adbStatus',
    'device:adbRescan',
    'device:setRoutePreference',
    'device:monitorStart',
    'device:monitorStop',
    'device:syncStart',
    'device:syncCancel',
    'callAudio:setDeviceEnabled',
  ];

  for (const ch of channels) {
    it(`${ch} 先 await whenDeferredServicesReady()`, () => {
      expect(handlerBody(ch)).toContain('await whenDeferredServicesReady()');
    });
  }

  it('转发器复用同一实现（延迟批不得用 undefined 覆盖 createWindow 装的 emit）', () => {
    // initRegistryHost 的第一参必须是共享转发器；传 undefined 会把 emit 清成 null
    expect(main).toContain('initRegistryHost(sendToRenderer,');
    expect(main).not.toContain('initRegistryHost(undefined,');
    expect(main).toContain('bindRendererEmitter(sendToRenderer);');
  });
});
