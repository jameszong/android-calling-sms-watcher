/**
 * B2（辅助 APK PC 端接入，2026-11-13）：deviceMonitor helper 接线单测（零真机零网络）。
 *
 * 克隆 test/deviceIdentity/deviceMonitorCompat.test.ts 的 mock 头（adb/child_process/
 * database/pusher/deviceLabels/courtPdfDownloader/SyncManager 类假件），注入
 * capabilityProbe（decide 合成 helper 证据）+ helperQueries 假件 + 私有 compatCache。
 * 钉九面：
 *  1. helper 启用判定唯一走 historyReadViaHelper（caps 经 overlay）；路由在 L-A 通知栏短路**之前**；
 *  2. 短信首轮只播种（status max 零 adb）不落行不 emit；二轮 `_id > cursor` 增量，接收行
 *     三连全跑、smsArrived 一次、游标推进；
 *  3. 发送短信（direction='发送'）：落库+推送照跑，forward/court **不跑**（_afterNewSms 射程参数）；
 *  4. helper 查询失败 ⇒ 游标不推、**不转通知栏**（防双链重复呈现）；
 *  5. 单行 addSms 抛错 ⇒ 整批游标不动（L-B P2-4 纪律）；
 *  6. 话单 helper：真实方向/号码/时长入库（android_id helper:），成功**不写 live:**；
 *     查询失败 ⇒ false + _lastCallHelperFailed ⇒ _finalizeLiveCall 照常兜底 live:（第三证据）；
 *     成功 0 行 ⇒ true（防 live:/helper: 双账），游标不动；
 *  7. syncAllHistory：helper 判定 ⇒ SyncManager 构造带 helper 通道（按类）；A13 supported ⇒ 不带；
 *  8. A13 零回归：caps supported / helper 未装/未授权 ⇒ 现行 provider/notif 路径逐字不变，
 *     helperQueries 一次都不被调用；
 *  9. 播种兜底：status 缺侧 ⇒ DESC query max−1（防吞「刚发生的那条」），status 有值照抄。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { promisify } from 'node:util';

const CANON = 'android:1a80ac91';
const USB = '1a80ac91';

const adbState = vi.hoisted(() => ({
  pingFail: false,
  serialsSeen: [] as string[],
  rowsByUri: new Map<string, string>(),
  dumpsysOut: '' as string,
  execCmds: [] as string[],
}));

vi.mock('../../src/adb.js', () => ({
  runAdbCommand: vi.fn(async (cmdArgs: string[], opts: { serial?: string } = {}) => {
    adbState.serialsSeen.push(opts.serial ?? '');
    if (cmdArgs.includes('ping')) {
      return adbState.pingFail ? { success: false, output: '' } : { success: true, output: 'ping\n' };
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
  addCall: vi.fn((_row: Record<string, unknown>) => ({ id: 1, isNew: true })),
  addSms: vi.fn((_row: Record<string, unknown>) => ({ id: 1, isNew: true })),
  addMms: vi.fn((_row: Record<string, unknown>) => ({ id: 1, isNew: true })),
  addMmsAttachment: vi.fn(() => 1),
  updateMmsAttachmentFilepath: vi.fn(),
  addCourtDocument: vi.fn(),
  settings: new Map<string, string>(),
  getSetting: vi.fn((key: string, def?: string) => dbSpy.settings.get(key) ?? def ?? 'true'),
  setSetting: vi.fn((key: string, value: string) => {
    if (key.startsWith('sync_completed_')) dbSpy.settings.set(key, value);
  }),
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

const repoSpy = vi.hoisted(() => ({
  getSyncState: vi.fn((_c: string, _t: string) => null),
  upsertSyncState: vi.fn(() => null),
  listTransports: vi.fn((): Array<{ transport_serial: string }> => []),
  resetSyncState: vi.fn((): boolean => false),
}));
vi.mock('../../src/deviceIdentity/deviceRepository', () => ({ ...repoSpy }));

const syncState = vi.hoisted(() => ({
  constructedArgs: [] as unknown[],
}));

vi.mock('../../src/syncManager.js', () => {
  function SyncManager(this: any, serialOrOptions: unknown) {
    const options = serialOrOptions && typeof serialOrOptions === 'object'
      ? (serialOrOptions as Record<string, unknown>)
      : null;
    syncState.constructedArgs.push(serialOrOptions);
    this.serial = options ? (options.serial ?? null) : (serialOrOptions as string | null);
    this.canonicalId = options ? options.canonicalId ?? null : null;
    this.running = false;
    this.on = function on() {};
    this.syncAll = async () => ({});
    this.cancel = function cancel() {};
  }
  return { SyncManager };
});

/**
 * B3（2026-11-13）：本文件不测兜底重复行清理，但 deviceMonitor 的接线会在 helper 全量后
 * 调用它 ⇒ 这里换成假件，避免去 openDb('/tmp/unused/android_monitor.db')（本文件的
 * electron mock 给的是不存在的路径）。清理本体的行为测试 = test/db/helperDedup.test.ts，
 * 接线测试 = test/deviceIdentity/deviceMonitorHelperDedupe.test.ts。
 */
