/**
 * 设备自适应录音（P1 管线）· 纯函数层。
 *
 * 三层决策架构（设计文档 §6.1，一句话版）：
 *  **内置先验给提示，校准向导给配置，逐文件实测给事实。**
 *  - profile 只决定「下一次采集用哪个源 / MIC 伴生开不开」；
 *  - 每条录音的 coverage/verdict/integrity 永远按该文件实测，本模块绝不参与口径判定
 *    （call-mixed 设计文档 §9「设备级指纹学习=推定，不做」红线针对口径层，本模块不越线）；
 *  - BUILTIN_PROFILES 只影响 UI 提示与向导预填，**不影响未校准设备的实际采集源**。
 *
 * 纪律（⑩-0A 同族）：
 *  - 存储 = settings KV 单键 `callAudio.profile.<canonicalId>`（值 = DeviceRecordingProfile JSON）；
 *    读写走 db/callRecordingService.ts 的专用函数，**不进 readCallAudioSettings 白名单**（R1 同款）。
 *  - 决策唯一出处 = resolveCaptureConfig（主进与渲染层共用；dialogue.ts 先例）。
 *  - 脏值/未知版本一律 normalize 成 null ⇒ fail-safe 回落全局配置（normalizeUplinkMode 先例）。
 *
 * 零 IO、零 node 依赖：渲染层可直接 import（Vite 图不得拖进 scrcpyRunner 的
 * node:child_process 链）。采集源白名单因此**收编在本模块**——scrcpyRunner.ts 原样
 * re-export 同名符号，既有 import 路径与行为零变更（caseNumber.ts 收编先例）。
 */

// P3 打分推荐所需的探针结果形状：type-only 引入（编译期擦除，本模块仍零 runtime node 依赖，
// 渲染层可安全 import——设计文档 §5「打分/归一是共享纯模块，渲染层直接 import 零 IPC」）。
import type { CallProbeResult, DryRunProbeResult, StaticProbeResult } from './deviceProbe';

/* ============================ 采集源白名单（单一出处） ============================ */

/** 采集源白名单（与 scrcpy ≥3.3 的 --audio-source 取值一致） */
export const AUDIO_SOURCES = [
  'voice-call',
  'voice-call-uplink',
  'voice-call-downlink',
  'voice-performance',
  'output',
  'playback',
  'mic',
] as const;
export type AudioSource = (typeof AUDIO_SOURCES)[number];

export function isAudioSource(v: unknown): v is AudioSource {
  return typeof v === 'string' && (AUDIO_SOURCES as readonly string[]).includes(v);
}

/* ============================ 数据模型 ============================ */

/** confidence 枚举（设计文档疑点④终裁：不叫 'known-good'——G9880 实证逐通漂移，先验过度自信即谎报） */
export const PROFILE_CONFIDENCE_VALUES = ['builtin', 'calibrated', 'observed', 'manual'] as const;
export type ProfileConfidence = (typeof PROFILE_CONFIDENCE_VALUES)[number];

/**
 * 校准探针的单源证据行（P2/P3 写入）。
 * P1 只校验**自己会转发呈现的四个核心字段**；其余（outcome/peak/separation…）是 P2 定稿
 * 的证据形状——透传不剥离：P1 替 P2 立字段白名单，等于拿未裁的规格吃掉将来的校准数据。
 */
export interface DeviceRecordingProbeSource {
  source: AudioSource;
  /** analyzeChannels 的 verdict 原样（ChannelVerdict 字符串；本模块不依赖 wavUtil，避免类型耦合） */
  verdict: string;
  /** describeCoverage 的 coverage 口径原样（CoverageCaliber 字符串） */
  coverage: string;
  voicedSec: number;
  /** P2/P3 证据扩展位（设计文档 §4.1 的 outcome/peak/separation 等），P1 透传 */
  [key: string]: unknown;
}

/**
 * 校准证据摘要（审计 + UI 展示；**不含音频、不含号码内容**——设计文档 §3.0 隐私纪律）。
 * recommended/score 可缺省：dispatch 形状有、设计文档 §4.1 富形状无（selfF0Hz/
 * halVoiceCallInput/scrcpyVersion 那一族）——P1 不裁两版规格，存在即校验、缺席不强迫。
 */
