/**
 * T5-sync-relax：历史同步「增量行 → 后处理管线任务」的规划与派发（零依赖纯函数）。
 *
 * 背景与口径（用户拍板）：
 *  - syncAllHistory 期间**新入库**（isNew，判定落在 database.js 批插的去重层：
 *    addSmsBatch/addMmsBatch 只在 changes>0 时收进 newRecords）的 SMS/MMS，
 *    要过与实时路径**同一条**后处理管线：
 *      · SMS：forwardSmsViaRules + processSmsCourtLinks（文书识别/下载对所有增量都跑）；
 *      · MMS：镜像实时 MMS 路径 —— 仅 forwardSmsViaRules（且仅在有发件号码时），
 *        消息文案与实时逐字同构（buildMmsForwardMessage 单一出处，实时路径也用它）。
 *  - **pushNotification 不跑**：历史批量补齐会给每条旧短信各发一条推送，必然刷屏
 *    （决策记录见交接报告）；桌面 toast 在实时路径本就由 smsArrived 事件链触发，
 *    同步不 emit 该链，天然不刷。
 *  - **异步 fire-and-forget**：与实时路径同口径 —— 不阻塞同步主循环，
 *    单条失败只 log 不中断其余（dispatchIncrementTasks 逐任务 catch）。
 *  - 防刷屏红线：本模块**没有任何「首次全量额外推送」逻辑**；输入只有去重层
 *    给出的 newRecords（同一条短信任何时刻只会出现一次），规划层再做一次
 *    按 id 的批内去重兜底（重复行只规划一次任务）。
 *
 * 管线函数（forwardSmsViaRules / processSmsCourtLinks）一律由调用方注入
 * （deps 参数），本模块零 import，单测不碰设备/网络/DB。
 */

/** addSmsBatch.newRecords 的增量行（database.js 已扩展为携带 number，供转发规则匹配；
 *  P1-1 修复轮 2 再携带 time=短信时间原样透传，供文书任务按短信时效门控失败占位） */
export interface SmsIncrementRow {
  id: number | string;
  number?: string | null;
  content?: string | null;
  time?: string | null;
}

/** fetchAndUpdateMmsDetails 回填后的 MMS 增量明细（number 为空 ⇒ 与实时一致不转发） */
export interface MmsIncrementRow {
  id: number | string;
  number?: string | null;
  textContent?: string | null;
  attachmentCount?: number | null;
}

export interface SmsForwardTask {
  kind: 'sms-forward';
  smsId: number | string;
  number: string;
  body: string;
}

/** processSmsCourtLinks 第 5 参（P1-1 门控；与 courtPdfDownloader.js 的 opts 形状一致） */
export interface SmsCourtPipelineOpts {
  /** 本地通知开关（缺省开）；批量路径（同步增量）传 false */
  notify?: boolean;
  /** 短信时间原样透传（不归一）；缺省/不可解析 = 管线内视为新鲜 fail-open */
  smsTime?: string | null;
}

export interface SmsCourtTask {
  kind: 'sms-court';
  smsId: number | string;
  body: string;
  /** 短信时间（row.time 透传；database.js newRecords 起携带）——失败占位时效门控入参 */
  smsTime?: string | null;
}

export interface MmsForwardTask {
  kind: 'mms-forward';
  mmsId: number | string;
  number: string;
  message: string;
}

export type IncrementTask = SmsForwardTask | SmsCourtTask | MmsForwardTask;

/** 管线 processSmsCourtLinks 的到达事件（形状与实时 courtDocsArrived 一致） */
export interface CourtDocsEvent {
  smsId?: number | string | null;
  count?: number;
  hasSubpoena?: boolean;
  subpoenaFiles?: unknown;
  [key: string]: unknown;
}

/** forwardSmsViaRules 单条规则的结果行（只用于失败日志，形状对齐 pusher.js 返回） */
export interface ForwardRuleResult {
  ruleId?: number | string;
  success: boolean;
  data?: unknown;
  message?: string;
}

export interface IncrementTaskDeps {
  /** 本轮写入/转发同源的 transport serial（红线：转发规则匹配键原样透传，不做任何归一） */
  serial: string;
  forwardSmsViaRules(
    serial: string,
    number: string,
    body: string,
  ): Promise<ForwardRuleResult[] | void | undefined>;
  processSmsCourtLinks(
    smsId: number | string,
    smsContent: string,
    deviceId: string,
    onCourtDocsArrived: (evt: CourtDocsEvent) => void,
    opts?: SmsCourtPipelineOpts,
  ): Promise<unknown>;
  /** 文书到达事件转发口（实时链同款；不传 = 只静默跑下载/入库） */
  onCourtDocsArrived?(evt: CourtDocsEvent): void;
  /** 失败日志出口（缺省 console.error；单测注入捕获器） */
  logError?(message: string): void;
}

function rowText(value: string | null | undefined): string {
  return value == null ? '' : String(value);
}

/**
 * MMS 转发文案的唯一出处 —— 与 deviceMonitor 实时 MMS 路径（Step 7）逐字同构，
 * 实时路径也改用本函数，防止两处字符串各写一遍必然分叉。
 */
export function buildMmsForwardMessage(row: {
  number: string;
  textContent?: string | null;
  attachmentCount?: number | null;
}): string {
  const textContent = row.textContent || '';
  const attachmentCount = typeof row.attachmentCount === 'number' ? row.attachmentCount : 0;
  return (
    `[彩信转发]\n发件人: ${row.number}\n` +
    (textContent ? '内容: ' + textContent : '(图片彩信)') +
    (attachmentCount > 0 ? `\n附件: ${attachmentCount} 个` : '')
  );
}

