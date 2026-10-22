/**
 * D15-2 关联引擎契约测试（真实临时 SQLite，零网络/零设备/零 electron 主进程）。
 *
 * 建库模式沿用 test/db/courtPhoneService.test.ts：vi.mock('electron') + 真 initDb
 * + better-sqlite3 直连临时库（不手抄 DDL —— court/court_numbers/case_court/case_number
 * 由 applyDomainSchema 幂等落位，保证测试库=生产库形状）。
 *
 * 覆盖：
 *  A. decideNumericMatch 纯判定（表驱动）：单案件自动关联 0.9 / 多案件 ambiguous 0 /
 *     无在办案件 no_match / 号码不属法院号不写结论 / **同号撞多法院**并集判定（不重复写）/ 归一形态（+86/全角/连字符）；
 *  B. matchByNumber（第一层）：落库三列、幂等跳过已关联行、force 重算、
 *     ambiguous 行 case_id 不被抹、**不覆盖用户手工归案的 case_id**；
 *  C. interpretLlmMatch / buildMatchPrompt 纯函数：阈值 0.8 边界 / 模型编造 case_id 被拒 /
 *     confidence 越界钳制 / prompt 含候选与转写、超长截断；
 *  D. runCourtPhoneMatch 编排：未配 key ⇒ 只跑第一层且 llm_skipped_no_key=true（**零触网**）；
 *     配 key 时第二层经注入 fetch 假响应完成自动关联；单条失败不阻塞其余；
 *     无转写的歧义条目不送模型；
 *  E. 第三层：confirmManualMatch 写 confidence=1.0/manual_confirm、未知案件/录音回失败信封；
 *  F. 接线对表：main.js 三通道注册 + preload 桥 + types.d.ts 声明（缺一层即静默失效）。
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3-multiple-ciphers';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-d152-match-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

const dbFile = path.join(tmpDir, 'android_monitor.db');

// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const dbMod: { initDb: () => void } = await import('../../src/database.js');

const cd = await import('../../src/db/caseDomain');
import { setTestDbPath } from '../../src/db/connection';
import { ensureCallRecordingSchema } from '../../src/db/callRecordingService';
import {
  CONFIDENCE_SINGLE_CASE_AUTO,
  LLM_AUTO_LINK_THRESHOLD,
  buildLlmPending,
  buildMatchPrompt,
  confirmManualMatch,
  countRecordingsWithLink,
  decideNumericMatch,
  getMatchSuggestion,
  interpretLlmMatch,
  matchByLLM,
  runCourtPhoneMatch,
  matchByNumber,
  type CaseMatchCandidateRow,
  type CourtNumberMatchSourceRow,
  type RecordingNumberRow,
} from '../../src/callAudio/courtPhoneMatcher';

type SqliteDb = InstanceType<typeof Database>;

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const readSrc = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');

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

/** 建法院（名称唯一计数器防撞 court.name UNIQUE） */
let courtSeq = 0;
function mkCourt(): number {
  courtSeq += 1;
  const r = cd.saveCourt({ name: `关联测试法院${courtSeq}` }, dbFile) as { courtId?: number };
  if (r.courtId === undefined) throw new Error('saveCourt 失败');
  return r.courtId;
}

/** 建在办案件并挂到法院（case_court.is_current=1 由 setCaseCourt 保证） */
let caseSeq = 0;
function mkCase(courtId: number, opts: { status?: 'active' | 'closed'; partyName?: string } = {}): number {
  caseSeq += 1;
  const r = cd.createCase({ title: `关联测试案件${caseSeq}` }, dbFile) as { caseId?: number };
  if (r.caseId === undefined) throw new Error('createCase 失败');
  const caseId = r.caseId;
  const setRes = cd.setCaseCourt({ caseId, courtId }, dbFile) as { ok?: boolean; error?: string };
  if (setRes.ok !== true) throw new Error(`setCaseCourt 失败：${setRes.error}`);
  if (opts.status === 'closed') {
    x("UPDATE cases SET status = 'closed' WHERE id = ?", caseId);
  }
  if (opts.partyName) {
    const p = cd.saveParty({ name: opts.partyName }, dbFile) as { partyId?: number; id?: number };
    const partyId = p.partyId ?? p.id;
    if (partyId === undefined) throw new Error('saveParty 失败');
    cd.addCaseParty({ caseId, partyId, side: 'defendant' }, dbFile);
  }
  return caseId;
}

