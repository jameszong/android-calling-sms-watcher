/**
 * B5（老机型兼容，2026-11-13）：src/helper/helperInstaller.ts 单测（零真机零 adb 子进程
 * 零真实文件系统）。
 *
 * 四层各钉一件事：
 *  a) resolveHelperApkPath/helperApkCandidates：打包/dev 两布局与优先级、空根跳过、
 *     存在性探测抛错的回退（全部存在性注入，不触真实 fs）；
 *  b) helperApkInfo：sha256/size 读数（readFile 假件 + 测试端独立算哈希交叉核对）、
 *     缺 APK/读取失败的错误形态（结构化、不抛）；
 *  c) installHelper/openHelperSettings：命令 argv **数组逐元素钉**（serial/子命令/超时秒、
 *     含空格中文路径保持单元素 = 无 shell 拼接的构造性证明）、Success/Failure/timeout/
 *     空输出/throw 五态错误文案、前置两闸（无通道/缺 APK 时**零 adb 调用**）；
 *  d) 红线钉：安装源唯一 = 随包候选（签名单参、main.js 注册点只转 input.target、
 *     forge extraResource 与本模块候选目录名同源、包名 import 自 helperClient 非手抄）。
 */
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import {
  HELPER_APK_FILE_NAME,
  HELPER_RESOURCE_SUBDIR,
  initHelperInstaller,
  helperApkCandidates,
  resolveHelperApkPath,
  helperApkInfo,
  resolveTargetSerial,
  installHelper,
  openHelperSettings,
  parseInstallOutput,
  parseOpenSettingsOutcome,
  type HelperInstallerHost,
} from '../../src/helper/helperInstaller';
import { HELPER_PACKAGE, type HelperRunAdb } from '../../src/helper/helperClient';

const ROOT = path.resolve(__dirname, '..', '..');
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/* ==================== 假件 host ==================== */

const RP = path.join('D:', 'pkg'); // 打包态根（resourcesPath）
const AP = path.join('D:', 'repo', 'electron-app'); // dev 态根（app.getAppPath()）
const PACKAGED = path.join(RP, 'helper', HELPER_APK_FILE_NAME);
const DEV = path.join(AP, 'resources', 'helper', HELPER_APK_FILE_NAME);

interface Harness {
  calls: Array<{ serial: string; args: string[]; timeoutSec?: number }>;
  /** 本例 adb 假件的返回（默认 exit0 + Success） */
  adb: { ok: boolean; output: string };
  /** 设为 Error 让注入的 runAdb 抛错（执行失败路径） */
  adbThrow?: Error;
}

interface HostOverrides extends Partial<HelperInstallerHost> {
  /** 假文件系统：仅这些绝对路径 existsSync=true */
  existing?: string[];
}

function setupHost(over: HostOverrides = {}): Harness {
  const { existing: existingList = [], ...hostOver } = over;
  const existing = new Set(existingList);
  const h: Harness = { calls: [], adb: { ok: true, output: 'Performing Streamed Install\nSuccess' } };
  const runAdb: HelperRunAdb = async (serial, args, timeoutSec) => {
    h.calls.push({ serial, args, timeoutSec });
    if (h.adbThrow) throw h.adbThrow;
    return h.adb;
  };
  const host: HelperInstallerHost = {
    isKnownCanonicalId: (id: string) => id.startsWith('canon-'),
    resolveActiveTransport: (canonicalId: string) =>
      canonicalId === 'canon-offline' ? null : 'SERIAL-1',
    runAdb,
    resourcesPath: () => RP,
    appPath: () => AP,
    existsSync: (p: string) => existing.has(p),
    readFile: async () => Buffer.from('APK-BYTES'),
    ...hostOver,
  };
  initHelperInstaller(host);
  return h;
}

/* ==================== a) 随包 APK 两布局 ==================== */

