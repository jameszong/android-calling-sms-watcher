/**
 * atEngine 单测：状态机 idle/cmd-await/prompt/payload-wait、单飞队列、
 * URC 紧急车道、CMGS 中断恢复、超时一次结算。
 *
 * 传输与计时器全部注入（任务书 S1-2）：测试不碰真实串口。
 */
import { describe, it, expect, vi } from 'vitest';
import { createAtEngine } from '../../src/ec20/atEngine.js';
import type {
  AtCommandResult,
  AtEngine,
  AtEngineOptions,
  AtTimer,
  AtTransport,
} from '../../src/ec20/atEngine.js';
import {
  AT_ABORT_ISOLATION_TIMEOUT_MS,
  AT_CMGS_TIMEOUT_MS,
  AT_DEFAULT_TIMEOUT_MS,
} from '../../src/ec20/constants.js';

/** 可控假传输：收齐 write，测试手动 push 数据/错误 */
function fakeTransport() {
  const writes: Uint8Array[] = [];
  let dataCb: ((chunk: Uint8Array) => void) | null = null;
  let errCb: ((err: Error) => void) | null = null;
  const t: AtTransport = {
    write(buf: Uint8Array) {
      writes.push(buf);
    },
    close() {},
    onData(cb) {
      dataCb = cb;
    },
    onError(cb) {
      errCb = cb;
    },
  };
  return {
    transport: t,
    writes,
    /** 拼成字符串的写流（含 raw payload） */
    writtenText(): string {
      return Buffer.concat(writes.map((w) => Buffer.from(w))).toString('latin1');
    },
    push(text: string | Uint8Array) {
      dataCb?.(typeof text === 'string' ? new TextEncoder().encode(text) : text);
    },
    pushError(e: Error) {
      errCb?.(e);
    },
  };
}

/** 可控计时器：runNow() 触发到期的 timeout */
function fakeTimer() {
  let now = 0;
  const pending: Array<{ at: number; fn: () => void; id: number }> = [];
  let seq = 1;
  const timer: AtTimer = {
    now: () => now,
    setTimeout(fn, ms) {
      const id = seq++;
      pending.push({ at: now + ms, fn, id });
      return id;
    },
    clearTimeout(id) {
      const i = pending.findIndex((p) => p.id === id);
      if (i >= 0) pending.splice(i, 1);
    },
  };
  return {
    timer,
    advance(ms: number) {
      const target = now + ms;
      // 逐条触发到期回调（回调内可能再排新 timeout）
      for (;;) {
        const due = pending.filter((p) => p.at <= target).sort((a, b) => a.at - b.at);
        if (!due.length) break;
        const p = due[0];
        pending.splice(pending.indexOf(p), 1);
        now = p.at;
        p.fn();
      }
      now = target;
    },
    pendingCount: () => pending.length,
  };
}

function setup(extra: Partial<AtEngineOptions> = {}) {
  const tr = fakeTransport();
  const tm = fakeTimer();
  const urcs: string[] = [];
  const engine = createAtEngine({
    transport: tr.transport,
    timer: tm.timer,
    onUrc: (u) => urcs.push(u.urc),
    ...extra,
  });
  return { tr, tm, urcs, engine };
}

