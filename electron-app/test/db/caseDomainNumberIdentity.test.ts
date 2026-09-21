/**
 * ④a `case:numberIdentity` 契约测试（任务书《开发任务书-通信组-M3.md》§4.2）。
 *
 * 覆盖（lookupNumberIdentity 逐条口径）：
 *  - 绑定→查得：partyName / side 首见 / 多案 caseNumbers 去重升序；
 *  - 未绑定的非服务号**不出现在 rows**（§4.1-5 装配口径：rows = 有绑定 ∪ 服务号）；
 *  - 服务号 isService=true 必出（addPartyContact 守卫使其永不带 binding）；
 *  - normalizePhoneNumber 失败（清洗后为空）的号码丢弃；trim + 归一层去重
 *    （'+86…' 与裸号收敛为同一行）；
 *  - 上限 501 → DomainError('号码数量超过上限')；500 正常；非数组 → DomainError；
 *  - **终态重定向**：合并撞双活绑 → revoke 终态行后，留行（party_id=被并主体）的
 *    生效绑仍按终态当事人/姓名/案件出现在 binding（与 getCaseComms 共用 resolveTerminalMap；
 *    side 作用域不同，见 caseDomain.ts 头注释 D-4 条目）；
 *  - 一号绑多主体 → 多条 binding（不合并）；
 *  - **④a 终裁 D-2**：binding 带解绑键 boundPartyId/contactId；双活行只出首见键对
 *    （pc.id 升序=先绑行），解绑首见行后另一活行仍在 → 卡面仍显绑定；
 *  - **④a 终裁 D-3**：row.rawNumbers 收录收敛到该归一号码的全部输入原始串（首见序）。
 *
 * 模式 = test/db/caseDomain.test.ts：vi.mock('electron') + 真 initDb + 临时库；
 * 零真实网络/设备。
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-numidentity-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

const dbFile = path.join(tmpDir, 'android_monitor.db');

// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const dbMod: { initDb: () => void } = await import('../../src/database.js');

const cd = await import('../../src/db/caseDomain');
import { upsertCaseFromCaseNumber } from '../../src/db/caseService';
import type { NumberIdentityRow } from '../../src/db/types';

type SqliteDb = InstanceType<typeof Database>;

function x(sql: string, ...params: unknown[]): void {
  const db: SqliteDb = new Database(dbFile);
  try {
    db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

function g<T>(sql: string, ...params: unknown[]): T | undefined {
  const db: SqliteDb = new Database(dbFile);
  try {
    return db.prepare(sql).get(...params) as T | undefined;
  } finally {
    db.close();
  }
}

/** 解包查得行；意外 DomainError 直接抛 */
function identity(numbers: string[]): NumberIdentityRow[] {
  const r = cd.lookupNumberIdentity({ numbers }, dbFile);
  if ('error' in r) throw new Error(`lookupNumberIdentity 意外报错：${r.error}`);
  return r.rows;
}

const WIPE_TABLES = [
  'party_membership',
  'party_contacts',
  'party',
  'contact',
  'case_number',
  'merge_log',
];

beforeAll(() => {
  dbMod.initDb();
});

