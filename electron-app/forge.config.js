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

      // Rebuild native modules using @electron/rebuild (more robust than raw node-gyp)
      try {
        const { rebuild } = require('@electron/rebuild');
        console.log('[prePackage] Rebuilding native modules for Electron...');
        await rebuild({
          buildPath: __dirname,
          electronVersion,
          arch,
          force: true,
        });
        const bin = path.join(__dirname, 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node');
        console.log('[prePackage] OK (' + (fs.existsSync(bin) ? fs.statSync(bin).size + ' bytes' : 'not found') + ')');
      } catch (err) {
        console.error('[prePackage] Native module rebuild FAILED:');
        console.error(err && (err.stderr || err.message || err));
        process.exit(1);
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

      // 2. Copy native modules (Vite bundles JS deps but skips node_modules for native modules)
      const nativeModules = ['better-sqlite3', 'bindings', 'file-uri-to-path'];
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
