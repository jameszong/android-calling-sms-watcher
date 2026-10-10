/**
 * 设备自适应录音（P2 校准向导 UI）· 展示与建档纯函数层。
 *
 * 纪律（coverageDisplay / spliceDisplay 同族）：
 *  - 面向用户的文案与判据**唯一出处**在本模块（零依赖纯函数、表驱动单测），
 *    store / 组件只转发，不得就地再拼一份标签或徽标规则；
 *  - 类型只从 deviceProfile.ts 做 **type-only** 导入（编译期护栏先例 spliceDisplay F-6：
 *    后端加枚举值时这里编译即红，不在运行时装第二份白名单拷贝）。
 *
 * P2 边界（诚实态）：探针阶段（静态/干跑/真通话）由 P3 接入真测量，向导本期是框架；
 *  向导最终落库走 {@link buildManualProfile}（confidence='manual'，**不写** calibratedAt/probe）——
 *  没跑真探针就标「已校准」是假档案，徽标语义留到 P3 有证据时才允许写 'calibrated'。
 */
import type {
  AudioSource,
  DeviceRecordingProfile,
  GlobalCaptureConfig,
  ResolvedCaptureConfig,
} from './deviceProfile';

/* ============================ 向导阶段与前置清单（单一出处） ============================ */

export interface CalibrationStage {
  key: 'checklist' | 'static' | 'dryrun' | 'call' | 'score' | 'save';
  /** el-steps 标题 */
  title: string;
  /** 推进方式：auto=到点自动进下一阶段；user=需要用户动作 */
  mode: 'user' | 'auto';
}

/** 六阶段定义（顺序即向导流程；设计文档 §3.1，编号对齐派单的 0..5） */
export const CALIBRATION_STAGES: ReadonlyArray<CalibrationStage> = [
  { key: 'checklist', title: '前置清单', mode: 'user' },
  { key: 'static', title: '静态探针', mode: 'auto' },
  { key: 'dryrun', title: '干跑探针', mode: 'auto' },
  { key: 'call', title: '真通话探针', mode: 'user' },
  { key: 'score', title: '打分推荐', mode: 'auto' },
  { key: 'save', title: '确认保存', mode: 'user' },
];

export interface CalibrationCheckItem {
  key: string;
  label: string;
}

/** 阶段 0 前置清单（派单五项；勾选全成才允许进入探针） */
export const CALIBRATION_CHECKLIST: ReadonlyArray<CalibrationCheckItem> = [
  { key: 'wifi-calling', label: '已关闭 WiFi calling（或确认测试呼叫走蜂窝网络）' },
  { key: 'sys-record', label: '已关闭系统内置通话录音' },
  { key: 'dialer-ai', label: '已关闭拨号器 AI 功能（如三星 Call Assistant）' },
  { key: 'headset', label: '已拔掉耳机 / 断开蓝牙（走听筒或扬声器，路由最标准）' },
  { key: 'test-number', label: '准备好测试号码（建议 10086 或 12368 等 IVR 自动语音）' },
];

/**
 * 阶段 2（干跑）逐源探针表（设计文档 §3.1-B）：mic 8s 采声纹 +
 * voice-call / voice-call-downlink 各 5s 验证 open。顺序即串行执行顺序。
 */
export const DRYRUN_SOURCES: ReadonlyArray<AudioSource> = ['mic', 'voice-call', 'voice-call-downlink'];

/**
 * 阶段 3（真通话）逐源探针表（设计文档 §3.1-C，每源 20s 串行，顺序即执行顺序）：
 * voice-call → downlink → uplink（此段提示持续说话）→ voice-performance（可跳过）。
 */
export const CALL_SOURCES: ReadonlyArray<AudioSource> = [
  'voice-call',
  'voice-call-downlink',
  'voice-call-uplink',
  'voice-performance',
];

/* ============================ 采集源人话标签（单一出处） ============================ */

/**
 * AUDIO_SOURCES 全集的展示名（新增源时这里的 Record 标注会让 tsc 即红）。
 * 导出仅为表驱动守卫测试可核对「标签集与白名单逐字同集」；消费方走 audioSourceLabel。
 */