afterEach(() => {
  const db: SqliteDb = new Database(dbFile);
  try {
    db.exec('BEGIN');
    for (const t of WIPE_TABLES) db.exec(`DELETE FROM ${t}`);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
});

const NUM_A = '（2026）云0111民初2841号';
const NUM_C = '（2025）京0105民初12345号';

/* ==================== 绑定 → 查得 ==================== */

describe('lookupNumberIdentity · 绑定查得', () => {
  it('partyName / side 首见（最早 membership）/ 多案 caseNumbers 去重升序', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const cb = upsertCaseFromCaseNumber(NUM_C, {}, dbFile);
    const p = cd.addCaseParty({ caseId: ca.id, side: 'plaintiff', newParty: { name: '张三' } }, dbFile);
    const partyId = (p as { partyId: number }).partyId;
    // 同一当事人进第二案（defendant）——side 应取首见（plaintiff，id 更早）
    expect('error' in cd.addCaseParty({ caseId: cb.id, side: 'defendant', partyId }, dbFile)).toBe(false);
    // 绑定用带分隔/国家码原始串：归一后按主形态键出
    const bind = cd.addPartyContact({ partyId, rawNumber: '+86 138-0000-0001' }, dbFile) as {
      contactId: number;
    };
    expect('error' in bind).toBe(false);

    const rows = identity(['13800000001']);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      number: '13800000001',
      // D-3：入参只有一个形态时 rawNumbers 即该原始串（trim 后、首见序）
      rawNumbers: ['13800000001'],
      isService: false,
      bindings: [
        {
          partyId,
          // D-2 解绑键：无合并场景 boundPartyId == 终态 partyId；contactId = 绑定行 contact_id
          boundPartyId: partyId,
          contactId: bind.contactId,
          partyName: '张三',
          side: 'plaintiff',
          // 默认字符串升序：（2025）京… < （2026）云…
          caseNumbers: [NUM_C, NUM_A],
        },
      ],
      // ⑩c-1 纯增量键：无法院绑定时为空数组（既有字段形态逐字不动）
      courtBindings: [],
    });
  });

  it('一号绑多主体 → 多条 binding（不合并）；行按入参首见序', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const p1 = cd.addCaseParty({ caseId: ca.id, side: 'plaintiff', newParty: { name: '甲律师' } }, dbFile);
    const p2 = cd.addCaseParty({ caseId: ca.id, side: 'defendant', newParty: { name: '乙公司' } }, dbFile);
    const id1 = (p1 as { partyId: number }).partyId;
    const id2 = (p2 as { partyId: number }).partyId;
    cd.addPartyContact({ partyId: id1, rawNumber: '13855556666' }, dbFile);
    cd.addPartyContact({ partyId: id2, rawNumber: '13855556666' }, dbFile);

    const rows = identity(['13855556666', '12368']);
    expect(rows).toHaveLength(2);
    expect(rows[0].number).toBe('13855556666');
    expect(rows[0].rawNumbers).toEqual(['13855556666']);
    expect(rows[0].bindings.map((b) => b.partyName).sort()).toEqual(['乙公司', '甲律师']);
    expect(rows[0].bindings).toHaveLength(2);
    expect(rows[0].bindings.every((b) => b.caseNumbers.length === 1 && b.caseNumbers[0] === NUM_A)).toBe(true);
    // 服务号行排在入参给它的位上（本例第二）；rawNumbers 同样收录服务号入参原串
    //（⑩c-1 纯增量键 courtBindings 一并钉整行形态）
    expect(rows[1]).toEqual({
      number: '12368',
      rawNumbers: ['12368'],
      isService: true,
      bindings: [],
      courtBindings: [],
    });
  });

  it('撤销绑定后回落到「不在 rows」；再绑恢复', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const p = cd.addCaseParty({ caseId: ca.id, side: 'plaintiff', newParty: { name: '张三' } }, dbFile);
    const partyId = (p as { partyId: number }).partyId;
    const bind = cd.addPartyContact({ partyId, rawNumber: '13877778888' }, dbFile) as { contactId: number };
    expect(identity(['13877778888'])).toHaveLength(1);
    // D-2.3：changed=实际失效行数（撤生效绑 = 1）
    expect(cd.revokePartyContact({ partyId, contactId: bind.contactId }, dbFile)).toEqual({ ok: true, changed: 1 });
    expect(identity(['13877778888'])).toEqual([]);
    // D-2.3：重复解绑零命中 = changed:0（不再静默 ok）
    expect(cd.revokePartyContact({ partyId, contactId: bind.contactId }, dbFile)).toEqual({ ok: true, changed: 0 });
    expect('error' in cd.addPartyContact({ partyId, rawNumber: '13877778888' }, dbFile)).toBe(false);
    expect(identity(['13877778888'])).toHaveLength(1);
  });
});

