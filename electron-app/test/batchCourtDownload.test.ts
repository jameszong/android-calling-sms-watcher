/**
 * 批量下载工具（B 卡，2026-12-01 法院签收回执 v2）测试。
 *
 * 钉死任务书 §2 D1/D4/D5/D6、§3.5：
 *  - 批量下载逐消息逐 URL 走 processCourtLinkDetailed；seenUrls 去重；errors 保留；
 *  - 开关开：wssd 完整链接串行调 sendReceiptForSdbh；同 sdbh 去重（完整链接优先）；
 *    sent 幂等（skipped:true 不重复写）；partial 只落 skipped_partial（零 HTTP）；
 *    dxqm/unknown 永不建行；
 *  - 开关关：零回执读/零建行/零写调用，receipts 为空数组；
 *  - files 只保留 fs.existsSync 仍存在的路径（D5）；pdfCount 保持下载成功数；
 *  - sendReceiptForSdbh 抛错不阻断整批、receipts 记 failed；
 *  - errors.url 的 sdsin 值脱敏（§5 红线）。
 *
 * 零真实网络/真机/生产库：下载、入库、flush、回执、SQL 全部注入假件；
 * 「仍试手机 / 证件号跳过」用例用真实共享内核 + 假 HTTP/假 store 串通验证。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  runBatchCourtDownload,
  type BatchCourtDownloadDeps,
  type BatchDownloadReceiptEntry,
  type ProcessedCourtLink,
} from '../src/batchCourtDownload';
import {
  sendReceiptForSdbh,
  __resetReceiptGuardsForTest,
  GET_SFHY_KG_URL,
  CHECK_SDRYXX_URL,
  UPDATE_SDXX_BY_SDZT_URL,
  type CourtReceiptDeps,
} from '../src/courtReceipt';
import type {
  CourtReceiptRow,
  LatestSmsDeviceHit,
  ReceiptAttemptInput,
  ReceiptFailedInput,
  ReceiptSentInput,
  ReceiptSkippedPartialInput,
} from '../src/db/courtReceiptService';

const NOW = '2026-12-01T00:00:00.000Z';
const CASE = '（2026）云2504民初1号';
const PHONE = '15580082668';

beforeEach(() => {
  __resetReceiptGuardsForTest();
});

/* ============================== 假件 ============================== */

type AddRow = Parameters<BatchCourtDownloadDeps['addCourtDocument']>[0];

interface CallLog {
  adds: AddRow[];
  flushCount: number;
  receiptReads: string[];
  partials: ReceiptSkippedPartialInput[];
  sends: Array<{ params: { sdbh: string }; ctx: Parameters<BatchCourtDownloadDeps['sendReceipt']>[1] }>;
  events: string[];
}

function sentRow(sdbh: string, verify: string | null = 'ok'): CourtReceiptRow {
  return {
    sdbh,
    qdbh: 'Q1',
    sdsin: 'I1',
    sms_id: 1,
    device_id: 'serial-1',
    case_number: null,
    status: 'sent',
    verify_method: 'sjhm',
    verify_result: verify,
    jyz_last4: '2668',
    attempt_count: 1,
    last_error: null,
    created_at: NOW,
    attempted_at: NOW,
    sent_at: NOW,
  };
}

function fileFor(url: string, name = '文书.pdf') {
  return { name, filePath: `C:/dl/${name}`, fileSize: 10, originalUrl: url };
}

