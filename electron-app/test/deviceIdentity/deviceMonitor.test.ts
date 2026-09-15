/**
 * T5b2 DeviceMonitor/Manager canonical 化单测（零真机零网络）。
 *
 * 注入方式：
 *  - vi.mock('../../src/adb.js')：runAdbCommand/runAdbExecOut 全部走假实现，
 *    行为由每个用例前设置的 adbState（ping 成败 + 按 URI 返回的 content 行）控制；
 *  - child_process 的 exec（runShellCommand 走 promisify(exec)）同样 mock，
 *    解析命令串里的 content:// URI 决定输出——deviceMonitor.js 在 Windows 下
 *    用 exec 跑 `adb -s <serial> shell "content query ..."` 是既有实现，不改；
 *  - database.js / pusher.js / courtPdfDownloader.js 全部 mock 掉，写入参数用
 *    spy 断言（真实 SQL 的跨 transport 去重在 deviceMonitorWrite 集成测试）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { promisify } from 'node:util';

const CANON = 'android:R5CN90784DH';
const USB = 'R5CN90784DH';
const WIFI = '192.168.100.175:43013';

const adbState = vi.hoisted(() => ({
  pingFail: false,
  serialsSeen: [] as string[],
  rowsByUri: new Map<string, string>(),
}));

vi.mock('../../src/adb.js', () => ({
  runAdbCommand: vi.fn(async (cmdArgs: string[], opts: { serial?: string } = {}) => {
    adbState.serialsSeen.push(opts.serial ?? '');
    // echo ping → healthCheck；其余 shell（dumpsys）默认空输出
    if (cmdArgs.includes('ping')) {
      return adbState.pingFail
        ? { success: false, output: '' }
        : { success: true, output: 'ping\n' };
    }
    return { success: true, output: '' };
  }),
  runAdbExecOut: vi.fn(async (serial: string) => {
    adbState.serialsSeen.push(serial);
    return { success: false, data: null };
  }),
}));

// runShellCommand = promisify(exec)。真实 child_process.exec 带 util.promisify.custom：
// promisify 后 resolve {stdout, stderr}（见 node child_process 源码），deviceMonitor
// 正是按 {stdout, stderr} 解构的。mock 若不带 custom，会走通用 promisify 规则
// （回调只有 2 个形参时把首个成功值直接当 resolve 值 ⇒ 拿到裸字符串），故这里照
// 真实模块挂上同一个 well-known symbol。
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
    const callback = typeof optsOrCb === 'function' ? (optsOrCb as ExecCallback) : maybeCb;
    callback?.(null, resolveOutput(cmd), '');
  });
  (exec as any)[promisify.custom] = (cmd: string) =>
    Promise.resolve({ stdout: resolveOutput(cmd), stderr: '' });
  return {
    // src/adb.js 顶层 promisify(execFile)/spawn 即便在 adb.js 被整体 mock 时仍会
    // 因模块求值链被加载（deviceMonitor → adb），必须给出占位导出。
    execFile: vi.fn(),
    spawn: vi.fn(),
    exec,
  };
});

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/unused' } }));

const dbSpy = vi.hoisted(() => ({
  // 入参显式标 Record：vi.fn 的 mock.calls 默认推成 never[]，取 [0][0] 会报
  // TS2493/TS18048。
  addCall: vi.fn((_row: Record<string, unknown>) => ({ id: 1, isNew: true })),
  addSms: vi.fn((_row: Record<string, unknown>) => ({ id: 1, isNew: true })),
  addMms: vi.fn((_row: Record<string, unknown>) => ({ id: 1, isNew: true })),
  addMmsAttachment: vi.fn(() => 1),
  updateMmsAttachmentFilepath: vi.fn(),
  addCourtDocument: vi.fn(),
  getSetting: vi.fn(() => 'true'), // 已同步：start() 不触发 _maybeAutoSync
  setSetting: vi.fn(),
}));

vi.mock('../../src/database.js', () => ({ ...dbSpy }));

vi.mock('../../src/pusher.js', () => ({
  pushNotification: vi.fn(async () => undefined),
  forwardSmsViaRules: vi.fn(async () => []),
  sendTelegramDocument: vi.fn(async () => undefined),
  sendWecomWebhook: vi.fn(async () => undefined),
}));

vi.mock('../../src/courtPdfDownloader.js', () => ({
  checkAndProcessCourtLinks: vi.fn(),
  extractCaseNumber: vi.fn(),
}));

vi.mock('../../src/syncManager.js', () => ({
  SyncManager: vi.fn(() => ({ on: vi.fn(), syncAll: vi.fn(), cancel: vi.fn(), running: false })),
}));

import type { DeviceMonitorOptions, DeviceMonitorManager as DeviceMonitorManagerType } from '../../src/deviceMonitor.js';

const { DeviceMonitor, DeviceMonitorManager } = await import('../../src/deviceMonitor.js');

/** 一条 content query 风格的 call_log 行（_id=42，2026-01-02T03:04:05Z） */
const CALL_ROW =
  'Row: 0 _id=42, date=1767323045000, type=1, number=13800000000, duration=12';