const dedupeNoop = vi.hoisted(() => ({
  dedupeHelperFallbacks: vi.fn(() => ({
    smsDeleted: 0,
    callsDeleted: 0,
    fakeDeleted: 0,
    referencesRepointed: 0,
    fakeSkipped: 0,
  })),
}));
vi.mock('../../src/db/helperDedup', () => ({ ...dedupeNoop }));

/** helperQueries 假件（返回形状 = helperClient.HelperQueryResult，行形状 = mapSmsRow/mapCallRow） */
const helperState = vi.hoisted(() => ({
  smsQueries: [] as Array<{ serial: string; since: number | null }>,
  callQueries: [] as Array<{ serial: string; since: number | null }>,
  smsMaxQueries: 0,
  callMaxQueries: 0,
  smsResult: null as null | { rows: unknown[]; maxId: number | null; pages: number; error: string | null },
  callResult: null as null | { rows: unknown[]; maxId: number | null; pages: number; error: string | null },
  smsMaxValue: 55 as number | null,
  callMaxValue: 55 as number | null,
}));

import type { DeviceMonitorOptions, HelperQueries } from '../../src/deviceMonitor.js';
import { decideDeviceCapabilities, type DeviceCapabilities } from '../../src/deviceCompat';
const { DeviceMonitor } = await import('../../src/deviceMonitor.js');
const adbMock = await import('../../src/adb.js');

/* ---------- 能力快照假件（与 deviceCompat 判定层真组，不手抄结论） ---------- */

const HELPER_OK = {
  available: true,
  installed: true,
  providerOk: true,
  smsMaxId: 100,
  smsCount: 50,
  callMaxId: 20,
  callCount: 8,
  reason: '辅助 APK 已授权（status 探测可读）',
};
const A9_DENIED_PROBES = { sms: 'permission-denied', callLog: 'permission-denied', mms: 'permission-denied' } as const;

/** A9 + helper 授权：sms/calls overlay supported(via=helper)，mms 仍 unsupported */
const CAPS_HELPER_ON = decideDeviceCapabilities({
  sdk: 28, requested: null, granted: null, contentProbes: A9_DENIED_PROBES, miuiDirOk: null, helper: HELPER_OK,
});
/** A9 + helper 装了未授权：三类 unsupported、helper unknown（L-A 通知栏/兜底路径不变） */
const CAPS_HELPER_DENIED = decideDeviceCapabilities({
  sdk: 28, requested: null, granted: null, contentProbes: A9_DENIED_PROBES, miuiDirOk: null,
  helper: { ...HELPER_OK, providerOk: false, smsMaxId: null, smsCount: null, callMaxId: null, callCount: null, reason: '未放行' },
});
/** A13 全可读（helper 证据即便在也不得改道） */
const CAPS_A13 = decideDeviceCapabilities({
  sdk: 33, requested: null, granted: null, contentProbes: { sms: 'ok', callLog: 'ok', mms: 'ok' }, miuiDirOk: null, helper: HELPER_OK,
});

