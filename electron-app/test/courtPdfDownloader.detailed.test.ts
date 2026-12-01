/**
 * 法院下载管线 detailed 契约测试（法院签收回执卡，2026-12-01；任务书 §3.5 / §5.4）。
 *
 * 覆盖：
 *  - extractUrlParams 增加 mm（普通 query 与 SPA hash 双形态；无 mm → null）；
 *  - fetchDocumentList body 仅在 mm 非空时透传；
 *  - processCourtLinkDetailed 的 kind/expected/downloaded/complete（wssd/dxqm/unknown）；
 *  - 旧 processCourtLink / checkAndProcessCourtLinks 签名与行为不变（薄包装）。
 *
 * 假 https 传输层与既有 naming/dxqm 测试同模式（vi.mock('node:https')），零真实网络。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

interface ReqLog {
  url: string;
  method: string;
  body: string;
  headers?: Record<string, string>;
}

const h = vi.hoisted(() => ({
  log: [] as ReqLog[],
  respond: (_url: string) =>
    ({ status: 200, body: Buffer.from('{}'), headers: {} as Record<string, string> }),
}));

vi.mock('node:https', () => ({
  default: {
    request: (urlObj: unknown, optionsOrCb: unknown, maybeCb?: unknown) => {
      const options = (typeof optionsOrCb === 'function' ? {} : optionsOrCb) as {
        method?: string;
        headers?: Record<string, string>;
      };
      const cb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as (res: unknown) => void;
      const url = String(urlObj);
      const entry: ReqLog = { url, method: options?.method || 'GET', body: '', headers: options?.headers };
      h.log.push(entry);
      const plan = h.respond(url);
      const res = new EventEmitter() as EventEmitter & {
        statusCode: number;
        headers: Record<string, string>;
      };
      res.statusCode = plan.status;
      res.headers = plan.headers;
      const req = {
        on: () => req,
        write: (chunk: unknown) => {
          entry.body += String(chunk);
        },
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

import {
  extractUrlParams,
  fetchDocumentList,
  processCourtLink,
  processCourtLinkDetailed,
  checkAndProcessCourtLinksDetailed,
  redactCourtUrl,
} from '../src/courtPdfDownloader.js';

const PDF_BYTES = Buffer.from('%PDF-1.7\nfake-detail-bytes');
const WSSD_URL =
  'https://zxfw.court.gov.cn/zxfw/index.html#/pagesAjkj/app/wssd/index?qdbh=Q1&sdbh=S1&sdsin=I1';
const DXQM_URL =
  'https://zxfw.court.gov.cn/zxfw/index.html#/pagesOther/pc/dxqm/index?id=abc123';
const UNKNOWN_URL = 'https://zxfw.court.gov.cn/zxfw/index.html#/pagesAjkj/app/other/index?x=1';

function listResponse(docs: Array<{ c_wsmc: string; wjlj: string; c_wsbh?: string }>) {
  return {
    status: 200,
    body: Buffer.from(JSON.stringify({ code: 200, data: docs })),
    headers: {} as Record<string, string>,
  };
}

function emptyListResponse() {
  return { status: 200, body: Buffer.from(JSON.stringify({ code: 200, data: [] })), headers: {} };
}

let tmpDir = '';
beforeEach(() => {
  h.log.length = 0;
  h.respond = () => ({ status: 200, body: Buffer.from('{}'), headers: {} });
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-court-detailed-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* 忽略 Windows 句柄延迟 */
  }
});

/** 捕获 console.log/warn/error 全部输出（断言日志不含敏感 URL 参数）。 */
function captureConsole(): string[] {
  const lines: string[] = [];
  for (const level of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(
        args
          .map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.message : String(a)))
          .join(' '),
      );
    });
  }
  return lines;
}

function listCalls() {
  return h.log.filter((l) => l.url.includes('getWsListBySdbhNew'));
}

