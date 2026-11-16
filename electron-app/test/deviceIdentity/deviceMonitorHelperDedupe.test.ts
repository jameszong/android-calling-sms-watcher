/**
 * B3（辅助 APK 兜底重复行清理，2026-11-13）：接线与红线守卫（零真机零网络零真实 DB）。
 *
 * 分两层（教训 D7-4/6B：只钉纯函数会漏接线断裂）：
 *  1. **接线层**：克隆 test/deviceIdentity/deviceMonitorHelper.test.ts 的 mock 头，
 *     把 src/db/helperDedup 整体换成假件，钉九面——
 *     ① helper 路由的全量完成 ⇒ 清理调用一次且参数是本机 serial；
 *     ② 同实例第二次全量 ⇒ 不重复跑（每进程每设备一次）；
 *     ③ attach 面（能力快照首次确认）⇒ 也跑一次，与同步面各记一闩；
 *     ④ provider 路由（A13 supported）/ helper 未授权 / helperQueries 未接线 /
 *        capabilityProbe 未接线 ⇒ **零调用**（红线：未授权绝不误删）；
 *     ⑤ 取消/部分失败的同步也照跑（幂等，已入库多少清多少）；
 *     ⑥ 清理抛错 ⇒ syncAllHistory 照常返回 summary、不向上抛（失败只 log）；
 *     ⑦ transport 遍历：本机登记的每一路 serial 各清一次（旧 serial 名下的重复行清得到）；
 *     ⑧ 无 serial（保活态）⇒ 零调用；
 *     ⑨ 同步被拒（无通道/已在进行，summary=null）⇒ 零调用。
 *  2. **源码守卫层**（readFileSync）：
 *     a) 每条 DELETE 语句必须自带「合成前缀 + device_id」两道锁，且 LIKE 模式里没有
 *        双冒号（'notif::%' 恒不命中 ⇒ 静默不删，本卡实测踩过一次）；
 *     b) 全仓调用点唯一 = deviceMonitor.js（禁止第二处各抄一遍清理）；
 *     c) helperDedup 不碰设备（无 runAdb / app_process / spawn）也不碰 call_recordings
 *        的文件与 keep 语义（只允许改挂 call_id 一处）；
 *     d) notif:/live: 前缀常量与写侧逐字对齐（写侧改前缀 ⇒ 清理静默失效，必须红）；
 *     e) 假短信正文全仓唯一出处。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const CANON = 'android:1a80ac91';
const USB = '1a80ac91';
const WIFI = '192.168.1.9:5555';
const SRC_ROOT = path.resolve(__dirname, '../../src');
const readSrc = (rel: string): string => fs.readFileSync(path.join(SRC_ROOT, rel), 'utf8');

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
    if (cmdArgs.includes('dumpsys')) return { success: true, output: adbState.dumpsysOut };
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
  addCall: vi.fn(() => ({ id: 1, isNew: true })),
  addSms: vi.fn(() => ({ id: 1, isNew: true })),
  addMms: vi.fn(() => ({ id: 1, isNew: true })),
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

const labelSpy = vi.hoisted(() => ({ resolveDeviceLabel: vi.fn(() => null as string | null) }));
vi.mock('../../src/deviceIdentity/deviceLabels', () => ({ ...labelSpy }));

const courtSpy = vi.hoisted(() => ({
  checkAndProcessCourtLinks: vi.fn(),
  extractCaseNumber: vi.fn(),
  processSmsCourtLinks: vi.fn(async (..._args: unknown[]) => []),
}));
vi.mock('../../src/courtPdfDownloader.js', () => ({ ...courtSpy }));

const repoSpy = vi.hoisted(() => ({
  getSyncState: vi.fn(() => null),
  upsertSyncState: vi.fn(() => null),
  listTransports: vi.fn((): Array<{ transport_serial: string }> => []),
  resetSyncState: vi.fn(() => false),
}));
vi.mock('../../src/deviceIdentity/deviceRepository', () => ({ ...repoSpy }));

const syncState = vi.hoisted(() => ({
  constructedArgs: [] as unknown[],
  nextSummary: null as null | Record<string, unknown>,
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
    this.syncAll = async () => syncState.nextSummary ?? {};
    this.cancel = function cancel() {};
  }
  return { SyncManager };
});

/** B3 假件：清理本体换成计数器（真实行为见 test/db/helperDedup.test.ts，零真实库） */
const dedupeSpy = vi.hoisted(() => ({
  calls: [] as string[],
  impl: null as null | ((serial: string) => unknown),
  dedupeHelperFallbacks: vi.fn((serial: string) => {
    dedupeSpy.calls.push(serial);
    if (dedupeSpy.impl) return dedupeSpy.impl(serial);
    return { smsDeleted: 0, callsDeleted: 0, fakeDeleted: 0, referencesRepointed: 0, fakeSkipped: 0 };
  }),
}));
vi.mock('../../src/db/helperDedup', () => ({ ...dedupeSpy }));