export interface DeviceRecordingProbe {
  perSource: DeviceRecordingProbeSource[];
  recommended?: AudioSource;
  score?: number;
  /** P2/P3 证据扩展位，P1 透传 */
  [key: string]: unknown;
}

/**
 * Per-device 录音配置（settings KV `callAudio.profile.<canonicalId>`，JSON 单键写）。
 * canonicalId 主键（疑点①终裁）：USB↔WiFi 换 transport 后 serial 变而设备不变，
 * 与 ⑩-0A「持久按 canonicalId、运行态按 serial」同一边界口径。
 */
export interface DeviceRecordingProfile {
  /** JSON 版本；未知版本 → normalize 返回 null（fail-safe 回落全局） */
  version: 1;
  canonicalId: string;
  /** 展示冗余（getprop ro.product.model 形态；权威读面 = devices.fingerprint_json） */
  deviceModel?: string;
  /** 推荐/校准/手动选定的采集源（必过 AUDIO_SOURCES 白名单） */
  audioSource: AudioSource;
  /** MIC 伴生（= 现行全局 uplinkMode 的每设备版） */
  micFallback: boolean;
  /** 校准落库时间（ISO 字符串；P2 写入） */
  calibratedAt?: string;
  confidence: ProfileConfidence;
  /** 校准探针结果（P2/P3 才产生；P1 只透传+校验形状） */
  probe?: DeviceRecordingProbe;
}

/** 全局配置形状（消费方从 CallAudioSettings 映射：source / uplinkMode==='mic-fallback'） */
export interface GlobalCaptureConfig {
  audioSource: AudioSource;
  micFallback: boolean;
}

/** 决策结果：下一次采集实际用什么。provenance 供 UI 如实展示「这台设备的源来自哪一层」 */
export interface ResolvedCaptureConfig {
  source: AudioSource;
  micFallback: boolean;
  provenance: 'profile' | 'global' | 'default';
}

/* ============================ 决策纯函数（唯一出处） ============================ */

/**
 * 决策：profile 优先，全局兜底，皆无落默认。零 IO。
 *
 * 守卫（设计文档 §4.2，原 arm 逻辑同款，收进纯函数防两处各写一遍）：
 *  `source === 'mic'` 时 micFallback 强制 false——主路已是物理麦克风，
 *  再另起一路 MIC 是自己录自己（现行 callAudioService 的 `else if (cfg.source === 'mic')`
 *  分支的等价迁移，profile=null 时行为逐字节不变）。
 *
 * 零回归守卫（P1 核心钉）：`resolveCaptureConfig(cfg, null)` ≡ 现行全局读法
 *  （source 缺省 'voice-call'；MIC 伴生 = uplinkMode 收敛值且主路非 mic）。
 */
export function resolveCaptureConfig(
  global: GlobalCaptureConfig,
  profile: DeviceRecordingProfile | null,
): ResolvedCaptureConfig {
  if (profile) {
    return {
      source: profile.audioSource,
      micFallback: profile.audioSource === 'mic' ? false : profile.micFallback,
      provenance: 'profile',
    };
  }
  // 脏值穿透语义与现行一致：applySettingsDefaults 只兜空串（`|| 'voice-call'`），
  // 非空脏串交给 scrcpyRunner 的白名单末位闸（buildScrcpyArgs）——本层不加第二道闸，
  // 否则「无 profile ⇒ 逐字节等价现状」的守卫钉就破了。
  const source = global.audioSource || 'voice-call';
  return {
    source,
    micFallback: source === 'mic' ? false : global.micFallback,
    provenance: global.audioSource ? 'global' : 'default',
  };
}

/* ============================ 归一化（脏值收敛单一出处） ============================ */

