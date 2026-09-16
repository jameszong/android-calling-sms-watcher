/**
 * 写入路径归一纯函数（T5a，依据任务书 T5 / 设计方案 §4.2/§5.3、P2 架构拍板）。
 *
 * 本文件**刻意零 IO**：不 import electron / database.js / deviceRepository，
 * 只依赖 identity.ts 的类型守卫。DB 访问由调用方以函数形态注入
 * （transportLookup），保证本文件可表驱动单测、可被 .js 写入路径直接 import。
 *
 * 业务行去重键（部分唯一索引 idx_<t>_phys_dedup）：
 *   (physical_device_id, identity_epoch, android_id)
 *   WHERE android_id IS NOT NULL AND physical_device_id IS NOT NULL
 * 拿不到 android_id 的老行/通知栏降级行走内容级判定（sameBusinessRow），
 * 不进唯一索引；拿不到 canonical 映射一律拒绝入库（resolvePhysicalRef → null）。
 */
import { isCanonicalId } from './identity';

/** 业务表标识：分派内容级去重字段集，与数据库表名一一对应 */
export type BusinessTableKind = 'calls' | 'sms' | 'mms';

/** 业务行上归一写入所需的两列（与 initDb T5a 幂等 ALTER 对应） */
export interface CanonicalColumns {
  physical_device_id: string;
  identity_epoch: number;
}

/**
 * 给一行待入库数据盖上 canonical 两列。**不可变**：返回新对象，绝不修改入参
 * （调用方可能持有来自同步批次的共享行对象，原地写会污染去重前的快照）。
 *
 * @param row 任意业务行（calls/sms/mms 的字段超集即可）
 * @param canonicalId 物理设备 id，必须通过 isCanonicalId 守卫
 * @param epoch 身份纪元（devices.identity_epoch 快照，默认 0）；恢复出厂后 +1
 * @throws {TypeError} canonicalId 非法（android:/anon: 前缀形态不符），
 *                     或 epoch 不是非负整数——fail-closed，宁可不写不可裸写
 */
export function withCanonical<T extends object>(
  row: T,
  canonicalId: string,
  epoch: number = 0,
): T & CanonicalColumns {
  if (!isCanonicalId(canonicalId)) {
    throw new TypeError(`非法 canonical id：${String(canonicalId)}`);
  }
  if (!Number.isInteger(epoch) || epoch < 0) {
    throw new TypeError(`identity_epoch 必须是非负整数，收到：${String(epoch)}`);
  }
  return { ...row, physical_device_id: canonicalId, identity_epoch: epoch };
}

/**
 * 规范化去重键（部分唯一索引的内存镜像，值对象）。
 *
 * androidId 为 null/undefined/空串（trim 后）时返回 **null**：这类行
 * （老数据、Android 7 通知栏降级取不到 _id）不进唯一索引，是否重复由
 * sameBusinessRow 做内容级判定。
 *
 * 返回结构被 Object.freeze 冻结；相等性是**结构化**的（逐字段 === ），
 * 不要用引用相等比较两个分别构造的键。
 *
 * @throws {TypeError} canonicalId 非法或 epoch 非法——拿不到合法映射的行
 *                     应在调用 resolvePhysicalRef 后被拒绝，根本到不了这里
 */
export interface DedupeKey {
  readonly canonicalId: string;
  readonly epoch: number;
  readonly androidId: string;
}

export function dedupeKey(
  canonicalId: string,
  epoch: number,
  androidId: string | number | null | undefined,
): DedupeKey | null {
  if (!isCanonicalId(canonicalId)) {
    throw new TypeError(`非法 canonical id：${String(canonicalId)}`);
  }
  if (!Number.isInteger(epoch) || epoch < 0) {
    throw new TypeError(`identity_epoch 必须是非负整数，收到：${String(epoch)}`);
  }
  // android_id 列是 TEXT，但内容提供器取到的 _id 可能是 number，统一串化；
  // 空串/纯空白视为取不到（注意 0 是合法 _id，String(0)='0' 不被拦）。
  if (androidId === null || androidId === undefined) return null;
  const id = String(androidId);
  if (id.trim() === '') return null;
  return Object.freeze({ canonicalId, epoch, androidId: id });
}

/**
 * 空值相等规则（内容级去重唯一口径）：null 与 undefined 视为相等
 * （历史行字段缺失与显式 NULL 在 SQLite 里不可区分）；两侧都有值时严格 === 。
 * 号码**不做 trim、不做格式归一**（+86/空格差异属另一个口径，T9 迁移再议），
 * time 严格字符串相等。
 */
function eqField(a: unknown, b: unknown): boolean {
  const aNullish = a === null || a === undefined;
  const bNullish = b === null || b === undefined;
  if (aNullish || bNullish) return aNullish && bNullish;
  return a === b;
}

/** 各表内容级去重字段（空 android_id 行的孪生判定，与任务书 T5/T9 口径一致） */
const CONTENT_FIELDS: Record<BusinessTableKind, readonly string[]> = {
  calls: ['time', 'number', 'direction'],
  sms: ['time', 'number', 'content', 'direction'],
  mms: ['time', 'number', 'subject', 'content'],
};

/**
 * 空 android_id 行的**内容级**孪生判定：
 *  - calls 比 (time, number, direction)
 *  - sms 比 (time, number, content, direction)
 *  - mms 比 (time, number, subject, content)
 *
 * 字段缺失（null/undefined）按 eqField 的空值相等规则；任一字段不等即 false。
 * 行内其余字段（id/device_id/duration/attachment_count…）不参与。
 *
 * @throws {TypeError} kind 不是 calls/sms/mms
 */
export function sameBusinessRow(
  kind: BusinessTableKind,
  a: Record<string, unknown> | null | undefined,
  b: Record<string, unknown> | null | undefined,
): boolean {
  const fields = CONTENT_FIELDS[kind];
  if (!fields) throw new TypeError(`未知业务表类型：${String(kind)}`);
  if (!a || !b) return a == null && b == null;
  return fields.every((f) => eqField(a[f], b[f]));
}

/** transport→canonical 查询的薄包装形状（repository.getCanonicalByTransport 适配） */
export type TransportLookup = (serial: string) => string | null | undefined;

/**
 * 入库前解析 transport serial → canonical id（设计方案 §5.3：拿不到映射
 * **拒绝入库**，禁止裸 transport 再次制造分裂）。
 *
 * 语义：
 *  - serial 为 null/空白 → 返回 null（不发起查询）；
 *  - lookup 返回空/非 canonical 形态（脏数据/旧值）→ 返回 null；
 *  - lookup 抛异常（SQLITE_BUSY 等真实 DB 错误）→ **原样向上抛**，
 *    不吞错不伪装成“无映射”，由调用方决定重试/计数日志。
 *
 * @returns 合法 canonical id，或 null（调用方据此跳过本行写入）
 */
export function resolvePhysicalRef(
  serial: string | null | undefined,
  transportLookup: TransportLookup,
): string | null {
  if (typeof serial !== 'string' || serial.trim() === '') return null;
  const mapped = transportLookup(serial);
  if (typeof mapped !== 'string' || !isCanonicalId(mapped)) return null;
  return mapped;
}
