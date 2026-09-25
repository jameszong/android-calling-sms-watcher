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
 *
 * **D9-2 校订（`refineSummary`）不进队列**：人工触发的单次请求直发（不读 enabled 门禁、
 * 不重试、不落 queued），与泵共用 `deps.request`/`updateSummary`/`onEvent` 端口与
 * `buildChatRequest` 请求组装；**除成功落新正文外不写行状态**（F-1：失败/skipped 保住
 * done + 旧正文），契约见方法 JSDoc。
 */
import {
  buildChatRequest,
  buildRefinementPrompt,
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
  /**
   * D9-2：当前纪要正文。**只被校订路径读**（`refineSummary` 的「改写基底」与
   * 「无现有纪要」前置判定）；泵的生成路径完全不看它（改写基底是转写，不是旧纪要）。
   * 可选：既有调用方/测试的假行不带它 ⇒ 视作「无现有纪要」。
   */
  summaryText?: string | null;
}

/**
 * D9-2 校订的返回值＝**IPC 信封的服务侧单一出处**（`main.js` 注册点与包装层只转发，
 * 不复判、不另造错误串）。
 *  - `{ok:true}` ⇒ 校订成功且新纪要已落库（发 `done` 事件）；
 *  - `{ok:true, skipped:true, note}` ⇒ 未配 AI key，**有意跳过**——不是失败（一次请求都
 *    没发出去），故不作 `ok:false`；`note` 文案单一出处 `SUMMARY_NO_KEY_NOTE`；
 *  - `{ok:false, error}` ⇒ 失败（前置不满足/请求失败/停机）。
 * 后两条（跳过与失败）**行状态零改动**（F-1：保 done + 旧正文），因此也**不发
 * `summary-event`**——行没变，没有可刷新的状态；成败只在信封与对话框里说。
 * 至此「`ok:true` 有两种含义」的区别口径＝`skipped` 字段，不再靠事件相位区分。
 */
export interface SummaryRefineResult {
  ok: boolean;
  error?: string;
  /** 未配 AI key 的有意跳过（不是失败）；行状态零改动、旧纪要原样 */
  skipped?: boolean;
  /** 跳过说明文案（单一出处 `summaryService.SUMMARY_NO_KEY_NOTE`）；仅 `skipped` 时出现 */
  note?: string;
}

export interface SummaryEvent {
  type: 'summary-event';
  id: number;
  /** `skipped`＝未配 key 静默跳过（转写文本未上传）；渲染层据此显示说明而非报错。**仅泵发**——
   * D9-2 校订只发 `done`（失败/skipped 零改动行状态、不发事件，见 `refineSummary` 契约）。 */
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
  /**
   * D9-2：**校订在途**的 id 集合（一次校订＝一次真实 LLM 调用 ≈85s，与泵的在途无关）。
   * 挡「同一行两条校订请求并发」——两份结果互相覆盖、额度翻倍，且用户看到的是最后一次
   * 落库的版本却不知道自己发过两次。与行状态门（queued/running）是**两条独立门**：
   * 本 Set 不读库、不受 DB 读时序影响；状态门另挡「泵正在生成同一行」（泵不登记在本 Set）。
   */
  private readonly refining = new Set<number>();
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

  /* ---------- D9-2 按指令校订（人工触发的一次性请求，**不走泵**） ---------- */

