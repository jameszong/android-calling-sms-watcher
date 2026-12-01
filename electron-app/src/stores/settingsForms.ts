/**
 * 设置区表单 store（T11d 拆分 → ⑤b 任务书 §5.1.2 重构）。
 *
 * 三域键集（各域 save 只提交本域字段，互不牵连 = 不变量 2，表驱动测试钉死）：
 *  - pushForm（PUSH 6 键：local_notification_enabled / notification_type /
 *    wecom_webhook / tg_bot_token / tg_chat_id / **hearing_reminder_enabled**）
 *  - courtForm（COURT 2 键：court_enabled / court_download_dir）
 *  - aiConfigForm（AI 4 键：ai_api_url / ai_api_key / ai_model /
 *    **wecom_smartsheet_webhook**，G 裁决自 PUSH 搬入；键名不变=不变量 4）
 *
 * ⑤b 换装：
 *  - init() 走 `settings:get`（S 裁决：masked 快照；12 表单键全在 plain 白名单
 *    → 回读=原值，表单语义不变；**页面不再持有原始 KV 大包**）；失败不抛：
 *    空表兜底（各键落 init 默认值）并返回 {ok:false,error} 供组件感知。
 *  - 三 save 走 `settings:save({kv})`（P 裁决 15 键白名单；整批拒绝语义：
 *    envelope {ok:false,error} 不抛）。载荷由**导出的纯函数**（pushFormToKv /
 *    courtFormToKv / aiConfigFormToKv）构造——键集表驱动测试直测纯函数。
 *  - **F-5 裁决（缺失态可见）**：notification_type 初值**不**虚构 'WeCom'——
 *    库里没有该键 = 表单 ''（「未设定」）。写侧自收口 C-2 起**恒写入**（空态
 *    显式落 ''，「未设定」可持久）；'' 与缺失在 pusher 语义严格相同
 *    （H 裁决 B-1：缺失/空→全推已配置），兜底不被保存动作抹掉。
 *  - 测试按钮 / 目录选择 / 法院测试下载 / 历史修复 / hearingPushNow 收进本 store
 *    （组件零直调 IPC=不变量 12；ElMessage 反馈留组件层）。返回形态统一
 *    `{ok, error?, ...}`；promise rejection 一律归并进 `{ok:false,error}`。
 *
 * DeepSeek→Volcano 归一化保留在 init()。⚠ 主进程 settingsService
 * .loadVisionApiConfig 有一份同规则（既定现状）；规则改动两处同步
 * （对照测试 test/stores.settingsForms.test.ts 与 test/settingsService.test.ts ③）。
 *
 * 键名 ↔ settingsService.SETTINGS_PLAIN_WHITELIST 的对应关系由
 * test/settingsService.test.ts ④ 守卫（grep SettingsPage.vue 三表单 v-model）拦截。
 *
 * ⚠ 局部窄接口 `LegacyTestBridge`：testLocalNotification / testWecomWebhook /
 * testTelegram 三桥是旧通道名、types.d.ts 无成员（UNBOUND 冻结清单在册）；
 * 给它们补声明须同步改 test/ipcGuards.test.ts（⑤b 清单外），故此处单点受控
 * 转型（非 `(window as any)`），桥去留归 ⑤ parity 取证。
 */
import { defineStore } from 'pinia';
import { reactive, ref } from 'vue';
import type { AppInfoEnvelope } from '../appInfo';

/** 旧 DeepSeek 默认值与新火山默认值（迁移规则与主进程 loadVisionApiConfig 逐字一致） */
const OLD_DEEPSEEK_URL = 'https://api.deepseek.com/v1/chat/completions';
const OLD_DEEPSEEK_MODEL = 'deepseek-chat';
export const VOLCANO_API_URL = 'https://ark.cn-beijing.volces.com/api/v3/chat/completions';
export const VOLCANO_MODEL = 'doubao-vision-pro-32k';

