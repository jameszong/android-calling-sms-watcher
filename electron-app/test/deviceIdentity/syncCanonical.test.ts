/**
 * T5c-1 SyncManager provider 化 + 逐类型 canonical 水位（卡面第 7 节，零真机零网络）。
 *
 * 三层各钉一件事：
 *  1. **命令来源**：fake child_process.exec 抓每条 adb 命令串 ⇒ 通道缺失的阶段
 *     必须 queryFailed 且**一条不带 -s 的裸 adb 都不许出现**（旧三元式的裸 adb
 *     分支已按卡面授权删除，legacy 传空 serial 同样收紧为“拒绝 + queryFailed”）；
 *  2. **写入两列**：真 database.js（临时库）⇒ batch 出来的每一行都带
 *     physical_device_id / identity_epoch，并顺带验证新部分唯一索引跨 transport 折叠；
 *  3. **水位**：真 deviceRepository + device_sync_state（临时库）⇒ 成功类写位、
 *     失败类不写、0 行写位、全位跳过、旧 KV 桥接证据跳过；并钉住
 *     「完成判定」与「写位」共用同一谓词（syncWatermark.ts 单一出处，防两套口径分叉）。
 *
 * 库的来源（严禁打开 %APPDATA% 生产库）：模式同 test/deviceIdentity/deviceRepository.test.ts
 * —— vi.mock('electron') 把 userData 指到本次专属临时目录 + setTestDbPath 指到同一文件。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-sync-canonical-'));
const CANON = 'android:R5CN90784DH';
const USB = 'R5CN90784DH';
const WIFI = '192.168.100.175:43013';

/** adbState：provider 返回值 + 抓到的命令串 + 按 URI 定制的 content query 输出 */
const adbState = vi.hoisted(() => ({
  commands: [] as string[],
  rowsByUri: new Map<string, string>(),
  serialSequence: [] as (string | null)[],
}));

vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

// 真实 child_process.exec 带 util.promisify.custom（syncManager.runShellCommand 就是
// 按 {stdout,stderr} 解构的），mock 必须挂同一个 well-known symbol，否则通用 promisify
// 会把首个成功值当 resolve 值（拿到裸字符串）。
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
  // 彩信附件走 exec-out：让它失败即可（本卡只关心命令同源，不测附件落盘）
  runAdbExecOut: vi.fn(async () => ({ success: false, data: null })),
  runAdbCommand: vi.fn(async () => ({ success: false, output: '' })),
}));

vi.mock('../../src/courtPdfDownloader.js', () => ({
  checkAndProcessCourtLinks: vi.fn(async () => []),
  extractCaseNumber: vi.fn(() => null),
  // T5-sync-relax：同步增量改走共享管线（processSmsCourtLinks），假件不下载
  processSmsCourtLinks: vi.fn(async () => undefined),
}));

// T5-sync-relax：增量转发管线假件（真 pusher 会在无 mock 的 electron 下加载，
// 且转发本身不属于本卡断言范围——规则命中由 pusher 自己的测试钉）
vi.mock('../../src/pusher.js', () => ({
  forwardSmsViaRules: vi.fn(async () => []),
}));

import { setTestDbPath, openDb } from '../../src/db/connection.js';
import * as deviceRepository from '../../src/deviceIdentity/deviceRepository.js';
import {
  SYNC_DATA_TYPES,
  bareSerialFromCanonicalId,
  completedDataTypes,
  hasLegacySyncEvidence,
  legacySyncKey,
  missingSyncTypes,
  recordSyncCompletion,
  syncSummaryCompleted,
  type SyncStateStore,
} from '../../src/deviceIdentity/syncWatermark.js';

// @ts-expect-error TS7016 database.js 无类型声明（src/*.js 不在 tsconfig.include 内）
const dbMod: { initDb: () => void } = await import('../../src/database.js');
// @ts-expect-error TS7016 syncManager.js 同上
const syncMod: { SyncManager: new (arg: unknown) => any } = await import('../../src/syncManager.js');

setTestDbPath(path.join(tmpDir, 'android_monitor.db'));

