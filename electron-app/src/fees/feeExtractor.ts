/**
 * 交费通知书要素提取（零 IO 纯函数 + IO 包装器）。
 *
 * 职责：
 *  - matchFeeDeadline(text, referenceDateMs?)：从文本匹配缴费截止日期（YYYY-MM-DD）。
 *    口径（2026-10-08 修复轮 P1-2，取代旧「多日期取最早」）：
 *    ① 关键词锚定优先——缴费语境强关键词（「日+前/缴付动词」直接后置、前缴纳/缴费截止/
 *      期限类词），取距关键词最近的日期（同距取较早）；立案日期虽早但不落缴费语境，不抢锚；
 *    ② 锚定未命中 → 回退「不早于 referenceDate（文书到达时间）的最早日期」——
 *      立案日期必早于到达时间，据此排除；全早于到达时间则返回 null（宁缺勿错，调用方兜底）；
 *    ③ referenceDate 未传 → 保持旧「取最早」语义（向后兼容）。
 *  - matchFeeDeadlineByKeyword(text)：锚定单函数，未命中返回 null。
 *  - matchFeeAmount(text)：从文本匹配缴费金额（含单位）；支持千分位并去逗号归一
 *    （修复轮 P1-1——旧正则在「1,234.56」上截断成「234.56」丢高位）。
 *  - extractFeeInfoFromText(text, referenceDateMs?)：组合入口，纯函数，可表驱动单测。
 *  - extractFeeInfoFromPdf(pdfPath, referenceDateMs?, apiConfig?)：IO 包装器，调 pdfKit 取文本
 *    后走纯函数入口；正则 miss 且传入已配 key 的 apiConfig 时，交 aiPdf.extractFeeInfoByAI
 *    视觉模型补全（见下方「设计」段）。
 *
 * 设计：正则先行；**LLM 回退已于 2026-10-08 兑现（一体功能）**——调用方传入 apiConfig
 * （用户自配 key，取数唯一在 settingsService）且正则 deadline/amount 任一 miss 时，走
 * aiPdf 视觉管线补全缺失项：**正则命中项不被 AI 覆盖**（?? 语义，正则口径优先）；
 * 无文本层（扫描件）直接整体交 AI；正则双命中**零 AI 调用**（不配不调、命中不浪费额度）。
 * 不传 apiConfig 时行为与改造前逐字一致（第三参可选，向后兼容）。
 * 提取失败返回 null，调用方按兜底逻辑处理
 * （sms.time + 7d 或 download_time + 7d）。referenceDateMs 的取数与时区解释
 * 唯一在调用方（documentService worker，经 caseService.toEpochMs），本文件只消费毫秒数。
 */

// 视觉模型配置形状（type-only import：编译期擦除，不与 aiPdf 形成运行时循环——
// aiPdf 反向仅 type-import 本文件的 FeeExtraction 形状）。
import type { VisionApiConfig } from '../aiPdf';

/** 提取结果形状 */
export interface FeeExtraction {
  /** 缴费截止日期 YYYY-MM-DD，提取不到为 null */
  deadline: string | null;
  /** 缴费金额（含单位如"520元"；千分位逗号已去除），提取不到为 null */
  amount: string | null;
}

/* ============================ 纯函数（零 IO，可单测） ============================ */

/**
 * 中文日期 → YYYY-MM-DD。支持：
 *  - 阿拉伯数字：2026年10月15日
 *  - 中文数字：二〇二六年十月十五日（部分支持，仅个位）
 * 输出统一为 YYYY-MM-DD 10 字符，无法解析返回 null。
 */
