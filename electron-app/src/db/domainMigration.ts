/**
 * T18/M1 领域数据层：cases 一次性重建 + 旧案件数据迁入领域表（PRD v0.4 D7）。
 *
 * 组成：
 *  - applyDomainSchema(db)：initDb() 里执行——13 张新表幂等建表（M4 追加 todo、
 *    ⑩c-1 追加 court_numbers，共 15 表）、
 *    court_documents/court_hearings 新列幂等 ALTER、cases 表一次性重建
 *    （rebuildCasesTableIfLegacy，PRD D7 唯一宪法例外）。
 *  - migrateCasesToDomain()：boot 时（runPostSchemaMigrations，在
 *    migrateDocumentsToCases 之后）执行的存量迁移，幂等可重跑，
 *    仿 caseService.migrateDocumentsToCases 先例。
 *  - insertMergeLog()：merge_log 最小写函数（M1 迁移用不到，M2 起用）。
 *
 * 失败处理（任务书 §3）：单行解析失败不炸整迁移——记日志 + 计数，
 * 返回摘要 {skipped, failed, errors}，boot 层 console.warn。
 */
import { openDb, type DB } from './connection';
import {
  CREATE_CASES_M1_TABLE,
  CASES_M1_INDEXES,
  DOMAIN_CREATE_STATEMENTS,
  DOMAIN_M1_ADD_COLUMNS,
  DOMAIN_M2_ADD_COLUMNS,
  DOMAIN_M2_INDEXES,
  DOMAIN_CASES_ADD_COLUMNS,
  CASES_MIGRATION_BATCH_END,
  CREATE_TODO_TABLE,
  TODO_INDEXES,
  CREATE_COURT_NUMBERS_TABLE,
  COURT_NUMBERS_INDEXES,
  COURT_NUMBERS_ADD_COLUMNS,
  COURT_DOCUMENTS_OCR_ADD_COLUMNS,
  COURT_DOCUMENTS_OCR_ADD_INDEXES,
} from './schema';
import {
  normalizeCaseNumber,
  parseCaseNumberParts,
  stageFromTypeCode,
  type CaseTypeCode,
} from './caseNumber';
import { COURT_SEED_DATA } from './courtSeedData';

/* ========================= cases 一次性重建（PRD D7 例外） ========================= */

/**
 * ⚠⚠ PRD D7 一次性例外说明（2026-09-17 用户拍板；CLAUDE.md 第 4 节同步修订）⚠⚠
 *
 * 冲突：PRD D7 要求 cases 去案号唯一化 + 诉前案件允许零案号，而旧表
 * `case_number TEXT NOT NULL UNIQUE`（schema.ts CREATE_CASES_TABLE）。
 * SQLite 无法对既有列去掉 NOT NULL/UNIQUE（autoindex 不可 DROP），只能重建。
 * 这是「不得删除或重定义旧表」的**唯一**一次豁免，仅限 cases 表、仅限本节
 * 描述的形状变化。
 *
 * 检测幂等（任务书 §2.1）：读 sqlite_master 中 cases 的 CREATE 语句，
 * 仍含 UNIQUE 才重建；重建后的新形状不含 UNIQUE ⇒ 重跑 = no-op，无 marker 表。
 *
 * 执行（事务内，任一步失败整体回滚）：
 *   建 cases_m1（新形状）→ 全量拷贝（列一一对应、id 保留、新列 NULL）→
 *   删旧 → 改名 → 恢复索引。行数校验不等则抛错回滚。
 *
 * ⚠ 外键（2026-09-20 实测修正）：本驱动 better-sqlite3-multiple-ciphers 默认
 *   foreign_keys=ON（与 vanilla better-sqlite3 默认 OFF 不同；connection.ts
 *   只设 WAL+busy_timeout、从不开关 ⇒ 实际一直是 ON）。
 *   call_recordings 有 `REFERENCES cases(id)`，FK 开启时 DROP 旧表整体失败
 *   （用户真实库已触发 SQLITE_CONSTRAINT_FOREIGNKEY，启动崩溃）。
 *   故本函数在事务外显式 `PRAGMA foreign_keys=OFF` 包裹 DROP/RENAME，
 *   finally 恢复原值（PRAGMA foreign_keys 在事务内是 no-op，必须包在
 *   run() 开事务之前/之后）；id 全量保留、子表引用不受影响（受控复现已验证）。
 *
 * 回滚思路（不实现，仅说明）：重建是纯形状变化、数据全量保留；
 * 如需回退，按旧 DDL（NOT NULL UNIQUE）以同样的重建步骤反向拷贝即可，
 * 前提是 case_number 无 NULL 且无重复（旧约束保证了这一点，迁移不改数据）。
 */
