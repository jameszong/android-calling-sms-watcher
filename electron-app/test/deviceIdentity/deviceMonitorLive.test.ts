/**
 * L-B（实时兜底）deviceMonitor 接线单测（零真机零网络）。
 *
 * mock 头克隆自 test/deviceIdentity/deviceMonitorCompat.test.ts（adb/child_process/
 * electron/database/pusher/deviceLabels/courtPdfDownloader/deviceRepository/
 * SyncManager 全假），差异：
 *  - runAdbCommand 的 dumpsys 通道分流：`notification` 吃 notifDumpOut，`telecom` 吃
 *    telecomDumpOut（A1 方向补全，先于泛 dumpsys 截流并计数 telecomCalls），其余 dumpsys
 *    （telephony.registry）吃 dumpsysOut——短信通知/通话实况/telecom 各自可控；并计数
 *    notifCalls（红线对照：supported Row:0 路径必须恒 0 次通知 dumpsys）；
 *  - 注入 capabilityProbe + 私有 DeviceCompatCache，模拟 A9 unsupported 快照。
 * 钉两面：
 *  A. 短信通知栏落库（unsupported 短路入口、SecurityException/provider-error 放宽、
 *     双闸去重、同组动作 push/forward/court、smsArrived 只一次、Row:0 正路零变化）；
 *  B. 通话 IDLE 兜底话单（仅 capability unsupported 才写；supported/unknown/未接线
 *     零兜底；fetched=true 零兜底；重复 IDLE 不重复；状态翻转/发射节奏零改动）。
 *  B+. A1（2026-11-13）：telecom 方向补全（仅本地证据「未知」时收尾一次只读；
 *     OUTGOING/INCOMING/MISSED 三映射；失败/无匹配保持未知；证据充分恒零调用；
 *     收口小修：MISSED 补出「未接」⇒ 时长归零 0:00:00，呼入/呼出保留墙钟）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { notifAndroidId } from '../../src/liveSmsNotification';

const CANON = 'android:R5CN90784DH';
const USB = 'R5CN90784DH';

const adbState = vi.hoisted(() => ({
  pingFail: false,
  serialsSeen: [] as string[],
  rowsByUri: new Map<string, string>(),
  /** dumpsys telephony.registry 输出（checkCallState 消费） */
  dumpsysOut: '' as string,
  /** dumpsys notification --noredact 输出（checkSmsViaNotification 消费） */
  notifDumpOut: '' as string,
  /** notification dumpsys 调用计数（Row:0 成功路径红线必须恒 0） */
  notifCalls: 0,
  /** A1：dumpsys telecom 输出（兜底收尾方向补全消费；'' = 无匹配保持未知） */
  telecomDumpOut: '' as string,
  /** A1：dumpsys telecom 调用计数（红线：本地证据充分/supported 机必须恒 0） */
  telecomCalls: 0,
  /** A1：true ⇒ telecom 读取失败（success:false），兜底行方向保持未知 */
  telecomFail: false,
  execCmds: [] as string[],
}));

vi.mock('../../src/adb.js', () => ({
  runAdbCommand: vi.fn(async (cmdArgs: string[], opts: { serial?: string } = {}) => {
    adbState.serialsSeen.push(opts.serial ?? '');
    if (cmdArgs.includes('ping')) {
      return adbState.pingFail ? { success: false, output: '' } : { success: true, output: 'ping\n' };
    }
    if (cmdArgs.includes('notification')) {
      adbState.notifCalls += 1;
      return { success: true, output: adbState.notifDumpOut };
    }
    // A1：`dumpsys telecom` 必须先于泛 dumpsys 分支截流（否则误吃 telephony.registry 样本）
    if (cmdArgs.includes('telecom')) {
      adbState.telecomCalls += 1;
      return adbState.telecomFail
        ? { success: false, output: '' }
        : { success: true, output: adbState.telecomDumpOut };
    }
    if (cmdArgs.includes('dumpsys')) {
      return { success: true, output: adbState.dumpsysOut };
    }
    return { success: true, output: '' };
  }),
  runAdbExecOut: vi.fn(async (serial: string) => {
    adbState.serialsSeen.push(serial);
    return { success: false, data: null };
  }),
  pingAdbDevice: vi.fn(async (serial: string) => {
    if (!serial) return false;
    adbState.serialsSeen.push(serial);
    return !adbState.pingFail;
  }),
  isWirelessSerial: vi.fn((serial: string | null | undefined) => {
    const s = typeof serial === 'string' ? serial : '';
    return s.includes('._adb-tls-connect._tcp') || /^\d+\.\d+\.\d+\.\d+:\d+$/.test(s);
  }),
}));

vi.mock('child_process', () => {
  const resolveOutput = (cmd: string): string => {
    adbState.serialsSeen.push(/adb -s (\S+)/.exec(cmd)?.[1] ?? '');
    for (const [uri, row] of adbState.rowsByUri) {
      if (cmd.includes(uri)) return row;
    }
    return '';
  };
  type ExecCallback = (err: Error | null, stdout?: string, stderr?: string) => void;
  const exec = vi.fn((cmd: string, optsOrCb: unknown, maybeCb?: ExecCallback) => {
    adbState.execCmds.push(cmd);
    const callback = typeof optsOrCb === 'function' ? (optsOrCb as ExecCallback) : maybeCb;
    callback?.(null, resolveOutput(cmd), '');
  });
  (exec as any)[promisify.custom] = (cmd: string) => {
    adbState.execCmds.push(cmd);
    return Promise.resolve({ stdout: resolveOutput(cmd), stderr: '' });
  };
  return { execFile: vi.fn(), spawn: vi.fn(), exec };
});

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/unused' } }));

const dbSpy = vi.hoisted(() => ({
  addCall: vi.fn((_row: Record<string, unknown>) => ({ id: 11, isNew: true })),
  addSms: vi.fn((_row: Record<string, unknown>) => ({ id: 21, isNew: true })),
  addMms: vi.fn((_row: Record<string, unknown>) => ({ id: 31, isNew: true })),
  addMmsAttachment: vi.fn(() => 1),
  updateMmsAttachmentFilepath: vi.fn(),
  addCourtDocument: vi.fn(),
  settings: new Map<string, string>(),
  getSetting: vi.fn((key: string, def?: string) => dbSpy.settings.get(key) ?? def ?? 'true'),
  setSetting: vi.fn(),
}));
vi.mock('../../src/database.js', () => ({ ...dbSpy }));

const pushSpy = vi.hoisted(() => ({
  pushNotification: vi.fn(async (..._args: unknown[]) => undefined),
  forwardSmsViaRules: vi.fn(async () => []),
  sendTelegramDocument: vi.fn(async () => undefined),
  sendWecomWebhook: vi.fn(async () => undefined),
}));
vi.mock('../../src/pusher.js', () => ({ ...pushSpy }));

const labelSpy = vi.hoisted(() => ({
  resolveDeviceLabel: vi.fn((_s: string) => null as string | null),
}));
vi.mock('../../src/deviceIdentity/deviceLabels', () => ({ ...labelSpy }));

const courtSpy = vi.hoisted(() => ({
  checkAndProcessCourtLinks: vi.fn(),
  extractCaseNumber: vi.fn(),
  processSmsCourtLinks: vi.fn(async (..._args: unknown[]) => []),
}));
vi.mock('../../src/courtPdfDownloader.js', () => ({ ...courtSpy }));

// 能力快照到手后 _ensureCapabilities 会跑水位去毒 ⇒ 必须假掉 deviceRepository（防开真库）
const repoSpy = vi.hoisted(() => ({
  getSyncState: vi.fn(() => null),
  upsertSyncState: vi.fn(() => null),
  listTransports: vi.fn(() => []),
  resetSyncState: vi.fn(() => false),
}));
vi.mock('../../src/deviceIdentity/deviceRepository', () => ({ ...repoSpy }));

vi.mock('../../src/syncManager.js', () => {
  function SyncManager(this: any) {
    this.running = false;
    this.on = function on() {};
    this.syncAll = async () => ({});
    this.cancel = function cancel() {};
  }
  return { SyncManager };
});

import type { DeviceMonitorOptions } from '../../src/deviceMonitor.js';
const { DeviceMonitor } = await import('../../src/deviceMonitor.js');
import { DeviceCompatCache } from '../../src/deviceCompatCache';
import {
  decideDeviceCapabilities,
  type CapabilityEvidence,
  type DeviceCapabilities,
} from '../../src/deviceCompat';

