/**
 * EC20 P1-S2b：出站短信控制器（号码校验 / PDU 构造 / 发件箱先落库 / CMGS / 入库 /
 * push-only 后处理 / 重启 drain 不重发已提交分片）——严格 TDD：本文件先于
 * src/ec20/smsOutbound.ts 编写并跑红。
 *
 * 钉死任务书 S2b 的硬面：
 *  - 收件号码只允许「开头 + / 00 国际前缀 + 数字」，拒绝空串、CR/LF、`;`、引号、
 *    空白、字母、`*`/`#`、过长与紧急号码；绝不把原始号码/正文拼进 AT 命令；
 *  - 号码/正文先过校验，再 buildSubmitPdu；**先 createOutbox 再写串口**；
 *  - 每个分片 `AT+CMGS=<TPDU 八位组数>`，payload = 原始 PDU hex（ASCII），
 *    `+CMGS: <mr>` 从最终 OK 响应行里消费（引擎负责 prompt/Ctrl-Z）；
 *  - 第一个分片提交成功后才 insertSms（发送方向、时间、归一号码、device_id、
 *    android_id=ec20:<IMEI>:sms:<outboxId>），然后 markOutboxSubmitted({smsId,mr})；
 *    多段只插一次；后续分片失败整条 outbox 记 failed，绝不重发已提交分片；
 *  - 超时/CME/CMS/io-error/rejected/aborted 一律映射成可读中文原因（唯一出处）；
 *  - 共享 afterNewSms 只跑 push（forward=false、court=false），标签用 display_name，
 *    完整 IMEI 不出现在日志/推送；
 *  - 重启 drain：listPendingOutbox 里的 submitted 行是「已发送、只等 +CDS」，
 *    本波 ds=0 延后 +CDS，绝不能再 CMGS；
 *  - sendSms 永不 throw：所有失败收敛为 {ok:false,outboxId,status,error}。
 *
 * 零真实串口/网络/生产库：command/store/insertSms/管线动作全部注入假件。
 */
import { describe, it, expect } from 'vitest';
import { parse, Submit } from 'node-pdu';
import type { AtCommandResult, CommandOptions } from '../../src/ec20/atEngine.js';
import type { SmsPipelineDeps, SmsPipelineLog, NewSmsRow } from '../../src/smsPipeline.js';
import { afterNewSms } from '../../src/smsPipeline.js';
import { normalizePhoneNumber } from '../../src/db/partyContact.js';
import { buildSubmitPdu, submitPduTpduLength } from '../../src/ec20/smsPdu.js';
import { ec20AndroidId, ec20DeviceId, type Ec20OutboxRow } from '../../src/ec20/store.js';
import {
  EC20_SMS_MAX_DESTINATION_DIGITS,
  SmsOutboundValidationError,
  createSmsOutboundController,
  describeSmsSendFailure,
  parseCmgsMr,
  validateSmsDestination,
  type Ec20OutboxStorePort,
  type Ec20SmsSendResult,
  type OutboundSmsInsert,
  type OutboundSmsRow,
  type SmsOutboundControllerDeps,
} from '../../src/ec20/smsOutbound.js';

const IMEI = '861234567890123';
const DEVICE_ID = ec20DeviceId(IMEI);
const LABEL = 'EC20 尾号0123';
const NOW_MS = Date.parse('2026-11-23T10:31:00.000Z');
const DEST = '+8613900000000';
const NORMALIZED = normalizePhoneNumber(DEST); // 13900000000

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

const ok = (lines: string[] = []): AtCommandResult => ({ status: 'ok', lines });
const err = (errorCode: string): AtCommandResult => ({ status: 'error', lines: [], errorCode });

/* ============================== 假 store（D1 状态机） ============================== */

function outboxRow(over: Partial<Ec20OutboxRow> & { outbox_id: string }): Ec20OutboxRow {
  return {
    device_id: DEVICE_ID,
    destination: NORMALIZED,
    body: 'Hello',
    encoding: 'gsm7',
    parts: 1,
    status: 'pending',
    attempts: 0,
    error: null,
    sms_id: null,
    mr: null,
    boot_epoch: null,
    created_ms: NOW_MS,
    updated_ms: NOW_MS,
    submitted_ms: null,
    delivered_ms: null,
    ...over,
  };
}