function wssdFor(url: string, over: Partial<ProcessedCourtLink> = {}): ProcessedCourtLink {
  return {
    files: [fileFor(url)],
    originalUrl: url,
    kind: 'wssd',
    params: { sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1', mm: null },
    expected: 1,
    downloaded: 1,
    complete: true,
    ...over,
  };
}

function makeHarness(over: Partial<BatchCourtDownloadDeps> = {}) {
  const log: CallLog = {
    adds: [],
    flushCount: 0,
    receiptReads: [],
    partials: [],
    sends: [],
    events: [],
  };
  const rows = new Map<string, CourtReceiptRow>();
  const hit: LatestSmsDeviceHit = { smsId: 42, deviceId: 'serial-1', smsContent: '法院正文' };

  const deps: BatchCourtDownloadDeps = {
    splitIntoSmsMessages: (text) => [text],
    extractCourtUrls: (text) => text.match(/https?:\/\/\S+/g) ?? [],
    extractCaseNumber: () => null,
    processCourtLinkDetailed: async (url) => wssdFor(url),
    addCourtDocument: (row) => {
      log.events.push('db');
      log.adds.push(row);
    },
    flushEnrichQueue: async () => {
      log.events.push('flush');
      log.flushCount += 1;
    },
    isReceiptEnabled: () => true,
    getReceiptBySdbh: (sdbh) => {
      log.receiptReads.push(sdbh);
      return rows.get(sdbh) ?? null;
    },
    markReceiptSkippedPartial: (input) => {
      log.events.push('partial');
      log.partials.push(input);
      rows.set(input.sdbh, { ...sentRow(input.sdbh), status: 'skipped_partial' });
    },
    findLatestSmsDeviceIdBySdbh: () => hit,
    sendReceipt: async (params, ctx) => {
      log.events.push('send');
      log.sends.push({ params, ctx });
      return {
        outcome: 'done',
        result: { sdbh: params.sdbh, status: 'sent', verify: 'ok' },
      };
    },
    resolveDeviceOwnNumbers: async () => [PHONE],
    isSubpoenaFile: (name) => name.includes('传票'),
    fileExists: () => true,
    now: () => NOW,
    ...over,
  };
  return { deps, log, rows, hit };
}

const okSend = (sdbh: string) =>
  ({
    outcome: 'done',
    result: { sdbh, status: 'sent', verify: 'ok' },
  }) as const;

/* ============================== 输入门 ============================== */

describe('runBatchCourtDownload：输入门（envelope 含 receipts 空数组）', () => {
  it('空文本 → success:false + receipts:[]，零下载零入库', async () => {
    const h = makeHarness();
    const { envelope, subpoenaFiles } = await runBatchCourtDownload('   ', 'C:/dl', h.deps);
    expect(envelope).toEqual({ success: false, message: '请输入短信内容', receipts: [] });
    expect(h.log.adds).toEqual([]);
    expect(h.log.receiptReads).toEqual([]);
    expect(subpoenaFiles).toEqual([]);
  });

  it('无法院链接 → success:false + receipts:[]，零回执', async () => {
    const h = makeHarness({
      splitIntoSmsMessages: () => ['【某某法院】普通短信正文'],
      extractCourtUrls: () => [],
    });
    const { envelope } = await runBatchCourtDownload('whatever', 'C:/dl', h.deps);
    expect(envelope).toEqual({ success: false, message: '未找到法院文书链接', receipts: [] });
    expect(h.log.receiptReads).toEqual([]);
    expect(h.log.sends).toEqual([]);
  });
});

/* ============================== 开关语义 ============================== */

describe('runBatchCourtDownload：开关关（D6）', () => {
  it('零回执读、零建行、零写调用；下载/入库/flush 照常', async () => {
    const h = makeHarness({ isReceiptEnabled: () => false });
    const { envelope } = await runBatchCourtDownload(
      '【法院】https://zxfw.court.gov.cn/x?sdbh=S1',
      'C:/dl',
      h.deps,
    );
    expect(envelope.success).toBe(true);
    expect(envelope.receipts).toEqual([]);
    expect(h.log.receiptReads).toEqual([]);
    expect(h.log.partials).toEqual([]);
    expect(h.log.sends).toEqual([]);
    expect(h.log.adds).toHaveLength(1);
    expect(h.log.flushCount).toBe(1);
  });
});

/* ============================== 全成功 ============================== */

describe('runBatchCourtDownload：wssd 全下载 → sent', () => {
  it('每 sdbh 只调一次内核；ctx 带 smsId/deviceId/caseNumber/sourceText + 号码解析；串行且在 flush 后', async () => {
    const resolvedFor: Array<string | null> = [];
    const h = makeHarness({
      extractCaseNumber: () => CASE,
      resolveDeviceOwnNumbers: (deviceId) => {
        resolvedFor.push(deviceId);
        return [PHONE];
      },
    });
    const text = '【某某人民法院】请查阅 https://zxfw.court.gov.cn/x?sdbh=S1';
    const { envelope } = await runBatchCourtDownload(text, 'C:/dl', h.deps);

    expect(envelope).toEqual({
      success: true,
      urlCount: 1,
      pdfCount: 1,
      caseNumber: CASE,
      files: [{ name: '文书.pdf', size: 10, path: 'C:/dl/文书.pdf' }],
      hasSubpoena: false,
      receipts: [{ sdbh: 'S1', status: 'sent', verify: 'ok' }],
    });
    expect(h.log.events).toEqual(['db', 'flush', 'send']);
    expect(h.log.sends).toHaveLength(1);

    const { ctx } = h.log.sends[0];
    expect(ctx.smsId).toBe(42);
    expect(ctx.deviceId).toBe('serial-1');
    expect(ctx.caseNumber).toBe(CASE);
    expect(ctx.sourceText).toBe(text);
    expect(ctx.resolvePhones).toBeTypeOf('function');
    expect(await ctx.resolvePhones!('serial-1')).toEqual([PHONE]);
    expect(resolvedFor).toEqual(['serial-1']);
  });

  it('同一 sdbh 多链接只签一次（同批去重）', async () => {
    const h = makeHarness({
      extractCourtUrls: (text) => text.match(/https?:\/\/\S+/g) ?? [],
    });
    const text =
      'https://zxfw.court.gov.cn/x?sdbh=S1&u=1 https://zxfw.court.gov.cn/x?sdbh=S1&u=2';
    const { envelope } = await runBatchCourtDownload(text, 'C:/dl', h.deps);
    expect(h.log.sends).toHaveLength(1);
    expect(envelope.receipts).toEqual([{ sdbh: 'S1', status: 'sent', verify: 'ok' }]);
  });

  it('同 sdbh 先 partial 后 complete → 完整链接优先，签收一次且不落 partial', async () => {
    const h = makeHarness({
      processCourtLinkDetailed: async (url) =>
        url.includes('partial')
          ? wssdFor(url, { expected: 3, downloaded: 1, complete: false })
          : wssdFor(url, { expected: 3, downloaded: 3 }),
    });
    const text =
      'https://zxfw.court.gov.cn/x?sdbh=S1&mode=partial https://zxfw.court.gov.cn/x?sdbh=S1&mode=full';
    const { envelope } = await runBatchCourtDownload(text, 'C:/dl', h.deps);
    expect(h.log.partials).toEqual([]);
    expect(h.log.sends).toHaveLength(1);
    expect(envelope.receipts).toEqual([{ sdbh: 'S1', status: 'sent', verify: 'ok' }]);
  });

  it('多个 sdbh 串行（不并发）', async () => {
    let active = 0;
    let maxActive = 0;
    const h = makeHarness({
      processCourtLinkDetailed: async (url) =>
        wssdFor(url, {
          params: {
            sdbh: new URL(url).searchParams.get('sdbh') ?? 'S1',
            qdbh: 'Q1',
            sdsin: 'I1',
            mm: null,
          },
        }),
      sendReceipt: async (params) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await Promise.resolve();
        active -= 1;
        return {
          outcome: 'done',
          result: { sdbh: params.sdbh, status: 'sent', verify: 'ok' },
        };
      },
    });
    const text =
      'https://zxfw.court.gov.cn/x?sdbh=A https://zxfw.court.gov.cn/x?sdbh=B';
    const { envelope } = await runBatchCourtDownload(text, 'C:/dl', h.deps);
    expect(maxActive).toBe(1);
    expect(envelope.receipts).toEqual([
      { sdbh: 'A', status: 'sent', verify: 'ok' },
      { sdbh: 'B', status: 'sent', verify: 'ok' },
    ]);
  });
});

