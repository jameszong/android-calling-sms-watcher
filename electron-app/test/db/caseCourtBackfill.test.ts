/**
 * 卡⑨（2026-09-20 夜终裁 + 裁决 C-⑨，交付 4-1）案件法院两级回填测试。
 *
 * 模式 = test/db/courtBackfill.test.ts（卡⑧）：vi.mock('electron') + 真 initDb +
 * 真 SQL 临时库，零网络零设备零用户真库。行用直插 SQL（case_court 三形态=
 * 手动/legacy/代字 的存量形状只能直插复现，见任务书 §1.2 末条反例通路）。
 * 注意：initDb→applyDomainSchema 尾部含 3710 行法院种子——本文件插入的测试法院
 * 用「甲城/乙城/天都市青川区…」式虚构名（种子库不致冲突），二级裁决 D 中 ① name
 * 精确即命中，不落入 ③ 包含段，对种子全表零敏感；一级裁决 C-⑨ 则**故意用种子
 * 真行**（云0102=昆明市五华区人民法院，seed 实测存在且非重复/非全名代字）钉
 * 「standard_code 精确匹配」真链路。
 *
 * 覆盖（§4-4 清单）：
 *  - extractCourtCandidates 表驱动（二级抽取）：【】前缀 / 正文中段全名 / 简称
 *    0 候选 / 多候选同法院去重保序 / 两法院 / 零候选 / 最大左吞 / 后缀变体 /
 *    【法院】裸词 / 空串 null undefined；
 *  - resolveKnownCourt 表驱动（二级解析）：name 精确 / alias 精确 / name 优先 /
 *    包含唯一（双向各一）/ 包含多命中→null / 0 命中→null / 空候选→null；
 *  - extractCodeCandidate 表驱动（一级抽取，复用 parseCaseNumberParts）：
 *    合法代字 / 无括号裸串 0 代字 / 不合式串 / 空 / null；
 *  - resolveCourtByCode 表驱动（一级解析，恒 ≤1 无歧义）：命中 / 未命中 / 空代字；
 *  - 接线 (a)–(h)：(a) 一级未命中（案号无代字）+二级命中三处落值 source=
 *    'sms-backfill' (b) 歧义（兼钉「有代字但未匹配=非终态」仍走二级） (c) noSource
 *    + unmatched (d) 二跑幂等（一二级各一案） (e) sms 已删不炸 (f) 三形态不触碰
 *    (g) 一级命中 source='case-number' updatedByCode=1 (h) 一级命中+短信含另一
 *    法院→一级胜出。
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import {
  extractCourtCandidates,
  extractCodeCandidate,
  resolveCourtByCode,
  resolveKnownCourt,
  backfillCaseCourtsFromSms,
} from '../../src/db/courtBackfill';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-casecourt-backfill-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

const dbFile = path.join(tmpDir, 'android_monitor.db');

// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const dbMod: { initDb: () => void } = await import('../../src/database.js');
// connection.ts 生产路径惰性取 userData（ESM 的 vi.mock 拦不住），显式注入临时库
// （courtBackfill.test.ts ⑧ 先例）。被测函数一律显式传 dbFile，双保险指向同一测试库。
const conn = await import('../../src/db/connection');
conn.setTestDbPath(dbFile);

type SqliteDb = InstanceType<typeof Database>;

function open(): SqliteDb {
  return new Database(dbFile);
}

function q<T>(sql: string, ...params: unknown[]): T[] {
  const db = open();
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

function g<T>(sql: string, ...params: unknown[]): T | undefined {
  const db = open();
  try {
    return db.prepare(sql).get(...params) as T | undefined;
  } finally {
    db.close();
  }
}

function x(sql: string, ...params: unknown[]): void {
  const db = open();
  try {
    db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

/* ==================== 接线测试夹具（直插，域形状精确构造） ==================== */

/** 二级候选法院：虚构名（不与 3710 种子冲突），standard_code=NULL（不进一级 Map） */
function insertCourt(name: string): number {
  const db = open();
  try {
    return Number(db.prepare('INSERT INTO court (name) VALUES (?)').run(name).lastInsertRowid);
  } finally {
    db.close();
  }
}

