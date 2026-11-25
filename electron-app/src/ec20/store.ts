/**
 * EC20 数据层 store（P1-D1，任务书 §2「store 单口」）。
 *
 * 唯一职责：ec20_devices / ec20_sms_outbox / calls 的 EC20 行读写。
 *  - 全仓 ec20 相关 SQL 只在本文件与 schema.ts；服务层不得散落 SQL（守卫测试钉）；
 *  - device_id 恒为 `ec20:<IMEI>`；android_id 只是幂等键（`ec20:<IMEI>:<kind>:<seed>`），
 *    **不伪造成 Android `_id`**；
 *  - 号码入库前统一走 db/partyContact.normalizePhoneNumber（全库唯一归一出处）；
 *    原始号码串只出现在脱敏日志/错误消息里（错误消息用 maskImei / 归一值）；
 *  - 不写 device_names / devices / device_transports。
 *
 * 连接约定与其余数据层一致：短连接（openDb → 用 → close）；测试显式传 dbPath
 * （临时库），生产不传走 electron userData。
 */

import { randomUUID } from 'node:crypto';
import { openDb, type DB } from '../db/connection';
import { normalizePhoneNumber } from '../db/partyContact';
import {
  EC20_SIM_KINDS,
  isPlausibleIccid,
  isPlausibleImsi,
  type Ec20SimKind,
} from './simIdentity';

/* ============================== 状态枚举（闭集） ============================== */

/**
 * calls.call_status 允许值（任务书 §2 闭集）。
 * 旧行 NULL 由显示层降级；store 不回填旧行。
 */
export const EC20_CALL_STATUSES = [
  'ringing',
  'active',
  'ended',
  'missed',
  'rejected',
  'failed',
  'busy',
  'no_answer',
] as const;
export type Ec20CallStatus = (typeof EC20_CALL_STATUSES)[number];

/** EC20 通话方向（沿用既有 calls.direction 中文词表；结果态由 call_status 表达）。 */
export const EC20_CALL_DIRECTIONS = ['呼入', '呼出'] as const;
export type Ec20CallDirection = (typeof EC20_CALL_DIRECTIONS)[number];

/** ec20_sms_outbox.status 允许值（任务书 §2 闭集）。 */
export const EC20_OUTBOX_STATUSES = ['pending', 'submitted', 'delivered', 'failed'] as const;
export type Ec20OutboxStatus = (typeof EC20_OUTBOX_STATUSES)[number];

/**
 * 重启 drain 的“未完成合法态”。delivered（终态）与 failed（等显式重试）
 * 均不在窗口内——listPendingOutbox 只查这两个值。
 */
export const EC20_PENDING_OUTBOX_STATUSES = ['pending', 'submitted'] as const;

/* ============================== 错误类型 ============================== */

/** 数据层契约错误（非法状态迁移/未知设备/非法输入），一律 fail-loud。 */
export class Ec20StoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Ec20StoreError';
  }
}

/* ============================== 行类型 ============================== */

export interface Ec20DeviceRow {
  imei: string;
  display_name: string;
  phone_number: string | null;
  iccid: string | null;
  firmware: string | null;
  last_at_port: string | null;
  last_seen_ms: number;
  created_ms: number;
  updated_ms: number;
  /** 连接开关（设备管理「连接」）：0 = 停用，不启动串口服务。 */
  enabled: 0 | 1;
  /**
   * 每设备通话录音开关（2026-11-25）：0 = 通话照常但不建 WAV/录音行/ASR。
   * 与 enabled 相互独立（连接停用也能切换）；默认 1。
   */
  record_enabled: 0 | 1;
}

export interface Ec20OutboxRow {
  outbox_id: string;
  device_id: string;
  destination: string;
  body: string;
  encoding: string;
  parts: number;
  status: Ec20OutboxStatus;
  attempts: number;
  error: string | null;
  sms_id: number | null;
  mr: number | null;
  boot_epoch: string | null;
  created_ms: number;
  updated_ms: number;
  submitted_ms: number | null;
  delivered_ms: number | null;
}

/**
 * SIM 档案行（2026-11-25）：按 SIM 身份（ICCID 优先/IMSI 兜底）绑定手工本机号码。
 * 完整 iccid/imsi 只存本地库，绝不跨 IPC/日志；sim_key 与 IMEI/device_id 无关。
 */
export interface Ec20SimProfileRow {
  sim_key: string;
  sim_kind: Ec20SimKind;
  iccid: string | null;
  imsi: string | null;
  phone_number: string | null;
  created_ms: number;
  updated_ms: number;
}

export interface SetEc20SimPhoneInput {
  /** 稳定 SIM 身份（deriveSimIdentity 的输出；不是 IMEI/device_id）。 */
  simKey: string;
  kind: Ec20SimKind;
  iccid?: string | null;
  imsi?: string | null;
  /** null = 清空手工号码（保留 SIM 身份行）；空串/空白串拒绝（调用方先归一）。 */
  phoneNumber: string | null;
}

/**
 * 档案 alias 入参（2026-11-25 评审修复）：把 IMSI 兜底 key 的档案迁到 ICCID 优先 key。
 * 目标身份字段/校验与 setEc20SimPhone 同口径；号码不在此传入（继承源档案）。
 */
