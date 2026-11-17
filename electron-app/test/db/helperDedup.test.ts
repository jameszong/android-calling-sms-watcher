/**
 * B3（辅助 APK 兜底重复行清理，2026-11-13）：src/db/helperDedup.ts 契约测试。
 *
 * 建库模式 = test/db/courtPhoneService.test.ts：vi.mock('electron') + 真 initDb +
 * better-sqlite3 直连临时库（**不手抄 DDL**，保证测试库形状 = 生产库形状：
 * notif:/live:/helper: 三前缀的落库列、physical_device_id/identity_epoch、
 * court_documents / court_hearings / call_recordings 三张软引用表俱在）。
 * openDb 是短连接 ⇒ 必须落临时文件，`:memory:` 不可用（夹具随连接销毁）。
 *
 * 覆盖面（逐面对应实现侧 JSDoc 的红线编号）：
 *  A. 配对删除：helper+notif 同短信 ⇒ 删 notif；helper+live 同通话 ⇒ 删 live；
 *     helper 行与 provider 行恒存活；
 *  B. 不删条件：号码不同 / 正文不同 / 超窗（>10 分钟）/ 窗边界（=10 分钟）双向钉死；
 *     时间不可解析（脏串、空串、NULL）⇒ 一律不删（fail-closed：宁可留重复不猜时间）；
 *  C. **只删合成来源**：android_id 为纯数字（provider）、NULL、'ios:' 前缀的行
 *     即便 number/content/time 与 helper 行完全相同也不动；
 *  D. 通话：live number='未知' 分支删；方向**不参与**配对（墙钟估算 vs 设备真值）；
 *  E. 假短信精确等值删；带前/后缀、缺句号、正文含该句 ⇒ 不删；provider/helper 同串不删；
 *     他机不删；被文书/开庭引用 ⇒ 跳过并计入 fakeSkipped（不制造悬空引用）；
 *  F. 软引用改挂：court_documents.sms_id / court_hearings.source_sms_id /
 *     call_recordings.call_id 改挂到存活的 helper 行；calls.recording_file 仅在 keeper
 *     行为空时搬（已有值绝不覆盖，与 finalizeRecording 同纪律）；未配成对的引用不动；
 *  G. 幂等：第二遍三个删除计数恒 0，行数不变；
 *  H. 设备隔离：另一 device_id 的重复行/假短信不动；
 *  I. 1:1 消费：一条 helper 锚点至多吸收一条兜底行（防「两次真实事件只导入一条」误删）；
 *  J. 入参守卫：空 / 纯空白 / 非串 serial ⇒ throw 且零副作用；
 *  K. 事务原子性：中途语句失败 ⇒ 整体回滚（三类行一条都没少）；
 *  L. 纯函数表驱动：parseTimeMs / parseAndroidIdEpochMs / matchFallbackPairs / 两个键函数。
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-helper-dedup-'));
vi.mock('electron', () => ({ app: { getPath: () => tmpDir } }));

const dbFile = path.join(tmpDir, 'android_monitor.db');

// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const dbMod: { initDb: () => void } = await import('../../src/database.js');

import {
  dedupeHelperFallbacks,
  parseTimeMs,
  parseAndroidIdEpochMs,
  matchFallbackPairs,
  smsPairKeys,
  callPairKeys,
  MIUI_FOREGROUND_SERVICE_BODY,
  HELPER_DEDUPE_WINDOW_MS,
  type DedupeRow,
} from '../../src/db/helperDedup';

type SqliteDb = InstanceType<typeof Database>;
type Params = Record<string, unknown>;

function exec(sql: string): void {
  const db = open();
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

function run(sql: string, params?: Params): number {
  const db = open();
  try {
    return params === undefined ? db.prepare(sql).run().changes : db.prepare(sql).run(params).changes;
  } finally {
    db.close();
  }
}

function all<T = Record<string, unknown>>(sql: string, params?: Params): T[] {
  const db = open();
  try {
    return (params === undefined ? db.prepare(sql).all() : db.prepare(sql).all(params)) as T[];
  } finally {
    db.close();
  }
}

function open(): SqliteDb {
  return new Database(dbFile);
}

/** 写侧真实时间形态（三条链的 time 列都是 toISOString()） */
const T0 = Date.UTC(2026, 10, 13, 5, 0, 0);
const iso = (offsetMs: number): string => new Date(T0 + offsetMs).toISOString();
const MIN = 60_000;

const S = 'SERIAL-A9';
const OTHER = 'SERIAL-OTHER';

interface SeedSms {
  time: string | null;
  device: string;
  androidId?: string | null;
  number?: string | null;
  content?: string | null;
  direction?: string;
}

function insertSms(row: SeedSms): number {
  const res = run(
    `INSERT INTO sms (time, direction, number, content, device_id, android_id)
     VALUES (:time, :direction, :number, :content, :device, :androidId)`,
    {
      time: row.time,
      direction: row.direction ?? '接收',
      number: row.number ?? '12368',
      content: row.content ?? '您有一条电子送达信息',
      device: row.device,
      androidId: row.androidId ?? null,
    },
  );
  return Number(all<{ id: number }>('SELECT MAX(id) AS id FROM sms')[0].id);
}

