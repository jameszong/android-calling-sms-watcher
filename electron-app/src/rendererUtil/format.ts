/**
 * 渲染层共享格式化 util（T15c，审计 §2.3#15 点名手抄口径逐条收编）。
 *
 * 纪律：面向用户的日期/字节/时长口径只允许在这里出现一次；
 * 组件/store 只转发。每个函数的语义 = 被收编原点的既有行为（注释标明出处），
 * 改变展示口径需要任务书级授权，不许在收编时顺手"修正"。
 */

const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * 毫秒时间戳 → 'YYYY-MM-DD HH:mm:ss'（本地时区）。
 * 出处：CallRecordingsPage.fmtMs（原 ReviewDialog 副本已在②b 消失）。
 * 空值/0 显示 '—'（既有语义）。
 */
export function formatDateTime(ms: number | null | undefined): string {
  if (!ms) return '—';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/**
 * 毫秒时间戳 → 'YYYY-MM-DD'（本地时区，取 formatDateTime 前 10 字符——同源保证）。
 * 用途是**筛选条件值**（el-date-picker 的 value-format 同形），不是用户文案。
 * ⑩a §3：统计条「今日」置 filters.range 用。
 */
export function formatDateDay(ms: number): string {
  return formatDateTime(ms).slice(0, 10);
}

/**
 * 日期 → `toLocaleString()`（系统区域格式）；空值 '-'。
 * 出处：App.vue formatTime（通信模板搬走后仍服务 iOS 备份表行）。
 * 与 formatDateTime（固定 'YYYY-MM-DD HH:mm:ss'）口径不同，各按原点保留。
 */
export function formatLocaleDateTime(t: number | string | null | undefined): string {
  if (!t) return '-';
  try {
    return new Date(t).toLocaleString();
  } catch {
    return String(t);
  }
}

/**
 * 会话/气泡时间：今天只显 HH:mm，跨天显 'M/D'。
 * 出处：App.vue formatSmsTime（短信组列表与气泡共用），SmsPage 挂回同口径。
 * 非法值回退原样字符串（既有 try/catch 语义）。
 */
export function formatChatTime(t: number | string | null | undefined): string {
  if (!t) return '';
  try {
    const d = new Date(t);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) {
      return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
    }
    return d.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
  } catch {
    return String(t);
  }
}

/**
 * 字节 → KB（一位小数）带单位；null/NaN → '—'。
 * 出处：③b documentsDisplay.formatDocSize（本口径胜出，③b 出口改纯转发）；
 * App.vue 本案文书 dialog 与彩信附件 dialog 的两处内联手抄（#15 点名）并入本函数——
 * 原样渲染 null 会出 "NaN KB"，收编后归一为 '—'（可报告偏差）。
 */
export function formatFileSizeKb(bytes: number | null | undefined): string {
  if (bytes == null || Number.isNaN(bytes)) return '—';
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * 已录时长 mm:ss（调用方传入自己的 now 心跳值，计时源不进 util）。
 * 出处：CallRecordingsPage.elapsed 与 CallRecordingHomeCard.elapsed 逐字同（#15 点名对）。
 */
export function formatElapsedMmSs(startMs: number, nowMs: number): string {
  const s = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  return `${pad2(Math.floor(s / 60))}:${pad2(s % 60)}`;
}

/**
 * 字节 → MB 数值字符串（不带单位，消费方自行拼接）。
 * 出处：CallRecordingsPage.mb（有 falsy→'0.0' 守卫）与 CallRecordingSettings.mb（无守卫）。
 * 收编取**带守卫**版：bytes=0 两侧语义一致（均为 '0.0'），仅 undefined/null 由 NaN 变 '0.0'。
 */
export function formatMb(bytes: number | null | undefined): string {
  const n = Number(bytes);
  return (n ? n / 1024 / 1024 : 0).toFixed(1);
}

/** ASR skipped 兜底提示唯一文案（CallRecordingsPage 与 ReviewDialog 逐字同，#15 点名对）。 */
export const ASR_SKIPPED_HINT = '转写未开启或未配 key，请到「设置 → 通话录音」处理';

/**
 * M2（2026-11-18，任务书 §5）：asr_error 的用户可见投影（单源）。
 *
 * 后端 skipped 行的 asr_error 是机器串：门禁未过写「门禁未通过：asrDisabled/noConsent/
 * noApiKey」（src/callAudio/asrQueue.ts），原样透传会让用户看到英文枚举。本函数把
 * 三种门禁原因映射成中文指引并指真实出口（设置 → 通话录音）；**未知原因原文透传**
 * （不吞、不编），空值返回 null（调用方落 ASR_SKIPPED_HINT 兜底）。
 *
 * 非门禁错误（静音跳过/上游报错）原样返回——那些本就是面向用户的中文/事实串。
 * 红线：门禁句只说「为什么没跑+去哪开」，不得把原因渲染成「无法/不支持转写」。
 */
import { ASR_LANGUAGE_INVALID_MESSAGE } from '../callAudio/asrLanguage';

const ASR_GATING_REASON_TEXT: Record<string, string> = {
  asrDisabled: '自动转写未开启',
  noConsent: '未勾选云端转写合规确认',
  noApiKey: '未配置转写服务 API Key',
  invalidLanguageSetting: ASR_LANGUAGE_INVALID_MESSAGE,
};

export function asrErrorDisplay(error: string | null | undefined): string | null {
  const t = (error ?? '').trim();
  if (!t) return null;
  const m = t.match(/^门禁未通过：(.+)$/);
  if (m && Object.prototype.hasOwnProperty.call(ASR_GATING_REASON_TEXT, m[1])) {
    return `${ASR_GATING_REASON_TEXT[m[1]]}，请到「设置 → 通话录音」处理`;
  }
  return t;
}
