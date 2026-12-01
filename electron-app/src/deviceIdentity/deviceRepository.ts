/**
 * 物理设备仓储（T2，依据设计方案 §4.1/§4.2/§9）。
 *
 * 只管 devices / device_transports / device_sync_state 三张新表的持久化，
 * 是本仓唯一直接写这三张表的模块（“一件事一个出处”）；
 * 别名收敛（T9a）后本文件另管 device_names 的两处触达（均为此前既有的例外口径）：
 * clearLegacyDeviceNames 的清理删除 + setDeviceAlias 的 iOS udid 兜底写
 * （database.js 反向依赖 deviceIdentity 做读委托，这里不能再 import 它，否则 ESM 环）。
 *  - DDL 在 src/database.js 的 initDb() 内幂等追加；
 *  - 发现/识别（adb 指纹、canonical 解析）在 identity.ts / adbDiscovery.ts；
 *  - 业务表（calls/sms/…）的 canonical 化在 T5，本文件不碰。
 *
 * 连接约定与 src/db/caseService.ts 一致：默认走 src/db/connection.ts 的
 * userData 生产库（setTestDbPath 注入临时库用于测试），每次操作新开连接、
 * 用完即关；调用方也可显式传 dbPath。merge/split 在 db.transaction 内执行。
 *
 * 时间戳沿用 caseService 新代码的 ISO 串惯例（new Date().toISOString()）。
 */
import { openDb, type DB } from '../db/connection';
// IdentitySource / IdentityConfidence / TransportKind 复用 identity.ts 的定义，
// 不在此重复声明，避免 barrel（index.ts 双 export *）出口名称冲突。
import {
  isCanonicalId,
  sentinelToNull,
  type IdentitySource,
  type IdentityConfidence,
  type TransportKind,
} from './identity';
// 2026-12-01 法院签收回执卡：本机号码归一/手机号形态判定单一出处。
// 法院身份核验（checkSdryxx）用接收设备真实号码后 4 位，serial 必须被拒绝。
import { looksLikeMobile, normalizeOwnPhone } from '../phoneNumber';
// 2026-12-01 法院签收回执 v2（A1）：双号清洗/去重/上限的唯一纯函数出处
// （normalizeOwnPhone 之上再按输入序去重，最多 2 个）。
import { collectOwnPhoneNumbers } from '../devicePhoneNumbers';

// ---------------------------------------------------------------------------
// 行类型与对外接口
// ---------------------------------------------------------------------------

/** 选路偏好（D1：默认 USB > WiFi-mDNS > WiFi-IP；可强制） */
export type RoutePreference = 'usb-first' | 'usb-only' | 'wireless-only';

/** devices 表行 */
export interface DeviceRow {
  canonical_id: string;
  display_name: string | null;
  own_number: string | null;
  /** 2026-12-01 v2：第二张 SIM 的本机号码（A1；写面 setOwnNumbers）。 */
  own_number2: string | null;
  identity_source: IdentitySource | null;
  confidence: IdentityConfidence | null;
  fingerprint_json: string | null;
  identity_epoch: number;
  route_preference: RoutePreference;
  created_at: string | null;
  updated_at: string | null;
  last_seen_at: string | null;
}

/**
 * fingerprint_json 的结构：历次见过的序列号 / android_id 集合（幂等并集）
 * 与最近一次的展示字段。updateFingerprint 合并历史，绝不整体覆盖。
 */
export interface FingerprintHistory {
  serialnos: string[];
  androidIds: string[];
  manufacturer: string | null;
  model: string | null;
}

export type TransportState = 'online' | 'offline' | 'pending';

/** device_transports 表行 */
export interface TransportRow {
  transport_serial: string;
  canonical_id: string;
  kind: TransportKind | null;
  endpoint: string | null;
  state: TransportState | null;
  first_seen_at: string | null;
  last_seen_at: string | null;
}

/** device_sync_state 表行 */
export interface SyncStateRow {
  canonical_id: string;
  data_type: string;
  last_android_id: number | null;
  last_tick_at: string | null;
  completed_at: string | null;
  /** T7a-sync-cursor：本类已采到的设备原始 date 最大值（epoch ms）；NULL = 尚无水位 */
  last_max_date: number | null;
}

export interface UpsertDeviceInput {
  displayName?: string | null;
  ownNumber?: string | null;
  identitySource?: IdentitySource | null;
  confidence?: IdentityConfidence | null;
  /** 新建时的选路偏好；已存在的设备不会被 upsert 改掉（用 setRoutePreference） */
  routePreference?: RoutePreference | null;
}

export interface UpsertSyncStateInput {
  /** 给号则与存量取 max（游标只进不退）；undefined/null 保持原值 */
  lastAndroidId?: number | null;
  /** 给值则刷新本次轮询时间；不传保持原值 */
  tick?: boolean;
  /** true 记完成时间；false 清空完成时间（重新全量场景，当前阶段不会用到） */
  completed?: boolean;
  /**
   * T7a-sync-cursor：设备原始 date 水位（epoch ms）。非负整数才入库，其余归一 null；
   * 与存量合并**只进不退**（incoming null 保留存量、存量 null 取 incoming、都非空取大者），
   * 见 upsertSyncState 的 last_max_date CASE（不能用标量 MAX，NULL 会吞整行）。
   */
  lastMaxDate?: number | null;
}

export interface MergeDevicesResult {
  /** 从 source 改指到 target 的 transport 行数（重复执行、source 已不存在时为 0） */
  repointedTransports: number;
  /** 是否实际执行了合并（source 行存在）；false 表示幂等空转 */
  merged: boolean;
}

export interface SplitDeviceResult {
  canonicalId: string;
  created: boolean;
  repointedTransport: string;
}

