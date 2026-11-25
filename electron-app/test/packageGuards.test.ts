/**
 * T3 打包守卫纯函数单测（表驱动，注入文件清单/进程清单，零真实 IO/进程）。
 *
 * 覆盖两个需求口径：
 * a. resources/scrcpy/ 禁含 adb 全家桶（坑5）——命中 throw、大小写不敏感、嵌套目录；
 * b. win32 进程占用检查——locked 消息必须含 PID+完整路径；非 win32/查询失败→跳过；
 * c. nativeModules 复制清单完备性（2026-10-26 P0：绿色版缺 @napi-rs/canvas 平台子包）。
 * d. 许可证全文探测（2026-10-26 合规修复：pdf-lib 用 LICENSE.md，旧写法只认 LICENSE ⇒ 产物漏全文）。
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  FORBIDDEN_SCRCPY_FILE_NAMES,
  findForbiddenScrcpyFiles,
  assertNoForbiddenScrcpyFiles,
  buildAdbGuardErrorMessage,
  findProcessesUnderPrefixes,
  evaluateOccupancy,
  buildOccupancyErrorMessage,
  platformPackageCandidates,
  requiredPlatformPackages,
  findMissingNativeModules,
  buildMissingNativeModuleErrorMessage,
  buildNativeModuleCopyList,
  buildNativeModuleBaseList,
  NATIVE_MODULES_OUTSIDE_EXTERNAL,
  selectOutputDirName,
  findUnresolvableExternalModules,
  buildUnresolvableMessage,
  findNativeBinarylessCopies,
  buildNativeBinarylessMessage,
  selectBinaryCheckTargets,
  buildNoneInstalledMessage,
  LICENSE_FILE_CANDIDATES,
  resolveLicenseFile,
  buildDependencyClosure,
  buildMissingDependencyMessage,
  deriveRequiredNativeBinaries,
  findMissingRequiredNativeBinaries,
  buildMissingNativeBinaryMessage,
  type Win32ProcessInfo,
  type ExternalModuleMeta,
  type NativeTargetEnv,
  type ModuleFileList,
  type RequiredNativeBinary,
} from '../build/packageGuards';

const PREFIXES = ['D:\\proj\\electron-app\\out', 'D:\\proj\\electron-app\\resources\\scrcpy'];
/** 仓内 electron-app 根（源码钉与真实元数据钉共用，单一出处） */
const repoRoot = join(__dirname, '..');

/** 递归列出目录内文件的相对路径（'/' 分隔，排序稳定）；只用于真实布局钉。 */
function recursiveFileList(dir: string, base: string = dir): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const abs = join(dir, e.name);
    if (e.isDirectory()) out.push(...recursiveFileList(abs, base));
    else out.push(abs.slice(base.length + 1).split('\\').join('/'));
  }
  return out.sort();
}

