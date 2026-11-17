/**
 * A1（telecom 方向补全，2026-11-13 任务书）——`dumpsys telecom` 通话记录零 IO 纯函数解析。
 *
 * 背景（Jerry 真机取证 2026-11-13，A9/MIUI）：呼出通话已由 live: 兜底落行
 *（calls id=28174，duration 19s），但 telephony.registry 只观测到 offhook（既无
 * ringing 也无 dialing 证据）⇒ 方向记「未知」。同机 `dumpsys telecom` shell 可读，
 * 最近调用原文形如：
 *
 *   Call TC@7: { endTime: 1794542574399, direction: OUTGOING, DisconnectCause LOCAL }
 *
 * （endTime 与该兜底行时间精确对应；号码在该 dump 中被掩码 `tel:***********`，不可得。）
 * 本模块只做**方向**补全：
 *  - **绝不解析号码**（掩码不可用；红线：不伪造号码，number 仍由调用方落 '未知'）；
 *  - **只读** dumpsys 文本进、结构出；adb 接线在 deviceMonitor.js（消费方），本模块
 *    不 import 任何其他 src 模块；
 *  - 脏输入（null/非串/无块）⇒ 空数组/null，永不抛。
 *
 * 块形态容忍（任务书要求）：单行或 `{ … }` 多行块、CRLF、字段乱序
 *（direction/endTime/DisconnectCause 三个标签的先后不固定）、`field: V` 与 `field=V`
 * 与 `DisconnectCause LOCAL`（无冒号）三种分隔写法；嵌套 `{ … }`（Telephony call
 * details 子块）靠花括号配平截取，不把外层字段漏给下一段。
 */

/* ==================== 类型 ==================== */

export interface TelecomCallEntry {
  /** TC@N 的 N */
  id: number;
  /** `endTime: <epoch ms>`；缺失/非数字 ⇒ null */
  endTimeMs: number | null;
  /** 只映射 OUTGOING/INCOMING；UNKNOWN/CONFERENCED/缺失 ⇒ null（不表态） */
  direction: 'OUTGOING' | 'INCOMING' | null;
  /** DisconnectCause 原词（如 LOCAL/MISSED）；缺失 ⇒ null */
  disconnectedCause: string | null;
}

/** telecom 证据推出的中文方向（与 deviceMonitor 兜底行 direction 口径同源）。 */
export type TelecomDirectionZh = '未接' | '呼入' | '呼出';

/* ==================== 解析 ==================== */

const MARKER_RE = /Call TC@(\d+):/g;
const DIRECTION_RE = /direction\s*[:=]\s*([A-Za-z_]+)/;
const END_TIME_RE = /endTime\s*[:=]\s*(\d+)/;
/** `DisconnectCause LOCAL`（空格）/ `DisconnectCause: MISSED`（冒号）/ `=` 都认；i 容错大小写。 */
const CAUSE_RE = /disconnectcause\s*[:=]?\s*([A-Za-z_]+)/i;

/**
 * 从「标记之后到下一标记之前」的 chunk 里界定本通话的块体：
 *  - 有 `{`：花括号配平（嵌套子块不误截），取 `{…}` 整段；未闭合则取到 chunk 尾（容忍截断 dump）；
 *  - 无 `{`（单行形态无花括号）：只取到行尾，不外溢到后续段落。
 */
function boundedBlock(chunk: string): string {
  const open = chunk.indexOf('{');
  if (open === -1) {
    const nl = chunk.indexOf('\n');
    return nl === -1 ? chunk : chunk.slice(0, nl);
  }
  let depth = 0;
  for (let i = open; i < chunk.length; i += 1) {
    const ch = chunk[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return chunk.slice(open, i + 1);
    }
  }
  return chunk.slice(open);
}

/**
 * 解析 dumpsys telecom 输出中的 `Call TC@N:` 块。
 * 每个标记产出一条（字段缺失记 null，**不因脏字段丢弃整条**——picker 只消费
 * endTimeMs/direction/cause 的可用面）；无标记/脏输入 ⇒ 空数组。
 */