const ROUTE_PREFERENCES: readonly RoutePreference[] = ['usb-first', 'usb-only', 'wireless-only'];
const TRANSPORT_STATES: readonly TransportState[] = ['online', 'offline', 'pending'];

function nowIso(): string {
  return new Date().toISOString();
}

/** 与 identity.sentinelToNull 同一口径，仓储层写入前兜底一次 */
function cleanText(value: string | null | undefined): string | null {
  return sentinelToNull(value ?? null);
}

// ---------------------------------------------------------------------------
// fingerprint_json 合并（序列号/android_id 见过的集合，幂等并集）
// ---------------------------------------------------------------------------

function parseFingerprintHistory(raw: string | null | undefined): FingerprintHistory {
  if (raw) {
    try {
      const obj = JSON.parse(raw) as Partial<FingerprintHistory>;
      return {
        serialnos: Array.isArray(obj.serialnos) ? obj.serialnos.filter((s) => typeof s === 'string') : [],
        androidIds: Array.isArray(obj.androidIds) ? obj.androidIds.filter((s) => typeof s === 'string') : [],
        manufacturer: typeof obj.manufacturer === 'string' ? obj.manufacturer : null,
        model: typeof obj.model === 'string' ? obj.model : null,
      };
    } catch {
      // 旧/脏 JSON：当作空历史重新累积，绝不因解析失败阻断识别写入
    }
  }
  return { serialnos: [], androidIds: [], manufacturer: null, model: null };
}

export interface FingerprintSample {
  serialno?: string | null;
  androidId?: string | null;
  manufacturer?: string | null;
  model?: string | null;
}

function mergeFingerprintHistory(prev: FingerprintHistory, sample: FingerprintSample): FingerprintHistory {
  const serialnos = new Set(prev.serialnos);
  const androidIds = new Set(prev.androidIds);
  const serial = cleanText(sample.serialno);
  const androidId = cleanText(sample.androidId);
  if (serial) serialnos.add(serial);
  if (androidId) androidIds.add(androidId);
  // 集合稳定排序，保证同指纹连写两次 JSON 字节级一致（幂等、好测、好 diff）
  return {
    serialnos: [...serialnos].sort(),
    androidIds: [...androidIds].sort(),
    manufacturer: cleanText(sample.manufacturer) ?? prev.manufacturer,
    model: cleanText(sample.model) ?? prev.model,
  };
}

// ---------------------------------------------------------------------------
// devices
// ---------------------------------------------------------------------------

/**
 * 插入或更新物理设备行（幂等）。
 * 更新语义（与案件服务 upsert 同风格）：
 *  - display_name / own_number / identity_source / confidence 仅当入参非 null
 *    时覆盖（传 undefined 表示“本次没这信息”，不清空存量）；
 *  - identity_epoch 不在这里改（纪元推进只走 bumpEpoch，避免识别抖动回退）；
 *  - route_preference 只在新建时落默认/入参，存量改偏好走 setRoutePreference；
 *  - last_seen_at 仅新建时初始化，在线心跳走 touchSeen。
 */
export function upsertDevice(canonicalId: string, input: UpsertDeviceInput = {}, dbPath?: string): DeviceRow {
  const id = cleanText(canonicalId);
  if (!id) throw new Error('upsertDevice: canonicalId 不能为空');
  const displayName = cleanText(input.displayName ?? null);
  const ownNumber = cleanText(input.ownNumber ?? null);
  const source = input.identitySource === undefined ? undefined : cleanText(input.identitySource);
  const confidence = input.confidence === undefined ? undefined : cleanText(input.confidence);
  const route = input.routePreference ?? 'usb-first';
  if (!ROUTE_PREFERENCES.includes(route)) {
    throw new Error(`upsertDevice: 非法 route_preference：${String(route)}`);
  }

  const db = openDb(dbPath);
  try {
    const now = nowIso();
    db.prepare(
      `INSERT INTO devices
         (canonical_id, display_name, own_number, identity_source, confidence,
          identity_epoch, route_preference, created_at, updated_at, last_seen_at)
       VALUES (@canonical_id, @display_name, @own_number, @identity_source, @confidence,
               0, @route_preference, @now, @now, @now)
       ON CONFLICT(canonical_id) DO UPDATE SET
         display_name    = COALESCE(excluded.display_name, devices.display_name),
         own_number      = COALESCE(excluded.own_number, devices.own_number),
         identity_source = COALESCE(excluded.identity_source, devices.identity_source),
         confidence      = COALESCE(excluded.confidence, devices.confidence),
         updated_at      = @now`,
    ).run({
      canonical_id: id,
      // undefined 不绑定参数 → 走 COALESCE 保留存量；null 是合法“显式清空”（当前调用方不用）
      display_name: displayName ?? undefined,
      own_number: ownNumber ?? undefined,
      identity_source: source ?? undefined,
      confidence: confidence ?? undefined,
      route_preference: route,
      now,
    });
    return getDeviceOrThrow(db, id);
  } finally {
    db.close();
  }
}

function getDeviceOrThrow(db: DB, canonicalId: string): DeviceRow {
  const row = db.prepare('SELECT * FROM devices WHERE canonical_id = ?').get(canonicalId) as DeviceRow | undefined;
  if (!row) throw new Error(`设备行不存在：${canonicalId}`);
  return row;
}

export function getDevice(canonicalId: string, dbPath?: string): DeviceRow | null {
  const id = cleanText(canonicalId);
  if (!id) return null;
  const db = openDb(dbPath);
  try {
    return (db.prepare('SELECT * FROM devices WHERE canonical_id = ?').get(id) as DeviceRow | undefined) ?? null;
  } finally {
    db.close();
  }
}

