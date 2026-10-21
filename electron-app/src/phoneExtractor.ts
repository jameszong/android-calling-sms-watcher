/**
 * D14-3：法院电话提取（纯函数，零 IO）。
 *
 * 从 OCR 全量文本中提取法院电话号码（中国大陆座机格式），供 documentService
 * 写入 court_numbers 表。
 *
 * 用户裁决：正则初筛 + LLM 确认（平衡准确率与成本）。**本卡只实现正则初筛**，
 * LLM 确认留待后续卡片增强；因此当前所有结果的 confidence 固定 0.7。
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
  /** 原始号码（如 "010-12345678"，保留 OCR 文本中的连字符形态） */
  phoneNumber: string;
  /** 部门名称（如 "立案庭"）；文书类型无映射时为 null */
  department: string | null;
  /** 置信度（0-1）：正则匹配 0.7 / LLM 确认 0.9 / 人工添加 1.0（后两者本卡未实现） */
  confidence: number;
}

/** 正则匹配置信度（口径单一出处：提取结果与测试均引用本常量语义） */
export const REGEX_PHONE_CONFIDENCE = 0.7;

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
 * 从 OCR 文本中提取法院电话。
 *
 * 三步：正则匹配 → 原文去重（同一号码在文书里常出现多次）→ 按文书类型补部门。
 * 顺序＝文档中首次出现顺序（Set 保插入序），以保证同输入结果稳定可比对。
 *
 * @param ocrText OCR 全量文本（null/空串/非字符串 → 空数组，不抛）
 * @param docType 文书类型（用于部门推断）
 * @returns 提取结果数组（每个唯一号码一项）
 */
export function extractCourtPhonesFromText(
  ocrText: string | null | undefined,
  docType: string | null | undefined,
): ExtractedPhone[] {
  if (!ocrText || typeof ocrText !== 'string') return [];

  const matches = ocrText.match(LANDLINE_PATTERN) || [];
  if (matches.length === 0) return [];

  // 去重（原文形态去重：归一后再去重会静默吞掉 "010-…" 与 "0101…" 的差异，
  // 真正的同号去重由 bindCourtNumber 的 UNIQUE(court_id, normalized_number) 承担）
  const uniqueMatches = Array.from(new Set(matches));
  const department = inferDepartment(docType);

  return uniqueMatches.map((phone) => ({
    phoneNumber: phone,
    department,
    confidence: REGEX_PHONE_CONFIDENCE,
  }));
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
