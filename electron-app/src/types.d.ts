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
  onCourtDocsArrived: (callback: (data: { serial: string; smsId: number; count: number }) => void) => void;
  onWindowShown: (callback: () => void) => void;
  startSync: (serial: string) => Promise<{ success: boolean; message?: string }>;
  cancelSync: (serial: string) => Promise<{ success: boolean }>;
  onSyncProgress: (callback: (data: { serial: string; phase: string; current: number; total: number; pdfCount?: number }) => void) => void;
  onSyncCompleted: (callback: (data: { serial: string; calls: { inserted: number; skipped: number }; sms: { inserted: number; skipped: number; pdfCount: number }; mms: { inserted: number; skipped: number }; cancelled?: boolean }) => void) => void;
  onSyncError: (callback: (data: { serial: string; error: string }) => void) => void;
  getCourtDocuments: (limit?: number) => Promise<any[]>;
  getCourtDocumentsBySms: (smsId: number) => Promise<any[]>;
  getCourtDocCountsBySms: (smsIds: number[]) => Promise<Record<number, number>>;
  openCourtDownloadDir: () => Promise<string | null>;
  openFilePath: (filePath: string) => Promise<void>;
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
  onLegalDocsUploaded: (callback: (data: { uploaded: LegalDocRecord[]; subpoenas: LegalDocRecord[] }) => void) => void;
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

declare global {
  interface Window {
    electronAPI: ElectronAPI;
  }
}

export {};
