/**
 * T13 ④a 通信域统一查询通道契约测试（任务书《开发任务书-通信组-M3.md》§4.2）。
 *
 * 覆盖（逐通道 querySms / queryCalls / queryMms + queryMmsAttachments）：
 *  - envelope 形状 { rows, total }（§3.2）；
 *  - total = 过滤后**全量**计数（非当前页行数）；
 *  - **排序钉死**：构造 id 序 ≠ time 序样本（含同 time 异 id 的次级键样本），
 *    断言 time DESC, id DESC（§3.3 / §8.10 防回退）；
 *  - number 精确过滤；q 口径（sms=number|content；call 只 number；
 *    mms=number|subject|content——call 的 direction 串号必须不命中）；
 *  - 分页 offset（翻页无重叠无遗漏）；
 *  - 非法 limit/offset → { error }（queryDocuments 同口径）；
 *  - 常量钉死：COMM_QUERY_ORDER === 'time DESC, id DESC'、默认 limit 200；
 *  - **H 裁决行为变更回归**：旧 getMms 排序由 id DESC 改为 COMM_QUERY_ORDER，
 *    用同款 id 序 ≠ time 序样本钉死；getSmsByNumber/searchSms 值不变仅出处归一。
 *    （④ parity 收口 2026-09-19：旧 getCalls 通道与同名函数已删净，其对应用例随删；
 *    getMms 永留【workbench 消费】，本段回归钉继续有效。）
 *
 * 模式 = test/ios/importer.test.js：vi.mock('electron') + 真 initDb + 临时库直插，
 * 零真实网络/设备。显式 id 插入（不依赖 AUTOINCREMENT 起点）。
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import type { CallRow } from '../../src/db/types';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-commquery-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

const dbFile = path.join(tmpDir, 'android_monitor.db');

type AnyRow = Record<string, unknown>;
type Envelope = { rows: AnyRow[]; total: number };
type DbJs = {
  initDb: () => void;
  COMM_QUERY_ORDER: string;
  COMM_QUERY_DEFAULT_LIMIT: number;
  querySms: (input?: Record<string, unknown>) => Envelope | { error: string };
  queryCalls: (input?: Record<string, unknown>) => Envelope | { error: string };
  queryMms: (input?: Record<string, unknown>) => Envelope | { error: string };
  queryMmsAttachments: (input?: { mmsId?: number }) => Envelope | { error: string };
  getMms: (limit?: number, offset?: number) => AnyRow[];
  getSmsByNumber: (number: string, limit?: number) => AnyRow[];
  searchSms: (keyword: string, limit?: number) => AnyRow[];
};

// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const dbJs: DbJs = await import('../../src/database.js');

type SqliteDb = InstanceType<typeof Database>;

function open(): SqliteDb {
  return new Database(dbFile);
}

function x(sql: string, ...params: unknown[]): void {
  const db = open();
  try {
    db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
}

/** 解包信封：意外 { error } 直接抛（让断言失败信息可读） */
function okEnv(res: Envelope | { error: string }): Envelope {
  if ('error' in res) throw new Error(`意外错误信封：${JSON.stringify(res)}`);
  return res;
}

const idSeq = (rows: AnyRow[]): number[] => rows.map((r) => Number(r.id));

/** 钉死排序的公共样本：id 序（1,2,3,4）≠ time 序，且 4 与 1 同 time（测次级键 id DESC） */
function seedOrderSample(table: 'calls' | 'sms' | 'mms'): void {
  const extra =
    table === 'mms'
      ? 'subject, content, attachment_count'
      : table === 'sms'
        ? 'content'
        : 'duration';
  const extraVal =
    table === 'mms' ? "'主题A','正文A',0" : table === 'sms' ? "'内容占位'" : "'60'";
  const cols = `time, direction, number, ${extra}`;
  const t = (id: number) =>
    id === 1 || id === 4
      ? '2026-03-03 10:00:00'
      : id === 2
        ? '2026-01-01 10:00:00'
        : '2026-02-02 10:00:00';
  for (const id of [1, 2, 3, 4]) {
    x(
      `INSERT INTO ${table} (id, ${cols}) VALUES (?, ?, '接收', '13800000001', ${extraVal})`,
      id,
      t(id),
    );
  }
}
/** 期望：time DESC 主键（3/1+4 组），同时间按 id DESC → [4,1,3,2] */
const ORDER_EXPECT = [4, 1, 3, 2];

beforeAll(() => {
  dbJs.initDb();
});

afterEach(() => {
  x('DELETE FROM mms_attachments');
  x('DELETE FROM mms');
  x('DELETE FROM sms');
  x('DELETE FROM calls');
});

