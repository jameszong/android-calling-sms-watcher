/**
 * T7a-sync-cursor 手动「同步历史」增量化（date 水位游标），三层各钉一件事：
 *  a) **纯函数**：重叠窗常量 SYNC_CURSOR_OVERLAP_MS 单一出处、maxDate 提取唯一出口
 *     phaseMaxDate 的各形态、recordSyncCompletion 逐类附带 lastMaxDate（写位谓词不变）；
 *  b) **真临时库**：deviceRepository.upsertSyncState 的 last_max_date CASE
 *     「只进不退」（NULL 分支必须显式——标量 MAX(a,NULL) 整体 NULL 的陷阱不许犯）；
 *  c) **真 SyncManager + 假 exec**：有游标才拼 `--where 'date > 游标-重叠窗'`、
 *     无游标/非法游标退回现状全量；阶段 summary.maxDate = 假响应最大 date；
 *     queryFailed / 全部缺 date ⇒ maxDate null。
 *
 * （d）deviceMonitor.syncAllHistory 的游标组装见 syncCursorWiring.test.ts
 * ——那边必须 mock SyncManager 才能捕获构造入参，与本文件的真 SyncManager 互斥。
 *
 * 库与假 exec 的来源模式同 test/deviceIdentity/syncCanonical.test.ts
 * （vi.mock('electron') 指到本次专属临时目录 + setTestDbPath；严禁打开生产库）。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-sync-cursor-'));
const CANON = 'android:R5CN90784DH';
const USB = 'R5CN90784DH';

/** 假 adb 输出用的设备原始 date（epoch ms）：d2 > d1，重叠窗 = 600000 */
const D1 = 1767323000000;
const D2 = 1767323045000;

