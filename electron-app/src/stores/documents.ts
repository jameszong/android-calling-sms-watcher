/**
 * 文书库状态（Pinia · 切片③b）
 *
 * **文书数据的渲染层唯一读面**：court_documents 的行/计数/建议/学习规则与文书写操作
 * 全部经本 store 走 T17③a 契约通道（documents:query / documents:count /
 * documents:suggestions / 写族 + doc:* 规则），组件零直调 IPC（第五红线）。
 * 例外（有意保留、各有出处注释）：
 *  - 短信页「本组文书」getCourtDocumentsBySms / getCourtDocCountsBySms（④ 通信组接手，③a §5a）；
 *  - 旧桥 getSubpoenaDocumentsByCaseNumber 的渲染层唯一出口＝本 store
 *    subpoenaDocsByCaseNumber（收尾卡 §2-E 落点兑现；日历传票缓存由 stores/hearings 消费）。
 *
 * 展示口径与文案一律在 components/documentsDisplay.ts（唯一出口），本 store 只
 * 「取数 + 状态 + 结果归一 + 写后自动刷新」；「未识别」badge 与页内计数共用
 * documents:count {unlinked:true} 同一出处（§2.2）。
 * 分组视图（main 线收尾卡③b）：组头 documents:groups、组内行仍 documents:query（口径 E，
 * 行读唯一出处）；组键显示串/惰性展开/写后重置的纯函数口径在 documentsDisplay 分组段。
 *
 * 事件（T15a 纪律）：court-docs-arrived / legal-docs-uploaded 的 IPC 注册自
 * stores/cases.ts 迁入本 store（文书到达属文书域）；每频道恰好一个监听器、
 * attach 幂等（先卸再装）、detach 全量反订阅、模块顶层零注册（App 根 onMounted 挂）。
 * cases-changed 仍归 cases store：文书事件旧行为里含案件列表刷新，由 attach opts
 * 回调（App 编排）承担，不在本 store 反向 import cases store（防环）。
 */
import { defineStore } from 'pinia';
import { computed, reactive, ref } from 'vue';
import type { ArchiveRuleRow } from '../db/types';
import {
  DOC_FETCH_LIMIT,
  DOC_GROUP_FETCH_LIMIT,
  DOC_PAGE_SIZE,
  UNLINKED_GROUP_KEY,
  buildDocumentQuery,
  emptyDocFilters,
  groupKeyOf,
  rowMatchesLinkState,
  type DocFilterState,
  type VerifyPathsSummary,
} from '../components/documentsDisplay';

type DomainError = { error: string };

export interface OpResult {
  ok: boolean;
  error?: string;
}

/** 文书写操作成功后的 App 侧副作用钩子（传票缓存重读等；attach 时注入） */
export interface DocumentsEventOptions {
  /** 法院文书自动下载到达（含 iOS 复用管线的到达；载荷形状从声明提取） */
  onCourtDocsArrived?: (data: CourtDocsArrivedData) => void;
  /**
   * 手动上传完成。传票 → 开庭日历的 AI 提取管线在 stores/hearings（aiExtractAndFill，
   * 收尾卡 §2-C③），App 只做事件到达通知与逐份 await 编排（载荷里的 subpoenas 即入口），
   * 本 store 只负责文书数据刷新。
   */
  onLegalDocsUploaded?: (data: LegalDocsUploadedData) => void;
  /** 任意文书写操作成功后（归案/删除/改判/上传/批量下载/校验修复…）：传票缓存等 App 副作用 */
  onMutated?: () => void;
}

const isErr = (x: unknown): x is DomainError =>
  !!x && typeof x === 'object' && typeof (x as { error?: unknown }).error === 'string';

/** 形状只从声明提取，不手抄（stores/cases · workbench DocCacheRow 先例） */
type CourtDocsArrivedData = Parameters<Parameters<typeof window.electronAPI.onCourtDocsArrived>[0]>[0];
type LegalDocsUploadedData = Parameters<Parameters<typeof window.electronAPI.onLegalDocsUploaded>[0]>[0];
type LegalUploadResult = Awaited<ReturnType<typeof window.electronAPI.documentsUpload>>;
type VerifyPathsRaw = Awaited<ReturnType<typeof window.electronAPI.verifyCourtDocumentPaths>>;
type BatchDownloadResult = Awaited<ReturnType<typeof window.electronAPI.batchDownloadCourtPdfs>>;

