/**
 * T7a-sync-cursor（d）：deviceMonitor.syncAllHistory 的游标组装与传递。
 *
 * 模式同 test/deviceIdentity/deviceMonitor.test.ts：**mock SyncManager 捕获构造入参**
 * （真 SyncManager 的查询/maxDate 行为在 syncCursor.test.ts 钉，本文件只管接线），
 * 注入假 syncStateStore（行带 last_max_date）⇒
 *  - cursors 逐类组装（有水位 → 数值；无行/NULL → null）；
 *  - options.types 子集 ⇒ cursors 只读该子集；
 *  - getSyncState 抛异常 ⇒ cursors 为 undefined（SyncManager 退回全量=现状）且
 *    syncAllHistory 绝不抛出；
 *  - legacy 实例构造入参仍是裸 serial（不受游标影响）；
 *  - _maybeAutoSync 复用同一入口 ⇒ 自动补跑也带上游标（回归守卫）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const CANON = 'android:R5CN90784DH';
const USB = 'R5CN90784DH';

const syncState = vi.hoisted(() => ({
  constructedArgs: [] as unknown[],
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/unused' } }));

const dbSpy = vi.hoisted(() => ({
  addCall: vi.fn(() => ({ id: 1, isNew: true })),
  addSms: vi.fn(() => ({ id: 1, isNew: true })),
  addMms: vi.fn(() => ({ id: 1, isNew: true })),
  addMmsAttachment: vi.fn(() => 1),
  updateMmsAttachmentFilepath: vi.fn(),
  addCourtDocument: vi.fn(),
  getSetting: vi.fn((_key: string, def?: string) => def ?? 'false'),
  setSetting: vi.fn(),
}));
vi.mock('../../src/database.js', () => ({ ...dbSpy }));

vi.mock('../../src/adb.js', () => ({
  runAdbCommand: vi.fn(async () => ({ success: true, output: '' })),
  runAdbExecOut: vi.fn(async () => ({ success: false, data: null })),
  pingAdbDevice: vi.fn(async () => true),
  // 方案 D：deviceMonitor.js 新增 import（start() 判死阈值形态档）。本文件主测
  // syncAllHistory 游标，但该模块被装载 ⇒ 导出必须齐位，缺失只在调用点现形。
  isWirelessSerial: vi.fn((serial: string | null | undefined) => {
    const s = typeof serial === 'string' ? serial : '';
    return s.includes('._adb-tls-connect._tcp') || /^\d+\.\d+\.\d+\.\d+:\d+$/.test(s);
  }),
}));

vi.mock('../../src/pusher.js', () => ({
  pushNotification: vi.fn(async () => undefined),
  forwardSmsViaRules: vi.fn(async () => []),
  sendTelegramDocument: vi.fn(async () => undefined),
  sendWecomWebhook: vi.fn(async () => undefined),
}));

vi.mock('../../src/courtPdfDownloader.js', () => ({
  checkAndProcessCourtLinks: vi.fn(async () => []),
  extractCaseNumber: vi.fn(() => null),
  processSmsCourtLinks: vi.fn(async () => undefined),
}));

vi.mock('../../src/deviceIdentity/deviceLabels', () => ({
  resolveDeviceLabel: vi.fn(() => null),
}));

// 构造入参捕获用假 SyncManager（普通函数实现，理由同 deviceMonitor.test.ts：
// vi.fn 作构造器会被 vitest 例间清理打成 not a constructor）。
vi.mock('../../src/syncManager.js', () => {
  function SyncManager(this: any, serialOrOptions: string | null | Record<string, unknown>) {
    syncState.constructedArgs.push(serialOrOptions);
    this.running = false;
    this.on = function on() {};
    this.cancel = function cancel() {};
    this.syncAll = async () => ({});
  }
  return { SyncManager };
});

import type { DeviceMonitorOptions } from '../../src/deviceMonitor.js';
import type { SyncStateStore } from '../../src/deviceIdentity/syncWatermark.js';

const { DeviceMonitor } = await import('../../src/deviceMonitor.js');

/** 假水位端口：maxDates 逐类给 last_max_date（键缺省 = 无行；null = 有行但无水位）。
 *  completed_at 一律 null（有“完成位”会让 _maybeAutoSync 直接退膛跳过）。 */
