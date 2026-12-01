/**
 * settingsService.ts — settings 单一出口（T10，审计 §0.4/§2.3#14、§3.2 T10 卡）。
 *
 * 收口的三件事：
 *  1. `resolveCourtDownloadDir()` —— 法院文书下载目录的读取 + 默认值计算，
 *     替换原先散在 main.js×5 / database.js×1 / courtPdfDownloader.js×1 /
 *     legalDocUpload.js×1 的同构内联（口径逐字合并，无分歧：全部为
 *     getSetting 读 court_download_dir，空则 `path.join(userData, 'court_downloads')`）。
 *  2. `maskSettings()` / `readSettingsMasked()` —— `settings:get` 新通道的 masked 快照；
 *     掩码格式与 callAudio 链路既有实现（callAudio/mimoAsr.ts:190 `maskKey`）逐字一致。
 *  3. `loadVisionApiConfig()` —— #94 extractHearingFromPdf / #95 autoArchiveCourtDocument
 *     两个 handler 各自的 DeepSeek→Volcano 迁移 + apiConfig 组装重复段。
 *  4. （⑤a 收编）`SETTING_SAVABLE_KEYS` / `saveSettingsKv()` —— `settings:save` 的
 *     保存键白名单唯一出处 + 整批校验写入（旧 `saveSettings` 无键校验的洞就此封死）。
 *     ⑤a 收口 F-1：读写键集合合一——`SETTING_SAVABLE_KEYS ≡ SETTINGS_PLAIN_WHITELIST`
 *     （15 键，见下），不再各自维护一份键清单。
 *
 * 依赖注入（同 quitCleanup/syncStartFlow 既有口径，main.js 启动时接线一次）：
 * 本模块**不 import database.js / electron**——
 *  - `database.js` 顶层即执行 `app.getPath`，任何 .ts 反向 import 它都会把 electron
 *    拖进 vitest（callRecordingService.ts:1006 注释记录了同一决策理由：防循环依赖）；
 *  - 纯函数（maskSettings / resolveCourtDownloadDir 的读值段）因此可直接表驱动单测。
 */
import path from 'node:path';

/** 与 database.js getSetting 同签名的读单键函数 */
type SettingReader = (key: string, defaultValue?: string) => string;
/** 与 database.js getAllSettings 同签名的全表读函数 */
type SettingTableReader = () => Record<string, unknown>;
/** 与 database.js setSetting 同签名的写单键函数（⑤a settings:save） */
type SettingWriter = (key: string, value: string) => void;

const NOT_INITIALIZED =
  'settingsService 未初始化：main.js 需在模块顶层调用 initSettingsService 接线（T10）';
const NOT_INITIALIZED_WRITE =
  'settingsService.setSetting 未接线：main.js 需在 initSettingsService deps 中提供 setSetting（⑤a settings:save）';

let getSetting: SettingReader = () => {
  throw new Error(NOT_INITIALIZED);
};
let getAllSettings: SettingTableReader = () => {
  throw new Error(NOT_INITIALIZED);
};
let userDataDir: () => string = () => {
  throw new Error(NOT_INITIALIZED);
};
// ⑤a 前既有测试只接三个读依赖 ⇒ setSetting 保持可选位，saveSettingsKv 调用期校验。
let setSetting: SettingWriter | null = null;

export interface SettingsServiceDeps {
  getSetting: SettingReader;
  getAllSettings: SettingTableReader;
  /** electron `app.getPath('userData')` 的注入位（测试给临时目录） */
  userDataDir: () => string;
  /** ⑤a：settings:save 写键实现注入位（database.js setSetting；旧接线可不提供） */
  setSetting?: SettingWriter;
}

/** 启动接线（main.js 模块顶层调用一次；各函数在调用期才取实现，无时序陷阱） */
export function initSettingsService(deps: SettingsServiceDeps): void {
  getSetting = deps.getSetting;
  getAllSettings = deps.getAllSettings;
  userDataDir = deps.userDataDir;
  if (deps.setSetting) setSetting = deps.setSetting;
}

/* ===================== ① 法院文书下载目录 ===================== */