import type { DeviceMonitorOptions, HelperQueries } from '../../src/deviceMonitor.js';
import { decideDeviceCapabilities, type DeviceCapabilities } from '../../src/deviceCompat';
const { DeviceMonitor } = await import('../../src/deviceMonitor.js');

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

/** A9 + helper 授权：sms/calls overlay supported(via=helper) ⇒ 清理的两个触发面均可成立 */
const CAPS_HELPER_ON = decideDeviceCapabilities({
  sdk: 28, requested: null, granted: null, contentProbes: A9_DENIED_PROBES, miuiDirOk: null, helper: HELPER_OK,
});
/** A9 + helper 装了未授权：providerOk=false ⇒ 清理零调用（红线） */
const CAPS_HELPER_DENIED = decideDeviceCapabilities({
  sdk: 28, requested: null, granted: null, contentProbes: A9_DENIED_PROBES, miuiDirOk: null,
  helper: { ...HELPER_OK, providerOk: false, smsMaxId: null, smsCount: null, callMaxId: null, callCount: null, reason: '未放行' },
});
/** A13 全可读：即便 helper 证据在位也不改道 ⇒ 清理零调用（红线） */
const CAPS_A13 = decideDeviceCapabilities({
  sdk: 33, requested: null, granted: null, contentProbes: { sms: 'ok', callLog: 'ok', mms: 'ok' }, miuiDirOk: null, helper: HELPER_OK,
});

function makeHelperQueries(): HelperQueries {
  return {
    querySms: vi.fn(async () => ({ rows: [], maxId: null, pages: 0, error: null })) as never,
    queryCalls: vi.fn(async () => ({ rows: [], maxId: null, pages: 0, error: null })) as never,
    querySmsMax: vi.fn(async () => 100) as never,
    queryCallsMax: vi.fn(async () => 20) as never,
  };
}

const FIXED_CLOCK = 1_700_000_000_000;
import { DeviceCompatCache } from '../../src/deviceCompatCache';

interface MakeOptions {
  caps?: DeviceCapabilities | null;
  withHelper?: boolean;
  transports?: Array<{ transport_serial: string }>;
  initialSerial?: string | null;
}

function makeMonitor(options: MakeOptions = {}) {
  const { caps = CAPS_HELPER_ON, withHelper = true, transports = [{ transport_serial: USB }], initialSerial = USB } = options;
  const monitorOptions: DeviceMonitorOptions = {
    canonicalId: CANON,
    initialTransportSerial: initialSerial,
    getActiveTransportSerial: () => initialSerial,
    getEpoch: () => 3,
    syncStateStore: {
      getSyncState: () => null,
      upsertSyncState: () => null,
      listTransports: () => transports,
      resetSyncState: () => false,
    },
  };
  if (caps !== null) {
    monitorOptions.capabilityProbe = vi.fn(async () => caps);
    monitorOptions.compatCache = new DeviceCompatCache(600_000, () => FIXED_CLOCK);
  }
  if (withHelper) monitorOptions.helperQueries = makeHelperQueries();
  return new DeviceMonitor(monitorOptions);
}

