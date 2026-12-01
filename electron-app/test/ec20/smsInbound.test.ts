/**
 * EC20 P1-S2a：入站短信控制器（PDU 模式 / CMTI / CMGR / CMGL / 幂等入库 / 设备侧删除）
 * —— 严格 TDD：本文件先于 src/ec20/smsInbound.ts 编写并跑红。
 *
 * 钉死任务书 S2a 的硬面：
 *  - 启动只发 AT+CMGF=0 / AT+CNMI=2,1,0,0,0（ds=0：+CDS 续行本波无法安全解析，延后），
 *    随后 AT+CMGL=4 补收离线期间的消息；
 *  - +CMTI: "ME",idx → AT+CMGR=idx → 解析 +CMGR 元数据与 PDU → smsPdu 解码；
 *  - 多段按 SCTS/from/ref/total 重组（复用 smsPdu 组装器），缺段不落库；
 *  - 完整消息才入库：time=SCTS（缺省当前 ISO）、direction='接收'、号码归一、
 *    device_id=ec20:<IMEI>、android_id=ec20:<IMEI>:sms:<scts|from|ref|seq>；
 *  - isNew 才调用共享 afterNewSms（push/forward/court 注入），失败隔离；
 *  - 入库成功（isNew 或已存在）才 AT+CMGD；入库抛错保留设备侧消息；删除失败只记录；
 *  - 跨控制器重投幂等（同一 PDU 重放不重复入库/推送），删除会被重试；
 *  - 不读/不打印短信正文，日志只带索引/计数。
 *
 * 零真实串口/网络/生产库：command / insertSms / 管线动作全部注入假件。
 */
import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type { AtCommandResult } from '../../src/ec20/atEngine.js';
import type { UrcEvent } from '../../src/ec20/atEngine.js';
import type { DecodedSms } from '../../src/ec20/smsPdu.js';
import {
  createSmsInboundController,
  parseCmglResponse,
  parseCmgrResponse,
  parseCmtiIndex,
  SmsInboundParseError,
  type Ec20InboundSmsEvent,
  type InboundSmsRow,
  type SmsInboundControllerDeps,
} from '../../src/ec20/smsInbound.js';

const IMEI = '861234567890123';
const DEVICE_ID = `ec20:${IMEI}`;
const LABEL = 'EC20 尾号0123';
const NOW_MS = Date.parse('2026-11-23T10:31:00.000Z');

/**
 * P1-2 期望值独立计算：seed 的内容哈希算法由本测试另行实现（不复用生产函数），
 * 生产实现一旦漂移（换算法/截断长度）这里立刻红。
 */
const HASH_LEN = 16;
const contentHash = (text: string): string =>
  createHash('sha256').update(text, 'utf8').digest('hex').slice(0, HASH_LEN);
const seedOf = (scts: string, from: string, text: string): string =>
  `${scts}|${from}|${contentHash(text)}`;

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/* ============================== 夹具（与 smsPdu.test.ts 同源） ============================== */

const GSM7_PDU = '00000B913109000000F000006211328103002305C8329BFD06';
const UCS2_PDU = '00000B913109000000F00008621132810300230E4F60597DFF0C5F005EAD65F695F4';
const MP = [
  '00400B913109000000F00000621132810300238D060804F0A80201C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C160301804',
  '00400B913109000000F00000621132810300234B060804F0A80202C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16010',
];
const SCTS_ISO = '2026-11-23T10:30:00.000Z';

const ok = (lines: string[] = []): AtCommandResult => ({ status: 'ok', lines });
const err = (errorCode = 'CMS:500'): AtCommandResult => ({ status: 'error', lines: [], errorCode });
const cmti = (index: number): UrcEvent => ({ urc: 'CMTI', text: `+CMTI: "ME",${index}` });

/* ============================== 假件 ============================== */

interface StoredRow extends InboundSmsRow {
  id: number;
}

function createFakeDb() {
  const calls: InboundSmsRow[] = [];
  const rows = new Map<string, StoredRow>();
  let nextId = 1;
  let failNext: Error | null = null;
  return {
    calls,
    rows,
    setFailNext(e: Error | null) {
      failNext = e;
    },
    insertSms(row: InboundSmsRow): { id: number; isNew: boolean } {
      if (failNext) {
        const e = failNext;
        failNext = null;
        throw e;
      }
      calls.push(row);
      const key = `${row.device_id}|${row.android_id}`;
      const existing = rows.get(key);
      if (existing) return { id: existing.id, isNew: false };
      const stored: StoredRow = { ...row, id: nextId++ };
      rows.set(key, stored);
      return { id: stored.id, isNew: true };
    },
  };
}

function createPipelineSpy() {
  const push: unknown[][] = [];
  const forward: unknown[][] = [];
  const court: unknown[][] = [];
  return {
    push,
    forward,
    court,
    pushNotification: (...args: unknown[]) => {
      push.push(args);
      return Promise.resolve();
    },
    forwardSmsViaRules: (...args: unknown[]) => {
      forward.push(args);
      return [];
    },
    processCourtLinks: (...args: unknown[]) => {
      court.push(args);
    },
  };
}

