/**
 * T7b-sync-yield — 历史同步批间让出 + progress 限频（窗口假死修复；零真机/零网络/零真库）。
 *
 * 卡面授权：本文件对 database.js 整体用假件（批函数只记录调用长度/推进假时钟），
 * 以便纯观察循环行为；vi.mock 按文件生效，与 syncCursor/syncCanonical 的真库测试互不影响。
 *
 * 钉住四件事：
 *  a) **让出**：批 1 期间排队的 setImmediate 探针必须先于批 2 执行 ⇒ 批边界跨过了
 *     宏任务（事件循环不再被连续同步批插入堵死；旧代码零让出时探针全部挤到循环后）。
 *  b) **sms 无 100ms sleep**：真实墙钟 2 批 <100ms 且 _sleep 一次未调；对照 **mms
 *     Phase 2 的 200ms 保留**（那是每轮 addr+parts+附件的真实设备 IO 节流）。
 *  c) **限频**：假时钟每批 100ms × 10 批 ⇒ 批帧 ≤4（首帧+1~2 中间帧+终帧）；每批
 *     300ms（>250）⇒ 批批都发；首帧（current:0,total=N）与终帧（current=total 精确值）
 *     必发；时钟冻结（0ms）⇒ 只剩首批帧+终帧。mms 明细帧同样限频、终帧必发。
 *  d) **字段完整**：被发出的实际帧 phase/current/total 齐全；sms 帧 pdfCount 存在
 *     （可 0）；mms 明细帧 detailFetch 在位。
 */
import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-sync-yield-'));
const USB = 'R5CN90784DH';
const DATE_MS = 1767323045000;

/** 假 adb 响应：按 URI 子串定制 content query 输出（同 syncCursor.test.ts 范式） */
const adbState = vi.hoisted(() => ({
  commands: [] as string[],
  rowsByUri: new Map<string, string>(),
}));

/**
 * 假件总状态：假时钟（now 注入 SyncManager）+ 批调用记录。
 * step = 每批 / 每明细的假时钟推进量（ms），由测试设置；0 = 时间冻结。
 */
const fake = vi.hoisted(() => {
  const s = {
    clock: 0,
    step: 0,
    callBatchLens: [] as number[],
    smsBatchLens: [] as number[],
    order: [] as string[],
    mmsNewRecords: [] as Array<{ id: number; androidId: number }>,
    mmsDetailCount: 0,
  };
  return {
    s,
    advance: () => {
      s.clock += s.step;
    },
    now: () => s.clock,
    reset: () => {
      s.clock = 0;
      s.step = 0;
      s.callBatchLens.length = 0;
      s.smsBatchLens.length = 0;
      s.order.length = 0;
      s.mmsNewRecords.length = 0;
      s.mmsDetailCount = 0;
    },
  };
});

vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

// child_process.exec 假件：必须挂 util.promisify.custom 同一 well-known symbol，
// 否则通用 promisify 会把裸字符串当 resolve 值（syncManager 按 {stdout,stderr} 解构）。
vi.mock('child_process', () => {
  const resolveOutput = (cmd: string): string => {
    adbState.commands.push(cmd);
    for (const [uri, row] of adbState.rowsByUri) {
      if (cmd.includes(uri)) return row;
    }
    return '';
  };
  type ExecCallback = (err: Error | null, stdout?: string, stderr?: string) => void;
  const exec = vi.fn((cmd: string, optsOrCb: unknown, maybeCb?: ExecCallback) => {
    const callback = typeof optsOrCb === 'function' ? (optsOrCb as ExecCallback) : maybeCb;
    callback?.(null, resolveOutput(cmd), '');
  });
  (exec as any)[promisify.custom] = (cmd: string) =>
    Promise.resolve({ stdout: resolveOutput(cmd), stderr: '' });
  return { exec, execFile: vi.fn(), spawn: vi.fn() };
});

vi.mock('../../src/adb.js', () => ({
  runAdbExecOut: vi.fn(async () => ({ success: false, data: null })),
  runAdbCommand: vi.fn(async () => ({ success: false, output: '' })),
  pingAdbDevice: vi.fn(async () => false),
}));

vi.mock('../../src/courtPdfDownloader.js', () => ({
  checkAndProcessCourtLinks: vi.fn(async () => []),
  extractCaseNumber: vi.fn(() => null),
  processSmsCourtLinks: vi.fn(async () => undefined),
}));

