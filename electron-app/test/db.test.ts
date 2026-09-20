/**
 * 数据层（案件 / 文书分类 / 学习规则）测试。
 * 使用 os.tmpdir 下的临时 SQLite，不依赖 electron、网络或真实设备。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { setTestDbPath } from '../src/db/connection.js';
import {
  CREATE_CASES_TABLE,
  CREATE_ARCHIVE_RULES_TABLE,
  CREATE_CASES_INDEXES,
  CREATE_ARCHIVE_RULES_INDEXES,
  COURT_DOCUMENTS_ADD_COLUMNS,
  COURT_DOCUMENTS_ADD_INDEXES,
} from '../src/db/schema.js';
import {
  inferCaseTypeAndStage,
  upsertCaseFromCaseNumber,
  getCaseByNumber,
  listCases,
  updateCase,
  closeCase,
  reopenCase,
  getCaseTimeline,
  migrateDocumentsToCases,
} from '../src/db/caseService.js';
import { rebuildCasesTableIfLegacy } from '../src/db/domainMigration.js';
import {
  sha256File,
  setDocumentClassification,
  relinkDocumentCase,
  getDocumentsGroupedByArchiveItem,
  findDocumentByHash,
  upsertArchiveRule,
  listArchiveRules,
  deleteArchiveRule,
  reclassifyAndLearn,
  backfillDocumentHashesAndClassification,
} from '../src/db/documentService.js';

let tmpDir: string;
let dbFile: string;

function makeTempDb(): string {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-db-test-'));
  const file = path.join(tmpDir, 'test.db');
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE sms (
      id INTEGER PRIMARY KEY AUTOINCREMENT, time TEXT, direction TEXT,
      number TEXT, content TEXT, device_id TEXT, android_id TEXT
    );
    CREATE TABLE court_hearings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, court_name TEXT NOT NULL,
      case_number TEXT NOT NULL, hearing_time TEXT NOT NULL,
      hearing_location TEXT DEFAULT '', notes TEXT DEFAULT '',
      source_type TEXT DEFAULT 'manual', source_sms_id INTEGER,
      source_pdf_path TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE court_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT, sms_id INTEGER, original_url TEXT,
      document_name TEXT, file_path TEXT, file_size INTEGER DEFAULT 0,
      download_time TEXT, status TEXT DEFAULT 'completed',
      case_number TEXT, source_type TEXT DEFAULT 'sms'
    );
  `);
  db.exec(CREATE_CASES_TABLE);
  db.exec(CREATE_ARCHIVE_RULES_TABLE);
  // 模拟 initDb 的真实迁移顺序：先 ALTER 加列（逐条 try/catch 幂等），再建索引
  for (const alter of COURT_DOCUMENTS_ADD_COLUMNS) {
    try {
      db.exec(alter);
    } catch {
      /* 列已存在，幂等 */
    }
  }
  for (const s of [...CREATE_CASES_INDEXES, ...CREATE_ARCHIVE_RULES_INDEXES, ...COURT_DOCUMENTS_ADD_INDEXES]) {
    db.exec(s);
  }
  db.close();
  return file;
}

beforeEach(() => {
  dbFile = makeTempDb();
  setTestDbPath(dbFile);
});