/** 建「无主案号行/无 case_court 行」的裸案件（court_name 缓存列同步置 NULL） */
function insertCase(num: string): number {
  const db = open();
  try {
    return Number(
      db.prepare('INSERT INTO cases (case_number, court_name) VALUES (?, NULL)').run(num)
        .lastInsertRowid,
    );
  } finally {
    db.close();
  }
}

function insertPrimaryNumber(caseId: number, num: string, courtId: number | null): number {
  const db = open();
  try {
    return Number(
      db
        .prepare('INSERT INTO case_number (case_id, case_number, court_id, is_primary) VALUES (?, ?, ?, 1)')
        .run(caseId, num, courtId).lastInsertRowid,
    );
  } finally {
    db.close();
  }
}

function insertSms(id: number, content: string): void {
  x("INSERT INTO sms (id, time, direction, number, content) VALUES (?, '2026-05-01 10:00:00', 1, '12368', ?)", id, content);
}

function insertDoc(id: number, smsId: number | null, caseId: number): void {
  x(
    "INSERT INTO court_documents (id, sms_id, document_name, case_id, status) VALUES (?, ?, '回填测试文书.pdf', ?, 'completed')",
    id,
    smsId,
    caseId,
  );
}

function insertCaseCourtCurrent(caseId: number, courtId: number, source: string): void {
  x(
    "INSERT INTO case_court (case_id, court_id, proceeding, is_current, valid_from, source) VALUES (?, ?, NULL, 1, '2026-01-01 08:00:00', ?)",
    caseId,
    courtId,
    source,
  );
}

beforeAll(() => {
  dbMod.initDb();
});

afterEach(() => {
  const db = open();
  try {
    db.exec('DELETE FROM case_court');
    db.exec('DELETE FROM court_alias');
    db.exec('DELETE FROM case_number');
    db.exec('DELETE FROM cases');
    db.exec('DELETE FROM sms');
    db.exec('DELETE FROM court_documents');
    // 种子行（created_source='court_seed'）保留——initDb 幂等重建成本高；只清本文件插入行
    db.exec("DELETE FROM court WHERE created_source <> 'court_seed'");
  } finally {
    db.close();
  }
});

/* ==================== 二级裁决 C：extractCourtCandidates（纯函数表驱动） ==================== */

describe('extractCourtCandidates（裁决 C：宽松抽取，宁多勿漏）', () => {
  const table: Array<{ name: string; text: string | null | undefined; expect: string[] }> = [
    {
      name: '【】前缀形态：括内机构名整串（courtPdfDownloader.js:326 证明的真实形态）',
      text: '【甲城人民法院】您的电子文书已送达，请查收',
      expect: ['甲城人民法院'],
    },
    {
      name: '正文中段全名（冒号边界）',
      text: '送达机关：甲城人民法院，请及时登录诉讼服务网',
      expect: ['甲城人民法院'],
    },
    {
      name: '简称「××高院」不含后缀词 → 0 候选（裁决权在 D，抽取不误伤）',
      text: '不服判决已上诉至云南高院，等待排期',
      expect: [],
    },
    {
      name: '多候选同法院 → 去重保序只剩一条',
      text: '【甲城人民法院】甲城人民法院向您送达文书',
      expect: ['甲城人民法院'],
    },
    {
      name: '两法院两候选（标点边界）→ 出现序保序',
      text: '原审法院：甲城人民法院，二审法院：乙城人民法院',
      expect: ['甲城人民法院', '乙城人民法院'],
    },
    {
      name: '零候选（验证码短信）',
      text: '您的验证码 123456，5 分钟内有效',
      expect: [],
    },
    {
      name: '空串 → []',
      text: '',
      expect: [],
    },
    {
      name: 'null → []',
      text: null,
      expect: [],
    },
    {
      name: 'undefined → []',
      text: undefined,
      expect: [],
    },
    {
      name: '最大候选串：左侧连续汉字整段吞入（消化交给 D 的包含段）',
      text: '该案已由甲城人民法院受理',
      expect: ['该案已由甲城人民法院'],
    },
    {
      name: '后缀变体抽检（仲裁委员会/知识产权法院；【】非汉字边界→候选干净）',
      text: '【昆明仲裁委员会】已受理；【北京知识产权法院】审理专利案',
      expect: ['昆明仲裁委员会', '北京知识产权法院'],
    },
    {
      name: '【法院】裸词不在后缀表 → 0 候选（后缀表逐字=裁决 C）',
      text: '【法院】传票已送达，请到庭',
      expect: [],
    },
  ];
  for (const t of table) {
    it(t.name, () => {
      expect(extractCourtCandidates(t.text)).toEqual(t.expect);
    });
  }
});