/**
 * 探针证据归一：形状不符整体丢弃（返回 null），核心字段合法则**透传**（含 P2/P3 的
 * outcome/peak/separation/selfF0Hz… 等未裁字段，不剥离）。
 * 两条纪律的平衡：
 *  - 证据链不允许部分伪造——perSource 里混一条脏行（源不在白名单/verdict 坏/秒数非数）
 *    就让整份 probe 不进 profile，读侧拿到的永远「要么完整可信、要么没有」；
 *  - P1 不替 P2 立字段白名单——设计文档 §4.1 的证据富形状（outcome/peak/separation/
 *    halVoiceCallInput/scrcpyVersion 且 recommended/score 可无）要 P2 定稿，P1 若 strict
 *    剥离会吃掉校准向导尚未落地就要写的字段（必然返工）。故只闸「P1 会转发呈现的四个核心
 *    字段」，其余原样保留。脏在核心字段=丢，脏在未知字段=由 P2 自己的 normalize 负责。
 */
function normalizeProbe(raw: unknown): DeviceRecordingProbe | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.perSource)) return null;
  const perSource: DeviceRecordingProbeSource[] = [];
  for (const item of obj.perSource) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const e = item as Record<string, unknown>;
    if (!isAudioSource(e.source)) return null;
    if (typeof e.verdict !== 'string' || typeof e.coverage !== 'string') return null;
    if (typeof e.voicedSec !== 'number' || !Number.isFinite(e.voicedSec)) return null;
    perSource.push({ ...(item as Record<string, unknown>), source: e.source, verdict: e.verdict, coverage: e.coverage, voicedSec: e.voicedSec } as DeviceRecordingProbeSource);
  }
  // 核心可选字段：在则验、不在不强迫（dispatch 有 recommended/score，设计文档 §4.1 无）
  if (obj.recommended !== undefined && !isAudioSource(obj.recommended)) return null;
  if (obj.score !== undefined && (typeof obj.score !== 'number' || !Number.isFinite(obj.score))) return null;
  return { ...(obj as Record<string, unknown>), perSource } as DeviceRecordingProbe;
}

/**
 * profile 归一（**读写两侧共用同一道闸**，脏值/未知版本→null）：
 *  - version 必为 1（未知版本 = 未来格式，绝不按旧语义猜读）；
 *  - canonicalId 必为非空字符串；
 *  - audioSource 必过 AUDIO_SOURCES 白名单（单一出处，不另造枚举清单）；
 *  - confidence 必过枚举；micFallback 只认真布尔 true（缺省/脏值 = false）；
 *  - deviceModel/calibratedAt 非字符串则按缺失；
 *  - probe 形状不符**只丢 probe**（证据是附属信息，不该拖累可用的采集配置）。
 */
export function normalizeDeviceProfile(raw: unknown): DeviceRecordingProfile | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) return null;
  if (typeof obj.canonicalId !== 'string' || !obj.canonicalId) return null;
  if (!isAudioSource(obj.audioSource)) return null;
  const confidence = obj.confidence;
  if (typeof confidence !== 'string'
    || !(PROFILE_CONFIDENCE_VALUES as readonly string[]).includes(confidence)) return null;

  const probe = obj.probe === undefined ? null : normalizeProbe(obj.probe);
  const out: DeviceRecordingProfile = {
    version: 1,
    canonicalId: obj.canonicalId,
    audioSource: obj.audioSource,
    micFallback: obj.micFallback === true,
    confidence: confidence as ProfileConfidence,
  };
  if (typeof obj.deviceModel === 'string' && obj.deviceModel) out.deviceModel = obj.deviceModel;
  if (typeof obj.calibratedAt === 'string' && obj.calibratedAt) out.calibratedAt = obj.calibratedAt;
  if (probe) out.probe = probe;
  return out;
}

/* ============================ 内置先验表（只给提示，不给采集） ============================ */

/**
 * 内置先验表（设计文档 §4.3：**只写实证过的设备，宁缺毋滥**；随安装包发版更新，永不联网）。
 *  本仓实证两行：SM-G9880（Android 13，voice-call 可分离但 MIC 并发被系统静音）与
 *  SM-S916U（S23 Ultra，voice-call 混音单路且 MIC 伴生可用）。
 * 华为/小米/OPPO/VIVO 无实证 ⇒ 不写种子行，UI 显示「未知机型，建议校准」。
 *
 * ⚠ 本表**永不进入采集决策链**：resolveCaptureConfig 只吃已落库 profile（KV 读回）；
 *  未校准设备走全局兜底分支，与先验推荐是否一致无关。表里的 canonicalId 只是行标识
 *  （真设备 canonicalId 由 identity 层生成，与此不同形），匹配一律走 deviceModel。
 */