type Responses = Record<string, AtCommandResult | ((cmd: string) => AtCommandResult)>;

interface HarnessOverrides {
  responses?: Responses;
  insertSms?: SmsInboundControllerDeps['insertSms'];
  pushNotification?: SmsInboundControllerDeps['pushNotification'];
  forwardSmsViaRules?: SmsInboundControllerDeps['forwardSmsViaRules'];
  processCourtLinks?: SmsInboundControllerDeps['processCourtLinks'];
  assembler?: SmsInboundControllerDeps['assembler'];
  decode?: SmsInboundControllerDeps['decode'];
  now?: () => number;
  isAlive?: () => boolean;
  displayName?: string;
  /** P1-4：EC20 转发开关（缺省 false） */
  forwardEnabled?: boolean;
  /** P1-S2c：新短信事件（全局横幅数据源） */
  onNewInboundSms?: SmsInboundControllerDeps['onNewInboundSms'];
}

function makeHarness(over: HarnessOverrides = {}) {
  const { responses = {}, ...depsOver } = over;
  const calls: string[] = [];
  const db = createFakeDb();
  const pipeline = createPipelineSpy();
  const log = { error: vi.fn(), log: vi.fn() };
  const errors: Error[] = [];
  const command = async (cmd: string): Promise<AtCommandResult> => {
    calls.push(cmd);
    const r = responses[cmd];
    if (typeof r === 'function') return r(cmd);
    return r ?? ok([]);
  };
  const controller = createSmsInboundController({
    imei: IMEI,
    displayName: over.displayName ?? LABEL,
    command,
    insertSms: db.insertSms,
    pushNotification: pipeline.pushNotification,
    forwardSmsViaRules: pipeline.forwardSmsViaRules,
    processCourtLinks: pipeline.processCourtLinks,
    emitError: (e) => errors.push(e),
    log,
    now: () => NOW_MS,
    forwardEnabled: over.forwardEnabled,
    ...depsOver,
  });
  return { controller, calls, db, pipeline, log, errors };
}

/* ============================== 解析器 ============================== */

describe('parseCmtiIndex', () => {
  it('解析 ME/SM 存储与索引；畸形/缺索引返回 null', () => {
    expect(parseCmtiIndex('+CMTI: "ME",7')).toBe(7);
    expect(parseCmtiIndex('+CMTI: "SM", 12')).toBe(12);
    expect(parseCmtiIndex('+CMTI: "ME",0')).toBe(0);
    expect(parseCmtiIndex('+CMTI: "ME"')).toBeNull();
    expect(parseCmtiIndex('+CMTI: "ME",abc')).toBeNull();
    expect(parseCmtiIndex('+CMTI: "ME",-1')).toBeNull();
    expect(parseCmtiIndex('+CMGR: 0,,25')).toBeNull();
  });
});

describe('parseCmgrResponse', () => {
  it('解析 +CMGR 元数据并取下一行 PDU（支持 alpha 字段）', () => {
    const r = parseCmgrResponse(['+CMGR: 0,,29', GSM7_PDU]);
    expect(r.stat).toBe(0);
    expect(r.pdu).toBe(GSM7_PDU);
    const withAlpha = parseCmgrResponse(['+CMGR: 1,"al,pha",29', GSM7_PDU, 'OK']);
    expect(withAlpha.stat).toBe(1);
    expect(withAlpha.pdu).toBe(GSM7_PDU);
  });

  it('缺 PDU / 非 hex / 无元数据 → typed failure（不静默返回空消息）', () => {
    expect(() => parseCmgrResponse([])).toThrow(SmsInboundParseError);
    expect(() => parseCmgrResponse(['+CMGR: 0,,29'])).toThrow(SmsInboundParseError);
    try {
      parseCmgrResponse(['+CMGR: 0,,3', 'ABC']);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(SmsInboundParseError);
      expect((e as SmsInboundParseError).code).toBe('malformed');
    }
  });
});

describe('parseCmglResponse', () => {
  it('解析多条记录：index/stat/PDU；畸形记录只计数不拖垮整批', () => {
    const out = parseCmglResponse([
      '+CMGL: 1,0,,29',
      GSM7_PDU,
      '+CMGL: 2,1,"alpha",31',
      MP[0],
      '+CMGL: bad,1,,31',
      MP[1],
      '+CMGL: 3,1,,0',
      'OK',
    ]);
    expect(out.records).toEqual([
      { index: 1, stat: 0, pdu: GSM7_PDU },
      { index: 2, stat: 1, pdu: MP[0] },
    ]);
    expect(out.malformed).toBe(2);
  });

  it('空列表 → 零记录零畸形', () => {
    expect(parseCmglResponse(['OK'])).toEqual({ records: [], malformed: 0 });
    expect(parseCmglResponse([])).toEqual({ records: [], malformed: 0 });
  });
});

/* ============================== 启动配置 ============================== */