function caps(over: Partial<CapabilityEvidence> = {}): DeviceCapabilities {
  return decideDeviceCapabilities({
    sdk: null,
    requested: null,
    granted: null,
    contentProbes: null,
    miuiDirOk: null,
    ...over,
  });
}
/** 三类全被实测拒绝（A9 短信通知兜底场景） */
const CAPS_SMS_UNSUPPORTED = caps({
  sdk: 28,
  contentProbes: { sms: 'permission-denied', callLog: 'permission-denied', mms: 'permission-denied' },
});
/** 只有 callLog 被拒（A9 通话兜底场景；sms/mms 实测可读防串场） */
const CAPS_CALLS_UNSUPPORTED = caps({
  sdk: 33,
  contentProbes: { sms: 'ok', callLog: 'permission-denied', mms: 'ok' },
});
const CAPS_ALL_SUPPORTED = caps({ sdk: 33, contentProbes: { sms: 'ok', callLog: 'ok', mms: 'ok' } });
const CAPS_ALL_UNKNOWN = caps({});

const FIXED_CLOCK = 1_700_000_000_000;
function freshCache() {
  return new DeviceCompatCache(600_000, () => FIXED_CLOCK);
}

const probeState = vi.hoisted(() => ({ calls: [] as string[] }));

function makeMonitor(probeCaps: DeviceCapabilities | null, extra: Partial<DeviceMonitorOptions> = {}) {
  const capabilityProbe =
    probeCaps === null && extra.capabilityProbe === undefined
      ? undefined
      : (serial: string) => {
          probeState.calls.push(serial);
          return Promise.resolve(probeCaps);
        };
  return new DeviceMonitor({
    canonicalId: CANON,
    initialTransportSerial: USB,
    getActiveTransportSerial: () => USB,
    getEpoch: () => 3,
    ...(capabilityProbe ? { capabilityProbe: capabilityProbe as any, compatCache: freshCache() } : {}),
    ...extra,
  } as DeviceMonitorOptions);
}

/**
 * 排空 fire-and-forget 链（push/forward/court 的 then/catch + 动态 import 的续链）。
 * **纯微任务**：本链路全是微任务，假计时器下 `setTimeout(0)` 永不触发（会死锁），
 * Promise.resolve() 轮转在两种时钟下都能排空。
 */
async function flushAsync() {
  for (let i = 0; i < 16; i += 1) await Promise.resolve();
}

/** A9 真机形态脱敏样本（key 粘连 + extras 逐行 + tickerText 带号码前缀） */
function a9Dump(id = 1295, number = '13900000000', body = '收到了谢谢') {
  return [
    'Current Notification List (1)',
    `NotificationRecord(0x0831219d: pkg=com.android.mms user=UserHandle{0} id=${id} tag=null importance=4 key=0|com.android.mms|${id}|null|10048appImportanceLocked=false: Notification(channel=10001 vis=PRIVATE))`,
    '  uid=10048 pid=3271 userId=0',
    `  tickerText=${number}: ${body}`,
    '  extras= Bundle[{',
    `    android.title=String (${number})`,
    `    android.text=String (${body})`,
    '    android.subText=null',
    '  }]',
  ].join('\n');
}

beforeEach(() => {
  vi.useRealTimers();
  adbState.pingFail = false;
  adbState.dumpsysOut = '';
  adbState.notifDumpOut = '';
  adbState.notifCalls = 0;
  adbState.telecomDumpOut = '';
  adbState.telecomCalls = 0;
  adbState.telecomFail = false;
  adbState.serialsSeen.length = 0;
  adbState.execCmds.length = 0;
  adbState.rowsByUri.clear();
  dbSpy.settings.clear();
  probeState.calls.length = 0;
  for (const [key, fn] of Object.entries(dbSpy)) {
    if (key !== 'settings') (fn as ReturnType<typeof vi.fn>).mockClear?.();
  }
  for (const fn of Object.values(pushSpy)) fn.mockClear?.();
  for (const fn of Object.values(courtSpy)) fn.mockClear?.();
  for (const fn of Object.values(repoSpy)) fn.mockClear?.();
});

afterEach(() => {
  vi.useRealTimers();
});

/* ==================== A. 短信通知栏实时落库 ==================== */