export function rebuildCasesTableIfLegacy(db: DB): boolean {
  const master = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cases'")
    .get() as { sql: string | null } | undefined;
  const ddl = master?.sql ?? '';
  // 表不存在（initDb 上方的 CREATE 先建出旧形状，理论上到不了这里）
  // 或已是新形状（无 UNIQUE）→ no-op。
  if (!ddl || !/UNIQUE/i.test(ddl)) return false;

  const before = (
    db.prepare('SELECT COUNT(*) AS c FROM cases').get() as { c: number }
  ).c;

  const run = db.transaction(() => {
    db.exec(CREATE_CASES_M1_TABLE);
    db.exec(`
      INSERT INTO cases_m1 (
        id, case_number, court_name, case_type, stage, title, parties_json,
        status, folder_path, next_hearing_at, created_at, updated_at, closed_at
      )
      SELECT
        id, case_number, court_name, case_type, stage, title, parties_json,
        status, folder_path, next_hearing_at, created_at, updated_at, closed_at
      FROM cases
    `);
    const after = (
      db.prepare('SELECT COUNT(*) AS c FROM cases_m1').get() as { c: number }
    ).c;
    if (after !== before) {
      throw new Error(`cases 重建行数校验失败：${before} → ${after}（回滚）`);
    }
    db.exec('DROP TABLE cases');
    db.exec('ALTER TABLE cases_m1 RENAME TO cases');
    for (const sql of CASES_M1_INDEXES) db.exec(sql);
  });
  // FK=ON（本驱动默认）时 DROP TABLE cases 会被 call_recordings 的外键引用整体
  // 拦截；PRAGMA foreign_keys 事务内为 no-op，必须在 run() 开事务之外关闭，
  // finally 恢复原值（正常路径恢复 ON，不做全局行为变更）。
  const fkPrev = db.pragma('foreign_keys', { simple: true }) as number;
  db.pragma('foreign_keys = OFF');
  try {
    run();
  } finally {
    db.pragma('foreign_keys = ' + (fkPrev ? 1 : 0));
  }
  console.log(`[DB] T18/M1：cases 表已按 PRD D7 一次性重建（${before} 行，id/数据保留）`);
  return true;
}

/* ========================= 接线层入口（initDb 调用） ========================= */

/**
 * initDb() 内的领域 schema 落位：13 新表幂等建表 → 外键列幂等 ALTER →
 * cases 一次性重建。全部可重复执行；真错误（非 duplicate column）照抛，
 * 不允许静默半迁移（与 T5A_ADD_COLUMNS 同纪律）。
 */
export function applyDomainSchema(db: DB): void {
  for (const sql of DOMAIN_CREATE_STATEMENTS) db.exec(sql);
  for (const sql of DOMAIN_M1_ADD_COLUMNS) {
    try {
      db.exec(sql);
    } catch (e) {
      const msg = e && typeof e === 'object' && 'message' in e ? String((e as Error).message) : '';
      if (!/duplicate column name|already exists/i.test(msg)) throw e;
    }
  }
  rebuildCasesTableIfLegacy(db);
  // M2（五切片①a）：cases.close_method / party.merged_into 追加列 + 读投影索引。
  // 放在 cases 重建之后执行，ALTER 目标一定是新形状 cases；同 duplicate 纪律。
  for (const sql of DOMAIN_M2_ADD_COLUMNS) {
    try {
      db.exec(sql);
    } catch (e) {
      const msg = e && typeof e === 'object' && 'message' in e ? String((e as Error).message) : '';
      if (!/duplicate column name|already exists/i.test(msg)) throw e;
    }
  }
  for (const sql of DOMAIN_M2_INDEXES) db.exec(sql);
  // N1（2026-10-28）：cases.created_source 追加列（只 ALTER，**不重建表**——
  // cases 重建是 PRD D7 一次性例外，严禁复用）。同 duplicate 纪律。
  for (const sql of DOMAIN_CASES_ADD_COLUMNS) {
    try {
      db.exec(sql);
    } catch (e) {
      const msg = e && typeof e === 'object' && 'message' in e ? String((e as Error).message) : '';
      if (!/duplicate column name|already exists/i.test(msg)) throw e;
    }
  }
  // N1：存量三档回填（manual / auto / unknown），幂等（`created_source IS NULL` 闸），
  // 紧随列就位执行；每 boot 跑，首跑后恒 0 行。
  const createdSrcRows = backfillCaseCreatedSource(db).filter((r) => r.rows > 0);
  if (createdSrcRows.length) {
    console.log(
      `[DB] cases.created_source 回填：${createdSrcRows.map((r) => `${r.source}=${r.rows}`).join(' ')}`,
    );
  }
  // M4（五切片②a）：todo 物化表（D6：只承载派生待办的 ignore/defer 覆盖 + 手动待办；
  // 派生计算不落缓存）。读写唯一出处 caseDomain.ts（todo:* / link:* / documents:suggestions）。
  db.exec(CREATE_TODO_TABLE);
  for (const sql of TODO_INDEXES) db.exec(sql);
  // ⑩c-1（2026-09-21 设计 §5.3 态 2）：court_numbers 号码级法院绑定。
  // 建表纪律同 todo（幂等 CREATE IF NOT EXISTS + 索引）；court 表在上方
  // DOMAIN_CREATE_STATEMENTS 已建，FK REFERENCES court(id) 有落点。
  db.exec(CREATE_COURT_NUMBERS_TABLE);
  for (const sql of COURT_NUMBERS_INDEXES) db.exec(sql);
  // D14-1（2026-10-21）：court_numbers 扩展字段（法院部门电话/来源文书/置信度等）。
  // 逐条 ALTER + 只吞 duplicate column（沿用上方 DOMAIN_M1/M2 同纪律）；
  // 语句单一出处为 schema.ts 的 COURT_NUMBERS_ADD_COLUMNS。
  for (const sql of COURT_NUMBERS_ADD_COLUMNS) {
    try {
      db.exec(sql);
    } catch (e) {
      const msg = e && typeof e === 'object' && 'message' in e ? String((e as Error).message) : '';
      if (!/duplicate column name|already exists/i.test(msg)) throw e;
    }
  }
  // D14-1：court_documents 的 OCR 列与索引。
  // ⚠ 生产库里 court_documents 的历史建列由 database.js 的私有 newDocColumns 数组执行，
  // 该数组不引用 schema.ts，故 OCR 列若只加进 COURT_DOCUMENTS_ADD_COLUMNS 就只在测试夹具
  // 生效、生产库静默缺列。此处是生产唯一落点是刻意设计（语句仍单一出处＝schema.ts）。
  for (const sql of COURT_DOCUMENTS_OCR_ADD_COLUMNS) {
    try {
      db.exec(sql);
    } catch (e) {
      const msg = e && typeof e === 'object' && 'message' in e ? String((e as Error).message) : '';
      if (!/duplicate column name|already exists/i.test(msg)) throw e;
    }
  }
  for (const sql of COURT_DOCUMENTS_OCR_ADD_INDEXES) db.exec(sql);
  // ⑦-2（2026-09-20 任务书裁决 H）：法院主数据种子（docs/法院信息.xlsx → courtSeedData.ts）。
  // 放在尾部（court 表建表之后）；幂等、手工行不覆盖，详见 seedCourtsFromData。
  //
  // 任务 F（2026-10-24，启动序列）：改走 ensureCourtSeed 的**版本门控**——3710 行
  // INSERT … ON CONFLICT 每次启动实测 49–108 ms（生产 7.2 MB 库冷启 114 ms，
  // 其中种子是 initDb 最大单项）。版本标记命中后直接跳过，稳态启动零种子开销；
  // 未命中/无标记/标记不可解析一律照常种子（fail-open，升级用户首启多付一次）。
  ensureCourtSeed(db);
}

