/**
 * M2 案件域读写服务测试（五切片①a 后端契约卡，任务书 §5.2 全清单）。
 *
 * 模式 = getAllCaseNumbers/domainMigration：vi.mock('electron') + 真 initDb +
 * 真 SQL 临时库（better-sqlite3 直连断言），零网络零 UI。
 *
 * 覆盖（§5.2 逐条）：
 *  ① listV2 行形状全字段 / party_summary / checklist（主案号口径；无主案号=null）/
 *    latest_events（近 2 条 DESC）/ 诉前零案号案件合法进列表 / close_method 透出；
 *  ② numberAdd：归一入库 / 他案冲突 conflictCaseId / 代字命中法院移转（单 current、
 *    旧行 valid_to）/ 代字缺失 courtPending / 首号自动主 / **双写缓存断言**（§3.1）；
 *  ③ numberSetPrimary：demote+promote+缓存切换+current_stage 重派生；
 *  ④ numberReassign：merge_log(kind='case_number') 落行 / 双方缓存同步 /
 *    三态主案号规则（源失去主=允许无主；目标无主=自动升主；目标有主=保持 0）；
 *  ⑤ partyAdd / Exit / Agents（>2 报错、self 报错）/ verify 冲突 / merge
 *    （三表迁移 + merged_into + 已并再并报错）；
 *  ⑥ contactAdd 服务号拒绑 / 同号复用 contact / contactRevoke 只置 valid_to 不删行；
 *  ⑦ court:save name/standard_code 两类冲突 / aliasAdd / courtSet 移转 + 缓存；
 *  ⑧ timelineV2：case_id 键同轴 / 双维筛选 / 诉前材料标「诉前」/ sms 单径（卡⑥）/
 *    **时区 8 小时回归**（对齐 db.test.ts:395 口径）；
 *  ⑨ comms：绑/未绑/服务号三态 / 录音行带 asr 字段 / limit；
 *  ⑩ hearings：case_number_id 聚合 + 旧串兜底、time DESC；
 *  ⑪ ensure 委托等价（upsertCaseFromCaseNumber 幂等 + 追加域行）+
 *    migrateCasesToDomain 重跑无重复 case_number；
 *  ⑫ syncLegacyCaches「无域行保留现值」规则；
 *  ⑬ §9 性能冒烟（30 案 × 5000 短信，计时打印，不硬断言）。
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import type { TimelineEventV2 } from '../../src/db/caseDomain';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-casedomain-m2-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

const dbFile = path.join(tmpDir, 'android_monitor.db');

// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const dbMod: { initDb: () => void } = await import('../../src/database.js');

const cd = await import('../../src/db/caseDomain');
import {
  upsertCaseFromCaseNumber,
  closeCase,
  reopenCase,
  getCaseByNumber,
} from '../../src/db/caseService';
import { migrateCasesToDomain } from '../../src/db/domainMigration';
import type { CaseListV2Options, CaseListV2Result, CaseListRowV2 } from '../../src/db/caseDomain';

/** P2-4：listCasesV2 现在可返回 DomainError（域表门禁）；测试统一走此解包器 */
function lv2(opts: CaseListV2Options = {}): CaseListV2Result {
  const r = cd.listCasesV2(opts, dbFile);
  if ('error' in r) throw new Error(`listCasesV2 意外报错：${r.error}`);
  return r;
}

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

/** §3.1 双写缓存不变量的复用断言（域行存在时） */
function assertDualWriteCache(caseId: number): void {
  const c = g<{ case_number: string | null; court_name: string | null }>(
    'SELECT case_number, court_name FROM cases WHERE id = ?',
    caseId,
  )!;
  const primary = g<{ case_number: string }>(
    'SELECT case_number FROM case_number WHERE case_id = ? AND is_primary = 1',
    caseId,
  );
  const hasAny = q<{ n: number }>('SELECT COUNT(*) AS n FROM case_number WHERE case_id = ?', caseId)[0]
    .n;
  if (hasAny > 0) {
    expect(c.case_number, 'cases.case_number 缓存 = 主案号串').toBe(primary?.case_number ?? null);
  }
  const curCourt = g<{ name: string }>(
    `SELECT ct.name FROM case_court cc JOIN court ct ON ct.id = cc.court_id
      WHERE cc.case_id = ? AND cc.is_current = 1`,
    caseId,
  );
  const hasCourtRow = q<{ n: number }>('SELECT COUNT(*) AS n FROM case_court WHERE case_id = ?', caseId)[0]
    .n;
  if (hasCourtRow > 0) {
    expect(c.court_name, 'cases.court_name 缓存 = 当前法院名').toBe(curCourt?.name ?? null);
  }
}

const WIPE_TABLES = [
  'agent_representation',
  'party_membership',
  'party_alias',
  'party_contacts',
  'party',
  'contact',
  'case_number',
  'case_court',
  'court_alias',
  // D14-4 起时间轴会读 court_numbers；本文件若插过法院电话行，
  // 必须在 court 之前清（FK RESTRICT：court_numbers.court_id REFERENCES court(id)）
  'court_numbers',
  'court',
  'link_suggestion',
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
    for (const t of WIPE_TABLES) db.exec(`DELETE FROM ${t}`);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    db.close();
  }
});

const NUM_A = '（2026）云0111民初2841号';
const NUM_B = '（2026）云0111民终66号';
const NUM_C = '（2025）京0105民初12345号';

/* ==================== ① listV2 形状 ==================== */

describe('case:listV2', () => {
  it('行形状全字段 + party_summary/checklist/latest_events 派生', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, { title: '借款纠纷' }, dbFile);
    // 当事人：原告 2（1 已退出不计）、被告 1、代理人 1
    const p1 = cd.addCaseParty({ caseId: ca.id, side: 'plaintiff', newParty: { name: '张三' } }, dbFile);
    const p2 = cd.addCaseParty({ caseId: ca.id, side: 'plaintiff', newParty: { name: '李四' } }, dbFile);
    const p3 = cd.addCaseParty({ caseId: ca.id, side: 'defendant', newParty: { name: '王五公司' } }, dbFile);
    expect('error' in p1).toBe(false);
    const lawyer = cd.saveParty({ name: '钱律师' }, dbFile);
    expect('partyId' in lawyer).toBe(true);
    const agents = cd.setPartyAgents(
      { membershipId: (p3 as { membershipId: number }).membershipId, agentPartyIds: [(lawyer as { partyId: number }).partyId], scope: 'general' },
      dbFile,
    );
    expect(agents).toEqual({ ok: true });
    cd.exitCaseParty({ membershipId: (p2 as { membershipId: number }).membershipId, exitStatus: 'withdrawn' }, dbFile);

    // 清单：主案号下 2 个不同归档项
    const cnId = g<{ id: number }>('SELECT id FROM case_number WHERE case_number = ?', NUM_A)!.id;
    x("INSERT INTO court_documents (document_name, case_number, case_number_id, case_id, archive_item, download_time) VALUES ('a.pdf', ?, ?, ?, 'p01', '2026-03-01T00:00:00.000Z')", NUM_A, cnId, ca.id);
    x("INSERT INTO court_documents (document_name, case_number, case_number_id, case_id, archive_item, download_time) VALUES ('b.pdf', ?, ?, ?, 'p06', '2026-03-02T00:00:00.000Z')", NUM_A, cnId, ca.id);
    x("INSERT INTO court_documents (document_name, case_number, case_number_id, case_id, archive_item, download_time) VALUES ('c.pdf', ?, ?, ?, 'p01', '2026-03-03T00:00:00.000Z')", NUM_A, cnId, ca.id);
    // 最新事件候选：文书 03-03 与 03-02
    x("INSERT INTO sms (time, direction, number, content) VALUES ('2026-01-01T00:00:00.000Z','received','106812345',?)", `送达通知：${NUM_A}`);

    const { rows, total } = lv2({});
    expect(total).toBe(1);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(Object.keys(row).sort()).toEqual(
      [
        // 'alias' 随 D14-5/6 案件别名进行形状（本断言旧清单漏列，一直红）
        'alias', 'case_numbers', 'case_type', 'checklist', 'close_method', 'cause', 'current_court_name',
        'current_stage', 'folder_path', 'id', 'latest_events', 'next_hearing_at', 'our_role',
        'party_summary', 'status', 'subject_amount', 'title',
      ].sort(),
    );
    expect(row.title).toBe('借款纠纷');
    expect(row.current_stage).toBe('first');
    expect(row.checklist).toEqual({ total: 10, done: 2 }); // distinct 归档项 p01/p06（p01 两份算一项）
    expect(row.party_summary).toMatchObject({ plaintiff: 1, defendant: 1, third_party: 0, agents: 1 });
    expect(row.party_summary.label).toBe('张三 → 王五公司');
    expect(row.latest_events).toHaveLength(2);
    // N1（2026-10-28 用户裁决：建案事件为时间线首事件）：建案时刻 = now（自动归案），
    // 晚于本案全部文书（最晚 2026-03-03）⇒ case_created 居首，文书次之。
    expect(row.latest_events.map((e) => e.kind)).toEqual(['case_created', 'document']);
    expect(row.latest_events[0].at >= row.latest_events[1].at).toBe(true); // 时间 DESC
    expect(row.case_numbers[0]).toMatchObject({ case_number: NUM_A, is_primary: 1, type_code: '民初' });
  });

  it('D15 角标计数：allCount/activeCount/closedCount 为全库口径，不随 status/keyword 筛选变化', () => {
    // 3 在办 + 1 已结
    upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    upsertCaseFromCaseNumber(NUM_C, {}, dbFile);
    const active3 = cd.createCase({ title: 'D15 咨询案' }, dbFile);
    expect('caseId' in active3).toBe(true);
    const closedCase = cd.createCase({ title: 'D15 已结案' }, dbFile);
    expect('caseId' in closedCase).toBe(true);
    closeCase((closedCase as { caseId: number }).caseId, '调解', dbFile);

    const all = lv2({});
    expect(all).toMatchObject({ total: 4, allCount: 4, activeCount: 3, closedCount: 1 });

    // 切「在办」：total 收窄，三个角标原封不动（旧缺陷：变 3-3-0）
    expect(lv2({ status: 'active' })).toMatchObject({ total: 3, allCount: 4, activeCount: 3, closedCount: 1 });
    // 切「已结」
    expect(lv2({ status: 'closed' })).toMatchObject({ total: 1, allCount: 4, activeCount: 3, closedCount: 1 });
    // keyword 收窄到 0 命中：角标仍是全库事实
    expect(lv2({ keyword: '不存在的关键字' })).toMatchObject({ total: 0, allCount: 4, activeCount: 3, closedCount: 1 });
    // limit 只收窄 rows，不影响 total 与角标
    const paged = lv2({ limit: 1 });
    expect(paged.rows).toHaveLength(1);
    expect(paged).toMatchObject({ total: 4, allCount: 4, activeCount: 3, closedCount: 1 });
  });

  it('无主案号案件 checklist=null；有案号无文书 done=0', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    x('UPDATE case_number SET is_primary = 0 WHERE case_id = ?', ca.id);
    const { rows } = lv2({});
    expect(rows[0].checklist).toBeNull();
    x('UPDATE case_number SET is_primary = 1 WHERE case_id = ?', ca.id);
    const { rows: rows2 } = lv2({});
    expect(rows2[0].checklist).toEqual({ total: 10, done: 0 });
  });

  it('诉前案件（case:create 零案号）合法进列表，checklist=null', () => {
    const r = cd.createCase({ title: '咨询谈判阶段项目', ourRole: '原告', subjectAmount: 50000 }, dbFile);
    expect('caseId' in r).toBe(true);
    const caseId = (r as { caseId: number }).caseId;
    const { rows } = lv2({ keyword: '咨询' });
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(caseId);
    expect(rows[0].case_numbers).toEqual([]);
    expect(rows[0].checklist).toBeNull();
    expect(rows[0].subject_amount).toBe(50000);
    expect(rows[0].our_role).toBe('原告');
    // P2-6 统一口径：无主案号（新建零案号）⇒ current_stage = pre_litigation
    expect(rows[0].current_stage).toBe('pre_litigation');
    // 空标题拒绝
    expect(cd.createCase({ title: '   ' }, dbFile)).toHaveProperty('error');
  });

  it('close/reopen：close_method 写入与保留（case:close 扩展口径）', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    closeCase(ca.id, '调解', dbFile);
    expect(lv2({ status: 'closed' }).rows[0].close_method).toBe('调解');
    reopenCase(ca.id, dbFile);
    const row = lv2({ status: 'active' }).rows[0];
    expect(row.close_method).toBe('调解'); // 重开不抹历史结案方式
  });

  it('筛选：stage / courtId / keyword 命中域案号串', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const cb = upsertCaseFromCaseNumber(NUM_C, {}, dbFile);
    expect(lv2({ stage: 'first' }).total).toBe(2);
    expect(lv2({ stage: 'second' }).total).toBe(0);
    expect(lv2({ keyword: '京0105' }).rows.map((r) => r.id)).toEqual([cb.id]);
    const court = cd.saveCourt({ name: '宣威市人民法院', standardCode: '云0111' }, dbFile);
    expect('courtId' in court).toBe(true);
    // 只建主数据不建关联 → 法院筛选不命中（筛选走 case_court current 行）
    expect(lv2({ courtId: (court as { courtId: number }).courtId }).rows).toHaveLength(0);
    expect(cd.setCaseCourt({ caseId: ca.id, courtId: (court as { courtId: number }).courtId }, dbFile)).toEqual({ ok: true });
    expect(lv2({ courtId: (court as { courtId: number }).courtId }).rows.map((r) => r.id)).toEqual([ca.id]);
  });
});

