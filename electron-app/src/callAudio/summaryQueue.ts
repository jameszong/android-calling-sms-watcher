/**
 * 纪要串行队列：ASR 完成后异步调用火山方舟文本模型生成 ≤200 字纪要。
 *
 * 与 AsrQueue 同构（状态机/可注入端口），但每条只发一次文本请求，无外部轮询。
 * 失败重试 2 次（间隔 5s/20s）；boot 收拢崩溃遗留 + 自动补挂历史「已转写无纪要」行。
 */
import {
  buildSummaryRequest,
  runSummaryRequest,
  type ChatApiConfig,
} from './summaryService';
import type { AsrStatus } from '../db/types';
import {
  pendingSummaryIds,
  requeueStaleSummary,
  updateSummary,
  type SummaryPatch,
} from '../db/callRecordingService';

const RETRY_DELAYS = [5_000, 20_000] as const;
export const SUMMARY_MAX_ATTEMPTS = 2;

export interface SummaryJobRow {
  id: number;
  asrStatus: AsrStatus;
  asrText: string | null;
  summaryStatus: 'none' | 'queued' | 'running' | 'done' | 'failed';
}

export interface SummaryEvent {
  type: 'summary-event';
  id: number;
  phase: 'running' | 'done' | 'failed';
}

export interface SummaryQueueDeps {
  /** 纪要开关 */
  loadEnabled(): boolean;
  /** 文本模型配置（复用 settingsService.loadVisionApiConfig） */
  loadChatConfig(): ChatApiConfig;
  loadJob(id: number): SummaryJobRow | null;
  updateSummary(id: number, patch: SummaryPatch): void;
  pendingIds(limit: number): number[];
  requeueStale(maxAgeMs: number): number;
  setTimer(ms: number, run: () => void): () => void;
  now(): number;
  log(msg: string): void;
  onEvent(ev: SummaryEvent): void;
}

export interface SummaryQueueOptions {
  limit?: number;
  staleRunningMs?: number;
}

/** 纪要队列（串行，同一时刻只处理一条） */
export class SummaryQueue {
  private readonly deps: SummaryQueueDeps;
  private readonly limit: number;
  private readonly staleRunningMs: number;
  private queue: number[] = [];
  private running = false;
  private shutdown = false;
  private scheduled = false;
  private cancelTimer: (() => void) | null = null;

  constructor(deps: SummaryQueueDeps, opts: SummaryQueueOptions = {}) {
    this.deps = deps;
    this.limit = opts.limit ?? 20;
    this.staleRunningMs = opts.staleRunningMs ?? 10 * 60_000;
  }

  start(): { requeued: number } {
    let requeued = 0;
    try {
      requeued = this.deps.requeueStale(this.staleRunningMs);
    } catch (e) {
      this.deps.log(`恢复遗留纪要任务失败：${e instanceof Error ? e.message : String(e)}`);
    }
    this.shutdown = false;
    this.schedule(0);
    return { requeued };
  }

  stop(): void {
    this.shutdown = true;
    if (this.cancelTimer) {
      this.cancelTimer();
      this.cancelTimer = null;
    }
    this.scheduled = false;
  }

  /** ASR done 回调 / boot 补挂 */
  enqueue(id: number): void {
    if (!this.queue.includes(id)) this.queue.push(id);
    this.schedule(0);
  }

  /** 手动重试：插队立刻跑 */
  enqueueNow(id: number): void {
    this.queue = [id, ...this.queue.filter((x) => x !== id)];
    this.schedule(0);
  }

  get busy(): boolean {
    return this.running;
  }

  get processingId(): number | null {
    return this.running && this.queue.length ? this.queue[0] : null;
  }

  private schedule(ms: number): void {
    if (this.shutdown || this.scheduled) return;
    this.scheduled = true;
    this.cancelTimer = this.deps.setTimer(ms, () => {
      this.scheduled = false;
      this.cancelTimer = null;
      void this.pump();
    });
  }

