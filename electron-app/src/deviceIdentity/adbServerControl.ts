/**
 * adb server 生命周期治理原语（T2-adb-rescan，依据 docs/交接-断连补同步与ADB自愈-2026-09-16.md §1 问题②）。
 *
 * 背景：应用过去只是 adb server 的**客户端**，零生命周期治理——USB 首连时若
 * server 错过枚举，应用只会反复重试同一 server 缓存表，永远看不到设备；
 * 「开无线/起 scrcpy 就好了」的偏方本质是版本失配触发 server 自动重启 = 全新枚举。
 * 本模块把这件事变成显式能力（不自带 adb，继续用 PATH adb，用户拍板）：
 *  - ensureOnStartup()：启动接管。首次 tick 前跑 `adb start-server`（10s 预算）；
 *    判定「server 由本应用拉起」归属（start-server 前 5037 未监听，或版本失配
 *    由本客户端强制重启）→ 内存 + 注入的 persistOwnership 落盘（供 T4 退出清理）；
 *    失败/超时 → 降级为现状（继续轮询），诊断原因交 registryHost 透出 UI。
 *  - rescan()：`adb kill-server`（3s）→ `adb start-server`（10s）→ 交调用方立即 tick。
 *  - createAutoRescanTracker()：保守自动触发（连续 N 个 tick 全空 → rescan 一次，
 *    冷却期内不再循环）+ 禁止触发守卫（录音/历史同步进行中）。
 *
 * 纪律：零 electron / 零 database 依赖；adb 执行器与端口探测、时钟、守卫
 * 全部注入，单测不碰真机真 adb。adb 执行复用 src/adb.js 的 runAdbCommand
 * （PATH 解析、超时 kill、失败 resolve 不 throw），超时单位是**秒**。
 */
import { runAdbCommand } from '../adb.js';
import { classifyExecFailure, type AdbRunner, type DiscoveryFailureReason } from './adbDiscovery';

// ---------------------------------------------------------------------------
// 常量（预算集中在此，勿在调用方散落魔法数）
// ---------------------------------------------------------------------------

/** `adb start-server` 预算：server 冷启动 + fork-server 就绪（秒，runAdbCommand 口径） */
export const START_SERVER_TIMEOUT_SEC = 10;
/** `adb kill-server` 预算（秒） */
export const KILL_SERVER_TIMEOUT_SEC = 3;
/** 首发/重扫后 tick 的发现超时（毫秒）：可能含 server 冷启动，放宽于 5s 常态 */
export const FIRST_TICK_DISCOVERY_TIMEOUT_MS = 10_000;
/** 自动 rescan：连续多少个「全空」tick 才触发（6 × 5s = 30s，保守） */
export const AUTO_RESCAN_EMPTY_THRESHOLD = 6;
/** 自动 rescan 冷却（毫秒）：触发一次后至少等 10 分钟，之后仍空则停（不循环） */
export const AUTO_RESCAN_COOLDOWN_MS = 10 * 60_000;
/** UI 诊断「空表」提示阈值（连续 N 个全空 tick 即提示，早于自动 rescan） */
export const EMPTY_DIAG_THRESHOLD = 3;
/** adb server 默认端口（-L tcp:5037；不改动，只探测） */
export const ADB_SERVER_PORT = 5037;
/** settings 落盘键：server 是否由本应用拉起（T4 退出受控 kill-server 读） */
export const ADB_SERVER_OWNED_SETTING_KEY = 'adb_server_owned_by_app';

// ---------------------------------------------------------------------------
// 诊断原因（发现层失败 ∪ 本层新增：版本失配 / 空表）
// ---------------------------------------------------------------------------

/** 版本失配：client 与 server 版本不一致，adb 自行 kill 旧 server（接管信号） */
export const VERSION_MISMATCH_REASON = 'version-mismatch' as const;
/** 空表：adb devices 成功但零 transport 且零 mdns 且无在线 transport */
export const EMPTY_TABLE_REASON = 'empty' as const;

export type AdbServerFailureReason =
  | DiscoveryFailureReason
  | typeof VERSION_MISMATCH_REASON
  | typeof EMPTY_TABLE_REASON;

