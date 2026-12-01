/**
 * 原告证件号后 4 位查询（2026-12-01 法院签收回执 v2 / A2；任务书 §3.3）。
 *
 * 零生产库：setTestDbPath + 最小五表夹具（party / party_membership /
 * case_number / cases / sms）。夹具按生产事实构造：
 *  - 目标案（2026）黔0181民初7951号（cases.id=3）无 party_membership；
 *  - 该案短信 id=39835 抬头含「上海金锜镒信息服务有限公司」；
 *  - 该公司 party.id=1，USCC 尾 4 位 `4U2Q`（含字母），在另案有活跃 plaintiff membership。
 *
 * 钉死语义：
 *  - 案号路径：normalizeCaseNumber（半角括号归全角）→ case_number 域表 ∪ cases.case_number
 *    → side='plaintiff' 且 exit_status IS NULL → 终态 party（merged_into 一跳）→ 末 4 位；
 *    side_index 升序取首，**不自动试其余原告**；
 *  - 断链兜底：smsId/sourceText 正文对「有 plaintiff 身份且证件号非空」的终态 party
 *    做 includes(party.name) 完全匹配，**恰好唯一**才用；多命中/无命中 → null；
 *  - 禁止「全库唯一原告」自动兜底。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

import { setTestDbPath } from '../../src/db/connection';
import { findPlaintiffIdLast4 } from '../../src/db/partyQuery';

let tmpDir = '';
let dbFile = '';

const TARGET_CASE = '（2026）黔0181民初7951号';
const HIT_CASE = '（2025）云2504民初2495号';
const HIT_CASE_2 = '（2025）云2504民初4991号';
const COMPANY = '上海金锜镒信息服务有限公司';
const USCC = '91310000MA1FL04U2Q'; // 18 位、尾 4 位 4U2Q

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-party-query-'));
  dbFile = path.join(tmpDir, 'android_monitor.db');
  setTestDbPath(dbFile);
  const db = new Database(dbFile);
  try {
    db.exec(`
      CREATE TABLE party (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT,
        name TEXT NOT NULL,
        id_kind TEXT,
        id_number TEXT,
        normalized_id_number TEXT,
        merged_into INTEGER
      );
      CREATE TABLE party_membership (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        case_id INTEGER NOT NULL,
        party_id INTEGER NOT NULL,
        side TEXT,
        side_index INTEGER,
        exit_status TEXT,
        UNIQUE (case_id, party_id)
      );
      CREATE TABLE case_number (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        case_id INTEGER NOT NULL,
        case_number TEXT NOT NULL UNIQUE
      );
      CREATE TABLE cases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        case_number TEXT,
        parties_json TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE sms (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        content TEXT
      );
    `);
  } finally {
    db.close();
  }
});

afterEach(() => {
  setTestDbPath(null);
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* Windows 句柄偶发未释放，忽略 */
  }
});

function rawDb(): Database {
  return new Database(dbFile);
}

function insertParty(row: {
  id?: number;
  name: string;
  idNumber?: string | null;
  normalized?: string | null;
  mergedInto?: number | null;
  kind?: string | null;
}): number {
  const db = rawDb();
  try {
    const info = db
      .prepare(
        `INSERT INTO party (id, kind, name, id_kind, id_number, normalized_id_number, merged_into)
         VALUES (?, ?, ?, '统一社会信用代码', ?, ?, ?)`,
      )
      .run(
        row.id ?? null,
        row.kind ?? 'org',
        row.name,
        row.idNumber ?? null,
        row.normalized ?? row.idNumber ?? null,
        row.mergedInto ?? null,
      );
    return Number(info.lastInsertRowid);
  } finally {
    db.close();
  }
}

