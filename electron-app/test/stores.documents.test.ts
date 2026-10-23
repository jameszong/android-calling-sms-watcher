/**
 * stores/documents.ts 单测（切片③b · 文书数据渲染层唯一读面）
 *
 * 钉死四件事：
 * ① 筛选→documents:query 入参（全量取数 limit=DOC_FETCH_LIMIT、③a「已归案」缺口的行级补筛）；
 * ② badge 唯一出处（documents:count {unlinked:true} 单通道）；
 * ③ 写后统一刷新扇出（load/counts/suggestions/rules/案号候选 + onMutated 钩子）与
 *    refreshPage 的 in-flight 去重；
 * ④ 事件归属迁移（court-docs-arrived / legal-docs-uploaded 注册在本 store，
 *    attach 幂等先卸再装、detach 全量反订阅并清空 App 钩子、桥面不全不炸）。
 * 另含自 test/stores.cases.test.ts（T11b）迁移的 deleteRule 三条等价断言。
 * ③b 收口（P1 配套）：前端精确分页（pagedRows slice、setPage 零取数、total 同源）
 * + reqSeq 后发先至守卫 + verifyPositions 触发 onMutated（D-2）+ 写后案号候选重拉（D-4）。
 * mock window.electronAPI（environment=node），零真实 IPC。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useDocumentsStore } from '../src/stores/documents';
import { DOC_FETCH_LIMIT } from '../src/components/documentsDisplay';

let prevWindow: unknown;

function mockElectronAPI(handlers: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).window = { electronAPI: handlers };
}

/** vi.fn 桩集合（test/.ts 作用域 no-explicit-any 已关；单测 mock 不经真实类型） */
type MockApi = Record<string, any>;

function docRow(patch: Partial<DecoratedDocRow>): DecoratedDocRow {
  return patch as DecoratedDocRow;
}

/** store 扇出会触碰的全部通道（默认无害桩，单测按需覆写个别项） */
function baseHandlers(over: Record<string, unknown> = {}): MockApi {
  return {
    documentsQuery: vi.fn(async () => ({ rows: [], total: 0 })),
    documentsCount: vi.fn(async (opts?: { unlinked?: boolean }) => (opts?.unlinked ? 3 : 10)),
    documentsSuggestions: vi.fn(async () => []),
    /** 分组视图组头通道（afterWrite/refreshPage 都会重拉；缺桩会让 loadGroups 走静默 catch） */
    documentsGroups: vi.fn(async () => []),
    docRulesList: vi.fn(async () => []),
    docRulesDelete: vi.fn(async () => ({ deleted: true, recomputedDocs: 0 })),
    docReclassify: vi.fn(async () => ({ success: true })),
    getAllCaseNumbers: vi.fn(async () => ['（2026）京0105民初1号']),
    documentsAssign: vi.fn(async () => ({ success: true })),
    documentsUpdate: vi.fn(async () => ({ success: true })),
    documentsDelete: vi.fn(async () => ({ id: 1, file_path: null, removed_file: true })),
    documentsRefreshCaseNumber: vi.fn(async () => ({ id: 1, case_number: null, changed: false })),
    documentsAutoArchive: vi.fn(async () => ({ success: true, caseNumber: '（2026）京0105民初1号' })),
    documentsUpload: vi.fn(async () => ({ uploaded: [], failed: [] })),
    documentsPickFiles: vi.fn(async () => null),
    verifyCourtDocumentPaths: vi.fn(async () => ({ total: 0, repaired: [], missing: [], downloadDir: '' })),
    batchDownloadCourtPdfs: vi.fn(async () => ({ success: true })),
    linkAccept: vi.fn(async () => ({ effectCaseId: null })),
    linkDismiss: vi.fn(async () => ({ success: true })),
    openFilePath: vi.fn(async () => ({ success: true })),
    openFilePathInFolder: vi.fn(async () => ({ success: true })),
    onCourtDocsArrived: vi.fn(() => () => undefined),
    onLegalDocsUploaded: vi.fn(() => () => undefined),
    ...over,
  };
}

