/**
 * B 卡（2026-12-01 法院签收回执 v2）批量下载接线守卫。
 *
 * 零运行时副作用（只读源码文本）：
 *  - main.js batch handler 只装配依赖 + 调 service + 发既有事件，不再直接下载/签收；
 *  - types.d.ts 的批量返回声明含 receipts 契约；
 *  - ipcGuards 不再为 batchDownloadCourtPdfs 登记内存查询 grandfather。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MEMORY_QUERY_GRANDFATHER } from '../eslint-rules/ipcGuards.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('B 卡批量下载接线守卫', () => {
  it('main.js handler 只装配依赖并调 runBatchCourtDownload，不再直接 processCourtLink/内存整形', () => {
    const main = readSrc('src/main.js');
    const start = main.indexOf('async function batchDownloadCourtPdfs');
    const end = main.indexOf("ipcMain.handle('batchDownloadCourtPdfs'", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = main.slice(start, end);

    expect(body).toContain('runBatchCourtDownload');
    expect(body).toContain('sendReceipt: sendReceiptForSdbh');
    expect(body).toContain('resolveDeviceOwnNumbers');
    expect(body).toContain("mainWindow.webContents.send('subpoena-downloaded'");
    expect(body).not.toMatch(/processCourtLink\s*\(/);
    expect(body).not.toMatch(/\.map\(|\.filter\(|new Set\(/);
  });

  it('types.d.ts 批量返回声明含 receipts 契约（status 三态 + skipped）', () => {
    const types = readSrc('src/types.d.ts');
    const start = types.indexOf('batchDownloadCourtPdfs:');
    expect(start).toBeGreaterThan(-1);
    const block = types.slice(start, types.indexOf('repairMissingCourtDocuments', start));
    expect(block).toMatch(/receipts\?:/);
    expect(block).toMatch(/'sent' \| 'failed' \| 'skipped_partial'/);
    expect(block).toMatch(/skipped\?: boolean/);
    expect(block).toMatch(/lastError\?: string/);
  });

  it('ipcGuards 不再登记 batchDownloadCourtPdfs 的内存查询 grandfather', () => {
    expect(Object.prototype.hasOwnProperty.call(MEMORY_QUERY_GRANDFATHER, 'batchDownloadCourtPdfs')).toBe(false);
  });
});