describe('atEngine 基本命令', () => {
  it('命令回显 + 响应 + OK → ok 结算', async () => {
    const { tr, engine } = setup();
    const p = engine.command('AT+CSQ', { timeoutMs: 1000 });
    tr.push('AT+CSQ\r\n+CSQ: 21,99\r\nOK\r\n');
    const r = await p;
    expect(r.status).toBe('ok');
    expect(r.lines).toContain('+CSQ: 21,99');
  });

  it('ERROR → error 结算', async () => {
    const { tr, engine } = setup();
    const p = engine.command('AT+XXX');
    tr.push('AT+XXX\r\nERROR\r\n');
    const r = await p;
    expect(r.status).toBe('error');
  });

  it('+CME ERROR / +CMS ERROR → 带码的 error', async () => {
    const { tr, engine } = setup();
    const p1 = engine.command('AT+CMGF=1');
    tr.push('AT+CMGF=1\r\n+CME ERROR: 30\r\n');
    const r1 = await p1;
    expect(r1.status).toBe('error');
    expect(r1.errorCode).toBe('CME:30');

    const p2 = engine.command('AT+CMGS=1');
    tr.push('AT+CMGS=1\r\n+CMS ERROR: 500\r\n');
    const r2 = await p2;
    expect(r2.status).toBe('error');
    expect(r2.errorCode).toBe('CMS:500');
  });

  it('URC 穿插在命令回显与 OK 之间不终结命令', async () => {
    const { tr, urcs, engine } = setup();
    const p = engine.command('AT+CSQ');
    tr.push('AT+CSQ\r\nRING\r\n+CSQ: 21,99\r\n+CREG: 1,1\r\nOK\r\n');
    const r = await p;
    expect(r.status).toBe('ok');
    expect(urcs).toEqual(['RING', 'CREG']);
    // URC 不进命令响应行（响应行只保留非 URC 行）
    expect(r.lines).toEqual(['+CSQ: 21,99']);
  });

  it('单飞：第二条命令排队，第一条 OK 后才发出', async () => {
    const { tr, engine } = setup();
    const p1 = engine.command('AT+CSQ');
    const p2 = engine.command('AT+CLIP?');
    tr.push('AT+CSQ\r\n+CSQ: 21,99\r\nOK\r\n');
    await p1;
    // 第二条此时才上链
    expect(tr.writtenText()).toContain('AT+CLIP?');
    tr.push('AT+CLIP?\r\n+CLIP: 1\r\nOK\r\n');
    const r2 = await p2;
    expect(r2.status).toBe('ok');
  });

  it('超时 → 一次 timeout 结算，不盲目重发', async () => {
    const { tr, tm, engine } = setup();
    const writesBefore = () => tr.writes.length;
    const p = engine.command('AT+CSQ', { timeoutMs: 500 });
    const n0 = writesBefore();
    tm.advance(600);
    const r = await p;
    expect(r.status).toBe('timeout');
    expect(writesBefore()).toBe(n0); // 没有重发
  });

  it('普通命令默认 5s 超时，CMGS（payload）默认 30s（P2-5）', async () => {
    // P2-5：默认超时口径单一出处；CMGS 等网络回执，不能用 5s 误杀
    const a = setup();
    a.engine.command('AT+CSQ');
    a.tm.advance(AT_DEFAULT_TIMEOUT_MS - 1);
    expect(a.engine.state()).toBe('cmd-await');
    a.tm.advance(1);
    expect(a.engine.state()).toBe('needs-reinit');

    const b = setup();
    b.engine.command('AT+CMGS=12', { payload: new TextEncoder().encode('PDU') });
    b.tm.advance(AT_CMGS_TIMEOUT_MS - 1);
    expect(b.engine.state()).toBe('cmd-await');
    b.tm.advance(1);
    expect(b.engine.state()).toBe('needs-reinit');
  });
});

