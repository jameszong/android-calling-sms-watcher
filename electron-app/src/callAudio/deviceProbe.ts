/**
 * 设备自适应录音（P3）· 探针原语层。
 *
 * 三层决策架构（设计文档 §6.1）：**内置先验给提示，校准向导给配置，逐文件实测给事实。**
 * 本模块产出的都是「先验/证据」，绝不参与当条录音的口径判定（那是 wavUtil 的实测职责）。
 *
 * 分层与依赖纪律（本模块能进单测、能被渲染层安全 type-import 的关键）：
 *  - **零 runtime import**：只 `import type`（wavUtil 的 verdict/coverage 联合、deviceProfile 的
 *    AudioSource）。wavUtil 带 Buffer 运行时、deviceProfile 是决策单一出处——type-only 编译期擦除，
 *    既不把 node 链拖进 deviceProfile（它要能被渲染层 import），也不给探针再造第二套采集测量。
 *  - **采集不自己起 scrcpy**：干跑/真通话探针都吃注入的 {@link ProbeCapturePort}（= 现有
 *    `CallAudioService.testCapture`），与真录音**同一套** toMasterWav/describeCoverage 测量入口
 *    （设计文档 §3.0 纪律 1「复用不重建」；自检口径必须与封存口径同源）。
 *  - **静态探针吃注入的 {@link RunAdb}**（真实实现 = bootstrap 的 adbShell 闭包），
 *    命令独立超时、失败不阻塞后续（一命令炸不拖垮整轮探针）。真实 adb/spawn 不进单测。
 */
import type { AudioSource } from './deviceProfile';
import type { ChannelVerdict, CoverageCaliber } from './wavUtil';

/* ============================ 注入端口类型（可测性边界） ============================ */

/** 单条 adb 命令的结果（output 为 stdout 原文，命令失败/超时 ⇒ ok:false） */
export interface RunAdbResult {
  ok: boolean;
  output: string;
}

/**
 * 绑定了某台设备（serial）的 adb 执行器。args 是 `adb -s <serial> <args...>` 里 serial 之后的部分
 * （如 ['shell','getprop','ro.product.model']）；timeoutSec 是命令独立超时（缺省由实现定）。
 */
export type RunAdb = (args: string[], timeoutSec?: number) => Promise<RunAdbResult>;

/**
 * testCapture 的返回投影（= CallAudioService.testCapture 的结果子集，结构一致即可注入，
 * 服务无需知会本模块的具体类型）。`f0MediansHz` 是 P3 为声纹归属新增的**每声道基频中位数**
 * （null=该声道无浊音帧）——testCapture 既有 clustersHz 在单声道下会被串音簇覆盖，
 * 拿不到干净的「每声道 f0」，声道归属（§3.4）必须按逐声道取，故 additive 补这一列。
 */
export interface ProbeCaptureResult {
  ok: boolean;
  bytes: number;
  durationSec: number;
  silent: boolean;
  error: string | null;
  source: string;
  channels: number;
  voicedSec: number;
  verdict: string;
  coverage: string;
  selfBleedSuspected?: boolean;
  /** 卡②（2026-10-19 取证）：并发 scrcpy 或活跃通话污染旗标——testCapture 返回，探针层透传 */
  conflictSuspected?: boolean;
  clustersHz: number[];
  f0MediansHz: (number | null)[];
}

/** 采集端口：干跑/真通话探针都经它复用 testCapture（真录音同一测量入口） */
export interface ProbeCapturePort {
  testCapture(args: { serial: string; seconds?: number; source?: string }): Promise<ProbeCaptureResult>;
}

/* ============================ 结果形状 ============================ */

/** 静态探针结果（设计文档 §2.1；全部字段咨询性 advisory，null=该项未取到，不阻断） */
export interface StaticProbeResult {
  /** scrcpy --version 解析出的版本串（如 'v4.1'）；解析失败/未提供版本探测 = null（advisory） */
  scrcpyVersion: string | null;
  deviceModel: string | null;
  androidVersion: string | null;
  /** ro.build.version.sdk；解析不成整数 = null */
  sdkVersion: number | null;
  /** dumpsys media.audio_policy 前 2KB 原文（HAL 通路取证的原始素材，宽松解析交上层） */
  audioPolicyDump: string | null;
}