/* ==================== 未绑定 / 服务号 / 不可解析 / 去重 ==================== */

describe('lookupNumberIdentity · rows 装配口径', () => {
  it('未绑定的非服务号不出现在 rows；全未绑定回空数组', () => {
    upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    expect(identity(['13700000007', '13700000008'])).toEqual([]);
  });

  it('服务号（1068/1069/12368 段）isService=true 且 bindings 必空（守卫不可绑）', () => {
    const rows = identity(['12368', '1068123450000', '10699882']);
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.isService === true && r.bindings.length === 0)).toBe(true);
    expect(rows.map((r) => r.number)).toEqual(['12368', '1068123450000', '10699882']);
  });

  it('trim → 去重（原始串层 + 归一层）；归一失败（清洗后为空）丢弃', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const p = cd.addCaseParty({ caseId: ca.id, side: 'defendant', newParty: { name: '李四' } }, dbFile);
    cd.addPartyContact({ partyId: (p as { partyId: number }).partyId, rawNumber: '13800000001' }, dbFile);

    const rows = identity(['  未知  ', 'abc??', '', '+8613800000001', '138-0000-0001', '008613800000001']);
    // 不可解析（未知/纯字母/空串）出局；三个 +86/裸号/0086 形态归一收敛为一行
    expect(rows).toHaveLength(1);
    expect(rows[0].number).toBe('13800000001');
    // D-3：rawNumbers 收录**全部**收敛形态（非仅首见），按入参首见序、trim 后形态
    expect(rows[0].rawNumbers).toEqual(['+8613800000001', '138-0000-0001', '008613800000001']);
  });
});

/* ==================== 入参守卫 ==================== */

describe('lookupNumberIdentity · 入参守卫', () => {
  it('501 个去重后号码 → DomainError（不静默截断）；500 正常', () => {
    const many = Array.from({ length: 501 }, (_, i) => `139${String(i).padStart(8, '0')}`);
    expect(cd.lookupNumberIdentity({ numbers: many }, dbFile)).toEqual({ error: '号码数量超过上限' });
    // 含重复串的 501 原始项 → trim+原始去重后 500 → 放行
    expect(cd.lookupNumberIdentity({ numbers: [...many.slice(0, 500), '13900000000'] }, dbFile)).toEqual({ rows: [] });
    expect('rows' in cd.lookupNumberIdentity({ numbers: many.slice(0, 500) }, dbFile)).toBe(true);
  });

  it('numbers 非数组 → DomainError', () => {
    expect(cd.lookupNumberIdentity({} as { numbers: string[] }, dbFile)).toEqual({ error: 'numbers 必须为字符串数组' });
    expect(cd.lookupNumberIdentity({ numbers: '13800000001' as unknown as string[] }, dbFile)).toHaveProperty('error');
  });
});

/* ==================== 终态重定向（P1-2 同口径回归） ==================== */