/** 推送/通知域写回键集合（settings:save PUSH 域载荷键，⑤b：+hearing_reminder_enabled、−smartsheet） */
export const PUSH_SETTING_KEYS = [
  'local_notification_enabled',
  'notification_type',
  'wecom_webhook',
  'tg_bot_token',
  'tg_chat_id',
  'hearing_reminder_enabled',
] as const;
/** 法院电子送达域写回键集合（2026-12-01 +court_receipt_enabled：下载后向法院确认开关） */
export const COURT_SETTING_KEYS = ['court_enabled', 'court_download_dir', 'court_receipt_enabled'] as const;
/** AI 模型与识别域写回键集合（G 裁决：smartsheet 属本域） */
export const AI_SETTING_KEYS = [
  'ai_api_url',
  'ai_api_key',
  'ai_model',
  'wecom_smartsheet_webhook',
] as const;

export interface PushFormState {
  local_notification_enabled: string;
  /** 'WeCom' | 'Telegram' | 'None' | ''（'' = 未设定，pusher 缺失兜底全推，H/F-5 裁决） */
  notification_type: string;
  wecom_webhook: string;
  tg_bot_token: string;
  tg_chat_id: string;
  /** ⑤a J 裁决新键：开庭当日 08:30 提醒开关（'true'/'false'，默认关=不变量 10） */
  hearing_reminder_enabled: string;
}

export interface CourtFormState {
  court_enabled: string;
  court_download_dir: string;
  /** 'true'|'false'；默认 'true'（仅显式 'false' 关闭自动签收） */
  court_receipt_enabled: string;
}

export interface AiConfigFormState {
  api_url: string;
  api_key: string;
  model: string;
  wecom_smartsheet_webhook: string;
}

type SettingsKV = Record<string, string>;
export type FormKv = Record<string, string>;
export interface ActionResult {
  ok: boolean;
  error?: string;
}

/**
 * PUSH 域载荷纯函数（可单测）。notification_type **恒写入**（⑤b 收口 C-2，
 * 取代原「空态不写键」条件式）：F-5 约束的是 init 读路径不得虚构 'WeCom'
 * （缺失态可见）；写路径空态显式落 ''，用户选「未设定」保存才能持久
 * （条件式下已有 'WeCom' 的库保存后旧值残留、下次回显旧值=选项静默失效，
 * F-1 同类腐蚀）。'' 是合法 string、在 15 键白名单内（saveSettingsKv 接受）；
 * pusher 对 '' 与缺失行为严格相同（H 裁决 B-1：缺失/空→全推已配置）零扰动；
 * settings:get plain 白名单原值透传 ''。
 */
export function pushFormToKv(form: PushFormState): FormKv {
  return {
    local_notification_enabled: form.local_notification_enabled,
    notification_type: form.notification_type,
    wecom_webhook: form.wecom_webhook,
    tg_bot_token: form.tg_bot_token,
    tg_chat_id: form.tg_chat_id,
    hearing_reminder_enabled: form.hearing_reminder_enabled,
  };
}

/** COURT 域载荷纯函数 */
export function courtFormToKv(form: CourtFormState): FormKv {
  return {
    court_enabled: form.court_enabled,
    court_download_dir: form.court_download_dir,
    court_receipt_enabled: form.court_receipt_enabled,
  };
}

/** AI 域载荷纯函数（表单短名 → settings 全名键） */
export function aiConfigFormToKv(form: AiConfigFormState): FormKv {
  return {
    ai_api_url: form.api_url,
    ai_api_key: form.api_key,
    ai_model: form.model,
    wecom_smartsheet_webhook: form.wecom_smartsheet_webhook,
  };
}

/**
 * 读侧归一化（纯函数，可单测）：空值 → 火山默认；仍是旧 DeepSeek 默认值的
 * 逐项换成火山；用户自配的其他值原样透传。key/smart 表 webhook 只回显不迁移。
 */