function createFakeStore(events: string[], seed: Ec20OutboxRow[] = []) {
  const rows = new Map<string, Ec20OutboxRow>(seed.map((r) => [r.outbox_id, { ...r }]));
  const port: Ec20OutboxStorePort = {
    createOutbox(input) {
      const id = String(input.outboxId ?? '').trim();
      events.push(`store:create:${id}`);
      const destination = normalizePhoneNumber(input.destination);
      const existing = rows.get(id);
      if (existing) {
        const same =
          existing.device_id === ec20DeviceId(input.imei) &&
          existing.destination === destination &&
          existing.body === input.body &&
          existing.encoding === input.encoding &&
          existing.parts === (input.parts ?? 1);
        if (!same) throw new Error('EC20 outbox id reused with different content');
        return { ...existing };
      }
      if (!destination) throw new Error('EC20 SMS destination is empty after normalization');
      const row = outboxRow({
        outbox_id: id,
        device_id: ec20DeviceId(input.imei),
        destination,
        body: input.body,
        encoding: input.encoding,
        parts: input.parts ?? 1,
        sms_id: input.smsId ?? null,
        boot_epoch: input.bootEpoch ?? null,
      });
      rows.set(id, row);
      return { ...row };
    },
    getOutbox(id) {
      const row = rows.get(String(id));
      return row ? { ...row } : null;
    },
    listPendingOutbox(imei) {
      const deviceId = ec20DeviceId(imei);
      return [...rows.values()]
        .filter((r) => r.device_id === deviceId && (r.status === 'pending' || r.status === 'submitted'))
        .map((r) => ({ ...r }));
    },
    markSubmitted(id, patch = {}) {
      events.push(`store:submitted:${id}`);
      const row = rows.get(id);
      if (!row) throw new Error(`unknown EC20 outbox: ${id}`);
      if (row.status === 'submitted' || row.status === 'delivered') {
        throw new Error(`invalid EC20 outbox transition: ${row.status} -> submitted`);
      }
      row.status = 'submitted';
      row.attempts += 1;
      if (patch.mr !== undefined) row.mr = patch.mr;
      if (patch.bootEpoch !== undefined) row.boot_epoch = patch.bootEpoch;
      if (patch.smsId !== undefined) row.sms_id = patch.smsId;
      row.submitted_ms = NOW_MS + 1;
      row.updated_ms = NOW_MS + 1;
      return { ...row };
    },
    markFailed(id, error) {
      events.push(`store:failed:${id}`);
      const row = rows.get(id);
      if (!row) throw new Error(`unknown EC20 outbox: ${id}`);
      if (row.status === 'delivered') {
        throw new Error('invalid EC20 outbox transition: delivered -> failed');
      }
      if (row.status === 'pending' || row.status === 'failed') row.attempts += 1;
      row.status = 'failed';
      row.error = error;
      row.updated_ms = NOW_MS + 1;
      return { ...row };
    },
  };
  return { port, rows };
}

/* ============================== 假件装配 ============================== */

type Responder = AtCommandResult | ((cmd: string, opts?: CommandOptions) => AtCommandResult);

interface Overrides {
  responses?: Record<string, Responder>;
  seed?: Ec20OutboxRow[];
  insertSms?: OutboundSmsInsert;
  pushNotification?: SmsPipelineDeps['pushNotification'];
  pipeline?: SmsOutboundControllerDeps['pipeline'];
  isAlive?: () => boolean;
  bootEpoch?: string | null;
  displayName?: string;
  logSerial?: string;
  now?: () => number;
  newOutboxId?: () => string;
  store?: Ec20OutboxStorePort;
  log?: SmsPipelineLog;
}

function makeHarness(over: Overrides = {}) {
  const events: string[] = [];
  const commands: Array<{ cmd: string; opts?: CommandOptions }> = [];
  const fake = createFakeStore(events, over.seed);
  const smsCalls: OutboundSmsRow[] = [];
  const pushCalls: unknown[][] = [];
  const pipelineCalls: Array<{ serial: string; row: NewSmsRow; deps: SmsPipelineDeps }> = [];
  const logs = { error: [] as unknown[][], log: [] as unknown[][] };
  const log: SmsPipelineLog =
    over.log ??
    {
      error: (...args: unknown[]) => {
        logs.error.push(args);
      },
      log: (...args: unknown[]) => {
        logs.log.push(args);
      },
    };
  let nextSmsId = 1;
  let mrSeq = 6;
  let autoOutbox = 1;

  const insertSms: OutboundSmsInsert =
    over.insertSms ??
    ((row) => {
      events.push('sms:insert');
      smsCalls.push(row);
      return { id: nextSmsId++, isNew: true };
    });

  const pushNotification: SmsPipelineDeps['pushNotification'] =
    over.pushNotification ??
    ((...args: unknown[]) => {
      pushCalls.push(args);
      return Promise.resolve();
    });

  const pipeline: NonNullable<SmsOutboundControllerDeps['pipeline']> =
    over.pipeline ??
    ((serial, row, deps) => {
      pipelineCalls.push({ serial, row, deps });
    });

  const command = async (cmd: string, opts?: CommandOptions): Promise<AtCommandResult> => {
    commands.push({ cmd, opts });
    events.push(`cmd:${cmd}`);
    const responder = over.responses?.[cmd];
    if (typeof responder === 'function') return responder(cmd, opts);
    if (responder) return responder;
    if (cmd === 'AT+CMGF=0') return ok();
    if (cmd.startsWith('AT+CMGS=')) return ok([`+CMGS: ${mrSeq++}`]);
    return ok();
  };

  const controller = createSmsOutboundController({
    imei: IMEI,
    displayName: over.displayName ?? LABEL,
    command,
    store: over.store ?? fake.port,
    insertSms,
    pushNotification,
    pipeline,
    bootEpoch: over.bootEpoch === undefined ? 'boot-epoch-1' : over.bootEpoch,
    isAlive: over.isAlive,
    now: over.now ?? (() => NOW_MS),
    newOutboxId:
      over.newOutboxId ??
      (() => {
        const id = `out-auto-${autoOutbox++}`;
        return id;
      }),
    log,
    logSerial: over.logSerial,
  });
  return {
    controller,
    events,
    commands,
    rows: fake.rows,
    store: over.store ?? fake.port,
    smsCalls,
    pushCalls,
    pipelineCalls,
    logs,
    log,
  };
}

/** 只统计真正下发的 CMGS（CMGF/查询类不算）。 */
function cmgsCommands(h: ReturnType<typeof makeHarness>) {
  return h.commands.filter((c) => c.cmd.startsWith('AT+CMGS='));
}

/* ============================== 号码 / 正文校验 ============================== */

