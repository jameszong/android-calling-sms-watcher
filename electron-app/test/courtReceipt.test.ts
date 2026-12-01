/**
 * 法院文书签收回执编排测试（法院签收回执卡，2026-12-01；任务书 §3.3 / §5.1 / §5.2）。
 *
 * 零真实网络/零真机：HTTP 端点为注入假件（记录 url/body/timeout），数据层为内存假 store。
 * 钉死：
 *  - 触发门（设置开/实时/wssd/全下载/未 sent）；
 *  - getSfhyKg true/false/异常 → 核验/跳过/继续签收；
 *  - checkSdryxx 成功/失败/无号码 → ok/fail/no_phone，且三种情况都调用 updateSdxxBySdzt；
 *  - updateSdxxBySdzt 成功/失败/超时 → sent/failed，永不抛；
 *  - dxqm 永不回执；部分下载 skipped_partial 且零写调用；
 *  - 隐私：只把后 4 位发给法院，任何请求体不含完整号码。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  GET_SFHY_KG_URL,
  CHECK_SDRYXX_URL,
  UPDATE_SDXX_BY_SDZT_URL,
  shouldAutoReceipt,
  isReceiptSuccess,
  runAutoReceipts,
  sendManualReceipt,
  __resetReceiptGuardsForTest,
  type CourtReceiptDeps,
} from '../src/courtReceipt';

// P2-3：inFlight/sentInProcess 是模块级进程内状态；每个用例从干净状态开始（生产不重置）。
beforeEach(() => {
  __resetReceiptGuardsForTest();
});

/* ============================ 纯函数 ============================ */

describe('shouldAutoReceipt（触发条件表驱动，任务书 §3.3.1）', () => {
  const base = {
    enabled: true,
    settingEnabled: true,
    kind: 'wssd' as 'wssd' | 'dxqm' | 'unknown',
    paramsPresent: true,
    expected: 1,
    downloaded: 1,
    existingStatus: null as string | null,
  };
  const TABLE: Array<[string, Partial<typeof base>, string]> = [
    ['全部满足 → send', {}, 'send'],
    ['设置关 → skip（不建 row、不调用）', { settingEnabled: false }, 'skip'],
    ['非实时 → skip', { enabled: false }, 'skip'],
    ['dxqm → skip（永不签收）', { kind: 'dxqm' }, 'skip'],
    ['unknown → skip', { kind: 'unknown' }, 'skip'],
    ['wssd 缺参 → skip', { paramsPresent: false }, 'skip'],
    ['全部下载完成 → send', { expected: 2, downloaded: 2 }, 'send'],
    ['部分下载 → skipped_partial（建 row，不调用写端点）', { expected: 3, downloaded: 1 }, 'skipped_partial'],
    ['零下载 → skipped_partial', { expected: 2, downloaded: 0 }, 'skipped_partial'],
    ['expected=0（无文书）→ skip', { expected: 0, downloaded: 0 }, 'skip'],
    ['已 sent → skip（幂等）', { existingStatus: 'sent' }, 'skip'],
    ['failed → 可重试 send', { existingStatus: 'failed' }, 'send'],
    ['skipped_partial → 可重试 send', { existingStatus: 'skipped_partial' }, 'send'],
  ];

  it.each(TABLE)('%s', (_name, over, expected) => {
    expect(shouldAutoReceipt({ ...base, ...over })).toBe(expected);
  });
});

describe('isReceiptSuccess（回执结果判定，任务书 §3.3.2）', () => {
  const TABLE: Array<[string, number, unknown, boolean]> = [
    ['HTTP 200 + code=200', 200, { code: 200 }, true],
    ['HTTP 200 + success=true', 200, { success: true }, true],
    ['HTTP 200 + 业务失败', 200, { code: 500, msg: 'x' }, false],
    ['HTTP 200 + success=false', 200, { success: false }, false],
    ['HTTP 500 + code=200', 500, { code: 200 }, false],
    ['HTTP 204 + success=true', 204, { success: true }, true],
    ['JSON 解析失败（null）', 200, null, false],
    ['非对象 JSON', 200, 'yes' as unknown, false],
  ];

  it.each(TABLE)('%s', (_name, status, json, expected) => {
    expect(isReceiptSuccess(status, json)).toBe(expected);
  });
});

/* ============================ 假件 ============================ */

type Row = {
  sdbh: string;
  qdbh: string | null;
  sdsin: string | null;
  sms_id: number | null;
  device_id: string | null;
  case_number: string | null;
  status: string;
  verify_method: string | null;
  verify_result: string | null;
  jyz_last4: string | null;
  attempt_count: number;
  last_error: string | null;
  created_at: string;
  attempted_at: string | null;
  sent_at: string | null;
};