describe('start：PDU 模式与新消息指示配置', () => {
  // P1-S2b：<ds>=0。P0 atEngine 只把 +CDS 首行当 URC，紧随的 PDU 续行没有归属
  // （无在途命令被丢弃、有在途命令会被误当响应行），无法安全解析送达状态；
  // 显式关闭投递报告，+CDS 延后到引擎支持续行捕获的卡片，绝不伪造 delivered。
  it('只发 CMGF=0 → CNMI=2,1,0,0,0（ds=0，+CDS 延后）→ CMGL=4（PDU 全量补收）', async () => {
    const h = makeHarness({ responses: { 'AT+CMGL=4': ok([]) } });
    await h.controller.start();
    expect(h.calls).toEqual(['AT+CMGF=0', 'AT+CNMI=2,1,0,0,0', 'AT+CMGL=4']);
  });

  it('+CDS URC 被忽略（本波 ds=0）：不发命令、不影响入站解析', async () => {
    const h = makeHarness();
    await h.controller.handleUrc({ urc: 'CDS', text: '+CDS: 6,12,0' });
    expect(h.calls).toEqual([]);
    expect(h.db.calls).toEqual([]);
  });

  it('CMGF 失败：不再发 CNMI/CMGL，记录错误但不抛', async () => {
    const h = makeHarness({ responses: { 'AT+CMGF=0': err('CMS:500') } });
    await expect(h.controller.start()).resolves.toBeUndefined();
    expect(h.calls).toEqual(['AT+CMGF=0']);
    expect(h.log.error).toHaveBeenCalled();
  });

  it('CNMI 失败：仍执行 CMGL 补收（实时指示不可用，存量消息不能丢）', async () => {
    const h = makeHarness({
      responses: { 'AT+CNMI=2,1,0,0,0': err('CMS:303'), 'AT+CMGL=4': ok([]) },
    });
    await h.controller.start();
    expect(h.calls).toEqual(['AT+CMGF=0', 'AT+CNMI=2,1,0,0,0', 'AT+CMGL=4']);
    expect(h.log.error).toHaveBeenCalled();
  });
});

/* ============================== CMTI → CMGR ============================== */

describe('CMTI → CMGR → 入库 → 删除', () => {
  it('单段：入库字段/时间/方向/号码/device_id/android_id 正确；isNew 才跑共享管线', async () => {
    const h = makeHarness({
      forwardEnabled: true,
      responses: {
        'AT+CMGR=7': ok(['+CMGR: 0,,29', GSM7_PDU]),
        'AT+CMGD=7': ok(),
      },
    });
    await h.controller.handleUrc(cmti(7));

    expect(h.calls).toEqual(['AT+CMGR=7', 'AT+CMGD=7']);
    expect(h.db.calls).toHaveLength(1);
    const row = h.db.calls[0];
    expect(row).toEqual({
      time: SCTS_ISO,
      direction: '接收',
      number: '13900000000',
      content: 'Hello',
      device_id: DEVICE_ID,
      android_id: `${DEVICE_ID}:sms:${seedOf(SCTS_ISO, '13900000000', 'Hello')}`,
    });

    // 共享 afterNewSms：push 恒跑；forward/court 默认跑；pipeline serial = display_name
    expect(h.pipeline.push).toHaveLength(1);
    expect(h.pipeline.push[0]).toEqual([
      '💬 短信消息',
      {
        '设备': LABEL,
        '方向': '接收',
        '号码': '13900000000',
        '短信内容': 'Hello',
        '时间': new Date(SCTS_ISO).toLocaleString(),
      },
    ]);
    expect(h.pipeline.forward).toEqual([[LABEL, '13900000000', 'Hello']]);
    // 2026-12-01 签收回执卡：实时来源通过 meta.source='live' 透传（主进程适配器据此
    // 决定是否自动签收；drain 为 'drain' 不签收）。
    expect(h.pipeline.court).toEqual([[1, 'Hello', LABEL, { source: 'live', direction: '接收' }]]);
    expect(h.log.error).not.toHaveBeenCalled();
  });

  it('UCS2 中文正文按解码结果入库（不二次转码）', async () => {
    const h = makeHarness({
      responses: { 'AT+CMGR=3': ok(['+CMGR: 0,,31', UCS2_PDU]), 'AT+CMGD=3': ok() },
    });
    await h.controller.handleUrc(cmti(3));
    expect(h.db.calls[0].content).toBe('你好，开庭时间');
    expect(h.db.calls[0].number).toBe('13900000000');
  });

  it('非 CMTI URC 一律忽略（不读不写）', async () => {
    const h = makeHarness();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    await h.controller.handleUrc({ urc: 'CDS', text: '+CDS: 1' });
    expect(h.calls).toEqual([]);
    expect(h.db.calls).toEqual([]);
  });

  it('畸形 CMTI：不读设备侧消息，只记录日志', async () => {
    const h = makeHarness();
    await h.controller.handleUrc({ urc: 'CMTI', text: '+CMTI: "ME",xx' });
    expect(h.calls).toEqual([]);
    expect(h.log.error).toHaveBeenCalled();
  });
});

/* ============================== 幂等 / 删除纪律 ============================== */

