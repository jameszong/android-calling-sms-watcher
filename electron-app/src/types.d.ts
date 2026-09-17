// 单一事实源：通话录音的行/统计/设置/列表参数类型一律派生自 src/db/types.ts。
// 2026-09 评审发现手抄副本已漂移（bridge 侧曾声明运行时不存在的 storage.bytes/files、
// asr_attempts 可空性不一致）。要改这些形状请改 src/db/types.ts，不要在这里加第二份。
import type {
  PhysicalDeviceView as DiPhysicalDeviceView,
  PendingTransportView as DiPendingTransportView,
  TickResult as DiTickResult,
  RegistryEvent as DiRegistryEvent,
} from './deviceIdentity/transportRegistry';
import type { RoutePreference as DiRoutePreference } from './deviceIdentity/deviceRepository';
import type {
  AdbDiagnostic as DiAdbDiagnostic,
  AdbRescanOutcome as DiAdbRescanOutcome,
} from './deviceIdentity/registryHost';
import type {
  CallRecordingRow as DbCallRecordingRow,
  CallRecordingStats as DbCallRecordingStats,
  StorageStats as DbStorageStats,
  CallRecordingListOptions as DbCallRecordingListOptions,
  CallAudioSettingsView as DbCallAudioSettingsView,
} from './db/types';

