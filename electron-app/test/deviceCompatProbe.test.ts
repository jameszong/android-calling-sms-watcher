/**
 * L-A 取证层单测：deviceCompatProbe.ts（IO 薄壳，假 runAdb 注入，零真实设备）。
 * 钉：命令形状与超时表、content 吞异常 exit 0 的归类透传、MIUI 目录常量复用、永不 reject。
 */
import { describe, it, expect } from 'vitest';
import { MIUI_RECORD_DIR, quoteShellArg } from '../src/callAudio/miuiRecorder';
import {
  makeRunAdbProbeAdapter,
  probeDeviceCapabilities,
  type ProbeRunAdb,
} from '../src/deviceCompatProbe';
import { isAllUnknownCaps } from '../src/deviceCompat';

type CmdResult = { ok: boolean; output: string };

/**
 * 按命令签名分发表：键 = 命令行包含的特征串；未命中 ⇒ ok:false 空输出（视作该证据缺失）。
 * 顺带记录全部调用（args + timeoutSec），供命令形状/超时表面试。
 */
function fakeAdb(table: Record<string, CmdResult>) {
  const calls: Array<{ serial: string; args: string[]; timeoutSec?: number }> = [];
  const runAdb: ProbeRunAdb = async (serial, args, timeoutSec) => {
    const joined = args.join(' ');
    calls.push({ serial, args, timeoutSec });
    for (const [needle, res] of Object.entries(table)) {
      if (joined.includes(needle)) return res;
    }
    return { ok: false, output: '' };
  };
  return { runAdb, calls };
}

/** A9（Mi Note 3）全量取证样本：shell dump 只声明 INTERNET，content 三路全报权限 denial */
const A9_SHELL_DUMP = [
  'Package com.android.shell [com.android.shell] (tertiary):',
  '  requested permissions:',
  '    android.permission.INTERNET',
  '  install permissions:',
  '    android.permission.INTERNET: granted=true',
].join('\n');
const DENY_SMS = 'Error while accessing provider:sms\njava.lang.SecurityException: Permission Denial: ... requires android.permission.READ_SMS';
const DENY_CALL_LOG = 'Error while accessing provider:call_log\njava.lang.SecurityException: Permission Denial: ... requires android.permission.READ_CALL_LOG';
const DENY_MMS = 'Error while accessing provider:mms\njava.lang.SecurityException: Permission Denial: ... requires android.permission.READ_SMS';

function a9Table(over: Record<string, CmdResult> = {}): Record<string, CmdResult> {
  return {
    'ro.build.version.sdk': { ok: true, output: '28\n' },
    'ro.build.version.release': { ok: true, output: '9\n' },
    'ro.product.model': { ok: true, output: 'Mi Note 3\n' },
    'dumpsys package com.android.shell': { ok: true, output: A9_SHELL_DUMP },
    'content://sms ': { ok: true, output: DENY_SMS }, // 注意尾空格：勿被 content://sms 抢匹配
    'content://call_log/calls': { ok: true, output: DENY_CALL_LOG },
    'content://mms ': { ok: true, output: DENY_MMS },
    'shell ls': { ok: true, output: 'Record_20261112.wav\n' },
    ...over,
  };
}