class FakeStore {
  rows = new Map<string, Row>();
  events: string[] = [];
  smsHit: { smsId: number; deviceId: string | null } | null = null;
  fallbackOwnNumber: string | null = null;

  getReceiptBySdbh(sdbh: string): Row | null {
    return this.rows.get(sdbh) ?? null;
  }

  upsertReceiptAttempt(input: {
    sdbh: string;
    qdbh?: string | null;
    sdsin?: string | null;
    smsId?: number | null;
    deviceId?: string | null;
    caseNumber?: string | null;
  }): void {
    this.events.push(`attempt:${input.sdbh}`);
    const prev = this.rows.get(input.sdbh);
    this.rows.set(input.sdbh, {
      sdbh: input.sdbh,
      qdbh: prev?.qdbh ?? input.qdbh ?? null,
      sdsin: prev?.sdsin ?? input.sdsin ?? null,
      sms_id: prev?.sms_id ?? input.smsId ?? null,
      device_id: prev?.device_id ?? input.deviceId ?? null,
      case_number: prev?.case_number ?? input.caseNumber ?? null,
      status: 'pending',
      verify_method: null,
      verify_result: null,
      jyz_last4: null,
      attempt_count: (prev?.attempt_count ?? 0) + 1,
      last_error: null,
      created_at: prev?.created_at ?? 't',
      attempted_at: 't',
      sent_at: null,
    });
  }

  markReceiptSent(input: {
    sdbh: string;
    verifyMethod?: string | null;
    verifyResult?: string | null;
    jyzLast4?: string | null;
  }): void {
    this.events.push(`sent:${input.sdbh}`);
    const row = this.rows.get(input.sdbh)!;
    Object.assign(row, {
      status: 'sent',
      verify_method: input.verifyMethod ?? null,
      verify_result: input.verifyResult ?? null,
      jyz_last4: input.jyzLast4 ?? null,
      last_error: null,
      sent_at: 't',
    });
  }

  markReceiptFailed(input: {
    sdbh: string;
    verifyMethod?: string | null;
    verifyResult?: string | null;
    jyzLast4?: string | null;
    lastError?: string | null;
  }): void {
    this.events.push(`failed:${input.sdbh}`);
    const row = this.rows.get(input.sdbh)!;
    Object.assign(row, {
      status: 'failed',
      verify_method: input.verifyMethod ?? null,
      verify_result: input.verifyResult ?? null,
      jyz_last4: input.jyzLast4 ?? null,
      last_error: String(input.lastError ?? '').slice(0, 500),
    });
  }

  markReceiptSkippedPartial(input: {
    sdbh: string;
    qdbh?: string | null;
    sdsin?: string | null;
    smsId?: number | null;
    deviceId?: string | null;
    caseNumber?: string | null;
    downloaded: number;
    expected: number;
  }): void {
    this.events.push(`partial:${input.sdbh}`);
    const prev = this.rows.get(input.sdbh);
    this.rows.set(input.sdbh, {
      ...(prev ?? {
        sdbh: input.sdbh,
        qdbh: input.qdbh ?? null,
        sdsin: input.sdsin ?? null,
        sms_id: input.smsId ?? null,
        device_id: input.deviceId ?? null,
        case_number: input.caseNumber ?? null,
        verify_method: null,
        verify_result: null,
        jyz_last4: null,
        attempt_count: 0,
        created_at: 't',
        attempted_at: null,
        sent_at: null,
      }),
      status: 'skipped_partial',
      last_error: `下载不完整 ${input.downloaded}/${input.expected}`,
    } as Row);
  }

  findLatestSmsDeviceIdBySdbh(): { smsId: number; deviceId: string | null } | null {
    this.events.push('smsLookup');
    return this.smsHit;
  }

  findFallbackOwnNumber(): string | null {
    return this.fallbackOwnNumber;
  }
}

interface Reply {
  status?: number;
  json?: unknown;
  throws?: boolean;
}

interface HttpCall {
  url: string;
  body: Record<string, unknown>;
  timeout: number;
}

function makeHttp(replies: { kg?: Reply; check?: Reply; update?: Reply }) {
  const calls: HttpCall[] = [];
  const request = async (url: string, body: string, timeout: number) => {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    calls.push({ url, body: parsed, timeout });
    const reply =
      url === GET_SFHY_KG_URL ? replies.kg
        : url === CHECK_SDRYXX_URL ? replies.check
          : url === UPDATE_SDXX_BY_SDZT_URL ? replies.update
            : undefined;
    if (!reply) throw new Error(`unexpected url: ${url}`);
    if (reply.throws) throw new Error('network boom');
    return { statusCode: reply.status ?? 200, json: reply.json ?? null, raw: JSON.stringify(reply.json ?? null) };
  };
  return { request, calls };
}

