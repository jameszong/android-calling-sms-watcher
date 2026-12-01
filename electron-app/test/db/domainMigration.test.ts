/**
 * T18/M1 领域数据层迁移测试（任务书 §6 验收）：
 *  - 空库 / 旧库（存量 cases+parties_json+court_name）/ 重跑 三态；
 *  - cases 一次性重建的数据等价断言（行数 / case_number 集合 / 每行 id，§2.3）；
 *  - 13 新表关键约束钉桩（部分唯一语义，§1）；
 *  - 旧 cases 读路径在新形状上的行为回归（红线 5）；
 *  - P0 回归护栏（@5057f8c）：FK=ON + call_recordings 引用 cases 的重建路径
 *    （既有夹具从未含该引用行 ⇒ 用户真库启动崩溃在单测里零复现，本块钉死）。
 * 零 electron / 零网络：全部走临时库。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import {
  applyDomainSchema,
  backfillCaseCreatedSource,
  backfillSuggestionSuppression,
  rebuildCasesTableIfLegacy,
  migrateCasesToDomain,
  insertMergeLog,
  legacyRoleToSide,
  LEGACY_ROLE_TO_SIDE,
} from '../../src/db/domainMigration';
import {
  getCaseByNumber,
  listCases,
  migrateDocumentsToCases,
  upsertCaseFromCaseNumber,
  updateCase,
} from '../../src/db/caseService';
import { createLegacyDb, seedDemoLegacyRows, seedLegacyRows } from './legacyFixture';

let tmpDir: string;
let dbFile: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-m1-test-'));
  dbFile = path.join(tmpDir, 'android_monitor.db');
});
afterEach(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* Windows 下偶发句柄未放，忽略 */
  }
});

function count(db: Database, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
}
function allRows(db: Database, sql: string, ...p: unknown[]): Record<string, unknown>[] {
  return db.prepare(sql).all(...p) as Record<string, unknown>[];
}

/** 模拟生产升级链：旧形状建库 → seed → initDb 的 applyDomainSchema。 */
function upgradeLegacyDb(seed: boolean): Database {
  const db = createLegacyDb(dbFile);
  if (seed) seedDemoLegacyRows(db);
  db.close();
  const db2 = new Database(dbFile);
  applyDomainSchema(db2);
  return db2;
}

/* ============================ 空库态 ============================ */

describe('空库：三张老表 + 13 新表 + 新列就位，migrate 全零', () => {
  it('applyDomainSchema 可在空旧库上执行且幂等（重跑不抛）', () => {
    const db = upgradeLegacyDb(false);
    applyDomainSchema(db); // 第二次 = no-op
    const names = allRows(db, "SELECT name FROM sqlite_master WHERE type='table'").map((r) =>
      String(r.name),
    );
    for (const t of [
      'party',
      'party_alias',
      'party_membership',
      'agent_representation',
      'contact',
      'party_contacts',
      'case_number',
      'court',
      'court_alias',
      'case_court',
      'link_suggestion',
      'merge_log',
      'related_case',
      // 2026-12-01 法院签收回执卡：DDL 并入 DOMAIN_CREATE_STATEMENTS
      'court_receipts',
    ]) {
      expect(names).toContain(t);
    }
    db.close();
  });

  it('cases 新形状：case_number 可空无 UNIQUE + 4 新列；旧表约束消失', () => {
    const db = upgradeLegacyDb(false);
    const ddl = String(
      (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='cases'").get() as {
        sql: string;
      }).sql,
    );
    expect(/UNIQUE/i.test(ddl)).toBe(false);
    const cols = allRows(db, 'PRAGMA table_info(cases)').map((r) => String(r.name));
    expect(cols).toEqual(
      expect.arrayContaining(['our_role', 'cause', 'subject_amount', 'current_stage', 'case_number']),
    );
    // 旧形状可空性钉死：新库能插入 case_number IS NULL 的诉前案件（PRD §2.2 不变量 2）
    db.prepare(`INSERT INTO cases (case_number, title) VALUES (NULL, '诉前测试')`).run();
    expect(count(db, 'cases')).toBe(1);
    db.close();
  });

  it('court_documents / court_hearings 追加 case_number_id 列（幂等 ALTER）', () => {
    const db = upgradeLegacyDb(false);
    for (const t of ['court_documents', 'court_hearings']) {
      const cols = allRows(db, `PRAGMA table_info(${t})`).map((r) => String(r.name));
      expect(cols).toContain('case_number_id');
    }
    db.close();
  });

  it('migrateCasesToDomain 空库 = 全零摘要', () => {
    const db = upgradeLegacyDb(false);
    db.close();
    const s = migrateCasesToDomain(dbFile);
    expect(s.casesScanned).toBe(0);
    expect(s.caseNumbersCreated).toBe(0);
    expect(s.partiesCreated).toBe(0);
    expect(s.courtsCreated).toBe(0);
    expect(s.docBackfilled).toBe(0);
    expect(s.hearingBackfilled).toBe(0);
    expect(s.failed).toBe(0);
    expect(s.errors).toEqual([]);
  });
});

/* ============================ cases 重建等价（§2.3） ============================ */

