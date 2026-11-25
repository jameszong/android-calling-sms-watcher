/**
 * EC20 服务启动判定（2026-11-25，设备管理「连接开关」的后端半边）。
 *
 * 口径（用户要求：设备管理里关闭连接后，浮层图标消失；重启也不得偷偷连回来）：
 *  1. 无设备行（从未连接过）→ 正常发现并启动；
 *  2. 任一已登记设备 enabled=1 → 启动；
 *  3. 有设备行但全部 enabled=0 → 不启动串口服务。
 *
 * 单一出处纪律：本判定只在这里定义；main.js 只把 store 行列表喂进来并执行。
 * 零 IO / 零依赖（type-only import 不产生运行时依赖）：不 import electron/database/adb。
 */
import type { Ec20DeviceRow } from './store';

export type Ec20BootDecision =
  | { start: true; reason: 'no-devices' | 'enabled-devices' }
  | { start: false; reason: 'all-disabled' };

/**
 * @param rows D1 `ec20_devices` 行（至少含 enabled）；SQL 读口在 store.ts。
 */
export function decideEc20ServiceBoot(
  rows: ReadonlyArray<Pick<Ec20DeviceRow, 'enabled'>>,
): Ec20BootDecision {
  const devices = Array.isArray(rows) ? rows : [];
  if (devices.length === 0) return { start: true, reason: 'no-devices' };
  if (devices.some((row) => row.enabled === 1)) {
    return { start: true, reason: 'enabled-devices' };
  }
  return { start: false, reason: 'all-disabled' };
}