export const BUILTIN_PROFILES: ReadonlyArray<DeviceRecordingProfile> = [
  {
    version: 1,
    canonicalId: 'samsung-sm-g9880',
    deviceModel: 'SM-G9880',
    audioSource: 'voice-call',
    micFallback: false,
    confidence: 'builtin',
  },
  {
    version: 1,
    canonicalId: 'samsung-sm-s916u',
    deviceModel: 'SM-S916U',
    audioSource: 'voice-call',
    micFallback: true,
    confidence: 'builtin',
  },
];

/**
 * 按 deviceModel 匹配内置先验（大小写不敏感的包含匹配；无匹配返回 null）。
 * 只供 UI 提示与向导预填（P2 消费）；未命中 ≠ 采不到，只是「无先验可参考」。
 */
export function matchBuiltinProfile(deviceModel: string | null | undefined): DeviceRecordingProfile | null {
  if (!deviceModel) return null;
  const upper = deviceModel.toUpperCase();
  return BUILTIN_PROFILES.find((p) => p.deviceModel && upper.includes(p.deviceModel.toUpperCase())) ?? null;
}

/* ============================ P3 打分推荐（纯函数，主进+渲染层共用） ============================ */
/**
 * 打分矩阵常量（设计文档 §3.2，全部进纯函数便于表驱动单测与「一件事一个出处」）：
 * 每个分值只在此处出现一次，UI/服务一律经 {@link scoreAndRecommend} 取，不得就地再拼一份阈值。
 */
export const SCORE = {
  /** 两声道确属两个说话人（separable / stereo-self-peer）——证据完整、对话式转写可用 */
  separable: 100,
  /** duplicated/both-mixed 且实测两说话人（双方同轨实证） */
  dupWithBleed: 70,
  /** duplicated/both-mixed 但串音无结论（帧不足或同性别盲区）——大概率混音，内容未实证 */
  dupNoConclusion: 55,
  /** 仅对端 + 疑似我方串音 */
  peerWithBleed: 50,
  /** 纯对端（干净）——需配 MIC 伴生补我方 */
  peerClean: 40,
  /** 仅我方（self-only / one-sided ch0）——几乎无用 */
  selfOnly: 10,
  /** 有声但样本不足以硬判（voicedSec < 门槛且非静默非报错）——「测到了但不敢下结论」，降档 */
  inconclusive: 5,
  /** 打开但零声 */
  silent: 0,
  /** 打不开 / 采集报错——从候选剔除 */
  openFailed: -1,
} as const;

/** 有声时长门槛（秒）：低于此不参与内容形态硬判（IVR+说话应远超；不足按 inconclusive 降档）。设计 §3.2 */
export const VALIDITY_MIN_VOICED_SEC = 3;

/** 单源打分结果（写进 profile.probe.perSource 的证据行） */
export interface SourceScore {
  source: AudioSource;
  score: number;
  verdict: string;
  coverage: string;
  voicedSec: number;
  outcome: 'voiced' | 'silent' | 'open-failed' | 'not-probed' | 'inconclusive';
  /** 串音三态（仅内容形态判定有意义时非空；profile 透传字段） */
  selfBleedSuspected?: boolean;
  /** 我方声纹（mic 源证据行带上；其余 null） */
  selfF0Hz?: number | null;
  /** 卡②（2026-10-19 取证）：并发采集/活跃通话污染旗标 */
  conflictSuspected?: boolean;
}

/** {@link scoreAndRecommend} 输出（推荐 + 证据 + 降级旗标，单一出口） */
export interface Recommendation {
  recommended: AudioSource;
  micFallback: boolean;
  score: number;
  reason: string;
  /** 全部候选 ≤0 分（该设备经此通路采不到）——UI 据此走「全静音建议清单」（设计 §3.2 规则 3） */
  allSilent: boolean;
  perSource: SourceScore[];
  /** 卡④（2026-10-19）：干跑探针原始数据（进档案用，不参与打分） */
  dryRunRows?: DryRunProbeResult[];
}