describe('cases 一次性重建：等价断言 + 检测幂等', () => {
  it('重建前后：行数相等、case_number 集合相等、每行 id 不变', () => {
    // 重建前快照（纯旧形状库）
    const legacy = createLegacyDb(dbFile);
    seedDemoLegacyRows(legacy);
    const before = allRows(legacy, 'SELECT id, case_number FROM cases ORDER BY id');
    legacy.close();

    const db = new Database(dbFile);
    const didRebuild = rebuildCasesTableIfLegacy(db);
    expect(didRebuild).toBe(true);
    const after = allRows(db, 'SELECT id, case_number FROM cases ORDER BY id');
    expect(after.length).toBe(before.length);
    expect(after.map((r) => r.case_number).sort()).toEqual(before.map((r) => r.case_number).sort());
    for (let i = 0; i < before.length; i++) {
      expect(after[i].id).toBe(before[i].id);
      expect(after[i].case_number).toBe(before[i].case_number);
    }
    // 全列数据也一致（抽查 parties_json / court_name / status）
    const full = allRows(db, 'SELECT id, court_name, parties_json, status FROM cases ORDER BY id');
    expect(full.find((r) => r.id === 1)?.court_name).toBe('昆明市官渡区人民法院');
    db.close();
  });

  it('检测幂等：重建后再调 rebuild 返回 false；AUTOINCREMENT 序列续用', () => {
    const db = upgradeLegacyDb(true);
    expect(rebuildCasesTableIfLegacy(db)).toBe(false); // 新形状无 UNIQUE → no-op
    // 自增不回收：新行 id 必须大于历史最大 id（rename 保留 sqlite_sequence）
    const maxBefore = (db.prepare('SELECT MAX(id) AS m FROM cases').get() as { m: number }).m;
    db.prepare(`INSERT INTO cases (case_number, title) VALUES ('（2027）云0111民初1号','x')`).run();
    const inserted = (db.prepare('SELECT MAX(id) AS m FROM cases').get() as { m: number }).m;
    expect(inserted).toBeGreaterThan(maxBefore);
    db.close();
  });
});

/* ==================== N1（2026-10-28）：cases.created_source 列 + 回填 ==================== */

describe('N1 cases.created_source：幂等 ALTER + 存量三档回填', () => {
  /** 造旧库并写三档样例行（批内 / 批后 / folder_path NULL），再跑 applyDomainSchema */
  function seedCreatedSourceFixture(): Database {
    const legacy = createLegacyDb(dbFile);
    const ins = legacy.prepare(
      `INSERT INTO cases (case_number, folder_path, created_at) VALUES (?, ?, ?)`,
    );
    // 1) 迁移批内（30 行类）：created_at = 批时刻 → unknown
    ins.run('（2026）云0111民初9001号', 'D:/案卷/9001', '2026-09-10T12:16:02.813Z');
    // 2) 批后（真·自动归案，nowIso 形态） → auto
    ins.run('（2026）云0111民初9002号', 'D:/案卷/9002', '2026-10-01T03:00:00.000Z');
    // 3) folder_path NULL（用户手动建档代理谓词） → manual
    ins.run('（2026）云0111民初9003号', null, '2026-10-01T03:00:00.000Z');
    legacy.close();
    const db = new Database(dbFile);
    applyDomainSchema(db);
    return db;
  }

  it('列就位（幂等 ALTER），且 cases 未被重建（表形状仍是新形状）', () => {
    const db = upgradeLegacyDb(false);
    const cols = allRows(db, 'PRAGMA table_info(cases)').map((r) => String(r.name));
    expect(cols).toContain('created_source');
    // 重跑 applyDomainSchema 不抛（duplicate column 被吞）
    expect(() => applyDomainSchema(db)).not.toThrow();
    db.close();
  });

  it('三档回填：批内=unknown / 批后=auto / folder_path NULL=manual', () => {
    const db = seedCreatedSourceFixture();
    const rows = allRows(db, 'SELECT case_number, created_source FROM cases ORDER BY id');
    expect(rows).toEqual([
      { case_number: '（2026）云0111民初9001号', created_source: 'unknown' },
      { case_number: '（2026）云0111民初9002号', created_source: 'auto' },
      { case_number: '（2026）云0111民初9003号', created_source: 'manual' },
    ]);
    db.close();
  });

  it('幂等：applyDomainSchema 跑两遍 created_source 逐行不变、零新增写入', () => {
    const db = seedCreatedSourceFixture();
    const before = allRows(db, 'SELECT id, created_source FROM cases ORDER BY id');
    applyDomainSchema(db);
    applyDomainSchema(db);
    const after = allRows(db, 'SELECT id, created_source FROM cases ORDER BY id');
    expect(after).toEqual(before);
    // 直接调回填也零变化（`created_source IS NULL` 闸）
    expect(backfillCaseCreatedSource(db).every((r) => r.rows === 0)).toBe(true);
    db.close();
  });

  it('批界精确：恰等于 CASES_MIGRATION_BATCH_END 的行落 unknown（`>` 而非 `>=`）', () => {
    const legacy = createLegacyDb(dbFile);
    const ins = legacy.prepare(`INSERT INTO cases (case_number, folder_path, created_at) VALUES (?, ?, ?)`);
    ins.run('（2026）云0111民初9011号', 'D:/案卷/9011', '2026-09-10T12:16:03'); // 恰等于上界 → 不算「晚于」→ unknown
    ins.run('（2026）云0111民初9012号', 'D:/案卷/9012', '2026-09-10T12:16:03.001Z'); // 晚 1ms → auto
    legacy.close();
    const db = new Database(dbFile);
    applyDomainSchema(db);
    const rows = allRows(db, 'SELECT case_number, created_source FROM cases ORDER BY id');
    expect(rows).toEqual([
      { case_number: '（2026）云0111民初9011号', created_source: 'unknown' },
      { case_number: '（2026）云0111民初9012号', created_source: 'auto' },
    ]);
    db.close();
  });

  it('回填只认 `created_source IS NULL`：已有值的行不被覆盖（幂等闸的直接钉）', () => {
    const db = seedCreatedSourceFixture();
    // 人工改写一行（模拟用户手工订正）→ 再跑回填必须保持
    db.prepare("UPDATE cases SET created_source = 'manual' WHERE case_number = '（2026）云0111民初9001号'").run();
    applyDomainSchema(db);
    const row = allRows(
      db,
      "SELECT created_source FROM cases WHERE case_number = '（2026）云0111民初9001号'",
    )[0];
    expect(row.created_source).toBe('manual');
    db.close();
  });

  it('写路径取值：ensureCaseFromCaseNumber ⇒ auto（新写绝不产 unknown）', () => {
    const db = upgradeLegacyDb(false);
    db.close();
    const created = upsertCaseFromCaseNumber('（2026）云0111民初9021号', {}, dbFile);
    const db2 = new Database(dbFile);
    const row = db2
      .prepare('SELECT created_source FROM cases WHERE id = ?')
      .get(created.id) as { created_source: string | null };
    db2.close();
    expect(row.created_source).toBe('auto');
  });
});

