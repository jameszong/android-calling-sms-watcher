/**
 * This file is loaded by the renderer process and has access to the
 * Node.js API through the contextBridge.
 *
 * https://www.electronjs.org/docs/latest/tutorial/context-isolation
 */

import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('electronAPI', {
  // Device management
  // ⑤ parity 收口（2026-09-19）：旧桥 getDevices / connectDevice / pairDevice /
  // disconnectDevice / getDevicePhoneNumber 随通道整链删除（渲染层零消费，取证见
  // parity 回报单）；设备域唯一出口 = 下方 device:* 桥。
  // T4 设备身份归一（物理设备折叠视图，D4）
  deviceList: () => ipcRenderer.invoke('device:list'),
  deviceRefresh: () => ipcRenderer.invoke('device:refresh'),
  deviceSetRoutePreference: (canonicalId, preference) =>
    ipcRenderer.invoke('device:setRoutePreference', canonicalId, preference),
  // T11-B1：设置/清空设备别名（displayName=null 恢复型号兜底）
  deviceSetDisplayName: (canonicalId, displayName) =>
    ipcRenderer.invoke('device:setDisplayName', canonicalId, displayName),
  // 2026-12-01 法院签收回执卡：设备本机号码编辑/清空（input {deviceId, phoneNumber}）→
  // { ok:true, canonicalId, phone } | { ok:false, error }。用于法院身份核验后 4 位。
  deviceOwnNumberSet: (input) => ipcRenderer.invoke('device:ownNumberSet', input),
  // T2-adb-rescan：ADB 服务诊断快照（null=正常）与手动「重启 ADB 服务」
  deviceAdbStatus: () => ipcRenderer.invoke('device:adbStatus'),
  deviceAdbRescan: () => ipcRenderer.invoke('device:adbRescan'),
  // ⑤a 设备域新通道（domain:action + 对象入参 + envelope；判定/校验全在主进程）
  deviceConnect: (input) => ipcRenderer.invoke('device:connect', input),
  devicePair: (input) => ipcRenderer.invoke('device:pair', input),
  deviceDisconnect: (input) => ipcRenderer.invoke('device:disconnect', input),
  devicePhoneNumber: (input) => ipcRenderer.invoke('device:phoneNumber', input),
  deviceMonitorStart: (input) => ipcRenderer.invoke('device:monitorStart', input),
  deviceMonitorStop: (input) => ipcRenderer.invoke('device:monitorStop', input),
  deviceMonitored: () => ipcRenderer.invoke('device:monitored'),
  deviceMonitoredPhysical: () => ipcRenderer.invoke('device:monitoredPhysical'),
  deviceSyncStart: (input) => ipcRenderer.invoke('device:syncStart', input),
  deviceSyncCancel: (input) => ipcRenderer.invoke('device:syncCancel', input),
  // L-A（老机型兼容）：设备能力读取 {target, refresh?}（载荷/返回形状见 types.d.ts）
  deviceCapabilities: (input) => ipcRenderer.invoke('device:capabilities', input),
  // B5（老机型兼容）：辅助 APK 初始化三件（形状/语义见 types.d.ts 同名成员）。
  // 入参只有 {target}：安装源恒为随包 APK，渲染层无法传路径（契约无此参数位）。
  helperApkInfo: () => ipcRenderer.invoke('helper:apkInfo'),
  helperInstall: (input) => ipcRenderer.invoke('helper:install', input),
  helperOpenSettings: (input) => ipcRenderer.invoke('helper:openSettings', input),

  // registry 全事件一条通道（载荷自带 type 自分发）；返回反订阅函数
  onDeviceEvent: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('device:event', listener);
    return () => ipcRenderer.removeListener('device:event', listener);
  },

  // ⑤ parity 收口（2026-09-19）：旧监控桥 startMonitoring / stopMonitoring /
  // getMonitoredDevices / getMonitoredPhysicalDevices 随通道整链删除
  // （唯一出口 = 上方 deviceMonitor* / deviceMonitored* 桥；T5b2 物理设备监控态
  // rows=[{canonicalId, available}] 形状由 deviceMonitoredPhysical 原样承接）。

  // Data queries
  // ④ parity 收口（2026-09-19）：getCalls / getCallsCount / getMmsCount / getMmsAttachments
  // 四旧桥随通道整体删除（渲染层零消费，读口=下方 callQuery/smsQuery/mmsQuery/mmsAttachments）。
  getSmsGroups: (limit, offset) => ipcRenderer.invoke('getSmsGroups', limit, offset),
  getSmsGroupsCount: () => ipcRenderer.invoke('getSmsGroupsCount'),
  getSmsByNumber: (number, limit) => ipcRenderer.invoke('getSmsByNumber', number, limit),
  searchSms: (keyword, limit) => ipcRenderer.invoke('searchSms', keyword, limit),
  pinSmsNumber: (number) => ipcRenderer.invoke('pinSmsNumber', number),
  unpinSmsNumber: (number) => ipcRenderer.invoke('unpinSmsNumber', number),
  getMms: (limit, offset) => ipcRenderer.invoke('getMms', limit, offset),
  // T13 ④a 通信域统一读（任务书 §4.1）：入参一律对象形态
  // { limit?=200, offset?=0, number?, q? }，返回信封 { rows, total }（非法分页回 { error }）。
  smsQuery: (input) => ipcRenderer.invoke('sms:query', input),
  callQuery: (input) => ipcRenderer.invoke('call:query', input),
  mmsQuery: (input) => ipcRenderer.invoke('mms:query', input),
  mmsAttachments: (input) => ipcRenderer.invoke('mms:attachments', input),
  // ⑤ parity 收口（2026-09-19）：旧设置/规则桥 getSettings / saveSettings（T/P 裁决）与
  // getRules / addRule / updateRule / deleteRule 随通道整链删除（渲染层零消费，
  // 回读= settingsGet、写入= settingsSave、规则 CRUD = rule* 桥；取证见 parity 回报单）。
  // Settings
  // ⑤a：白名单保存（14 键，整批拒绝语义；实现唯一处 settingsService.saveSettingsKv）
  settingsSave: (input) => ipcRenderer.invoke('settings:save', input),
  // T10：masked 设置快照（白名单键保留原值；其余键 ••••+后4位）
  settingsGet: () => ipcRenderer.invoke('settings:get'),
  // app:info（2026-11-19）：应用/运行时版本快照（设置页内部版本显示）。
  // 信封 {ok:true,info}|{ok:false,error}（形状唯一出处 src/appInfo.ts）
  appInfo: () => ipcRenderer.invoke('app:info'),
  // EC20 虚拟设备 P1-S1（2026-11-23）：进程内串口服务状态快照 / 手动重连。
  // 信封形状唯一出处 src/ec20/status.ts（type-only 转发见 types.d.ts）；
  // 无权参数、无 UI 组件——本卡只暴露状态面。
  ec20Status: () => ipcRenderer.invoke('ec20:status'),
  ec20Reconnect: () => ipcRenderer.invoke('ec20:reconnect'),
  // ec20:list（P1-1）：全部已登记设备（含缺席/离线）；视图只带脱敏 IMEI。
  // 信封 {ok:true,devices}|{ok:false,devices:[],error}，形状唯一出处 src/ec20/status.ts。
  ec20List: () => ipcRenderer.invoke('ec20:list'),
  // 2026-11-25：EC20 独立窗口（主窗口只留浮层图标）。单例打开/关闭；
  // 信封 {ok}|{ok:false,error}，永不 reject；关闭不影响主窗口与服务。
  ec20OpenWindow: () => ipcRenderer.invoke('ec20:openWindow'),
  ec20CloseWindow: () => ipcRenderer.invoke('ec20:closeWindow'),
  // ec20:rename（EC20-U2/A3）：设备改名（display_name 唯一源，不写 device_names）。
  // 入参 displayName 字符串；信封 {ok:true,status}|{ok:false,error}，永不 reject。
  ec20Rename: (displayName) => ipcRenderer.invoke('ec20:rename', displayName),
  // ec20:simPhoneSet（2026-11-25）：手工本机号码绑定当前 SIM（ICCID 优先/IMSI 兜底）。
  // 入参 {phone}（空串 = 清空）；信封 {ok:true,status}|{ok:false,error}，永不 reject；
  // 绝不写 ec20_devices.phone_number/settings.ec20_phone_number。形状唯一出处
  // = src/ec20/service.ts（types.d.ts type-only 转发）。
  ec20SimPhoneSet: (input) => ipcRenderer.invoke('ec20:simPhoneSet', input),
  // ec20:setEnabled（2026-11-25）：设备管理「连接开关」。入参 {imeiMasked?, enabled}
  // （完整 IMEI 不跨 IPC）；停用会停服务/关 EC20 窗口，通话中拒绝。
  // 信封 {ok,enabled}|{ok:false,error}，永不 reject。形状唯一出处＝src/ec20/enableControl.ts。
  ec20SetEnabled: (input) => ipcRenderer.invoke('ec20:setEnabled', input),
  // ec20:setRecordingEnabled（2026-11-25）：采集状态卡「录音」开关（每设备）。
  // 入参 {imeiMasked?, enabled}（完整 IMEI 不跨 IPC）；与连接开关独立，连接停用
  // 也可切换；关闭后通话/音频/短信照常，但不建录音行/WAV/ASR。
  // 信封 {ok,enabled}|{ok:false,error}，永不 reject。形状唯一出处＝src/ec20/recordingControl.ts。
  ec20SetRecordingEnabled: (input) => ipcRenderer.invoke('ec20:setRecordingEnabled', input),
  // ec20:audioDevices（P1-U2）：宿主音频端点只读枚举（不开流；失败也回合法信封）。
  // 形状唯一出处＝src/ec20/audioDevices.ts：{ok:true,inputs,outputs} |
  // {ok:false,inputs:[],outputs:[],error}；永不 reject。
  ec20AudioDevices: () => ipcRenderer.invoke('ec20:audioDevices'),
  // A1（2026-11-25）：音频设置/测试。试麦（start/stop）+ 试听，信封永不 reject；
  // 形状唯一出处＝src/ec20/audioTest.ts（types.d.ts type-only 转发）。
  // 电平/结束事件走 ec20:audio-test-level（同 sms-arrived 的订阅/反订阅约定）。
  ec20AudioTestMicStart: (input) => ipcRenderer.invoke('ec20:audioTestMicStart', input),
  ec20AudioTestMicStop: () => ipcRenderer.invoke('ec20:audioTestMicStop'),
  ec20AudioTestSpeaker: (input) => ipcRenderer.invoke('ec20:audioTestSpeaker', input),
  onEc20AudioTestLevel: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('ec20:audio-test-level', listener);
    return () => ipcRenderer.removeListener('ec20:audio-test-level', listener);
  },
  // ec20:smsSend（P1-S2b）：EC20 发送短信。入参 {destination,text,outboxId?}，
  // 返回 {ok,outboxId,smsId?,status,error?}（形状唯一出处 src/ec20/smsOutbound.ts）；
  // 永不 throw/reject——IPC 处理器把一切失败收敛进信封。本卡无 UI 组件。
  ec20SmsSend: (input) => ipcRenderer.invoke('ec20:smsSend', input),
  // ec20:callState / callDial / callAnswer / callReject / callHangup（P1-S3a）：
  // 通话实时视图与四个动作。信封形状唯一出处 src/ec20/callTypes.ts；
  // 永不 throw/reject——主进程把一切失败收敛进信封。本卡无 UI 组件。
  ec20CallState: () => ipcRenderer.invoke('ec20:callState'),
  ec20CallDial: (input) => ipcRenderer.invoke('ec20:callDial', input),
  ec20CallAnswer: () => ipcRenderer.invoke('ec20:callAnswer'),
  ec20CallReject: () => ipcRenderer.invoke('ec20:callReject'),
  ec20CallHangup: () => ipcRenderer.invoke('ec20:callHangup'),
  // ec20:sms-arrived（P1-S2c）：全局新短信事件（任意页面横幅数据源）。
  // 只在完整消息首次入库后由主进程广播（历史补收不广播）；载荷已脱敏/截断，
  // 形状唯一出处 src/ec20/smsInbound.ts。返回反订阅函数（T15a 同口径）。
  onEc20SmsArrived: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('ec20:sms-arrived', listener);
    return () => ipcRenderer.removeListener('ec20:sms-arrived', listener);
  },
  // ec20:notification-click（P1-U2）：Windows 通知点击兜底。Toast 可能不派发
  // action/reply，主进程在 click 回调里已聚焦窗口并广播 {kind,number,displayName}；
  // 渲染层据此开 EC20 dock（来电横幅/短信预填），绝不自动接听。返回反订阅函数。
  onEc20NotificationClick: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('ec20:notification-click', listener);
    return () => ipcRenderer.removeListener('ec20:notification-click', listener);
  },
  // ⑤a 转发规则域（array⇄JSON 转换唯一出处 = src/ruleService.ts，store 边界只做逗号串⇄array）
  ruleList: () => ipcRenderer.invoke('rule:list'),
  ruleAdd: (rule) => ipcRenderer.invoke('rule:add', rule),
  ruleUpdate: (input) => ipcRenderer.invoke('rule:update', input),
  ruleDelete: (input) => ipcRenderer.invoke('rule:delete', input),

  // Device names
  // ⑤ parity 取证定夺（2026-09-19）：setDeviceName / getAllDeviceNames 零消费取证**未通过**
  // （iOS udid 无 canonical 族，stores/iosImport.ts:285/:302 经 IosBridge 活消费，
  // ⑤b 偏差 2 有据例外）→ 两桥保留 @deprecated，不删。
  /** @deprecated 旧通道桥（⑤a）：新代码用 deviceSetDisplayName（canonical 域） */
  setDeviceName: (serial, displayName) => ipcRenderer.invoke('setDeviceName', serial, displayName),
  /** @deprecated 旧通道桥（⑤a）：别名展示读口 = deviceList 行内 label（canonical 域） */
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
  // ⑤ parity 取证定夺（2026-09-19）：testLocalNotification / testWecomWebhook / testTelegram /
  // testCourtDownload（设置页测试按钮，stores/settingsForms.ts 活消费）与 getNtpTime
  // （App.vue 活消费，无 domain:action 替代通道）均保留，不删。
  testLocalNotification: () => ipcRenderer.invoke('testLocalNotification'),
  getNtpTime: () => ipcRenderer.invoke('getNtpTime'),
  testWecomWebhook: (url) => ipcRenderer.invoke('testWecomWebhook', url),
  testTelegram: (botToken, chatId) => ipcRenderer.invoke('testTelegram', botToken, chatId),

  // Historical sync
  // ⑤ parity 收口（2026-09-19）：旧桥 startSync / cancelSync 随通道整链删除
  // （唯一出口 = 上方 deviceSyncStart / deviceSyncCancel）。
  // T1：target = canonicalId（物理设备）| legacy 裸 serial；主进程 resolveSyncMonitor
  // 双支持，渲染层进度键统一为 canonicalId || serial。
  // ⑤a：sync 三事件（onSyncProgress/Completed/Error）频道名与 payload 不变（不变量 7）。

  // Court PDF documents
  // ③b parity 摘除（2026-09-18）：旧读/写桥（getCourtDocuments/Count/Groups/ByCaseNumber/
  // search…、updateCourtDocumentCaseNumber、autoArchiveCourtDocument、legal 写族五桥）已删；
  // 文书读写唯一出口是 documents:* 桥（stores/documents）。
  // 保留的例外：verifyCourtDocumentPaths（documents store 校验位置）、getSubpoenaDocumentsByCaseNumber
  // （App 传票缓存）、getCourtDocumentsBySms/getCourtDocCountsBySms（短信侧，④ 迁移）。
  verifyCourtDocumentPaths: () => ipcRenderer.invoke('verifyCourtDocumentPaths'),
  repairMissingCourtDocuments: () => ipcRenderer.invoke('repairMissingCourtDocuments'),
  onRepairProgress: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('repair-progress', handler);
    return () => ipcRenderer.removeListener('repair-progress', handler);
  },
  getSubpoenaDocumentsByCaseNumber: (caseNumber, limit) => ipcRenderer.invoke('getSubpoenaDocumentsByCaseNumber', caseNumber, limit),
  getAllCaseNumbers: (limit) => ipcRenderer.invoke('getAllCaseNumbers', limit),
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
  // ⑤ parity 取证定夺（2026-09-19）：pushCourtHearingToWecom 渲染层活消费（App.vue）保留；
  // 旧桥 pushAllHearingsToWecom（K 裁决）零消费取证通过，随通道整链删除（唯一出口 = hearingPushNow）。
  pushCourtHearingToWecom: (hearingData) => ipcRenderer.invoke('pushCourtHearingToWecom', hearingData),
  // ⑤a（K 裁决）：「立即同步全部开庭到企微」——envelope {ok,pushed}|{ok:false,error,pushed}
  hearingPushNow: () => ipcRenderer.invoke('hearing:pushNow'),

  // Manual legal document upload (法律文书模块)
  // ③b parity 摘除（2026-09-18）：legal 写族五旧桥（pickLegalDocFiles/uploadLegalDocuments/
  // deleteLegalDocument/updateLegalDocument/refreshLegalDocumentCaseNumber）已删，
  // 新桥见下方 documents:* 区段。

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
  // ③b：caseList 桥随旧 case:list 通道摘除（录音域已换源 caseListV2），见 main.js 注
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
  // ④a 号码身份批量反查（通信组身份卡）：input { numbers: string[] } → { rows } | { error }
  caseNumberIdentity: (input) => ipcRenderer.invoke('case:numberIdentity', input),
  // ⑩c-1 号码级法院绑定（设计 §5.3 态 2）：input { courtId, number } → { ok, changed } | { ok:false, error }
  caseCourtNumberBind: (input) => ipcRenderer.invoke('case:courtNumberBind', input),
  caseCourtNumberUnbind: (input) => ipcRenderer.invoke('case:courtNumberUnbind', input),
  partySave: (input) => ipcRenderer.invoke('party:save', input),
  partyList: (opts) => ipcRenderer.invoke('party:list', opts),
  partyVerify: (input) => ipcRenderer.invoke('party:verify', input),
  partyMerge: (input) => ipcRenderer.invoke('party:merge', input),
  partyContactAdd: (input) => ipcRenderer.invoke('party:contactAdd', input),
  partyContactRevoke: (input) => ipcRenderer.invoke('party:contactRevoke', input),
  courtList: (opts) => ipcRenderer.invoke('court:list', opts),
  courtSave: (input) => ipcRenderer.invoke('court:save', input),
  courtAliasAdd: (input) => ipcRenderer.invoke('court:aliasAdd', input),
  // D14-4B 法院电话 CRUD（手动增改删）：list 回 CourtNumberRow[]，其余回 { success, id?, error? }
  courtListPhones: (courtId) => ipcRenderer.invoke('court:listPhones', courtId),
  courtAddPhone: (input) => ipcRenderer.invoke('court:addPhone', input),
  courtUpdatePhone: (phoneId, updates) => ipcRenderer.invoke('court:updatePhone', phoneId, updates),
  courtDeletePhone: (phoneId) => ipcRenderer.invoke('court:deletePhone', phoneId),
  // 2026-12-01 法院签收回执卡：手动补签（input {url}）→ {ok,status,verify,message,sdbh?}。
  // 仅支持 wssd 送达链接；dxqm/未知链接在主进程返回明确错误，绝不调用写端点。
  courtReceiptSend: (input) => ipcRenderer.invoke('court:receiptSend', input),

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
  // 任务 D（IPC 投影裁剪）：列表通道已裁掉 ocr_text，全文按需读这里（null＝行不存在）
  documentsGetOcrText: (id) => ipcRenderer.invoke('documents:getOcrText', id),
  // main 线收尾卡③：按案号分组汇总（documents:groups；组内行读仍走 documentsQuery）
  documentsGroups: (opts) => ipcRenderer.invoke('documents:groups', opts),
  documentsSmsCounts: (smsIds) => ipcRenderer.invoke('documents:smsCounts', { smsIds }),
  documentsUpload: (items) => ipcRenderer.invoke('documents:upload', items),
  documentsDelete: (id, removeFile) => ipcRenderer.invoke('documents:delete', id, removeFile),
  documentsUpdate: (id, fields) => ipcRenderer.invoke('documents:update', id, fields),
  documentsRefreshCaseNumber: (id) => ipcRenderer.invoke('documents:refreshCaseNumber', id),
  documentsAutoArchive: (docId, pdfPath) => ipcRenderer.invoke('documents:autoArchive', docId, pdfPath),
  documentsAssign: (docId, caseNumber) => ipcRenderer.invoke('documents:assign', docId, caseNumber),
  documentsPickFiles: () => ipcRenderer.invoke('documents:pickFiles'),
  // D14-2：手动触发 OCR 全量文本提取（自动触发在文书入库路径，无需渲染层参与）
  documentsOcrFullText: (docId) => ipcRenderer.invoke('documents:ocrFullText', docId),
  // D14-3：手动触发法院电话提取（自动触发在 OCR 成功分支之后）
  documentsExtractPhones: (docId) => ipcRenderer.invoke('documents:extractPhones', docId),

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
  // 任务 D（IPC 投影裁剪）：列表已裁掉 asr_text/asr_dialogue_json/summary_text，按需读全文
  callAudioGetAsrText: (id) => ipcRenderer.invoke('callAudio:getAsrText', id),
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
  callAudioSaveTranscript: (id, format) => ipcRenderer.invoke('callAudio:saveTranscript', id, format),
  callAudioRetrySummary: (id) => ipcRenderer.invoke('callAudio:retrySummary', id),
  // D9-1：纪要手动编辑（不经 LLM，保存后立即生效；成败以 {ok,error} 信封回）
  updateSummaryText: (id, text) => ipcRenderer.invoke('summary:update', id, text),
  // D9-2：按指令调整纪要（一次 LLM 校订；后端 await 完整请求后才回 {ok,error}）
  refineSummary: (id, instruction) => ipcRenderer.invoke('summary:refine', id, instruction),
  // M1（2026-11-12）MIUI 系统录音导入：手动扫描 / 每设备状态回显。入参 {serial}；信封契约见 types.d.ts
  callAudioMiuiScanNow: (input) => ipcRenderer.invoke('callAudio:miuiScanNow', input),
  callAudioMiuiImportState: (input) => ipcRenderer.invoke('callAudio:miuiImportState', input),
  // L-C（2026-11-13）MIUI 导入总开关写入。入参 {enabled:boolean}；{ok,enabled?,error?} 信封
  callAudioMiuiSetEnabled: (input) => ipcRenderer.invoke('callAudio:miuiSetEnabled', input),
  // D15-2：关联引擎（法院电话 → 案件）。批量匹配/查建议/人工确认三通道。
  // 批量匹配耗尽一次 LLM 预算：opts.force=true 才重算已关联行（缺省幂等跳过）。
  callAudioMatchCourtPhones: (opts) => ipcRenderer.invoke('callAudio:matchCourtPhones', opts),
  callAudioGetMatchSuggestion: (recordingId) => ipcRenderer.invoke('callAudio:getMatchSuggestion', recordingId),
  callAudioConfirmMatch: (recordingId, caseId) => ipcRenderer.invoke('callAudio:confirmMatch', recordingId, caseId),
  // ⑩-0A：每设备录音开关（canonicalId 入，active serial 由主进程边界解析；R4）
  callAudioSetDeviceEnabled: (input) => ipcRenderer.invoke('callAudio:setDeviceEnabled', input),
  // P1 设备自适应：每设备录音档案（canonicalId 维；写侧主进程过归一闸，脏形状拒存）
  callAudioGetDeviceProfile: (canonicalId) => ipcRenderer.invoke('callAudio:getDeviceProfile', { canonicalId }),
  callAudioSetDeviceProfile: (profile) => ipcRenderer.invoke('callAudio:setDeviceProfile', profile),
  callAudioListDeviceProfiles: () => ipcRenderer.invoke('callAudio:listDeviceProfiles'),
  // P3 设备自适应：校准探针（复用 testCapture 测量）+ arm 暂停（内存态）+ 收口落库
  callAudioPauseArm: (serial) => ipcRenderer.invoke('callAudio:pauseArm', serial),
  callAudioResumeArm: (serial) => ipcRenderer.invoke('callAudio:resumeArm', serial),
  callAudioRunStaticProbe: (input) => ipcRenderer.invoke('callAudio:runStaticProbe', input),
  callAudioRunDryRunProbe: (input) => ipcRenderer.invoke('callAudio:runDryRunProbe', input),
  callAudioRunCallProbe: (input) => ipcRenderer.invoke('callAudio:runCallProbe', input),
  callAudioFinishCalibration: (input) => ipcRenderer.invoke('callAudio:finishCalibration', input),
  callAudioCancelCalibration: (canonicalId) => ipcRenderer.invoke('callAudio:cancelCalibration', { canonicalId }),
  // 录制中 / 已封存 / 转写进度 / 失败 都走这一条事件；返回反订阅函数避免监听器堆积
  onCallRecordingEvent: (callback) => {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('call-recording-event', listener);
    return () => ipcRenderer.removeListener('call-recording-event', listener);
  },
});
