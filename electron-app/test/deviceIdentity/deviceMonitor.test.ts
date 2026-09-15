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
  // T5b2 r1：getSetting/setSetting 用每例清空的 KV Map 兜底：键在 Map 里取
  // Map 值，否则取调用方默认值（_maybeAutoSync 传 'false' ⇒ 未同步会真跑）；
  // sync_completed_* 键落 Map，用于断言恢复补同步的幂等。
  settings: new Map<string, string>(),
  getSetting: vi.fn((key: string, def?: string) => dbSpy.settings.get(key) ?? def ?? 'true'),
  setSetting: vi.fn((key: string, value: string) => {
    if (key.startsWith('sync_completed_')) dbSpy.settings.set(key, value);
  }),
}));

vi.mock('../../src/database.js', () => ({ ...dbSpy }));

vi.mock('../../src/pusher.js', () => ({
  pushNotification: vi.fn(async () => undefined),
  forwardSmsViaRules: vi.fn(async () => []),
  sendTelegramDocument: vi.fn(async () => undefined),
  sendWecomWebhook: vi.fn(async () => undefined),
}));

const courtSpy = vi.hoisted(() => ({
  checkAndProcessCourtLinks: vi.fn(),
  extractCaseNumber: vi.fn(),
  // T5c-0 P2-7：fetchAndSaveSmsLog 走的是动态 import 的同一条后处理管线，
  // 这里必须给出实现（缺失会让 processCourtLinks 抛 not a function 被
  // .catch 吞掉， serial 同源断言就看不到了）。
  processSmsCourtLinks: vi.fn(async (..._args: unknown[]) => []),
}));

vi.mock('../../src/courtPdfDownloader.js', () => ({ ...courtSpy }));

/** syncManager.syncAll() 的“有效完成”默认形状（T5c-0 P2-2 用） */
function validSummary() {
  return {
    calls: { inserted: 12, skipped: 3 },
    sms: { inserted: 40, skipped: 0, pdfCount: 0 },
    mms: { inserted: 0, skipped: 0 },
  };
}

const syncState = vi.hoisted(() => ({
  // 构造入参记录。mock 类必须用普通函数实现（不能是工厂里的 vi.fn(impl)：
  // vitest 在例间清理时会把它打成“not a constructor”）；普通函数不受
  // mock 生命周期影响，构造计数直接读 syncState.constructedSerials。
  constructedSerials: [] as (string | null)[],
  // T5c-0 P2-2：syncAll 的返回值由每例覆盖（取消/error/零行），默认“有效完成”。
  // 修复前 _maybeAutoSync 不看返回值就写完成键，所以旧夹具返回 undefined 也能过。
  summary: validSummary() as unknown,
  /** 非 null ⇒ mock 的 syncAll 抛该消息（走 syncAllHistory 的 catch 路径） */
  throws: null as string | null,
}));

vi.mock('../../src/syncManager.js', () => {
  // 构造计数：canonical 保活态 start() 绝不允许 new SyncManager(null)。
  // T5c-0b P2-8：这里不设 alreadyRunning 开关——syncAllHistory 的“已在进行”守卫读的是
  // 实例字段 monitor.syncManager.running，用例直接伪造那个字段（见 P2-2 表驱动例）。
  function SyncManager(this: any, serial: string | null) {
    syncState.constructedSerials.push(serial);
    this.serial = serial;
    this.running = false;
    this.on = function on() {};
    this.syncAll = async () => {
      if (syncState.throws) throw new Error(syncState.throws);
      return syncState.summary;
    };
    this.cancel = function cancel() {};
  }
  return { SyncManager };
});

import type { DeviceMonitorOptions, DeviceMonitorManager as DeviceMonitorManagerType } from '../../src/deviceMonitor.js';

const { DeviceMonitor, DeviceMonitorManager } = await import('../../src/deviceMonitor.js');

