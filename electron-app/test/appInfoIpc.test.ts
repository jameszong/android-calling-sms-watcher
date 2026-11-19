/**
 * app:info IPC 接线守卫（2026-11-19，设置页内部版本显示，Nick 面）。
 *
 * 源码守卫（零运行时副作用：只读源码文本，无网络/无设备/无 DB）：
 *  A. src/appInfo.ts 存在且是 AppInfo / AppInfoEnvelope 类型唯一出处；
 *  B. src/main.js 注册 `ipcMain.handle('app:info'` 且使用 domain:action 命名；
 *  C. src/preload.js 暴露 `appInfo` 桥并指向 'app:info' 通道；
 *  D. src/types.d.ts 声明 appInfo 成员，且类型经 type-only 转发自 src/appInfo.ts
 *     （同 _HelperApkInfo / _DeviceCapabilities 先例：不手抄字段，防漂移）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const srcExists = (rel: string) => fs.existsSync(path.join(ROOT, rel));

describe('app:info IPC 接线守卫', () => {
  it('A. src/appInfo.ts 存在并导出 AppInfo 与 AppInfoEnvelope 类型', () => {
    expect(srcExists('src/appInfo.ts'), '缺少 src/appInfo.ts（AppInfo/AppInfoEnvelope 类型唯一出处）').toBe(true);
    const src = readSrc('src/appInfo.ts');
    expect(src).toMatch(/export\s+interface\s+AppInfo\b/);
    expect(src).toMatch(/export\s+type\s+AppInfoEnvelope\b/);
  });

  it('B. main.js 注册 app:info 通道（domain:action 命名）', () => {
    const main = readSrc('src/main.js');
    expect(main).toContain("ipcMain.handle('app:info'");
    // 版本字段必须来自 app.getVersion()（打包态 = package.json 版本）
    expect(main).toMatch(/app\.getVersion\(\)/);
  });

  it('C. preload.js 暴露 appInfo 桥指向 app:info 通道', () => {
    const preload = readSrc('src/preload.js');
    expect(preload).toMatch(/\bappInfo\s*[:(]/);
    expect(preload).toMatch(/appInfo[^;]*ipcRenderer\.invoke\('app:info'\)/);
  });

  it('D. types.d.ts 声明 appInfo 且 type-only 转发自 src/appInfo.ts', () => {
    const types = readSrc('src/types.d.ts');
    // type-only 转发钉：从 './appInfo' import type
    expect(types).toMatch(/import\s+type\s*\{[^}]*\bAppInfo(Envelope)?\b[^}]*\}\s*from\s*'\.\/appInfo'/);
    // 成员声明钉
    expect(types).toMatch(/\bappInfo\s*:/);
  });
});
