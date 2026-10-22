/**
 * D14-3：法院电话提取（纯函数，零 IO）。
 *
 * 从 OCR 全量文本中提取法院电话号码（中国大陆座机 + 手机号），供 documentService
 * 写入 court_numbers 表。
 *
 * 用户裁决：正则初筛 + LLM 确认（平衡准确率与成本）。**本卡只实现正则初筛**，
 * LLM 确认留待后续卡片增强；因此 confidence 只按号码形态给两档：
 * 座机 0.7（形态即法院对外公布的固定号码）／手机号 0.5（可能是当事人、律师
 * 或承办人个人号，落在文书里不等于法院对外号码，故低于座机）。
 *
 * 部门推断：纯文书类型映射（不增加 LLM 成本、无外呼）。已知局限——同一份文书里
 * 出现的所有号码都会被标成同一部门（如交费通知书同时印了总机与财务室专线），
 * 这是「按文书类型推断」的固有精度上限，人工可在界面上改判（verified/note 列）。
 *
 * 归一化单一出处：`db/partyContact.normalizePhoneNumber`（court_numbers.
 * normalized_number 只存该函数输出，本模块不另造第二套清洗口径）。
 *
 * 测试见 test/phoneExtractor.test.ts。
 */

import { normalizePhoneNumber } from './db/partyContact';

/** 提取结果 */
export interface ExtractedPhone {
  /** 原始号码（如 "010-12345678" / "15775271171"，保留 OCR 文本原始形态） */
  phoneNumber: string;
  /** 部门名称（如 "立案庭"）；文书类型无映射时为 null */
  department: string | null;
  /** 置信度（0-1）：座机正则 0.7 / 手机号正则 0.5（后者可能非法院对外号码）；
   *  LLM 确认 0.9 / 人工添加 1.0（后两者本卡未实现） */
  confidence: number;
}

/** 座机正则置信度（口径单一出处：提取结果与测试均引用本常量） */
export const REGEX_PHONE_CONFIDENCE = 0.7;
/** 手机号正则置信度：低于座机——文书里出现的手机号常是当事人/律师/承办人个人号 */
export const REGEX_MOBILE_CONFIDENCE = 0.5;

/**
 * 中国大陆座机号码：区号（0 开头 3–4 位）+ 连字符 + 7–8 位本地号。
 * 例：010-12345678、0871-1234567。
 *
 * **对规格书字面值 `0\d{2,3}-\d{7,8}` 的规格修正**：两端各加一道数字边界断言
 * `(?<!\d)…(?!\d)`。规格书裸正则会**静默截断**——
 *  - "010-123456789"（本地号 9 位，非座机）被截出 "010-12345678" 当合法号入库；
 *  - "1010-12345678" 从第 2 位起匹配出 "010-12345678"（长号内嵌片段）。
 * 两例都会把错误号码写成法院电话，而 court_numbers 一旦落库便被 comms 法院窗、
 * 号码身份查询当事实消费，宁可漏召回不可造错号。加断言后，所有规格书能匹配的
 * 合法座机形态行为逐字不变（只是不再接受被更长数字串夹住的子串）。
 *
 * 未覆盖（已知召回缺口，非 bug）：全角「０１０」、破折号「010—…」、
 * 空格分隔「010 12345678」。本卡不做全角/破折号变体归一，留待后续
 * LLM 确认卡或文本预处理卡增强。
 */
const LANDLINE_PATTERN = /(?<!\d)0\d{2,3}-\d{7,8}(?!\d)/g;

/**
 * 中国大陆手机号：1[3-9] + 9 位数字（共 11 位），两端同样加数字边界断言。
 *
 * 边界断言的用途与座机同源：裸 `1[3-9]\d{9}` 会从 13 位以上长数字串里截出
 * 11 位子串当手机号（如 OCR 把「案号+号码」连写、或长单号内嵌片段），
 * 而 court_numbers 落库后即被当法院电话消费——宁可漏召回不可造错号。
 *
 * 形态优先级：手机号 1[3-9] 开头，座机 0 开头，两族首位不相交 ⇒ 同一串
 * 不可能同时命中两条正则，无需交叉排除。
 *
 * 未覆盖（已知召回缺口，非 bug）：带连字符的 OCR 拆行手机号（"157 7527 1171"）、
 * 全角数字。与座机同属后续文本预处理卡的增强面。
 */
const MOBILE_PATTERN = /(?<!\d)1[3-9]\d{9}(?!\d)/g;