interface ElectronAPI {
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getDevices: () => Promise<Record<string, string>>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  connectDevice: (target: string) => Promise<{ success: boolean; output: string }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  pairDevice: (ip: string, port: number, code: string) => Promise<{ success: boolean; output: string }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  disconnectDevice: (target: string) => Promise<{ success: boolean; output: string }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getDevicePhoneNumber: (serial: string) => Promise<string>;
  /**
   * T4：可传 canonical id（主进程适配为 active transport）或旧裸 serial；离线拒绝时 success:false
   * @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除
   */
  startMonitoring: (serial: string) => Promise<{ success: boolean; error?: string }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  stopMonitoring: (serial: string) => Promise<{ success: boolean }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getMonitoredDevices: () => Promise<string[]>;
  /**
   * T5b2：物理设备监控态（available=false = 无通道保活中）
   * @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除
   */
  getMonitoredPhysicalDevices: () => Promise<Array<{ canonicalId: string; available: boolean }>>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getCalls: (limit?: number, offset?: number) => Promise<any[]>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getCallsCount: () => Promise<number>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getSms: (limit?: number, offset?: number) => Promise<any[]>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getSmsCount: () => Promise<number>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getMms: (limit?: number, offset?: number) => Promise<any[]>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getMmsCount: () => Promise<number>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getMmsAttachments: (mmsId: number) => Promise<any[]>;
  /**
   * ⚠ 旧通道（返回全表原始 KV 含密钥）：T12 统一标 @deprecated，新代码用 settingsGet
   * @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除
   */
  getSettings: () => Promise<Record<string, string>>;
  /**
   * T10 新通道（domain:action + envelope）：masked 设置快照。
   * 非白名单键一律掩码（`••••`+后4位，格式同 callAudio 链路 maskKey）；
   * 仅 SETTINGS_PLAIN_WHITELIST（设置表单需回显原值的 11 键，定义与逐键来源见
   * src/settingsService.ts）保留原值。失败时 ok=false + error，settings 为 {}。
   */
  settingsGet: () => Promise<{ ok: boolean; settings: Record<string, string>; error?: string }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getRules: () => Promise<any[]>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  saveSettings: (settings: Record<string, string>) => Promise<void>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  addRule: (rule: any) => Promise<{ success: boolean; id: number }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  updateRule: (id: number, rule: any) => Promise<{ success: boolean }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  deleteRule: (id: number) => Promise<{ success: boolean }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  setDeviceName: (serial: string, displayName: string) => Promise<{ success: boolean }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getAllDeviceNames: () => Promise<Record<string, string>>;
  /** T15a：返回反订阅函数 */
  onCallStateChanged: (callback: (data: { state: number; serial: string }) => void) => () => void;
  /** T15a：返回反订阅函数 */
  onSmsArrived: (callback: (data: { serial: string }) => void) => () => void;
  /** T15a：返回反订阅函数 */
  onMmsArrived: (callback: (data: { serial: string; data: any }) => void) => () => void;
  /** T15a：返回反订阅函数 */
  onDeviceError: (callback: (data: { serial: string; error: string }) => void) => () => void;
  onCourtDocsArrived: (callback: (data: { serial: string; smsId: number; count: number }) => void) => () => void;
  /** T15a：返回反订阅函数 */
  onWindowShown: (callback: () => void) => () => void;
  /**
   * 启动（并等待）一轮历史同步。target = canonicalId（物理设备，新 UI）|
   * legacy 裸 serial（旧裸表）；主进程 resolveSyncMonitor 双支持。T5c-1 起
   * promise 在同步**完成后**才 resolve，返回 `{ success, summary }`；实时
   * 进度/终态仍走 onSyncProgress / onSyncCompleted / onSyncError 事件，且这
   * 些事件在 promise resolve **之前**就已发出（syncManager 在 syncAll 返回前
   * emit）。消费端（stores/devices.ts syncHistory）因此不得用 promise 结果
   * 覆写 syncProgress 里事件已写入的 completed/error 终态，只能对无记录/
   * 进行中的 target 条件初始化；事件缺失时（多窗口迟注册）用 res.summary
   * 直接落终态（T1，交接文档:184 边角）。
   * @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除
   */
  startSync: (target: string) => Promise<{
    success: boolean;
    /**
     * 失败原因（可直接展示）。T5-sync-relax：目标无监控实例时不再一律拒绝——
     * 设备在线 ⇒ 自动代开监控并等通道（~10s 预算，超时给具体原因，代开的监控
     * 保持运行）；完全离线（无 transport）维持原「设备未处于监控状态」拒绝。
     */
    message?: string;
    /** T5c-1：canonical 目标早退（无可用通道 / 同步已在进行）时的原因 */
    error?: string;
    /**
     * T5c-1：IPC 现在等本轮同步完成再返。只含**实际跑过**的阶段（按缺失水位裁剪），
     * 每阶段 `{ inserted, skipped, queryFailed }`（sms 另有 pdfCount）；
     * queryFailed=true ⇒ 该类本轮没采成，不写水位，下次恢复/重启只补该类。
     * 形状与 deviceIdentity/syncProgress.ts 的 SyncCompletedSummary 对齐。
     */
    summary?: {
      calls?: { inserted?: number; skipped?: number; queryFailed?: boolean };
      sms?: { inserted?: number; skipped?: number; pdfCount?: number; queryFailed?: boolean };
      mms?: { inserted?: number; skipped?: number; queryFailed?: boolean };
      cancelled?: boolean;
      error?: string;
    };
  }>;
  /**
   * target = canonicalId（物理设备）或 legacy 裸 serial（与 startSync 同口径）
   * @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除
   */
  cancelSync: (target: string) => Promise<{ success: boolean }>;
  /**
   * T1：同步事件载荷。serial = 事件发出瞬间的 active 裸 serial；canonicalId =
   * 物理设备键（legacy 实例为 null）。渲染层进度键统一为 canonicalId || serial
   *（deviceIdentity/syncProgress.ts 单一出处）。
   */
  /** T15a：返回反订阅函数 */
  onSyncProgress: (callback: (data: { serial: string; canonicalId?: string | null; phase: string; current: number; total: number; pdfCount?: number }) => void) => () => void;
  /** T15a：返回反订阅函数 */
  onSyncCompleted: (callback: (data: { serial: string; canonicalId?: string | null; calls: { inserted: number; skipped: number }; sms: { inserted: number; skipped: number; pdfCount: number }; mms: { inserted: number; skipped: number }; cancelled?: boolean }) => void) => () => void;
  /** T15a：返回反订阅函数 */
  onSyncError: (callback: (data: { serial: string; canonicalId?: string | null; error: string }) => void) => () => void;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getCourtDocuments: (limit?: number) => Promise<any[]>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getCourtDocumentsBySms: (smsId: number) => Promise<any[]>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getCourtDocCountsBySms: (smsIds: number[]) => Promise<Record<number, number>>;
  // 打开目录选择对话框并返回所选路径（取消为 null）
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  openCourtDownloadDir: () => Promise<string | null>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  testCourtDownload: (url: string) => Promise<{ success: boolean; count?: number; files?: Array<{name: string; size: number}>; hasSubpoena?: boolean; message?: string }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  batchDownloadCourtPdfs: (text: string) => Promise<{ success: boolean; urlCount?: number; pdfCount?: number; caseNumber?: string | null; files?: Array<{name: string; size: number; path: string}>; hasSubpoena?: boolean; errors?: Array<{url: string; error: string}>; message?: string }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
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
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  addCourtHearing: (data: CourtHearingInput) => Promise<number>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  updateCourtHearing: (id: number, data: CourtHearingInput) => Promise<{ success: boolean }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  deleteCourtHearing: (id: number) => Promise<{ success: boolean }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getCourtHearings: (limit?: number, offset?: number) => Promise<CourtHearing[]>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getCourtHearingsCount: () => Promise<number>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getCourtHearingsByMonth: (year: number, month: number) => Promise<CourtHearing[]>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  getUpcomingHearings: (limit?: number) => Promise<CourtHearing[]>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  openPdfPicker: () => Promise<string | null>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  extractHearingFromPdf: (pdfPath: string) => Promise<{ success: boolean; data?: CourtHearingInput; error?: string }>;
  /** T15a：返回反订阅函数 */
  onSubpoenaDownloaded: (callback: (data: SubpoenaDownloadedData) => void) => () => void;