describe('L-B 短信通知落库（capability unsupported 短路入口）', () => {
  it('首轮播种不落库；指纹未变不做；变化后逐条 addSms（notif: 前缀/号码/正文/canonical 两列）且 emit 只一次', async () => {
    const monitor = makeMonitor(CAPS_SMS_UNSUPPORTED);
    await monitor.getCapabilities(); // 快照入缓存 ⇒ checkSmsState 走 unsupported 短路
    adbState.execCmds.length = 0;
    const smsArrived: unknown[] = [];
    monitor.on('smsArrived', (data) => smsArrived.push(data));

    adbState.notifDumpOut = a9Dump();
    await expect(monitor.checkSmsState(USB)).resolves.toBe(false); // 首轮只播种
    expect(dbSpy.addSms).not.toHaveBeenCalled();
    expect(adbState.execCmds.filter((c) => c.includes('content://sms'))).toHaveLength(0); // 不发注定失败的查询

    await expect(monitor.checkSmsState(USB)).resolves.toBe(false); // 指纹未变 ⇒ 不做
    expect(dbSpy.addSms).not.toHaveBeenCalled();

    // 新通知入栏 ⇒ 指纹变化 ⇒ 两条全部尝试（旧条本应由 addSms android_id 去重兜住，
    // 本 mock 恒 isNew=true ⇒ 两条都进 newItems，这里只钉形状与「每条恰好一闸」）
    adbState.notifDumpOut = `${a9Dump()}\n${a9Dump(1296, '13900000001', '第二条来了')}`;
    await expect(monitor.checkSmsState(USB)).resolves.toBe(true);
    expect(dbSpy.addSms).toHaveBeenCalledTimes(2);
    const rows = dbSpy.addSms.mock.calls.map((c) => c[0] as Record<string, unknown>);
    for (const row of rows) {
      expect(String(row.android_id)).toMatch(/^notif:[0-9a-f]{16}$/);
      expect(row.direction).toBe('接收');
      expect(row.device_id).toBe(USB);
      expect(row.physical_device_id).toBe(CANON);
      expect(row.identity_epoch).toBe(3);
      expect(String(row.time)).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }
    expect(rows[0].number).toBe('13900000000');
    expect(rows[0].content).toBe('收到了谢谢');
    expect(rows[1].number).toBe('13900000001');
    expect(rows[1].content).toBe('第二条来了');

    // emit 只在有新行时一次，payload = pickLatest（数字 id 更大的第二条）
    expect(smsArrived).toHaveLength(1);
    expect(smsArrived[0]).toEqual({ number: '13900000001', content: '第二条来了', isNew: true });
  });

  it('android_id 与 notifAndroidId 纯函数逐字节同源（sha1 前 16 hex 结构串）', async () => {
    const monitor = makeMonitor(CAPS_SMS_UNSUPPORTED);
    await monitor.getCapabilities();
    await monitor.checkSmsViaNotification(USB); // 空 dump ⇒ 播种 ''（合法指纹）
    adbState.notifDumpOut = a9Dump(1300, '13900000009', '同源核对');
    await monitor.checkSmsViaNotification(USB);
    const row = dbSpy.addSms.mock.calls[0][0] as Record<string, unknown>;
    const expectHash = createHash('sha1')
      .update(
        JSON.stringify(['com.android.mms', '0|com.android.mms|1300|null|10048', '13900000009', '同源核对']),
        'utf8',
      )
      .digest('hex')
      .slice(0, 16);
    expect(row.android_id).toBe(`notif:${expectHash}`);
    // 与模块唯一出处函数完全一致（deviceMonitor 内不得另算）
    expect(row.android_id).toBe(
      notifAndroidId({
        pkg: 'com.android.mms',
        key: '0|com.android.mms|1300|null|10048',
        title: '13900000009',
        text: '同源核对',
        ticker: '13900000009: 同源核对',
      }),
    );
  });

  it('isNew=false（addSms 去重命中）⇒ 无 push/forward/court/emit；指纹已推进 ⇒ 同 dump 不再烧库', async () => {
    const monitor = makeMonitor(CAPS_SMS_UNSUPPORTED);
    await monitor.getCapabilities();
    dbSpy.addSms.mockImplementationOnce(() => ({ id: 99, isNew: false }));
    await monitor.checkSmsViaNotification(USB); // 播种空 dump
    adbState.notifDumpOut = a9Dump();
    const smsArrived: unknown[] = [];
    monitor.on('smsArrived', (d) => smsArrived.push(d));
    await expect(monitor.checkSmsViaNotification(USB)).resolves.toBe(false);
    await flushAsync();
    expect(dbSpy.addSms).toHaveBeenCalledTimes(1);
    expect(pushSpy.pushNotification).not.toHaveBeenCalled();
    expect(pushSpy.forwardSmsViaRules).not.toHaveBeenCalled();
    expect(courtSpy.processSmsCourtLinks).not.toHaveBeenCalled();
    expect(smsArrived).toHaveLength(0);
    // 双闸第一闸：指纹已推进 ⇒ 同 dump 再来连 addSms 都不发
    dbSpy.addSms.mockClear();
    await expect(monitor.checkSmsViaNotification(USB)).resolves.toBe(false);
    expect(dbSpy.addSms).not.toHaveBeenCalled();
  });

  it('批内一条 addSms 抛错 ⇒ 指纹不推进、下轮重试整批；成功行由第二闸吸收不重复推送（P2-4）', async () => {
    const monitor = makeMonitor(CAPS_SMS_UNSUPPORTED);
    await monitor.getCapabilities();
    await monitor.checkSmsViaNotification(USB); // 播种：空 dump ⇒ ''（合法指纹）
    adbState.notifDumpOut = `${a9Dump(1500, '13900000040', '第一条')}\n${a9Dump(1501, '13900000041', '第二条')}`;

    // 轮1：第一条成功、第二条抛错 ⇒ 整批不推进（旧实现在落库前推进，抛错行被
    // 「指纹相同 ⇒ 不做」永久挡住，注释里的「下一轮仍会再试」是谎）
    dbSpy.addSms
      .mockImplementationOnce(() => ({ id: 21, isNew: true }))
      .mockImplementationOnce(() => { throw new Error('db busy'); });
    const smsArrived: unknown[] = [];
    monitor.on('smsArrived', (d) => smsArrived.push(d));
    await expect(monitor.checkSmsViaNotification(USB)).resolves.toBe(true);
    await flushAsync();
    expect(monitor.lastNotifFingerprint).toBe('');
    expect(smsArrived).toHaveLength(1); // 成功那条是事实：照常 emit + 三连
    expect(pushSpy.pushNotification).toHaveBeenCalledTimes(1);

    // 轮2：同 dump 重试整批——第一条命中 android_id 去重（isNew=false ⇒ 不重复 push），
    // 第二条这次写成功
    dbSpy.addSms.mockClear();
    pushSpy.pushNotification.mockClear();
    dbSpy.addSms
      .mockImplementationOnce(() => ({ id: 5, isNew: false }))
      .mockImplementationOnce(() => ({ id: 22, isNew: true }));
    await expect(monitor.checkSmsViaNotification(USB)).resolves.toBe(true);
    await flushAsync();
    expect(dbSpy.addSms).toHaveBeenCalledTimes(2); // 两条都重试到了
    expect(pushSpy.pushNotification).toHaveBeenCalledTimes(1); // 只有补写那条触发三连
    expect(smsArrived).toHaveLength(2);

    // 轮3：全批成功后指纹已推进 ⇒ 同 dump 不再烧库
    dbSpy.addSms.mockClear();
    await expect(monitor.checkSmsViaNotification(USB)).resolves.toBe(false);
    expect(dbSpy.addSms).not.toHaveBeenCalled();
  });

  it('新行 ⇒ pushNotification(💬)/forwardSmsViaRules/processSmsCourtLinks 同组动作全部接线（serial 同源）', async () => {
    const monitor = makeMonitor(CAPS_SMS_UNSUPPORTED);
    await monitor.getCapabilities();
    await monitor.checkSmsViaNotification(USB); // 播种
    adbState.notifDumpOut = a9Dump(1301, '13900000010', '法院送达链接 https://zxfw.court.gov.cn/x');
    await expect(monitor.checkSmsViaNotification(USB)).resolves.toBe(true);
    await flushAsync();
    expect(pushSpy.pushNotification).toHaveBeenCalledTimes(1);
    const [title, dict] = pushSpy.pushNotification.mock.calls[0] as [string, Record<string, string>];
    expect(title).toBe('💬 短信消息');
    expect(dict['设备']).toBe(USB); // resolveDeviceLabel mock 返回 null ⇒ 退 serial
    expect(dict['方向']).toBe('接收');
    expect(dict['号码']).toBe('13900000010');
    expect(dict['短信内容']).toContain('zxfw.court.gov.cn');
    expect(pushSpy.forwardSmsViaRules).toHaveBeenCalledWith(
      USB,
      '13900000010',
      expect.stringContaining('法院送达链接'),
    );
    // processCourtLinks 第 4 参是事件回调（既有形状），只钉前三参同源
    const courtCall = courtSpy.processSmsCourtLinks.mock.calls[0] as unknown[];
    expect(courtCall[0]).toBe(21); // addSms mock 返回的 row.id
    expect(courtCall[1]).toContain('法院送达链接');
    expect(courtCall[2]).toBe(USB);
  });

  it('联系人名绝不伪造成号码：title=人名 ⇒ number=未知；正文仍取 text', async () => {
    const monitor = makeMonitor(CAPS_SMS_UNSUPPORTED);
    await monitor.getCapabilities();
    await monitor.checkSmsViaNotification(USB); // 播种
    adbState.notifDumpOut = [
      'NotificationRecord(0x1: pkg=com.android.mms user=UserHandle{0} id=50 tag=null key=0|com.android.mms|50|null|10048: N())',
      '  android.title=String (张三丰)',
      '  android.text=String (晚上吃饭)',
      '  tickerText=null',
    ].join('\n');
    await expect(monitor.checkSmsViaNotification(USB)).resolves.toBe(true);
    const row = dbSpy.addSms.mock.calls[0][0] as Record<string, unknown>;
    expect(row.number).toBe('未知');
    expect(row.content).toBe('晚上吃饭');
  });

  it('text 为空 ⇒ 正文取 ticker 并剥「号码: 」前缀；号码自 ticker 前缀', async () => {
    const monitor = makeMonitor(CAPS_SMS_UNSUPPORTED);
    await monitor.getCapabilities();
    await monitor.checkSmsViaNotification(USB); // 播种
    adbState.notifDumpOut = [
      'NotificationRecord(0x1: pkg=com.android.mms user=UserHandle{0} id=51 tag=null key=0|com.android.mms|51|null|10048: N())',
      '  android.title=null',
      '  android.text=null',
      '  tickerText=13900000011: 只有ticker的短信',
    ].join('\n');
    await expect(monitor.checkSmsViaNotification(USB)).resolves.toBe(true);
    const row = dbSpy.addSms.mock.calls[0][0] as Record<string, unknown>;
    expect(row.number).toBe('13900000011');
    expect(row.content).toBe('只有ticker的短信');
  });

  it('非短信包通知变化绝不落库；剥尽后无正文（纯号码前缀 ticker）不写假短信', async () => {
    const monitor = makeMonitor(CAPS_SMS_UNSUPPORTED);
    await monitor.getCapabilities();
    await monitor.checkSmsViaNotification(USB); // 播种
    adbState.notifDumpOut = [
      'NotificationRecord(0x1: pkg=com.tencent.mm user=UserHandle{0} id=9 key=0|com.tencent.mm|9|null|10086: N())',
      '  android.text=String (微信消息)',
      'NotificationRecord(0x2: pkg=com.android.mms user=UserHandle{0} id=10 key=0|com.android.mms|10|null|10048: N())',
      '  android.text=null',
      '  tickerText=13900000012: ',
    ].join('\n');
    await expect(monitor.checkSmsViaNotification(USB)).resolves.toBe(false);
    expect(dbSpy.addSms).not.toHaveBeenCalled();
    expect(adbState.notifCalls).toBeGreaterThan(0); // 确实跑过解析，不是压根没进通知路径
  });

  it('无可用通道（null serial）：不发 dumpsys、不落库、不播种（下轮再来）', async () => {
    const monitor = makeMonitor(CAPS_SMS_UNSUPPORTED);
    await monitor.getCapabilities();
    adbState.notifDumpOut = a9Dump();
    await expect(monitor.checkSmsViaNotification(null)).resolves.toBe(false);
    expect(monitor.lastNotifFingerprint).toBeNull();
    expect(adbState.notifCalls).toBe(0);
    expect(monitor.currentSerial).toBe(USB); // 只是直传 null 的入口守卫；poll 路径不受影响
  });
});