export function normalizeAiConfig(s: SettingsKV): AiConfigFormState {
  let aiUrl = s.ai_api_url || VOLCANO_API_URL;
  let aiModel = s.ai_model || VOLCANO_MODEL;
  if (aiUrl === OLD_DEEPSEEK_URL) aiUrl = VOLCANO_API_URL;
  if (aiModel === OLD_DEEPSEEK_MODEL) aiModel = VOLCANO_MODEL;
  return {
    api_url: aiUrl,
    api_key: s.ai_api_key || '',
    model: aiModel,
    wecom_smartsheet_webhook: s.wecom_smartsheet_webhook || '',
  };
}

/** 三测试桥的局部窄接口（types.d.ts 无成员，见文件头 ⚠；签名逐字对齐 preload.js:124-127） */
interface LegacyTestBridge {
  testLocalNotification(): Promise<{ success?: boolean; message?: string }>;
  testWecomWebhook(url: string): Promise<{ success?: boolean; message?: string }>;
  testTelegram(botToken: string, chatId: string): Promise<{ success?: boolean; message?: string }>;
}
const legacyTestBridge = (): LegacyTestBridge =>
  window.electronAPI as unknown as LegacyTestBridge;

/** sendWecom/sendTelegram 的 {success,message} → {ok,error} 归一（成功判定唯一处） */
function testOutcome(r: { success?: boolean; message?: string } | null | undefined): ActionResult {
  return r && r.success ? { ok: true } : { ok: false, error: r?.message || '推送失败' };
}

