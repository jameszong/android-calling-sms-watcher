/**
 * EC20 SIM 身份纯函数（2026-11-25，用户要求：本机号码必须绑定 SIM，而不是模块 IMEI）。
 *
 * 单一出处纪律：
 *  - ICCID/IMSI 的合法性、SIM key 选择、脱敏、有效号码投影只在本文件定义；
 *  - **完整 ICCID/IMSI 绝不进入 IPC 形状**：对外只给 `{kind, masked}`；
 *  - 号码（本机号码/CNUM）不是脱敏对象，按用户要求原样保留；
 *  - 零 IO / 零依赖（除 db/partyContact 的归一纯函数），表驱动可单测。
 *
 * SIM key 选择（用户口径）：ICCID（18–22 位）优先；否则 IMSI（14–16 位）；
 * 两者都不合法 → null（fail closed，绝不编造 SIM 绑定）。
 */

import { normalizePhoneNumber } from '../db/partyContact';

/* ============================== 闭集 ============================== */

export const EC20_SIM_KINDS = ['iccid', 'imsi'] as const;
export type Ec20SimKind = (typeof EC20_SIM_KINDS)[number];

/** 有效本机号码来源：CNUM 永远优先；SIM 手工档案只在 CNUM 缺失时兜底。 */
export const EC20_PHONE_SOURCES = ['cnum', 'sim-manual'] as const;
export type Ec20PhoneSource = (typeof EC20_PHONE_SOURCES)[number];

/** 进程内完整 SIM 身份（只用于选择档案/写库，绝不跨 IPC、绝不进日志）。 */
export interface Ec20SimIdentity {
  simKey: string;
  kind: Ec20SimKind;
  iccid: string | null;
  imsi: string | null;
}

/** 对渲染层/日志的唯一安全形状：kind + 尾 4 位掩码。 */
export interface Ec20SimIdentityView {
  kind: Ec20SimKind;
  masked: string;
}

/* ============================== 判定 ============================== */

function digitsOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** ICCID 合理形态：18–22 位纯数字（Quectel +QCCID 实测 20 位）。 */
export function isPlausibleIccid(value: unknown): boolean {
  return /^\d{18,22}$/.test(digitsOf(value));
}

/** IMSI 合理形态：14–16 位纯数字（3GPP，常见 15 位）。 */
export function isPlausibleImsi(value: unknown): boolean {
  return /^\d{14,16}$/.test(digitsOf(value));
}

/**
 * SIM key 选择（用户口径）：ICCID 优先，IMSI 兜底，两者都不合法 → null。
 * 注意：这是 **SIM 身份**，与 ec20_devices.imei / device_id 完全无关。
 */
export function deriveSimIdentity(
  iccidRaw: unknown,
  imsiRaw: unknown,
): Ec20SimIdentity | null {
  const iccid = isPlausibleIccid(iccidRaw) ? digitsOf(iccidRaw) : null;
  const imsi = isPlausibleImsi(imsiRaw) ? digitsOf(imsiRaw) : null;
  if (iccid) {
    return { simKey: iccid, kind: 'iccid', iccid, imsi };
  }
  if (imsi) {
    return { simKey: imsi, kind: 'imsi', iccid: null, imsi };
  }
  return null;
}

/** 一次身份观测与上一身份的关系（用于决定是否换卡清 CNUM / 是否迁移档案 key）。 */
export type Ec20SimIdentityRelation = 'initial' | 'same' | 'unknown' | 'swapped';

/** SIM 身份成对比较结果（唯一判定出处；init 与 10s 刷新共用）。 */
export interface Ec20SimIdentityResolution {
  /** 本轮之后应使用的身份（同卡时可能把 IMSI key 升级为 ICCID key；unknown 沿用上一身份）。 */
  identity: Ec20SimIdentity | null;
  relation: Ec20SimIdentityRelation;
  /** 明确换卡：正读到的标识与已知标识不匹配，且至少一个已知标识被正读到且不同。 */
  swapped: boolean;
  /** 同卡但 key 从 IMSI 兜底升级为 ICCID（旧 key 档案需 alias 到新 key）。 */
  upgradedFrom: string | null;
}

/**
 * SIM 身份成对比较（2026-11-25 评审修复）：
 *  - 同一张卡：已知 ICCID 或已知 IMSI **任一匹配**即可（ICCID 暂时读不到不影响）；
 *  - 只有「正读到的标识与已知标识不同、且没有任何已知标识匹配」才判换卡；
 *  - 两者都读不到 / 无已知值可比对 ⇒ unknown，沿用上一身份（绝不因瞬态 ERROR 翻转）；
 *  - 同卡且 ICCID 可用时优先 ICCID key：上一身份是 IMSI 兜底而本轮 ICCID 恢复，
 *    返回 upgradedFrom（调用方据此把旧 key 档案 alias 掉，避免重复/孤儿）。
 */
