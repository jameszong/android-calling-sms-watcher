/**
 * D14-4B：法院电话 CRUD 服务契约测试（真实 SQLite 临时库，零网络/零设备/零 electron 主进程）。
 *
 * 建库模式沿用 test/db/caseDomainCourtNumbers.test.ts：vi.mock('electron') + 真 initDb
 * + better-sqlite3 直连临时库（不必手抄 DDL——court/court_numbers 及 D14-1 五扩展列
 * 由 applyDomainSchema 幂等落位，保证测试库=生产库形状）。
 *
 * 为什么不用 `:memory:`（规格书测试草案的写法）：openDb 是**短连接**形态（每次操作
 * 新开、用完即关），内存库随连接销毁 ⇒ 服务侧看不到夹具建的任何表。必须落临时文件。
 *
 * 覆盖：
 *  A. listCourtPhones：排序（verified DESC, confidence DESC, created_at DESC）/ 按 court_id 隔离 /
 *     非法 courtId 抛出（与「法院没有电话」可区分）；
 *  B. addCourtPhone：归一（+86/连字符/全角）+ 去重（UNIQUE(court_id, normalized_number) 同法院）、
 *     跨法院同号各自成行、默认值（confidence=1.0 / verified=0 / source_doc_id NULL）、
 *     created_at 为东八区 naive 串（D14-4 时间轴 toEpochMs 口径）、五种失败信封、
 *     court 行不存在时不落行（FK 被 OR IGNORE 吞掉，必须显式前置检查）；
 *  C. updateCourtPhone：只改传入字段（其余原样）/ verified 布尔与数字两形态 /
 *     未传字段不改 / 无更新字段信封 / 行不存在信封 / 号码列不可改；
 *  D. deleteCourtPhone：删除后 list 为空 / 重复删除信封 / 不影响他行；
 *  E. IPC 五层链静态对表（main.js 注册 ↔ preload 桥 ↔ types.d.ts 声明，缺一层即红）。
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3-multiple-ciphers';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-d144b-phones-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

const dbFile = path.join(tmpDir, 'android_monitor.db');

// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const dbMod: { initDb: () => void } = await import('../../src/database.js');

import {
  listCourtPhones,
  addCourtPhone,
  updateCourtPhone,
  deleteCourtPhone,
  type CourtPhoneWriteResult,
} from '../../src/db/courtPhoneService';
import { setTestDbPath } from '../../src/db/connection';
import { fromEpochMsCst } from '../../src/db/caseService';
import { normalizePhoneNumber } from '../../src/db/partyContact';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const readSrc = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');

type SqliteDb = InstanceType<typeof Database>;

function open(): SqliteDb {
  return new Database(dbFile);
}
function all<T>(sql: string, ...p: unknown[]): T[] {
  const db = open();
  try {
    return db.prepare(sql).all(...p) as T[];
  } finally {
    db.close();
  }
}
function run(sql: string, ...p: unknown[]): void {
  const db = open();
  try {
    db.prepare(sql).run(...p);
  } finally {
    db.close();
  }
}

/** 建法院（名称唯一计数器防撞 court.name UNIQUE；直接插表避开 caseDomain 依赖） */
let courtSeq = 0;
function mkCourt(): number {
  courtSeq += 1;
  const db = open();
  try {
    const info = db
      .prepare(`INSERT INTO court (name, created_source) VALUES (?, 'manual')`)
      .run(`D144B测试法院${courtSeq}`);
    return Number(info.lastInsertRowid);
  } finally {
    db.close();
  }
}

/** 解包成功信封；失败直接抛（测试失败点更可读） */
function ok(r: CourtPhoneWriteResult): number {
  if (!r.success) throw new Error(`应成功但失败：${r.error}`);
  if (r.id === undefined) throw new Error('add 成功信封缺 id');
  return r.id;
}
function fail(r: CourtPhoneWriteResult, ctx: string): string {
  if (r.success) throw new Error(`${ctx} 应失败但成功：${JSON.stringify(r)}`);
  return r.error ?? '';
}