/**
 * 内容形态 → 分（设计 §3.2 矩阵，coverage 为主键、verdict/selfBleed 三态为副键）。
 *
 * 为什么键在 coverage 而不是 verdict：describeCoverage 是管线口径唯一出口，
 * `duplicated` 的 voice-call 在口径里报的是 **peer-only**（单条对端通路降单声道）——
 * 「到底是不是双方同轨」只能靠 verdict=duplicated + 串音三态区分（peer-only+dup+bleed=true 才是 70 档，
 * peer-only+dup+无结论是 55 档，纯对端干净才是 40 档）。三态 undefined 绝不塌成 false（评审 P1-1 同族）。
 */
function formScoreOf(coverage: string, verdict: string, selfBleed: boolean | undefined): number {
  if (coverage === 'silent' || verdict === 'silent') return SCORE.silent;
  // 100 必须是**真分轨**（stereo-self-peer）；separable 但被降成单声道 = both-mixed（内容完整、无法逐轨转写）→ 70 档
  if (coverage === 'stereo-self-peer') return SCORE.separable;
  if (coverage === 'both-mixed') return SCORE.dupWithBleed;
  if (coverage === 'self-only') return SCORE.selfOnly;
  if (coverage === 'peer-only') {
    // duplicated：两声道同一内容，「是不是双方」只能靠串音三态；其余 one-sided/mixed = 单侧
    if (verdict === 'duplicated') return selfBleed === true ? SCORE.dupWithBleed : SCORE.dupNoConclusion;
    return selfBleed === true ? SCORE.peerWithBleed : SCORE.peerClean;
  }
  // coverage 不认识的串（'unknown' 已在 error 分支处理，这里兜未归类内容）：按 verdict 保守
  if (verdict === 'separable-speakers') return SCORE.separable;
  if (verdict === 'duplicated') return selfBleed === true ? SCORE.dupWithBleed : SCORE.dupNoConclusion;
  if (verdict === 'mixed-in-both') return SCORE.dupNoConclusion;
  return SCORE.peerClean;
}

/**
 * 单条真通话探针 → 打分（含有效性门槛与 open-failed/silent 归类）。纯函数、可单测。
 * 门槛顺序即优先级：先剔除「打不开」（error）与「零声」（silent），再看有声时长够不够硬判，
 * 最后才按内容形态给分——避免把零字节误当「打开成功但静音」。
 */
export function scoreCallProbe(p: CallProbeResult): SourceScore {
  const base: SourceScore = {
    source: p.source,
    score: 0,
    verdict: p.verdict,
    coverage: p.coverage,
    voicedSec: p.voicedSec,
    outcome: 'not-probed',
    selfF0Hz: p.selfF0Hz ?? null,
  };
  if (p.error) return { ...base, score: SCORE.openFailed, outcome: 'open-failed' };
  if (p.coverage === 'silent' || p.verdict === 'silent') return { ...base, score: SCORE.silent, outcome: 'silent' };
  if (p.voicedSec < VALIDITY_MIN_VOICED_SEC) {
    const extras: Record<string, unknown> = {};
    if (p.selfBleedSuspected !== undefined) extras.selfBleedSuspected = p.selfBleedSuspected;
    if (p.conflictSuspected !== undefined) extras.conflictSuspected = p.conflictSuspected;
    return { ...base, score: SCORE.inconclusive, outcome: 'inconclusive', ...extras };
  }
  const score = formScoreOf(p.coverage, p.verdict, p.selfBleedSuspected);
  const extras: Record<string, unknown> = {};
  if (p.selfBleedSuspected !== undefined) extras.selfBleedSuspected = p.selfBleedSuspected;
  if (p.conflictSuspected !== undefined) extras.conflictSuspected = p.conflictSuspected;
  return {
    ...base,
    score,
    outcome: 'voiced',
    ...extras,
  };
}

/** scrcpy 版本串（'v4.1' / '4.1' / 'scrcpy 4.1 …'）→ [major, minor]；解析失败 null */
function parseScrcpyVersion(v: string | null): [number, number] | null {
  if (!v) return null;
  const m = /v?(\d+)\.(\d+)/.exec(v);
  if (!m) return null;
  return [Number.parseInt(m[1], 10), Number.parseInt(m[2], 10)];
}

