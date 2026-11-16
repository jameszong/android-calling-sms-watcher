/**
 * L-A（老机型兼容，2026-11-12）：deviceMonitor 能力接线单测（零真机零网络）。
 *
 * 克隆 test/deviceIdentity/deviceMonitor.test.ts 的 mock 头（adb/child_process/
 * database/pusher/deviceLabels/courtPdfDownloader/SyncManager 类），**额外** mock
 * deviceRepository（默认 SyncStateStore 的转发面接口测试需要），并注入
 * capabilityProbe + 私有 DeviceCompatCache。钉五条面：
 *  1. 未接探测端口 ⇒ 行为逐字节不变（红线：A13 支持机零变化）；
 *  2. 自动同步只裁显式 unsupported，unknown fail-open；
 *  3. 轮询热路径只吃同步缓存（sms→通知栏、mms/calls→不发注定失败的查询）；
 *  4. 水位去毒只经 invalidateUnsupportedCompletion 接线，legacy 实例不碰；
 *  5. 探测失败不落闩（unknown 不得永久化）；waitMs 超时先走、回填与去毒不丢。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { promisify } from 'node:util';

const CANON = 'android:R5CN90784DH';
const USB = 'R5CN90784DH';

const adbState = vi.hoisted(() => ({
  pingFail: false,
  serialsSeen: [] as string[],
  rowsByUri: new Map<string, string>(),
  dumpsysOut: '' as string,
  /** 每次 exec（runShellCommand 的 content query 通道）的完整命令串（热路径短路断言用） */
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

/** L-A 新增 mock：默认 SyncStateStore 的转出面（deviceMonitor.js L34-38） */
const repoSpy = vi.hoisted(() => ({
  getSyncState: vi.fn((_c: string, _t: string): { completed_at?: string | null } | null => null),
  upsertSyncState: vi.fn(() => null),
  listTransports: vi.fn((): Array<{ transport_serial: string }> => []),
  resetSyncState: vi.fn((): boolean => false),
}));
vi.mock('../../src/deviceIdentity/deviceRepository', () => ({ ...repoSpy }));

function validSummary() {
  return {
    calls: { inserted: 12, skipped: 3 },
    sms: { inserted: 40, skipped: 0, pdfCount: 0 },
    mms: { inserted: 0, skipped: 0 },
  };
}

const syncState = vi.hoisted(() => ({
  constructedSerials: [] as (string | null)[],
  constructedArgs: [] as unknown[],
  resolvedSerials: [] as (string | null)[],
  ranTypes: [] as string[],
  summary: validSummary() as unknown,
  throws: null as string | null,
}));

