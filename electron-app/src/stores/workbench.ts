/**
 * 工作台（M4 待办中心）状态（Pinia · 切片②b）
 *
 * **组件零直调 IPC**：工作台所有取数走本 store；本 store 只做「取数 + 状态 + 结果归一」，
 * 口径/文案/跳转目的地全部在 src/components/workbenchDisplay.ts（唯一出口）。
 *
 * 取数纪律（②a 遗留 P2 落地）：`todo:list` 每次调用内部带 persistRuleSuggestions 写副作用
 * （幂等）——**本 store 不挂任何轮询定时器**，只在页面可见、时间窗切换、写操作成功后拉取。
 *
 * 跨域投影只读不订阅：录音统计借 stores/callRecordings（stats/storage refs），
 * 设备在线借 stores/devices（App 根持有 attach/init 引用计数），开庭借 stores/hearings，
 * 文书借 stores/documents（③b 换源：总数/未识别=documents:count 声明通道，
 * 新到材料行缓存=documents.arrivalCache——与侧栏 badge 同一出处，不留第二读面）。
 * 本 store 自身不 attach 任何事件监听（attach 独立性可测：不注册监听、不等别的 store attach）。
 */
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { useCallRecordingsStore } from './callRecordings';
import { useDevicesStore } from './devices';
import { useDocumentsStore } from './documents';
import { useEc20Store } from './ec20';
import { useHearingsStore } from './hearings';
import { ec20CollectTotalCount, ec20OnlineCount } from '../rendererUtil/ec20Display';
import {
  ARRIVAL_WINDOW_MS,
  docArrivals,
  mergeArrivals,
  mmsArrivals,
  recordingArrivals,
  recordingStatsView,
  stageBuckets,
  windowDays,
  type NewArrivalItem,
  type StageBucket,
  type WindowKey,
} from '../components/workbenchDisplay';

type DomainError = { error: string };

export interface OpResult {
  ok: boolean;
  error?: string;
}

const isErr = (x: unknown): x is DomainError =>
  !!x && typeof x === 'object' && typeof (x as { error?: unknown }).error === 'string';

/** 新到材料源行的最小结构约束（形状出处见 workbenchDisplay，store 不手抄字段） */
type RecRow = Awaited<ReturnType<typeof window.electronAPI.callAudioList>>['rows'][number];
type MmsRow = Awaited<ReturnType<typeof window.electronAPI.getMms>>[number];

const ARRIVAL_FETCH_LIMIT = 50;