/** 干跑探针结果（无需通话，验证 open + 采声纹） */
export interface DryRunProbeResult {
  source: AudioSource;
  /** testCapture 成功打开并采到容器（不等于有声音——通话源无通话时零字节属正常） */
  success: boolean;
  /** 实测文件时长（秒） */
  duration: number;
  /** 有声时长（秒） */
  voicedSec: number;
  error: string | null;
  /**
   * 我方声纹基频中位数（Hz）：仅 `mic` 源在有声时给值（§3.4 声道归属的钥匙）；
   * 非 mic 源 / mic 无声 = null（不伪造）。
   */
  f0MedianHz: number | null;
  /** 卡（2026-10-19 取证）：并发采集/活跃通话污染旗标（透传自 testCapture） */
  conflictSuspected?: boolean;
  /** 卡③（2026-10-19 取证）：通话源干跑不应有声——>2s 时警告（活跃通话/并发采集污染） */
  dryRunUnexpectedVoice?: string;
}

/** 真通话探针结果（金标准：内容形态只有真通话才表现） */
export interface CallProbeResult {
  source: AudioSource;
  /** analyzeChannels verdict 原样；采集失败/无数据为 'unknown'（比严格联合诚实，与 profile 存串一致） */
  verdict: ChannelVerdict | 'unknown';
  /** describeCoverage 管线口径原样；失败为 'unknown' */
  coverage: CoverageCaliber | 'unknown';
  voicedSec: number;
  /** 我方侧声道基频中位数（stereo 分轨时 = L 那路 f0；单声道/未采到 = null，不猜） */
  selfF0Hz: number | null;
  /** 对端侧声道基频中位数（stereo 分轨时 = R 那路 f0；否则 null） */
  peerF0Hz: number | null;
  /** 串音实测旗标：true=检出两说话人 / false=测了没检出 / undefined=样本不足无结论（三态，勿塌成布尔） */
  selfBleedSuspected?: boolean;
  /** 卡②（2026-10-19 取证）：并发采集污染旗标（透传自 testCapture） */
  conflictSuspected?: boolean;
  error: string | null;
}

/* ============================ 静态探针（§2.1，无通话，串行独立超时） ============================ */

/** audio_policy dump 截断上限（派单：前 2KB）；JS 侧切片，不走设备端 `| head`（省一条 shell 依赖，见下方注释） */
const AUDIO_POLICY_HEAD_BYTES = 2048;

/** 逐条命令的默认独立超时（秒）——getprop 亚秒即回，dumpsys 给足 6s，任一超时只作废该项 */
const DEFAULT_CMD_TIMEOUT_SEC = 6;

/** getprop → 去空白；命令失败/空输出 → null */
function propOrNull(r: RunAdbResult): string | null {
  if (!r.ok) return null;
  const v = r.output.trim();
  return v ? v : null;
}

/**
 * 静态探针：无需通话，自动检测设备信息。串行执行，每个命令独立超时，失败不阻塞后续。
 * 每条命令各自 try——一命令炸（adb 抖动/超时/命令不存在）只让**该字段**落 null，不影响其它。
 *
 * ⚠ 偏离派单字面（`dumpsys media.audio_policy | head -c 2048`）：不在设备端管道 `head`，改为
 *   取完整 dumpsys 后在 JS 侧 `slice` 前 2KB。理由：`adb shell ...|head` 的管道由设备 sh 解释，
 *   Windows 宿主 + 各 ROM 下引号/管道行为不稳（本仓 adb.js 已因此对 content query 走 exec 字符串），
 *   且 adbShell 已在 2MB 处硬截断，JS 切片语义等价且零额外 shell 依赖。截断仍取「前 2KB」= 规格达成。
 */
