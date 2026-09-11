interface ElectronAPI {
  getDevices: () => Promise<Record<string, string>>;
  connectDevice: (target: string) => Promise<{ success: boolean; output: string }>;
  pairDevice: (ip: string, port: number, code: string) => Promise<{ success: boolean; output: string }>;
  disconnectDevice: (target: string) => Promise<{ success: boolean; output: string }>;
  getDevicePhoneNumber: (serial: string) => Promise<string>;
  startMonitoring: (serial: string) => Promise<{ success: boolean }>;
  stopMonitoring: (serial: string) => Promise<{ success: boolean }>;
  getMonitoredDevices: () => Promise<string[]>;
  isMonitoring: (serial: string) => Promise<boolean>;
  getCalls: (limit?: number, offset?: number) => Promise<any[]>;
  getCallsCount: () => Promise<number>;
  getSms: (limit?: number, offset?: number) => Promise<any[]>;
  getSmsCount: () => Promise<number>;
  getMms: (limit?: number, offset?: number) => Promise<any[]>;
  getMmsCount: () => Promise<number>;
  getMmsAttachments: (mmsId: number) => Promise<any[]>;
  getSettings: () => Promise<Record<string, string>>;
  getRules: () => Promise<any[]>;
  saveSettings: (settings: Record<string, string>) => Promise<void>;
  addRule: (rule: any) => Promise<{ success: boolean; id: number }>;
  updateRule: (id: number, rule: any) => Promise<{ success: boolean }>;
  deleteRule: (id: number) => Promise<{ success: boolean }>;
  setDeviceName: (serial: string, displayName: string) => Promise<{ success: boolean }>;
  getDeviceName: (serial: string) => Promise<string | null>;
  getAllDeviceNames: () => Promise<Record<string, string>>;
  onCallStateChanged: (callback: (data: { state: number; serial: string }) => void) => void;
  onSmsArrived: (callback: (data: { serial: string }) => void) => void;
  onMmsArrived: (callback: (data: { serial: string; data: any }) => void) => void;
  onDeviceError: (callback: (data: { serial: string; error: string }) => void) => void;
  onNewCall: (callback: (data: any) => void) => void;
  onNewSms: (callback: (data: any) => void) => void;
  onDeviceChange: (callback: (devices: Record<string, string>) => void) => void;
  onCourtDocsArrived: (callback: (data: { serial: string; smsId: number; count: number }) => void) => () => void;
  onWindowShown: (callback: () => void) => void;
  startSync: (serial: string) => Promise<{ success: boolean; message?: string }>;
  cancelSync: (serial: string) => Promise<{ success: boolean }>;
  onSyncProgress: (callback: (data: { serial: string; phase: string; current: number; total: number; pdfCount?: number }) => void) => void;
  onSyncCompleted: (callback: (data: { serial: string; calls: { inserted: number; skipped: number }; sms: { inserted: number; skipped: number; pdfCount: number }; mms: { inserted: number; skipped: number }; cancelled?: boolean }) => void) => void;
  onSyncError: (callback: (data: { serial: string; error: string }) => void) => void;
  getCourtDocuments: (limit?: number) => Promise<any[]>;
  getCourtDocumentsBySms: (smsId: number) => Promise<any[]>;
  getCourtDocCountsBySms: (smsIds: number[]) => Promise<Record<number, number>>;
  // 打开目录选择对话框并返回所选路径（取消为 null）
  openCourtDownloadDir: () => Promise<string | null>;
  testCourtDownload: (url: string) => Promise<{ success: boolean; count?: number; files?: Array<{name: string; size: number}>; hasSubpoena?: boolean; message?: string }>;
  batchDownloadCourtPdfs: (text: string) => Promise<{ success: boolean; urlCount?: number; pdfCount?: number; caseNumber?: string | null; files?: Array<{name: string; size: number; path: string}>; hasSubpoena?: boolean; errors?: Array<{url: string; error: string}>; message?: string }>;
  repairMissingCourtDocuments: () => Promise<{
    success: boolean;
    error?: string;
    count?: number;
    downloaded?: number;
    failed?: number;
    results?: Array<{
      id: number;
      document_name: string;
      status: 'ok' | 'no-files' | 'skip' | 'error';
      reason?: string;
      error?: string;
      case_number?: string | null;
      files?: Array<{ name: string; filePath: string; fileSize: number }>;
    }>;
    verifyResult?: { repaired: number; missing: number; downloadDir: string } | null;
  }>;
  onRepairProgress: (cb: (payload: { phase: string; total?: number; index?: number; id?: number; document_name?: string; downloaded?: number; failed?: number }) => void) => () => void;

  // Court hearings (开庭日历)
  addCourtHearing: (data: CourtHearingInput) => Promise<number>;
  updateCourtHearing: (id: number, data: CourtHearingInput) => Promise<{ success: boolean }>;
  deleteCourtHearing: (id: number) => Promise<{ success: boolean }>;
  getCourtHearings: (limit?: number, offset?: number) => Promise<CourtHearing[]>;
  getCourtHearingsCount: () => Promise<number>;
  getCourtHearingsByMonth: (year: number, month: number) => Promise<CourtHearing[]>;
  getUpcomingHearings: (limit?: number) => Promise<CourtHearing[]>;
  openPdfPicker: () => Promise<string | null>;
  extractHearingFromPdf: (pdfPath: string) => Promise<{ success: boolean; data?: CourtHearingInput; error?: string }>;
  onSubpoenaDownloaded: (callback: (data: SubpoenaDownloadedData) => void) => void;

  // Manual legal document upload (法律文书模块)
  pickLegalDocFiles: () => Promise<string[] | null>;
  uploadLegalDocuments: (items: Array<{ sourcePath: string; caseNumber?: string | null; displayName?: string }>) => Promise<LegalDocUploadResult>;
  deleteLegalDocument: (id: number, removeFile?: boolean) => Promise<{ id: number; file_path: string | null; removed_file: boolean } | null>;
  updateLegalDocument: (id: number, fields: { document_name?: string; case_number?: string | null; status?: string }) => Promise<{ success: boolean }>;
  refreshLegalDocumentCaseNumber: (id: number) => Promise<{ id: number; case_number: string | null; changed: boolean } | null>;
  getLegalDocumentGroups: (limit?: number) => Promise<Array<{ case_number: string; count: number; last_download: string }>>;
  getLegalDocumentsByCaseNumber: (caseNumber: string, limit?: number) => Promise<any[]>;
  searchLegalDocuments: (keyword: string, limit?: number) => Promise<any[]>;
  getLegalDocumentDownloadDir: () => Promise<string>;
  getLegalDocumentsCount: () => Promise<number>;
  onLegalDocsUploaded: (callback: (data: { uploaded: LegalDocRecord[]; subpoenas: LegalDocRecord[] }) => void) => () => void;
}