/* ==================== ② numberAdd ==================== */

describe('case:numberAdd', () => {
  it('归一后入库 + 首号自动主 + 双写缓存', () => {
    const r0 = cd.createCase({ title: '测试案' }, dbFile);
    const caseId = (r0 as { caseId: number }).caseId;
    const r = cd.addCaseNumber({ caseId, rawNumber: '(2026) 云0111执保88号' }, dbFile);
    expect(r).toMatchObject({ canonical: '（2026）云0111执保88号', courtPending: true });
    const numberId = (r as { numberId: number }).numberId;
    const cn = g<{ case_id: number; is_primary: number; court_id: number | null }>(
      'SELECT case_id, is_primary, court_id FROM case_number WHERE id = ?',
      numberId,
    );
    expect(cn).toMatchObject({ case_id: caseId, is_primary: 1, court_id: null });
    const c = g<{ case_number: string | null; current_stage: string | null }>(
      'SELECT case_number, current_stage FROM cases WHERE id = ?',
      caseId,
    );
    expect(c?.case_number).toBe('（2026）云0111执保88号'); // 缓存 = 主案号
    expect(c?.current_stage).toBe('preservation_exec'); // 执保派生
    assertDualWriteCache(caseId);
    // 重复添加同串（本案）幂等：不新增行
    const again = cd.addCaseNumber({ caseId, rawNumber: '（2026）云0111执保88号' }, dbFile);
    expect((again as { numberId: number }).numberId).toBe(numberId);
    expect(q('SELECT id FROM case_number WHERE case_id = ?', caseId)).toHaveLength(1);
    // 垃圾输入
    expect(cd.addCaseNumber({ caseId, rawNumber: '不是案号xyz' }, dbFile)).toHaveProperty('error');
  });

  it('同号已属他案 → conflictCaseId，不改归属', () => {
    const a = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const b = cd.createCase({ title: '抢号案' }, dbFile);
    const bId = (b as { caseId: number }).caseId;
    const r = cd.addCaseNumber({ caseId: bId, rawNumber: NUM_A }, dbFile);
    expect(r).toEqual({ conflictCaseId: a.id, canonical: NUM_A });
    expect(g<{ case_id: number }>('SELECT case_id FROM case_number WHERE case_number = ?', NUM_A)?.case_id).toBe(a.id);
  });

  it('代字命中 court 主数据 → case_court 移转（单 current、旧行 valid_to）', () => {
    const c1 = cd.saveCourt({ name: '宣威市人民法院', standardCode: '云0111' }, dbFile);
    const c2 = cd.saveCourt({ name: '北京市朝阳区人民法院', standardCode: '京0105' }, dbFile);
    const r0 = cd.createCase({ title: '移转案' }, dbFile);
    const caseId = (r0 as { caseId: number }).caseId;
    const n1 = cd.addCaseNumber({ caseId, rawNumber: NUM_A }, dbFile);
    expect(n1).toMatchObject({ courtId: (c1 as { courtId: number }).courtId, courtPending: false });
    expect(g<{ court_name: string | null }>('SELECT court_name FROM cases WHERE id = ?', caseId)?.court_name).toBe('宣威市人民法院');
    const n2 = cd.addCaseNumber({ caseId, rawNumber: NUM_C }, dbFile);
    expect(n2).toMatchObject({ courtId: (c2 as { courtId: number }).courtId });
    const currents = q<{ id: number }>('SELECT id FROM case_court WHERE case_id = ? AND is_current = 1', caseId);
    expect(currents).toHaveLength(1);
    const old = g<{ valid_to: string | null }>(
      'SELECT valid_to FROM case_court WHERE case_id = ? AND is_current = 0',
      caseId,
    );
    expect(old?.valid_to).toBeTruthy();
    expect(g<{ court_name: string | null }>('SELECT court_name FROM cases WHERE id = ?', caseId)?.court_name).toBe('北京市朝阳区人民法院');
    assertDualWriteCache(caseId);
    // 二号为非主（一案一主）
    expect(g<{ is_primary: number }>('SELECT is_primary FROM case_number WHERE case_number = ?', NUM_C)?.is_primary).toBe(0);
  });

  it('standard_code 全局唯一：同代字第二院被拒（不制造 ambiguous 库态）', () => {
    const c1 = cd.saveCourt({ name: '甲院', standardCode: '云0111' }, dbFile);
    const dup = cd.saveCourt({ name: '乙院', standardCode: '云0111' }, dbFile);
    expect(dup).toEqual({ conflictCode: (c1 as { courtId: number }).courtId });
    // 无主数据法院的案号 → courtPending（非 ambiguous）
    const r0 = cd.createCase({ title: '待确认院' }, dbFile);
    const n = cd.addCaseNumber(
      { caseId: (r0 as { caseId: number }).caseId, rawNumber: '（2026）沪0100民初9号' },
      dbFile,
    );
    expect(n).toMatchObject({ courtId: null, courtPending: true });
  });
});

/* ==================== ③ numberSetPrimary ==================== */

describe('case:numberSetPrimary', () => {
  it('demote+promote+缓存切换+current_stage 重派生', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    cd.addCaseNumber({ caseId: ca.id, rawNumber: NUM_B }, dbFile);
    const bId = g<{ id: number }>('SELECT id FROM case_number WHERE case_number = ?', NUM_B)!.id;
    const r = cd.setPrimaryCaseNumber({ caseId: ca.id, numberId: bId }, dbFile);
    expect(r).toEqual({ ok: true });
    const flags = q<{ case_number: string; is_primary: number }>(
      'SELECT case_number, is_primary FROM case_number WHERE case_id = ? ORDER BY case_number',
      ca.id,
    );
    expect(flags).toEqual([
      { case_number: NUM_A, is_primary: 0 },
      { case_number: NUM_B, is_primary: 1 },
    ]);
    const c = g<{ case_number: string | null; current_stage: string | null }>(
      'SELECT case_number, current_stage FROM cases WHERE id = ?',
      ca.id,
    );
    expect(c?.case_number).toBe(NUM_B);
    expect(c?.current_stage).toBe('second'); // 民终 → 二审
    assertDualWriteCache(ca.id);
    // 异方案号拒绝
    const other = upsertCaseFromCaseNumber(NUM_C, {}, dbFile);
    expect(cd.setPrimaryCaseNumber({ caseId: other.id, numberId: bId }, dbFile)).toHaveProperty('error');
    // 人工覆盖 current_stage 后主案号**变更** → 重新派生覆盖清除（§3.2）
    x('UPDATE cases SET current_stage = ? WHERE id = ?', 'manual-override', ca.id);
    const aId = g<{ id: number }>('SELECT id FROM case_number WHERE case_number = ?', NUM_A)!.id;
    cd.setPrimaryCaseNumber({ caseId: ca.id, numberId: aId }, dbFile);
    expect(g<{ current_stage: string }>('SELECT current_stage FROM cases WHERE id = ?', ca.id)?.current_stage).toBe('first');
    // P2-5：主案号未变的重设 → 不写标记、不重派（保护 D5 人工覆盖值）
    x('UPDATE cases SET current_stage = ? WHERE id = ?', 'manual-hold', ca.id);
    expect(cd.setPrimaryCaseNumber({ caseId: ca.id, numberId: aId }, dbFile)).toEqual({ ok: true });
    expect(g<{ current_stage: string }>('SELECT current_stage FROM cases WHERE id = ?', ca.id)?.current_stage).toBe('manual-hold');
  });
});

/* ==================== ④ numberReassign ==================== */

describe('case:numberReassign', () => {
  it('目标无主 → 自动升主；merge_log 落行；双方缓存同步；源案允许无主', () => {
    const a = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const b = cd.createCase({ title: '接号案' }, dbFile);
    const bId = (b as { caseId: number }).caseId;
    const aNum = g<{ id: number }>('SELECT id FROM case_number WHERE case_number = ?', NUM_A)!.id;
    const r = cd.reassignCaseNumber({ numberId: aNum, toCaseId: bId }, dbFile);
    expect(r).toEqual({ ok: true });
    expect(g<{ case_id: number; is_primary: number }>(
      'SELECT case_id, is_primary FROM case_number WHERE id = ?',
      aNum,
    )).toMatchObject({ case_id: bId, is_primary: 1 });
    const log = g<{ kind: string; from_id: number; to_id: number }>(
      `SELECT kind, from_id, to_id FROM merge_log WHERE kind = 'case_number'`,
    );
    expect(log).toMatchObject({ kind: 'case_number', from_id: a.id, to_id: bId });
    const bCase = g<{ case_number: string | null; current_stage: string | null }>(
      'SELECT case_number, current_stage FROM cases WHERE id = ?',
      bId,
    );
    expect(bCase?.case_number).toBe(NUM_A);
    expect(bCase?.current_stage).toBe('first'); // P2-7：目标按主案号（民初）重派
    assertDualWriteCache(bId);
    // P1-3：源案域行清零 → 缓存里那串已由目标案持有，显式置 NULL（旧行为=保留旧串，
    // 两案同串，getCaseByNumber 按小 id 撞回源案 → 错案）。
    expect(g<{ case_number: string | null }>('SELECT case_number FROM cases WHERE id = ?', a.id)?.case_number).toBeNull();
    expect(getCaseByNumber(NUM_A, dbFile)?.id).toBe(bId);
    // P2-6/7（§3.2 收窄）：源案主号被迁出（末号迁走）⇒ 失主 ⇒ pre_litigation。
    expect(g<{ current_stage: string | null }>('SELECT current_stage FROM cases WHERE id = ?', a.id)?.current_stage).toBe('pre_litigation');
  });

  it('目标已有主 → 保持 0（不触部分唯一索引）', () => {
    const a = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const b = upsertCaseFromCaseNumber(NUM_C, {}, dbFile);
    const aNum = g<{ id: number }>('SELECT id FROM case_number WHERE case_number = ?', NUM_A)!.id;
    expect(cd.reassignCaseNumber({ numberId: aNum, toCaseId: b.id }, dbFile)).toEqual({ ok: true });
    expect(g<{ is_primary: number }>('SELECT is_primary FROM case_number WHERE id = ?', aNum)?.is_primary).toBe(0);
    // b 主案号不变
    expect(g<{ case_number: string | null }>('SELECT case_number FROM cases WHERE id = ?', b.id)?.case_number).toBe(NUM_C);
    assertDualWriteCache(b.id);
    // P1-3：a 失去唯一案号（域行 0）→ 缓存串显式置 NULL（否则按串查号撞回已无此号的 a）。
    // NUM_A 在 b 是**非主**号，缓存恒=主案号 ⇒ getCaseByNumber 不再指向任何案；
    // 归属以域行为准（case_number.case_id = b）。
    expect(g<{ case_number: string | null }>('SELECT case_number FROM cases WHERE id = ?', a.id)?.case_number).toBeNull();
    expect(getCaseByNumber(NUM_A, dbFile)).toBeNull();
    expect(g<{ case_id: number }>('SELECT case_id FROM case_number WHERE case_number = ?', NUM_A)?.case_id).toBe(b.id);
    // 同案改判 = no-op
    expect(cd.reassignCaseNumber({ numberId: aNum, toCaseId: b.id }, dbFile)).toEqual({ ok: true });
  });

  it('P2-6/7 收窄①：迁出非主号（源案主号未变）→ 源案 current_stage 保持 D5 人工覆盖', () => {
    const a = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    cd.addCaseNumber({ caseId: a.id, rawNumber: NUM_B }, dbFile); // 首号自动主 ⇒ NUM_B 非主
    x("UPDATE cases SET current_stage = 'manual-hold' WHERE id = ?", a.id);
    const b = cd.createCase({ title: '接号案' }, dbFile);
    const bId = (b as { caseId: number }).caseId;
    const nB = g<{ id: number }>('SELECT id FROM case_number WHERE case_number = ?', NUM_B)!.id;
    expect(cd.reassignCaseNumber({ numberId: nB, toCaseId: bId }, dbFile)).toEqual({ ok: true });
    // 源案主案号未变 ⇒ stage 一律不动（旧「无条件两侧重派」会清掉覆盖，违反 §3.2）
    expect(g<{ current_stage: string | null }>('SELECT current_stage FROM cases WHERE id = ?', a.id)?.current_stage).toBe('manual-hold');
    // 目标案本次 promoted（原无主）⇒ 按新主（民终）派生，重派路径仍工作
    expect(g<{ current_stage: string | null }>('SELECT current_stage FROM cases WHERE id = ?', bId)?.current_stage).toBe('second');
    assertDualWriteCache(a.id);
  });

  it('P2-6/7 收窄②：目标已有主且 stage 被覆盖 → 接收非主号不动目标；源案失主仍落 pre_litigation', () => {
    const a = upsertCaseFromCaseNumber(NUM_A, {}, dbFile); // 唯一号=主
    const b = upsertCaseFromCaseNumber(NUM_C, {}, dbFile);
    x("UPDATE cases SET current_stage = 'override-keep' WHERE id = ?", b.id);
    const aNum = g<{ id: number }>('SELECT id FROM case_number WHERE case_number = ?', NUM_A)!.id;
    expect(cd.reassignCaseNumber({ numberId: aNum, toCaseId: b.id }, dbFile)).toEqual({ ok: true });
    // 目标未 promoted（主案号未变）⇒ 覆盖保持
    expect(g<{ current_stage: string | null }>('SELECT current_stage FROM cases WHERE id = ?', b.id)?.current_stage).toBe('override-keep');
    // 被迁号是源案主号 ⇒ 源案失主 ⇒ pre_litigation
    expect(g<{ current_stage: string | null }>('SELECT current_stage FROM cases WHERE id = ?', a.id)?.current_stage).toBe('pre_litigation');
  });
});