interface SeedCall {
  time: string | null;
  device: string;
  androidId?: string | null;
  number?: string | null;
  direction?: string;
  recordingFile?: string | null;
}

function insertCall(row: SeedCall): number {
  run(
    `INSERT INTO calls (time, direction, number, duration, device_id, recording_file, android_id)
     VALUES (:time, :direction, :number, :duration, :device, :recordingFile, :androidId)`,
    {
      time: row.time,
      direction: row.direction ?? '呼入',
      number: row.number ?? '13800001111',
      duration: '0:01:00',
      device: row.device,
      recordingFile: row.recordingFile ?? null,
      androidId: row.androidId ?? null,
    },
  );
  return Number(all<{ id: number }>('SELECT MAX(id) AS id FROM calls')[0].id);
}

function insertDoc(smsId: number, name = '传票.pdf'): number {
  run(`INSERT INTO court_documents (sms_id, document_name, status) VALUES (:sid, :name, 'completed')`, {
    sid: smsId,
    name,
  });
  return Number(all<{ id: number }>('SELECT MAX(id) AS id FROM court_documents')[0].id);
}

function insertHearing(smsId: number): number {
  run(
    `INSERT INTO court_hearings (court_name, case_number, hearing_time, source_sms_id)
     VALUES ('某法院', :caseNo, '2026-12-01 09:00:00', :sid)`,
    { sid: smsId, caseNo: '（2026）云0111民初1号' },
  );
  return Number(all<{ id: number }>('SELECT MAX(id) AS id FROM court_hearings')[0].id);
}

function insertRecording(callId: number, masterPath = 'X:\\录音\\a.wav'): number {
  run(
    `INSERT INTO call_recordings (device_serial, call_start_ms, status, call_id, master_path)
     VALUES (:serial, :ms, 'finalized', :cid, :mp)`,
    { serial: S, ms: T0, cid: callId, mp: masterPath },
  );
  return Number(all<{ id: number }>('SELECT MAX(id) AS id FROM call_recordings')[0].id);
}

function smsIds(device?: string): number[] {
  const rows =
    device === undefined
      ? all<{ id: number }>('SELECT id FROM sms ORDER BY id ASC')
      : all<{ id: number }>('SELECT id FROM sms WHERE device_id = :device ORDER BY id ASC', { device });
  return rows.map((r) => Number(r.id));
}

function callIds(device?: string): number[] {
  const rows =
    device === undefined
      ? all<{ id: number }>('SELECT id FROM calls ORDER BY id ASC')
      : all<{ id: number }>('SELECT id FROM calls WHERE device_id = :device ORDER BY id ASC', { device });
  return rows.map((r) => Number(r.id));
}

function notifIds(): string[] {
  return all<{ android_id: string }>(`SELECT android_id FROM sms WHERE android_id LIKE 'notif:%' ORDER BY id ASC`).map(
    (x) => String(x.android_id),
  );
}

beforeAll(() => {
  dbMod.initDb();
});

beforeEach(() => {
  exec('DELETE FROM sms');
  exec('DELETE FROM calls');
  exec('DELETE FROM court_documents');
  exec('DELETE FROM court_hearings');
  exec('DELETE FROM call_recordings');
});

/* ==================== A/B/C：短信配对与「只删合成来源」 ==================== */

