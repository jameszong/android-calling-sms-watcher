/**
 * T17③a 文书库唯一读出口 —— documents:query / documents:count 契约测试（任务书 §5.7）。
 *
 * 覆盖：
 *  - 参数→SQL/形状全组合（keyword/caseNumber/unlinked/onlySubpoena/sourceType/docType/
 *    archiveItem/smsId/limit/offset+total，含 AND 叠加与分页）；
 *  - decorate 强制（出口行必带 doc_type_label / archive_item_name，§3.2 装饰唯一点）；
 *  - 常量锁定（UNLINKED_WHERE_SQL / DOC_ORDER_BY_SQL / DOC_QUERY_DEFAULT_LIMIT，§3.3/3.4）；
 *  - count 三口径（全量 / unlinked / sourceType，含 AND）；
 *  - 薄转发零逻辑复制 + 3 个 decorate grandfather 点消除（main.js/preload 静态守卫）；
 *  - 守卫计数同步（MEMORY_QUERY_GRANDFATHER 已摘除三条文书读通道条目）；
 *  - getDownloadDir 口径对齐 §4.4（db 值透传 / 无值回退同一纯函数 / 未接线安全回退）；
 *  - main 线收尾卡③：queryDocumentGroups（documents:groups 分组汇总，口径 A–D）+
 *    queryDocuments 新参 caseNumberEmpty（口径 B/E/F，与 caseNumber 互斥）+
 *    EMPTY_CASE_NUMBER_* 常量锁定 + 五层同步守卫（main/preload/types）。
 *
 * 零真实网络/设备/electron：临时 SQLite + setTestDbPath（test/db.test.ts 同款 fixture）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3-multiple-ciphers';
import { setTestDbPath } from '../../src/db/connection';
import {
  CREATE_CASES_TABLE,
  CREATE_ARCHIVE_RULES_TABLE,
  CREATE_CASES_INDEXES,
  CREATE_ARCHIVE_RULES_INDEXES,
  COURT_DOCUMENTS_ADD_COLUMNS,
  COURT_DOCUMENTS_ADD_INDEXES,
} from '../../src/db/schema';
import {
  queryDocuments,
  countDocuments,
  decorateDocRow,
  queryDocumentGroups,
  UNLINKED_WHERE_SQL,
  DOC_ORDER_BY_SQL,
  DOC_QUERY_DEFAULT_LIMIT,
  LEGACY_UNRECOGNIZED_GROUP_LABEL,
  EMPTY_CASE_NUMBER_KEY_SQL,
  EMPTY_CASE_NUMBER_WHERE_SQL,
  type DecoratedDocRow,
  type DocumentGroupRow,
  type DocumentQueryOptions,
} from '../../src/db/documentService';
import { getDownloadDir } from '../../src/db/caseService';
import { initSettingsService } from '../../src/settingsService';
import { MEMORY_QUERY_GRANDFATHER } from '../../eslint-rules/ipcGuards.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let tmpDir: string;
let dbFile: string;

/** 与 test/db.test.ts makeTempDb 同构：base 表 + 幂等迁移列，保证测试库=生产库形状 */
function makeTempDb(withSettings: boolean = true): string {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-docq-'));
  const file = path.join(tmpDir, 'test.db');
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE sms (
      id INTEGER PRIMARY KEY AUTOINCREMENT, time TEXT, direction TEXT,
      number TEXT, content TEXT, device_id TEXT, android_id TEXT
    );
    ${withSettings ? 'CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);' : ''}
    CREATE TABLE court_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT, sms_id INTEGER, original_url TEXT,
      document_name TEXT, file_path TEXT, file_size INTEGER DEFAULT 0,
      download_time TEXT, status TEXT DEFAULT 'completed',
      case_number TEXT, source_type TEXT DEFAULT 'sms'
    );
  `);
  db.exec(CREATE_CASES_TABLE);
  db.exec(CREATE_ARCHIVE_RULES_TABLE);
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

interface DocSeed {
  document_name?: string;
  file_path?: string;
  download_time?: string;
  case_number?: string | null;
  source_type?: string;
  doc_type?: string | null;
  doc_title?: string | null;
  archive_item?: string | null;
  sms_id?: number | null;
  case_id?: number | null;
}

function insertDoc(s: DocSeed): number {
  const row = {
    document_name: 'doc.pdf', file_path: 'D:\\d\\doc.pdf',
    download_time: '2026-01-01T00:00:00.000Z', case_number: null,
    source_type: 'sms', doc_type: null, doc_title: null, archive_item: null,
    sms_id: null, case_id: null, ...s,
  };
  const db = new Database(dbFile);
  try {
    const r = db
      .prepare(
        `INSERT INTO court_documents (document_name, file_path, download_time, case_number,
          source_type, doc_type, doc_title, archive_item, sms_id, case_id)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        row.document_name, row.file_path, row.download_time, row.case_number,
        row.source_type, row.doc_type, row.doc_title, row.archive_item, row.sms_id, row.case_id,
      );
    return Number(r.lastInsertRowid);
  } finally {
    db.close();
  }
}