/** 默认下载目录：`<userData>/court_downloads`（与旧内联五处逐字同口径） */
export function defaultCourtDownloadDir(): string {
  return path.join(userDataDir(), 'court_downloads');
}

/**
 * 设置值 → 生效目录的**纯函数**（T17③a §4.4：下载目录口径唯一出处）。
 * 空值（''/null/undefined）= 回退默认目录；不做 trim、不改分隔符——
 * 与旧内联 `getSetting(...) || path.join(...)` 的语义逐字一致（行为字节等价）。
 * 两个读点同用本函数：`resolveCourtDownloadDir()`（getSetting 段）与
 * `caseService.getDownloadDir(db)`（直接 db 读 settings 行段，T10 遗留口径分歧就此消除）。
 * ⚠ 依赖 initSettingsService 接线（defaultCourtDownloadDir 需要 userDataDir）；
 * 未接线（如纯 Node 测试库）会抛 NOT_INITIALIZED——调用方按各自安全回退处理。
 */
export function resolveCourtDirValue(value: string | null | undefined): string {
  return value || defaultCourtDownloadDir();
}

/**
 * 当前生效的法院文书下载目录（口径见 resolveCourtDirValue，本函数只是 getSetting 段薄包装）。
 */
export function resolveCourtDownloadDir(): string {
  return resolveCourtDirValue(getSetting('court_download_dir', ''));
}

/* ===================== ② masked 快照（settings:get 通道） ===================== */

/**
 * 掩码格式**逐字照搬** callAudio 链路既有实现（src/callAudio/mimoAsr.ts:190 maskKey）：
 * 空 → `''`；≤4 位 → `'••••'`（整值已被点数覆盖，不泄露原文）；其余 → `'••••' + 后4位`。
 * T10⑤ 起 db/callRecordingService.ts 的 toSettingsView 已改调本函数，
 * 原内联版缺 ≤4 位分支的口径分歧（短 key 明文回显）已消除。
 */
export function maskSecretValue(value: string | null | undefined): string {
  const k = (value || '').trim();
  if (!k) return '';
  if (k.length <= 4) return '••••';
  return `••••${k.slice(-4)}`;
}

/**
 * `settings:get` 的白名单：**设置页输入框需要回显原值供用户编辑**的键（James 口径）。
 * 逐键来源（审计行号为 App.vue 现状取证，T11d 表单迁移时必须同步复核本表）：
 *  - 推送/通知设置区表单 `settingsForm`（声明 App.vue:1747；saveAllSettings App.vue:2565 整包写回）：
 *      local_notification_enabled（v-model App.vue:917）
 *      notification_type（v-model App.vue:928）
 *      wecom_webhook（v-model App.vue:937）⚠敏感
 *      tg_bot_token（v-model App.vue:947）⚠敏感
 *      tg_chat_id（v-model App.vue:950）（Telegram chat id，标识符而非凭据，低风险随组保留）
 *      court_enabled（v-model App.vue:964）
 *      court_download_dir（v-model App.vue:968）
 *      wecom_smartsheet_webhook（v-model App.vue:1032）⚠敏感
 *  - AI 配置区 `aiConfigForm`（声明 App.vue:1748；saveAiConfig App.vue:2573-2575 写
 *      ai_api_url/ai_api_key/ai_model 三键）：
 *      ai_api_url / ai_api_key ⚠敏感 / ai_model
 *  - （⑤a 收口 F-1）`hearing_reminder_enabled`（开庭提醒开关，J 裁决新键，⑤b 设置页
 *      通知仓将挂 v-model）：布尔开关非密钥，若走掩码回显则 ⑤b 表单无解，
 *      且「保存本仓」会把 `'••••'` 静默落库（腐蚀回路）——入读侧白名单即修复。
 *  - （EC20-U2，2026-11-25）`ec20_host_mic` / `ec20_host_speaker`：
 *      Ec20Dock.vue 诊断面板**宿主音频端点两键**——稳定 id（修复多候选
 *      「拒绝猜测」拨号/接听失败）。窄配置面由 stores/ec20.ts 整批读写，设置页三表单不绑定；
 *      两键均非密钥且需回显原值，空串合法（「未选择」可持久），读写同集（F-1 同口径）。
 *      手动本机号码**不在此列**：已迁 SIM 档案（`ec20:simPhoneSet` → ec20_sim_profiles），
 *      废弃键 `ec20_phone_number` 绝不再入白名单（避免 settings 回显/保存路径复活旧数据）。
 *
 * **不在**白名单的已知敏感键（保持 masked）：
 *  - `ios_password_*`（前缀）——回显走专用通道 ios:getStoredPassword（safeStorage 解密，
 *    main.js:1502），不经 settings:get；
 *  - `callAudio.asrApiKey` 等 `callAudio.*` ——录音设置页只消费 callAudio:getSettings 的
 *    masked 视图（toSettingsView），本卡不动、不进白名单。
 * 标 ⚠敏感 的四键属「敏感但表单确需回显」，已按 James 口径入白名单，报告中单列待终审。
 */