describe('幂等入库与设备侧删除', () => {
  it('已存在（isNew=false）仍删除设备侧消息，但绝不重复推送/转发/法院链', async () => {
    const h = makeHarness({
      forwardEnabled: true,
      responses: { 'AT+CMGR=7': ok(['+CMGR: 0,,29', GSM7_PDU]), 'AT+CMGD=7': ok() },
    });
    await h.controller.handleUrc(cmti(7));
    await h.controller.handleUrc(cmti(7));

    expect(h.calls).toEqual(['AT+CMGR=7', 'AT+CMGD=7', 'AT+CMGR=7', 'AT+CMGD=7']);
    expect(h.db.rows.size).toBe(1);
    expect(h.db.calls).toHaveLength(2); // 两次尝试，靠 android_id 幂等
    expect(h.pipeline.push).toHaveLength(1);
    expect(h.pipeline.forward).toHaveLength(1);
    expect(h.pipeline.court).toHaveLength(1);
  });

  it('入库抛错：保留设备侧消息（不发 CMGD），下一轮重试可成功', async () => {
    const h = makeHarness({
      responses: { 'AT+CMGR=7': ok(['+CMGR: 0,,29', GSM7_PDU]), 'AT+CMGD=7': ok() },
    });
    h.db.setFailNext(new Error('disk full'));
    await h.controller.handleUrc(cmti(7));
    expect(h.calls).toEqual(['AT+CMGR=7']);
    expect(h.db.calls).toEqual([]);
    expect(h.log.error).toHaveBeenCalled();

    await h.controller.handleUrc(cmti(7));
    expect(h.calls).toEqual(['AT+CMGR=7', 'AT+CMGR=7', 'AT+CMGD=7']);
    expect(h.db.rows.size).toBe(1);
    expect(h.pipeline.push).toHaveLength(1);
  });

  it('入库成功后服务恰好停止：isNew 的后处理仍跑一次，删除跳过', async () => {
    const db = createFakeDb();
    let alive = true;
    const h = makeHarness({
      isAlive: () => alive,
      insertSms: (row) => {
        const result = db.insertSms(row);
        alive = false; // 入库完成瞬间服务 stop
        return result;
      },
      responses: { 'AT+CMGR=7': ok(['+CMGR: 0,,29', GSM7_PDU]), 'AT+CMGD=7': ok() },
    });
    await h.controller.handleUrc(cmti(7));
    expect(db.rows.size).toBe(1);
    expect(h.pipeline.push).toHaveLength(1); // 后处理不因 stop 丢失
    expect(h.calls).toEqual(['AT+CMGR=7']); // 但不再往已停串口写 CMGD
  });

  it('删除失败：入库与管线不受影响，只记录日志且不抛出', async () => {
    const h = makeHarness({
      responses: {
        'AT+CMGR=7': ok(['+CMGR: 0,,29', GSM7_PDU]),
        'AT+CMGD=7': err('CMS:500'),
      },
    });
    await expect(h.controller.handleUrc(cmti(7))).resolves.toBeUndefined();
    expect(h.db.rows.size).toBe(1);
    expect(h.pipeline.push).toHaveLength(1);
    expect(h.log.error).toHaveBeenCalled();
    const logged = h.log.error.mock.calls.flat().join(' ');
    expect(logged).not.toContain('Hello');
  });

  it('PDU 解码失败：不猜内容、不落库、不删除设备侧消息，日志不含正文', async () => {
    const h = makeHarness({ responses: { 'AT+CMGR=9': ok(['+CMGR: 0,,2', '00']) } });
    await h.controller.handleUrc(cmti(9));
    expect(h.calls).toEqual(['AT+CMGR=9']);
    expect(h.db.calls).toEqual([]);
    expect(h.log.error).toHaveBeenCalled();
    const logged = h.log.error.mock.calls.flat().join(' ');
    expect(logged).not.toContain('00');
  });

  it('CMGR 返回错误/超时：不删除、不落库', async () => {
    const h = makeHarness({ responses: { 'AT+CMGR=4': { status: 'timeout', lines: [] } } });
    await h.controller.handleUrc(cmti(4));
    expect(h.calls).toEqual(['AT+CMGR=4']);
    expect(h.db.calls).toEqual([]);
    expect(h.log.error).toHaveBeenCalled();
  });
});

/* ============================== 多段重组 ============================== */

