/**
 * EC20 设备连接开关（2026-11-25）：设备管理「启用/停用」的纯判定与 IPC 形状。
 *
 * 用户要求：在设备管理里关闭 EC20 ⇒ 停止服务/串口并关闭 EC20 窗口；重新打开 ⇒
 * 启动/重连。通话进行中必须 fail loud（绝不切断通话）。
 *
 * 单一出处纪律：
 *  - 完整 IMEI 绝不跨 IPC：入参只允许 imeiMasked（status/list 的尾 4 位脱敏值）；
 *  - 掩码 → D1 设备行的解析唯一在本文件（main.js 的 handler 不写内存过滤）；
 *  - 通话中禁止停用的判定唯一在本文件；
 *  - 零 IO：设备行由调用方从 store 读出后注入；本文件不 import electron/database/adb。
 */
import { maskImei, type Ec20DeviceRow } from './store';
import type { Ec20CallStateView } from './callTypes';

/* ============================== IPC 形状 ============================== */

/**
 * `ec20:setEnabled` 入参：`imeiMasked` 省略/空白 = 按当前活动设备或唯一已登记设备
 * 解析；存在多台且无法唯一确定时 fail loud。
 */
export interface Ec20SetEnabledInput {
  imeiMasked?: string | null;
  enabled: boolean;
}

/** `ec20:setEnabled` 信封：成功只回显 enabled（设备身份已在 status/list 脱敏面）。 */
export type Ec20SetEnabledResult =
  | { ok: true; enabled: boolean }
  | { ok: false; error: string };

/** `ec20:openWindow` / `ec20:closeWindow` 的统一信封（永不 reject）。 */
export type Ec20WindowResult = { ok: true } | { ok: false; error: string };

/* ============================== 掩码目标解析 ============================== */

type Ec20EnableRow = Pick<Ec20DeviceRow, 'imei' | 'enabled'>;

export type Ec20EnableTargetResult =
  | { ok: true; row: Ec20EnableRow }
  | { ok: false; error: string };

export interface ResolveEc20EnableTargetInput {
  /** D1 已登记设备行（含完整 IMEI；只在主进程内部使用，绝不回渲染层）。 */
  rows: ReadonlyArray<Ec20EnableRow>;
  /** 渲染层传来的脱敏 IMEI；省略/空白 = 按活动设备或唯一设备解析。 */
  imeiMasked?: string | null;
  /** 当前活动设备的脱敏 IMEI（service.getStatus().imeiMasked）；无服务 = null。 */
  activeImeiMasked?: string | null;
}