function makeDeps(http: ReturnType<typeof makeHttp>, store: FakeStore, settingEnabled = true): CourtReceiptDeps {
  return {
    request: http.request,
    store,
    isSettingEnabled: () => settingEnabled,
    now: () => '2026-12-01T00:00:00.000Z',
    findFallbackOwnNumber: () => store.findFallbackOwnNumber(),
  };
}

const PHONE = '15580082668';

function wssdLink(over: Record<string, unknown> = {}) {
  return {
    originalUrl: 'https://zxfw.court.gov.cn/zxfw/index.html#/pagesAjkj/app/wssd/index?qdbh=Q1&sdbh=S1&sdsin=I1',
    kind: 'wssd' as const,
    params: { sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1', mm: null as string | null },
    expected: 1,
    downloaded: 1,
    complete: true,
    ...over,
  };
}

const AUTO_INPUT = {
  links: [wssdLink()],
  smsId: 5,
  deviceId: 'R5CN90784DH',
  caseNumber: '（2026）云2504民初1号',
  enabled: true,
  resolvePhone: () => PHONE,
};

/* ============================ 自动回执编排 ============================ */

describe('runAutoReceipts：设置/实时门控（不满足零建行零调用）', () => {
  it('设置关闭 → 零 store 事件、零 HTTP', async () => {
    const store = new FakeStore();
    const http = makeHttp({});
    await runAutoReceipts(AUTO_INPUT, makeDeps(http, store, false));
    expect(store.events).toEqual([]);
    expect(http.calls).toEqual([]);
  });

  it('enabled=false（非实时链路）→ 零 store 事件、零 HTTP', async () => {
    const store = new FakeStore();
    const http = makeHttp({});
    await runAutoReceipts({ ...AUTO_INPUT, enabled: false }, makeDeps(http, store));
    expect(store.events).toEqual([]);
    expect(http.calls).toEqual([]);
  });

  it('dxqm 链接 → 零 store 事件、零 HTTP（永不签收）', async () => {
    const store = new FakeStore();
    const http = makeHttp({});
    const dxqm = wssdLink({
      kind: 'dxqm',
      params: null,
      originalUrl: 'https://zxfw.court.gov.cn/zxfw/index.html#/pagesOther/pc/dxqm/index?id=abc',
    });
    await runAutoReceipts({ ...AUTO_INPUT, links: [dxqm] }, makeDeps(http, store));
    expect(store.events).toEqual([]);
    expect(http.calls).toEqual([]);
  });
});

describe('runAutoReceipts：部分下载 → skipped_partial 零写调用', () => {
  it('downloaded < expected：落 skipped_partial，不调任何端点', async () => {
    const store = new FakeStore();
    const http = makeHttp({});
    await runAutoReceipts(
      { ...AUTO_INPUT, links: [wssdLink({ expected: 3, downloaded: 1, complete: false })] },
      makeDeps(http, store),
    );
    expect(store.events).toEqual(['partial:S1']);
    expect(store.rows.get('S1')?.status).toBe('skipped_partial');
    expect(store.rows.get('S1')?.last_error).toContain('1/3');
    expect(http.calls).toEqual([]);
  });
});

describe('runAutoReceipts：核验与签收顺序', () => {
  it('需要核验 + 有号码：kg → check(jyz=后4位) → update，sent', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: true } },
      check: { json: { code: 200 } },
      update: { json: { code: 200 } },
    });
    const results = await runAutoReceipts(AUTO_INPUT, makeDeps(http, store));

    expect(http.calls.map((c) => c.url)).toEqual([GET_SFHY_KG_URL, CHECK_SDRYXX_URL, UPDATE_SDXX_BY_SDZT_URL]);
    expect(http.calls.map((c) => c.timeout)).toEqual([10000, 10000, 15000]);
    expect(http.calls[0].body).toEqual({ sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1' });
    expect(http.calls[1].body).toEqual({
      sdbh: 'S1',
      qdbh: 'Q1',
      sdsin: 'I1',
      jylx: 'sjhm',
      jyz: '2668',
    });
    expect(http.calls[2].body).toEqual({ sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1' });
    expect(store.events).toEqual(['attempt:S1', 'sent:S1']);
    const row = store.rows.get('S1')!;
    expect(row.status).toBe('sent');
    expect(row.verify_method).toBe('sjhm');
    expect(row.verify_result).toBe('ok');
    expect(row.jyz_last4).toBe('2668');
    expect(results).toEqual([{ sdbh: 'S1', status: 'sent', verify: 'ok' }]);
  });

  it('成功判据 success=true（无 code）也记 sent', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: false } },
      update: { json: { success: true } },
    });
    await runAutoReceipts(AUTO_INPUT, makeDeps(http, store));
    expect(store.rows.get('S1')?.status).toBe('sent');
    expect(store.rows.get('S1')?.verify_result).toBe('not_required');
  });

  it('mm 非空时透传到三个端点 body', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: true } },
      check: { json: { code: 200 } },
      update: { json: { code: 200 } },
    });
    await runAutoReceipts(
      {
        ...AUTO_INPUT,
        links: [wssdLink({ params: { sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1', mm: 'M1' } })],
      },
      makeDeps(http, store),
    );
    for (const call of http.calls) expect(call.body.mm).toBe('M1');
  });

  it('取不到号码 → no_phone，跳过 check 但仍调用 update 并 sent', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: true } },
      update: { json: { code: 200 } },
    });
    await runAutoReceipts({ ...AUTO_INPUT, resolvePhone: () => null }, makeDeps(http, store));
    expect(http.calls.map((c) => c.url)).toEqual([GET_SFHY_KG_URL, UPDATE_SDXX_BY_SDZT_URL]);
    expect(store.rows.get('S1')?.verify_result).toBe('no_phone');
    expect(store.rows.get('S1')?.status).toBe('sent');
  });

  it('取号函数抛错 → 按 null 处理（no_phone），仍尝试签收', async () => {
    const store = new FakeStore();
    const http = makeHttp({ kg: { json: { data: true } }, update: { json: { code: 200 } } });
    await runAutoReceipts(
      {
        ...AUTO_INPUT,
        resolvePhone: () => {
          throw new Error('adb down');
        },
      },
      makeDeps(http, store),
    );
    expect(store.rows.get('S1')?.verify_result).toBe('no_phone');
    expect(http.calls.map((c) => c.url)).toContain(UPDATE_SDXX_BY_SDZT_URL);
  });

  it('getSfhyKg data!==true → not_required，不调 check，仍签收', async () => {
    const store = new FakeStore();
    const http = makeHttp({ kg: { json: { data: false } }, update: { json: { code: 200 } } });
    await runAutoReceipts(AUTO_INPUT, makeDeps(http, store));
    expect(http.calls.map((c) => c.url)).toEqual([GET_SFHY_KG_URL, UPDATE_SDXX_BY_SDZT_URL]);
    expect(store.rows.get('S1')?.verify_result).toBe('not_required');
  });

  it('getSfhyKg 网络异常 → check_error，仍继续签收', async () => {
    const store = new FakeStore();
    const http = makeHttp({ kg: { throws: true }, update: { json: { code: 200 } } });
    await runAutoReceipts(AUTO_INPUT, makeDeps(http, store));
    expect(http.calls.map((c) => c.url)).toEqual([GET_SFHY_KG_URL, UPDATE_SDXX_BY_SDZT_URL]);
    expect(store.rows.get('S1')?.verify_result).toBe('check_error');
    expect(store.rows.get('S1')?.status).toBe('sent');
  });

  // P2-1（2026-12-01 收口）：官方 bundle 同时接受 boolean true 与字符串 'true'；
  // 只有 HTTP 200 且二者之一才进入核验，其余（false/非 200）记 not_required 但照常签收。
  it.each([
    ['boolean true → 进入核验', { json: { data: true } }, 'ok', true],
    ['字符串 "true" → 进入核验', { json: { data: 'true' } }, 'ok', true],
    ['false → not_required，不调 check', { json: { data: false } }, 'not_required', false],
    [
      '非 200 → not_required，不调 check',
      { status: 500, json: { data: true } },
      'not_required',
      false,
    ],
  ] as const)('%s', async (_name, kgReply, verifyResult, checkCalled) => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: kgReply,
      check: { json: { code: 200 } },
      update: { json: { code: 200 } },
    });
    await runAutoReceipts(AUTO_INPUT, makeDeps(http, store));

    const row = store.rows.get('S1')!;
    expect(row.verify_result).toBe(verifyResult);
    expect(http.calls.some((c) => c.url === CHECK_SDRYXX_URL)).toBe(checkCalled);
    // 用户裁决：核验问题绝不阻断签收
    expect(http.calls.some((c) => c.url === UPDATE_SDXX_BY_SDZT_URL)).toBe(true);
    expect(row.status).toBe('sent');
  });

  it('checkSdryxx 业务失败 → fail，仍调用 update', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: true } },
      check: { status: 500, json: { code: 500 } },
      update: { json: { code: 200 } },
    });
    await runAutoReceipts(AUTO_INPUT, makeDeps(http, store));
    expect(store.rows.get('S1')?.verify_result).toBe('fail');
    expect(store.rows.get('S1')?.status).toBe('sent');
    expect(http.calls.map((c) => c.url)).toEqual([GET_SFHY_KG_URL, CHECK_SDRYXX_URL, UPDATE_SDXX_BY_SDZT_URL]);
  });

  it('checkSdryxx 网络异常 → check_error，仍调用 update', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: true } },
      check: { throws: true },
      update: { json: { code: 200 } },
    });
    await runAutoReceipts(AUTO_INPUT, makeDeps(http, store));
    expect(store.rows.get('S1')?.verify_result).toBe('check_error');
    expect(store.rows.get('S1')?.status).toBe('sent');
  });

  it('checkSdryxx 成功但 update 失败 → failed（核验痕迹保留）', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: true } },
      check: { json: { code: 200 } },
      update: { status: 500, json: { code: 500 } },
    });
    await runAutoReceipts(AUTO_INPUT, makeDeps(http, store));
    const row = store.rows.get('S1')!;
    expect(row.status).toBe('failed');
    expect(row.verify_result).toBe('ok');
    expect(row.jyz_last4).toBe('2668');
    expect(row.last_error).toContain('HTTP 500');
  });

  it('update 业务失败（HTTP 200 code!=200）→ failed', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: false } },
      update: { json: { code: 500 } },
    });
    await runAutoReceipts(AUTO_INPUT, makeDeps(http, store));
    expect(store.rows.get('S1')?.status).toBe('failed');
    expect(store.rows.get('S1')?.last_error).toContain('业务');
  });

  it('update 网络异常 → failed，runAutoReceipts 不抛', async () => {
    const store = new FakeStore();
    const http = makeHttp({ kg: { json: { data: false } }, update: { throws: true } });
    await expect(runAutoReceipts(AUTO_INPUT, makeDeps(http, store))).resolves.toBeDefined();
    expect(store.rows.get('S1')?.status).toBe('failed');
  });

  it('已 sent → 幂等跳过（零 HTTP、零 attempt）', async () => {
    const store = new FakeStore();
    store.rows.set('S1', {
      ...({
        sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1', sms_id: 1, device_id: 'D', case_number: null,
        verify_method: 'sjhm', verify_result: 'ok', jyz_last4: '2668',
        attempt_count: 1, last_error: null, created_at: 't', attempted_at: 't', sent_at: 't',
      } as Row),
      status: 'sent',
    });
    const http = makeHttp({});
    await runAutoReceipts(AUTO_INPUT, makeDeps(http, store));
    expect(store.events).toEqual([]);
    expect(http.calls).toEqual([]);
  });

  it('failed 可重试：attempt_count 递增', async () => {
    const store = new FakeStore();
    store.rows.set('S1', {
      sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1', sms_id: 1, device_id: 'D', case_number: null,
      status: 'failed', verify_method: null, verify_result: 'no_phone', jyz_last4: null,
      attempt_count: 1, last_error: 'HTTP 500', created_at: 't', attempted_at: 't', sent_at: null,
    });
    const http = makeHttp({ kg: { json: { data: false } }, update: { json: { code: 200 } } });
    await runAutoReceipts(AUTO_INPUT, makeDeps(http, store));
    expect(store.rows.get('S1')?.attempt_count).toBe(2);
    expect(store.rows.get('S1')?.status).toBe('sent');
  });

  it('同批多个链接按 sdbh 去重（一次尝试）', async () => {
    const store = new FakeStore();
    const http = makeHttp({ kg: { json: { data: false } }, update: { json: { code: 200 } } });
    await runAutoReceipts(
      { ...AUTO_INPUT, links: [wssdLink(), wssdLink()] },
      makeDeps(http, store),
    );
    expect(store.events).toEqual(['attempt:S1', 'sent:S1']);
    expect(http.calls.filter((c) => c.url === UPDATE_SDXX_BY_SDZT_URL)).toHaveLength(1);
  });

  it('号码解析每批只调一次并缓存（两个批次）', async () => {
    const store = new FakeStore();
    const resolvePhone = vi.fn(() => PHONE);
    const http = makeHttp({
      kg: { json: { data: true } },
      check: { json: { code: 200 } },
      update: { json: { code: 200 } },
    });
    const link2 = wssdLink({ params: { sdbh: 'S2', qdbh: 'Q2', sdsin: 'I2', mm: null } });
    await runAutoReceipts(
      { ...AUTO_INPUT, links: [wssdLink(), link2], resolvePhone },
      makeDeps(http, store),
    );
    expect(resolvePhone).toHaveBeenCalledTimes(1);
    expect(store.rows.get('S1')?.status).toBe('sent');
    expect(store.rows.get('S2')?.status).toBe('sent');
  });

  it('隐私：请求体只含后 4 位，不含完整号码', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: true } },
      check: { json: { code: 200 } },
      update: { json: { code: 200 } },
    });
    await runAutoReceipts(AUTO_INPUT, makeDeps(http, store));
    const dumped = JSON.stringify(http.calls);
    expect(dumped).not.toContain(PHONE);
    expect(http.calls[1].body.jyz).toBe('2668');
  });
});

