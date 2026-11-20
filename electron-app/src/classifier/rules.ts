/**
 * 文书分类内置规则（纯数据 + 纯函数，无 IO、无第三方依赖）。
 *
 * 设计：
 * - 实用版归档清单 10 项（p01..p10），按诉讼进程组织，法院短信文书 90% 可归入；
 * - 文件名关键词 → 归档项；同一归档项内再细分文书种类 DocType；
 * - 匹配采用「最长关键词优先，等长时按清单项顺序」，避免短词抢命中
 *   （如「调解书」不得抢先命中「裁判文书生效证明」）；
 * - 评查版清单（诉讼/刑事/非诉）本期不提供：早期代码曾从 Elastic License 2.0
 *   仓库的数据表派生其条目名称与顺序，已于 2026-09-10 评审后全部删除；
 *   恢复需按公开行业规范独立取证（详见 classifier/checklist.ts 头部说明）。
 */

/** 文书种类（细分类型，用于标签与 AI/时间线） */
export type DocType =
  | 'summons'
  | 'judgment'
  | 'ruling'
  | 'mediation'
  | 'decision'
  | 'acceptance'
  | 'fee_notice'
  | 'notice'
  | 'pleading'
  | 'court_record'
  | 'evidence'
  | 'execution'
  | 'supervision_card'
  | 'payment'
  | 'other';

export const DOC_TYPE_TITLES: Record<DocType, string> = {
  summons: '传票',
  judgment: '判决书',
  ruling: '裁定书',
  mediation: '调解书',
  decision: '决定书',
  acceptance: '受理通知书',
  fee_notice: '交费通知书',
  notice: '通知书/告知书',
  pleading: '起诉状/答辩状',
  court_record: '庭审笔录',
  evidence: '证据材料',
  execution: '执行文书',
  supervision_card: '监督卡',
  payment: '收费凭证',
  other: '其他材料',
};

// ============================================================
// 归档清单：单一事实源在 ./checklist.ts。
// 此处仅引入并再导出，保持既有引用方（documentService、测试、archive）不变。
// ============================================================

import {
  PRACTICAL_CHECKLIST,
  getChecklistItemName as itemNameFromChecklist,
} from './checklist';

export type { ChecklistItem, ArchiveTemplate } from './checklist';
export { PRACTICAL_CHECKLIST };

// ============================================================
// 文件名关键词规则（内部权威表）
// 顺序即优先级：越具体/越靠前的清单项先匹配。
// ============================================================

interface KeywordRule {
  itemCode: string;
  docType: DocType;
  /** 文件名关键词，命中任一即可；长词优先 */
  keywords: string[];
}

/**
 * 关键词级文书种类表。
 *
 * 为什么需要：一个归档项（如 p06 裁判文书）内部包含判决书/裁定书/调解书/
 * 决定书/支付令等种种类，旧实现把 docType 挂在规则级，导致“民事调解书”
 * 被标成“判决书”——在法律工具里这是可见的事实性错标，也让 mediation/
 * decision/ruling/fee_notice/court_record 等 DocType 永远不可达。
 *
 * 规则：命中哪个关键词就用该关键词的种类；表里没有时回退规则级 docType。
 */