function insertMembership(
  caseId: number,
  partyId: number,
  opts: { side?: string; sideIndex?: number | null; exitStatus?: string | null } = {},
): void {
  const db = rawDb();
  try {
    db.prepare(
      `INSERT INTO party_membership (case_id, party_id, side, side_index, exit_status)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(
      caseId,
      partyId,
      opts.side ?? 'plaintiff',
      opts.sideIndex === undefined ? 1 : opts.sideIndex,
      opts.exitStatus ?? null,
    );
  } finally {
    db.close();
  }
}

function insertCase(id: number, caseNumber: string): void {
  const db = rawDb();
  try {
    db.prepare('INSERT INTO cases (id, case_number, parties_json) VALUES (?, ?, ?)').run(
      id,
      caseNumber,
      '[]',
    );
  } finally {
    db.close();
  }
}

function insertCaseNumberRow(caseId: number, caseNumber: string): void {
  const db = rawDb();
  try {
    db.prepare('INSERT INTO case_number (case_id, case_number) VALUES (?, ?)').run(
      caseId,
      caseNumber,
    );
  } finally {
    db.close();
  }
}

function insertSms(id: number, content: string | null): number {
  const db = rawDb();
  try {
    const info = db.prepare('INSERT INTO sms (id, content) VALUES (?, ?)').run(id, content);
    return Number(info.lastInsertRowid);
  } finally {
    db.close();
  }
}

/** 生产同构夹具：目标案无 membership；公司在另案有活跃 plaintiff membership。 */
function seedProductionTarget(): { smsId: number } {
  insertParty({ id: 1, name: COMPANY, idNumber: USCC });
  insertCase(3, TARGET_CASE);
  insertCase(2495, HIT_CASE);
  insertMembership(2495, 1, { side: 'plaintiff', sideIndex: 1 });
  const smsId = insertSms(
    39835,
    '【清镇市人民法院】上海金锜镒信息服务有限公司：本院受理……请查收电子送达文书。',
  );
  return { smsId };
}

/* ============================ 案号路径 ============================ */

describe('findPlaintiffIdLast4：案号路径（normalize → 域表/旧表双路 → 原告 → 终态 party）', () => {
  it('案号命中 case_number 域表 → 末 4 位含字母（4U2Q）；半角括号归一后同样命中', () => {
    insertParty({ id: 1, name: COMPANY, idNumber: USCC });
    insertCase(2495, HIT_CASE);
    insertCaseNumberRow(2495, HIT_CASE);
    insertMembership(2495, 1);

    expect(findPlaintiffIdLast4({ caseNumber: HIT_CASE })).toBe('4U2Q');
    expect(findPlaintiffIdLast4({ caseNumber: '(2025)云2504民初2495号' })).toBe('4U2Q');
  });

  it('cases.case_number 双路命中（域表无行时）', () => {
    insertParty({ id: 1, name: COMPANY, idNumber: USCC });
    insertCase(4991, HIT_CASE_2);
    insertMembership(4991, 1);

    expect(findPlaintiffIdLast4({ caseNumber: HIT_CASE_2 })).toBe('4U2Q');
  });

  it('side_index 最小者优先（多原告不自动试其余）', () => {
    insertParty({ id: 1, name: '原告甲', idNumber: '91310000MA1FL00002' });
    insertParty({ id: 2, name: '原告乙', idNumber: '91310000MA1FL00001' });
    insertCase(10, HIT_CASE);
    insertMembership(10, 1, { sideIndex: 2 });
    insertMembership(10, 2, { sideIndex: 1 });

    expect(findPlaintiffIdLast4({ caseNumber: HIT_CASE })).toBe('0001');
  });

  it('side_index 最小的原告无证件号 → null（不自动试下一个原告）', () => {
    insertParty({ id: 1, name: '原告甲', idNumber: null });
    insertParty({ id: 2, name: '原告乙', idNumber: '91310000MA1FL00001' });
    insertCase(11, HIT_CASE);
    insertMembership(11, 1, { sideIndex: 1 });
    insertMembership(11, 2, { sideIndex: 2 });

    expect(findPlaintiffIdLast4({ caseNumber: HIT_CASE })).toBeNull();
  });

  it('终态 party：membership 指向已并主体（merged_into 一跳）→ 取终态证件号', () => {
    insertParty({ id: 1, name: COMPANY, idNumber: USCC });
    insertParty({ id: 2, name: COMPANY, idNumber: null, mergedInto: 1 });
    insertCase(12, HIT_CASE);
    insertMembership(12, 2);

    expect(findPlaintiffIdLast4({ caseNumber: HIT_CASE })).toBe('4U2Q');
  });

  it('退出 membership（exit_status 非空）不算活跃 → null', () => {
    insertParty({ id: 1, name: COMPANY, idNumber: USCC });
    insertCase(13, HIT_CASE);
    insertMembership(13, 1, { exitStatus: 'withdrawn' });

    expect(findPlaintiffIdLast4({ caseNumber: HIT_CASE })).toBeNull();
  });

  it('被告身份的 membership 不参与 → null', () => {
    insertParty({ id: 1, name: COMPANY, idNumber: USCC });
    insertCase(14, HIT_CASE);
    insertMembership(14, 1, { side: 'defendant' });

    expect(findPlaintiffIdLast4({ caseNumber: HIT_CASE })).toBeNull();
  });

  it('案号无任何 membership（目标案）→ null（交给断链兜底）', () => {
    seedProductionTarget();
    expect(findPlaintiffIdLast4({ caseNumber: TARGET_CASE })).toBeNull();
  });

  it('normalized_id_number 为空时回退 id_number（全角/小写归一后取末 4 位）', () => {
    insertParty({ id: 1, name: COMPANY, idNumber: '91310000ma1fl04u2q', normalized: null });
    insertCase(15, HIT_CASE);
    insertMembership(15, 1);

    expect(findPlaintiffIdLast4({ caseNumber: HIT_CASE })).toBe('4U2Q');
  });

  it('案号路径命中即不再走断链兜底（即使正文同时含多个原告名）', () => {
    insertParty({ id: 1, name: COMPANY, idNumber: USCC });
    insertParty({ id: 2, name: '另一原告有限公司', idNumber: '91310000MA1FL00001' });
    insertCase(16, HIT_CASE);
    insertMembership(16, 1);

    expect(
      findPlaintiffIdLast4({
        caseNumber: HIT_CASE,
        sourceText: `${COMPANY} 与 另一原告有限公司`,
      }),
    ).toBe('4U2Q');
  });
});

/* ============================ 断链兜底 ============================ */

describe('findPlaintiffIdLast4：断链兜底（短信正文原告名唯一完全匹配，禁止全库唯一自动）', () => {
  it('生产目标案：案号落空 + smsId 正文抬头唯一命中 → 4U2Q', () => {
    const { smsId } = seedProductionTarget();
    expect(findPlaintiffIdLast4({ caseNumber: TARGET_CASE, smsId })).toBe('4U2Q');
  });

  it('sourceText 直传（批量粘贴文本）同样唯一命中', () => {
    seedProductionTarget();
    expect(
      findPlaintiffIdLast4({
        caseNumber: TARGET_CASE,
        sourceText: `【清镇市人民法院】${COMPANY}……`,
      }),
    ).toBe('4U2Q');
  });

  it('无案号、仅 smsId 也能靠抬头兜底', () => {
    const { smsId } = seedProductionTarget();
    expect(findPlaintiffIdLast4({ smsId })).toBe('4U2Q');
  });

  it('正文含两个原告名 → 歧义 → null', () => {
    insertParty({ id: 1, name: COMPANY, idNumber: USCC });
    insertParty({ id: 2, name: '另一原告有限公司', idNumber: '91310000MA1FL00001' });
    insertCase(20, HIT_CASE);
    insertMembership(20, 1);
    insertMembership(21, 2);
    insertCase(21, HIT_CASE_2);

    expect(
      findPlaintiffIdLast4({ sourceText: `${COMPANY} 与 另一原告有限公司 共同……` }),
    ).toBeNull();
  });

  it('正文不含任何原告名 → null', () => {
    seedProductionTarget();
    expect(
      findPlaintiffIdLast4({ sourceText: '【清镇市人民法院】某某无关公司……' }),
    ).toBeNull();
  });

  it('唯一命中但该 party 无证件号 → null', () => {
    insertParty({ id: 1, name: COMPANY, idNumber: null });
    insertCase(22, HIT_CASE);
    insertMembership(22, 1);

    expect(findPlaintiffIdLast4({ sourceText: `【法院】${COMPANY}……` })).toBeNull();
  });

  it('禁止「全库唯一持证原告」自动兜底：无案号/正文/短信 → null', () => {
    seedProductionTarget();
    expect(findPlaintiffIdLast4({})).toBeNull();
    expect(findPlaintiffIdLast4({ caseNumber: null, smsId: null, sourceText: null })).toBeNull();
  });

  it('只有被告身份的 party 同名 → 不参与兜底 → null', () => {
    insertParty({ id: 1, name: COMPANY, idNumber: USCC });
    insertCase(23, HIT_CASE);
    insertMembership(23, 1, { side: 'defendant' });

    expect(findPlaintiffIdLast4({ sourceText: `【法院】${COMPANY}……` })).toBeNull();
  });

  it('plaintiff 但 exit_status 非空（已退出）→ 不参与兜底 → null（与案号路径同口径）', () => {
    insertParty({ id: 1, name: COMPANY, idNumber: USCC });
    insertCase(25, HIT_CASE);
    insertMembership(25, 1, { exitStatus: 'withdrawn' });

    expect(findPlaintiffIdLast4({ sourceText: `【法院】${COMPANY}……` })).toBeNull();
  });

  it('终态 party 的姓名/证件号参与匹配（membership 挂已并主体）', () => {
    insertParty({ id: 1, name: COMPANY, idNumber: USCC });
    insertParty({ id: 2, name: COMPANY, idNumber: null, mergedInto: 1 });
    insertCase(24, HIT_CASE);
    insertMembership(24, 2);

    expect(findPlaintiffIdLast4({ sourceText: `【法院】${COMPANY}……` })).toBe('4U2Q');
  });

  it('smsId 命中但 content 为 NULL → null 不抛', () => {
    seedProductionTarget();
    const smsId = insertSms(40000, null);
    expect(findPlaintiffIdLast4({ smsId })).toBeNull();
  });
});