describe('atEngine 命令超时 → needs-reinit（P0-3）', () => {
  it('超时后停止泵队列：排队命令被拒绝，且迟到响应无命令可结算', async () => {
    const { tr, tm, engine } = setup();
    const p1 = engine.command('AT+AAA', { timeoutMs: 100 });
    const p2 = engine.command('AT+CSQ');
    tm.advance(200);
    expect((await p1).status).toBe('timeout');
    // 串口流已不可信：不得再写任何命令
    expect(engine.state()).toBe('needs-reinit');
    expect(tr.writtenText()).not.toContain('AT+CSQ');
    const r2 = await p2; // 排队命令被拒绝而不是悬挂
    expect(r2.status).toBe('rejected');
    expect(r2.errorCode).toBe('NEEDS-REINIT');
    // 迟到响应（AT+AAA 的真正应答）落进无 active 的流里被丢弃
    tr.push('AT+AAA\r\n+CSQ: 21,99\r\nOK\r\n');
    expect(engine.state()).toBe('needs-reinit');
    expect(tr.writtenText()).not.toContain('AT+CSQ');
  });

  it('needs-reinit 下新命令直接拒绝、不写串口；close+reopen+replay 后 reset 恢复', async () => {
    const onNeedsReinit = vi.fn();
    const { tr, tm, engine } = setup({ onNeedsReinit });
    const p1 = engine.command('AT+CSQ', { timeoutMs: 50 });
    tm.advance(100);
    await p1;
    expect(onNeedsReinit).toHaveBeenCalledTimes(1);
    expect(onNeedsReinit.mock.calls[0][0]).toMatchObject({ reason: 'command-timeout', cmd: 'AT+CSQ' });

    const writesBefore = tr.writes.length;
    const r = await engine.command('AT+CLIP?');
    expect(r.status).toBe('rejected');
    expect(r.errorCode).toBe('NEEDS-REINIT');
    expect(tr.writes.length).toBe(writesBefore); // 一个字节都没写

    engine.reset();
    expect(engine.state()).toBe('idle');
    const p3 = engine.command('AT+CLIP?');
    expect(tr.writtenText()).toContain('AT+CLIP?');
    tr.push('AT+CLIP?\r\n+CLIP: 1\r\nOK\r\n');
    expect((await p3).status).toBe('ok');
  });

  it('reset 前到达的迟到最终应答不会结算 reset 后的新命令', async () => {
    const { tr, tm, engine } = setup();
    const p1 = engine.command('AT+CSQ', { timeoutMs: 50 });
    tm.advance(100);
    await p1;
    expect(engine.state()).toBe('needs-reinit');
    tr.push('+CSQ: 21,99\r\nOK\r\n'); // 迟到应答：无 active → 丢弃
    engine.reset();
    const p3 = engine.command('AT+CLIP?');
    expect(engine.state()).toBe('cmd-await'); // 没有被迟到 OK 提前结算
    tr.push('AT+CLIP?\r\nOK\r\n');
    expect((await p3).status).toBe('ok');
  });
});

