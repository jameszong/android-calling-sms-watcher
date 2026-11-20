/**
 * 通话录音编排服务。
 *
 * 责任：
 *  1. 每设备一路采集（多手机是第一维度，绝不跨设备合并状态）；
 *  2. 轻量 500ms 通话态轮询把启动延迟压到 ≤0.5s（deviceMonitor 是 3s 轮询，会丢通话开头）；
 *  3. 封存管线：停止采集 → 修 WAV 头 → 主档 → 双份 sha256 → 入库 → 回填 calls → 入 ASR 队列；
 *  4. 进程重启恢复、原始件到期清理、可用性自检。
 *
 * 两条用真金白银换来的硬规则（docs/通话录音实测记录-2026-09-11.md）：
 *  - **未 finalized 的记录不得给出可播路径**：未回填长度的 WAV 会被播放器当 0 长度，
 *    表现为"录了但听不到"，对取证是事故级的；
 *  - **绝不用 stderr 文字判定录音失败**（scrcpy 缺图标时会打无害 ERROR），
 *    判据只有：产物是否存在 + RIFF 块链能否解析 + data 是否有字节。
 */
import {
  takeChildExit,
  tailOfChild,
  earlyExitDiag,
  isChildAlive as runnerIsChildAlive,
  type CaptureSession,
  type ProcRunner,
  type StopResult,
} from './scrcpyRunner';
import {
  openSessionLog,
  sanitizeRunnerLine,
  sessionLogPathNear,
  type SessionLeg,
  type SessionLogEventInput,
  type SessionLogWriter,
} from './sessionLog';
// P1 设备自适应：采集决策的纯函数唯一出处（resolveCaptureConfig）。服务读 profile 只走注入端口
// （零 DB 依赖纪律与 ⑩-0A readDeviceEnabledOverride 同款），本文件不 import KV。
import { resolveCaptureConfig, type AudioSource, type DeviceRecordingProfile, type ResolvedCaptureConfig } from './deviceProfile';
import { repairWav, toMasterWav, wavDurationSec, parseWav, describeCoverage, concatWavPcm, analyzeWavBuffer, type MasterResult } from './wavUtil';
import path from 'node:path';
import {
  buildRecordingPaths,
  baseFileName,
  masterPathOfPiece,
  micPathOf,
  segmentRawPath,
  segmentTmpPath,
  type RecordingPaths,
  type ScrcpyResolution,
} from './paths';
import { AsrQueue, resolveGating, type AsrProgressEvent } from './asrQueue';
import { applySettingsDefaults, parseCallTimeToMs } from '../db/callRecordingService';
import type {
  CallAudioSettings,
  CallRecordingIntegrity,
  CallRecordingRow,
  CallRecordingSegment,
  CallRecordingSegmentEndReason,
} from '../db/types';

/** 一路起完后等多久算“真的在产字节”（实测冷启动中位数 3377ms，留余量） */
const LEG_PRODUCE_WAIT_MS = 9000;

/**
 * L-A（老机型兼容）：直采不可用但 MIUI 系统录音导入（内部里程碑 M1）可用时的**唯一**诚实措辞。
 * 红线：绝不把「工具直采不可用」说成「录音完全不可用」——导入管线就在旁边干活。
 * 渲染层（L-C 另卡）若需展示此 reason，原样转发，不得另写一套。
 * L-C 评审 P1-2（2026-11-13）：用户可见文案**不带内部里程碑后缀**——「（M1）」曾挂在句尾，
 * 用户不知道 M1 是什么，只显得像半成品；里程碑信息留在注释与本文件历史里即可。
 */
export const CALL_AUDIO_UNSUPPORTED_MIUI_REASON = '工具直采不可用，已切换 MIUI 系统录音导入';

/**
 * 从 `dumpsys telephony.registry` 判断是否处于**去电 dialing**（已拨号、尚未接通）。
 * AOSP precise call state：foreground 1 = DIALING（去电建立中），2 = INCOMING。
 * 去电没有 RINGING 态，只能靠这个信号把起录时间从 OFFHOOK 提前到拨号瞬间，
 * 否则 scrcpy ≈3.4s 冷启动会直接吃掉通话开头。
 */
export function parseDialingActive(dump: string | null | undefined): boolean {
  if (!dump) return false;
  const re = /mForegroundCallState\s*[= ]\s*(\d)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(dump)) !== null) {
    if (m[1] === '1') return true;
  }
  return false;
}

export const CALL_STATE = { IDLE: 0, RINGING: 1, OFFHOOK: 2 } as const;

export interface CallCounts { max: CallState; ringing: number; offhook: number }

/**
 * 统计一份 dump 里各 subscription 的通话态数量。
 * 只看 max 会吞掉并存事实：SIM1 OFFHOOK(2) + SIM2 RINGING(1) 的 max 仍是 2，
 * 与上一拍相同 ⇒ noop，第二路来电既不标记也不告警（评审 P1-7）。
 */
export function parseCallCounts(dump: string | null | undefined): CallCounts {
  const out: CallCounts = { max: -1, ringing: 0, offhook: 0 };
  if (!dump) return out;
  for (const line of dump.split('\n')) {
    const m = /mCallState\s*[= ]\s*(\d)/.exec(line);
    if (!m) continue;
    const v = Number.parseInt(m[1], 10);
    if (v < 0 || v > 2) continue;
    if (v === 1) out.ringing++;
    if (v === 2) out.offhook++;
    if (v > (out.max === -1 ? -1 : out.max)) out.max = v as CallState;
  }
  return out;
}

/** 并存第二路：≥2 路通话中，或「一路通话中 + 一路振铃」（呼叫等待 / 双卡第二路来电） */
export function isMultiCall(c: CallCounts): boolean {
  return c.offhook >= 2 || (c.offhook >= 1 && c.ringing >= 1);
}
export type CallState = 0 | 1 | 2 | -1;

/** 看门狗：即使状态机漏了 IDLE 事件，进程也会自己退出（秒） */
export const CAPTURE_WATCHDOG_SEC = 4 * 3600;
/** 单路录音的最短可信长度（字节）：低于此认为没录到东西 */
export const MIN_RECORDING_BYTES = 44 + 1600;

/* ============================ 纯函数（单测覆盖） ============================ */

/**
 * 解析 `dumpsys telephony.registry` 里的通话态，取**最大值**
 * （双卡/多通话时每个 subscription 各有一行 mCallState，任一非 0 即为在用）。
 * 同时容忍 `mCallState=2` 与 `mCallState 2` 两种写法（部分 ROM/版本用空格）。
 */
export function parseCallStateMax(dump: string | null | undefined): CallState {
  if (!dump) return -1;
  let max = -1;
  for (const line of dump.split('\n')) {
    const m = /mCallState\s*[= ]\s*(\d)/.exec(line);
    if (!m) continue;
    const v = Number.parseInt(m[1], 10);
    if (v >= 0 && v <= 2) max = Math.max(max, v);
  }
  return max === -1 ? -1 : (max as CallState);
}

export interface Transition {
  kind: 'arm' | 'promote' | 'finalize' | 'multiCall' | 'noop';
  reason?: 'ringing' | 'offhook' | 'idle' | 'disabled' | 'no-change' | 'already-active';
  why?: string;
}

/**
 * 给定「上一次态 → 本次态」与当前是否已有采集路，决定动作。
 * 来电在 RINGING 就预启动（此时下行本就无声，不浪费内容，却能接住接通瞬间）。
 */
export function planTransitions(
  prev: CallState,
  next: CallState,
  opts: { enabled: boolean; hasActive: boolean; preArmed: boolean },
): Transition {
  if (!opts.enabled) return { kind: 'noop', reason: 'disabled', why: '功能未开启' };
  if (next === -1 || next === prev) return { kind: 'noop', reason: 'no-change' };
  if (next === CALL_STATE.IDLE) {
    return opts.hasActive ? { kind: 'finalize', reason: 'idle' } : { kind: 'noop', reason: 'no-change' };
  }
  if (!opts.hasActive) {
    return {
      kind: 'arm',
      reason: next === CALL_STATE.RINGING ? 'ringing' : 'offhook',
    };
  }
  // 已在录：2 表示预启动后真正接通；再出现 RINGING 说明有第二路（呼叫等待/三方）
  if (next === CALL_STATE.OFFHOOK && opts.preArmed) return { kind: 'promote' };
  if (next === CALL_STATE.RINGING) {
    return { kind: 'multiCall', why: '同一设备出现第二路来电（呼叫等待/三方）' };
  }
  return { kind: 'noop', reason: 'already-active' };
}

/* ============================ D7-6 断连重启（纯函数，单测覆盖） ============================ */

/**
 * 一次通话内自动重启采集的**总上限**（计划文档 §6 D7-6 基线 7「失败不无限循环」）。
 * 实测 scrcpy 冷启动 ≈3.4s、一路起不来最多烧 9s（LEG_PRODUCE_WAIT_MS），
 * 3 次已经把「USB 反复抖动但通话还在」救回来了；再多就是拿额度换幻觉。
 *
 * 常量定义已迁至 spliceDisplay.ts（纯函数模块，渲染层可安全导入）；
 * 本文件从此处 re-export 以保持内部引用不变。
 */
import { RESTART_MAX_ATTEMPTS } from './spliceDisplay';
export { RESTART_MAX_ATTEMPTS };

/**
 * 区分「真断连」与「adb 抖动虚惊」的最短确认盲区（ms）。
 * 只有「设备回来、但采集器**还活着**」这一情形才需要它：250ms 轮询偶发读不到通话态
 * （dumpsys 抢不到 adb、瞬时超时）不该付 3.4s 冷启动代价，盲区持续 < 本阈值 ⇒ 撤销（clear-blind）。
 * **采集器已死（childDead）绕过本阈值立即重启**——那是真没了，等越久丢越多（id=21 就是这种）。
 */
export const GAP_CONFIRM_MS = 800;

/**
 * 两次重启尝试之间的**显式最小间隔**（ms，基线 7「有限重试 + 退避」的退避下限）。
 * 与 LEG_PRODUCE_WAIT_MS(9s) 的关系是互补而非重复：慢失败路径（起了进程但 9s 内不产字节）
 * 由 9s 等待天然错峰，本下限对它是 no-op；但**立即失败路径**（如 resolveExe 找不到 exe、
 * scrcpy 秒退）没有这段等待，250ms 一拍会在 ~750ms 内烧光 3 次额度——那既无救回价值（环境没变），
 * 又把 give-up 提前到通话刚开始。故派发 restart 前服务侧强制 ≥ 本间隔。取 2000ms：
 * 明显大于轮询拍、小于一次完整冷启动+产字节确认的总时长，退避期间保持盲区（下拍重判）。
 */
export const RESTART_MIN_INTERVAL_MS = 2000;

export interface CollectorWatchInput {
  /** 250ms 轮询读到了通话态（false＝adb 不可达，通常＝设备从总线上消失） */
  deviceReachable: boolean;
  /** 通话仍活跃（OFFHOOK 或 RINGING） */
  callActive: boolean;
  /** 采集子进程已不在（scrcpy 崩/隧道断自退；来自 scrcpyRunner 登记表，零新增轮询） */
  childDead: boolean;
  /** 已处于变盲区（本轮之前就已观测到断，尚未清除/尚未重启） */
  blind: boolean;
  /** 盲区已持续 ≥ GAP_CONFIRM_MS（仅 childAlive 的虚惊撤销判定用） */
  blindConfirmed: boolean;
  /** 一次重启正在进行中（并发闩：tick 与 onCallState 两路输入互斥用） */
  restarting: boolean;
  /** 还有重启额度 */
  attemptsLeft: boolean;
}

/**
 * 重启监视决策（每拍一次，纯判定；副作用全在服务侧）。语义（基线 7）：
 *  - **尚未标记**时设备不可达 或 采集器死 ⇒ `mark-blind`（只标记，不封存不冷启）；
 *  - 已标记但设备还没回来 ⇒ `none`（没得重启，继续等重连）；
 *  - 已标记、设备回来了、通话已挂断 ⇒ `none`（正常 finalize 封存＝「不重启、记断连」）；
 *  - 已标记、设备回来、通话还在：
 *      · 采集器**还活着**且盲区未过确认阈值 ⇒ `clear-blind`（adb 虚惊，撤销）；
 *      · 否则（采集器死了，或盲区已过阈值）⇒ 有额度 `restart`，没额度 `give-up`。
 */
export function planCollectorWatch(i: CollectorWatchInput): 'none' | 'mark-blind' | 'clear-blind' | 'restart' | 'give-up' {
  if (i.restarting) return 'none';
  if (!i.blind) {
    // 尚未标记：首次观测到「设备不可达 或 采集器死」才标盲
    return !i.deviceReachable || i.childDead ? 'mark-blind' : 'none';
  }
  // 已标记：设备还没回来只能等
  if (!i.deviceReachable) return 'none';
  // 回线了但通话已挂断 ⇒ 不重启（正常 finalize 封存＝「记断连」）
  if (!i.callActive) return 'none';
  // 回线 + 通话还在：判真断 vs 虚惊
  //   · 采集器已死 → 真没了，立即重启（不等阈值，越等丢越多；id=21 就是这种）
  //   · 采集器看着活着但盲区 ≥ 阈值 → 隧道半开在录空档，也重启
  //   · 采集器活着且盲区短暂 → adb 虚惊，撤销，绝不打断正常采集去冷启动
  const realGap = i.childDead || i.blindConfirmed;
  if (!realGap) return 'clear-blind';
  return i.attemptsLeft ? 'restart' : 'give-up';
}

const round1 = (x: number): number => Math.round(x * 10) / 10;

/**
 * 分段拼接账的唯一计算入口（纯函数，零 IO）：
 *  - `offsetSec[i]`＝前 i 段音频秒之和（**gap 不进入偏移**＝基线 1 推论：拼接件时基是
 *    音频位置，缺的那段墙钟根本不在文件里，所以偏移天然连续，播放面「时间跳变」由
 *    渲染层拿 segments[].legStartMs/endWallMs 呈现，音频本体无伪造静音）；
 *  - `gapSec`＝相邻段之间 (后段首包墙钟 − 前段定格墙钟) 之和（缺失总秒；
 *    任一侧缺时间戳的相邻对记 0，不猜）。
 */
export function computeSpliceLedger(segs: Array<Pick<CallRecordingSegment, 'packetSec' | 'legStartMs' | 'endWallMs'>>): {
  offsets: number[];
  gapSec: number;
} {
  const offsets: number[] = [];
  let acc = 0;
  for (const s of segs) {
    offsets.push(round1(acc));
    acc += s.packetSec;
  }
  let gapMs = 0;
  for (let k = 1; k < segs.length; k++) {
    const prev = segs[k - 1];
    const cur = segs[k];
    if (prev.endWallMs !== undefined && cur.legStartMs !== undefined) {
      gapMs += Math.max(0, cur.legStartMs - prev.endWallMs);
    }
  }
  return { offsets, gapSec: round1(gapMs / 1000) };
}

/** finalize 的 reason 串 → 末段 endReason 枚举（映射单点，渲染层不再自造词） */
export function segmentReasonFromFinalize(reason: string): CallRecordingSegmentEndReason {
  if (reason === 'shutdown') return 'shutdown';
  if (reason === 'disabled') return 'disabled';
  if (reason === 'device-gone') return 'device-gone';
  return 'call-end';
}

/** 由原始字节得到缺尾秒数与“是否真缺”，完全复用 repairWav 的判定（避免两处事实）。
 *  注意：ffmpeg 用 0xFFFFFFFF 表示“长度待定”，占位值不算缺尾。 */
export function rawLoss(raw: Buffer): { lostSec: number; truncated: boolean } {
  try {
    const r = repairWav(raw);
    return { lostSec: Math.round(r.lostSec * 10) / 10, truncated: r.truncated };
  } catch {
    return { lostSec: 0, truncated: true };
  }
}

/** 只有这些状态才允许把文件路径交给 UI 播放 */
const PLAYABLE_STATUS = new Set(['finalized', 'ready']);

export function isPlayable(row: Pick<CallRecordingRow, 'status' | 'keep_decision' | 'master_path'>): boolean {
  return PLAYABLE_STATUS.has(row.status) && row.keep_decision !== 0 && !!row.master_path;
}

/**
 * 自动路径要不要把这条送云端转写（Q6=A）。返回状态与原因；**手动点「转写」不受此限制**。
 * 分工是刻意的：自动化必须保守（未接通/彩铃/留言音不值得花额度，也不该在列表里
 * 留下一条看起来像“转写成功”的幻觉文本），而人明确表达的意图一律照办。
 */
