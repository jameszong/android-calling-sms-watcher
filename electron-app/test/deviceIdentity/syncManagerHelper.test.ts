/**
 * B2（辅助 APK PC 端接入，2026-11-13）：SyncManager helper 模式单测（真 SyncManager +
 * 假 database/pusher/court/helper 通道，零真机零网络）。
 *
 * 钉六面：
 *  1. sms helper：行 → batch（android_id='helper:'+_id、canonical 两列、_rawDate 供
 *     maxDate、direction/body/number 来自 mapSmsRow 形状）；queryFailed 语义
 *     （error⇒true+queryError、空集⇒false）；
 *  2. 新行增量管线与 provider 链同源（forwardSmsViaRules + processSmsCourtLinks 经
 *     planSmsIncrementTasks 派发；push 不跑——历史批量纪律）；
 *  3. 无数字 _id 的脏行丢弃（不写无溯源行）；
 *  4. calls helper：addCallsBatch 行形状（direction 呼出/未接真实、duration 格式化、
 *     recording_file null）；
 *  5. 取消/opts 透传：shouldStop 传入 helper（真分页实现据此早停）；onPage 回调可缺省；
 *  6. 零回归：不传 helper ⇒ provider 路径命令/形状逐字节不变（content://sms 照常发，
 *     helper 查询函数一次不碰）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-sync-helper-'));
const CANON = 'android:1a80ac91';
const USB = '1a80ac91';

vi.mock('electron', () => ({ app: { getPath: () => tmpDir } }));

const execState = { cmds: [] as string[] };
vi.mock('child_process', () => {
  type ExecCallback = (err: Error | null, stdout?: string, stderr?: string) => void;
  const exec = vi.fn((cmd: string, optsOrCb: unknown, maybeCb?: ExecCallback) => {
    execState.cmds.push(cmd);
    const callback = typeof optsOrCb === 'function' ? (optsOrCb as ExecCallback) : maybeCb;
    callback?.(null, '', '');
  });
  (exec as any)[promisify.custom] = (cmd: string) => {
    execState.cmds.push(cmd);
    return Promise.resolve({ stdout: '', stderr: '' });
  };
  return { exec, execFile: vi.fn(), spawn: vi.fn() };
});

vi.mock('../../src/adb.js', () => ({
  runAdbExecOut: vi.fn(async () => ({ success: false, data: null })),
  runAdbCommand: vi.fn(async () => ({ success: false, output: '' })),
}));

const dbSpy = vi.hoisted(() => ({
  addSmsBatch: vi.fn((rows: Array<Record<string, unknown>>) => ({
    inserted: rows.length,
    skipped: 0,
    newRecords: rows.map((r, i) => ({
      id: i + 1,
      content: String(r.content ?? ''),
      number: String(r.number ?? ''),
      time: (r.time as string) ?? null,
    })),
  })),
  addCallsBatch: vi.fn((rows: Array<Record<string, unknown>>) => ({ inserted: rows.length, skipped: 0 })),
  addMmsBatch: vi.fn(() => ({ inserted: 0, skipped: 0, newRecords: [] })),
  addMmsAttachment: vi.fn(() => 1),
  updateMmsAttachmentFilepath: vi.fn(),
  updateMmsDetails: vi.fn(),
}));
vi.mock('../../src/database.js', () => ({ ...dbSpy }));

const pushSpy = vi.hoisted(() => ({
  forwardSmsViaRules: vi.fn(async () => []),
}));
vi.mock('../../src/pusher.js', () => ({ ...pushSpy }));

const courtSpy = vi.hoisted(() => ({
  processSmsCourtLinks: vi.fn(async () => []),
}));
vi.mock('../../src/courtPdfDownloader.js', () => ({
  ...courtSpy,
  checkAndProcessCourtLinks: vi.fn(),
  extractCaseNumber: vi.fn(() => null),
}));

// @ts-expect-error TS7016 syncManager.js 无声明文件（同 test/deviceIdentity/syncCursor.test.ts 先例）
const syncMod: { SyncManager: new (arg: unknown) => any } = await import('../../src/syncManager.js');
const { SyncManager } = syncMod;

/** mapSmsRow 形状行（与 helperClient 导出契约逐字段同形） */
function smsRow(id: number, over: Record<string, unknown> = {}) {
  return {
    _id: String(id),
    date: '1700000000000',
    type: '1',
    number: '13800001111',
    body: `正文${id}`,
    direction: '接收',
    formatted_time: new Date(1700000000000).toISOString(),
    formatted_display_time: '2023/11/14 22:13:20',
    rawDate: 1700000000000,
    ...over,
  };
}

