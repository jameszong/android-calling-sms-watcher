/**
 * 卡⑦-2 法院库种子测试（任务书 ⑥⑦ §4 裁决 G/H）。
 *
 * 覆盖：
 *  (a) 全量种子 → court 行数 = COURT_SEED_DATA.length（=3710，生成期报告总数）；
 *  (b) 二跑幂等 → count 不变、name 无重复；
 *  (c) 同名手工行（created_source='manual' 自定义 level）→ 再跑种子原样保留不覆盖；
 *  (d) standard_code 非空值无重复（部分唯一索引 idx_court_standard_code 成立）；
 *  (e) 5 个已知行 (name, standard_code, level) 三元组精确断言（含 1 个 level=null）。
 * 零 electron / 零网络 / 零真实库：全部临时库，建库模式照抄 domainMigration.test.ts
 * （旧形状建库 → applyDomainSchema）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { applyDomainSchema, seedCourtsFromData } from '../../src/db/domainMigration';
import { COURT_SEED_DATA } from '../../src/db/courtSeedData';
import { createLegacyDb } from './legacyFixture';

let tmpDir: string;
let dbFile: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-court-seed-'));
  dbFile = path.join(tmpDir, 'android_monitor.db');
});
afterEach(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* Windows 下偶发句柄未放，忽略 */
  }
});

/** 生产链模拟：旧形状建库 → initDb 的 applyDomainSchema（尾部含种子）。 */
function upgradedDb(): Database {
  const db = createLegacyDb(dbFile);
  db.close();
  const db2 = new Database(dbFile);
  applyDomainSchema(db2);
  return db2;
}

function countCourt(db: Database): number {
  return (db.prepare('SELECT COUNT(*) AS c FROM court').get() as { c: number }).c;
}