export const useWorkbenchStore = defineStore('workbench', () => {
  const el = () => (typeof window !== 'undefined' && window.electronAPI ? window.electronAPI : null);

  // ==================== 时间窗 ====================
  /** 注意命名：不得在 setup 作用域遮蔽全局 window（el() 依赖它）。对模板仍以 window 键暴露。 */
  const timeWindow = ref<WindowKey>('week');

  // ==================== 待办流（todo:list 双数组） ====================
  const todos = ref<TodoRow[]>([]);
  const suggestions = ref<SuggestionRow[]>([]);
  const todoLoading = ref(false);
  const todoError = ref<string | null>(null);
  const todoLoaded = ref(false);

  /** 规则待办数（仅 source='derived' 行——手动行不是「规则」，②b 收口修复 Tom P2-5） */
  const ruleTodoCount = computed(() => todos.value.filter((t) => t.source === 'derived').length);
  const suggestionCount = computed(() => suggestions.value.length);

  async function loadTodos(): Promise<void> {
    const api = el();
    if (!api) {
      todoError.value = '渲染层未注入 electronAPI';
      return;
    }
    todoLoading.value = true;
    try {
      const res = await api.todoList({ windowDays: windowDays(timeWindow.value) });
      if (isErr(res)) {
        todoError.value = res.error;
      } else {
        todos.value = res.todos;
        suggestions.value = res.suggestions;
        todoError.value = null;
      }
    } catch (err) {
      todoError.value = String((err as Error)?.message ?? err);
    } finally {
      todoLoading.value = false;
      todoLoaded.value = true;
    }
  }

  /** 切换时间窗：只影响 todo:list 的窗口参数（其余源各有自己的窗口口径） */
  async function setWindow(w: WindowKey): Promise<void> {
    if (timeWindow.value === w) return;
    timeWindow.value = w;
    await loadTodos();
  }

  // ==================== 统计条各源 ====================

  /** 在办案件行（阶段分组投影用；total 用服务端总数，分组基于前 300 行） */
  const activeCaseRows = ref<CaseListRowV2[]>([]);
  const activeCaseTotal = ref(0);
  const stageBucketsView = computed<StageBucket[]>(() => stageBuckets(activeCaseRows.value));

  async function loadActiveCases(): Promise<void> {
    const api = el();
    if (!api) return;
    try {
      const res = await api.caseListV2({ status: 'active', limit: 300 });
      if (isErr(res)) return;
      activeCaseRows.value = res.rows;
      activeCaseTotal.value = res.total;
    } catch {
      /* 统计卡保留旧值，错误不弹（组件按 loaded 分流空态） */
    }
  }

  /**
   * 文书统计换源（③b）：总数/未识别借 documents store（documents:count 声明通道，
   * 与侧栏 badge 同一出处——②b P2「结构取用 getCourtDocumentsCount」与
   * 「缓存行数当未识别数」两个偏差一并收口）；新到材料行缓存也借 documents.arrivalCache
   * （documents:query 唯一读出口），本 store 不再持第二读面。
   */
  const docStore = useDocumentsStore();
  const docsCache = computed(() => docStore.arrivalCache);
  const docsTotal = computed(() => docStore.totalCount);
  /** 未识别＝badge 同数（documents:count {unlinked:true}；旧为缓存行 !case_number 计数，口径已统一） */
  const docsUnidentified = computed(() => docStore.unlinkedCount);

  /** 录音统计/存储：借 callRecordings store（不 require attach，loadStats 是纯查询） */
  const recStore = useCallRecordingsStore();
  const recordingStats = computed(() => recordingStatsView(recStore.stats, recStore.storage));

  async function ensureRecordingStats(): Promise<void> {
    if (recStore.stats === null) await recStore.loadStats();
  }

  /** 设备在线数：借 devices store 行集（App 根持有其 attach/init）；
   *  2026-11-25 起并入 EC20（活动模块且活跃态才计，停用/非活动行不冒充在线） */
  const deviceStore = useDevicesStore();
  const ec20Store = useEc20Store();
  const ec20Online = computed(() => ec20OnlineCount(ec20Store.devices, ec20Store.status));
  const ec20DeviceCount = computed(() => ec20Store.devices.length);
  const onlineDeviceCount = computed(
    () => deviceStore.devices.filter((d) => d.online).length + ec20Online.value,
  );
  /** 「共 N 台」总数：ADB + EC20（两域命名空间不交，不双计） */
  const collectDeviceTotal = computed(() =>
    ec20CollectTotalCount(deviceStore.devices.length, ec20DeviceCount.value),
  );
  const deviceRows = computed(() => deviceStore.devices);
  const pendingTransportCount = computed(() => deviceStore.pending.length);
  /** 采集监控是否已挂上（设备列表非空即认为 App 已 init；仅用于「未接管」提示） */
  const devicesLoading = computed(() => deviceStore.loading);

  /** 开庭：单读面 store 转发（工作台卡片不直查通道） */
  const hearingStore = useHearingsStore();
  const hearingRows = computed(() => hearingStore.rows);
  const hearingsLoaded = computed(() => hearingStore.loaded);

  // ==================== 新到材料（近 24h） ====================

  /** 快照式取数：cutoff 固定在 loadArrivals 时刻，避免时钟每秒抖动重排 */
  const arrivalAtMs = ref(0);
  const recArrivalRows = ref<RecRow[]>([]);
  const mmsArrivalRows = ref<MmsRow[]>([]);
  const arrivalsLoading = ref(false);

  const arrivals = computed<NewArrivalItem[]>(() => {
    const at = arrivalAtMs.value;
    if (!at) return [];
    return mergeArrivals(
      [
        docArrivals(docsCache.value, at),
        recordingArrivals(recArrivalRows.value),
        mmsArrivals(mmsArrivalRows.value, at),
      ],
      12,
    );
  });

  async function loadArrivals(nowMs: number): Promise<void> {
    const api = el();
    if (!api) return;
    arrivalsLoading.value = true;
    try {
      arrivalAtMs.value = nowMs;
      const fromMs = nowMs - ARRIVAL_WINDOW_MS;
      const [recRes, mms] = await Promise.all([
        api.callAudioList({ fromMs, limit: ARRIVAL_FETCH_LIMIT, order: 'desc' }),
        api.getMms(ARRIVAL_FETCH_LIMIT),
      ]);
      recArrivalRows.value = recRes?.ok ? recRes.rows : [];
      mmsArrivalRows.value = Array.isArray(mms) ? mms : [];
    } catch {
      recArrivalRows.value = [];
      mmsArrivalRows.value = [];
    } finally {
      arrivalsLoading.value = false;
    }
  }

  // ==================== 页面级刷新（无轮询；页面可见 / 交互后调用） ====================

  let refreshing = false;
  async function refreshAll(nowMs: number): Promise<void> {
    if (refreshing) return; // 可见性抖动去重
    refreshing = true;
    try {
      await Promise.all([
        loadTodos(),
        loadActiveCases(),
        // 文书缓存+计数（documents store 唯一读面；③b 换源）
        docStore.refreshArrivals(),
        ensureRecordingStats(),
        hearingStore.refresh(),
        loadArrivals(nowMs),
      ]);
    } finally {
      refreshing = false;
    }
  }

  /** 案件工作区「本案下一步」用：只保证 todo 流就位（文书/录音统计与它无关） */
  let todosInflight: Promise<void> | null = null;
  async function ensureTodos(): Promise<void> {
    if (!todoLoaded.value) {
      if (!todosInflight) {
        todosInflight = loadTodos().finally(() => {
          todosInflight = null;
        });
      }
      await todosInflight;
    }
  }

  /** 待办挂案搜索（新建/改判对话框用；只读投影，不碰 cases store 的页面筛选态） */
  async function searchCases(q: string): Promise<CaseListRowV2[]> {
    const api = el();
    if (!api) return [];
    try {
      const res = await api.caseListV2({ keyword: q.trim() || undefined, limit: 20 });
      return isErr(res) ? [] : res.rows;
    } catch {
      return [];
    }
  }

  // ==================== 写操作（薄转发 + 成功后重拉 todo 流） ====================

  async function addManual(input: {
    title: string;
    caseId?: number | null;
    dueAt?: string | null;
    note?: string | null;
  }): Promise<OpResult> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    const res = await api.todoManualAdd(input).catch((err) => ({ error: String((err as Error)?.message ?? err) }));
    if (isErr(res)) return { ok: false, error: res.error };
    await loadTodos();
    return { ok: true };
  }

  async function updateManual(input: {
    todoKey: string;
    patch: { title?: string; caseId?: number | null; dueAt?: string | null; note?: string | null };
  }): Promise<OpResult> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    const res = await api.todoManualUpdate(input).catch((err) => ({ error: String((err as Error)?.message ?? err) }));
    if (isErr(res)) return { ok: false, error: res.error };
    await loadTodos();
    return { ok: true };
  }

  async function deleteManual(todoKey: string): Promise<OpResult> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    const res = await api
      .todoManualDelete({ todoKey })
      .catch((err) => ({ error: String((err as Error)?.message ?? err) }));
    if (isErr(res)) return { ok: false, error: res.error };
    await loadTodos();
    return { ok: true };
  }

  /** done 仅手动行、deferred 默认 7 天——校验在 ②a 服务端，错误原样上浮 */
  async function setTodoStatus(
    todoKey: string,
    status: 'open' | 'done' | 'dismissed' | 'deferred',
    days?: number,
  ): Promise<OpResult> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    const res = await api
      .todoSetStatus(days === undefined ? { todoKey, status } : { todoKey, status, days })
      .catch((err) => ({ error: String((err as Error)?.message ?? err) }));
    if (isErr(res)) return { ok: false, error: res.error };
    await loadTodos();
    return { ok: true };
  }

  async function acceptSuggestion(
    suggestionId: number,
    overrides?: { caseId?: number | null; courtId?: number | null },
  ): Promise<OpResult & { effectCaseId?: number | null }> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    const row = suggestions.value.find((s) => s.id === suggestionId) ?? null;
    const res = await api
      .linkAccept({ suggestionId, overrides })
      .catch((err) => ({ error: String((err as Error)?.message ?? err) }));
    if (isErr(res)) return { ok: false, error: res.error };
    await Promise.all([
      loadTodos(),
      // ③b 同源要求：归案改变「未识别」计数 → documents:count 同步重取（badge 与工作bench 卡不分叉）
      row?.subjectKind === 'court_document' ? docStore.refreshCounts() : Promise.resolve(),
    ]);
    return { ok: true, effectCaseId: res.effectCaseId };
  }

  /**
   * 批量采纳（同 suggested_case_id 组的「全部采纳」）：逐条 linkAccept 后**只重拉一次** todo 流，
   * 避免 N 次 list（每次带 persist 写副作用）。单条失败不中断，错误聚合上浮。
   */
  async function acceptSuggestionList(suggestionIds: number[]): Promise<OpResult & { failed?: number }> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    let failed = 0;
    const errors: string[] = [];
    for (const id of suggestionIds) {
      const res = await api
        .linkAccept({ suggestionId: id })
        .catch((err) => ({ error: String((err as Error)?.message ?? err) }));
      if (isErr(res)) {
        failed += 1;
        errors.push(res.error);
      }
    }
    // ③b 同源要求同 acceptSuggestion：本批含文书归案则重取 documents:count
    const touchedDocs = suggestions.value.some(
      (s) => suggestionIds.includes(s.id) && s.subjectKind === 'court_document',
    );
    await Promise.all([loadTodos(), touchedDocs ? docStore.refreshCounts() : Promise.resolve()]);
    if (failed > 0) {
      return { ok: failed < suggestionIds.length, error: errors[0] || `${failed} 条采纳失败` };
    }
    return { ok: true };
  }

  async function dismissSuggestion(suggestionId: number): Promise<OpResult> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    const res = await api
      .linkDismiss({ suggestionId })
      .catch((err) => ({ error: String((err as Error)?.message ?? err) }));
    if (isErr(res)) return { ok: false, error: res.error };
    await loadTodos();
    return { ok: true };
  }

  return {
    // 时间窗（模板内以 store.window 读；setup 用 timeWindow 避免遮蔽全局 window）
    window: timeWindow,
    setWindow,
    // todo 流
    todos,
    suggestions,
    todoLoading,
    todoError,
    todoLoaded,
    ruleTodoCount,
    suggestionCount,
    loadTodos,
    ensureTodos,
    // 统计源
    activeCaseRows,
    activeCaseTotal,
    stageBucketsView,
    docsTotal,
    docsCache,
    docsUnidentified,
    recordingStats,
    deviceRows,
    devicesLoading,
    onlineDeviceCount,
    ec20Online,
    ec20DeviceCount,
    collectDeviceTotal,
    pendingTransportCount,
    hearingRows,
    hearingsLoaded,
    // 新到材料
    arrivals,
    arrivalAtMs,
    arrivalsLoading,
    loadArrivals,
    // 页面刷新
    refreshAll,
    searchCases,
    // 写操作
    addManual,
    updateManual,
    deleteManual,
    setTodoStatus,
    acceptSuggestion,
    acceptSuggestionList,
    dismissSuggestion,
  };
});