/** 列表按最近见到的设备在前（last_seen_at 为空的垫底），同序按 canonical_id 稳定 */
export function listDevices(dbPath?: string): DeviceRow[] {
  const db = openDb(dbPath);
  try {
    return db
      .prepare(
        `SELECT * FROM devices
         ORDER BY (last_seen_at IS NULL), last_seen_at DESC, canonical_id ASC`,
      )
      .all() as DeviceRow[];
  } finally {
    db.close();
  }
}

/**
 * 把本次指纹并入 fingerprint_json 的历史集合（serialnos / androidIds 幂等并集，
 * 同指纹连写两次集合不膨胀、JSON 不变），并刷新最近 manufacturer/model。
 * 设备行必须已由 upsertDevice 建立；不存在返回 null（不隐式建设备，
 * 避免 conflict 指纹先落了半截身份）。
 */
export function updateFingerprint(
  canonicalId: string,
  sample: FingerprintSample,
  dbPath?: string,
): DeviceRow | null {
  const id = cleanText(canonicalId);
  if (!id) return null;
  const db = openDb(dbPath);
  try {
    const existing = (db.prepare('SELECT fingerprint_json FROM devices WHERE canonical_id = ?').get(id) as
      | { fingerprint_json: string | null }
      | undefined) ?? null;
    if (!existing) return null;
    const merged = mergeFingerprintHistory(parseFingerprintHistory(existing.fingerprint_json), sample);
    db.prepare('UPDATE devices SET fingerprint_json = ?, updated_at = ? WHERE canonical_id = ?').run(
      JSON.stringify(merged),
      nowIso(),
      id,
    );
    return getDeviceOrThrow(db, id);
  } finally {
    db.close();
  }
}

/**
 * 推进身份纪元（D3：恢复出厂后 android_id/_id 体系重置）。
 * 单调递增：nextEpoch 小于当前值时不回退，返回最终生效值。
 */
export function bumpEpoch(canonicalId: string, nextEpoch: number, dbPath?: string): number {
  const id = cleanText(canonicalId);
  if (!id) throw new Error('bumpEpoch: canonicalId 不能为空');
  const target = Number.isInteger(nextEpoch) && nextEpoch >= 0 ? nextEpoch : 0;
  const db = openDb(dbPath);
  try {
    const res = db
      .prepare(
        `UPDATE devices SET identity_epoch = MAX(identity_epoch, ?), updated_at = ?
         WHERE canonical_id = ?`,
      )
      .run(target, nowIso(), id);
    if (res.changes === 0) throw new Error(`bumpEpoch: 设备行不存在：${id}`);
    return (getDeviceOrThrow(db, id)).identity_epoch;
  } finally {
    db.close();
  }
}

export function setRoutePreference(
  canonicalId: string,
  preference: RoutePreference,
  dbPath?: string,
): DeviceRow {
  const id = cleanText(canonicalId);
  if (!id) throw new Error('setRoutePreference: canonicalId 不能为空');
  if (!ROUTE_PREFERENCES.includes(preference)) {
    throw new Error(`setRoutePreference: 非法 route_preference：${String(preference)}`);
  }
  const db = openDb(dbPath);
  try {
    const res = db
      .prepare('UPDATE devices SET route_preference = ?, updated_at = ? WHERE canonical_id = ?')
      .run(preference, nowIso(), id);
    if (res.changes === 0) throw new Error(`setRoutePreference: 设备行不存在：${id}`);
    return getDeviceOrThrow(db, id);
  } finally {
    db.close();
  }
}

/**
 * 设置/清空设备别名（T11-B1：别名唯一真源 = devices.display_name）。
 * upsertDevice 的 COALESCE 语义无法清空字段（T2 评审遗留），故显式 UPDATE：
 *  - displayName=null（或纯空白/哨兵值，经 cleanText 归 null）→ 清空，
 *    展示回落到型号兜底链（deviceLabels.displayNameFromRow，与
 *    transportRegistry.displayNameOf 同一出处）；
 *  - 非法 canonical id 直接拒绝（false），绝不写入；
 *  - 返回是否命中设备行（false = 未命中或拒绝，调用方决定报错文案）。
 */
export function setDisplayName(
  canonicalId: string,
  displayName: string | null,
  dbPath?: string,
): boolean {
  const id = cleanText(canonicalId);
  if (!id || !isCanonicalId(id)) return false;
  const name = cleanText(displayName);
  const db = openDb(dbPath);
  try {
    return db
      .prepare('UPDATE devices SET display_name = ?, updated_at = ? WHERE canonical_id = ?')
      .run(name, nowIso(), id).changes > 0;
  } finally {
    db.close();
  }
}

/**
 * 本机号码写入结果（2026-12-01 法院签收回执 v2；任务书 §3.2）：
 * primary = own_number，secondary = own_number2。写口不新增号码表、
 * 不写 settings KV（单一落点 devices）。
 */
export type SetOwnNumbersResult =
  | { ok: true; canonicalId: string; primary: string | null; secondary: string | null }
  | { ok: false; error: string };

/**
 * 归一单个可选号码：null/undefined/空白 → null；非字符串或非法形态 → 结构化错误。
 * 校验与落库分离：setOwnNumbers 先校验两号再写，任一非法两号都不动。
 */
function normalizeOptionalOwnPhone(
  raw: unknown,
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: '本机号码必须是字符串' };
  if (raw.trim() === '') return { ok: true, value: null };
  const phone = normalizeOwnPhone(raw);
  if (!phone) {
    return {
      ok: false,
      error: '本机号码格式不正确（允许数字、开头的 +、空格/横线/括号，3–20 位）',
    };
  }
  return { ok: true, value: phone };
}