/* ==================== ⑤ 当事人 ==================== */

describe('当事人：partyAdd / Exit / Agents / verify / merge', () => {
  it('partyAdd：新建 / 已有主体 / 重复挂同案幂等', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const r1 = cd.addCaseParty({ caseId: ca.id, side: 'plaintiff', newParty: { name: '张三', idKind: '身份证', idNumber: '11010119900307091X' } }, dbFile);
    expect('membershipId' in r1).toBe(true);
    const r2 = cd.addCaseParty({ caseId: ca.id, side: 'plaintiff', partyId: (r1 as { partyId: number }).partyId }, dbFile);
    expect(r2).toMatchObject({ membershipId: (r1 as { membershipId: number }).membershipId, existed: true });
    // side_index 顺位
    const r3 = cd.addCaseParty({ caseId: ca.id, side: 'plaintiff', newParty: { name: '李四' } }, dbFile);
    expect(g<{ side_index: number }>('SELECT side_index FROM party_membership WHERE id = ?', (r3 as { membershipId: number }).membershipId)?.side_index).toBe(2);
    // 同证件号撞已有主体 → conflictPartyId，且不建新主体
    const r4 = cd.addCaseParty({ caseId: ca.id, side: 'defendant', newParty: { name: '假张三', idNumber: '11010119900307091X' } }, dbFile);
    expect(r4).toMatchObject({ conflictPartyId: (r1 as { partyId: number }).partyId });
    expect(g<{ n: number }>('SELECT COUNT(*) AS n FROM party')?.n).toBe(2);
    // 非法 side / 空名
    expect(cd.addCaseParty({ caseId: ca.id, side: 'agent' }, dbFile)).toHaveProperty('error');
    expect(cd.addCaseParty({ caseId: ca.id, side: 'defendant', newParty: { name: ' ' } }, dbFile)).toHaveProperty('error');
    // 已验证主体 kind 归一（身份证→person）
    expect(g<{ kind: string; normalized_id_number: string }>('SELECT kind, normalized_id_number FROM party WHERE id = ?', (r1 as { partyId: number }).partyId)).toMatchObject({ kind: 'person', normalized_id_number: '11010119900307091X' });
    assertDualWriteCache(ca.id);
  });

  it('partyExit：合法/非法状态；退出不删行', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const r = cd.addCaseParty({ caseId: ca.id, side: 'defendant', newParty: { name: '王五' } }, dbFile);
    const mid = (r as { membershipId: number }).membershipId;
    expect(cd.exitCaseParty({ membershipId: mid, exitStatus: 'fired' }, dbFile)).toHaveProperty('error');
    expect(cd.exitCaseParty({ membershipId: mid, exitStatus: 'dismissed' }, dbFile)).toEqual({ ok: true });
    expect(g<{ exit_status: string }>('SELECT exit_status FROM party_membership WHERE id = ?', mid)?.exit_status).toBe('dismissed');
  });

  it('partyAgents：≤2 / 超限报错 / self 报错 / 重设幂等', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const m = cd.addCaseParty({ caseId: ca.id, side: 'plaintiff', newParty: { name: '委托人' } }, dbFile);
    const mid = (m as { membershipId: number }).membershipId;
    const l1 = cd.saveParty({ name: '律师甲' }, dbFile);
    const l2 = cd.saveParty({ name: '律师乙' }, dbFile);
    const l3 = cd.saveParty({ name: '律师丙' }, dbFile);
    const ids = [l1, l2, l3].map((r) => (r as { partyId: number }).partyId);
    expect(cd.setPartyAgents({ membershipId: mid, agentPartyIds: ids, scope: 'special' }, dbFile)).toHaveProperty('error');
    expect(cd.setPartyAgents({ membershipId: mid, agentPartyIds: ids.slice(0, 2), scope: 'special' }, dbFile)).toEqual({ ok: true });
    expect(q('SELECT id FROM agent_representation WHERE membership_id = ?', mid)).toHaveLength(2);
    // 重设：旧授权清空
    expect(cd.setPartyAgents({ membershipId: mid, agentPartyIds: [ids[2]], scope: 'general' }, dbFile)).toEqual({ ok: true });
    const rows = q<{ agent_party_id: number; scope: string }>('SELECT agent_party_id, scope FROM agent_representation WHERE membership_id = ?', mid);
    expect(rows).toEqual([{ agent_party_id: ids[2], scope: 'general' }]);
    // 本人不能自代
    expect(cd.setPartyAgents({ membershipId: mid, agentPartyIds: [(m as { partyId: number }).partyId], scope: 'general' }, dbFile)).toHaveProperty('error');
    expect(cd.setPartyAgents({ membershipId: mid, agentPartyIds: [], scope: 'nope' }, dbFile)).toHaveProperty('error');
  });

  it('party:verify：归一写入 / 同号冲突 conflictPartyId', () => {
    const p1 = cd.saveParty({ name: '赵一' }, dbFile);
    const p2 = cd.saveParty({ name: '钱二' }, dbFile);
    const r = cd.verifyParty({ partyId: (p1 as { partyId: number }).partyId, idKind: '身份证', idNumber: ' 11010119900307091X ' }, dbFile);
    expect(r).toEqual({ ok: true });
    const conf = cd.verifyParty({ partyId: (p2 as { partyId: number }).partyId, idKind: '身份证', idNumber: '11010119900307091X' }, dbFile);
    expect(conf).toEqual({ ok: false, conflictPartyId: (p1 as { partyId: number }).partyId });
    expect(cd.verifyParty({ partyId: (p2 as { partyId: number }).partyId, idKind: '身份证', idNumber: '123' }, dbFile)).toHaveProperty('error');
  });

  it('party:merge：membership/alias/contacts 三表迁移 + merged_into + 再并报错', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const cb = upsertCaseFromCaseNumber(NUM_C, {}, dbFile);
    const from = cd.addCaseParty({ caseId: ca.id, side: 'plaintiff', newParty: { name: '旧名称' } }, dbFile);
    const to = cd.addCaseParty({ caseId: cb.id, side: 'plaintiff', newParty: { name: '标准名称' } }, dbFile);
    const fromId = (from as { partyId: number }).partyId;
    const toId = (to as { partyId: number }).partyId;
    x('INSERT INTO party_alias (party_id, alias) VALUES (?, ?)', fromId, '曾用名一');
    const bind = cd.addPartyContact({ partyId: fromId, rawNumber: '13800000001' }, dbFile);
    expect('contactId' in bind).toBe(true);
    const m = cd.mergeParties({ fromId, toId }, dbFile);
    expect(m).toEqual({ ok: true });
    // membership 迁 toId
    expect(g<{ party_id: number }>('SELECT party_id FROM party_membership WHERE case_id = ?', ca.id)?.party_id).toBe(toId);
    // alias 迁
    expect(g<{ party_id: number }>('SELECT party_id FROM party_alias WHERE alias = ?', '曾用名一')?.party_id).toBe(toId);
    // contacts 迁
    expect(g<{ party_id: number }>('SELECT party_id FROM party_contacts WHERE contact_id = ?', (bind as { contactId: number }).contactId)?.party_id).toBe(toId);
    expect(g<{ merged_into: number }>('SELECT merged_into FROM party WHERE id = ?', fromId)?.merged_into).toBe(toId);
    expect(g<{ kind: string }>('SELECT kind FROM merge_log WHERE kind = ?', 'party')?.kind).toBe('party');
    // 被并主体从主体库列表消失
    expect(cd.listParties({ keyword: '旧名称' }, dbFile).rows).toHaveLength(0);
    // 再并报错（幂等防重复）
    expect(cd.mergeParties({ fromId, toId: (to as { partyId: number }).partyId }, dbFile)).toHaveProperty('error');
    // 同目标互并不吞：from=to 拒绝
    expect(cd.mergeParties({ fromId: toId, toId }, dbFile)).toHaveProperty('error');
  });

  it('merge 撞 UNIQUE：同案同主体两侧并存时 membership 不搬（无删除通道）', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const from = cd.addCaseParty({ caseId: ca.id, side: 'defendant', newParty: { name: '分裂甲' } }, dbFile);
    const to = cd.addCaseParty({ caseId: ca.id, side: 'plaintiff', newParty: { name: '分裂乙' } }, dbFile);
    expect(cd.mergeParties({ fromId: (from as { partyId: number }).partyId, toId: (to as { partyId: number }).partyId }, dbFile)).toEqual({ ok: true });
    // from 的 membership（同案）与新 party_id 撞 UNIQUE(case_id,party_id) → 保留原位不搬
    expect(g<{ party_id: number }>('SELECT party_id FROM party_membership WHERE id = ?', (from as { membershipId: number }).membershipId)?.party_id).toBe((from as { partyId: number }).partyId);
  });
});

/* ==================== P1-1 addCaseParty 事务原子性（回归） ==================== */

describe('P1-1：addCaseParty 校验失败零写入（旧缺陷：事务内 return err = COMMIT 半提交）', () => {
  function counts(): { party: number; membership: number; agent: number } {
    return {
      party: g<{ n: number }>('SELECT COUNT(*) AS n FROM party')!.n,
      membership: g<{ n: number }>('SELECT COUNT(*) AS n FROM party_membership')!.n,
      agent: g<{ n: number }>('SELECT COUNT(*) AS n FROM agent_representation')!.n,
    };
  }

  it('agentPartyIds >2 → err 且 party/membership/agent 三表零增量', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const lawyers = ['代一', '代二', '代三'].map(
      (n) => (cd.saveParty({ name: n }, dbFile) as { partyId: number }).partyId,
    );
    const before = counts();
    const r = cd.addCaseParty(
      { caseId: ca.id, side: 'defendant', newParty: { name: '当事丁' }, agentPartyIds: lawyers },
      dbFile,
    );
    expect(r).toEqual({ error: '代理人最多 2 人' });
    expect(counts()).toEqual(before); // 旧实现：party+membership 已提交，重试走 existed 永不补代理
  });

  it('代理人不存在 → err（事务前存在性检查），三表零增量', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const ok = (cd.saveParty({ name: '正常代理' }, dbFile) as { partyId: number }).partyId;
    const before = counts();
    const r = cd.addCaseParty(
      { caseId: ca.id, side: 'plaintiff', newParty: { name: '当事戊' }, agentPartyIds: [ok, 424242] },
      dbFile,
    );
    expect((r as { error?: string }).error).toContain('424242');
    expect(counts()).toEqual(before);
  });

  it('代理人重复（去重后 ≤2 不报错）；本人作自己代理人 → err 且零增量', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const p1 = cd.addCaseParty({ caseId: ca.id, side: 'defendant', newParty: { name: '委托己' } }, dbFile);
    const l = (cd.saveParty({ name: '同一律师' }, dbFile) as { partyId: number }).partyId;
    // 重复串去重后 1 人：合法路径，不误伤
    const ok = cd.addCaseParty(
      { caseId: ca.id, side: 'plaintiff', newParty: { name: '委托庚' }, agentPartyIds: [l, l] },
      dbFile,
    );
    expect('membershipId' in ok).toBe(true);
    const before = counts();
    const r = cd.addCaseParty(
      { caseId: ca.id, side: 'plaintiff', partyId: (p1 as { partyId: number }).partyId, agentPartyIds: [(p1 as { partyId: number }).partyId] },
      dbFile,
    );
    expect(r).toEqual({ error: '本人不能作为自己的代理人' });
    expect(counts()).toEqual(before); // 哨兵 throw → 整体回滚
  });
});