function chineseDateToIso(yearStr: string, monthStr: string, dayStr: string): string | null {
  const y = parseYear(yearStr);
  const m = parseSmallNumber(monthStr);
  const d = parseSmallNumber(dayStr);
  if (y == null || m == null || d == null) return null;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** 年份解析：4 位阿拉伯数字直接取；中文数字暂不支持（返回 null） */
function parseYear(s: string): number | null {
  if (/^\d{4}$/.test(s)) return Number(s);
  return null;
}

/** 小数字解析（1-31）：支持阿拉伯数字和简单中文（一二三…卅一） */
function parseSmallNumber(s: string): number | null {
  if (/^\d{1,2}$/.test(s)) {
    const n = Number(s);
    return n >= 1 && n <= 31 ? n : null;
  }
  // 中文数字映射
  const cn: Record<string, number> = {
    '一': 1, '二': 2, '三': 3, '四': 4, '五': 5,
    '六': 6, '七': 7, '八': 8, '九': 9, '十': 10,
    '十一': 11, '十二': 12, '十三': 13, '十四': 14, '十五': 15,
    '十六': 16, '十七': 17, '十八': 18, '十九': 19, '二十': 20,
    '廿': 20, '二十一': 21, '二十二': 22, '二十三': 23, '二十四': 24,
    '二十五': 25, '二十六': 26, '二十七': 27, '二十八': 28, '二十九': 29,
    '三十': 30, '卅': 30, '三十一': 31,
  };
  return cn[s] ?? null;
}

/** 合法年份域（与旧版一致）：[2020, 2099] */
function inYearRange(iso: string): boolean {
  const y = Number(iso.slice(0, 4));
  return y >= 2020 && y <= 2099;
}

/** 日期串及其在文本中的跨度 */
interface DateSpan {
  iso: string;
  start: number;
  end: number;
}

/**
 * 扫描全文阿拉伯数字日期（`2026年10月15日`，年/月/日之间允许空白），
 * 归一为 YYYY-MM-DD 并过滤非法月日与年域外——锚定与回退共用同一份合法日期集。
 * 中文数字日期不支持（与旧版一致：法院文书年份几乎全为阿拉伯数字）。
 */
function collectDateSpans(text: string): DateSpan[] {
  const spans: DateSpan[] = [];
  const re = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const iso = chineseDateToIso(m[1], m[2], m[3]);
    if (!iso || !inYearRange(iso)) continue;
    spans.push({ iso, start: m.index, end: m.index + m[0].length });
  }
  return spans;
}

/** 关键词锚定窗口：关键词跨度与日期跨度间隔 ≤ 该字符数视为同语境 */
const ANCHOR_WINDOW_CHARS = 40;

/**
 * 缴费期限语境强关键词（前置/中置形态）。
 * 弱词（请于/应在/须在/限于）**刻意不入列**——它们同样引导立案、开庭、送达日期，
 * 锚错比不锚更糟；无缴费前缀的「截止日期/截止日/期限届满」同样不入列（举证截止、
 * 开庭期限类词与缴费日同距时会被「同距取较早」拖错锚）；裸词场景交给 referenceDate
 * 回退过滤兜住。「日期直接管缴付动词」的后置形态由 FEE_ACTION_AFTER_RE 单独覆盖。
 */
const DEADLINE_KEYWORD_RE =
  /前缴纳|前交纳|前缴费|前交付|前汇缴|前汇付|前汇款|前完成缴|缴纳截止|交纳截止|缴费截止|交费截止|缴款截止|缴纳期限|交纳期限|缴费期限|交费期限|缴款期限/g;

/**
 * 日期后置结构：「X年X月X日(之)前[≤6 个非断句、非数字连接字]缴付类动词」。
 * 允许「前缴纳/前交纳/之前缴纳/日前完成缴费/日缴纳/日向法院缴纳」等直接形态；
 * 句号/逗号/顿号/数字截断连接段（「立案，」后不跨句误锚）。
 */
const FEE_ACTION_AFTER_RE = /^\s*(?:之\s*)?前?(?:[^。；！？，、\d]{0,6}?)?\s*(?:缴纳|交纳|缴费|交付|汇缴|支付)/;

/**
 * 关键词锚定找缴费期限（修复轮 P1-2 第一策略）。两种锚形：
 *  A. 日期直接后置缴付动词（距离 0，最强）；
 *  B. 强关键词 ±40 字符窗口内的日期（如「缴费截止日期：2026年10月15日」）。
 * 多锚命中取**距关键词最近**者，同距取较早（锚内仍宁早勿晚）。
 * 全部未命中返回 null——由调用方决定回退，不硬猜。
 */