/**
 * SMS 增量行 → 管线任务（每行两条：转发 + 文书识别，与实时 fetchAndSaveSmsLog 的
 * isNew 分支同口径 —— 均为无条件跑，court_enabled / 有无链接由管线自身门禁）。
 * 批内按 id 去重：同一行重复出现只规划一次。
 */
export function planSmsIncrementTasks(rows: readonly SmsIncrementRow[]): IncrementTask[] {
  const tasks: IncrementTask[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const key = String(row.id);
    if (seen.has(key)) continue;
    seen.add(key);
    const body = rowText(row.content);
    tasks.push({ kind: 'sms-forward', smsId: row.id, number: rowText(row.number), body });
    // P1-1：短信时间透传（原样、不归一）——管线内按时效门控失败占位/通知
    tasks.push({ kind: 'sms-court', smsId: row.id, body, smsTime: row.time ?? null });
  }
  return tasks;
}

/**
 * MMS 增量明细 → 管线任务（镜像实时 MMS 口径：**只有拿到发件号码才转发**，
 * 实时路径不跑 processSmsCourtLinks，所以这里也不产生文书任务）。
 */
export function planMmsIncrementTasks(rows: readonly MmsIncrementRow[]): MmsForwardTask[] {
  const tasks: MmsForwardTask[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const key = String(row.id);
    if (seen.has(key)) continue;
    seen.add(key);
    const number = rowText(row.number);
    if (!number) continue;
    tasks.push({
      kind: 'mms-forward',
      mmsId: row.id,
      number,
      message: buildMmsForwardMessage({
        number,
        textContent: row.textContent,
        attachmentCount: row.attachmentCount,
      }),
    });
  }
  return tasks;
}

function forwardFailureMessage(r: ForwardRuleResult): string {
  return typeof r.data === 'object' ? JSON.stringify(r.data) : (r.message || String(r.data));
}

/** 单轮汇总里的首因截断长度（防止长报文/堆栈刷屏，细节已有逐任务日志兜底）。 */
const SUMMARY_REASON_MAX_LEN = 120;

function truncateReason(reason: string): string {
  return reason.length > SUMMARY_REASON_MAX_LEN ? reason.slice(0, SUMMARY_REASON_MAX_LEN) : reason;
}

/**
 * 跑单个任务：失败只 log 不抛（fire-and-forget 口径不变）。
 * 返回值 = 本任务的首条失败原因（无失败为 null），供 dispatchIncrementTasks 做单轮汇总（T7c）。
 */
async function runOneTask(task: IncrementTask, deps: IncrementTaskDeps): Promise<string | null> {
  const logError = deps.logError ?? ((msg: string) => console.error(`[SyncIncrement] ${msg}`));
  try {
    if (task.kind === 'sms-forward' || task.kind === 'mms-forward') {
      const body = task.kind === 'sms-forward' ? task.body : task.message;
      const results = await deps.forwardSmsViaRules(deps.serial, task.number, body);
      // 与实时路径同口径：逐规则检查结果，失败只 log，不抛出（不中断其余任务）
      let firstFailure: string | null = null;
      for (const r of results ?? []) {
        if (!r.success) {
          const reason = `转发规则 #${String(r.ruleId)} 失败: ${forwardFailureMessage(r)}`;
          logError(reason);
          if (firstFailure === null) firstFailure = reason;
        }
      }
      return firstFailure;
    }
    // P1-1（修复轮 2）：同步增量＝批量路径——notify:false（本地通知仅实时路径）+
    // smsTime 透传（陈年死链接不落占位行/待办，静默回落旧行为=仅 console log；
    // 先例 syncManager.js:407「历史批量必然刷屏」当年跳过 pushNotification）
    await deps.processSmsCourtLinks(
      task.smsId,
      task.body,
      deps.serial,
      (evt) => deps.onCourtDocsArrived?.(evt),
      { notify: false, smsTime: task.smsTime ?? null },
    );
    return null;
  } catch (e) {
    const reason = `增量任务 ${task.kind}（id=${String((task as { smsId?: unknown; mmsId?: unknown }).smsId ?? (task as { mmsId?: unknown }).mmsId)}）异常: ${String((e as Error)?.message ?? e)}`;
    logError(reason);
    return reason;
  }
}

/**
 * 逐任务派发（并发、互不阻塞、单条失败只 log）。返回的 Promise 在**全部结束**后
 * resolve —— 生产调用方 fire-and-forget（`void`），单测 await 它做确定性断言。
 *
 * T7c：全部落定后若有失败任务 → 追加**一条**单轮汇总（共 N 条 / 失败 M 条 / 首因），
 * 逐任务日志保留（细节诊断靠它）；全部成功不打扰。对外签名与返回语义不变。
 */
export function dispatchIncrementTasks(
  tasks: readonly IncrementTask[],
  deps: IncrementTaskDeps,
): Promise<void> {
  const logError = deps.logError ?? ((msg: string) => console.error(`[SyncIncrement] ${msg}`));
  return Promise.allSettled(tasks.map((task) => runOneTask(task, deps))).then((settled) => {
    // 按任务提交序收集失败原因（确定性；runOneTask 自身已 catch-all，rejected 分支只是防御兜底）
    const failures: string[] = [];
    for (const s of settled) {
      if (s.status === 'fulfilled') {
        if (s.value !== null) failures.push(s.value);
      } else {
        failures.push(String((s.reason as Error | undefined)?.message ?? s.reason));
      }
    }
    if (failures.length > 0) {
      logError(`增量后处理完成：共 ${tasks.length} 条，失败 ${failures.length} 条（首因：${truncateReason(failures[0])}）`);
    }
  });
}