/**
 * 设置/清空设备双卡本机号码（2026-12-01 法院签收回执 v2 / A1；任务书 §3.2）。
 *
 * `key` 可为 canonical id（android:/anon:）或 transport serial（sms.device_id 的
 * 实际形态）——serial 先经 device_transports 映射到 canonical。只写
 * `devices.own_number` / `devices.own_number2`；不新增号码表、不写 settings KV。
 *
 *  - `primary/secondary = null | ''` → **清空**对应号（UI「清空」入口）；
 *  - `undefined` → 本次不改该号；
 *  - 非空值必须过 normalizeOwnPhone，任一非法 → 结构化错误且**两号都不写**；
 *  - 未映射到 canonical / 设备行不存在 → 结构化错误，绝不静默失败。
 * DB 异常沿用本文件既有写操作风格向上抛（由 IPC 层隔离）。
 */
export function setOwnNumbers(
  key: string,
  primary: string | null | undefined,
  secondary: string | null | undefined,
  dbPath?: string,
): SetOwnNumbersResult {
  const input = cleanText(key);
  if (!input) return { ok: false, error: '设备标识不能为空' };

  let canonicalId = isCanonicalId(input) ? input : null;
  if (!canonicalId) {
    canonicalId = getCanonicalByTransport(input, dbPath)?.canonicalId ?? null;
  }
  if (!canonicalId) return { ok: false, error: `未找到设备：${input}` };

  const primaryCheck = normalizeOptionalOwnPhone(primary);
  if (!primaryCheck.ok) return { ok: false, error: `主号：${primaryCheck.error}` };
  const secondaryCheck = normalizeOptionalOwnPhone(secondary);
  if (!secondaryCheck.ok) return { ok: false, error: `副号：${secondaryCheck.error}` };

  const sets: string[] = ['updated_at = ?'];
  const params: Array<string | null> = [nowIso()];
  if (primary !== undefined) {
    sets.push('own_number = ?');
    params.push(primaryCheck.value);
  }
  if (secondary !== undefined) {
    sets.push('own_number2 = ?');
    params.push(secondaryCheck.value);
  }
  params.push(canonicalId);

  const db = openDb(dbPath);
  try {
    const changes = db
      .prepare(`UPDATE devices SET ${sets.join(', ')} WHERE canonical_id = ?`)
      .run(...params).changes;
    if (changes === 0) return { ok: false, error: `设备行不存在：${canonicalId}` };
    const row = db
      .prepare('SELECT own_number, own_number2 FROM devices WHERE canonical_id = ?')
      .get(canonicalId) as Pick<DeviceRow, 'own_number' | 'own_number2'> | undefined;
    return {
      ok: true,
      canonicalId,
      primary: row?.own_number ?? null,
      secondary: row?.own_number2 ?? null,
    };
  } finally {
    db.close();
  }
}

/** 双号兜底结果：device = 命中的设备行；numbers = 主→副顺序的合法号码（≤2）。 */
export interface DeviceWithOwnNumbers {
  device: DeviceRow;
  numbers: string[];
}

/**
 * 取首个「主号或副号至少一个合法」的设备（A1 双号兜底；批量无 sms 设备时用）。
 * 号码按主→副顺序清洗去重（collectOwnPhoneNumbers，最多 2 个）；脏值跳过；
 * 设备行顺序按最近见到的优先。没有可用设备 → null。
 */
export function findDeviceWithOwnNumbers(dbPath?: string): DeviceWithOwnNumbers | null {
  const db = openDb(dbPath);
  try {
    const rows = db
      .prepare(
        `SELECT * FROM devices
          WHERE (own_number IS NOT NULL AND TRIM(own_number) <> '')
             OR (own_number2 IS NOT NULL AND TRIM(own_number2) <> '')
          ORDER BY (last_seen_at IS NULL), last_seen_at DESC, canonical_id ASC`,
      )
      .all() as DeviceRow[];
    for (const row of rows) {
      const numbers = collectOwnPhoneNumbers([row.own_number, row.own_number2], 2);
      if (numbers.length > 0) return { device: row, numbers };
    }
    return null;
  } finally {
    db.close();
  }
}

/**
 * 启动回填（幂等，2026-12-01 卡；任务书 §3.2）：
 * 遍历旧 `device_names`，若 display_name 通过手机号形态校验（looksLikeMobile），
 * 且其 transport 映射到的 canonical 的 `devices.own_number` 为空，则回填。
 *
 * 三星当前唯一候选 `15580082668` 由此进入 devices.own_number；之后用户改名也不丢
 * （own_number 与 display_name 解耦）。回填只填空值，绝不覆盖用户已配置号码。
 * 放在 runPostSchemaMigrations（窗口创建后）而非 initDb 重 IO 段。
 * 返回实际更新行数（首跑后恒 0）。
 */
export function backfillOwnNumbersFromDisplayNames(dbPath?: string): number {
  const db = openDb(dbPath);
  try {
    const rows = db
      .prepare(
        `SELECT dn.serial AS serial, dn.display_name AS display_name,
                dt.canonical_id AS canonical_id, d.own_number AS own_number
           FROM device_names dn
           JOIN device_transports dt ON dt.transport_serial = dn.serial
           JOIN devices d ON d.canonical_id = dt.canonical_id`,
      )
      .all() as Array<{
      serial: string;
      display_name: string | null;
      canonical_id: string;
      own_number: string | null;
    }>;
    const update = db.prepare(
      `UPDATE devices SET own_number = ?, updated_at = ?
        WHERE canonical_id = ? AND (own_number IS NULL OR TRIM(own_number) = '')`,
    );
    let changed = 0;
    const tx = db.transaction(() => {
      for (const row of rows) {
        if (normalizeOwnPhone(row.own_number)) continue;
        if (!looksLikeMobile(row.display_name)) continue;
        const phone = normalizeOwnPhone(row.display_name);
        if (!phone) continue;
        changed += update.run(phone, nowIso(), row.canonical_id).changes;
      }
    });
    tx();
    if (changed > 0) {
      console.log(`[DB] devices.own_number 回填：${changed} 台（来源 device_names 手机号形态别名）`);
    }
    return changed;
  } finally {
    db.close();
  }
}