interface LegalDocRecord {
  id: number;
  file_path: string;
  document_name: string;
  case_number: string | null;
  is_subpoena: boolean;
  file_size: number;
}

interface LegalDocUploadResult {
  success: boolean;
  uploaded: LegalDocRecord[];
  failed: Array<{ sourcePath: string; error: string }>;
  subpoenas: LegalDocRecord[];
}

interface CourtHearingInput {
  court_name: string;
  case_number: string;
  hearing_time: string;
  hearing_location?: string;
  notes?: string;
  source_type?: string;
  source_sms_id?: number | null;
  source_pdf_path?: string;
}

interface CourtHearing {
  id: number;
  court_name: string;
  case_number: string;
  hearing_time: string;
  hearing_location: string;
  notes: string;
  source_type: string;
  source_sms_id: number | null;
  source_pdf_path: string;
  created_at: string;
  updated_at: string;
}

interface SubpoenaDownloadedData {
  files: Array<{ name: string; filePath: string }>;
}

// ===== 2026-09 文书卷宗能力（与 src/db/types.ts 、src/archive/archiveTypes.ts 保持一致）=====
interface CaseRow {
  id: number;
  case_number: string;
  court_name: string | null;
  case_type: 'civil' | 'criminal' | 'administrative' | 'enforcement' | 'bankruptcy' | 'unknown';
  stage: 'first_trial' | 'second_trial' | 'retrial' | 'enforcement' | 'preservation' | 'other' | 'unknown';
  title: string | null;
  parties_json: string;
  status: 'active' | 'closed';
  folder_path: string | null;
  next_hearing_at: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
}

interface CaseParty {
  name: string;
  role?: 'plaintiff' | 'defendant' | 'third_party' | 'unknown' | string;
}

interface TimelineEvent {
  kind: 'sms' | 'document' | 'hearing';
  at: string;
  title: string;
  meta?: Record<string, unknown>;
  refId: number;
}

interface ArchiveRuleRow {
  id: number;
  scope: string;
  keyword: string;
  item_code: string;
  hit_count: number;
  source: 'builtin' | 'learned' | 'manual';
  created_at: string;
  updated_at: string;
}

interface CourtDocumentRow {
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
  doc_type: string | null;
  doc_title: string | null;
  archive_item: string | null;
  content_hash: string | null;
  sort_order: number;
  classifier_src: 'builtin' | 'learned' | 'manual' | 'ai' | null;
  case_id: number | null;

}

