/**
 * 文书归类器：内置关键词规则 + SQLite 学习规则。
 *
 * 优先级：人工改判（调用方持久化）> 学习规则(learned，按 hit_count) > 内置规则 > 未命中(null)。
 * 本模块为纯函数，不触碰数据库/文件系统；规则由调用方以 ArchiveRuleRow[] 传入。
 */

import type { ArchiveRuleRow } from '../db/types';
import {
  DOC_TYPE_TITLES,
  getChecklistItemName,
  matchBuiltin,
  type DocType,
} from './rules';

export type { DocType } from './rules';

export interface ClassifyInput {
  filename: string;
  /** 相对案件文件夹的路径，文件名未命中时用于目录关键词兜底 */
  relativePath?: string;
  /** 案件类型，用于 scope 消歧（'*' 规则对全部案件生效） */
  caseType?: string;
}

export interface ClassifyResult {
  itemCode: string;
  itemName: string;
  docType: DocType;
  docTitle: string;
  source: 'builtin' | 'learned';
}

/**
 * 依据学习规则 + 内置规则对单个文书归类；均未命中返回 null（交人工/AI）。
 */
export function classifyDocument(input: ClassifyInput, rules: ArchiveRuleRow[]): ClassifyResult | null {
  const { filename, relativePath, caseType } = input;
  if (!filename) return null;

  const learned = matchLearnedRule(filename, rules, caseType);
  if (learned) {
    const docType = inferDocTypeFromItem(learned.itemCode);
    return {
      itemCode: learned.itemCode,
      itemName: getChecklistItemName(learned.itemCode),
      docType,
      docTitle: learned.keyword,
      source: 'learned',
    };
  }

  const builtin = matchBuiltin(filename, relativePath);
  if (builtin) {
    return {
      itemCode: builtin.itemCode,
      itemName: getChecklistItemName(builtin.itemCode),
      docType: builtin.docType,
      // 目录兜底命中（fromPath）：命中词是目录名（如「07-执行文书」的「执行」），
      // 不得当 doc_title——标题用文件名去扩展名（2026-11-20「全部显示执行」事故）。
      docTitle: builtin.fromPath ? stripExtension(filename) : builtin.title,
      source: 'builtin',
    };
  }
  return null;
}

/** 去尾部扩展名（.pdf/.docx 等形态，与 rules.stripExtension 同口径） */
function stripExtension(filename: string): string {
  const dot = filename.lastIndexOf('.');
  if (dot > 0 && filename.length - dot <= 6 && /^\.[a-z0-9]+$/i.test(filename.slice(dot))) {
    return filename.slice(0, dot);
  }
  return filename;
}

/** 学习规则命中：同 scope（'*' 或当前案件类型）下按命中关键词最长、命中次数高者优先 */
function matchLearnedRule(
  filename: string,
  rules: ArchiveRuleRow[],
  caseType?: string,
): { itemCode: string; keyword: string } | null {
  const lower = filename.toLowerCase();
  let best: { row: ArchiveRuleRow; keyword: string } | null = null;
  for (const row of rules) {
    if (row.source === 'builtin') continue;
    if (row.scope !== '*' && row.scope !== (caseType ?? '*')) continue;
    const kw = row.keyword.trim();
    if (!kw || !lower.includes(kw.toLowerCase())) continue;
    if (
      best === null ||
      kw.length > best.keyword.length ||
      (kw.length === best.keyword.length && row.hit_count > best.row.hit_count)
    ) {
      best = { row, keyword: kw };
    }
  }
  return best ? { itemCode: best.row.item_code, keyword: best.keyword } : null;
}

/** 归档项编码反推文书种类（实用版 p01..p10） */
function inferDocTypeFromItem(itemCode: string): DocType {
  const map: Record<string, DocType> = {
    p01: 'acceptance',
    p02: 'summons',
    p03: 'ruling',
    p04: 'evidence',
    p05: 'pleading',
    p06: 'judgment',
    p07: 'execution',
    p08: 'payment',
    p09: 'notice',
    p10: 'other',
  };
  return map[itemCode] ?? 'other';
}