export async function runStaticProbe(
  serial: string,
  runAdb: RunAdb,
  /** scrcpy 版本探测（注入 bootstrap 的 spawn 闭包）；缺省/抛错 = null（advisory，不阻断） */
  runScrcpyVersion?: () => Promise<string | null>,
): Promise<StaticProbeResult> {
  void serial; // serial 由注入的 runAdb 闭包绑定；此参数留给实现侧日志/未来按 serial 取指纹
  // 串行执行（并发 adb 会互相抢 adb server，设计文档 §1.4 并发政策同理）
  const one = async (fn: () => Promise<unknown>): Promise<null> => {
    try {
      await fn();
      return null;
    } catch {
      return null; // 单项失败已在结果里以 null 表达，这里只保证不冒泡
    }
  };

  const out: StaticProbeResult = {
    scrcpyVersion: null,
    deviceModel: null,
    androidVersion: null,
    sdkVersion: null,
    audioPolicyDump: null,
  };

  try {
    const model = propOrNull(await runAdb(['shell', 'getprop', 'ro.product.model'], DEFAULT_CMD_TIMEOUT_SEC));
    out.deviceModel = model;
  } catch {
    /* 保持 null */
  }
  await one(async () => {
    const rel = propOrNull(await runAdb(['shell', 'getprop', 'ro.build.version.release'], DEFAULT_CMD_TIMEOUT_SEC));
    out.androidVersion = rel;
  });
  await one(async () => {
    const sdkRaw = propOrNull(await runAdb(['shell', 'getprop', 'ro.build.version.sdk'], DEFAULT_CMD_TIMEOUT_SEC));
    const n = sdkRaw === null ? NaN : Number.parseInt(sdkRaw, 10);
    out.sdkVersion = Number.isFinite(n) ? n : null;
  });
  await one(async () => {
    const dump = await runAdb(['shell', 'dumpsys', 'media.audio_policy'], DEFAULT_CMD_TIMEOUT_SEC);
    out.audioPolicyDump = dump.ok && dump.output ? dump.output.slice(0, AUDIO_POLICY_HEAD_BYTES) : null;
  });
  await one(async () => {
    out.scrcpyVersion = runScrcpyVersion ? await runScrcpyVersion() : null;
  });

  return out;
}

/* ============================ 干跑探针（§2.2，无通话，复用 testCapture） ============================ */

/** 干跑阶段「应无声」的源集合（mic 除外——mic 干跑要采声纹） */
const DRYRUN_SILENT_SOURCES: ReadonlySet<AudioSource> = new Set([
  'voice-call',
  'voice-call-downlink',
  'voice-call-uplink',
  'voice-performance',
]);

/** 通话源干跑有声阈值（秒）——超过此值视为活跃通话/并发污染，应警告用户 */
const DRYRUN_UNEXPECTED_VOICE_THRESHOLD_SEC = 2;

/**
 * 干跑探针：对指定音频源做 testCapture（默认 5s）。mic 源额外采声纹 f0（§3.4 声道归属基准）。
 *
 * 诚实态（设计文档 §2.2）：通话源在**无通话**时零字节是结构性的（静音期不产包），
 * `success` 只表示通路能打开并产出容器，不代表通话中能采到内容——内容形态交真通话探针（§2.3）。
 * mic 无声（用户没对着说话）⇒ f0MedianHz=null，交由上层提示重录，本层不硬造。
 *
 * 卡③（2026-10-19 取证）：通话源干跑有声 >2s 时标记 `dryRunUnexpectedVoice` 警告——
 * 疑似活跃通话或并发 scrcpy 污染，上层应提示用户挂断后重试。
 */