/* ============================ 旧库迁移态 ============================ */

describe('旧库迁移：case_number / party / membership / court / 回填 + 单行失败不炸', () => {
  it('摘要计数与领域行内容', () => {
    const db = upgradeLegacyDb(true);
    db.close();
    const s = migrateCasesToDomain(dbFile);
    expect(s.casesScanned).toBe(4);
    expect(s.caseNumbersCreated).toBe(4);
    expect(s.partiesCreated).toBe(4); // 张某/某公司/李某/王律师
    expect(s.partiesReused).toBe(0); // 首轮同名走本轮内存缓存（case2 张某），不经 DB 查询故不计；
    // 跨案件复用由下面 party_id 唯一性断言钉死
    expect(s.membershipsCreated).toBe(5);
    // ⑦ 种子起效后：昆明官渡/北京朝阳两名已在 3710 行种子中 → 迁移复用不新建；
    // 仅「佛山市中级人民法院」非种子名（种子里是全称「广东省佛山市中级人民法院」）→ 新建 1 行。
    // 旧值钉（F-6）：原断言 courtsCreated 3 → 1（种子前 court 主数据为空，三旧名全新建）。
    expect(s.courtsCreated).toBe(1);
    expect(s.caseCourtsCreated).toBe(3);
    expect(s.docBackfilled).toBe(1); // 半角写法归一后命中
    expect(s.hearingBackfilled).toBe(1);
    expect(s.failed).toBe(1); // case4 parties_json 脏 → 只计数
    expect(s.errors[0]).toContain('case#4');
    expect(s.skipped).toBeGreaterThanOrEqual(1); // 无主文书

    const db2 = new Database(dbFile);
    // case_number 四要素/主案号
    const cn = allRows(
      db2,
      "SELECT * FROM case_number WHERE case_number = '（2026）云0111民初2841号'",
    );
    expect(cn.length).toBe(1);
    expect(cn[0]).toMatchObject({
      case_id: 1,
      year: 2026,
      court_code: '云0111',
      type_code: '民初',
      seq_no: '2841',
      stage: 'first',
      is_primary: 1,
    });
    // ⑦ 种子起效前本断言为 toBeNull（旧注释：legacy court 无 standard_code→不命中，M2 补）；
    // 种子后「云0111」在 court 主数据唯一命中（昆明市官渡区人民法院，created_source='court_seed'）
    // → M1 迁移即挂 court_id（migrateOnDb 步骤 1 既有逻辑，非本卡新代码）。
    const guanduId = (
      db2
        .prepare("SELECT id FROM court WHERE name = '昆明市官渡区人民法院'")
        .get() as { id: number }
    ).id;
    expect(cn[0].court_id).toBe(guanduId);

    // party：未验证主体口径（kind=NULL、无证件号、created_source）
    const parties = allRows(db2, 'SELECT * FROM party ORDER BY id');
    expect(parties.every((p) => p.kind === null && p.normalized_id_number === null)).toBe(true);
    expect(parties.every((p) => p.created_source === 'legacy-migration')).toBe(true);

    // membership：role→side 映射与跨案复用
    const memberships = allRows(
      db2,
      `SELECT pm.*, p.name FROM party_membership pm JOIN party p ON p.id = pm.party_id ORDER BY pm.id`,
    );
    const byName = (n: string) => memberships.find((m) => m.name === n);
    expect(byName('某公司')?.side).toBe('plaintiff');
    expect(byName('李某')?.side).toBe('defendant'); // 中文 role 兼容
    expect(byName('王律师')?.side).toBeNull(); // 代理人无"方"
    expect(byName('张某')?.side).toBeNull(); // 唯一写入方全用 unknown
    expect(memberships.filter((m) => m.name === '张某').length).toBe(2); // 同 party_id 跨案件
    const zhangIds = new Set(memberships.filter((m) => m.name === '张某').map((m) => m.party_id));
    expect(zhangIds.size).toBe(1);

    // court + case_court（⑦ 起 court 主表预置 3710 行种子：同名 legacy 行被种子名复用，
    // 原「court 恰为 3 行 legacy-migration」断言按新口径拆分——种子面由 courtSeed.test.ts 钉）
    const seedRows = allRows(db2, "SELECT id FROM court WHERE created_source = 'court_seed'");
    expect(seedRows.length).toBe(3710);
    const legacyCourts = allRows(
      db2,
      "SELECT * FROM court WHERE created_source = 'legacy-migration' ORDER BY id",
    );
    expect(legacyCourts.map((c) => c.name)).toEqual(['佛山市中级人民法院']);
    const caseCourts = allRows(db2, 'SELECT * FROM case_court ORDER BY id');
    expect(caseCourts.length).toBe(3);
    expect(caseCourts.every((cc) => cc.is_current === 1 && cc.source === 'legacy-migration')).toBe(
      true,
    );
    expect(caseCourts.find((cc) => cc.case_id === 1)?.proceeding).toBe('一审');
    expect(caseCourts.find((cc) => cc.case_id === 2)?.proceeding).toBe('二审');

    // 回填指针
    const docs = allRows(db2, 'SELECT id, case_number, case_number_id FROM court_documents ORDER BY id');
    expect(docs[0].case_number_id).not.toBeNull();
    expect(docs[1].case_number_id).toBeNull();
    const hs = allRows(db2, 'SELECT case_number_id FROM court_hearings');
    expect(hs[0].case_number_id).not.toBeNull();
    db2.close();
  });

  it('重跑 = 领域表 0 变更（幂等；脏行仍只计数）', () => {
    const db = upgradeLegacyDb(true);
    db.close();
    migrateCasesToDomain(dbFile);

    const snapshot = new Database(dbFile);
    const tables = [
      'case_number',
      'party',
      'party_membership',
      'court',
      'case_court',
    ];
    const beforeCounts = Object.fromEntries(tables.map((t) => [t, count(snapshot, t)]));
    const docsBefore = allRows(
      snapshot,
      'SELECT id, case_number_id FROM court_documents ORDER BY id',
    );
    snapshot.close();

    const s2 = migrateCasesToDomain(dbFile);
    expect(s2.caseNumbersCreated).toBe(0);
    expect(s2.partiesCreated).toBe(0);
    // 计数语义：partiesReused = 本轮经 DB 查到既有 party 的**名字数**（缓存去重，4 个名字各一次），
    // 它不代表写入——"0 变更"由下面的表行数快照钉死。
    expect(s2.partiesReused).toBe(4);
    expect(s2.membershipsCreated).toBe(0);
    expect(s2.courtsCreated).toBe(0);
    expect(s2.caseCourtsCreated).toBe(0);
    expect(s2.docBackfilled).toBe(0);
    expect(s2.hearingBackfilled).toBe(0);

    const after = new Database(dbFile);
    for (const t of tables) expect(count(after, t)).toBe(beforeCounts[t]);
    expect(allRows(after, 'SELECT id, case_number_id FROM court_documents ORDER BY id')).toEqual(
      docsBefore,
    );
    after.close();
  });

  it('不自动并档：同名同号不合并、跨案件仅同库去重（任务书 §3.2）', () => {
    const db = upgradeLegacyDb(false);
    // 已验证主体（有证件号）：同名也各立一行
    db.prepare(
      `INSERT INTO party (kind, name, normalized_id_number, created_source) VALUES ('person','张三','530111199001011234','manual')`,
    ).run();
    db.close();
    migrateCasesToDomain(dbFile); // 库内 cases 为空：不碰任何已验证主体
    const db3 = new Database(dbFile);
    // 未验证的"张三"（kind NULL）与已验证张三并存 → 不并档
    seedLegacyRowsFromDb(db3);
    db3.close();
    migrateCasesToDomain(dbFile);
    const db4 = new Database(dbFile);
    const zs = allRows(db4, "SELECT id, kind FROM party WHERE name = '张三'");
    expect(zs.length).toBe(2); // 已验证一行 + 迁移建的未验证一行，M1 不自动合并
    db4.close();
  });
});

