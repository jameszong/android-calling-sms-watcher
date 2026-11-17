/**
 * A1（telecom 方向补全，2026-11-13 任务）：liveCallTelecom 零 IO 纯函数表驱动单测。
 * 样本源自 Jerry A9 真机取证（Call TC@7 行；号码在 dump 中被掩码、本模块不解析号码），
 * 其余为合成形态。零设备零网络。
 */
import { describe, it, expect } from 'vitest';
import {
  parseTelecomCalls,
  pickTelecomCallForWindow,
  telecomDirectionOf,
  TELECOM_WINDOW_TOLERANCE_MS,
  type TelecomCallEntry,
} from '../src/liveCallTelecom';

const mk = (over: Partial<TelecomCallEntry>): TelecomCallEntry => ({
  id: 1, endTimeMs: null, direction: null, disconnectedCause: null, ...over,
});

/* ==================== parseTelecomCalls ==================== */

describe('parseTelecomCalls：块解析', () => {
  it('Jerry 真机样本（单行、字段正序）：id/endTime/direction/cause 全解出', () => {
    const dump = [
      'Current Calls: 0',
      '',
      'All Calls: 1',
      '  Call TC@7: { endTime: 1794542574399, direction: OUTGOING, DisconnectCause LOCAL }',
      'Telecom settings:',
    ].join('\n');
    expect(parseTelecomCalls(dump)).toEqual([
      { id: 7, endTimeMs: 1794542574399, direction: 'OUTGOING', disconnectedCause: 'LOCAL' },
    ]);
  });

  it('INCOMING + DisconnectCause MISSED（无冒号形态）照解', () => {
    const dump = 'Call TC@3: { endTime: 1794542500000, direction: INCOMING, DisconnectCause MISSED }';
    expect(parseTelecomCalls(dump)).toEqual([
      { id: 3, endTimeMs: 1794542500000, direction: 'INCOMING', disconnectedCause: 'MISSED' },
    ]);
  });

  it('多行块 + 嵌套子块 + 字段乱序：配平截取后字段全解，嵌套内的 cause 不误抢外层？不——外层 cause 在场取外层首个命中', () => {
    const dump = [
      'Call TC@9: {',
      '  CallDevice: PhoneAccountHandle',
      '  Telephony call details: {',
      '    PhoneId: 0',
      '  }',
      '  DisconnectCause: REMOTE',
      '  endTime: 1794542560000',
      '  direction: INCOMING',
      '}',
    ].join('\n');
    expect(parseTelecomCalls(dump)).toEqual([
      { id: 9, endTimeMs: 1794542560000, direction: 'INCOMING', disconnectedCause: 'REMOTE' },
    ]);
  });

  it('CRLF 行尾与 `field=` 等号分隔形态同样解析', () => {
    const dump = ['Call TC@2: {', '  direction=OUTGOING', '  endTime=1794542512345', '}'].join('\r\n');
    expect(parseTelecomCalls(dump)).toEqual([
      { id: 2, endTimeMs: 1794542512345, direction: 'OUTGOING', disconnectedCause: null },
    ]);
  });

  it('多块并存：各出一条，顺序 = dump 顺序', () => {
    const dump = [
      'Call TC@7: { endTime: 1000, direction: OUTGOING, DisconnectCause LOCAL }',
      'Call TC@8: { endTime: 2000, direction: INCOMING, DisconnectCause MISSED }',
    ].join('\n');
    expect(parseTelecomCalls(dump)).toEqual([
      { id: 7, endTimeMs: 1000, direction: 'OUTGOING', disconnectedCause: 'LOCAL' },
      { id: 8, endTimeMs: 2000, direction: 'INCOMING', disconnectedCause: 'MISSED' },
    ]);
  });

  it('脏块容忍：无字段 ⇒ 一条全 null；未闭合花括号（dump 截断）已读字段照解', () => {
    expect(parseTelecomCalls('Call TC@12: { some MIUI junk only }')).toEqual([
      { id: 12, endTimeMs: null, direction: null, disconnectedCause: null },
    ]);
    expect(parseTelecomCalls('Call TC@13: { direction: OUTGOING, endTime: 55')).toEqual([
      { id: 13, endTimeMs: 55, direction: 'OUTGOING', disconnectedCause: null },
    ]);
  });

  it('非方向枚举不表态：UNKNOWN/CONFERENCED ⇒ direction null；endTime 非数字 ⇒ null', () => {
    expect(parseTelecomCalls('Call TC@1: { direction: UNKNOWN, endTime: unknown }')).toEqual([
      { id: 1, endTimeMs: null, direction: null, disconnectedCause: null },
    ]);
    expect(parseTelecomCalls('Call TC@1: { direction: CONFERENCED }')[0].direction).toBeNull();
  });

  it('花括号闭合后的外溢文本不误进本块（配平截断），无标记段落绝不产条目', () => {
    const dump = [
      'Call TC@7: { endTime: 100, direction: OUTGOING }',
      '  direction: INCOMING   ← 后段脏文本，无 Call TC@ 标记',
      '  DisconnectCause: MISSED',
    ].join('\n');
    expect(parseTelecomCalls(dump)).toEqual([
      { id: 7, endTimeMs: 100, direction: 'OUTGOING', disconnectedCause: null },
    ]);
  });

  it('小写 direction 值归一大写枚举（容忍 ROM 变体写法）', () => {
    expect(parseTelecomCalls('Call TC@4: { direction: outgoing, DisconnectCause missed }')[0]).toEqual(
      { id: 4, endTimeMs: null, direction: 'OUTGOING', disconnectedCause: 'missed' },
    );
  });

  it('无标记/脏输入（null/非串/空串/纯文本）⇒ 空数组，永不抛', () => {
    expect(parseTelecomCalls(null)).toEqual([]);
    expect(parseTelecomCalls(undefined)).toEqual([]);
    expect(parseTelecomCalls('')).toEqual([]);
    expect(parseTelecomCalls('Calls: 0\nTelecom settings: foo')).toEqual([]);
  });
});