interface CourtDocGroup {
  itemCode: string;
  itemName: string;
  docs: CourtDocumentRow[];
}

interface ArchiveBuildResult {
  ok: boolean;
  outDir?: string;
  files?: { path: string; kind: 'cover' | 'register' | 'catalog' | 'merged_pdf' }[];
  missingRequired?: string[];
  warnings?: string[];
  pages?: number;
  error?: string;
}

interface ArchiveChecklistItem {
  code: string;
  name: string;
  required: boolean;
  generated?: boolean;
}

interface ElectronAPI {
  // 案件数据变化事件；返回反订阅函数
  onCasesChanged: (callback: (data?: unknown) => void) => () => void;

  // 本地文件/目录打开（仅本机 shell，不联网）
  openFilePath: (filePath: string) => Promise<{ success: boolean; error?: string }>;
  openFilePathInFolder: (filePath: string) => Promise<{ success: boolean; error?: string }>;
  openFolderPath: (dirPath: string) => Promise<{ success: boolean; error?: string }>;

  // 案件
  caseList: (opts?: { status?: string; limit?: number; offset?: number; keyword?: string }) => Promise<{ rows: CaseRow[]; total: number }>;
  caseGetByNumber: (caseNumber: string) => Promise<CaseRow | null>;
  /** 取已有案件，不存在则按案号建（失败时返回 { error }） */
  caseEnsureByNumber: (caseNumber: string) => Promise<CaseRow | { error: string }>;
  caseUpdate: (id: number, patch: Partial<CaseRow>) => Promise<{ success: boolean }>;
  caseClose: (id: number) => Promise<{ success: boolean }>;
  caseReopen: (id: number) => Promise<{ success: boolean }>;
  caseTimeline: (caseNumber: string) => Promise<TimelineEvent[]>;
  caseMigrateNow: () => Promise<{
    casesCreated: number;
    docsLinked: number;
    normalized: number;
    mergedCases: number;
  }>;
  // 文书分类与学习规则
  docClassifyAll: () => Promise<{ hashed: number; classified: number }>;
  docReclassify: (docId: number, itemCode: string) => Promise<{ success: boolean }>;
  docGroupsByCase: (caseNumber: string) => Promise<CourtDocGroup[]>;
  docRulesList: () => Promise<ArchiveRuleRow[]>;
  docRulesDelete: (id: number) => Promise<{ success: boolean }>;
  // 一键卷宗
  archiveBuild: (opts: { caseNumber: string; template?: 'practical'; outRoot?: string }) => Promise<ArchiveBuildResult>;
  archiveChecklist: (template?: 'practical') => Promise<ArchiveChecklistItem[]>;
  onArchiveProgress: (callback: (data: { caseNumber: string; phase: 'group' | 'merge' | 'docx' | 'done'; done: number; total: number }) => void) => () => void;

  // ===== 通话录音（2026-09-11；字段与 src/db/types.ts、src/callAudio/* 对齐）=====
  callAudioGetState: () => Promise<{ ok: boolean; error?: string } & Partial<CallAudioState>>;
  callAudioList: (opts?: CallAudioListOpts) => Promise<{ ok: boolean; error?: string; rows: CallRecordingRow[] }>;
  callAudioGet: (id: number) => Promise<{ ok: boolean; error?: string; row: CallRecordingRow | null; playable: boolean; path: string | null }>;
  callAudioConfirm: (id: number, input: { keep: boolean; caseId?: number | null; asrText?: string | null; note?: string | null }) => Promise<{ ok: boolean; error: string | null }>;
  callAudioAssignCase: (id: number, caseId: number | null) => Promise<{ ok: boolean; error: string | null }>;
  callAudioTranscribe: (id: number, opts?: { now?: boolean }) => Promise<{ ok: boolean; error?: string }>;
  callAudioDelete: (id: number) => Promise<{ ok: boolean; error?: string; rawPath?: string | null; masterPath?: string | null }>;
  callAudioStats: () => Promise<{ ok: boolean; error?: string; stats?: CallRecordingStats; storage?: CallStorageStats }>;
  callAudioGetSettings: () => Promise<{ ok: boolean; view: CallAudioSettingsView }>;
  callAudioUpdateSettings: (patch: Partial<CallAudioSettingsView> & { asrApiKey?: string }) => Promise<{ ok: boolean; error: string | null; view: CallAudioSettingsView }>;
  callAudioOpen: (id: number, mode: 'file' | 'folder') => Promise<{ ok: boolean; error: string | null }>;
  callAudioTestCapture: (args: { serial: string; seconds?: number; source?: string }) => Promise<{ ok: boolean; error?: string; result?: CallAudioTestResult }>;
  onCallRecordingEvent: (callback: (ev: CallRecordingEvent) => void) => () => void;
}