/** 一条 content query 风格的 call_log 行（_id=42，2026-01-02T03:04:05Z） */
const CALL_ROW =
  'Row: 0 _id=42, date=1767323045000, type=1, number=13800000000, duration=12';
const SMS_PROBE_ROW =
  'Row: 0 _id=7, date=1767323045000, type=1, address=13800000000, body=hi';
// T5c-0 P2-3：彩信探测行 + header/addr/parts 三张表的假行
const MMS_PROBE_ROW = 'Row: 0 _id=55, date=1767323045000';
const MMS_HEADER_ROW = 'Row: 0 _id=55, sub=法院文书, date=1767323045000, msg_box=1';
const MMS_ADDR_ROW = 'Row: 0 address=13800000000, type=151, msg_box=1';
const MMS_PARTS_ROW = 'Row: 0 _id=88, mid=55, ct=text/plain, text=开庭通知, _data=null, fn=';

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
  dbSpy.settings.clear();
  // T5c-0 P2-2：syncAll 返回值默认“有效完成”，早退开关全部复位。
  syncState.summary = validSummary();
  syncState.throws = null;
  for (const [key, fn] of Object.entries(dbSpy)) {
    if (key !== 'settings') (fn as ReturnType<typeof vi.fn>).mockClear?.();
  }
  syncState.constructedSerials.length = 0;
});