beforeAll(() => {
  dbMod.initDb();
});

beforeEach(() => {
  setTestDbPath(dbFile);
  run('DELETE FROM court_numbers');
});

afterEach(() => {
  setTestDbPath(null);
});

describe('D14-4B · listCourtPhones', () => {
  it('排序 = verified DESC, confidence DESC, created_at DESC', () => {
    const courtId = mkCourt();
    // 逐条插入并人为指定 created_at/verified/confidence，隔离排序因子
    const seed = (n: number, verified: number, confidence: number, at: string): void => {
      run(
        `INSERT INTO court_numbers (court_id, normalized_number, created_at, verified, confidence)
         VALUES (?, ?, ?, ?, ?)`,
        courtId,
        n.toString(),
        at,
        verified,
        confidence,
      );
    };
    seed(1, 0, 0.7, '2026-01-01 00:00:00'); // 未核实、低置信、最旧
    seed(2, 1, 0.7, '2026-01-03 00:00:00'); // 已核实 ⇒ 第一
    seed(3, 0, 0.9, '2026-01-02 00:00:00'); // 未核实但高置信 ⇒ 第二

    expect(listCourtPhones(courtId).map((r) => r.normalized_number)).toEqual(['2', '3', '1']);
  });

  it('同 verified/confidence ⇒ created_at 新的在前', () => {
    const courtId = mkCourt();
    for (const [n, at] of [
      [1, '2026-01-01 00:00:00'],
      [2, '2026-01-05 00:00:00'],
    ] as Array<[number, string]>) {
      run(
        `INSERT INTO court_numbers (court_id, normalized_number, created_at, verified, confidence)
         VALUES (?, ?, ?, 0, 0.7)`,
        courtId,
        n.toString(),
        at,
      );
    }
    expect(listCourtPhones(courtId).map((r) => r.normalized_number)).toEqual(['2', '1']);
  });

  it('按 court_id 隔离：别院号码不出现', () => {
    const a = mkCourt();
    const b = mkCourt();
    ok(addCourtPhone({ courtId: a, phoneNumber: '010-11112222' }));
    ok(addCourtPhone({ courtId: b, phoneNumber: '010-33334444' }));
    expect(listCourtPhones(a).map((r) => r.normalized_number)).toEqual(['01011112222']);
    expect(listCourtPhones(b).map((r) => r.normalized_number)).toEqual(['01033334444']);
  });

  it('无电话 ⇒ 空数组（不是 null）', () => {
    expect(listCourtPhones(mkCourt())).toEqual([]);
  });

  it('非法 courtId ⇒ 抛出（而非静默空列表）', () => {
    for (const bad of [0, -1, 1.5, NaN, Number('x')]) {
      expect(() => listCourtPhones(bad)).toThrow('courtId 必须是正整数');
    }
  });

  it('返回行形状含 D14-1 五扩展列（前端表格直接消费）', () => {
    const courtId = mkCourt();
    const id = ok(
      addCourtPhone({ courtId, phoneNumber: '010-12345678', department: '立案庭', note: '备注' }),
    );
    const [row] = listCourtPhones(courtId);
    expect(row).toMatchObject({
      id,
      court_id: courtId,
      normalized_number: '01012345678',
      department: '立案庭',
      note: '备注',
      confidence: 1.0,
      verified: 0,
      source_doc_id: null,
    });
    expect(Object.keys(row).sort()).toEqual(
      [
        'confidence',
        'court_id',
        'created_at',
        'department',
        'id',
        'normalized_number',
        'note',
        'source_doc_id',
        'verified',
      ].sort(),
    );
  });
});

