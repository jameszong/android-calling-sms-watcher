/**
 * smsPdu 单测：node-pdu 窄封装。
 *
 * 契约（任务书 S1-3）：GSM7 / UCS2 中文 / 多段 UDH 重组 / SCTS 时区→ISO /
 * 畸形输入 typed failure；多段乱序、重复、缺段行为可测；外发必须显式 outboxId。
 */
import { describe, it, expect } from 'vitest';
import { parse } from 'node-pdu';
import {
  decodeSmsPdu,
  SmsPduDecodeError,
  createMultipartAssembler,
  buildSubmitPdu,
  submitPduTpduLength,
} from '../../src/ec20/smsPdu.js';

// —— 夹具：均由 node-pdu 本仓版本生成（scratch 探针，生成脚本见 git 历史）——
// 注意：`new Deliver('8613900000000', ...)` 的地址字段**只编码了 11 位本地号码
// 13900000000**（node-pdu 的 Address 自动类型探测会吃掉前两位，出网真机应传 '+86…'）。
// 解码器的契约是「不虚构国家码」——编码里是什么就解什么。
// "+8613900000000" GSM7 "Hello" SCTS 2026-11-23 10:30 UTC, tz=+8
const GSM7_PDU = '00000B913109000000F000006211328103002305C8329BFD06';
// "你好，开庭时间" UCS2
const UCS2_PDU = '00000B913109000000F00008621132810300230E4F60597DFF0C5F005EAD65F695F4';
// 200×"A" 两段 GSM7，ref=0xF0A8
const MP = [
  '00400B913109000000F00000621132810300238D060804F0A80201C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C160301804',
  '00400B913109000000F00000621132810300234B060804F0A80202C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16030180C0683C16010',
];
// 80×"中" 两段 UCS2
const MPU = [
  '00400B913109000000F000086211328103002385060804933A02014E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D',
  '00400B913109000000F000086211328103002329060804933A02024E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D4E2D',
];
// 短号 "1069"，SCTS tz=-1（负时区）
const TZ_NEG = '00000481019600006211329003004804D0B4FB0C';
// UCS2 "小知还在成长中。。" + 两个尾部 NUL。真机电信 10000 自动回复实测带这种
// 用户数据区 NUL 填充（2026-11-25 E2E）：解码后不得把填充当正文。
const UCS2_TRAILING_NUL = '00000D91683109000000F0000862215001600223165C0F77E58FD857286210957F4E2D3002300200000000';

/**
 * 把 PDU 的 SCTS 字段换成给定 7 字节 hex（14 个 hex 字符）。
 * 本文件夹具的头部固定为 `SMSC(1) + SFO(1) + OA 长度/类型/6 字节 + PID + DCS` = 24 个 hex 字符，
 * 之后紧接 SCTS。用于构造「同 ref 但不同 SCTS」的恶意/现实夹具（P0-1）。
 */
function withScts(pdu: string, sctsHex: string): string {
  expect(sctsHex).toHaveLength(14);
  return pdu.slice(0, 24) + sctsHex + pdu.slice(38);
}

/** 本地 18:30+08:00 = 10:30Z */
const SCTS_1030 = '62113281030023';
/** 本地 18:35+08:00 = 10:35Z */
const SCTS_1035 = '62113281530023';
/** 本地 20:30+08:00 = 12:30Z */
const SCTS_1230 = '62113202030023';

