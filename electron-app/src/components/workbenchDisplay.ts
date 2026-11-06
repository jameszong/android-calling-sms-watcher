/**
 * 工作台（M4 待办中心）展示唯一出口 —— 切片②b
 *
 * 职责：时间口径（东八区墙钟/时间窗）、开庭标签、阶段分组、录音统计投影、
 * 建议分组、跳转目标、新到材料合并 —— 全部纯函数，零 Vue / 零 IPC / 零 IO，可表驱动单测。
 * store 与组件只转发，不得再各自实现同一规则（「一件事只允许一个出处」）。
 *
 * 红线留痕：
 * - 待办标题/理由文案**不在这里**——唯一出处是 src/db/todoRules.ts 模板，经 todo:list
 *   随行下发（TodoRow.title/detail、SuggestionRow.reasons）；本模块只有通用动作标签与格式化。
 * - 东八区墙钟口径与 App.vue NTP 时钟（nowEpochMs）同一时间源：组件把 nowEpochMs 传进来，
 *   本模块只做纯换算，不自取 Date.now()。
 */
import { parseIntegrity } from '../callAudio/spliceDisplay';
import { STAGE_OPTIONS, stageLabel } from './caseDisplay';

/* ==================== 时间窗 ==================== */

export type WindowKey = 'week' | 'month' | 'all';

/** 顺序即切换控件展示顺序（原型屏 1 头部「本周 ▾」） */
export const WINDOW_OPTIONS: ReadonlyArray<{ key: WindowKey; label: string }> = [
  { key: 'week', label: '本周' },
  { key: 'month', label: '本月' },
  { key: 'all', label: '全部' },
];

/** 窗 → todo:list 的 windowDays 入参（null=不限；与 ②a 契约一致） */
export function windowDays(w: WindowKey): number | null {
  if (w === 'week') return 7;
  if (w === 'month') return 30;
  return null;
}

export function windowLabel(w: WindowKey): string {
  return WINDOW_OPTIONS.find((o) => o.key === w)?.label ?? w;
}

/* ==================== 东八区墙钟（自 App.vue 时钟区平移） ==================== */

export const DAY_MS = 86_400_000;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** epoch 毫秒 → 东八区 'YYYY-MM-DD'（en-CA 口径，与 App.vue 日历红点同源） */
export function cstDateKey(epochMs: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(epochMs));
  const map: Record<string, string> = {};
  for (const p of parts) map[p.type] = p.value;
  return `${map.year}-${map.month}-${map.day}`;
}

/** epoch 毫秒 → 东八区 'YYYY-MM-DD HH:mm:ss'（与库内 naive CST 字符串同一可比口径） */
export function cstDateTimeString(epochMs: number): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(epochMs));
  return `${cstDateKey(epochMs)} ${parts}`;
}

/** epoch 毫秒 → 「2026年9月18日 星期五 15:04:05」（头部问候行；自 App.vue 平移） */
export function formatCstDateTime(epochMs: number): string {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    weekday: 'long',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(new Date(epochMs));
  const map: Record<string, string> = {};
  for (const p of parts) map[p.type] = p.value;
  const hour = map.hour === '24' ? '00' : map.hour;
  return `${map.year}年${map.month}月${map.day}日 ${map.weekday} ${hour}:${map.minute}:${map.second}`;
}