/* ========================= 法院库种子（⑦-2，裁决 H） ========================= */

export interface CourtSeedResult {
  inserted: number;
  /** 与既有行同名冲突（含手工行/二跑）而被 DO NOTHING 跳过的行数 */
  nameConflict: number;
  /** 代字与既有**异名**行 standard_code 冲突而预跳过的行数 */
  codeConflict: number;
}

/**
 * 法院种子数据版本（任务 F，2026-10-24）。
 *
 * 语义：**bump 本常量 = 下一次启动会重跑全量幂等 UPSERT**（ON CONFLICT(name)
 * DO NOTHING 保证既有行不被覆盖，只补新增行/新代字）。
 *  - 1 = 首批 3710 行（docs/法院信息.xlsx，2026-09-20 裁决 G/H）。
 * 改种子内容（courtSeedData.ts）必须同步 +1，否则老库永远拿不到新行。
 */
export const COURT_SEED_VERSION = 1;

/** settings 里记种子版本的键（本文件直接读写库，不经 database.js 的 getSetting 缓存） */
export const COURT_SEED_VERSION_KEY = 'court_seed_version';

/**
 * settings 里记「上次种子后 court 表里 court_seed 行数」的键。
 *
 * 为什么需要它（本卡自查补的防线）：门控前每次启动都跑全量幂等 UPSERT，
 * 顺带自愈「种子行被部分删除」；纯版本门控会让这种丢失永久隐身。
 * 记下实际行数后，每次启动做一次点检（3710 行 COUNT 实测 1.4 ms，仍比
 * 49–108 ms 的全量 UPSERT 便宜两个数量级），行数变少即重跑（幂等，只补缺失行）。
 * 存**实测值**而非常量：种子行可能与用户手工行同名而落得少（ON CONFLICT(name)
 * DO NOTHING），存常量会让这类用户每次启动都白跑一遍种子。
 */
export const COURT_SEED_ROWS_KEY = 'court_seed_rows';

export interface EnsureCourtSeedResult extends CourtSeedResult {
  /** true = 版本命中且行数点检通过，本次未执行种子写入 */
  skipped: boolean;
  /** 读到的版本（无标记/不可解析 = 0） */
  version: number;
  /** 点检到的 court_seed 行数（跳过与重跑都返回实际值） */
  seedRows: number;
}

/** 读 settings 表里的种子标记；表缺失/列缺失/值不可解析一律 0（fail-open 重跑种子）。 */
function readSeedMarker(db: DB, key: string): number {
  try {
    const row = db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(key) as { value: string | null } | undefined;
    const n = Number(row?.value);
    return Number.isFinite(n) ? n : 0;
  } catch {
    // 测试夹具可能只建领域表、没有 settings 表：当作未种子（fail-open）
    return 0;
  }
}

/** 写种子标记。⚠ 直接 SQL 写库：这两个键**不经** database.js 的 getSetting 缓存读，
 *  故不需失效那份快照（该缓存的失效纪律见 database.js getSetting 上方注释；
 *  若将来有人用 getSetting 读它们，必须改为经 setSetting 写入）。 */