describe('decodeSmsPdu 单段', () => {
  it('GSM7 解码：发件人/正文/SCTS ISO', () => {
    const m = decodeSmsPdu(GSM7_PDU);
    // 夹具地址字段编码的就是 11 位本地号码；解码器不得擅自补国家码
    expect(m.from).toBe('13900000000');
    expect(m.text).toBe('Hello');
    expect(m.sentAtIso).toBe('2026-11-23T10:30:00.000Z');
    // 单段没有 concat 元数据
    expect(m.concat).toBeNull();
  });

  it('UCS2 中文解码', () => {
    const m = decodeSmsPdu(UCS2_PDU);
    expect(m.from).toBe('13900000000');
    expect(m.text).toBe('你好，开庭时间');
    expect(m.encoding).toBe('ucs2');
  });

  it('UCS2 尾部 NUL 填充不进入正文（真机电信 10000 回复形态）', () => {
    const m = decodeSmsPdu(UCS2_TRAILING_NUL);
    expect(m.text).toBe('小知还在成长中。。');
    expect(m.text.includes('\u0000')).toBe(false);
    expect(m.encoding).toBe('ucs2');
  });

  it('SCTS 负时区也折算成 UTC ISO', () => {
    const m = decodeSmsPdu(TZ_NEG);
    expect(m.from).toBe('1069');
    expect(m.text).toBe('Ping');
    expect(m.sentAtIso).toBe('2026-11-23T10:30:00.000Z');
  });

  it('畸形输入 → typed failure（不抛出裸 Error）', () => {
    expect(() => decodeSmsPdu('ZZZZ')).toThrow(SmsPduDecodeError);
    expect(() => decodeSmsPdu('')).toThrow(SmsPduDecodeError);
    expect(() => decodeSmsPdu('00')).toThrow(SmsPduDecodeError);
    try {
      decodeSmsPdu('ZZZZ');
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(SmsPduDecodeError);
      expect((e as SmsPduDecodeError).code).toBe('malformed');
    }
  });

  it('奇数长度/含非 hex 字符 → malformed', () => {
    expect(() => decodeSmsPdu('ABC')).toThrow(SmsPduDecodeError);
    expect(() => decodeSmsPdu('0011GG')).toThrow(SmsPduDecodeError);
  });
});

