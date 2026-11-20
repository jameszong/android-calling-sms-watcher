/**
 * 12368 dxqm（短信签名/签字确认）新链接兼容测试（2026-10-12 卡）。
 *
 * 两个面：
 *  ① extractDxqmParams 纯函数表驱动（正/负例，含短信尾部污染变体）；
 *  ② processDxqmLink 两步取件的接线（vi.mock('node:https') 假件，零真实网络）——
 *     钉死「只调两个法院官方域只读 GET 端点」红线 + sfyqm 已签照常下载 + 失败即 []。
 *
 * 真实 PDF 字节无法在单测覆盖（样本 id 的 72h 签字窗口已关），端到端靠用户真机复测。
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

/** 假 https 传输层状态（vi.hoisted：vi.mock 工厂先于 import 执行） */
const h = vi.hoisted(() => ({
  /** 已发出的请求（url + method），钉红线用 */
  log: [] as Array<{ url: string; method: string }>,
  /** 按 url 造响应；测试内每题覆写 */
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
          // 宏任务派发：保证调用方先挂上 data/end 监听（生产代码同步 end()）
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

/**
 * P1-1 门控接线测试（修复轮 2）用：database.js 顶层取 app.getPath('userData')，
 * 与 test/db/failedDoc.test.ts 同模式 mock electron → 固定临时库；
 * pusher.js 假件（本地通知 spy；wecom/telegram 不配置天然静默）。
 * ⚠ mock 工厂延迟求值（首次 import electron/pusher 时），gateBase 届时已初始化。
 */
const gateBase = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-court-gate-'));
vi.mock('electron', () => ({
  app: { getPath: () => gateBase },
}));
vi.mock('../src/pusher.js', () => ({
  sendWecomWebhook: vi.fn(async () => ({ success: true })),
  sendTelegramDocument: vi.fn(async () => ({ success: true })),
  showLocalNotification: vi.fn(),
  forwardSmsViaRules: vi.fn(async () => []),
}));

import {
  extractDxqmParams,
  processDxqmLink,
  processCourtLink,
  processSmsCourtLinks,
  shouldTrackDownloadFailure,
  FAILURE_TRACK_MAX_AGE_DAYS,
} from '../src/courtPdfDownloader.js';

// 表驱动断言直呼前缀（无重导出语义）
const mod = { extractDxqmParams, processDxqmLink, processCourtLink, shouldTrackDownloadFailure };

const HEX = 'a1b2c3d4e5f60718293a4b5c6d7e8f901234567890abcdef1234567890abcdef';
const DXQM_URL = `https://zxfw.court.gov.cn/zxfw/index.html#/pagesOther/pc/dxqm/index?id=${HEX}`;
const CASE_NUMBER = '（2026）桂0721执1675号';

let tmpDir = '';
beforeEach(() => {
  h.log.length = 0;
  h.respond = () => ({ status: 200, body: Buffer.from('{}'), headers: {} });
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-dxqm-'));
});
afterEach(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响断言 */
  }
});

describe('extractDxqmParams：dxqm 链接识别（纯函数）', () => {
  const table: Array<{ name: string; url: string; expectId: string | null }> = [
    { name: '完整 SPA 链接 → {id}', url: DXQM_URL, expectId: HEX },
    {
      name: '正文尾随空格（短信链接被空白截断）→ 去空白后 {id}',
      url: `${DXQM_URL} `,
      expectId: HEX,
    },
    {
      // R3（2026-10-12 修复轮）：中文短信「链接后无空格直接跟标点」常见，
      // 尾部标点被 COURT_URL_PATTERN 吞进 URL ⇒ 必须剥净，否则取件端
      // success=false、72h 窗口一过文书因一个标点永久丢失。
      name: '全角句号紧跟 id（R3 剥离）→ 尾部「。」剥净',
      url: `${DXQM_URL}。`,
      expectId: HEX,
    },
    {
      name: '半角点+空格尾（R3 剥离）→ 尾部「.」剥净（空格由 trim 兜底）',
      url: `${DXQM_URL}. `,
      expectId: HEX,
    },
    {
      name: 'id 仅标点（「id=。」）→ 剥离后为空，null（fail-loud 落占位）',
      url: 'https://zxfw.court.gov.cn/zxfw/index.html#/pagesOther/pc/dxqm/index?id=。',
      expectId: null,
    },
    {
      name: '旧 sdbh/qdbh/sdsin 列表链接 → null（列表链路不动）',
      url: 'https://zxfw.court.gov.cn/zxfw/index.html#/pagesAjkj/app/wssd/index?qdbh=1&sdbh=2&sdsin=3',
      expectId: null,
    },
    {
      name: 'dxqm 路由但无 id → null',
      url: 'https://zxfw.court.gov.cn/zxfw/index.html#/pagesOther/pc/dxqm/index',
      expectId: null,
    },
    {
      name: 'dxqm 路由 id 为空串 → null',
      url: 'https://zxfw.court.gov.cn/zxfw/index.html#/pagesOther/pc/dxqm/index?id=',
      expectId: null,
    },
    {
      name: 'dxqm 路由 id 仅空白 → null',
      url: 'https://zxfw.court.gov.cn/zxfw/index.html#/pagesOther/pc/dxqm/index?id=%20%20',
      expectId: null,
    },
    {
      name: 'sign 路由（同族未实现，留扩展点）→ null',
      url: 'https://zxfw.court.gov.cn/zxfw/index.html#/pagesOther/pc/sign/index?id=' + HEX,
      expectId: null,
    },
    { name: '裸域名 → null', url: 'https://zxfw.court.gov.cn', expectId: null },
    { name: '畸形 URL → null', url: 'not a url', expectId: null },
    { name: '空串 → null', url: '', expectId: null },
    {
      name: 'id 在普通 search（非 hash）→ null（口径只认 SPA hash）',
      url: `https://zxfw.court.gov.cn/zxfw/index.html?id=${HEX}`,
      expectId: null,
    },
  ];

  it.each(table)('$name', ({ url, expectId }) => {
    const r = mod.extractDxqmParams(url);
    if (expectId === null) {
      expect(r).toBeNull();
    } else {
      expect(r).toEqual({ id: expectId });
    }
  });
});

describe('processDxqmLink：两步取件接线（假 https，零真实网络）', () => {
  const okData = (extra: Record<string, unknown> = {}) => ({
    status: 200,
    body: Buffer.from(JSON.stringify({ success: true, createId: 'CREATE-ID-1', sfyqm: false, ...extra })),
    headers: {},
  });
  const PDF_BYTES = Buffer.from('%PDF-1.7\nfake-dxqm-bytes');

  it('成功：getDxqmData → downloadDxqmPdf，落盘 + 返回单元素（name=展示名，originalUrl=原链接）', async () => {
    h.respond = (url) =>
      url.includes('getDxqmData') ? okData() : { status: 200, body: PDF_BYTES, headers: {} };

    const files = await mod.processDxqmLink(DXQM_URL, tmpDir, CASE_NUMBER, 77, HEX);

    expect(files).toHaveLength(1);
    expect(files[0].name).toBe(`${CASE_NUMBER}-签字确认.pdf`);
    expect(files[0].originalUrl).toBe(DXQM_URL);
    // 2026-11-20 同名覆盖修复：smsId 后缀已移除（命名归 assignCourtFileNames +
    // 落盘 ensureUniqueFilePath 防覆盖），落盘名不再带 _77。
    expect(files[0].filePath).toBe(path.join(tmpDir, CASE_NUMBER, `${CASE_NUMBER}-签字确认.pdf`));
    expect(files[0].fileSize).toBe(PDF_BYTES.length);
    expect(fs.readFileSync(files[0].filePath).toString()).toBe(PDF_BYTES.toString());

    expect(h.log.map((r) => r.method)).toEqual(['GET', 'GET']);
    expect(h.log[0].url).toContain('/yzw/yzw-qrcode/api/v1/dxqm/getDxqmData?dsrid=' + HEX);
    expect(h.log[1].url).toContain('/yzw/yzw-qrcode/qrcode/pub/openapi/v1/downloadDxqmPdf?id=CREATE-ID-1&random=');
  });

  it('红线：全过程零变更/签署端点（只两个只读 GET，URL 里不得出现 submitDxqm/sign*）', async () => {
    h.respond = (url) =>
      url.includes('getDxqmData') ? okData() : { status: 200, body: PDF_BYTES, headers: {} };

    await mod.processDxqmLink(DXQM_URL, tmpDir, null, null, HEX);

    expect(h.log.length).toBe(2);
    for (const r of h.log) {
      expect(r.method).toBe('GET');
      expect(r.url).toMatch(/^https:\/\/zxfw\.court\.gov\.cn\/yzw\/yzw-qrcode\//);
      expect(r.url).not.toMatch(/submitDxqm|signPdf|signDxqm|qrcode\/api\/v1\/[^?]*sign/i);
    }
  });

  it('sfyqm=true（已签）仍照常下载（不做签署状态分支）', async () => {
    h.respond = (url) =>
      url.includes('getDxqmData') ? okData({ sfyqm: true }) : { status: 200, body: PDF_BYTES, headers: {} };

    const files = await mod.processDxqmLink(DXQM_URL, tmpDir, null, null, HEX);
    expect(files).toHaveLength(1);
    expect(files[0].name).toBe('签字确认文书.pdf'); // 无案号 → 兜底展示名
  });

  it('窗口已关（success=false）→ [] 且不再请求下载端点（交由失败占位兜底）', async () => {
    h.respond = () => ({
      status: 200,
      body: Buffer.from(JSON.stringify({ success: false, message: '签名已过期' })),
      headers: {},
    });

    const files = await mod.processDxqmLink(DXQM_URL, tmpDir, CASE_NUMBER, 77, HEX);
    expect(files).toEqual([]);
    expect(h.log).toHaveLength(1);
    expect(h.log[0].url).toContain('getDxqmData');
  });

  it('success=true 但缺 createId → []（不猜 id）', async () => {
    h.respond = () => ({
      status: 200,
      body: Buffer.from(JSON.stringify({ success: true, sfyqm: false })),
      headers: {},
    });

    expect(await mod.processDxqmLink(DXQM_URL, tmpDir, CASE_NUMBER, 77, HEX)).toEqual([]);
    expect(h.log).toHaveLength(1);
  });

  it('HTTP 非 200 / JSON 解析失败 → []（异常不外抛）', async () => {
    h.respond = () => ({ status: 500, body: Buffer.from('boom'), headers: {} });
    expect(await mod.processDxqmLink(DXQM_URL, tmpDir, CASE_NUMBER, 77, HEX)).toEqual([]);

    h.log.length = 0;
    h.respond = () => ({ status: 200, body: Buffer.from('<html>not json</html>'), headers: {} });
    expect(await mod.processDxqmLink(DXQM_URL, tmpDir, CASE_NUMBER, 77, HEX)).toEqual([]);
  });

  it('PDF 端点非 200 → downloadPdf 返回 null → []（落盘失败路径）', async () => {
    h.respond = (url) => (url.includes('getDxqmData') ? okData() : { status: 404, body: Buffer.from(''), headers: {} });
    expect(await mod.processDxqmLink(DXQM_URL, tmpDir, CASE_NUMBER, 77, HEX)).toEqual([]);
  });

  it('缺 id 入参 → [] 且零请求（防御式守卫）', async () => {
    expect(await mod.processDxqmLink(DXQM_URL, tmpDir, CASE_NUMBER, 77, undefined)).toEqual([]);
    expect(h.log).toHaveLength(0);
  });

  // P2-5（修复轮 2）：downloadDxqmPdf 若对失效 createId 返 200 错误页（HTML/JSON），
  // 不校验魔数会被记 completed 绕过失败占位兜底——头 5 字节非 %PDF- 即拒。
  it('P2-5：PDF 端点 200 + HTML 错误页 → 非 PDF → []，盘上无残留文件', async () => {
    h.respond = (url) =>
      url.includes('getDxqmData') ? okData() : { status: 200, body: Buffer.from('<html>服务已失效</html>'), headers: {} };

    const files = await mod.processDxqmLink(DXQM_URL, tmpDir, CASE_NUMBER, 77, HEX);
    expect(files).toEqual([]);
    expect(fs.existsSync(path.join(tmpDir, CASE_NUMBER, `${CASE_NUMBER}-签字确认.pdf`))).toBe(false);
  });

  it('P2-5：截断小文件（<5 字节，凑不出魔数）→ 同样拒绝且不留残件', async () => {
    h.respond = (url) =>
      url.includes('getDxqmData') ? okData() : { status: 200, body: Buffer.from('%PD'), headers: {} };

    const files = await mod.processDxqmLink(DXQM_URL, tmpDir, null, 88, HEX);
    expect(files).toEqual([]);
    expect(fs.existsSync(path.join(tmpDir, '签字确认文书.pdf'))).toBe(false);
  });
});

describe('processCourtLink 路由：dxqm 命中走专用链路，列表路径零回归', () => {
  it('dxqm 链接 → 首个请求即 getDxqmData（不进 sdbh 列表 API）', async () => {
    h.respond = (url) => (url.includes('getDxqmData') ? { status: 200, body: Buffer.from(JSON.stringify({ success: false })), headers: {} } : { status: 200, body: Buffer.from(''), headers: {} });

    await mod.processCourtLink(DXQM_URL, tmpDir, CASE_NUMBER, 77);
    expect(h.log).toHaveLength(1);
    expect(h.log[0].url).toContain('getDxqmData');
  });

  it('旧列表链接（缺参）→ 零网络请求、返回 []（extractUrlParams 契约不变）', async () => {
    const files = await mod.processCourtLink('https://zxfw.court.gov.cn/zxfw/index.html#/pagesAjkj/app/wssd/index', tmpDir, null, 1);
    expect(files).toEqual([]);
    expect(h.log).toHaveLength(0);
  });
});

// ===========================================================================
// P1-1（2026-10-12 修复轮 2）：失败占位/待办/通知的短信时效门控。
//  ① shouldTrackDownloadFailure 纯函数表驱动（双格式口径 + fail-open）；
//  ② processSmsCourtLinks 门控接线（假 https + 真 SQL 临时库 + 假 pusher，
//     模式沿用 test/db/failedDoc.test.ts 的 vi.mock('electron')+setTestDbPath）。
// ===========================================================================

import { initSettingsService } from '../src/settingsService';

type GateDbMod = {
  initDb: () => void;
  setSetting: (key: string, value: string) => void;
  getSetting: (key: string, defaultValue?: string) => string;
  getAllSettings: () => Record<string, unknown>;
};
// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const gateDb: GateDbMod = await import('../src/database.js');
const gateConn = await import('../src/db/connection');
gateConn.setTestDbPath(path.join(gateBase, 'android_monitor.db'));
// @ts-expect-error TS7016 pusher.js 无类型声明（上方 vi.mock 已注入假件）
const gatePusher: { showLocalNotification: ReturnType<typeof vi.fn> } = await import('../src/pusher.js');

function gateOpen() {
  return new Database(path.join(gateBase, 'android_monitor.db'));
}
function gateCount(sql: string, ...params: unknown[]): number {
  const db = gateOpen();
  try {
    return (db.prepare(sql).get(...params) as { n: number }).n;
  } finally {
    db.close();
  }
}
function gateInsert(sql: string, ...params: unknown[]): number {
  const db = gateOpen();
  try {
    return Number(db.prepare(sql).run(...params).lastInsertRowid);
  } finally {
    db.close();
  }
}
/** naive-CST 串（东八区墙上时间，toEpochMs 双格式口径之一）= 现在减 msAgo */
function naiveCstAgo(msAgo: number): string {
  return new Date(Date.now() - msAgo + 8 * 3600000).toISOString().slice(0, 19).replace('T', ' ');
}

describe('shouldTrackDownloadFailure：短信时效门控（纯函数表驱动）', () => {
  it('FAILURE_TRACK_MAX_AGE_DAYS === 7（与工作台待办到达窗默认 7 天同参）', () => {
    expect(FAILURE_TRACK_MAX_AGE_DAYS).toBe(7);
  });

  // 固定「现在」= 2026-10-12T08:00:00Z = 2026-10-12 16:00 CST（东八区）
  const NOW = Date.UTC(2026, 9, 12, 8, 0, 0);
  const table: Array<{ name: string; smsTime: string | null | undefined; expect: boolean }> = [
    { name: 'null → 时间缺失 fail-open 视为新鲜', smsTime: null, expect: true },
    { name: 'undefined → fail-open 视为新鲜', smsTime: undefined, expect: true },
    { name: '空串 → 不可解析 fail-open', smsTime: '', expect: true },
    { name: '不可解析垃圾串 → fail-open', smsTime: 'not a date', expect: true },
    { name: 'naive-CST 1 小时前 → true', smsTime: '2026-10-12 15:00:00', expect: true },
    { name: 'naive-CST 恰 7 天边界（≤ 含等）→ true', smsTime: '2026-10-05 16:00:00', expect: true },
    { name: 'naive-CST 7 天 +1 秒 → false', smsTime: '2026-10-05 15:59:59', expect: false },
    { name: 'ISO-Z 恰 7 天边界 → true（与 naive 同刻同判：双格式口径钉）', smsTime: '2026-10-05T08:00:00.000Z', expect: true },
    { name: 'ISO-Z 8 天前 → false', smsTime: '2026-10-04T08:00:00.000Z', expect: false },
  ];
  it.each(table)('$name', ({ smsTime, expect: want }) => {
    expect(mod.shouldTrackDownloadFailure(smsTime, NOW)).toBe(want);
  });

  it('缺省 nowMs 走 Date.now()：1 小时前的 ISO 串 → true（生产默认参）', () => {
    expect(mod.shouldTrackDownloadFailure(new Date(Date.now() - 3600000).toISOString())).toBe(true);
  });
});

describe('processSmsCourtLinks：P1-1 门控接线（假 https + 临时库 + 假 pusher）', () => {
  // 默认假件 h.respond=200 '{}' ⇒ dxqm success falsy ⇒ 零产出 ⇒ 死链接模拟
  const DEAD_LINK_SMS = `【${CASE_NUMBER}】电子送达已向您发送签字确认文书 ${DXQM_URL}`;
  let notifySpy: ReturnType<typeof vi.fn>;

  beforeAll(() => {
    gateDb.initDb();
    gateDb.setSetting('court_enabled', 'true');
    initSettingsService({
      getSetting: (k, d) => gateDb.getSetting(k, d),
      getAllSettings: () => gateDb.getAllSettings(),
      userDataDir: () => gateBase,
    });
    notifySpy = gatePusher.showLocalNotification as ReturnType<typeof vi.fn>;
  });

  afterEach(() => {
    const db = gateOpen();
    try {
      db.exec('BEGIN');
      for (const t of ['todo', 'link_suggestion', 'case_number', 'court_documents', 'cases', 'sms']) {
        db.exec(`DELETE FROM ${t}`);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    } finally {
      db.close();
    }
    notifySpy.mockClear();
  });

  function seedSms(time: string): number {
    return gateInsert(
      `INSERT INTO sms (time, direction, number, content) VALUES (?, 'received', '12368', ?)`,
      time,
      DEAD_LINK_SMS,
    );
  }
  const failedCount = () => gateCount(`SELECT COUNT(*) AS n FROM court_documents WHERE status = 'failed'`);

  it('新鲜 + 实时（notify 缺省开）→ 占位行落库 + 通知被调', async () => {
    const fresh = naiveCstAgo(3600000);
    const smsId = seedSms(fresh);
    await processSmsCourtLinks(smsId, DEAD_LINK_SMS, 'TESTSERIAL', undefined, { smsTime: fresh });
    expect(failedCount()).toBe(1);
    expect(notifySpy).toHaveBeenCalledTimes(1);
  });

  it('新鲜 + 批量路径（notify:false，同步增量/iOS 导入接线口径）→ 占位行有、通知不调', async () => {
    const fresh = naiveCstAgo(3600000);
    const smsId = seedSms(fresh);
    await processSmsCourtLinks(smsId, DEAD_LINK_SMS, 'TESTSERIAL', undefined, { notify: false, smsTime: fresh });
    expect(failedCount()).toBe(1);
    expect(notifySpy).not.toHaveBeenCalled();
  });

  it('陈旧（>7 天）+ 实时 → 静默回落旧行为：无占位行、无通知（仅 console log）', async () => {
    const stale = naiveCstAgo(8 * 86400000);
    const smsId = seedSms(stale);
    await processSmsCourtLinks(smsId, DEAD_LINK_SMS, 'TESTSERIAL', undefined, { smsTime: stale });
    expect(failedCount()).toBe(0);
    expect(notifySpy).not.toHaveBeenCalled();
  });

  it('四参调用（deviceMonitor 实时路径零改动的默认语义）→ 缺 opts = 新鲜 + 通知开', async () => {
    const smsId = seedSms(naiveCstAgo(60000));
    await processSmsCourtLinks(smsId, DEAD_LINK_SMS, 'TESTSERIAL');
    expect(failedCount()).toBe(1);
    expect(notifySpy).toHaveBeenCalledTimes(1);
  });

  it('建案不受时效门控（P1-1 裁决第 4 条款）：陈旧短信带案号+死链接 → cases 有行、court_documents 无 failed 行', async () => {
    const stale = naiveCstAgo(30 * 86400000);
    const smsId = seedSms(stale);
    await processSmsCourtLinks(smsId, DEAD_LINK_SMS, 'TESTSERIAL', undefined, { notify: false, smsTime: stale });
    expect(gateCount('SELECT COUNT(*) AS n FROM cases WHERE case_number = ?', CASE_NUMBER)).toBe(1);
    expect(failedCount()).toBe(0);
  });

  it('占位行形状：original_url=死链接、case_number=归一案号（门控内语义与首卡一致）', async () => {
    const fresh = naiveCstAgo(3600000);
    const smsId = seedSms(fresh);
    await processSmsCourtLinks(smsId, DEAD_LINK_SMS, 'TESTSERIAL', undefined, { notify: false, smsTime: fresh });
    const db = gateOpen();
    try {
      const row = db
        .prepare(`SELECT original_url, case_number FROM court_documents WHERE status = 'failed'`)
        .get() as { original_url: string; case_number: string };
      expect(row.original_url).toBe(DXQM_URL);
      expect(row.case_number).toBe(CASE_NUMBER);
    } finally {
      db.close();
    }
  });
});