export function autoAsrDecision(input: {
  allowed: boolean;                 // 三重门禁（enabled + 合规确认 + key）
  billDurationSec?: number | null;  // 话单时长，0 = 未接通
  noConnect?: boolean;              // 整程从未 promote 到 OFFHOOK
}): { status: 'queued' | 'skipped'; reason: string } {
  if (!input.allowed) return { status: 'skipped', reason: '' };
  if (input.noConnect) {
    return { status: 'skipped', reason: '未接通（整程未进入通话）：不自动送云端转写，需要文本可在列表点「转写」' };
  }
  if (input.billDurationSec === 0) {
    return { status: 'skipped', reason: '话单时长 0 秒（未接通/秒挂）：不自动送云端转写，需要文本可在列表点「转写」' };
  }
  return { status: 'queued', reason: '' };
}

/* ============================ 依赖注入面 ============================ */

export interface ActiveInfo {
  serial: string;
  recordingId: number;
  startedAt: number;
  preArmed: boolean;
  source: string;
  outPath: string;
  conflictSuspect: boolean;
  /** D7-6：本通话已定格的分段数（0=正常单段在采） */
  sealedSegments: number;
  /** D7-6：已发起过的自动重启次数 */
  restartAttempts: number;
  /** D7-6：当前是否处于变盲区（设备不可达或采集器已死，等重连） */
  blind: boolean;
  /**
   * D7-6（F-5）：本通**重启额度已尽、不会再重试**＝盲区中且已用满 RESTART_MAX_ATTEMPTS。
   * 由既有两字段**纯派生**（watchCollector/planCollectorWatch 决策逻辑零改动）：额度只增不减，
   * 故本通一旦为真即恒真（直到封存）。
   * 之所以不用 giveUpLogged：那是**日志/事件幂等旗**，只在「某一拍真的判出 give-up」后才置位，
   * 且 restart-ok 时复位——于是「第 3 次重启刚成功、随即又断且设备没再回来」这段里它会留在 false，
   * 渲染层就会继续承诺「等待设备重连」（而重连时已无额度可用＝实不会再重启）。派生判定无此窗口。
   * 渲染层据此把盲区文案收敛为「额度已用尽、不再重试」；上限常量**不得**复制到渲染层。
   */
  giveUp: boolean;
}

export type CallAudioEvent =
  | ({ type: 'capturing'; id: number; serial: string; startedAt: number; source: string; conflictSuspect: boolean } & Partial<Record<string, unknown>>)
  | { type: 'finalized'; id: number; serial: string; masterPath: string | null; capturedSec: number; truncated: boolean;
      /** D7-6：主档为拼接件时随事件附带的三键（单段录音全缺省）。**契约已发、不删**。
       *  Q-1 纠偏（原注「免渲染层再拉行」与实况不符）：当前拼接徽标走**行回读**——store 收到
       *  finalized 后 refresh 重读该行，徽标由 row.integrity_json → spliceDisplay.parseSpliceLedger 生成，
       *  故三键眼下**无渲染层消费者**。保留是留给后续「事件即时性」消费（省一次回读），
       *  而**不是当下的权威读面**：权威读面恒为行数据（integrity_json 单点）。 */
      splice?: boolean; segmentCount?: number; gapSec?: number }
  | { type: 'capture-failed'; id: number | null; serial: string; error: string }
  | { type: 'unavailable'; serial: string; error: string }
  /** D7-6：采集变盲首观测（服务侧只标记，等重连再决定重启/封存） */
  | { type: 'capture-blind'; id: number; serial: string; reason: 'device-lost' | 'collector-dead' }
  /** D7-6：一次自动重启的结局（ok=false 时 segment 仍为下一段号，attemptsLeft 供 UI 显示剩余额度） */
  | { type: 'capture-restart'; id: number; serial: string; segment: number; ok: boolean; attemptsLeft: number }
  /**
   * L-A（老机型兼容）：能力判定「本机不支持通话音频直采」⇒ 本通电话开采前就地放弃
   *（不插行、不起 scrcpy、不白等 9s）。每 serial 每服务生命周期只发一次；
   * reason 必须诚实——MIUI 系统录音导入可用时绝不写成「录音完全不可用」。
   */
  | { type: 'unsupported'; serial: string; reason: string }
  | AsrProgressEvent;

/** 话单提示的复用窗口：超过这个时间的 IDLE 话单不再往新行上试挂 */
const LINK_REUSE_MS = 10 * 60_000;
/** 每设备最多缓存多少条待会合话单提示（FIFO 上限，防无界增长） */
const PENDING_HINT_MAX = 8;

/**
 * 把 hint 下标按「与本采集行 call_start_ms 的 |Δ|」升序排（时间不可解的排最后但不丢）。
 * 只决定**尝试顺序**；真正的容差门禁仍在 findCallIdNear/pickNearestCall，超窗的 hint
 * 会被那边拒掉，本函数不代替它作判（评审 P1-2）。
 */
export function orderHintsByDelta(
  hints: Array<{ time?: string | null }>,
  callStartMs: number,
): number[] {
  return hints
    .map((h, i) => {
      const at = parseCallTimeToMs(h?.time ?? null);
      const delta =
        at === null || !Number.isFinite(callStartMs)
          ? Number.POSITIVE_INFINITY
          : Math.abs(at - callStartMs);
      return { i, delta };
    })
    .sort((a, b) => a.delta - b.delta)
    .map((x) => x.i);
}

export interface CallAudioDbPort {
  insertCapturing(input: {
    device_serial: string;
    device_name?: string | null;
    phone_number_owner?: string | null;
    sim_slot?: number | null;
    number?: string | null;
    contact_name?: string | null;
    direction?: string | null;
    call_start_ms: number;
    audio_source?: string | null;
    raw_path?: string | null;
    tmp_path?: string | null;
    integrity?: CallRecordingIntegrity | null;
  }): number;
  finalizeRecording(
    id: number,
    patch: Record<string, unknown>,
  ): void;
  getCallRecording(id: number): CallRecordingRow | null;
  markAbortedOnBoot(): { markedAborted: number; ids: number[] };
  listAbortedForRepair(): Array<{ id: number; raw_path: string | null; device_serial: string; call_start_ms: number }>;
  findCallIdNear(args: {
    device_id?: string | null;
    number?: string | null;
    timeLike: string;
    android_id?: string | null;
    call_start_ms?: number | null;
    direction?: string | null;
    exclude_call_ids?: number[];
    tolerance_ms?: number;
  }): number | null;
  /** 已被其它采集行占用的话单 id（一条话单不得同时挂两条录音） */
  linkedCallIds(exceptRowId: number): number[];
  /** 匹配到的话单快照：回填字段只从这一行取 */
  getCallSnapshot(callId: number): {
    id: number;
    time: string | null;
    number: string | null;
    duration: string | null;
    direction: string | null;
    recording_file: string | null;
  } | null;
  /** 本设备上尚未关联话单的已封存行（会合重试用） */
  listUnlinkedForDevice(
    serial: string,
    limit?: number,
  ): Array<{ id: number; call_start_ms: number; direction: string | null; number: string | null; master_path: string | null; raw_path: string | null }>;
  /** R1：解除话单关联（重跑匹配用），保留 number */
  clearCallLink(id: number): boolean;
  /** R4：手动补号 */
  patchRecordingNumber(id: number, number: string): boolean;
  /** 号码回填后改名，integrity 合并写入 */
  renameRecording(
    id: number,
    paths: { master_path: string; raw_path: string | null },
    integrity: CallRecordingIntegrity,
  ): void;
  purgeExpiredRaw(): { deletedFiles: number; freedBytes: number };
}

export interface CallAudioDeps {
  loadSettings(): Partial<CallAudioSettings>;
  /**
   * ⑩-0A R1（服务侧端口）：按 serial 读**每设备显式键**（`callAudio.enabled.<canonicalId>`，
   * canonicalId↔serial 边界解析在接线层端口实现内完成）。null/不返回 = 无显式键 ⇒ 回落旧全局键。
   * 未提供该端口时等价于「所有设备都无显式键」（纯旧全局兜底读法，行为与 ⑩-0 之前一致）。
   */
  readDeviceEnabledOverride?(serial: string): boolean | null;
  /**
   * P1 设备自适应（服务侧读端口，⑩-0A readDeviceEnabledOverride 同形态）：按 serial 读
   * **每设备录音档案**（`callAudio.profile.<canonicalId>`，serial→canonicalId 边界解析在
   * 接线层端口实现内完成）。null/无键/查无 canonical = 未校准 ⇒ 该设备回落全局配置。
   * 未提供该端口时等价于「所有设备未校准」（纯全局读法，行为与 P1 之前逐字节一致）。
   */
  readDeviceProfileOverride?(serial: string): DeviceRecordingProfile | null;
  /**
   * L-A（老机型兼容）：设备能力快照读端口（生产接线＝deviceCompatCache 共享缓存的
   * 有界等待读法，bootstrap.ts 注入）。**未提供 ⇒ 直采闸完全旁路，行为与接入前逐字节一致**。
   * 返回 null / 抛错 / callAudio.state ≠ 'unsupported' 一律放行（unknown fail-open）。
   * 有界等待（≤2s）在端口实现内部完成，服务不再叠超时。
   */
  deviceCapabilities?(serial: string): Promise<import('../deviceCompat').DeviceCapabilities | null>;
  /**
   * 音频源单源裁决（2026-11-20）——「该换系统录音文件源了」的旁路回调：
   *  - 'unsupported'：能力闸判定直采不可用（本通根本没起 scrcpy）；
   *  - 'failed'     ：直采 far 路 retries 用尽仍未起来（本通直采事实失败）。
   * 由接线层决定要不要排期 MIUI 文件扫描（它先 peek 能力缓存再调 scheduleScanPlan）。
   * **直采成功 / 设备无文件源时绝不回调**——一台设备同一刻只用一种音频源。
   * 未注入 = 行为与接回调前逐果等价；回调抛错由服务吞掉记日志，不影响失败行落库。
   */
  requestFileFallback?(serial: string, reason: 'unsupported' | 'failed'): void;
  /** 设备是否处于 dialing/未接通拨号态（去电预启动用；未提供则不启用） */
  readDialingState?(serial: string): Promise<boolean>;
  /** 同一份 telephony dump 里数出的各态数量（用于双卡第二路来电/呼叫等待） */
  readCallCounts?(serial: string): Promise<CallCounts>;
  /** 等某一路开始产字节（错开启动与静默失败检测用）；未提供则视为立即成功 */
  waitProducing?(session: CaptureSession, outPath: string, timeoutMs: number): Promise<boolean>;
  /**
   * D7-6：采集子进程是否还活着（缺省=scrcpyRunner.isChildAlive 的进程登记表读，**零新增轮询/零 IO**；
   * 测试注入假件以模拟「设备回来了但 scrcpy 已死」与「adb 抖动但隧道没断」两形态）。
   */
  isChildAlive?(pid: number): boolean;
  /** 读设备通话态（真实现：adb dumpsys + parseCallStateMax） */
  readCallState(serial: string): Promise<CallState>;
  /** 设备展示信息（名称、本机号码、SIM 槽） */
  deviceInfo(serial: string): { name: string | null; ownNumber: string | null; simSlot: number | null };
  resolveExe(cfg: CallAudioSettings): ScrcpyResolution;
  startCapture(input: {
    exe: string;
    serial: string;
    outPath: string;
    source: string;
    maxSeconds?: number;
    log?: (m: string) => void;
    runner?: ProcRunner;
  }): Promise<CaptureSession>;
  stopCapture(session: CaptureSession, opts?: { gracefulMs?: number; log?: (m: string) => void }): Promise<StopResult>;
  fs: {
    readFile(p: string): Buffer;
    writeFile(p: string, buf: Buffer): void;
    exists(p: string): boolean;
    size(p: string): number;
    rm(p: string): void;
    mkdir(p: string): void;
    /** 号码回填后改名用 */
    rename(from: string, to: string): void;
    /**
     * D7-5 采集会话日志：**打开追加句柄**（生产=`fs.openSync(p,'a')`；抛错由日志写入器吞）。
     * 任务 I 起由「每事件 appendFileSync」改为保持 fd，故需 open/write/close 三件套。
     */
    openAppend(p: string): number;
    /** 向已打开句柄写入（生产=`fs.writeSync`；抛错由日志写入器吞） */
    writeAppend(fd: number, text: string): void;
    /** 关闭句柄（生产=`fs.closeSync`；finalize 的 finally 负责调用，防 fd 泄漏） */
    closeAppend(fd: number): void;
  };
  sha256(buf: Buffer): string;
  db: CallAudioDbPort;
  asr: Pick<AsrQueue, 'enqueue' | 'enqueueNow' | 'start' | 'stop' | 'processingId'>;
  now(): number;
  setTimer(ms: number, run: () => void): () => void;
  log(msg: string): void;
  emit(ev: CallAudioEvent): void;
  /** 轮询间隔（单测里可缩短） */
  pollMs?: number;
}

export interface StartResult {
  enabled: boolean;
  unavailable: string | null;
  requeuedAsr: number;
  repairedOnBoot: number;
  purgedRawFiles: number;
}

interface ActiveState {
  session: CaptureSession;
  /** 上行（MIC）路；为 null 表示降级成单路（只有对方） */
  sessionMic: CaptureSession | null;
  recordingId: number;
  paths: RecordingPaths;
  /** 上行路的临时产物；与主路同生命周期启停 */
  micTmpPath: string;
  preArmed: boolean;
  startedAt: number;
  integrity: CallRecordingIntegrity;
  dir: string;
  /** D7-5 采集会话日志写入器（旁路记账；写失败自吞，永不影响采集） */
  sessionLog: SessionLogWriter;
  numberHint: string | null;
  /** 主路首包到达墙钟（重建时间轴用；旧版拿它去补包序号轴是错的，已删） */
  firstPacketAtMs?: number;
  /** 上行（MIC）路首包到达墙钟 */
  micFirstPacketAtMs?: number;
  /* ---- D7-6 断连重启运行态（每设备一路，绝不跨设备共享） ---- */
  /**
   * **已定格**的分段账（消费式：段 tmp 一经 seal 即 rename 出局；空数组＝从未断过的正常单路，
   * 封存走既有单段管线，integrity 形状与 D7-6 之前逐键一致）。当前在采段记在
   * liveLegStartMs/liveTmpPath，终封时先定格并入本账再拼接。
   */
  segments: CallRecordingSegment[];
  /**
   * 当前活动段的采集起始墙钟（armLocked 起录时刻；一次自动重启后重置为该段首包时刻）。
   * 与 segments 无关——它是「还没定格的那一段」的时间基。
   */
  liveLegStartMs: number;
  /** 当前活动段实际写入的 tmp 路径（重启后为 `.segN.capturing.wav`，段 1 时＝paths.tmpPath） */
  liveTmpPath: string;
  /** 当前活动 MIC 段实际写入的 tmp 路径（无 MIC 时等于 micTmpPath，段 1 语义） */
  liveMicTmpPath: string;
  /** 变盲起点墙钟；null＝未变盲。mark-blind 时写入，restart 成功或 clear-blind 归零 */
  blindAtMs: number | null;
  /** 本通话累计已发起的自动重启次数（额度门禁，见 RESTART_MAX_ATTEMPTS） */
  restartAttempts: number;
  /** 上次派发 restartCapture 的墙钟（退避下限 RESTART_MIN_INTERVAL_MS 门禁用；0＝从未重启） */
  lastRestartAtMs: number;
  /** 一次重启进行中的并发闩（tick 与 onCallState 两路输入互斥） */
  restarting: boolean;
  /** 当前变盲的成因（mark 时记、seal 该段时作为 endReason 消费；null＝无待处理变盲） */
  blindReason: 'device-lost' | 'collector-dead' | null;
  /** 额度用尽告警幂等旗（give-up 每拍都会决策，日志与事件只落第一次） */
  giveUpLogged: boolean;
}

/* ============================ 服务 ============================ */