describe('helperInstaller · resolveHelperApkPath 两布局（存在性注入）', () => {
  it('打包态候选 = resourcesPath/helper/<apk>（extraResource 落地点）', () => {
    setupHost({ existing: [PACKAGED] });
    expect(resolveHelperApkPath()).toBe(PACKAGED);
    expect(helperApkCandidates()).toEqual([PACKAGED, DEV]); // 打包态在前，dev 兜后
  });

  it('dev 态候选 = appPath/resources/helper/<apk>（仓内构建产物）', () => {
    setupHost({ existing: [DEV] });
    expect(resolveHelperApkPath()).toBe(DEV);
  });

  it('两候选都在 ⇒ 打包态优先（顺序即优先级）', () => {
    setupHost({ existing: [DEV, PACKAGED] }); // 集合乱序插入，优先级由候选序决定
    expect(resolveHelperApkPath()).toBe(PACKAGED);
  });

  it('都不存在 ⇒ null（缺 APK 是事实，不是异常）', () => {
    setupHost();
    expect(resolveHelperApkPath()).toBeNull();
  });

  it('resourcesPath 空/appPath null ⇒ 对应候选整条缺席（不拼出相对路径）', () => {
    setupHost({ resourcesPath: () => '   ', appPath: () => null });
    expect(helperApkCandidates()).toEqual([]);
    expect(resolveHelperApkPath()).toBeNull();
  });

  it('existsSync 对第一候选抛错 ⇒ 跳过继续探第二候选（坏挂载韧性）', () => {
    setupHost({
      existing: [DEV],
      existsSync: (p: string) => {
        if (p === PACKAGED) throw new Error('EACCES');
        return p === DEV;
      },
    });
    expect(resolveHelperApkPath()).toBe(DEV);
  });

  it('文件名常量 = 构建契约（helper-apk/build.ps1 产物名）', () => {
    expect(HELPER_APK_FILE_NAME).toBe('android-phone-monitor-helper.apk');
    expect(HELPER_RESOURCE_SUBDIR).toBe('helper');
  });
});

/* ==================== b) helperApkInfo ==================== */

describe('helperInstaller · helperApkInfo（检测）', () => {
  it('ok 形态：path/size/sha256（哈希测试端独立复算交叉核对）', async () => {
    setupHost({ existing: [PACKAGED] });
    const r = await helperApkInfo();
    expect(r).toEqual({
      ok: true,
      path: PACKAGED,
      size: Buffer.byteLength('APK-BYTES'),
      sha256: createHash('sha256').update(Buffer.from('APK-BYTES')).digest('hex'),
    });
  });

  it('缺 APK ⇒ {ok:false,error} 结构化（提示重新构建/安装包不完整），不 throw', async () => {
    setupHost();
    const r = await helperApkInfo();
    expect(r.ok).toBe(false);
    expect(r.error).toContain('未找到随包辅助 APK');
    expect(r.error).toContain(HELPER_APK_FILE_NAME);
    expect(r.path).toBeUndefined();
  });

  it('存在但读取抛错 ⇒ ok:false 且仍带 path（排障要看它找对了哪）', async () => {
    setupHost({ existing: [PACKAGED], readFile: async () => { throw new Error('EBUSY'); } });
    const r = await helperApkInfo();
    expect(r.ok).toBe(false);
    expect(r.path).toBe(PACKAGED);
    expect(r.error).toContain('EBUSY');
  });
});

/* ==================== c) 选路 ==================== */

describe('helperInstaller · resolveTargetSerial（registry 复用口径）', () => {
  it('canonical 且有 active 通道 ⇒ 执行瞬间的 transport serial', () => {
    setupHost();
    expect(resolveTargetSerial('canon-A')).toBe('SERIAL-1');
  });

  it('canonical 但暂无通道 ⇒ null（绝不猜旧 serial）', () => {
    setupHost();
    expect(resolveTargetSerial('canon-offline')).toBeNull();
  });

  it('裸 serial 原样透传（legacy 表格/调试输入），两端空白剥离', () => {
    setupHost();
    expect(resolveTargetSerial('192.168.1.9:5555')).toBe('192.168.1.9:5555');
    expect(resolveTargetSerial('  R5CN90784DH  ')).toBe('R5CN90784DH');
  });

  it.each([[null], [undefined], [''], ['   '], [42], [{}]])('非法入参 %p ⇒ null', (bad) => {
    setupHost();
    expect(resolveTargetSerial(bad)).toBeNull();
  });
});