describe('D14-4B · addCourtPhone 归一与去重', () => {
  it.each([
    // 手机号：国家码剥离 + 前导 0 归一无歧义 ⇒ 四形态收敛
    ['+86 138 0013 8000', '13800138000'],
    ['008613800138000', '13800138000'],
    ['13800138000', '13800138000'],
    ['013800138000', '13800138000'],
    // 固话（区号 0 在场）：连字符/括号/空格三种写法收敛
    ['010-12345678', '01012345678'],
    ['(010) 1234 5678', '01012345678'],
    ['0871 6318 8888', '087163188888'],
    // 全角数字（无全角 + 前缀）⇒ 半角后同归
    ['０１０１２３４５６７８', '01012345678'],
  ])('归一：%s → %s（partyContact 单一出处）', (raw, want) => {
    const courtId = mkCourt();
    ok(addCourtPhone({ courtId, phoneNumber: raw }));
    const [row] = listCourtPhones(courtId);
    expect(row.normalized_number).toBe(normalizePhoneNumber(raw));
    expect(row.normalized_number).toBe(want);
  });

  /**
   * 特征化钉（**不是缺陷修复点**）：`+86` 固话形态与带区号 0 的写法**不收敛**。
   * 单一出处 normalizePhoneNumber 的既定口径（partyContact.ts 注释「+86 剥离后按裸号
   * 原样（无区号 0 信息，不臆造）」）：`+86 10-12345678` → `1012345678`，
   * 而 `010-12345678` → `01012345678`。二者是同一真实号码但串不同，故**同法院下会落两行**。
   * 这是 D14-1/D14-3 既有口径（D14-3 自动提取走同一函数），本卡不得另造第二套清洗
   * 把它合并——要合必须从单一出处改口令，属口径变更卡。
   * 规格书 §验收2 的 `+86 10-12345678` / `010-12345678` 去重断言据此不可成立，已上报。
   */
  it('特征化：+86 固话 vs 带 0 区号 ⇒ 同院两行（单一出处「不臆造」口径，本卡不改）', () => {
    const courtId = mkCourt();
    ok(addCourtPhone({ courtId, phoneNumber: '+86 10-12345678' }));
    ok(addCourtPhone({ courtId, phoneNumber: '010-12345678' }));
    expect(listCourtPhones(courtId).map((r) => r.normalized_number).sort()).toEqual([
      '01012345678',
      '1012345678',
    ]);
  });

  it('同法院不同原始形态 ⇒ 只落一行（UNIQUE 去重，第二次回「该号码已存在」）', () => {
    const courtId = mkCourt();
    ok(addCourtPhone({ courtId, phoneNumber: '+86 138 0013 8000' }));
    const dup = addCourtPhone({ courtId, phoneNumber: '138-0013-8000' });
    expect(fail(dup, '重复号码')).toBe('该号码已存在');
    expect(dup.id).toBeUndefined();
    expect(listCourtPhones(courtId)).toHaveLength(1);
  });

  it('跨法院同号 ⇒ 各自成行（UNIQUE 是 court_id + number 组合）', () => {
    const a = mkCourt();
    const b = mkCourt();
    ok(addCourtPhone({ courtId: a, phoneNumber: '010-12345678' }));
    ok(addCourtPhone({ courtId: b, phoneNumber: '010-12345678' }));
    expect(listCourtPhones(a)).toHaveLength(1);
    expect(listCourtPhones(b)).toHaveLength(1);
  });

  it('默认值：confidence=1.0（手动最高）/ verified=0（待核实）/ source_doc_id=NULL（无来源文书）', () => {
    const courtId = mkCourt();
    const id = ok(addCourtPhone({ courtId, phoneNumber: '010-99998888' }));
    const row = all<{ confidence: number; verified: number; source_doc_id: number | null }>(
      'SELECT confidence, verified, source_doc_id FROM court_numbers WHERE id = ?',
      id,
    )[0];
    expect(row).toEqual({ confidence: 1.0, verified: 0, source_doc_id: null });
  });

  it('显式参数原样落库（department/sourceDocId/confidence/note）', () => {
    const courtId = mkCourt();
    const id = ok(
      addCourtPhone({
        courtId,
        phoneNumber: '0871-63188888',
        department: '执行局',
        sourceDocId: 42,
        confidence: 0.9,
        note: 'OCR 命中',
      }),
    );
    expect(
      all(
        `SELECT department, source_doc_id, confidence, note FROM court_numbers WHERE id = ?`,
        id,
      )[0],
    ).toEqual({ department: '执行局', source_doc_id: 42, confidence: 0.9, note: 'OCR 命中' });
  });

  it('created_at 为东八区 naive 串（时间轴 toEpochMs 口径；非 UTC datetime(\'now\')）', () => {
    const courtId = mkCourt();
    const before = Date.now();
    const id = ok(addCourtPhone({ courtId, phoneNumber: '010-77776666' }));
    const after = Date.now();
    const { created_at } = all<{ created_at: string }>(
      'SELECT created_at FROM court_numbers WHERE id = ?',
      id,
    )[0];
    // 形态：YYYY-MM-DD HH:mm:ss（无 T/Z），与 caseService.fromEpochMsCst 逐字同形
    expect(created_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    // 值落在本次调用前后 2 秒的东八区窗口内（容差吸收秒级截断）
    const lo = fromEpochMsCst(before - 1000);
    const hi = fromEpochMsCst(after + 1000);
    expect(created_at >= lo && created_at <= hi).toBe(true);
  });

  it('序号列 id 单调递增且成功信封带 id', () => {
    const courtId = mkCourt();
    const a = ok(addCourtPhone({ courtId, phoneNumber: '010-11110000' }));
    const b = ok(addCourtPhone({ courtId, phoneNumber: '010-22220000' }));
    expect(b).toBeGreaterThan(a);
  });
});

describe('D14-4B · addCourtPhone 失败信封（不抛）', () => {
  /** [用例名, 入参工厂（courtId 由用例控制）, 期望 error] */
  const CASES: Array<[string, (courtId: number) => unknown, string]> = [
    ['courtId 缺失', () => ({ phoneNumber: '010-12345678' }), 'courtId 必须是正整数'],
    ['courtId=0', (c) => ({ courtId: 0, phoneNumber: '010-12345678' }), 'courtId 必须是正整数'],
    ['courtId=-1', () => ({ courtId: -1, phoneNumber: '010-12345678' }), 'courtId 必须是正整数'],
    ['courtId 非整数', () => ({ courtId: 1.5, phoneNumber: '010-12345678' }), 'courtId 必须是正整数'],
    ['phoneNumber 缺失', (c) => ({ courtId: c }), 'phoneNumber 不能为空'],
    ['phoneNumber 空串', (c) => ({ courtId: c, phoneNumber: '' }), 'phoneNumber 不能为空'],
    ['phoneNumber 全空白', (c) => ({ courtId: c, phoneNumber: '   ' }), 'phoneNumber 不能为空'],
    ['phoneNumber 非字符串', (c) => ({ courtId: c, phoneNumber: 12345678 }), 'phoneNumber 不能为空'],
    ['phoneNumber 无有效数字', (c) => ({ courtId: c, phoneNumber: '未知' }), '电话号码格式无效'],
  ];

  it.each(CASES)('%s ⇒ %s', (_name, build, wantErr) => {
    const r = addCourtPhone(build(mkCourt()) as never);
    expect(fail(r, _name)).toBe(wantErr);
  });

  it('undefined 入参 ⇒ 信封而非 TypeError', () => {
    expect(fail(addCourtPhone(undefined), 'undefined 入参')).toBe('courtId 必须是正整数');
  });

  it('法院不存在 ⇒ 信封且零写入（FK 违规被 OR IGNORE 吞，靠前置检查兜）', () => {
    const ghost = 999999;
    expect(fail(addCourtPhone({ courtId: ghost, phoneNumber: '010-12345678' }), '法院不存在')).toBe(
      '法院不存在',
    );
    expect(all('SELECT id FROM court_numbers')).toHaveLength(0);
  });

  it('失败信封无 id 键（前端据 id 判成功不会误判）', () => {
    const r = addCourtPhone({ courtId: 0, phoneNumber: '010-12345678' });
    expect('id' in r).toBe(false);
  });
});

describe('D14-4B · updateCourtPhone 只改指定字段', () => {
  it('verified=true 只改 verified，其余字段原样', () => {
    const courtId = mkCourt();
    const id = ok(
      addCourtPhone({ courtId, phoneNumber: '010-12345678', department: '立案庭', note: '旧备注' }),
    );
    expect(updateCourtPhone(id, { verified: true })).toEqual({ success: true });

    const [row] = listCourtPhones(courtId);
    expect(row.verified).toBe(1);
    expect(row.department).toBe('立案庭');
    expect(row.note).toBe('旧备注');
    expect(row.normalized_number).toBe('01012345678');
    expect(row.confidence).toBe(1.0);
  });

  it('多字段同改一次生效', () => {
    const courtId = mkCourt();
    const id = ok(addCourtPhone({ courtId, phoneNumber: '010-12345678' }));
    expect(
      updateCourtPhone(id, { department: '财务室', confidence: 0.5, note: 'OCR 待核', verified: 1 }),
    ).toEqual({ success: true });
    expect(listCourtPhones(courtId)[0]).toMatchObject({
      department: '财务室',
      confidence: 0.5,
      note: 'OCR 待核',
      verified: 1,
    });
  });

  it.each([
    [true, 1],
    [false, 0],
    [1, 1],
    [0, 0],
  ])('verified=%s 归一为 %s', (input, want) => {
    const courtId = mkCourt();
    const id = ok(addCourtPhone({ courtId, phoneNumber: '010-12345678' }));
    updateCourtPhone(id, { verified: input });
    expect(listCourtPhones(courtId)[0].verified).toBe(want);
  });

  it('字段置 null 会真写 NULL（不是「忽略」）', () => {
    const courtId = mkCourt();
    const id = ok(addCourtPhone({ courtId, phoneNumber: '010-12345678', department: '立案庭' }));
    updateCourtPhone(id, { department: null });
    expect(listCourtPhones(courtId)[0].department).toBeNull();
  });

  it('未传字段不改：只传 note ⇒ department/confidence/verified 全不变', () => {
    const courtId = mkCourt();
    const id = ok(
      addCourtPhone({ courtId, phoneNumber: '010-12345678', department: '审判庭', confidence: 0.7 }),
    );
    updateCourtPhone(id, { verified: 1 });
    updateCourtPhone(id, { note: '仅备注' });
    expect(listCourtPhones(courtId)[0]).toMatchObject({
      department: '审判庭',
      confidence: 0.7,
      verified: 1,
      note: '仅备注',
    });
  });

  it('号码列不可改：even 传入 normalized_number/court_id 也被忽略', () => {
    const courtId = mkCourt();
    const other = mkCourt();
    const id = ok(addCourtPhone({ courtId, phoneNumber: '010-12345678' }));
    updateCourtPhone(id, {
      normalized_number: '010-99999999',
      court_id: other,
    } as never);
    expect(listCourtPhones(courtId)[0].normalized_number).toBe('01012345678');
    expect(listCourtPhones(other)).toHaveLength(0);
  });

  it('无更新字段 / 空对象 / undefined ⇒ 信封', () => {
    const courtId = mkCourt();
    const id = ok(addCourtPhone({ courtId, phoneNumber: '010-12345678' }));
    expect(fail(updateCourtPhone(id, {}), '空对象')).toBe('无更新字段');
    expect(fail(updateCourtPhone(id, undefined), 'undefined')).toBe('无更新字段');
  });

  it('行不存在 ⇒ 信封「电话不存在」', () => {
    expect(fail(updateCourtPhone(999999, { verified: 1 }), '行不存在')).toBe('电话不存在');
  });

  it('非法 phoneId ⇒ 信封', () => {
    for (const bad of [0, -1, 1.5, NaN]) {
      expect(fail(updateCourtPhone(bad, { verified: 1 }), `phoneId=${bad}`)).toBe(
        'phoneId 必须是正整数',
      );
    }
  });

  it('同值 UPDATE 不算「不存在」（SQLite changes=匹配行数）', () => {
    const courtId = mkCourt();
    const id = ok(addCourtPhone({ courtId, phoneNumber: '010-12345678' }));
    updateCourtPhone(id, { verified: 1 });
    expect(updateCourtPhone(id, { verified: 1 })).toEqual({ success: true });
  });
});

describe('D14-4B · deleteCourtPhone', () => {
  it('删除后 list 为空', () => {
    const courtId = mkCourt();
    const id = ok(addCourtPhone({ courtId, phoneNumber: '010-12345678' }));
    expect(deleteCourtPhone(id)).toEqual({ success: true });
    expect(listCourtPhones(courtId)).toEqual([]);
  });

  it('重复删除 ⇒ 信封「电话不存在」', () => {
    const courtId = mkCourt();
    const id = ok(addCourtPhone({ courtId, phoneNumber: '010-12345678' }));
    deleteCourtPhone(id);
    expect(fail(deleteCourtPhone(id), '重复删除')).toBe('电话不存在');
  });

  it('只删目标行，同法院他行不受影响', () => {
    const courtId = mkCourt();
    const a = ok(addCourtPhone({ courtId, phoneNumber: '010-11112222' }));
    ok(addCourtPhone({ courtId, phoneNumber: '010-33334444' }));
    deleteCourtPhone(a);
    expect(listCourtPhones(courtId).map((r) => r.normalized_number)).toEqual(['01033334444']);
  });

  it('非法 phoneId ⇒ 信封', () => {
    for (const bad of [0, -1, 1.5, NaN]) {
      expect(fail(deleteCourtPhone(bad), `phoneId=${bad}`)).toBe('phoneId 必须是正整数');
    }
  });

  it('删后同号可重新添加（去重不被删除残留影响）', () => {
    const courtId = mkCourt();
    const id = ok(addCourtPhone({ courtId, phoneNumber: '010-12345678' }));
    deleteCourtPhone(id);
    expect(() => ok(addCourtPhone({ courtId, phoneNumber: '010-12345678' }))).not.toThrow();
  });

  // D15-1 评审 P1-1：该列无 FK（DDL 顺序约束），孤儿引用只能由本函数清理。
  it('删号时关联录音行的 court_phone_id 置 NULL，录音行本身保留', () => {
    const courtId = mkCourt();
    const id = ok(addCourtPhone({ courtId, phoneNumber: '010-99990000' }));
    run(
      `INSERT INTO call_recordings (device_serial, number, call_start_ms, status, court_phone_id, court_match_confidence, court_match_reason)
       VALUES ('S1', '01099990000', 1772000000000, 'finalized', ?, 0.9, '单案件自动关联')`,
      id,
    );
    const recId = all<{ id: number }>(
      'SELECT id FROM call_recordings WHERE court_phone_id = ?',
      id,
    )[0].id;

    expect(deleteCourtPhone(id)).toEqual({ success: true });

    const rows = all<{
      id: number;
      court_phone_id: number | null;
      court_match_confidence: number | null;
      court_match_reason: string | null;
    }>('SELECT id, court_phone_id, court_match_confidence, court_match_reason FROM call_recordings WHERE id = ?', recId);
    // 录音是证据：行必须还在，只解除关联；理由/置信度是关联的快照，一并留在原行
    expect(rows).toHaveLength(1);
    expect(rows[0].court_phone_id).toBeNull();
    expect(rows[0].court_match_reason).toBe('单案件自动关联');

    // 不留脏数据影响后续用例
    run('DELETE FROM call_recordings WHERE id = ?', recId);
  });

  // 失败路径必须整体回滚：本用例让 UPDATE **真命中一行**（孤儿行指向不存在的号），
  // 若事务在 `changes === 0` 时正常返回，解引用会随事务提交把该行洗成 NULL。
  it('删不存在的号 ⇒ 信封，且解引用 UPDATE 整体回滚（不留部分写入）', () => {
    const courtId = mkCourt();
    ok(addCourtPhone({ courtId, phoneNumber: '010-88880000' }));
    // ghostId 不与自增序列撞车：MAX(id)+1000（硬编码大数在用例增多后会失效）
    const ghostId =
      all<{ m: number | null }>('SELECT MAX(id) AS m FROM court_numbers')[0].m! + 1000;
    // 脏数据/历史残留形态：录音行指向一个 court_numbers 里已不存在的 id
    run(
      `INSERT INTO call_recordings (device_serial, call_start_ms, status, court_phone_id)
       VALUES ('S1', 1772000000000, 'finalized', ?)`,
      ghostId,
    );
    const recId = all<{ id: number }>(
      'SELECT id FROM call_recordings WHERE court_phone_id = ?',
      ghostId,
    )[0].id;

    expect(fail(deleteCourtPhone(ghostId), '不存在的号')).toBe('电话不存在');
    expect(
      all<{ court_phone_id: number | null }>('SELECT court_phone_id FROM call_recordings WHERE id = ?', recId)[0]
        .court_phone_id,
    ).toBe(ghostId);

    run('DELETE FROM call_recordings WHERE id = ?', recId);
  });
});

describe('D14-4B · IPC 五层链对表（缺一层即静默失效）', () => {
  const MAIN = readSrc('src/main.js');
  const PRELOAD = readSrc('src/preload.js');
  const TYPES = readSrc('src/types.d.ts');

  const CHANNELS = [
    ['court:listPhones', 'listCourtPhones', 'courtListPhones'],
    ['court:addPhone', 'addCourtPhone', 'courtAddPhone'],
    ['court:updatePhone', 'updateCourtPhone', 'courtUpdatePhone'],
    ['court:deletePhone', 'deleteCourtPhone', 'courtDeletePhone'],
  ] as const;

  it.each(CHANNELS)('%s：main.js 注册 + 动态 import 对应 service 函数', (channel, fn) => {
    const idx = MAIN.indexOf(`ipcMain.handle('${channel}'`);
    expect(idx, `main.js 缺 ${channel}`).toBeGreaterThan(-1);
    const body = MAIN.slice(idx, MAIN.indexOf('\n});', idx));
    expect(body).toContain(`await import('./db/courtPhoneService')`);
    expect(body).toContain(fn);
  });

  it.each(CHANNELS)('%s：preload 桥同通道串', (channel, _fn, bridge) => {
    expect(PRELOAD).toMatch(
      new RegExp(`${bridge}:\\s*\\([^)]*\\)\\s*=>\\s*ipcRenderer\\.invoke\\('${channel}'`),
    );
  });

  it.each(CHANNELS)('%s：types.d.ts 声明同名桥', (_channel, _fn, bridge) => {
    expect(TYPES).toMatch(new RegExp(`${bridge}:\\s*\\(`));
  });

  it('list 无信封、增改删回 CourtPhoneWriteResult（类型出口与其他三通道区分）', () => {
    expect(TYPES).toMatch(/courtListPhones:\s*\(courtId:\s*number\)\s*=>\s*Promise<CourtNumberRow\[\]>/);
    for (const bridge of ['courtAddPhone', 'courtUpdatePhone', 'courtDeletePhone']) {
      const idx = TYPES.indexOf(`${bridge}:`);
      expect(idx).toBeGreaterThan(-1);
      expect(TYPES.slice(idx, idx + 600)).toContain('CourtPhoneWriteResult');
    }
  });

  it('注册点薄转发：handler 体内零 SQL / 零 normalize 调用', () => {
    for (const [channel] of CHANNELS) {
      const idx = MAIN.indexOf(`ipcMain.handle('${channel}'`);
      const body = MAIN.slice(idx, MAIN.indexOf('\n});', idx));
      expect(body).not.toMatch(/court_numbers|normalizePhoneNumber|\.prepare\(/);
    }
  });

  it('service 的 SQL 不出现在 main/preload（单一出处）', () => {
    expect(MAIN).not.toContain('court_numbers');
    expect(PRELOAD).not.toContain('court_numbers');
  });
});