export function matchFeeDeadlineByKeyword(text: string): string | null {
  if (!text) return null;
  const spans = collectDateSpans(text);
  if (spans.length === 0) return null;

  const pairs: Array<{ iso: string; dist: number }> = [];

  // 锚形 A：日期后置缴付动词
  for (const s of spans) {
    if (FEE_ACTION_AFTER_RE.test(text.slice(s.end, s.end + 16))) pairs.push({ iso: s.iso, dist: 0 });
  }

  // 锚形 B：强关键词窗口
  DEADLINE_KEYWORD_RE.lastIndex = 0;
  let k: RegExpExecArray | null;
  while ((k = DEADLINE_KEYWORD_RE.exec(text)) !== null) {
    const ks = k.index;
    const ke = ks + k[0].length;
    for (const s of spans) {
      const dist = s.end <= ks ? ks - s.end : s.start >= ke ? s.start - ke : 0;
      if (dist <= ANCHOR_WINDOW_CHARS) pairs.push({ iso: s.iso, dist });
    }
  }

  if (pairs.length === 0) return null;
  pairs.sort((a, b) => a.dist - b.dist || (a.iso < b.iso ? -1 : a.iso > b.iso ? 1 : 0));
  return pairs[0].iso;
}

/** 东八区历日（与 fromEpochMsCst 的 +8h 约定一致；本文件零依赖，就地实现） */
const CST_OFFSET_MS = 8 * 3600_000;
function cstDateOf(ms: number): string {
  const d = new Date(ms + CST_OFFSET_MS);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

/**
 * 从文本匹配缴费截止日期（YYYY-MM-DD）。
 *
 * 策略（修复轮 P1-2 终版，取代旧「全文扫描取最早」——交费通知书普遍同时含立案日期
 * 与缴费截止日，取最早必然把立案日期当期限）：
 *  1. 关键词锚定命中 → 直接返回（锚定结果不受 referenceDate 再过滤：期限本就可能在
 *     文书到达前已过期，如实提取由调用方呈现）；
 *  2. 锚定未命中 + referenceDateMs 有效 → 取**不早于**到达日的最早合法日期
 *     （立案日早于到达时间被排除）；全部早于到达日 → null；
 *  3. 锚定未命中 + referenceDateMs 未传/无效 → 旧「取最早」（向后兼容）。
 *
 * @param referenceDateMs 文书到达时刻（sms.time 或 download_time 换算毫秒），由调用方提供
 */
export function matchFeeDeadline(text: string, referenceDateMs?: number): string | null {
  if (!text) return null;

  const anchored = matchFeeDeadlineByKeyword(text);
  if (anchored) return anchored;

  const valid = collectDateSpans(text)
    .map((s) => s.iso)
    .sort();
  if (valid.length === 0) return null;

  const hasRef = typeof referenceDateMs === 'number' && Number.isFinite(referenceDateMs) && referenceDateMs > 0;
  if (!hasRef) return valid[0];
  const refIso = cstDateOf(referenceDateMs as number);
  return valid.find((d) => d >= refIso) ?? null;
}

/**
 * 从文本匹配缴费金额。
 *
 * 匹配模式（四档优先级）：
 *  - **模式 0**（2026-10-20 新增）：`合计 XXX 元` / `金额 XXX 元`——缴费通知书常见
 *    「其他诉讼费0元」出现在「合计244元」之前，此锚点规则先取合计/金额附近的金额，
 *    避免被前置的零值子项干扰。
 *  - 模式 1：`人民币 XXX 元` / `共计 XXX 元` / `缴纳 XXX 元` 等前缀关键词
 *  - 模式 2：`¥XXX` / `￥XXX`（无"元"字后缀也可匹配）
 *  - 模式 3：`XXX 元`（无前缀无符号，最低置信度）
 *  - 小数最多两位（诉讼费通常精确到分）
 *  - 千分位：`\d{1,3}(,\d{3})+` 整体捕获后**去逗号归一**（修复轮 P1-1——
 *    旧 `\d+` 在「1,234.56元」上从逗号断裂点起匹配，返回截断的「234.56元」丢高位）；
 *    无千分位的普通数字（含 ≥4 位）走 `\d+` 分支，行为与旧版一致。
 *
 * 返回含单位串如 `520元`、`1234.56元`；匹配不到返回 null。
 */
export function matchFeeAmount(text: string): string | null {
  if (!text) return null;

  // 模式 0（2026-10-20 新增）：「合计/金额」锚点优先——缴费通知书常见「其他诉讼费0元」
  // 出现在「合计244元」之前，旧最左匹配会命中 0 元。此规则先锚定「合计」/「金额」附近的
  // 金额，命中即采用，避免被前置的零值子项干扰。
  const anchorRe =
    /(?:合计|金额)[^。\n]{0,40}?[¥￥]?\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)\s*元/;
  const m0 = anchorRe.exec(text);
  if (m0) return normalizeAmount(m0[1]);

  // 模式 1：前缀关键词 + 金额 + 元
  const kwRe =
    /(?:人民币|金额|共计|缴纳|交纳|诉讼费|应缴|需缴|费用)[^\d]{0,10}[¥￥]?\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)\s*元/;
  const m1 = kwRe.exec(text);
  if (m1) return normalizeAmount(m1[1]);

  // 模式 2：¥/￥ + 金额（无关键词）
  const symRe = /[¥￥]\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)/;
  const m2 = symRe.exec(text);
  if (m2) return normalizeAmount(m2[1]);

  // 模式 3：金额 + 元（无前缀无符号，最低置信度）
  const bareRe = /((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)\s*元/;
  const m3 = bareRe.exec(text);
  if (m3) return normalizeAmount(m3[1]);

  return null;
}