afterEach(() => {
  // T5b2 r1：只能 clear 不能 restoreAllMocks——restore 会把 vi.mock 工厂里
  // SyncManager/database 的 vi.fn(impl) 实现一并抹掉（下例变 not-a-constructor）。
  // 例内 vi.spyOn 均为每例新建，无须全局 restore。
  vi.clearAllMocks();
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

  it('通道恢复：emit 一次 transport-restored、自动恢复轮询、游标不重置（未经 start() 上膛不补同步）', async () => {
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
    // 未经 start()（_autoSyncArmed=false）恢复不补同步；上膛路径见下组用例
    expect(monitor._autoSyncArmed).toBe(false);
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
// T5b2 r1 P2-1：保活态禁止误同步 + 首次恢复补同步（幂等）
// ---------------------------------------------------------------------------
describe('自动同步守卫（保活态/恢复/legacy）', () => {
  // start() 会起 3s 定时器，每例后停掉避免污染后续用例。
  const liveMonitors: Array<{ stop: () => void }> = [];
  afterEach(() => {
    while (liveMonitors.length) liveMonitors.pop()?.stop();
  });

  function startCanonical(initialActive: string | null) {
    let active: string | null = initialActive;
    const monitor = new DeviceMonitor({
      canonicalId: CANON,
      initialTransportSerial: initialActive,
      getActiveTransportSerial: () => active,
      getEpoch: () => 1,
    });
    liveMonitors.push(monitor);
    monitor.start();
    return {
      monitor,
      setActive(s: string | null) {
        active = s;
      },
    };
  }

  it('canonical 保活态启动（initialTransportSerial=null）：不 new SyncManager、不跑同步、不写 sync_completed，只上膛', () => {
    const { monitor } = startCanonical(null);
    expect(monitor._autoSyncArmed).toBe(true);
    expect(syncState.constructedSerials).toHaveLength(0);
    expect(dbSpy.setSetting).not.toHaveBeenCalled();
    expect(dbSpy.getSetting).not.toHaveBeenCalled();
    expect(monitor.running).toBe(true);
    expect(monitor.transportState).toBe('unavailable');
  });

  it('null→首次恢复（ping 成功）：补触发一次同步（SyncManager 用恢复后的 serial），再 null→恢复不重复；完成键随恢复 serial', async () => {
    const ctx = startCanonical(null);
    const { monitor } = ctx;
    expect(syncState.constructedSerials).toHaveLength(0);

    // 首次恢复（USB）。T5c-0 P2-6：_maybeAutoSync 是 fire-and-forget，完成键在
    // poll 返回后的微任务里才写，“await poll() 就立即断言”是时序赌命中 ⇒ 改用
    // vi.waitFor 等终态（下面第二组断言同理）。
    ctx.setActive(USB);
    await monitor.poll();
    expect(monitor.transportState).toBe('available');
    await vi.waitFor(() => expect(syncState.constructedSerials).toEqual([USB]));
    expect(monitor._autoSyncArmed).toBe(false);
    await vi.waitFor(() =>
      expect(dbSpy.setSetting).toHaveBeenCalledWith(`sync_completed_${USB}`, 'true'),
    );

    // 再次掉线、再次恢复（换通道 WIFI）：已退膛不重复全量
    ctx.setActive(null);
    await monitor.poll();
    expect(monitor.transportState).toBe('unavailable');
    ctx.setActive(WIFI);
    await monitor.poll();
    await vi.waitFor(() => expect(syncState.constructedSerials).toEqual([USB]));
    // 终态：第二次恢复没有再写完成键（第一道：_autoSyncArmed 已退膛）
    expect(dbSpy.setSetting).toHaveBeenCalledTimes(1);
  });

  // T5c-0 P2-1（真实回归点）：旧写法在 poll 恢复分支先退膛，再让 _maybeAutoSync
  // 独立二次解析 currentSerial。healthCheck 的 await 期间 provider 翻 null 时：
  // 膛已退 + 同步被跳过 ⇒ 本进程内首次全量永不再补。
  it('恢复瞬间 provider 翻 null：poll 透传本轮 serial，仍补同步一次（不退膛后落空）', async () => {
    let reads = 0;
    const monitor: any = new DeviceMonitor({
      canonicalId: CANON,
      initialTransportSerial: null,
      // 第一次读（poll 入口）给 USB，之后全翻 null（模拟 await 期间掉线）
      getActiveTransportSerial: () => (reads++ === 0 ? USB : null),
      getEpoch: () => 1,
    });
    liveMonitors.push(monitor);
    monitor.running = true;
    // 先处于保活态（真机上这是 start() 无通道后的常态），再模拟“恢复瞬间掉线”
    monitor.transportState = 'unavailable';
    monitor._autoSyncArmed = true;

    await monitor.poll();

    await vi.waitFor(() => expect(syncState.constructedSerials).toEqual([USB]));
    expect(monitor._autoSyncArmed).toBe(false);
    await vi.waitFor(() =>
      expect(dbSpy.setSetting).toHaveBeenCalledWith(`sync_completed_${USB}`, 'true'),
    );
    // 同轮读侧不得出现不带 -s 的裸 adb（serial 全程透传）
    expect(adbState.serialsSeen).not.toContain('');
  });

  it('_maybeAutoSync(null)：无通道不退膛、不同步、不写键（上膛留给下次恢复）', async () => {
    // 不走 start()，避开 start() 自己触发的 fire-and-forget 同步干扰计数。
    const { monitor } = makeCanonicalMonitor();
    monitor._autoSyncArmed = true;

    await monitor._maybeAutoSync(null);

    expect(monitor._autoSyncArmed).toBe(true);
    expect(syncState.constructedSerials).toHaveLength(0);
    expect(dbSpy.setSetting).not.toHaveBeenCalled();
    expect(dbSpy.getSetting).not.toHaveBeenCalled();
  });

  it('已存在 sync_completed_<恢复 serial> 标记：恢复时即使上膛也不重复全量（第二道 KV 幂等）', async () => {
    dbSpy.settings.set(`sync_completed_${USB}`, 'true');
    const ctx = startCanonical(null);
    const { monitor } = ctx;

    ctx.setActive(USB);
    await monitor.poll();
    expect(syncState.constructedSerials).toHaveLength(0);
    expect(monitor._autoSyncArmed).toBe(false);
    expect(dbSpy.setSetting).not.toHaveBeenCalled();
  });

  it('canonical 启动即在线（serial 非空）：照旧 start() 立即同步一次（旧行为）', async () => {
    startCanonical(USB);
    // start() 内 fire-and-forget：构造同步发生，setSetting 在 await syncAll 后
    await vi.waitFor(() =>
      expect(dbSpy.setSetting).toHaveBeenCalledWith(`sync_completed_${USB}`, 'true'),
    );
    expect(syncState.constructedSerials).toEqual([USB]);
  });

  it('对照：legacy new DeviceMonitor(serial) start() 旧行为不变——立即同步 1 次，serial 即裸 serial', async () => {
    const monitor = new DeviceMonitor(USB);
    liveMonitors.push(monitor);
    monitor.start();
    await vi.waitFor(() =>
      expect(dbSpy.setSetting).toHaveBeenCalledWith(`sync_completed_${USB}`, 'true'),
    );
    expect(monitor.canonicalId).toBeNull();
    expect(monitor._autoSyncArmed).toBe(false);
    expect(syncState.constructedSerials).toEqual([USB]);
  });

  it('保活态手动 syncAllHistory()：无 serial 拒绝同步（绝不 new SyncManager(null)）', async () => {
    const { monitor } = startCanonical(null);
    await monitor.syncAllHistory();
    expect(syncState.constructedSerials).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// T5c-0 P2-2：半同步不得永久标记完成（只有“有效完成”才写 sync_completed_*）
// ---------------------------------------------------------------------------
describe('首次同步完成键（半同步不写键）', () => {
  const KEY = `sync_completed_${USB}`;

  it('有效完成（inserted+skipped 总和 > 0）：写完成键', async () => {
    // 只有 skipped（全量已存在）也算有效完成：设备确实被完整扫过。
    syncState.summary = {
      calls: { inserted: 0, skipped: 7 },
      sms: { inserted: 0, skipped: 0, pdfCount: 0 },
      mms: { inserted: 0, skipped: 0 },
    };
    const { monitor } = makeCanonicalMonitor();
    await monitor._maybeAutoSync();
    expect(dbSpy.setSetting).toHaveBeenCalledWith(KEY, 'true');
    expect(dbSpy.settings.get(KEY)).toBe('true');
  });

  // arm(monitor)：需要伪造实例字段的路径（“已在进行”）直接拿到 monitor（T5c-0b P2-8）。
  const incomplete: Array<[string, (monitor: any) => void]> = [
    ['用户取消（summary.cancelled）', () => {
      syncState.summary = { ...validSummary(), cancelled: true };
    }],
    ['内部异常（SyncManager 把 error 塞进 summary 不抛）', () => {
      syncState.summary = { ...validSummary(), error: 'adb shell failed' };
    }],
    ['零行（查询失败/无数据都返回 inserted:0 skipped:0）', () => {
      syncState.summary = {
        calls: { inserted: 0, skipped: 0 },
        sms: { inserted: 0, skipped: 0, pdfCount: 0 },
        mms: { inserted: 0, skipped: 0 },
      };
    }],
    ['早退：已有同步在进行中（syncAllHistory 返回 null）', (monitor) => {
      // “已在进行”守卫读的是实例字段，直接伪造一个未完成的旧同步。
      monitor.syncManager = { running: true };
    }],
    ['早退：syncAll 抛异常走 catch（返回 null）', () => {
      syncState.throws = 'sync exploded';
    }],
  ];

  it.each(incomplete)('%s ⇒ 不写完成键（下次连接仍会重试）', async (_name, arm) => {
    const { monitor } = makeCanonicalMonitor();
    arm(monitor);
    await monitor._maybeAutoSync();
    expect(dbSpy.setSetting).not.toHaveBeenCalled();
    expect(dbSpy.settings.has(KEY)).toBe(false);
    // 第二道闸（KV）仍会生效：完成键没写 ⇒ 下次仍走到同步分支
    expect(dbSpy.getSetting).toHaveBeenCalledWith(KEY, 'false');
  });

  it('syncAllHistory 返回形状：成功透传 summary；已在进行/异常/无通道返回 null', async () => {
    const ctx = makeCanonicalMonitor();
    const { monitor } = ctx;

    expect(await monitor.syncAllHistory()).toEqual(validSummary());

    (monitor as any).syncManager = { running: true };
    expect(await monitor.syncAllHistory()).toBeNull();
    (monitor as any).syncManager = null;

    syncState.throws = 'boom';
    expect(await monitor.syncAllHistory()).toBeNull();

    const constructedBefore = syncState.constructedSerials.length;
    ctx.setActive(null);
    expect(await monitor.syncAllHistory()).toBeNull();
    // 无通道绝不再构造 SyncManager（旧行为 new SyncManager(null) 会退化成裸 adb）
    expect(syncState.constructedSerials).toHaveLength(constructedBefore);
  });
});

// ---------------------------------------------------------------------------
// T5b2 r1 P2-4：fetch 命令与写入 serial 同源 + 无通道守卫
// ---------------------------------------------------------------------------
describe('fetchAndSave* 通道同源守卫', () => {
  it('call log：buildContentQueryCommand 显式吃入口 serial，addCall.device_id 与命令同源（canonical 两列照带）', async () => {
    adbState.rowsByUri.set('content://call_log/calls', CALL_ROW);
    const ctx = makeCanonicalMonitor();
    const { monitor } = ctx;
    ctx.setActive(WIFI);
    const buildSpy = vi.spyOn(monitor, 'buildContentQueryCommand');

    await monitor.fetchAndSaveCallLog();

    // 命令不再内部二次取 currentSerial：serial 作为第 4 参显式传入
    expect(buildSpy).toHaveBeenCalledWith(
      'content://call_log/calls',
      '_id:date:type:number:duration',
      "--sort 'date DESC'",
      WIFI,
    );
    expect(dbSpy.addCall).toHaveBeenCalledTimes(1);
    const arg = dbSpy.addCall.mock.calls[0][0];
    expect(arg.device_id).toBe(WIFI);
    expect(arg.physical_device_id).toBe(CANON);
    expect(arg.identity_epoch).toBe(3);
    expect(adbState.serialsSeen).toContain(WIFI);
  });

  it('sms log：命令显式吃入口 serial，addSms.device_id 同源且非空', async () => {
    adbState.rowsByUri.set('content://sms', SMS_PROBE_ROW);
    const ctx = makeCanonicalMonitor();
    const { monitor } = ctx;
    ctx.setActive(WIFI);
    const buildSpy = vi.spyOn(monitor, 'buildContentQueryCommand');

    const ok = await monitor.fetchAndSaveSmsLog();
    expect(ok).toBe(true);
    expect(buildSpy).toHaveBeenCalledWith(
      'content://sms',
      '_id:date:type:address:body',
      "--sort 'date DESC'",
      WIFI,
    );
    expect(dbSpy.addSms).toHaveBeenCalledTimes(1);
    const arg = dbSpy.addSms.mock.calls[0][0];
    expect(arg.device_id).toBe(WIFI);
    expect(arg.physical_device_id).toBe(CANON);
    expect(adbState.serialsSeen).toContain(WIFI);

    // T5c-0 P2-7：法院文书后处理管线（共享 processSmsCourtLinks）收到的 serial 必须
    // 与写入同源。processCourtLinks 走动态 import + fire-and-forget ⇒ 等终态。
    await vi.waitFor(() =>
      expect(courtSpy.processSmsCourtLinks).toHaveBeenCalledWith(
        1,
        'hi',
        WIFI,
        expect.any(Function),
      ),
    );
  });

  // 修复前真实缺陷：serial=null 时命令退化成裸 `adb shell`（另一台设备正连着
  // 会把别人的话单/短信拉回来），且写入 device_id NULL（或构造期旧 serial）。
  it('保活态（currentSerial=null）：call/sms fetch 直接返回，不发 adb、不写库（与 downloadMmsAttachment 同口径）', async () => {
    adbState.rowsByUri.set('content://call_log/calls', CALL_ROW);
    adbState.rowsByUri.set('content://sms', SMS_PROBE_ROW);
    const monitor = new DeviceMonitor({
      canonicalId: CANON,
      initialTransportSerial: null,
      getActiveTransportSerial: () => null,
      getEpoch: () => 0,
    });

    await monitor.fetchAndSaveCallLog();
    expect(await monitor.fetchAndSaveSmsLog()).toBe(false);
    expect(dbSpy.addCall).not.toHaveBeenCalled();
    expect(dbSpy.addSms).not.toHaveBeenCalled();
    expect(adbState.serialsSeen).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // T5c-0 P2-3：采信采集与 call/sms 同口径（入口一取、三命令同源、device_id 不回退）
  // 修复前：fetchAndSaveMmsLog 入口不解析 serial，queryMms* 各自取三次，且 device_id
  // 写 `this.currentSerial ?? this.serial`（可回退到构造期死通道），中途翻 null 时
  // 命令退化成不带 -s 的裸 adb，可能把**另一台**设备的采信按 (physical,epoch,android_id)
  // 唯一索引占位固化。
  // ---------------------------------------------------------------------------
  // ⚠ T5c-0b P2-10：本例是 **wiring-pin**（钉住“入口一取、三命令与写入同源”这层接线），
  // 修复前后都能过：它不断言“翻 null 时跳过”，也不断言游标。真回归保护在
  // 下面两例（mid-poll 串设备 / 无通道不推游标）与 :777 的无通道守卫。
  it('mms：入口 serial 透传给 queryMmsHeader/Addr/Parts，addMms.device_id 与命令同源', async () => {
    // rowsByUri 按插入序试探：更具体的 URI 必须先注册（addr/parts 都包含 content://mms）
    adbState.rowsByUri.set('content://mms/55/addr', MMS_ADDR_ROW);
    adbState.rowsByUri.set('content://mms/part', MMS_PARTS_ROW);
    adbState.rowsByUri.set('content://mms', MMS_HEADER_ROW);
    const ctx = makeCanonicalMonitor();
    const { monitor } = ctx;
    // 构造期 this.serial=USB（已死通道），active 现在是 WIFI
    ctx.setActive(WIFI);
    const headerSpy = vi.spyOn(monitor, 'queryMmsHeader');
    const addrSpy = vi.spyOn(monitor, 'queryMmsAddr');
    const partsSpy = vi.spyOn(monitor, 'queryMmsParts');

    await monitor.fetchAndSaveMmsLog('55');

    expect(headerSpy).toHaveBeenCalledWith('55', WIFI);
    expect(addrSpy).toHaveBeenCalledWith('55', WIFI);
    expect(partsSpy).toHaveBeenCalledWith('55', WIFI);
    expect(dbSpy.addMms).toHaveBeenCalledTimes(1);
    const arg = dbSpy.addMms.mock.calls[0][0];
    expect(arg.device_id).toBe(WIFI);
    expect(arg.physical_device_id).toBe(CANON);
    expect(arg.identity_epoch).toBe(3);
    expect(arg.content).toBe('开庭通知');
    // 命令与写入同源：全程只打 WIFI，不出现构造期 USB，也不出现裸 adb（''）
    expect(adbState.serialsSeen).toContain(WIFI);
    expect(adbState.serialsSeen).not.toContain(USB);
    expect(adbState.serialsSeen).not.toContain('');
  });

  // T5c-0b P2-4 后本例口径变更：poll 把**本轮已解析的 serial** 透传给
  // fetchAndSaveMmsLog ⇒ “mid-poll 翻 null”不再是“fetch 看不到通道而跳过”（那是旧写法
  // 探测与采集不同源的副作用），而是“探测与采集仍打同一 transport”。
  // 不变的保护：绝不出现不带 -s 的裸 adb、绝不串到另一台（WIFI）。
  it('mms：mid-poll 翻 null ⇒ 探测与采集仍打本轮 USB（不裸 adb、不串设备），采成即推游标', async () => {
    // 探测与 header 共用 content://mms 前缀：用 header 行同时满足两者（_id=55）
    adbState.rowsByUri.set('content://mms/55/addr', MMS_ADDR_ROW);
    adbState.rowsByUri.set('content://mms/part', MMS_PARTS_ROW);
    adbState.rowsByUri.set('content://mms', MMS_HEADER_ROW);
    let reads = 0;
    const monitor: any = new DeviceMonitor({
      canonicalId: CANON,
      initialTransportSerial: USB,
      // poll 入口读到 USB（本轮全程用它），之后翻 null
      getActiveTransportSerial: () => (reads++ === 0 ? USB : null),
      getEpoch: () => 1,
    });
    monitor.running = true;
    monitor.lastMmsId = '54';

    await monitor.poll();

    expect(dbSpy.addMms).toHaveBeenCalledTimes(1);
    const arg = dbSpy.addMms.mock.calls[0][0];
    expect(arg.device_id).toBe(USB);
    expect(arg.physical_device_id).toBe(CANON);
    expect(arg.identity_epoch).toBe(1);
    expect(arg.content).toBe('开庭通知');
    // 游标按采成推进（本例 fetch 返回 true）
    expect(monitor.lastMmsId).toBe('55');
    // 关键：本轮所有 adb 调用（ping/dumpsys/content query）全部带着 -s USB；
    // 修复前 fetchAndSaveMmsLog 会发出三句不带 -s 的裸 adb（读到另一台设备）。
    expect(adbState.serialsSeen.length).toBeGreaterThan(0);
    expect(adbState.serialsSeen).not.toContain('');
    expect(adbState.serialsSeen).not.toContain(WIFI);
  });

  // ---------------------------------------------------------------------------
  // T5c-0b P2-4：彩信游标不得早于 fetch 成功推进
  // 修复前：checkMmsState 先 this.lastMmsId = latestMmsId 再 await fetch 且不读结果
  // ⇒ “无通道跳过”那条彩信永不入库（对比 checkSmsState 是成功才推）。
  // 现在：fetchAndSaveMmsLog 返回布尔，只有“无通道”是 false（解析/部分失败 true，
  // 同一台设备侧那条彩信不会消失，重跑只会再失败一次 ⇒ 防死循环）。
  // ---------------------------------------------------------------------------
  const mmsCursorCases: Array<{
    name: string;
    active: string | null;
    rows: Array<[string, string]>;
    wantCursor: string;
    wantSaved: number;
    wantEmit: number;
  }> = [
    {
      name: '采成（header/addr/parts 都有行）⇒ 游标推进',
      active: USB,
      rows: [
        ['content://mms/55/addr', MMS_ADDR_ROW],
        ['content://mms/part', MMS_PARTS_ROW],
        ['content://mms', MMS_HEADER_ROW],
      ],
      wantCursor: '55',
      wantSaved: 1,
      wantEmit: 1,
    },
    {
      name: 'header 查不到⇒ 仍算已处理（防同一条死循环重采），游标推进',
      active: USB,
      rows: [
        // 更具体的键先注册：探测行仍能拿到，但 header 查询拿到空输出
        ['--projection _id:sub', ''],
        ['content://mms', MMS_PROBE_ROW],
      ],
      wantCursor: '55',
      wantSaved: 0,
      // 采过但解析失败时仍发事件（旧行为，前端只是刷新列表），只有“没采”必须静默
      wantEmit: 1,
    },
    {
      name: '无可用通道（fetch 返回 false）⇒ 游标不推进',
      active: null,
      rows: [
        ['content://mms/55/addr', MMS_ADDR_ROW],
        ['content://mms/part', MMS_PARTS_ROW],
        ['content://mms', MMS_HEADER_ROW],
      ],
      wantCursor: '54',
      wantSaved: 0,
      wantEmit: 0,
    },
  ];

  it.each(mmsCursorCases)('mms 游标口径：$name', async ({ active, rows, wantCursor, wantSaved, wantEmit }) => {
    for (const [uri, row] of rows) adbState.rowsByUri.set(uri, row);
    const monitor: any = new DeviceMonitor({
      canonicalId: CANON,
      initialTransportSerial: USB,
      getActiveTransportSerial: () => active,
      getEpoch: () => 1,
    });
    monitor.lastMmsId = '54';
    const arrived = vi.fn();
    monitor.on('mmsArrived', arrived);

    // 本轮 serial 就是“轮入口解析值”（poll 不会把 null 送到这里，这里直接驱动
    // checkMmsState 以钉住游标口径本身）
    await monitor.checkMmsState(active);

    expect(monitor.lastMmsId).toBe(wantCursor);
    expect(dbSpy.addMms).toHaveBeenCalledTimes(wantSaved);
    // 没采 ⇒ 不能报“新彩信”（前端不刷新）；采过（含解析失败）⇒ 照旧报一次
    expect(arrived).toHaveBeenCalledTimes(wantEmit);
  });

  it('mms：无通道跳过的那条在通道恢复后补采（同一轮不报事件，恢复后游标才推）', async () => {
    adbState.rowsByUri.set('content://mms/55/addr', MMS_ADDR_ROW);
    adbState.rowsByUri.set('content://mms/part', MMS_PARTS_ROW);
    adbState.rowsByUri.set('content://mms', MMS_HEADER_ROW);
    let active: string | null = null;
    const monitor: any = new DeviceMonitor({
      canonicalId: CANON,
      initialTransportSerial: USB,
      getActiveTransportSerial: () => active,
      getEpoch: () => 7,
    });
    monitor.lastMmsId = '54';
    const arrived = vi.fn();
    monitor.on('mmsArrived', arrived);

    // 第一轮：无通道 ⇒ 不入库、不推游标、不报事件
    await monitor.checkMmsState(active);
    expect(monitor.lastMmsId).toBe('54');
    expect(dbSpy.addMms).not.toHaveBeenCalled();
    expect(arrived).not.toHaveBeenCalled();

    // 第二轮：通道恢复（另一 transport WIFI）⇒ 同一台 id=55 被补采，游标才推进
    active = WIFI;
    await monitor.checkMmsState(active);
    expect(dbSpy.addMms).toHaveBeenCalledTimes(1);
    const arg = dbSpy.addMms.mock.calls[0][0];
    expect(arg.device_id).toBe(WIFI);
    expect(arg.identity_epoch).toBe(7);
    expect(arg.content).toBe('开庭通知');
    expect(monitor.lastMmsId).toBe('55');
    expect(arrived).toHaveBeenCalledTimes(1);

    // 第三轮：已采过 ⇒ 不重复入库也不回退游标
    await monitor.checkMmsState(active);
    expect(dbSpy.addMms).toHaveBeenCalledTimes(1);
    expect(monitor.lastMmsId).toBe('55');
  });

  it('mms：无通道（保活态）直接 return false，device_id 不回退构造期 serial', async () => {
    adbState.rowsByUri.set('content://mms', MMS_HEADER_ROW);
    const monitor = new DeviceMonitor({
      canonicalId: CANON,
      initialTransportSerial: USB,
      getActiveTransportSerial: () => null,
      getEpoch: () => 1,
    });

    expect(await monitor.fetchAndSaveMmsLog('55')).toBe(false);

    expect(dbSpy.addMms).not.toHaveBeenCalled();
    expect(adbState.serialsSeen).toHaveLength(0);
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
