/**
 * 案件工作区状态（Pinia · V2/M2，五切片①b）
 *
 * **组件零直调 IPC**：本 store 是案件域唯一取数口；所有数据经 electronAPI（IPC）
 * 从主进程 src/db/caseDomain.ts（M2 契约）取，渲染层不直连数据库、不联网。
 * store 只做「取数 + 状态 + 结果归一」；展示判定与文案在组件层 / caseDisplay.ts。
 *
 * 写操作结果统一归一为 { ok, error?/... }（错误风格收敛，规范第 7 条）；
 * caseDomain 的 DomainError={error}、conflict 系列返回在此翻译，组件不摸原始形状。
 */
import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import type { ArchiveTemplate, BuildArchiveResult, DocumentGroup } from '../db/types';
import type { ChecklistItem } from '../classifier/checklist';
import { useDocumentsStore } from './documents';
// D15-5：通信 tab 的「本院关联录音」窗走 callRecordings store 的唯一 callAudioList 出口
// （静态 import：无循环依赖——callRecordings 只依赖 devices store；动态 import 在
//  vitest 里要现编译模块，会让通信投影的预取多花数百毫秒，属无谓开销）。
import { useCallRecordingsStore } from './callRecordings';
// M2 形状（CaseListRowV2 / CaseWorkspaceDetail / CaseCommsResult / CourtRow /
// PartyLibraryRow / TimelineEventV2 / CaseNumberParts 等）经 src/types.d.ts 的
// declare global 别名取自唯一出处 caseDomain/caseNumber——渲染层不得 import ../db/*（第五红线）。

type Template = ArchiveTemplate;
type DomainError = { error: string };

/** 事件载荷形状（types.d.ts 唯一出处，这里只取形状；两层 Parameters = 回调的 data 参数） */
type CasesChangedData = Parameters<Parameters<typeof window.electronAPI.onCasesChanged>[0]>[0];

/**
 * T15a：attach() 的 UI 副作用回调（store 在 loadList() 发起**之后**同步调用，
 * 与旧「CasesPage 监听先注册、App 监听后注册」的触发顺序一致）。
 * ③b：court-docs-arrived / legal-docs-uploaded 随文书域迁往 stores/documents
 * （文书到达属文书数据）；旧行为里文书事件顺带的案件列表刷新由 App 在
 * documentsStore.attach 回调里编排，不丢。
 */
export interface CasesEventOptions {
  onCasesChanged?: (data?: CasesChangedData) => void;
}

/** caseDomain 写操作归一结果（组件按 ok/error 组织提示，不摸原始返回形状） */
export interface OpResult {
  ok: boolean;
  error?: string;
}

const isErr = (x: unknown): x is DomainError =>
  !!x && typeof x === 'object' && typeof (x as { error?: unknown }).error === 'string';

