/**
 * documentsDisplay 表驱动单测（切片③b · 文书库展示口径唯一出口）
 *
 * 零依赖纯函数：筛选→查询入参映射（含 ③a「已归案」缺口的行级补筛口径）、
 * 单元格显示、分页摘要、上传草稿（CASE_RE 预览）、校验摘要、规则 scope 文案。
 * 这些规则只允许在这里被钉死——store/组件只转发（coverageDisplay 先例）。
 */
import { describe, it, expect } from 'vitest';
import {
  DOC_GROUP_FETCH_LIMIT,
  DOC_PAGE_SIZE,
  UNLINKED_CELL,
  UNLINKED_GROUP_KEY,
  buildDocumentQuery,
  caseCellMuted,
  caseCellText,
  docCellTitle,
  docDirOf,
  docTypeOptions,
  emptyDocFilters,
  formatDocSize,
  formatDocTime,
  groupHeaderLabel,
  groupKeyOf,
  isLinkedRow,
  lastDocNameOf,
  learnedTagVisible,
  linkStateRadioLabel,
  pagerSummary,
  pendingRowClass,
  rowMatchesLinkState,
  ruleScopeLabel,
  sourceTagLabel,
  splitGroups,
  stagePathsToRows,
  subpoenaNameHint,
  typeArchiveLines,
  uploadItemsFromPending,
  verifySummary,
  type DocFilterState,
  type PendingDocRow,
} from '../src/components/documentsDisplay';

function docRow(patch: Partial<DecoratedDocRow>): DecoratedDocRow {
  return patch as DecoratedDocRow;
}

function groupRow(patch: Partial<DocumentGroupRow>): DocumentGroupRow {
  return { case_number: null, count: 0, last_download: null, ...patch } as DocumentGroupRow;
}

function filters(patch: Partial<DocFilterState>): DocFilterState {
  return { ...emptyDocFilters(), ...patch };
}

describe('documentsDisplay · buildDocumentQuery（筛选→documents:query 入参映射）', () => {
  it('空筛选：只发 limit/offset，条件一律省略（不发空串）', () => {
    expect(buildDocumentQuery(emptyDocFilters())).toEqual({ limit: DOC_PAGE_SIZE, offset: 0 });
  });

  it('关键词两端空白被裁；纯空白视为无条件', () => {
    expect(buildDocumentQuery(filters({ keyword: '  民初  ' })).keyword).toBe('民初');
    expect(buildDocumentQuery(filters({ keyword: '   ' })).keyword).toBeUndefined();
  });

  it('linkState 映射：all 省略 unlinked；unlinked=true；linked=false（后端缺口由行级补筛兜底）', () => {
    expect(buildDocumentQuery(filters({ linkState: 'all' })).unlinked).toBeUndefined();
    expect(buildDocumentQuery(filters({ linkState: 'unlinked' })).unlinked).toBe(true);
    expect(buildDocumentQuery(filters({ linkState: 'linked' })).unlinked).toBe(false);
  });

  it('page→offset 表格：1/2/3 页分别 0/50/100；page<1 夹到 1', () => {
    for (const [page, offset] of [[1, 0], [2, DOC_PAGE_SIZE], [3, DOC_PAGE_SIZE * 2]] as const) {
      expect(buildDocumentQuery(filters({ page })).offset).toBe(offset);
    }
    expect(buildDocumentQuery(filters({ page: 0 })).offset).toBe(0);
  });

  it('opts.limit/offset 覆写优先（arrivalCache 等一次大拉用）', () => {
    const q = buildDocumentQuery(filters({ page: 5 }), { limit: 500, offset: 0 });
    expect(q).toEqual({ limit: 500, offset: 0 });
  });

  it('四条件齐发', () => {
    expect(
      buildDocumentQuery(
        filters({ keyword: 'kw', sourceType: 'manual_upload', docType: '判决书', archiveItem: 'p03', linkState: 'unlinked' }),
      ),
    ).toEqual({ keyword: 'kw', sourceType: 'manual_upload', docType: '判决书', archiveItem: 'p03', unlinked: true, limit: DOC_PAGE_SIZE, offset: 0 });
  });
});