describe('validateSmsDestination：只允许 + / 00 国际前缀与数字', () => {
  it('接受国际号（+ / 00）与纯数字（含短号）', () => {
    const valid = [
      '+8613900000000',
      '008613900000000',
      '8613900000000',
      '13900000000',
      '10086',
      '+1' + '2'.repeat(14),
      '1'.repeat(EC20_SMS_MAX_DESTINATION_DIGITS),
    ];
    for (const value of valid) {
      expect(validateSmsDestination(value)).toBe(value);
    }
  });

  it('拒绝空串 / 非字符串 / 空白（含 CR/LF/Tab/首尾空格）', () => {
    for (const value of ['', '   ', ' 13900000000', '13900000000 ', '139 0000 0000', '139\t00000000', '139\n00000000', '139\r\n00000000', null, undefined, 13900000000]) {
      expect(() => validateSmsDestination(value as never)).toThrow(SmsOutboundValidationError);
    }
  });

  it('拒绝注入字符：分号 / 引号 / 字母 / * / # / 逗号 / 反斜杠', () => {
    for (const value of [
      '13900000000;ATD110;',
      '13900000000"',
      '"13900000000"',
      "'13900000000'",
      '13900000000abc',
      '*100#',
      '139,0000,0000',
      '13900000000\\',
      '1+8613900000000',
      '++8613900000000',
    ]) {
      expect(() => validateSmsDestination(value)).toThrow(SmsOutboundValidationError);
    }
  });

  it('拒绝过长号码（E.164 上限 15 位数字，去前缀后计数）', () => {
    const tooLong = '1'.repeat(EC20_SMS_MAX_DESTINATION_DIGITS + 1);
    for (const value of [tooLong, `+${tooLong}`, `00${tooLong}`]) {
      expect(() => validateSmsDestination(value)).toThrow(SmsOutboundValidationError);
    }
    expect(EC20_SMS_MAX_DESTINATION_DIGITS).toBe(15);
  });

  it('拒绝紧急号码（硬禁用，不做任何发送尝试）', () => {
    for (const value of ['110', '119', '120', '122', '112', '911', '999']) {
      expect(() => validateSmsDestination(value)).toThrow(/紧急/);
    }
    // 普通号码不因包含相同数字片段被误杀
    expect(validateSmsDestination('13911000000')).toBe('13911000000');
  });

  it('紧急号码 00/国家码前缀绕过一律拒绝（000、0000、+86110、0086110 等）', () => {
    // P1-2 回归：raw 000 曾被当作 00 国际前缀剥成 0 而放行；带国家码的紧急号
    // 也曾因「剥前缀后不等于紧急号」而放行。原始数字串与剥前缀后的数字串都必须查。
    const rejected = [
      '000',
      '0000',
      '00000',
      '000000',
      '+000',
      // 中国 86 + 110/112/119/120/122（选定的国家码形式）
      '86110',
      '+86110',
      '0086110',
      '86112',
      '+86112',
      '0086112',
      '86119',
      '+86119',
      '0086119',
      '86120',
      '+86120',
      '0086120',
      '86122',
      '+86122',
      '0086122',
      // 1 + 911 / 44 + 999 / 61 + 000（选定的国家码形式）
      '1911',
      '+1911',
      '00911',
      '+911',
      '44999',
      '+44999',
      '00999',
      '61000',
      '+61000',
      '0061000',
    ];
    for (const value of rejected) {
      expect(
        () => validateSmsDestination(value),
        `应拒绝紧急号码变体 ${value}`,
      ).toThrow(SmsOutboundValidationError);
    }
  });

  it('00 国际前缀后必须是合理长度（截短号码一律拒绝）', () => {
    for (const value of ['001', '009', '0001', '00123', '001234']) {
      expect(
        () => validateSmsDestination(value),
        `应拒绝 00 后过短的号码 ${value}`,
      ).toThrow(SmsOutboundValidationError);
    }
  });

  it('紧急号码规则不得误杀正常手机号（含相同数字后缀）', () => {
    const valid = [
      '13911000000',
      '+8613911000000',
      '8613911000000',
      '008613911000000',
      '18611000000',
      '+8618611000000',
      '+12025550123',
      '12025550123',
      '10086',
    ];
    for (const value of valid) {
      expect(validateSmsDestination(value), `正常号码被误杀 ${value}`).toBe(value);
    }
  });
});

/* ============================== CMGS 响应解析 / 失败映射 ============================== */

describe('parseCmgsMr / describeSmsSendFailure', () => {
  it('从 +CMGS: <mr> 行取 mr；缺行/非数字/越界返回 null', () => {
    expect(parseCmgsMr(['+CMGS: 9'])).toBe(9);
    expect(parseCmgsMr(['+CMGS: 0'])).toBe(0);
    expect(parseCmgsMr(['+CMGS: 255'])).toBe(255);
    expect(parseCmgsMr(['+CMGS: 256'])).toBeNull();
    expect(parseCmgsMr(['+CMGS: abc'])).toBeNull();
    expect(parseCmgsMr(['OK'])).toBeNull();
    expect(parseCmgsMr(['+CMGS: 9', '+CMGS: 10'])).toBe(9);
  });

  it('超时 / io-error / rejected / aborted / CME / CMS 映射为可读原因且保留错误码', () => {
    expect(describeSmsSendFailure({ status: 'timeout', lines: [] })).toMatch(/超时/);
    expect(describeSmsSendFailure({ status: 'io-error', lines: [], errorCode: 'USB gone' })).toMatch(/串口/);
    expect(describeSmsSendFailure({ status: 'io-error', lines: [], errorCode: 'USB gone' })).toContain('USB gone');
    expect(describeSmsSendFailure({ status: 'rejected', lines: [], errorCode: 'NOT-READY' })).toMatch(/未就绪/);
    expect(describeSmsSendFailure({ status: 'aborted', lines: [] })).toMatch(/中止/);
    const congestion = describeSmsSendFailure(err('CMS:42'));
    expect(congestion).toContain('CMS:42');
    expect(congestion).toMatch(/拥塞/);
    const simMissing = describeSmsSendFailure(err('CME:10'));
    expect(simMissing).toContain('CME:10');
    expect(simMissing).toMatch(/SIM/);
    const unknown = describeSmsSendFailure(err('CMS:9999'));
    expect(unknown).toContain('CMS:9999');
    expect(describeSmsSendFailure(err('ERROR'))).toContain('ERROR');
  });
});