describe('atEngine prompt / CMGS payload', () => {
  it('`>` 进入 prompt 态 → raw payload + 0x1A 写入', async () => {
    const { tr, engine } = setup();
    const payload = new TextEncoder().encode('PDUHEX');
    const p = engine.command('AT+CMGS=12', {
      timeoutMs: 2000,
      payload,
      terminators: ['+CMGS:'],
    });
    tr.push('AT+CMGS=12\r\n> ');
    // prompt 到 → 引擎应写出 payload 与 Ctrl-Z
    const txt = tr.writtenText();
    expect(txt).toContain('PDUHEX');
    expect(txt.charCodeAt(txt.length - 1)).toBe(0x1a);
    tr.push('\r\n+CMGS: 42\r\nOK\r\n');
    const r = await p;
    expect(r.status).toBe('ok');
    // +CMGS MR 是信息行：必须落入 result.lines（smsOutbound.parseCmgsMr 的唯一输入），
    // 且仍是「OK 才结算」——不被中间行提前结算。
    expect(r.lines).toContain('+CMGS: 42');
    expect(r.matchedTerminators).toContain('+CMGS:');
  });

  it('prompt 态禁止插入普通命令：普通命令排队等待，不抢在 payload 前上链', async () => {
    const { tr, engine } = setup();
    const payload = new TextEncoder().encode('PP');
    const pSend = engine.command('AT+CMGS=8', { timeoutMs: 2000, payload });
    const pOther = engine.command('AT+CSQ');
    tr.push('AT+CMGS=8\r\n> ');
    // prompt 期间 AT+CSQ 不得被写到链上
    expect(tr.writtenText()).not.toContain('AT+CSQ');
    tr.push('\r\n+CMGS: 1\r\nOK\r\n');
    await pSend;
    tr.push('AT+CSQ\r\n+CSQ: 20,99\r\nOK\r\n');
    const r = await pOther;
    expect(r.status).toBe('ok');
  });

  it('CMGS 期间 RING：紧急车道立即派发 + ESC(0x1B) 隔离态 + 草稿回调，ESC 最终应答被吞（P0-2）', async () => {
    const tr = fakeTransport();
    const tm = fakeTimer();
    const events: string[] = [];
    let draft: Uint8Array | null = null;
    // 上层在 URC 回调里要能排命令：先建 holder，createAtEngine 返回后回填
    const holder: { engine?: AtEngine } = {};
    let ata: Promise<AtCommandResult> | undefined;
    const engine = createAtEngine({
      transport: tr.transport,
      timer: tm.timer,
      onUrc: (u) => events.push(u.urc),
      onIncomingCall: () => {
        events.push('incoming-call');
        // 上层典型动作：在 URC 回调里排入接听命令
        ata = holder.engine!.command('ATA');
      },
      onDraftAborted: (d) => {
        draft = d;
      },
    });
    holder.engine = engine;
    const payload = new TextEncoder().encode('PDU-DATA');
    const p = engine.command('AT+CMGS=8', { timeoutMs: 5000, payload });
    tr.push('AT+CMGS=8\r\n> ');
    // payload 已写入但未收到 +CMGS（未提交），此刻 RING 进来
    tr.push('RING\r\n+CLIP: "13900000000",129,,,,0\r\n');
    // 紧急车道：来电事件立即到
    expect(events).toContain('incoming-call');
    // 引擎应写 ESC 0x1B 中止 payload
    const bytes = Buffer.concat(tr.writes.map((w) => Buffer.from(w)));
    expect(bytes.includes(0x1b)).toBe(true);
    // 草稿回调保留 payload
    expect(draft && Buffer.from(draft).toString('latin1')).toBe('PDU-DATA');
    // 隔离态：ATA 已排队，但在 ESC 最终应答到达前绝不泵出
    expect(engine.state()).toBe('aborting');
    expect(tr.writtenText()).not.toContain('ATA\r');
    // modem 对 ESC 的最终应答 → 作为被中止 CMGS 的结算被丢弃，绝不落到 ATA
    tr.push('\r\n+CMS ERROR: 302\r\n');
    const r = await p;
    expect(r.status).toBe('aborted');
    // 隔离结束才泵出 ATA
    expect(tr.writtenText()).toContain('ATA\r');
    tr.push('ATA\r\nOK\r\n');
    expect((await ata!).status).toBe('ok');
  });

  it.each(['OK', 'ERROR', '+CME ERROR: 0', '+CMS ERROR: 302'])(
    'ESC 的最终应答 %s 先到（期间无新命令）：一律按 aborted 结算被丢弃，状态回 idle',
    async (finalLine) => {
      const tr = fakeTransport();
      const tm = fakeTimer();
      let draft: Uint8Array | null = null;
      const engine = createAtEngine({
        transport: tr.transport,
        timer: tm.timer,
        onUrc: () => {},
        onIncomingCall: () => {},
        onDraftAborted: (d) => {
          draft = d;
        },
      });
      const payload = new TextEncoder().encode('D');
      const p = engine.command('AT+CMGS=8', { timeoutMs: 5000, payload });
      tr.push('AT+CMGS=8\r\n> ');
      tr.push('RING\r\n');
      expect(engine.state()).toBe('aborting');
      tr.push(finalLine + '\r\n');
      const r = await p;
      expect(r.status).toBe('aborted'); // 最终应答被吞，不改变被中止的结论
      expect(draft && Buffer.from(draft).toString('latin1')).toBe('D');
      expect(engine.state()).toBe('idle');
      const p2 = engine.command('AT+CSQ');
      tr.push('AT+CSQ\r\n+CSQ: 1,2\r\nOK\r\n');
      expect((await p2).status).toBe('ok');
    },
  );

  it('ESC 最终应答永不出现：隔离窗口到期按 aborted 结算并恢复队列（P0-2）', async () => {
    const tr = fakeTransport();
    const tm = fakeTimer();
    const engine = createAtEngine({
      transport: tr.transport,
      timer: tm.timer,
      onUrc: () => {},
      onIncomingCall: () => {},
    });
    const p = engine.command('AT+CMGS=8', { timeoutMs: 5000, payload: new TextEncoder().encode('D') });
    tr.push('AT+CMGS=8\r\n> ');
    tr.push('RING\r\n');
    expect(engine.state()).toBe('aborting');
    tm.advance(AT_ABORT_ISOLATION_TIMEOUT_MS + 1);
    const r = await p;
    expect(r.status).toBe('aborted');
    expect(r.errorCode).toBe('ABORT-ISOLATION-TIMEOUT');
    expect(engine.state()).toBe('idle');
    const p2 = engine.command('AT+CSQ');
    tr.push('AT+CSQ\r\n+CSQ: 1,2\r\nOK\r\n');
    expect((await p2).status).toBe('ok');
  });

  it('已提交（收到 +CMGS 后）再有 RING 不中止、不误报草稿', async () => {
    const tr = fakeTransport();
    const tm = fakeTimer();
    let draftCalled = false;
    const engine = createAtEngine({
      transport: tr.transport,
      timer: tm.timer,
      onUrc: () => {},
      onIncomingCall: () => {},
      onDraftAborted: () => {
        draftCalled = true;
      },
    });
    const payload = new TextEncoder().encode('XX');
    const p = engine.command('AT+CMGS=2', { timeoutMs: 3000, payload });
    tr.push('AT+CMGS=2\r\n> ');
    tr.push('\r\n+CMGS: 9\r\n'); // 已提交
    tr.push('RING\r\n');
    tr.push('OK\r\n');
    const r = await p;
    expect(r.status).toBe('ok');
    expect(draftCalled).toBe(false);
  });
});

