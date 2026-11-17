/**
 * L-A 水位去毒单测（2026-11-12）：
 *  A. syncWatermark.invalidateUnsupportedCompletion —— 纯端口，表驱动钉纪律；
 *  B. deviceRepository.resetSyncState —— 真临时库（模式同 syncCanonical.test.ts，
 *     严禁打开 %APPDATA% 生产库）。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CANON = 'android:R5CN90784DH';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-invalidate-'));

vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

import { setTestDbPath } from '../../src/db/connection.js';
import {
  invalidateUnsupportedCompletion,
  type SyncStateStore,
} from '../../src/deviceIdentity/syncWatermark';

const STAMP = '2026-11-01T00:00:00.000Z';

/**
 * 内存假端口：rows 键=data_type；reset 默认真删行（幂等第二调用自然为空）。
 * opts：failRead（读抛）/ failReset（删抛）/ noResetPort（旧端口形状，无 reset 方法）。
 */
function fakeStore(
  initial: Record<string, string | null> = {},
  opts: { failRead?: boolean; failReset?: boolean; noResetPort?: boolean } = {},
) {
  const rows = new Map<string, { completed_at: string | null }>();
  for (const [type, stamp] of Object.entries(initial)) rows.set(type, { completed_at: stamp });
  const getSyncState = vi.fn((_c: string, dataType: string) => {
    if (opts.failRead) throw new Error('SQLITE_BUSY read');
    return rows.get(dataType) ?? null;
  });
  const resetSyncState = vi.fn((_c: string, dataType: string) => {
    if (opts.failReset) throw new Error('SQLITE_BUSY delete');
    const had = rows.get(dataType)?.completed_at != null;
    rows.delete(dataType);
    return had;
  });
  const store: Record<string, unknown> = {
    rows,
    getSyncState,
    upsertSyncState: vi.fn(() => null),
    listTransports: vi.fn(() => []),
  };
  if (!opts.noResetPort) store.resetSyncState = resetSyncState;
  return { store: store as unknown as SyncStateStore, rows, resetSpy: resetSyncState };
}

describe('invalidateUnsupportedCompletion（纯端口，口径唯一出处）', () => {
  it('端口无 resetSyncState（旧假端口/只读端口）⇒ 跳过返回空数组，不抛', () => {
    const { store } = fakeStore({ sms: STAMP }, { noResetPort: true });
    expect(invalidateUnsupportedCompletion(store, CANON, ['sms'])).toEqual([]);
  });

  it('只清名单内且 completed_at 非空的类；名单外的类绝不碰', () => {
    const { store, rows, resetSpy } = fakeStore({ calls: STAMP, sms: STAMP, mms: STAMP });
    expect(invalidateUnsupportedCompletion(store, CANON, ['sms'])).toEqual(['sms']);
    expect(resetSpy.mock.calls.map((c) => c[1])).toEqual(['sms']);
    expect(rows.get('calls')?.completed_at).toBe(STAMP);
  });

  it('completed_at 空/null/行不存在 ⇒ 不动作不计入（幂等前提）', () => {
    const { store, resetSpy } = fakeStore({ sms: null, calls: '' });
    expect(invalidateUnsupportedCompletion(store, CANON, ['sms', 'calls', 'mms'])).toEqual([]);
    expect(resetSpy).not.toHaveBeenCalled();
  });

  it('重复调用第二次 ⇒ 行已删 ⇒ 返回空（幂等，零副作用）', () => {
    const { store } = fakeStore({ sms: STAMP });
    expect(invalidateUnsupportedCompletion(store, CANON, ['sms'])).toEqual(['sms']);
    expect(invalidateUnsupportedCompletion(store, CANON, ['sms'])).toEqual([]);
  });

  it('非 SYNC_DATA_TYPES 的脏类型名 ⇒ 忽略（即便库里有同名脏行也绝不删）', () => {
    const { store, rows, resetSpy } = fakeStore({ bogus: STAMP, sms: STAMP });
    expect(invalidateUnsupportedCompletion(store, CANON, ['bogus', 'sms'])).toEqual(['sms']);
    expect(rows.get('bogus')?.completed_at).toBe(STAMP);
    expect(resetSpy.mock.calls.map((c) => c[1])).toEqual(['sms']);
  });

  it('getSyncState 抛 ⇒ 该类保守跳过；resetSyncState 抛 ⇒ 不计入也不中断整批', () => {
    const readFail = fakeStore({ sms: STAMP }, { failRead: true });
    expect(invalidateUnsupportedCompletion(readFail.store, CANON, ['sms', 'calls'])).toEqual([]);

    const resetFail = fakeStore({ calls: STAMP, sms: STAMP }, { failReset: true });
    expect(invalidateUnsupportedCompletion(resetFail.store, CANON, ['calls', 'sms'])).toEqual([]);
    expect(resetFail.resetSpy).toHaveBeenCalledTimes(2); // 都试了，都按失败处理
    // 删失败 ⇒ 水位原样留着（下轮再清，绝不静默丢账）
    expect(resetFail.rows.get('calls')?.completed_at).toBe(STAMP);
    expect(resetFail.rows.get('sms')?.completed_at).toBe(STAMP);
  });

  it('canonicalId 空 ⇒ 整个函数直接空转（legacy 实例绝不误触）', () => {
    const { store, resetSpy } = fakeStore({ sms: STAMP });
    expect(invalidateUnsupportedCompletion(store, '', ['sms'])).toEqual([]);
    expect(invalidateUnsupportedCompletion(store, null as unknown as string, ['sms'])).toEqual([]);
    expect(resetSpy).not.toHaveBeenCalled();
  });

  it('返回值只含真被清的类，且顺序 = 入参顺序', () => {
    const { store } = fakeStore({ calls: STAMP, sms: null, mms: STAMP });
    expect(invalidateUnsupportedCompletion(store, CANON, ['mms', 'sms', 'calls'])).toEqual(['mms', 'calls']);
  });
});

