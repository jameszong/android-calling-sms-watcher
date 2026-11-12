/**
 * L-B（实时通话兜底）：liveCallMeta 纯函数表驱动单测（合成 dump，零设备零网络）。
 */
import { describe, it, expect } from 'vitest';
import { parseLiveCallMeta, formatLiveCallDurationHms } from '../src/liveCallMeta';

describe('parseLiveCallMeta', () => {
  it.each([
    {
      name: 'idle：双卡全 0',
      dump: 'Phone Id=0\n  mCallState=0\n  mCallIncomingNumber=\nPhone Id=1\n  mCallState=0\n  mCallIncomingNumber=',
      want: { state: 0, incomingNumber: null, dialing: false },
    },
    {
      name: 'ringing：卡 0 来电',
      dump: 'Phone Id=0\n  mCallState=1\n  mCallIncomingNumber=13900000000\nPhone Id=1\n  mCallState=0\n  mCallIncomingNumber=',
      want: { state: 1, incomingNumber: '13900000000', dialing: false },
    },
    {
      name: 'offhook：通话中（mForegroundCallState=2=HOLDING，非去电 ⇒ dialing false）',
      dump: 'mCallState=2\nmCallIncomingNumber=13900000001\nmForegroundCallState=2',
      want: { state: 2, incomingNumber: '13900000001', dialing: false },
    },
    {
      name: 'mForegroundCallState=1=ACTIVE（已接通，非去电建立）⇒ dialing false（P1-1 对照）',
      dump: 'mCallState=2\nmForegroundCallState=1\nmCallIncomingNumber=',
      want: { state: 2, incomingNumber: null, dialing: false },
    },
    {
      name: 'dialing：去电 mForegroundCallState=3=AOSP PreciseCallState.DIALING（P1-1）',
      dump: 'mCallState=2\nmForegroundCallState=3\nmCallIncomingNumber=',
      want: { state: 2, incomingNumber: null, dialing: true },
    },
    {
      name: '双卡跨行取最大值：卡 0 idle + 卡 1 ringing ⇒ 1',
      dump: 'Phone Id=0:\n  mCallState=0\nPhone Id=1:\n  mCallState=1\n  mCallIncomingNumber=13900000002',
      want: { state: 1, incomingNumber: '13900000002', dialing: false },
    },
    {
      name: '第一个非空号码胜出（前面行的空值不锁死）',
      dump: 'mCallIncomingNumber=\nmCallState=1\nmCallIncomingNumber=13900000003\nmCallState=2',
      want: { state: 2, incomingNumber: '13900000003', dialing: false },
    },
    {
      name: '空格写法 mCallState 1（容忍无等号）',
      dump: 'mCallState 1\nmCallIncomingNumber=13900000004',
      want: { state: 1, incomingNumber: '13900000004', dialing: false },
    },
    {
      name: '脏行忽略：非数字与超界值（3..8 不属于 mCallState）不表态',
      dump: 'mCallState=abc\nmCallState=7\nmCallState=1\nmCallIncomingNumber=13900000005',
      want: { state: 1, incomingNumber: '13900000005', dialing: false },
    },
    {
      name: '超界值独存 ⇒ state=-1（无意见，调用方不动）',
      dump: 'mCallState=9\nmCallIncomingNumber=13900000006',
      want: { state: -1, incomingNumber: '13900000006', dialing: false },
    },
    {
      name: '号码值为 null 串 ⇒ 归一 null',
      dump: 'mCallState=1\nmCallIncomingNumber=null',
      want: { state: 1, incomingNumber: null, dialing: false },
    },
    {
      name: '号码带空格 ⇒ trim 保留',
      dump: 'mCallState=2\nmCallIncomingNumber= 139 0000 0000 ',
      want: { state: 2, incomingNumber: '139 0000 0000', dialing: false },
    },
  ])('$name', ({ dump, want }) => {
    expect(parseLiveCallMeta(dump)).toEqual(want);
  });

  it('CRLF 行尾不污染号码与状态', () => {
    const dump = 'mCallState=1\r\nmCallIncomingNumber=13900000007\r\n';
    expect(parseLiveCallMeta(dump)).toEqual({
      state: 1,
      incomingNumber: '13900000007',
      dialing: false,
    });
  });

  it('脏输入（null/非串/空串/无字段）⇒ state -1、号码 null、dialing false', () => {
    for (const bad of [null, undefined, '', 'RegistryState stuff only\nmCallForegroundCallState=1']) {
      expect(parseLiveCallMeta(bad)).toEqual({ state: -1, incomingNumber: null, dialing: false });
    }
  });

  it('近似字段名不误伤：mCallStateChanged/mCallForegroundCallState 不是 mCallState', () => {
    const dump = 'mCallStateChanged=1\nmCallForegroundCallState=1\nmCallIncomingNumber2=13800000000';
    expect(parseLiveCallMeta(dump)).toEqual({ state: -1, incomingNumber: null, dialing: false });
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