/** 去掉 JS 行注释与块注释，用于「源码段不得出现手写模块名」的守卫（字符串原样保留）。 */
function stripJsComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('packageGuards · 守卫a：resources/scrcpy 禁含 adb 文件', () => {
  it('禁止清单固定为坑5三件套', () => {
    expect([...FORBIDDEN_SCRCPY_FILE_NAMES].sort()).toEqual(
      ['adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll'].sort(),
    );
  });

  it.each([
    ['干净目录', ['scrcpy.exe', 'scrcpy-server', 'SDL3.dll', 'avcodec-62.dll'], []],
    ['直接命中 adb.exe', ['scrcpy.exe', 'adb.exe'], ['adb.exe']],
    ['大小写不敏感', ['ADB.EXE'], ['ADB.EXE']],
    ['嵌套子目录按文件名命中', ['platform-tools/adb.exe', 'x/AdbWinApi.DLL'], ['platform-tools/adb.exe', 'x/AdbWinApi.DLL']],
    ['反斜杠相对路径同样命中', ['sub\\AdbWinUsbApi.dll'], ['sub\\AdbWinUsbApi.dll']],
    ['相似名不误杀', ['adb.exe.bak', 'adbwinapi.txt', 'adb-tools.exe'], []],
  ])('%s', (_name, files, expected) => {
    expect(findForbiddenScrcpyFiles(files as string[])).toEqual(expected);
  });

  it('命中 → assert throw，消息列命中文件 + 指向坑5文档 + 提示删除后重打包', () => {
    expect(() => assertNoForbiddenScrcpyFiles(['scrcpy.exe', 'adb.exe', 'AdbWinApi.dll'])).toThrow(
      /resources\/scrcpy/,
    );
    let msg = '';
    try {
      assertNoForbiddenScrcpyFiles(['adb.exe', 'AdbWinApi.dll']);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('- adb.exe');
    expect(msg).toContain('- AdbWinApi.dll');
    expect(msg).toContain('坑5');
    expect(msg).toContain('docs/交接文档-通话录音.md');
    expect(msg).toContain('删除');
    expect(msg).toContain('重新打包');
  });

  it('干净 → assert 通过（不抛）', () => {
    expect(() => assertNoForbiddenScrcpyFiles(['scrcpy.exe', 'scrcpy-server'])).not.toThrow();
    expect(() => assertNoForbiddenScrcpyFiles([])).not.toThrow();
  });

  it('错误消息构造器列全部命中数', () => {
    const msg = buildAdbGuardErrorMessage(['adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll']);
    expect(msg).toContain('共 3 个');
  });
});

describe('packageGuards · 守卫b：win32 进程占用检查', () => {
  const locked: Win32ProcessInfo = {
    ProcessId: 4321,
    Name: 'Android Phone Monitor.exe',
    ExecutablePath: 'D:\\proj\\electron-app\\out\\Android Phone Monitor-win32-x64\\Android Phone Monitor.exe',
  };
  const scrcpyLocked: Win32ProcessInfo = {
    ProcessId: 5678,
    Name: 'scrcpy.exe',
    ExecutablePath: 'D:\\proj\\electron-app\\resources\\scrcpy\\scrcpy.exe',
  };
  const innocent: Win32ProcessInfo = {
    ProcessId: 111,
    Name: 'devenv.exe',
    ExecutablePath: 'C:\\Program Files\\Microsoft Visual Studio\\devenv.exe',
  };

  it.each([
    ['干净进程清单 → 无命中', [innocent], [] as Win32ProcessInfo[]],
    ['out/ 下打包版 app → 命中', [innocent, locked], [locked]],
    ['resources/scrcpy 下 scrcpy → 命中', [scrcpyLocked], [scrcpyLocked]],
    ['ExecutablePath 为 null（系统进程）→ 忽略', [{ ProcessId: 0, Name: 'System', ExecutablePath: null }, innocent], []],
    ['ExecutablePath 缺失字段 → 忽略', [{ ProcessId: 4 }], []],
  ])('findProcessesUnderPrefixes · %s', (_n, procs, expected) => {
    expect(findProcessesUnderPrefixes(procs as Win32ProcessInfo[], PREFIXES)).toEqual(
      (expected as Win32ProcessInfo[]).map((p) => ({
        pid: p.ProcessId,
        name: p.Name ?? '',
        executablePath: p.ExecutablePath as string,
      })),
    );
  });

  it('前缀匹配是目录边界精确匹配，不是字符串通配', () => {
    const lookalike: Win32ProcessInfo = {
      ProcessId: 222,
      Name: 'evil.exe',
      ExecutablePath: 'D:\\proj\\electron-app\\output\\evil.exe', // out 前缀但不是 out\ 目录
    };
    expect(findProcessesUnderPrefixes([lookalike], PREFIXES)).toEqual([]);
    // 大小写与正反斜杠不敏感
    const variants: Win32ProcessInfo[] = [
      { ProcessId: 333, Name: 'x.exe', ExecutablePath: 'd:\\PROJ\\electron-app\\OUT\\sub\\x.exe' },
      { ProcessId: 334, Name: 'y.exe', ExecutablePath: 'D:/proj/electron-app/out/sub/y.exe' },
    ];
    expect(findProcessesUnderPrefixes(variants, PREFIXES).map((h) => h.pid)).toEqual([333, 334]);
  });

  it('evaluateOccupancy: win32 命中 → locked；干净 → ok', () => {
    expect(evaluateOccupancy('win32', [locked, scrcpyLocked], PREFIXES).action).toBe('locked');
    expect(evaluateOccupancy('win32', [innocent], PREFIXES)).toEqual({ action: 'ok', hits: [] });
  });

  it.each([['darwin'], ['linux']])(
    'evaluateOccupancy: 非 win32（%s）→ skip-platform，即使传入命中进程也不报',
    (platform) => {
      expect(evaluateOccupancy(platform, [locked], PREFIXES)).toEqual({ action: 'skip-platform', hits: [] });
    },
  );

  it('evaluateOccupancy: 查询失败（processes=null）→ skip-query-failed（宁漏报勿卡死）', () => {
    expect(evaluateOccupancy('win32', null, PREFIXES)).toEqual({ action: 'skip-query-failed', hits: [] });
  });

  it('占用错误消息必须含每个 PID + 完整路径 + package:clean 指引', () => {
    const hits = findProcessesUnderPrefixes([locked, scrcpyLocked], PREFIXES);
    const msg = buildOccupancyErrorMessage(hits, PREFIXES);
    expect(msg).toContain('PID 4321');
    expect(msg).toContain('D:\\proj\\electron-app\\out\\Android Phone Monitor-win32-x64\\Android Phone Monitor.exe');
    expect(msg).toContain('PID 5678');
    expect(msg).toContain('D:\\proj\\electron-app\\resources\\scrcpy\\scrcpy.exe');
    expect(msg).toContain('共 2 个');
    expect(msg).toContain('package:clean');
    expect(msg).toContain('关闭');
  });
});

/* ==================== 守卫c：nativeModules 平台子包完备性 ==================== */

/**
 * 为什么这组用例不能靠「在 out/ 里 require」验证（2026-10-26 假绿陷阱）：
 * 产物 out/ 在源码 worktree 内部，Node 解析会向上回溯命中源码 node_modules；用户机解压后没有
 * 这个后门。所以守卫全程只做**名字集合运算**，用例也只喂元数据，零 require、零产物访问。
 */

/** @napi-rs/canvas 1.0.12 的真实 optionalDependencies 键集合（11 个平台，见其 package.json） */
const CANVAS_OPTIONAL_DEPS = [
  '@napi-rs/canvas-linux-x64-gnu',
  '@napi-rs/canvas-darwin-x64',
  '@napi-rs/canvas-win32-x64-msvc',
  '@napi-rs/canvas-win32-arm64-msvc',
  '@napi-rs/canvas-linux-arm-gnueabihf',
  '@napi-rs/canvas-linux-x64-musl',
  '@napi-rs/canvas-linux-arm64-gnu',
  '@napi-rs/canvas-linux-arm64-musl',
  '@napi-rs/canvas-darwin-arm64',
  '@napi-rs/canvas-android-arm64',
  '@napi-rs/canvas-linux-riscv64-gnu',
];

/** 与 vite.main.config.mjs 的 external 三项同形的元数据（同步义务见文件末尾的真实元数据钉） */
const EXTERNAL_META: ExternalModuleMeta[] = [
  // better-sqlite3-multiple-ciphers 自带 prebuilds/<platform>-<arch>.node（整包复制）⇒ 豁免
  { module: 'better-sqlite3-multiple-ciphers', optionalDependencies: [], hasOwnNativeBinary: true },
  // @napi-rs/canvas 是 JS 壳，包内无 .node，二进制在 optionalDependency 里
  { module: '@napi-rs/canvas', optionalDependencies: CANVAS_OPTIONAL_DEPS, hasOwnNativeBinary: false },
  // pdfjs-dist 纯 JS + WASM，无 .node；它的 optionalDependency 是 @napi-rs/canvas 本身（非平台包）
  { module: 'pdfjs-dist', optionalDependencies: ['@napi-rs/canvas'], hasOwnNativeBinary: false },
];

const WIN32_X64: NativeTargetEnv = { platform: 'win32', arch: 'x64' };

/** D13-1 漏项时的历史清单（缺陷原貌，守卫回归钉） */
const DEFECTIVE_LIST = ['better-sqlite3-multiple-ciphers', 'node-addon-api', '@napi-rs/canvas', 'pdfjs-dist'];
/** 修复后的清单（推导产物） */
const FIXED_LIST = [...DEFECTIVE_LIST, '@napi-rs/canvas-win32-x64-msvc'];

describe('packageGuards · 守卫c：平台子包推导（platformPackageCandidates）', () => {
  it.each<[string, NativeTargetEnv, string[]]>([
    ['win32-x64 → msvc 包（gnu 变体不误中）', WIN32_X64, ['@napi-rs/canvas-win32-x64-msvc']],
    ['win32-arm64', { platform: 'win32', arch: 'arm64' }, ['@napi-rs/canvas-win32-arm64-msvc']],
    ['darwin-x64', { platform: 'darwin', arch: 'x64' }, ['@napi-rs/canvas-darwin-x64']],
    ['darwin-arm64（不得命中 win32 清单）', { platform: 'darwin', arch: 'arm64' }, ['@napi-rs/canvas-darwin-arm64']],
    ['linux-x64 → gnu/musl 双候选（命中任一即通过）', { platform: 'linux', arch: 'x64' }, [
      '@napi-rs/canvas-linux-x64-gnu',
      '@napi-rs/canvas-linux-x64-musl',
    ]],
    ['android-arm64', { platform: 'android', arch: 'arm64' }, ['@napi-rs/canvas-android-arm64']],
    // 整词相等：arch 'arm' 不得误中 'arm64' / 'arm-gnueabihf' 之外的 linux-arm64
    ['arch 整词匹配（arm 不误中 arm64）', { platform: 'linux', arch: 'arm64' }, [
      '@napi-rs/canvas-linux-arm64-gnu',
      '@napi-rs/canvas-linux-arm64-musl',
    ]],
    ['未知平台 → 无候选', { platform: 'freebsd', arch: 'x64' }, []],
  ])('platformPackageCandidates · %s', (_n, env, expected) => {
    expect(platformPackageCandidates('@napi-rs/canvas', CANVAS_OPTIONAL_DEPS, env)).toEqual(expected);
  });

  it('无 optionalDependencies 的模块 → 无候选（不抛）', () => {
    expect(platformPackageCandidates('better-sqlite3-multiple-ciphers', [], WIN32_X64)).toEqual([]);
    expect(platformPackageCandidates('node-addon-api', [], WIN32_X64)).toEqual([]);
  });

  it('同 scope 前缀是真前缀匹配，不是通配（canvasx- 不命中 canvas-）', () => {
    expect(
      platformPackageCandidates('@napi-rs/canvas', ['@napi-rs/canvasx-win32-x64-msvc'], WIN32_X64),
    ).toEqual([]);
  });
});

describe('packageGuards · 守卫c：缺失检出（D13-1 回归钉）', () => {
  it('【本缺陷回归钉】修复前清单（只列 JS 壳）→ 必须报缺 @napi-rs/canvas-win32-x64-msvc', () => {
    const missing = findMissingNativeModules(EXTERNAL_META, DEFECTIVE_LIST, WIN32_X64);
    expect(missing).toEqual([
      { module: '@napi-rs/canvas', candidates: ['@napi-rs/canvas-win32-x64-msvc'] },
    ]);
  });

  it('修复后清单 → 通过（零缺失）', () => {
    expect(findMissingNativeModules(EXTERNAL_META, FIXED_LIST, WIN32_X64)).toEqual([]);
  });

  it('better-sqlite3 自带 prebuilds、pdfjs-dist 纯 JS/WASM 均不误报', () => {
    const modules = findMissingNativeModules(
      EXTERNAL_META.filter((m) => m.module !== '@napi-rs/canvas'),
      DEFECTIVE_LIST,
      WIN32_X64,
    );
    expect(modules).toEqual([]);
  });

  it('非当前平台的平台包不得顶替（darwin 清单不能冒充 win32 通过）', () => {
    const darwinOnly = [...DEFECTIVE_LIST, '@napi-rs/canvas-darwin-arm64'];
    expect(findMissingNativeModules(EXTERNAL_META, darwinOnly, WIN32_X64)).toHaveLength(1);
    // 反向：win32 清单不能冒充 darwin-arm64
    expect(findMissingNativeModules(EXTERNAL_META, FIXED_LIST, { platform: 'darwin', arch: 'arm64' })).toEqual([
      { module: '@napi-rs/canvas', candidates: ['@napi-rs/canvas-darwin-arm64'] },
    ]);
  });

  it('linux gnu/musl 双候选：命中任一即通过', () => {
    const env: NativeTargetEnv = { platform: 'linux', arch: 'x64' };
    expect(findMissingNativeModules(EXTERNAL_META, [...DEFECTIVE_LIST, '@napi-rs/canvas-linux-x64-musl'], env)).toEqual([]);
    expect(
      findMissingNativeModules(EXTERNAL_META, [...DEFECTIVE_LIST, '@napi-rs/canvas-linux-x64-gnu'], env),
    ).toEqual([]);
  });

  it('hasOwnNativeBinary 为真时整条豁免（即使它有平台风格 optional 依赖）', () => {
    const meta: ExternalModuleMeta[] = [
      { module: 'sharp', optionalDependencies: ['@img/sharp-win32-x64'], hasOwnNativeBinary: true },
    ];
    expect(findMissingNativeModules(meta, [], WIN32_X64)).toEqual([]);
  });

  it('缺失消息点名模块 + 缺的平台包 + 目标平台 + 指向 D13-1 先例', () => {
    const missing = findMissingNativeModules(EXTERNAL_META, DEFECTIVE_LIST, WIN32_X64);
    const msg = buildMissingNativeModuleErrorMessage(missing, WIN32_X64, DEFECTIVE_LIST);
    expect(msg).toContain('@napi-rs/canvas');
    expect(msg).toContain('@napi-rs/canvas-win32-x64-msvc');
    expect(msg).toContain('win32-x64');
    expect(msg).toContain('D13-1');
    expect(msg).toContain('Cannot find native binding');
  });
});

describe('packageGuards · 守卫c：复制清单构造（buildNativeModuleCopyList）', () => {
  it('本体清单原序保留 + 追加平台子包', () => {
    expect(buildNativeModuleCopyList(EXTERNAL_META, DEFECTIVE_LIST, WIN32_X64)).toEqual(FIXED_LIST);
  });

  it('幂等：已在清单里的平台包不重复追加', () => {
    const once = buildNativeModuleCopyList(EXTERNAL_META, DEFECTIVE_LIST, WIN32_X64);
    expect(buildNativeModuleCopyList(EXTERNAL_META, once, WIN32_X64)).toEqual(once);
  });

  it('不修改入参（纯函数）', () => {
    const base = [...DEFECTIVE_LIST];
    buildNativeModuleCopyList(EXTERNAL_META, base, WIN32_X64);
    expect(base).toEqual(DEFECTIVE_LIST);
  });

  it('darwin 目标推出 darwin 平台包，不会混入 win32 包', () => {
    const list = buildNativeModuleCopyList(EXTERNAL_META, DEFECTIVE_LIST, { platform: 'darwin', arch: 'arm64' });
    expect(list).toContain('@napi-rs/canvas-darwin-arm64');
    expect(list.some((m) => m.includes('win32'))).toBe(false);
  });

  it('构造出的清单必然通过缺失检查（自洽钉）', () => {
    for (const env of [
      WIN32_X64,
      { platform: 'darwin', arch: 'arm64' },
      { platform: 'linux', arch: 'x64' },
    ] as NativeTargetEnv[]) {
      const list = buildNativeModuleCopyList(EXTERNAL_META, DEFECTIVE_LIST, env);
      expect(findMissingNativeModules(EXTERNAL_META, list, env)).toEqual([]);
    }
  });

  it('requiredPlatformPackages 与清单的「本体之外」部分一致（两者同源，不靠差值反推）', () => {
    expect(requiredPlatformPackages(EXTERNAL_META, WIN32_X64)).toEqual(['@napi-rs/canvas-win32-x64-msvc']);
    expect(requiredPlatformPackages(EXTERNAL_META, { platform: 'linux', arch: 'x64' })).toEqual([
      '@napi-rs/canvas-linux-x64-gnu',
      '@napi-rs/canvas-linux-x64-musl',
    ]);
    expect(requiredPlatformPackages(EXTERNAL_META, { platform: 'freebsd', arch: 'x64' })).toEqual([]);
  });

  it('requiredPlatformPackages 不受「平台包已被硬编码进本体清单」影响（复制后自检不会漏）', () => {
    // 即使有人把平台包塞进 baseModules，自检取数仍以元数据为准
    const pollutedBase = [...DEFECTIVE_LIST, '@napi-rs/canvas-win32-x64-msvc'];
    const list = buildNativeModuleCopyList(EXTERNAL_META, pollutedBase, WIN32_X64);
    expect(list).toEqual(pollutedBase); // 不重复追加
    expect(requiredPlatformPackages(EXTERNAL_META, WIN32_X64)).toEqual(['@napi-rs/canvas-win32-x64-msvc']);
  });
});

describe('packageGuards · 守卫c：推导失效 fail-closed（假绿窗口封堵）', () => {
  it('上游改平台包命名（前缀仍是本模块，但 platform 词不再匹配）→ 报不可推导', () => {
    const meta: ExternalModuleMeta[] = [
      // 上游把 win32 改成 windows：platform 整词不再匹配 ⇒ 守卫推不出任何候选
      { module: '@napi-rs/canvas', optionalDependencies: ['@napi-rs/canvas-windows-x64-msvc', '@napi-rs/canvas-darwin-arm64'] },
    ];
    expect(findUnresolvableExternalModules(meta, WIN32_X64)).toEqual(['@napi-rs/canvas']);
    const msg = buildUnresolvableMessage(['@napi-rs/canvas'], WIN32_X64);
    expect(msg).toContain('@napi-rs/canvas');
    expect(msg).toContain('win32-x64');
    expect(msg).toContain('platformPackageCandidates');
  });

  it('abi 后缀不同不算失效（win32-x64-clang 仍被推导出来，交由复制后 .node 自检把关）', () => {
    const meta: ExternalModuleMeta[] = [
      { module: '@napi-rs/canvas', optionalDependencies: ['@napi-rs/canvas-win32-x64-clang'] },
    ];
    expect(findUnresolvableExternalModules(meta, WIN32_X64)).toEqual([]);
    expect(findMissingNativeModules(meta, [], WIN32_X64)).toEqual([
      { module: '@napi-rs/canvas', candidates: ['@napi-rs/canvas-win32-x64-clang'] },
    ]);
  });

  it('当前平台恰好有匹配项 → 不报（即使同名模块还有别的平台键）', () => {
    expect(findUnresolvableExternalModules(EXTERNAL_META, WIN32_X64)).toEqual([]);
    expect(findUnresolvableExternalModules(EXTERNAL_META, { platform: 'darwin', arch: 'arm64' })).toEqual([]);
  });

  it('pdfjs-dist（optional 依赖是 @napi-rs/canvas 本体，非平台命名）不误报', () => {
    const meta: ExternalModuleMeta[] = [{ module: 'pdfjs-dist', optionalDependencies: ['@napi-rs/canvas'] }];
    expect(findUnresolvableExternalModules(meta, WIN32_X64)).toEqual([]);
  });

  it('无 optionalDependencies 的纯 JS 模块不误报', () => {
    expect(findUnresolvableExternalModules([{ module: 'node-addon-api', optionalDependencies: [] }], WIN32_X64)).toEqual([]);
  });

  it('自带 .node 的模块豁免（即便它有平台命名 optional 依赖）', () => {
    const meta: ExternalModuleMeta[] = [
      { module: 'sharp', optionalDependencies: ['@img/sharp-darwin-arm64'], hasOwnNativeBinary: true },
    ];
    expect(findUnresolvableExternalModules(meta, WIN32_X64)).toEqual([]);
  });

  it('未知平台 + 平台命名依赖 → 报不可推导（宁停不产缺二进制的包）', () => {
    expect(findUnresolvableExternalModules(EXTERNAL_META, { platform: 'freebsd', arch: 'x64' })).toEqual([
      '@napi-rs/canvas',
    ]);
  });
});

describe('packageGuards · 守卫c：复制后二进制自检（findNativeBinarylessCopies）', () => {
  it.each<[string, { module: string; files: string[] }[], string[]]>([
    ['有 .node → 合格', [{ module: '@napi-rs/canvas-win32-x64-msvc', files: ['package.json', 'skia.win32-x64-msvc.node', 'icudtl.dat'] }], []],
    ['目录为空（未安装/被 prune）→ 不合格', [{ module: '@napi-rs/canvas-win32-x64-msvc', files: [] }], ['@napi-rs/canvas-win32-x64-msvc']],
    ['只有 icudtl.dat 没有 .node → 不合格', [{ module: 'x', files: ['icudtl.dat', 'package.json'] }], ['x']],
    ['嵌套子目录的 .node 也算（prebuilds 形态）', [{ module: 'b', files: ['prebuilds/win32-x64.node'] }], []],
    ['大小写不敏感（.NODE）', [{ module: 'c', files: ['SKIA.NODE'] }], []],
    ['多项混检 → 只报不合格项', [
      { module: 'ok', files: ['a.node'] },
      { module: 'bad', files: ['README.md'] },
    ], ['bad']],
  ])('%s', (_n, copies, expected) => {
    expect(findNativeBinarylessCopies(copies)).toEqual(expected);
  });

  it('消息含产物目录 + 假绿陷阱提示（不要在 out/ 内 require）', () => {
    const msg = buildNativeBinarylessMessage(['@napi-rs/canvas-win32-x64-msvc'], 'D:\\proj\\out\\app-win32-x64');
    expect(msg).toContain('@napi-rs/canvas-win32-x64-msvc');
    expect(msg).toContain('D:\\proj\\out\\app-win32-x64');
    expect(msg).toContain('向上回溯');
    expect(msg).toContain('假绿');
  });
});

describe('packageGuards · 守卫c：linux gnu/musl 双候选的检查目标选择', () => {
  const LINUX_CANDIDATES = ['@napi-rs/canvas-linux-x64-gnu', '@napi-rs/canvas-linux-x64-musl'];

  it('只装 gnu（glibc 机）→ 只查 gnu，不因 musl 未装而假红', () => {
    expect(selectBinaryCheckTargets(LINUX_CANDIDATES, ['@napi-rs/canvas-linux-x64-gnu'])).toEqual({
      toCheck: ['@napi-rs/canvas-linux-x64-gnu'],
      noneInstalled: [],
    });
  });

  it('只装 musl（alpine 机）→ 只查 musl', () => {
    expect(selectBinaryCheckTargets(LINUX_CANDIDATES, ['@napi-rs/canvas-linux-x64-musl'])).toEqual({
      toCheck: ['@napi-rs/canvas-linux-x64-musl'],
      noneInstalled: [],
    });
  });

  it('两个都装了 → 都查（不静默跳过）', () => {
    expect(selectBinaryCheckTargets(LINUX_CANDIDATES, LINUX_CANDIDATES)).toEqual({
      toCheck: LINUX_CANDIDATES,
      noneInstalled: [],
    });
  });

  it('一个都没装 → noneInstalled 报出全部候选（环境坏了，中断打包）', () => {
    expect(selectBinaryCheckTargets(LINUX_CANDIDATES, [])).toEqual({
      toCheck: [],
      noneInstalled: LINUX_CANDIDATES,
    });
  });

  it('单候选平台（win32-x64）在装/未装两态下与旧行为等价', () => {
    const win = ['@napi-rs/canvas-win32-x64-msvc'];
    expect(selectBinaryCheckTargets(win, win)).toEqual({ toCheck: win, noneInstalled: [] });
    expect(selectBinaryCheckTargets(win, [])).toEqual({ toCheck: [], noneInstalled: win });
  });

  it('无候选（纯 JS 平台）→ 两空，不报错也不假红', () => {
    expect(selectBinaryCheckTargets([], [])).toEqual({ toCheck: [], noneInstalled: [] });
  });

  it('noneInstalled 消息含包名 + 目标平台 + 产物目录 + 指向环境（npm ci）', () => {
    const msg = buildNoneInstalledMessage(LINUX_CANDIDATES, { platform: 'linux', arch: 'x64' }, 'D:\\proj\\out\\app');
    expect(msg).toContain('@napi-rs/canvas-linux-x64-gnu');
    expect(msg).toContain('linux-x64');
    expect(msg).toContain('D:\\proj\\out\\app');
    expect(msg).toContain('npm ci');
  });
});

describe('packageGuards · 守卫c：真实元数据钉（防上游改名导致守卫静默失效）', () => {
  const readPkg = (mod: string) =>
    JSON.parse(readFileSync(join(repoRoot, 'node_modules', mod, 'package.json'), 'utf8')) as {
      optionalDependencies?: Record<string, string>;
    };
  const readPackageJsonRoot = () =>
    JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };

  it('真实 @napi-rs/canvas 的 optionalDependencies 能推出 win32-x64 平台包（推导规则未漂移）', () => {
    const deps = Object.keys(readPkg('@napi-rs/canvas').optionalDependencies || {});
    expect(platformPackageCandidates('@napi-rs/canvas', deps, WIN32_X64)).toEqual([
      '@napi-rs/canvas-win32-x64-msvc',
    ]);
  });

  it('真实 better-sqlite3-multiple-ciphers 无 optionalDependencies（仍走自带 prebuilds 口径）', () => {
    const deps = Object.keys(readPkg('better-sqlite3-multiple-ciphers').optionalDependencies || {});
    expect(platformPackageCandidates('better-sqlite3-multiple-ciphers', deps, WIN32_X64)).toEqual([]);
  });

  it('真实 pdfjs-dist 无平台风格 optionalDependency（不引入第二个 native 需求）', () => {
    const deps = Object.keys(readPkg('pdfjs-dist').optionalDependencies || {});
    expect(platformPackageCandidates('pdfjs-dist', deps, WIN32_X64)).toEqual([]);
  });

  /**
   * external 清单的**单一出处**是 vite.main.config.mjs，这里不手抄一份：
   * 直接读该文件源码断言三个包名都在，作为「守卫取数与真实配置同步」的最小漂移钉。
   * （刻意不做正则解析配置——脆守卫；配置真取数由 forge.config.js 的动态 import 完成。）
   */
  it('vite.main.config.mjs 的 external 仍含五个必需包（与 forge 守卫取数同步义务）', () => {
    const src = readFileSync(join(repoRoot, 'vite.main.config.mjs'), 'utf8');
    for (const mod of [
      'better-sqlite3-multiple-ciphers',
      '@napi-rs/canvas',
      'pdfjs-dist',
      'serialport',
      'decibri',
    ]) {
      expect(src).toContain(`'${mod}'`);
    }
  });

  it('@napi-rs/canvas 仍是直接依赖（否则平台子包安装不到本机）', () => {
    const root = readPackageJsonRoot();
    const deps = { ...(root.dependencies || {}), ...(root.devDependencies || {}) };
    expect(deps['@napi-rs/canvas']).toBeTruthy();
  });

  it('serialport / decibri 是直接 runtime 依赖（external 才能解析到本机 node_modules）', () => {
    const root = readPackageJsonRoot();
    expect(root.dependencies?.['serialport']).toBeTruthy();
    expect(root.dependencies?.['decibri']).toBeTruthy();
    expect(root.devDependencies?.['serialport']).toBeUndefined();
    expect(root.devDependencies?.['decibri']).toBeUndefined();
  });

  /**
   * 接线钉（防「纯函数写好了但 forge.config.js 没调用」的孤儿守卫）：
   * 本仓有过「守卫只存在于测试、生产路径零调用」的先例，故断言 forge.config.js 的
   * postPackage 分支确实调用了生产防线函数名。
   *
   * P2-1（2026-10-26）起 `findMissingNativeModules` **不再**要求生产接线：它的检查对象与
   * `buildNativeModuleCopyList` 的追加对象同源，对推导清单恒为 []（死闸＝假元件等价物），
   * 已从 forge.config.js 删除。纯函数与回归钉保留（对修复前的手工清单能精确报缺），
   * 改为「仅测试消费」——下面的反向钉断言它不得再被接线回去，防死闸复活。
   */
  it('forge.config.js 的 postPackage 实际调用生产防线函数（非孤儿守卫）', () => {
    const src = readFileSync(join(repoRoot, 'forge.config.js'), 'utf8');
    for (const fn of [
      'buildNativeModuleBaseList',
      'buildNativeModuleCopyList',
      'findNativeBinarylessCopies',
      'findUnresolvableExternalModules',
      'selectOutputDirName',
    ]) {
      expect(src).toContain('packageGuards.' + fn);
    }
  });

  it('findMissingNativeModules 不得接线回生产路径（恒真死闸，仅测试消费）', () => {
    const src = readFileSync(join(repoRoot, 'forge.config.js'), 'utf8');
    expect(src).not.toContain('packageGuards.findMissingNativeModules');
    expect(src).not.toContain('packageGuards.buildMissingNativeModuleErrorMessage');
  });

  it('vite.main.config.mjs 的 external 由 forge.config.js 动态读取，未在 forge 里手抄第二份', () => {
    const src = readFileSync(join(repoRoot, 'forge.config.js'), 'utf8');
    expect(src).toContain('vite.main.config.mjs');
    // 反向钉：forge.config.js 不得再出现一份写死的 external 三项数组
    expect(src).not.toMatch(/external\s*:\s*\[.*@napi-rs\/canvas.*\]/);
  });
});