describe('⑦-2 法院库种子 seedCourtsFromData', () => {
  it('(a) 全量种子：court 行数 = COURT_SEED_DATA.length = 3710，全部 court_seed 来源', () => {
    expect(COURT_SEED_DATA.length).toBe(3710);
    const db = upgradedDb();
    expect(countCourt(db)).toBe(COURT_SEED_DATA.length);
    const notSeed = (
      db
        .prepare("SELECT COUNT(*) AS c FROM court WHERE created_source <> 'court_seed'")
        .get() as { c: number }
    ).c;
    expect(notSeed).toBe(0);
    db.close();
  });

  it('(b) 二跑幂等：count 不变、无重名', () => {
    const db = upgradedDb();
    const before = countCourt(db);
    const second = seedCourtsFromData(db);
    expect(second.inserted).toBe(0);
    expect(second.nameConflict).toBe(COURT_SEED_DATA.length);
    expect(countCourt(db)).toBe(before);
    const dupNames = (
      db
        .prepare(
          'SELECT COUNT(*) AS c FROM (SELECT name FROM court GROUP BY name HAVING COUNT(*) > 1)',
        )
        .get() as { c: number }
    ).c;
    expect(dupNames).toBe(0);
    db.close();
  });

  it('(c) 同名手工行原样保留（种子不覆盖 level/created_source）', () => {
    const db = upgradedDb();
    // 模拟「种子事件前就已存在的手工行」：把某同名行改造成手工态
    const target = COURT_SEED_DATA[0][0]; // 首行（北京市高级人民法院）
    db.prepare(
      "UPDATE court SET created_source = 'manual', level = '自定义层级' WHERE name = ?",
    ).run(target);
    const before = countCourt(db);
    const res = seedCourtsFromData(db);
    expect(res.inserted).toBe(0);
    const row = db
      .prepare('SELECT level, created_source FROM court WHERE name = ?')
      .get(target) as { level: string; created_source: string };
    expect(row.level).toBe('自定义层级');
    expect(row.created_source).toBe('manual');
    expect(countCourt(db)).toBe(before);
    db.close();
  });

  it('(d) standard_code 非空值无重复（部分唯一索引成立）', () => {
    const db = upgradedDb();
    const dupCodes = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM (
             SELECT standard_code FROM court WHERE standard_code IS NOT NULL
             GROUP BY standard_code HAVING COUNT(*) > 1
           )`,
        )
        .get() as { c: number }
    ).c;
    expect(dupCodes).toBe(0);
    // 生成期口径钉桩：非空代字 3590（3608 填充 − 10 个重复代字首见保留置 null
    // − 8 行代字=机构全名按 D3 清洗为 null）
    const filled = (
      db
        .prepare('SELECT COUNT(*) AS c FROM court WHERE standard_code IS NOT NULL')
        .get() as { c: number }
    ).c;
    expect(filled).toBe(3590);
    db.close();
  });

  it('(e) 5 个已知行 (name, code, level) 三元组精确断言（含 1 个 level=null）', () => {
    const db = upgradedDb();
    const known: Array<[string, string | null, string | null]> = [
      ['最高人民法院', '最高法', '最高人民法院'],
      ['北京市高级人民法院', '京', '高级人民法院'],
      ['石家庄高新技术产业开发区人民法院', '冀0191', '基层人民法院'],
      ['酒泉仲裁委员会', '酒泉仲裁委', '仲裁机构'],
      ['中国人民解放军军事法院', '军', null], // 名称不含「人民法院」→ level=null
    ];
    for (const [name, code, level] of known) {
      const row = db
        .prepare('SELECT standard_code, level FROM court WHERE name = ?')
        .get(name) as { standard_code: string | null; level: string | null } | undefined;
      expect(row, `court 行缺失：${name}`).toBeDefined();
      expect(row?.standard_code, `${name} 代字`).toBe(code);
      expect(row?.level, `${name} level`).toBe(level);
    }
    // 附加钉桩：重复代字「首见保留」——长春新区人民法院是「吉0191」第二见，代字被置 null
    const changchun = db
      .prepare('SELECT standard_code FROM court WHERE name = ?')
      .get('长春新区人民法院') as { standard_code: string | null };
    expect(changchun.standard_code).toBeNull();
    db.close();
  });

  it('(f) codeConflict 防御分支：异名占码预跳过 + 计数恰 1 + 幂等（D1 防御，F-1 收口轮）', () => {
    const db = upgradedDb();
    // 构造「库内已有异名行占用种子代字」：(c) 式改名模拟——北京高院让出名字但保留代字「京」，
    // 种子行「北京市高级人民法院」遂消失、其代字被异名行占用。
    const target = '北京市高级人民法院'; // COURT_SEED_DATA[0]，代字「京」
    const before = countCourt(db);
    db.prepare("UPDATE court SET name = '异名占码测试法院' WHERE name = ?").run(target);
    const res = seedCourtsFromData(db);
    // 防御分支命中恰 1 次（同事务 codeOwners 自注册 ⇒ 种子内部不会二次撞同一代字）
    expect(res.codeConflict, 'codeConflict 恰 1（异名占码预跳过）').toBe(1);
    expect(res.inserted, '零写入（防御跳过 + 其余全同名冲突）').toBe(0);
    expect(res.nameConflict, '其余 3709 行走 ON CONFLICT(name) DO NOTHING').toBe(
      COURT_SEED_DATA.length - 1,
    );
    expect(countCourt(db), '总行数不因防御分支增减').toBe(before);
    // 占用行原样：level/created_source 未被任何写路径触碰
    const owner = db
      .prepare("SELECT level, created_source, standard_code FROM court WHERE name = '异名占码测试法院'")
      .get() as { level: string; created_source: string; standard_code: string };
    expect(owner.level).toBe('高级人民法院');
    expect(owner.created_source).toBe('court_seed');
    expect(owner.standard_code).toBe('京');
    // 被占代字的种子行缺席不重插（跳过≠补名，重插会撞回部分唯一索引=本防御的存在理由）
    expect(
      db.prepare('SELECT id FROM court WHERE name = ?').get(target),
      '被跳过种子行不得被重新插入',
    ).toBeUndefined();
    db.close();
  });
});
