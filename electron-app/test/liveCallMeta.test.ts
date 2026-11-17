/**
 * L-B（实时通话兜底）：liveCallMeta 纯函数表驱动单测（合成 dump，零设备零网络）。
 *
 * 2026-11-13 任务书 §4 任务 2（呼出修复）：state 合法域从 0..2 扩到 AOSP 全枚举
 * 0..8；方向证据旗标 ringing/offhook/dialing 由 state 值语义派生，新增表行覆盖
 * 3/4/5/6/7/8 与脏值。
 */
import { describe, it, expect } from 'vitest';
import { parseLiveCallMeta, formatLiveCallDurationHms } from '../src/liveCallMeta';

describe('parseLiveCallMeta', () => {
  it.each([
    {
      name: 'idle：双卡全 0',
      dump: 'Phone Id=0\n  mCallState=0\n  mCallIncomingNumber=\nPhone Id=1\n  mCallState=0\n  mCallIncomingNumber=',
      want: { state: 0, incomingNumber: null, ringing: false, offhook: false, dialing: false },
    },
    {
      name: 'ringing：卡 0 来电（state=1 ⇒ ringing，非 offhook/dialing）',
      dump: 'Phone Id=0\n  mCallState=1\n  mCallIncomingNumber=13900000000\nPhone Id=1\n  mCallState=0\n  mCallIncomingNumber=',
      want: { state: 1, incomingNumber: '13900000000', ringing: true, offhook: false, dialing: false },
    },
    {
      name: 'offhook：通话中（mForegroundCallState=2=HOLDING，非去电 ⇒ dialing false）',
      dump: 'mCallState=2\nmCallIncomingNumber=13900000001\nmForegroundCallState=2',
      want: { state: 2, incomingNumber: '13900000001', ringing: false, offhook: true, dialing: false },
    },
    {
      name: 'mForegroundCallState=1=ACTIVE（已接通，非去电建立）⇒ dialing false（P1-1 对照）',
      dump: 'mCallState=2\nmForegroundCallState=1\nmCallIncomingNumber=',
      want: { state: 2, incomingNumber: null, ringing: false, offhook: true, dialing: false },
    },
    {
      name: 'dialing：去电 mForegroundCallState=3=AOSP PreciseCallState.DIALING（P1-1）',
      dump: 'mCallState=2\nmForegroundCallState=3\nmCallIncomingNumber=',
      want: { state: 2, incomingNumber: null, ringing: false, offhook: true, dialing: true },
    },
    {
      // —— 以下六行 = 任务书 §4 任务 2 呼出修复主面：AOSP 全枚举 3..8 不再是「脏值」 ——
      name: 'DIALING（mCallState=3）：呼出建立，state 不再被丢弃；单凭 state 即 dialing',
      dump: 'Phone Id=0\n  mCallState=3\n  mCallIncomingNumber=\nPhone Id=1\n  mCallState=0',
      want: { state: 3, incomingNumber: null, ringing: false, offhook: false, dialing: true },
    },
    {
      name: 'ALERTING（mCallState=4）：只表示非 idle，不置任何方向证据',
      dump: 'mCallState=4\nmCallIncomingNumber=\nmForegroundCallState=4',
      want: { state: 4, incomingNumber: null, ringing: false, offhook: false, dialing: false },
    },
    {
      name: 'INCOMING（mCallState=5）：来电振铃证据（与 1 同权）',
      dump: 'mCallState=5\nmCallIncomingNumber=13900000008',
      want: { state: 5, incomingNumber: '13900000008', ringing: true, offhook: false, dialing: false },
    },
    {
      name: 'WAITING（mCallState=6）：非 idle 无方向证据',
      dump: 'mCallState=6\nmCallIncomingNumber=13900000009',
      want: { state: 6, incomingNumber: '13900000009', ringing: false, offhook: false, dialing: false },
    },
    {
      name: 'DISCONNECTED（mCallState=7）：非 idle 无方向证据（呼出收尾常见瞬态）',
      dump: 'Phone Id=0\n  mCallState=7\nPhone Id=1\n  mCallState=0\n  mCallIncomingNumber=',
      want: { state: 7, incomingNumber: null, ringing: false, offhook: false, dialing: false },
    },
    {
      name: 'DISCONNECTING（mCallState=8）：非 idle 无方向证据',
      dump: 'mCallState=8\nmCallIncomingNumber=',
      want: { state: 8, incomingNumber: null, ringing: false, offhook: false, dialing: false },
    },
    {
      name: '双卡跨行取最大值：卡 0 idle + 卡 1 INCOMING(5) ⇒ 5 ringing（呼出修复：跨卡总线）',
      dump: 'Phone Id=0:\n  mCallState=0\nPhone Id=1:\n  mCallState=5\n  mCallIncomingNumber=13900000002',
      want: { state: 5, incomingNumber: '13900000002', ringing: true, offhook: false, dialing: false },
    },
    {
      name: 'state=2 压过 state=1：max=2 ⇒ offhook 胜、ringing 交台账跨轮累积（口径即如此）',
      dump: 'Phone Id=0\n  mCallState=1\nPhone Id=1\n  mCallState=2\n  mCallIncomingNumber=',
      want: { state: 2, incomingNumber: null, ringing: false, offhook: true, dialing: false },
    },
    {
      name: '第一个非空号码胜出（前面行的空值不锁死）',
      dump: 'mCallIncomingNumber=\nmCallState=1\nmCallIncomingNumber=13900000003\nmCallState=2',
      want: { state: 2, incomingNumber: '13900000003', ringing: false, offhook: true, dialing: false },
    },
    {
      name: '空格写法 mCallState 1（容忍无等号）',
      dump: 'mCallState 1\nmCallIncomingNumber=13900000004',
      want: { state: 1, incomingNumber: '13900000004', ringing: true, offhook: false, dialing: false },
    },
    {
      name: '脏行忽略：非数字与超界值（>8 不属 mCallState 域）不表态，合法值照采',
      dump: 'mCallState=abc\nmCallState=99\nmCallState=1\nmCallIncomingNumber=13900000005',
      want: { state: 1, incomingNumber: '13900000005', ringing: true, offhook: false, dialing: false },
    },
    {
      name: '超界值独存 ⇒ state=-1（无意见，调用方不动）',
      dump: 'mCallState=9\nmCallIncomingNumber=13900000006',
      want: { state: -1, incomingNumber: '13900000006', ringing: false, offhook: false, dialing: false },
    },
    {
      name: '号码值为 null 串 ⇒ 归一 null',
      dump: 'mCallState=1\nmCallIncomingNumber=null',
      want: { state: 1, incomingNumber: null, ringing: true, offhook: false, dialing: false },
    },
    {
      name: '号码带空格 ⇒ trim 保留',
      dump: 'mCallState=2\nmCallIncomingNumber= 139 0000 0000 ',
      want: { state: 2, incomingNumber: '139 0000 0000', ringing: false, offhook: true, dialing: false },
    },
  ])('$name', ({ dump, want }) => {
    expect(parseLiveCallMeta(dump)).toEqual(want);
  });

  it('CRLF 行尾不污染号码与状态', () => {
    const dump = 'mCallState=1\r\nmCallIncomingNumber=13900000007\r\n';
    expect(parseLiveCallMeta(dump)).toEqual({
      state: 1,
      incomingNumber: '13900000007',
      ringing: true,
      offhook: false,
      dialing: false,
    });
  });

  it('脏输入（null/非串/空串/无字段）⇒ state -1、号码 null、三旗标全 false', () => {
    for (const bad of [null, undefined, '', 'RegistryState stuff only\nmCallForegroundCallState=1']) {
      expect(parseLiveCallMeta(bad)).toEqual({
        state: -1,
        incomingNumber: null,
        ringing: false,
        offhook: false,
        dialing: false,
      });
    }
  });

  it('近似字段名不误伤：mCallStateChanged/mCallForegroundCallState 不是 mCallState/mForegroundCallState', () => {
    const dump = 'mCallStateChanged=1\nmCallForegroundCallState=1\nmCallIncomingNumber2=13800000000';
    expect(parseLiveCallMeta(dump)).toEqual({
      state: -1,
      incomingNumber: null,
      ringing: false,
      offhook: false,
      dialing: false,
    });
  });

  it('mForegroundCallState=3 独立于 state 值：state=4 时 fg=3 仍给 dialing（去电 ALERTING 实况）', () => {
    expect(parseLiveCallMeta('mCallState=4\nmForegroundCallState=3')).toEqual({
      state: 4,
      incomingNumber: null,
      ringing: false,
      offhook: false,
      dialing: true,
    });
  });
});

describe('formatLiveCallDurationHms（h:mm:ss，与 provider 行 duration 同格式）', () => {
  const T = 1_700_000_000_000;
  it.each([
    { name: '不足 1s ⇒ 0:00:00', start: T, end: T + 999, want: '0:00:00' },
    { name: '65s ⇒ 0:01:05', start: T, end: T + 65_000, want: '0:01:05' },
    { name: '1h ⇒ 1:00:00', start: T, end: T + 3_600_000, want: '1:00:00' },
    { name: '1h1m1s ⇒ 1:01:01', start: T, end: T + 3_661_000, want: '1:01:01' },
    { name: 'end<start（脏账）⇒ 0:00:00', start: T, end: T - 5_000, want: '0:00:00' },
    { name: 'NaN/Infinity ⇒ 0:00:00 不抛', start: NaN, end: T, want: '0:00:00' },
  ])('$name', ({ start, end, want }) => {
    expect(formatLiveCallDurationHms(start, end)).toBe(want);
  });
});