describe('L-B 短信 fallback 触发面放宽（未接线 capability 也生效）', () => {
  it('SecurityException / Error while accessing provider ⇒ 转通知栏（旧实现的黑洞）', async () => {
    for (const errText of [
      'content query exception: java.lang.SecurityException: Permission Denial: reading com.android.providers.telephony.SmsProvider uri content://sms/',
      'Error while accessing provider: sms',
    ]) {
      adbState.rowsByUri.clear();
      adbState.notifDumpOut = ''; // 每轮从空通知栏开始（否则上一轮的 a9Dump 会被新实例播种吃掉）
      dbSpy.addSms.mockClear();
      const monitor = makeMonitor(null); // 红线回归面：无探测端口，放宽照样生效
      adbState.rowsByUri.set('content://sms', errText);
      await monitor.checkSmsState(USB); // 首轮：查询失败文本 ⇒ 通知栏播种（空 dump）
      adbState.notifDumpOut = a9Dump(1400, '13900000013', '放宽触发');
      await expect(monitor.checkSmsState(USB)).resolves.toBe(true);
      expect(dbSpy.addSms).toHaveBeenCalledTimes(1);
      const row = dbSpy.addSms.mock.calls[0][0] as Record<string, unknown>;
      expect(String(row.android_id)).toMatch(/^notif:/);
      expect(row.content).toBe('放宽触发');
    }
  });

  it('对照红线：Row:0 成功路径不变——有行时绝不走通知栏 dumpsys', async () => {
    const monitor = makeMonitor(null);
    adbState.rowsByUri.set('content://sms', 'Row: 0 _id=42');
    await expect(monitor.checkSmsState(USB)).resolves.toBe(false); // lastSmsId 播种
    expect(adbState.notifCalls).toBe(0);
    adbState.rowsByUri.set(
      'content://sms',
      'Row: 0 _id=43, date=1700000000000, type=1, address=13900000000, body=真短信',
    );
    await expect(monitor.checkSmsState(USB)).resolves.toBe(true);
    expect(adbState.notifCalls).toBe(0); // 正路一条通知 dumpsys 都不发
    const row = dbSpy.addSms.mock.calls[0][0] as Record<string, unknown>;
    expect(row.android_id).toBe('43'); // provider 行保持纯数字 _id（notif:/live: 前缀只属兜底）
  });
});

/* ==================== A2. 短信副作用单源（L-B 评审轮 P1-3） ==================== */

describe('L-B 短信三连 _afterNewSms 单源（provider 链与通知链同输入 ⇒ 同组参数）', () => {
  /** 摘走三连调用快照并清零（addSms 一并清），供跨链对拍 */
  function takeSnapshot() {
    const push = pushSpy.pushNotification.mock.calls
      .filter((c) => c[0] === '💬 短信消息')
      .map((c) => [c[0] as string, { ...(c[1] as Record<string, string>) }] as [string, Record<string, string>]);
    const fwd = pushSpy.forwardSmsViaRules.mock.calls.map((c) => c.slice());
    const court = courtSpy.processSmsCourtLinks.mock.calls.map((c) => [c[0], c[1], c[2]]);
    pushSpy.pushNotification.mockClear();
    pushSpy.forwardSmsViaRules.mockClear();
    courtSpy.processSmsCourtLinks.mockClear();
    dbSpy.addSms.mockClear();
    return { push, fwd, court };
  }

  const notifBlock = (id: number, title: string, text: string) => [
    `NotificationRecord(0x1: pkg=com.android.mms user=UserHandle{0} id=${id} tag=null key=0|com.android.mms|${id}|null|10048: N())`,
    `  android.title=String (${title})`,
    `  android.text=String (${text})`,
    '  tickerText=null',
  ].join('\n');

  /** 通知链：unsupported 短路入口，播种后一条新通知入库 */
  async function notificationChain(id: number, title: string, text: string) {
    const monitor = makeMonitor(CAPS_SMS_UNSUPPORTED);
    await monitor.getCapabilities();
    await monitor.checkSmsViaNotification(USB); // 首轮播种（空 dump ⇒ 不触发三连）
    adbState.notifDumpOut = notifBlock(id, title, text);
    await expect(monitor.checkSmsViaNotification(USB)).resolves.toBe(true);
    await flushAsync();
    return monitor;
  }

  /** provider 链：直接驱动 fetchAndSaveSmsLog（正路方法，无能力面依赖） */
  async function providerChain(row: string) {
    adbState.rowsByUri.set('content://sms', row);
    const monitor = makeMonitor(null);
    expect(await monitor.fetchAndSaveSmsLog(USB)).toBe(true);
    await flushAsync();
    return monitor;
  }

  it('号码判不出 + 无展示时间 ⇒ 两链 push/forward/court 参数逐项全等（时间同走 helper 兜底）', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_CLOCK);
    // provider：address 空 ⇒ DB 落 '未知'、forward 归一 ''；date 空 ⇒ 无 formatted_display_time
    // ⇒ helper 兜底 toLocaleString；type=1 ⇒ 方向 接收（与通知链固定方向对齐）
    await providerChain('Row: 0 _id=55, date=, type=1, address=, body=你好');
    const a = takeSnapshot();
    // 通知链：title 是人名 ⇒ 红线不伪造号码 ⇒ '未知'；时间同为兜底（同一假时钟）
    await notificationChain(405, '张三', '你好');
    const b = takeSnapshot();

    expect(a.push).toHaveLength(1);
    expect(b.push).toEqual(a.push); // 设备/方向/号码/短信内容/时间 五字段全等
    expect(b.fwd).toEqual(a.fwd);   // '未知' 不伪装号码 ⇒ forward 键 ''
    expect(b.court).toEqual(a.court);
    expect(a.push[0][1]['号码']).toBe('未知');
    expect(a.fwd[0]).toEqual([USB, '', '你好']);
    expect(a.court[0]).toEqual([21, '你好', USB]); // addSms mock 的 row.id 两链同源
  });

  it('真实号码 ⇒ 两链 push 号码与 forward 键原样一致（归一只针对「未知」/空）', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_CLOCK);
    await providerChain('Row: 0 _id=56, date=, type=1, address=13900000060, body=收到');
    const a = takeSnapshot();
    await notificationChain(406, '13900000060', '收到');
    const b = takeSnapshot();
    expect(a.push[0][1]['号码']).toBe('13900000060');
    expect(b.push).toEqual(a.push);
    expect(b.fwd).toEqual(a.fwd);
    expect(a.fwd[0]).toEqual([USB, '13900000060', '收到']);
    expect(b.court).toEqual(a.court);
  });

  it('时间由调用方传（既定口径）：provider 有 date ⇒ zh-CN 展示串；通知链 ⇒ 落库当刻串', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_CLOCK);
    await providerChain('Row: 0 _id=58, date=1700000000000, type=1, address=13900000061, body=旧链时间');
    const a = takeSnapshot();
    expect(a.push[0][1]['时间']).toBe(new Date(1700000000000).toLocaleString('zh-CN'));
    await notificationChain(407, '13900000061', '旧链时间');
    const b = takeSnapshot();
    expect(b.push[0][1]['时间']).toBe(new Date().toLocaleString()); // 同一假时钟下的「现在」
    expect(b.push[0][1]['号码']).toBe(a.push[0][1]['号码']); // 除时间外其余字段对齐
    expect(b.push[0][1]['设备']).toBe(a.push[0][1]['设备']);
  });

  it('接线守卫：两链的 isNew 分支都经由 _afterNewSms（三连不得有第三处复刻）', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_CLOCK);
    adbState.rowsByUri.set('content://sms', 'Row: 0 _id=59, date=, type=1, address=13900000062, body=走单源');
    const monA = makeMonitor(null);
    const spyA = vi.spyOn(monA as any, '_afterNewSms');
    await monA.fetchAndSaveSmsLog(USB);
    expect(spyA).toHaveBeenCalledTimes(1);
    expect(spyA.mock.calls[0][0]).toBe(USB);
    expect(spyA.mock.calls[0][1]).toMatchObject({
      id: 21,
      number: '13900000062',
      content: '走单源',
      direction: '接收',
    });
    expect((spyA.mock.calls[0][1] as Record<string, unknown>).displayTime).toBeUndefined(); // provider 无 date ⇒ 交给 helper 兜底

    const fresh = makeMonitor(CAPS_SMS_UNSUPPORTED);
    await fresh.getCapabilities();
    await fresh.checkSmsViaNotification(USB); // 播种
    const spyFresh = vi.spyOn(fresh as any, '_afterNewSms');
    adbState.notifDumpOut = notifBlock(410, '13900000065', '全新实例重放');
    await fresh.checkSmsViaNotification(USB);
    expect(spyFresh).toHaveBeenCalledTimes(1);
    expect(spyFresh.mock.calls[0][0]).toBe(USB);
    expect(spyFresh.mock.calls[0][1]).toMatchObject({
      id: 21,
      number: '13900000065',
      content: '全新实例重放',
      direction: '接收',
      displayTime: new Date().toLocaleString(),
    });
  });

  it('push 落空不阻断 forward/court；forward/court 异常被 catch 吞——两链同纪律（同一出处）', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_CLOCK);
    pushSpy.pushNotification.mockRejectedValueOnce(new Error('push down'));
    await providerChain('Row: 0 _id=60, date=, type=1, address=13900000066, body=抗抖动A');
    expect(pushSpy.forwardSmsViaRules).toHaveBeenCalledTimes(1); // push 挂了 forward 照走
    expect(courtSpy.processSmsCourtLinks).toHaveBeenCalledTimes(1);

    pushSpy.pushNotification.mockRejectedValueOnce(new Error('push down'));
    courtSpy.processSmsCourtLinks.mockRejectedValueOnce(new Error('court down'));
    await notificationChain(411, '13900000067', '抗抖动B');
    expect(pushSpy.forwardSmsViaRules).toHaveBeenCalledTimes(2);
    expect(courtSpy.processSmsCourtLinks).toHaveBeenCalledTimes(2); // court 抛错只进 console.error
    expect(dbSpy.addSms).toHaveBeenCalledTimes(2); // 两链各 1 行，抛错不回滚落库
  });
});

