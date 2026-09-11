/**
 * 通话录音持久化服务（2026-09 新增）。
 *
 * 职责边界：只做 call_recordings 的读写与统计，不碰采集/ASR 编排。
 * 所有查询都以 **device_serial** 为一等维度（多手机监控），
 * 任何"跨设备聚合"都必须显式传参，绝不默认合并，避免串号。
 *
 * 与 `src/database.js` 的约定一致：短连接（开→用→关）。
 * 这里直接执行 UPDATE calls 回填 recording_file，而不是反向 import
 * database.js —— 后者会形成 database.js ⇄ 本模块的循环依赖。
 */
import fs from 'node:fs';
import { openDb, type DB } from './connection';
import { CREATE_CALL_RECORDINGS_INDEXES, CREATE_CALL_RECORDINGS_TABLE } from './schema';
import type {
  AsrStatus,
  CallAudioSettings,
  CallRecordingIntegrity,
  CallRecordingListOptions,
  CallRecordingRow,
  CallRecordingStats,
  CallRecordingStatus,
  CallAudioSettingsView,
  StorageStats,
} from './types';

/** 供测试与 initDb 复用的建表语句 */
export function callRecordingDdl(): string[] {
  return [CREATE_CALL_RECORDINGS_TABLE, ...CREATE_CALL_RECORDINGS_INDEXES];
}

/** 幂等建表（测试里直接对临时库调用） */
export function ensureCallRecordingSchema(db: DB): void {
  for (const sql of callRecordingDdl()) db.exec(sql);
}