/** 让微任务队列跑尽（事件回调里的 void refreshPage() 等不 await 的收尾） */
async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

beforeEach(() => {
  prevWindow = (globalThis as Record<string, unknown>).window;
  setActivePinia(createPinia());
});
afterEach(() => {
  (globalThis as Record<string, unknown>).window = prevWindow;
});

describe('documents store · 行读与筛选映射', () => {
  // ③b 收口 P1：全量取数——前端分页后 offset 恒 0、limit 恒 DOC_FETCH_LIMIT
  it('setFilters(不重拉)+load：筛选态逐字映射 documents:query 入参（全量取数 limit=DOC_FETCH_LIMIT）', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useDocumentsStore();
    s.setFilters(
      { keyword: ' 民初 ', sourceType: 'manual_upload', docType: '判决书', archiveItem: 'p03', linkState: 'unlinked', page: 3 },
      false,
    );
    await s.load();
    expect(h.documentsQuery).toHaveBeenCalledWith({
      keyword: '民初',
      sourceType: 'manual_upload',
      docType: '判决书',
      archiveItem: 'p03',
      unlinked: true,
      limit: DOC_FETCH_LIMIT,
      offset: 0,
    });
    expect(s.loaded).toBe(true);
    expect(s.error).toBeNull();
  });

  it('DomainError：置错误态、保留旧行（界面可重试不白屏）', async () => {
    let mode = 'ok';
    const h = baseHandlers({
      documentsQuery: vi.fn(async () =>
        mode === 'ok' ? { rows: [docRow({ id: 1, case_id: 1 })], total: 1 } : { error: '文书域表未就位' }),
    });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    await s.load();
    expect(s.rows).toHaveLength(1);
    mode = 'err';
    await s.load();
    expect(s.error).toBe('文书域表未就位');
    expect(s.rows).toHaveLength(1); // 不清行
  });

  it('「已归案」过渡形态（③a 缺口的行级补筛）：滤未归案行、total=补筛后行数（与分页同源）', async () => {
    const h = baseHandlers({
      documentsQuery: vi.fn(async () => ({
        rows: [docRow({ id: 1, case_id: 9 }), docRow({ id: 2, case_id: null })],
        total: 999, // 后端把 linked 当不过滤，total 不可信 → 前端取补筛后行数
      })),
    });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    s.setFilters({ linkState: 'linked' }, false);
    await s.load();
    expect(s.rows.map((r) => r.id)).toEqual([1]);
    expect(s.total).toBe(1); // ③b 收口 P1：total=rows 行数（与 pagedRows 同源，不再用 count 差值）
    expect(h.documentsQuery).toHaveBeenLastCalledWith({ unlinked: false, limit: DOC_FETCH_LIMIT, offset: 0 });
  });

  it('setFilters 默认回页首；显式 patch.page 保页；setPage 夹到 ≥1', async () => {
    mockElectronAPI(baseHandlers());
    const s = useDocumentsStore();
    s.setFilters({ page: 5, keyword: 'a' }, false);
    expect(s.filters.page).toBe(5); // 显式给了 page 就听显式的
    s.setFilters({ keyword: 'b' }, false);
    expect(s.filters.page).toBe(1); // 改条件必回页首
    s.setPage(0);
    expect(s.filters.page).toBe(1);
    s.resetFilters();
    expect(s.filters).toEqual({ keyword: '', sourceType: '', docType: '', archiveItem: '', linkState: 'all', page: 1 });
  });
});

