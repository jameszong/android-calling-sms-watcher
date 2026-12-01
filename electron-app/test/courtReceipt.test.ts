/**
 * 法院文书签收回执编排测试（2026-12-01 v1；2026-12-01 v2/A2 双卡 + 证件号兜底）。
 *
 * 零真实网络/零真机：HTTP 端点为注入假件（记录 url/body/timeout），数据层为内存假 store，
 * 原告证件号查询为注入假件。
 *
 * 钉死（任务书 v2 §3.4 / §5）：
 *  - 核验候选显式序列：手机号（≤2，sjhm）→ 原告证件号后 4 位（zjhm，可含字母）；
 *  - 2xx+code===200 成功；2xx+code!==200 业务失败试下一候选；非 2xx/网络异常
 *    → check_error 并停止（429/5xx 不得当业务失败）；
 *  - 无手机号仍试证件号；两者皆无 → no_credential；全部业务失败 → fail；
 *  - **无论核验结果**都调用 updateSdxxBySdzt；
 *  - 共享内核：sent 幂等、进程内守卫、最新短信归属、deviceId 非 null 不跨设备兜底；
 *  - 隐私：只发后 4 位，请求体不含完整手机号/证件号。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  GET_SFHY_KG_URL,
  CHECK_SDRYXX_URL,
  UPDATE_SDXX_BY_SDZT_URL,
  shouldAutoReceipt,
  isReceiptSuccess,
  isCheckSuccess,
  buildVerifyCandidates,
  runAutoReceipts,
  sendReceiptForSdbh,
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

describe('isReceiptSuccess（签收结果判定，任务书 §3.3.2）', () => {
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

describe('isCheckSuccess（核验判据：2xx 且 code===200，v2 §3.4）', () => {
  it.each([
    ['HTTP 200 + code=200', 200, { code: 200 }, true],
    ['HTTP 204 + code=200', 204, { code: 200 }, true],
    ['HTTP 200 + code!==200（业务失败）', 200, { code: 500 }, false],
    ['HTTP 200 + 仅 success=true（不冒充）', 200, { success: true }, false],
    ['HTTP 429 + code=200', 429, { code: 200 }, false],
    ['HTTP 500 + code=200', 500, { code: 200 }, false],
    ['null', 200, null, false],
  ])('%s', (_name, status, json, expected) => {
    expect(isCheckSuccess(status, json)).toBe(expected);
  });
});

describe('buildVerifyCandidates（显式候选序列，v2 §3.4）', () => {
  it.each([
    [
      '两手机 + 证件号 → 按序 3 个候选',
      { phones: ['15580082668', '13900001234'], idLast4: '4U2Q' },
      [
        { method: 'sjhm', jyz: '2668' },
        { method: 'sjhm', jyz: '1234' },
        { method: 'zjhm', jyz: '4U2Q' },
      ],
    ],
    [
      '同一手机号去重',
      { phones: ['15580082668', '15580082668'], idLast4: null },
      [{ method: 'sjhm', jyz: '2668' }],
    ],
    [
      '非法手机号（serial/短号）跳过',
      { phones: ['R5CN90784DH', '110', '15580082668'], idLast4: null },
      [{ method: 'sjhm', jyz: '2668' }],
    ],
    [
      '最多 2 个手机候选（第 3 个忽略）',
      { phones: ['15580082668', '13900001234', '13700005678'], idLast4: null },
      [
        { method: 'sjhm', jyz: '2668' },
        { method: 'sjhm', jyz: '1234' },
      ],
    ],
    ['无手机 → 仅证件号', { phones: [], idLast4: '4U2Q' }, [{ method: 'zjhm', jyz: '4U2Q' }]],
    ['证件号字母原样保留（4U2Q）', { phones: [], idLast4: '4U2Q' }, [{ method: 'zjhm', jyz: '4U2Q' }]],
    ['无任何凭据 → 空序列', { phones: [], idLast4: null }, []],
    ['空白证件号忽略', { phones: [], idLast4: '   ' }, []],
  ])('%s', (_name, input, expected) => {
    expect(buildVerifyCandidates(input)).toEqual(expected);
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

interface SmsHit {
  smsId: number;
  deviceId: string | null;
  smsContent: string | null;
}

class FakeStore {
  rows = new Map<string, Row>();
  events: string[] = [];
  smsHit: SmsHit | null = null;
  fallbackOwnNumbers: string[] = [];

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

  findLatestSmsDeviceIdBySdbh(): SmsHit | null {
    return this.smsHit;
  }

  findFallbackOwnNumbers(): string[] {
    return this.fallbackOwnNumbers;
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

function makeHttp(replies: { kg?: Reply; check?: Reply | Reply[]; update?: Reply }) {
  const calls: HttpCall[] = [];
  let checkIndex = 0;
  const request = async (url: string, body: string, timeout: number) => {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    calls.push({ url, body: parsed, timeout });
    let reply: Reply | undefined;
    if (url === GET_SFHY_KG_URL) reply = replies.kg;
    else if (url === CHECK_SDRYXX_URL) {
      const seq = Array.isArray(replies.check) ? replies.check : [replies.check];
      reply = seq[Math.min(checkIndex, seq.length - 1)];
      checkIndex += 1;
    } else if (url === UPDATE_SDXX_BY_SDZT_URL) reply = replies.update;
    if (!reply) throw new Error(`unexpected url: ${url}`);
    if (reply.throws) throw new Error('network boom');
    return {
      statusCode: reply.status ?? 200,
      json: reply.json ?? null,
      raw: JSON.stringify(reply.json ?? null),
    };
  };
  return { request, calls };
}

function makeDeps(
  http: ReturnType<typeof makeHttp>,
  store: FakeStore,
  opts: {
    settingEnabled?: boolean;
    idLast4?: string | null;
    findPlaintiffIdLast4?: CourtReceiptDeps['findPlaintiffIdLast4'];
  } = {},
): CourtReceiptDeps {
  return {
    request: http.request,
    store,
    isSettingEnabled: () => opts.settingEnabled !== false,
    now: () => '2026-12-01T00:00:00.000Z',
    findFallbackOwnNumbers: () => store.findFallbackOwnNumbers(),
    findPlaintiffIdLast4:
      opts.findPlaintiffIdLast4 ?? (() => (opts.idLast4 === undefined ? null : opts.idLast4)),
  };
}

const PHONE = '15580082668';
const PHONE2 = '13900001234';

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
  smsContent: '【某某人民法院】上海金锜镒信息服务有限公司：……',
  enabled: true,
  resolvePhones: () => [PHONE],
};

const checkBodies = (http: ReturnType<typeof makeHttp>) =>
  http.calls.filter((c) => c.url === CHECK_SDRYXX_URL).map((c) => c.body);

/* ============================ 自动回执门控 ============================ */

