/**
 * adb 发现层薄封装（T3a，依据设计方案 §3.1/§3.3/§5.2）。
 *
 * 职责边界（任务书 T3a）：只做「发现 transport + 读指纹」两件读操作，
 * 不做 canonical 落定、不碰仓储、不发事件、**绝不 adb connect**（D5）。
 * 那些是 T3b TransportRegistry 的事。
 *
 * adb 执行方式复用 src/adb.js 的 runAdbCommand（spawn + windowsHide +
 * 超时 kill + 失败 resolve 不 throw；adb 路径由它按系统 PATH 解析，本文件
 * 不硬编码、不另写 spawn）。解析全部委托纯函数：
 *  - parseAdbDevicesOutput / parseAdbMdnsOutput（adbParsers.ts）
 *  - parseFingerprintShellOutput（identity.ts，T1 已实现，不重写）
 *
 * 所有方法**永不抛异常**：轮询循环（T3b 每 5s tick）不能被 adb 缺失/
 * 旧版 platform-tools/非零退出炸断，失败一律降级为 {ok:false, reason}。
 */
import { runAdbCommand } from '../adb.js';
import type { RunAdbCommandOptions, RunAdbCommandResult } from '../adb.js';
import {
  parseAdbDevicesOutput,
  parseAdbMdnsOutput,
  type RawTransport,
  type RawMdnsService,
} from './adbParsers';
import { parseFingerprintShellOutput, type DeviceFingerprint } from './identity';

// ---------------------------------------------------------------------------
// 结果与依赖类型
// ---------------------------------------------------------------------------

/** 失败原因（不抛异常的降级口径；T3b 据此决定 pending/日志，不放阈值在此） */
export type DiscoveryFailureReason =
  | 'not-ready'
  | 'timeout'
  | 'no-adb'
  | 'unsupported'
  | 'exec-failed';

export interface ListTransportsResult {
  ok: boolean;
  transports: RawTransport[];
  /** ok=false 时给出原因；成功为 null */
  reason: DiscoveryFailureReason | null;
  /** 失败时的原始输出/错误消息，仅用于日志与诊断 */
  detail?: string;
}

export interface ListMdnsResult {
  ok: boolean;
  services: RawMdnsService[];
  reason: DiscoveryFailureReason | null;
  detail?: string;
}

export interface FingerprintResult {
  ok: boolean;
  fingerprint: DeviceFingerprint | null;
  reason: DiscoveryFailureReason | null;
  detail?: string;
}

/**
 * adb 执行器形状（与 src/adb.js 的 runAdbCommand 一致）。T3b/测试可注入
 * 假执行器（表驱动，真机/真 adb 绝不进单测）。
 */
export type AdbRunner = (
  cmdArgs: string[],
  options?: RunAdbCommandOptions,
) => Promise<RunAdbCommandResult>;

/**
 * 发现层依赖：只注入「怎么跑 adb」。adbd 是否就绪由调用方（T3b）依据
 * parseAdbDevicesOutput 的 state 判定，readFingerprint 也接受显式 state
 * 预检，避免对 unauthorized/offline transport 白发一次 shell 往返。
 */
export interface AdbDiscoveryDeps {
  exec: AdbRunner;
}

/**
 * 方案 §3.1 的一次合并 shell（5 个取值一次 RTT，无线下实测可用）。
 * 命令串必须与任务书/方案原串逐字一致，导出供单测钉死参数。
 */
export const FINGERPRINT_SHELL_COMMAND =
  'getprop ro.serialno; getprop ro.boot.serialno; getprop ro.product.manufacturer; getprop ro.product.model; settings get secure android_id';

/** 指纹默认 5s 超时（任务书：USB 默认 5000ms，无线可配 8000） */
export const DEFAULT_FINGERPRINT_TIMEOUT_MS = 5000;
/** 发现命令（devices/mdns）常态超时（毫秒）。首发/重扫后 tick 由调用方放宽（T2） */
export const DEFAULT_DISCOVERY_TIMEOUT_MS = 5000;

/**
 * runAdbCommand 的失败输出 → 降级原因。它的超时返回固定串 'Command timeout'
 * （src/adb.js runAdbCommand timedOut 分支）；adb 不存在时 spawn 抛
 * ENOENT，错误消息通常是 'spawn adb ENOENT'。
 * T2 起导出给 adbServerControl 复用（失败分类单一出处，不得两处各写一份）。
 */
export function classifyExecFailure(output: string): DiscoveryFailureReason {
  const text = output.toLowerCase();
  if (text.includes('command timeout') || text.includes('etimedout')) return 'timeout';
  if (text.includes('enoent') || text.includes('not found') || text.includes('cannot find')) {
    return 'no-adb';
  }
  return 'exec-failed';
}

/**
 * 旧 platform-tools 不支持 `adb mdns services`：退出非零，stderr 形如
 * "unknown command mdns" / "unknown host service"（任务书 T3a 口径：
 * 非零退出且输出同时含 'unknown' 与 'mdns' 即 unsupported）。
 */