/** 与 database.js 的 getDb() 行为一致：每次操作独立连接 */
function withDb<T>(fn: (db: DB) => T, dbPath?: string): T {
  const db = openDb(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** 与 database.js 的 `datetime('now','localtime')` 默认值保持同一种本地时间字串 */
function NOW(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 默认删文件实现：静默容忍不存在 */
function removeFileQuiet(p: string): void {
  try {
    if (fs.existsSync(p)) fs.rmSync(p, { force: true });
  } catch {
    /* 交给调用方计数 */
  }
}

export interface InsertCapturingInput {
  device_serial: string;
  device_name?: string | null;
  phone_number_owner?: string | null;
  sim_slot?: number | null;
  number?: string | null;
  contact_name?: string | null;
  direction?: string | null;
  call_start_ms: number;
  audio_source?: string | null;
  raw_path?: string | null;
  tmp_path?: string | null;
  integrity?: CallRecordingIntegrity | null;
}

/** 采集开始即落一行 `capturing`，让 UI 能立刻显示"正在录制" */
export function insertCapturing(
  input: InsertCapturingInput,
  dbPath?: string,
): number {
  return withDb((db) => {
    const info = db
      .prepare(
        `INSERT INTO call_recordings (
           device_serial, device_name, phone_number_owner, sim_slot,
           number, contact_name, direction, call_start_ms,
           audio_source, raw_path, status, integrity_json, updated_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?, 'capturing', ?, ?)`,
      )
      .run(
        input.device_serial,
        input.device_name ?? null,
        input.phone_number_owner ?? null,
        input.sim_slot ?? null,
        input.number ?? null,
        input.contact_name ?? null,
        input.direction ?? null,
        input.call_start_ms,
        input.audio_source ?? null,
        input.tmp_path ?? input.raw_path ?? null,
        input.integrity ? JSON.stringify(input.integrity) : null,
        NOW(),
      );
    return Number(info.lastInsertRowid);
  }, dbPath);
}

export interface FinalizeInput {
  status?: CallRecordingStatus;
  call_end_ms?: number | null;
  bill_duration_sec?: number | null;
  captured_sec?: number | null;
  raw_path?: string | null;
  raw_size?: number | null;
  raw_sha256?: string | null;
  master_path?: string | null;
  master_size?: number | null;
  master_sha256?: string | null;
  raw_expires_ms?: number | null;
  sample_rate?: number | null;
  channels?: number | null;
  truncated?: boolean;
  integrity?: CallRecordingIntegrity | null;
  /** 关联话单时同步回填 calls.recording_file */
  call_id?: number | null;
  android_call_id?: string | null;
  asr_status?: AsrStatus;
  /**
   * 号码/方向在起录时往往还拿不到（deviceMonitor 只在挂断那一次带 callData），
   * 故封存时补写，否则列表的号码列与号码检索永远是空。
   */
  number?: string | null;
  direction?: string | null;
  contact_name?: string | null;
}

/** 合并写入 integrity_json（保留已有键，只覆盖传入的） */
function mergeIntegrity(existing: string | null, patch?: CallRecordingIntegrity | null): string | null {
  if (!patch) return existing ?? null;
  let base: CallRecordingIntegrity = {};
  try {
    base = existing ? (JSON.parse(existing) as CallRecordingIntegrity) : {};
  } catch {
    base = {};
  }
  return JSON.stringify({ ...base, ...patch });
}

/**
 * 封存一条录音。只有走到 `finalized`/`ready` 的记录才允许被播放。
 * 传入 call_id 时同步回填 calls.recording_file（通话记录页自然显示）。
 */
export function finalizeRecording(id: number, patch: FinalizeInput, dbPath?: string): void {
  withDb((db) => {
    const cur = db.prepare('SELECT integrity_json FROM call_recordings WHERE id = ?').get(id) as
      | { integrity_json: string | null }
      | undefined;
    if (!cur) return;
    db.prepare(
      `UPDATE call_recordings SET
         status = COALESCE(?, status),
         call_end_ms = COALESCE(?, call_end_ms),
         bill_duration_sec = COALESCE(?, bill_duration_sec),
         captured_sec = COALESCE(?, captured_sec),
         raw_path = COALESCE(?, raw_path),
         raw_size = COALESCE(?, raw_size),
         raw_sha256 = COALESCE(?, raw_sha256),
         master_path = COALESCE(?, master_path),
         master_size = COALESCE(?, master_size),
         master_sha256 = COALESCE(?, master_sha256),
         raw_expires_ms = COALESCE(?, raw_expires_ms),
         sample_rate = COALESCE(?, sample_rate),
         channels = COALESCE(?, channels),
         truncated = COALESCE(?, truncated),
         integrity_json = ?,
         call_id = COALESCE(?, call_id),
         android_call_id = COALESCE(?, android_call_id),
         asr_status = COALESCE(?, asr_status),
         number = COALESCE(?, number),
         direction = COALESCE(?, direction),
         contact_name = COALESCE(?, contact_name),
         updated_at = ?
       WHERE id = ?`,
    ).run(
      patch.status ?? null,
      patch.call_end_ms ?? null,
      patch.bill_duration_sec ?? null,
      patch.captured_sec ?? null,
      patch.raw_path ?? null,
      patch.raw_size ?? null,
      patch.raw_sha256 ?? null,
      patch.master_path ?? null,
      patch.master_size ?? null,
      patch.master_sha256 ?? null,
      patch.raw_expires_ms ?? null,
      patch.sample_rate ?? null,
      patch.channels ?? null,
      patch.truncated === undefined ? null : patch.truncated ? 1 : 0,
      mergeIntegrity(cur.integrity_json, patch.integrity),
      patch.call_id ?? null,
      patch.android_call_id ?? null,
      patch.asr_status ?? null,
      patch.number ?? null,
      patch.direction ?? null,
      patch.contact_name ?? null,
      NOW(),
      id,
    );
    if (patch.call_id && patch.master_path) {
      db.prepare('UPDATE calls SET recording_file = ? WHERE id = ?').run(patch.master_path, patch.call_id);
    }
  }, dbPath);
}

export function getCallRecording(id: number, dbPath?: string): CallRecordingRow | null {
  return withDb(
    (db) =>
      (db.prepare('SELECT * FROM call_recordings WHERE id = ?').get(id) as
        CallRecordingRow | undefined) ?? null,
    dbPath,
  );
}

/** 列表查询：全部条件可选，默认按通话开始时间倒序 */
export function listCallRecordings(
  opts: CallRecordingListOptions = {},
  dbPath?: string,
): { rows: CallRecordingRow[]; total: number } {
  const limit = Math.max(1, Math.min(1000, opts.limit ?? 200));
  const offset = Math.max(0, opts.offset ?? 0);
  const order = (opts.order ?? 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  return withDb((db) => {
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.deviceSerial) {
      where.push('device_serial = ?');
      params.push(opts.deviceSerial);
    }
    if (opts.caseId !== undefined && opts.caseId !== null) {
      where.push('case_id = ?');
      params.push(opts.caseId);
    }
    if (opts.keepDecision === null) {
      where.push('keep_decision IS NULL');
    } else if (opts.keepDecision === 1 || opts.keepDecision === 0) {
      where.push('keep_decision = ?');
      params.push(opts.keepDecision);
    }
    if (opts.asrStatus) {
      where.push('asr_status = ?');
      params.push(opts.asrStatus);
    }
    if (opts.status) {
      where.push('status = ?');
      params.push(opts.status);
    }
    if (opts.pendingOnly) {
      where.push('keep_decision IS NULL', "status IN ('finalized','ready')");
    }
    if (opts.fromMs) {
      where.push('call_start_ms >= ?');
      params.push(opts.fromMs);
    }
    if (opts.toMs) {
      where.push('call_start_ms <= ?');
      params.push(opts.toMs);
    }
    const q = (opts.q || '').trim();
    if (q) {
      where.push('(IFNULL(number,\'\') LIKE ? OR IFNULL(contact_name,\'\') LIKE ? OR IFNULL(asr_text,\'\') LIKE ?)');
      const like = `%${q}%`;
      params.push(like, like, like);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (
      db.prepare(`SELECT COUNT(*) AS c FROM call_recordings ${whereSql}`).get(...params) as { c: number }
    ).c;
    const rows = db
      .prepare(
        `SELECT * FROM call_recordings ${whereSql} ORDER BY call_start_ms ${order}, id ${order} LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as CallRecordingRow[];
    return { rows, total };
  }, dbPath);
}

/** 人工确认：保存/丢弃 + 可同时写回归案与校订后的转写文本 */
export function confirmCallRecording(
  id: number,
  patch: { keep: 0 | 1; caseId?: number | null; asrText?: string | null; note?: string | null },
  dbPath?: string,
): void {
  withDb((db) => {
    const cur = db.prepare('SELECT asr_text FROM call_recordings WHERE id = ?').get(id) as
      | { asr_text: string | null }
      | undefined;
    if (!cur) return;
    // `null` 与 `undefined` 一律视为“未提供新文本”，不得覆盖已有转写；
    // 人工真要清空文本请传 ''（空串是真实写入，COALESCE 不会过滤它）。
    // 这层防护针对的事故：弹窗拿的是打开时的快照，后台转写完成后不会同步，
    // 无条件上传空文本会把刚跑完的转写静默销毁并误标「人工校订」。
    const provided = patch.asrText !== undefined && patch.asrText !== null;
    const textChanged = provided && patch.asrText !== (cur.asr_text ?? '');
    const note = patch.note ?? (textChanged ? '人工校订转写' : null);
    db.prepare(
      `UPDATE call_recordings SET
         keep_decision = ?,
         case_id = COALESCE(?, case_id),
         asr_text = COALESCE(?, asr_text),
         -- note 也不能无条件覆盖：不改文本也不写备注地保存一次，
         -- 就会把已有备注清成 NULL（证据备注静默销毁）。要清空请传 ''。
         note = COALESCE(?, note),
         status = CASE WHEN ? = 0 THEN 'discarded' ELSE status END,
         updated_at = ?
       WHERE id = ?`,
    ).run(
      patch.keep,
      patch.caseId ?? null,
      patch.asrText ?? null,
      note,
      patch.keep,
      NOW(),
      id,
    );
  }, dbPath);
}

export function assignCase(id: number, caseId: number | null, dbPath?: string): void {
  withDb((db) => {
    db.prepare('UPDATE call_recordings SET case_id = ?, updated_at = ? WHERE id = ?').run(
      caseId,
      NOW(),
      id,
    );
  }, dbPath);
}

export function setAsrStatus(
  id: number,
  asrStatus: AsrStatus,
  dbPath?: string,
): void {
  withDb((db) => {
    db.prepare('UPDATE call_recordings SET asr_status = ?, updated_at = ? WHERE id = ?').run(
      asrStatus,
      NOW(),
      id,
    );
  }, dbPath);
}

export interface AsrPatch {
  asr_status?: AsrStatus;
  asr_text?: string | null;
  asr_error?: string | null;
  asr_provider?: string | null;
  asr_model?: string | null;
  asr_language?: string | null;
  asr_chunks?: number | null;
  asr_seconds?: number | null;
  asr_tokens?: number | null;
  asr_attempts?: number | null;
  asr_next_retry_ms?: number | null;
  asr_requested_at?: number | null;
  asr_completed_at?: number | null;
  integrity?: CallRecordingIntegrity | null;
}

const ASR_COLUMNS = [
  'asr_status',
  'asr_text',
  'asr_error',
  'asr_provider',
  'asr_model',
  'asr_language',
  'asr_chunks',
  'asr_seconds',
  'asr_tokens',
  'asr_attempts',
  'asr_next_retry_ms',
  'asr_requested_at',
  'asr_completed_at',
] as const;

/** 局部更新 ASR 字段；只写传入的列，未传的保持原值 */
export function updateAsr(id: number, patch: AsrPatch, dbPath?: string): void {
  withDb((db) => {
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const col of ASR_COLUMNS) {
      if (patch[col] !== undefined) {
        sets.push(`${col} = ?`);
        params.push(patch[col]);
      }
    }
    if (patch.integrity) {
      const cur = db.prepare('SELECT integrity_json FROM call_recordings WHERE id = ?').get(id) as
        | { integrity_json: string | null }
        | undefined;
      sets.push('integrity_json = ?');
      params.push(mergeIntegrity(cur?.integrity_json ?? null, patch.integrity));
    }
    if (!sets.length) return;
    sets.push('updated_at = ?');
    params.push(NOW(), id);
    db.prepare(`UPDATE call_recordings SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }, dbPath);
}

/**
 * 取待转写队列：已封存 + 未在跑 + 未成功，且退避时间已到。
 * 顺序稳定（先旧后新），避免长通话被反复插队饿死。
 */
export function pendingAsrIds(limit = 20, dbPath?: string): number[] {
  return withDb((db) => {
    const rows = db
      .prepare(
        `SELECT id FROM call_recordings
          WHERE status IN ('finalized','ready')
            AND keep_decision IS NOT 0
            AND asr_status IN ('none','queued','failed','skipped')
            AND (asr_next_retry_ms IS NULL OR asr_next_retry_ms <= ?)
          ORDER BY call_start_ms ASC, id ASC
          LIMIT ?`,
      )
      .all(Date.now(), limit) as Array<{ id: number }>;
    return rows.map((r) => r.id);
  }, dbPath);
}

export function statsCallRecordings(dbPath?: string): CallRecordingStats {
  return withDb((db) => {
    const g = (sql: string, ...p: unknown[]) =>
      (db.prepare(sql).get(...p) as { c: number }).c;
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    return {
      total: g('SELECT COUNT(*) AS c FROM call_recordings'),
      pending: g('SELECT COUNT(*) AS c FROM call_recordings WHERE keep_decision IS NULL AND status IN (\'finalized\',\'ready\')'),
      kept: g('SELECT COUNT(*) AS c FROM call_recordings WHERE keep_decision = 1'),
      discarded: g('SELECT COUNT(*) AS c FROM call_recordings WHERE keep_decision = 0'),
      today: g('SELECT COUNT(*) AS c FROM call_recordings WHERE call_start_ms >= ?', startOfToday.getTime()),
      asrRunning: g("SELECT COUNT(*) AS c FROM call_recordings WHERE asr_status = 'running'"),
      asrFailed: g("SELECT COUNT(*) AS c FROM call_recordings WHERE asr_status = 'failed'"),
      asrQueued: g("SELECT COUNT(*) AS c FROM call_recordings WHERE asr_status = 'queued'"),
    };
  }, dbPath);
}

/** 存储占用统计（按设备分列，用于设置页展示与清理决策） */
export function storageStats(dbPath?: string): StorageStats {
  return withDb((db) => {
    const sum = (col: string) =>
      (db
        .prepare(`SELECT IFNULL(SUM(${col}),0) AS s, COUNT(*) AS c FROM call_recordings WHERE ${col} > 0`)
        .get() as { s: number; c: number });
    const raw = sum('raw_size');
    const master = sum('master_size');
    const byDevice = db
      .prepare(
        `SELECT device_serial,
                COUNT(*) AS files,
                IFNULL(SUM(raw_size),0) + IFNULL(SUM(master_size),0) AS bytes
           FROM call_recordings
          GROUP BY device_serial
          ORDER BY bytes DESC`,
      )
      .all() as Array<{ device_serial: string; files: number; bytes: number }>;
    return {
      rawBytes: raw.s,
      masterBytes: master.s,
      rawFiles: raw.c,
      masterFiles: master.c,
      byDevice,
    };
  }, dbPath);
}

export interface PurgeResult {
  deletedFiles: number;
  freedBytes: number;
  /** 文件删了但 sha256/size 仍留在表里（证据链不丢） */
  clearedPaths: number;
  errors: string[];
}

/**
 * 清理到期原始件：删文件 + 清 raw_path/raw_size，**保留 raw_sha256**。
 * 由主进程定时调用（默认 7 天）。
 */
export function purgeExpiredRaw(
  opts: { nowMs?: number; limit?: number; removeFile?: (p: string) => void } = {},
  dbPath?: string,
): PurgeResult {
  const now = opts.nowMs ?? Date.now();
  const removeFile = opts.removeFile ?? removeFileQuiet;
  const errors: string[] = [];
  let deletedFiles = 0;
  let freedBytes = 0;
  let clearedPaths = 0;
  withDb((db) => {
    const rows = db
      .prepare(
        `SELECT id, raw_path, raw_size FROM call_recordings
          WHERE raw_path IS NOT NULL AND raw_path <> ''
            AND raw_expires_ms IS NOT NULL AND raw_expires_ms <= ?
          LIMIT ?`,
      )
      .all(now, opts.limit ?? 500) as Array<{ id: number; raw_path: string; raw_size: number | null }>;
    for (const r of rows) {
      try {
        removeFile(r.raw_path);
        deletedFiles++;
        freedBytes += r.raw_size ?? 0;
      } catch (e) {
        errors.push(`#${r.id}: ${e instanceof Error ? e.message : String(e)}`);
        continue; // 删不掉就不清路径，下次再试
      }
      db.prepare(
        `UPDATE call_recordings SET raw_path = NULL, raw_size = NULL, updated_at = ? WHERE id = ?`,
      ).run(NOW(), r.id);
      clearedPaths++;
    }
  }, dbPath);
  return { deletedFiles, freedBytes, clearedPaths, errors };
}

export interface BootRecoveryResult {
  markedAborted: number;
  ids: number[];
}

/**
 * App 启动恢复：上次崩溃/退出留下的 `capturing`/`captured` 行统一标 `aborted`。
 * 文件本身能否升级为可播，由 service 层尝试修复 WAV 头后另行决定。
 */
export function markAbortedOnBoot(dbPath?: string): BootRecoveryResult {
  return withDb((db) => {
    const rows = db
      .prepare("SELECT id FROM call_recordings WHERE status IN ('capturing','captured')")
      .all() as Array<{ id: number }>;
    for (const r of rows) {
      db.prepare("UPDATE call_recordings SET status = 'aborted', updated_at = ? WHERE id = ?").run(
        NOW(),
        r.id,
      );
    }
    return { markedAborted: rows.length, ids: rows.map((r) => r.id) };
  }, dbPath);
}

/** 手工修复成功后从 aborted 升级为可播 */
export function promoteToFinalized(id: number, patch: FinalizeInput, dbPath?: string): void {
  finalizeRecording(id, { ...patch, status: patch.status ?? 'finalized' }, dbPath);
}

/** 启动恢复需要：“被标为 aborted 且文件可能还在”的行 */
export function listAbortedForRepair(
  dbPath?: string,
): Array<{ id: number; raw_path: string | null; device_serial: string; call_start_ms: number }> {
  return withDb(
    (db) =>
      db
        .prepare(
          `SELECT id, raw_path, device_serial, call_start_ms FROM call_recordings
            WHERE status = 'aborted' ORDER BY call_start_ms ASC LIMIT 200`,
        )
        .all() as Array<{ id: number; raw_path: string | null; device_serial: string; call_start_ms: number }>,
    dbPath,
  );
}

/**
 * 进程重启恢复：上一次进程死掉时，任务会永久停在 `running`，
 * 而 `pendingAsrIds` 不拉 running → 必须显式回到 queued，否则该录音再也不会被转写。
 * 只动“开始得早于 maxAgeMs 之前”的 running，避免抢掉当前进程正在跑的。
 */
export function requeueStaleAsr(maxAgeMs = 10 * 60_000, dbPath?: string): number {
  return withDb((db) => {
    const cutoff = Date.now() - Math.max(0, maxAgeMs);
    const info = db
      .prepare(
        `UPDATE call_recordings
            SET asr_status = 'queued',
                asr_next_retry_ms = NULL,
                updated_at = ?
          WHERE asr_status = 'running'
            AND (asr_requested_at IS NULL OR asr_requested_at <= ?)`,
      )
      .run(NOW(), cutoff);
    return info.changes;
  }, dbPath);
}

/** 是否存在“退避等待中”的转写任务（供队列自驱动重泵） */
export function hasDeferredAsr(dbPath?: string): boolean {
  return withDb(
    (db) =>
      !!db
        .prepare(
          `SELECT 1 AS x FROM call_recordings
            WHERE asr_status = 'queued' AND asr_next_retry_ms IS NOT NULL AND asr_next_retry_ms > ?
            LIMIT 1`,
        )
        .get(Date.now()),
    dbPath,
  );
}

/** 物理删除一条记录及其两个文件路径（保留 sha256 于返回值，便于日志/审计） */
export function deleteCallRecording(
  id: number,
  removeFile?: (p: string) => void,
  dbPath?: string,
): { rawPath: string | null; masterPath: string | null } {
  return withDb((db) => {
    const row = db
      .prepare('SELECT raw_path, master_path FROM call_recordings WHERE id = ?')
      .get(id) as { raw_path: string | null; master_path: string | null } | undefined;
    if (!row) return { rawPath: null, masterPath: null };
    const rm = removeFile ?? removeFileQuiet;
    for (const p of [row.raw_path, row.master_path]) {
      if (p) {
        try {
          rm(p);
        } catch {
          /* 文件删不掉也不挡记录删除 */
        }
      }
    }
    db.prepare('DELETE FROM call_recordings WHERE id = ?').run(id);
    return { rawPath: row.raw_path, masterPath: row.master_path };
  }, dbPath);
}

/** 案件时间线用：某案件下的全部已保存录音（升序） */
export function callRecordingsForCase(caseId: number, dbPath?: string): CallRecordingRow[] {
  return withDb((db) => {
    return db
      .prepare(
        `SELECT * FROM call_recordings
          WHERE case_id = ? AND keep_decision = 1
          ORDER BY call_start_ms ASC`,
      )
      .all(caseId) as CallRecordingRow[];
  }, dbPath);
}

/** 找某设备某时刻附近的话单 id，用于把录音挂到正确的通话记录上 */
export function findCallIdNear(
  args: { device_id?: string | null; number?: string | null; timeLike: string; android_id?: string | null },
  dbPath?: string,
): number | null {
  return withDb((db) => {
    if (args.android_id) {
      // 去重键是 (android_id, device_id)：_id 仅在单台手机内唯一，
      // 不加 device_id 约束会把录音挂到另一台手机的话单上（串号）。
      if (args.device_id) {
        const both = db
          .prepare('SELECT id FROM calls WHERE android_id = ? AND device_id = ? LIMIT 1')
          .get(args.android_id, args.device_id) as { id: number } | undefined;
        if (both) return both.id;
      } else {
        const byAndroid = db
          .prepare('SELECT id FROM calls WHERE android_id = ? LIMIT 1')
          .get(args.android_id) as { id: number } | undefined;
        if (byAndroid) return byAndroid.id;
      }
    }
    if (args.number && args.device_id) {
      const row = db
        .prepare(
          `SELECT id FROM calls WHERE number = ? AND device_id = ? AND time = ? LIMIT 1`,
        )
        .get(args.number, args.device_id, args.timeLike) as { id: number } | undefined;
      if (row) return row.id;
    }
    return null;
  }, dbPath);
}

/** 设置快照的默认值填充（真正的 KV 读写见下方 readCallAudioSettings） */
export function applySettingsDefaults(s: Partial<CallAudioSettings>): CallAudioSettings {
  return {
    enabled: s.enabled ?? false,
    source: s.source || 'voice-call',
    dir: s.dir || '',
    rawKeepDays: Number.isFinite(s.rawKeepDays) ? Math.max(0, Number(s.rawKeepDays)) : 7,
    scrcpyPath: s.scrcpyPath || '',
    asrEnabled: s.asrEnabled ?? false,
    asrApiKey: s.asrApiKey || '',
    asrBase: s.asrBase || '',
    asrModel: s.asrModel || '',
    asrLanguage: s.asrLanguage || 'zh',
    /**
     * 上限 200 秒不是拍脑袋：16k 单声道 PCM16 分片后走 base64，
     * 200s ≈ 6.1MB → base64 ≈ 8.2MB，仍在 MiMo 的 10,000,000 字符上限内；
     * 不钗上界时用户填 3600 会先把 ~115MB WAV + ~154MB 字符串造出来再报错。
     */
    asrMaxSec: Number.isFinite(s.asrMaxSec) ? Math.min(200, Math.max(10, Number(s.asrMaxSec))) : 180,
    asrConsentAt: s.asrConsentAt || '',
    warnOnConflict: s.warnOnConflict ?? true,
    pauseMirrorHint: s.pauseMirrorHint ?? true,
  };
}

/* ============================ 设置 KV（callAudio.* 前缀） ============================ */

/**
 * 设置的真正读写就在本模块直接走 `settings` 表，**不反向 import database.js**：
 * 1. `src/*.js` 不在 tsconfig.include 里，TS 引入拿不到类型；
 * 2. 与本文件已有约定一致（回填 calls.recording_file 也是直接写 SQL）；
 * 3. 避开 database.js ⇄ 本模块的循环依赖。
 * KV 统一用 `callAudio.` 前缀；布尔存 '1'/'0'，数字存字符串，读时逐键转型。
 */
export const SETTINGS_PREFIX = 'callAudio.';

const SETTINGS_BOOL_KEYS = ['enabled', 'asrEnabled', 'warnOnConflict', 'pauseMirrorHint'] as const;
const SETTINGS_NUM_KEYS = ['rawKeepDays', 'asrMaxSec'] as const;
const SETTINGS_STR_KEYS = [
  'source',
  'dir',
  'scrcpyPath',
  'asrApiKey',
  'asrBase',
  'asrModel',
  'asrLanguage',
  'asrConsentAt',
] as const;

/** 读取全部 callAudio.* 设置（缺失的键不出现，交由 applySettingsDefaults 兜底） */
export function readCallAudioSettings(): Partial<CallAudioSettings> {
  return withDb((db) => {
    const rows = db
      .prepare('SELECT key, value FROM settings WHERE key LIKE ?')
      .all(`${SETTINGS_PREFIX}%`) as Array<{ key: string; value: string | null }>;
    const out: Record<string, unknown> = {};
    for (const r of rows) {
      const k = r.key.slice(SETTINGS_PREFIX.length);
      const v = r.value ?? '';
      if ((SETTINGS_BOOL_KEYS as readonly string[]).includes(k)) out[k] = v === '1' || v === 'true';
      else if ((SETTINGS_NUM_KEYS as readonly string[]).includes(k)) out[k] = Number(v);
      else if ((SETTINGS_STR_KEYS as readonly string[]).includes(k)) out[k] = v;
      // 未知键丢弃：宁可用默认值，也不让脏数据进类型化对象
    }
    return out as Partial<CallAudioSettings>;
  });
}

/** 写入设置（只接受已知键；undefined 跳过，空字符串照写以便“清空”） */
export function writeCallAudioSettings(patch: Partial<CallAudioSettings>): Partial<CallAudioSettings> {
  withDb((db) => {
    const upsert = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      const known =
        (SETTINGS_BOOL_KEYS as readonly string[]).includes(k) ||
        (SETTINGS_NUM_KEYS as readonly string[]).includes(k) ||
        (SETTINGS_STR_KEYS as readonly string[]).includes(k);
      if (!known) continue;
      const stored = typeof v === 'boolean' ? (v ? '1' : '0') : String(v ?? '');
      upsert.run(`${SETTINGS_PREFIX}${k}`, stored);
    }
  });
  return readCallAudioSettings();
}

/**
 * 对外回显视图：**明文 key 不得穿过 IPC**，只回后 4 位与“是否已配”。
 * 这是架构宪法第 4 条（密钥只来自设置）在展示层的延伸约束。
 */
export function toSettingsView(s: Partial<CallAudioSettings>): CallAudioSettingsView {
  const cfg = applySettingsDefaults(s);
  const key = cfg.asrApiKey.trim();
  return {
    enabled: cfg.enabled,
    source: cfg.source,
    dir: cfg.dir,
    rawKeepDays: cfg.rawKeepDays,
    scrcpyPath: cfg.scrcpyPath,
    asrEnabled: cfg.asrEnabled,
    asrBase: cfg.asrBase,
    asrModel: cfg.asrModel,
    asrLanguage: cfg.asrLanguage,
    asrMaxSec: cfg.asrMaxSec,
    asrConsentAt: cfg.asrConsentAt,
    warnOnConflict: cfg.warnOnConflict,
    pauseMirrorHint: cfg.pauseMirrorHint,
    asrApiKeyMasked: key ? `••••${key.slice(-4)}` : '',
    asrKeyConfigured: key.length > 0,
  };
}

/** 设备展示信息（device_names 表；本手机号码由主进程从 adb 缓存后注入） */
export function getDeviceDisplayName(serial: string): string | null {
  return withDb((db) => {
    const row = db.prepare('SELECT display_name FROM device_names WHERE serial = ?').get(serial) as
      | { display_name: string | null }
      | undefined;
    return row?.display_name ?? null;
  });
}

export type { AsrStatus, CallRecordingRow, CallRecordingStatus };
