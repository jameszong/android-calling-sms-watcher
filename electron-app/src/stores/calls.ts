/**
 * 通话记录页状态（Pinia · 切片④b）
 *
 * 通话数据的渲染层唯一读面：call:query（④a T13 契约，排序 time DESC, id DESC，
 * 信封 {rows,total}）。组件零直调 IPC（第五红线）。
 *
 * 事件（T15a 纪律）：
 *  - call-state-changed：state===0（通话结束）→ 刷新列表（新通话落库的时点）；
 *  - sync-completed：历史同步完成 → 刷新。
 * attach 幂等（先卸再装）、detach 全量反订阅、模块顶层零注册；App 的「通话状态」
 * 事件流 UI 副作用（addEvent）经 attach opts 回调承接。
 */
import { defineStore } from 'pinia';
import { ref } from 'vue';

/** 分页尺寸（④b 定页=20；App 旧 PAGE_SIZE 同值） */
export const CALL_PAGE_SIZE = 20;

type DomainError = { error: string };
const isErr = (x: unknown): x is DomainError =>
  !!x && typeof x === 'object' && typeof (x as { error?: unknown }).error === 'string';

type CallStateChangedData = Parameters<Parameters<typeof window.electronAPI.onCallStateChanged>[0]>[0];
type SyncCompletedData = Parameters<Parameters<typeof window.electronAPI.onSyncCompleted>[0]>[0];

export interface CallsEventOptions {
  /** App 事件流 UI（原 onCallStateChanged 回调里的 addEvent） */
  onCallStateChanged?: (data: CallStateChangedData) => void;
}

export const useCallsStore = defineStore('calls', () => {
  const el = () => (typeof window !== 'undefined' && window.electronAPI ? window.electronAPI : null);

  const rows = ref<CommCallRow[]>([]);
  const total = ref(0);
  const page = ref(1);
  const loading = ref(false);
  const error = ref<string | null>(null);

  /** 请求序号：并发 load 时丢弃旧响应（documents store 同口径） */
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
      const res = await api.callQuery({ limit: CALL_PAGE_SIZE, offset: (Math.max(1, page.value) - 1) * CALL_PAGE_SIZE });
      if (seq !== reqSeq) return;
      if (isErr(res)) {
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
  /** in-flight 去重刷新（事件连发/翻页抖动只拉一次） */
  function refresh(): Promise<void> {
    if (inflight) return inflight;
    inflight = load().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  /**
   * T-3（④b 收口）：翻页**直调 load()**，绕开 refresh 的 in-flight 去重——
   * 否则上一次 refresh 未返回时 setPage 会命中旧请求（不同 offset）返旧页数据。
   * 并发乱序由 reqSeq 兜底（只采纳最后一次响应，两请求异 offset 各发、旧响应丢弃）。
   */
  function setPage(p: number): void {
    page.value = Math.max(1, p);
    void load();
  }

  // ==================== 事件订阅（T15a） ====================

  const eventUnsubscribers: (() => void)[] = [];

  function attach(opts?: CallsEventOptions): void {
    detach();
    const api = el();
    if (!api) return;
    const reg = (off: (() => void) | undefined | void) => {
      if (typeof off === 'function') eventUnsubscribers.push(off);
    };
    if (typeof api.onCallStateChanged === 'function') {
      reg(
        api.onCallStateChanged((data) => {
          // state===0 = IDLE：本通电话已完整落话单，刷新列表
          if (data.state === 0) void refresh();
          opts?.onCallStateChanged?.(data);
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
    pageSize: CALL_PAGE_SIZE,
    load,
    refresh,
    setPage,
    attach,
    detach,
  };
});

/** 供 attach 回调签名窄化的导出（App 编排用） */
export type { CallStateChangedData, SyncCompletedData };