  // Manual legal document upload (法律文书模块)
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  pickLegalDocFiles: () => Promise<string[] | null>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  uploadLegalDocuments: (items: Array<{ sourcePath: string; caseNumber?: string | null; displayName?: string }>) => Promise<LegalDocUploadResult>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  deleteLegalDocument: (id: number, removeFile?: boolean) => Promise<{ id: number; file_path: string | null; removed_file: boolean } | null>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  updateLegalDocument: (id: number, fields: { document_name?: string; case_number?: string | null; status?: string }) => Promise<{ success: boolean }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  refreshLegalDocumentCaseNumber: (id: number) => Promise<{ id: number; case_number: string | null; changed: boolean } | null>;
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
  // T18/M1 重建新列 + M2 close_method（旧形状库行不含 ⇒ 可选；与 src/db/types.ts 同步）
  our_role?: string | null;
  cause?: string | null;
  subject_amount?: number | null;
  current_stage?: string | null;
  close_method?: string | null;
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

// ===== M2 案件工作区（五切片①a 后端契约；与 src/db/caseDomain.ts 导出形状一致）=====
interface CaseDomainError {
  error: string;
}
interface CaseNumberBrief {
  id: number;
  case_number: string;
  type_code: string | null;
  stage: string | null;
  is_primary: 0 | 1;
}
interface PartySummary {
  plaintiff: number;
  defendant: number;
  third_party: number;
  agents: number;
  label: string;
}
interface CaseListRowV2 {
  id: number;
  title: string | null;
  status: string;
  close_method: string | null;
  our_role: string | null;
  cause: string | null;
  subject_amount: number | null;
  current_stage: string | null;
  case_type: string;
  case_numbers: CaseNumberBrief[];
  party_summary: PartySummary;
  current_court_name: string | null;
  next_hearing_at: string | null;
  checklist: { total: number; done: number } | null;
  latest_events: { at: string; kind: 'document' | 'hearing' | 'sms'; text: string }[];
  folder_path: string | null;
}
interface CasePartyBrief {
  id: number;
  name: string;
  kind: string | null;
  verified: boolean;
  legal_representative: string | null;
  org_name: string | null;
}
interface PartyMembershipRow {
  membership_id: number;
  side: string;
  third_party_kind: string | null;
  side_index: number | null;
  joined_via: string | null;
  exit_status: string | null;
  sealed: number;
  party: CasePartyBrief;
  agents: { party_id: number; name: string; scope: string | null; phone: string | null }[];
  contacts: {
    contact_id: number;
    number: string;
    label: string | null;
    valid_from: string | null;
    valid_to: string | null;
    source: string | null;
  }[];
}
interface CaseWorkspaceDetail {
  case: {
    id: number;
    title: string | null;
    status: string;
    close_method: string | null;
    our_role: string | null;
    cause: string | null;
    subject_amount: number | null;
    current_stage: string | null;
    folder_path: string | null;
    created_at: string;
  };
  case_numbers: {
    id: number;
    case_number: string;
    year: number | null;
    court_code: string | null;
    type_code: string | null;
    seq_no: string | null;
    stage: string | null;
    is_primary: number;
    court_id: number | null;
    court_name: string | null;
    opened_at: string | null;
    closed_at: string | null;
  }[];
  parties: {
    plaintiff: PartyMembershipRow[];
    defendant: PartyMembershipRow[];
    third_party: PartyMembershipRow[];
  };
  case_courts: {
    case_court_id: number;
    court_id: number;
    court_name: string | null;
    court_level: string | null;
    proceeding: string | null;
    is_current: number;
    valid_from: string | null;
    valid_to: string | null;
  }[];
}
interface TimelineEventV2 {
  at: string;
  epoch_ms: number | null;
  kind: 'document' | 'hearing' | 'sms';
  case_number_id: number | null;
  case_number_label: string;
  court_name: string | null;
  text: string;
  ref_kind: string;
  ref_id: number;
}
interface CaseCommsResult {
  calls: Record<string, unknown>[];
  sms: Record<string, unknown>[];
  mms: Record<string, unknown>[];
  recordings: Record<string, unknown>[];
}
interface CourtRow {
  id: number;
  name: string;
  level: string | null;
  standard_code: string | null;
  region: string | null;
  phone: string | null;
  address: string | null;
  note: string | null;
  created_source: string;
  aliases: string[];
}
interface PartyLibraryRow {
  id: number;
  kind: string | null;
  name: string;
  id_kind: string | null;
  id_number: string | null;
  verified: boolean;
  gender: string | null;
  address: string | null;
  note: string | null;
  legal_representative: string | null;
  org_name: string | null;
  case_count: number;
  merged_into: number | null;
  numbers: {
    contact_id: number;
    number: string;
    label: string | null;
    valid_from: string | null;
    valid_to: string | null;
    source: string | null;
  }[];
}

interface ElectronAPI {
  // 案件数据变化事件；返回反订阅函数
  onCasesChanged: (callback: (data?: unknown) => void) => () => void;

