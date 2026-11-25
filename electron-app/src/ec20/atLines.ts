/**
 * atLines：modem 字节流 → 行/事件流（纯状态机，零 IO、零依赖）。
 *
 * 职责（任务书 S1-1）：
 *  1. 任意 string/Uint8Array 切块拼成完整行；CR/LF/CRLF 一律归一；
 *  2. `>` 数据录入提示符（CMGS 的 "send payload" 信号）**没有行尾**也单独成 token，
 *     且不得吞掉提示符之后的任何字节；
 *  3. URC 行分类为 urc 事件（同时保留 line 事件供日志），**不是命令终结符**——
 *     终结判定归 atEngine；
 *  4. +CLCC 解析为类型化记录；voice 只认 mode=0。
 *
 * 为什么 `>` 要单独处理：EC20 在 `AT+CMGS=<len>\r` 后回 `\r\n> `，其中 `>`
 * 后面**不带任何行尾**，payload 紧接着写。如果按行缓冲，`>` 会和 payload 的
 * 头几个字节粘在同一行里，引擎就永远等不到提示符（真机常见 bug）。
 */
import { AT_PROMPT_CHAR, CLCC_STAT_NAMES } from './constants.js';
import type { ClccStatName, UrcName } from './constants.js';

/** +CLCC 单行的类型化记录（参数顺序按 3GPP 27.007 §7.18） */
export interface ClccRecord {
  /** <idx> 呼叫序号 */
  idx: number;
  /** <dir> 0=呼出(MO) 1=呼入(MT) */
  dir: number;
  /** <stat> 0..5，见 CLCC_STAT_NAMES */
  stat: number;
  statName: ClccStatName | 'unknown';
  /** <mode> 0=语音 1=数据 2=fax。仅 mode=0 是语音行 */
  mode: number;
  /** voice = (mode === 0)：幽灵行/数据行消费方据此丢弃 */
  voice: boolean;
  /** <mpty> 多方通话标志 */
  mpty: number;
  /** <number> 对端号码（可能为空串） */
  number: string;
  /** <type> 号码类型（129=普通 145=国际带+） */
  numberType: number | null;
}

/** 解析器产出的事件：prompt 是独立 token，line 是完整行，urc 是带分类的行 */
export type AtEvent =
  | {
      kind: 'line';
      text: string;
      /**
       * 该行被识别为 URC 时的分类。atEngine 据此把 URC 行排除在「命令响应行」
       * 之外（URC 永不终结命令）；kind='urc' 事件随后仍会单独发出，供上层消费。
       */
      urc?: UrcName;
    }
  | { kind: 'prompt' }
  | {
      kind: 'urc';
      urc: UrcName;
      text: string;
      /** +CLIP 等带参 URC 的结构化字段（可选） */
      fields?: { number?: string };
      /** +CLCC 解析结果；畸形行为 null */
      clcc?: ClccRecord | null;
    };

export type AtEventSink = (e: AtEvent) => void;

export interface AtLineParser {
  feed(chunk: string | Uint8Array): void;
}

/** URC 前缀表：按「整行首 token」匹配，普通信息行（+CSQ/+CMGS 响应等）不命中 */
const URC_TABLE: Array<{ test: (line: string) => boolean; urc: UrcName }> = [
  { test: (l) => l === 'RING', urc: 'RING' },
  { test: (l) => l.startsWith('+CLIP:'), urc: 'CLIP' },
  { test: (l) => l.startsWith('+CMTI:'), urc: 'CMTI' },
  { test: (l) => l.startsWith('+CDS:'), urc: 'CDS' },
  { test: (l) => l === 'NO CARRIER', urc: 'NO_CARRIER' },
  { test: (l) => l === 'BUSY', urc: 'BUSY' },
  { test: (l) => l === 'NO ANSWER', urc: 'NO_ANSWER' },
  { test: (l) => l.startsWith('+CREG:'), urc: 'CREG' },
  { test: (l) => l.startsWith('+CEREG:'), urc: 'CEREG' },
  { test: (l) => l.startsWith('+CLCC:'), urc: 'CLCC' },
];

/**
 * +CLCC 行解析：CSV 形态 `+CLCC: idx,dir,stat,mode,mpty,"number",type[,alpha]`。
 * 号码字段带引号且可能含逗号（极少），用轻量引号感知切分；
 * 任一关键数字段缺失/非数 → 返回 null（消费方丢弃该行但不致崩）。
 */
export function parseClccLine(line: string): ClccRecord | null {
  const body = line.startsWith('+CLCC:') ? line.slice('+CLCC:'.length).trim() : line;
  const parts = splitCsvQuoted(body);
  if (parts.length < 6) return null;
  const num = (s: string | undefined): number => {
    const v = Number.parseInt((s ?? '').trim(), 10);
    return Number.isFinite(v) ? v : Number.NaN;
  };
  const idx = num(parts[0]);
  const dir = num(parts[1]);
  const stat = num(parts[2]);
  const mode = num(parts[3]);
  const mpty = num(parts[4]);
  if ([idx, dir, stat, mode, mpty].some(Number.isNaN)) return null;
  const number = unquote(parts[5] ?? '');
  const tRaw = parts[6];
  const numberType = tRaw === undefined || tRaw.trim() === '' ? null : num(tRaw);
  const statName = (CLCC_STAT_NAMES as readonly string[])[stat] ?? 'unknown';
  return {
    idx,
    dir,
    stat,
    statName: statName as ClccRecord['statName'],
    mode,
    voice: mode === 0,
    mpty,
    number,
    numberType: numberType === null || Number.isNaN(numberType) ? null : numberType,
  };
}