describe('多段短信：按 SCTS/from/ref/total 重组', () => {
  it('CMGL 补收两段：未到齐不落库；到齐后一次入库并删除两个设备侧索引', async () => {
    const h = makeHarness({
      forwardEnabled: true,
      responses: {
        'AT+CMGL=4': ok(['+CMGL: 10,0,,29', MP[0], '+CMGL: 11,0,,31', MP[1]]),
        'AT+CMGD=10': ok(),
        'AT+CMGD=11': ok(),
      },
    });
    await h.controller.drain();

    expect(h.calls).toEqual(['AT+CMGL=4', 'AT+CMGD=10', 'AT+CMGD=11']);
    expect(h.db.calls).toHaveLength(1);
    expect(h.db.calls[0].content).toBe('A'.repeat(200));
    expect(h.db.calls[0].time).toBe(SCTS_ISO);
    expect(h.db.calls[0].android_id).toBe(
      `${DEVICE_ID}:sms:${SCTS_ISO}|13900000000|${contentHash('A'.repeat(200))}|61608|2`,
    );
    // P1-3：CMGL 补收属历史来源 ⇒ 不推送、不转发；法院链/建案保留
    expect(h.pipeline.push).toEqual([]);
    expect(h.pipeline.forward).toEqual([]);
    expect(h.pipeline.court).toHaveLength(1);
    expect(h.pipeline.court[0][3]).toEqual({ source: 'drain', direction: '接收' });
  });

  it('CMGL=4 里的设备侧已发/未发记录（stat 2/3）不属于入站，不落库也不删除', async () => {
    const h = makeHarness({
      responses: {
        'AT+CMGL=4': ok(['+CMGL: 20,3,,29', GSM7_PDU, '+CMGL: 21,1,,29', GSM7_PDU]),
        'AT+CMGD=21': ok(),
      },
    });
    await h.controller.drain();
    expect(h.db.calls).toHaveLength(1);
    expect(h.calls).toEqual(['AT+CMGL=4', 'AT+CMGD=21']);
    // P1-3：drain 来源抑制 push/forward；已发/未发 stat 不属入站
    expect(h.pipeline.push).toEqual([]);
    expect(h.pipeline.forward).toEqual([]);
    expect(h.pipeline.court).toHaveLength(1);
    expect(h.pipeline.court[0][3]).toEqual({ source: 'drain', direction: '接收' });
  });

  it('只到一段：不落库、不删除（留待后续分片/重启后重组）', async () => {
    const h = makeHarness({
      responses: { 'AT+CMGL=4': ok(['+CMGL: 10,0,,29', MP[0]]) },
    });
    await h.controller.drain();
    expect(h.calls).toEqual(['AT+CMGL=4']);
    expect(h.db.calls).toEqual([]);
    expect(h.log.error).not.toHaveBeenCalled();
  });

  it('删除失败后跨控制器重投：android_id/ref 幂等，不重复推送，删除被重试', async () => {
    const responses = {
      'AT+CMGL=4': ok(['+CMGL: 10,0,,29', MP[0], '+CMGL: 11,0,,31', MP[1]]),
      'AT+CMGD=10': err('CMS:500'),
      'AT+CMGD=11': err('CMS:500'),
    };
    const first = makeHarness({ forwardEnabled: true, responses });
    await first.controller.drain();
    expect(first.db.rows.size).toBe(1);
    expect(first.pipeline.push).toEqual([]); // P1-3：drain 来源不推送
    expect(first.pipeline.forward).toEqual([]);
    expect(first.pipeline.court).toHaveLength(1);

    // 新控制器 = 模拟服务重启；设备侧消息仍在（删除失败），重新 drain
    const second = makeHarness({ forwardEnabled: true, responses, insertSms: first.db.insertSms });
    await second.controller.drain();
    expect(first.db.rows.size).toBe(1); // 幂等键命中，未新增
    expect(second.pipeline.push).toEqual([]); // isNew=false，不再推送
    expect(second.pipeline.court).toEqual([]); // isNew=false，法院链也不重复
    expect(second.calls).toContain('AT+CMGD=10');
    expect(second.calls).toContain('AT+CMGD=11');
  });
});

/* ============================== P1-1：完整 IMEI 不进后处理面 ============================== */

describe('P1-1 完整 IMEI 不进后处理面', () => {
  it('push/forward/court/日志/错误只用 display_name；DB device_id 保持 ec20:<IMEI>', async () => {
    const forwardArgs: unknown[][] = [];
    const courtArgs: unknown[][] = [];
    const h = makeHarness({
      forwardEnabled: true,
      forwardSmsViaRules: (...args: unknown[]) => {
        forwardArgs.push(args);
        return [{ ruleId: 7, success: false, data: 'boom' }];
      },
      processCourtLinks: (...args: unknown[]) => {
        courtArgs.push(args);
      },
      responses: {
        'AT+CMGR=7': ok(['+CMGR: 0,,29', GSM7_PDU]),
        'AT+CMGD=7': ok(),
      },
    });
    await h.controller.handleUrc(cmti(7));
    await flush();

    const captured = JSON.stringify({
      push: h.pipeline.push,
      forward: forwardArgs,
      court: courtArgs,
      errors: h.errors.map((e) => e.message),
      logError: h.log.error.mock.calls,
      logInfo: h.log.log.mock.calls,
    });
    expect(captured).not.toContain(IMEI);
    expect(captured).not.toContain(DEVICE_ID);

    expect((h.pipeline.push[0][1] as Record<string, unknown>)['设备']).toBe(LABEL);
    expect(forwardArgs).toHaveLength(1);
    expect(forwardArgs[0][0]).toBe(LABEL);
    expect(courtArgs).toHaveLength(1);
    expect(courtArgs[0][2]).toBe(LABEL);
    // 数据库内部幂等键/关联键仍是 ec20:<IMEI>（去重与关联口径不变）
    expect(h.db.calls[0].device_id).toBe(DEVICE_ID);
    expect(h.db.calls[0].android_id).toContain(IMEI);
  });
});

