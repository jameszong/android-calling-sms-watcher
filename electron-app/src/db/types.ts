/**
 * 数据层共享类型（2026-09 文书卷宗能力新增）。
 *
 * 本文件由数据层（db/*）维护案件 / 文书 / 卷宗相关的行类型与接口；
 * 分类器（classifier/*）可 `import type` 引用，不得在此写业务逻辑。
 */

// 口径词汇的唯一来源（零依赖纯模块，type-only import 不会把主进程代码带进渲染层）
import type { CoverageCaliber } from '../callAudio/wavUtil';

/* ============================ 案件 cases ============================ */

export type CaseType =
  | 'civil'
  | 'criminal'
  | 'administrative'
  | 'enforcement'
  | 'bankruptcy'
  | 'unknown';

export type CaseStage =
  | 'first_trial'
  | 'second_trial'
  | 'retrial'
  | 'enforcement'
  | 'preservation'
  | 'other'
  | 'unknown';

export type CaseStatus = 'active' | 'closed';

export type PartyRole = 'plaintiff' | 'defendant' | 'third_party' | 'unknown';

export interface CaseParty {
  name: string;
  role: PartyRole;
}

/** cases 表行 */
export interface CaseRow {
  id: number;
  /** 规范化后的案号（T18/M1 重建后是唯一案件域案的缓存串：可空=诉前、可 NULL=无主案号；
   *  类型暂留 string 不破坏既有消费方——旧形状库上永为真串，见回报。
   *  ⚠ P2-10 评审闭环曾收编为 string|null：tsc 实测破坏点落在 src/stores/cases.ts 两处
   *  （openCase(case_number) 传参），本卡禁碰 stores/，按裁决回退本项；转 ①b 随渲染层收窄）。 */
  case_number: string;
  court_name: string | null;
  case_type: CaseType;
  stage: CaseStage;
  /** 案由/案件名称 */
  title: string | null;
  /** JSON 字符串：CaseParty[] */
  parties_json: string;
  status: CaseStatus;
  /** 绑定的案件文件夹绝对路径 */
  folder_path: string | null;
  next_hearing_at: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;

  // —— T18/M1 重建新增（PRD D7）+ M2 close_method ——
  // 旧形状库（未跑领域迁移的测试库）SELECT 不含这些列，故为可选；
  // 域库行由 caseDomain.readCaseRow 显式列清单查出。
  our_role?: string | null;
  cause?: string | null;
  subject_amount?: number | null;
  current_stage?: string | null;
  /** 结案方式（判决/调解/撤诉/终本/执结；M2 case:close method） */
  close_method?: string | null;
}

export interface CaseListOptions {
  status?: CaseStatus | '';
  limit?: number;
  offset?: number;
  keyword?: string;
}

/* ====================== 法院文书 court_documents ====================== */

/** 分类来源；与归档规则 source 语义一致 */
export type DocumentClassifierSource = 'builtin' | 'learned' | 'manual' | 'ai';

/**
 * court_documents 表行（含 2026-09 新增的分类列）。
 * doc_type 的取值见 classifier/rules.ts 的 DocType（此处用 string 避免跨模块循环依赖）。
 */
export interface DocumentRow {
  id: number;
  sms_id: number | null;
  original_url: string | null;
  document_name: string | null;
  file_path: string | null;
  file_size: number;
  download_time: string | null;
  status: string | null;
  case_number: string | null;
  source_type: string | null;

  // —— 2026-09 新增列 ——
  /** 文书种类 code（DocType） */
  doc_type: string | null;
  /** 规范标题（区别于法院原始文件名） */
  doc_title: string | null;
  /** 归档项 code：当前仅实用版 p01..p10（评查版编码因 ELv2 派生问题已废弃，不得新写） */
  archive_item: string | null;
  /** 文件内容 SHA-256（hex），用于去重 */
  content_hash: string | null;
  sort_order: number;
  classifier_src: DocumentClassifierSource | null;
  case_id: number | null;
  /** 文书载明日期（YYYY-MM-DD），用于时间线排序；可空 */
  /** 文书载明日期（原预留列，已撤除；如需再引入必须同时给出写入方） */
}

export interface ClassificationPatch {
  item_code: string;
  doc_type: string;
  doc_title: string;
  source: DocumentClassifierSource;
}

export interface DocumentGroup {
  itemCode: string;
  itemName: string;
  docs: DocumentRow[];
}

/* ========================= 归档学习规则 ========================= */

export type ArchiveRuleSource = 'builtin' | 'learned' | 'manual';

