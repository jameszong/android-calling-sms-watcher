/**
 * H2（2026-11-19）：辅助 APK 源码与本体随绿色包守卫（任务书
 * docs/开发任务书-辅助APK主动探测与随包源码-2026-11-19.md §3）。
 *
 * 口径：
 * a. forge.config.js 的 packagerConfig.extraResource 同时含 './resources/helper'（APK 本体）
 *    与 './helper-apk'（全量源码/构建脚本/keystore）；
 * b. helper-apk/ 关键源码文件在仓（ExportProvider.java/AndroidManifest.xml/README.md/
 *    build.ps1/debug.keystore）；resources/helper APK 本体存在且 >0；
 * c. prePackage fail-closed：源码缺件、APK 缺失/0 字节、helper-apk/build/ 中间产物存在，
 *    一律中断打包并报可读中文错误（指向 helper-apk/README.md 与任务书）。
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  HELPER_SOURCE_REQUIRED_FILES,
  findMissingHelperAssets,
  findHelperBuildArtifacts,
  buildHelperAssetsErrorMessage,
  buildHelperBuildArtifactsErrorMessage,
} from '../build/packageGuards';

/** 仓内 electron-app 根（真实 fs 钉与源码钉共用，单一出处同 packageGuards.test.ts） */
const repoRoot = join(__dirname, '..');

describe('helperApkPackaging · extraResource 接线钉', () => {
  it("forge.config.js 的 extraResource 同时含 './resources/helper' 与 './helper-apk'", () => {
    const src = readFileSync(join(repoRoot, 'forge.config.js'), 'utf8');
    // 只截取 extraResource 数组字面量段断言，防止模块名出现在注释/别处冒充登记
    const m = /extraResource\s*:\s*\[([\s\S]*?)\]/.exec(src);
    expect(m, 'forge.config.js 未找到 extraResource = [...] 段').not.toBeNull();
    const body = (m as RegExpExecArray)[1];
    expect(body).toContain("'./resources/helper'");
    expect(body).toContain("'./helper-apk'");
  });

  it('prePackage 实际调用 helper 资产守卫（非孤儿守卫）', () => {
    const src = readFileSync(join(repoRoot, 'forge.config.js'), 'utf8');
    expect(src).toContain('packageGuards.findMissingHelperAssets');
    expect(src).toContain('packageGuards.findHelperBuildArtifacts');
    expect(src).toContain('packageGuards.buildHelperAssetsErrorMessage');
    expect(src).toContain('packageGuards.buildHelperBuildArtifactsErrorMessage');
  });
});

describe('helperApkPackaging · 真实仓内资产钉', () => {
  it.each(HELPER_SOURCE_REQUIRED_FILES.map((f) => [f]))(
    'helper-apk/%s 在仓',
    (rel) => {
      expect(existsSync(join(repoRoot, 'helper-apk', ...rel.split('/'))), `helper-apk/${rel} 缺失`).toBe(true);
    },
  );

  it('resources/helper/android-phone-monitor-helper.apk 存在且 >0 字节', () => {
    const apk = join(repoRoot, 'resources', 'helper', 'android-phone-monitor-helper.apk');
    expect(existsSync(apk)).toBe(true);
    expect(statSync(apk).size).toBeGreaterThan(0);
  });

  it('HELPER_SOURCE_REQUIRED_FILES 固定五项（改清单必须同步本钉与任务书）', () => {
    expect([...HELPER_SOURCE_REQUIRED_FILES]).toEqual([
      'src/com/zongxin/androidphonemonitor/helper/ExportProvider.java',
      'AndroidManifest.xml',
      'README.md',
      'build.ps1',
      'debug.keystore',
    ]);
  });
});

describe('helperApkPackaging · findMissingHelperAssets（纯函数表驱动）', () => {
  const FULL = [...HELPER_SOURCE_REQUIRED_FILES];

  it.each<[string, string[], number | null, string[]]>([
    ['齐全 → 通过', FULL, 12_500, []],
    ['缺 ExportProvider.java', FULL.filter((f) => !f.endsWith('.java')), 12_500, [
      'helper-apk/src/com/zongxin/androidphonemonitor/helper/ExportProvider.java',
    ]],
    ['缺 manifest + keystore', FULL.filter((f) => f !== 'AndroidManifest.xml' && f !== 'debug.keystore'), 12_500, [
      'helper-apk/AndroidManifest.xml',
      'helper-apk/debug.keystore',
    ]],
    ['APK 不存在（null）', FULL, null, ['resources/helper/android-phone-monitor-helper.apk']],
    ['APK 0 字节', FULL, 0, ['resources/helper/android-phone-monitor-helper.apk']],
    ['源码全缺 + APK 缺 → 全报（不半路截断）', [], null, [
      'helper-apk/src/com/zongxin/androidphonemonitor/helper/ExportProvider.java',
      'helper-apk/AndroidManifest.xml',
      'helper-apk/README.md',
      'helper-apk/build.ps1',
      'helper-apk/debug.keystore',
      'resources/helper/android-phone-monitor-helper.apk',
    ]],
    ['清单含 build/ 产物不影响源码判定（build 由 findHelperBuildArtifacts 单判）', [...FULL, 'build/base.apk'], 12_500, []],
    ['反斜杠清单同样命中（Windows 形态）', FULL.map((f) => f.replace(/\//g, '\\')), 12_500, []],
  ])('%s', (_n, files, apkBytes, expected) => {
    expect(findMissingHelperAssets(files as string[], apkBytes as number | null)).toEqual(expected);
  });
});

describe('helperApkPackaging · findHelperBuildArtifacts（build/ 中间产物单判）', () => {
  it.each<[string, string[], string[]]>([
    ['无 build/ → 干净', ['src/x/ExportProvider.java', 'README.md'], []],
    ['build/ 顶层目录项也命中', ['build'], ['build']],
    ['build/ 下任意深度命中', ['build/base.apk', 'build/dex/classes.dex', 'src/x.java'], ['build/base.apk', 'build/dex/classes.dex']],
    ['反斜杠形态命中且输出归一为 /', ['build\\base.apk'], ['build/base.apk']],
    ['相似名不误报（builder/、buildSrc/ 不算）', ['builder/x.apk', 'buildSrc/y.java'], []],
  ])('%s', (_n, files, expected) => {
    expect(findHelperBuildArtifacts(files as string[])).toEqual(expected);
  });
});

describe('helperApkPackaging · 错误消息可读性', () => {
  it('资产缺失消息：逐条列路径 + 指向 README 与任务书 + 提示重打包', () => {
    const msg = buildHelperAssetsErrorMessage([
      'helper-apk/AndroidManifest.xml',
      'resources/helper/android-phone-monitor-helper.apk',
    ]);
    expect(msg).toContain('helper-apk/AndroidManifest.xml');
    expect(msg).toContain('resources/helper/android-phone-monitor-helper.apk');
    expect(msg).toContain('helper-apk/README.md');
    expect(msg).toContain('开发任务书-辅助APK主动探测与随包源码-2026-11-19.md');
    expect(msg).toContain('npm run make');
    expect(msg).toContain('共 2 项');
  });

  it('build/ 混入消息：逐条列产物 + 指明 .gitignore 中间产物 + 提示清理', () => {
    const msg = buildHelperBuildArtifactsErrorMessage(['build/base.apk', 'build/dex/classes.dex']);
    expect(msg).toContain('helper-apk/build/base.apk');
    expect(msg).toContain('helper-apk/build/dex/classes.dex');
    expect(msg).toContain('.gitignore');
    expect(msg).toContain('中间产物');
    expect(msg).toContain('共 2 项');
  });
});
