/**
 * 设备标签单一出处（T11-B1）。
 *
 * 别名唯一真源 = devices.display_name（用户设置走 deviceRepository.setDisplayName）；
 * 未设置时兜底链固定为：
 *   devices.display_name → fingerprint 型号名（manufacturer + model）
 *   → 旧 device_names 表（键 = 原入参，兼容尚未映射进新体系的旧命名 / iOS udid）
 *   → null（调用方自己 fallback serial）。
 *
 * 「一件事只允许一个出处」：型号兜底链抽成 displayNameFromRow 纯函数，
 * transportRegistry.displayNameOf 改为调用本函数（口径不再两处各写一遍）；
 * 推送/通知文本等新读侧一律走 resolveDeviceLabel，不得自行拼兜底。
 */
import { openDb } from '../db/connection';
import { isCanonicalId, sentinelToNull } from './identity';
import { getCanonicalByTransport, getDevice, type DeviceRow } from './deviceRepository';

/**
 * 单行 devices 的展示兜底链前两级：display_name → fingerprint 型号名 → null。
 * 逐字口径来自 transportRegistry.displayNameOf（T4），抽到此处后由其反向调用，
 * 保证折叠视图与推送文本永远同名。
 */
export function displayNameFromRow(row: DeviceRow): string | null {
  if (sentinelToNull(row.display_name)) return row.display_name;
  // 没有用户命名时，用 fingerprint 里的 manufacturer/model 兜底，
  // 保证展示不出现裸 ip:port。（T4 展示层另有 display.ts 口径，此处为仓储层链。）
  try {
    if (row.fingerprint_json) {
      const fp = JSON.parse(row.fingerprint_json) as { manufacturer?: string; model?: string };
      const model = sentinelToNull(fp.model ?? null);
      const maker = sentinelToNull(fp.manufacturer ?? null);
      if (model) return maker ? `${maker} ${model}` : model;
    }
  } catch {
    // 脏 fingerprint_json 不阻断展示
  }
  return null;
}

/**
 * 解析设备标签：入参可以是 canonical id（android:.../anon:...）或
 * transport serial（含 ip:port、iOS udid 等任意旧键形态）。
 *  - canonical id → 直查 devices 行；
 *  - 否则按 transport serial 经 device_transports 映射到 canonical 再查；
 *  - 兜底链见文件头；全空返回 null。
 * 纯查询；任何读失败（表缺失、脏数据）都返回 null 绝不抛——
 * 推送/通知文本场景不许炸主流程。
 */
export function resolveDeviceLabel(serialOrCanonicalId: string, dbPath?: string): string | null {
  const input = typeof serialOrCanonicalId === 'string' ? serialOrCanonicalId.trim() : '';
  if (!input) return null;
  try {
    let row: DeviceRow | null = null;
    if (isCanonicalId(input)) {
      row = getDevice(input, dbPath);
    } else {
      const mapped = getCanonicalByTransport(input, dbPath);
      if (mapped) row = getDevice(mapped.canonicalId, dbPath);
    }
    if (row) {
      const label = displayNameFromRow(row);
      if (label) return label;
    }
    // 旧 device_names 表兜底（与 src/database.js getDeviceName 同表同 SQL 口径；
    // 键为原入参本身：旧命名写在 serial/udid 形态的键下，T9 收敛后移除）
    const db = openDb(dbPath);
    try {
      const legacy = db
        .prepare('SELECT display_name FROM device_names WHERE serial = ?')
        .get(input) as { display_name: string | null } | undefined;
      const legacyName = legacy ? sentinelToNull(legacy.display_name) : null;
      if (legacyName) return legacyName;
    } finally {
      db.close();
    }
    return null;
  } catch (error) {
    // 仍返回 null 不抛（推送/通知不许炸主流程），但失败要留痕可查
    console.warn('[resolveDeviceLabel] 解析失败，回退 null:', serialOrCanonicalId, (error as Error | undefined)?.message ?? error);
    return null;
  }
}