// ===== 通话录音（2026-09-11）=====

/** 一行 = 一通电话的一次采集；多手机以 device_serial 为第一维度 */
interface CallRecordingRow {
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
  /** 话单时长（运营商计费口径） */
  bill_duration_sec: number | null;
  /** 实际采到的包时长；静音期不出包，故必然 ≤ bill_duration */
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
  status: 'capturing' | 'captured' | 'finalized' | 'ready' | 'aborted' | 'failed' | 'discarded';
  truncated: number;
  integrity_json: string | null;
  asr_status: 'none' | 'skipped' | 'queued' | 'running' | 'done' | 'failed';
  asr_text: string | null;
  asr_error: string | null;
  asr_provider: string | null;
  asr_model: string | null;
  asr_language: string | null;
  asr_chunks: number | null;
  asr_seconds: number | null;
  asr_tokens: number | null;
  asr_attempts: number | null;
  asr_next_retry_ms: number | null;
  asr_requested_at: number | null;
  asr_completed_at: number | null;
  /** null = 待人工确认 */
  keep_decision: 0 | 1 | null;
  case_id: number | null;
  note: string | null;
  created_at: string;
  updated_at: string;
}

interface CallAudioListOpts {
  deviceSerial?: string;
  caseId?: number | null;
  /** undefined 不限；null 只要待确认 */
  keepDecision?: 0 | 1 | null;
  asrStatus?: string;
  status?: string;
  q?: string;
  fromMs?: number;
  toMs?: number;
  pendingOnly?: boolean;
  limit?: number;
  offset?: number;
  order?: 'asc' | 'desc';
}

interface CallRecordingStats {
  total: number;
  pending: number;
  kept: number;
  discarded: number;
  asrQueued: number;
  asrRunning: number;
  asrDone: number;
  asrFailed: number;
  today: number;
  byDevice: Array<{ device_serial: string; device_name: string | null; n: number }>;
}

interface CallStorageStats {
  bytes: number;
  files: number;
  rawBytes: number;
  masterBytes: number;
  byDevice: Array<{ device_serial: string; bytes: number }>;
}

/** 对外回显视图：明文 key 不穿 IPC，只有 masked 与「是否已配」 */
interface CallAudioSettingsView {
  enabled: boolean;
  source: string;
  dir: string;
  rawKeepDays: number;
  scrcpyPath: string;
  asrEnabled: boolean;
  asrBase: string;
  asrModel: string;
  asrLanguage: 'auto' | 'zh' | 'en';
  asrMaxSec: number;
  asrConsentAt: string;
  warnOnConflict: boolean;
  pauseMirrorHint: boolean;
  asrApiKeyMasked: string;
  asrKeyConfigured: boolean;
}

interface CallAudioActiveInfo {
  serial: string;
  recordingId: number;
  startedAt: number;
  preArmed: boolean;
  source: string;
  outPath: string;
  /** 检测到其它 scrcpy 会话，并发捕获可能致静音 */
  conflictSuspect: boolean;
}

interface CallAudioState {
  enabled: boolean;
  unavailable: string | null;
  devices: string[];
  active: CallAudioActiveInfo[];
  asrProcessingId: number | null;
  gating: { allowed: boolean; reason: string };
  settings: CallAudioSettingsView;
  root: string;
}

interface CallAudioTestResult {
  ok: boolean;
  bytes: number;
  durationSec: number;
  peak: number;
  meanAbs: number;
  silent: boolean;
  error: string | null;
  source: string;
}

type CallRecordingEvent =
  | { type: 'boot'; enabled: boolean; unavailable: string | null; requeuedAsr: number; repairedOnBoot: number; purgedRawFiles: number }
  | { type: 'error'; error: string }
  | { type: 'capturing'; id: number; serial: string; startedAt: number; source: string; conflictSuspect: boolean }
  | { type: 'finalized'; id: number; serial: string; masterPath: string | null; capturedSec: number; truncated: boolean }
  | { type: 'capture-failed'; id: number | null; serial: string; error: string }
  | { type: 'unavailable'; serial: string; error: string }
  | {
      type: 'asr-progress';
      id: number;
      phase: 'start' | 'gating-skipped' | 'chunk-start' | 'chunk-done' | 'done' | 'failed' | 'retry-scheduled';
      chunkIndex?: number;
      chunkCount?: number;
      error?: string;
    };

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}

export {};
