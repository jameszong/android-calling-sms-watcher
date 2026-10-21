/**
 * 归档清单单一事实源（Single Source of Truth）
 *
 * 所有归档清单项定义集中在此，供两侧共同复用：
 *  - `classifier/rules.ts` → 文书归类时取 item 名称（UI 标签）
 *  - `archive/archiveTypes.ts` → 卷宗生成时的分组顺序与缺失检查
 *
 * 历史上两处各自定义过一份清单，导致同一 code 出现两套名称（如 p01
 * "立案受理" vs "立案受理材料"）与不同顺序，卷内目录与 UI 标签不一致。
 * 现统一由本文件导出，禁止再在任何其他模块内重新定义清单项。
 *
 * 说明：
 *  - code 是稳定标识，一经使用不得改名（数据库 archive_item 存的是 code）。
 *  - 数组顺序 = 卷宗材料的排列顺序（影响合并 PDF 的页码先后）。
 *  - generated=true 表示该项由模板生成（封面/登记表/卷内目录），
 *    不参与材料分组与"必需项缺失"检查。
 */

/**
 * 归档清单模板类型。
 *
 * 本期只实现「实用版」（按诉讼进程的 p01..p10，本项目自行设计）。
 *
 * 评查版（诉讼 20 / 刑事 18 / 非诉 12）曾在本文件中给出过一份数组，但经评审
 * 核实，那份条目的名称与编排顺序是从 Elastic License 2.0 仓库
 * （法穿 AI Copilot backend/apps/contracts/services/archive/constants.py）
 * 逐字派生的，违反本项目自定的实施红线（docs/开发任务书-文书卷宗.md §79
 * "不得复制 ELv2 源码"），因此已全部删除，且不保留类型可选项，避免
 * UI 开放一个实际不可用的模板。
 *
 * 恢复评查版的前置条件：按《律师业务档案管理办法》与地方律协公开评查细则
 * 独立取证整理，并采用自定的 code 命名与自然顺序。
 */
export type ArchiveTemplate = 'practical';

/** 归档清单项定义 */
export interface ChecklistItem {
  /** 清单内稳定编号：实用版 p01..p10 */
  code: string;
  /** 材料名称（UI 与卷内目录共用） */
  name: string;
  /** 是否必需（缺失时进 missingRequired，不阻断生成） */
  required: boolean;
  /** 是否由模板生成（不参与材料分组与缺失检查） */
  generated?: boolean;
}

/* ================================================================== */
/* 实用版（默认）：按诉讼进程 10 项                                     */
/* ================================================================== */

export const PRACTICAL_CHECKLIST: ChecklistItem[] = [
  { code: 'p01', name: '立案受理', required: true },
  { code: 'p02', name: '应诉通知与传票', required: true },
  { code: 'p03', name: '保全与裁定', required: false },
  { code: 'p04', name: '举证与证据', required: false },
  { code: 'p05', name: '开庭材料', required: false },
  { code: 'p06', name: '裁判文书', required: true },
  { code: 'p07', name: '执行文书', required: false },
  { code: 'p08', name: '费用凭证', required: false },
  { code: 'p09', name: '送达与通知', required: false },
  { code: 'p10', name: '其他材料', required: false },
];

/**
 * 按模板取清单。
 * 参数保留是为未来支持多模板；本期任何取值都返回实用版。
 */
export function getChecklist(_template: ArchiveTemplate = 'practical'): ChecklistItem[] {
  return PRACTICAL_CHECKLIST;
}

/** code → 名称（未知 code 返回空串，由调用方决定回退显示） */
export function getChecklistItemName(itemCode: string): string {
  if (!itemCode) return '';
  const hit = PRACTICAL_CHECKLIST.find((c) => c.code === itemCode);
  return hit ? hit.name : '';
}

/** 是否为模板生成项（封面/登记表/卷内目录；实用版当前无模板生成项） */
export function isGeneratedItem(itemCode: string): boolean {
  return Boolean(PRACTICAL_CHECKLIST.find((c) => c.code === itemCode && c.generated));
}

/**
 * 归档项编码 → 物理文件夹名（D11-5：文件按归档分类存储）。
 *
 * 格式：`{两位数序号}-{归档项名称}`，如 `'p01'` → `'01-立案受理'`。
 * 未识别编码返回 `'10-其他材料'`（兜底）。
 */
export function getArchiveItemFolder(itemCode: string): string {
  const hit = PRACTICAL_CHECKLIST.find((c) => c.code === itemCode);
  if (!hit) return '10-其他材料';
  const index = itemCode.replace('p0', '').padStart(2, '0');
  return `${index}-${hit.name}`;
}