describe('B3 短信：helper ⇄ notif 配对', () => {
  it('同号码同正文且在窗内 ⇒ 只删 notif 行，helper 行存活', () => {
    const keeper = insertSms({ time: iso(0), androidId: 'helper:1001', device: S });
    insertSms({ time: iso(2 * MIN), androidId: 'notif:abc0001', device: S });
    expect(dedupeHelperFallbacks(S, dbFile)).toMatchObject({ smsDeleted: 1 });
    expect(smsIds()).toEqual([keeper]);
  });

  it('号码不同 ⇒ 不删；正文不同 ⇒ 不删', () => {
    insertSms({ time: iso(0), number: '12368', content: '甲', androidId: 'helper:1', device: S });
    const otherNumber = insertSms({ time: iso(MIN), number: '10086', content: '甲', androidId: 'notif:n1', device: S });
    const otherContent = insertSms({ time: iso(MIN), number: '12368', content: '乙', androidId: 'notif:n2', device: S });
    expect(dedupeHelperFallbacks(S, dbFile)).toMatchObject({ smsDeleted: 0 });
    expect(smsIds()).toEqual(expect.arrayContaining([otherNumber, otherContent]));
  });

  it('时间窗边界：Δ=±10 分钟整删，越界 1 秒不删', () => {
    insertSms({ time: iso(0), content: '边界甲', androidId: 'helper:11', device: S });
    insertSms({ time: iso(HELPER_DEDUPE_WINDOW_MS), content: '边界甲', androidId: 'notif:e1', device: S });
    insertSms({ time: iso(0), content: '边界乙', androidId: 'helper:12', device: S });
    insertSms({ time: iso(HELPER_DEDUPE_WINDOW_MS + 1000), content: '边界乙', androidId: 'notif:e2', device: S });
    insertSms({ time: iso(0), content: '边界丙', androidId: 'helper:13', device: S });
    insertSms({ time: iso(-HELPER_DEDUPE_WINDOW_MS), content: '边界丙', androidId: 'notif:e3', device: S });
    insertSms({ time: iso(0), content: '边界丁', androidId: 'helper:14', device: S });
    insertSms({ time: iso(-HELPER_DEDUPE_WINDOW_MS - 1000), content: '边界丁', androidId: 'notif:e4', device: S });
    expect(dedupeHelperFallbacks(S, dbFile)).toMatchObject({ smsDeleted: 2 });
    expect(notifIds()).toEqual(['notif:e2', 'notif:e4']);
  });

  it('时间不可解析 / NULL / 空串 ⇒ 一律不删（候选侧脏与锚点侧脏都钉）', () => {
    insertSms({ time: iso(0), content: '脏时间', androidId: 'helper:21', device: S });
    insertSms({ time: null, content: '脏时间', androidId: 'notif:t1', device: S });
    insertSms({ time: '', content: '脏时间', androidId: 'notif:t2', device: S });
    insertSms({ time: '2026/11/13 下午1:00:00', content: '脏时间', androidId: 'notif:t3', device: S });
    expect(dedupeHelperFallbacks(S, dbFile)).toMatchObject({ smsDeleted: 0 });
    expect(notifIds()).toEqual(['notif:t1', 'notif:t2', 'notif:t3']);

    exec('DELETE FROM sms');
    insertSms({ time: '乱码', content: '脏锚点', androidId: 'helper:22', device: S });
    insertSms({ time: iso(0), content: '脏锚点', androidId: 'notif:t4', device: S });
    expect(dedupeHelperFallbacks(S, dbFile)).toMatchObject({ smsDeleted: 0 });
  });

  it('只删合成来源：provider 纯数字 / NULL android_id / ios: 前缀行完全相同也不动', () => {
    insertSms({ time: iso(0), content: '同一句话', androidId: 'helper:31', device: S });
    const providerRow = insertSms({ time: iso(MIN), content: '同一句话', androidId: '8888', device: S });
    const nullIdRow = insertSms({ time: iso(MIN), content: '同一句话', androidId: null, device: S });
    const iosRow = insertSms({ time: iso(MIN), content: '同一句话', androidId: 'ios:77', device: S });
    expect(dedupeHelperFallbacks(S, dbFile)).toMatchObject({ smsDeleted: 0 });
    expect(smsIds()).toEqual(expect.arrayContaining([providerRow, nullIdRow, iosRow]));
  });

  it('他机（另一 device_id）的 helper+notif 重复行不动', () => {
    const otherKeeper = insertSms({ time: iso(0), content: '他机短信', androidId: 'helper:41', device: OTHER });
    const otherNotif = insertSms({ time: iso(MIN), content: '他机短信', androidId: 'notif:o1', device: OTHER });
    expect(dedupeHelperFallbacks(S, dbFile)).toMatchObject({ smsDeleted: 0 });
    expect(smsIds(OTHER)).toEqual(expect.arrayContaining([otherKeeper, otherNotif]));
  });

  it('一条 helper 至多吸收一条 notif（1:1 消费）：两条同内容 notif 只删窗内更近的那条', () => {
    insertSms({ time: iso(0), content: '重复推送', androidId: 'helper:51', device: S });
    const farther = insertSms({ time: iso(9 * MIN), content: '重复推送', androidId: 'notif:p1', device: S });
    const nearer = insertSms({ time: iso(1 * MIN), content: '重复推送', androidId: 'notif:p2', device: S });
    expect(nearer).not.toBe(farther);
    expect(dedupeHelperFallbacks(S, dbFile)).toMatchObject({ smsDeleted: 1 });
    // notif:p1（9 分钟）与 notif:p2（1 分钟）同桶，锚点只有一条 ⇒ 更近的 p2 被配对删除
    expect(notifIds()).toEqual(['notif:p1']);
    expect(smsIds()).toEqual(expect.arrayContaining([farther]));
  });
});

/* ==================== D：通话配对 ==================== */