/* ============================== P1-2：同秒不同短信不碰撞 ============================== */

describe('P1-2 同秒同发件人不同短信不碰撞', () => {
  it('seed 含确定性内容哈希：同秒不同正文得到不同 android_id，两条都入库', async () => {
    const decode = (pdu: string): DecodedSms => ({
      from: '13900000000',
      text: pdu === 'AA' ? '第一条' : '第二条',
      sentAtIso: SCTS_ISO,
      encoding: 'ucs2',
      concat: null,
    });
    const h = makeHarness({
      decode,
      responses: {
        'AT+CMGR=1': ok(['+CMGR: 0,,2', 'AA']),
        'AT+CMGR=2': ok(['+CMGR: 0,,2', 'BB']),
        'AT+CMGD=1': ok(),
        'AT+CMGD=2': ok(),
      },
    });
    await h.controller.handleUrc(cmti(1));
    await h.controller.handleUrc(cmti(2));

    expect(h.db.rows.size).toBe(2);
    expect(h.db.calls).toHaveLength(2);
    expect(h.db.calls[0].android_id).toBe(
      `${DEVICE_ID}:sms:${seedOf(SCTS_ISO, '13900000000', '第一条')}`,
    );
    expect(h.db.calls[1].android_id).toBe(
      `${DEVICE_ID}:sms:${seedOf(SCTS_ISO, '13900000000', '第二条')}`,
    );
    expect(h.db.calls[0].android_id).not.toBe(h.db.calls[1].android_id);
    expect(h.pipeline.push).toHaveLength(2);
    expect(h.pipeline.court).toHaveLength(2);
  });

  it('同一 PDU 重投仍用同一 seed（重投幂等，不重复入库/推送）', async () => {
    const h = makeHarness({
      responses: { 'AT+CMGR=7': ok(['+CMGR: 0,,29', GSM7_PDU]), 'AT+CMGD=7': ok() },
    });
    await h.controller.handleUrc(cmti(7));
    await h.controller.handleUrc(cmti(7));
    expect(h.db.rows.size).toBe(1);
    expect(h.pipeline.push).toHaveLength(1);
    expect(h.db.calls).toHaveLength(2);
    expect(h.db.calls[0].android_id).toBe(h.db.calls[1].android_id);
  });
});

/* ============================== P1-3：drain 来源抑制 push/forward ============================== */

describe('P1-3 历史补收不刷屏', () => {
  it('CMGL backlog：入库 + 法院链，但不 push/不转发', async () => {
    const h = makeHarness({
      forwardEnabled: true,
      responses: {
        'AT+CMGL=4': ok([
          '+CMGL: 10,0,,29', GSM7_PDU,
          '+CMGL: 11,0,,31', UCS2_PDU,
        ]),
        'AT+CMGD=10': ok(),
        'AT+CMGD=11': ok(),
      },
    });
    await h.controller.drain();

    expect(h.db.rows.size).toBe(2);
    expect(h.pipeline.push).toEqual([]);
    expect(h.pipeline.forward).toEqual([]);
    expect(h.pipeline.court.map((c) => c[0])).toEqual([1, 2]);
  });

  it('live CMTI：push/转发/法院全部保留', async () => {
    const h = makeHarness({
      forwardEnabled: true,
      responses: { 'AT+CMGR=7': ok(['+CMGR: 0,,29', GSM7_PDU]), 'AT+CMGD=7': ok() },
    });
    await h.controller.handleUrc(cmti(7));
    expect(h.pipeline.push).toHaveLength(1);
    expect(h.pipeline.forward).toHaveLength(1);
    expect(h.pipeline.court).toHaveLength(1);
  });
});

/* ============================== P1-4：EC20 转发默认关闭 ============================== */

describe('P1-4 EC20 转发默认关闭（lcm 代理待用户裁决）', () => {
  it('缺省（forwardEnabled 未给）：live 消息 push/court 照跑，forward 绝不调用', async () => {
    const h = makeHarness({
      responses: { 'AT+CMGR=7': ok(['+CMGR: 0,,29', GSM7_PDU]), 'AT+CMGD=7': ok() },
    });
    await h.controller.handleUrc(cmti(7));
    expect(h.pipeline.push).toHaveLength(1);
    expect(h.pipeline.forward).toEqual([]);
    expect(h.pipeline.court).toHaveLength(1);
  });

  it('forwardEnabled=true 才调用转发（serial = display_name）', async () => {
    const h = makeHarness({
      forwardEnabled: true,
      responses: { 'AT+CMGR=7': ok(['+CMGR: 0,,29', GSM7_PDU]), 'AT+CMGD=7': ok() },
    });
    await h.controller.handleUrc(cmti(7));
    expect(h.pipeline.forward).toEqual([[LABEL, '13900000000', 'Hello']]);
  });
});

/* ============================== P1-S2c：全局新短信事件 ============================== */

