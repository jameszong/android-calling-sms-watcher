/**
 * 开庭日程单一读写面（切片②b，M4 工作台配套）
 *
 * **本卡之后，全仓 court_hearings 全局面的 IPC（查询 / 增删改 / PDF 提取开庭要素）只允许
 * 出现在本文件**。旧通道（getCourtHearings 等，types.d.ts 已标 @deprecated）只在这里薄转发；
 * 日历页与工作台读卡都消费本 store 的同一行集（「即将开庭」是 rows 的派生，不再单独查
 * getUpcomingHearings——两查询两个时刻，历史上就出现过徽标与列表对不上）。
 *
 * 留痕：case 域的 `caseHearings`（case:hearings 时间线投影，①b 契约）不属全局面，
 * 仍由 stores/cases.ts 承载；本 store 只管 court_hearings 表的日历读写。
 *
 * 行形状取自通道唯一出处（CourtHearing 是 types.d.ts 模块局部接口，不进全局别名）：
 * HearingRow / HearingInput 都是 `typeof window.electronAPI.xxx` 的派生别名，不手抄字段。
 */
import { defineStore } from 'pinia';
import { ref } from 'vue';
import { cstDateTimeString, upcomingHearings } from '../components/workbenchDisplay';

type HearingRow = Awaited<ReturnType<typeof window.electronAPI.getCourtHearings>>[number];
type HearingInput = Parameters<typeof window.electronAPI.addCourtHearing>[0];
type ExtractResult = Awaited<ReturnType<typeof window.electronAPI.extractHearingFromPdf>>;

/** 与 stores/cases.ts 同一结果归一形状（组件按 ok/error 组织提示） */
export interface HearingOpResult {
  ok: boolean;
  error?: string;
  id?: number;
}

/** 一次拉全量的上限（旧日历页同款 200；本机工具量级下即「全量」） */
const HEARING_FETCH_LIMIT = 200;

export const useHearingsStore = defineStore('hearings', () => {
  /** hearing_time 升序全量行（服务端 ORDER BY hearing_time ASC） */
  const rows = ref<HearingRow[]>([]);
  const loading = ref(false);
  const lastError = ref<string | null>(null);
  /** 首次成功加载前为 false：组件据此分流「加载中」与「确实没有开庭」 */
  const loaded = ref(false);

  function api(): typeof window.electronAPI | null {
    return typeof window !== 'undefined' && window.electronAPI ? window.electronAPI : null;
  }

  /** 重读日历全量（工作台可见时 / 任何写操作后调用；无轮询） */
  async function refresh(): Promise<void> {
    const el = api();
    if (!el) {
      lastError.value = '渲染层未注入 electronAPI';
      return;
    }
    loading.value = true;
    try {
      const list = await el.getCourtHearings(HEARING_FETCH_LIMIT, 0);
      rows.value = Array.isArray(list) ? list : [];
      lastError.value = null;
    } catch (err) {
      lastError.value = String((err as Error)?.message ?? err);
    } finally {
      loading.value = false;
      loaded.value = true;
    }
  }

  /**
   * 即将开庭（含现在这一刻起）：由同一行集派生，nowMs 用外部时钟（NTP）字符串口径。
   * 语义与已废弃的 getUpcomingHearings 通道一致（升序 >= now，截前 limit）。
   */
  function upcoming(limit = 6, nowMs: number = Date.now()): HearingRow[] {
    return upcomingHearings(rows.value, limit, cstDateTimeString(nowMs));
  }

  // ==================== 写操作（薄转发 + 成功后自动重读，组件拿 {ok,error}） ====================

  async function addHearing(data: HearingInput): Promise<HearingOpResult> {
    const el = api();
    if (!el) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const id = await el.addCourtHearing(data);
      await refresh();
      return { ok: true, id };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  async function updateHearing(id: number, data: HearingInput): Promise<HearingOpResult> {
    const el = api();
    if (!el) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = await el.updateCourtHearing(id, data);
      if (!res?.success) return { ok: false, error: '更新失败' };
      await refresh();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  async function deleteHearing(id: number): Promise<HearingOpResult> {
    const el = api();
    if (!el) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = await el.deleteCourtHearing(id);
      if (!res?.success) return { ok: false, error: '删除失败' };
      await refresh();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /**
   * PDF → 开庭四要素提取（AI 通道；凭证全部来自主进程 settings）。
   * 放进来只为满足「hearing 相关 IPC 单一出处」——data 为通道声明的 CourtHearingInput
   * 派生形状，调用方直接摊进表单。
   */
  async function extractHearingFromPdf(
    filePath: string,
  ): Promise<{ ok: boolean; error?: string; data?: NonNullable<ExtractResult['data']> }> {
    const el = api();
    if (!el) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = await el.extractHearingFromPdf(filePath);
      if (res?.success === false) return { ok: false, error: res.error || '提取失败' };
      return { ok: true, data: res.data };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  return { rows, loading, loaded, lastError, refresh, upcoming, addHearing, updateHearing, deleteHearing, extractHearingFromPdf };
});