export const SETTINGS_PLAIN_WHITELIST: readonly string[] = [
  'local_notification_enabled',
  'notification_type',
  'wecom_webhook',
  'tg_bot_token',
  'tg_chat_id',
  'court_enabled',
  'court_download_dir',
  // 2026-12-01 法院签收回执卡：下载后向法院确认开关（默认开；仅显式 'false' 关）。
  // 表单绑定由前端 Mary 后续在 SettingsPage.vue 的「文书下载与存储」仓接线。
  'court_receipt_enabled',
  'wecom_smartsheet_webhook',
  'ai_api_url',
  'ai_api_key',
  'ai_model',
  'hearing_reminder_enabled',
  // EC20-U2：Ec20Dock 诊断面板（仅宿主音频端点显式选择；本机号码已迁 SIM 档案）
  'ec20_host_mic',
  'ec20_host_speaker',
];

/* ---------- ⑤a settings:save 白名单（P 裁决，保存键集唯一出处） ---------- */

/** 法院文书签收回执开关键（2026-12-01 卡；默认开） */
export const COURT_RECEIPT_ENABLED_KEY = 'court_receipt_enabled';

/**
 * 读取口径（任务书 §3.1）：缺省/空/未知值均视为**开**，仅显式 `'false'` 关。
 * 单一出处——courtReceipt 编排只调本函数，不得各自拼 `getSetting(...) !== 'false'`。
 * 未接线（纯 Node 测试库未 init）按关处理：宁可不签收，也不在配置面失效时写法院端点。
 */
export function isCourtReceiptEnabled(): boolean {
  try {
    return getSetting(COURT_RECEIPT_ENABLED_KEY, 'true') !== 'false';
  } catch {
    return false;
  }
}

/**
 * `settings:save` 允许写入的键（保存白名单唯一出处 = 本数组；旧 `saveSettings`
 * 可写任意键——含 `ios_password_*`——的洞就此封死，安全改进 P 裁决）。
 * ⑤a 收口 F-1（读写键集合合一，单一出处）：**15 键读写同集** =
 * `[...SETTINGS_PLAIN_WHITELIST]`，不再独立追加键——能回显原值的键即可保存，
 * 反之掩码键不可保存（保存 `'••••'` 即腐蚀数据，正是 F-1 要封的回路）。
 * **`hearing_reminder_last_fired` 绝不在内**（当日幂等内部键，仅主进程
 * hearingReminder.ts 可写，渲染层不可写不可见——不变量 10）。
 */
export const SETTING_SAVABLE_KEYS: readonly string[] = [...SETTINGS_PLAIN_WHITELIST];

export type SaveSettingsKvResult = { ok: true; saved: string[] } | { ok: false; error: string };

/**
 * `settings:save` 的实现体（main.js handler 一行直通）：
 *  - 整批校验、整批拒绝（**非白名单键 / 非 string 值 → {ok:false,error}，不部分写**）；
 *  - 值必须 string（数字/布尔/null/对象一律拒，指名违规键）；
 *  - 空 kv → { ok: true, saved: [] }（无害幂等）；
 *  - 键名去重交给对象语义（重复键天然合并）；saved 返回实际写入键序 = 入参键序。
 * 保存只提交本域字段（不变量 2）由渲染层分仓 store 保证，本函数是**最后防线**（键面）。
 */
