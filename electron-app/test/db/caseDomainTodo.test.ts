/**
 * M4 工作台待办面测试（五切片②a，任务书 §5.6；todo/link 读写在 caseDomain.ts，见 §5.1 校准）。
 *
 * 模式 = caseDomain.test.ts：vi.mock('electron') + 真 initDb + better-sqlite3 直连临时库。
 * 覆盖（todoRules 纯函数面已单测，这里只测服务接线与语义）：
 *  ① todo:list 行形状 / derived+manual 合并 / 排序；
 *  ② 覆盖语义：dismiss 藏、defer 未到期藏、到期重现、setStatus open 清覆盖、
 *    非存活键拒写（孤儿覆盖防线）；
 *  ③ 窗口：默认 7 天 / windowDays=0 全量 / 窗外遗留建议 subjectTitle 回退；
 *  ④ manual CRUD 边界：仅 manual 可改删；派生行拒删（D6）；manual deferred 拒、done 隐；
 *  ⑤ 建议幂等（抑制窗口 = open+dismissed 均不重产；accepted 允许再命中）与 link:accept 单事务：
 *    全链＝文书归案(0候选自动建档) → court_pending → 法院建议 override 采纳
 *    （case_number.court_id + case_court 移转 + 缓存同步，courtSet 同一实现）；
 *    负例＝需先建档 / 多候选需指定 / 他案持有冲突 / 已处理二次采纳；效果原子性
 *    （错误路径零写入）；
 *  ⑥ documents:suggestions 子集（形状与 todo:list.suggestions 同一装配、完全同形）；
 *  ⑦ §9 性能冒烟（计时打印，超 2s 须回报，不做硬断言）；
 *  ⑧ fee_payment_due 快照装配（doc_type/fee_* 列 + LEFT JOIN sms 兜底 due_at）；
 *  ⑨ doc_download_failed 快照装配（2026-10-12 12368 dxqm 卡：court_documents.status 列
 *     + 到达窗豁免，与 fee_notice 同口径）。
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-casedomain-m4-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

const dbFile = path.join(tmpDir, 'android_monitor.db');

// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const dbMod: { initDb: () => void } = await import('../../src/database.js');

const cd = await import('../../src/db/caseDomain');
import { upsertCaseFromCaseNumber, toEpochMs, fromEpochMsCst } from '../../src/db/caseService';
import type { DomainError, SuggestionRow, TodoRow, WorkbenchTodoListResult } from '../../src/db/caseDomain';

type SqliteDb = InstanceType<typeof Database>;
type Errish<T> = T | DomainError;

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
function insert(sql: string, ...p: unknown[]): number {
  const db = open();
  try {
    return Number(db.prepare(sql).run(...p).lastInsertRowid);
  } finally {
    db.close();
  }
}

/** 期望成功并解包；返回错误则直接失败（错误消息进断言栈） */
function ok<T>(r: Errish<T>, ctx = ''): T {
  if (r && typeof r === 'object' && 'error' in r) throw new Error(`${ctx}意外错误：${(r as DomainError).error}`);
  return r as T;
}
/** 期望报错并返回错误串 */
function errMsg(r: Errish<unknown>, ctx = ''): string {
  if (!r || typeof r !== 'object' || !('error' in r)) throw new Error(`${ctx}应报错但成功：${JSON.stringify(r)}`);
  return (r as DomainError).error;
}

const DAY = 86_400_000;
const recentIso = (hoursAgo = 1) => new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
const oldIso = (daysAgo = 30) => new Date(Date.now() - daysAgo * DAY).toISOString();

function addDoc(name: string, over: { case_number?: string | null; download_time?: string | null; case_id?: number | null } = {}): number {
  return insert(
    `INSERT INTO court_documents (document_name, case_number, case_id, download_time) VALUES (?, ?, ?, ?)`,
    name,
    over.case_number ?? null,
    over.case_id ?? null,
    over.download_time ?? recentIso(),
  );
}

function list(windowDays?: number | null): WorkbenchTodoListResult {
  return ok(cd.listWorkbenchTodos({ windowDays }, dbFile), 'todo:list');
}
const byKey = (rows: TodoRow[], key: string) => rows.find((t) => t.todoKey === key);

