/**
 * court_receipts 唯一 SQL 出口（法院签收回执卡，2026-12-01；任务书 §3.4）。
 *
 * 纪律：
 *  - 本文件是 `court_receipts` 表 SQL 的唯一出处；courtReceipt.ts 只做编排，
 *    main.js/组件零 SQL。domainGrepGuard 白名单据此放行本文件。
 *  - 每函数新开短连接、用完即关（与 deviceRepository/caseService 同约定）；
 *    测试用既有 setTestDbPath 注入临时库。
 *  - `last_error` 一律截断 ≤500 字（状态机任何写入方都安全）。
 *  - 手动补签的「最新一条包含 sdbh 的 sms」查询也收在本文件：本卡新增 SQL 集中
 *    一处，main.js 保持注册点零逻辑。
 */
import { openDb } from './connection';

/** `last_error` 上限（任务书 §3.3.2：截断 ≤500 字） */
export const LAST_ERROR_MAX_CHARS = 500;

function nowIso(now?: string): string {
  return now ?? new Date().toISOString();
}

function truncateError(lastError: string | null | undefined): string | null {
  if (lastError === null || lastError === undefined) return null;
  const s = String(lastError);
  return s.length > LAST_ERROR_MAX_CHARS ? s.slice(0, LAST_ERROR_MAX_CHARS) : s;
}

/** court_receipts 行（列名与 DDL 一一对应） */
export interface CourtReceiptRow {
  sdbh: string;
  qdbh: string | null;
  sdsin: string | null;
  sms_id: number | null;
  device_id: string | null;
  case_number: string | null;
  status: string;
  verify_method: string | null;
  verify_result: string | null;
  jyz_last4: string | null;
  attempt_count: number;
  last_error: string | null;
  created_at: string;
  attempted_at: string | null;
  sent_at: string | null;
}

export interface ReceiptAttemptInput {
  sdbh: string;
  qdbh?: string | null;
  sdsin?: string | null;
  smsId?: number | null;
  deviceId?: string | null;
  caseNumber?: string | null;
  now?: string;
}

/**
 * `court_receipts.verify_result` 取值域（列 TEXT，无 DDL 变更）：
 *  - v1：ok / fail / check_error / not_required（另有历史 no_phone，只读兼容）；
 *  - v2/A2：no_credential 取代 no_phone（既无手机号也无原告证件号）。
 */
export type ReceiptVerifyResult =
  | 'ok'
  | 'fail'
  | 'no_credential'
  | 'not_required'
  | 'check_error';

export interface ReceiptVerifyFields {
  verifyMethod?: string | null;
  verifyResult?: ReceiptVerifyResult | null;
  jyzLast4?: string | null;
}

export interface ReceiptSentInput extends ReceiptVerifyFields {
  sdbh: string;
  now?: string;
}

export interface ReceiptFailedInput extends ReceiptVerifyFields {
  sdbh: string;
  lastError?: string | null;
  now?: string;
}

export interface ReceiptSkippedPartialInput {
  sdbh: string;
  qdbh?: string | null;
  sdsin?: string | null;
  smsId?: number | null;
  deviceId?: string | null;
  caseNumber?: string | null;
  downloaded: number;
  expected: number;
  now?: string;
}

export interface LatestSmsDeviceHit {
  smsId: number;
  deviceId: string | null;
  /**
   * 命中的短信正文（2026-12-01 v2 §3.3）：证件号断链兜底用它做原告抬头
   * `sourceText.includes(party.name)` 匹配，避免编排层再发一条 sms 查询。
   */
  smsContent: string | null;
}

/** 按 sdbh 取回执行（不存在 → null；绝不抛给编排层以外的地方） */
export function getReceiptBySdbh(sdbh: string, dbPath?: string): CourtReceiptRow | null {
  const db = openDb(dbPath);
  try {
    return (
      (db.prepare('SELECT * FROM court_receipts WHERE sdbh = ?').get(sdbh) as
        | CourtReceiptRow
        | undefined) ?? null
    );
  } finally {
    db.close();
  }
}

/**
 * 记录一次回执尝试（pending）：首次插入，之后 ON CONFLICT 递增 attempt_count、
 * 回到 pending、刷新 attempted_at、清空 last_error。
 * **保留首次** sms_id/device_id/case_number/qdbh/sdsin（批次身份以第一次为准）。
 */
export function upsertReceiptAttempt(input: ReceiptAttemptInput, dbPath?: string): void {
  const db = openDb(dbPath);
  try {
    db.prepare(
      `INSERT INTO court_receipts
         (sdbh, qdbh, sdsin, sms_id, device_id, case_number,
          status, attempt_count, attempted_at, created_at)
       VALUES (@sdbh, @qdbh, @sdsin, @sms_id, @device_id, @case_number,
               'pending', 1, @now, @now)
       ON CONFLICT(sdbh) DO UPDATE SET
         status        = 'pending',
         attempt_count = court_receipts.attempt_count + 1,
         attempted_at  = excluded.attempted_at,
         last_error    = NULL`,
    ).run({
      sdbh: input.sdbh,
      qdbh: input.qdbh ?? null,
      sdsin: input.sdsin ?? null,
      sms_id: input.smsId ?? null,
      device_id: input.deviceId ?? null,
      case_number: input.caseNumber ?? null,
      now: nowIso(input.now),
    });
  } finally {
    db.close();
  }
}

