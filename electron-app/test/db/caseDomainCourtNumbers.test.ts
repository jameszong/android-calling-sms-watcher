/**
 * ⑩c-1A 号码级法院绑定（court_numbers）后端契约测试（2026-09-21，设计《代办流程细化设计》§5.3 态 2）。
 *
 * 模式 = caseDomain.test.ts：vi.mock('electron') + 真 initDb + better-sqlite3 直连临时库，零网络。
 *
 * 覆盖（任务书 ⑩c-1A 测试清单逐条）：
 *  A. DDL 幂等（CREATE IF NOT EXISTS + 索引重跑 no-op；initDb 后表与索引就位）；
 *  B. 写通道 bindCourtNumber/unbindCourtNumber：绑定 / 重复绑定 changed:false /
 *     不同原始形态同归一号命中同一行 / 解绑 / 重复解绑 changed:false /
 *     校验四分支（courtId 非正整数、court 查无、空号、归一失败）= { ok:false, error }
 *     无 changed 键且**不触写层**；
 *  C. FK 护栏钉（driver FK=ON）：court_numbers 指向无 court → SQLITE_CONSTRAINT_FOREIGNKEY；
 *     被引用 court 欲删 → 同码拦截（全仓现状**无 court 删除路径**，本钉=未来删除路径的护栏，
 *     绝不级联删绑定，任务书 §1）；
 *  D. case:numberIdentity courtBindings：纯法院绑号出行（⑩c-1 行集扩展）/ 三元组
 *     courtId/courtName/caseCount / 无绑定=空数组 / 既有字段零漂移（整行 toEqual）/
 *     多法院绑按 courtId 升序 / **caseCount 口径钉**（is_current=1 当前归属非历史）；
 *  E. getCaseComms 法院窗（第三窗，读时派生零写）：calls/sms/mms 三表命中带
 *     via_court/courtId/courtName、party_name=null / 异法院号不出现 / 绑号窗优先双窗
 *     同命中**不标** / ⑩c via_recording 派生行优先不标 / 案件无 current 法院 ⇒ 窗空 /
 *     recordings 窗仍绑号专用（法院号录音不出）/ 未标行不带 via_court 键（纯增量形态）；
 *  F. new_number_claim 代办抑制：绑定后 todo:list 消失、解绑后重现（派生不落库；
 *     todoRules 谓词零变更，输入集扩展=调用方）。
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-courtnumbers-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

const dbFile = path.join(tmpDir, 'android_monitor.db');

// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const dbMod: { initDb: () => void } = await import('../../src/database.js');

const cd = await import('../../src/db/caseDomain');
import { upsertCaseFromCaseNumber } from '../../src/db/caseService';
import { CREATE_COURT_NUMBERS_TABLE, COURT_NUMBERS_INDEXES } from '../../src/db/schema';
import type { NumberIdentityRow } from '../../src/db/types';
import type { CourtNumberWriteResult, WorkbenchTodoListResult, DomainError } from '../../src/db/caseDomain';

type SqliteDb = InstanceType<typeof Database>;
type Row = Record<string, unknown>;

function open(): SqliteDb {
  return new Database(dbFile);
}
function q<T>(sql: string, ...p: unknown[]): T[] {
  const db = open();
  try {
    return db.prepare(sql).all(...p) as T[];
  } finally {
    db.close();
  }
}
function g<T>(sql: string, ...p: unknown[]): T | undefined {
  const db = open();
  try {
    return db.prepare(sql).get(...p) as T | undefined;
  } finally {
    db.close();
  }
}
function x(sql: string, ...p: unknown[]): void {
  const db = open();
  try {
    db.prepare(sql).run(...p);
  } finally {
    db.close();
  }
}
/** 捕获 SQL 抛错的 code（FK 拦截钉用）；不抛则返回 null */
function sqlErrCode(fn: () => void): string | null {
  try {
    fn();
    return null;
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
}

function crCount(): number {
  return q<{ c: number }>('SELECT COUNT(*) AS c FROM court_numbers')[0].c;
}

/** 解包写通道成功信封；失败（{ ok:false } 或 DomainError）直接抛 */
function bindOk(r: CourtNumberWriteResult | { ok: false; error: string }): CourtNumberWriteResult {
  if (!r.ok) throw new Error(`bindCourtNumber 意外失败：${r.error}`);
  return r;
}
function failEnvelope(
  r: CourtNumberWriteResult | { ok: false; error: string },
  ctx: string,
): string {
  if (r.ok) throw new Error(`${ctx} 应回失败信封但成功：${JSON.stringify(r)}`);
  return r.error;
}

function identity(numbers: string[]): NumberIdentityRow[] {
  const r = cd.lookupNumberIdentity({ numbers }, dbFile);
  if ('error' in r) throw new Error(`lookupNumberIdentity 意外报错：${r.error}`);
  return r.rows;
}

/** 建一个测试法院（名称唯一计数器防撞 court.name UNIQUE） */
let courtSeq = 0;
function mkCourt(): number {
  courtSeq += 1;
  const r = cd.saveCourt({ name: `测试法院${courtSeq}` }, dbFile) as { courtId?: number; error?: string };
  if (r.courtId === undefined) throw new Error(`saveCourt 失败：${JSON.stringify(r)}`);
  return r.courtId;
}

function listTodos(): WorkbenchTodoListResult {
  const r = cd.listWorkbenchTodos({}, dbFile);
  if ('error' in r) throw new Error(`todo:list 意外报错：${(r as DomainError).error}`);
  return r;
}

const DAY = 86_400_000;
const recentIso = (hoursAgo = 2) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();

/** 法院绑定先于 court 删除（FK RESTRICT），WIPE 顺序即依赖顺序 */
const WIPE = [
  'court_numbers',
  'todo',
  'link_suggestion',
  'agent_representation',
  'party_membership',
  'party_alias',
  'party_contacts',
  'party',
  'contact',
  'case_number',
  'case_court',
  'court_alias',
  'court',
  'merge_log',
  'related_case',
  'call_recordings',
  'mms',
  'calls',
  'sms',
  'court_hearings',
  'court_documents',
  'cases',
];

beforeAll(() => {
  dbMod.initDb();
});

afterEach(() => {
  const db = open();
  try {
    db.exec('BEGIN');
    for (const t of WIPE) db.exec(`DELETE FROM ${t}`);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    db.close();
  }
});

/* ==================== A. DDL 幂等 ==================== */

describe('⑩c-1A DDL：court_numbers 幂等建表', () => {
  it('initDb 后表与 idx_court_numbers_norm 均在 sqlite_master', () => {
    const t = g<{ n: number }>(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='court_numbers'",
    )!;
    const i = g<{ n: number }>(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='index' AND name='idx_court_numbers_norm'",
    )!;
    expect(t.n).toBe(1);
    expect(i.n).toBe(1);
  });

  it('CREATE/索引语句重跑 = no-op，既有行保留（幂等 DDL 纪律）', () => {
    const courtId = mkCourt();
    bindOk(cd.bindCourtNumber({ courtId, number: '02161234567' }, dbFile));
    const db = open();
    try {
      expect(() => {
        db.exec(CREATE_COURT_NUMBERS_TABLE);
        for (const sql of COURT_NUMBERS_INDEXES) db.exec(sql);
        db.exec(CREATE_COURT_NUMBERS_TABLE); // 三跑
      }).not.toThrow();
    } finally {
      db.close();
    }
    expect(crCount()).toBe(1); // 重跑不清行
  });
});

/* ==================== B. 写通道 ==================== */

describe('⑩c-1A 写通道：case:courtNumberBind / case:courtNumberUnbind', () => {
  it('首绑 changed:true；行落归一后号码 + created_at 非空', () => {
    const courtId = mkCourt();
    expect(cd.bindCourtNumber({ courtId, number: '021-6123-4567' }, dbFile)).toEqual({
      ok: true,
      changed: true,
    });
    const row = g<{ normalized_number: string; created_at: string }>(
      'SELECT normalized_number, created_at FROM court_numbers WHERE court_id = ?',
      courtId,
    )!;
    expect(row.normalized_number).toBe('02161234567'); // 归一单一出处 partyContact
    expect(row.created_at).not.toBe('');
  });

  it('重复绑定 = { ok:true, changed:false }；不同原始形态同归一号命中同一行', () => {
    const courtId = mkCourt();
    bindOk(cd.bindCourtNumber({ courtId, number: '02161234567' }, dbFile));
    // '+86 021…'/带括号/全分隔 → 归一后同串（normalizePhoneNumber 剥 +86 与分隔符）
    expect(cd.bindCourtNumber({ courtId, number: '+86 (021) 6123 4567' }, dbFile)).toEqual({
      ok: true,
      changed: false,
    });
    expect(crCount()).toBe(1);
  });

  it('解绑 changed:true；重复解绑 changed:false；按归一键解（原始形态入参解同一行）', () => {
    const courtId = mkCourt();
    bindOk(cd.bindCourtNumber({ courtId, number: '02161234567' }, dbFile));
    expect(cd.unbindCourtNumber({ courtId, number: '0086 021-6123-4567' }, dbFile)).toEqual({
      ok: true,
      changed: true,
    });
    expect(crCount()).toBe(0);
    expect(cd.unbindCourtNumber({ courtId, number: '02161234567' }, dbFile)).toEqual({
      ok: true,
      changed: false,
    });
  });

  it('校验四分支：只回 { ok:false, error }（无 changed 键）且不触写层', () => {
    const courtId = mkCourt();
    const before = crCount();
    const cases: Array<[string, { courtId: number; number: string }, string]> = [
      ['courtId=0', { courtId: 0, number: '13800000000' }, '正整数'],
      ['courtId 非整数', { courtId: 1.5, number: '13800000000' }, '正整数'],
      ['court 查无该行', { courtId: 999999, number: '13800000000' }, '法院不存在'],
      ['number trim 后为空', { courtId, number: '   ' }, '不能为空'],
      ['归一失败（无有效数字）', { courtId, number: '未知' }, '无法归一'],
    ];
    for (const [name, input, msgFragment] of cases) {
      const r = cd.bindCourtNumber(input, dbFile);
      expect(r.ok, `${name} → 应回 { ok:false, error }`).toBe(false);
      if (r.ok) throw new Error('unreachable');
      expect(r.error, name).toContain(msgFragment);
      expect('changed' in r, `${name}：失败信封不得带 changed 键`).toBe(false);
      const u = cd.unbindCourtNumber(input, dbFile);
      expect(u.ok, `${name}（unbind）`).toBe(false);
    }
    expect(crCount()).toBe(before); // 全部未达写层
  });

  it('unbind 对不存在的绑定行幂等（ok:true changed:false），不炸', () => {
    const courtId = mkCourt();
    expect(cd.unbindCourtNumber({ courtId, number: '13800001234' }, dbFile)).toEqual({
      ok: true,
      changed: false,
    });
  });
});

/* ==================== C. FK 护栏钉 ==================== */

describe('⑩c-1A FK 护栏（本驱动 foreign_keys 默认 ON，⑤ P0 修复取证）', () => {
  it('绑到不存在的 court（绕服务层裸插）→ SQLITE_CONSTRAINT_FOREIGNKEY', () => {
    const code = sqlErrCode(() =>
      x(
        `INSERT INTO court_numbers (court_id, normalized_number, created_at) VALUES (999999, '13800000000', 'x')`,
      ),
    );
    expect(code).toBe('SQLITE_CONSTRAINT_FOREIGNKEY');
  });

  it('被绑号引用的 court 欲删 → 同码拦截（RESTRICT，绝不级联删绑定）；解绑后可删', () => {
    // 现状全仓无 court 删除路径（saveCourt 只插/改、法院合并未实现）——
    // 本钉的是**护栏本身**：未来若加删除路径，必须先显式解绑，FK 兜底拦截。
    const courtId = mkCourt();
    bindOk(cd.bindCourtNumber({ courtId, number: '02161234567' }, dbFile));
    const code = sqlErrCode(() => x('DELETE FROM court WHERE id = ?', courtId));
    expect(code).toBe('SQLITE_CONSTRAINT_FOREIGNKEY');
    expect(crCount()).toBe(1); // 绑定未被级联带走
    expect(cd.unbindCourtNumber({ courtId, number: '02161234567' }, dbFile)).toEqual({
      ok: true,
      changed: true,
    });
    x('DELETE FROM court WHERE id = ?', courtId); // 解绑后可删（afterEach WIPE 依赖此语义）
  });
});

/* ==================== D. numberIdentity courtBindings ==================== */

describe('⑩c-1A case:numberIdentity：courtBindings 纯增量', () => {
  it('纯法院绑号出行（行集扩展）；整行 toEqual 钉既有字段零漂移 + 三元组', () => {
    const courtId = mkCourt();
    bindOk(cd.bindCourtNumber({ courtId, number: '+86 021-6123-4567' }, dbFile));
    const rows = identity(['021 6123 4567']);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      number: '02161234567',
      rawNumbers: ['021 6123 4567'],
      isService: false,
      bindings: [],
      courtBindings: [{ courtId, courtName: `测试法院${courtSeq}`, caseCount: 0 }],
    });
  });

  it('无任何归属的号码仍不出行（④a 负例回归）；三绑号+法院号 bindings/courtBindings 并存', () => {
    expect(identity(['13700000007'])).toEqual([]);
    const ca = upsertCaseFromCaseNumber('（2026）云0111民初2841号', {}, dbFile);
    const p = cd.addCaseParty(
      { caseId: ca.id, side: 'plaintiff', newParty: { name: '张三' } },
      dbFile,
    ) as { partyId: number };
    const c1 = cd.addPartyContact({ partyId: p.partyId, rawNumber: '13855556666' }, dbFile) as {
      contactId: number;
    };
    const courtId = mkCourt();
    bindOk(cd.bindCourtNumber({ courtId, number: '13855556666' }, dbFile));
    const rows = identity(['13855556666']);
    expect(rows).toHaveLength(1);
    expect(rows[0].bindings).toHaveLength(1);
    expect(rows[0].bindings[0].contactId).toBe(c1.contactId); // ④a 解绑键原样
    expect(rows[0].courtBindings).toHaveLength(1);
    expect(rows[0].courtBindings[0].courtId).toBe(courtId);
  });

  it('一号绑多法院 → courtBindings 多条，按 courtId 升序', () => {
    const x1 = mkCourt();
    const x2 = mkCourt();
    bindOk(cd.bindCourtNumber({ courtId: x2, number: '02199998888' }, dbFile));
    bindOk(cd.bindCourtNumber({ courtId: x1, number: '02199998888' }, dbFile));
    const [row] = identity(['02199998888']);
    expect(row.courtBindings.map((b) => b.courtId)).toEqual([x1, x2].sort((a, b) => a - b));
  });

  it('caseCount 口径钉 = case_court is_current=1 的 DISTINCT case_id（当前归属非历史）', () => {
    const courtId = mkCourt();
    const other = mkCourt();
    bindOk(cd.bindCourtNumber({ courtId, number: '02112340000' }, dbFile));
    expect(identity(['02112340000'])[0].courtBindings[0].caseCount).toBe(0); // 法院无案件
    const ca = cd.createCase({ title: '案A' }, dbFile) as { caseId: number };
    const cb = cd.createCase({ title: '案B' }, dbFile) as { caseId: number };
    cd.setCaseCourt({ caseId: ca.caseId, courtId }, dbFile);
    cd.setCaseCourt({ caseId: cb.caseId, courtId }, dbFile);
    expect(identity(['02112340000'])[0].courtBindings[0].caseCount).toBe(2);
    // 案B 改挂他院：旧行降为 is_current=0 → 只数当前归属（历史行不计入）
    cd.setCaseCourt({ caseId: cb.caseId, courtId: other }, dbFile);
    expect(identity(['02112340000'])[0].courtBindings[0].caseCount).toBe(1);
  });
});