function normalizedMask(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 脱敏 IMEI → 唯一设备行。
 *
 * 失败面（全部 fail loud，绝不默认挑一台）：
 *  - 无已登记设备；
 *  - 显式传完整 IMEI（纯数字）而非脱敏值；
 *  - 掩码命中 0 台或多台；
 *  - 未传掩码且活动设备不在列表 / 多台且无活动设备。
 */
export function resolveEc20EnableTarget(
  input: ResolveEc20EnableTargetInput,
): Ec20EnableTargetResult {
  if (
    input &&
    input.imeiMasked !== undefined &&
    input.imeiMasked !== null &&
    typeof input.imeiMasked !== 'string'
  ) {
    return { ok: false, error: '设备标识必须是脱敏字符串（imeiMasked）' };
  }
  const rows = input && Array.isArray(input.rows) ? input.rows : [];
  if (rows.length === 0) return { ok: false, error: '未发现已登记的 EC20 设备' };

  const requested = normalizedMask(input.imeiMasked);
  if (requested) {
    // 合法掩码一定含 *（短 IMEI 为全 *）；纯数字只可能是完整 IMEI/尾号，一律拒绝。
    if (!requested.includes('*')) {
      return { ok: false, error: '设备标识必须是脱敏值（imeiMasked），禁止通过 IPC 传完整 IMEI' };
    }
    const matches = rows.filter((row) => maskImei(row.imei) === requested);
    if (matches.length === 1) return { ok: true, row: matches[0] };
    if (matches.length > 1) {
      return { ok: false, error: '脱敏设备标识命中多台 EC20，请指定唯一设备' };
    }
    return { ok: false, error: '未找到匹配的 EC20 设备' };
  }

  const active = normalizedMask(input.activeImeiMasked);
  if (active) {
    const matches = rows.filter((row) => maskImei(row.imei) === active);
    if (matches.length === 1) return { ok: true, row: matches[0] };
    if (matches.length > 1) {
      return { ok: false, error: '当前 EC20 标识命中多台设备，请指定唯一设备' };
    }
    return { ok: false, error: '当前 EC20 设备不在已登记列表中' };
  }

  if (rows.length === 1) return { ok: true, row: rows[0] };
  return { ok: false, error: '存在多台 EC20 设备，请指定 imeiMasked' };
}

/* ============================== 停用闸门 ============================== */

export type Ec20DisableGateResult = { ok: true } | { ok: false; error: string };

/**
 * 停用前门禁：EC20 通话只要不是 idle（来电/拨号/接听/通话中）就拒绝停用。
 * 服务缺席（null）视为无通话；phase 缺失按 idle 处理（最小假件兼容）。
 */
export function checkEc20DisableAllowed(
  callState: Pick<Ec20CallStateView, 'phase'> | null | undefined,
): Ec20DisableGateResult {
  const phase = callState && typeof callState === 'object' ? callState.phase : 'idle';
  if (phase && phase !== 'idle') {
    return {
      ok: false,
      error: `EC20 通话进行中（${phase}），已拒绝停用：不会切断当前通话`,
    };
  }
  return { ok: true };
}

/* ============================== 停用目标加固 ============================== */

export interface CheckEc20DisableTargetInput {
  /** D1 已登记设备行（完整 IMEI 只在主进程内部；绝不回渲染层）。 */
  rows: ReadonlyArray<Ec20EnableRow>;
  /** resolveEc20EnableTarget 已选定的目标设备（完整 IMEI，主进程内部）。 */
  targetImei: string;
  /** 渲染层显式传入的脱敏标识（省略 = 按活动设备/唯一设备解析）。 */
  requestedImeiMasked?: string | null;
  /** 当前活动设备的脱敏 IMEI（service.getStatus().imeiMasked）；无服务/未识别 = null。 */
  activeImeiMasked?: string | null;
}

/**
 * 停用目标加固（2026-11-25）：串口服务是**单例**，只能停止它自己那台设备的服务。
 *
 * 失败面（全部 fail loud，且调用方必须在持久化/停服务之前返回）：
 *  - 活动设备标识非空，但显式请求的 imeiMasked 与它不一致；
 *  - 活动设备标识非空，但解析出的目标不是活动设备（防御性二次校验）；
 *  - 无活动标识（服务缺席或尚未识别到 IMEI）时，已登记设备不是唯一一台——
 *    串口归属不可判定，绝不猜测后停掉「另一台」的服务。
 */
export function checkEc20DisableTarget(
  input: CheckEc20DisableTargetInput,
): Ec20DisableGateResult {
  const rows = input && Array.isArray(input.rows) ? input.rows : [];
  const targetImei = typeof input?.targetImei === 'string' ? input.targetImei.trim() : '';
  if (!targetImei) return { ok: false, error: '停用目标缺失' };

  const targetMask = maskImei(targetImei);
  const requested = normalizedMask(input.requestedImeiMasked);
  const active = normalizedMask(input.activeImeiMasked);

  if (active) {
    if (requested && requested !== active) {
      return {
        ok: false,
        error: '请求停用的 EC20 与当前活动设备不一致，已拒绝：不会停止其他设备的串口服务',
      };
    }
    if (targetMask !== active) {
      return {
        ok: false,
        error: '停用目标不是当前活动 EC20，已拒绝：不会停止其他设备的串口服务',
      };
    }
    return { ok: true };
  }

  // 无活动标识：服务若存在也尚未识别到设备，串口归属不可判定 —— 只允许唯一设备行。
  if (rows.length === 0) return { ok: false, error: '未发现已登记的 EC20 设备' };
  if (rows.length !== 1) {
    return {
      ok: false,
      error: '当前没有活动 EC20 且已登记多台设备，拒绝停用：无法确认串口归属',
    };
  }
  if (maskImei(rows[0].imei) !== targetMask) {
    return { ok: false, error: '停用目标与唯一已登记设备不一致，已拒绝' };
  }
  return { ok: true };
}