/* ==================== pickTelecomCallForWindow ==================== */

describe('pickTelecomCallForWindow：窗口内取最接近 endMs 的一条', () => {
  it('真实兜底场景：endTime 在 [startMs−tol, endMs+tol] 内命中；窗口外（过早/过晚）⇒ null', () => {
    const calls = parseTelecomCalls(
      'Call TC@7: { endTime: 1794542574399, direction: OUTGOING, DisconnectCause LOCAL }',
    );
    const startMs = 1794542555000; // 通话约 19s 前开始
    const endMs = 1794542574500; // 收尾墙钟（与真机 28174 场景同形）
    expect(pickTelecomCallForWindow(calls, startMs, endMs)).toBe(calls[0]);
    // 过早：早于 startMs − 5000 ⇒ 拒
    expect(pickTelecomCallForWindow(calls, 1794542580000, 1794542585000)).toBeNull();
    // 过晚：晚于 endMs + 5000 ⇒ 拒
    expect(pickTelecomCallForWindow(calls, 1794542500000, 1794542560000)).toBeNull();
  });

  it('多候选取最接近 endMs；同距取先出现者（确定性）', () => {
    const a = mk({ id: 1, endTimeMs: 90_000 });
    const b = mk({ id: 2, endTimeMs: 108_000 });
    const c = mk({ id: 3, endTimeMs: 105_000 }); // 与 endMs=100000 距 5000，同 a 距? a 距 10000 ⇒ c 胜
    expect(pickTelecomCallForWindow([a, b, c], 80_000, 100_000)).toBe(c);
    const tie1 = mk({ id: 4, endTimeMs: 95_000 });
    const tie2 = mk({ id: 5, endTimeMs: 105_000 });
    expect(pickTelecomCallForWindow([tie1, tie2], 80_000, 100_000)).toBe(tie1); // 同距 ⇒ 先者
  });

  it('边界含端点（startMs−tol / endMs+tol 恰在界上照选）', () => {
    const lo = mk({ id: 1, endTimeMs: 95_000 }); // 100000 − 5000
    const hi = mk({ id: 2, endTimeMs: 105_000 }); // 100000 + 5000
    expect(pickTelecomCallForWindow([lo], 100_000, 100_000)).toBe(lo);
    expect(pickTelecomCallForWindow([hi], 100_000, 100_000)).toBe(hi);
  });

  it('endTime 缺失/脏数值/非对象条目一律忽略；全被忽略 ⇒ null', () => {
    const dirty = [mk({ id: 1, endTimeMs: null }), mk({ id: 2, endTimeMs: NaN }), null, 'junk' as any];
    expect(pickTelecomCallForWindow(dirty as any, 0, 1000)).toBeNull();
  });

  it('自定义容差生效；脏容差（NaN/负）回退默认 5000ms（唯一出处常量）', () => {
    const call = mk({ id: 1, endTimeMs: 90_000 });
    expect(pickTelecomCallForWindow([call], 100_000, 100_000, 20_000)).toBe(call);
    expect(pickTelecomCallForWindow([call], 100_000, 100_000, 5_000)).toBeNull();
    expect(pickTelecomCallForWindow([call], 100_000, 100_000, NaN)).toBeNull(); // 回退 5000 ⇒ 10000 距仍窗外
    expect(pickTelecomCallForWindow([call], 100_000, 100_000, -1)).toBeNull();
    expect(TELECOM_WINDOW_TOLERANCE_MS).toBe(5000);
  });

  it('空/非数组/脏窗口参数 ⇒ null，永不抛', () => {
    expect(pickTelecomCallForWindow([], 0, 1)).toBeNull();
    expect(pickTelecomCallForWindow(null, 0, 1)).toBeNull();
    expect(pickTelecomCallForWindow(undefined, 0, 1)).toBeNull();
    expect(pickTelecomCallForWindow([mk({ endTimeMs: 5 })], NaN, 1)).toBeNull();
    expect(pickTelecomCallForWindow([mk({ endTimeMs: 5 })], 0, Infinity)).toBeNull();
  });
});

