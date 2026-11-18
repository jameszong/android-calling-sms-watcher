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

/**
 * 取 Vite 主进程 external 清单的**唯一出处**（vite.main.config.mjs）。
 * 不在此处手抄第二份：守卫若自带一份清单，改了一处忘另一处就变成假绿。
 * external 出现非字符串项（生成式配置）时直接抛错——守卫无法推理，宁停不猜。
 */
async function loadExternalModules() {
  const path = require('path');
  const { pathToFileURL } = require('node:url');
  const configUrl = pathToFileURL(path.join(__dirname, 'vite.main.config.mjs')).href;
  const mod = await import(configUrl);
  const external = mod && mod.default && mod.default.build && mod.default.build.rollupOptions
    ? mod.default.build.rollupOptions.external
    : undefined;
  if (!Array.isArray(external) || external.length === 0) {
    throw new Error('[forge.config] 无法从 vite.main.config.mjs 读出 external 数组，nativeModules 守卫拒绝继续。');
  }
  const nonString = external.filter((x) => typeof x !== 'string');
  if (nonString.length > 0) {
    throw new Error('[forge.config] vite.main.config.mjs 的 external 含非字符串项，守卫无法推理，请保持字符串清单。');
  }
  return external;
}

/** 模块目录内是否存在原生二进制（只看目录本身与一级子目录如 prebuilds/，够用且绝不深扫） */
function moduleHasOwnNativeBinary(modDir) {
  const fs = require('fs-extra');
  const path = require('path');
  const hasNode = (dir) => {
    try {
      return fs.readdirSync(dir).some((n) => n.toLowerCase().endsWith('.node'));
    } catch {
      return false;
    }
  };
  if (hasNode(modDir)) return true;
  let entries = [];
  try {
    entries = fs.readdirSync(modDir, { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.some((e) => e.isDirectory() && hasNode(path.join(modDir, e.name)));
}

/**
 * 读各 external 模块的 package.json 元数据（optionalDependencies 键集合），供纯函数守卫计算。
 * 读不到 package.json 一律**抛错**（fail-closed）：模块没装好时，守卫会因「无 optional 依赖」
 * 而算出零平台包并静默放过，产出缺二进制的绿色版 —— 这正是本卡要堵的假绿形态。
 */
function readExternalModuleMeta(externalModules) {
  const fs = require('fs-extra');
  const path = require('path');
  return externalModules.map((name) => {
    const modDir = path.join(__dirname, 'node_modules', name);
    const pkgPath = path.join(modDir, 'package.json');
    if (!fs.existsSync(pkgPath)) {
      throw new Error(
        '[postPackage] 打包被拒绝：external 模块 ' + name + ' 未安装（找不到 ' + pkgPath + '）。' +
          '请先在主仓 worktree 跑 npm ci 并同步 node_modules；守卫无法在缺元数据时判断平台子包，宁停不猜。'
      );
    }
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const optionalDependencies = Object.keys(pkg.optionalDependencies || {});
    return { module: name, optionalDependencies, hasOwnNativeBinary: moduleHasOwnNativeBinary(modDir) };
  });
}

/** 当前打包目标（postPackage 回传的 platform/arch；缺失时从产物目录名 win32-x64 兜底解析） */
function resolveTargetEnv(packageResult, appDir) {
  const target = packageResult || {};
  if (target.platform && target.arch) return { platform: String(target.platform), arch: String(target.arch) };
  const base = appDir ? require('path').basename(appDir) : '';
  const m = /-([a-z0-9]+)-([a-z0-9]+)$/i.exec(base);
  if (m) return { platform: m[1], arch: m[2] };
  return { platform: process.platform, arch: process.arch };
}

module.exports = {
  packagerConfig: {
    asar: false,
    icon: './app-icon',
    // B5（2026-11-13）：resources/helper（只读辅助 APK，helper-apk/build.ps1 产物）
    // 随包到 <安装根>/resources/helper/，src/helper/helperInstaller.ts 打包态候选即此。
    // H2（2026-11-19）：'./helper-apk' 全量源码（Java/manifest/README/build.ps1/keystore）
    // 一并随包到 resources/helper-apk/（重建面；build/ 中间产物由 prePackage fail-closed 拦截）。
    extraResource: ['./app-icon.ico', './resources/scrcpy', './resources/platform-tools', './resources/helper', './helper-apk'],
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

      // 守卫 d（H2，2026-11-19）：helper 随包资产完备 + build/ 中间产物拦截（fail-closed）。
      // ① helper-apk/build/ 存在即停打包：extraResource 整目录复制会把 aapt2/d8 中间产物
      //    与未签名 APK 带进发布包（.gitignore 只挡 git、不挡 packager）。
      // ② 源码关键文件 + APK 本体缺一即停：extraResource 声明不等于内容在仓，
      //    packager 不会替你查 ExportProvider.java 是否被误删。
      const helperDir = path.join(__dirname, 'helper-apk');
      const helperFiles = fs.existsSync(helperDir) ? listFilesRecursive(helperDir, helperDir) : [];
      const helperBuildHits = packageGuards.findHelperBuildArtifacts(helperFiles);
      if (helperBuildHits.length > 0) {
        throw new Error(packageGuards.buildHelperBuildArtifactsErrorMessage(helperBuildHits));
      }
      const helperApkPath = path.join(__dirname, 'resources', 'helper', 'android-phone-monitor-helper.apk');
      const helperApkBytes = fs.existsSync(helperApkPath) ? fs.statSync(helperApkPath).size : null;
      const missingHelperAssets = packageGuards.findMissingHelperAssets(helperFiles, helperApkBytes);
      if (missingHelperAssets.length > 0) {
        throw new Error(packageGuards.buildHelperAssetsErrorMessage(missingHelperAssets));
      }
      console.log(
        '[prePackage] helper 随包资产守卫通过（helper-apk 源码 ' + helperFiles.length +
          ' 个文件，APK 本体 ' + helperApkBytes + ' 字节）'
      );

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

    // Forge 的 hook 调用约定是 `hooks[name](forgeConfig, ...hookArgs)`（见 @electron-forge/core
    // util/hook.js），所以第二个参数才是 { platform, arch, outputPaths }。
    // 旧签名写成 (packageResult) 实收 forgeConfig ⇒ outputPaths 恒 undefined、一直靠下面 out/
    // 目录扫描兜底工作；2026-10-26 修正（防线需要可靠的 platform/arch）。签名形态由
    // test/packageGuards.test.ts 的源码钉把守（P2-3：回退为单参必须测试红）。
    postPackage: async (forgeConfig, packageResult) => {
      const fs = require('fs-extra');
      const path = require('path');

      // Find the output app directory
      const outDir = path.join(__dirname, 'out');
      let appDir = null;
      if (packageResult && packageResult.outputPaths && packageResult.outputPaths.length > 0) {
        appDir = packageResult.outputPaths[0];
      } else if (fs.existsSync(outDir)) {
        // 兜底（P2-3）：旧写法只保留目录名含 win32 的项 ⇒ 签名退化时 darwin 构建找不到
        // 产物目录、提前 return 却 exit 0（坏包报成功）。选择规则是纯函数、平台无关，可单测。
        const dirNames = fs
          .readdirSync(outDir, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => e.name);
        const picked = packageGuards.selectOutputDirName(dirNames, {
          platform: packageResult && packageResult.platform,
          arch: packageResult && packageResult.arch,
        });
        if (picked) appDir = path.join(outDir, picked);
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
        // 不在 vite external 但随包分发（build/packageGuards.ts 的 NATIVE_MODULES_OUTSIDE_EXTERNAL）
        ['node-addon-api', 'node-addon-api — MIT'],
        // v1.1.0 验收补登（2026-11-18）：前端 bundle / 主进程 bundle 分发但此前漏登的组件。
        // title 的许可证名一律读各包 package.json 的 license 字段，不得手猜。
        ['vue', 'vue — MIT'],
        ['element-plus', 'element-plus — MIT'],
        ['pinia', 'pinia — MIT'],
        ['@vueuse/core', '@vueuse/core — MIT'],
        ['@breezystack/lamejs', '@breezystack/lamejs — LGPL-3.0'],
        ['plist', 'plist — MIT'],
        ['electron-squirrel-startup', 'electron-squirrel-startup — Apache-2.0'],
        ['dayjs', 'dayjs — MIT'],
      ];
      const indexLines = ['# 第三方组件与许可证', '', '本程序为纯本地单机应用，不外发任何用户数据。随包分发的第三方组件：', ''];
      for (const [mod, title] of licenses) {
        // 许可证全文文件名各包不一：4 个组件用 LICENSE，pdf-lib 用 LICENSE.md
        // （2026-10-26 合规修复：旧写法只 existsSync('LICENSE') ⇒ 产物缺 pdf-lib 全文）。
        // 候选顺序与探测规则唯一出处 = build/packageGuards.ts 的 resolveLicenseFile。
        const { file: src } = packageGuards.resolveLicenseFile(
          path.join(__dirname, 'node_modules', mod),
          fs.existsSync,
        );
        if (src) {
          const safeName = mod.replace(/^@/, '').replace(/\//, '-');
          fs.copySync(src, path.join(noticesDir, safeName + '.LICENSE.txt'));
          indexLines.push(`- **${title}** — 许可证全文见 \`${safeName}.LICENSE.txt\``);
        } else {
          indexLines.push(`- **${title}** —（未在本机 node_modules 中找到 LICENSE 文件）`);
        }
      }
      // 平台子包显式说明（P2-3）：`@napi-rs/canvas-win32-x64-msvc` 包内**没有任何 LICENSE 文件**
      // （只有 README.md + sbom.cdx.json），不能进上面的探测循环。James 裁决：不扩
      // LICENSE_FILE_CANDIDATES（加 COPYING/LICENCE/LICENSE-MIT 属猜测性扩张，会引入
      // 「哪个才是正式文本」的新歧义）；改为显式条目 + 指向随包 sbom。
      // 平台名与 targetEnv 的同源形态见下方 nativeModules 推导（本行只写用户可见的说明文字）。
      const platformNotice =
        '- **@napi-rs/canvas-win32-x64-msvc** — 许可证同 `@napi-rs/canvas`（MIT），'
        + '内嵌第三方组件清单见随包 `node_modules/@napi-rs/canvas-win32-x64-msvc/sbom.cdx.json`';
      indexLines.push(platformNotice);
      fs.writeFileSync(path.join(noticesDir, 'README.md'), indexLines.join('\n'), 'utf8');
      console.log('[postPackage] Wrote THIRD-PARTY-NOTICES');

      // 3. Copy native modules (Vite bundles JS deps but skips node_modules for native modules)
      // bindings/file-uri-to-path 已于 2026-09-16 移除：better-sqlite3-multiple-ciphers
      // 的 binding.js 直接相对路径 require prebuilds/<target>.node，不走 bindings 加载器；
      // 两者已非顶层依赖，保留在清单里只会每次打包打 WARN 噪音。
      // D13-1（2026-10-21）：mupdf 替换为 pdfjs-dist + @napi-rs/canvas
      //
      // ⚠ 平台子包（2026-10-26 修复，P0）：
      //   `@napi-rs/canvas` 只是 JS 壳，包内没有任何 .node；真正的原生二进制
      //   skia.win32-x64-msvc.node(27MB) + icudtl.dat(10MB) 住在它的 **optionalDependency**
      //   `@napi-rs/canvas-win32-x64-msvc` 里。`@electron/packager` 的 prune 不复制
      //   optional 平台包，所以只列 `@napi-rs/canvas` 会漏掉二进制 —— D13-1 正是漏了这一项，
      //   2026-10-26 绿色版 zip 解压后启动即崩（src/pdfKit.ts 顶层 import canvas ⇒
      //   Cannot find native binding ⇒ 应用起不来，不是「只有 PDF 功能坏」）。
      //   ⚠ 验证时不要在 out/ 里 require：产物位于源码 worktree 内，Node 会向上回溯命中源码
      //   node_modules 而**假绿**（2026-10-26 实证）；用户机解压后没有这个后门。
      //
      //   平台子包名一律由 build/packageGuards.ts 从各模块自己的 optionalDependencies 推导
      //   （平台名唯一出处，不在此手抄一份 11 项清单；同时覆盖 makers 声明的 darwin）。
      //   防线 = ① fail-closed 推导闸（findUnresolvableExternalModules，先于复制）
      //          + ② 复制后二进制自检（平台子包目录里必须真的出现 .node）。
      //   原「先算后复制」的 findMissingNativeModules 闸已删除（P2-1）：生产清单由
      //   buildNativeModuleCopyList 从同一批元数据推导，它检查的正是那批名字 ⇒ 数学上恒为 []
      //   （死闸＝假元件等价物）。纯函数与回归钉保留在 test/packageGuards.test.ts（仅测试消费）。
      //
      //   本体清单唯一出处 = vite.main.config.mjs 的 external（loadExternalModules 动态读取）。
      //   只在推导结果上追加 NATIVE_MODULES_OUTSIDE_EXTERNAL（node-addon-api，理由见
      //   build/packageGuards.ts 该常量注释）——**不得在此手写模块名清单**（P2-8：手写清单与
      //   external 无守卫钉关系，改一处忘一处就会产出缺壳的包而守卫全绿）。
      const externalModules = await loadExternalModules();
      const baseNativeModules = packageGuards.buildNativeModuleBaseList(
        externalModules,
        packageGuards.NATIVE_MODULES_OUTSIDE_EXTERNAL
      );
      const externalMeta = readExternalModuleMeta(externalModules);
      const targetEnv = resolveTargetEnv(packageResult, appDir);
      const nativeModules = packageGuards.buildNativeModuleCopyList(externalMeta, baseNativeModules, targetEnv);
      // 平台子包一律由元数据推导（不从 nativeModules 里「减去本体清单」反推：那样一旦有人把平台包
      // 硬编码进本体清单，下面的复制后二进制自检就会把它当本体跳过，闸门静默失效）。
      const platformPackages = packageGuards.requiredPlatformPackages(externalMeta, targetEnv);

      // 防线一（fail-closed 推导闸，先于复制）：推导根本失效（上游改命名/该平台不被支持）时，
      // 模板化推导会静默返回空、复制后自检也无候选可查，必须在这里单独拦。
      const unresolvable = packageGuards.findUnresolvableExternalModules(externalMeta, targetEnv);
      if (unresolvable.length > 0) {
        throw new Error(packageGuards.buildUnresolvableMessage(unresolvable, targetEnv));
      }
      console.log(
        '[postPackage] nativeModules 清单（' + targetEnv.platform + '-' + targetEnv.arch + '）：' +
          nativeModules.join(', ')
      );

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

      // 防线二（复制后自检）：平台子包目录里必须真的出现 .node。
      // 防「清单对了但目录没安装/被 prune」——那种情况上面只打 WARN，产物照样缺二进制。
      // linux 的 gnu/musl 双候选只查本机真实装上的那一个（否则必然假红）；win32/darwin 各只有一个候选，恒等。
      const installedCandidates = platformPackages.filter((mod) =>
        fs.existsSync(path.join(__dirname, 'node_modules', mod))
      );
      const selection = packageGuards.selectBinaryCheckTargets(platformPackages, installedCandidates);
      if (selection.noneInstalled.length > 0) {
        throw new Error(packageGuards.buildNoneInstalledMessage(selection.noneInstalled, targetEnv, appDir));
      }
      const copied = selection.toCheck.map((mod) => {
        const dir = path.join(nodeModulesDest, mod);
        let files = [];
        try {
          files = listFilesRecursive(dir, dir);
        } catch {
          files = [];
        }
        return { module: mod, files };
      });
      const binaryless = packageGuards.findNativeBinarylessCopies(copied);
      if (binaryless.length > 0) {
        throw new Error(packageGuards.buildNativeBinarylessMessage(binaryless, appDir));
      }
      if (copied.length > 0) {
        console.log('[postPackage] 平台原生子包二进制自检通过（' + copied.map((c) => c.module).join(', ') + '）');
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