afterEach(() => {
  setTestDbPath(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/* 直接执行 SQL 的测试辅助 */
function execSql(sql: string, ...params: unknown[]) {
  const db = new Database(dbFile);
  try {
    return db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}
function allSql<T = unknown>(sql: string, ...params: unknown[]): T[] {
  const db = new Database(dbFile);
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

describe('inferCaseTypeAndStage', () => {
  const cases: Array<[string, string, string]> = [
    ['（2026）云2504民初1928号', 'civil', 'first_trial'],
    ['（2025）京0105刑初12345号', 'criminal', 'first_trial'],
    ['（2026）黔0221执225号', 'enforcement', 'enforcement'],
    ['（2025）粤0605执保88号', 'civil', 'preservation'],
    ['（2024）沪01民终555号', 'civil', 'second_trial'],
    ['（2025）粤0605行初9号', 'administrative', 'first_trial'],
    ['（2024）京01破12号', 'bankruptcy', 'other'],
    ['（2023）粤0605执恢100号', 'enforcement', 'enforcement'],
    ['', 'unknown', 'unknown'],
  ];
  it.each(cases)('%s => %s/%s', (num, type, stage) => {
    expect(inferCaseTypeAndStage(num)).toEqual({ case_type: type, stage });
  });
});

describe('cases CRUD 与幂等', () => {
  const num = '（2026）云2504民初1928号';

  it('upsert 新建并推断类型/阶段，重复调用不新增', () => {
    const c1 = upsertCaseFromCaseNumber(num);
    expect(c1.id).toBeGreaterThan(0);
    expect(c1.case_type).toBe('civil');
    expect(c1.stage).toBe('first_trial');
    expect(c1.status).toBe('active');
    const c2 = upsertCaseFromCaseNumber(num);
    expect(c2.id).toBe(c1.id);
    expect(listCases().total).toBe(1);
  });

  it('空案号抛错', () => {
    expect(() => upsertCaseFromCaseNumber('   ')).toThrow();
  });

  it('getCaseByNumber / listCases 关键字与状态筛选 / 分页', () => {
    upsertCaseFromCaseNumber(num, { title: '借款纠纷', court_name: '宣威市人民法院' });
    upsertCaseFromCaseNumber('（2025）京0105刑初1号');
    expect(getCaseByNumber(num)?.title).toBe('借款纠纷');
    expect(listCases({ keyword: '借款' }).total).toBe(1);
    expect(listCases({ status: 'active' }).total).toBe(2);
    expect(listCases({ limit: 1, offset: 0 }).rows).toHaveLength(1);
    expect(getCaseByNumber('不存在案号')).toBeNull();
  });

  it('updateCase 白名单字段可改，非白名单字段被忽略（①b §6.2 收回：旧 4 列只读）', () => {
    // cause 等 M2 列由启动重建提供（T14 真实路径）；测试库先走同一重建
    const db = new Database(dbFile);
    rebuildCasesTableIfLegacy(db);
    db.close();
    const c = upsertCaseFromCaseNumber(num, { court_name: '宣威市人民法院' });
    // 收回后的人工可写面 = 9 列（title/status/folder_path/next_hearing_at + M2 五列）；
    // court_name/case_type/stage/parties_json 退出白名单（缓存/推断/party 表列，只读）。
    // id 永不可写。类型即 Partial<CaseRow>，不再用 as never 绕过。
    const before = getCaseByNumber(num)!;
    updateCase(c.id, {
      title: '改名',
      cause: '民间借贷纠纷',
      court_name: '新法院',
      case_type: 'criminal',
      stage: 'enforcement',
      parties_json: '[{"name":"被注入"}]',
      id: 99999,
    });
    const again = getCaseByNumber(num)!;
    expect(again.title).toBe('改名');
    expect(again.cause).toBe('民间借贷纠纷');
    expect(again.court_name).toBe(before.court_name); // 收回列：值保持原值
    expect(again.case_type).toBe(before.case_type);
    expect(again.stage).toBe(before.stage);
    expect(again.parties_json).toBe(before.parties_json);
    expect(again.id).toBe(c.id); // id 不可被更新
  });

  it('close/reopen 维护状态与 closed_at', () => {
    const c = upsertCaseFromCaseNumber(num);
    closeCase(c.id);
    expect(getCaseByNumber(num)?.status).toBe('closed');
    expect(getCaseByCaseNumberClosedAt(num)).not.toBeNull();
    reopenCase(c.id);
    const r = getCaseByNumber(num)!;
    expect(r.status).toBe('active');
    expect(r.closed_at).toBeNull();
  });

  function getCaseByCaseNumberClosedAt(n: string) {
    return getCaseByNumber(n)?.closed_at ?? null;
  }
});

describe('getCaseTimeline 三源聚合', () => {
  const num = '（2026）云2504民初1928号';

  beforeEach(() => {
    upsertCaseFromCaseNumber(num);
    // 开庭（最早）
    execSql(
      `INSERT INTO court_hearings (court_name, case_number, hearing_time, hearing_location)
       VALUES ('宣威市人民法院', ?, '2026-03-01 09:00:00', '第三法庭')`,
      num,
    );
    // 短信（最晚，正文含案号）
    execSql(
      `INSERT INTO sms (time, content, number) VALUES ('2026-05-01 10:00:00', ?, '12368')`,
      `【宣威市人民法院】您有${num}案件文书送达`,
    );
    // 文书（中间），并引用另一条不含案号的短信
    execSql(`INSERT INTO sms (time, content, number) VALUES ('2026-04-01 08:00:00', '请查收附件', '12368')`);
    const linkedSmsId = (allSql<{ id: number }>('SELECT id FROM sms ORDER BY id DESC LIMIT 1'))[0].id;
    execSql(
      `INSERT INTO court_documents (document_name, case_number, download_time, sms_id, doc_title)
       VALUES ('传票.pdf', ?, '2026-04-02 09:00:00', ?, '开庭传票')`,
      num,
      linkedSmsId,
    );
  });

  it('按时间正序聚合 hearing/document/sms，且包含被文书引用但无案号的短信', () => {
    const tl = getCaseTimeline(num);
    expect(tl.map((e) => e.kind)).toEqual(['hearing', 'sms', 'document', 'sms']);
    expect(tl[0]).toMatchObject({ kind: 'hearing', title: '开庭：宣威市人民法院' });
    expect(tl[2]).toMatchObject({ kind: 'document', title: '文书：开庭传票' });
  });

  it('无案号返回空数组', () => {
    expect(getCaseTimeline('')).toEqual([]);
  });
});

describe('migrateDocumentsToCases', () => {
  it('为存量文书建案件并回填 case_id，可重入', () => {
    execSql(
      `INSERT INTO court_documents (document_name, case_number) VALUES ('传票.pdf', ?), ('判决书.pdf', ?)`,
      '（2026）云2504民初1号',
      '（2026）云2504民初1号',
    );
    execSql(
      `INSERT INTO court_documents (document_name, case_number) VALUES ('裁定书.pdf', ?)`,
      '（2025）京0105刑初2号',
    );
    const r1 = migrateDocumentsToCases();
    expect(r1.casesCreated).toBe(2);
    expect(r1.docsLinked).toBe(3);
    // 重入：不再建案，case_id 已全部回填，changes 为 0
    const r2 = migrateDocumentsToCases();
    expect(r2.casesCreated).toBe(0);
    expect(r2.docsLinked).toBe(0);
    const linked = allSql<{ case_id: number | null }>(
      'SELECT case_id FROM court_documents',
    );
    expect(linked.every((d) => d.case_id != null)).toBe(true);
  });
});

describe('documentService 分类/查重/学习', () => {
  const num = '（2026）云2504民初1928号';

  function insertDoc(name: string, filePath = ''): number {
    return execSql(
      'INSERT INTO court_documents (document_name, case_number, file_path) VALUES (?, ?, ?)',
      name,
      num,
      filePath,
    ).lastInsertRowid as number;
  }

  it('setDocumentClassification / relinkDocumentCase', () => {
    const id = insertDoc('x.pdf');
    setDocumentClassification(id, {
      item_code: 'p02',
      doc_type: 'summons',
      doc_title: '开庭传票',
      source: 'manual',
    });
    const row = allSql<{ archive_item: string; doc_type: string; classifier_src: string }>(
      'SELECT archive_item, doc_type, classifier_src FROM court_documents WHERE id=?',
      id,
    )[0];
    expect(row).toMatchObject({ archive_item: 'p02', doc_type: 'summons', classifier_src: 'manual' });
    const c = upsertCaseFromCaseNumber(num);
    relinkDocumentCase(id, c.id, num);
    expect(allSql<{ case_id: number }>('SELECT case_id FROM court_documents WHERE id=?', id)[0].case_id).toBe(c.id);
  });

  it('getDocumentsGroupedByArchiveItem 按归档项分组，未分类归 p10', () => {
    insertDoc('传票.pdf');
    insertDoc('照片.jpg');
    execSql("UPDATE court_documents SET archive_item='p02' WHERE document_name='传票.pdf'");
    const groups = getDocumentsGroupedByArchiveItem(num);
    const codes = groups.map((g) => g.itemCode).sort();
    expect(codes).toEqual(['p02', 'p10']);
    expect(groups.find((g) => g.itemCode === 'p02')?.itemName).toBe('应诉通知与传票');
  });

  it('SHA-256 查重：文件哈希与 findDocumentByHash', () => {
    const f = path.join(tmpDir, 'a.pdf');
    fs.writeFileSync(f, 'hello-pdf');
    const hash = sha256File(f)!;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(sha256File(path.join(tmpDir, 'missing.pdf'))).toBeNull();
    const id = insertDoc('a.pdf', f);
    execSql('UPDATE court_documents SET content_hash=? WHERE id=?', hash, id);
    expect(findDocumentByHash(hash)?.id).toBe(id);
    expect(findDocumentByHash(hash, num)?.id).toBe(id);
    expect(findDocumentByHash(hash, '其他案号')).toBeNull();
    expect(findDocumentByHash('')).toBeNull();
  });

  it('archive_rules upsert 幂等自增 hit_count，不同归档项冲突时不覆盖', () => {
    expect(upsertArchiveRule('civil', '判决书', 'p06', 'learned').created).toBe(true);
    expect(upsertArchiveRule('civil', '判决书', 'p06', 'learned').created).toBe(false);
    const rule = listArchiveRules().find((r) => r.keyword === '判决书')!;
    expect(rule.hit_count).toBe(2);
    // 同学键词映射到别的归档项 → 冲突，拒绝
    expect(upsertArchiveRule('civil', '判决书', 'p10', 'learned').created).toBe(false);
    expect(listArchiveRules().find((r) => r.keyword === '判决书')?.item_code).toBe('p06');
    // scope 不同不算冲突
    expect(upsertArchiveRule('criminal', '判决书', 'p10', 'learned').created).toBe(true);
    deleteArchiveRule(rule.id);
    expect(listArchiveRules().find((r) => r.keyword === '判决书' && r.scope === 'civil')).toBeUndefined();
  });

  it('reclassifyAndLearn：人工改判写入学习规则并更新文档', () => {
    const id = insertDoc('某某公司交费通知书.pdf');
    reclassifyAndLearn(id, 'p08');
    const doc = allSql<{ archive_item: string; classifier_src: string }>(
      'SELECT archive_item, classifier_src FROM court_documents WHERE id=?',
      id,
    )[0];
    expect(doc.archive_item).toBe('p08');
    expect(doc.classifier_src).toBe('manual');
    const learned = listArchiveRules();
    // 文件名中的可学习文书词（如"通知书"/"交费"）应至少沉淀一条规则
    expect(learned.length).toBeGreaterThan(0);
    expect(learned.every((r) => r.item_code === 'p08')).toBe(true);
  });

  it('backfillDocumentHashesAndClassification：哈希 + 内置分类回填（异步分片）', async () => {
    const f = path.join(tmpDir, '传票.pdf');
    fs.writeFileSync(f, 'pdf-bytes');
    insertDoc('开庭传票.pdf', f);
    insertDoc('民事判决书.pdf'); // 文件不存在 → 写入 '' 哨兵（不再每次启动重扫）
    const r = await backfillDocumentHashesAndClassification();
    expect(r.hashed).toBe(1);
    expect(r.classified).toBeGreaterThanOrEqual(2);
    const rows = allSql<{ content_hash: string | null; archive_item: string | null; doc_type: string | null }>(
      'SELECT content_hash, archive_item, doc_type FROM court_documents ORDER BY id',
    );
    expect(rows[0].content_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0].archive_item).toBeTruthy();
    // 文件缺失：空串哨兵而非 NULL，使其不进入下一次的 pending 集合
    expect(rows[1].content_hash).toBe('');
    expect(rows[1].archive_item).toBeTruthy();
    // 重入：已处理的不再计数（收敛性）
    const again = await backfillDocumentHashesAndClassification();
    expect(again.hashed).toBe(0);
    expect(again.classified).toBe(0);
  });
});

/* ================= 评审后补的回归用例（时区/规范化/下次开庭） ================= */
import { normalizeCaseNumber, toEpochMs, fromEpochMsCst, refreshCaseNextHearing } from '../src/db/caseService.js';

describe('案号规范化（防案件分裂/漏文书）', () => {
  it('全角与半角括号、内部空格归一为同一串', () => {
    const full = '（2026）云2504民初1928号';
    expect(normalizeCaseNumber('(2026)云2504民初1928号')).toBe(full);
    expect(normalizeCaseNumber('（2026） 云2504 民初1928号 ')).toBe(full);
  });

  it('AI/用户粘贴的长串能抽出标准案号子串', () => {
    expect(normalizeCaseNumber('您好，关于（2025）京0105民初12345号案件的文书')).toBe('（2025）京0105民初12345号');
  });

  it('抽不到案号时保留清洗后的原串（不返回空、不误抛）', () => {
    expect(normalizeCaseNumber('执 恢 一 号')).toBe('执恢一号');
    expect(normalizeCaseNumber('')).toBe('');
    expect(normalizeCaseNumber(null)).toBe('');
  });

  it('半角案号的文书与全角案号的案件能对上（同一案件不分裂）', () => {
    const db = new Database(dbFile);
    const canon = '（2026）川0104民初777号';
    db.prepare(`INSERT INTO cases (case_number, parties_json, status, created_at, updated_at)
      VALUES (?, '[]', 'active', datetime('now'), datetime('now'))`).run(canon);
    db.prepare(
      `INSERT INTO court_documents (document_name, file_path, download_time, case_number, source_type)
       VALUES ('传票.pdf', '/tmp/x.pdf', datetime('now'), ?, 'sms')`,
    ).run('(2026)川0104民初777号');
    db.close();
    const r = migrateDocumentsToCases();
    expect(r.normalized).toBeGreaterThan(0);
    const groups = getDocumentsGroupedByArchiveItem(canon);
    expect(groups.flatMap((g) => g.docs)).toHaveLength(1);
    const dup = listCases({ keyword: '川0104民初777' });
    expect(dup.total).toBe(1);
  });
});

describe('时间线时区归一（跨源排序不得错 8 小时）', () => {
  it('UTC ISO 与本地 naive 串统一到东八区', () => {
    expect(toEpochMs('2026-09-10T23:00:00.000Z')).toBe(toEpochMs('2026-09-11 07:00:00'));
    expect(fromEpochMsCst(toEpochMs('2026-09-10T23:00:00.000Z'))).toBe('2026-09-11 07:00:00');
  });

  it('开庭 06:00 CST 必须排在同日 UTC 短信（07:00 CST）之前', () => {
    const db = new Database(dbFile);
    const n = '（2026）粤0304民初8888号';
    db.prepare(`INSERT INTO cases (case_number, parties_json, status, created_at, updated_at)
      VALUES (?, '[]', 'active', datetime('now'), datetime('now'))`).run(n);
    db.prepare(
      `INSERT INTO court_hearings (court_name, case_number, hearing_time, source_type)
       VALUES ('深圳市南山区法院', ?, '2026-09-11 06:00:00', 'manual')`,
    ).run(n);
    db.prepare('INSERT INTO sms (time, direction, number, content, device_id) VALUES (?, ?, ?, ?, ?)').run(
      '2026-09-10T23:00:00.000Z',
      'in',
      '12368',
      `您有${n}文书送达`,
      'devA',
    );
    db.close();
    const tl = getCaseTimeline(n);
    expect(tl.map((e) => e.kind)).toEqual(['hearing', 'sms']);
    // 展示串已是东八区，UI 无需再换算
    expect(tl[0].at).toBe('2026-09-11 06:00:00');
    expect(tl[1].at).toBe('2026-09-11 07:00:00');
  });
});

describe('下次开庭回填', () => {
  it('取未来开庭的最早一条，过去的开庭不计', () => {
    const db = new Database(dbFile);
    const n = '（2026）浙0106民初5555号';
    db.prepare(`INSERT INTO cases (case_number, parties_json, status, created_at, updated_at)
      VALUES (?, '[]', 'active', datetime('now'), datetime('now'))`).run(n);
    const ins = db.prepare(
      `INSERT INTO court_hearings (court_name, case_number, hearing_time, source_type) VALUES (?, ?, ?, 'manual')`,
    );
    ins.run('法院A', n, '2020-01-01 09:00:00'); // 已过去
    ins.run('法院A', n, '2099-03-05 14:00:00'); // 最早的未来
    ins.run('法院A', n, '2099-06-01 09:00:00'); // 更晚
    db.close();

    refreshCaseNextHearing(n);
    expect(getCaseByNumber(n)?.next_hearing_at).toBe('2099-03-05 14:00:00');

    // 列表排序：有最近开庭的排前
    const up = listCases();
    expect(up.rows[0].case_number).toBe(n);
  });
});

describe('分裂案件合并（破坏性路径守卫）', () => {
  it('合并到信息更完整的一条，而不是简单保留最小 id；被删行的非空字段不得丢失', () => {
    const db = new Database(dbFile);
    const canon = '（2026）苏0981民初1234号';
    // 早期自动建的空壳（id 小）
    db.prepare(
      `INSERT INTO cases (case_number, status, parties_json, created_at, updated_at)
       VALUES (?, 'active', '[]', datetime('now'), datetime('now'))`,
    ).run('(2026)苏0981民初1234号');
    // 用户后来认真填过的一条（id 大）——合并后必须以它为主体
    db.prepare(
      `INSERT INTO cases (case_number, status, parties_json, court_name, title)
       VALUES (?, 'closed', '[{"name":"张三","role":"plaintiff"}]', '射洲市福贡县人民法院', '追偿权纠纷')`,
    ).run(canon);
    db.close();

    const r = migrateDocumentsToCases();
    expect(r.mergedCases).toBe(1);

    const list = listCases({ keyword: '苏0981民初1234' });
    expect(list.total).toBe(1);
    const kept = list.rows[0];
    // 人工信息全部存活
    expect(kept.court_name).toBe('射洲市福贡县人民法院');
    expect(kept.title).toBe('追偿权纠纷');
    expect(JSON.parse(kept.parties_json)).toEqual([{ name: '张三', role: 'plaintiff' }]);
    // 案号已规范为全角
    expect(kept.case_number).toBe(canon);
  });

  it('case_number 为 NULL / 空串的诉前与末号迁走案件不参与合并（空键误并守卫）', () => {
    // 老形状 cases.case_number 是 NOT NULL，先跑 M1 重建让其可空，才能插 NULL 诉前案件
    const db = new Database(dbFile);
    rebuildCasesTableIfLegacy(db);
    const a1 = db
      .prepare(
        `INSERT INTO cases (case_number, status, parties_json, court_name, created_at, updated_at)
         VALUES (NULL, 'active', '[{"name":"张三","role":"plaintiff"}]', '甲法院', datetime('now'), datetime('now'))`,
      )
      .run().lastInsertRowid;
    const a2 = db
      .prepare(
        `INSERT INTO cases (case_number, status, parties_json, court_name, created_at, updated_at)
         VALUES (NULL, 'active', '[]', '甲法院', datetime('now'), datetime('now'))`,
      )
      .run().lastInsertRowid;
    const a3 = db
      .prepare(
        `INSERT INTO cases (case_number, status, parties_json, created_at, updated_at)
         VALUES ('', 'active', '[]', datetime('now'), datetime('now'))`,
      )
      .run().lastInsertRowid;
    db.close();

    // 迁移每次都跑（T14 每次启动）：三条空键案件必须原样存活，不得被并成一件
    migrateDocumentsToCases();
    const rows = allSql<{ id: number; case_number: string | null; court_name: string | null }>(
      'SELECT id, case_number, court_name FROM cases WHERE case_number IS NULL OR case_number = ? ORDER BY id',
      '',
    );
    expect(rows.map((r) => r.id)).toEqual([a1, a2, a3]);
    expect(rows[0].case_number).toBeNull();
    expect(rows[0].court_name).toBe('甲法院');
  });

  it('文书与开庭都改挂到存活案件，且不再指向已删行', () => {
    const db = new Database(dbFile);
    const oldKey = '(2027)黔0221执225号';
    const newKey = '（2027）黔0221执225号';
    const a = db
      .prepare(`INSERT INTO cases (case_number, status, parties_json, created_at, updated_at) VALUES (?, 'active', '[]', datetime('now'), datetime('now'))`)
      .run(oldKey).lastInsertRowid;
    const b = db
      .prepare(`INSERT INTO cases (case_number, status, parties_json, court_name, created_at, updated_at) VALUES (?, 'active', '[]', '黔西法院', datetime('now'), datetime('now'))`)
      .run(newKey).lastInsertRowid;
    db.prepare(
      `INSERT INTO court_documents (document_name, file_path, download_time, case_number, source_type, case_id)
       VALUES ('执行通知书.pdf', '/nope.pdf', datetime('now'), ?, 'sms', ?)`,
    ).run(oldKey, a);
    db.prepare(
      `INSERT INTO court_hearings (court_name, case_number, hearing_time, source_type) VALUES ('黔西法院', ?, '2099-05-01 09:00:00', 'manual')`,
    ).run(oldKey);
    db.close();

    migrateDocumentsToCases();

    const survivor = b; // b 信息更完整
    const check = new Database(dbFile);
    const docs = check.prepare('SELECT case_id, case_number FROM court_documents').all() as { case_id: number | null; case_number: string }[];
    expect(docs).toHaveLength(1);
    expect(docs[0].case_id).toBe(survivor);
    const orphans = check.prepare('SELECT COUNT(*) c FROM court_documents WHERE case_id NOT IN (SELECT id FROM cases)').get() as { c: number };
    expect(orphans.c).toBe(0);
    const hear = check.prepare('SELECT case_number FROM court_hearings').all() as { case_number: string }[];
    expect(hear[0].case_number).toBe('（2027）黔0221执225号');
    check.close();
  });
});

describe('toEpochMs 边界（AI 常返回无秒格式）', () => {
  it('YYYY-MM-DD HH:mm 与仅日期都按东八区解释', () => {
    // 无秒：AI 提示词要求的格式
    expect(toEpochMs('2026-09-11 07:00')).toBe(toEpochMs('2026-09-11 07:00:00'));
    expect(fromEpochMsCst(toEpochMs('2026-09-11 07:00'))).toBe('2026-09-11 07:00:00');
    // 仅日期：按东八区零点，等价于前一日 16:00 UTC
    expect(fromEpochMsCst(toEpochMs('2026-09-11'))).toBe('2026-09-11 00:00:00');
  });
});
