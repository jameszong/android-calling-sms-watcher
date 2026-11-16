/**
 * syncProgress.ts — 历史同步进度状态的纯函数单一出处（T1：同步入口 canonical 化）。
 *
 * 进度按「target」记账：物理设备实例的同步事件携带 canonicalId
 *（deviceMonitor.wireMonitorEvents 追加末参；main.js 同步转发），legacy 裸
 * serial 实例 canonicalId=null。键口径 = canonicalId || serial（syncProgressKey）；
 * 条目同时记录事件携带的裸 serial（entry.serial），供旧裸 transport 表反查
 * loading 态（同一物理设备可能以 active serial 行出现在旧表里）。
 *
 * 本文件零依赖、可单测；store/组件只转发，不各写一套口径（CLAUDE.md 第 4 节）。
 */

/** 单阶段进度（对话框「current / total」两列 + ✓ 判定） */
export interface SyncPhaseProgress {
  current: number;
  total: number;
}

/** syncAll() 返回的 summary 类型视图（只含实际跑过的阶段，按缺失水位裁剪） */
export interface SyncCompletedSummary {
  // L-A（老机型兼容）：queryError 仅在查询报错命中错误归类（权限拒绝 / provider
  // 报错）时出现，随 queryFailed=true 一并存在；成功对象零新键（前端 toEqual 兼容前提）。
  calls?: { inserted?: number; skipped?: number; queryFailed?: boolean; queryError?: string };
  sms?: { inserted?: number; skipped?: number; pdfCount?: number; queryFailed?: boolean; queryError?: string };
  mms?: { inserted?: number; skipped?: number; queryFailed?: boolean; queryError?: string };
  cancelled?: boolean;
  error?: string;
  /**
   * E3A（2026-11-16）：本轮被能力判定**显式 unsupported** 而剔除的类型
   *（manual syncAllHistory canonical 分支注入；数组内元素恒为三类之一）。
   * capability-skip ≠ queryFailed：被剔除类**从未发起查询**，不是失败——
   * 不进失败告警、不写水位（phase 键天然缺席），前端按中性「跳过」呈现。
   */
  skippedByCapability?: Array<'calls' | 'sms' | 'mms'>;
}

/** syncProgress[target] 条目（store 持有，事件逐次更新） */
export interface SyncProgressEntry {
  /** starting | calls | sms | mms | completed | error */
  phase: string;
  /** 事件携带的裸 serial（canonical 实例随通道切换变化；仅旧表反查用） */
  serial?: string;
  calls?: SyncPhaseProgress;
  sms?: SyncPhaseProgress;
  mms?: SyncPhaseProgress;
  pdfCount?: number;
  completed?: SyncCompletedSummary | null;
  error?: string;
}

/** 统一进度键：canonicalId 优先，缺失（legacy 实例为 null）回落裸 serial */
export function syncProgressKey(data: { serial: string; canonicalId?: string | null }): string {
  return data.canonicalId || data.serial;
}

/** 终态判定：completed / error（按钮 :loading 复原的唯一依据） */
export function isSyncTerminal(entry: SyncProgressEntry | null | undefined): boolean {
  return !!entry && (entry.phase === 'completed' || entry.phase === 'error');
}

/** 进度事件首帧的初始条目（三阶段 0/0） */
export function initialSyncEntry(serial?: string): SyncProgressEntry {
  const entry: SyncProgressEntry = {
    phase: 'starting',
    calls: { current: 0, total: 0 },
    sms: { current: 0, total: 0 },
    mms: { current: 0, total: 0 },
  };
  if (serial) entry.serial = serial;
  return entry;
}

/**
 * 由 res.summary 直接落 completed 终态（交接-设备身份归一-开发进度.md:184
 * 多窗口边角修复）：事件通道丢失/迟到时，IPC promise 仍带 summary，用它合成
 * 终态，保证按钮一定能从 loading 复原。
 *
 * 口径：
 * - 阶段实际跑过且未 queryFailed：current == total == inserted + skipped
 *   （本轮处理行数，对话框 ✓ 成立，显示「N / N」）；
 * - queryFailed=true：该类本轮没采成，不写水位也不标 ✓（0/0）；
 * - summary 未含的阶段（水位裁剪没跑）：0/0。
 */
export function buildCompletedEntry(
  summary: SyncCompletedSummary | null | undefined,
  serial?: string,
): SyncProgressEntry {
  const toProgress = (
    p?: { inserted?: number; skipped?: number; queryFailed?: boolean },
  ): SyncPhaseProgress => {
    if (!p || p.queryFailed) return { current: 0, total: 0 };
    const processed = (p.inserted || 0) + (p.skipped || 0);
    return { current: processed, total: processed };
  };
  const entry: SyncProgressEntry = {
    phase: 'completed',
    calls: toProgress(summary?.calls),
    sms: toProgress(summary?.sms),
    mms: toProgress(summary?.mms),
    completed: summary ?? null,
  };
  if (serial) entry.serial = serial;
  if (summary?.sms?.pdfCount !== undefined) entry.pdfCount = summary.sms.pdfCount;
  return entry;
}