describe('probeDeviceCapabilities：A9 全样本', () => {
  it('版本/dump/三路 content/MIUI 目录合成 → 三项 unsupported + callAudio unsupported + MIUI supported', async () => {
    const { runAdb } = fakeAdb(a9Table());
    const caps = await probeDeviceCapabilities('A9SERIAL', runAdb, { now: () => 1234 });
    expect(caps.serial).toBe('A9SERIAL');
    expect(caps.sdk).toBe(28);
    expect(caps.release).toBe('9');
    expect(caps.model).toBe('Mi Note 3');
    expect(caps.smsHistory.state).toBe('unsupported');
    expect(caps.mmsHistory.state).toBe('unsupported');
    expect(caps.callLogHistory.state).toBe('unsupported');
    expect(caps.callAudio.state).toBe('unsupported');
    expect(caps.miuiRecordingImport.state).toBe('supported');
    expect(caps.checkedAt).toBe(1234);
  });

  it('命令形状与超时表钉死（content 带 --projection _id；MIUI 目录走 quoteShellArg(MIUI_RECORD_DIR) 常量，不抄字面量）', async () => {
    const { runAdb, calls } = fakeAdb(a9Table());
    await probeDeviceCapabilities('S', runAdb);
    const find = (needle: string) => calls.find((c) => c.args.join(' ').includes(needle));
    expect(find('ro.build.version.sdk')?.args).toEqual(['shell', 'getprop', 'ro.build.version.sdk']);
    expect(find('ro.build.version.sdk')?.timeoutSec).toBe(5);
    expect(find('dumpsys package com.android.shell')?.timeoutSec).toBe(15);
    expect(find('content://sms')?.args).toEqual([
      'shell', 'content', 'query', '--uri', 'content://sms', '--projection', '_id',
    ]);
    expect(find('content://call_log/calls')?.args?.[4]).toBe('content://call_log/calls');
    expect(find('content://mms')?.args?.[4]).toBe('content://mms');
    expect(find('content://sms')?.timeoutSec).toBe(10);
    const lsCall = find('shell ls');
    expect(lsCall?.args).toEqual(['shell', 'ls', '-1', quoteShellArg(MIUI_RECORD_DIR)]);
    expect(lsCall?.timeoutSec).toBe(8);
    // 每条命令都以传入 serial 为身份（适配器层负责 -s，本层只透传）
    expect(calls.every((c) => c.serial === 'S')).toBe(true);
  });
});

describe('probeDeviceCapabilities：脏值与兜底', () => {
  it('sdk 脏串（非纯数字）⇒ sdk null，证据齐时其余仍按实测判', async () => {
    const { runAdb } = fakeAdb(a9Table({
      'ro.build.version.sdk': { ok: true, output: 'abc\n' },
    }));
    const caps = await probeDeviceCapabilities('S', runAdb);
    expect(caps.sdk).toBeNull();
    // content 实测 denial 仍是硬证据；callAudio 没了版本先验 → unknown fail-open
    expect(caps.smsHistory.state).toBe('unsupported');
    expect(caps.callAudio.state).toBe('unknown');
  });

  it('runAdb 全部抛错 ⇒ 永不 reject，整份 unknown（缓存层据此不落条目）', async () => {
    const boom: ProbeRunAdb = async () => { throw new Error('adb exploded'); };
    const caps = await probeDeviceCapabilities('S', boom);
    expect(isAllUnknownCaps(caps)).toBe(true);
    expect(caps.checkedAt).toBeGreaterThan(0);
  });

  it('设备够不着（offline/not found/unauthorized）⇒ 证据全缺，全 unknown', async () => {
    const { runAdb } = fakeAdb({
      _: { ok: false, output: "error: device 'S' not found" },
    });
    const caps = await probeDeviceCapabilities('S', runAdb);
    expect(isAllUnknownCaps(caps)).toBe(true);
  });

  /* ---------- 评审轮 P2：parseGetpropValue 必须读 ok，失败文本不得污染 release/model ---------- */

  it.each([
    ['ok:false + adb not found 错误串', { ok: false, output: "adb.exe: device 'S' not found\n" }, null],
    ['ok:false + device offline 错误串', { ok: false, output: 'adb.exe: device offline\n' }, null],
    ['ok:false + unauthorized 错误串', { ok: false, output: 'adb.exe: device unauthorized\n' }, null],
    ['ok:true + 空输出', { ok: true, output: '' }, null],
    ['ok:true + getprop 打 null 记号', { ok: true, output: 'null\n' }, null],
    ['ok:true + CRLF/首尾空白', { ok: true, output: ' 9 \r\n' }, '9'],
    ['ok:true + 多行只取首行', { ok: true, output: 'Mi Note 3\nunexpected\n' }, 'Mi Note 3'],
  ] as const)('release=%s ⇒ caps.release=%s', async (_n, res, want) => {
    const { runAdb } = fakeAdb(a9Table({ 'ro.build.version.release': res }));
    const caps = await probeDeviceCapabilities('S', runAdb);
    expect(caps.release).toBe(want);
    if (want === null) {
      expect(caps.release ?? '').not.toContain('not found');
      expect(caps.release ?? '').not.toContain('adb');
    }
  });

  it('model 同样受 ok 闸保护（失败串不得写进机型名）', async () => {
    const { runAdb } = fakeAdb(a9Table({
      'ro.product.model': { ok: false, output: "adb.exe: device 'S' not found\n" },
    }));
    const caps = await probeDeviceCapabilities('S', runAdb);
    expect(caps.model).toBeNull();
    expect(caps.release).toBe('9'); // 其余证据不受牵连
  });
});