/* ==================== B. 通话 IDLE 兜底话单 ==================== */

const T0 = new Date('2026-11-12T08:00:00.000Z').getTime();

function ringingDump(number = '13900000000') {
  return `Phone Id=0\n  mCallState=1\n  mCallIncomingNumber=${number}\nPhone Id=1\n  mCallState=0\n  mCallIncomingNumber=`;
}
function offhookDump(number = '13900000000', foreground = 2) {
  return `Phone Id=0\n  mCallState=2\n  mCallIncomingNumber=${number}\n  mForegroundCallState=${foreground}\nPhone Id=1\n  mCallState=0`;
}
function idleDump() {
  return 'Phone Id=0\n  mCallState=0\n  mCallIncomingNumber=\nPhone Id=1\n  mCallState=0\n  mCallIncomingNumber=';
}

describe('L-B 通话兜底（capability callLogHistory=unsupported）', () => {
  it('呼入完整链：ringing→offhook→IDLE ⇒ live:<startMs> 兜底行（方向/号码/时长/时间/canonical），无双 emit，清账', async () => {
    const monitor = makeMonitor(CAPS_CALLS_UNSUPPORTED);
    await monitor.getCapabilities();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const callEvents: unknown[][] = [];
    monitor.on('callStateChanged', (state, data) => callEvents.push([state, data]));

    // 先 idle 一轮：初始 IDLE 静默播种，不建账不发射
    adbState.dumpsysOut = idleDump();
    await expect(monitor.checkCallState(USB)).resolves.toBe(false);
    expect(monitor.liveCall).toBeNull();

    // T0+10s ringing ⇒ 建账
    vi.setSystemTime(T0 + 10_000);
    adbState.dumpsysOut = ringingDump();
    await expect(monitor.checkCallState(USB)).resolves.toBe(true);
    expect(monitor.liveCall).toMatchObject({
      startMs: T0 + 10_000,
      incomingNumber: '13900000000',
      sawRinging: true,
      sawDialing: false,
      offhookAtMs: null,
    });

    // T0+15s offhook（mForegroundCallState=2=HOLDING，非去电证据）
    vi.setSystemTime(T0 + 15_000);
    adbState.dumpsysOut = offhookDump();
    await expect(monitor.checkCallState(USB)).resolves.toBe(true);
    expect(monitor.liveCall).toMatchObject({ offhookAtMs: T0 + 15_000, sawDialing: false });

    // T0+75s IDLE ⇒ 兜底（fetch 被 L-A unsupported 短路必 false ⇒ 不烧 content query）
    vi.setSystemTime(T0 + 75_000);
    adbState.dumpsysOut = idleDump();
    await expect(monitor.checkCallState(USB)).resolves.toBe(true);
    await flushAsync();

    expect(dbSpy.addCall).toHaveBeenCalledTimes(1);
    expect(adbState.execCmds.filter((c) => c.includes('content://call_log'))).toHaveLength(0);
    const row = dbSpy.addCall.mock.calls[0][0] as Record<string, unknown>;
    expect(row.android_id).toBe(`live:${T0 + 10_000}`);
    expect(row.direction).toBe('呼入');
    expect(row.number).toBe('13900000000');
    expect(row.duration).toBe('0:01:00'); // offhook(T0+15s) → now(T0+75s)
    expect(row.time).toBe(new Date(T0 + 10_000).toISOString());
    expect(row.device_id).toBe(USB);
    expect(row.physical_device_id).toBe(CANON);
    expect(row.identity_epoch).toBe(3);
    expect(row.recording_file).toBeNull();

    expect(monitor.liveCall).toBeNull(); // 收尾即清账
    expect((monitor as any).lastCallData).toEqual({
      direction: '呼入',
      number: '13900000000',
      duration: '0:01:00',
      time: new Date(T0 + 10_000).toISOString(),
      android_id: `live:${T0 + 10_000}`,
      isNew: true,
    });

    // 事件链：(1) (2) (0,data) 各一次，**无双 emit**（兜底复用既有那次 IDLE 发射）
    expect(callEvents.map((e) => e[0])).toEqual([1, 2, 0]);
    expect(callEvents[2][1]).toBe((monitor as any).lastCallData);
    expect(pushSpy.pushNotification).toHaveBeenCalledTimes(1);
    const [title, dict] = pushSpy.pushNotification.mock.calls[0] as [string, Record<string, string>];
    expect(title).toBe('📞 通话记录');
    expect(dict['方向']).toBe('呼入');
    expect(dict['号码']).toBe('13900000000');
    expect(dict['时长']).toBe('0:01:00');

    // 重复 IDLE（无新账）⇒ 不再写不再发
    vi.setSystemTime(T0 + 80_000);
    await expect(monitor.checkCallState(USB)).resolves.toBe(false);
    expect(dbSpy.addCall).toHaveBeenCalledTimes(1);
    expect(callEvents).toHaveLength(3);
  });

  it('去电（mForegroundCallState=3=AOSP DIALING）⇒ 呼出；未接来电（仅 ringing 无 offhook）⇒ 未接且时长 0:00:00（用户报修③ 2026-11-13）', async () => {
    const monitor = makeMonitor(CAPS_CALLS_UNSUPPORTED);
    await monitor.getCapabilities();
    vi.useFakeTimers();
    vi.setSystemTime(T0);

    // 去电：首见即 offhook + foreground=3（PreciseCallState.DIALING），无 incoming number ⇒ 未知
    adbState.dumpsysOut = 'mCallState=2\nmForegroundCallState=3\nmCallIncomingNumber=';
    await monitor.checkCallState(USB);
    vi.setSystemTime(T0 + 40_000);
    await monitor.checkCallState(USB); // 在途（同值）不建第二账
    adbState.dumpsysOut = idleDump();
    await monitor.checkCallState(USB);
    let row = dbSpy.addCall.mock.calls[0] as [Record<string, unknown>];
    expect(row[0].direction).toBe('呼出');
    expect(row[0].number).toBe('未知');
    expect(row[0].duration).toBe('0:00:40'); // offhook=T0 → now=T0+40s
    expect(monitor.liveCall).toBeNull();

    // 未接来电：ringing→IDLE 无 offhook ⇒ 方向「未接」（旧口径误记「呼入」，2026-11-13 改），
    // 时长定格 0:00:00（振铃不是通话）；time/android_id 仍取振铃起点（不变量）
    dbSpy.addCall.mockClear();
    vi.setSystemTime(T0 + 100_000);
    adbState.dumpsysOut = ringingDump('13900000020');
    await monitor.checkCallState(USB);
    vi.setSystemTime(T0 + 106_000);
    adbState.dumpsysOut = idleDump();
    await monitor.checkCallState(USB);
    row = dbSpy.addCall.mock.calls[0] as [Record<string, unknown>];
    expect(row[0].direction).toBe('未接');
    expect(row[0].number).toBe('13900000020');
    expect(row[0].duration).toBe('0:00:00');
    expect(row[0].time).toBe(new Date(T0 + 100_000).toISOString());
    expect(String(row[0].android_id)).toBe(`live:${T0 + 100_000}`);
    // 推送形状同口径（isNew ⇒ pushNotification 方向「未接」时长 0:00:00）
    expect((monitor as any).lastCallData).toMatchObject({ direction: '未接', duration: '0:00:00' });
    const [pushTitle, pushDict] = pushSpy.pushNotification.mock.calls.at(-1) as [string, Record<string, string>];
    expect(pushTitle).toBe('📞 通话记录');
    expect(pushDict['方向']).toBe('未接');
    expect(pushDict['时长']).toBe('0:00:00');
  });

  it('仅 offhook、无 ringing 也无 dialing（foreground=1 是 ACTIVE 非 DIALING）⇒ 方向未知；offhook 不是方向证据（P1-1/P1-2）', async () => {
    const monitor = makeMonitor(CAPS_CALLS_UNSUPPORTED);
    await monitor.getCapabilities();
    vi.useFakeTimers();
    vi.setSystemTime(T0);

    // 首见即通话中：mCallState=2 + foreground=1（已接通）。旧实现把它当「去电证据」
    // 写成呼出（P1-1：1=ACTIVE 不是 DIALING；P1-2：offhook 本身也不作方向证据）。
    adbState.dumpsysOut = 'mCallState=2\nmForegroundCallState=1\nmCallIncomingNumber=13900000030';
    await monitor.checkCallState(USB);
    expect(monitor.liveCall).toMatchObject({ sawRinging: false, sawDialing: false, offhookAtMs: T0 });

    vi.setSystemTime(T0 + 50_000);
    adbState.dumpsysOut = idleDump();
    await monitor.checkCallState(USB);
    await flushAsync();
    const row = dbSpy.addCall.mock.calls[0] as [Record<string, unknown>];
    expect(row[0].direction).toBe('未知');
    expect(row[0].number).toBe('13900000030'); // 号码照记：未知只限方向口径
    expect(row[0].duration).toBe('0:00:50'); // 时长口径不变：offhook(T0)→now(T0+50s)
    expect(String(row[0].android_id)).toBe(`live:${T0}`);
  });

  it('ringing 时号码为空、offhook 才回填 ⇒ 兜底行拿到回填号码（非空才覆盖纪律）', async () => {
    const monitor = makeMonitor(CAPS_CALLS_UNSUPPORTED);
    await monitor.getCapabilities();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    adbState.dumpsysOut = ringingDump('');
    await monitor.checkCallState(USB);
    expect(monitor.liveCall).toMatchObject({ incomingNumber: null });
    vi.setSystemTime(T0 + 3_000);
    adbState.dumpsysOut = offhookDump('13900000021');
    await monitor.checkCallState(USB);
    expect(monitor.liveCall).toMatchObject({ incomingNumber: '13900000021' });
    vi.setSystemTime(T0 + 30_000);
    adbState.dumpsysOut = idleDump();
    await monitor.checkCallState(USB);
    const row = dbSpy.addCall.mock.calls[0] as [Record<string, unknown>];
    expect(row[0].number).toBe('13900000021');
    expect(row[0].direction).toBe('呼入'); // sawRinging 粘真优先（offhook 不洗掉呼入证据）
  });

  it('fetched=true（真话单到手）⇒ 零兜底行，只清账（provider 行 android_id 非 live:）', async () => {
    const monitor = makeMonitor(CAPS_ALL_SUPPORTED); // supported ⇒ fetch 真跑 content query
    await monitor.getCapabilities();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    adbState.rowsByUri.set(
      'content://call_log/calls',
      'Row: 0 _id=777, date=1700000000000, type=2, number=13900000000, duration=42',
    );
    adbState.dumpsysOut = ringingDump();
    await monitor.checkCallState(USB);
    expect(monitor.liveCall).not.toBeNull();
    adbState.dumpsysOut = idleDump();
    await monitor.checkCallState(USB);
    expect(monitor.liveCall).toBeNull();
    expect(dbSpy.addCall).toHaveBeenCalledTimes(1); // 只有 provider 行，无兜底第二行
    expect(adbState.telecomCalls).toBe(0); // A1 红线：真话单到手（supported 正路）绝不烧 telecom
    const row = dbSpy.addCall.mock.calls[0][0] as Record<string, unknown>;
    expect(row.android_id).toBe('777');
    expect(String(row.android_id)).not.toMatch(/^live:/);
    expect(row.direction).toBe('呼出'); // type=2 经 parseCallLog 既有口径
  });

  it.each([
    { name: 'supported + fetch 失败 ⇒ 不兜底（保留现有重试语义，防与真实话单重复）', probeCaps: CAPS_ALL_SUPPORTED },
    { name: 'unknown（全证据缺失）⇒ fail-open 不兜底', probeCaps: CAPS_ALL_UNKNOWN },
    { name: '未接线 capabilityProbe ⇒ 行为逐字节不变（红线）', probeCaps: null },
  ])('$name', async ({ probeCaps }) => {
    const monitor = makeMonitor(probeCaps);
    if (probeCaps) await monitor.getCapabilities();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    adbState.dumpsysOut = ringingDump();
    await monitor.checkCallState(USB);
    expect(monitor.liveCall).not.toBeNull(); // 旁账照记（不消费能力面）
    adbState.dumpsysOut = idleDump();
    await monitor.checkCallState(USB); // fetch false（无 Row:0），但不兜底
    expect(dbSpy.addCall).not.toHaveBeenCalled();
    expect(monitor.liveCall).toBeNull(); // 账照样清，不污染下一通
  });

  it('supported 下 fetch 真失败保留现有发射行为：IDLE 事件照常带出 lastCallData=null（兜底未写）', async () => {
    const monitor = makeMonitor(CAPS_ALL_SUPPORTED);
    await monitor.getCapabilities();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const events: unknown[][] = [];
    monitor.on('callStateChanged', (state, data) => events.push([state, data]));
    adbState.dumpsysOut = ringingDump();
    await monitor.checkCallState(USB);
    adbState.dumpsysOut = idleDump();
    await monitor.checkCallState(USB);
    expect(events.map((e) => e[0])).toEqual([1, 0]);
    expect(events[1][1]).toBeNull(); // 构造函数初始 lastCallData=null，兜底没碰它
    // fetch 确实烧了一次 content query（supported 的正路，没被 L-A 短路）
    expect(adbState.execCmds.filter((c) => c.includes('content://call_log'))).toHaveLength(1);
  });

  it('无通道收尾（serial=null）⇒ 台账清空但不写 device_id NULL 行（T5b2 P2-4 同纪律）', async () => {
    const monitor = makeMonitor(CAPS_CALLS_UNSUPPORTED);
    await monitor.getCapabilities();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    adbState.dumpsysOut = ringingDump();
    await monitor.checkCallState(USB);
    expect(monitor.liveCall).not.toBeNull();
    await monitor._finalizeLiveCall(null, false); // 模拟 fetch 与收尾跨通道切换（A1 起 async；无 serial 守卫在同步段提前返回，零 telecom）
    expect(monitor.liveCall).toBeNull();
    expect(dbSpy.addCall).not.toHaveBeenCalled();
    expect(adbState.telecomCalls).toBe(0); // 无通道绝不烧 telecom 读取
  });

  it('台账旁路不碰活动判定语义：在途=活动、IDLE 稳态=不活动（自适应节奏输入零变化）', async () => {
    const monitor = makeMonitor(CAPS_CALLS_UNSUPPORTED);
    await monitor.getCapabilities();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    adbState.dumpsysOut = ringingDump();
    await expect(monitor.checkCallState(USB)).resolves.toBe(true); // 翻 1
    await expect(monitor.checkCallState(USB)).resolves.toBe(true); // 同值在途仍算活动
    adbState.dumpsysOut = idleDump();
    await expect(monitor.checkCallState(USB)).resolves.toBe(true); // 挂断翻转
    await expect(monitor.checkCallState(USB)).resolves.toBe(false); // IDLE 稳态
  });
});

