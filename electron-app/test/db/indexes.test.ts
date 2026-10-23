/**
 * 性能索引（任务 C）验收测试：PRD 派单总表任务 C「索引补齐 18 条」。
 *
 * 建库模式沿用 test/db/caseDomain.test.ts：vi.mock('electron') + 真 initDb +
 * better-sqlite3 直连临时库（不手抄 DDL——保证测试库形状=生产库形状）。
 *
 * 覆盖：
 *  A. PERF_INDEXES 18 条在真 initDb 后全部落地（sqlite_master 齐全性）；
 *  B. 每条的索引名/目标表与 schema.ts 常量逐条对表（常量被误改则红）；
 *  C. cases 表重建（PRD D7 例外）后 idx_cases_case_number 不丢失
 *     —— 索引随 DROP TABLE 消失，CASES_M1_INDEXES 必须同时含它；
 *  D. 热点查询的 EXPLAIN QUERY PLAN 不再「USE TEMP B-TREE FOR ORDER BY」
 *     （索引列序 = COMM_QUERY_ORDER 口径，否则 SQLite 仍要临时 B 树排序）；
 *  E. 幂等：initDb 二次执行不抛错、索引数不翻倍。
 *
 * 零网络 / 零设备 / 零真实 electron 主进程。
 */
import { describe, it, expect, beforeAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-perf-indexes-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

const dbFile = path.join(tmpDir, 'android_monitor.db');

// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const dbMod: { initDb: () => void } = await import('../../src/database.js');

import { PERF_INDEXES, CASES_M1_INDEXES } from '../../src/db/schema';
import { applyDomainSchema } from '../../src/db/domainMigration';
import { createLegacyDb } from './legacyFixture';

type SqliteDb = InstanceType<typeof Database>;

function open(file = dbFile): SqliteDb {
  return new Database(file);
}

/** `CREATE INDEX IF NOT EXISTS name ON table(cols)` → { name, table, sql } */
function parseIndexSql(sql: string): { name: string; table: string } {
  const m = /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+(\w+)\s+ON\s+(\w+)/i.exec(sql);
  if (!m) throw new Error('无法解析索引 DDL：' + sql);
  return { name: m[1], table: m[2] };
}

function indexNames(db: SqliteDb): string[] {
  return (
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_%'")
      .all() as Array<{ name: string }>
  ).map((r) => r.name);
}

/** EXPLAIN QUERY PLAN 的 detail 文本拼接（小写，便于断言） */
function planOf(db: SqliteDb, sql: string, ...params: unknown[]): string {
  return (db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params) as Array<{ detail: string }>)
    .map((r) => r.detail)
    .join(' | ')
    .toLowerCase();
}

beforeAll(() => {
  dbMod.initDb();
});

describe('A/B. PERF_INDEXES 18 条全部落地且与常量逐条对表', () => {
  it('常量本身是 18 条、名字互不重复（复制粘贴漏改即红）', () => {
    expect(PERF_INDEXES).toHaveLength(18);
    const names = PERF_INDEXES.map((s) => parseIndexSql(s).name);
    expect(new Set(names).size).toBe(18);
  });

  it('每条索引都在库里存在，且挂在 DDL 声明的表上', () => {
    const db = open();
    try {
      const present = new Set(indexNames(db));
      for (const sql of PERF_INDEXES) {
        const { name, table } = parseIndexSql(sql);
        expect(present, `${name} 缺失`).toContain(name);
        // 目标表名必须与 DDL 一致（防「索引名对、挂错表」这类静默错误）
        const row = db
          .prepare(
            "SELECT tbl_name AS t FROM sqlite_master WHERE type='index' AND name = ?",
          )
          .get(name) as { t: string } | undefined;
        expect(row?.t, `${name} 挂错表`).toBe(table);
      }
    } finally {
      db.close();
    }
  });

  it('读路径热点索引逐个点名（派单验收清单）', () => {
    const db = open();
    try {
      const present = indexNames(db);
      for (const want of [
        'idx_sms_number_time',
        'idx_sms_time',
        'idx_sms_device',
        'idx_calls_number_time',
        'idx_calls_time',
        'idx_mms_number_time',
        'idx_mms_time',
        'idx_court_documents_case_number',
        'idx_court_documents_cn_hash',
        'idx_court_documents_sms',
        'idx_cases_case_number',
        'idx_court_hearings_case_number',
        'idx_court_hearings_time',
        'idx_mms_attachments_mms',
        'idx_cr_time',
        'idx_case_court_court',
        'idx_court_numbers_court',
        'idx_party_membership_party',
      ]) {
        expect(present, `${want} 缺失`).toContain(want);
      }
    } finally {
      db.close();
    }
  });
});

describe('C. cases 表重建后 idx_cases_case_number 不丢失', () => {
  it('CASES_M1_INDEXES 含 idx_cases_case_number（重建恢复清单）', () => {
    const names = CASES_M1_INDEXES.map((s) => parseIndexSql(s).name);
    expect(names).toContain('idx_cases_case_number');
  });

  it('旧形状 cases（含 UNIQUE）经 applyDomainSchema 重建后索引仍在', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-perf-rebuild-'));
    const file = path.join(dir, 'legacy.db');
    const legacy = createLegacyDb(file);
    legacy.close();

    const db = open(file);
    try {
      // 重建前：旧形状没有该索引（否则本条断言无意义）
      expect(indexNames(db)).not.toContain('idx_cases_case_number');
      applyDomainSchema(db);
      const after = indexNames(db);
      expect(after).toContain('idx_cases_case_number');
      // 原有两条也一并恢复，没有被新条目挤掉
      expect(after).toContain('idx_cases_status');
      expect(after).toContain('idx_cases_next_hearing');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('D. 热点查询不再需要临时 B 树排序', () => {
  it('sms / calls / mms 的 time DESC, id DESC 走索引序', () => {
    const db = open();
    try {
      for (const table of ['sms', 'calls', 'mms']) {
        const plan = planOf(db, `SELECT * FROM ${table} ORDER BY time DESC, id DESC LIMIT 20`);
        expect(plan).not.toContain('use temp b-tree for order by');
        expect(plan).toContain(`idx_${table}_time`);
      }
    } finally {
      db.close();
    }
  });

  it('按号码取最近 N 条走 (number, time, id) 复合索引', () => {
    const db = open();
    try {
      const plan = planOf(
        db,
        'SELECT * FROM sms WHERE number = ? ORDER BY time DESC, id DESC LIMIT 20',
        '10086',
      );
      expect(plan).not.toContain('use temp b-tree for order by');
      expect(plan).toContain('idx_sms_number_time');
    } finally {
      db.close();
    }
  });

  it('按号码取最近录音走 idx_cr_time', () => {
    const db = open();
    try {
      const plan = planOf(
        db,
        'SELECT * FROM call_recordings ORDER BY call_start_ms DESC, id DESC LIMIT 20',
      );
      expect(plan).not.toContain('use temp b-tree for order by');
      expect(plan).toContain('idx_cr_time');
    } finally {
      db.close();
    }
  });
});

describe('E. 幂等：initDb 二次执行安全', () => {
  it('重复 initDb 不抛错，索引数量不变', () => {
    const before = (() => {
      const db = open();
      try {
        return indexNames(db).length;
      } finally {
        db.close();
      }
    })();
    expect(() => dbMod.initDb()).not.toThrow();
    const db = open();
    try {
      expect(indexNames(db)).toHaveLength(before);
    } finally {
      db.close();
    }
  });
});