describe('multipart 重组', () => {
  it('顺序到达 → 拼出完整文本', () => {
    const asm = createMultipartAssembler();
    const r1 = asm.push(decodeSmsPdu(MP[0]));
    expect(r1).toBeNull(); // 未到齐
    const r2 = asm.push(decodeSmsPdu(MP[1]));
    expect(r2).not.toBeNull();
    expect(r2!.text).toBe('A'.repeat(200));
    expect(r2!.from).toBe('13900000000');
  });

  it('分片序号越界（seq>total）→ malformed typed failure', () => {
    // 把 UDH 的 seq 字节 01 改成 03（total 仍是 02）
    const badSeq = MP[0].replace('0804F0A80201', '0804F0A80203');
    expect(() => decodeSmsPdu(badSeq)).toThrow(SmsPduDecodeError);
  });

  it('分片总数非法（total=0）→ malformed typed failure', () => {
    const badTotal = MP[0].replace('0804F0A80201', '0804F0A80001');
    expect(() => decodeSmsPdu(badTotal)).toThrow(SmsPduDecodeError);
  });

  it('乱序到达同样重组', () => {
    const asm = createMultipartAssembler();
    expect(asm.push(decodeSmsPdu(MP[1]))).toBeNull();
    const r = asm.push(decodeSmsPdu(MP[0]));
    expect(r!.text).toBe('A'.repeat(200));
  });

  it('重复段被幂等吸收，不产生两条消息', () => {
    const asm = createMultipartAssembler();
    asm.push(decodeSmsPdu(MP[0]));
    expect(asm.push(decodeSmsPdu(MP[0]))).toBeNull(); // 重复
    const r = asm.push(decodeSmsPdu(MP[1]));
    expect(r!.text).toBe('A'.repeat(200));
    expect(asm.push(decodeSmsPdu(MP[1]))).toBeNull(); // 已完成后再来 → null
  });

  it('缺段：只来一段永不 complete', () => {
    const asm = createMultipartAssembler();
    expect(asm.push(decodeSmsPdu(MP[0]))).toBeNull();
    expect(asm.pendingCount()).toBe(1);
  });

  it('拼齐后网络重投整组：不二次产出，也不留 pending 幽灵组', () => {
    const asm = createMultipartAssembler();
    asm.push(decodeSmsPdu(MP[0]));
    expect(asm.push(decodeSmsPdu(MP[1]))!.text).toBe('A'.repeat(200));
    expect(asm.pendingCount()).toBe(0);
    // 同一组两片再各来一次（短信网关重投）
    expect(asm.push(decodeSmsPdu(MP[0]))).toBeNull();
    expect(asm.push(decodeSmsPdu(MP[1]))).toBeNull();
    expect(asm.pendingCount()).toBe(0);
  });

  it('UCS2 多段中文重组', () => {
    const asm = createMultipartAssembler();
    asm.push(decodeSmsPdu(MPU[1]));
    const r = asm.push(decodeSmsPdu(MPU[0]));
    expect(r!.text).toBe('中'.repeat(80));
  });

  it('不同 ref/发件人的段互不混淆', () => {
    const asm = createMultipartAssembler();
    const a1 = decodeSmsPdu(MP[0]); // ref 0xF0A8 from 8613900000000
    const b1 = decodeSmsPdu(MPU[0]); // ref 0x933A from 8613900000000（同号不同 ref）
    asm.push(a1);
    asm.push(b1);
    const rA = asm.push(decodeSmsPdu(MP[1]));
    expect(rA!.text).toBe('A'.repeat(200));
    const rB = asm.push(decodeSmsPdu(MPU[1]));
    expect(rB!.text).toBe('中'.repeat(80));
  });

  it('同 ref 不同 SCTS 的消息绝不合并（P0-1）', () => {
    const asm = createMultipartAssembler();
    const a1 = decodeSmsPdu(MP[0]); // 10:30 seq1
    const b2 = decodeSmsPdu(withScts(MP[1], SCTS_1035)); // 10:35 seq2，同 ref/from
    expect(asm.push(a1)).toBeNull();
    // 关键：不得与 10:30 的 seq1 拼成一条（旧实现会直接产出污染文本）
    expect(asm.push(b2)).toBeNull();
    expect(asm.pendingCount()).toBe(2);
    // 10:30 的消息自己拼齐，SCTS 不得被另一条覆盖
    const done = asm.push(decodeSmsPdu(MP[1]));
    expect(done!.text).toBe('A'.repeat(200));
    expect(done!.sentAtIso).toBe('2026-11-23T10:30:00.000Z');
    expect(asm.pendingCount()).toBe(1); // 10:35 组仍未到齐
    const b1 = decodeSmsPdu(withScts(MP[0], SCTS_1035));
    const doneB = asm.push(b1);
    expect(doneB!.text).toBe('A'.repeat(200));
    expect(doneB!.sentAtIso).toBe('2026-11-23T10:35:00.000Z');
    expect(asm.pendingCount()).toBe(0);
  });

  it('缺段过期：prune(beforeIso) 丢弃超时未完组，残片不得永驻（P0-1）', () => {
    const asm = createMultipartAssembler();
    asm.push(decodeSmsPdu(MP[0])); // 10:30 缺段
    expect(asm.pendingCount()).toBe(1);
    expect(asm.prune('2026-11-23T11:00:00.000Z')).toBe(1);
    expect(asm.pendingCount()).toBe(0);
    // 残片再来只能重新起组，不会与后来的新组拼接
    expect(asm.push(decodeSmsPdu(MP[1]))).toBeNull();
    expect(asm.pendingCount()).toBe(1);
  });

  it('缺段过期：dropExpired(now, ttl) 按 TTL 清理并校验入参（P0-1）', () => {
    const asm = createMultipartAssembler();
    asm.push(decodeSmsPdu(MP[0])); // 10:30
    // 未到 TTL：保留
    expect(asm.dropExpired(Date.parse('2026-11-23T11:29:59.000Z'))).toBe(0);
    expect(asm.pendingCount()).toBe(1);
    // 超过 TTL：丢弃
    expect(asm.dropExpired(Date.parse('2026-11-23T11:40:00.000Z'))).toBe(1);
    expect(asm.pendingCount()).toBe(0);
    // 非法入参 fail-loud，不静默按 0 处理
    expect(() => asm.prune('not-a-date')).toThrow();
    expect(() => asm.dropExpired(Number.NaN)).toThrow();
  });

  it('生命周期自动清理：新消息入站时顺手清掉超 TTL 的残组（P0-1）', () => {
    const asm = createMultipartAssembler();
    asm.push(decodeSmsPdu(MP[0])); // 10:30 缺段
    expect(asm.pendingCount()).toBe(1);
    // 12:30 的另一条短信入站 → 10:30 残组超 TTL，不得继续占坑
    const late = decodeSmsPdu(withScts(GSM7_PDU, SCTS_1230));
    expect(late.sentAtIso).toBe('2026-11-23T12:30:00.000Z');
    expect(asm.push(late)!.text).toBe('Hello');
    expect(asm.pendingCount()).toBe(0);
  });

  it('重投：完成墓碑带 SCTS，旧组重投被吸收、同 ref 新消息不被吞（P0-1）', () => {
    const asm = createMultipartAssembler();
    asm.push(decodeSmsPdu(MP[0]));
    expect(asm.push(decodeSmsPdu(MP[1]))!.text).toBe('A'.repeat(200));
    // 旧组整组重投 → 墓碑命中，不二次产出
    expect(asm.push(decodeSmsPdu(MP[0]))).toBeNull();
    expect(asm.push(decodeSmsPdu(MP[1]))).toBeNull();
    expect(asm.pendingCount()).toBe(0);
    // 同 ref 不同 SCTS 的新消息照常重组，不被墓碑吞掉
    expect(asm.push(decodeSmsPdu(withScts(MP[0], SCTS_1035)))).toBeNull();
    const fresh = asm.push(decodeSmsPdu(withScts(MP[1], SCTS_1035)));
    expect(fresh!.text).toBe('A'.repeat(200));
    expect(fresh!.sentAtIso).toBe('2026-11-23T10:35:00.000Z');
  });
});