/**
 * 部门推断映射（用户裁决：纯文书类型映射，简单可靠、不增加 LLM 成本）。
 * 键为 classifier/rules.ts 的 DocType 取值；其他类型按实际文书内容扩展。
 */
const DEPARTMENT_BY_DOC_TYPE: Readonly<Record<string, string>> = Object.freeze({
  acceptance: '立案庭',
  summons: '审判庭',
  fee_notice: '财务室',
});

/**
 * 根据文书类型推断部门。
 *
 * @param docType 文书类型（DocType 取值，可为 null）
 * @returns 部门名称；无映射则 null（**不抛**，未知字符串按无映射处理）
 */
export function inferDepartment(docType: string | null | undefined): string | null {
  if (!docType) return null;
  return DEPARTMENT_BY_DOC_TYPE[docType] ?? null;
}

/**
 * 收集某族正则的全部命中（串 + 真实下标）。
 *
 * 不用 `String.match`：它只回串，丢了 match.index，跨族合并排序就得退回
 * `indexOf` 猜位置。带 /g 的正则对象是模块级共享状态（`lastIndex`），
 * 入口显式清零，保证同一进程内多次调用互不影响。
 */
function collect(re: RegExp, text: string): { phone: string; index: number }[] {
  const out: { phone: string; index: number }[] = [];
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    out.push({ phone: m[0], index: m.index });
    if (m[0] === '') re.lastIndex += 1; // 空匹配防护（本模块正则不可能空匹配）
  }
  return out;
}

/**
 * 从 OCR 文本中提取法院电话（座机 + 手机号）。
 *
 * 三步：两族正则分别匹配 → 原文去重（同一号码在文书里常出现多次）→ 按文书类型补部门。
 * 排序＝按文档中首次出现位置（见下方「顺序」注释），以保证同输入结果稳定可比对。
 *
 * 顺序：两族分别 match 会丢掉跨族的位置关系（座机在前、手机号在后时若直接拼接
 * 就是「所有座机、所有手机」）。这里按首现下标归并，让返回顺序等于文本阅读顺序
 * ——结果会被逐条写库并在界面按库序展示，阅读顺序比「按族分组」更符合人对
 * 「文书上先印哪个号」的预期。
 *
 * @param ocrText OCR 全量文本（null/空串/非字符串 → 空数组，不抛）
 * @param docType 文书类型（用于部门推断）
 * @returns 提取结果数组（每个唯一号码一项；座机 confidence 0.7、手机号 0.5）
 */
export function extractCourtPhonesFromText(
  ocrText: string | null | undefined,
  docType: string | null | undefined,
): ExtractedPhone[] {
  if (!ocrText || typeof ocrText !== 'string') return [];

  const department = inferDepartment(docType);
  // 排序键用匹配的**真实下标**（exec 循环取 match.index），不用 indexOf(串)：
  // indexOf 找的是「该串第一次出现」，若同一串先出现在一个被边界断言拒绝的更长
  // 数字串里（如 "015775271171" 中的片段），首现位置会判错，返回序就不再是阅读序。
  const hits = [...collect(LANDLINE_PATTERN, ocrText), ...collect(MOBILE_PATTERN, ocrText)]
    .sort((a, b) => a.index - b.index);
  if (hits.length === 0) return [];

  // 去重（原文形态去重：归一后再去重会静默吞掉 "010-…" 与 "0101…" 的差异，
  // 真正的同号去重由 bindCourtNumber 的 UNIQUE(court_id, normalized_number) 承担）。
  const seen = new Set<string>();
  const out: ExtractedPhone[] = [];
  for (const { phone } of hits) {
    if (seen.has(phone)) continue;
    seen.add(phone);
    out.push({
      phoneNumber: phone,
      department,
      // 置信度按族：座机命中点必以 0 开头，手机号必以 1[3-9] 开头，首位不相交，
      // 故由号码本身即可判定族（去重后仍准确，不依赖两族分别 match 的先后）。
      confidence: phone.startsWith('0') ? REGEX_PHONE_CONFIDENCE : REGEX_MOBILE_CONFIDENCE,
    });
  }
  return out;
}

/**
 * 归一化电话号码（转调 partyContact 单一出处）。
 *
 * 这里只做转发：调用方（documentService）不应直接依赖 partyContact，
 * 以免「号码清洗」在文书域出现第二个 import 面。
 */
export function normalizePhone(phone: string | null | undefined): string {
  return normalizePhoneNumber(phone);
}
