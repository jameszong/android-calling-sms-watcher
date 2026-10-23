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
import {
  applyDomainSchema,
  ensureCourtSeed,
  seedCourtsFromData,
  COURT_SEED_VERSION,
  COURT_SEED_VERSION_KEY,
  COURT_SEED_ROWS_KEY,
} from '../../src/db/domainMigration';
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

/**
 * 任务 F（2026-10-24，启动序列）：种子版本门控。
 *
 * 实测背景（写进派单报告）：7.2 MB 生产库副本上 seedCourtsFromData 二跑恒 49–108 ms，
 * 是 initDb 稳态启动的最大单项固定开销 ⇒ 命中标记且行数点检通过即整段跳过。
 *
 * 门控 = **双标记**（version + 上次实测 court_seed 行数），故意不是单纯版本比较：
 * 门控前每次启动的全量幂等 UPSERT 顺带自愈「种子行被部分删除」；纯版本门控会让
 * 这种丢失永久隐身。行数点检（1.4 ms）保住自愈能力，仍比全量 UPSERT 便宜两个数量级。
 *
 * 钉六件事：
 *  (g) 首跑：seed 写入 + 两个标记落 settings；
 *  (h) 二跑（同一库重开）：skipped=true 且 court 行数零变化（门控真的短路）；
 *  (i) fail-open：版本标记缺失（老库升级 / 被手工删）⇒ 照常补种子；
 *  (j) 版本落后（COURT_SEED_VERSION 被 bump）⇒ 重跑幂等 UPSERT，只补缺失行；
 *  (k) **部分删除 + 标记完好** ⇒ 行数点检发现缺口，重跑自愈（纯版本门控会漏掉这例）；
 *  (l) 行数标记缺失但版本在 ⇒ fail-open 重跑（标记不成对时不信版本）。
 */
describe('任务 F：ensureCourtSeed 版本门控', () => {
  const markerOf = (db: Database, key: string): string | null => {
    const row = db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  };
  const versionOf = (db: Database) => markerOf(db, COURT_SEED_VERSION_KEY);
  const rowsOf = (db: Database) => markerOf(db, COURT_SEED_ROWS_KEY);

  it('(g) 首跑写种子并落两个标记（版本 = COURT_SEED_VERSION，行数 = 实测值）', () => {
    const db = upgradedDb(); // applyDomainSchema 尾部已走 ensureCourtSeed
    expect(countCourt(db)).toBe(COURT_SEED_DATA.length);
    expect(versionOf(db)).toBe(String(COURT_SEED_VERSION));
    expect(rowsOf(db)).toBe(String(COURT_SEED_DATA.length));
    db.close();
  });

  it('(h) 二跑（重开同一库）跳过种子：skipped=true、零写入、court 行数不变', () => {
    const db = upgradedDb();
    db.close();
    // 重开走一遍生产启动链（applyDomainSchema 幂等），种子应被门控短路
    const db2 = new Database(dbFile);
    const result = ensureCourtSeed(db2);
    expect(result.skipped).toBe(true);
    expect(result.inserted).toBe(0);
    expect(result.nameConflict).toBe(0);
    expect(result.seedRows).toBe(COURT_SEED_DATA.length);
    expect(countCourt(db2)).toBe(COURT_SEED_DATA.length);
    db2.close();
  });

  it('(i) fail-open：版本标记缺失 ⇒ 照常种子（不因缺标记而空库）', () => {
    const db = upgradedDb();
    db.prepare('DELETE FROM settings WHERE key = ?').run(COURT_SEED_VERSION_KEY);
    expect(versionOf(db)).toBeNull();
    const res = ensureCourtSeed(db);
    expect(res.skipped).toBe(false);
    // 行已全在 ⇒ 幂等 UPSERT 全冲突，但门控必须放行（skipped=false 才是证据）
    expect(res.nameConflict).toBe(COURT_SEED_DATA.length);
    expect(countCourt(db)).toBe(COURT_SEED_DATA.length);
    expect(versionOf(db)).toBe(String(COURT_SEED_VERSION));
    db.close();
  });

  it('(j) 版本落后（模拟 bump）⇒ 重跑并补回被删的种子行，既有行不被覆盖', () => {
    const db = upgradedDb();
    // 模拟「版本 0 的老库 + 用户删过某个种子行」：删一行 + 版本置 0
    const removed = COURT_SEED_DATA[1][0];
    db.prepare('DELETE FROM court WHERE name = ?').run(removed);
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run('0', COURT_SEED_VERSION_KEY);
    const before = countCourt(db);
    const res = ensureCourtSeed(db);
    expect(res.skipped).toBe(false);
    expect(res.inserted).toBe(1); // 只补回被删的那一行
    expect(countCourt(db)).toBe(before + 1);
    expect(
      db.prepare('SELECT id FROM court WHERE name = ?').get(removed),
      '被删的种子行应被补回',
    ).toBeDefined();
    expect(versionOf(db)).toBe(String(COURT_SEED_VERSION));
    db.close();
  });

  it('(k) 部分删除且标记完好 ⇒ 行数点检发现缺口并自愈（纯版本门控会静默漏掉）', () => {
    const db = upgradedDb();
    // 标记完全不动（版本与行数都是"已种好"），只删行——模拟误删/部分还原
    const removed = [
      COURT_SEED_DATA[2][0],
      COURT_SEED_DATA[3][0],
      COURT_SEED_DATA[4][0],
    ];
    for (const name of removed) db.prepare('DELETE FROM court WHERE name = ?').run(name);
    const before = countCourt(db);
    const res = ensureCourtSeed(db);
    expect(res.skipped, '行数掉到记录值以下必须重跑').toBe(false);
    expect(res.inserted).toBe(3);
    expect(res.seedRows).toBe(COURT_SEED_DATA.length);
    for (const name of removed) {
      expect(db.prepare('SELECT id FROM court WHERE name = ?').get(name), name).toBeDefined();
    }
    expect(countCourt(db)).toBe(before + 3);
    // 自愈后标记回到实测值 ⇒ 下一次又是稳态跳过
    expect(ensureCourtSeed(db).skipped).toBe(true);
    db.close();
  });

  it('(l) 行数标记缺失但版本在 ⇒ 不信半套标记，fail-open 重跑', () => {
    const db = upgradedDb();
    db.prepare('DELETE FROM settings WHERE key = ?').run(COURT_SEED_ROWS_KEY);
    expect(rowsOf(db)).toBeNull();
    const res = ensureCourtSeed(db);
    expect(res.skipped).toBe(false);
    expect(res.nameConflict).toBe(COURT_SEED_DATA.length); // 幂等：全冲突零新增
    expect(rowsOf(db)).toBe(String(COURT_SEED_DATA.length));
    db.close();
  });
});
