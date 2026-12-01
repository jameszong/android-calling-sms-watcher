/**
 * 本机号码纯函数单一出处（法院签收回执卡，2026-12-01；任务书 §3.2）。
 *
 * 来历：`normalizeOwnPhone` 原在 `src/ec20/simIdentity.ts`（EC20 SIM 手工档案校验）。
 * 法院身份核验需要「接收设备真实号码后 4 位」，与 EC20 的号码口径必须同一份实现，
 * 故上移至本模块；`ec20/simIdentity.ts` 改为转发（禁止复制第二份，单一出处纪律）。
 *
 * 三个函数都零 IO、零依赖（复用 db/partyContact 的号码归一）：
 *  - normalizeOwnPhone：号码归一并校验形态（数字/开头 +/空格/横线/括号，3–20 位）；
 *  - ownPhoneLast4：核验用后 4 位（`checkSdryxx` 的 jyz），空/非法 → null；
 *  - looksLikeMobile：仅用于 `device_names.display_name` 兜底，防把设备名/serial 当号码。
 *
 * 红线：任何 serial 形态（含字母、长度不符）必须被拒绝 —— 绝不取 serial 末 4 位。
 */

import { normalizePhoneNumber } from './db/partyContact';

/**
 * 本机号码归一：允许开头 +、数字、空格、横线、括号；其余字符（字母、分号、星号、
 * 井号等）一律拒绝——不是拨号目的地，**不套紧急号码限制**，因此 110/119/120 这类
 * 短号只要形态合理就接受。
 * 空串/null/非字符串 → null（调用方用 null 表示「清空」/「取不到」）。
 */
export function normalizeOwnPhone(raw: unknown): string | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return null;
  if (!/^\+?[0-9()\-\s]+$/.test(s)) return null;
  const normalized = normalizePhoneNumber(s);
  // 3–20 位：覆盖短号/座机/带区号/国际号；E.164 最长 15 位，留出分机余量。
  return /^\+?\d{3,20}$/.test(normalized) ? normalized : null;
}

/**
 * 核验值后 4 位（法院 `checkSdryxx` 的 jyz）。
 * 归一后不足 4 位（如 110）→ null：核验格式要求 4 位，短号无法充当；serial 因
 * normalizeOwnPhone 的字符集校验天然拒绝（含字母/长度不符）。
 */
export function ownPhoneLast4(raw: unknown): string | null {
  const normalized = normalizeOwnPhone(raw);
  if (!normalized || normalized.length < 4) return null;
  return normalized.slice(-4);
}

/**
 * 是否大陆手机号形态（归一后 `^1[3-9]\d{9}$`）。
 * 只用于 `device_names.display_name` 兜底：设备名/序列号/座机一律 false，
 * 防把 `R5CN90784DH`、`1a80ac91`、`办公手机` 之类误当本机号码。
 */
export function looksLikeMobile(raw: unknown): boolean {
  const normalized = normalizeOwnPhone(raw);
  if (!normalized) return false;
  return /^1[3-9]\d{9}$/.test(normalized);
}