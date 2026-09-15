/**
 * T5a schema 集成测试（临时真实库，模式照搬 deviceRepository.test.ts）：
 *  - vi.mock('electron') userData → 本次专属临时目录；
 *  - setTestDbPath 让 connection.ts 与 initDb() 落同一个临时文件；
 *  - 动态 import database.js（其顶层 import electron，必须在 mock 注册后引入）。
 * 全程不经过任何 add* 写入函数，直接 prepare/run 验证列与部分唯一索引行为。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-identity-schema-test-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

import { setTestDbPath, openDb } from '../../src/db/connection.js';

// @ts-expect-error TS7016 database.js 无类型声明
const dbMod: { initDb: () => void } = await import('../../src/database.js');

setTestDbPath(path.join(tmpDir, 'android_monitor.db'));

beforeAll(() => {
  dbMod.initDb();
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const BUSINESS_TABLES = ['calls', 'sms', 'mms'] as const;
type BusinessTable = (typeof BUSINESS_TABLES)[number];

const PHYS_INDEX: Record<BusinessTable, string> = {
  calls: 'idx_calls_phys_dedup',
  sms: 'idx_sms_phys_dedup',
  mms: 'idx_mms_phys_dedup',
};
const OLD_INDEX: Record<BusinessTable, string> = {
  calls: 'idx_calls_android_id',
  sms: 'idx_sms_android_id',
  mms: 'idx_mms_android_id',
};

function tableColumns(table: string): string[] {
  const db = openDb();
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return rows.map((r) => r.name);
  } finally {
    db.close();
  }
}

/** 直接插业务表（不经过任何 add* 函数）；android_id/physical 可空，epoch 缺省给默认 0 */
function insertRow(
  table: BusinessTable,
  v: { time?: string; deviceId?: string | null; androidId?: string | null; physical?: string | null; epoch?: number },
): void {
  const db = openDb();
  try {
    db.prepare(
      `INSERT INTO ${table} (time, device_id, android_id, physical_device_id, identity_epoch)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(
      v.time ?? '2026-09-15 10:00:00',
      v.deviceId ?? null,
      v.androidId ?? null,
      v.physical ?? null,
      v.epoch ?? 0,
    );
  } finally {
    db.close();
  }
}

beforeEach(() => {
  const db = openDb();
  try {
    db.exec('DELETE FROM calls; DELETE FROM sms; DELETE FROM mms;');
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// 幂等与列
// ---------------------------------------------------------------------------

describe('initDb T5a 幂等', () => {
  it('再执行两次不报错', () => {
    expect(() => dbMod.initDb()).not.toThrow();
    expect(() => dbMod.initDb()).not.toThrow();
  });
});

describe('T5a 新增列', () => {
  for (const t of BUSINESS_TABLES) {
    it(`${t} 含 physical_device_id + identity_epoch（默认 0）`, () => {
      const cols = tableColumns(t);
      expect(cols).toContain('physical_device_id');
      expect(cols).toContain('identity_epoch');
    });
  }

  it('identity_epoch 缺省插入落 0（NOT NULL DEFAULT 0）', () => {
    const db = openDb();
    try {
      db.prepare("INSERT INTO calls (time, physical_device_id, android_id) VALUES ('t', ?, ?)").run(
        'android:R5CN90784DH',
        '1',
      );
      const row = db.prepare('SELECT identity_epoch AS e FROM calls LIMIT 1').get() as { e: number };
      expect(row.e).toBe(0);
    } finally {
      db.close();
    }
  });

  it('call_recordings 只加 physical_device_id，刻意没有 identity_epoch', () => {
    const cols = tableColumns('call_recordings');
    expect(cols).toContain('physical_device_id');
    expect(cols).not.toContain('identity_epoch');
  });

  it('call_recordings.physical_device_id 可写（经 ensureCallRecordingSchema 的 ALTER 落地）', () => {
    const db = openDb();
    try {
      db.prepare(
        `INSERT INTO call_recordings (device_serial, call_start_ms, status, physical_device_id)
         VALUES ('s1', 1, 'capturing', ?)`,
      ).run('android:R5CN90784DH');
      const row = db
        .prepare('SELECT physical_device_id AS p FROM call_recordings WHERE device_serial = ?')
        .get('s1') as { p: string };
      expect(row.p).toBe('android:R5CN90784DH');
      db.prepare('DELETE FROM call_recordings').run();
    } finally {
      db.close();
    }
  });

  it('sms_forward_rules 含 canonical_id', () => {
    expect(tableColumns('sms_forward_rules')).toContain('canonical_id');
  });
});

// ---------------------------------------------------------------------------
// 部分唯一索引结构
// ---------------------------------------------------------------------------

describe('部分唯一索引结构', () => {
  for (const t of BUSINESS_TABLES) {
    const idxName = PHYS_INDEX[t];
    it(`${idxName}：unique + partial + 列序 (physical_device_id, identity_epoch, android_id) + WHERE 子句`, () => {
      const db = openDb();
      try {
        const list = db.prepare(`PRAGMA index_list(${t})`).all() as Array<{
          name: string;
          unique: number;
          partial: number;
        }>;
        const meta = list.find((x) => x.name === idxName);
        expect(meta).toBeDefined();
        expect(meta!.unique).toBe(1);
        expect(meta!.partial).toBe(1); // SQLite ≥3.8 partial 索引标记

        const info = db.prepare(`PRAGMA index_info(${idxName})`).all() as Array<{ name: string }>;
        expect(info.map((c) => c.name)).toEqual([
          'physical_device_id',
          'identity_epoch',
          'android_id',
        ]);

        const sqlRow = db
          .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name = ?")
          .get(idxName) as { sql: string };
        expect(sqlRow.sql).toMatch(/WHERE android_id IS NOT NULL/i);
        expect(sqlRow.sql).toMatch(/physical_device_id IS NOT NULL/i);
      } finally {
        db.close();
      }
    });

    it(`旧索引 ${OLD_INDEX[t]} 仍在、unique，且已收窄为只管 legacy 行的部分索引（T5b1 决策 E）`, () => {
      const db = openDb();
      try {
        const list = db.prepare(`PRAGMA index_list(${t})`).all() as Array<{
          name: string;
          unique: number;
          partial: number;
        }>;
        const meta = list.find((x) => x.name === OLD_INDEX[t]);
        expect(meta).toBeDefined();
        expect(meta!.unique).toBe(1);
        expect(meta!.partial).toBe(1);

        // 列序仍是 (android_id, device_id)，保护面只收窄不改键
        const info = db.prepare(`PRAGMA index_info(${OLD_INDEX[t]})`).all() as Array<{ name: string }>;
        expect(info.map((c) => c.name)).toEqual(['android_id', 'device_id']);

        const sqlRow = db
          .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name = ?")
          .get(OLD_INDEX[t]) as { sql: string };
        expect(sqlRow.sql).toMatch(/WHERE android_id IS NOT NULL/i);
        expect(sqlRow.sql).toMatch(/physical_device_id IS NULL/i);
      } finally {
        db.close();
      }
    });
  }
});

// ---------------------------------------------------------------------------
// 索引行为（直接 prepare/run）
// ---------------------------------------------------------------------------

describe('部分唯一索引行为', () => {
  const CANON_A = 'android:R5CN90784DH';
  const CANON_B = 'android:SMISOL12345';

  for (const t of BUSINESS_TABLES) {
    describe(t, () => {
      it('同 (physical_device_id, epoch, android_id) 插两次：第二次撞唯一约束', () => {
        insertRow(t, { physical: CANON_A, epoch: 0, androidId: '100' });
        expect(() => insertRow(t, { physical: CANON_A, epoch: 0, androidId: '100' })).toThrow(
          /UNIQUE/i,
        );
      });

      it('不同 physical_device_id 同 android_id 允许（两台机各自 _id 空间）', () => {
        insertRow(t, { physical: CANON_A, epoch: 0, androidId: '200' });
        expect(() => insertRow(t, { physical: CANON_B, epoch: 0, androidId: '200' })).not.toThrow();
      });

      it('同 physical 同 android_id，epoch 0 vs 1 允许（恢复出厂 _id 重用）', () => {
        insertRow(t, { physical: CANON_A, epoch: 0, androidId: '300' });
        expect(() => insertRow(t, { physical: CANON_A, epoch: 1, androidId: '300' })).not.toThrow();
      });

      it('physical_device_id NULL 的多行同 android_id 允许（老数据/未归一不被新索引拦截）', () => {
        expect(() => insertRow(t, { physical: null, androidId: '400', deviceId: 'devX' })).not.toThrow();
        expect(() => insertRow(t, { physical: null, androidId: '400', deviceId: 'devY' })).not.toThrow();
        expect(() => insertRow(t, { physical: null, androidId: '400', deviceId: 'devZ' })).not.toThrow();
      });

      it('android_id NULL 的多行允许（取不到 _id 的行不进索引）', () => {
        expect(() => insertRow(t, { physical: CANON_A, epoch: 0, androidId: null })).not.toThrow();
        expect(() => insertRow(t, { physical: CANON_A, epoch: 0, androidId: null })).not.toThrow();
      });
    });
  }

  it('旧索引只管 legacy 行：physical NULL 时同 android_id 不同 device_id 仍允许', () => {
    expect(() => insertRow('calls', { physical: null, androidId: '500', deviceId: 'R5CN90784DH' })).not.toThrow();
    expect(() => insertRow('calls', { physical: null, androidId: '500', deviceId: '192.168.100.175:43013' })).not.toThrow();
  });

  it('旧索引仍约束 legacy 行：physical NULL 时同 (android_id, device_id) 裸写两次仍冲突', () => {
    insertRow('sms', { physical: null, androidId: '501', deviceId: 'same-dev' });
    expect(() => insertRow('sms', { physical: null, androidId: '501', deviceId: 'same-dev' })).toThrow(
      /UNIQUE/i,
    );
  });

  it('旧索引不拦截 canonical 行：physical 非 NULL 时同 (android_id, device_id) 也允许（epoch 隔离由 phys_dedup 管）', () => {
    const CANON_A = 'android:R5CN90784DH';
    expect(() => insertRow('mms', { physical: CANON_A, epoch: 0, androidId: '502', deviceId: 'same-dev' })).not.toThrow();
    expect(() => insertRow('mms', { physical: CANON_A, epoch: 1, androidId: '502', deviceId: 'same-dev' })).not.toThrow();
  });

  it('旧索引不约束 physical NULL 但 android_id NULL 的行（部分索引两者皆不收）', () => {
    expect(() => insertRow('calls', { physical: null, androidId: null, deviceId: 'd1' })).not.toThrow();
    expect(() => insertRow('calls', { physical: null, androidId: null, deviceId: 'd1' })).not.toThrow();
  });
});
