/**
 * EC20 独立窗口 + 启动判定守卫（2026-11-25）。
 *
 * 用户要求：主窗口不再常驻 EC20 第三栏，只留可拖拽浮层图标；点击打开独立 EC20
 * 窗口。窗口必须单例、可关闭且不影响主窗口/图标；应用退出或主窗口销毁时一并关闭。
 * 设备管理停用全部 EC20 后，应用重启不得再启动串口服务（纯判定见 bootPolicy.ts）。
 *
 * 本文件零运行时副作用：纯函数直接测；窗口/IPC 只有 Electron 主进程里才存在，
 * 按仓内先例用源码守卫钉住（不起 BrowserWindow、不碰串口/生产库/ADB）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decideEc20ServiceBoot } from '../../src/ec20/bootPolicy';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/* ============================== 纯函数：启动判定 ============================== */

describe('EC20 启动判定（全部停用则不起服务）', () => {
  it('无设备行（从未连接过）→ 正常发现', () => {
    expect(decideEc20ServiceBoot([])).toEqual({ start: true, reason: 'no-devices' });
  });

  it('全部已停用 → 不启动串口服务', () => {
    expect(decideEc20ServiceBoot([{ enabled: 0 }, { enabled: 0 }])).toEqual({
      start: false,
      reason: 'all-disabled',
    });
  });

  it('任一台启用 → 启动', () => {
    expect(decideEc20ServiceBoot([{ enabled: 0 }, { enabled: 1 }])).toEqual({
      start: true,
      reason: 'enabled-devices',
    });
  });
});

/* ============================== 源码守卫：独立窗口 ============================== */

function functionBlock(main: string, name: string, nextName: string): string {
  const start = main.indexOf(`function ${name}(`);
  expect(start, `缺少 ${name}`).toBeGreaterThanOrEqual(0);
  const end = main.indexOf(`function ${nextName}(`, start);
  expect(end, `缺少 ${nextName}`).toBeGreaterThan(start);
  return main.slice(start, end);
}

function handlerBlock(main: string, channel: string): string {
  const start = main.indexOf(`ipcMain.handle('${channel}'`);
  expect(start, `缺少 ipcMain.handle('${channel}')`).toBeGreaterThanOrEqual(0);
  const next = main.indexOf('ipcMain.handle(', start + 1);
  return main.slice(start, next > -1 ? next : main.length);
}

