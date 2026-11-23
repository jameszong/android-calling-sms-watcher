/**
 * atLines 单测：原始 chunk → 完整行 + `>` prompt + URC 分类 + CLCC 解析。
 *
 * 契约（任务书 S1-1）：
 *  - 任意 string/byte 切块都必须无损拼行；CR/LF/CRLF 归一；
 *  - `>` 数据录入提示符**没有行尾**也必须单独成 token，且不得吞掉后续字节；
 *  - URC（RING/+CLIP/+CMTI/+CDS/NO CARRIER/BUSY/NO ANSWER/+CREG/+CEREG/+CLCC）
 *    分类成事件，绝不是命令终结符；
 *  - +CLCC 解析为类型化记录，仅保留 mode=0 的语音行；RUNBOOK 幽灵行
 *    `+CLCC: 1,1,0,1,0,"",128` 是强制测试向量。
 */
import { describe, it, expect } from 'vitest';
import { createAtLineParser, voiceClccRows } from '../../src/ec20/atLines.js';
import type { AtEvent, ClccRecord } from '../../src/ec20/atLines.js';

/** 把若干 chunk 喂进解析器，收集全部事件 */
function feedAll(chunks: Array<string | Uint8Array>): AtEvent[] {
  const out: AtEvent[] = [];
  const p = createAtLineParser((e) => out.push(e));
  for (const c of chunks) p.feed(c);
  return out;
}

function lines(evts: AtEvent[]): string[] {
  return evts.filter((e): e is Extract<AtEvent, { kind: 'line' }> => e.kind === 'line').map((e) => e.text);
}

function urcs(evts: AtEvent[]): Array<Extract<AtEvent, { kind: 'urc' }>> {
  return evts.filter((e): e is Extract<AtEvent, { kind: 'urc' }> => e.kind === 'urc');
}

describe('atLines 行切分', () => {
  it('CRLF 切行', () => {
    const evts = feedAll(['AT+CSQ\r\n', '+CSQ: 21,99\r\nOK\r\n']);
    expect(lines(evts)).toEqual(['AT+CSQ', '+CSQ: 21,99', 'OK']);
  });

  it('裸 LF 与裸 CR 同样切行（归一）', () => {
    const evts = feedAll(['A\nB\rC\r\nD']);
    const p = feedAll(['\n']); // flush
    void p;
    expect(lines(evts)).toEqual(['A', 'B', 'C']);
    // 'D' 还在缓冲里，feed EOL 后出来
    const evts2 = feedAll(['A\nB\rC\r\nD\n']);
    expect(lines(evts2)).toEqual(['A', 'B', 'C', 'D']);
  });

  it('字节切块跨行/跨 chunk 不丢', () => {
    const b = new TextEncoder().encode('AT\r\nOK\r\nRING\r\n');
    const evts = feedAll([b.subarray(0, 3), b.subarray(3, 9), b.subarray(9)]);
    expect(lines(evts)).toEqual(['AT', 'OK', 'RING']);
    expect(urcs(evts).map((u) => u.urc)).toContain('RING');
  });

  it('空行不产生 line 事件', () => {
    const evts = feedAll(['\r\n\r\nOK\r\n\r\n']);
    expect(lines(evts)).toEqual(['OK']);
  });
});

describe('atLines `>` prompt', () => {
  it('`>` 无行尾也单独成 token', () => {
    const evts = feedAll(['AT+CMGS=12\r', '\r\n', '> ']);
    const kinds = evts.map((e) => e.kind);
    expect(kinds).toContain('prompt');
    // prompt 事件是独立 token，不是 line
    const prompt = evts.find((e) => e.kind === 'prompt');
    expect(prompt).toBeTruthy();
  });

  it('`>` 不得吞掉后续行（prompt 后再来数据仍正常切行）', () => {
    const evts = feedAll(['> ', 'payload-bytes\x1A', '\r\nOK\r\n']);
    expect(evts.some((e) => e.kind === 'prompt')).toBe(true);
    // prompt 之后的 raw payload 与 OK 仍按规则产出
    const ls = lines(evts);
    expect(ls).toContain('OK');
  });

  it('`>` 出现在 chunk 末尾、下一 chunk 是 payload 也不丢', () => {
    const evts = feedAll(['AT+CMGS=5\r\n>', '\x01\x02\x03\x1A\r\n+CMGS: 3\r\nOK\r\n']);
    expect(evts.some((e) => e.kind === 'prompt')).toBe(true);
    expect(lines(evts)).toContain('+CMGS: 3');
    expect(lines(evts)).toContain('OK');
  });
});

