/**
 * 设备双卡号码纯函数（2026-12-01 法院签收回执 v2 / A1；任务书 §3.2）。
 *
 * 三个能力全部零 IO、零设备依赖：
 *  1. parseIsubSubscriptions：解析 `dumpsys isub` 的 ActiveSubInfoList 条目
 *     （id=subId / simSlotIndex=槽位）；AllSubInfoList 与脏输出一律忽略；
 *  2. decodeIphonesubinfoParcel：解码 `service call iphonesubinfo` 的 Parcel dump
 *     （Android 打印形态：状态字 + String16 长度 + UTF-16LE 数据；每行 4 个 32 位字）；
 *     异常 Parcel（首字负数）、截断、乱码一律 null（fail-closed，绝不返回半截号）；
 *  3. collectOwnPhoneNumbers：复用 phoneNumber.normalizeOwnPhone 清洗（serial/字母/
 *     乱码天然拒绝），去重保序，最多 2 个（按输入顺序）。
 *
 * 号码合法性/后 4 位的唯一出处仍是 src/phoneNumber.ts；本模块不复制口径。
 * 真实样例取证：`iphonesubinfo 16` → `+8615580082668`（SM-G9880 / Android 13）。
 */
import { normalizeOwnPhone } from './phoneNumber';

export interface IsubSubscription {
  /** SubscriptionInfo.getSubscriptionId() */
  subId: number;
  /** SubscriptionInfo.getSimSlotIndex()（0 基） */
  slotIndex: number;
}

/**
 * 解析 `dumpsys isub` 的 ActiveSubInfoList。
 *  - 只认 ActiveSubInfoList 段（截止到 `++++…` 分隔行或 AllSubInfoList 头）；
 *  - 每个 `{...}` 条目内同时取 `id=` 与 `simSlotIndex=`，缺一即跳过；
 *  - subId 去重；结果按槽位升序（同槽按 subId），便于 UI 稳定展示。
 * 输入非字符串 / 无该段 / 无合法条目 → []（不抛）。
 */
export function parseIsubSubscriptions(dumpsysOutput: unknown): IsubSubscription[] {
  const text = typeof dumpsysOutput === 'string' ? dumpsysOutput : '';
  if (!text) return [];
  const header = /(?:^|\n)[ \t]*ActiveSubInfoList[ \t]*:/.exec(text);
  if (!header) return [];
  const rest = text.slice(header.index + header[0].length);
  const end = /(?:^|\n)[ \t]*(?:\+{4,}|AllSubInfoList[ \t]*:)/.exec(rest);
  const block = end ? rest.slice(0, end.index) : rest;

  const seen = new Set<number>();
  const out: IsubSubscription[] = [];
  for (const match of block.matchAll(/\{[^{}]*\}/g)) {
    const entry = match[0];
    const idMatch = /\bid\s*=\s*(-?\d+)/.exec(entry);
    const slotMatch = /\bsimSlotIndex\s*=\s*(-?\d+)/.exec(entry);
    if (!idMatch || !slotMatch) continue;
    const subId = Number(idMatch[1]);
    const slotIndex = Number(slotMatch[1]);
    if (!Number.isInteger(subId) || subId < 0) continue;
    if (!Number.isInteger(slotIndex) || slotIndex < 0) continue;
    if (seen.has(subId)) continue;
    seen.add(subId);
    out.push({ subId, slotIndex });
  }
  out.sort((a, b) => a.slotIndex - b.slotIndex || a.subId - b.subId);
  return out;
}