export type MigrateEc20SimProfileInput = Omit<SetEc20SimPhoneInput, 'phoneNumber'> & {
  /** 旧 key（通常是 IMSI 兜底档案的 sim_key）；迁移成功后该行删除。 */
  fromSimKey: string;
};

export interface Ec20CallRow {
  id: number;
  time: string;
  direction: string;
  number: string;
  duration: string | null;
  device_id: string;
  android_id: string;
  call_status: Ec20CallStatus;
  call_end_ms: number | null;
  joined_mid_call: 0 | 1;
}

/* ============================== 纯函数 ============================== */

function normalizeImei(raw: unknown): string {
  const imei = typeof raw === 'string' ? raw.trim() : '';
  if (!imei) throw new Ec20StoreError('EC20 IMEI is required');
  if (imei.startsWith('ec20:')) {
    throw new Ec20StoreError('EC20 store takes a raw IMEI, not a device_id');
  }
  return imei;
}

/** `ec20:<IMEI>`（任务书 §2：device_id 形态，不伪造 Android `_id`）。 */
export function ec20DeviceId(imei: string): string {
  return `ec20:${normalizeImei(imei)}`;
}

/**
 * IMEI 脱敏（只留尾 4 位，长度保持）：显示名/日志/错误消息只许用本函数的结果。
 * 过短输入整体掩码——否则“尾 4 位=全串”会泄漏完整 IMEI。
 */
export function maskImei(imei: string | null | undefined): string {
  const s = typeof imei === 'string' ? imei.trim() : '';
  if (!s) return '';
  if (s.length <= 4) return '*'.repeat(s.length);
  return '*'.repeat(s.length - 4) + s.slice(-4);
}

/**
 * 设备显示名（尾号策略，确定性）：`EC20 尾号<IMEI后4位>`。
 * 完整 IMEI 绝不进入显示名；过短输入退化为 `EC20`。
 */
export function ec20DisplayName(imei: string | null | undefined): string {
  const s = typeof imei === 'string' ? imei.trim() : '';
  if (s.length <= 4) return 'EC20';
  return `EC20 尾号${s.slice(-4)}`;
}

/**
 * EC20 android_id（仅幂等键）：`ec20:<IMEI>:call|sms:<seed>`。
 * 绝不是一个 Android content provider `_id`——所以不会与手机同步去重键相撞
 * （calls/sms 的 legacy 唯一索引按 (android_id, device_id) 生效，prefix 即隔离域）。
 */
export function ec20AndroidId(
  imei: string,
  kind: 'call' | 'sms',
  seed: string,
): string {
  const s = typeof seed === 'string' ? seed.trim() : '';
  if (!s) throw new Ec20StoreError('EC20 android_id seed is required');
  return `${ec20DeviceId(imei)}:${kind}:${s}`;
}

/* ============================== 内部工具 ============================== */

function withDb<T>(dbPath: string | undefined, fn: (db: DB) => T): T {
  const db = openDb(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function assertNonNegativeInt(value: unknown, label: string): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new Ec20StoreError(`${label} must be a non-negative integer`);
  }
  return n;
}

function assertPositiveInt(value: unknown, label: string): number {
  const n = assertNonNegativeInt(value, label);
  if (n === 0) throw new Ec20StoreError(`${label} must be greater than 0`);
  return n;
}

function assertCallStatus(value: unknown): Ec20CallStatus {
  if (!EC20_CALL_STATUSES.includes(value as Ec20CallStatus)) {
    throw new Ec20StoreError(
      `invalid EC20 call_status: ${String(value)} (allowed: ${EC20_CALL_STATUSES.join('|')})`,
    );
  }
  return value as Ec20CallStatus;
}

function assertDirection(value: unknown): Ec20CallDirection {
  if (!EC20_CALL_DIRECTIONS.includes(value as Ec20CallDirection)) {
    throw new Ec20StoreError(`invalid EC20 call direction: ${String(value)}`);
  }
  return value as Ec20CallDirection;
}

/** undefined → 不更新；null → 清空；其余 trim 后空串即 NULL。 */
function nullableText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s || null;
}

/** 列投影（显式列清单）：新代码一律不用 `SELECT *`（ipcGuards 的出处白名单纪律）。 */
const DEVICE_COLUMNS =
  'imei, display_name, phone_number, iccid, firmware, last_at_port, last_seen_ms, created_ms, updated_ms, enabled, record_enabled';
const SIM_PROFILE_COLUMNS =
  'sim_key, sim_kind, iccid, imsi, phone_number, created_ms, updated_ms';
const OUTBOX_COLUMNS =
  'outbox_id, device_id, destination, body, encoding, parts, status, attempts, error, sms_id, mr, boot_epoch, created_ms, updated_ms, submitted_ms, delivered_ms';
const CALL_COLUMNS =
  'id, time, direction, number, duration, device_id, android_id, call_status, call_end_ms, joined_mid_call';

function selectDevice(db: DB, imei: string): Ec20DeviceRow | undefined {
  return db.prepare(`SELECT ${DEVICE_COLUMNS} FROM ec20_devices WHERE imei = ?`).get(imei) as
    | Ec20DeviceRow
    | undefined;
}

function selectSimProfile(db: DB, simKey: string): Ec20SimProfileRow | undefined {
  return db
    .prepare(`SELECT ${SIM_PROFILE_COLUMNS} FROM ec20_sim_profiles WHERE sim_key = ?`)
    .get(simKey) as Ec20SimProfileRow | undefined;
}