function writeSeedMarker(db: DB, key: string, value: number): void {
  try {
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
      key,
      String(value),
    );
  } catch (e) {
    // 标记写不进去不影响数据正确性（下次启动多跑一次幂等种子），只留痕
    console.warn(
      '[DB] ⑦ 法院库种子标记写入失败（下次启动将重跑种子）:',
      e instanceof Error ? e.message : String(e),
    );
  }
}

/**
 * 启动门控的法院种子：版本命中且行数点检通过才跳过，否则跑 seedCourtsFromData 并落标记。
 *
 * 为什么值得门控（任务 F 实测，2026-10-24，7.2 MB 生产库副本）：
 *  - initDb() 冷启 297 ms / 热启 80 ms，其中 seedCourtsFromData 二跑恒 49–108 ms
 *    （3710 行逐行 ON CONFLICT 探测）⇒ 稳态启动的最大单项固定开销；
 *  - 门控后稳态启动降到「一次 settings 读 + 一次 court_seed 行数点检」
 *    （实测 initDb 热启 80 ms → 27–36 ms）。
 *
 * **门控不得掩盖数据丢失**（本卡自查补的防线）：版本标记只证明「曾经种过」，
 * 不证明「现在还在」。court 表被误清空或部分删除而标记仍在时，纯版本门控会让
 * 法院库缺行且零告警。故命中版本后仍比对一次实际行数（`court_seed` 来源）：
 *  - 实际 ≥ 记录值 → 跳过（正常稳态）；
 *  - 实际 < 记录值 → 视为种子丢失，照常重跑（幂等 UPSERT，只补缺失行；
 *    手工行与既有种子行都不被覆盖）。
 *
 * 失败纪律：读标记失败 → 照常种子（数据正确性优先于启动快）；种子抛错 → 不写
 * 标记、异常照抛（initDb 的既有崩溃可见性不变）；标记写失败 → 只 warn。
 */
export function ensureCourtSeed(db: DB): EnsureCourtSeedResult {
  const version = readSeedMarker(db, COURT_SEED_VERSION_KEY);
  const expectedRows = readSeedMarker(db, COURT_SEED_ROWS_KEY);
  const actualRows = countSeedCourts(db);
  if (version >= COURT_SEED_VERSION && expectedRows > 0 && actualRows >= expectedRows) {
    return {
      skipped: true,
      version,
      seedRows: actualRows,
      inserted: 0,
      nameConflict: 0,
      codeConflict: 0,
    };
  }
  const res = seedCourtsFromData(db);
  const rowsAfter = countSeedCourts(db);
  writeSeedMarker(db, COURT_SEED_VERSION_KEY, COURT_SEED_VERSION);
  writeSeedMarker(db, COURT_SEED_ROWS_KEY, rowsAfter);
  console.log(
    `[DB] ⑦ 法院库种子版本 ${version} → ${COURT_SEED_VERSION} 已应用` +
      `（新增 ${res.inserted} 行，court_seed 共 ${rowsAfter} 行）`,
  );
  return { skipped: false, version, seedRows: rowsAfter, ...res };
}

/** court 表中种子来源行数（点检用；表缺失视为 0 ⇒ 触发种子自愈）。 */
function countSeedCourts(db: DB): number {
  try {
    const row = db
      .prepare("SELECT COUNT(*) AS c FROM court WHERE created_source = 'court_seed'")
      .get() as { c: number } | undefined;
    return row?.c ?? 0;
  } catch {
    return 0;
  }
}

/**
 * 将 COURT_SEED_DATA（name, standard_code, level, region, address）幂等写入 court 主数据表。
 *
 * 语义（任务书 ⑥⑦ 裁决 H）：
 *  - 单事务逐行 `INSERT … ON CONFLICT(name) DO NOTHING`：同名既有行（手工 'manual' /
 *    'legacy-migration' / 'court_seed' 等）一律原样保留、不覆盖；二跑 = 全冲突零写入。
 *  - 预查 standard_code 冲突跳过（偏差 ⑦-b1，报 James 终裁）：裁决 H 的 SQL 只挡 name
 *    冲突，但 idx_court_standard_code 是**部分唯一索引**——若库内已有异名行占用某代字
 *    （用户曾在法院库手工建过同名代字的法院），ON CONFLICT(name) 挡不住 ⇒
 *    SQLITE_CONSTRAINT 炸整个种子事务 ⇒ initDb 抛错、启动崩溃。预检把该死角转成
 *    「跳过该行」（种子内部代字已首见保留=3598 唯一，同事务内无自撞，只需防撞既有行）。
 *  - 3710 行单事务实测数十 ms 级，initDb 同步段安全（无 IO、无网络）。
 */
