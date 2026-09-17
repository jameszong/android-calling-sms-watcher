/**
 * 设备折叠视图 store（T4）。
 *
 * 纪律（CLAUDE.md 第 4 节）：store 只转发 IPC 与事件、持有物理设备视图，
 * 不放任何文案/徽标口径（那些在 src/deviceIdentity/display.ts，纯函数可单测）。
 */
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import type {
  PendingTransportView,
  PhysicalDeviceView,
} from '../deviceIdentity/transportRegistry';
import type { RoutePreference } from '../deviceIdentity/deviceRepository';
import type { AdbDiagnostic } from '../deviceIdentity/registryHost';
import { buildDeviceLabelMap, labelForDevice } from '../deviceIdentity/display';
import {
  buildCompletedEntry,
  initialSyncEntry,
  isSyncTerminal,
  syncProgressKey,
} from '../deviceIdentity/syncProgress';
import type { SyncCompletedSummary, SyncProgressEntry } from '../deviceIdentity/syncProgress';

/** syncProgressKey 参数形状（三类同步事件载荷的公共字段） */
type SyncEventKeyData = { serial: string; canonicalId?: string | null };
/** 与 types.d.ts 的 onSyncProgress / onSyncCompleted / onSyncError 载荷对齐 */
export type SyncProgressEventData = Parameters<
  Parameters<typeof window.electronAPI.onSyncProgress>[0]
>[0];
export type SyncCompletedEventData = Parameters<
  Parameters<typeof window.electronAPI.onSyncCompleted>[0]
>[0];
export type SyncErrorEventData = Parameters<
  Parameters<typeof window.electronAPI.onSyncError>[0]
>[0];

/** device-error 事件载荷（types.d.ts 唯一出处，这里只取形状） */
type DeviceErrorEventData = Parameters<Parameters<typeof window.electronAPI.onDeviceError>[0]>[0];

/**
 * T15a：attach() 的 UI 副作用回调（store 只做状态写 + 事件注册，
 * App.vue 传入自持副作用：事件流 / 列表刷新 / 对话框自动开 / toast）。
 * store 在 handleSyncEvent 状态写**之后**同步调用，时序与 T11a 逐字一致。
 */
export interface DevicesEventOptions {
  onSyncProgress?: (data: SyncProgressEventData, key: string) => void;
  onSyncCompleted?: (data: SyncCompletedEventData, key: string) => void;
  onSyncError?: (data: SyncErrorEventData, key: string) => void;
  onDeviceError?: (data: DeviceErrorEventData) => void;
}