/* ==================== E. getCaseComms 法院窗 ==================== */

describe('⑩c-1A getCaseComms：第三窗＝法院窗（读时派生，calls/sms/mms 零写）', () => {
  function seededCase(): { caseId: number; courtId: number } {
    const ca = cd.createCase({ title: '法院窗案' }, dbFile) as { caseId: number };
    const courtId = mkCourt();
    cd.setCaseCourt({ caseId: ca.caseId, courtId }, dbFile);
    return { caseId: ca.caseId, courtId };
  }
  function comms(caseId: number) {
    const r = cd.getCaseComms({ caseId }, dbFile);
    if ('error' in r) throw new Error(`getCaseComms 意外报错：${r.error}`);
    return r as {
      calls: Row[];
      sms: Row[];
      mms: Row[];
      recordings: Row[];
    };
  }

  it('法院号三表命中（三形态各喂一表）→ via_court/courtId/courtName + party_name null', () => {
    const { caseId, courtId } = seededCase();
    bindOk(cd.bindCourtNumber({ courtId, number: '02161234567' }, dbFile));
    x("INSERT INTO calls (time, direction, number, duration) VALUES ('2026-03-01 10:00:00','in','02161234567',60)");
    x("INSERT INTO sms (time, direction, number, content) VALUES ('2026-03-01 09:00:00','in','+8602161234567','送达通知')");
    x("INSERT INTO mms (time, direction, number, subject, content, attachment_count) VALUES ('2026-03-01 09:30:00','in','008602161234567','材料','见附件',1)");
    const r = comms(caseId);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatchObject({
      number: '02161234567',
      party_name: null,
      via_court: true,
      courtId,
      courtName: `测试法院${courtSeq}`,
    });
    expect(r.sms).toHaveLength(1);
    expect(r.sms[0]).toMatchObject({ via_court: true, courtId }); // +86 裸形态被三形态窗罩住
    expect(r.mms).toHaveLength(1);
    expect(r.mms[0]).toMatchObject({ via_court: true, courtId });
    // 写侧零扰动：calls/sms/mms 行数与内容不因读投影变化（读时派生红线）
    expect(q<{ c: number }>('SELECT COUNT(*) AS c FROM calls')[0].c).toBe(1);
    expect(g<{ court_linked: number }>(
      "SELECT COUNT(*) AS court_linked FROM calls WHERE number = '02161234567' AND time = '2026-03-01 10:00:00'",
    )!.court_linked).toBe(1);
  });

  it('异法院绑号不进本案窗；案件无 current 法院 ⇒ 法院窗空', () => {
    const { caseId } = seededCase();
    const other = mkCourt();
    bindOk(cd.bindCourtNumber({ courtId: other, number: '02199998888' }, dbFile));
    x("INSERT INTO calls (time, direction, number, duration) VALUES ('2026-03-01 10:00:00','in','02199998888',60)");
    expect(comms(caseId).calls).toHaveLength(0); // 异法院号不出（courtId 自身无绑号）
    // 案件无 current 法院行 ⇒ 法院窗空（任务书 §4）
    const fresh = cd.createCase({ title: '无法院案' }, dbFile) as { caseId: number };
    expect(comms(fresh.caseId).calls).toHaveLength(0);
  });

  it('双窗同命中不标：绑号窗优先（via_court 键不出现）；⑩c 派生行优先于法院标记', () => {
    const { caseId, courtId } = seededCase();
    const p = cd.addCaseParty(
      { caseId, side: 'plaintiff', newParty: { name: '张三' } },
      dbFile,
    ) as { partyId: number };
    cd.addPartyContact({ partyId: p.partyId, rawNumber: '13855556666' }, dbFile);
    bindOk(cd.bindCourtNumber({ courtId, number: '13855556666' }, dbFile)); // 同号又是法院号
    x("INSERT INTO calls (time, direction, number, duration) VALUES ('2026-03-01 10:00:00','in','13855556666',60)");
    const r = comms(caseId);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].party_name).toBe('张三');
    expect('via_court' in r.calls[0]).toBe(false); // 绑号窗优先，不标（⑩c 先例逐字同构）
    expect(r.calls[0].via_recording).toBe(false);
    // （派生行 vs 法院窗优先序另见下一用例）
  });

  it('⑩c 派生集独占 + 号码同时在法院窗 → via_recording:true，无 via_court 键', () => {
    const { caseId, courtId } = seededCase(); // 无当事人案（caseParty 空亦可）
    bindOk(cd.bindCourtNumber({ courtId, number: '02177776666' }, dbFile));
    const cid = Number(
      open()
        .prepare(
          `INSERT INTO calls (time, direction, number, duration) VALUES ('2026-03-01 10:00:00','in','02177776666',60)`,
        )
        .run().lastInsertRowid,
    );
    x(
      `INSERT INTO call_recordings (device_serial, number, call_start_ms, status, case_id, call_id)
       VALUES ('S1','02177776666',1772000000000,'finalized',?,?)`,
      caseId,
      cid,
    );
    const r = comms(caseId);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatchObject({ via_recording: true });
    expect('via_court' in r.calls[0]).toBe(false);
  });

  it('sms 法院号且正文含本案串（双径命中）→ 法院标记优先、party_name 仍 null；纯正文未绑行不标（原形态）', () => {
    const ca = upsertCaseFromCaseNumber('（2026）云0111民初3300号', {}, dbFile);
    const courtId = mkCourt();
    cd.setCaseCourt({ caseId: ca.id, courtId }, dbFile);
    bindOk(cd.bindCourtNumber({ courtId, number: '10685551234' }, dbFile));
    x(
      "INSERT INTO sms (time, direction, number, content) VALUES ('2026-03-01 09:00:00','in','10685551234',?)",
      '【法院】（2026）云0111民初3300号 电子送达',
    );
    x("INSERT INTO sms (time, direction, number, content) VALUES ('2026-03-02 09:00:00','in','10689999999',?)", '正文含案号（2026）云0111民初3300号但未绑且未绑院');
    const r = comms(ca.id);
    expect(r.sms).toHaveLength(2);
    const courtRow = r.sms.find((s) => s.number === '10685551234')!;
    expect(courtRow).toMatchObject({ via_court: true, courtId, party_name: null });
    const contentRow = r.sms.find((s) => s.number === '10689999999')!;
    expect('via_court' in contentRow).toBe(false); // 正文径原形态逐字
    expect(contentRow.party_name).toBeNull();
  });

  it('recordings 窗仍绑号专用：法院号录音不出行（法院窗三表共用不含 call_recordings）', () => {
    const { caseId, courtId } = seededCase();
    bindOk(cd.bindCourtNumber({ courtId, number: '02161234567' }, dbFile));
    x(
      `INSERT INTO call_recordings (device_serial, number, call_start_ms, status)
       VALUES ('S1','02161234567',1772000000000,'finalized')`,
    );
    const r = comms(caseId);
    expect(r.recordings).toHaveLength(0);
    // 表里确有该录音行（负断言的前提钉：不是没种上）
    expect(q<{ c: number }>('SELECT COUNT(*) AS c FROM call_recordings')[0].c).toBe(1);
  });

  it('既有绑号窗口径零变更回归：无法院绑定案件的行为与 ⑩c 收口态一致（行不含 courtId 键）', () => {
    const ca = upsertCaseFromCaseNumber('（2026）云0111民初3301号', {}, dbFile);
    const p = cd.addCaseParty(
      { caseId: ca.id, side: 'plaintiff', newParty: { name: '李四' } },
      dbFile,
    ) as { partyId: number };
    cd.addPartyContact({ partyId: p.partyId, rawNumber: '13811112222' }, dbFile);
    x("INSERT INTO calls (time, direction, number, duration) VALUES ('2026-03-01 10:00:00','in','13811112222',60)");
    const r = comms(ca.id);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatchObject({ party_name: '李四', via_recording: false });
    expect('via_court' in r.calls[0]).toBe(false);
    expect('courtId' in r.calls[0]).toBe(false);
  });
});