/**
 * 清空/改设置别名后，同步清理该 canonical 名下已落库的旧 device_names 行，
 * 防止 src/database.js initDb 的 T11-B1 种子迁移（每次启动都跑、
 * `WHERE display_name IS NULL` 且经 transport 关联有名即回填）把用户
 * “恢复默认”清掉的旧别名在下次启动回灌复活（T11-R1）。
 *
 * 覆盖面调查结论：同址折叠落选成员名只活在 transportRegistry 的内存
 * aliases（RuntimeGroup.members / serviceAliases，不落任何表），且种子
 * JOIN 条件为 `dt.transport_serial = dn.serial` ⇒ 能参与回灌的旧键必然
 * 已落为 device_transports 行，**仅 transport_serial 即可覆盖落库旧键**；
 * 落选成员名对应的 device_names 行永不匹配种子 JOIN，属惰性残留，不清。
 *
 * canonicalId 非法 / 设备行不存在 → 返回 false，不抛；本函数只删不改
 * devices 行，DB 异常沿用本文件既有写操作风格向上抛（由 IPC 层隔离）。
 */
export function clearLegacyDeviceNames(canonicalId: string, dbPath?: string): boolean {
  const id = cleanText(canonicalId);
  if (!id || !isCanonicalId(id)) return false;
  const db = openDb(dbPath);
  try {
    const dev = db.prepare('SELECT 1 FROM devices WHERE canonical_id = ?').get(id);
    if (!dev) return false;
    db.prepare(
      `DELETE FROM device_names
       WHERE serial IN (SELECT transport_serial FROM device_transports WHERE canonical_id = ?)`,
    ).run(id);
    return true;
  } finally {
    db.close();
  }
}

/**
 * canonical 别名写入唯一出处（T9a）：写 devices.display_name → 清该 canonical
 * 名下旧 device_names 行（防 initDb 种子迁移回灌，T11-R1）的固定组合。
 * `device:setDisplayName` IPC 与 setDeviceAlias 的 mapped 分支共用本函数，
 * 禁止两处各写一遍。
 *  - setDisplayName 未命中（canonical 非法 / 设备行不存在）→ false，且不清旧表；
 *  - 清理失败隔离：不影响本次写入结果，只告警（口径原样来自旧 main.js handler）。
 */
export function applyDisplayNameCanonical(
  canonicalId: string,
  displayName: string | null,
  dbPath?: string,
): boolean {
  if (!setDisplayName(canonicalId, displayName, dbPath)) return false;
  try {
    if (!clearLegacyDeviceNames(canonicalId, dbPath)) {
      console.warn(
        '[applyDisplayNameCanonical] 清理旧 device_names 未命中设备行（异常？），别名可能在下次启动被种子迁移回灌:',
        String(canonicalId),
      );
    }
  } catch (error) {
    console.warn(
      '[applyDisplayNameCanonical] 清理旧 device_names 失败，别名可能在下次启动被种子迁移回灌:',
      (error as Error | undefined)?.message ?? error,
    );
  }
  return true;
}

/** setDeviceAlias 返回值（与旧 setDeviceName IPC 返回形状一致，前端契约不变） */
export interface SetDeviceAliasResult {
  success: true;
}

/**
 * 旧 device_names 原样写（setDeviceAlias 的 udid 兜底分支专用）：
 * SQL 与语义逐字对齐 src/database.js setDeviceName —— INSERT OR REPLACE、
 * 键与名字都不 trim、undefined/null 原样传入（undefined 绑定会抛，旧行为相同）。
 * 不 import database.js：后者已反向委托 resolveDeviceLabel（ESM 环规避）。
 */
function setLegacyDeviceNameRow(
  serial: string,
  displayName: string | null | undefined,
  dbPath?: string,
): void {
  const db = openDb(dbPath);
  try {
    db.prepare('INSERT OR REPLACE INTO device_names (serial, display_name) VALUES (?, ?)').run(
      serial,
      displayName as string | null,
    );
  } finally {
    db.close();
  }
}

/**
 * T9a 别名写入收敛——所有别名的唯一写出口（setDeviceName IPC 一行转发到此）。
 * 两条路径（James 裁决，勿扩大）：
 *  1. key 能经 device_transports 映射到 canonical（Android serial / ip:port）
 *     → 只写 devices.display_name（别名唯一真源）并清同名旧 device_names 行，
 *     **停双写**；名的归一口径与旧双写一致：非字符串/trim 后空串 → null（清空）；
 *  2. key 未命中映射（iOS udid 等，identity 体系暂无 ios: canonical 族）
 *     → 照旧写 device_names 表（有据例外：App.vue 存在 setDeviceName(row.udid,…)
 *     活调用，全停写会回归 iOS 命名；读侧由 resolveDeviceLabel 第三级兜底）。
 * 新表读/写失败 → 退回旧表写路径并告警（保持旧 handler「新表失败绝不阻断
 * 旧命名路径」的容错）。恒返回 { success: true }（含空键：照旧原样写旧表，
 * 语义与旧实现一致，不顺手优化）。
 */