describe('B3 通话：helper ⇄ live 配对', () => {
  it('同号码在窗内 ⇒ 只删 live 行；helper 行与 provider 话单行恒不动', () => {
    const keeper = insertCall({ time: iso(0), androidId: 'helper:900', device: S });
    const doomed = insertCall({ time: iso(3 * MIN), androidId: `live:${T0 + 3 * MIN}`, device: S });
    const provider = insertCall({ time: iso(3 * MIN), androidId: '777', device: S });
    expect(dedupeHelperFallbacks(S, dbFile)).toMatchObject({ callsDeleted: 1 });
    expect(callIds()).toEqual(expect.arrayContaining([keeper, provider]));
    expect(callIds()).not.toContain(doomed);
  });

  it("live 行号码为「未知」⇒ 窗内即删（实况链拿不到号码是常态）", () => {
    insertCall({ time: iso(0), number: '13800002222', androidId: 'helper:901', device: S });
    insertCall({ time: iso(4 * MIN), number: '未知', androidId: `live:${T0 + 4 * MIN}`, device: S });
    expect(dedupeHelperFallbacks(S, dbFile)).toMatchObject({ callsDeleted: 1 });
  });

  it('号码不同且非「未知」⇒ 不删；超窗 ⇒ 不删', () => {
    insertCall({ time: iso(0), number: '13800003333', androidId: 'helper:902', device: S });
    const diffNumber = insertCall({ time: iso(MIN), number: '13900004444', androidId: `live:${T0 + MIN}`, device: S });
    insertCall({ time: iso(0), number: '13800005555', androidId: 'helper:903', device: S });
    const outOfWindow = insertCall({
      time: iso(30 * MIN),
      number: '13800005555',
      androidId: `live:${T0 + 30 * MIN}`,
      device: S,
    });
    expect(dedupeHelperFallbacks(S, dbFile)).toMatchObject({ callsDeleted: 0 });
    expect(callIds()).toEqual(expect.arrayContaining([diffNumber, outOfWindow]));
  });

  it('方向不参与配对：live 估成「未接」也照样与设备真值行配成对', () => {
    const keeper = insertCall({ time: iso(0), number: '13800006666', direction: '呼入', androidId: 'helper:904', device: S });
    insertCall({
      time: iso(MIN),
      number: '13800006666',
      direction: '未接',
      androidId: `live:${T0 + MIN}`,
      device: S,
    });
    expect(dedupeHelperFallbacks(S, dbFile)).toMatchObject({ callsDeleted: 1 });
    expect(callIds()).toEqual([keeper]);
  });

  it('time 脏但 android_id=live:<startMs> ⇒ 用同行自带起点配对；两路都脏 ⇒ 不删', () => {
    const keeper = insertCall({ time: iso(0), number: '13800007777', androidId: 'helper:905', device: S });
    insertCall({ time: '非时间串', number: '13800007777', androidId: `live:${T0 + 2 * MIN}`, device: S });
    expect(dedupeHelperFallbacks(S, dbFile)).toMatchObject({ callsDeleted: 1 });
    expect(callIds()).toEqual([keeper]);

    exec('DELETE FROM calls');
    insertCall({ time: iso(0), number: '13800008888', androidId: 'helper:906', device: S });
    insertCall({ time: null, number: '13800008888', androidId: 'live:notanumber', device: S });
    expect(dedupeHelperFallbacks(S, dbFile)).toMatchObject({ callsDeleted: 0 });
  });

  it('helper 锚点时间脏 ⇒ 无锚点可比 ⇒ live 行保留（不猜）', () => {
    insertCall({ time: '', number: '13800009999', androidId: 'helper:907', device: S });
    insertCall({ time: iso(0), number: '13800009999', androidId: `live:${T0}`, device: S });
    expect(dedupeHelperFallbacks(S, dbFile)).toMatchObject({ callsDeleted: 0 });
  });
});

/* ==================== E：MIUI 假短信 ==================== */