/* ==================== d) installHelper ==================== */

describe('helperInstaller · installHelper 命令面与成败判据', () => {
  it('命令 argv 逐元素钉：install -r <随包 apk>，timeout 120s，serial 独立参数', async () => {
    const h = setupHost({ existing: [PACKAGED] });
    const r = await installHelper('canon-A');
    expect(r).toEqual({ ok: true, apkPath: PACKAGED });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].serial).toBe('SERIAL-1');
    expect(h.calls[0].args).toEqual(['install', '-r', PACKAGED]);
    expect(h.calls[0].timeoutSec).toBe(120);
  });

  it('含空格与中文的 APK 路径保持**单个数组元素**（无 shell 拼接的构造性证明）', async () => {
    const pkgRoot = path.join('C:', 'Program Files', '我的 工具 包');
    const spaced = path.join(pkgRoot, 'helper', HELPER_APK_FILE_NAME);
    const h = setupHost({ resourcesPath: () => pkgRoot, appPath: () => null, existing: [spaced] });
    const r = await installHelper('SERIAL-X'); // 裸 serial 直连分支
    expect(r.ok).toBe(true);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].serial).toBe('SERIAL-X');
    expect(h.calls[0].args).toHaveLength(3);
    expect(h.calls[0].args[2]).toBe(spaced);
  });

  it('Success 判据覆盖流式安装两行输出（Performing Streamed Install\\nSuccess）', async () => {
    setupHost({ existing: [PACKAGED] });
    const r = await installHelper('canon-A');
    expect(r.ok).toBe(true);
  });

  it('exit 0 但 Failure ⇒ ok:false（文本权威，不信退出码——旧 adb 坑）', async () => {
    const h = setupHost({ existing: [PACKAGED] });
    h.adb = { ok: true, output: 'Failure [INSTALL_FAILED_OLDER_SDK: Failed to parse test apk]' };
    const r = await installHelper('canon-A');
    expect(r.ok).toBe(false);
    expect(r.apkPath).toBe(PACKAGED);
    expect(r.error).toContain('INSTALL_FAILED_OLDER_SDK');
  });

  it('错误摘要取首个有效行且剥 \\r（CRLF 原文不进 IPC 回显）', async () => {
    const h = setupHost({ existing: [PACKAGED] });
    h.adb = { ok: false, output: '\r\nFailure [INSTALL_FAILED_ABORTED: User rejected permissions]\r\n尾部噪声' };
    const r = await installHelper('canon-A');
    expect(r.error).toBe('安装失败：Failure [INSTALL_FAILED_ABORTED: User rejected permissions]');
  });

  it('超时（适配器 Command timeout）⇒ 指路文案含 120s', async () => {
    const h = setupHost({ existing: [PACKAGED] });
    h.adb = { ok: false, output: 'Command timeout' };
    const r = await installHelper('canon-A');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('安装超时（120s）');
  });

  it('空输出失败 ⇒ 诚实「adb 无输出」', async () => {
    const h = setupHost({ existing: [PACKAGED] });
    h.adb = { ok: false, output: '' };
    const r = await installHelper('canon-A');
    expect(r.error).toBe('安装失败（adb 无输出）');
  });

  it('runAdb 抛错（spawn ENOENT 类）⇒ ok:false 执行失败，不 reject', async () => {
    const h = setupHost({ existing: [PACKAGED] });
    h.adbThrow = new Error('spawn adb ENOENT');
    const r = await installHelper('canon-A');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('spawn adb ENOENT');
  });

  it('无通道 ⇒ 「设备离线或暂无可用通道」且**零 adb 调用**（前置闸不烧命令）', async () => {
    const h = setupHost({ existing: [PACKAGED] });
    const r = await installHelper('canon-offline');
    expect(r).toEqual({ ok: false, error: '设备离线或暂无可用通道' });
    expect(h.calls).toHaveLength(0);
  });

  it('缺随包 APK ⇒ 结构化错误且**零 adb 调用**；与无通道并存的闸序=先通道后 APK', async () => {
    const h = setupHost(); // existing 空
    const r = await installHelper('canon-A');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('未找到随包辅助 APK');
    expect(h.calls).toHaveLength(0);
    const r2 = await installHelper('canon-offline'); // 离线优先报「设备离线」
    expect(r2.error).toBe('设备离线或暂无可用通道');
  });
});

