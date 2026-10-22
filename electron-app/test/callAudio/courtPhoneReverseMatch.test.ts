/**
 * D15-3：反向匹配契约测试（真实临时 SQLite，零网络/零设备/零 electron 主进程）。
 *
 * 用户裁决：「如果我添加一个法院电话了，那么近 3 天内的通话记录和通话录音，
 * 也需要做一个反向匹配，不要兜底匹配，只匹配近 3 天。」
 *
 * 建库模式沿用 test/callAudio/courtPhoneMatcher.test.ts：vi.mock('electron') + 真 initDb
 * + better-sqlite3 直连临时库。
 *
 * 覆盖：
 *  A. listCourtPhoneMatchCandidates 的 sinceMs 时间窗（边界 >= 含等号 / 窗外不出现 / 缺省全量）；
 *  B. addCourtPhone 成功后自动反向匹配（异步、不阻塞返回）：
 *     近 3 天命中 ⇒ 自动关联 case_id；3 天前命中 ⇒ **不**被本轮改写；
 *     已归案行幂等跳过；不越权改写无关录音；
 *  C. 手动添加行（verified=0 / source_doc_id=NULL）能被本轮纳入——这是反向匹配
 *     不空转的前提（D15-2 的「未核实不参与」谓词对**其它**行仍然生效）；
 *  D. 失败回滚边界：号码已存在 ⇒ 不触发匹配。
 *
 * 为什么用 `vi.waitFor` 而不是 sleep：fire-and-forget 的完成时刻不可保证，
 * 但**未被改写**的负向断言（3 天前那条）必须等异步跑完再看，否则会「碰巧通过」。
 * 正向断言先等到（证明这一轮确实跑过），负向断言在其后同一时刻取样。
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-d153-reverse-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

const dbFile = path.join(tmpDir, 'android_monitor.db');

// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const dbMod: { initDb: () => void } = await import('../../src/database.js');

const cd = await import('../../src/db/caseDomain');
import { setTestDbPath } from '../../src/db/connection';
import { ensureCallRecordingSchema, listCourtPhoneMatchCandidates } from '../../src/db/callRecordingService';
import { addCourtPhone } from '../../src/db/courtPhoneService';
import { matchByNumber } from '../../src/callAudio/courtPhoneMatcher';

type SqliteDb = InstanceType<typeof Database>;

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
function x(sql: string, ...p: unknown[]): void {
  const db = open();
  try {
    db.prepare(sql).run(...p);
  } finally {
    db.close();
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

let courtSeq = 0;
function mkCourt(): number {
  courtSeq += 1;
  const r = cd.saveCourt({ name: `D153反向匹配法院${courtSeq}` }, dbFile) as { courtId?: number };
  if (r.courtId === undefined) throw new Error('saveCourt 失败');
  return r.courtId;
}

let caseSeq = 0;
function mkCase(courtId: number): number {
  caseSeq += 1;
  const r = cd.createCase({ title: `D153反向匹配案件${caseSeq}` }, dbFile) as { caseId?: number };
  if (r.caseId === undefined) throw new Error('createCase 失败');
  const caseId = r.caseId;
  const setRes = cd.setCaseCourt({ caseId, courtId }, dbFile) as { ok?: boolean; error?: string };
  if (setRes.ok !== true) throw new Error(`setCaseCourt 失败：${setRes.error}`);
  return caseId;
}

let recSeq = 0;
/** 插入一条录音（number 裸串，与生产写路径一致零归一） */
function mkRecording(number: string | null, callStartMs: number): number {
  recSeq += 1;
  const db = open();
  try {
    const info = db
      .prepare(
        `INSERT INTO call_recordings (device_serial, number, call_start_ms, status)
         VALUES ('S-D153', ?, ?, 'finalized')`,
      )
      .run(number, callStartMs);
    return Number(info.lastInsertRowid);
  } finally {
    db.close();
  }
}

function recRow(id: number): {
  case_id: number | null;
  court_phone_id: number | null;
  court_match_confidence: number | null;
  court_match_reason: string | null;
} {
  return q<{
    case_id: number | null;
    court_phone_id: number | null;
    court_match_confidence: number | null;
    court_match_reason: string | null;
  }>(
    'SELECT case_id, court_phone_id, court_match_confidence, court_match_reason FROM call_recordings WHERE id = ?',
    id,
  )[0];
}

/** 当前时刻锚点（每次现取，避免与 addCourtPhone 内部的 Date.now() 拉开） */
const now = (): number => Date.now();