describe('documents store · 前端精确分页与请求时序（③b 收口 P1）', () => {
  it('120 行按 50/50/20 切页：pagedRows 与 total 同源；setPage 零取数（响应式 slice）', async () => {
    const many = Array.from({ length: 120 }, (_, i) => docRow({ id: i + 1 }));
    const h = baseHandlers({ documentsQuery: vi.fn(async () => ({ rows: many, total: many.length })) });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    await s.load();
    expect(s.total).toBe(120);
    expect(s.pagedRows).toHaveLength(50);
    expect(s.pagedRows[0].id).toBe(1);
    h.documentsQuery.mockClear();
    s.setPage(2);
    expect(s.pagedRows).toHaveLength(50);
    expect(s.pagedRows[0].id).toBe(51);
    s.setPage(3);
    expect(s.pagedRows).toHaveLength(20);
    expect(s.pagedRows[0].id).toBe(101);
    expect(h.documentsQuery).not.toHaveBeenCalled(); // 翻页不重取（行集 slice 响应式更新）
  });

  it('reqSeq 时序守卫：慢旧响应晚到即作废，不覆盖新行（后发先至防护）', async () => {
    type QRes = { rows: DecoratedDocRow[]; total: number };
    let resolveSlow: (v: QRes) => void = () => undefined; // 哨兵：executor 同步执行，落地前恒可调用
    const slow = new Promise<QRes>((resolve) => {
      resolveSlow = resolve;
    });
    let call = 0;
    const h = baseHandlers({
      documentsQuery: vi.fn(async () => {
        call += 1;
        return call === 1 ? slow : { rows: [docRow({ id: 2 }), docRow({ id: 3 })], total: 2 };
      }),
    });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    const p1 = s.load(); // 先发（慢）
    const p2 = s.load(); // 后发（快）——先落地
    await p2;
    expect(s.rows.map((r) => r.id)).toEqual([2, 3]);
    resolveSlow({ rows: [docRow({ id: 1 })], total: 1 }); // 慢响应此刻才落地
    await p1;
    expect(s.rows.map((r) => r.id)).toEqual([2, 3]); // 旧值被丢弃
    expect(s.loading).toBe(false);
  });
});

describe('documents store · 计数与 badge 唯一出处', () => {
  it('refreshCounts 恰好两次 documents:count：全量 + {unlinked:true}；badge=后者', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useDocumentsStore();
    await s.refreshCounts();
    expect(h.documentsCount).toHaveBeenCalledTimes(2);
    expect(h.documentsCount).toHaveBeenCalledWith({});
    expect(h.documentsCount).toHaveBeenCalledWith({ unlinked: true });
    expect(s.badgeUnlinked).toBe(3);
    expect(s.linkedTotal).toBe(7);
  });

  it('计数请求抛错：保旧值不假零（badge 宁旧勿假）', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useDocumentsStore();
    await s.refreshCounts();
    expect(s.totalCount).toBe(10);
    h.documentsCount = vi.fn(async () => {
      throw new Error('ipc down');
    });
    await s.refreshCounts();
    expect(s.totalCount).toBe(10);
    expect(s.unlinkedCount).toBe(3);
  });
});