export const useSettingsFormsStore = defineStore('settingsForms', () => {
  // 默认值与拆分前一致，除两处 ⑤b 裁决变更：notification_type 缺失态=''；
  // hearing_reminder_enabled 默认 'false'（不变量 10）。
  const pushForm = reactive<PushFormState>({
    local_notification_enabled: 'true',
    notification_type: '',
    wecom_webhook: '',
    tg_bot_token: '',
    tg_chat_id: '',
    hearing_reminder_enabled: 'false',
  });
  const courtForm = reactive<CourtFormState>({
    court_enabled: 'false',
    court_download_dir: '',
    court_receipt_enabled: 'true', // 默认开（任务书 §0.2：用户裁决默认开）
  });
  const aiConfigForm = reactive<AiConfigFormState>({
    api_url: VOLCANO_API_URL,
    api_key: '',
    model: VOLCANO_MODEL,
    wecom_smartsheet_webhook: '',
  });

  /** 是否已**成功**回读过一次（ensureInit 的门；init 自身恒重读、不受它拦截） */
  const loaded = ref(false);

  /**
   * 加载 masked 设置快照并按域回填三表单（S 裁决：settings:get）。
   * 失败（ok:false / 'error' in res / rejection）→ 空表兜底：不抛，各键走
   * init 默认值（与旧 App.vue console.error 吞错相比语义等价——表单仍是默认值，
   * 用户可感知由调用方按需提示）。
   */
  async function init(): Promise<ActionResult> {
    let s: SettingsKV = {};
    let error: string | undefined;
    try {
      const res = await window.electronAPI.settingsGet();
      if (res && res.ok) s = res.settings || {};
      else error = (res && res.error) || '读取设置失败';
    } catch (err) {
      error = String((err as Error)?.message ?? err);
    }
    pushForm.local_notification_enabled = s.local_notification_enabled || 'true';
    // F-5：缺失 = ''（未设定），不得虚构 'WeCom'。C-2 读路径核：plain 白名单把
    // 库中已持久化的 '' 原值透传 → ?? 保留 '' → select 显示「未设定」；即便
    // 实现改为对 '' 跳过赋值，表单默认恰为 ''，两路径结果同一（不特判，少一个分支）。
    pushForm.notification_type = s.notification_type ?? '';
    pushForm.wecom_webhook = s.wecom_webhook || '';
    pushForm.tg_bot_token = s.tg_bot_token || '';
    pushForm.tg_chat_id = s.tg_chat_id || '';
    pushForm.hearing_reminder_enabled = s.hearing_reminder_enabled || 'false';
    courtForm.court_enabled = s.court_enabled || 'false';
    courtForm.court_download_dir = s.court_download_dir || '';
    // 签收开关：仅显式 'false' 显示关；缺省/空/未知值均显示开（默认开口径）
    courtForm.court_receipt_enabled = s.court_receipt_enabled === 'false' ? 'false' : 'true';
    const ai = normalizeAiConfig(s);
    aiConfigForm.api_url = ai.api_url;
    aiConfigForm.api_key = ai.api_key;
    aiConfigForm.model = ai.model;
    aiConfigForm.wecom_smartsheet_webhook = ai.wecom_smartsheet_webhook;
    // 失败不置 loaded（表单已落默认值）：让下一次 ensureInit 有机会重读，
    // 避免一次性读取失败后「保存位置」等跨页只读值永久显示默认值。
    if (!error) loaded.value = true;
    return error ? { ok: false, error } : { ok: true };
  }

  /**
   * 按需初始化（任务 G · 惰性挂载配套）：设置页此前是「App 启动即挂载」，
   * `court_download_dir` 因此对所有页面可用。改成首访挂载后，文书库的批量下载结果面板
   * （`settingsForms.courtForm.court_download_dir`）会在从未进过设置页时误显「(默认)」。
   * 故由需要读设置值的**非设置页**在挂载时调本方法：已加载则 no-op（只读一次），
   * 设置页仍走 init()（进入即重读，保留「外部改动可见」的既有语义）。
   * 失败静默（读不到就用默认值；设置页自己会提示）。
   */
  let ensureInflight: Promise<void> | null = null;
  async function ensureInit(): Promise<void> {
    if (loaded.value) return;
    if (!ensureInflight) {
      ensureInflight = init()
        .then(() => undefined)
        .finally(() => {
          ensureInflight = null;
        });
    }
    await ensureInflight;
  }

  // ---- 各域 save：只提交本域字段（互不牵连）；envelope 失败不抛 ----
  async function saveKv(kv: FormKv): Promise<ActionResult> {
    try {
      const r = await window.electronAPI.settingsSave({ kv });
      return r.ok ? { ok: true } : { ok: false, error: r.error || '保存失败' };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  function savePushForm(): Promise<ActionResult> {
    return saveKv(pushFormToKv(pushForm));
  }
  function saveCourtForm(): Promise<ActionResult> {
    return saveKv(courtFormToKv(courtForm));
  }
  function saveAiConfigForm(): Promise<ActionResult> {
    return saveKv(aiConfigFormToKv(aiConfigForm));
  }

  // ---- 测试 / 目录选择 / 法院工具动作（组件零直调 IPC；不变量 3：用表单当前值） ----

  async function testLocalNotification(): Promise<ActionResult> {
    try {
      await legacyTestBridge().testLocalNotification();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /** 测试企微 webhook：用输入框当前值（未保存也可测，不变量 3） */
  async function testWecom(): Promise<ActionResult> {
    try {
      const res = await legacyTestBridge().testWecomWebhook(pushForm.wecom_webhook);
      return testOutcome(res);
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  async function testTelegram(): Promise<ActionResult> {
    try {
      const res = await legacyTestBridge().testTelegram(pushForm.tg_bot_token, pushForm.tg_chat_id);
      return testOutcome(res);
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /** 打开目录选择器；选中即回填 courtForm.court_download_dir（取消 = 无操作） */
  async function selectCourtDownloadDir(): Promise<ActionResult & { dir?: string }> {
    try {
      const dir = await window.electronAPI.openCourtDownloadDir();
      if (dir) courtForm.court_download_dir = dir;
      return { ok: true, dir: dir || undefined };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /** 测试法院 URL 下载（结果 {ok, count?, error?}；文书/短信刷新编排留组件层） */
  async function testCourtDownload(url: string): Promise<ActionResult & { count?: number }> {
    try {
      const res = await window.electronAPI.testCourtDownload(url);
      return res.success
        ? { ok: true, count: res.count ?? 0 }
        : { ok: false, error: res.message || '下载失败' };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /** 修复历史丢失文书：透传主进程结果对象（结果面板逐字段渲染在组件层） */
  async function repairMissingCourtDocuments(): Promise<{
    ok: boolean;
    error?: string;
    result?: Awaited<ReturnType<typeof window.electronAPI.repairMissingCourtDocuments>> | null;
  }> {
    try {
      const res = await window.electronAPI.repairMissingCourtDocuments();
      return { ok: res.success, error: res.success ? undefined : res.error || '修复失败', result: res };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err), result: null };
    }
  }

  /**
   * 2026-12-01 法院签收回执卡：手动补签（court:receiptSend）。
   * 输入框当前值直传；envelope {ok,status,verify,message,sdbh?} 原样透传；
   * rejection 归并 {ok:false,error}（不抛出）。
   */
  async function receiptSend(url: string): Promise<{
    ok: boolean;
    status?: string;
    verify?: string;
    message?: string;
    sdbh?: string;
    error?: string;
  }> {
    try {
      const res = await window.electronAPI.courtReceiptSend({ url });
      return res;
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /** ⑤a K 裁决：立即同步全部开庭到企微（hearing:pushNow envelope 原样透传） */
  async function pushNow(): Promise<{
    ok: boolean;
    pushed: number;
    error?: string;
    total?: number;
    failed?: number;
  }> {
    try {
      const r = await window.electronAPI.hearingPushNow();
      return { ok: r.ok, pushed: r.pushed ?? 0, error: r.error, total: r.total, failed: r.failed };
    } catch (err) {
      return { ok: false, pushed: 0, error: String((err as Error)?.message ?? err) };
    }
  }

  // ---- 内部版本（app:info，2026-11-19 设置页底行；envelope 唯一出口） ----
  /** null=未读；读过后恒为 envelope（成功或失败如实落，不抛） */
  const appInfo = ref<AppInfoEnvelope | null>(null);
  let appInfoInflight: Promise<ActionResult> | null = null;
  /**
   * 读一次内部版本（幂等：已读/在途共用同一发）。失败写入 {ok:false,error}
   * 信封不抛——设置页底行由 formatAppVersionLine 如实显示「读取失败」，不
   * 影响其它仓。
   */
  function loadAppInfo(): Promise<ActionResult> {
    if (appInfo.value) {
      return Promise.resolve(
        appInfo.value.ok ? { ok: true } : { ok: false, error: appInfo.value.error },
      );
    }
    if (appInfoInflight) return appInfoInflight;
    appInfoInflight = (async (): Promise<ActionResult> => {
      try {
        const bridge = window.electronAPI as unknown as { appInfo?: () => Promise<AppInfoEnvelope> };
        if (typeof bridge?.appInfo !== 'function') {
          appInfo.value = { ok: false, error: '版本接口未就绪' };
          return { ok: false, error: '版本接口未就绪' };
        }
        const env = await bridge.appInfo();
        if (env && env.ok === true && env.info) {
          appInfo.value = { ok: true, info: env.info };
          return { ok: true };
        }
        const err = (env && env.ok === false && env.error) || '读取版本失败';
        appInfo.value = { ok: false, error: err };
        return { ok: false, error: err };
      } catch (err) {
        const msg = String((err as Error)?.message ?? err);
        appInfo.value = { ok: false, error: msg };
        return { ok: false, error: msg };
      }
    })().finally(() => {
      appInfoInflight = null;
    });
    return appInfoInflight;
  }

  return {
    pushForm,
    courtForm,
    aiConfigForm,
    appInfo,
    loadAppInfo,
    init,
    ensureInit,
    savePushForm,
    saveCourtForm,
    saveAiConfigForm,
    testLocalNotification,
    testWecom,
    testTelegram,
    selectCourtDownloadDir,
    testCourtDownload,
    repairMissingCourtDocuments,
    receiptSend,
    pushNow,
  };
});
