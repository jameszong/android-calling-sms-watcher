/**
 * hearingReminder.ts — 开庭提醒（08:30 当日推送，⑤a 新特性，J 裁决）。
 *
 * 行为契约（任务书《docs/开发任务书-设备设置组-切片⑤.md》§4.2 第 2 条 + 不变量 10）：
 *  - 主进程 60s 轮询（startHearingReminder / stopHearingReminder，boot 后 start、
 *    before-quit stop，接线在 main.js——lifecycle，非 IPC handler）；
 *  - 触发条件（三者同时满足）：
 *      1. `hearing_reminder_enabled === 'true'`（默认 'false'，开关在设置页通知仓）；
 *      2. 本地时刻 HH:MM === '08:30'（**时刻口径唯一出处 = 本模块**）；
 *      3. `hearing_reminder_last_fired !== 今日(YYYY-MM-DD 本地)`（当日幂等内部键，
 *         **不入 SETTING_SAVABLE_KEYS / SETTINGS_PLAIN_WHITELIST**：渲染层不可写不可见）。
 *  - 动作：查当月开庭行 → 筛 `hearing_time` 前缀 = 今日 → 逐条复用现有开庭企微推送
 *    （pusher.js pushHearingToWecom，智能表格 webhook）→ **先推后写账**：
 *    至少一条成功才写 `hearing_reminder_last_fired`；**全部失败不写账**——但时刻闸
 *    只放行 08:30 那一分钟，其后轮询一律 wrong-time 早退，**真实再试时点 = 次日 08:30**
 *    （当日至多一轮，可接受，测试钉死——⑤a 收口 F-3 口径对齐）；
 *  - 无当日开庭 → **不写账**（早退，任务书表驱动用例「无当日开庭不写账」）。
 *
 * 时钟可注入（__setClock / runHearingReminderTick(now)），单测零真实定时器：
 * 表驱动测试直接 await runHearingReminderTick(假 Date) + 注入的 db/push 假件；
 * start/stop 的定时器注册用 vi.useFakeTimers() 验证，不真等 60s。
 *
 * 依赖注入（同 settingsService/quitCleanup 口径）：本模块不 import database.js /
 * pusher.js / electron（三者在 vitest 环境下均不可安全加载），main.js 顶层接线一次。
 */

export const HEARING_REMINDER_ENABLED_KEY = 'hearing_reminder_enabled';
/** 当日幂等内部键：仅主进程可读写，任何渲染层白名单不得收录（不变量 10）。 */
export const HEARING_REMINDER_LAST_FIRED_KEY = 'hearing_reminder_last_fired';
/** 触发时刻（本地 HH:MM）唯一出处。 */
export const HEARING_REMINDER_FIRE_AT = '08:30';
/** 轮询间隔（60s）唯一出处。 */
export const HEARING_REMINDER_INTERVAL_MS = 60_000;

/** court_hearings 行中本模块消费的子集（宽松透传，推送体由 pusher 侧自取字段）。 */
export interface HearingReminderRow {
  id?: number | string;
  hearing_time?: string | null;
  [key: string]: unknown;
}

export interface HearingPushResult {
  success: boolean;
  message?: string;
}

export interface HearingReminderDeps {
  getSetting: (key: string, defaultValue?: string) => string;
  setSetting: (key: string, value: string) => void;
  /** 与 database.getCourtHearingsByMonth 同签名（month 1-12，内部补零） */
  getHearingsByMonth: (year: number, month: number) => HearingReminderRow[];
  /** 与 pusher.pushHearingToWecom 同签名 */
  pushHearing: (hearing: HearingReminderRow) => Promise<HearingPushResult>;
  log?: (msg: string) => void;
}

const NOT_INITIALIZED =
  'hearingReminder 未初始化：main.js 需在模块顶层调用 initHearingReminder 接线（⑤a）';

let deps: HearingReminderDeps | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let clockNow: () => Date = () => new Date();

/** 启动接线（main.js 模块顶层调用一次；触发期才取实现，无时序陷阱） */
export function initHearingReminder(injected: HearingReminderDeps): void {
  deps = injected;
}