describe('B3 MIUI 前台服务假短信', () => {
  it('notif 前缀 + 正文精确等值 ⇒ 删（独立于 helper 锚点）', () => {
    insertSms({ time: iso(0), content: MIUI_FOREGROUND_SERVICE_BODY, androidId: 'notif:f1', device: S });
    const keeper = insertSms({ time: iso(0), content: '正常短信', androidId: 'helper:61', device: S });
    const r = dedupeHelperFallbacks(S, dbFile);
    expect(r).toMatchObject({ smsDeleted: 0, fakeDeleted: 1 });
    expect(smsIds()).toEqual([keeper]);
  });

  it('精确等值口径：带前/后缀、缺句号、正文含该句 ⇒ 一律不删', () => {
    insertSms({ time: iso(0), content: `${MIUI_FOREGROUND_SERVICE_BODY} `, androidId: 'notif:g1', device: S });
    insertSms({ time: iso(0), content: `请${MIUI_FOREGROUND_SERVICE_BODY}`, androidId: 'notif:g2', device: S });
    insertSms({ time: iso(0), content: MIUI_FOREGROUND_SERVICE_BODY.replace('。', ''), androidId: 'notif:g3', device: S });
    insertSms({ time: iso(0), content: `详情：${MIUI_FOREGROUND_SERVICE_BODY}`, androidId: 'notif:g4', device: S });
    const r = dedupeHelperFallbacks(S, dbFile);
    expect(r).toMatchObject({ fakeDeleted: 0 });
    expect(notifIds()).toHaveLength(4);
  });

  it('provider/helper 行正文与该句完全相同也不动（只删合成来源）', () => {
    const provider = insertSms({ time: iso(0), content: MIUI_FOREGROUND_SERVICE_BODY, androidId: '6001', device: S });
    const helper = insertSms({ time: iso(0), content: MIUI_FOREGROUND_SERVICE_BODY, androidId: 'helper:62', device: S });
    const r = dedupeHelperFallbacks(S, dbFile);
    expect(r).toMatchObject({ smsDeleted: 0, fakeDeleted: 0 });
    expect(smsIds()).toEqual(expect.arrayContaining([provider, helper]));
  });

  it('他机的假短信不在本机清理射程内', () => {
    insertSms({ time: iso(0), content: MIUI_FOREGROUND_SERVICE_BODY, androidId: 'notif:h1', device: OTHER });
    expect(dedupeHelperFallbacks(S, dbFile)).toMatchObject({ fakeDeleted: 0 });
  });

  it('假短信被文书/开庭引用 ⇒ 跳过不删并计入 fakeSkipped（无锚点可改挂 ⇒ 不制造悬空引用）', () => {
    const referenced = insertSms({ time: iso(0), content: MIUI_FOREGROUND_SERVICE_BODY, androidId: 'notif:i1', device: S });
    const plain = insertSms({ time: iso(MIN), content: MIUI_FOREGROUND_SERVICE_BODY, androidId: 'notif:i2', device: S });
    insertDoc(referenced);
    const r = dedupeHelperFallbacks(S, dbFile);
    expect(r).toMatchObject({ fakeDeleted: 1, fakeSkipped: 1 });
    expect(smsIds()).toEqual([referenced]);
    expect(plain).not.toBe(referenced);

    exec('DELETE FROM sms');
    exec('DELETE FROM court_documents');
    const hearingRef = insertSms({ time: iso(0), content: MIUI_FOREGROUND_SERVICE_BODY, androidId: 'notif:i3', device: S });
    insertHearing(hearingRef);
    const r2 = dedupeHelperFallbacks(S, dbFile);
    expect(r2).toMatchObject({ fakeDeleted: 0, fakeSkipped: 1 });
    expect(smsIds()).toEqual([hearingRef]);
  });
});

/* ==================== F：软引用改挂 ==================== */

describe('B3 软引用改挂（删合成行前先挂到 helper 行）', () => {
  it('court_documents.sms_id 从 notif 行改挂到 helper 行；文书行一条都不删', () => {
    const keeper = insertSms({ time: iso(0), content: '电子送达', androidId: 'helper:71', device: S });
    const doomed = insertSms({ time: iso(MIN), content: '电子送达', androidId: 'notif:d1', device: S });
    insertDoc(doomed);
    insertDoc(keeper, '同号第二条.pdf');
    const before = all<{ n: number }>('SELECT COUNT(*) AS n FROM court_documents')[0].n;
    const r = dedupeHelperFallbacks(S, dbFile);
    expect(r).toMatchObject({ smsDeleted: 1, referencesRepointed: 1 });
    const docs = all<{ sms_id: number }>('SELECT sms_id FROM court_documents ORDER BY id ASC');
    expect(docs).toHaveLength(before);
    expect(docs.every((d) => Number(d.sms_id) === keeper)).toBe(true);
  });

  it('court_hearings.source_sms_id 同规则改挂', () => {
    const keeper = insertSms({ time: iso(0), content: '开庭通知', androidId: 'helper:72', device: S });
    const doomed = insertSms({ time: iso(MIN), content: '开庭通知', androidId: 'notif:d2', device: S });
    insertHearing(doomed);
    const r = dedupeHelperFallbacks(S, dbFile);
    expect(r).toMatchObject({ smsDeleted: 1, referencesRepointed: 1 });
    expect(Number(all<{ source_sms_id: number }>('SELECT source_sms_id FROM court_hearings')[0].source_sms_id)).toBe(
      keeper,
    );
  });

  it('未配成对的行：引用原样保留（不误改挂、不误删）', () => {
    const lonely = insertSms({ time: iso(0), content: '没配上的通知', androidId: 'notif:d3', device: S });
    const docId = insertDoc(lonely);
    const r = dedupeHelperFallbacks(S, dbFile);
    expect(r).toMatchObject({ smsDeleted: 0, referencesRepointed: 0 });
    expect(smsIds()).toEqual([lonely]);
    expect(
      all<{ n: number }>('SELECT COUNT(*) AS n FROM court_documents WHERE id = :id', { id: docId })[0].n,
    ).toBe(1);
  });

  it('call_recordings.call_id 从被删的 live 行改挂到 helper 行', () => {
    const keeper = insertCall({ time: iso(0), number: '13800001234', androidId: 'helper:81', device: S });
    const doomed = insertCall({
      time: iso(2 * MIN),
      number: '13800001234',
      androidId: `live:${T0 + 2 * MIN}`,
      device: S,
    });
    insertRecording(doomed);
    const r = dedupeHelperFallbacks(S, dbFile);
    expect(r).toMatchObject({ callsDeleted: 1 });
    expect(Number(all<{ call_id: number }>('SELECT call_id FROM call_recordings')[0].call_id)).toBe(keeper);
    expect(all<{ n: number }>('SELECT COUNT(*) AS n FROM call_recordings')[0].n).toBe(1);
  });

  it('calls.recording_file：keeper 行为空才搬；已有值绝不覆盖（与 finalizeRecording 同纪律）', () => {
    const keeper = insertCall({ time: iso(0), number: '13800001111', androidId: 'helper:82', device: S });
    insertCall({
      time: iso(MIN),
      number: '13800001111',
      androidId: `live:${T0 + MIN}`,
      recordingFile: 'X:\\录音\\live.wav',
      device: S,
    });
    let r = dedupeHelperFallbacks(S, dbFile);
    expect(r).toMatchObject({ callsDeleted: 1, referencesRepointed: 1 });
    expect(all<{ recording_file: string }>('SELECT recording_file FROM calls WHERE id = :id', { id: keeper })[0]
      .recording_file).toBe('X:\\录音\\live.wav');

    exec('DELETE FROM calls');
    const keeper2 = insertCall({
      time: iso(0),
      number: '13800002222',
      androidId: 'helper:83',
      recordingFile: '既有的.wav',
      device: S,
    });
    insertCall({
      time: iso(MIN),
      number: '13800002222',
      androidId: `live:${T0 + MIN}`,
      recordingFile: '将被删的.wav',
      device: S,
    });
    r = dedupeHelperFallbacks(S, dbFile);
    expect(r).toMatchObject({ callsDeleted: 1, referencesRepointed: 0 });
    expect(all<{ recording_file: string }>('SELECT recording_file FROM calls WHERE id = :id', { id: keeper2 })[0]
      .recording_file).toBe('既有的.wav');
  });

  it('live 行无 recording_file ⇒ 不搬（keeper 保持原状，不写空串）', () => {
    const keeper = insertCall({ time: iso(0), number: '13800003333', androidId: 'helper:84', device: S });
    insertCall({ time: iso(MIN), number: '13800003333', androidId: `live:${T0 + MIN}`, device: S });
    const r = dedupeHelperFallbacks(S, dbFile);
    expect(r).toMatchObject({ callsDeleted: 1, referencesRepointed: 0 });
    expect(
      all<{ recording_file: string | null }>('SELECT recording_file FROM calls WHERE id = :id', { id: keeper })[0]
        .recording_file,
    ).toBeNull();
  });
});