/** 金额归一：去千分位逗号、补「元」后缀（修复轮 P1-1） */
function normalizeAmount(raw: string): string {
  return `${raw.replace(/,/g, '')}元`;
}

/** 组合入口（纯函数）。referenceDateMs 见 matchFeeDeadline 文档 */
export function extractFeeInfoFromText(text: string, referenceDateMs?: number): FeeExtraction {
  return {
    deadline: matchFeeDeadline(text, referenceDateMs),
    amount: matchFeeAmount(text),
  };
}

/* ============================ IO 包装器 ============================ */

/**
 * 从 PDF 文件提取交费信息（IO 函数，主进程调用）。正则先行、LLM 回退（2026-10-08）。
 * 提取失败（文件不存在/非 PDF/无文本层且无 AI）返回 { deadline: null, amount: null }，不抛。
 * referenceDateMs＝该文书到达时刻（调用方查库换算），透传给纯函数入口作回退过滤基准。
 * apiConfig＝用户自配视觉模型（缺省/null＝纯正则，行为与改造前一致）：
 *  - 正则双命中 → 直接返回，**不调 AI**；
 *  - 任一 miss 且有文本层 → AI 只补缺失项（正则命中项不被覆盖）；AI 异常不吞正则成果；
 *  - 无文本层（扫描件）→ 整体交 AI 读图。
 */
export async function extractFeeInfoFromPdf(
  pdfPath: string,
  referenceDateMs?: number,
  apiConfig?: VisionApiConfig | null,
): Promise<FeeExtraction> {
  try {
    const { extractPdfText } = await import('../pdfKit');
    const text = await extractPdfText(pdfPath, 2);
    if (!text) {
      // 无文本层：扫描件唯一出路是读图。无 config 时保持旧合同（双 null，不抛）。
      if (apiConfig) {
        const { extractFeeInfoByAI } = await import('../aiPdf');
        return await extractFeeInfoByAI(pdfPath, apiConfig);
      }
      return { deadline: null, amount: null };
    }
    const regexResult = extractFeeInfoFromText(text, referenceDateMs);
    // 正则全命中 → 零 AI 调用（宪法①精神：不浪费额度，也不给已齐的账本引入不确定源）
    if (regexResult.deadline && regexResult.amount) return regexResult;
    if (apiConfig) {
      const { extractFeeInfoByAI } = await import('../aiPdf');
      // extractFeeInfoByAI 合同本身不抛；此内层 try 是防未来契约漂移的保险丝——
      // AI 侧任何异常只丢 AI 贡献，**不得吞掉正则已命中的字段**。
      let aiResult: FeeExtraction = { deadline: null, amount: null };
      try {
        aiResult = await extractFeeInfoByAI(pdfPath, apiConfig);
      } catch {
        /* 保险丝：保持双 null 中性元，合并即回退到纯正则结果 */
      }
      return {
        deadline: regexResult.deadline ?? aiResult.deadline,
        amount: regexResult.amount ?? aiResult.amount,
      };
    }
    return regexResult;
  } catch {
    return { deadline: null, amount: null };
  }
}