/* ==================== e) 纯谓词表驱动 ==================== */

describe('helperInstaller · parseInstallOutput 纯谓词', () => {
  it.each([
    ['Success', true],
    ['Performing Streamed Install\nSuccess', true],
    ['Success\r', true],
    ['', false],
    ['Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]', false],
    ['adb: failed to stat x: No such file or directory', false],
    ['Command timeout', false],
    ['success', false], // 大小写敏感：设备回显权威形态是 'Success'
  ] as Array<[string, boolean]>)('%p ⇒ %p', (output, want) => {
    expect(parseInstallOutput(output)).toBe(want);
  });
});

describe('helperInstaller · parseOpenSettingsOutcome 纯谓词（Error 优先于 exit code）', () => {
  it('Starting: Intent ⇒ null（成功）', () => {
    expect(parseOpenSettingsOutcome({
      ok: true,
      output: 'Starting: Intent { act=android.settings.APPLICATION_DETAILS_SETTINGS dat=package:x }',
    })).toBeNull();
  });
  it('exit 0 但 Error: ⇒ 失败摘要（am 的 shell 包装 exit 码不可靠）', () => {
    const msg = parseOpenSettingsOutcome({ ok: true, output: 'Error: Activity not started, unable to resolve Intent' }) ?? '';
    expect(msg).toContain('打开授权页失败');
    expect(msg).toContain('unable to resolve Intent');
  });
  it('exit 非 0 有文本 ⇒ 摘要；无文本 ⇒ 设备无响应句', () => {
    expect(parseOpenSettingsOutcome({ ok: false, output: 'error: device offline' })).toContain('device offline');
    expect(parseOpenSettingsOutcome({ ok: false, output: '   \n ' })).toBe('设备无响应或命令超时，未能打开授权页');
  });
});

/* ==================== f) openHelperSettings ==================== */

describe('helperInstaller · openHelperSettings（打开授权页）', () => {
  it('命令 argv 逐元素钉：am start APPLICATION_DETAILS_SETTINGS package:<HELPER_PACKAGE>，timeout 10s', async () => {
    const h = setupHost();
    h.adb = { ok: true, output: 'Starting: Intent { act=android.settings.APPLICATION_DETAILS_SETTINGS dat=package:com.zongxin... }' };
    const r = await openHelperSettings('canon-A');
    expect(r).toEqual({ ok: true });
    expect(h.calls[0].serial).toBe('SERIAL-1');
    expect(h.calls[0].args).toEqual([
      'shell', 'am', 'start',
      '-a', 'android.settings.APPLICATION_DETAILS_SETTINGS',
      '-d', `package:${HELPER_PACKAGE}`,
    ]);
    expect(h.calls[0].timeoutSec).toBe(10);
  });

  it('被拦截（Error:）⇒ ok:false + 原文摘要', async () => {
    const h = setupHost();
    h.adb = { ok: true, output: 'Error: Activity class does not exist.' };
    const r = await openHelperSettings('canon-A');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('Activity class does not exist');
  });

  it('无通道 ⇒ 同 install 的闸与文案，零 adb 调用', async () => {
    const h = setupHost();
    const r = await openHelperSettings('canon-offline');
    expect(r).toEqual({ ok: false, error: '设备离线或暂无可用通道' });
    expect(h.calls).toHaveLength(0);
  });
});

