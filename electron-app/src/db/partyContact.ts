/**
 * 当事人证件号 / 联系方式号码的归一与判定纯函数（T18/M1，PRD §2.3 D1 / §2.4）。
 *
 * 零 IO；归一口径是全库唯一出处——party.normalized_id_number 与
 * contact.normalized_number 列只许写本模块的输出，禁止界面/服务各抄一份。
 * 表驱动测试见 test/db/partyContact.test.ts。
 */

/* ========================= 证件号（PRD §2.3 / D1） ========================= */

/** 15 位一代身份证不视为合法证件号（D1 只认 18 位口径）→ null。 */
const ID_CARD_18 = /^\d{17}[0-9X]$/;
/** 统一社会信用代码 18 位（GB 32100 字符集：无 I O Z S V）。 */
const USCC_18 = /^[0-9A-HJ-NP-RTUWXY]{18}$/;

/** 全角字母/数字 → 半角（证件号常见全角混输）。 */
function toHalfWidth(s: string): string {
  return s.replace(/[０-９Ａ-Ｚａ-ｚ]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
  );
}

/**
 * 证件号归一（自然人 18 位身份证号 / 法人 18 位统一社会信用代码）：
 * 去空白、全角转半角、大写（X 归一为半角大写）。
 * 不做校验位核验（拼写/录入错误留给验证流程，见 PRD D1「未验证主体」）。
 * 非 18 位或字符集不合法 ⇒ null，**不抛**。
 */
export function normalizeIdNumber(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const s = toHalfWidth(String(raw)).replace(/\s+/g, '').toUpperCase();
  if (!s) return null;
  if (ID_CARD_18.test(s)) return s;
  if (USCC_18.test(s)) return s;
  return null;
}

/**
 * 证件号末尾 4 位（法院 `checkSdryxx` 的 `zjhm` 兜底值；2026-12-01 v2 §3.3）。
 *
 * 口径：先过 `normalizeIdNumber`（全角/空白归一 + 18 位身份证/USCC 校验），
 * 再取末 4 位。统一社会信用代码允许字母（生产 `4U2Q`），**绝不**套
 * `normalizeOwnPhone`/纯数字校验——那会把合法 USCC 尾段拒掉。
 * 归一失败/不足 4 位 → null（不抛）。
 */
export function idLast4(raw: string | null | undefined): string | null {
  const normalized = normalizeIdNumber(raw);
  if (!normalized || normalized.length < 4) return null;
  return normalized.slice(-4);
}

/* ========================= 电话号码（PRD §2.4） ========================= */

/**
 * 号码归一：
 *  - 剥离 +86 / 0086 前缀（中国国家码）与全部空白、-、()、.；
 *  - 手机号（1[3-9] 开头 11 位）去前导 0；
 *  - 固话**保留区号**（含前导 0，如 01012345678）；
 *  - 其他（1068 端口串、国际 +xx 等）：原样清洗后的数字串/+串返回。
 * 空输入 → 空串；不做"非法即 null"——号码形态太杂，判定交给 isServiceNumber
 * 与上层规则，这里只保证同一真实号码归一到同一串。
 */
export function normalizePhoneNumber(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return '';
  const s = toHalfWidth(String(raw)).trim();
  if (!s) return '';
  // 保留开头 +，其余剥掉所有非数字
  const plus = s.startsWith('+');
  let digits = s.replace(/[^\d]/g, '');
  if (plus) {
    // +86 国家码剥离后不再带 +（与 0086 口径一致）；他国码保留 +
    if (digits.startsWith('86') && digits.length > 8) return digits.slice(2);
    return '+' + digits;
  }
  if (digits.startsWith('0086') && digits.length > 10) digits = digits.slice(4);
  const mobile = /^0?(1[3-9]\d{9})$/.exec(digits);
  if (mobile) return mobile[1];
  return digits;
}

/**
 * 号码列 SQL 预筛变体集（任务书 §4 comms 注释口径：comms 读投影与 contact 查询共用）：
 * 入参归一号码，出 [主形态, +86形态, 0086形态]，顺序与内容钉死。
 * 三形态必要的理由：calls/sms/mms/call_recordings 的 number 列由写路径
 * （deviceMonitor.js 从 content provider/通知栏解析直取、database.js 原样透传）
 * **零归一**落库，是裸串——历史行可能带 +86/0086 前缀，SQL 预筛窗必须罩住三形态；
 * 命中后归属判定仍走 JS normalizePhoneNumber（SQL 只做匹配窗，不做判定）。
 * 空入参 → 空数组（调用方据此跳过号码侧查询）。
 */
export function numberRawVariants(norm: string | null | undefined): string[] {
  const n = String(norm ?? '').trim();
  if (!n) return [];
  return [n, `+86${n}`, `0086${n}`];
}

/* ========================= 公用/服务号码判定（PRD §2.4） ========================= */

/** 法院短信端口与热线：1068/1069 端口段、12368 法院服务热线。 */
const SERVICE_PREFIXES = ['1068', '1069', '12368'];

/**
 * 是否公用/服务号码（不绑当事人，PRD §2.4）：
 *  - 归一后以 1068 / 1069 / 12368 开头；
 *  - 或命中调用方传入的法院总机号清单（总机号是主数据，本模块不内置清单）。
 * 入参可为原始串（内部先归一）。
 */
export function isServiceNumber(
  raw: string | null | undefined,
  extraServiceNumbers: ReadonlyArray<string> = [],
): boolean {
  const n = normalizePhoneNumber(raw);
  if (!n) return false;
  if (SERVICE_PREFIXES.some((p) => n.startsWith(p))) return true;
  for (const e of extraServiceNumbers) {
    if (n && normalizePhoneNumber(e) === n) return true;
  }
  return false;
}