describe('EC20 独立 BrowserWindow（单例、同 preload、query 标记）', () => {
  const main = readSrc('src/main.js');
  const openBlock = functionBlock(main, 'openEc20Window', 'closeEc20Window');
  const closeBlock = functionBlock(main, 'closeEc20Window', 'startEc20Service');

  it('模块级单例 ref；已存在则 restore/show/focus 而不是再造一个', () => {
    expect(main).toMatch(/let\s+ec20Window\s*=\s*null/);
    expect(openBlock).toMatch(/if\s*\(ec20Window\s*&&\s*!ec20Window\.isDestroyed\(\)\)/);
    expect(openBlock).toMatch(/\.isMinimized\(\)\s*\)\s*ec20Window\.restore\(\)/);
    expect(openBlock).toMatch(/ec20Window\.show\(\)/);
    expect(openBlock).toMatch(/ec20Window\.focus\(\)/);
  });

  it('窗口尺寸/标题/菜单/隐藏首帧符合要求，且不是主窗口子窗口', () => {
    expect(openBlock).toMatch(/new BrowserWindow\(\{/);
    expect(openBlock).toMatch(/width:\s*380/);
    expect(openBlock).toMatch(/height:\s*720/);
    expect(openBlock).toMatch(/minWidth:\s*340/);
    expect(openBlock).toMatch(/minHeight:\s*500/);
    expect(openBlock).toMatch(/title:\s*'EC20'/);
    expect(openBlock).toMatch(/autoHideMenuBar:\s*true/);
    expect(openBlock).toMatch(/show:\s*false/);
    // 不是子窗口：parent 会让主窗口被一起拖动/最小化
    expect(openBlock).not.toMatch(/\bparent\s*:/);
  });

  it('复用主窗口同一 preload 与安全 webPreferences；ready-to-show 再显示', () => {
    expect(openBlock).toContain("preload: path.join(__dirname, 'preload.js')");
    expect(openBlock).toMatch(/contextIsolation:\s*true/);
    expect(openBlock).toMatch(/nodeIntegration:\s*false/);
    expect(openBlock).toContain("ready-to-show");
  });

  it('dev URL 追加 ec20Window=1；打包态 loadFile 同一 renderer 并带 query', () => {
    expect(openBlock).toContain('ec20Window=1');
    expect(openBlock).toContain("path.join(__dirname, '../../renderer/main_window/index.html')");
    expect(openBlock).toMatch(/query:\s*\{\s*ec20Window:\s*'1'\s*\}/);
  });

  it('closed 置空 ref；closeEc20Window 幂等且只关自己', () => {
    expect(openBlock).toMatch(/win\.on\('closed',\s*\(\)\s*=>\s*\{[\s\S]*?ec20Window\s*=\s*null/);
    expect(closeBlock).toMatch(/ec20Window\s*=\s*null/);
    expect(closeBlock).toMatch(/win\.close\(\)/);
  });

  it('主窗口 closed / 应用 before-quit 都关闭 EC20 窗口', () => {
    const closedAt = main.indexOf("mainWindow.on('closed'");
    expect(closedAt).toBeGreaterThanOrEqual(0);
    const closedEnd = main.indexOf('});', closedAt);
    expect(main.slice(closedAt, closedEnd)).toContain('closeEc20Window()');

    const quitAt = main.indexOf("app.on('before-quit'");
    expect(quitAt).toBeGreaterThanOrEqual(0);
    const quitEnd = main.indexOf('// ⑤ parity 收口', quitAt);
    expect(quitEnd).toBeGreaterThan(quitAt);
    expect(main.slice(quitAt, quitEnd)).toContain('closeEc20Window()');
  });
});

describe('EC20 独立窗口 ready-to-show 兜底（3s 有界 + 清理）', () => {
  const main = readSrc('src/main.js');
  const openBlock = functionBlock(main, 'openEc20Window', 'closeEc20Window');

  it('用有界兜底 helper（3000ms 常量），到点仅未销毁且仍隐藏时 show/focus', () => {
    expect(main).toMatch(
      /import\s*\{[^}]*armEc20WindowShowFallback[^}]*\}\s*from\s*'\.\/ec20\/windowFallback'/,
    );
    expect(openBlock).toContain('armEc20WindowShowFallback(win)');

    const helper = readSrc('src/ec20/windowFallback.ts');
    expect(helper).toContain('EC20_WINDOW_SHOW_FALLBACK_MS = 3000');
    expect(helper).toMatch(/if\s*\(\s*win\.isDestroyed\(\)\s*\|\|\s*win\.isVisible\(\)\s*\)\s*return;/);
    expect(helper).toMatch(/win\.show\(\)/);
    expect(helper).toMatch(/win\.focus\(\)/);
  });

  it('ready-to-show 与 closed 都取消兜底计时器（关闭后不得被拉起来）', () => {
    const readyAt = openBlock.indexOf("win.once('ready-to-show'");
    expect(readyAt).toBeGreaterThanOrEqual(0);
    const readyEnd = openBlock.indexOf('});', readyAt);
    expect(readyEnd).toBeGreaterThan(readyAt);
    expect(openBlock.slice(readyAt, readyEnd)).toContain('cancelShowFallback()');

    const closedAt = openBlock.indexOf("win.on('closed'");
    expect(closedAt).toBeGreaterThanOrEqual(0);
    const closedEnd = openBlock.indexOf('});', closedAt);
    expect(closedEnd).toBeGreaterThan(closedAt);
    expect(openBlock.slice(closedAt, closedEnd)).toContain('cancelShowFallback()');
    expect(openBlock.slice(closedAt, closedEnd)).toContain('ec20Window = null');
  });

  it('应用退出闩打开后不再创建新窗口', () => {
    expect(openBlock).toMatch(/if\s*\(quitCleanupDone\)\s*\{\s*return\s*\{\s*ok:\s*false/);
  });

  it('主窗口既有 3s 兜底保持原样（本波不改变主窗口行为）', () => {
    expect(main).toMatch(
      /setTimeout\(\(\)\s*=>\s*\{\s*if\s*\(mainWindow\s*&&\s*!mainWindow\.isVisible\(\)\)\s*mainWindow\.show\(\);\s*\}\s*,\s*3000\);/,
    );
  });
});

describe('ec20:openWindow / ec20:closeWindow IPC', () => {
  const main = readSrc('src/main.js');

  it('两个通道都注册、委派 helper、try/catch 回 {ok:false,error}（永不 reject）', () => {
    const open = handlerBlock(main, 'ec20:openWindow');
    const close = handlerBlock(main, 'ec20:closeWindow');
    expect(open).toContain('openEc20Window()');
    expect(close).toContain('closeEc20Window()');
    for (const block of [open, close]) {
      expect(block).toMatch(/try\s*\{/);
      expect(block).toMatch(/catch\s*\(/);
      expect(block).toMatch(/\{\s*ok:\s*false,\s*error:/);
    }
  });

  it('preload 暴露两个桥并指向对应通道', () => {
    const preload = readSrc('src/preload.js');
    expect(preload).toMatch(
      /ec20OpenWindow\s*:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('ec20:openWindow'\)/,
    );
    expect(preload).toMatch(
      /ec20CloseWindow\s*:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('ec20:closeWindow'\)/,
    );
  });

  it('types.d.ts 声明两个成员且 type-only 转发自 enableControl.ts', () => {
    const types = readSrc('src/types.d.ts');
    expect(types).toMatch(/from\s*'\.\/ec20\/enableControl'/);
    expect(types).toMatch(
      /ec20OpenWindow\s*:\s*\(\)\s*=>\s*Promise<_Ec20WindowResult>/,
    );
    expect(types).toMatch(
      /ec20CloseWindow\s*:\s*\(\)\s*=>\s*Promise<_Ec20WindowResult>/,
    );
  });
});

describe('启动判定接入 startEc20Service', () => {
  const main = readSrc('src/main.js');

  it('startEc20Service 先读设备停用状态，全部停用直接返回', () => {
    const boot = functionBlock(main, 'ec20BootDecision', 'startEc20Service');
    const start = functionBlock(main, 'startEc20Service', 'stopEc20Service');
    expect(boot).toContain('decideEc20ServiceBoot(');
    expect(boot).toContain('listEc20Devices(');
    expect(start).toContain('ec20BootDecision()');
    expect(start).toMatch(/if\s*\(!decision\.start\)/);
  });

  it('读库失败 fail-open（EC20 不因设备表读取异常而消失）', () => {
    const boot = functionBlock(main, 'ec20BootDecision', 'startEc20Service');
    expect(boot).toMatch(/try\s*\{/);
    expect(boot).toMatch(/catch\s*\(/);
    expect(boot).toMatch(/start:\s*true/);
  });
});

/* ============================== 边界：无 ADB / 无外部运行时 ============================== */

describe('EC20 窗口/启动判定不引入 ADB 或外部运行时', () => {
  it('bootPolicy.ts 零 runtime import，且不出现 adb/转发代理', () => {
    const src = readSrc('src/ec20/bootPolicy.ts');
    const imports = [...src.matchAll(/(?:from\s+|require\()\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const target of imports) {
      expect(target, `bootPolicy.ts 不得 import ${target}`).not.toMatch(
        /(^|\/)(adb|deviceMonitor|syncManager|child_process|database)(\.js|\.ts|\/|$)/,
      );
    }
    expect(src).not.toContain('lcm.npaicu.cn');
  });
});