describe('documentsDisplay · 归案判定（行级口径）', () => {
  const linkedCases: Array<[string, DecoratedDocRow, boolean]> = [
    ['case_id 非空', docRow({ case_id: 7 }), true],
    ['case_id null', docRow({ case_id: null }), false],
    ['case_id undefined（列缺失）', docRow({}), false],
  ];
  it.each(linkedCases)('%s ⇒ isLinkedRow=%s 行为钉死', (_name, row, want) => {
    expect(isLinkedRow(row)).toBe(want);
  });

  it('rowMatchesLinkState：linked 滤掉未归案行；all/unlinked 全通过（后者后端已筛）', () => {
    const linked = docRow({ case_id: 1 });
    const unlinked = docRow({ case_id: null });
    expect(rowMatchesLinkState(linked, filters({ linkState: 'linked' }))).toBe(true);
    expect(rowMatchesLinkState(unlinked, filters({ linkState: 'linked' }))).toBe(false);
    expect(rowMatchesLinkState(unlinked, filters({ linkState: 'all' }))).toBe(true);
    expect(rowMatchesLinkState(linked, filters({ linkState: 'unlinked' }))).toBe(true);
  });
});

describe('documentsDisplay · 选项表与标签', () => {
  it.each([
    ['sms', '短信自动'],
    ['test_download', '测试下载'],
    ['manual_upload', '手动上传'],
    ['batch_download', '批量下载'],
    [null, '短信自动'], // 旧行 source_type 默认 'sms'
    [undefined, '短信自动'],
    ['weird_src', 'weird_src'], // 未知值原样透出（不假翻译）
  ])('sourceTagLabel(%s)=%s', (src, want) => {
    expect(sourceTagLabel(src)).toBe(want);
  });

  it('docTypeOptions 直接由传入映射生成，value=码、label=标题（不复制码表）', () => {
    expect(docTypeOptions({ 判决书: '判决书', 调解书: '调解书' })).toEqual([
      { value: '判决书', label: '判决书' },
      { value: '调解书', label: '调解书' },
    ]);
  });

  it('linkStateRadioLabel：未识别档内嵌计数（与 badge 同数）', () => {
    expect(linkStateRadioLabel('all', 9)).toBe('全部');
    expect(linkStateRadioLabel('linked', 9)).toBe('已归案');
    expect(linkStateRadioLabel('unlinked', 9)).toBe('未识别案号 9');
  });

  it('ruleScopeLabel：* 译「通用」，其余原样', () => {
    expect(ruleScopeLabel('*')).toBe('通用');
    expect(ruleScopeLabel('民初')).toBe('民初');
  });
});

describe('documentsDisplay · 单元格与摘要文案', () => {
  it('案号列：空 case_number → 显示串「未识别」且置 muted；非空原样', () => {
    expect(caseCellText(docRow({ case_number: '' }))).toBe(UNLINKED_CELL);
    expect(caseCellMuted(docRow({ case_number: null }))).toBe(true);
    expect(caseCellText(docRow({ case_number: '（2026）京0105民初1号' }))).toBe('（2026）京0105民初1号');
    expect(caseCellMuted(docRow({ case_number: '（2026）京0105民初1号' }))).toBe(false);
  });

  it('文书主标题：doc_title 优先，退回 document_name，再退 (未命名)', () => {
    expect(docCellTitle(docRow({ doc_title: '传票', document_name: 'a.pdf' }))).toBe('传票');
    expect(docCellTitle(docRow({ doc_title: '', document_name: 'a.pdf' }))).toBe('a.pdf');
    expect(docCellTitle(docRow({}))).toBe('(未命名)');
  });

  it('typeArchiveLines：装饰列齐时两行，缺第二行时一行，全缺时空数组', () => {
    expect(typeArchiveLines(docRow({ doc_type_label: '判决书', archive_item_name: '裁判文书' }))).toEqual(['判决书', '裁判文书']);
    expect(typeArchiveLines(docRow({ doc_type_label: '判决书', archive_item_name: undefined }))).toEqual(['判决书']);
    expect(typeArchiveLines(docRow({}))).toEqual([]);
  });

  it('learnedTagVisible 只认 classifier_src=learned', () => {
    expect(learnedTagVisible(docRow({ classifier_src: 'learned' }))).toBe(true);
    expect(learnedTagVisible(docRow({ classifier_src: 'builtin' }))).toBe(false);
    expect(learnedTagVisible(docRow({ classifier_src: 'manual' }))).toBe(false);
  });

  it('pagerSummary 两个数并列（口径都出自 documents:count）', () => {
    expect(pagerSummary(120, 8)).toBe('共 120 份 · 未识别 8');
  });

  it('formatDocSize：KB 一位小数；null/NaN 走占位', () => {
    expect(formatDocSize(1024)).toBe('1.0 KB');
    expect(formatDocSize(1536)).toBe('1.5 KB');
    expect(formatDocSize(0)).toBe('0.0 KB');
    expect(formatDocSize(null)).toBe('—');
    expect(formatDocSize(Number.NaN)).toBe('—');
  });

  it("formatDocTime：空值走 '-'，有值可转出非空串", () => {
    expect(formatDocTime(null)).toBe('-');
    expect(formatDocTime('')).toBe('-');
    expect(formatDocTime('2026-09-18 10:00:00')).not.toBe('-');
  });

  it('verifySummary：有修复只报修复数；无缺失报「均有效」；有缺失并列报数', () => {
    expect(verifySummary({ total: 10, repairedCount: 2, missingCount: 1 })).toBe('文件校验完成：修复了 2 条记录的位置');
    expect(verifySummary({ total: 10, repairedCount: 0, missingCount: 0 })).toBe('文件校验完成：共 10 条记录，均有效');
    expect(verifySummary({ total: 10, repairedCount: 0, missingCount: 3 })).toBe('文件校验完成：共 10 条记录，3 条缺失');
  });
});

