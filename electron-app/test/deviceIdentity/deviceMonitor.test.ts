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
  /** dumpsys telephony.registry 的输出（checkCallState 透传用例需要） */
  dumpsysOut: '' as string,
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
    if (cmdArgs.includes('dumpsys')) {
      return { success: true, output: adbState.dumpsysOut };
    }
    return { success: true, output: '' };
  }),
  runAdbExecOut: vi.fn(async (serial: string) => {
    adbState.serialsSeen.push(serial);
    return { success: false, data: null };
  }),
  // T6：healthCheck 收编到 pingAdbDevice（同 echo ping 口径）。deviceMonitor 测试
  // 沿旧 runAdbCommand-ping 分支断言 serialsSeen / pingFail，这里等价转发；
  // 空 serial 与真实实现一致：直接 false，不记录（旧 healthCheck 的 !serial 早返回）。
  pingAdbDevice: vi.fn(async (serial: string) => {
    if (!serial) return false;
    adbState.serialsSeen.push(serial);
    return !adbState.pingFail;
  }),
  // 方案 D（2026-10-19 无线稳定性评审）：deviceMonitor.start() 用它设判死阈值。
  // 测试侧逐字镜像生产规则（生产行为由 test/deviceIdentity/adbPing.test.ts 的
  // 表直接钉——谓词本体在 adb.js，改规则时两侧同步义务同 pingAdbDevice 转发注）。
  isWirelessSerial: vi.fn((serial: string | null | undefined) => {
    const s = typeof serial === 'string' ? serial : '';
    return s.includes('._adb-tls-connect._tcp') || /^\d+\.\d+\.\d+\.\d+:\d+$/.test(s);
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

const pushSpy = vi.hoisted(() => ({
  // 入参标 unknown[]：mock.calls 默认推成 [] 会让下方"设备"字段断言报 TS2493
  pushNotification: vi.fn(async (..._args: unknown[]) => undefined),
  forwardSmsViaRules: vi.fn(async () => []),
  sendTelegramDocument: vi.fn(async () => undefined),
  sendWecomWebhook: vi.fn(async () => undefined),
}));

vi.mock('../../src/pusher.js', () => ({ ...pushSpy }));

// T11-D：deviceLabels 注入假 resolveDeviceLabel（默认 null ⇒ 展示退 serial，
// 既有用例行为不变）；推送文本"设备"字段的别名断言见下方专节。
// 必须 mock：真实现会打开 SQLite（本套件无 DB 夹具）。
const labelSpy = vi.hoisted(() => ({
  resolveDeviceLabel: vi.fn((_s: string) => null as string | null),
}));

vi.mock('../../src/deviceIdentity/deviceLabels', () => ({ ...labelSpy }));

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
  /**
   * T5c-1：SyncManager 的**原始构造入参**（legacy = 裸 serial 字符串，
   * canonical = `{ getSerial, canonicalId, epoch, types }` 对象）。
   * constructedSerials 只够看“legacy 冻结构造值”，断言 provider 化必须看原始入参。
   */
  constructedArgs: [] as unknown[],
  /**
   * T5c-1：mock 在**每个阶段开始时**调用一次 getSerial() 并记录返回值，
   * 用于钉「阶段现取、不冻结构造期 serial」这条新语义（真实现同理）。
   */
  resolvedSerials: [] as (string | null)[],
  /** 本轮实际跑过的阶段名（真 SyncManager 只登记跑过的阶段 ⇒ summary 只有这些键） */
  ranTypes: [] as string[],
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
  function SyncManager(this: any, serialOrOptions: string | null | Record<string, unknown>) {
    const options =
      serialOrOptions && typeof serialOrOptions === 'object'
        ? (serialOrOptions as {
            serial?: string | null;
            canonicalId?: string | null;
            types?: string[] | null;
            getSerial?: () => string | null;
          })
        : null;
    syncState.constructedArgs.push(serialOrOptions);
    // legacy：入参就是冻结构造的裸 serial；canonical：入参对象不携带裸 serial（每阶段现取）。
    const serial = options ? (options.serial ?? null) : (serialOrOptions as string | null);
    syncState.constructedSerials.push(serial === undefined ? null : serial);
    this.serial = serial;
    this.canonicalId = options ? options.canonicalId ?? null : null;
    this.types = options && Array.isArray(options.types) ? options.types : null;
    this.getSerial = options && typeof options.getSerial === 'function' ? options.getSerial : null;
    this.running = false;
    this.on = function on() {};
    this.syncAll = async () => {
      const types = this.types ?? ['calls', 'sms', 'mms'];
      const full = (syncState.summary || {}) as Record<string, unknown>;
      // 真实现口径：阶段开始时才解析 serial；summary 只登记实际跑过的阶段。
      const picked: Record<string, unknown> = {};
      for (const type of types) {
        syncState.ranTypes.push(type);
        const resolved = this.getSerial ? this.getSerial() : this.serial;
        syncState.resolvedSerials.push(resolved);
        // 真实现口径：阶段开始时取不到通道 ⇒ 该类 queryFailed（不写位、不发裸 adb）
        if (resolved === null || String(resolved).trim() === '') {
          picked[type] = { inserted: 0, skipped: 0, queryFailed: true };
        } else if (type in full) {
          picked[type] = full[type];
        }
      }
      for (const extra of ['cancelled', 'error']) {
        if (extra in full) picked[extra] = full[extra];
      }
      if (syncState.throws) throw new Error(syncState.throws);
      return types.length === 3 && !this.types ? syncState.summary : picked;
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

/**
 * 假 device_sync_state 端口（T5c-1）：canonical 自动同步的水位唯一来源。
 *
 * 不注入的话，DeviceMonitor 会用生产端口（deviceRepository → 真库），在单测里
 * 抛错被 _maybeAutoSync 的 try/catch 保守吃掉（“读不到 ⇒ 不发起全量”），
 * 测试就看不出水位到底写没写。真库集成见 test/deviceIdentity/syncCanonical.test.ts。
 */
function makeSyncStore(
  initial: { completed?: string[]; transports?: string[]; failRead?: boolean; failWrite?: boolean } = {},
) {
  const stamp = '2026-09-16T00:00:00.000Z';
  const rows = new Map<string, { completed_at: string | null }>();
  for (const type of initial.completed ?? []) rows.set(type, { completed_at: stamp });
  const transports = (initial.transports ?? [USB]).map((serial) => ({ transport_serial: serial }));
  return {
    rows,
    transports,
    getSyncState: vi.fn((canonicalId: string, dataType: string) => {
      if (initial.failRead) throw new Error('SQLITE_BUSY read');
      return canonicalId === CANON ? rows.get(dataType) ?? null : null;
    }),
    upsertSyncState: vi.fn((canonicalId: string, dataType: string, input: { completed?: boolean }) => {
      if (initial.failWrite) throw new Error('SQLITE_BUSY write');
      const row = { completed_at: input.completed === true ? stamp : null };
      rows.set(dataType, row);
      return row;
    }),
    listTransports: vi.fn(() => transports),
  };
}

type FakeSyncStore = ReturnType<typeof makeSyncStore>;

function makeCanonicalMonitor(
  overrides: Partial<DeviceMonitorOptions> & { syncStore?: FakeSyncStore } = {},
) {
  let active: string | null = USB;
  const getActiveTransportSerial = vi.fn(() => active);
  const getEpoch = vi.fn(() => 3);
  const { syncStore = makeSyncStore(), ...rest } = overrides;
  const monitor = new DeviceMonitor({
    canonicalId: CANON,
    initialTransportSerial: USB,
    getActiveTransportSerial,
    getEpoch,
    syncStateStore: syncStore,
    ...rest,
  });
  return {
    monitor,
    getActiveTransportSerial,
    getEpoch,
    /** 水位端口（store / syncStore 同一对象，便于用例两种读法） */
    store: syncStore,
    syncStore,
    setActive(s: string | null) {
      active = s;
    },
  };
}

beforeEach(() => {
  adbState.pingFail = false;
  adbState.dumpsysOut = '';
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
  syncState.constructedArgs.length = 0;
  syncState.resolvedSerials.length = 0;
  syncState.ranTypes.length = 0;
  // T11-D：afterEach 只做 clearAllMocks（不清实现），这里显式复位默认 null 实现，
  // 防止别名用例的 mockReturnValue 泄漏到后续用例。
  labelSpy.resolveDeviceLabel.mockImplementation(() => null);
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

  function startCanonical(
    initialActive: string | null,
    store: FakeSyncStore = makeSyncStore(),
  ) {
    let active: string | null = initialActive;
    const monitor = new DeviceMonitor({
      canonicalId: CANON,
      initialTransportSerial: initialActive,
      getActiveTransportSerial: () => active,
      getEpoch: () => 1,
      syncStateStore: store,
    });
    liveMonitors.push(monitor);
    monitor.start();
    return {
      monitor,
      store,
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

  it('canonical null→首次恢复：provider 对象构造 SyncManager、阶段现取 serial、逐类写 device_sync_state 水位（不写旧 KV）；再恢复不重跑', async () => {
    const ctx = startCanonical(null);
    const { monitor, store } = ctx;
    expect(syncState.constructedArgs).toHaveLength(0);

    // 首次恢复（USB）。T5c-0 P2-6：_maybeAutoSync 是 fire-and-forget，水位在 poll
    // 返回后的微任务里才写 ⇒ 用 vi.waitFor 等终态，不赌时序。
    ctx.setActive(USB);
    await monitor.poll();
    expect(monitor.transportState).toBe('available');
    await vi.waitFor(() => expect(syncState.constructedArgs).toHaveLength(1));

    // T5c-1：不再冻结构造 serial，而是交 provider 对象 + 本轮仍缺水位的类型
    const arg = syncState.constructedArgs[0] as {
      canonicalId: string;
      getSerial: () => string | null;
      epoch: () => number;
      types: string[];
    };
    expect(arg.canonicalId).toBe(CANON);
    expect(arg.types).toEqual(['calls', 'sms', 'mms']);
    expect(arg.getSerial()).toBe(USB);
    expect(arg.epoch()).toBe(1);
    // 阶段开始时各解析一次（三类 ⇒ 3 次），同阶段的命令与写入 device_id 同源
    expect(syncState.resolvedSerials).toEqual([USB, USB, USB]);
    expect(monitor._autoSyncArmed).toBe(false);
    // 三类水位全部落位；旧 KV 不再由 canonical 路径书写（D4：KV 只读保留）
    await vi.waitFor(() => expect([...store.rows.keys()].sort()).toEqual(['calls', 'mms', 'sms']));
    expect([...store.rows.values()].every((row) => typeof row.completed_at === 'string')).toBe(true);
    expect(dbSpy.setSetting).not.toHaveBeenCalled();

    // 再掉线、再恢复（换通道 WIFI）：退膛 + 水位两道闸都不重复全量
    ctx.setActive(null);
    await monitor.poll();
    expect(monitor.transportState).toBe('unavailable');
    ctx.setActive(WIFI);
    await monitor.poll();
    expect(syncState.constructedArgs).toHaveLength(1);
    expect(store.rows.size).toBe(3);
    expect(dbSpy.setSetting).not.toHaveBeenCalled();
  });

  // T5c-0 P2-1（真实回归点）：旧写法在 poll 恢复分支先退膛，再让 _maybeAutoSync
  // 独立二次解析 currentSerial ⇒ healthCheck 的 await 期间 provider 翻 null 时
  // 膛已退 + 同步被跳过，本进程内首次全量永不再补。
  // T5c-1 追加口径：阶段现取到 null ⇒ 该类 queryFailed ⇒ 不写位、绝不发裸 adb。
  it('恢复瞬间 provider 翻 null：poll 透传本轮 serial 仍补同步一次；阶段现取 null ⇒ 不写位、保持上膛', async () => {
    let reads = 0;
    const store = makeSyncStore();
    const monitor: any = new DeviceMonitor({
      canonicalId: CANON,
      initialTransportSerial: null,
      // 第一次读（poll 入口）给 USB，之后全翻 null（模拟 await 期间掉线）
      getActiveTransportSerial: () => (reads++ === 0 ? USB : null),
      getEpoch: () => 1,
      syncStateStore: store,
    });
    liveMonitors.push(monitor);
    monitor.running = true;
    // 先处于保活态（真机上这是 start() 无通道后的常态），再模拟“恢复瞬间掉线”
    monitor.transportState = 'unavailable';
    monitor._autoSyncArmed = true;

    await monitor.poll();

    await vi.waitFor(() => expect(syncState.constructedArgs).toHaveLength(1));
    const arg = syncState.constructedArgs[0] as { getSerial: () => string | null };
    // 本轮确实发起了（入口 serial 用 poll 透传的 USB，不是二次取值落空）
    expect(arg.getSerial()).toBeNull();
    // 阶段开始时现取 ⇒ 拿到掉线后的 null（不是构造期冻结的 USB）
    expect(syncState.resolvedSerials).toEqual([null, null, null]);
    // 三类都没采成 ⇒ 一个位都不写；旧 KV 也不写；无效完成 ⇒ 重新上膛（1 < 3）
    expect(store.rows.size).toBe(0);
    expect(dbSpy.setSetting).not.toHaveBeenCalled();
    expect(monitor._autoSyncAttempts).toBe(1);
    expect(monitor._autoSyncArmed).toBe(true);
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

  it('旧 KV 桥接证据：canonical 名下任一 transport 曾整体完成 ⇒ 升级后不重灌全量（跳过并退膛，不新写位）', async () => {
    dbSpy.settings.set(`sync_completed_${USB}`, 'true');
    const ctx = startCanonical(null, makeSyncStore({ transports: [USB, WIFI] }));
    const { monitor, store } = ctx;

    ctx.setActive(USB);
    await monitor.poll();
    expect(syncState.constructedArgs).toHaveLength(0);
    expect(monitor._autoSyncArmed).toBe(false);
    expect(dbSpy.setSetting).not.toHaveBeenCalled();
    // 桥接只读不写：device_sync_state 不新增行（正式迁移留 T9）
    expect(store.rows.size).toBe(0);
    expect(store.getSyncState).toHaveBeenCalledWith(CANON, 'calls');
    expect(dbSpy.getSetting).toHaveBeenCalledWith(`sync_completed_${USB}`, 'false');
  });

  it('canonical 启动即在线：start() 照旧立即发起一次，逐类写 device_sync_state（不再写旧 KV）', async () => {
    const ctx = startCanonical(USB);
    // start() 内 fire-and-forget：旧断言等的是 setSetting，T5c-1 起等水位落位
    await vi.waitFor(() => expect([...ctx.store.rows.keys()].sort()).toEqual(['calls', 'mms', 'sms']));
    expect(syncState.constructedArgs).toHaveLength(1);
    const arg = syncState.constructedArgs[0] as { canonicalId: string; types: string[] };
    expect(arg.canonicalId).toBe(CANON);
    expect(arg.types).toEqual(['calls', 'sms', 'mms']);
    expect(ctx.monitor._autoSyncArmed).toBe(false);
    expect(dbSpy.setSetting).not.toHaveBeenCalled();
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
// T5c-1：canonical 逐 data_type 写水位（queryFailed 的类不写、0 行的类照写、
// 抢占保留上膛、无效完成重上膛 ≤3 次）。旧 KV sync_completed_* 只有 legacy
// 路径仍会写（见下一组 legacy 对照），本组一律断言“不写 KV”。
// ---------------------------------------------------------------------------
describe('首次同步水位（逐类写位 / 不写位 / 抢占 / 重上膛 ≤3）', () => {
  const KEY = `sync_completed_${USB}`;
  const ok = (inserted: number, skipped: number) => ({ inserted, skipped, queryFailed: false });
  const failed = { inserted: 0, skipped: 0, queryFailed: true };

  it('三类均采集成功（哪怕 0 行）⇒ 三类都写位、不写 KV、attempts 归零', async () => {
    // 「查到 0 行」在新口径下就是完成：否则确无历史的设备每次重启都会重跑全量。
    syncState.summary = {
      calls: { ...ok(0, 7) },
      sms: { inserted: 0, skipped: 0, pdfCount: 0, queryFailed: false },
      mms: { ...ok(0, 0) },
    };
    const { monitor, store } = makeCanonicalMonitor();
    monitor._autoSyncAttempts = 2;
    monitor._autoSyncArmed = true;

    await monitor._maybeAutoSync();

    expect([...store.rows.keys()].sort()).toEqual(['calls', 'mms', 'sms']);
    expect(dbSpy.setSetting).not.toHaveBeenCalled();
    expect(dbSpy.settings.has(KEY)).toBe(false);
    expect(monitor._autoSyncAttempts).toBe(0);
    expect(monitor._autoSyncArmed).toBe(false);
  });

  const notCompleted: Array<[string, () => void]> = [
    ['用户取消（summary.cancelled）', () => {
      syncState.summary = { ...validSummary(), cancelled: true };
    }],
    ['内部异常（SyncManager 把 error 塞进 summary 不抛）', () => {
      syncState.summary = { ...validSummary(), error: 'adb shell failed' };
    }],
    ['三类查询全部失败（每类 queryFailed:true）', () => {
      syncState.summary = { calls: { ...failed }, sms: { ...failed }, mms: { ...failed } };
    }],
    ['早退：syncAll 抛异常走 syncAllHistory 的 catch（返回 null）', () => {
      syncState.throws = 'sync exploded';
    }],
  ];

  it.each(notCompleted)('%s ⇒ 一个类都不写位、不写 KV、重新上膛（下次恢复只补这些）', async (_name, arm) => {
    const { monitor, store } = makeCanonicalMonitor();
    monitor._autoSyncArmed = true;
    arm();

    await monitor._maybeAutoSync();

    expect(store.rows.size).toBe(0);
    expect(dbSpy.setSetting).not.toHaveBeenCalled();
    expect(dbSpy.settings.has(KEY)).toBe(false);
    expect(monitor._autoSyncAttempts).toBe(1);
    expect(monitor._autoSyncArmed).toBe(true);
  });

  it('抢占：本实例已有 SyncManager 在跑 ⇒ 静默保留上膛、不开第二路、不计数', async () => {
    const { monitor, store } = makeCanonicalMonitor();
    monitor._autoSyncArmed = true;
    monitor.syncManager = { running: true };

    await monitor._maybeAutoSync();

    expect(syncState.constructedArgs).toHaveLength(0);
    expect(store.rows.size).toBe(0);
    expect(monitor._autoSyncAttempts).toBe(0);
    expect(monitor._autoSyncArmed).toBe(true);
    expect(dbSpy.setSetting).not.toHaveBeenCalled();
  });

  it('部分失败（P2-2a 根治）：只有 sms queryFailed ⇒ calls/mms 写位、sms 不写；第二轮 types 只裁到 sms', async () => {
    syncState.summary = {
      calls: { ...ok(3, 0) },
      sms: { inserted: 0, skipped: 0, pdfCount: 0, queryFailed: true },
      mms: { ...ok(1, 2) },
    };
    const { monitor, store } = makeCanonicalMonitor();
    monitor._autoSyncArmed = true;

    await monitor._maybeAutoSync();

    expect([...store.rows.keys()].sort()).toEqual(['calls', 'mms']);
    expect(monitor._autoSyncArmed).toBe(true);
    expect(monitor._autoSyncAttempts).toBe(1);

    // 第二轮（通道再恢复）：只补仍缺的 sms，不再重跑已完成的 calls/mms
    syncState.summary = { sms: { inserted: 5, skipped: 0, pdfCount: 0, queryFailed: false } };
    await monitor._maybeAutoSync();
    const second = syncState.constructedArgs[1] as { types: string[] };
    expect(second.types).toEqual(['sms']);
    expect([...store.rows.keys()].sort()).toEqual(['calls', 'mms', 'sms']);
    expect(monitor._autoSyncArmed).toBe(false);
    expect(monitor._autoSyncAttempts).toBe(0);
  });

  it('重上膛熔断：连续 3 轮全失败后不再自动重试（armed 保持 false），水位一格不写', async () => {
    syncState.summary = { calls: { ...failed }, sms: { ...failed }, mms: { ...failed } };
    const { monitor, store } = makeCanonicalMonitor();

    for (let round = 1; round <= 3; round += 1) {
      monitor._autoSyncArmed = true; // 模拟每轮 transport-restored
      await monitor._maybeAutoSync();
      expect(syncState.constructedArgs).toHaveLength(round);
      expect(monitor._autoSyncAttempts).toBe(round);
    }
    // 第 3 次后不再上膛 ⇒ poll 的恢复分支不会再触发（不是无限重试）
    expect(monitor._autoSyncArmed).toBe(false);
    expect(store.rows.size).toBe(0);
    expect(dbSpy.setSetting).not.toHaveBeenCalled();
  });

  it('水位读失败（SQLITE_BUSY）⇒ 保守不发起全量、不退膛（不把“读不到”当“没同步过”）', async () => {
    const { monitor } = makeCanonicalMonitor({ syncStore: makeSyncStore({ failRead: true }) });
    monitor._autoSyncArmed = true;

    await monitor._maybeAutoSync();

    expect(syncState.constructedArgs).toHaveLength(0);
    expect(monitor._autoSyncArmed).toBe(true);
    expect(dbSpy.setSetting).not.toHaveBeenCalled();
  });

  it('水位写失败（SQLITE_BUSY）⇒ 不抛给调用方、不误判为已补齐 ⇒ 保持上膛', async () => {
    const { monitor, store } = makeCanonicalMonitor({ syncStore: makeSyncStore({ failWrite: true }) });
    monitor._autoSyncArmed = true;

    await expect(monitor._maybeAutoSync()).resolves.toBeUndefined();

    expect(store.rows.size).toBe(0);
    expect(monitor._autoSyncArmed).toBe(true);
    expect(monitor._autoSyncAttempts).toBe(1);
  });

  it('已有水位的类不再重复请求：只把缺水位类型交给 SyncManager（types 裁剪）', async () => {
    const store = makeSyncStore({ completed: ['calls'] });
    const { monitor } = makeCanonicalMonitor({ syncStore: store });
    monitor._autoSyncArmed = true;

    await monitor._maybeAutoSync();

    const arg = syncState.constructedArgs[0] as { types: string[] };
    expect(arg.types).toEqual(['sms', 'mms']);
    expect(syncState.ranTypes).toEqual(['sms', 'mms']);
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
        expect.objectContaining({ receipt: true }),
      ),
    );
  });

  // 2026-11-27 长短信缺陷回归：body 含真实换行时，旧 parseSmsLog 按 \n 切行只取
  // `Row: 0` 那一行（首句）。改走共享解析器后，落库与法院后处理必须拿到全文。
  it('sms log：多行长短信 body 全文入 addSms 与法院后处理（不截断在首换行）', async () => {
    const longBody = [
      '尊敬的律师：',
      '您有一份新的法院文书，请及时查收。',
      '案号：（2026）京01民初123号',
      '点击链接查看。',
    ].join('\n');
    adbState.rowsByUri.set(
      'content://sms',
      `Row: 0 _id=9, date=1764210600000, type=1, address=106865254005794, body=尊敬的律师：\n您有一份新的法院文书，请及时查收。\n案号：（2026）京01民初123号\n点击链接查看。\nRow: 1 _id=8, date=1764210000000, type=1, address=10086, body=上一条短行`,
    );
    const ctx = makeCanonicalMonitor();
    ctx.setActive(WIFI);

    expect(await ctx.monitor.fetchAndSaveSmsLog()).toBe(true);
    expect(dbSpy.addSms).toHaveBeenCalledTimes(1);
    const arg = dbSpy.addSms.mock.calls[0][0];
    expect(arg.content).toBe(longBody);
    expect(arg.android_id).toBe('9');
    expect(arg.number).toBe('106865254005794');

    await vi.waitFor(() =>
      expect(courtSpy.processSmsCourtLinks).toHaveBeenCalledWith(
        1,
        longBody,
        WIFI,
        expect.any(Function),
        expect.objectContaining({ receipt: true }),
      ),
    );
  });

  // P1-1（2026-12-01 收口）：provider 链不区分方向，发送方向（type=2）也会进法院链；
  // 既有下载行为不变（仍调用 processSmsCourtLinks），但自动签收必须关闭——
  // 否则转发历史法院短信会替用户签收历史批次。
  it('sms log：发送方向（type=2）仍跑法院链，但 opts.receipt=false（不自动签收）', async () => {
    adbState.rowsByUri.set(
      'content://sms',
      'Row: 0 _id=9, date=1767323045000, type=2, address=13800000000, body=hi',
    );
    const ctx = makeCanonicalMonitor();
    ctx.setActive(WIFI);

    expect(await ctx.monitor.fetchAndSaveSmsLog()).toBe(true);
    const arg = dbSpy.addSms.mock.calls[0][0];
    expect(arg.direction).toBe('发送');

    await vi.waitFor(() =>
      expect(courtSpy.processSmsCourtLinks).toHaveBeenCalledWith(
        1,
        'hi',
        WIFI,
        expect.any(Function),
        expect.objectContaining({ receipt: false }),
      ),
    );
  });

  // 2026-11-27 复审收口 P2：date/type/address 齐全但缺 body= —— 旧正则整体不匹配
  // 返回 null（下轮重试）；若按共享解析器写空正文，android_id 去重会把这条永久锁死。
  it('sms log：缺 body= ⇒ parseSmsLog null、fetch false 且不写库（下轮重试不被去重锁死）', async () => {
    const noBody = 'Row: 0 _id=9, date=1764210600000, type=1, address=106865254005794';
    adbState.rowsByUri.set('content://sms', noBody);
    const ctx = makeCanonicalMonitor();
    ctx.setActive(WIFI);

    // parseSmsLog 未列入 deviceMonitor.d.ts 公共面（本卡禁改 types/声明文件），
    // 单测按 any 直取实现方法；生产调用方是同类内部 fetchAndSaveSmsLog。
    expect((ctx.monitor as any).parseSmsLog(noBody)).toBeNull();
    expect(await ctx.monitor.fetchAndSaveSmsLog()).toBe(false);
    expect(dbSpy.addSms).not.toHaveBeenCalled();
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
    {
      // '' 也是“无可用通道”：_hasSerial 把空串/纯空白归 null，不得退化成裸 adb。
      name: 'active 为空串⇒ 同无通道（不推游标、不入库、不报事件）',
      active: '',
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


// ---------------------------------------------------------------------------
// T5c-0b 复审遗留缺口（卡面 §5/§6）：check* 透传、poll().catch 兜底、
// '' 视为无通道、busy/无通道时 emit 的文案
// ---------------------------------------------------------------------------
describe('serial 透传链与 fire-and-forget 兜底（T5c-0b 缺口）', () => {
  it('poll 把本轮解析的 serial 透传给 checkCallState/checkSmsState/checkMmsState', async () => {
    const ctx = makeCanonicalMonitor();
    const { monitor } = ctx;
    (monitor as any).running = true;
    ctx.setActive(WIFI);
    const callSpy = vi.spyOn(monitor as any, 'checkCallState');
    const smsSpy = vi.spyOn(monitor as any, 'checkSmsState');
    const mmsSpy = vi.spyOn(monitor as any, 'checkMmsState');

    await monitor.poll();

    // 三条 check 都吃同一轮解析值（provider 已被 poll 入口读过，不再各自二次取数）
    expect(callSpy).toHaveBeenCalledWith(WIFI);
    expect(smsSpy).toHaveBeenCalledWith(WIFI);
    expect(mmsSpy).toHaveBeenCalledWith(WIFI);
  });

  it('checkCallState：通话结束把同一 serial 透传给 fetchAndSaveCallLog', async () => {
    adbState.dumpsysOut = 'mCallState=0';
    const { monitor } = makeCanonicalMonitor();
    (monitor as any).lastCallState = 1; // 上一轮：拨号中 ⇒ 本轮 0 = 通话结束
    const fetchSpy = vi.spyOn(monitor as any, 'fetchAndSaveCallLog').mockResolvedValue(true);

    await monitor.checkCallState(USB);

    expect(fetchSpy).toHaveBeenCalledWith(USB);
    expect((monitor as any).lastCallState).toBe(0);
  });

  it('checkSmsState：新短信把同一 serial 透传给 fetchAndSaveSmsLog，成功才推游标', async () => {
    adbState.rowsByUri.set('content://sms', SMS_PROBE_ROW); // _id=7
    const { monitor } = makeCanonicalMonitor();
    (monitor as any).lastSmsId = '6';
    const fetchSpy = vi.spyOn(monitor as any, 'fetchAndSaveSmsLog').mockResolvedValue(true);

    await monitor.checkSmsState(WIFI);

    expect(fetchSpy).toHaveBeenCalledWith(WIFI);
    expect(monitor.lastSmsId).toBe('7');
  });

  it('checkSmsState：fetch 返回 false ⇒ 游标不推进（下轮重试，与 mms 口径一致）', async () => {
    adbState.rowsByUri.set('content://sms', SMS_PROBE_ROW);
    const { monitor } = makeCanonicalMonitor();
    (monitor as any).lastSmsId = '6';
    vi.spyOn(monitor as any, 'fetchAndSaveSmsLog').mockResolvedValue(false);

    await monitor.checkSmsState(WIFI);

    expect(monitor.lastSmsId).toBe('6');
  });

  it("start() 的两处 poll() 都挂 .catch：意外 reject 只落 console.error，不成 unhandledRejection", async () => {
    vi.useFakeTimers();
    try {
      const { monitor } = makeCanonicalMonitor();
      (monitor as any).poll = vi.fn().mockRejectedValue(new Error('poll exploded'));
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      (monitor as any).start();
      await vi.advanceTimersByTimeAsync(0); // 初次 poll 那一路
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('initial poll failed'), 'poll exploded');

      await vi.advanceTimersByTimeAsync((monitor as any).pollInterval); // interval 那一路
      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('poll failed'), 'poll exploded');

      (monitor as any).stop();
      errSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('syncAllHistory 早退文案：已在进行 / 无可用通道都 emit syncError（前端弹框靠它收尾）', async () => {
    const ctx = makeCanonicalMonitor();
    const { monitor } = ctx;
    const errors: string[] = [];
    monitor.on('syncError', (message: string) => errors.push(message));

    (monitor as any).syncManager = { running: true };
    expect(await monitor.syncAllHistory()).toBeNull();
    expect(errors).toEqual(['同步已在进行中']);

    (monitor as any).syncManager = null;
    ctx.setActive(null);
    expect(await monitor.syncAllHistory()).toBeNull();
    expect(errors).toEqual(['同步已在进行中', '设备当前无可用通道，请在通道恢复后重试']);
    // 两条早退都不写任何水位
    expect(ctx.store.rows.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// T11-D：推送文本"设备"字段统一走 resolveDeviceLabel 别名（null 退 serial）。
// 只钉展示口径；落库 device_id / 转发规则匹配键的同源断言在上方既有用例。
// ---------------------------------------------------------------------------
describe('T11-D 推送"设备"字段走别名', () => {
  const ALIAS = '会议室的 Galaxy S20';

  async function pushForAllThree(serial: string) {
    adbState.rowsByUri.set('content://call_log/calls', CALL_ROW);
    adbState.rowsByUri.set('content://sms', SMS_PROBE_ROW);
    adbState.rowsByUri.set('content://mms/55/addr', MMS_ADDR_ROW);
    adbState.rowsByUri.set('content://mms/part', MMS_PARTS_ROW);
    adbState.rowsByUri.set('content://mms', MMS_HEADER_ROW);
    const ctx = makeCanonicalMonitor();
    ctx.setActive(serial);
    await ctx.monitor.fetchAndSaveCallLog();
    await ctx.monitor.fetchAndSaveSmsLog();
    await ctx.monitor.fetchAndSaveMmsLog('55');
    return pushSpy.pushNotification.mock.calls.map((c) => (c[1] as Record<string, unknown>)['设备']);
  }

  it('别名命中：call/sms/mms 三条推送的"设备"都是别名，且按本轮 serial 解析', async () => {
    labelSpy.resolveDeviceLabel.mockImplementation((s: string) => (s === WIFI ? ALIAS : null));
    const devices = await pushForAllThree(WIFI);
    expect(devices).toEqual([ALIAS, ALIAS, ALIAS]);
    expect(labelSpy.resolveDeviceLabel).toHaveBeenCalledWith(WIFI);
  });

  it('别名解析为 null：三处退回 serial 本身（展示不许空）', async () => {
    const devices = await pushForAllThree(WIFI);
    expect(devices).toEqual([WIFI, WIFI, WIFI]);
    expect(labelSpy.resolveDeviceLabel).toHaveBeenCalledTimes(3);
  });
});

// ---------------------------------------------------------------------------
// 方案 D（2026-10-19 无线稳定性评审）：poll 串行化调度（setTimeout 链）+
// 按 transport 形态差异化判死阈值（USB 3／WiFi 5，谓词单一出处 adb.isWirelessSerial，
// 与方案 A 探活超时预算同档）。根因：setInterval 不等待 async poll 完成，WiFi
// 3s 间隔 + 最长 3s 探活超时会在一个抖动窗口里连续凑齐 3 次失败（≈9 秒误判死亡，
// 而实测 WiFi 抖动经常持续 10–15s）。
// ---------------------------------------------------------------------------
describe('方案 D：串行化 poll + 差异化 maxFailures', () => {
  const MDNS = 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp';

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * 可控 poll 替身：每次调用登记一个 resolve 句柄，由用例决定「上一次何时完成」。
   * 任务 E 起 poll 返回本轮是否有活动（boolean），替身统一 resolve(false)
   * ——本组只钉串行化/世代，不关心节奏档。
   */
  function controllablePoll(monitor: InstanceType<typeof DeviceMonitor>) {
    const calls: number[] = [];
    const pend: Array<() => void> = [];
    monitor.poll = () => {
      calls.push(1);
      return new Promise<boolean>((resolve) => {
        pend.push(() => resolve(false));
      });
    };
    return { calls, pend };
  }

  // ---- 阈值按形态设定（表驱动）----
  const thresholdCases: Array<{ name: string; serial: string; want: number }> = [
    { name: 'USB serial ⇒ 3（向后兼容，行为零变更）', serial: USB, want: 3 },
    { name: 'WiFi IP:port ⇒ 5（容忍 10–15s 抖动窗口）', serial: WIFI, want: 5 },
    { name: 'WiFi mDNS 服务名 ⇒ 5', serial: MDNS, want: 5 },
    { name: 'mDNS DNS 根点 FQDN ⇒ 5（子串判定不误伤）', serial: `${MDNS}.`, want: 5 },
    { name: '主机名:端口 ⇒ 3（非四段纯数字，与探活预算同档）', serial: 'phone.local:5555', want: 3 },
  ];
  for (const c of thresholdCases) {
    it(`start() 按 currentSerial 形态设定 maxFailures：${c.name}`, () => {
      vi.useFakeTimers();
      const monitor = new DeviceMonitor(c.serial);
      expect(monitor.maxFailures).toBe(3); // 构造默认 USB 档
      monitor.start();
      expect(monitor.maxFailures).toBe(c.want);
      monitor.stop();
    });
  }

  it('保活态启动（canonical 无通道）：阈值落默认 USB 档 3（保活分支不计数，阈值只在「通道在但 ping 不通」时消费）', () => {
    vi.useFakeTimers();
    const ctx = makeCanonicalMonitor({
      initialTransportSerial: null,
      getActiveTransportSerial: () => null,
    });
    ctx.monitor.start();
    expect(ctx.monitor.maxFailures).toBe(3);
    expect(ctx.monitor._autoSyncArmed).toBe(true);
    ctx.monitor.stop();
  });

  // ---- 判死行为随形态（阈值不是死数字，得钉到 emit 时机上）----
  const deathCases = [
    { name: 'USB：第 3 次连续 ping 失败才 emit（旧逻辑逐字不变）', serial: USB, wantFailures: 3 },
    { name: 'WiFi IP:port：第 5 次才 emit（9 秒判死 → ≈5×(3s+探活) ）', serial: WIFI, wantFailures: 5 },
    { name: 'WiFi mDNS：第 5 次才 emit', serial: MDNS, wantFailures: 5 },
  ];
  for (const c of deathCases) {
    it(`ping 连续失败判死：${c.name}`, async () => {
      vi.useFakeTimers();
      const monitor = new DeviceMonitor(c.serial);
      const errors: Error[] = [];
      monitor.on('error', (e: Error) => errors.push(e));
      // 先健康走完 start() 首轮（阈值由 start() 按形态设定；链定时器不推进不掺和计数）
      monitor.start();
      await vi.advanceTimersByTimeAsync(0); // 排空初始 poll 的微任务链
      expect(adbState.serialsSeen).toContain(c.serial); // 初始 poll 确实做了探活
      expect(monitor.maxFailures).toBe(c.wantFailures);
      expect(errors).toHaveLength(0);

      adbState.pingFail = true;
      for (let i = 1; i < c.wantFailures; i += 1) {
        await monitor.poll();
        expect(errors).toHaveLength(0); // 差一钉：第 want-1 次不得报死
      }
      await monitor.poll();
      expect(errors).toHaveLength(1); // 恰好第 want 次
      expect(errors[0].message).toBe('Device unresponsive');
      monitor.stop();
    });
  }

  // ---- 串行化调度 ----
  it('串行化：链上上一次 poll 未完成前不再排第二次；完成后隔整 pollInterval 才发起', async () => {
    vi.useFakeTimers();
    const monitor = new DeviceMonitor(USB);
    const { calls, pend } = controllablePoll(monitor);
    monitor.start(); // 初始 poll（独立 fire-and-forget，不挂链）
    expect(calls).toHaveLength(1);
    pend[0]();
    await vi.advanceTimersByTimeAsync(0); // 初始 poll 收尾；链第一跳定时器已排

    await vi.advanceTimersByTimeAsync(monitor.pollInterval); // 链 hop 1 → poll#2 在途
    expect(calls).toHaveLength(2);

    // 关键钉：poll#2 在途（模拟慢探活）期间再推进 2 个间隔——旧 setInterval 会继续
    // 排到第 3、4 跳（「9 秒凑 3 次失败」的正根），串行化后一跳都不许多。
    await vi.advanceTimersByTimeAsync(monitor.pollInterval * 2);
    expect(calls).toHaveLength(2);

    pend[1](); // poll#2 完成 ⇒ 从完成瞬间起算再隔 pollInterval
    await vi.advanceTimersByTimeAsync(monitor.pollInterval - 1);
    expect(calls).toHaveLength(2); // 差一拍钉：完成 +2999ms 不发起
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(3); // 恰好 pollInterval 后发起

    pend[2]();
    monitor.stop();
  });

  it('stop() 掐断在途链：finally 不得复活排期（无僵尸链；重新 start 只有一条链）', async () => {
    vi.useFakeTimers();
    const monitor = new DeviceMonitor(USB);
    const { calls, pend } = controllablePoll(monitor);
    monitor.start();
    pend[0]();
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(monitor.pollInterval); // 链 hop 1 → poll#2 在途
    expect(calls).toHaveLength(2);

    // stop 恰落在 poll 在途窗口：定时器句柄已触发，clearTimeout 是空操作，
    // 全靠 scheduleNext 的 running 守卫拦住 finally 的复活。
    monitor.stop();
    pend[1]();
    await vi.advanceTimersByTimeAsync(monitor.pollInterval * 3);
    expect(calls).toHaveLength(2); // 僵尸链被守卫拦下（无守卫时这里会变 3+）

    monitor.start(); // 重新上膛
    expect(calls).toHaveLength(3); // start 的初始 poll（链还没走第一跳）
    pend[2]();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(monitor.pollInterval);
    expect(calls).toHaveLength(4); // 单链 ⇒ 只 +1；若僵尸链残存会 ≥5（双链同跳）
    monitor.stop();
  });

  // ---- 方案 D P1-1（Tom 评审必修）：stop→start 竞态不复活旧链（链世代令牌）----
  // 与上方「stop() 掐断在途链」的区别：那里在途 poll **先** resolve（running=false，
  // finally 被 !running 拦下）；这里是 stop→**start**（running 复真）**后**旧在途 poll
  // 才完成——只靠 running 守卫此刻会放行旧链 finally 续排 ⇒ 新旧双链并行。世代令牌断链。
  it('P1-1 stop→start→旧 poll 完成：旧链 finally 不得因 running 复真而复活（只有一条链）', async () => {
    vi.useFakeTimers();
    const monitor = new DeviceMonitor(USB);
    const { calls, pend } = controllablePoll(monitor);

    monitor.start(); // 旧链 gen=1：初始 poll calls#1 + 排 hop1
    await vi.advanceTimersByTimeAsync(monitor.pollInterval); // hop1 → poll#2 在途
    expect(calls).toHaveLength(2);

    // 竞态窗口：旧 poll#2 尚未 resolve 时 stop 再 start（running 复真、_chainGen 递增）
    monitor.stop();
    monitor.start(); // 新链 gen=2：新初始 poll calls#3 + 排新 hop1
    expect(calls).toHaveLength(3);
    expect(monitor.running).toBe(true);

    pend[1](); // 旧链 poll#2 此刻才完成 → finally(旧 scheduleNext，捕获 gen=1)
    await vi.advanceTimersByTimeAsync(monitor.pollInterval); // 只有新链 hop1 触发 → poll#4
    expect(calls).toHaveLength(4); // 旧链复活的话：新 hop1 + 旧 hop2 同跳 → 5

    // 再钉一跳仍是单链节奏（每跳 +1；双链会 +2）
    pend[3](); // 新链 poll#4 完成 → finally(新 scheduleNext，gen=2 === _chainGen) → 排 hop2
    await vi.advanceTimersByTimeAsync(monitor.pollInterval); // hop2 → poll#5
    expect(calls).toHaveLength(5);

    pend[4]();
    monitor.stop();
  });

  // ---- 方案 D P1-2（Tom 评审必修）：poll 每轮按当前 serial 现取 maxFailures ----
  // canonical 实例随通道切换**不重建**，阈值只在 start() 快照会冻死在起步形态；
  // 每轮现取（与探活超时预算同源 adb.isWirelessSerial）+ 档位翻转清连续计数（防跨档混算）。
  const dynamicThresholdCases = [
    { name: 'USB 起步→运行中切 WiFi：阈值 3→5、翻转清计数', initial: USB, flip: WIFI, wantMax: 5 },
    { name: 'WiFi 起步→运行中切 USB：阈值 5→3、翻转清计数', initial: WIFI, flip: USB, wantMax: 3 },
    { name: 'WiFi 起步→运行中切 mDNS：同为无线档 5、不翻转不清计数', initial: WIFI, flip: MDNS, wantMax: 5 },
    { name: 'USB 全程不变：阈值保持 3、计数不被动清零（无伪翻转）', initial: USB, flip: USB, wantMax: 3 },
  ];
  it.each(dynamicThresholdCases)(
    'P1-2 poll 每轮现取 maxFailures：$name',
    async ({ initial, flip, wantMax }) => {
      let active = initial;
      const monitor = new DeviceMonitor({
        canonicalId: CANON,
        initialTransportSerial: initial,
        getActiveTransportSerial: () => active,
        getEpoch: () => 1,
      });
      monitor.running = true;
      adbState.pingFail = true; // 走 ping 失败累计路径（阈值与计数都在本轮可见）

      await monitor.poll(); // 第一轮按 initial 形态现取阈值
      expect(monitor.maxFailures).toBe(isWirelessMirror(initial) ? 5 : 3);

      // 预置连续失败计数（避开先触发判死），钉「档位翻转清 0 再 +1」vs「同档纯累加」
      (monitor as any).consecutiveFailures = 1;
      active = flip;
      await monitor.poll(); // 第二轮按 flip 形态现取
      expect(monitor.maxFailures).toBe(wantMax);
      // 翻转 ⇒ 清 0 后本轮 +1 = 1；同档 ⇒ 不清，本轮 1+1 = 2
      expect((monitor as any).consecutiveFailures).toBe(
        tierOf(initial) === tierOf(flip) ? 2 : 1,
      );
    },
  );

  it('P1-2 判死时机：USB 起步后运行中切 WiFi 按 5 档判死（第 4 次不报死、第 5 次才报；阈值冻在 3 会提前误杀）', async () => {
    let active = USB;
    const monitor = new DeviceMonitor({
      canonicalId: CANON,
      initialTransportSerial: USB,
      getActiveTransportSerial: () => active,
      getEpoch: () => 1,
    });
    monitor.running = true;
    const errors: Error[] = [];
    monitor.on('error', (e: Error) => errors.push(e));
    adbState.pingFail = true;

    // USB 档攒 2 次失败（<3 不报死）
    await monitor.poll();
    await monitor.poll();
    expect(errors).toHaveLength(0);
    expect((monitor as any).consecutiveFailures).toBe(2);
    expect(monitor.maxFailures).toBe(3);

    // 运行中切 WiFi：阈值 3→5、跨档清 0。若沿用冻结的 3，这次失败会让计数到 3 → 立即误杀。
    active = WIFI;
    await monitor.poll();
    expect(monitor.maxFailures).toBe(5);
    expect((monitor as any).consecutiveFailures).toBe(1); // 清零后从本轮重新起算

    await monitor.poll(); // 2
    await monitor.poll(); // 3
    await monitor.poll(); // 4
    expect((monitor as any).consecutiveFailures).toBe(4);
    expect(errors).toHaveLength(0); // 差一钉：WiFi 第 4 次不得报死

    await monitor.poll(); // 5 → 恰好第 5 次报死
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe('Device unresponsive');
  });
});

// P1-2 测试辅助：复刻 adb.isWirelessSerial 的档位判定（IP:port / mDNS），
// 与 start()/poll() 生产规则同口径（谓词本体单一出处 = adb.js，规则变更由 adbPing.test.ts 钉）。
function isWirelessMirror(serial: string) {
  return serial.includes('._adb-tls-connect._tcp') || /^\d+\.\d+\.\d+\.\d+:\d+$/.test(serial);
}
function tierOf(serial: string) {
  return isWirelessMirror(serial) ? 'wireless' : 'usb';
}

// ---------------------------------------------------------------------------
// 性能优化 任务 E（2026-10-24）：自适应节奏 + 批量（并发）探测。
//
// 实测依据（R5CN90784DH / USB）：单条 adb 调用的固定开销 ≈1.0s（echo ping）
// ~2.2s（content query），与返回行数几乎无关（785 行与 5 行的探测同为 ~2.1s；
// 加 --where 收窄行数后仍是 ~2.1s）。故 adb 压力由**调用次数**与**并发度**决定：
//  - 节奏：空闲 5s / 活跃 2s（固定 3s ⇒ 空闲退避约 −60% 轮询量）；
//  - 批量：三条探测并发（实测 2.4–3.1s vs 串行 4.5–5.1s，每轮省 ~2s）；
//  - 增量游标（按行数收窄）：**实测无收益**，明确不做（见 poll 注释与报告）。
// ---------------------------------------------------------------------------
describe('任务 E：自适应轮询节奏 + 并发批量探测', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('构造默认档位：2s 活跃 / 5s 空闲；首跳 pollInterval 保持 3000（初始 poll 出结果前沿用旧节奏）', () => {
    const monitor = new DeviceMonitor(USB);
    expect(monitor.pollActiveInterval).toBe(2000);
    expect(monitor.pollIdleInterval).toBe(5000);
    expect(monitor.pollInterval).toBe(3000);
    expect(monitor.lastPollHadActivity).toBe(false);
  });

  it('无活动 ⇒ poll 返回 false 且节奏切到空闲 5s', async () => {
    // 无任何行 ⇒ 三条探测都“无新数据”
    const ctx = makeCanonicalMonitor();
    const { monitor } = ctx;
    monitor.running = true;

    expect(await monitor.poll()).toBe(false);
    expect(monitor.lastPollHadActivity).toBe(false);
    expect(monitor.pollInterval).toBe(5000);
  });

  it('新短信 ⇒ poll 返回 true 且节奏切到活跃 2s；下一轮无新数据 ⇒ 退回空闲 5s', async () => {
    adbState.rowsByUri.set('content://sms', SMS_PROBE_ROW);
    const ctx = makeCanonicalMonitor();
    const { monitor } = ctx;
    monitor.running = true;
    // 首轮只初始化游标（不算活动，与旧行为一致：初始化不 emit 不推送）
    expect(await monitor.poll()).toBe(false);
    expect(monitor.pollInterval).toBe(5000);

    // 新短信：探测 id 变化 ⇒ fetch ⇒ 活动
    adbState.rowsByUri.set('content://sms', 'Row: 0 _id=8, date=1767323999000, type=1, address=13800000000, body=second');
    expect(await monitor.poll()).toBe(true);
    expect(monitor.lastPollHadActivity).toBe(true);
    expect(monitor.pollInterval).toBe(2000);

    // 下一轮仍是 id=8 ⇒ 无活动，退回空闲
    expect(await monitor.poll()).toBe(false);
    expect(monitor.pollInterval).toBe(5000);
  });

  it('通话在途（state 非 0）即使未翻转也算活动：保持快节奏以便尽早拿到挂断话单', async () => {
    const ctx = makeCanonicalMonitor();
    const { monitor } = ctx;
    monitor.running = true;
    adbState.dumpsysOut = 'mCallState=1'; // ACTIVE

    expect(await monitor.poll()).toBe(true);
    expect(monitor.pollInterval).toBe(2000);

    // 仍在通话（未翻转）⇒ 继续算活动，不退回 5s
    expect(await monitor.poll()).toBe(true);
    expect(monitor.pollInterval).toBe(2000);

    // 挂断：state 0 且从 1 翻转 ⇒ 拉话单，仍算活动
    adbState.dumpsysOut = 'mCallState=0';
    expect(await monitor.poll()).toBe(true);

    // 之后持续空闲 ⇒ 退回空闲档
    expect(await monitor.poll()).toBe(false);
    expect(monitor.pollInterval).toBe(5000);
  });

  it('探活失败 / 保活态：poll 返回 false 并按空闲档退避（失败不触发快重试）', async () => {
    const pingFailCtx = makeCanonicalMonitor();
    pingFailCtx.monitor.running = true;
    adbState.pingFail = true;
    expect(await pingFailCtx.monitor.poll()).toBe(false);
    expect(pingFailCtx.monitor.pollInterval).toBe(5000);
    adbState.pingFail = false;
    adbState.serialsSeen.length = 0; // 保活态断言只针对下半个用例（上半 ping 失败已记过 serial）

    const idleCtx = makeCanonicalMonitor({ getActiveTransportSerial: () => null });
    idleCtx.monitor.running = true;
    expect(await idleCtx.monitor.poll()).toBe(false);
    expect(idleCtx.monitor.pollInterval).toBe(5000);
    // 保活态不发 adb
    expect(adbState.serialsSeen).toHaveLength(0);
  });

  it('批量探测：三条 check 并发（不是串行），且各自失败互不影响', async () => {
    const ctx = makeCanonicalMonitor();
    const { monitor } = ctx;
    monitor.running = true;

    const order: string[] = [];
    /** 可控 check 替身：登记「已发起」，由用例统一放行 ⇒ 若串行则第二条永不会发起 */
    const releases: Array<() => void> = [];
    const makeCheck = (name: string, result: boolean) => () => {
      order.push(name);
      return new Promise<boolean>((resolve) => {
        releases.push(() => resolve(result));
      });
    };
    (monitor as any).checkCallState = makeCheck('call', false);
    (monitor as any).checkSmsState = makeCheck('sms', true);
    (monitor as any).checkMmsState = makeCheck('mms', false);

    const polling = monitor.poll();
    await vi.waitFor(() => expect(order).toHaveLength(3)); // 三条都已发起 = 并发
    expect(order).toEqual(['call', 'sms', 'mms']); // 发起顺序稳定（便于日志排查）
    releases.forEach((release) => release());

    expect(await polling).toBe(true); // 任一活动即为活动
    expect(monitor.pollInterval).toBe(2000);
  });

  it('一个探测抛错 ⇒ 整轮按异常兜底（emit error、返回 false），不吞掉其他两条的结果', async () => {
    const ctx = makeCanonicalMonitor();
    const { monitor } = ctx;
    monitor.running = true;
    const errors: Error[] = [];
    monitor.on('error', (e) => errors.push(e));

    (monitor as any).checkCallState = async () => {
      throw new Error('dumpsys exploded');
    };
    (monitor as any).checkSmsState = async () => true;
    (monitor as any).checkMmsState = async () => false;

    expect(await monitor.poll()).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe('dumpsys exploded');
    expect(monitor.pollInterval).toBe(5000); // 异常按空闲退避
  });

  it('节奏翻转只在档位变化时落日志（不按 2s/5s 刷屏）', () => {
    const monitor = new DeviceMonitor(USB);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      (monitor as any)._applyPollPace(false); // 首次落定 ⇒ 打一行
      expect(logSpy.mock.calls.filter((c) => String(c[0]).includes('轮询节奏'))).toHaveLength(1);

      (monitor as any)._applyPollPace(false); // 同档 ⇒ 不再打
      (monitor as any)._applyPollPace(false);
      expect(logSpy.mock.calls.filter((c) => String(c[0]).includes('轮询节奏'))).toHaveLength(1);

      (monitor as any)._applyPollPace(true); // 翻转 ⇒ 再打一行
      expect(logSpy.mock.calls.filter((c) => String(c[0]).includes('轮询节奏'))).toHaveLength(2);
      expect(monitor.pollInterval).toBe(2000);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('排期消费的是自适应后的 pollInterval：活跃档下一跳 2s、空闲档下一跳 5s', async () => {
    vi.useFakeTimers();
    const monitor = new DeviceMonitor(USB);
    const { calls, pend } = controllablePollForPace(monitor);
    monitor.start(); // 初始 poll（独立 fire-and-forget）
    expect(calls).toHaveLength(1);

    // 初始 poll 结束 ⇒ 首跳按构造值 3000（pollInterval 仍是 3000，尚未被 _applyPollPace 改写）
    pend[0](false);
    await vi.advanceTimersByTimeAsync(0);
    expect(monitor.pollInterval).toBe(5000);

    // 首跳在构造值 3000 后触发
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toHaveLength(2);

    // 该轮有活动 ⇒ 下一跳按活跃档 2000
    pend[1](true);
    await vi.advanceTimersByTimeAsync(0);
    expect(monitor.pollInterval).toBe(2000);
    await vi.advanceTimersByTimeAsync(1999);
    expect(calls).toHaveLength(2); // 差一拍钉
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(3);

    // 该轮无活动 ⇒ 下一跳按空闲档 5000
    pend[2](false);
    await vi.advanceTimersByTimeAsync(0);
    expect(monitor.pollInterval).toBe(5000);
    await vi.advanceTimersByTimeAsync(4999);
    expect(calls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(4);

    pend[3](false);
    monitor.stop();
  });

  /**
   * 可控 poll 替身（节奏版）：每次调用登记 resolve 句柄，由用例决定何时完成 + 返回值。
   * 与上方 controllablePoll 的区别是完成时**带回活动标志**（自适应节奏的输入）；
   * 真 poll 在 finally 里调 _applyPollPace，这里等价转发（本组只钉「排期消费
   * pollInterval」这一层，节奏判定本身由 _applyPollPace 的直接用例钉）。
   */
  function controllablePollForPace(monitor: InstanceType<typeof DeviceMonitor>) {
    const calls: number[] = [];
    const pend: Array<(hadActivity: boolean) => void> = [];
    monitor.poll = () => {
      calls.push(1);
      return new Promise<boolean>((resolve) => {
        pend.push((hadActivity: boolean) => {
          (monitor as any)._applyPollPace(hadActivity);
          resolve(hadActivity);
        });
      });
    };
    return { calls, pend };
  }
});
