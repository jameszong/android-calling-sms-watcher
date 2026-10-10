/**
 * 设备自适应录音（P3）· 校准会话编排层（主进程）。
 *
 * 职责边界（严格「转发不重算」，CLAUDE.md「一件事一个出处」）：
 *  - **探针测量** 一律经 deviceProbe 原语 → testCapture（与真录音同一测量入口）；
 *  - **打分/推荐/证据映射** 一律经 deviceProfile 纯函数（scoreAndRecommend / recommendationToProbe）；
 *  - **建档形状** 一律经 deviceProfileDisplay 纯函数（buildCalibratedProfile / calibrationConfidenceOf）；
 *  本层只做三件事：① 按 canonicalId 暂存会话（内存）；② 串行跑探针（并发政策红线：逐源 await + 间隔）；
 *  ③ 收口成档案。零测量、零判定、零落库（落库走既有 setDeviceProfile 归一闸）。
 *
 * 会话是**内存态、不落库**（临时结构；探针证据的持久形态是 finishCalibration 产出的 profile，
 * 经 KV 单键写）。进程重启即失，符合设计文档 §3.0 纪律 4。
 */
import {
  runStaticProbe,
  runDryRunProbe,
  runCallProbe,
  type ProbeCapturePort,
  type RunAdb,
  type StaticProbeResult,
  type DryRunProbeResult,
  type CallProbeResult,
} from './deviceProbe';
import {
  scoreAndRecommend,
  recommendationToProbe,
  type AudioSource,
  type DeviceRecordingProfile,
  type Recommendation,
} from './deviceProfile';
import { buildCalibratedProfile, calibrationConfidenceOf } from './deviceProfileDisplay';

/* ============================ 会话形状 ============================ */

export interface CalibrationSession {
  canonicalId: string;
  serial: string;
  staticProbe: StaticProbeResult | null;
  dryRunProbes: DryRunProbeResult[];
  callProbes: CallProbeResult[];
  /** ISO 起始时刻（由注入的 now 产，便于单测） */
  startedAt: string;
}

/* ============================ 注入依赖 ============================ */

export interface CalibrationServiceDeps {
  /** 采集端口（= CallAudioService，干跑/真通话探针经其 testCapture 复用同一测量入口） */
  capture: ProbeCapturePort;
  /** serial → 绑定该设备的 adb 执行器（静态探针用；真实实现 = bootstrap 的 adbShell 闭包） */
  makeRunAdb: (serial: string) => RunAdb;
  /** scrcpy --version 探测（PC 侧 exe，不涉设备）；失败/缺省 = null（advisory） */
  runScrcpyVersion?: () => Promise<string | null>;
  /** 逐源间隔（毫秒）——并发采集红线：前一源完全回收再起下一源（设计 §1.4）。缺省 3000 */
  interSourceMs?: number;
  /** 睡眠（注入以便单测不真等） */
  sleep: (ms: number) => Promise<void>;
  /** ISO 时间戳生成（注入 now 的字符串形态） */
  nowIso: () => string;
  /** 日志（可选，本层默认不打扰采集热路径） */
  log?: (msg: string) => void;
}

/* 干跑各源时长（设计 §3.1-B：mic 8s 采声纹，通话源 5s 验证 open） */
const DRYRUN_SEC: Record<string, number> = { mic: 8 };
const DRYRUN_DEFAULT_SEC = 5;
/* 真通话每源 20s（设计 §3.1-C） */
const CALL_SEC = 20;
const DEFAULT_INTER_SOURCE_MS = 3000;

/* ============================ 服务 ============================ */

export class CalibrationService {
  private readonly deps: CalibrationServiceDeps;
  /** 会话表：键 = canonicalId（一设备一会话，重复 start 覆盖旧的——重校准即重来） */
  private readonly sessions = new Map<string, CalibrationSession>();

  constructor(deps: CalibrationServiceDeps) {
    this.deps = deps;
  }

  /** 取会话（无则 null）。键 = canonicalId。 */
  get(canonicalId: string): CalibrationSession | null {
    return this.sessions.get(canonicalId) ?? null;
  }

  /**
   * 起一轮校准会话（同 canonicalId 重复调用即重置——重校准从头来）。
   * ⚠ arm 暂停**不在本层做**：设计把 arm 暂停归 CallAudioService.pausedSerials（独立 IPC pauseArm/resumeArm），
   *    向导显式调用（阶段 0 进入 / 阶段 5 结束），与采集服务生命周期同闸，本层不越权也不重复持有。
   */
  startCalibration(canonicalId: string, serial: string): CalibrationSession {
    const session: CalibrationSession = {
      canonicalId,
      serial,
      staticProbe: null,
      dryRunProbes: [],
      callProbes: [],
      startedAt: this.deps.nowIso(),
    };
    this.sessions.set(canonicalId, session);
    return session;
  }