/** 建法院号码绑定（直接 SQL：verified/source_doc_id 由 D14-1 列控制，服务层只建手动行） */
let phoneSeq = 0;
function mkPhone(courtId: number, number: string, opts: { verified?: boolean; fromDoc?: boolean } = {}): number {
  phoneSeq += 1;
  const db = open();
  try {
    const info = db
      .prepare(
        `INSERT INTO court_numbers
           (court_id, normalized_number, created_at, source_doc_id, confidence, verified)
         VALUES (?, ?, ?, ?, 1.0, ?)`,
      )
      .run(
        courtId,
        number,
        '2026-10-22 10:00:00',
        opts.fromDoc ? 900000 + phoneSeq : null,
        opts.verified ? 1 : 0,
      );
    return Number(info.lastInsertRowid);
  } finally {
    db.close();
  }
}

/** 插入一条录音（number 为裸串，与生产写路径一致零归一） */
let recSeq = 0;
function mkRecording(number: string | null, opts: { asrText?: string | null; summary?: string | null } = {}): number {
  recSeq += 1;
  const db = open();
  try {
    const info = db
      .prepare(
        `INSERT INTO call_recordings
           (device_serial, number, call_start_ms, status, asr_status, asr_text, summary_text)
         VALUES ('S-TEST', ?, ?, 'finalized', 'done', ?, ?)`,
      )
      .run(number, 1770000000000 + recSeq * 1000, opts.asrText ?? null, opts.summary ?? null);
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

beforeAll(() => {
  setTestDbPath(dbFile);
  dbMod.initDb();
  // call_recordings 由 initDb → ensureCallRecordingSchema 建好；再显式跑一次验幂等
  const db = open();
  try {
    ensureCallRecordingSchema(db);
  } finally {
    db.close();
  }
});

beforeEach(() => {
  // 每个用例清空录音与绑定，避免串扰；法院/案件保留（名称唯一计数器延续）
  x('DELETE FROM call_recordings');
  x('DELETE FROM court_numbers');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/* ================================================================== */
/* A. decideNumericMatch 纯判定                                        */
/* ================================================================== */

describe('D15-2 · decideNumericMatch（第一层纯判定）', () => {
  const bind = (courtPhoneId: number, courtId: number, norm: string): CourtNumberMatchSourceRow => ({
    court_phone_id: courtPhoneId,
    court_id: courtId,
    normalized_number: norm,
  });
  const cand = (caseId: number): CaseMatchCandidateRow => ({
    caseId,
    title: null,
    caseNumbers: [],
    primaryCaseNumber: null,
    courtName: null,
    partyNames: [],
  });

  const map = (...rows: CourtNumberMatchSourceRow[]) => {
    const m = new Map<string, CourtNumberMatchSourceRow[]>();
    for (const r of rows) {
      const arr = m.get(r.normalized_number) ?? [];
      arr.push(r);
      m.set(r.normalized_number, arr);
    }
    return m;
  };

  it('单案件 ⇒ 自动关联 confidence=0.9 single_case_auto', () => {
    const r = decideNumericMatch(
      { id: 1, number: '13800138000' },
      map(bind(11, 5, '13800138000')),
      () => [cand(77)],
    );
    expect(r).toEqual({
      recordingId: 1,
      courtPhoneId: 11,
      caseId: 77,
      confidence: CONFIDENCE_SINGLE_CASE_AUTO,
      reason: 'single_case_auto',
    });
  });

  it('多案件 ⇒ ambiguous（confidence=0，caseId=null，但记下依据号）', () => {
    const r = decideNumericMatch(
      { id: 2, number: '13800138000' },
      map(bind(11, 5, '13800138000')),
      () => [cand(77), cand(78)],
    );
    expect(r.caseId).toBeNull();
    expect(r.confidence).toBe(0);
    expect(r.reason).toBe('ambiguous');
    expect(r.courtPhoneId).toBe(11);
  });

  it('有绑定但该法院无在办案件 ⇒ no_match（不是歧义，不进 LLM）', () => {
    const r = decideNumericMatch(
      { id: 3, number: '13800138000' },
      map(bind(11, 5, '13800138000')),
      () => [],
    );
    expect(r.reason).toBe('no_match');
    expect(r.caseId).toBeNull();
    expect(r.confidence).toBe(0);
  });

  it('号码不属任何法院号 ⇒ no_match 且 courtPhoneId=null', () => {
    const r = decideNumericMatch({ id: 4, number: '13900139000' }, map(bind(11, 5, '13800138000')), () => [
      cand(77),
    ]);
    expect(r).toMatchObject({ courtPhoneId: null, caseId: null, reason: 'no_match' });
  });

  it('number 为空/未知串 ⇒ no_match（归一后空串不参与匹配）', () => {
    const r = decideNumericMatch({ id: 5, number: null }, map(bind(11, 5, '13800138000')), () => [cand(77)]);
    expect(r.reason).toBe('no_match');
  });

  it.each([
    ['+86 前缀', '+86 138-0013-8000'],
    ['0086 前缀', '008613800138000'],
    ['全角数字', '１３８００１３８０００'],
    ['空格与括号', ' 138 0013 8000 '],
  ])('归一形态（%s）同样命中', (_n, raw) => {
    const r = decideNumericMatch({ id: 6, number: raw }, map(bind(11, 5, '13800138000')), () => [cand(77)]);
    expect(r.caseId).toBe(77);
    expect(r.reason).toBe('single_case_auto');
  });

  it('同一号码撞两家法院、合计恰好 1 个在办案件 ⇒ 自动关联（并集判定，不是按行各判）', () => {
    const r = decideNumericMatch(
      { id: 7, number: '01012345678' },
      map(bind(11, 5, '01012345678'), bind(22, 6, '01012345678')),
      (courtId) => (courtId === 5 ? [] : [cand(88)]),
    );
    expect(r.caseId).toBe(88);
    // 绑定行取该案所属法院（court 6 → 绑定行 22）
    expect(r.courtPhoneId).toBe(22);
    expect(r.reason).toBe('single_case_auto');
  });

  it('同一号码撞两家法院、合计 2 个在办案件 ⇒ ambiguous（并集 > 1）', () => {
    const r = decideNumericMatch(
      { id: 8, number: '01012345678' },
      map(bind(11, 5, '01012345678'), bind(22, 6, '01012345678')),
      () => [cand(88)],
    );
    expect(r.reason).toBe('ambiguous');
    expect(r.caseId).toBeNull();
  });

  it('同法院同号多行绑定、单案件 ⇒ courtPhoneId 取最小 id（结果确定）', () => {
    const r = decideNumericMatch(
      { id: 9, number: '01088889999' },
      map(bind(31, 5, '01088889999'), bind(30, 5, '01088889999')),
      () => [cand(70)],
    );
    expect(r.courtPhoneId).toBe(30);
    expect(r.caseId).toBe(70);
  });
});

/* ================================================================== */
/* B. 第一层落库行为                                                    */
/* ================================================================== */

describe('D15-2 · matchByNumber（第一层落库/幂等）', () => {
  it('单案件：三列一起写，case_id 落库', async () => {
    const courtId = mkCourt();
    const caseId = mkCase(courtId);
    const phoneId = mkPhone(courtId, '13800138000', { verified: true });
    const rec = mkRecording('+86 13800138000');

    const out = await matchByNumber({ dbPath: dbFile });
    expect(out.error).toBeUndefined();
    const row = recRow(rec);
    expect(row).toEqual({
      case_id: caseId,
      court_phone_id: phoneId,
      court_match_confidence: 0.9,
      court_match_reason: 'single_case_auto',
    });
  });

  it('幂等：已关联行第二次运行被跳过，不再产生结论', async () => {
    const courtId = mkCourt();
    mkCase(courtId);
    mkPhone(courtId, '13800138001', { verified: true });
    mkRecording('13800138001');

    const first = await matchByNumber({ dbPath: dbFile });
    expect(first.results).toHaveLength(1);
    expect(first.results[0].reason).toBe('single_case_auto');
    const second = await matchByNumber({ dbPath: dbFile });
    // 已归案（case_id 非空）⇒ 第二轮不再产出结论
    expect(second.results).toHaveLength(0);
    expect(second.skippedLinked).toBe(1);
  });

  it('歧义行不被永久跳过（用户事后配 AI key 仍能进第二层）', async () => {
    const courtId = mkCourt();
    mkCase(courtId);
    mkCase(courtId);
    mkPhone(courtId, '13800138009', { verified: true });
    const rec = mkRecording('13800138009', { asrText: '有转写' });

    const first = await matchByNumber({ dbPath: dbFile });
    expect(first.ambiguousIds).toEqual([rec]);
    expect(first.skippedLinked).toBe(0); // case_id 仍空 ⇒ 不算「已归案」

    // 第二轮（此时用户才配好 key）：歧义行必须重新浮出，才可能被 LLM 判掉
    const second = await matchByNumber({ dbPath: dbFile });
    expect(second.ambiguousIds).toEqual([rec]);
  });

  it('force=true 时重算已归案行', async () => {
    const courtId = mkCourt();
    mkCase(courtId);
    mkPhone(courtId, '13800138002', { verified: true });
    mkRecording('13800138002');

    await matchByNumber({ dbPath: dbFile });
    const forced = await matchByNumber({ dbPath: dbFile, force: true });
    expect(forced.results).toHaveLength(1);
    expect(forced.skippedLinked).toBe(0);
  });

  it('多案件 ⇒ 落 ambiguous（confidence=0，case_id 保持 NULL）', async () => {
    const courtId = mkCourt();
    mkCase(courtId);
    mkCase(courtId);
    const phoneId = mkPhone(courtId, '13800138003', { verified: true });
    const rec = mkRecording('13800138003');

    const out = await matchByNumber({ dbPath: dbFile });
    expect(out.ambiguousIds).toEqual([rec]);
    const row = recRow(rec);
    expect(row.case_id).toBeNull();
    expect(row.court_phone_id).toBe(phoneId);
    expect(row.court_match_confidence).toBe(0);
    expect(row.court_match_reason).toBe('ambiguous');
  });

  it('用户已手工归案的录音整行跳过（不写匹配元数据、不动 case_id）', async () => {
    const courtId = mkCourt();
    const a = mkCase(courtId);
    mkCase(courtId);
    mkPhone(courtId, '13800138004', { verified: true });
    const rec = mkRecording('13800138004');
    // 用户先手工归案（callAudio:assignCase）
    x('UPDATE call_recordings SET case_id = ? WHERE id = ?', a, rec);

    const out = await matchByNumber({ dbPath: dbFile });
    expect(out.results).toHaveLength(0);
    expect(recRow(rec).case_id).toBe(a);
    // 跳过 = 连匹配元数据都不写（用户的分案不该被引擎的歧义判定染色）
    expect(recRow(rec).court_match_reason).toBeNull();
  });

  it('force=true 时歧义判定也不抹掉用户手工归案的 case_id（caseId=null 分支不清列）', async () => {
    const courtId = mkCourt();
    const a = mkCase(courtId);
    mkCase(courtId);
    mkPhone(courtId, '13800138016', { verified: true });
    const rec = mkRecording('13800138016');
    x('UPDATE call_recordings SET case_id = ? WHERE id = ?', a, rec);

    await matchByNumber({ dbPath: dbFile, force: true });
    // force 重算会补写匹配元数据，但 case_id 必须保留原值（applyCourtPhoneLink 的
    // caseId=null 分支只写三列元数据，不碰 case_id）
    expect(recRow(rec).case_id).toBe(a);
    expect(recRow(rec).court_match_reason).toBe('ambiguous');
  });

  it('未核实且无文书来源的号不参与匹配（设计 §四 谓词）', async () => {
    const courtId = mkCourt();
    mkCase(courtId);
    mkPhone(courtId, '13800138005', { verified: false, fromDoc: false });
    const rec = mkRecording('13800138005');

    const out = await matchByNumber({ dbPath: dbFile });
    expect(out.results).toHaveLength(0);
    expect(recRow(rec).court_phone_id).toBeNull();
  });

  it('有文书来源的号即使未核实也参与匹配', async () => {
    const courtId = mkCourt();
    const caseId = mkCase(courtId);
    mkPhone(courtId, '13800138006', { verified: false, fromDoc: true });
    const rec = mkRecording('13800138006');

    await matchByNumber({ dbPath: dbFile });
    expect(recRow(rec).case_id).toBe(caseId);
  });

  it('已结案不计入「在办」⇒ no_match', async () => {
    const courtId = mkCourt();
    mkCase(courtId, { status: 'closed' });
    mkPhone(courtId, '13800138007', { verified: true });
    const rec = mkRecording('13800138007');

    await matchByNumber({ dbPath: dbFile });
    expect(recRow(rec).court_match_reason).toBe('no_match');
  });

  it('非本次绑定号码的录音不受影响', async () => {
    const courtId = mkCourt();
    mkCase(courtId);
    mkPhone(courtId, '13800138008', { verified: true });
    const other = mkRecording('13700137000');

    await matchByNumber({ dbPath: dbFile });
    expect(recRow(other).court_phone_id).toBeNull();
  });
});

/* ================================================================== */
/* C. LLM prompt / 结果解释（纯函数）                                   */
/* ================================================================== */

describe('D15-2 · buildMatchPrompt / interpretLlmMatch', () => {
  const candidates: CaseMatchCandidateRow[] = [
    {
      caseId: 41,
      title: '甲诉乙',
      caseNumbers: ['（2026）云0111民初1号', '（2026）云0111民初2号'],
      primaryCaseNumber: '（2026）云0111民初1号',
      courtName: '某区人民法院',
      partyNames: ['张三', '李四'],
    },
    {
      caseId: 42,
      title: null,
      caseNumbers: [],
      primaryCaseNumber: null,
      courtName: null,
      partyNames: [],
    },
  ];

  it('prompt 含候选案件 id/案号/当事人/法院与转写正文', () => {
    const p = buildMatchPrompt('张三说下周开庭', candidates);
    expect(p).toContain('case_id=41');
    expect(p).toContain('（2026）云0111民初1号');
    expect(p).toContain('张三、李四');
    expect(p).toContain('某区人民法院');
    expect(p).toContain('张三说下周开庭');
    // 缺字段的候选要给可读占位，不能出现 "undefined"/"null"
    expect(p).not.toContain('undefined');
    expect(p).toContain('（无案号）');
  });

  it('prompt 明确「都不像回 0」与置信度语义', () => {
    const p = buildMatchPrompt('x', candidates);
    expect(p).toContain('case_id 返回 0');
    expect(p).toContain('0 到 1');
  });

  it('超长转写被截断并显式标注', () => {
    const long = '甲'.repeat(3000);
    const p = buildMatchPrompt(long, candidates);
    expect(p).toContain('转写过长');
    expect([...p].length).toBeLessThan(long.length + 500);
  });

  it('空转写给占位而不抛', () => {
    expect(buildMatchPrompt('   ', candidates)).toContain('（无转写文本）');
  });

  it.each([
    ['达阈值上界（0.8）⇒ 接受', { case_id: 41, confidence: 0.8 }, 41, true],
    ['低于阈值 ⇒ 保留建议但不接受', { case_id: 41, confidence: 0.79 }, 41, false],
    ['模型回 0 ⇒ 不采纳，保持歧义', { case_id: 0, confidence: 0.99 }, null, false],
    ['模型编造不存在 id ⇒ 拒绝', { case_id: 999, confidence: 0.95 }, null, false],
    ['字符串数字 id 可接受', { case_id: '41', confidence: 0.9 }, 41, true],
    ['confidence 超界钳到 1', { case_id: 41, confidence: 5 }, 41, true],
    ['confidence 负数钳到 0', { case_id: 41, confidence: -3 }, 41, false],
    ['confidence 非数字 ⇒ 0', { case_id: 41, confidence: '很高' }, 41, false],
  ])('%s', (_n, data, expectCaseId, expectAccepted) => {
    const { result, accepted } = interpretLlmMatch(7, data as Record<string, unknown>, candidates, 11);
    expect(result.caseId).toBe(expectCaseId);
    expect(accepted).toBe(expectAccepted);
    if (expectCaseId !== null) {
      // 未达阈值也保留建议：reason 仍是 llm_judgment（第三层据此展示「建议关联到 X（n%）」）
      expect(result.reason).toBe('llm_judgment');
    } else {
      expect(result.reason).toBe('ambiguous');
      expect(result.confidence).toBe(0);
    }
  });

  it('阈值常量与设计一致（0.8）', () => {
    expect(LLM_AUTO_LINK_THRESHOLD).toBe(0.8);
  });

  it('模型理由被截断到 200 字（不进 court_match_reason 列，只回给调用方）', () => {
    const { modelReason } = interpretLlmMatch(
      1,
      { case_id: 41, confidence: 0.9, reason: '理'.repeat(500) },
      candidates,
      11,
    );
    expect(modelReason.length).toBe(200);
  });
});

/* ================================================================== */
/* D. 编排：runCourtPhoneMatch / matchByLLM                            */
/* ================================================================== */

describe('D15-2 · runCourtPhoneMatch（第一层 + 第二层）', () => {
  it('未配 AI key ⇒ 只跑第一层，llm_skipped_no_key=true，且零触网', async () => {
    const courtId = mkCourt();
    mkCase(courtId);
    mkCase(courtId);
    mkPhone(courtId, '13800138010', { verified: true });
    mkRecording('13800138010', { asrText: '张三说开庭' });

    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const report = await runCourtPhoneMatch({
      dbPath: dbFile,
      config: { apiUrl: 'https://example.invalid/v1/chat/completions', apiKey: '', model: 'm' },
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(report.llm_skipped_no_key).toBe(true);
    expect(report.llm_queued).toBe(1);
    expect(report.llm_succeeded).toBe(0);
    expect(report.matched).toBe(0);
    expect(report.ambiguous).toBe(1);
  });

  it('配 key + 模型达阈值 ⇒ 自动关联，写 llm_judgment/confidence', async () => {
    const courtId = mkCourt();
    const a = mkCase(courtId);
    const b = mkCase(courtId);
    mkPhone(courtId, '13800138011', { verified: true });
    const rec = mkRecording('13800138011', { summary: '张三的案件下周开庭' });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({ case_id: a, confidence: 0.93, reason: '提到了张三' }),
              },
            },
          ],
        }),
        text: async () => '',
      })),
    );

    const report = await runCourtPhoneMatch({
      dbPath: dbFile,
      config: { apiUrl: 'https://example.invalid/v1/chat/completions', apiKey: 'k', model: 'm' },
    });

    expect(report.llm_succeeded).toBe(1);
    expect(report.matched).toBe(1);
    expect(report.ambiguous).toBe(0);
    const row = recRow(rec);
    expect(row.case_id).toBe(a);
    expect(row.case_id).not.toBe(b);
    expect(row.court_match_reason).toBe('llm_judgment');
    expect(row.court_match_confidence).toBeCloseTo(0.93, 5);
  });

  it('模型未达阈值 ⇒ 保留建议（case_id+confidence 落库，仍在 ambiguous 计数内）', async () => {
    const courtId = mkCourt();
    const a = mkCase(courtId);
    mkCase(courtId);
    mkPhone(courtId, '13800138012', { verified: true });
    const rec = mkRecording('13800138012', { summary: '不太确定的通话' });

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: JSON.stringify({ case_id: a, confidence: 0.55 }) } }],
        }),
        text: async () => '',
      })),
    );

    const report = await runCourtPhoneMatch({
      dbPath: dbFile,
      config: { apiUrl: 'https://example.invalid/v1/chat/completions', apiKey: 'k', model: 'm' },
    });

    expect(report.matched).toBe(0);
    expect(report.ambiguous).toBe(1);
    const row = recRow(rec);
    expect(row.case_id).toBe(a);
    expect(row.court_match_confidence).toBeCloseTo(0.55, 5);

    // 第三层读口：未达阈值 ⇒ resolved=false（UI 给确认入口）
    const sug = getMatchSuggestion(rec, dbFile);
    expect(sug?.resolved).toBe(false);
  });

  it('无转写的歧义条目不送模型（不烧额度）', async () => {
    const courtId = mkCourt();
    mkCase(courtId);
    mkCase(courtId);
    mkPhone(courtId, '13800138013', { verified: true });
    mkRecording('13800138013', { asrText: null, summary: null });

    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const report = await runCourtPhoneMatch({
      dbPath: dbFile,
      config: { apiUrl: 'https://example.invalid/v1/chat/completions', apiKey: 'k', model: 'm' },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(report.llm_queued).toBe(1);
    expect(report.ambiguous).toBe(1);
  });

  it('请求失败不阻塞其余条目（failed 计数，行保持歧义）', async () => {
    const courtId = mkCourt();
    const a = mkCase(courtId);
    mkCase(courtId);
    mkPhone(courtId, '13800138014', { verified: true });
    const bad = mkRecording('13800138014', { summary: '第一条' });
    mkRecording('13800138014', { summary: '第二条' });

    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        call += 1;
        if (call === 1) return { ok: false, status: 500, text: async () => 'boom', json: async () => ({}) };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{ message: { content: JSON.stringify({ case_id: a, confidence: 0.9 }) } }],
          }),
          text: async () => '',
        };
      }),
    );

    const report = await runCourtPhoneMatch({
      dbPath: dbFile,
      config: { apiUrl: 'https://example.invalid/v1/chat/completions', apiKey: 'k', model: 'm' },
    });
    expect(report.llm_failed).toBe(1);
    expect(report.llm_succeeded).toBe(1);
    // 失败那条保持原状（仍歧义）
    expect(recRow(bad).court_match_reason).toBe('ambiguous');
  });

  it('matchByLLM 无候选时不触网（法院已无在办案件）', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const out = await matchByLLM(
      [{ recordingId: 1, courtPhoneId: null, transcript: 'x', candidates: [] }],
      { apiUrl: 'https://example.invalid', apiKey: 'k', model: 'm' },
      dbFile,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(out.results[0].reason).toBe('ambiguous');
  });

  it('buildLlmPending 排除不存在的录音且带出转写优先级（summary 优先于 asr）', async () => {
    const courtId = mkCourt();
    mkCase(courtId);
    mkCase(courtId);
    mkPhone(courtId, '13800138015', { verified: true });
    const rec = mkRecording('13800138015', { asrText: '整片转写', summary: '纪要文本' });

    const pending = buildLlmPending([rec, 999999], dbFile);
    expect(pending).toHaveLength(1);
    expect(pending[0].transcript).toBe('纪要文本');
    expect(pending[0].candidates.length).toBe(2);
  });
});