beforeEach(() => {
  adbState.pingFail = false;
  adbState.dumpsysOut = '';
  adbState.serialsSeen.length = 0;
  adbState.execCmds.length = 0;
  adbState.rowsByUri.clear();
  dbSpy.settings.clear();
  syncState.constructedArgs.length = 0;
  syncState.nextSummary = null;
  dedupeSpy.calls.length = 0;
  dedupeSpy.impl = null;
  dedupeSpy.dedupeHelperFallbacks.mockClear();
  repoSpy.listTransports.mockReset().mockReturnValue([]);
  for (const [key, fn] of Object.entries(dbSpy)) {
    if (key !== 'settings') (fn as ReturnType<typeof vi.fn>).mockClear?.();
  }
});

/* ==================== 1. 接线层 ==================== */

describe('B3 接线：helper 全量完成后清理', () => {
  it('helper 路由 ⇒ 调用一次，参数=本轮 serial；同实例第二次全量不重复跑（每进程每设备一次）', async () => {
    const monitor = makeMonitor();
    await monitor.syncAllHistory(USB);
    expect(dedupeSpy.calls).toEqual([USB]);
    await monitor.syncAllHistory(USB);
    await monitor.syncAllHistory(USB);
    expect(dedupeSpy.calls).toEqual([USB]);
  });

  it('attach 面与同步面各记一闩：先 getCapabilities 再全量 ⇒ 两面各跑一次（顺序坑钉）', async () => {
    const monitor = makeMonitor();
    await monitor.getCapabilities(); // attach 面：helper: 行还没导入也要先把闩用掉 ⇒ 但不得吃掉同步面
    expect(dedupeSpy.calls).toEqual([USB]);
    await monitor.syncAllHistory(USB); // 导入完成后必须再来一次
    expect(dedupeSpy.calls).toEqual([USB, USB]);
  });

  it('provider 路由（A13 supported）⇒ 零调用（即便 helper 证据在位，红线：A13 不触发）', async () => {
    const monitor = makeMonitor({ caps: CAPS_A13 });
    await monitor.syncAllHistory(USB);
    await monitor.getCapabilities();
    expect(dedupeSpy.calls).toEqual([]);
  });

  it('helper 装了但未授权（providerOk=false）⇒ 零调用（红线：不误删）', async () => {
    const monitor = makeMonitor({ caps: CAPS_HELPER_DENIED });
    await monitor.syncAllHistory(USB);
    await monitor.getCapabilities();
    expect(dedupeSpy.calls).toEqual([]);
  });

  it('helperQueries 未接线 ⇒ 零调用（老部署形态逐字节不变）', async () => {
    const monitor = makeMonitor({ withHelper: false });
    await monitor.syncAllHistory(USB);
    await monitor.getCapabilities();
    expect(dedupeSpy.calls).toEqual([]);
  });

  it('capabilityProbe 未接线（无能力证据）⇒ 零调用（宁可不跑，不猜授权）', async () => {
    const monitor = makeMonitor({ caps: null });
    await monitor.syncAllHistory(USB);
    expect(dedupeSpy.calls).toEqual([]);
  });

  it('取消的同步也照跑一次（幂等：已入库多少清多少），被拒的同步（summary=null）不跑', async () => {
    syncState.nextSummary = { cancelled: true, sms: { inserted: 3, queryFailed: false } };
    const monitor = makeMonitor();
    await monitor.syncAllHistory(USB);
    expect(dedupeSpy.calls).toEqual([USB]);

    const monitor2 = makeMonitor();
    expect(await monitor2.syncAllHistory(null)).toBeNull(); // 无通道 ⇒ 早退
    expect(dedupeSpy.calls).toEqual([USB]); // 没新增调用
  });

  it('清理抛错 ⇒ 同步照常返回 summary，不上抛、不影响水位（失败只 log）', async () => {
    dedupeSpy.impl = () => {
      throw new Error('SQLITE_BUSY');
    };
    const monitor = makeMonitor();
    // E3A：CAPS_HELPER_ON 里 mms 恒 unsupported（helper 无彩信通道）⇒ 手动全量被
    // 裁剪，summary 如实带 skippedByCapability；本例钉的是「清理抛错仍返回、不上抛」。
    await expect(monitor.syncAllHistory(USB)).resolves.toEqual({ skippedByCapability: ['mms'] });
    expect(dedupeSpy.calls).toEqual([USB]);
  });

  it('本机每一路 transport 各清一次（旧 serial 名下的重复行也清得到），且不含他机 serial', async () => {
    const monitor = makeMonitor({ transports: [{ transport_serial: USB }, { transport_serial: WIFI }] });
    await monitor.syncAllHistory(USB);
    expect(dedupeSpy.calls.slice().sort()).toEqual([USB, WIFI].sort());
  });

  it('transport 列表读取失败 ⇒ 只清当前 serial（少清≠乱清）', async () => {
    const monitor = makeMonitor();
    (monitor as unknown as { syncStateStore: Record<string, unknown> }).syncStateStore = {
      getSyncState: () => null,
      upsertSyncState: () => null,
      listTransports: () => {
        throw new Error('SQLITE_BUSY');
      },
      resetSyncState: () => false,
    };
    await monitor.syncAllHistory(USB);
    expect(dedupeSpy.calls).toEqual([USB]);
  });

  it('保活态（无 serial）⇒ 零调用（device_id 与写入侧同源，绝不拿空串去匹配）', async () => {
    const monitor = makeMonitor({ initialSerial: null });
    (monitor as unknown as { getActiveTransportSerial: () => string | null }).getActiveTransportSerial = () => null;
    expect(await monitor.syncAllHistory(null)).toBeNull();
    expect(dedupeSpy.calls).toEqual([]);
  });

  it('legacy 实例（无 canonicalId）⇒ 零调用（构造里压根不带 helper 通道）', async () => {
    const legacy = new DeviceMonitor({ initialTransportSerial: USB } as DeviceMonitorOptions);
    (legacy as unknown as { helperQueries: HelperQueries }).helperQueries = makeHelperQueries();
    (legacy as unknown as { capabilityProbe: unknown }).capabilityProbe = async () => CAPS_HELPER_ON;
    await legacy.syncAllHistory(USB);
    expect(dedupeSpy.calls).toEqual([]);
  });
});

