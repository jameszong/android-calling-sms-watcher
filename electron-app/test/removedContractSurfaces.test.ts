/**
 * 法院签收回执 v1/v2 过渡期契约移除守卫（2026-12-01 B 阶段）。
 *
 * 只删除已无消费者的旧面；本文件对 src/ 与 test/ 做**全仓源码扫描**
 * （docs/ 历史任务书允许保留历史记载，不在扫描面），确保旧名字不再以任何
 * 形式残留（含注释）。
 *
 * 旧名字与旧函数名均按片段拼接，避免守卫自身命中扫描面；
 * 复数新面（setOwnNumbers / resolveDeviceOwnNumbers / resolveReceiptPhones /
 * deviceOwnNumbersSet / device:ownNumbersSet）不得被误伤。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCAN_ROOTS = ['src', 'test'];

/** 旧契约名字（片段拼接，防自命中）。 */
const REMOVED = [
  'courtReceipt' + 'Send',
  'court:' + 'receiptSend',
  'deviceOwn' + 'NumberSet',
  'device:' + 'ownNumberSet',
  'sendManual' + 'Receipt',
  'Manual' + 'ReceiptInput',
  'Manual' + 'ReceiptResult',
];

/** 需要词边界判定的旧函数/动作（前缀不得误伤复数新面）。 */
const REMOVED_WORD_PATTERNS = [
  new RegExp('\\bresolveDeviceOwn' + 'Number\\b'),
  new RegExp('\\bresolveReceipt' + 'Phone\\b'),
  new RegExp('\\bsetOwn' + 'Number\\b'),
  // P2 收口（2026-12-01）：单数兜底已删除，只保留复数 findDeviceWithOwnNumbers
  // （\b 在 Number 与 Numbers 之间不成立，不会误伤复数）。
  new RegExp('\\bfindDeviceWithOwn' + 'Number\\b'),
];

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

const FILES = SCAN_ROOTS.flatMap((rel) => listFiles(path.join(ROOT, rel)));

describe('法院签收回执过渡期契约已整链移除', () => {
  it('src/ 与 test/ 无旧 IPC/preload/types/内核名字残留', () => {
    const hits: string[] = [];
    for (const file of FILES) {
      const text = fs.readFileSync(file, 'utf8');
      for (const token of REMOVED) {
        if (text.includes(token)) hits.push(`${path.relative(ROOT, file)}: ${token}`);
      }
      for (const re of REMOVED_WORD_PATTERNS) {
        if (re.test(text)) hits.push(`${path.relative(ROOT, file)}: ${re.source}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('SettingsPage 无补签收 UI 残留', () => {
    const page = fs.readFileSync(path.join(ROOT, 'src/components/SettingsPage.vue'), 'utf8');
    expect(page).not.toContain('补签收');
    expect(page).not.toContain('receiptUrl');
    expect(page).not.toContain('onReceiptSend');
  });
});