/** 从 Parcel dump 中抽出全部 32 位字（先剥掉引号内的 ASCII 预览列，避免字符串被误当十六进制） */
function extractParcelWords(raw: string): number[] {
  const withoutQuoted = raw.replace(/'(?:[^'\\]|\\.)*'/g, ' ');
  const words: number[] = [];
  const lineRe = /0x[0-9a-fA-F]{8}\s*:\s*((?:[0-9a-fA-F]{8}\s*)+)/g;
  let foundLines = false;
  let match: RegExpExecArray | null;
  while ((match = lineRe.exec(withoutQuoted))) {
    foundLines = true;
    for (const word of match[1].match(/[0-9a-fA-F]{8}/g) ?? []) {
      words.push(Number.parseInt(word, 16) >>> 0);
    }
  }
  if (foundLines) return words;

  // 单行形态：`Result: Parcel(fffffffc ffffffff 00000000  '...')`
  const body = /Parcel\s*\(([\s\S]*)\)/.exec(withoutQuoted);
  for (const word of (body ? body[1] : '').match(/\b[0-9a-fA-F]{8}\b/g) ?? []) {
    words.push(Number.parseInt(word, 16) >>> 0);
  }
  return words;
}

/**
 * 解码 `service call iphonesubinfo` 的 Parcel 串。
 *
 * Android dump 形态（实测）：每行 `0x偏移: 8 个十六进制字`；数据区为
 * `int32 状态字(0) + uint32 String16 长度 + UTF-16LE 码元`。部分 ROM/版本不带
 * 前置状态字（首字即长度），故 0/4 两个偏移都尝试；只接受完整长度可解码者。
 *
 * 拒绝：首字为负（Parcel 异常码 EX_*）、长度 0/超 32、数据不足（截断）、
 * 含控制字符、去空白后为空、不含至少 3 位连续数字（错误文案不冒充号码）。
 */
export function decodeIphonesubinfoParcel(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const words = extractParcelWords(raw);
  if (words.length < 2) return null;

  const bytes = new Uint8Array(words.length * 4);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    bytes[i * 4] = w & 0xff;
    bytes[i * 4 + 1] = (w >>> 8) & 0xff;
    bytes[i * 4 + 2] = (w >>> 16) & 0xff;
    bytes[i * 4 + 3] = (w >>> 24) & 0xff;
  }
  const view = new DataView(bytes.buffer);

  // 首 4 字节为负 = Parcel 异常（EX_* / not a data message），绝不当字符串解。
  if (view.getInt32(0, true) < 0) return null;

  for (const offset of [0, 4]) {
    if (bytes.length < offset + 4) continue;
    const length = view.getUint32(offset, true);
    if (length === 0 || length > 32) continue;
    const charStart = offset + 4;
    if (bytes.length < charStart + length * 2) continue; // 截断：fail-closed

    let text = '';
    let invalid = false;
    for (let i = 0; i < length; i++) {
      const codeUnit = view.getUint16(charStart + i * 2, true);
      if (codeUnit === 0) break; // String16 终止/填充
      if (codeUnit < 0x20 || codeUnit === 0x7f) {
        invalid = true;
        break;
      }
      text += String.fromCharCode(codeUnit);
    }
    if (invalid) continue;
    const trimmed = text.trim();
    if (!trimmed) continue;
    if (!/\d{3}/.test(trimmed)) continue; // 去乱码/错误文案；真实号码至少含 3 位数字
    return trimmed;
  }
  return null;
}

/**
 * 号码候选清洗：normalizeOwnPhone 归一 + 去重（同一真实号码只留首条）+ 保序上限。
 *  - serial / 空 / 字母乱码 → normalizeOwnPhone 拒绝；
 *  - 非数组入参（调用方脏数据）→ []；
 *  - limit 缺省 2（A1 双卡上限）；非法 limit → []（不猜）。
 */
export function collectOwnPhoneNumbers(
  rawValues: readonly unknown[] | null | undefined,
  limit = 2,
): string[] {
  if (!Array.isArray(rawValues)) return [];
  if (!Number.isInteger(limit) || limit <= 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawValues) {
    const phone = normalizeOwnPhone(raw);
    if (!phone || seen.has(phone)) continue;
    seen.add(phone);
    out.push(phone);
    if (out.length >= limit) break;
  }
  return out;
}