/* ==================== 常量钉死（§3.3） ==================== */

describe('排序/默认值常量出处钉死', () => {
  it('COMM_QUERY_ORDER == "time DESC, id DESC"，COMM_QUERY_DEFAULT_LIMIT == 200', () => {
    expect(dbJs.COMM_QUERY_ORDER).toBe('time DESC, id DESC');
    expect(dbJs.COMM_QUERY_DEFAULT_LIMIT).toBe(200);
  });
});

/* ==================== envelope / 排序 / total ==================== */

describe('sms:query querySms', () => {
  it('envelope 形状 = { rows, total }（键不多不少）', () => {
    seedOrderSample('sms');
    const res = okEnv(dbJs.querySms({}));
    expect(Object.keys(res).sort()).toEqual(['rows', 'total']);
  });

  it('排序钉死 time DESC, id DESC（id 序 ≠ time 序样本 + 同 time 次级键）', () => {
    seedOrderSample('sms');
    expect(idSeq(okEnv(dbJs.querySms({})).rows)).toEqual(ORDER_EXPECT);
  });

  it('total = 过滤后全量计数（limit 只裁 rows 不裁 total）', () => {
    for (let i = 1; i <= 5; i++) {
      x("INSERT INTO sms (id, time, direction, number, content) VALUES (?, ?, '接收', '13800000001', ?)",
        i, `2026-01-0${i} 10:00:00`, `消息${i}`);
    }
    x("INSERT INTO sms (id, time, direction, number, content) VALUES (6, '2026-01-06 10:00:00', '接收', '13900000002', '别人的')");
    const page = okEnv(dbJs.querySms({ number: '13800000001', limit: 2 }));
    expect(page.rows).toHaveLength(2);
    expect(page.total).toBe(5);
    // 翻页无重叠无遗漏
    const p0 = idSeq(okEnv(dbJs.querySms({ number: '13800000001', limit: 2, offset: 0 })).rows);
    const p1 = idSeq(okEnv(dbJs.querySms({ number: '13800000001', limit: 2, offset: 2 })).rows);
    const p2 = idSeq(okEnv(dbJs.querySms({ number: '13800000001', limit: 2, offset: 4 })).rows);
    expect([...p0, ...p1, ...p2].sort()).toEqual([1, 2, 3, 4, 5]);
    expect(p2).toHaveLength(1);
  });

  it('q 命中 number OR content；number+q 可叠加（AND）', () => {
    x("INSERT INTO sms (id, time, direction, number, content) VALUES (1, '2026-01-01 10:00:00', '接收', '13800000001', '开庭通知：请按时到庭')");
    x("INSERT INTO sms (id, time, direction, number, content) VALUES (2, '2026-01-02 10:00:00', '接收', '106913678901', '您的验证码是 1234')");
    x("INSERT INTO sms (id, time, direction, number, content) VALUES (3, '2026-01-03 10:00:00', '接收', '13900000002', '与主题无关')");
    expect(idSeq(okEnv(dbJs.querySms({ q: '开庭' })).rows)).toEqual([1]);
    // 命中号码列本身（number OR content 口径）
    expect(idSeq(okEnv(dbJs.querySms({ q: '1380000' })).rows)).toEqual([1]);
    // 叠加：号码过滤 ∧ 关键词
    expect(idSeq(okEnv(dbJs.querySms({ number: '13800000001', q: '1234' })).rows)).toEqual([]);
    expect(okEnv(dbJs.querySms({ number: '13800000001', q: '1234' })).total).toBe(0);
  });

  it('空串/null 的 number/q = 不过滤该维；q 两端空白被 trim', () => {
    x("INSERT INTO sms (id, time, direction, number, content) VALUES (1, '2026-01-01 10:00:00', '接收', 'A', 'x')");
    expect(okEnv(dbJs.querySms({ number: '', q: '  ' })).total).toBe(1);
    expect(okEnv(dbJs.querySms({ number: null, q: null })).total).toBe(1);
    expect(okEnv(dbJs.querySms({ q: ' x ' })).total).toBe(1);
  });

  it('非法 limit/offset 回 { error }（负数/小数/字符串）', () => {
    expect(dbJs.querySms({ limit: -1 })).toEqual({ error: 'limit 必须为非负整数' });
    expect(dbJs.querySms({ limit: 1.5 })).toEqual({ error: 'limit 必须为非负整数' });
    expect(dbJs.querySms({ offset: '2' })).toEqual({ error: 'offset 必须为非负整数' });
    expect(dbJs.querySms({ limit: 0 })).toMatchObject({ rows: [], total: 0 });
  });
});