export function resolveSimIdentityTransition(
  previous: Ec20SimIdentity | null,
  iccidRaw: unknown,
  imsiRaw: unknown,
): Ec20SimIdentityResolution {
  const iccid = isPlausibleIccid(iccidRaw) ? digitsOf(iccidRaw) : null;
  const imsi = isPlausibleImsi(imsiRaw) ? digitsOf(imsiRaw) : null;
  const next = deriveSimIdentity(iccid, imsi);

  if (!previous) {
    return {
      identity: next,
      relation: next ? 'initial' : 'unknown',
      swapped: false,
      upgradedFrom: null,
    };
  }

  const iccidMatches = !!previous.iccid && !!iccid && previous.iccid === iccid;
  const imsiMatches = !!previous.imsi && !!imsi && previous.imsi === imsi;
  if (iccidMatches || imsiMatches) {
    // 同卡：ICCID 优先。ICCID 暂时读不到时**保留上一 ICCID**（绝不降级成 IMSI key）；
    // 已知 IMSI 优先于单次新读值，避免噪声读数污染后续匹配。
    const targetIccid = previous.iccid ?? iccid;
    const targetImsi = previous.imsi ?? imsi;
    if (targetIccid) {
      const identity: Ec20SimIdentity = {
        simKey: targetIccid,
        kind: 'iccid',
        iccid: targetIccid,
        imsi: targetImsi,
      };
      return {
        identity,
        relation: 'same',
        swapped: false,
        upgradedFrom: previous.simKey !== targetIccid ? previous.simKey : null,
      };
    }
    if (targetImsi) {
      return {
        identity: {
          simKey: targetImsi,
          kind: 'imsi',
          iccid: null,
          imsi: targetImsi,
        },
        relation: 'same',
        swapped: false,
        upgradedFrom: null,
      };
    }
  }

  // 无任何匹配：只有正读到且与已知值不同的标识才算换卡证据。
  const iccidDiffers = !!previous.iccid && !!iccid && previous.iccid !== iccid;
  const imsiDiffers = !!previous.imsi && !!imsi && previous.imsi !== imsi;
  if (iccidDiffers || imsiDiffers) {
    return { identity: next, relation: 'swapped', swapped: true, upgradedFrom: null };
  }

  // 无结论（瞬态读失败 / 无已知值可比对）：沿用上一身份，绝不清 CNUM/档案/设备号码。
  return { identity: previous, relation: 'unknown', swapped: false, upgradedFrom: null };
}

/**
 * 脱敏串：`ICCID ••••1234` / `IMSI ••••7890`（固定 4 个掩码点 + 尾 4 位）。
 * 过短值整体掩码，避免“尾 4 位=全串”泄漏完整值。
 */
export function maskSimIdentity(kind: Ec20SimKind, value: string): string {
  const s = digitsOf(value);
  const label = kind === 'iccid' ? 'ICCID' : 'IMSI';
  if (!s) return label;
  if (s.length <= 4) return `${label} ${'•'.repeat(s.length)}`;
  return `${label} ••••${s.slice(-4)}`;
}

/** 完整身份 → 安全视图；null 保持 null（绝不编造）。 */
export function projectSimIdentity(
  identity: Ec20SimIdentity | null | undefined,
): Ec20SimIdentityView | null {
  if (!identity) return null;
  const value = identity.kind === 'iccid' ? identity.iccid : identity.imsi;
  if (!value) return null;
  return { kind: identity.kind, masked: maskSimIdentity(identity.kind, value) };
}

/* ============================== 有效本机号码 ============================== */

/**
 * 有效号码投影（唯一出处）：
 *  1. CNUM 非空 ⇒ {phone: CNUM, source:'cnum'}（权威，手工档案不覆盖）；
 *  2. 否则 SIM 手工档案非空 ⇒ {phone: 手工号, source:'sim-manual'}；
 *  3. 否则 null。
 * 空串/纯空白一律按缺失处理（绝不把空号暴露成“已配置”）。
 */
export function resolveEffectivePhone(input: {
  cnumPhone?: string | null;
  simPhone?: string | null;
}): { phone: string | null; source: Ec20PhoneSource | null } {
  const cnum = normalizePhoneNumber(input.cnumPhone ?? '');
  if (cnum) return { phone: cnum, source: 'cnum' };
  const manual = normalizePhoneNumber(input.simPhone ?? '');
  if (manual) return { phone: manual, source: 'sim-manual' };
  return { phone: null, source: null };
}

/* ============================== 手工本机号码校验 ============================== */

/**
 * 本机号码（own number）归一：允许开头 +、数字、空格、横线、括号；
 * 其余字符（字母、分号、星号、井号等）一律拒绝——不是拨号目的地，**不套紧急号码限制**，
 * 因此 110/119/120 这类短号只要形态合理就接受。
 * 空串返回 null（调用方用 null 表示“清空”，不把空串落库）。
 */
export function normalizeOwnPhone(raw: unknown): string | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  if (!/^\+?[0-9()\-\s]+$/.test(s)) return null;
  const normalized = normalizePhoneNumber(s);
  // 3–20 位：覆盖短号/座机/带区号/国际号；E.164 最长 15 位，留出分机余量。
  return /^\+?\d{3,20}$/.test(normalized) ? normalized : null;
}

/** 面向 IPC 的校验信封（错误文案可展示；空串由服务层按“清空”处理，不走这里）。 */
export function validateOwnPhone(
  raw: unknown,
): { ok: true; phone: string } | { ok: false; error: string } {
  const phone = normalizeOwnPhone(raw);
  if (!phone) {
    return {
      ok: false,
      error: '本机号码格式不正确（允许数字、开头的 +、空格/横线/括号，3–20 位）',
    };
  }
  return { ok: true, phone };
}