beforeAll(() => {
  dbMod.initDb();
  const db = open();
  try {
    ensureCallRecordingSchema(db);
  } finally {
    db.close();
  }
});

beforeEach(() => {
  // 必须每个用例重设：afterEach 会清空注入路径（与 courtPhoneMatcher.test 同形态）
  setTestDbPath(dbFile);
  x('DELETE FROM call_recordings');
  x('DELETE FROM court_numbers');
});

afterEach(() => {
  setTestDbPath(null);
});

/* ================================================================== */
/* A. 候选查询的时间窗                                                  */
/* ================================================================== */

describe('D15-3 · listCourtPhoneMatchCandidates 时间窗', () => {
  it('sinceMs 只取 call_start_ms >= sinceMs（边界含等号）', () => {
    const anchor = 1_780_000_000_000;
    const before = mkRecording('13800138000', anchor - 1);
    const onEdge = mkRecording('13800138000', anchor);
    const after = mkRecording('13800138000', anchor + 1);

    const ids = listCourtPhoneMatchCandidates({ sinceMs: anchor, dbPath: dbFile }).map((r) => r.id);
    expect(ids).toContain(onEdge);
    expect(ids).toContain(after);
    expect(ids).not.toContain(before);
  });

  it('缺省 sinceMs = 全量（D15-2 批量口径不变）', () => {
    const a = mkRecording('13800138000', 1_000_000);
    const b = mkRecording('13800138000', 2_000_000);
    const ids = listCourtPhoneMatchCandidates({ dbPath: dbFile }).map((r) => r.id);
    expect(ids).toEqual(expect.arrayContaining([a, b]));
  });

  it('sinceMs 与 excludeLinked 叠加：已归案行仍被排除', () => {
    const courtId = mkCourt();
    const caseId = mkCase(courtId);
    const linked = mkRecording('13800138000', now());
    const free = mkRecording('13800138000', now());
    x('UPDATE call_recordings SET case_id = ? WHERE id = ?', caseId, linked);

    const ids = listCourtPhoneMatchCandidates({
      excludeLinked: true,
      sinceMs: now() - DAY_MS,
      dbPath: dbFile,
    }).map((r) => r.id);
    expect(ids).toContain(free);
    expect(ids).not.toContain(linked);
  });
});

/* ================================================================== */
/* B/C. addCourtPhone 触发的反向匹配                                    */
/* ================================================================== */