vi.mock('../../src/syncManager.js', () => {
  function SyncManager(this: any, serialOrOptions: string | null | Record<string, unknown>) {
    const options =
      serialOrOptions && typeof serialOrOptions === 'object'
        ? (serialOrOptions as { serial?: string | null; canonicalId?: string | null; types?: string[] | null; getSerial?: () => string | null })
        : null;
    syncState.constructedArgs.push(serialOrOptions);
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
      const picked: Record<string, unknown> = {};
      for (const type of types) {
        syncState.ranTypes.push(type);
        const resolved = this.getSerial ? this.getSerial() : this.serial;
        syncState.resolvedSerials.push(resolved);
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

import type { DeviceMonitorOptions } from '../../src/deviceMonitor.js';
const { DeviceMonitor } = await import('../../src/deviceMonitor.js');
const adbMock = await import('../../src/adb.js');
import { DeviceCompatCache } from '../../src/deviceCompatCache';
import { decideDeviceCapabilities, type CapabilityEvidence, type DeviceCapabilities } from '../../src/deviceCompat';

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
/** sms/calls 实测被拒、mms 实测可读（A9 上唯一能裁出子集的形态） */
const CAPS_KEEP_MMS = caps({ sdk: 28, contentProbes: { sms: 'permission-denied', callLog: 'permission-denied', mms: 'ok' } });
const CAPS_UNSUPPORTED_ALL = caps({ sdk: 28, contentProbes: { sms: 'permission-denied', callLog: 'permission-denied', mms: 'permission-denied' } });
const CAPS_SMS_UNSUPPORTED = caps({ sdk: 28, contentProbes: { sms: 'permission-denied', callLog: null, mms: null } });
/** 只有 sms 被拒、callLog/mms 实测可读（默认端口转发面用例：去毒名单必须恰好是 sms） */
const CAPS_SMS_ONLY = caps({ sdk: 33, contentProbes: { sms: 'permission-denied', callLog: 'ok', mms: 'ok' } });
const CAPS_ALL_UNKNOWN = caps({});
const CAPS_ALL_SUPPORTED = caps({ sdk: 33, contentProbes: { sms: 'ok', callLog: 'ok', mms: 'ok' } });

const FIXED_CLOCK = 1_700_000_000_000;
function freshCache() {
  return new DeviceCompatCache(600_000, () => FIXED_CLOCK);
}

function makeSyncStore(
  initial: { completed?: string[]; transports?: string[] } = {},
) {
  const stamp = '2026-09-16T00:00:00.000Z';
  const rows = new Map<string, { completed_at: string | null }>();
  for (const type of initial.completed ?? []) rows.set(type, { completed_at: stamp });
  const transports = (initial.transports ?? [USB]).map((serial) => ({ transport_serial: serial }));
  return {
    rows,
    transports,
    getSyncState: vi.fn((canonicalId: string, dataType: string) =>
      canonicalId === CANON ? rows.get(dataType) ?? null : null),
    upsertSyncState: vi.fn((canonicalId: string, dataType: string, input: { completed?: boolean }) => {
      const row = { completed_at: input.completed === true ? stamp : null };
      rows.set(dataType, row);
      return row;
    }),
    listTransports: vi.fn(() => transports),
    resetSyncState: vi.fn((canonicalId: string, dataType: string) => {
      const had = rows.get(dataType)?.completed_at != null;
      rows.delete(dataType);
      return had;
    }),
  };
}
type FakeSyncStore = ReturnType<typeof makeSyncStore>;

const probeState = vi.hoisted(() => ({ calls: [] as string[] }));

function makeMonitor(
  overrides: Partial<DeviceMonitorOptions> & {
    syncStore?: FakeSyncStore;
    caps?: DeviceCapabilities | null;
    probeDelayMs?: number;
  } = {},
) {
  const { syncStore = makeSyncStore(), caps: probeCaps = null, probeDelayMs = 0, ...rest } = overrides;
  const capabilityProbe = probeCaps === null && rest.capabilityProbe === undefined
    ? undefined
    : (serial: string) => {
        probeState.calls.push(serial);
        return new Promise((resolve) => {
          if (probeDelayMs > 0) {
            setTimeout(() => resolve(probeCaps), probeDelayMs);
          } else {
            resolve(probeCaps);
          }
        });
      };
  const monitor = new DeviceMonitor({
    canonicalId: CANON,
    initialTransportSerial: USB,
    getActiveTransportSerial: () => USB,
    getEpoch: () => 3,
    syncStateStore: syncStore,
    ...(capabilityProbe ? { capabilityProbe: capabilityProbe as any, compatCache: freshCache() } : {}),
    ...rest,
  } as DeviceMonitorOptions);
  return { monitor, syncStore };
}

beforeEach(() => {
  adbState.pingFail = false;
  adbState.dumpsysOut = '';
  adbState.serialsSeen.length = 0;
  adbState.execCmds.length = 0;
  adbState.rowsByUri.clear();
  dbSpy.settings.clear();
  syncState.summary = validSummary();
  syncState.throws = null;
  syncState.constructedSerials.length = 0;
  syncState.constructedArgs.length = 0;
  syncState.ranTypes.length = 0;
  syncState.resolvedSerials.length = 0;
  probeState.calls.length = 0;
  for (const [key, fn] of Object.entries(dbSpy)) {
    if (key !== 'settings') (fn as ReturnType<typeof vi.fn>).mockClear?.();
  }
  for (const fn of Object.values(repoSpy)) fn.mockClear?.();
});

describe('L-A 未接线零变化（红线：A13 支持机行为逐字节不变）', () => {
  it('capabilityProbe 缺省 ⇒ getCapabilities 返回 null，自动同步三类照旧全发', async () => {
    const { monitor } = makeMonitor();
    await expect(monitor.getCapabilities()).resolves.toBeNull();
    await monitor._maybeAutoSync(USB);
    const arg = syncState.constructedArgs[0] as { types?: string[] };
    expect(arg.types).toEqual(['calls', 'sms', 'mms']);
    expect(probeState.calls.length).toBe(0);
  });
});

describe('L-A 自动同步裁剪（只裁显式 unsupported，unknown fail-open）', () => {
  it('sms/calls unsupported、mms supported ⇒ 只发 mms', async () => {
    const { monitor } = makeMonitor({ caps: CAPS_KEEP_MMS });
    await monitor._maybeAutoSync(USB);
    const arg = syncState.constructedArgs[0] as { types?: string[] };
    expect(arg.types).toEqual(['mms']);
    expect(syncState.ranTypes).toEqual(['mms']);
  });

  it('评审轮 P2：三类全被裁剪 ⇒ 不构造 SyncManager，但**保持上膛**（能力翻案后通道恢复即补同步）', async () => {
    const { monitor } = makeMonitor({ caps: CAPS_UNSUPPORTED_ALL });
    await monitor._maybeAutoSync(USB);
    expect(syncState.constructedArgs.length).toBe(0);
    // 旧写法退膛＝本会话永不再检查（后装辅助 APK / 重探翻案也不会自动恢复）；
    // 新语义：空集仅由能力裁剪造成 ⇒ armed 保持 true，尝试计数不动。
    expect((monitor as any)._autoSyncArmed).toBe(true);
    expect((monitor as any)._autoSyncAttempts).toBe(0);
  });

  it('裁剪之外的情形（三类均有水位）退膛纪律不变 ⇒ disarm', async () => {
    // 用 supported 快照：unsupported 快照会先走「水位去毒」把 completed 删掉（新语义，
    // 见水位去毒 describe），届时空集就又变成「仅由裁剪造成」的保持上膛路径了。
    const store = makeSyncStore({ completed: ['calls', 'sms', 'mms'] });
    const { monitor } = makeMonitor({ caps: CAPS_ALL_SUPPORTED, syncStore: store });
    await monitor._maybeAutoSync(USB);
    expect(syncState.constructedArgs.length).toBe(0);
    expect((monitor as any)._autoSyncArmed).toBe(false);
  });

  it('评审轮 P2：保持上膛的收益——TTL 过期能力翻案后，下一趟通道恢复自动补全量', async () => {
    vi.useFakeTimers();
    try {
      const calls: string[] = [];
      const probe = vi.fn(async (s: string) => {
        calls.push(s);
        return calls.length === 1 ? CAPS_UNSUPPORTED_ALL : CAPS_ALL_SUPPORTED;
      });
      const monitor = new DeviceMonitor({
        canonicalId: CANON,
        initialTransportSerial: USB,
        getActiveTransportSerial: () => USB,
        getEpoch: () => 3,
        capabilityProbe: probe as any,
        compatCache: new DeviceCompatCache(600_000, () => Date.now()),
        syncStateStore: makeSyncStore() as any,
      } as DeviceMonitorOptions);
      await monitor._maybeAutoSync(USB); // 首趟三类全被裁剪 ⇒ 不构造，但保持上膛
      expect(syncState.constructedArgs.length).toBe(0);
      expect((monitor as any)._autoSyncArmed).toBe(true);
      vi.advanceTimersByTime(600_001); // TTL 过期（等价重探窗口）
      await monitor._maybeAutoSync(USB); // 第二趟翻案 ⇒ 照常发起全量并退膛
      expect(calls.length).toBe(2);
      expect(syncState.constructedArgs.length).toBe(1);
      expect((monitor as any)._autoSyncArmed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('全 unknown ⇒ 不裁剪（三类照发）且**不落缓存**：多次调用多次探（防假化石）', async () => {
    const { monitor } = makeMonitor({ caps: CAPS_ALL_UNKNOWN });
    await monitor._maybeAutoSync(USB);
    const arg = syncState.constructedArgs[0] as { types?: string[] };
    expect(arg.types).toEqual(['calls', 'sms', 'mms']);
    // E3A 后 _maybeAutoSync 内部 syncAllHistory 也会取一次快照：全 unknown 不落
    // 缓存 ⇒ 两次取数各起一探（自动路径一次 + 手动路径一次），共 2 次。
    expect(probeState.calls.length).toBe(2);
    await monitor.getCapabilities();
    expect(probeState.calls.length).toBe(3);
  });

  it('全 supported ⇒ 不裁剪、只探一次（第二次吃缓存）', async () => {
    const { monitor } = makeMonitor({ caps: CAPS_ALL_SUPPORTED });
    await monitor._maybeAutoSync(USB);
    const arg = syncState.constructedArgs[0] as { types?: string[] };
    expect(arg.types).toEqual(['calls', 'sms', 'mms']);
    await monitor.getCapabilities();
    expect(probeState.calls.length).toBe(1);
  });
});

describe('L-A 轮询热路径（只吃同步缓存，零等待零新 adb）', () => {
  const smsQueries = () => adbState.execCmds.filter((c) => c.includes('content://sms')).length;
  const mmsQueries = () => adbState.execCmds.filter((c) => c.includes('content://mms')).length;
  const callLogQueries = () => adbState.execCmds.filter((c) => c.includes('content://call_log')).length;

  it('sms unsupported ⇒ checkSmsState 不发 content query，直接转通知栏 dumpsys', async () => {
    const { monitor } = makeMonitor({ caps: CAPS_SMS_UNSUPPORTED });
    await expect(monitor.getCapabilities()).resolves.toMatchObject({ smsHistory: { state: 'unsupported' } });
    adbState.execCmds.length = 0;
    await monitor.checkSmsState(USB);
    expect(smsQueries()).toBe(0);
    const notif = (adbMock.runAdbCommand as unknown as ReturnType<typeof vi.fn>).mock.calls
      .find((c: any) => Array.isArray(c[0]) && c[0].includes('notification'));
    expect(notif).toBeTruthy();
  });

  it('sms supported ⇒ content query 照发（现状零伤害）', async () => {
    const { monitor } = makeMonitor({ caps: CAPS_ALL_SUPPORTED });
    await monitor.getCapabilities();
    adbState.execCmds.length = 0;
    await monitor.checkSmsState(USB);
    expect(smsQueries()).toBe(1);
  });

  it('mms unsupported ⇒ checkMmsState 直接 false，不发查询', async () => {
    const { monitor } = makeMonitor({ caps: CAPS_UNSUPPORTED_ALL });
    await monitor.getCapabilities();
    adbState.execCmds.length = 0;
    await expect(monitor.checkMmsState(USB)).resolves.toBe(false);
    expect(mmsQueries()).toBe(0);
  });

  it('calls unsupported ⇒ fetchAndSaveCallLog 直接 false，不发查询、不落话单', async () => {
    const { monitor } = makeMonitor({ caps: CAPS_UNSUPPORTED_ALL });
    await monitor.getCapabilities();
    adbState.execCmds.length = 0;
    await expect(monitor.fetchAndSaveCallLog(USB)).resolves.toBe(false);
    expect(callLogQueries()).toBe(0);
    expect(dbSpy.addCall).not.toHaveBeenCalled();
  });
});

describe('L-A 评审轮 P2：热路径缓存保鲜续探（抑制/直采闸不静默失效）', () => {
  /** 活时钟缓存（可被 fake timers 推进 TTL）+ 自定义探针；不走 makeMonitor 的 FIXED_CLOCK 假件 */
  function makeLiveMonitor(probe: (serial: string) => Promise<DeviceCapabilities | null>) {
    return new DeviceMonitor({
      canonicalId: CANON,
      initialTransportSerial: USB,
      getActiveTransportSerial: () => USB,
      getEpoch: () => 3,
      capabilityProbe: probe as any,
      compatCache: new DeviceCompatCache(600_000, () => Date.now()),
    } as DeviceMonitorOptions);
  }

  it('TTL 过期 ⇒ 热路径 peek 落空先按 fail-open（不等 adb），后台立即续探；新快照到手抑制恢复', async () => {
    vi.useFakeTimers();
    try {
      const calls: string[] = [];
      const monitor = makeLiveMonitor(async (s) => {
        calls.push(s);
        return CAPS_SMS_UNSUPPORTED;
      });
      await monitor.getCapabilities();
      expect(calls.length).toBe(1);
      expect((monitor as any)._capabilityUnsupported('sms')).toBe(true); // 新鲜快照：抑制生效
      vi.advanceTimersByTime(600_001); // TTL 过期
      // 热路径同步返回 false（fail-open，绝不 await adb），同时后台续探已发起
      expect((monitor as any)._capabilityUnsupported('sms')).toBe(false);
      expect(calls.length).toBe(2);
      await vi.advanceTimersByTimeAsync(0); // 排空续探微任务链
      expect((monitor as any)._capabilityUnsupported('sms')).toBe(true); // 抑制恢复，不静默失效
    } finally {
      vi.useRealTimers();
    }
  });

  it('探测持续失败（缓存恒空）⇒ 60s 冷却防 adb 风暴；冷却过了再试', async () => {
    vi.useFakeTimers();
    try {
      const calls: string[] = [];
      const monitor = makeLiveMonitor(async (s) => {
        calls.push(s);
        return null;
      });
      expect((monitor as any)._capabilityUnsupported('sms')).toBe(false);
      expect(calls.length).toBe(1); // 首拍发起
      await vi.advanceTimersByTimeAsync(0); // 第一路落定（inflight 清空），排除合流干扰
      // Date.now 没动 ⇒ 冷却挡住：持续失败不得演变成每 3s 一轮的 adb 风暴
      expect((monitor as any)._capabilityUnsupported('sms')).toBe(false);
      expect((monitor as any)._capabilityUnsupported('mms')).toBe(false);
      expect(calls.length).toBe(1);
      await vi.advanceTimersByTimeAsync(60_001);
      expect((monitor as any)._capabilityUnsupported('sms')).toBe(false);
      expect(calls.length).toBe(2); // 冷却过后再探一次
    } finally {
      vi.useRealTimers();
    }
  });

  it('续探在途 hang ⇒ 热路径仍同步返回（轮询永不等 adb）；合流不演第二路', async () => {
    vi.useFakeTimers();
    try {
      const calls: string[] = [];
      let release: ((c: DeviceCapabilities | null) => void) | null = null;
      const monitor = makeLiveMonitor(
        (s) =>
          new Promise<DeviceCapabilities | null>((r) => {
            calls.push(s);
            release = r;
          }),
      );
      expect((monitor as any)._capabilityUnsupported('sms')).toBe(false); // 落空⇒kick（在途）
      expect(calls.length).toBe(1);
      // 在途未回：热路径继续同步 false，hasInflight 短路不再演第二路 adb
      expect((monitor as any)._capabilityUnsupported('sms')).toBe(false);
      expect(calls.length).toBe(1);
      expect((monitor as any)._compat().hasInflight(CANON, USB)).toBe(true);
      release!(CAPS_SMS_UNSUPPORTED); // 在途完成⇒回填
      await vi.advanceTimersByTimeAsync(0);
      expect((monitor as any)._capabilityUnsupported('sms')).toBe(true);
      expect(calls.length).toBe(1); // 全程只发了一路探测
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('L-A 水位去毒接线', () => {
  it('unsupported + 留有 completed_at ⇒ resetSyncState 被调；completed 空的类不碰', async () => {
    const store = makeSyncStore({ completed: ['sms'] });
    const { monitor } = makeMonitor({ caps: CAPS_UNSUPPORTED_ALL, syncStore: store });
    await monitor.getCapabilities();
    expect(store.resetSyncState.mock.calls.map((c: any) => c[1])).toEqual(['sms']);
    expect(store.rows.has('sms')).toBe(false);
  });

  it('三类均有 completed ⇒ 全清', async () => {
    const store = makeSyncStore({ completed: ['calls', 'sms', 'mms'] });
    const { monitor } = makeMonitor({ caps: CAPS_UNSUPPORTED_ALL, syncStore: store });
    await monitor.getCapabilities();
    expect(store.resetSyncState).toHaveBeenCalledTimes(3);
  });

  it('全 supported ⇒ 一个都不清（真完成的水位绝不误删）', async () => {
    const store = makeSyncStore({ completed: ['calls', 'sms', 'mms'] });
    const { monitor } = makeMonitor({ caps: CAPS_ALL_SUPPORTED, syncStore: store });
    await monitor.getCapabilities();
    expect(store.resetSyncState).not.toHaveBeenCalled();
  });

  it('legacy 实例（无 canonicalId）⇒ 不去毒（KV 桥接只读，D4）', async () => {
    const store = makeSyncStore({ completed: ['sms'] });
    const probe = vi.fn(async () => CAPS_UNSUPPORTED_ALL);
    const monitor = new DeviceMonitor({
      initialTransportSerial: USB,
      capabilityProbe: probe as any,
      compatCache: freshCache(),
      syncStateStore: store as any,
    } as DeviceMonitorOptions);
    await monitor.getCapabilities();
    expect(store.resetSyncState).not.toHaveBeenCalled();
  });

  it('默认端口 ⇒ 转发到 deviceRepository（接线面，非手抄实现）', async () => {
    const { monitor } = makeMonitor({ caps: CAPS_SMS_ONLY });
    (monitor as any).syncStateStore = undefined; // 强制回落 DEFAULT_SYNC_STATE_STORE
    repoSpy.getSyncState.mockReturnValue({ completed_at: '2026-09-16T00:00:00.000Z' });
    await monitor.getCapabilities();
    expect(repoSpy.resetSyncState).toHaveBeenCalledWith(CANON, 'sms');
    expect(repoSpy.resetSyncState).toHaveBeenCalledTimes(1); // 去毒名单恰为 sms：callLog/mms 实测可读绝不碰
  });
});

describe('L-A 探测闩与启动触发', () => {
  it('start() 首个可用通道 kick 一次；拿到快照后同通道不再重探', async () => {
    vi.useFakeTimers();
    try {
      const { monitor } = makeMonitor({ caps: CAPS_ALL_SUPPORTED });
      monitor.start();
      await vi.advanceTimersByTimeAsync(0); // 排空初始 poll + kick + auto-sync 微任务链
      expect(probeState.calls).toEqual([USB]);
      (monitor as any)._kickCapabilityProbe(); // 已定 ⇒ 直接返回
      expect(probeState.calls.length).toBe(1);
      monitor.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('探测失败（返回 null）⇒ 闩不复位：下次调用还会再探（unknown 不得永久化）', async () => {
    const probe = vi.fn(async () => null as any);
    const monitor = new DeviceMonitor({
      canonicalId: CANON,
      initialTransportSerial: USB,
      getActiveTransportSerial: () => USB,
      getEpoch: () => 3,
      capabilityProbe: probe as any,
      compatCache: freshCache(),
    } as DeviceMonitorOptions);
    await expect(monitor.getCapabilities()).resolves.toBeNull();
    await expect(monitor.getCapabilities()).resolves.toBeNull();
    expect(probe).toHaveBeenCalledTimes(2);
    expect((monitor as any)._capabilityResolved).toBe(false);
  });

  it('waitMs 超时先按 unknown 走；在途照常完成 ⇒ 缓存回填 + 去毒副作用不丢', async () => {
    const store = makeSyncStore({ completed: ['sms'] });
    const { monitor } = makeMonitor({ caps: CAPS_SMS_UNSUPPORTED, syncStore: store, probeDelayMs: 30 });
    await expect(monitor._ensureCapabilities({ waitMs: 10, serial: USB })).resolves.toBeNull();
    expect(store.resetSyncState).not.toHaveBeenCalled(); // 超时瞬间还没去毒
    await new Promise((r) => setTimeout(r, 80)); // 在途完成 + settled 链走完
    expect(store.resetSyncState).toHaveBeenCalledWith(CANON, 'sms');
    expect((monitor as any)._capabilityResolved).toBe(true);
    expect((monitor as any)._capabilityUnsupported('sms')).toBe(true);
  });
});

/* ==================== E3A：手动同步按能力裁剪（2026-11-16 任务书 §4） ==================== */

/** A9 实测形态：仅彩信被系统判 unsupported（短信/通话 helper 可绕或实测可读） */
const CAPS_MMS_UNSUPPORTED = caps({
  sdk: 28,
  contentProbes: { sms: 'ok', callLog: 'ok', mms: 'permission-denied' },
});
/** 短信+通话同时被拒、彩信可读（双剔除极端） */
const CAPS_SMS_CALLS_UNSUPPORTED = caps({
  sdk: 28,
  contentProbes: { sms: 'permission-denied', callLog: 'permission-denied', mms: 'ok' },
});

const mmsQueriesExec = () => adbState.execCmds.filter((c) => c.includes('content://mms')).length;
const smsQueriesExec2 = () => adbState.execCmds.filter((c) => c.includes('content://sms')).length;
const callLogQueriesExec = () => adbState.execCmds.filter((c) => c.includes('content://call_log')).length;

describe('E3A 手动同步按能力裁剪（syncAllHistory canonical 分支）', () => {
  it('mmsHistory=unsupported ⇒ SyncManager.types 不含 mms、mms 零查询、summary 带 skippedByCapability', async () => {
    const { monitor } = makeMonitor({ caps: CAPS_MMS_UNSUPPORTED });
    adbState.execCmds.length = 0;

    const summary = await monitor.syncAllHistory(USB) as Record<string, unknown>;

    const arg = syncState.constructedArgs[0] as { types?: string[] | null };
    expect(arg.types).toEqual(['calls', 'sms']); // wanted=三类全集，剔除 mms 后传可跑数组
    expect(syncState.ranTypes).toEqual(['calls', 'sms']);
    expect(summary.skippedByCapability).toEqual(['mms']);
    // 事件与返回值同一对象 ⇒ 同字段（store 兜底/前端跳过分区都吃这份）
    expect(summary.calls).toEqual({ inserted: 12, skipped: 3 });
    expect(summary.mms).toBeUndefined(); // 被剔除类永不出现 phase 键
    // 零查询红线：被剔除类型不得出现在任何已发命令里（含 SyncManager 阶段查询；
    // 本套件 SyncManager 是假件，能发 content query 的只有探测面——探测只读
    // sms/calllog/mms 的 capabilityProbe 假件零 adb，故 mms 查询恒为 0）
    expect(mmsQueriesExec()).toBe(0);
  });

  it('caller 显式 types=[sms,mms] + mms unsupported ⇒ 只跑 sms，水位不写 mms', async () => {
    const { monitor, syncStore } = makeMonitor({ caps: CAPS_MMS_UNSUPPORTED });
    const summary = await monitor.syncAllHistory(USB, { types: ['sms', 'mms'] }) as Record<string, unknown>;

    const arg = syncState.constructedArgs[0] as { types?: string[] };
    expect(arg.types).toEqual(['sms']);
    expect(syncState.ranTypes).toEqual(['sms']);
    expect(summary.skippedByCapability).toEqual(['mms']);
    // 写水位唯一出口只认实际跑过的 phase 键：mms 绝不误写 completed
    monitor.recordSyncWatermark(summary, ['sms', 'mms']);
    const mmsWrites = syncStore.upsertSyncState.mock.calls.filter((c: any) => c[1] === 'mms');
    expect(mmsWrites).toHaveLength(0);
    expect(syncStore.upsertSyncState).toHaveBeenCalledWith(CANON, 'sms', expect.objectContaining({ completed: true }));
  });

  it('三类全被剔除 ⇒ 不构造 SyncManager、零查询、正常终态（summary 只有 skippedByCapability）', async () => {
    const { monitor } = makeMonitor({ caps: CAPS_UNSUPPORTED_ALL });
    adbState.execCmds.length = 0;
    const completedEvents: unknown[] = [];
    const errorEvents: unknown[] = [];
    monitor.on('syncCompleted', (s) => completedEvents.push(s));
    monitor.on('syncError', (e) => errorEvents.push(e));

    const summary = await monitor.syncAllHistory(USB) as Record<string, unknown>;

    expect(syncState.constructedArgs).toHaveLength(0); // SyncManager 根本未构造
    expect(syncState.ranTypes).toEqual([]);
    expect(summary).toEqual({ skippedByCapability: ['calls', 'sms', 'mms'] });
    expect(completedEvents).toEqual([summary]); // 正常终态落地：同一对象进事件
    expect(errorEvents).toHaveLength(0); // 绝不报红
    expect(mmsQueriesExec()).toBe(0);
    expect(smsQueriesExec2()).toBe(0);
    expect(callLogQueriesExec()).toBe(0);
  });

  it('sms+calls 双剔除（mms 可读）⇒ 只跑 mms、skippedByCapability 登记两类、水位只写 mms', async () => {
    const { monitor, syncStore } = makeMonitor({ caps: CAPS_SMS_CALLS_UNSUPPORTED });
    const summary = await monitor.syncAllHistory(USB) as Record<string, unknown>;

    const arg = syncState.constructedArgs[0] as { types?: string[] };
    expect(arg.types).toEqual(['mms']);
    expect(syncState.ranTypes).toEqual(['mms']);
    expect(summary.skippedByCapability).toEqual(['calls', 'sms']);
    expect(smsQueriesExec2()).toBe(0);
    expect(callLogQueriesExec()).toBe(0);
    monitor.recordSyncWatermark(summary);
    expect(syncStore.upsertSyncState).toHaveBeenCalledWith(CANON, 'mms', expect.objectContaining({ completed: true }));
    const skippedWrites = syncStore.upsertSyncState.mock.calls.filter((c: any) => c[1] !== 'mms');
    expect(skippedWrites).toHaveLength(0);
  });

  it('A13 supported ⇒ types 保持 null 全跑、summary 无 skippedByCapability 键（零变化红线）', async () => {
    const { monitor } = makeMonitor({ caps: CAPS_ALL_SUPPORTED });
    const summary = await monitor.syncAllHistory(USB) as Record<string, unknown>;

    const arg = syncState.constructedArgs[0] as { types?: string[] | null };
    expect(arg.types).toBeNull(); // caller 未给 types ⇒ 原样 null，绝不退化成数组
    expect(syncState.ranTypes).toEqual(['calls', 'sms', 'mms']);
    expect(summary).toEqual(validSummary()); // 成功对象零新键（前端 toEqual 兼容前提）
  });

  it('全 unknown ⇒ fail-open 不裁剪（types=null 三类全跑、summary 无新键）', async () => {
    const { monitor } = makeMonitor({ caps: CAPS_ALL_UNKNOWN });
    const summary = await monitor.syncAllHistory(USB) as Record<string, unknown>;

    const arg = syncState.constructedArgs[0] as { types?: string[] | null };
    expect(arg.types).toBeNull();
    expect(syncState.ranTypes).toEqual(['calls', 'sms', 'mms']);
    expect(summary.skippedByCapability).toBeUndefined();
  });

  it('capabilityProbe 未接线（老部署形态）⇒ 不取快照不裁剪，行为逐字节不变', async () => {
    const { monitor } = makeMonitor(); // 无 probe
    const summary = await monitor.syncAllHistory(USB) as Record<string, unknown>;

    const arg = syncState.constructedArgs[0] as { types?: string[] | null };
    expect(arg.types).toBeNull();
    expect(summary.skippedByCapability).toBeUndefined();
  });

  it('caller 显式 types 且部分被剔除 ⇒ 传可跑数组（不等同「caller 给了就原样直传」）', async () => {
    const { monitor } = makeMonitor({ caps: CAPS_MMS_UNSUPPORTED });
    await monitor.syncAllHistory(USB, { types: ['calls', 'mms'] });
    const arg = syncState.constructedArgs[0] as { types?: string[] };
    expect(arg.types).toEqual(['calls']);
  });
});
