/**
 * court_receipts 数据层契约测试（法院签收回执卡，2026-12-01；任务书 §3.4 / §5.3）。
 *
 * 覆盖：
 *  - DDL 单一出处（schema.ts CREATE_COURT_RECEIPTS_TABLE）幂等；
 *  - sdbh 主键去重、attempt_count 递增、首次 sms_id/device_id/case_number 保留；
 *  - 状态机 pending → sent / failed / skipped_partial；
 *  - last_error 截断 ≤500 字；
 *  - 手动补签用「最新一条包含 sdbh 的 sms」的设备查找。
 *
 * 零 electron / 零网络：setTestDbPath 注入临时库。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

import { CREATE_COURT_RECEIPTS_TABLE } from '../../src/db/schema';
import { setTestDbPath } from '../../src/db/connection';
import {
  getReceiptBySdbh,
  upsertReceiptAttempt,
  markReceiptSent,
  markReceiptFailed,
  markReceiptSkippedPartial,
  findLatestSmsDeviceIdBySdbh,
  getSmsContentById,
} from '../../src/db/courtReceiptService';

let tmpDir = '';
let dbFile = '';

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-court-receipts-'));
  dbFile = path.join(tmpDir, 'android_monitor.db');
  setTestDbPath(dbFile);
  const db = new Database(dbFile);
  try {
    db.exec(CREATE_COURT_RECEIPTS_TABLE);
    db.exec(
      `CREATE TABLE sms (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         time TEXT,
         direction TEXT,
         number TEXT,
         content TEXT,
         device_id TEXT
       )`,
    );
  } finally {
    db.close();
  }
});

afterEach(() => {
  setTestDbPath(null);
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* Windows 句柄偶发未释放，忽略 */
  }
});

function rawDb(): Database {
  return new Database(dbFile);
}

function insertSms(
  time: string,
  content: string,
  deviceId: string | null,
  direction = '接收',
): number {
  const db = rawDb();
  try {
    return Number(
      db
        .prepare('INSERT INTO sms (time, direction, number, content, device_id) VALUES (?, ?, ?, ?, ?)')
        .run(time, direction, '12368', content, deviceId).lastInsertRowid,
    );
  } finally {
    db.close();
  }
}

describe('DDL：court_receipts 幂等建表（单一出处 schema.ts）', () => {
  it('同一 DDL 执行两遍不抛，表与列齐全', () => {
    const db = rawDb();
    try {
      expect(() => db.exec(CREATE_COURT_RECEIPTS_TABLE)).not.toThrow();
      const cols = (db.prepare('PRAGMA table_info(court_receipts)').all() as Array<{ name: string }>).map(
        (r) => r.name,
      );
      expect(cols).toEqual(
        expect.arrayContaining([
          'sdbh',
          'qdbh',
          'sdsin',
          'sms_id',
          'device_id',
          'case_number',
          'status',
          'verify_method',
          'verify_result',
          'jyz_last4',
          'attempt_count',
          'last_error',
          'created_at',
          'attempted_at',
          'sent_at',
        ]),
      );
    } finally {
      db.close();
    }
  });
});