/* ==================== B. 真库面：deviceRepository.resetSyncState ==================== */

// @ts-expect-error TS7016 database.js 无类型声明（src/*.js 不在 tsconfig.include 内）
const dbMod: { initDb: () => void } = await import('../../src/database.js');
const repo = await import('../../src/deviceIdentity/deviceRepository');

beforeAll(() => {
  setTestDbPath(path.join(tmpDir, 'android_monitor.db'));
  dbMod.initDb();
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('deviceRepository.resetSyncState（真临时库）', () => {
  it('写位后删除 ⇒ true；再删 ⇒ false（行不存在）；空参 ⇒ false 不碰库', () => {
    repo.upsertSyncState(CANON, 'sms', { completed: true });
    expect(repo.getSyncState(CANON, 'sms')?.completed_at).toBeTruthy();
    expect(repo.resetSyncState(CANON, 'sms')).toBe(true);
    expect(repo.getSyncState(CANON, 'sms')).toBeNull();
    expect(repo.resetSyncState(CANON, 'sms')).toBe(false);
    expect(repo.resetSyncState('', 'sms')).toBe(false);
    expect(repo.resetSyncState(CANON, '')).toBe(false);
    expect(repo.resetSyncState(null as unknown as string, null as unknown as string)).toBe(false);
  });

  it('只删指定 (canonical,type)：邻类与邻设备不受牵连', () => {
    repo.upsertSyncState(CANON, 'calls', { completed: true });
    repo.upsertSyncState(CANON, 'mms', { completed: true });
    repo.upsertSyncState('android:OTHER1', 'calls', { completed: true });
    expect(repo.resetSyncState(CANON, 'calls')).toBe(true);
    expect(repo.getSyncState(CANON, 'mms')?.completed_at).toBeTruthy();
    expect(repo.getSyncState('android:OTHER1', 'calls')?.completed_at).toBeTruthy();
  });

  it('经 invalidateUnsupportedCompletion 走默认端口形状：污染行被清、真完成行保留', () => {
    repo.upsertSyncState(CANON, 'sms', { completed: true });
    repo.upsertSyncState(CANON, 'mms', { completed: true });
    const store: SyncStateStore = {
      getSyncState: (c, t) => repo.getSyncState(c, t),
      upsertSyncState: (c, t, input) => repo.upsertSyncState(c, t, input),
      listTransports: (c) => repo.listTransports(c),
      resetSyncState: (c, t) => repo.resetSyncState(c, t),
    };
    expect(invalidateUnsupportedCompletion(store, CANON, ['sms', 'calls'])).toEqual(['sms']);
    expect(repo.getSyncState(CANON, 'sms')).toBeNull();
    expect(repo.getSyncState(CANON, 'mms')?.completed_at).toBeTruthy();
  });
});