/* ==================== P1-2 merged_into 幽灵行重定向（四读面回归） ==================== */

describe('P1-2：被并主体留行经 resolvePartyTerminal 重定向（listV2/workspace/comms/agents phone）', () => {
  it('同案合并：留行卡显目标姓名与终态 id，号码取并集；listV2 计数不 dedupe；代理人 phone 随终态', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const from = cd.addCaseParty({ caseId: ca.id, side: 'defendant', newParty: { name: '分裂甲' } }, dbFile);
    const to = cd.addCaseParty({ caseId: ca.id, side: 'plaintiff', newParty: { name: '分裂乙' } }, dbFile);
    const fromId = (from as { partyId: number }).partyId;
    const toId = (to as { partyId: number }).partyId;
    cd.addPartyContact({ partyId: fromId, rawNumber: '13822223333' }, dbFile);
    cd.addPartyContact({ partyId: toId, rawNumber: '13844445555' }, dbFile);
    // 代理人旧主体带号：合并后 workspace.agents[].phone 必须按终态取到迁移后的号
    const lawyerOld = cd.saveParty({ name: '代理旧' }, dbFile);
    const lawyerNew = cd.saveParty({ name: '代理终' }, dbFile);
    const loId = (lawyerOld as { partyId: number }).partyId;
    const lnId = (lawyerNew as { partyId: number }).partyId;
    cd.addPartyContact({ partyId: loId, rawNumber: '13911112222' }, dbFile);
    cd.setPartyAgents(
      { membershipId: (to as { membershipId: number }).membershipId, agentPartyIds: [loId], scope: 'general' },
      dbFile,
    );
    expect(cd.mergeParties({ fromId, toId }, dbFile)).toEqual({ ok: true });
    expect(cd.mergeParties({ fromId: loId, toId: lnId }, dbFile)).toEqual({ ok: true });
    // 留行 membership 仍在（撞 UNIQUE 不搬），party_id 仍指 fromId
    expect(
      g<{ party_id: number }>('SELECT party_id FROM party_membership WHERE id = ?', (from as { membershipId: number }).membershipId)?.party_id,
    ).toBe(fromId);

    const detail = cd.getCaseWorkspace({ caseId: ca.id }, dbFile) as {
      parties: {
        defendant: Array<{ party: { id: number; name: string }; contacts: Array<{ number: string }>; agents: unknown[] }>;
        plaintiff: Array<{ agents: Array<{ party_id: number; name: string; phone: string | null }> }>;
      };
    };
    // 读面 2：被告卡（留行）重定向到目标主体 + 终态名下号码并集
    expect(detail.parties.defendant[0].party).toMatchObject({ id: toId, name: '分裂乙' });
    expect(detail.parties.defendant[0].contacts.map((c) => c.number).sort()).toEqual([
      '13822223333',
      '13844445555',
    ]);
    // 读面 4：代理人条按终态取名与 phone（agent_representation 未迁，仍指代理旧）
    expect(detail.parties.plaintiff[0].agents[0]).toMatchObject({
      party_id: lnId,
      name: '代理终',
      phone: '13911112222',
    });

    // 读面 1：listV2 姓名取终态；计数逐行不 dedupe（1/1，不是去重成 1/0）
    const row = lv2().rows.find((r) => r.id === ca.id)!;
    expect(row.party_summary).toMatchObject({ plaintiff: 1, defendant: 1 });
    expect(row.party_summary.label).toBe('分裂乙 → 分裂乙');

    // 读面 3：comms 绑号集 = 终态名下全集（含原留行主体的历史绑号）
    x("INSERT INTO calls (time, direction, number, duration) VALUES ('2026-03-01 10:00:00','in','13822223333',30)");
    x("INSERT INTO calls (time, direction, number, duration) VALUES ('2026-03-02 10:00:00','out','13844445555',40)");
    const comms = cd.getCaseComms({ caseId: ca.id }, dbFile) as { calls: Array<Record<string, unknown>> };
    expect(comms.calls).toHaveLength(2);
    expect(comms.calls.every((c) => c.party_name === '分裂乙')).toBe(true);
    assertDualWriteCache(ca.id);
  });

  it('跨案合并：membership 迁目标案外仍留原案（无同案冲突即迁移），原案四读面按终态取名与并集号', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile); // 只有 from 参与
    const cb = upsertCaseFromCaseNumber(NUM_C, {}, dbFile); // from/to 同案并存 → B 案撞 UNIQUE 留行
    const from = cd.addCaseParty({ caseId: ca.id, side: 'plaintiff', newParty: { name: '跨案旧名' } }, dbFile);
    const fromId = (from as { partyId: number }).partyId;
    expect(cd.addCaseParty({ caseId: cb.id, side: 'plaintiff', partyId: fromId }, dbFile)).toMatchObject({
      membershipId: expect.any(Number),
    });
    const to = cd.addCaseParty({ caseId: cb.id, side: 'defendant', newParty: { name: '跨案新名' } }, dbFile);
    const toId = (to as { partyId: number }).partyId;
    cd.addPartyContact({ partyId: fromId, rawNumber: '13866667777' }, dbFile);
    cd.addPartyContact({ partyId: toId, rawNumber: '13888889999' }, dbFile);
    expect(cd.mergeParties({ fromId, toId }, dbFile)).toEqual({ ok: true });
    // A 案 membership 无冲突 → party_id 迁到 toId；B 案撞 UNIQUE → 留行仍指 fromId
    expect(
      g<{ party_id: number }>('SELECT party_id FROM party_membership WHERE case_id = ?', ca.id)?.party_id,
    ).toBe(toId);
    expect(
      g<{ party_id: number }>('SELECT party_id FROM party_membership WHERE case_id = ?', cb.id)?.party_id,
    ).toBe(fromId);

    // A 案：成员卡显示终态姓名（party_id 已指向 toId，contacts 亦随终态取到迁移号）
    const da = cd.getCaseWorkspace({ caseId: ca.id }, dbFile) as {
      parties: { plaintiff: Array<{ party: { id: number; name: string }; contacts: Array<{ number: string }> }> };
    };
    expect(da.parties.plaintiff[0].party).toMatchObject({ id: toId, name: '跨案新名' });
    expect(da.parties.plaintiff[0].contacts.map((c) => c.number)).toContain('13866667777');

    // B 案：留行卡按终态重定向（若按原始 membership.party_id=fromId 取 contacts 会整体漏号——
    // party_contacts 已全局迁到 toId，这正是绑号集必须按终态 id 键控的原因）
    const db2 = cd.getCaseWorkspace({ caseId: cb.id }, dbFile) as {
      parties: { plaintiff: Array<{ party: { id: number; name: string }; contacts: Array<{ number: string }> }> };
    };
    expect(db2.parties.plaintiff[0].party).toMatchObject({ id: toId, name: '跨案新名' });
    expect(db2.parties.plaintiff[0].contacts.map((c) => c.number).sort()).toEqual([
      '13866667777',
      '13888889999',
    ]);

    // comms 绑号集：A/B 两案都应含 13866667777（终态名下）
    x("INSERT INTO calls (time, direction, number, duration) VALUES ('2026-03-01 10:00:00','in','13866667777',30)");
    for (const cid of [ca.id, cb.id]) {
      const comms = cd.getCaseComms({ caseId: cid }, dbFile) as { calls: Array<Record<string, unknown>> };
      expect(comms.calls, `case ${cid} 应命中迁移前绑定的号码`).toHaveLength(1);
      expect(comms.calls[0]).toMatchObject({ number: '13866667777', party_name: '跨案新名' });
    }
    // listV2 标签取终态名
    const rows = lv2().rows;
    expect(rows.find((r) => r.id === ca.id)!.party_summary.label).toContain('跨案新名');
  });
});

/* ==================== ⑥ 号码 ==================== */

describe('号码：contactAdd / contactRevoke', () => {
  it('服务号拒绑；归一复用同一 contact；重绑幂等', () => {
    const p = cd.saveParty({ name: '甲' }, dbFile);
    const pid = (p as { partyId: number }).partyId;
    expect(cd.addPartyContact({ partyId: pid, rawNumber: '12368' }, dbFile)).toHaveProperty('error');
    expect(cd.addPartyContact({ partyId: pid, rawNumber: '106812345' }, dbFile)).toHaveProperty('error');
    const r1 = cd.addPartyContact({ partyId: pid, rawNumber: '+86 138-0000-0001', label: '手机' }, dbFile);
    const r2 = cd.addPartyContact({ partyId: pid, rawNumber: '008613800000001' }, dbFile);
    expect((r2 as { contactId: number }).contactId).toBe((r1 as { contactId: number }).contactId);
    expect((r2 as { existed?: boolean }).existed).toBe(true);
    expect(q('SELECT id FROM party_contacts WHERE party_id = ?', pid)).toHaveLength(1);
    // 空号
    expect(cd.addPartyContact({ partyId: pid, rawNumber: '   ' }, dbFile)).toHaveProperty('error');
  });

  it('contactRevoke：只置 valid_to，不删旧绑；再撤 no-op', () => {
    const p = cd.saveParty({ name: '乙' }, dbFile);
    const pid = (p as { partyId: number }).partyId;
    const r1 = cd.addPartyContact({ partyId: pid, rawNumber: '13900000002' }, dbFile);
    const cid = (r1 as { contactId: number }).contactId;
    // ④a 终裁 D-2.3（James 批准扩授权，本文件两行）：changed=失效行数，
    // 再撤零命中回 changed:0（不再静默 ok）
    expect(cd.revokePartyContact({ partyId: pid, contactId: cid }, dbFile)).toEqual({ ok: true, changed: 1 });
    const rows = q<{ valid_to: string | null }>('SELECT valid_to FROM party_contacts WHERE party_id = ? AND contact_id = ?', pid, cid);
    expect(rows).toHaveLength(1);
    expect(rows[0].valid_to).toBeTruthy();
    expect(cd.revokePartyContact({ partyId: pid, contactId: cid }, dbFile)).toEqual({ ok: true, changed: 0 });
    // 停用后再绑 = 新绑定行（valid_from 不同），旧行仍在。
    // 17b：同秒撞 UNIQUE(party_id,contact_id,valid_from) 不裸抛 SqliteError——
    // valid_from 逐秒后移避让，两行时间戳必不同（旧行仍占原秒）。
    const rebind = cd.addPartyContact({ partyId: pid, rawNumber: '13900000002' }, dbFile);
    expect(rebind).toMatchObject({ contactId: cid });
    expect((rebind as { existed?: boolean }).existed).toBeUndefined();
    const two = q<{ valid_from: string }>(
      'SELECT valid_from FROM party_contacts WHERE party_id = ? AND contact_id = ? ORDER BY id',
      pid,
      cid,
    );
    expect(two).toHaveLength(2);
    expect(two[0].valid_from).not.toBe(two[1].valid_from);
  });
});

/* ==================== ⑦ 法院库 ==================== */