export function isAdbServerFailureReason(v: unknown): v is AdbServerFailureReason {
  return (
    v === 'not-ready' || v === 'timeout' || v === 'no-adb' || v === 'unsupported' ||
    v === 'exec-failed' || v === VERSION_MISMATCH_REASON || v === EMPTY_TABLE_REASON
  );
}

/**
 * adb start-server / kill-server 的输出 → 版本失配接管信号。
 * 经典输出：`adb server version (41) doesn't match this client (39); killing...`
 * （大小写/撇号变体一并容忍）。纯函数，表驱动单测。
 */
export function looksLikeVersionMismatch(output: string): boolean {
  const text = (output || '').toLowerCase();
  return text.includes("server version") && (text.includes("doesn't match") || text.includes("does not match"));
}

// ---------------------------------------------------------------------------
// 注入依赖
// ---------------------------------------------------------------------------

/** 端口探测：adb server 是否在 127.0.0.1:5037 监听（实现必须永不 reject） */
export type ServerPortProbe = () => Promise<boolean>;

export interface AdbServerControlDeps {
  exec: AdbRunner;
  probePort: ServerPortProbe;
  /** 归属落盘（setSetting 转发）；未注入 = 仅内存记录 */
  persistOwnership?: (owned: boolean) => void;
  now?: () => number;
  log?: (msg: string) => void;
}

export interface AdbServerTakeoverResult {
  /** adb start-server 是否成功（false = 降级为现状，继续轮询） */
  ok: boolean;
  /** server 是否由本应用拉起（版本失配接管也算 true） */
  ownedByApp: boolean;
  /** 失败原因（成功为 null）；版本失配但重启失败 = 'version-mismatch' */
  reason: AdbServerFailureReason | null;
  /** 原始输出/错误消息（仅日志与诊断展示） */
  detail?: string;
}

export interface AdbRescanResult {
  ok: boolean;
  /** kill-server 失败被容忍（可能本来就没起）；start-server 失败才是致命 */
  killOk: boolean;
  ownedByApp: boolean;
  reason: AdbServerFailureReason | null;
  detail?: string;
}

// ---------------------------------------------------------------------------
// 默认端口探测（net.connect；永不 reject）
// ---------------------------------------------------------------------------