/**
 * scrcpy 版本是否 ≥ [major, minor]（**版本比较唯一出处**：打分 reason 的 A16 提示与阶段 1 表格都用它）。
 * 版本串解析不了 ⇒ 返回 null（**不武断判新旧**，交由 UI 显「未取到」）；比较按 [major,minor] 字典序。
 */
export function scrcpyVersionAtLeast(version: string | null, min: [number, number]): boolean | null {
  const got = parseScrcpyVersion(version);
  if (!got) return null;
  if (got[0] !== min[0]) return got[0] > min[0];
  return got[1] >= min[1];
}

/**
 * 打分推荐主函数（设计 §3.2 推荐规则，**唯一出处**，UI/finishCalibration 只转发）。零 IO。
 *
 * 优先级：真通话证据（callProbes）是金标准，recommended 取其最高分源；
 * 干跑证据（dryRunProbes）供 micFallback 判定（mic 有声 = 伴生可行）；静态证据（staticProbe）
 * 只进 reason（版本门槛/通路裁剪等 advisory 提示），**不改分数**（三层永不互顶，§6.1）。
 */
export function scoreAndRecommend(
  staticProbe: StaticProbeResult | null,
  dryRunProbes: DryRunProbeResult[],
  callProbes: CallProbeResult[],
): Recommendation {
  // 1) 各真通话源打分
  const scored: SourceScore[] = callProbes.map(scoreCallProbe);

  // 2) 推荐 = 最高分源；同分按源稳定优先（voice-call 家族 > 其它），再按探针出现顺序兜底
  const best = pickBest(scored);

  // 3) 全静音判定：所有候选分 ≤ 0（openFailed/silent/inconclusive 里除 inconclusive 外）→ allSilent
  //    注意 inconclusive(5) 表示「采到但样本不足」，不算全静音；只要有 >0 源即非 allSilent。
  const usable = scored.filter((s) => s.score > 0);
  const allSilent = scored.length > 0 && usable.length === 0;

  // 4) micFallback：推荐是「纯对端/不含我方」（peer-only 且 verdict 非 duplicated 的正牌单侧，
  //    或分 ≤ peerWithBleed 档）且 mic 干跑有声。mic 并发静音的 G9880 型精修不在本次入参内（见下方 reason）。
  const micProbe = dryRunProbes.find((d) => d.source === 'mic') ?? null;
  const recommendedScore = best ? best.score : 0;
  const recommendedCoverage = best ? best.coverage : '';
  const needsOurVoice =
    !!best &&
    best.source !== 'mic' &&
    (recommendedCoverage === 'peer-only' || recommendedScore <= SCORE.peerWithBleed);
  const micWorks = !!micProbe && micProbe.success && micProbe.voicedSec > 0;
  let micFallback = needsOurVoice && micWorks;

  // 5) 无真通话证据 ⇒ 降级：沿用现行默认采集源（voice-call），不出假推荐
  const recommended: AudioSource = best && best.score > 0 ? best.source : 'voice-call';
  const scoreOut = best ? best.score : 0;
  if (!best || best.score <= 0) micFallback = false;

  // 6) reason（人话，单一出处在此，UI 只转发）
  const reasons: string[] = [];
  if (best && best.score > 0) {
    reasons.push(`实测最高分：${sourceScorePhrase(best)}`);
  } else if (allSilent) {
    reasons.push('所有通话源均采不到内容（全静音/打不开）：该设备经 VOICE_CALL 通路可能无法采集通话音频。');
  } else {
    reasons.push('无真通话探针证据，未产生实测推荐（沿用默认 voice-call，下次校准请完成真通话阶段）。');
  }
  if (micFallback) reasons.push('推荐附带 MIC 伴生补我方声音。');
  else if (needsOurVoice && !micWorks) reasons.push('推荐源不含我方声音，但 mic 干跑未采到声（伴生不开——请确认已对手机说话且 mic 未被占用）。');
  // 静态层只加提示、不改判
  if (staticProbe) {
    const adv = staticAdvisory(staticProbe);
    if (adv) reasons.push(adv);
  }

  // 卡④（2026-10-19）：干跑探针原始数据带出（进档案用，标注 phase='dryrun'）
  const dryRunRows = dryRunProbes;

  return {
    recommended,
    micFallback,
    score: recommendedScore > 0 && best && best.source === recommended ? scoreOut : recommendedScore,
    reason: reasons.join('；'),
    allSilent,
    perSource: scored,
    dryRunRows,
  };
}

