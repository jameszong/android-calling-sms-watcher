/**
 * 采集会话日志（D7-5，2026-09-23 生产事故 id=21 衍生机）。
 *
 * 事故复盘：228s 通话只录到 0.77s，定位完全依赖设备侧 logcat（滚动即丢）；
 * scrcpy 的 stderr 在生产链路里只进 `console.log`（用户看不见、进程死了即蒸发），
 * 采集侧自身时间线全盲。本模块把一次采集会话的关键事件**逐条落盘**到录音目录，
 * 供事后取证（以及 D7-6 的失败原因兜底）。
 *
 * 三条设计纪律：
 *  1. **旁路记账，绝不影响采集**：写入走注入的 `open/write/close`（生产=`fs.openSync` +
 *     `fs.writeSync`，逐事件落 OS，崩溃存活优先——事故场景恰恰是 collector 早死）；
 *     任何写失败一律吞掉并记内存计数，**永不 throw** 进采集热路径（24.2s 扫描事故先例：
 *     热路径上的一切开销都要过堂）。事件量级：每会话十几条生命周期事件 + scrcpy stderr
 *     稀疏行，无逐包写入。任务 I 起**保持 fd**（原为每事件 appendFileSync 三次 syscall），
 *     因此 close 责任明确：finalize 的 finally 关（唯一收口点），一次性写入点用完即关。
 *  2. **零 PII**：事件只含设备 serial、时间戳、整数/布尔/枚举数值；scrcpy stderr 逐行
 *     入日志前一律过 `sanitizeRunnerLine` 剥离文件系统路径（录音路径含用户目录与
 *     设备名，属可剥的旁证，剥掉不影响「cleaning up handlers」类退出前兆的可见性）。
 *     文件名只含**录音行 id**（数字），永不含号码——录音改名（applyNumberRename）
 *     不影响日志路径，清理侧可由 raw_path 目录 + id 唯一重导出。
 *  3. **零双记账**：包统计小结（wallSec/packetSec/voicedSec）直接引用 finalize 已构建的
 *     `integrity` 同一份数字，不另立第二套账。
 *
 * 生命周期：日志随录音目录共存亡——`purgeExpiredRaw` 清理到期原始件时**同批删除**
 * 本文件（路径推导唯一出处 = `sessionLogPathNear`），`deleteCallRecording` 同理。
 */
import path from 'node:path';
import type { ScrcpySource } from './paths';

/** 与录音命名族同目录：`采集日志-<录音id>.jsonl`（JSONL＝结构化事件流，一行一事件） */
export function sessionLogFileName(id: number): string {
  return `采集日志-${id}.jsonl`;
}

/**
 * 由录音主档/原始件路径重导出日志路径（纯函数，**清理判定的单一出处**）：
 * 日志与它们同目录、名字只挂行 id——号码回填改名移动 wav 也不影响推导。
 */
export function sessionLogPathNear(录音件路径: string, id: number): string {
  return path.join(path.dirname(录音件路径), sessionLogFileName(id));
}

/* ============================ 事件形状（序列化器零 IO 可单测） ============================ */

/** 采集路别：far＝下行主路（对方），mic＝上行兜底路（我方，仅 uplinkMode=mic-fallback） */
export type SessionLeg = 'far' | 'mic';

type EvBase = { ts: number };