const DOC_TYPE_BY_KEYWORD: Record<string, DocType> = {
  // 裁判文书类
  // 裸词：文件名常只写「撤诉裁定」「转为普通程序裁定」等，不带“裁定书”三字
  裁定: 'ruling',
  判决: 'judgment',
  调解: 'mediation',
  决定: 'decision',
  裁判: 'judgment',
  裁判文书生效证明: 'judgment',
  生效证明: 'judgment',
  民事判决书: 'judgment',
  刑事判决书: 'judgment',
  行政判决书: 'judgment',
  判决书: 'judgment',
  民事裁定书: 'ruling',
  刑事裁定书: 'ruling',
  行政裁定书: 'ruling',
  执行裁定书: 'ruling',
  终本裁定: 'ruling',
  裁定书: 'ruling',
  民事调解书: 'mediation',
  刑事调解书: 'mediation',
  调解书: 'mediation',
  民事决定书: 'decision',
  刑事决定书: 'decision',
  决定书: 'decision',
  支付令: 'decision',
  // 立案与费用
  受理案件通知书: 'acceptance',
  受理通知书: 'acceptance',
  案件受理通知书: 'acceptance',
  交费通知书: 'fee_notice',
  缴费通知书: 'fee_notice',
  交纳诉讼费用通知书: 'fee_notice',
  诉讼费用交纳通知书: 'fee_notice',
  诉讼费用交费通知书: 'fee_notice',
  收费凭证: 'payment',
  发票: 'payment',
  // 开庭与笔录
  传票: 'summons',
  开庭传票: 'summons',
  出庭通知书: 'summons',
  开庭通知书: 'summons',
  庭审笔录: 'court_record',
  开庭笔录: 'court_record',
  调查笔录: 'court_record',
  谈话笔录: 'court_record',
  阅卷笔录: 'court_record',
  // 当事人提交
  民事起诉状: 'pleading',
  起诉状: 'pleading',
  起诉书: 'pleading',
  答辩状: 'pleading',
  上诉状: 'pleading',
  代理词: 'pleading',
  辩护词: 'pleading',
  // 保全与执行
  财产保全: 'ruling',
  诉讼保全: 'ruling',
  证据保全: 'ruling',
  保全裁定书: 'ruling',
  执行通知书: 'execution',
  执行申请书: 'execution',
  执行异议申请书: 'execution',
  强制执行申请书: 'execution',
  // 证据与送达
  证据清单: 'evidence',
  证据明细: 'evidence',
  证据材料: 'evidence',
  送达地址确认书: 'notice',
  告知书: 'notice',
  通知书: 'notice',
  廉政监督卡: 'supervision_card',
  服务质量监督卡: 'supervision_card',
};

/** 取关键词对应的文书种类（无则回退规则级） */
function docTypeForKeyword(keyword: string, fallback: DocType): DocType {
  return DOC_TYPE_BY_KEYWORD[keyword] ?? fallback;
}

const KEYWORD_RULES: KeywordRule[] = [
  {
    itemCode: 'p01',
    docType: 'acceptance',
    keywords: [
      '受理案件通知书',
      '案件受理通知书',
      '受理通知书',
      '立案通知书',
      '立案受理',
      '应诉通知书',
      '诉讼费用交纳通知书',
      '交纳诉讼费用通知书',
      '诉讼费交纳通知书',
      '诉讼费用交费通知书',
      '缴纳诉讼费用通知书',
      '交费通知书',
      '缴费通知书',
      '上诉费缴纳',
      '预交诉讼费',
      '交纳诉讼费用',
    ],
  },
  {
    itemCode: 'p02',
    docType: 'summons',
    keywords: ['开庭传票', '传票', '出庭通知书', '开庭通知书', '开庭通知', '应到时间'],
  },
  {
    itemCode: 'p03',
    docType: 'ruling',
    keywords: [
      '财产保全裁定书',
      '诉讼保全裁定书',
      '证据保全裁定书',
      '保全裁定书',
      '保全裁定',
      '查封裁定书',
      '扣押裁定',
      '冻结裁定',
      '先予执行裁定',
      '先行给付裁定',
      '财产保全',
      '诉讼保全',
      '证据保全',
      '保全申请书',
      '续封',
      '解除查封',
      '限制高消费',
      '取保候审',
    ],
  },
  {
    itemCode: 'p06',
    docType: 'judgment',
    keywords: [
      '裁判文书生效证明',
      '生效证明',
      '刑事判决书',
      '民事判决书',
      '行政判决书',
      '判决书',
      '裁定',
      '判决',
      '调解',
      '决定',
      '裁判',
      '刑事调解书',
      '民事调解书',
      '调解书',
      '民事决定书',
      '刑事决定书',
      '决定书',
      '支付令',
      // 通用裁判裁定兜底（具体的保全裁定在 p03、执行裁定在 p07，靠最长匹配压过本项）
      '民事裁定书',
      '刑事裁定书',
      '行政裁定书',
      '裁定书',
    ],
  },
  {
    itemCode: 'p04',
    docType: 'evidence',
    keywords: [
      '举证通知书',
      '举证告知书',
      '证据清单',
      '证据明细',
      '证据材料',
      '材料清单',
      '证据目录',
      '举证',
    ],
  },
  {
    itemCode: 'p05',
    docType: 'pleading',
    keywords: [
      '强制执行申请书',
      '执行申请书',
      '答辩状',
      '答辩书',
      '起诉状',
      '起诉书',
      '上诉状',
      '上诉书',
      '申诉书',
      '再审申请书',
      '代理词',
      '辩护词',
      '代理意见',
      '辩护意见',
      '庭审笔录',
      '开庭笔录',
      '审理笔录',
      '法庭调查笔录',
      '调解笔录',
      '阅卷笔录',
      '会见笔录',
      '谈话笔录',
      '询问笔录',
      '调查笔录',
      '调查令',
    ],
  },
  {
    itemCode: 'p07',
    docType: 'execution',
    keywords: [
      '执行通知书',
      '报告财产令',
      '执行裁定书',
      '终本裁定书',
      '终结本次执行',
      '终本',
      '执行决定书',
      '执行异议申请书',
      '限制消费令',
      '失信被执行',
      '执行告知书',
      '执行',
    ],
  },
  {
    itemCode: 'p08',
    docType: 'payment',
    keywords: ['收费凭证', '缴费凭证', '诉讼费发票', '保全费发票', '担保费发票', '发票', '收据', '缴费单', '收费票据'],
  },
  {
    itemCode: 'p09',
    docType: 'notice',
    keywords: [
      '诉讼权利义务告知书',
      '诉讼风险告知书',
      '民事诉讼风险提示书',
      '诉讼风险提示书',
      '诚信诉讼提示书',
      '风险提示书',
      '诉讼须知材料',
      '诉讼须知',
      '小额诉讼告知书',
      '诉讼材料提交告知书',
      '审判执行流程信息公开告知书',
      '诚信诉讼承诺书',
      '送达地址确认书',
      '告知书',
      '通知书',
      '送达回证',
      '公告',
      '通知',
    ],
  },
  {
    itemCode: 'p10',
    docType: 'supervision_card',
    keywords: ['监督卡', '廉政监督卡'],
  },
];

