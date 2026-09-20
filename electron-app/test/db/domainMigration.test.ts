/**
 * T18/M1 领域数据层迁移测试（任务书 §6 验收）：
 *  - 空库 / 旧库（存量 cases+parties_json+court_name）/ 重跑 三态；
 *  - cases 一次性重建的数据等价断言（行数 / case_number 集合 / 每行 id，§2.3）；
 *  - 13 新表关键约束钉桩（部分唯一语义，§1）；
 *  - 旧 cases 读路径在新形状上的行为回归（红线 5）。
 * 零 electron / 零网络：全部走临时库。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import {
  applyDomainSchema,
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