export type SessionLogEvent =
  /** 会话建档：起录行已插入，采集参数快照（scrcpy 解析级别=paths.ts 四级） */
  | (EvBase & { type: 'session-start'; id: number; serial: string; preArm: boolean; dialing: boolean; exeSource: ScrcpySource })
  /** 一路采集进程已起并确认产字节 */
  | (EvBase & { type: 'leg-start'; leg: SessionLeg; attempt: number; pid: number; scid: string; deviceScid: string | null; source: string; conflictSuspect: boolean })
  /** 一路采集起不来（重试用尽）；error 为既有降级文案（不含路径/号码） */
  | (EvBase & { type: 'leg-failed'; leg: SessionLeg; attempts: number; error: string })
  /** 预启动转正（RINGING→OFFHOOK，真接通） */
  | (EvBase & { type: 'promote' })
  /** 第二路来电/呼叫等待计数（数值，来自 dumpsys 统计；状态机跃迁分支无数值时记 null） */
  | (EvBase & { type: 'multi-call'; offhook: number | null; ringing: number | null })
  /** scrcpyRunner 回调行（stderr 与自检诊断），已过 sanitizeRunnerLine */
  | (EvBase & { type: 'runner-line'; leg: SessionLeg; line: string })
  /** 一路采集的停止结果：退出原因（graceful/exitedEarly）+ 子进程退出码/信号（可得时） */
  | (EvBase & { type: 'leg-stop'; leg: SessionLeg; graceful: boolean; exitedEarly: boolean; exitCode: number | null; exitSignal: string | null; error?: string })
  /** 封存开始（reason=idle|shutdown|disabled|device-gone） */
  | (EvBase & { type: 'finalize'; reason: string })
  /**
   * 包统计小结：**引用 integrity_json 同一份数字**（零双记账）。
   * 只有走完测量管线才有；失败/空产物分支以 leg-stop + error 记账。
   */
  | (EvBase & { type: 'summary'; reason: string; wallSec: number; packetSec: number; voicedSec: number; truncated: boolean; ungracefulStop: boolean; collectorDiedEarly: boolean; repaired: boolean; coverage: string; verdict: string })
  /** 上次崩溃遗留行的启动修复（boot repairRow 成功升级可播） */
  | (EvBase & { type: 'boot-repair' })
  /* ---------- D7-6 断连重启事件（零 PII：只有枚举/整数/随机 scid，路径与号码不入） ---------- */
  /**
   * 采集变盲（250ms 轮询首次观测到）：device-lost＝adb 读不到通话态（USB 断连），
   * collector-dead＝设备在但采集子进程已没了。此刻**只标记不封存**——
   * 瞬断自愈（设备与采集器都回来了）就只是虚惊，一次冷启动代价都不该付。
   */
  | (EvBase & { type: 'capture-blind'; reason: 'device-lost' | 'collector-dead'; pid: number | null })
  /** 虚惊自愈：变盲后又观测到设备可达且采集器存活，撤销重启计划（时长入 gapMs） */
  | (EvBase & { type: 'blind-cleared'; gapMs: number })
  /** 一段被定格封存（重启前或终封时）；bytes=0＝该路无产出（对应账本行 rawPath=null） */
  | (EvBase & { type: 'segment-sealed'; index: number; leg: SessionLeg; endReason: string; packetSec: number; bytes: number })
  /** 一次重启尝试开始（attempt 从 1 计，max 见 callAudioService.RESTART_MAX_ATTEMPTS） */
  | (EvBase & { type: 'restart-attempt'; attempt: number; max: number })
  /** 重启成功：新一路已在产字节，segment=新段号，gapMs=本处观测到的采集盲区时长 */
  | (EvBase & { type: 'restart-ok'; segment: number; pid: number; scid: string; deviceScid: string | null; gapMs: number })
  /** 重启失败（起不来/静默失败）；error 已过 sanitizeRunnerLine */
  | (EvBase & { type: 'restart-failed'; attempt: number; error: string })
  /** 本通话重启额度用尽：此后只记断连不再重启（防无限循环），等挂断正常封存 */
  | (EvBase & { type: 'restart-given-up'; attempts: number })
  /** 其它错误旁录（封存管线抛错等）；message 来自 Error.message，可能含路径→过 sanitize。
   *  where 取值之一 `'seal-write'`＝定格落盘失败（字节有效但写不出去，tmp 保留作现场，见 sealSegmentLocked）。 */
  | (EvBase & { type: 'error'; where: string; message: string })
  /** 事件数触顶后写入且只写一次，之后全部丢弃（防病态 stderr 循环刷爆磁盘） */
  | (EvBase & { type: 'log-truncated'; cap: number });

/** 写日志时不必手填 ts（由 writer 注入时钟补齐）；对 union 逐成员分发去 ts */
type WithoutTs<T> = T extends { ts: number } ? Omit<T, 'ts'> : never;
export type SessionLogEventInput = WithoutTs<SessionLogEvent>;

/** 序列化：一行 JSONL（键序=字面量序，表驱动测试钉形状）。纯函数，零 IO。 */
export function serializeSessionEvent(ev: SessionLogEvent): string {
  return JSON.stringify(ev) + '\n';
}

/* ============================ stderr 行消毒（零 PII 防线） ============================ */

