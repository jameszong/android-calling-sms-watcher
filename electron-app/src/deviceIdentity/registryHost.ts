/**
 * TransportRegistry 单例宿主（T4，M1 收官接线层）。
 *
 * 职责（main.js 只做 IPC 注册，不在这里之外碰 registry）：
 *  - app ready、initDb() 之后懒创建单例：真实 discovery（createAdbDiscovery）
 *    + 真实 deviceRepository（模块函数集合，短连接读写 userData 生产库）；
 *  - start(DEFAULT_TICK_INTERVAL_MS)：只做识别轮询。**绝不** startMonitoring（D6）；
 *  - 把 registry 事件统一从 'device:event' 通道转发给渲染层（每事件一条消息，
 *    载荷即 RegistryEvent，与既有 webContents.send 转发风格一致）；
 *  - 给 IPC 提供 getPhysicalDevices / refresh / setRoutePreference /
 *    resolveActiveTransport；tick 外读库全部 try/catch，失败回 { ok:false,error }，
 *    绝不把 SQLITE_BUSY 之类异常抛给渲染层（任务书 §0.4 遗留待办要求）。
 *
 * 不 import electron / main.js：send 函数由 attachHost(win) 注入，保持可测与方向干净。
 */
import {
  TransportRegistry,
  DEFAULT_TICK_INTERVAL_MS,
  type PendingTransportView,
  type PhysicalDeviceView,
  type RegistryEvent,
  type TickResult,
} from './transportRegistry';
import { createAdbDiscovery } from './adbDiscovery';
import * as deviceRepository from './deviceRepository';
import type { RoutePreference } from './deviceRepository';

/** 渲染层订阅通道（preload onDeviceEvent），全事件一条通道，载荷带 type 自分发 */
export const DEVICE_EVENT_CHANNEL = 'device:event';

export interface PhysicalDevicesResult {
  ok: boolean;
  error?: string;
  devices: PhysicalDeviceView[];
  pending: PendingTransportView[];
}

export type EmitToRenderer = (channel: string, payload: unknown) => void;

let registry: TransportRegistry | null = null;
let emit: EmitToRenderer | null = null;
let detachListeners: (() => void) | null = null;

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** 仅供单测：重置宿主状态 */
export function resetRegistryHostForTest(): void {
  detachListeners?.();
  detachListeners = null;
  registry?.stop();
  registry = null;
  emit = null;
}

/**
 * 创建（仅一次）并启动 registry，挂上事件转发。
 * 必须在 initDb() 之后调用：tick 会立刻写 devices/device_transports。
 */
export function initRegistryHost(emitToRenderer?: EmitToRenderer): TransportRegistry {
  if (registry) {
    if (emitToRenderer) emit = emitToRenderer;
    return registry;
  }
  emit = emitToRenderer ?? null;
  registry = new TransportRegistry({
    discovery: createAdbDiscovery(),
    repository: deviceRepository,
  });
  const forward = (event: RegistryEvent): void => {
    try {
      emit?.(DEVICE_EVENT_CHANNEL, event);
    } catch {
      // 窗口已销毁等情况：转发失败不影响轮询
    }
  };
  const off = registry.on(forward);
  detachListeners = off;
  registry.start(DEFAULT_TICK_INTERVAL_MS);
  return registry;
}

export function isRegistryRunning(): boolean {
  return registry?.isRunning() ?? false;
}

export function shutdownRegistryHost(): void {
  registry?.stop();
}

/** 替换渲染层转发目标（窗口重建时用） */
export function bindRendererEmitter(emitToRenderer: EmitToRenderer): void {
  emit = emitToRenderer;
}

/**
 * 主进程订阅 registry 事件（T4 r2 僵尸监控回收用）。与渲染层转发相互独立：
 * 直接挂到 TransportRegistry 同一份事件上，不经过 emit（窗口重建不影响它）。
 * registry 未初始化时返回 no-op unsubscribe。
 */
export function onRegistryEvent(fn: (event: RegistryEvent) => void): () => void {
  if (!registry) return () => undefined;
  return registry.on(fn);
}

/**
 * transport serial → canonical id（包 repository.getCanonicalByTransport，
 * tick 外读库；读不到/异常一律返回 null，绝不抛出）。
 */
export function canonicalOfTransport(serial: string): string | null {
  try {
    return deviceRepository.getCanonicalByTransport(serial)?.canonicalId ?? null;
  } catch {
    return null;
  }
}

/**
 * 物理设备 + pending transport 合成视图（IPC device:list 用）。
 * tick 外读库：撞 SQLITE_BUSY 等异常时返回 ok:false，不抛给渲染层。
 */
export function getPhysicalDevices(): PhysicalDevicesResult {
  if (!registry) {
    return { ok: false, error: 'registry 尚未初始化', devices: [], pending: [] };
  }
  try {
    return {
      ok: true,
      devices: registry.listPhysicalDevices(),
      pending: registry.listPendingTransports(),
    };
  } catch (err) {
    return { ok: false, error: errorMessage(err), devices: [], pending: [] };
  }
}

/** 立即触发一次识别轮询（IPC device:refresh 用）；tick 内部已对部分失败兜底 */
export async function refreshDevices(): Promise<{ ok: boolean; error?: string; tick: TickResult | null }> {
  if (!registry) return { ok: false, error: 'registry 尚未初始化', tick: null };
  try {
    const tick = await registry.tick();
    return { ok: tick.ok, tick, error: tick.errors.length ? tick.errors.join('; ') : undefined };
  } catch (err) {
    return { ok: false, error: errorMessage(err), tick: null };
  }
}

export function setRoutePreference(
  canonicalId: string,
  preference: RoutePreference,
): { ok: boolean; error?: string } {
  if (!registry) return { ok: false, error: 'registry 尚未初始化' };
  try {
    deviceRepository.setRoutePreference(canonicalId, preference);
    // 偏好可能立即改变 active（如仅 USB 但当前走无线），下个 tick 自会校正，
    // 这里不主动 selectActive：保持“识别轮询唯一驱动”，避免 IPC 触发 adb 探活。
    return { ok: true };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

/**
 * M1 监控适配（D6，T5 前的薄适配层）：把 canonical 解析成当前在线的
 * active transport serial，供旧 DeviceMonitor（吃裸 serial）启动。
 *
 * 保护：
 *  - 找不到 canonical（裸 serial 兼容由 main.js 先判定，不进这里）；
 *  - 设备当前不在线 / 没有 active → null（拒绝启动，不许对离线通道起监控）；
 *  - tick 外读库异常 → null（调用方按失败回 { ok:false }，不猜测）。
 */
export function resolveActiveTransport(canonicalId: string): string | null {
  if (!registry) return null;
  try {
    const device = registry
      .listPhysicalDevices()
      .find((d) => d.canonicalId === canonicalId);
    if (!device || !device.online) return null;
    return device.activeTransportSerial ?? null;
  } catch {
    return null;
  }
}

/**
 * 判断入参是不是本 registry 已知的 canonical id。
 * startMonitoring 兼容分流用：true → 走 active serial 适配；false → 旧裸 serial 旧行为。
 */
export function isKnownCanonicalId(id: string): boolean {
  if (!registry) return false;
  try {
    return registry.listPhysicalDevices().some((d) => d.canonicalId === id);
  } catch {
    return false;
  }
}
