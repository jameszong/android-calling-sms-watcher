/**
 * adb 双卡号码读取（A1，2026-12-01 法院签收回执 v2）。
 *
 * 零真机 / 零真实子进程：
 *  - 注入假 runAdbCommand（第二参数），按命令串分流返回；
 *  - child_process / electron 全 mock 兜底，即便注入失效也不会真的 spawn。
 *
 * 钉住：dumpsys isub → 逐 subId `iphonesubinfo 16` → code 1 → settings line1 的
 * 降级顺序；全失败返回 []（绝不回退 serial）；同号去重；日志不含完整号码。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('electron', () => ({ app: { getAppPath: () => '/fake/app/root' } }));
vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
  exec: vi.fn(),
  execFile: vi.fn(),
}));

import { getDevicePhoneNumber, getDevicePhoneNumbers } from '../src/adb.js';
import type { RunAdbCommandResult } from '../src/adb.js';

/* ------------------------------------------------------------------ */
/* 夹具                                                               */
/* ------------------------------------------------------------------ */

/** 把 UTF-16 串渲染成 `service call iphonesubinfo` 的 Parcel dump（前置 0 状态字 + 长度） */
function parcelDump(text: string): string {
  const words: number[] = [0, text.length];
  for (let i = 0; i < text.length; i += 2) {
    const lo = text.charCodeAt(i) & 0xffff;
    const hi = i + 1 < text.length ? text.charCodeAt(i + 1) & 0xffff : 0;
    words.push(((hi << 16) >>> 0) + lo);
  }
  const lines: string[] = [];
  for (let i = 0; i < words.length; i += 4) {
    const chunk = words.slice(i, i + 4).map((w) => w.toString(16).padStart(8, '0'));
    lines.push(`  0x${(i * 4).toString(16).padStart(8, '0')}: ${chunk.join(' ')}`);
  }
  return `Result: Parcel(\n${lines.join('\n')}\n)`;
}

const EMPTY_PARCEL = "Result: Parcel(00000000 00000000 00000000  '............')";
const ERROR_PARCEL = `Result: Parcel(
  0x00000000: fffffffe 0000002f 00610050 00630072 '..../...P.a.r.c.'
  0x00000010: 006c0065 00640020 00740061 00200061 'e.l. .d.a.t.a. .'
)`;

function isubFor(subs: Array<{ subId: number; slot: number }>): string {
  const entries = subs
    .map(
      (s) =>
        `  {id=${s.subId} iccId=898601218[****] simSlotIndex=${s.slot} carrierName=中国联通 cardId=0}`,
    )
    .join('\n');
  return `SubscriptionController:\n defaultSubId=1\n++++++++++++++++++++++++++++++++\n ActiveSubInfoList:\n${entries}\n++++++++++++++++++++++++++++++++\n AllSubInfoList:\n${entries}\n++++++++++++++++++++++++++++++++\n`;
}

type Handler = (args: string[]) => RunAdbCommandResult;

function fakeAdb(handler: Handler): {
  run: (args: string[], opts?: { serial?: string; timeout?: number }) => Promise<RunAdbCommandResult>;
  calls: string[][];
} {
  const calls: string[][] = [];
  const run = async (args: string[], _opts?: { serial?: string; timeout?: number }) => {
    calls.push(args);
    return handler(args);
  };
  return { run, calls };
}

const ok = (output: string): RunAdbCommandResult => ({ success: true, output });
const fail = (output = ''): RunAdbCommandResult => ({ success: false, output });

const isDumpsysIsub = (args: string[]) =>
  args[0] === 'shell' && args[1] === 'dumpsys' && args[2] === 'isub';
const isCode16 = (args: string[], subId: number) =>
  args[0] === 'shell' &&
  args[1] === 'service' &&
  args[2] === 'call' &&
  args[3] === 'iphonesubinfo' &&
  args[4] === '16' &&
  args[5] === 'i32' &&
  args[6] === String(subId);