/* ================================================================== */
/* E. 第三层：人工确认                                                  */
/* ================================================================== */

describe('D15-2 · confirmManualMatch（第三层）', () => {
  it('写 case_id + confidence=1.0 + manual_confirm', () => {
    const courtId = mkCourt();
    const a = mkCase(courtId);
    const rec = mkRecording('13900000001');

    const r = confirmManualMatch(rec, a, dbFile);
    expect(r.ok).toBe(true);
    const row = recRow(rec);
    expect(row.case_id).toBe(a);
    expect(row.court_match_confidence).toBe(1);
    expect(row.court_match_reason).toBe('manual_confirm');
  });

  it('人工确认后 getMatchSuggestion.resolved=true', () => {
    const courtId = mkCourt();
    const a = mkCase(courtId);
    const rec = mkRecording('13900000002');
    confirmManualMatch(rec, a, dbFile);
    expect(getMatchSuggestion(rec, dbFile)?.resolved).toBe(true);
  });

  it('案件不存在 ⇒ 失败信封，零写入', () => {
    const rec = mkRecording('13900000003');
    const r = confirmManualMatch(rec, 999999, dbFile);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('案件不存在');
    expect(recRow(rec).case_id).toBeNull();
  });

  it('录音不存在 ⇒ 失败信封', () => {
    const courtId = mkCourt();
    const a = mkCase(courtId);
    const r = confirmManualMatch(999999, a, dbFile);
    expect(r.ok).toBe(false);
    expect((r as { error: string }).error).toBe('录音不存在');
  });

  it.each([[0, 1], [1, 0], [-1, 5], [1.5, 2]])('非法参数 (%s,%s) ⇒ 失败信封', (rid, cid) => {
    const r = confirmManualMatch(rid as number, cid as number, dbFile);
    expect(r.ok).toBe(false);
  });
});