describe('法院库：court:save / aliasAdd / case:courtSet', () => {
  it('save：新建/更新/name 冲突/standard_code 冲突', () => {
    const r1 = cd.saveCourt({ name: '甲法院', level: '基层', standardCode: '云0101' }, dbFile);
    expect('courtId' in r1).toBe(true);
    const dupName = cd.saveCourt({ name: '甲法院' }, dbFile);
    expect(dupName).toEqual({ conflictName: (r1 as { courtId: number }).courtId });
    const dupCode = cd.saveCourt({ name: '乙法院', standardCode: '云0101' }, dbFile);
    expect(dupCode).toEqual({ conflictCode: (r1 as { courtId: number }).courtId });
    // 更新自身不冲突
    const upd = cd.saveCourt({ id: (r1 as { courtId: number }).courtId, name: '甲法院', level: '中级', region: '云南曲靖' }, dbFile);
    expect(upd).toEqual({ courtId: (r1 as { courtId: number }).courtId });
    expect(g<{ level: string }>('SELECT level FROM court WHERE id = ?', (r1 as { courtId: number }).courtId)?.level).toBe('中级');
    expect(cd.saveCourt({ name: '  ' }, dbFile)).toHaveProperty('error');
  });

  it('aliasAdd + listCourts keyword 命中别名', () => {
    const r1 = cd.saveCourt({ name: '丙法院' }, dbFile);
    const cid = (r1 as { courtId: number }).courtId;
    expect(cd.addCourtAlias({ courtId: cid, alias: '丙小院' }, dbFile)).toEqual({ ok: true });
    expect(cd.addCourtAlias({ courtId: cid, alias: '丙小院' }, dbFile)).toEqual({ ok: true }); // 幂等
    expect(q('SELECT id FROM court_alias WHERE court_id = ?', cid)).toHaveLength(1);
    const listed = cd.listCourts({ keyword: '丙小' }, dbFile);
    expect(listed.rows).toHaveLength(1);
    expect(listed.rows[0].aliases).toEqual(['丙小院']);
  });

  it('courtSet 移转 + 双写缓存 + proceeding', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const c1 = cd.saveCourt({ name: '第一受理院' }, dbFile);
    const c2 = cd.saveCourt({ name: '二审移送院' }, dbFile);
    expect(cd.setCaseCourt({ caseId: ca.id, courtId: (c1 as { courtId: number }).courtId }, dbFile)).toEqual({ ok: true });
    expect(cd.setCaseCourt({ caseId: ca.id, courtId: (c2 as { courtId: number }).courtId, proceeding: '二审' }, dbFile)).toEqual({ ok: true });
    expect(g<{ court_name: string }>('SELECT court_name FROM cases WHERE id = ?', ca.id)?.court_name).toBe('二审移送院');
    assertDualWriteCache(ca.id);
    // 幂等重放同院：只补 proceeding，不多开 current 行
    expect(cd.setCaseCourt({ caseId: ca.id, courtId: (c2 as { courtId: number }).courtId, proceeding: '再审' }, dbFile)).toEqual({ ok: true });
    const currents = q('SELECT id FROM case_court WHERE case_id = ? AND is_current = 1', ca.id);
    expect(currents).toHaveLength(1);
    expect(g<{ proceeding: string }>('SELECT proceeding FROM case_court WHERE case_id = ? AND is_current = 1', ca.id)?.proceeding).toBe('再审');
    expect(cd.setCaseCourt({ caseId: ca.id, courtId: 99999 }, dbFile)).toHaveProperty('error');
  });
});

/* ==================== ⑧ timelineV2 ==================== */