  // 本地文件/目录打开（仅本机 shell，不联网）
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  openFilePath: (filePath: string) => Promise<{ success: boolean; error?: string }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  openFilePathInFolder: (filePath: string) => Promise<{ success: boolean; error?: string }>;
  /** @deprecated 旧通道（T12 守卫标注）：新代码请用 domain:action 通道；本通道由后续卡片逐个换薄转发或摘除 */
  openFolderPath: (dirPath: string) => Promise<{ success: boolean; error?: string }>;

  // 案件
  caseList: (opts?: { status?: string; limit?: number; offset?: number; keyword?: string }) => Promise<{ rows: CaseRow[]; total: number }>;
  caseGetByNumber: (caseNumber: string) => Promise<CaseRow | null>;
  /** 取已有案件，不存在则按案号建（失败时返回 { error }） */
  caseEnsureByNumber: (caseNumber: string) => Promise<CaseRow | { error: string }>;
  caseUpdate: (id: number, patch: Partial<CaseRow>) => Promise<{ success: boolean }>;
  /** M2 扩展：可选结案方式（判决/调解/撤诉/终本/执结），省略=不写 close_method */
  caseClose: (id: number, method?: string | null) => Promise<{ success: boolean }>;
  caseReopen: (id: number) => Promise<{ success: boolean }>;
  caseTimeline: (caseNumber: string) => Promise<TimelineEvent[]>;
  caseMigrateNow: () => Promise<{
    casesCreated: number;
    docsLinked: number;
    normalized: number;
    mergedCases: number;
  }>;

