const { FusesPlugin } = require('@electron-forge/plugin-fuses');
const { FuseV1Options, FuseVersion } = require('@electron/fuses');

module.exports = {
  packagerConfig: {
    asar: false,
    icon: './app-icon',
    extraResource: ['./app-icon.ico', './resources/scrcpy'],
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
      //    mupdf 为 AGPL-3.0-or-later，其 LICENSE 文本与源码获取方式必须随 exe 分发；
      //    其余为 MIT/Apache-2.0。详见 docs/评审与修复记录-文书卷宗.md 第三节。
      const noticesDir = path.join(appDir, 'resources', 'app', 'THIRD-PARTY-NOTICES');
      fs.ensureDirSync(noticesDir);
      const licenses = [
        ['mupdf', 'mupdf (WASM) — AGPL-3.0-or-later'],
        ['pdf-lib', 'pdf-lib — MIT'],
        ['docx', 'docx — MIT'],
        ['better-sqlite3-multiple-ciphers', 'better-sqlite3-multiple-ciphers — MIT'],
      ];
      const indexLines = ['# 第三方组件与许可证', '', '本程序为纯本地单机应用，不外发任何用户数据。随包分发的第三方组件：', ''];
      for (const [mod, title] of licenses) {
        const src = path.join(__dirname, 'node_modules', mod, 'LICENSE');
        if (fs.existsSync(src)) {
          fs.copySync(src, path.join(noticesDir, mod + '.LICENSE.txt'));
          indexLines.push(`- **${title}** — 许可证全文见 \`${mod}.LICENSE.txt\``);
        } else {
          indexLines.push(`- **${title}** —（未在本机 node_modules 中找到 LICENSE 文件）`);
        }
      }
      indexLines.push('', 'mupdf 为 AGPL-3.0 双许可组件：如以 AGPL 分发不能接受，需改用 pdfjs-dist(Apache-2.0) 渲染方案或购买 Artifex 商业许可。');
      fs.writeFileSync(path.join(noticesDir, 'README.md'), indexLines.join('\n'), 'utf8');
      console.log('[postPackage] Wrote THIRD-PARTY-NOTICES');

      // 3. Copy native modules (Vite bundles JS deps but skips node_modules for native modules)
      const nativeModules = ['better-sqlite3-multiple-ciphers', 'node-addon-api', 'bindings', 'file-uri-to-path', 'mupdf'];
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