describe('buildSubmitPdu 外发', () => {
  /** 建 PDU 后解回 SUBMIT 的地址数字（验证没被 node-pdu 的自动类型探测吃掉） */
  function submitAddressDigits(to: string): string {
    const r = buildSubmitPdu({ to, text: 'x', outboxId: 'ob' });
    expect(r.pdu).toBeTruthy();
    return parse(r.pdu!).address.phone ?? '';
  }

  it('必须显式 outboxId；缺省直接抛', () => {
    expect(() => buildSubmitPdu({ to: '10086', text: 'hi' } as never)).toThrow();
  });

  it('产出的 PDU 可被自己解回（round-trip）', () => {
    const { pdu } = buildSubmitPdu({ to: '8613900000000', text: '测试ABC', outboxId: 'ob-1' });
    expect(typeof pdu).toBe('string');
    expect(/^[0-9A-F]+$/.test(pdu!)).toBe(true);
    // submit PDU 也能被 parse 解成 Submit，地址数字必须原样保留
    expect(parse(pdu!).address.phone).toBe('8613900000000');
  });

  it('外发地址数字不被 node-pdu 类型探测吞掉（+86 / 无加号 / 00 前缀 / 短号）', () => {
    // node-pdu Address.detectScaType 的 /00\d+$/ 未锚定：'8613900000000' 会被
    // substring(2) 成 '13900000000'，'10086' 会变 '086'。适配层必须前置 '+' 规避。
    expect(submitAddressDigits('+8613900000000')).toBe('8613900000000');
    expect(submitAddressDigits('8613900000000')).toBe('8613900000000');
    expect(submitAddressDigits('008613900000000')).toBe('8613900000000');
    expect(submitAddressDigits('10086')).toBe('10086');
    expect(submitAddressDigits('13900000000')).toBe('13900000000');
  });

  it('国际号用 TON international；纯数字号用 TON unknown（不让 SMSC 误解国家码）', () => {
    const intl = parse(buildSubmitPdu({ to: '+8613900000000', text: 'x', outboxId: 'a' }).pdu!);
    expect(intl.address.type.type).toBe(1); // TYPE_INTERNATIONAL
    const national = parse(buildSubmitPdu({ to: '13900000000', text: 'x', outboxId: 'b' }).pdu!);
    expect(national.address.type.type).toBe(0); // TYPE_UNKNOWN
  });

  it('非法号码被拒绝（不回落到猜数字）', () => {
    expect(() => buildSubmitPdu({ to: '', text: 'x', outboxId: 'o' })).toThrow();
    expect(() => buildSubmitPdu({ to: 'abc', text: 'x', outboxId: 'o' })).toThrow();
    expect(() => buildSubmitPdu({ to: '1+8613', text: 'x', outboxId: 'o' })).toThrow();
  });

  it('outboxId 原样回传，不从 SCTS 推导幂等键', () => {
    const r = buildSubmitPdu({ to: '10086', text: 'x', outboxId: 'k-42' });
    expect(r.outboxId).toBe('k-42');
  });

  it('长短信外发返回多段 PDU 列表', () => {
    const r = buildSubmitPdu({ to: '10086', text: 'A'.repeat(200), outboxId: 'm-1' });
    expect(r.pdus!.length).toBeGreaterThan(1);
  });
});