/* ==================== B+. 呼出修复（任务书 §4 任务 2，2026-11-13） ==================== */

/** A9/MIUI 真机形态：provider 前缀报错 + SecurityException 权限拒绝（归类第一分支胜出） */
const DENY_CALL_LOG_OUTPUT =
  'Error while accessing provider:call_log\njava.lang.SecurityException: Permission Denial: access to content://call_log/calls requires android.permission.READ_CALL_LOG';
/** provider 报错但非权限成因 ⇒ 不记证据旗标（防过度触发，保留重试语义） */
const PROVIDER_ERR_CALL_LOG_OUTPUT =
  'Error while accessing provider:call_log\nandroid.database.SQLException: temporary failure';

function stateDump(state: number, number = '') {
  return `Phone Id=0\n  mCallState=${state}\n  mCallIncomingNumber=${number}\nPhone Id=1\n  mCallState=0\n  mCallIncomingNumber=`;
}

describe('L-B 呼出修复（AOSP 3..8 建账 + permission-denied 兜底触发）', () => {
  it.each([
    { state: 3, want: '呼出' },
    { state: 4, want: '未知' },
    { state: 5, want: '未接' }, // ringing 证据（1/5 同权）且从未 offhook ⇒ 未接口径不变
    { state: 6, want: '未知' },
    { state: 7, want: '未知' },
    { state: 8, want: '未知' },
  ])('只观测到 mCallState=$state 的一通电话 ⇒ 建账 + 兜底行照写（方向「$want」）；能力 unknown + 查询 Permission Denial 触发', async ({ state, want }) => {
    const monitor = makeMonitor(CAPS_ALL_UNKNOWN);
    await monitor.getCapabilities();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    adbState.rowsByUri.set('content://call_log/calls', DENY_CALL_LOG_OUTPUT);

    adbState.dumpsysOut = stateDump(state, '13900000040');
    await expect(monitor.checkCallState(USB)).resolves.toBe(true);
    expect(monitor.liveCall).not.toBeNull(); // 呼出修复红线：3..8 不再「无意见」
    if (state === 3) expect(monitor.liveCall).toMatchObject({ sawDialing: true, sawRinging: false, offhookAtMs: null });

    vi.setSystemTime(T0 + 30_000);
    adbState.dumpsysOut = idleDump();
    await expect(monitor.checkCallState(USB)).resolves.toBe(true);

    expect(dbSpy.addCall).toHaveBeenCalledTimes(1);
    const row = dbSpy.addCall.mock.calls[0][0] as Record<string, unknown>;
    expect(String(row.android_id)).toBe(`live:${T0}`);
    expect(row.direction).toBe(want);
    expect(row.number).toBe('13900000040'); // 方向未知≠丢行，号码照记
    expect(row.device_id).toBe(USB);
    expect(monitor.liveCall).toBeNull();
    expect((monitor as any)._lastCallLogPermissionDenied).toBe(false); // 收尾即消费复位
  });

  it('unknown 能力 + query 成功（Row:0）⇒ 只落真话单一行，无 live: 重复兜底（任务书「query 成功不兜底」）', async () => {
    const monitor = makeMonitor(CAPS_ALL_UNKNOWN);
    await monitor.getCapabilities();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    adbState.rowsByUri.set(
      'content://call_log/calls',
      'Row: 0 _id=888, date=1700000000000, type=2, number=13900000041, duration=33',
    );
    adbState.dumpsysOut = stateDump(3);
    await monitor.checkCallState(USB);
    vi.setSystemTime(T0 + 40_000);
    adbState.dumpsysOut = idleDump();
    await monitor.checkCallState(USB);
    expect(dbSpy.addCall).toHaveBeenCalledTimes(1); // 只有 provider 行
    const row = dbSpy.addCall.mock.calls[0][0] as Record<string, unknown>;
    expect(row.android_id).toBe('888');
    expect(String(row.android_id)).not.toMatch(/^live:/);
    expect((monitor as any)._lastCallLogPermissionDenied).toBe(false);
  });

  it('provider-error（非 permission 类）+ unknown ⇒ 不记证据旗标、不兜底（防过度触发，保留重试语义）', async () => {
    const monitor = makeMonitor(CAPS_ALL_UNKNOWN);
    await monitor.getCapabilities();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    adbState.rowsByUri.set('content://call_log/calls', PROVIDER_ERR_CALL_LOG_OUTPUT);
    adbState.dumpsysOut = stateDump(4, '13900000042');
    await monitor.checkCallState(USB);
    vi.setSystemTime(T0 + 20_000);
    adbState.dumpsysOut = idleDump();
    await monitor.checkCallState(USB);
    expect(dbSpy.addCall).not.toHaveBeenCalled();
    expect(monitor.liveCall).toBeNull(); // 账照清
    expect((monitor as any)._lastCallLogPermissionDenied).toBe(false);
  });

  it('证据旗标不跨通话泄漏：A 通 denied（兜底行写入）⇒ B 通 provider-error（不再补行）', async () => {
    const monitor = makeMonitor(CAPS_ALL_UNKNOWN);
    await monitor.getCapabilities();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    adbState.rowsByUri.set('content://call_log/calls', DENY_CALL_LOG_OUTPUT);
    adbState.dumpsysOut = stateDump(3);
    await monitor.checkCallState(USB);
    vi.setSystemTime(T0 + 30_000);
    adbState.dumpsysOut = idleDump();
    await monitor.checkCallState(USB);
    expect(dbSpy.addCall).toHaveBeenCalledTimes(1);

    adbState.rowsByUri.set('content://call_log/calls', PROVIDER_ERR_CALL_LOG_OUTPUT);
    vi.setSystemTime(T0 + 100_000);
    adbState.dumpsysOut = stateDump(3);
    await monitor.checkCallState(USB);
    expect(monitor.liveCall).not.toBeNull();
    vi.setSystemTime(T0 + 120_000);
    adbState.dumpsysOut = idleDump();
    await monitor.checkCallState(USB);
    expect(dbSpy.addCall).toHaveBeenCalledTimes(1); // B 通不因 A 通的 denied 残留而误兜底
  });

  it('仅 offhook（mCallState=2、foreground=1=ACTIVE）、无 ringing/dialing ⇒ 方向「未知」仍写行（用户报修「呼出要有记录」）', async () => {
    const monitor = makeMonitor(CAPS_ALL_UNKNOWN);
    await monitor.getCapabilities();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    adbState.rowsByUri.set('content://call_log/calls', DENY_CALL_LOG_OUTPUT);
    adbState.dumpsysOut = 'mCallState=2\nmForegroundCallState=1\nmCallIncomingNumber=13900000043';
    await monitor.checkCallState(USB);
    expect(monitor.liveCall).toMatchObject({ sawRinging: false, sawDialing: false, offhookAtMs: T0 });
    vi.setSystemTime(T0 + 25_000);
    adbState.dumpsysOut = idleDump();
    await monitor.checkCallState(USB);
    expect(dbSpy.addCall).toHaveBeenCalledTimes(1);
    const row = dbSpy.addCall.mock.calls[0][0] as Record<string, unknown>;
    expect(row.direction).toBe('未知');
    expect(row.number).toBe('13900000043');
    expect(row.duration).toBe('0:00:25'); // offhook 起点照常（未接才 0:00:00）
    expect(String(row.android_id)).toBe(`live:${T0}`);
  });

  it('supported 能力 + 本轮 query 被显式拒绝 ⇒ 仍兜底（任务书 OR 口径：该轮真话单必没落库，补行不重复）【Tom 评审重点】', async () => {
    const monitor = makeMonitor(CAPS_ALL_SUPPORTED);
    await monitor.getCapabilities();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    adbState.rowsByUri.set('content://call_log/calls', DENY_CALL_LOG_OUTPUT);
    adbState.dumpsysOut = ringingDump('13900000044');
    await monitor.checkCallState(USB);
    vi.setSystemTime(T0 + 10_000);
    adbState.dumpsysOut = offhookDump('13900000044', 1);
    await monitor.checkCallState(USB);
    vi.setSystemTime(T0 + 60_000);
    adbState.dumpsysOut = idleDump();
    await monitor.checkCallState(USB);
    expect(dbSpy.addCall).toHaveBeenCalledTimes(1);
    const row = dbSpy.addCall.mock.calls[0][0] as Record<string, unknown>;
    expect(String(row.android_id)).toBe(`live:${T0}`);
    expect(row.direction).toBe('呼入');
    expect(row.duration).toBe('0:00:50'); // offhook(T0+10s)→挂断(T0+60s)
  });

  it('unsupported 能力老场景零回归：query 被短路不烧、permission-denied 旗标不置（兜底走能力分支）', async () => {
    const monitor = makeMonitor(CAPS_CALLS_UNSUPPORTED);
    await monitor.getCapabilities();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    adbState.rowsByUri.set('content://call_log/calls', DENY_CALL_LOG_OUTPUT);
    adbState.dumpsysOut = stateDump(3);
    await monitor.checkCallState(USB);
    vi.setSystemTime(T0 + 30_000);
    adbState.dumpsysOut = idleDump();
    await monitor.checkCallState(USB);
    expect(dbSpy.addCall).toHaveBeenCalledTimes(1); // 兜底行来自能力 unsupported 分支
    const row = dbSpy.addCall.mock.calls[0][0] as Record<string, unknown>;
    expect(row.direction).toBe('呼出');
    expect(adbState.execCmds.filter((c) => c.includes('content://call_log'))).toHaveLength(0);
    expect((monitor as any)._lastCallLogPermissionDenied).toBe(false);
  });
});