// ============================================================
// 学习关键词提取
// ============================================================

/**
 * 可学习的文书类型关键词白名单（≥2 字）。
 * 只保留具有通用分类价值的词，过短/过泛的词（通知、受理、归档、材料）不入表，
 * 避免子串误命中大量无关文件名。
 */
const DOCUMENT_KEYWORDS: readonly string[] = [
  // 复合/具体词排在前（扫描时取最长命中，顺序仅为可读性）
  '裁判文书生效证明',
  '诉讼费用交纳通知书',
  '交纳诉讼费用通知书',
  '诉讼费交纳通知书',
  '诉讼费用交费通知书',
  '受理案件通知书',
  '案件受理通知书',
  '财产保全裁定书',
  '诉讼保全裁定书',
  '证据保全裁定书',
  '强制执行申请书',
  '监督卡',
  '授权委托书',
  '法定代表人身份证明',
  '企业法人营业执照',
  // 诉讼文书
  '起诉状',
  '起诉书',
  '答辩状',
  '上诉状',
  '上诉书',
  '申诉书',
  '申请执行书',
  '执行申请书',
  '再审申请书',
  '代理词',
  '辩护词',
  '代理意见',
  '辩护意见',
  '民事判决书',
  '刑事判决书',
  '行政判决书',
  '民事裁定书',
  '刑事裁定书',
  '行政裁定书',
  '执行裁定书',
  '民事调解书',
  '刑事调解书',
  '民事决定书',
  '刑事决定书',
  '判决书',
  '裁定书',
  '调解书',
  '决定书',
  '支付令',
  '开庭传票',
  '传票',
  '出庭通知书',
  '开庭通知书',
  '受理通知书',
  '立案通知书',
  '交费通知书',
  '缴费通知书',
  '举证通知书',
  '应诉通知书',
  '告知书',
  '通知书',
  '开庭公告',
  '财产保全',
  '诉讼保全',
  '证据保全',
  '保全申请',
  '查封裁定',
  '续封申请',
  '限制高消费',
  '取保候审',
  '执行通知',
  '报告财产令',
  '终本裁定',
  '执行裁定',
  '授权委托',
  '委托书',
  '所函',
  '律师证',
  '执业证',
  '身份证明',
  '营业执照',
  // 证据/调查/笔录
  '证据清单',
  '证据明细',
  '证据目录',
  '证据材料',
  '材料清单',
  '调查笔录',
  '调查令',
  '阅卷笔录',
  '庭审笔录',
  '开庭笔录',
  '审理笔录',
  '调解笔录',
  '会见笔录',
  '谈话笔录',
  '询问笔录',
  // 卷宗/非诉/收费
  '案卷封面',
  '结案归档',
  '案卷目录',
  '小结',
  '工作日记',
  '监督卡',
  '合同正本',
  '委托合同',
  '委托代理合同',
  '风险告知书',
  '律师函',
  '法律意见书',
  '收费凭证',
  '缴费凭证',
  '诉讼费发票',
  '保全费发票',
  '发票',
  '收据',
  '缴费单',
];

/**
 * 从文件名提取可学习关键词。
 * 流程：去扩展名 → 去括号内容 → 去案号 → 去页码 → 去纯数字字母 →
 *       扫描白名单（取最长命中）→ 脱壳前后粘着的人名/公司名。
 * 去重后返回；无法提取到白名单词时返回空数组（不学习，避免污染规则表）。
 */