/* ============================== sent / partial ============================== */

describe('runBatchCourtDownload：sent 幂等与 partial', () => {
  it('库内已 sent → receipts skipped:true，不调内核、不降级', async () => {
    const h = makeHarness();
    h.rows.set('S1', sentRow('S1', 'ok'));
    const { envelope } = await runBatchCourtDownload(
      'https://zxfw.court.gov.cn/x?sdbh=S1',
      'C:/dl',
      h.deps,
    );
    expect(h.log.sends).toEqual([]);
    expect(h.log.partials).toEqual([]);
    expect(envelope.receipts).toEqual([
      { sdbh: 'S1', status: 'sent', verify: 'ok', verifyMethod: 'sjhm', skipped: true },
    ]);
  });

  it('已 sent + 本次 partial → 仍 sent skipped，不写 skipped_partial（不降级）', async () => {
    const h = makeHarness({
      processCourtLinkDetailed: async (url) =>
        wssdFor(url, { expected: 3, downloaded: 1, complete: false }),
    });
    h.rows.set('S1', sentRow('S1', 'ok'));
    const { envelope } = await runBatchCourtDownload(
      'https://zxfw.court.gov.cn/x?sdbh=S1',
      'C:/dl',
      h.deps,
    );
    expect(h.log.partials).toEqual([]);
    expect(envelope.receipts).toEqual([
      { sdbh: 'S1', status: 'sent', verify: 'ok', verifyMethod: 'sjhm', skipped: true },
    ]);
  });

  it('partial → 只落 skipped_partial（带归属信息、零内核调用）', async () => {
    const h = makeHarness({
      extractCaseNumber: () => CASE,
      processCourtLinkDetailed: async (url) =>
        wssdFor(url, { expected: 3, downloaded: 1, complete: false }),
    });
    const { envelope } = await runBatchCourtDownload(
      'https://zxfw.court.gov.cn/x?sdbh=S1',
      'C:/dl',
      h.deps,
    );
    expect(h.log.sends).toEqual([]);
    expect(h.log.partials).toHaveLength(1);
    expect(h.log.partials[0]).toMatchObject({
      sdbh: 'S1',
      qdbh: 'Q1',
      sdsin: 'I1',
      smsId: 42,
      deviceId: 'serial-1',
      caseNumber: CASE,
      downloaded: 1,
      expected: 3,
    });
    expect(envelope.receipts).toEqual([
      { sdbh: 'S1', status: 'skipped_partial', verify: null },
    ]);
  });

  it('内核返回 skipped_sent → receipts sent+skipped:true（透传库内 verifyMethod）', async () => {
    const h = makeHarness({
      sendReceipt: async () => ({
        outcome: 'skipped_sent',
        verify: 'ok',
        verifyMethod: 'zjhm',
      }),
    });
    const { envelope } = await runBatchCourtDownload(
      'https://zxfw.court.gov.cn/x?sdbh=S1',
      'C:/dl',
      h.deps,
    );
    expect(envelope.receipts).toEqual([
      { sdbh: 'S1', status: 'sent', verify: 'ok', verifyMethod: 'zjhm', skipped: true },
    ]);
  });

  it('内核 done 结果带 verifyMethod → receipts 原样透传（面板显示 zjhm）', async () => {
    const h = makeHarness({
      sendReceipt: async (params) => ({
        outcome: 'done',
        result: {
          sdbh: params.sdbh,
          status: 'sent',
          verify: 'ok',
          verifyMethod: 'zjhm',
        },
      }),
    });
    const { envelope } = await runBatchCourtDownload(
      'https://zxfw.court.gov.cn/x?sdbh=S1',
      'C:/dl',
      h.deps,
    );
    expect(envelope.receipts).toEqual([
      { sdbh: 'S1', status: 'sent', verify: 'ok', verifyMethod: 'zjhm' },
    ]);
  });
});