/** archive_rules 表行 */
export interface ArchiveRuleRow {
  id: number;
  /** '*' 表示通用，否则为 CaseType */
  scope: string;
  keyword: string;
  item_code: string;
  hit_count: number;
  source: ArchiveRuleSource;
  created_at: string;
  updated_at: string;
}

/* ============================ 时间线 ============================ */

export type TimelineEventKind = 'sms' | 'document' | 'hearing';

export interface TimelineEvent {
  kind: TimelineEventKind;
  /** ISO/YYYY-MM-DD HH:mm:ss 形式的统一时间戳，用于排序与展示 */
  at: string;
  title: string;
  meta?: Record<string, unknown>;
  refId: number;
}

/* ============================ 卷宗生成 ============================ */

/**
 * 归档相关类型统一以 classifier/checklist（清单）与 archive/archiveTypes
 * （选项/结果）为单一事实源；本文件只转发，不再重复定义，
 * 避免历史上“三处定义不一致”靠人肉对齐（npx tsc 查不出互相矛盾）。
 */
export type { ArchiveTemplate, ChecklistItem } from '../classifier/checklist';
export type {
  BuildArchiveOptions,
  BuildArchiveResult,
  ProducedFile,
  ArchiveOutFile,
  ArchiveOutFileKind,
} from '../archive/archiveTypes';

/* ===================== 通话录音 call_recordings ===================== */

/**
 * 采集状态。未走到 finalized 的记录不得交给可播列表：
 * 未回填长度的 WAV 会被播放器当成 0 长度而“静默失败”（见实测记录 §6）。
 */
export type CallRecordingStatus =
  | 'capturing'
  | 'captured'
  | 'finalized'
  | 'ready'
  | 'aborted'
  | 'failed'
  | 'discarded';

export type AsrStatus = 'none' | 'skipped' | 'queued' | 'running' | 'done' | 'failed';

/** 人工决策：null 待确认 / 1 保存 / 0 丢弃 */
export type KeepDecision = 0 | 1 | null;

export interface CallRecordingRow {
  id: number;
  device_serial: string;
  device_name: string | null;
  phone_number_owner: string | null;
  sim_slot: number | null;
  call_id: number | null;
  android_call_id: string | null;
  number: string | null;
  contact_name: string | null;
  direction: string | null;
  call_start_ms: number;
  call_end_ms: number | null;
  bill_duration_sec: number | null;
  captured_sec: number | null;
  raw_path: string | null;
  raw_size: number | null;
  raw_sha256: string | null;
  master_path: string | null;
  master_size: number | null;
  master_sha256: string | null;
  raw_expires_ms: number | null;
  sample_rate: number | null;
  channels: number | null;
  audio_source: string | null;
  status: CallRecordingStatus;
  truncated: number;
  integrity_json: string | null;
  asr_status: AsrStatus;
  asr_text: string | null;
  /**
   * 对话式转写 JSON（见 src/callAudio/dialogue.ts 的 DialogueTranscript）。
   * null = 没走过分轨路径；ASR 接口不返时间戳，所以气泡结构只能单独存。
   */
  asr_dialogue_json: string | null;
  asr_error: string | null;
  asr_provider: string | null;
  asr_model: string | null;
  asr_language: string | null;
  asr_chunks: number | null;
  asr_seconds: number | null;
  asr_tokens: number | null;
  /** 列是 INTEGER DEFAULT 0，但历史行/外部写入可为 NULL；asrQueue 已按 `?? 0` 防御，
   *  类型上如实标可空，避免渲染层拿它做算术时被类型系统骗过。 */
  asr_attempts: number | null;
  asr_next_retry_ms: number | null;
  asr_requested_at: number | null;
  asr_completed_at: number | null;
  keep_decision: KeepDecision;
  case_id: number | null;
  note: string | null;
  created_at: string | null;
  updated_at: string | null;
}

