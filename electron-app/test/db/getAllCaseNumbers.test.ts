/**
 * T14 getAllCaseNumbers 改源测试（架构审计卡 T14，切片①前置）。
 *
 * 模式照搬 deviceLabels.test.ts：vi.mock('electron') + 动态 import database.js，
 * 断言全部走真实 SQL（临时库、initDb 真实建表含 T18 cases 重建），
 * 不依赖 electron 运行时/网络/设备。每个用例自带 fixture（afterEach 清表）。
 *
 * 覆盖：
 *  ① 主路径：cases 非空案号 ∪ 未归案文书（case_id IS NULL）原始案号 →
 *     归一/去重/排序/limit 的精确形状（表驱动）；
 *  ② 验收「下拉含全部旧值」= 归一等价类超集断言（fixture 库钉死）；
 *  ③ fallback 路径：未迁移存量用户（cases 表空 / 无可用案号）走旧 DISTINCT 查询；
 *  ④ 结构性异常回退：cases 表缺失时不抛错、按旧查询出结果；
 *  ⑤ migrateDocumentsToCases（migrateNow）幂等：连跑两遍候选列表不变且为超集。
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-caseno-t14-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

const dbFile = path.join(tmpDir, 'android_monitor.db');

// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const dbMod: { initDb: () => void; getAllCaseNumbers: (limit?: number) => string[] } = await import('../../src/database.js');

import { normalizeCaseNumber, migrateDocumentsToCases } from '../../src/db/caseService';
import { CREATE_CASES_M1_TABLE } from '../../src/db/schema';

type SqliteDb = InstanceType<typeof Database>;

function open(): SqliteDb {
  return new Database(dbFile);
}

/** 旧实现的原样查询（fallback 基准 = 「全部旧值」的定义源） */
function legacyValues(db: SqliteDb): string[] {
  return (
    db
      .prepare(
        "SELECT DISTINCT case_number FROM court_documents WHERE case_number IS NOT NULL AND case_number != '' ORDER BY case_number",
      )
      .all() as { case_number: string }[]
  ).map((r) => r.case_number);
}

function wipe(db: SqliteDb): void {
  db.exec('DELETE FROM cases; DELETE FROM court_documents;');
}

function seedCase(db: SqliteDb, caseNumber: string | null): number {
  const info = db.prepare('INSERT INTO cases (case_number) VALUES (?)').run(caseNumber);
  return Number(info.lastInsertRowid);
}

function seedDoc(db: SqliteDb, caseNumber: string | null, caseId: number | null = null): void {
  db.prepare("INSERT INTO court_documents (document_name, case_number, case_id) VALUES ('文书.pdf', ?, ?)").run(
    caseNumber,
    caseId,
  );
}

/* ---- 主路径 fixture（每个用例开头调用，afterEach 清表） ---- */
const A = '（2026）云0111民初2841号';
const B = '（2025）京0105民初12345号';
const C_FULL = '（2024）沪0111执保88号';
const C_HALF = '(2024)沪0111执保88号'; // 与 C_FULL 同一归一等价类
const D_PAD = ' （2023）粤0605民终999号 ';
const E_STD = '（2022）津0101民初77号';
const E_LONG = `送达：${E_STD} 文书已上线`; // 可从长串抽取标准案号子串 → 归一
const MAIN_EXPECT = [A, B, C_FULL, D_PAD.trim(), E_STD].sort();

function seedMainFixture(): void {
  const db = open();
  try {
    wipe(db);
    const idA = seedCase(db, A);
    seedCase(db, B);
    seedDoc(db, A, idA); // 已归案：值经 cases 侧进入候选
    seedDoc(db, B, idA); // 已归案（case_id 非空即不入 raw 支路）
    seedDoc(db, C_HALF, null); // 未归案：半角变体
    seedDoc(db, D_PAD, null); // 未归案：首尾空白
    seedDoc(db, E_LONG, null); // 未归案：可抽取长串
    seedDoc(db, A, null); // 与 cases 重复的未归案 raw（跨源去重）
    seedDoc(db, null, null); // NULL 不入候选
    seedDoc(db, '', null); // 空串不入候选
  } finally {
    db.close();
  }
}

beforeAll(() => {
  dbMod.initDb();
  // initDb 后 cases 已是 T18 新形状（case_number 可空、无 UNIQUE）——本文件 fixture 依赖它
  const db = open();
  try {
    const ddl = (
      db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='cases'").get() as { sql: string }
    ).sql;
    expect(/UNIQUE/i.test(ddl)).toBe(false);
  } finally {
    db.close();
  }
});

afterEach(() => {
  const db = open();
  try {
    wipe(db);
  } finally {
    db.close();
  }
});