export const useDevicesStore = defineStore('devices', () => {
  const devices = ref<PhysicalDeviceView[]>([]);
  const pending = ref<PendingTransportView[]>([]);
  const loading = ref(false);
  /** 最近一次 list/refresh 错误（null = 正常） */
  const lastError = ref<string | null>(null);
  /** 当前已监控的 serial（legacy 裸 serial + canonical 实例当前 active serial） */
  const monitoredSerials = ref<Set<string>>(new Set());
  /** T5b2：按物理设备记账的监控态（canonicalId → available） */
  const monitoredPhysical = ref<Map<string, boolean>>(new Map());

  /**
   * T1：历史同步进度（单一出处；App.vue 对话框与 DeviceListPanel 共享）。
   * 键 = canonicalId（物理设备）或 legacy 裸 serial：事件键经 syncProgressKey
   *（本 store 内，T11a 起）统一（canonicalId 优先），条目同时带裸 serial
   *（entry.serial）供旧裸表反查 loading。
   *
   * T11a：状态写侧收口到本 store 的 handleSyncEvent（App.vue 监听只剩
   * 一行转发 + 自身 UI 副作用：事件流 / 列表刷新 / 对话框自动开 / toast）。
   * 时序不变量（types.d.ts startSync 注释钉死）：事件在 promise resolve
   * **之前**发出 ⇒ 事件终态是权威；syncHistory 只对「无记录/进行中」的
   * target 条件初始化，**不得**用 promise 结果覆写 handleSyncEvent 已写入
   * 的 completed/error 终态；事件缺失（多窗口迟注册）才用 res.summary 落
   * 终态。禁止在 promise resolve 后补写进度。表驱动回归：
   * test/deviceIdentity/syncProgress.test.ts。
   */
  const syncProgress = ref<Record<string, SyncProgressEntry>>({});

  // T2-adb-rescan：ADB 服务诊断态（null=正常）。store 只持有 IPC 回读的结构化
  // 事实与转发按钮结果，文案判定在 display.ts（adbDiagnosticTitle 等）。
  const adbStatus = ref<AdbDiagnostic | null>(null);
  const adbRescanning = ref(false);

  async function fetchAdbStatus(): Promise<void> {
    try {
      const r = await window.electronAPI.deviceAdbStatus();
      adbStatus.value = r && r.ok ? r.diagnostic : null;
    } catch {
      // 诊断是旁路：读不到按“无诊断”处理，不打扰主流程
      adbStatus.value = null;
    }
  }

  /**
   * 手动「重启 ADB 服务」：成功后主进程已补打过一次 tick，回读列表+诊断
   * 让面板立即反映结果。返回值供组件弹结果提示（文案走 display.ts）。
   */
  async function rescanAdb(): Promise<{
    ok: boolean;
    blocked: boolean;
    blockedBy: string | null;
    error?: string;
  }> {
    if (adbRescanning.value) return { ok: false, blocked: false, blockedBy: null, error: '已在重启中' };
    adbRescanning.value = true;
    try {
      const r = await window.electronAPI.deviceAdbRescan();
      await Promise.all([refreshList(), fetchAdbStatus()]);
      return r;
    } finally {
      adbRescanning.value = false;
    }
  }

  /** 进行中的同步目标：target 键 + 事件裸 serial 键并存（新面板/旧裸表各自命中） */
  const syncingDevices = computed(() => {
    const set = new Set<string>();
    for (const [target, entry] of Object.entries(syncProgress.value)) {
      if (entry && !isSyncTerminal(entry)) {
        set.add(target);
        if (entry.serial && entry.serial !== target) set.add(entry.serial);
      }
    }
    return set;
  });

  // T11-B2：serial/别名 → 展示名 的反查入口。映射构建是 display.ts 纯函数
  // （单一出处），这里只按 devices 派生 computed 转发，刷新列表自动重算。
  const deviceLabelMap = computed(() => buildDeviceLabelMap(devices.value));

  /** 任意已知键（canonicalId / transport serial / 别名）→ 展示名；未知键原样返回 */
  function labelFor(serialOrCanonicalId: string): string {
    return labelForDevice(deviceLabelMap.value, serialOrCanonicalId);
  }

  // 事件订阅引用计数：App.vue 仪表盘卡片常驻 + DeviceListPanel 两个消费者，
  // 只允许一份 onDeviceEvent 订阅、只首拉一次；最后一个消费者 release 才退订。
  let initCount = 0;
  let started = false;
  let unsubscribe: (() => void) | null = null;

  /** 首拉（列表+监控态）+ registry 事件订阅；幂等，多消费者各自 acquire/release */
  function init(): void {
    initCount += 1;
    if (started) return;
    started = true;
    void syncMonitored();
    void refreshList();
    const api = window.electronAPI;
    if (api && typeof api.onDeviceEvent === 'function') {
      unsubscribe = api.onDeviceEvent(() => {
        // 故障切换/无通道保活均可能改变监控灯：canonical 集合不变但 available
        // 会变（保活态），active serial 也会变，两本账一并回读。
        // 事件回调是 fire-and-forget，rejection 必须落 lastError，不能冒泡为 unhandledrejection。
        void syncMonitored().catch((err) => {
          lastError.value = String((err && err.message) || err);
        });
        void refreshList().catch((err) => {
          lastError.value = String((err && err.message) || err);
        });
      });
    }
  }

  /** 配对 init()；最后一个消费者退出时退订（App.vue 生命周期内一般不会触发） */
  function release(): void {
    if (initCount === 0) return;
    initCount -= 1;
    if (initCount > 0) return;
    unsubscribe?.();
    unsubscribe = null;
    started = false;
  }

  async function refreshList(): Promise<void> {
    loading.value = true;
    try {
      const r = await window.electronAPI.deviceList();
      devices.value = r.ok ? r.devices : [];
      pending.value = r.ok ? r.pending : [];
      lastError.value = r.ok ? null : r.error ?? '读取设备列表失败';
    } finally {
      loading.value = false;
    }
  }

  /** 手动“刷新设备”：立即触发一次主进程识别 tick，再回读视图 */
  async function refreshNow(): Promise<void> {
    loading.value = true;
    try {
      const r = await window.electronAPI.deviceRefresh();
      if (!r.ok) lastError.value = r.error ?? '识别失败';
    } finally {
      loading.value = false;
    }
    await refreshList();
  }

  async function setRoutePreference(
    canonicalId: string,
    preference: RoutePreference,
  ): Promise<boolean> {
    const r = await window.electronAPI.deviceSetRoutePreference(canonicalId, preference);
    if (r.ok) await refreshList();
    return r.ok;
  }

  async function startMonitoring(canonicalId: string): Promise<{ ok: boolean; error?: string }> {
    const r = await window.electronAPI.startMonitoring(canonicalId);
    if (r.success) {
      await syncMonitored();
      return { ok: true };
    }
    return { ok: false, error: r.error ?? '启动监控失败' };
  }

  async function stopMonitoring(canonicalId: string): Promise<void> {
    // T5b2：停监控按 canonicalId（保活态 activeSerial 可能为 null，旧签名会直接
    // return 导致停不掉）；主进程内部自行回收当前 active serial 上的录音跟踪。
    // rejection 落 lastError 兜住，避免冒出 unhandledrejection。
    await window.electronAPI.stopMonitoring(canonicalId).catch((err) => {
      lastError.value = String((err && err.message) || err);
    });
    await syncMonitored().catch((err) => {
      lastError.value = String((err && err.message) || err);
    });
  }

  async function syncMonitored(): Promise<void> {
    const [list, physical] = await Promise.all([
      window.electronAPI.getMonitoredDevices(),
      window.electronAPI.getMonitoredPhysicalDevices(),
    ]);
    monitoredSerials.value = new Set(list);
    monitoredPhysical.value = new Map(physical.map((p) => [p.canonicalId, p.available]));
  }

  /**
   * T1：启动（并等待）一轮历史同步。target = canonicalId（物理设备行）|
   * legacy 裸 serial（旧裸表行），主进程 resolveSyncMonitor 双支持。
   * promise 在同步完成后才 resolve：终态以事件写入为准（单窗口 IPC 保序，
   * 事件先于 resolve 到达）；仅当事件缺失/未到终态（多窗口迟注册监听，
   * 交接文档:184 边角）才用 res.summary 直接落 completed 终态，保证按钮
   * 一定能从 loading 复原。rejection 不冒出，统一 {ok:false,error}。
   */
  async function syncHistory(target: string): Promise<{ ok: boolean; error?: string }> {
    let r: { success: boolean; message?: string; error?: string; summary?: SyncCompletedSummary };
    try {
      r = await window.electronAPI.startSync(target);
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
    if (r.success) {
      const cur = syncProgress.value[target];
      if (!isSyncTerminal(cur)) {
        syncProgress.value[target] = r.summary
          ? buildCompletedEntry(r.summary)
          : initialSyncEntry();
      }
      return { ok: true };
    }
    return { ok: false, error: r.message || r.error || '启动同步失败' };
  }

  /** T1：取消同步（与 syncHistory 同口径 target） */
  async function cancelSync(target: string): Promise<{ ok: boolean }> {
    try {
      const r = await window.electronAPI.cancelSync(target);
      return { ok: r.success };
    } catch {
      return { ok: false };
    }
  }

  /**
   * T11a：同步事件写入的**唯一入口**（原 App.vue 三个监听里的状态写逻辑
   * 逐字搬入）。键 = syncProgressKey（canonicalId || serial），无条目时以
   * initialSyncEntry 建条目；progress 按阶段写 current/total（sms 顺带
   * pdfCount）；completed 落终态 + completed 汇总（cancelled 一并记录）；
   * error 落终态 + 错误文本。返回进度键供 App 写事件流 / toast（同一口径，
   * 避免第二处键逻辑）。
   * 本方法**只**被 IPC 事件回调调用；syncHistory（promise 侧）不得调用它
   * 补写终态——见 syncProgress 状态声明处的时序不变量。
   */
  function handleSyncEvent(kind: 'progress', data: SyncProgressEventData): string;
  function handleSyncEvent(kind: 'completed', data: SyncCompletedEventData): string;
  function handleSyncEvent(kind: 'error', data: SyncErrorEventData): string;
  function handleSyncEvent(
    kind: 'progress' | 'completed' | 'error',
    data: SyncEventKeyData &
      Partial<SyncProgressEventData> &
      Partial<SyncCompletedEventData> &
      Partial<SyncErrorEventData>,
  ): string {
    const key = syncProgressKey(data);
    let entry = syncProgress.value[key];
    if (!entry) {
      entry = initialSyncEntry(data.serial);
      syncProgress.value[key] = entry;
    }
    if (kind === 'progress') {
      const d = data as SyncProgressEventData;
      entry.phase = d.phase;
      if (d.phase === 'calls') {
        entry.calls = { current: d.current, total: d.total };
      } else if (d.phase === 'sms') {
        entry.sms = { current: d.current, total: d.total };
        if (d.pdfCount !== undefined) entry.pdfCount = d.pdfCount;
      } else if (d.phase === 'mms') {
        entry.mms = { current: d.current, total: d.total };
      }
    } else if (kind === 'completed') {
      const d = data as SyncCompletedEventData;
      entry.phase = 'completed';
      entry.completed = { calls: d.calls, sms: d.sms, mms: d.mms, cancelled: d.cancelled };
    } else {
      const d = data as SyncErrorEventData;
      entry.phase = 'error';
      entry.error = d.error;
    }
    return key;
  }

  /**
   * T15a：同步三事件 + device-error 的**唯一 IPC 注册点**（原 App.vue
   * onMounted 里的 4 个监听搬入本 store）。每频道恰好一个监听器，
   * attach 幂等（重复调用先卸再装，不叠监听）；detach() 全量反订阅。
   * 状态写仍只走 handleSyncEvent（T11a 唯一入口，语义与时序不变量一字不动）；
   * App 的 UI 副作用（事件流 / 6 列表刷新 / 对话框自动开 / error toast）
   * 通过 opts 回调在状态写后**同步**触发——与旧「监听体内先 handleSyncEvent
   * 再副作用」逐字同序，选回调而非 store 状态 watch 是为了不引入
   * Vue 异步 flush 造成的时序漂移（T7b 敏感区）。
   * 模块顶层不注册任何监听器：只能由组件 onMounted 显式调用。
   * ⚠ **根级 API**：attach/detach 只由 App 根组件调用；页面组件只读 store
   * 状态、不得调 attach/detach——重复 attach 会先卸再装，悄悄劫走根级注册的
   * opts 副作用回调（现状仅 App 一个调用方；切片新增页面时守此约定，
   * 引用计数保护归切片期卡收口）。
   */
  const eventUnsubscribers: (() => void)[] = [];

  function attach(opts?: DevicesEventOptions): void {
    detach();
    const api = typeof window !== 'undefined' ? window.electronAPI : undefined;
    if (!api) return;
    // 逐频道守卫（与 cases store attach 同口径：单桥缺失不牵连其余频道）
    const reg = (off: (() => void) | undefined | void) => {
      if (typeof off === 'function') eventUnsubscribers.push(off);
    };
    if (typeof api.onSyncProgress === 'function') {
      reg(
        api.onSyncProgress((data) => {
          const key = handleSyncEvent('progress', data);
          opts?.onSyncProgress?.(data, key);
        }),
      );
    }
    if (typeof api.onSyncCompleted === 'function') {
      reg(
        api.onSyncCompleted((data) => {
          const key = handleSyncEvent('completed', data);
          opts?.onSyncCompleted?.(data, key);
        }),
      );
    }
    if (typeof api.onSyncError === 'function') {
      reg(
        api.onSyncError((data) => {
          const key = handleSyncEvent('error', data);
          opts?.onSyncError?.(data, key);
        }),
      );
    }
    if (typeof api.onDeviceError === 'function') {
      reg(api.onDeviceError((data) => opts?.onDeviceError?.(data)));
    }
  }

  /** 配对 attach()：全量反订阅（渲染层卸载期订阅失效可忽略，逐项 try/catch）。 */
  function detach(): void {
    for (const off of eventUnsubscribers.splice(0)) {
      try {
        off();
      } catch {
        /* detach 时的反订阅异常可忽略 */
      }
    }
  }

  return {
    devices,
    pending,
    loading,
    lastError,
    monitoredSerials,
    refreshList,
    refreshNow,
    setRoutePreference,
    startMonitoring,
    stopMonitoring,
    syncMonitored,
    monitoredPhysical,
    deviceLabelMap,
    labelFor,
    syncProgress,
    syncingDevices,
    syncHistory,
    cancelSync,
    handleSyncEvent,
    adbStatus,
    adbRescanning,
    fetchAdbStatus,
    rescanAdb,
    init,
    release,
    attach,
    detach,
  };
});