/* ==================== P2-8：本体清单单一出处（external 推导 + 唯一手写例外） ==================== */

/** vite.main.config.mjs 当前的 external 五项（与守卫取数同源；漂移由真实元数据钉把守） */
const REAL_EXTERNAL = [
  'better-sqlite3-multiple-ciphers',
  '@napi-rs/canvas',
  'pdfjs-dist',
  'serialport',
  'decibri',
];

describe('packageGuards · P2-8：本体清单由 external 推导（消灭第二出处）', () => {
  it('集合等价性：推导结果 = external 五项 + node-addon-api（6 项，不多不少）', () => {
    const base = buildNativeModuleBaseList(REAL_EXTERNAL, NATIVE_MODULES_OUTSIDE_EXTERNAL);
    expect(base).toHaveLength(6);
    expect([...base].sort()).toEqual([...REAL_EXTERNAL, 'node-addon-api'].sort());
  });

  it('唯一手写例外就是 node-addon-api（新增例外必须同步改测试）', () => {
    expect([...NATIVE_MODULES_OUTSIDE_EXTERNAL]).toEqual(['node-addon-api']);
  });

  it('【壳必须随包】external 的每一项都进入最终 nativeModules 清单（win32-x64）', () => {
    const base = buildNativeModuleBaseList(REAL_EXTERNAL, NATIVE_MODULES_OUTSIDE_EXTERNAL);
    const list = buildNativeModuleCopyList(EXTERNAL_META, base, WIN32_X64);
    for (const mod of REAL_EXTERNAL) expect(list).toContain(mod);
    expect(list).toContain('@napi-rs/canvas-win32-x64-msvc');
    // 集合与 P0 修复后的出件清单一致（顺序无关，内容不得回退）
    expect([...list].sort()).toEqual(
      [...REAL_EXTERNAL, 'node-addon-api', '@napi-rs/canvas-win32-x64-msvc'].sort(),
    );
  });

  it('去重保序：external 自己已含手写例外时不重复追加', () => {
    expect(buildNativeModuleBaseList([...REAL_EXTERNAL, 'node-addon-api'], NATIVE_MODULES_OUTSIDE_EXTERNAL)).toEqual([
      ...REAL_EXTERNAL,
      'node-addon-api',
    ]);
  });

  it('纯函数：不修改入参', () => {
    const external = [...REAL_EXTERNAL];
    const extra = [...NATIVE_MODULES_OUTSIDE_EXTERNAL];
    buildNativeModuleBaseList(external, extra);
    expect(external).toEqual(REAL_EXTERNAL);
    expect(extra).toEqual(['node-addon-api']);
  });

  it('源码钉：forge.config.js 从 external 闭包推导本体清单，不得手抄模块名数组', () => {
    const src = readFileSync(join(repoRoot, 'forge.config.js'), 'utf8');
    // 正向：构建调用必须吃闭包（closure.modules，源自 external + dependencies BFS）+ 唯一手写例外
    expect(src).toMatch(
      /packageGuards\.buildNativeModuleBaseList\(\s*closure\.modules\s*,\s*packageGuards\.NATIVE_MODULES_OUTSIDE_EXTERNAL\s*,?\s*\)/,
    );
    // 反向：不得再有 `baseNativeModules = [...]` 形态的手写清单（漏 external 任一项的子集写法也在此被咬）
    expect(src).not.toMatch(/baseNativeModules\s*=\s*\[/);
  });
});

/* ==================== P2-3：postPackage hook 签名与产物目录兜底 ==================== */

describe('packageGuards · P2-3：postPackage 签名钉 + 平台无关产物目录兜底', () => {
  /**
   * Forge hook 约定是 `hooks[name](forgeConfig, ...hookArgs)`。签名退回单参 `(packageResult)`
   * ⇒ 实收 forgeConfig ⇒ outputPaths 恒 undefined ⇒ 必走 out/ 兜底；旧兜底只筛 win32
   * ⇒ darwin 构建 appDir=null 提前 return，渲染层/许可证/原生模块全不复制却 exit 0。
   */
  it('postPackage 必须声明 (forgeConfig, packageResult) 两个形参（回退单参即红）', () => {
    const src = readFileSync(join(repoRoot, 'forge.config.js'), 'utf8');
    const m = /postPackage\s*:\s*async\s*\(([^)]*)\)\s*=>/.exec(src);
    expect(m).not.toBeNull();
    const params = (m as RegExpExecArray)[1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    expect(params).toHaveLength(2);
    expect(params[0]).toBe('forgeConfig');
    expect(params[1]).toBe('packageResult');
  });

  it('out/ 扫描兜底不得只筛 win32，且必须走平台无关纯函数', () => {
    const src = readFileSync(join(repoRoot, 'forge.config.js'), 'utf8');
    expect(src).toContain('packageGuards.selectOutputDirName');
    expect(src).not.toContain(".includes('win32')");
  });

  it('selectOutputDirName：按目标 platform-arch 精确选目录（darwin 不再落空）', () => {
    const names = ['Android Phone Monitor-win32-x64', 'Android Phone Monitor-darwin-arm64'];
    expect(selectOutputDirName(names, { platform: 'darwin', arch: 'arm64' })).toBe(
      'Android Phone Monitor-darwin-arm64',
    );
    expect(selectOutputDirName(names, { platform: 'win32', arch: 'x64' })).toBe(
      'Android Phone Monitor-win32-x64',
    );
  });

  it('selectOutputDirName：拿不到目标平台时按产物目录形态兜底（签名退化场景也不空手）', () => {
    const names = ['resources', 'Android Phone Monitor-darwin-arm64'];
    expect(selectOutputDirName(names, {})).toBe('Android Phone Monitor-darwin-arm64');
    expect(selectOutputDirName(['resources'], {})).toBeNull();
    expect(selectOutputDirName([], { platform: 'win32', arch: 'x64' })).toBeNull();
  });

  it('selectOutputDirName：非字符串 hint（hook 实参退化成配置对象）不参与拼接', () => {
    const names = ['Android Phone Monitor-darwin-arm64'];
    const bogus = { platform: {}, arch: [] } as unknown as { platform?: string; arch?: string };
    expect(selectOutputDirName(names, bogus)).toBe('Android Phone Monitor-darwin-arm64');
  });
});

describe('packageGuards · 许可证探测（2026-10-26 合规修复：pdf-lib 用 LICENSE.md）', () => {
  /** 候选顺序的唯一出处（顺序本身也被钉：改动顺序必须让用例红） */
  it('候选清单与顺序固定：LICENSE → LICENSE.md → LICENSE.txt', () => {
    expect([...LICENSE_FILE_CANDIDATES]).toEqual(['LICENSE', 'LICENSE.md', 'LICENSE.txt']);
  });

  it('pdf-lib 形态（只有 LICENSE.md）：命中 LICENSE.md，且命中即停不试 LICENSE.txt', () => {
    const dir = join('C:', 'app', 'node_modules', 'pdf-lib');
    const r = resolveLicenseFile(dir, (p) => p === join(dir, 'LICENSE.md'));
    expect(r.file).toBe(join(dir, 'LICENSE.md'));
    // 先试过 LICENSE（不存在）再试 LICENSE.md（存在）
    expect(r.tried).toEqual([join(dir, 'LICENSE'), join(dir, 'LICENSE.md')]);
  });

  it('缺陷原貌钉：同一 pdf-lib 目录下「只探 LICENSE」的旧写法必然落空', () => {
    const dir = join('C:', 'app', 'node_modules', 'pdf-lib');
    const exists = (p: string) => p === join(dir, 'LICENSE.md');
    expect(exists(join(dir, 'LICENSE'))).toBe(false); // 旧写法
    expect(resolveLicenseFile(dir, exists).file).toBe(join(dir, 'LICENSE.md')); // 新写法
  });

  it('LICENSE.txt 兜底命中，且候选三条全被记录', () => {
    const dir = join('C:', 'app', 'node_modules', 'something');
    const r = resolveLicenseFile(dir, (p) => p === join(dir, 'LICENSE.txt'));
    expect(r.file).toBe(join(dir, 'LICENSE.txt'));
    expect(r.tried).toEqual([
      join(dir, 'LICENSE'),
      join(dir, 'LICENSE.md'),
      join(dir, 'LICENSE.txt'),
    ]);
  });

  it('全候选落空返回 null 且 tried 列出全部候选（由调用方写「未找到」行）', () => {
    const dir = join('C:', 'app', 'node_modules', 'nothing');
    const r = resolveLicenseFile(dir, () => false);
    expect(r.file).toBeNull();
    expect(r.tried).toHaveLength(3);
    expect(r.tried.every((p) => p.startsWith(dir))).toBe(true);
  });

  it('真实 node_modules 钉：6 个随包组件都能找到许可证全文（pdf-lib/node-addon-api 命中 LICENSE.md）', () => {
    const modules = ['pdfjs-dist', '@napi-rs/canvas', 'pdf-lib', 'docx', 'better-sqlite3-multiple-ciphers', 'node-addon-api'];
    for (const mod of modules) {
      const dir = join(repoRoot, 'node_modules', ...mod.split('/'));
      const r = resolveLicenseFile(dir, existsSync);
      expect(r.file, `${mod} 未找到许可证文件；试过：${r.tried.join(' | ')}`).toBeTruthy();
      // 除 pdf-lib/node-addon-api 外仍命中精确名 LICENSE ⇒ 候选扩充没有改变既有命中行为
      const expected = mod === 'pdf-lib' || mod === 'node-addon-api'
        ? join(dir, 'LICENSE.md')
        : join(dir, 'LICENSE');
      expect(r.file, `${mod} 命中的文件不符合预期`).toBe(expected);
    }
  });

  it('源码钉：forge.config.js 必须调用纯函数探测，不得回退「只拼 LICENSE」写法', () => {
    const src = readFileSync(join(repoRoot, 'forge.config.js'), 'utf8');
    expect(src).toContain('packageGuards.resolveLicenseFile');
    expect(src).not.toContain("'node_modules', mod, 'LICENSE'");
  });
});

/* ==================== THIRD-PARTY-NOTICES 随包组件登记完备性（v1.1.0 验收） ====================
 * 绿色版验收发现 licenses 数组漏登了随 Vite bundle / 主进程 bundle 分发的 8 个组件
 * （vue/element-plus/pinia/@vueuse/core/@breezystack/lamejs/plist/electron-squirrel-startup/dayjs）。
 * 这组钉防两种回退：
 *   a) 源码钉：forge.config.js 的 licenses 数组段里 8 个模块名一个都不能少（漏登即红）；
 *   b) 真实 fs 钉：每个模块在 node_modules 里都能被 resolveLicenseFile 命中（装了才有得复制，
 *      装了却探不到 = 探测规则漂移或包内文件改名，也会红）。
 * title 的许可证字段是否写对靠 James 验收复核（测试不读 package.json 断言文案——那是
 * 文案钉不是守卫）；这里只钉「在清单里 + 文件探得到」这条防漏底线。
 */

const NOTICES_REQUIRED_MODULES = [
  'pdfjs-dist',
  '@napi-rs/canvas',
  'pdf-lib',
  'docx',
  'better-sqlite3-multiple-ciphers',
  'node-addon-api',
  'vue',
  'element-plus',
  'pinia',
  '@vueuse/core',
  '@breezystack/lamejs',
  'plist',
  'electron-squirrel-startup',
  'dayjs',
];

describe('packageGuards · THIRD-PARTY-NOTICES 随包组件登记（v1.1.0 验收补登 8 项）', () => {
  it('forge.config.js 的 licenses 数组段登记全部 ' + NOTICES_REQUIRED_MODULES.length + ' 个模块（漏登即红）', () => {
    const src = readFileSync(join(repoRoot, 'forge.config.js'), 'utf8');
    // 只截取 licenses 数组字面量段断言：模块名出现在别处（如 external / 注释）不算登记。
    const m = /const licenses = \[([\s\S]*?)\];/.exec(src);
    expect(m, 'forge.config.js 未找到 const licenses = [...] 段').not.toBeNull();
    const body = (m as RegExpExecArray)[1];
    for (const mod of NOTICES_REQUIRED_MODULES) {
      // 每个模块必须作为数组行的第一个元素（['mod', ...]）登记；第二个元素是展示标题。
      expect(body, `licenses 数组缺 ${mod}`).toContain(`['${mod}',`);
    }
  });

  it.each(NOTICES_REQUIRED_MODULES.map((mod) => [mod]))(
    '真实 node_modules 钉：%s 能被 resolveLicenseFile 命中（装了必探得到）',
    (mod) => {
      const dir = join(repoRoot, 'node_modules', ...mod.split('/'));
      const r = resolveLicenseFile(dir, existsSync);
      expect(r.file, `${mod} 未找到许可证文件；试过：${r.tried.join(' | ')}`).toBeTruthy();
    },
  );
});

/* ==================== P1-P1：EC20 原生依赖闭包（serialport / decibri） ====================
 * 任务书 docs/开发任务书-EC20-P1-2026-11-23.md §1 P1-P1 与 P0 评审 P1-4：
 * Vite external 只声明 `serialport` / `decibri`（模块本体）；运行时真正需要的
 *   - serialport 的正常依赖链（@serialport/bindings-cpp、@serialport/stream、
 *     @serialport/parser-readline、debug、node-gyp-build、@serialport/bindings-interface…）
 *   - decibri 的平台 optionalDependency（@decibri/decibri-win32-x64-msvc）
 * 若不在 forge 复制清单里，绿色版解压后 `import('serialport')` 直接 MODULE_NOT_FOUND。
 * 口径：闭包**从各包 package.json 的 dependencies 推导**，不得在 forge.config.js 手抄模块名清单。
 */

/** 伪元数据（表驱动、零真实 IO）：模拟 serialport / decibri 的真实依赖链形态 */
function fakeMeta(
  module: string,
  dependencies: string[] = [],
  optionalDependencies: string[] = [],
): ExternalModuleMeta {
  return { module, dependencies, optionalDependencies };
}

const SERIALPORT_GRAPH = new Map<string, ExternalModuleMeta>([
  ['serialport', fakeMeta('serialport', [
    '@serialport/bindings-cpp',
    '@serialport/stream',
    '@serialport/parser-readline',
    'debug',
  ])],
  ['@serialport/bindings-cpp', fakeMeta('@serialport/bindings-cpp', [
    '@serialport/bindings-interface',
    '@serialport/parser-readline',
    'debug',
    'node-addon-api',
    'node-gyp-build',
  ])],
  ['@serialport/stream', fakeMeta('@serialport/stream', ['@serialport/bindings-interface', 'debug'])],
  ['@serialport/parser-readline', fakeMeta('@serialport/parser-readline', ['@serialport/parser-delimiter'])],
  ['@serialport/parser-delimiter', fakeMeta('@serialport/parser-delimiter')],
  ['@serialport/bindings-interface', fakeMeta('@serialport/bindings-interface')],
  ['debug', fakeMeta('debug', ['ms'])],
  ['ms', fakeMeta('ms')],
  ['node-addon-api', fakeMeta('node-addon-api')],
  ['node-gyp-build', fakeMeta('node-gyp-build')],
  ['decibri', fakeMeta('decibri', [], [
    '@decibri/decibri-win32-x64-msvc',
    '@decibri/decibri-darwin-arm64',
  ])],
]);

const lookupGraph = (mod: string) => SERIALPORT_GRAPH.get(mod) ?? null;

function realModuleMeta(mod: string): ExternalModuleMeta | null {
  const pkgPath = join(repoRoot, 'node_modules', ...mod.split('/'), 'package.json');
  if (!existsSync(pkgPath)) return null;
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };
  return {
    module: mod,
    dependencies: Object.keys(pkg.dependencies || {}),
    optionalDependencies: Object.keys(pkg.optionalDependencies || {}),
  };
}