function selectOutbox(db: DB, outboxId: string): Ec20OutboxRow | undefined {
  return db
    .prepare(`SELECT ${OUTBOX_COLUMNS} FROM ec20_sms_outbox WHERE outbox_id = ?`)
    .get(outboxId) as Ec20OutboxRow | undefined;
}

function selectCall(db: DB, id: number): Ec20CallRow | undefined {
  return db.prepare(`SELECT ${CALL_COLUMNS} FROM calls WHERE id = ?`).get(id) as
    | Ec20CallRow
    | undefined;
}

function requireOutbox(db: DB, outboxId: string): Ec20OutboxRow {
  const row = selectOutbox(db, outboxId);
  if (!row) throw new Ec20StoreError(`unknown EC20 outbox: ${outboxId}`);
  return row;
}

function transitionError(from: string, to: string): Ec20StoreError {
  return new Ec20StoreError(`invalid EC20 outbox transition: ${from} -> ${to}`);
}

/* ============================== 设备表 ============================== */

export interface UpsertEc20DeviceInput {
  imei: string;
  displayName?: string | null;
  phoneNumber?: string | null;
  iccid?: string | null;
  firmware?: string | null;
  lastAtPort?: string | null;
  lastSeenMs?: number;
  enabled?: boolean;
}

/**
 * 设备 upsert（按 imei 幂等）：
 *  - 新建：display_name 缺省 = ec20DisplayName（尾号），enabled=1，last_seen_ms=0；
 *  - 更新：只写显式提供的字段（undefined 不动、null 清空）；display_name 省略时保留用户命名；
 *  - display_name 恰好包含完整 IMEI ⇒ fail-loud（显示面脱敏是硬约束）。
 */