const SMS_PROBE_ROW =
  'Row: 0 _id=7, date=1767323045000, type=1, address=13800000000, body=hi';

function makeCanonicalMonitor(overrides: Partial<DeviceMonitorOptions> = {}) {
  let active: string | null = USB;
  const getActiveTransportSerial = vi.fn(() => active);
  const getEpoch = vi.fn(() => 3);
  const monitor = new DeviceMonitor({
    canonicalId: CANON,
    initialTransportSerial: USB,
    getActiveTransportSerial,
    getEpoch,
    ...overrides,
  });
  return {
    monitor,
    getActiveTransportSerial,
    getEpoch,
    setActive(s: string | null) {
      active = s;
    },
  };
}

beforeEach(() => {
  adbState.pingFail = false;
  adbState.serialsSeen.length = 0;
  adbState.rowsByUri.clear();
  for (const fn of Object.values(dbSpy)) fn.mockClear?.();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 构造兼容形态
// ---------------------------------------------------------------------------
describe('DeviceMonitor 构造形态', () => {
  it('legacy new DeviceMonitor(serial)：无 canonicalId，currentSerial 恒为裸 serial', () => {
    const m = new DeviceMonitor(USB);
    expect(m.canonicalId).toBeNull();
    expect(m.currentSerial).toBe(USB);
    expect(m.canonicalWriteColumns()).toBeNull();
  });

  it('options 形态：记录 canonicalId/provider/epoch；非法 canonicalId 退回 legacy', () => {
    const ok = makeCanonicalMonitor().monitor;
    expect(ok.canonicalId).toBe(CANON);
    expect(ok.currentSerial).toBe(USB);
    expect(ok.canonicalWriteColumns()).toEqual({
      physical_device_id: CANON,
      identity_epoch: 3,
    });

    const bad = new DeviceMonitor({
      canonicalId: 'not-a-canonical-id',
      initialTransportSerial: USB,
      getActiveTransportSerial: () => USB,
    });
    expect(bad.canonicalId).toBeNull();
  });

  it('getEpoch 异常/缺失时 epoch 兜底 0', () => {
    const m = new DeviceMonitor({
      canonicalId: CANON,
      initialTransportSerial: USB,
      getActiveTransportSerial: () => USB,
      getEpoch: () => {
        throw new Error('db busy');
      },
    });
    expect(m.canonicalWriteColumns()?.identity_epoch).toBe(0);

    const m2 = new DeviceMonitor({
      canonicalId: CANON,
      initialTransportSerial: USB,
      getActiveTransportSerial: () => USB,
    });
    expect(m2.canonicalWriteColumns()?.identity_epoch).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// currentSerial 执行瞬间取数：通道切换后 adb 调用跟随、实例不重建、游标不丢
// ---------------------------------------------------------------------------
describe('动态通道（执行瞬间取 active serial）', () => {
  it('provider 从 USB 切到 IP 后，后续 adb 调用（healthCheck + content query）全部跟随，同一实例同一游标', async () => {
    adbState.rowsByUri.set('content://sms', SMS_PROBE_ROW);
    const ctx = makeCanonicalMonitor();
    const { monitor } = ctx;
    monitor.running = true;

    // 第一轮：USB。sms 探测到 _id=7，初始化游标 lastSmsId=7（不触发 fetch）。
    await monitor.poll();
    expect(monitor.lastSmsId).toBe('7');
    const usbCalls = adbState.serialsSeen.filter((s) => s === USB).length;
    expect(usbCalls).toBeGreaterThan(0);
    expect(adbState.serialsSeen.every((s) => s === USB || s === '')).toBe(true);

    // 切换 active 到无线通道（同一实例，不重建）
    adbState.serialsSeen.length = 0;
    ctx.setActive(WIFI);

    // 同样的 _id=7：游标不丢，不应有新短信（不调 addSms）
    await monitor.poll();
    expect(monitor).toBe(ctx.monitor);
    expect(monitor.lastSmsId).toBe('7');
    expect(dbSpy.addSms).not.toHaveBeenCalled();
    // 本轮所有 adb 调用（ping / content query）都打到 WIFI
    expect(adbState.serialsSeen.length).toBeGreaterThan(0);
    expect(adbState.serialsSeen.every((s) => s === WIFI || s === '')).toBe(true);
    expect(adbState.serialsSeen).not.toContain(USB);
  });

  it('切换后出现新通话：fetchAndSaveCallLog 的命令串与写入 device_id 都跟随新 serial，且带 canonical 两列', async () => {
    adbState.rowsByUri.set('content://call_log/calls', CALL_ROW);
    const ctx = makeCanonicalMonitor();
    const { monitor } = ctx;

    // 直接构造“通话结束”路径：先切到 WIFI 再取话单
    ctx.setActive(WIFI);
    await monitor.fetchAndSaveCallLog();

    expect(dbSpy.addCall).toHaveBeenCalledTimes(1);
    const arg = dbSpy.addCall.mock.calls[0][0];
    expect(arg.device_id).toBe(WIFI);
    expect(arg.physical_device_id).toBe(CANON);
    expect(arg.identity_epoch).toBe(3);
    expect(arg.android_id).toBe('42');
    expect(adbState.serialsSeen).toContain(WIFI);
    expect(adbState.serialsSeen).not.toContain(USB);
  });
});

// ---------------------------------------------------------------------------
// 无通道保活状态机
// ---------------------------------------------------------------------------
describe('无通道保活 / 恢复', () => {
  it('provider 返回 null：不刷 error、只 emit 一次 transport-unavailable、实例仍 running、游标保留', async () => {
    const ctx = makeCanonicalMonitor();
    const { monitor } = ctx;
    monitor.running = true;
    monitor.lastSmsId = '99';
    const errors: unknown[] = [];
    const unavailable: unknown[] = [];
    monitor.on('error', (e) => errors.push(e));
    monitor.on('transport-unavailable', (e) => unavailable.push(e));

    ctx.setActive(null);

    await monitor.poll();
    await monitor.poll();
    await monitor.poll();
    await monitor.poll();

    expect(errors).toHaveLength(0);
    expect(unavailable).toHaveLength(1);
    expect(unavailable[0]).toEqual({ canonicalId: CANON, serial: USB });
    expect(monitor.running).toBe(true);
    expect(monitor.transportState).toBe('unavailable');
    expect(monitor.lastSmsId).toBe('99'); // 游标不丢
    // 无通道期间绝不发起 adb 调用
    expect(adbState.serialsSeen).toHaveLength(0);
  });

  it('通道恢复：emit 一次 transport-restored、自动恢复轮询、不触发 _maybeAutoSync、游标不重置', async () => {
    const ctx = makeCanonicalMonitor();
    const { monitor } = ctx;
    monitor.running = true;
    monitor.lastSmsId = '99';
    const restored: unknown[] = [];
    monitor.on('transport-restored', (e) => restored.push(e));
    const autoSyncSpy = vi.spyOn(monitor, '_maybeAutoSync');

    ctx.setActive(null);
    await monitor.poll();
    expect(monitor.transportState).toBe('unavailable');

    ctx.setActive(USB);
    await monitor.poll();
    await monitor.poll(); // 已 available，不再 emit

    expect(restored).toHaveLength(1);
    expect(restored[0]).toEqual({ canonicalId: CANON, serial: USB });
    expect(monitor.transportState).toBe('available');
    expect(monitor.lastSmsId).toBe('99');
    expect(autoSyncSpy).not.toHaveBeenCalled();
  });

  it('serial 非 null 但 ping 失败：保留 maxFailures=3 旧逻辑，第 3 次 emit error', async () => {
    const ctx = makeCanonicalMonitor();
    const { monitor } = ctx;
    monitor.running = true;
    const errors: Error[] = [];
    monitor.on('error', (e) => errors.push(e));
    adbState.pingFail = true;

    await monitor.poll();
    await monitor.poll();
    expect(errors).toHaveLength(0);
    await monitor.poll();
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe('Device unresponsive');
    // 计数清零后再来 3 次才报第二次（旧逻辑不变）
    await monitor.poll();
    await monitor.poll();
    expect(errors).toHaveLength(1);
  });

  it('保活态 active 突然非 null 但 ping 失败：不发 transport-restored，按真异常累计', async () => {
    const ctx = makeCanonicalMonitor();
    const { monitor } = ctx;
    monitor.running = true;
    const errors: Error[] = [];
    const restored: unknown[] = [];
    monitor.on('error', (e) => errors.push(e));
    monitor.on('transport-restored', (e) => restored.push(e));

    ctx.setActive(null);
    await monitor.poll(); // unavailable

    ctx.setActive(USB);
    adbState.pingFail = true;
    await monitor.poll();
    await monitor.poll();
    expect(restored).toHaveLength(0);
    expect(monitor.transportState).toBe('unavailable');
    await monitor.poll();
    expect(errors).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// legacy 行为不变
// ---------------------------------------------------------------------------
describe('legacy DeviceMonitor(serial)', () => {
  it('addCall 不带 physical_device_id/identity_epoch（device_id 仍写 serial）', async () => {
    adbState.rowsByUri.set('content://call_log/calls', CALL_ROW);
    const monitor = new DeviceMonitor(USB);
    await monitor.fetchAndSaveCallLog();
    expect(dbSpy.addCall).toHaveBeenCalledTimes(1);
    const arg = dbSpy.addCall.mock.calls[0][0];
    expect(arg.device_id).toBe(USB);
    expect(arg).not.toHaveProperty('physical_device_id');
    expect(arg).not.toHaveProperty('identity_epoch');
  });

  it('ping 连续失败 3 次 emit Device unresponsive（旧 maxFailures 逻辑）', async () => {
    adbState.pingFail = true;
    const monitor = new DeviceMonitor(USB);
    monitor.running = true;
    const errors: Error[] = [];
    monitor.on('error', (e) => errors.push(e));
    await monitor.poll();
    await monitor.poll();
    await monitor.poll();
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe('Device unresponsive');
  });
});

// ---------------------------------------------------------------------------
// DeviceMonitorManager canonical 化
// ---------------------------------------------------------------------------
describe('DeviceMonitorManager', () => {
  // startPhysicalDevice/startDevice 会起 3s 定时器：集中登记，每例后全部停掉，
  // 避免遗留 interval 打到后续用例的 mock 上。
  const liveManagers: DeviceMonitorManagerType[] = [];
  const makeManager = () => {
    const manager = new DeviceMonitorManager();
    liveManagers.push(manager);
    return manager;
  };
  afterEach(() => {
    while (liveManagers.length) liveManagers.pop()?.stopAll();
  });

  it('同 canonicalId startPhysicalDevice 两次只一个实例，第二次只刷新 provider', () => {
    const manager = makeManager();
    const getEpoch1 = vi.fn(() => 0);
    const getEpoch2 = vi.fn(() => 5);
    const m1 = manager.startPhysicalDevice({
      canonicalId: CANON,
      activeTransportSerial: USB,
      getActiveTransportSerial: () => USB,
      getEpoch: getEpoch1,
    });
    const m2 = manager.startPhysicalDevice({
      canonicalId: CANON,
      activeTransportSerial: USB,
      getActiveTransportSerial: () => USB,
      getEpoch: getEpoch2,
    });
    expect(m2).toBe(m1);
    expect(manager.getMonitoredPhysicalDevices()).toEqual([
      { canonicalId: CANON, available: true },
    ]);
    expect(m1.getEpoch).toBe(getEpoch2);
    expect(manager.getPhysicalMonitor(CANON)).toBe(m1);
    manager.stopAll();
  });

  it('stopPhysicalDevice 停掉并删除实例；保活态也能停', () => {
    const manager = makeManager();
    const active = (): string | null => null;
    const m = manager.startPhysicalDevice({
      canonicalId: CANON,
      activeTransportSerial: null,
      getActiveTransportSerial: active,
      getEpoch: () => 0,
    });
    expect(manager.isMonitoring(CANON)).toBe(true);
    expect(m.running).toBe(true);
    manager.stopPhysicalDevice(CANON);
    expect(m.running).toBe(false);
    expect(manager.getPhysicalMonitor(CANON)).toBeNull();
    expect(manager.getMonitoredPhysicalDevices()).toEqual([]);
  });

  it('startDevice legacy 仍工作，getMonitoredDevices 只含 legacy serial 与 canonical 当前 active', () => {
    const manager = makeManager();
    manager.startDevice('legacy-serial');
    expect(manager.getLegacyMonitoredSerials()).toEqual(['legacy-serial']);
    expect(manager.isMonitoring('legacy-serial')).toBe(true);

    let active: string | null = WIFI;
    manager.startPhysicalDevice({
      canonicalId: CANON,
      activeTransportSerial: WIFI,
      getActiveTransportSerial: () => active,
      getEpoch: () => 0,
    });
    const list = manager.getMonitoredDevices();
    expect(list).toContain('legacy-serial');
    expect(list).toContain(WIFI);

    // 保活态 active=null：canonical 实例不再占 serial 位，但 canonical 监控仍在
    active = null;
    const listUnavailable = manager.getMonitoredDevices();
    expect(listUnavailable).toContain('legacy-serial');
    expect(listUnavailable).not.toContain(WIFI);
    expect(manager.isMonitoring(CANON)).toBe(true);
    expect(manager.getMonitoredPhysicalDevices()[0].available).toBe(false);

    // stopDevice 命中 canonical 当前 active serial ⇒ 等价停物理设备
    active = USB;
    manager.stopDevice(USB);
    expect(manager.getPhysicalMonitor(CANON)).toBeNull();
    manager.stopAll();
  });

  it('事件转发：末参追加 canonicalId（legacy 为 null）；transport-* 事件透传', () => {
    const manager = makeManager();
    const calls: unknown[][] = [];
    const transportEvents: unknown[] = [];
    manager.on('callStateChanged', (...args: unknown[]) => calls.push(args));
    manager.on('smsArrived', (...args: unknown[]) => calls.push(args));
    manager.on('transportUnavailable', (e) => transportEvents.push(e));

    // legacy 实例：末参追加 null
    manager.startDevice('legacy-serial');
    manager.getMonitor('legacy-serial')?.emit('smsArrived', { isNew: true });
    expect(calls.at(-1)).toEqual(['legacy-serial', { isNew: true }, null]);

    // canonical
    let active: string | null = USB;
    const cm = manager.startPhysicalDevice({
      canonicalId: CANON,
      activeTransportSerial: USB,
      getActiveTransportSerial: () => active,
      getEpoch: () => 0,
    });
    // DeviceMonitor 实例事件签名 (state, callData)；manager 对外转发为
    // (state, serial, callData, canonicalId)（main.js 既有位置约定不变）。
    // DeviceMonitor 实例事件签名 (state, callData)；manager 对外转发为
    // (state, serial, callData, canonicalId)（main.js:518/559 既有监听约定）。
    cm.emit('callStateChanged', 1, undefined);
    expect(calls.at(-1)).toEqual([1, USB, undefined, CANON]);
    cm.emit('callStateChanged', 0, { isNew: true });
    expect(calls.at(-1)).toEqual([0, USB, { isNew: true }, CANON]);

    active = null;
    cm.emit('transport-unavailable', cm.eventMeta());
    expect(transportEvents).toEqual([{ canonicalId: CANON, serial: USB }]);
    manager.stopAll();
  });
});