const isCode1 = (args: string[]) =>
  args[0] === 'shell' &&
  args[1] === 'service' &&
  args[2] === 'call' &&
  args[3] === 'iphonesubinfo' &&
  args[4] === '1' &&
  args.length === 5;
const isSettingsLine1 = (args: string[]) =>
  args[0] === 'shell' && args[1] === 'settings' && args[2] === 'get' && args[3] === 'secure' && args[4] === 'line1_number';
const isTelephonyRegistry = (args: string[]) =>
  args[0] === 'shell' && args[1] === 'dumpsys' && args[2] === 'telephony.registry';

afterEach(() => {
  vi.restoreAllMocks();
});

/* ------------------------------------------------------------------ */
/* getDevicePhoneNumbers                                              */
/* ------------------------------------------------------------------ */

describe('getDevicePhoneNumbers（dumpsys isub + iphonesubinfo 16）', () => {
  it('双卡：逐 subId 调 code 16（带 s16 com.android.shell），返回 [{subId,slotIndex,number}]', async () => {
    const { run, calls } = fakeAdb((args) => {
      if (isDumpsysIsub(args)) return ok(isubFor([{ subId: 1, slot: 0 }, { subId: 2, slot: 1 }]));
      if (isCode16(args, 1)) return ok(parcelDump('+8615580082668'));
      if (isCode16(args, 2)) return ok(parcelDump('13800138000'));
      return fail();
    });

    const got = await getDevicePhoneNumbers('R5CN90784DH', run);
    expect(got).toEqual([
      { subId: 1, slotIndex: 0, number: '15580082668' },
      { subId: 2, slotIndex: 1, number: '13800138000' },
    ]);
    expect(calls[0]).toEqual(['shell', 'dumpsys', 'isub']);
    expect(calls).toContainEqual([
      'shell', 'service', 'call', 'iphonesubinfo', '16', 'i32', '1', 's16', 'com.android.shell',
    ]);
    expect(calls).toContainEqual([
      'shell', 'service', 'call', 'iphonesubinfo', '16', 'i32', '2', 's16', 'com.android.shell',
    ]);
  });

  it('code 16 失败 → 该 subId 回退 code 1', async () => {
    const { run, calls } = fakeAdb((args) => {
      if (isDumpsysIsub(args)) return ok(isubFor([{ subId: 1, slot: 0 }]));
      if (isCode16(args, 1)) return ok(EMPTY_PARCEL);
      if (isCode1(args)) return ok(parcelDump('15580082668'));
      return fail();
    });

    expect(await getDevicePhoneNumbers('R5CN90784DH', run)).toEqual([
      { subId: 1, slotIndex: 0, number: '15580082668' },
    ]);
    expect(calls.some(isCode1)).toBe(true);
  });

  it('code 16 + code 1 都失败 → 回退 settings secure line1_number', async () => {
    const { run, calls } = fakeAdb((args) => {
      if (isDumpsysIsub(args)) return ok(isubFor([{ subId: 1, slot: 0 }]));
      if (isCode16(args, 1)) return ok(ERROR_PARCEL);
      if (isCode1(args)) return ok(EMPTY_PARCEL);
      if (isSettingsLine1(args)) return ok('15580082668\n');
      return fail();
    });

    expect(await getDevicePhoneNumbers('R5CN90784DH', run)).toEqual([
      { subId: 1, slotIndex: 0, number: '15580082668' },
    ]);
    expect(calls.some(isSettingsLine1)).toBe(true);
  });

  it('全失败 → []，绝不回退 serial', async () => {
    const { run } = fakeAdb((args) => {
      if (isDumpsysIsub(args)) return ok(isubFor([{ subId: 1, slot: 0 }]));
      if (isSettingsLine1(args)) return ok('null');
      return ok(EMPTY_PARCEL);
    });

    const got = await getDevicePhoneNumbers('R5CN90784DH', run);
    expect(got).toEqual([]);
    expect(JSON.stringify(got)).not.toContain('R5CN90784DH');
  });

  it('dumpsys isub 无法解析 → []，不盲发 code 16', async () => {
    const { run, calls } = fakeAdb((args) => {
      if (isDumpsysIsub(args)) return ok("Can't find service: isub");
      return ok(parcelDump('15580082668'));
    });

    expect(await getDevicePhoneNumbers('R5CN90784DH', run)).toEqual([]);
    expect(calls.some((args) => args.includes('iphonesubinfo'))).toBe(false);
  });

  it('同号去重（两槽回退到同一号码只留首条）', async () => {
    const { run } = fakeAdb((args) => {
      if (isDumpsysIsub(args)) return ok(isubFor([{ subId: 1, slot: 0 }, { subId: 2, slot: 1 }]));
      if (isCode16(args, 1)) return ok(parcelDump('15580082668'));
      if (isCode16(args, 2)) return ok(EMPTY_PARCEL);
      if (isCode1(args)) return ok(parcelDump('+8615580082668'));
      return fail();
    });

    expect(await getDevicePhoneNumbers('R5CN90784DH', run)).toEqual([
      { subId: 1, slotIndex: 0, number: '15580082668' },
    ]);
  });

  it('解码出乱码/非号码 → 拒绝（继续降级，最终 []）', async () => {
    const { run } = fakeAdb((args) => {
      if (isDumpsysIsub(args)) return ok(isubFor([{ subId: 1, slot: 0 }]));
      if (isCode16(args, 1)) return ok(parcelDump('Parcel data not fully consumed'));
      if (isCode1(args)) return ok(parcelDump('abcdef'));
      if (isSettingsLine1(args)) return ok('unknown');
      return fail();
    });

    expect(await getDevicePhoneNumbers('R5CN90784DH', run)).toEqual([]);
  });

  it('空 serial → [] 且零命令', async () => {
    const { run, calls } = fakeAdb(() => ok(''));
    expect(await getDevicePhoneNumbers('', run)).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('日志只留来源，不打完整号码', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { run } = fakeAdb((args) => {
      if (isDumpsysIsub(args)) return ok(isubFor([{ subId: 1, slot: 0 }]));
      if (isCode16(args, 1)) return ok(parcelDump('+8615580082668'));
      return fail();
    });

    await getDevicePhoneNumbers('R5CN90784DH', run);
    const logged = logSpy.mock.calls.flat().join(' ');
    expect(logged).not.toContain('15580082668');
    expect(logged).not.toContain('+8615580082668');
  });
});

/* ------------------------------------------------------------------ */
/* getDevicePhoneNumber（旧单号 API：新增 code 16 通路，保留 serial 回退） */
/* ------------------------------------------------------------------ */

describe('getDevicePhoneNumber（旧调用方兼容）', () => {
  it('telephony.registry 无号时走 code 16，取首个合法号', async () => {
    const { run, calls } = fakeAdb((args) => {
      if (isTelephonyRegistry(args)) return ok('mPhoneNumber=null');
      if (isDumpsysIsub(args)) return ok(isubFor([{ subId: 1, slot: 0 }, { subId: 2, slot: 1 }]));
      if (isCode16(args, 1)) return ok(parcelDump('+8615580082668'));
      if (isCode16(args, 2)) return ok(parcelDump('13800138000'));
      return fail();
    });

    // 自动通路返回归一后的首位合法号（+86 前缀已剥，调用方仍可按旧语义校验）
    expect(await getDevicePhoneNumber('R5CN90784DH', run)).toBe('15580082668');
    // code 16 成功即返回，不再走旧 code 1
    expect(calls.some(isCode1)).toBe(false);
  });

  it('旧方法全失败 → 保留 serial 回退语义（调用方自行校验）', async () => {
    const { run } = fakeAdb((args) => {
      if (isDumpsysIsub(args)) return ok(isubFor([{ subId: 1, slot: 0 }]));
      if (isSettingsLine1(args)) return ok('null');
      return ok(EMPTY_PARCEL);
    });

    expect(await getDevicePhoneNumber('R5CN90784DH', run)).toBe('R5CN90784DH');
  });
});