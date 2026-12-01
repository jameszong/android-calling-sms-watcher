import { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, dialog, powerMonitor } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import dgram from 'node:dgram';
import started from 'electron-squirrel-startup';
// ⑤ parity：getAdbDevices 随旧 getDevices 通道摘除（device:list / device:refresh 走 registryHost 读口）。
import { runAdbCommand, pairDevice, connectDevice, disconnectDevice, getDevicePhoneNumber, getDevicePhoneNumbers } from './adb.js';
import { DeviceMonitorManager } from './deviceMonitor.js';
// L-A（老机型兼容，2026-11-12）：设备能力探测与共享缓存接线。判定/模型在 deviceCompat.ts、
// IO 在 deviceCompatProbe.ts、缓存在 deviceCompatCache.ts，本文件只做注入与 IPC 注册（第 5 条纪律）。
import { probeDeviceCapabilities, makeRunAdbProbeAdapter } from './deviceCompatProbe';
// B2（老机型兼容，2026-11-13）：辅助 APK 读取端口（纯接线：绑定同一 runAdb 适配器，
// 零逻辑；判定/分页/解析全在 src/helper/helperClient.ts 与 deviceCompat.ts）
import {
  queryHelperSms,
  queryHelperCalls,
  queryHelperSmsMaxId,
  queryHelperCallsMaxId,
} from './helper/helperClient';
// B5（老机型兼容，2026-11-13）：辅助 APK 初始化能力（检测/安装/打开授权页）。
// IO/判定全在 src/helper/helperInstaller.ts，本文件只做 host 接线 + IPC 薄转发。
import {
  initHelperInstaller,
  helperApkInfo,
  installHelper,
  openHelperSettings,
} from './helper/helperInstaller';
import { getSharedCompatCache } from './deviceCompatCache';
import { IosImporter, scanBackupDevices, verifyBackup, defaultBackupRoots, encryptPassword, decryptPassword } from './iosImporter.js';
// T17③a：court_documents 行读族（getCourtDocuments/ByCaseNumber/search/BySubpoena/BySms/Count）
// 已改由 src/db/documentService.queryDocuments/countDocuments 唯一出口薄转发，database.js 侧
// 同名查询函数留作存量导出不再被本文件引用（与 T8 的 *BySource 留待后续卡收编同模式）。
import { initDb, runPostSchemaMigrations, getSetting, setSetting, getAllSettings, addCall, addSms, getSmsGroups, getSmsGroupsCount, getSmsByNumber, searchSms, pinSmsNumber, unpinSmsNumber, getMms, querySms, queryCalls, queryMms, queryMmsAttachments, addRule, updateRule, deleteRule, getRules, addCourtDocument, verifyAndRepairCourtDocumentPaths, getMissingCourtDocuments, getAllCaseNumbers, updateCourtDocumentCaseNumber, getCourtDocCountsBySms, addCourtHearing, updateCourtHearing, deleteCourtHearing, getCourtHearings, getCourtHearingsCount, getCourtHearingsByMonth, getUpcomingHearings, getIosDevices, deleteIosDevice } from './database.js';
import { pushNotification, forwardSmsViaRules, sendWecomWebhook, sendTelegramMessage, showLocalNotification, markCallAsRead, markSmsAsRead, pushHearingToWecom, isSmartSheetConfigured } from './pusher.js';
// EC20 虚拟设备 P1-S1（2026-11-23）：进程内串口服务（发现/初始化/10s 刷新/needs-reinit 重连）。
// 本文件只做「随 app 生命周期启停 + IPC 薄转发」；状态机/串口/持久化全在 src/ec20/。
// 硬边界：不 import adb/deviceMonitor/syncManager/callAudioService/scrcpyRunner；
// 无独立进程、无守护进程、不写 devices/device_names。
import { createEc20Service, ec20DeviceListEnvelope, ec20SetRecordingEnabledEnvelope } from './ec20/service';
import { createSmsInboundController } from './ec20/smsInbound';
import {
  createEc20OutboxStoreAdapter,
  createSmsOutboundController,
  createSmsSendFailureResult,
} from './ec20/smsOutbound';
import { ec20StoppedStatus } from './ec20/status';
// 2026-11-25：设备管理「连接开关」——全部停用则 boot 不启动服务；掩码目标解析与
// 通话中拒停用判定全在 enableControl.ts（本文件只做 store/服务编排，零内存过滤）。
import { checkEc20DisableAllowed, checkEc20DisableTarget, resolveEc20EnableTarget } from './ec20/enableControl';
import { decideEc20ServiceBoot } from './ec20/bootPolicy';
import { armEc20WindowShowFallback } from './ec20/windowFallback';
import { listEc20Devices, setEc20Enabled } from './ec20/store';
// P1-U2：宿主音频端点只读枚举（ec20:audioDevices）与 Windows 通知点击兜底载荷。
// 枚举一律经 decibri 惰性适配器（不开流）；本文件只注册/转发，无设备逻辑。
import { listEc20AudioDevices } from './ec20/audioDevices';
import { buildEc20NotificationClickPayload } from './ec20/notificationClick';
// A1（2026-11-25）：EC20 音频设置/测试（试麦/试听）。测试器只做宿主耳机端点的
// 短时采集/测试音，不落业务录音；EC20 UAC 拒绝名单来自只读注册表快照。
import {
  EC20_AUDIO_TEST_LEVEL_CHANNEL,
  createEc20AudioTester,
} from './ec20/audioTest';
import {
  collectEc20UacGuids,
  readWindowsAudioRegistryRaw,
} from './ec20/registrySnapshot';
// P1-S3a：EC20 通话/四路音频/录音后端。SQL 只经 store 适配器，ATD/ATA/QPCMV 全在控制器；
// 主进程只做「装配 + IPC 薄转发」，不写 UI、不拼 AT 命令。
import {
  createEc20CallController,
  createEc20CallRecordingIo,
  createEc20CallRecordingStoreAdapter,
  createEc20CallStoreAdapter,
} from './ec20/callController';
import { ec20CallFailure, ec20CallIdleState } from './ec20/callTypes';
// P1-4：EC20 崩溃对账（非终态 calls + capturing 录音自行认领；先于 callAudioService.boot）。
import { reconcileEc20CrashState } from './ec20/reconcile';
// 通话录音（2026-09-11）：业务逻辑全在 src/callAudio/*，本文件只做「注册 IPC + 转发生命周期」。
// 设备身份归一（T4，M1）：registry 宿主（识别轮询/事件转发/选路）。
// E1（2026-11-16，默认开监控）：D6「仅识别不自动监控」已废止——registry 只出事件，
// 是否自动 startMonitoring 由下方 autoMonitorPolicy 纯函数按「默认开 + 用户抑制」裁定，
// registryHost 自身仍不做任何监控动作（职责单一保持）。
import {
  initRegistryHost,
  bindRendererEmitter,
  shutdownRegistryHost,
  getPhysicalDevices,
  refreshDevices,
  setRoutePreference as setDeviceRoutePreference,
  resolveActiveTransport,
  isKnownCanonicalId,
  onRegistryEvent,
  // T2-adb-rescan：ADB server 治理（启动接管/rescan 原语/UI 诊断）
  manualRescanAdb,
  getAdbDiagnostic,
  ADB_SERVER_OWNED_SETTING_KEY,
  isAdbServerOwnedByApp,
} from './deviceIdentity/registryHost';
// T4-quit-cleanup：退出受控 adb 收尾（纯决策 + 一次性闩执行器，单测零进程）。
import { KILL_SERVER_TIMEOUT_SEC } from './deviceIdentity/adbServerControl';
import { createQuitAdbCleanup } from './deviceIdentity/quitCleanup';
// T4 r2：僵尸监控回收判定（零依赖纯函数，.js 接线只转发）。
// T5b2：reconcile 只喂 legacy 裸 serial 监控（canonical 实例无通道时自暂停保活，
// 不再需要也不应被回收），monitoredSerialsForCanonical 随之退役。
import { staleMonitoredSerials } from './deviceIdentity/monitorBinding';
// T5-sync-relax：startSync 决策流纯函数（无监控自动代开 + 通道等待预算，假件可测）。
import { runManualSync } from './syncStartFlow';
import * as deviceRepository from './deviceIdentity/deviceRepository';
// 2026-12-01 法院签收回执卡：本机号码解析唯一出处（纯函数）+ canonical 形态判定。
import { isCanonicalId } from './deviceIdentity/identity';
import { looksLikeMobile } from './phoneNumber';
// 2026-12-01 法院签收回执 v2（A1）：双号候选清洗/去重/上限 2 的唯一纯函数出处。
import { collectOwnPhoneNumbers } from './devicePhoneNumbers';
// T11-D：推送/toast 展示文本的别名单一出处（null ⇒ 调用方退 serial）。
// T9a：getAllDeviceNames IPC 读侧收敛到 resolveAllDeviceLabels（同模块同链条）。
import { resolveDeviceLabel, resolveAllDeviceLabels } from './deviceIdentity/deviceLabels';
// T10 settings 单一出口：court_download_dir 解析 / settings:get masked 快照 / 视觉模型
// apiConfig 组装。实现在 settingsService.ts；本文件只做一次性 DI 接线（同 quitCleanup 口径）。
// ⑤a 收编 saveSettingsKv（settings:save 白名单校验 + 逐键写入唯一实现体）。
import { initSettingsService, resolveCourtDownloadDir, loadVisionApiConfig, readSettingsMasked, saveSettingsKv } from './settingsService';
// ⑤a 后端契约（任务书 §4）：转发规则 service（wecom_users array⇄JSON 唯一出处）与
// 开庭提醒 08:30 轮询（触发时刻/幂等账口径唯一出处）。实现全在 .ts，本文件只做接线+注册。
import { initRuleService, listRules, addRuleSafe, updateRuleSafe, deleteRuleSafe } from './ruleService';
import { initHearingReminder, startHearingReminder, stopHearingReminder } from './hearingReminder';
// 本地媒体协议化（2026-09-22）：录音/彩信附件不走 file://（dev 模式被 Chromium 跨源静默拦截），
// 统一 appmedia://<kind>/<id>。实现在 mediaProtocol.ts，本文件只做两处接线（ready 前注册
// 特权 scheme、ready 后挂 handler），零逻辑。
import { registerAppMediaScheme, setupAppMediaProtocol } from './mediaProtocol';
// E1（2026-11-16，默认开监控）：判定唯一出处在 deviceIdentity/autoMonitorPolicy.ts，
// 本文件只做「事件/枚举 → decideAutoMonitor → startMonitoringInternal」薄转发；
// 抑制集合的迁移规则（stop 加入 / manualStart|offline 移除）也收在该模块。
import { decideAutoMonitor, nextSuppressed } from './deviceIdentity/autoMonitorPolicy';

import {
  getCallAudio, bootCallAudio, shutdownCallAudio, primeOwnNumber,
  callAudioState, callAudioList, callAudioGet, callAudioGetAsrText, callAudioConfirm, callAudioAssignCase,
  callAudioTranscribe, callAudioDelete, callAudioRelink, callAudioSetNumber,
  callAudioStats, callAudioReadSettings,
  callAudioWriteSettings, callAudioOpen, callAudioTestCapture,
  callAudioMirrorStart, callAudioMirrorStop, callAudioUntrackDevice,
  callAudioSetDeviceEnabled,
  callAudioGetDeviceProfile, callAudioSetDeviceProfile, callAudioListDeviceProfiles,
  callAudioPauseArm, callAudioResumeArm,
  callAudioRunStaticProbe, callAudioRunDryRunProbe, callAudioRunCallProbe,
  callAudioFinishCalibration, callAudioCancelCalibration,
  callAudioSaveTranscript, callAudioRetrySummary, callAudioRefineSummary,
  callAudioMiuiScanNow, callAudioMiuiImportState, callAudioMiuiSetEnabled, callAudioMiuiScheduleScan,
} from './callAudio/bootstrap';

/** 注入给接线层的一行式适配器（纯转发，不含逻辑） */
const callAudioHost = {
  // T11-D/T9a：resolveDeviceLabel 兜底链 display_name → 型号 → 旧 device_names 表
  // （旧表唯一读方即第三级）；null 语义与原 database.getDeviceName 一致
  // （bootstrap.ts 调用方对 null 已有退 serial 兜底）。
  deviceName: (serial) => resolveDeviceLabel(serial),
  ownNumber: (serial) => getDevicePhoneNumber(serial),
};

// T10：settingsService 接线（纯转发，不含逻辑）。各消费函数在调用期才取值，
// 早于 app.whenReady 也安全；getSetting/getAllSettings 的实现仍在 database.js。
initSettingsService({
  getSetting,
  getAllSettings,
  userDataDir: () => app.getPath('userData'),
  // ⑤a：settings:save 写键实现接线（白名单校验在 settingsService 内，本处只转发）
  setSetting,
});

// ⑤a：ruleService 接线（database.js 既有四函数原样注入；array⇄JSON 转换唯一出处在 service 内）。
initRuleService({ getRules, addRule, updateRule, deleteRule });

// ⑤a：开庭提醒接线（J 裁决）。推送复用 pusher 的智能表格逐条推送；查当月开庭复用
// database.getCourtHearingsByMonth（SELECT * 出处守卫 T12-D 钉死只在 database.js）。
initHearingReminder({
  getSetting,
  setSetting,
  getHearingsByMonth: (year, month) => getCourtHearingsByMonth(year, month),
  pushHearing: (hearing) => pushHearingToWecom(hearing),
  log: (msg) => console.log(msg),
});

// 媒体协议：registerSchemesAsPrivileged 硬性要求在 app ready 之前（模块顶层即满足）。
registerAppMediaScheme();

// CRITICAL: Set App User Model ID for Windows notifications
// Without this, Windows won't know which app the notification belongs to
// and may suppress it or show it as a generic/unidentified notification.
if (process.platform === 'win32') {
  app.setAppUserModelId('com.zongxin.android-phone-monitor');
}

// 单实例：双开会并发写同一 sqlite，触发 SQLITE_BUSY 让迁移静默失败
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

// Global device monitor manager
const monitorManager = new DeviceMonitorManager();
let mainWindow = null;
let tray = null;

/**
 * 延迟服务批（任务 F）：1s 后再初始化设备识别 / 托盘 / 开庭提醒。
 * 取值理由：晚于首屏 bundle 的主要解析阶段（实测窗口 ready-to-show 在 300–800ms 内），
 * 又必须早于用户对设备区做出操作（无人会在 1s 内点「刷新识别」）。
 * 若真出现提前点击，device:* 通道会 await whenDeferredServicesReady() 等它就绪，
 * 不会返回「尚未初始化」的假故障。
 */
const DEFERRED_SERVICES_DELAY_MS = 1000;
let deferredServicesTimer = null;
let deferredServicesDone = false;
const deferredServicesWaiters = [];

/**
 * 渲染层转发器（主进程 → 窗口的唯一出口）。
 *
 * 任务 F（2026-10-24）新增的原因：窗口创建已提前到 initDb 之前，而设备注册中心
 * （initRegistryHost）改到延迟批里初始化。registryHost 的 `emit` 语义是
 * `initRegistryHost(emitToRenderer)` **无条件覆盖**（`emit = emitToRenderer ?? null`），
 * 若延迟批仍按旧写法传 `undefined`，会把 createWindow 里 bindRendererEmitter 装好的
 * 转发器清成 null ⇒ registry 事件全部不再到渲染层（设备列表静止刷新）。
 * 统一传本函数（调用期取窗口，天然支持窗口重建/销毁）。
 */
const sendToRenderer = (channel, payload) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
};

// Handle creating/removing shortcuts on Windows when installing/uninstalling.
if (started) {
  app.quit();
}

/** 主窗口与 EC20 独立窗口共用的 Vite dev 地址（打包态不用；唯一出处防两窗漂移）。 */
function mainRendererDevUrl() {
  return typeof MAIN_WINDOW_VITE_DEV_SERVER_URL !== 'undefined'
    ? MAIN_WINDOW_VITE_DEV_SERVER_URL
    : 'http://localhost:5173';
}

const createWindow = () => {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    // QW-5：先构造不可见窗口，等渲染层首帧就绪再 show，消除 initDb 期间的白屏。
    show: false,
    backgroundColor: '#f5f6f8',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // QW-5：正常路径——渲染层首帧就绪即显示。
  mainWindow.once('ready-to-show', () => mainWindow.show());
  // QW-5 兜底——若 ready-to-show 因加载异常永不触发，超时后仍要出窗口
  //（否则打包后表现为“进程驻留但没界面”）。
  // 任务 F（2026-10-24）：800ms → 3000ms。窗口创建已提到 initDb 之前，首帧要等
  // 渲染进程加载完主 bundle（产物 1.1 MB，冷盘首次读取更慢）；800ms 会在不少机器上
  // 先于首次绘制触发，把「隐藏等首帧」退化成「显示一片纯底色」。3s 仍是硬上限，
  // 超时即强制显示——失败可见性优先于观感。
  setTimeout(() => {
    if (mainWindow && !mainWindow.isVisible()) mainWindow.show();
  }, 3000);

  if (!app.isPackaged) {
    // Dev mode: load from Vite dev server
    mainWindow.loadURL(mainRendererDevUrl());
  } else {
    // Production: load renderer from disk
    mainWindow.loadFile(path.join(__dirname, '../../renderer/main_window/index.html'));
  }

  mainWindow.on('close', (e) => {
    if (tray) {
      e.preventDefault();
      mainWindow.hide();

      // Show system tray notification that app is still running (matching reference behavior)
      showLocalNotification(
        'Phone Monitor 仍在运行',
        '已隐藏到系统托盘，双击图标可重新打开主界面。'
      );
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    // 2026-11-25：主窗口销毁 ⇒ 依赖它的 EC20 独立窗口一并关闭（幂等）。
    closeEc20Window();
  });

  // T4：registry 事件经 webContents 转发渲染层（窗口重建后重新绑定）。
  // 任务 F：改用共享转发器（同一实现，供延迟初始化的 initRegistryHost 复用）。
  bindRendererEmitter(sendToRenderer);

  // The window can be hidden in the tray for a long time. Notify the renderer
  // every time it is shown so dashboard data is refreshed from the database.
  mainWindow.on('show', () => {
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send('window-shown');
    }
  });
};

const getAppIcon = () => {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'app-icon.ico');
  }
  // plugin-vite 开发态主进程运行于 .vite/build/（__dirname=build 目录），
  // 旧 '../app-icon.ico' 解析到 .vite/app-icon.ico（不存在）→ 空图托盘不可见；
  // 候选级联覆盖 build 目录布局与未打包 src/ 布局（先近后远，命中即返）。
  const candidates = [
    path.join(__dirname, 'app-icon.ico'),
    path.join(__dirname, '../app-icon.ico'),
    path.join(__dirname, '../../app-icon.ico'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[2];
};

const createTray = () => {
  // Use the app icon for the tray
  const iconPath = getAppIcon();
  const icon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
  if (icon.isEmpty()) console.warn(`[Tray] 图标加载失败: ${iconPath}`);
  tray = new Tray(icon);
  tray.setToolTip('Android Phone Monitor');
  const contextMenu = Menu.buildFromTemplate([
    { label: '\u663e\u793a\u7a97\u53e3', click: () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } } },
    { type: 'separator' },
    { label: '\u9000\u51fa', click: () => { tray = null; app.quit(); } }
  ]);
  tray.setContextMenu(contextMenu);
  tray.on('double-click', () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } });
};

// ---- NTP time sync (写死东八区由渲染端处理) ----
const NTP_SERVERS = ['ntp.aliyun.com', 'time.windows.com', 'ntp.tencent.com'];

function ntpRequest(server) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const timer = setTimeout(() => {
      try { socket.close(); } catch (_) { /* ignore */ }
      resolve(null);
    }, 3000);
    socket.on('error', () => {
      clearTimeout(timer);
      try { socket.close(); } catch (_) { /* ignore */ }
      resolve(null);
    });
    socket.on('message', (msg) => {
      clearTimeout(timer);
      try {
        socket.close();
        // NTP transmit timestamp: bytes 40-43 (seconds since 1900-01-01), 44-47 fraction
        const seconds = msg.readUInt32BE(40);
        const fraction = msg.readUInt32BE(44);
        const epochMs = (seconds - 2208988800) * 1000 + (fraction / 4294967296) * 1000;
        resolve(epochMs);
      } catch (_) {
        resolve(null);
      }
    });
    const buf = Buffer.alloc(48);
    buf[0] = 0x1b; // LI=0, VN=3, Mode=3 (client request)
    socket.send(buf, 0, 48, 123, server);
  });
}

async function getNtpTime() {
  for (const server of NTP_SERVERS) {
    const epochMs = await ntpRequest(server);
    if (epochMs) {
      return { epochMs: Math.round(epochMs), source: 'ntp', server };
    }
  }
  return { epochMs: Date.now(), source: 'local', server: null };
}