export class CallAudioService {
  private readonly deps: CallAudioDeps;
  private readonly pollMs: number;
  /**
   * ⑩-0A（R1/R5）：旧全局键 `callAudio.enabled` 的内存镜像。每设备开关引入后它**只作兜底**：
   * 仅对「无每设备显式键」的设备生效（显式键优先，见 effectiveEnabled）。
   */
  private globalEnabled = false;
  /**
   * 每设备显式设定（**运行态按 serial 记账**；持久化按 canonicalId，在 KV 层与包装层完成）。
   * 键不在表中 = 未显式设定 ⇒ 回落 globalEnabled。
   */
  private deviceEnabled = new Map<string, boolean>();
  private devices: string[] = [];
  private lastState = new Map<string, CallState>();
  private active = new Map<string, ActiveState>();
  /** 正在起录的设备：占位必须在任何 await 之前落位，防并发起两路采集 */
  private arming = new Set<string>();
  /**
   * L-A 评审轮 P1：per-serial「通话已结束」纪元。**唯一递增点=apply() 观测到
   * next===IDLE**（tick 的状态变化帧与 deviceMonitor 的 callStateChanged 两路输入
   * 都汇入 apply，故一处递增覆盖两路）。armLocked 在能力闸（本函数第一个 await，
   * ≤2s 窗口）**前**取快照、**后**比对：纪元变了＝本通已在等待窗口内结束 ⇒ 放弃
   * 起录，绝不插行/起 scrcpy（否则僵尸 capturing 行无人 finalize，直到 4h watchdog，
   * 期间再来电还会 multiCall 并进来、零产包机型 9s 后落假失败行）。
   * 不能改判「lastState===IDLE 就放弃」：拨号预启动 arm(serial,false,{dialing:true})
   * 合法在 IDLE 下起录，且其在途窗口内 dialing 的稳态 IDLE 读数 st===prev 不进
   * apply ⇒ 不误伤；通话若在闸窗口内真的结束（IDLE→OFFHOOK→IDLE 等形态）则照常作废。
   * 运行态只增不减、按 serial 记账；untrack 不清理（纪元陈旧无副作用）。
   */
  private armIdleEpoch = new Map<string, number>();
  /**
   * P3 校准期暂停集（**内存态，不落库、重启即消失**，设计文档 §3.0 纪律 4）：
   * 校准向导跑真通话探针时，该设备的自动 arm 必须停手——否则校准电话同时触发正常采集，
   * 两路 scrcpy 并发＝自己静音自己 + conflictSuspect 污染。`armLocked` 首闸查此集。
   */
  private pausedSerials = new Set<string>();
  /**
   * L-A：能力闸「已发过 unsupported 事件」的设备集（每 serial 每服务生命周期一次，
   * 防每通电话弹一条）。shutdown 清空；能力若翻案（缓存过期重探后变 supported），
   * 直采恢复照常、此集不再参与判定（闸只在 unsupported 时拦，拦过就无需重复告知）。
   */
  private _unsupportedNoticeSent = new Set<string>();
  /**
   * 能力闸最近一次拿到的快照（每 serial 一份，per-serial 互不串——两台手机并存纪律）。
   * 只写于 _callAudioCapabilityBlocked 成功取到 caps 的分支；端口异常/返回 null 不覆盖
   * 旧快照（「这轮没探到」不得抹掉上一轮的已知结论）。读口 = lastCapabilities(serial)，
   * 当前消费者 = 测试与排查；接线层的回落判定 peek 的是共享能力缓存本身。
   */
  private capsCache = new Map<string, import('../deviceCompat').DeviceCapabilities>();
  /** 已停止：shutdown 后不得再复活轮询、不得再起新采集 */
  private disposed = false;
  /** 每设备最后一次成功封存的 id，用于话单迟到时补关联 */
  private lastFinalized = new Map<string, number>();
  /**
   * 本设备最近一通 IDLE 带回来的话单数据。
   * 话单（deviceMonitor 异步拉取）与封存（本模块异步完成）谁先到都可能，
   * 所以两边都只“存下自己的那一半”，然后跑一次会合匹配。
   */
  private pendingCallData = new Map<
    string,
    Array<{ number?: string | null; time?: string | null; android_id?: string | null; duration?: string | null; direction?: string | null; atMs: number }>
  >();
  private cancelPoll: (() => void) | null = null;
  private polling = false;
  private unavailable: string | null = null;
  private starting = false;
  /** 恢复类动作（重排 ASR / 修头 / 清理）一个进程只能跑一次 */
  private booted = false;

  constructor(deps: CallAudioDeps) {
    this.deps = deps;
    // 250ms：实测 scrcpy 冷启动≈3.4s，轮询间隔再大就是雪上加霜。
    this.pollMs = deps.pollMs ?? 250;
  }

  /* ---------- 每设备开关（⑩-0A R1/R5）---------- */

  /** R1 读法的服务侧等价：每设备显式键 ?? 旧全局键（与 KV 层 readDeviceRecordingEnabled 同口径） */
  private effectiveEnabled(serial: string): boolean {
    const explicit = this.deviceEnabled.get(serial);
    return explicit === undefined ? this.globalEnabled : explicit;
  }

  /** R5 聚合规则：任一 tracked 设备开 → 轮询必须活着；全关 → 停轮询（保 adb 不空转） */
  private anyDeviceEnabled(): boolean {
    return this.devices.some((s) => this.effectiveEnabled(s));
  }