describe('documentsDisplay · 上传草稿（stagePathsToRows 等）', () => {
  it('文件名含案号：auto/最终案号预填，detected 回传', () => {
    const { rows, detected, added } = stagePathsToRows(['C:\\dl\\（2026）京0105民初1234号传票.pdf'], []);
    expect(added).toBe(1);
    expect(detected).toBe('（2026）京0105民初1234号');
    expect(rows[0].autoCaseNumber).toBe('（2026）京0105民初1234号');
    expect(rows[0].caseNumber).toBe('（2026）京0105民初1234号');
    expect(rows[0].displayName).toBe('（2026）京0105民初1234号传票.pdf');
    expect(rows[0].isSubpoena).toBe(true);
  });

  it('文件名无案号但父目录有：目录兜底；直斜杠路径同规则', () => {
    const { rows, detected } = stagePathsToRows(['/data/（2025）沪0115执567号/文书.pdf'], []);
    expect(detected).toBe('（2025）沪0115执567号');
    expect(rows[0].autoCaseNumber).toBe('（2025）沪0115执567号');
  });

  it('全无案号：autoCase=null、caseNumber=空串（不归案），detected=null', () => {
    const { rows, detected } = stagePathsToRows(['C:\\x\\普通材料.pdf'], []);
    expect(rows[0].autoCaseNumber).toBeNull();
    expect(rows[0].caseNumber).toBe('');
    expect(detected).toBeNull();
  });

  it('多次落文件累积到 existing 之后，detected 取最近一次识别', () => {
    const first = stagePathsToRows(['（2026）京0105民初1号a.pdf'], []);
    const second = stagePathsToRows(['无案号.pdf', '（2026）京0105民初2号b.pdf'], first.rows);
    expect(second.rows).toHaveLength(3);
    expect(second.added).toBe(2);
    expect(second.detected).toBe('（2026）京0105民初2号');
    // existing 未被就地修改（纯函数红线）
    expect(first.rows).toHaveLength(1);
  });

  it('pendingRowClass：识别到但被清空 → 警示行；其余普通', () => {
    const warn: PendingDocRow = { sourcePath: 'a', displayName: 'a', autoCaseNumber: '（2026）京0105民初1号', caseNumber: '', isSubpoena: false };
    expect(pendingRowClass(warn)).toBe('legal-doc-row-warn');
    expect(pendingRowClass({ ...warn, caseNumber: '（2026）京0105民初1号' })).toBe('');
    expect(pendingRowClass({ ...warn, autoCaseNumber: null })).toBe('');
  });

  it('uploadItemsFromPending：空案号归一为 null（后端语义=不归案）', () => {
    const rows: PendingDocRow[] = [
      { sourcePath: 'p1', displayName: 'n1', autoCaseNumber: null, caseNumber: '', isSubpoena: false },
      { sourcePath: 'p2', displayName: 'n2', autoCaseNumber: 'x', caseNumber: 'x', isSubpoena: true },
    ];
    expect(uploadItemsFromPending(rows)).toEqual([
      { sourcePath: 'p1', displayName: 'n1', caseNumber: null },
      { sourcePath: 'p2', displayName: 'n2', caseNumber: 'x' },
    ]);
  });

  it('subpoenaNameHint：文件名含「传票」才真；空值安全', () => {
    expect(subpoenaNameHint('开庭传票.pdf')).toBe(true);
    expect(subpoenaNameHint('判决书.pdf')).toBe(false);
    expect(subpoenaNameHint(null)).toBe(false);
  });
});