/* ============================== 单段发送：先落 outbox → CMGS → 入库 → push ============================== */

describe('sendSms 单段：outbox 生命周期 / CMGS prompt+payload / 入库 / push-only', () => {
  it('先 createOutbox 再 AT+CMGF=0 → AT+CMGS=<TPDU 长度>；payload 只含 PDU hex', async () => {
    const h = makeHarness({ responses: { 'AT+CMGS=19': ok(['+CMGS: 9']) } });
    const res = await h.controller.sendSms({ destination: DEST, text: 'Hello', outboxId: 'out-1' });

    expect(res).toEqual({ ok: true, outboxId: 'out-1', status: 'submitted', smsId: 1 });
    expect(h.commands.map((c) => c.cmd)).toEqual(['AT+CMGF=0', 'AT+CMGS=19']);

    const createAt = h.events.indexOf('store:create:out-1');
    const cmgsAt = h.events.indexOf('cmd:AT+CMGS=19');
    expect(createAt).toBeGreaterThanOrEqual(0);
    expect(cmgsAt).toBeGreaterThan(createAt);

    const expected = buildSubmitPdu({ to: DEST, text: 'Hello', outboxId: 'out-1' }).pdu!;
    const cmgs = h.commands[1];
    const payload = Buffer.from(cmgs.opts!.payload!).toString('latin1');
    expect(payload).toBe(expected);
    expect(payload).toMatch(/^[0-9A-F]+$/);
    expect(payload).not.toContain('\x1a'); // Ctrl-Z 由 AtEngine 追加，控制器不重复写
    expect(cmgs.opts!.terminators).toEqual(['+CMGS:']);
    // 原始号码/正文绝不进 AT 命令字面
    expect(cmgs.cmd).not.toContain('139');
    expect(cmgs.cmd).not.toContain('Hello');

    const row = h.rows.get('out-1')!;
    expect(row).toMatchObject({
      device_id: DEVICE_ID,
      destination: NORMALIZED,
      body: 'Hello',
      encoding: 'gsm7',
      parts: 1,
      status: 'submitted',
      attempts: 1,
      mr: 9,
      sms_id: 1,
      boot_epoch: 'boot-epoch-1',
    });
    expect(row.submitted_ms).not.toBeNull();
  });

  it('第一个分片提交后才入库：direction=发送、时间/归一号码/device_id/android_id 口径钉死', async () => {
    const h = makeHarness({ responses: { 'AT+CMGS=19': ok(['+CMGS: 9']) } });
    await h.controller.sendSms({ destination: DEST, text: 'Hello', outboxId: 'out-2' });

    expect(h.smsCalls).toEqual([
      {
        time: new Date(NOW_MS).toISOString(),
        direction: '发送',
        number: NORMALIZED,
        content: 'Hello',
        device_id: DEVICE_ID,
        android_id: ec20AndroidId(IMEI, 'sms', 'out-2'),
      },
    ]);
    expect(h.events.indexOf('cmd:AT+CMGS=19')).toBeLessThan(h.events.indexOf('sms:insert'));
    expect(h.events.indexOf('sms:insert')).toBeLessThan(h.events.indexOf('store:submitted:out-2'));
  });

  it('共享管线只跑 push：push=true、forward=false、court=false，标签用脱敏 display_name', async () => {
    const h = makeHarness({ responses: { 'AT+CMGS=19': ok(['+CMGS: 9']) } });
    await h.controller.sendSms({ destination: DEST, text: 'Hello', outboxId: 'out-3' });

    expect(h.pipelineCalls).toHaveLength(1);
    const call = h.pipelineCalls[0];
    expect(call.serial).toBe(LABEL);
    expect(call.serial).not.toBe(IMEI);
    expect(call.row).toMatchObject({
      id: 1,
      number: NORMALIZED,
      content: 'Hello',
      direction: '发送',
      push: true,
      forward: false,
      court: false,
    });
    expect(call.deps.resolveDeviceLabel?.('ignored')).toBe(LABEL);
    // 注入的 forward/court 动作必须是 no-op（不接 lcm.npaicu.cn）
    expect(await call.deps.forwardSmsViaRules(LABEL, NORMALIZED, 'Hello')).toEqual([]);
    await expect(Promise.resolve(call.deps.processCourtLinks(1, 'Hello', LABEL))).resolves.toBeUndefined();
  });

  it('真实 afterNewSms 被调用：push 载荷带发送方向与脱敏标签，JSON 无完整 IMEI', async () => {
    // 不注入 pipeline ⇒ 控制器必须调用共享 afterNewSms（本用例只验证 push 射程）
    const h = makeHarness({
      responses: { 'AT+CMGS=19': ok(['+CMGS: 9']) },
      pipeline: (serial, row, deps) => afterNewSms(serial, row, deps),
    });
    await h.controller.sendSms({ destination: DEST, text: 'Hello', outboxId: 'out-4' });
    await flush();

    expect(h.pushCalls).toHaveLength(1);
    const [title, dict] = h.pushCalls[0] as [string, Record<string, unknown>];
    expect(title).toBe('💬 短信消息');
    expect(dict['设备']).toBe(LABEL);
    expect(dict['方向']).toBe('发送');
    expect(dict['号码']).toBe(NORMALIZED);
    expect(dict['短信内容']).toBe('Hello');
    expect(JSON.stringify(h.pushCalls)).not.toContain(IMEI);
    expect(JSON.stringify(h.logs)).not.toContain(IMEI);
  });

  it('同 outboxId 重复调用幂等：已 submitted 不再 CMGS、不再入库/推送', async () => {
    const h = makeHarness({ responses: { 'AT+CMGS=19': ok(['+CMGS: 9']) } });
    const first = await h.controller.sendSms({ destination: DEST, text: 'Hello', outboxId: 'out-5' });
    const commandsAfterFirst = h.commands.length;
    const second = await h.controller.sendSms({ destination: DEST, text: 'Hello', outboxId: 'out-5' });

    expect(first.ok).toBe(true);
    expect(second).toEqual({ ok: true, outboxId: 'out-5', status: 'submitted', smsId: 1 });
    expect(h.commands.length).toBe(commandsAfterFirst);
    expect(h.smsCalls).toHaveLength(1);
    expect(h.pipelineCalls).toHaveLength(1);
  });

  it('同 outboxId 不同内容 ⇒ 失败且不发送（不折叠两条短信）', async () => {
    const h = makeHarness({ responses: { 'AT+CMGS=19': ok(['+CMGS: 9']) } });
    await h.controller.sendSms({ destination: DEST, text: 'Hello', outboxId: 'out-6' });
    const commandsAfterFirst = h.commands.length;
    const res = await h.controller.sendSms({ destination: DEST, text: 'Other', outboxId: 'out-6' });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(h.commands.length).toBe(commandsAfterFirst);
  });
});

