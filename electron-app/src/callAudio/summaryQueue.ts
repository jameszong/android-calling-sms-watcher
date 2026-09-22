/**
 * 纪要串行队列：ASR 完成后异步调用火山方舟文本模型生成 ≤200 字纪要。
 *
 * 与 AsrQueue 同构（状态机/可注入端口），但每条只发一次文本请求，无外部轮询。
 * 失败重试 2 次（间隔 5s/20s）。
 *
 * **入队来源只有三个（D-SUM 裁决收口）**：
 *  1. 转写 done 钩子（`AsrQueue.pump` 单一出口，两 provider 统一）；
 *  2. boot 崩溃遗留：`requeueStaleSummary` 把卡死的 running 收回 queued，由泵捡回；
 *  3. 用户手动（`callAudioRetrySummary` → `enqueueNow`）。
 * 泵排空后从 `pendingSummaryIds` 只捡 **queued/failed**——`none`（历史存量）**永不
 * 自动上传**（评审 P1「升级后全部历史 done 行转写自动 POST 方舟」的收口）。
 *
 * **未配 AI key ⇒ `skipped`**（D-SUM 裁决 4）：不发网络、不标 failed、不重试；
 * 文案单一出处 `summaryService.SUMMARY_NO_KEY_NOTE`。配好 key 后用户手动生成即可。
 *
 * **wake()（D-UI 修复轮 T-1，wake-on-enable）**：关了再开后，关闭期滞留的 queued/failed
 *  行没有任何唤醒路径（旧触发点仅 boot start / ASR done / 手动 enqueueNow）——设置写成功
 *  且 merged 态 summaryEnabled=true 时由 bootstrap 调 `wake()` 补一次泵排程；
 *  wake 只唤醒、不绕过泵顶 `loadEnabled` 门禁，与 `schedule` 同通道（幂等，见方法注）。
 *
 * **防二次 POST 双闸（D-SUM 修复轮）**：`enqueue` 对在途/在队 id 幂等 no-op；
 * `process` 读行即对 `done`/`running` 终态短路。任一闸单独失守仍有另一道兜底。
 * `enqueue` 同时给 `none` 行落 queued（F-3，缩崩溃丢失窗；done 行绝不落标）。
 * **配置读取崩 ⇒ failed 可再命，非 skipped**（F-2）；**停机纪律**：重试循环顶部与
 * 请求返回后各查一次 shutdown，stop() 后至多一个在途请求完成且被丢弃（F-5）。
 */
