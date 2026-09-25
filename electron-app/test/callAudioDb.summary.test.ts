/**
 * D-SUM：纪要持久层三函数表驱动测试（临时 SQLite，零 electron/网络/设备）。
 * 钉死的契约：
 *  - `updateSummary`：列级白名单局部更新、空补丁零写、未知 id 不炸；
 *  - `pendingSummaryIds`：**不区分 asr_provider**（两供应商 done 行同权）；
 *    **`none` 不在射程**（评审 P1 收口：历史 done 行不再被 boot 全量扫上传云端）、
 *    `skipped`/`done`/NULL 也不捡；前置条件（status/keep_decision/asr done/有文本）逐条钉；
 *  - `requeueStaleSummary`：只把**超期** running 收回 queued，其余一律不动；
 *  - 纪要默认开：`applySettingsDefaults({}).summaryEnabled === true`（D-SUM 裁决 1）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { CREATE_CASES_TABLE } from '../src/db/schema.js';
import {
  applySettingsDefaults,
  ensureCallRecordingSchema,
  pendingSummaryIds,
  requeueStaleSummary,
  updateSummary,
  type SummaryPatch,
} from '../src/db/callRecordingService.js';

let tmpDir: string;
let dbFile: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sum-db-'));
  dbFile = path.join(tmpDir, 'test.db');
  const db = new Database(dbFile);
  db.exec(CREATE_CASES_TABLE);
  ensureCallRecordingSchema(db);
  db.close();
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** 直插一条 call_recordings 行（绕业务写路径，精确摆状态矩阵） */
function seed(over: Partial<Record<string, unknown>> = {}): number {
  const row = {
    device_serial: 'R5CN90784DH',
    call_start_ms: 1789090927969,
    status: 'finalized',
    keep_decision: 1,
    asr_status: 'done',
    asr_text: '甲：下周去法院拿材料。',
    asr_completed_at: 100,
    summary_status: 'none',
    asr_provider: 'doubao',
    ...over,
  };
  const cols = Object.keys(row);
  const db = new Database(dbFile);
  try {
    const info = db
      .prepare(`INSERT INTO call_recordings (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
      .run(...cols.map((c) => (row as Record<string, unknown>)[c]));
    return Number(info.lastInsertRowid);
  } finally {
    db.close();
  }
}

function get(id: number): Record<string, unknown> | undefined {
  const db = new Database(dbFile, { readonly: true });
  try {
    return db.prepare('SELECT * FROM call_recordings WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
  } finally {
    db.close();
  }
}

describe('updateSummary（列级白名单局部更新）', () => {
  it('单列 / 多列 / 带时间戳：各自只写声明过的列', () => {
    const id = seed();
    const before = get(id)!;
    updateSummary(id, { summary_status: 'running', summary_requested_at: 555 }, dbFile);
    const after = get(id)!;
    expect(after.summary_status).toBe('running');
    expect(after.summary_requested_at).toBe(555);
    expect(after.summary_text).toBe(before.summary_text); // 未声明的列零触碰
    expect(after.asr_text).toBe(before.asr_text);
    // 注：NOW() 秒级精度，updated_at 变化断言同秒必翻车，不比
  });

  it('skipped 态可落（TEXT 列无 CHECK，纯枚举扩展零迁移）', () => {
    const id = seed();
    updateSummary(id, { summary_status: 'skipped', summary_error: '未配置 AI API Key' }, dbFile);
    expect(get(id)!.summary_status).toBe('skipped');
    expect(String(get(id)!.summary_error)).toContain('API Key');
  });

  it('空补丁（全 undefined）= 一行不写、updated_at 不动', () => {
    const id = seed();
    const before = get(id)!;
    updateSummary(id, {} as SummaryPatch, dbFile);
    expect(get(id)!.updated_at).toBe(before.updated_at);
  });

  it('未知 id：静默 no-op 不抛', () => {
    expect(() => updateSummary(99_999, { summary_status: 'done' }, dbFile)).not.toThrow();
  });
});

describe('pendingSummaryIds（queued/failed 才捡；不区分 provider）', () => {
  it.each([
    ['done + queued（崩溃遗留收回）', { summary_status: 'queued' }, true],
    ['done + failed（用户授权过的重试）', { summary_status: 'failed' }, true],
    ['done + none（历史存量：默认开只管新转写，不静默上传）', { summary_status: 'none' }, false],
    ['done + skipped（未配 key：不重试轰炸）', { summary_status: 'skipped' }, false],
    ['done + done（已完成）', { summary_status: 'done' }, false],
    ['done + running（别进程在做）', { summary_status: 'running' }, false],
    ['done + NULL（等价 none，也不自动上传）', { summary_status: null }, false],
    ['mimo 的 queued 行同样可见（provider 零过滤）', { summary_status: 'queued', asr_provider: 'mimo' }, true],
    ['未丢弃前置不满足：keep_decision=0', { summary_status: 'queued', keep_decision: 0 }, false],
    ['未丢弃前置不满足：status=discarded', { summary_status: 'queued', status: 'discarded' }, false],
    ['转写未完成：asr_status=running', { summary_status: 'queued', asr_status: 'running' }, false],
    ['转写空文本不出网', { summary_status: 'queued', asr_text: '  ' }, false],
  ] as Array<[string, Record<string, unknown>, boolean]>)('%s → 入选=%s', (_n, over, want) => {
    const id = seed(over);
    const ids = pendingSummaryIds(50, dbFile);
    expect(ids.includes(id)).toBe(want);
  });

  it('排序=按转写完成先后，LIMIT 截旧优先', () => {
    const a = seed({ summary_status: 'queued', asr_completed_at: 300 });
    const b = seed({ summary_status: 'queued', asr_completed_at: 100 });
    const c = seed({ summary_status: 'queued', asr_completed_at: 200 });
    expect(pendingSummaryIds(2, dbFile)).toEqual([b, c]);
    expect(pendingSummaryIds(50, dbFile)).toEqual([b, c, a]);
  });
});

describe('requeueStaleSummary（崩溃遗留 running → queued）', () => {
  it('只收超期 running；新鲜 running、其它状态一律不动', () => {
    const stale = seed({ summary_status: 'running', summary_requested_at: Date.now() - 11 * 60_000 });
    const fresh = seed({ summary_status: 'running', summary_requested_at: Date.now() });
    const nullAt = seed({ summary_status: 'running' }); // 无时间戳的 running 视为遗留（与 asr 同口径）
    const done = seed({ summary_status: 'done', summary_requested_at: Date.now() - 99 * 60_000 });
    const n = requeueStaleSummary(10 * 60_000, dbFile);
    expect(n).toBe(2); // 只收 stale 与无时间戳两行
    expect(get(stale)!.summary_status).toBe('queued');
    expect(get(nullAt)!.summary_status).toBe('queued');
    expect(get(fresh)!.summary_status).toBe('running'); // 本进程在做的不抢
    expect(get(done)!.summary_status).toBe('done');
  });

  it('重跑幂等：第二遍 0 条', () => {
    seed({ summary_status: 'running', summary_requested_at: Date.now() - 99 * 60_000 });
    expect(requeueStaleSummary(10 * 60_000, dbFile)).toBe(1);
    expect(requeueStaleSummary(10 * 60_000, dbFile)).toBe(0);
  });
});

describe('纪要默认开（D-SUM 裁决 1：无 consent 门禁，默认即 on）', () => {
  it('KV 什么都不配 ⇒ summaryEnabled=true；显式 false 才关', () => {
    expect(applySettingsDefaults({}).summaryEnabled).toBe(true);
    expect(applySettingsDefaults({ summaryEnabled: false }).summaryEnabled).toBe(false);
  });
});