describe('upsertReceiptAttempt：pending + attempt_count 递增 + 首次字段保留', () => {
  it('首插 status=pending、attempt_count=1、attempted_at/created_at 有值', () => {
    upsertReceiptAttempt({
      sdbh: 'S1',
      qdbh: 'Q1',
      sdsin: 'I1',
      smsId: 11,
      deviceId: 'R5CN90784DH',
      caseNumber: '（2026）云2504民初1号',
    });
    const row = getReceiptBySdbh('S1');
    expect(row?.status).toBe('pending');
    expect(row?.attempt_count).toBe(1);
    expect(row?.sdbh).toBe('S1');
    expect(row?.qdbh).toBe('Q1');
    expect(row?.sdsin).toBe('I1');
    expect(row?.sms_id).toBe(11);
    expect(row?.device_id).toBe('R5CN90784DH');
    expect(row?.case_number).toBe('（2026）云2504民初1号');
    expect(row?.attempted_at).toBeTruthy();
    expect(row?.created_at).toBeTruthy();
  });

  it('同 sdbh 第二次：attempt_count=2，首次 sms_id/device_id/case_number 保留', () => {
    upsertReceiptAttempt({
      sdbh: 'S1',
      qdbh: 'Q1',
      sdsin: 'I1',
      smsId: 11,
      deviceId: 'FIRST',
      caseNumber: 'CASE-1',
    });
    upsertReceiptAttempt({
      sdbh: 'S1',
      qdbh: 'Q2',
      sdsin: 'I2',
      smsId: 99,
      deviceId: 'SECOND',
      caseNumber: 'CASE-2',
    });
    const row = getReceiptBySdbh('S1');
    expect(row?.attempt_count).toBe(2);
    expect(row?.sms_id).toBe(11);
    expect(row?.device_id).toBe('FIRST');
    expect(row?.case_number).toBe('CASE-1');
    // qdbh/sdsin 也保留首次（sdbh 是批次主键，后续同批次沿用）
    expect(row?.qdbh).toBe('Q1');
    expect(row?.sdsin).toBe('I1');
  });

  it('failed 后再次 attempt：回到 pending 并清空 last_error（可重试）', () => {
    upsertReceiptAttempt({ sdbh: 'S1', qdbh: 'Q', sdsin: 'I' });
    markReceiptFailed({ sdbh: 'S1', lastError: 'HTTP 500' });
    expect(getReceiptBySdbh('S1')?.status).toBe('failed');
    upsertReceiptAttempt({ sdbh: 'S1', qdbh: 'Q', sdsin: 'I' });
    const row = getReceiptBySdbh('S1');
    expect(row?.status).toBe('pending');
    expect(row?.attempt_count).toBe(2);
    expect(row?.last_error).toBeNull();
  });

  it('sdbh 主键去重：同批次只有一行', () => {
    upsertReceiptAttempt({ sdbh: 'S1', qdbh: 'Q', sdsin: 'I' });
    upsertReceiptAttempt({ sdbh: 'S1', qdbh: 'Q', sdsin: 'I' });
    const db = rawDb();
    try {
      expect((db.prepare('SELECT COUNT(*) AS n FROM court_receipts').get() as { n: number }).n).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe('状态机：sent / failed / skipped_partial', () => {
  it('markReceiptSent：status=sent、sent_at、核验字段写入、last_error 清空', () => {
    upsertReceiptAttempt({ sdbh: 'S1', qdbh: 'Q', sdsin: 'I' });
    markReceiptSent({
      sdbh: 'S1',
      verifyMethod: 'sjhm',
      verifyResult: 'ok',
      jyzLast4: '2668',
    });
    const row = getReceiptBySdbh('S1');
    expect(row?.status).toBe('sent');
    expect(row?.sent_at).toBeTruthy();
    expect(row?.verify_method).toBe('sjhm');
    expect(row?.verify_result).toBe('ok');
    expect(row?.jyz_last4).toBe('2668');
    expect(row?.last_error).toBeNull();
  });

  it('markReceiptFailed：status=failed、last_error 写入、sent_at 保持 NULL', () => {
    upsertReceiptAttempt({ sdbh: 'S1', qdbh: 'Q', sdsin: 'I' });
    markReceiptFailed({
      sdbh: 'S1',
      verifyMethod: 'sjhm',
      verifyResult: 'fail',
      jyzLast4: '2668',
      lastError: '业务返回失败',
    });
    const row = getReceiptBySdbh('S1');
    expect(row?.status).toBe('failed');
    expect(row?.last_error).toBe('业务返回失败');
    expect(row?.sent_at).toBeNull();
    expect(row?.verify_result).toBe('fail');
    expect(row?.jyz_last4).toBe('2668');
  });

  it('last_error 截断 ≤500 字（任何写入方都安全）', () => {
    upsertReceiptAttempt({ sdbh: 'S1', qdbh: 'Q', sdsin: 'I' });
    markReceiptFailed({ sdbh: 'S1', lastError: 'x'.repeat(600) });
    const row = getReceiptBySdbh('S1');
    expect(row?.last_error?.length).toBe(500);
  });

  it('markReceiptSkippedPartial：status=skipped_partial、last_error 记 downloaded/expected', () => {
    markReceiptSkippedPartial({
      sdbh: 'S1',
      qdbh: 'Q',
      sdsin: 'I',
      smsId: 3,
      deviceId: 'DEV',
      caseNumber: 'CASE',
      downloaded: 1,
      expected: 3,
    });
    const row = getReceiptBySdbh('S1');
    expect(row?.status).toBe('skipped_partial');
    expect(row?.last_error).toContain('1/3');
    expect(row?.sms_id).toBe(3);
    expect(row?.device_id).toBe('DEV');
    expect(row?.case_number).toBe('CASE');
    // 未发起写端点 ⇒ 不是一次 attempt
    expect(row?.attempt_count).toBe(0);
  });

  it('skipped_partial 重跑幂等：同 sdbh 仍一行，保留首次字段', () => {
    markReceiptSkippedPartial({
      sdbh: 'S1',
      qdbh: 'Q',
      sdsin: 'I',
      smsId: 3,
      downloaded: 0,
      expected: 2,
    });
    markReceiptSkippedPartial({
      sdbh: 'S1',
      qdbh: 'Q',
      sdsin: 'I',
      smsId: 4,
      downloaded: 1,
      expected: 2,
    });
    const row = getReceiptBySdbh('S1');
    expect(row?.sms_id).toBe(3);
    expect(row?.last_error).toContain('1/2');
  });

  it('getReceiptBySdbh：不存在返回 null', () => {
    expect(getReceiptBySdbh('NOPE')).toBeNull();
  });
});

describe('findLatestSmsDeviceIdBySdbh（手动补签取接收设备）', () => {
  it('取最新一条包含 sdbh 的 sms 行（time DESC, id DESC），并带正文', () => {
    insertSms('2026-11-01 10:00:00', '正文含 S1', 'DEV-OLD');
    const latest = insertSms('2026-12-01 10:00:00', '正文含 S1 与公司抬头', 'DEV-NEW');
    const hit = findLatestSmsDeviceIdBySdbh('S1');
    expect(hit).toEqual({ smsId: latest, deviceId: 'DEV-NEW', smsContent: '正文含 S1 与公司抬头' });
  });

  it('无命中 → null', () => {
    insertSms('2026-12-01 10:00:00', '不含批次号', 'DEV');
    expect(findLatestSmsDeviceIdBySdbh('S404')).toBeNull();
  });

  it('device_id 为空也返回该行（调用方据此走回退）', () => {
    const id = insertSms('2026-12-01 10:00:00', '含 S1', null);
    expect(findLatestSmsDeviceIdBySdbh('S1')).toEqual({ smsId: id, deviceId: null, smsContent: '含 S1' });
  });

  // P1-1（2026-12-01 收口）：接收方向优先——转发/外发短信正文可能自带历史法院链接，
  // 若按纯时间取最新会把补签设备归属改到转发手机，核验号码随之错位。
  it('优先接收方向：较旧接收行胜过较新发送行', () => {
    const receivedId = insertSms('2026-11-01 10:00:00', '正文含 S1', 'DEV-RECEIVED');
    insertSms('2026-12-01 10:00:00', '转发：正文含 S1', 'DEV-SENT', '发送');
    expect(findLatestSmsDeviceIdBySdbh('S1')).toEqual({
      smsId: receivedId,
      deviceId: 'DEV-RECEIVED',
      smsContent: '正文含 S1',
    });
  });

  it('只有发送方向时仍返回最新发送行（不丢设备归属）', () => {
    insertSms('2026-11-01 10:00:00', '正文含 S1', 'DEV-SENT-OLD', '发送');
    const latest = insertSms('2026-12-01 10:00:00', '转发：正文含 S1', 'DEV-SENT-NEW', '发送');
    expect(findLatestSmsDeviceIdBySdbh('S1')).toEqual({
      smsId: latest,
      deviceId: 'DEV-SENT-NEW',
      smsContent: '转发：正文含 S1',
    });
  });
});

/* ===== A2（2026-12-01 v2 §3.3）：按 smsId 取正文（证件号断链兜底的同一条短信） ===== */

describe('getSmsContentById（短信正文单一读口）', () => {
  it('命中 → 返回 content；不存在 → null', () => {
    const id = insertSms('2026-12-01 10:00:00', '【清镇市人民法院】上海金锜镒信息服务有限公司', 'DEV');
    expect(getSmsContentById(id)).toBe('【清镇市人民法院】上海金锜镒信息服务有限公司');
    expect(getSmsContentById(id + 999)).toBeNull();
  });

  it('content 为 NULL → null（不抛）', () => {
    const id = insertSms('2026-12-01 10:00:00', '', 'DEV');
    const db = rawDb();
    try {
      db.prepare('UPDATE sms SET content = NULL WHERE id = ?').run(id);
    } finally {
      db.close();
    }
    expect(getSmsContentById(id)).toBeNull();
  });
});