export const useCasesStore = defineStore('cases', () => {
  // ==================== 列表态（case:listV2） ====================
  const rows = ref<CaseListRowV2[]>([]);
  const total = ref(0);
  const keyword = ref('');
  const statusFilter = ref<'' | 'active' | 'closed'>('');
  const stageFilter = ref('');
  const courtFilterId = ref<number | null>(null);
  const listLoading = ref(false);
  /** ①a→①b 交接⑥：listV2 已并 DomainError——域表未就位（启动迁移前窗口）等
   *  以错误态呈现（可重试），不得白屏。 */
  const listError = ref<string | null>(null);

  /** 法院主数据缓存（列表筛选下拉 / 工作区法院对话框共用） */
  const courts = ref<CourtRow[]>([]);
  /**
   * D14-5/6 法院电话缓存（courtId → 行，后端已按 verified DESC, confidence DESC, created_at DESC 排序）。
   * 工作区头部标签、法院库表格电话列、电话管理弹窗三处共用同一份数据：
   * 三面各自取数会出现「刚标已核实在另一面还是未核实」的不一致。
   * 键缺失 = 未取过（或写后失效），由 loadCourtPhones 填充。
   */
  const courtPhonesByCourt = ref<Record<number, CourtNumberRow[]>>({});

  // ==================== 工作区态（case:workspace + 四标签投影） ====================
  const workspaceVisible = ref(false);
  const currentCaseId = ref<number | null>(null);
  const workspace = ref<CaseWorkspaceDetail | null>(null);
  const workspaceLoading = ref(false);
  const workspaceError = ref<string | null>(null);
  /** 当前选号（程序案号 id）：文书分组 / 卷宗清单卡 / 生成卷宗默认号共用口径；
   *  null=无案号（诉前案件），清单卡显示「—」。 */
  const currentNumberId = ref<number | null>(null);
  const activeTab = ref<'timeline' | 'docs' | 'comms' | 'hearings'>('timeline');

  // ---- 标签页数据 ----
  const timeline = ref<TimelineEventV2[]>([]);
  const timelineKind = ref<'' | 'document' | 'hearing' | 'sms' | 'court_phone' | 'recording' | 'case_created'>('');
  /** 'all'=全部；'pre'=诉前材料（case_number_id=null，后端无此筛选形，store 内补一刀——
   *  时间线全量已在内存，口径唯一出口在本 store，见 loadTimeline 注释） */
  const timelineNumber = ref<'all' | 'pre' | number>('all');
  const timelineLoading = ref(false);
  /** 时间线读取失败文案（isErr 时设置，成功时清空）：成功空集≠读取失败，组件按此分流空态/错误态（①b 评审 P2） */
  const timelineError = ref<string | null>(null);
  const comms = ref<CaseCommsResult | null>(null);
  const commsLoading = ref(false);
  const hearings = ref<Record<string, unknown>[]>([]);
  const hearingsLoading = ref(false);
  const groups = ref<DocumentGroup[]>([]);
  const groupsLoading = ref(false);

  // ---- 归档清单缓存（沿用 V1；学习规则 rules 已随 ③b 迁往 stores/documents——
  //      doc:rules:* 的唯一消费面在文书库页，本 store 不再持第二份） ----
  const checklistCache = ref<Partial<Record<Template, ChecklistItem[]>>>({});

  /**
   * 状态标签角标（D15 计数 bug 根修）：三个数字都取自后端 listV2 的**全库**计数，
   * 与 `rows`（当前筛选后的一页）和 `total`（当前筛选命中数）彻底解耦。
   *
   * 旧实现 `computed(() => rows.value.filter(...))` 的缺陷：rows 是筛选结果，
   * 切到「在办」后 rows 里再无 closed 行 ⇒ 已结角标瞬间变 0、在办角标退化成当前
   * 页在办数（37-31-6 → 31-31-0）。计数是数据库事实，不在渲染层推演。
   */
  const allCount = ref(0);
  const activeCount = ref(0);
  const closedCount = ref(0);
  /** 当前选号对应的规范案号串（文书分组/卷宗按案号键的旧管线仍吃串；无选号=null） */
  const currentNumberStr = computed<string | null>(() => {
    const n = workspace.value?.case_numbers.find((x) => x.id === currentNumberId.value);
    return n ? n.case_number : null;
  });

  /** preload 桥接口的类型别名（types.d.ts 经 Window 合流提供，模块内不另抄） */
  type El = typeof window.electronAPI;
  function api(): El | undefined {
    return typeof window !== 'undefined' ? window.electronAPI : undefined;
  }
  /** 取数口统一断言（测试 mock 缺桥时给出可读错误而非 TypeError） */
  function need<K extends keyof El>(name: K): El[K] {
    const el = api();
    const fn = el?.[name];
    if (typeof fn !== 'function') throw new Error(`electronAPI.${String(name)} 不可用`);
    return fn;
  }

  // ==================== 列表 ====================

  async function loadList(): Promise<void> {
    const caseListV2 = need('caseListV2');
    listLoading.value = true;
    try {
      const res = await caseListV2.call(window.electronAPI, {
        keyword: keyword.value || undefined,
        status: statusFilter.value || undefined,
        stage: stageFilter.value || undefined,
        courtId: courtFilterId.value ?? undefined,
        limit: 300,
      });
      // 交接⑥：DomainError（如域表未就位）→ 错误态 + 可重试，不白屏、不清旧行
      if (!res || !Array.isArray((res as { rows?: unknown }).rows)) {
        listError.value = isErr(res) ? res.error : '案件列表读取失败';
        return;
      }
      listError.value = null;
      const ok = res as CaseListV2Result;
      rows.value = ok.rows;
      total.value = ok.total ?? 0;
      // D15：角标走全库计数（后端单次聚合），不从前端 rows/total 反推。
      // `?? 0` 只兜半迁移/旧桥缺字段的过渡态，不改变正常口径。
      allCount.value = ok.allCount ?? 0;
      activeCount.value = ok.activeCount ?? 0;
      closedCount.value = ok.closedCount ?? 0;
    } finally {
      listLoading.value = false;
    }
  }

  function resetFilters(): void {
    keyword.value = '';
    statusFilter.value = '';
    stageFilter.value = '';
    courtFilterId.value = null;
  }

  // ==================== 选择器全量读（收尾卡 §2-F；原 CallRecordingsPage 直调收编） ====================

  /**
   * 案件号映射：自己取一份无 keyword 的列表，不用 casesStore.rows——
   * 后者带的是「案件页」上次的搜索/状态过滤，会让批量归案的下拉被无关页面掉空。
   * ③b：换源 case:listV2（旧 case:list 随本卡摘除）；DomainError 按失败处理（清空保交互），
   * 展示/匹配口径一律走 caseOptionDisplay（主案号，无号→「诉前」）。
   * ——以上理由注释自 CallRecordingsPage.vue :357-360 逐字搬入（④ 遗留收编，交接文档 :93）。
   * 独立于 rows/loadList（过滤语义不混）。
   */
  const caseSelectRows = ref<CaseListRowV2[]>([]);

  async function loadCaseSelectRows(limit = 300): Promise<void> {
    const caseListV2 = need('caseListV2');
    try {
      const res = await caseListV2.call(window.electronAPI, { limit });
      caseSelectRows.value = 'error' in res ? [] : res.rows;
    } catch {
      caseSelectRows.value = [];
    }
  }

  async function loadCourts(force = false): Promise<void> {
    if (courts.value.length && !force) return;
    const courtList = need('courtList');
    const res = await courtList.call(window.electronAPI, {});
    if (res && Array.isArray(res.rows)) courts.value = res.rows;
  }

  // ==================== 工作区 ====================

  async function openWorkspace(
    caseId: number,
    opts?: { numberId?: number | null; tab?: 'timeline' | 'docs' | 'comms' | 'hearings' },
  ): Promise<void> {
    workspaceVisible.value = true;
    currentCaseId.value = caseId;
    activeTab.value = opts?.tab ?? 'timeline';
    currentNumberId.value = null;
    // 屏 2 注 1：点案号标记进工作区 → 时间线按该案号预筛选；整行进 → 全部
    timelineNumber.value = opts?.numberId ?? 'all';
    // 2026-11-06：打开案件=全新视图，kind 筛选不得跨案泄漏（旧缺陷：A 案选了「文书」，
    // 进 B 案时间轴仍按 document 过滤——筛选条上却无选中态，数据与界面互相打脸）。
    timelineKind.value = '';
    await refreshWorkspace(opts?.numberId);
    // tab 标签上的计数（通信 commsTotal / 开庭 hearings.length）读的就是这两个投影，
    // 而它们原本只在切到对应 tab 时取数（懒加载）⇒ 打开工作区时两个角标恒显示 0。
    // 这里 fire-and-forget 预取：不 await（不拖慢工作区打开），也不影响 activeTab；
    // 取数失败与懒加载同语义（comms=null / hearings=[]，组件按空态+重试呈现）。
    void loadComms();
    void loadHearings();
  }

  /** 重取 workspace 聚合（所有写操作后的统一刷新口；交接③：reassign 不重派生 stage，
   *  界面必须经本函数重取，不得假设 current_stage 已变）。 */
  async function refreshWorkspace(keepNumberId?: number | null): Promise<OpResult> {
    const caseWorkspace = need('caseWorkspace');
    if (currentCaseId.value == null) return { ok: false, error: '未选择案件' };
    workspaceLoading.value = true;
    try {
      const res = await caseWorkspace.call(window.electronAPI, { caseId: currentCaseId.value });
      if (isErr(res)) {
        workspaceError.value = res.error;
        return { ok: false, error: res.error };
      }
      workspaceError.value = null;
      workspace.value = res;
      const want = keepNumberId ?? currentNumberId.value;
      const stillThere =
        want != null && res.case_numbers.some((n) => n.id === want);
      currentNumberId.value = stillThere
        ? want
        : res.case_numbers.find((n) => n.is_primary === 1)?.id ?? res.case_numbers[0]?.id ?? null;
      await Promise.all([loadTimeline(), loadGroups()]);
      return { ok: true };
    } finally {
      workspaceLoading.value = false;
    }
  }

  function closeWorkspace(): void {
    workspaceVisible.value = false;
    currentCaseId.value = null;
    workspace.value = null;
    workspaceError.value = null;
    currentNumberId.value = null;
    timeline.value = [];
    timelineError.value = null;
    // 2026-11-06：kind 筛选随工作区一同复位（openWorkspace 也已复位，双保险：
    // 关了再开同行、或外部直接读 timelineKind 的场合都不留陈旧值）
    timelineKind.value = '';
    comms.value = null;
    hearings.value = [];
    groups.value = [];
  }

  /** 切当前选号（列表案号标记点入 / 工作区标记点击）：文书分组 + 清单卡随号切换 */
  async function selectNumber(numberId: number | null): Promise<void> {
    if (numberId === currentNumberId.value) return;
    currentNumberId.value = numberId;
    await loadGroups();
  }

  // ==================== 标签页投影 ====================

  async function loadTimeline(): Promise<void> {
    const caseTimelineV2 = need('caseTimelineV2');
    if (currentCaseId.value == null) return;
    timelineLoading.value = true;
    try {
      const wantPre = timelineNumber.value === 'pre';
      const numberId =
        typeof timelineNumber.value === 'number' ? timelineNumber.value : undefined;
      const res = await caseTimelineV2.call(window.electronAPI, {
        caseId: currentCaseId.value,
        objectType: timelineKind.value || undefined,
        caseNumberId: numberId,
      });
      if (isErr(res)) {
        timeline.value = [];
        timelineError.value = res.error || '时间线读取失败';
        return;
      }
      timelineError.value = null;
      // 「诉前材料（无案号）」后端筛选形未提供（caseNumberId 仅 number）——
      // 唯一补刀口径放本 store，组件不再二次过滤。
      timeline.value = wantPre ? res.filter((e) => e.case_number_id === null) : res;
    } finally {
      timelineLoading.value = false;
    }
  }

  async function setTimelineKind(
    kind: '' | 'document' | 'hearing' | 'sms' | 'court_phone' | 'recording' | 'case_created',
  ): Promise<void> {
    timelineKind.value = kind;
    await loadTimeline();
  }

  async function setTimelineNumber(n: 'all' | 'pre' | number): Promise<void> {
    timelineNumber.value = n;
    await loadTimeline();
  }

  /**
   * 通信投影。**预取友好**：openWorkspace 起 fire-and-forget 调用（tab 角标要靠它），
   * 因此这里吞掉 IPC 拒绝并落「失败态」（comms=null）——
   *  - 裸抛出去在 fire-and-forget 场景只会变成未处理拒绝（控制台噪声、无人消费）；
   *  - 更糟的是保留上一案件的数据：角标会把 A 案的通信数报在 B 案名下。
   * 失败态与懒加载同一呈现口径（组件出「通信读取失败」+ 重试）。
   *
   * **D15-5 归并**：后端 `getCaseComms` 的 recordings 窗是**当事人绑号专用**
   * （caseDomain 注释「法院窗三表共用不含 call_recordings」），关联引擎经法院号码归案的
   * 录音因此一条都不出通信 tab —— UI 上「关联成功却看不到」。这里在渲染层并一次本案窗：
   * 后端已有 `callAudioList({ caseId })`（case_id 等值，D15-1 列），**不新开通道、不碰 SQL**。
   * 归并规则与不加号窗门控的理由见 mergeLinkedRecordings。
   */
  async function loadComms(): Promise<void> {
    if (currentCaseId.value == null) return;
    // 固定本次请求的案件与号窗前提，避免 await 期间切案造成串数据
    const caseId = currentCaseId.value;
    commsLoading.value = true;
    try {
      const caseComms = need('caseComms');
      const res = await caseComms.call(window.electronAPI, { caseId });
      if (isErr(res)) {
        comms.value = null;
        return;
      }
      const merged = await mergeLinkedRecordings(res, caseId);
      if (currentCaseId.value !== caseId) return; // 已切到别的案件：丢弃本次结果
      comms.value = merged;
    } catch {
      comms.value = null;
    } finally {
      commsLoading.value = false;
    }
  }

  /**
   * D15-5：把「本案关联录音」并入 comms.recordings（纯归并，失败退回原投影）。
   *
   * 归并规则：
   *  - 同 id 已在绑号窗 ⇒ **原行原样保留**（它有 party_name，归属比来源标更有价值）；
   *  - 仅经关联窗进来的行 ⇒ 补 `via_match: true`，让组件出「经法院关联」而非空 tag。
   *
   * **不加号窗门控**：法院号码径归案的录音，其号码按定义不是当事人绑号，几乎总是只出现在
   * 关联窗里；若沿用「绑号窗为空就不补」的取舍，最典型场景（只经法院电话关联、当事人号码
   * 未绑定）恰好一条都看不到 —— 那正是本卡要修的缺陷。关联窗本身由 `case_id = ?` 等值
   * 过滤，天然只含本案录音，不存在把全库塞进通信 tab 的风险。
   */
  async function mergeLinkedRecordings(
    base: CaseCommsResult,
    caseId: number,
  ): Promise<CaseCommsResult> {
    const boundRows = base.recordings ?? [];
    let linked: Array<{ id: number }> = [];
    try {
      const recs = useCallRecordingsStore();
      const r = await recs.listLinkedByCase(caseId);
      if (!r.ok) return base; // 归并是增值能力：失败保持原投影，不把通信 tab 打成错误态
      linked = r.rows;
    } catch {
      return base;
    }
    if (!linked.length) return base;

    // 同一录音可能同时命中绑号窗与关联窗：按 id 去重（前者优先，带 party_name）
    const seen = new Set<number>();
    const out: Record<string, unknown>[] = boundRows.map((r) => {
      seen.add(Number(r.id));
      return r;
    });
    for (const row of linked) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      out.push({ ...(row as unknown as Record<string, unknown>), via_match: true });
    }
    return { ...base, recordings: out };
  }

  /** 开庭投影（失败语义同 loadComms：吞拒绝并落空集，不留上一案件的计数） */
  async function loadHearings(): Promise<void> {
    if (currentCaseId.value == null) return;
    hearingsLoading.value = true;
    try {
      const caseHearings = need('caseHearings');
      const res = await caseHearings.call(window.electronAPI, { caseId: currentCaseId.value });
      hearings.value = isErr(res) ? [] : res;
    } catch {
      hearings.value = [];
    } finally {
      hearingsLoading.value = false;
    }
  }

  /** 文书分组：旧 docGroupsByCase 按案号串键（archive:build 同口径），随当前选号切换 */
  async function loadGroups(): Promise<void> {
    const docGroupsByCase = need('docGroupsByCase');
    const num = currentNumberStr.value;
    if (!num) {
      groups.value = [];
      return;
    }
    groupsLoading.value = true;
    try {
      groups.value = await docGroupsByCase.call(window.electronAPI, num);
    } finally {
      groupsLoading.value = false;
    }
  }

  // ==================== 案件写操作 ====================

  async function createCase(input: {
    title: string;
    cause?: string | null;
    ourRole?: string | null;
    subjectAmount?: number | null;
  }): Promise<{ ok: boolean; caseId?: number; error?: string }> {
    const caseCreate = need('caseCreate');
    // 交接⑤：createCase 建档 current_stage='pre_litigation'（域表就位时，后端口径）
    const res = await caseCreate.call(window.electronAPI, input);
    if (isErr(res)) return { ok: false, error: res.error };
    await loadList();
    return { ok: true, caseId: res.caseId };
  }

  /** 工作区内联编辑（白名单：title + M2 新列；旧 4 列已随 §6.2 收回） */
  async function updateFields(
    patch: Partial<Pick<CaseWorkspaceDetail['case'], 'title' | 'our_role' | 'cause' | 'subject_amount' | 'current_stage' | 'alias'>>,
  ): Promise<OpResult> {
    const caseUpdate = need('caseUpdate');
    if (currentCaseId.value == null) return { ok: false, error: '未选择案件' };
    await caseUpdate.call(window.electronAPI, currentCaseId.value, patch);
    const r = await refreshWorkspace();
    await loadList();
    return r;
  }

  /** D12-4：列表页直接编辑别名（不依赖工作区打开） */
  async function updateAliasDirect(caseId: number, alias: string | null): Promise<OpResult> {
    const caseUpdate = need('caseUpdate');
    await caseUpdate.call(window.electronAPI, caseId, { alias });
    if (currentCaseId.value === caseId) await refreshWorkspace();
    await loadList();
    return { ok: true };
  }

  async function closeWithMethod(method: string | null): Promise<OpResult> {
    const caseClose = need('caseClose');
    if (currentCaseId.value == null) return { ok: false, error: '未选择案件' };
    await caseClose.call(window.electronAPI, currentCaseId.value, method ?? undefined);
    const r = await refreshWorkspace();
    await loadList();
    return r;
  }

  async function reopen(): Promise<OpResult> {
    const caseReopen = need('caseReopen');
    if (currentCaseId.value == null) return { ok: false, error: '未选择案件' };
    await caseReopen.call(window.electronAPI, currentCaseId.value);
    const r = await refreshWorkspace();
    await loadList();
    return r;
  }

  // ==================== 案号操作 ====================

  async function addNumber(
    rawNumber: string,
  ): Promise<{ ok: boolean; courtPending?: boolean; error?: string; conflictCaseId?: number }> {
    const caseNumberAdd = need('caseNumberAdd');
    if (currentCaseId.value == null) return { ok: false, error: '未选择案件' };
    const res = await caseNumberAdd.call(window.electronAPI, { caseId: currentCaseId.value, rawNumber });
    if ('conflictCaseId' in res) {
      return {
        ok: false,
        conflictCaseId: res.conflictCaseId,
        error: `该案号已属其他案件（案件 #${res.conflictCaseId}），可在「案号归属调整」中迁转`,
      };
    }
    if (isErr(res)) return { ok: false, error: res.error };
    await refreshWorkspace(res.numberId);
    await loadList();
    return { ok: true, courtPending: res.courtPending };
  }

  /**
   * 案号四要素**纯解析预览**（屏 3 添加案号对话框；零写无副作用，主进程复用
   * 同一份 caseNumber.ts，界面只做展示、不自行推断归属）。
   */
  async function parseNumberPreview(raw: string): Promise<CaseNumberParts | null> {
    const fn = need('caseNumberParse');
    const res = await fn.call(window.electronAPI, raw);
    return res && typeof res === 'object' ? (res as CaseNumberParts) : null;
  }

  /** 设为主案号：后端可能重派生 current_stage（覆盖清除），必须走 refreshWorkspace */
  async function setPrimary(numberId: number): Promise<OpResult> {
    const caseNumberSetPrimary = need('caseNumberSetPrimary');
    if (currentCaseId.value == null) return { ok: false, error: '未选择案件' };
    const res = await caseNumberSetPrimary.call(window.electronAPI, {
      caseId: currentCaseId.value,
      numberId,
    });
    if (isErr(res)) return { ok: false, error: res.error };
    await refreshWorkspace(numberId);
    await loadList();
    return { ok: true };
  }

  /** 归属调整（迁他案）。交接③：迁出/迁入两侧 current_stage 均不变，
   *  统一 refreshWorkspace 重取，不在前端推演。 */
  async function reassignNumber(
    numberId: number,
    toCaseId: number,
  ): Promise<{ ok: boolean; error?: string; targetOpened?: boolean }> {
    const caseNumberReassign = need('caseNumberReassign');
    const res = await caseNumberReassign.call(window.electronAPI, { numberId, toCaseId });
    if (isErr(res)) return { ok: false, error: res.error };
    // 迁出/迁入两侧缓存串与案号集都已变（stage 不变，交接③）：屏上工作区一律重取
    if (workspaceVisible.value) await refreshWorkspace();
    await loadList();
    return { ok: true };
  }

  // ==================== 当事人（案件侧） ====================

  async function partyAdd(input: {
    side: 'plaintiff' | 'defendant' | 'third_party';
    partyId?: number;
    newParty?: { name: string; kind?: string | null; idKind?: string | null; idNumber?: string | null };
    thirdPartyKind?: string | null;
    agentPartyIds?: number[];
  }): Promise<{ ok: boolean; partyId?: number; conflictPartyId?: number; error?: string }> {
    const casePartyAdd = need('casePartyAdd');
    if (currentCaseId.value == null) return { ok: false, error: '未选择案件' };
    const res = await casePartyAdd.call(window.electronAPI, { caseId: currentCaseId.value, ...input });
    if ('conflictPartyId' in res) {
      return { ok: false, conflictPartyId: res.conflictPartyId, error: res.error };
    }
    if (isErr(res)) return { ok: false, error: res.error };
    await refreshWorkspace();
    return { ok: true, partyId: res.partyId };
  }

  async function partyExit(membershipId: number, exitStatus: 'withdrawn' | 'dismissed'): Promise<OpResult> {
    const casePartyExit = need('casePartyExit');
    const res = await casePartyExit.call(window.electronAPI, { membershipId, exitStatus });
    if (isErr(res)) return { ok: false, error: res.error };
    await refreshWorkspace();
    return { ok: true };
  }

  async function partyAgents(
    membershipId: number,
    agentPartyIds: number[],
    scope: 'general' | 'special',
  ): Promise<OpResult> {
    const casePartyAgents = need('casePartyAgents');
    const res = await casePartyAgents.call(window.electronAPI, { membershipId, agentPartyIds, scope });
    if (isErr(res)) return { ok: false, error: res.error };
    await refreshWorkspace();
    return { ok: true };
  }

  // ==================== 法院移转 ====================

  async function courtSet(courtId: number, proceeding?: string | null): Promise<OpResult> {
    const caseCourtSet = need('caseCourtSet');
    if (currentCaseId.value == null) return { ok: false, error: '未选择案件' };
    const res = await caseCourtSet.call(window.electronAPI, {
      caseId: currentCaseId.value,
      courtId,
      proceeding: proceeding ?? null,
    });
    if (isErr(res)) return { ok: false, error: res.error };
    await refreshWorkspace();
    await loadList();
    return { ok: true };
  }

  // ==================== 主体库 ====================

  async function partyList(opts?: { keyword?: string; limit?: number }): Promise<PartyLibraryRow[]> {
    const fn = need('partyList');
    const res = await fn.call(window.electronAPI, opts ?? {});
    return isErr(res) ? [] : res.rows;
  }

  async function partySave(
    input: Parameters<El['partySave']>[0],
  ): Promise<{ ok: boolean; partyId?: number; conflictPartyId?: number; error?: string }> {
    const fn = need('partySave');
    const res = await fn.call(window.electronAPI, input);
    if ('conflictPartyId' in res) {
      return { ok: false, conflictPartyId: res.conflictPartyId, error: '同号已存在于其他主体' };
    }
    if (isErr(res)) return { ok: false, error: res.error };
    return { ok: true, partyId: res.partyId };
  }

  async function partyVerify(
    partyId: number,
    idKind: string,
    idNumber: string,
  ): Promise<{ ok: boolean; conflictPartyId?: number; error?: string }> {
    const fn = need('partyVerify');
    const res = await fn.call(window.electronAPI, { partyId, idKind, idNumber });
    if ('conflictPartyId' in res && !('error' in res)) {
      return { ok: false, conflictPartyId: res.conflictPartyId };
    }
    if (isErr(res)) return { ok: false, error: res.error };
    return { ok: true };
  }

  async function partyMerge(fromId: number, toId: number): Promise<OpResult> {
    const fn = need('partyMerge');
    const res = await fn.call(window.electronAPI, { fromId, toId });
    if (isErr(res)) return { ok: false, error: res.error };
    if (workspaceVisible.value) await refreshWorkspace();
    return { ok: true };
  }

  async function partyContactAdd(
    partyId: number,
    rawNumber: string,
    label?: string | null,
  ): Promise<{ ok: boolean; contactId?: number; error?: string }> {
    const fn = need('partyContactAdd');
    const res = await fn.call(window.electronAPI, { partyId, rawNumber, label: label ?? null });
    if (isErr(res)) return { ok: false, error: res.error };
    if (workspaceVisible.value) await refreshWorkspace();
    return { ok: true, contactId: res.contactId };
  }

  async function partyContactRevoke(partyId: number, contactId: number): Promise<OpResult> {
    const fn = need('partyContactRevoke');
    const res = await fn.call(window.electronAPI, { partyId, contactId });
    if (isErr(res)) return { ok: false, error: res.error };
    if (workspaceVisible.value) await refreshWorkspace();
    return { ok: true };
  }

  // ==================== 法院库 ====================

  async function courtList(opts?: { keyword?: string }): Promise<CourtRow[]> {
    const fn = need('courtList');
    const res = await fn.call(window.electronAPI, opts ?? {});
    const rows = Array.isArray(res?.rows) ? res.rows : [];
    // 仅无搜索词时写全局缓存：keyword 搜索返回过滤子集，写进缓存会使案件页/工作区
    // 法院下拉（loadCourts 缓存非空即早退）恒只见子集，只有 courtSave 能自愈（①b 评审 P1）
    if (!opts?.keyword) {
      if (workspaceVisible.value) courts.value = rows;
      else if (!courts.value.length) courts.value = rows;
    }
    return rows;
  }

  async function courtSave(
    input: Parameters<El['courtSave']>[0],
  ): Promise<{ ok: boolean; courtId?: number; error?: string }> {
    const fn = need('courtSave');
    const res = await fn.call(window.electronAPI, input);
    if ('conflictName' in res) return { ok: false, error: '该法院名称已被占用' };
    if ('conflictCode' in res) return { ok: false, error: '该法院代字已被占用' };
    if (isErr(res)) return { ok: false, error: res.error };
    courts.value = [];
    await loadCourts(true);
    return { ok: true, courtId: res.courtId };
  }

  async function courtAliasAdd(courtId: number, alias: string): Promise<OpResult> {
    const fn = need('courtAliasAdd');
    const res = await fn.call(window.electronAPI, { courtId, alias });
    if (isErr(res)) return { ok: false, error: res.error };
    courts.value = [];
    return { ok: true };
  }

  // ==================== 法院电话（D14-5/6；唯一取数口） ====================

  /**
   * 列某法院的电话（D14-5/6 工作区与法院库共用），并写入 courtPhonesByCourt 缓存。
   * 排序口径在后端（verified DESC, confidence DESC, created_at DESC），渲染层零重排。
   * 失败回 []：调用方以「空列表」呈现，写操作失败另有信封（下方三动作）。
   */
  async function loadCourtPhones(courtId: number): Promise<CourtNumberRow[]> {
    const fn = need('courtListPhones');
    let rows: CourtNumberRow[] = [];
    try {
      const res = await fn.call(window.electronAPI, courtId);
      if (Array.isArray(res)) rows = res;
    } catch {
      // listCourtPhones 非法 courtId 抛（无信封）；前端按「无电话」呈现，不炸页面
      rows = [];
    }
    courtPhonesByCourt.value = { ...courtPhonesByCourt.value, [courtId]: rows };
    return rows;
  }

  /** 新增电话（手动）；重复号码/格式无效等回 { ok:false, error }（后端信封单一出处） */
  async function courtAddPhone(input: Parameters<El['courtAddPhone']>[0]): Promise<OpResult & { id?: number }> {
    const fn = need('courtAddPhone');
    const res = await fn.call(window.electronAPI, input);
    if (!res || res.success !== true) return { ok: false, error: res?.error || '添加失败' };
    return { ok: true, id: res.id };
  }

  /** 改电话（部门/置信度/核实标记/备注；号码本身不可改） */
  async function courtUpdatePhone(
    phoneId: number,
    updates: Parameters<El['courtUpdatePhone']>[1],
  ): Promise<OpResult> {
    const fn = need('courtUpdatePhone');
    const res = await fn.call(window.electronAPI, phoneId, updates);
    if (!res || res.success !== true) return { ok: false, error: res?.error || '更新失败' };
    return { ok: true };
  }

  async function courtDeletePhone(phoneId: number): Promise<OpResult> {
    const fn = need('courtDeletePhone');
    const res = await fn.call(window.electronAPI, phoneId);
    if (!res || res.success !== true) return { ok: false, error: res?.error || '删除失败' };
    return { ok: true };
  }

  /**
   * 法院电话「标记已核实」单一动作（M3，2026-10-28 用户报修「我在哪里点确认」的刷新链收口）。
   *
   * 为什么核实后必须刷新时间轴（口径出处＝src/db/caseDomain.ts:2801-2811 时间轴法院电话
   * 事件谓词 `source_doc_id IS NOT NULL OR verified = 1`，本卡不在前端重写该谓词，只解释
   * 为什么刷新是核实语义的一部分）：手动添加（无来源文书）的行只有被标「已核实」后才进
   * 时间轴——已核实＝用户确认过的事实，应当上轴（kind=court_phone「发现法院电话：…」）。
   * 旧缺陷：管理弹窗 verify 只重取电话列表，工作区时间轴停在旧数据，核实完事件不上轴、
   * 要切案重进才看得到。所以「时间轴刷新」只在本动作做这一次（唯一编排口），组件不再
   * 借 @changed 补丁式重取。
   *
   * 失败语义（test/components.courtPhoneM3.test.ts 钉住）：
   *  - 写失败 → 原样返回 {ok:false,error}，不重取列表、不刷时间轴（库里没变，无事实可刷）；
   *  - loadCourtPhones 内部吞错回 [] 属既有语义（缓存置空，头部暂显示「暂无电话」）——
   *    核实已落库是成功事实，照常继续刷新并返回 ok:true；
   *  - refreshWorkspace 失败 → 仍返回 ok:true：刷新错误由 workspaceError 自呈现，
   *    不得因为刷新侧出错翻转「核实成功」的结果。
   */
  async function courtVerifyPhone(phoneId: number, courtId: number): Promise<OpResult> {
    const r = await courtUpdatePhone(phoneId, { verified: true });
    if (!r.ok) return r;
    await loadCourtPhones(courtId);
    if (workspaceVisible.value && currentCaseId.value != null) {
      await refreshWorkspace();
    }
    return { ok: true };
  }

  /**
   * 批量填缓存（法院库表格一页 50 行用）：并发取各法院电话，每法院一次 IPC。
   * 已缓存且非 force 的键跳过——翻页/搜索不重复打库；写操作后调用方传 force=true。
   * 单法院失败按空列表记（不整批中断：3710 行法院里个别行缺电话不该拖白整页）。
   */
  async function loadCourtPhonesFor(
    courtIds: number[],
    opts: { force?: boolean } = {},
  ): Promise<void> {
    const fn = need('courtListPhones');
    const todo = Array.from(new Set(courtIds.filter((id) => Number.isInteger(id) && id > 0))).filter(
      (id) => opts.force || courtPhonesByCourt.value[id] === undefined,
    );
    if (!todo.length) return;
    const results = await Promise.all(
      todo.map(async (id) => {
        try {
          const res = await fn.call(window.electronAPI, id);
          return [id, Array.isArray(res) ? res : []] as const;
        } catch {
          return [id, [] as CourtNumberRow[]] as const;
        }
      }),
    );
    const next = { ...courtPhonesByCourt.value };
    for (const [id, rows] of results) next[id] = rows as CourtNumberRow[];
    courtPhonesByCourt.value = next;
  }

  /** 归属调整对话框的「目标案件」搜索（listV2 只读投影，不开工作区） */
  async function searchCasesForReassign(kw: string): Promise<CaseListRowV2[]> {
    const caseListV2 = need('caseListV2');
    const res = await caseListV2.call(window.electronAPI, {
      keyword: kw || undefined,
      status: undefined,
      limit: 30,
    });
    if (!res || !Array.isArray((res as { rows?: unknown }).rows)) return [];
    return (res as { rows: CaseListRowV2[] }).rows.filter((r) => r.id !== currentCaseId.value);
  }

  // ==================== 选案薄转发（⑩a CasePickerField 唯一取数口） ====================

  /**
   * 案号远程搜索（caseListV2 薄转发，limit 默认 30 与复核弹窗旧内联块同口径）。
   * DomainError/异常 → 空集：搜索失败 ≠ 建案失败（③b D-5 口径，由调用方组件呈现）。
   * 与 searchCasesForReassign 的区别：不过滤 currentCaseId（归案目标不受工作区语境约束）。
   */
  async function searchCaseOptions(keyword: string, limit = 30): Promise<CaseListRowV2[]> {
    const caseListV2 = need('caseListV2');
    const res = await caseListV2.call(window.electronAPI, {
      keyword: keyword.trim() || undefined,
      limit,
    });
    return isErr(res) ? [] : res.rows;
  }

  /** 按案号就地建案（caseEnsureByNumber 薄转发；旧桥回 CaseRow 形状，不合成 V2 行） */
  async function ensureCaseByNumber(
    rawNumber: string,
  ): Promise<{ ok: boolean; id?: number; caseNumber?: string; error?: string }> {
    const fn = need('caseEnsureByNumber');
    const res = await fn.call(window.electronAPI, rawNumber);
    if (isErr(res)) return { ok: false, error: res.error };
    return { ok: true, id: res.id, caseNumber: res.case_number };
  }

  // ==================== 文书 / 卷宗（学习规则归 ③b documents store） ====================

  /**
   * 人工改判归档项：doc:reclassify 的**唯一出口在 stores/documents**（③b 单一读面），
   * 此处委托给它（写完会刷规则列表），本 store 只顺带刷新案件工作区的文书分组。
   * 惰性取 store（函数体内调用）——避免 cases/documents 两 store 在 setup 期互相实例化。
   */
  async function reclassify(docId: number, itemCode: string): Promise<void> {
    const doc = useDocumentsStore();
    await Promise.all([doc.reclassifyDoc(docId, itemCode), loadGroups()]);
  }

  async function loadChecklist(template: Template): Promise<ChecklistItem[]> {
    const cached = checklistCache.value[template];
    if (cached) return cached;
    const archiveChecklist = need('archiveChecklist');
    const list = (await archiveChecklist.call(window.electronAPI, template)) as ChecklistItem[];
    checklistCache.value[template] = list;
    return list;
  }

  /** 卷宗按案号生成（archive:build 原生案号键；号由工作区选号对话框决定） */
  async function buildArchive(caseNumber: string, template: Template): Promise<BuildArchiveResult> {
    const archiveBuild = need('archiveBuild');
    return archiveBuild.call(window.electronAPI, { caseNumber, template }) as Promise<BuildArchiveResult>;
  }

  /** archive:build 进度订阅的薄转发（①b：ArchiveDialog 改 props 驱动后不再直调 electronAPI） */
  type ArchiveProgressData = Parameters<Parameters<El['onArchiveProgress']>[0]>[0];
  function subscribeArchiveProgress(cb: (d: ArchiveProgressData) => void): () => void {
    const fn = need('onArchiveProgress');
    return fn.call(window.electronAPI, cb);
  }

  /** 手动触发一次全量哈希+分类回填 */
  async function classifyAll(): Promise<{ hashed: number; classified: number }> {
    const fn = need('docClassifyAll');
    const res = await fn.call(window.electronAPI);
    await loadGroups();
    return res;
  }

  // ==================== 本机 shell（组件不直调 electronAPI 的薄转发） ====================

  async function openLocalFile(p: string): Promise<void> {
    const fn = need('openFilePathInFolder');
    await fn.call(window.electronAPI, p);
  }

  async function openLocalFolder(dirPath: string): Promise<{ success: boolean; error?: string }> {
    const fn = need('openFolderPath');
    return fn.call(window.electronAPI, dirPath);
  }

  async function openDownloadDir(): Promise<void> {
    const fn = need('openCourtDownloadDir');
    await fn.call(window.electronAPI);
  }

  // ==================== 事件订阅（T15a 不变量） ====================

  /**
   * T15a：cases-changed 的**唯一 IPC 注册点**（原 CasesPage 循环注册 + App 双头两处监听收口于此）。
   * 属主判定：案件列表（store.rows）是本域数据，消费刷新归 store；App 的 UI 副作用走 opts 回调。
   * 每频道恰好一个监听器；attach 幂等（先卸再装）；detach() 全量反订阅。
   * 模块顶层不注册任何监听器：只能由组件 onMounted 显式调用。
   * ①b：loadList 内部换 caseListV2 源——注册点、顺序与回调契约一字未动。
   * ③b：court-docs-arrived / legal-docs-uploaded 的注册点随文书域迁往 stores/documents
   * （attach 内各自恰好一个监听器，T15a 不变量在新属主处保持）；旧「文书事件也顺带刷
   * 案件列表」行为由 App 根的 documentsStore.attach 回调里顺带 casesStore.loadList 承接，不丢。
   */
  const eventUnsubscribers: (() => void)[] = [];

  function attach(opts?: CasesEventOptions): void {
    detach();
    const api = typeof window !== 'undefined' ? window.electronAPI : undefined;
    if (!api) return;
    const reg = (off: (() => void) | undefined | void) => {
      if (typeof off === 'function') eventUnsubscribers.push(off);
    };
    if (typeof api.onCasesChanged === 'function') {
      reg(api.onCasesChanged((data) => {
        void loadList();
        opts?.onCasesChanged?.(data);
      }));
    }
  }

  /** 配对 attach()：全量反订阅。 */
  function detach(): void {
    for (const off of eventUnsubscribers.splice(0)) {
      try {
        off();
      } catch {
        /* detach 时的反订阅异常可忽略 */
      }
    }
  }

  return {
    // 列表
    rows, total, keyword, statusFilter, stageFilter, courtFilterId,
    listLoading, listError, courts, allCount, activeCount, closedCount,
    loadList, resetFilters, loadCourts,
    // 选择器全量读（收尾卡 §2-F；录音页批量归案下拉专用，独立于 rows 过滤集）
    caseSelectRows, loadCaseSelectRows,
    // 工作区
    workspaceVisible, currentCaseId, workspace, workspaceLoading, workspaceError,
    currentNumberId, currentNumberStr, activeTab,
    openWorkspace, refreshWorkspace, closeWorkspace, selectNumber,
    // 标签页
    timeline, timelineKind, timelineNumber, timelineLoading, timelineError,
    comms, commsLoading, hearings, hearingsLoading, groups, groupsLoading,
    loadTimeline, setTimelineKind, setTimelineNumber, loadComms, loadHearings, loadGroups,
    // 案件写
    createCase, updateFields, updateAliasDirect, closeWithMethod, reopen,
    // 案号
    addNumber, setPrimary, reassignNumber, searchCasesForReassign, parseNumberPreview,
    // 选案薄转发（⑩a）
    searchCaseOptions, ensureCaseByNumber,
    // 当事人
    partyAdd, partyExit, partyAgents,
    // 法院
    courtSet,
    // 主体库
    partyList, partySave, partyVerify, partyMerge, partyContactAdd, partyContactRevoke,
    // 法院库
    courtList, courtSave, courtAliasAdd,
    // 法院电话（D14-5/6；组件零直调 IPC；三处展示面共用 courtPhonesByCourt 缓存）
    courtPhonesByCourt, loadCourtPhones, loadCourtPhonesFor,
    courtAddPhone, courtUpdatePhone, courtDeletePhone, courtVerifyPhone,
    // 文书 / 卷宗（学习规则 ③b 起归 documents store，本 store 不再暴露 rules/loadRules/deleteRule）
    reclassify, loadChecklist, buildArchive, subscribeArchiveProgress, classifyAll,
    // shell 薄转发
    openLocalFile, openLocalFolder, openDownloadDir,
    // 事件
    attach, detach,
  };
});
