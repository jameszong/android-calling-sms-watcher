/**
 * T5-sync-relax：手动「同步历史」（startSync IPC）的编排纯函数。
 *
 * 需求（用户拍板，交接文档 §7 开放问题①）：
 *  1. target 对应设备**没有监控实例**时不再直接拒绝：
 *     - 设备完全离线（当前无可用 transport）⇒ 维持原拒绝语义（点了没通道，
 *       也不给它凭空起一路保活监控）；
 *     - 设备在线但未开监控 ⇒ 自动为它开启监控（复用 startMonitoring 背后
 *       的同一内部流程，由调用方注入 startMonitoring），等通道可用
 *       （预算 waitTimeoutMs，默认 10s），然后照常同步。**同步完成后监控保持
 *       运行**——本流程绝不调用任何 stop（自动开的那路就留着跑实时增量）。
 *  2. 已有监控实例 ⇒ 原路径逐字不变（T5c-1：等 syncAllHistory 返 summary 后
 *     recordSyncWatermark 逐类写水位；早退/异常语义不变）。
 *  3. 等待超时 ⇒ success:false + 具体原因（前端 store 直接展示 message）。
 *
 * 零 IO：monitor / startMonitoring / hasTransport / channelReady / sleep / now
 * 全部注入，单测跑假件，不碰 electron/adb/DB。
 */

/** syncAllHistory 返回的 summary（形状由 SyncManager 决定，本模块只透传+判 null） */
export type SyncSummary = Record<string, unknown>;

/** startSync 用到的 DeviceMonitor 最小面（假件只需实现这三员） */
export interface SyncMonitorHandle {
  syncAllHistory: () => Promise<SyncSummary | null>;
  recordSyncWatermark: (summary: SyncSummary) => unknown;
}

export interface ManualSyncDeps {
  /** 现状 main.js resolveSyncMonitor：canonical → 物理实例；legacy → 裸 serial 实例；无 ⇒ null */
  getMonitor: (target: string) => SyncMonitorHandle | null;
  /** target 当前是否有可用 transport（完全离线判定的唯一依据） */
  hasTransport: (target: string) => boolean;
  /** 与 startMonitoring IPC 同一内部流程（共享函数，不复制逻辑） */
  startMonitoring: (target: string) => { success: boolean; error?: string };
  /** 此刻能否为 target 起同步（监控实例在 + 通道可用）；等待循环轮询本判定 */
  channelReady: (target: string) => boolean;
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
  /** 等通道预算（ms），默认 10000（拍板口径 ~10s） */
  waitTimeoutMs?: number;
  /** 轮询间隔（ms），默认 250 */
  pollIntervalMs?: number;
}

export const DEFAULT_SYNC_WAIT_TIMEOUT_MS = 10_000;
export const DEFAULT_SYNC_POLL_INTERVAL_MS = 250;

/** 原拒绝语义的文案（完全离线时保持与旧行为逐字一致） */
export const NO_MONITOR_MESSAGE = '设备未处于监控状态，请先开启监控';
/** syncAllHistory 早退文案（T5c-1 原样保留） */
export const NO_CHANNEL_OR_RUNNING_MESSAGE = '设备当前无可用通道或同步已在进行';

export type ManualSyncResult =
  | { success: true; summary: SyncSummary }
  | { success: false; message: string; error?: string };

/**
 * 等待通道就绪：poll channelReady(target)，每次 sleep(interval)，
 * 超出 timeout ⇒ false。now 注入 ⇒ 单测零计时等待也能确定性地走超时分支。
 */
async function waitForChannel(deps: ManualSyncDeps, target: string): Promise<boolean> {
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.waitTimeoutMs ?? DEFAULT_SYNC_WAIT_TIMEOUT_MS;
  const intervalMs = deps.pollIntervalMs ?? DEFAULT_SYNC_POLL_INTERVAL_MS;
  const deadline = now() + timeoutMs;
  for (;;) {
    if (deps.channelReady(target)) return true;
    const remaining = deadline - now();
    if (remaining <= 0) return false;
    await deps.sleep(Math.min(intervalMs, remaining));
  }
}

/**
 * startSync IPC 的完整决策流：
 *   无监控 → （离线⇒原拒绝 | 在线⇒自动开监控→等通道⇒超时⇒失败带原因）
 *   → syncAllHistory（await summary，T5c-1 语义原样）→ recordSyncWatermark。
 */
export async function runManualSync(
  deps: ManualSyncDeps,
  target: string,
): Promise<ManualSyncResult> {
  let monitor = deps.getMonitor(target);
  if (!monitor) {
    if (!deps.hasTransport(target)) {
      // 设备完全离线：点了没通道 —— 维持原拒绝语义，不凭空起保活监控
      return { success: false, message: NO_MONITOR_MESSAGE };
    }
    const started = deps.startMonitoring(target);
    if (!started || !started.success) {
      return {
        success: false,
        message: `自动开启监控失败: ${(started && started.error) || '未知原因'}`,
      };
    }
    const ready = await waitForChannel(deps, target);
    if (!ready) {
      const timeoutSec = Math.round(
        (deps.waitTimeoutMs ?? DEFAULT_SYNC_WAIT_TIMEOUT_MS) / 1000,
      );
      return {
        success: false,
        message: `已自动开启监控，但约 ${timeoutSec} 秒内设备通道仍未就绪，请稍后重试同步`,
      };
    }
    monitor = deps.getMonitor(target);
    if (!monitor) {
      // 理论不可达（channelReady 蕴含实例存在）；竞态兜底按早退失败处理
      return { success: false, message: NO_CHANNEL_OR_RUNNING_MESSAGE };
    }
  }

  try {
    // T5c-1：不 fire-and-forget——必须等 summary 才能逐类写水位（否则部分失败
    // 会被当成“已完成”永久丢补）。进度仍走 syncProgress/syncCompleted 事件通道。
    const summary = await monitor.syncAllHistory();
    if (!summary) {
      // null = 无可用通道 / 已有同步在跑 / 内部异常（syncAllHistory 已 emit syncError）
      return { success: false, error: NO_CHANNEL_OR_RUNNING_MESSAGE, message: NO_CHANNEL_OR_RUNNING_MESSAGE };
    }
    // canonical 实例：有效完成的类才写位；legacy 实例返回 []（旧行为不变）
    monitor.recordSyncWatermark(summary);
    return { success: true, summary };
  } catch (e) {
    return { success: false, message: String((e as Error)?.message ?? e) };
  }
}
