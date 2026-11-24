/**
 * EC20 通话解析与号码校验（P1-S3a 纯函数，零 IO）。
 *
 * 单一出处纪律：
 *  - 拨号号码白名单只在这里定义（AT 注入面；任务书 §0/P0-7）；
 *  - +CLIP/+CLCC 解析复用 atLines 的单一解析器（不自写第二套 CSV）；
 *  - 终止 URC → call_status 的上下文映射只在这里定义；
 *  - 命令失败文案只在这里拼（CME/CMS 原码如实带出）。
 *
 * 本文件不 import 任何设备/数据库/音频实现。
 */
import { parseClccLine, type ClccRecord } from './atLines.js';
import type { AtCommandResult } from './atEngine.js';
import type { Ec20TerminalCallStatus } from './callTypes.js';

/* ============================== 拨号白名单 ============================== */

/** 拨号串上限（含 `+`/`*`/`#`；E.164 数字 15 位，服务码留足余量）。 */
export const EC20_DIAL_MAX_LENGTH = 32;

/**
 * 紧急号码/服务号硬禁用表。
 *
 * 只做**完整串精确匹配**：`13911000000` 这种含 110 片段的正常手机号绝不误杀。
 * 同时收录 `+`/`00` 剥离后的国家码形式与 `*`/`#` 包裹形式（数字串比对），
 * 防止 `+86110`、`0086110`、`*110#` 等旁路。
 */
const EMERGENCY_DIAL_FORMS: ReadonlySet<string> = new Set([
  '110',
  '112',
  '119',
  '120',
  '122',
  '911',
  '999',
  '000',
  // 国家码形式（+86 / 0086 / +1 / +44 / +61）
  '86110',
  '86112',
  '86119',
  '86120',
  '86122',
  '1911',
  '44999',
  '61000',
]);

export type Ec20CallValidationCode = 'number';

export class Ec20CallValidationError extends Error {
  readonly code: Ec20CallValidationCode;
  constructor(code: Ec20CallValidationCode, message: string) {
    super(message);
    this.name = 'Ec20CallValidationError';
    this.code = code;
  }
}

/**
 * 拨号号码白名单（拨号/回拨共用；**原始串绝不直接进 AT 命令**）：
 *  - 只允许 `+`、数字、`*`、`#`；`+` 只能在开头且后面只能跟数字；
 *  - 拒绝空串、任何空白/控制字符/CR/LF、`;`、逗号、引号、字母；
 *  - 紧急号码按原始数字串、剥 `00` 前缀串与去 `*#` 后的数字串三重比对；
 *  - 返回原串（不做号码归一；入库仍走 normalizePhoneNumber）。
 */
export function validateDialNumber(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new Ec20CallValidationError('number', '拨号号码必须是字符串');
  }
  const value = raw;
  if (!value) throw new Ec20CallValidationError('number', '拨号号码不能为空');
  if (value.length > EC20_DIAL_MAX_LENGTH) {
    throw new Ec20CallValidationError('number', `拨号号码过长（最多 ${EC20_DIAL_MAX_LENGTH} 个字符）`);
  }
  if (/\s/.test(value)) {
    throw new Ec20CallValidationError('number', '拨号号码不得包含空白/换行');
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new Ec20CallValidationError('number', '拨号号码不得包含控制字符');
  }
  if (!/^[+0-9*#]+$/.test(value)) {
    throw new Ec20CallValidationError(
      'number',
      '拨号号码只允许数字、开头的 +、*、#（不得包含字母、分号、引号、空白）',
    );
  }
  if (!/\d/.test(value)) {
    throw new Ec20CallValidationError('number', '拨号号码必须包含数字');
  }
  if (value.startsWith('+')) {
    if (value.indexOf('+', 1) !== -1) {
      throw new Ec20CallValidationError('number', '拨号号码最多只能有一个 +，且必须在开头');
    }
    if (!/^\+\d+$/.test(value)) {
      throw new Ec20CallValidationError('number', '+ 开头的号码只能包含数字（不得混用 * / #）');
    }
  } else if (value.includes('+')) {
    throw new Ec20CallValidationError('number', '+ 只能出现在号码开头');
  }

  const digits = value.replace(/[^\d]/g, '');
  const stripped =
    !value.startsWith('+') && digits.startsWith('00') ? digits.slice(2) : digits;
  if (
    EMERGENCY_DIAL_FORMS.has(digits) ||
    EMERGENCY_DIAL_FORMS.has(stripped) ||
    EMERGENCY_DIAL_FORMS.has(value.replace(/[^\d]/g, ''))
  ) {
    throw new Ec20CallValidationError('number', '紧急号码禁止用于拨号（请使用手机拨打）');
  }
  if (/^0+$/.test(digits)) {
    throw new Ec20CallValidationError('number', '无效的拨号号码（全零）');
  }
  if (!value.startsWith('+') && digits.startsWith('00') && stripped.length < 5) {
    throw new Ec20CallValidationError('number', '00 国际前缀后的号码长度不合理');
  }
  return value;
}