const adbState = vi.hoisted(() => ({
  commands: [] as string[],
  rowsByUri: new Map<string, string>(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

// 真实 child_process.exec 带 util.promisify.custom（syncManager.runShellCommand 按
// {stdout,stderr} 解构），mock 必须挂同一个 well-known symbol（同 syncCanonical.test.ts）。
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

import { setTestDbPath, openDb } from '../../src/db/connection.js';
import { getSyncState, upsertSyncState } from '../../src/deviceIdentity/deviceRepository.js';
import {
  SYNC_CURSOR_OVERLAP_MS,
  phaseMaxDate,
  recordSyncCompletion,
  type SyncStateStore,
} from '../../src/deviceIdentity/syncWatermark.js';

// @ts-expect-error TS7016 database.js 无类型声明（src/*.js 不在 tsconfig.include 内）
const dbMod: { initDb: () => void } = await import('../../src/database.js');
// @ts-expect-error TS7016 syncManager.js 同上
const syncMod: { SyncManager: new (arg: unknown) => any } = await import('../../src/syncManager.js');

setTestDbPath(path.join(tmpDir, 'android_monitor.db'));

const CALL_ROWS = [
  `Row: 0 _id=101, date=${D1}, type=1, number=13800000001, duration=3`,
  `Row: 1 _id=102, date=${D2}, type=1, number=13800000002, duration=9`,
].join('\n');
const SMS_ROWS = [
  `Row: 0 _id=7, date=${D1}, type=1, address=13800000001, body=第一条`,
  `Row: 1 _id=8, date=${D2}, type=1, address=13800000002, body=第二条`,
].join('\n');
const MMS_HEADER_ROWS = [
  `Row: 0 _id=55, sub=法院文书, date=${D2}, msg_box=1`,
].join('\n');

function setRows(entries: Array<[string, string]>) {
  adbState.rowsByUri.clear();
  for (const [uri, row] of entries) adbState.rowsByUri.set(uri, row);
}

/** legacy options 形态（serial 冻结）+ 可选 cursors：本卡只测查询与 maxDate，不涉 canonical 两列 */
function cursorManager(cursors?: unknown) {
  return new syncMod.SyncManager({ serial: USB, ...(cursors !== undefined ? { cursors } : {}) });
}

beforeAll(() => {
  dbMod.initDb();
  dbMod.initDb(); // 建表/迁移幂等（last_max_date 的 ALTER 也被重复执行覆盖）
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  adbState.commands.length = 0;
  adbState.rowsByUri.clear();
  const db = openDb();
  db.exec('DELETE FROM calls; DELETE FROM sms; DELETE FROM mms; DELETE FROM device_sync_state;');
  db.close();
});

// ---------------------------------------------------------------------------
// a) 纯函数：重叠窗常量 / phaseMaxDate / recordSyncCompletion 附带 lastMaxDate
// ---------------------------------------------------------------------------
describe('T7a 游标纯函数（单一出处）', () => {
  it('SYNC_CURSOR_OVERLAP_MS = 10 分钟（唯一出处，SyncManager 拼 --where 引用它）', () => {
    expect(SYNC_CURSOR_OVERLAP_MS).toBe(600000);
  });

  const maxDateCases: Array<[string, unknown, number | null]> = [
    ['数字照常返回', { maxDate: 123 }, 123],
    ['maxDate null', { maxDate: null }, null],
    ['maxDate 缺省', {}, null],
    ['phase 非对象（字符串）', 'x', null],
    ['phase null', null, null],
    ['phase undefined', undefined, null],
    ['负数拒绝（-5）', { maxDate: -5 }, null],
    ['非整数拒绝（1.5）', { maxDate: 1.5 }, null],
    ['数字字符串拒绝', { maxDate: '1767323045000' }, null],
    ['数组不算对象', [{ maxDate: 1 }], null],
    ['0 是合法水位（边界）', { maxDate: 0 }, 0],
  ];
  for (const [name, phase, expected] of maxDateCases) {
    it(`phaseMaxDate：${name} ⇒ ${String(expected)}`, () => {
      expect(phaseMaxDate(phase)).toBe(expected);
    });
  }

  it('recordSyncCompletion：completed 类附带 lastMaxDate（maxDate 缺失 ⇒ null 不覆盖存量），queryFailed 类不写', () => {
    const writes: Array<[string, string, { completed?: boolean; lastMaxDate?: number | null }]> = [];
    const store: SyncStateStore = {
      getSyncState: () => null,
      upsertSyncState: (canonicalId, dataType, input) => {
        writes.push([canonicalId, dataType, input]);
      },
      listTransports: () => [],
    };
    const summary = {
      calls: { inserted: 2, skipped: 1, queryFailed: false, maxDate: D2 },
      sms: { inserted: 0, skipped: 0, pdfCount: 0, queryFailed: false }, // 无 maxDate ⇒ null
      mms: { inserted: 0, skipped: 0, queryFailed: true }, // 失败类：一个字段都不写
    };
    expect(recordSyncCompletion(store, CANON, summary)).toEqual(['calls', 'sms']);
    expect(writes).toEqual([
      [CANON, 'calls', { completed: true, lastMaxDate: D2 }],
      [CANON, 'sms', { completed: true, lastMaxDate: null }],
    ]);
  });

  it('recordSyncCompletion：cancelled / error / 非对象 summary ⇒ 全不写（谓词不因游标改动分叉）', () => {
    const writes: unknown[] = [];
    const store: SyncStateStore = {
      getSyncState: () => null,
      upsertSyncState: (_c, _t, input) => {
        writes.push(input);
      },
      listTransports: () => [],
    };
    const base = { calls: { inserted: 1, skipped: 0, queryFailed: false, maxDate: D2 } };
    expect(recordSyncCompletion(store, CANON, { ...base, cancelled: true })).toEqual([]);
    expect(recordSyncCompletion(store, CANON, { ...base, error: 'adb failed' })).toEqual([]);
    expect(recordSyncCompletion(store, CANON, null)).toEqual([]);
    expect(recordSyncCompletion(store, CANON, 'nope')).toEqual([]);
    expect(writes).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// b) 真临时库：last_max_date 的 upsert 合并语义（只进不退）
// ---------------------------------------------------------------------------
describe('device_sync_state.last_max_date upsert（真临时库，只进不退）', () => {
  const CUR_A = D1;
  const CUR_B = D2;

  it('首写 NULL → 再写数值；NULL 存量 + 非空 incoming → 取 incoming', () => {
    upsertSyncState(CANON, 'calls', { lastMaxDate: null });
    expect(getSyncState(CANON, 'calls')?.last_max_date).toBeNull();
    upsertSyncState(CANON, 'calls', { lastMaxDate: CUR_A });
    expect(getSyncState(CANON, 'calls')?.last_max_date).toBe(CUR_A);
  });

  it('存量非空 + incoming NULL（显式 null 或不带字段）⇒ 保留存量（recordSyncCompletion 的 null 不许清位）', () => {
    upsertSyncState(CANON, 'calls', { lastMaxDate: CUR_A });
    upsertSyncState(CANON, 'calls', { lastMaxDate: null });
    expect(getSyncState(CANON, 'calls')?.last_max_date).toBe(CUR_A);
    // 只写 completed 不带上 lastMaxDate（水位刷写最常见形态）同样不得清位
    upsertSyncState(CANON, 'calls', { completed: true });
    expect(getSyncState(CANON, 'calls')?.last_max_date).toBe(CUR_A);
    expect(getSyncState(CANON, 'calls')?.completed_at).toBeTruthy();
  });

  it('存量 x + incoming y>x → y；存量 y + incoming x<y → y（只进不退）', () => {
    upsertSyncState(CANON, 'sms', { lastMaxDate: CUR_A });
    upsertSyncState(CANON, 'sms', { lastMaxDate: CUR_B });
    expect(getSyncState(CANON, 'sms')?.last_max_date).toBe(CUR_B);
    upsertSyncState(CANON, 'sms', { lastMaxDate: CUR_A });
    expect(getSyncState(CANON, 'sms')?.last_max_date).toBe(CUR_B);
  });

  it('非法 incoming（负数/非整数/非数字）归一 NULL ⇒ 不破坏存量（与 last_android_id 同式）', () => {
    upsertSyncState(CANON, 'mms', { lastMaxDate: CUR_A });
    upsertSyncState(CANON, 'mms', { lastMaxDate: -5 });
    upsertSyncState(CANON, 'mms', { lastMaxDate: 1.5 });
    expect(getSyncState(CANON, 'mms')?.last_max_date).toBe(CUR_A);
  });

  it('逐类独立：calls 的游标不影响 sms', () => {
    upsertSyncState(CANON, 'calls', { lastMaxDate: CUR_A });
    expect(getSyncState(CANON, 'sms')).toBeNull();
    expect(getSyncState(CANON, 'calls')?.last_max_date).toBe(CUR_A);
  });
});

// ---------------------------------------------------------------------------
// c) 真 SyncManager + 假 exec：--where 构造与阶段 maxDate
// ---------------------------------------------------------------------------
describe('SyncManager 游标查询（真 SyncManager + 假 exec）', () => {
  it('有游标：命令含 --where \'date > 游标-600000\' 且保留 --sort date ASC；maxDate=假响应最大 date', async () => {
    setRows([['content://call_log/calls', CALL_ROWS]]);
    const summary = await cursorManager({ calls: D2 }).syncCalls();

    const cmd = adbState.commands.find((c) => c.includes('content://call_log/calls'))!;
    expect(cmd).toContain(`--where 'date > ${D2 - SYNC_CURSOR_OVERLAP_MS}'`);
    expect(cmd).toContain("--sort 'date ASC'");
    expect(summary.queryFailed).toBe(false);
    expect(summary.inserted).toBe(2);
    expect(summary.maxDate).toBe(D2);
  });

  it('游标 0（边界，≥0 整数即生效）：--where 仍拼出（窗口为负也照拼，交由设备侧过滤）', async () => {
    setRows([['content://call_log/calls', CALL_ROWS]]);
    await cursorManager({ calls: 0 }).syncCalls();
    const cmd = adbState.commands.find((c) => c.includes('content://call_log/calls'))!;
    expect(cmd).toContain(`--where 'date > ${-SYNC_CURSOR_OVERLAP_MS}'`);
  });

  it('无游标 / 游标 null / 非法游标 ⇒ 现状全量：命令不含 --where，但 maxDate 照常上报', async () => {
    setRows([['content://call_log/calls', CALL_ROWS]]);
    for (const cursors of [undefined, { calls: null }, { calls: 'abc' }, { calls: 1.5 }, { calls: -1 }]) {
      adbState.commands.length = 0;
      const summary = await cursorManager(cursors).syncCalls();
      const cmd = adbState.commands.find((c) => c.includes('content://call_log/calls'))!;
      expect(cmd, JSON.stringify(cursors)).not.toContain('--where');
      expect(cmd).toContain("--sort 'date ASC'");
      expect(summary.maxDate).toBe(D2);
    }
  });

  it('legacy 字符串构造形态不变：全量、无 --where', async () => {
    setRows([['content://call_log/calls', CALL_ROWS]]);
    const legacy = new syncMod.SyncManager(USB);
    const summary = await legacy.syncCalls();
    expect(adbState.commands[0]).not.toContain('--where');
    expect(summary.maxDate).toBe(D2);
  });

  it('行有但全部缺/坏 date ⇒ maxDate null（查询本身成功 ⇒ queryFailed false）', async () => {
    setRows([
      [
        'content://call_log/calls',
        ['Row: 0 _id=201, type=1, number=13800000003, duration=1', `Row: 1 _id=202, date=abc, type=1, number=13800000004, duration=2`].join('\n'),
      ],
    ]);
    const summary = await cursorManager().syncCalls();
    expect(summary.queryFailed).toBe(false);
    expect(summary.inserted).toBe(2);
    expect(summary.maxDate).toBeNull();
  });

  it('queryFailed 各分支 ⇒ maxDate null：无通道', async () => {
    const noChannel = new syncMod.SyncManager({ serial: null, cursors: { calls: D2 } });
    expect(await noChannel.syncCalls()).toEqual({
      inserted: 0,
      skipped: 0,
      queryFailed: true,
      maxDate: null,
    });
  });

  it('queryFailed：空响应 ⇒ maxDate null', async () => {
    setRows([]); // 任何命令都回空串
    const summary = await cursorManager({ calls: D2 }).syncCalls();
    expect(summary.queryFailed).toBe(true);
    expect(summary.maxDate).toBeNull();
  });

  it('查到 0 行（响应非空但无 Row: 行）⇒ queryFailed false 且 maxDate null（不写游标、位照写）', async () => {
    setRows([['content://call_log/calls', 'No entries found, matching 0 rows']]);
    const summary = await cursorManager({ calls: D2 }).syncCalls();
    expect(summary.queryFailed).toBe(false);
    expect(summary.maxDate).toBeNull();
  });

  it('sms 阶段：游标只对 sms 生效（calls 不受牵连）；maxDate 来自 SMS 行', async () => {
    setRows([
      ['content://call_log/calls', CALL_ROWS],
      ['content://sms ', SMS_ROWS],
    ]);
    const manager = cursorManager({ sms: D1 });
    const summary = await manager.syncAll();

    const smsCmd = adbState.commands.find((c) => c.includes('--uri content://sms '))!;
    expect(smsCmd).toContain(`--where 'date > ${D1 - SYNC_CURSOR_OVERLAP_MS}'`);
    // P2 投影单源：真 sync 命令串逐字不变（常量替换不改输出；body 必为末列）。
    expect(smsCmd).toContain('--projection _id:date:type:address:body');
    const callCmd = adbState.commands.find((c) => c.includes('content://call_log/calls'))!;
    expect(callCmd).not.toContain('--where');

    expect(summary.calls.maxDate).toBe(D2);
    expect(summary.sms.maxDate).toBe(D2);
    expect(summary.sms.inserted).toBe(2);
  });

  it('mms 阶段：header 查询带 --where；maxDate 取 header 原始 date（_rawDate 不入 mms 表）', async () => {
    setRows([['--projection _id:sub', MMS_HEADER_ROWS]]);
    const summary = await cursorManager({ mms: D1 }).syncMms();
    const cmd = adbState.commands.find((c) => c.includes('content query --uri content://mms '))!;
    expect(cmd).toContain(`--where 'date > ${D1 - SYNC_CURSOR_OVERLAP_MS}'`);
    expect(summary.maxDate).toBe(D2);

    const db = openDb();
    try {
      const cols = db.prepare('PRAGMA table_info(mms)').all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === '_rawDate')).toBe(false);
    } finally {
      db.close();
    }
  });
});

// ---------------------------------------------------------------------------
// d) 2026-11-27 长短信：parseSmsLogs 改走共享解析器的接线（多块/多行 body）
// ---------------------------------------------------------------------------
describe('SyncManager.parseSmsLogs 多行 body（共享解析器接线）', () => {
  it('多块多行 CRLF：全部块映射，content 保留内部换行且归一 LF', () => {
    const rows = [
      `Row: 0 _id=7, date=${D1}, type=1, address=13800000001, body=甲一`,
      '甲二',
      `Row: 1 _id=8, date=${D2}, type=2, address=13800000002, body=乙一`,
      '乙二',
      '乙三',
    ].join('\r\n');
    const records = cursorManager().parseSmsLogs(rows, USB);

    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      time: new Date(D1).toISOString(),
      direction: '接收',
      number: '13800000001',
      content: '甲一\n甲二',
      device_id: USB,
      android_id: '7',
      _rawDate: D1,
    });
    expect(records[1]).toMatchObject({
      direction: '发送',
      number: '13800000002',
      content: '乙一\n乙二\n乙三',
      android_id: '8',
      _rawDate: D2,
    });
  });

  it('缺 type 的块仍映射（旧 fallback 口径收编）；缺 date/address 的脏块跳过', () => {
    // P2 边界签名（2026-11-27）：行首 Row: N 必须同带 _id= 与 date= 才是新块。
    // 缺 date 的伪行放在**首个真块之前** ⇒ 不成立块首、整体忽略（若放在真块之后，
    // 会被按契约并入前一块的 body —— 这是「正文里的 Row: 9 伪行不切块」的代价，
    // 真实 provider 输出 date 恒在，不会触达该退化路径）。
    const rows = [
      `Row: 0 _id=10, type=1, address=13800000002, body=缺日期`,
      `Row: 1 _id=9, date=${D1}, address=13800000001, body=无类型`,
      `Row: 2 _id=11, date=${D2}, type=1, body=缺号码`,
    ].join('\n');
    const records = cursorManager().parseSmsLogs(rows, USB);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      number: '13800000001',
      content: '无类型',
      android_id: '9',
      _rawDate: D1,
    });
  });

  it('旧单行夹具 @SMS_ROWS 形状零变化（2 条、正文原样、_rawDate 正确）', () => {
    const records = cursorManager().parseSmsLogs(SMS_ROWS, USB);
    expect(records.map((r: any) => r.content)).toEqual(['第一条', '第二条']);
    expect(records.map((r: any) => r._rawDate)).toEqual([D1, D2]);
    expect(records.map((r: any) => r.direction)).toEqual(['接收', '接收']);
  });

  // 2026-11-27 复审收口 P2：历史同步保持旧 fallback 口径——缺 body= 不丢行，content ''。
  // （实时监控 parseSmsLog 相反：缺 body ⇒ null 下轮重试，两者语义有意不同。）
  it('缺 body= ⇒ content ""（不丢行）；有 body 的块不受影响', () => {
    const rows = [
      `Row: 0 _id=21, date=${D1}, type=1, address=13800000001`,
      `Row: 1 _id=22, date=${D2}, type=1, address=13800000002, body=有正文`,
    ].join('\n');
    const records = cursorManager().parseSmsLogs(rows, USB);
    expect(records).toHaveLength(2);
    expect(records[0].content).toBe('');
    expect(records[0].android_id).toBe('21');
    expect(records[1].content).toBe('有正文');
  });
});