export function setDeviceAlias(
  key: string,
  displayName: string | null | undefined,
  dbPath?: string,
): SetDeviceAliasResult {
  try {
    if (typeof key === 'string' && key.trim()) {
      const mapped = getCanonicalByTransport(key.trim(), dbPath);
      if (mapped) {
        const name = typeof displayName === 'string' ? displayName.trim() || null : null;
        if (!applyDisplayNameCanonical(mapped.canonicalId, name, dbPath)) {
          // D1（T9a 评审）：映射命中但 devices 行恰被删（changes=0）/ transports
          // 里存了非 canonical 的脏值——此处的 false 不可能是入参校验拒绝
          //（canonicalId 取自表内、name 已归一为 string|null；校验拒绝只存在于
          // device:setDisplayName handler 的报错分支），即行缺失竞态一类。
          // 与下方降级 catch 同口径：退旧表写（raw 透传），名字不许静默丢失。
          console.warn(
            '[setDeviceAlias] canonical 行缺失，退旧表写:',
            mapped.canonicalId,
          );
          setLegacyDeviceNameRow(key, displayName, dbPath);
        }
        return { success: true };
      }
    }
  } catch (error) {
    // 新表侧失败不阻断命名（旧双写 catch 同口径）；退化为旧表写
    console.warn(
      '[setDeviceAlias] canonical 侧写入失败，退化为旧 device_names 写:',
      (error as Error | undefined)?.message ?? error,
    );
  }
  setLegacyDeviceNameRow(key, displayName, dbPath);
  return { success: true };
}

