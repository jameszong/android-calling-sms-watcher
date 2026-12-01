/**
 * A1 双卡号码 IPC 接线守卫（2026-12-01 法院签收回执 v2 / 双卡号码）。
 *
 * 源码守卫（零运行时副作用：只读源码文本，无网络/无设备/无 DB）：
 *  A. main.js 只注册新通道；旧单号写口已删除；
 *  B. 号码解析单一出处：resolveDeviceOwnNumbers（复数）存在，旧单号薄包装已删除，
 *     adb.getDevicePhoneNumbers 被导入；
 *  C. preload.js 只暴露两条新桥，旧单号桥已删除；
 *  D. types.d.ts 只声明两条新成员与返回形状，旧成员已删除；
 *  E. 设备视图类型（transportRegistry.PhysicalDeviceView）含 ownNumber2 且
 *     listPhysicalDevices 映射 devices.own_number2；
 *  F. devices store 只剩双号写口 setOwnNumbers，旧单号动作已删除。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// 旧面名按片段拼接：本文件本身也在 removedContractSurfaces 的全仓扫描面内。
const LEGACY_CHANNEL = 'device:' + 'ownNumberSet';
const LEGACY_BRIDGE = 'deviceOwn' + 'NumberSet';

describe('A1 双卡号码 IPC 接线守卫', () => {
  it('A. main.js 只注册新通道，旧单号写口已删除', () => {
    const main = readSrc('src/main.js');
    expect(main).toContain("ipcMain.handle('device:ownNumbersSet'");
    expect(main).toContain("ipcMain.handle('device:autoPhoneNumbers'");
    expect(main).not.toContain(`ipcMain.handle('${LEGACY_CHANNEL}'`);
    // 新写口走仓储唯一出处 setOwnNumbers
    expect(main).toMatch(/deviceRepository\.setOwnNumbers\(/);
  });

  it('B. resolveDeviceOwnNumbers 复数解析存在，旧单号薄包装已删除；老 ROM 回落旧单号链', () => {
    const main = readSrc('src/main.js');
    expect(main).toMatch(/async function resolveDeviceOwnNumbers\(/);
    expect(main).not.toMatch(new RegExp('async function resolveDeviceOwn' + 'Number\\s*\\('));
    // 自动取号来自 adb.getDevicePhoneNumbers（不是已删除的旧单号函数）
    expect(main).toMatch(/import\s*\{[^}]*getDevicePhoneNumbers[^}]*\}\s*from\s*'\.\/adb\.js'/);
    expect(main).toMatch(/await getDevicePhoneNumbers\(/);
    // 老 ROM（isub 无 ActiveSubInfoList → []）回落 getDevicePhoneNumber（code1/settings）；
    // 断言限定在 resolver 函数体内，避免误匹配 devicePhoneNumberChannel 的旧通道。
    const start = main.indexOf('async function resolveDeviceOwnNumbers(');
    const end = main.indexOf('function resolvePhoneReadSerial', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const resolver = main.slice(start, end);
    expect(resolver).toMatch(/await getDevicePhoneNumbers\(serial\)/);
    expect(resolver).toMatch(/await getDevicePhoneNumber\(serial\)/);
    // 回落值仍与主链同经 collectOwnPhoneNumbers 清洗（serial 不得冒充号码，上限 2）
    expect(resolver).toMatch(/collectOwnPhoneNumbers\(candidates, 2\)/);
  });

  it('C. preload.js 只暴露两条新桥，旧单号桥已删除', () => {
    const preload = readSrc('src/preload.js');
    expect(preload).toMatch(/deviceOwnNumbersSet\s*:\s*\(input\)\s*=>\s*ipcRenderer\.invoke\('device:ownNumbersSet',\s*input\)/);
    expect(preload).toMatch(/deviceAutoPhoneNumbers\s*:\s*\(input\)\s*=>\s*ipcRenderer\.invoke\('device:autoPhoneNumbers',\s*input\)/);
    expect(preload).not.toMatch(new RegExp(`\\b${LEGACY_BRIDGE}\\s*:`));
  });

  it('D. types.d.ts 只声明两条新成员与返回形状，旧成员已删除', () => {
    const types = readSrc('src/types.d.ts');
    expect(types).toMatch(/\bdeviceOwnNumbersSet\s*:/);
    expect(types).toMatch(/\bdeviceAutoPhoneNumbers\s*:/);
    expect(types).not.toMatch(new RegExp(`\\b${LEGACY_BRIDGE}\\s*:`));
    expect(types).toMatch(/primary:\s*string\s*\|\s*null/);
    expect(types).toMatch(/numbers:\s*Array<\{\s*subId:\s*number;\s*slotIndex:\s*number;\s*number:\s*string\s*\}>/);
  });

  it('E. 设备视图含 ownNumber2 且 registry 映射 devices.own_number2', () => {
    const registry = readSrc('src/deviceIdentity/transportRegistry.ts');
    expect(registry).toMatch(/ownNumber2\?:\s*string\s*\|\s*null/);
    expect(registry).toMatch(/ownNumber2:\s*device\.own_number2\s*\?\?\s*null/);
  });

  it('F. devices store 只剩双号写口 setOwnNumbers，旧单号动作已删除', () => {
    const store = readSrc('src/stores/devices.ts');
    expect(store).toContain('setOwnNumbers');
    expect(store).toContain('deviceOwnNumbersSet');
    expect(store).not.toMatch(new RegExp('function setOwn' + 'Number\\s*\\('));
    expect(store).not.toMatch(new RegExp('^\\s*setOwn' + 'Number,$', 'm'));
  });
});