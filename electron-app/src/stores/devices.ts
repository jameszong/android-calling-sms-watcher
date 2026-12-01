/**
 * 设备折叠视图 store（T4）。
 *
 * 纪律（CLAUDE.md 第 4 节）：store 只转发 IPC 与事件、持有物理设备视图，
 * 不放任何文案/徽标口径（那些在 src/deviceIdentity/display.ts，纯函数可单测）。
 *
 * ⑤b（任务书 §5.1.3）：
 *  - monitor / sync / monitored 全部换 `device:*` 新通道（旧名 @deprecated 停调，
 *    envelope 直接用 ok 字段，零字符串嗅探=O 裁决）；
 *  - connect / pairAndConnect / disconnect / renameDevice 自 App.vue 迁入；
 *    （fetchPhoneNumber 未迁：原型屏 8 无手机号动作列，device:phoneNumber
 *      渲染层零消费 → 任务书 §4.1 预授权的 parity 降级候选，偏差已自报）；
 *  - 采集事件日志 events/addEvent（M 裁决，>100 截断语义不变）。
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
import { useEc20Store } from './ec20';
import {
  buildCompletedEntry,
  initialSyncEntry,
  isSyncTerminal,
  syncProgressKey,
} from '../deviceIdentity/syncProgress';
import type { SyncCompletedSummary, SyncProgressEntry } from '../deviceIdentity/syncProgress';
import type { DeviceCapabilities } from '../deviceCompat';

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
 * ⑤b（M 裁决）：采集事件日志迁入本 store（原 App.vue :746/:1105-1119）。
 * 条目形状与迁移前逐字一致（time=toLocaleString 串 / type / serial / data 字符串化）。
 */
export interface CollectionEvent {
  time: string;
  type: string;
  serial: string;
  data: string;
}

/* ==================== B5（2026-11-13 辅助 APK 初始化引导）契约消费口径 ====================
 * 后端三 IPC（Nick B5，main/preload/types.d.ts 已落地）：
 *   helperApkInfo()              ⇒ {ok, path?, sha256?, size?, error?}
 *   helperInstall({target})      ⇒ {ok, apkPath?, error?}   （只安装随包本地 APK，零网络）
 *   helperOpenSettings({target}) ⇒ {ok, error?}   （只跳转系统授权页，不代点开关）
 * 信封权威形状经 types.d.ts 的全局 electronAPI 声明 type-only 派生（零本地手抄，
 * Parameters/Awaited 先例同文件 SyncProgressEventData）；target=canonicalId 或裸 serial，
 * 与 loadCapabilities 同口径。渲染层不 import ../helper/*（④a 第五红线同族纪律）。 */

/** 随包 APK 信息信封（单源=types.d.ts 声明推导；失败带 error 原文） */
export type HelperApkInfoEnvelope = Awaited<ReturnType<typeof window.electronAPI.helperApkInfo>>;

/** helperInstall / helperOpenSettings 的渲染层投影（失败必须带 error 原文供 ElMessage.error 转述） */
export interface HelperActionEnvelope {
  ok: boolean;
  error?: string;
}

/**
 * 事件类型 → el-tag type（原 App.vue eventTagType 逐字搬入，导出纯函数供
 * DevicePage import；主进程 emit 侧 '短信'/'SMS' 混写不动=不变量，M 裁决）。
 */
export function eventTagType(type: string): 'success' | 'warning' | 'danger' | 'info' {
  if (type.includes('短信') || type.includes('SMS')) return 'success';
  if (type.includes('通话') || type.includes('Call')) return 'warning';
  if (type.includes('错误')) return 'danger';
  return 'info';
}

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

/**
 * 收尾卡 §2-J：同步总体进度百分比（各 phase 33% 权重 / 初始 5% / cap 99，
 * 原 App.vue :392-411 算术逐字搬入）。devices store 拥有 syncProgress 状态 →
 * 派生同文件（单一出处）；纯函数、表驱动测试（test/stores.closingCard.test.ts describe「syncOverallPercentage」）。
 * 入参 = 单设备进度记录（syncProgress[目标键]，可能尚未有首帧 ⇒ undefined）。
 */