/* ==================== 分组视图纯函数（main 线收尾卡③b · 口径 A/B/L） ==================== */

describe('documentsDisplay · 分组视图（groupKeyOf/splitGroups/groupHeaderLabel）', () => {
  it('常量钉死：DOC_GROUP_FETCH_LIMIT=200（口径 L）；UNLINKED_GROUP_KEY 不与案号串冲突', () => {
    expect(DOC_GROUP_FETCH_LIMIT).toBe(200);
    expect(UNLINKED_GROUP_KEY).toBe('__unlinked__');
  });

  const keyCases: Array<[string, DocumentGroupRow, string]> = [
    ['有案号原样透出', groupRow({ case_number: '（2026）京0105民初1号' }), '（2026）京0105民初1号'],
    ['null → 未识别键', groupRow({ case_number: null }), UNLINKED_GROUP_KEY],
    // 后端 NULLIF 保证组键不会是 ''（钉住 ?? 而非 || 的语义：空串不吞进未识别键）
    ['空串按原始串透出（?? 语义钉）', groupRow({ case_number: '' }), ''],
  ];
  it.each(keyCases)('groupKeyOf：%s', (_name, g, want) => {
    expect(groupKeyOf(g)).toBe(want);
  });

  it('splitGroups：identified 保持入参原序（DESC 归后端），null 组单独提出', () => {
    const a = groupRow({ case_number: 'A', count: 2 });
    const u = groupRow({ case_number: null, count: 5 });
    const b = groupRow({ case_number: 'B', count: 1 });
    const r = splitGroups([a, u, b]);
    expect(r.identified).toEqual([a, b]);
    expect(r.unlinked).toBe(u);
  });

  it('splitGroups 边界：空数组 → { identified: [], unlinked: null }；全有案号 → unlinked null', () => {
    expect(splitGroups([])).toEqual({ identified: [], unlinked: null });
    const a = groupRow({ case_number: 'A' });
    expect(splitGroups([a]).unlinked).toBeNull();
    expect(splitGroups([a]).identified).toEqual([a]);
  });

  it('groupHeaderLabel：有案号＝原始串；null＝显示串「未识别案号」（口径 B 单一出处）', () => {
    expect(groupHeaderLabel(groupRow({ case_number: '（2025）沪0115执567号' }))).toBe('（2025）沪0115执567号');
    expect(groupHeaderLabel(groupRow({ case_number: null }))).toBe('未识别案号');
  });
});

describe('documentsDisplay · 组头辅助（lastDocNameOf/docDirOf）', () => {
  it('lastDocNameOf：空组 → -；首行标题链同 docCellTitle（doc_title > document_name > (未命名)）', () => {
    expect(lastDocNameOf([])).toBe('-');
    expect(lastDocNameOf([docRow({ doc_title: '传票', document_name: 'a.pdf' })])).toBe('传票');
    expect(lastDocNameOf([docRow({ doc_title: '', document_name: 'a.pdf' })])).toBe('a.pdf');
    expect(lastDocNameOf([docRow({})])).toBe('(未命名)');
  });

  const dirCases: Array<[string, string | null | undefined, string]> = [
    ['Windows 反斜杠', 'C:\\dl\\（2026）京0105民初1号\\a.pdf', 'C:\\dl\\（2026）京0105民初1号'],
    ['posix 正斜杠', '/data/（2025）沪0115执567号/b.pdf', '/data/（2025）沪0115执567号'],
    ['混合分隔符剥最后一段', 'C:/dl\\sub/c.pdf', 'C:/dl\\sub'],
    ['根下文件 → 空串（老 dirOf 同形）', '/f.pdf', ''],
    ['无分隔符原样返回（老 dirOf 同形）', 'bare.pdf', 'bare.pdf'],
    ['null → 空串', null, ''],
    ['undefined → 空串', undefined, ''],
    ['空串 → 空串', '', ''],
  ];
  it.each(dirCases)('docDirOf %s', (_name, fp, want) => {
    expect(docDirOf(fp)).toBe(want);
  });
});
