/**
 * EC20 P1-4 崩溃对账（严格 TDD：先红后绿）。
 *
 * 进程被杀后：
 *  - calls 里遗留的 EC20 `ringing`/`active` 行必须诚实收口（failed；active 另标 joinedMidCall）；
 *  - call_recordings 里 EC20 的 `capturing` 行必须由 EC20 自行认领（aborted + 证据路径保留），
 *    **不得**交给 scrcpy 的 markAbortedOnBoot/listAbortedForRepair 语义；
 *  - 非 EC20 行一律不动。
 *
 * 隔离：vi.mock('electron') + 临时库 + 真 initDb，绝不碰生产库。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import {
  createEc20Call,
  listNonTerminalEc20Calls,
  updateCallOutcome,
} from '../../src/ec20/store';
import {
  insertCapturing,
  listAbortedForRepair,
  markAbortedOnBoot,
} from '../../src/db/callRecordingService';
import { reconcileEc20CrashState } from '../../src/ec20/reconcile';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-ec20-reconcile-'));
vi.mock('electron', () => ({ app: { getPath: () => tmpDir } }));

const dbFile = path.join(tmpDir, 'android_monitor.db');
// @ts-expect-error TS7016 database.js 无类型声明
const dbMod: { initDb: () => void } = await import('../../src/database.js');

type SqliteDb = InstanceType<typeof Database>;

const IMEI = '861234567890123';
const IMEI_B = '861234567899999';

function withDb<T>(fn: (db: SqliteDb) => T): T {
  const db = new Database(dbFile);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

interface CallRow {
  id: number;
  device_id: string | null;
  call_status: string | null;
  call_end_ms: number | null;
  joined_mid_call: number;
}

function callRow(id: number): CallRow {
  return withDb((db) => db.prepare('SELECT * FROM calls WHERE id = ?').get(id) as CallRow);
}

interface RecRow {
  id: number;
  status: string;
  raw_path: string | null;
  master_path: string | null;
  integrity_json: string | null;
  audio_source: string | null;
}

function recRow(id: number): RecRow {
  return withDb(
    (db) => db.prepare('SELECT * FROM call_recordings WHERE id = ?').get(id) as RecRow,
  );
}

beforeAll(() => {
  dbMod.initDb();
});

beforeEach(() => {
  withDb((db) => {
    db.exec('DELETE FROM calls; DELETE FROM call_recordings;');
  });
});

afterAll(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* Windows 偶发句柄未放 */
  }
});