describe('documents store · 写后刷新分档（任务 G）', () => {
  /** 一次写操作后各通道的调用次数快照 */
  function calls(h: MockApi) {
    return {
      query: h.documentsQuery.mock.calls.length,
      suggestions: h.documentsSuggestions.mock.calls.length,
      caseNumbers: h.getAllCaseNumbers.mock.calls.length,
      rules: h.docRulesList.mock.calls.length,
    };
  }

  it('single 档（就地改行）：行集/计数/案号候选/规则/建议流全刷，**只省**新到材料缓存', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useDocumentsStore();
    await s.updateDoc(5, { document_name: '新名字' });
    expect(h.documentsUpdate).toHaveBeenCalledWith(5, { document_name: '新名字' });
    // 一次 documentsQuery = load()；refreshArrivals 被省 ⇒ 不是 2
    expect(calls(h)).toEqual({ query: 1, suggestions: 1, caseNumbers: 1, rules: 1 });
  });

  it('single 档覆盖四类就地写：改案号 / 重侦 / AI 归案 / 改判（建议流都必须重取）', async () => {
    // 建议族 1 的输入含 doc.caseNumber/doc.caseId（todoRules），改案号会新增/消解建议
    for (const run of [
      (s: ReturnType<typeof useDocumentsStore>) => s.updateDoc(1, { case_number: '（2026）京0105民初1号' }),
      (s: ReturnType<typeof useDocumentsStore>) => s.refreshCaseNumber(1),
      (s: ReturnType<typeof useDocumentsStore>) => s.autoArchiveDoc(1, 'p.pdf'),
      (s: ReturnType<typeof useDocumentsStore>) => s.reclassifyDoc(1, 'p05'),
    ]) {
      const h = baseHandlers();
      mockElectronAPI(h);
      const s = useDocumentsStore();
      await run(s);
      expect(calls(h).suggestions).toBe(1);
      expect(h.documentsQuery).toHaveBeenCalledTimes(1); // 新到材料缓存仍未刷
    }
  });

  it('bulk 档（改集合/关联）：多刷一发新到材料缓存（documentsQuery 2 次）', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useDocumentsStore();
    await s.assign(7, '（2026）京0105民初9号');
    // load + refreshArrivals 各一次 documentsQuery；建议流一次
    expect(calls(h)).toEqual({ query: 2, suggestions: 1, caseNumbers: 1, rules: 1 });
  });

  it('bulk 档覆盖：删除 / 上传 / 批量下载 / 采纳与忽略建议 / 删规则', async () => {
    const cases: Array<[string, (s: ReturnType<typeof useDocumentsStore>) => Promise<unknown>, string]> = [
      ['删除', (s) => s.removeDoc(1), 'documentsDelete'],
      ['上传', (s) => s.upload([{ sourcePath: 'a.pdf' }]), 'documentsUpload'],
      ['批量下载', (s) => s.batchDownload('短信正文'), 'batchDownloadCourtPdfs'],
      ['采纳建议', (s) => s.acceptSuggestion(1), 'linkAccept'],
      ['忽略建议', (s) => s.dismissSuggestion(1), 'linkDismiss'],
      ['删规则', (s) => s.deleteRule(1), 'docRulesDelete'],
    ];
    for (const [label, run, channel] of cases) {
      const h = baseHandlers();
      mockElectronAPI(h);
      const s = useDocumentsStore();
      await run(s);
      // 每条都是集合/关联级写：建议流重取 + 新到材料缓存重取（query 2 次）
      expect(h.documentsSuggestions, label).toHaveBeenCalledTimes(1);
      expect(calls(h).query, label).toBe(2);
      expect(h[channel], label).toHaveBeenCalled();
    }
  });

  it('两档都保留 onMutated 钩子与分组视图重置（写后副作用零丢失）', async () => {
    for (const tier of ['single', 'bulk'] as const) {
      const onMutated = vi.fn();
      const h = baseHandlers();
      mockElectronAPI(h);
      const s = useDocumentsStore();
      s.attach({ onMutated });
      const before = h.documentsGroups.mock.calls.length;
      if (tier === 'bulk') await s.assign(1, '（2026）京0105民初1号');
      else await s.updateDoc(1, { document_name: 'x' });
      expect(onMutated, tier).toHaveBeenCalledTimes(1);
      // resetGroupView 清空 groups → loadGroups 重拉（组头通道多一发）
      expect(h.documentsGroups.mock.calls.length, tier).toBeGreaterThan(before);
      s.detach();
    }
  });
});