/**
 * 对外冻结结构：归档项元数据 + 文件名关键词。
 * 由内部 KEYWORD_RULES 派生（同一清单项的多条规则合并关键词，顺序保持）。
 */
export interface BuiltinRule {
  itemCode: string;
  docType: DocType;
  keywords: string[];
}

export const BUILTIN_FILENAME_RULES: {
  items: Record<string, { name: string; keywords: string[] }>;
  orderedItemCodes: string[];
} = (() => {
  const items: Record<string, { name: string; keywords: string[] }> = {};
  const orderedItemCodes: string[] = [];
  const nameByCode = new Map(PRACTICAL_CHECKLIST.map((c) => [c.code, c.name]));
  for (const rule of KEYWORD_RULES) {
    if (!items[rule.itemCode]) {
      items[rule.itemCode] = { name: nameByCode.get(rule.itemCode) ?? rule.itemCode, keywords: [] };
      orderedItemCodes.push(rule.itemCode);
    }
    for (const kw of rule.keywords) {
      if (!items[rule.itemCode].keywords.includes(kw)) items[rule.itemCode].keywords.push(kw);
    }
  }
  return { items, orderedItemCodes };
})();

/**
 * 文件夹路径关键词 → 归档项（用于用户在磁盘上已按用途建子目录的情况）。
 * 命中权重弱于文件名，仅在文件名未命中时使用。
 */
const FOLDER_KEYWORD_RULES: KeywordRule[] = [
  { itemCode: 'p01', docType: 'acceptance', keywords: ['立案', '受理'] },
  { itemCode: 'p02', docType: 'summons', keywords: ['传票', '开庭通知'] },
  { itemCode: 'p03', docType: 'ruling', keywords: ['保全', '查封', '冻结'] },
  { itemCode: 'p04', docType: 'evidence', keywords: ['证据', '举证'] },
  { itemCode: 'p05', docType: 'pleading', keywords: ['庭审', '开庭', '诉状', '代理词', '笔录'] },
  { itemCode: 'p06', docType: 'judgment', keywords: ['判决', '裁定', '调解', '裁判'] },
  { itemCode: 'p07', docType: 'execution', keywords: ['执行', '终本'] },
  { itemCode: 'p08', docType: 'payment', keywords: ['发票', '收费', '缴费'] },
  { itemCode: 'p09', docType: 'notice', keywords: ['送达', '通知', '告知'] },
];

/** 导入/扫描时直接跳过的无关文件（快递单、银行账户材料等） */
export const SKIP_KEYWORDS: string[] = [
  '退费账户确认书',
  '退费账户',
  '收款确认书',
  '收取执行款',
  '拍卖通知',
  '分配方案',
  '顺丰单',
  '快递单',
  '速递单',
  '诉讼材料接收表',
  '送达地址确认书',
  '诉讼费退费',
  '退费申请',
  '工作联系函',
  '开户许可证',
  '银行卡',
  '保全费发票',
  '担保费发票',
  '名片',
  '身份证复印件',
];