/** integrity_json 的结构（写入时序列化为 JSON 字符串） */
export interface CallRecordingIntegrity {
  /** 对话式转写：成功的发言片段数（分轨分句路径才写） */
  dialogueSegments?: number;
  /** 对话式转写：ASR 返回空而丢弃的片段数（静音/噪声段） */
  dialogueDroppedEmpty?: number;
  /** 对话式转写在第几个片段上失败（失败时整条按失败/重试处理，不写半截对话） */
  dialogueFailedAt?: number;
  /** 启动采集时检测到其他 scrcpy 会话，并发捕获策略可能把音频静音 */
  conflictSuspect?: boolean;
  /**
   * **管线口径**：本条主档是从哪条通路、以什么声道形态产出的（决策 C）。
   * 它**不回答“里面有没有我方声音”**——那是下面 `selfBleedSuspected` 的职责。
   * 取值定义与计算入口唯一：`src/callAudio/wavUtil.ts` 的 `describeCoverage()`；
   * 界面文案唯一出路：`src/callAudio/coverageDisplay.ts`。两者不得自行推定。
   *
   * 历史值（仅存量行、新数据不再写）：`duplicated-mono`（把测量结果当成口径的旧写法）、
   * `mixed-self-peer`（已删除的混音路径）、`peer + mic-file`。
   */
  coverage?: CoverageCaliber | 'duplicated-mono' | 'mixed-self-peer' | 'peer + mic-file';
  /**
   * **串音实测**：单声道主档内容里存在两个基频可分开的说话人 ⇒ 对端通路里疑似串进了我方声音。
   *  - `true`  界面写「仅对端通道，检测到疑似我方串音」（不得只写其中一半）
   *  - `false` 测过了、没检出（同性别两人本方法分不出来，不是“保证没有”）
   *  - 缺失   未测（历史行），UI 不得当成 false
   */
  selfBleedSuspected?: boolean;
  /** 串音检测的测量证据（簇中心/分离度/参与统计的浊音帧数） */
  selfBleedEvidence?: { separation: number; clustersHz: number[]; framesSampled: number };
  /** 第二份「我方」独立录音文件路径（coverage = peer + mic-file 时存在） */
  micFilePath?: string;
  /** 独立我方文件与主档的起点差（毫秒）；两者时间基准不同，不可直接对齐播放 */
  micFileOffsetMs?: number;
  /** 呼叫等待/三方：同一设备上第二路未单独升产进程 */
  multiCall?: boolean;
  /** 判定 multiCall 时的各态计数（offhook/ringing 并存），便于事后复核 */
  callCounts?: { max: number; ringing: number; offhook: number };
  /**
   * 旧双路混音遗留字段（仅存量行）：当时拿墙钟差去补**包序号时间轴**，
   * 60 秒通话可漂 89.7 秒，补出来的“同轴双轨”是错的——该路径已在 dc1e815 删除。
   */
  legStartOffsetMs?: number;
  /** 两路都在的最短秒数（原名 overlapSec，易被误读为"可信双向时长"） */
  minLegSec?: number;
  /** 两路包时长之差（秒）：>max(2s, 10% 话单) 必须计入完整性告警 */
  legGapSec?: number;
  /** 整程从未 promote 到 OFFHOOK（未接/拒接/忙音）：文件有声音但没有对话 */
  noConnect?: boolean;
  /** 启动恢复时修复过 WAV 头 */
  repaired?: boolean;
  /** 强杀导致未优雅退出 */
  ungracefulStop?: boolean;
  /**
   * 采集子进程在我们叫停**之前**就自己没了（被杀/崩/看门狗到点）。
   * 墙钟与修好的 WAV 头都会把这种情形伪装成完整录音，必须单独记账并计入 truncated。
   */
  collectorDiedEarly?: boolean;
  /** 头声明长度 > 实际可用字节（缺尾） */
  lostSec?: number;
  /** 错误描述 */
  error?: string;
  /** ASR 每片时长，便于事后校时 */
  chunkSeconds?: number[];
  /** 号码回填后改过名：存旧路径，证据链上保留原名 */
  renamedFrom?: string;
  /**
   * 本次采到的声道形态。本机 HAL 的 VOICE_CALL 实测只回吏下行，
   * 所以双向靠 downlink + mic 两路混成：L=我方，R=对方。
   * mono-far = 只拿到对方（上行路失败），mono-mic = 只拿到我方。
   * UI 与导出必须按此字段标注，不得一律写“双向”。
   */
  streamMode?: 'stereo' | 'stereo-self-peer' | 'mono-far' | 'mono-mic';
  /** 主路首包到达墙钟（毫秒）。重建时间轴只能靠墙钟，不能拿它去补包序号轴 */
  firstPacketAtMs?: number;
  /** 封存时刻的墙钟（毫秒） */
  wallEndMs?: number;
  /** 采集窗口的墙钟秒数（与话单同量纲，可比） */
  wallSec?: number;
  /** 已产出音频包的秒数（静音期不产包 ⇒ 必然 ≤ wallSec，不是丢录） */
  packetSec?: number;
  /** 实测有声时长（秒）：全流最响一声道的有声秒数 */
  voicedSec?: number;
  /** 声道形态实测判定（analyzeChannels 的 verdict） */
  verdict?: 'separable-speakers' | 'duplicated' | 'one-sided' | 'mixed-in-both' | 'silent';
  /** 两声道 lag-0 归一化互相关 */
  correlation?: number;
  /** 每声道实测统计（有声秒数/RMS/峰值/基频中位数） */
  channelStats?: Array<{ voicedSec: number; rms: number; peak: number; f0MedianHz: number | null }>;
  /** 每声道实际施加的增益范围 */
  channelGains?: Array<{ min: number; max: number }>;
  /** 上行（MIC）路失败或缺数据，仅含对方 */
  uplinkMissing?: boolean;
  /** 下行路失败或缺数据，仅含我方 */
  downlinkMissing?: boolean;
  /**
   * 旧双路混音遗留字段（仅存于历史行，新数据不再写）：上一版拿墙钟差去补
   * **包序号时间轴**，60 秒通话可漂 89.7 秒，产出的立体声是错的，已删该路径。
   */
  legSeconds?: { left: number; right: number };
  /** 两路都有数据的重叠时长（秒） */
  overlapSec?: number;
  /** 首路静默失败（实测 1/5）后的重试次数 */
  startRetries?: number;
  /** 去电靠 dialing 预启动而非 OFFHOOK，因此接前段也录到了 */
  dialingPreArm?: boolean;
}