/* ==================== G/J/K：幂等、守卫、事务 ==================== */

describe('B3 幂等 / 入参守卫 / 事务原子性', () => {
  it('幂等：第二遍三个删除计数恒 0，行数完全不变', () => {
    const keeper = insertSms({ time: iso(0), content: '电子送达', androidId: 'helper:101', device: S });
    insertSms({ time: iso(MIN), content: '电子送达', androidId: 'notif:q1', device: S });
    const callKeeper = insertCall({ time: iso(0), number: '13800000000', androidId: 'helper:201', device: S });
    insertCall({ time: iso(MIN), number: '13800000000', androidId: `live:${T0 + MIN}`, device: S });
    insertSms({ time: iso(0), content: MIUI_FOREGROUND_SERVICE_BODY, androidId: 'notif:q2', device: S });
    expect(dedupeHelperFallbacks(S, dbFile)).toEqual({
      smsDeleted: 1,
      callsDeleted: 1,
      fakeDeleted: 1,
      referencesRepointed: 0,
      fakeSkipped: 0,
    });
    const snapshotSms = smsIds();
    const snapshotCalls = callIds();
    expect(dedupeHelperFallbacks(S, dbFile)).toEqual({
      smsDeleted: 0,
      callsDeleted: 0,
      fakeDeleted: 0,
      referencesRepointed: 0,
      fakeSkipped: 0,
    });
    expect(smsIds()).toEqual(snapshotSms);
    expect(callIds()).toEqual(snapshotCalls);
    expect(snapshotSms).toEqual([keeper]);
    expect(snapshotCalls).toEqual([callKeeper]);
  });

  it('空 serial / 纯空白 / 非字符串 ⇒ throw（绝不以空串匹配删除）且零副作用', () => {
    insertSms({ time: iso(0), content: '甲', androidId: 'helper:1', device: S });
    insertSms({ time: iso(MIN), content: '甲', androidId: 'notif:z1', device: S });
    expect(() => dedupeHelperFallbacks('', dbFile)).toThrow(/deviceSerial/);
    expect(() => dedupeHelperFallbacks('   ', dbFile)).toThrow(/deviceSerial/);
    expect(() => dedupeHelperFallbacks(undefined as unknown as string, dbFile)).toThrow(/deviceSerial/);
    expect(() => dedupeHelperFallbacks(null as unknown as string, dbFile)).toThrow(/deviceSerial/);
    expect(() => dedupeHelperFallbacks(12345 as unknown as string, dbFile)).toThrow(/deviceSerial/);
    expect(smsIds()).toHaveLength(2);
  });

  it('事务原子性：短信删除已执行、通话删除中途失败 ⇒ 整体回滚（一条都没少）', () => {
    insertSms({ time: iso(0), content: '电子送达', androidId: 'helper:1', device: S });
    insertSms({ time: iso(MIN), content: '电子送达', androidId: 'notif:r1', device: S });
    insertSms({ time: iso(0), content: MIUI_FOREGROUND_SERVICE_BODY, androidId: 'notif:r2', device: S });
    insertCall({ time: iso(0), number: '13800000000', androidId: 'helper:2', device: S });
    insertCall({ time: iso(MIN), number: '13800000000', androidId: `live:${T0 + MIN}`, device: S });
    const beforeSms = smsIds();
    const beforeCalls = callIds();
    expect(beforeSms).toHaveLength(3);
    expect(beforeCalls).toHaveLength(2);
    /**
     * 造「中途失败」且失败点**在短信删除之后**：把 calls 真表改名，套一层同名视图 +
     *  INSTEAD OF DELETE 触发器 RAISE(ABORT)。这样
     *   ① 配对 SELECT 照常读得到（视图可查）⇒ 不会被提前打断；
     *   ② INSTEAD OF UPDATE ⇒ RAISE(IGNORE)：改挂语句静默通过（本用例不关心它生效）；
     *   ③ 第三步删 notif 行（真表）已经跑完，紧接着删 live 行被触发器 ABORT
     *  ⇒ 只有「事务真的回滚」才能让 3 条短信行原样回来。
     */
    exec(
      `ALTER TABLE calls RENAME TO calls_hidden;
       CREATE VIEW calls AS SELECT * FROM calls_hidden;
       CREATE TRIGGER calls_delete_abort INSTEAD OF DELETE ON calls
         BEGIN SELECT RAISE(ABORT, 'B3 测试：删除被人为拦截'); END;
       CREATE TRIGGER calls_update_ignore INSTEAD OF UPDATE ON calls
         BEGIN SELECT RAISE(IGNORE); END;`,
    );
    try {
      expect(() => dedupeHelperFallbacks(S, dbFile)).toThrow(/B3 测试/);
    } finally {
      exec(
        `DROP TRIGGER IF EXISTS calls_delete_abort;
         DROP TRIGGER IF EXISTS calls_update_ignore;
         DROP VIEW IF EXISTS calls;
         ALTER TABLE calls_hidden RENAME TO calls;`,
      );
    }
    expect(smsIds()).toEqual(beforeSms);
    expect(callIds()).toEqual(beforeCalls);
    expect(notifIds()).toEqual(['notif:r1', 'notif:r2']);
  });
});