describe('call:query queryCalls', () => {
  it('envelope + 排序钉死（同一样本口径）', () => {
    seedOrderSample('calls');
    const res = okEnv(dbJs.queryCalls({}));
    expect(Object.keys(res).sort()).toEqual(['rows', 'total']);
    expect(idSeq(res.rows)).toEqual(ORDER_EXPECT);
  });

  it('q 只命中 number（direction 含关键词必须不出局也不命中）', () => {
    x("INSERT INTO calls (id, time, direction, number, duration) VALUES (1, '2026-01-01 10:00:00', '关键词在方向列', '13800000001', '60')");
    x("INSERT INTO calls (id, time, direction, number, duration) VALUES (2, '2026-01-02 10:00:00', '接收', '13900000002', '30')");
    expect(idSeq(okEnv(dbJs.queryCalls({ q: '关键词' })).rows)).toEqual([]);
    expect(idSeq(okEnv(dbJs.queryCalls({ q: '139' })).rows)).toEqual([2]);
  });

  it('number 过滤 + total 全量 + offset 分页', () => {
    for (let i = 1; i <= 3; i++) {
      x("INSERT INTO calls (id, time, direction, number, duration) VALUES (?, ?, '接收', '13800000001', '60')",
        i, `2026-02-0${i} 09:00:00`);
    }
    x("INSERT INTO calls (id, time, direction, number, duration) VALUES (4, '2026-02-04 09:00:00', '接收', '13900000002', '5')");
    const r = okEnv(dbJs.queryCalls({ number: '13800000001', limit: 2 }));
    expect(r.total).toBe(3);
    expect(idSeq(r.rows)).toEqual([3, 2]);
    expect(idSeq(okEnv(dbJs.queryCalls({ number: '13800000001', limit: 2, offset: 2 })).rows)).toEqual([1]);
  });

  it('非法分页回 { error }', () => {
    expect(dbJs.queryCalls({ limit: -3 })).toHaveProperty('error');
  });
});

/* ==================== EC20 通话结果列：type/API 契约 ==================== */

/**
 * 生产事故（call id 28408）：EC20 已把 call_status='rejected' 写进 calls，
 * 但共享 CallRow 类型与通话读口没有声明/暴露这三列 ⇒ 接口消费方无法如实显示结果。
 * 这里同时钉住：
 *  A. 类型契约：src/db/types.ts 的 CallRow 必须接受三列（tsc 门禁，运行时只做形状回读）；
 *  B. API 契约：call:query（queryCalls）SELECT * 原样透出三列，值不做二次改写。
 */
describe('EC20 通话结果列 type/API 契约', () => {
  it('共享 CallRow 类型接受 call_status / call_end_ms / joined_mid_call', () => {
    const row: CallRow = {
      id: 28408,
      time: '2026-11-24T06:58:57.528Z',
      direction: '呼入',
      number: '18500006523',
      duration: '0:00:08',
      call_status: 'failed',
      call_end_ms: 1_795_503_546_460,
      joined_mid_call: 0,
    };
    expect(row.call_status).toBe('failed');
    expect(row.call_end_ms).toBe(1_795_503_546_460);
    expect(row.joined_mid_call).toBe(0);
  });

  it('call:query 原样返回三列（rejected + 结束时刻 + 中途接入标记）', () => {
    x(
      `INSERT INTO calls
         (id, time, direction, number, duration, call_status, call_end_ms, joined_mid_call)
       VALUES (28408, '2026-11-24T06:58:57.528Z', '呼入', '18500006523', '0:00:08', 'rejected', 1795503546460, 0)`,
    );

    const res = okEnv(dbJs.queryCalls({}));
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0]).toMatchObject({
      id: 28408,
      call_status: 'rejected',
      call_end_ms: 1_795_503_546_460,
      joined_mid_call: 0,
    });
  });
});