const WIPE = [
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

/* ==================== ① todo:list 形状与合并 ==================== */

describe('todo:list 形状', () => {
  it('derived 行全字段 + manual 行 caseTitle/numberBrief 装配 + 排序（due 前置）', () => {
    const docId = addDoc('未归案.pdf', { case_number: '未识别案号' });
    const ca = upsertCaseFromCaseNumber('（2026）青8888民初9号', { title: '甲案' }, dbFile);
    const mKey = ok(cd.manualAddTodo({ title: '给法庭打电话', caseId: ca.id, dueAt: '2099-01-01 09:00:00' }, dbFile), 'manualAdd').todoKey;

    const r = list();
    const d = byKey(r.todos, `doc_unlinked:${docId}`);
    expect(d).toBeDefined();
    expect(d).toMatchObject({ kind: 'doc_unlinked', source: 'derived', status: 'open', caseId: null, refKind: 'document', refId: docId });
    expect(Object.keys(d!).sort()).toEqual(
      [
        'caseId', 'caseTitle', 'createdAt', 'detail', 'dueAt', 'kind', 'numberBrief',
        'refId', 'refKind', 'source', 'status', 'title', 'todoKey',
      ].sort(),
    );
    const m = byKey(r.todos, mKey);
    expect(m).toMatchObject({ source: 'manual', status: 'open', caseTitle: '甲案', refKind: null });
    expect(m!.dueAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/); // 东八区归一存储
    expect(r.todos[0].todoKey, 'due_at 非空在前（§4.2 排序）').toBe(mKey);
  });

  it('录音行/传票检测走真实路径（call_recordings + isSubpoenaFile）', () => {
    const recId = insert(
      `INSERT INTO call_recordings (device_serial, call_start_ms, status, number) VALUES ('S1', ?, 'finalized', '13500001111')`,
      Date.now(),
    );
    const ca = upsertCaseFromCaseNumber('（2026）青8888民初10号', {}, dbFile);
    const numId = g<{ id: number }>('SELECT id FROM case_number WHERE case_id = ?', ca.id)!.id;
    const subpoenaId = insert(
      `INSERT INTO court_documents (document_name, case_number, case_id, case_number_id, download_time)
       VALUES ('传票（甲案）.pdf', ?, ?, ?, ?)`,
      '（2026）青8888民初10号', ca.id, numId, recentIso(),
    );
    const r = list();
    expect(byKey(r.todos, `rec_pending:${recId}`), 'rec_pending 服务装配').toBeDefined();
    expect(byKey(r.todos, `summons:${subpoenaId}`), '已归案传票无开庭 → summons_unscheduled').toBeDefined();
  });
});

/* ==================== ② 覆盖语义（D6） ==================== */

describe('setStatus 覆盖语义', () => {
  it('dismiss 隐藏 → open 清覆盖重现', () => {
    const docId = addDoc('x.pdf');
    const key = `doc_unlinked:${docId}`;
    ok(cd.setTodoStatus({ todoKey: key, status: 'dismissed' }, dbFile));
    expect(byKey(list().todos, key)).toBeUndefined();
    expect(g<{ source: string; status: string }>('SELECT source, status FROM todo WHERE todo_key = ?', key)).toEqual({
      source: 'derived',
      status: 'dismissed',
    });
    ok(cd.setTodoStatus({ todoKey: key, status: 'open' }, dbFile));
    expect(byKey(list().todos, key)).toBeDefined();
    expect(g('SELECT 1 AS x FROM todo WHERE todo_key = ?', key), 'open=删行（派生不存状态）').toBeUndefined();
  });

  it('defer 未到期隐藏、到期重现（覆盖行状态不变，展示口径 open）', () => {
    const docId = addDoc('y.pdf');
    const key = `doc_unlinked:${docId}`;
    ok(cd.setTodoStatus({ todoKey: key, status: 'deferred', days: 1 }, dbFile));
    expect(byKey(list().todos, key)).toBeUndefined();
    const cover = g<{ due_at: string }>('SELECT due_at FROM todo WHERE todo_key = ?', key)!;
    expect(cover.due_at, 'deferred 落 due_at（§4.2）').toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    x('UPDATE todo SET due_at = ? WHERE todo_key = ?', '2000-01-01 00:00:00', key);
    const t = byKey(list().todos, key);
    expect(t, '到期重现').toBeDefined();
    expect(t!.status).toBe('open');
  });

  it('源对象已处理 → 拒写覆盖（防孤儿行）', () => {
    const msg = errMsg(cd.setTodoStatus({ todoKey: 'doc_unlinked:999999', status: 'dismissed' }, dbFile));
    expect(msg).toContain('已不存在');
    expect(g('SELECT 1 AS x FROM todo WHERE todo_key = ?', 'doc_unlinked:999999')).toBeUndefined();
  });

  it('派生行 status=done 拒（D6）', () => {
    const docId = addDoc('z.pdf');
    expect(errMsg(cd.setTodoStatus({ todoKey: `doc_unlinked:${docId}`, status: 'done' }, dbFile))).toContain('只能忽略或延后');
  });
});

/* ==================== ③ 窗口 ==================== */

describe('windowDays（§4.2 + ②b 全部档）', () => {
  it('30 天前的未归案文书默认窗内不可见、windowDays=0 可见；NULL 时间按窗内', () => {
    const oldId = addDoc('old.pdf', { download_time: oldIso(30) });
    const nullId = insert(
      `INSERT INTO court_documents (document_name, case_number, case_id, download_time) VALUES ('nul.pdf', NULL, NULL, NULL)`,
    );
    expect(byKey(list().todos, `doc_unlinked:${oldId}`)).toBeUndefined();
    expect(byKey(list().todos, `doc_unlinked:${nullId}`), '时间为空不静默藏（实现选择，见回报）').toBeDefined();
    expect(byKey(list(0).todos, `doc_unlinked:${oldId}`)).toBeDefined();
  });

  it('窗外遗留 open 建议保留，subjectTitle 回退 `文书#id`', () => {
    const docId = addDoc('sug.pdf', { case_number: '（2026）青7777民初5号' });
    expect(list().suggestions.some((s) => s.subjectKind === 'court_document' && s.subjectId === docId)).toBe(true);
    x('UPDATE court_documents SET download_time = ? WHERE id = ?', oldIso(40), docId);
    const after = list().suggestions.find((s) => s.subjectKind === 'court_document' && s.subjectId === docId)!;
    expect(after, 'open 建议不因窗消失（状态类由用户决）').toBeDefined();
    expect(after.subjectTitle).toBe(`文书#${docId}`);
  });
});

/* ==================== ④ manual CRUD 边界 ==================== */

describe('manual CRUD', () => {
  it('入参校验：空标题 / dueAt 不可解析 / 案件不存在', () => {
    expect(errMsg(cd.manualAddTodo({ title: '  ' }, dbFile))).toContain('标题');
    expect(errMsg(cd.manualAddTodo({ title: 't', dueAt: '不是时间' }, dbFile))).toContain('dueAt');
    expect(errMsg(cd.manualAddTodo({ title: 't', caseId: 987654 }, dbFile))).toContain('案件不存在');
  });

  it('update：patch 增量、显式 null 清空、派生键拒改', () => {
    const key = ok(cd.manualAddTodo({ title: 'a', note: 'n', dueAt: '2026-12-01 10:00:00' }, dbFile)).todoKey;
    ok(cd.manualUpdateTodo({ todoKey: key, patch: { title: 'b', dueAt: null } }, dbFile));
    const row = g<{ title: string; due_at: string | null; detail: string | null }>(
      'SELECT title, due_at, detail FROM todo WHERE todo_key = ?', key,
    )!;
    expect(row).toEqual({ title: 'b', due_at: null, detail: 'n' });
    // 派生键在表内只以覆盖行存在：无覆盖 → 不存在；有覆盖（source='derived'）→ 拒改
    const docId = addDoc('u.pdf');
    expect(errMsg(cd.manualUpdateTodo({ todoKey: `doc_unlinked:${docId}`, patch: { title: 'x' } }, dbFile))).toContain('不存在');
    ok(cd.setTodoStatus({ todoKey: `doc_unlinked:${docId}`, status: 'dismissed' }, dbFile));
    expect(errMsg(cd.manualUpdateTodo({ todoKey: `doc_unlinked:${docId}`, patch: { title: 'x' } }, dbFile))).toContain('仅手动待办');
    expect(errMsg(cd.manualUpdateTodo({ todoKey: 'manual:987654', patch: { title: 'x' } }, dbFile))).toContain('不存在');
  });

  it('delete：manual 物理删；派生拒删（D6，覆盖行与不存在两路都拒）', () => {
    const docId = addDoc('del.pdf');
    const key = ok(cd.manualAddTodo({ title: 'm' }, dbFile)).todoKey;
    ok(cd.manualDeleteTodo({ todoKey: key }, dbFile));
    expect(g('SELECT 1 AS x FROM todo WHERE todo_key = ?', key)).toBeUndefined();
    expect(errMsg(cd.manualDeleteTodo({ todoKey: `doc_unlinked:${docId}` }, dbFile))).toContain('已不存在');
    ok(cd.setTodoStatus({ todoKey: `doc_unlinked:${docId}`, status: 'deferred' }, dbFile));
    expect(errMsg(cd.manualDeleteTodo({ todoKey: `doc_unlinked:${docId}` }, dbFile))).toContain('不可删除');
  });

  it('manual 状态机：done 隐藏、open 恢复、deferred 拒', () => {
    const key = ok(cd.manualAddTodo({ title: 'm2' }, dbFile)).todoKey;
    ok(cd.setTodoStatus({ todoKey: key, status: 'done' }, dbFile));
    expect(byKey(list().todos, key), 'done 不再进流（§4.1 只列 open）').toBeUndefined();
    ok(cd.setTodoStatus({ todoKey: key, status: 'open' }, dbFile));
    expect(byKey(list().todos, key)).toBeDefined();
    expect(errMsg(cd.setTodoStatus({ todoKey: key, status: 'deferred' }, dbFile))).toContain('不支持延后');
  });
});

/* ==================== ⑤ 建议幂等 + 采纳事务 ==================== */

describe('link_suggestion 生命周期', () => {
  it('全链：0候选建议→采纳自动建档归案→court_pending→法院建议 override 采纳（单事务效果写）', () => {
    const NUM = '（2026）青9999民初7号';
    const docId = addDoc('chain.pdf', { case_number: NUM });

    // 产建议 + 幂等（两轮 list 不重复行）
    const s1 = list().suggestions.find((s) => s.subjectKind === 'court_document' && s.subjectId === docId)!;
    expect(s1, '0 候选 → 建档式建议').toBeDefined();
    expect(s1.suggestedCaseId).toBeNull();
    expect(s1.candidates).toEqual([]);
    expect(q<{ n: number }>('SELECT COUNT(*) AS n FROM link_suggestion WHERE status = ?', 'open')[0].n).toBe(1);
    ok(list(), 'list 二次');
    expect(q<{ n: number }>('SELECT COUNT(*) AS n FROM link_suggestion WHERE status = ?', 'open')[0].n).toBe(1);

    // 采纳：唯一建档 + 双列写 + 状态机（decided_* 必写）
    const acc = ok(cd.acceptSuggestion({ suggestionId: s1.id }, dbFile), 'accept(doc)');
    expect(acc.ok).toBe(true);
    const caseId = acc.effectCaseId;
    expect(caseId).toBeTypeOf('number');
    const doc = g<{ case_id: number; case_number_id: number }>('SELECT case_id, case_number_id FROM court_documents WHERE id = ?', docId)!;
    expect(doc.case_id, '效果写：case_id').toBe(caseId);
    expect(doc.case_number_id, '效果写：case_number_id 双列').toBeTypeOf('number');
    const srow = g<{ status: string; decided_by: string | null; decided_at: string | null }>(
      'SELECT status, decided_by, decided_at FROM link_suggestion WHERE id = ?', s1.id,
    )!;
    expect(srow.status).toBe('accepted');
    expect(srow.decided_by).toBe('user');
    expect(srow.decided_at, 'decided_at 必写（§3.4）').toBeTruthy();
    expect(errMsg(cd.acceptSuggestion({ suggestionId: s1.id }, dbFile))).toContain('已处理');
    // 归案后 doc_unlinked 消失；checklist_missing 出现（新案 0 项）
    const r = list();
    expect(byKey(r.todos, `doc_unlinked:${docId}`)).toBeUndefined();
    expect(byKey(r.todos, 'checklist:' + caseId), '新档主案号下清单缺 10 项').toBeDefined();

    // court_pending + 族2 建议（代字青9999 不在主数据 → suggestedCourtId null）
    const numId = g<{ id: number }>('SELECT id FROM case_number WHERE case_id = ?', caseId)!.id;
    expect(byKey(r.todos, `court_pending:${numId}`)).toBeDefined();
    const s2 = r.suggestions.find((s) => s.subjectKind === 'case_number' && s.subjectId === numId)!;
    expect(s2.suggestedCourtId).toBeNull();
    expect(errMsg(cd.acceptSuggestion({ suggestionId: s2.id }, dbFile))).toContain('courtId');

    // 建法院后旧 open 行仍 null（幂等不重复产）→ overrides.courtId 采纳
    const courtId = (ok(cd.saveCourt({ name: '青9999人民法院', standardCode: '青9999' }, dbFile), 'saveCourt') as {
      courtId: number;
    }).courtId;
    const acc2 = ok(cd.acceptSuggestion({ suggestionId: s2.id, overrides: { courtId } }, dbFile), 'accept(court)');
    expect(acc2.effectCaseId).toBe(caseId);
    expect(g<{ court_id: number }>('SELECT court_id FROM case_number WHERE id = ?', numId)!.court_id).toBe(courtId);
    expect(
      g<{ court_id: number }>('SELECT court_id FROM case_court WHERE case_id = ? AND is_current = 1', caseId)!.court_id,
      'case_court 移转（courtSet 同一实现）',
    ).toBe(courtId);
    expect(g<{ court_name: string }>('SELECT court_name FROM cases WHERE id = ?', caseId)!.court_name, '缓存同步').toBe('青9999人民法院');
    expect(byKey(list().todos, `court_pending:${numId}`), '效果达成 → 派生行自然消失').toBeUndefined();
    expect(list().suggestions.some((s) => s.subjectKind === 'case_number')).toBe(false);
  });

  it('dismiss 永久抑制（幂等窗口 = open + dismissed 行，2026-09-22 新契约）', () => {
    const docId = addDoc('dm.pdf', { case_number: '（2026）青6666民初1号' });
    const s = list().suggestions.find((x2) => x2.subjectId === docId && x2.subjectKind === 'court_document')!;
    ok(cd.dismissSuggestion({ suggestionId: s.id }, dbFile));
    expect(errMsg(cd.dismissSuggestion({ suggestionId: s.id }, dbFile))).toContain('已处理');
    const r = list();
    expect(r.suggestions.some((x2) => x2.id === s.id), 'dismissed 不再暴露').toBe(false);
    expect(
      r.suggestions.some((x2) => x2.subjectId === docId && x2.subjectKind === 'court_document'),
      '用户已忽略＝持久抑制：源仍满足规则也不重产（旧窗口下忽略=空操作的根因钉）',
    ).toBe(false);
    expect(
      q<{ n: number }>("SELECT COUNT(*) AS n FROM link_suggestion WHERE subject_kind = 'court_document' AND subject_id = ?", docId)[0].n,
      '全表该 subject 仅剩那条 dismissed 行，不产生新行',
    ).toBe(1);
  });

  it('accepted 不在抑制窗口：源条件重现时允许再产新一轮', () => {
    // 族2 对象：case_number 域行 court_id IS NULL（代字 青6666 不在主数据 → 规则恒命中）
    const caseId = upsertCaseFromCaseNumber('（2026）青6666民初7号', { title: 'accepted 语义钉' }, dbFile).id;
    const numId = g<{ id: number }>('SELECT id FROM case_number WHERE case_id = ?', caseId)!.id;
    expect(
      list().suggestions.some((s) => s.subjectKind === 'case_number' && s.subjectId === numId),
      '前置：open 建议已产出',
    ).toBe(true);
    // 手工置为 accepted（模拟采纳后源条件未消解的重现场景；accepted 不入抑制窗口）
    x("UPDATE link_suggestion SET status = 'accepted', decided_by = 'user', decided_at = datetime('now') WHERE subject_kind = 'case_number' AND subject_id = ?", numId);
    const r = list();
    const fresh = r.suggestions.find((s) => s.subjectKind === 'case_number' && s.subjectId === numId);
    expect(fresh, 'accepted 不阻止重产：规则重新命中即再产新 open 行').toBeDefined();
    expect(
      q<{ n: number }>("SELECT COUNT(*) AS n FROM link_suggestion WHERE subject_kind = 'case_number' AND subject_id = ?", numId)[0].n,
      '新增一行 open，原 accepted 行留存',
    ).toBe(2);
    expect(fresh!.id, '重产的是新行').not.toBe(
      g<{ id: number }>("SELECT id FROM link_suggestion WHERE status = 'accepted' AND subject_kind = 'case_number' AND subject_id = ?", numId)!.id,
    );
  });

  it('需先建档：案号不可解析的建议采纳拒且零写入', () => {
    const docId = addDoc('bad.pdf', { case_number: '未识别案号' });
    const sugId = insert(
      `INSERT INTO link_suggestion (subject_kind, subject_id, engine, status, created_at)
       VALUES ('court_document', ?, 'rule', 'open', datetime('now'))`,
      docId,
    );
    expect(errMsg(cd.acceptSuggestion({ suggestionId: sugId }, dbFile))).toContain('需先建档');
    expect(g<{ case_id: number | null }>('SELECT case_id FROM court_documents WHERE id = ?', docId)!.case_id).toBeNull();
    expect(g<{ status: string }>('SELECT status FROM link_suggestion WHERE id = ?', sugId)!.status).toBe('open');
    expect(q('SELECT id FROM cases').length, '无案号不建档').toBe(0);
  });

  it('多候选：无 overrides 拒；带 overrides 归指定案', () => {
    const ca1 = upsertCaseFromCaseNumber('（2026）青5555民初1号', { title: '候选一' }, dbFile);
    const ca2 = upsertCaseFromCaseNumber('（2026）青5555民初2号', { title: '候选二' }, dbFile);
    // 服务侧引擎不可产多候选（cases.case_number UNIQUE + 域行唯一）；直插模拟引擎输出形状
    const docId = addDoc('multi.pdf', { case_number: '（2026）青4444民初9号' });
    const sugId = insert(
      `INSERT INTO link_suggestion (subject_kind, subject_id, engine, candidates_json, status, created_at)
       VALUES ('court_document', ?, 'rule', ?, 'open', datetime('now'))`,
      docId,
      JSON.stringify([
        { caseId: ca1.id, title: '候选一', numberBrief: '民初1' },
        { caseId: ca2.id, title: '候选二', numberBrief: '民初2' },
      ]),
    );
    expect(errMsg(cd.acceptSuggestion({ suggestionId: sugId }, dbFile))).toContain('多个候选案件');
    expect(g<{ case_id: number | null }>('SELECT case_id FROM court_documents WHERE id = ?', docId)!.case_id).toBeNull();
    const acc = ok(cd.acceptSuggestion({ suggestionId: sugId, overrides: { caseId: ca2.id } }, dbFile));
    expect(acc.effectCaseId).toBe(ca2.id);
    expect(g<{ case_id: number }>('SELECT case_id FROM court_documents WHERE id = ?', docId)!.case_id).toBe(ca2.id);
  });

  it('他案持有冲突：拒且建议保持 open', () => {
    const NUM = '（2026）青3333民初8号';
    const holder = upsertCaseFromCaseNumber(NUM, { title: '持号案' }, dbFile);
    const other = upsertCaseFromCaseNumber('（2026）青3333民初99号', { title: '别案' }, dbFile);
    const docId = addDoc('hold.pdf', { case_number: NUM });
    expect(
      list().suggestions.some((s) => s.subjectKind === 'court_document' && s.subjectId === docId),
      '唯一候选 → 引擎跳过（高确定路径职责，§4.4）',
    ).toBe(false);
    const sugId = insert(
      `INSERT INTO link_suggestion (subject_kind, subject_id, engine, candidates_json, status, created_at)
       VALUES ('court_document', ?, 'rule', ?, 'open', datetime('now'))`,
      docId,
      JSON.stringify([{ caseId: other.id, title: '别案', numberBrief: '民初99' }]),
    );
    expect(errMsg(cd.acceptSuggestion({ suggestionId: sugId }, dbFile))).toContain('已被其他案件持有');
    expect(holder).toBeDefined();
  });

  it('已归案文书的 open 建议 accept 只关状态不改写（幂等；②a 评审 P2-④）', () => {
    const NUM = '（2026）青7777民初3号';
    const holder = upsertCaseFromCaseNumber(NUM, { title: '已归案' }, dbFile);
    const docId = addDoc('already.pdf', { case_number: NUM, case_id: holder.id });
    // 模拟归案前已产、归案后未关闭的遗留 open 建议（直插，同「多候选」测法）
    const sugId = insert(
      `INSERT INTO link_suggestion (subject_kind, subject_id, engine, candidates_json, status, created_at)
       VALUES ('court_document', ?, 'rule', ?, 'open', datetime('now'))`,
      docId,
      JSON.stringify([{ caseId: holder.id, title: '已归案', numberBrief: '民初3' }]),
    );
    const before = g<{ case_id: number; case_number_id: number | null }>(
      'SELECT case_id, case_number_id FROM court_documents WHERE id = ?', docId,
    )!;
    const acc = ok(cd.acceptSuggestion({ suggestionId: sugId }, dbFile), '已归案文书采纳');
    expect(acc.effectCaseId).toBe(holder.id);
    const after = g<{ case_id: number; case_number_id: number | null }>(
      'SELECT case_id, case_number_id FROM court_documents WHERE id = ?', docId,
    )!;
    expect([after.case_id, after.case_number_id], '双列不重写').toEqual([before.case_id, before.case_number_id]);
    expect(g<{ status: string }>('SELECT status FROM link_suggestion WHERE id = ?', sugId)!.status, '状态机走到 accepted').toBe(
      'accepted',
    );
  });

  it('无主案号域行的存量案采纳：新号行翻主同步旧列缓存（②a 评审 P1-1 回归）', () => {
    const NUM = '（2026）青8888民初4号';
    const ca = upsertCaseFromCaseNumber(NUM, { title: '存量案' }, dbFile);
    // 构造「靠旧缓存串关联」的破口径状态：域行清空 + 旧列置 NULL（直造，同文件直插模拟先例）
    x('DELETE FROM case_number WHERE case_id = ?', ca.id);
    x('UPDATE cases SET case_number = NULL, current_stage = NULL WHERE id = ?', ca.id);
    const docId = addDoc('legacy.pdf', { case_number: NUM });
    const sugId = insert(
      `INSERT INTO link_suggestion (subject_kind, subject_id, engine, candidates_json, status, created_at)
       VALUES ('court_document', ?, 'rule', ?, 'open', datetime('now'))`,
      docId,
      JSON.stringify([{ caseId: ca.id, title: '存量案', numberBrief: '民初4' }]),
    );
    const acc = ok(cd.acceptSuggestion({ suggestionId: sugId, overrides: { caseId: ca.id } }, dbFile));
    expect(acc.effectCaseId).toBe(ca.id);
    expect(g<{ case_id: number }>('SELECT case_id FROM court_documents WHERE id = ?', docId)!.case_id).toBe(ca.id);
    expect(
      g<{ case_number: string | null }>('SELECT case_number FROM cases WHERE id = ?', ca.id)!.case_number,
      '翻主 → cases.case_number 旧列缓存同步（§3.1 双写不变量）',
    ).toBe(NUM);
  });
});

/* ==================== ⑥ documents:suggestions 子集 ==================== */

describe('documents:suggestions（任务书 §4.2，②a 预建 ③ 文书库屏接手）', () => {
  it('无参返回与 todo:list.suggestions 完全同形（同一装配函数）', () => {
    addDoc('p1.pdf', { case_number: '（2026）青2222民初1号' });
    upsertCaseFromCaseNumber('（2026）青2222民初5号', {}, dbFile); // 造 court_pending → 族2 也有一条
    const full = list().suggestions;
    expect(full.length).toBeGreaterThan(0);
    expect(ok(cd.listDocumentSuggestions({}, dbFile), 'documents:suggestions')).toEqual(full);
  });
  it('subjectKind 过滤与枚举校验；subjectId 精滤', () => {
    const docId = addDoc('p2.pdf', { case_number: '（2026）青2222民初2号' });
    const docs = ok(cd.listDocumentSuggestions({ subjectKind: 'court_document' }, dbFile)) as SuggestionRow[];
    expect(docs.every((s) => s.subjectKind === 'court_document')).toBe(true);
    expect(docs.some((s) => s.subjectId === docId)).toBe(true);
    expect(errMsg(cd.listDocumentSuggestions({ subjectKind: 'party' }, dbFile))).toContain('subjectKind');
    const one = ok(cd.listDocumentSuggestions({ subjectKind: 'court_document', subjectId: docId }, dbFile)) as SuggestionRow[];
    expect(one.length).toBe(1);
    expect(one[0].subjectId).toBe(docId);
  });
});

/* ==================== ⑦ §9 性能冒烟 ==================== */

describe('性能冒烟（legacy 数据规模，计时打印不硬断言——超 2s 须回报）', () => {
  it(
    'todo:list 全量快照 < 2s',
    () => {
      // 案件先建（各走各的连接）；再单连接单事务播种高频行——逐条开关连接会把
      // 时间花在 IO 样板上，不是被测对象；事务内不再交叉写连接（WAL 单写者）。
      const cases: Array<{ caseId: number; numId: number; num: string }> = [];
      for (let c = 0; c < 30; c++) {
        const num = `（2026）青1234民初${100 + c}号`;
        const ca = upsertCaseFromCaseNumber(num, { title: `案${c}` }, dbFile);
        cases.push({ caseId: ca.id, numId: g<{ id: number }>('SELECT id FROM case_number WHERE case_id = ?', ca.id)!.id, num });
      }
      const seed = open();
      try {
        const insDoc = seed.prepare(
          `INSERT INTO court_documents (document_name, case_number, case_id, case_number_id, archive_item, download_time)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        const insSms = seed.prepare(`INSERT INTO sms (time, direction, number, content) VALUES (?, 'received', ?, '送达通知')`);
        seed.exec('BEGIN');
        for (const cs of cases) {
          for (let d = 0; d < 20; d++) {
            insDoc.run(`d${cs.caseId}-${d}.pdf`, cs.num, cs.caseId, cs.numId, `p0${(d % 9) + 1}`, recentIso(2));
          }
        }
        for (let i = 0; i < 500; i++) {
          insSms.run(recentIso(2), `137${String(1000 + i).slice(0, 4)}${i % 10}`);
        }
        // 一批未归案+不可解析文书（doc_unlinked/suggestions 压力）
        for (let i = 0; i < 200; i++) {
          insDoc.run(`loose${i}.pdf`, i % 2 ? '未识别案号' : null, null, null, null, recentIso(2));
        }
        seed.exec('COMMIT');
      } catch (e) {
        seed.exec('ROLLBACK');
        throw e;
      } finally {
        seed.close();
      }

      const t0 = Date.now();
      const r = list(0);
      const ms = Date.now() - t0;
      console.log(`[M4 smoke] todos=${r.todos.length} suggestions=${r.suggestions.length} list(全量)=${ms}ms`);
      const t1 = Date.now();
      list();
      console.log(`[M4 smoke] list(默认7天窗)=${Date.now() - t1}ms`);
      // §9 口径：计时留日志、超 2s 回报（对齐 M2 冒烟「计时打印不硬断言」先例）
      expect(r.todos.length).toBeGreaterThan(0);
    },
    60_000,
  );
});

/* ==================== ⑧ fee_payment_due 服务装配（2026-10-08 交费通知书→待办） ==================== */

describe('fee_payment_due 快照装配（doc_type/fee_* 列 + LEFT JOIN sms 时间）', () => {
  it('已归案 fee_notice + 期限金额已落账 → 产行，dueAt=期限原串', () => {
    const ca = upsertCaseFromCaseNumber('（2026）青6666民初66号', {}, dbFile);
    const docId = insert(
      `INSERT INTO court_documents (document_name, case_number, case_id, download_time, doc_type, fee_deadline, fee_amount)
       VALUES ('交纳诉讼费用通知书-66.pdf', ?, ?, ?, 'fee_notice', '2026-10-15', '520元')`,
      '（2026）青6666民初66号', ca.id, recentIso(),
    );
    const t = byKey(list().todos, `fee_payment:${docId}`);
    expect(t).toBeDefined();
    expect(t).toMatchObject({ kind: 'fee_payment_due', refKind: 'document', refId: docId, caseId: ca.id, source: 'derived' });
    expect(t!.title).toBe('缴费待处理：交纳诉讼费用通知书-66.pdf（520元）');
    expect(t!.detail).toBe('案号：（2026）青6666民初66号');
    expect(t!.dueAt).toBe('2026-10-15');
  });

  it('期限未提取 → 兜底 sms.time+7d（JOIN 取源短信时间，东八区归一）', () => {
    const ca = upsertCaseFromCaseNumber('（2026）青6667民初67号', {}, dbFile);
    const smsId = insert(
      `INSERT INTO sms (time, direction, number, content) VALUES ('2026-10-01 10:00:00', 'received', '12368', '请缴费')`,
    );
    const docId = insert(
      `INSERT INTO court_documents (document_name, case_number, case_id, sms_id, download_time, doc_type)
       VALUES ('费用通知-67.pdf', ?, ?, ?, ?, 'fee_notice')`,
      '（2026）青6667民初67号', ca.id, smsId, recentIso(),
    );
    const t = byKey(list().todos, `fee_payment:${docId}`);
    expect(t).toBeDefined();
    expect(t!.dueAt).toBe('2026-10-08 10:00:00');
  });

  it('无 sms 源 → download_time+7d；非 fee_notice 行带 fee_* 也不产（docType 过滤在规则）', () => {
    const ca = upsertCaseFromCaseNumber('（2026）青6668民初68号', {}, dbFile);
    const dl = recentIso(24);
    const d1 = insert(
      `INSERT INTO court_documents (document_name, case_number, case_id, download_time, doc_type)
       VALUES ('费用通知-68.pdf', ?, ?, ?, 'fee_notice')`,
      '（2026）青6668民初68号', ca.id, dl,
    );
    const d2 = insert(
      `INSERT INTO court_documents (document_name, case_number, case_id, download_time, doc_type, fee_deadline)
       VALUES ('判决-68.pdf', ?, ?, ?, 'judgment', '2026-12-01')`,
      '（2026）青6668民初68号', ca.id, recentIso(),
    );
    const rows = list().todos;
    const t = byKey(rows, `fee_payment:${d1}`);
    expect(t).toBeDefined();
    expect(t!.dueAt).toBe(fromEpochMsCst(toEpochMs(dl)! + 7 * DAY));
    expect(byKey(rows, `fee_payment:${d2}`), 'doc_type≠fee_notice 不产').toBeUndefined();
  });

  it('fee_* 空串哨兵（扫描过未提取到）按 null 处理 → 走兜底而非空 dueAt', () => {
    const ca = upsertCaseFromCaseNumber('（2026）青6669民初69号', {}, dbFile);
    const dl = recentIso(24);
    const docId = insert(
      `INSERT INTO court_documents (document_name, case_number, case_id, download_time, doc_type, fee_deadline, fee_amount)
       VALUES ('费用通知-69.pdf', ?, ?, ?, 'fee_notice', '', '')`,
      '（2026）青6669民初69号', ca.id, dl,
    );
    const t = byKey(list().todos, `fee_payment:${docId}`);
    expect(t).toBeDefined();
    expect(t!.dueAt, "'' 哨兵读侧归一 null ⇒ 兜底生效，title 无括注").toBe(fromEpochMsCst(toEpochMs(dl)! + 7 * DAY));
    expect(t!.title).toBe('缴费待处理：费用通知-69.pdf');
  });

  it('修复轮 P1-3：窗外（30 天前）fee_notice 仍产待办——到达窗对期限类文书豁免', () => {
    const ca = upsertCaseFromCaseNumber('（2026）青6670民初70号', {}, dbFile);
    const docId = insert(
      `INSERT INTO court_documents (document_name, case_number, case_id, download_time, doc_type, fee_deadline, fee_amount)
       VALUES ('费用通知-70.pdf', ?, ?, ?, 'fee_notice', '2026-12-31', '1234元')`,
      '（2026）青6670民初70号', ca.id, oldIso(30),
    );
    const t = byKey(list().todos, `fee_payment:${docId}`);
    expect(t, 'SQL 粗筛与 JS 精判同步豁免：download_time 30 天前（超默认 7 天窗）仍产行').toBeDefined();
    expect(t!.dueAt).toBe('2026-12-31');
    expect(t!.title).toBe('缴费待处理：费用通知-70.pdf（1234元）');
    // 窗豁免仅限 fee_notice：非期限类文书窗外仍被过滤（③ 窗口既有钉反向印证，此处补一形状钉）
    const d2 = addDoc('old-70.pdf', { case_number: '（2026）青6670民初70号', download_time: oldIso(30) });
    expect(byKey(list().todos, `doc_unlinked:${d2}`), 'doc_type NULL 窗外仍过滤').toBeUndefined();
    expect(byKey(list(0).todos, `doc_unlinked:${d2}`), 'windowDays=0 可见（窗口语义未全局失效）').toBeDefined();
  });
});

/* ==================== ⑨ doc_download_failed 服务装配（2026-10-12 12368 dxqm 卡） ==================== */

describe('doc_download_failed 快照装配（court_documents.status 列 + 到达窗豁免）', () => {
  const NUM = '（2026）桂0721执1675号';

  /** 下载失败占位行（file_path 空、status='failed'） */
  function addFailedDoc(over: { case_number?: string | null; case_id?: number | null; download_time?: string | null } = {}): number {
    return insert(
      `INSERT INTO court_documents (document_name, case_number, case_id, download_time, status, file_path, file_size)
       VALUES ('下载失败（法院链接）', ?, ?, ?, 'failed', '', 0)`,
      over.case_number ?? null,
      over.case_id ?? null,
      over.download_time === undefined ? recentIso() : over.download_time,
    );
  }

  it('已归案的 failed 占位行 → 产出（title/detail/refKind/refId/caseId 精确装配；不重复产 doc_unlinked）', () => {
    const ca = upsertCaseFromCaseNumber(NUM, {}, dbFile);
    const docId = addFailedDoc({ case_number: NUM, case_id: ca.id });

    const t = byKey(list().todos, `doc_download_failed:${docId}`);
    expect(t).toBeDefined();
    expect(t).toMatchObject({
      kind: 'doc_download_failed',
      source: 'derived',
      status: 'open',
      caseId: ca.id,
      refKind: 'document',
      refId: docId,
      title: `文书下载失败：${NUM}`,
      detail: '法院链接无法自动下载（可能已过期），请查看短信手动获取',
      dueAt: null,
    });
    expect(byKey(list().todos, `doc_unlinked:${docId}`), '已归案 → 归案载体不重叠（一因一行）').toBeUndefined();
  });

  it('completed 行不出（负例：status 列进快照但只有 failed 产本类）', () => {
    const ca = upsertCaseFromCaseNumber(NUM, {}, dbFile);
    const docId = insert(
      `INSERT INTO court_documents (document_name, case_number, case_id, download_time, status)
       VALUES ('签字确认文书.pdf', ?, ?, ?, 'completed')`,
      NUM, ca.id, recentIso(),
    );
    expect(byKey(list().todos, `doc_download_failed:${docId}`)).toBeUndefined();
  });

  it('无案号的 failed 行 → 产「文书下载失败（未识别案号）」，caseId 为 null', () => {
    const docId = addFailedDoc({ case_number: null, download_time: recentIso() });
    const t = byKey(list().todos, `doc_download_failed:${docId}`);
    expect(t).toBeDefined();
    expect(t!.title).toBe('文书下载失败（未识别案号）');
    expect(t!.caseId).toBeNull();
  });

  it('窗外（30 天前）failed 行仍产——到达窗对下载失败事实豁免（与 fee_notice 同口径）', () => {
    const ca = upsertCaseFromCaseNumber(NUM, {}, dbFile);
    const oldFailed = addFailedDoc({ case_number: NUM, case_id: ca.id, download_time: oldIso(30) });
    // 对照组：窗外 completed 行仍被窗过滤（窗口语义未全局失效）
    const oldCompleted = insert(
      `INSERT INTO court_documents (document_name, case_number, case_id, download_time, status)
       VALUES ('旧判决.pdf', ?, ?, ?, 'completed')`,
      NUM, ca.id, oldIso(30),
    );

    const rows = list().todos;
    const t = byKey(rows, `doc_download_failed:${oldFailed}`);
    expect(t, 'SQL 粗筛与 JS 精判同步豁免：download_time 30 天前（超默认 7 天窗）仍产行').toBeDefined();
    expect(t!.caseId).toBe(ca.id);
    expect(byKey(rows, `doc_download_failed:${oldCompleted}`), 'completed 行不产本类（对照组意义在于形状而非窗）').toBeUndefined();
    expect(byKey(list(0).todos, `doc_download_failed:${oldFailed}`), 'windowDays=0 同样可见').toBeDefined();
  });
});
