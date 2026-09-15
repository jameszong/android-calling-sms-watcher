/**
 * 设备折叠视图 store（T4）。
 *
 * 纪律（CLAUDE.md 第 4 节）：store 只转发 IPC 与事件、持有物理设备视图，
 * 不放任何文案/徽标口径（那些在 src/deviceIdentity/display.ts，纯函数可单测）。
 */
import { defineStore } from 'pinia';
import { ref } from 'vue';
import type {
  PendingTransportView,
  PhysicalDeviceView,
} from '../deviceIdentity/transportRegistry';
import type { RoutePreference } from '../deviceIdentity/deviceRepository';

export const useDevicesStore = defineStore('devices', () => {
  const devices = ref<PhysicalDeviceView[]>([]);
  const pending = ref<PendingTransportView[]>([]);
  const loading = ref(false);
  /** 最近一次 list/refresh 错误（null = 正常） */
  const lastError = ref<string | null>(null);
  /** 当前已监控的 serial（旧 DeviceMonitor 按裸 serial 记账，M1 维持） */
  const monitoredSerials = ref<Set<string>>(new Set());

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
        // active serial 可能因故障切换变化，监控状态按 serial 记账（M1），一并回读。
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

  async function stopMonitoring(canonicalId: string, activeSerial: string | null): Promise<void> {
    if (!activeSerial) return;
    // 函数签名保持 void（T5b2 canonical 化时再统一收窄错误返回）；两个 IPC 的
    // rejection 都落 lastError 兜住，避免冒出 unhandledrejection；成功路径不变。
    await window.electronAPI.stopMonitoring(activeSerial).catch((err) => {
      lastError.value = String((err && err.message) || err);
    });
    await syncMonitored().catch((err) => {
      lastError.value = String((err && err.message) || err);
    });
  }

  async function syncMonitored(): Promise<void> {
    const list = await window.electronAPI.getMonitoredDevices();
    monitoredSerials.value = new Set(list);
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
    init,
    release,
  };
});
