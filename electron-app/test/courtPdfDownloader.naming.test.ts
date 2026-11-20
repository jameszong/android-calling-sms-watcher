/**
 * 法院文书下载命名/防覆盖接线测试（2026-11-20 同名覆盖修复卡）。
 *
 * 生产事故（任务书 §0）：法院 API 把同一文书的连续两页各下发一个同名 PDF，
 * 旧实现整批共用 `_0`（批量把 msgIdx 当 smsId）+ writeFileSync 直接覆盖 ⇒
 * 磁盘只剩后一页，前一页永久丢失。
 *
 * 本套件钉死新契约：
 *   - fetchDocumentList 映射保留 c_wsbh（唯一标识不再丢弃）；
 *   - processCourtLink 同名两项产出两个不同文件，文件名不再含 _0/_77 后缀；
 *   - downloadPdf 对已存在目标**绝不覆盖**，落到 _2；
 *   - 失败（非 200）不得毁掉同目录既有同名文件。
 *
 * 假 https 传输层与 dxqm 测试同模式（vi.mock('node:https')）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const h = vi.hoisted(() => ({
  log: [] as Array<{ url: string; method: string }>,
  respond: (_url: string) => ({ status: 200, body: Buffer.from('{}'), headers: {} as Record<string, string> }),
}));

vi.mock('node:https', () => ({
  default: {
    request: (urlObj: unknown, optionsOrCb: unknown, maybeCb?: unknown) => {
      const options = (typeof optionsOrCb === 'function' ? {} : optionsOrCb) as { method?: string };
      const cb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as (res: unknown) => void;
      const url = String(urlObj);
      h.log.push({ url, method: options?.method || 'GET' });
      const plan = h.respond(url);
      const res = new EventEmitter() as EventEmitter & { statusCode: number; headers: Record<string, string> };
      res.statusCode = plan.status;
      res.headers = plan.headers;
      const req = {
        on: () => req,
        write: () => {},
        destroy: () => {},
        end: () => {
          setImmediate(() => {
            res.emit('data', plan.body);
            res.emit('end');
          });
        },
      };
      cb(res);
      return req;
    },
  },
}));

import { fetchDocumentList, processCourtLink, downloadPdf } from '../src/courtPdfDownloader.js';

const LIST_URL =
  'https://zxfw.court.gov.cn/zxfw/index.html#/pagesAjkj/app/wssd/index?qdbh=Q&sdbh=S&sdsin=I';
const CASE = '（2026）桂0124执异30号';
const PDF_BYTES = Buffer.from('%PDF-1.7\nfake-bytes');

/** 法院列表 API 响应（同名两项复刻事故数据；wsbh 是唯一标识） */
function listResponse(docs: Array<{ c_wsmc: string; wjlj: string; c_wsbh: string }>) {
  return { status: 200, body: Buffer.from(JSON.stringify({ code: 200, data: docs })), headers: {} };
}

let tmpDir = '';
beforeEach(() => {
  h.log.length = 0;
  h.respond = () => ({ status: 200, body: Buffer.from('{}'), headers: {} });
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-naming-'));
});
afterEach(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响断言 */
  }
});

describe('fetchDocumentList：API 映射（假 https）', () => {
  it('每条保留 wsbh（c_wsbh 唯一标识不再丢弃）', async () => {
    h.respond = () =>
      listResponse([
        { c_wsmc: '执行异议申请书', wjlj: 'https://zxfw.court.gov.cn/f/059.pdf', c_wsbh: 'WSBH-059' },
        { c_wsmc: '执行异议申请书', wjlj: 'https://zxfw.court.gov.cn/f/060.pdf', c_wsbh: 'WSBH-060' },
      ]);

    const docs = await fetchDocumentList({ sdbh: 'S', qdbh: 'Q', sdsin: 'I' });
    expect(docs).toHaveLength(2);
    expect(docs[0].wsbh).toBe('WSBH-059');
    expect(docs[1].wsbh).toBe('WSBH-060');
    expect(h.log[0].method).toBe('POST');
  });
});

describe('processCourtLink：同名文书不覆盖（事故复刻钉）', () => {
  it('同名两项产出两个不同文件，文件名带 _1/_2 且无 _0/_77', async () => {
    h.respond = (url) =>
      url.includes('getWsListBySdbhNew')
        ? listResponse([
            { c_wsmc: '执行异议申请书', wjlj: 'https://zxfw.court.gov.cn/f/059.pdf', c_wsbh: 'WSBH-059' },
            { c_wsmc: '执行异议申请书', wjlj: 'https://zxfw.court.gov.cn/f/060.pdf', c_wsbh: 'WSBH-060' },
          ])
        : { status: 200, body: PDF_BYTES, headers: {} };

    const files = await processCourtLink(LIST_URL, tmpDir, CASE, 77);

    expect(files).toHaveLength(2);
    const names = files.map((f) => path.basename(f.filePath));
    expect(new Set(names).size).toBe(2);
    for (const n of names) {
      expect(n).not.toMatch(/_0\.pdf$/);
      expect(n).not.toMatch(/_77\.pdf$/);
    }
    expect(names).toEqual(['执行异议申请书_1.pdf', '执行异议申请书_2.pdf']);
    // 两个文件真实落盘、互不相同（旧实现这里只剩 060 一页）
    for (const f of files) {
      expect(fs.existsSync(f.filePath)).toBe(true);
      expect(f.fileSize).toBe(PDF_BYTES.length);
    }
  });
});

describe('downloadPdf：写盘防覆盖', () => {
  it('目标已存在 → 落 _2 且原文件字节不变（绝不覆盖）', async () => {
    const existing = path.join(tmpDir, '传票.pdf');
    fs.writeFileSync(existing, 'ORIGINAL-KEEP');

    h.respond = () => ({ status: 200, body: PDF_BYTES, headers: {} });
    const out = await downloadPdf('https://zxfw.court.gov.cn/f/x.pdf', '传票.pdf', tmpDir);

    expect(out).not.toBeNull();
    expect(path.basename(out!)).toBe('传票_2.pdf');
    expect(fs.readFileSync(existing, 'utf8')).toBe('ORIGINAL-KEEP');
    expect(fs.readFileSync(out!).toString()).toBe(PDF_BYTES.toString());
  });

  it('下载失败（非 200）→ null，且同目录既有同名文件不被毁', async () => {
    const existing = path.join(tmpDir, '传票.pdf');
    fs.writeFileSync(existing, 'ORIGINAL-KEEP');

    h.respond = () => ({ status: 404, body: Buffer.from(''), headers: {} });
    const out = await downloadPdf('https://zxfw.court.gov.cn/f/x.pdf', '传票.pdf', tmpDir);

    expect(out).toBeNull();
    expect(fs.readFileSync(existing, 'utf8')).toBe('ORIGINAL-KEEP');
  });
});