/* ==================== 2. 源码守卫层 ==================== */

describe('B3 红线守卫（源码级）', () => {
  const dedupSrc = readSrc(path.join('db', 'helperDedup.ts'));
  const monitorSrc = readSrc('deviceMonitor.js');
  // 本文件的 helperDedup 是 vi.mock 假件 ⇒ 常量一律从源码文本核对（不 import 假件值）
  const NOTIF_PREFIX = 'notif:';
  const LIVE_PREFIX = 'live:';
  const HELPER_PREFIX = 'helper:';
  const FAKE_BODY = '点按即可了解详情或停止应用。';

  it('每条 DELETE 都自带「合成前缀 LIKE + 本机 device_id + id 列表」三道锁', () => {
    const blocks = dedupSrc.split('DELETE FROM').slice(1);
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      const head = block.split('`;')[0];
      expect(head).toContain('device_id = :serial');
      expect(head).toMatch(/android_id LIKE /);
      expect(head).toContain('id IN (');
    }
    // 唯一的 DELETE 模板 = deleteSyntheticSql，两处前缀常量都从导出面取（不写字面量第二份）
    expect(dedupSrc.match(/DELETE FROM/g)).toHaveLength(1);
    expect(dedupSrc).toContain("AND android_id LIKE '${prefix}%'");
    expect(dedupSrc).toContain(`deleteByIds(db, 'sms', SMS_NOTIF_PREFIX`);
    expect(dedupSrc).toContain(`deleteByIds(db, 'calls', CALL_LIVE_PREFIX`);
  });

  it('LIKE 模式里没有双冒号（\'notif::%\' 恒不命中 ⇒ 静默不删的历史坑，必须钉）', () => {
    expect(dedupSrc).not.toMatch(/LIKE '[a-z]+::/);
    expect(dedupSrc).not.toContain("${prefix}:%");
    expect(dedupSrc).toContain("LIKE 'notif:%'");
    expect(dedupSrc).toContain("LIKE 'live:%'");
    expect(dedupSrc).toContain("LIKE 'helper:%'");
    // 前缀常量自带尾冒号 ⇒ 拼接处只能补 '%'
    expect(dedupSrc).toContain(`export const SMS_NOTIF_PREFIX = '${NOTIF_PREFIX}'`);
    expect(dedupSrc).toContain(`export const CALL_LIVE_PREFIX = '${LIVE_PREFIX}'`);
    expect(dedupSrc).toContain(`export const HELPER_ID_PREFIX = '${HELPER_PREFIX}'`);
  });

  it('清理调用点全仓唯一 = deviceMonitor（禁止第二处各抄一遍），且不落到 SyncManager/helperClient', () => {
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|js|vue)$/.test(entry.name)) {
          const text = fs.readFileSync(full, 'utf8');
          if (text.includes('dedupeHelperFallbacks(')) hits.push(path.relative(SRC_ROOT, full).split(path.sep).join('/'));
        }
      }
    };
    walk(SRC_ROOT);
    expect(hits.sort()).toEqual(
      [path.join('db', 'helperDedup.ts').split(path.sep).join('/'), 'deviceMonitor.js'].sort(),
    );
    expect(readSrc('syncManager.js')).not.toContain('helperDedup');
    expect(readSrc(path.join('helper', 'helperClient.ts'))).not.toContain('helperDedup');
    expect(readSrc('main.js')).not.toContain('helperDedup');
  });

  it('授权门走唯一谓词 historyReadViaHelper，deviceMonitor 不重抄 providerOk/state 组合', () => {
    const callSite = monitorSrc.match(/_maybeDedupeHelperFallbacks\(trigger[\s\S]*?\n {2}\}/);
    expect(callSite).not.toBeNull();
    const body = String(callSite?.[0]);
    expect(body).toContain('historyReadViaHelper(caps,');
    expect(body).not.toMatch(/providerOk\s*===?\s*true/);
    expect(body).toContain('if (!this.helperQueries) return null');
  });

  it('两个触发面接线点俱在：syncAllHistory 完成后 + 能力快照首次确认处（后者只在非同步探测上跑）', () => {
    expect(monitorSrc).toContain("this._maybeDedupeHelperFallbacks('sync', helperCaps, serial)");
    expect(monitorSrc).toContain("this._maybeDedupeHelperFallbacks('attach', caps, serial)");
    // attach 面必须被 waitMs 门挡住：syncAllHistory 自己带 waitMs 取快照，那一刻
    // helper: 行还没导入，空跑一次还会把闩吃掉（B3 实测的顺序坑）
    expect(monitorSrc).toContain("if (!(waitMs > 0)) this._maybeDedupeHelperFallbacks('attach', caps, serial);");
    // sync 面的判据 = 本轮确实组装出了 helper 通道（不是「同步跑过」这种宽口径）
    const syncSite = monitorSrc.slice(monitorSrc.indexOf("this._maybeDedupeHelperFallbacks('sync'") - 200,
      monitorSrc.indexOf("this._maybeDedupeHelperFallbacks('sync'"));
    expect(syncSite).toContain('if (helperChannel && summary)');
  });

  it('清理本体不碰设备：无 adb/spawn/app_process，也不新增运行时依赖', () => {
    expect(dedupSrc).not.toMatch(/runAdb|child_process|spawn|app_process|execFile/);
    expect(dedupSrc).toContain("from './connection'");
    expect(dedupSrc).not.toMatch(/from 'electron'/);
  });

  it('引用改挂清单唯一出处 = REFERENCE_TARGETS，且只碰指针列不碰录音内容与 keep 语义', () => {
    // 清单本身（三处软引用；列名不得出现在别处的 UPDATE 里）
    expect(dedupSrc).toContain(`{ for: 'sms', table: 'court_documents', column: 'sms_id' }`);
    expect(dedupSrc).toContain(`{ for: 'sms', table: 'court_hearings', column: 'source_sms_id' }`);
    expect(dedupSrc).toContain(`{ for: 'calls', table: 'call_recordings', column: 'call_id' }`);
    // UPDATE 语句由清单拼出来 ⇒ 全仓只允许两处 UPDATE 模板（改挂 + recording_file 搬运）
    const updates = dedupSrc.match(/UPDATE \$\{spec\.table\} SET \$\{spec\.column\}|UPDATE calls SET recording_file/g) || [];
    expect(updates).toHaveLength(2);
    // 严禁触碰的列：音频路径/大小/哈希、ASR 文本、keep_decision、丢弃到回收站的语义
    expect(dedupSrc).not.toMatch(/SET[^`]*(master_path|raw_path|raw_sha256|asr_text|asr_dialogue_json|keep_decision)/);
    // recording_file 搬运必须带「已有值绝不覆盖」守卫
    expect(dedupSrc).toContain("WHERE id = :keeperId AND (recording_file IS NULL OR recording_file = '')");
  });

  it('notif:/live: 前缀与写侧逐字对齐（写侧改前缀 ⇒ 清理静默失效，必须红）', () => {
    expect(readSrc('liveSmsNotification.ts')).toContain(`'${NOTIF_PREFIX}' + createHash`);
    expect(monitorSrc).toContain(`'${LIVE_PREFIX}' + pending.startMs`);
    expect(monitorSrc).toContain(`'${HELPER_PREFIX}' + row._id`);
    expect(readSrc('syncManager.js')).toContain(`'${HELPER_PREFIX}' + row._id`);
  });

  it('假短信正文全仓唯一出处 = helperDedup（其它文件不得再抄一份串去删）', () => {
    // 扫「带引号的字面量」形态：liveSmsNotification.ts 的取证注释里这句话用「」引着，
    // 那是**说明文字**不是第二份匹配串，不该被本守卫误判（也不该被拿来当删除口径）。
    const quoted = `'${FAKE_BODY}'`;
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|js|vue)$/.test(entry.name)) {
          const text = fs.readFileSync(full, 'utf8');
          if (text.includes(quoted) || text.includes(`'${FAKE_BODY}`)) {
            hits.push(path.relative(SRC_ROOT, full).split(path.sep).join('/'));
          }
        }
      }
    };
    walk(SRC_ROOT);
    expect(hits).toEqual([path.join('db', 'helperDedup.ts').split(path.sep).join('/')]);
    expect(dedupSrc).toContain(`export const MIUI_FOREGROUND_SERVICE_BODY = '${FAKE_BODY}'`);
    // 注释侧的「」引用仍必须在（说明这行假短信的来路），但不得成为删除口径
    expect(readSrc('liveSmsNotification.ts')).toContain(`「${FAKE_BODY}」`);
  });

  it('时间窗常量 = ±10 分钟（唯一出处，接线与测试都引用它）', () => {
    expect(dedupSrc).toContain('export const HELPER_DEDUPE_WINDOW_MS = 10 * 60 * 1000;');
  });
});