/** 生产端口的复刻（deviceMonitor.js 的 DEFAULT_SYNC_STATE_STORE 同一形状） */
const store: SyncStateStore = {
  getSyncState: (canonicalId, dataType) => deviceRepository.getSyncState(canonicalId, dataType),
  upsertSyncState: (canonicalId, dataType, input) =>
    deviceRepository.upsertSyncState(canonicalId, dataType, input),
  listTransports: (canonicalId) => deviceRepository.listTransports(canonicalId),
};

/** settings KV 端口（生产实现＝database.js 的 getSetting） */
// @ts-expect-error TS7016
const legacyKV: { getSetting: (k: string, d?: string) => string } = await import('../../src/database.js');

const CALL_ROW = 'Row: 0 _id=42, date=1767323045000, type=1, number=13800000000, duration=12';
const SMS_ROW = 'Row: 0 _id=7, date=1767323045000, type=1, address=13800000000, body=开庭通知';
const MMS_HEADER_ROW = 'Row: 0 _id=55, sub=法院文书, date=1767323045000, msg_box=1';
const MMS_ADDR_ROW = 'Row: 0 address=13800000000, type=151, msg_box=1';
const MMS_PARTS_ROW = 'Row: 0 _id=88, mid=55, ct=text/plain, text=正文, _data=null, fn=';

