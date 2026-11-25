/**
 * atEngine：AT 命令状态机（S1-2）。传输与计时器全部注入——本文件不 import
 * serialport/不碰真实端口，单测用假件驱动。
 *
 * 状态：idle → cmd-await（命令上链等终结）→ prompt（收到 `>` 等 payload）
 * → payload-wait（payload+Ctrl-Z 已写，等 +CMGS/OK/ERROR）→ idle；
 * 另有两条特殊态：
 *  - aborting（RING 紧急车道写 ESC 后的隔离：等 modem 对被中止命令的最终应答）；
 *  - needs-reinit（命令超时/串口写读失败：串口流不可信，必须上层 close+reopen+
 *    replay 初始化后调 reset()）。
 *
 * 硬契约：
 *  - 单飞：任一时刻只有一条命令在链上，其余排队；
 *  - 每条命令 expect/terminator/timeout 齐备，一次结算（Promise resolve 恰好一次）；
 *  - prompt 态禁止普通命令上链（队列暂停，命令本身不报错——它只是等）；
 *  - RING 紧急车道：onIncomingCall 立即派发；若当前有「已写 payload 未提交」的
 *    CMGS，写 ESC(0x1B) 中止、经 onDraftAborted 把草稿交回上层，然后**保留 active
 *    进入 aborting 隔离态**。modem 对 ESC 的最终应答（OK/ERROR/+CME/+CMS）属于被
 *    中止的命令，由它消费并丢弃；隔离结束前禁止 pump——否则这条应答会被下一条
 *    命令（如 ATA）当成自己的结果，整条命令流错位（P0-2）。隔离窗口到期仍无应答
 *    则按 aborted 结算并解除隔离（队列不能永挂）。
 *  - 命令超时 = 串口流不可信：超时命令按 timeout 结算，排队命令一律 rejected，
 *    引擎进入 needs-reinit 并停止 pump；迟到响应落进无 active 的流被丢弃，绝不
 *    结算下一条命令。上层收到 onNeedsReinit 后 close+reopen+replay，再 reset()（P0-3）。
 *  - 所有 transport.write 经 safeWrite：同步抛错按传输失效处理，异常绝不抛回
 *    传输读回调（P2-10）。
 *  - URC（atLines 已分类）永不终结命令；但主动查询（AT+CREG?/AT+CEREG?/AT+CLCC）
 *    的 URC 形态结果行属于该命令的响应行、也不算 URC 事件（P2-3）。
 */
import { createAtLineParser } from './atLines.js';
import type { AtEvent, ClccRecord } from './atLines.js';
import type { UrcName } from './constants.js';
import {
  AT_ABORT_ISOLATION_TIMEOUT_MS,
  AT_CMGS_TIMEOUT_MS,
  AT_CTRL_Z,
  AT_DEFAULT_TIMEOUT_MS,
  AT_ESC,
  AT_FINAL_OK,
  AT_FINAL_ERROR,
  AT_ERROR_PREFIX_CME,
  AT_ERROR_PREFIX_CMS,
} from './constants.js';

/** 注入的字节传输层（serialport 或测试假件） */
export interface AtTransport {
  write(buf: Uint8Array): void;
  close(): void;
  onData(cb: (chunk: Uint8Array) => void): void;
  onError(cb: (err: Error) => void): void;
}

