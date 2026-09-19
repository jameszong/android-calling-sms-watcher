/**
 * iPhone 备份导入状态机 store（⑤b 新，任务书 §5.1.4：App.vue :809-989 迁入）。
 *
 * 三步向导状态 + `ios:*` 九通道封装；密码路径零改（`ios:verifyBackup` /
 * `ios:getStoredPassword` 走主进程 safeStorage/DPAPI，渲染层不接触解密逻辑）。
 *
 * ⚠ 局部窄接口 `IosBridge`（同 settingsForms 的 `LegacyTestBridge` 口径）：
 *  - `ios:*` 是新 domain:action 通道，但 preload 桥在 types.d.ts 无成员声明
 *    （App.vue 是 JS 从未触发 tsc）；补声明会牵动 ⑤b 清单外面（parity 取证域），
 *    故此处**单点受控转型**（非 `(window as any)`），逐签名对齐 preload.js:113-121；
 *  - `setDeviceName` / `getAllDeviceNames` 两旧桥**必须留用**（⑤ parity 取证保留，
 *    本文件 :285/:302 活消费）：iOS 设备以 udid 为键、无 canonicalId，
 *    `device:setDisplayName` 不适用（main.js:1050 有据例外注释，⑤a 偏差 2 同源）。
 *
 * 收尾卡 §2-H：`onIosImportProgress` 订阅点归队本 store（attach/detach，T15a attach
 * 家族第 6 个）；App 根 onMounted attach / onBeforeUnmount detach，回调转发
 * `handleProgress(data)` 语义不变。
 */
import { defineStore } from 'pinia';
import { reactive, ref } from 'vue';

/** ios_devices 表行（main.js ios:getDevices 附加 hasStoredPassword） */
export interface IosDeviceRow {
  udid: string;
  device_name?: string | null;
  ios_version?: string | null;
  backup_dir?: string | null;
  last_import_at?: string | null;
  last_sms_count?: number | null;
  last_call_count?: number | null;
  hasStoredPassword?: boolean;
  [key: string]: unknown;
}

/** ios:listBackupRoots 的单根条目（scanBackupDevices 产物子集，UI 只用 udid/path） */
export interface IosBackupEntry {
  udid: string;
  path: string;
  hasManifest?: boolean;
}
export interface IosBackupRoot {
  root: string;
  exists: boolean;
  devices: IosBackupEntry[];
}

export interface IosVerifyResult {
  ok: boolean;
  error?: string;
  smsCount?: number;
  callCount?: number;
  iosVersion?: string | null;
  deviceName?: string | null;
}

export interface IosImportReport {
  calls: { inserted: number; skipped: number };
  sms: { inserted: number; skipped: number; attachments?: number };
  mms: { inserted: number; skipped: number; attachments?: number };
  cancelled?: boolean;
  errors?: string[];
  [key: string]: unknown;
}

export interface IosImportOptions {
  importSms: boolean;
  importCalls: boolean;
  processCourtLinks: boolean;
}

/** ios:import-progress 载荷（main.js send('ios-import-progress', {udid,...p})） */
export interface IosProgressPayload {
  udid: string;
  phase: string;
  done?: number;
  total?: number;
}

interface IosBridge {
  iosListBackupRoots(): Promise<IosBackupRoot[]>;
  iosScanBackup(root: string): Promise<IosBackupEntry[]>;
  iosVerifyBackup(backupDir: string, password: string): Promise<IosVerifyResult>;
  iosSelectBackupDir(): Promise<string | null>;
  iosImport(params: {
    backupDir: string;
    udid: string;
    password: string;
    options: IosImportOptions;
    rememberPassword: boolean;
  }): Promise<{ success: boolean; error?: string; report?: IosImportReport }>;
  iosCancelImport(udid: string): Promise<boolean>;
  iosGetDevices(): Promise<IosDeviceRow[]>;
  iosGetStoredPassword(udid: string): Promise<string>;
  iosRemoveDevice(udid: string): Promise<unknown>;
  /** 旧桥（udid 别名唯一可用写口，见文件头 ⚠） */
  setDeviceName(serial: string, displayName: string): Promise<unknown>;
  getAllDeviceNames(): Promise<Record<string, string>>;
  /** ⑤ parity 取证保留的 UNBOUND 桥：导入进度事件（签名对齐 preload.js:169，返回反订阅函数） */
  onIosImportProgress(cb: (data: IosProgressPayload) => void): (() => void) | undefined;
}
const bridge = (): IosBridge => window.electronAPI as unknown as IosBridge;

const errText = (err: unknown): string => String((err as Error)?.message ?? err);