/* ============================ 手动补签 ============================ */

const WSSD_URL =
  'https://zxfw.court.gov.cn/zxfw/index.html#/pagesAjkj/app/wssd/index?qdbh=Q1&sdbh=S1&sdsin=I1';
const DXQM_URL =
  'https://zxfw.court.gov.cn/zxfw/index.html#/pagesOther/pc/dxqm/index?id=abc123';
const UNKNOWN_URL = 'https://zxfw.court.gov.cn/zxfw/index.html#/pagesAjkj/app/other/index?x=1';

describe('sendManualReceipt（手动补签，任务书 §3.3.4）', () => {
  it('dxqm 链接 → 明确错误，零 HTTP、零写', async () => {
    const store = new FakeStore();
    const http = makeHttp({});
    const res = await sendManualReceipt({ url: DXQM_URL }, makeDeps(http, store));
    expect(res.ok).toBe(false);
    expect(res.message).toContain('dxqm');
    expect(http.calls).toEqual([]);
    expect(store.events).toEqual([]);
  });

  it('未知链接（非 wssd）→ 明确错误，零 HTTP', async () => {
    const store = new FakeStore();
    const http = makeHttp({});
    const res = await sendManualReceipt({ url: UNKNOWN_URL }, makeDeps(http, store));
    expect(res.ok).toBe(false);
    expect(http.calls).toEqual([]);
  });

  it('空 url → 明确错误', async () => {
    const store = new FakeStore();
    const http = makeHttp({});
    const res = await sendManualReceipt({ url: '   ' }, makeDeps(http, store));
    expect(res.ok).toBe(false);
    expect(http.calls).toEqual([]);
  });

  // P2-2（2026-12-01 收口）：手动补签是唯一显式写入口，解析前先校验官方域，
  // 非 zxfw.court.gov.cn 的 host 一律拒绝（含仿冒后缀），零 HTTP、零建行。
  it.each([
    ['非法院域', 'https://evil.example.com/zxfw/index.html#/pagesAjkj/app/wssd/index?qdbh=Q1&sdbh=S1&sdsin=I1'],
    ['仿冒后缀域', 'https://zxfw.court.gov.cn.evil.com/zxfw/index.html#/pagesAjkj/app/wssd/index?qdbh=Q1&sdbh=S1&sdsin=I1'],
    ['不可解析 URL', 'not a url'],
  ])('%s → 拒绝且零 HTTP/零 store', async (_name, url) => {
    const store = new FakeStore();
    const http = makeHttp({});
    const res = await sendManualReceipt({ url }, makeDeps(http, store));
    expect(res.ok).toBe(false);
    expect(res.status).toBe('error');
    expect(res.message).toContain('zxfw.court.gov.cn');
    expect(http.calls).toEqual([]);
    expect(store.events).toEqual([]);
  });

  it('host 大小写不敏感：ZXFW.COURT.GOV.CN 视为官方域并正常处理', async () => {
    const store = new FakeStore();
    store.smsHit = { smsId: 1, deviceId: 'DEV' };
    const http = makeHttp({ kg: { json: { data: false } }, update: { json: { code: 200 } } });
    const url = WSSD_URL.replace('zxfw.court.gov.cn', 'ZXFW.COURT.GOV.CN');
    const res = await sendManualReceipt({ url, resolvePhone: () => PHONE }, makeDeps(http, store));
    expect(res).toMatchObject({ ok: true, status: 'sent', sdbh: 'S1' });
  });

  it('wssd：从最新 sms 取设备并解析号码 → 走同一编排，返回 sent/ok', async () => {
    const store = new FakeStore();
    store.smsHit = { smsId: 77, deviceId: 'R5CN90784DH' };
    const http = makeHttp({
      kg: { json: { data: true } },
      check: { json: { code: 200 } },
      update: { json: { code: 200 } },
    });
    const resolvePhone = vi.fn(() => PHONE);
    const res = await sendManualReceipt(
      { url: WSSD_URL, resolvePhone },
      makeDeps(http, store),
    );
    expect(res).toMatchObject({ ok: true, status: 'sent', verify: 'ok', sdbh: 'S1' });
    expect(resolvePhone).toHaveBeenCalledWith('R5CN90784DH');
    expect(store.rows.get('S1')?.sms_id).toBe(77);
    expect(store.rows.get('S1')?.device_id).toBe('R5CN90784DH');
    expect(http.calls.map((c) => c.url)).toEqual([GET_SFHY_KG_URL, CHECK_SDRYXX_URL, UPDATE_SDXX_BY_SDZT_URL]);
  });

  it('已 sent → 直接返回已签收（零 HTTP、零 attempt）', async () => {
    const store = new FakeStore();
    store.rows.set('S1', {
      sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1', sms_id: 1, device_id: 'D', case_number: null,
      status: 'sent', verify_method: 'sjhm', verify_result: 'ok', jyz_last4: '2668',
      attempt_count: 1, last_error: null, created_at: 't', attempted_at: 't', sent_at: 't',
    });
    const http = makeHttp({});
    const res = await sendManualReceipt({ url: WSSD_URL }, makeDeps(http, store));
    expect(res).toMatchObject({ ok: true, status: 'sent', verify: 'ok', sdbh: 'S1' });
    expect(store.events).toEqual([]);
    expect(http.calls).toEqual([]);
  });

  it('failed 可重试（attempt_count 递增）', async () => {
    const store = new FakeStore();
    store.rows.set('S1', {
      sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1', sms_id: 1, device_id: 'D', case_number: null,
      status: 'failed', verify_method: null, verify_result: 'no_phone', jyz_last4: null,
      attempt_count: 1, last_error: 'HTTP 500', created_at: 't', attempted_at: 't', sent_at: null,
    });
    const http = makeHttp({ kg: { json: { data: false } }, update: { json: { code: 200 } } });
    const res = await sendManualReceipt(
      { url: WSSD_URL, resolvePhone: () => PHONE },
      makeDeps(http, store),
    );
    expect(res.ok).toBe(true);
    expect(store.rows.get('S1')?.attempt_count).toBe(2);
  });

  it('设置关闭也允许手动补签（用户显式动作）', async () => {
    const store = new FakeStore();
    store.smsHit = { smsId: 1, deviceId: 'DEV' };
    const http = makeHttp({ kg: { json: { data: false } }, update: { json: { code: 200 } } });
    const res = await sendManualReceipt(
      { url: WSSD_URL, resolvePhone: () => PHONE },
      makeDeps(http, store, false),
    );
    expect(res.ok).toBe(true);
    expect(http.calls.length).toBeGreaterThan(0);
  });

  it('无 sms 命中 → 用任意已配置 own_number 的设备号码', async () => {
    const store = new FakeStore();
    store.smsHit = null;
    store.fallbackOwnNumber = PHONE;
    const http = makeHttp({
      kg: { json: { data: true } },
      check: { json: { code: 200 } },
      update: { json: { code: 200 } },
    });
    const resolvePhone = vi.fn(() => null);
    const res = await sendManualReceipt(
      { url: WSSD_URL, resolvePhone },
      makeDeps(http, store),
    );
    expect(res.ok).toBe(true);
    expect(resolvePhone).toHaveBeenCalledWith(null);
    expect(http.calls[1].body.jyz).toBe('2668');
  });

  it('签收失败 → ok:false,status=failed，message 带原因', async () => {
    const store = new FakeStore();
    store.smsHit = { smsId: 1, deviceId: 'DEV' };
    const http = makeHttp({ kg: { json: { data: false } }, update: { status: 500, json: { code: 500 } } });
    const res = await sendManualReceipt(
      { url: WSSD_URL, resolvePhone: () => PHONE },
      makeDeps(http, store),
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(res.message).toContain('HTTP 500');
  });
});

/* ===================== P2-3：同 sdbh 进程内重复写守卫 ===================== */

describe('P2-3 进程内守卫：同 sdbh 只写一次', () => {
  it('并发两次自动回执：只发生一次 attempt 与一次 update', async () => {
    const store = new FakeStore();
    const http = makeHttp({ kg: { json: { data: false } }, update: { json: { code: 200 } } });
    const deps = makeDeps(http, store);

    const [a, b] = await Promise.all([
      runAutoReceipts(AUTO_INPUT, deps),
      runAutoReceipts(AUTO_INPUT, deps),
    ]);

    expect(store.events).toEqual(['attempt:S1', 'sent:S1']);
    expect(http.calls.filter((c) => c.url === UPDATE_SDXX_BY_SDZT_URL)).toHaveLength(1);
    // 只有首个调用产出结果；后来者静默跳过（自动路径无 skip 结果形状）
    expect([...a, ...b]).toHaveLength(1);
  });

  it('markReceiptSent 落库失败（库内仍 pending）→ 第二次自动调用不再 update', async () => {
    const store = new FakeStore();
    store.markReceiptSent = () => {
      throw new Error('db down');
    };
    const http = makeHttp({ kg: { json: { data: false } }, update: { json: { code: 200 } } });
    const deps = makeDeps(http, store);

    const first = await runAutoReceipts(AUTO_INPUT, deps);
    expect(first).toHaveLength(1);
    expect(first[0].status).toBe('sent');
    // 落库失败 ⇒ 库内仍是 pending，若只看库会再写一次；进程内 sent 守卫必须拦住
    expect(store.rows.get('S1')?.status).toBe('pending');

    const second = await runAutoReceipts(AUTO_INPUT, deps);
    expect(second).toEqual([]);
    expect(http.calls.filter((c) => c.url === UPDATE_SDXX_BY_SDZT_URL)).toHaveLength(1);
  });

  it('手动并发：第二次返回「正在签收」且不调写端点', async () => {
    const store = new FakeStore();
    store.smsHit = { smsId: 1, deviceId: 'DEV' };
    const http = makeHttp({ kg: { json: { data: false } }, update: { json: { code: 200 } } });
    const deps = makeDeps(http, store);

    const first = sendManualReceipt({ url: WSSD_URL, resolvePhone: () => PHONE }, deps);
    const second = await sendManualReceipt({ url: WSSD_URL, resolvePhone: () => PHONE }, deps);
    const firstRes = await first;

    expect(firstRes).toMatchObject({ ok: true, status: 'sent' });
    expect(second.ok).toBe(false);
    expect(second.status).toBe('pending');
    expect(second.message).toContain('正在签收');
    expect(http.calls.filter((c) => c.url === UPDATE_SDXX_BY_SDZT_URL)).toHaveLength(1);
  });

  it('签收成功但落库失败：手动第二次直接返回已签收且不调写端点', async () => {
    const store = new FakeStore();
    store.smsHit = { smsId: 1, deviceId: 'DEV' };
    store.markReceiptSent = () => {
      throw new Error('db down');
    };
    const http = makeHttp({ kg: { json: { data: false } }, update: { json: { code: 200 } } });
    const deps = makeDeps(http, store);

    const first = await sendManualReceipt({ url: WSSD_URL, resolvePhone: () => PHONE }, deps);
    expect(first).toMatchObject({ ok: true, status: 'sent', sdbh: 'S1' });

    const second = await sendManualReceipt({ url: WSSD_URL, resolvePhone: () => PHONE }, deps);
    expect(second).toMatchObject({ ok: true, status: 'sent', sdbh: 'S1' });
    expect(second.message).toContain('已签收');
    expect(http.calls.filter((c) => c.url === UPDATE_SDXX_BY_SDZT_URL)).toHaveLength(1);
  });
});

/* ===================== P2-4：钉住两个已裁决行为 ===================== */

describe('P2-4 已裁决行为', () => {
  it('upsertReceiptAttempt 抛错 → 零 update、返回 failed（DB 记账失败不签收）', async () => {
    const store = new FakeStore();
    store.upsertReceiptAttempt = () => {
      throw new Error('db down');
    };
    const http = makeHttp({ kg: { json: { data: false } }, update: { json: { code: 200 } } });

    const results = await runAutoReceipts(AUTO_INPUT, makeDeps(http, store));

    expect(results).toEqual([
      { sdbh: 'S1', status: 'failed', verify: null, lastError: '记录回执失败' },
    ]);
    expect(http.calls).toEqual([]);
  });

  it('手动：deviceId 非 null 且 resolvePhone 返回 null → 不用兜底号码，no_phone 仍尝试签收', async () => {
    const store = new FakeStore();
    store.smsHit = { smsId: 77, deviceId: 'R5CN90784DH' };
    store.fallbackOwnNumber = PHONE;
    const fallbackSpy = vi.spyOn(store, 'findFallbackOwnNumber');
    const http = makeHttp({
      kg: { json: { data: true } },
      check: { json: { code: 200 } },
      update: { json: { code: 200 } },
    });

    const res = await sendManualReceipt(
      { url: WSSD_URL, resolvePhone: () => null },
      makeDeps(http, store),
    );

    // 裁决：严格使用接收设备号码——设备已知但取不到号，不得拿别的设备号码顶替
    expect(fallbackSpy).not.toHaveBeenCalled();
    expect(res).toMatchObject({ ok: true, status: 'sent', verify: 'no_phone', sdbh: 'S1' });
    expect(http.calls.map((c) => c.url)).toEqual([GET_SFHY_KG_URL, UPDATE_SDXX_BY_SDZT_URL]);
    expect(store.rows.get('S1')?.verify_result).toBe('no_phone');
    expect(store.rows.get('S1')?.status).toBe('sent');
  });
});