/** 问候语（按东八区小时段） */
export function greetingText(epochMs: number): string {
  // 东八区 = UTC+8 固定偏移，直接平移取“墙上小时”
  const hour = new Date(epochMs + 8 * 3_600_000).getUTCHours();
  if (hour < 5) return '夜深了';
  if (hour < 11) return '早上好';
  if (hour < 13) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

/**
 * 窗起点（东八区 'YYYY-MM-DD HH:mm:ss' 比较串）：
 * week = 本周一 00:00:00；month = 本月 1 日 00:00:00；all = null（不设限）。
 * 与 naive CST 字符串按字典序比较即可（同 ②a 服务端口径一致）。
 */
export function windowStartCstString(w: WindowKey, epochMs: number): string | null {
  if (w === 'all') return null;
  const wall = new Date(epochMs + 8 * 3_600_000); // UTC 字段值 = 东八区墙钟
  if (w === 'month') {
    return `${wall.getUTCFullYear()}-${pad2(wall.getUTCMonth() + 1)}-01 00:00:00`;
  }
  const dow = (wall.getUTCDay() + 6) % 7; // 周一=0
  const monday = new Date(Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate() - dow));
  return `${monday.getUTCFullYear()}-${pad2(monday.getUTCMonth() + 1)}-${pad2(monday.getUTCDate())} 00:00:00`;
}

/* ==================== 开庭行展示（自 App.vue home 区平移，行为逐字保持） ==================== */

/** 只依赖 hearing_time 的最小结构约束；store 行类型自动满足 */
export interface HearingTimeLike {
  hearing_time: string | null;
}

export function hearingDateKey(t: string | null | undefined): string {
  if (!t) return '';
  const match = String(t).match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : '';
}

export function hearingMonthDay(t: string | null | undefined): string {
  if (!t) return '-';
  try {
    const d = new Date(t);
    return `${d.getMonth() + 1}月${d.getDate()}日`;
  } catch {
    return '-';
  }
}

export function hearingWeekday(t: string | null | undefined): string {
  if (!t) return '';
  try {
    return new Date(t).toLocaleDateString('zh-CN', { weekday: 'short' });
  } catch {
    return '';
  }
}

export function hearingClock(t: string | null | undefined): string {
  if (!t) return '';
  try {
    return new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  } catch {
    return '';
  }
}

/** 距今（自然日）天数；todayKey 必须是东八区 'YYYY-MM-DD'（调用方传 NTP 时钟键） */
export function hearingDaysUntil(t: string | null | undefined, todayKey: string): number {
  const targetKey = hearingDateKey(t);
  if (!targetKey) return 999;
  const target = Date.parse(`${targetKey}T00:00:00Z`);
  const today = Date.parse(`${todayKey}T00:00:00Z`);
  if (!Number.isFinite(target) || !Number.isFinite(today)) return 999;
  return Math.round((target - today) / DAY_MS);
}

export function hearingDaysLabel(t: string | null | undefined, todayKey: string): string {
  const days = hearingDaysUntil(t, todayKey);
  if (days < 0) return '已过期';
  if (days === 0) return '今天';
  if (days === 1) return '明天';
  return `${days} 天后`;
}

/**
 * 即将开庭（含当前时刻起）：与旧 getUpcomingHearings 通道同一语义
 * （hearing_time >= 东八区 now 字符串比较，升序取前 limit）。
 * rows 必须是 getCourtHearings 返回的 hearing_time 升序集合——「同一行集派生」是本卡单读面口径。
 */
export function upcomingHearings<T extends HearingTimeLike>(rows: T[], limit: number, nowCstStr: string): T[] {
  return rows.filter((r) => !!r.hearing_time && r.hearing_time >= nowCstStr).slice(0, limit);
}

/** 窗内开庭（week/month 含本周/本月已过日期；all=全部行） */
export function hearingsInWindow<T extends HearingTimeLike>(rows: T[], w: WindowKey, epochMs: number): T[] {
  const start = windowStartCstString(w, epochMs);
  if (!start) return rows.slice();
  return rows.filter((r) => !!r.hearing_time && r.hearing_time >= start);
}

/** 某自然日（东八区 key）的开庭 */
export function hearingsOnDate<T extends HearingTimeLike>(rows: T[], dateKey: string): T[] {
  return rows.filter((r) => hearingDateKey(r.hearing_time) === dateKey);
}

/* ==================== 统计条投影 ==================== */

export interface StageBucket {
  stage: string;
  label: string;
  count: number;
}