/** 签收成功：sent + sent_at，并落核验痕迹（只存后 4 位）。 */
export function markReceiptSent(input: ReceiptSentInput, dbPath?: string): void {
  const db = openDb(dbPath);
  try {
    db.prepare(
      `UPDATE court_receipts SET
         status = 'sent',
         sent_at = @now,
         verify_method = @verify_method,
         verify_result = @verify_result,
         jyz_last4 = @jyz_last4,
         last_error = NULL
       WHERE sdbh = @sdbh`,
    ).run({
      sdbh: input.sdbh,
      now: nowIso(input.now),
      verify_method: input.verifyMethod ?? null,
      verify_result: input.verifyResult ?? null,
      jyz_last4: input.jyzLast4 ?? null,
    });
  } finally {
    db.close();
  }
}

/** 签收失败：failed + last_error（≤500 字），核验痕迹照落。 */
export function markReceiptFailed(input: ReceiptFailedInput, dbPath?: string): void {
  const db = openDb(dbPath);
  try {
    db.prepare(
      `UPDATE court_receipts SET
         status = 'failed',
         verify_method = @verify_method,
         verify_result = @verify_result,
         jyz_last4 = @jyz_last4,
         last_error = @last_error
       WHERE sdbh = @sdbh`,
    ).run({
      sdbh: input.sdbh,
      verify_method: input.verifyMethod ?? null,
      verify_result: input.verifyResult ?? null,
      jyz_last4: input.jyzLast4 ?? null,
      last_error: truncateError(input.lastError),
    });
  } finally {
    db.close();
  }
}

/**
 * 部分文件未下载：skipped_partial（不调用任何写端点）。
 * 幂等 upsert；保留首次 sms_id/device_id/case_number/qdbh/sdsin；不计 attempt。
 */
export function markReceiptSkippedPartial(input: ReceiptSkippedPartialInput, dbPath?: string): void {
  const db = openDb(dbPath);
  try {
    const error = truncateError(`下载不完整 ${input.downloaded}/${input.expected}`);
    db.prepare(
      `INSERT INTO court_receipts
         (sdbh, qdbh, sdsin, sms_id, device_id, case_number,
          status, last_error, created_at)
       VALUES (@sdbh, @qdbh, @sdsin, @sms_id, @device_id, @case_number,
               'skipped_partial', @last_error, @now)
       ON CONFLICT(sdbh) DO UPDATE SET
         status     = 'skipped_partial',
         last_error = excluded.last_error`,
    ).run({
      sdbh: input.sdbh,
      qdbh: input.qdbh ?? null,
      sdsin: input.sdsin ?? null,
      sms_id: input.smsId ?? null,
      device_id: input.deviceId ?? null,
      case_number: input.caseNumber ?? null,
      last_error: error,
      now: nowIso(input.now),
    });
  } finally {
    db.close();
  }
}

/**
 * 最新一条正文包含 sdbh 的短信（手动补签取接收设备）。
 * 排序：**接收方向优先**（P1-1，2026-12-01 收口）——转发/外发短信正文可能自带历史
 * 法院链接，纯 `time DESC` 会把补签设备归属改到转发手机，核验号码随之错位；
 * 同方向内仍按通信读口 `time DESC, id DESC`。方向别名兼容历史英文口径；
 * 只有发送行时照常返回（不丢设备归属）。无命中 → null。
 */
export function findLatestSmsDeviceIdBySdbh(
  sdbh: string,
  dbPath?: string,
): LatestSmsDeviceHit | null {
  const db = openDb(dbPath);
  try {
    const row = db
      .prepare(
        `SELECT id, device_id, content FROM sms
          WHERE content LIKE ?
          ORDER BY CASE WHEN direction IN ('接收','received','incoming') THEN 0 ELSE 1 END,
                   time DESC, id DESC
          LIMIT 1`,
      )
      .get(`%${sdbh}%`) as
      | { id: number; device_id: string | null; content: string | null }
      | undefined;
    if (!row) return null;
    return {
      smsId: row.id,
      deviceId: row.device_id ?? null,
      smsContent: row.content ?? null,
    };
  } finally {
    db.close();
  }
}

/**
 * 按短信 id 取正文（2026-12-01 v2 §3.3）：partyQuery 的断链兜底用它，
 * 不把 sms 表查询散落到第二个模块（本文件已是 sms 非星号查询的既有出处）。
 * 行不存在 / content 为 NULL → null（不抛）。
 */
export function getSmsContentById(smsId: number, dbPath?: string): string | null {
  if (!Number.isInteger(smsId) || smsId <= 0) return null;
  const db = openDb(dbPath);
  try {
    const row = db.prepare('SELECT content FROM sms WHERE id = ?').get(smsId) as
      | { content: string | null }
      | undefined;
    return row?.content ?? null;
  } finally {
    db.close();
  }
}