/* ==================== F. new_number_claim 代办抑制 ==================== */

describe('⑩c-1A 代办抑制：法院绑定并入 boundNumbers 输入集（todoRules 谓词零变更）', () => {
  const N = '13712349876';
  const key = `new_number:${N}`;

  function hasTodo(): boolean {
    return listTodos().todos.some((t) => t.todoKey === key);
  }

  it('≥K 通信未绑 → 出现；绑定法院 → 消失；解绑 → 重现（派生不落库）', () => {
    x("INSERT INTO sms (time, direction, number, content) VALUES (?,'in',?,'开庭通知')", recentIso(1), N);
    x("INSERT INTO sms (time, direction, number, content) VALUES (?,'in',?,'送达通知')", recentIso(2), N);
    x("INSERT INTO calls (time, direction, number, duration) VALUES (?,'in',?,30)", recentIso(3), N);
    expect(hasTodo()).toBe(true);
    const courtId = mkCourt();
    bindOk(cd.bindCourtNumber({ courtId, number: N }, dbFile));
    expect(hasTodo()).toBe(false);
    bindOk(cd.unbindCourtNumber({ courtId, number: `+86 ${N.slice(0, 3)}-${N.slice(3, 7)}-${N.slice(7)}` }, dbFile));
    expect(hasTodo()).toBe(true);
  });

  it('当事人绑定回归钉：party_contacts 生效绑仍抑制（合并集不破旧行为）', () => {
    x("INSERT INTO sms (time, direction, number, content) VALUES (?,'in',?,'x')", recentIso(1), N);
    x("INSERT INTO sms (time, direction, number, content) VALUES (?,'in',?,'x')", recentIso(1), N);
    x("INSERT INTO sms (time, direction, number, content) VALUES (?,'in',?,'x')", recentIso(1), N);
    const ca = upsertCaseFromCaseNumber('（2026）云0111民初3302号', {}, dbFile);
    const p = cd.addCaseParty(
      { caseId: ca.id, side: 'plaintiff', newParty: { name: '王五' } },
      dbFile,
    ) as { partyId: number };
    cd.addPartyContact({ partyId: p.partyId, rawNumber: N }, dbFile);
    expect(hasTodo()).toBe(false);
  });
});
