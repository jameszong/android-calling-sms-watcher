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
} from '../deviceIdentity/syncProgress';
import type { SyncCompletedSummary, SyncProgressEntry } from '../deviceIdentity/syncProgress';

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
   * 键 = canonicalId（物理设备）或 legacy 裸 serial：事件键由 App.vue 经
   * syncProgressKey(data) 统一（canonicalId 优先），条目同时带裸 serial
   *（entry.serial）供旧裸表反查 loading。状态写侧在 App.vue 的同步事件
   * 监听（与 T4 前同一位置，只改写入目标），本 store 持有状态 + 动作。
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
    adbStatus,
    adbRescanning,
    fetchAdbStatus,
    rescanAdb,
    init,
    release,
  };
});