/** 同分取更稳的（voice-call 家族优先），再按探针顺序（先测的先赢）——设计 §3.2 规则 1 */
const SOURCE_STABILITY_RANK: AudioSource[] = ['voice-call', 'voice-call-downlink', 'voice-performance', 'voice-call-uplink', 'mic', 'output', 'playback'];
function pickBest(scored: SourceScore[]): SourceScore | null {
  if (!scored.length) return null;
  let best = scored[0];
  const rank = (s: SourceScore): number => SOURCE_STABILITY_RANK.indexOf(s.source);
  for (const s of scored) {
    if (s.score > best.score) {
      best = s;
    } else if (s.score === best.score && rank(s) >= 0 && (rank(best) < 0 || rank(s) < rank(best))) {
      best = s;
    }
  }
  return best;
}

/** 单源得分的人话（reason 用；与 audioSourceLabel 不同层——这里带分值语义） */
function sourceScorePhrase(s: SourceScore): string {
  return `${s.source}（verdict=${s.verdict} / coverage=${s.coverage}，${s.score} 分）`;
}

/** 静态探针 → advisory 提示句（版本门槛/通路裁剪），无提示返回 '' */
function staticAdvisory(staticProbe: StaticProbeResult): string {
  const parts: string[] = [];
  if (staticProbe.sdkVersion != null && staticProbe.sdkVersion < 30) {
    parts.push(`Android SDK ${staticProbe.sdkVersion} < 30（A11 以下），scrcpy 通话音频不可用`);
  }
  if (scrcpyVersionAtLeast(staticProbe.scrcpyVersion, [3, 2]) === false
    && staticProbe.sdkVersion != null && staticProbe.sdkVersion >= 36) {
    parts.push('scrcpy 版本 <3.2 而设备为 A16+，可能假性全静音（#5698 已在新版修复）');
  }
  return parts.join('；');
}

/** 干跑探针 → 证据行（卡④ 2026-10-19：干跑数据进档案，标注 phase='dryrun'） */
function dryRunToSourceRow(d: DryRunProbeResult): DeviceRecordingProbeSource {
  const row: DeviceRecordingProbeSource = {
    source: d.source,
    verdict: d.success ? 'open' : 'open-failed',
    coverage: d.success ? 'present' : 'absent',
    voicedSec: d.voicedSec,
    phase: 'dryrun',
  };
  row.outcome = d.success ? (d.voicedSec > 0 ? 'voiced' : 'silent') : 'open-failed';
  if (d.f0MedianHz != null) row.selfF0Hz = d.f0MedianHz;
  if (d.conflictSuspected !== undefined) row.conflictSuspected = d.conflictSuspected;
  return row;
}

/** 推荐结果 → profile.probe 证据形状（**唯一映射点**，finishCalibration 与 UI 展示共用） */
export function recommendationToProbe(r: Recommendation): DeviceRecordingProbe {
  // 卡④（2026-10-19）：真通话探针（phase='call'）+ 干跑探针（phase='dryrun'）合并进 perSource
  const callRows = r.perSource.map((s) => {
    const row: DeviceRecordingProbeSource = { source: s.source, verdict: s.verdict, coverage: s.coverage, voicedSec: s.voicedSec, phase: 'call' };
    row.outcome = s.outcome;
    if (s.selfBleedSuspected !== undefined) row.selfBleedSuspected = s.selfBleedSuspected;
    if (s.selfF0Hz != null) row.selfF0Hz = s.selfF0Hz;
    if (s.conflictSuspected !== undefined) row.conflictSuspected = s.conflictSuspected;
    return row;
  });
  return {
    perSource: [...callRows, ...(r.dryRunRows?.map(dryRunToSourceRow) ?? [])],
    recommended: r.recommended,
    score: r.score,
  };
}