describe('P1-P1 · 运行时依赖闭包 buildDependencyClosure', () => {
  it('从 external 根出发 BFS：展开正常依赖，去重保序', () => {
    const r = buildDependencyClosure(['serialport', 'decibri'], lookupGraph);
    expect(r.missing).toEqual([]);
    expect(r.modules[0]).toBe('serialport');
    expect(r.modules).toEqual(expect.arrayContaining([
      'serialport',
      '@serialport/bindings-cpp',
      '@serialport/stream',
      '@serialport/parser-readline',
      '@serialport/parser-delimiter',
      '@serialport/bindings-interface',
      'debug',
      'ms',
      'node-addon-api',
      'node-gyp-build',
      'decibri',
    ]));
    expect(new Set(r.modules).size).toBe(r.modules.length);
    expect(r.metas.map((m) => m.module).sort()).toEqual([...r.modules].sort());
  });

  it('只展开 dependencies，不展开 devDependencies（meta 无该字段也不会被读）', () => {
    const metas = new Map<string, ExternalModuleMeta>([
      ['a', { module: 'a', dependencies: ['b'], optionalDependencies: ['@x/a-win32-x64-msvc'] }],
      ['b', { module: 'b', dependencies: [], optionalDependencies: [] }],
    ]);
    const r = buildDependencyClosure(['a'], (m) => metas.get(m) ?? null);
    expect(r.modules).toEqual(['a', 'b']);
  });

  it('缺元数据 → missing 点名 module + requiredBy（fail-closed，不静默出包）', () => {
    const root = SERIALPORT_GRAPH.get('serialport');
    const r = buildDependencyClosure(['serialport'], (m) => (m === 'serialport' ? root ?? null : null));
    expect(r.modules).toEqual(['serialport']);
    expect(r.missing).toContainEqual({ module: '@serialport/bindings-cpp', requiredBy: 'serialport' });
    const msg = buildMissingDependencyMessage(r.missing);
    expect(msg).toContain('@serialport/bindings-cpp');
    expect(msg).toContain('serialport');
    expect(msg).toContain('npm ci');
    expect(msg).toContain('宁停不猜');
  });

  it('external 根本身未安装 → requiredBy 指向 vite external', () => {
    const r = buildDependencyClosure(['serialport'], () => null);
    expect(r.modules).toEqual([]);
    expect(r.missing).toEqual([{ module: 'serialport', requiredBy: '(vite external)' }]);
    expect(buildMissingDependencyMessage(r.missing)).toContain('serialport');
  });

  it('依赖环不死循环（a ⇄ b）', () => {
    const metas = new Map<string, ExternalModuleMeta>([
      ['a', fakeMeta('a', ['b'])],
      ['b', fakeMeta('b', ['a'])],
    ]);
    expect(buildDependencyClosure(['a'], (m) => metas.get(m) ?? null).modules).toEqual(['a', 'b']);
  });

  it('纯函数：不修改调用方传入的 roots 数组', () => {
    const roots = ['serialport', 'decibri'];
    buildDependencyClosure(roots, lookupGraph);
    expect(roots).toEqual(['serialport', 'decibri']);
  });

  it('真实元数据钉：serialport 闭包覆盖任务书点名的全部运行时包', () => {
    const r = buildDependencyClosure(['serialport', 'decibri'], realModuleMeta);
    expect(r.missing, `缺失：${JSON.stringify(r.missing)}`).toEqual([]);
    expect(r.modules).toEqual(expect.arrayContaining([
      'serialport',
      '@serialport/bindings-cpp',
      '@serialport/stream',
      '@serialport/parser-readline',
      'debug',
      'node-gyp-build',
      '@serialport/bindings-interface',
      'decibri',
    ]));
    // 任务书点名的 bindings-interface 以实际包名（复数）存在，不允许写成不存在的单数包
    expect(r.modules).toContain('@serialport/bindings-interface');
    expect(r.modules).not.toContain('@serialport/binding-interface');
  });

  it('真实元数据钉：decibri 无正常依赖，平台包在 optionalDependencies', () => {
    const decibri = realModuleMeta('decibri');
    expect(decibri).not.toBeNull();
    expect(decibri?.dependencies).toEqual([]);
    expect(platformPackageCandidates('decibri', decibri?.optionalDependencies ?? [], WIN32_X64)).toEqual([
      '@decibri/decibri-win32-x64-msvc',
    ]);
  });

  it('闭包 + 平台包进入复制清单（集成钉：serialport 依赖与 decibri 平台包缺一即红）', () => {
    const closure = buildDependencyClosure(['serialport', 'decibri'], lookupGraph);
    const base = buildNativeModuleBaseList(closure.modules, NATIVE_MODULES_OUTSIDE_EXTERNAL);
    const list = buildNativeModuleCopyList(closure.metas, base, WIN32_X64);
    for (const mod of [
      'serialport',
      '@serialport/bindings-cpp',
      '@serialport/stream',
      '@serialport/parser-readline',
      'debug',
      'node-gyp-build',
      '@serialport/bindings-interface',
      'decibri',
      '@decibri/decibri-win32-x64-msvc',
    ]) {
      expect(list, `复制清单缺 ${mod}`).toContain(mod);
    }
  });
});

