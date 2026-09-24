/**
 * D9-1：纪要手动编辑（`updateSummaryText`）表驱动测试 + 三层接线守卫。
 *
 * 临时 SQLite、零 electron / 零网络 / 零设备（与 callAudioDb.summary.test.ts 同基座）。
 * 钉死的契约：
 *  - 正常更新：trim 后落库、`updated_at` 按 **NOW() 本地时间字串**口径续写（不是 epoch）；
 *  - 前后空白剥掉、内部换行保留；**无 200 字上限**（任务书 §5.2 取消长度限制）；
 *  - 空内容（''/纯空白/未传/非串）⇒ `{ok:false,'纪要内容不能为空'}` 且**库内原文零改动**；
 *  - 未知/非法 id ⇒ `{ok:false,'录音不存在'}`（含 NaN——渲染层漏传 id 的现实路径）；
 *  - 只写 `summary_text`+`updated_at`：`summary_status` 等纪要状态机列与 asr 列零触碰；
 *  - 同文本重复保存 = 幂等 `ok:true`（SQLite changes 语义，不误报「录音不存在」）；
 *  - 接线：main.js 注册 `summary:update`、preload 桥、types.d.ts 声明三层在位（缺一层即红）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3-multiple-ciphers';
import { CREATE_CASES_TABLE } from '../src/db/schema.js';
import { ensureCallRecordingSchema, updateSummaryText } from '../src/db/callRecordingService.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

let tmpDir: string;
let dbFile: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sum-upd-'));
  dbFile = path.join(tmpDir, 'test.db');
  const db = new Database(dbFile);
  db.exec(CREATE_CASES_TABLE);
  ensureCallRecordingSchema(db);
  db.close();
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** 直插一条 call_recordings 行（绕业务写路径精确摆状态） */
function seed(over: Partial<Record<string, unknown>> = {}): number {
  const row = {
    device_serial: 'R5CN90784DH',
    call_start_ms: 1789090927969,
    status: 'finalized',
    keep_decision: 1,
    asr_status: 'done',
    asr_text: '甲：下周去法院拿材料。',
    summary_status: 'done',
    summary_text: 'AI 生成的原始纪要',
    summary_error: null,
    // 故意摆一个陈旧时间戳：好断言 updated_at 被真的续写（NOW() 秒级精度，同秒不可比）
    updated_at: '2000-01-01 00:00:00',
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

describe('updateSummaryText · 正常更新', () => {
  it('写入文本 + updated_at 按本地时间字串口径续写（不是 epoch）', () => {
    const id = seed();
    expect(updateSummaryText(id, '新的纪要内容', dbFile)).toEqual({ ok: true });
    const after = get(id)!;
    expect(after.summary_text).toBe('新的纪要内容');
    // 口径钉：与全表 `datetime('now','localtime')` 同形；写 Date.now() 会立刻红
    expect(String(after.updated_at)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(String(after.updated_at)).not.toBe('2000-01-01 00:00:00');
  });

  it('前后空白剥掉、内部换行与行内空格原样保留', () => {
    const id = seed();
    expect(updateSummaryText(id, '  带空白的内容  ', dbFile).ok).toBe(true);
    expect(get(id)!.summary_text).toBe('带空白的内容');

    expect(updateSummaryText(id, '\n\t第一段  留空格\n第二段\n', dbFile).ok).toBe(true);
    expect(get(id)!.summary_text).toBe('第一段  留空格\n第二段');
  });

  it('无长度上限：1500 字全量落库不截断（任务书 §5.2 取消 200 字限制）', () => {
    const id = seed();
    const long = '长'.repeat(1500);
    expect(updateSummaryText(id, `  ${long}  `, dbFile).ok).toBe(true);
    expect(get(id)!.summary_text).toBe(long);
    expect(String(get(id)!.summary_text)).toHaveLength(1500);
  });

  it('幂等：同文本重复保存仍 ok:true（changes 不因值相同而报不存在）', () => {
    const id = seed();
    expect(updateSummaryText(id, '同一份纪要', dbFile).ok).toBe(true);
    expect(updateSummaryText(id, '同一份纪要', dbFile)).toEqual({ ok: true });
    expect(get(id)!.summary_text).toBe('同一份纪要');
  });

  it('只动 summary_text + updated_at：状态机列与 asr 列零触碰', () => {
    const id = seed({ summary_status: 'done', summary_error: null });
    const before = get(id)!;
    updateSummaryText(id, '手改后的纪要', dbFile);
    const after = get(id)!;
    expect(after.summary_text).toBe('手改后的纪要');
    // 用户手改不改变「这份纪要由 AI 生成/已生成」的事实：状态归生成链路所有
    expect(after.summary_status).toBe(before.summary_status);
    expect(after.summary_error).toBe(before.summary_error);
    expect(after.asr_text).toBe(before.asr_text);
    expect(after.asr_status).toBe(before.asr_status);
    expect(after.summary_completed_at).toBe(before.summary_completed_at);
    expect(after.keep_decision).toBe(before.keep_decision);
  });
});

describe('updateSummaryText · 拒绝路径（一律 {ok:false} + 库内零改动）', () => {
  it.each([
    ['空串', ''],
    ['纯空格', '   '],
    ['换行与制表符', '\n\t  \r\n'],
    ['未传（undefined）', undefined],
    ['null', null],
    ['数字（非串入参，按空拒绝不落库）', 12345 as unknown as string],
  ])('%s → 不能为空', (_n, input) => {
    const id = seed();
    const before = get(id)!;
    const r = updateSummaryText(id, input as string, dbFile);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('不能为空');
    const after = get(id)!;
    expect(after.summary_text).toBe(before.summary_text); // 原文保留，不被空串洗掉
    expect(after.updated_at).toBe(before.updated_at); // 拒绝路径不碰时间戳
  });

  it.each([
    ['不存在的 id', 99999],
    ['id=0', 0],
    ['NaN（渲染层漏传 id 的现实路径）', NaN],
  ])('%s → 录音不存在', (_n, id) => {
    const r = updateSummaryText(Number(id), '内容', dbFile);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('不存在');
  });

  it('库文件不可用（表缺失）⇒ 收敛为 {ok:false,error} 不抛（IPC 不会变成 rejection）', () => {
    const bare = path.join(tmpDir, 'bare.db');
    new Database(bare).close(); // 空库：没有 call_recordings 表
    const r = updateSummaryText(1, '内容', bare);
    expect(r.ok).toBe(false);
    expect(typeof r.error).toBe('string');
    expect(String(r.error).length).toBeGreaterThan(0);
  });
});

describe('updateSummaryText · 三层接线在位（缺一层即红）', () => {
  const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

  it('main.js 注册 summary:update 通道（服务唯一出处=callRecordingService.updateSummaryText）', () => {
    const main = readSrc('src/main.js');
    expect(main).toContain("ipcMain.handle('summary:update'");
    expect(main).toContain("await import('./db/callRecordingService')");
  });

  it('preload.js 暴露 updateSummaryText 桥', () => {
    expect(readSrc('src/preload.js')).toContain(
      "updateSummaryText: (id, text) => ipcRenderer.invoke('summary:update', id, text)",
    );
  });

  it('types.d.ts 声明 ElectronAPI.updateSummaryText（返回 {ok,error} 信封）', () => {
    expect(readSrc('src/types.d.ts')).toMatch(
      /updateSummaryText: \(id: number, text: string\) => Promise<\{ ok: boolean; error\?: string \}>;/,
    );
  });
});