describe('atEngine 主动查询的 URC 形态结果行（P2-3）', () => {
  it('AT+CREG? / AT+CEREG? / AT+CLCC 的结果行进命令 lines，不作为 URC 派发', async () => {
    const creg = setup();
    const pCreg = creg.engine.command('AT+CREG?');
    creg.tr.push('AT+CREG?\r\n+CREG: 0,1\r\nOK\r\n');
    const rCreg = await pCreg;
    expect(rCreg.status).toBe('ok');
    expect(rCreg.lines).toEqual(['+CREG: 0,1']);
    expect(creg.urcs).toEqual([]);

    const cereg = setup();
    const pCereg = cereg.engine.command('AT+CEREG?');
    cereg.tr.push('AT+CEREG?\r\n+CEREG: 0,1\r\nOK\r\n');
    const rCereg = await pCereg;
    expect(rCereg.lines).toEqual(['+CEREG: 0,1']);
    expect(cereg.urcs).toEqual([]);

    const clcc = setup();
    const pClcc = clcc.engine.command('AT+CLCC');
    clcc.tr.push('AT+CLCC\r\n+CLCC: 1,0,0,0,0,"13900000000",129\r\nOK\r\n');
    const rClcc = await pClcc;
    expect(rClcc.lines).toEqual(['+CLCC: 1,0,0,0,0,"13900000000",129']);
    expect(clcc.urcs).toEqual([]);
  });

  it('非查询命令在途时，+CREG 仍按 URC 派发、不污染命令 lines', async () => {
    const { tr, urcs, engine } = setup();
    const p = engine.command('AT+CSQ');
    tr.push('AT+CSQ\r\n+CREG: 0,1\r\n+CSQ: 21,99\r\nOK\r\n');
    const r = await p;
    expect(r.lines).toEqual(['+CSQ: 21,99']);
    expect(urcs).toEqual(['CREG']);
  });
});

describe('atEngine 传输错误', () => {
  it('transport onError → 在途命令 io-error 结算并进入 needs-reinit', async () => {
    const { tr, engine } = setup();
    const p = engine.command('AT+CSQ');
    tr.pushError(new Error('port gone'));
    const r = await p;
    expect(r.status).toBe('io-error');
    expect(engine.state()).toBe('needs-reinit');
  });

  it('同步 transport.write 抛错 → 不炸调用方，命令 io-error 结算（P2-10）', async () => {
    const tr = fakeTransport();
    const tm = fakeTimer();
    const engine = createAtEngine({ transport: tr.transport, timer: tm.timer });
    tr.transport.write = () => {
      throw new Error('write boom');
    };
    const p = engine.command('AT+CSQ');
    const r = await p;
    expect(r.status).toBe('io-error');
    expect(r.errorCode).toContain('write boom');
    expect(engine.state()).toBe('needs-reinit');
  });

  it('prompt 后 payload 写抛错也不把异常抛回传输读回调（P2-10）', async () => {
    const tr = fakeTransport();
    const tm = fakeTimer();
    const engine = createAtEngine({ transport: tr.transport, timer: tm.timer });
    const p = engine.command('AT+CMGS=1', { payload: new Uint8Array([0x41]), timeoutMs: 1000 });
    tr.transport.write = () => {
      throw new Error('payload write boom');
    };
    expect(() => tr.push('AT+CMGS=1\r\n> ')).not.toThrow();
    const r = await p;
    expect(r.status).toBe('io-error');
    expect(engine.state()).toBe('needs-reinit');
  });
});