export function seedCourtsFromData(db: DB): CourtSeedResult {
  // code → 占用行 name：仅被**异名**行占用才算冲突（同名行占用交给 ON CONFLICT(name)
  // 记 nameConflict，二跑幂等计数不失真）。
  const codeOwners = new Map<string, string>(
    (
      db
        .prepare('SELECT standard_code, name FROM court WHERE standard_code IS NOT NULL')
        .all() as Array<{ standard_code: string; name: string }>
    ).map((r) => [r.standard_code, r.name]),
  );
  const insert = db.prepare(
    `INSERT INTO court (name, level, standard_code, region, address, created_source)
     VALUES (?, ?, ?, ?, ?, 'court_seed') ON CONFLICT(name) DO NOTHING`,
  );
  const runAll = db.transaction(() => {
    const res = { inserted: 0, nameConflict: 0, codeConflict: 0 };
    for (const [name, code, level, region, address] of COURT_SEED_DATA) {
      if (code !== null) {
        const owner = codeOwners.get(code);
        if (owner !== undefined && owner !== name) {
          res.codeConflict += 1;
          continue;
        }
      }
      const info = insert.run(name, level, code, region, address);
      if (info.changes > 0) {
        res.inserted += 1;
        if (code !== null) codeOwners.set(code, name);
      } else {
        res.nameConflict += 1;
      }
    }
    return res;
  });
  const out = runAll();
  if (out.inserted > 0 || out.codeConflict > 0) {
    console.log(
      `[DB] ⑦ 法院库种子：新增 ${out.inserted} 行（同名跳过 ${out.nameConflict}，代字冲突跳过 ${out.codeConflict}）`,
    );
  }
  return out;
}

/* ==================== 建议抑制遗留态回填（C-2，2026-09-22） ==================== */

/**
 * 「规则建议忽略按钮空操作」bug（2026-09-22 用户报修，抑制窗口契约已同日修复）
 * 的存量遗留态一次性幂等回填：旧幂等窗口只挡 open，用户每点一次「忽略」后的
 * 自拉重算即产新 open 行 ⇒ 已报修真实库内同 subject 大概率「N dismissed + 1 open」
 * 并存，升级后不处置则用户仍看到被忽略过的建议（报修对象升级后仍现＝修复观感失效）。
 *
 * 零误伤论证：全仓 open 行唯一生产者 = caseDomain.persistRuleSuggestions（唯一 INSERT
 * 点），且它只在「源仍命中且该 subject 无 open 行」时产 ⇒ 与同 subject dismissed 行
 * 并存的 open 行 100% 是忽略循环产物；翻成 dismissed 是恢复用户最近一次显式意图，
 * 非代用户决策。accepted+open 并存（采纳后源条件真重现）不在射程——相关子查询只认
 * dismissed。自引用安全：被翻行 status='open'，不会命中子查询的 d.status='dismissed'。
 *
 * 幂等：首跑后并存态消失，后续 boot 恒 0 行（no-op）。返回受影响行数供调用方记日志。
 */
export function backfillSuggestionSuppression(db: DB): number {
  return db
    .prepare(
      `UPDATE link_suggestion
          SET status = 'dismissed'
        WHERE status = 'open'
          AND EXISTS (
            SELECT 1 FROM link_suggestion d
             WHERE d.subject_kind = link_suggestion.subject_kind
               AND d.subject_id = link_suggestion.subject_id
               AND d.status = 'dismissed'
          )`,
    )
    .run().changes;
}

/**
 * N1（2026-10-28）：存量 cases 的 created_source 一次性幂等回填。
 *
 * 三档判定（顺序即优先级，全部用 `created_source IS NULL` 幂等闸）：
 *  1. `folder_path IS NULL` ⇒ `manual`——生产 40 行中恰 1 行（用户 2026-10-28 手动建档）。
 *     **该代理谓词只用于本次回填**：folder_path 是 caseService.UPDATABLE_FIELDS 里
 *     可被用户改写的人工字段，运行期判别一律读 created_source 列本身（卡文口径）。
 *  2. `created_at > CASES_MIGRATION_BATCH_END` ⇒ `auto`——晚于迁移批的行是真·自动归案
 *     （迁移批之后的 created_at 由 insertCaseRowOnDb/legacyUpsertCase 写 nowIso）。
 *  3. 其余 ⇒ `unknown`——迁移批内 30 行：真实建案时刻不可恢复，宁缺勿谎
 *     （时间线 case_created 事件对 unknown 不出，见 caseDomain.collectCaseEvents）。
 *
 * 幂等：三条 UPDATE 都带 `created_source IS NULL`，第二遍 0 行（migrate 重跑零变化）。
 * 返回 [{档位, 行数}]，boot 层据此打一行日志。
 */
export function backfillCaseCreatedSource(db: DB): Array<{ source: string; rows: number }> {
  const manual = db
    .prepare(
      `UPDATE cases SET created_source = 'manual'
        WHERE created_source IS NULL AND folder_path IS NULL`,
    )
    .run().changes;
  const auto = db
    .prepare(
      `UPDATE cases SET created_source = 'auto'
        WHERE created_source IS NULL
          AND created_at > ?`,
    )
    .run(CASES_MIGRATION_BATCH_END).changes;
  const unknown = db
    .prepare(
      `UPDATE cases SET created_source = 'unknown'
        WHERE created_source IS NULL`,
    )
    .run().changes;
  return [
    { source: 'manual', rows: manual },
    { source: 'auto', rows: auto },
    { source: 'unknown', rows: unknown },
  ];
}

/* ========================= 存量迁移 migrateCasesToDomain ========================= */