/* ==================== g) 红线钉（安装源唯一 / 五层接线） ==================== */

describe('helperInstaller · 红线与接线', () => {
  it('安装/开授权页签名只收 target 一个参数（渲染层路径无处传入）', () => {
    expect(installHelper.length).toBe(1);
    expect(openHelperSettings.length).toBe(1);
    // 服务源码里 install 的 argv 仅由 resolveHelperApkPath 产物构成（无第二个路径入参）
    const src = readSrc('src/helper/helperInstaller.ts');
    expect(src).toMatch(/export async function installHelper\(target: unknown\)/);
    expect(src).toMatch(/await host\.runAdb\(serial, \['install', '-r', apkPath\]/);
    expect(src).toMatch(/const apkPath = resolveHelperApkPath\(\);/);
  });

  it('包名同源：helperInstaller 从 helperClient import，不手抄第二串', () => {
    const src = readSrc('src/helper/helperInstaller.ts');
    expect(src).toMatch(/import \{[^}]*HELPER_PACKAGE[^}]*\} from '\.\/helperClient'/);
    // 本模块正文除 import 外不再出现包名字面量（-d 参数用模板串引用常量）
    const literals = src.split('\n').filter((l) => l.includes(HELPER_PACKAGE) && !l.trimStart().startsWith('*') && !l.includes('import'));
    expect(literals.every((l) => l.includes('${HELPER_PACKAGE}') || l.includes("from './helperClient'"))).toBe(true);
  });

  it('main.js 三个注册点薄转发：只传 input && input.target（apkInfo 无参），异常转 {ok:false,error}', () => {
    const main = readSrc('src/main.js');
    expect(main).toMatch(/ipcMain\.handle\('helper:apkInfo', async \(\) => \{[^}]*helperApkInfo\(\)/);
    expect(main).toMatch(/ipcMain\.handle\('helper:install', async \(_e, input\) => \{[^}]*installHelper\(input && input\.target\)/);
    expect(main).toMatch(/ipcMain\.handle\('helper:openSettings', async \(_e, input\) => \{[^}]*openHelperSettings\(input && input\.target\)/);
  });

  it('preload/types 五层对：三桥都在且 types 用 type-only 转发形状', () => {
    const preload = readSrc('src/preload.js');
    expect(preload).toContain("ipcRenderer.invoke('helper:apkInfo')");
    expect(preload).toContain("ipcRenderer.invoke('helper:install', input)");
    expect(preload).toContain("ipcRenderer.invoke('helper:openSettings', input)");
    const types = readSrc('src/types.d.ts');
    expect(types).toMatch(/helperApkInfo: \(\) => Promise<_HelperApkInfo>/);
    expect(types).toMatch(/helperInstall: \(input: \{ target: string \}\) => Promise<_HelperInstallResult>/);
    expect(types).toMatch(/helperOpenSettings: \(input: \{ target: string \}\) => Promise<_HelperOpenSettingsResult>/);
    expect(types).toMatch(/HelperApkInfo as _HelperApkInfo[\s\S]{0,200}from '\.\/helper\/helperInstaller'/);
  });

  it('forge extraResource 打包 ./resources/helper 且随包 APK 在仓（dev/打包两候选的地基）', () => {
    const forge = readSrc('forge.config.js');
    expect(forge).toMatch(/extraResource: \[[^\]]*'\.\/resources\/helper'/);
    expect(fs.existsSync(path.join(ROOT, 'resources', 'helper', HELPER_APK_FILE_NAME))).toBe(true);
  });
});
