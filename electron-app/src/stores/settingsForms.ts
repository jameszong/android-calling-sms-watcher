/**
 * 设置区表单 store（T11d：settingsForm 按域拆分）。
 *
 * 原先 App.vue 一个 settingsForm 混装推送 + 法院送达 8 个键、一次整包写回，
 * AI 配置另 3 键；DeepSeek→Volcano 读侧迁移也内联在 loadSettings 里。
 * 本 store 把它拆成三个域：
 *  - pushForm（6 键：local_notification_enabled / notification_type /
 *    wecom_webhook / tg_bot_token / tg_chat_id / wecom_smartsheet_webhook）
 *  - courtForm（2 键：court_enabled / court_download_dir）
 *  - aiConfigForm（3 键：api_url / api_key / model，写回映射 ai_api_url /
 *    ai_api_key / ai_model）
 * 各域 save 只提交本域字段（互不牵连）；旧「保存设置」按钮 = push + court
 * 两域各提交一次（字段集合与旧的整包写回一致）。
 *
 * DeepSeek→Volcano 归一化在 init()（渲染层加载设置时读旧默认值即归一）。
 * ⚠ 主进程 settingsService.loadVisionApiConfig 有一份同规则（既定现状，本卡
 * 不删主进程那份）；这里收拢的是**渲染层这份的唯一出处**。规则改动必须两处
 * 同步（对照表驱动测试 test/stores.settingsForms.test.ts 与
 * test/settingsService.test.ts ③）。
 *
 * 键名 ↔ settingsService.SETTINGS_PLAIN_WHITELIST 的对应关系由
 * test/settingsService.test.ts ④ 守卫（grep 三表单 v-model），漂移即红。
 */
import { defineStore } from 'pinia';
import { reactive } from 'vue';

/** 旧 DeepSeek 默认值与新火山默认值（迁移规则与主进程 loadVisionApiConfig 逐字一致） */
const OLD_DEEPSEEK_URL = 'https://api.deepseek.com/v1/chat/completions';
const OLD_DEEPSEEK_MODEL = 'deepseek-chat';
export const VOLCANO_API_URL = 'https://ark.cn-beijing.volces.com/api/v3/chat/completions';
export const VOLCANO_MODEL = 'doubao-vision-pro-32k';

/** 推送/通知域写回键集合（与 saveSettings 载荷逐一对应） */
export const PUSH_SETTING_KEYS = [
  'local_notification_enabled',
  'notification_type',
  'wecom_webhook',
  'tg_bot_token',
  'tg_chat_id',
  'wecom_smartsheet_webhook',
] as const;
/** 法院电子送达域写回键集合 */
export const COURT_SETTING_KEYS = ['court_enabled', 'court_download_dir'] as const;

export interface PushFormState {
  local_notification_enabled: string;
  notification_type: string;
  wecom_webhook: string;
  tg_bot_token: string;
  tg_chat_id: string;
  wecom_smartsheet_webhook: string;
}

export interface CourtFormState {
  court_enabled: string;
  court_download_dir: string;
}

export interface AiConfigFormState {
  api_url: string;
  api_key: string;
  model: string;
}

type SettingsKV = Record<string, string>;

/**
 * 读侧归一化（纯函数，可单测）：空值 → 火山默认；仍是旧 DeepSeek 默认值的
 * 逐项换成火山；用户自配的其他值原样透传。key 只回显不迁移。
 */
export function normalizeAiConfig(s: SettingsKV): AiConfigFormState {
  let aiUrl = s.ai_api_url || VOLCANO_API_URL;
  let aiModel = s.ai_model || VOLCANO_MODEL;
  if (aiUrl === OLD_DEEPSEEK_URL) aiUrl = VOLCANO_API_URL;
  if (aiModel === OLD_DEEPSEEK_MODEL) aiModel = VOLCANO_MODEL;
  return { api_url: aiUrl, api_key: s.ai_api_key || '', model: aiModel };
}

export const useSettingsFormsStore = defineStore('settingsForms', () => {
  // 默认值与拆分前的 settingsForm / aiConfigForm 声明逐字一致（App.vue 旧 L1747–1748）
  const pushForm = reactive<PushFormState>({
    local_notification_enabled: 'true',
    notification_type: 'WeCom',
    wecom_webhook: '',
    tg_bot_token: '',
    tg_chat_id: '',
    wecom_smartsheet_webhook: '',
  });
  const courtForm = reactive<CourtFormState>({
    court_enabled: 'false',
    court_download_dir: '',
  });
  const aiConfigForm = reactive<AiConfigFormState>({
    api_url: VOLCANO_API_URL,
    api_key: '',
    model: VOLCANO_MODEL,
  });

  /**
   * 加载设置 KV 并按域回填三表单（旧 App.vue loadSettings 的状态写入部分）。
   * 含 DeepSeek→Volcano 归一。抛错不吞（调用方保持旧的 console.error 出口）。
   */
  async function init(): Promise<void> {
    const s = await window.electronAPI.getSettings();
    pushForm.local_notification_enabled = s.local_notification_enabled || 'true';
    pushForm.notification_type = s.notification_type || 'WeCom';
    pushForm.wecom_webhook = s.wecom_webhook || '';
    pushForm.tg_bot_token = s.tg_bot_token || '';
    pushForm.tg_chat_id = s.tg_chat_id || '';
    pushForm.wecom_smartsheet_webhook = s.wecom_smartsheet_webhook || '';
    courtForm.court_enabled = s.court_enabled || 'false';
    courtForm.court_download_dir = s.court_download_dir || '';
    const ai = normalizeAiConfig(s);
    aiConfigForm.api_url = ai.api_url;
    aiConfigForm.api_key = ai.api_key;
    aiConfigForm.model = ai.model;
  }

  // ---- 各域 save：只提交本域字段（互不牵连）----

  async function savePushForm(): Promise<void> {
    await window.electronAPI.saveSettings({
      local_notification_enabled: pushForm.local_notification_enabled,
      notification_type: pushForm.notification_type,
      wecom_webhook: pushForm.wecom_webhook,
      tg_bot_token: pushForm.tg_bot_token,
      tg_chat_id: pushForm.tg_chat_id,
      wecom_smartsheet_webhook: pushForm.wecom_smartsheet_webhook,
    });
  }

  async function saveCourtForm(): Promise<void> {
    await window.electronAPI.saveSettings({
      court_enabled: courtForm.court_enabled,
      court_download_dir: courtForm.court_download_dir,
    });
  }

  async function saveAiConfigForm(): Promise<void> {
    await window.electronAPI.saveSettings({
      ai_api_url: aiConfigForm.api_url,
      ai_api_key: aiConfigForm.api_key,
      ai_model: aiConfigForm.model,
    });
  }

  return {
    pushForm,
    courtForm,
    aiConfigForm,
    init,
    savePushForm,
    saveCourtForm,
    saveAiConfigForm,
  };
});