  /** 结束并丢弃会话（取消/异常兜底；不影响已落库 profile） */
  cancelCalibration(canonicalId: string): void {
    this.sessions.delete(canonicalId);
  }

  private mustGet(canonicalId: string): CalibrationSession {
    const s = this.sessions.get(canonicalId);
    if (!s) throw new Error(`无校准会话（canonicalId=${canonicalId}）：请先开始校准`);
    return s;
  }

  /* ---------- 阶段 A：静态探针 ---------- */

  async runStaticPhase(canonicalId: string): Promise<StaticProbeResult> {
    const s = this.mustGet(canonicalId);
    const result = await runStaticProbe(s.serial, this.deps.makeRunAdb(s.serial), this.deps.runScrcpyVersion);
    s.staticProbe = result;
    return result;
  }

  /* ---------- 阶段 B：干跑探针（串行逐源） ---------- */

  /**
   * 对给定源做干跑（默认无通话）。sources 传多个则串行跑（逐源 await + 间隔，绝不开并发）；
   * 传单个即「向导每点一个源」的节奏，返回该批结果（会话累积全量）。
   */
  async runDryRunPhase(canonicalId: string, sources: AudioSource[]): Promise<DryRunProbeResult[]> {
    const s = this.mustGet(canonicalId);
    const out: DryRunProbeResult[] = [];
    for (const source of sources) {
      const r = await runDryRunProbe(this.deps.capture, s.serial, source, DRYRUN_SEC[source] ?? DRYRUN_DEFAULT_SEC);
      s.dryRunProbes.push(r);
      out.push(r);
      await this.deps.sleep(this.deps.interSourceMs ?? DEFAULT_INTER_SOURCE_MS);
    }
    return out;
  }

  /* ---------- 阶段 C：真通话探针（串行逐源） ---------- */

  async runCallPhase(canonicalId: string, sources: AudioSource[]): Promise<CallProbeResult[]> {
    const s = this.mustGet(canonicalId);
    const out: CallProbeResult[] = [];
    for (const source of sources) {
      const r = await runCallProbe(this.deps.capture, s.serial, source, CALL_SEC);
      s.callProbes.push(r);
      out.push(r);
      await this.deps.sleep(this.deps.interSourceMs ?? DEFAULT_INTER_SOURCE_MS);
    }
    return out;
  }

  /* ---------- 阶段 D：打分（纯转发 deviceProfile，供 UI 即时展示） ---------- */

  recommend(canonicalId: string): Recommendation {
    const s = this.mustGet(canonicalId);
    return scoreAndRecommend(s.staticProbe, s.dryRunProbes, s.callProbes);
  }

  /* ---------- 阶段 E：收口成档案（不落库，交 setDeviceProfile 归一闸） ---------- */

  /**
   * 收口：跑打分 → 映射证据 → 建档。用户在推荐后改选（chosen）时 confidence 落 'manual'
   * （证据仍真，只是选择被人工覆盖）；未改选 = 'calibrated'。
   * @param chosen 用户改选的源/伴生（缺省 = 采用推荐值）
   */
  finishCalibration(
    canonicalId: string,
    chosen?: { audioSource: AudioSource; micFallback: boolean },
  ): DeviceRecordingProfile {
    const s = this.mustGet(canonicalId);
    // 走 recommend()（与阶段 4 展示同一读法，判定零分叉；recommend 因此有生产调用点，非悬空 API）
    const rec = this.recommend(canonicalId);
    void s; // 会话存在性已由 mustGet 保证
    const finalSource = chosen?.audioSource ?? rec.recommended;
    const finalMic = chosen?.micFallback ?? rec.micFallback;
    const confidence = calibrationConfidenceOf({
      recommended: rec.recommended,
      recommendedMicFallback: rec.micFallback,
      chosen: finalSource,
      chosenMicFallback: finalMic,
    });
    return buildCalibratedProfile({
      canonicalId: s.canonicalId,
      deviceModel: s.staticProbe?.deviceModel ?? null,
      audioSource: finalSource,
      micFallback: finalMic,
      probe: recommendationToProbe(rec),
      calibratedAt: this.deps.nowIso(),
      confidence,
    });
  }

  /** 全清（进程退出/测试复位） */
  clear(): void {
    this.sessions.clear();
  }
}
