const { FusesPlugin } = require('@electron-forge/plugin-fuses');
const { FuseV1Options, FuseVersion } = require('@electron/fuses');

// 打包守卫纯函数（T3）：与 test/packageGuards.test.ts 共用同一份规则。
// .ts 直接 require 依赖 Node ≥ 23.6 的原生类型擦除（本机 v24 已验证）。
let packageGuards;
try {
  packageGuards = require('./build/packageGuards.ts');
} catch (e) {
  throw new Error(
    '[forge.config] 加载 build/packageGuards.ts 失败：打包守卫要求 Node.js >= 23.6（原生 require TS 能力）。当前 ' +
      process.version + '。错误：' + e.message,
    { cause: e }
  );
}

/** 递归列出目录内全部文件的相对路径（'/' 分隔）；目录不存在返回 [] */
function listFilesRecursive(dir, base) {
  const fs = require('fs-extra');
  const path = require('path');
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      out.push(...listFilesRecursive(abs, base));
    } else {
      out.push(path.relative(base, abs).split(path.sep).join('/'));
    }
  }
  return out;
}

/** 用 PowerShell 查询 Win32_Process 的 ProcessId/Name/ExecutablePath（≤10s 超时；失败返回 null，由调用方 warn 跳过） */
function queryWin32Processes() {
  const { execFileSync } = require('node:child_process');
  const script =
    "$ErrorActionPreference='SilentlyContinue';" +
    " Get-CimInstance Win32_Process" +
    " | Where-Object { $_.ExecutablePath }" +
    " | Select-Object ProcessId,Name,ExecutablePath" +
    " | ConvertTo-Json -Compress";
  try {
    const stdout = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout: 10000, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024 }
    );
    const text = (stdout || '').trim();
    if (!text) return [];
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch (e) {
    console.warn('[prePackage] WARN: 进程占用查询失败（' + e.message + '），按 warn 跳过检查（宁漏报勿卡死）。');
    return null;
  }
}

