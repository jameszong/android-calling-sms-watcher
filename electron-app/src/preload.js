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

  // Device monitoring
  startMonitoring: (serial) => ipcRenderer.invoke('startMonitoring', serial),
  stopMonitoring: (serial) => ipcRenderer.invoke('stopMonitoring', serial),
  getMonitoredDevices: () => ipcRenderer.invoke('getMonitoredDevices'),
  isMonitoring: (serial) => ipcRenderer.invoke('isMonitoring', serial),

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
  addRule: (rule) => ipcRenderer.invoke('addRule', rule),
  updateRule: (id, rule) => ipcRenderer.invoke('updateRule', id, rule),
  deleteRule: (id) => ipcRenderer.invoke('deleteRule', id),

  // Device names
  setDeviceName: (serial, displayName) => ipcRenderer.invoke('setDeviceName', serial, displayName),
  getDeviceName: (serial) => ipcRenderer.invoke('getDeviceName', serial),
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
  testPush: () => ipcRenderer.invoke('testPush'),
  testLocalNotification: () => ipcRenderer.invoke('testLocalNotification'),
  getNtpTime: () => ipcRenderer.invoke('getNtpTime'),
  testWecomWebhook: (url) => ipcRenderer.invoke('testWecomWebhook', url),
  testTelegram: (botToken, chatId) => ipcRenderer.invoke('testTelegram', botToken, chatId),

  // Historical sync
  startSync: (serial) => ipcRenderer.invoke('startSync', serial),
  cancelSync: (serial) => ipcRenderer.invoke('cancelSync', serial),

  // Court PDF documents
  getCourtDocuments: (limit) => ipcRenderer.invoke('getCourtDocuments', limit),
  getCourtDocumentsCount: () => ipcRenderer.invoke('getCourtDocumentsCount'),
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
  updateCourtDocumentCaseNumber: (docId, caseNumber) => ipcRenderer.invoke('updateCourtDocumentCaseNumber', docId, caseNumber),
  autoArchiveCourtDocument: (docId, pdfPath) => ipcRenderer.invoke('autoArchiveCourtDocument', docId, pdfPath),
  getCourtDocumentsBySms: (smsId) => ipcRenderer.invoke('getCourtDocumentsBySms', smsId),
  getCourtDocCountsBySms: (smsIds) => ipcRenderer.invoke('getCourtDocCountsBySms', smsIds),
  openCourtDownloadDir: () => ipcRenderer.invoke('openCourtDownloadDir'),
  openFilePath: (filePath) => ipcRenderer.invoke('openFilePath', filePath),
  openFilePathInFolder: (filePath) => ipcRenderer.invoke('openFilePathInFolder', filePath),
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
  pickLegalDocFiles: () => ipcRenderer.invoke('pickLegalDocFiles'),
  uploadLegalDocuments: (items) => ipcRenderer.invoke('uploadLegalDocuments', items),
  deleteLegalDocument: (id, removeFile) => ipcRenderer.invoke('deleteLegalDocument', id, removeFile),
  updateLegalDocument: (id, fields) => ipcRenderer.invoke('updateLegalDocument', id, fields),
  refreshLegalDocumentCaseNumber: (id) => ipcRenderer.invoke('refreshLegalDocumentCaseNumber', id),
  getLegalDocumentGroups: (limit) => ipcRenderer.invoke('getLegalDocumentGroups', limit),
  getLegalDocumentsByCaseNumber: (caseNumber, limit) => ipcRenderer.invoke('getLegalDocumentsByCaseNumber', caseNumber, limit),
  searchLegalDocuments: (keyword, limit) => ipcRenderer.invoke('searchLegalDocuments', keyword, limit),
  getLegalDocumentDownloadDir: () => ipcRenderer.invoke('getLegalDocumentDownloadDir'),
  getLegalDocumentsCount: () => ipcRenderer.invoke('getLegalDocumentsCount'),

  // Event listeners
  onCallStateChanged: (callback) => {
    ipcRenderer.on('call-state-changed', (_event, data) => callback(data));
  },
  onIosImportProgress: (callback) => {
    ipcRenderer.on('ios-import-progress', (_event, data) => callback(data));
  },
  onSmsArrived: (callback) => {
    ipcRenderer.on('sms-arrived', (_event, data) => callback(data));
  },
  onMmsArrived: (callback) => {
    ipcRenderer.on('mms-arrived', (_event, data) => callback(data));
  },
  onDeviceError: (callback) => {
    ipcRenderer.on('device-error', (_event, data) => callback(data));
  },
  onCourtDocsArrived: (callback) => {
    ipcRenderer.on('court-docs-arrived', (_event, data) => callback(data));
  },
  onWindowShown: (callback) => {
    ipcRenderer.on('window-shown', () => callback());
  },
  onSyncProgress: (callback) => {
    ipcRenderer.on('sync-progress', (_event, data) => callback(data));
  },
  onSyncCompleted: (callback) => {
    ipcRenderer.on('sync-completed', (_event, data) => callback(data));
  },
  onSyncError: (callback) => {
    ipcRenderer.on('sync-error', (_event, data) => callback(data));
  },
  onNewCall: (callback) => {
    ipcRenderer.on('new-call', (_event, data) => callback(data));
  },
  onNewSms: (callback) => {
    ipcRenderer.on('new-sms', (_event, data) => callback(data));
  },
  onDeviceChange: (callback) => {
    ipcRenderer.on('device-change', (_event, devices) => callback(devices));
  },
  onSubpoenaDownloaded: (callback) => {
    ipcRenderer.on('subpoena-downloaded', (_event, data) => callback(data));
  },
  onLegalDocsUploaded: (callback) => {
    ipcRenderer.on('legal-docs-uploaded', (_event, data) => callback(data));
  },
});