function callRow(id: number, over: Record<string, unknown> = {}) {
  return {
    _id: String(id),
    date: '1700000000000',
    type: '2',
    number: '13900002222',
    duration: '7',
    name: '',
    direction: '呼出',
    formatted_duration: '0:00:07',
    formatted_time: new Date(1700000000000).toISOString(),
    formatted_display_time: '2023/11/14 22:13:20',
    rawDate: 1700000000000,
    ...over,
  };
}

function makeManager(helper: Record<string, unknown> | null) {
  const options: Record<string, unknown> = {
    getSerial: () => USB,
    canonicalId: CANON,
    epoch: 3,
  };
  if (helper) options.helper = helper;
  return new SyncManager(options as never);
}

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  execState.cmds.length = 0;
  for (const fn of Object.values(dbSpy)) fn.mockClear?.();
  for (const fn of Object.values(pushSpy)) fn.mockClear?.();
  for (const fn of Object.values(courtSpy)) fn.mockClear?.();
});

describe('B2 syncSms helper 模式', () => {
  it('行入库形状：android_id=helper:N + canonical 两列 + _rawDate ⇒ summary.maxDate', async () => {
    const m = makeManager({
      querySms: vi.fn(async () => ({ rows: [smsRow(11), smsRow(12, { type: '2', direction: '发送', body: '外发内容' })], maxId: 12, pages: 1, error: null })),
    });
    const summary = await m.syncSms();
    expect(summary).toMatchObject({ inserted: 2, skipped: 0, pdfCount: 0, queryFailed: false, maxDate: 1700000000000 });
    const rows = dbSpy.addSmsBatch.mock.calls[0][0] as Array<Record<string, unknown>>;
    expect(rows.map((r) => r.android_id)).toEqual(['helper:11', 'helper:12']);
    expect(rows[0]).toMatchObject({
      physical_device_id: CANON, identity_epoch: 3, device_id: USB,
      time: new Date(1700000000000).toISOString(), direction: '接收', number: '13800001111', content: '正文11',
    });
    expect(rows[1].direction).toBe('发送'); // 发送的短信入库（B2 目标）
    expect('_rawDate' in rows[0]).toBe(true);
    // 系统 provider 命令一次不发
    expect(execState.cmds.filter((c) => c.includes('content://sms')).length).toBe(0);
  });

  it('分页早停：已收行照常入库 + queryFailed=true + queryError（不写水位由上层判定）', async () => {
    const m = makeManager({
      querySms: vi.fn(async () => ({ rows: [smsRow(11)], maxId: 11, pages: 2, error: '辅助分页达到 1000 页上限，本轮停止（可从 _id > 11 续拉）' })),
    });
    const summary = await m.syncSms();
    expect(summary.inserted).toBe(1);
    expect(summary.queryFailed).toBe(true);
    expect(String(summary.queryError)).toContain('上限');
    expect(summary.maxDate).toBe(1700000000000);
  });

  it('查询器抛错 ⇒ queryFailed=true 且零入库零崩溃', async () => {
    const m = makeManager({ querySms: vi.fn(async () => { throw new Error('boom'); }) });
    const summary = await m.syncSms();
    expect(summary).toMatchObject({ inserted: 0, skipped: 0, queryFailed: true, maxDate: null });
  });

  it('空库：0 行无 error ⇒ queryFailed=false（「确实没有」不是「没读到」）', async () => {
    const m = makeManager({ querySms: vi.fn(async () => ({ rows: [], maxId: null, pages: 1, error: null })) });
    const summary = await m.syncSms();
    expect(summary).toMatchObject({ inserted: 0, skipped: 0, queryFailed: false, maxDate: null });
    expect(dbSpy.addSmsBatch).not.toHaveBeenCalled();
  });

  it('脏行（无数字 _id）丢弃；正常行照常入库', async () => {
    const m = makeManager({
      querySms: vi.fn(async () => ({ rows: [smsRow(11), { ...smsRow(0), _id: null }], maxId: 11, pages: 1, error: null })),
    });
    const summary = await m.syncSms();
    expect(summary.inserted).toBe(1);
    const rows = dbSpy.addSmsBatch.mock.calls[0][0] as Array<Record<string, unknown>>;
    expect(rows.length).toBe(1);
    expect(rows[0].android_id).toBe('helper:11');
  });

  it('新行增量管线与 provider 链同源：forward 规则 + 法院文书都派发，push 不跑', async () => {
    const m = makeManager({
      querySms: vi.fn(async () => ({ rows: [smsRow(11, { body: '登录 https://zxfw.court.gov.cn/xxx 查看文书' })], maxId: 11, pages: 1, error: null })),
    });
    await m.syncSms();
    await flush();
    expect(pushSpy.forwardSmsViaRules).toHaveBeenCalledWith(USB, '13800001111', '登录 https://zxfw.court.gov.cn/xxx 查看文书');
    expect(courtSpy.processSmsCourtLinks).toHaveBeenCalled();
  });

  it('opts 契约透传真分页实现：shouldStop/onPage 以函数传入，全量起点 sinceId=null', async () => {
    let captured: { serial: string; sinceId: unknown; opts: { shouldStop: () => boolean; onPage: unknown } } | null = null;
    const m = makeManager({
      querySms: vi.fn(async (serial: string, sinceId: unknown, opts: { shouldStop: () => boolean; onPage: unknown }) => {
        captured = { serial, sinceId, opts };
        return { rows: [], maxId: null, pages: 0, error: null };
      }),
    });
    await m.syncSms();
    const seen = captured as unknown as { serial: string; sinceId: unknown; opts: { shouldStop: () => boolean } };
    expect(seen.serial).toBe(USB);
    expect(seen.sinceId).toBeNull();
    expect(typeof seen.opts.shouldStop).toBe('function');
    expect(seen.opts.shouldStop()).toBe(false);
    m.cancel();
    expect(seen.opts.shouldStop()).toBe(true); // 取消真的传到分页循环
  });
});

