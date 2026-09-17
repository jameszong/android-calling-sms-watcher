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
    // 旧 device_names 表兜底（T9a 起 database.js getDeviceName 已委托本函数，
    // 旧表唯一读方就是这里；键为原入参本身：旧命名写在 serial/udid 形态的键下。
    // udid 兜底写路径仍在（deviceRepository.setDeviceAlias），本读侧兜底必须保留；
    // 待 ios: canonical 族引入、udid 停写旧表后移除）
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

/**
 * T9a 读侧收敛：getAllDeviceNames IPC 的唯一实现（返回形状保持 Record<string,string>，
 * types.d.ts 契约不变，preload 不动）。
 * 键集 = 旧 device_names 表全部键 ∪ device_transports 全部 transport_serial
 *        ∪ devices 全部 canonical_id（Set 去重——serial/canonical/udid 三种键形态并存，
 * 旧 UI 按 serial/udid 取、新 UI 按 canonical 取）；
 * 每个键的值 = resolveDeviceLabel(键)（别名链单一出处），解析为 null 的键剔除
 * （区别于旧 database.js getAllDeviceNames：那会把 display_name 为 NULL 的旧行原样带出）。
 * 键源表读失败（缺表等）按空集处理，不抛。
 */
export function resolveAllDeviceLabels(dbPath?: string): Record<string, string> {
  const keys = new Set<string>();
  try {
    const db = openDb(dbPath);
    try {
      const collect = (sql: string, column: string): void => {
        for (const row of db.prepare(sql).all() as Array<Record<string, unknown>>) {
          const value = row[column];
          if (typeof value === 'string' && value) keys.add(value);
        }
      };
      collect('SELECT serial FROM device_names', 'serial');
      collect('SELECT transport_serial FROM device_transports', 'transport_serial');
      collect('SELECT canonical_id FROM devices', 'canonical_id');
    } finally {
      db.close();
    }
  } catch (error) {
    console.warn('[resolveAllDeviceLabels] 键源读取失败，按空集处理:', (error as Error | undefined)?.message ?? error);
  }
  const labels: Record<string, string> = {};
  for (const key of keys) {
    const label = resolveDeviceLabel(key, dbPath);
    if (label) labels[key] = label;
  }
  return labels;
}