function seedLegacyRowsFromDb(db: Database): void {
  seedLegacyRows(db, {
    cases: [
      {
        case_number: '（2026）云0111民初7777号',
        parties_json: '[{"name":"张三","role":"unknown"}]',
      },
    ],
  });
}

/* ============================ 新表约束钉桩（§1 DDL 语义） ============================ */

describe('13 新表关键约束（部分唯一语义钉死）', () => {
  let db: Database;
  beforeEach(() => {
    db = upgradeLegacyDb(false);
  });
  afterEach(() => {
    db.close();
  });

  it('party：未验证主体可多个同名；同 (kind,归一号) 只一条', () => {
    db.prepare(`INSERT INTO party (kind, name, created_source) VALUES (NULL,'甲公司','manual')`).run();
    db.prepare(`INSERT INTO party (kind, name, created_source) VALUES (NULL,'甲公司','manual')`).run(); // D1：允许
    expect(() =>
      db
        .prepare(
          `INSERT INTO party (kind,name,normalized_id_number,created_source) VALUES ('org','乙公司','91530100MA6K3XYW1B','manual')`,
        )
        .run(),
    ).not.toThrow();
    expect(() =>
      db
        .prepare(
          `INSERT INTO party (kind,name,normalized_id_number,created_source) VALUES ('org','乙公司其他写法','91530100MA6K3XYW1B','manual')`,
        )
        .run(),
    ).toThrow(/UNIQUE/i);
  });

  it('case_number：全库案号唯一；一案只一个 is_primary，可零主案号（诉前）', () => {
    db.prepare(`INSERT INTO cases (case_number, title) VALUES (NULL, '诉前案')`).run();
    const pre = db.prepare('SELECT id FROM cases WHERE case_number IS NULL').get() as { id: number };
    db.prepare(
      `INSERT INTO case_number (case_id, case_number, type_code, stage, is_primary) VALUES (1,'（2026）云0111民初1号','民初','first',1)`,
    ).run();
    expect(() =>
      db
        .prepare(
          `INSERT INTO case_number (case_id, case_number, is_primary) VALUES (1,'（2026）云0111民初1号',0)`,
        )
        .run(),
    ).toThrow(/UNIQUE/i); // 案号串唯一
    expect(() =>
      db
        .prepare(
          `INSERT INTO case_number (case_id, case_number, is_primary) VALUES (1,'（2026）云0111民终2号',1)`,
        )
        .run(),
    ).toThrow(/UNIQUE/i); // 部分唯一：第二个主案号
    // 多案号但非主：合法
    expect(() =>
      db
        .prepare(
          `INSERT INTO case_number (case_id, case_number, is_primary) VALUES (1,'（2026）云0111民终2号',0)`,
        )
        .run(),
    ).not.toThrow();
    // 诉前案件零案号：无 case_number 行、无主案号也行
    expect(pre.id).toBeGreaterThan(0);
  });

  it('court：name 唯一、standard_code 非空才唯一（NULL 随便多行）', () => {
    // 代字用合成值 '测A0001'：⑦ 种子后真实代字（如 云0111）已被主数据占用，首插即撞部分唯一索引
    // 旧值钉（F-6）：原 stub 代字 云0111 → 测A0001（云0111 已被种子占用）
    db.prepare(`INSERT INTO court (name, standard_code) VALUES ('A法院','测A0001')`).run();
    db.prepare(`INSERT INTO court (name) VALUES ('B法院')`).run();
    db.prepare(`INSERT INTO court (name) VALUES ('C法院')`).run(); // code 均 NULL：允许
    expect(() => db.prepare(`INSERT INTO court (name) VALUES ('A法院')`).run()).toThrow(/UNIQUE/i);
    expect(() =>
      db.prepare(`INSERT INTO court (name, standard_code) VALUES ('D法院','测A0001')`).run(),
    ).toThrow(/UNIQUE/i);
  });

  it('case_court：一案只一个 current；party_membership (case,party) 唯一', () => {
    db.prepare(`INSERT INTO court (name) VALUES ('E法院')`).run();
    db.prepare(`INSERT INTO court (name) VALUES ('F法院')`).run();
    db.prepare(
      `INSERT INTO case_court (case_id, court_id, is_current) VALUES (1,1,1)`,
    ).run();
    expect(() =>
      db.prepare(`INSERT INTO case_court (case_id, court_id, is_current) VALUES (1,2,1)`).run(),
    ).toThrow(/UNIQUE/i);
    expect(() =>
      db.prepare(`INSERT INTO case_court (case_id, court_id, is_current) VALUES (1,2,0)`).run(),
    ).not.toThrow(); // 历史行不撞
    db.prepare(`INSERT INTO party (name) VALUES ('G')`).run();
    db.prepare(`INSERT INTO party_membership (case_id, party_id) VALUES (1,1)`).run();
    expect(() => db.prepare(`INSERT INTO party_membership (case_id, party_id) VALUES (1,1)`).run())
      .toThrow(/UNIQUE/i);
  });

  it('contact：归一号唯一；party_contacts 换号不删旧绑（valid_from 参与唯一键）', () => {
    db.prepare(`INSERT INTO contact (normalized_number, is_service) VALUES ('13800138000',0)`).run();
    expect(() =>
      db.prepare(`INSERT INTO contact (normalized_number) VALUES ('13800138000')`).run(),
    ).toThrow(/UNIQUE/i);
    db.prepare(`INSERT INTO party (name) VALUES ('H')`).run();
    db.prepare(
      `INSERT INTO party_contacts (party_id, contact_id, valid_from, source) VALUES (1,1,'2024-01-01','manual')`,
    ).run();
    expect(() =>
      db
        .prepare(
          `INSERT INTO party_contacts (party_id, contact_id, valid_from, source) VALUES (1,1,'2024-01-01','rule')`,
        )
        .run(),
    ).toThrow(/UNIQUE/i);
    // 新有效期段 = 新绑定，旧行保留（D：换号不删旧绑）
    expect(() =>
      db
        .prepare(
          `INSERT INTO party_contacts (party_id, contact_id, valid_from, source) VALUES (1,1,'2026-01-01','manual')`,
        )
        .run(),
    ).not.toThrow();
  });

  it('merge_log 最小写函数可写可读', () => {
    const id = insertMergeLog(db, { kind: 'party', fromId: 1, toId: 2, reason: 'test' });
    expect(id).toBeGreaterThan(0);
    const row = db.prepare('SELECT * FROM merge_log WHERE id = ?').get(id) as Record<string, unknown>;
    expect(row).toMatchObject({ kind: 'party', from_id: 1, to_id: 2, reverted_at: null });
  });
});