/** 新到材料缓存上限（原 workbench DOC_CACHE_LIMIT 随取数面迁入；行读唯一通道 documents:query） */
const ARRIVAL_CACHE_LIMIT = 500;

export const useDocumentsStore = defineStore('documents', () => {
  const el = () => (typeof window !== 'undefined' && window.electronAPI ? window.electronAPI : null);

  // ==================== 筛选态与行集（documents:query） ====================
  const filters = ref<DocFilterState>(emptyDocFilters());
  /** 当前筛选态全量行集（全量取数+前端分页，③b 收口 P1；服务端筛选后、'linked' 行级补筛后） */
  const rows = ref<DecoratedDocRow[]>([]);
  /** 当前筛选态命中总数（= rows 行数，与 pagedRows 分页窗口同源；页脚「命中 N」精确） */
  const total = ref(0);
  const loading = ref(false);
  const loaded = ref(false);
  const error = ref<string | null>(null);

  // ==================== 全局计数（documents:count 唯一口径；badge 与页脚同源） ====================
  const totalCount = ref(0);
  const unlinkedCount = ref(0);

  /** 侧栏「文书库」badge：未识别数（App 只转发此值） */
  const badgeUnlinked = computed(() => unlinkedCount.value);

  // ==================== 新到材料缓存（工作台首页共用，避免第二读面） ====================
  const arrivalCache = ref<DecoratedDocRow[]>([]);

  // ==================== 建议流（documents:suggestions 同装配件） ====================
  const suggestions = ref<SuggestionRow[]>([]);
  const suggestionsLoaded = ref(false);
  const suggestionsLoading = ref(false);

  // ==================== 学习规则（规则管理入口收敛文书库页，自案件页迁来） ====================
  const rules = ref<ArchiveRuleRow[]>([]);
  const rulesLoaded = ref(false);

  // ==================== 案号候选（手动归案/编辑/上传抽屉共用下拉） ====================
  const caseNumbers = ref<string[]>([]);

  // ==================== 分组视图读面（main 线收尾卡③b · 口径 A–L） ====================
  // groups＝documents:groups 组头（一次 IPC）；groupDocs＝组内行惰性缓存（键＝groupKeyOf，
  // 首次展开/切未识别 tab 才经 documents:query 取，口径 E 行读唯一出处不另开通道）。
  // 已知边界（③a 评审，本卡不修，任务书 §4-改动2/§6-9）：case_number 恰为 LEGACY 字面量
  // 「未识别案号」的组按 identified 走 caseNumber 分支读取即可，组行会被
  // queryDocuments 的兼容映射拦成未归案行集——**不得**写切换 caseNumberEmpty 的特判
  //（会造口径第二出处）；根治在 LEGACY 映射退役另卡。

  const groups = ref<DocumentGroupRow[]>([]);
  const groupsLoading = ref(false);
  const groupDocs = reactive<Record<string, DecoratedDocRow[]>>({});
  const groupDocsLoading = reactive<Record<string, boolean>>({});
  const expandedGroups = ref<string[]>([]);

  /**
   * 代际计数：resetGroupView（写后重置）递增，在途的组行响应到达时若代际已变即丢弃——
   * 防止「写前发起的旧查询」在重置后回填过期行集（缓存跨代污染）。
   * groupDocsInflight 只做同 key 去重（in-flight 不重发）。
   */
  let groupsGen = 0;
  const groupDocsInflight = new Map<string, Promise<void>>();

  /**
   * 组头重拉（口径 H）：成功先清组行缓存再写 groups，默认展开第一个有案号组；失败静默保旧值（同 refreshCounts 口径）。
   * **有意不去重**：写后刷新必须独立成行——复用写前在途 promise 会吞掉写后刷新；
   * better-sqlite3 同步串行 ⇒ 响应序=请求序，末次响应收敛。
   */
  async function loadGroups(): Promise<void> {
    const api = el();
    if (!api) return;
    groupsLoading.value = true;
    try {
      const res = await api.documentsGroups({});
      if (isErr(res)) return;
      for (const k of Object.keys(groupDocs)) delete groupDocs[k];
      for (const k of Object.keys(groupDocsLoading)) delete groupDocsLoading[k];
      groups.value = res;
      const first = res.find((g) => g.case_number != null);
      if (first) {
        expandedGroups.value = [groupKeyOf(first)];
        // 口径 H 落点：默认展开即该组的首次展开 ⇒ 拉其行（否则第一组常显空壳，
        // §6-1/§6-2「最近文书」复测口径不成立；组头默认展开是唯一自动拉行的组）
        void loadGroupDocs(groupKeyOf(first));
      } else {
        expandedGroups.value = [];
      }
    } catch {
      /* 保旧值（组头宁旧勿假空） */
    } finally {
      groupsLoading.value = false;
    }
  }

  async function fetchGroupDocs(key: string, gen: number): Promise<void> {
    const api = el();
    if (!api) return;
    groupDocsLoading[key] = true;
    try {
      const q: DocumentQueryOptions =
        key === UNLINKED_GROUP_KEY
          ? { caseNumberEmpty: true, limit: DOC_GROUP_FETCH_LIMIT }
          : { caseNumber: key, limit: DOC_GROUP_FETCH_LIMIT };
      const res = await api.documentsQuery(q);
      if (!isErr(res) && gen === groupsGen) groupDocs[key] = res.rows;
    } catch {
      /* {error}/异常静默保旧值（组行宁缺勿假） */
    } finally {
      if (gen === groupsGen) groupDocsLoading[key] = false;
    }
  }

  /** 组内行首次加载（惰性，口径 H）：同 key 在途去重；已有缓存不重发 */
  function loadGroupDocs(key: string): Promise<void> {
    const inflight = groupDocsInflight.get(key);
    if (inflight) return inflight;
    const gen = groupsGen;
    const p = fetchGroupDocs(key, gen).finally(() => {
      if (groupDocsInflight.get(key) === p) groupDocsInflight.delete(key);
    });
    groupDocsInflight.set(key, p);
    return p;
  }

  /** 开合组：展开且未加载 ⇒ 触发该组行读（折叠不清缓存，重开不重取——§6-2 复测口径） */
  function toggleGroup(key: string): void {
    if (expandedGroups.value.includes(key)) {
      expandedGroups.value = expandedGroups.value.filter((k) => k !== key);
      return;
    }
    expandedGroups.value = [...expandedGroups.value, key];
    if (!groupDocs[key]) void loadGroupDocs(key);
  }

  /** 分组视图整体重置（写后口径 H）：组头/组行/展开态清空，由调用方随后重拉 */
  function resetGroupView(): void {
    groupsGen += 1;
    groupDocsInflight.clear();
    groups.value = [];
    for (const k of Object.keys(groupDocs)) delete groupDocs[k];
    for (const k of Object.keys(groupDocsLoading)) delete groupDocsLoading[k];
    expandedGroups.value = [];
  }

  /** 「已归案」全局精确总数（count 通道两数相减；行分页口径见 pagedRows，此处仅供计数展示） */
  const linkedTotal = computed(() => Math.max(0, totalCount.value - unlinkedCount.value));

  // ==================== 行读 ====================

  /** 请求序号：并发 load（翻页/事件重拉/筛选抖动）时丢弃旧响应，防后发先至旧值覆盖新行 */
  let reqSeq = 0;

  async function load(): Promise<void> {
    const api = el();
    if (!api) {
      error.value = '渲染层未注入 electronAPI';
      return;
    }
    const seq = ++reqSeq;
    loading.value = true;
    try {
      const f = filters.value;
      // ③b 收口修复（P1，James 裁决）：全量取数 + 前端精确分页。服务端只负责
      // 关键词/来源/类型/归档项/未识别筛选；「已归案」仍行级补筛（documents:query
      // 无 linked 参数，③a 缺口，新契约参数落地后此过滤改服务端）；分页全在前端
      // （pagedRows），total 与分页窗口同源——消除旧「服务端 50 行/页 + 行级补筛」
      // 的行散落/空尾页/页脚数不准。
      const res = await api.documentsQuery(buildDocumentQuery(f, { limit: DOC_FETCH_LIMIT, offset: 0 }));
      if (seq !== reqSeq) return; // 已有更新的 load 在途/完成，本响应作废
      if (isErr(res)) {
        error.value = res.error;
      } else {
        error.value = null;
        rows.value = f.linkState === 'linked'
          ? res.rows.filter((r) => rowMatchesLinkState(r, f))
          : res.rows;
        total.value = rows.value.length; // 与 pagedRows 同源（越 DOC_FETCH_LIMIT 退化为窗口数，单机量级不达）
        loaded.value = true;
      }
    } catch (err) {
      if (seq !== reqSeq) return;
      error.value = String((err as Error)?.message ?? err);
    } finally {
      if (seq === reqSeq) loading.value = false;
    }
  }

  async function refreshCounts(): Promise<void> {
    const api = el();
    if (!api) return;
    try {
      const [t, u] = await Promise.all([api.documentsCount({}), api.documentsCount({ unlinked: true })]);
      if (typeof t === 'number' && t >= 0) totalCount.value = t;
      if (typeof u === 'number' && u >= 0) unlinkedCount.value = u;
    } catch {
      /* 计数失败保旧值（badge 宁旧勿假零） */
    }
  }

  async function refreshArrivals(): Promise<void> {
    const api = el();
    if (!api) return;
    try {
      const res = await api.documentsQuery({ limit: ARRIVAL_CACHE_LIMIT });
      if (!isErr(res)) arrivalCache.value = res.rows;
    } catch {
      /* 同 refreshCounts：保旧值 */
    }
    await refreshCounts();
  }

  async function loadSuggestions(): Promise<void> {
    const api = el();
    if (!api) return;
    suggestionsLoading.value = true;
    try {
      const res = await api.documentsSuggestions({ subjectKind: 'court_document' });
      if (!isErr(res)) suggestions.value = res;
      suggestionsLoaded.value = true;
    } catch {
      /* 建议流失败不弹错（页面空态承接） */
    } finally {
      suggestionsLoading.value = false;
    }
  }

  async function loadRules(): Promise<void> {
    const api = el();
    if (!api) return;
    try {
      rules.value = await api.docRulesList();
      rulesLoaded.value = true;
    } catch {
      /* 规则表失败保旧值 */
    }
  }

  async function loadCaseNumbers(): Promise<void> {
    const api = el();
    if (!api) return;
    try {
      caseNumbers.value = (await api.getAllCaseNumbers(1000)) || [];
    } catch {
      /* 下拉候选失败保旧值 */
    }
  }

  let pageInflight: Promise<void> | null = null;
  /** 页面可见时的合并刷新（in-flight 去重，避免 watch 抖动双拉） */
  async function refreshPage(): Promise<void> {
    if (pageInflight) return pageInflight;
    pageInflight = Promise.all([load(), refreshCounts(), loadSuggestions(), refreshArrivals(), loadGroups()])
      .then(() => undefined)
      .finally(() => {
        pageInflight = null;
      });
    return pageInflight;
  }

  // ==================== 筛选动作（写筛选态即回页首并重拉） ====================

  function setFilters(patch: Partial<DocFilterState>, reload = true): void {
    filters.value = { ...filters.value, ...patch, page: 'page' in patch ? (patch.page as number) : 1 };
    if (reload) void load();
  }

  /**
   * 分页行集（前端精确分页唯一出口：全量 rows 按页 slice；pager 的 :total 用 total
   * 同源，翻页不重新取数——③b 收口 P1 配套）
   */
  const pagedRows = computed(() => {
    const start = (Math.max(1, filters.value.page) - 1) * DOC_PAGE_SIZE;
    return rows.value.slice(start, start + DOC_PAGE_SIZE);
  });

  function setPage(page: number): void {
    // 前端分页：只改页码，行集 slice 响应式更新（不再服务端取数）
    filters.value = { ...filters.value, page: Math.max(1, page) };
  }

  function resetFilters(): void {
    filters.value = emptyDocFilters();
    void load();
  }

  const pageSize = DOC_PAGE_SIZE;

  // ==================== 写操作（成功后按写档位自动刷新） ====================

  /**
   * 写后刷新档位（任务 G · 写后刷新分档）。
   *
   * 两档共有的刷新面（**不可再减**，逐项说明为什么它必须留）：
   * - `load()`：行集。列表行的**权威形态在主进程**——`case_number` 经
   *   `normalizeCaseNumber` 归一、`doc_type_label`/`archive_item_name` 由 `decorateDocRow`
   *   生成、`case_id` 关联只在库里。渲染层拿写入入参本地拼一份就是「同一件事实两个出处」
   *   （全角/半角案号立刻分叉）。真要省掉这一发，得先有按 id 的窄读通道
   *   （`documents:byId`，五层 IPC 契约）——属另一卡。
   * - `refreshCounts()`：badge 与页脚「未识别」数（documents:count 唯一口径）。
   * - `loadCaseNumbers()`：候选列表 union 了「未归案文书的 case_number」，改案号即变。
   * - `loadRules()`：改判会写学习规则；规则表就在本页。
   * - `loadSuggestions()`：建议的输入含 `doc.caseId` / `doc.caseNumber`（todoRules 族 1），
   *   改案号会**新增或消解**建议。少了它，本页「自动归案建议」卡在改案号后停在旧结论——
   *   同一屏上的两个数字互相矛盾，正是本仓反复出过的那类不一致。
   * - 分组视图重置 + 重拉：组键就是 case_number，改案号即换组。
   *
   * 两档**唯一**的差别是 `refreshArrivals()`（新到材料缓存，另一次 500 行 documents:query）：
   * - `bulk`（归案/删除/上传/批量下载/删规则/采纳忽略建议）：集合与关联都可能变，必刷。
   * - `single`（重命名/改案号/重侦/AI 归案/改判）：**此页不消费该缓存**（消费者是工作台
   *   「新到材料」卡），且回到工作台即 `refreshAll()` 内含 `refreshArrivals()` 全量补齐——
   *   陈旧窗口只是「切 tab 之前」，用户看不到。省下的是每次单行写一次 500 行 IPC。
   */
  type WriteTier = 'single' | 'bulk';

  async function afterWrite(tier: WriteTier): Promise<void> {
    const fanout: Promise<unknown>[] = [
      load(),
      refreshCounts(),
      loadCaseNumbers(),
      loadRules(),
      loadSuggestions(),
    ];
    if (tier === 'bulk') fanout.push(refreshArrivals());
    await Promise.all(fanout);
    const fn = mutateHooks.onMutated;
    try {
      fn?.();
    } catch {
      /* App 副作用异常不影响写结果回传 */
    }
    // 分组视图（口径 H）：写后重置组头/组行/展开态并重拉，重新默认展开第一组
    // （老版本 loadCourtDocGroups 语义；行集仍惰性，不在写后 eager 拉）
    resetGroupView();
    void loadGroups();
  }

  /** 手动归案（documents:assign；新案号由主进程建档，旧对话框语义） */
  async function assign(docId: number, caseNumber: string): Promise<OpResult> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = await api.documentsAssign(docId, caseNumber);
      if (!res?.success) return { ok: false, error: '归案未生效' };
      await afterWrite('bulk');
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /** 编辑记录（重命名 / 改案号） */
  async function updateDoc(
    id: number,
    fields: { document_name?: string; case_number?: string | null },
  ): Promise<OpResult> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = await api.documentsUpdate(id, fields);
      if (!res?.success) return { ok: false, error: '保存未生效' };
      await afterWrite('single');
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  async function removeDoc(id: number, removeFile = true): Promise<OpResult & { removedFile?: boolean }> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = await api.documentsDelete(id, removeFile);
      if (res === null || res === undefined) return { ok: false, error: '删除未生效（记录可能不存在）' };
      await afterWrite('bulk');
      return { ok: true, removedFile: res.removed_file };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /** 重侦案号（文件名/父目录解析，不送 AI） */
  async function refreshCaseNumber(id: number): Promise<OpResult & { caseNumber?: string | null }> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = await api.documentsRefreshCaseNumber(id);
      if (!res) return { ok: false, error: '重侦失败' };
      await afterWrite('single');
      return { ok: true, caseNumber: res.case_number };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /** AI 识别案号并归案（documents:autoArchive；pdfPath 缺省回退行内 file_path 由调用方给） */
  async function autoArchiveDoc(
    docId: number,
    pdfPath: string,
  ): Promise<OpResult & { caseNumber?: string; message?: string }> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = await api.documentsAutoArchive(docId, pdfPath);
      if (res.success) {
        await afterWrite('single');
        return { ok: true, caseNumber: res.caseNumber };
      }
      return { ok: false, error: res.message || '未识别到案号，可手动归类' };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /** 人工改判归档项（写学习规则；规则表随之刷新——single 档已含 loadRules） */
  async function reclassifyDoc(docId: number, itemCode: string): Promise<OpResult> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = await api.docReclassify(docId, itemCode);
      if (!res?.success) return { ok: false, error: '改判未生效' };
      await afterWrite('single');
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  async function deleteRule(id: number): Promise<{ deleted?: boolean; recomputedDocs?: number } | OpResult> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      // 主进程实际返回 {deleted, recomputedDocs}（①b stores/cases 同口径，声明待 T 后续收编）
      const res = (await api.docRulesDelete(id)) as { deleted?: boolean; recomputedDocs?: number };
      await afterWrite('bulk'); // 删规则会重算全库非人工分类 ⇒ 行集大改
      return res;
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /** 上传（documents:upload 原管线不变；成功后统一刷新） */
  async function upload(
    items: Array<{ sourcePath: string; displayName?: string; caseNumber?: string | null }>,
  ): Promise<{ ok: boolean; error?: string; res?: LegalUploadResult }> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = await api.documentsUpload(items);
      await afterWrite('bulk');
      return { ok: true, res };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  async function pickFiles(): Promise<{ paths: string[] | null; error?: string }> {
    const api = el();
    if (!api) return { paths: null, error: '渲染层未注入 electronAPI' };
    try {
      return { paths: await api.documentsPickFiles() };
    } catch (err) {
      return { paths: null, error: String((err as Error)?.message ?? err) };
    }
  }

  /** 校验文件位置（旧 verifyCourtDocumentPaths 通道；③a 无新契约等价物，已列缺口） */
  async function verifyPositions(): Promise<{
    ok: boolean;
    error?: string;
    summary?: VerifyPathsSummary;
    missing?: VerifyPathsRaw['missing'];
  }> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res: VerifyPathsRaw = await api.verifyCourtDocumentPaths();
      const summary: VerifyPathsSummary = {
        total: res?.total ?? 0,
        repairedCount: res?.repaired?.length ?? 0,
        missingCount: res?.missing?.length ?? 0,
      };
      await Promise.all([load(), refreshCounts()]);
      // 路径修复改 file_path → 日历传票缓存必须重读（旧 App verifyDocPaths 的
      // loadHearingSubpoenas 副作用经此钩子承接，D-2）
      const fn = mutateHooks.onMutated;
      try {
        fn?.();
      } catch {
        /* App 副作用异常不影响校验结果回传（与 afterWrite 同口径） */
      }
      return { ok: true, summary, missing: res?.missing || [] };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /** 批量下载工具（短信文本提取案号+链接；成功后刷新） */
  async function batchDownload(text: string): Promise<{ ok: boolean; error?: string; res?: BatchDownloadResult }> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = await api.batchDownloadCourtPdfs(text);
      if (res.success) await afterWrite('bulk'); // 批量下载=新增行族
      return { ok: !!res.success, error: res.success ? undefined : res.message, res };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  async function acceptSuggestion(
    suggestionId: number,
    overrides?: { caseId?: number | null },
  ): Promise<OpResult & { effectCaseId?: number | null }> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    const res = await api
      .linkAccept({ suggestionId, overrides })
      .catch((err) => ({ error: String((err as Error)?.message ?? err) }));
    if (isErr(res)) return { ok: false, error: res.error };
    await afterWrite('bulk'); // 采纳建议＝归案（集合/关联变，建议流本身也少一条）
    return { ok: true, effectCaseId: res.effectCaseId };
  }

  async function dismissSuggestion(suggestionId: number): Promise<OpResult> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    const res = await api
      .linkDismiss({ suggestionId })
      .catch((err) => ({ error: String((err as Error)?.message ?? err) }));
    if (isErr(res)) return { ok: false, error: res.error };
    await afterWrite('bulk'); // 忽略建议＝建议流少一条（务必重取，否则被忽略建议仍显示）
    return { ok: true };
  }

  // ==================== 传票按案号读（旧桥唯一渲染层出口，收尾卡 §2-E） ====================

  /**
   * 某案号的传票文书（getSubpoenaDocumentsByCaseNumber 薄转发；`limit` 逐字默认 20，
   * 与旧 App 传票缓存同参）。文书域读面唯一出处（③b 不变量；②b 注释
   * 「getSubpoenaDocumentsByCaseNumber 是文书读，不属 hearing 全局面」落点兑现）。
   */
  async function subpoenaDocsByCaseNumber(
    caseNumber: string,
    limit = 20,
  ): Promise<DecoratedDocRow[]> {
    const api = el();
    if (!api) return [];
    // 异常原样上抛（由消费方 loadHearingSubpoenas 的外层 catch 承接，
    // 与迁移前 App 内直调时的失败语义一致——不在转发层吞错改形）
    const docs = await api.getSubpoenaDocumentsByCaseNumber(caseNumber, limit);
    return docs || [];
  }

  // ==================== 本机 shell 薄转发（组件零直调 IPC） ====================

  async function openLocalPath(p: string): Promise<OpResult> {
    const api = el();
    if (!api || !p) return { ok: false, error: '路径为空' };
    try {
      const res = await api.openFilePath(p);
      if (res && !res.success) return { ok: false, error: res.error || '未知错误' };
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  async function revealFile(p: string): Promise<OpResult> {
    const api = el();
    if (!api || !p) return { ok: false, error: '路径为空' };
    try {
      const res = await api.openFilePathInFolder(p);
      if (res && !res.success) return { ok: false, error: res.error || '未知错误' };
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  // ==================== 事件订阅（T15a 不变量） ====================

  /**
   * court-docs-arrived / legal-docs-uploaded 的唯一 IPC 注册点（自 stores/cases.ts
   * 迁入——文书到达属文书域；App 根 onMounted 调用，模块顶层零注册）。
   * 案件列表刷新（旧 cases store 在本事件里顺带 loadList）经 opts 回调由 App 编排，
   * 本 store 不 import cases store（防环）。
   */
  const eventUnsubscribers: (() => void)[] = [];
  const mutateHooks: { onMutated?: () => void } = {};

  function attach(opts?: DocumentsEventOptions): void {
    detach();
    mutateHooks.onMutated = opts?.onMutated;
    const api = el();
    if (!api) return;
    const reg = (off: (() => void) | undefined | void) => {
      if (typeof off === 'function') eventUnsubscribers.push(off);
    };
    // 频道桥存在性防御（cases store 同口径：测试环境桥面不全时不炸 attach）
    if (typeof api.onCourtDocsArrived === 'function') {
      reg(
        api.onCourtDocsArrived((data) => {
          void refreshPage();
          opts?.onCourtDocsArrived?.(data);
        }),
      );
    }
    if (typeof api.onLegalDocsUploaded === 'function') {
      reg(
        api.onLegalDocsUploaded((data) => {
          void refreshPage();
          opts?.onLegalDocsUploaded?.(data);
        }),
      );
    }
  }

  /** 配对 attach()：全量反订阅，并清空 App 注入的副作用钩子 */
  function detach(): void {
    for (const off of eventUnsubscribers.splice(0)) {
      try {
        off();
      } catch {
        /* detach 时的反订阅异常可忽略（与其余 store 同口径） */
      }
    }
    mutateHooks.onMutated = undefined;
  }

  return {
    // 筛选态与行集（rows=全量筛选行集，pagedRows=分页窗口，组件表格绑后者）
    filters,
    rows,
    pagedRows,
    total,
    loading,
    loaded,
    error,
    pageSize,
    load,
    refreshPage,
    setFilters,
    setPage,
    resetFilters,
    // 计数（badge 唯一出口）
    totalCount,
    unlinkedCount,
    linkedTotal,
    badgeUnlinked,
    refreshCounts,
    // 新到材料缓存（workbench 借用，避免第二读面）
    arrivalCache,
    refreshArrivals,
    // 建议流
    suggestions,
    suggestionsLoaded,
    suggestionsLoading,
    loadSuggestions,
    acceptSuggestion,
    dismissSuggestion,
    // 学习规则
    rules,
    rulesLoaded,
    loadRules,
    deleteRule,
    reclassifyDoc,
    // 案号候选
    caseNumbers,
    loadCaseNumbers,
    // 分组视图读面（收尾卡③b）
    groups,
    groupsLoading,
    groupDocs,
    groupDocsLoading,
    expandedGroups,
    loadGroups,
    loadGroupDocs,
    toggleGroup,
    resetGroupView,
    // 写族
    assign,
    updateDoc,
    removeDoc,
    refreshCaseNumber,
    autoArchiveDoc,
    upload,
    pickFiles,
    verifyPositions,
    batchDownload,
    // 传票按案号读（旧桥唯一渲染层出口）
    subpoenaDocsByCaseNumber,
    // shell 转发
    openLocalPath,
    revealFile,
    // 事件
    attach,
    detach,
  };
});