/* ============================== dxqm / unknown ============================== */

describe('runBatchCourtDownload：dxqm/unknown 永不签收', () => {
  it('dxqm 与 unknown 不读回执、不建行、不调内核；文件仍列入结果', async () => {
    const h = makeHarness({
      processCourtLinkDetailed: async (url) =>
        url.includes('dxqm')
          ? {
              files: [fileFor(url, '签字确认.pdf')],
              originalUrl: url,
              kind: 'dxqm',
              params: null,
              expected: 1,
              downloaded: 1,
              complete: true,
            }
          : {
              files: [],
              originalUrl: url,
              kind: 'unknown',
              params: null,
              expected: 0,
              downloaded: 0,
              complete: false,
            },
    });
    const text =
      'https://zxfw.court.gov.cn/dxqm?id=abc https://zxfw.court.gov.cn/other';
    const { envelope } = await runBatchCourtDownload(text, 'C:/dl', h.deps);
    expect(h.log.receiptReads).toEqual([]);
    expect(h.log.partials).toEqual([]);
    expect(h.log.sends).toEqual([]);
    expect(envelope.receipts).toEqual([]);
    expect(envelope.files).toEqual([
      { name: '签字确认.pdf', size: 10, path: 'C:/dl/签字确认.pdf' },
    ]);
  });
});