function makeStore(
  maxDates: Partial<Record<'calls' | 'sms' | 'mms', number | null>>,
  opts: { failRead?: boolean } = {},
): SyncStateStore {
  return {
    getSyncState: vi.fn((_canonicalId: string, dataType: string) => {
      if (opts.failRead) throw new Error('SQLITE_BUSY read');
      if (!(dataType in maxDates)) return null;
      return { completed_at: null, last_max_date: maxDates[dataType as 'calls' | 'sms' | 'mms'] ?? null };
    }),
    upsertSyncState: vi.fn(),
    listTransports: vi.fn(() => []),
  };
}

function canonicalMonitor(options: Partial<DeviceMonitorOptions> = {}) {
  const monitor = new DeviceMonitor({
    canonicalId: CANON,
    initialTransportSerial: USB,
    getActiveTransportSerial: () => USB,
    getEpoch: () => 1,
    ...options,
  });
  return monitor;
}

beforeEach(() => {
  syncState.constructedArgs.length = 0;
});

describe('syncAllHistory 游标组装与传递', () => {
  it('三类各有水位 ⇒ cursors 逐类进 SyncManager 构造入参（数字原样，无行 ⇒ null）', async () => {
    const store = makeStore({ calls: 111, sms: null }); // mms 无行
    const monitor = canonicalMonitor({ syncStateStore: store });
    await monitor.syncAllHistory(USB);

    const arg = syncState.constructedArgs[0] as { cursors?: Record<string, number | null> };
    expect(arg.cursors).toEqual({ calls: 111, sms: null, mms: null });
    expect(store.getSyncState).toHaveBeenCalledTimes(3);
  });

  it('options.types 子集 ⇒ 只组装本轮要跑的类', async () => {
    const store = makeStore({ calls: 111, sms: 222, mms: 333 });
    const monitor = canonicalMonitor({ syncStateStore: store });
    await monitor.syncAllHistory(USB, { types: ['sms'] });

    const arg = syncState.constructedArgs[0] as { cursors?: Record<string, number | null>; types?: string[] };
    expect(arg.types).toEqual(['sms']);
    expect(arg.cursors).toEqual({ sms: 222 });
    expect(store.getSyncState).toHaveBeenCalledTimes(1);
  });

  it('getSyncState 抛异常 ⇒ cursors 为 undefined（全量兜底=现状），syncAllHistory 绝不抛', async () => {
    const store = makeStore({}, { failRead: true });
    const monitor = canonicalMonitor({ syncStateStore: store });
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let errorCalls = 0;
    let summary: unknown;
    try {
      summary = await monitor.syncAllHistory(USB);
    } finally {
      // mockRestore() 会连带清空 spy 的 calls 记录（Vitest ≥2）⇒ 先取数再恢复
      errorCalls = consoleSpy.mock.calls.length;
      consoleSpy.mockRestore();
    }
    expect(summary).toEqual({}); // 正常走完（假 syncAll 返回 {}），未被游标读取异常炸出
    const arg = syncState.constructedArgs[0] as { cursors?: unknown };
    expect(arg.cursors).toBeUndefined();
    expect(errorCalls).toBeGreaterThan(0); // 退回全量这件事必须留痕（console.error）
  });

  it('legacy 实例：构造入参仍是裸 serial 字符串（游标分支不触碰，行为不变）', async () => {
    const monitor = new DeviceMonitor(USB);
    await monitor.syncAllHistory(USB);
    expect(syncState.constructedArgs).toEqual([USB]);
  });

  it('_maybeAutoSync 复用同一入口：自动补跑失败类时也带游标（T5-sync-relax 语义的自然红利）', async () => {
    const store = makeStore({ calls: 400, sms: null, mms: null });
    const monitor = canonicalMonitor({ syncStateStore: store });
    monitor._autoSyncArmed = true;

    await monitor._maybeAutoSync(USB);

    const arg = syncState.constructedArgs[0] as { types?: string[]; cursors?: Record<string, number | null> };
    // 三类均无 completed 位 ⇒ types 三类全补；游标照样逐类组装
    expect(arg.types).toEqual(['calls', 'sms', 'mms']);
    expect(arg.cursors).toEqual({ calls: 400, sms: null, mms: null });
  });
});