  // ---- M2 案件工作区（五切片①a；实现在 src/db/caseDomain.ts）----
  caseListV2: (opts?: { keyword?: string; status?: 'active' | 'closed' | ''; stage?: string; courtId?: number; limit?: number; offset?: number }) => Promise<{ rows: CaseListRowV2[]; total: number } | CaseDomainError>;
  caseWorkspace: (input: { caseId: number }) => Promise<CaseWorkspaceDetail | CaseDomainError>;
  caseCreate: (input: { title: string; cause?: string | null; ourRole?: string | null; subjectAmount?: number | null }) => Promise<{ caseId: number } | CaseDomainError>;
  caseNumberAdd: (input: { caseId: number; rawNumber: string }) => Promise<{ numberId: number; canonical: string; courtId: number | null; courtPending: boolean } | { conflictCaseId: number; canonical: string } | CaseDomainError>;
  caseNumberSetPrimary: (input: { caseId: number; numberId: number }) => Promise<{ ok: true } | CaseDomainError>;
  caseNumberReassign: (input: { numberId: number; toCaseId: number }) => Promise<{ ok: true } | CaseDomainError>;
  casePartyAdd: (input: { caseId: number; side: 'plaintiff' | 'defendant' | 'third_party'; partyId?: number; newParty?: { name: string; kind?: string | null; idKind?: string | null; idNumber?: string | null }; thirdPartyKind?: string | null; agentPartyIds?: number[] }) => Promise<{ membershipId: number; partyId: number; existed?: boolean } | { conflictPartyId: number; error: string } | CaseDomainError>;
  casePartyExit: (input: { membershipId: number; exitStatus: 'withdrawn' | 'dismissed' }) => Promise<{ ok: true } | CaseDomainError>;
  casePartyAgents: (input: { membershipId: number; agentPartyIds: number[]; scope: 'general' | 'special' }) => Promise<{ ok: true } | CaseDomainError>;
  caseCourtSet: (input: { caseId: number; courtId: number; proceeding?: string | null }) => Promise<{ ok: true } | CaseDomainError>;
  partySave: (input: { id?: number; name: string; kind?: string | null; idKind?: string | null; idNumber?: string | null; gender?: string | null; address?: string | null; note?: string | null; legalRepresentative?: string | null; orgName?: string | null }) => Promise<{ partyId: number } | { conflictPartyId: number } | CaseDomainError>;
  partyList: (opts?: { keyword?: string; limit?: number }) => Promise<{ rows: PartyLibraryRow[]; total: number }>;
  partyVerify: (input: { partyId: number; idKind: string; idNumber: string }) => Promise<{ ok: true } | { ok: false; conflictPartyId: number } | CaseDomainError>;
  partyMerge: (input: { fromId: number; toId: number }) => Promise<{ ok: true } | CaseDomainError>;
  partyContactAdd: (input: { partyId: number; rawNumber: string; label?: string | null }) => Promise<{ contactId: number; existed?: boolean } | CaseDomainError>;
  partyContactRevoke: (input: { partyId: number; contactId: number }) => Promise<{ ok: true } | CaseDomainError>;
  courtList: (opts?: { keyword?: string }) => Promise<{ rows: CourtRow[]; total: number }>;
  courtSave: (input: { id?: number; name: string; level?: string | null; standardCode?: string | null; region?: string | null; phone?: string | null; address?: string | null; note?: string | null }) => Promise<{ courtId: number } | { conflictName: number } | { conflictCode: number } | CaseDomainError>;
  courtAliasAdd: (input: { courtId: number; alias: string }) => Promise<{ ok: true } | CaseDomainError>;
  caseTimelineV2: (input: { caseId: number; objectType?: 'document' | 'hearing' | 'sms'; caseNumberId?: number }) => Promise<TimelineEventV2[] | CaseDomainError>;
  caseComms: (input: { caseId: number; limit?: number }) => Promise<CaseCommsResult | CaseDomainError>;
  caseHearings: (input: { caseId: number }) => Promise<Record<string, unknown>[] | CaseDomainError>;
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
  callAudioList: (opts?: CallAudioListOpts) => Promise<{ ok: boolean; error?: string; rows: CallRecordingRow[]; total: number }>;
  callAudioGet: (id: number) => Promise<{ ok: boolean; error?: string; row: CallRecordingRow | null; playable: boolean; path: string | null }>;
  callAudioConfirm: (id: number, input: { keep: boolean; caseId?: number | null; asrText?: string | null; note?: string | null }) => Promise<{ ok: boolean; error: string | null }>;
  callAudioAssignCase: (id: number, caseId: number | null) => Promise<{ ok: boolean; error: string | null }>;
  callAudioTranscribe: (id: number, opts?: { now?: boolean }) => Promise<{ ok: boolean; error?: string }>;
  callAudioDelete: (id: number) => Promise<{ ok: boolean; error?: string; rawPath?: string | null; masterPath?: string | null }>;
  /** R1：重跑话单匹配（先清关联再按时间最近，保留已手动补过的号码） */
  callAudioRelink: (id: number) => Promise<{ ok: boolean; error?: string; linked?: boolean; number?: string | null }>;
  /** R4：手动补号（写回 number 并按真号改名，顺手再跑一次匹配） */
  callAudioSetNumber: (id: number, number: string) => Promise<{ ok: boolean; error?: string; linked?: boolean; number?: string | null }>;
  callAudioStats: () => Promise<{ ok: boolean; error?: string; stats?: CallRecordingStats; storage?: CallStorageStats }>;
  callAudioGetSettings: () => Promise<{ ok: boolean; view: CallAudioSettingsView }>;
  callAudioUpdateSettings: (patch: Partial<CallAudioSettingsView> & { asrApiKey?: string }) => Promise<{ ok: boolean; error: string | null; view: CallAudioSettingsView }>;
  callAudioOpen: (id: number, mode: 'file' | 'folder') => Promise<{ ok: boolean; error: string | null }>;
  callAudioTestCapture: (args: { serial: string; seconds?: number; source?: string }) => Promise<{ ok: boolean; error?: string; result?: CallAudioTestResult }>;
  /** 投影模式：开（或换）镜像窗口。单实例——同设备幂等，异设备先收旧窗口 */
  callAudioMirrorStart: (serial: string) => Promise<{ ok: boolean; error?: string | null; state?: CallAudioMirrorState; alreadyRunning?: boolean; movedFrom?: string | null }>;
  /** 投影模式：收掉本工具自己开的镜像窗口 */
  callAudioMirrorStop: () => Promise<{ ok: boolean; error?: string | null; state?: CallAudioMirrorState }>;
  onCallRecordingEvent: (callback: (ev: CallRecordingEvent) => void) => () => void;