  /**
   * 按用户指令校订纪要：把「原始转写 + 当前纪要 + 指令」交给文本模型重出一版。
   *
   * 与泵的分工（刻意并列而非复用）：泵是**自动**生成链（enabled 门禁 / 重试 / 崩溃捡回），
   * 本方法是**人工**一次性调用（同 `enqueueNow` 的「人明确表达的意图一律照办」先例）：
   *  - **不受 `loadEnabled` 门禁**（不读 `pendingIds`、不进 `queue`、不发 `schedule`）——
   *    渲染层入口 `canRefineSummary` 同样不带 enabled 门，两处口径一致；
   *  - **不自动重试**：失败即回错让用户决定，不烧第二次额度（重试策略归自动链）；
   *  - **不动 `summary_text` 直到成功**：失败/skipped 都保留旧纪要原文（不毁已有的东西）。
   *
   * 前置（任务书 §3.1.2）与两条纵深防御门（渲染层已有同名门，此处防直连 IPC）：
   *  1. 录音不存在 ⇒ `{ok:false,'录音不存在'}`；
   *  2. 无转写文本 ⇒ `{ok:false,'无转写文本'}`（改写的事实源是转写）；
   *  3. 无现有纪要 ⇒ `{ok:false,'无现有纪要'}`（无可改写基底）；
   *  4. 空白指令 ⇒ `{ok:false,'调整指令不能为空'}`（**纵深防御**：不让一句空指令白烧一次
   *     额度并覆盖旧纪要；同 `buildSummaryRequest` 的缺 key 检查先例）；
   *  5. 行指向 queued/running ⇒ `{ok:false,…正在生成中}`（挡「泵在生成同一行时插进来」——
   *     两道并发写会互相覆盖，且泵不登记在 `refining` 里）；
   *  6. 同 id 校订在途 ⇒ `{ok:false,…已有一项…}`（见 `refining` 字段注）；
   *  7. 已 `stop()` ⇒ `{ok:false,…服务正在退出…}`（不再起新请求；起手即拒，不留 running 残行）。
   *
   * 未配 AI key ⇒ `{ok:true, skipped:true, note: SUMMARY_NO_KEY_NOTE}`，**回信封是唯一动作**：
   * 零网络、零写库、零事件。D9-2 契约明确「未配 key 不是 ok:false」（一次请求都没发生，
   * 失败无从谈起）。
   *
   * **行状态零改动（F-1 根因修复）**：失败与 skipped 都不写 `summary_status`、不发
   * `summary-event`、不改 `summary_text`。旧实现把 done 行翻成 failed/skipped ⇒
   * 工作区侧栏「正文 / 错误 / 跳过」三分支互斥，用户上一版可用纪要虽在库（零丢失）
   * 却在界面消失，「调整 / 复制 / 编辑」入口随 done 一起消失，要等重新生成才回来。
   * 现在旧纪要**原文与可见性都保住**，成败只在对话框/信封里说。
   *
   * **异常归一（不谎报、不留假进行中）**：配置读取崩（同 F-2 口径）与请求端口抛错都收敛为
   * `{ok:false, error: 真实原因}`（safe 截断 + 一条日志）——绝不吞成 `skipped`
   * （那会把「已配 key 的人」误报成「没配 key」）。失败不落库 ⇒ 也不存在「行停在 running」。
   *
   * **本方法全程不写 `running`（F-1 的连带结论，勿加回）**：写 running 会让失败分支停在
   * running（渲染层「生成中」永远解不开），且崩溃遗留的 running 会被 boot 的
   * `requeueStaleSummary` 捡回由泵重生成，**覆盖用户旧纪要**。并发面由另两道门守住：
   * 泵读行即对 `done` 终态短路 + `enqueue` 只碰 `none` 行（泵/入队都不会碰这份 done 行），
   * 同 id 二次校订由 `refining` Set 挡。代价（已知、留档）：工作区不再有「调整在途」的
   * 行状态指示——在途面只剩对话框自己的 `isRefining`，而对话框是模态遮罩（工作区此时
   * 本不可点）；唯一漏出面＝用户在请求在途时关窗再点工作区写入口（请求窗口最长 ≈85s，
   * 期间「编辑纪要」等按 done 判据仍可用 ⇒ 若此时另存新正文、本方法随后成功回写会覆盖
   * 该次人工编辑——窄窗口竞态，行级乐观锁不在本卡射程，留档给评审）。
   *
   * 停机纪律（对齐 F-5）：请求在途时 `stop()` ⇒ 结果**丢弃**（零写库零事件；本方法除成功
   * 外一律不写，故无 running 残行可解），回 `{ok:false}` 如实告知「结果未保存」。
   *
   * 指令口径：服务侧 `trim`（渲染层刻意原样透传、不作加工 —— 加工的唯一出处在这里）。
   * **无长度上限**：上限归渲染层 `INSTRUCTION_MAX`（Mary 侧单点，本层不复制同一常量）。
   */
  async refineSummary(id: number, instruction: string): Promise<SummaryRefineResult> {
    const row = this.deps.loadJob(id);
    if (!row) return { ok: false, error: '录音不存在' };
    if (!(row.asrText || '').trim()) return { ok: false, error: '无转写文本' };
    const currentSummary = (row.summaryText || '').trim();
    if (!currentSummary) return { ok: false, error: '无现有纪要' };
    const cmd = String(instruction ?? '').trim();
    if (!cmd) return { ok: false, error: '调整指令不能为空' };
    if (row.summaryStatus === 'queued' || row.summaryStatus === 'running') {
      return { ok: false, error: '该录音的纪要正在生成中，请稍后再调整' };
    }
    if (this.shutdown) return { ok: false, error: '服务正在退出，调整未提交' };
    if (this.refining.has(id)) return { ok: false, error: '该录音已有一项纪要调整正在进行中' };
    this.refining.add(id);
    try {
      // 配置读取崩 ⇒ 与泵同口径（F-2）：回真实原因（safe 截断）+ 一条日志，绝不吞成
      // skipped（那会把「已配 key 的用户」误报成「没配 key」）；行状态零改动（F-1）。
      let config: ChatApiConfig;
      try {
        config = this.deps.loadChatConfig();
      } catch (e) {
        const reason = safeErrorReason(e);
        this.deps.log(`纪要模型配置读取失败（校订）id=${id}：${reason}`);
        return { ok: false, error: reason };
      }
      // 未配 AI key ⇒ 有意跳过（不是失败）：零网络、零写库、零事件；只在信封里带
      // skipped + 文案单一出处（F-1：保 done + 旧正文）。
      if (!(config.apiKey || '').trim()) {
        return { ok: true, skipped: true, note: SUMMARY_NO_KEY_NOTE };
      }
      // 不写 running（F-1，勿加回）：见方法 JSDoc「本方法全程不写 running」——写 running
      // 会让失败分支停在 running，且崩溃遗留被 boot requeue 捡回重生成、覆盖旧纪要。
      const spec = buildChatRequest(
        config,
        buildRefinementPrompt(row.asrText as string, currentSummary, cmd),
      );
      let r: SummaryParseResult;
      try {
        r = await (this.deps.request?.(spec) ?? runSummaryRequest(spec));
      } catch (e) {
        // 请求端口抛错（生产装配 runSummaryRequest 从不抛；注入端口/极端环境可能）：
        // 回真实原因（safe 截断）+ 日志；行状态零改动 ⇒ 无 running 残行、旧纪要原样。
        if (this.shutdown) return { ok: false, error: '服务已退出，调整结果未保存' };
        const reason = safeErrorReason(e);
        this.deps.log(`纪要校订请求异常 id=${id}：${reason}`);
        return { ok: false, error: reason };
      }
      if (this.shutdown) {
        // 丢弃在途结果（F-5 同口径）：零写库零事件；行本就没被本方法动过（F-1）
        return { ok: false, error: '服务已退出，调整结果未保存' };
      }
      if (r.ok) {
        this.deps.updateSummary(id, {
          summary_status: 'done',
          summary_text: r.text,
          summary_error: null,
          summary_completed_at: this.deps.now(),
        });
        this.deps.onEvent({ type: 'summary-event', id, phase: 'done' });
        return { ok: true };
      }
      // 失败：行状态零改动（F-1）——旧纪要原文与可见性都保住、不发事件；
      // 成败由信封交给调用方（对话框）说。
      return { ok: false, error: r.error };
    } finally {
      this.refining.delete(id);
    }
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