describe('documents store · 写后统一刷新与 in-flight 去重', () => {
  it('assign 成功：documentsAssign 入参 + afterWrite 扇出（行/计数/建议/规则/onMutated）', async () => {
    const onMutated = vi.fn();
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useDocumentsStore();
    s.attach({ onMutated });
    h.documentsQuery.mockClear();
    h.docRulesList.mockClear();
    const r = await s.assign(7, '（2026）京0105民初9号');
    expect(r).toEqual({ ok: true });
    expect(h.documentsAssign).toHaveBeenCalledWith(7, '（2026）京0105民初9号');
    expect(h.documentsQuery.mock.calls.length).toBeGreaterThanOrEqual(2); // load + arrivals
    expect(h.docRulesList.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(onMutated).toHaveBeenCalledTimes(1);
    s.detach();
  });

  it('afterWrite 扇出含案号候选重拉（写族可能产生新案号，D-4）', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useDocumentsStore();
    h.getAllCaseNumbers.mockClear();
    await s.assign(7, '（2026）京0105民初9号');
    expect(h.getAllCaseNumbers).toHaveBeenCalledWith(1000);
  });

  it('assign 失败（未生效）：不刷新、onMutated 不触发', async () => {
    const onMutated = vi.fn();
    const h = baseHandlers({ documentsAssign: vi.fn(async () => null) });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    s.attach({ onMutated });
    h.documentsQuery.mockClear();
    const r = await s.assign(1, 'x');
    expect(r.ok).toBe(false);
    expect(onMutated).not.toHaveBeenCalled();
    expect(h.documentsQuery).not.toHaveBeenCalled();
    s.detach();
  });

  it('refreshPage：并发双调只跑一轮（in-flight 去重防 watch 抖动双拉）', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useDocumentsStore();
    await Promise.all([s.refreshPage(), s.refreshPage()]);
    // 单轮 refreshPage = load 一次 + refreshArrivals 一次 = documentsQuery 2 次；双调去重后仍是 2
    expect(h.documentsQuery.mock.calls.length).toBe(2);
  });

  it('removeDoc：null=记录不存在（ok:false 不刷），行对象=透传 removed_file', async () => {
    const h = baseHandlers({ documentsDelete: vi.fn(async () => null) });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    const bad = await s.removeDoc(3);
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain('删除未生效');
    h.documentsDelete = vi.fn(async () => ({ id: 3, file_path: 'p', removed_file: false }));
    const ok = await s.removeDoc(3, false);
    expect(ok).toEqual({ ok: true, removedFile: false });
    expect(h.documentsDelete).toHaveBeenCalledWith(3, false);
  });

  it('autoArchiveDoc：成功带回案号；失败透传 message、无 message 走「可手动归类」兜底', async () => {
    const h = baseHandlers({ documentsAutoArchive: vi.fn(async () => ({ success: false, message: 'AI 服务未配置' })) });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    const r = await s.autoArchiveDoc(1, 'p.pdf');
    expect(r).toEqual({ ok: false, error: 'AI 服务未配置' });
    h.documentsAutoArchive = vi.fn(async () => ({ success: false }));
    expect((await s.autoArchiveDoc(1, 'p.pdf')).error).toBe('未识别到案号，可手动归类');
  });

  it('refreshCaseNumber：null→重侦失败；对象→透传 case_number', async () => {
    const h = baseHandlers({ documentsRefreshCaseNumber: vi.fn(async () => null) });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    expect(await s.refreshCaseNumber(1)).toEqual({ ok: false, error: '重侦失败' });
    h.documentsRefreshCaseNumber = vi.fn(async () => ({ id: 1, case_number: '（2026）京0105民初1号', changed: true }));
    expect(await s.refreshCaseNumber(1)).toEqual({ ok: true, caseNumber: '（2026）京0105民初1号' });
  });

  it('batchDownload：失败只回 message 不刷（成功路径由 afterWrite 同族用例覆盖）', async () => {
    const h = baseHandlers({ batchDownloadCourtPdfs: vi.fn(async () => ({ success: false, message: '未找到有效链接' })) });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    h.documentsQuery.mockClear();
    expect(await s.batchDownload('无链接')).toMatchObject({ ok: false, error: '未找到有效链接' }); // 原始 res 一并透传
    expect(h.documentsQuery).not.toHaveBeenCalled();
  });
});