export function upsertEc20Device(input: UpsertEc20DeviceInput, dbPath?: string): Ec20DeviceRow {
  if (!input || typeof input !== 'object') {
    throw new Ec20StoreError('upsertEc20Device requires an input object');
  }
  const imei = normalizeImei(input.imei);

  let displayName: string | null = null;
  if (input.displayName !== undefined && input.displayName !== null) {
    const trimmed = String(input.displayName).trim();
    if (trimmed) {
      if (trimmed.includes(imei)) {
        throw new Ec20StoreError('EC20 display name must not contain the full IMEI');
      }
      displayName = trimmed;
    }
  }

  const phoneNumber =
    input.phoneNumber === undefined ? undefined : normalizePhoneNumber(input.phoneNumber) || null;
  const iccid = input.iccid === undefined ? undefined : nullableText(input.iccid);
  const firmware = input.firmware === undefined ? undefined : nullableText(input.firmware);
  const lastAtPort = input.lastAtPort === undefined ? undefined : nullableText(input.lastAtPort);
  const lastSeenMs =
    input.lastSeenMs === undefined ? undefined : assertNonNegativeInt(input.lastSeenMs, 'lastSeenMs');
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    throw new Ec20StoreError('enabled must be a boolean');
  }

  const now = Date.now();
  return withDb(dbPath, (db) => {
    const existing = selectDevice(db, imei);
    if (!existing) {
      db.prepare(
        `INSERT INTO ec20_devices
           (imei, display_name, phone_number, iccid, firmware, last_at_port,
            last_seen_ms, created_ms, updated_ms, enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        imei,
        displayName ?? ec20DisplayName(imei),
        phoneNumber ?? null,
        iccid ?? null,
        firmware ?? null,
        lastAtPort ?? null,
        lastSeenMs ?? 0,
        now,
        now,
        input.enabled === undefined ? 1 : input.enabled ? 1 : 0,
      );
    } else {
      const sets: string[] = [];
      const params: unknown[] = [];
      if (displayName !== null) {
        sets.push('display_name = ?');
        params.push(displayName);
      }
      if (phoneNumber !== undefined) {
        sets.push('phone_number = ?');
        params.push(phoneNumber);
      }
      if (iccid !== undefined) {
        sets.push('iccid = ?');
        params.push(iccid);
      }
      if (firmware !== undefined) {
        sets.push('firmware = ?');
        params.push(firmware);
      }
      if (lastAtPort !== undefined) {
        sets.push('last_at_port = ?');
        params.push(lastAtPort);
      }
      if (lastSeenMs !== undefined) {
        sets.push('last_seen_ms = ?');
        params.push(lastSeenMs);
      }
      if (input.enabled !== undefined) {
        sets.push('enabled = ?');
        params.push(input.enabled ? 1 : 0);
      }
      sets.push('updated_ms = ?');
      params.push(now);
      db.prepare(`UPDATE ec20_devices SET ${sets.join(', ')} WHERE imei = ?`).run(...params, imei);
    }
    return selectDevice(db, imei)!;
  });
}

export function getEc20Device(imei: string, dbPath?: string): Ec20DeviceRow | null {
  const key = normalizeImei(imei);
  return withDb(dbPath, (db) => selectDevice(db, key) ?? null);
}

export function listEc20Devices(dbPath?: string): Ec20DeviceRow[] {
  return withDb(
    dbPath,
    (db) =>
      db
        .prepare(`SELECT ${DEVICE_COLUMNS} FROM ec20_devices ORDER BY created_ms ASC, imei ASC`)
        .all() as Ec20DeviceRow[],
  );
}

export interface Ec20SeenPatch {
  lastSeenMs?: number;
  lastAtPort?: string | null;
}

/** 刷新在线心跳；未知设备 fail-loud（调用方必须先 upsert）。 */
export function markEc20Seen(
  imei: string,
  patch: Ec20SeenPatch = {},
  dbPath?: string,
): Ec20DeviceRow {
  const key = normalizeImei(imei);
  const seenMs =
    patch.lastSeenMs === undefined ? Date.now() : assertNonNegativeInt(patch.lastSeenMs, 'lastSeenMs');
  const lastAtPort =
    patch.lastAtPort === undefined ? undefined : nullableText(patch.lastAtPort);
  return withDb(dbPath, (db) => {
    const sets = ['last_seen_ms = ?', 'updated_ms = ?'];
    const params: unknown[] = [seenMs, Date.now()];
    if (lastAtPort !== undefined) {
      sets.splice(1, 0, 'last_at_port = ?');
      params.splice(1, 0, lastAtPort);
    }
    const res = db
      .prepare(`UPDATE ec20_devices SET ${sets.join(', ')} WHERE imei = ?`)
      .run(...params, key);
    if (res.changes === 0) throw new Ec20StoreError(`unknown EC20 device: ${maskImei(key)}`);
    return selectDevice(db, key)!;
  });
}

/** 用户启用/停用设备（0/1）；未知设备 fail-loud。 */
export function setEc20Enabled(imei: string, enabled: boolean, dbPath?: string): Ec20DeviceRow {
  const key = normalizeImei(imei);
  if (typeof enabled !== 'boolean') throw new Ec20StoreError('enabled must be a boolean');
  return withDb(dbPath, (db) => {
    const res = db
      .prepare('UPDATE ec20_devices SET enabled = ?, updated_ms = ? WHERE imei = ?')
      .run(enabled ? 1 : 0, Date.now(), key);
    if (res.changes === 0) throw new Ec20StoreError(`unknown EC20 device: ${maskImei(key)}`);
    return selectDevice(db, key)!;
  });
}

/**
 * 每设备通话录音开关（2026-11-25）：
 *  - 只写 ec20_devices.record_enabled，**不改 enabled**（连接开关独立）；
 *  - 连接已停用（enabled=0）同样允许切换（录音开关可离线预置）；
 *  - 未知设备 fail-loud；绝不写 settings / phone_number。
 */
export function setEc20RecordingEnabled(
  imei: string,
  enabled: boolean,
  dbPath?: string,
): Ec20DeviceRow {
  const key = normalizeImei(imei);
  if (typeof enabled !== 'boolean') throw new Ec20StoreError('recording enabled must be a boolean');
  return withDb(dbPath, (db) => {
    const res = db
      .prepare('UPDATE ec20_devices SET record_enabled = ?, updated_ms = ? WHERE imei = ?')
      .run(enabled ? 1 : 0, Date.now(), key);
    if (res.changes === 0) throw new Ec20StoreError(`unknown EC20 device: ${maskImei(key)}`);
    return selectDevice(db, key)!;
  });
}

/* ============================== SIM 档案（手工本机号码） ============================== */

function normalizeSimKind(value: unknown): Ec20SimKind {
  if (!EC20_SIM_KINDS.includes(value as Ec20SimKind)) {
    throw new Ec20StoreError('invalid EC20 SIM kind (allowed: iccid|imsi)');
  }
  return value as Ec20SimKind;
}

interface NormalizedSimProfileIdentity {
  simKey: string;
  kind: Ec20SimKind;
  iccid: string | null;
  imsi: string | null;
}

/** 目标身份校验唯一出处（setEc20SimPhone / migrateEc20SimProfile 共用）。 */
function normalizeSimProfileIdentity(input: {
  simKey?: unknown;
  kind?: unknown;
  iccid?: string | null;
  imsi?: string | null;
}): NormalizedSimProfileIdentity {
  const simKey = typeof input.simKey === 'string' ? input.simKey.trim() : '';
  if (!simKey) throw new Ec20StoreError('EC20 SIM key is required');
  const kind = normalizeSimKind(input.kind);
  if (kind === 'iccid' && !isPlausibleIccid(simKey)) {
    throw new Ec20StoreError('EC20 SIM key is not a plausible ICCID');
  }
  if (kind === 'imsi' && !isPlausibleImsi(simKey)) {
    throw new Ec20StoreError('EC20 SIM key is not a plausible IMSI');
  }
  const iccid =
    input.iccid === undefined
      ? kind === 'iccid'
        ? simKey
        : null
      : nullableText(input.iccid);
  const imsi =
    input.imsi === undefined
      ? kind === 'imsi'
        ? simKey
        : null
      : nullableText(input.imsi);
  if (iccid !== null && !isPlausibleIccid(iccid)) {
    throw new Ec20StoreError('EC20 SIM profile ICCID is not plausible');
  }
  if (imsi !== null && !isPlausibleImsi(imsi)) {
    throw new Ec20StoreError('EC20 SIM profile IMSI is not plausible');
  }
  return { simKey, kind, iccid, imsi };
}

/**
 * 写入/更新一条 SIM 档案（幂等，按 sim_key）。
 *
 * 红线：
 *  - **绝不**写 ec20_devices.phone_number 或 settings.ec20_phone_number；
 *  - sim_key 必须是 deriveSimIdentity 产出的稳定 SIM 身份（ICCID 18–22 / IMSI 14–16），
 *    与 IMEI/device_id 无关；
 *  - phoneNumber = null 清空号码但保留身份行；空串/空白串 fail-loud（清空请显式传 null）。
 */
export function setEc20SimPhone(
  input: SetEc20SimPhoneInput,
  dbPath?: string,
): Ec20SimProfileRow {
  if (!input || typeof input !== 'object') {
    throw new Ec20StoreError('setEc20SimPhone requires an input object');
  }
  const { simKey, kind, iccid, imsi } = normalizeSimProfileIdentity(input);
  if (input.phoneNumber !== null && typeof input.phoneNumber !== 'string') {
    throw new Ec20StoreError('EC20 SIM phone number must be a string or null');
  }
  const phoneNumber =
    input.phoneNumber === null ? null : normalizePhoneNumber(input.phoneNumber);
  if (input.phoneNumber !== null && !phoneNumber) {
    throw new Ec20StoreError('EC20 SIM phone number must not be empty when set');
  }

  const now = Date.now();
  return withDb(dbPath, (db) => {
    const existing = selectSimProfile(db, simKey);
    if (!existing) {
      db.prepare(
        `INSERT INTO ec20_sim_profiles
           (sim_key, sim_kind, iccid, imsi, phone_number, created_ms, updated_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(simKey, kind, iccid, imsi, phoneNumber, now, now);
    } else {
      // 身份字段只补不清（COALESCE）：同 key 后续读到更完整的身份时不丢旧值。
      db.prepare(
        `UPDATE ec20_sim_profiles
            SET sim_kind = ?, iccid = COALESCE(?, iccid), imsi = COALESCE(?, imsi),
                phone_number = ?, updated_ms = ?
          WHERE sim_key = ?`,
      ).run(kind, iccid, imsi, phoneNumber, now, simKey);
    }
    return selectSimProfile(db, simKey)!;
  });
}

/**
 * 档案 alias（2026-11-25 评审修复）：把旧 key（IMSI 兜底）档案迁到目标 key（ICCID 优先）。
 *  - 目标不存在 ⇒ 新建目标行并继承源号码/created_ms，随后删除源行；
 *  - 目标已存在 ⇒ **目标号码优先**（COALESCE(target, source) 只补 NULL），随后删除源行；
 *  - 源不存在/同 key ⇒ no-op（绝不凭空创建档案）；
 *  - 单事务执行：删源与建目标原子完成，不留重复/孤儿行。
 */
export function migrateEc20SimProfile(
  input: MigrateEc20SimProfileInput,
  dbPath?: string,
): Ec20SimProfileRow | null {
  if (!input || typeof input !== 'object') {
    throw new Ec20StoreError('migrateEc20SimProfile requires an input object');
  }
  const fromSimKey = typeof input.fromSimKey === 'string' ? input.fromSimKey.trim() : '';
  if (!fromSimKey) throw new Ec20StoreError('EC20 SIM profile source key is required');
  const { simKey, kind, iccid, imsi } = normalizeSimProfileIdentity(input);

  return withDb(dbPath, (db) =>
    db.transaction(() => {
      const target = selectSimProfile(db, simKey);
      if (fromSimKey === simKey) return target ?? null;
      const source = selectSimProfile(db, fromSimKey);
      if (!source) return target ?? null;

      const now = Date.now();
      if (!target) {
        db.prepare(
          `INSERT INTO ec20_sim_profiles
             (sim_key, sim_kind, iccid, imsi, phone_number, created_ms, updated_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          simKey,
          kind,
          iccid ?? source.iccid,
          imsi ?? source.imsi,
          source.phone_number,
          source.created_ms,
          now,
        );
      } else {
        db.prepare(
          `UPDATE ec20_sim_profiles
              SET sim_kind = ?, iccid = COALESCE(?, iccid), imsi = COALESCE(?, imsi),
                  phone_number = COALESCE(phone_number, ?), updated_ms = ?
            WHERE sim_key = ?`,
        ).run(kind, iccid, imsi, source.phone_number, now, simKey);
      }
      db.prepare('DELETE FROM ec20_sim_profiles WHERE sim_key = ?').run(fromSimKey);
      return selectSimProfile(db, simKey) ?? null;
    })(),
  );
}

export function getEc20SimProfile(
  simKey: string,
  dbPath?: string,
): Ec20SimProfileRow | null {
  const key = typeof simKey === 'string' ? simKey.trim() : '';
  if (!key) return null;
  return withDb(dbPath, (db) => selectSimProfile(db, key) ?? null);
}

/**
 * 按 ICCID 反查档案（`ec20:list` 的离线设备投影用；设备行只持久化 last-used ICCID）。
 * 空串/非串 → null；多条同 ICCID（历史脏数据）取最近更新的一条。
 */
export function getEc20SimProfileByIccid(
  iccid: string,
  dbPath?: string,
): Ec20SimProfileRow | null {
  const value = typeof iccid === 'string' ? iccid.trim() : '';
  if (!value) return null;
  return withDb(
    dbPath,
    (db) =>
      (db
        .prepare(
          `SELECT ${SIM_PROFILE_COLUMNS} FROM ec20_sim_profiles
            WHERE iccid = ? ORDER BY updated_ms DESC, created_ms DESC LIMIT 1`,
        )
        .get(value) as Ec20SimProfileRow | undefined) ?? null,
  );
}

/* ============================== 短信发件箱 ============================== */

export interface CreateOutboxInput {
  imei: string;
  /** 原始收件号码；入库前归一到 normalizePhoneNumber 口径。 */
  destination: string;
  body: string;
  /**
   * 编码词表（canonical，小写唯一口径）：`gsm7` | `ucs2`。
   * 写入方 = smsPdu.buildSubmitPdu 的 `Data.isUnicode` 判定；不接受 `UCS2`/`GSM7`
   * 等变体拼写（本列是 TEXT，历史值读取不拦截，但新写入必须走统一词表）。
   */
  encoding: string;
  parts?: number;
  /** 调用方给定则原样使用；缺省时只生成一次（UUID），绝不来自 SCTS。 */
  outboxId?: string;
  bootEpoch?: string | null;
  smsId?: number | null;
}

/**
 * 落发件箱（先落库再 CMGS 的上半场），幂等：
 *  - 同 outboxId 重复调用返回既有行，**不重置**状态/attempts；
 *  - 同 outboxId 但内容不同 ⇒ fail-loud（防止把两条不同短信折叠成一条）。
 */
export function createOutbox(input: CreateOutboxInput, dbPath?: string): Ec20OutboxRow {
  if (!input || typeof input !== 'object') {
    throw new Ec20StoreError('createOutbox requires an input object');
  }
  const deviceId = ec20DeviceId(input.imei);
  const destination = normalizePhoneNumber(input.destination);
  if (!destination) {
    throw new Ec20StoreError('EC20 SMS destination is empty after normalization');
  }
  const body = typeof input.body === 'string' ? input.body : '';
  if (!body) throw new Ec20StoreError('EC20 SMS body must not be empty');
  const encoding = typeof input.encoding === 'string' ? input.encoding.trim() : '';
  if (!encoding) throw new Ec20StoreError('EC20 SMS encoding is required');
  const parts = input.parts === undefined ? 1 : assertPositiveInt(input.parts, 'parts');
  const outboxId =
    input.outboxId === undefined || input.outboxId === null
      ? randomUUID()
      : String(input.outboxId).trim();
  if (!outboxId) throw new Ec20StoreError('outboxId must not be empty');
  const bootEpoch =
    input.bootEpoch === undefined || input.bootEpoch === null ? null : String(input.bootEpoch);
  const smsId =
    input.smsId === undefined || input.smsId === null
      ? null
      : assertNonNegativeInt(input.smsId, 'smsId');

  const now = Date.now();
  return withDb(dbPath, (db) => {
    const existing = selectOutbox(db, outboxId);
    if (existing) {
      const sameContent =
        existing.device_id === deviceId &&
        existing.destination === destination &&
        existing.body === body &&
        existing.encoding === encoding &&
        existing.parts === parts;
      if (!sameContent) {
        throw new Ec20StoreError(`EC20 outbox id reused with different content: ${outboxId}`);
      }
      return existing;
    }
    db.prepare(
      `INSERT INTO ec20_sms_outbox
         (outbox_id, device_id, destination, body, encoding, parts, status, attempts,
          error, sms_id, mr, boot_epoch, created_ms, updated_ms, submitted_ms, delivered_ms)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, NULL, ?, NULL, ?, ?, ?, NULL, NULL)`,
    ).run(outboxId, deviceId, destination, body, encoding, parts, smsId, bootEpoch, now, now);
    return selectOutbox(db, outboxId)!;
  });
}

export function getOutbox(outboxId: string, dbPath?: string): Ec20OutboxRow | null {
  return withDb(dbPath, (db) => selectOutbox(db, outboxId) ?? null);
}

/**
 * 重启 drain 窗口：只取 pending/submitted（未完成合法态）。
 * delivered（终态）与 failed（等显式重试）绝不返回。
 */
export function listPendingOutbox(
  imei: string | null = null,
  dbPath?: string,
): Ec20OutboxRow[] {
  const placeholders = EC20_PENDING_OUTBOX_STATUSES.map(() => '?').join(', ');
  const statuses: readonly string[] = EC20_PENDING_OUTBOX_STATUSES;
  return withDb(dbPath, (db) => {
    if (imei === null || imei === undefined) {
      return db
        .prepare(
          `SELECT ${OUTBOX_COLUMNS} FROM ec20_sms_outbox
           WHERE status IN (${placeholders})
           ORDER BY created_ms ASC, outbox_id ASC`,
        )
        .all(...statuses) as Ec20OutboxRow[];
    }
    const deviceId = ec20DeviceId(imei);
    return db
      .prepare(
        `SELECT ${OUTBOX_COLUMNS} FROM ec20_sms_outbox
         WHERE device_id = ? AND status IN (${placeholders})
         ORDER BY created_ms ASC, outbox_id ASC`,
      )
      .all(deviceId, ...statuses) as Ec20OutboxRow[];
  });
}

export interface OutboxSubmittedPatch {
  mr?: number | null;
  bootEpoch?: string | null;
  smsId?: number | null;
  submittedMs?: number;
}

/**
 * 提交成功（+CMGS）：pending/failed → submitted，attempts + 1。
 * 重试语义：attempts 单调累加；error 保持上一次失败原因不被洗白（任务书“重试保留 attempts/error”）。
 * delivered/submitted 再 submit ⇒ fail-loud（重复 +CMGS 属状态机错误）。
 */
export function markOutboxSubmitted(
  outboxId: string,
  patch: OutboxSubmittedPatch = {},
  dbPath?: string,
): Ec20OutboxRow {
  const id = String(outboxId ?? '').trim();
  if (!id) throw new Ec20StoreError('outboxId is required');
  return withDb(dbPath, (db) => {
    const row = requireOutbox(db, id);
    if (row.status === 'delivered') throw transitionError(row.status, 'submitted');
    if (row.status === 'submitted') throw transitionError(row.status, 'submitted');
    const submittedMs =
      patch.submittedMs === undefined
        ? Date.now()
        : assertNonNegativeInt(patch.submittedMs, 'submittedMs');
    const mr = patch.mr === undefined ? row.mr : patch.mr === null ? null : assertNonNegativeInt(patch.mr, 'mr');
    const bootEpoch =
      patch.bootEpoch === undefined
        ? row.boot_epoch
        : patch.bootEpoch === null
          ? null
          : String(patch.bootEpoch);
    const smsId =
      patch.smsId === undefined
        ? row.sms_id
        : patch.smsId === null
          ? null
          : assertNonNegativeInt(patch.smsId, 'smsId');
    db.prepare(
      `UPDATE ec20_sms_outbox
       SET status = 'submitted', attempts = attempts + 1, submitted_ms = ?,
           mr = ?, boot_epoch = ?, sms_id = ?, updated_ms = ?
       WHERE outbox_id = ?`,
    ).run(submittedMs, mr, bootEpoch, smsId, Date.now(), id);
    return requireOutbox(db, id);
  });
}

/**
 * 送达（+CDS）：submitted → delivered（attempts 不变）。
 * delivered 重复调用幂等；其余状态 fail-loud（未提交不可能已送达）。
 */
export function markOutboxDelivered(outboxId: string, dbPath?: string): Ec20OutboxRow {
  const id = String(outboxId ?? '').trim();
  if (!id) throw new Ec20StoreError('outboxId is required');
  return withDb(dbPath, (db) => {
    const row = requireOutbox(db, id);
    if (row.status === 'delivered') return row; // +CDS 重投：幂等，保留首个 delivered_ms
    if (row.status !== 'submitted') throw transitionError(row.status, 'delivered');
    db.prepare(
      `UPDATE ec20_sms_outbox
       SET status = 'delivered', delivered_ms = ?, updated_ms = ?
       WHERE outbox_id = ?`,
    ).run(Date.now(), Date.now(), id);
    return requireOutbox(db, id);
  });
}

/**
 * 失败：pending → failed（本次提交尝试失败，attempts + 1）、
 * failed → failed（重试再失败，attempts + 1）、
 * submitted → failed（+CDS 失败：提交已计过本次尝试，attempts 不变）。
 * error 始终写最新原因；delivered 不可再失败。
 */
export function markOutboxFailed(
  outboxId: string,
  error: string,
  dbPath?: string,
): Ec20OutboxRow {
  const id = String(outboxId ?? '').trim();
  if (!id) throw new Ec20StoreError('outboxId is required');
  const reason = typeof error === 'string' ? error.trim() : '';
  if (!reason) throw new Ec20StoreError('EC20 outbox failure reason is required');
  return withDb(dbPath, (db) => {
    const row = requireOutbox(db, id);
    if (row.status === 'delivered') throw transitionError(row.status, 'failed');
    const countsAttempt = row.status === 'pending' || row.status === 'failed';
    db.prepare(
      `UPDATE ec20_sms_outbox
       SET status = 'failed', error = ?, attempts = attempts + ?, updated_ms = ?
       WHERE outbox_id = ?`,
    ).run(reason, countsAttempt ? 1 : 0, Date.now(), id);
    return requireOutbox(db, id);
  });
}

/* ============================== 通话行 ============================== */

export interface CreateEc20CallInput {
  imei: string;
  /** 幂等种子（建议：拨号开始毫秒/URC 时刻等稳定值）；同 seed 只建一行。 */
  seed: string;
  direction: Ec20CallDirection;
  /** 原始号码；入库前归一（纯字母/未知 → 原样非号码串，如「未知」）。 */
  number: string;
  callStatus: Ec20CallStatus;
  time?: string;
  duration?: string;
  joinedMidCall?: boolean;
}

/**
 * 通话开始即落 calls（模块无存储，必须实时落库）：
 * `device_id=ec20:<IMEI>`、`android_id=ec20:<IMEI>:call:<seed>`（幂等键，非 Android _id）。
 * 幂等：同 (device_id, android_id) 返回既有行且不改写状态（状态变更唯一走 updateCallOutcome）。
 */
export function createEc20Call(input: CreateEc20CallInput, dbPath?: string): Ec20CallRow {
  if (!input || typeof input !== 'object') {
    throw new Ec20StoreError('createEc20Call requires an input object');
  }
  const deviceId = ec20DeviceId(input.imei);
  const androidId = ec20AndroidId(input.imei, 'call', input.seed);
  const direction = assertDirection(input.direction);
  const callStatus = assertCallStatus(input.callStatus);
  const rawNumber = typeof input.number === 'string' ? input.number.trim() : '';
  const number = normalizePhoneNumber(rawNumber) || rawNumber || '未知';
  const time = input.time === undefined ? new Date().toISOString() : String(input.time);
  const duration = input.duration === undefined ? '0:00:00' : String(input.duration);
  const joined = input.joinedMidCall ? 1 : 0;

  return withDb(dbPath, (db) => {
    const existing = db
      .prepare(`SELECT ${CALL_COLUMNS} FROM calls WHERE device_id = ? AND android_id = ? LIMIT 1`)
      .get(deviceId, androidId) as Ec20CallRow | undefined;
    if (existing) return existing;
    const res = db
      .prepare(
        `INSERT INTO calls
           (time, direction, number, duration, device_id, android_id,
            call_status, call_end_ms, joined_mid_call)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(time, direction, number, duration, deviceId, androidId, callStatus, joined);
    return selectCall(db, Number(res.lastInsertRowid))!;
  });
}

export interface CallOutcomePatch {
  callStatus: Ec20CallStatus;
  callEndMs?: number | null;
  /** 通话时长（H:MM:SS；控制器按 start/end 计算，store 只持久化） */
  duration?: string;
  joinedMidCall?: boolean;
}

/**
 * 通话结果单口（结束/拒接/未接/失败/忙/无应答/中途接入都在这里写）：
 *  - callStatus 必填且必须在闭集内；
 *  - callEndMs undefined 不动、null 清空、数字落库；
 *  - duration undefined 不动；空串拒绝（绝不把时长清成空串）；
 *  - joinedMidCall undefined 不动、boolean 落 0/1。
 */
export function updateCallOutcome(
  callId: number,
  outcome: CallOutcomePatch,
  dbPath?: string,
): Ec20CallRow {
  const id = assertPositiveInt(callId, 'callId');
  if (!outcome || typeof outcome !== 'object') {
    throw new Ec20StoreError('updateCallOutcome requires an outcome object');
  }
  const callStatus = assertCallStatus(outcome.callStatus);
  const sets = ['call_status = ?'];
  const params: unknown[] = [callStatus];
  if (outcome.callEndMs !== undefined) {
    sets.push('call_end_ms = ?');
    params.push(
      outcome.callEndMs === null ? null : assertNonNegativeInt(outcome.callEndMs, 'callEndMs'),
    );
  }
  if (outcome.duration !== undefined) {
    const duration = typeof outcome.duration === 'string' ? outcome.duration.trim() : '';
    if (!duration) throw new Ec20StoreError('duration must be a non-empty H:MM:SS string');
    sets.push('duration = ?');
    params.push(duration);
  }
  if (outcome.joinedMidCall !== undefined) {
    if (typeof outcome.joinedMidCall !== 'boolean') {
      throw new Ec20StoreError('joinedMidCall must be a boolean');
    }
    sets.push('joined_mid_call = ?');
    params.push(outcome.joinedMidCall ? 1 : 0);
  }
  return withDb(dbPath, (db) => {
    const res = db
      .prepare(`UPDATE calls SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params, id);
    if (res.changes === 0) throw new Ec20StoreError(`unknown EC20 call: ${id}`);
    return selectCall(db, id)!;
  });
}

/**
 * 回填通话号码（P1-S3a）：+CLIP 常在 RING 之后到达，行先以「未知」落库。
 * 与 createEc20Call 同一归一出处（normalizePhoneNumber；纯字母原样保留）。
 * 未知 id fail-loud；空号码拒绝（绝不把行清成空串）。
 */
export function updateEc20CallNumber(
  callId: number,
  number: string,
  dbPath?: string,
): Ec20CallRow {
  const id = assertPositiveInt(callId, 'callId');
  const raw = typeof number === 'string' ? number.trim() : '';
  if (!raw) throw new Ec20StoreError('EC20 call number is required');
  const normalized = normalizePhoneNumber(raw) || raw;
  return withDb(dbPath, (db) => {
    const res = db.prepare('UPDATE calls SET number = ? WHERE id = ?').run(normalized, id);
    if (res.changes === 0) throw new Ec20StoreError(`unknown EC20 call: ${id}`);
    return selectCall(db, id)!;
  });
}

/**
 * 当前活动通话（ringing/active），按设备隔离、取最新一行。
 * 旧行 call_status IS NULL 天然不命中（兼容，不回填）。
 */
export function findActiveEc20Call(imei: string, dbPath?: string): Ec20CallRow | null {
  const deviceId = ec20DeviceId(imei);
  return withDb(
    dbPath,
    (db) =>
      (db
        .prepare(
          `SELECT ${CALL_COLUMNS} FROM calls
           WHERE device_id = ? AND call_status IN ('ringing', 'active')
           ORDER BY id DESC LIMIT 1`,
        )
        .get(deviceId) as Ec20CallRow | undefined) ?? null,
  );
}

/**
 * 崩溃对账读数口（P1-4）：所有 EC20 设备的非终态通话行（ringing/active）。
 * 只认 `device_id LIKE 'ec20:%'`——旧 ADB 行 call_status IS NULL 天然不命中。
 * 返回按 id 升序，便于启动日志稳定。
 */
export function listNonTerminalEc20Calls(dbPath?: string): Ec20CallRow[] {
  return withDb(
    dbPath,
    (db) =>
      db
        .prepare(
          `SELECT ${CALL_COLUMNS} FROM calls
           WHERE device_id LIKE 'ec20:%' AND call_status IN ('ringing', 'active')
           ORDER BY id ASC`,
        )
        .all() as Ec20CallRow[],
  );
}