/* ---- 复制后 .node 自检：prebuildify 目录 / 扁平 prebuild / 平台包根 .node ---- */

function flist(module: string, files: string[]): ModuleFileList {
  return { module, files };
}

describe('P1-P1 · 原生二进制要求推导 deriveRequiredNativeBinaries', () => {
  it('prebuildify 目录布局（@serialport/bindings-cpp）：要求目标平台目录内 .node', () => {
    const req = deriveRequiredNativeBinaries([
      flist('@serialport/bindings-cpp', [
        'package.json',
        'prebuilds/win32-x64/@serialport+bindings-cpp.node',
        'prebuilds/darwin-x64+arm64/@serialport+bindings-cpp.node',
        'prebuilds/linux-x64/@serialport+bindings-cpp.node',
      ]),
    ], WIN32_X64);
    expect(req).toEqual([
      {
        module: '@serialport/bindings-cpp',
        prebuildDir: 'prebuilds/win32-x64',
        files: ['prebuilds/win32-x64/@serialport+bindings-cpp.node'],
      },
    ]);
  });

  it('darwin 通用目录 darwin-x64+arm64 同时服务 x64 与 arm64', () => {
    const src = [flist('@serialport/bindings-cpp', [
      'prebuilds/win32-x64/@serialport+bindings-cpp.node',
      'prebuilds/darwin-x64+arm64/@serialport+bindings-cpp.node',
    ])];
    expect(deriveRequiredNativeBinaries(src, { platform: 'darwin', arch: 'arm64' })[0].files).toEqual([
      'prebuilds/darwin-x64+arm64/@serialport+bindings-cpp.node',
    ]);
    expect(deriveRequiredNativeBinaries(src, { platform: 'darwin', arch: 'x64' })[0].files).toEqual([
      'prebuilds/darwin-x64+arm64/@serialport+bindings-cpp.node',
    ]);
  });

  it('扁平 prebuild（better-sqlite3-multiple-ciphers）：要求 prebuilds/<platform>-<arch>.node', () => {
    const req = deriveRequiredNativeBinaries([
      flist('better-sqlite3-multiple-ciphers', [
        'package.json',
        'prebuilds/win32-x64.node',
        'prebuilds/darwin-arm64.node',
      ]),
    ], WIN32_X64);
    expect(req).toEqual([
      {
        module: 'better-sqlite3-multiple-ciphers',
        prebuildDir: 'prebuilds/win32-x64',
        files: ['prebuilds/win32-x64.node'],
      },
    ]);
  });

  it('平台包根目录 .node（@decibri/decibri-win32-x64-msvc）：要求根 .node 全部随包', () => {
    const req = deriveRequiredNativeBinaries([
      flist('@decibri/decibri-win32-x64-msvc', [
        'package.json',
        'decibri.win32-x64-msvc.node',
        'onnxruntime.dll',
        'THIRD-PARTY-NOTICES.md',
      ]),
    ], WIN32_X64);
    expect(req).toEqual([
      {
        module: '@decibri/decibri-win32-x64-msvc',
        prebuildDir: '',
        files: ['decibri.win32-x64-msvc.node'],
      },
    ]);
  });

  it('纯 JS 包（无 .node / 无 prebuilds）→ 不产生要求', () => {
    expect(deriveRequiredNativeBinaries([
      flist('@serialport/stream', ['package.json', 'dist/index.js']),
      flist('debug', ['package.json', 'src/index.js']),
    ], WIN32_X64)).toEqual([]);
  });

  it('有 prebuilds/ 但当前平台无产物 → 仍产生要求（files=[]，复制后自检必红）', () => {
    const req = deriveRequiredNativeBinaries([
      flist('native-thing', ['package.json', 'prebuilds/darwin-arm64/x.node']),
    ], WIN32_X64);
    expect(req).toEqual([
      { module: 'native-thing', prebuildDir: 'prebuilds/win32-x64', files: [] },
    ]);
  });

  it('嵌套 node_modules 内的 .node 不计入本模块要求（避免把依赖算成本体）', () => {
    expect(deriveRequiredNativeBinaries([
      flist('serialport', [
        'package.json',
        'node_modules/@serialport/bindings-cpp/prebuilds/win32-x64/x.node',
      ]),
    ], WIN32_X64)).toEqual([]);
  });

  it('真实 @serialport/bindings-cpp 包内存在 win32-x64 prebuild（布局漂移即红）', () => {
    const dir = join(repoRoot, 'node_modules', '@serialport', 'bindings-cpp');
    const req = deriveRequiredNativeBinaries([
      flist('@serialport/bindings-cpp', recursiveFileList(dir)),
    ], WIN32_X64);
    expect(req).toHaveLength(1);
    expect(req[0].files.some((f) => f.endsWith('.node') && f.includes('prebuilds/win32-x64/'))).toBe(true);
  });

  it.skipIf(!existsSync(join(repoRoot, 'node_modules', '@decibri', 'decibri-win32-x64-msvc')))(
    '真实 @decibri/decibri-win32-x64-msvc 包内存在根 .node（平台包装配钉）',
    () => {
      const req = deriveRequiredNativeBinaries([
        flist('@decibri/decibri-win32-x64-msvc', recursiveFileList(
          join(repoRoot, 'node_modules', '@decibri', 'decibri-win32-x64-msvc'),
        )),
      ], WIN32_X64);
      expect(req[0].files.some((f) => f === 'decibri.win32-x64-msvc.node')).toBe(true);
    },
  );
});