/* ============================ 旧读路径回归（红线 5） ============================ */

describe('重建后旧 cases 读路径行为不变', () => {
  it('upsert/get/list/migrateDocumentsToCases 在新形状上照常工作', () => {
    const db = upgradeLegacyDb(true);
    db.close();
    // 新建 + 重复 upsert 幂等（check-then-insert 语义不依赖 UNIQUE）
    const c1 = upsertCaseFromCaseNumber('（2028）云0111执5号', { court_name: '某执行法院' }, dbFile);
    const c2 = upsertCaseFromCaseNumber('（2028）云0111执5号', {}, dbFile);
    expect(c2.id).toBe(c1.id);
    expect(getCaseByNumber('(2028)云0111执5号', dbFile)?.id).toBe(c1.id);
    const list = listCases({}, dbFile);
    expect(list.total).toBe(5); // demo 4 + 新 1
    updateCase(c1.id, { title: '改名' }, dbFile);
    expect(getCaseByNumber('（2028）云0111执5号', dbFile)?.title).toBe('改名');
    // 存量文书迁移函数在重建库上可跑（T14 前置数据源健康检查）
    const doc = new Database(dbFile);
    doc
      .prepare(
        `INSERT INTO court_documents (document_name, case_number, status) VALUES ('新文书.pdf','（2028）云0111执6号','completed')`,
      )
      .run();
    doc.close();
    const mig = migrateDocumentsToCases(dbFile);
    // 新执6号案件 + demo 里无主文书「（2099）不存在0000民初1号」也建案（旧函数语义）
    expect(mig.casesCreated).toBe(2);
    const linked = new Database(dbFile);
    const row = linked
      .prepare("SELECT case_id FROM court_documents WHERE case_number = '（2028）云0111执6号'")
      .get() as { case_id: number | null };
    expect(row.case_id).not.toBeNull();
    linked.close();
  });
});

/* ============================ role→side 映射（先 grep 后写的口径表） ============================ */