export function syncOverallPercentage(s: SyncProgressEntry | undefined): number {
  if (!s) return 0;
  // Each phase contributes 33% (calls, sms, mms)
  let pct = 0;
  const phases = ['calls', 'sms', 'mms'] as const;
  for (const ph of phases) {
    const phaseData = s[ph];
    if (phaseData && phaseData.total > 0) {
      pct += (phaseData.current / phaseData.total) * (1 / 3);
    }
  }
  // If no phases have data yet, but a phase is in progress
  if (pct === 0 && s.phase) {
    return 5; // Show initial progress
  }
  return Math.min(Math.round(pct * 100), 99);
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
   * L-C：设备能力快照（key = canonicalId，无 canonical 的调用方退化为裸 serial——
   * 与 syncProgressKey 同口径）。数据源唯一 = device:capabilities IPC（后端 TTL 缓存
   * 负责新鲜度，store 只做呈现缓存）；判定/文案在 rendererUtil/deviceCompatDisplay。
   * 装载策略：refreshList / startMonitoring 之后对「已监控」设备**串行**补载
   * （loadCapabilitiesForMonitored 一次只跑一台，避免多设备并发 adb shell 风暴）；
   * 已有缓存的目标默认跳过（refresh=true 强制重探＝「重新检测」按钮）。
   */
  const capabilities = ref<Map<string, DeviceCapabilities>>(new Map());
  /** 每目标加载态（true=在途；undefined/false=空闲） */
  const capabilitiesLoading = ref<Record<string, boolean>>({});
  /** 每目标最近一次错误（成功回填后清除；缓存旧值保留不清零——失败不谎报为空） */
  const capabilitiesError = ref<Record<string, string>>({});

  /** 同目标在途合流：重复 loadCapabilities 返回同一 Promise，不叠发 IPC */
  const capabilitiesInFlight = new Map<string, Promise<void>>();
  /** 已监控设备补载扫掠的并发闩（扫掠中再次触发直接复用，不排第二队） */
  let capabilitiesSweep: Promise<void> | null = null;

  /**
   * 拉取一台设备的能力快照。refresh=false 且已有缓存 ⇒ no-op（0 次 IPC）；
   * IPC envelope 直用（ok 判定零字符串嗅探，⑤b O 裁决口径），失败只写
   * capabilitiesError[target]，既有缓存保留。
   * L-C 评审 P2-4：refresh=true 命中在途（非 refresh 的旧探针）时**不吞**——
   * 先等旧轮落定（其内部已吞错，catch 只兜意外 rejection），再发真正的重探；
   * 否则「重新检测」按钮撞上首屏扫掠会绿色地什么都不发生。
   */
  function loadCapabilities(target: string, refresh = false): Promise<void> {
    if (!target) return Promise.resolve();
    if (!refresh && capabilities.value.has(target)) return Promise.resolve();
    const running = capabilitiesInFlight.get(target);
    if (running) {
      if (!refresh) return running;
      return running
        .catch(() => undefined)
        .then(() => loadCapabilities(target, true));
    }
    const p = (async () => {
      capabilitiesLoading.value = { ...capabilitiesLoading.value, [target]: true };
      try {
        const r = await window.electronAPI.deviceCapabilities({ target, refresh });
        if (r.ok) {
          const next = new Map(capabilities.value);
          next.set(target, r.capabilities);
          capabilities.value = next;
          const errs = { ...capabilitiesError.value };
          delete errs[target];
          capabilitiesError.value = errs;
        } else {
          capabilitiesError.value = { ...capabilitiesError.value, [target]: r.error };
        }
      } catch (err) {
        capabilitiesError.value = {
          ...capabilitiesError.value,
          [target]: String((err as Error)?.message ?? err),
        };
      } finally {
        const l = { ...capabilitiesLoading.value };
        delete l[target];
        capabilitiesLoading.value = l;
        capabilitiesInFlight.delete(target);
      }
    })();
    capabilitiesInFlight.set(target, p);
    return p;
  }

  /**
   * 已监控在线设备的串行补载（每台一次 loadCapabilities，缓存命中零 IPC）。
   * 扫掠闩：上一轮未结束则返回同一 Promise（不并发第二队）。
   */
  function loadCapabilitiesForMonitored(): Promise<void> {
    if (capabilitiesSweep) return capabilitiesSweep;
    const sweep = (async () => {
      for (const d of devices.value) {
        if (!d.online) continue;
        if (monitoredPhysical.value.get(d.canonicalId) !== true) continue;
        await loadCapabilities(d.canonicalId || d.activeTransportSerial || '');
      }
    })();
    capabilitiesSweep = sweep;
    void sweep.finally(() => {
      if (capabilitiesSweep === sweep) capabilitiesSweep = null;
    });
    return sweep;
  }

  /* ==================== B5（2026-11-13 辅助 APK 初始化引导）三 IPC 的 store 侧 ====================
   * IPC 归属本 store（组件零直调红线）；target=canonicalId 或裸 serial，与 loadCapabilities 同口径；
   * 信封形状单源见模块顶层注释（types.d.ts 全局声明派生，零手抄）；
   * helperInstall 只安装随包本地 APK（零网络）；失败全部收敛为 {ok:false,error}，永不抛。
   */

  /** 最近一次随包 APK 信息（null=未读过） */
  const helperApk = ref<HelperApkInfoEnvelope | null>(null);
  const helperApkLoading = ref(false);
  /** 每目标安装/授权页操作在途（按钮 loading 按 target 记账，同 capabilitiesLoading 口径） */
  const helperBusy = ref<Record<string, boolean>>({});

  /**
   * 读取随包 APK 信息（卡顶「随包 APK」行）。force=false 且已有结果 ⇒ 不重发；
   * 失败/桥缺席 ⇒ 结果**写入 helperApk**（呈现侧要能看见失败原文），永不 reject。
   */
  async function loadHelperApkInfo(force = false): Promise<HelperApkInfoEnvelope | null> {
    if (!force && helperApk.value) return helperApk.value;
    const api = typeof window !== 'undefined' ? window.electronAPI : undefined;
    helperApkLoading.value = true;
    try {
      if (!api) {
        helperApk.value = { ok: false, error: 'Electron 桥不可用' };
      } else {
        const r = await api.helperApkInfo();
        helperApk.value = r ?? { ok: false, error: 'helperApkInfo 未返回信封' };
      }
    } catch (err) {
      helperApk.value = { ok: false, error: String((err as Error)?.message ?? err) };
    } finally {
      helperApkLoading.value = false;
    }
    return helperApk.value;
  }

  /** 安装/打开授权页共用编排：空目标拒发、同目标在途互斥、rejection 收敛为 {ok:false,error} */
  async function runHelperAction(
    kind: 'install' | 'openSettings',
    target: string,
  ): Promise<HelperActionEnvelope> {
    if (!target) return { ok: false, error: '未指定目标设备' };
    if (helperBusy.value[target]) return { ok: false, error: '该设备已有辅助 APK 操作在途' };
    const api = typeof window !== 'undefined' ? window.electronAPI : undefined;
    if (!api) return { ok: false, error: 'Electron 桥不可用' };
    helperBusy.value = { ...helperBusy.value, [target]: true };
    try {
      const r =
        kind === 'install'
          ? await api.helperInstall({ target })
          : await api.helperOpenSettings({ target });
      if (r && r.ok) return { ok: true };
      return { ok: false, error: r?.error ?? '操作失败' };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    } finally {
      const next = { ...helperBusy.value };
      delete next[target];
      helperBusy.value = next;
    }
  }

  /** 安装随包辅助 APK 到目标设备（组件侧必须先经确认框；成功后组件负责刷新能力快照） */
  function installHelper(target: string): Promise<HelperActionEnvelope> {
    return runHelperAction('install', target);
  }

  /** 在目标手机上打开辅助 APK 的授权设置页（只跳转，不代点任何权限开关） */
  function openHelperSettings(target: string): Promise<HelperActionEnvelope> {
    return runHelperAction('openSettings', target);
  }

  /**
   * ⑤b（M 裁决）：采集事件日志（原 App.vue `events`，逐字语义：unshift + >100 截断）。
   * 展示位在 DevicePage；写入方＝App 根挂载的 attach 回调与通信 eventHooks。
   */
  const events = ref<CollectionEvent[]>([]);

  function addEvent(type: string, serial: string, data: unknown): void {
    events.value.unshift({
      time: new Date().toLocaleString(),
      type,
      serial,
      data: typeof data === 'string' ? data : JSON.stringify(data),
    });
    if (events.value.length > 100) events.value.length = 100;
  }

  function clearEvents(): void {
    events.value = [];
  }

  /**
   * T1：历史同步进度（单一出处；App.vue 对话框与 DeviceListPanel 共享）。
   * 键 = canonicalId（物理设备）或 legacy 裸 serial：事件键经 syncProgressKey
   *（本 store 内，T11a 起）统一（canonicalId 优先），条目同时带裸 serial
   *（entry.serial）供旧裸表反查 loading。
   *
   * T11a：状态写侧收口到本 store 的 handleSyncEvent（App.vue 监听只剩
   * 一行转发 + 自身 UI 副作用：事件流 / 列表刷新 / 对话框自动开 / toast）。
   * 时序不变量（types.d.ts deviceSyncStart 注释钉死，⑤ parity 后唯一出处）：事件在 promise resolve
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

  /**
   * 任意已知键（canonicalId / transport serial / 别名 / `ec20:` device_id）→ 展示名；
   * 未知键原样返回。
   *
   * P1-U1（EC20）：`ec20:` 前缀键先查 ec20 store 的标签表（唯一数据源 =
   * ec20:list 的 display_name / 尾号投影，**不写 device_names**，完整 IMEI 绝不出；
   * miss 按键尾 4 位回退「EC20 尾号<tail>」，绝不原样穿透生产形状 `ec20:<15位IMEI>`）；
   * 其余键走原 ADB/canonical 标签表，行为零变化。ec20 store 未 start / 无设备时
   * label 表为空，`ec20:` 键回落尾号兜底/「EC20」——不编造、不穿透 IMEI。
   */
  function labelFor(serialOrCanonicalId: string): string {
    const key = (serialOrCanonicalId ?? '').trim();
    if (key.startsWith('ec20:')) {
      const ec20 = useEc20Store();
      return ec20.labelFor(key);
    }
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
    // L-C 微调：原「syncMonitored + refreshList 各自 void」改为 both 落定后再扫一次能力——
    // 首启时 monitoredPhysical 可能晚于 devices 落定，refreshList 内置扫掠会空跑；
    // 两本账都齐后再补一轮，保证首屏已监控设备的能力标签不缺席。
    // rejection 落 lastError 不冒泡（与下方 device-event 回调同口径）。
    void Promise.all([
      syncMonitored().catch((err) => {
        lastError.value = String((err && err.message) || err);
      }),
      refreshList().catch((err) => {
        lastError.value = String((err && err.message) || err);
      }),
    ]).then(() => loadCapabilitiesForMonitored());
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
    // L-C：列表落定后串行补载已监控设备能力（loadCapabilities 内部吞错永不 reject，
    // 缓存命中零 IPC，扫掠闩防排第二队 ⇒ 这里无需 catch）。
    void loadCapabilitiesForMonitored();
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

  /** ⑤b：换 device:monitorStart（O 裁决 envelope.ok 直用；target=canonicalId 口径不变） */
  async function startMonitoring(canonicalId: string): Promise<{ ok: boolean; error?: string }> {
    const r = await window.electronAPI.deviceMonitorStart({ target: canonicalId });
    if (r.ok) {
      await syncMonitored();
      // L-C：新开监控 = 该设备进入能力扫掠射程（缓存命中零 IPC，闩防重队）
      void loadCapabilitiesForMonitored();
      return { ok: true };
    }
    return { ok: false, error: r.error ?? '启动监控失败' };
  }

  /** ⑤b：换 device:monitorStop（T5b2 按 canonicalId 停 + rejection 落 lastError 语义不变） */
  async function stopMonitoring(canonicalId: string): Promise<void> {
    // T5b2：保活态 activeSerial 可能为 null，停监控一律按 canonicalId；
    // 主进程内部自行回收当前 active serial 上的录音跟踪。
    await window.electronAPI.deviceMonitorStop({ target: canonicalId }).catch((err) => {
      lastError.value = String((err && err.message) || err);
    });
    await syncMonitored().catch((err) => {
      lastError.value = String((err && err.message) || err);
    });
  }

  /** ⑤b：换 device:monitored / device:monitoredPhysical（{rows} 信封解包） */
  async function syncMonitored(): Promise<void> {
    const [list, physical] = await Promise.all([
      window.electronAPI.deviceMonitored(),
      window.electronAPI.deviceMonitoredPhysical(),
    ]);
    monitoredSerials.value = new Set(list.rows);
    monitoredPhysical.value = new Map(physical.rows.map((p) => [p.canonicalId, p.available]));
  }

  /* ===== ⑤b 设备操作（原 App.vue :1179-1222 迁入；O 裁决：成功判定在主进程，
     本 store 直接用 envelope.ok，零字符串嗅探；成功后 refreshNow 对齐旧
     getDevices() 刷新语义。ElMessage 反馈留组件层。） ===== */

  /** 无线直连：address = 'ip:port' */
  async function connect(address: string): Promise<{ ok: boolean; error?: string }> {
    try {
      const r = await window.electronAPI.deviceConnect({ address });
      if (r.ok) await refreshNow();
      return r;
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /**
   * 「配对并连接」组合（main.js :507-508 注释点名交给 ⑤b store）：
   * devicePair(ip, **配对端口**, code) 成功 → deviceConnect(ip:连接端口)。
   * stage 区分失败位置：'pair'=配对即败；'connect'=配对成功但连接失败
   * （组件据此 warning vs error，对齐旧 UI 两种文案）。
   */
  async function pairAndConnect(input: {
    ip: string;
    port: string;
    pairPort: string;
    pairCode: string;
  }): Promise<{ ok: boolean; error?: string; stage?: 'pair' | 'connect' }> {
    try {
      const pair = await window.electronAPI.devicePair({
        ip: input.ip,
        port: input.pairPort,
        code: input.pairCode,
      });
      if (!pair.ok) return { ok: false, error: pair.error ?? '配对失败', stage: 'pair' };
      const conn = await window.electronAPI.deviceConnect({ address: `${input.ip}:${input.port}` });
      if (!conn.ok) {
        return { ok: false, error: conn.error ?? 'adb connect 失败', stage: 'connect' };
      }
      await refreshNow();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err), stage: 'pair' };
    }
  }

  /** 断开无线 transport：target = 行的 activeTransportSerial（离线行不发起） */
  async function disconnect(target: string): Promise<{ ok: boolean; error?: string }> {
    try {
      const r = await window.electronAPI.deviceDisconnect({ target });
      if (r.ok) await refreshNow();
      return r;
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /**
   * N 裁决（红线修复）：别名写入唯一 store 路径（原 DeviceListPanel 直调
   * electronAPI.deviceSetDisplayName 收编）。displayName=null = 恢复默认
   * （主进程读时回落型号兜底，T11-B2 语义不变）；成功后 refreshList。
   */
  async function renameDevice(
    canonicalId: string,
    displayName: string | null,
  ): Promise<{ ok: boolean; error?: string }> {
    try {
      const r = await window.electronAPI.deviceSetDisplayName(canonicalId, displayName);
      if (!r.ok) return { ok: false, error: r.error ?? '别名保存失败' };
      await refreshList();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /**
   * 2026-12-01 法院签收回执 v2 / A1：双卡本机号码编辑/清空（device:ownNumbersSet）。
   * primary/secondary：字符串=归一后落库、null/''=清空；成功后刷新设备列表
   * （ownNumber/ownNumber2 回填到行视图）；失败返回 {ok:false,error}。
   */
  async function setOwnNumbers(
    deviceId: string,
    primary: string | null,
    secondary: string | null,
  ): Promise<{ ok: boolean; canonicalId?: string; primary?: string | null; secondary?: string | null; error?: string }> {
    try {
      const r = await window.electronAPI.deviceOwnNumbersSet({ deviceId, primary, secondary });
      if (!r.ok) return { ok: false, error: r.error ?? '保存失败' };
      await refreshList();
      return { ok: true, canonicalId: r.canonicalId, primary: r.primary, secondary: r.secondary };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /**
   * 2026-12-01 法院签收回执 v2 / A1：自动读取设备当前 SIM 号码（device:autoPhoneNumbers，只读）。
   * 成功返回 [{subId, slotIndex, number}]（可空数组）；失败 {ok:false,error}；
   * 不触发列表刷新（读取≠写库，组件自行决定是否回填编辑框）。
   */
  async function autoPhoneNumbers(
    deviceId: string,
  ): Promise<{ ok: boolean; numbers?: Array<{ subId: number; slotIndex: number; number: string }>; error?: string }> {
    try {
      const r = await window.electronAPI.deviceAutoPhoneNumbers({ deviceId });
      if (!r.ok) return { ok: false, error: r.error ?? '读取失败' };
      return { ok: true, numbers: r.numbers };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /**
   * T1：启动（并等待）一轮历史同步。target = canonicalId（物理设备行）|
   * legacy 裸 serial（旧裸表行），主进程 resolveSyncMonitor 双支持。
   * promise 在同步完成后才 resolve：终态以事件写入为准（单窗口 IPC 保序，
   * 事件先于 resolve 到达）；仅当事件缺失/未到终态（多窗口迟注册监听，
   * 交接文档:184 边角）才用 res.summary 直接落 completed 终态，保证按钮
   * 一定能从 loading 复原。rejection 不冒出，统一 {ok:false,error}。
   */
  // ⑤b：换 device:syncStart（envelope {ok,error?,message?,summary?}；失败时主进程
  // 已把 message||error 归并进 error，D-1 追认 summary 超集不得丢——兜底依赖它）。
  async function syncHistory(target: string): Promise<{ ok: boolean; error?: string }> {
    let r: { ok: boolean; error?: string; summary?: SyncCompletedSummary };
    try {
      r = await window.electronAPI.deviceSyncStart({ target });
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
    if (r.ok) {
      const cur = syncProgress.value[target];
      if (!isSyncTerminal(cur)) {
        syncProgress.value[target] = r.summary
          ? buildCompletedEntry(r.summary)
          : initialSyncEntry();
      }
      return { ok: true };
    }
    return { ok: false, error: r.error || '启动同步失败' };
  }

  /** T1：取消同步（与 syncHistory 同口径 target；⑤b 换 device:syncCancel） */
  async function cancelSync(target: string): Promise<{ ok: boolean }> {
    try {
      const r = await window.electronAPI.deviceSyncCancel({ target });
      return { ok: r.ok };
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
      // E4B（2026-11-16）：解构掉传输壳 serial/canonicalId 后，完整 summary
      // 整体落入 entry.completed，**不得再手工挑键**——手工挑键正是曾把 E3A
      // 的 skippedByCapability 弄丢的事故形状（事件路径灰「已跳过」行永不显示）；
      // 之后任何 additive 字段（queryError/未来新增）都必须自动透传。
      const { serial: _serial, canonicalId: _canonicalId, ...summary } = d;
      entry.completed = summary;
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
    // L-C：设备能力快照（呈现判定在 deviceCompatDisplay，本 store 只持数据）
    capabilities,
    capabilitiesLoading,
    capabilitiesError,
    loadCapabilities,
    loadCapabilitiesForMonitored,
    // B5：辅助 APK 初始化引导（随包信息 + 安装/授权页两动作；IPC 归属本 store，组件零直调）
    helperApk,
    helperApkLoading,
    helperBusy,
    loadHelperApkInfo,
    installHelper,
    openHelperSettings,
    // ⑤b：设备操作与采集事件日志
    connect,
    pairAndConnect,
    disconnect,
    renameDevice,
    setOwnNumbers,
    autoPhoneNumbers,
    events,
    addEvent,
    clearEvents,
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