/** 是否为应跳过（不导入）的文件名 */
export function shouldSkipImport(filename: string): boolean {
  const name = filename.toLowerCase();
  return SKIP_KEYWORDS.some((kw) => name.includes(kw.toLowerCase()));
}

// ============================================================
// 卡⑧（2026-09-20，裁决 D）：法院程序化告知书清单——随案默认送达、
// 天然无案号的「本质告知书」，用户点名种子 3 项；扩充留后续卡。
// 单一出处：**仅** db/todoRules 的 doc_unlinked「未识别案号」分支消费
// （豁免产待办）。**不拦入库**：shouldSkipImport 与此清单互不相干，
// 此类文书照常入库、文书库「未识别案号」组仍可见可查。
// ============================================================

export const PROGRAMMATIC_NOTICE_PATTERNS: ReadonlyArray<string> = [
  '三个规定',
  '廉政监督',
  '虚假诉讼风险',
];

/** 文书名是否命中程序化告知书清单（子串匹配，中文原样比对不做大小写归一） */
export function isProgrammaticNoticeDoc(name: string): boolean {
  if (!name) return false;
  return PROGRAMMATIC_NOTICE_PATTERNS.some((p) => name.includes(p));
}

export interface BuiltinMatch {
  itemCode: string;
  docType: DocType;
  /** 命中关键词本身（文件名词或目录兜底词；docTitle 取舍见 documentClassifier） */
  title: string;
  /**
   * true = 命中来自目录关键词兜底（文件名本身无命中）。
   * 2026-11-20 事故钉：目录兜底只决定归档项/种类，命中词（如目录「07-执行
   * 文书」的「执行」）不得当 doc_title——path-only 时标题用文件名去扩展名。
   */
  fromPath: boolean;
}

/**
 * 在一组规则中匹配：**全局最长关键词优先**（具体词压过泛指词，如「保全裁定书」压过「裁定书」），
 * 等长时按规则在表中的先后顺序（清单项/关键词排列顺序）裁决。
 */
function matchRules(text: string, rules: KeywordRule[]): BuiltinMatch | null {
  const lower = text.toLowerCase();
  let bestRule: KeywordRule | null = null;
  let bestRuleIndex = -1;
  let bestKeyword = '';
  for (let ruleIndex = 0; ruleIndex < rules.length; ruleIndex += 1) {
    const rule = rules[ruleIndex];
    for (const kw of rule.keywords) {
      if (!lower.includes(kw.toLowerCase())) continue;
      if (
        bestRule === null ||
        kw.length > bestKeyword.length ||
        (kw.length === bestKeyword.length && ruleIndex < bestRuleIndex)
      ) {
        bestRule = rule;
        bestRuleIndex = ruleIndex;
        bestKeyword = kw;
      }
    }
  }
  if (!bestRule) return null;
  return {
    itemCode: bestRule.itemCode,
    docType: docTypeForKeyword(bestKeyword, bestRule.docType),
    title: bestKeyword,
    fromPath: false,
  };
}

/**
 * 内置规则匹配。
 * 文件名优先；文件名未命中时回退到相对路径中的目录名关键词。
 * @param filename 原始文件名（可含扩展名/案号/当事人）
 * @param relativePath 相对案件文件夹的路径（可选）
 */
export function matchBuiltin(filename: string, relativePath?: string): BuiltinMatch | null {
  if (!filename) return null;

  const byName = matchRules(stripExtension(filename), KEYWORD_RULES);
  if (byName) return byName;

  if (relativePath) {
    const byPath = matchRules(relativePath, FOLDER_KEYWORD_RULES);
    if (byPath) return { ...byPath, fromPath: true };
  }
  return null;
}

/** 取归档项中文名（来自 ./checklist 单一事实源；未知 code 回退原值） */
export function getChecklistItemName(itemCode: string): string {
  return itemNameFromChecklist(itemCode) || itemCode;
}

function stripExtension(filename: string): string {
  const dot = filename.lastIndexOf('.');
  // 仅去掉看起来像扩展名的尾部（.pdf/.docx 等），避免误伤无扩展名中文名
  if (dot > 0 && filename.length - dot <= 6 && /^\.[a-z0-9]+$/i.test(filename.slice(dot))) {
    return filename.slice(0, dot);
  }
  return filename;
}
