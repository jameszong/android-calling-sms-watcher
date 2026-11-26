/**
 * 数据层共享类型（2026-09 文书卷宗能力新增）。
 *
 * 本文件由数据层（db/*）维护案件 / 文书 / 卷宗相关的行类型与接口；
 * 分类器（classifier/*）可 `import type` 引用，不得在此写业务逻辑。
 */

// 口径词汇的唯一来源（零依赖纯模块，type-only import 不会把主进程代码带进渲染层）
import type { CoverageCaliber } from '../callAudio/wavUtil';
// ASR 语种域的唯一出处（P0-1，零依赖纯模块）：设置值/派生态只引用，不在此重复定义。
import type { AsrLanguageSetting, AsrLanguageStatus } from '../callAudio/asrLanguage';
// EC20 通话结果闭集唯一出处（store.ts；type-only import 同样不进渲染层运行时）。
import type { Ec20CallStatus } from '../ec20/store';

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
  /** 规范化后的案号（T18/M1 重建后是唯一案件域案的缓存串：可空=诉前、可 NULL=无主案号）。
   *  ①b 收编（P2-10）：渲染层已切 caseListV2/caseWorkspace，openCase(case_number) 传参破坏点
   *  随 V2 store 重写消失，类型按事实源收窄为 string|null（NULL=无主案号，§3.1 缓存语义）。 */
  case_number: string | null;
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
  /** 案件别名（D12-1：用户自定义简短好记的名字） */
  alias?: string | null;
  /**
   * N1（2026-10-28）：建案来源判别列（幂等 ALTER 追加，不是表重建）。
   *
   * 取值集 `manual | auto | unknown`（**新写不得产 unknown**——它只来自存量回填）：
   *  - `manual` = 用户在「新建案件」里手填（createCase）；
   *  - `auto`   = 短信/文书自动归案（insertCaseRowOnDb / legacyUpsertCase）；
   *  - `unknown`= T18 迁移批的存量行，真实建案时刻不可恢复，宁缺勿谎。
   * 旧形状库无此列 ⇒ 可选 undefined（读面按列是否存在取用）。
   *
   * ⚠ 运行期判别**一律读本列**，不得再用 `folder_path IS NULL` 之类的代理谓词：
   * folder_path 在 caseService.UPDATABLE_FIELDS 里，用户可随时改写（N1 卡文口径）。
   */
  created_source?: string | null;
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

  // —— 2026-10 新增列（交费通知书要素，写入方=documentService 提取队列，唯一出口）。
  // 可选声明：SELECT * 行必带，但渲染层镜像类型（types.d.ts CourtDocumentRow，Mary 辖区）
  // 尚无此二列——必选会让 store 的跨层赋值红；列进入 types.d.ts 时随之收紧为必选。
  /** 缴费截止日 YYYY-MM-DD；'' = 扫描过未提取到（收敛哨兵），NULL = 未扫描 */
  fee_deadline?: string | null;
  /** 缴费金额含单位串（如 `520元`）；'' / NULL 语义同上 */
  fee_amount?: string | null;

  // —— D14-1 新增列（OCR 全量文本提取）——
  // 可选声明：既有库行在迁移前不含这些键；SELECT * 行建列后必带。
  /** OCR 全量文本（纯文本，视觉模型提取） */
  ocr_text?: string | null;
  /** OCR 状态：pending/processing/completed/failed */
  ocr_status?: string | null;
  /** OCR 模型名称（如 'doubao-vision-pro-32k'） */
  ocr_model?: string | null;
  /** OCR 完成时间（datetime 格式） */
  ocr_at?: string | null;
}

/**
 * D14-1：court_numbers 表行（含扩展字段）。
 *
 * 语义：法院号码绑定（含部门电话），复用 ⑩c-1 的 court_numbers 表；
 * 唯一读写出处仍是 src/db/caseDomain.ts。前四列必填（建表即有），
 * D14-1 五列为幂等 ALTER 追加故声明可选。
 */
export interface CourtNumberRow {
  id: number;
  court_id: number;
  normalized_number: string;
  created_at: string;