describe('documents store · 建议流（采纳/忽略复用 link 域）', () => {
  it('loadSuggestions 带 subjectKind 过滤；DomainError 静默（页面空态承接）', async () => {
    const h = baseHandlers({ documentsSuggestions: vi.fn(async () => ({ error: '建议域未就位' })) });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    await s.loadSuggestions();
    expect(h.documentsSuggestions).toHaveBeenCalledWith({ subjectKind: 'court_document' });
    expect(s.suggestionsLoaded).toBe(true);
    expect(s.suggestions).toEqual([]);
  });

  it('acceptSuggestion：linkAccept {suggestionId,overrides} 透传 + effectCaseId 回传 + 刷新', async () => {
    const h = baseHandlers({ linkAccept: vi.fn(async () => ({ effectCaseId: 42 })) });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    h.documentsQuery.mockClear();
    const r = await s.acceptSuggestion(5, { caseId: 42 });
    expect(r).toEqual({ ok: true, effectCaseId: 42 });
    expect(h.linkAccept).toHaveBeenCalledWith({ suggestionId: 5, overrides: { caseId: 42 } });
    expect(h.documentsQuery).toHaveBeenCalled();
  });

  it('acceptSuggestion：DomainError/抛错都收敛为 ok:false+error，不刷新', async () => {
    const h = baseHandlers({ linkAccept: vi.fn(async () => ({ error: '建议已过期' })) });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    h.documentsQuery.mockClear();
    expect(await s.acceptSuggestion(5)).toEqual({ ok: false, error: '建议已过期' });
    h.linkAccept = vi.fn(async () => {
      throw new Error('boom');
    });
    expect((await s.acceptSuggestion(5)).error).toBe('boom');
    expect(h.documentsQuery).not.toHaveBeenCalled();
  });

  it('dismissSuggestion：成功刷新、DomainError 收敛', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useDocumentsStore();
    expect(await s.dismissSuggestion(9)).toEqual({ ok: true });
    h.linkDismiss = vi.fn(async () => ({ error: 'nope' }));
    expect(await s.dismissSuggestion(9)).toEqual({ ok: false, error: 'nope' });
  });
});

describe('documents store · 学习规则（自 T11b cases 迁入的三条等价断言）', () => {
  it('deleteRule 原样回传 {deleted, recomputedDocs}（cases 旧域曾吞成 void 的口径不得回归）', async () => {
    const h = baseHandlers({ docRulesDelete: vi.fn(async () => ({ deleted: true, recomputedDocs: 2 })) });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    expect(await s.deleteRule(11)).toEqual({ deleted: true, recomputedDocs: 2 });
  });

  it('删规则后规则表重新拉取（唯一删除出口 ⇒ 唯一刷新路径）', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useDocumentsStore();
    await s.loadRules();
    h.docRulesList.mockClear();
    await s.deleteRule(1);
    expect(h.docRulesList).toHaveBeenCalled();
    expect(s.rulesLoaded).toBe(true);
  });

  it('deleted:false 不抛错且仍刷新一次（幂等删除语义）', async () => {
    const h = baseHandlers({ docRulesDelete: vi.fn(async () => ({ deleted: false, recomputedDocs: 0 })) });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    h.docRulesList.mockClear();
    expect(await s.deleteRule(999)).toEqual({ deleted: false, recomputedDocs: 0 });
    expect(h.docRulesList.mock.calls.length).toBe(1);
  });

  it('reclassifyDoc 走 doc:reclassify（改判即写学习规则），未生效收敛为错误态', async () => {
    const h = baseHandlers({ docReclassify: vi.fn(async () => ({ success: false })) });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    expect(await s.reclassifyDoc(3, 'p05')).toEqual({ ok: false, error: '改判未生效' });
    expect(h.docReclassify).toHaveBeenCalledWith(3, 'p05');
  });
});

