/**
 * processSmsCourtLinks ↔ 签收回执 集成测试（2026-12-01 卡；任务书 §5.4）。
 *
 * 假 https + 真 SQL 临时库 + 假 pusher（模式同 courtPdfDownloader.dxqm 的 P1-1 门控接线）：
 *  - 实时 + 全部文件下载成功 → 一次回执（getSfhyKg → checkSdryxx → updateSdxxBySdzt）；
 *  - 同步/iOS/手动（不传 receipt）→ 零回执、零写端点；
 *  - 设置关闭 → 零回执；
 *  - 部分下载 → skipped_partial、零写端点；
 *  - 取号抛错 → no_credential 仍签收，下载/入库/事件不受影响；
 *  - 无手机号 + 原告证件号命中（真实 SQL 抬头兜底）→ zjhm 4U2Q；
 *  - dxqm 实时 → 永不签收。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

interface ReqLog {
  url: string;
  method: string;
  body: string;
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
      };
      const cb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as (res: unknown) => void;
      const url = String(urlObj);
      const entry: ReqLog = { url, method: options?.method || 'GET', body: '' };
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

const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-court-receipt-pipeline-'));
vi.mock('electron', () => ({
  app: { getPath: () => baseDir },
}));
vi.mock('../src/pusher.js', () => ({
  sendWecomWebhook: vi.fn(async () => ({ success: true })),
  sendTelegramDocument: vi.fn(async () => ({ success: true })),
  showLocalNotification: vi.fn(),
  forwardSmsViaRules: vi.fn(async () => []),
}));

import { processSmsCourtLinks } from '../src/courtPdfDownloader.js';
import { initSettingsService } from '../src/settingsService';
// P2-3：courtReceipt 的进程内守卫是模块级状态；同一测试进程内多个用例都用 S1，
// 每个用例前重置（生产不重置，靠 court_receipts.status + 进程生命周期）。
import { __resetReceiptGuardsForTest } from '../src/courtReceipt';

type DbMod = {
  initDb: () => void;
  setSetting: (key: string, value: string) => void;
  getSetting: (key: string, defaultValue?: string) => string;
  getAllSettings: () => Record<string, unknown>;
};
// @ts-expect-error TS7016 database.js 无类型声明
const dbMod: DbMod = await import('../src/database.js');
const conn = await import('../src/db/connection');
conn.setTestDbPath(path.join(baseDir, 'android_monitor.db'));

const PDF_BYTES = Buffer.from('%PDF-1.7\nfake-pipeline-bytes');
const WSSD_LINK =
  'https://zxfw.court.gov.cn/zxfw/index.html#/pagesAjkj/app/wssd/index?qdbh=Q1&sdbh=S1&sdsin=I1';
const DXQM_LINK =
  'https://zxfw.court.gov.cn/zxfw/index.html#/pagesOther/pc/dxqm/index?id=abc123';
const SMS_WSSD = `【某某人民法院】电子送达文书 ${WSSD_LINK}`;
const SMS_DXQM = `【某某人民法院】签字确认 ${DXQM_LINK}`;

function open(): Database {
  return new Database(path.join(baseDir, 'android_monitor.db'));
}

function count(sql: string, ...params: unknown[]): number {
  const db = open();
  try {
    return (db.prepare(sql).get(...params) as { n: number }).n;
  } finally {
    db.close();
  }
}

function receiptRow(sdbh = 'S1') {
  const db = open();
  try {
    return db.prepare('SELECT * FROM court_receipts WHERE sdbh = ?').get(sdbh) as
      | {
          sdbh: string;
          status: string;
          verify_method: string | null;
          verify_result: string | null;
          jyz_last4: string | null;
          attempt_count: number;
          last_error: string | null;
          sms_id: number | null;
          device_id: string | null;
        }
      | undefined;
  } finally {
    db.close();
  }
}

function insertSms(content: string): number {
  const db = open();
  try {
    return Number(
      db
        .prepare(
          `INSERT INTO sms (time, direction, number, content, device_id)
           VALUES ('2026-12-01 10:00:00', '接收', '12368', ?, 'R5CN90784DH')`,
        )
        .run(content).lastInsertRowid,
    );
  } finally {
    db.close();
  }
}

/** 原告公司（USCC 尾 4U2Q）在另案有活跃 plaintiff membership（目标案无 membership 的生产同构）。 */
function insertPlaintiffWithUscc(): void {
  const db = open();
  try {
    const info = db
      .prepare(
        `INSERT INTO party (kind, name, id_kind, id_number, normalized_id_number, created_source)
         VALUES ('org', '上海金锜镒信息服务有限公司', '统一社会信用代码',
                 '91310000MA1FL04U2Q', '91310000MA1FL04U2Q', 'manual')`,
      )
      .run();
    db.prepare(
      `INSERT INTO party_membership (case_id, party_id, side, side_index, exit_status)
       VALUES (999, ?, 'plaintiff', 1, NULL)`,
    ).run(Number(info.lastInsertRowid));
  } finally {
    db.close();
  }
}

