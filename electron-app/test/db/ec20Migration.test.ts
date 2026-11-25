/**
 * EC20 P1-D1 空库迁移验收（任务书 §2「TDD 验收（先红）」第一条）：
 *  - 空库 initDb 后在 calls 上的三列、ec20_devices / ec20_sms_outbox 全列就位；
 *  - 两次 initDb：不抛错、sqlite_master 完全不变（幂等，无 marker 表）。
 *
 * 建库模式 = test/db/indexes.test.ts：vi.mock('electron') + 真 initDb + 临时库。
 * 本文件**不 import** src/ec20/schema（迁移必须经 initDb 接线生效；
 * 只 import database.js 时该用例在实现前就是真红断言，而不是模块缺失）。
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-ec20-migration-'));
vi.mock('electron', () => ({ app: { getPath: () => tmpDir } }));

const dbFile = path.join(tmpDir, 'android_monitor.db');

type SqliteDb = InstanceType<typeof Database>;

interface ColumnInfo {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

function open(): SqliteDb {
  return new Database(dbFile);
}

function columnsOf(db: SqliteDb, table: string): ColumnInfo[] {
  return db.prepare(`PRAGMA table_info(${table})`).all() as ColumnInfo[];
}

function columnNames(db: SqliteDb, table: string): string[] {
  return columnsOf(db, table).map((c) => c.name);
}

function column(db: SqliteDb, table: string, name: string): ColumnInfo {
  const row = columnsOf(db, table).find((c) => c.name === name);
  if (!row) throw new Error(`${table} 缺列 ${name}`);
  return row;
}

function tableNames(db: SqliteDb): string[] {
  return (
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{
      name: string;
    }>
  ).map((r) => r.name);
}

function schemaSnapshot(db: SqliteDb): string {
  return JSON.stringify(
    db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all(),
  );
}

// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const dbMod: { initDb: () => void } = await import('../../src/database.js');

let snapshotAfterFirstRun = '';

beforeAll(() => {
  dbMod.initDb();
  const db = open();
  try {
    snapshotAfterFirstRun = schemaSnapshot(db);
  } finally {
    db.close();
  }
});

describe('空库：新表/新列就位', () => {
  it('ec20_devices 表存在且列与任务书逐列一致（顺序/类型/约束）', () => {
    const db = open();
    try {
      expect(columnNames(db, 'ec20_devices')).toEqual([
        'imei',
        'display_name',
        'phone_number',
        'iccid',
        'firmware',
        'last_at_port',
        'last_seen_ms',
        'created_ms',
        'updated_ms',
        'enabled',
        'record_enabled',
      ]);

      const imei = column(db, 'ec20_devices', 'imei');
      expect(imei.type).toBe('TEXT');
      expect(imei.pk).toBe(1); // TEXT PRIMARY KEY：SQLite PRAGMA notnull 报 0，只能靠 pk 判主键

      const display = column(db, 'ec20_devices', 'display_name');
      expect(display.type).toBe('TEXT');
      expect(display.notnull).toBe(1);

      for (const nullable of ['phone_number', 'iccid', 'firmware', 'last_at_port']) {
        const c = column(db, 'ec20_devices', nullable);
        expect(c.type, nullable).toBe('TEXT');
        expect(c.notnull, nullable).toBe(0);
        expect(c.dflt_value, nullable).toBeNull();
      }

      const lastSeen = column(db, 'ec20_devices', 'last_seen_ms');
      expect(lastSeen.type).toBe('INTEGER');
      expect(lastSeen.notnull).toBe(1);
      expect(lastSeen.dflt_value).toBe('0');

      for (const required of ['created_ms', 'updated_ms']) {
        const c = column(db, 'ec20_devices', required);
        expect(c.type, required).toBe('INTEGER');
        expect(c.notnull, required).toBe(1);
        expect(c.dflt_value, required).toBeNull();
      }

      const enabled = column(db, 'ec20_devices', 'enabled');
      expect(enabled.type).toBe('INTEGER');
      expect(enabled.notnull).toBe(1);
      expect(enabled.dflt_value).toBe('1');

      // 2026-11-25：每设备录音开关（默认开启；连接开关独立）。
      const recordEnabled = column(db, 'ec20_devices', 'record_enabled');
      expect(recordEnabled.type).toBe('INTEGER');
      expect(recordEnabled.notnull).toBe(1);
      expect(recordEnabled.dflt_value).toBe('1');
    } finally {
      db.close();
    }
  });

  it('ec20_sms_outbox 表存在且列与任务书逐列一致（顺序/类型/约束）', () => {
    const db = open();
    try {
      expect(columnNames(db, 'ec20_sms_outbox')).toEqual([
        'outbox_id',
        'device_id',
        'destination',
        'body',
        'encoding',
        'parts',
        'status',
        'attempts',
        'error',
        'sms_id',
        'mr',
        'boot_epoch',
        'created_ms',
        'updated_ms',
        'submitted_ms',
        'delivered_ms',
      ]);

      const outboxId = column(db, 'ec20_sms_outbox', 'outbox_id');
      expect(outboxId.type).toBe('TEXT');
      expect(outboxId.pk).toBe(1); // TEXT PRIMARY KEY：PRAGMA notnull 报 0

      for (const required of ['device_id', 'destination', 'body', 'encoding', 'status']) {
        const c = column(db, 'ec20_sms_outbox', required);
        expect(c.type, required).toBe('TEXT');
        expect(c.notnull, required).toBe(1);
      }

      const parts = column(db, 'ec20_sms_outbox', 'parts');
      expect(parts.type).toBe('INTEGER');
      expect(parts.notnull).toBe(1);
      expect(parts.dflt_value).toBe('1');

      const attempts = column(db, 'ec20_sms_outbox', 'attempts');
      expect(attempts.type).toBe('INTEGER');
      expect(attempts.notnull).toBe(1);
      expect(attempts.dflt_value).toBe('0');

      for (const nullable of ['error', 'sms_id', 'mr', 'boot_epoch', 'submitted_ms', 'delivered_ms']) {
        const c = column(db, 'ec20_sms_outbox', nullable);
        expect(c.notnull, nullable).toBe(0);
        expect(c.dflt_value, nullable).toBeNull();
      }

      for (const required of ['created_ms', 'updated_ms']) {
        const c = column(db, 'ec20_sms_outbox', required);
        expect(c.type, required).toBe('INTEGER');
        expect(c.notnull, required).toBe(1);
      }
    } finally {
      db.close();
    }
  });

  it('calls 追加 call_status / call_end_ms / joined_mid_call，旧列原样保留', () => {
    const db = open();
    try {
      const names = columnNames(db, 'calls');
      for (const old of ['id', 'time', 'direction', 'number', 'duration', 'device_id', 'recording_file']) {
        expect(names, `旧列 ${old}`).toContain(old);
      }

      const callStatus = column(db, 'calls', 'call_status');
      expect(callStatus.type).toBe('TEXT');
      expect(callStatus.notnull).toBe(0);
      expect(callStatus.dflt_value).toBeNull();

      const callEnd = column(db, 'calls', 'call_end_ms');
      expect(callEnd.type).toBe('INTEGER');
      expect(callEnd.notnull).toBe(0);
      expect(callEnd.dflt_value).toBeNull();

      const joined = column(db, 'calls', 'joined_mid_call');
      expect(joined.type).toBe('INTEGER');
      expect(joined.notnull).toBe(1);
      expect(joined.dflt_value).toBe('0');
    } finally {
      db.close();
    }
  });

  it('不新增 marker 表（EC20 迁移靠 DDL 自身幂等检测）', () => {
    const db = open();
    try {
      const markers = tableNames(db).filter((n) => /marker|migration/i.test(n));
      expect(markers).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe('幂等：第二次 initDb 零变化', () => {
  it('第二次 initDb 不抛错，sqlite_master（表/索引 DDL）逐字节不变', () => {
    dbMod.initDb(); // 第二次
    const db = open();
    try {
      expect(schemaSnapshot(db)).toBe(snapshotAfterFirstRun);
    } finally {
      db.close();
    }
  });

  it('二次迁移后新表列集合无重复列（ALTER 未重复落列）', () => {
    const db = open();
    try {
      for (const table of ['ec20_devices', 'ec20_sms_outbox']) {
        const names = columnNames(db, table);
        expect(new Set(names).size, table).toBe(names.length);
      }
      const callCols = columnNames(db, 'calls');
      expect(callCols.filter((n) => n === 'call_status')).toHaveLength(1);
      expect(callCols.filter((n) => n === 'call_end_ms')).toHaveLength(1);
      expect(callCols.filter((n) => n === 'joined_mid_call')).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});