export function parseTelecomCalls(dump: string | null | undefined): TelecomCallEntry[] {
  if (typeof dump !== 'string' || !dump) return [];
  const marks: Array<{ id: number; bodyStart: number; markStart: number }> = [];
  MARKER_RE.lastIndex = 0;
  let m: RegExpExecArray | null = MARKER_RE.exec(dump);
  while (m !== null) {
    marks.push({ id: parseInt(m[1], 10), bodyStart: m.index + m[0].length, markStart: m.index });
    m = MARKER_RE.exec(dump);
  }
  const out: TelecomCallEntry[] = [];
  for (let i = 0; i < marks.length; i += 1) {
    const chunk = dump.slice(marks[i].bodyStart, i + 1 < marks.length ? marks[i + 1].markStart : dump.length);
    const block = boundedBlock(chunk);

    let direction: TelecomCallEntry['direction'] = null;
    const dirMatch = block.match(DIRECTION_RE);
    if (dirMatch) {
      const v = dirMatch[1].toUpperCase();
      if (v === 'OUTGOING') direction = 'OUTGOING';
      else if (v === 'INCOMING') direction = 'INCOMING';
      // UNKNOWN / CONFERENCED / 其它 ⇒ null：无意见，不猜
    }

    let endTimeMs: number | null = null;
    const endMatch = block.match(END_TIME_RE);
    if (endMatch) {
      const v = parseInt(endMatch[1], 10);
      if (Number.isFinite(v)) endTimeMs = v;
    }

    const causeMatch = block.match(CAUSE_RE);
    out.push({
      id: marks[i].id,
      endTimeMs,
      direction,
      disconnectedCause: causeMatch ? causeMatch[1] : null,
    });
  }
  return out;
}

/* ==================== 时间窗选取 ==================== */

/** 默认容差 5000ms：轮询粒度 2–5s 下，挂断观测时刻与设备侧 endTime 的墙钟差。 */
export const TELECOM_WINDOW_TOLERANCE_MS = 5000;

/**
 * 选 `endTime` 落在 `[startMs - tol, endMs + tol]` 窗口内、且**最接近 endMs** 的一条
 *（同距取先出现者，确定性）。endTime 缺失、脏数值、非对象条目一律忽略。
 * 找不到 ⇒ null（调用方保持现有方向，不阻断写行）。
 */
export function pickTelecomCallForWindow(
  calls: readonly TelecomCallEntry[] | null | undefined,
  startMs: number,
  endMs: number,
  toleranceMs: number = TELECOM_WINDOW_TOLERANCE_MS,
): TelecomCallEntry | null {
  if (!Array.isArray(calls) || calls.length === 0) return null;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  const tol = Number.isFinite(toleranceMs) && toleranceMs >= 0 ? toleranceMs : TELECOM_WINDOW_TOLERANCE_MS;
  const lo = startMs - tol;
  const hi = endMs + tol;
  let best: TelecomCallEntry | null = null;
  let bestDist = Infinity;
  for (const call of calls) {
    if (!call || typeof call !== 'object') continue;
    const t = call.endTimeMs;
    if (typeof t !== 'number' || !Number.isFinite(t)) continue;
    if (t < lo || t > hi) continue;
    const dist = Math.abs(t - endMs);
    if (dist < bestDist) {
      bestDist = dist;
      best = call;
    }
  }
  return best;
}

/* ==================== 方向映射 ==================== */

/**
 * telecom 证据 → 中文方向（优先级：未接 > 呼入/呼出）：
 *  - OUTGOING ⇒ 呼出（cause 不参与：呼出未接通的 cause 是 REMOTE/LOCAL 等，仍算呼出，
 *    与本地证据口径「呼出未接通仍记呼出」同源）；
 *  - INCOMING 且 cause 含 MISSED（不区分大小写，容 `DISCONNECT_CAUSE_MISSED` 变体）⇒ 未接；
 *  - INCOMING 其余 ⇒ 呼入；
 *  - direction 为 null（UNKNOWN/缺失/脏）⇒ null 无意见（调用方保持「未知」）。
 */
export function telecomDirectionOf(call: TelecomCallEntry | null | undefined): TelecomDirectionZh | null {
  if (!call || typeof call !== 'object') return null;
  if (call.direction === 'OUTGOING') return '呼出';
  if (call.direction === 'INCOMING') {
    const cause = typeof call.disconnectedCause === 'string' ? call.disconnectedCause.toUpperCase() : '';
    return cause.indexOf('MISSED') !== -1 ? '未接' : '呼入';
  }
  return null;
}