/* ================================================================== */
/* F. 接线五层对表                                                      */
/* ================================================================== */

describe('D15-2 · IPC 接线对表（缺一层即静默失效）', () => {
  const MAIN = readSrc('src/main.js');
  const PRELOAD = readSrc('src/preload.js');
  const TYPES = readSrc('src/types.d.ts');

  const CHANNELS = [
    ['callAudio:matchCourtPhones', 'runCourtPhoneMatch', 'callAudioMatchCourtPhones'],
    ['callAudio:getMatchSuggestion', 'getMatchSuggestion', 'callAudioGetMatchSuggestion'],
    ['callAudio:confirmMatch', 'confirmManualMatch', 'callAudioConfirmMatch'],
  ] as const;

  it.each(CHANNELS)('%s：main.js 注册 + 动态 import 引擎函数', (channel, fn) => {
    const idx = MAIN.indexOf(`ipcMain.handle('${channel}'`);
    expect(idx, `main.js 缺 ${channel}`).toBeGreaterThan(-1);
    const body = MAIN.slice(idx, MAIN.indexOf('\n});', idx));
    expect(body).toContain(`await import('./callAudio/courtPhoneMatcher')`);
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

  it('注册点薄转发：handler 体内零 SQL / 零归一调用', () => {
    for (const [channel] of CHANNELS) {
      const idx = MAIN.indexOf(`ipcMain.handle('${channel}'`);
      const body = MAIN.slice(idx, MAIN.indexOf('\n});', idx));
      expect(body).not.toMatch(/call_recordings|court_numbers|normalizePhoneNumber|\.prepare\(/);
    }
  });

  it('引擎模块自身零域表/录音表 SQL（白名单不扩）', () => {
    const src = readSrc('src/callAudio/courtPhoneMatcher.ts');
    const stripped = src
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
    for (const table of ['court_numbers', 'case_court', 'court', 'case_number', 'call_recordings']) {
      expect(
        new RegExp(`\\b(?:FROM|INTO|UPDATE|JOIN|TABLE)\\s+${table}\\b`, 'i').test(stripped),
        `引擎不得直接写 ${table} 的 SQL`,
      ).toBe(false);
    }
  });

  it('countRecordingsWithLink 可用（诊断口，不挂 IPC）：数的是「已归案」', () => {
    x('DELETE FROM call_recordings');
    const courtId = mkCourt();
    const a = mkCase(courtId);
    const rec = mkRecording('13900000004');
    expect(countRecordingsWithLink(dbFile)).toBe(0);
    confirmManualMatch(rec, a, dbFile);
    // 与预筛排除谓词同口径（case_id IS NOT NULL）——phone_id 为空也算已归案
    expect(countRecordingsWithLink(dbFile)).toBe(1);
  });
});