/* ==================== C. A1 telecom 方向补全（2026-11-13 任务） ==================== */

/**
 * 本地证据不足的「未知」台账（Jerry A9 呼出场景复刻）：首见即 offhook（mCallState=2、
 * foreground=1=ACTIVE 非 DIALING）⇒ 无 ringing/dialing 证据、无号码（呼出 mCallIncomingNumber 空）。
 * 隔离基线（收口小修 2026-11-13）：建实例后**先挂调用方监听器**、再做一次静默 IDLE
 * 首读（-1→0 产品口径不 emit，钉「初始读数不产假事件」）⇒ 此后 0→2（在途）与 2→0
 * （收尾）两拍必然各 emit 恰一次，不依赖全量运行中前序用例的相对时序。
 * @param {(state: unknown, data: unknown) => void} [onEvent] 在首读之前挂载的
 *   callStateChanged 监听器；不传 ⇒ 行为同旧 helper。
 */
async function unknownDirMonitor(
  onEvent?: (state: unknown, data: unknown) => void,
) {
  const monitor = makeMonitor(CAPS_CALLS_UNSUPPORTED);
  if (onEvent) monitor.on('callStateChanged', onEvent);
  await monitor.getCapabilities();
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  adbState.dumpsysOut = idleDump();
  await monitor.checkCallState(USB); // 基线静默首读（lastCallState -1→0，不 emit）
  adbState.dumpsysOut = 'mCallState=2\nmForegroundCallState=1\nmCallIncomingNumber=';
  await monitor.checkCallState(USB); // 0→2 ⇒ emit(2)
  expect(monitor.liveCall).toMatchObject({ sawRinging: false, sawDialing: false, offhookAtMs: T0 });
  return monitor;
}

