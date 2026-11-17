/**
 * 默认自动监控策略（E1，2026-11-16）：设备连接后默认开启监控的**纯判定层**。
 *
 * 本模块零 IO、零 electron 依赖，只做两件事：
 *  1. decideAutoMonitor(...) —— 对单个 registry 事件/启动枚举兜底，输出
 *     'start' | 'none'（main.js 只做转发到 startMonitoringInternal）；
 *  2. nextSuppressed(...) —— 用户显式 stop / 显式 start / device-offline 时
 *     迁移「本进程抑制集合」（Set<canonicalId>）。
 *
 * 行为契约（任务书 §2.1 / §2.2，判定唯一出处在这里，main.js 不内联）：
 *  - 默认开：device-online（含应用启动时首帧）与 transport-changed（USB↔无线
 *    切换且当前未被监控）自动 startMonitoringInternal(canonicalId)；延迟批末尾
 *    用 getPhysicalDevices() 做一次启动枚举兜底（防首帧事件早于监听器注册）。
 *  - 用户关闭守住：device:monitorStop 后同 canonical 记入抑制集合；
 *    之后 transport-changed 不得重开；device-offline 时清除该设备抑制
 *    （重新插拔 = 重新连接，默认开重新生效）；device:monitorStart 手动开也清除。
 *  - 不启动：device-pending（未授权/身份冲突）一律不启动；应用正在退出不启动。
 *  - 幂等：重复事件/重复枚举靠调用方查 isMonitored 门 + startPhysicalDevice
 *    同 canonical 复用实例双重保证，本层输出即可，绝不建第二个。
 */

/** 触发源（日志文案用；'event' 走 registry 事件，'boot' 走启动枚举兜底） */
export type AutoMonitorTrigger = 'event' | 'boot';

export interface AutoMonitorDecision {
  /** 'start' = main.js 应调用 startMonitoringInternal(canonicalId)；'none' = 不动 */
  action: 'start' | 'none';
  /** 便于排障的人类可读原因（日志行尾括号内） */
  reason: string;
}

export interface AutoMonitorInput {
  /** 事件类型；启动枚举兜底传 'boot'（非 RegistryEventType） */
  kind: 'device-online' | 'device-offline' | 'device-pending' | 'transport-changed' | 'boot';
  /** 目标设备；device-pending 事件可能为 null */
  canonicalId: string | null;
  /** 该 canonical 当前是否已有监控实例（含保活态） */
  isMonitored: boolean;
  /** 当前抑制集合（用户显式 stop 记入的 canonicalId 集） */
  suppressed: ReadonlySet<string>;
  /** 应用是否正在退出（before-quit 之后一律不启动） */
  quitting: boolean;
}

/**
 * 单个触发 → 启动决策。
 *
 * 判定顺序（命中即返，不再往下看）：
 *  1. quitting            → none（退出期间绝不新起监控/子进程）
 *  2. kind === 'device-pending' 或 canonicalId 为空 → none（未授权/冲突不碰）
 *  3. kind === 'device-offline' → none（离线事件只用于抑制迁移，不启动）
 *  4. isMonitored         → none（已监控幂等；含保活态，不重复 track）
 *  5. suppressed          → none（用户显式关过，抑制生效）
 *  6. 其余（device-online / transport-changed / boot 枚举 online 设备）→ start
 */
export function decideAutoMonitor(input: AutoMonitorInput): AutoMonitorDecision {
  if (input.quitting) {
    return { action: 'none', reason: 'quitting' };
  }
  if (input.kind === 'device-pending') {
    return { action: 'none', reason: 'pending' };
  }
  if (input.kind === 'device-offline') {
    return { action: 'none', reason: 'offline' };
  }
  const canonicalId = typeof input.canonicalId === 'string' ? input.canonicalId : null;
  if (!canonicalId) {
    return { action: 'none', reason: 'no-canonical' };
  }
  if (input.isMonitored) {
    return { action: 'none', reason: 'already-monitored' };
  }
  if (input.suppressed.has(canonicalId)) {
    return { action: 'none', reason: 'suppressed' };
  }
  return { action: 'start', reason: input.kind === 'boot' ? 'boot' : 'event' };
}

/** 抑制集合迁移的输入动作（stop 加入；manualStart / device-offline 移除） */
export type SuppressMutation = 'manualStop' | 'manualStart' | 'device-offline';

/**
 * 计算下一版抑制集合。纯函数：返回新 Set，不改传入集合（调用方替换引用）。
 *  - manualStop(canonical)      → 加入（守住用户关闭）
 *  - manualStart(canonical)     → 移除（用户手动开＝默认开恢复）
 *  - device-offline(canonical)  → 移除（拔插＝重新连接，默认开重新生效）
 */
export function nextSuppressed(
  current: ReadonlySet<string>,
  action: SuppressMutation,
  canonicalId: string,
): Set<string> {
  const next = new Set(current);
  if (action === 'manualStop') {
    next.add(canonicalId);
  } else {
    next.delete(canonicalId);
  }
  return next;
}