describe('atLines URC 分类', () => {
  const cases: Array<[string, string]> = [
    ['RING', 'RING'],
    ['+CLIP: "13900000000",129,,,,0', 'CLIP'],
    ['+CMTI: "ME",3', 'CMTI'],
    ['+CDS: 25', 'CDS'],
    ['NO CARRIER', 'NO_CARRIER'],
    ['BUSY', 'BUSY'],
    ['NO ANSWER', 'NO_ANSWER'],
    ['+CREG: 1,1', 'CREG'],
    ['+CEREG: 1,5', 'CEREG'],
    ['+CLCC: 1,0,0,0,0,"139",129', 'CLCC'],
  ];
  for (const [raw, want] of cases) {
    it(`${raw} → ${want}`, () => {
      const evts = feedAll([raw + '\r\n']);
      const u = urcs(evts);
      expect(u.length).toBe(1);
      expect(u[0].urc).toBe(want);
      // URC 同时也以 line 事件出现（供诊断/日志），但 kind=urc 的才带分类
      expect(lines(evts)).toContain(raw);
    });
  }

  it('URC 插在命令回显与 OK 之间不算终结', () => {
    const evts = feedAll(['AT+CSQ\r\n', 'RING\r\n', '+CSQ: 21,99\r\n', 'OK\r\n']);
    // RING 是 urc 事件，OK 仍是普通行——终结判定归 atEngine，这里只要分类正确
    expect(urcs(evts).map((u) => u.urc)).toEqual(['RING']);
    expect(lines(evts)).toEqual(['AT+CSQ', 'RING', '+CSQ: 21,99', 'OK']);
  });

  it('普通信息行不误判为 URC', () => {
    const evts = feedAll(['+CSQ: 21,99\r\nOK\r\n']);
    expect(urcs(evts)).toEqual([]);
  });

  it('+CLIP 参数被解析成结构化字段', () => {
    const evts = feedAll(['+CLIP: "13900000000",129,,,,0\r\n']);
    const u = urcs(evts)[0];
    expect(u.urc).toBe('CLIP');
    expect(u.fields?.number).toBe('13900000000');
  });
});

describe('atLines +CLCC 解析', () => {
  it('普通活动语音行 → mode=0 保留', () => {
    const evts = feedAll(['+CLCC: 1,0,0,0,0,"13900000000",129\r\n']);
    const u = urcs(evts)[0];
    expect(u.urc).toBe('CLCC');
    const rec = u.clcc as ClccRecord;
    expect(rec).toMatchObject({ idx: 1, dir: 0, mode: 0, number: '13900000000' });
  });

  it('RUNBOOK 幽灵行 +CLCC: 1,1,0,1,0,"",128 → 保留但标记为 ghost 语义行', () => {
    // mode 字段（第 4 个位置参数，0 基下标 3）=1 表示非语音。任务书要求
    // 「discard rows whose mode is not 0; retain only mode 0 voice rows」——
    // 但幽灵行要作为测试向量被显式识别，因此解析层产出 record 并给出
    // voice=false，丢弃决策由消费方按 record.mode!==0 做。
    const evts = feedAll(['+CLCC: 1,1,0,1,0,"",128\r\n']);
    const u = urcs(evts)[0];
    expect(u.urc).toBe('CLCC');
    const rec = u.clcc as ClccRecord;
    expect(rec.mode).toBe(1);
    expect(rec.voice).toBe(false);
  });

  it('stat 0..5 如实映射，不虚构 active 态', () => {
    const want: Array<[number, string]> = [
      [0, 'active'],
      [1, 'held'],
      [2, 'dialing'],
      [3, 'alerting'],
      [4, 'incoming'],
      [5, 'waiting'],
    ];
    for (const [stat, name] of want) {
      const evts = feedAll([`+CLCC: 1,0,${stat},0,0,"139",129\r\n`]);
      const rec = urcs(evts)[0].clcc as ClccRecord;
      expect(rec.stat).toBe(stat);
      expect(rec.statName).toBe(name);
    }
  });

  it('mode≠0 的数据/传真行 voice=false', () => {
    const evts = feedAll(['+CLCC: 2,0,0,2,0,"100",129\r\n']);
    const rec = urcs(evts)[0].clcc as ClccRecord;
    expect(rec.mode).toBe(2);
    expect(rec.voice).toBe(false);
  });

  it('畸形 +CLCC 行不致解析器崩溃', () => {
    const evts = feedAll(['+CLCC: garbage\r\n']);
    const u = urcs(evts)[0];
    expect(u.urc).toBe('CLCC');
    expect(u.clcc).toBeNull();
  });

  it('voiceClccRows：丢弃 mode≠0 行（RUNBOOK 幽灵行），只留语音行', () => {
    const evts = feedAll([
      '+CLCC: 1,1,0,1,0,"",128\r\n', // RUNBOOK 幽灵行：mode=1
      '+CLCC: 2,0,0,0,0,"139",129\r\n', // 真实语音行：mode=0
    ]);
    const recs = urcs(evts)
      .map((u) => u.clcc)
      .filter((x): x is ClccRecord => x !== null && x !== undefined);
    expect(recs).toHaveLength(2);
    const voice = voiceClccRows(recs);
    expect(voice).toHaveLength(1);
    expect(voice[0]).toMatchObject({ idx: 2, mode: 0, voice: true });
  });
});
