/**
 * 录音域「案件选项」显示口径（切片③b §6-4）——零依赖纯函数，唯一出口。
 *
 * 背景：通话录音页/复核对话框的归案下拉与案号输入提示原各自吃旧 `case:list`
 * 行（单列 case_number，NULL 时页面显示 `#${id}` 兜底）。③b 换源 `case:listV2`
 * 后口径统一为：
 *  - 展示案号 ＝ is_primary=1 的规范案号；**无任何案号 → 「诉前」**（旧 `#${id}`
 *    兜底随旧通道一并废除——id 不是给用户看的口径）；
 *  - 案号输入匹配 ＝ 与 case_numbers[].case_number **任一串**相等即命中
 *    （旧单列只比一个号，多号案件输入副号会误报「未找到」）；
 *  - 法院列 ＝ current_court_name（旧 court_name 列冻结只读，不再作展示源）。
 * 两个组件只转发本模块，不各自再写一遍（CLAUDE.md「一件事只允许一个出处」）。
 */

/** 下拉选项需要的最小行形状（从 V2 行结构上取子集；建案后回填可合成最小对象） */
export type CaseOptionRow = Pick<CaseListRowV2, 'id' | 'title' | 'case_numbers' | 'current_court_name'>;

/** 无案号案件的展示占位（唯一出处） */
export const PRE_LITIGATION_LABEL = '诉前';

/** 主案号串：is_primary=1 优先；无主案号标记但有号（数据异常）→ 取第一个；无号 → null */
export function primaryNumberOf(row: CaseOptionRow): string | null {
  const nums = row.case_numbers || [];
  const primary = nums.find((n) => n.is_primary === 1);
  return primary?.case_number ?? nums[0]?.case_number ?? null;
}

/** 案号单元文本：主案号，无号 → 「诉前」（页面行内小字/批量下拉/输入提示共用） */
export function caseNumberCellLabel(row: CaseOptionRow): string {
  return primaryNumberOf(row) ?? PRE_LITIGATION_LABEL;
}

/** 下拉完整标签：`案号（法院 · 标题）`，缺项省略括号（复核对话框远程搜索用） */
export function caseOptionFullLabel(row: CaseOptionRow): string {
  const extra = [row.current_court_name, row.title].filter(Boolean).join(' · ');
  const num = caseNumberCellLabel(row);
  return extra ? `${num}（${extra}）` : num;
}

/** 用户输入的案号串 ⇄ 行匹配：任一 case_numbers[].case_number 全等即命中（trim 由调用方负责） */
export function findCaseRowByNumber(rows: CaseOptionRow[], input: string): CaseOptionRow | null {
  return rows.find((r) => (r.case_numbers || []).some((n) => n.case_number === input)) ?? null;
}
