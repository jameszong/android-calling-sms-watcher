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
  type CaptureSession,
  type ProcRunner,
  type StopResult,
} from './scrcpyRunner';
import {
  openSessionLog,
  sanitizeRunnerLine,
  sessionLogPathNear,
  type SessionLeg,
  type SessionLogWriter,
} from './sessionLog';
import { repairWav, toMasterWav, wavDurationSec, parseWav, describeCoverage, type MasterResult } from './wavUtil';
import path from 'node:path';
import { buildRecordingPaths, baseFileName, type RecordingPaths, type ScrcpyResolution } from './paths';
import { AsrQueue, resolveGating, type AsrProgressEvent } from './asrQueue';
import { applySettingsDefaults, parseCallTimeToMs } from '../db/callRecordingService';
import type { CallAudioSettings, CallRecordingIntegrity, CallRecordingRow } from '../db/types';

/** 一路起完后等多久算“真的在产字节”（实测冷启动中位数 3377ms，留余量） */
const LEG_PRODUCE_WAIT_MS = 9000;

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
}

export type CallAudioEvent =
  | ({ type: 'capturing'; id: number; serial: string; startedAt: number; source: string; conflictSuspect: boolean } & Partial<Record<string, unknown>>)
  | { type: 'finalized'; id: number; serial: string; masterPath: string | null; capturedSec: number; truncated: boolean }
  | { type: 'capture-failed'; id: number | null; serial: string; error: string }
  | { type: 'unavailable'; serial: string; error: string }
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
  /** 设备是否处于 dialing/未接通拨号态（去电预启动用；未提供则不启用） */
  readDialingState?(serial: string): Promise<boolean>;
  /** 同一份 telephony dump 里数出的各态数量（用于双卡第二路来电/呼叫等待） */
  readCallCounts?(serial: string): Promise<CallCounts>;
  /** 等某一路开始产字节（错开启动与静默失败检测用）；未提供则视为立即成功 */
  waitProducing?(session: CaptureSession, outPath: string, timeoutMs: number): Promise<boolean>;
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
    /** D7-5 采集会话日志逐事件追加（生产=appendFileSync；抛错由日志写入器吞，不拖垮采集） */
    append(p: string, text: string): void;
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
      })),
      asrProcessingId: this.deps.asr.processingId,
      gating: resolveGating(cfg),
    };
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
        lastErr = `${source} 路启动后 ${opts.waitMs}ms 内未产出音频（静默失败）`;
        // 只回收自己刚起的这一路，重试前先把它停干净，否则两根采集线程并存
        await this.stopOne(s, serial, relay);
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
    const cfg = this.settings();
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
      audio_source: cfg.source,
      raw_path: paths.rawPath,
      tmp_path: paths.tmpPath,
      integrity: { conflictSuspect: false, ...(dialing ? { dialingPreArm: true } : {}) },
    });
    // D7-5 会话日志：路径挂**录音行 id**（文件名零号码 ⇒ 后续号码回填改名不动它，
    // 清理侧由 raw_path 目录+id 唯一重导出，见 sessionLog.sessionLogPathNear）
    const slog = openSessionLog({
      filePath: sessionLogPathNear(paths.rawPath, id),
      append: (p, t) => this.deps.fs.append(p, t),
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
    const far = await this.startLeg(res.exe, serial, paths.tmpPath, cfg.source, {
      retries: 1,
      waitMs: LEG_PRODUCE_WAIT_MS,
      onLog: sink('far'),
    });
    if (!far.session) {
      const msg = far.error ?? '起录失败';
      slog.line({ type: 'leg-failed', leg: 'far', attempts: far.retries + 1, error: sanitizeRunnerLine(msg) });
      this.deps.db.finalizeRecording(id, {
        status: 'failed',
        integrity: { conflictSuspect: false, error: msg, startRetries: far.retries },
      });
      this.deps.emit({ type: 'capture-failed', id, serial, error: msg });
      this.deps.log(`起录失败 ${serial}：${msg}`);
      return;
    }
    evLegStart('far', far.session, far.retries);
    let mic: CaptureSession | null = null;
    let micFirstPacketMs: number | undefined;
    let micErr: string | undefined;
    // 默认 off：不再无条件开第二路。实测两路各自都有声音，但时间基准不同
    // （MIC 连续产包、下行静音期不产包：left=106.07s / right=51.88s）且两路都削顶，
    // 混在一起只会得到时间错位的假双轨。需混音或另存文件都要用户显式选择。
    if (cfg.uplinkMode !== 'mic-fallback') {
      micErr = 'uplinkMode=off（默认不采我方：HAL 已在单条流内分好左右声道）';
    } else if (cfg.source === 'mic') {
      micErr = '主路已选 MIC，不另开上行路';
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

    // 产物可用性一律走注入的 fs（不得直接读真实磁盘：既是测试需求，
    // 也因为 scrcpy 的 stderr 有无害 ERROR 行，判据只能是字节与可解析性）
    const present = this.deps.fs.exists(a.paths.tmpPath);
    const size = present ? this.deps.fs.size(a.paths.tmpPath) : 0;
    if (!present || size < MIN_RECORDING_BYTES) {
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

    try {
      const rawBuf = this.deps.fs.readFile(a.paths.tmpPath);
      const loss = rawLoss(rawBuf);
      const repaired = repairWav(rawBuf);
      // 先把 repaired 的一切用途在此处用尽（哈希、标量、落盘），后面不再引用它：
      // V8 以“最后一次使用”为变量生命期终点，这样 raw 副本在算主档前就可回收，
      // 30 分钟通话的 48k 立体声 raw 约 345MB，少一份同时存活的大拷贝。
      // （彻底解法是流式写 + 分段落盘，已记入剩余风险）
      const rawSha = this.deps.sha256(repaired.buffer);
      const rawWasRepaired = repaired.repaired;
      this.deps.fs.writeFile(a.paths.rawPath, repaired.buffer);
      const micPresent = !!a.sessionMic && this.deps.fs.exists(a.micTmpPath)
        && this.deps.fs.size(a.micTmpPath) >= MIN_RECORDING_BYTES;
      let micBuf: Buffer | null = null;
      if (micPresent) {
        try {
          micBuf = this.deps.fs.readFile(a.micTmpPath);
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
      const cov = describeCoverage({
        analysis: an,
        source: cfg.source,
        layout: master.layout,
        bleed: master.bleed,
      });
      this.deps.fs.writeFile(a.paths.masterPath, master.buffer);
      // 只有用户显式选"MIC 兜底"时才把我方另存为**独立文件**（各自时间基准，
      // 绝不混音、绝不声称同轴双轨）。混音路径已删除：拿墙钟差补包序号轴是错的。
      let micFilePath: string | undefined;
      if (micBuf !== null && cfg.uplinkMode === 'mic-fallback' && cfg.source !== 'mic') {
        micFilePath = a.paths.masterPath.replace(/(_仅对端|_双方混音未验证|_仅对端或我方)?\.wav$/, '_我方MIC.wav');
        this.deps.fs.writeFile(micFilePath, toMasterWav(micBuf).buffer);
      } else if (micBuf !== null) {
        try {
          this.deps.fs.rm(a.micTmpPath);
        } catch {
          /* 第二路产物不需要时清掉，避免垃圾 */
        }
      }
      try {
        this.deps.fs.rm(a.paths.tmpPath);
      } catch {
        /* 临时文件删不掉不影响证据 */
      }
      if (micPresent) {
        try {
          this.deps.fs.rm(a.micTmpPath);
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
      const integrity: CallRecordingIntegrity = {
        ...a.integrity,
        ungracefulStop: !stop?.graceful || (micFilePath && a.sessionMic ? !stopMic?.graceful : undefined),
        // 采集器半路自己死了（被杀/崩/看门狗）：墙钟照旧算得满、WAV 头也可能完好，
        // 不另记一笔就会以“完整录音”的面目入库（评审 P2-9，取证工具不可有这种静默完整）。
        collectorDiedEarly: stop?.exitedEarly || (micFilePath ? !!stopMic?.exitedEarly : undefined) || undefined,
        repaired: rawWasRepaired,
        lostSec: loss.lostSec || undefined,
        streamMode: master.layout === 'stereo' ? 'stereo-self-peer' : (cfg.source === 'mic' ? 'mono-mic' : 'mono-far'),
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
        raw_path: a.paths.rawPath,
        raw_size: this.deps.fs.size(a.paths.rawPath),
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
      });
      this.deps.log(
        `已封存 ${a.paths.masterPath}（墙钟 ${wallSec.toFixed(1)}s / 音频 ${master.durationSec.toFixed(1)}s / 有声 ${an.voicedSec.toFixed(1)}s`
          + ` · ${cov.coverage}${cov.selfBleedSuspected ? '+疑似我方串音' : ''} · ${reason}）`,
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
      this.deps.db.renameRecording(id, { master_path: target, raw_path: rawPath }, { renamedFrom: row.master_path });
      this.deps.log(`已按真号改名 #${id}：${path.basename(target)}`);
    } catch (e) {
      // 改名失败不影响录音本身：路径字段保持原值，内容仍完整可听
      this.deps.log(`录音改名失败 #${id}：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** 启动恢复：把 aborted 行的 WAV 头修好并重建主档，成功则升级为可播 */
  private repairRow(id: number, storedPath: string | null, serial: string, startMs: number): boolean {
    try {
      const row = this.deps.db.getCallRecording(id);
      const cand = [storedPath, row?.raw_path].filter((p): p is string => !!p);
      // 原始件是 .raw.wav；崩溃时可能还停在 .capturing.wav
      const tmpLike = cand.map((p) => p.replace(/\.raw\.wav$/, '.capturing.wav'));
      const found = [...cand, ...tmpLike].find((p) => this.deps.fs.exists(p));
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
      // D7-5：崩溃前那份会话日志已在盘上（逐事件 append），这里向同一文件续记恢复事件
      openSessionLog({
        filePath: sessionLogPathNear(rawPath, id),
        append: (p, t) => this.deps.fs.append(p, t),
        now: () => this.deps.now(),
      }).line({ type: 'boot-repair' });
      this.deps.log(`启动恢复：#${id}（${serial} @${startMs}）已修头升级为可播`);
      this.deps.asr.enqueue(id);
      return true;
    } catch (e) {
      this.deps.log(`启动恢复 #${id} 失败：${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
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
  }> {
    const cfg = this.settings();
    const source = args.source || cfg.source;
    const empty = {
      bytes: 0, durationSec: 0, channels: 0, peak: 0, rms: 0, voicedSec: 0,
      verdict: 'unknown', coverage: 'unknown', clustersHz: [], separation: 0,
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

