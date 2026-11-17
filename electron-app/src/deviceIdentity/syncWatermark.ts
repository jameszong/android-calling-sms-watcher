/**
 * 历史同步水位（T5c-1，依据任务书 §T5c-1 / 设计方案 §9）。
 *
 * 「一件事一个出处」：本文件是**同步完成判定与逐 data_type 写位**的唯一事实源，
 * 自动路径（DeviceMonitor._maybeAutoSync）与手动路径（main.js 的 startSync）
 * 都只转发调用，禁止各自再抄一套判定（旧写法把 Σ 判定内联在 deviceMonitor.js，
 * 与写位判定分叉是必然不一致的）。
 *
 * 零 IO：SQLite 访问以端口（SyncStateStore / LegacyKeyStore）注入，
 * 生产端口由 deviceMonitor.js / main.js 用 deviceRepository + database.js 适配，
 * 单测用临时库或假对象。本文件不 import electron / database.js / fs / adb。
 *
 * 水位口径：
 *  - canonical 实例按 `(canonical_id, data_type)` 逐类记 device_sync_state；
 *    某类**只有在本轮真的采到东西（查询未失败、未被取消）时**才写 completed_at，
 *    「查到 0 行」也算完成（否则确无历史的设备每次重启都会重跑全量）；
 *  - 查询失败（无通道 / adb 失败 / 空响应）的那一类**不写位** ⇒ 下次恢复或
 *    进程重启只补失败类，不再整轮全量；
 *  - 旧 KV `sync_completed_<transportSerial>`（D4 只读保留）作为**桥接证据**：
 *    该 canonical 名下任一已知 transport 曾整体同步完成 ⇒ 视为已有位，
 *    迁移前旧用户升级后不会被重灌一遍全量。
 *    同址折叠后每组只落一个代表主键（chooseCanonicalSerial），落选成员名
 *    （典型：老用户当年以无线 ip:port 同步、升级后组内以 mDNS 名落库）永不
 *    成行 ⇒ 桥接另走两条旁路探测：transport 行的 endpoint 列、canonical 的
 *    `android:` 裸序列号（P1-2 修复，见 hasLegacySyncEvidence）。
 */

/** 三个可独立记水位的同步阶段（与 SyncManager 的 phase 名、device_sync_state.data_type 一致） */
export const SYNC_DATA_TYPES = ['calls', 'sms', 'mms'] as const;

export type SyncDataType = (typeof SYNC_DATA_TYPES)[number];

/**
 * T7a-sync-cursor：增量拉取的重叠窗（ms）。查询条件为
 * `date > 游标 - 本常量`，宁可重复拉一点也不漏：设备时钟抖动、落库延迟
 * （date 早于上一游标但晚到）都靠这扇窗兜住，重复行由入库层
 * INSERT OR IGNORE 去重（android_id / phys_dedup 索引）保证无害。
 * 单一出处：SyncManager 拼 --where 与任何想解释游标语义的代码都引这里。
 */
export const SYNC_CURSOR_OVERLAP_MS = 10 * 60 * 1000;

/** 单个阶段的汇总（SyncManager.syncXxx() 的返回形状） */
export interface SyncPhaseResult {
  inserted?: number;
  skipped?: number;
  pdfCount?: number;
  /**
   * 本阶段查询/通道失败（含无可用通道、adb 失败、空响应）。
   * 「查到 0 行」是 **false**（设备确实没有该类历史）。
   */
  queryFailed?: boolean;
  /**
   * L-A（老机型兼容）：本阶段**实际查询报错**时 stderr/错误文本的首行摘录（≤200 字符）。
   * 只在命中错误归类（权限拒绝 / provider 报错）时出现；成功、普通空响应、adb 杂音
   * 都**不带这个键**——成功对象零新键是既有 toEqual 断言的兼容前提。
   * 存在该键必然 queryFailed=true，且该类不写水位（诚实呈现给 UI）。
   */
  queryError?: string;
  /**
   * T7a-sync-cursor：本阶段**设备原始 date 字段**（epoch ms）的最大值；
   * 0 行 / 全部缺 date / queryFailed 等失败分支 ⇒ null（本轮给不出新水位，
   * 写位时不得用 null 覆盖存量，合并口径见 deviceRepository.upsertSyncState）。
   * 提取一律走 phaseMaxDate，不在调用方各写一遍。
   */
  maxDate?: number | null;
}

/** SyncManager.syncAll() 的 summary：只登记**实际跑过**的阶段 */
export interface SyncSummary {
  calls?: SyncPhaseResult;
  sms?: SyncPhaseResult;
  mms?: SyncPhaseResult;
  /** 用户取消 */
  cancelled?: boolean;
  /** SyncManager 内部捕获的异常消息（仍 return summary，不 rethrow） */
  error?: string;
}

/** device_sync_state 读端口（completed_at 判位；T7a 起 last_max_date 供游标读取） */
export interface SyncStateRowLike {
  completed_at?: string | null;
  last_max_date?: number | null;
}