/** Windows 绝对路径（含盘符）与 POSIX 绝对路径整体替换为占位符 */
const WIN_PATH_RE = /[A-Za-z]:[\\/][^\s"'<>|]*/g;
const POSIX_PATH_RE = /(?:^|(?<=\s))\/(?:[^\s"'<>|]+\/)+[^\s"'<>|]*/g;
/** UNC 路径 \\host\share\... */
const UNC_PATH_RE = /\\\\[^\s"'<>|]+(?:\\[^\s"'<>|]*)*/g;

/**
 * scrcpy stderr / 诊断行入日志前的净化：剥离文件系统路径（录音全路径含用户目录、
 * 设备名与当时的文件基名），截断超长行。这是**纵深防御**——上游 tmpPath 基名本就
 * 是「未知号码」不含真号，但路径本身也不该进取证日志。
 * 注意：adb 设备 serial（scrcpy 会原样回显 `serial`）按派单契约**允许保留**。
 */
export function sanitizeRunnerLine(line: string, maxLen = 400): string {
  const s = String(line ?? '')
    .replace(UNC_PATH_RE, '[path]')
    .replace(WIN_PATH_RE, '[path]')
    .replace(POSIX_PATH_RE, (m) => (m.startsWith('/') ? '[path]' : m));
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

/* ============================ 写入器（append 注入，测试零真实 fs） ============================ */

/** 每会话事件上限：生命周期事件十几种 + stderr 稀疏行，2000 足够且病态可兜 */
export const SESSION_LOG_MAX_EVENTS = 2000;

export interface SessionLogWriter {
  /** 记一条事件。**任何情况下不抛**（写失败=内存计数，采集照常）。 */
  line(ev: SessionLogEventInput): void;
  /**
   * 关闭底层句柄（幂等）。**finalize / 设备断开时必须调用**，否则 fd 泄漏。
   * 调用后 line 变 no-op（会话已结束，不应再有事件）。
   */
  close(): void;
  /** 已写行数（含 log-truncated 那一行） */
  readonly written: number;
  /** 写失败次数（内存标记，供 getState/诊断面将来取用） */
  readonly failed: number;
  /** 是否已触顶（触顶后 line 变 no-op） */
  readonly capped: boolean;
}

export interface OpenSessionLogInput {
  filePath: string;
  /**
   * 打开追加句柄（生产=`fs.openSync(p,'a')`；测试=内存实现）。
   * **惰性打开**：首次 line 才 open，与被替换的 appendFileSync 建文件时机一致。
   */
  open: (p: string) => number;
  /** 写入已打开的句柄（生产=`fs.writeSync`）。抛错由 writer 吞。 */
  write: (fd: number, text: string) => void;
  /** 关闭句柄（生产=`fs.closeSync`）。抛错由 writer 吞。 */
  close: (fd: number) => void;
  now: () => number;
  maxEvents?: number;
}

/**
 * 打开（实为“附着”）一份会话日志：JSONL 逐事件写入，进程中途被杀也已落 OS——
 * 这正是事故场景（collector 早死）要的崩溃存活形态。
 *
 * 任务 I（2026-10-24）：由「每事件 appendFileSync」改为**保持 fd**。
 * 原写法每次事件开/写/关三个同步 syscall；会话内事件虽稀疏（十几条/通），
 * 但 scrcpy stderr 逐行旁录时会被放大。保持 fd 后每事件仅一次 write。
 * 代价是**必须有人负责关闭**：`finalize` 的 finally 调 `close()`（唯一收口点），
 * 一次性写入点（boot-repair）用完即关。
 */
export function openSessionLog(input: OpenSessionLogInput): SessionLogWriter {
  const cap = input.maxEvents ?? SESSION_LOG_MAX_EVENTS;
  let written = 0;
  let failed = 0;
  let capped = false;
  let logFd: number | null = null;
  let closed = false;
  const write = (ev: SessionLogEvent): void => {
    if (closed) return;
    try {
      if (logFd === null) logFd = input.open(input.filePath);
      input.write(logFd, serializeSessionEvent(ev));
      written += 1;
    } catch {
      failed += 1; // 吞错：日志故障绝不拖垮采集（宪法：旁路记账）
      // 打开失败或写失败（如句柄已失效）都要丢掉句柄，下次重新 open 而不是对所有事件空转
      if (logFd !== null) {
        try {
          input.close(logFd);
        } catch {
          /* 关闭失败无从补救，计数已体现 */
        }
        logFd = null;
      }
    }
  };
  return {
    line(raw: SessionLogEventInput): void {
      if (capped || closed) return;
      if (written >= cap) {
        capped = true;
        write({ ts: input.now(), type: 'log-truncated', cap });
        return;
      }
      write({ ...(raw as object), ts: input.now() } as SessionLogEvent);
    },
    close(): void {
      if (closed) return;
      closed = true;
      if (logFd !== null) {
        try {
          input.close(logFd);
        } catch {
          /* 关闭失败无可补救；句柄最终由进程退出回收 */
        }
        logFd = null;
      }
    },
    get written() {
      return written;
    },
    get failed() {
      return failed;
    },
    get capped() {
      return capped;
    },
  };
}