/** 失败报告兜底形态（旧 App.vue :933/:937：errors 数组必在，模板 v-for 不破） */
function failedReport(error: string): IosImportReport {
  return {
    errors: [error],
    calls: { inserted: 0, skipped: 0 },
    sms: { inserted: 0, skipped: 0 },
    mms: { inserted: 0, skipped: 0, attachments: 0 },
  };
}

/** 备份目录路径尾段 = udid（旧 App.vue selectIosBackupDir / openIosWizardForDevice 口径） */
function udidFromDir(dir: string): string {
  return dir.split(/[\\/]/).pop() || '';
}

/** 进度阶段中文名（旧 onIosImportProgress 的 names 字典逐字） */
const PROGRESS_NAMES: Record<string, string> = {
  sms: '正在导入短信',
  mms: '正在处理 MMS 附件',
  calls: '正在导入通话记录',
  court: '正在处理法院文书链接',
};

export const useIosImportStore = defineStore('iosImport', () => {
  // ===== 向导状态（App.vue :810-828 逐字迁入；showIosWizard 是组件本地弹层态，不进店） =====
  const step = ref(0);
  const scanning = ref(false);
  const verifying = ref(false);
  const backupOptions = ref<Array<{ dir: string; label: string }>>([]);
  const backupDir = ref('');
  const udid = ref('');
  const password = ref('');
  const rememberPw = ref(false);
  const verifyInfo = ref('');
  const verifyError = ref('');
  const opts = reactive<IosImportOptions>({ importSms: true, importCalls: true, processCourtLinks: true });
  const importingUdid = ref('');
  const progressPct = ref(0);
  const progressText = ref('');
  const report = ref<IosImportReport | null>(null);

  // ===== 设备列表（含 udid 别名合并） =====
  const devices = ref<IosDeviceRow[]>([]);
  const aliases = ref<Record<string, string>>({});
  const renamingUdid = ref('');
  const renamingName = ref('');

  /** 展示名口径：udid 别名（device_names 表）→ 行 device_name → udid 前 12 位 */
  function displayLabel(row: IosDeviceRow): string {
    return (
      aliases.value[row.udid] ||
      row.device_name ||
      `${row.udid.slice(0, 12)}…`
    );
  }

  function resetWizard(): void {
    step.value = 0;
    backupDir.value = '';
    udid.value = '';
    password.value = '';
    rememberPw.value = false;
    verifyInfo.value = '';
    verifyError.value = '';
    report.value = null;
    progressPct.value = 0;
    progressText.value = '';
    opts.importSms = true;
    opts.importCalls = true;
    opts.processCourtLinks = true;
  }

  /** 打开「重新导入」入口时按行预填（旧 openIosWizardForDevice，行有 backup_dir 则免扫描） */
  async function openForDevice(row: IosDeviceRow): Promise<void> {
    resetWizard();
    backupDir.value = row.backup_dir || '';
    udid.value = row.udid;
    const stored = await bridge().iosGetStoredPassword(row.udid).catch(() => '');
    if (stored) {
      password.value = stored;
      verifyInfo.value = '已找到记住的密码，点“验证并继续”即可。';
    }
    if (!row.backup_dir) await loadBackupOptions();
  }

  async function loadBackupOptions(): Promise<void> {
    scanning.value = true;
    try {
      const roots = await bridge().iosListBackupRoots();
      const out: Array<{ dir: string; label: string }> = [];
      for (const r of roots || []) {
        if (!r.exists) continue;
        for (const d of r.devices || []) {
          out.push({ dir: d.path, label: `${d.udid.slice(0, 8)}…（${d.path}）` });
        }
      }
      backupOptions.value = out;
    } finally {
      scanning.value = false;
    }
  }

  async function selectBackupDir(): Promise<void> {
    const dir = await bridge().iosSelectBackupDir();
    if (!dir) return;
    backupDir.value = dir;
    udid.value = udidFromDir(dir);
  }

  async function verify(): Promise<void> {
    verifying.value = true;
    verifyError.value = '';
    verifyInfo.value = '';
    try {
      const r = await bridge().iosVerifyBackup(backupDir.value, password.value);
      if (r.ok) {
        if (!udid.value) udid.value = udidFromDir(backupDir.value);
        const ver = r.iosVersion ? `，iOS ${r.iosVersion}` : '';
        verifyInfo.value = `验证成功：短信 ${r.smsCount} 条、通话 ${r.callCount} 条${ver}`;
        step.value = 1;
      } else {
        verifyError.value = r.error || '验证失败';
      }
    } catch (e) {
      verifyError.value = errText(e);
    } finally {
      verifying.value = false;
    }
  }

  /**
   * 开始导入。成功后的 workbench/documents 刷新编排留组件层（旧 App 语义：
   * 导入走法院文书后处理管线 → refreshAll），本函数只写本 store 状态。
   */
  async function startImport(): Promise<{ ok: boolean; error?: string }> {
    step.value = 2;
    report.value = null;
    progressPct.value = 0;
    progressText.value = '准备中…';
    importingUdid.value = udid.value;
    try {
      const res = await bridge().iosImport({
        backupDir: backupDir.value,
        udid: udid.value,
        password: password.value,
        options: { ...opts },
        rememberPassword: rememberPw.value,
      });
      if (res.success && res.report) {
        report.value = res.report;
        progressPct.value = 100;
        progressText.value = '导入完成';
        void loadDevices();
        return { ok: true };
      }
      report.value = failedReport(res.error || '导入失败');
      progressText.value = '导入失败';
      return { ok: false, error: res.error || '导入失败' };
    } catch (e) {
      report.value = failedReport(errText(e));
      progressText.value = '导入失败';
      return { ok: false, error: errText(e) };
    } finally {
      importingUdid.value = '';
    }
  }

  function cancelImport(): void {
    if (udid.value) void bridge().iosCancelImport(udid.value);
  }

  /** App 根 onIosImportProgress 转发口：udid 不匹配早退（多窗口/迟导入的旧事件不污染） */
  function handleProgress(p: IosProgressPayload): void {
    if (p.udid !== udid.value) return;
    const total = p.total || 1;
    const done = p.done || 0;
    progressPct.value = Math.min(99, Math.round((done / total) * 100));
    progressText.value = `${PROGRESS_NAMES[p.phase] || p.phase} ${done}/${total}`;
  }

  async function loadDevices(): Promise<void> {
    devices.value = (await bridge().iosGetDevices().catch(() => [])) || [];
    try {
      aliases.value = (await bridge().getAllDeviceNames()) || {};
    } catch {
      /* 别名读失败不牵连列表（displayLabel 有 device_name 兜底） */
    }
  }

  function startRename(row: IosDeviceRow): void {
    renamingUdid.value = row.udid;
    renamingName.value = aliases.value[row.udid] || row.device_name || '';
  }

  /** 旧 saveIosRename 语义逐字：同 udid 才提交；空名或同名 = 放弃（不写别名） */
  async function saveRename(row: IosDeviceRow): Promise<void> {
    if (renamingUdid.value !== row.udid) return;
    renamingUdid.value = '';
    const name = (renamingName.value || '').trim();
    if (!name || name === row.device_name) return;
    await bridge().setDeviceName(row.udid, name).catch(errText);
    aliases.value = { ...aliases.value, [row.udid]: name };
    void loadDevices();
  }

  /** 移除设备（confirm 对话框留组件层——ElMessageBox 是 UI 副作用） */
  async function removeDevice(row: IosDeviceRow): Promise<{ ok: boolean; error?: string }> {
    try {
      await bridge().iosRemoveDevice(row.udid);
      await loadDevices();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: errText(e) };
    }
  }

  // ==================== 事件订阅（收尾卡 §2-H：T15a attach 家族归队） ====================

  const iosEventOffs: Array<() => void> = [];

  /**
   * onIosImportProgress 唯一 IPC 注册点（导入跨页面存续 ⇒ App 根挂载期常驻）。
   * attach 幂等（先卸再装）、模块顶层零注册——cases/documents attach 既有纪律；
   * 回调本体不变：一行转发 handleProgress（udid 不匹配早退语义在转发口）。
   */
  function attach(): void {
    detach();
    if (typeof window === 'undefined' || !window.electronAPI) return;
    const off = bridge().onIosImportProgress?.((data) => handleProgress(data));
    if (typeof off === 'function') iosEventOffs.push(off);
  }

  /** 配对 attach()：全量反订阅（App onBeforeUnmount 调用，结构上可退订） */
  function detach(): void {
    for (const off of iosEventOffs.splice(0)) {
      try {
        off();
      } catch {
        /* detach 时的反订阅异常可忽略（与其余 store 同口径） */
      }
    }
  }

  return {
    step,
    scanning,
    verifying,
    backupOptions,
    backupDir,
    udid,
    password,
    rememberPw,
    verifyInfo,
    verifyError,
    opts,
    importingUdid,
    progressPct,
    progressText,
    report,
    devices,
    aliases,
    renamingUdid,
    renamingName,
    displayLabel,
    resetWizard,
    openForDevice,
    loadBackupOptions,
    selectBackupDir,
    verify,
    startImport,
    cancelImport,
    handleProgress,
    loadDevices,
    startRename,
    saveRename,
    removeDevice,
    // 事件（收尾卡 §2-H）
    attach,
    detach,
  };
});