  // ===== T4 设备身份归一（物理设备折叠视图；旧 getDevices 保留共存，D4）=====
  /** 物理设备 + pending transport 合成视图；读库失败回 ok:false，不抛 */
  deviceList: () => Promise<{
    ok: boolean;
    error?: string;
    devices: DiPhysicalDeviceView[];
    pending: DiPendingTransportView[];
  }>;
  deviceRefresh: () => Promise<{ ok: boolean; error?: string; tick: DiTickResult | null }>;
  deviceSetRoutePreference: (
    canonicalId: string,
    preference: DiRoutePreference,
  ) => Promise<{ ok: boolean; error?: string }>;
  /** T11-B1 别名唯一真源 devices.display_name；displayName=null 清空恢复型号兜底 */
  deviceSetDisplayName: (
    canonicalId: string,
    displayName: string | null,
  ) => Promise<{ ok: boolean; error?: string }>;
  /** registry 全事件（载荷自带 type 自分发）；返回反订阅函数 */
  onDeviceEvent: (callback: (event: DiRegistryEvent) => void) => () => void;
  /** T2-adb-rescan：ADB 服务诊断快照（diagnostic=null 表示一切正常） */
  deviceAdbStatus: () => Promise<{ ok: boolean; diagnostic: DiAdbDiagnostic | null }>;
  /** T2-adb-rescan：手动「重启 ADB 服务」（kill-server → start-server → 立即 tick） */
  deviceAdbRescan: () => Promise<DiAdbRescanOutcome>;
}


// ===== 通话录音（2026-09-11）=====






type CallRecordingRow = DbCallRecordingRow;
type CallRecordingStats = DbCallRecordingStats;
type CallStorageStats = DbStorageStats;
type CallAudioListOpts = DbCallRecordingListOptions;
type CallAudioSettingsView = DbCallAudioSettingsView;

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
  /** 投影模式（单实例镜像）状态；随 getState 一起返回，前端不另开轮询 */
  mirror: CallAudioMirrorState;
}