describe('legacyRoleToSide（映射依据见 LEGACY_ROLE_TO_SIDE 注释）', () => {
  it.each(Object.entries(LEGACY_ROLE_TO_SIDE))('%s → %s', (role, side) => {
    expect(legacyRoleToSide(role)).toBe(side);
  });
  it('未知取值 / 空白 / null 一律 NULL（不猜）', () => {
    expect(legacyRoleToSide('神秘角色')).toBeNull();
    expect(legacyRoleToSide('')).toBeNull();
    expect(legacyRoleToSide('   ')).toBeNull();
    expect(legacyRoleToSide(null)).toBeNull();
    expect(legacyRoleToSide(undefined)).toBeNull();
  });
});

/* ============================ P0 回归护栏（@5057f8c） ============================ */

/**
 * 2026-09-20 用户真实库 npm start 抛 SQLITE_CONSTRAINT_FOREIGNKEY：
 * 本驱动（better-sqlite3-multiple-ciphers）foreign_keys 默认 ON（实测=1，
 * 下方前提用例钉死），而 call_recordings.case_id REFERENCES cases(id)
 * （schema.ts:136，全仓唯一 cases 外键子表）拦截 rebuildCasesTableIfLegacy
 * 事务里的 DROP TABLE cases。修复=事务外 fkPrev 捕获 → FK=OFF →
 * try{run()}finally{恢复原值}。既有测试零复现的原因是夹具**没有**
 * call_recordings 引用行——本块连同夹具补种（legacyFixture.ts）一起钉死：
 *  前提（默认 FK=ON + 引用行俱在）→ (a) 裸 DROP 必崩 → (b) 修复后重建不抛
 *  且数据等价 → (c) FK 真复位（非恒 OFF、非恒 ON 两向都验）→
 *  (d) foreign_key_check 干净 → (e) 幂等 → (f) 启动链 applyDomainSchema 全链。
 */
describe('P0 回归护栏（@5057f8c：FK=ON + call_recordings 引用 cases 的重建路径）', () => {
  /** 旧形状 + 录音引用行（seedDemoLegacyRows 含 case#1 引用行与 NULL 行）。 */
  function openGuardFixture(): Database {
    const legacy = createLegacyDb(dbFile);
    seedDemoLegacyRows(legacy);
    legacy.close();
    return new Database(dbFile);
  }
  function guardCrRows(db: Database): Record<string, unknown>[] {
    return allRows(db, 'SELECT id, case_id, device_serial, status FROM call_recordings ORDER BY id');
  }
  function casesDdl(db: Database): string {
    return String(
      (
        db
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cases'")
          .get() as { sql: string }
      ).sql,
    );
  }
  function fk(db: Database): number {
    return db.pragma('foreign_keys', { simple: true }) as number;
  }
  /** better-sqlite3 的错误码在 .code 上（message 无 code 字符串，必须单独钉）。 */
  function captureCode(fn: () => unknown): string | undefined {
    try {
      fn();
    } catch (e) {
      return (e as { code?: string }).code;
    }
    return undefined;
  }

  it('前提钉桩：本驱动 foreign_keys 默认 ON，夹具含 call_recordings→cases 引用行', () => {
    const db = openGuardFixture();
    expect(fk(db)).toBe(1); // @5057f8c 前提实测（vanilla 驱动默认 0，此驱动默认 1）
    const crDdl = String(
      (
        db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'call_recordings'",
          )
          .get() as { sql: string }
      ).sql,
    );
    expect(crDdl).toMatch(/case_id\s+INTEGER\s+REFERENCES\s+cases\s*\(\s*id\s*\)/i);
    const rows = guardCrRows(db);
    expect(rows.some((r) => r.case_id === 1)).toBe(true); // 引用行存在
    expect(rows.some((r) => r.case_id === null)).toBe(true); // 未挂案行存在
    db.close();
  });

  it('(a) 崩溃复现：FK=ON 下裸 DROP TABLE cases ⇒ SQLITE_CONSTRAINT_FOREIGNKEY', () => {
    const db = openGuardFixture();
    const code = captureCode(() => db.exec('DROP TABLE cases'));
    expect(code).toBe('SQLITE_CONSTRAINT_FOREIGNKEY'); // 错误码精确钉（用户真库同款）
    // 失败即整体不生效：表与数据无损（对应真库「该步已安全回滚」的事实）
    const casesRow = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cases'")
      .get() as { name: string } | undefined;
    expect(casesRow?.name).toBe('cases');
    expect(count(db, 'cases')).toBe(4);
    db.close();
  });

  it('(b) 护栏：同形状重建不抛 + 新形状无 UNIQUE + 数据等价 + 录音行完好', () => {
    const db = openGuardFixture();
    const crBefore = guardCrRows(db);
    const casesBefore = allRows(
      db,
      'SELECT id, case_number, court_name, parties_json, status FROM cases ORDER BY id',
    );
    expect(rebuildCasesTableIfLegacy(db)).toBe(true); // 修复前这里整段抛 FK 崩溃
    expect(/UNIQUE/i.test(casesDdl(db))).toBe(false); // 新形状（既有 :162 no-op 判据）
    const casesAfter = allRows(
      db,
      'SELECT id, case_number, court_name, parties_json, status FROM cases ORDER BY id',
    );
    expect(casesAfter).toEqual(casesBefore); // 行内容 + id 全保留
    expect(guardCrRows(db)).toEqual(crBefore); // 引用行不丢、case_id 不悬空不篡改
    db.close();
  });

  it('(c) FK 复位指纹：ON 库重建后仍 ON（孤儿引用仍被拒）；OFF 库重建后仍 OFF（非恒 ON）', () => {
    const db = openGuardFixture();
    expect(fk(db)).toBe(1);
    rebuildCasesTableIfLegacy(db);
    expect(fk(db)).toBe(1); // finally 恢复原值，不是恒 OFF
    // 「真恢复」的行为证据：孤儿引用在重建后的库上仍被 FK 拒绝
    expect(
      captureCode(() =>
        db
          .prepare(
            `INSERT INTO call_recordings (device_serial, call_start_ms, status, case_id)
             VALUES ('X', 1, 'finalized', 999999)`,
          )
          .run(),
      ),
    ).toBe('SQLITE_CONSTRAINT_FOREIGNKEY');
    // no-op 分支（新形状）早退：不触碰 FK 状态
    expect(rebuildCasesTableIfLegacy(db)).toBe(false);
    expect(fk(db)).toBe(1);
    db.close();

    // fkPrev 捕获的另一向：调用前就 OFF 的库，重建后恢复的是 OFF（防「恒 ON」写死）
    const file2 = path.join(tmpDir, 'fk-off-before.db');
    const legacy2 = createLegacyDb(file2);
    seedDemoLegacyRows(legacy2);
    legacy2.close();
    const db2 = new Database(file2);
    db2.pragma('foreign_keys = OFF');
    expect(fk(db2)).toBe(0);
    expect(rebuildCasesTableIfLegacy(db2)).toBe(true);
    expect(fk(db2)).toBe(0); // 恢复的是**原值**，与修复代码 fkPrev ? 1 : 0 语义对齐
    db2.close();
  });

  it('(d) 重建后 PRAGMA foreign_key_check = 0 行（引用链物理完好）', () => {
    const db = openGuardFixture();
    rebuildCasesTableIfLegacy(db);
    expect(allRows(db, 'PRAGMA foreign_key_check')).toEqual([]);
    db.close();
  });

  it('(e) 幂等：二跑 false 且 cases/call_recordings 全列内容不变', () => {
    const db = openGuardFixture();
    rebuildCasesTableIfLegacy(db);
    const cases1 = allRows(db, 'SELECT * FROM cases ORDER BY id');
    const cr1 = allRows(db, 'SELECT * FROM call_recordings ORDER BY id');
    expect(rebuildCasesTableIfLegacy(db)).toBe(false);
    expect(allRows(db, 'SELECT * FROM cases ORDER BY id')).toEqual(cases1);
    expect(allRows(db, 'SELECT * FROM call_recordings ORDER BY id')).toEqual(cr1);
    expect(fk(db)).toBe(1);
    db.close();
  });

  it('(f) 启动链端到端：带录音引用的旧形状库过 applyDomainSchema 不抛（用户 npm start 实际路径）', () => {
    const db = openGuardFixture();
    expect(() => applyDomainSchema(db)).not.toThrow(); // 崩溃发生在 initDb 的这一步
    expect(/UNIQUE/i.test(casesDdl(db))).toBe(false);
    expect(guardCrRows(db)).toHaveLength(2); // 重建段在 applyDomainSchema 内部走完后录音仍在
    expect(fk(db)).toBe(1);
    db.close();
  });
});