describe('B2 syncCalls helper 模式', () => {
  it('addCallsBatch 行形状与 maxDate；provider call_log 命令不发', async () => {
    const m = makeManager({
      queryCalls: vi.fn(async () => ({ rows: [callRow(21), callRow(22, { type: '3', direction: '未接', duration: '0', formatted_duration: '0:00:00', number: '' })], maxId: 22, pages: 1, error: null })),
    });
    const summary = await m.syncCalls();
    expect(summary).toMatchObject({ inserted: 2, skipped: 0, queryFailed: false, maxDate: 1700000000000 });
    const rows = dbSpy.addCallsBatch.mock.calls[0][0] as Array<Record<string, unknown>>;
    expect(rows.map((r) => r.android_id)).toEqual(['helper:21', 'helper:22']);
    expect(rows[0]).toMatchObject({ direction: '呼出', duration: '0:00:07', recording_file: null, device_id: USB, physical_device_id: CANON });
    expect(rows[1]).toMatchObject({ direction: '未接', number: '未知' }); // 空号码 ⇒ 未知（与 parseCallLogs 同口径）
    expect(execState.cmds.filter((c) => c.includes('content://call_log')).length).toBe(0);
  });

  it('error ⇒ queryFailed=true + queryError；0 行 ⇒ false', async () => {
    const m1 = makeManager({ queryCalls: vi.fn(async () => ({ rows: [callRow(21)], maxId: 21, pages: 1, error: '设备无响应或辅助查询超时' })) });
    expect(await m1.syncCalls()).toMatchObject({ inserted: 1, queryFailed: true });
    const m2 = makeManager({ queryCalls: vi.fn(async () => ({ rows: [], maxId: null, pages: 1, error: null })) });
    expect(await m2.syncCalls()).toMatchObject({ inserted: 0, queryFailed: false, maxDate: null });
  });
});

describe('B2 零回归：不传 helper ⇒ provider 路径逐字不变', () => {
  it('syncSms/syncCalls 走系统 content query 命令串（含 canonical 游标语义不缺位）', async () => {
    const m = makeManager(null);
    await m.syncSms();
    await m.syncCalls();
    const smsCmd = execState.cmds.find((c) => c.includes('content://sms'));
    const callCmd = execState.cmds.find((c) => c.includes('content://call_log/calls'));
    expect(smsCmd).toContain('--projection _id:date:type:address:body');
    expect(smsCmd).toContain("--sort 'date ASC'"); // 无游标 ⇒ 全量现状
    expect(callCmd).toContain('--projection _id:date:type:number:duration');
  });
  it('helper 键传空对象 ⇒ 两查询器都缺 ⇒ 依旧 provider 路径', async () => {
    const m = makeManager({});
    await m.syncSms();
    expect(execState.cmds.some((c) => c.includes('content://sms'))).toBe(true);
  });
  it('syncMms 永不带 helper（B1 无彩信通道）：给了 querySms/queryCalls 也不影响 mms 走 provider', async () => {
    const spy = vi.fn(async () => ({ rows: [], maxId: null, pages: 0, error: null }));
    const m = makeManager({ querySms: spy, queryCalls: spy });
    await m.syncMms();
    expect(spy).not.toHaveBeenCalled();
    expect(execState.cmds.some((c) => c.includes('content://mms'))).toBe(true);
  });
});
