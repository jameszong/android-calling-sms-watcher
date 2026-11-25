/**
 * EC20 数据层 DDL（P1-D1，任务书 docs/开发任务书-EC20-P1-2026-11-23.md §2）。
 *
 * 单一出处纪律：
 *  - `ec20_devices` / `ec20_sms_outbox` / `ec20_sim_profiles` 的 CREATE 语句只在本文件；
 *  - calls 的三列只走**幂等 ALTER**（SQLite 无 ADD COLUMN IF NOT EXISTS），
 *    不重建 calls、不删除/重定义任何既有表，不新增 marker 表；
 *  - 执行接线唯一处 = src/database.js 的 initDb()（ensureEc20Schema(db)）。
 * 表行读写唯一处 = src/ec20/store.ts，服务层不得散落 SQL。
 */

import type { DB } from '../db/connection';

/** EC20 模块设备表（display_name 是设备标签唯一源；完整 IMEI 不进显示名）。 */
export const CREATE_EC20_DEVICES_TABLE = `
CREATE TABLE IF NOT EXISTS ec20_devices (
  imei TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  phone_number TEXT,
  iccid TEXT,
  firmware TEXT,
  last_at_port TEXT,
  last_seen_ms INTEGER NOT NULL DEFAULT 0,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  record_enabled INTEGER NOT NULL DEFAULT 1
)
`;

/** EC20 短信发件箱（发送状态与 +CDS 跟踪；不改 sms 主表语义）。 */
export const CREATE_EC20_SMS_OUTBOX_TABLE = `
CREATE TABLE IF NOT EXISTS ec20_sms_outbox (
  outbox_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  destination TEXT NOT NULL,
  body TEXT NOT NULL,
  encoding TEXT NOT NULL,
  parts INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  sms_id INTEGER,
  mr INTEGER,
  boot_epoch TEXT,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  submitted_ms INTEGER,
  delivered_ms INTEGER
)
`;

/** EC20 SIM 档案（2026-11-25）：本机号码绑定 SIM 身份，不绑 IMEI/device_id。
 *
 * - `sim_key` = 稳定 SIM 身份：ICCID 优先，IMSI 兜底（选择逻辑唯一出处 = simIdentity.ts）；
 * - 同一 key 幂等 upsert；换卡 = 不同 key，各用各的档案；
 * - 手工号码绝不写 ec20_devices.phone_number / settings.ec20_phone_number；
 * - 表里保留完整 ICCID/IMSI 仅作本地诊断/绑定用，**绝不跨 IPC**（status/list 只给 masked）。
 */
export const CREATE_EC20_SIM_PROFILES_TABLE = `
CREATE TABLE IF NOT EXISTS ec20_sim_profiles (
  sim_key TEXT PRIMARY KEY,
  sim_kind TEXT NOT NULL CHECK (sim_kind IN ('iccid', 'imsi')),
  iccid TEXT,
  imsi TEXT,
  phone_number TEXT,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
)
`;

/** 新表 DDL 执行序（顺序即语义：先设备表/发件箱，再 SIM 档案；均为 IF NOT EXISTS）。 */
export const EC20_TABLE_DDL: readonly string[] = [
  CREATE_EC20_DEVICES_TABLE,
  CREATE_EC20_SMS_OUTBOX_TABLE,
  CREATE_EC20_SIM_PROFILES_TABLE,
];

/**
 * calls 追加列（任务书 §2 逐字）：
 *  - call_status 允许值见 store.ts 的 EC20_CALL_STATUSES；旧行 NULL 由显示层降级，不回填；
 *  - joined_mid_call = 应用重启后发现“接入前已开始的通话”，从此刻续录的标记。
 */
export const EC20_CALLS_ADD_COLUMNS: readonly string[] = [
  'ALTER TABLE calls ADD COLUMN call_status TEXT',
  'ALTER TABLE calls ADD COLUMN call_end_ms INTEGER',
  'ALTER TABLE calls ADD COLUMN joined_mid_call INTEGER NOT NULL DEFAULT 0',
];

/**
 * ec20_devices 追加列（2026-11-25）：每设备通话录音开关。
 *  - 新建表已由 CREATE 带列；本列只为**既有库**补列（幂等，仅吞 duplicate column）；
 *  - 与 enabled（连接开关）语义独立：连接停用也能切换录音；默认 1 = 录制；
 *  - 绝不重建/删除 ec20_devices，不新增 marker 表。
 */
export const EC20_DEVICES_ADD_COLUMNS: readonly string[] = [
  'ALTER TABLE ec20_devices ADD COLUMN record_enabled INTEGER NOT NULL DEFAULT 1',
];

/**
 * 幂等建表 + 补列（测试里可直接对临时库调用；生产唯一调用点 = initDb）。
 * 补列沿用仓库既有纪律：只吞 duplicate column（其余 SQLITE_BUSY/磁盘满等必须冒出来，
 * 否则会静默进入“表结构与代码不一致”的半迁移状态）。
 */
export function ensureEc20Schema(db: DB): void {
  for (const sql of EC20_TABLE_DDL) {
    db.exec(sql);
  }
  for (const sql of [...EC20_DEVICES_ADD_COLUMNS, ...EC20_CALLS_ADD_COLUMNS]) {
    try {
      db.exec(sql);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (!/duplicate column name|already exists/i.test(message)) throw e;
    }
  }
}