/**
 * A2 接线守卫（2026-12-01 法院签收回执 v2 / 双卡 + 证件号兜底）。
 *
 * 源码守卫（零运行时副作用：只读源码文本，无网络/无设备/无 DB）：
 *  A. main.js 两个实时注入点（canonical/legacy）与 EC20 适配器都改为
 *     `resolveReceiptPhones`，且指向 A1 复数解析 resolveDeviceOwnNumbers；
 *  B. deviceMonitor.js 采集端口改复数，processCourtLinks 透传 `resolveReceiptPhones`；
 *  C. courtPdfDownloader.js 把 smsContent 交给 runAutoReceipts，号码注入只用复数
 *     resolveReceiptPhones（A1 单值兼容包装已删除）；
 *  D. courtReceipt.ts：共享内核 sendReceiptForSdbh / VerifyInput / isCheckSuccess 存在，
 *     verify_result 取值域含 no_credential；
 *  E. courtReceiptService：findLatestSmsDeviceIdBySdbh 带 smsContent、导出 getSmsContentById；
 *  F. 新 SQL 文件 partyQuery.ts 已登记 domainGrepGuard 白名单。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('A2 法院签收回执 v2 接线守卫', () => {
  it('A. main.js 三处实时注入改为复数解析', () => {
    const main = readSrc('src/main.js');
    const matches = main.match(
      /resolveReceiptPhones:\s*\(serial\)\s*=>\s*resolveDeviceOwnNumbers\(serial\)/g,
    );
    expect(matches).toHaveLength(2);
    expect(main).toMatch(
      /resolveReceiptPhones:\s*\(\)\s*=>\s*resolveDeviceOwnNumbers\(`ec20:\$\{ctx\.imei\}`\)/,
    );
    // 旧单值注入不得再出现在实时链
    expect(main).not.toMatch(new RegExp('resolveReceipt' + 'Phone\\s*:'));
  });

  it('B. deviceMonitor.js 采集端口改复数并透传给法院管线', () => {
    const monitor = readSrc('src/deviceMonitor.js');
    expect(monitor).toMatch(/this\.resolveReceiptPhones\s*=/);
    expect(monitor).toMatch(/resolveReceiptPhones:\s*this\.resolveReceiptPhones/);
    expect(monitor).toMatch(/this\.resolveReceiptPhones\(serial\)/);
    expect(monitor).not.toMatch(new RegExp('this\\.resolveReceipt' + 'Phone\\b'));
  });

  it('C. courtPdfDownloader.js 传 smsContent + 仅复数注入（单值兼容已删除）', () => {
    const dl = readSrc('src/courtPdfDownloader.js');
    expect(dl).toMatch(/resolveReceiptPhones\?:\s*\(\)\s*=>\s*string\[\]\|Promise<string\[\]>/);
    expect(dl).toMatch(/const resolvePhones = opts\.resolveReceiptPhones;/);
    expect(dl).not.toMatch(new RegExp('resolveReceipt' + 'Phone\\b'));
    expect(dl).toMatch(/smsContent,\s*\n\s*enabled: opts\.receipt === true/);
  });

  it('D. courtReceipt.ts：共享内核/候选序列/新结果值', () => {
    const receipt = readSrc('src/courtReceipt.ts');
    expect(receipt).toMatch(/export async function sendReceiptForSdbh\(/);
    expect(receipt).toMatch(/export interface VerifyInput\s*\{/);
    expect(receipt).toMatch(/export interface VerifyCandidate\s*\{/);
    expect(receipt).toMatch(/export function isCheckSuccess\(/);
    expect(receipt).toMatch(/'no_credential'/);
    expect(receipt).toMatch(/findFallbackOwnNumbers/);
    // 旧单值入口已删除；号码兜底只保留复数 findFallbackOwnNumbers 注入
    expect(receipt).not.toMatch(/findFallbackOwnNumber\s*:/);
  });

  it('E. courtReceiptService：最新短信命中带正文 + 正文按 id 读取', () => {
    const svc = readSrc('src/db/courtReceiptService.ts');
    expect(svc).toMatch(/smsContent:\s*string\s*\|\s*null/);
    expect(svc).toMatch(/SELECT id, device_id, content FROM sms/);
    expect(svc).toMatch(/export function getSmsContentById\(/);
  });

  it('F. partyQuery.ts 已登记 domainGrepGuard 白名单', () => {
    const guard = readSrc('test/db/domainGrepGuard.test.ts');
    expect(guard).toMatch(/path\.join\('db', 'partyQuery\.ts'\)/);
  });
});