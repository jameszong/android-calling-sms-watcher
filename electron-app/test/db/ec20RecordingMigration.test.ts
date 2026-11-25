/**
 * EC20 录音开关迁移（2026-11-25）：
 *  - 旧 ec20_devices（无 record_enabled）经 ensureEc20Schema 幂等 ALTER 补列，
 *    存量行原样保留，新列取 DEFAULT 1；
 *  - 空库由 CREATE 直接带列；
 *  - 重跑 ensureEc20Schema 不重复落列、不重建表、不改变 sqlite_master。
 *
 * 只对临时库调用 ensureEc20Schema（生产库零接触）。
 */
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureEc20Schema } from '../../src/ec20/schema';
import { openDb } from '../../src/db/connection';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-ec20-record-migration-'));
let seq = 0;

afterAll(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* Windows 偶发句柄未放，忽略 */
  }
});

interface ColumnInfo {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

/** 旧形状 ec20_devices（2026-11-23 D1 CREATE 逐字，无 record_enabled）。 */
const LEGACY_DEVICES_DDL = `
CREATE TABLE ec20_devices (
  imei TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  phone_number TEXT,
  iccid TEXT,
  firmware TEXT,
  last_at_port TEXT,
  last_seen_ms INTEGER NOT NULL DEFAULT 0,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1
)
`;

function freshFile(suffix: string): string {
  seq += 1;
  return path.join(tmpDir, `ec20-record-${seq}-${suffix}.db`);
}

function withDb<T>(file: string, fn: (db: ReturnType<typeof openDb>) => T): T {
  const db = openDb(file);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function columns(file: string, table: string): ColumnInfo[] {
  return withDb(file, (db) => db.prepare(`PRAGMA table_info(${table})`).all() as ColumnInfo[]);
}

function recordColumn(file: string, table: string): ColumnInfo {
  const col = columns(file, table).find((c) => c.name === 'record_enabled');
  if (!col) throw new Error(`${table} 缺列 record_enabled`);
  return col;
}

describe('旧库：ec20_devices 幂等补 record_enabled', () => {
  const file = freshFile('legacy');

  it('前置夹具：旧表不含 record_enabled', () => {
    withDb(file, (db) => {
      db.exec('CREATE TABLE IF NOT EXISTS calls (id INTEGER PRIMARY KEY, time TEXT)');
      db.exec(LEGACY_DEVICES_DDL);
      db.prepare(
        `INSERT INTO ec20_devices
           (imei, display_name, phone_number, iccid, firmware, last_at_port,
            last_seen_ms, created_ms, updated_ms, enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        '861234567890123',
        '办公室 EC20',
        '13800138000',
        '89860012345678901234',
        'EC20CEFAGR08A03M4G',
        'COM17',
        123,
        1,
        2,
        0,
      );
    });
    expect(columns(file, 'ec20_devices').map((c) => c.name)).not.toContain('record_enabled');
  });

  it('ensureEc20Schema 补列：INTEGER NOT NULL DEFAULT 1，存量行原样保留', () => {
    withDb(file, (db) => {
      ensureEc20Schema(db);
    });

    const col = recordColumn(file, 'ec20_devices');
    expect(col.type).toBe('INTEGER');
    expect(col.notnull).toBe(1);
    expect(col.dflt_value).toBe('1');

    withDb(file, (db) => {
      const row = db
        .prepare('SELECT rowid AS _rowid, * FROM ec20_devices WHERE imei = ?')
        .get('861234567890123') as Record<string, unknown>;
      expect(row.record_enabled).toBe(1); // 存量行 = 默认开启
      expect(row.enabled).toBe(0); // 连接开关不被改写
      expect(row.display_name).toBe('办公室 EC20');
      expect(row.phone_number).toBe('13800138000');
      expect(row.iccid).toBe('89860012345678901234');
      expect(row.last_seen_ms).toBe(123);
      expect(row._rowid).toBe(1); // 未重建表
    });
  });

  it('重跑 ensureEc20Schema 幂等：不重复列、sqlite_master 不变', () => {
    const snapshot = withDb(file, (db) =>
      JSON.stringify(
        db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all(),
      ),
    );
    withDb(file, (db) => {
      expect(() => ensureEc20Schema(db)).not.toThrow();
    });
    expect(columns(file, 'ec20_devices').filter((c) => c.name === 'record_enabled')).toHaveLength(1);
    const after = withDb(file, (db) =>
      JSON.stringify(
        db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all(),
      ),
    );
    expect(after).toBe(snapshot);
  });
});

describe('空库：CREATE 直接带 record_enabled（DEFAULT 1）', () => {
  it('新库建表后列就位', () => {
    const file = freshFile('empty');
    withDb(file, (db) => {
      db.exec('CREATE TABLE IF NOT EXISTS calls (id INTEGER PRIMARY KEY, time TEXT)');
      ensureEc20Schema(db);
    });
    const col = recordColumn(file, 'ec20_devices');
    expect(col.type).toBe('INTEGER');
    expect(col.notnull).toBe(1);
    expect(col.dflt_value).toBe('1');
  });
});