describe('extractUrlParams：mm 解析（原三参契约保留）', () => {
  it('普通 query 带 mm → 四键，mm 原样', () => {
    expect(extractUrlParams('https://zxfw.court.gov.cn/x?qdbh=Q&sdbh=S&sdsin=I&mm=1234')).toEqual({
      sdbh: 'S',
      qdbh: 'Q',
      sdsin: 'I',
      mm: '1234',
    });
  });

  it('SPA hash 路由带 mm → 四键', () => {
    expect(extractUrlParams(WSSD_URL + '&mm=7788')).toEqual({
      sdbh: 'S1',
      qdbh: 'Q1',
      sdsin: 'I1',
      mm: '7788',
    });
  });

  it('无 mm → mm=null（原三参调用方解构不受影响）', () => {
    const params = extractUrlParams(WSSD_URL) as { sdbh: string; qdbh: string; sdsin: string; mm: string | null };
    expect(params).toEqual({ sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1', mm: null });
    const { sdbh, qdbh, sdsin } = params;
    expect({ sdbh, qdbh, sdsin }).toEqual({ sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1' });
  });

  it('dxqm 链接仍不命中列表参数（返回 null，由 extractDxqmParams 专管）', () => {
    expect(extractUrlParams(DXQM_URL)).toBeNull();
  });

  it('缺参 → null', () => {
    expect(extractUrlParams('https://zxfw.court.gov.cn/x?sdbh=S&qdbh=Q')).toBeNull();
  });
});

describe('fetchDocumentList：mm 只在非空时进 body', () => {
  it('params.mm 非空 → POST body 含 mm', async () => {
    h.respond = () => emptyListResponse();
    await fetchDocumentList({ sdbh: 'S', qdbh: 'Q', sdsin: 'I', mm: '1234' });
    const body = JSON.parse(listCalls()[0].body);
    expect(body).toEqual({ sdbh: 'S', qdbh: 'Q', sdsin: 'I', mm: '1234' });
  });

  it('params.mm 缺失/null/空串 → body 不含 mm 键（行为不变）', async () => {
    h.respond = () => emptyListResponse();
    await fetchDocumentList({ sdbh: 'S', qdbh: 'Q', sdsin: 'I' });
    await fetchDocumentList({ sdbh: 'S', qdbh: 'Q', sdsin: 'I', mm: null });
    await fetchDocumentList({ sdbh: 'S', qdbh: 'Q', sdsin: 'I', mm: '' });
    for (const call of listCalls()) {
      expect(Object.prototype.hasOwnProperty.call(JSON.parse(call.body), 'mm')).toBe(false);
    }
  });

  it('列表请求带统一浏览器头（API_HEADERS 单一出处 courtApi.ts）', async () => {
    h.respond = () => emptyListResponse();
    await fetchDocumentList({ sdbh: 'S', qdbh: 'Q', sdsin: 'I' });
    const headers = listCalls()[0].headers ?? {};
    expect(headers['Origin']).toBe('https://zxfw.court.gov.cn');
    expect(headers['Referer']).toBe('https://zxfw.court.gov.cn/zxfw/');
    expect(headers['Content-Type']).toBe('application/json');
    expect(String(headers['User-Agent'])).toContain('Chrome/135');
  });
});

describe('processCourtLinkDetailed：wssd expected/downloaded/complete', () => {
  it('两文件全成功 → expected=2 downloaded=2 complete=true，params 含 mm', async () => {
    h.respond = (url) =>
      url.includes('getWsListBySdbhNew')
        ? listResponse([
            { c_wsmc: '受理通知书', wjlj: 'https://zxfw.court.gov.cn/f/1.pdf', c_wsbh: 'W1' },
            { c_wsmc: '传票', wjlj: 'https://zxfw.court.gov.cn/f/2.pdf', c_wsbh: 'W2' },
          ])
        : { status: 200, body: PDF_BYTES, headers: {} };

    const res = await processCourtLinkDetailed(WSSD_URL + '&mm=1234', tmpDir, null, 9);
    expect(res.kind).toBe('wssd');
    expect(res.originalUrl).toBe(WSSD_URL + '&mm=1234');
    expect(res.params).toEqual({ sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1', mm: '1234' });
    expect(res.expected).toBe(2);
    expect(res.downloaded).toBe(2);
    expect(res.complete).toBe(true);
    expect(res.files).toHaveLength(2);
  });

  it('一个文件失败 → downloaded=1 expected=2 complete=false', async () => {
    h.respond = (url) => {
      if (url.includes('getWsListBySdbhNew')) {
        return listResponse([
          { c_wsmc: '受理通知书', wjlj: 'https://zxfw.court.gov.cn/f/1.pdf', c_wsbh: 'W1' },
          { c_wsmc: '传票', wjlj: 'https://zxfw.court.gov.cn/f/2.pdf', c_wsbh: 'W2' },
        ]);
      }
      if (url.endsWith('/2.pdf')) return { status: 500, body: Buffer.from('err'), headers: {} };
      return { status: 200, body: PDF_BYTES, headers: {} };
    };
    const res = await processCourtLinkDetailed(WSSD_URL, tmpDir);
    expect(res.expected).toBe(2);
    expect(res.downloaded).toBe(1);
    expect(res.complete).toBe(false);
  });

  it('列表为空 → expected=0 downloaded=0 complete=false', async () => {
    h.respond = () => emptyListResponse();
    const res = await processCourtLinkDetailed(WSSD_URL, tmpDir);
    expect(res).toMatchObject({ kind: 'wssd', expected: 0, downloaded: 0, complete: false, files: [] });
  });
});

describe('processCourtLinkDetailed：dxqm / unknown', () => {
  it('dxqm → kind=dxqm expected=1 downloaded=1 complete=true params=null', async () => {
    h.respond = (url) => {
      if (url.includes('getDxqmData')) {
        return {
          status: 200,
          body: Buffer.from(JSON.stringify({ success: true, createId: 'cid-1', sfyqm: false })),
          headers: {},
        };
      }
      return { status: 200, body: PDF_BYTES, headers: {} };
    };
    const res = await processCourtLinkDetailed(DXQM_URL, tmpDir, '（2026）云2504民初1号');
    expect(res.kind).toBe('dxqm');
    expect(res.params).toBeNull();
    expect(res.expected).toBe(1);
    expect(res.downloaded).toBe(1);
    expect(res.complete).toBe(true);
    // 红线：dxqm 分支只 GET 两个取件端点，绝不调 getWsList / 回执端点
    expect(h.log.every((l) => l.method === 'GET')).toBe(true);
    expect(h.log.some((l) => l.url.includes('getWsListBySdbhNew'))).toBe(false);
  });

  it('unknown（既非 wssd 参数也非 dxqm）→ kind=unknown expected=0，零网络', async () => {
    const res = await processCourtLinkDetailed(UNKNOWN_URL, tmpDir);
    expect(res).toMatchObject({
      kind: 'unknown',
      params: null,
      expected: 0,
      downloaded: 0,
      complete: false,
      files: [],
    });
    expect(h.log).toEqual([]);
  });
});

describe('旧导出薄包装（签名与行为不变）', () => {
  it('processCourtLink 仍返回文件数组', async () => {
    h.respond = (url) =>
      url.includes('getWsListBySdbhNew')
        ? listResponse([{ c_wsmc: '传票', wjlj: 'https://zxfw.court.gov.cn/f/1.pdf', c_wsbh: 'W1' }])
        : { status: 200, body: PDF_BYTES, headers: {} };
    const files = await processCourtLink(WSSD_URL, tmpDir);
    expect(Array.isArray(files)).toBe(true);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ name: '传票.pdf', originalUrl: WSSD_URL });
  });

  it('checkAndProcessCourtLinksDetailed：多链接聚合 files + links', async () => {
    h.respond = (url) => {
      if (url.includes('getWsListBySdbhNew')) {
        // 两条链接共用同一 mock 响应；按 sdbh 返回不同文件即可
        return listResponse([{ c_wsmc: '受理通知书', wjlj: 'https://zxfw.court.gov.cn/f/1.pdf', c_wsbh: 'W1' }]);
      }
      return { status: 200, body: PDF_BYTES, headers: {} };
    };
    const sms = `两份送达 ${WSSD_URL} 以及 ${WSSD_URL.replace('S1', 'S2')}`;
    const res = await checkAndProcessCourtLinksDetailed(sms, tmpDir);
    expect(res.links).toHaveLength(2);
    expect(res.files).toHaveLength(2);
    expect(res.links.every((l) => l.kind === 'wssd')).toBe(true);
    expect(res.links.map((l) => l.params?.sdbh)).toEqual(['S1', 'S2']);
  });
});

/* ===================== P1-2：URL 日志脱敏（sdsin/hash 不外泄） ===================== */

describe('redactCourtUrl：只保留 protocol+host+pathname（P1-2）', () => {
  const TABLE: Array<[string, string, string]> = [
    [
      'SPA hash 路由（sdsin 在 hash 后）',
      'https://zxfw.court.gov.cn/zxfw/index.html#/pagesAjkj/app/wssd/index?qdbh=Q&sdbh=S&sdsin=SECRET',
      'https://zxfw.court.gov.cn/zxfw/index.html',
    ],
    [
      '普通 query',
      'https://zxfw.court.gov.cn/x?qdbh=Q&sdbh=S&sdsin=SECRET',
      'https://zxfw.court.gov.cn/x',
    ],
    ['无 search/hash', 'https://zxfw.court.gov.cn/zxfw/', 'https://zxfw.court.gov.cn/zxfw/'],
    ['非法 URL', 'not a url', '[invalid-url]'],
    ['空串', '', '[invalid-url]'],
    ['null（防御性）', null as unknown as string, '[invalid-url]'],
  ];

  it.each(TABLE)('%s', (_name, url, expected) => {
    expect(redactCourtUrl(url)).toBe(expected);
  });
});

describe('日志脱敏：含 sdsin 的链接在失败/成功路径均不外泄', () => {
  const SECRET_SDSIN = 'SECRET_SDSIN_123';
  const SECRET_URL =
    `https://zxfw.court.gov.cn/zxfw/index.html#/pagesAjkj/app/wssd/index` +
    `?qdbh=Q1&sdbh=S1&sdsin=${SECRET_SDSIN}`;

  it('失败路径（未知链接）：所有 console 输出不含 sdsin、不含完整 hash', async () => {
    const url = `https://zxfw.court.gov.cn/zxfw/index.html#/bad/route?x=1&sdsin=${SECRET_SDSIN}`;
    const lines = captureConsole();
    const res = await processCourtLinkDetailed(url, tmpDir);

    expect(res.kind).toBe('unknown');
    const all = lines.join('\n');
    expect(all).not.toContain(SECRET_SDSIN);
    expect(all).not.toContain('#/bad');
    expect(all).not.toContain('sdsin=');
  });

  it('成功路径（下载）：列表/文档/下载日志不含 sdsin、hash 与 OSS 签名参数', async () => {
    h.respond = (url) =>
      url.includes('getWsListBySdbhNew')
        ? listResponse([
            {
              c_wsmc: '受理通知书',
              wjlj: 'https://oss.example.com/f/1.pdf?Expires=1&Signature=SECRET_SIG_456',
              c_wsbh: 'W1',
            },
          ])
        : { status: 200, body: PDF_BYTES, headers: {} };

    const lines = captureConsole();
    const res = await processCourtLinkDetailed(SECRET_URL, tmpDir);

    expect(res.kind).toBe('wssd');
    expect(res.downloaded).toBe(1);
    const all = lines.join('\n');
    expect(all).not.toContain(SECRET_SDSIN);
    expect(all).not.toContain('#/pages');
    expect(all).not.toContain('SECRET_SIG_456');
    expect(all).not.toContain('Signature=');
  });
});