/** 在线心跳：刷新 last_seen_at（设备行不存在返回 false，不隐式建设备） */
export function touchSeen(canonicalId: string, dbPath?: string): boolean {
  const id = cleanText(canonicalId);
  if (!id) return false;
  const db = openDb(dbPath);
  try {
    return db
      .prepare('UPDATE devices SET last_seen_at = ? WHERE canonical_id = ?')
      .run(nowIso(), id).changes > 0;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// device_transports
// ---------------------------------------------------------------------------

/**
 * 登记一条通道（幂等）。同 transport_serial 重复不新增行：
 * 只刷新 state / endpoint / last_seen_at；first_seen_at 与 canonical_id 不动
 * （canonical 改指只允许走 mergeDevices/splitDevice 这类显式原语）。
 */
export function upsertTransport(
  serial: string,
  canonicalId: string,
  kind: TransportKind,
  endpoint: string | null,
  state: TransportState,
  dbPath?: string,
): TransportRow {
  const transportSerial = cleanText(serial);
  const canonical = cleanText(canonicalId);
  if (!transportSerial) throw new Error('upsertTransport: serial 不能为空');
  if (!canonical) throw new Error('upsertTransport: canonicalId 不能为空');
  if (!TRANSPORT_STATES.includes(state)) {
    throw new Error(`upsertTransport: 非法 state：${String(state)}`);
  }
  const db = openDb(dbPath);
  try {
    const now = nowIso();
    db.prepare(
      `INSERT INTO device_transports
         (transport_serial, canonical_id, kind, endpoint, state, first_seen_at, last_seen_at)
       VALUES (@serial, @canonical, @kind, @endpoint, @state, @now, @now)
       ON CONFLICT(transport_serial) DO UPDATE SET
         state        = excluded.state,
         endpoint     = excluded.endpoint,
         last_seen_at = excluded.last_seen_at`,
    ).run({ serial: transportSerial, canonical, kind, endpoint: endpoint ?? null, state, now });
    const row = db
      .prepare('SELECT * FROM device_transports WHERE transport_serial = ?')
      .get(transportSerial) as TransportRow;
    return row;
  } finally {
    db.close();
  }
}

/**
 * 把 canonicalId 名下**不在** onlineSerials 里的在线/挂起通道标 offline。
 * 只影响该 canonical，绝不误伤别的设备；已经 offline 的行不刷新时间
 * （last_seen_at 表示“最后一次见到在线”，离线扫描不应把它往后推）。
 * 返回改标行数。
 */
export function markTransportsOfflineExcept(
  canonicalId: string,
  onlineSerials: readonly string[],
  dbPath?: string,
): number {
  const canonical = cleanText(canonicalId);
  if (!canonical) return 0;
  const online = new Set(onlineSerials.map((s) => s?.trim()).filter(Boolean) as string[]);
  const db = openDb(dbPath);
  try {
    const rows = db
      .prepare(
        `SELECT transport_serial FROM device_transports
         WHERE canonical_id = ? AND state IN ('online','pending')`,
      )
      .all(canonical) as Array<{ transport_serial: string }>;
    const stmt = db.prepare(
      'UPDATE device_transports SET state = ? WHERE transport_serial = ?',
    );
    let changed = 0;
    const tx = db.transaction((targets: Array<{ transport_serial: string }>) => {
      for (const r of targets) {
        if (!online.has(r.transport_serial)) {
          changed += stmt.run('offline', r.transport_serial).changes;
        }
      }
    });
    tx(rows);
    return changed;
  } finally {
    db.close();
  }
}

/** 列通道；不传 canonicalId 列全部。排序：设备 id → 在线在前 → first_seen 新者在前 */
export function listTransports(canonicalId?: string | null, dbPath?: string): TransportRow[] {
  const db = openDb(dbPath);
  try {
    if (canonicalId == null || cleanText(canonicalId) === null) {
      return db
        .prepare(
          `SELECT * FROM device_transports
           ORDER BY canonical_id ASC,
                    CASE state WHEN 'online' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
                    first_seen_at DESC`,
        )
        .all() as TransportRow[];
    }
    return db
      .prepare(
        `SELECT * FROM device_transports WHERE canonical_id = ?
         ORDER BY CASE state WHEN 'online' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
                  first_seen_at DESC`,
      )
      .all(cleanText(canonicalId)) as TransportRow[];
  } finally {
    db.close();
  }
}

/** transport serial → canonical id（含行）；通道未登记返回 null */
export function getCanonicalByTransport(
  serial: string,
  dbPath?: string,
): { canonicalId: string; transport: TransportRow } | null {
  const transportSerial = cleanText(serial);
  if (!transportSerial) return null;
  const db = openDb(dbPath);
  try {
    const row = db
      .prepare('SELECT * FROM device_transports WHERE transport_serial = ?')
      .get(transportSerial) as TransportRow | undefined;
    return row ? { canonicalId: row.canonical_id, transport: row } : null;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// device_sync_state（同步水位，按 canonical 记账；设计方案 §9 第 5 条）
// ---------------------------------------------------------------------------

export function getSyncState(
  canonicalId: string,
  dataType: string,
  dbPath?: string,
): SyncStateRow | null {
  const canonical = cleanText(canonicalId);
  const type = cleanText(dataType);
  if (!canonical || !type) return null;
  const db = openDb(dbPath);
  try {
    return (
      (db
        .prepare('SELECT * FROM device_sync_state WHERE canonical_id = ? AND data_type = ?')
        .get(canonical, type) as SyncStateRow | undefined) ?? null
    );
  } finally {
    db.close();
  }
}

/**
 * upsert 同步水位（幂等）：
 *  - last_android_id 与存量取 MAX（游标只进不退；恢复出厂由 epoch 隔离，
 *    不在此处做回退）；
 *  - tick=true 刷新 last_tick_at；completed=true 落 completed_at、
 *    completed=false 清空；不传则保持原值；
 *  - last_max_date（T7a date 水位）只进不退：incoming NULL 保留存量、存量 NULL
 *    取 incoming、都非 NULL 取大者（CASE 分支显式判 NULL——SQLite 标量
 *    MAX(a,b) 任一 NULL 即整体 NULL，不可用于本列）。
 */
export function upsertSyncState(
  canonicalId: string,
  dataType: string,
  input: UpsertSyncStateInput = {},
  dbPath?: string,
): SyncStateRow {
  const canonical = cleanText(canonicalId);
  const type = cleanText(dataType);
  if (!canonical || !type) throw new Error('upsertSyncState: canonicalId / dataType 不能为空');
  const incomingId =
    input.lastAndroidId === undefined || input.lastAndroidId === null
      ? null
      : Number.isInteger(input.lastAndroidId) && input.lastAndroidId >= 0
        ? input.lastAndroidId
        : null;
  // T7a-sync-cursor：last_max_date 输入归一与 lastAndroidId 同式
  const incomingMaxDate =
    input.lastMaxDate === undefined || input.lastMaxDate === null
      ? null
      : Number.isInteger(input.lastMaxDate) && input.lastMaxDate >= 0
        ? input.lastMaxDate
        : null;
  const tickAt = input.tick ? nowIso() : null;
  let completedAt: string | null;
  if (input.completed === true) completedAt = nowIso();
  else if (input.completed === false) completedAt = ''; // '' 经 COALESCE/NULLIF 清空
  else completedAt = null;

  const db = openDb(dbPath);
  try {
    db.prepare(
      `INSERT INTO device_sync_state
         (canonical_id, data_type, last_android_id, last_tick_at, completed_at, last_max_date)
       VALUES (@canonical, @type, @last_id, @tick_at, @completed_at, @max_date)
       ON CONFLICT(canonical_id, data_type) DO UPDATE SET
         last_android_id = MAX(device_sync_state.last_android_id, excluded.last_android_id),
         last_tick_at    = COALESCE(excluded.last_tick_at, device_sync_state.last_tick_at),
         completed_at    = CASE excluded.completed_at
                             WHEN '' THEN NULL
                             ELSE COALESCE(excluded.completed_at, device_sync_state.completed_at)
                           END,
         last_max_date   = CASE
                             WHEN excluded.last_max_date IS NULL THEN device_sync_state.last_max_date
                             WHEN device_sync_state.last_max_date IS NULL THEN excluded.last_max_date
                             ELSE MAX(device_sync_state.last_max_date, excluded.last_max_date)
                           END`,
    ).run({
      canonical,
      type,
      last_id: incomingId,
      tick_at: tickAt,
      completed_at: completedAt,
      max_date: incomingMaxDate,
    });
    return getSyncStateOrThrow(db, canonical, type);
  } finally {
    db.close();
  }
}

/**
 * L-A「水位去毒」持久化原语：删除 (canonical_id, data_type) 的水位行。
 * 幂等——行不存在返回 false，不抛；空参一律拒绝（false）。
 * 语义纪律见 syncWatermark.invalidateUnsupportedCompletion（唯一调用编排）；
 * 业务判定不在这里，这里只有一条 DELETE。
 */
export function resetSyncState(canonicalId: string, dataType: string, dbPath?: string): boolean {
  const canonical = cleanText(canonicalId);
  const type = cleanText(dataType);
  if (!canonical || !type) return false;
  const db = openDb(dbPath);
  try {
    const res = db
      .prepare('DELETE FROM device_sync_state WHERE canonical_id = ? AND data_type = ?')
      .run(canonical, type);
    return res.changes > 0;
  } finally {
    db.close();
  }
}

function getSyncStateOrThrow(db: DB, canonicalId: string, dataType: string): SyncStateRow {
  const row = db
    .prepare('SELECT * FROM device_sync_state WHERE canonical_id = ? AND data_type = ?')
    .get(canonicalId, dataType) as SyncStateRow | undefined;
  if (!row) throw new Error(`sync state 不存在：${canonicalId}/${dataType}`);
  return row;
}

// ---------------------------------------------------------------------------
// mergeDevices / splitDevice（持久化原语；业务行重写在 T9）
// ---------------------------------------------------------------------------

/**
 * 把 source 物理设备合并进 target（人工合并/anon 升级到 android 身份共用）。
 * 单事务内：
 *  1. device_transports.canonical_id 全部改指 target（同 serial 不可能撞主键）；
 *  2. fingerprint_json 取并集（集合排序后再并，幂等）；
 *  3. display_name / own_number / identity_source / confidence 目标优先，
 *     目标为空才取 source；identity_epoch 取 max（纪元只进不退）；
 *     route_preference 一律保留目标；
 *  4. 删除 source 行。
 * 幂等：source 不存在（含重复执行）时空转返回 { repointedTransports: 0, merged: false }，
 * 不报错。target 必须已存在（upsertDevice 先建好），否则抛错。
 *
 * 注意：device_sync_state 与业务表（calls/sms/…）的改指不在本原语范围，
 * 由 T9 迁移器/业务层在同机更高层事务里处理。
 */
export function mergeDevices(sourceId: string, targetId: string, dbPath?: string): MergeDevicesResult {
  const source = cleanText(sourceId);
  const target = cleanText(targetId);
  if (!source || !target) throw new Error('mergeDevices: sourceId/targetId 不能为空');
  if (source === target) throw new Error('mergeDevices: source 与 target 不能相同');

  const db = openDb(dbPath);
  try {
    const result: MergeDevicesResult = { repointedTransports: 0, merged: false };
    const tx = db.transaction(() => {
      const src = (db.prepare('SELECT * FROM devices WHERE canonical_id = ?').get(source) as DeviceRow | undefined) ?? null;
      const tgt = (db.prepare('SELECT * FROM devices WHERE canonical_id = ?').get(target) as DeviceRow | undefined) ?? null;
      if (!src) return; // 幂等：源已被合并/不存在
      if (!tgt) throw new Error(`mergeDevices: 目标设备不存在：${target}`);

      result.repointedTransports = db
        .prepare('UPDATE device_transports SET canonical_id = ? WHERE canonical_id = ?')
        .run(target, source).changes;

      // fingerprint 历史整体双集合并（不能只取“最近一次 sample”，否则丢掉
      // source 侧已沉淀的序列号/android_id 集合）；集合排序保证重复执行收敛。
      const tgtFp = parseFingerprintHistory(tgt.fingerprint_json);
      const srcFp = parseFingerprintHistory(src.fingerprint_json);
      const unionFp: FingerprintHistory = {
        serialnos: [...new Set([...tgtFp.serialnos, ...srcFp.serialnos])].sort(),
        androidIds: [...new Set([...tgtFp.androidIds, ...srcFp.androidIds])].sort(),
        manufacturer: tgtFp.manufacturer ?? srcFp.manufacturer,
        model: tgtFp.model ?? srcFp.model,
      };

      db.prepare(
        `UPDATE devices SET
           display_name    = COALESCE(display_name, ?),
           own_number      = COALESCE(own_number, ?),
           own_number2     = COALESCE(own_number2, ?),
           identity_source = COALESCE(identity_source, ?),
           confidence      = COALESCE(confidence, ?),
           fingerprint_json = ?,
           identity_epoch  = MAX(identity_epoch, ?),
           updated_at      = ?
         WHERE canonical_id = ?`,
      ).run(
        src.display_name,
        src.own_number,
        src.own_number2,
        src.identity_source,
        src.confidence,
        JSON.stringify(unionFp),
        src.identity_epoch,
        nowIso(),
        target,
      );
      db.prepare('DELETE FROM devices WHERE canonical_id = ?').run(source);
      result.merged = true;
    });
    tx();
    return result;
  } finally {
    db.close();
  }
}

/**
 * 把一条已登记的 transport 从原设备拆到 newCanonicalId（人工拆分，方案 §3.4）。
 *  - 目标设备已存在 → 只重指 transport；
 *  - 不存在 → 先建新 devices 行（可带 source/confidence 等初始字段）；
 *  - transport 未登记 → 抛错（不凭空造通道）；
 *  - transport 已在目标名下 → 幂等空转（created 视目标是否新建而定）。
 * 单事务执行。
 */
export function splitDevice(
  transportSerial: string,
  newCanonicalId: string,
  newDeviceInput: UpsertDeviceInput = {},
  dbPath?: string,
): SplitDeviceResult {
  const serial = cleanText(transportSerial);
  const canonical = cleanText(newCanonicalId);
  if (!serial || !canonical) throw new Error('splitDevice: serial/newCanonicalId 不能为空');

  const db = openDb(dbPath);
  try {
    const result: SplitDeviceResult = { canonicalId: canonical, created: false, repointedTransport: serial };
    const tx = db.transaction(() => {
      const transport = db
        .prepare('SELECT * FROM device_transports WHERE transport_serial = ?')
        .get(serial) as TransportRow | undefined;
      if (!transport) throw new Error(`splitDevice: 通道未登记：${serial}`);
      const target = (db.prepare('SELECT * FROM devices WHERE canonical_id = ?').get(canonical) as DeviceRow | undefined) ?? null;
      if (!target) {
        const now = nowIso();
        const route = newDeviceInput.routePreference ?? 'usb-first';
        if (!ROUTE_PREFERENCES.includes(route)) {
          throw new Error(`splitDevice: 非法 route_preference：${String(route)}`);
        }
        db.prepare(
          `INSERT INTO devices
             (canonical_id, display_name, own_number, identity_source, confidence,
              identity_epoch, route_preference, created_at, updated_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
        ).run(
          canonical,
          cleanText(newDeviceInput.displayName ?? null),
          cleanText(newDeviceInput.ownNumber ?? null),
          cleanText(newDeviceInput.identitySource ?? null),
          cleanText(newDeviceInput.confidence ?? null),
          route,
          now,
          now,
          now,
        );
        result.created = true;
      }
      if (transport.canonical_id !== canonical) {
        db.prepare('UPDATE device_transports SET canonical_id = ? WHERE transport_serial = ?').run(
          canonical,
          serial,
        );
      }
    });
    tx();
    return result;
  } finally {
    db.close();
  }
}