describe('probeContent：content 吞异常 exit 0 的坑必须归类', () => {
  const base = a9Table({
    'content://sms ': { ok: true, output: 'Row: 0 _id=1\nRow: 1 _id=2\n' },
  });
  it('exit 0 + 权限文本 ⇒ permission-denied 证据照用（不被 ok:true 洗白）', async () => {
    const { runAdb } = fakeAdb(a9Table({
      'content://sms ': { ok: true, output: 'Permission Denial: blah requires android.permission.READ_SMS' },
    }));
    const caps = await probeDeviceCapabilities('S', runAdb);
    expect(caps.smsHistory.state).toBe('unsupported');
  });
  it('exit 非 0 + 权限文本 ⇒ 仍归类（不吞成无证据）', async () => {
    const { runAdb } = fakeAdb(a9Table({
      'content://sms ': { ok: false, output: DENY_SMS },
    }));
    const caps = await probeDeviceCapabilities('S', runAdb);
    expect(caps.smsHistory.state).toBe('unsupported');
  });
  it('exit 0 + 真实数据行 ⇒ supported（无害输出不当错误）', async () => {
    const { runAdb } = fakeAdb(base);
    const caps = await probeDeviceCapabilities('S', runAdb);
    expect(caps.smsHistory.state).toBe('supported');
  });
  it('exit 0 + 空输出 ⇒ 也算读通（空集 supported）', async () => {
    const { runAdb } = fakeAdb(a9Table({ 'content://sms ': { ok: true, output: '' } }));
    const caps = await probeDeviceCapabilities('S', runAdb);
    expect(caps.smsHistory.state).toBe('supported');
  });
});

describe('dumpsys 权限快照采信守卫', () => {
  it('ok 但输出无 android.permission. 字样 ⇒ 不采信为「啥都没声明」，回落版本先验', async () => {
    const { runAdb } = fakeAdb({
      'ro.build.version.sdk': { ok: true, output: '33\n' },
      'dumpsys package com.android.shell': { ok: true, output: 'Packages for user 0 only:\n  Package [com.android.shell] @abc\n' },
      'content://sms ': { ok: false, output: 'timeout' },
      'content://call_log/calls': { ok: false, output: 'timeout' },
      'content://mms ': { ok: false, output: 'timeout' },
      'shell ls': { ok: false, output: 'timeout' },
    });
    const caps = await probeDeviceCapabilities('S', runAdb);
    expect(caps.sdk).toBe(33);
    expect(caps.smsHistory.state).toBe('supported'); // 先验而非「声明缺失 unsupported」
  });
});

/* ==================== B2：helper 取证接线（2026-11-13） ==================== */

const PM_INSTALLED = { ok: true, output: 'package:/data/app/~~x==/com.zongxin.androidphonemonitor.helper-1/base.apk\n' };
const HELPER_STATUS_OK = { ok: true, output: 'Row: 0 sms_max_id=312, sms_count=89, call_max_id=44, call_count=12\n' };

