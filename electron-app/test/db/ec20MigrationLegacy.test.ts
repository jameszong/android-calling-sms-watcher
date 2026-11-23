/**
 * EC20 P1-D1 旧库迁移验收（任务书 §2「TDD 验收（先红））」：
 * 旧形状 calls/sms 存量行在 initDb（含 EC20 幂等 ALTER）前后**零变化**；
 * 新列落 NULL / DEFAULT 0（不回填、不重建、不产生重复行）；重跑幂等。
 *
 * 建库模式 = test/db/domainMigration.test.ts：createLegacyDb（旧形状夹具）+
 * vi.mock('electron') + 真 initDb + 临时库。零网络 / 零设备 / 零生产库。
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { createLegacyDb } from './legacyFixture';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-ec20-legacy-'));
vi.mock('electron', () => ({ app: { getPath: () => tmpDir } }));

const dbFile = path.join(tmpDir, 'android_monitor.db');

type SqliteDb = InstanceType<typeof Database>;

function open(): SqliteDb {
  return new Database(dbFile);
}

// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const dbMod: { initDb: () => void } = await import('../../src/database.js');

/** 旧库升级前的存量行快照（只含当时存在的列）。 */
let beforeCall: Record<string, unknown>;
let beforeSms: Record<string, unknown>;
let callRowid = 0;
let smsRowid = 0;

beforeAll(() => {
  const legacy = createLegacyDb(dbFile);
  try {
    // 旧形状 calls（database.js 历史 CREATE 逐字：无 android_id/call_status 等）。
    legacy.exec(`
      CREATE TABLE calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        time TEXT,
        direction TEXT,
        number TEXT,
        duration TEXT,
        device_id TEXT,
        recording_file TEXT
      )
    `);
    const callRes = legacy
      .prepare(
        `INSERT INTO calls (time, direction, number, duration, device_id, recording_file)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        '2026-01-02T03:04:05.000Z',
        '呼入',
        '13800138000',
        '0:01:23',
        'LEGACY-SERIAL',
        'X:/rec/a.wav',
      );
    callRowid = Number(callRes.lastInsertRowid);

    const smsRes = legacy
      .prepare(
        `INSERT INTO sms (time, direction, number, content, device_id, android_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        '2026-01-02T03:04:05.000Z',
        '接收',
        '1068',
        '【法院】存量短信正文',
        'LEGACY-SERIAL',
        '777',
      );
    smsRowid = Number(smsRes.lastInsertRowid);

    beforeCall = legacy.prepare('SELECT rowid AS _rowid, * FROM calls WHERE id = ?').get(callRowid) as Record<
      string,
      unknown
    >;
    beforeSms = legacy.prepare('SELECT rowid AS _rowid, * FROM sms WHERE id = ?').get(smsRowid) as Record<
      string,
      unknown
    >;
  } finally {
    legacy.close();
  }

  dbMod.initDb(); // 升级（第一次）
  dbMod.initDb(); // 幂等重跑（第二次）
});

describe('旧库升级：存量行零变化', () => {
  it('旧 calls 行原列逐字段不变，id/rowid 未被重建', () => {
    const db = open();
    try {
      const rows = db.prepare('SELECT rowid AS _rowid, * FROM calls').all() as Array<
        Record<string, unknown>
      >;
      expect(rows).toHaveLength(1);
      const after = rows[0];
      for (const [key, value] of Object.entries(beforeCall)) {
        expect(after[key], `calls.${key}`).toEqual(value);
      }
      expect(after.id).toBe(callRowid);
    } finally {
      db.close();
    }
  });

  it('旧 calls 行新列是 NULL / DEFAULT 0（不回填）', () => {
    const db = open();
    try {
      const row = db.prepare('SELECT * FROM calls WHERE id = ?').get(callRowid) as Record<
        string,
        unknown
      >;
      expect(row.call_status).toBeNull();
      expect(row.call_end_ms).toBeNull();
      expect(row.joined_mid_call).toBe(0);
    } finally {
      db.close();
    }
  });

  it('旧 sms 行原列逐字段不变，行数不增不减', () => {
    const db = open();
    try {
      const rows = db.prepare('SELECT rowid AS _rowid, * FROM sms').all() as Array<
        Record<string, unknown>
      >;
      expect(rows).toHaveLength(1);
      const after = rows[0];
      for (const [key, value] of Object.entries(beforeSms)) {
        expect(after[key], `sms.${key}`).toEqual(value);
      }
      expect(after.id).toBe(smsRowid);
      expect(after.content).toBe('【法院】存量短信正文');
    } finally {
      db.close();
    }
  });

  it('升级后的库具备 EC20 新表（空表）与 calls 新列', () => {
    const db = open();
    try {
      const tables = (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('ec20_devices','ec20_sms_outbox') ORDER BY name",
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(tables).toEqual(['ec20_devices', 'ec20_sms_outbox']);

      const count = (table: string) =>
        (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
      expect(count('ec20_devices')).toBe(0);
      expect(count('ec20_sms_outbox')).toBe(0);

      const cols = (db.prepare('PRAGMA table_info(calls)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      expect(cols).toContain('call_status');
      expect(cols).toContain('call_end_ms');
      expect(cols).toContain('joined_mid_call');
    } finally {
      db.close();
    }
  });
});