export const SOURCE_LABELS: Record<AudioSource, string> = {
  'voice-call': '系统通话源（voice-call）',
  'voice-call-uplink': '仅本端上行（voice-call-uplink）',
  'voice-call-downlink': '仅对端下行（voice-call-downlink）',
  'voice-performance': '表演混音源（voice-performance）',
  output: '设备输出流（output）',
  playback: '播放流（playback）',
  mic: '物理麦克风（mic）',
};

/**
 * 源 → 人话标签。KV 里的脏串**原样返回**（如实展示，不翻译不吞掉——
 * 与 resolveCaptureConfig「脏串穿透、闸在 scrcpyRunner」同一语义；UI 翻译脏值=掩盖问题）。
 */
export function audioSourceLabel(source: string): string {
  return SOURCE_LABELS[source as AudioSource] ?? source;
}

/** 设备正在采集 ⇒ 拒绝开始校准的文案唯一出处（设置页入口守卫与向导阶段 0 共用，两处必须同串） */
export const CALIBRATION_BUSY_GUARD =
  '该设备正在采集通话录音，等本通结束再开始校准（校准与录音并发会互相静音）。';

/** 主路已是物理麦克风时，MIC 兜底被决策层强制关闭——禁用态文案唯一出处 */
export function micDisabledReason(source: string): string | null {
  return source === 'mic' ? '主路已是物理麦克风，不再另起第二路（MIC 兜底被决策层强制关闭）' : null;
}

/* ============================ 配置来源徽标（单一出处） ============================ */

export type BadgeTone = 'success' | 'info' | 'warning' | 'danger';

export interface ProfileSourceBadge {
  text: string;
  type: BadgeTone;
  /** 徽标下的小字说明（可空串） */
  note: string;
}

/**
 * 「配置来源」徽标：档案四态（已校准/手动/观察固化/内置先验落库）+ 无档案时按
 * 生效层（全局/缺省）呈现，内置先验命中**只加提示**（先验永不进采集决策，§4.3 红线）。
 *
 * 前提（与 resolveCaptureConfig 口径对齐）：provenance 由调用方用**同一个纯函数**算出，
 * 本函数只翻译成人话，不重算——两处各算一遍必然漂移（CLAUDE.md「一件事一个出处」）。
 */
export function profileSourceBadge(args: {
  profile: DeviceRecordingProfile | null;
  provenance: ResolvedCaptureConfig['provenance'];
  /** matchBuiltinProfile(deviceModel) 命中与否（只给提示，不给采集） */
  builtinHint: boolean;
  /** 设备是否在线（离线时「下一次采集生效」的说法不成立，note 要改口） */
  online: boolean;
}): ProfileSourceBadge {
  const { profile, provenance, builtinHint, online } = args;
  const nextLine = online ? '下一次该设备采集即用此配置。' : '设备当前离线，重新接入后按此配置采集。';
  if (profile) {
    switch (profile.confidence) {
      case 'calibrated': {
        const date = calibratedDateText(profile.calibratedAt);
        return {
          text: date ? `已校准（${date}）` : '已校准',
          type: 'success',
          note: `按本设备档案采集：${audioSourceLabel(profile.audioSource)}。${nextLine}`,
        };
      }
      case 'manual':
        return {
          text: '手动指定',
          type: 'info',
          note: `用户手动选定的配置：${audioSourceLabel(profile.audioSource)}。${nextLine}`,
        };
      case 'observed':
        return {
          text: '观察固化',
          type: 'info',
          note: '由被动观察一键固化的配置（未经历完整校准）。' + nextLine,
        };
      case 'builtin':
      default:
        // 落库档案的 confidence 枚举含 builtin（normalize 认），语义按「用户/工具固化的先验」展示
        return {
          text: '先验已落库',
          type: 'info',
          note: `档案按内置先验形态落库：${audioSourceLabel(profile.audioSource)}。${nextLine}`,
        };
    }
  }
  // 无档案：先验命中与否都不改变采集行为——徽标必须说清「实际按哪层生效」
  const layerText = provenance === 'global' ? '全局默认' : '内置缺省';
  return {
    text: builtinHint ? '内置先验参考' : '未校准',
    type: builtinHint ? 'warning' : 'info',
    note: builtinHint
      ? `该机型有内置先验（仅提示与向导预填，不影响采集）；当前实际按${layerText}生效。`
      : `尚未校准（未知机型或无先验），当前实际按${layerText}生效。`,
  };
}