describe('B2 probeDeviceCapabilities 的辅助 APK 取证', () => {
  it('A9 + helper 已授权 ⇒ sms/callLog overlay 成 supported(via=helper)，mms 不动（B1 无彩信通道）', async () => {
    const { runAdb } = fakeAdb(a9Table({ 'pm path': PM_INSTALLED, 'helper.exports/status': HELPER_STATUS_OK }));
    const caps = await probeDeviceCapabilities('S', runAdb);
    expect(caps.helper).toMatchObject({ state: 'supported', installed: true, providerOk: true, smsMaxId: 312, callCount: 12 });
    expect(caps.smsHistory.state).toBe('supported');
    expect(caps.smsHistory.via).toBe('helper');
    expect(caps.callLogHistory.state).toBe('supported');
    expect(caps.callLogHistory.via).toBe('helper');
    expect(caps.mmsHistory.state).toBe('unsupported');
    expect(caps.mmsHistory.via).toBeUndefined();
  });

  it('命令形状：pm path 8s；已装才补 status（10s）；未安装只发一条（省必败 adb）', async () => {
    const { runAdb, calls } = fakeAdb(a9Table({ 'pm path': { ok: true, output: '' } }));
    const caps = await probeDeviceCapabilities('S', runAdb);
    expect(caps.helper).toMatchObject({ state: 'unsupported', installed: false, providerOk: false });
    const pmCall = calls.find((c) => c.args.join(' ').includes('pm path'));
    expect(pmCall?.args).toEqual(['shell', 'pm', 'path', 'com.zongxin.androidphonemonitor.helper']);
    expect(pmCall?.timeoutSec).toBe(8);
    expect(calls.some((c) => c.args.join(' ').includes('helper.exports/status'))).toBe(false);
  });

  it('helper 装而未授权（status 全 -1）⇒ caps.helper unknown、五项判定与 L-A 逐字一致（不误报可读）', async () => {
    const { runAdb } = fakeAdb(a9Table({
      'pm path': PM_INSTALLED,
      'helper.exports/status': { ok: true, output: 'Row: 0 sms_max_id=-1, sms_count=-1, call_max_id=-1, call_count=-1\n' },
    }));
    const caps = await probeDeviceCapabilities('S', runAdb);
    expect(caps.helper).toMatchObject({ state: 'unknown', installed: true, providerOk: false });
    expect(caps.helper.reason).toContain('权限中心');
    expect(caps.smsHistory.state).toBe('unsupported');
    expect(caps.callLogHistory.state).toBe('unsupported');
    expect(caps.smsHistory.via).toBeUndefined();
  });

  it('helper 探测并入既有纪律：adb 全抛 ⇒ helper unknown（不假定罪）；A13 supported 不因 helper 在场改道', async () => {
    const boom: ProbeRunAdb = async () => { throw new Error('adb exploded'); };
    const caps1 = await probeDeviceCapabilities('S', boom);
    expect(caps1.helper.state).toBe('unknown');
    expect(isAllUnknownCaps(caps1)).toBe(true);
    const { runAdb } = fakeAdb({
      'ro.build.version.sdk': { ok: true, output: '33\n' },
      'dumpsys package com.android.shell': { ok: true, output: A9_SHELL_DUMP },
      'content://sms ': { ok: true, output: 'Row: 0 _id=1\n' },
      'content://call_log/calls': { ok: true, output: 'Row: 0 _id=2\n' },
      'content://mms ': { ok: true, output: 'Row: 0 _id=3\n' },
      'shell ls': { ok: false, output: 'No such file or directory' },
      'pm path': PM_INSTALLED,
      'helper.exports/status': HELPER_STATUS_OK,
    });
    const caps2 = await probeDeviceCapabilities('S', runAdb);
    expect(caps2.smsHistory.state).toBe('supported');
    expect(caps2.smsHistory.via).toBeUndefined(); // 系统通道本来就通 ⇒ 不借 helper 改道（零回归）
    expect(caps2.callAudio.state).toBe('unknown'); // INTERNET-only dump ⇒ 维持 L-A 原判定
  });
});

describe('makeRunAdbProbeAdapter：形状转换', () => {
  it('success/output → ok/output；缺省 timeoutSec=10，serial 进 options', async () => {
    const seen: Array<{ cmdArgs: string[]; options: { serial?: string; timeout?: number } }> = [];
    const adapter = makeRunAdbProbeAdapter(async (cmdArgs, options) => {
      seen.push({ cmdArgs, options });
      return { success: true, output: 'hello' };
    });
    const r = await adapter('SERIAL', ['shell', 'getprop', 'x']);
    expect(r).toEqual({ ok: true, output: 'hello' });
    expect(seen[0].cmdArgs).toEqual(['shell', 'getprop', 'x']);
    expect(seen[0].options).toEqual({ serial: 'SERIAL', timeout: 10 });
    await adapter('S2', ['shell', 'ls'], 8);
    expect(seen[1].options).toEqual({ serial: 'S2', timeout: 8 });
  });
  it('output 非串 ⇒ 空串兜底', async () => {
    const adapter = makeRunAdbProbeAdapter(async () => ({ success: false, output: undefined as unknown as string }));
    expect(await adapter('S', ['x'])).toEqual({ ok: false, output: '' });
  });
});