function listResponse(docs: Array<{ c_wsmc: string; wjlj: string; c_wsbh?: string }>) {
  return {
    status: 200,
    body: Buffer.from(JSON.stringify({ code: 200, data: docs })),
    headers: {} as Record<string, string>,
  };
}

function okJson(json: unknown) {
  return { status: 200, body: Buffer.from(JSON.stringify(json)), headers: {} };
}

/** 默认全成功法院端点（列表 1 份、PDF 200、核验 true、签收 200）。 */
function installHappyCourt(list: Array<{ c_wsmc: string; wjlj: string; c_wsbh: string }>) {
  h.respond = (url) => {
    if (url.includes('getWsListBySdbhNew')) return listResponse(list);
    if (url.includes('getSfhyKg')) return okJson({ data: true });
    if (url.includes('checkSdryxx')) return okJson({ code: 200 });
    if (url.includes('updateSdxxBySdzt')) return okJson({ code: 200 });
    if (url.includes('getDxqmData')) return okJson({ success: true, createId: 'cid-1' });
    return { status: 200, body: PDF_BYTES, headers: {} };
  };
}

function updateCalls() {
  return h.log.filter((l) => l.url.includes('updateSdxxBySdzt'));
}

function checkCalls() {
  return h.log.filter((l) => l.url.includes('checkSdryxx'));
}

beforeAll(() => {
  dbMod.initDb();
  initSettingsService({
    getSetting: (k, d) => dbMod.getSetting(k, d),
    getAllSettings: () => dbMod.getAllSettings(),
    userDataDir: () => baseDir,
  });
  dbMod.setSetting('court_enabled', 'true');
});