/* ==================== 二级裁决 D：resolveKnownCourt（纯函数表驱动） ==================== */

describe('resolveKnownCourt（裁决 D：严格三段，只连既有行不造行）', () => {
  const M = (entries: Array<[string, number]>) => new Map(entries);

  const table: Array<{
    name: string;
    candidate: string;
    names: Array<[string, number]>;
    aliases: Array<[string, number]>;
    expect: number | null;
  }> = [
    { name: '① court.name 精确', candidate: '甲城人民法院', names: [['甲城人民法院', 11]], aliases: [], expect: 11 },
    { name: '② court_alias.alias 精确', candidate: '丙城人民法院', names: [['乙城人民法院', 21]], aliases: [['丙城人民法院', 21]], expect: 21 },
    { name: '① 优先于 ②（同名同时是别名时取 name 行）', candidate: '甲城人民法院', names: [['甲城人民法院', 11]], aliases: [['甲城人民法院', 99]], expect: 11 },
    { name: '③ 包含唯一（name⊂candidate：候选吞了前缀省份）', candidate: '云南省甲城人民法院', names: [['甲城人民法院', 11]], aliases: [], expect: 11 },
    { name: '③ 包含唯一（candidate⊂name：候选是长名的后缀段）', candidate: '知识产权法院', names: [['北京知识产权法院', 31]], aliases: [], expect: 31 },
    { name: '③ 包含多命中 → null（例：候选「人民法院」盖住两行）', candidate: '人民法院', names: [['甲城人民法院', 11], ['乙城人民法院', 12]], aliases: [], expect: null },
    { name: '③ 0 命中 → null（虚构区划绝不造行）', candidate: '天都市青川区人民法院', names: [['甲城人民法院', 11]], aliases: [], expect: null },
    { name: '空候选 → null', candidate: '', names: [['甲城人民法院', 11]], aliases: [], expect: null },
  ];
  for (const t of table) {
    it(t.name, () => {
      expect(resolveKnownCourt(t.candidate, M(t.names), M(t.aliases))).toBe(t.expect);
    });
  }
});

/* ==================== C-⑨ 一级：extractCodeCandidate / resolveCourtByCode ==================== */

describe('extractCodeCandidate（C-⑨ 一级：主案号串→代字，复用 parseCaseNumberParts）', () => {
  const table: Array<{ name: string; num: string | null | undefined; expect: string }> = [
    { name: '合法标准串 → 代字（与 ensureNumberRowOnDb/迁移同一出处）', num: '（2026）云0111民初2841号', expect: '云0111' },
    { name: '半角括号先归一再解析 → 同代字', num: '(2026)云0102民申9号', expect: '云0102' },
    { name: '无括号裸串（PARTS_RE 不合式）→ \'\'（无代字，非终态、进二级）', num: '民初2352号', expect: '' },
    { name: '空串 → \'\'', num: '', expect: '' },
    { name: 'null → \'\'', num: null, expect: '' },
  ];
  for (const t of table) {
    it(t.name, () => {
      expect(extractCodeCandidate(t.num)).toBe(t.expect);
    });
  }
});

describe('resolveCourtByCode（C-⑨ 一级解析：代字⇄standard_code 精确，恒 ≤1 无歧义）', () => {
  const codes = new Map([
    ['云0111', 1],
    ['云0102', 2],
  ]);
  it('命中：精确返回 id（§1.3 不变量=Map 键唯一⇒恒 ≤1）', () => {
    expect(resolveCourtByCode('云0111', codes)).toBe(1);
  });
  it('未命中 → null（调用方落二级）', () => {
    expect(resolveCourtByCode('甲0001', codes)).toBeNull();
  });
  it('空代字 → null（空串不得作为 Map 键误命中）', () => {
    expect(resolveCourtByCode('', new Map([['', 99]]))).toBeNull();
  });
});

/* ==================== 接线（裁决 A/B/E/F + C-⑨ 两级，(a)–(h)） ==================== */