export function extractLearnableKeywords(filename: string): string[] {
  if (!filename) return [];
  let name = filename;

  // 去扩展名
  const dot = name.lastIndexOf('.');
  if (dot > 0 && name.length - dot <= 6 && /^\.[a-z0-9]+$/i.test(name.slice(dot))) {
    name = name.slice(0, dot);
  }
  // 去中英文括号及内容
  name = name.replace(/[（(][^）)]*[）)]/g, ' ');
  // 去案号：（2024）粤0101民初1001号 / (2024)...号
  name = name.replace(/[（(]\d{4}[）)][^\s]*?\d+号/g, ' ');
  name = name.replace(/\d{4}[^\s]{0,12}?\d+号/g, ' ');
  // 去页码：第6页
  name = name.replace(/第\s*\d+\s*页/g, ' ');
  // 去独立的数字/字母编号 token（前后为分隔或串首尾），保留粘着中文的汉字
  // （如「民初3259号」中案号部分已被上面案号正则处理，此处仅清理孤立编号）
  name = name.replace(/(^|[\s\-_(（【、,，])[0-9A-Za-z]+(?=$|[\s\-)）】、,，.．])/g, '$1 ');
  // 统一分隔符（含案号尾「号」作为词边界，但不单独成段）
  name = name
    .replace(/[\s\-_·.、,，【】\[\]{}:：;；/\\]+/g, ' ')
    .replace(/号\s*/g, '号 ')
    .replace(/\s+/g, ' ')
    .trim();

  const found = new Set<string>();
  // 按长度降序扫描，同一区间内只保留最长白名单词（防止"判决书"与复合词并存）
  const sorted = [...DOCUMENT_KEYWORDS].sort((a, b) => b.length - a.length);
  const claimed: Array<[number, number]> = [];
  for (const kw of sorted) {
    let from = 0;
    let idx: number;
    while ((idx = name.indexOf(kw, from)) !== -1) {
      const range: [number, number] = [idx, idx + kw.length];
      const overlap = claimed.some(([s, e]) => idx < e && s < range[1]);
      if (!overlap) {
        found.add(stripAttachedNoise(name, kw, idx));
        claimed.push(range);
      }
      from = idx + kw.length;
    }
  }
  return [...found].filter(Boolean);
}

/**
 * 脱壳：若白名单词前后粘着的中文与任何文书关键词无关（疑似人名/公司名），
 * 只返回白名单词本身；否则视为合法复合文书名，返回完整片段。
 * 例：「张三起诉状」→「起诉状」；「缴纳保全费通知书」整体保留。
 */
function stripAttachedNoise(name: string, kw: string, idx: number): string {
  // 向两侧扩展到分隔空白，取该「词片段」
  let start = idx;
  while (start > 0 && name[start - 1] !== ' ') start -= 1;
  let end = idx + kw.length;
  while (end < name.length && name[end] !== ' ') end += 1;
  const segment = name.slice(start, end).trim();
  if (segment === kw) return kw;

  const prefix = name.slice(start, idx);
  const suffix = name.slice(idx + kw.length, end);
  if (isNonKeywordAttachment(prefix) || isNonKeywordAttachment(suffix)) {
    return kw;
  }
  return segment;
}

/** 片段中不含任何白名单关键词 → 视为非文书粘着内容（人名/公司名） */
function isNonKeywordAttachment(text: string): boolean {
  if (!text) return false;
  if (!/[\u4e00-\u9fff]/.test(text)) return false;
  return !DOCUMENT_KEYWORDS.some((kw) => text.includes(kw));
}

// ============================================================
// 学习冲突检测
// ============================================================

/**
 * 学习前冲突检测：同一 (scope, keyword) 已映射到**不同**归档项时返回 true。
 * - scope '*' 与具体 case_type 视为不同键（允许按案件类型消歧）；
 * - 已映射到同一归档项不算冲突（幂等/强化 hit_count）。
 */
export function detectLearningConflict(
  keyword: string,
  itemCode: string,
  scope: string,
  rules: ArchiveRuleRow[],
): boolean {
  const kw = keyword.trim().toLowerCase();
  if (!kw) return false;
  for (const row of rules) {
    if (row.scope !== scope) continue;
    if (row.keyword.trim().toLowerCase() !== kw) continue;
    if (row.item_code !== itemCode) return true;
  }
  return false;
}

/** 供测试/上层查看：文书种类中文标题 */
export function docTypeTitle(docType: DocType): string {
  return DOC_TYPE_TITLES[docType] ?? DOC_TYPE_TITLES.other;
}