/**
 * 非关键服务的延迟初始化（任务 F，2026-10-24）。
 *
 * 判据：**会不会影响「首屏可见 + 首屏数据」**。
 *  · 保持同步（createWindow 之前/紧随其后）：setupAppMediaProtocol（协议 handler 必须在
 *    任何媒体请求之前）、initDb（所有 IPC 都读库；且它同步占住事件循环期间不会有
 *    handler 抢跑，是「DB 未就绪被读到」的唯一可靠屏障）。
 *  · 进本批（延迟 1s）：
 *      - initRegistryHost + onRegistryEvent：同步段很轻，但它会立刻 spawn `adb start-server`
 *        （10s 预算）并发起首帧发现 tick；这批子进程拉起与首屏 bundle 加载抢 CPU/IO，
 *        而首屏设备区在渲染层首次 device:list 之前并不需要它。
 *      - startHearingReminder：只注册一个 60s 间隔定时器，首帧触发在 60s 后。
 *  · **createTray 不进本批**（与派单原稿的差别，理由）：窗口的 close 事件按
 *    「tray 存在 ⇒ 隐藏到托盘」判定；托盘若也延迟，用户在首个 1s 内点关闭会直接退出
 *    应用（旧行为是隐藏）。托盘创建只是读一个 165 KB 图标 + 建菜单，代价远小于
 *    这条语义回归，故保持同步。
 *
 * 推迟的代价必须为零：
 *  · 渲染层 App.vue onMounted 立刻调 deviceList/deviceAdbStatus → 若此时 registry 还是
 *    null，registryHost 会返回 `{ok:false, error:'registry 尚未初始化'}`，DeviceListPanel
 *    会把这条内部错误当告警条弹给用户（假故障）。故 device:* 读通道统一先 await
 *    whenDeferredServicesReady()（见其上方注释），对渲染层完全透明。
 *  · 初始化全程 try/catch：任何一步失败只 log，绝不阻断已可见的窗口。
 */
function scheduleDeferredServices() {
  // 必须在 initDb() 之后调用（registry 首帧 tick 会写 devices/device_transports，
  // persistOwnership 走 setSetting）。
  deferredServicesTimer = setTimeout(() => {
    try {
      // T4（D6→E1 演进）：身份识别轮询（5s）只识别折叠；E1（2026-11-16）起
      // 默认开监控改为「registry 出事件 → autoMonitorPolicy 判定 → startMonitoringInternal」，
      // 旧「绝不自动 startMonitoring」口径作废（保留本注释作历史留痕）。
      // T2-adb-rescan：注入 ADB server 治理适配器——
      //  · persistOwnership：「server 由本应用拉起」归属落盘（T4 退出受控 kill-server 读）；
      //  · guards：rescan 禁止触发守卫——callAudio 录音活跃（scrcpy 走 adb 通道）
      //    或任一设备 syncAllHistory 进行中（重启 server 会打断同步）。
      initRegistryHost(sendToRenderer, {
        persistOwnership: (owned) => setSetting(ADB_SERVER_OWNED_SETTING_KEY, owned ? '1' : '0'),
        guards: () => {
          let recordingActive = false;
          try {
            const active = callAudioState(callAudioHost).active;
            recordingActive = Array.isArray(active) && active.length > 0;
          } catch {
            // 守卫读取失败按无守卫降级（registryHost 同口径），不阻塞自愈路径
          }
          return { recordingActive, syncActive: monitorManager.isAnySyncRunning() };
        },
      });
      // T4 r2：设备离线 / 上线 / 故障切换后回收旧 serial 上的僵尸监控（不做热迁移）。
      // device-pending（未授权/冲突中）不触发：设备可能本来就在线，误停监控。
      // E1：同一处理器内先 reconcile，再按 autoMonitorPolicy 自动 startMonitoring
      // （默认开；device-pending 永不启动；用户 monitorStop 抑制生效；退出中不启动）。
      onRegistryEvent((event) => {
        if (!event) return;
        if (event.type === 'device-offline' || event.type === 'device-online' || event.type === 'transport-changed') {
          void reconcileStaleMonitors(event.type);
        }
        // E1：默认开监控——device-offline 还要顺带迁移抑制集合（拔插＝默认开恢复）；
        // 其余事件交 decideAutoMonitor 判定（含 pending/重复事件/抑制/退出守卫）。
        if (event.type === 'device-offline') {
          const id = event.canonicalId;
          if (id) autoMonitorSuppressed = nextSuppressed(autoMonitorSuppressed, 'device-offline', id);
          return;
        }
        const decision = decideAutoMonitor({
          kind: event.type,
          canonicalId: event.canonicalId,
          isMonitored: Boolean(event.canonicalId && monitorManager.getPhysicalMonitor(event.canonicalId)),
          suppressed: autoMonitorSuppressed,
          quitting: autoMonitorQuitting,
        });
        if (decision.action === 'start' && event.canonicalId) {
          console.log(`[Monitor] 自动开启监控: ${event.canonicalId}（触发: ${decision.reason === 'boot' ? 'boot' : 'event'}）`);
          try {
            startMonitoringInternal(event.canonicalId);
          } catch (e) {
            console.error(`[Monitor] 自动开启监控失败: ${event.canonicalId}`, e && e.message);
          }
        } else if (decision.action === 'none' && decision.reason === 'suppressed') {
          console.log(`[Monitor] 自动开启监控跳过: ${event.canonicalId}（原因: suppressed，用户已手动停止）`);
        }
      });
    } catch (e) {
      console.error('[Main] 设备识别服务初始化失败:', e && e.message);
    }

    // E1 启动枚举兜底：首帧 device-online 可能早于监听器注册，registryHost 就绪后
    // 对已在线 canonical 各判一次「默认开」。逐台 try/catch，单台失败只记日志。
    try {
      const views = getPhysicalDevices();
      if (views.ok) {
        for (const dev of views.devices) {
          if (!dev || !dev.online || !dev.canonicalId) continue;
          const decision = decideAutoMonitor({
            kind: 'boot',
            canonicalId: dev.canonicalId,
            isMonitored: Boolean(monitorManager.getPhysicalMonitor(dev.canonicalId)),
            suppressed: autoMonitorSuppressed,
            quitting: autoMonitorQuitting,
          });
          if (decision.action === 'start') {
            console.log(`[Monitor] 自动开启监控: ${dev.canonicalId}（触发: boot）`);
            try {
              startMonitoringInternal(dev.canonicalId);
            } catch (e) {
              console.error(`[Monitor] 自动开启监控失败: ${dev.canonicalId}`, e && e.message);
            }
          } else if (decision.action === 'none' && decision.reason === 'suppressed') {
            console.log(`[Monitor] 自动开启监控跳过: ${dev.canonicalId}（原因: suppressed，用户已手动停止）`);
          }
        }
      }
    } catch (e) {
      console.error('[Main] 启动枚举兜底失败:', e && e.message);
    }
    // ⑤a（J 裁决）：开庭提醒 08:30 轮询——触发期才读 settings/开庭表；
    // 开关默认 'false'，未配置即纯空转。before-quit 对称停止（见下方 stopHearingReminder）。
    try {
      startHearingReminder();
    } catch (e) {
      console.error('[Main] 开庭提醒启动失败:', e && e.message);
    }
    deferredServicesDone = true;
    for (const resolve of deferredServicesWaiters.splice(0)) resolve();
  }, DEFERRED_SERVICES_DELAY_MS);
}

/** 等设备注册中心就绪（延迟批落定）。已就绪/从未安排时立即返回。 */
function whenDeferredServicesReady() {
  if (deferredServicesDone || !deferredServicesTimer) return Promise.resolve();
  return new Promise((resolve) => deferredServicesWaiters.push(resolve));
}

app.whenReady().then(() => {
  // protocol.handle 只能在 ready 后注册（与 ready 前的 registerAppMediaScheme 配对）
  setupAppMediaProtocol();
  // ── 启动序列（任务 F，2026-10-24）────────────────────────────────────────
  // 次序硬约束：**窗口创建必须先于 initDb()**。
  //  · initDb 是同步重活（7.2 MB 生产库实测冷启 297 ms / 热启 80 ms）。先 createWindow
  //    让渲染进程立刻开始加载 bundle，与主进程的 DB 初始化**并行**——两段耗时从串联
  //    变重叠（渲染层 bundle 加载才是首屏主要耗时，且它在独立进程里跑）。
  //  · 但 initDb 仍**紧跟** createWindow 同步执行，中间绝不 yield（不改成 setImmediate）：
  //    一旦让出事件循环，渲染层首屏发出的查询就会在 schema 落位前被 handler 处理，
  //    读到半建好的库（真事故形态）。
  //  · 若 initDb 抛错：下方 catch 弹「启动失败」并退出（对话框压在新窗口上，
  //    仍满足打包后「失败必须可见」的既有承诺）。
  createWindow();
  initDb();
  // 托盘必须紧随窗口（close 事件的「隐藏到托盘」语义依赖 tray 已存在，见
  // scheduleDeferredServices 注释）；延迟批只放设备识别与提醒轮询。
  createTray();
  // 非关键服务延迟批（判据见 scheduleDeferredServices 注释）。
  scheduleDeferredServices();
  // EC20 虚拟设备 P1-S1：进程内服务随 app 启动（无独立进程/无 adb）。
  // start() 永不 throw；失败写进 ec20:status 的 state/lastError，绝不阻断应用启动。
  startEc20Service();
  // EC20 P1-2：系统睡眠恢复后 USB/COM 栈可能重建（句柄失效、COM 号变化），
  // 主动重新枚举重连。wake() 契约永不 throw/reject（失败落 status.lastError），
  // 这里的 catch 只是最后一道日志防线（绝不把异常抛回 powerMonitor）。
  powerMonitor.on('resume', () => {
    if (!ec20Service) return;
    void ec20Service.wake().catch((e) => {
      console.warn('[EC20] resume wake failed:', (e && e.message) || e);
    });
  });
  // D11-5: 存量文件迁移——将已分类但未归入归档子目录的文件移动到正确位置。
  // 异步 fire-and-forget，不阻塞启动。
  import('./db/documentService.ts').then(({ migrateFilesToArchiveFolders }) => {
    migrateFilesToArchiveFolders().then(({ moved, skipped, errors }) => {
      if (moved > 0) console.log(`[DB] D11-5 文件归档迁移完成：${moved} 移动, ${skipped} 跳过, ${errors} 错误`);
    }).catch((e) => console.error('[DB] D11-5 迁移失败:', e?.message));
  }).catch(() => {}); // import 失败静默（测试环境可能无 TS loader）

  // 存量迁移（读文件算哈希 + 建案）必须窗口创建之后再跑：
  // 否则老用户升级后首次启动会白屏数秒到数十秒，看起来像应用打不开。
  setTimeout(() => {
    Promise.resolve()
      .then(() => runPostSchemaMigrations())
      .then((report) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          // 迁移摘要随事件下发：打包后无控制台，失败要能在界面上被发现
          mainWindow.webContents.send('cases-changed', report || null);
        }
      })
      .catch((e) => {
        console.error('[DB] post-schema migration failed:', e && e.message);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('cases-changed', {
            errors: [String((e && e.message) || e)],
          });
        }
      });
  }, 1500);

  // 启动时自动校验并修复法院文书文件路径（历史数据清理）
  setTimeout(() => {
    try {
      const result = verifyAndRepairCourtDocumentPaths();
      console.log(`[DocVerify] total=${result.total}, repaired=${result.repaired.length}, missing=${result.missing.length}`);
      if (result.repaired.length > 0) {
        console.log(`[DocVerify] repaired: ${result.repaired.map(r => r.document_name).join(', ')}`);
      }
    } catch (e) {
      console.error('[DocVerify] startup verify failed:', e.message);
    }
  }, 3000);

  // 通话录音启动恢复：遗留 ASR 重排、上次崩溃未封存录音的 WAV 修头、过期原始件清理。
  // 延迟执行，绝不与首屏抢时间；失败必须能在界面上看到（打包后无控制台）。
  setTimeout(() => {
    bootCallAudio(callAudioHost)
      .then((r) => {
        console.log('[CallAudio] boot:', JSON.stringify(r));
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('call-recording-event', { type: 'boot', ...r });
        }
      })
      .catch((e) => {
        console.error('[CallAudio] boot failed:', e && e.message);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('call-recording-event', { type: 'error', error: String((e && e.message) || e) });
        }
      });
  }, 4000);

  // D15-4：存量通话录音↔法院电话关联（用户裁决「存量数据也跑一下」）。
  // 引擎唯一出处 src/callAudio/courtPhoneMatcher.ts；幂等可重跑（已关联行由
  // skipped_linked 跳过，除非 force）。延迟到启动关键任务之后 + 动态 import：
  //  · 不抢首屏时间（同期还有 D11-5 迁移 / post-schema 迁移 / bootCallAudio 在跑）；
  //  · 失败只 log 不阻断启动（匹配是增值能力，不是启动前置）。
  // 刻意不传 config：启动时**只跑第一层（号码匹配，零成本零网络）**，第二层 LLM
  // 由用户手动触发 IPC `callAudio:matchCourtPhones` 时才带 loadVisionApiConfig()
  //（宪法① + 不擅自烧额度；报告里 llm_skipped_no_key=true 即诚实记账，不是失败）。
  setTimeout(() => {
    import('./callAudio/courtPhoneMatcher')
      .then(({ runCourtPhoneMatch }) => runCourtPhoneMatch())
      .then((report) => {
        console.log(
          `[D15-4] 存量关联完成: matched=${report.matched}, ambiguous=${report.ambiguous}, ` +
            `llm_queued=${report.llm_queued}, llm_skipped_no_key=${report.llm_skipped_no_key}, ` +
            `skipped_linked=${report.skipped_linked}${report.error ? `, error=${report.error}` : ''}`,
        );
      })
      .catch((e) => {
        console.error('[D15-4] 存量关联失败:', (e && e.message) || e);
      });
  }, 5000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
}).catch((err) => {
  // 启动失败必须可见：打包后无控制台，initDb 抛错会造成“没窗口但进程驻留”的僵尸态。
  console.error('[Main] startup failed:', err);
  try {
    dialog.showErrorBox('启动失败', String((err && err.message) || err));
  } catch (_) {
    /* dialog 在部分环境下不可用 */
  }
  app.quit();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// T4-quit-cleanup：受控 adb 收尾执行器（决策/预算/闩全在 quitCleanup.ts，可单测）。
// 依赖注入按纪律走既有口径：adb 执行 = adb.js runAdbCommand（命令级 3s 超时 kill、
// 失败 resolve 不 throw）；归属 = 内存标记 ∪ settings 落盘（T2 接管时写入）。
const quitAdbCleanup = createQuitAdbCleanup({
  getMemoryOwned: () => isAdbServerOwnedByApp(),
  readSetting: (key) => getSetting(key),
  killServer: () => runAdbCommand(['kill-server'], { timeout: KILL_SERVER_TIMEOUT_SEC }),
});

let quitCleanupDone = false;
/** EC20 退出收尾硬上限（技术方案 §5-11：≤5s；service.stop 内部预算 4.5s）。 */
const EC20_SHUTDOWN_BUDGET_MS = 5_000;
// E1：默认开监控的两份本进程态——
//  · autoMonitorSuppressed：用户经 device:monitorStop 显式停止的 canonicalId 集；
//    manualStart / device-offline 会移除（规则唯一出处 autoMonitorPolicy.nextSuppressed）。
//  · autoMonitorQuitting：before-quit 置 true 后不再自动 startMonitoring。
let autoMonitorSuppressed = new Set();
let autoMonitorQuitting = false;
app.on('before-quit', async (e) => {
  // Electron 不会 await 异步的 before-quit handler：不 preventDefault 就是在和
  // 进程终止赛跑。Windows 下 scrcpy 子进程不随父进程退出，会留下最长 4 小时
  // 占住手机采集线程的孤儿（导致下次录音被并发策略静音）。
  if (quitCleanupDone) return;
  e.preventDefault();
  quitCleanupDone = true;
  // E1：退出闩——此后 registry 事件/兜底一律不再自动 startMonitoring（防与 adb 收尾赛跑）。
  autoMonitorQuitting = true;
  // 2026-11-25：EC20 独立窗口随应用退出关闭（幂等；主窗口 destroyed 路径也调）。
  closeEc20Window();
  // 任务 F：取消尚未执行的延迟批——否则退出期间可能突然 spawn `adb start-server`、
  // 装托盘、起 60s 定时器，与下方的 adb 收尾/shutdown 赛跑。
  // 同时放行等待中的 device:* 调用方（否则它们的 Promise 永久挂起、渲染层 loading 不落）。
  if (deferredServicesTimer) {
    clearTimeout(deferredServicesTimer);
    deferredServicesTimer = null;
  }
  deferredServicesDone = true;
  for (const resolve of deferredServicesWaiters.splice(0)) resolve();
  monitorManager.stopAll();
  // ⑤a：停开庭提醒轮询（与 whenReady 的 startHearingReminder 对称）
  stopHearingReminder();
  // A1（2026-11-25）：试麦流在退出前尽力释放（不阻塞有界退出；进程退出亦会回收）。
  // 测试音最长 1s 且自动停，无需单独收尾。
  if (ec20AudioTester) {
    void ec20AudioTester.stopMic().catch(() => {});
  }
  // EC20 P1-S1/P1-3：关串口 + 清 10s 刷新/退避定时器（进程内服务，无外部子进程）。
  // 有界收尾：停采→封 WAV→写库→CHUP→QPCMV=0→关串口；与下方 adb 收尾**并行**启动，
  // 不拖慢 ADB 清理；退出前再以 5s 硬上限 await（绝不吊死 before-quit）。
  const ec20Shutdown = stopEc20Service().catch((e) => {
    console.warn('[EC20] shutdown failed:', (e && e.message) || e);
  });
  // T4-quit-cleanup：fork-server 是孤儿进程、退出后 adb.exe 必然残留，但只杀
  // 「归属=本应用拉起」的 server 且 killAdbOnQuit 未关（默认 true）；归属未知
  // （无记录/旧版升级）不杀仅提示；失败/超时只 warn，整体预算 3s 不阻塞退出。
  try {
    const r = await quitAdbCleanup.runOnce();
    if (r.attempted) {
      console.log(`[Main] adb 退出收尾: killed=${r.killed} timedOut=${r.timedOut}`);
    }
  } catch (err) {
    console.warn('[Main] adb 退出收尾异常（忽略，不阻塞退出）:', err && err.message);
  }
  shutdownRegistryHost();
  // 通话录音：未 finalize 的 WAV 会让播放器「不报错也不发声」，退出前必须收尾
  //（见 docs/通话录音实测记录-2026-09-11.md §6）。最多等 8s，不拖慢退出。
  try {
    const r = await Promise.race([
      shutdownCallAudio(),
      new Promise((res) => setTimeout(() => res({ timeout: true }), 8000)),
    ]);
    console.log('[CallAudio] shutdown:', JSON.stringify(r));
  } catch (e) {
    console.error('[CallAudio] shutdown failed:', e && e.message);
  }
  // P1-3：等 EC20 有界收尾（已与上面各收尾并行启动）。5s 硬上限只保退出不被吊死；
  // 超时说明串口/桥异常，service.stop 内部的 4.5s 预算与下次启动对账兜底。
  try {
    const result = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), EC20_SHUTDOWN_BUDGET_MS);
      ec20Shutdown.then(() => {
        clearTimeout(timer);
        resolve('done');
      });
    });
    if (result === 'timeout') {
      console.warn(`[EC20] shutdown 超过 ${EC20_SHUTDOWN_BUDGET_MS}ms，放弃等待（不阻塞退出）`);
    }
  } catch (e) {
    console.warn('[EC20] shutdown await failed:', (e && e.message) || e);
  }
  tray = null;
  // 等异步哈希队列落完再退：否则最后几份文书的 content_hash 为空，
  // 重复推送判定与卷宗去重会静默失效（虽然下次启动可自愈）。
  try {
    const { flushDocumentHashQueue } = await import('./db/documentService');
    await Promise.race([
      flushDocumentHashQueue(),
      new Promise((r) => setTimeout(r, 3000)), // 最多等 3s，不拖慢退出
    ]);
  } catch (e) {
    console.error('[Main] flush hash queue failed:', e && e.message);
  }
  // 等入库富化队列落完：D15 起富化改为异步串行队列（不再占短信处理同步栈），
  // 退出瞬间在途的那几份文书若被丢掉，会缺分类/建案关联（启动回填可自愈，但不该白丢）。
  try {
    const { flushEnrichQueue } = await import('./db/documentService');
    await Promise.race([
      flushEnrichQueue(),
      new Promise((r) => setTimeout(r, 2000)), // 最多等 2s，不拖慢退出
    ]);
  } catch (e) {
    console.error('[Main] flush enrich queue failed:', e && e.message);
  }
  // 不重置 quitCleanupDone：app.quit() 会再触发一次 before-quit，
  // 第二次进入时早退且不再 preventDefault，退出才能正常完成。
  app.quit();
});

// ⑤ parity 收口（2026-09-19）：旧 ADB 操作通道 getDevices / connectDevice / pairDevice /
// disconnectDevice / getDevicePhoneNumber 整链删除（handler + preload 桥 + types.d.ts 成员 +
// LEGACY_WHITELIST 条目；渲染层零消费者，四层取证见 parity 回报单）。读口/操作口唯一
// 出口 = 紧随其后的 device:* 新段。
// ─── ⑤a device:* 新通道（任务书 §4.1；O 裁决：无线连接/配对**成功判定移主进程**，
//     渲染层零字符串嗅探。判定口径逐字移植自 App.vue connectDev/pairAndConnect 旧嗅探：
//     connect ⇒ output 含 'connected' 且不含 'failed'（大小写不敏感）+ success；
//     pair   ⇒ output 含 'Successfully paired' + success。───

function wirelessConnectOutcome(res) {
  const out = String((res && res.output) || '');
  const lowered = out.toLowerCase();
  const ok = Boolean(res && res.success) && lowered.includes('connected') && !lowered.includes('failed');
  return ok ? { ok: true } : { ok: false, error: out.trim() || 'adb connect 失败' };
}