/* ==================== telecomDirectionOf ==================== */

describe('telecomDirectionOf：映射（优先级 未接 > 呼入/呼出）', () => {
  const cases: Array<[TelecomCallEntry | null | undefined, '未接' | '呼入' | '呼出' | null]> = [
    [mk({ direction: 'OUTGOING', disconnectedCause: 'LOCAL' }), '呼出'],
    [mk({ direction: 'OUTGOING', disconnectedCause: 'REMOTE' }), '呼出'],
    // 未接只对 INCOMING 成立：OUTGOING+MISSED（对抗形态）仍呼出（呼出未接通记呼出，与本地口径同源）
    [mk({ direction: 'OUTGOING', disconnectedCause: 'MISSED' }), '呼出'],
    [mk({ direction: 'INCOMING', disconnectedCause: 'MISSED' }), '未接'],
    [mk({ direction: 'INCOMING', disconnectedCause: 'DISCONNECT_CAUSE_MISSED' }), '未接'],
    [mk({ direction: 'INCOMING', disconnectedCause: 'missed' }), '未接'], // 大小写不敏感
    [mk({ direction: 'INCOMING', disconnectedCause: 'LOCAL' }), '呼入'],
    [mk({ direction: 'INCOMING', disconnectedCause: null }), '呼入'],
    [mk({ direction: null, disconnectedCause: 'MISSED' }), null], // 无方向证据不表态
    [mk({ direction: null, disconnectedCause: null }), null],
    [null, null],
    [undefined, null],
  ];
  for (const [call, want] of cases) {
    it(`${JSON.stringify(call ?? 'null')} ⇒ ${want ?? 'null（不表态）'}`, () => {
      expect(telecomDirectionOf(call)).toBe(want);
    });
  }
});