/**
 * 窄事件：只在「完整消息 + 首次持久化（isNew）」之后触发，供主进程向所有窗口广播
 * `ec20:sms-arrived`（任意页面横幅）。drain 历史补收也触发，但必须带 historical=true，
 * 宿主据此不弹横幅（防启动/重连排空风暴）。
 * 载荷只有预览，绝不携带全文/完整 IMEI；回调异常不得阻断入库后的设备侧删除。
 */
describe('P1-S2c 新短信事件（全局横幅数据源）', () => {
  function makeEventHarness(over: HarnessOverrides = {}) {
    const events: Ec20InboundSmsEvent[] = [];
    const h = makeHarness({
      ...over,
      onNewInboundSms: (e) => events.push(e),
    });
    return { ...h, events };
  }

  it('live CMTI isNew：入库后回调一次，载荷脱敏且只含截断预览', async () => {
    const h = makeEventHarness({
      responses: { 'AT+CMGR=7': ok(['+CMGR: 0,,29', GSM7_PDU]), 'AT+CMGD=7': ok() },
    });
    await h.controller.handleUrc(cmti(7));

    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toEqual({
      smsId: 1,
      number: '13900000000',
      preview: 'Hello',
      time: SCTS_ISO,
      displayName: LABEL,
      deviceIdMasked: 'ec20:***********0123',
      historical: false,
    });
    const wire = JSON.stringify(h.events[0]);
    expect(wire).not.toContain(IMEI);
    expect(wire).not.toContain(DEVICE_ID);
  });

  it('重投 isNew=false：不重复发事件（全局横幅不重复弹）', async () => {
    const h = makeEventHarness({
      responses: { 'AT+CMGR=7': ok(['+CMGR: 0,,29', GSM7_PDU]), 'AT+CMGD=7': ok() },
    });
    await h.controller.handleUrc(cmti(7));
    await h.controller.handleUrc(cmti(7));
    expect(h.db.rows.size).toBe(1);
    expect(h.events).toHaveLength(1);
  });

  it('入库失败：不发事件（没有持久化就没有「新短信」）', async () => {
    const h = makeEventHarness({
      responses: { 'AT+CMGR=7': ok(['+CMGR: 0,,29', GSM7_PDU]), 'AT+CMGD=7': ok() },
    });
    h.db.setFailNext(new Error('disk full'));
    await h.controller.handleUrc(cmti(7));
    expect(h.events).toEqual([]);
  });

  it('CMGL 历史补收：仍发事件但 historical=true（宿主据此不弹横幅）', async () => {
    const h = makeEventHarness({
      responses: { 'AT+CMGL=4': ok(['+CMGL: 10,0,,29', GSM7_PDU]), 'AT+CMGD=10': ok() },
    });
    await h.controller.drain();
    expect(h.events).toHaveLength(1);
    expect(h.events[0].historical).toBe(true);
    expect(h.events[0].number).toBe('13900000000');
  });

  it('多段组任一分片来自历史补收 ⇒ 完成事件 historical=true（不误弹实时横幅）', async () => {
    const h = makeEventHarness({
      responses: {
        'AT+CMGL=4': ok(['+CMGL: 10,0,,29', MP[0]]),
        'AT+CMGR=13': ok(['+CMGR: 0,,31', MP[1]]),
        'AT+CMGD=10': ok(),
        'AT+CMGD=13': ok(),
      },
    });
    await h.controller.drain();
    expect(h.events).toEqual([]); // 未到齐不落库、不报事件
    await h.controller.handleUrc(cmti(13));
    expect(h.events).toHaveLength(1);
    expect(h.events[0].historical).toBe(true);
  });

  it('预览截断 100 字符：事件不含全文，正文只以预览形态出现', async () => {
    const longText = 'A'.repeat(250);
    const h = makeEventHarness({
      decode: () => ({
        from: '13900000000',
        text: longText,
        sentAtIso: SCTS_ISO,
        encoding: 'gsm7',
        concat: null,
      }),
      responses: { 'AT+CMGR=1': ok(['+CMGR: 0,,2', '00']), 'AT+CMGD=1': ok() },
    });
    await h.controller.handleUrc(cmti(1));
    expect(h.events).toHaveLength(1);
    expect(h.events[0].preview).toHaveLength(100);
    expect(h.events[0].preview).toBe('A'.repeat(100));
    expect(JSON.stringify(h.events[0])).not.toContain(longText);
  });

  it('回调抛错：不阻断设备侧删除/共享管线，也不向调用链外抛（日志不含正文）', async () => {
    const h = makeHarness({
      onNewInboundSms: () => {
        throw new Error('banner boom');
      },
      responses: { 'AT+CMGR=7': ok(['+CMGR: 0,,29', GSM7_PDU]), 'AT+CMGD=7': ok() },
    });
    await expect(h.controller.handleUrc(cmti(7))).resolves.toBeUndefined();
    expect(h.calls).toEqual(['AT+CMGR=7', 'AT+CMGD=7']);
    expect(h.db.rows.size).toBe(1);
    expect(h.pipeline.push).toHaveLength(1);
    expect(h.log.error).toHaveBeenCalled();
    const logged = h.log.error.mock.calls.flat().join(' ');
    expect(logged).not.toContain('Hello');
  });

  it('未完成多段：不落库也不发事件', async () => {
    const h = makeEventHarness({
      responses: { 'AT+CMGL=4': ok(['+CMGL: 10,0,,29', MP[0]]) },
    });
    await h.controller.drain();
    expect(h.db.calls).toEqual([]);
    expect(h.events).toEqual([]);
  });
});