/** device_sync_state / device_transports 读写端口（生产实现＝deviceRepository 的三个函数） */
export interface SyncStateStore {
  getSyncState(canonicalId: string, dataType: string): SyncStateRowLike | null;
  upsertSyncState(
    canonicalId: string,
    dataType: string,
    input: { completed?: boolean; lastMaxDate?: number | null },
  ): unknown;
  /** endpoint 列可选：桥接旁路探测用（deviceRepository.listTransports 的 SELECT * 本就返回） */
  listTransports(canonicalId: string): Array<{ transport_serial: string; endpoint?: string | null }>;
  /**
   * L-A「去毒」：删除 (canonicalId, dataType) 的水位行（幂等）。
   * 端口可选——旧假端口/只读端口没有它时 invalidateUnsupportedCompletion 跳过不动作。
   * 生产实现＝deviceRepository.resetSyncState。
   */
  resetSyncState?(canonicalId: string, dataType: string): unknown;
}

/** settings KV 端口（生产实现＝database.js 的 getSetting） */
export interface LegacyKeyStore {
  getSetting(key: string, defaultValue?: string): string;
}

/** 旧 KV 完成键前缀（D4：只读，T9 迁移后才谈退役） */
export function legacySyncKey(serial: string): string {
  return `sync_completed_${serial}`;
}

function asSummary(summary: unknown): Record<string, unknown> | null {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return null;
  return summary as Record<string, unknown>;
}

/** summary 是否可用于判定（对象、未取消、无内部异常） */
function usableSummary(summary: unknown): Record<string, unknown> | null {
  const value = asSummary(summary);
  if (!value) return null;
  if (value.error) return null;
  if (value.cancelled) return null;
  return value;
}

function phaseObject(value: unknown): SyncPhaseResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as SyncPhaseResult;
}

/**
 * 从阶段结果提取 date 水位（maxDate 的**唯一提取口**，T7a-sync-cursor）：
 * 只认对象上的 `maxDate` 字段为非负整数（epoch ms）；缺省 / null / 负数 /
 * 非整数 / 非对象一律 null（= 本轮无新水位，调用方合并时**不得**用 null 覆盖存量）。
 */
export function phaseMaxDate(phase: unknown): number | null {
  const value = phaseObject(phase);
  const max = value ? value.maxDate : null;
  return typeof max === 'number' && Number.isInteger(max) && max >= 0 ? max : null;
}

/**
 * 本轮 summary 中该类是否**采集成功**（可以写水位的唯一判据）。
 * 与 syncSummaryCompleted 共用同一谓词，不再分叉两套判定。
 */
export function isDataTypeCompleted(summary: unknown, dataType: string): boolean {
  const value = usableSummary(summary);
  if (!value) return false;
  const part = phaseObject(value[dataType]);
  if (!part) return false;
  return part.queryFailed !== true;
}

/** summary 中采集成功的数据类型（只认三类 phase 对象，其余键一律忽略） */
export function completedDataTypes(summary: unknown, types: readonly string[] = SYNC_DATA_TYPES): SyncDataType[] {
  return types.filter((type) => isDataTypeCompleted(summary, type)) as SyncDataType[];
}

/**
 * 「有效完成」判定（旧 KV 路径口径，与写位共用谓词）：
 *  Σ(inserted+skipped) 只累加**三类 phase 对象**且**跳过 queryFailed 的类**，总和 > 0。
 * 零行/全类查询失败 ⇒ false（不写完成键，下次连接仍会重试）。
 */
export function syncSummaryCompleted(summary: unknown, types: readonly string[] = SYNC_DATA_TYPES): boolean {
  const value = usableSummary(summary);
  if (!value) return false;
  let total = 0;
  for (const type of types) {
    const part = phaseObject(value[type]);
    if (!part) continue;
    if (part.queryFailed === true) continue;
    total += (Number(part.inserted) || 0) + (Number(part.skipped) || 0);
  }
  return total > 0;
}

/** canonical `android:<serialno>` → 裸序列号；非该形态返回 null（anon: 等不猜） */
export function bareSerialFromCanonicalId(canonicalId: string): string | null {
  const m = /^android:([A-Za-z0-9_-]+)$/.exec(canonicalId);
  return m ? m[1] : null;
}

/**
 * 旧 KV 桥接证据：该 canonical 名下**任一已知名字**曾整体同步完成。
 * transport 列表读失败时向上抛（调用方 fail-closed，绝不静默当成”没同步过”去跑全量）。
 *
 * 探测三类候选名（P1-2 修复；同址折叠后每组只有 chooseCanonicalSerial 选出的代表
 * 主键成行，落选成员名只活在 aliases，仅查 transport_serial 会漏）：
 *  1. 行主键 `transport_serial`（原路径）；
 *  2. 行 `endpoint` 列 —— formatEndpoint（identity.ts）输出 `host:port`，
 *     IPv6 为 `[host]:port`，与旧版 `adb connect` 后的传输 serial 形态**完全一致**
 *     （旧无线用户的 KV 键就是当年 connect 的 ip:port），直接作键、无需还原；
 *  3. canonical 为 `android:<serialno>` 时的裸序列号 —— 覆盖”当年以别的名字
 *     （如 USB 时代的裸 serial）同步过本机”。
 */