/* ============================== 失败路径 ============================== */

describe('sendSms 失败：CME/CMS/超时/中断 → failed（可读原因，绝不外抛）', () => {
  it('CMS 错误：outbox failed、无入库/推送、原因含码与可读文案', async () => {
    const h = makeHarness({ responses: { 'AT+CMGS=19': err('CMS:42') } });
    const res = await h.controller.sendSms({ destination: DEST, text: 'Hello', outboxId: 'fail-1' });

    expect(res.ok).toBe(false);
    expect(res.outboxId).toBe('fail-1');
    expect(res.status).toBe('failed');
    expect(res.error).toContain('CMS:42');
    expect(res.error).toMatch(/拥塞/);
    expect(h.rows.get('fail-1')).toMatchObject({ status: 'failed', attempts: 1 });
    expect(h.smsCalls).toEqual([]);
    expect(h.pipelineCalls).toEqual([]);
  });

  it('超时：failed 且不抛（引擎可能进入 needs-reinit，控制器只记账）', async () => {
    const h = makeHarness({
      responses: { 'AT+CMGS=19': { status: 'timeout', lines: [] } },
    });
    const res = await h.controller.sendSms({ destination: DEST, text: 'Hello', outboxId: 'fail-2' });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(res.error).toMatch(/超时/);
    expect(h.rows.get('fail-2')!.status).toBe('failed');
  });

  it('CMGF 初始化失败：不发 CMGS，outbox 记 failed', async () => {
    const h = makeHarness({ responses: { 'AT+CMGF=0': err('CMS:500') } });
    const res = await h.controller.sendSms({ destination: DEST, text: 'Hello', outboxId: 'fail-3' });
    expect(res.ok).toBe(false);
    expect(h.commands.map((c) => c.cmd)).toEqual(['AT+CMGF=0']);
    expect(h.rows.get('fail-3')!.status).toBe('failed');
  });

  it('入库失败：短信已提交 ⇒ outbox 仍 submitted（不重发），返回 ok:false 说明本地入库失败', async () => {
    const h = makeHarness({
      responses: { 'AT+CMGS=19': ok(['+CMGS: 9']) },
      insertSms: () => {
        throw new Error('db locked');
      },
    });
    const res = await h.controller.sendSms({ destination: DEST, text: 'Hello', outboxId: 'fail-4' });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('submitted');
    expect(res.error).toMatch(/入库失败/);
    expect(h.rows.get('fail-4')).toMatchObject({ status: 'submitted', sms_id: null, mr: 9 });
    expect(h.pipelineCalls).toEqual([]);
  });

  it('createOutbox 失败：不写任何 AT 命令', async () => {
    const h = makeHarness({
      store: {
        createOutbox: () => {
          throw new Error('db is locked');
        },
        getOutbox: () => null,
        listPendingOutbox: () => [],
        markSubmitted: () => {
          throw new Error('unreachable');
        },
        markFailed: () => {
          throw new Error('unreachable');
        },
      },
    });
    const res = await h.controller.sendSms({ destination: DEST, text: 'Hello', outboxId: 'fail-5' });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('db is locked');
    expect(h.commands).toEqual([]);
  });

  it('非法输入永不 throw：返回 failed 信封且不发命令', async () => {
    const h = makeHarness();
    for (const input of [
      { destination: '', text: 'Hello', outboxId: 'bad-1' },
      { destination: '13900000000;ATD110', text: 'Hello', outboxId: 'bad-2' },
      { destination: DEST, text: '', outboxId: 'bad-3' },
      { destination: DEST, text: 'Hello', outboxId: '   ' },
      { destination: DEST, text: 'Hello', outboxId: 42 },
      null,
      undefined,
    ]) {
      const res = await h.controller.sendSms(input as never);
      expect(res.ok).toBe(false);
      expect(res.status).toBe('failed');
      expect(typeof res.error).toBe('string');
    }
    expect(h.commands).toEqual([]);
  });
});

