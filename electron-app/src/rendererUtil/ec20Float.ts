/**
 * EC20 浮层图标位置几何 + 独立窗口路由（2026-11-25 浮层化改版）。
 *
 * 单一出处纪律（CLAUDE.md §4）：
 *  - 拖拽钳制/默认位置/位置序列化只在本文件（组件/store 零本地几何）；
 *  - 双窗口共享的 localStorage 键只在本文件（主窗口写、EC20 窗读，绝不两份）；
 *  - 窗口路由判定 `?ec20Window=1` 只在本文件（renderer.js 唯一消费点）。
 *
 * 零 IO / 零依赖：纯函数，表驱动可单测。
 */

import {
  ec20FloatVerdict,
  type Ec20DeviceView,
  type Ec20Status,
} from './ec20Display';

/** 浮层图标边长（px）：用户要求「图标不要太大」，40px 兼顾可点面积。 */
export const EC20_FLOAT_ICON_SIZE = 40;

/** localStorage 键：浮层图标位置（主窗口与 EC20 窗共享同一 origin/分区）。 */
export const EC20_FLOAT_POS_KEY = 'ec20:floatIconPos';
/**
 * localStorage 键：Windows 通知点击（sms）→ EC20 窗口的短信收件号交接。
 * 主窗口写、EC20 窗读后即删；notification-click 频道只广播主窗口
 * （main.js sendToRenderer 单目标），本键是**唯一**跨窗预填通道。
 */
export const EC20_SMS_PREFILL_KEY = 'ec20:pendingSmsPrefill';

export interface Ec20FloatPos {
  x: number;
  y: number;
}

/**
 * 拖拽钳制：把图标左上角钳在 [0, viewportW-size] × [0, viewportH-size]。
 * 非数/负上限一律回 0（不冒 NaN、不出负坐标）。
 */
export function clampFloatPosition(
  x: number,
  y: number,
  viewportW: number,
  viewportH: number,
  size: number,
): Ec20FloatPos {
  const maxX = Math.max(0, viewportW - size);
  const maxY = Math.max(0, viewportH - size);
  const cx = Number.isFinite(x) ? Math.min(Math.max(0, x), maxX) : 0;
  const cy = Number.isFinite(y) ? Math.min(Math.max(0, y), maxY) : 0;
  return { x: cx, y: cy };
}

/**
 * 默认位置：视口右下角留边距（不遮内容区中心；margin 与钳制共用）。
 */
export function defaultFloatPosition(
  viewportW: number,
  viewportH: number,
  size: number,
): Ec20FloatPos {
  const margin = 24;
  return clampFloatPosition(
    viewportW - size - margin,
    viewportH - size - margin,
    viewportW,
    viewportH,
    size,
  );
}

/** 位置序列化：JSON {"x":…,"y":…}（localStorage 原值）。 */
export function serializeEc20FloatPos(pos: Ec20FloatPos): string {
  return JSON.stringify({ x: pos.x, y: pos.y });
}

/**
 * 位置解析（localStorage 读回）：坏 JSON/非对象/非数/负坐标一律 null
 * （不抛不猜——脏数据回退默认位）。
 */
export function parseEc20FloatPos(raw: string | null | undefined): Ec20FloatPos | null {
  if (!raw) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const x = (v as Record<string, unknown>).x;
  const y = (v as Record<string, unknown>).y;
  if (typeof x !== 'number' || typeof y !== 'number') return null;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (x < 0 || y < 0) return null;
  return { x, y };
}

/**
 * 独立窗口路由判定：`?ec20Window=1` → EC20 独立根；其余一律挂主 App。
 * URLSearchParams 语义（值必须恰为 '1'，'0'/'true'/编码串都不算）。
 */
export function isEc20WindowRoute(search: string | null | undefined): boolean {
  const s = (search ?? '').trim();
  const params = new URLSearchParams(s.startsWith('?') ? s : `?${s}`);
  return params.get('ec20Window') === '1';
}

/* ============================== 浮层有效可见性门控（offline 宽限） ============================== */

/**
 * offline 宽限次数：连续 N 次判定 hidden-offline 才真隐。
 * ⚠️ 计数单位是「有效（status,devices）求值」不是墙钟秒——组件每收一次
 * status/devices 更新 tick 一次；按 5s 轮询节奏 4 tick ≈ 持续 10~20s 缺席。
 * USB 重枚举（absent→discovering→connecting→ready 全程数秒）覆盖内；
 * 持续缺席最终必隐（用户要求「没有 EC20 时图标消失」）。
 */
export const EC20_FLOAT_OFFLINE_GRACE_TICKS = 4;

/**
 * 浮层可见性「有效判定」门控（零 IO，小状态机；单一出处）：
 *  - visible / 任何非 offline 判决 → 计数复位，结果立取；
 *  - hidden-offline（有启用行但模块不在线）→ 前 graceTicks 次仍报可见
 *    （USB 瞬态 absent/error 不闪图标不关窗），第 graceTicks+1 次起报隐；
 *  - hidden-no-device / hidden-disabled → 立即隐，不吃宽限
 *    （「没有 EC20」与「用户停用」是确定信号）。
 *
 * 不变量：一个 gate 实例只许一个消费点（一次求值 = 一次 tick）。
 * 两个 computed/watch 共用同一实例会双倍 tick、宽限减半——
 * 组件内「一个 gate + 一个 computed」配对使用。
 */
export function createEc20FloatGate(
  graceTicks: number = EC20_FLOAT_OFFLINE_GRACE_TICKS,
): {
  next: (
    status: Pick<Ec20Status, 'state'> | null | undefined,
    devices: readonly Pick<Ec20DeviceView, 'enabled'>[],
  ) => boolean;
} {
  let offlineStreak = 0;
  const budget = Number.isInteger(graceTicks) && graceTicks >= 0 ? graceTicks : 0;
  return {
    next(status, devices) {
      const verdict = ec20FloatVerdict(status, devices);
      if (verdict === 'visible') {
        offlineStreak = 0;
        return true;
      }
      if (verdict === 'hidden-offline') {
        offlineStreak += 1;
        return offlineStreak <= budget;
      }
      // no-device / disabled：确定信号，立即隐并复位（宽限不欠债）。
      offlineStreak = 0;
      return false;
    },
  };
}