describe('P1-P1 · 复制后必需 .node 自检 findMissingRequiredNativeBinaries', () => {
  const required: RequiredNativeBinary[] = [
    {
      module: '@serialport/bindings-cpp',
      prebuildDir: 'prebuilds/win32-x64',
      files: ['prebuilds/win32-x64/@serialport+bindings-cpp.node'],
    },
    {
      module: '@decibri/decibri-win32-x64-msvc',
      prebuildDir: '',
      files: ['decibri.win32-x64-msvc.node'],
    },
  ];

  it('产物文件齐全 → []', () => {
    expect(findMissingRequiredNativeBinaries(required, [
      flist('@serialport/bindings-cpp', ['package.json', 'prebuilds/win32-x64/@serialport+bindings-cpp.node']),
      flist('@decibri/decibri-win32-x64-msvc', ['package.json', 'decibri.win32-x64-msvc.node', 'onnxruntime.dll']),
    ])).toEqual([]);
  });

  it('任一 .node 缺失 → 点名模块与缺失文件（fail-closed）', () => {
    const missing = findMissingRequiredNativeBinaries(required, [
      flist('@serialport/bindings-cpp', ['package.json', 'dist/index.js']),
      flist('@decibri/decibri-win32-x64-msvc', ['package.json', 'decibri.win32-x64-msvc.node']),
    ]);
    expect(missing).toEqual([
      {
        module: '@serialport/bindings-cpp',
        missingFiles: ['prebuilds/win32-x64/@serialport+bindings-cpp.node'],
        reason: 'missing-files',
      },
    ]);
  });

  it('整个模块未复制（目录为空/被 prune）→ 全部文件记为缺失', () => {
    const missing = findMissingRequiredNativeBinaries(required, []);
    expect(missing.map((m) => m.module)).toEqual(['@serialport/bindings-cpp', '@decibri/decibri-win32-x64-msvc']);
    expect(missing.every((m) => m.reason === 'missing-files')).toBe(true);
  });

  it('files=[]（源包无目标平台 prebuild）→ no-target-prebuild，不因空数组静默通过', () => {
    const missing = findMissingRequiredNativeBinaries([
      { module: 'native-thing', prebuildDir: 'prebuilds/win32-x64', files: [] },
    ], [flist('native-thing', ['package.json', 'prebuilds/linux-x64/x.node'])]);
    expect(missing).toEqual([
      {
        module: 'native-thing',
        missingFiles: ['prebuilds/win32-x64/*.node'],
        reason: 'no-target-prebuild',
      },
    ]);
  });

  it('文件比较大小写不敏感 + 分隔符归一（Windows 产物）', () => {
    expect(findMissingRequiredNativeBinaries(required, [
      flist('@serialport/bindings-cpp', ['PREBUILDS/WIN32-X64/@SERIALPORT+BINDINGS-CPP.NODE']),
      flist('@decibri/decibri-win32-x64-msvc', ['DECIBRI.WIN32-X64-MSVC.NODE']),
    ])).toEqual([]);
  });

  it('错误消息含模块、缺失文件、目标平台、产物目录与「勿在 out/ 内 require」假绿提示', () => {
    const missing = findMissingRequiredNativeBinaries(required, []);
    const msg = buildMissingNativeBinaryMessage(missing, WIN32_X64, 'D:\\proj\\out\\app-win32-x64');
    expect(msg).toContain('@serialport/bindings-cpp');
    expect(msg).toContain('prebuilds/win32-x64/@serialport+bindings-cpp.node');
    expect(msg).toContain('win32-x64');
    expect(msg).toContain('D:\\proj\\out\\app-win32-x64');
    expect(msg).toContain('向上回溯');
    expect(msg).toContain('假绿');
  });
});