  // —— D14-1 扩展字段 ——
  /** 部门名称（如"立案庭"/"审判庭"/"执行局"/"财务室"） */
  department?: string | null;
  /** 来源文书 ID（关联 court_documents.id）；NULL = 手动添加 */
  source_doc_id?: number | null;
  /** 置信度（0-1）：正则 0.7 / LLM 确认 0.9 / 手动 1.0 */
  confidence?: number | null;
  /** 是否已核实（0=未核实，1=已核实） */
  verified?: number;
  /** 备注（人工标注） */
  note?: string | null;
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

/* ==================== 通信域统一查询（④a T13，任务书《开发任务书-通信组-M3.md》§4.1） ==================== */

/**
 * 三表行形状 = database.js `SELECT *` 全列不裁剪（§4.1-1）。
 * canonical 两列（T5b1）与 android_id/device_id 系 initDb 幂等 ALTER 追加，
 * 旧形状测试库可能缺列 ⇒ 一律标可选可空；渲染层消费前先 `?? null` 兜底。
 */
export interface CallRow {
  id: number;
  time: string | null;
  direction: string | null;
  number: string | null;
  /** 话单时长字符串（列是 TEXT，形态由采集侧决定） */
  duration: string | null;
  device_id?: string | null;
  recording_file?: string | null;
  android_id?: string | null;
  physical_device_id?: string | null;
  identity_epoch?: number | null;
  /**
   * EC20 通话结果列（ec20/schema.ts 幂等 ALTER 追加；ADB 旧行 NULL）。
   * 终态闭集唯一出处＝src/ec20/store.ts 的 EC20_CALL_STATUSES。
   * 通话页若要如实区分「已拒接/未接通/已结束」，必须消费本列而不是只看 direction+duration。
   */
  call_status?: Ec20CallStatus | null;
  /** 通话结束时刻（epoch ms；开始中的行/旧行 NULL） */
  call_end_ms?: number | null;
  /** 应用重启后发现「接入前已开始」的通话，从此刻续录的标记（0/1） */
  joined_mid_call?: 0 | 1 | null;
}

export interface SmsRow {
  id: number;
  time: string | null;
  direction: string | null;
  number: string | null;
  content: string | null;
  device_id?: string | null;
  android_id?: string | null;
  physical_device_id?: string | null;
  identity_epoch?: number | null;
}

export interface MmsRow {
  id: number;
  time: string | null;
  direction: string | null;
  number: string | null;
  subject: string | null;
  content: string | null;
  attachment_count?: number | null;
  device_id?: string | null;
  android_id?: string | null;
  physical_device_id?: string | null;
  identity_epoch?: number | null;
}

/** mms_attachments 行（④a 起返回顺序钉死 id 升序自然序） */
export interface MmsAttachmentRow {
  id: number;
  mms_id: number | null;
  part_id: string | null;
  content_type: string | null;
  filename: string | null;
  filepath: string | null;
  file_size: number | null;
}

/** sms:query / call:query / mms:query 统一入参（null/省略 = 不过滤该维） */
export interface CommQueryInput {
  /** 默认 200（database.js COMM_QUERY_DEFAULT_LIMIT）；须非负整数，否则回 { error } */
  limit?: number | null;
  /** 默认 0；须非负整数 */
  offset?: number | null;
  /** number 列精确匹配 */
  number?: string | null;
  /** LIKE `%q%`：sms=number|content；call=number；mms=number|subject|content */
  q?: string | null;
}

/** 统一信封（§3.2）；total = 过滤后全量计数。非法分页参数时调用方回 { error } 而非本形状 */
export interface CommQueryResult<T> {
  rows: T[];
  total: number;
}

/* ==================== 号码身份卡（④a case:numberIdentity，任务书 §4.1-5） ==================== */

/** 一条生效绑定：号码挂在哪个终态当事人、其名下哪些案（④a 终裁 D-2 补解绑键） */
export interface NumberIdentityBinding {
  /** 终态主体 id（合并重定向后；仅展示/路由用——解绑对准行请用 boundPartyId） */
  partyId: number;
  /** 绑定行真实 party_id（合并留行时 ≠ 终态 partyId）；partyContactRevoke 的 partyId 入参 */
  boundPartyId: number;
  /** 绑定行 contact_id；partyContactRevoke 的 contactId 入参 */
  contactId: number;
  partyName: string;
  /** 终态主体全部案件中 id 最小 membership 的 side（作用域异于 getCaseComms，见 D-4）；无 membership 行 = null */
  side: string | null;
  /** 终态主体全部 membership 所在案件的全部案号串，去重升序 */
  caseNumbers: string[];
}

/**
 * ⑩c-1（设计 §5.3 态 2）：一条**号码级法院绑定**（court_numbers 行）在身份卡上的投影。
 * 与 NumberIdentityBinding（当事人绑）并列的另一种归属——主体是法院而非当事人。
 */
export interface NumberIdentityCourtBinding {
  courtId: number;
  courtName: string;
  /**
   * 该法院**当前归属案件数**。口径单一出处（James 终裁，注释钉死）=
   * `COUNT(DISTINCT case_id) FROM case_court WHERE court_id=? AND is_current=1`
   * （当前归属，非历史；DISTINCT 冗余保险——idx_case_court_current 部分唯一索引
   * 本就保证每案至多一行 is_current=1）。
   */
  caseCount: number;
}

/**
 * 身份卡行。**含「有生效当事人绑定 ∪ 服务号 ∪ 有法院绑定（⑩c-1）」的号码**
 * （⑩c-1 行集扩展：纯法院绑号须出现在 rows，否则「法院号」徽标态不可达——
 * 设计 §5.3 态 2 身份徽标第四态）：
 * 三者皆无的号码、归一失败的号码不出现在 rows（前端按缺席渲染「未绑定」徽标）。
 */
export interface NumberIdentityRow {
  /** 归一后号码（contact.normalized_number 口径） */
  number: string;
  /**
   * 收敛到本 number 的全部输入原始串（trim 后形态，'+86…'/'0086…'/'裸号' 全收，
   * 入参首见序；④a 终裁 D-3）。前端回显/查找按本字段建 map，禁止自行 import
   * ../db/partyContact 归一（归一唯一出处在后端，渲染层零归一逻辑）。
   */
  rawNumbers: string[];
  /** isServiceNumber 判定（与绑定守卫同源，B 裁决） */
  isService: boolean;
  bindings: NumberIdentityBinding[];
  /**
   * ⑩c-1 号码级法院绑定（按 courtId 升序；无绑定 = 空数组）——
   * **纯增量**：既有 number/isService/rawNumbers/bindings（含解绑键 boundPartyId+contactId，
   * ④a 契约）逐字不动。
   */
  courtBindings: NumberIdentityCourtBinding[];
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
  /**
   * 单段录音＝该 raw 文件的 SHA-256。⚠ 拼接行（integrity.splice===true）＝**concat 规范件的哈希**，
   * 而 raw_path 只指段 1——「拿 raw_path 文件重算比对 raw_sha256」对拼接行必不匹配（非篡改）。
   * 取证重算须按 integrity.segments 整组重拼、或以 master_sha256（对单文件成立）为准。
   */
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
  /**
   * 逐句校订旁路 JSON（D7-3A）：键 = dialogue.segmentKey，值 = {t,at?}
   * （落库形状权威 = dialogue.ts parseCorrections JSDoc）。null/'' = 无校订。
   * **有效读必须经 applyCorrections**（导出/打印/整片投影共用），不得直接信 asr_text。
   */
  corrections_json: string | null;
  /** 豆包任务 UUID（重启续查）；MiMo 路径为空 */
  asr_task_id: string | null;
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
  /** 异步纪要（D-SUM：`skipped`＝未配 AI key 静默跳过，转写文本未上传；
   *  列是无 CHECK 的 TEXT DEFAULT 'none'，纯枚举扩展、零迁移） */
  summary_status: 'none' | 'queued' | 'running' | 'done' | 'failed' | 'skipped';
  summary_text: string | null;
  summary_error: string | null;
  summary_requested_at: number | null;
  summary_completed_at: number | null;
  asr_next_retry_ms: number | null;
  /**
   * **本轮转写开始时刻**（running 预写时打点）——消费口径是 `requeueStaleAsr`
   * 判「running 卡死超期」，**不是**「向服务端提交任务的时刻」（修复轮 Tom D7 钉语义，
   * 勿按字面改名或挪作提交时刻用）。
   */
  asr_requested_at: number | null;
  asr_completed_at: number | null;
  keep_decision: KeepDecision;
  case_id: number | null;
  note: string | null;
  created_at: string | null;
  updated_at: string | null;