beforeEach(() => {
  __resetReceiptGuardsForTest();
  h.log.length = 0;
  h.respond = () => ({ status: 200, body: Buffer.from('{}'), headers: {} });
  dbMod.setSetting('court_enabled', 'true');
  dbMod.setSetting('court_receipt_enabled', 'true');
  const db = open();
  try {
    db.exec('BEGIN');
    for (const t of [
      'court_receipts',
      'court_documents',
      'todo',
      'link_suggestion',
      'party_membership',
      'party',
      'case_number',
      'cases',
      'sms',
    ]) {
      db.exec(`DELETE FROM ${t}`);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    db.close();
  }
});

afterAll(() => {
  try {
    fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    /* Windows WAL 句柄偶发未释放：临时目录留待系统清理，不影响断言 */
  }
});

describe('实时 + 全部下载成功 → 自动签收', () => {
  it('receipt:true：一次 getSfhyKg → checkSdryxx(2668) → update，court_receipts=sent', async () => {
    installHappyCourt([{ c_wsmc: '受理通知书', wjlj: 'https://zxfw.court.gov.cn/f/1.pdf', c_wsbh: 'W1' }]);
    const smsId = insertSms(SMS_WSSD);
    const events: unknown[] = [];

    await processSmsCourtLinks(
      smsId,
      SMS_WSSD,
      'R5CN90784DH',
      (evt) => events.push(evt),
      { receipt: true, resolveReceiptPhones: () => ['15580082668'] },
    );

    const row = receiptRow();
    expect(row?.status).toBe('sent');
    expect(row?.verify_result).toBe('ok');
    expect(row?.jyz_last4).toBe('2668');
    expect(row?.sms_id).toBe(smsId);
    expect(row?.device_id).toBe('R5CN90784DH');
    expect(row?.attempt_count).toBe(1);
    expect(checkCalls()).toHaveLength(1);
    expect(JSON.parse(checkCalls()[0].body).jyz).toBe('2668');
    expect(updateCalls()).toHaveLength(1);
    // 下载/入库/事件不受影响
    expect(count(`SELECT COUNT(*) AS n FROM court_documents WHERE status = 'completed'`)).toBe(1);
    expect(events).toHaveLength(1);
  });
});

describe('非实时/设置关闭 → 零回执', () => {
  it('不传 receipt（同步/iOS/手动路径）→ 零回执行、零写端点', async () => {
    installHappyCourt([{ c_wsmc: '受理通知书', wjlj: 'https://zxfw.court.gov.cn/f/1.pdf', c_wsbh: 'W1' }]);
    const smsId = insertSms(SMS_WSSD);

    await processSmsCourtLinks(smsId, SMS_WSSD, 'R5CN90784DH', undefined, {
      resolveReceiptPhones: () => ['15580082668'],
    });

    expect(count('SELECT COUNT(*) AS n FROM court_receipts')).toBe(0);
    expect(updateCalls()).toHaveLength(0);
    expect(count(`SELECT COUNT(*) AS n FROM court_documents WHERE status = 'completed'`)).toBe(1);
  });

  it('court_receipt_enabled=false → 即使 receipt:true 也零回执、零写端点', async () => {
    installHappyCourt([{ c_wsmc: '受理通知书', wjlj: 'https://zxfw.court.gov.cn/f/1.pdf', c_wsbh: 'W1' }]);
    dbMod.setSetting('court_receipt_enabled', 'false');
    const smsId = insertSms(SMS_WSSD);

    await processSmsCourtLinks(smsId, SMS_WSSD, 'R5CN90784DH', undefined, {
      receipt: true,
      resolveReceiptPhones: () => ['15580082668'],
    });

    expect(count('SELECT COUNT(*) AS n FROM court_receipts')).toBe(0);
    expect(updateCalls()).toHaveLength(0);
    expect(count(`SELECT COUNT(*) AS n FROM court_documents WHERE status = 'completed'`)).toBe(1);
  });
});

describe('部分下载 → skipped_partial 零写调用', () => {
  it('两文件只成功一个：回执行 skipped_partial 1/2，不调 update', async () => {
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
    const smsId = insertSms(SMS_WSSD);

    await processSmsCourtLinks(smsId, SMS_WSSD, 'R5CN90784DH', () => undefined, {
      receipt: true,
      resolveReceiptPhones: () => ['15580082668'],
    });

    const row = receiptRow();
    expect(row?.status).toBe('skipped_partial');
    expect(row?.last_error).toContain('1/2');
    expect(updateCalls()).toHaveLength(0);
    expect(checkCalls()).toHaveLength(0);
    expect(count(`SELECT COUNT(*) AS n FROM court_documents WHERE status = 'completed'`)).toBe(1);
  });
});

describe('取号失败不阻断签收与下载', () => {
  it('resolveReceiptPhones 抛错 → verify=no_credential，仍调 update 并 sent', async () => {
    installHappyCourt([{ c_wsmc: '受理通知书', wjlj: 'https://zxfw.court.gov.cn/f/1.pdf', c_wsbh: 'W1' }]);
    const smsId = insertSms(SMS_WSSD);
    const events: unknown[] = [];

    await processSmsCourtLinks(
      smsId,
      SMS_WSSD,
      'R5CN90784DH',
      (evt) => events.push(evt),
      {
        receipt: true,
        resolveReceiptPhones: () => {
          throw new Error('adb 取号失败');
        },
      },
    );

    const row = receiptRow();
    expect(row?.status).toBe('sent');
    expect(row?.verify_result).toBe('no_credential');
    expect(checkCalls()).toHaveLength(0);
    expect(updateCalls()).toHaveLength(1);
    expect(count(`SELECT COUNT(*) AS n FROM court_documents WHERE status = 'completed'`)).toBe(1);
    expect(events).toHaveLength(1);
  });
});

describe('无手机号 → 原告证件号 zjhm 兜底（真实 SQL 抬头唯一匹配）', () => {
  it('正文含原告公司名 + 号码候选为空 → checkSdryxx(zjhm,4U2Q) → update sent', async () => {
    installHappyCourt([{ c_wsmc: '受理通知书', wjlj: 'https://zxfw.court.gov.cn/f/1.pdf', c_wsbh: 'W1' }]);
    insertPlaintiffWithUscc();
    const smsContent = `【清镇市人民法院】上海金锜镒信息服务有限公司：电子送达文书 ${WSSD_LINK}`;
    const smsId = insertSms(smsContent);

    await processSmsCourtLinks(smsId, smsContent, 'R5CN90784DH', () => undefined, {
      receipt: true,
      resolveReceiptPhones: () => [],
    });

    const row = receiptRow();
    expect(row?.status).toBe('sent');
    expect(row?.verify_result).toBe('ok');
    expect(row?.verify_method).toBe('zjhm');
    expect(row?.jyz_last4).toBe('4U2Q');
    expect(checkCalls()).toHaveLength(1);
    const body = JSON.parse(checkCalls()[0].body) as { jylx: string; jyz: string };
    expect(body.jylx).toBe('zjhm');
    expect(body.jyz).toBe('4U2Q');
    expect(updateCalls()).toHaveLength(1);
  });
});

describe('dxqm 红线：实时收到也永不签收', () => {
  it('dxqm 链接下载后无回执行、零写端点', async () => {
    installHappyCourt([]);
    const smsId = insertSms(SMS_DXQM);

    await processSmsCourtLinks(smsId, SMS_DXQM, 'R5CN90784DH', () => undefined, {
      receipt: true,
      resolveReceiptPhones: () => ['15580082668'],
    });

    expect(count('SELECT COUNT(*) AS n FROM court_receipts')).toBe(0);
    expect(updateCalls()).toHaveLength(0);
    expect(checkCalls()).toHaveLength(0);
    // dxqm 仍下载（单文件两步取件）
    expect(count(`SELECT COUNT(*) AS n FROM court_documents WHERE status = 'completed'`)).toBe(1);
  });
});