function wirelessPairOutcome(res) {
  const out = String((res && res.output) || '');
  const ok = Boolean(res && res.success) && out.includes('Successfully paired');
  return ok ? { ok: true } : { ok: false, error: out.trim() || 'adb pair 失败' };
}

async function deviceConnectChannel(input) {
  const address = String((input && input.address) || '').trim();
  if (!address) return { ok: false, error: 'address 不能为空' };
  try {
    return wirelessConnectOutcome(await connectDevice(address));
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

async function devicePairChannel(input) {
  const ip = String((input && input.ip) || '').trim();
  const port = String((input && input.port) || '').trim();
  const code = String((input && input.code) || '').trim();
  if (!ip || !port || !code) return { ok: false, error: 'ip/port/code 不能为空' };
  try {
    return wirelessPairOutcome(await pairDevice(ip, port, code));
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

async function deviceDisconnectChannel(input) {
  const target = String((input && input.target) || '').trim();
  if (!target) return { ok: false, error: 'target 不能为空' };
  try {
    const res = await disconnectDevice(target);
    return res && res.success
      ? { ok: true }
      : { ok: false, error: String((res && res.output) || 'adb disconnect 失败').trim() };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

async function devicePhoneNumberChannel(input) {
  const serial = String((input && input.serial) || '').trim();
  if (!serial) return { ok: false, error: 'serial 不能为空' };
  try {
    // adb.getDevicePhoneNumber 取不到时回退返回 serial 本身（现状语义，原样保留）
    return { phone: await getDevicePhoneNumber(serial) };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/**
 * 解析接收设备的本机号码候选（2026-12-01 法院签收回执 v2 / A1；任务书 §3.2）。
 *
 * 顺序（去重保序、最多 2 个）：EC20 status.phone → devices.own_number/own_number2
 * → Android getDevicePhoneNumbers（按 subId 逐卡；为空时回落 getDevicePhoneNumber
 * 的 code1/settings 旧链，兼容老 ROM）→ display_name 仅手机号形态。**全部**经
 * normalizeOwnPhone/collectOwnPhoneNumbers 校验：serial/设备名/座机一律拒绝，
 * 绝不取 serial 末 4 位。号码只在本机流转，完整值绝不进日志/回执行。
 * 任何失败返回 []（调用方记 no_credential 仍继续签收）。
 *
 * @param {string|null|undefined} deviceId - transport serial / canonical id / ec20:<IMEI>
 * @returns {Promise<string[]>}
 */
async function resolveDeviceOwnNumbers(deviceId) {
  const raw = typeof deviceId === 'string' ? deviceId.trim() : '';
  if (!raw) return [];

  const candidates = [];

  // EC20：sms.device_id = ec20:<IMEI>；号码唯一来源 = service.getStatus().phone
  // （CNUM 优先 / SIM 手工档案兜底），绝不经过 ADB。
  if (raw.startsWith('ec20:')) {
    try {
      candidates.push(ec20Service?.getStatus()?.phone ?? null);
    } catch {
      /* 读 EC20 状态失败 → 继续其他来源 */
    }
  }

  let canonicalId = null;
  try {
    canonicalId = isCanonicalId(raw)
      ? raw
      : (deviceRepository.getCanonicalByTransport(raw)?.canonicalId ?? null);
  } catch {
    canonicalId = null;
  }

  // 1) 用户配置 / 启动回填的两号（第一优先级；主号在前）
  if (canonicalId) {
    try {
      const device = deviceRepository.getDevice(canonicalId);
      candidates.push(device?.own_number ?? null, device?.own_number2 ?? null);
    } catch {
      /* 读库失败 → 继续自动读取 */
    }
  }

  // 2) Android 自动读取（按 subId 逐卡）；复数读取为空 → 老 ROM 单号旧链回落
  let serial = null;
  if (!isCanonicalId(raw)) {
    serial = raw;
  } else if (canonicalId) {
    try {
      serial = deviceRepository
        .listTransports(canonicalId)
        .find((t) => t.state === 'online')?.transport_serial ?? null;
    } catch {
      serial = null;
    }
  }
  if (serial) {
    let numbers = [];
    try {
      numbers = await getDevicePhoneNumbers(serial);
    } catch {
      numbers = [];
    }
    if (numbers.length > 0) {
      for (const item of numbers) candidates.push(item?.number ?? null);
    } else {
      // isub 无 ActiveSubInfoList 的旧 ROM（MIUI/Android 9 等）：code1 → settings line1。
      // getDevicePhoneNumber 可能回退 serial 本身，故只交给最终 collectOwnPhoneNumbers
      // 校验（serial/非手机号形态一律拒绝），本处不做形态判断。
      try {
        candidates.push(await getDevicePhoneNumber(serial));
      } catch {
        /* 旧链也失败 → 继续 display_name 兜底 */
      }
    }
  }

  // 3) display_name / 旧 device_names 兜底：仅手机号形态（防设备名/serial 冒充）
  try {
    const label = resolveDeviceLabel(raw);
    if (looksLikeMobile(label)) candidates.push(label);
  } catch {
    /* fail closed */
  }

  return collectOwnPhoneNumbers(candidates, 2);
}

/**
 * 自动取号 IPC 的通道解析（A1）：裸 serial 原样；canonical → 当前在线 transport。
 * ec20: 设备不走 ADB（号码来自 EC20 状态机）；无法解析/离线 → null。
 * 放在注册点外，保持 ipcMain.handle 体内零逻辑。
 */
function resolvePhoneReadSerial(deviceId) {
  const raw = typeof deviceId === 'string' ? deviceId.trim() : '';
  if (!raw || raw.startsWith('ec20:')) return null;
  if (!isCanonicalId(raw)) return raw;
  try {
    return (
      deviceRepository
        .listTransports(raw)
        .find((t) => t.state === 'online')?.transport_serial ?? null
    );
  } catch {
    return null;
  }
}

// 注：device:pair 只承载「配对」一步（对 ip:port 执行 adb pair）；旧 UI 的
// 「配对并连接」由 ⑤b store 顺序调 device:pair → device:connect 组合完成。
ipcMain.handle('device:connect', async (_e, input) => deviceConnectChannel(input));
ipcMain.handle('device:pair', async (_e, input) => devicePairChannel(input));
ipcMain.handle('device:disconnect', async (_e, input) => deviceDisconnectChannel(input));
ipcMain.handle('device:phoneNumber', async (_e, input) => devicePhoneNumberChannel(input));

// T4 设备身份归一 IPC（⑤ parity 后旧 getDevices/监控 IPC 已删净，本段为设备读唯一出口）。
// 一律返回结构化结果，读库异常由 registryHost 兜底为 { ok:false,error }，不向渲染层抛。
// 任务 F：registry 已改为延迟初始化 ⇒ 首屏这批读通道先等它落定，避免把内部的
// 「registry 尚未初始化」当成真实故障弹给用户（判据与代价说明见 scheduleDeferredServices）。
ipcMain.handle('device:list', async () => {
  await whenDeferredServicesReady();
  return getPhysicalDevices();
});

ipcMain.handle('device:refresh', async () => {
  await whenDeferredServicesReady();
  return await refreshDevices();
});

const ROUTE_PREFERENCES = new Set(['usb-first', 'usb-only', 'wireless-only']);
ipcMain.handle('device:setRoutePreference', async (_event, canonicalId, preference) => {
  if (!canonicalId || typeof canonicalId !== 'string') {
    return { ok: false, error: 'canonicalId 不能为空' };
  }
  if (!ROUTE_PREFERENCES.has(preference)) {
    return { ok: false, error: `非法选路偏好: ${String(preference)}` };
  }
  await whenDeferredServicesReady();
  return setDeviceRoutePreference(canonicalId, preference);
});

// T2-adb-rescan：ADB 服务诊断与「重启 ADB 服务」出口。
// 诊断是结构化事实（文案在渲染层 display.ts）；rescan 含 kill-server+start-server，
// 守卫（录音/同步进行中）由 registryHost 统一判定，这里只转发。
ipcMain.handle('device:adbStatus', async () => {
  await whenDeferredServicesReady();
  return { ok: true, diagnostic: getAdbDiagnostic() };
});

ipcMain.handle('device:adbRescan', async () => {
  await whenDeferredServicesReady();
  return await manualRescanAdb();
});

// T11-B1：别名唯一真源 = devices.display_name（显式 UPDATE 路径，upsertDevice 的
// COALESCE 清不掉字段）。displayName=null 或 trim 后空串 → 清空恢复型号兜底。
ipcMain.handle('device:setDisplayName', async (_event, canonicalId, displayName) => {
  try {
    if (!canonicalId || typeof canonicalId !== 'string') {
      return { ok: false, error: 'canonicalId 不能为空' };
    }
    let name = null;
    if (displayName !== null && displayName !== undefined) {
      if (typeof displayName !== 'string') {
        return { ok: false, error: 'displayName 必须是字符串或 null' };
      }
      const trimmed = displayName.trim();
      name = trimmed === '' ? null : trimmed;
    }
    // T9a：「写 display_name + 清旧 device_names 行」固定组合下沉仓储共享函数
    // applyDisplayNameCanonical（与 setDeviceAlias 的 mapped 分支同一出处，
    // T11-R1 回灌防御与清理失败隔离口径原样保留在仓储内）。
    if (!deviceRepository.applyDisplayNameCanonical(canonicalId, name)) {
      return { ok: false, error: `设备行不存在或 canonical id 非法: ${String(canonicalId)}` };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
});

// 2026-12-01 法院签收回执 v2 / A1：设备双卡本机号码写口（device:list 行内
// ownNumber/ownNumber2 的回写口）。input { deviceId, primary, secondary }；
// 校验/映射/写库全部在 deviceRepository.setOwnNumbers（单一出处），本处只做结构兜底。
// primary/secondary：字符串（归一后落库）、null/''（清空）、undefined（本次不改该号）。
ipcMain.handle('device:ownNumbersSet', async (_event, input = {}) => {
  try {
    const deviceId = typeof input?.deviceId === 'string' ? input.deviceId.trim() : '';
    if (!deviceId) return { ok: false, error: 'deviceId 不能为空' };
    const primary = input?.primary;
    const secondary = input?.secondary;
    if (primary !== null && primary !== undefined && typeof primary !== 'string') {
      return { ok: false, error: 'primary 必须是字符串或 null' };
    }
    if (secondary !== null && secondary !== undefined && typeof secondary !== 'string') {
      return { ok: false, error: 'secondary 必须是字符串或 null' };
    }
    return deviceRepository.setOwnNumbers(deviceId, primary, secondary);
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
});

// 2026-12-01 法院签收回执 v2 / A1：自动读取设备当前 SIM 号码（只读）。
// input { deviceId }；返回 { ok:true, numbers:[{subId,slotIndex,number}] } 或
// { ok:false, error }。号码只在本地流转；adb 侧日志已脱敏（只记来源/subId）。
ipcMain.handle('device:autoPhoneNumbers', async (_event, input = {}) => {
  await whenDeferredServicesReady();
  try {
    const deviceId = typeof input?.deviceId === 'string' ? input.deviceId.trim() : '';
    if (!deviceId) return { ok: false, error: 'deviceId 不能为空' };
    if (deviceId.startsWith('ec20:')) return { ok: true, numbers: [] };
    const serial = resolvePhoneReadSerial(deviceId);
    if (!serial) return { ok: false, error: '设备不在线或无法解析 ADB 通道' };
    return { ok: true, numbers: await getDevicePhoneNumbers(serial) };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
});

// IPC Handlers for device monitoring
// L-A（老机型兼容）：能力探测的进程内唯一适配器与偏函数（deviceMonitor 注入、
// device:capabilities IPC、启动代开监控三处共用；包装本体在 deviceCompatProbe，
// 这里只绑定 adb.js 的真实执行器——接线零逻辑）。
const deviceCompatProbeRunAdb = makeRunAdbProbeAdapter(runAdbCommand);
const probeDeviceCompat = (serial) => probeDeviceCapabilities(serial, deviceCompatProbeRunAdb);
// B2：辅助 APK 读取端口（与能力探测共用同一 adb 适配器；helperClient 只发
// pm path/content query 两类只读命令，分页与解析在其内部完成）。
const helperQueries = {
  querySms: (serial, sinceId, opts) => queryHelperSms(serial, sinceId, deviceCompatProbeRunAdb, opts),
  queryCalls: (serial, sinceId, opts) => queryHelperCalls(serial, sinceId, deviceCompatProbeRunAdb, opts),
  querySmsMax: (serial) => queryHelperSmsMaxId(serial, deviceCompatProbeRunAdb),
  queryCallsMax: (serial) => queryHelperCallsMaxId(serial, deviceCompatProbeRunAdb),
};
// B5：helperInstaller 接线（纯转发零逻辑）：选路复用 registryHost 的
// isKnownCanonicalId/resolveActiveTransport（与 device:capabilities 同一出处），
// adb 执行器与 B2 探测共用适配器；随包 APK 两布局根在调用瞬间现取
// （resourcesPath=打包态 extraResource 落地根，appPath=dev 态仓根）。
initHelperInstaller({
  isKnownCanonicalId,
  resolveActiveTransport,
  runAdb: deviceCompatProbeRunAdb,
  resourcesPath: () => (typeof process.resourcesPath === 'string' ? process.resourcesPath : null),
  appPath: () => { try { return app.getAppPath(); } catch { return null; } },
});
// L-A 评审轮 P2：device:capabilities 直连兜底路径的有界等待上限（ms，与缓存层
// waitMs 语义一致：超时返回、在途不打断、完成后照常回填）。
const CAPABILITY_IPC_WAIT_MS = 8000;

// T5-sync-relax：开监控的**唯一内部流程**——startMonitoring IPC 与 startSync
// 的「无监控自动代开」分支共用本体（禁止两处各复制一份逻辑）。
function startMonitoringInternal(target) {
  // T5b2：新 UI 传 canonical id → 启动物理设备监控（同机永远一个实例，
  // adb serial 在执行瞬间由 provider 解析 active transport；全离线时实例自暂停
  // 保活而非刷红字）。旧 UI 传裸 serial 维持 legacy 行为。
  if (isKnownCanonicalId(target)) {
    const initialSerial = resolveActiveTransport(target);
    if (!initialSerial) {
      // active 瞬态为 null 也允许启动：实例进入保活态，通道回来自动恢复轮询。
      // 但设备完全不在线（registry 无视图）才拒绝——交给 startPhysicalDevice
      // 的 provider 兜底，这里仅在两种 null 不可区分时保守放行（保活态即可）。
      console.log(`[Monitor] startMonitoring(${target}): 当前无 active 通道，以保活态启动`);
    }
    try {
      monitorManager.startPhysicalDevice({
        canonicalId: target,
        activeTransportSerial: initialSerial,
        // 每条 adb 命令执行瞬间实时解析当前 active transport（故障切换不重建实例）
        getActiveTransportSerial: () => resolveActiveTransport(target),
        // L-A：能力探测端口（deviceMonitor 在首个可用通道上异步探一次；
        // 结果进共享缓存，与 device:capabilities IPC / callAudio 直采闸三方合流）
        capabilityProbe: probeDeviceCompat,
        // B2：辅助 APK 读取端口（仅当能力快照判定系统通道不可读且 helper providerOk
        // 时被消费；capabilityProbe 已在探测里带出 helper 证据，此处只提供查询通道）
        helperQueries,
        // 2026-12-01 法院签收回执 v2/A2：实时法院链的双卡号码候选端口（单一出处）
        resolveReceiptPhones: (serial) => resolveDeviceOwnNumbers(serial),
        getEpoch: () => {
          try {
            return deviceRepository.getDevice(target)?.identity_epoch ?? 0;
          } catch {
            return 0;
          }
        },
      });
    } catch (e) {
      console.error('[Monitor] startPhysicalDevice failed:', e && e.message);
      return { success: false, error: String((e && e.message) || e) };
    }
    // 通话录音 T7 遗留：CallAudioService 仍按 serial 跟踪，这里只能跟启动瞬间的
    // active serial；active 切换后不随迁（T7 canonical 化时处理）。
    if (initialSerial) {
      try {
        getCallAudio(callAudioHost).trackDevice(initialSerial);
        primeOwnNumber(initialSerial, callAudioHost);
        // M1 设备接入回填：排期一趟 MIUI 录音扫描（不 await、不抛，同录音热路径纪律）
        callAudioMiuiScheduleScan(initialSerial);
      } catch (e) {
        console.error('[CallAudio] trackDevice failed:', e && e.message);
      }
    }
    return { success: true };
  }

  // legacy 裸 serial 分支（原始调试表格）
  monitorManager.startDevice(target, {
    // 2026-12-01 法院签收回执 v2/A2：同 canonical 分支，双卡号码候选端口
    resolveReceiptPhones: (serial) => resolveDeviceOwnNumbers(serial),
  });
  // 通话录音：接入即纳入轮询；本机号码拿不到不影响录音
  try {
    getCallAudio(callAudioHost).trackDevice(target);
    primeOwnNumber(target, callAudioHost);
    // M1 设备接入回填（legacy 分支同口径）
    callAudioMiuiScheduleScan(target);
  } catch (e) {
    console.error('[CallAudio] trackDevice failed:', e && e.message);
  }
  return { success: true };
}

// ⑤ parity 收口（2026-09-19）：旧通道 startMonitoring 随整链删除（操作口唯一出口 =
// device:monitorStart，包下方 startMonitoringInternal；渲染层零消费取证见 parity 回报单）。
// ⑤a：停监控本体抽为共享函数（device:monitorStop 唯一实现，禁止复制逻辑）。
// T5b2：新 UI 传 canonical id → 停物理设备实例（同机唯一一个，含保活态）。
// 旧 UI 传裸 serial 维持 legacy（stopDevice 内部若命中 canonical 实例的当前
// active serial，也按停物理设备处理，避免“停不掉”）。
async function stopMonitoringInternal(target) {
  if (isKnownCanonicalId(target)) {
    const monitor = monitorManager.getPhysicalMonitor(target);
    // 先取当前 active serial 供 callAudio 回收（T7 前录音仍按 serial 记账）
    const activeSerial = monitor ? monitor.currentSerial : null;
    monitorManager.stopPhysicalDevice(target);
    if (activeSerial) {
      try {
        // 先收挂在它上面的投影窗口，再停录音跟踪（包装在 bootstrap，主进程不堆逻辑）
        await callAudioUntrackDevice(activeSerial, callAudioHost);
      } catch (e) {
        console.error('[CallAudio] untrackDevice failed:', e && e.message);
      }
    }
    return { success: true };
  }

  monitorManager.stopDevice(target);
  try {
    await callAudioUntrackDevice(target, callAudioHost);
  } catch (e) {
    console.error('[CallAudio] untrackDevice failed:', e && e.message);
  }
  return { success: true };
}

// ⑤ parity 收口（2026-09-19）：旧通道 stopMonitoring 随整链删除（操作口唯一出口 =
// device:monitorStop；取证见 parity 回报单）。

// ⑤a：监控内部结果 {success,error?} → 统一 envelope（映射唯一处，两个新通道共用）
function monitorResultToEnvelope(r) {
  return r && r.success
    ? { ok: true }
    : { ok: false, error: String((r && r.error) || '监控操作失败') };
}

// 新通道额外兜底：legacy 分支若抛错（旧 handler 会变成 IPC rejection），这里统一转
// {ok:false,error}（callAudio 域同口径：不向渲染层抛 rejection）。
async function deviceMonitorStartChannel(target) {
  try {
    return monitorResultToEnvelope(startMonitoringInternal(target));
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}
async function deviceMonitorStopChannel(target) {
  try {
    return monitorResultToEnvelope(await stopMonitoringInternal(target));
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

// 任务 F：这四个通道按 canonical id 分流（isKnownCanonicalId 在 registry 未就绪时恒 false），
// 过早调用会把 canonical id 误当 legacy 裸 serial 起错监控实例 ⇒ 先等延迟批落定。
// E1：start/stop 注册点顺带迁移抑制集合（只对 canonical target 生效；legacy 裸 serial
// 调试表不参与抑制）。manualStart 清除抑制（用户手动开＝默认开恢复）；manualStop 加入
// （守住用户关闭，之后 transport-changed 不得偷偷重开）。
ipcMain.handle('device:monitorStart', async (_e, input) => {
  await whenDeferredServicesReady();
  const target = input && input.target;
  if (isKnownCanonicalId(target)) {
    autoMonitorSuppressed = nextSuppressed(autoMonitorSuppressed, 'manualStart', target);
  }
  return deviceMonitorStartChannel(target);
});
ipcMain.handle('device:monitorStop', async (_e, input) => {
  await whenDeferredServicesReady();
  const target = input && input.target;
  if (isKnownCanonicalId(target)) {
    autoMonitorSuppressed = nextSuppressed(autoMonitorSuppressed, 'manualStop', target);
  }
  return deviceMonitorStopChannel(target);
});

// L-A（老机型兼容）：设备能力读取通道 {target, refresh?} → {ok, capabilities} | {ok:false, error}。
// 分流纪律（同 device:sync* 族）：canonical 优先经 transport 表反查监控实例 ⇒ 有实例
// 就用它持有的共享缓存/探测（三消费点合流，绝不开第二路探测）；无实例但设备在线 ⇒
// 直连共享缓存（键仍先解析 canonical，与监控侧同键）；离线 ⇒ 如实报错，永不 throw。
async function deviceCapabilitiesChannel(target, refresh) {
  const raw = typeof target === 'string' ? target.trim() : '';
  if (!raw) return { ok: false, error: 'target 不能为空' };
  const canonicalId = isKnownCanonicalId(raw) ? raw
    : (deviceRepository.getCanonicalByTransport(raw)?.canonicalId ?? null);
  const monitor = canonicalId
    ? monitorManager.getPhysicalMonitor(canonicalId)
    : monitorManager.getMonitor(raw);
  if (monitor && typeof monitor.getCapabilities === 'function') {
    const caps = await monitor.getCapabilities({ refresh: refresh === true });
    if (caps) return { ok: true, capabilities: caps };
    // 实例在但探不到（保活态无 serial 等）⇒ 继续走下面的直连兜底
  }
  const activeSerial = canonicalId
    ? resolveActiveTransport(canonicalId)
    : (syncTargetHasTransport(raw) ? raw : null);
  if (!activeSerial) return { ok: false, error: '设备离线或暂无可用通道' };
  // L-A 评审轮 P2（顺手项）：直连兜底给 IPC 一个有界等待（8s）。全链最坏 68s 的
  // 探测本身继续在后台完成并回填缓存（超时后重试即命中）；整体超时/错误态 UI 归 L-C。
  const caps = await getSharedCompatCache().get({
    target: canonicalId,
    serial: activeSerial,
    refresh: refresh === true,
    probe: probeDeviceCompat,
    waitMs: CAPABILITY_IPC_WAIT_MS,
  });
  if (!caps) {
    return { ok: false, error: `能力探测未在 ${CAPABILITY_IPC_WAIT_MS / 1000}s 内完成或设备未响应（探测仍在后台继续，回填后重试即命中）` };
  }
  return { ok: true, capabilities: caps };
}

ipcMain.handle('device:capabilities', async (_e, input) => {
  await whenDeferredServicesReady();
  try {
    return await deviceCapabilitiesChannel(input && input.target, input && input.refresh);
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

// ─── B5：辅助 APK 初始化 IPC（检测/安装/打开授权页）──────────────────────
// 判定/命令/错误归类全在 src/helper/helperInstaller.ts；注册点只 await 就绪 +
// 一行 try/catch 薄转发（异常转 {ok:false,error}，不向渲染层抛 IPC rejection）。
// 红线：入参只有 {target}（canonicalId|裸 serial），路径类参数**不存在**——
// 可安装 APK 唯一来源是 helperInstaller 内的随包候选枚举。
ipcMain.handle('helper:apkInfo', async () => { await whenDeferredServicesReady(); try { return await helperApkInfo(); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });
ipcMain.handle('helper:install', async (_e, input) => { await whenDeferredServicesReady(); try { return await installHelper(input && input.target); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });
ipcMain.handle('helper:openSettings', async (_e, input) => { await whenDeferredServicesReady(); try { return await openHelperSettings(input && input.target); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });

// T4 r2（M1 止血）→ T5b2 收窄：只回收 **legacy 裸 serial** 僵尸监控
// （原始调试表格启动的实例仍吃死一个 serial）。canonical 物理设备实例无通道时
// 自暂停保活、回连自恢复，绝不在此 stop，否则与保活状态机打架。
async function reconcileStaleMonitors(reason) {
  try {
    const viewsResult = getPhysicalDevices();
    if (!viewsResult.ok) {
      console.error('[Monitor] reconcile: 读取设备视图失败，跳过:', viewsResult.error);
      return;
    }
    const stale = staleMonitoredSerials(
      monitorManager.getLegacyMonitoredSerials(),
      viewsResult.devices,
    );
    for (const serial of stale) {
      monitorManager.stopDevice(serial);
      try {
        await callAudioUntrackDevice(serial, callAudioHost);
      } catch (e) {
        console.error('[CallAudio] untrackDevice failed during reconcile:', e && e.message);
      }
      console.log(`[Monitor] 回收僵尸监控: serial=${serial}（触发: ${reason}）`);
    }
  } catch (e) {
    console.error('[Monitor] reconcileStaleMonitors failed:', e && e.message);
  }
}

// ⑤ parity 收口（2026-09-19）：旧通道 getMonitoredDevices / getMonitoredPhysicalDevices
// 随整链删除（读口唯一出口 = 下方 device:monitored / device:monitoredPhysical；
// manager 同名方法本体保留——deviceMonitor.js 内部实现与单测直引，非 IPC 消费）。
// T5b2：监控灯按物理设备工作。device:monitoredPhysical rows = [{canonicalId, available}]。
// ⑤a 新通道（薄包装既有 manager 读；rows 元素形状沿用被删旧通道的返回值原样）
ipcMain.handle('device:monitored', async () => ({ rows: monitorManager.getMonitoredDevices() }));
ipcMain.handle('device:monitoredPhysical', async () => ({ rows: monitorManager.getMonitoredPhysicalDevices() }));

// ⑤a（R 裁决）：`isMonitoring` 死契约直删——handler 在盘但 preload 无桥、types.d.ts 无成员、
// 渲染层零调用（④a G 先例；T12-B 三方核验：LEGACY_WHITELIST 与 UNBOUND_LEGACY_CHANNELS
// 同步摘除，见 eslint-rules/ipcGuards.mjs 与 test/ipcGuards.test.ts）。
// monitorManager.isMonitoring() 方法本体保留（内部无消费即自然休眠，不扩删面）。

// ─── 通话录音 IPC（逻辑在 src/callAudio/，这里只注册）───────────────────
// 约定：一律返回可序列化对象，失败走 { ok:false, error } 而不抛出
//（抛出会变成渲染进程里看不懂的 IPC rejection）。
ipcMain.handle('callAudio:getState', async () => { try { return { ok: true, ...callAudioState(callAudioHost) }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });
ipcMain.handle('callAudio:list', async (_e, opts) => { try { const r = callAudioList(opts || {}); return { ok: true, rows: r.rows, total: r.total }; } catch (e) { return { ok: false, error: String((e && e.message) || e), rows: [], total: 0 }; } });
ipcMain.handle('callAudio:get', async (_e, id) => { try { return { ok: true, ...callAudioGet(Number(id)) }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });
// 任务 D（IPC 投影裁剪）：callAudio:list 已裁掉 asr_text/asr_dialogue_json/summary_text，
// 全文按需读这里（bootstrap 薄封装，异常转 { ok:false, error } 而非 rejection）。
ipcMain.handle('callAudio:getAsrText', async (_e, id) => callAudioGetAsrText(Number(id)));
ipcMain.handle('callAudio:confirm', async (_e, id, input) => callAudioConfirm(Number(id), input || {}));
ipcMain.handle('callAudio:assignCase', async (_e, id, caseId) =>
  callAudioAssignCase(Number(id), caseId === null || caseId === undefined ? null : Number(caseId)));
ipcMain.handle('callAudio:transcribe', async (_e, id, opts) => { try { return callAudioTranscribe(Number(id), opts || {}); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });
ipcMain.handle('callAudio:delete', async (_e, id) => { try { return { ok: true, ...callAudioDelete(Number(id)) }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });
// R1/R4：重跑话单匹配与手动补号（真机行错位与“对方=未知”的人工回收口）
ipcMain.handle('callAudio:relink', (_e, id) => callAudioRelink(Number(id)));
ipcMain.handle('callAudio:setNumber', (_e, id, number) => callAudioSetNumber(Number(id), String(number ?? '')));
ipcMain.handle('callAudio:stats', async () => { try { return { ok: true, ...callAudioStats() }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });
ipcMain.handle('callAudio:getSettings', async () => ({ ok: true, view: callAudioReadSettings() }));
ipcMain.handle('callAudio:updateSettings', async (_e, patch) => callAudioWriteSettings(patch || {}));
ipcMain.handle('callAudio:open', async (_e, id, mode) => callAudioOpen(Number(id), mode === 'folder' ? 'folder' : 'file'));
ipcMain.handle('callAudio:testCapture', async (_e, args) => { try { return { ok: true, result: await callAudioTestCapture(args || {}) }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });
// 投影模式（单实例镜像）：开/收。镜像状态本身随 callAudio:getState 一起返回，不另开轮询。
ipcMain.handle('callAudio:mirrorStart', async (_e, serial) => { try { return { ok: true, ...(await callAudioMirrorStart(String(serial ?? ''), callAudioHost)) }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });
ipcMain.handle('callAudio:mirrorStop', async () => { try { return { ok: true, ...(await callAudioMirrorStop()) }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });
// D7-4A：第二参 format 白名单归一（'srt' 之外任何值静默落 'txt'，不抛错；契约见 bootstrap JSDoc）
ipcMain.handle('callAudio:saveTranscript', (_e, id, format) => {
  const fmt = format === 'srt' ? 'srt' : 'txt';
  try { return callAudioSaveTranscript(Number(id), fmt); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
ipcMain.handle('callAudio:retrySummary', (_e, id) => {
  try { return callAudioRetrySummary(Number(id)); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
// M1（2026-11-12）MIUI 系统录音导入：手动扫描 / 状态回显。实现唯一出处
// src/callAudio/miuiImportService.ts（信封在 bootstrap 组装）；此处只注册通道，零逻辑。
ipcMain.handle('callAudio:miuiScanNow', async (_e, input) => {
  try { return await callAudioMiuiScanNow(input); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
ipcMain.handle('callAudio:miuiImportState', async (_e, input) => {
  try { return callAudioMiuiImportState(input); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
// L-C（2026-11-13）：MIUI 导入总开关写接口（裸键 miuiImportEnabled，写+回读在
// callRecordingService.writeMiuiImportEnabled，参数归一/信封在 bootstrap）。零逻辑。
ipcMain.handle('callAudio:miuiSetEnabled', async (_e, input) => {
  try { return callAudioMiuiSetEnabled(input); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
// D9-1：纪要手动编辑（不经 LLM，纯持久化写）。服务实现唯一出处
// src/db/callRecordingService.ts 的 updateSummaryText（自带 {ok,error} 信封，同
// callAudio:confirm 先例：此处只注册通道与参数归一，不做二次包装、零业务逻辑）。
ipcMain.handle('summary:update', async (_e, id, text) => {
  const { updateSummaryText } = await import('./db/callRecordingService');
  return updateSummaryText(Number(id), text);
});
// D9-2：纪要按指令调整（一次 LLM 校订，人工触发）。服务实现唯一出处
// src/callAudio/summaryQueue.ts 的 refineSummary（信封由服务侧给出 ⇒ 此处只注册通道与
// 参数归一，不做二次包装、零业务逻辑；同 summary:update / callAudio:confirm 先例）。
// 契约：前置不满足/请求失败 ⇒ {ok:false,error}；未配 AI key ⇒ 行落 skipped 并回 {ok:true}
//（一次请求都没发生，不是失败）；LLM 请求结束后才 resolve（调用方在途态覆盖整个窗口）。
ipcMain.handle('summary:refine', async (_e, id, instruction) =>
  callAudioRefineSummary(Number(id), String(instruction ?? '')));

// D15-2：关联引擎（三层递进，docs/D15-2-派单规格书.md）。
// 引擎实现唯一出处 src/callAudio/courtPhoneMatcher.ts；此处只做参数归一与配置注入，
// 零业务逻辑（同 callAudio:confirm / summary:update 先例）。
// 第二层 LLM 配置走 loadVisionApiConfig（用户在设置里自填 key）；未配 key 时引擎
// 只跑第一层并回 llm_skipped_no_key=true —— 不触网是宪法①要求，不是失败。
ipcMain.handle('callAudio:matchCourtPhones', async (_e, opts = {}) => {
  try {
    const { runCourtPhoneMatch } = await import('./callAudio/courtPhoneMatcher');
    const report = await runCourtPhoneMatch({
      force: opts && opts.force === true,
      config: loadVisionApiConfig(),
    });
    return report.error ? { ok: false, ...report } : { ok: true, ...report };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

ipcMain.handle('callAudio:getMatchSuggestion', async (_e, recordingId) => {
  const { getMatchSuggestion } = await import('./callAudio/courtPhoneMatcher');
  return { ok: true, suggestion: getMatchSuggestion(Number(recordingId)) };
});

ipcMain.handle('callAudio:confirmMatch', async (_e, recordingId, caseId) => {
  const { confirmManualMatch } = await import('./callAudio/courtPhoneMatcher');
  return confirmManualMatch(Number(recordingId), Number(caseId));
});

// ⑩-0A（R4）：每设备录音开关。canonicalId 进、**在本边界解析为 active serial**
//（与监测开关 startMonitoringInternal/stopMonitoringInternal 同一先例：优先监控实例
// currentSerial，其次 registry 选路）。无通道（未监测/离线）不是错误：设定照常落 KV，
// 设备接入时 trackDevice 按 R1 读法承接（service.seedDeviceEnabled）。KV 写与服务调用在
// bootstrap 包装层（本函数只做边界解析，零业务）。
async function callAudioSetDeviceEnabledChannel(input) {
  const raw = input && input.canonicalId;
  const enabled = input && input.enabled;
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error: 'canonicalId 不能为空' };
  if (typeof enabled !== 'boolean') return { ok: false, error: 'enabled 必须是布尔' };
  // 收口 T-3：canonical 身份匹配前先 trim（纯空白按空串走既有拒绝）；
  // legacy 裸 serial 分支的 transport 原样不 trim（transport 原样先例）。
  let canonicalId = raw.trim();
  let serial = null;
  if (isKnownCanonicalId(canonicalId)) {
    const monitor = monitorManager.getPhysicalMonitor(canonicalId);
    serial = (monitor && monitor.currentSerial) || resolveActiveTransport(canonicalId) || null;
  } else {
    // legacy 裸 serial 兼容（与 device:monitorStart 的 legacy 分支同形态）：反查 canonical；
    // 查无则只改运行态（persisted:false 如实回标）。
    const hit = deviceRepository.getCanonicalByTransport(raw);
    canonicalId = hit ? hit.canonicalId : null;
    serial = raw;
  }
  if (!canonicalId && !serial) return { ok: false, error: `设备不存在或 canonical id 非法: ${String(raw)}` };
  return callAudioSetDeviceEnabled(canonicalId, serial, enabled, callAudioHost);
}
// 任务 F：本通道同样按 canonical id 分流（isKnownCanonicalId 未就绪时恒 false ⇒ 会把
// canonical id 误判成 legacy 裸 serial）。
ipcMain.handle('callAudio:setDeviceEnabled', async (_e, input) => { await whenDeferredServicesReady(); try { return await callAudioSetDeviceEnabledChannel(input); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });

// P1 设备自适应：每设备录音档案（settings KV `callAudio.profile.<canonicalId>`，读写都走
// deviceProfile.normalizeDeviceProfile 同一道闸，判定零分叉；写侧脏形状拒存零触库）。
// canonicalId 是持久维（与 ⑩-0A 每设备开关同维），serial→canonicalId 边界解析在接线层端口内。
// 信封由 bootstrap 薄封装给出，本注册点一行转发零逻辑（同 callAudio:confirm 先例）。
ipcMain.handle('callAudio:getDeviceProfile', async (_e, input) => { try { return callAudioGetDeviceProfile(input && input.canonicalId); } catch (e) { return { ok: false, error: String((e && e.message) || e), profile: null }; } });
ipcMain.handle('callAudio:setDeviceProfile', async (_e, profile) => { try { return callAudioSetDeviceProfile(profile); } catch (e) { return { ok: false, error: String((e && e.message) || e), profile: null }; } });
ipcMain.handle('callAudio:listDeviceProfiles', async () => { try { return callAudioListDeviceProfiles(); } catch (e) { return { ok: false, error: String((e && e.message) || e), profiles: [] }; } });

// P3 设备自适应：校准探针 + arm 暂停。测量复用 callAudio:testCapture（与真录音同一入口），
// 打分/建档走 deviceProfile 纯函数（渲染层可直接 import，故 recommend 也保留 IPC 供审计一致性）。
// 信封均由 bootstrap 薄封装给出，本注册点一行转发零逻辑。
ipcMain.handle('callAudio:pauseArm', async (_e, serial) => { try { return callAudioPauseArm(serial); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });
ipcMain.handle('callAudio:resumeArm', async (_e, serial) => { try { return callAudioResumeArm(serial); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });
ipcMain.handle('callAudio:runStaticProbe', async (_e, input) => { try { return await callAudioRunStaticProbe(input, callAudioHost); } catch (e) { return { ok: false, error: String((e && e.message) || e), result: null }; } });
ipcMain.handle('callAudio:runDryRunProbe', async (_e, input) => { try { return await callAudioRunDryRunProbe(input, callAudioHost); } catch (e) { return { ok: false, error: String((e && e.message) || e), result: null }; } });
ipcMain.handle('callAudio:runCallProbe', async (_e, input) => { try { return await callAudioRunCallProbe(input, callAudioHost); } catch (e) { return { ok: false, error: String((e && e.message) || e), result: null }; } });
ipcMain.handle('callAudio:finishCalibration', async (_e, input) => { try { return callAudioFinishCalibration(input, callAudioHost); } catch (e) { return { ok: false, error: String((e && e.message) || e), profile: null }; } });
ipcMain.handle('callAudio:cancelCalibration', async (_e, input) => { try { return callAudioCancelCalibration(input, callAudioHost); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } });

// QW-7：callStateChanged → 采集状态机的监听已并入下方 “Forward monitor events” 段的
// 单一监听器（顺序契约：状态机先行、UI 面随后），此处不再单独注册。

// IPC Handlers for historical sync
// T5c-1：target 可以是 canonical id（新 UI / 手动“同步历史”按物理设备）或裸 serial
//（legacy 原始表格）。canonical 分支等 syncAllHistory 返完成后拿 summary，并**逐
// data_type 写 device_sync_state 水位**（与自动路径共用 DeviceMonitor.recordSyncWatermark
// 单一出口）；早退（无通道/已在进行）返 success:false，调用方可提示原因。
// T5-sync-relax：无监控实例不再直接拒绝——设备在线时自动代开监控（同一内部流程
// startMonitoringInternal）并等通道（~10s 预算）再同步，同步后监控保持运行；
// 完全离线（无 transport）维持原拒绝语义。决策流本体在 syncStartFlow.ts。
function resolveSyncMonitor(target) {
  return isKnownCanonicalId(target)
    ? monitorManager.getPhysicalMonitor(target)
    : monitorManager.getMonitor(target);
}

// T5-sync-relax：target 此刻是否有可用 transport（「设备完全离线」的唯一判据）。
// canonical：registry 选路出的 active；legacy 裸 serial：任一在线设备的 transport 行。
function syncTargetHasTransport(target) {
  if (isKnownCanonicalId(target)) return resolveActiveTransport(target) !== null;
  const views = getPhysicalDevices();
  if (!views.ok) return false;
  return views.devices.some(
    (d) => d.online && (d.activeTransportSerial === target
      || d.transports.some((t) => t.serial === target)),
  );
}

// 等待循环的就绪判定：监控实例存在且当前能起同步（canonical 看 active 通道；
// legacy 实例吃死 serial，有实例即有通道）。
function syncChannelReady(target) {
  const monitor = resolveSyncMonitor(target);
  if (!monitor) return false;
  if (isKnownCanonicalId(target)) return resolveActiveTransport(target) !== null;
  return Boolean(monitor.currentSerial);
}

// T5-sync-relax：决策流本体在 syncStartFlow.ts（纯函数、假件可测），这里只做接线。
// 无监控实例不再直接拒绝：设备在线 ⇒ 自动代开监控（同一内部流程）→ 等通道（~10s）
// → 照常同步；完全离线维持原拒绝语义。同步完成后监控保持运行（不自动 stop）。
// ⑤a：手动同步决策流调用体抽为共享函数（device:syncStart 唯一实现；
// sync-progress/sync-completed/sync-error 事件频道名与 payload 不变——不变量 7）。
// ⑤ parity 收口（2026-09-19）：旧通道 startSync / cancelSync 随整链删除
// （下方两个 device:sync* handler 为唯一出口；渲染层零消费取证见 parity 回报单）。
function manualSyncInternal(target) {
  return runManualSync({
    getMonitor: resolveSyncMonitor,
    hasTransport: syncTargetHasTransport,
    startMonitoring: startMonitoringInternal,
    channelReady: syncChannelReady,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }, target);
}

// ⑤a：sync 结果 {success,message?,error?,summary?} → 统一 envelope（映射唯一处）。
// 成功保留 summary 透传：⑤b devices store「事件缺失时以 summary 落终态」的既有兜底
// 语义依赖它（口径原出 types.d.ts 旧 startSync 注释，⑤ parity 后以 deviceSyncStart
// 声明注释为准）——任务表 {ok:true}|{error} 的最小面
// 不含 summary，此处按「行为零回退」超集返回（偏差自报 §5b）。
function manualSyncResultToEnvelope(r) {
  if (r && r.success) return { ok: true, summary: r.summary };
  const reason = String((r && (r.message || r.error)) || '同步启动失败');
  return { ok: false, error: reason, message: (r && r.message) || undefined };
}

// 任务 F：manualSyncInternal 同样按 canonical/legacy 分流（见 monitorStart 上方注释）。
ipcMain.handle('device:syncStart', async (_e, input) => {
  await whenDeferredServicesReady();
  return manualSyncResultToEnvelope(await manualSyncInternal(input && input.target));
});

function cancelSyncInternal(target) {
  const monitor = resolveSyncMonitor(target);
  if (!monitor) return { success: false };
  monitor.cancelSync();
  return { success: true };
}


// ⑤a 收口 F-4：cancel 结果 → envelope 的映射与文案收为命名 helper（对齐
// manualSyncResultToEnvelope 形态），注册点一行直通；行为零变（文案逐字保留）。
function syncCancelResultToEnvelope(r) {
  return r && r.success ? { ok: true } : { ok: false, error: '目标设备无监控实例，未在同步' };
}

// 任务 F：resolveSyncMonitor 内的 canonical/legacy 分流同样依赖 registry 就绪。
ipcMain.handle('device:syncCancel', async (_e, input) => {
  await whenDeferredServicesReady();
  return syncCancelResultToEnvelope(cancelSyncInternal(input && input.target));
});

// IPC: MMS
ipcMain.handle('getMms', async (_event, limit = 100, offset = 0) => {
  return getMms(limit, offset);
});

// ④ parity 收口（2026-09-19）：getMmsCount / getMmsAttachments 死通道随 handler 删除
// （渲染层零消费取证见 ④ parity 回报；计数/附件唯一读口 mms:query / mms:attachments）。

// Forward monitor events to renderer
// QW-7：callStateChanged 的唯一监听器（原第 900 行附近的采集状态机监听已并入此处）。
monitorManager.on('callStateChanged', (state, serial, callData) => {
  // 1) 状态机先行：录音采集决策必须在 UI 面之前拿到同一份事件。
  try {
    void getCallAudio(callAudioHost).onCallState(serial, state, callData);
  } catch (e) {
    console.error('[CallAudio] onCallState failed:', e && e.message);
  }
  // M1（2026-11-12）：state===0（挂回空闲）＝通话结束 ⇒ 排期一趟 MIUI 自动录音导入扫描
  // （延迟 2s 等系统落盘；只约不跑，in-flight 去重在服务内，热路径零阻塞——老机型上
  // scrcpy 采集不可用，这路系统录音是该机型唯一的通话音频来源）。
  if (state === 0 && serial) {
    callAudioMiuiScheduleScan(serial);
  }

  // 2) 渲染层 + 通知 + 标记已读（行为与旧独立监听器逐字一致）。
  const isNew = callData?.isNew === true;

  // Forward to all windows
  BrowserWindow.getAllWindows().forEach(window => {
    window.webContents.send('call-state-changed', { state, serial, isNew });
  });

  // Desktop notification when a new call record is saved
  if (state === 0 && isNew) {
    // T11-D\uff1atoast \u5c55\u793a\u6587\u672c\u8d70\u522b\u540d\uff08null \u9000 serial\uff09\uff1b\u4e8b\u4ef6 payload \u7684 serial \u952e\u4e0d\u52a8
    const label = resolveDeviceLabel(serial) || serial;
    const title = '\ud83d\udcde \u65b0\u7684\u901a\u8bdd\u8bb0\u5f55';
    const body = callData
      ? `${callData.direction} ${callData.number} (${callData.duration})`
      : `\u8bbe\u5907 ${label} \u901a\u8bdd\u7ed3\u675f`;

    // Show local Windows toast notification
    showLocalNotification(title, body, () => {
      if (mainWindow) { mainWindow.show(); mainWindow.focus(); }
    });

    // Mark missed call as read on the device (matching reference behavior)
    if (callData?.number && callData.number !== '\u672a\u77e5') {
      markCallAsRead(serial, callData.number);
    }
  }
});

monitorManager.on('smsArrived', (serial, smsData) => {
  const isNew = smsData?.isNew === true;

  BrowserWindow.getAllWindows().forEach(window => {
    window.webContents.send('sms-arrived', { serial, isNew });
  });

  // Desktop notification only for new SMS
  if (isNew) {
    // T11-D\uff1atoast \u5c55\u793a\u6587\u672c\u8d70\u522b\u540d\uff08null \u9000 serial\uff09
    const label = resolveDeviceLabel(serial) || serial;
    const title = '\u2709\ufe0f \u65b0\u7684\u77ed\u4fe1';
    const body = smsData
      ? `${smsData.number}: ${(smsData.content || '').substring(0, 100)}`
      : `\u8bbe\u5907 ${label} \u6536\u5230\u65b0\u77ed\u4fe1`;

    // Show local Windows toast notification
    showLocalNotification(title, body, () => {
      if (mainWindow) { mainWindow.show(); mainWindow.focus(); }
    });

    // Mark SMS as read on the device (matching reference behavior)
    if (smsData?.number && smsData.number !== '\u672a\u77e5') {
      markSmsAsRead(serial, smsData.number);
    }
  }
});

monitorManager.on('mmsArrived', (serial, data) => {
  BrowserWindow.getAllWindows().forEach(window => {
    window.webContents.send('mms-arrived', { serial, ...data });
  });

  // Show local notification for new MMS（T11-D：toast 展示文本走别名，null 退 serial）
  const label = resolveDeviceLabel(serial) || serial;
  const body = data?.number
    ? `${data.number}: ${(data.content || data.subject || '(图片彩信)').substring(0, 100)}`
    : `设备 ${label} 收到新彩信`;
  showLocalNotification('📷 彩信消息', body, () => {
    if (mainWindow) { mainWindow.show(); mainWindow.focus(); }
  });
});

monitorManager.on('courtDocsArrived', (serial, data) => {
  BrowserWindow.getAllWindows().forEach(window => {
    window.webContents.send('court-docs-arrived', { serial, ...data });
    // Forward subpoena-downloaded event if applicable
    if (data?.hasSubpoena && data?.subpoenaFiles) {
      window.webContents.send('subpoena-downloaded', {
        files: data.subpoenaFiles,
      });
    }
  });

  // Show local notification for court document downloads
  if (data?.count > 0) {
    // T11-D：toast 展示文本走别名（null 退 serial）
    const label = resolveDeviceLabel(serial) || serial;
    let body = `设备 ${label} 下载了 ${data.count} 份法院文书`;
    if (data?.hasSubpoena) {
      body += '（含传票）';
    }
    showLocalNotification('⚖️ 法院文书下载', body, () => {
      if (mainWindow) { mainWindow.show(); mainWindow.focus(); }
    });
  }
});

// Sync events forwarding
// T1：manager 转发事件末参已带 canonicalId（deviceMonitor.wireMonitorEvents；
// legacy 实例为 null）——此前这里被丢弃，导致新 UI 按 canonical 发起的同步
// 进度事件只能落到裸 serial 键，canonical 按钮永远判不出 loading。现随载荷
// 透传，渲染层统一键 = canonicalId || serial（syncProgress.ts）。
monitorManager.on('syncProgress', (serial, data, canonicalId) => {
  BrowserWindow.getAllWindows().forEach(window => {
    window.webContents.send('sync-progress', { serial, canonicalId, ...data });
  });
});

monitorManager.on('syncCompleted', (serial, summary, canonicalId) => {
  BrowserWindow.getAllWindows().forEach(window => {
    window.webContents.send('sync-completed', { serial, canonicalId, ...summary });
  });
});

monitorManager.on('syncError', (serial, message, canonicalId) => {
  BrowserWindow.getAllWindows().forEach(window => {
    window.webContents.send('sync-error', { serial, canonicalId, error: message });
  });
});

monitorManager.on('deviceError', (serial, error) => {
  BrowserWindow.getAllWindows().forEach(window => {
    window.webContents.send('device-error', { serial, error: error.message });
  });
});

// IPC Handlers for database operations
// ⑤ parity 收口（2026-09-19，T 裁决）：旧通道 getSettings（全表原始 KV 含密钥）整链删除
// （handler + preload 桥 + types.d.ts 成员 + LEGACY_WHITELIST 条目；⑤b S 裁决后渲染层
// 设置回读已全走 settings:get，零消费取证见 parity 回报单）。database.getAllSettings
// 导出**保留**——其唯一活消费者 = 上方 initSettingsService DI 接线（settingsService 为
// 零 import DI 设计，main.js:76 具名注入；摘 export 即断 build，D-1 先例形态在本名不成立，
// 偏差自报见 parity 回报单）。
// T10 新通道（domain:action + envelope）：masked 设置快照。
// 默认全部键掩码（••••+后4位，格式同 callAudio 链路），仅 SETTINGS_PLAIN_WHITELIST
// （设置表单需回显原值的键，出处注释见 settingsService.ts）保持原值。
// 掩码口径唯一实现 = settingsService.readSettingsMasked，本注册点零逻辑。
ipcMain.handle('settings:get', async () => {
  try {
    return { ok: true, settings: readSettingsMasked() };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), settings: {} };
  }
});

// ⑤ parity 收口（2026-09-19，P 裁决）：旧通道 saveSettings（无键白名单/无值校验，
// 可写任意键含 ios_password_*）整链删除——写口唯一出口 = 下方 settings:save
// （键白名单 SETTING_SAVABLE_KEYS，零消费取证见 parity 回报单）。
// ⑤a settings:save（P 裁决）：envelope {ok,saved}|{ok:false,error}；
// 白名单校验 + 逐键写入唯一实现体 = settingsService.saveSettingsKv。
// ⑤a 收口 F-2：saveSettingsKv 的**抛错路径**（setSetting 未接线 NOT_INITIALIZED_WRITE /
// DB 中途异常）在此收口为 envelope 唯一失败形态 {ok:false,error}——types.d.ts 声明的
// 契约面不含 rejection；映射放命名 helper，注册点保持零逻辑（同 manualSyncResultToEnvelope 形态）。
function settingsSaveResultToEnvelope(input) {
  try {
    return saveSettingsKv(input && input.kv);
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

ipcMain.handle('settings:save', async (_e, input) => settingsSaveResultToEnvelope(input));

// app:info（2026-11-19，设置页内部版本显示）：应用/运行时版本快照。
// 形状唯一出处 = src/appInfo.ts（AppInfoEnvelope）；本注册点零逻辑薄转发。
// 不依赖设备/DB/延迟服务（无需 whenDeferredServicesReady）——version 取
// app.getVersion()（打包态 = package.json 版本），其余字段取 process.*。
// 任何异常收敛为 {ok:false,error}，永不向渲染层抛 IPC rejection。
ipcMain.handle('app:info', async () => {
  try {
    return {
      ok: true,
      info: {
        version: app.getVersion(),
        electron: process.versions.electron || '',
        chrome: process.versions.chrome || '',
        node: process.versions.node || '',
        platform: process.platform,
        arch: process.arch,
        isPackaged: app.isPackaged,
      },
    };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

// ── EC20 虚拟设备 P1-S1（2026-11-23）──────────────────────────────────────
// 进程内单例：随 app ready 启动、before-quit 停止；IPC 只回状态快照（无 UI 组件，本卡）。
// 失败语义：start()/reconnect() 永不 throw，错误落在 status.lastError/lastErrorCode；
// ec20:status 在服务缺席时也返回合法快照（state='stopped'），渲染层无需判空。
let ec20Service = null;
/** EC20 独立窗口（单例；主窗口只保留浮层图标）。关闭不影响主窗口/服务。 */
let ec20Window = null;
// 出站短信的 boot epoch（与 +CDS 的 mr 一起供未来跨重启关联；本波 +CDS ds=0 延后）。
// 取应用会话启动时刻，稳定且不含设备标识。
const ec20BootEpoch = new Date().toISOString();

/**
 * P1-S3a 宿主耳机端点：设置里存 decibri 稳定 id 或 WASAPI GUID（U2 设置页写入）。
 * 未配置 ⇒ 自动选择（唯一出处 src/ec20/hostAudioSelection.ts）：物理默认端点优先，
 * EC20 自身 UAC 与虚拟设备永不候选；没有任何可用物理候选才 fail closed。
 * 显式配置仍拒绝 `{kind:'default'}`、仅显示名与 EC20 UAC 端点。
 */
function ec20HostAudioSelector(key) {
  const value = String(getSetting(key, '') || '').trim();
  if (!value) return null;
  if (/^\{[0-9a-fA-F-]+\}$/.test(value)) return { kind: 'guid', guid: value };
  return { kind: 'id', id: value };
}

/**
 * Windows 通知点击兜底（P1-U2）：聚焦主窗口并把 {kind,number,displayName}
 * 广播给渲染层（ec20:notification-click）。用途：部分机器 Windows Toast 不派发
 * action/reply 回调时，点通知本体仍能引导用户到 EC20 dock（来电横幅/短信预填）。
 * **点击只是导航，绝不自动接听/自动发送**（接听/拒接仍是用户显式动作）。
 */
function focusMainWindowForEc20NotificationClick(kind, number, displayName) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  sendToRenderer(
    'ec20:notification-click',
    buildEc20NotificationClickPayload(kind, number, displayName),
  );
}

/** EC20 录音根目录：沿用通话录音设置；未设置时落 userData（不写 scrcpy 目录）。 */
function ec20RecordingRoot() {
  const configured = String(callAudioReadSettings().dir || '').trim();
  return configured || path.join(app.getPath('userData'), 'ec20-recordings');
}

/**
 * EC20 独立窗口（2026-11-25）：主窗口只保留可拖拽浮层图标，点击图标由渲染层
 * 调 ec20:openWindow 打开本窗口。窗口复用同一 preload 与渲染 bundle，以
 * `?ec20Window=1` 标记（渲染层据此只挂 EC20 页面）。
 *
 * 单例：已存在则 restore/show/focus；关闭仅销毁本窗口，不影响主窗口、浮层图标
 * 或串口服务。**不是主窗口子窗口**（不设 parent，避免随主窗口拖动/最小化）。
 */
function openEc20Window() {
  // 退出闩：before-quit 之后不再创建新窗口（否则退出收尾期间又拉起一个渲染进程）。
  if (quitCleanupDone) {
    return { ok: false, error: '应用正在退出，未打开 EC20 窗口' };
  }
  if (ec20Window && !ec20Window.isDestroyed()) {
    if (ec20Window.isMinimized()) ec20Window.restore();
    ec20Window.show();
    ec20Window.focus();
    return { ok: true };
  }
  const win = new BrowserWindow({
    width: 380,
    height: 720,
    minWidth: 340,
    minHeight: 500,
    title: 'EC20',
    autoHideMenuBar: true,
    show: false,
    backgroundColor: '#f5f6f8',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  ec20Window = win;
  // 2026-11-25：渲染层加载/首帧失败时 ready-to-show 可能永不触发——3s 硬上限兜底
  //（主窗口 QW-5 同款先例）。ready-to-show 与 closed 都取消计时器，关闭后不复活。
  const cancelShowFallback = armEc20WindowShowFallback(win);
  win.once('ready-to-show', () => {
    cancelShowFallback();
    if (!win.isDestroyed()) win.show();
  });
  win.on('closed', () => {
    cancelShowFallback();
    if (ec20Window === win) ec20Window = null;
  });
  if (!app.isPackaged) {
    const devUrl = mainRendererDevUrl();
    const sep = devUrl.includes('?') ? '&' : '?';
    win.loadURL(`${devUrl}${sep}ec20Window=1`);
  } else {
    // 打包态与主窗口同一 renderer 产物；query 标记只多一个参数。
    win.loadFile(path.join(__dirname, '../../renderer/main_window/index.html'), {
      query: { ec20Window: '1' },
    });
  }
  return { ok: true };
}

/** 关闭 EC20 独立窗口（幂等；主窗口销毁/应用退出也走这里）。 */
function closeEc20Window() {
  const win = ec20Window;
  ec20Window = null;
  if (win && !win.isDestroyed()) {
    win.close();
  }
  return { ok: true };
}

/**
 * 启动/重连前的停用判定：读取 D1 设备行交给纯函数 bootPolicy.ts。
 * 读库失败按 fail-open 正常发现（EC20 缺失不影响启动；停用开关不是安全边界）。
 */
function ec20BootDecision() {
  try {
    return decideEc20ServiceBoot(listEc20Devices());
  } catch (e) {
    console.warn('[EC20] 读取设备停用状态失败，按正常发现启动:', (e && e.message) || e);
    return { start: true, reason: 'read-failed' };
  }
}

function startEc20Service() {
  if (ec20Service) return;
  // 2026-11-25：设备管理里全部 EC20 都已关闭连接 ⇒ 不启动串口服务（浮层图标
  // 随 list.enabled=false 消失）；无设备行仍走正常发现。启用后由 setEnabled 启动。
  const decision = ec20BootDecision();
  if (!decision.start) {
    console.log('[EC20] 全部已登记设备均已在设备管理中停用，跳过服务启动');
    return;
  }
  // P1-4：启动对账必须在任何通话/录音事件之前完成（callAudioService.boot 在 4s 后）：
  //  - 上次崩溃遗留的 ringing/active calls 行诚实收口；
  //  - EC20 capturing 录音由 EC20 自行认领（aborted + 保留证据），
  //    不交给手机录音链的 markAbortedOnBoot/listAbortedForRepair 语义。
  // 失败不阻断服务启动（对账失败只是少收口一次，下次启动可重跑）。
  try {
    const reconciled = reconcileEc20CrashState();
    if (reconciled.calls > 0 || reconciled.recordings > 0) {
      console.log(
        `[EC20] 启动对账：收口 ${reconciled.calls} 条非终态通话、认领 ${reconciled.recordings} 条未封存录音`,
      );
    }
  } catch (e) {
    console.error('[EC20] 启动对账失败:', (e && e.message) || e);
  }
  try {
    ec20Service = createEc20Service({
      // P1-S2a：入站短信控制器。三连后处理动作与 ADB 手机链同源（smsPipeline 单源）；
      // 法院链接按需 import（模块顶层不拉网络/设备依赖）；日志前缀用 display_name，
      // 完整 IMEI 绝不进日志。
      createInboundSms: (ctx) => createSmsInboundController({
        imei: ctx.imei,
        displayName: ctx.displayName,
        command: ctx.command,
        isAlive: ctx.isAlive,
        insertSms: addSms,
        pushNotification,
        forwardSmsViaRules,
        // P1-4 红线：EC20 转发链路仍会经 lcm.npaicu.cn 第三方代理（架构宪法第 1 条
        // 禁止项），**用户裁决前默认关闭**。显式设置 ec20_forward_enabled=true 才启用；
        // 只影响 EC20，手机转发规则与既有代理实现零改动。court/push 不受此开关影响。
        forwardEnabled: getSetting('ec20_forward_enabled', 'false') === 'true',
        processCourtLinks: async (smsId, smsContent, serial, meta) => {
          const { processSmsCourtLinks } = await import('./courtPdfDownloader.js');
          // 2026-12-01 法院签收回执 v2/A2：仅 live 自动签收（drain 历史补收不签收）；
          // 号码候选走 EC20 现有 effectivePhone 投影（resolveDeviceOwnNumbers 的
          // ec20: 分支，CNUM 优先 / SIM 手工档案兜底）。
          // P1-1 收口：EC20 入站 PDU 恒为接收，但仍与 Android 适配器同口径防御性
          // 排除发送方向（direction 由 smsPipeline 的 meta 透传）。
          return processSmsCourtLinks(smsId, smsContent, serial, undefined, {
            receipt: meta?.source === 'live' && meta?.direction !== '发送',
            resolveReceiptPhones: () => resolveDeviceOwnNumbers(`ec20:${ctx.imei}`),
          });
        },
        // P1-S2c：全局新短信事件（任意页面横幅的数据源）。控制器保证：只在完整
        // 消息首次持久化成功后触发、预览已截断、无完整 IMEI/全文。只广播 live
        // （CMTI）；CMGL 历史补收 historical=true 不广播（防启动/重连排空刷屏）。
        onNewInboundSms: (event) => {
          if (!event || event.historical) return;
          const payload = {
            smsId: event.smsId,
            number: event.number,
            preview: event.preview,
            time: event.time,
            displayName: event.displayName,
            deviceIdMasked: event.deviceIdMasked,
          };
          BrowserWindow.getAllWindows().forEach((window) => {
            window.webContents.send('ec20:sms-arrived', payload);
          });
          // Windows 本地通知（live 新短信）：history 已在上方早退，绝不因启动/重连
          // 排空刷屏。展示设备别名 + 发件号码 + 已截断预览；showLocalNotification
          // 内部尊重 local_notification_enabled。点击聚焦主窗口（只提醒，不标记已读）。
          // 交互式回复（本卡）：内联输入直接回发给发件号码；失败如实记录（绝不泄露正文）。
          showLocalNotification(
            '新短信',
            `${event.displayName} · ${event.number}：${event.preview}`,
            () => {
              // 点击兜底（P1-U2）：Toast 不派发 reply 时仍能开 dock 并预填发件号码；
              // 只是导航，绝不自动发送/已读。
              focusMainWindowForEc20NotificationClick('sms', event.number, event.displayName);
            },
            {
              hasReply: true,
              replyPlaceholder: '回复短信…',
              onReply: (replyText) => {
                const text = typeof replyText === 'string' ? replyText.trim() : '';
                if (!text) {
                  console.warn('[EC20] 短信回复为空，未发送');
                  return;
                }
                if (!ec20Service) {
                  console.warn('[EC20] 短信回复失败：EC20 服务未启动');
                  return;
                }
                // destination 用事件里的发件号码（库内归一形态）；正文只进 AT/库，不进日志。
                ec20Service.sendSms({ destination: event.number, text }).then((result) => {
                  if (!result || !result.ok) {
                    console.warn(`[EC20] 短信回复失败：${(result && result.error) || '未知错误'}`);
                  }
                }).catch((e) => {
                  console.warn('[EC20] 短信回复异常：', (e && e.message) || e);
                });
              },
            },
          );
        },
        emitError: (e) => console.error('[EC20] 短信后处理失败:', (e && e.message) || e),
        log: console,
        logSerial: ctx.displayName,
      }),
      // P1-S2b：出站短信控制器。发件箱先落库再 CMGS；推送/日志只用 display_name。
      // **push-only**：不接转发/法院链——EC20 转发链路仍经 lcm.npaicu.cn
      // 第三方代理（架构宪法第 1 条禁止项），由控制器内部以 no-op +
      // forward:false/court:false 双保险封死。SQL 只在 store.ts。
      createOutboundSms: (ctx) => createSmsOutboundController({
        imei: ctx.imei,
        displayName: ctx.displayName,
        command: ctx.command,
        isAlive: ctx.isAlive,
        store: createEc20OutboxStoreAdapter(),
        insertSms: addSms,
        pushNotification,
        bootEpoch: ec20BootEpoch,
        emitError: (e) => console.error('[EC20] 出站短信后处理失败:', (e && e.message) || e),
        log: console,
        logSerial: ctx.displayName,
      }),
      // P1-S3a：通话/四路音频/录音控制器。音频端点解析与 AT 命令全部在控制器内；
      // 录音只经 insertCapturing/finalizeRecording 单口（不 import callAudioService）。
      createCall: (ctx) => createEc20CallController({
        imei: ctx.imei,
        displayName: ctx.displayName,
        atPnpId: ctx.atPnpId,
        command: ctx.command,
        isAlive: ctx.isAlive,
        // 2026-11-25：录音 owner 取服务实时有效本机号码（CNUM 优先 / SIM 手工档案兜底）。
        getPhoneNumberOwner: ctx.getPhoneNumberOwner,
        store: createEc20CallStoreAdapter(),
        // EC20 来电 Windows 本地通知（用户要求）：控制器保证每个新来电只回调一次
        //（重复 RING/呼叫等待/接听不再触发）。标题「来电」+ 设备别名 + 号码；
        // showLocalNotification 内部尊重 local_notification_enabled；点击聚焦主窗口。
        // 交互式按钮（本卡）：接听/拒接只在用户点击 onAction 时执行——
        // **通知本身绝不自动接听**（自动接听在架构上不存在）。
        // 失败（通话已结束/服务已停止）如实记录，不泄露 IMEI/号码以外内容。
        onIncomingCall: (event) => {
          const displayName = event?.displayName || ctx.displayName;
          const number = event?.number || '未知';
          showLocalNotification('来电', `${displayName}：${number}`, () => {
            // 点击兜底（P1-U2）：Toast 不派发 action 时仍能开 dock 并聚焦来电横幅；
            // 只是导航，绝不自动接听。
            focusMainWindowForEc20NotificationClick('call', number, displayName);
          }, {
            actions: [
              { type: 'button', text: '接听' },
              { type: 'button', text: '拒接' },
            ],
            onAction: (actionIndex) => {
              if (!ec20Service) {
                console.warn('[EC20] 来电操作失败：EC20 服务未启动');
                return;
              }
              let pending = null;
              if (actionIndex === 0) {
                pending = ec20Service.answerCall();
              } else if (actionIndex === 1) {
                pending = ec20Service.rejectCall();
              }
              if (!pending) return;
              pending.then((result) => {
                if (!result || !result.ok) {
                  const actionLabel = actionIndex === 0 ? '接听' : '拒接';
                  console.warn(`[EC20] 来电${actionLabel}失败：${(result && result.error) || '未知错误'}`);
                }
              }).catch((e) => {
                console.warn('[EC20] 来电操作异常：', (e && e.message) || e);
              });
            },
          });
        },
        audio: {
          // P1-U2：用 getter 在**每次呼叫建立时**重新读取设置——用户在 dock 保存
          // 宿主端点后，下一次拨号/接听立即生效，无需重连/重启（空值 = 自动选择：
          // 物理默认优先，排除 EC20 UAC/虚拟设备；规则唯一出处 hostAudioSelection）。
          get hostMic() { return ec20HostAudioSelector('ec20_host_mic'); },
          get hostSpeaker() { return ec20HostAudioSelector('ec20_host_speaker'); },
        },
        recordings: {
          rootDir: ec20RecordingRoot(),
          store: createEc20CallRecordingStoreAdapter(),
          io: createEc20CallRecordingIo(),
          // 2026-11-25：每设备录音开关（服务注入的实时行 getter，每通开始时取一次）。
          // 关闭只停 WAV/录音行/ASR，四路音频与通话照常。
          isEnabled: ctx.getRecordingEnabled,
        },
        // P1-1：封存后走既有 callAudioTranscribe（与手机录音同一条 asrQueue 路径）。
        // EC20 模块自身不 import callAudioService/asrQueue（守卫测试钉）；
        // 控制器只在 frames>0 且 status=finalized 时回调，失败/空录音绝不入队。
        onRecordingFinalized: (recordingId, callId) => {
          const queued = callAudioTranscribe(recordingId);
          if (queued.ok) {
            console.log(`[EC20] 通话录音已封存并入 ASR 队列: recording=${recordingId} call=${callId}`);
          } else {
            console.warn(
              `[EC20] 通话录音已封存，但 ASR 队列未启动（未入队）: recording=${recordingId} call=${callId}`,
            );
          }
        },
        onAudioError: (e) => console.error('[EC20] 通话音频失败:', (e && e.message) || e),
        onError: (e) => console.error('[EC20] 通话控制器异常:', (e && e.message) || e),
      }),
      onInboundError: (e) => console.error('[EC20] 入站短信控制器异常:', (e && e.message) || e),
      onOutboundError: (e) => console.error('[EC20] 出站短信控制器异常:', (e && e.message) || e),
      onCallError: (e) => console.error('[EC20] 通话控制器异常:', (e && e.message) || e),
    });
  } catch (e) {
    // 构造期异常（例如原生依赖缺失）：记日志即可，ec20:status 仍返回 stopped 快照
    console.error('[EC20] 服务构造失败:', (e && e.message) || e);
    ec20Service = null;
    return;
  }
  ec20Service
    .start()
    .then((s) => {
      console.log(`[EC20] start: state=${s.state}${s.lastError ? ` error=${s.lastError}` : ''}`);
    })
    .catch((e) => {
      // start() 契约永不 reject；这里只是最后一道日志防线
      console.error('[EC20] start failed:', (e && e.message) || e);
    });
}

/**
 * P1-3：EC20 有界退出（可 await）。先摘掉单例（IPC 立即看到 stopped 快照），
 * 再等 service.stop() 完成「停采→封 WAV→写库→CHUP→QPCMV=0→关串口」。
 * service.stop 自身有 4.5s 预算；before-quit 另有 5s 硬上限（见 EC20_SHUTDOWN_BUDGET_MS）。
 */
async function stopEc20Service() {
  const service = ec20Service;
  ec20Service = null;
  if (!service) return;
  try {
    await service.stop();
  } catch (e) {
    console.warn('[EC20] stop failed:', (e && e.message) || e);
  }
}

/** ec20:status：始终返回 status 快照（absent/stopped 也是合法状态）。 */
function ec20StatusEnvelope() {
  try {
    const status = ec20Service ? ec20Service.getStatus() : ec20StoppedStatus();
    return { ok: true, status };
  } catch (e) {
    return { ok: false, status: ec20StoppedStatus(), error: String((e && e.message) || e) };
  }
}

ipcMain.handle('ec20:status', async () => ec20StatusEnvelope());

// ec20:list（P1-1 / P1-S1 polish）：全部已登记 EC20 设备（含缺席/离线）。
// 服务缺席（null/构造失败/已停止）也继续从 D1 store 列出持久化设备——
// 「服务没起来」不等于「没有设备」。读数/脱敏/信封全在 src/ec20/service.ts
// （ec20DeviceListEnvelope），本文件零 SQL、零投影；完整 IMEI 绝不跨 IPC。
ipcMain.handle('ec20:list', async () => ec20DeviceListEnvelope(ec20Service));

// ec20:openWindow / ec20:closeWindow（2026-11-25）：主窗口浮层图标点击 → 独立 EC20
// 窗口。单例聚焦、关闭仅销毁本窗口；信封 {ok}|{ok:false,error}，永不 reject。
ipcMain.handle('ec20:openWindow', async () => {
  try {
    return openEc20Window();
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

ipcMain.handle('ec20:closeWindow', async () => {
  try {
    return closeEc20Window();
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

// ec20:rename（EC20-U2/A3）：设备改名。名称唯一源＝ec20_devices.display_name（不写
// device_names）；校验/持久化/刷新全在 service.renameDevice，主进程只做服务委派 +
// 最后一道 try/catch（信封永不 reject）。完整 IMEI 不跨 IPC。
ipcMain.handle('ec20:rename', async (_event, displayName) => {
  if (!ec20Service) return { ok: false, error: 'EC20 服务未启动，无法改名' };
  try {
    return await ec20Service.renameDevice(displayName);
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

// ec20:setEnabled（2026-11-25）：设备管理「连接开关」。入参只接受 {imeiMasked?, enabled}
// （完整 IMEI 不跨 IPC）；省略掩码时按当前活动设备/唯一已登记设备解析，多台歧义一律
// fail loud。停用前若通话非 idle 则拒绝（绝不切断通话），且目标必须是当前活动设备
// （串口服务为单例，绝不因停用另一台设备而误停活动服务）；停用 = 持久化 → 停
// 服务/串口 → 关窗口；启用 = 持久化 → 启动或重连服务。信封 {ok,enabled}|{ok:false,error}，永不 reject。
ipcMain.handle('ec20:setEnabled', async (_event, input) => {
  try {
    if (!input || typeof input !== 'object' || typeof input.enabled !== 'boolean') {
      return { ok: false, error: '参数无效：enabled 必须是布尔值' };
    }
    const rows = listEc20Devices();
    const activeImeiMasked = ec20Service ? ec20Service.getStatus().imeiMasked : null;
    const target = resolveEc20EnableTarget({
      rows,
      imeiMasked: input.imeiMasked,
      activeImeiMasked,
    });
    if (!target.ok) return { ok: false, error: target.error };
    if (!input.enabled) {
      const gate = checkEc20DisableAllowed(ec20Service ? ec20Service.getCallState() : null);
      if (!gate.ok) return { ok: false, error: gate.error };
      // 串口服务是单例：目标必须是当前活动设备；无活动标识时只允许唯一设备行。
      // 闸门失败绝不落库/停服务（否则会误停另一台设备的串口）。
      const targetGate = checkEc20DisableTarget({
        rows,
        targetImei: target.row.imei,
        requestedImeiMasked: input.imeiMasked,
        activeImeiMasked,
      });
      if (!targetGate.ok) return { ok: false, error: targetGate.error };
      setEc20Enabled(target.row.imei, false);
      await stopEc20Service();
      closeEc20Window();
      return { ok: true, enabled: false };
    }
    setEc20Enabled(target.row.imei, true);
    if (ec20Service) {
      // 已在运行（例如另一台仍启用）：立即重连，让新启用设备的串口被重新枚举。
      void ec20Service.reconnect().catch((e) => {
        console.warn('[EC20] 启用后重连失败:', (e && e.message) || e);
      });
    } else {
      startEc20Service();
    }
    return { ok: true, enabled: true };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

// ec20:setRecordingEnabled（2026-11-25）：采集状态卡「录音」开关（每设备）。
// 与连接开关完全独立：只写 ec20_devices.record_enabled，不启动/停止服务、不关窗；
// 连接停用（服务为 null）也能切（service.ts 信封回退到持久化 store）。
// 入参只接受 {imeiMasked?, enabled}（完整 IMEI 不跨 IPC）；目标解析/落库/信封收敛
// 唯一出处 = ec20SetRecordingEnabledEnvelope（永不 reject）。
ipcMain.handle('ec20:setRecordingEnabled', async (_event, input) => {
  try {
    return ec20SetRecordingEnabledEnvelope(ec20Service, input);
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

// ec20:simPhoneSet（2026-11-25）：手工本机号码绑定当前 SIM（ICCID 优先/IMSI 兜底）。
// 唯一落点 = ec20_sim_profiles（service.setSimPhone）；绝不写 ec20_devices.phone_number
// 或全局 settings.ec20_phone_number。空串 = 清空；无 SIM 身份 fail closed。
// 信封 {ok:true,status}|{ok:false,error}，永不 reject。
ipcMain.handle('ec20:simPhoneSet', async (_event, input) => {
  if (!ec20Service) return { ok: false, error: 'EC20 服务未启动，无法设置本机号码' };
  try {
    return await ec20Service.setSimPhone(input);
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

// ec20:audioDevices（P1-U2）：宿主音频端点只读枚举（decibri 惰性适配、不开流）。
// 形状/失败收敛唯一出处 = src/ec20/audioDevices.ts（Ec20AudioDevicesEnvelope）；
// 本注册点一行直通，绝不把枚举异常抛进 IPC。
ipcMain.handle('ec20:audioDevices', async () => listEc20AudioDevices());

// ── A1 音频设置/测试（2026-11-25）：试麦 + 试听 ─────────────────────────────
// 单例测试器：端口经 audioTest 默认工厂惰性加载 decibri；EC20 UAC 端点拒绝名单
// 来自**只读**注册表快照（不写注册表、不碰 ADB/业务库；测试不落 call_recordings）。
// 通话态门禁直接读 ec20Service.getCallState（裁决唯一出处=通话控制器），
// 服务缺席视为无通话（可测试），读取异常由测试器 fail closed。
let ec20AudioTester = null;
function getEc20AudioTester() {
  if (ec20AudioTester) return ec20AudioTester;
  ec20AudioTester = createEc20AudioTester({
    getEc20Guids: async () => collectEc20UacGuids(await readWindowsAudioRegistryRaw()),
    isCallActive: () => {
      if (!ec20Service) return false;
      const state = ec20Service.getCallState();
      return !!state && state.phase !== 'idle';
    },
    emitLevel: (event) => sendToRenderer(EC20_AUDIO_TEST_LEVEL_CHANNEL, event),
  });
  return ec20AudioTester;
}

// 试麦：显式端点 + 5s 自动停 + 100ms RMS 电平事件。信封永不 reject：
// 测试器自身收敛 typed failure，这里再兜一层（跨 IPC 边界绝不出现 rejection）。
ipcMain.handle('ec20:audioTestMicStart', async (_event, input) => {
  try {
    return await getEc20AudioTester().startMic(input);
  } catch (e) {
    return { ok: false, code: 'mic-start-failed', error: String((e && e.message) || e) };
  }
});

// 试麦停止：幂等。测试器未创建 = 无测试在跑，直接 ok。
ipcMain.handle('ec20:audioTestMicStop', async () => {
  try {
    return ec20AudioTester ? await ec20AudioTester.stopMic() : { ok: true };
  } catch (e) {
    return { ok: false, code: 'mic-stop-failed', error: String((e && e.message) || e) };
  }
});

// 试听：显式输出端点播放 500–1000ms 低音量短音；不改系统默认端点。
ipcMain.handle('ec20:audioTestSpeaker', async (_event, input) => {
  try {
    return await getEc20AudioTester().playSpeaker(input);
  } catch (e) {
    return { ok: false, code: 'speaker-play-failed', error: String((e && e.message) || e) };
  }
});

// ec20:smsSend（P1-S2b）：EC20 发送短信。校验/落 outbox/CMGS/入库/推送全在
// src/ec20/smsOutbound.ts；本文件只做服务委派 + 最后一道 try/catch。
// 信封 {ok,outboxId,smsId?,status,error?}（形状唯一出处 smsOutbound.ts），永不 reject。
ipcMain.handle('ec20:smsSend', async (_event, input) => {
  const outboxId =
    input && typeof input === 'object' && typeof input.outboxId === 'string'
      ? input.outboxId
      : '';
  try {
    if (!ec20Service) {
      return createSmsSendFailureResult(outboxId, 'EC20 服务未启动');
    }
    return await ec20Service.sendSms(input);
  } catch (e) {
    return createSmsSendFailureResult(outboxId, String((e && e.message) || e));
  }
});

// ── EC20 通话 P1-S3a（2026-11-23）──────────────────────────────────────────
// 信封形状唯一出处 = src/ec20/callTypes.ts；本文件只做服务委派 + 最后一道 try/catch。
// 无 UI 组件；号码校验/ATD/ATA/QPCMV/音频/录音全在 src/ec20/callController.ts。
function ec20CallStateEnvelope() {
  try {
    const state = ec20Service ? ec20Service.getCallState() : ec20CallIdleState();
    return { ok: true, state };
  } catch (e) {
    return ec20CallFailure(e, ec20CallIdleState());
  }
}

ipcMain.handle('ec20:callState', async () => ec20CallStateEnvelope());

ipcMain.handle('ec20:callDial', async (_event, input) => {
  if (!ec20Service) return ec20CallFailure('EC20 服务未启动，拨号未执行', ec20CallIdleState());
  try {
    return await ec20Service.dialCall(input);
  } catch (e) {
    return ec20CallFailure(e, ec20Service.getCallState());
  }
});

ipcMain.handle('ec20:callAnswer', async () => {
  if (!ec20Service) return ec20CallFailure('EC20 服务未启动，接听未执行', ec20CallIdleState());
  try {
    return await ec20Service.answerCall();
  } catch (e) {
    return ec20CallFailure(e, ec20Service.getCallState());
  }
});

ipcMain.handle('ec20:callReject', async () => {
  if (!ec20Service) return ec20CallFailure('EC20 服务未启动，拒接未执行', ec20CallIdleState());
  try {
    return await ec20Service.rejectCall();
  } catch (e) {
    return ec20CallFailure(e, ec20Service.getCallState());
  }
});

ipcMain.handle('ec20:callHangup', async () => {
  if (!ec20Service) return ec20CallFailure('EC20 服务未启动，挂断未执行', ec20CallIdleState());
  try {
    return await ec20Service.hangupCall();
  } catch (e) {
    return ec20CallFailure(e, ec20Service.getCallState());
  }
});

// ec20:reconnect：手动重连（重新枚举→打开→重放初始化）。信封 {ok,status,error}，永不 reject。
// 2026-11-25：尊重设备管理停用状态——全部停用时不自动拉起服务，明确回 stopped 快照。
ipcMain.handle('ec20:reconnect', async () => {
  const decision = ec20BootDecision();
  if (!decision.start) {
    if (ec20Service) await stopEc20Service();
    return {
      ok: false,
      status: ec20StoppedStatus(),
      error: 'EC20 已在设备管理中停用，未执行重连',
    };
  }
  if (!ec20Service) startEc20Service();
  if (!ec20Service) {
    return { ok: false, status: ec20StoppedStatus(), error: 'EC20 服务不可用' };
  }
  try {
    const status = await ec20Service.reconnect();
    const ok = status.state === 'ready';
    return { ok, status, error: ok ? null : status.lastError || status.state };
  } catch (e) {
    return {
      ok: false,
      status: ec20Service.getStatus(),
      error: String((e && e.message) || e),
    };
  }
});

// ④ parity 收口（2026-09-19）：getCalls / getCallsCount 死通道随 handler 删除
// （渲染层零消费取证见 ④ parity 回报；通话唯一读口 call:query）。

ipcMain.handle('getSmsGroups', async (_event, limit = 100, offset = 0) => {
  return getSmsGroups(limit, offset);
});

ipcMain.handle('getSmsGroupsCount', async () => {
  return getSmsGroupsCount();
});

ipcMain.handle('getSmsByNumber', async (_event, number, limit = 500) => {
  return getSmsByNumber(number, limit);
});

ipcMain.handle('searchSms', async (_event, keyword, limit = 500) => {
  return searchSms(keyword, limit);
});

ipcMain.handle('pinSmsNumber', async (_event, number) => {
  pinSmsNumber(number);
  return { success: true };
});

ipcMain.handle('unpinSmsNumber', async (_event, number) => {
  unpinSmsNumber(number);
  return { success: true };
});

// T13 ④a（任务书《开发任务书-通信组-M3.md》§4.1）：通信域统一读通道。
// 实现唯一在 database.js queryCommTable 族（envelope {rows,total} + 排序常量
// COMM_QUERY_ORDER 都在那），本处一律一行直通（§3.7 零逻辑纪律）。
// 非法 limit/offset 回 { error }（queryDocuments 同口径），不是 envelope。
ipcMain.handle('sms:query', async (_e, input = {}) => querySms(input));

ipcMain.handle('call:query', async (_e, input = {}) => queryCalls(input));

ipcMain.handle('mms:query', async (_e, input = {}) => queryMms(input));

ipcMain.handle('mms:attachments', async (_e, input = {}) => queryMmsAttachments(input));

// ⑤ parity 收口（2026-09-19）：旧转发规则通道 addRule / updateRule / deleteRule /
// getRules 整链删除（envelope 四通道 rule:add|update|delete|list 为唯一 IPC 出口，
// 零消费取证见 parity 回报单；database.js 同名四函数仍由下方 initRuleService DI
// 注入消费，导出不动——不变量 5：pusher 转发链零改）。
// ⑤a rule:* 新通道（任务书 §4.1/§4.2）：array⇄JSON 转换与入参校验唯一出处 =
// src/ruleService.ts（DB 仍存 JSON 字符串；pusher 转发消费链零改，不变量 5）。
// schema 零变更（Q 裁决：不加 enabled 列）。本注册点一行直通。
ipcMain.handle('rule:list', async () => listRules());
ipcMain.handle('rule:add', async (_e, rule) => addRuleSafe(rule));
ipcMain.handle('rule:update', async (_e, input) => updateRuleSafe(input));
ipcMain.handle('rule:delete', async (_e, input) => deleteRuleSafe(input));

// T9a 写侧收敛：双写删除。映射命中（Android serial / ip:port）→ 只写
// devices.display_name 并清同名旧 device_names 行；未命中（iOS udid 等，
// 暂无 ios: canonical 族）→ 有据例外照旧写旧表（stores/iosImport.ts:302 有
// setDeviceName(udid,…) 活调用，⑤ parity 取证确认保留）。全部写口径唯一出处 =
// deviceRepository.setDeviceAlias。返回形状不变。
/** @deprecated 旧通道（⑤a）：新代码用 device:setDisplayName（canonical 唯一写口，T9a/T11-B1）；
 *  ⑤ parity 零消费取证未通过（iOS rename/alias 仍经 IosBridge 活消费）→ 本通道保留 */
ipcMain.handle('setDeviceName', async (_event, serial, displayName) => {
  return deviceRepository.setDeviceAlias(serial, displayName);
});

// T9a 读侧收敛：键集 = 旧 device_names 全部键 ∪ device_transports 全部 serial
// ∪ devices 全部 canonicalId；值 = resolveDeviceLabel(键)，null 剔除。
// Record<string,string> 契约不变（preload/types.d.ts 未动）。
/** @deprecated 旧通道（⑤a）：别名展示读口 = device:list 行内 label；
 *  ⑤ parity 零消费取证未通过（stores/iosImport.ts:285 活消费）→ 本通道保留 */
ipcMain.handle('getAllDeviceNames', async () => {
  return resolveAllDeviceLabels();
});

// T9a：`getDeviceName` IPC handler 已摘除——preload 桥在 T8 已删、渲染层零调用、
// main 内部零消费；database.js 的同名函数仅剩一行委托 resolveDeviceLabel
//（消费方 test/ios/database.test.js）。单键读一律走 deviceLabels.resolveDeviceLabel。

// IPC Handlers for push notifications
ipcMain.handle('testPush', async () => {
  const result = await pushNotification('测试推送', { '状态': '连接正常', '时间': new Date().toLocaleString() });
  return result;
});

ipcMain.handle('testLocalNotification', async () => {
  showLocalNotification('🔔 测试通知', '如果你看到这条消息，说明本地通知功能正常！');
  return { success: true };
});

ipcMain.handle('getNtpTime', async () => {
  return getNtpTime();
});

ipcMain.handle('testWecomWebhook', async (_event, url) => {
  const result = await sendWecomWebhook(url, '测试推送', { '状态': '连接正常', '时间': new Date().toLocaleString() });
  return result;
});

ipcMain.handle('testTelegram', async (_event, botToken, chatId) => {
  const result = await sendTelegramMessage(botToken, chatId, '测试推送', { '状态': '连接正常', '时间': new Date().toLocaleString() });
  return result;
});

// IPC: Court PDF documents
// ③b parity 摘除（2026-09-18）：旧读通道 getCourtDocuments / getCourtDocumentsCount 已删
// （渲染层零消费者取证见任务书卡报告；读面唯一出口 documents:query / documents:count）。

ipcMain.handle('verifyCourtDocumentPaths', async () => {
  return verifyAndRepairCourtDocumentPaths();
});

/**
 * Repair court documents whose files are missing on disk by re-downloading
 * them from the 12368 court URLs in their originating SMS.
 *
 * Workflow:
 *   1. Query the DB for all court_documents whose `file_path` no longer points
 *      at an existing file, joined with the originating SMS row.
 *   2. For each missing record:
 *        a. Extract the 12368 URL from the SMS content (preferred, since it
 *           gives the live parameters). Fall back to the record's
 *           `original_url` if the SMS is unavailable.
 *        b. Call `checkAndProcessCourtLinks` to re-download into the current
 *           `court_download_dir`. Use the original `sms_id` as the file-suffix
 *           so we don't collide with newly downloaded copies.
 *   3. Re-run `verifyAndRepairCourtDocumentPaths` to update each DB row's
 *      `file_path` to the new on-disk location (using the improved
 *      case-number-scoped lookup that now matches `_<smsId>` suffixes).
 *
 * Sends `repair-progress` events to the renderer so the UI can show
 * per-record status. Returns the final summary.
 */
ipcMain.handle('repairMissingCourtDocuments', async (event) => {
  const sender = event.sender;
  const send = (payload) => {
    if (sender && !sender.isDestroyed()) sender.send('repair-progress', payload);
  };

  let downloader;
  try {
    downloader = await import('./courtPdfDownloader.js');
  } catch (e) {
    return { success: false, error: '加载法院文书下载器失败: ' + e.message };
  }
  const { extractCourtUrls, extractCaseNumber, checkAndProcessCourtLinks } = downloader;

  const downloadDir = resolveCourtDownloadDir();
  const missing = getMissingCourtDocuments();

  if (missing.length === 0) {
    return { success: true, count: 0, downloaded: 0, failed: 0, results: [], verifyResult: null };
  }

  send({ phase: 'start', total: missing.length, downloadDir });

  const results = [];
  let downloadedCount = 0;
  let failedCount = 0;

  for (let i = 0; i < missing.length; i++) {
    const m = missing[i];
    send({ phase: 'progress', index: i, total: missing.length, id: m.id, document_name: m.document_name });

    // Resolve URL: prefer the live SMS, fall back to the stored original_url.
    let urls = [];
    let caseNumber = m.case_number || null;
    if (m.sms_content) {
      urls = extractCourtUrls(m.sms_content);
      if (!caseNumber) caseNumber = extractCaseNumber(m.sms_content) || null;
    }
    if (urls.length === 0 && m.original_url) {
      urls = [m.original_url];
    }

    if (urls.length === 0) {
      results.push({ id: m.id, document_name: m.document_name, status: 'skip', reason: 'no URL (sms_content empty and original_url empty)' });
      failedCount++;
      continue;
    }

    try {
      // 2026-11-20 同名覆盖修复：sms_id 不再用于文件名后缀（同名消歧归
      // assignCourtFileNames/落盘防覆盖），这里不再传 m.sms_id。
      const files = await checkAndProcessCourtLinks(m.sms_content || '', downloadDir, caseNumber);
      // Also try each individual stored URL if the SMS extraction yielded nothing
      // (e.g. SMS content no longer available, only original_url is set).
      if (files.length === 0) {
        for (const url of urls) {
          const single = await downloader.processCourtLink(url, downloadDir, caseNumber);
          files.push(...single);
        }
      }
      if (files.length > 0) {
        downloadedCount++;
        results.push({
          id: m.id,
          document_name: m.document_name,
          status: 'ok',
          case_number: caseNumber,
          files: files.map(f => ({ name: f.name, filePath: f.filePath, fileSize: f.fileSize })),
        });
      } else {
        failedCount++;
        results.push({
          id: m.id,
          document_name: m.document_name,
          status: 'no-files',
          case_number: caseNumber,
          reason: 'API returned no documents (link may have expired)',
        });
      }
    } catch (e) {
      failedCount++;
      results.push({ id: m.id, document_name: m.document_name, status: 'error', error: e.message });
    }

    // Small breath between calls so we don't hammer the court API.
    await new Promise(r => setTimeout(r, 300));
  }

  // Re-run verify so each successfully downloaded file gets its file_path
  // re-pointed to the new on-disk location.
  send({ phase: 'verify' });
  const verifyResult = verifyAndRepairCourtDocumentPaths();

  send({ phase: 'done', downloaded: downloadedCount, failed: failedCount, total: missing.length });

  return {
    success: true,
    count: missing.length,
    downloaded: downloadedCount,
    failed: failedCount,
    results,
    verifyResult: {
      repaired: verifyResult.repaired.length,
      missing: verifyResult.missing.length,
      downloadDir: verifyResult.downloadDir,
    },
  };
});

// ③b parity 摘除（2026-09-18）：getCourtDocumentGroups / getCourtDocumentsByCaseNumber /
// searchCourtDocumentsByCaseNumber 三通道已删（渲染层零消费者；documents:query 覆盖其形态）。
// getSubpoenaDocumentsByCaseNumber 保留：App 传票缓存（loadHearingSubpoenas）是唯一例外读面。
ipcMain.handle('getSubpoenaDocumentsByCaseNumber', async (_event, caseNumber, limit = 20) => {
  const { queryDocuments } = await import('./db/documentService');
  return queryDocuments({ caseNumber, onlySubpoena: true, limit }).rows;
});

ipcMain.handle('getAllCaseNumbers', async (_event, limit = 1000) => {
  return getAllCaseNumbers(limit);
});

// T17③a（§4.2 对照表）：手动归案写入 documents:assign；旧通道 updateCourtDocumentCaseNumber
// 已随 ③b parity 清单摘除（2026-09-18）。
async function documentsAssign(_event, docId, caseNumber) {
  updateCourtDocumentCaseNumber(docId, caseNumber);
  return { success: true };
}
ipcMain.handle('documents:assign', documentsAssign);

ipcMain.handle('getCourtDocumentsBySms', async (_event, smsId) => {
  // T17③a：薄转发（裸行→装饰行属纯增量列，短信页消费者兼容，任务书 §3.2）
  const { queryDocuments } = await import('./db/documentService');
  return queryDocuments({ smsId }).rows;
});

// ④a G 裁决（任务书 §4.1-7）：旧同名通道 'getCourtDocCountsBySms' 零消费者（grep 取证：
// 全仓 ipcRenderer.invoke 无该通道名；preload:111 是**同名桥→documents:smsCounts**，
// 见下方 T17③a「改名薄转发」handler，勿混）——本 handler 已删，database 查询函数保留。

// IPC: Court Hearings (开庭日历)
ipcMain.handle('addCourtHearing', async (_event, data) => {
  const id = addCourtHearing(data);
  // 开庭变动后同步案件的“下次开庭”（列表排序与提醒依赖它）
  if (data && data.case_number) {
    try { (await import('./db/caseService')).refreshCaseNextHearing(data.case_number); } catch (e) { console.error('[Hearing] next_hearing refresh failed:', e.message); }
  }
  return id;
});

ipcMain.handle('updateCourtHearing', async (_event, id, data) => {
  const ret = updateCourtHearing(id, data);
  // 新旧案号都要刷新（改案号时旧案件的 next_hearing_at 否则会悬挂）
  const names = [data && data.case_number, ret && ret.previousCaseNumber].filter(Boolean);
  if (names.length) {
    const { refreshCaseNextHearing } = await import('./db/caseService');
    for (const cn of new Set(names)) {
      try { refreshCaseNextHearing(cn); } catch (e) { console.error('[Hearing] next_hearing refresh failed:', e.message); }
    }
  }
  return { success: true };
});

ipcMain.handle('deleteCourtHearing', async (_event, id) => {
  // 案号由 deleteCourtHearing 返回值给出。旧实现用 getCourtHearings(500) 反查，
  // 而该查询按 hearing_time 升序取前 500 条（最旧的），删未来开庭时拿不到案号，
  // 会让 cases.next_hearing_at 悬挂在已删除的庭期上。
  const removed = deleteCourtHearing(id);
  const cn = removed && removed.caseNumber ? removed.caseNumber : null;
  if (cn) {
    try { (await import('./db/caseService')).refreshCaseNextHearing(cn); } catch (e) { console.error('[Hearing] next_hearing refresh failed:', e.message); }
  }
  return { success: true };
});

ipcMain.handle('getCourtHearings', async (_event, limit = 100, offset = 0) => {
  return getCourtHearings(limit, offset);
});

ipcMain.handle('getCourtHearingsCount', async () => {
  return getCourtHearingsCount();
});

ipcMain.handle('getCourtHearingsByMonth', async (_event, year, month) => {
  return getCourtHearingsByMonth(year, month);
});

ipcMain.handle('getUpcomingHearings', async (_event, limit = 50) => {
  return getUpcomingHearings(limit);
});

// IPC: Push court hearing to WeCom Smart Sheet
// ⑤ parity 取证定夺（2026-09-19）：pushCourtHearingToWecom / getNtpTime 渲染层仍有活消费
// （App.vue 逐条推送重试 / NTP 时钟校验），无 domain:action 替代通道 → 保留，不删。
ipcMain.handle('pushCourtHearingToWecom', async (_event, hearingData) => {
  return pushHearingToWecom(hearingData);
});

// ⑤a（K 裁决）：「立即同步全部开庭到企微」实现体抽为共享函数——hearing:pushNow
// 唯一 IPC 出口。⑤ parity 收口（2026-09-19）：旧 pushAllHearingsToWecom 通道
// （handler + preload 桥）整链删除，渲染层零消费取证见 parity 回报单。
// T7c 语义原样：配置缺失一次性拦截、
// 逐条推送计数汇总（计数改循环内累加，注册点/handler 零内存查询形态）。
async function pushAllHearingsCore() {
  if (!isSmartSheetConfigured()) {
    return { success: false, total: 0, succeeded: 0, failed: 0, message: '未配置企微智能表格 webhook，未执行推送' };
  }
  const hearings = getCourtHearings(10000, 0);
  const results = [];
  let succeeded = 0;
  let failed = 0;
  for (const hearing of hearings) {
    try {
      const r = await pushHearingToWecom(hearing);
      results.push({ id: hearing.id, ...r });
      if (r.success) succeeded += 1;
      else failed += 1;
    } catch (e) {
      results.push({ id: hearing.id, success: false, message: e.message });
      failed += 1;
    }
  }
  return { success: failed === 0, total: results.length, succeeded, failed, details: results };
}

// ⑤a hearing:pushNow（K 裁决）：包装既有全量推送实现，返回 {ok,pushed}|{ok:false,error,pushed}。
// pushed = 成功条数；失败原因优先取 core.message（配置缺失拦截语），否则汇总计数。
function pushNowEnvelope(core) {
  if (core.success) return { ok: true, pushed: core.succeeded };
  return {
    ok: false,
    pushed: core.succeeded,
    error: core.message || `推送失败 ${core.failed}/${core.total} 条`,
    total: core.total,
    failed: core.failed,
  };
}
ipcMain.handle('hearing:pushNow', async () => pushNowEnvelope(await pushAllHearingsCore()));

// IPC: PDF file picker for court hearing import
ipcMain.handle('openPdfPicker', async () => {
  const { dialog } = require('electron');
  const result = await dialog.showOpenDialog({
    properties: ['openFile'],
    filters: [{ name: 'PDF文件', extensions: ['pdf'] }],
  });
  if (!result.canceled && result.filePaths.length > 0) {
    return result.filePaths[0];
  }
  return null;
});

/* ============================================================================
 *  Manual Legal Document Upload
 *  ---------------------------
 *  Lets the user upload PDFs / images that they received outside of SMS
 *  (WeChat, email, paper scans, etc.). The flow mirrors the auto-downloader:
 *  - Files are copied to `<court_download_dir>/<case_number>/` so the storage
 *    layout is uniform across the app.
 *  - Each row is tagged with `source_type='manual_upload'` so it can be
 *    filtered out of the SMS-driven 法院文书 view.
 *  - Subpoena files (those whose name contains "传票") are flagged for the UI
 *    and can be auto-picked by the hearing calendar.
 * ========================================================================== */

// T17③a（§4.2 对照表）：写族实现挂在 documents:* 新通道上（documents:pickFiles/upload/delete/
// update/refreshCaseNumber；documents:assign、documents:autoArchive 分别在手动归案与 AI 归档段注册）；
// 旧通道名保留为**同一函数**的薄转发注册（@deprecated，③b/④ parity 后按清单摘除）。
async function documentsPickFiles() {
  const { pickFiles } = await import('./legalDocUpload.js');
  return await pickFiles();
}

async function documentsUpload(_event, items) {
  const { ingestMany } = await import('./legalDocUpload.js');
  const result = await ingestMany(items || []);

  // Best-effort local notification when at least one upload succeeded
  if (result.uploaded.length > 0 && mainWindow) {
    let body = `已上传 ${result.uploaded.length} 份法律文书`;
    if (result.subpoenas.length > 0) {
      body += `（含 ${result.subpoenas.length} 份传票）`;
    }
    showLocalNotification('\ud83d\udcdd 法律文书已上传', body, () => {
      if (mainWindow) { mainWindow.show(); mainWindow.focus(); }
    });
    // Also notify the renderer so the legal-doc page can refresh immediately
    mainWindow.webContents.send('legal-docs-uploaded', {
      uploaded: result.uploaded,
      subpoenas: result.subpoenas,
    });
  }
  return result;
}

async function documentsDelete(_event, id, removeFile) {
  const { removeOne } = await import('./legalDocUpload.js');
  return removeOne(id, removeFile !== false);
}

async function documentsUpdate(_event, id, fields) {
  const { updateCourtDocument } = await import('./database.js');
  updateCourtDocument(id, fields || {});
  return { success: true };
}

async function documentsRefreshCaseNumber(_event, id) {
  const { refreshCourtDocumentCaseNumber } = await import('./legalDocUpload.js');
  return refreshCourtDocumentCaseNumber(id);
}

ipcMain.handle('documents:pickFiles', documentsPickFiles);
ipcMain.handle('documents:upload', documentsUpload);
ipcMain.handle('documents:delete', documentsDelete);
ipcMain.handle('documents:update', documentsUpdate);
ipcMain.handle('documents:refreshCaseNumber', documentsRefreshCaseNumber);
// ③b parity 摘除（2026-09-18）：旧写入通道薄转发五连（pickLegalDocFiles/uploadLegalDocuments/
// deleteLegalDocument/updateLegalDocument/refreshLegalDocumentCaseNumber）已删；
// 渲染层唯一出口是 documents:pickFiles/upload/delete/update/refreshCaseNumber。

// T8（2026-09-17）：getLegalDocument* 读族五通道（Groups/ByCaseNumber/search/DownloadDir/Count）
// 渲染层零调用，已随 preload 桥一并摘除；database.js 的 *BySource 查询函数保留
// （legalDocUpload.js 仍用 getCourtDocumentsBySource / getCourtDocumentGroupsBySource；
//  getCourtDocumentsCountBySource 本卡后仅剩 database.js 导出，留待后续卡收编）。

// IPC: AI PDF extraction for court hearings
ipcMain.handle('extractHearingFromPdf', async (_event, pdfPath) => {
  const { extractHearingFromPdf } = await import('./aiPdf');
  // T10：apiConfig 组装（含 DeepSeek→Volcano 自动迁移）收敛到 settingsService，
  // 与 documents:autoArchive 共用同一实现；返回形状逐字不变。
  return await extractHearingFromPdf(pdfPath, loadVisionApiConfig());
});

// IPC: Auto-archive an unassigned court document by OCR'ing its case number with LLM
async function documentsAutoArchive(_event, docId, pdfPath) {
  const { extractCaseNumberFromPdf } = await import('./aiPdf');
  // T10：与 extractHearingFromPdf 共用 settingsService 的 apiConfig 组装（重复段归一）。
  const result = await extractCaseNumberFromPdf(pdfPath, loadVisionApiConfig());
  if (result.success && result.caseNumber) {
    updateCourtDocumentCaseNumber(docId, result.caseNumber);
    return { success: true, caseNumber: result.caseNumber };
  }
  return { success: false, message: result.error || '未识别到案号' };
}
ipcMain.handle('documents:autoArchive', documentsAutoArchive);
// ③b parity 摘除（2026-09-18）：旧通道 autoArchiveCourtDocument 薄转发已删。

// D14-2：手动触发文书 OCR 全量文本提取（调试/重试用；自动触发在入库富化路径）。
// 实现体在 documentService（与自动队列同一串行执行体、同一份 SQL 与护栏），
// 本 handler 只做薄转发——court_documents 的 SELECT * 出处仍只两处（守卫 T12-D）。
ipcMain.handle('documents:ocrFullText', async (_event, docId) => {
  const { ocrDocumentFullText } = await import('./db/documentService');
  return ocrDocumentFullText(Number(docId) || 0);
});

// D14-3：手动触发法院电话提取（调试/重试用；自动触发在 OCR 成功分支）。
// 薄转发——court_documents 行读仍在 documentService（main.js 的 SELECT * 出处守卫，
// 见 test/ipcGuards.test.ts T12-D 白名单：本 handler 不得自己查库）。
ipcMain.handle('documents:extractPhones', async (_event, docId) => {
  const { extractCourtPhonesForDocument } = await import('./db/documentService');
  return extractCourtPhonesForDocument(Number(docId) || 0);
});

ipcMain.handle('openCourtDownloadDir', async () => {
  const { dialog } = require('electron');
  const currentDir = resolveCourtDownloadDir();
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory', 'createDirectory'],
    defaultPath: currentDir,
  });
  if (!result.canceled && result.filePaths.length > 0) {
    return result.filePaths[0];
  }
  return null;
});

ipcMain.handle('openFilePath', async (_event, filePath) => {
  const { shell } = require('electron');
  if (!filePath) return { success: false, error: '文件路径为空' };
  if (!fs.existsSync(filePath)) {
    return { success: false, error: `文件不存在: ${filePath}` };
  }
  const err = await shell.openPath(filePath);
  if (err) return { success: false, error: err };
  return { success: true };
});

ipcMain.handle('openFilePathInFolder', async (_event, filePath) => {
  const { shell } = require('electron');
  if (!filePath) return { success: false, error: '文件路径为空' };
  if (!fs.existsSync(filePath)) {
    return { success: false, error: `文件不存在: ${filePath}` };
  }
  shell.showItemInFolder(filePath);
  return { success: true };
});

// 打开一个目录（案件文件夹 / 归档输出目录）
ipcMain.handle('openFolderPath', async (_event, dirPath) => {
  const { shell } = require('electron');
  if (!dirPath) return { success: false, error: '目录路径为空' };
  if (!fs.existsSync(dirPath)) {
    return { success: false, error: `目录不存在: ${dirPath}` };
  }
  const err = await shell.openPath(dirPath);
  if (err) return { success: false, error: err };
  return { success: true };
});

ipcMain.handle('testCourtDownload', async (_event, url) => {
  const { checkAndProcessCourtLinks, findSubpoenaFiles } = await import('./courtPdfDownloader.js');
  const downloadDir = resolveCourtDownloadDir();
  try {
    const files = await checkAndProcessCourtLinks(url, downloadDir);
    // Save to DB with sms_id = 0 (test/manual download)
    const now = new Date().toISOString();
    for (const file of files) {
      addCourtDocument({
        sms_id: null,
        original_url: file.originalUrl,
        document_name: file.name,
        file_path: file.filePath,
        file_size: file.fileSize,
        download_time: now,
        status: 'completed',
        source_type: 'test_download',
      });
    }
    // Check for subpoena files and notify renderer
    // D15：富化已异步化（addCourtDocument 不再同步分类/建案）。返回与事件发出前排空一次，
    // 保持旧语义：渲染层刷新时分类标签与案件关联已可见。await 不阻塞事件循环。
    const { flushEnrichQueue } = await import('./db/documentService');
    await flushEnrichQueue();
    const subpoenaFiles = findSubpoenaFiles(files);
    if (subpoenaFiles.length > 0 && mainWindow) {
      mainWindow.webContents.send('subpoena-downloaded', {
        files: subpoenaFiles.map(f => ({ name: f.name, filePath: f.filePath })),
      });
    }
    return { success: true, count: files.length, files: files.map(f => ({ name: f.name, size: f.fileSize })), hasSubpoena: subpoenaFiles.length > 0 };
  } catch (e) {
    return { success: false, message: e.message };
  }
});

/**
 * IPC: Batch download court PDFs from pasted SMS content
 * （2026-12-01 法院签收回执 v2 / B 卡）。
 *
 * 业务全部下沉 `src/batchCourtDownload.ts`（逐消息逐链接下载、入库、flush、回执
 * 编排、D5 文件面过滤），全部 IO/SQL/回执依赖由本函数注入——本函数只装配生产
 * 依赖、发既有 subpoena-downloaded 事件、返回 envelope。handler 体零
 * `.filter/.map/new Set` 内存查询形态（T12-C 已摘除本通道 grandfather）。
 */
async function batchDownloadCourtPdfs(_event, textContent) {
  const {
    splitIntoSmsMessages,
    extractCourtUrls,
    extractCaseNumber,
    processCourtLinkDetailed,
    isSubpoenaFile,
  } = await import('./courtPdfDownloader.js');
  const { runBatchCourtDownload } = await import('./batchCourtDownload');
  const { flushEnrichQueue } = await import('./db/documentService');
  const {
    getReceiptBySdbh,
    markReceiptSkippedPartial,
    findLatestSmsDeviceIdBySdbh,
  } = await import('./db/courtReceiptService');
  const { sendReceiptForSdbh } = await import('./courtReceipt');
  const { isCourtReceiptEnabled } = await import('./settingsService');

  const { envelope, subpoenaFiles } = await runBatchCourtDownload(
    textContent,
    resolveCourtDownloadDir(),
    {
      splitIntoSmsMessages,
      extractCourtUrls,
      extractCaseNumber,
      processCourtLinkDetailed,
      addCourtDocument,
      flushEnrichQueue,
      isReceiptEnabled: isCourtReceiptEnabled,
      getReceiptBySdbh,
      markReceiptSkippedPartial,
      findLatestSmsDeviceIdBySdbh,
      sendReceipt: sendReceiptForSdbh,
      resolveDeviceOwnNumbers,
      isSubpoenaFile,
      fileExists: (filePath) => fs.existsSync(filePath),
      now: () => new Date().toISOString(),
    },
  );

  if (subpoenaFiles.length > 0 && mainWindow) {
    mainWindow.webContents.send('subpoena-downloaded', { files: subpoenaFiles });
  }

  return envelope;
}
ipcMain.handle('batchDownloadCourtPdfs', batchDownloadCourtPdfs);

// ==================== iOS (iPhone) backup import ====================

const activeIosImports = new Map(); // udid -> IosImporter

ipcMain.handle('ios:listBackupRoots', async () => {
  return defaultBackupRoots().map((root) => ({
    root,
    exists: require('fs').existsSync(root),
    devices: require('fs').existsSync(root) ? scanBackupDevices(root) : [],
  }));
});

ipcMain.handle('ios:scanBackup', async (_e, root) => scanBackupDevices(root));

ipcMain.handle('ios:verifyBackup', async (_e, backupDir, password) => verifyBackup(backupDir, password));

ipcMain.handle('ios:selectBackupDir', async () => {
  const { dialog } = require('electron');
  const result = await dialog.showOpenDialog({
    title: '选择 iPhone 备份文件夹（包含 Manifest.plist 的那一层）',
    properties: ['openDirectory'],
  });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('ios:getDevices', async () => {
  const devices = getIosDevices();
  for (const d of devices) {
    d.hasStoredPassword = Boolean(getSetting('ios_password_' + d.udid, ''));
  }
  return devices;
});

ipcMain.handle('ios:getStoredPassword', async (_e, udid) =>
  decryptPassword(getSetting('ios_password_' + udid, '')));

ipcMain.handle('ios:removeDevice', async (_e, udid) => {
  setSetting('ios_password_' + udid, '');
  return deleteIosDevice(udid);
});

ipcMain.handle('ios:import', async (_e, params = {}) => {
  const { backupDir, udid, password, options, rememberPassword } = params;
  if (!backupDir || !udid || !password) {
    return { success: false, error: '参数不完整：备份目录 / UDID / 密码' };
  }
  if (activeIosImports.has(udid)) {
    return { success: false, error: '该设备正在导入中，请稍候' };
  }
  const importer = new IosImporter();
  activeIosImports.set(udid, importer);
  const send = (channel, payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
  };
  importer.on('progress', (p) => send('ios-import-progress', { udid, ...p }));
  // reuse the existing court channel so the UI behaves the same as Android
  importer.on('courtDocsArrived', (evt) => send('court-docs-arrived', { serial: udid, ...evt }));
  try {
    const report = await importer.import({ backupDir, udid, password, options });
    return { success: true, report };
  } catch (err) {
    return { success: false, error: err && err.message ? err.message : String(err) };
  } finally {
    activeIosImports.delete(udid);
    setSetting('ios_password_' + udid, rememberPassword ? encryptPassword(password) : '');
  }
});

ipcMain.handle('ios:cancel', async (_e, udid) => {
  const importer = activeIosImports.get(udid);
  if (!importer) return false;
  importer.cancel();
  return true;
});

/* ============================================================
 * IPC: 案件实体 / 文书分类学习 / 一键卷宗（2026-09 文书卷宗能力）
 * 服务实现见 src/db/caseService.ts、src/db/documentService.ts、
 * src/archive/archiveBuilder.ts；此处仅做通道注册与参数兜底。
 * ============================================================ */

// ---- 案件 ----
// ③b：旧 `case:list` 已摘除（①b 预告兑现）——录音页/复核弹窗换源 case:listV2 后
// grep 归零（renderer 无消费者，test/ipcGuards.test.ts 的 'case:list' 仅为 lint 规则
// 样例串不经 IPC）。caseService.listCases **保留**：db.test.ts / db/domainMigration.test.ts
// 是直接 import 的活消费者（删除会挂基线测试，已按约定回报，不自行裁决）。

/**
 * 取已有案件，不存在则按案号建一个（复用 caseService 的案号规范化与类型/阶段推断）。
 * 用于其他页面里的「内联新建案件」（如通话录音复核弹窗），避免为了建案而离开当前页。
 */
ipcMain.handle('case:ensureByNumber', async (_e, caseNumber) => {
  const { upsertCaseFromCaseNumber } = await import('./db/caseService');
  try {
    return upsertCaseFromCaseNumber(String(caseNumber || ''));
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
});

ipcMain.handle('case:update', async (_e, id, patch = {}) => {
  const { updateCase } = await import('./db/caseService');
  updateCase(id, patch);
  return { success: true };
});

// M2（五切片①a）扩展：可选结案方式 method（判决/调解/撤诉/终本/执结）；省略=不写列
ipcMain.handle('case:close', async (_e, id, method) => {
  const { closeCase } = await import('./db/caseService');
  closeCase(id, method);
  return { success: true };
});

ipcMain.handle('case:reopen', async (_e, id) => {
  const { reopenCase } = await import('./db/caseService');
  reopenCase(id);
  return { success: true };
});

// ①b 旧通道移除（§6.2）：case:getByNumber / case:timeline 全仓 grep 无活消费者，
// 通道已删；caseService 侧 getCaseByNumber/getCaseTimeline 函数暂留（有单测覆盖，属服务层非通道）。

ipcMain.handle('case:migrateNow', async () => {
  const { migrateDocumentsToCases } = await import('./db/caseService');
  return migrateDocumentsToCases();
});

/* ============================================================
 * IPC: 案件工作区 M2（五切片①a 后端契约，2026-09-17）
 * 服务实现唯一出处 src/db/caseDomain.ts；此处仅注册通道。
 * 错误形态：caseDomain 各写函数自带 {error}/{conflict*} 返回值，
 * 通道不做二次包装（渲染层按 §4 形状直读）。
 * ============================================================ */

// ---- 案件聚合读 / 诉前建档 ----
ipcMain.handle('case:listV2', async (_e, opts = {}) => {
  const { listCasesV2 } = await import('./db/caseDomain');
  return listCasesV2(opts);
});

ipcMain.handle('case:workspace', async (_e, input = {}) => {
  const { getCaseWorkspace } = await import('./db/caseDomain');
  return getCaseWorkspace(input);
});

ipcMain.handle('case:create', async (_e, input = {}) => {
  const { createCase } = await import('./db/caseDomain');
  return createCase(input);
});

// ---- 案号原子操作 ----
ipcMain.handle('case:numberAdd', async (_e, input = {}) => {
  const { addCaseNumber } = await import('./db/caseDomain');
  return addCaseNumber(input);
});

ipcMain.handle('case:numberSetPrimary', async (_e, input = {}) => {
  const { setPrimaryCaseNumber } = await import('./db/caseDomain');
  return setPrimaryCaseNumber(input);
});

ipcMain.handle('case:numberReassign', async (_e, input = {}) => {
  const { reassignCaseNumber } = await import('./db/caseDomain');
  return reassignCaseNumber(input);
});

// 纯解析预览（屏 3 案号对话框，①b 增补）：零写无副作用，复用主进程同一份解析函数，
// 组件不得 import db/caseNumber（渲染层包不吞主进程模块）——见 types.d.ts 声明
ipcMain.handle('case:numberParse', async (_e, raw) => {
  const { parseCaseNumberParts } = await import('./db/caseNumber');
  return parseCaseNumberParts(String(raw ?? ''));
});

// ---- 当事人（案件侧）与法院移转 ----
ipcMain.handle('case:partyAdd', async (_e, input = {}) => {
  const { addCaseParty } = await import('./db/caseDomain');
  return addCaseParty(input);
});

ipcMain.handle('case:partyExit', async (_e, input = {}) => {
  const { exitCaseParty } = await import('./db/caseDomain');
  return exitCaseParty(input);
});

ipcMain.handle('case:partyAgents', async (_e, input = {}) => {
  const { setPartyAgents } = await import('./db/caseDomain');
  return setPartyAgents(input);
});

ipcMain.handle('case:courtSet', async (_e, input = {}) => {
  const { setCaseCourt } = await import('./db/caseDomain');
  return setCaseCourt(input);
});

// ---- 主体库（party 主数据 + 号码绑定）----
ipcMain.handle('party:save', async (_e, input = {}) => {
  const { saveParty } = await import('./db/caseDomain');
  return saveParty(input);
});

ipcMain.handle('party:list', async (_e, opts = {}) => {
  const { listParties } = await import('./db/caseDomain');
  return listParties(opts);
});

ipcMain.handle('party:verify', async (_e, input = {}) => {
  const { verifyParty } = await import('./db/caseDomain');
  return verifyParty(input);
});

ipcMain.handle('party:merge', async (_e, input = {}) => {
  const { mergeParties } = await import('./db/caseDomain');
  return mergeParties(input);
});

ipcMain.handle('party:contactAdd', async (_e, input = {}) => {
  const { addPartyContact } = await import('./db/caseDomain');
  return addPartyContact(input);
});

ipcMain.handle('party:contactRevoke', async (_e, input = {}) => {
  const { revokePartyContact } = await import('./db/caseDomain');
  return revokePartyContact(input);
});

// ---- 法院库 ----
ipcMain.handle('court:list', async (_e, opts = {}) => {
  const { listCourts } = await import('./db/caseDomain');
  return listCourts(opts);
});

ipcMain.handle('court:save', async (_e, input = {}) => {
  const { saveCourt } = await import('./db/caseDomain');
  return saveCourt(input);
});

ipcMain.handle('court:aliasAdd', async (_e, input = {}) => {
  const { addCourtAlias } = await import('./db/caseDomain');
  return addCourtAlias(input);
});

// ---- D14-4B 法院电话 CRUD（手动增改删；自动提取走 documents:extractPhones）----
// 五层链：本注册块 → preload 桥 → types.d.ts 声明 → db/courtPhoneService。
// 薄转发纪律：注册点只做参数归一（courtId/phoneId 数字归零由 service 判非法），零业务逻辑。
ipcMain.handle('court:listPhones', async (_e, courtId) => {
  const { listCourtPhones } = await import('./db/courtPhoneService');
  return listCourtPhones(Number(courtId));
});

ipcMain.handle('court:addPhone', async (_e, input = {}) => {
  const { addCourtPhone } = await import('./db/courtPhoneService');
  return addCourtPhone(input);
});

ipcMain.handle('court:updatePhone', async (_e, phoneId, updates = {}) => {
  const { updateCourtPhone } = await import('./db/courtPhoneService');
  return updateCourtPhone(Number(phoneId), updates);
});

ipcMain.handle('court:deletePhone', async (_e, phoneId) => {
  const { deleteCourtPhone } = await import('./db/courtPhoneService');
  return deleteCourtPhone(Number(phoneId));
});

// ---- 读投影（时间线 V2 / 通信 / 历次开庭）----
ipcMain.handle('case:timelineV2', async (_e, input = {}) => {
  const { getCaseTimelineV2 } = await import('./db/caseDomain');
  return getCaseTimelineV2(input);
});

ipcMain.handle('case:comms', async (_e, input = {}) => {
  const { getCaseComms } = await import('./db/caseDomain');
  return getCaseComms(input);
});

ipcMain.handle('case:hearings', async (_e, input = {}) => {
  const { getCaseHearings } = await import('./db/caseDomain');
  return getCaseHearings(input);
});

// ④a 号码身份批量反查（通信域「这号是谁/哪个案子」身份卡，任务书 §4.1-5）
ipcMain.handle('case:numberIdentity', async (_e, input = {}) => {
  const { lookupNumberIdentity } = await import('./db/caseDomain');
  return lookupNumberIdentity(input);
});

// ⑩c-1 号码级法院绑定写通道（设计 §5.3 态 2；归一/校验唯一出处 caseDomain，注册点零逻辑）
ipcMain.handle('case:courtNumberBind', async (_e, input = {}) => {
  const { bindCourtNumber } = await import('./db/caseDomain');
  return bindCourtNumber(input);
});

ipcMain.handle('case:courtNumberUnbind', async (_e, input = {}) => {
  const { unbindCourtNumber } = await import('./db/caseDomain');
  return unbindCourtNumber(input);
});

// ---- 文书分类与学习规则 ----
ipcMain.handle('doc:classifyAll', async () => {
  const { backfillDocumentHashesAndClassification } = await import('./db/documentService');
  return backfillDocumentHashesAndClassification();
});

ipcMain.handle('doc:reclassify', async (_e, docId, itemCode) => {
  const { reclassifyAndLearn } = await import('./db/documentService');
  reclassifyAndLearn(docId, itemCode);
  return { success: true };
});

ipcMain.handle('doc:groupsByCase', async (_e, caseNumber) => {
  const { getDocumentsGroupedByArchiveItem } = await import('./db/documentService');
  return getDocumentsGroupedByArchiveItem(caseNumber);
});

ipcMain.handle('doc:rules:list', async () => {
  const { listArchiveRules } = await import('./db/documentService');
  return listArchiveRules();
});

ipcMain.handle('doc:rules:delete', async (_e, id) => {
  const { deleteArchiveRule } = await import('./db/documentService');
  return deleteArchiveRule(id);
});

// ---- 一键卷宗 ----
// 归档结果失败统一构造（与 BuildArchiveResult 形状一致，UI 可无条件读字段）
function archiveFailure(error) {
  return { ok: false, outDir: '', files: [], missingRequired: [], warnings: [], pages: 0, error };
}

ipcMain.handle('archive:build', async (_e, opts = {}) => {
  const { buildArchive } = await import('./archive/archiveBuilder');
  if (!opts.caseNumber) return archiveFailure('缺少案号');
  const outRoot = opts.outRoot || resolveCourtDownloadDir();
  try {
    return await buildArchive({
      caseNumber: opts.caseNumber,
      template: opts.template || 'practical',
      outRoot,
      // 卷宗合并是长耗时的 CPU/IO 任务（IO 已于任务 I 全部异步化，但 pdf-lib 解析本身在
      // 事件循环上跑），向渲染层报进度，避免大卷宗时界面像卡死
      onProgress: (phase, done, total) => {
        if (_e.sender && !_e.sender.isDestroyed()) {
          _e.sender.send('archive-progress', { caseNumber: opts.caseNumber, phase, done, total });
        }
      },
    });
  } catch (err) {
    return archiveFailure(err && err.message ? err.message : String(err));
  }
});

// 归档清单条目（供 UI 下拉与卷宗对话框展示必需项）
ipcMain.handle('archive:checklist', async (_e, template = 'practical') => {
  const { getChecklist } = await import('./archive/archiveTypes');
  return getChecklist(template);
});

// ==================== M4 工作台待办中心（五切片②a，任务书《开发任务书-工作台待办中心-M4.md》§4.2）====================
// 薄转发：参数校验与全部逻辑在 db/caseDomain.ts（派生纯逻辑在 db/todoRules.ts），T12 守卫口径。
ipcMain.handle('todo:list', async (_e, opts = {}) => {
  const { listWorkbenchTodos } = await import('./db/caseDomain');
  return listWorkbenchTodos(opts);
});

ipcMain.handle('todo:manualAdd', async (_e, input = {}) => {
  const { manualAddTodo } = await import('./db/caseDomain');
  return manualAddTodo(input);
});

ipcMain.handle('todo:manualUpdate', async (_e, input = {}) => {
  const { manualUpdateTodo } = await import('./db/caseDomain');
  return manualUpdateTodo(input);
});

ipcMain.handle('todo:manualDelete', async (_e, input = {}) => {
  const { manualDeleteTodo } = await import('./db/caseDomain');
  return manualDeleteTodo(input);
});

ipcMain.handle('todo:setStatus', async (_e, input = {}) => {
  const { setTodoStatus } = await import('./db/caseDomain');
  return setTodoStatus(input);
});

ipcMain.handle('link:accept', async (_e, input = {}) => {
  const { acceptSuggestion } = await import('./db/caseDomain');
  return acceptSuggestion(input);
});

ipcMain.handle('link:dismiss', async (_e, input = {}) => {
  const { dismissSuggestion } = await import('./db/caseDomain');
  return dismissSuggestion(input);
});

ipcMain.handle('documents:suggestions', async (_e, input = {}) => {
  const { listDocumentSuggestions } = await import('./db/caseDomain');
  return listDocumentSuggestions(input);
});

// T17③a：文书库唯一读出口（任务书 §4.1）。service=queryDocuments/countDocuments（documentService.ts）。
// ③b：旧 getCourtDocuments* 读通道已全数摘除（含薄转发段），本处即 court_documents 唯一行读入口。
ipcMain.handle('documents:query', async (_e, opts = {}) => {
  const { queryDocuments } = await import('./db/documentService');
  return queryDocuments(opts);
});

ipcMain.handle('documents:count', async (_e, opts = {}) => {
  const { countDocuments } = await import('./db/documentService');
  return countDocuments(opts);
});

// 任务 D（IPC 投影裁剪）：列表通道（documents:query/groups）已裁掉 ocr_text，
// 全文按需读这里。零逻辑：service 出口 getDocumentOcrText 单一实现体。
ipcMain.handle('documents:getOcrText', async (_e, id) => {
  const { getDocumentOcrText } = await import('./db/documentService');
  return getDocumentOcrText(Number(id));
});

// main 线收尾卡③：文书库按案号分组汇总（任务书 §2-口径 A–D；行读仍唯一走 documents:query）
ipcMain.handle('documents:groups', async (_e, opts = {}) => {
  const { queryDocumentGroups } = await import('./db/documentService');
  return queryDocumentGroups(opts?.limit);
});

// 按短信聚合文书数：与旧 getCourtDocCountsBySms 通道共用 database.js 查询（改名薄转发，④ 接手）
ipcMain.handle('documents:smsCounts', async (_e, opts = {}) => {
  return getCourtDocCountsBySms((opts && opts.smsIds) || []);
});
