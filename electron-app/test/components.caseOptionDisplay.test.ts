/**
 * caseOptionDisplay 表驱动单测（切片③b §6-4：录音域案件选项 V2 换源后的口径唯一出口）
 *
 * 钉死三条废除/新规则：
 *  - 无案号 → 「诉前」（旧 `#${id}` 兜底不得复活）；
 *  - 展示只认 is_primary=1（副号不参与行内文本）；
 *  - 输入匹配任一案号串全等即命中（多号案件输副号不再误报未找到）。
 */
import { describe, it, expect } from 'vitest';
import {
  PRE_LITIGATION_LABEL,
  caseNumberCellLabel,
  caseOptionFullLabel,
  findCaseRowByNumber,
  primaryNumberOf,
  type CaseOptionRow,
} from '../src/components/caseOptionDisplay';

function brief(case_number: string, is_primary: 0 | 1) {
  return { id: case_number.length, case_number, type_code: '民初', stage: 'first', is_primary };
}

function row(patch: Partial<CaseOptionRow> & { case_numbers?: ReturnType<typeof brief>[] }): CaseOptionRow {
  return { id: 1, title: '测试案', current_court_name: null, case_numbers: [], ...patch } as CaseOptionRow;
}

describe('caseOptionDisplay · 主案号与「诉前」占位', () => {
  it.each([
    ['主案号优先于首条', row({ case_numbers: [brief('副号A', 0), brief('主号B', 1)] }), '主号B'],
    ['无主标记（数据异常）退回首条', row({ case_numbers: [brief('仅一号', 0)] }), '仅一号'],
    ['空案号数组 → null', row({ case_numbers: [] }), null],
  ])('%s', (_n, r, want) => {
    expect(primaryNumberOf(r)).toBe(want);
  });

  it('无号案件行内文本=「诉前」，绝不出现 #id（旧兜底废除守卫）', () => {
    const r = row({ id: 77, case_numbers: [] });
    expect(caseNumberCellLabel(r)).toBe(PRE_LITIGATION_LABEL);
    expect(caseNumberCellLabel(r)).not.toContain('77');
  });
});

describe('caseOptionDisplay · 下拉完整标签', () => {
  it('案号（法院 · 标题）：缺法院只留标题，全缺只剩案号', () => {
    const r = row({ current_court_name: '京0105法院', title: '甲诉乙', case_numbers: [brief('（2026）京0105民初1号', 1)] });
    expect(caseOptionFullLabel(r)).toBe('（2026）京0105民初1号（京0105法院 · 甲诉乙）');
    expect(caseOptionFullLabel({ ...r, current_court_name: null })).toBe('（2026）京0105民初1号（甲诉乙）');
    expect(caseOptionFullLabel({ ...r, current_court_name: null, title: '' })).toBe('（2026）京0105民初1号');
  });

  it('诉前案件：占位进标签，不产生空括号', () => {
    expect(caseOptionFullLabel(row({ current_court_name: null, title: '待立案', case_numbers: [] }))).toBe('诉前（待立案）');
  });
});

describe('caseOptionDisplay · 案号输入匹配（任一串全等）', () => {
  const rows = [
    row({ id: 1, case_numbers: [brief('（2026）京0105民初1号', 1), brief('（2026）京01民终9号', 0)] }),
    row({ id: 2, case_numbers: [brief('（2025）沪0115执567号', 1)] }),
  ];
  it('主号/副号都命中同一行（旧单列只比主号的误报不得回归）', () => {
    expect(findCaseRowByNumber(rows, '（2026）京01民终9号')?.id).toBe(1);
    expect(findCaseRowByNumber(rows, '（2026）京0105民初1号')?.id).toBe(1);
  });
  it('无命中/空输入/含空格输入 → null（trim 归调用方，本层不做半套归一）', () => {
    expect(findCaseRowByNumber(rows, '（2099）不存在号')).toBeNull();
    expect(findCaseRowByNumber(rows, '')).toBeNull();
    expect(findCaseRowByNumber(rows, ' （2026）京0105民初1号 ')).toBeNull();
  });
});