module.exports = {
  packagerConfig: {
    asar: false,
    icon: './app-icon',
    extraResource: ['./app-icon.ico', './resources/scrcpy', './resources/platform-tools'],
  },
  rebuildConfig: {
    force: true,
  },
  makers: [
    // 产品定位为单机本地化工具：只出绿色版（免安装的 win32-x64 目录 + zip 压缩包），
    // 不再生成 Squirrel 安装器（会写注册表/开始菜单/自动更新，与"数据自持、不留痕"相左）。
    { name: '@electron-forge/maker-zip', platforms: ['win32', 'darwin'] },
  ],
  hooks: {
    prePackage: async (forgeConfig, platform, arch) => {
      const fs = require('fs-extra');
      const path = require('path');
      const electronVersion = JSON.parse(
        fs.readFileSync(path.join(__dirname, 'node_modules', 'electron', 'package.json'))
      ).version;
      console.log('[prePackage] Electron ' + electronVersion);

      // better-sqlite3-multiple-ciphers v13 ships NAPI (Node-API) prebuilds in
      // prebuilds/<platform>-<arch>.node. Node-API is ABI-stable, so the same
      // binary loads under system Node AND Electron — no node-gyp rebuild needed.
      // This sidesteps the historical sqlite packaging pitfall (NODE_MODULE_VERSION
      // mismatch when @electron/rebuild fell back to system Node ABI).
      // Verified in Electron 42 (modules=146, napi=10): prebuild loads OK.
      const prebuild = path.join(__dirname, 'node_modules', 'better-sqlite3-multiple-ciphers', 'prebuilds', `${platform}-${arch}.node`);
      if (!fs.existsSync(prebuild)) {
        console.error('[prePackage] NAPI prebuild not found: ' + prebuild);
        console.error('[prePackage] Run "npm ci" first. If the prebuild is really missing, rebuild inside node_modules/better-sqlite3-multiple-ciphers with: node ../../@electron/node-gyp/bin/node-gyp.js rebuild --target=' + electronVersion + ' --arch=' + arch + ' --dist-url=https://electronjs.org/headers --msvs_version=2022');
        process.exit(1);
      }
      console.log('[prePackage] better-sqlite3-multiple-ciphers NAPI prebuild OK (' + fs.statSync(prebuild).size + ' bytes)');

      // 守卫 a（坑5）：resources/scrcpy/ 禁含 adb.exe/AdbWinApi.dll/AdbWinUsbApi.dll，
      // 命中即中断打包（错误信息列命中文件并指向交接文档）。
      const scrcpyDir = path.join(__dirname, 'resources', 'scrcpy');
      const scrcpyFiles = fs.existsSync(scrcpyDir) ? listFilesRecursive(scrcpyDir, scrcpyDir) : [];
      packageGuards.assertNoForbiddenScrcpyFiles(scrcpyFiles);
      console.log('[prePackage] resources/scrcpy adb 文件守卫通过（扫描 ' + scrcpyFiles.length + ' 个文件）');

      // 守卫 b（EBUSY 真锁源）：out/ 或 resources/scrcpy/ 下有正在运行的映像进程即中断打包。
      // 仅 win32 有意义；查询失败按 warn 跳过（见 queryWin32Processes）。规则在 build/packageGuards.ts（可单测）。
      if (platform === 'win32') {
        const lockPrefixes = [path.join(__dirname, 'out'), path.join(__dirname, 'resources', 'scrcpy')];
        const processes = queryWin32Processes();
        const verdict = packageGuards.evaluateOccupancy(platform, processes, lockPrefixes);
        if (verdict.action === 'locked') {
          throw new Error(packageGuards.buildOccupancyErrorMessage(verdict.hits, lockPrefixes));
        }
        if (verdict.action === 'ok') {
          console.log('[prePackage] out/ 与 resources/scrcpy/ 占用检查通过（' + processes.length + ' 个带映像路径的进程）');
        }
      } else {
        console.warn('[prePackage] 非 win32 平台（' + platform + '），跳过进程占用检查');
      }
    },

    postPackage: async (packageResult) => {
      const fs = require('fs-extra');
      const path = require('path');

      // Find the output app directory
      const outDir = path.join(__dirname, 'out');
      let appDir = null;
      if (packageResult.outputPaths && packageResult.outputPaths.length > 0) {
        appDir = packageResult.outputPaths[0];
      } else if (fs.existsSync(outDir)) {
        const entries = fs.readdirSync(outDir, { withFileTypes: true });
        for (const e of entries) {
          if (e.isDirectory() && e.name.includes('win32')) {
            appDir = path.join(outDir, e.name);
            break;
          }
        }
      }
      if (!appDir) { console.log('[postPackage] No output app dir found'); return; }

      // 1. Copy renderer files
      const rendererSource = path.join(__dirname, 'dist');
      if (fs.existsSync(rendererSource)) {
        const rendererDest = path.join(appDir, 'resources', 'app', 'renderer', 'main_window');
        fs.ensureDirSync(rendererDest);
        fs.copySync(rendererSource, rendererDest, { overwrite: true });
        console.log('[postPackage] Copied renderer to: ' + rendererDest);
      }

      // 2. 第三方许可证声明（合规必须随包分发）
      //    D13-1（2026-10-21）：mupdf (AGPL) 已替换为 pdfjs-dist (Apache-2.0) + @napi-rs/canvas (MIT)，
      //    消除许可证冲突。
      const noticesDir = path.join(appDir, 'resources', 'app', 'THIRD-PARTY-NOTICES');
      fs.ensureDirSync(noticesDir);
      const licenses = [
        ['pdfjs-dist', 'pdfjs-dist — Apache-2.0'],
        ['@napi-rs/canvas', '@napi-rs/canvas — MIT'],
        ['pdf-lib', 'pdf-lib — MIT'],
        ['docx', 'docx — MIT'],
        ['better-sqlite3-multiple-ciphers', 'better-sqlite3-multiple-ciphers — MIT'],
      ];
      const indexLines = ['# 第三方组件与许可证', '', '本程序为纯本地单机应用，不外发任何用户数据。随包分发的第三方组件：', ''];
      for (const [mod, title] of licenses) {
        const src = path.join(__dirname, 'node_modules', mod, 'LICENSE');
        if (fs.existsSync(src)) {
          const safeName = mod.replace(/^@/, '').replace(/\//, '-');
          fs.copySync(src, path.join(noticesDir, safeName + '.LICENSE.txt'));
          indexLines.push(`- **${title}** — 许可证全文见 \`${safeName}.LICENSE.txt\``);
        } else {
          indexLines.push(`- **${title}** —（未在本机 node_modules 中找到 LICENSE 文件）`);
        }
      }
      fs.writeFileSync(path.join(noticesDir, 'README.md'), indexLines.join('\n'), 'utf8');
      console.log('[postPackage] Wrote THIRD-PARTY-NOTICES');

      // 3. Copy native modules (Vite bundles JS deps but skips node_modules for native modules)
      // bindings/file-uri-to-path 已于 2026-09-16 移除：better-sqlite3-multiple-ciphers
      // 的 binding.js 直接相对路径 require prebuilds/<target>.node，不走 bindings 加载器；
      // 两者已非顶层依赖，保留在清单里只会每次打包打 WARN 噪音。
      // D13-1（2026-10-21）：mupdf 替换为 pdfjs-dist + @napi-rs/canvas
      const nativeModules = ['better-sqlite3-multiple-ciphers', 'node-addon-api', '@napi-rs/canvas', 'pdfjs-dist'];
      const nodeModulesDest = path.join(appDir, 'resources', 'app', 'node_modules');
      fs.ensureDirSync(nodeModulesDest);
      for (const mod of nativeModules) {
        const src = path.join(__dirname, 'node_modules', mod);
        const dest = path.join(nodeModulesDest, mod);
        if (fs.existsSync(src)) {
          fs.copySync(src, dest, { overwrite: true });
          console.log('[postPackage] Copied native module: ' + mod);
        } else {
          console.warn('[postPackage] WARN: module not found: ' + mod);
        }
      }
    },
  },
  plugins: [
    {
      name: '@electron-forge/plugin-vite',
      config: {
        build: [
          { entry: 'src/main.js', config: 'vite.main.config.mjs', target: 'main' },
          { entry: 'src/preload.js', config: 'vite.preload.config.mjs', target: 'preload' },
        ],
        renderer: [
          { name: 'main_window', config: 'vite.config.mjs' },
        ],
      },
    },
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: false,
      [FuseV1Options.OnlyLoadAppFromAsar]: false,
    }),
  ],
};