describe('lookupNumberIdentity · 终态重定向', () => {
  it('合并撞双活绑：revoke 终态行后，留行生效绑仍按终态主体/姓名/案件出 binding', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    // to 先建（side 首见应为 plaintiff）；from 后建
    const to = cd.addCaseParty({ caseId: ca.id, side: 'plaintiff', newParty: { name: '乙终态' } }, dbFile);
    const from = cd.addCaseParty({ caseId: ca.id, side: 'defendant', newParty: { name: '甲留行' } }, dbFile);
    const toId = (to as { partyId: number }).partyId;
    const fromId = (from as { partyId: number }).partyId;
    expect('error' in cd.addPartyContact({ partyId: toId, rawNumber: '13911112222' }, dbFile)).toBe(false);
    const toBind = g<{ contact_id: number; valid_from: string }>(
      'SELECT contact_id, valid_from FROM party_contacts WHERE party_id = ? AND valid_to IS NULL',
      toId,
    )!;
    // 造「撞双活绑」：from 名下同 contact 同 valid_from 的直接插行（mergeParties 见 dup 即**不搬**）
    x(
      `INSERT INTO party_contacts (party_id, contact_id, valid_from, source, confidence)
       VALUES (?, ?, ?, 'manual', 1.0)`,
      fromId,
      toBind.contact_id,
      toBind.valid_from,
    );
    expect(cd.mergeParties({ fromId, toId }, dbFile)).toEqual({ ok: true });
    // 留行仍指 fromId（dup 未搬）
    expect(
      g<{ n: number }>(
        'SELECT COUNT(*) AS n FROM party_contacts WHERE party_id = ? AND valid_to IS NULL',
        fromId,
      )!.n,
    ).toBe(1);
    // 此刻双活行同指终态 → 一号一终态去重，只出**首见键对**（pc.id 升序 = addPartyContact
    // 先插的终态行；手插的留行虽也生效但不另出第二条 binding）。D-2 解绑键同钉：
    // boundPartyId = 首见行 party_id（此景恰为 toId），contactId = 其 contact_id。
    const dual = identity(['13911112222'])[0].bindings;
    expect(dual).toHaveLength(1);
    expect(dual[0]).toMatchObject({ boundPartyId: toId, contactId: toBind.contact_id });

    // revoke 掉终态行：只剩被并主体留行——不重定向就查不到/查错名。
    // D-2 留痕语义在此钉死：解绑首见行后另一活行仍在 → 卡面仍显绑定（rows 仍出该号），
    // 且此条 binding 的 boundPartyId=fromId ≠ partyId（终态）——解绑第二刀须用 fromId。
    expect(cd.revokePartyContact({ partyId: toId, contactId: toBind.contact_id }, dbFile)).toEqual({ ok: true, changed: 1 });
    const rows = identity(['13911112222']);
    expect(rows).toHaveLength(1);
    expect(rows[0].bindings).toEqual([
      {
        partyId: toId, // 终态重定向后（仅展示/路由）
        boundPartyId: fromId, // 绑定行真实 party_id（留行 ≠ 终态）
        contactId: toBind.contact_id, // 两活行同 contact（同号码）
        partyName: '乙终态',
        side: 'plaintiff', // 终态首见 membership
        caseNumbers: [NUM_A],
      },
    ]);
    // 用留行解绑键真正撤绑（changed=1）→ 回落「不在 rows」
    expect(cd.revokePartyContact({ partyId: fromId, contactId: toBind.contact_id }, dbFile)).toEqual({ ok: true, changed: 1 });
    expect(identity(['13911112222'])).toEqual([]);
  });

  it('留行 membership 的案件归入终态 caseNumbers（merged_into 一跳主体也算「该终态当事人 membership」）', () => {
    const ca = upsertCaseFromCaseNumber(NUM_A, {}, dbFile);
    const cb = upsertCaseFromCaseNumber(NUM_C, {}, dbFile);
    const to = cd.addCaseParty({ caseId: ca.id, side: 'plaintiff', newParty: { name: '终态' } }, dbFile);
    const toId = (to as { partyId: number }).partyId;
    const ghost = cd.addCaseParty({ caseId: cb.id, side: 'defendant', newParty: { name: '幽灵' } }, dbFile);
    const ghostId = (ghost as { partyId: number }).partyId;
    // 直接把幽灵并进终态（跨案无 membership 冲突 → membership 会搬；但绑号在 ghost 名下）
    cd.addPartyContact({ partyId: ghostId, rawNumber: '13600001111' }, dbFile);
    expect(cd.mergeParties({ fromId: ghostId, toId }, dbFile)).toEqual({ ok: true });
    // 绑行 party_id 已迁 toId；A/B 两案案号都应在终态 binding 下
    const [row] = identity(['13600001111']);
    expect(row.bindings[0]).toMatchObject({ partyId: toId, partyName: '终态' });
    expect(row.bindings[0].caseNumbers).toEqual([NUM_C, NUM_A].sort());
  });
});