export function saveSettingsKv(kv: unknown): SaveSettingsKvResult {
  if (kv === null || typeof kv !== 'object' || Array.isArray(kv)) {
    return { ok: false, error: 'kv 必须是对象' };
  }
  const entries = Object.entries(kv as Record<string, unknown>);
  if (entries.length === 0) return { ok: true, saved: [] };
  const allowed = new Set(SETTING_SAVABLE_KEYS);
  const badKeys = entries.filter(([k]) => !allowed.has(k)).map(([k]) => k);
  if (badKeys.length > 0) {
    return { ok: false, error: `键不在保存白名单: ${badKeys.join(', ')}` };
  }
  const badTypes = entries.filter(([, v]) => typeof v !== 'string').map(([k]) => k);
  if (badTypes.length > 0) {
    return { ok: false, error: `值必须是 string，违规键: ${badTypes.join(', ')}` };
  }
  if (!setSetting) throw new Error(NOT_INITIALIZED_WRITE);
  const saved: string[] = [];
  for (const [key, value] of entries) {
    setSetting(key, value as string);
    saved.push(key);
  }
  return { ok: true, saved };
}

/**
 * 纯函数：对全表 KV 产出 masked 快照。**默认 masked**——白名单外的键值一律掩码；
 * 未知键同样掩码（宁遮勿漏）。白名单键原值透传（null/undefined 归一为 ''）。
 * 非白名单的非字符串值（脏数据/数字）→ 统一 `'••••'`：不 String() 强转，避免从
 * 长度/形状侧信道泄露，也不产出 '[object Object]' 这类假原值。
 */
export function maskSettings(
  kvs: Record<string, unknown>,
  whitelist: readonly string[] = SETTINGS_PLAIN_WHITELIST,
): Record<string, string> {
  const plain = new Set(whitelist);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(kvs)) {
    if (plain.has(key)) {
      out[key] = value == null ? '' : String(value);
      continue;
    }
    if (value == null || value === '') out[key] = '';
    else if (typeof value !== 'string') out[key] = '••••';
    else out[key] = maskSecretValue(value);
  }
  return out;
}

/** settings:get 的数据段：读全表 → masked 快照（IO 都在注入的实现里，本函数零逻辑） */
export function readSettingsMasked(): Record<string, string> {
  return maskSettings(getAllSettings());
}

/* ===================== ③ 视觉模型 apiConfig 组装 ===================== */

// 旧 DeepSeek 默认值 → 火山引擎（与 main.js 原两 handler 内联的迁移常量逐字一致）
const OLD_DEEPSEEK_URL = 'https://api.deepseek.com/v1/chat/completions';
const OLD_DEEPSEEK_MODEL = 'deepseek-chat';
const NEW_VOLCANO_URL = 'https://ark.cn-beijing.volces.com/api/v3/chat/completions';
const NEW_VOLCANO_MODEL = 'doubao-vision-pro-32k';

/** aiPdf.ts callVisionAPI 消费的配置形状（键序 apiUrl→apiKey→model 与原对象字面量一致） */
export interface VisionApiConfig {
  apiUrl: string;
  apiKey: string;
  model: string;
}

/**
 * #94 / #95 两 handler 的重复段收敛（返回形状逐字不变）：
 * 读 ai_api_url / ai_model / ai_api_key 三键，并把「仍是旧 DeepSeek 默认值」的
 * 存量配置自动迁移为火山引擎默认值。
 */
export function loadVisionApiConfig(): VisionApiConfig {
  let apiUrl = getSetting('ai_api_url', NEW_VOLCANO_URL);
  let model = getSetting('ai_model', NEW_VOLCANO_MODEL);

  // Auto-migrate old defaults
  if (apiUrl === OLD_DEEPSEEK_URL) apiUrl = NEW_VOLCANO_URL;
  if (model === OLD_DEEPSEEK_MODEL) model = NEW_VOLCANO_MODEL;

  return {
    apiUrl,
    apiKey: getSetting('ai_api_key', ''),
    model,
  };
}
