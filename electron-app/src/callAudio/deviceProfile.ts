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