vi.mock('../../src/pusher.js', () => ({
  forwardSmsViaRules: vi.fn(async () => []),
}));

// 卡面授权的假库：只观察循环行为，不触真 SQLite（新库文件不存在 ⇒ 也绝不会打开生产库）
vi.mock('../../src/database.js', () => ({
  addCallsBatch: vi.fn((batch: Array<Record<string, unknown>>) => {
    fake.s.callBatchLens.push(batch.length);
    const n = fake.s.callBatchLens.length;
    fake.s.order.push(`batch${n}`);
    // 探针：批间若让出事件循环（setImmediate 宏任务），本回调必先于批 n+1 执行；
    // 旧代码零让出 ⇒ 所有 tick 都挤到整个 for 循环同步跑完之后。
    setImmediate(() => fake.s.order.push(`tick${n}`));
    fake.advance();
    return { inserted: batch.length, skipped: 0, newRecords: [] };
  }),
  addSmsBatch: vi.fn((batch: Array<Record<string, unknown>>) => {
    fake.s.smsBatchLens.push(batch.length);
    const n = fake.s.smsBatchLens.length;
    fake.s.order.push(`batch${n}`);
    setImmediate(() => fake.s.order.push(`tick${n}`)); // 探针语义同 addCallsBatch
    fake.advance();
    return { inserted: batch.length, skipped: 0, newRecords: [] };
  }),
  addMmsBatch: vi.fn(() => ({
    inserted: fake.s.mmsNewRecords.length,
    skipped: 0,
    newRecords: [...fake.s.mmsNewRecords],
  })),
  addMmsAttachment: vi.fn(() => 1),
  updateMmsAttachmentFilepath: vi.fn(),
  updateMmsDetails: vi.fn(() => {
    // 明细循环的假时钟推进点：每条明细恰好一次 updateMmsDetails
    fake.s.mmsDetailCount += 1;
    fake.advance();
  }),
}));

// @ts-expect-error TS7016 syncManager.js 无类型声明（src/*.js 不在 tsconfig.include 内）
const syncMod: { SyncManager: new (arg: unknown) => any } = await import('../../src/syncManager.js');

// ---------------------------------------------------------------------------
// 假设备输出
// ---------------------------------------------------------------------------

function callRows(n: number): string {
  const lines: string[] = [];
  for (let i = 0; i < n; i++) {
    lines.push(`Row: ${i} _id=${1000 + i}, date=${DATE_MS + i}, type=1, number=13800000000, duration=3`);
  }
  return lines.join('\n');
}

function smsRows(n: number): string {
  const lines: string[] = [];
  for (let i = 0; i < n; i++) {
    lines.push(`Row: ${i} _id=${i + 1}, date=${DATE_MS + i}, type=1, address=13800000000, body=第${i}条`);
  }
  return lines.join('\n');
}

function mmsHeaderRows(n: number): string {
  const lines: string[] = [];
  for (let i = 0; i < n; i++) {
    lines.push(`Row: ${i} _id=${50 + i}, sub=彩信${i}, date=${DATE_MS + i}, msg_box=1`);
  }
  return lines.join('\n');
}

const MMS_ADDR_ROW = 'Row: 0 address=13800000000, type=151, msg_box=1';
const MMS_PARTS_ROW = 'Row: 0 _id=88, mid=55, ct=text/plain, text=正文, _data=null, fn=';

function setRows(entries: Array<[string, string]>) {
  adbState.rowsByUri.clear();
  for (const [uri, row] of entries) adbState.rowsByUri.set(uri, row);
}

type ProgressEvt = Record<string, unknown>;

/**
 * 构造带假时钟的 SyncManager（options.now 注入）。realClock:true 走缺省 Date.now，
 * 用于墙钟计时测试（b 类：证明 sms 批间不再 sleep 100ms）。
 */
function makeManager(opts: { realClock?: boolean } = {}) {
  const manager = new syncMod.SyncManager(
    opts.realClock ? { serial: USB } : { serial: USB, now: fake.now },
  );
  const events: ProgressEvt[] = [];
  manager.on('progress', (p: ProgressEvt) => events.push(p));
  return { manager, events };
}

/** 批/明细循环帧（排除开场 {0,0} 与首帧 current:0） */
function loopFrames(events: ProgressEvt[]): ProgressEvt[] {
  return events.filter((e) => typeof e.current === 'number' && e.current > 0);
}

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  fake.reset();
  adbState.commands.length = 0;
  adbState.rowsByUri.clear();
});