export interface CallRecordingListOptions {
  deviceSerial?: string;
  caseId?: number | null;
  /** undefined = 不限；null = 仅要待确认（keep_decision IS NULL） */
  keepDecision?: KeepDecision;
  asrStatus?: AsrStatus | '';
  status?: CallRecordingStatus | '';
  /** 号码 / 转写文本关键词 */
  q?: string;
  fromMs?: number;
  toMs?: number;
  pendingOnly?: boolean;
  limit?: number;
  offset?: number;
  /** 默认 DESC；首页最近几条用 ASC */
  order?: 'asc' | 'desc';
}

export interface CallRecordingStats {
  total: number;
  pending: number;
  kept: number;
  discarded: number;
  today: number;
  asrRunning: number;
  asrFailed: number;
  asrQueued: number;
}

export interface StorageStats {
  /** 字节 */
  rawBytes: number;
  masterBytes: number;
  rawFiles: number;
  masterFiles: number;
  byDevice: Array<{ device_serial: string; files: number; bytes: number }>;
}

/** 设置 KV（前缀 callAudio.），真实存储仍是 settings 表的字符串 */
export interface CallAudioSettings {
  enabled: boolean;
  source: string;
  dir: string;
  rawKeepDays: number;
  scrcpyPath: string;
  asrEnabled: boolean;
  asrApiKey: string;
  asrBase: string;
  asrModel: string;
  asrLanguage: 'auto' | 'zh' | 'en';
  asrMaxSec: number;
  asrConsentAt: string;
  /**
   * 对话式转写（默认开）：主档实测为可分离双声道时，按声道 + 按发声片段分别送 ASR，
   * 界面才能做「谁在何时说了什么」的气泡视图（ASR 接口不返时间戳，坐标只能靠切片）。
   * 代价：**云端请求数从每通 1 次变成发言次数**（预算按内容长度算，见 dialogue.segmentBudget；
   * 额度由本机 RPM/TPM 滑窗控制）。关掉只影响文字形态，不影响录音本身。
   */
  asrDialogue: boolean;
  /** 本机滑窗限流：每分钟请求数上限（上游 MiMo 公布 RPM 100，默认留到 80） */
  asrRpm: number;
  /** 本机滑窗限流：每分钟 token 上限（上游 TPM 10K，默认留到 9000） */
  asrTpm: number;
  warnOnConflict: boolean;
  pauseMirrorHint: boolean;
  /**
   * 我方声音的采集方式。默认 `off`：不开第二路。
   *  - `off`          只起一路。主档形态由**每通实测**决定（能分轨就留立体声，否则单声道），
   *                   不靠推定。依据：本机 HAL 已在单条 voice-call 流里分好 L=我方/R=对方。
   *  - `mic-fallback` 另起一路 MIC，封存成**独立文件**（`_我方MIC.wav`）。绝不混进主档：
   *                   两路时间基准不同（MIC 连续产包、下行静音期不产包），混音会时间错位。
   *
   * 旧值 `mix` / `separate-file` 由 `normalizeUplinkMode()` 收敛成 `mic-fallback`（混音路径已删）。
   */
  uplinkMode: 'off' | 'mic-fallback';
}

/** 可对外（渲染进程）回显的设置：密钥只留后 4 位 */
export interface CallAudioSettingsView extends Omit<CallAudioSettings, 'asrApiKey'> {
  asrApiKeyMasked: string;
  asrKeyConfigured: boolean;
}