function requireDeps(): HearingReminderDeps {
  if (!deps) throw new Error(NOT_INITIALIZED);
  return deps;
}

/**
 * 测试注入时钟：`__setClock(() => new Date(...))`；传 null/undefined 恢复真实时钟。
 * 仅供单测使用（命名沿仓内 `__` 前缀测试钩子口径），main.js 绝不调用。
 */
export function __setClock(fn?: (() => Date) | null): void {
  clockNow = fn ?? (() => new Date());
}

/* ===================== 纯判定函数（零 IO，可表驱动） ===================== */

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** 本地日期键 YYYY-MM-DD（幂等账与 hearing_time 前缀共用此口径）。 */
export function localDateKey(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 本地时刻 HH:MM。 */
export function localHhmm(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** hearing_time（东八 naive 'YYYY-MM-DD HH:mm:ss'）是否落在指定本地日。 */
export function isHearingOnDate(hearing: HearingReminderRow, dateKey: string): boolean {
  return typeof hearing?.hearing_time === 'string' && hearing.hearing_time.startsWith(dateKey);
}

export type TickOutcome =
  | 'disabled'
  | 'wrong-time'
  | 'already-fired'
  | 'no-hearings'
  | 'pushed'
  | 'push-failed';

export interface TickResult {
  outcome: TickOutcome;
  pushed: number;
  failed: number;
}

/**
 * 单轮决策+执行（导出的可测本体；setInterval 回调只是 `runHearingReminderTick(clockNow())`）。
 * 顺序钉死：开关 → 时刻 → 当日幂等账 → 查当日开庭 → 逐条推送 → **有任一成功才写账**。
 */
export async function runHearingReminderTick(now: Date): Promise<TickResult> {
  const d = requireDeps();
  if (d.getSetting(HEARING_REMINDER_ENABLED_KEY, 'false') !== 'true') {
    return { outcome: 'disabled', pushed: 0, failed: 0 };
  }
  if (localHhmm(now) !== HEARING_REMINDER_FIRE_AT) {
    return { outcome: 'wrong-time', pushed: 0, failed: 0 };
  }
  const today = localDateKey(now);
  if (d.getSetting(HEARING_REMINDER_LAST_FIRED_KEY, '') === today) {
    return { outcome: 'already-fired', pushed: 0, failed: 0 };
  }
  const monthRows = d.getHearingsByMonth(now.getFullYear(), now.getMonth() + 1) ?? [];
  const todays = monthRows.filter((h) => isHearingOnDate(h, today));
  if (todays.length === 0) {
    return { outcome: 'no-hearings', pushed: 0, failed: 0 };
  }
  let pushed = 0;
  let failed = 0;
  for (const hearing of todays) {
    try {
      const r = await d.pushHearing(hearing);
      if (r && r.success) pushed += 1;
      else failed += 1;
    } catch {
      failed += 1;
    }
  }
  // 先推后写账：整体失败（pushed===0）不写 → 账未占，但时刻闸只放行 08:30，
  // 真实再试时点 = 次日 08:30（F-3 口径，与测试「全失败不写账」用例命名一致）；
  // 部分成功也写账（当日至多一轮的语义优先于逐条补推）。
  if (pushed > 0) {
    d.setSetting(HEARING_REMINDER_LAST_FIRED_KEY, today);
    return { outcome: 'pushed', pushed, failed };
  }
  return { outcome: 'push-failed', pushed, failed };
}

/* ===================== 生命周期接线（main.js boot / before-quit） ===================== */

/** 启动 60s 轮询（幂等：已在跑则不叠第二路定时器）。 */
export function startHearingReminder(): void {
  if (timer) return;
  timer = setInterval(() => {
    runHearingReminderTick(clockNow()).catch((e) => {
      // 提醒失败绝不冒泡崩主进程；打包后无控制台时至少留日志
      requireDeps().log?.(`[HearingReminder] tick failed: ${String((e as Error)?.message ?? e)}`);
    });
  }, HEARING_REMINDER_INTERVAL_MS);
  // 定时器不钉住事件循环（app 退出/空转不受影响）
  timer.unref?.();
}

/** 停止轮询（幂等；quit 时调用）。 */
export function stopHearingReminder(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