/* ==================== L：纯函数表驱动 ==================== */

describe('B3 纯函数：时间解析', () => {
  it.each([
    ['ISO 带 Z（写侧真实形态）', '2026-11-13T05:00:00.000Z', T0],
    ['ISO 无毫秒', '2026-11-13T05:00:00Z', T0],
    ['空格分隔无时区 ⇒ 按 UTC 补 Z', '2026-11-13 05:00:00', T0],
    ['带偏移量', '2026-11-13T13:00:00+08:00', T0],
    ['裸毫秒数字串', String(T0), T0],
    ['裸秒数字串', String(Math.floor(T0 / 1000)), T0],
    ['数字毫秒', T0, T0],
    ['脏串 ⇒ null', '乱码', null],
    ['本地化展示串 ⇒ null', '2026-11-13 下午1:00:00', null],
    ['空串 ⇒ null', '', null],
    ['纯空白 ⇒ null', '   ', null],
    ['0 ⇒ null（不当 epoch）', '0', null],
    ['负数 ⇒ null', '-5', null],
    ['非串非数 ⇒ null', {}, null],
    ['null ⇒ null', null, null],
  ] as Array<[string, unknown, number | null]>)('%s', (_label, input, expected) => {
    expect(parseTimeMs(input)).toBe(expected);
  });

  it('parseAndroidIdEpochMs 只认 live:<纯数字>，其余一律 null', () => {
    expect(parseAndroidIdEpochMs(`live:${T0}`)).toBe(T0);
    expect(parseAndroidIdEpochMs(`live:${Math.floor(T0 / 1000)}`)).toBe(T0);
    expect(parseAndroidIdEpochMs('live:abc')).toBeNull();
    expect(parseAndroidIdEpochMs('live:')).toBeNull();
    expect(parseAndroidIdEpochMs('live:-5')).toBeNull();
    expect(parseAndroidIdEpochMs('notif:abc')).toBeNull();
    expect(parseAndroidIdEpochMs('helper:12')).toBeNull();
    expect(parseAndroidIdEpochMs(null)).toBeNull();
    expect(parseAndroidIdEpochMs(12345)).toBeNull();
  });
});