/* ============ 建议抑制遗留态回填 backfillSuggestionSuppression（C-2，2026-09-22） ============ */

/**
 * 旧契约（幂等窗口只挡 open）下「忽略」每次都被 persistRuleSuggestions 重产同
 * subject open 行 ⇒ 存量库遗留「N dismissed + 1 open」并存。本组钉回填的翻行/
 * 不翻行边界与幂等。initDb 接线（database.js :606 后一步）沿用本文件
 * 「applyDomainSchema 直调 = initDb 代表步、initDb 内部步骤测导出函数」的既有
 * 模式（同 rebuildCasesTableIfLegacy）。
 */
describe('backfillSuggestionSuppression：忽略循环遗留并存 open 行翻回 dismissed', () => {
  const K = 'court_document';

  function sugDb(): Database {
    return upgradeLegacyDb(false); // 旧形状建库 → applyDomainSchema（link_suggestion 就位）
  }
  function addSug(db: Database, subjectId: number, status: string, decided = status !== 'open'): void {
    db.prepare(
      `INSERT INTO link_suggestion (subject_kind, subject_id, engine, status, decided_by, decided_at, created_at)
       VALUES (?, ?, 'rule', ?, ?, ?, datetime('now'))`,
    ).run(
      K,
      subjectId,
      status,
      decided ? 'user' : null,
      decided ? '2026-09-22 10:00:00' : null,
    );
  }
  function statusOf(db: Database, subjectId: number): string[] {
    return allRows(
      db,
      `SELECT status FROM link_suggestion WHERE subject_kind = ? AND subject_id = ? ORDER BY id`,
      K,
      subjectId,
    ).map((r) => String(r.status));
  }

  it('①并存态（dismissed+open）→ open 翻 dismissed、原行不动、总行数不变', () => {
    const db = sugDb();
    addSug(db, 101, 'dismissed');
    addSug(db, 101, 'open');
    const totalBefore = count(db, 'link_suggestion');
    expect(backfillSuggestionSuppression(db)).toBe(1);
    expect(statusOf(db, 101)).toEqual(['dismissed', 'dismissed']);
    expect(count(db, 'link_suggestion'), '只翻状态不增删行').toBe(totalBefore);
    db.close();
  });

  it('②无并存三态（仅 open / 仅 dismissed / 空表）→ 零行变更', () => {
    // 三个子态共用同一库文件（本文件 fixture 每 test 一座），用互不相干的
    // subject id 隔离：任一子态都构不成「同 subject dismissed+open 并存」。
    const seeds = [
      { seed: 'open', subjectId: 211 },
      { seed: 'dismissed', subjectId: 212 },
      { seed: 'none', subjectId: 213 },
    ] as const;
    for (const { seed, subjectId } of seeds) {
      const db = sugDb();
      if (seed !== 'none') addSug(db, subjectId, seed);
      expect(backfillSuggestionSuppression(db), `子态 ${seed} 不应翻行`).toBe(0);
      expect(statusOf(db, subjectId), `子态 ${seed} 状态不变`).toEqual(
        seed === 'none' ? [] : [seed === 'open' ? 'open' : 'dismissed'],
      );
      db.close();
    }
  });

  it('③accepted+open 并存 → 零行变更（规则只看 dismissed 并存，采纳后真重现不受牵连）', () => {
    const db = sugDb();
    addSug(db, 303, 'accepted');
    addSug(db, 303, 'open');
    expect(backfillSuggestionSuppression(db)).toBe(0);
    expect(statusOf(db, 303)).toEqual(['accepted', 'open']);
    db.close();
  });

  it('④幂等：连跑两遍，第二遍 no-op', () => {
    const db = sugDb();
    addSug(db, 404, 'dismissed');
    addSug(db, 404, 'open');
    expect(backfillSuggestionSuppression(db)).toBe(1);
    const snap = statusOf(db, 404);
    expect(backfillSuggestionSuppression(db), '并存态已消失 → 后续 boot no-op').toBe(0);
    expect(statusOf(db, 404)).toEqual(snap);
    db.close();
  });

  it('⑤用户场景端到端（降级形态）：报修 subject 的遗留 open 行回填后计数=0', () => {
    // 降级说明（任务书预批）：本文件 legacy fixture 无 calls/mms 等业务表，
    // listWorkbenchTodos 的读侧投影在此库上跑不起来；读侧「dismissed 入抑制
    // 窗口 ⇒ 该 subject 零建议」正反钉由 caseDomainTodo.test.ts（真 initDb
    // fixture）的 dismiss/accepted 两例承担，此处只钉 DB 层遗留态消解。
    const db = sugDb();
    db.prepare(
      `INSERT INTO court_documents (document_name, case_number, status) VALUES ('送达.pdf', '（2026）青6666民初1号', 'completed')`,
    ).run();
    const docId = (db.prepare('SELECT id FROM court_documents LIMIT 1').get() as { id: number }).id;
    addSug(db, docId, 'dismissed'); // 用户历史 N 次忽略
    addSug(db, docId, 'dismissed');
    addSug(db, docId, 'open'); // 忽略循环重产的遗留行
    expect(backfillSuggestionSuppression(db)).toBe(1);
    const openLeft = db
      .prepare(`SELECT COUNT(*) AS c FROM link_suggestion WHERE subject_kind = ? AND subject_id = ? AND status = 'open'`)
      .get(K, docId) as { c: number };
    expect(openLeft.c, '报修对象（被忽略过的建议）不再以 open 形态存在').toBe(0);
    expect(statusOf(db, docId)).toEqual(['dismissed', 'dismissed', 'dismissed']);
    db.close();
  });
});