// ---------------------------------------------------------------------------
// a) 批间让出：宏任务边界
// ---------------------------------------------------------------------------

describe('T7b 批间让出（_yieldToEventLoop）', () => {
  it('calls：批 1 排队的 setImmediate 探针先于批 2 执行 ⇒ 批边界跨宏任务（假死根因修复）', async () => {
    setRows([['content://call_log/calls', callRows(2500)]]);
    const { manager } = makeManager();
    const summary = await manager.syncCalls();

    expect(summary.inserted).toBe(2500);
    expect(fake.s.callBatchLens).toEqual([1000, 1000, 500]);
    // 完整交叠模式：每批都被一个 tick 打断（旧代码零让出 ⇒ batch,batch,batch,tick,tick,tick）
    expect(fake.s.order).toEqual(['batch1', 'tick1', 'batch2', 'tick2', 'batch3', 'tick3']);
    expect(fake.s.order.indexOf('tick1')).toBeLessThan(fake.s.order.indexOf('batch2'));
  });

  it('sms：同样批间让出（探针先于下一批执行）', async () => {
    setRows([['content://sms ', smsRows(1200)]]);
    const { manager } = makeManager();
    const summary = await manager.syncSms();

    expect(summary.inserted).toBe(1200);
    expect(fake.s.smsBatchLens).toEqual([500, 500, 200]);
    expect(fake.s.order).toEqual(['batch1', 'tick1', 'batch2', 'tick2', 'batch3', 'tick3']);
  });
});

// ---------------------------------------------------------------------------
// b) sleep 的删与留
// ---------------------------------------------------------------------------

describe('T7b sleep 口径：sms 的 100ms 移除，mms 的 200ms 保留', () => {
  it('sms 批循环不再 _sleep(100)：真实墙钟 2 批 <100ms 且 _sleep 零调用', async () => {
    setRows([['content://sms ', smsRows(1000)]]);
    const { manager } = makeManager({ realClock: true });
    const sleepSpy = vi.fn(async () => {});
    manager._sleep = sleepSpy;

    const t0 = Date.now();
    const summary = await manager.syncSms();
    const elapsed = Date.now() - t0;

    expect(summary.inserted).toBe(1000);
    expect(fake.s.smsBatchLens).toEqual([500, 500]);
    expect(sleepSpy, 'sms 批间不得再有任何 sleep（设备数据早已一次性取回）').not.toHaveBeenCalled();
    expect(elapsed, `2 批共 ${elapsed}ms，旧实现每批 sleep≥100ms`).toBeLessThan(100);
  });

  it('mms Phase 2：每条明细的 _sleep(200) 原样保留（真实设备 IO 节流）', async () => {
    setRows([
      ['content://mms ', mmsHeaderRows(3)],
      ['/addr', MMS_ADDR_ROW],
      ['content://mms/part', MMS_PARTS_ROW],
    ]);
    fake.s.mmsNewRecords = [0, 1, 2].map((i) => ({ id: i + 1, androidId: 50 + i }));
    const { manager } = makeManager();
    const sleepSpy = vi.fn(async () => {});
    manager._sleep = sleepSpy;

    await manager.syncMms();

    expect(fake.s.mmsDetailCount).toBe(3);
    expect(sleepSpy.mock.calls, '每轮明细必须仍有一次 200ms 设备节流').toEqual([[200], [200], [200]]);
  });
});

// ---------------------------------------------------------------------------
// c) progress 限频（PROGRESS_THROTTLE_MS=250，首帧/终帧必发）
// ---------------------------------------------------------------------------