import {
  buildSummaryRequest,
  runSummaryRequest,
  SUMMARY_NO_KEY_NOTE,
  type ChatApiConfig,
  type SummaryParseResult,
  type SummaryRequestSpec,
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

/** F-2：错误原因安全截断——码点级 ≤200 字 + 截断标记，防整段转储流入库/用户可见面 */
function safeErrorReason(e: unknown): string {
  const s = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  const cps = [...s];
  return cps.length > 200 ? `${cps.slice(0, 200).join('')}…(已截断)` : s;
}

export interface SummaryJobRow {
  id: number;
  asrStatus: AsrStatus;
  asrText: string | null;
  summaryStatus: 'none' | 'queued' | 'running' | 'done' | 'failed' | 'skipped';
}

export interface SummaryEvent {
  type: 'summary-event';
  id: number;
  /** `skipped`＝未配 key 静默跳过（转写文本未上传）；渲染层据此显示说明而非报错 */
  phase: 'running' | 'done' | 'failed' | 'skipped';
}

export interface SummaryQueueDeps {
  /** 纪要开关 */
  loadEnabled(): boolean;
  /** 文本模型配置（复用 settingsService.loadVisionApiConfig） */
  loadChatConfig(): ChatApiConfig;
  loadJob(id: number): SummaryJobRow | null;
  updateSummary(id: number, patch: SummaryPatch): void;
  /** 待发批：仅 queued/failed（历史 none 行不自动上传，见文件头契约） */
  pendingIds(limit: number): number[];
  requeueStale(maxAgeMs: number): number;
  /**
   * 单发纪要请求（默认真 fetch）。注入端口：单测零真实网络（同 AsrPorts.request 纪律）。
   */
  request?(spec: SummaryRequestSpec): Promise<SummaryParseResult>;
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
  /** 正在 process 的在途 id（串行至多一个）；`enqueue` 幂等与终态短路共同挡二次 POST（D-SUM 修复轮） */
  private currentId: number | null = null;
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

  /**
   * ASR done 回调 / boot 补挂。**幂等**（D-SUM 修复轮，防二次 POST）：id 已在途
   * （`currentId`——done 钩子可在上一条纪要请求 await 期间再次触发同一行）或已在
   * 队列中 ⇒ 整行 no-op，连 schedule 都不发（两种情况下在跑的泵自会覆盖到它）。
   *
   * **F-3：入队即落 queued**——缩「已入队但泵未消费」间隙的崩溃丢失窗（queued 行由
   * boot 的 `pendingSummaryIds` 捡回；「已入队≠历史补挂」，不违 D-SUM 裁决）。
   * 只给 `none` 行落标：**done/failed/running/skipped 一律不碰**——尤其 done，
   * 翻成 queued 会破坏 process 头的终态短路、重开二次 POST 通路；failed/skipped
   * 保留原状态与其用户可见归因，行已在手动/捡回射程内，无需改判。
   */
  enqueue(id: number): void {
    if (this.currentId === id || this.queue.includes(id)) return;
    if ((this.deps.loadJob(id)?.summaryStatus ?? '') === 'none') {
      this.deps.updateSummary(id, { summary_status: 'queued' });
    }
    this.queue.push(id);
    this.schedule(0);
  }

  /**
   * 唤醒队列：**复用 `schedule` 同一排程通道**（单飞语义天然继承，不另起定时器）：
   *  - 已排程（`scheduled`）或已 `stop()` ⇒ no-op；泵在途时到期的 tick 也被 `pump()`
   *    的 `running` 守卫直接挡回 ⇒ 多次 wake / wake 与在途泵并发**均不引发重复处理**；
   *  - 空队列 ⇒ 至多一次空转（泵顶读一次 `pendingIds` 无行即 break），零写零网络；
   *  - **只唤醒、不解锁**：不绕过泵顶 `loadEnabled()` 门禁，enabled=false 时
   *    wake 后泵照旧 break（唤醒方无需先态记账，「enabled 即唤醒」形态的依据）。
   * 用途见文件头 wake() 契约（D-UI 修复轮 T-1）。
   */
  wake(): void {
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
        this.currentId = id;
        try {
          await this.process(row);
        } finally {
          this.currentId = null;
        }
      }
    } catch (e) {
      this.deps.log(`纪要队列异常：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.running = false;
    }
  }

  private async process(row: SummaryJobRow): Promise<void> {
    const { id } = row;
    // 终态短路（D-SUM 修复轮）：读行时已 done/running ⇒ 零网络零写零事件，挡二次 POST
    //（可达路径：纪要请求在途 ~85s 内用户点「重新转写」→ ASR done 钩子再 enq 同一 id，
    // 首轮成功后泵从队列再取到该 id，此时行已是 done）。
    // `running` 分支依赖 boot 的 `requeueStaleSummary`（start() 先于起泵执行）已把**超期**
    // 崩溃遗留 running 翻回 queued——故本短路不误伤崩溃恢复路径；未超期的 running 只可能
    // 是别的作业正在做（或刚崩 <10min），不抢。
    if (row.summaryStatus === 'done' || row.summaryStatus === 'running') return;
    if (row.asrStatus !== 'done' || !(row.asrText || '').trim()) {
      // 前置条件不满足：标失败并给可呈现原因，不静默跳过
      this.deps.updateSummary(id, {
        summary_status: 'failed',
        summary_error: '转写未完成或文本为空，无法生成纪要',
      });
      this.deps.onEvent({ type: 'summary-event', id, phase: 'failed' });
      return;
    }
    // F-2（Tom 评审 P2）：「配置读取崩」≠「未配 key」。旧实现把 throw 吞成 skipped ⇒
    // 已配 key 用户遇一次瞬态读崩（NOT_INITIALIZED / better-sqlite3 抖动）该行按
    // pendingSummaryIds 新谓词永不自动重试，且 SUMMARY_NO_KEY_NOTE 归因错误。
    // 现在：throw ⇒ failed（failed 在捡回射程内，可再命）+ 真实原因（safe 截断）+ 一条 safe 日志。
    let config: ChatApiConfig;
    try {
      config = this.deps.loadChatConfig();
    } catch (e) {
      const reason = safeErrorReason(e);
      this.deps.log(`纪要模型配置读取失败 id=${id}：${reason}`);
      this.deps.updateSummary(id, { summary_status: 'failed', summary_error: reason });
      this.deps.onEvent({ type: 'summary-event', id, phase: 'failed' });
      return;
    }
    // 未配 AI key ⇒ skipped（D-SUM 裁决 4，不变）：不标 failed、一次网络都不发、不进重试。
    // 与 asr 的 skipped 同风格：状态本身解释「为什么没有纪要」，文案单一出处。
    if (!(config.apiKey || '').trim()) {
      this.deps.updateSummary(id, { summary_status: 'skipped', summary_error: SUMMARY_NO_KEY_NOTE });
      this.deps.onEvent({ type: 'summary-event', id, phase: 'skipped' });
      return;
    }

    // 重试循环（首发 + SUMMARY_MAX_ATTEMPTS 次重试）
    for (let attempt = 0; attempt <= SUMMARY_MAX_ATTEMPTS; attempt++) {
      // F-5（对齐 D-ASR 停机纪律）：重试 sleep 醒来后 stop() 已发生 ⇒ 立即收手，零写零事件
      if (this.shutdown) return;
      this.deps.updateSummary(id, {
        summary_status: 'running',
        summary_requested_at: this.deps.now(),
        ...(attempt === 0 ? { summary_error: null } : {}),
      });
      this.deps.onEvent({ type: 'summary-event', id, phase: 'running' });
      const spec0 = buildSummaryRequest(config, row.asrText as string);
      const r = await (this.deps.request?.(spec0) ?? runSummaryRequest(spec0));
      if (this.shutdown) {
        // F-5：请求在途时 stop() ⇒ 至多这一个在途请求完成即被**丢弃**（不写库不发事件）。
        // 行停在 running（发出前已标），boot 的 requeueStaleSummary 超期后翻回 queued 自愈。
        return;
      }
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
  /** 缺省 = 真 fetch（runSummaryRequest）；单测注入假响应 */
  request?: (spec: SummaryRequestSpec) => Promise<SummaryParseResult>;
}

export function createDefaultSummaryDeps(input: DefaultSummaryPortsInput): SummaryQueueDeps {
  return {
    loadEnabled: input.loadEnabled,
    loadChatConfig: input.loadChatConfig,
    loadJob: input.loadJob,
    request: input.request ?? ((spec) => runSummaryRequest(spec)),
    updateSummary: (id, patch) => updateSummary(id, patch),
    pendingIds: (limit) => pendingSummaryIds(limit),
    requeueStale: (maxAge) => requeueStaleSummary(maxAge),
    setTimer: input.setTimer,
    now: input.now ?? (() => Date.now()),
    log: input.log ?? (() => undefined),
    onEvent: input.onEvent ?? (() => undefined),
  };
}