describe('P1-4 崩溃对账：非终态 calls + EC20 capturing 录音', () => {
  it('ringing→failed、active→failed+joinedMidCall；非 EC20/终态行不动', () => {
    const ringing = createEc20Call(
      {
        imei: IMEI,
        seed: 'boot-ring',
        direction: '呼入',
        number: '+86 138-0013-8000',
        callStatus: 'ringing',
        time: '2026-11-23T12:00:00.000Z',
      },
      dbFile,
    );
    const active = createEc20Call(
      {
        imei: IMEI_B,
        seed: 'boot-active',
        direction: '呼出',
        number: '13900139000',
        callStatus: 'ringing',
      },
      dbFile,
    );
    updateCallOutcome(active.id, { callStatus: 'active' }, dbFile);
    const ended = createEc20Call(
      { imei: IMEI, seed: 'boot-ended', direction: '呼入', number: '13700137000', callStatus: 'ringing' },
      dbFile,
    );
    updateCallOutcome(ended.id, { callStatus: 'ended', callEndMs: 123 }, dbFile);

    let legacyId = 0;
    withDb((db) => {
      legacyId = Number(
        db
          .prepare(
            `INSERT INTO calls (time, direction, number, duration, device_id, call_status)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run('2026-01-02T03:04:05.000Z', '呼入', '13800138000', '0:00:00', 'LEGACY-SERIAL', 'ringing')
          .lastInsertRowid,
      );
    });

    const result = reconcileEc20CrashState(dbFile);
    expect(result).toEqual({ calls: 2, recordings: 0 });

    const ring = callRow(ringing.id);
    expect(ring.call_status).toBe('failed');
    expect(ring.call_end_ms).toBeNull(); // 不知道何时结束：不伪造结束时刻/时长
    expect(ring.joined_mid_call).toBe(0);

    const act = callRow(active.id);
    expect(act.call_status).toBe('failed');
    expect(act.joined_mid_call).toBe(1); // 进程重启前就开始的通话 = 接入前开始
    expect(act.call_end_ms).toBeNull();

    expect(callRow(ended.id).call_status).toBe('ended');
    expect(callRow(legacyId).call_status).toBe('ringing');
    expect(listNonTerminalEc20Calls(dbFile)).toHaveLength(0);
  });

  it('EC20 capturing 录音由 EC20 认领（aborted+保留路径），不交给 scrcpy repair', () => {
    const ec20Rec = insertCapturing(
      {
        device_serial: `ec20:${IMEI}`,
        device_name: 'EC20 尾号0123',
        number: '13800138000',
        direction: 'in',
        call_start_ms: 1_700_000_000_000,
        audio_source: 'ec20-uac',
        tmp_path: path.join(tmpDir, 'ec20-capturing.wav'),
        integrity: { coverage: 'stereo-self-peer', streamMode: 'stereo-self-peer' },
      },
      dbFile,
    );
    const scrcpyRec = insertCapturing(
      {
        device_serial: 'R58M1234567',
        number: '13900139000',
        direction: 'in',
        call_start_ms: 1_700_000_000_000,
        audio_source: 'voice-call',
        tmp_path: path.join(tmpDir, 'scrcpy-capturing.wav'),
      },
      dbFile,
    );
    const ec20Done = insertCapturing(
      {
        device_serial: `ec20:${IMEI}`,
        call_start_ms: 1_700_000_000_000,
        audio_source: 'ec20-uac',
        tmp_path: path.join(tmpDir, 'ec20-done.wav'),
      },
      dbFile,
    );
    // 终态 EC20 行不得被再次改写
    withDb((db) =>
      db
        .prepare("UPDATE call_recordings SET status = 'finalized' WHERE id = ?")
        .run(ec20Done),
    );

    const result = reconcileEc20CrashState(dbFile);
    expect(result).toEqual({ calls: 0, recordings: 1 });

    const rec = recRow(ec20Rec);
    expect(rec.status).toBe('aborted');
    expect(rec.raw_path).toContain('ec20-capturing.wav'); // 证据路径保留
    expect(rec.master_path).toBeNull();
    const integrity = JSON.parse(rec.integrity_json ?? '{}') as {
      ec20Reclaimed?: boolean;
      error?: string;
    };
    expect(integrity.ec20Reclaimed).toBe(true);
    expect(integrity.error).toMatch(/EC20/);

    expect(recRow(scrcpyRec).status).toBe('capturing'); // 手机录音链自会处理
    expect(recRow(ec20Done).status).toBe('finalized');

    // 模拟 callAudioService.boot：只收编 scrcpy 行；EC20 行不得进入 repair 候选
    const aborted = markAbortedOnBoot(dbFile);
    expect(aborted.ids).toContain(scrcpyRec);
    expect(aborted.ids).not.toContain(ec20Rec);
    const repairIds = listAbortedForRepair(dbFile).map((r) => r.id);
    expect(repairIds).toContain(scrcpyRec);
    expect(repairIds).not.toContain(ec20Rec);
  });

  it('重复对账幂等：第二次 0 calls / 0 recordings，状态不变', () => {
    const ringing = createEc20Call(
      { imei: IMEI, seed: 'boot-idem', direction: '呼入', number: '13800138000', callStatus: 'ringing' },
      dbFile,
    );
    const rec = insertCapturing(
      {
        device_serial: `ec20:${IMEI}`,
        call_start_ms: 1,
        audio_source: 'ec20-uac',
        tmp_path: path.join(tmpDir, 'idem.wav'),
      },
      dbFile,
    );

    expect(reconcileEc20CrashState(dbFile)).toEqual({ calls: 1, recordings: 1 });
    expect(reconcileEc20CrashState(dbFile)).toEqual({ calls: 0, recordings: 0 });

    expect(callRow(ringing.id).call_status).toBe('failed');
    expect(recRow(rec).status).toBe('aborted');
  });
});