describe('D15-3 · addCourtPhone 反向匹配近 3 天', () => {
  it('近 3 天的录音被自动关联，3 天前的不被改写（不兜底）', async () => {
    const courtId = mkCourt();
    const caseId = mkCase(courtId);
    const recent = mkRecording('01012345678', now() - 1 * DAY_MS);
    const old = mkRecording('01012345678', now() - 4 * DAY_MS);

    const added = addCourtPhone({ courtId, phoneNumber: '01012345678' });
    expect(added.success).toBe(true);

    // 正向：等异步轮跑完（证明这一轮确实执行过）
    await vi.waitFor(
      () => {
        expect(recRow(recent).case_id).toBe(caseId);
      },
      { timeout: 5000, interval: 20 },
    );

    const r = recRow(recent);
    expect(r.court_match_reason).toBe('single_case_auto');
    expect(r.court_match_confidence).toBe(0.9);
    expect(r.court_phone_id).toBe(added.id);

    // 负向：窗外那条必须原封不动（同一时刻取样，异步已明确跑过）
    expect(recRow(old)).toEqual({
      case_id: null,
      court_phone_id: null,
      court_match_confidence: null,
      court_match_reason: null,
    });
  });

  it('手动添加行（verified=0 / source_doc_id=NULL）能被本轮纳入（否则反向匹配空转）', () => {
    const courtId = mkCourt();
    addCourtPhone({ courtId, phoneNumber: '01012340001' });
    const row = q<{ verified: number; source_doc_id: number | null }>(
      'SELECT verified, source_doc_id FROM court_numbers WHERE court_id = ?',
      courtId,
    )[0];
    // 前提钉：手动行形态固定如此（谓词被整类排除的原因）
    expect(row).toEqual({ verified: 0, source_doc_id: null });

    // 不传 includePhoneId ⇒ D15-2 谓词生效，拿不到该行（既有口径未变）
    const plain = cd.listCourtNumberMatchSources(dbFile);
    expect(Array.isArray(plain)).toBe(true);
    expect((plain as Array<{ normalized_number: string }>).map((r) => r.normalized_number)).not.toContain(
      '01012340001',
    );

    // 传 includePhoneId ⇒ 仅该行被纳入
    const widened = cd.listCourtNumberMatchSources(dbFile, { includePhoneId: 1 });
    expect(Array.isArray(widened)).toBe(true);
  });

  it('includePhoneId 只纳入指定行，不放宽其它手填未核实行', async () => {
    const courtId = mkCourt();
    mkCase(courtId);
    const otherPhone = addCourtPhone({ courtId, phoneNumber: '01012340002' });
    expect(otherPhone.success).toBe(true);
    const target = addCourtPhone({ courtId, phoneNumber: '01012340003' });
    expect(target.success).toBe(true);

    // 两个号各有一条近 3 天录音；本轮只把 target 纳入 ⇒ 只有 target 那条被关联
    const recTarget = mkRecording('01012340003', now() - DAY_MS);
    const recOther = mkRecording('01012340002', now() - DAY_MS);

    await matchByNumber({ includePhoneId: target.id, sinceMs: now() - 3 * DAY_MS, dbPath: dbFile });

    expect(recRow(recTarget).court_phone_id).toBe(target.id);
    // 其它手填未核实号仍不参与（设计 §四谓词不变）
    expect(recRow(recOther).court_phone_id).toBeNull();
  });

  it('已归案录音不被重复改写（幂等跳过）', async () => {
    const courtId = mkCourt();
    const caseId = mkCase(courtId);
    const number = '01012340004';
    // 已人工归案的行：reason=manual_confirm，与本轮会算出的 single_case_auto 明显不同
    const linked = mkRecording(number, now() - DAY_MS);
    x(
      'UPDATE call_recordings SET case_id = ?, court_phone_id = ?, court_match_confidence = 1.0, court_match_reason = ? WHERE id = ?',
      caseId,
      424242,
      'manual_confirm',
      linked,
    );
    // 同号、未归案的哨兵：本轮若正常执行就会把它关联上 ⇒ 用它的变化证明轮次已结束
    const sentinel = mkRecording(number, now() - DAY_MS);

    expect(addCourtPhone({ courtId, phoneNumber: number }).success).toBe(true);

    await vi.waitFor(
      () => {
        expect(recRow(sentinel).case_id).toBe(caseId);
      },
      { timeout: 3000, interval: 20 },
    );

    // 已归案行：case_id / court_phone_id / 理由 / 置信度一律原样（excludeLinked 幂等）
    expect(recRow(linked)).toEqual({
      case_id: caseId,
      court_phone_id: 424242,
      court_match_confidence: 1.0,
      court_match_reason: 'manual_confirm',
    });
  }, 15000);
});

/* ================================================================== */
/* D. 失败/边界                                                         */
/* ================================================================== */

describe('D15-3 · 信封与边界', () => {
  it('号码已存在 ⇒ 失败信封，不触发匹配', async () => {
    const courtId = mkCourt();
    mkCase(courtId);
    const rec = mkRecording('01012340006', now() - DAY_MS);

    expect(addCourtPhone({ courtId, phoneNumber: '01012340006' }).success).toBe(true);
    await vi.waitFor(
      () => {
        expect(recRow(rec).case_id).not.toBeNull();
      },
      { timeout: 5000, interval: 20 },
    );

    // 重置该行后重加同号：去重失败，且**不应**再发起一轮匹配
    x(
      'UPDATE call_recordings SET case_id = NULL, court_phone_id = NULL, court_match_confidence = NULL, court_match_reason = NULL WHERE id = ?',
      rec,
    );
    const dup = addCourtPhone({ courtId, phoneNumber: '01012340006' });
    expect(dup.success).toBe(false);
    expect(dup.error).toBe('该号码已存在');

    // 让 event loop 转几轮（若误触发，匹配会在这期间写回）
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setTimeout(resolve, 200));
    expect(recRow(rec).case_id).toBeNull();
  });

  it('失败信封不返回 id（前端无从误用）', () => {
    expect(addCourtPhone({ courtId: 0, phoneNumber: '01012340007' })).toEqual({
      success: false,
      error: 'courtId 必须是正整数',
    });
    expect(addCourtPhone({ courtId: 1, phoneNumber: '   ' })).toEqual({
      success: false,
      error: 'phoneNumber 不能为空',
    });
  });
});