describe('mms:query queryMms', () => {
  it('envelope + 排序钉死（同一样本口径）', () => {
    seedOrderSample('mms');
    const res = okEnv(dbJs.queryMms({}));
    expect(Object.keys(res).sort()).toEqual(['rows', 'total']);
    expect(idSeq(res.rows)).toEqual(ORDER_EXPECT);
  });

  it('q 命中 number OR subject OR content（三列各自单独可命中）', () => {
    x("INSERT INTO mms (id, time, direction, number, subject, content, attachment_count) VALUES (1, '2026-01-01 10:00:00', '接收', '13800000001', '送达主题', '普通正文', 0)");
    x("INSERT INTO mms (id, time, direction, number, subject, content, attachment_count) VALUES (2, '2026-01-02 10:00:00', '接收', '13900000002', '普通主题', '正文含传票字样', 0)");
    x("INSERT INTO mms (id, time, direction, number, subject, content, attachment_count) VALUES (3, '2026-01-03 10:00:00', '接收', '10687777001', '无关', '无关', 0)");
    expect(idSeq(okEnv(dbJs.queryMms({ q: '送达' })).rows)).toEqual([1]); // subject 命中
    expect(idSeq(okEnv(dbJs.queryMms({ q: '传票' })).rows)).toEqual([2]); // content 命中
    expect(idSeq(okEnv(dbJs.queryMms({ q: '1068' })).rows)).toEqual([3]); // number 命中
    expect(okEnv(dbJs.queryMms({ q: '无关' })).total).toBe(1);
  });

  it('NULL subject 行不炸 LIKE（NULL 参与 OR 判定按未知处理）', () => {
    x("INSERT INTO mms (id, time, direction, number, subject, content, attachment_count) VALUES (1, '2026-01-01 10:00:00', '接收', '13800000001', NULL, NULL, 0)");
    x("INSERT INTO mms (id, time, direction, number, subject, content, attachment_count) VALUES (2, '2026-01-02 10:00:00', '接收', '13800000001', '有主题', '有正文', 0)");
    expect(idSeq(okEnv(dbJs.queryMms({ q: '有主题' })).rows)).toEqual([2]);
    expect(okEnv(dbJs.queryMms({ number: '13800000001' })).total).toBe(2);
  });
});

/* ==================== mms:attachments ==================== */

describe('mms:attachments queryMmsAttachments', () => {
  it('envelope { rows, total=rows.length }，按 id 升序自然序', () => {
    x("INSERT INTO mms (id, time, direction, number) VALUES (1, '2026-01-01 10:00:00', '接收', 'A')");
    x("INSERT INTO mms (id, time, direction, number) VALUES (2, '2026-01-02 10:00:00', '接收', 'B')");
    // 先插大 id 再插小 id 不现实（AUTOINCREMENT），显式 id 交错两彩信的附件
    x("INSERT INTO mms_attachments (id, mms_id, part_id, content_type, filename, filepath, file_size) VALUES (3, 1, 'p3', 'image/jpeg', 'c.jpg', NULL, 3)");
    x("INSERT INTO mms_attachments (id, mms_id, part_id, content_type, filename, filepath, file_size) VALUES (1, 1, 'p1', 'image/png', 'a.png', NULL, 1)");
    x("INSERT INTO mms_attachments (id, mms_id, part_id, content_type, filename, filepath, file_size) VALUES (2, 2, 'p2', 'audio/amr', 'b.amr', NULL, 2)");
    const res = okEnv(dbJs.queryMmsAttachments({ mmsId: 1 }));
    expect(Object.keys(res).sort()).toEqual(['rows', 'total']);
    expect(idSeq(res.rows)).toEqual([1, 3]); // id 升序（插入序是 3→1）
    expect(res.total).toBe(2);
    // 空集也走信封
    expect(dbJs.queryMmsAttachments({ mmsId: 999 })).toEqual({ rows: [], total: 0 });
  });

  it('④a 终裁 D-5：mmsId 非正整数（缺省/0/负/小数/字符串）回 { error }，不抛异常', () => {
    const msg = 'mmsId 必须为正整数';
    expect(() => dbJs.queryMmsAttachments({})).not.toThrow();
    expect(dbJs.queryMmsAttachments({})).toEqual({ error: msg });
    expect(dbJs.queryMmsAttachments()).toEqual({ error: msg });
    expect(dbJs.queryMmsAttachments({ mmsId: 0 })).toEqual({ error: msg });
    expect(dbJs.queryMmsAttachments({ mmsId: -1 })).toEqual({ error: msg });
    expect(dbJs.queryMmsAttachments({ mmsId: 1.5 })).toEqual({ error: msg });
    expect(dbJs.queryMmsAttachments({ mmsId: '1' as unknown as number })).toEqual({ error: msg });
  });
});

/* ==================== H 裁决：旧通道排序统一（行为变更回归） ==================== */

describe('④a H 裁决 · 旧读通道排序统一（B2 行为变更钉死）', () => {
  it('getMms：id DESC → time DESC, id DESC（新行为钉死）', () => {
    seedOrderSample('mms');
    expect(idSeq(dbJs.getMms(10, 0))).toEqual(ORDER_EXPECT);
  });

  it('getSmsByNumber / searchSms：值不变（本就是 COMM_QUERY_ORDER，仅出处归一）', () => {
    seedOrderSample('sms');
    expect(idSeq(dbJs.getSmsByNumber('13800000001', 50))).toEqual(ORDER_EXPECT);
    expect(idSeq(dbJs.searchSms('内容占位', 50))).toEqual(ORDER_EXPECT);
  });
});