/* ============================== 失败不阻断 ============================== */

describe('runBatchCourtDownload：单链接失败不阻断整批', () => {
  it('内核抛错 → receipts 记 failed，后续 sdbh 继续签收', async () => {
    const calls: string[] = [];
    const h = makeHarness({
      processCourtLinkDetailed: async (url) =>
        wssdFor(url, {
          params: {
            sdbh: new URL(url).searchParams.get('sdbh') ?? 'S1',
            qdbh: 'Q1',
            sdsin: 'I1',
            mm: null,
          },
        }),
      sendReceipt: async (params) => {
        calls.push(params.sdbh);
        if (params.sdbh === 'S1') throw new Error('boom');
        return okSend(params.sdbh);
      },
    });
    const { envelope } = await runBatchCourtDownload(
      'https://zxfw.court.gov.cn/x?sdbh=S1 https://zxfw.court.gov.cn/x?sdbh=S2',
      'C:/dl',
      h.deps,
    );
    expect(calls).toEqual(['S1', 'S2']);
    expect(envelope.success).toBe(true);
    expect(envelope.receipts).toEqual([
      { sdbh: 'S1', status: 'failed', verify: null, lastError: 'boom' },
      { sdbh: 'S2', status: 'sent', verify: 'ok' },
    ] as BatchDownloadReceiptEntry[]);
  });

  it('下载抛错 → errors 保留且 sdsin 脱敏；其余链接照常入库/签收', async () => {
    const h = makeHarness({
      processCourtLinkDetailed: async (url) => {
        if (url.includes('sdbh=S0')) throw new Error('network down');
        return wssdFor(url);
      },
    });
    const bad = 'https://zxfw.court.gov.cn/x?sdbh=S0&sdsin=SECRET&qdbh=Q1';
    const good = 'https://zxfw.court.gov.cn/x?sdbh=S1';
    const { envelope } = await runBatchCourtDownload(`${bad} ${good}`, 'C:/dl', h.deps);

    expect(envelope.success).toBe(true);
    expect(envelope.urlCount).toBe(2);
    expect(envelope.errors).toHaveLength(1);
    expect(envelope.errors![0].url).toContain('sdsin=***');
    expect(envelope.errors![0].url).not.toContain('SECRET');
    expect(envelope.errors![0].error).toBe('network down');
    expect(h.log.adds).toHaveLength(1);
    expect(envelope.receipts).toEqual([{ sdbh: 'S1', status: 'sent', verify: 'ok' }]);
  });
});

