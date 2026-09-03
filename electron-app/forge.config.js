const { FusesPlugin } = require('@electron-forge/plugin-fuses');
const { FuseV1Options, FuseVersion } = require('@electron/fuses');

module.exports = {
  packagerConfig: {
    asar: false,
    icon: './app-icon',
    extraResource: ['./app-icon.ico'],
  },
  rebuildConfig: {
    force: true,
  },
  makers: [
    { name: '@electron-forge/maker-squirrel', config: {} },
    { name: '@electron-forge/maker-zip', platforms: ['darwin'] },
    { name: '@electron-forge/maker-deb', config: {} },
    { name: '@electron-forge/maker-rpm', config: {} },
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

      // 2. Copy native modules (Vite bundles JS deps but skips node_modules for native modules)
      const nativeModules = ['better-sqlite3-multiple-ciphers', 'node-addon-api', 'bindings', 'file-uri-to-path'];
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