  /** trackDevice/boot 共用：从 R1 读端口播种显式键（端口缺失或读失败 = 视作无键，回落旧全局） */
  private seedDeviceEnabled(serial: string): void {
    if (this.deviceEnabled.has(serial)) return;
    const read = this.deps.readDeviceEnabledOverride;
    if (!read) return;
    try {
      const ov = read(serial);
      if (ov !== null && ov !== undefined) this.deviceEnabled.set(serial, ov);
    } catch (e) {
      this.deps.log(`读每设备录音开关失败（${serial}），本设备回落旧全局键：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /* ---------- 设备自适应采集决策（P1） ---------- */

  /**
   * 按 serial 收口「每设备档案 ?? 全局 ?? 默认」的采集决策；决策本体在纯函数
   * `deviceProfile.resolveCaptureConfig`（唯一出处，本层零判定）。
   *  - 档案经端口读（服务零 DB 依赖）；读失败 = 无档案，记一行日志回落全局（与 seedDeviceEnabled 同守卫）；
   *  - profile=null 时与现行全局读法逐字节等价（P1 守卫测试钉死：源缺省 voice-call、
   *    MIC 伴生 = uplinkMode 收敛值、主路 mic 不另开 mic 路）；
   *  - 逐事件现读（起录/重启/封存/自检各读一次）＝现行 `cfg = this.settings()` 的既有语义，
   *    不新增缓存维；「通话中途不换源」红线（设计文档 §6.2#2）由封存侧一律以行账
   *    audio_source/当路 session.source 为准的既有纪律兜住，本函数只影响**下一次起**的那一路。
   */
  private resolveCapture(serial: string, cfg?: CallAudioSettings): ResolvedCaptureConfig {
    const c = cfg ?? this.settings();
    let profile: DeviceRecordingProfile | null = null;
    const read = this.deps.readDeviceProfileOverride;
    if (read) {
      try {
        profile = read(serial) ?? null;
      } catch (e) {
        this.deps.log(`读每设备录音档案失败（${serial}），本设备回落全局配置：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // cfg.source 是 KV 串（类型上是 string，可能带脏值）：原样传入、不二次闸——
    // 现行语义就是脏串穿透到 scrcpyRunner 白名单末位闸，这里加闸反而破「无档案⇒等价现状」守卫钉。
    return resolveCaptureConfig(
      { audioSource: c.source as AudioSource, micFallback: c.uplinkMode === 'mic-fallback' },
      profile,
    );
  }

  /* ---------- 生命周期 ---------- */

  /** 主进程启动时调用：恢复残留 → 起轮询（是否真录由每设备开关聚合决定，见 anyDeviceEnabled） */
  async boot(): Promise<StartResult> {
    if (this.booted || this.starting) {
      // 已恢复过：只补一次可用性检查，绝不重复跑恢复流程
      this.unavailable = this.exeCheck();
      return { enabled: this.anyDeviceEnabled(), unavailable: this.unavailable, requeuedAsr: 0, repairedOnBoot: 0, purgedRawFiles: 0 };
    }
    this.starting = true;
    this.booted = true;
    try {
      const cfg = this.settings();
      this.globalEnabled = cfg.enabled;
      // ⑩-0A（R1）：boot 延迟 4s，期间用户可能已开监控（trackDevice 先于 boot）——
      // 对这些已跟踪设备按 R1 读法（每设备键 ?? 全局键）逐设备恢复显式键。
      for (const serial of this.devices) this.seedDeviceEnabled(serial);
      const asrRes = this.deps.asr.start();
      const aborted = this.deps.db.markAbortedOnBoot();
      if (aborted.markedAborted) {
        this.deps.log(`启动时发现 ${aborted.markedAborted} 条未封存录音（上次崩溃/退出遗留），尝试修复`);
      }
      let repairedOnBoot = 0;
      for (const row of this.deps.db.listAbortedForRepair()) {
        if (this.repairRow(row.id, row.raw_path, row.device_serial, row.call_start_ms)) repairedOnBoot++;
      }
      const purged = this.deps.db.purgeExpiredRaw();
      if (this.anyDeviceEnabled()) this.startPolling();
      this.unavailable = this.exeCheck();
      return {
        enabled: this.anyDeviceEnabled(),
        unavailable: this.unavailable,
        requeuedAsr: asrRes.requeued,
        repairedOnBoot,
        purgedRawFiles: purged.deletedFiles,
      };
    } finally {
      this.starting = false;
    }
  }

  async shutdown(): Promise<void> {
    this.disposed = true; // 先置位：阻止 tick 在停止后复活轮询
    // 退出前把在录的全部封存，避免留下未 finalize 的文件
    for (const serial of [...this.active.keys()]) {
      try {
        await this.finalize(serial, 'shutdown');
      } catch (e) {
        this.deps.log(`退出前封存失败 ${serial}：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    this.stopPolling();
    this.deps.asr.stop();
    // P3：临时暂停态随手清（内存态不落库；shutdown 是同一进程内的最彻底复位点，
    // 一次被中断的校准不得让某设备在重启采集后仍被永久挡在门外）
    this.pausedSerials.clear();
    // L-A：unsupported 告知集随服务生命周期复位（新进程可重新告知一次，与缓存重探同步）
    this._unsupportedNoticeSent.clear();
  }

  /**
   * ⑩-0A：**旧全局总开关**的遗留通路（`callAudio:updateSettings` 的 enabled 字段仍会打到这里；
   * 设置页 UI 开关在 ⑩-0B 移除）。每设备键引入后它只作兜底默认：开=恢复所有「无显式键」设备，
   * 关=只封存「无显式键」设备——**显式开着的每设备键优先，不受总开关牵连**（R1 读法，
   * 与 KV 层 readDeviceRecordingEnabled 同口径）。返回的 enabled 仍为全局值（视图兼容）。
   */
  async setEnabled(on: boolean): Promise<{ enabled: boolean; unavailable: string | null }> {
    this.globalEnabled = on;
    if (on) {
      this.unavailable = this.exeCheck();
      if (!this.unavailable && this.anyDeviceEnabled()) this.startPolling();
    } else {
      for (const serial of [...this.active.keys()]) {
        if (!this.deviceEnabled.has(serial)) await this.finalize(serial, 'disabled');
      }
      if (!this.anyDeviceEnabled()) this.stopPolling();
    }
    return { enabled: this.globalEnabled, unavailable: this.unavailable };
  }

  /**
   * ⑩-0A（R5）：单设备录音开/关的**运行态**面。
   *  off = 只封存该设备在录路（复用 finalize 'disabled'，他设备不动）+ 重估聚合轮询；
   *  on  = 该设备已 tracked 则确保轮询继续（未 tracked 只记设定，trackDevice 时承接）。
   * 持久化（`callAudio.enabled.<canonicalId>` 单键写）在 bootstrap 包装层做——
   * 运行态按 serial、持久按 canonicalId 是两个维度，边界归一见 main.js（R4 同一先例）。
   */
  async setDeviceEnabled(
    serial: string,
    enabled: boolean,
  ): Promise<{ enabled: boolean; polling: boolean }> {
    this.deviceEnabled.set(serial, enabled);
    if (!enabled) {
      if (this.active.has(serial)) await this.finalize(serial, 'disabled');
      if (!this.anyDeviceEnabled()) this.stopPolling();
    } else if (this.devices.includes(serial)) {
      this.unavailable = this.exeCheck();
      if (!this.unavailable && !this.disposed) this.startPolling();
    }
    return { enabled: this.effectiveEnabled(serial), polling: this.cancelPoll !== null };
  }

  /** 设备开始/停止监控时由 main.js 通知（多手机：逐台登记；初值按 R1 读法播种） */
  trackDevice(serial: string): void {
    if (!this.devices.includes(serial)) this.devices.push(serial);
    this.seedDeviceEnabled(serial);
    if (this.anyDeviceEnabled()) this.startPolling();
  }

  async untrackDevice(serial: string): Promise<void> {
    this.devices = this.devices.filter((s) => s !== serial);
    this.lastState.delete(serial);
    // ⑩-0A（R5）：只清**运行态**；持久化按 canonicalId 的每设备键不清——
    // 重连（可能换了 adb serial）时 trackDevice → seedDeviceEnabled 按 R1 恢复，不回落默认。
    this.deviceEnabled.delete(serial);
    this.capsCache.delete(serial); // 运行态快照随 serial 走（与 deviceEnabled 同生命周期）
    if (this.active.has(serial)) await this.finalize(serial, 'device-gone');
    if (!this.anyDeviceEnabled()) this.stopPolling();
  }

  /** deviceMonitor 事件的第二路输入：与自轮询互为兜底（幂等，重复事件不会重复起录） */
  async onCallState(serial: string, state: number, callData?: { number?: string | null; time?: string | null; android_id?: string | null; duration?: string | null; direction?: string | null }): Promise<void> {
    const s = state === 0 || state === 1 || state === 2 ? (state as CallState) : -1;
    if (s === -1) return;
    if (callData?.number) {
      const a = this.active.get(serial);
      if (a) a.numberHint = callData.number;
    }
    await this.apply(serial, this.lastState.get(serial) ?? -1, s);
    if (s === CALL_STATE.IDLE) {
      // 绝不再用 lastFinalized 选行：那是“最近封存”的可变槽位，与 finalize 异步完成有竞态。
      // 真机 P0 行错位就是这么来的：call#1 的 IDLE 到时它自己还没封存完（槽位空→漏挂），
      // call#2 的 IDLE 到时槽位里仍是 id=1（→ 把 call#2 的话单挂到了 call#1 上）。
      if (callData) this.pushCallHint(serial, { ...callData, atMs: this.deps.now() });
      await this.linkPending(serial);
    }
  }

  getState(): {
    enabled: boolean;
    unavailable: string | null;
    devices: string[];
    active: ActiveInfo[];
    asrProcessingId: number | null;
    gating: { allowed: boolean; reason: string };
  } {
    const cfg = this.settings();
    return {
      // ⑩-0A（R6）：derived 语义「任一 tracked 设备开」（回显用；逐设备粒度由 bootstrap
      // 投影的 deviceEnabled[canonicalId] 承担，本字段不再等于旧全局键）。
      enabled: this.anyDeviceEnabled(),
      unavailable: this.unavailable,
      devices: [...this.devices],
      active: [...this.active.values()].map((a) => ({
        serial: a.session.serial,
        recordingId: a.recordingId,
        startedAt: a.startedAt,
        preArmed: a.preArmed,
        source: a.session.source,
        outPath: a.paths.masterPath,
        conflictSuspect: !!a.session.conflictSuspect,
        // D7-6：诊断区/实时徽标的在采侧数据（封存侧一律看 integrity.segments）
        sealedSegments: a.segments.length,
        restartAttempts: a.restartAttempts,
        blind: a.blindAtMs !== null,
        // F-5：额度用尽的纯派生态（不依赖「本拍是否已判出 give-up」，故无 250ms 窗口谎报）
        giveUp: a.blindAtMs !== null && a.restartAttempts >= RESTART_MAX_ATTEMPTS,
      })),
      asrProcessingId: this.deps.asr.processingId,
      gating: resolveGating(cfg),
    };
  }

  /** 能力闸最近一次取到的快照（无 ⇒ null）；测试/排查读口，接线判定走共享缓存 */
  lastCapabilities(serial: string): import('../deviceCompat').DeviceCapabilities | null {
    return this.capsCache.get(serial) ?? null;
  }

  /** 文件源回落旁路：deps 未注入/回调抛错都只记日志，绝不打断失败行落库与事件 */
  private notifyFileFallback(serial: string, reason: 'unsupported' | 'failed'): void {
    if (!this.deps.requestFileFallback) return;
    try {
      this.deps.requestFileFallback(serial, reason);
    } catch (e) {
      this.deps.log(`文件源回落回调异常（${serial}/${reason}）：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** 只有已封存且未丢弃的记录才返回路径（未 finalize 一律 null） */
  playablePath(id: number): string | null {
    const row = this.deps.db.getCallRecording(id);
    if (!row) return null;
    return isPlayable(row) ? (row.master_path as string) : null;
  }

  /* ---------- 轮询 ---------- */

  private startPolling(): void {
    if (this.cancelPoll) return;
    this.cancelPoll = this.deps.setTimer(this.pollMs, () => {
      void this.tick();
    });
  }

  private stopPolling(): void {
    if (this.cancelPoll) this.cancelPoll();
    this.cancelPoll = null;
  }

  private async tick(): Promise<void> {
    this.cancelPoll = null;
    // R5 聚合：全关（或无设备）不进轮询体——adb 不空转
    if (!this.devices.length || !this.anyDeviceEnabled()) return;
    if (this.polling) {
      this.startPolling();
      return;
    }
    this.polling = true;
    try {
      for (const serial of this.devices) {
        // 关断设备连一次 dumpsys 都不发（别的设备开着时轮询仍在跑）
        if (!this.effectiveEnabled(serial)) continue;
        const st = await this.deps.readCallState(serial);
        await this.checkMultiCall(serial);
        // D7-6：复用这一拍现成的通话态信号做重启监视（基线 7「零新增轮询」）——
        // 必须在 `st === -1 continue` **之前**：设备失联恰恰是最需要标记变盲的一拍。
        const rec = this.active.get(serial);
        if (rec) await this.watchCollector(serial, rec, st);
        // 去电没有 RINGING，只能靠 dialing 态提前预启动（否则前 3.4s 冷启动必被吃掉）。
        // 放在 readCallState 之后：已经 OFFHOOK 就不必再查 dialing。
        if (st === CALL_STATE.IDLE && !this.active.has(serial) && !this.arming.has(serial)
          && this.deps.readDialingState) {
          try {
            if (await this.deps.readDialingState(serial)) {
              this.logDialingOnce(serial);
              await this.arm(serial, false, { dialing: true });
              continue;
            }
          } catch {
            /* dialing 探测失败不影响主流程 */
          }
        }
        if (st === -1) continue;
        const prev = this.lastState.get(serial);
        if (prev === undefined) {
          // 首帧只记基线；但若一上来就在通话中，仍要立刻起录（否则整通漏录）
          this.lastState.set(serial, st);
          if (st !== CALL_STATE.IDLE) await this.apply(serial, -1, st);
          continue;
        }
        if (st === prev) continue; // 同态不动作，避免重复起录
        this.lastState.set(serial, st);
        await this.apply(serial, prev, st);
      }
    } catch (e) {
      this.deps.log(`通话态轮询异常：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.polling = false;
      // shutdown 后不得复活轮询：否则一次正在 await readCallState 的 tick
      // 会在 stopPolling() 之后把 500ms 轮询重新拉起，极端情况下退出阶段再 arm()
      if (!this.disposed) this.startPolling();
    }
  }

  /* ---------- 状态机落地 ---------- */

  private async apply(serial: string, prev: CallState, next: CallState): Promise<void> {
    // L-A 评审轮 P1：任一路输入观测到「本通结束」⇒ 纪元 +1，作废所有仍停在
    // 能力闸 await 里的 armLocked（防僵尸行；递增点仅此一处，两路输入都汇入这里）。
    if (next === CALL_STATE.IDLE) {
      this.armIdleEpoch.set(serial, (this.armIdleEpoch.get(serial) ?? 0) + 1);
    }
    const a = this.active.get(serial);
    const t = planTransitions(prev, next, {
      // ⑩-0A：门禁从单全局值改为**该设备**的生效值（planTransitions 签名不变，逐设备传入）
      enabled: this.effectiveEnabled(serial),
      hasActive: !!a,
      preArmed: !!a?.preArmed,
    });
    switch (t.kind) {
      case 'arm':
        await this.arm(serial, t.reason === 'ringing');
        break;
      case 'promote':
        if (a) {
          a.preArmed = false;
          a.sessionLog.line({ type: 'promote' });
          this.deps.log(`预启动采集转正：${serial} 已接通`);
        }
        break;
      case 'multiCall':
        if (a) {
          a.integrity.multiCall = true;
          a.sessionLog.line({
            type: 'multi-call',
            offhook: a.integrity.callCounts?.offhook ?? null,
            ringing: a.integrity.callCounts?.ringing ?? null,
          });
          this.deps.db.finalizeRecording(a.recordingId, { integrity: { multiCall: true }, truncated: true });
          this.deps.log(`检测到第二路通话，已标记 multiCall：${serial}`);
        }
        break;
      case 'finalize':
        await this.finalize(serial, 'idle');
        break;
      default:
        break;
    }
  }

  /* ---------- D7-6 断连重连自动重启采集 ---------- */

  private childAlive(pid: number): boolean {
    return this.deps.isChildAlive ? this.deps.isChildAlive(pid) : runnerIsChildAlive(pid);
  }

  /** MIC 段原始件基名（与主路同目录；`.mic.capturing.wav` → `.mic.raw.wav` 一族） */
  private micRawBase(a: ActiveState): string {
    return a.paths.rawPath.replace(/\.raw\.wav$/, '.mic.raw.wav');
  }

  /**
   * 消费式定格一段：tmp → `repairWav` → 落 `.raw.wav` 段文件 → 删 tmp。
   * 内部**零 await**（rename/write 全同步），所以与 finalize 并发时不可能出现同段双写——
   * 先到者把 tmp 改名出局，后到者 `exists()` 为假自然跳过。
   * 返回 null 仅当 tmp 已不存在（被别人消费）；存在但无有效字节时返回 packetSec=0 的账目行，
   * 缺口时长照记——**盲区必须诚实入账，哪怕该段颗粒无收**（禁伪造内容的推论）。
   *
   * **两类失败语义刻意不同（证据保全红线）**：
   *  - ①「原件不可解析」（垃圾/非 RIFF，`repairWav` 抛）：该段确实没有可用音频，tmp 无价值，**删 tmp**；
   *  - ②「写盘失败」（`writeFile(dest)` 抛：Windows 瞬时锁 / AV 扫描 / 盘满）：字节本来是**有效**的，
   *    tmp 是此刻该段唯一的现场 ⇒ **保留 tmp 不删**（宁可留孤儿也不销毁可恢复的证据字节），
   *    并落 `error` 事件（where='seal-write'）使其可见。
   *  两者的**账目形状相同**（rawPath=null 且 packetSec=0）是硬约束而非省事：`computeSpliceLedger`
   *  按账本行 packetSec 累加 offsetSec，若失败行带真实 packetSec 而 rawPath=null（该段不进
   *  spliceFiles、不进拼接件），后续段的 offsetSec 就会指向不在主档里的音频＝时间轴谎报。
   *  差异只在「tmp 是否留存」与「是否有可见 error 事件」。
   */
  private sealSegmentLocked(
    a: ActiveState,
    opts: {
      leg: SessionLeg;
      tmpPath: string;
      rawBase: string;
      index: number;
      legStartMs: number;
      endWallMs: number;
      endReason: CallRecordingSegmentEndReason;
    },
  ): CallRecordingSegment | null {
    if (!opts.tmpPath || !this.deps.fs.exists(opts.tmpPath)) return null;
    const dest = segmentRawPath(opts.rawBase, opts.index);
    let packetSec = 0;
    let bytes = 0;
    let rawPath: string | null = null;
    // 失败类别决定 tmp 去留：默认可弃（解析失败/无字节），写盘失败时翻成「留现场」。
    let discardTmp = true;
    if (this.deps.fs.size(opts.tmpPath) >= MIN_RECORDING_BYTES) {
      let repaired: ReturnType<typeof repairWav> | null = null;
      try {
        repaired = repairWav(this.deps.fs.readFile(opts.tmpPath));
      } catch {
        // ① 不可解析＝该段没有可用产物（禁"修修看"猜内容）；盲区仍入账，tmp 可弃
        repaired = null;
      }
      if (repaired) {
        try {
          this.deps.fs.writeFile(dest, repaired.buffer);
          rawPath = dest;
          packetSec = round1(repaired.info.durationSec);
          bytes = this.deps.fs.size(dest);
        } catch (e) {
          // ② 写盘失败：字节有效，tmp 是唯一现场 ⇒ 保留；账目与①同形（packetSec=0/rawPath=null）
          discardTmp = false;
          const msg = e instanceof Error ? e.message : String(e);
          a.sessionLog.line({ type: 'error', where: 'seal-write', message: sanitizeRunnerLine(msg) });
          this.deps.log(`段 ${opts.index} 落盘失败（${opts.leg}），保留采集临时件作现场：${msg}`);
        }
      }
    }
    if (discardTmp) {
      try {
        this.deps.fs.rm(opts.tmpPath);
      } catch {
        /* 删不掉不挡记账 */
      }
    }
    a.sessionLog.line({
      type: 'segment-sealed',
      index: opts.index,
      leg: opts.leg,
      endReason: opts.endReason,
      packetSec,
      bytes,
    });
    return {
      index: opts.index,
      rawPath,
      wallSec: round1(Math.max(0, opts.endWallMs - opts.legStartMs) / 1000),
      packetSec,
      endReason: opts.endReason,
      legStartMs: opts.legStartMs,
      endWallMs: opts.endWallMs,
      ...(bytes ? { bytes } : {}),
    };
  }

  /** 每拍监视一路在采会话（纯决策在 planCollectorWatch，本函数只落副作用） */
  private async watchCollector(serial: string, a: ActiveState, st: CallState): Promise<void> {
    const now = this.deps.now();
    const decision = planCollectorWatch({
      deviceReachable: st !== -1,
      callActive: st === CALL_STATE.OFFHOOK || st === CALL_STATE.RINGING,
      childDead: !this.childAlive(a.session.pid),
      blind: a.blindAtMs !== null,
      blindConfirmed: a.blindAtMs !== null && now - a.blindAtMs >= GAP_CONFIRM_MS,
      restarting: a.restarting,
      attemptsLeft: a.restartAttempts < RESTART_MAX_ATTEMPTS,
    });
    if (decision === 'none') return;
    if (decision === 'mark-blind') {
      a.blindAtMs = this.deps.now();
      a.blindReason = st === -1 ? 'device-lost' : 'collector-dead';
      a.sessionLog.line({ type: 'capture-blind', reason: a.blindReason, pid: a.session.pid });
      this.deps.emit({ type: 'capture-blind', id: a.recordingId, serial, reason: a.blindReason });
      this.deps.log(
        `⚠ 采集变盲（${a.blindReason === 'device-lost' ? '设备失联' : '采集器已死'}），等重连决定重启：${serial}`,
      );
      return;
    }
    if (decision === 'clear-blind') {
      const gapMs = this.deps.now() - (a.blindAtMs ?? this.deps.now());
      a.blindAtMs = null;
      a.blindReason = null;
      a.sessionLog.line({ type: 'blind-cleared', gapMs });
      this.deps.log(`采集盲区虚惊自愈（${(gapMs / 1000).toFixed(1)}s），不冷启动：${serial}`);
      return;
    }
    if (decision === 'give-up') {
      if (!a.giveUpLogged) {
        a.giveUpLogged = true;
        a.sessionLog.line({ type: 'restart-given-up', attempts: a.restartAttempts });
        this.deps.log(
          `自动重启额度用尽（${a.restartAttempts} 次），本通剩余部分不再重试，挂断按已有段封存：${serial}`,
        );
      }
      return;
    }
    // 退避下限：距上次派发 restartCapture < RESTART_MIN_INTERVAL_MS 则该拍**跳过、保持盲区**，
    // 下拍重判（不消耗额度、不烧 give-up）。慢失败路径靠 startLeg 9s 天然错峰，此处主要挡
    // 立即失败形态（找不到 exe / scrcpy 秒退）在 ~750ms 内连烧 3 次（基线 7「有限重试+退避」）。
    if (a.lastRestartAtMs !== 0 && now - a.lastRestartAtMs < RESTART_MIN_INTERVAL_MS) return;
    await this.restartCapture(serial, a);
  }

  /**
   * 设备已回、通话还在、采集器已死 ⇒ 定格当前段并起新一路。
   * 重启**不新增建档**：同一 recordingId、同一会话日志、同一主档名（终封时拼接）。
   * 上行（MIC）路只定格不复活（它本就是降级路，冷启代价不换半段错位音频；限制已记报告）。
   */
  private async restartCapture(serial: string, a: ActiveState): Promise<void> {
    a.restarting = true;
    a.restartAttempts++;
    a.lastRestartAtMs = this.deps.now(); // 退避下限计时（watchCollector 派发前比对）
    const attempt = a.restartAttempts;
    const blindAt = a.blindAtMs ?? this.deps.now();
    const endReason: CallRecordingSegmentEndReason = a.blindReason === 'device-lost' ? 'device-lost' : 'collector-dead';
    a.sessionLog.line({ type: 'restart-attempt', attempt, max: RESTART_MAX_ATTEMPTS });
    this.deps.log(`设备重连且通话仍在，自动重启采集（第 ${attempt}/${RESTART_MAX_ATTEMPTS} 次）：${serial}`);
    try {
      // ① 收旧路（进程大概率已自退；stopCapture 幂等，且只按本路 PID+scid 回收设备侧残留）
      await this.stopOne(a.session, serial);
      if (a.sessionMic) await this.stopOne(a.sessionMic, serial);
      // ② 定格主路段
      const idx = a.segments.length + 1;
      const seg = this.sealSegmentLocked(a, {
        leg: 'far',
        tmpPath: a.liveTmpPath,
        rawBase: a.paths.rawPath,
        index: idx,
        legStartMs: a.liveLegStartMs,
        endWallMs: blindAt,
        endReason,
      });
      if (seg) a.segments.push(seg);
      a.liveTmpPath = '';
      // ③ MIC 路同刻定格（不复活；liveMicTmpPath 改指已定格件，终封照常出 _我方MIC.wav）。
      //    ⚠ mic 段**刻意不入 a.segments 账本**：拼接账本是主路（far）的真值序列，
      //    computeSpliceLedger 的偏移数学按「主路各段 packetSec 累加」成立，混入 mic 段会当场算错偏移。
      //    已知接受限制（低危）：mic 定格已落 `.mic.raw.wav`、到 finalize 把它转成 _我方MIC.wav 之间
      //    若崩溃，会遗留一个 purge/delete 按账本枚举不到的 `.mic.raw` 孤儿（mic-fallback 本为降级路，
      //    不为此引入第二份 mic 账本）。
      if (a.sessionMic) {
        const micSeg = this.sealSegmentLocked(a, {
          leg: 'mic',
          tmpPath: a.liveMicTmpPath,
          rawBase: this.micRawBase(a),
          index: idx,
          legStartMs: a.micFirstPacketAtMs ?? a.liveLegStartMs,
          endWallMs: blindAt,
          endReason,
        });
        a.liveMicTmpPath = micSeg?.rawPath ?? '';
        a.sessionMic = null;
      }
      a.blindReason = null;
      // ④ 起新一路（同 startLeg 管线：产字节确认 + 失败自回收；retries:0——额度在**外层**记，
      //    一次尝试＝一次机会，内层再试会让 max-attempts 语义说谎）
      const cfg = this.settings();
      // P1 设备自适应：重启的新段**沿用本通话起录时的源**（session 行账 = 实际采集通路），
      // 不再现读决策——否则「档案/全局中途被改」会让下一段换源起跑，拼出「一条主档两种
      // 通路」的假连续（红线：通话中途不换源，设计文档 §6.2#2）。静态配置下与改前逐字节等价
      // （现行代码此处用现读 cfg.source，本改动顺带收敛「中途改全局源→重启段跟新源」的既有账偏，
      // 修复路径 repairRow* 早已按 row.audio_source 为真值口径，本路向该纪律对齐）。
      const restartSource = a.session.source;
      const res = this.deps.resolveExe(cfg);
      const nextIdx = a.segments.length + 1;
      const fail = (error: string): void => {
        a.sessionLog.line({ type: 'restart-failed', attempt, error: sanitizeRunnerLine(error) });
        this.deps.emit({
          type: 'capture-restart',
          id: a.recordingId,
          serial,
          segment: nextIdx,
          ok: false,
          attemptsLeft: Math.max(0, RESTART_MAX_ATTEMPTS - attempt),
        });
        this.deps.log(`采集重启失败（第 ${attempt}/${RESTART_MAX_ATTEMPTS} 次）${serial}：${error}`);
      };
      if (!res.exe) {
        fail('未找到 scrcpy 可执行文件');
        return;
      }
      const newTmp = segmentTmpPath(a.paths.tmpPath, nextIdx);
      const r = await this.startLeg(res.exe, serial, newTmp, restartSource, {
        retries: 0,
        waitMs: LEG_PRODUCE_WAIT_MS,
        onLog: (m) => a.sessionLog.line({ type: 'runner-line', leg: 'far', line: sanitizeRunnerLine(m) }),
      });
      if (!r.session) {
        fail(r.error ?? '重启起录失败');
        return;
      }
      if (this.active.get(serial) !== a) {
        // 在途期间该行已被封存（挂断/关停/取消监控竞速）：新路没人认领，立即回收，不留孤儿
        await this.stopOne(r.session, serial);
        try {
          this.deps.fs.rm(newTmp);
        } catch {
          /* 无产物可删 */
        }
        a.sessionLog.line({ type: 'restart-failed', attempt, error: '重启在途时该行已封存，新路已回收' });
        return;
      }
      a.session = r.session;
      a.liveTmpPath = newTmp;
      a.liveLegStartMs = r.firstPacketAtMs ?? this.deps.now();
      const gapMs = Math.max(0, a.liveLegStartMs - blindAt);
      a.blindAtMs = null;
      a.giveUpLogged = false;
      a.sessionLog.line({
        type: 'restart-ok',
        segment: nextIdx,
        pid: r.session.pid,
        scid: r.session.scid,
        deviceScid: r.session.deviceScid,
        gapMs,
      });
      // 段账 + raw_path 指向新一段 tmp 落库：崩溃存活优先（下一段再断，账本与现场都在）
      this.deps.db.finalizeRecording(a.recordingId, {
        raw_path: newTmp,
        integrity: { segments: a.segments },
      });
      this.deps.emit({
        type: 'capture-restart',
        id: a.recordingId,
        serial,
        segment: nextIdx,
        ok: true,
        attemptsLeft: Math.max(0, RESTART_MAX_ATTEMPTS - attempt),
      });
      this.deps.log(`采集已自动重启：${serial} 段 ${nextIdx}（盲区 ${(gapMs / 1000).toFixed(1)}s）`);
    } catch (e) {
      // 兜底：重启监视是**旁路能力**，任何抛错不得吃掉既有封存链
      const msg = e instanceof Error ? e.message : String(e);
      a.sessionLog.line({ type: 'restart-failed', attempt, error: sanitizeRunnerLine(msg) });
      this.deps.log(`采集重启异常（第 ${attempt} 次）${serial}：${msg}`);
    } finally {
      a.restarting = false;
    }
  }

  private settings(): CallAudioSettings {
    return applySettingsDefaults(this.deps.loadSettings() ?? {});
  }

  private exeCheck(): string | null {
    const cfg = this.settings();
    const res = this.deps.resolveExe(cfg);
    return res.exe ? null : `未找到 scrcpy，通话录音不可用。已尝试：${res.tried.join('；')}`;
  }

  private dialingLogged = new Set<string>();

  /** 只在每个设备首次看到 dialing 时记一行，避免 250ms 轮询刷屏 */
  private logDialingOnce(serial: string): void {
    if (this.dialingLogged.has(serial)) return;
    this.dialingLogged.add(serial);
    this.deps.log(`检测到去电 dialing 态，提前起录：${serial}`);
  }

  /**
   * 起一路采集，并等它真的开始产字节。
   * 实测：约 1/5 会“进程活着但一字节不产”的静默失败，所以必须重试；
   * 两路必须错开启动（同刻并发 spawn 会有一条 Server connection failed）。
   */
  private async startLeg(
    exe: string,
    serial: string,
    outPath: string,
    source: string,
    opts: { retries: number; waitMs: number; onLog?: (m: string) => void },
  ): Promise<{ session: CaptureSession | null; retries: number; error?: string; firstPacketAtMs?: number }> {
    // D7-5：scrcpyRunner 的 log 回调 = stderr 逐行 + 自检诊断（scid 学习失败/冲突告警/
    // taskkill 降级…）。事故盲区根修：这些行过去只进 console，现一路旁录到会话日志。
    // 写入是逐条 append 的廉价旁路（writer 吞错），不改变采集时序语义。
    const relay = (m: string): void => {
      this.deps.log(m);
      try {
        opts.onLog?.(m);
      } catch {
        /* 日志旁路绝不让采集 throw */
      }
    };
    let lastErr: string | undefined;
    for (let attempt = 0; attempt <= opts.retries; attempt++) {
      if (this.disposed) return { session: null, retries: attempt, error: '服务已退出' };
      try {
        const s = await this.deps.startCapture({
          exe,
          serial,
          outPath,
          source,
          maxSeconds: CAPTURE_WATCHDOG_SEC,
          log: relay,
        });
        const produced = this.deps.waitProducing
          ? await this.deps.waitProducing(s, outPath, opts.waitMs)
          : true;
        if (produced) return { session: s, retries: attempt, firstPacketAtMs: this.deps.now() };
        // 早退诊断（2026-11-20 事故：客户端 1.5–2.6s 自退主机无 WAV）：错误文案必须带
        // 「退出码 + 输出尾部」，不再只有「静默失败」。进程还活着 = 如实说，不编退出码。
        const diag = earlyExitDiag(takeChildExit(s.pid), tailOfChild(s.pid));
        lastErr = `${source} 路启动后 ${opts.waitMs}ms 内未产出音频（静默失败）${diag}`;
        // 只回收自己刚起的这一路，重试前先把它停干净，否则两根采集线程并存
        await this.stopOne(s, serial, relay);
        // 失败路径不留半截产物：空文件是纯噪音（非空件留作证据，见 D7-6 seal 同纪律）
        try {
          if (!this.deps.fs.size(outPath)) this.deps.fs.rm(outPath);
        } catch {
          /* 清理失败不挡错误上报 */
        }
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
      }
    }
    return { session: null, retries: opts.retries, error: lastErr };
  }

  /** 停一路，异常不抛（用于重试与降级路径） */
  private async stopOne(
    s: CaptureSession,
    serial: string,
    relay?: (m: string) => void,
  ): Promise<void> {
    try {
      await this.deps.stopCapture(s, { log: (m) => (relay ? relay(m) : this.deps.log(m)) });
    } catch (e) {
      this.deps.log(`停止采集异常 ${serial}：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * L-A 直采能力闸：能力快照显式判 `callAudio=unsupported` 才拦（null / unknown /
   * supported / 端口抛错 ⇒ 放行＝现行路径逐字节不变，红线 fail-open）。
   * 拦截时：不插行、不起 scrcpy、不烧 9s 产字节等待；每 serial 只发一条
   * `unsupported` 事件。MIUI 导入可用时 reason 用固定诚实文案（常量唯一出处），
   * 绝不写成「录音完全不可用」。
   */
  private async _callAudioCapabilityBlocked(serial: string): Promise<boolean> {
    const port = this.deps.deviceCapabilities;
    if (!port) return false;
    let caps: import('../deviceCompat').DeviceCapabilities | null = null;
    try {
      caps = await port(serial);
    } catch {
      caps = null; // 端口异常视同无证据：fail-open 放行
    }
    // 拿到快照即缓存（拦截与放行两侧同一份证据）；端口异常/返回 null 的分支到不了
    // 这里，不覆盖既有快照
    if (caps) this.capsCache.set(serial, caps);
    if (!caps || caps.callAudio.state !== 'unsupported') return false;
    const viaMiui = caps.miuiRecordingImport.state === 'supported';
    const reason = viaMiui
      ? CALL_AUDIO_UNSUPPORTED_MIUI_REASON
      : caps.callAudio.reason || '本机暂不支持通话音频直采';
    this.deps.log(`[arm] ${serial} Shell 直采不可用（能力判定），本通跳过 scrcpy：${reason}`);
    if (!this._unsupportedNoticeSent.has(serial)) {
      this._unsupportedNoticeSent.add(serial);
      this.deps.emit({ type: 'unsupported', serial, reason });
    }
    // 单源裁决：本通直采被能力闸拦 ⇒ 文件源是唯一候选音源（MIUI 支持与否由
    // 接线层 peek 缓存再定，服务不越权判定）。旁路回调，抛错不进状态机。
    this.notifyFileFallback(serial, 'unsupported');
    return true;
  }

  private async arm(serial: string, preArm: boolean, extra?: { dialing?: boolean }): Promise<void> {
    // 关键：`arming` 占位必须在第一个 await 之前同步落位。状态机有两个并发输入
    // （500ms 自轮询 + deviceMonitor 的 callStateChanged），而 startCapture 内部含最长 4s
    // 的设备侧探测；RINGING→OFFHOOK 相隔 <4s 是常态（接通）。若等 await 完再登记，
    // 第二条路径会穿过 active.has() 检查再起一路 → 两路 scrcpy 互占采集线程、
    // 两行 capturing，且其中一路 session 被覆盖后永远无人回收。
    if (this.disposed || this.active.has(serial) || this.arming.has(serial)) return;
    this.arming.add(serial);
    try {
      await this.armLocked(serial, preArm, extra?.dialing);
    } finally {
      this.arming.delete(serial);
    }
  }

  private async armLocked(serial: string, preArm: boolean, dialing?: boolean): Promise<void> {
    // P3 校准暂停闸：设备在校准中就完全不进采集状态机。
    // 放在最前（早于 resolveExe/insertCapturing）——暂停期一行 capturing 都不该落库，
    // 否则探针电话会留下一条假的正式录音行。arm() 的 arming 占位仍在，此 return 后由 finally 释放。
    if (this.pausedSerials.has(serial)) {
      this.deps.log(`[arm] ${serial} 已暂停（校准期），跳过`);
      return;
    }
    // L-A 能力闸：放在插占位行/resolveExe 之前——被能力拦住的机型一行 capturing
    // 都不该落库（与校准闸同一纪律）；arm() 的 arming 占位仍在，此 return 由 finally 释放。
    // ⚠ 评审轮 P1：本闸是 armLocked 的**第一个 await**（能力端口 ≤2s）。arm() 的
    // disposed/active/arming 复核全在 await 前完成，等待窗口内通话可能已结束甚至服务
    // 退出——不复核就续跑＝通话结束后插行起录的僵尸 capturing（st===prev 每拍 noop，
    // 永不 finalize）。闸前取 IDLE 纪元快照，闸后 disposed 或纪元不等 ⇒ 直接返回。
    const epochAtGate = this.armIdleEpoch.get(serial) ?? 0;
    if (await this._callAudioCapabilityBlocked(serial)) return;
    if (this.disposed || (this.armIdleEpoch.get(serial) ?? 0) !== epochAtGate) {
      this.deps.log(
        `[arm] ${serial} 能力闸等待期间${this.disposed ? '服务已退出' : '通话已结束'}，放弃起录（防僵尸行）`,
      );
      return;
    }
    const cfg = this.settings();
    // P1 设备自适应：本路采集的源与 MIC 伴生由「档案 ?? 全局」决定（无档案=现行全局读法逐字节不变）
    const cap = this.resolveCapture(serial, cfg);
    const res = this.deps.resolveExe(cfg);
    if (!res.exe) {
      this.unavailable = `未找到 scrcpy（已尝试：${res.tried.join('；')}）`;
      this.deps.emit({ type: 'unavailable', serial, error: this.unavailable });
      return;
    }
    const info = this.deps.deviceInfo(serial);
    const startMs = this.deps.now();
    const paths = buildRecordingPaths(cfg.dir || '.', info.name ?? serial, {
      number: null,
      direction: preArm ? 'in' : 'out',
      startMs,
      // 不在文件名里声称收录了谁：声道形态要等封存后实测才知道（本机 HAL 实测会在
      // 同一条 voice-call 里分好 L=我方 / R=对方），提前写“仅对端”是错的。
      // 覆盖范围只落在 DB 的 integrity.coverage 与 UI 徽标上。
      coverageTag: undefined,
    }, (p) => this.deps.fs.exists(p));
    this.deps.fs.mkdir(paths.dir);
    const micTmpPath = paths.tmpPath.replace(/\.capturing\.wav$/, '.mic.capturing.wav');
    const id = this.deps.db.insertCapturing({
      device_serial: serial,
      device_name: info.name,
      phone_number_owner: info.ownNumber,
      sim_slot: info.simSlot,
      call_start_ms: startMs,
      // 起录时就知道的方向（来电会在 RINGING 预启动）；号码要等挂断才有，见 finalize
      direction: preArm ? 'in' : 'out',
      // 行账记**本次起录实际用的源**（P1 起可能是设备档案的源）：审计链逐行如实，
      // 修复路径（repairRow/Spliced）已按 row.audio_source 出口径，天然跟着走
      audio_source: cap.source,
      raw_path: paths.rawPath,
      tmp_path: paths.tmpPath,
      integrity: { conflictSuspect: false, ...(dialing ? { dialingPreArm: true } : {}) },
    });
    // D7-5 会话日志：路径挂**录音行 id**（文件名零号码 ⇒ 后续号码回填改名不动它，
    // 清理侧由 raw_path 目录+id 唯一重导出，见 sessionLog.sessionLogPathNear）
    const slog = openSessionLog({
      filePath: sessionLogPathNear(paths.rawPath, id),
      open: (p) => this.deps.fs.openAppend(p),
      write: (fd, t) => this.deps.fs.writeAppend(fd, t),
      close: (fd) => this.deps.fs.closeAppend(fd),
      now: () => this.deps.now(),
    });
    slog.line({ type: 'session-start', id, serial, preArm, dialing: !!dialing, exeSource: res.source });
    const sink = (leg: SessionLeg): ((m: string) => void) => (m) => {
      slog.line({ type: 'runner-line', leg, line: sanitizeRunnerLine(m) });
    };
    const evLegStart = (leg: SessionLeg, s: CaptureSession, attempt: number): void => {
      slog.line({
        type: 'leg-start',
        leg,
        attempt,
        pid: s.pid,
        scid: s.scid,
        deviceScid: s.deviceScid,
        source: s.source,
        conflictSuspect: !!s.conflictSuspect,
      });
    };
    // 下行路（对方）：失败重试一次；上行路（我方 MIC）：错开启动、尽力而为。
    const far = await this.startLeg(res.exe, serial, paths.tmpPath, cap.source, {
      retries: 1,
      waitMs: LEG_PRODUCE_WAIT_MS,
      onLog: sink('far'),
    });
    if (!far.session) {
      const msg = far.error ?? '起录失败';
      slog.line({ type: 'leg-failed', leg: 'far', attempts: far.retries + 1, error: sanitizeRunnerLine(msg) });
      // 任务 I：保持 fd 模型下，"起不来就没有 ActiveState"这条早退路径必须自己收口句柄，
      // 否则每次起录失败都泄漏一个 fd（平时一小时也遇不到一次，正因如此更难被发现）。
      slog.close();
      this.deps.db.finalizeRecording(id, {
        status: 'failed',
        integrity: { conflictSuspect: false, error: msg, startRetries: far.retries },
      });
      this.deps.emit({ type: 'capture-failed', id, serial, error: msg });
      this.deps.log(`起录失败 ${serial}：${msg}`);
      // 单源裁决：本通直采事实失败（能力快照可能仍说 supported——「能录」与「这次
      // 录到了」是两回事）⇒ 通知接线层按 force 口径排文件扫描；抛错不进状态机。
      this.notifyFileFallback(serial, 'failed');
      return;
    }
    evLegStart('far', far.session, far.retries);
    let mic: CaptureSession | null = null;
    let micFirstPacketMs: number | undefined;
    let micErr: string | undefined;
    // 默认 off：不再无条件开第二路。实测两路各自都有声音，但时间基准不同
    // （MIC 连续产包、下行静音期不产包：left=106.07s / right=51.88s）且两路都削顶，
    // 混在一起只会得到时间错位的假双轨。需混音或另存文件都要用户显式选择。
    // P1 设备自适应：判定改吃 cap.micFallback——resolveCaptureConfig 已折叠现行
    // 「主路已选 mic ⇒ 不另开第二路 mic」守卫（原 else-if 分支并进闸门，profile=null 时决策逐字节不变；
    // 两条 micErr 文本在本函数尾部即被丢弃，属死文案不构成行为面）。
    if (!cap.micFallback) {
      micErr = cap.source === 'mic' ? '主路已选 MIC，不另开上行路' : 'uplinkMode=off（默认不采我方：HAL 已在单条流内分好左右声道）';
    } else {
      const r = await this.startLeg(res.exe, serial, micTmpPath, 'mic', {
        retries: 0,
        waitMs: LEG_PRODUCE_WAIT_MS,
        onLog: sink('mic'),
      });
      mic = r.session;
      micFirstPacketMs = r.firstPacketAtMs;
      micErr = r.error;
      if (mic) evLegStart('mic', mic, r.retries);
      else slog.line({ type: 'leg-failed', leg: 'mic', attempts: r.retries + 1, error: sanitizeRunnerLine(micErr ?? '未知原因') });
      if (!mic) this.deps.log(`⚠ 上行路（MIC）未起，本通只会录到对方：${serial} — ${micErr ?? '未知原因'}`);
    }
    this.active.set(serial, {
      session: far.session,
      sessionMic: mic,
      recordingId: id,
      paths,
      micTmpPath,
      preArmed: preArm,
      startedAt: startMs,
      integrity: {
        conflictSuspect: !!far.session.conflictSuspect || !!mic?.conflictSuspect,
      },
      dir: paths.dir,
      sessionLog: slog,
      firstPacketAtMs: far.firstPacketAtMs,
      micFirstPacketAtMs: micFirstPacketMs,
      numberHint: null,
      // D7-6 运行态初值：段 1 占用既有基名（paths.tmpPath/micTmpPath），无任何 `.segN` 中缀
      segments: [],
      liveLegStartMs: far.firstPacketAtMs ?? startMs,
      liveTmpPath: paths.tmpPath,
      liveMicTmpPath: micTmpPath,
      blindAtMs: null,
      blindReason: null,
      restarting: false,
      restartAttempts: 0,
      lastRestartAtMs: 0,
      giveUpLogged: false,
    });
    if (far.session.conflictSuspect) {
      this.deps.db.finalizeRecording(id, { integrity: { conflictSuspect: true } });
      this.deps.log(`⚠ 检测到外部 scrcpy 会话，本路音频可能被并发捕获策略静音：${serial}`);
    }
    this.deps.emit({
      type: 'capturing',
      id,
      serial,
      startedAt: startMs,
      source: far.session.source,
      conflictSuspect: !!far.session.conflictSuspect,
    });
    void micErr;
  }

  /** 停止 + 封存。fileMissing/不可解析都按失败处理，但绝不"假装成功" */
  async finalize(serial: string, reason: string): Promise<CallRecordingRow | null> {
    const a = this.active.get(serial);
    if (!a) return null;
    this.active.delete(serial);
    const slog = a.sessionLog;
    // 任务 I：日志写入器改为**保持 fd**（原 appendFileSync 每次自开自闭，不需要收口）。
    // 这里就是 fd 的唯一收口点——任何分支（含抛错、早退）都保证关闭，否则泄漏与文件锁
    // 会让后续清理/改名失败（Windows 上尤其）。日志写入器自身永不抛，close 也只是尽力而为。
    try {
      return await this.finalizeLocked(a, serial, reason, slog);
    } finally {
      slog.close();
    }
  }

  /** finalize 主体（与旧 finalize 逐行等价；收口与 fd 生命周期由外层 finalize 统一管） */
  private async finalizeLocked(
    a: ActiveState,
    serial: string,
    reason: string,
    slog: SessionLogWriter,
  ): Promise<CallRecordingRow | null> {
    slog.line({ type: 'finalize', reason });
    let stop: StopResult | null = null;
    try {
      stop = await this.deps.stopCapture(a.session, {
        log: (m) => {
          this.deps.log(m);
          slog.line({ type: 'runner-line', leg: 'far', line: sanitizeRunnerLine(m) });
        },
      });
    } catch (e) {
      this.deps.log(`停止采集异常 ${serial}：${e instanceof Error ? e.message : String(e)}`);
    }
    // 上行路必须与主路同生命周期停掉，否则设备侧会留孤儿 app_process
    let stopMic: StopResult | null = null;
    if (a.sessionMic) {
      try {
        stopMic = await this.deps.stopCapture(a.sessionMic, {
          log: (m) => {
            this.deps.log(m);
            slog.line({ type: 'runner-line', leg: 'mic', line: sanitizeRunnerLine(m) });
          },
        });
      } catch (e) {
        this.deps.log(`停止上行路异常 ${serial}：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // D7-5：退出原因（graceful/exitedEarly＝采集器半路自死）+ 子进程退出码/信号（旁路记账）
    const evStop = (leg: SessionLeg, s: CaptureSession, r: StopResult | null): void => {
      const ex = takeChildExit(s.pid);
      slog.line({
        type: 'leg-stop',
        leg,
        graceful: !!r?.graceful,
        exitedEarly: !!r?.exitedEarly,
        exitCode: ex?.code ?? null,
        exitSignal: ex?.signal ?? null,
        error: r?.error ? sanitizeRunnerLine(r.error) : undefined,
      });
    };
    evStop('far', a.session, stop);
    if (a.sessionMic) evStop('mic', a.sessionMic, stopMic);
    const endMs = this.deps.now();
    const cfg = this.settings();

    // —— D7-6 多段分支入口：账本非空＝发生过「变盲→定格」。先把仍在盘的活段定格入账，
    //    之后所有段一起拼接出**单一主档**（master_path 语义不变 ⇒ isPlayable/appmedia/导出零改动）。
    //    账本为空＝从未断连，下面的代码路径与 D7-6 之前完全一致（tmp 命名、产物字节同）。
    let segLedger: CallRecordingSegment[] = a.segments;
    if (segLedger.length) {
      const last = this.sealSegmentLocked(a, {
        leg: 'far',
        tmpPath: a.liveTmpPath,
        rawBase: a.paths.rawPath,
        index: segLedger.length + 1,
        legStartMs: a.liveLegStartMs,
        endWallMs: endMs,
        endReason: segmentReasonFromFinalize(reason),
      });
      if (last) segLedger = [...segLedger, last];
      a.liveTmpPath = '';
    }
    // 有效段文件一次读入（拼接与逐段有声秒都吃这份内存，不二次读盘）。
    // **存在性防御在 try 之外**：seal 刚写的件理论上必在盘，但 Windows 文件锁/AV 可能瞬不可读，
    // 若在 try 外抛 ENOENT 会击穿整个 finalize、丢掉所有已定格段——宁可少拼一段也不让整行崩。
    const spliceFiles: Array<{ seg: CallRecordingSegment; buf: Buffer }> = [];
    for (const s of segLedger) {
      if (!s.rawPath || !this.deps.fs.exists(s.rawPath)) continue;
      try {
        spliceFiles.push({ seg: s, buf: this.deps.fs.readFile(s.rawPath) });
      } catch {
        /* 读不到的段跳过（下面全空守卫会兜住只剩 0 段的情形） */
      }
    }

    // 产物可用性一律走注入的 fs（不得直接读真实磁盘：既是测试需求，
    // 也因为 scrcpy 的 stderr 有无害 ERROR 行，判据只能是字节与可解析性）
    const tmpNow = a.liveTmpPath || a.paths.tmpPath;
    const present = this.deps.fs.exists(tmpNow);
    const size = present ? this.deps.fs.size(tmpNow) : 0;
    if (!segLedger.length && (!present || size < MIN_RECORDING_BYTES)) {
      const msg = size === 0 ? '采集产物为空' : `采集产物过小（${size}B），未录到有效音频`;
      slog.line({ type: 'error', where: 'artifact-check', message: msg });
      this.deps.db.finalizeRecording(a.recordingId, {
        status: 'failed',
        call_end_ms: endMs,
        captured_sec: 0,
        truncated: true,
        integrity: { ...a.integrity, ungracefulStop: !stop?.graceful, error: msg },
      });
      this.deps.emit({ type: 'capture-failed', id: a.recordingId, serial, error: msg });
      return this.deps.db.getCallRecording(a.recordingId);
    }
    if (segLedger.length && !spliceFiles.length) {
      // 分段全空（如起录即断、每一路都没产字节）：**盲区账必须入库**——
      // 不许假装成功，也不许把「确实断过」的事实混进普通 failed 行丢账
      const msg = '各采集段均无有效音频（断连重启链）';
      const led = computeSpliceLedger(segLedger);
      slog.line({ type: 'error', where: 'artifact-check', message: msg });
      this.deps.db.finalizeRecording(a.recordingId, {
        status: 'failed',
        call_end_ms: endMs,
        captured_sec: 0,
        truncated: true,
        integrity: {
          ...a.integrity,
          ungracefulStop: !stop?.graceful,
          error: msg,
          segments: segLedger,
          splice: segLedger.length >= 2 ? true : undefined,
          gapSec: led.gapSec || undefined,
        },
      });
      this.deps.emit({ type: 'capture-failed', id: a.recordingId, serial, error: msg });
      return this.deps.db.getCallRecording(a.recordingId);
    }

    try {
      let rawBuf: Buffer;
      if (segLedger.length) {
        // 拼接＝PCM 顺序连接、**零填充**（基线 1：gap 是数据缺失不是静音，不进音频时长）
        rawBuf = spliceFiles.length >= 2
          ? concatWavPcm(spliceFiles.map((x) => x.buf))
          : spliceFiles[0].buf;
        // 逐段有声秒：对该段**原始件**实测（与主档整测一次是两个不同对象的测量，非双记账）
        if (segLedger.length >= 2) {
          for (const x of spliceFiles) {
            const av = analyzeWavBuffer(x.buf);
            if (av) x.seg.voicedSec = round1(av.voicedSec);
          }
        }
      } else {
        rawBuf = this.deps.fs.readFile(tmpNow);
      }
      const loss = rawLoss(rawBuf);
      const repaired = repairWav(rawBuf);
      // 先把 repaired 的一切用途在此处用尽（哈希、标量、落盘），后面不再引用它：
      // V8 以“最后一次使用”为变量生命期终点，这样 raw 副本在算主档前就可回收，
      // 30 分钟通话的 48k 立体声 raw 约 345MB，少一份同时存活的大拷贝。
      // （彻底解法是流式写 + 分段落盘——D7-6 的分段定格落盘已把这条推进了一半）
      // ⚠ raw_sha256 语义分叉（F-6）：单段行＝raw_path 那个文件的哈希（自洽，可「按 raw_path 重算校验」）。
      //    **拼接行＝sha256(整组段件的规范 concat)，而 raw_path 列只指段 1**（下方 finalizeRecording）。
      //    所以对拼接行，「拿 raw_path 文件重算比对 raw_sha256」必不匹配——这不是篡改。
      //    取证重算须按 integrity.segments[].rawPath 整组重拼再哈希，或直接信 master_sha256
      //    （master 是单文件、对拼接行仍逐字节成立）。同式见 repairRowSpliced 与 types.d.ts 列注。
      const rawSha = this.deps.sha256(repaired.buffer);
      // 多段的每一段在 seal 时都已回填过头（能进账本的就是 repaired 规范件）
      const rawWasRepaired = segLedger.length ? true : repaired.repaired;
      if (!segLedger.length) {
        // 单段：既有行为逐字节保持（回填头 → 写 paths.rawPath）
        this.deps.fs.writeFile(a.paths.rawPath, repaired.buffer);
      }
      // 多段：各段原始件在 seal 时已各自落盘且**永不再改写**（基线 2），此处不写 raw
      const micPresent = !!a.liveMicTmpPath && this.deps.fs.exists(a.liveMicTmpPath)
        && this.deps.fs.size(a.liveMicTmpPath) >= MIN_RECORDING_BYTES;
      let micBuf: Buffer | null = null;
      if (micPresent) {
        try {
          micBuf = this.deps.fs.readFile(a.liveMicTmpPath);
        } catch {
          micBuf = null;
        }
      }
      // 主档布局由**实测**决定，不再无条件混单声道、也不再混第二路 MIC：
      // 本机 HAL 已在一条 voice-call 流里把双方分好左右声道（离线复算：L 基频 122Hz
      // 男声=我方、R 236Hz 女声=IVR，两路相关系数 0、相同样本比 0.00），旧实现
      // 无条件 downmix + 整条峰值归一化，既销毁分离又把响的一方压住 ⇒ "只有机器人"。
      const master: MasterResult = toMasterWav(rawBuf);
      const an = master.analysis;
      // 决策 C：coverage 只说管线口径，“里面是不是还有第二个人”另存 selfBleedSuspected。
      // P1 设备自适应：source 口径吃**本通实际源**（session 行账；起录时 resolveCapture 定、
      // 重启路同续，见上）而非现读设置——口径描述的是**这个文件**，档案/全局中途被改不得倒写事实
      // （repairRow* 早已按 row.audio_source 出口径，同纪律；静态配置下与改前逐字节等价）。
      const cov = describeCoverage({
        analysis: an,
        source: a.session.source,
        layout: master.layout,
        bleed: master.bleed,
      });
      this.deps.fs.writeFile(a.paths.masterPath, master.buffer);
      // 只有用户显式选"MIC 兜底"时才把我方另存为**独立文件**（各自时间基准，
      // 绝不混音、绝不声称同轴双轨）。混音路径已删除：拿墙钟差补包序号轴是错的。
      // P1 设备自适应：判据从「现读设置」换成「micBuf 存在」——服务**只会在起录时
      // cap.micFallback=true 才起 mic 路**（armLocked 同一道闸），所以伴生件在场本身就是
      // 当时意愿的证明；中途改档案/全局不得销毁已采证据（静态配置下 micBuf 非 null
      // ⇔ 现行条件成立，逐字节等价；差异仅在通话中途改配置的边缘，语义向"证据完整"修正）。
      let micFilePath: string | undefined;
      if (micBuf !== null) {
        // S23：命名式收编为 paths.micPathOf（单一出处），与改名/物理删除点同一条式
        micFilePath = micPathOf(a.paths.masterPath);
        this.deps.fs.writeFile(micFilePath, toMasterWav(micBuf).buffer);
      }
      // （原「micBuf 在场但判据不满足→丢弃伴生件」的 else 分支随判据换源一并出局：
      //  伴生件在场即起录时的意愿证明，不存在「在场又该丢」的组合；
      //  tmp 的物理清理统一由下方 micPresent 收尾块负责，行为不变。）
      // 单段删采集 tmp；多段的 tmp 已在 seal 时被消费式 rename 出局，无需再删
      if (!segLedger.length) {
        try {
          this.deps.fs.rm(tmpNow);
        } catch {
          /* 临时文件删不掉不影响证据 */
        }
      }
      if (micPresent) {
        try {
          this.deps.fs.rm(a.liveMicTmpPath);
        } catch {
          /* 同上 */
        }
      }
      // 墙钟覆盖 vs 包时长必须分开记账：voice-call 源在拨号/未接通/双方沉默时
      // **根本不产包**，所以"文件比通话短"是结构性正常，只有墙钟缺口才是真丢。
      const wallSec = Math.max(0, (endMs - a.startedAt) / 1000);

      // 整程没 promote 到 OFFHOOK = 从未接通（秒挂/拒接/忙音）：文件里可能只有回铃音、
      // 没有对话内容，不配花一次云端额度。必须在 integrity 构建之前写，
      // 否则下面 {...a.integrity} 已经把旧值拷走了（第一版就踩了这个顺序坑）。
      if (a.preArmed) a.integrity.noConnect = true;
      // D7-6 拼接账（仅定格段 ≥2 时入库；从未断连行的 integrity 键集与 D7-6 之前完全一致）
      const led = segLedger.length >= 2 ? computeSpliceLedger(segLedger) : null;
      const integrity: CallRecordingIntegrity = {
        ...a.integrity,
        ungracefulStop: !stop?.graceful || (micFilePath && a.sessionMic ? !stopMic?.graceful : undefined),
        // 采集器半路自己死了（被杀/崩/看门狗）：墙钟照旧算得满、WAV 头也可能完好，
        // 不另记一笔就会以“完整录音”的面目入库（评审 P2-9，取证工具不可有这种静默完整）。
        // D7-6：定格入账本身就意味着该段采集器在叫停前已没了——盲区不伪装成完整。
        collectorDiedEarly: stop?.exitedEarly || (micFilePath ? !!stopMic?.exitedEarly : undefined)
          || (segLedger.length ? true : undefined) || undefined,
        repaired: rawWasRepaired,
        lostSec: loss.lostSec || undefined,
        // P1：与上方 coverage 同源——本通实际源（session 行账）说了算，静态配置下与改前逐字节等价
        streamMode: master.layout === 'stereo' ? 'stereo-self-peer' : (a.session.source === 'mic' ? 'mono-mic' : 'mono-far'),
        coverage: cov.coverage,
        // 串音实测：只在“仅对端通道”口径下才报，且只当旗标不当结论
        selfBleedSuspected: cov.selfBleedSuspected,
        selfBleedEvidence: cov.bleed
          ? {
            separation: cov.bleed.separation,
            framesSampled: cov.bleed.framesSampled,
            clustersHz: cov.bleed.clusters.map((c) => c.centerHz),
          }
          : undefined,
        // 口径层缺哪一侧：由 coverage 直接得出，不再拿声道数推定
        uplinkMissing: cov.coverage === 'peer-only' ? true : undefined,
        downlinkMissing: cov.coverage === 'self-only' ? true : undefined,
        micFilePath,
        // 首包/末包到达墙钟：只有这两个量加包时长才能重建时间轴（旧字段
        // legStartOffsetMs 拿它去补包序号轴，是上一版立体声错位的根因，已删）
        firstPacketAtMs: a.firstPacketAtMs,
        wallEndMs: endMs,
        wallSec: Math.round(wallSec * 10) / 10,
        packetSec: Math.round(master.durationSec * 10) / 10,
        voicedSec: Math.round(an.voicedSec * 10) / 10,
        overlapSec: Math.round(an.overlapSec * 10) / 10,
        verdict: an.verdict,
        correlation: an.correlation,
        channelStats: an.channels.map((c) => ({
          voicedSec: Math.round(c.voicedSec * 10) / 10,
          rms: c.rms,
          peak: c.peak,
          f0MedianHz: c.f0MedianHz,
        })),
        channelGains: master.channelGains,
        // D7-6：拼接账。offsetSec 单点来自 computeSpliceLedger（gap 不进偏移＝基线 1 推论），
        // 渲染层「已拼接徽标/缺口标记/诊断区」只读这三键，不得自行再算一套。
        // 显式 undefined＝**清掉在途 restart 持久化过的半成品 segments**（merge 语义下
        // spread {} 是"不动"，会留下无 splice 旗的孤儿账本；JSON.stringify 丢 undefined 键，
        // 单段行的 integrity 键集与 D7-6 之前逐键一致）。
        segments: led ? segLedger.map((s, k) => ({ ...s, offsetSec: led.offsets[k] })) : undefined,
        splice: led ? true : undefined,
        gapSec: led ? led.gapSec : undefined,
        // D13-6：重启次数持久化进 integrity，供渲染层警示分级用（不另开列，随 integrity_json 走）
        restartAttempts: a.restartAttempts || undefined,
      };
      const truncated = loss.truncated || loss.lostSec > 0.5 || !!a.integrity.multiCall || !!stop?.exitedEarly;
      // Q6=A：自动路径保守——未接通不送云端；但人工在列表上点「转写」必须照办：
      // 自动化不出意外，人的意图不被代劳。
      const gating = resolveGating(cfg);
      const auto = autoAsrDecision({
        allowed: gating.allowed,
        // 只用**我们确实知道的**事实：整程没进 OFFHOOK = 未接通。
        // 话单 bill=0 不在这里判：封存时话单往往还没到，
        // 等它到了再回头改判会把人已批准的文本删掉，那是更坏的行为。
        noConnect: !!a.integrity.noConnect,
      });
      if (auto.status === 'skipped' && auto.reason) this.deps.log(`#${a.recordingId} 不自动转写：${auto.reason}`);
      this.deps.db.finalizeRecording(a.recordingId, {
        status: 'finalized',
        call_end_ms: endMs,
        // 墙钟覆盖时长：与话单同量纲，才能判断“是不是真漏录了一段”。包时长/有声时长
        // 另记 integrity.packetSec / voicedSec —— 静音期不产包是结构性的，拿包时长去比
        // 话单会让每一通正常电话都报“少了 N 秒”。
        captured_sec: Math.round(wallSec * 10) / 10,
        // D7-6：多段行的 raw_path 列＝第一个有产物的段文件（通常就是段 1 基名件）；
        // 全部段文件的枚举删单一出处＝integrity.segments 账本（见 purgeExpiredRaw）
        raw_path: segLedger.length ? (spliceFiles[0].seg.rawPath ?? null) : a.paths.rawPath,
        raw_size: segLedger.length
          ? spliceFiles.reduce((n, x) => n + (x.seg.bytes ?? 0), 0)
          : this.deps.fs.size(a.paths.rawPath),
        raw_sha256: rawSha,
        master_path: a.paths.masterPath,
        master_size: this.deps.fs.size(a.paths.masterPath),
        master_sha256: this.deps.sha256(master.buffer),
        raw_expires_ms: cfg.rawKeepDays > 0 ? endMs + cfg.rawKeepDays * 86_400_000 : endMs,
        sample_rate: master.sampleRate,
        channels: master.channels,
        truncated,
        integrity,
        asr_status: auto.status,
        asr_error: auto.reason || null,
        // 挂断时才拿到的号码补写在此；文件名里的号码需给 fs 端口加 rename，本轮未做
        number: a.numberHint ?? null,
      });
      // D7-5 包统计小结：**直接引用上面 integrity 的同一份数字**（零双记账纪律），
      // 日志行与 integrity_json 永远同源，事故取证可交叉核对而无需第三处誊写
      slog.line({
        type: 'summary',
        reason,
        wallSec: integrity.wallSec ?? 0,
        packetSec: integrity.packetSec ?? 0,
        voicedSec: integrity.voicedSec ?? 0,
        truncated,
        ungracefulStop: !!integrity.ungracefulStop,
        collectorDiedEarly: !!integrity.collectorDiedEarly,
        repaired: !!integrity.repaired,
        coverage: String(integrity.coverage ?? 'unknown'),
        verdict: String(integrity.verdict ?? 'unknown'),
      });
      this.lastFinalized.set(serial, a.recordingId);
      // 未接通的行不排队（省额度），但记录与音频照旧保留
      // F-5（James 终裁背书，勿"修"回逐段送）：拼接主档走既有 asrQueue **整份提交**（内部 ≤180s 分片）。
      //   时基＝音频位置，与基线 6「逐段送识别 + 前段累计偏移合并」**语义等价**——gap 不入偏移、
      //   dialogue 形状不变、asr_text 仍由 segmentsToAsrText 单点投影；逐段送需 N×submit/跨段部分失败/
      //   consent 重判，为罕见断连路径引入大得多的面，故取整份送。此单点为准，勿多处复述。
      if (auto.status === 'queued') this.deps.asr.enqueue(a.recordingId);
      // 封存完成是第二个会合时刻：话单可能比本行更早到（那时本行还不存在），只能在这补挂。
      await this.linkPending(serial);
      this.deps.emit({
        type: 'finalized',
        id: a.recordingId,
        serial,
        masterPath: a.paths.masterPath,
        capturedSec: Math.round(wallSec * 10) / 10,
        truncated,
        // D7-6：拼接徽标数据随事件直达（渲染层免二次拉行；单段行三键缺省）
        ...(led ? { splice: true, segmentCount: segLedger.length, gapSec: led.gapSec } : {}),
      });
      this.deps.log(
        `已封存 ${a.paths.masterPath}（墙钟 ${wallSec.toFixed(1)}s / 音频 ${master.durationSec.toFixed(1)}s / 有声 ${an.voicedSec.toFixed(1)}s`
          + ` · ${cov.coverage}${cov.selfBleedSuspected ? '+疑似我方串音' : ''}`
          + (led ? ` · 拼接 ${segLedger.length} 段/缺 ${led.gapSec}s` : '')
          + ` · ${reason}）`,
      );
      return this.deps.db.getCallRecording(a.recordingId);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      slog.line({ type: 'error', where: 'seal', message: sanitizeRunnerLine(msg) });
      this.deps.db.finalizeRecording(a.recordingId, {
        status: 'failed',
        call_end_ms: endMs,
        truncated: true,
        integrity: { ...a.integrity, error: `封存失败：${msg}` },
      });
      this.deps.emit({ type: 'capture-failed', id: a.recordingId, serial, error: msg });
      return this.deps.db.getCallRecording(a.recordingId);
    }
  }

  /**
   * 话单提示入队（per-serial FIFO）。此前是一个槽位：两通相隔很近且 bill#1 晚于 rec#1 封存时，
   * bill#2 会直接覆盖 bill#1 ⇒ bill#1 永久丢失、rec#2 又去抢别人的话单（真机 P0-1 的一半）。
   */
  /** 录制中才查（空闲稳态不额外发命令），一旦判定为第二路就落库标记并告警 */
  private async checkMultiCall(serial: string): Promise<void> {
    const a = this.active.get(serial);
    if (!a || a.integrity.multiCall || !this.deps.readCallCounts) return;
    try {
      const c = await this.deps.readCallCounts(serial);
      if (!isMultiCall(c)) return;
      a.integrity.multiCall = true;
      a.integrity.callCounts = c;
      a.sessionLog.line({ type: 'multi-call', offhook: c.offhook, ringing: c.ringing });
      this.deps.db.finalizeRecording(a.recordingId, { integrity: { multiCall: true, callCounts: c }, truncated: true });
      this.deps.log(`检测到第二路通话（offhook=${c.offhook} ringing=${c.ringing}），已标记 multiCall：${serial}`);
    } catch { /* 计数查不到不影响主链路 */ }
  }

  private pushCallHint(
    serial: string,
    hint: { number?: string | null; time?: string | null; android_id?: string | null; duration?: string | null; direction?: string | null; atMs: number },
  ): void {
    const q = (this.pendingCallData.get(serial) ?? []).filter((h) => this.deps.now() - h.atMs <= LINK_REUSE_MS);
    q.push(hint);
    this.pendingCallData.set(serial, q.slice(-PENDING_HINT_MAX));
  }

  /**
   * 会合：逐行（新到老）取第一个能过门禁且未被消费的话单提示。
   * 此前是逐提示扫全部行且命中后不 break ⇒ 同一个 hint 连挂多行，一条话单被两条采集行同时占用。
   */
  private async linkPending(serial: string): Promise<void> {
    const now = this.deps.now();
    const hints = (this.pendingCallData.get(serial) ?? []).filter((h) => now - h.atMs <= LINK_REUSE_MS);
    if (!hints.length) { this.pendingCallData.delete(serial); return; }
    this.pendingCallData.set(serial, hints);
    const rows = this.deps.db.listUnlinkedForDevice(serial, 5);
    if (!rows.length) return;                              // 本行还没封存完，等下一个会合时刻
    const used = new Set<number>();
    for (const r of rows) {
      // 评审 P1-2：hint 按与本行时间的 |Δ| 升序试，不按到达序。listUnlinkedForDevice 是 DESC
      // （新行先）而 hints 是 FIFO（旧 hint 先），原来的 first-fit 会让新行先吃到旧 hint；
      // 一条因自身行失败而永不消费的旧 hint 会在 10 分钟 TTL 窗内劫持后续所有会合。
      for (const i of orderHintsByDelta(hints, r.call_start_ms)) {
        if (used.has(i)) continue;
        const h = hints[i];
        if (await this.linkCall(r.id, { serial, number: h.number ?? null, timeLike: h.time ?? '', androidId: h.android_id ?? null })) {
          used.add(i);
          break;                                           // 一行只吃一个提示
        }
      }
    }
    const left = hints.filter((_, i) => !used.has(i));
    if (left.length) this.pendingCallData.set(serial, left); else this.pendingCallData.delete(serial);
  }

  /**
   * 把录音挂到正确的话单上并回填 calls.recording_file。
   * 幂等：已挂过的行直接返回成功，绝不把已正确的值改成另一行；
   * 回填值一律取自匹配到的那一行话单（getCallSnapshot），不吃调用方传参，
   * 仍结掉“从相邻行拿数据”这一类错位。
   */
  async linkCall(
    id: number,
    args: { serial: string; number?: string | null; timeLike?: string | null; androidId?: string | null },
  ): Promise<boolean> {
    const row = this.deps.db.getCallRecording(id);
    if (!row) return false;
    if (row.call_id) return true;
    const callId = this.deps.db.findCallIdNear({
      device_id: args.serial,
      number: args.number ?? row.number ?? null,
      timeLike: args.timeLike || '',
      android_id: args.androidId ?? null,
      call_start_ms: row.call_start_ms,
      direction: row.direction ?? null,
      exclude_call_ids: this.deps.db.linkedCallIds(id),
    });
    if (!callId) return false;
    const snap = this.deps.db.getCallSnapshot(callId);
    const number = snap?.number ?? args.number ?? row.number ?? null;
    this.deps.db.finalizeRecording(id, {
      call_id: callId,
      android_call_id: args.androidId ?? row.android_call_id ?? null,
      // bill_duration_sec 只能来自匹配到的那一行，不得从参数/相邻行取
      bill_duration_sec: parseDurationToSec(snap?.duration ?? null),
      direction: row.direction ?? snap?.direction ?? null,
      number,
      master_path: row.master_path,
    });
    if (number) this.applyNumberRename(id, number);
    return true;
  }

  /**
   * R1：人工触发重跑匹配。先清关联（保留 number），再走一次“采集行挑话单”的最近匹配。
   * 没命中就保持 call_id IS NULL，由下一次会合继续重试；幂等，可重复点。
   */
  async relink(id: number): Promise<{ ok: boolean; linked: boolean; number: string | null }> {
    const row = this.deps.db.getCallRecording(id);
    if (!row) return { ok: false, linked: false, number: null };
    this.deps.db.clearCallLink(id);
    const serial = row.device_serial;
    const hints = this.pendingCallData.get(serial) ?? [];
    // 同样按 |Δ| 升序，不拿“最早到达”的 hint 先试（评审 P1-2）
    for (const i of orderHintsByDelta(hints, row.call_start_ms)) {
      const h = hints[i];
      if (
        await this.linkCall(id, {
          serial,
          number: h.number ?? null,
          timeLike: h.time ?? '',
          androidId: h.android_id ?? null,
        })
      ) {
        const after = this.deps.db.getCallRecording(id);
        return { ok: true, linked: !!after?.call_id, number: after?.number ?? null };
      }
    }
    // 无可用 hint：直接按 call_start_ms 做时间最近匹配（分支 3）
    await this.linkCall(id, { serial });
    const after = this.deps.db.getCallRecording(id);
    return { ok: true, linked: !!after?.call_id, number: after?.number ?? null };
  }

  /**
   * R4：手动补号。写回 call_recordings.number 并按真号改名；
   * 不强行造话单关联（补号不等于拿到话单），但会顺手再跑一次匹配。
   */
  async setNumber(id: number, rawNumber: string): Promise<{ ok: boolean; error?: string; linked?: boolean; number?: string | null }> {
    const number = String(rawNumber ?? '').trim();
    if (!/^[0-9+\-*#]{3,24}$/.test(number)) {
      return { ok: false, error: '号码格式不对：只允许数字与 + - * #，长度 3-24' };
    }
    const row = this.deps.db.getCallRecording(id);
    if (!row) return { ok: false, error: '记彔不存在' };
    this.deps.db.patchRecordingNumber(id, number);
    this.applyNumberRename(id, number);
    const r = await this.relink(id);
    const after = this.deps.db.getCallRecording(id);
    return { ok: true, linked: r.linked, number: after?.number ?? number };
  }

  /**
   * P2：号码回填后把文件名里的「未知号码」改成真号。
   * 重名避让沿用 baseFileName + _n 后缀约定；原名写入 integrity.renamedFrom 以保留证据链。
   */
  private applyNumberRename(id: number, number: string): void {
    const row = this.deps.db.getCallRecording(id);
    if (!row?.master_path) return;
    // D7-6：拼接行**不改名**——段文件们各带自己的 `.segN.raw.wav` 路径，且 integrity.segments
    // 是清理/诊断的权威真值；改一个主档名会让其余段名与账本集体脱钩（漏删 + 诊断指向错路径）。
    // 号码仍写进 call_recordings.number 列（setNumber 已单独落库），只是文件名保留「未知号码」基名。
    let micLedger: string | null = null;
    try {
      const ig = JSON.parse(row.integrity_json ?? 'null') as
        { splice?: boolean; segments?: unknown; micFilePath?: unknown } | null;
      if (ig?.splice === true || (Array.isArray(ig?.segments) && ig.segments.length >= 2)) {
        this.deps.log(`拼接录音 #${id} 跳过改名（段账本为路径唯一真值）：${number}`);
        return;
      }
      // S23：MIC 伴生件的权威路径（账本与主档同事务落库）
      if (typeof ig?.micFilePath === 'string' && ig.micFilePath) micLedger = ig.micFilePath;
    } catch {
      /* 解析不了 integrity 就按普通行走改名（既有行为）；MIC 走下面的按名反推兜底 */
    }
    const dir = path.dirname(row.master_path);
    // 改名不能把覆盖范围标弄丢（它只存在于文件名里）
    const keptTag = /_(仅对端|双方混音未验证)\.wav$/.exec(row.master_path)?.[1];
    const mk = (suffix?: string): string =>
      path.join(dir, `${baseFileName({ number, direction: row.direction, startMs: row.call_start_ms, coverageTag: keptTag })}${suffix ?? ''}.wav`);
    let target = mk('');
    if (target === row.master_path) return;                       // 已经是真号名，不动
    for (let n = 2; this.deps.fs.exists(target); n++) {
      target = path.join(dir, `${baseFileName({ number, direction: row.direction, startMs: row.call_start_ms, coverageTag: keptTag })}_${n}.wav`);
    }
    const newRaw = mk('.raw');
    try {
      this.deps.fs.rename(row.master_path, target);
      const oldRaw = row.raw_path;
      let rawPath = row.raw_path;
      if (oldRaw && oldRaw !== newRaw && this.deps.fs.exists(oldRaw)) {
        this.deps.fs.rename(oldRaw, newRaw);
        rawPath = newRaw;
      }
      // S23：MIC 伴生件（`_我方MIC.wav`）随主档一起改名并更新账本 micFilePath——只改主档
      // 会让伴生件名滞后、integrity.micFilePath 指向已不存在的路径（谎指针）。
      // 旧路径优先账本值，缺失/账本坏时按主档名反推（micPathOf＝与封存点同一条式，单一出处）。
      // 失败只记日志、不拖垮主档改名：micFilePath 保持原值＝账本与文件仍一致，仅名滞后。
      let micPatch: { micFilePath?: string } = {};
      const oldMic =
        [micLedger, micPathOf(row.master_path)].find((p): p is string => !!p && this.deps.fs.exists(p)) ?? null;
      if (oldMic) {
        const newMic = micPathOf(target);
        try {
          // 目标名已被占用 ⇒ 那是别人的文件，绝不覆盖（宁名滞后不毁他人含声件）
          if (newMic !== oldMic && !this.deps.fs.exists(newMic)) {
            this.deps.fs.rename(oldMic, newMic);
            micPatch = { micFilePath: newMic };
          }
        } catch (e) {
          this.deps.log(
            `MIC 伴生件改名失败 #${id}（账本保持原指针）：${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
      this.deps.db.renameRecording(
        id,
        { master_path: target, raw_path: rawPath },
        { renamedFrom: row.master_path, ...micPatch },
      );
      this.deps.log(`已按真号改名 #${id}：${path.basename(target)}`);
    } catch (e) {
      // 改名失败不影响录音本身：路径字段保持原值，内容仍完整可听
      this.deps.log(`录音改名失败 #${id}：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * 一次性会话日志写入（boot-repair 等启动恢复事件用）。
   *
   * 任务 I：written 句柄模型下，"用一次就走"的调用方必须自己收口，否则每恢复一行
   * 就漏一个 fd。此处 open→line→close 一气呵成，写入失败照样被 writer 吞（旁路记账纪律）。
   */
  private appendOneShotLog(nearPath: string, id: number, ev: SessionLogEventInput): void {
    const w = openSessionLog({
      filePath: sessionLogPathNear(nearPath, id),
      open: (p) => this.deps.fs.openAppend(p),
      write: (fd, t) => this.deps.fs.writeAppend(fd, t),
      close: (fd) => this.deps.fs.closeAppend(fd),
      now: () => this.deps.now(),
    });
    try {
      w.line(ev);
    } finally {
      w.close();
    }
  }

  /** 启动恢复：把 aborted 行的 WAV 头修好并重建主档，成功则升级为可播 */
  private repairRow(id: number, storedPath: string | null, serial: string, startMs: number): boolean {
    try {
      const row = this.deps.db.getCallRecording(id);
      const cand = [storedPath, row?.raw_path].filter((p): p is string => !!p);
      // 原始件是 .raw.wav；崩溃时可能还停在 .capturing.wav
      const tmpLike = cand.map((p) => p.replace(/\.raw\.wav$/, '.capturing.wav'));
      const found = [...cand, ...tmpLike].find((p) => this.deps.fs.exists(p)) ?? null;
      // D7-6：崩溃前已发生过断连重启的行（restart-ok 已把段账持久化）走**分段恢复**——
      // 只修单件会把已有段悄悄丢掉，那是比不修更坏的谎。
      let storedSegs: CallRecordingSegment[] = [];
      try {
        const ig = JSON.parse(row?.integrity_json ?? 'null') as { segments?: unknown } | null;
        if (ig && Array.isArray(ig.segments) && ig.segments.length) storedSegs = ig.segments as CallRecordingSegment[];
      } catch {
        storedSegs = [];
      }
      if (storedSegs.length) return this.repairRowSpliced(id, row, storedSegs, found, serial, startMs);
      if (!found) return false;
      const rawBuf = this.deps.fs.readFile(found);
      if (rawBuf.length < MIN_RECORDING_BYTES) return false;
      const info = parseWav(rawBuf);
      if (info.dataUsable <= 0) return false;
      const repaired = repairWav(rawBuf);
      const rawPath = repaired.buffer === rawBuf ? found : found.replace(/\.capturing\.wav$/, '.raw.wav');
      if (rawPath !== found) this.deps.fs.writeFile(rawPath, repaired.buffer);
      const master = toMasterWav(rawBuf);
      const masterPath = rawPath.replace(/\.raw\.wav$/, '.wav');
      this.deps.fs.writeFile(masterPath, master.buffer);
      // 恢复行同样必须带双字段：不写 coverage 会让 UI 退到默认口径，等于默默说谎。
      const src = row?.audio_source ?? 'voice-call';
      const cov = describeCoverage({
        analysis: master.analysis,
        source: src,
        layout: master.layout,
        bleed: master.bleed,
      });
      this.deps.db.finalizeRecording(id, {
        status: 'finalized',
        raw_path: rawPath,
        raw_size: this.deps.fs.size(rawPath),
        raw_sha256: this.deps.sha256(repaired.buffer),
        master_path: masterPath,
        master_size: this.deps.fs.size(masterPath),
        master_sha256: this.deps.sha256(master.buffer),
        captured_sec: Math.round(master.durationSec * 10) / 10,
        sample_rate: master.sampleRate,
        channels: master.channels,
        integrity: {
          repaired: true,
          coverage: cov.coverage,
          selfBleedSuspected: cov.selfBleedSuspected,
          verdict: master.analysis.verdict,
          streamMode: master.layout === 'stereo' ? 'stereo-self-peer' : (src === 'mic' ? 'mono-mic' : 'mono-far'),
          packetSec: Math.round(master.durationSec * 10) / 10,
          voicedSec: Math.round(master.analysis.voicedSec * 10) / 10,
        },
        asr_status: resolveGating(this.settings()).allowed ? 'queued' : 'skipped',
      });
      // D7-5：崩溃前那份会话日志已在盘上，这里向同一文件续记恢复事件。
      // 一次性写入：写完立刻关句柄（任务 I 起保持 fd，别处一律 finalize 收口，此处自管）。
      this.appendOneShotLog(rawPath, id, { type: 'boot-repair' });
      this.deps.log(`启动恢复：#${id}（${serial} @${startMs}）已修头升级为可播`);
      this.deps.asr.enqueue(id);
      return true;
    } catch (e) {
      this.deps.log(`启动恢复 #${id} 失败：${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  /**
   * D7-6 崩溃在多段行上的启动恢复：按持久化段账收集**所有还在盘的段** + 修好在途未定格
   * 的活段（如有），拼接出单一主档。缺的时间戳不猜（boot 行 legStartMs/endWallMs 缺失 ⇒
   * 该相邻对 gap 记 0）；恢复行必带 truncated/collectorDiedEarly——断连链行伪装完整是谎。
   */
  private repairRowSpliced(
    id: number,
    row: CallRecordingRow | null,
    storedSegs: CallRecordingSegment[],
    foundLive: string | null,
    serial: string,
    startMs: number,
  ): boolean {
    try {
      const known = new Set(storedSegs.map((s) => s.rawPath));
      const files: Array<{ seg: CallRecordingSegment; buf: Buffer }> = [];
      for (const s of storedSegs) {
        if (s.rawPath && this.deps.fs.exists(s.rawPath)) {
          files.push({ seg: { ...s }, buf: this.deps.fs.readFile(s.rawPath) });
        }
      }
      // 在途未定格的那一路（raw_path 列指向的 tmp/raw）：修头成段件并入账尾
      if (foundLive && !known.has(foundLive) && this.deps.fs.size(foundLive) >= MIN_RECORDING_BYTES) {
        try {
          const repaired = repairWav(this.deps.fs.readFile(foundLive));
          const dest = foundLive.replace(/\.capturing\.wav$/, '.raw.wav');
          if (dest !== foundLive) this.deps.fs.writeFile(dest, repaired.buffer);
          files.push({
            seg: {
              index: 0, // 下面统一重排
              rawPath: dest,
              wallSec: 0,
              packetSec: round1(repaired.info.durationSec),
              endReason: 'boot-repair',
              bytes: this.deps.fs.size(dest),
            },
            buf: repaired.buffer,
          });
        } catch {
          /* 在途件不可解析：保住已定格段，不拖垮整行恢复 */
        }
      }
      if (!files.length) return false;
      files.forEach((f, k) => { f.seg.index = k + 1; });
      const rawBuf = files.length >= 2 ? concatWavPcm(files.map((f) => f.buf)) : files[0].buf;
      for (const f of files) {
        if (f.seg.voicedSec === undefined) {
          const av = analyzeWavBuffer(f.buf);
          if (av) f.seg.voicedSec = round1(av.voicedSec);
        }
      }
      const ledger = files.map((f) => f.seg);
      const led = ledger.length >= 2 ? computeSpliceLedger(ledger) : null;
      const master = toMasterWav(rawBuf);
      const masterPath = masterPathOfPiece(row?.raw_path ?? (ledger.find((s) => s.rawPath)?.rawPath as string));
      this.deps.fs.writeFile(masterPath, master.buffer);
      const src = row?.audio_source ?? 'voice-call';
      const cov = describeCoverage({
        analysis: master.analysis,
        source: src,
        layout: master.layout,
        bleed: master.bleed,
      });
      const firstRaw = ledger.find((s) => s.rawPath)?.rawPath ?? null;
      this.deps.db.finalizeRecording(id, {
        status: 'finalized',
        raw_path: firstRaw,
        raw_size: ledger.reduce((n, s) => n + (s.bytes ?? 0), 0),
        // 同 finalize：拼接恢复行 raw_sha256＝整组段件 concat 的哈希，raw_path 只指第一个有产物的段
        // （取证重算按 integrity.segments 整组或信 master_sha256，勿按 raw_path 单文件比对，见 finalize F-6 注）
        raw_sha256: this.deps.sha256(rawBuf),
        master_path: masterPath,
        master_size: this.deps.fs.size(masterPath),
        master_sha256: this.deps.sha256(master.buffer),
        captured_sec: Math.round(master.durationSec * 10) / 10,
        sample_rate: master.sampleRate,
        channels: master.channels,
        truncated: true,
        integrity: {
          repaired: true,
          collectorDiedEarly: true,
          coverage: cov.coverage,
          selfBleedSuspected: cov.selfBleedSuspected,
          verdict: master.analysis.verdict,
          streamMode: master.layout === 'stereo' ? 'stereo-self-peer' : (src === 'mic' ? 'mono-mic' : 'mono-far'),
          packetSec: Math.round(master.durationSec * 10) / 10,
          voicedSec: Math.round(master.analysis.voicedSec * 10) / 10,
          // 同 finalize：≥2 段才写拼接账；单件恢复行显式 undefined 清掉在途半成品（见 finalize 注）
          segments: led ? ledger.map((s, k) => ({ ...s, offsetSec: led.offsets[k] })) : undefined,
          splice: led ? true : undefined,
          gapSec: led ? led.gapSec : undefined,
        },
        asr_status: resolveGating(this.settings()).allowed ? 'queued' : 'skipped',
      });
      this.appendOneShotLog((firstRaw ?? masterPath) as string, id, { type: 'boot-repair' });
      this.deps.log(
        `启动恢复（分段）：#${id}（${serial} @${startMs}）已按 ${ledger.length} 段拼接升级为可播`
        + (led ? `，缺 ${led.gapSec}s` : ''),
      );
      this.deps.asr.enqueue(id);
      return true;
    } catch (e) {
      this.deps.log(`启动恢复（分段）#${id} 失败：${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  /**
   * P3 校准暂停：暂停指定设备的自动 arm（真通话探针期间该设备不进采集状态机）。幂等——
   * 重复暂停同一 serial 无副作用。**内存态，不落库、进程重启即清空**（设计文档 §3.0 纪律 4）。
   * 若该设备此刻正在采集，本方法**不打断在途采集**（只挡后续 arm 起新录）——
   * 与在途通话抢一路会撕断证据；向导的 busy 守卫（activeList）已在此之前挡住「采集未结束就校准」。
   */
  pauseArm(serial: string): void {
    if (!serial) return;
    this.pausedSerials.add(serial);
  }

  /** 恢复指定设备的自动 arm（校准完成/取消）。幂等——未暂停过就是空操作。 */
  resumeArm(serial: string): void {
    if (!serial) return;
    this.pausedSerials.delete(serial);
  }

  /** 该设备当前是否被暂停 arm（getState 投影与自检用；纯读无副作用） */
  isArmPaused(serial: string): boolean {
    return this.pausedSerials.has(serial);
  }

  /** 可用性自检：录 N 秒并回报**实测**的声道形态与覆盖口径。 */
  async testCapture(args: { serial: string; seconds?: number; source?: string }): Promise<{
    ok: boolean;
    bytes: number;
    durationSec: number;
    silent: boolean;
    error: string | null;
    conflictSuspect: boolean;
    source: string;
    channels: number;
    peak: number;
    rms: number;
    voicedSec: number;
    verdict: string;
    coverage: string;
    selfBleedSuspected?: boolean;
    clustersHz: number[];
    separation: number;
    /**
     * P3 声道归属（§3.4）：analyzeChannels **逐声道**的基频中位数（null=该声道无浊音帧）。
     * 与 clustersHz 的区别：clustersHz 单声道下是串音簇（可能两个都是对方里的簇），
     * 拿不到「哪一路是我方」的干净答案；f0MediansHz 按声道下标定，probe 层据此取 self/peer。
     */
    f0MediansHz: (number | null)[];
  }> {
    const cfg = this.settings();
    // P1 设备自适应：缺省源与正式采集同读法（「档案 ?? 全局 ?? 默认」，显式 args.source 优先——
    // 自检里「人选了哪个源就测哪个」的语义不变）。测量与采集同源 ⇒ 自检结果表对该档案诚实。
    const source = args.source || this.resolveCapture(args.serial, cfg).source;
    const empty = {
      bytes: 0, durationSec: 0, channels: 0, peak: 0, rms: 0, voicedSec: 0,
      verdict: 'unknown', coverage: 'unknown', clustersHz: [], separation: 0, f0MediansHz: [],
    };
    const res = this.deps.resolveExe(cfg);
    if (!res.exe) {
      return { ok: false, ...empty, silent: true, conflictSuspect: false, error: `未找到 scrcpy（${res.tried.join('；')}）`, source };
    }
    const secs = Math.max(1, Math.min(30, args.seconds ?? 5));
    const probePath = `${cfg.dir || '.'}${/[\\/]$/.test(cfg.dir || '') ? '' : '/'}` + `_selftest_${this.deps.now()}.wav`;
    this.deps.fs.mkdir(probePath.replace(/[\\/][^\\/]+$/, ''));
    let session: CaptureSession | null = null;
    try {
      session = await this.deps.startCapture({ exe: res.exe, serial: args.serial, outPath: probePath, source, maxSeconds: secs + 20, log: (m) => this.deps.log(m) });
      await new Promise((r) => this.deps.setTimer(secs * 1000, () => r(undefined)));
      await this.deps.stopCapture(session, { log: (m) => this.deps.log(m) });
      const buf = this.deps.fs.readFile(probePath);
      const durationSec = wavDurationSec(buf);
      const bytes = this.deps.fs.size(probePath);
      // 与封存路径走**同一个**测量入口（toMasterWav → analyzeChannels/detectSpeakers），
      // 自检报的口径必须和真录音上看到的口径同源，否则自检结论毫无意义。
      const m = toMasterWav(buf);
      const cov = describeCoverage({ analysis: m.analysis, source, layout: m.layout, bleed: m.bleed });
      const loud = m.analysis.channels.reduce((a, b) => (b.rms > a.rms ? b : a), m.analysis.channels[0]);
      return {
        ok: true,
        bytes,
        durationSec,
        // 电话通话源在没电话时静音是正常的，不算失败
        silent: bytes < MIN_RECORDING_BYTES || m.analysis.voicedSec <= 0.2,
        conflictSuspect: !!session.conflictSuspect,
        source,
        channels: m.channels,
        peak: loud?.peak ?? 0,
        rms: loud?.rms ?? 0,
        voicedSec: Math.round(m.analysis.voicedSec * 10) / 10,
        verdict: m.analysis.verdict,
        coverage: cov.coverage,
        selfBleedSuspected: cov.selfBleedSuspected,
        clustersHz: m.bleed?.clusters.map((c) => c.centerHz) ?? m.analysis.channels.map((c) => c.f0MedianHz ?? 0),
        separation: m.bleed?.separation ?? 0,
        // P3：逐声道 f0 中位数（null 原样保留=该声道无浊音，probe 层据此做声道归属）
        f0MediansHz: m.analysis.channels.map((c) => c.f0MedianHz),
        error: null,
      };
    } catch (e) {
      if (session) {
        try {
          await this.deps.stopCapture(session);
        } catch {
          /* ignore */
        }
      }
      return { ok: false, ...empty, silent: true, conflictSuspect: false, error: e instanceof Error ? e.message : String(e), source };
    } finally {
      // 自检产物不入库，purgeExpiredRaw 永远清不到；任何抛错路径（最常见是
      // scrcpy 起不来）都得在 finally 里删，否则永久留在录音根目录
      try {
        this.deps.fs.rm(probePath);
      } catch {
        /* 不存在或删除失败均忽略 */
      }
    }
  }
}

/** `2:31` / `151` / `0:00:15` → 秒；解析不了返回 null（绝不猜 0） */
export function parseDurationToSec(s: string | null | undefined): number | null {
  if (s === null || s === undefined) return null;
  const t = String(s).trim();
  if (!t) return null;
  if (/^\d+$/.test(t)) return Number.parseInt(t, 10);
  const parts = t.split(':').map((p) => Number.parseInt(p, 10));
  if (parts.some((n) => !Number.isFinite(n))) return null;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