/** 在办案件按程序阶段分组（顺序 = STAGE_OPTIONS；只保留非零桶；未知阶段按计数附加） */
export function stageBuckets(rows: Array<{ current_stage: string | null }>): StageBucket[] {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const s = r.current_stage || 'other';
    counts.set(s, (counts.get(s) || 0) + 1);
  }
  const known: StageBucket[] = [];
  const seen = new Set<string>();
  for (const opt of STAGE_OPTIONS) {
    const c = counts.get(opt.value) || 0;
    if (c > 0) known.push({ stage: opt.value, label: opt.label, count: c });
    seen.add(opt.value);
  }
  const extra: StageBucket[] = [];
  for (const [stage, c] of counts) {
    if (!seen.has(stage) && c > 0) extra.push({ stage, label: stageLabel(stage), count: c });
  }
  extra.sort((a, b) => b.count - a.count);
  return known.concat(extra);
}

export interface RecordingStatsView {
  total: number;
  pending: number;
  /** 待转写 = 排队 + 进行中（asr 忙口径，与录音页徽标同一算法在本文件唯一实现） */
  pendingAsr: number;
  failedAsr: number;
  bytes: number;
}

/** 录音统计卡投影（stats/storage 均可为 null：未拉取过则全 0，渲染不炸） */
export function recordingStatsView(
  stats: { total: number; pending: number; asrRunning: number; asrFailed: number; asrQueued: number } | null,
  storage: { masterBytes: number } | null,
): RecordingStatsView {
  return {
    total: stats?.total ?? 0,
    pending: stats?.pending ?? 0,
    // ②b 记账（Tom P2-2）：stores/callRecordings 已有同形派生 asrBusy（排队+进行中）；
    // 本处是工作台统计卡的一次性快照投影，不作第二判定出处，实时值应消费 callRecordings store
    pendingAsr: (stats?.asrQueued ?? 0) + (stats?.asrRunning ?? 0),
    failedAsr: stats?.asrFailed ?? 0,
    bytes: storage?.masterBytes ?? 0,
  };
}