describe('T7b progress 限频', () => {
  it('每批 100ms × 10 批 ⇒ 批帧 ≤4 且为 [1000,4000,7000,10000]；首帧与终帧（精确值）必发', async () => {
    setRows([['content://call_log/calls', callRows(10000)]]);
    fake.s.step = 100;
    const { manager, events } = makeManager();
    await manager.syncCalls();

    const frames = loopFrames(events);
    expect(frames.length, '10 批只应漏出 首帧+1~2 中间帧+终帧').toBeLessThanOrEqual(4);
    expect(frames.map((f) => f.current)).toEqual([1000, 4000, 7000, 10000]);
    // (a) total 首次已知的帧必发（UI 总进度依赖）
    expect(events.some((e) => e.phase === 'calls' && e.current === 0 && e.total === 10000)).toBe(true);
    // (b) 终帧：current=total 精确值，且是最后一条
    expect(events[events.length - 1]).toMatchObject({ phase: 'calls', current: 10000, total: 10000 });
  });

  it('每批 300ms（>250）⇒ 批批都发（10 批 10 帧，限频不吞正常节奏）', async () => {
    setRows([['content://call_log/calls', callRows(10000)]]);
    fake.s.step = 300;
    const { manager, events } = makeManager();
    await manager.syncCalls();

    const frames = loopFrames(events);
    expect(frames.map((f) => f.current)).toEqual([1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000, 10000]);
  });

  it('时钟冻结（每批 0ms）⇒ 只剩首批帧+终帧（洪泛防护的极端面）', async () => {
    setRows([['content://call_log/calls', callRows(10000)]]);
    fake.s.step = 0;
    const { manager, events } = makeManager();
    await manager.syncCalls();

    expect(loopFrames(events).map((f) => f.current)).toEqual([1000, 10000]);
  });

  it('mms Phase 2 明细帧同样限频（≤4）；阶段终帧精确值必发', async () => {
    setRows([
      ['content://mms ', mmsHeaderRows(10)],
      ['/addr', MMS_ADDR_ROW],
      ['content://mms/part', MMS_PARTS_ROW],
    ]);
    fake.s.mmsNewRecords = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, androidId: 50 + i }));
    fake.s.step = 100;
    const { manager, events } = makeManager();
    manager._sleep = vi.fn(async () => {}); // 不测 sleep 保留（上一用例已钉），去掉真等待

    await manager.syncMms();

    const detailFrames = events.filter((e) => e.detailFetch === true);
    expect(detailFrames.length).toBeLessThanOrEqual(4);
    expect(detailFrames.map((f) => f.current)).toEqual([1, 4, 7, 10]);
    const last = events[events.length - 1];
    expect(last).toMatchObject({ phase: 'mms', current: 10, total: 10 });
    expect(last.detailFetch, '终帧是阶段收尾帧，不带 detailFetch（现状形状不变）').toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// d) 载荷字段完整性
// ---------------------------------------------------------------------------

describe('T7b 限频后实际帧载荷字段完整', () => {
  it('sms 批帧：phase/current/total 齐全且 pdfCount 存在（已落账口径，可 0）', async () => {
    setRows([['content://sms ', smsRows(5000)]]);
    fake.s.step = 100;
    const { manager, events } = makeManager();
    await manager.syncSms();

    const frames = loopFrames(events);
    expect(frames.map((f) => f.current)).toEqual([500, 2000, 3500, 5000]);
    for (const f of frames) {
      expect(f.phase).toBe('sms');
      expect(Number.isInteger(f.current)).toBe(true);
      expect(Number.isInteger(f.total)).toBe(true);
      expect(typeof f.pdfCount).toBe('number');
      expect(f.pdfCount).toBe(0); // 假库 newRecords 为空 ⇒ 无文书事件，落账 0 但字段必须在
    }
    // 全部实际帧（含开场/首帧）不得缺 phase/current/total
    for (const e of events) {
      expect(typeof e.phase).toBe('string');
      expect(Number.isInteger(e.current)).toBe(true);
      expect(Number.isInteger(e.total)).toBe(true);
    }
  });

  it('mms 明细帧：phase/current/total 齐全且 detailFetch:true 在位', async () => {
    setRows([
      ['content://mms ', mmsHeaderRows(10)],
      ['/addr', MMS_ADDR_ROW],
      ['content://mms/part', MMS_PARTS_ROW],
    ]);
    fake.s.mmsNewRecords = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, androidId: 50 + i }));
    fake.s.step = 300; // 明细分明都发，便于逐帧查字段
    const { manager, events } = makeManager();
    manager._sleep = vi.fn(async () => {});

    await manager.syncMms();

    const detailFrames = events.filter((e) => e.detailFetch === true);
    expect(detailFrames.length).toBe(10);
    for (const f of detailFrames) {
      expect(f.phase).toBe('mms');
      expect(Number.isInteger(f.current)).toBe(true);
      expect(Number.isInteger(f.total)).toBe(true);
      expect(f.total).toBe(10);
    }
  });
});