function looksLikeMdnsUnsupported(output: string): boolean {
  const text = output.toLowerCase();
  return text.includes('unknown') && text.includes('mdns');
}

export interface AdbDiscovery {
  /**
   * `adb devices -l` → 结构化 transport；命令失败/adb 不存在 → ok:false + []。
   * timeoutMs 可选放宽（T2：首发/重扫后 tick 含 server 冷启动给 10s，常态 5s 不变）。
   */
  listRawTransports(timeoutMs?: number): Promise<ListTransportsResult>;
  /** `adb mdns services`；旧版 adb 不支持 → ok:false,reason:'unsupported' */
  listMdnsServices(timeoutMs?: number): Promise<ListMdnsResult>;
  /**
   * 合并 shell 取指纹。state 非 'device'（unauthorized/offline/…）直接
   * not-ready 跳过，不执行 shell；输出交 T1 的 parseFingerprintShellOutput。
   */
  readFingerprint(
    serial: string,
    state?: RawTransport['state'],
    timeoutMs?: number,
  ): Promise<FingerprintResult>;
}

/**
 * 发现层工厂（任务书 T3a）：默认 deps 用真实 src/adb.js；测试/T3b
 * 传 { exec: fakeRunner } 即可零真机驱动全部路径。
 */
export function createAdbDiscovery(deps?: Partial<AdbDiscoveryDeps>): AdbDiscovery {
  const exec: AdbRunner = deps?.exec ?? (runAdbCommand as AdbRunner);

  /** 毫秒 → runAdbCommand 的秒（向上取整，最少 1s，不把 8s 级预算截成 5s） */
  function toExecTimeoutSec(timeoutMs: number): number {
    return Math.max(1, Math.ceil(timeoutMs / 1000));
  }

  async function listRawTransports(timeoutMs: number = DEFAULT_DISCOVERY_TIMEOUT_MS): Promise<ListTransportsResult> {
    try {
      const { success, output } = await exec(['devices', '-l'], {
        timeout: toExecTimeoutSec(timeoutMs),
      });
      if (!success) {
        return { ok: false, transports: [], reason: classifyExecFailure(output), detail: output };
      }
      return { ok: true, transports: parseAdbDevicesOutput(output), reason: null };
    } catch (err) {
      // 兜底：runAdbCommand 正常不 throw，但注入的假执行器可能 throw——
      // 轮询不能被打断（任务书：不要抛异常炸轮询）。
      return { ok: false, transports: [], reason: 'exec-failed', detail: errorDetail(err) };
    }
  }

  async function listMdnsServices(timeoutMs: number = DEFAULT_DISCOVERY_TIMEOUT_MS): Promise<ListMdnsResult> {
    try {
      const { success, output } = await exec(['mdns', 'services'], {
        timeout: toExecTimeoutSec(timeoutMs),
      });
      if (!success) {
        if (looksLikeMdnsUnsupported(output)) {
          return { ok: false, services: [], reason: 'unsupported', detail: output };
        }
        return { ok: false, services: [], reason: classifyExecFailure(output), detail: output };
      }
      return { ok: true, services: parseAdbMdnsOutput(output), reason: null };
    } catch (err) {
      return { ok: false, services: [], reason: 'exec-failed', detail: errorDetail(err) };
    }
  }

  async function readFingerprint(
    serial: string,
    state: RawTransport['state'] = 'device',
    timeoutMs: number = DEFAULT_FINGERPRINT_TIMEOUT_MS,
  ): Promise<FingerprintResult> {
    // state 预检（方案 §3.2 规则 4）：未授权/离线不发起 shell，卡 pending
    if (state !== 'device') {
      return {
        ok: false,
        fingerprint: null,
        reason: 'not-ready',
        detail: `transport state=${state}，跳过指纹 shell`,
      };
    }
    // runAdbCommand 的超时单位是秒（内部 ×1000），入参是毫秒；向上取整，
    // 5000ms → 5s，8000ms → 8s（绝不把 8s 截成 5s）。
    const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
    try {
      const { success, output } = await exec(['shell', FINGERPRINT_SHELL_COMMAND], {
        serial,
        timeout: timeoutSec,
      });
      if (!success) {
        return { ok: false, fingerprint: null, reason: classifyExecFailure(output), detail: output };
      }
      // 成功执行但内容可能全空（ROM 读不到）：仍返回 ok:true，由 T1 解析器
      // 产出全 null 指纹，上层 resolveIdentity 判 conflict/pending，不在此吞。
      return { ok: true, fingerprint: parseFingerprintShellOutput(output), reason: null };
    } catch (err) {
      return { ok: false, fingerprint: null, reason: 'exec-failed', detail: errorDetail(err) };
    }
  }

  return { listRawTransports, listMdnsServices, readFingerprint };
}

function errorDetail(err: unknown): string {
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** 默认真实 adb 单例（T3b Registry 可直接用，也可用工厂注入） */
export const adbDiscovery: AdbDiscovery = createAdbDiscovery();