describe('T14 主路径（cases ∪ 未归案文书 raw）', () => {
  it('候选 = 归一后的并集，去重且排序确定', () => {
    seedMainFixture();
    const got = dbMod.getAllCaseNumbers();
    expect(got).toEqual(MAIN_EXPECT);
    // 确定性：重复调用逐位一致，且已是升序
    expect(dbMod.getAllCaseNumbers()).toEqual(got);
    expect(got).toEqual([...got].sort());
  });

  it('全/半角变体归一后合并为一个规范串（预期行为，不算丢值）', () => {
    seedMainFixture();
    const got = dbMod.getAllCaseNumbers();
    expect(got.filter((v) => v.includes('沪0111执保88'))).toEqual([C_FULL]);
    expect(got).not.toContain(C_HALF);
  });

  it('旧查询每个值归一后必在新列表（验收「下拉含全部旧值」超集口径）', () => {
    // 字面「全部旧值」的两个声明例外（评审 2026-09-17 裁决，非本卡回归）：
    //  a) 纯空白案号串：旧查询 != '' 放行，归一后为空串被 if (canon) 丢弃；
    //  b) 抽取截断族：「（2024）沪0111民初1号之二」归一后与「（2024）沪0111民初1号」
    //     同串（X号之Y 后缀被抽取正则丢弃）——与建案/文书写入全仓共用同一
    //     normalizeCaseNumber 口径，库内本就按此合并，下拉方向一致。
    seedMainFixture();
    const db = open();
    let oldVals: string[];
    try {
      oldVals = legacyValues(db);
    } finally {
      db.close();
    }
    const got = new Set(dbMod.getAllCaseNumbers());
    for (const v of oldVals) {
      expect(got.has(normalizeCaseNumber(v)), `旧值 ${JSON.stringify(v)} 归一后丢失`).toBe(true);
    }
  });

  it('limit 在归一/去重/排序后生效', () => {
    seedMainFixture();
    const full = dbMod.getAllCaseNumbers();
    expect(full.length).toBeGreaterThanOrEqual(5);
    expect(dbMod.getAllCaseNumbers(2)).toEqual(full.slice(0, 2));
    expect(dbMod.getAllCaseNumbers(0)).toEqual([]);
  });
});

describe('T14 fallback（未迁移存量用户：cases 无可用案号 → 旧 DISTINCT）', () => {
  it('cases 表为空：文书 raw（含变体）全部进候选，超集成立', () => {
    const db = open();
    try {
      wipe(db);
      seedDoc(db, '(2026)云0111民初2841号', null);
      seedDoc(db, '（2026）云0111民初2841号', null);
      seedDoc(db, '（2021）川0100民初5号', null);
      const oldVals = legacyValues(db);
      const got = dbMod.getAllCaseNumbers();
      expect(got).toEqual(['（2021）川0100民初5号', '（2026）云0111民初2841号']);
      for (const v of oldVals) {
        expect(got).toContain(normalizeCaseNumber(v));
      }
    } finally {
      db.close();
    }
  });

  it('cases 表有行但案号全为 NULL/空串：同样走 fallback，不返回空列表', () => {
    const db = open();
    try {
      wipe(db);
      seedCase(db, null); // T18 后允许零案号案件
      seedCase(db, '');
      seedDoc(db, '（2020）京0101刑初9号', null);
      expect(dbMod.getAllCaseNumbers()).toEqual(['（2020）京0101刑初9号']);
    } finally {
      db.close();
    }
  });

  it('完全空库：返回空数组（两条路径均不抛错）', () => {
    const db = open();
    try {
      wipe(db);
    } finally {
      db.close();
    }
    expect(dbMod.getAllCaseNumbers()).toEqual([]);
  });
});

/* 本用例破坏表结构，放在最后一个 describe（vitest 同文件内顺序执行） */
describe('T14 结构性异常回退', () => {
  it('cases 表缺失（半迁移损坏库）：不抛错，按旧查询出归一候选', () => {
    const db = open();
    try {
      wipe(db);
      seedDoc(db, '(2019)粤0304民初1号', null);
      db.exec('DROP TABLE cases');
      try {
        expect(dbMod.getAllCaseNumbers()).toEqual(['（2019）粤0304民初1号']);
      } finally {
        db.exec(CREATE_CASES_M1_TABLE);
        db.exec('ALTER TABLE cases_m1 RENAME TO cases'); // 还原 T18 形状
      }
    } finally {
      db.close();
    }
  });
});

describe('T14 × migrateDocumentsToCases 幂等（卡验收：migrateNow 幂等验证）', () => {
  it('存量脏库：迁移连跑两遍，候选列表逐位不变且含全部旧值', () => {
    const db = open();
    try {
      wipe(db); // cases 空 ⇒ 迁移前 getAllCaseNumbers 走 fallback（未迁移用户视角）
      seedDoc(db, '(2026)云0111民初2841号', null);
      seedDoc(db, '（2026） 云0111民初2841号', null); // 等价类变体 2（内部空格）
      seedDoc(db, '（2025）京0105民初12345号', null);
      const preOld = legacyValues(db);
      const preList = dbMod.getAllCaseNumbers();
      expect(preList).toEqual(['（2025）京0105民初12345号', '（2026）云0111民初2841号']);

      const r1 = migrateDocumentsToCases(dbFile);
      const postList = dbMod.getAllCaseNumbers(); // 迁移后 cases 非空 ⇒ 主路径
      expect(r1.casesCreated).toBeGreaterThan(0);
      for (const v of preOld) {
        expect(postList).toContain(normalizeCaseNumber(v));
      }

      const r2 = migrateDocumentsToCases(dbFile);
      const postList2 = dbMod.getAllCaseNumbers();
      expect(r2.casesCreated).toBe(0);
      expect(postList2).toEqual(postList); // 幂等：候选逐位不变
    } finally {
      db.close();
    }
  });
});
