/**
 * 监控绑定判定纯函数（T4 r2，M1 止血补丁）。
 *
 * 背景：旧 DeviceMonitor 吃裸 transport serial；设备身份归一后，拔 USB（设备
 * offline）或故障切换（active 换到另一条 transport）时，绑在旧 serial 上的
 * DeviceMonitor 不会随通道迁移（热迁移是 T5），只会对死通道反复 healthCheck
 * 失败刷 deviceError。本模块只负责「哪些被监控 serial 已变僵尸、该回收」的
 * 纯判定，不做任何 IO / 停止动作，接线在 main.js。
 *
 * 零依赖：只 import type PhysicalDeviceView，可直接表驱动单测。
 */
import type { PhysicalDeviceView } from './transportRegistry';

/**
 * 找到 serial 归属的物理设备视图：
 * serial 等于该 view 任一 transport 的 serial，或出现在其 aliases 中即算归属。
 * 找不到（旧 UI 遗留裸 serial、registry 不认识）返回 null。
 */
function findOwnerView(
  serial: string,
  views: readonly PhysicalDeviceView[],
): PhysicalDeviceView | null {
  for (const view of views) {
    const owned = view.transports.some(
      (t) => t.serial === serial || t.aliases.includes(serial),
    );
    if (owned) return view;
  }
  return null;
}

/** 去重 + 字典序排序，保证纯函数输出稳定（回收顺序不依赖 Map 迭代序） */
function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

/**
 * 判定被监控 serial 中已变僵尸、应当停止的集合。
 *
 * 规则（对每个被监控 serial）：
 *  - 找不到归属物理设备（registry 不认识的裸 serial）→ **保留**，绝不停止；
 *  - 归属设备 online===false（拔线/掉线）→ stale；
 *  - online 但 activeTransportSerial===null（selectActive 读库失败/无可用通道的瞬态）
 *    → **保留**（不确定不杀：下 tick 可能恢复，恢复时 from=null 不发事件，停了只能手动重启）；
 *  - online 且 activeTransportSerial === serial（它就是当前 active）→ 保留；
 *  - online 但 active 是别的非 null serial（故障切换后旧通道）→ stale。
 */
export function staleMonitoredSerials(
  monitoredSerials: readonly string[],
  views: readonly PhysicalDeviceView[],
): string[] {
  const stale: string[] = [];
  for (const serial of new Set(monitoredSerials)) {
    const owner = findOwnerView(serial, views);
    if (!owner) continue; // 不认识：保守保留
    if (!owner.online) {
      stale.push(serial);
      continue;
    }
    // online=true 却拿不到 active：selectActive 读库失败 / 无可用通道的瞬态。
    // 下一 tick 可能恢复，而恢复时 active from=null 不会发事件；此刻停掉监控
    // 就再也不会被自动拉起，只能等用户手动重启。「不确定不杀」，保守保留。
    if (owner.activeTransportSerial === null) continue;
    if (owner.activeTransportSerial !== serial) {
      stale.push(serial);
    }
  }
  return uniqueSorted(stale);
}

/**
 * stopMonitoring canonical 适配：返回指定 canonical 名下、当前正被监控的全部
 * serial（transports 的 serial 或 aliases 命中）。异常态下同 canonical 两个
 * serial 都在监控时两个都返回。canonical 不在视图中 → []。
 */
export function monitoredSerialsForCanonical(
  monitoredSerials: readonly string[],
  views: readonly PhysicalDeviceView[],
  canonicalId: string,
): string[] {
  const view = views.find((v) => v.canonicalId === canonicalId);
  if (!view) return [];
  const monitored = new Set(monitoredSerials);
  const hit: string[] = [];
  for (const serial of monitored) {
    const owned = view.transports.some(
      (t) => t.serial === serial || t.aliases.includes(serial),
    );
    if (owned) hit.push(serial);
  }
  return uniqueSorted(hit);
}