/* ============================== +CLIP ============================== */

/**
 * +CLIP 号码。优先用 atLines 已解析的 `fields.number`；
 * 缺失时从原始行兜底。空/隐藏号返回 null（绝不编造）。
 */
export function parseClipNumber(
  fields: { number?: string } | undefined,
  text?: string,
): string | null {
  const fromFields = typeof fields?.number === 'string' ? fields.number.trim() : '';
  if (fromFields) return fromFields;
  const m = /^\+CLIP:\s*"([^"]*)"/.exec(String(text ?? '').trim());
  const fromText = m ? m[1].trim() : '';
  return fromText || null;
}

/* ============================== +CLCC ============================== */

/**
 * 解析 `AT+CLCC` 的响应行：只保留 **mode=0（语音）且 stat 0..5** 的记录。
 *
 * RUNBOOK 实测的幽灵行 `+CLCC: 1,1,0,1,0,"",128`（mode=1 数据承载）必须丢弃——
 * 否则上层会凭空多出一路「非语音通话」。
 */
export function parseClccRecords(lines: readonly string[]): ClccRecord[] {
  const out: ClccRecord[] = [];
  for (const raw of lines ?? []) {
    const line = typeof raw === 'string' ? raw.trim() : '';
    if (!line.startsWith('+CLCC:')) continue;
    const record = parseClccLine(line);
    if (!record || !record.voice) continue;
    if (!Number.isInteger(record.stat) || record.stat < 0 || record.stat > 5) continue;
    out.push(record);
  }
  return out;
}

/** CLCC stat（0..5）→ 会话信号；语义归上层（不虚构「接通中」派生态）。 */
export function clccSignals(record: ClccRecord): {
  active: boolean;
  setup: boolean;
  incoming: boolean;
  waiting: boolean;
} {
  return {
    active: record.stat === 0 || record.stat === 1,
    setup: record.stat === 2 || record.stat === 3,
    incoming: record.stat === 4,
    waiting: record.stat === 5,
  };
}

/* ============================== 终止 URC ============================== */

export type Ec20TerminalUrc = 'NO_CARRIER' | 'BUSY' | 'NO_ANSWER';

/**
 * 终止 URC → call_status（诚实映射）：
 *  - BUSY → busy；NO ANSWER → no_answer；
 *  - NO CARRIER：已连接 ⇒ ended；呼入未接通 ⇒ missed；呼出未接通 ⇒ no_answer。
 * 绝不把未接通说成 ended，也绝不把已连接说成 missed。
 */
export function terminalStatusForUrc(
  urc: Ec20TerminalUrc,
  ctx: { active: boolean; direction: '呼入' | '呼出' | null },
): Ec20TerminalCallStatus {
  if (urc === 'BUSY') return 'busy';
  if (urc === 'NO_ANSWER') return 'no_answer';
  if (ctx.active) return 'ended';
  return ctx.direction === '呼入' ? 'missed' : 'no_answer';
}

/** 命令失败文案（CME/CMS 原码如实带出；不伪造成成功）。 */
export function describeCallCommandFailure(label: string, result: AtCommandResult): string {
  const detail = result.errorCode ?? result.status;
  return `${label}失败（${detail}）`;
}

/**
 * calls.duration 的格式化（H:MM:SS，与 deviceMonitor.js 的话单口径一致）。
 * 起始时刻未知（null）⇒ 0:00:00（不猜）；结束早于开始按 0 计。
 */
export function formatCallDuration(startMs: number | null | undefined, endMs: number): string {
  const raw =
    typeof startMs === 'number' && Number.isFinite(startMs) && Number.isFinite(endMs)
      ? Math.floor((endMs - startMs) / 1000)
      : 0;
  const total = Math.max(0, raw);
  const h = Math.floor(total / 3600);
  const m = Math.floor(total / 60) % 60;
  const s = total % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}