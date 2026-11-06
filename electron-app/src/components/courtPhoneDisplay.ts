/**
 * 法院电话展示口径（D14-5 / D14-6；零依赖纯函数、可单测）
 *
 * 「一件事只允许一个出处」：部门括号、来源、置信度、核实状态文案与 tag 配色
 * 只在本文件写一次。消费面三处——案件工作区头部标签、法院库表格电话列、
 * 法院电话管理弹窗——一律 import 使用，不得各自再抄一套映射。
 *
 * 边界（不在本模块）：
 *  - 号码归一唯一出处 = src/db/partyContact.ts（写入侧）；
 *  - 列表排序（verified DESC, confidence DESC, created_at DESC）唯一出处 =
 *    src/db/courtPhoneService.listCourtPhones（渲染层零重排）；
 *  - 行形状唯一出处 = src/db/types.ts CourtNumberRow（types.d.ts 全局别名转发），
 *    故本模块对行的字段一律宽松读取（可选列按 `?? null` 兜底）。
 */

/** 空值展示占位（与案件页各处一致） */
export const PHONE_EMPTY_TEXT = '—';

/**
 * 部门建议值（**仅展示参照，不是锁定枚举**）。
 * 前四项来自 phoneExtractor.inferDepartment 的自动推断值（立案庭/审判庭/财务室）
 * 与常见执行局电话；用户可自由填写其他部门（下拉 allow-create）。
 * 与 caseDisplay.COURT_LEVELS 同一先例：值域不锁死。
 */
export const PHONE_DEPARTMENTS = ['立案庭', '审判庭', '执行局', '财务室'] as const;

/** 部门括号串：无部门 → 空串（标签内直接拼，绝不出空括号「（）」） */
export function phoneDepartmentText(department: string | null | undefined): string {
  const d = (department ?? '').trim();
  return d ? `（${d}）` : '';
}

/** 来源：自动提取行显示文书编号，手动行显示「手动添加」（source_doc_id 谓词＝后端口径） */
export function phoneSourceText(sourceDocId: number | null | undefined): string {
  const id = Number(sourceDocId);
  return Number.isInteger(id) && id > 0 ? `文书 #${id}` : '手动添加';
}

/** 置信度 0–1 → 百分比整数串；缺失/非有限值 → 占位（0 是合法值，不得当空） */
export function phoneConfidenceText(confidence: number | null | undefined): string {
  if (confidence === null || confidence === undefined) return PHONE_EMPTY_TEXT;
  const n = Number(confidence);
  if (!Number.isFinite(n)) return PHONE_EMPTY_TEXT;
  return `${Math.round(n * 100)}%`;
}

/** 核实状态文案（后端列为 0/1 整数；truthy 即已核实） */
export function phoneVerifiedText(verified: number | boolean | null | undefined): string {
  return verified ? '已核实' : '未核实';
}

/** 核实状态 → el-tag type（未核实走 warning，与工作区头部同色） */
export function phoneTagType(verified: number | boolean | null | undefined): 'success' | 'warning' {
  return verified ? 'success' : 'warning';
}

/** 是否存在未核实电话（头部「待确认」提示的判定，唯一出处） */
export function hasUnverifiedPhone(rows: Array<{ verified?: number | boolean | null }> | null | undefined): boolean {
  return unverifiedPhoneCount(rows) > 0;
}

/** 未核实电话条数（与 hasUnverifiedPhone 同一判定，组件不得就地 filter 数数） */
export function unverifiedPhoneCount(rows: Array<{ verified?: number | boolean | null }> | null | undefined): number {
  return (rows ?? []).filter((r) => !r.verified).length;
}

/**
 * 头部「待确认」计数短语（M3，措辞唯一出处）：条数口径复用 unverifiedPhoneCount，
 * 组件模板不得再各写一份计数文案字面。
 */
export function unverifiedCountText(rows: Array<{ verified?: number | boolean | null }> | null | undefined): string {
  return `${unverifiedPhoneCount(rows)} 个待确认`;
}

/**
 * 未核实 ⚠ 图标 tooltip（M3）：必须与实际交互一致——点头部计数按钮或「管理电话」
 * 都能进管理弹窗标记已核实，不再用指不到路的「请确认后标记」措辞。
 */
export const UNVERIFIED_PHONE_TOOLTIP = '未核实电话：点「待确认」提示或「管理电话」均可标记已核实';