/* ===================== P1-1：CMGS 已确认但 outbox 持久化失败 ===================== */

describe('P1-1 提交状态持久化失败：绝不二次 CMGS', () => {
  it('markSubmitted 持续抛错：重试一次仍失败 ⇒ 只发一次 CMGS、不返回 submitted、重试/drain 不再发送', async () => {
    const h = makeHarness({ responses: { 'AT+CMGS=19': ok(['+CMGS: 9']) } });
    let persistAttempts = 0;
    h.store.markSubmitted = () => {
      persistAttempts += 1;
      throw new Error('SQLITE_BUSY: database is locked');
    };

    const res = await h.controller.sendSms({
      destination: DEST,
      text: 'Hello',
      outboxId: 'persist-fail-1',
    });

    // modem 已 OK，但 DB 行仍是 pending：信封必须如实反映，绝不能包装成 submitted
    expect(res.ok).toBe(false);
    expect(res.status).toBe('pending');
    expect(res.status).not.toBe('submitted');
    expect(res.error).toMatch(/状态写入失败|已提交/);
    expect(res.smsId).toBe(1);
    expect(persistAttempts).toBe(2); // 至少重试一次
    expect(cmgsCommands(h)).toHaveLength(1);
    expect(h.rows.get('persist-fail-1')).toMatchObject({
      status: 'pending',
      submitted_ms: null,
    });
    expect(h.smsCalls).toHaveLength(1);

    // 同 outboxId 重试：进程内已知提交 ⇒ 零 CMGS、零重复入库
    const retry = await h.controller.sendSms({
      destination: DEST,
      text: 'Hello',
      outboxId: 'persist-fail-1',
    });
    expect(retry.ok).toBe(false);
    expect(retry.status).not.toBe('submitted');
    expect(retry.error).toMatch(/已提交|禁止重发/);
    expect(cmgsCommands(h)).toHaveLength(1);
    expect(h.smsCalls).toHaveLength(1);
    expect(persistAttempts).toBe(2);

    // 重启 drain：pending 行仍在补发窗口，但进程内已知提交 ⇒ 零 CMGS
    await h.controller.start();
    expect(cmgsCommands(h)).toHaveLength(1);
    expect(h.rows.get('persist-fail-1')!.status).toBe('pending');
    expect(persistAttempts).toBe(2);
  });

  it('markSubmitted 首次抛错 ⇒ 进程内重试一次成功：仍只发一次 CMGS，行变 submitted', async () => {
    const h = makeHarness({ responses: { 'AT+CMGS=19': ok(['+CMGS: 9']) } });
    const original = h.store.markSubmitted.bind(h.store);
    let persistAttempts = 0;
    h.store.markSubmitted = (id, patch) => {
      persistAttempts += 1;
      if (persistAttempts === 1) throw new Error('SQLITE_BUSY: database is locked');
      return original(id, patch);
    };

    const res = await h.controller.sendSms({
      destination: DEST,
      text: 'Hello',
      outboxId: 'persist-retry-ok',
    });

    expect(res).toEqual({
      ok: true,
      outboxId: 'persist-retry-ok',
      status: 'submitted',
      smsId: 1,
    });
    expect(persistAttempts).toBe(2);
    expect(cmgsCommands(h)).toHaveLength(1);
    expect(h.smsCalls).toHaveLength(1);
    expect(h.rows.get('persist-retry-ok')).toMatchObject({ status: 'submitted', mr: 9, sms_id: 1 });
  });

  it('服务重连（新控制器）drain 同一 pending 行：进程级登记仍阻止二次 CMGS', async () => {
    const first = makeHarness({ responses: { 'AT+CMGS=19': ok(['+CMGS: 9']) } });
    first.store.markSubmitted = () => {
      throw new Error('SQLITE_BUSY: database is locked');
    };
    await first.controller.sendSms({
      destination: DEST,
      text: 'Hello',
      outboxId: 'persist-cross-controller',
    });
    expect(cmgsCommands(first)).toHaveLength(1);
    expect(first.rows.get('persist-cross-controller')!.status).toBe('pending');

    // 模拟 EC20 服务重连：attachOutbound 会新建控制器。共享同一假库（行仍 pending）。
    const second = makeHarness({
      store: first.store,
      responses: { 'AT+CMGS=19': ok(['+CMGS: 9']) },
    });
    await second.controller.start();
    expect(cmgsCommands(second)).toHaveLength(0);
    expect(first.rows.get('persist-cross-controller')!.status).toBe('pending');
  });

  it('markSubmitted 抛错但实际已落库（重读为 submitted）⇒ 视为成功，不误报持久化失败', async () => {
    const h = makeHarness({ responses: { 'AT+CMGS=19': ok(['+CMGS: 9']) } });
    const original = h.store.markSubmitted.bind(h.store);
    let persistAttempts = 0;
    h.store.markSubmitted = (id, patch) => {
      persistAttempts += 1;
      const row = original(id, patch);
      // 模拟「写已生效、调用栈里抛出」：重读必须能识别为已提交
      throw new Error(`post-commit failure ${row.status}`);
    };

    const res = await h.controller.sendSms({
      destination: DEST,
      text: 'Hello',
      outboxId: 'persist-late-ok',
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe('submitted');
    expect(res.smsId).toBe(1);
    expect(cmgsCommands(h)).toHaveLength(1);
    expect(h.rows.get('persist-late-ok')!.status).toBe('submitted');
  });
});

/* ============================== 多段短信 ============================== */

describe('sendSms 多段：每片 CMGS、只入库一次、失败整条 failed', () => {
  const LONG = 'A'.repeat(200);

  it('两片按序 CMGS；第一片提交后入库/标记 submitted；第二片继续', async () => {
    const h = makeHarness({
      responses: {
        'AT+CMGS=138': ok(['+CMGS: 7']),
        'AT+CMGS=80': ok(['+CMGS: 8']),
      },
    });
    const res = await h.controller.sendSms({ destination: DEST, text: LONG, outboxId: 'mp-1' });

    expect(res).toEqual({ ok: true, outboxId: 'mp-1', status: 'submitted', smsId: 1 });
    expect(h.commands.map((c) => c.cmd)).toEqual(['AT+CMGF=0', 'AT+CMGS=138', 'AT+CMGS=80']);

    // node-pdu 的 UDH 引用号是随机的：不逐字节比对，改为校验「是合法 SUBMIT PDU、
    // 地址正确、长度与命令参数一致」，这比固定夹具更贴近真实约束。
    const payloads = h.commands.slice(1).map((c) => Buffer.from(c.opts!.payload!).toString('latin1'));
    expect(payloads[0]).toMatch(/^[0-9A-F]+$/);
    expect(payloads[1]).toMatch(/^[0-9A-F]+$/);
    expect(payloads[0].length).toBe(278);
    expect(payloads[1].length).toBe(162);
    expect(submitPduTpduLength(payloads[0])).toBe(138);
    expect(submitPduTpduLength(payloads[1])).toBe(80);
    for (const pdu of payloads) {
      const parsed = parse(pdu);
      if (!(parsed instanceof Submit)) throw new Error('外发 PDU 必须解析为 SMS-SUBMIT');
      expect(parsed.address.phone).toBe('8613900000000');
      expect(parsed.data.isUnicode).toBe(false);
    }
    // 两片必须属于同一个 UDH 引用号（否则接收端无法重组）：08 04 <ref:4> <total> <seq>
    expect(payloads[0].slice(36, 40)).toBe(payloads[1].slice(36, 40));

    expect(h.events.indexOf('cmd:AT+CMGS=138')).toBeLessThan(h.events.indexOf('sms:insert'));
    expect(h.events.indexOf('sms:insert')).toBeLessThan(h.events.indexOf('cmd:AT+CMGS=80'));
    expect(h.smsCalls).toHaveLength(1);
    expect(h.pipelineCalls).toHaveLength(1);
    expect(h.rows.get('mp-1')).toMatchObject({
      status: 'submitted',
      attempts: 1,
      parts: 2,
      mr: 7,
      sms_id: 1,
    });
  });

  it('第二片 CMS 失败：整条 outbox failed、保留 sms_id、不再发第三片、绝不重发第一片', async () => {
    const h = makeHarness({
      responses: {
        'AT+CMGS=138': ok(['+CMGS: 7']),
        'AT+CMGS=80': err('CMS:41'),
      },
    });
    const res = await h.controller.sendSms({ destination: DEST, text: LONG, outboxId: 'mp-2' });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(res.smsId).toBe(1);
    expect(res.error).toContain('CMS:41');
    expect(h.smsCalls).toHaveLength(1);
    const row = h.rows.get('mp-2')!;
    expect(row.status).toBe('failed');
    expect(row.attempts).toBe(1);
    expect(row.submitted_ms).not.toBeNull();
    expect(row.sms_id).toBe(1);

    const commandsAfterFailure = h.commands.length;
    const retry = await h.controller.sendSms({ destination: DEST, text: LONG, outboxId: 'mp-2' });
    expect(retry.ok).toBe(false);
    expect(retry.error).toMatch(/禁止重发/);
    expect(h.commands.length).toBe(commandsAfterFailure);
  });

  it('第一片失败（从未提交）：整条 failed、不入库；同 outboxId 可重试', async () => {
    let first = true;
    const h = makeHarness({
      responses: {
        'AT+CMGS=138': () => {
          if (first) {
            first = false;
            return err('CMS:41');
          }
          return ok(['+CMGS: 7']);
        },
        'AT+CMGS=80': ok(['+CMGS: 8']),
      },
    });
    const failed = await h.controller.sendSms({ destination: DEST, text: LONG, outboxId: 'mp-3' });
    expect(failed.ok).toBe(false);
    expect(h.smsCalls).toEqual([]);
    expect(h.rows.get('mp-3')).toMatchObject({ status: 'failed', attempts: 1, sms_id: null });
    expect(h.rows.get('mp-3')!.submitted_ms).toBeNull();

    const retried = await h.controller.sendSms({ destination: DEST, text: LONG, outboxId: 'mp-3' });
    expect(retried.ok).toBe(true);
    expect(h.smsCalls).toHaveLength(1);
    expect(h.rows.get('mp-3')).toMatchObject({ status: 'submitted', attempts: 2, sms_id: 1 });
  });

  it('isAlive 在分片间失效：标记 failed，绝不发后续分片', async () => {
    let alive = true;
    const h = makeHarness({
      isAlive: () => alive,
      responses: {
        'AT+CMGS=138': () => {
          alive = false;
          return ok(['+CMGS: 7']);
        },
        'AT+CMGS=80': ok(['+CMGS: 8']),
      },
    });
    const res = await h.controller.sendSms({ destination: DEST, text: LONG, outboxId: 'mp-4' });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(res.error).toMatch(/中断|断开/);
    expect(h.commands.map((c) => c.cmd)).toEqual(['AT+CMGF=0', 'AT+CMGS=138']);
    expect(h.rows.get('mp-4')!.status).toBe('failed');
  });
});

/* ============================== 重启 drain：submitted 绝不重发 ============================== */

describe('start（重启补发）：只补 pending，submitted 只等 +CDS', () => {
  it('pending 行补发；submitted 行零 CMGS（D1 P2-1 契约）', async () => {
    const h = makeHarness({
      seed: [
        outboxRow({ outbox_id: 'resume-pending', destination: NORMALIZED, body: 'Hello' }),
        outboxRow({
          outbox_id: 'resume-submitted',
          destination: NORMALIZED,
          body: 'Hello',
          status: 'submitted',
          attempts: 1,
          mr: 5,
          submitted_ms: NOW_MS - 1000,
          sms_id: 99,
        }),
      ],
      responses: { 'AT+CMGS=19': ok(['+CMGS: 9']) },
    });

    await h.controller.start();

    // 补发按 D1 归一后的本地号码（13900000000，11 位）构造：TPDU 18 八位组
    expect(h.commands.map((c) => c.cmd)).toEqual(['AT+CMGF=0', 'AT+CMGS=18']);
    expect(h.rows.get('resume-pending')!.status).toBe('submitted');
    expect(h.rows.get('resume-submitted')).toMatchObject({ status: 'submitted', mr: 5, sms_id: 99, attempts: 1 });
    expect(h.rows.get('resume-submitted')!.updated_ms).toBe(NOW_MS);
    expect(h.smsCalls).toHaveLength(1);
    expect(h.smsCalls[0].android_id).toBe(ec20AndroidId(IMEI, 'sms', 'resume-pending'));
  });

  it('没有 pending 行时不发任何 AT 命令', async () => {
    const h = makeHarness();
    await h.controller.start();
    expect(h.commands).toEqual([]);
  });

  it('pending 行目的地非法：标记 failed、不抛、继续下一条（drain 前重跑校验）', async () => {
    const h = makeHarness({
      seed: [
        outboxRow({ outbox_id: 'resume-bad', destination: 'BAD', body: 'Hello' }),
        outboxRow({ outbox_id: 'resume-good', destination: NORMALIZED, body: 'Hello' }),
      ],
      responses: { 'AT+CMGS=19': ok(['+CMGS: 9']) },
    });
    await expect(h.controller.start()).resolves.toBeUndefined();
    expect(h.rows.get('resume-bad')!.status).toBe('failed');
    expect(h.rows.get('resume-good')!.status).toBe('submitted');
    // S2b 低风险修复：drain 重发前先跑 validateSmsDestination，'BAD' 在构 PDU 前被拒
    expect(h.rows.get('resume-bad')!.error).toMatch(/目的地非法|PDU/);
  });

  it('drain 重发前重跑目的地校验：非法/紧急号码记 failed 且零 CMGS，合法行继续', async () => {
    const h = makeHarness({
      seed: [
        outboxRow({ outbox_id: 'drain-emergency', destination: '0000', body: 'Hello' }),
        outboxRow({ outbox_id: 'drain-good', destination: NORMALIZED, body: 'Hello' }),
      ],
      responses: { 'AT+CMGS=18': ok(['+CMGS: 9']) },
    });
    await h.controller.start();

    expect(h.rows.get('drain-emergency')!.status).toBe('failed');
    expect(h.rows.get('drain-emergency')!.error).toMatch(/号码|紧急|非法/);
    expect(h.rows.get('drain-good')!.status).toBe('submitted');
    expect(cmgsCommands(h)).toHaveLength(1);
    expect(h.smsCalls).toHaveLength(1);
  });
});

/* ============================== 脱敏 / dispose ============================== */

describe('脱敏与生命周期', () => {
  it('失败日志只带脱敏标签，完整 IMEI 绝不出现', async () => {
    const h = makeHarness({ responses: { 'AT+CMGS=19': err('CMS:42') } });
    await h.controller.sendSms({ destination: DEST, text: 'Hello', outboxId: 'log-1' });
    expect(JSON.stringify(h.logs)).not.toContain(IMEI);
  });

  it('displayName/logSerial 含完整 IMEI 时回退尾号标签（双保险，日志/推送不泄漏）', async () => {
    const h = makeHarness({
      displayName: `我的设备 ${IMEI}`,
      responses: {
        'AT+CMGF=0': () => {
          throw new Error('usb boom');
        },
      },
    });
    // logSerial 缺省走 displayName；注入路径也必须在构造期完成脱敏
    await h.controller.sendSms({ destination: DEST, text: 'Hello', outboxId: 'log-2' });
    expect(JSON.stringify(h.logs)).not.toContain(IMEI);
    expect(JSON.stringify(h.logs)).toContain(LABEL);
  });

  it('dispose 后 sendSms 不发命令、返回 failed 信封', async () => {
    const h = makeHarness();
    h.controller.dispose();
    const res = await h.controller.sendSms({ destination: DEST, text: 'Hello', outboxId: 'disposed-1' });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(h.commands).toEqual([]);
  });

  it('sendSms 返回形状固定：{ok,outboxId,status,...}（成功/失败均不 throw）', async () => {
    const h = makeHarness({ responses: { 'AT+CMGS=19': ok(['+CMGS: 9']) } });
    const success: Ec20SmsSendResult = await h.controller.sendSms({
      destination: DEST,
      text: 'Hello',
      outboxId: 'shape-1',
    });
    expect(Object.keys(success).sort()).toEqual(['ok', 'outboxId', 'smsId', 'status']);
    const failure: Ec20SmsSendResult = await h.controller.sendSms({
      destination: 'bad',
      text: 'Hello',
      outboxId: 'shape-2',
    });
    expect(failure.ok).toBe(false);
    expect(failure.outboxId).toBe('shape-2');
  });
});