/** 与 src/callAudio/mirrorService.ts 的 MirrorState 对齐 */
interface CallAudioMirrorState {
  status: 'off' | 'starting' | 'running' | 'error';
  serial: string | null;
  deviceName: string | null;
  pid: number | null;
  startedAt: number | null;
  error: string | null;
  instances: number;
  watchdogSec: number;
  /** status=off 但不是用户主动收起时的原因（看门狗到点 / 窗口被关） */
  endedReason?: string | null;
}

interface CallAudioTestResult {
  ok: boolean;
  bytes: number;
  durationSec: number;
  /** 最响一声道峰值（主进程实测） */
  peak: number;
  /** 最响一声道 RMS */
  rms: number;
  /** 有声时长（秒） */
  voicedSec: number;
  silent: boolean;
  error: string | null;
  source: string;
  conflictSuspect?: boolean;
  channels: number;
  /** 管线口径（与记录列表同一套词：peer-only / self-only / stereo-self-peer / both-mixed / silent） */
  coverage: string;
  /** 声道形态实测判定 */
  verdict: string;
  /** 串音实测旗标；undefined = 没结论（无麦克风/样本不足），不等于 false */
  selfBleedSuspected?: boolean;
  clustersHz: number[];
  separation: number;
}

type CallRecordingEvent =
  | { type: 'boot'; enabled: boolean; unavailable: string | null; requeuedAsr: number; repairedOnBoot: number; purgedRawFiles: number }
  | { type: 'error'; error: string }
  | { type: 'capturing'; id: number; serial: string; startedAt: number; source: string; conflictSuspect: boolean }
  | { type: 'finalized'; id: number; serial: string; masterPath: string | null; capturedSec: number; truncated: boolean }
  | { type: 'capture-failed'; id: number | null; serial: string; error: string }
  | { type: 'unavailable'; serial: string; error: string }
  /** 投影模式状态变更（开/收/失败）：前端只要重新拉一次 getState 就能拿到完整状态 */
  | { type: 'mirror'; status: 'off' | 'starting' | 'running' | 'error'; serial: string | null; error: string | null }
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

