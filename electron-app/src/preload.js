/**
 * This file is loaded by the renderer process and has access to the
 * Node.js API through the contextBridge.
 *
 * https://www.electronjs.org/docs/latest/tutorial/context-isolation
 */

import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('electronAPI', {
  // Device management
  getDevices: () => ipcRenderer.invoke('getDevices'),
  connectDevice: (target) => ipcRenderer.invoke('connectDevice', target),
  pairDevice: (ip, port, code) => ipcRenderer.invoke('pairDevice', ip, port, code),
  disconnectDevice: (target) => ipcRenderer.invoke('disconnectDevice', target),
  getDevicePhoneNumber: (serial) => ipcRenderer.invoke('getDevicePhoneNumber', serial),

  // T4 设备身份归一（物理设备折叠视图；与旧 getDevices 共存，D4）
  deviceList: () => ipcRenderer.invoke('device:list'),
  deviceRefresh: () => ipcRenderer.invoke('device:refresh'),
  deviceSetRoutePreference: (canonicalId, preference) =>
    ipcRenderer.invoke('device:setRoutePreference', canonicalId, preference),
  // T11-B1：设置/清空设备别名（displayName=null 恢复型号兜底）
  deviceSetDisplayName: (canonicalId, displayName) =>
    ipcRenderer.invoke('device:setDisplayName', canonicalId, displayName),
  // T2-adb-rescan：ADB 服务诊断快照（null=正常）与手动「重启 ADB 服务」
  deviceAdbStatus: () => ipcRenderer.invoke('device:adbStatus'),
  deviceAdbRescan: () => ipcRenderer.invoke('device:adbRescan'),
  // registry 全事件一条通道（载荷自带 type 自分发）；返回反订阅函数
  onDeviceEvent: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('device:event', listener);
    return () => ipcRenderer.removeListener('device:event', listener);
  },

  // Device monitoring
  startMonitoring: (serial) => ipcRenderer.invoke('startMonitoring', serial),
  stopMonitoring: (serial) => ipcRenderer.invoke('stopMonitoring', serial),
  getMonitoredDevices: () => ipcRenderer.invoke('getMonitoredDevices'),
  // T5b2：按物理设备查监控态 [{canonicalId, available}]
  getMonitoredPhysicalDevices: () => ipcRenderer.invoke('getMonitoredPhysicalDevices'),

  // Data queries
  getCalls: (limit, offset) => ipcRenderer.invoke('getCalls', limit, offset),
  getCallsCount: () => ipcRenderer.invoke('getCallsCount'),
  getSms: (limit, offset) => ipcRenderer.invoke('getSms', limit, offset),
  getSmsCount: () => ipcRenderer.invoke('getSmsCount'),
  getSmsGroups: (limit, offset) => ipcRenderer.invoke('getSmsGroups', limit, offset),
  getSmsGroupsCount: () => ipcRenderer.invoke('getSmsGroupsCount'),
  getSmsByNumber: (number, limit) => ipcRenderer.invoke('getSmsByNumber', number, limit),
  searchSms: (keyword, limit) => ipcRenderer.invoke('searchSms', keyword, limit),
  pinSmsNumber: (number) => ipcRenderer.invoke('pinSmsNumber', number),
  unpinSmsNumber: (number) => ipcRenderer.invoke('unpinSmsNumber', number),
  getMms: (limit, offset) => ipcRenderer.invoke('getMms', limit, offset),
  getMmsCount: () => ipcRenderer.invoke('getMmsCount'),
  getMmsAttachments: (mmsId) => ipcRenderer.invoke('getMmsAttachments', mmsId),
  getSettings: () => ipcRenderer.invoke('getSettings'),
  getRules: () => ipcRenderer.invoke('getRules'),

  // Settings
  saveSettings: (settings) => ipcRenderer.invoke('saveSettings', settings),
  // T10：masked 设置快照（白名单键保留原值；其余键 ••••+后4位）
  settingsGet: () => ipcRenderer.invoke('settings:get'),
  addRule: (rule) => ipcRenderer.invoke('addRule', rule),
  updateRule: (id, rule) => ipcRenderer.invoke('updateRule', id, rule),
  deleteRule: (id) => ipcRenderer.invoke('deleteRule', id),

  // Device names
  setDeviceName: (serial, displayName) => ipcRenderer.invoke('setDeviceName', serial, displayName),
  getAllDeviceNames: () => ipcRenderer.invoke('getAllDeviceNames'),

  // iOS (iPhone) backup import
  iosListBackupRoots: () => ipcRenderer.invoke('ios:listBackupRoots'),
  iosScanBackup: (root) => ipcRenderer.invoke('ios:scanBackup', root),
  iosVerifyBackup: (backupDir, password) => ipcRenderer.invoke('ios:verifyBackup', backupDir, password),
  iosSelectBackupDir: () => ipcRenderer.invoke('ios:selectBackupDir'),
  iosImport: (params) => ipcRenderer.invoke('ios:import', params),
  iosCancelImport: (udid) => ipcRenderer.invoke('ios:cancel', udid),
  iosGetDevices: () => ipcRenderer.invoke('ios:getDevices'),
  iosGetStoredPassword: (udid) => ipcRenderer.invoke('ios:getStoredPassword', udid),
  iosRemoveDevice: (udid) => ipcRenderer.invoke('ios:removeDevice', udid),

  // Push notifications
  testLocalNotification: () => ipcRenderer.invoke('testLocalNotification'),
  getNtpTime: () => ipcRenderer.invoke('getNtpTime'),
  testWecomWebhook: (url) => ipcRenderer.invoke('testWecomWebhook', url),
  testTelegram: (botToken, chatId) => ipcRenderer.invoke('testTelegram', botToken, chatId),

  // Historical sync
  // T1：target = canonicalId（物理设备，新 UI）| legacy 裸 serial（旧裸表）；
  // 主进程 resolveSyncMonitor 双支持，渲染层进度键统一为 canonicalId || serial。
  startSync: (target) => ipcRenderer.invoke('startSync', target),
  cancelSync: (target) => ipcRenderer.invoke('cancelSync', target),

  // Court PDF documents
  // T17③a：以下旧读桥返回**行数组**（documents:query 返回 {rows,total} 信封，形状不同），
  // 故保留调用旧通道——旧通道在 main.js 已是对 queryDocuments/countDocuments 的薄转发，
  // 全仓行读实现仍唯一；Count/CountBySms/写族旧桥返回形状与新通道一致，内部已改指新通道。
  getCourtDocuments: (limit) => ipcRenderer.invoke('getCourtDocuments', limit),
  getCourtDocumentsCount: () => ipcRenderer.invoke('documents:count', {}),
  verifyCourtDocumentPaths: () => ipcRenderer.invoke('verifyCourtDocumentPaths'),
  repairMissingCourtDocuments: () => ipcRenderer.invoke('repairMissingCourtDocuments'),
  onRepairProgress: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('repair-progress', handler);
    return () => ipcRenderer.removeListener('repair-progress', handler);
  },
  getCourtDocumentGroups: (limit) => ipcRenderer.invoke('getCourtDocumentGroups', limit),
  getCourtDocumentsByCaseNumber: (caseNumber, limit) => ipcRenderer.invoke('getCourtDocumentsByCaseNumber', caseNumber, limit),
  searchCourtDocumentsByCaseNumber: (keyword, limit) => ipcRenderer.invoke('searchCourtDocumentsByCaseNumber', keyword, limit),
  getSubpoenaDocumentsByCaseNumber: (caseNumber, limit) => ipcRenderer.invoke('getSubpoenaDocumentsByCaseNumber', caseNumber, limit),
  getAllCaseNumbers: (limit) => ipcRenderer.invoke('getAllCaseNumbers', limit),
  updateCourtDocumentCaseNumber: (docId, caseNumber) => ipcRenderer.invoke('documents:assign', docId, caseNumber),
  autoArchiveCourtDocument: (docId, pdfPath) => ipcRenderer.invoke('documents:autoArchive', docId, pdfPath),
  getCourtDocumentsBySms: (smsId) => ipcRenderer.invoke('getCourtDocumentsBySms', smsId),
  getCourtDocCountsBySms: (smsIds) => ipcRenderer.invoke('documents:smsCounts', { smsIds }),
  openCourtDownloadDir: () => ipcRenderer.invoke('openCourtDownloadDir'),
  openFilePath: (filePath) => ipcRenderer.invoke('openFilePath', filePath),
  openFilePathInFolder: (filePath) => ipcRenderer.invoke('openFilePathInFolder', filePath),
  openFolderPath: (dirPath) => ipcRenderer.invoke('openFolderPath', dirPath),
  testCourtDownload: (url) => ipcRenderer.invoke('testCourtDownload', url),
  batchDownloadCourtPdfs: (text) => ipcRenderer.invoke('batchDownloadCourtPdfs', text),

  // Court hearings (开庭日历)
  addCourtHearing: (data) => ipcRenderer.invoke('addCourtHearing', data),
  updateCourtHearing: (id, data) => ipcRenderer.invoke('updateCourtHearing', id, data),
  deleteCourtHearing: (id) => ipcRenderer.invoke('deleteCourtHearing', id),
  getCourtHearings: (limit, offset) => ipcRenderer.invoke('getCourtHearings', limit, offset),
  getCourtHearingsCount: () => ipcRenderer.invoke('getCourtHearingsCount'),
  getCourtHearingsByMonth: (year, month) => ipcRenderer.invoke('getCourtHearingsByMonth', year, month),
  getUpcomingHearings: (limit) => ipcRenderer.invoke('getUpcomingHearings', limit),
  openPdfPicker: () => ipcRenderer.invoke('openPdfPicker'),
  extractHearingFromPdf: (pdfPath) => ipcRenderer.invoke('extractHearingFromPdf', pdfPath),
  pushCourtHearingToWecom: (hearingData) => ipcRenderer.invoke('pushCourtHearingToWecom', hearingData),
  pushAllHearingsToWecom: () => ipcRenderer.invoke('pushAllHearingsToWecom'),

  // Manual legal document upload (法律文书模块)
  // T17③a（§4.2 对照表）：旧写桥保留方法名、内部改指 documents:* 新通道（@deprecated 名，
  // 渲染层零改动；③b/④ 换用新桥后旧方法随 parity 清单摘除）。
  pickLegalDocFiles: () => ipcRenderer.invoke('documents:pickFiles'),
  uploadLegalDocuments: (items) => ipcRenderer.invoke('documents:upload', items),
  deleteLegalDocument: (id, removeFile) => ipcRenderer.invoke('documents:delete', id, removeFile),
  updateLegalDocument: (id, fields) => ipcRenderer.invoke('documents:update', id, fields),
  refreshLegalDocumentCaseNumber: (id) => ipcRenderer.invoke('documents:refreshCaseNumber', id),

  // Event listeners
  // T15a：全部事件桥统一返回反订阅函数（样板 = onDeviceEvent）。组件/页面
  // 挂载-卸载/HMR 重挂载时旧监听必须能摘掉，否则叠监听（一处事件多路响应）。
  onCallStateChanged: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('call-state-changed', listener);
    return () => ipcRenderer.removeListener('call-state-changed', listener);
  },
  onIosImportProgress: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('ios-import-progress', listener);
    return () => ipcRenderer.removeListener('ios-import-progress', listener);
  },
  onSmsArrived: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('sms-arrived', listener);
    return () => ipcRenderer.removeListener('sms-arrived', listener);
  },
  onMmsArrived: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('mms-arrived', listener);
    return () => ipcRenderer.removeListener('mms-arrived', listener);
  },
  onDeviceError: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('device-error', listener);
    return () => ipcRenderer.removeListener('device-error', listener);
  },
  // 返回反订阅函数：组件重挂载/HMR 时旧监听必须能摘掉，否则会叠加
  onCourtDocsArrived: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('court-docs-arrived', listener);
    return () => ipcRenderer.removeListener('court-docs-arrived', listener);
  },
  onWindowShown: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('window-shown', listener);
    return () => ipcRenderer.removeListener('window-shown', listener);
  },
  onSyncProgress: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('sync-progress', listener);
    return () => ipcRenderer.removeListener('sync-progress', listener);
  },
  onSyncCompleted: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('sync-completed', listener);
    return () => ipcRenderer.removeListener('sync-completed', listener);
  },
  onSyncError: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('sync-error', listener);
    return () => ipcRenderer.removeListener('sync-error', listener);
  },
  onSubpoenaDownloaded: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('subpoena-downloaded', listener);
    return () => ipcRenderer.removeListener('subpoena-downloaded', listener);
  },
  onLegalDocsUploaded: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('legal-docs-uploaded', listener);
    return () => ipcRenderer.removeListener('legal-docs-uploaded', listener);
  },

  // 案件数据变化（启动迁移完成、文书入库等）；返回反订阅函数避免监听器堆积
  onCasesChanged: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('cases-changed', listener);
    return () => ipcRenderer.removeListener('cases-changed', listener);
  },

  // 案件实体（2026-09 文书卷宗能力）
  caseList: (opts) => ipcRenderer.invoke('case:list', opts), // ①b 保留：录音域 V1 活消费者，见 main.js 注
  caseEnsureByNumber: (caseNumber) => ipcRenderer.invoke('case:ensureByNumber', caseNumber),
  caseUpdate: (id, patch) => ipcRenderer.invoke('case:update', id, patch),
  caseClose: (id, method) => ipcRenderer.invoke('case:close', id, method),
  caseReopen: (id) => ipcRenderer.invoke('case:reopen', id),
  caseMigrateNow: () => ipcRenderer.invoke('case:migrateNow'),

  // 案件工作区 M2（五切片①a，2026-09-17）：实现在 src/db/caseDomain.ts，
  // 通道参数一律对象形态（见 types.d.ts 各 Shape 接口）
  caseListV2: (opts) => ipcRenderer.invoke('case:listV2', opts),
  caseWorkspace: (input) => ipcRenderer.invoke('case:workspace', input),
  caseCreate: (input) => ipcRenderer.invoke('case:create', input),
  caseNumberAdd: (input) => ipcRenderer.invoke('case:numberAdd', input),
  caseNumberSetPrimary: (input) => ipcRenderer.invoke('case:numberSetPrimary', input),
  caseNumberReassign: (input) => ipcRenderer.invoke('case:numberReassign', input),
  caseNumberParse: (raw) => ipcRenderer.invoke('case:numberParse', raw),
  casePartyAdd: (input) => ipcRenderer.invoke('case:partyAdd', input),
  casePartyExit: (input) => ipcRenderer.invoke('case:partyExit', input),
  casePartyAgents: (input) => ipcRenderer.invoke('case:partyAgents', input),
  caseCourtSet: (input) => ipcRenderer.invoke('case:courtSet', input),
  caseTimelineV2: (input) => ipcRenderer.invoke('case:timelineV2', input),
  caseComms: (input) => ipcRenderer.invoke('case:comms', input),
  caseHearings: (input) => ipcRenderer.invoke('case:hearings', input),
  partySave: (input) => ipcRenderer.invoke('party:save', input),
  partyList: (opts) => ipcRenderer.invoke('party:list', opts),
  partyVerify: (input) => ipcRenderer.invoke('party:verify', input),
  partyMerge: (input) => ipcRenderer.invoke('party:merge', input),
  partyContactAdd: (input) => ipcRenderer.invoke('party:contactAdd', input),
  partyContactRevoke: (input) => ipcRenderer.invoke('party:contactRevoke', input),
  courtList: (opts) => ipcRenderer.invoke('court:list', opts),
  courtSave: (input) => ipcRenderer.invoke('court:save', input),
  courtAliasAdd: (input) => ipcRenderer.invoke('court:aliasAdd', input),

  // M4 工作台待办中心（五切片②a）：待办流（派生+手动）/ 手动 CRUD / 忽略延后 / 建议采纳忽略
  todoList: (opts) => ipcRenderer.invoke('todo:list', opts),
  todoManualAdd: (input) => ipcRenderer.invoke('todo:manualAdd', input),
  todoManualUpdate: (input) => ipcRenderer.invoke('todo:manualUpdate', input),
  todoManualDelete: (input) => ipcRenderer.invoke('todo:manualDelete', input),
  todoSetStatus: (input) => ipcRenderer.invoke('todo:setStatus', input),
  linkAccept: (input) => ipcRenderer.invoke('link:accept', input),
  linkDismiss: (input) => ipcRenderer.invoke('link:dismiss', input),
  documentsSuggestions: (input) => ipcRenderer.invoke('documents:suggestions', input),

  // T17③a 文书库后端契约（任务书 §4.1/§4.2）：documents:query 为 court_documents 行读唯一通道；
  // 写族 7 桥（query/count/smsCounts + upload..pickFiles）；旧方法名保留于上方旧段（内部指新通道）。
  documentsQuery: (opts) => ipcRenderer.invoke('documents:query', opts),
  documentsCount: (opts) => ipcRenderer.invoke('documents:count', opts),
  documentsSmsCounts: (smsIds) => ipcRenderer.invoke('documents:smsCounts', { smsIds }),
  documentsUpload: (items) => ipcRenderer.invoke('documents:upload', items),
  documentsDelete: (id, removeFile) => ipcRenderer.invoke('documents:delete', id, removeFile),
  documentsUpdate: (id, fields) => ipcRenderer.invoke('documents:update', id, fields),
  documentsRefreshCaseNumber: (id) => ipcRenderer.invoke('documents:refreshCaseNumber', id),
  documentsAutoArchive: (docId, pdfPath) => ipcRenderer.invoke('documents:autoArchive', docId, pdfPath),
  documentsAssign: (docId, caseNumber) => ipcRenderer.invoke('documents:assign', docId, caseNumber),
  documentsPickFiles: () => ipcRenderer.invoke('documents:pickFiles'),

  // 文书分类与学习规则
  docClassifyAll: () => ipcRenderer.invoke('doc:classifyAll'),
  docReclassify: (docId, itemCode) => ipcRenderer.invoke('doc:reclassify', docId, itemCode),
  docGroupsByCase: (caseNumber) => ipcRenderer.invoke('doc:groupsByCase', caseNumber),
  docRulesList: () => ipcRenderer.invoke('doc:rules:list'),
  docRulesDelete: (id) => ipcRenderer.invoke('doc:rules:delete', id),

  // 一键卷宗
  archiveBuild: (opts) => ipcRenderer.invoke('archive:build', opts),
  archiveChecklist: (template) => ipcRenderer.invoke('archive:checklist', template),
  // 卷宗生成进度；返回反订阅函数
  onArchiveProgress: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('archive-progress', listener);
    return () => ipcRenderer.removeListener('archive-progress', listener);
  },
  // 通话录音（2026-09-11）：ADB 特权采集 + 云端异步转写 + 人工确认归案
  // 密钥只写不回读：主进程一律返回 masked 视图（CLAUDE.md 第 4 节）。
  callAudioGetState: () => ipcRenderer.invoke('callAudio:getState'),
  callAudioList: (opts) => ipcRenderer.invoke('callAudio:list', opts),
  callAudioGet: (id) => ipcRenderer.invoke('callAudio:get', id),
  callAudioConfirm: (id, input) => ipcRenderer.invoke('callAudio:confirm', id, input),
  callAudioAssignCase: (id, caseId) => ipcRenderer.invoke('callAudio:assignCase', id, caseId),
  callAudioTranscribe: (id, opts) => ipcRenderer.invoke('callAudio:transcribe', id, opts),
  callAudioDelete: (id) => ipcRenderer.invoke('callAudio:delete', id),
  // R1/R4：重跑话单匹配 / 手动补号
  callAudioRelink: (id) => ipcRenderer.invoke('callAudio:relink', id),
  callAudioSetNumber: (id, number) => ipcRenderer.invoke('callAudio:setNumber', id, number),
  callAudioStats: () => ipcRenderer.invoke('callAudio:stats'),
  callAudioGetSettings: () => ipcRenderer.invoke('callAudio:getSettings'),
  callAudioUpdateSettings: (patch) => ipcRenderer.invoke('callAudio:updateSettings', patch),
  callAudioOpen: (id, mode) => ipcRenderer.invoke('callAudio:open', id, mode),
  callAudioTestCapture: (args) => ipcRenderer.invoke('callAudio:testCapture', args),
  // 投影模式（单实例镜像 + 录音并存）
  callAudioMirrorStart: (serial) => ipcRenderer.invoke('callAudio:mirrorStart', serial),
  callAudioMirrorStop: () => ipcRenderer.invoke('callAudio:mirrorStop'),
  // 录制中 / 已封存 / 转写进度 / 失败 都走这一条事件；返回反订阅函数避免监听器堆积
  onCallRecordingEvent: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('call-recording-event', listener);
    return () => ipcRenderer.removeListener('call-recording-event', listener);
  },
});