describe('runAutoReceipts：设置/实时门控（不满足零建行零调用）', () => {
  it('设置关闭 → 零 store 事件、零 HTTP', async () => {
    const store = new FakeStore();
    const http = makeHttp({});
    await runAutoReceipts(AUTO_INPUT, makeDeps(http, store, { settingEnabled: false }));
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

  it('部分下载 → skipped_partial，零 HTTP', async () => {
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

/* ============================ 核验候选矩阵 ============================ */

describe('runAutoReceipts：核验候选序列（v2 §3.4）', () => {
  it('手机1成功：kg → check(sjhm/2668) → update，sent', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: true } },
      check: { json: { code: 200 } },
      update: { json: { code: 200 } },
    });
    const results = await runAutoReceipts(AUTO_INPUT, makeDeps(http, store));

    expect(http.calls.map((c) => c.url)).toEqual([
      GET_SFHY_KG_URL,
      CHECK_SDRYXX_URL,
      UPDATE_SDXX_BY_SDZT_URL,
    ]);
    expect(http.calls.map((c) => c.timeout)).toEqual([10000, 10000, 15000]);
    expect(http.calls[0].body).toEqual({ sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1' });
    expect(checkBodies(http)).toEqual([
      { sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1', jylx: 'sjhm', jyz: '2668' },
    ]);
    expect(http.calls[2].body).toEqual({ sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1' });
    expect(store.events).toEqual(['attempt:S1', 'sent:S1']);
    const row = store.rows.get('S1')!;
    expect(row.status).toBe('sent');
    expect(row.verify_method).toBe('sjhm');
    expect(row.verify_result).toBe('ok');
    expect(row.jyz_last4).toBe('2668');
    // P2 收口（2026-12-01）：核验方式随结果透传（面板据此显示 sjhm/zjhm）
    expect(results).toEqual([
      { sdbh: 'S1', status: 'sent', verify: 'ok', verifyMethod: 'sjhm' },
    ]);
  });

  it('手机1业务失败（2xx+code!=200）→ 手机2成功', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: true } },
      check: [{ json: { code: 500 } }, { json: { code: 200 } }],
      update: { json: { code: 200 } },
    });
    await runAutoReceipts(
      { ...AUTO_INPUT, resolvePhones: () => [PHONE, PHONE2] },
      makeDeps(http, store),
    );

    expect(checkBodies(http).map((b) => b.jyz)).toEqual(['2668', '1234']);
    expect(checkBodies(http).every((b) => b.jylx === 'sjhm')).toBe(true);
    const row = store.rows.get('S1')!;
    expect(row.verify_method).toBe('sjhm');
    expect(row.verify_result).toBe('ok');
    expect(row.jyz_last4).toBe('1234');
    expect(http.calls.filter((c) => c.url === UPDATE_SDXX_BY_SDZT_URL)).toHaveLength(1);
  });

  it('两手机全业务失败 → 证件号 zjhm 成功（字母 4U2Q 原样提交）', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: true } },
      check: [{ json: { code: 500 } }, { json: { code: 500 } }, { json: { code: 200 } }],
      update: { json: { code: 200 } },
    });
    const results = await runAutoReceipts(
      { ...AUTO_INPUT, resolvePhones: () => [PHONE, PHONE2] },
      makeDeps(http, store, { idLast4: '4U2Q' }),
    );

    const bodies = checkBodies(http);
    expect(bodies.map((b) => `${String(b.jylx)}:${String(b.jyz)}`)).toEqual([
      'sjhm:2668',
      'sjhm:1234',
      'zjhm:4U2Q',
    ]);
    const row = store.rows.get('S1')!;
    expect(row.verify_method).toBe('zjhm');
    expect(row.verify_result).toBe('ok');
    expect(row.jyz_last4).toBe('4U2Q');
    expect(row.status).toBe('sent');
    // 最终成功的是证件号候选 → 结果透传 zjhm（不因前两个手机候选而误报 sjhm）
    expect(results).toEqual([
      { sdbh: 'S1', status: 'sent', verify: 'ok', verifyMethod: 'zjhm' },
    ]);
  });

  it('无手机号 → 直接 zjhm 成功（无 phone 仍试证件号）', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: true } },
      check: { json: { code: 200 } },
      update: { json: { code: 200 } },
    });
    await runAutoReceipts(
      { ...AUTO_INPUT, resolvePhones: () => [] },
      makeDeps(http, store, { idLast4: '4U2Q' }),
    );

    expect(checkBodies(http)).toEqual([
      { sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1', jylx: 'zjhm', jyz: '4U2Q' },
    ]);
    expect(store.rows.get('S1')?.verify_method).toBe('zjhm');
    expect(store.rows.get('S1')?.status).toBe('sent');
  });

  it('全候选业务失败 → fail（更新仍调用）', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: true } },
      check: [{ json: { code: 500 } }, { json: { code: 500 } }, { json: { code: 501 } }],
      update: { json: { code: 200 } },
    });
    await runAutoReceipts(
      { ...AUTO_INPUT, resolvePhones: () => [PHONE, PHONE2] },
      makeDeps(http, store, { idLast4: '4U2Q' }),
    );

    expect(checkBodies(http)).toHaveLength(3);
    const row = store.rows.get('S1')!;
    expect(row.verify_result).toBe('fail');
    expect(row.verify_method).toBe('zjhm');
    expect(row.jyz_last4).toBe('4U2Q');
    expect(http.calls.some((c) => c.url === UPDATE_SDXX_BY_SDZT_URL)).toBe(true);
    expect(row.status).toBe('sent');
  });

  it.each([
    ['HTTP 500', { status: 500, json: { code: 500 } }],
    ['HTTP 429', { status: 429, json: { code: 429 } }],
  ])('%s → check_error 且不再试下一候选/证件号', async (_name, firstReply) => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: true } },
      check: [firstReply, { json: { code: 200 } }],
      update: { json: { code: 200 } },
    });
    const results = await runAutoReceipts(
      { ...AUTO_INPUT, resolvePhones: () => [PHONE, PHONE2] },
      makeDeps(http, store, { idLast4: '4U2Q' }),
    );

    expect(checkBodies(http)).toHaveLength(1);
    const row = store.rows.get('S1')!;
    expect(row.verify_result).toBe('check_error');
    expect(row.verify_method).toBe('sjhm');
    expect(row.jyz_last4).toBe('2668');
    expect(http.calls.some((c) => c.url === UPDATE_SDXX_BY_SDZT_URL)).toBe(true);
    expect(row.status).toBe('sent');
    // check_error 也透传“最后尝试的方式”，但 verify 仍是 check_error（不冒充成功）
    expect(results).toEqual([
      { sdbh: 'S1', status: 'sent', verify: 'check_error', verifyMethod: 'sjhm' },
    ]);
  });

  it('手机2 HTTP 500（手机1业务失败后）→ check_error，不再试证件号', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: true } },
      check: [{ json: { code: 500 } }, { status: 500, json: { code: 500 } }],
      update: { json: { code: 200 } },
    });
    await runAutoReceipts(
      { ...AUTO_INPUT, resolvePhones: () => [PHONE, PHONE2] },
      makeDeps(http, store, { idLast4: '4U2Q' }),
    );

    expect(checkBodies(http).map((b) => b.jyz)).toEqual(['2668', '1234']);
    expect(store.rows.get('S1')?.verify_result).toBe('check_error');
    expect(store.rows.get('S1')?.jyz_last4).toBe('1234');
  });

  it('核验网络异常 → check_error，不换候选，仍签收', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: true } },
      check: { throws: true },
      update: { json: { code: 200 } },
    });
    await runAutoReceipts(
      { ...AUTO_INPUT, resolvePhones: () => [PHONE, PHONE2] },
      makeDeps(http, store, { idLast4: '4U2Q' }),
    );

    expect(checkBodies(http)).toHaveLength(1);
    expect(store.rows.get('S1')?.verify_result).toBe('check_error');
    expect(store.rows.get('S1')?.status).toBe('sent');
  });

  it('无手机号且无证件号 → no_credential，零 check，仍 update 并 sent', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: true } },
      update: { json: { code: 200 } },
    });
    await runAutoReceipts(
      { ...AUTO_INPUT, resolvePhones: () => [] },
      makeDeps(http, store, { idLast4: null }),
    );

    expect(http.calls.map((c) => c.url)).toEqual([GET_SFHY_KG_URL, UPDATE_SDXX_BY_SDZT_URL]);
    expect(store.rows.get('S1')?.verify_result).toBe('no_credential');
    expect(store.rows.get('S1')?.verify_method).toBeNull();
    expect(store.rows.get('S1')?.jyz_last4).toBeNull();
    expect(store.rows.get('S1')?.status).toBe('sent');
  });

  it.each<[string, string[], string | null, Reply]>([
    ['ok', [PHONE], '4U2Q', { json: { code: 200 } }],
    ['fail（业务失败）', [PHONE], null, { json: { code: 500 } }],
    ['no_credential（无凭据）', [], null, { json: { code: 200 } }],
    ['check_error（非 2xx）', [PHONE], null, { status: 500, json: { code: 500 } }],
  ])(
    '核验结果 %s 都调用 updateSdxxBySdzt',
    async (_name, phones, idLast4, checkReply) => {
      const store = new FakeStore();
      const http = makeHttp({
        kg: { json: { data: true } },
        check: checkReply,
        update: { json: { code: 200 } },
      });
      await runAutoReceipts(
        { ...AUTO_INPUT, resolvePhones: () => phones },
        makeDeps(http, store, { idLast4 }),
      );
      expect(http.calls.filter((c) => c.url === UPDATE_SDXX_BY_SDZT_URL)).toHaveLength(1);
      expect(store.rows.get('S1')?.status).toBe('sent');
    },
  );

  it('取号函数抛错 → 按空候选处理，仍尝试签收', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: true } },
      check: { json: { code: 200 } },
      update: { json: { code: 200 } },
    });
    await runAutoReceipts(
      {
        ...AUTO_INPUT,
        resolvePhones: () => {
          throw new Error('adb down');
        },
      },
      makeDeps(http, store, { idLast4: '4U2Q' }),
    );
    expect(checkBodies(http)).toEqual([
      { sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1', jylx: 'zjhm', jyz: '4U2Q' },
    ]);
    expect(store.rows.get('S1')?.status).toBe('sent');
  });

  it('getSfhyKg 字符串 "true" → 进入核验', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: 'true' } },
      check: { json: { code: 200 } },
      update: { json: { code: 200 } },
    });
    await runAutoReceipts(AUTO_INPUT, makeDeps(http, store));
    expect(store.rows.get('S1')?.verify_result).toBe('ok');
  });

  it.each([
    ['false', { json: { data: false } }, 'not_required', false],
    ['非 200', { status: 500, json: { data: true } }, 'not_required', false],
  ] as const)('getSfhyKg %s → not_required，不调 check，仍签收', async (_n, kgReply, verifyResult, checkCalled) => {
    const store = new FakeStore();
    const http = makeHttp({ kg: kgReply, update: { json: { code: 200 } } });
    const results = await runAutoReceipts(AUTO_INPUT, makeDeps(http, store));
    expect(store.rows.get('S1')?.verify_result).toBe(verifyResult);
    expect(http.calls.some((c) => c.url === CHECK_SDRYXX_URL)).toBe(checkCalled);
    expect(http.calls.some((c) => c.url === UPDATE_SDXX_BY_SDZT_URL)).toBe(true);
    expect(store.rows.get('S1')?.status).toBe('sent');
    // 未进入核验（not_required）→ 结果不带 verifyMethod（面板不显示伪方式）
    expect(results).toEqual([{ sdbh: 'S1', status: 'sent', verify: verifyResult }]);
  });

  it('getSfhyKg 网络异常 → check_error，仍继续签收', async () => {
    const store = new FakeStore();
    const http = makeHttp({ kg: { throws: true }, update: { json: { code: 200 } } });
    await runAutoReceipts(AUTO_INPUT, makeDeps(http, store));
    expect(http.calls.map((c) => c.url)).toEqual([GET_SFHY_KG_URL, UPDATE_SDXX_BY_SDZT_URL]);
    expect(store.rows.get('S1')?.verify_result).toBe('check_error');
    expect(store.rows.get('S1')?.status).toBe('sent');
  });

  it('隐私：请求体只含后 4 位，不含完整手机号/证件号', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: true } },
      check: { json: { code: 200 } },
      update: { json: { code: 200 } },
    });
    await runAutoReceipts(AUTO_INPUT, makeDeps(http, store, { idLast4: '4U2Q' }));
    const dumped = JSON.stringify(http.calls);
    expect(dumped).not.toContain(PHONE);
    expect(dumped).not.toContain('91310000MA1FL04U2Q');
    expect(checkBodies(http)[0].jyz).toBe('2668');
  });
});

