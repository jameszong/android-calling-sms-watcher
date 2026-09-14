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
    await window.electronAPI.stopMonitoring(activeSerial);
    await syncMonitored();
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
  };
});