export function hasLegacySyncEvidence(
  store: SyncStateStore,
  legacy: LegacyKeyStore,
  canonicalId: string,
): boolean {
  const transports = store.listTransports(canonicalId);
  const hit = (name: string | null | undefined): boolean =>
    !!name && legacy.getSetting(legacySyncKey(name), 'false') === 'true';
  if (hit(bareSerialFromCanonicalId(canonicalId))) return true;
  return transports.some((row) => hit(row.transport_serial) || hit(row.endpoint));
}

/** canonical 水位里该类是否已完成（含旧 KV 桥接证据） */
export function hasSyncEvidence(
  store: SyncStateStore,
  legacy: LegacyKeyStore | null,
  canonicalId: string,
  dataType: string,
): boolean {
  const row = store.getSyncState(canonicalId, dataType);
  if (row && typeof row.completed_at === 'string' && row.completed_at !== '') return true;
  if (!legacy) return false;
  return hasLegacySyncEvidence(store, legacy, canonicalId);
}

/**
 * 该 canonical 还缺哪些 data_type 的水位（返回空数组 ⇒ 无需同步，可直接退膛）。
 * 端口异常（SQLITE_BUSY 等）向上抛，由调用方按“保守不同步”处理。
 */
export function missingSyncTypes(
  store: SyncStateStore,
  legacy: LegacyKeyStore | null,
  canonicalId: string,
  types: readonly string[] = SYNC_DATA_TYPES,
): SyncDataType[] {
  return types.filter((type) => !hasSyncEvidence(store, legacy, canonicalId, type)) as SyncDataType[];
}

/**
 * 按子结果**逐类写水位**（唯一写位出口，自动/手动共用）。
 *
 * @param types 本轮实际请求同步的类型；缺省三类全认（未跑的阶段在 summary 里没有键，
 *              isDataTypeCompleted 自然返回 false ⇒ 不会误写位）
 * @returns 实际写入 completed_at 的类型列表
 */
export function recordSyncCompletion(
  store: SyncStateStore,
  canonicalId: string,
  summary: unknown,
  types: readonly string[] = SYNC_DATA_TYPES,
): SyncDataType[] {
  const written: SyncDataType[] = [];
  const value = usableSummary(summary);
  if (!value) return written;
  for (const type of types) {
    // 判定仍走唯一谓词（isDataTypeCompleted 与 completedDataTypes 同一出处）
    if (!isDataTypeCompleted(value, type)) continue;
    // T7a-sync-cursor：completed 与 date 水位一并写；maxDate 缺失 ⇒ 传 null，
    // 「只进不退」合并由 deviceRepository.upsertSyncState 的 CASE 保证。
    store.upsertSyncState(canonicalId, type, {
      completed: true,
      lastMaxDate: phaseMaxDate(value[type]),
    });
    written.push(type as SyncDataType);
  }
  return written;
}

/**
 * L-A「水位去毒」（唯一出处）：能力判定为**不支持**的类，若 device_sync_state 里
 * 留着 completed_at（旧代码把「content query 吞异常 exit 0 的 0 行」当同步完成的
 * 历史污染），删除该行，让后续轮次不再被误导成「已同步」。
 *
 * 纪律：
 *  - 只清 unsupported 名单内、且 completed_at 非空的类；supported/unknown 永不触碰
 *    （unknown 的类保持现状＝红线 fail-open，也绝不误删真完成的水位）；
 *  - 幂等：行不存在 / completed_at 为空 ⇒ 不动作不计入返回值；重复调用零副作用；
 *  - 端口无 resetSyncState（旧假端口）⇒ 跳过返回空数组，不抛（读端口不应因写能力缺位而炸）；
 *  - canonical 专属：水位表本就按 (canonical_id, data_type) 记账，legacy 实例不调用本函数。
 *
 * @param types 能力判为 unsupported 的 data_type（调用方负责从 DeviceCapabilities 映射；
 *              映射唯一出处＝deviceCompat.CAPABILITY_KEY_FOR_SYNC_TYPE 的反向使用点，
 *              deviceMonitor._unsupportedHistoryTypes）
 * @returns 实际清除的类型
 */
export function invalidateUnsupportedCompletion(
  store: SyncStateStore,
  canonicalId: string,
  types: readonly string[],
): SyncDataType[] {
  const reset: SyncDataType[] = [];
  if (!canonicalId || typeof store.resetSyncState !== 'function') return reset;
  for (const type of types) {
    if (!(SYNC_DATA_TYPES as readonly string[]).includes(type)) continue;
    let row: SyncStateRowLike | null = null;
    try {
      row = store.getSyncState(canonicalId, type);
    } catch {
      continue; // 读失败：保守不清（下次再试）
    }
    if (!row || typeof row.completed_at !== 'string' || row.completed_at === '') continue;
    try {
      store.resetSyncState(canonicalId, type);
      reset.push(type as SyncDataType);
    } catch {
      // 删除失败不抛：水位留着下轮再清，绝不因此中断能力流程
    }
  }
  return reset;
}