/* ============================ D11：current_stage 回填 ============================ */

describe('D11：migrateCasesToDomain 回填 cases.current_stage', () => {
  it('有主案号且 case_number.stage 不为 NULL → current_stage 被回填', () => {
    const db = upgradeLegacyDb(true);
    db.close();
    const s = migrateCasesToDomain(dbFile);
    // 旧库 fixture 有 4 个 case，其中 3 个有可解析案号（case4 案号脏）
    // case_number.stage 由 parseCaseNumberParts + stageFromTypeCode 派生
    expect(s.currentStageBackfilled).toBeGreaterThanOrEqual(3);

    const db2 = new Database(dbFile);
    // 验证：有主案号的案件 current_stage 不为 NULL
    const withPrimary = db2
      .prepare(
        `SELECT c.id, c.current_stage, cn.stage AS cn_stage
         FROM cases c
         JOIN case_number cn ON cn.case_id = c.id AND cn.is_primary = 1
         WHERE cn.stage IS NOT NULL`,
      )
      .all() as Array<{ id: number; current_stage: string | null; cn_stage: string }>;
    for (const row of withPrimary) {
      expect(row.current_stage).toBe(row.cn_stage);
    }
    db2.close();
  });

  it('无主案号但 case_type 为 enforcement → current_stage = enforcement', () => {
    const db = upgradeLegacyDb(false);
    // 插入一个无案号、case_type='enforcement' 的案件
    db.prepare(
      `INSERT INTO cases (case_number, case_type, title, status) VALUES (NULL, 'enforcement', '执行案件', 'active')`,
    ).run();
    db.close();
    const s = migrateCasesToDomain(dbFile);
    expect(s.currentStageFallback).toBeGreaterThanOrEqual(1);

    const db2 = new Database(dbFile);
    const row = db2
      .prepare(
        `SELECT current_stage FROM cases WHERE case_type = 'enforcement' AND case_number IS NULL`,
      )
      .get() as { current_stage: string };
    expect(row.current_stage).toBe('enforcement');
    db2.close();
  });

  it('无主案号且 case_type 为 civil → current_stage = pre_litigation', () => {
    const db = upgradeLegacyDb(false);
    db.prepare(
      `INSERT INTO cases (case_number, case_type, title, status) VALUES (NULL, 'civil', '民事诉前', 'active')`,
    ).run();
    db.close();
    migrateCasesToDomain(dbFile);

    const db2 = new Database(dbFile);
    const row = db2
      .prepare(
        `SELECT current_stage FROM cases WHERE case_type = 'civil' AND case_number IS NULL`,
      )
      .get() as { current_stage: string };
    expect(row.current_stage).toBe('pre_litigation');
    db2.close();
  });

  it('幂等：已有 current_stage 的行不被覆盖', () => {
    const db = upgradeLegacyDb(false);
    db.prepare(
      `INSERT INTO cases (case_number, case_type, title, status, current_stage)
       VALUES (NULL, 'civil', '已设阶段', 'active', 'first')`,
    ).run();
    db.close();
    migrateCasesToDomain(dbFile);

    const db2 = new Database(dbFile);
    const row = db2
      .prepare(`SELECT current_stage FROM cases WHERE title = '已设阶段'`)
      .get() as { current_stage: string };
    expect(row.current_stage).toBe('first'); // 未被覆盖为 pre_litigation
    db2.close();
  });
});