/** 字节人话：≥1MB 用 MB 一位小数，否则 KB 整数（原型统计卡口径） */
export function mbText(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/* ==================== 待办 / 建议：过滤与分组（同一口径两处投影） ==================== */

/** 待办行过滤（本案下一步卡与工作台卡共用：状态 open + 案件匹配） */
export function todosForCase(todos: TodoRow[], caseId: number): TodoRow[] {
  return todos.filter((t) => t.status === 'open' && t.caseId === caseId);
}

/**
 * 首页待办卡「最近 N 条」投影（⑨b §2-J，2026-09-20 用户指令「只显示最近10条」）。
 * **「最近」显式定义 = createdAt 新→旧**（字符串字典序倒序；实态 = SQLite
 * `datetime('now')` 的 'YYYY-MM-DD HH:MM:SS'，字典序即时间序，schema.ts:446）。
 * **不是** todo:list 现行返回序（sortTodoRows 是 due 优先，§2-J 点名红线：不得取现行序前 10）。
 * null/undefined createdAt（派生行恒 null，caseDomain.ts:2594）按最旧垫尾；
 * 同 createdAt 以 todoKey 升序 tie-break（确定性）。store/IPC 契约零动，纯展示层截断。
 *
 * ⚠️ 防回归（②b NEW-1 先例：纯函数存在但组件未接线 = 五门禁抓不到的静默失效）：
 * **接线点 = WorkbenchPage.vue `displayTodos` computed（v-for="t in displayTodos"）**，
 * 由 test/stores.workbench.test.ts 的表驱动 + 模板 grep 守卫双向钉住。
 */
export function latestTodos(rows: TodoRow[], limit = 10): TodoRow[] {
  return [...rows]
    .sort((a, b) => {
      const ca = String(a.createdAt ?? '');
      const cb = String(b.createdAt ?? '');
      if (ca !== cb) return cb.localeCompare(ca); // 新→旧；'' 自然垫尾
      return a.todoKey.localeCompare(b.todoKey);
    })
    .slice(0, limit);
}

/** 建议行过滤（建议指向该案） */
export function suggestionsForCase(sugs: SuggestionRow[], caseId: number): SuggestionRow[] {
  return sugs.filter((s) => s.suggestedCaseId === caseId);
}

export interface SuggestionCaseGroup {
  caseId: number;
  caseTitle: string | null;
  rows: SuggestionRow[];
}

/**
 * 建议按 suggested_case_id 成组（≥2 行才成组，可「全部采纳」；组内幂等由服务端保证）。
 * 无归属建议（多候选/法院缺失）不进组，由 ungroupedSuggestions 单独渲染。
 */
export function suggestionGroups(sugs: SuggestionRow[]): SuggestionCaseGroup[] {
  const byId = new Map<number, SuggestionRow[]>();
  for (const s of sugs) {
    if (s.suggestedCaseId == null) continue;
    const arr = byId.get(s.suggestedCaseId);
    if (arr) arr.push(s);
    else byId.set(s.suggestedCaseId, [s]);
  }
  const groups: SuggestionCaseGroup[] = [];
  for (const [caseId, rows] of byId) {
    if (rows.length >= 2) groups.push({ caseId, caseTitle: rows[0].suggestedCaseTitle, rows });
  }
  groups.sort((a, b) => b.rows.length - a.rows.length);
  return groups;
}

/** 不成组建议（suggestedCaseId=null，或该组只剩 1 行时其也保持单行渲染——见 suggestionGroups 阈值） */
export function singletonSuggestions(sugs: SuggestionRow[]): SuggestionRow[] {
  const groupedIds = new Set(suggestionGroups(sugs).map((g) => g.caseId));
  return sugs.filter((s) => s.suggestedCaseId == null || !groupedIds.has(s.suggestedCaseId));
}

/** 多候选建议（采纳前需先选案） */
export function isMultiCandidate(s: SuggestionRow): boolean {
  return (s.candidates?.length ?? 0) > 1;
}

/** 建议对象类型徽标文案（UI 文案，唯一出口在此） */
export function suggestionSubjectLabel(subjectKind: string): string {
  if (subjectKind === 'court_document') return '文书';
  if (subjectKind === 'case_number') return '案号';
  return subjectKind;
}

/* ==================== 通用动作标签（todoRules 只下发标题/理由，动作词唯一出口在此） ==================== */

export const ACT = {
  process: '去处理',
  dismiss: '忽略',
  defer: '延后 7 天',
  undo: '回到待办',
  complete: '完成',
  delete: '删除',
  accept: '采纳',
  acceptAll: '全部采纳',
  pickCase: '选案采纳',
  reclassify: '改判',
  showReasons: '查看理由',
  hideReasons: '收起理由',
} as const;

/* ==================== 跳转目标（统计卡 / 待办行 / 新到材料点击语义唯一出口） ==================== */

/**
 * ⑩c-1 认领深链载荷：号码取自待办 `todoKey=new_number:<归一号码>`（todoRules 唯一生成口，
 * 渲染层零归一，串直传 NumberBindDialog 后由 findIdentityRow 按 number 精确回显）；
 * hint=待办 detail 原样（「通话 a / 短信 b / 彩信 c」窗口通信计数，行自带、勿二造）。
 */
export interface NumberClaimTarget {
  number: string;
  hint: string;
}

/** new_number_claim 的 todoKey 前缀（与 src/db/todoRules.ts 生成侧同串——消费面唯一点名处） */
export const NEW_NUMBER_TODO_PREFIX = 'new_number:';

/** 从 todoKey 提取认领号码；非该前缀回 ''（调用方按假值退旧行为，不抛） */
export function claimNumberFromTodoKey(todoKey: string): string {
  return todoKey.startsWith(NEW_NUMBER_TODO_PREFIX) ? todoKey.slice(NEW_NUMBER_TODO_PREFIX.length) : '';
}

export type WorkbenchNav =
  | { tab: 'court-docs' }
  /** preset=既有「待确认」深链；recordingId=话单/案件时间线直达某条录音的复核工作区（N1） */
  | { tab: 'call-recordings'; preset?: 'pending'; recordingId?: number }
  /** claim=⑩c-1 认领深链（预填 NumberBindDialog）；省略=只切短信 tab（旧行为/无号可提取时兜底） */
  | { tab: 'sms'; claim?: NumberClaimTarget }
  /** ④b：新到材料里的彩信 → 导航「通信记录/彩信」（原先无目的地返回 null） */
  | { tab: 'mms' }
  | { tab: 'court-calendar' }
  | { tab: 'devices' }
  /** openCaseId 省略＝只切到案件页（统计卡点击）；带 id＝直接打开该案件工作区 */
  | { tab: 'cases'; openCaseId?: number };

/**
 * 「去处理」目的地：由 kind + 是否带案件上下文决定（D5：只跳既有页面，
 * 不在工作台内嵌处理逻辑）。无目的地（如手动待办没挂案件）返回 null → 按钮不渲染。
 */
export function todoNavTarget(t: TodoRow): WorkbenchNav | null {
  const openCase = (id: number): WorkbenchNav => ({ tab: 'cases', openCaseId: id });
  switch (t.kind) {
    // 2026-10-12：doc_download_failed（下载失败占位行 status='failed'）与未归案同目的地——
    // 跳文书库（占位行在那里可见/可删/可手动归案），此处不另开页面。
    case 'doc_unlinked':
    case 'summons_unscheduled':
    case 'doc_download_failed':
      return { tab: 'court-docs' };
    case 'rec_pending':
      return { tab: 'call-recordings', preset: 'pending' };
    case 'rec_asr_failed':
      return { tab: 'call-recordings' };
    // 交费通知书待办（要求已归案）：「去处理」= 开案件工作区查看详情/确认是否已缴费；
    // 无 caseId 理论上不该发生（派生侧保证），防御性兜底退回文书库，不隐藏按钮。
    case 'fee_payment_due':
      return t.caseId != null ? openCase(t.caseId) : { tab: 'court-docs' };
    case 'new_number_claim': {
      // ⑩c-1 态 2（设计 §5.3「死链接→预填对话框」）：号码可从 todoKey 提取 → 认领深链；
      // 提取不到（畸形 key 防御）退回旧行为（有案开案 / 无案切短信 tab）。
      const number = claimNumberFromTodoKey(t.todoKey);
      if (number) return { tab: 'sms', claim: { number, hint: t.detail ?? '' } };
      return t.caseId != null ? openCase(t.caseId) : { tab: 'sms' };
    }
    default:
      return t.caseId != null ? openCase(t.caseId) : null;
  }
}

/* ==================== 新到材料（近 24h，三源合流；归属判定唯一出口） ==================== */

export const ARRIVAL_WINDOW_MS = DAY_MS;

export interface NewArrivalItem {
  /** 跨源稳定键：'doc:12' / 'rec:7' / 'mms:3' */
  key: string;
  kind: 'doc' | 'recording' | 'mms';
  title: string;
  /** 副行短标（案号 / 号码 / 大小…，各源自带） */
  meta: string;
  /** 归属态：doc=已归案(case_id)/未归案；recording=已归案/未归案；mms 恒 '新到'（无归案机制） */
  linkState: 'linked' | 'unlinked' | 'fresh';
  caseId: number | null;
  atMs: number;
}

export interface DocArrivalLike {
  id: number;
  document_name: string | null;
  case_number: string | null;
  case_id: number | null;
  file_size: number | null;
  download_time: string | null;
}

/** 文书近 24h（download_time 为 ISO 串；解析失败按旧数据剔除，不进「新到」） */
export function docArrivals(docs: DocArrivalLike[], nowMs: number): NewArrivalItem[] {
  const cutoff = nowMs - ARRIVAL_WINDOW_MS;
  const out: NewArrivalItem[] = [];
  for (const d of docs) {
    const atMs = d.download_time ? Date.parse(d.download_time) : NaN;
    if (!Number.isFinite(atMs) || atMs < cutoff) continue;
    out.push({
      key: `doc:${d.id}`,
      kind: 'doc',
      title: d.document_name || '（无文件名）',
      meta: d.case_number || '未识别案号',
      linkState: d.case_id != null ? 'linked' : 'unlinked',
      caseId: d.case_id,
      atMs,
    });
  }
  return out;
}

export interface RecArrivalLike {
  id: number;
  number: string | null;
  contact_name: string | null;
  call_start_ms: number;
  case_id: number | null;
  master_size: number | null;
  /**
   * 呼叫方向。写入器只产 `'in'` / `'out'`（callAudioService 的 startLeg 两处）；
   * 历史/导入行可能有 `'incoming'` / `'missed'` 等变体（读侧 dirLabel 兼容列）。
   * 可空（DDL 未设 NOT NULL，存量脏行可能为 NULL）——本卡只把它当**排除依据**用。
   */
  direction: string | null;
  /**
   * 采集完整性账（JSON 串）。本卡只消费 `noConnect` 一键；
   * 值为 NULL/坏 JSON/缺键的顺序语义见 `recordingArrivalDropped` 的 fail-open 说明。
   */
  integrity_json: string | null;
}

/**
 * 「呼入」方向值集（**全仓唯一一处**，不得在组件/store 里就地再写一遍）。
 *
 * 取舍（2026-10-28 用户裁决 + James 终裁）：
 *  - 只收 `'in'` 与 `'incoming'`。`'in'` 是当前写入器的产出（callAudioService:1372/1388
 *    两个 startLeg 分支）；`'incoming'` 是 iOS 导入/历史变体的同义写法（caseDisplay 的
 *    `incoming → 呼入` 与 CallRecordingsPage 的 dirLabel 同口径）。
 *  - **刻意不收** `'missed'` / `'呼入'` 之类历史变体：未接听的事实面权威是录音行的
 *    `integrity.noConnect`（ADB 实报「整程未 promote 到 OFFHOOK」），方向串只是它的门控；
 *    认不出的方向串一律当**非呼入**（fail-open 保留行），不去猜。
 *  - 历史脏值 `'呼出'`（存量 id=1，已 discarded）属呼出侧，与本谓词无关。
 */
const INCOMING_DIRECTIONS: ReadonlyArray<string> = ['in', 'incoming'];

/**
 * 到达流是否剔除该录音行：**呼入 且 实报未接通**（两条件同时成立才剔除）。
 *
 * 为什么剔除：振铃即起录，未接来电 finalize 后留下近静音 wav 行，会把「新到材料」刷屏
 * （用户截图：两条 19164845062 / 171KB·256KB）。到达流是展示面，展示「值得看的材料」。
 *
 * 四条口径纪律：
 *  1. **方向值集唯一出处**＝上面的 `INCOMING_DIRECTIONS`；本函数不做第二份判断。
 *  2. **fail-open**：`integrity_json` 为 NULL / 坏 JSON / 无 `noConnect` 键一律**保留该行**——
 *     到达流漏显一条真录音，比多显一条未接更伤（宁多勿漏）。
 *  3. **`noConnect` 语义比「未接听」略宽**：类型注释即「整程从未 promote 到 OFFHOOK
 *     （未接/拒接/忙音）」。用户裁决以「是否接通」为准（原话：「只要是 ADB 实报未接听，
 *     程序认为就是未接听」），故**刻意不收窄**成「仅未接」，勿把本谓词当「仅未接」复用。
 *  4. **呼出未接不排除**（`direction='out'` 一律保留）——用户裁决的保险边界：
 *     「其他触发源暂时不变」。documents/mms 两支与本案无关，零触碰。
 */
function recordingArrivalDropped(r: RecArrivalLike): boolean {
  const dir = r.direction ?? '';
  if (!INCOMING_DIRECTIONS.includes(dir)) return false;
  return parseIntegrity(r.integrity_json)?.noConnect === true;
}

/**
 * 录音段近 24h（行本身由 callAudioList.fromMs 服务端筛，这里只做形状投影）。
 * 剔除「呼入 且 实报未接通」的近静音行（判据与理由见 `recordingArrivalDropped`）。
 */
export function recordingArrivals(rows: RecArrivalLike[]): NewArrivalItem[] {
  return rows.filter((r) => !recordingArrivalDropped(r)).map((r) => ({
    key: `rec:${r.id}`,
    kind: 'recording' as const,
    title: r.contact_name || r.number || '未知号码',
    meta: r.master_size ? mbText(r.master_size) : '未成片',
    linkState: r.case_id != null ? ('linked' as const) : ('unlinked' as const),
    caseId: r.case_id,
    atMs: r.call_start_ms,
  }));
}

export interface MmsArrivalLike {
  id: number;
  time: string | null;
  number: string | null;
  subject: string | null;
  content: string | null;
}

/** 彩信近 24h（mms.time 多为 ISO 串，Date.parse 兼容 'YYYY-MM-DD HH:mm:ss' 回退写法） */
export function mmsArrivals(rows: MmsArrivalLike[], nowMs: number): NewArrivalItem[] {
  const cutoff = nowMs - ARRIVAL_WINDOW_MS;
  const out: NewArrivalItem[] = [];
  for (const m of rows) {
    let atMs = m.time ? Date.parse(m.time) : NaN;
    if (!Number.isFinite(atMs) && m.time) atMs = Date.parse(m.time.replace(' ', 'T'));
    if (!Number.isFinite(atMs) || atMs < cutoff) continue;
    const body = (m.content || '').trim();
    out.push({
      key: `mms:${m.id}`,
      kind: 'mms',
      title: m.subject || (body ? body.slice(0, 30) : '（无主题）'),
      meta: m.number || '未知号码',
      linkState: 'fresh',
      caseId: null,
      atMs,
    });
  }
  return out;
}

/** 三源合流（时间 DESC 最新在前），截前 limit */
export function mergeArrivals(groups: NewArrivalItem[][], limit = 12): NewArrivalItem[] {
  return groups
    .flat()
    .sort((a, b) => b.atMs - a.atMs)
    .slice(0, limit);
}

/** 归属徽标文案（唯一出口） */
export function arrivalLinkLabel(item: NewArrivalItem): string {
  if (item.linkState === 'linked') return '已归案';
  if (item.linkState === 'unlinked') return '未归案';
  return '新到';
}

/** 新到材料点击目的地：已归案→开该案；未归案→对应处理页 */
export function arrivalNav(item: NewArrivalItem): WorkbenchNav | null {
  if (item.caseId != null) return { tab: 'cases', openCaseId: item.caseId };
  if (item.kind === 'doc') return { tab: 'court-docs' };
  if (item.kind === 'recording') return { tab: 'call-recordings', preset: 'pending' };
  if (item.kind === 'mms') return { tab: 'mms' };
  return null;
}

/** 新到行时间短标：今天（东八区）显示 HH:mm，其余显示 MM-DD HH:mm */
export function arrivalTimeText(item: NewArrivalItem, nowMs: number): string {
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(item.atMs));
  if (cstDateKey(item.atMs) === cstDateKey(nowMs)) return time;
  const d = new Date(item.atMs + 8 * 3_600_000);
  return `${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${time}`;
}