/** 引号感知 CSV 切分（"a,b",c → ['"a,b"','c']；引号保留，由 unquote 去掉） */
function splitCsvQuoted(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQ = false;
  for (const ch of s) {
    if (ch === '"') {
      inQ = !inQ;
      cur += ch;
    } else if (ch === ',' && !inQ) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function unquote(s: string): string {
  const t = s.trim();
  return t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1) : t;
}

/** 解析 +CLIP: "number",type,... → { number } */
function clipFields(line: string): { number?: string } | undefined {
  const m = /^\+CLIP:\s*"([^"]*)"/.exec(line);
  return m ? { number: m[1] } : undefined;
}

/**
 * 只保留 mode=0（语音）行。RUNBOOK 实测的幽灵行
 * `+CLCC: 1,1,0,1,0,"",128`（mode=1）必须被丢弃——否则上层会凭空多出一路
 * 「非语音通话」。保留解析器原始 record（voice 字段）是为了让诊断能看到幽灵行。
 */
export function voiceClccRows(records: readonly ClccRecord[]): ClccRecord[] {
  return records.filter((r) => r.voice);
}

/**
 * 创建行解析器。内部缓冲对「`>` 无行尾」做特殊处理：
 * 扫描到 `>` 时先把之前累积的行发出、`>` 本身发 prompt 事件、
 * 然后清空缓冲让后续字节从零开始（`> ` 中的尾随空格被剥掉，
 * 但 payload 二进制字节原样进入缓冲——它们可能含任何值，
 * 所以 prompt 态下引擎应直接消费 raw 字节而不是走行缓冲：
 * 本解析器把「prompt 之后的字节直到下个行尾」仍按行吐出，
 * Ctrl-Z(0x1A) 等控制字节原样保留，由引擎侧识别）。
 *
 * 行首空白一律剥除：EC20 的 prompt 是 `\r\n> `（`>` 后带一个空格），
 * 若保留这个空格，紧随的 `RING` 会变成 ` RING` 而逃过 URC 精确匹配
 * （真机已验证：漏掉 RING 等于丢来电）。AT 响应行本身从无有意义的前导空白。
 */
export function createAtLineParser(sink: AtEventSink): AtLineParser {
  let buf = '';
  const decoder = new TextDecoder('utf-8', { fatal: false });

  const emitLine = (raw: string) => {
    // 去掉行内 \r（CRLF 已按行尾切，裸 \r 形态在下方 normalize 处理）
    const text = raw.replace(/\r/g, '').replace(/^[ \t]+/, '');
    if (text === '') return;
    const hit = URC_TABLE.find((u) => u.test(text));
    // 先发 line（带 urc 标注，供引擎排除），再发 urc（供上层消费）
    sink({ kind: 'line', text, urc: hit?.urc });
    if (hit) {
      sink({
        kind: 'urc',
        urc: hit.urc,
        text,
        fields: hit.urc === 'CLIP' ? clipFields(text) : undefined,
        clcc: hit.urc === 'CLCC' ? parseClccLine(text) : undefined,
      });
    }
  };

  const feed = (chunk: string | Uint8Array) => {
    buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    // 主循环：每次取「最早出现的事件点」——行尾或裸 `>`
    for (;;) {
      // `>` 只有作为数据录入提示符时才单独成 token。判定：缓冲中位于行首
      // （前面没有非空白字节）的 `>`。`>` 出现在行中间（如 payload 数据里）
      // 不算——payload 由引擎在 prompt 态走 raw 消费，不进本解析器。
      const gt = buf.indexOf(AT_PROMPT_CHAR);
      let nl = buf.length;
      let nlLen = 0;
      for (let i = 0; i < buf.length; i++) {
        const c = buf[i];
        if (c === '\n' || c === '\r') {
          nl = i;
          nlLen = 1;
          break;
        }
      }
      if (nl === buf.length && (gt === -1 || gt !== leadingPromptIndex(buf))) {
        // 没有行尾、也没有行首 `>`：继续攒
        return;
      }
      const gtIsPrompt = gt !== -1 && gt === leadingPromptIndex(buf);
      if (gtIsPrompt && gt <= nl) {
        // `>` 在行首且先于（或没有）行尾：先吐 `>` 前的残留空白行（一般为空），再吐 prompt
        emitLine(buf.slice(0, gt));
        // 吞掉 `>` 本身；`> ` 的尾随空格留给下一轮的行缓冲（空格开头不影响行内容）
        buf = buf.slice(gt + 1);
        sink({ kind: 'prompt' });
        continue;
      }
      if (nl === buf.length) {
        // 只剩 `>` 但不在行首（行中间的 `>`）：正常等行尾，不产出
        return;
      }
      emitLine(buf.slice(0, nl));
      buf = buf.slice(nl + nlLen);
    }
  };

  /** 缓冲起始是否紧跟一个提示符 `>`（前面只允许空白） */
  function leadingPromptIndex(s: string): number {
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === ' ' || c === '\t') continue;
      return c === AT_PROMPT_CHAR ? i : -1;
    }
    return -1;
  }

  return { feed };
}