/**
 * 旧 parties_json.role → membership.side 映射。
 * 取值集合以代码现状 grep 为准（任务书 §3.2）：
 *  - 旧 role 值的唯一来源是 CaseDetailDrawer.vue（①b 已删）的 partiesJson() UI 写（恒写 'unknown'）；ensure 族路径为存量值纯透传复制、非角色值生产者；
 *  - types.d.ts:284 允许 'plaintiff' | 'defendant' | 'third_party' | 'unknown' | string；
 *  - 兼容直接编辑/外部导入的中文值与代理人角色（代理人无"方"，side=NULL，
 *    与本人挂接是 M2 的 agent_representation 工作）。
 * 未列出的一切取值 ⇒ NULL（不猜）。
 */
export const LEGACY_ROLE_TO_SIDE: Record<string, 'plaintiff' | 'defendant' | 'third_party' | null> = {
  plaintiff: 'plaintiff',
  原告: 'plaintiff',
  defendant: 'defendant',
  被告: 'defendant',
  third_party: 'third_party',
  第三人: 'third_party',
  agent: null,
  代理人: null,
  委托诉讼代理人: null,
  诉讼代理人: null,
  unknown: null,
};

/** 旧 cases.stage（CaseStage 枚举）→ case_court.proceeding 粗映射（任务书 §3.3） */
const PROCEEDING_FROM_LEGACY_STAGE: Record<string, string | null> = {
  first_trial: '一审',
  second_trial: '二审',
  retrial: '再审',
  enforcement: '执行',
  preservation: '保全执行',
  other: null,
  unknown: null,
};

export function legacyRoleToSide(role: string | null | undefined): 'plaintiff' | 'defendant' | 'third_party' | null {
  if (role === null || role === undefined) return null;
  const key = String(role).trim();
  return Object.prototype.hasOwnProperty.call(LEGACY_ROLE_TO_SIDE, key)
    ? LEGACY_ROLE_TO_SIDE[key]
    : null;
}

export interface DomainMigrationSummary {
  /** 扫过的旧 cases 行数 */
  casesScanned: number;
  /** 新建 case_number 行数 */
  caseNumbersCreated: number;
  partiesCreated: number;
  partiesReused: number;
  membershipsCreated: number;
  courtsCreated: number;
  caseCourtsCreated: number;
  docBackfilled: number;
  hearingBackfilled: number;
  /** 从主案号 case_number.stage 回填 cases.current_stage 的行数 */
  currentStageBackfilled: number;
  /** 无主案号但按 case_type 兜底给默认阶段的行数 */
  currentStageFallback: number;
  /** cases 表新增 alias 列是否成功 */
  aliasColumnAdded: boolean;
  skipped: number;
  failed: number;
  /** 单行失败明细（最多留 50 条），boot 层 console.warn */
  errors: string[];
}

function emptySummary(): DomainMigrationSummary {
  return {
    casesScanned: 0,
    caseNumbersCreated: 0,
    partiesCreated: 0,
    partiesReused: 0,
    membershipsCreated: 0,
    courtsCreated: 0,
    caseCourtsCreated: 0,
    docBackfilled: 0,
    hearingBackfilled: 0,
    currentStageBackfilled: 0,
    currentStageFallback: 0,
    aliasColumnAdded: false,
    skipped: 0,
    failed: 0,
    errors: [],
  };
}

interface LegacyCaseRow {
  id: number;
  case_number: string | null;
  court_name: string | null;
  stage: string | null;
  parties_json: string | null;
}

/**
 * 存量迁移（幂等可重跑，重跑 = 0 变更）：
 *  1) 旧 cases 行 → case_number（is_primary=1，四要素 + stage 由代字派生，
 *     court_id 由代字在 court 主数据 standard_code 里精确命中才写——旧迁移
 *     建的法院 standard_code=NULL，故 M1 阶段普遍为 NULL，M2 补）；
 *  2) parties_json → party（姓名建**未验证主体** kind=NULL，D7/D1 口径；
 *     同名未验证主体跨案件复用，**不自动并档**）+ party_membership；
 *  3) court_name → court（归一名精确查，缺则建 created_source='legacy-migration'）
 *     + case_court（is_current=1，proceeding 由旧 stage 粗映射）；
 *  4) 回填 court_documents / court_hearings.case_number_id
 *     （按 normalizeCaseNumber 同函数归一串精确匹配）。
 *
 * 全程单事务：任一步真失败整体回滚（与 migrateDocumentsToCases 同纪律）；
 * 单行数据脏（parties_json 不可解析等）只计数不抛出。
 */
export function migrateCasesToDomain(dbPath?: string): DomainMigrationSummary {
  const db = openDb(dbPath);
  try {
    const summary = emptySummary();
    const runAll = db.transaction(() => {
      migrateOnDb(db, summary);
    });
    runAll();
    return summary;
  } finally {
    db.close();
  }
}