/* ============================== 号码归一 / 过期清理 / 生命周期 ============================== */

describe('未知号码与归一', () => {
  it('空发件人 → 「未知」；管线 forward 不把「未知」伪装成号码', async () => {
    const decode = (): DecodedSms => ({
      from: '',
      text: 'Hi',
      sentAtIso: SCTS_ISO,
      encoding: 'gsm7',
      concat: null,
    });
    const h = makeHarness({
      forwardEnabled: true,
      decode,
      responses: { 'AT+CMGR=1': ok(['+CMGR: 0,,2', '00']), 'AT+CMGD=1': ok() },
    });
    await h.controller.handleUrc(cmti(1));
    expect(h.db.calls[0].number).toBe('未知');
    const pushPayload = h.pipeline.push[0][1] as Record<string, unknown>;
    expect(pushPayload['号码']).toBe('未知');
    expect(h.pipeline.forward[0][0]).toBe(LABEL);
    expect(h.pipeline.forward[0][1]).toBe('');
  });

  it('号码按 normalizePhoneNumber 归一（+86 前缀剥离）', async () => {
    const decode = (): DecodedSms => ({
      from: '+8613900000000',
      text: 'Hi',
      sentAtIso: SCTS_ISO,
      encoding: 'gsm7',
      concat: null,
    });
    const h = makeHarness({
      decode,
      responses: { 'AT+CMGR=1': ok(['+CMGR: 0,,2', '00']), 'AT+CMGD=1': ok() },
    });
    await h.controller.handleUrc(cmti(1));
    expect(h.db.calls[0].number).toBe('13900000000');
    expect(h.db.calls[0].android_id).toContain('|+8613900000000');
  });
});

describe('过期残片清理', () => {
  it('每次入站/补收都调用 dropExpired(now)（残片不得永驻）', async () => {
    let released = 0;
    const assembler = {
      push: vi.fn(() => null),
      pendingCount: () => 0,
      prune: vi.fn(() => 0),
      dropExpired: vi.fn(() => {
        released++;
        return 0;
      }),
    };
    const h = makeHarness({
      assembler,
      decode: () => ({
        from: '13900000000',
        text: 'x',
        sentAtIso: SCTS_ISO,
        encoding: 'gsm7',
        concat: null,
      }),
      responses: { 'AT+CMGR=1': ok(['+CMGR: 0,,2', '00']), 'AT+CMGL=4': ok([]) },
    });
    await h.controller.handleUrc(cmti(1));
    await h.controller.drain();
    expect(assembler.dropExpired).toHaveBeenCalledWith(NOW_MS);
    expect(released).toBeGreaterThanOrEqual(2);
  });
});

describe('生命周期', () => {
  it('dispose 后不再读设备/写库/删除', async () => {
    const h = makeHarness({ responses: { 'AT+CMGR=7': ok(['+CMGR: 0,,29', GSM7_PDU]) } });
    h.controller.dispose();
    await h.controller.handleUrc(cmti(7));
    await h.controller.drain();
    expect(h.calls).toEqual([]);
    expect(h.db.calls).toEqual([]);
  });

  it('isAlive=false（服务已 stop/reinit）时在途任务不再落库/删除', async () => {
    let alive = true;
    const h = makeHarness({
      isAlive: () => alive,
      responses: {
        'AT+CMGR=7': () => {
          alive = false; // 命令读回期间服务被 stop
          return ok(['+CMGR: 0,,29', GSM7_PDU]);
        },
        'AT+CMGD=7': ok(),
      },
    });
    await h.controller.handleUrc(cmti(7));
    expect(h.db.calls).toEqual([]);
    expect(h.calls).toEqual(['AT+CMGR=7']);
  });

  it('start 幂等：重复调用不重复配置/补收', async () => {
    const h = makeHarness({ responses: { 'AT+CMGL=4': ok([]) } });
    await h.controller.start();
    await h.controller.start();
    expect(h.calls).toEqual(['AT+CMGF=0', 'AT+CNMI=2,1,0,0,0', 'AT+CMGL=4']);
  });
});

describe('管线失败隔离', () => {
  it('push 同步抛错：不阻断删除，异常不外抛（afterNewSms 契约）', async () => {
    const h = makeHarness({
      pushNotification: () => {
        throw new Error('push boom');
      },
      responses: { 'AT+CMGR=7': ok(['+CMGR: 0,,29', GSM7_PDU]), 'AT+CMGD=7': ok() },
    });
    await expect(h.controller.handleUrc(cmti(7))).resolves.toBeUndefined();
    expect(h.calls).toEqual(['AT+CMGR=7', 'AT+CMGD=7']);
    expect(h.db.rows.size).toBe(1);
  });
});