/** calibratedAt（ISO 串）→ 'YYYY-MM-DD'；缺失/坏串返回 null（不伪造日期） */
export function calibratedDateText(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/* ============================ 全局层映射（消费点单一出处） ============================ */

/**
 * 设置视图 → resolveCaptureConfig 的全局入参。
 * `source` 在 CallAudioSettingsView 里是 string（KV 脏值现实，P1 决策 6）：
 * 脏串**原样穿透**给纯函数（其缺省/穿透语义与主进程一致），这里不做第二道白名单闸。
 */
export function globalConfigFromSettings(settings: { source: string; uplinkMode: string }): GlobalCaptureConfig {
  return {
    audioSource: settings.source as AudioSource,
    micFallback: settings.uplinkMode === 'mic-fallback',
  };
}

/* ============================ 建档构造（写侧唯一出口） ============================ */

/** 向导/手动配置的建档入参（设备展示身份由调用方从 devices store 带入） */
export interface ProfileDraftInput {
  canonicalId: string;
  /** 型号（getprop 形态）；未知传 null/空串 ⇒ 字段不落（不拿别名冒充型号） */
  deviceModel: string | null | undefined;
  audioSource: AudioSource;
  micFallback: boolean;
}

/**
 * 手动/向导 P2 占位保存的档案构造**单点**（两处入口共用，形状漂移编译即红）：
 *  - version:1、confidence:'manual'（没跑真探针不得标 'calibrated'——P2 诚实态）；
 *  - **不写** calibratedAt / probe（校准语义归 P3）；
 *  - deviceModel 只收非空字符串（空/脏 ⇒ 字段缺省，normalize 侧同样按缺失处理）。
 */
export function buildManualProfile(input: ProfileDraftInput): DeviceRecordingProfile {
  const out: DeviceRecordingProfile = {
    version: 1,
    canonicalId: input.canonicalId,
    audioSource: input.audioSource,
    micFallback: input.micFallback,
    confidence: 'manual',
  };
  if (typeof input.deviceModel === 'string' && input.deviceModel.trim()) out.deviceModel = input.deviceModel.trim();
  return out;
}

/**
 * 向导占位态的保存说明（单一出处）：说清「探针未跑、按手动生效、P3 才产校准档案」。
 * basis = 预填来源的徽标词，供句子复用。
 */
export function wizardPlaceholderNote(basisLabel: string): string {
  return `真实探针（静态/干跑/真通话）将在 P3 接入，本次未产生实测证据；` +
    `预填自「${basisLabel}」，保存后按「手动指定」生效（不记校准时间、不存探针证据）。`;
}

/** 预填来源的人话（D /E 阶段展示「推荐来自哪」；与徽标词同源，不另造第三套词） */
export function prefillBasisLabel(args: {
  hasProfile: boolean;
  builtinHint: boolean;
  provenance: ResolvedCaptureConfig['provenance'];
}): string {
  if (args.hasProfile) return '本设备现有档案';
  if (args.builtinHint) return '内置先验参考';
  return args.provenance === 'global' ? '全局默认配置' : '内置缺省配置';
}

/** 校准向导的设备入参（设置页卡片 → 对话框的唯一视图形状） */
export interface CalibrationTarget {
  canonicalId: string;
  /** 当前可达 transport serial（P3 探针用；离线时可为 null） */
  serial: string | null;
  /** 展示名（别名/型号兜底链，devices store 单一出处转发） */
  label: string;
  /** 型号（档案冗余或指纹视图；未知 null——先验匹配按此串做包含匹配） */
  model: string | null;
}