/* ============================== P1-S2b：外发编码与 CMGS 长度 ============================== */

describe('buildSubmitPdu 编码口径（P1-S2b）', () => {
  it('GSM7 文本编码 gsm7；含中文编码 ucs2（outbox.encoding 的单一出处）', () => {
    expect(buildSubmitPdu({ to: '10086', text: 'ABC 123', outboxId: 'e1' }).encoding).toBe('gsm7');
    expect(buildSubmitPdu({ to: '10086', text: '你好，开庭时间', outboxId: 'e2' }).encoding).toBe('ucs2');
  });

  it('多段仍返回单一编码口径与完整 PDU 列表', () => {
    const gsm = buildSubmitPdu({ to: '10086', text: 'A'.repeat(200), outboxId: 'e3' });
    expect(gsm.encoding).toBe('gsm7');
    expect(gsm.pdus!.length).toBeGreaterThan(1);
    const ucs2 = buildSubmitPdu({ to: '10086', text: '中'.repeat(80), outboxId: 'e4' });
    expect(ucs2.encoding).toBe('ucs2');
    expect(ucs2.pdus!.length).toBeGreaterThan(1);
  });
});

describe('submitPduTpduLength（AT+CMGS=<len> 的 TPDU 八位组数）', () => {
  it('排除 SMSC 地址字段：单段 20 八位组 → 19；两段 → 138/80', () => {
    const single = buildSubmitPdu({ to: '+8613900000000', text: 'Hello', outboxId: 'l1' }).pdu!;
    expect(single.length / 2).toBe(20);
    expect(submitPduTpduLength(single)).toBe(19);

    const multi = buildSubmitPdu({ to: '+8613900000000', text: 'A'.repeat(200), outboxId: 'l2' }).pdus!;
    expect(multi.map((p) => p.length / 2)).toEqual([139, 81]);
    expect(multi.map(submitPduTpduLength)).toEqual([138, 80]);
  });

  it('SMSC 地址非空时同样按首字节长度扣除（不把 SMSC 计入 TPDU）', () => {
    const multi = buildSubmitPdu({ to: '+8613900000000', text: 'A'.repeat(200), outboxId: 'l3' }).pdus!;
    // 用 8 字节 SMSC 字段（len=07 + 7 octets）替换默认 '00'
    const withSmsc = '0791' + '2'.repeat(12) + multi[0].slice(2);
    expect(withSmsc.length / 2).toBe(multi[0].length / 2 + 7);
    expect(submitPduTpduLength(withSmsc)).toBe(138);
  });

  it('畸形 PDU fail-loud（空/奇数长度/非 hex/无 TPDU）', () => {
    for (const bad of ['', '0', 'ABC', 'ZZ', '00', '0000']) {
      expect(() => submitPduTpduLength(bad)).toThrow(SmsPduDecodeError);
    }
  });
});