/* ============================ 签收判定与幂等 ============================ */

describe('runAutoReceipts：签收结果与幂等', () => {
  it('update 失败（HTTP 500）→ failed，核验痕迹保留', async () => {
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
    const http = makeHttp({ kg: { json: { data: false } }, update: { json: { code: 500 } } });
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
      sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1', sms_id: 1, device_id: 'D', case_number: null,
      status: 'sent', verify_method: 'sjhm', verify_result: 'ok', jyz_last4: '2668',
      attempt_count: 1, last_error: null, created_at: 't', attempted_at: 't', sent_at: 't',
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
      status: 'failed', verify_method: null, verify_result: 'no_credential', jyz_last4: null,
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
    const resolvePhones = vi.fn(() => [PHONE]);
    const http = makeHttp({
      kg: { json: { data: true } },
      check: { json: { code: 200 } },
      update: { json: { code: 200 } },
    });
    const link2 = wssdLink({ params: { sdbh: 'S2', qdbh: 'Q2', sdsin: 'I2', mm: null } });
    await runAutoReceipts(
      { ...AUTO_INPUT, links: [wssdLink(), link2], resolvePhones },
      makeDeps(http, store),
    );
    expect(resolvePhones).toHaveBeenCalledTimes(1);
    expect(store.rows.get('S1')?.status).toBe('sent');
    expect(store.rows.get('S2')?.status).toBe('sent');
  });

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
});