  // —— D15-1 新增列（通话录音关联案件）——
  // 可选（`?:`）而非 `| null`：老库行是 ALTER 后补的 NULL，且关联引擎（后续卡片）
  // 是唯一写入方——此处只声明形状，不在本层加任何读写逻辑。
  /** 关联的 court_numbers.id（NULL = 未关联） */
  court_phone_id?: number | null;
  /** 关联置信度（0-1），阈值见 docs/设计方案-通话录音关联案件.md */
  court_match_confidence?: number | null;
  /** 关联理由（如"单案件自动关联"、"LLM判断"、"人工确认"） */
  court_match_reason?: string | null;
}

/**
 * 一个采集段的结束原因（D7-6 断连重启）。
 * - `device-lost`：250ms 轮询读不到通话态（设备 USB 断连，`readCallState` 抛错）
 * - `collector-dead`：设备在但采集子进程已没了（scrcpy 崩/被系统回收）
 * - `call-end`：通话正常挂断（finalize 主路径）
 * - `disabled`：用户中途关掉录音
 * - `device-gone`：设备被取消监控
 * - `shutdown`：App 退出前封存
 * - `boot-repair`：上次崩溃遗留，启动时按已落盘分段拼接恢复
 */
export type CallRecordingSegmentEndReason =
  | 'device-lost'
  | 'collector-dead'
  | 'call-end'
  | 'disabled'
  | 'device-gone'
  | 'shutdown'
  | 'boot-repair';

/**
 * 单个采集段的记账（D7-6）。USB 断连自动重启后，一通电话可能由多段拼成，
 * 每段各留自己的 `.segN.raw.wav`，拼接件不含伪造静音（时基＝音频位置，gap 不进入音频）。
 * 这些字段是渲染层「已拼接徽标 / 缺口标记 / 诊断区」（D7-6B Mary）的**唯一数据源**。
 */
export interface CallRecordingSegment {
  /** 1-based 段序（拼接顺序） */
  index: number;
  /**
   * 该段落盘的原始件路径（段 1 无 `.segN` 中缀，占既有基名）。
   * null＝该段没产出一帧可用人声（如起录即断）：仍入账，缺口账本才诚实。
   */
  rawPath: string | null;
  /**
   * 该路采集确认开始产字节的墙钟（ms）。
   * 与**前一段** endWallMs 之差＝该处缺口秒数（gap 的唯一算法出处 = service 层 computeSpliceLedger，
   * 渲染层只消费 segments/splice/gapSec 三个成品字段，不得自行再算一套）。
   */
  legStartMs?: number;
  /** 该段自身墙钟秒（采集器在位时长，与话单同量纲） */
  wallSec: number;
  /** 该段实收音频秒（该段 WAV 时长） */
  packetSec: number;
  /** 该段有声秒（可选，来自该段 analysis.voicedSec） */
  voicedSec?: number;
  /** 结束原因 */
  endReason: CallRecordingSegmentEndReason;
  /**
   * 该段起点在拼接后主档音频时间轴上的偏移秒（gap 不计入，＝前面各段 packetSec 之和）。
   * 拼接记账由 `computeSpliceLedger`（callAudioService）单点计算，渲染层不得自行累加。
   */
  offsetSec?: number;
  /** 采集器存活期结束（墙钟 ms）；与下一段 liveTmp 首包时间之差＝该处 gap */
  endWallMs?: number;
  /** 该段原始件字节数（定格时记账，purge 的 freedBytes 依此累加；rawPath=null 时省略） */
  bytes?: number;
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
  /**
   * EC20 四路桥录音实测账（P1-S3a 唯一写入点 = src/ec20/callController.ts）：
   * 只记录桥/录音汇的实际计数，不记录任何推定的「接通/成功」。
   */
  ec20?: {
    /** 实际交给录音汇的立体声帧数（0 ⇒ 不得 finalized） */
    frames: number;
    /** 帧数 × 帧长换算的音频秒数 */
    durationSec: number;
    /** 录音汇积压丢弃帧数 */
    droppedFrames: number;
    /** 播放队列满丢弃块数 */
    outputDroppedFrames: number;
    /** 输出背压暂停采集次数 */
    inputPauses: number;
    /** 采集硬件溢出/播放硬件欠载 */
    inputOverruns: number;
    outputUnderruns: number;
    /** 桥在通话中失败（整桥 fail closed） */
    bridgeFailed?: boolean;
  };
  /**
   * P1-4：进程崩溃/退出遗留的 EC20 `capturing` 行已由 EC20 启动对账认领（aborted）。
   * 文件保留、路径不交给手机录音修复链（scrcpy repair 语义不适用）。
   */
  ec20Reclaimed?: boolean;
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
  /**
   * D7-6：本条录音由**多个采集段**拼成（USB 断连重连自动重启）。单段录音不写此键。
   * 段序＝拼接顺序；每段字段见 CallRecordingSegment。渲染层缺口/徽标唯一数据源。
   */
  segments?: CallRecordingSegment[];
  /**
   * D7-6：主档是拼接件的旗标（segments.length ≥ 2 时为 true）。
   * 与 truncated 语义正交：截断＝尾部不完整，拼接＝中段缺口，可并存。
   */
  splice?: boolean;
  /**
   * D7-6：全部缺口总秒数（缺失的墙钟时长，不进入音频）。
   * ＝相邻段之间 (后段起点墙钟 − 前段终点墙钟) 之和；0/缺失＝无采集断连。
   */
  gapSec?: number;
  /** D13-6：本通话累计自动重启次数（≥ RESTART_MAX_ATTEMPTS = 额度耗尽）。 */
  restartAttempts?: number;
  /**
   * M1（2026-11-12）MIUI 系统录音导入件专用账（scrcpy 采集链不写这些键）：
   *  - `source='miui-builtin'` 溯源旗标（与列 audio_source 同值，证据链自描述）
   *  - `remotePath`/`remoteSize`/`remoteMtimeMs` 设备端原件路径与 stat 快照——
   *    `listImportedRemoteKeys` 的跳过闸键就在这三个字段上
   *  - `format`/`bitrateKbps`/`durationSec` `probeMp3` 实测（解析不出 ⇒ `probeFailed:true` 且这三键缺省）
   *  - `importedAt` 导入时刻字串；`note` 对外说明（单声道无法按声道分说话人）
   */
  source?: 'miui-builtin';
  remotePath?: string;
  remoteSize?: number;
  remoteMtimeMs?: number;
  /** MIUI 文件名括号里的联系人原串（可空；列 number 只存号码，不丢证据） */
  contact?: string;
  format?: 'mp3';
  bitrateKbps?: number;
  durationSec?: number;
  importedAt?: string;
  note?: string;
  probeFailed?: boolean;
}

/**
 * 列表行形状（任务 D 投影裁剪）：`CallRecordingRow` 去掉三列大文本 + `asr_brief` 摘要位。
 *
 * 大文本三列（asr_text / asr_dialogue_json / summary_text）单条可达 MB–百 MB 级，
 * 列表通道（`callAudio:list`）不再传输；全文走 `callAudio:getAsrText`，
 * 详情行仍走 `callAudio:get`（SELECT *）。
 */
export type CallRecordingListRow = Omit<
  CallRecordingRow,
  'asr_text' | 'asr_dialogue_json' | 'summary_text'
> & {
  /** 列表摘要（后端 substr 120 字，永不参与「有效转写」判定——那是详情通道的事） */
  asr_brief?: string | null;
};

export interface CallRecordingListOptions {
  deviceSerial?: string;
  caseId?: number | null;
  /**
   * N1（2026-10-28）：按话单 id 批量反查录音行——话单页 / 案件时间线的
   * 「这通电话有没有录音、录音 id 是多少」用（渲染层拿不到录音 id 的唯一补口）。
   *
   * 语义：
   *  - `undefined`/省略 = 不限；
   *  - **空数组 = 空集**（不是「不过滤」——调用方没话单可查时不该拿到全库录音）；
   *  - 长度上限 500（超出截断 + console.warn 一次，仿 limit clamp 形态）；
   *  - 与其余条件 **AND** 叠加。
   *
   * 命中 `idx_cr_call`（call_recordings(call_id)）；与 `cases.recording_file` 反向
   * 路径串无关——后者无索引无 FK 可悬空，**不得作判据**（Jerry 取证 2026-10-28）。
   */
  callIds?: number[];
  /** undefined = 不限；null = 仅要待确认（keep_decision IS NULL） */
  keepDecision?: KeepDecision;
  /**
   * 「已丢弃 = 回收箱」分离位（2026-11-06 需求）。
   * `true` ⇒ 只返回 `keep_decision IS NULL OR keep_decision = 1`（未决策 + 已保存），
   * 供活动视图（主列表/统计条同口径）与回收箱 tab 分离；省略/`false` = 不限。
   * 谓词与 `statsCallRecordings` 的 total/today/asrFailed（`keep_decision IS NOT 0`）、
   * `pendingAsrIds` 的取数条件同族——判定只此一套，别在渲染层再抄一遍。
   * 与 `keepDecision` 精确过滤**并存且互不覆盖**：两者 AND 叠加
   * （例如 `keepDecision: null` + `excludeDiscarded: true` = 未决策行，等价于待确认视图）。
   */
  excludeDiscarded?: boolean;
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
  /** ASR 供应商：豆包录音文件识别标准版（默认）/ MiMo（兼容） */
  asrProvider: 'doubao' | 'mimo';
  /** MiMo 的 API Key（KV：callAudio.asrApiKey）。与 asrApiKeyDoubao 二选一，无回退链 */
  asrApiKey: string;
  /**
   * 豆包语音（openspeech）API Key（KV：callAudio.asrApiKeyDoubao），UUID 格式。
   * 与 asrApiKey（MiMo）、全局 ai_api_key（方舟）**互不通用**（实测三种鉴权头全 401）
   * ——取键判定唯一出处 `callAudio/asrProvider.resolveAsrKey`。
   */
  asrApiKeyDoubao?: string;
  asrBase: string;
  asrModel: string;
  /** 豆包：单声道说话人聚类分离 */
  asrSpeakerInfo: boolean;
  /** 豆包：标点 / ITN / 顺滑 */
  asrEnablePunc: boolean;
  asrEnableItn: boolean;
  asrEnableDdc: boolean;
  /** ASR 完成后异步生成 ≤200 字纪要（复用 ai_api_key） */
  summaryEnabled: boolean;
  /**
   * 应用层语种设置（P0-1：唯一出处 `callAudio/asrLanguage.ts`）。
   * 持久化/运行时类型只有有效三值；KV 里的原始串（可能非法）不在这里，
   * 由 `readCallAudioSettings` 原样带出、`toSettingsView` 计算 status/raw。
   */
  asrLanguage: AsrLanguageSetting;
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

/**
 * 可对外（渲染进程）回显的设置：密钥只留后 4 位。
 * D-ASR（二选一契约）：两把 key 各自 masked/configured——UI 按**当前供应商**取对应字段，
 * `asrApiKeyMasked`/`asrKeyConfigured` 语义收窄为 **MiMo 那把**（旧名不动，防破坏既有消费者）。
 * D-UI 卡（2026-09-22）起豆包两字段收窄为**必填**：旧过渡注释（「可选只为不炸渲染层
 * 既有手工兜底字面量」）已失效——设置页草稿基线已补齐，且凡经后端 `toSettingsView`
 * 出来的视图两字段恒在（callRecordingService.toSettingsView 无条件携带）。
 */
export interface CallAudioSettingsView extends Omit<CallAudioSettings, 'asrApiKey' | 'asrApiKeyDoubao'> {
  asrApiKeyMasked: string;
  asrKeyConfigured: boolean;
  /** 豆包（openspeech UUID）key 的后 4 位掩码（KV：callAudio.asrApiKeyDoubao；明文永不回显） */
  asrApiKeyDoubaoMasked: string;
  /** 豆包那把 key 是否已配置（与 MiMo 的 asrKeyConfigured 各自独立，二选一无回退链） */
  asrDoubaoKeyConfigured: boolean;
  /**
   * P0-2：`asrLanguage` 的**派生**状态（不落库）——
   * `default`＝KV 缺失/空；`valid`＝精确 auto/zh/en；`invalid`＝其它脏串（有效值按 auto）。
   * 由 `toSettingsView` 从原始 KV 值计算，设置页据此显示「无效值请重新选择」。
   */
  asrLanguageStatus?: AsrLanguageStatus;
  /**
   * P0-2：KV 里的原始 asrLanguage 串（仅在 invalid 时携带，供 UI 原样展示；
   * 合法/缺失不携带）。派生字段，绝不写回 settings 表。
   */
  asrLanguageRaw?: string;
}