/* ============================== 文件面（D5） ============================== */

describe('runBatchCourtDownload：files 过滤已删除路径（D5）', () => {
  it('哈希去重删掉的新副本不进 files；pdfCount 保持下载成功数；subpoena 事件不含已删路径', async () => {
    const h = makeHarness({
      processCourtLinkDetailed: async (url) => ({
        files: [fileFor(url, 'keep.pdf'), fileFor(url, '传票.pdf')],
        originalUrl: url,
        kind: 'wssd',
        params: { sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1', mm: null },
        expected: 2,
        downloaded: 2,
        complete: true,
      }),
      fileExists: (filePath) => filePath.endsWith('keep.pdf'),
    });
    const { envelope, subpoenaFiles } = await runBatchCourtDownload(
      'https://zxfw.court.gov.cn/x?sdbh=S1',
      'C:/dl',
      h.deps,
    );
    expect(h.log.adds).toHaveLength(2); // 入库仍逐文件发生（去重在 addCourtDocument 内）
    expect(envelope.pdfCount).toBe(2); // 下载成功数不因去重删文件而减少
    expect(envelope.files).toEqual([
      { name: 'keep.pdf', size: 10, path: 'C:/dl/keep.pdf' },
    ]);
    expect(envelope.hasSubpoena).toBe(false);
    expect(subpoenaFiles).toEqual([]);
  });
});

/* ============================== 真实内核串通 ============================== */

class KernelStore {
  rows = new Map<string, CourtReceiptRow>();
  events: string[] = [];
  hit: LatestSmsDeviceHit | null = null;

  getReceiptBySdbh(sdbh: string): CourtReceiptRow | null {
    return this.rows.get(sdbh) ?? null;
  }
  upsertReceiptAttempt(input: ReceiptAttemptInput): void {
    this.events.push(`attempt:${input.sdbh}`);
    this.rows.set(input.sdbh, { ...sentRow(input.sdbh, null), status: 'pending' });
  }
  markReceiptSent(input: ReceiptSentInput): void {
    this.events.push(`sent:${input.sdbh}`);
    this.rows.set(input.sdbh, {
      ...sentRow(input.sdbh, input.verifyResult ?? null),
      verify_method: input.verifyMethod ?? null,
      jyz_last4: input.jyzLast4 ?? null,
    });
  }
  markReceiptFailed(input: ReceiptFailedInput): void {
    this.events.push(`failed:${input.sdbh}`);
    this.rows.set(input.sdbh, {
      ...sentRow(input.sdbh, input.verifyResult ?? null),
      status: 'failed',
      last_error: input.lastError ?? null,
    });
  }
  markReceiptSkippedPartial(input: ReceiptSkippedPartialInput): void {
    this.events.push(`partial:${input.sdbh}`);
    this.rows.set(input.sdbh, { ...sentRow(input.sdbh, null), status: 'skipped_partial' });
  }
  findLatestSmsDeviceIdBySdbh(): LatestSmsDeviceHit | null {
    return this.hit;
  }
}

describe('runBatchCourtDownload → 共享内核：caseNumber/sourceText 均 null 仍试手机', () => {
  it('只发 sjhm 后 4 位，不生成 zjhm 候选（原告证件号查询收到 null 入参）', async () => {
    const httpCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const request = async (url: string, body: string) => {
      httpCalls.push({ url, body: JSON.parse(body) as Record<string, unknown> });
      if (url === GET_SFHY_KG_URL) {
        return { statusCode: 200, json: { code: 200, data: true }, raw: '' };
      }
      return { statusCode: 200, json: { code: 200 }, raw: '' };
    };
    const kernelStore = new KernelStore();
    kernelStore.hit = { smsId: 7, deviceId: 'serial-1', smsContent: null };
    const plaintiffInputs: Array<{
      caseNumber?: string | null;
      smsId?: number | null;
      sourceText?: string | null;
    }> = [];
    const receiptDeps: CourtReceiptDeps = {
      request,
      store: kernelStore,
      isSettingEnabled: () => true,
      now: () => NOW,
      findFallbackOwnNumbers: () => [],
      findPlaintiffIdLast4: (input) => {
        plaintiffInputs.push(input);
        return null;
      },
    };

    const h = makeHarness({
      // 空白消息文本（URL 由假件直接给出）→ 采集层把 sourceText 归一为 null；
      // caseNumber/smsContent 同为 null，模拟断链最坏输入。
      splitIntoSmsMessages: () => [''],
      extractCourtUrls: () => ['https://zxfw.court.gov.cn/x?sdbh=S1'],
      extractCaseNumber: () => null,
      findLatestSmsDeviceIdBySdbh: () => kernelStore.hit,
      sendReceipt: sendReceiptForSdbh,
      receiptDeps,
      resolveDeviceOwnNumbers: async () => [PHONE],
    });
    const { envelope } = await runBatchCourtDownload('pasted text', 'C:/dl', h.deps);

    expect(httpCalls.map((c) => c.url)).toEqual([
      GET_SFHY_KG_URL,
      CHECK_SDRYXX_URL,
      UPDATE_SDXX_BY_SDZT_URL,
    ]);
    const check = httpCalls.find((c) => c.url === CHECK_SDRYXX_URL)!;
    expect(check.body).toEqual({
      sdbh: 'S1',
      qdbh: 'Q1',
      sdsin: 'I1',
      jylx: 'sjhm',
      jyz: '2668',
    });
    expect(plaintiffInputs).toEqual([{ caseNumber: null, smsId: 7, sourceText: null }]);
    expect(envelope.receipts).toEqual([
      { sdbh: 'S1', status: 'sent', verify: 'ok', verifyMethod: 'sjhm' },
    ]);
    // 红线：envelope 不含完整手机号/证件号
    expect(JSON.stringify(envelope)).not.toContain(PHONE);
  });
});

/* ============================== 隐私红线 ============================== */

describe('runBatchCourtDownload：receipts / envelope 隐私红线', () => {
  it('lastError 与 envelope 不含完整手机号与 sdsin 原值（异常与内核结果两条路径）', async () => {
    const sensitive = `核验失败 phone=${PHONE} https://zxfw.court.gov.cn/x?sdsin=SECRET&qdbh=Q1`;
    const h = makeHarness({
      processCourtLinkDetailed: async (url) =>
        wssdFor(url, {
          params: {
            sdbh: new URL(url).searchParams.get('sdbh') ?? 'S1',
            qdbh: 'Q1',
            sdsin: 'I1',
            mm: null,
          },
        }),
      sendReceipt: async (params) => {
        // S1：内核抛错（批量 catch 路径）；S2：内核返回 done+failed 的 lastError
        if (params.sdbh === 'S1') throw new Error(sensitive);
        return {
          outcome: 'done',
          result: {
            sdbh: params.sdbh,
            status: 'failed',
            verify: null,
            lastError: sensitive,
          },
        };
      },
    });
    const { envelope } = await runBatchCourtDownload(
      'https://zxfw.court.gov.cn/x?sdbh=S1 https://zxfw.court.gov.cn/x?sdbh=S2',
      'C:/dl',
      h.deps,
    );

    expect(envelope.receipts).toHaveLength(2);
    for (const entry of envelope.receipts) {
      expect(entry.status).toBe('failed');
      expect(entry.lastError).toBeDefined();
      expect(entry.lastError).not.toContain(PHONE);
      expect(entry.lastError).not.toContain('SECRET');
      expect(entry.lastError).toContain('sdsin=***');
    }
    const serialized = JSON.stringify(envelope);
    expect(serialized).not.toContain(PHONE);
    expect(serialized).not.toContain('SECRET');
  });
});