/* ============================ 共享内核 ============================ */

describe('sendReceiptForSdbh（共享内核，v2 §3.4 D4）', () => {
  const params = { sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1', mm: null };

  it('deviceId 非 null + resolvePhones 空 → 不用兜底号码（不跨设备）', async () => {
    const store = new FakeStore();
    store.fallbackOwnNumbers = [PHONE];
    const fallbackSpy = vi.spyOn(store, 'findFallbackOwnNumbers');
    const resolvePhones = vi.fn(() => []);
    const http = makeHttp({
      kg: { json: { data: true } },
      update: { json: { code: 200 } },
    });
    const outcome = await sendReceiptForSdbh(
      params,
      { deviceId: 'DEV-A', smsId: 1, resolvePhones },
      makeDeps(http, store),
    );
    expect(outcome.outcome).toBe('done');
    expect(resolvePhones).toHaveBeenCalledWith('DEV-A');
    expect(fallbackSpy).not.toHaveBeenCalled();
    expect(store.rows.get('S1')?.verify_result).toBe('no_credential');
  });

  it('deviceId 为 null + 无号码 → 用主/副号兜底（最多 2）', async () => {
    const store = new FakeStore();
    store.fallbackOwnNumbers = [PHONE, PHONE2, '13700005678'];
    const http = makeHttp({
      kg: { json: { data: true } },
      check: [{ json: { code: 500 } }, { json: { code: 200 } }],
      update: { json: { code: 200 } },
    });
    const outcome = await sendReceiptForSdbh(
      params,
      { deviceId: null, smsId: 1, resolvePhones: () => [] },
      makeDeps(http, store),
    );
    expect(outcome.outcome).toBe('done');
    expect(checkBodies(http).map((b) => b.jyz)).toEqual(['2668', '1234']);
  });

  it('sourceText 缺省时用最新短信正文查证件号；caseNumber/smsId 一并透传', async () => {
    const store = new FakeStore();
    store.smsHit = { smsId: 77, deviceId: 'DEV-HIT', smsContent: '【法院】原告公司……' };
    const query = vi.fn(() => null);
    const http = makeHttp({ kg: { json: { data: false } }, update: { json: { code: 200 } } });
    await sendReceiptForSdbh(
      params,
      { caseNumber: '（2026）云2504民初1号' },
      makeDeps(http, store, { findPlaintiffIdLast4: query }),
    );
    expect(query).toHaveBeenCalledWith({
      caseNumber: '（2026）云2504民初1号',
      smsId: 77,
      sourceText: '【法院】原告公司……',
    });
    expect(store.rows.get('S1')?.sms_id).toBe(77);
    expect(store.rows.get('S1')?.device_id).toBe('DEV-HIT');
  });

  it('证件号查询抛错 → 按 null 继续签收（不阻断）', async () => {
    const store = new FakeStore();
    const http = makeHttp({
      kg: { json: { data: true } },
      check: { json: { code: 200 } },
      update: { json: { code: 200 } },
    });
    const outcome = await sendReceiptForSdbh(
      params,
      { deviceId: 'DEV', smsId: 1, resolvePhones: () => [PHONE] },
      makeDeps(http, store, {
        findPlaintiffIdLast4: () => {
          throw new Error('db down');
        },
      }),
    );
    expect(outcome.outcome).toBe('done');
    if (outcome.outcome === 'done') expect(outcome.result.status).toBe('sent');
    expect(store.rows.get('S1')?.verify_result).toBe('ok');
  });

  it('库内已 sent → skipped_sent，零 HTTP', async () => {
    const store = new FakeStore();
    store.rows.set('S1', {
      sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1', sms_id: 1, device_id: 'D', case_number: null,
      status: 'sent', verify_method: 'zjhm', verify_result: 'ok', jyz_last4: '4U2Q',
      attempt_count: 1, last_error: null, created_at: 't', attempted_at: 't', sent_at: 't',
    });
    const http = makeHttp({});
    const outcome = await sendReceiptForSdbh(params, {}, makeDeps(http, store));
    // 幂等跳过同样透传库内核验方式（面板对已签收条目也能显示 sjhm/zjhm）
    expect(outcome).toEqual({ outcome: 'skipped_sent', verify: 'ok', verifyMethod: 'zjhm' });
    expect(http.calls).toEqual([]);
  });
});

/* ============================ 进程内守卫 ============================ */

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
    expect(store.rows.get('S1')?.status).toBe('pending');

    const second = await runAutoReceipts(AUTO_INPUT, deps);
    expect(second).toEqual([]);
    expect(http.calls.filter((c) => c.url === UPDATE_SDXX_BY_SDZT_URL)).toHaveLength(1);
  });

  it('并发两次 sendReceiptForSdbh：第二次 in_flight 且不调写端点', async () => {
    const store = new FakeStore();
    store.smsHit = { smsId: 1, deviceId: 'DEV', smsContent: null };
    const http = makeHttp({ kg: { json: { data: false } }, update: { json: { code: 200 } } });
    const deps = makeDeps(http, store);
    const params = { sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1' };

    const first = sendReceiptForSdbh(params, { resolvePhones: () => [PHONE] }, deps);
    const second = await sendReceiptForSdbh(params, { resolvePhones: () => [PHONE] }, deps);
    const firstRes = await first;

    expect(firstRes.outcome).toBe('done');
    if (firstRes.outcome === 'done') expect(firstRes.result.status).toBe('sent');
    expect(second).toEqual({ outcome: 'in_flight' });
    expect(http.calls.filter((c) => c.url === UPDATE_SDXX_BY_SDZT_URL)).toHaveLength(1);
  });

  it('签收成功但落库失败：第二次直接返回 sent_in_process 且不调写端点', async () => {
    const store = new FakeStore();
    store.smsHit = { smsId: 1, deviceId: 'DEV', smsContent: null };
    store.markReceiptSent = () => {
      throw new Error('db down');
    };
    const http = makeHttp({ kg: { json: { data: false } }, update: { json: { code: 200 } } });
    const deps = makeDeps(http, store);
    const params = { sdbh: 'S1', qdbh: 'Q1', sdsin: 'I1' };

    const first = await sendReceiptForSdbh(params, { resolvePhones: () => [PHONE] }, deps);
    expect(first.outcome).toBe('done');
    if (first.outcome === 'done') expect(first.result.status).toBe('sent');

    const second = await sendReceiptForSdbh(params, { resolvePhones: () => [PHONE] }, deps);
    expect(second).toEqual({ outcome: 'sent_in_process' });
    expect(http.calls.filter((c) => c.url === UPDATE_SDXX_BY_SDZT_URL)).toHaveLength(1);
  });
});