describe('B3 纯函数：matchFallbackPairs 与配对键', () => {
  /**
   * DedupeRow 构造器。`over.number === undefined` 与「显式 null」必须可区分：
   * 前者取默认号码，后者**就是要测的 NULL 号码**（`??` 会把 null 洗成默认值 ⇒ 用 ===）。
   */
  const row = (
    id: number,
    ms: number | null,
    over: { number?: string | null; content?: string | null } = {},
  ): DedupeRow => ({
    id,
    ms,
    number: over.number === undefined ? '12368' : over.number,
    content: over.content === undefined ? '甲' : over.content,
  });

  it('窗内命中 / 窗外不命中 / 脏时间不参与', () => {
    const pairs = matchFallbackPairs(
      [row(1, 0, {})],
      [row(10, 5 * MIN, {}), row(11, 20 * MIN, {}), row(12, null, {})],
      (r) => smsPairKeys(r),
    );
    expect(pairs).toEqual([{ doomedId: 10, keeperId: 1 }]);
  });

  it('1:1 消费：第二条候选拿不到已被占用的锚点', () => {
    const pairs = matchFallbackPairs([row(1, 0, {})], [row(10, MIN, {}), row(11, 2 * MIN, {})], (r) => smsPairKeys(r));
    expect(pairs).toEqual([{ doomedId: 10, keeperId: 1 }]);
  });

  it('就近优先（全局 Δ 升序贪心）：远候选先入表也不许抢走近候选的锚点', () => {
    // 单个候选时它只能配 8 分钟那条；两个候选并存时，1 分钟的 p2 先占 0 分钟锚点，
    // 7 分钟的 p10 配 8 分钟锚点 ⇒ 两条都清掉（先到先得只会让 9 分钟那条抢走锚点）
    const both = matchFallbackPairs(
      [row(1, 0, {}), row(2, 8 * MIN, {})],
      [row(10, 7 * MIN, {}), row(11, 9 * MIN, {})],
      (r) => smsPairKeys(r),
    );
    expect(both).toEqual([
      { doomedId: 10, keeperId: 2 },
      { doomedId: 11, keeperId: 1 },
    ]);
  });

  it('输出按 doomedId 升序（与 SQL ORDER BY id 同向 ⇒ 重复调用同一结果）', () => {
    const pairs = matchFallbackPairs(
      [row(1, 0, { content: '甲' }), row(2, MIN, { content: '乙' })],
      [row(10, MIN, { content: '甲' }), row(9, 0, { content: '乙' })],
      (r) => smsPairKeys(r),
    );
    expect(pairs.map((p) => p.doomedId)).toEqual([9, 10]);
  });

  it('smsPairKeys：号码/正文任一不同 ⇒ 不同桶；正文 null 与空串同桶；号码 null ⇒ 不配对', () => {
    expect(smsPairKeys(row(1, 0, {}))).toEqual(smsPairKeys(row(2, 0, {})));
    expect(smsPairKeys(row(1, 0, { content: '甲' }))).not.toEqual(smsPairKeys(row(2, 0, { content: '乙' })));
    expect(smsPairKeys(row(1, 0, { number: '12368' }))).not.toEqual(smsPairKeys(row(2, 0, { number: '10086' })));
    expect(smsPairKeys(row(1, 0, { number: null }))).toEqual([]);
    expect(smsPairKeys(row(1, 0, { content: null }))).toEqual(smsPairKeys(row(2, 0, { content: '' })));
  });

  it('callPairKeys：候选「未知」进通配桶；锚点**一律**进通配桶（真实号码另附号码桶）；空号码不配对', () => {
    expect(callPairKeys(row(1, 0, { number: '未知' }), 'candidate')).toEqual(['*']);
    expect(callPairKeys(row(1, 0, { number: '未知' }), 'anchor')).toEqual(['*']);
    expect(callPairKeys(row(2, 0, { number: '13800000000' }), 'anchor')).toEqual(['*', 'n13800000000']);
    expect(callPairKeys(row(2, 0, { number: '13800000000' }), 'candidate')).toEqual(['n13800000000']);
    expect(callPairKeys(row(3, 0, { number: '' }), 'candidate')).toEqual([]);
    expect(callPairKeys(row(3, 0, { number: '' }), 'anchor')).toEqual([]);
    expect(callPairKeys(row(3, 0, { number: null }), 'candidate')).toEqual([]);
  });

  it('候选「未知」可吸收任意号码的锚点，但仍受 1:1 与时间窗双重约束', () => {
    const pairs = matchFallbackPairs(
      [row(1, 0, { number: '13800000000' }), row(2, 40 * MIN, { number: '13900000000' })],
      [row(10, MIN, { number: '未知' }), row(11, 60 * MIN, { number: '未知' })],
      (r, role) => callPairKeys(r, role),
    );
    expect(pairs).toEqual([{ doomedId: 10, keeperId: 1 }]);
  });

  it('窗宽可注入：windowMs 传 0 ⇒ 只有同一时刻才配（默认 10 分钟常量在位）', () => {
    expect(HELPER_DEDUPE_WINDOW_MS).toBe(600_000);
    expect(matchFallbackPairs([row(1, 0, {})], [row(10, 1000, {})], (r) => smsPairKeys(r), 0)).toEqual([]);
    expect(matchFallbackPairs([row(1, 0, {})], [row(10, 0, {})], (r) => smsPairKeys(r), 0)).toEqual([
      { doomedId: 10, keeperId: 1 },
    ]);
  });
});