function migrateOnDb(db: DB, s: DomainMigrationSummary): void {
  const cases = db
    .prepare('SELECT id, case_number, court_name, stage, parties_json FROM cases ORDER BY id ASC')
    .all() as LegacyCaseRow[];
  s.casesScanned = cases.length;

  // 本轮缓存：避免同名字号反复查询（进程内即失效，重跑靠查库幂等）
  const partyCache = new Map<string, number>();
  const courtCache = new Map<string, number>();

  const insertCaseNumber = db.prepare(
    `INSERT INTO case_number
       (case_id, case_number, year, court_code, type_code, seq_no, stage, court_id, is_primary)
     VALUES (@case_id, @case_number, @year, @court_code, @type_code, @seq_no, @stage, @court_id, 1)`,
  );
  const findCaseNumber = db.prepare('SELECT id, case_id FROM case_number WHERE case_number = ?');
  const findPartyByName = db.prepare(
    'SELECT id FROM party WHERE name = ? AND kind IS NULL AND normalized_id_number IS NULL',
  );
  const insertParty = db.prepare(
    `INSERT INTO party (kind, name, created_source) VALUES (NULL, ?, 'legacy-migration')`,
  );
  const findMembership = db.prepare(
    'SELECT id FROM party_membership WHERE case_id = ? AND party_id = ?',
  );
  const nextSideIndex = db.prepare(
    `SELECT COALESCE(MAX(side_index), 0) + 1 AS n FROM party_membership
      WHERE case_id = ? AND IFNULL(side, '') = ?`,
  );
  const insertMembership = db.prepare(
    `INSERT INTO party_membership (case_id, party_id, side, side_index, joined_via)
     VALUES (?, ?, ?, ?, 'legacy-migration')`,
  );
  const findCourtByName = db.prepare('SELECT id FROM court WHERE name = ?');
  const insertCourt = db.prepare(
    `INSERT INTO court (name, created_source) VALUES (?, 'legacy-migration')`,
  );
  const findCaseCourt = db.prepare('SELECT id FROM case_court WHERE case_id = ? AND court_id = ?');
  const demoteCurrent = db.prepare(
    `UPDATE case_court SET is_current = 0, valid_to = datetime('now')
      WHERE case_id = ? AND is_current = 1 AND court_id <> ?`,
  );
  const insertCaseCourt = db.prepare(
    `INSERT INTO case_court (case_id, court_id, proceeding, is_current, source)
     VALUES (?, ?, ?, 1, 'legacy-migration')`,
  );
  const listCourtsForResolve = db.prepare('SELECT id, standard_code FROM court');
  const pushError = (caseId: number, e: unknown) => {
    s.failed += 1;
    if (s.errors.length < 50) {
      s.errors.push(`case#${caseId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  for (const c of cases) {
    try {
      // —— 1) 案号 → case_number ——
      const num = normalizeCaseNumber(c.case_number);
      if (num) {
        const hit = findCaseNumber.get(num) as { id: number; case_id: number } | undefined;
        if (!hit) {
          const parts = parseCaseNumberParts(num);
          let courtId: number | null = null;
          if (parts.matched && parts.courtCode) {
            const rows = listCourtsForResolve.all() as Array<{
              id: number;
              standard_code: string | null;
            }>;
            const ids = rows
              .filter((r) => r.standard_code === parts.courtCode)
              .map((r) => r.id);
            if (ids.length === 1) courtId = ids[0];
          }
          insertCaseNumber.run({
            case_id: c.id,
            case_number: num,
            year: parts.year,
            court_code: parts.courtCode,
            type_code: parts.matched ? parts.typeCode : ('other' as CaseTypeCode),
            seq_no: parts.seqNo,
            stage: stageFromTypeCode(parts.matched ? parts.typeCode : 'other'),
            court_id: courtId,
          });
          s.caseNumbersCreated += 1;
        } else {
          s.skipped += 1; // 幂等重跑（或案号串已被别的案件占用——留 M2 归属调整）
        }
      } else {
        s.skipped += 1; // 诉前/空案号：不造虚拟案号（PRD §2.2 不变量 2）
      }

      // —— 2) parties_json → party + party_membership ——
      // 本步失败只吞本步：脏 JSON 不能让同行的法院迁移（步骤 3）也被跳过；
      // 外层 catch 仅兜步骤 1/3 与不可预期异常。
      const rawParties = c.parties_json ? String(c.parties_json).trim() : '';
      if (rawParties && rawParties !== '[]') {
        try {
          const parsed: unknown = JSON.parse(rawParties);
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              const name =
                item && typeof item === 'object'
                  ? String((item as { name?: unknown }).name ?? '').trim()
                  : '';
              if (!name) continue;
              let partyId = partyCache.get(name);
              if (partyId === undefined) {
                const found = findPartyByName.get(name) as { id: number } | undefined;
                if (found) {
                  partyId = found.id;
                  s.partiesReused += 1;
                } else {
                  partyId = Number(insertParty.run(name).lastInsertRowid);
                  s.partiesCreated += 1;
                }
                partyCache.set(name, partyId);
              }
              if (!findMembership.get(c.id, partyId)) {
                const role =
                  item && typeof item === 'object'
                    ? ((item as { role?: unknown }).role as string | undefined)
                    : undefined;
                const side = legacyRoleToSide(role);
                const idx = (nextSideIndex.get(c.id, side ?? '') as { n: number }).n;
                insertMembership.run(c.id, partyId, side, idx);
                s.membershipsCreated += 1;
              } else {
                s.skipped += 1;
              }
            }
          } else {
            s.failed += 1;
            if (s.errors.length < 50) s.errors.push(`case#${c.id}: parties_json 不是数组`);
          }
        } catch (e) {
          pushError(c.id, e); // 脏 JSON → 记 failed，继续步骤 3
        }
      }

      // —— 3) court_name → court + case_court ——
      const courtName = c.court_name ? String(c.court_name).trim() : '';
      if (courtName) {
        let courtId = courtCache.get(courtName);
        if (courtId === undefined) {
          const found = findCourtByName.get(courtName) as { id: number } | undefined;
          if (found) {
            courtId = found.id;
          } else {
            courtId = Number(insertCourt.run(courtName).lastInsertRowid);
            s.courtsCreated += 1;
          }
          courtCache.set(courtName, courtId);
        }
        if (!findCaseCourt.get(c.id, courtId)) {
          demoteCurrent.run(c.id, courtId);
          insertCaseCourt.run(c.id, courtId, PROCEEDING_FROM_LEGACY_STAGE[c.stage ?? ''] ?? null);
          s.caseCourtsCreated += 1;
        } else {
          s.skipped += 1;
        }
      }
    } catch (e) {
      pushError(c.id, e);
    }
  }

  // —— 4) 回填 court_documents / court_hearings.case_number_id ——
  const byNumber = new Map<string, number>();
  for (const r of db.prepare('SELECT id, case_number FROM case_number').all() as Array<{
    id: number;
    case_number: string;
  }>) {
    byNumber.set(normalizeCaseNumber(r.case_number), r.id);
  }
  const backfill = (
    table: 'court_documents' | 'court_hearings',
    key: 'docBackfilled' | 'hearingBackfilled',
  ) => {
    const rows = db
      .prepare(
        `SELECT id, case_number FROM ${table}
          WHERE case_number_id IS NULL AND case_number IS NOT NULL AND case_number <> ''`,
      )
      .all() as Array<{ id: number; case_number: string }>;
    const upd = db.prepare(`UPDATE ${table} SET case_number_id = ? WHERE id = ?`);
    for (const r of rows) {
      const cnId = byNumber.get(normalizeCaseNumber(r.case_number));
      if (cnId === undefined) {
        s.skipped += 1;
        continue;
      }
      upd.run(cnId, r.id);
      s[key] += 1;
    }
  };
  backfill('court_documents', 'docBackfilled');
  backfill('court_hearings', 'hearingBackfilled');

  // —— 5) 回填 cases.current_stage（D11 修复：阶段筛选失效根因）——
  // 旧迁移未回填 current_stage，导致所有旧案件该字段为 NULL。
  // 步骤 A：从主案号 case_number.stage 回填（精确来源）；幂等：只处理 IS NULL。
  const stageResult = db
    .prepare(
      `UPDATE cases
          SET current_stage = (
            SELECT cn.stage FROM case_number cn
            WHERE cn.case_id = cases.id AND cn.is_primary = 1 AND cn.stage IS NOT NULL
          )
        WHERE current_stage IS NULL
          AND EXISTS (
            SELECT 1 FROM case_number cn
            WHERE cn.case_id = cases.id AND cn.is_primary = 1 AND cn.stage IS NOT NULL
          )`,
    )
    .run();
  s.currentStageBackfilled = stageResult.changes;

  // 步骤 B：兜底——无主案号但有 case_type 的案件，给默认阶段。
  // enforcement → 'enforcement'；civil/criminal → 'pre_litigation'；其余 → 'other'。
  const fallbackResult = db
    .prepare(
      `UPDATE cases SET current_stage = CASE
          WHEN case_type = 'enforcement' THEN 'enforcement'
          WHEN case_type IN ('civil', 'criminal') THEN 'pre_litigation'
          ELSE 'other'
        END
        WHERE current_stage IS NULL`,
    )
    .run();
  s.currentStageFallback = fallbackResult.changes;

  // —— 6) cases 表新增 alias 列（D12-1：案件别名）——
  // 幂等：列已存在时 ALTER 抛错，catch 跳过。
  try {
    db.exec('ALTER TABLE cases ADD COLUMN alias TEXT');
    s.aliasColumnAdded = true;
  } catch {
    // 列已存在 → 幂等跳过
  }
}

/* ========================= merge_log 最小写函数（M2 起用） ========================= */

/**
 * 写一条合并审计（party/court/case 同构）。撤销 = 置 reverted_at，不删行。
 * M1 迁移本身不产生合并（不自动并档，任务书 §3.2），本函数供 M2 并档服务调用。
 */
export function insertMergeLog(
  db: DB,
  entry: {
    // 'case_number'：M2 case:numberReassign 的归属调整审计（五切片①a，任务书 §2）
    kind: 'party' | 'court' | 'case' | 'case_number';
    fromId: number;
    toId: number;
    reason?: string;
    createdBy?: string;
  },
): number {
  const info = db
    .prepare(
      `INSERT INTO merge_log (kind, from_id, to_id, reason, created_by)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(entry.kind, entry.fromId, entry.toId, entry.reason ?? null, entry.createdBy ?? 'manual');
  return Number(info.lastInsertRowid);
}