  async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const attempted = new Set<number>();
    try {
      while (!this.shutdown) {
        if (!this.deps.loadEnabled()) break;
        if (!this.queue.length) {
          const ids = this.deps.pendingIds(this.limit).filter((id) => !attempted.has(id));
          if (!ids.length) break;
          this.queue = ids;
        }
        const id = this.queue.shift();
        if (id === undefined) break;
        attempted.add(id);
        const row = this.deps.loadJob(id);
        if (!row) continue;
        await this.process(row);
      }
    } catch (e) {
      this.deps.log(`纪要队列异常：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.running = false;
    }
  }

  private async process(row: SummaryJobRow): Promise<void> {
    const { id } = row;
    if (row.asrStatus !== 'done' || !(row.asrText || '').trim()) {
      // 前置条件不满足：标失败并给可呈现原因，不静默跳过
      this.deps.updateSummary(id, {
        summary_status: 'failed',
        summary_error: '转写未完成或文本为空，无法生成纪要',
      });
      this.deps.onEvent({ type: 'summary-event', id, phase: 'failed' });
      return;
    }
    let config: ChatApiConfig;
    try {
      config = this.deps.loadChatConfig();
      if (!(config.apiKey || '').trim()) throw new Error('nokey');
    } catch {
      this.deps.updateSummary(id, {
        summary_status: 'failed',
        summary_error: '未配置 AI API Key，无法生成纪要',
      });
      this.deps.onEvent({ type: 'summary-event', id, phase: 'failed' });
      return;
    }

    // 重试循环（首发 + 1 次重试）
    for (let attempt = 0; attempt <= SUMMARY_MAX_ATTEMPTS; attempt++) {
      this.deps.updateSummary(id, {
        summary_status: 'running',
        summary_requested_at: this.deps.now(),
        ...(attempt === 0 ? { summary_error: null } : {}),
      });
      this.deps.onEvent({ type: 'summary-event', id, phase: 'running' });
      const spec0 = buildSummaryRequest(config, row.asrText as string);
      const r = await runSummaryRequest(spec0);
      if (r.ok) {
        this.deps.updateSummary(id, {
          summary_status: 'done',
          summary_text: r.text,
          summary_error: null,
          summary_completed_at: this.deps.now(),
        });
        this.deps.onEvent({ type: 'summary-event', id, phase: 'done' });
        return;
      }
      if (!r.retryable || attempt === SUMMARY_MAX_ATTEMPTS) {
        this.deps.updateSummary(id, {
          summary_status: 'failed',
          summary_error: r.error,
        });
        this.deps.onEvent({ type: 'summary-event', id, phase: 'failed' });
        return;
      }
      await this.sleep(RETRY_DELAYS[attempt] ?? 20_000);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      // setTimer 返回取消函数；这里等待回调触发，不取消
      this.deps.setTimer(ms, () => resolve());
    });
  }
}

/* ============================ 默认端口装配 ============================ */

export interface DefaultSummaryPortsInput {
  loadEnabled: () => boolean;
  loadChatConfig: () => ChatApiConfig;
  loadJob: (id: number) => SummaryJobRow | null;
  setTimer: (ms: number, run: () => void) => () => void;
  now?: () => number;
  log?: (msg: string) => void;
  onEvent?: (ev: SummaryEvent) => void;
}

export function createDefaultSummaryDeps(input: DefaultSummaryPortsInput): SummaryQueueDeps {
  return {
    loadEnabled: input.loadEnabled,
    loadChatConfig: input.loadChatConfig,
    loadJob: input.loadJob,
    updateSummary: (id, patch) => updateSummary(id, patch),
    pendingIds: (limit) => pendingSummaryIds(limit),
    requeueStale: (maxAge) => requeueStaleSummary(maxAge),
    setTimer: input.setTimer,
    now: input.now ?? (() => Date.now()),
    log: input.log ?? (() => undefined),
    onEvent: input.onEvent ?? (() => undefined),
  };
}