function makeHelperQueries(): HelperQueries {
  return {
    querySms: vi.fn(async (serial: string, sinceId: number | null) => {
      helperState.smsQueries.push({ serial, since: sinceId });
      return (helperState.smsResult ?? { rows: [], maxId: null, pages: 0, error: null }) as never;
    }),
    queryCalls: vi.fn(async (serial: string, sinceId: number | null) => {
      helperState.callQueries.push({ serial, since: sinceId });
      return (helperState.callResult ?? { rows: [], maxId: null, pages: 0, error: null }) as never;
    }),
    querySmsMax: vi.fn(async () => { helperState.smsMaxQueries++; return helperState.smsMaxValue; }),
    queryCallsMax: vi.fn(async () => { helperState.callMaxQueries++; return helperState.callMaxValue; }),
  };
}

const FIXED_CLOCK = 1_700_000_000_000;
import { DeviceCompatCache } from '../../src/deviceCompatCache';

function makeMonitor(caps: DeviceCapabilities | null, withHelper = true) {
  const probe = caps === null ? undefined : vi.fn(async () => caps);
  const options: DeviceMonitorOptions = {
    canonicalId: CANON,
    initialTransportSerial: USB,
    getActiveTransportSerial: () => USB,
    getEpoch: () => 3,
    syncStateStore: {
      getSyncState: () => null,
      upsertSyncState: () => null,
      listTransports: () => [{ transport_serial: USB }],
      resetSyncState: () => false,
    },
  };
  if (probe) {
    options.capabilityProbe = probe;
    options.compatCache = new DeviceCompatCache(600_000, () => FIXED_CLOCK);
  }
  if (withHelper) options.helperQueries = makeHelperQueries();
  return new DeviceMonitor(options);
}

/** helperClient.mapSmsRow 形状的行（测试手拼，字段口径与真实现逐字同） */
function smsHelperRow(id: number, over: Record<string, unknown> = {}) {
  return {
    _id: String(id),
    date: '1700000000000',
    type: '1',
    number: '13800001111',
    body: `短信正文${id}`,
    direction: '接收',
    formatted_time: new Date(1700000000000).toISOString(),
    formatted_display_time: new Date(1700000000000).toLocaleString('zh-CN'),
    rawDate: 1700000000000,
    ...over,
  };
}

