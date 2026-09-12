/**
 * 数据层共享类型（2026-09 文书卷宗能力新增）。
 *
 * 本文件由数据层（db/*）维护案件 / 文书 / 卷宗相关的行类型与接口；
 * 分类器（classifier/*）可 `import type` 引用，不得在此写业务逻辑。
 */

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
  /** 规范化后的案号，唯一 */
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
  /** 启动采集时检测到其他 scrcpy 会话，并发捕获策略可能把音频静音 */
  conflictSuspect?: boolean;
  /**
   * 本条录音到底收录了谁（数据层的唯一真值，UI 必须按它标注，不得自行推定）：
   *  - `peer-only`         主档只有对端（默认。本机实测：VOICE_CALL 单路只听得到对方）
   *  - `mixed-self-peer`   用户显式开混音：L=我方 MIC / R=对端。**实验性质**：实测两路时间
   *                        基准不同（MIC 连续产包 106.1s vs 下行静音期不产包 51.9s，两路 peak
   *                        均撞 32768 削顶），混在一起会时间错位，不得当同轴双轨使用。
   *  - `peer + mic-file`   主档仅对端，我方声音另存独立文件（各自时间基准，绝不混音）
   */
  coverage?: 'peer-only' | 'self-only' | 'stereo-self-peer' | 'both-mixed' | 'duplicated-mono' | 'silent' | 'mixed-self-peer' | 'peer + mic-file';
  /** 第二份「我方」独立录音文件路径（coverage = peer + mic-file 时存在） */
  micFilePath?: string;
  /** 独立我方文件与主档的起点差（毫秒）；两者时间基准不同，不可直接对齐播放 */
  micFileOffsetMs?: number;
  /** 呼叫等待/三方：同一设备上第二路未单独升产进程 */
  multiCall?: boolean;
  /** 判定 multiCall 时的各态计数（offhook/ringing 并存），便于事后复核 */
  callCounts?: { max: number; ringing: number; offhook: number };
  /**
   * 双路各自的墙钟起点差（毫秒）。MIC 路要等主路出首帧才起，
   * 组装立体声时按此值给后起一路补头部静音，否则 L/R 会随累计静音线性漂移。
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
  warnOnConflict: boolean;
  pauseMirrorHint: boolean;
  /**
   * 我方声音的采集方式。默认 `off`：只录对端，不产出任何“双向”承诺。
   *  - `off`            单路，主档只有对端（默认）
   *  - `mix`            双路混成 L=我方/R=对方（实验性质，本机已实测左轨被系统静音）
   *  - `separate-file`  双路但各自成档，不混音、不做声道承诺
   */
  uplinkMode: 'off' | 'mic-fallback';
}

/** 可对外（渲染进程）回显的设置：密钥只留后 4 位 */
export interface CallAudioSettingsView extends Omit<CallAudioSettings, 'asrApiKey'> {
  asrApiKeyMasked: string;
  asrKeyConfigured: boolean;
}