function rows(table: string): Array<Record<string, unknown>> {
  const db = openDb();
  try {
    return db.prepare(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

function syncStateRows(): Array<Record<string, unknown>> {
  const db = openDb();
  try {
    return db
      .prepare('SELECT data_type, completed_at FROM device_sync_state WHERE canonical_id = ?')
      .all(CANON) as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

/** 假 adb 输出：按 URI 片段返回行（provider 每次被调用消费一个 serial） */
function setRows(entries: Array<[string, string]>) {
  adbState.rowsByUri.clear();
  for (const [uri, row] of entries) adbState.rowsByUri.set(uri, row);
}

function canonicalManager(opts: {
  serials: (string | null)[];
  epoch?: number | (() => number);
  types?: string[];
  canonicalId?: string | null;
}) {
  const sequence = [...opts.serials];
  return {
    manager: new syncMod.SyncManager({
      getSerial: () => (sequence.length ? sequence.shift()! : null),
      canonicalId: opts.canonicalId === undefined ? CANON : opts.canonicalId,
      epoch: opts.epoch === undefined ? 2 : opts.epoch,
      types: opts.types,
    }),
  };
}

beforeAll(() => {
  dbMod.initDb();
  dbMod.initDb(); // 建表幂等
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  adbState.commands.length = 0;
  adbState.serialSequence.length = 0;
  adbState.rowsByUri.clear();
  const db = openDb();
  db.exec(
    'DELETE FROM calls; DELETE FROM sms; DELETE FROM mms; DELETE FROM device_sync_state; DELETE FROM device_transports; DELETE FROM devices;',
  );
  db.close();
});

// ---------------------------------------------------------------------------
// 1. provider 构造 / 裸 adb 收紧
// ---------------------------------------------------------------------------
describe('SyncManager provider 化与裸 adb 收紧', () => {
  it('provider 返回 null 的阶段：三类都 queryFailed，且一条 adb 都不发（更无裸 adb）', async () => {
    setRows([['content://call_log/calls', CALL_ROW]]);
    const { manager } = canonicalManager({ serials: [null, null, null] });
    const summary = await manager.syncAll();

    for (const type of SYNC_DATA_TYPES) {
      // sms 阶段无论成败都带 pdfCount（真实现两个早退分支都是 {inserted,skipped,pdfCount,queryFailed}）
      // T7a-sync-cursor 契约变更：每阶段另带 maxDate（失败分支 ⇒ null）。
      expect(summary[type]).toEqual(
        type === 'sms'
          ? { inserted: 0, skipped: 0, pdfCount: 0, queryFailed: true, maxDate: null }
          : { inserted: 0, skipped: 0, queryFailed: true, maxDate: null },
      );
    }
    expect(adbState.commands).toEqual([]);
    expect(rows('calls')).toHaveLength(0);
  });

  it('legacy 字符串构造（冻结 serial）行为不变；空 serial 的裸 adb 分支收紧为拒绝+queryFailed', async () => {
    setRows([['content://call_log/calls', CALL_ROW]]);
    const legacy = new syncMod.SyncManager(USB);
    const summary = await legacy.syncCalls();
    // T7a-sync-cursor：CALL_ROW date=1767323045000 ⇒ maxDate 即该值
    expect(summary).toEqual({ inserted: 1, skipped: 0, queryFailed: false, maxDate: 1767323045000 });
    expect(adbState.commands.every((c) => c.includes(`adb -s ${USB} shell`))).toBe(true);
    const call = rows('calls')[0];
    expect(call.device_id).toBe(USB);
    expect(call.physical_device_id).toBeNull(); // legacy 不写 canonical 两列（旧行为）

    adbState.commands.length = 0;
    const naked = new syncMod.SyncManager('');
    const second = await naked.syncCalls();
    expect(second).toEqual({ inserted: 0, skipped: 0, queryFailed: true, maxDate: null });
    // 改前这里会拼出 `adb shell "content query ..."`（多设备时打到别人机器）
    expect(adbState.commands).toEqual([]);
  });

  it('serial 在每个阶段开始时现取一次：calls 用 USB、sms 用 WIFI，写入 device_id 与命令同源', async () => {
    setRows([
      ['content://call_log/calls', CALL_ROW],
      ['content://sms ', SMS_ROW],
    ]);
    const { manager } = canonicalManager({ serials: [USB, WIFI, WIFI] });
    await manager.syncAll();

    const callCmd = adbState.commands.find((c) => c.includes('content://call_log/calls'))!;
    const smsCmd = adbState.commands.find((c) => c.includes('--uri content://sms '))!;
    expect(callCmd).toContain(`adb -s ${USB} shell`);
    expect(smsCmd).toContain(`adb -s ${WIFI} shell`);
    expect(adbState.commands.every((c) => /adb -s \S+ shell/.test(c))).toBe(true);
    expect(rows('calls')[0].device_id).toBe(USB);
    expect(rows('sms')[0].device_id).toBe(WIFI);
  });

  it('types 裁剪：只跑请求的阶段，summary 里没有未跑阶段的键（上层不会误写位）', async () => {
    setRows([
      ['content://call_log/calls', CALL_ROW],
      ['content://sms ', SMS_ROW],
    ]);
    const { manager } = canonicalManager({ serials: [USB], types: ['sms'] });
    const summary = await manager.syncAll();
    expect(Object.keys(summary).sort()).toEqual(['sms']);
    expect(summary.sms).toEqual({ inserted: 1, skipped: 0, pdfCount: 0, queryFailed: false, maxDate: 1767323045000 });
    expect(adbState.commands.some((c) => c.includes('call_log'))).toBe(false);
  });

  it('非法 canonicalId / epoch 异常：退回 legacy 写入，epoch 兜底 0，不写脏 physical', async () => {
    setRows([['content://call_log/calls', CALL_ROW]]);
    const bad = new syncMod.SyncManager({
      getSerial: () => USB,
      canonicalId: 'R5CN90784DH', // 不是 android:/anon: 形态
      epoch: () => {
        throw new Error('db busy');
      },
    });
    await bad.syncCalls();
    const call = rows('calls')[0];
    expect(call.physical_device_id).toBeNull();
    expect(call.identity_epoch).toBe(0);

    setRows([['content://call_log/calls', 'Row: 0 _id=43, date=1767323045000, type=1, number=13800000000, duration=12']]);
    const boom = new syncMod.SyncManager({ canonicalId: CANON, getSerial: () => USB });
    // 未给 epoch ⇒ 0；canonical 仍写两列
    // （_id 必须与上面 legacy 行不同：calls 旧唯一索引 (android_id, device_id) 会把它吞成 skipped，
    //  那样 rows[0] 读到的是裸行，与 epoch 兵底无关）
    await boom.syncCalls();
    const second = rows('calls').find((r) => String(r.android_id) === '43');
    expect(second?.physical_device_id).toBe(CANON);
    expect(second?.identity_epoch).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 2. batch 带 canonical 两列 + 跨 transport 折叠
// ---------------------------------------------------------------------------
describe('canonical batch 两列与跨通道去重', () => {
  it('addCallsBatch/addSmsBatch/addMmsBatch 每条记录都带 physical_device_id + identity_epoch', async () => {
    setRows([
      ['content://call_log/calls', CALL_ROW],
      ['content://sms ', SMS_ROW],
      ['--projection _id:sub', MMS_HEADER_ROW],
      ['content://mms/55/addr', MMS_ADDR_ROW],
      ['content://mms/part', MMS_PARTS_ROW],
    ]);
    const { manager } = canonicalManager({ serials: [USB, USB, USB], epoch: 4 });
    const summary = await manager.syncAll();
    expect(summary.error).toBeUndefined();

    const db = openDb();
    let expected: Array<[string, string]> = [];
    try {
      expected = db
        .prepare('SELECT DISTINCT physical_device_id, identity_epoch FROM calls')
        .all()
        .map((r: any) => [r.physical_device_id, String(r.identity_epoch)]);
    } finally {
      db.close();
    }
    expect(expected).toEqual([[CANON, '4']]);
    for (const table of ['calls', 'sms', 'mms']) {
      const list = rows(table);
      expect(list.length, table).toBeGreaterThan(0);
      for (const row of list) {
        expect(row.physical_device_id, table).toBe(CANON);
        expect(Number(row.identity_epoch), table).toBe(4);
      }
    }
  });

  it('同 canonical 换 transport 重跑同一批：0 新增、全部 skipped（新部分唯一索引折叠）', async () => {
    setRows([['content://call_log/calls', CALL_ROW]]);
    await canonicalManager({ serials: [USB] }).manager.syncCalls();
    adbState.commands.length = 0;
    const second = canonicalManager({ serials: [WIFI] }).manager;
    const summary = await second.syncCalls();

    expect(summary).toEqual({ inserted: 0, skipped: 1, queryFailed: false, maxDate: 1767323045000 });
    expect(rows('calls')).toHaveLength(1);
    expect(adbState.commands.some((c) => c.includes(`adb -s ${WIFI}`))).toBe(true);
  });

  it('android_id _id=0 不被吞成 NULL：batch 写入保留 "0" 且与 dedupeKey 同口径', async () => {
    setRows([['content://call_log/calls', 'Row: 0 _id=0, date=1767323045000, type=1, number=138, duration=1']]);
    await canonicalManager({ serials: [USB] }).manager.syncCalls();
    const call = rows('calls')[0];
    expect(String(call.android_id)).toBe('0');
    expect(call.android_id).not.toBeNull();

    // 重跑（另一通道、同 canonical/epoch）⇒ 按 (physical, epoch, '0') 折叠，不产生第二行
    await canonicalManager({ serials: [WIFI] }).manager.syncCalls();
    expect(rows('calls')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 3. 水位集成（真 device_sync_state + 旧 KV 桥接）
// ---------------------------------------------------------------------------
describe('device_sync_state 水位（临时库集成）', () => {
  const phase = (ok: boolean, inserted = 1, skipped = 0) =>
    ok ? { inserted, skipped, queryFailed: false } : { inserted: 0, skipped: 0, queryFailed: true };

  it('成功类写位、失败类不写位；下一轮 missingSyncTypes 只剩失败类', () => {
    const summary = {
      calls: phase(true, 3),
      sms: phase(false),
      mms: { inserted: 0, skipped: 0, pdfCount: 0, queryFailed: false },
    };
    expect(recordSyncCompletion(store, CANON, summary, ['calls', 'sms', 'mms'])).toEqual([
      'calls',
      'mms',
    ]);
    expect(syncStateRows().map((r) => r.data_type).sort()).toEqual(['calls', 'mms']);
    // 0 行 + queryFailed:false ⇒ 也算完成（否则确无历史的设备每次重启都重跑全量）
    expect(missingSyncTypes(store, legacyKV, CANON)).toEqual(['sms']);
  });

  it('全三类到位 ⇒ missingSyncTypes 为空（自动同步直接跳过并退膛的依据）', () => {
    for (const type of SYNC_DATA_TYPES) store.upsertSyncState(CANON, type, { completed: true });
    expect(missingSyncTypes(store, legacyKV, CANON)).toEqual([]);
  });

  it('旧 KV 桥接证据：canonical 名下 transport 曾整体完成 ⇒ 视为已有位，但水位表不被代写', () => {
    deviceRepository.upsertDevice(CANON);
    deviceRepository.upsertTransport(USB, CANON, 'usb', null, 'offline');
    const db = openDb();
    try {
      db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
        `sync_completed_${USB}`,
        'true',
      );
    } finally {
      db.close();
    }
    const getSetting = (key: string, def = '') => {
      const conn = openDb();
      try {
        const row = conn.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
          | { value: string }
          | undefined;
        return row ? row.value : def;
      } finally {
        conn.close();
      }
    };
    expect(hasLegacySyncEvidence(store, { getSetting }, CANON)).toBe(true);
    expect(missingSyncTypes(store, { getSetting }, CANON)).toEqual([]);
    // 桥接只读不写
    expect(syncStateRows()).toHaveLength(0);
    // 不认识的 transport 不算证据
    expect(hasLegacySyncEvidence(store, { getSetting }, 'android:OTHER')).toBe(false);
  });

  // -------------------------------------------------------------------------
  // P1-2 修复：同址折叠后落选成员名永不成行 ⇒ 桥接加 endpoint / 裸序列号旁路探测
  // -------------------------------------------------------------------------
  describe('hasLegacySyncEvidence 旁路探测（T5c-1r2 P1-2，假 store/假 KV）', () => {
    const MDNS = 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp';
    const fakeLegacy = (doneKeys: string[]): { getSetting: (k: string, d?: string) => string } => ({
      getSetting: (key, def = '') => (doneKeys.includes(key) ? 'true' : def),
    });
    const fakeStore = (
      transports: Array<{ transport_serial: string; endpoint?: string | null }>,
    ): SyncStateStore => ({
      getSyncState: () => null,
      upsertSyncState: () => undefined,
      listTransports: () => transports,
    });

    it('bareSerialFromCanonicalId：android: 剥前缀，其余形态返回 null', () => {
      expect(bareSerialFromCanonicalId(CANON)).toBe(USB);
      expect(bareSerialFromCanonicalId('anon:0123456789abcdef')).toBeNull();
      expect(bareSerialFromCanonicalId('')).toBeNull();
      expect(bareSerialFromCanonicalId('android:')).toBeNull();
      expect(bareSerialFromCanonicalId('android:a:b')).toBeNull();
    });

    const cases: Array<{
      name: string;
      canonicalId: string;
      transports: Array<{ transport_serial: string; endpoint?: string | null }>;
      doneKeys: string[];
      expected: boolean;
    }> = [
      {
        // 老无线用户：当年以 ip:port 同步，折叠后组内以 mDNS 名落库、ip:port 不成行
        name: '① 仅 endpoint 命中（transport_serial 不命中）⇒ 有证据',
        canonicalId: CANON,
        transports: [{ transport_serial: MDNS, endpoint: WIFI }],
        doneKeys: [legacySyncKey(WIFI)],
        expected: true,
      },
      {
        // 当年以裸序列号（USB 时代）同步过本机，如今 transport 行全换了名字
        name: '② 仅 android: 裸序列号命中 ⇒ 有证据',
        canonicalId: CANON,
        transports: [{ transport_serial: MDNS, endpoint: '10.0.0.5:50000' }],
        doneKeys: [legacySyncKey(USB)],
        expected: true,
      },
      {
        name: '③ 主键/endpoint/裸序列号三者都不命中 ⇒ 无证据',
        canonicalId: CANON,
        transports: [{ transport_serial: MDNS, endpoint: '10.0.0.5:50000' }],
        doneKeys: [legacySyncKey('OTHERDEVICE:5555')],
        expected: false,
      },
      {
        // 旧版桥接原路径不许回归：transport_serial 命中仍然有效
        name: '③b transport_serial 命中（原路径）⇒ 有证据',
        canonicalId: CANON,
        transports: [{ transport_serial: USB }],
        doneKeys: [legacySyncKey(USB)],
        expected: true,
      },
      {
        name: '④ endpoint 为 null / 缺列 / 空串行：不炸、不误命中',
        canonicalId: CANON,
        transports: [
          { transport_serial: USB, endpoint: null },
          { transport_serial: WIFI },
          { transport_serial: MDNS, endpoint: '' },
        ],
        doneKeys: [],
        expected: false,
      },
      {
        name: '④b 非 android: canonical 无裸序列号旁路，仅 endpoint 仍可命中',
        canonicalId: 'anon:0123456789abcdef',
        transports: [{ transport_serial: MDNS, endpoint: WIFI }],
        doneKeys: [legacySyncKey(WIFI)],
        expected: true,
      },
    ];
    for (const c of cases) {
      it(c.name, () => {
        expect(hasLegacySyncEvidence(fakeStore(c.transports), fakeLegacy(c.doneKeys), c.canonicalId)).toBe(
          c.expected,
        );
      });
    }

    it('⑤ listTransports 抛异常仍向上抛（fail-closed 不回归，含旁路探测后）', () => {
      const broken: SyncStateStore = {
        ...fakeStore([]),
        listTransports: () => {
          throw new Error('SQLITE_BUSY');
        },
      };
      expect(() => hasLegacySyncEvidence(broken, fakeLegacy([legacySyncKey(USB)]), CANON)).toThrow(
        /SQLITE_BUSY/,
      );
    });

    it('⑥ missingSyncTypes 经 endpoint 旁路裁掉全部三类（升级不重灌的集成断言）', () => {
      const s = fakeStore([{ transport_serial: MDNS, endpoint: WIFI }]);
      const legacy = fakeLegacy([legacySyncKey(WIFI)]);
      expect(missingSyncTypes(s, legacy, CANON)).toEqual([]);
      // 反例：无任何命中 ⇒ 三类仍全缺
      expect(missingSyncTypes(s, fakeLegacy([]), CANON)).toEqual(['calls', 'sms', 'mms']);
    });
  });

  it('端口读失败（未登记 canonical 之外的 SQL 异常）向上抛：调用方须按保守处理', () => {
    const broken: SyncStateStore = {
      ...store,
      getSyncState: () => {
        throw new Error('SQLITE_BUSY');
      },
    };
    expect(() => missingSyncTypes(broken, legacyKV, CANON)).toThrow(/SQLITE_BUSY/);
  });

  it('取消 / error / 非对象 summary 一律不写位（与 legacy KV 完成键同一谓词）', () => {
    expect(recordSyncCompletion(store, CANON, { ...validOk(), cancelled: true })).toEqual([]);
    expect(recordSyncCompletion(store, CANON, { ...validOk(), error: 'adb failed' })).toEqual([]);
    expect(recordSyncCompletion(store, CANON, null)).toEqual([]);
    expect(recordSyncCompletion(store, CANON, 'nope')).toEqual([]);
    expect(syncStateRows()).toHaveLength(0);
  });

  it('完成判定与写位同一口径：queryFailed 的类两边都不算数（防两套口径分叉）', () => {
    const cases: Array<[unknown, boolean, string[]]> = [
      [{ calls: phase(true, 5), sms: phase(false), mms: phase(false) }, true, ['calls']],
      [{ calls: phase(false), sms: phase(false), mms: phase(false) }, false, []],
      [{ calls: phase(true, 0), sms: phase(true, 0), mms: phase(true, 0) }, false, [
        'calls',
        'sms',
        'mms',
      ]],
      // 未知键（如 legacy 遗留字段）不参与 Σ，也不会被写位
      [{ calls: phase(true, 2), junk: { inserted: 99, skipped: 99 } }, true, ['calls']],
    ];
    for (const [summary, wantCompleted, wantWritten] of cases) {
      expect(completedDataTypes(summary)).toEqual(wantWritten);
      expect(syncSummaryCompleted(summary)).toBe(wantCompleted);
    }
  });
});

function validOk() {
  return {
    calls: { inserted: 1, skipped: 0, queryFailed: false },
    sms: { inserted: 1, skipped: 0, pdfCount: 0, queryFailed: false },
    mms: { inserted: 1, skipped: 0, pdfCount: 0, queryFailed: false },
  };
}

// ---------------------------------------------------------------------------
// 5. T5-sync-relax：同步增量过与实时同一条后处理管线（去重闸门 + SMS/MMS 各自口径）
//    管线假件见文件头 vi.mock（pusher.js / courtPdfDownloader.js），零真实网络。
// ---------------------------------------------------------------------------
// @ts-expect-error TS7016 pusher.js 已被 vi.mock 换成假件
const pusherMod: { forwardSmsViaRules: ReturnType<typeof vi.fn> } = await import('../../src/pusher.js');
// @ts-expect-error TS7016 courtPdfDownloader.js 已被 vi.mock 换成假件
const courtMod: { processSmsCourtLinks: ReturnType<typeof vi.fn> } = await import('../../src/courtPdfDownloader.js');

describe('T5-sync-relax 同步增量后处理管线', () => {
  beforeEach(() => {
    pusherMod.forwardSmsViaRules.mockReset();
    pusherMod.forwardSmsViaRules.mockResolvedValue([]);
    courtMod.processSmsCourtLinks.mockReset();
    courtMod.processSmsCourtLinks.mockResolvedValue(undefined);
  });

  it('新入库 SMS 各跑一次 forward+court；重跑整批全部 skipped ⇒ 一条都不再跑（增量判定落在去重层）', async () => {
    setRows([['content://sms ', SMS_ROW]]);
    await canonicalManager({ serials: [USB], types: ['sms'] }).manager.syncAll();
    // 转发匹配键 = 本阶段解析的 transport serial（红线：原样，不归一 canonical）
    expect(pusherMod.forwardSmsViaRules).toHaveBeenCalledTimes(1);
    expect(pusherMod.forwardSmsViaRules).toHaveBeenCalledWith(USB, '13800000000', '开庭通知');
    expect(courtMod.processSmsCourtLinks).toHaveBeenCalledTimes(1);
    expect(courtMod.processSmsCourtLinks.mock.calls[0][1]).toBe('开庭通知');
    expect(courtMod.processSmsCourtLinks.mock.calls[0][2]).toBe(USB);

    // 第二轮（模拟水位丢失重灌）：行已在库 ⇒ addSmsBatch skipped ⇒ 无增量任务 ⇒ 不重复推送
    pusherMod.forwardSmsViaRules.mockClear();
    courtMod.processSmsCourtLinks.mockClear();
    const summary = await canonicalManager({ serials: [USB], types: ['sms'] }).manager.syncAll();
    expect(summary.sms).toEqual({ inserted: 0, skipped: 1, pdfCount: 0, queryFailed: false, maxDate: 1767323045000 });
    expect(pusherMod.forwardSmsViaRules).not.toHaveBeenCalled();
    expect(courtMod.processSmsCourtLinks).not.toHaveBeenCalled();
  });

  it('MMS 有发件号码才镜像实时转发（文案与实时逐字同构）；无号码静默；两类都不跑 court', async () => {
    setRows([
      ['--projection _id:sub', MMS_HEADER_ROW],
      ['content://mms/55/addr', MMS_ADDR_ROW],
      ['content://mms/part', MMS_PARTS_ROW],
    ]);
    await canonicalManager({ serials: [USB], types: ['mms'] }).manager.syncAll();
    expect(pusherMod.forwardSmsViaRules).toHaveBeenCalledTimes(1);
    expect(pusherMod.forwardSmsViaRules).toHaveBeenCalledWith(
      USB,
      '13800000000',
      '[彩信转发]\n发件人: 13800000000\n内容: 正文',
    );
    expect(courtMod.processSmsCourtLinks).not.toHaveBeenCalled();

    // 无 addr 行 ⇒ number 为空 ⇒ 实时口径：不转发
    pusherMod.forwardSmsViaRules.mockClear();
    setRows([['--projection _id:sub', 'Row: 0 _id=56, sub=, date=1767323046000, msg_box=1']]);
    await canonicalManager({ serials: [USB], types: ['mms'] }).manager.syncAll();
    expect(pusherMod.forwardSmsViaRules).not.toHaveBeenCalled();
  });
});