describe('case:timelineV2', () => {
  it('case_id 键同轴：两案号的文书+开庭合并一条轴；诉前材料标「诉前」；sms 单径（卡⑥：仅正文含案号上轴）', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    cd.addCaseNumber({ caseId: ca.id, rawNumber: NUM_B }, dbFile);
    const nA = g<{ id: number }>('SELECT id FROM case_number WHERE case_number = ?', NUM_A)!.id;
    const nB = g<{ id: number }>('SELECT id FROM case_number WHERE case_number = ?', NUM_B)!.id;
    x("INSERT INTO court_documents (document_name, case_number, case_id, case_number_id, download_time) VALUES ('a.pdf', ?, ?, ?, '2026-03-01T00:00:00.000Z')", NUM_A, ca.id, nA);
    x("INSERT INTO court_documents (document_name, case_number, case_id, case_number_id, download_time) VALUES ('b.pdf', ?, ?, ?, '2026-03-06T00:00:00.000Z')", NUM_B, ca.id, nB);
    x("INSERT INTO court_documents (document_name, case_number, case_id, case_number_id, download_time) VALUES ('pre.pdf', NULL, ?, NULL, '2026-02-01T00:00:00.000Z')", ca.id);
    x("INSERT INTO court_hearings (case_number, case_number_id, court_name, hearing_time) VALUES (?, ?, '宣威市人民法院', '2026-03-10 09:00:00')", NUM_A, nA);
    // 旧串挂靠（未回填 case_number_id）也上轴
    x("INSERT INTO court_hearings (case_number, case_number_id, court_name, hearing_time) VALUES (?, NULL, '宣威市人民法院', '2026-03-11 14:00:00')", NUM_B);
    // P2-3：文书 id 未回填但旧串命中**本案**号行 → 反查补 id（跨案串维持 null，见下 d2.pdf）
    x("INSERT INTO court_documents (document_name, case_number, case_id, case_number_id, download_time) VALUES ('d.pdf', ?, ?, NULL, '2026-03-05T00:00:00.000Z')", NUM_A, ca.id);
    // 他案串（NUM_C 不属本案）→ 不跨案反查 → 维持 null 标「诉前」
    x("INSERT INTO court_documents (document_name, case_number, case_id, case_number_id, download_time) VALUES ('d2.pdf', ?, ?, NULL, '2026-03-05T12:00:00.000Z')", NUM_C, ca.id);
    // sms 单径：正文含案号才上轴
    x("INSERT INTO sms (time, direction, number, content) VALUES ('2026-03-02T00:00:00.000Z','received','1068123',?)", `您的文书已送达：${NUM_B}`);
    // 卡⑥ 反例 fixture：被本案文书 sms_id 引用但正文无案号 → 不再上轴（linkedSms 径已移除）
    x("INSERT INTO sms (id, time, direction, number, content) VALUES (900001,'2026-03-03T00:00:00.000Z','received','1068123','无案号但有链接的送达短信')");
    x("INSERT INTO court_documents (document_name, case_number, case_id, case_number_id, sms_id, download_time) VALUES ('c.pdf', ?, ?, ?, 900001, '2026-03-04T00:00:00.000Z')", NUM_A, ca.id, nA);
    // 卡⑥ 反例 fixture 之诉前文书：引用它的文书本身无号，短信同样不上轴
    x("INSERT INTO sms (id, time, direction, number, content) VALUES (900002,'2026-03-03T06:00:00.000Z','received','1068123','诉前材料链接短信')");
    x("INSERT INTO court_documents (document_name, case_number, case_id, case_number_id, sms_id, download_time) VALUES ('pre2.pdf', NULL, ?, NULL, 900002, '2026-03-04T06:00:00.000Z')", ca.id);

    const events = cd.getCaseTimelineV2({ caseId: ca.id }, dbFile) as TimelineEventV2[];
    const kinds = events.map((e) => e.kind);
    expect(kinds.filter((k) => k === 'document')).toHaveLength(7); // a/b/pre/d/d2/c/pre2 七份文书同轴
    expect(kinds.filter((k) => k === 'hearing')).toHaveLength(2);
    expect(kinds.filter((k) => k === 'sms')).toHaveLength(1);
    const pre = events.find((e) => e.text.includes('pre.pdf'));
    expect(pre).toMatchObject({ case_number_id: null, case_number_label: '诉前' });
    const labB = events.find((e) => e.case_number_id === nB && e.kind === 'document');
    expect(labB?.case_number_label).toBe('民终66'); // 类型代字+编号短标
    const labA = events.find((e) => e.case_number_id === nA && e.kind === 'hearing');
    expect(labA?.case_number_label).toBe('民初2841');
    // P2-3 正/反两路
    expect(events.find((e) => e.text.includes('d.pdf'))).toMatchObject({ case_number_id: nA, case_number_label: '民初2841' });
    expect(events.find((e) => e.text.includes('d2.pdf'))).toMatchObject({ case_number_id: null, case_number_label: '诉前' });
    // 卡⑥ 裁决 A：sms 单径回填——正文命中本案某规范串 → 该案号行 id；
    // 「被本案文书引用」的 linkedSms 径已移除（原因=12368 无案号通知短信误入轴）。
    expect(events.find((e) => e.kind === 'sms' && (e.text as string).includes(NUM_B))).toMatchObject({
      case_number_id: nB,
      case_number_label: '民终66',
    });
    expect(events.find((e) => e.kind === 'sms' && e.ref_id === 900001)).toBeUndefined();
    expect(events.find((e) => e.kind === 'sms' && e.ref_id === 900002)).toBeUndefined();
    // 引用短信不上轴，但引用它的文书（c.pdf / pre2.pdf）仍上轴 → 送达痕迹可追溯
    expect(events.find((e) => e.kind === 'document' && (e.text as string).includes('c.pdf'))).toMatchObject({
      case_number_id: nA,
      case_number_label: '民初2841',
    });
    expect(events.find((e) => e.kind === 'document' && (e.text as string).includes('pre2.pdf'))).toMatchObject({
      case_number_id: null,
      case_number_label: '诉前',
    });
  });

  it('卡⑥ sms 单径四例：文书引用不上轴 / 正文含本案案号上轴 / 仅他案案号不上轴 / 含本案两案号单行', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    cd.addCaseNumber({ caseId: ca.id, rawNumber: NUM_B }, dbFile);
    const nA = g<{ id: number }>('SELECT id FROM case_number WHERE case_number = ?', NUM_A)!.id;
    // (a) 被本案文书 sms_id 引用但正文无案号 → 不在轴
    x("INSERT INTO sms (id, time, direction, number, content) VALUES (910001,'2026-04-01T00:00:00.000Z','received','1068123','12368 通知：您有 3 份文书已送达，请点击链接查看')");
    x("INSERT INTO court_documents (document_name, case_number, case_id, case_number_id, sms_id, download_time) VALUES ('ref.pdf', ?, ?, ?, 910001, '2026-04-02T00:00:00.000Z')", NUM_A, ca.id, nA);
    // (b) 正文含本案案号 → 在轴且归属/短标正确
    x("INSERT INTO sms (id, time, direction, number, content) VALUES (910002,'2026-04-03T00:00:00.000Z','received','1068123',?)", `案号 ${NUM_A} 已排期，开庭时间见传票`);
    // (c) 正文仅含他案案号 → 不在轴
    x("INSERT INTO sms (id, time, direction, number, content) VALUES (910003,'2026-04-04T00:00:00.000Z','received','1068123',?)", `案号 ${NUM_C} 判决已送达`);
    // (d) 正文含本案两个案号（一审+二审）→ seen 去重只出 1 行，归属首个命中串（serials 序=NUM_A）
    x("INSERT INTO sms (id, time, direction, number, content) VALUES (910004,'2026-04-05T00:00:00.000Z','received','1068123',?)", `${NUM_A}（二审 ${NUM_B}）文书已送达`);
    const events = cd.getCaseTimelineV2({ caseId: ca.id }, dbFile) as TimelineEventV2[];
    const smss = events.filter((e) => e.kind === 'sms');
    expect(smss.map((e) => e.ref_id).sort((a, b) => a - b)).toEqual([910002, 910004]);
    const b = smss.find((e) => e.ref_id === 910002);
    expect(b).toMatchObject({ case_number_id: nA, case_number_label: '民初2841' });
    const d = smss.find((e) => e.ref_id === 910004);
    expect(d).toMatchObject({ case_number_id: nA, case_number_label: '民初2841' });
  });

  it('双维筛选：objectType × caseNumberId', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    cd.addCaseNumber({ caseId: ca.id, rawNumber: NUM_B }, dbFile);
    const nB = g<{ id: number }>('SELECT id FROM case_number WHERE case_number = ?', NUM_B)!.id;
    x("INSERT INTO court_documents (document_name, case_number, case_id, case_number_id, download_time) VALUES ('a.pdf', ?, ?, ?, '2026-03-01T00:00:00.000Z')", NUM_A, ca.id, null);
    x("INSERT INTO court_documents (document_name, case_number, case_id, case_number_id, download_time) VALUES ('b.pdf', ?, ?, ?, '2026-03-02T00:00:00.000Z')", NUM_B, ca.id, nB);
    const docs = cd.getCaseTimelineV2({ caseId: ca.id, objectType: 'document' }, dbFile) as Array<{ case_number_id: number | null }>;
    expect(docs).toHaveLength(2);
    // P2-3：a.pdf（id NULL + 本案旧串）反查回填 → 两份文书 id 均非空
    expect(docs.every((d) => d.case_number_id != null)).toBe(true);
    const onlyB = cd.getCaseTimelineV2({ caseId: ca.id, caseNumberId: nB }, dbFile) as Array<{ case_number_id: number }>;
    expect(onlyB.every((e) => e.case_number_id === nB)).toBe(true);
    expect(onlyB.length).toBeGreaterThanOrEqual(1);
    expect(cd.getCaseTimelineV2({ caseId: ca.id, objectType: 'call' }, dbFile)).toHaveProperty('error');
  });

  it('时区 8 小时回归（db.test.ts:395 口径）：naive CST 开庭不与 ISO-Z 文书字典序错排（卡⑨ 裁决 H：轴序翻为从近到远，时区口径不变）', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const nA = g<{ id: number }>('SELECT id FROM case_number WHERE case_number = ?', NUM_A)!.id;
    // 文书：UTC 01:00 ⇒ 东八区 09:00；开庭：naive 09:30 ⇒ 东八区 09:30。
    // 若按字符串混排（' ' < 'T'），DESC 下文书会错排到开庭前且差 8 小时
    // （旧 ASC 版的错排方向相反）——epoch 数值序对两种时间格式都成立才算对。
    x("INSERT INTO court_documents (document_name, case_number, case_id, case_number_id, download_time) VALUES ('doc.pdf', ?, ?, ?, '2026-03-05T01:00:00.000Z')", NUM_A, ca.id, nA);
    x("INSERT INTO court_hearings (case_number, case_number_id, court_name, hearing_time) VALUES (?, ?, '宣威市人民法院', '2026-03-05 09:30:00')", NUM_A, nA);
    const events = cd.getCaseTimelineV2({ caseId: ca.id }, dbFile) as Array<{ kind: string; at: string }>;
    // DESC（从近到远）：09:30 开庭在头，09:00 文书在后
    // N1（2026-10-28 用户裁决：建案事件为时间线首事件）：本案 created_at=now 晚于
    // 2026-03-05 的两条 ⇒ case_created 追加在首位，时区口径断言随之后移一位。
    expect(events.map((e) => e.kind)).toEqual(['case_created', 'hearing', 'document']);
    expect(events[1].at).toBe('2026-03-05 09:30:00');
    expect(events[2].at).toBe('2026-03-05 09:00:00');
  });

  it('卡⑨ 裁决 H：DESC 下无时间事件（epoch null）仍垫尾，null 之间按 ref_id 保序', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const nA = g<{ id: number }>('SELECT id FROM case_number WHERE case_number = ?', NUM_A)!.id;
    // 有时间文书（晚于一切 null）+ 两张无时间文书（download_time NULL → epoch null）
    x("INSERT INTO court_documents (id, document_name, case_number, case_id, case_number_id, download_time) VALUES (301, 'timed.pdf', ?, ?, ?, '2026-03-05T01:00:00.000Z')", NUM_A, ca.id, nA);
    x("INSERT INTO court_documents (id, document_name, case_number, case_id, case_number_id, download_time) VALUES (302, 'nullA.pdf', ?, ?, ?, NULL)", NUM_A, ca.id, nA);
    x("INSERT INTO court_documents (id, document_name, case_number, case_id, case_number_id, download_time) VALUES (303, 'nullB.pdf', ?, ?, ?, NULL)", NUM_A, ca.id, nA);
    const events = cd.getCaseTimelineV2({ caseId: ca.id }, dbFile) as Array<{ kind: string; text: string; at: string; epoch_ms: number | null }>;
    // N1（2026-10-28 用户裁决：建案事件为时间线首事件）：3 条文书 + 1 条 case_created。
    // created_at=now 有值 ⇒ 站在头部；本用例的「无时间垫尾」语义由后 3 位承接。
    expect(events).toHaveLength(4);
    expect(events[0].kind).toBe('case_created');
    // 头 = 有时间的最近事件（文书 timed.pdf）；尾部两条 null 垫后且按 ref_id 升序（确定性保序，不霸占头部）
    expect(events[1].text).toContain('timed.pdf');
    expect(events[1].at).toBe('2026-03-05 09:00:00');
    expect(events[2].text).toContain('nullA.pdf');
    expect(events[2].epoch_ms).toBeNull();
    expect(events[2].at).toBe('');
    expect(events[3].text).toContain('nullB.pdf');
    expect(events[3].epoch_ms).toBeNull();
  });

  /* ---------------- D14-4：法院电话上轴 ---------------- */

  /** 建案 + 当前法院（名称取 D14-4 独有前缀，避开法院种子库 3710 行的同名冲突） */
  function seedCourtCase(): { caseId: number; courtId: number } {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const court = cd.saveCourt({ name: 'D144测试法院甲' }, dbFile);
    if (!('courtId' in court)) throw new Error(`saveCourt 意外返回：${JSON.stringify(court)}`);
    const courtId = court.courtId;
    expect(cd.setCaseCourt({ caseId: ca.id, courtId }, dbFile)).toEqual({ ok: true });
    return { caseId: ca.id, courtId };
  }

  it('D14-4 聚合法院电话：仅自动提取行上轴、文本格式、时间取文书下载时间、法院名随行', () => {
    const { caseId, courtId } = seedCourtCase();
    const nA = g<{ id: number }>('SELECT id FROM case_number WHERE case_number = ?', NUM_A)!.id;
    // 来源文书：下载时间 = 事件时间
    x("INSERT INTO court_documents (id, document_name, case_number, case_id, case_number_id, download_time) VALUES (401, 'summons.pdf', ?, ?, ?, '2026-03-07T02:30:00.000Z')", NUM_A, caseId, nA);
    // 自动提取行（source_doc_id 非空）→ 上轴
    x("INSERT INTO court_numbers (id, court_id, normalized_number, created_at, department, source_doc_id) VALUES (501, ?, '08711234567', '2026-03-08 10:00:00', '审判庭', 401)", courtId);
    // 自动提取但无部门（department NULL）→ 文本不带括号
    x("INSERT INTO court_numbers (id, court_id, normalized_number, created_at, department, source_doc_id) VALUES (502, ?, '08717654321', '2026-03-08 10:00:00', NULL, 401)", courtId);
    // 手动添加行（source_doc_id NULL）→ **不上轴**
    x("INSERT INTO court_numbers (id, court_id, normalized_number, created_at, department, source_doc_id) VALUES (503, ?, '08710000000', '2026-03-09 10:00:00', '立案庭', NULL)", courtId);

    const events = cd.getCaseTimelineV2({ caseId }, dbFile) as TimelineEventV2[];
    const phones = events.filter((e) => e.kind === 'court_phone');
    expect(phones.map((e) => e.ref_id).sort((a, b) => a - b)).toEqual([501, 502]);
    expect(phones.find((e) => e.ref_id === 503)).toBeUndefined(); // 手动行不入轴

    const withDept = phones.find((e) => e.ref_id === 501)!;
    expect(withDept).toMatchObject({
      text: '发现法院电话：08711234567（审判庭）',
      kind: 'court_phone',
      ref_kind: 'court_phone',
      court_name: 'D144测试法院甲',
      // 法院电话是法院级事实，不归属单个案号行
      case_number_id: null,
      case_number_label: '诉前',
      // 时间口径：来源文书下载时间（2026-03-07T02:30Z = 东八区 10:30）
      at: '2026-03-07 10:30:00',
    });
    expect(phones.find((e) => e.ref_id === 502)!.text).toBe('发现法院电话：08717654321');
  });

  it('D15 手动添加并核实（source_doc_id NULL + verified=1）的电话上轴；未核实的仍不上轴', () => {
    const { caseId, courtId } = seedCourtCase();
    const nA = g<{ id: number }>('SELECT id FROM case_number WHERE case_number = ?', NUM_A)!.id;
    x("INSERT INTO court_documents (id, document_name, case_number, case_id, case_number_id, download_time) VALUES (405, 'ocr.pdf', ?, ?, ?, '2026-03-08T01:00:00.000Z')", NUM_A, caseId, nA);
    // 手动添加（无来源文书）但已人工核实 → 上轴，时间走 created_at
    x("INSERT INTO court_numbers (id, court_id, normalized_number, created_at, department, source_doc_id, verified) VALUES (511, ?, '08718880001', '2026-03-10 09:00:00', '立案庭', NULL, 1)", courtId);
    // 手动添加、未核实 → 不上轴（未被确认的号码不当成发现事实）
    x("INSERT INTO court_numbers (id, court_id, normalized_number, created_at, department, source_doc_id, verified) VALUES (512, ?, '08718880002', '2026-03-10 09:00:00', '立案庭', NULL, 0)", courtId);
    // 自动提取 + 人工核实（两条件同真）→ 只出一行，OR 谓词不产生重复
    x("INSERT INTO court_numbers (id, court_id, normalized_number, created_at, department, source_doc_id, verified) VALUES (513, ?, '08718880003', '2026-03-10 09:00:00', '审判庭', 405, 1)", courtId);
    // 自动提取、未核实 → 仍上轴（原口径不变）
    x("INSERT INTO court_numbers (id, court_id, normalized_number, created_at, department, source_doc_id, verified) VALUES (514, ?, '08718880004', '2026-03-10 09:00:00', NULL, 405, 0)", courtId);

    const events = cd.getCaseTimelineV2({ caseId }, dbFile) as TimelineEventV2[];
    const phones = events.filter((e) => e.kind === 'court_phone');
    expect(phones.map((e) => e.ref_id).sort((a, b) => a - b)).toEqual([511, 513, 514]);
    expect(phones.find((e) => e.ref_id === 512)).toBeUndefined();
    const manual = phones.find((e) => e.ref_id === 511)!;
    expect(manual).toMatchObject({
      text: '发现法院电话：08718880001（立案庭）',
      case_number_id: null,
      case_number_label: '诉前',
      court_name: 'D144测试法院甲',
      at: '2026-03-10 09:00:00',
    });
  });

  it('D14-4 时间口径回退：来源文书无下载时间 ⇒ 取号码创建时间', () => {
    const { caseId, courtId } = seedCourtCase();
    const nA = g<{ id: number }>('SELECT id FROM case_number WHERE case_number = ?', NUM_A)!.id;
    x("INSERT INTO court_documents (id, document_name, case_number, case_id, case_number_id, download_time) VALUES (402, 'nodl.pdf', ?, ?, ?, NULL)", NUM_A, caseId, nA);
    x("INSERT INTO court_numbers (id, court_id, normalized_number, created_at, department, source_doc_id) VALUES (504, ?, '08711112222', '2026-03-08 10:00:00', '执行局', 402)", courtId);
    const events = cd.getCaseTimelineV2({ caseId }, dbFile) as TimelineEventV2[];
    const phone = events.find((e) => e.kind === 'court_phone' && e.ref_id === 504)!;
    expect(phone.at).toBe('2026-03-08 10:00:00');
    // 东八区 10:00 ⇒ UTC 02:00（naive 串按 CST 解释，非本机时区）
    expect(phone.epoch_ms).toBe(Date.UTC(2026, 2, 8, 2, 0, 0));
  });

  it('D14-4 只聚合本案**当前**法院的号码（历史法院行不上轴）', () => {
    const { caseId, courtId } = seedCourtCase();
    const hist = cd.saveCourt({ name: 'D144测试法院乙' }, dbFile);
    if (!('courtId' in hist)) throw new Error(`saveCourt 意外返回：${JSON.stringify(hist)}`);
    const histId = hist.courtId;
    const nA = g<{ id: number }>('SELECT id FROM case_number WHERE case_number = ?', NUM_A)!.id;
    x("INSERT INTO court_documents (id, document_name, case_number, case_id, case_number_id, download_time) VALUES (403, 'cur.pdf', ?, ?, ?, '2026-03-07T02:30:00.000Z')", NUM_A, caseId, nA);
    x("INSERT INTO court_numbers (id, court_id, normalized_number, created_at, department, source_doc_id) VALUES (505, ?, '08713334444', '2026-03-08 10:00:00', '审判庭', 403)", courtId);
    x("INSERT INTO court_numbers (id, court_id, normalized_number, created_at, department, source_doc_id) VALUES (506, ?, '08715556666', '2026-03-08 10:00:00', '审判庭', 403)", histId);
    const events = cd.getCaseTimelineV2({ caseId }, dbFile) as TimelineEventV2[];
    const ids = events.filter((e) => e.kind === 'court_phone').map((e) => e.ref_id);
    expect(ids).toEqual([505]);
  });

  it('D14-4 objectType 过滤支持 court_phone（非法值仍报错）', () => {
    const { caseId, courtId } = seedCourtCase();
    const nA = g<{ id: number }>('SELECT id FROM case_number WHERE case_number = ?', NUM_A)!.id;
    x("INSERT INTO court_documents (id, document_name, case_number, case_id, case_number_id, download_time) VALUES (404, 'a.pdf', ?, ?, ?, '2026-03-01T00:00:00.000Z')", NUM_A, caseId, nA);
    x("INSERT INTO court_numbers (id, court_id, normalized_number, created_at, department, source_doc_id) VALUES (507, ?, '08717778888', '2026-03-08 10:00:00', '财务室', 404)", courtId);
    const only = cd.getCaseTimelineV2({ caseId, objectType: 'court_phone' }, dbFile) as TimelineEventV2[];
    expect(only.length).toBeGreaterThanOrEqual(1);
    expect(only.every((e) => e.kind === 'court_phone')).toBe(true);
    expect(only.map((e) => e.ref_id)).toEqual([507]);
    // 白名单仍拒未知类型
    expect(cd.getCaseTimelineV2({ caseId, objectType: 'court_number' }, dbFile)).toHaveProperty('error');
    expect(cd.getCaseTimelineV2({ caseId, objectType: 'call' }, dbFile)).toHaveProperty('error');
  });

  /* ---------------- N1（2026-10-28）：recording / case_created 上轴 ---------------- */

  function insRecordingRow(over: {
    id?: number;
    caseId: number | null;
    startMs?: number;
    number?: string | null;
    direction?: string | null;
    bill?: number | null;
    status?: string;
    keep?: number | null;
  }): number {
    const db = open();
    try {
      const cols = ['device_serial', 'number', 'call_start_ms', 'status', 'keep_decision', 'case_id', 'direction', 'bill_duration_sec'];
      const vals = [
        'S1',
        over.number === undefined ? '13800000001' : over.number,
        over.startMs ?? 1772000000000,
        over.status ?? 'finalized',
        over.keep === undefined ? null : over.keep,
        over.caseId,
        over.direction === undefined ? 'out' : over.direction,
        over.bill === undefined ? 120 : over.bill,
      ];
      if (over.id != null) {
        cols.unshift('id');
        vals.unshift(over.id);
      }
      const info = db
        .prepare(
          `INSERT INTO call_recordings (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
        )
        .run(...vals);
      return Number(info.lastInsertRowid);
    } finally {
      db.close();
    }
  }

  it('N1 recording：归案录音上轴；epoch_ms 直取 call_start_ms（不过 toEpochMs）；text 只给最小事实串', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const rid = insRecordingRow({ id: 801, caseId: ca.id, startMs: 1772000000000 });
    const events = cd.getCaseTimelineV2({ caseId: ca.id, objectType: 'recording' }, dbFile) as TimelineEventV2[];
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'recording',
      ref_kind: 'recording',
      ref_id: rid,
      // 案件级事实：不归属任何单个案号行（与 court_phone 同构）
      case_number_id: null,
      case_number_label: '诉前',
      court_name: null,
      // 文字只有最小事实串——方向/时长不在后端拼词（词表单一出处在前端）
      text: '通话录音 13800000001',
      // epoch 直取数值：任何 toEpochMs 往返都不可能无损得到这个 13 位数
      epoch_ms: 1772000000000,
      // 展示串由 :2771 统一回填（东八区 = UTC+8）
      at: '2026-02-25 14:13:20',
    });
    expect(events[0].direction).toBe('out');
    expect(events[0].bill_duration_sec).toBe(120);
    expect(events[0].recording_status).toBe('finalized');
    expect(events[0].keep_decision).toBeNull();
  });

  it('N1 recording：不加 status / keep_decision 过滤（丢弃、失败仍上轴——⑩c 同口径）', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const kept = insRecordingRow({ caseId: ca.id, startMs: 3000, keep: 1 });
    const dropped = insRecordingRow({ caseId: ca.id, startMs: 2000, keep: 0, status: 'discarded' });
    const failed = insRecordingRow({ caseId: ca.id, startMs: 1000, status: 'failed' });
    const events = cd.getCaseTimelineV2({ caseId: ca.id, objectType: 'recording' }, dbFile) as TimelineEventV2[];
    expect(events.map((e) => e.ref_id).sort((a, b) => a - b)).toEqual([kept, dropped, failed].sort((a, b) => a - b));
    // 携带字段让前端自行灰显（后端不做过滤也不做文案）
    expect(events.find((e) => e.ref_id === dropped)).toMatchObject({ keep_decision: 0, recording_status: 'discarded' });
    expect(events.find((e) => e.ref_id === failed)).toMatchObject({ keep_decision: null, recording_status: 'failed' });
  });

  it('N1 recording：只出本案归案行（他案/未归案不上轴）', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const cb = upsertCaseFromCaseNumber(NUM_C, {}, dbFile);
    const mine = insRecordingRow({ caseId: ca.id, startMs: 3000 });
    insRecordingRow({ caseId: cb.id, startMs: 2000 });
    insRecordingRow({ caseId: null, startMs: 1000 });
    const events = cd.getCaseTimelineV2({ caseId: ca.id, objectType: 'recording' }, dbFile) as TimelineEventV2[];
    expect(events.map((e) => e.ref_id)).toEqual([mine]);
  });

  it('N1 recording：number 为 NULL 时 text 不留尾空格（fail-loud 的最小事实串）', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    insRecordingRow({ caseId: ca.id, number: null });
    const events = cd.getCaseTimelineV2({ caseId: ca.id, objectType: 'recording' }, dbFile) as TimelineEventV2[];
    // 「未知」是写路径的兜底值；NULL 是历史脏行 ⇒ 只留「通话录音」，不拼 null
    expect(events[0].text).toBe('通话录音');
  });

  it('N1 case_created：手动建档（manual）上轴，文本带案件名', () => {
    const r = cd.createCase({ title: 'N1 手动案' }, dbFile);
    const caseId = (r as { caseId: number }).caseId;
    const events = cd.getCaseTimelineV2({ caseId, objectType: 'case_created' }, dbFile) as TimelineEventV2[];
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'case_created',
      ref_kind: 'case',
      ref_id: caseId,
      case_number_id: null,
      case_number_label: '诉前',
      court_name: null,
      text: '建案（手动建档）：N1 手动案',
    });
    expect(events[0].epoch_ms).not.toBeNull();
  });

  it('N1 case_created：自动归案（auto）上轴，文本为「自动归案」；title 为空时不留尾冒号', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const db = open();
    try {
      db.prepare("UPDATE cases SET title = NULL WHERE id = ?").run(ca.id);
    } finally {
      db.close();
    }
    expect(g<{ created_source: string }>('SELECT created_source FROM cases WHERE id = ?', ca.id)?.created_source).toBe('auto');
    const events = cd.getCaseTimelineV2({ caseId: ca.id, objectType: 'case_created' }, dbFile) as TimelineEventV2[];
    expect(events).toHaveLength(1);
    expect(events[0].text).toBe('建案（自动归案）');
  });

  it('N1 case_created：created_source=unknown 与 NULL 都不上轴（迁移批存量「宁缺勿谎」）', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const cb = upsertCaseFromCaseNumber(NUM_C, {}, dbFile);
    x("UPDATE cases SET created_source = 'unknown' WHERE id = ?", ca.id);
    x('UPDATE cases SET created_source = NULL WHERE id = ?', cb.id);
    expect(cd.getCaseTimelineV2({ caseId: ca.id, objectType: 'case_created' }, dbFile)).toEqual([]);
    expect(cd.getCaseTimelineV2({ caseId: cb.id, objectType: 'case_created' }, dbFile)).toEqual([]);
  });

  it('N1 objectType 白名单扩 recording / case_created；call 仍非法', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    expect(cd.getCaseTimelineV2({ caseId: ca.id, objectType: 'recording' }, dbFile)).toEqual([]);
    expect(Array.isArray(cd.getCaseTimelineV2({ caseId: ca.id, objectType: 'case_created' }, dbFile))).toBe(true);
    expect(cd.getCaseTimelineV2({ caseId: ca.id, objectType: 'call' }, dbFile)).toHaveProperty('error');
  });
});

/* ==================== ⑨ comms ==================== */

describe('case:comms', () => {
  function seedComms(): { caseId: number; partyId: number } {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const p = cd.addCaseParty({ caseId: ca.id, side: 'plaintiff', newParty: { name: '张三' } }, dbFile);
    const pid = (p as { partyId: number }).partyId;
    cd.addPartyContact({ partyId: pid, rawNumber: '13800000001' }, dbFile);
    return { caseId: ca.id, partyId: pid };
  }

  it('绑/未绑/服务号三态 + 录音行 asr 字段（§4 口径：number IN 三形态窗；sms/mms 另 OR 正文 LIKE）', () => {
    const { caseId } = seedComms();
    x("INSERT INTO calls (time, direction, number, duration) VALUES ('2026-03-01 10:00:00','out','13800000001',120)");
    x("INSERT INTO calls (time, direction, number, duration) VALUES ('2026-03-02 10:00:00','in','13700000002',60)");
    // §4：number 列是写路径直存的裸串（零归一），SQL 窗含 +86/0086 历史形态（三变体），
    // 归属判定由 JS 归一兜底（三形态与主形态互盖）。
    x("INSERT INTO calls (time, direction, number, duration) VALUES ('2026-03-03 10:00:00','out','+8613800000001',30)");
    x("INSERT INTO calls (time, direction, number, duration) VALUES ('2026-03-04 10:00:00','out','008613800000001',30)");
    // 未绑号且不在三形态窗内 → 不出（calls 只出绑号行）
    x("INSERT INTO calls (time, direction, number, duration) VALUES ('2026-03-05 10:00:00','out','8613800000001',30)");
    // 短信双来源：绑号行（正文无串，号码径出，屏 3「行显当事人标记」的设计意图）/
    // 正文含案号行（服务号口，未绑 → party_name=null）
    x("INSERT INTO sms (time, direction, number, content) VALUES ('2026-03-01 09:00:00','in','13800000001','在吗')");
    x("INSERT INTO sms (time, direction, number, content) VALUES ('2026-03-02 09:00:00','in','106812345',?)", `【法院】${NUM_A} 电子送达`);
    // 未绑号且正文无本案串 → 两径都不命中（负断言）
    x("INSERT INTO sms (time, direction, number, content) VALUES ('2026-03-06 09:00:00','in','13900000009','陌生人闲聊')");
    x("INSERT INTO mms (time, direction, number, subject, content, attachment_count) VALUES ('2026-03-03 09:00:00','in','13800000001','传票','见附件',1)");
    x("INSERT INTO call_recordings (device_serial, number, call_start_ms, status, asr_status, asr_text, direction, bill_duration_sec, master_path) VALUES ('S1','13800000001',1772000000000,'ready','done','转写样例文本','in',120,'/m/1.wav')");

    const r = cd.getCaseComms({ caseId }, dbFile) as {
      calls: Array<Record<string, unknown>>;
      sms: Array<Record<string, unknown>>;
      mms: Array<Record<string, unknown>>;
      recordings: Array<Record<string, unknown>>;
    };
    // 主形态 + +86/0086 裸串形态共 3 条命中且归属互盖；未绑 13700000002 与 8613800000001 排除
    expect(r.calls.map((c) => c.number).sort()).toEqual(
      ['+8613800000001', '008613800000001', '13800000001'].sort(),
    );
    expect(r.calls.every((c) => c.party_name === '张三' && c.party_side === 'plaintiff')).toBe(true);
    expect(r.sms).toHaveLength(2);
    const bound = r.sms.find((s) => s.number === '13800000001')!;
    const service = r.sms.find((s) => s.number === '106812345')!;
    expect(bound.party_name).toBe('张三'); // 号码径命中（正文无串也必出）
    expect(service.party_name).toBeNull(); // 服务号未绑 → 三态之「未绑定」（正文径）
    expect(r.sms.some((s) => s.number === '13900000009')).toBe(false);
    expect(r.mms).toHaveLength(1);
    expect(r.mms[0]).toMatchObject({ party_name: '张三', attachment_count: 1 }); // 号码径（正文无串）
    expect(r.recordings[0]).toMatchObject({ party_name: '张三', asr_status: 'done' });
    expect('asr_text' in r.recordings[0]).toBe(true);
  });

  it('limit 每类截断（time DESC 保留最新）', () => {
    const { caseId } = seedComms();
    for (let i = 1; i <= 5; i++) {
      x("INSERT INTO sms (time, direction, number, content) VALUES (?,'in','13800000001',?)", `2026-03-0${i} 09:00:00`, `第${i}条`);
    }
    const r = cd.getCaseComms({ caseId, limit: 2 }, dbFile) as { sms: Array<Record<string, unknown>> };
    expect(r.sms).toHaveLength(2);
    expect(r.sms[0].content).toBe('第5条');
  });

  it('换绑历史：valid_to 已置的旧绑仍命中（曾绑即算，M3 细化）', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const p = cd.addCaseParty({ caseId: ca.id, side: 'plaintiff', newParty: { name: '李四' } }, dbFile);
    const pid = (p as { partyId: number }).partyId;
    const c1 = cd.addPartyContact({ partyId: pid, rawNumber: '13811112222' }, dbFile);
    // §4 号码集=全部曾绑（valid_to 不限期）：撤绑后旧号行仍入窗；此处走 calls 号码径验证
    x("INSERT INTO calls (time, direction, number, duration) VALUES ('2026-01-01 09:00:00','in','13811112222',45)");
    cd.revokePartyContact({ partyId: pid, contactId: (c1 as { contactId: number }).contactId }, dbFile);
    const r = cd.getCaseComms({ caseId: ca.id }, dbFile) as { calls: Array<Record<string, unknown>> };
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].party_name).toBe('李四');
  });
});

/* ==================== ⑩c 录音归案 ⇒ 通话传导（读时派生 union） ==================== */

describe('⑩c comms：录音归案⇒通话传导（calls 分支派生 union，通话侧零写）', () => {
  function seedCase(): { caseId: number; partyId: number } {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const p = cd.addCaseParty({ caseId: ca.id, side: 'plaintiff', newParty: { name: '张三' } }, dbFile);
    const pid = (p as { partyId: number }).partyId;
    cd.addPartyContact({ partyId: pid, rawNumber: '13800000001' }, dbFile);
    return { caseId: ca.id, partyId: pid };
  }
  function insCall(number: string, time = '2026-03-01 10:00:00'): number {
    const db = open();
    try {
      return db
        .prepare("INSERT INTO calls (time, direction, number, duration) VALUES (?,'in',?,60)")
        .run(time, number).lastInsertRowid as number;
    } finally {
      db.close();
    }
  }
  function insRecording(
    caseId: number | null,
    callId: number | null,
    over: { status?: string; keep?: number | null } = {},
  ): number {
    const db = open();
    try {
      return db
        .prepare(
          `INSERT INTO call_recordings
             (device_serial, number, call_start_ms, status, keep_decision, case_id, call_id)
           VALUES ('S1','未知',1772000000000,?,?,?,?)`,
        )
        .run(over.status ?? 'ready', over.keep ?? null, caseId, callId).lastInsertRowid as number;
    } finally {
      db.close();
    }
  }
  function commsCalls(caseId: number): Array<Record<string, unknown>> {
    const r = cd.getCaseComms({ caseId }, dbFile) as { calls: Array<Record<string, unknown>> };
    return r.calls;
  }

  it('录音归案（case_id 命中 + call_id 命中）→ 通话行出现：via_recording=true、party_name=案件当事人', () => {
    const { caseId } = seedCase();
    const callId = insCall('未知'); // 未绑号裸串「未知」：绑号窗必不进，只能经派生集
    insRecording(caseId, callId);
    const rows = commsCalls(caseId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: callId,
      number: '未知',
      party_name: '张三',
      party_side: 'plaintiff',
      via_recording: true,
    });
  });

  it('移出案件（case_id 置 NULL）→ 通话行消失（该通话不在绑号窗）', () => {
    const { caseId } = seedCase();
    const callId = insCall('未知');
    const rid = insRecording(caseId, callId);
    expect(commsCalls(caseId)).toHaveLength(1);
    x('UPDATE call_recordings SET case_id = NULL WHERE id = ?', rid);
    expect(commsCalls(caseId)).toHaveLength(0); // 读时派生：撤销归案天然收敛，零回写
  });

  it('丢弃录音（keep_decision=0）仍传导 —— 钉死 James 裁决 2：谓词不加 keep_decision', () => {
    const { caseId } = seedCase();
    const callId = insCall('未知');
    insRecording(caseId, callId, { keep: 0 });
    const rows = commsCalls(caseId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: callId, via_recording: true, party_name: '张三' });
  });

  it('失败录音（status 非 ready）仍传导（同裁决 2：也不加 status 条件）', () => {
    const { caseId } = seedCase();
    const callId = insCall('未知');
    insRecording(caseId, callId, { status: 'failed' });
    const rows = commsCalls(caseId);
    expect(rows).toHaveLength(1);
    expect(rows[0].via_recording).toBe(true);
  });

  it('call_id NULL（匹配 miss）→ 不传导（规格 5：回收口=UI 重跑匹配）', () => {
    const { caseId } = seedCase();
    insCall('未知');
    insRecording(caseId, null); // 归案了但没接上通话
    expect(commsCalls(caseId)).toHaveLength(0);
  });

  it('同一通话同时在绑号窗 + 派生集 → 1 行、via_recording=false、归属走号码径', () => {
    const { caseId } = seedCase();
    const callId = insCall('13800000001'); // 绑号窗命中
    insRecording(caseId, callId);
    const rows = commsCalls(caseId);
    expect(rows).toHaveLength(1); // 按 calls.id 去重（单查询 OR 双窗天然完成）
    expect(rows[0]).toMatchObject({ id: callId, party_name: '张三', via_recording: false });
  });

  it('一通话两采集行归同一案 → 1 行（多采集行对一通话去重）', () => {
    const { caseId } = seedCase();
    const callId = insCall('未知');
    insRecording(caseId, callId);
    insRecording(caseId, callId, { status: 'finalized' });
    const rows = commsCalls(caseId);
    expect(rows).toHaveLength(1);
    expect(rows[0].via_recording).toBe(true);
  });

  it('派生行号码为「未知」时不再套 pickParty：他案绑号也归本案当事人（规格 3）', () => {
    const { caseId } = seedCase();
    // 同号码通话在另一案件名下也归案：各案 comms 各自 union（规格 4 语义）
    const cb = upsertCaseFromCaseNumber(NUM_B, {}, dbFile);
    const pb = cd.addCaseParty({ caseId: cb.id, side: 'defendant', newParty: { name: '王五公司' } }, dbFile);
    const callId = insCall('未知');
    insRecording(caseId, callId);
    insRecording(cb.id, callId);
    expect(commsCalls(caseId)[0]).toMatchObject({ id: callId, party_name: '张三', via_recording: true });
    expect(commsCalls(cb.id)[0]).toMatchObject({ id: callId, party_name: '王五公司', via_recording: true });
  });
});

/* ==================== ⑩ hearings ==================== */

describe('case:hearings', () => {
  it('按本案全部案号聚合（case_number_id IN + 旧串兜底），time DESC', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    cd.addCaseNumber({ caseId: ca.id, rawNumber: NUM_B }, dbFile);
    const nB = g<{ id: number }>('SELECT id FROM case_number WHERE case_number = ?', NUM_B)!.id;
    x("INSERT INTO court_hearings (case_number, case_number_id, court_name, hearing_time) VALUES (?, ?, '甲院', '2026-03-01 09:00:00')", NUM_A, null);
    x("INSERT INTO court_hearings (case_number, case_number_id, court_name, hearing_time) VALUES (?, ?, '乙院', '2026-04-01 09:00:00')", NUM_B, nB);
    x("INSERT INTO court_hearings (case_number, case_number_id, court_name, hearing_time) VALUES ('（2099）沪0100民初1号', NULL, '丙院', '2026-05-01 09:00:00')");
    const rows = cd.getCaseHearings({ caseId: ca.id }, dbFile) as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(rows[0].court_name).toBe('乙院'); // 时间新者在前
    expect(rows[1].court_name).toBe('甲院');
    expect(cd.getCaseHearings({ caseId: 999999 }, dbFile)).toHaveProperty('error');
  });
});

/* ==================== ⑪ ensure 委托等价 + 迁移幂等 ==================== */

describe('ensure 委托与迁移幂等', () => {
  it('upsertCaseFromCaseNumber（薄转发）幂等 + 追加域行 + 不重复建档', () => {
    const c1 = upsertCaseFromCaseNumber(NUM_A, { court_name: '宣威市人民法院' }, dbFile);
    const c2 = upsertCaseFromCaseNumber('（2026） 云0111民初2841号', {}, dbFile); // 变体归一同案
    expect(c2.id).toBe(c1.id);
    expect(q('SELECT id FROM case_number WHERE case_number = ?', NUM_A)).toHaveLength(1);
    expect(q('SELECT id FROM case_court')).toHaveLength(0); // 无主数据 court 时不建 case_court
    expect(() => upsertCaseFromCaseNumber('   ', {}, dbFile)).toThrow();
    // 行为等价：unknown 补全
    const raw = g<{ id: number }>(
      `INSERT INTO cases (case_number, court_name, case_type, stage) VALUES (?, NULL, 'unknown', 'unknown') RETURNING id`,
      NUM_B,
    )!;
    const back = upsertCaseFromCaseNumber(NUM_B, {}, dbFile);
    expect(back.id).toBe(raw.id);
    expect(back.case_type).toBe('civil');
    expect(back.stage).toBe('second_trial');
  });

  it('migrateCasesToDomain 重跑无重复 case_number（全局唯一兜底）', () => {
    x('INSERT INTO cases (case_number, court_name) VALUES (?, ?)', NUM_A, '宣威市人民法院');
    x('INSERT INTO cases (case_number, court_name) VALUES (?, ?)', NUM_C, '北京市朝阳区人民法院');
    const s1 = migrateCasesToDomain(dbFile);
    expect(s1.caseNumbersCreated).toBe(2);
    const s2 = migrateCasesToDomain(dbFile);
    expect(s2.caseNumbersCreated).toBe(0);
    expect(q<{ n: number }>('SELECT COUNT(*) AS n FROM case_number')[0].n).toBe(2);
    // 全局唯一：同串两案件不可能共存（UNIQUE 在 DDL 层）
    expect(() =>
      x('INSERT INTO case_number (case_id, case_number) VALUES (1, ?)', NUM_A),
    ).toThrow(/UNIQUE/i);
  });
});

/* ==================== ⑫ 缓存保留规则 ==================== */

describe('syncLegacyCaches 保留规则', () => {
  it('无任何域行的旧案件：缓存原值不动', () => {
    x('INSERT INTO cases (case_number, court_name) VALUES (?, ?)', '手工串', '手工法院');
    const id = g<{ id: number }>('SELECT id FROM cases WHERE court_name = ?', '手工法院')!.id;
    cd.syncLegacyCaches(id, dbFile);
    expect(g<{ case_number: string; court_name: string }>('SELECT case_number, court_name FROM cases WHERE id = ?', id)).toMatchObject({
      case_number: '手工串',
      court_name: '手工法院',
    });
    // 有案号行但无 current 法院行 → court 缓存同样保留
    cd.addCaseNumber({ caseId: id, rawNumber: NUM_B }, dbFile);
    expect(g<{ court_name: string }>('SELECT court_name FROM cases WHERE id = ?', id)?.court_name).toBe('手工法院');
    assertDualWriteCache(id);
  });
});

/* ==================== workspace 汇总 ==================== */

describe('case:workspace', () => {
  it('三组卡 + 代理人 + 号码 + 法院历史齐', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, { title: '全景案' }, dbFile);
    cd.addCaseNumber({ caseId: ca.id, rawNumber: NUM_B }, dbFile);
    const m = cd.addCaseParty({ caseId: ca.id, side: 'plaintiff', newParty: { name: '张三' } }, dbFile);
    const lawyer = cd.saveParty({ name: '钱律师' }, dbFile);
    cd.addPartyContact({ partyId: (lawyer as { partyId: number }).partyId, rawNumber: '13900001111' }, dbFile);
    cd.setPartyAgents({ membershipId: (m as { membershipId: number }).membershipId, agentPartyIds: [(lawyer as { partyId: number }).partyId], scope: 'special' }, dbFile);
    const detail = cd.getCaseWorkspace({ caseId: ca.id }, dbFile) as {
      case: { title: string | null };
      case_numbers: Array<{ is_primary: number }>;
      parties: { plaintiff: Array<{ agents: unknown[]; contacts: unknown[] }> };
      case_courts: unknown[];
    };
    expect(detail.case.title).toBe('全景案');
    expect(detail.case_numbers).toHaveLength(2);
    expect(detail.parties.plaintiff[0].agents).toHaveLength(1);
    expect(detail.parties.plaintiff[0].contacts).toHaveLength(0); // 张三没绑号；代理人号码在 agents[0].phone
    expect(cd.getCaseWorkspace({ caseId: 424242 }, dbFile)).toHaveProperty('error');
  });
});

/* ==================== ⑬ §9 性能冒烟（计时打印，不硬断言） ==================== */

describe('§9 性能冒烟（30 案 × 5000 短信）', () => {
  it('listV2 / timelineV2 / comms 计时记录', () => {
    const nums: string[] = [];
    for (let i = 1; i <= 30; i++) {
      nums.push(`（2026）云0111民初${1000 + i}号`);
    }
    for (const n of nums) upsertCaseFromCaseNumber(n, { title: `批量案 ${n.slice(-6)}` }, dbFile);
    const db = open();
    try {
      const ins = db.prepare("INSERT INTO sms (time, direction, number, content) VALUES (?, 'in', '106812345', ?)");
      const many = db.transaction(() => {
        for (let i = 0; i < 5000; i++) {
          const withNum = i % 10 === 0 ? ` ${nums[i % 30]}` : '';
          ins.run(`2026-0${(i % 9) + 1}-0${(i % 9) + 1}T08:0${i % 6}:00.000Z`, `法院电子送达通知${i}${withNum}`);
        }
      });
      many();
    } finally {
      db.close();
    }
    const t1 = performance.now();
    const list = lv2({});
    const t2 = performance.now();
    const ev = cd.getCaseTimelineV2({ caseId: list.rows[0].id }, dbFile);
    const t3 = performance.now();
    const comms = cd.getCaseComms({ caseId: list.rows[0].id }, dbFile);
    const t4 = performance.now();
    console.log(
      `[perf] listV2(${list.rows.length}案)=${(t2 - t1).toFixed(0)}ms timelineV2(${
        Array.isArray(ev) ? ev.length : 0
      })=${(t3 - t2).toFixed(0)}ms comms=${(t4 - t3).toFixed(0)}ms`,
    );
    if (t4 - t1 > 2000) console.warn('[perf] ⚠ 冒烟合计超过 2s，需回报（任务书 §9）');
    expect(list.rows.length).toBe(30);
    expect(Array.isArray((comms as { sms: unknown }).sms)).toBe(true);
  });
});