/** 真实实现放 main.js 侧注入更干净，但默认值也要能用：动态 require 保持本模块可被渲染层安全 import type。 */
async function defaultProbePort(): Promise<boolean> {
  try {
    // 仅主进程运行路径会用到默认探测；node:net 在主进程必然可用。
    const net = await import('node:net');
    return await new Promise<boolean>((resolve) => {
      const socket = new net.Socket();
      let settled = false;
      const done = (v: boolean): void => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(v);
      };
      socket.setTimeout(800);
      socket.once('connect', () => done(true));
      socket.once('timeout', () => done(false));
      socket.once('error', () => done(false));
      socket.connect(ADB_SERVER_PORT, '127.0.0.1');
    });
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 控制原语
// ---------------------------------------------------------------------------

export interface AdbServerControl {
  /** 启动接管：探测归属 + `adb start-server`（10s）。永不 throw；失败回降级结果 */
  ensureOnStartup(): Promise<AdbServerTakeoverResult>;
  /** 重扫：kill-server（3s）→ start-server（10s）。tick 由调用方补 */
  rescan(): Promise<AdbRescanResult>;
  /** server 归属内存标记（T4 退出清理与 UI 诊断读） */
  isOwnedByApp(): boolean;
  /** 最近一次成功接管时间（毫秒时钟；从未成功为 null） */
  lastTakeoverAt(): number | null;
}

export function createAdbServerControl(deps?: Partial<AdbServerControlDeps>): AdbServerControl {
  const exec: AdbRunner = deps?.exec ?? (runAdbCommand as AdbRunner);
  const probePort: ServerPortProbe = deps?.probePort ?? defaultProbePort;
  const persistOwnership = deps?.persistOwnership;
  const now = deps?.now ?? (() => Date.now());
  const log = deps?.log ?? ((msg) => console.log(msg));

  let owned = false;
  let lastTakeover: number | null = null;

  const recordOwnership = (value: boolean): void => {
    owned = value;
    try {
      persistOwnership?.(value);
    } catch (err) {
      // 落盘失败只影响 T4 退出清理判断，不影响本次接管；内存仍有效
      log(`[adbServer] 归属落盘失败：${String((err as Error)?.message ?? err)}`);
    }
  };

  /** 跑一次 start-server 并按输出判定归属（端口未监听 = 本应用拉起；版本失配 = 接管） */
  const startServer = async (portWasOpen: boolean | null): Promise<AdbServerTakeoverResult> => {
    let result: { success: boolean; output: string };
    try {
      result = await exec(['start-server'], { timeout: START_SERVER_TIMEOUT_SEC });
    } catch (err) {
      return { ok: false, ownedByApp: owned, reason: 'exec-failed', detail: String((err as Error)?.message ?? err) };
    }
    const mismatch = looksLikeVersionMismatch(result.output);
    // 归属判定：版本失配（旧 server 被强制重启）或 start-server 前端口未监听（全新拉起）。
    // portWasOpen=null（rescan 路径不探测）时，kill 后必然由本应用拉起 → true。
    const ownedNow = mismatch || portWasOpen === false || portWasOpen === null;
    recordOwnership(ownedNow);
    if (!result.success) {
      const reason: AdbServerFailureReason = mismatch
        ? VERSION_MISMATCH_REASON
        : classifyExecFailure(result.output);
      return { ok: false, ownedByApp: ownedNow, reason, detail: result.output };
    }
    lastTakeover = now();
    return { ok: true, ownedByApp: ownedNow, reason: null, detail: mismatch ? result.output : undefined };
  };

  async function ensureOnStartup(): Promise<AdbServerTakeoverResult> {
    let portWasOpen = false;
    try {
      portWasOpen = await probePort();
    } catch {
      portWasOpen = false; // 探测失败按「未监听」处理：宁可多拉起一次（幂等）
    }
    const r = await startServer(portWasOpen);
    if (r.ok) {
      log(`[adbServer] start-server 完成（owned=${r.ownedByApp}）`);
    } else {
      log(`[adbServer] start-server 失败，降级继续轮询：${r.reason ?? 'unknown'} ${r.detail ?? ''}`);
    }
    return r;
  }

  async function rescan(): Promise<AdbRescanResult> {
    let killOk = true;
    try {
      const kill = await exec(['kill-server'], { timeout: KILL_SERVER_TIMEOUT_SEC });
      killOk = kill.success; // 失败容忍：可能本来就没有 server
    } catch {
      killOk = false;
    }
    // kill 之后端口是否监听已无意义：起起来的 server 必然由本应用拉起
    const start = await startServer(null);
    return {
      ok: start.ok,
      killOk,
      ownedByApp: start.ownedByApp,
      reason: start.reason,
      detail: start.detail,
    };
  }

  return {
    ensureOnStartup,
    rescan,
    isOwnedByApp: () => owned,
    lastTakeoverAt: () => lastTakeover,
  };
}

// ---------------------------------------------------------------------------
// 自动 rescan 决策（纯 reducer + 注入式 tracker）
// ---------------------------------------------------------------------------

/** TransportRegistry 每 tick 观测（transportRegistry.ts TickObservation 的结构超集） */
export interface RescanObservation {
  /** adb devices 这一路是否成功（false = 命令失败，不是「空表」） */
  devicesOk: boolean;
  /** adb devices 成功时的 transport 行数（失败时为 0） */
  deviceCount: number;
  /** mdns services 数（失败/不支持按 0） */
  mdnsCount: number;
  /** 本 tick 在线 canonical 数（无已知 transport online 判据） */
  onlineCount: number;
}

export function isFullyEmptyObservation(o: RescanObservation): boolean {
  return o.devicesOk && o.deviceCount === 0 && o.mdnsCount === 0 && o.onlineCount === 0;
}

/** 跨 tick 计数状态（纯数据，便于表驱动断言） */
export interface AutoRescanState {
  /** 连续「全空」tick 数（非空即清零） */
  emptyStreak: number;
  /** 上次触发 rescan 的时钟（null = 从未）；冷却判据用它 */
  lastTriggerAt: number | null;
}

export interface AutoRescanOptions {
  threshold?: number;
  cooldownMs?: number;
  /** 守卫（调用方注入：录音活跃/同步进行中）；true = 本次禁止触发 */
  blocked?: boolean;
}

export interface AutoRescanDecision {
  state: AutoRescanState;
  /** true = 本 tick 应触发一次 rescan（状态已推进：计数清零 + lastTriggerAt=now） */
  trigger: boolean;
}

/**
 * 纯 reducer：喂入一个 tick 观测，返回新状态与是否触发。
 * 规则（任务书 T2-2b）：连续 threshold 个全空 tick 且距上次触发 ≥ cooldownMs
 * 且未被守卫阻止 ⇒ 触发一次并把计数清零、记 lastTriggerAt（之后仍空需再攒
 * threshold 个 tick，但会落在冷却内被拦住 = 「停，不循环」）。
 */
export function decideAutoRescan(
  state: AutoRescanState,
  obs: RescanObservation,
  nowMs: number,
  opts: AutoRescanOptions = {},
): AutoRescanDecision {
  const threshold = opts.threshold ?? AUTO_RESCAN_EMPTY_THRESHOLD;
  const cooldownMs = opts.cooldownMs ?? AUTO_RESCAN_COOLDOWN_MS;
  const streak = isFullyEmptyObservation(obs) ? state.emptyStreak + 1 : 0;
  if (streak < threshold) {
    return { state: { ...state, emptyStreak: streak }, trigger: false };
  }
  const last = state.lastTriggerAt;
  const inCooldown = last !== null && nowMs - last < cooldownMs;
  if (inCooldown || opts.blocked === true) {
    // 冷却内/守卫阻止：不触发，但清零计数避免每个 tick 反复判定；
    // 冷却结束后仍需再攒满 threshold 个空 tick 才会触发（保守）。
    return { state: { emptyStreak: 0, lastTriggerAt: last }, trigger: false };
  }
  return { state: { emptyStreak: 0, lastTriggerAt: nowMs }, trigger: true };
}

/**
 * registryHost/main 接线用的有状态 tracker：observe(tick 观测) → 满足条件时
 * 调 deps.trigger()（rescan + tick 的编排；异步，进行中去重）。
 * 守卫每 tick 现取（guards 注入），拿不到守卫（throw）按不阻止继续（降级为
 * 无守卫触发；宁可信其可重启，不静默卡死自愈路径）。
 */
export interface AutoRescanTrackerDeps {
  now?: () => number;
  threshold?: number;
  cooldownMs?: number;
  guards?: () => { recordingActive: boolean; syncActive: boolean };
  /** 实际执行 rescan（含后续 tick）；rejection/throw 由 tracker 吞掉，不炸轮询 */
  trigger: () => Promise<unknown> | void;
  log?: (msg: string) => void;
}

export interface AutoRescanTracker {
  observe(obs: RescanObservation): void;
  /** 手动 rescan 成功后回灌：刷新 lastTriggerAt，让自动路径同样吃冷却 */
  notifyManualTriggered(): void;
  reset(): void;
}

export function createAutoRescanTracker(deps: AutoRescanTrackerDeps): AutoRescanTracker {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? ((msg) => console.log(msg));
  let state: AutoRescanState = { emptyStreak: 0, lastTriggerAt: null };
  let inFlight = false;

  function observe(obs: RescanObservation): void {
    let blocked = false;
    if (deps.guards) {
      try {
        const g = deps.guards();
        blocked = g.recordingActive || g.syncActive;
      } catch (err) {
        log(`[adbServer] 守卫读取失败（按无守卫继续）：${String((err as Error)?.message ?? err)}`);
      }
    }
    const decision = decideAutoRescan(state, obs, now(), {
      threshold: deps.threshold,
      cooldownMs: deps.cooldownMs,
      blocked,
    });
    state = decision.state;
    if (!decision.trigger || inFlight) return;
    inFlight = true;
    log('[adbServer] 连续空表达到阈值，自动重启 ADB 服务（rescan）');
    void Promise.resolve()
      .then(() => deps.trigger())
      .catch((err) => {
        log(`[adbServer] 自动 rescan 失败：${String((err as Error)?.message ?? err)}`);
      })
      .finally(() => {
        inFlight = false;
      });
  }

  return {
    observe,
    notifyManualTriggered(): void {
      state = { emptyStreak: 0, lastTriggerAt: now() };
    },
    reset(): void {
      state = { emptyStreak: 0, lastTriggerAt: null };
      inFlight = false;
    },
  };
}