function setSettingRow(key: string, value: string): void {
  const db = new Database(dbFile);
  try {
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
  } finally {
    db.close();
  }
}

const names = (rows: DecoratedDocRow[]) => rows.map((r) => String(r.document_name));
const sorted = (xs: string[]) => [...xs].sort();

/**
 * 标准种子集（各查询用例共用；按 document_name 断言集合）：
 *  A 已归案·短信·判决书          case_number=（2026）云01民初1号  doc_type=judgment  archive=p01  t=03
 *  B 未归案·iPhone·传票          传票（金锜镒）.pdf  doc_type=summons  archive=p02  t=02
 *  C 未归案·手动·交费            doc_title 含「民初1号」          doc_type=payment  t=01
 *  D 未归案·短信·裸行            file_path 含「民初1号」（keyword 不得命中）  t=00
 */
function seedStandard(): void {
  insertDoc({
    document_name: 'A判决书.pdf', file_path: 'D:\\d\\A.pdf',
    download_time: '2026-01-03T00:00:00.000Z', case_number: '（2026）云01民初1号',
    source_type: 'sms', doc_type: 'judgment', doc_title: '民事判决书',
    archive_item: 'p01', sms_id: 11, case_id: 1,
  });
  insertDoc({
    document_name: 'B传票（金锜镒）.pdf', file_path: 'D:\\d\\B.pdf',
    download_time: '2026-01-02T00:00:00.000Z', case_number: '（2026）云01民初2号',
    source_type: 'ios', doc_type: 'summons', doc_title: '开庭传票',
    archive_item: 'p02', sms_id: 12, case_id: null,
  });
  insertDoc({
    document_name: 'C缴费.pdf', file_path: 'D:\\d\\C.pdf',
    download_time: '2026-01-01T00:00:00.000Z', case_number: '（2026）云01民初1号',
    source_type: 'manual', doc_type: 'payment', doc_title: '关于民初1号的交费通知',
    archive_item: null, sms_id: 13, case_id: null,
  });
  insertDoc({
    document_name: 'D回执.pdf', file_path: 'D:\\d\\民初1号送达回证.pdf',
    download_time: '2025-12-31T00:00:00.000Z', case_number: null,
    source_type: 'sms', doc_type: null, doc_title: null,
    archive_item: null, sms_id: null, case_id: null,
  });
}

/** settingsService 单例接线位（userDataDir 注入用；null=未接线语义） */
let wiredUserDataDir: string | null = null;
function wireSettings(dir: string | null): void {
  wiredUserDataDir = dir;
  initSettingsService({
    getSetting: () => '',
    getAllSettings: () => ({}),
    userDataDir: () => {
      if (wiredUserDataDir === null) throw new Error('not wired');
      return wiredUserDataDir;
    },
  });
}

beforeEach(() => {
  dbFile = makeTempDb();
  setTestDbPath(dbFile);
  // 每例复位为「未接线」：userDataDir 抛错 → getDownloadDir 走安全回退（旧测试库语义）
  wireSettings(null);
});