/** 种子真行（一级链路用）：云0102=昆明市五华区人民法院 */
function seedCourtByCode(code: string): { id: number; name: string } {
  const r = g<{ id: number; name: string }>('SELECT id, name FROM court WHERE standard_code = ?', code);
  if (!r) throw new Error(`种子缺代字行 ${code}（本测试前提破坏）`);
  return r;
}

describe('backfillCaseCourtsFromSms（接线两级，(a)–(h)）', () => {
  it('(a) 一级未命中（案号无代字）+ 二级命中：三处落值且 case_court.source=\'sms-backfill\'', () => {
    const courtA = insertCourt('甲城人民法院');
    const caseId = insertCase('民初2352号'); // 裸串无（年）前缀 → parse 不出代字 → 一级落空
    const numId = insertPrimaryNumber(caseId, '民初2352号', null);
    insertSms(1, '【甲城人民法院】民初2352号 电子文书已送达');
    insertDoc(201, 1, caseId);

    const r = backfillCaseCourtsFromSms(dbFile);
    expect(r).toEqual({
      updated: 1, updatedByCode: 0, updatedBySms: 1,
      casesScanned: 1, ambiguous: 0, noSource: 0, unmatchedCandidates: 0,
    });

    expect(g<{ court_id: number | null }>('SELECT court_id FROM case_number WHERE id = ?', numId)?.court_id).toBe(courtA);
    const ccs = q<{ court_id: number; is_current: number; source: string | null; proceeding: string | null }>(
      'SELECT court_id, is_current, source, proceeding FROM case_court WHERE case_id = ?',
      caseId,
    );
    expect(ccs).toHaveLength(1);
    expect(ccs[0]).toEqual({ court_id: courtA, is_current: 1, source: 'sms-backfill', proceeding: null });
    expect(g<{ court_name: string | null }>('SELECT court_name FROM cases WHERE id = ?', caseId)?.court_name).toBe('甲城人民法院');
  });

  it('(b) 两条短信各指一法院 → 二级 ambiguous 不落值（兼钉：案号带代字但未匹配=非终态，仍走二级）', () => {
    insertCourt('甲城人民法院');
    insertCourt('乙城人民法院');
    const caseId = insertCase('（2026）甲0001民初1号'); // 甲0001 可解析出代字但库无此行
    const numId = insertPrimaryNumber(caseId, '（2026）甲0001民初1号', null);
    insertSms(1, '送达机关：甲城人民法院');
    insertSms(2, '送达机关：乙城人民法院');
    insertDoc(211, 1, caseId);
    insertDoc(212, 2, caseId);

    const r = backfillCaseCourtsFromSms(dbFile);
    expect(r).toEqual({
      updated: 0, updatedByCode: 0, updatedBySms: 0,
      casesScanned: 1, ambiguous: 1, noSource: 0, unmatchedCandidates: 0,
    });
    expect(g<{ court_id: number | null }>('SELECT court_id FROM case_number WHERE id = ?', numId)?.court_id).toBeNull();
    expect(q('SELECT id FROM case_court WHERE case_id = ?', caseId)).toHaveLength(0);
  });

  it('(c) 无后缀短信 → noSource；候选解析 0 命中 → noSource+unmatchedCandidates（绝不造行）', () => {
    const c1 = insertCase('民初2号');
    const n1 = insertPrimaryNumber(c1, '民初2号', null);
    insertSms(1, '【法院】文书已送达');
    insertDoc(221, 1, c1);
    const c2 = insertCase('民初3号');
    const n2 = insertPrimaryNumber(c2, '民初3号', null);
    insertSms(2, '送达机关：天都市青川区人民法院，请查收');
    insertDoc(222, 2, c2);

    const r = backfillCaseCourtsFromSms(dbFile);
    expect(r).toEqual({
      updated: 0, updatedByCode: 0, updatedBySms: 0,
      casesScanned: 2, ambiguous: 0, noSource: 2, unmatchedCandidates: 1,
    });
    for (const n of [n1, n2]) {
      expect(g<{ court_id: number | null }>('SELECT court_id FROM case_number WHERE id = ?', n)?.court_id).toBeNull();
    }
    // 裁决 D 红线：虚构法院名不得被造行
    expect(q('SELECT id FROM court WHERE name = ?', '天都市青川区人民法院')).toHaveLength(0);
  });

  it('(d) 二跑幂等：一二级各回填一案后重跑 → 七字段全 0，current 行不重复', () => {
    const seed = seedCourtByCode('云0102');
    // 二级案
    const c1 = insertCase('民初4号');
    insertPrimaryNumber(c1, '民初4号', null);
    insertSms(1, '送达机关：甲城人民法院');
    insertDoc(231, 1, c1);
    insertCourt('甲城人民法院');
    // 一级案（代字在种子表）
    const c2 = insertCase('（2026）云0102民初1001号');
    insertPrimaryNumber(c2, '（2026）云0102民初1001号', null);
    insertSms(2, '【电子送达】文书已送达，请登录诉讼服务网查看');
    insertDoc(232, 2, c2);

    const r1 = backfillCaseCourtsFromSms(dbFile);
    expect(r1).toEqual({
      updated: 2, updatedByCode: 1, updatedBySms: 1,
      casesScanned: 2, ambiguous: 0, noSource: 0, unmatchedCandidates: 0,
    });

    const r2 = backfillCaseCourtsFromSms(dbFile);
    expect(r2).toEqual({
      updated: 0, updatedByCode: 0, updatedBySms: 0,
      casesScanned: 0, ambiguous: 0, noSource: 0, unmatchedCandidates: 0,
    });
    expect(q('SELECT id FROM case_court WHERE case_id = ? AND is_current = 1', c1)).toHaveLength(1);
    expect(g<{ court_id: number }>('SELECT court_id FROM case_number WHERE case_id = ? AND is_primary = 1', c2)?.court_id).toBe(seed.id);
  });

  it('(e) sms 行已删（ghost sms_id）→ 按空正文处理，不炸', () => {
    const caseId = insertCase('民初5号');
    const numId = insertPrimaryNumber(caseId, '民初5号', null);
    insertDoc(241, 999999, caseId); // 不插 sms 行，只留引用

    const r = backfillCaseCourtsFromSms(dbFile);
    expect(r).toEqual({
      updated: 0, updatedByCode: 0, updatedBySms: 0,
      casesScanned: 1, ambiguous: 0, noSource: 1, unmatchedCandidates: 0,
    });
    expect(g<{ court_id: number | null }>('SELECT court_id FROM case_number WHERE id = ?', numId)?.court_id).toBeNull();
  });

  it('(f) 已有法院三形态（代字有值/手动/legacy）一律不触碰——即使短信含另一可解析法院', () => {
    const courtA = insertCourt('甲城人民法院');
    insertCourt('乙城人民法院');

    // 形态①：主 case_number.court_id 有值（代字派生保护；scope 挡一级+二级双双不进入）
    const c1 = insertCase('（2026）云0102民初6号');
    const n1 = insertPrimaryNumber(c1, '（2026）云0102民初6号', courtA);
    insertSms(1, '送达机关：乙城人民法院');
    insertDoc(251, 1, c1);

    // 形态②：case_court is_current=1 source='manual'（setCaseCourt 活 UI 形状）
    const c2 = insertCase('民初7号');
    const n2 = insertPrimaryNumber(c2, '民初7号', null);
    insertCaseCourtCurrent(c2, courtA, 'manual');
    x("UPDATE cases SET court_name = '甲城人民法院' WHERE id = ?", c2);
    insertSms(2, '送达机关：乙城人民法院');
    insertDoc(252, 2, c2);

    // 形态③：case_court is_current=1 source='legacy-migration'（领域迁移形状）
    const c3 = insertCase('民初8号');
    const n3 = insertPrimaryNumber(c3, '民初8号', null);
    insertCaseCourtCurrent(c3, courtA, 'legacy-migration');
    x("UPDATE cases SET court_name = '甲城人民法院' WHERE id = ?", c3);
    insertSms(3, '送达机关：乙城人民法院');
    insertDoc(253, 3, c3);

    const r = backfillCaseCourtsFromSms(dbFile);
    // 交集谓词：三案全部出 scope → 连 casesScanned 都不计（scope 外按设计不可见）
    expect(r).toEqual({
      updated: 0, updatedByCode: 0, updatedBySms: 0,
      casesScanned: 0, ambiguous: 0, noSource: 0, unmatchedCandidates: 0,
    });

    // 三处断言 × 三形态：court_id / case_court current 行 / court_name 全不变
    expect(g<{ court_id: number | null }>('SELECT court_id FROM case_number WHERE id = ?', n1)?.court_id).toBe(courtA);
    expect(q('SELECT id FROM case_court WHERE case_id = ?', c1)).toHaveLength(0);
    for (const n of [n2, n3]) {
      expect(g<{ court_id: number | null }>('SELECT court_id FROM case_number WHERE id = ?', n)?.court_id).toBeNull();
    }
    for (const c of [c2, c3]) {
      const ccs = q<{ court_id: number; is_current: number; source: string }>(
        'SELECT court_id, is_current, source FROM case_court WHERE case_id = ?',
        c,
      );
      expect(ccs).toHaveLength(1);
      expect(ccs[0]).toMatchObject({ court_id: courtA, is_current: 1 });
      expect(['manual', 'legacy-migration']).toContain(ccs[0].source);
      expect(g<{ court_name: string | null }>('SELECT court_name FROM cases WHERE id = ?', c)?.court_name).toBe('甲城人民法院');
    }
  });

  it('(g) 一级命中：案号代字在 court 表（种子真行）+ 短信不含法院名 → source=\'case-number\'', () => {
    const seed = seedCourtByCode('云0102');
    const caseId = insertCase('（2026）云0102民初1001号');
    const numId = insertPrimaryNumber(caseId, '（2026）云0102民初1001号', null);
    insertSms(1, '【电子送达】文书已送达，请登录诉讼服务网查看'); // 二级零候选也不影响一级
    insertDoc(261, 1, caseId);

    const r = backfillCaseCourtsFromSms(dbFile);
    expect(r).toEqual({
      updated: 1, updatedByCode: 1, updatedBySms: 0,
      casesScanned: 1, ambiguous: 0, noSource: 0, unmatchedCandidates: 0,
    });
    expect(g<{ court_id: number | null }>('SELECT court_id FROM case_number WHERE id = ?', numId)?.court_id).toBe(seed.id);
    const ccs = q<{ court_id: number; source: string; is_current: number }>(
      'SELECT court_id, source, is_current FROM case_court WHERE case_id = ?',
      caseId,
    );
    expect(ccs).toHaveLength(1);
    expect(ccs[0]).toEqual({ court_id: seed.id, is_current: 1, source: 'case-number' });
    expect(g<{ court_name: string | null }>('SELECT court_name FROM cases WHERE id = ?', caseId)?.court_name).toBe(seed.name);
  });

  it('(h) 一级命中 + 短信含另一个可解析法院 → 一级胜出（source=\'case-number\'，短信法院不写入、不产 ambiguous）', () => {
    const seed = seedCourtByCode('云0102');
    const courtB = insertCourt('乙城人民法院');
    const caseId = insertCase('（2026）云0102民初1002号');
    const numId = insertPrimaryNumber(caseId, '（2026）云0102民初1002号', null);
    insertSms(1, '送达机关：乙城人民法院，请查收文书');
    insertDoc(271, 1, caseId);

    const r = backfillCaseCourtsFromSms(dbFile);
    // 一级命中即 continue → 短信根本不进二级解析 ⇒ 无 ambiguous、无 unmatched 计数
    expect(r).toEqual({
      updated: 1, updatedByCode: 1, updatedBySms: 0,
      casesScanned: 1, ambiguous: 0, noSource: 0, unmatchedCandidates: 0,
    });
    expect(g<{ court_id: number | null }>('SELECT court_id FROM case_number WHERE id = ?', numId)?.court_id).toBe(seed.id);
    expect(q('SELECT id FROM case_court WHERE case_id = ? AND court_id = ?', caseId, courtB)).toHaveLength(0);
    const ccs = q<{ source: string; court_id: number }>('SELECT source, court_id FROM case_court WHERE case_id = ? AND is_current = 1', caseId);
    expect(ccs).toEqual([{ source: 'case-number', court_id: seed.id }]);
    expect(g<{ court_name: string | null }>('SELECT court_name FROM cases WHERE id = ?', caseId)?.court_name).toBe(seed.name);
  });
});