/** 注入的计时器（真实实现 = setTimeout/clearTimeout + Date.now） */
export interface AtTimer {
  now(): number;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

export type CommandStatus = 'ok' | 'error' | 'timeout' | 'aborted' | 'io-error' | 'rejected';

export interface AtCommandResult {
  status: CommandStatus;
  /** 非 URC 的响应信息行（不含回显、不含终结符行） */
  lines: string[];
  /** +CME ERROR: n → "CME:n"；+CMS ERROR: n → "CMS:n"；裸 ERROR → "ERROR" */
  errorCode?: string;
  /** 命中的自定义 terminator 前缀（诊断用；不改变结算时机，见 CommandOptions.terminators） */
  matchedTerminators?: string[];
}

export interface CommandOptions {
  /** 缺省：普通命令 AT_DEFAULT_TIMEOUT_MS(5s)，带 payload 的提交类 AT_CMGS_TIMEOUT_MS(30s) */
  timeoutMs?: number;
  /** CMGS 类：等 `>` 后要写的 payload 字节（引擎自动追加 Ctrl-Z） */
  payload?: Uint8Array;
  /**
   * 声明「期望出现的中间结果行前缀」（如 CMGS 的 `+CMGS:`）。
   *
   * **绝不在命中行上提前结算**：CMGS 的 `+CMGS: <mr>` 之后 modem 还会发最终
   * `OK`；若在中间行就结算并 pump 下一条命令，那条 `OK` 会被下一条命令当成
   * 自己的终结符，整条流从此错位（serial desync，真机常见事故）。
   * 命中前缀只记入 `matchedTerminators` 供上层断言，最终态仍由 OK/ERROR 决定。
   */
  terminators?: string[];
}

export interface UrcEvent {
  urc: UrcName;
  text: string;
  fields?: { number?: string };
  clcc?: ClccRecord | null;
}

/** 引擎失效原因：上层据此决定重开串口并重放初始化 */
export interface NeedsReinitInfo {
  reason: 'command-timeout' | 'transport-error';
  /** 触发失效的命令字面（无在途命令时缺省） */
  cmd?: string;
  /** 传输错误信息（reason='transport-error' 时） */
  error?: string;
}

export interface AtEngineOptions {
  transport: AtTransport;
  timer: AtTimer;
  onUrc?: (e: UrcEvent) => void;
  /** RING 紧急车道：来电事件立即触发（不必等命令结算） */
  onIncomingCall?: () => void;
  /** 未提交 payload 被 ESC 中止时把草稿交回（上层可重发/落盘） */
  onDraftAborted?: (draft: Uint8Array) => void;
  /**
   * 引擎失效（命令超时/传输损坏）通知：上层应 close+reopen+replay 初始化，
   * 完成后调用 `reset()` 解除 needs-reinit。失效期间新命令一律 rejected。
   */
  onNeedsReinit?: (info: NeedsReinitInfo) => void;
  /** ESC 隔离窗口（缺省 AT_ABORT_ISOLATION_TIMEOUT_MS）；主要供测试缩短 */
  abortIsolationTimeoutMs?: number;
}

export type EngineStateName =
  | 'idle'
  | 'cmd-await'
  | 'prompt'
  | 'payload-wait'
  /** ESC 已写、等 modem 对被中止命令的最终应答；此间禁止泵队列（P0-2） */
  | 'aborting'
  /** 命令超时/串口损坏：串口流不可信，须 close+reopen+replay 后 reset()（P0-3） */
  | 'needs-reinit';

export interface AtEngine {
  command(cmd: string, opts?: CommandOptions): Promise<AtCommandResult>;
  /** 当前状态（诊断用） */
  state(): EngineStateName;
  /**
   * 解除 needs-reinit。**只能**在设备 close+reopen+初始化重放完成后调用；
   * 其它状态下调用是 no-op（防止误清在途命令）。
   */
  reset(): void;
}

interface Pending {
  cmd: string;
  opts: CommandOptions;
  lines: string[];
  matchedTerminators: string[];
  /** payload 已写但还没见到 +CMGS（未提交） */
  payloadWritten: boolean;
  payloadCommitted: boolean;
  timerId: number | null;
  resolve: (r: AtCommandResult) => void;
  settled: boolean;
}

/**
 * 主动查询命令与其「URC 形态结果行」的对应表（P2-3）。
 * +CREG/+CEREG/+CLCC 平时是 URC，但作为查询应答时属于该命令的响应行。
 */
const QUERY_URC_MATCH: ReadonlyArray<{ urc: UrcName; commands: readonly string[] }> = [
  { urc: 'CREG', commands: ['AT+CREG?'] },
  { urc: 'CEREG', commands: ['AT+CEREG?'] },
  { urc: 'CLCC', commands: ['AT+CLCC', 'AT+CLCC?'] },
];

export function createAtEngine(options: AtEngineOptions): AtEngine {
  const { transport, timer } = options;
  const queue: Pending[] = [];
  let active: Pending | null = null;
  let state: EngineStateName = 'idle';

  const enc = new TextEncoder();

  /** 是否 active 命令主动查询出来的 URC 形态结果行（P2-3） */
  function isSolicitedQueryResponse(urc: UrcName): boolean {
    const p = active;
    if (!p) return false;
    const cmd = p.cmd.trim().toUpperCase();
    const rule = QUERY_URC_MATCH.find((r) => r.urc === urc);
    return rule ? rule.commands.includes(cmd) : false;
  }

  const parser = createAtLineParser((e: AtEvent) => {
    if (e.kind === 'prompt') {
      onPrompt();
      return;
    }
    if (e.kind === 'urc') {
      // 主动查询的应答属于命令结果，不是 URC 事件（P2-3）
      if (isSolicitedQueryResponse(e.urc)) return;
      const ev: UrcEvent = { urc: e.urc, text: e.text, fields: e.fields, clcc: e.clcc };
      options.onUrc?.(ev);
      if (e.urc === 'RING') {
        options.onIncomingCall?.();
        abortUncommittedPayloadForRing();
      }
      return; // URC 永不进命令响应行、永不终结命令
    }
    // line
    if (e.urc && !isSolicitedQueryResponse(e.urc)) return; // URC 行不进命令响应行（分类在 atLines 单源）
    if (active) onLine(e.text);
  });

  transport.onData((chunk) => parser.feed(chunk));
  transport.onError((err) => {
    // 端口坏了：在途命令 io-error、排队命令 rejected、进入 needs-reinit（不能再往坏端口写）
    const p = active;
    active = null;
    if (p) {
      finish(p, { status: 'io-error', lines: p.lines, errorCode: err.message, matchedTerminators: p.matchedTerminators });
    }
    enterNeedsReinit('transport-error', p?.cmd, err.message);
  });

  function command(cmd: string, opts: CommandOptions = {}): Promise<AtCommandResult> {
    return new Promise<AtCommandResult>((resolve) => {
      // 串口流不可信：拒绝而不是排队——重开后按序补发由上层与新队列决定
      if (state === 'needs-reinit') {
        resolve({ status: 'rejected', lines: [], errorCode: 'NEEDS-REINIT' });
        return;
      }
      const p: Pending = {
        cmd,
        opts,
        lines: [],
        matchedTerminators: [],
        payloadWritten: false,
        payloadCommitted: false,
        timerId: null,
        resolve,
        settled: false,
      };
      queue.push(p);
      pump();
    });
  }

  function pump() {
    if (active || state !== 'idle') return;
    const next = queue.shift();
    if (!next) return;
    active = next;
    state = 'cmd-await';
    if (!safeWrite(enc.encode(next.cmd + '\r'))) return; // 写失败已在 safeWrite 内结算并失效
    const ms = next.opts.timeoutMs ?? (next.opts.payload ? AT_CMGS_TIMEOUT_MS : AT_DEFAULT_TIMEOUT_MS);
    next.timerId = timer.setTimeout(() => onCommandTimeout(next), ms);
  }

  function onCommandTimeout(p: Pending) {
    if (active !== p || p.settled) return;
    active = null;
    finish(p, { status: 'timeout', lines: p.lines, matchedTerminators: p.matchedTerminators });
    // 串口流不可信：迟到的 +CSQ/OK 随时会到，继续泵会被当成下一条命令的结果（P0-3）
    enterNeedsReinit('command-timeout', p.cmd);
  }

  function onPrompt() {
    const p = active;
    if (!p) {
      // 无命令时的裸 `>`（异常）：payload 无处去，保守起见不写任何东西
      return;
    }
    // 隔离/失效态不接受 prompt：aborting 时 payload 已中止，needs-reinit 无 active
    if (state !== 'cmd-await' && state !== 'prompt') return;
    // 重复 prompt（如 modem 重发提示符）不能把 payload 再写一遍
    if (p.payloadWritten) return;
    state = 'prompt';
    // prompt 态：payload 直接 raw write + Ctrl-Z
    if (!p.opts.payload) return; // 无 payload 的命令停在 prompt 态等下一行（罕见；按超时兜底）
    if (!safeWrite(p.opts.payload)) return;
    if (!safeWrite(new Uint8Array([AT_CTRL_Z]))) return;
    p.payloadWritten = true;
    state = 'payload-wait';
  }

  /** 行是否终结当前命令（只用标准最终结果码；URC 永远不会走到这里） */
  function finalStatusOf(line: string): { final: boolean; status: CommandStatus; errorCode?: string } {
    if (line === AT_FINAL_OK) return { final: true, status: 'ok' };
    if (line === AT_FINAL_ERROR) return { final: true, status: 'error', errorCode: 'ERROR' };
    if (line.startsWith(AT_ERROR_PREFIX_CME)) {
      return { final: true, status: 'error', errorCode: 'CME:' + line.slice(AT_ERROR_PREFIX_CME.length).trim() };
    }
    if (line.startsWith(AT_ERROR_PREFIX_CMS)) {
      return { final: true, status: 'error', errorCode: 'CMS:' + line.slice(AT_ERROR_PREFIX_CMS.length).trim() };
    }
    return { final: false, status: 'ok' };
  }

  function onLine(line: string) {
    const p = active;
    if (!p) return;
    // 回显行（与命令字面相等）跳过，不计入响应
    if (line === p.cmd) return;
    const t = finalStatusOf(line);
    if (state === 'aborting') {
      // ESC 隔离：唯一有意义的是 modem 对被中止命令的最终应答——消费并丢弃（P0-2）
      if (t.final) {
        settleActive({ status: 'aborted', lines: p.lines, matchedTerminators: p.matchedTerminators });
      } else {
        p.lines.push(line); // 残余信息行只作诊断，不推进状态
      }
      return;
    }
    if (t.final) {
      settleActive({ status: t.status, lines: p.lines, errorCode: t.errorCode, matchedTerminators: p.matchedTerminators });
      return;
    }
    // 信息行：+CMGS: n 表示 payload 已提交
    if (line.startsWith('+CMGS:')) p.payloadCommitted = true;
    p.lines.push(line);
    // 自定义 terminator 前缀只做诊断记录，绝不提前结算（防串流，见 CommandOptions 注释）
    for (const term of p.opts.terminators ?? []) {
      if (line.startsWith(term) && !p.matchedTerminators.includes(term)) p.matchedTerminators.push(term);
    }
  }

  /** 只结算 Promise（一次），不碰状态/队列 */
  function finish(p: Pending, r: AtCommandResult) {
    if (p.settled) return;
    p.settled = true;
    if (p.timerId !== null) timer.clearTimeout(p.timerId);
    p.resolve(r);
  }

  /** 结算当前在途命令、复位状态、放行队列 */
  function settleActive(r: AtCommandResult) {
    const p = active;
    if (!p) return;
    active = null;
    state = 'idle';
    finish(p, r);
    pump();
  }

  /**
   * 进入失效态：排队命令一律 rejected（它们从未上链），并通知上层重开。
   * 调用方必须已把 active 结算并清空。
   */
  function enterNeedsReinit(reason: NeedsReinitInfo['reason'], cmd?: string, error?: string) {
    state = 'needs-reinit';
    for (const q of queue.splice(0)) {
      finish(q, { status: 'rejected', lines: q.lines, errorCode: 'NEEDS-REINIT', matchedTerminators: q.matchedTerminators });
    }
    options.onNeedsReinit?.({ reason, cmd, error });
  }

  /**
   * 所有串口写都经此：serialport 在端口拔出等场景可能同步抛错，异常绝不能
   * 穿过 transport 的读回调（那会打断 modem 数据泵并让命令悬挂，P2-10）。
   */
  function safeWrite(buf: Uint8Array): boolean {
    try {
      transport.write(buf);
      return true;
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      const p = active;
      active = null;
      if (p) {
        finish(p, { status: 'io-error', lines: p.lines, errorCode: err.message, matchedTerminators: p.matchedTerminators });
      }
      enterNeedsReinit('transport-error', p?.cmd, err.message);
      return false;
    }
  }

  /** RING 紧急车道：未提交 payload → ESC + 草稿回调 + aborting 隔离（P0-2） */
  function abortUncommittedPayloadForRing() {
    const p = active;
    if (!p || !p.payloadWritten || p.payloadCommitted) return;
    if (state !== 'payload-wait') return; // 已在隔离/失效态，不重复写 ESC
    if (!safeWrite(new Uint8Array([AT_ESC]))) return;
    // 保留 active 进入隔离：ESC 的最终应答必须由它消费，期间禁止 pump
    state = 'aborting';
    if (p.timerId !== null) timer.clearTimeout(p.timerId);
    p.timerId = timer.setTimeout(() => {
      if (active !== p || state !== 'aborting' || p.settled) return;
      // 应答永不出现：按 aborted 结算解除隔离（队列不能永挂）；errorCode 供诊断
      settleActive({
        status: 'aborted',
        lines: p.lines,
        errorCode: 'ABORT-ISOLATION-TIMEOUT',
        matchedTerminators: p.matchedTerminators,
      });
    }, options.abortIsolationTimeoutMs ?? AT_ABORT_ISOLATION_TIMEOUT_MS);
    if (p.opts.payload) options.onDraftAborted?.(p.opts.payload);
  }

  function reset() {
    if (state !== 'needs-reinit') return; // 只解失效态，绝不误清在途命令
    state = 'idle';
    pump();
  }

  return { command, state: () => state, reset };
}