describe('A1 telecom 方向补全（兜底收尾一次、只读、失败不阻断）', () => {
  it('呼出链：本地「未知」+ telecom OUTGOING ⇒ 补全「呼出」；号码仍未知、时长/时间/android_id 口径不变、无双 emit（Jerry 28174 场景）', async () => {
    const events: unknown[][] = [];
    const monitor = await unknownDirMonitor((state, data) => events.push([state, data]));
    adbState.telecomDumpOut = `Call TC@7: { endTime: ${T0 + 50_000}, direction: OUTGOING, DisconnectCause LOCAL }`;
    vi.setSystemTime(T0 + 50_000);
    adbState.dumpsysOut = idleDump();
    await expect(monitor.checkCallState(USB)).resolves.toBe(true);
    expect(adbState.telecomCalls).toBe(1);

    expect(dbSpy.addCall).toHaveBeenCalledTimes(1);
    const row = dbSpy.addCall.mock.calls[0][0] as Record<string, unknown>;
    expect(row.direction).toBe('呼出');
    expect(row.number).toBe('未知'); // 红线：dump 里号码被掩码 ⇒ 不解析、不伪造
    expect(row.duration).toBe('0:00:50'); // 时长仍 offhook→now 墙钟（补全只动方向；非未接不归零）
    expect(String(row.android_id)).toBe(`live:${T0}`);
    expect((monitor as any).lastCallData).toMatchObject({ direction: '呼出' });
    // 发射钉（收口小修 2026-11-13 隔离基线）：监听器在首读前挂载 ⇒ 恰好捕获
    // 0→2（在途）与 2→0（收尾，带 completed lastCallData）两拍各一次；
    // 基线 IDLE 首读静默不 emit（多任何一发即红）。完整 [1,2,0] 序列由 B 区既有用例钉
    expect(events.map((e) => e[0])).toEqual([2, 0]);
    expect(events[1][1]).toBe((monitor as any).lastCallData);
    const [title, dict] = pushSpy.pushNotification.mock.calls.at(-1) as [string, Record<string, string>];
    expect(title).toBe('📞 通话记录');
    expect(dict['方向']).toBe('呼出');
    expect(monitor.liveCall).toBeNull();
  });

  it('telecom INCOMING + DisconnectCause MISSED ⇒「未接」且时长归零 0:00:00（优先级 未接>呼入；2026-11-13 收口小修：与本地 sawRinging 无 offhook 未接口径同源）', async () => {
    const monitor = await unknownDirMonitor();
    adbState.telecomDumpOut = `Call TC@3: { direction: INCOMING, DisconnectCause MISSED, endTime: ${T0 + 20_000} }`;
    vi.setSystemTime(T0 + 20_000);
    adbState.dumpsysOut = idleDump();
    await monitor.checkCallState(USB);
    const row = dbSpy.addCall.mock.calls[0][0] as Record<string, unknown>;
    expect(row.direction).toBe('未接');
    expect(row.duration).toBe('0:00:00'); // 补全未接 ⇒ 未开始计费，观测墙钟不是通话时长
    // 不变量：time/android_id 仍取首观测起点（归零只动 duration，其余口径不动）
    expect(String(row.android_id)).toBe(`live:${T0}`);
    expect(row.time).toBe(new Date(T0).toISOString());
  });

  it('telecom INCOMING（非 MISSED cause）⇒「呼入」，时长保留墙钟（归零只属未接一支）', async () => {
    const monitor = await unknownDirMonitor();
    adbState.telecomDumpOut = `Call TC@4: { endTime: ${T0 + 35_000}, direction: INCOMING, DisconnectCause REMOTE }`;
    vi.setSystemTime(T0 + 35_000);
    adbState.dumpsysOut = idleDump();
    await monitor.checkCallState(USB);
    const row = dbSpy.addCall.mock.calls[0][0] as Record<string, unknown>;
    expect(row.direction).toBe('呼入');
    expect(row.duration).toBe('0:00:35'); // offhook(T0)→now(T0+35s) 墙钟，不受未接归零波及
  });

  it('读取失败（success:false）⇒ 保持「未知」，兜底行照常写（telecom 永不阻断落库）', async () => {
    const monitor = await unknownDirMonitor();
    adbState.telecomFail = true;
    vi.setSystemTime(T0 + 40_000);
    adbState.dumpsysOut = idleDump();
    await monitor.checkCallState(USB);
    expect(adbState.telecomCalls).toBe(1);
    expect(dbSpy.addCall).toHaveBeenCalledTimes(1);
    const row = dbSpy.addCall.mock.calls[0][0] as Record<string, unknown>;
    expect(row.direction).toBe('未知');
    expect(row.duration).toBe('0:00:40'); // 「未知」不在归零射程（归零仅 telecom 补出未接一支）
  });

  it('无匹配（空 dump / 仅窗口外旧通话记录）⇒ 保持「未知」，绝不拿历史通话冒充本通', async () => {
    const m1 = await unknownDirMonitor();
    adbState.telecomDumpOut = '';
    vi.setSystemTime(T0 + 15_000);
    adbState.dumpsysOut = idleDump();
    await m1.checkCallState(USB);
    expect((dbSpy.addCall.mock.calls[0] as [Record<string, unknown>])[0].direction).toBe('未知');

    dbSpy.addCall.mockClear();
    const m2 = await unknownDirMonitor();
    adbState.telecomDumpOut = `Call TC@6: { endTime: ${T0 - 600_000}, direction: INCOMING, DisconnectCause LOCAL }`;
    vi.setSystemTime(T0 + 600_000);
    adbState.dumpsysOut = idleDump();
    await m2.checkCallState(USB);
    expect(adbState.telecomCalls).toBe(2); // 两通各一次，未增频
    expect((dbSpy.addCall.mock.calls[0] as [Record<string, unknown>])[0].direction).toBe('未知');
  });

  it('unknown 能力 + 本轮 Permission Denial 触发同样补全；台账已有号码不被补全动碰', async () => {
    const monitor = makeMonitor(CAPS_ALL_UNKNOWN);
    await monitor.getCapabilities();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    adbState.rowsByUri.set('content://call_log/calls', DENY_CALL_LOG_OUTPUT);
    adbState.dumpsysOut = stateDump(4, '13900000046'); // 只观测到 ALERTING ⇒ 本地方向未知
    await monitor.checkCallState(USB);
    adbState.telecomDumpOut = `Call TC@7: { endTime: ${T0 + 30_000}, direction: OUTGOING, DisconnectCause LOCAL }`;
    vi.setSystemTime(T0 + 30_000);
    adbState.dumpsysOut = idleDump();
    await monitor.checkCallState(USB);
    const row = dbSpy.addCall.mock.calls[0][0] as Record<string, unknown>;
    expect(row.direction).toBe('呼出');
    expect(row.number).toBe('13900000046'); // 号码来自 telephony.registry，补全只动方向
    expect(adbState.telecomCalls).toBe(1);
  });

  it('红线：本地证据充分绝不触发 telecom（未接/呼出 decoy dump 既不发读也不覆盖）', async () => {
    // A：ringing→IDLE ⇒ 未接（现有口径），decoy OUTGOING dump 在场也绝不读、不改
    const m1 = makeMonitor(CAPS_CALLS_UNSUPPORTED);
    await m1.getCapabilities();
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    adbState.dumpsysOut = ringingDump('13900000045');
    await m1.checkCallState(USB);
    adbState.telecomDumpOut = `Call TC@7: { endTime: ${T0 + 30_000}, direction: OUTGOING, DisconnectCause LOCAL }`;
    vi.setSystemTime(T0 + 30_000);
    adbState.dumpsysOut = idleDump();
    await m1.checkCallState(USB);
    expect((dbSpy.addCall.mock.calls[0] as [Record<string, unknown>])[0].direction).toBe('未接');
    expect(adbState.telecomCalls).toBe(0);

    // B：dialing 证据（foreground=3）⇒ 呼出，连读取都不发
    dbSpy.addCall.mockClear();
    const m2 = makeMonitor(CAPS_CALLS_UNSUPPORTED);
    await m2.getCapabilities();
    vi.setSystemTime(T0 + 100_000);
    adbState.dumpsysOut = 'mCallState=2\nmForegroundCallState=3\nmCallIncomingNumber=';
    await m2.checkCallState(USB);
    vi.setSystemTime(T0 + 140_000);
    adbState.dumpsysOut = idleDump();
    await m2.checkCallState(USB);
    expect((dbSpy.addCall.mock.calls[0] as [Record<string, unknown>])[0].direction).toBe('呼出');
    expect(adbState.telecomCalls).toBe(0);
  });
});