describe('P1-P1 · 接线钉：forge.config.js 从元数据推导闭包（不得手抄清单）', () => {
  it('postPackage 调用 buildDependencyClosure(externalModules, readModuleMeta)', () => {
    const src = readFileSync(join(repoRoot, 'forge.config.js'), 'utf8');
    expect(src).toContain('packageGuards.buildDependencyClosure');
    expect(src).toContain('packageGuards.buildMissingDependencyMessage');
    expect(src).toContain('packageGuards.deriveRequiredNativeBinaries');
    expect(src).toContain('packageGuards.findMissingRequiredNativeBinaries');
    expect(src).toContain('packageGuards.buildMissingNativeBinaryMessage');
  });

  it('闭包构造段没有任何手写模块名（serialport/@serialport/decibri）', () => {
    const src = readFileSync(join(repoRoot, 'forge.config.js'), 'utf8');
    const start = src.indexOf('const externalModules = await loadExternalModules();');
    const end = src.indexOf('const platformPackages =');
    expect(start, 'forge.config.js 未找到 external 读取段').toBeGreaterThan(-1);
    expect(end, 'forge.config.js 未找到 platformPackages 推导段').toBeGreaterThan(start);
    const section = stripJsComments(src.slice(start, end));
    for (const name of ['serialport', '@serialport', 'decibri', 'node-pdu']) {
      expect(section, `闭包构造段出现手写模块名 ${name}`).not.toContain(name);
    }
  });

  it('不得出现 const nativeModules = [...] 手写清单', () => {
    const src = readFileSync(join(repoRoot, 'forge.config.js'), 'utf8');
    expect(src).not.toMatch(/const\s+nativeModules\s*=\s*\[/);
  });
});

describe('P1-P1 · THIRD-PARTY-NOTICES：EC20 组件登记', () => {
  const EC20_NOTICES_MODULES = [
    'serialport',
    '@serialport/bindings-cpp',
    '@serialport/stream',
    '@serialport/parser-readline',
    '@serialport/parser-delimiter',
    '@serialport/bindings-interface',
    '@serialport/binding-mock',
    '@serialport/parser-byte-length',
    '@serialport/parser-cctalk',
    '@serialport/parser-inter-byte-timeout',
    '@serialport/parser-packet-length',
    '@serialport/parser-ready',
    '@serialport/parser-regex',
    '@serialport/parser-slip-encoder',
    '@serialport/parser-spacepacket',
    // serialport 的传递运行时依赖（随包复制，必须登记许可证）
    'debug',
    'ms',
    'node-gyp-build',
    'node-pdu',
    'decibri',
  ];

  it('licenses 数组登记全部 EC20 组件（漏登即红）', () => {
    const src = readFileSync(join(repoRoot, 'forge.config.js'), 'utf8');
    const m = /const licenses = \[([\s\S]*?)\];/.exec(src);
    expect(m, 'forge.config.js 未找到 const licenses = [...] 段').not.toBeNull();
    const body = (m as RegExpExecArray)[1];
    for (const mod of EC20_NOTICES_MODULES) {
      expect(body, `licenses 数组缺 ${mod}`).toContain(`['${mod}',`);
    }
  });

  it.each(EC20_NOTICES_MODULES.map((mod) => [mod]))(
    '真实 node_modules 钉：%s 能被 resolveLicenseFile 命中',
    (mod) => {
      const dir = join(repoRoot, 'node_modules', ...mod.split('/'));
      const r = resolveLicenseFile(dir, existsSync);
      expect(r.file, `${mod} 未找到许可证文件；试过：${r.tried.join(' | ')}`).toBeTruthy();
    },
  );

  it('@decibri 平台包无 LICENSE，必须显式登记并随包复制其 THIRD-PARTY-NOTICES.md（不伪造许可证文本）', () => {
    const platformDir = join(repoRoot, 'node_modules', '@decibri', 'decibri-win32-x64-msvc');
    expect(resolveLicenseFile(platformDir, existsSync).file).toBeNull();
    expect(existsSync(join(platformDir, 'THIRD-PARTY-NOTICES.md'))).toBe(true);
    const src = readFileSync(join(repoRoot, 'forge.config.js'), 'utf8');
    expect(src).toContain('@decibri/decibri-win32-x64-msvc');
    expect(src).toContain('THIRD-PARTY-NOTICES.md');
    expect(src).toContain('Apache-2.0');
  });
});

describe('P1-P1 · EC20 驱动目录（用户自备，不伪造驱动）', () => {
  it('resources/ec20-driver/README.md 说明用户自备 Quectel 驱动且再分发需用户裁决', () => {
    const p = join(repoRoot, 'resources', 'ec20-driver', 'README.md');
    expect(existsSync(p), 'resources/ec20-driver/README.md 不存在').toBe(true);
    const text = readFileSync(p, 'utf8');
    expect(text).toContain('Quectel');
    expect(text).toContain('用户');
    expect(text.toLowerCase()).toContain('license');
  });

  it('extraResource 在驱动资产存在前不得包含 ec20-driver（不得凭空随包 ING/驱动）', () => {
    const src = readFileSync(join(repoRoot, 'forge.config.js'), 'utf8');
    const m = /extraResource\s*:\s*\[([\s\S]*?)\]/.exec(src);
    expect(m).not.toBeNull();
    expect((m as RegExpExecArray)[1]).not.toContain('ec20-driver');
  });
});