afterEach(() => {
  setTestDbPath(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/* ================================================================== */
/* ① 参数 → SQL/形状 全组合（表驱动）                                   */
/* ================================================================== */

describe('queryDocuments · 参数→结果组合（表驱动）', () => {
  const TABLE: Array<[string, DocumentQueryOptions, string[]]> = [
    ['空参=全表', {}, ['A判决书.pdf', 'B传票（金锜镒）.pdf', 'C缴费.pdf', 'D回执.pdf']],
    ['keyword 命中 case_number', { keyword: '民初1号' }, ['A判决书.pdf', 'C缴费.pdf']],
    ['keyword 命中 document_name', { keyword: '传票' }, ['B传票（金锜镒）.pdf']],
    ['keyword 命中 doc_title', { keyword: '交费' }, ['C缴费.pdf']],
    ['keyword 不命中 file_path（三字段口径）', { keyword: '送达回证' }, []],
    ['caseNumber 原始串精确（无归一）', { caseNumber: '（2026）云01民初1号' }, ['A判决书.pdf', 'C缴费.pdf']],
    ['caseNumber 半角变体不命中（写入侧零归一，UI 禁第二出处）', { caseNumber: '(2026)云01民初1号' }, []],
    ['caseNumber 子串不命中（精确=全等）', { caseNumber: '民初1号' }, []],
    ['unlinked=未归案（case_id IS NULL）', { unlinked: true }, ['B传票（金锜镒）.pdf', 'C缴费.pdf', 'D回执.pdf']],
    ['旧分组字面量兼容映射→同 unlinked', { caseNumber: LEGACY_UNRECOGNIZED_GROUP_LABEL }, ['B传票（金锜镒）.pdf', 'C缴费.pdf', 'D回执.pdf']],
    ['onlySubpoena 走 isSubpoenaFile 唯一出处', { onlySubpoena: true }, ['B传票（金锜镒）.pdf']],
    ['sourceType', { sourceType: 'sms' }, ['A判决书.pdf', 'D回执.pdf']],
    ['docType', { docType: 'judgment' }, ['A判决书.pdf']],
    ['archiveItem', { archiveItem: 'p02' }, ['B传票（金锜镒）.pdf']],
    ['smsId', { smsId: 12 }, ['B传票（金锜镒）.pdf']],
    ['smsId null 行不可达（sms_id = ? 语义）', { smsId: 0 }, []],
    ['AND 组合：案号+docType', { caseNumber: '（2026）云01民初1号', docType: 'payment' }, ['C缴费.pdf']],
    ['AND 组合：unlinked+sourceType', { unlinked: true, sourceType: 'ios' }, ['B传票（金锜镒）.pdf']],
    ['AND 组合：keyword+onlySubpoena（互斥交集）', { keyword: '民初2号', onlySubpoena: true }, ['B传票（金锜镒）.pdf']],
    ['AND 组合：交集为空', { unlinked: true, docType: 'judgment' }, []],
  ];
  it.each(TABLE)('%s', (_label, opts, expected) => {
    seedStandard();
    const res = queryDocuments(opts);
    expect('error' in res).toBe(false);
    const r = res as { rows: DecoratedDocRow[]; total: number };
    expect(sorted(names(r.rows))).toEqual(sorted(expected));
  });

  it('total 恒为过滤集大小，与 limit/offset 无关（§4.1 分页口径）', () => {
    seedStandard();
    const r = queryDocuments({ unlinked: true, limit: 2, offset: 1 });
    expect(r).toEqual({
      rows: expect.any(Array),
      total: 3,
    });
    expect((r as { rows: DecoratedDocRow[] }).rows).toHaveLength(2);
  });
});

/* ================================================================== */
/* ② 排序唯一 / limit / offset / 默认值                                 */
/* ================================================================== */

describe('queryDocuments · 排序与分页', () => {
  it('排序=DOC_ORDER_BY_SQL（download_time DESC, id DESC；同秒按 id 倒序）', () => {
    insertDoc({ document_name: '早', download_time: '2026-01-01T00:00:00.000Z' });
    insertDoc({ document_name: '晚', download_time: '2026-01-02T00:00:00.000Z' });
    insertDoc({ document_name: '同秒小id', download_time: '2026-01-02T00:00:00.000Z' });
    insertDoc({ document_name: '同秒大id', download_time: '2026-01-02T00:00:00.000Z' });
    const r = queryDocuments({}) as { rows: DecoratedDocRow[] };
    expect(names(r.rows)).toEqual(['同秒大id', '同秒小id', '晚', '早']);
  });

  // ③b 收口：本用例批量插 205 行，③a 曾录得 1/5 概率 5s 超时（本机负载相关）——显式放宽
  it('limit 缺省=200（DOC_QUERY_DEFAULT_LIMIT）；total 报全量', { timeout: 15000 }, () => {
    for (let i = 0; i < DOC_QUERY_DEFAULT_LIMIT + 5; i++) {
      insertDoc({ document_name: `批量${i}.pdf`, download_time: `2026-01-01T00:00:0${i % 9}.000Z`.slice(0, 24) });
    }
    const r = queryDocuments({}) as { rows: DecoratedDocRow[]; total: number };
    expect(r.rows).toHaveLength(DOC_QUERY_DEFAULT_LIMIT);
    expect(r.total).toBe(DOC_QUERY_DEFAULT_LIMIT + 5);
  });

  it('limit=0 → rows 空但 total 照报（计数与取数分离）', () => {
    seedStandard();
    const r = queryDocuments({ limit: 0 }) as { rows: DecoratedDocRow[]; total: number };
    expect(r.rows).toEqual([]);
    expect(r.total).toBe(4);
  });

  it('offset 越界 → rows 空，total 不变', () => {
    seedStandard();
    const r = queryDocuments({ offset: 99 }) as { rows: DecoratedDocRow[]; total: number };
    expect(r.rows).toEqual([]);
    expect(r.total).toBe(4);
  });

  it('limit+offset 翻页不重不漏', () => {
    seedStandard();
    const p1 = queryDocuments({ limit: 2, offset: 0 }) as { rows: DecoratedDocRow[] };
    const p2 = queryDocuments({ limit: 2, offset: 2 }) as { rows: DecoratedDocRow[] };
    expect(sorted([...names(p1.rows), ...names(p2.rows)])).toEqual(
      sorted(['A判决书.pdf', 'B传票（金锜镒）.pdf', 'C缴费.pdf', 'D回执.pdf']),
    );
    expect(names(p1.rows)).toEqual(['A判决书.pdf', 'B传票（金锜镒）.pdf']);
  });
});

/* ================================================================== */
/* ③ 参数校验 → DomainError（{error}，与 case 域同形）                  */
/* ================================================================== */

describe('queryDocuments · DomainError 校验', () => {
  const BAD: Array<[string, DocumentQueryOptions, string]> = [
    ['limit 负数', { limit: -1 }, 'limit'],
    ['limit 小数', { limit: 1.5 }, 'limit'],
    ['limit 非数字（NaN 形态）', { limit: Number.NaN }, 'limit'],
    ['offset 负数', { offset: -5 }, 'offset'],
    ['offset 小数', { offset: 0.5 }, 'offset'],
    ['smsId 小数', { smsId: 1.5 }, 'smsId'],
  ];
  it.each(BAD)('%s → {error}', (_label, opts, frag) => {
    const res = queryDocuments(opts);
    expect('error' in res).toBe(true);
    expect((res as { error: string }).error).toContain(frag);
  });

  it('合法边界：limit=0 / offset=0 / smsId=0 不报错', () => {
    expect('error' in queryDocuments({ limit: 0, offset: 0, smsId: 0 })).toBe(false);
  });
});

/* ================================================================== */
/* ④ decorate 强制（§3.2 出口唯一点）                                   */
/* ================================================================== */

describe('queryDocuments · 出口强制装饰', () => {
  it('任何过滤形态下，每条行都带 doc_type_label / archive_item_name', () => {
    seedStandard();
    for (const opts of [{}, { unlinked: true }, { onlySubpoena: true }, { limit: 1 }] as DocumentQueryOptions[]) {
      const r = queryDocuments(opts) as { rows: DecoratedDocRow[] };
      for (const row of r.rows) {
        expect(row).toHaveProperty('doc_type_label');
        expect(row).toHaveProperty('archive_item_name');
      }
    }
  });

  it('标签映射走 classifier 唯一出处：judgment→判决书 / summons→传票 / payment→收费凭证 / p01→立案受理 / p02→应诉通知与传票', () => {
    seedStandard();
    const r = queryDocuments({}) as { rows: DecoratedDocRow[] };
    const byName = new Map(r.rows.map((x) => [x.document_name, x]));
    expect(byName.get('A判决书.pdf')?.doc_type_label).toBe('判决书');
    expect(byName.get('A判决书.pdf')?.archive_item_name).toBe('立案受理');
    expect(byName.get('B传票（金锜镒）.pdf')?.doc_type_label).toBe('传票');
    expect(byName.get('B传票（金锜镒）.pdf')?.archive_item_name).toBe('应诉通知与传票');
    expect(byName.get('C缴费.pdf')?.doc_type_label).toBe('收费凭证');
  });

  it('空列 → 空串标签；未知 doc_type/未知 archive_item → 原样回退（decorateDocRow 口径直测）', () => {
    const bare = decorateDocRow({ id: 1, doc_type: null, archive_item: null });
    expect(bare.doc_type_label).toBe('');
    expect(bare.archive_item_name).toBe('');
    expect(decorateDocRow({ doc_type: 'zzz_unknown' }).doc_type_label).toBe('zzz_unknown');
    // 归档项名走 rules.getChecklistItemName：未知 code 回退 code 本身（现行为锁定）
    expect(decorateDocRow({ archive_item: 'p99' }).archive_item_name).toBe('p99');
  });
});

/* ================================================================== */
/* ⑤ 常量锁定（§3.3 / §3.4 单一出处）                                   */
/* ================================================================== */

describe('排序与未识别 SQL 常量锁定', () => {
  it('UNLINKED_WHERE_SQL / DOC_ORDER_BY_SQL / 默认 limit 字面量不得漂移', () => {
    expect(UNLINKED_WHERE_SQL).toBe('case_id IS NULL');
    expect(DOC_ORDER_BY_SQL).toBe('ORDER BY download_time DESC, id DESC');
    expect(DOC_QUERY_DEFAULT_LIMIT).toBe(200);
  });
  it('service 内不复制传票正则（判定唯一出处 = courtPdfDownloader.isSubpoenaFile）', () => {
    expect(readSrc('src/db/documentService.ts')).not.toMatch(/\/传票\//);
    expect(readSrc('src/db/documentService.ts')).toContain('isSubpoenaFile');
  });
});

/* ================================================================== */
/* ⑥ count 三口径（documents:count）                                    */
/* ================================================================== */

describe('countDocuments', () => {
  it('全量 / unlinked / sourceType 三口径 + AND 叠加', () => {
    seedStandard();
    expect(countDocuments()).toBe(4);
    expect(countDocuments({})).toBe(4);
    expect(countDocuments({ unlinked: true })).toBe(3);
    expect(countDocuments({ sourceType: 'sms' })).toBe(2);
    expect(countDocuments({ unlinked: true, sourceType: 'sms' })).toBe(1);
    expect(countDocuments({ sourceType: 'ios' })).toBe(1);
  });
  it('空表 → 0（不是 undefined/null）', () => {
    expect(countDocuments()).toBe(0);
  });
  it('count 的 unlinked 与 query 的 unlinked 同集合（共用常量，§3.3）', () => {
    seedStandard();
    const q = queryDocuments({ unlinked: true }) as { total: number };
    expect(countDocuments({ unlinked: true })).toBe(q.total);
  });
});

/* ================================================================== */
/* ⑦ 薄转发零逻辑复制 + grandfather 消除（main.js / preload 静态守卫）    */
/* ================================================================== */

describe('T17③a 薄转发静态守卫', () => {
  const main = readSrc('src/main.js');
  const preload = readSrc('src/preload.js');

  it('main.js 不再出现 decorateDocRow 的 .map 整形（3 个 grandfather 点已消除）', () => {
    expect(main).not.toMatch(/\.map\(\s*(\(\s*\w+\s*\)\s*=>\s*)?decorateDocRow/);
    expect(main).not.toMatch(/^\s*import[^;]*decorateDocRow/m);
  });

  it('③b parity 后：已删旧读通道零注册；幸存两例外仍是 queryDocuments 薄转发', () => {
    // ③b 已按 parity 清单摘除（main+preload+types+守卫同卡）：
    for (const ch of ['getCourtDocuments', 'getCourtDocumentsCount', 'getCourtDocumentsByCaseNumber', 'searchCourtDocumentsByCaseNumber', 'getCourtDocumentGroups']) {
      expect(main, `旧读通道 ${ch} 应已随 ③b 摘除`).not.toContain(`ipcMain.handle('${ch}'`);
    }
    // 有意保留的两个例外（App 传票缓存 / 短信页 ④ 前）仍是薄转发零逻辑：
    for (const ch of ['getSubpoenaDocumentsByCaseNumber', 'getCourtDocumentsBySms']) {
      const idx = main.indexOf(`ipcMain.handle('${ch}'`);
      expect(idx, `缺例外旧读 handler ${ch}`).toBeGreaterThan(-1);
      const body = main.slice(idx, idx + 400);
      expect(body, `${ch} 未转发 queryDocuments`).toMatch(/queryDocuments\(/);
    }
  });

  it('新读通道 documents:query/count/smsCounts 已注册', () => {
    for (const ch of ['documents:query', 'documents:count', 'documents:smsCounts']) {
      expect(main).toContain(`ipcMain.handle('${ch}'`);
    }
  });

  it('写族 7 新通道已注册；③b 已摘除旧名双注册（写面唯一出口 documents:*）', () => {
    const PAIRS: Array<[string, string]> = [
      ['uploadLegalDocuments', 'documents:upload'],
      ['deleteLegalDocument', 'documents:delete'],
      ['updateLegalDocument', 'documents:update'],
      ['refreshLegalDocumentCaseNumber', 'documents:refreshCaseNumber'],
      ['autoArchiveCourtDocument', 'documents:autoArchive'],
      ['updateCourtDocumentCaseNumber', 'documents:assign'],
      ['pickLegalDocFiles', 'documents:pickFiles'],
    ];
    for (const [oldCh, newCh] of PAIRS) {
      expect(main, `缺新通道 ${newCh}`).toContain(`ipcMain.handle('${newCh}'`);
      expect(main, `旧通道 ${oldCh} 应已随 ③b parity 摘除`).not.toContain(`ipcMain.handle('${oldCh}'`);
    }
  });

  it('preload：③b 后旧桥只剩例外两枚，其余零注册；新桥齐（读面唯一出口）', () => {
    // 已删旧桥（③b parity，与 main/types 同卡）：
    for (const bridge of [
      'getCourtDocuments', 'getCourtDocumentsCount', 'getCourtDocumentGroups',
      'getCourtDocumentsByCaseNumber', 'searchCourtDocumentsByCaseNumber',
      'updateCourtDocumentCaseNumber', 'autoArchiveCourtDocument',
      'pickLegalDocFiles', 'uploadLegalDocuments', 'deleteLegalDocument',
      'updateLegalDocument', 'refreshLegalDocumentCaseNumber',
    ]) {
      expect(preload, `旧桥 ${bridge} 应已随 ③b 摘除`).not.toContain(`  ${bridge}: (`);
    }
    // 有意保留、内部已改指新通道的旧桥（§5.3 废弃策略仅剩这一枚）：
    const smsIdx = preload.indexOf('getCourtDocCountsBySms:');
    expect(smsIdx).toBeGreaterThan(-1);
    expect(preload.slice(smsIdx, smsIdx + 300)).toContain("'documents:smsCounts'");
    for (const bridge of ['documentsQuery', 'documentsCount', 'documentsSmsCounts']) {
      expect(preload, `preload 缺新桥 ${bridge}`).toContain(`${bridge}:`);
    }
  });

  it('T12 grandfather 计数同步：三条文书读通道条目已摘除（−3）', () => {
    for (const ch of ['getCourtDocuments', 'getCourtDocumentsByCaseNumber', 'searchCourtDocumentsByCaseNumber']) {
      const gf = MEMORY_QUERY_GRANDFATHER as unknown as Record<string, { count: number } | undefined>;
      expect(gf[ch], `grandfather 仍登记 ${ch}`).toBeUndefined();
    }
    // 未波及他条：抽样确认其他 removalCard=T17 的条目仍在（守卫只减这三条）
    expect(Object.values(MEMORY_QUERY_GRANDFATHER).length).toBeGreaterThan(0);
  });
});

/* ================================================================== */
/* ⑧ getDownloadDir 口径对齐（§4.4，两读点同一纯函数）                   */
/* ================================================================== */

describe('caseService.getDownloadDir（T17③a §4.4）', () => {
  it('settings 行有值 → 原样返回（第一优先，与 resolveCourtDirValue 透传段一致）', () => {
    setSettingRow('court_download_dir', 'D:\\法院文书');
    const db = new Database(dbFile);
    try {
      expect(getDownloadDir(db as never)).toBe('D:\\法院文书');
    } finally {
      db.close();
    }
  });

  it('无值且默认目录不可求值（未接线场景，beforeEach 已置抛错桩）→ 旧回退语义保持空串（测试库安全）', () => {
    const db = new Database(dbFile);
    try {
      expect(getDownloadDir(db as never)).toBe('');
    } finally {
      db.close();
    }
  });

  it('无值但已接线 → 同一纯函数的默认目录（<userData>/court_downloads，口径分歧就此消除）', () => {
    const fakeUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-dir-'));
    wireSettings(fakeUserData);
    try {
      const db = new Database(dbFile);
      try {
        expect(getDownloadDir(db as never)).toBe(path.join(fakeUserData, 'court_downloads'));
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(fakeUserData, { recursive: true, force: true });
    }
  });

  it('库无 settings 表（旧测试库形状）→ 不抛错，走回退', () => {
    setTestDbPath(null);
    const noSettingsFile = makeTempDb(false);
    setTestDbPath(noSettingsFile);
    dbFile = noSettingsFile; // afterEach 清理与 setTestDbPath(null) 保持指向当前库目录
    const db = new Database(noSettingsFile);
    try {
      expect(typeof getDownloadDir(db as never)).toBe('string');
    } finally {
      db.close();
    }
  });
});

/* ================================================================== */
/* ⑨ main 线收尾卡③：documents:groups 分组汇总 + caseNumberEmpty        */
/* ================================================================== */

/**
 * 分组种子集（口径 A/B/C 全维度一张表）：
 *  甲1号×2（01-01、01-05）→ count=2、last=01-05；乙2号×1（01-03）；
 *  NULL（01-04）与 ''（01-02）→ 并入同一 case_number:null 组，count=2、last=01-04。
 * 期望组序（last_download DESC）：甲1号 → null 组 → 乙2号。
 */
function seedGroups(): void {
  insertDoc({ document_name: '甲早.pdf', case_number: '（2026）甲1号', download_time: '2026-01-01T00:00:00.000Z' });
  insertDoc({ document_name: '甲晚.pdf', case_number: '（2026）甲1号', download_time: '2026-01-05T00:00:00.000Z' });
  insertDoc({ document_name: '乙.pdf', case_number: '（2026）乙2号', download_time: '2026-01-03T00:00:00.000Z' });
  insertDoc({ document_name: 'NULL案号.pdf', case_number: null, download_time: '2026-01-04T00:00:00.000Z' });
  insertDoc({ document_name: '空串案号.pdf', case_number: '', download_time: '2026-01-02T00:00:00.000Z' });
}

/** caseNumberEmpty 种子集：标准 4 行 + E（'' 串空，keyword 可命中名）+ F（'' 但已归案） */
function seedEmptyCase(): void {
  seedStandard();
  insertDoc({
    document_name: 'E民初1号串空.pdf', file_path: 'D:\\d\\E.pdf',
    download_time: '2026-01-04T00:00:00.000Z', case_number: '',
  });
  insertDoc({
    document_name: 'F串空已归案.pdf', file_path: 'D:\\d\\F.pdf',
    download_time: '2026-01-03T00:00:00.000Z', case_number: '', case_id: 1,
  });
}

describe('queryDocumentGroups（收尾卡③ documents:groups，口径 A–D）', () => {
  it('同案号合并计数 / NULL 与 \'\' 并入 null 组 / last_download=MAX / 组间 DESC', () => {
    seedGroups();
    const res = queryDocumentGroups();
    expect(Array.isArray(res)).toBe(true);
    expect(res as DocumentGroupRow[]).toEqual([
      { case_number: '（2026）甲1号', count: 2, last_download: '2026-01-05T00:00:00.000Z' },
      { case_number: null, count: 2, last_download: '2026-01-04T00:00:00.000Z' },
      { case_number: '（2026）乙2号', count: 1, last_download: '2026-01-03T00:00:00.000Z' },
    ]);
  });

  it('显式 limit 截断组数（保序：last_download DESC 头部保留）', () => {
    seedGroups();
    const res = queryDocumentGroups(2) as DocumentGroupRow[];
    expect(res.map((g) => g.case_number)).toEqual(['（2026）甲1号', null]);
  });

  // 批量 201 插行负载敏感，同 ②「limit 缺省」用例先例显式放宽
  it('默认 limit=200（种 201 个不同案号 → 截断为 200 组）', { timeout: 15000 }, () => {
    for (let i = 0; i < DOC_QUERY_DEFAULT_LIMIT + 1; i++) {
      insertDoc({ case_number: `（2026）截${String(i).padStart(3, '0')}号` });
    }
    const res = queryDocumentGroups();
    expect(Array.isArray(res)).toBe(true);
    expect((res as DocumentGroupRow[]).length).toBe(DOC_QUERY_DEFAULT_LIMIT);
  });

  const BAD_LIMIT: Array<[string, number]> = [
    ['limit 负数', -1],
    ['limit NaN 形态', Number.NaN],
  ];
  it.each(BAD_LIMIT)('%s → {error}（校验同 queryDocuments，口径 D）', (_label, limit) => {
    const res = queryDocumentGroups(limit);
    expect('error' in res).toBe(true);
    expect((res as { error: string }).error).toContain('limit 必须为非负整数');
  });

  it('空表 → []；limit=0 合法 → []（非错误形态）', () => {
    expect(queryDocumentGroups()).toEqual([]);
    seedGroups();
    expect(queryDocumentGroups(0)).toEqual([]);
  });
});

describe('queryDocuments · caseNumberEmpty（收尾卡③ 口径 B/E/F）', () => {
  const TABLE: Array<[string, DocumentQueryOptions, string[]]> = [
    ['仅案号串空行（NULL 与 \'\' 都在；已归案但串空者同样命中）',
      { caseNumberEmpty: true }, ['D回执.pdf', 'E民初1号串空.pdf', 'F串空已归案.pdf']],
    ['与 keyword AND 叠加',
      { caseNumberEmpty: true, keyword: '民初1号' }, ['E民初1号串空.pdf']],
    ['与 unlinked AND 叠加（串空 ∩ 未归案＝两口径交集，各自单一出处）',
      { caseNumberEmpty: true, unlinked: true }, ['D回执.pdf', 'E民初1号串空.pdf']],
  ];
  it.each(TABLE)('%s', (_label, opts, expected) => {
    seedEmptyCase();
    const res = queryDocuments(opts);
    expect('error' in res).toBe(false);
    const r = res as { rows: DecoratedDocRow[]; total: number };
    expect(sorted(names(r.rows))).toEqual(sorted(expected));
    expect(r.total).toBe(expected.length);
  });

  it('与 caseNumber 互斥：同传 → {error}（缺省时既有行为零变化）', () => {
    seedEmptyCase();
    const res = queryDocuments({ caseNumber: '（2026）云01民初1号', caseNumberEmpty: true });
    expect('error' in res).toBe(true);
    expect((res as { error: string }).error).toContain('不能同时指定');
  });
});

describe('收尾卡③ 常量锁定与五层同步守卫', () => {
  it('EMPTY_CASE_NUMBER_KEY_SQL / EMPTY_CASE_NUMBER_WHERE_SQL 逐字锁定（口径 B 防漂移）', () => {
    // ⚠ 对任务书字面值 COALESCE(NULLIF(case_number, '')) 的规格修正：SQLite COALESCE 要求 ≥2 参，
    //   单参形态运行期直接报错（交付实测）；口径 B 无兜底串 ⇒ 逐字等价合法形态 NULLIF。见 service 注释。
    expect(EMPTY_CASE_NUMBER_KEY_SQL).toBe("NULLIF(case_number, '')");
    expect(EMPTY_CASE_NUMBER_WHERE_SQL).toBe("(case_number IS NULL OR case_number = '')");
  });

  it('GROUP BY/WHERE 均引用常量，裸 NULLIF(case_number 字面量全文件恰一处（无手抄第二份）', () => {
    const svc = readSrc('src/db/documentService.ts');
    expect((svc.match(/NULLIF\(case_number/g) || []).length).toBe(1);
    expect(svc).toContain('GROUP BY ${EMPTY_CASE_NUMBER_KEY_SQL}');
    expect(svc).toContain('conds.push(EMPTY_CASE_NUMBER_WHERE_SQL)');
  });

  it('main.js documents:groups handler 存在且薄转发零逻辑 / preload 桥就位', () => {
    const main = readSrc('src/main.js');
    const idx = main.indexOf("ipcMain.handle('documents:groups'");
    expect(idx, 'main.js 缺 documents:groups handler').toBeGreaterThan(-1);
    const body = main.slice(idx, main.indexOf('});', idx) + 3);
    expect(body).toContain("await import('./db/documentService')");
    expect(body).toContain('queryDocumentGroups(opts?.limit)');
    // 零逻辑：注册点内不得出现行整形/装饰/排序（口径 E：行读仍唯一走 documents:query）
    expect(body).not.toMatch(/\.map\(|decorateDocRow|\.sort\(|queryDocuments/);
    const preload = readSrc('src/preload.js');
    const pIdx = preload.indexOf('documentsGroups:');
    expect(pIdx, 'preload 缺 documentsGroups 桥').toBeGreaterThan(-1);
    expect(preload.slice(pIdx, pIdx + 100)).toContain("ipcRenderer.invoke('documents:groups', opts)");
  });

  it('types.d.ts：import 别名 + documentsGroups 成员 + 全局别名三层就位', () => {
    const types = readSrc('src/types.d.ts');
    expect(types).toContain('DocumentGroupRow as _DocumentGroupRow');
    expect(types).toContain(
      'documentsGroups: (opts?: { limit?: number }) => Promise<DocumentGroupRow[] | CaseDomainError>',
    );
    expect(types).toContain('type DocumentGroupRow = _DocumentGroupRow;');
  });
});
