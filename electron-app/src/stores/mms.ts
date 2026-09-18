/**
 * 彩信页状态（Pinia · 切片④b）
 *
 * 读面：mms:query（分页 20，排序唯一 time DESC, id DESC）+ mms:attachments
 * （信封 CommQueryResult<MmsAttachmentRow> | {error}，**判别必须用 'error' in res**，
 * ④a 契约注记：rows 可为空数组，不能用真值判错）。组件零直调 IPC。
 *
 * workbench store 的 mmsArrivals/getMms 旧面不动（任务书硬约束）。
 * 事件（T15a）：mms-arrived / sync-completed → 刷新；App 的「彩信到达」事件流
 * UI 副作用经 attach opts 回调承接。
 */
import { defineStore } from 'pinia';
import { ref } from 'vue';

export const MMS_PAGE_SIZE = 20;

type MmsArrivedData = Parameters<Parameters<typeof window.electronAPI.onMmsArrived>[0]>[0];

export interface MmsEventOptions {
  onMmsArrived?: (data: MmsArrivedData) => void;
}

export const useMmsStore = defineStore('mms', () => {
  const el = () => (typeof window !== 'undefined' && window.electronAPI ? window.electronAPI : null);

  const rows = ref<CommMmsRow[]>([]);
  const total = ref(0);
  const page = ref(1);
  const loading = ref(false);
  const error = ref<string | null>(null);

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
      const res = await api.mmsQuery({ limit: MMS_PAGE_SIZE, offset: (Math.max(1, page.value) - 1) * MMS_PAGE_SIZE });
      if (seq !== reqSeq) return;
      if ('error' in res) {
        error.value = res.error;
      } else {
        error.value = null;
        rows.value = res.rows;
        total.value = res.total;
      }
    } catch (err) {
      if (seq !== reqSeq) return;
      error.value = String((err as Error)?.message ?? err);
    } finally {
      if (seq === reqSeq) loading.value = false;
    }
  }

  let inflight: Promise<void> | null = null;
  function refresh(): Promise<void> {
    if (inflight) return inflight;
    inflight = load().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  /**
   * T-3（④b 收口）：翻页**直调 load()**，绕开 refresh 的 in-flight 去重（与 calls 同口径）——
   * 否则 in-flight 期间的 setPage 命中旧请求（不同 offset）返旧页数据；乱序由 reqSeq 丢弃旧响应。
   */
  function setPage(p: number): void {
    page.value = Math.max(1, p);
    void load();
  }

  /** 附件读取（dialog 打开时按需拉；错误显式回传，不静默吞） */
  async function loadAttachments(
    mmsId: number,
  ): Promise<{ ok: true; rows: MmsAttachmentRow[] } | { ok: false; error: string }> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = await api.mmsAttachments({ mmsId });
      if ('error' in res) return { ok: false, error: res.error };
      return { ok: true, rows: res.rows };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  // ==================== 事件订阅（T15a） ====================

  const eventUnsubscribers: (() => void)[] = [];

  function attach(opts?: MmsEventOptions): void {
    detach();
    const api = el();
    if (!api) return;
    const reg = (off: (() => void) | undefined | void) => {
      if (typeof off === 'function') eventUnsubscribers.push(off);
    };
    if (typeof api.onMmsArrived === 'function') {
      reg(
        api.onMmsArrived((data) => {
          void refresh();
          opts?.onMmsArrived?.(data);
        }),
      );
    }
    if (typeof api.onSyncCompleted === 'function') {
      reg(api.onSyncCompleted(() => void refresh()));
    }
  }

  function detach(): void {
    for (const off of eventUnsubscribers.splice(0)) {
      try {
        off();
      } catch {
        /* 反订阅异常可忽略（与 documents store 同口径） */
      }
    }
  }

  return {
    rows,
    total,
    page,
    loading,
    error,
    pageSize: MMS_PAGE_SIZE,
    load,
    refresh,
    setPage,
    loadAttachments,
    attach,
    detach,
  };
});

export type { MmsArrivedData };
