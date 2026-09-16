/**
 * T5b1 写入路径集成测试（临时真实库，模式照搬 schemaCanonical.test.ts）：
 *  - vi.mock('electron') userData → 本次专属临时目录（database.js 顶层
 *    `import { app } from 'electron'` 必须在 mock 注册后再动态 import）；
 *  - setTestDbPath 让 src/db/connection.ts 与 database.js 的 DB_FILE 指向
 *    同一临时文件（均为 <tmpDir>/android_monitor.db）；
 *  - 断言全部走真实 SQL（SELECT COUNT/* / openDb），不 mock database 自身。
 *
 * 覆盖：不传 physical_device_id 的旧行为零变化；canonical 路径跨 transport
 * 按物理设备去重（android_id 键 + 无 _id 内容键）；epoch/不同 canonical 隔离；
 * batch 统计准确；recording_file 回填；非法 physical_device_id fail-closed。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-identity-write-test-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

import { setTestDbPath, openDb } from '../../src/db/connection.js';
import type { DB } from '../../src/db/connection.js';

interface WriteResult {
  id: number | bigint;
  isNew: boolean;
}
interface BatchResult {
  inserted: number;
  skipped: number;
  newRecords?: Array<{ id: number | bigint; content?: string; androidId?: string | null }>;
}
interface DatabaseApi {
  initDb: () => void;
  addCall: (d: Record<string, unknown>) => WriteResult;
  addSms: (d: Record<string, unknown>) => WriteResult;
  addMms: (d: Record<string, unknown>) => WriteResult;
  addCallsBatch: (a: Array<Record<string, unknown>>) => BatchResult;
  addSmsBatch: (a: Array<Record<string, unknown>>) => BatchResult;
  addMmsBatch: (a: Array<Record<string, unknown>>) => BatchResult;
  normalizeAndroidId: (v: unknown) => string | null;
}

// @ts-expect-error TS7016 database.js 无类型声明
const dbMod: DatabaseApi = await import('../../src/database.js');

setTestDbPath(path.join(tmpDir, 'android_monitor.db'));

const CANON_A = 'android:R5CN90784DH';
const CANON_B = 'android:SMISOL12345';
const ANON = 'anon:0123456789abcdef';
const USB = 'R5CN90784DH';
const WIFI = '192.168.100.175:43013';

beforeAll(() => {
  dbMod.initDb();
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  const db = openDb();
  try {
    db.exec('DELETE FROM calls; DELETE FROM sms; DELETE FROM mms;');
  } finally {
    db.close();
  }
});

function countRows(table: 'calls' | 'sms' | 'mms', where = '', params: unknown[] = []): number {
  const db = openDb();
  try {
    const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table} ${where}`).get(...params) as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

function selectAll(table: 'calls' | 'sms' | 'mms'): Array<Record<string, unknown>> {
  const db: DB = openDb();
  try {
    return db.prepare(`SELECT * FROM ${table} ORDER BY id`).all() as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// 1) 兼容性：不传 physical_device_id ＝ 完全旧逻辑
// ---------------------------------------------------------------------------

describe('T5b1 兼容旧调用（不传 canonical 两列）', () => {
  it('addCall：同 (android_id, device_id) 去重，且 physical=NULL / epoch=0', () => {
    const base = { time: '2026-09-15 10:00:00', direction: '来电', number: '13800000000', device_id: USB, android_id: '1001' };
    const r1 = dbMod.addCall(base);
    const r2 = dbMod.addCall({ ...base, duration: '0:01:00' });
    expect(r1.isNew).toBe(true);
    expect(r2.isNew).toBe(false);
    expect(countRows('calls')).toBe(1);
    const rows = selectAll('calls');
    expect(rows[0].physical_device_id).toBeNull();
    expect(rows[0].identity_epoch).toBe(0);
    expect(rows[0].device_id).toBe(USB);
  });

  it('addCall：同 android_id 不同 device_id 仍 2 行（旧索引语义不变）', () => {
    const r1 = dbMod.addCall({ time: 't', number: 'n', device_id: USB, android_id: '1002' });
    const r2 = dbMod.addCall({ time: 't', number: 'n', device_id: WIFI, android_id: '1002' });
    expect(r1.isNew).toBe(true);
    expect(r2.isNew).toBe(true);
    expect(countRows('calls')).toBe(2);
  });

  it('addCall：空 android_id 走旧 (time,number,device_id) fallback', () => {
    const base = { time: '2026-09-15 10:01:00', number: '13800000001', device_id: USB };
    expect(dbMod.addCall(base).isNew).toBe(true);
    expect(dbMod.addCall({ ...base, duration: '0:00:30' }).isNew).toBe(false);
    expect(countRows('calls')).toBe(1);
  });

  it('addCall：physical_device_id 传空串视为旧调用（physical 落 NULL）', () => {
    dbMod.addCall({ time: 't2', number: 'n2', device_id: USB, android_id: '1003', physical_device_id: '' });
    const rows = selectAll('calls');
    expect(rows[0].physical_device_id).toBeNull();
    expect(rows[0].identity_epoch).toBe(0);
  });

  it('addSms：同 (android_id, device_id) 去重；不同 device_id 仍 2 行', () => {
    const base = { time: '2026-09-15 10:02:00', direction: '接收', number: '10086', content: 'cx', device_id: USB, android_id: '2001' };
    expect(dbMod.addSms(base).isNew).toBe(true);
    expect(dbMod.addSms({ ...base }).isNew).toBe(false);
    expect(dbMod.addSms({ ...base, device_id: WIFI }).isNew).toBe(true);
    expect(countRows('sms')).toBe(2);
    expect(selectAll('sms').every((r) => r.physical_device_id === null)).toBe(true);
  });

  it('addSms：空 android_id 走旧 (time,number,content,device_id) fallback', () => {
    const base = { time: '2026-09-15 10:03:00', number: '10086', content: 'fallback', device_id: USB };
    expect(dbMod.addSms(base).isNew).toBe(true);
    expect(dbMod.addSms({ ...base }).isNew).toBe(false);
    expect(countRows('sms')).toBe(1);
  });

  it('addMms：旧 (android_id, device_id) 去重与 (time,number,subject,device_id) fallback 不变', () => {
    const withId = { time: '2026-09-15 10:04:00', number: '10010', subject: 's', content: 'c', device_id: WIFI, android_id: '3001' };
    expect(dbMod.addMms(withId).isNew).toBe(true);
    expect(dbMod.addMms({ ...withId }).isNew).toBe(false);
    expect(countRows('mms')).toBe(1);

    const noId = { time: '2026-09-15 10:05:00', number: '10010', subject: 's2', content: 'c2', device_id: WIFI };
    expect(dbMod.addMms(noId).isNew).toBe(true);
    expect(dbMod.addMms({ ...noId }).isNew).toBe(false);
    expect(countRows('mms')).toBe(2);
    expect(selectAll('mms').every((r) => r.physical_device_id === null)).toBe(true);
  });

  it('addCallsBatch：旧行统计 inserted/skipped 准确，两列落 NULL/0', () => {
    const res = dbMod.addCallsBatch([
      { time: 'bt', number: 'bn', device_id: USB, android_id: '5001' },
      { time: 'bt', number: 'bn', device_id: USB, android_id: '5001' },
      { time: 'bt2', number: 'bn2', device_id: USB, android_id: '5002' },
    ]);
    expect(res).toEqual({ inserted: 2, skipped: 1 });
    expect(countRows('calls')).toBe(2);
    expect(selectAll('calls').every((r) => r.physical_device_id === null && r.identity_epoch === 0)).toBe(true);
  });

  it('addSmsBatch：旧行 newRecords 只含真正新插入的行', () => {
    const res = dbMod.addSmsBatch([
      { time: 'bst', number: 'bsn', content: 'c1', device_id: USB, android_id: '6001' },
      { time: 'bst', number: 'bsn', content: 'c1', device_id: USB, android_id: '6001' },
    ]);
    expect(res.inserted).toBe(1);
    expect(res.skipped).toBe(1);
    expect(res.newRecords).toHaveLength(1);
    const db = openDb();
    try {
      const hit = db.prepare('SELECT content FROM sms WHERE id = ?').get(Number(res.newRecords![0].id)) as { content: string };
      expect(hit.content).toBe('c1');
    } finally {
      db.close();
    }
  });

  it('addMmsBatch：旧行统计准确', () => {
    const res = dbMod.addMmsBatch([
      { time: 'bmt', number: 'bmn', subject: 'bs', content: 'bc', device_id: WIFI, android_id: '7001' },
      { time: 'bmt', number: 'bmn', subject: 'bs', content: 'bc', device_id: WIFI, android_id: '7001' },
    ]);
    expect(res.inserted).toBe(1);
    expect(res.skipped).toBe(1);
    expect(res.newRecords).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 2) canonical 单条：android_id 键按物理设备跨 transport 去重
// ---------------------------------------------------------------------------

describe('T5b1 canonical 单条（有 android_id）', () => {
  it('addCall：同 canonical 同 android_id 经两个 transport 只 1 行，第二次 isNew:false', () => {
    const base = { time: '2026-09-15 11:00:00', direction: '去电', number: '13900000000', android_id: '11001', physical_device_id: CANON_A };
    const r1 = dbMod.addCall({ ...base, device_id: USB });
    const r2 = dbMod.addCall({ ...base, device_id: WIFI, duration: '0:02:00' });
    expect(r1.isNew).toBe(true);
    expect(r2.isNew).toBe(false);
    expect(Number(r2.id)).toBe(Number(r1.id));
    expect(countRows('calls')).toBe(1);
    const row = selectAll('calls')[0];
    expect(row.physical_device_id).toBe(CANON_A);
    expect(row.identity_epoch).toBe(0);
    // device_id 旧列照写溯源：保留先入库 transport
    expect(row.device_id).toBe(USB);
  });

  it('addSms：同 canonical 同 android_id 两 transport 只 1 行', () => {
    const base = { time: '2026-09-15 11:01:00', direction: '接收', number: '10086', content: 'hi', android_id: '21001', physical_device_id: CANON_A };
    expect(dbMod.addSms({ ...base, device_id: USB }).isNew).toBe(true);
    expect(dbMod.addSms({ ...base, device_id: WIFI }).isNew).toBe(false);
    expect(countRows('sms')).toBe(1);
    expect(selectAll('sms')[0].physical_device_id).toBe(CANON_A);
  });

  it('addMms：同 canonical 同 android_id 两 transport 只 1 行', () => {
    const base = { time: '2026-09-15 11:02:00', number: '10010', subject: '彩信', content: '正文', android_id: '31001', physical_device_id: CANON_A };
    expect(dbMod.addMms({ ...base, device_id: USB }).isNew).toBe(true);
    expect(dbMod.addMms({ ...base, device_id: WIFI }).isNew).toBe(false);
    expect(countRows('mms')).toBe(1);
  });

  it('不同 canonical 同 android_id → 2 行（两台机各自 _id 空间）', () => {
    const base = { time: '2026-09-15 11:03:00', number: '13900000001', android_id: '11002', device_id: USB };
    expect(dbMod.addCall({ ...base, physical_device_id: CANON_A }).isNew).toBe(true);
    expect(dbMod.addCall({ ...base, physical_device_id: CANON_B, device_id: 'serial-X' }).isNew).toBe(true);
    expect(countRows('calls')).toBe(2);
  });

  it('同 canonical 同 android_id，epoch 0 vs 1 → 2 行（恢复出厂 _id 重用）', () => {
    const base = { time: '2026-09-15 11:04:00', number: '13900000002', android_id: '11003', device_id: USB, physical_device_id: CANON_A };
    expect(dbMod.addCall(base).isNew).toBe(true);
    expect(dbMod.addCall({ ...base, identity_epoch: 1 }).isNew).toBe(true);
    expect(countRows('calls')).toBe(2);
  });

  it('anon: canonical 形态同样生效', () => {
    const base = { time: '2026-09-15 11:05:00', number: '13900000003', android_id: '11004', device_id: 'emulator-5554', physical_device_id: ANON };
    expect(dbMod.addCall(base).isNew).toBe(true);
    expect(dbMod.addCall({ ...base, device_id: '10.0.0.1:5555' }).isNew).toBe(false);
    expect(countRows('calls')).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 3) canonical 单条：空 android_id 的内容级 fallback
// ---------------------------------------------------------------------------

describe('T5b1 canonical 单条（空 android_id，内容键 fallback）', () => {
  it('calls：同 canonical 同 (time,number,direction) 两 transport 只 1 行', () => {
    const base = { time: '2026-09-15 12:00:00', direction: '来电', number: '13700000000', physical_device_id: CANON_A };
    expect(dbMod.addCall({ ...base, device_id: USB }).isNew).toBe(true);
    expect(dbMod.addCall({ ...base, device_id: WIFI }).isNew).toBe(false);
    expect(countRows('calls')).toBe(1);
  });

  it('calls：内容键不同（number 不同）→ 2 行', () => {
    const base = { time: '2026-09-15 12:01:00', direction: '来电', physical_device_id: CANON_A, device_id: USB };
    expect(dbMod.addCall({ ...base, number: '13700000001' }).isNew).toBe(true);
    expect(dbMod.addCall({ ...base, number: '13700000002', device_id: WIFI }).isNew).toBe(true);
    expect(countRows('calls')).toBe(2);
  });

  it('calls：不同 canonical 即使内容完全相同 → 2 行', () => {
    const base = { time: '2026-09-15 12:02:00', direction: '去电', number: '13700000003' };
    expect(dbMod.addCall({ ...base, device_id: USB, physical_device_id: CANON_A }).isNew).toBe(true);
    expect(dbMod.addCall({ ...base, device_id: 'serial-X', physical_device_id: CANON_B }).isNew).toBe(true);
    expect(countRows('calls')).toBe(2);
  });

  it('sms：同 canonical 同 (time,number,content,direction) 两 transport 只 1 行；content 不同则 2 行', () => {
    const base = { time: '2026-09-15 12:03:00', direction: '接收', number: '10086', physical_device_id: CANON_A };
    expect(dbMod.addSms({ ...base, content: '流量', device_id: USB }).isNew).toBe(true);
    expect(dbMod.addSms({ ...base, content: '流量', device_id: WIFI }).isNew).toBe(false);
    expect(dbMod.addSms({ ...base, content: '话费', device_id: WIFI }).isNew).toBe(true);
    expect(countRows('sms')).toBe(2);
  });

  it('mms：同 canonical 同 (time,number,subject,content) 两 transport 只 1 行', () => {
    const base = { time: '2026-09-15 12:04:00', number: '10010', subject: '账单', content: '附件正文', physical_device_id: CANON_A };
    expect(dbMod.addMms({ ...base, device_id: USB }).isNew).toBe(true);
    expect(dbMod.addMms({ ...base, device_id: WIFI }).isNew).toBe(false);
    expect(countRows('mms')).toBe(1);
  });

  it('mms：不同 canonical 同内容 → 2 行', () => {
    const base = { time: '2026-09-15 12:05:00', number: '10010', subject: '账单2', content: '附件正文2' };
    expect(dbMod.addMms({ ...base, device_id: USB, physical_device_id: CANON_A }).isNew).toBe(true);
    expect(dbMod.addMms({ ...base, device_id: 'serial-X', physical_device_id: CANON_B }).isNew).toBe(true);
    expect(countRows('mms')).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 4) canonical batch：部分唯一索引自然去重，统计准确
// ---------------------------------------------------------------------------

describe('T5b1 canonical batch', () => {
  it('addCallsBatch：同 canonical 同 android_id 两 transport → inserted 1 / skipped 1', () => {
    const res = dbMod.addCallsBatch([
      { time: 'ct', number: 'cn', device_id: USB, android_id: '8001', physical_device_id: CANON_A },
      { time: 'ct', number: 'cn', device_id: WIFI, android_id: '8001', physical_device_id: CANON_A },
    ]);
    expect(res).toEqual({ inserted: 1, skipped: 1 });
    expect(countRows('calls')).toBe(1);
  });

  it('addSmsBatch：newRecords 只收真正新插入的行（IGNORE 命中不给 id）', () => {
    const res = dbMod.addSmsBatch([
      { time: 'cst', number: 'csn', content: 'cc', device_id: USB, android_id: '8101', physical_device_id: CANON_A },
      { time: 'cst', number: 'csn', content: 'cc', device_id: WIFI, android_id: '8101', physical_device_id: CANON_A },
    ]);
    expect(res.inserted).toBe(1);
    expect(res.skipped).toBe(1);
    expect(res.newRecords).toHaveLength(1);
    expect(countRows('sms')).toBe(1);
  });

  it('addMmsBatch：同 canonical 同 android_id 两 transport → inserted 1 / skipped 1', () => {
    const res = dbMod.addMmsBatch([
      { time: 'cmt', number: 'cmn', subject: 'cs', content: 'cc', device_id: USB, android_id: '8201', physical_device_id: CANON_A },
      { time: 'cmt', number: 'cmn', subject: 'cs', content: 'cc', device_id: WIFI, android_id: '8201', physical_device_id: CANON_A },
    ]);
    expect(res.inserted).toBe(1);
    expect(res.skipped).toBe(1);
    expect(res.newRecords).toHaveLength(1);
    expect(countRows('mms')).toBe(1);
  });

  it('canonical 行与旧行在同一批次混排互不影响（旧行走 NULL/0，归一行折叠）', () => {
    const res = dbMod.addSmsBatch([
      { time: 'mt', number: 'mn', content: 'legacy', device_id: USB, android_id: '8301' },
      { time: 'mt2', number: 'mn2', content: 'canon', device_id: USB, android_id: '8302', physical_device_id: CANON_A },
      { time: 'mt2', number: 'mn2', content: 'canon', device_id: WIFI, android_id: '8302', physical_device_id: CANON_A },
    ]);
    expect(res.inserted).toBe(2);
    expect(res.skipped).toBe(1);
    expect(countRows('sms')).toBe(2);
    expect(countRows('sms', 'WHERE physical_device_id IS NULL')).toBe(1);
    expect(countRows('sms', 'WHERE physical_device_id = ?', [CANON_A])).toBe(1);
  });

  it('batch 与单条共享同一去重域：先单条后 batch 同键全部 skipped', () => {
    dbMod.addCall({ time: 'pt', number: 'pn', device_id: USB, android_id: '8401', physical_device_id: CANON_A });
    const res = dbMod.addCallsBatch([
      { time: 'pt', number: 'pn', device_id: WIFI, android_id: '8401', physical_device_id: CANON_A },
    ]);
    expect(res).toEqual({ inserted: 0, skipped: 1 });
    expect(countRows('calls')).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 5) recording_file 回填（canonical 活行）
// ---------------------------------------------------------------------------

describe('T5b1 recording_file 回填', () => {
  it('canonical 活行无文件、新数据带文件 → UPDATE 到同一活行', () => {
    const base = { time: '2026-09-15 13:00:00', direction: '去电', number: '13600000000', android_id: '9001', physical_device_id: CANON_A };
    const r1 = dbMod.addCall({ ...base, device_id: USB, recording_file: null });
    const r2 = dbMod.addCall({ ...base, device_id: WIFI, recording_file: 'D:/rec/9001.wav' });
    expect(r1.isNew).toBe(true);
    expect(r2.isNew).toBe(false);
    expect(Number(r2.id)).toBe(Number(r1.id));
    expect(countRows('calls')).toBe(1);
    const row = selectAll('calls')[0];
    expect(row.recording_file).toBe('D:/rec/9001.wav');
    // 活行的溯源 device_id 仍是首次入库的 transport
    expect(row.device_id).toBe(USB);
  });

  it('活行已有文件时不被新数据覆盖（旧语义保留）', () => {
    const base = { time: '2026-09-15 13:01:00', direction: '去电', number: '13600000001', android_id: '9002', physical_device_id: CANON_A };
    dbMod.addCall({ ...base, device_id: USB, recording_file: 'first.wav' });
    dbMod.addCall({ ...base, device_id: WIFI, recording_file: 'second.wav' });
    expect(selectAll('calls')[0].recording_file).toBe('first.wav');
  });
});

// ---------------------------------------------------------------------------
// 6) fail-closed：非法 physical_device_id / epoch
// ---------------------------------------------------------------------------

describe('T5b1 非法 canonical 输入 fail-closed', () => {
  const badIds = ['bogus:R5CN90784DH', 'R5CN90784DH', 'android:', 'manual:X', 'android:bad id!'];

  for (const bad of badIds) {
    it(`addCall 拒绝非法 physical_device_id：${JSON.stringify(bad)}`, () => {
      expect(() => dbMod.addCall({ time: 'x', number: 'n', device_id: USB, android_id: '1', physical_device_id: bad })).toThrow();
      expect(countRows('calls')).toBe(0);
    });
  }

  it('addSms/addMms 同样拒绝', () => {
    expect(() => dbMod.addSms({ time: 'x', number: 'n', device_id: USB, physical_device_id: 'nope:X' })).toThrow();
    expect(() => dbMod.addMms({ time: 'x', number: 'n', device_id: USB, physical_device_id: 'nope:X' })).toThrow();
  });

  it('非法 epoch（负数/非整数）抛错', () => {
    expect(() => dbMod.addCall({ time: 'x', number: 'n', physical_device_id: CANON_A, identity_epoch: -1 })).toThrow();
    expect(() => dbMod.addCall({ time: 'x', number: 'n', physical_device_id: CANON_A, identity_epoch: 1.5 })).toThrow();
  });

  it('batch 中出现非法 physical_device_id：整批回滚，一行不落', () => {
    expect(() =>
      dbMod.addSmsBatch([
        { time: 'x1', number: 'n1', content: 'c1', device_id: USB, android_id: '9101', physical_device_id: CANON_A },
        { time: 'x2', number: 'n2', content: 'c2', device_id: USB, android_id: '9102', physical_device_id: 'bogus:X' },
      ]),
    ).toThrow();
    expect(countRows('sms')).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 7) T5c-1 深评 P1-3：android_id 绑定口径与 dedupeKey 统一（数字 0 不被吞成 NULL）
// ---------------------------------------------------------------------------

describe('P1-3 android_id 六态绑定口径（canonical 单行 + batch）', () => {
  type Kind = 'calls' | 'sms' | 'mms';
  const KINDS: Kind[] = ['calls', 'sms', 'mms'];

  /** [label, 入参, 期望落库值]——与 writeCanonical.dedupeKey 完全同判据 */
  const SIX_STATES: Array<[string, unknown, string | null]> = [
    ['数字 0', 0, '0'],
    ["字符串 '0'", '0', '0'],
    ["''", '', null],
    ['null', null, null],
    ["纯空白 '   '", '   ', null],
    ['数字 123', 123, '123'],
  ];

  const addSingle = (kind: Kind, row: Record<string, unknown>): WriteResult =>
    kind === 'calls' ? dbMod.addCall(row) : kind === 'sms' ? dbMod.addSms(row) : dbMod.addMms(row);
  const addBatch = (kind: Kind, rows: Array<Record<string, unknown>>): BatchResult =>
    kind === 'calls' ? dbMod.addCallsBatch(rows) : kind === 'sms' ? dbMod.addSmsBatch(rows) : dbMod.addMmsBatch(rows);

  /** n 保证每行内容互不相同：空 android_id 行不被内容级 fallback 误折叠，折叠只能来自 android 键 */
  function rowFor(kind: Kind, n: number, transport: string, androidId: unknown): Record<string, unknown> {
    const base: Record<string, unknown> = {
      time: `2026-09-16 09:${String(n).padStart(2, '0')}:00`,
      direction: '来电',
      number: `1371${String(n).padStart(4, '0')}`,
      duration: '0:00:01',
      content: `正文-${n}`,
      subject: `主题-${n}`,
      device_id: transport,
      physical_device_id: CANON_A,
      android_id: androidId,
    };
    return base;
  }

  it('normalizeAndroidId 纯函数六态（与 dedupeKey 同判据）', () => {
    for (const [label, input, expected] of SIX_STATES) {
      expect(dbMod.normalizeAndroidId(input), label).toBe(expected);
    }
  });

  for (const kind of KINDS) {
    it(`${kind} canonical 单行：数字 0 与 '0' 折叠同一行（第二次写不新增行）`, () => {
      const r1 = addSingle(kind, rowFor(kind, 11, USB, 0));
      const r2 = addSingle(kind, rowFor(kind, 12, WIFI, '0')); // 内容不同 ⇒ 折叠只能来自 (physical, epoch, '0') 键
      expect(r1.isNew).toBe(true);
      expect(r2.isNew).toBe(false);
      expect(Number(r2.id)).toBe(Number(r1.id));
      expect(countRows(kind)).toBe(1);
      expect(selectAll(kind)[0].android_id).toBe('0');
    });

    it(`${kind} canonical 单行：数字 123 与 '123' 折叠同一行`, () => {
      const r1 = addSingle(kind, rowFor(kind, 13, USB, 123));
      const r2 = addSingle(kind, rowFor(kind, 14, WIFI, '123'));
      expect(r2.isNew).toBe(false);
      expect(Number(r2.id)).toBe(Number(r1.id));
      expect(countRows(kind)).toBe(1);
      expect(selectAll(kind)[0].android_id).toBe('123');
    });

    it(`${kind} canonical 单行：''/null/纯空白落 NULL（与既有口径一致，不参与折叠）`, () => {
      for (const n of [15, 16, 17]) {
        expect(addSingle(kind, rowFor(kind, n, USB, n === 15 ? '' : n === 16 ? null : '   ')).isNew).toBe(true);
      }
      expect(countRows(kind)).toBe(3);
      expect(selectAll(kind).every((r) => r.android_id === null)).toBe(true);
    });

    it(`${kind} batch 六态：0/'0' 与 123/'123' 各折叠 1 行，''/null/空白落 NULL 不受索引约束`, () => {
      const res = addBatch(kind, [
        rowFor(kind, 21, USB, 0),
        rowFor(kind, 22, WIFI, '0'),
        rowFor(kind, 23, USB, 123),
        rowFor(kind, 24, WIFI, '123'),
        rowFor(kind, 25, USB, ''),
        rowFor(kind, 26, WIFI, null),
        rowFor(kind, 27, USB, '   '),
      ]);
      expect(res.inserted).toBe(5);
      expect(res.skipped).toBe(2);
      const rows = selectAll(kind);
      expect(rows).toHaveLength(5);
      expect(rows.filter((r) => r.android_id === '0')).toHaveLength(1);
      expect(rows.filter((r) => r.android_id === '123')).toHaveLength(1);
      expect(rows.filter((r) => r.android_id === null)).toHaveLength(3);
      expect(rows.every((r) => r.physical_device_id === CANON_A)).toBe(true);
    });
  }

  it('addMmsBatch newRecords.androidId 同口径（数字 0 → "0"，取不到 → null）', () => {
    const res = dbMod.addMmsBatch([rowFor('mms', 31, USB, 0), rowFor('mms', 32, USB, null)]);
    expect(res.newRecords).toHaveLength(2);
    expect(res.newRecords![0].androidId).toBe('0');
    expect(res.newRecords![1].androidId).toBeNull();
  });

  it('旧单行路径（不传 canonical）：数字 0 与字符串 "0" 同判据走旧 (android_id,device_id) 去重', () => {
    const r1 = dbMod.addCall({ time: 'a1', direction: '来电', number: '13720000001', device_id: USB, android_id: 0 });
    const r2 = dbMod.addCall({ time: 'a2', direction: '来电', number: '13720000002', device_id: USB, android_id: '0' });
    expect(r1.isNew).toBe(true);
    expect(r2.isNew).toBe(false); // 修复前：r1 落 NULL ⇒ r2 查不到、内容键又不同 ⇒ 静默第二行
    expect(Number(r2.id)).toBe(Number(r1.id));
    expect(countRows('calls')).toBe(1);
    expect(selectAll('calls')[0].android_id).toBe('0');
  });
});
