/**
 * EC20 渲染层 store（P1-U1，2026-11-23）。
 *
 * 纪律（CLAUDE.md §4）：
 *  - store 只转发 IPC 与持有状态/列表；文案/判定全在
 *    `rendererUtil/ec20Display.ts`（纯函数，唯一出处）；
 *  - 轮询模型：U1 无事件流，start() 首拉 status+list 并起 5s 状态轮询；
 *    stop() 清定时器，卸载后零 IPC（无泄漏）；
 *  - 信封直用：ec20:status/list/reconnect/smsSend 全部 envelope.ok 判定，
 *    零字符串嗅探；rejection 归并 {ok:false,error} 不冒出；
 *  - 诚实口径：sendSms 原样转发结果——submitted 绝不在渲染层升格为 delivered；
 *  - 标签：labelFor 只走本 store 的 ec20 标签表（`ec20:` 键命中；miss 按
 *    键尾 4 位回退「EC20 尾号<tail>」，完整 IMEI 绝不穿透）；ADB 键原样返回
 *    （行为零变化）。
 */

import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import {
  buildEc20LabelMap,
  ec20LabelForDeviceId,
  type Ec20DeviceView,
  type Ec20Status,
  type Ec20SmsSendResult,
} from '../rendererUtil/ec20Display';

/** 状态轮询间隔（ms）：U1 无事件流，5s 足够反映模块在线/注册态。 */
export const EC20_STATUS_POLL_MS = 5000;

type Ec20StatusEnvelope = Awaited<ReturnType<typeof window.electronAPI.ec20Status>>;
type Ec20DeviceListEnvelope = Awaited<ReturnType<typeof window.electronAPI.ec20List>>;
type Ec20ReconnectEnvelope = Awaited<ReturnType<typeof window.electronAPI.ec20Reconnect>>;

function api(): typeof window.electronAPI | undefined {
  return typeof window !== 'undefined' ? window.electronAPI : undefined;
}

export const useEc20Store = defineStore('ec20', () => {
  /** 最近一次 ec20:status 快照（服务缺席也返回合法 status，无需判空兜底） */
  const status = ref<Ec20Status | null>(null);
  /** 全部已登记 EC20 设备（含缺席/离线；只带脱敏 IMEI） */
  const devices = ref<Ec20DeviceView[]>([]);
  /** 最近一次读/写错误（null=正常）；rejection 归并不冒出 */
  const lastError = ref<string | null>(null);

  /* ==================== 轮询生命周期 ==================== */

  let pollTimer: ReturnType<typeof setInterval> | null = null;

  /**
   * 首拉 status+list，并起状态轮询（list 低频——设备表变化慢，
   * 每轮只刷 status；列表刷新留给显式 refreshDevices / 打开面板时）。
   * 幂等：重复 start 不叠定时器。
   */
  function start(): void {
    if (pollTimer !== null) return;
    void refreshStatus();
    void refreshDevices();
    pollTimer = setInterval(() => {
      void refreshStatus();
    }, EC20_STATUS_POLL_MS);
  }

  /** 停止轮询（幂等）；卸载后不再发任何 IPC。 */
  function stop(): void {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  /* ==================== IPC 转发（信封直用） ==================== */

  async function refreshStatus(): Promise<void> {
    const bridge = api();
    if (!bridge) {
      lastError.value = 'Electron 桥不可用';
      return;
    }
    try {
      const r: Ec20StatusEnvelope = await bridge.ec20Status();
      status.value = r.status;
      lastError.value = r.ok ? null : r.error;
    } catch (err) {
      lastError.value = String((err as Error)?.message ?? err);
    }
  }

  async function refreshDevices(): Promise<void> {
    const bridge = api();
    if (!bridge) {
      lastError.value = 'Electron 桥不可用';
      return;
    }
    try {
      const r: Ec20DeviceListEnvelope = await bridge.ec20List();
      devices.value = r.devices;
      lastError.value = r.ok ? lastError.value : r.error;
    } catch (err) {
      lastError.value = String((err as Error)?.message ?? err);
    }
  }

  /**
   * 手动重连：{ok,status,error} 直用；成功/失败都回落当前快照到 status。
   * 返回 {ok,error} 供组件弹提示（文案走 display 层）。
   */
  async function reconnect(): Promise<{ ok: boolean; error?: string }> {
    const bridge = api();
    if (!bridge) return { ok: false, error: 'Electron 桥不可用' };
    try {
      const r: Ec20ReconnectEnvelope = await bridge.ec20Reconnect();
      status.value = r.status;
      if (r.ok) {
        lastError.value = null;
        return { ok: true };
      }
      lastError.value = r.error;
      return { ok: false, error: r.error ?? '重连失败' };
    } catch (err) {
      const msg = String((err as Error)?.message ?? err);
      lastError.value = msg;
      return { ok: false, error: msg };
    }
  }

  /**
   * 发送短信（ec20:smsSend）：信封永不 reject；渲染层原样转发，
   * **不伪造 delivered**——submitted 即 submitted，组件文案走
   * ec20SmsSendResultText（唯一出处）。
   */
  async function sendSms(input: globalThis.Ec20SmsSendInput): Promise<Ec20SmsSendResult> {
    const bridge = api();
    if (!bridge) {
      return { ok: false, outboxId: '', status: 'failed', error: 'Electron 桥不可用' };
    }
    try {
      return await bridge.ec20SmsSend(input);
    } catch (err) {
      return {
        ok: false,
        outboxId: typeof input.outboxId === 'string' ? input.outboxId : '',
        status: 'failed',
        error: String((err as Error)?.message ?? err),
      };
    }
  }

  /* ==================== 标签 ==================== */

  /** ec20:list 派生的 `ec20:` 标签表（唯一出处 buildEc20LabelMap） */
  const ec20LabelMap = computed(() => buildEc20LabelMap(devices.value));

  /**
   * device_id/键 → 展示名。`ec20:` 键命中 ec20 标签表；
   * miss 按键尾 4 位再查/回退「EC20 尾号<tail>」（P0：绝不穿透完整 IMEI）；
   * 非 ec20 键原样返回（ADB serial/canonical 行为零变化）。
   * 调用方合并 ADB 标签的职责在 devices store labelFor（本函数只管 ec20 域）。
   */
  function labelFor(deviceId: string): string {
    return ec20LabelForDeviceId(ec20LabelMap.value, deviceId);
  }

  return {
    status,
    devices,
    lastError,
    start,
    stop,
    refreshStatus,
    refreshDevices,
    reconnect,
    sendSms,
    ec20LabelMap,
    labelFor,
  };
});