function callHelperRow(id: number, over: Record<string, unknown> = {}) {
  return {
    _id: String(id),
    date: '1700000000000',
    type: '2',
    number: '13900002222',
    duration: '7',
    name: '',
    direction: '呼出',
    formatted_duration: '0:00:07',
    formatted_time: new Date(1700000000000).toISOString(),
    formatted_display_time: new Date(1700000000000).toLocaleString('zh-CN'),
    rawDate: 1700000000000,
    ...over,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const notifDumps = () => (adbMock.runAdbCommand as ReturnType<typeof vi.fn>).mock.calls
  .filter((c: any) => Array.isArray(c[0]) && c[0].includes('notification')).length;
const smsQueriesExec = () => adbState.execCmds.filter((c) => c.includes('content://sms')).length;

beforeEach(() => {
  adbState.pingFail = false;
  adbState.dumpsysOut = '';
  adbState.serialsSeen.length = 0;
  adbState.execCmds.length = 0;
  adbState.rowsByUri.clear();
  dbSpy.settings.clear();
  syncState.constructedArgs.length = 0;
  helperState.smsQueries.length = 0;
  helperState.callQueries.length = 0;
  helperState.smsMaxQueries = 0;
  helperState.callMaxQueries = 0;
  helperState.smsResult = null;
  helperState.callResult = null;
  helperState.smsMaxValue = 55;
  helperState.callMaxValue = 55;
  for (const [key, fn] of Object.entries(dbSpy)) {
    if (key !== 'settings') (fn as ReturnType<typeof vi.fn>).mockClear?.();
  }
  for (const fn of Object.values(pushSpy)) fn.mockClear?.();
  for (const fn of Object.values(courtSpy)) fn.mockClear?.();
  (adbMock.runAdbCommand as ReturnType<typeof vi.fn>).mockClear?.();
});

/* ==================== 1-3. 短信 helper 主路径 ==================== */

describe('B2 短信增量经 helper（启用判定/播种/三连/发送射程）', () => {
  it('首轮只播种（status max 零 adb）不落行不 emit；二轮 _id>cursor 增量入库并推进游标', async () => {
    const monitor = makeMonitor(CAPS_HELPER_ON);
    await monitor.getCapabilities(); // 填缓存 ⇒ _helperReads 生效
    helperState.smsResult = { rows: [smsHelperRow(101)], maxId: 101, pages: 1, error: null };

    await expect(monitor.checkSmsState(USB)).resolves.toBe(false);
    expect((monitor as any).lastSmsId).toBe(100); // status max 照抄（播种非查询 ⇒ 不 −1）
    expect(helperState.smsQueries.length).toBe(0); // 播种轮不发查询
    expect(dbSpy.addSms).not.toHaveBeenCalled();
    expect(monitor.listenerCount('smsArrived')).toBe(0);

    const arrived: unknown[] = [];
    monitor.on('smsArrived', (d) => arrived.push(d));
    await expect(monitor.checkSmsState(USB)).resolves.toBe(true);
    expect(helperState.smsQueries).toEqual([{ serial: USB, since: 100 }]);
    expect((monitor as any).lastSmsId).toBe(101);
    const row = dbSpy.addSms.mock.calls[0][0] as Record<string, unknown>;
    expect(row.android_id).toBe('helper:101');
    expect(row.device_id).toBe(USB);
    expect(row.direction).toBe('接收');
    expect(row.content).toBe('短信正文101');
    expect(row.physical_device_id).toBe(CANON); // canonical 两列照盖
    // 接收行三连全跑（_afterNewSms 单源）
    await flush();
    expect(pushSpy.pushNotification).toHaveBeenCalledWith('💬 短信消息', expect.anything());
    expect(pushSpy.forwardSmsViaRules).toHaveBeenCalledWith(USB, '13800001111', '短信正文101');
    expect(courtSpy.processSmsCourtLinks).toHaveBeenCalled();
    expect(arrived.length).toBe(1);
    expect(arrived[0]).toMatchObject({ number: '13800001111', isNew: true });
  });

  it('发送短信（type=2）：落库+推送照跑，forward/court 不跑（B2 射程参数）', async () => {
    const monitor = makeMonitor(CAPS_HELPER_ON);
    await monitor.getCapabilities();
    await monitor.checkSmsState(USB); // 播种轮
    helperState.smsResult = {
      rows: [smsHelperRow(102, { type: '2', direction: '发送', number: '12300', body: '我方发送' })],
      maxId: 102, pages: 1, error: null,
    };
    await expect(monitor.checkSmsState(USB)).resolves.toBe(true);
    const row = dbSpy.addSms.mock.calls[0][0] as Record<string, unknown>;
    expect(row.android_id).toBe('helper:102');
    expect(row.direction).toBe('发送');
    await flush();
    expect(pushSpy.pushNotification).toHaveBeenCalledWith('💬 短信消息', expect.objectContaining({ '方向': '发送' }));
    expect(pushSpy.forwardSmsViaRules).not.toHaveBeenCalled();
    expect(courtSpy.processSmsCourtLinks).not.toHaveBeenCalled();
  });

  it('查询失败 ⇒ 游标不推、**不转通知栏**（helper 启用即禁 notif 双链），返回 false', async () => {
    const monitor = makeMonitor(CAPS_HELPER_ON);
    await monitor.getCapabilities();
    await monitor.checkSmsState(USB); // 播种轮 ⇒ lastSmsId=100
    helperState.smsResult = { rows: [], maxId: null, pages: 0, error: '辅助 APK 数据查询被系统权限拦截（需在手机端完成读取授权）' };
    adbState.execCmds.length = 0;
    (adbMock.runAdbCommand as ReturnType<typeof vi.fn>).mockClear?.();
    await expect(monitor.checkSmsState(USB)).resolves.toBe(false);
    expect((monitor as any).lastSmsId).toBe(100); // 游标原地
    expect(notifDumps()).toBe(0); // 绝不 dumpsys notification
    expect(smsQueriesExec()).toBe(0); // 绝不系统 content query
  });

  it('单行 addSms 抛错 ⇒ 整批游标不动（L-B P2-4 纪律），成功行不重复推送由去重吸收', async () => {
    const monitor = makeMonitor(CAPS_HELPER_ON);
    await monitor.getCapabilities();
    await monitor.checkSmsState(USB);
    helperState.smsResult = { rows: [smsHelperRow(101), smsHelperRow(102)], maxId: 102, pages: 1, error: null };
    dbSpy.addSms.mockImplementationOnce(() => { throw new Error('SQLITE_BUSY'); });
    await expect(monitor.checkSmsState(USB)).resolves.toBe(true); // 第二行仍新入库
    expect(dbSpy.addSms).toHaveBeenCalledTimes(2);
    expect((monitor as any).lastSmsId).toBe(100); // 抛过 ⇒ 整批不推游标，下轮重读
  });
});

/* ==================== 4-6. 话单 helper 主路径与兜底链 ==================== */

describe('B2 话单收尾经 helper（真实字段/不写 live:/失败回退兜底）', () => {
  it('游标从 status 播种并同轮增量：真实方向/号码/时长入库，返回 true；live 台账清空**不写 live:**', async () => {
    const monitor = makeMonitor(CAPS_HELPER_ON);
    await monitor.getCapabilities();
    helperState.callResult = { rows: [callHelperRow(21)], maxId: 21, pages: 1, error: null };
    (monitor as any).liveCall = {
      startMs: 1, incomingNumber: '13900002222', sawRinging: false, sawDialing: true, offhookAtMs: 2,
    };
    await expect(monitor.fetchAndSaveCallLog(USB)).resolves.toBe(true);
    expect(helperState.callQueries).toEqual([{ serial: USB, since: 20 }]); // status callMaxId 播种后查询
    const row = dbSpy.addCall.mock.calls[0][0] as Record<string, unknown>;
    expect(row.android_id).toBe('helper:21');
    expect(row.direction).toBe('呼出');
    expect(row.number).toBe('13900002222');
    expect(row.duration).toBe('0:00:07');
    expect((monitor as any).lastCallLogId).toBe(21);
    await flush();
    expect(pushSpy.pushNotification).toHaveBeenCalledWith('📞 通话记录', expect.objectContaining({ '方向': '呼出', '号码': '13900002222' }));
    // fetched=true ⇒ 收尾只清账
    await monitor._finalizeLiveCall(USB, true);
    expect((monitor as any).liveCall).toBeNull();
    expect(dbSpy.addCall).toHaveBeenCalledTimes(1); // 无第二行 live:
  });

  it('helper 查询失败 ⇒ false + _lastCallHelperFailed ⇒ _finalizeLiveCall 第三证据成立，live: 兜底照写', async () => {
    const monitor = makeMonitor(CAPS_HELPER_ON);
    await monitor.getCapabilities();
    helperState.callResult = { rows: [], maxId: null, pages: 0, error: '设备无响应或辅助查询超时' };
    (monitor as any).liveCall = {
      startMs: 1700000000000, incomingNumber: '13911112222', sawRinging: true, sawDialing: false, offhookAtMs: null,
    };
    await expect(monitor.fetchAndSaveCallLog(USB)).resolves.toBe(false);
    expect((monitor as any)._lastCallHelperFailed).toBe(true);
    await monitor._finalizeLiveCall(USB, false);
    expect((monitor as any)._lastCallHelperFailed).toBe(false); // 收尾复位，绝不跨通话
    const rows = dbSpy.addCall.mock.calls.map((c: any) => c[0] as Record<string, unknown>);
    expect(rows.length).toBe(1);
    expect(String(rows[0].android_id)).toMatch(/^live:/); // 兜底行（未接：sawRinging 且无 offhook）
    expect(rows[0].direction).toBe('未接');
  });

  it('查询成功但 0 行（provider 毫秒滞后）⇒ true 且不写 live:、游标不动——防 helper:/live: 双账，下轮补齐', async () => {
    const monitor = makeMonitor(CAPS_HELPER_ON);
    await monitor.getCapabilities();
    helperState.callResult = { rows: [], maxId: null, pages: 0, error: null };
    (monitor as any).liveCall = {
      startMs: 1, incomingNumber: '139', sawRinging: true, sawDialing: false, offhookAtMs: 2,
    };
    await expect(monitor.fetchAndSaveCallLog(USB)).resolves.toBe(true);
    expect((monitor as any).lastCallLogId).toBe(20); // 播种值未被「推进」
    expect(dbSpy.addCall).not.toHaveBeenCalled();
    await monitor._finalizeLiveCall(USB, true);
    expect(dbSpy.addCall).not.toHaveBeenCalled();
  });

  it('0 行后再来新行：游标从上次播种值继续，_id>cursor 补齐（幂等由 helper: 前缀承接）', async () => {
    const monitor = makeMonitor(CAPS_HELPER_ON);
    await monitor.getCapabilities();
    helperState.callResult = { rows: [], maxId: null, pages: 0, error: null };
    await expect(monitor.fetchAndSaveCallLog(USB)).resolves.toBe(true);
    helperState.callResult = { rows: [callHelperRow(21)], maxId: 21, pages: 1, error: null };
    await expect(monitor.fetchAndSaveCallLog(USB)).resolves.toBe(true);
    expect(helperState.callQueries.map((q) => q.since)).toEqual([20, 20]);
    expect(dbSpy.addCall).toHaveBeenCalledTimes(1);
  });
});

/* ==================== 7. syncAllHistory 通道组装 ==================== */

describe('B2 syncAllHistory 组装 SyncManager helper 通道', () => {
  it('helper 判定生效 ⇒ 构造参数带 {querySms, queryCalls} 两键', async () => {
    const monitor = makeMonitor(CAPS_HELPER_ON);
    await monitor.syncAllHistory(USB);
    const arg = syncState.constructedArgs[0] as { helper?: Record<string, unknown>; canonicalId?: string };
    expect(arg.canonicalId).toBe(CANON);
    expect(arg.helper).toBeTruthy();
    expect(typeof arg.helper!.querySms).toBe('function');
    expect(typeof arg.helper!.queryCalls).toBe('function');
  });
  it('A13 supported ⇒ 不带 helper 键（provider 路径逐字现行；即便 helper 在位也不改道）', async () => {
    const monitor = makeMonitor(CAPS_A13);
    await monitor.syncAllHistory(USB);
    const arg = syncState.constructedArgs[0] as { helper?: unknown };
    expect(arg.helper).toBeUndefined();
  });
  it('helperQueries 未接线 ⇒ 永不带 helper 键（零回归）', async () => {
    const monitor = makeMonitor(CAPS_HELPER_ON, false);
    await monitor.syncAllHistory(USB);
    const arg = syncState.constructedArgs[0] as { helper?: unknown };
    expect(arg.helper).toBeUndefined();
  });
});

/* ==================== 8. 未授权 / 未装 / A13 零回归 ==================== */

describe('B2 未授权与零回归面', () => {
  it('helper 装了未授权（providerOk=false）⇒ 现行 L-A 通知栏路径逐字保留，helperQueries 一次不碰', async () => {
    const monitor = makeMonitor(CAPS_HELPER_DENIED);
    await monitor.getCapabilities();
    await monitor.checkSmsState(USB);
    expect(helperState.smsQueries.length).toBe(0);
    expect(notifDumps()).toBe(1); // L-A unsupported 短路 ⇒ 通知栏
  });
  it('A13 supported + helperQueries 在位 ⇒ 系统 content query 照发、helper 不碰（红线）', async () => {
    const monitor = makeMonitor(CAPS_A13);
    await monitor.getCapabilities();
    await monitor.checkSmsState(USB);
    expect(smsQueriesExec()).toBe(1);
    expect(helperState.smsQueries.length).toBe(0);
    await monitor.fetchAndSaveCallLog(USB);
    expect(helperState.callQueries.length).toBe(0);
    const callCmd = adbState.execCmds.some((c) => c.includes('content://call_log/calls'));
    expect(callCmd).toBe(true);
  });
  it('capabilityProbe 未接线（老部署形态）⇒ helperQueries 即便注入也全旁路', async () => {
    const monitor = makeMonitor(null, true); // 无 probe
    await monitor.checkSmsState(USB);
    expect(helperState.smsQueries.length).toBe(0);
    expect(smsQueriesExec()).toBe(1); // 现行 provider 路径
  });
});

/* ==================== 9. 播种兜底 ==================== */

describe('B2 _seedHelperCursor 播种规则', () => {
  it('status max 在场 ⇒ 照抄不减一（status 是探测瞬间快照，无「刚发生」风险）', async () => {
    const monitor = makeMonitor(CAPS_HELPER_ON);
    await monitor.getCapabilities();
    const seeded = await monitor._seedHelperCursor(USB, 'sms');
    expect(seeded).toBe(100);
    expect((monitor as any).lastSmsId).toBe(100);
    expect(helperState.smsMaxQueries).toBe(0); // 零查询
  });
  it('status 缺侧 ⇒ DESC query 取 max **减一**（防吞刚发生的那条；重读行由 helper: 去重吸收）', async () => {
    // helper providerOk 但 sms 侧 null 的形态：overlay 不升 sms ⇒ 手动调播种（防御分支）
    const caps = decideDeviceCapabilities({
      sdk: 28, requested: null, granted: null,
      contentProbes: { sms: 'permission-denied', callLog: 'ok', mms: 'ok' },
      miuiDirOk: null,
      helper: { ...HELPER_OK, smsMaxId: null, smsCount: null },
    });
    const monitor = makeMonitor(caps);
    await monitor.getCapabilities();
    helperState.smsMaxValue = 55;
    const seeded = await monitor._seedHelperCursor(USB, 'sms');
    expect(seeded).toBe(54);
    expect((monitor as any).lastSmsId).toBe(54);
    expect(helperState.smsMaxQueries).toBe(1);
  });
  it('播种彻底失败（max query 返回 null）⇒ 游标不动（绝不落 0 假装已播种）', async () => {
    const monitor = makeMonitor(CAPS_HELPER_ON, true);
    helperState.smsMaxValue = null;
    // 绕过 status 捷径：手工给一个 helper 无 max 的缓存快照
    (monitor as any).compatCache = new DeviceCompatCache(600_000, () => FIXED_CLOCK);
    (monitor as any).capabilityProbe = vi.fn(async () => decideDeviceCapabilities({
      sdk: 28, requested: null, granted: null, contentProbes: A9_DENIED_PROBES, miuiDirOk: null,
      helper: { ...HELPER_OK, smsMaxId: null },
    }));
    await monitor.getCapabilities();
    const seeded = await monitor._seedHelperCursor(USB, 'sms');
    expect(seeded).toBeNull();
    expect((monitor as any).lastSmsId).toBeNull();
  });
});