describe('documents store · 校验位置 / 案号候选 / shell 转发', () => {
  it('verifyPositions 把原始结构归一为 summary 三数并透传 missing', async () => {
    const missing = [{ id: 1, file_path: 'x.pdf' }];
    const h = baseHandlers({
      verifyCourtDocumentPaths: vi.fn(async () => ({ total: 5, repaired: [{}, {}], missing, downloadDir: 'D:/dl' })),
    });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    const r = await s.verifyPositions();
    expect(r.ok).toBe(true);
    expect(r.summary).toEqual({ total: 5, repairedCount: 2, missingCount: 1 });
    expect(r.missing).toEqual(missing);
    expect(h.documentsQuery).toHaveBeenCalled(); // 校验后行集刷新
  });

  it('verifyPositions 成功后触发 onMutated（路径修复→传票缓存重读副作用承接，D-2）', async () => {
    const onMutated = vi.fn();
    const h = baseHandlers({
      verifyCourtDocumentPaths: vi.fn(async () => ({ total: 1, repaired: [{}], missing: [], downloadDir: 'D:/dl' })),
    });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    s.attach({ onMutated });
    const r = await s.verifyPositions();
    expect(r.ok).toBe(true);
    expect(onMutated).toHaveBeenCalledTimes(1);
    s.detach();
  });

  it('loadCaseNumbers：null 响应归一空数组（下拉不炸）', async () => {
    const h = baseHandlers({ getAllCaseNumbers: vi.fn(async () => null) });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    await s.loadCaseNumbers();
    expect(s.caseNumbers).toEqual([]);
    expect(h.getAllCaseNumbers).toHaveBeenCalledWith(1000);
  });

  it('openLocalPath/revealFile：空路径直接拒；success:false 透出 error', async () => {
    const h = baseHandlers({ openFilePath: vi.fn(async () => ({ success: false, error: '找不到文件' })) });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    expect(await s.openLocalPath('')).toEqual({ ok: false, error: '路径为空' });
    expect(await s.openLocalPath('a.pdf')).toEqual({ ok: false, error: '找不到文件' });
    expect(await s.revealFile('a.pdf')).toEqual({ ok: true });
  });
});

describe('documents store · 事件归属（T15a：注册在本 store，attach 幂等/detach 全卸）', () => {
  it('attach 恰好注册 court-docs-arrived + legal-docs-uploaded 两频道，各 1 监听器', () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useDocumentsStore();
    s.attach({});
    expect(h.onCourtDocsArrived).toHaveBeenCalledTimes(1);
    expect(h.onLegalDocsUploaded).toHaveBeenCalledTimes(1);
    s.detach();
  });

  it('事件回调：先 refreshPage（文书读面自刷新）再走 App 注入的副作用回调，载荷透传', async () => {
    let arrived: ((d: unknown) => void) | null = null;
    const onData = vi.fn();
    const h = baseHandlers({
      onCourtDocsArrived: vi.fn((cb: (d: unknown) => void) => {
        arrived = cb;
        return () => undefined;
      }),
    });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    s.attach({ onCourtDocsArrived: onData });
    h.documentsQuery.mockClear();
    (arrived as unknown as (d: unknown) => void)({ count: 2 });
    await flush();
    expect(h.documentsQuery.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(onData).toHaveBeenCalledWith({ count: 2 });
    s.detach();
  });

  it('attach 桥面不全防御：on* 频道通道缺失时不抛错、不登记监听（typeof 守卫）', () => {
    const h = baseHandlers();
    delete h.onCourtDocsArrived;
    delete h.onLegalDocsUploaded;
    mockElectronAPI(h);
    const s = useDocumentsStore();
    expect(() => s.attach({})).not.toThrow();
    s.detach(); // 空反订阅亦不抛
  });

  it('再 attach 先卸旧监听并替换钩子（幂等，不叠监听、不残留幽灵回调）', async () => {
    const off1 = vi.fn();
    const h = baseHandlers({ onCourtDocsArrived: vi.fn(() => off1) });
    mockElectronAPI(h);
    const s = useDocumentsStore();
    const onMutated = vi.fn();
    s.attach({ onMutated });
    s.attach({}); // 第二次 attach：反订阅第一次 + 钩子整体替换（旧 App 卸载后不得再被调）
    expect(off1).toHaveBeenCalledTimes(1);
    await s.assign(1, 'x');
    expect(onMutated).not.toHaveBeenCalled();
    s.detach();
  });
});