export async function runDryRunProbe(
  port: ProbeCapturePort,
  serial: string,
  source: AudioSource,
  durationSec = 5,
): Promise<DryRunProbeResult> {
  let r: ProbeCaptureResult;
  try {
    r = await port.testCapture({ serial, seconds: durationSec, source });
  } catch (e) {
    return { source, success: false, duration: 0, voicedSec: 0, error: e instanceof Error ? e.message : String(e), f0MedianHz: null };
  }
  // mic 声纹只取我方声道（单声道主档 = ch0）；非 mic 不报声纹（通话源在干跑里没有可归属的我方样本）
  const micF0 = source === 'mic' && r.ok && r.voicedSec > 0 ? r.f0MediansHz[0] ?? null : null;
  const result: DryRunProbeResult = {
    source,
    success: r.ok,
    duration: r.durationSec,
    voicedSec: r.voicedSec,
    error: r.error,
    f0MedianHz: micF0,
  };
  // 卡②（2026-10-19 取证）：并发污染旗标透传（三态纪律同 selfBleedSuspected：undefined 不塌布尔）
  if (r.conflictSuspected !== undefined) result.conflictSuspected = r.conflictSuspected;
  // 卡③（2026-10-19 取证）：通话源干跑不应有声——超过阈值时警告（活跃通话/并发采集污染）
  if (DRYRUN_SILENT_SOURCES.has(source) && r.voicedSec > DRYRUN_UNEXPECTED_VOICE_THRESHOLD_SEC) {
    result.dryRunUnexpectedVoice = `干跑阶段通话源 ${source} 采到 ${r.voicedSec.toFixed(1)}s 有声内容（阈值 ${DRYRUN_UNEXPECTED_VOICE_THRESHOLD_SEC}s），疑似活跃通话或并发 scrcpy 污染，请挂断后重试`;
  }
  return result;
}

/* ============================ 真通话探针（§2.3 金标准，复用 testCapture 全链测量） ============================ */

/**
 * 真通话探针：实际录音 durationSec 秒，分析声道形态（verdict/coverage 走 testCapture 的
 * toMasterWav→analyzeChannels→describeCoverage 同一入口）。
 *
 * 串行约束（并发政策红线，设计文档 §1.4）：一次只开一路 scrcpy——本函数只跑**单源单段**，
 * 「逐源串行 + 间隔 ≥3s」的节奏由上层（calibrationService / 向导）保证，本层不开并发。
 *
 * 声道归属（§3.4 self/peer f0）仅在**实测双声道**时有意义：mono（含 one-sided/降单声道）下
 * 无法区分哪路是我方，selfF0/peerF0 一律 null（不拿 mono 的 ch0 冒充「我方」——那是推定，违铁律）。
 */
export async function runCallProbe(
  port: ProbeCapturePort,
  serial: string,
  source: AudioSource,
  durationSec = 20,
): Promise<CallProbeResult> {
  let r: ProbeCaptureResult;
  try {
    r = await port.testCapture({ serial, seconds: durationSec, source });
  } catch (e) {
    return {
      source,
      verdict: 'unknown',
      coverage: 'unknown',
      voicedSec: 0,
      selfF0Hz: null,
      peerF0Hz: null,
      error: e instanceof Error ? e.message : String(e),
    };
  }
  const stereo = r.channels >= 2;
  const result: CallProbeResult = {
    source,
    verdict: (r.verdict as ChannelVerdict) ?? 'unknown',
    coverage: (r.coverage as CoverageCaliber) ?? 'unknown',
    voicedSec: r.voicedSec,
    selfF0Hz: stereo ? r.f0MediansHz[0] ?? null : null,
    peerF0Hz: stereo ? r.f0MediansHz[1] ?? null : null,
    error: r.error,
  };
  // 三态旗标：undefined 必须原样传下去（"没测出来" ≠ "没检出"），不得用 ?? false 塌成布尔（评审 P1-1 同族）
  if (r.selfBleedSuspected !== undefined) result.selfBleedSuspected = r.selfBleedSuspected;
  // 卡②（2026-10-19 取证）：并发污染旗标透传（与 selfBleedSuspected 同三态纪律）
  if (r.conflictSuspected !== undefined) result.conflictSuspected = r.conflictSuspected;
  return result;
}
