/**
 * T11d：stores/settingsForms.ts —— 设置区三域表单。
 * 钉死：① init 按域回填（兜底链与拆分前 App.vue loadSettings 逐字一致）；
 * ② normalizeAiConfig 表驱动（DeepSeek→Volcano 读侧归一，与主进程
 *    settingsService.loadVisionApiConfig 同规则——主进程那份在
 *    settingsService.test.ts ③ 另有守卫，两处必须同步改）；
 * ③ 各域 save 只提交本域字段（互不牵连）。
 * mock window.electronAPI（environment=node），零真实 IPC。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import {
  useSettingsFormsStore,
  normalizeAiConfig,
  VOLCANO_API_URL,
  VOLCANO_MODEL,
} from '../src/stores/settingsForms';

const OLD_URL = 'https://api.deepseek.com/v1/chat/completions';
const OLD_MODEL = 'deepseek-chat';

let prevWindow: unknown;

function mockElectronAPI(handlers: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).window = { electronAPI: handlers };
}

describe('settingsForms store（T11d）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });

  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  /* ---------------- ① init 回填 ---------------- */

  it('KV 缺省：三表单落回与拆分前逐字一致的默认值', async () => {
    mockElectronAPI({ getSettings: async () => ({}) });
    const store = useSettingsFormsStore();
    await store.init();
    expect(store.pushForm).toMatchObject({
      local_notification_enabled: 'true',
      notification_type: 'WeCom',
      wecom_webhook: '',
      tg_bot_token: '',
      tg_chat_id: '',
      wecom_smartsheet_webhook: '',
    });
    expect(store.courtForm).toMatchObject({ court_enabled: 'false', court_download_dir: '' });
    expect(store.aiConfigForm).toMatchObject({
      api_url: VOLCANO_API_URL,
      api_key: '',
      model: VOLCANO_MODEL,
    });
  });

  it('KV 有值：按域回填（推送 6 / 法院 2 / AI 3 各自进各自表单）', async () => {
    mockElectronAPI({
      getSettings: async () => ({
        local_notification_enabled: 'false',
        notification_type: 'Telegram',
        wecom_webhook: 'https://w/x',
        tg_bot_token: 'tok',
        tg_chat_id: '42',
        wecom_smartsheet_webhook: 'https://s/y',
        court_enabled: 'true',
        court_download_dir: 'D:\\法院文书',
        ai_api_url: 'https://my/api',
        ai_api_key: 'sk-k',
        ai_model: 'my-vision',
      }),
    });
    const store = useSettingsFormsStore();
    await store.init();
    expect(store.pushForm.notification_type).toBe('Telegram');
    expect(store.pushForm.wecom_smartsheet_webhook).toBe('https://s/y');
    expect(store.courtForm.court_download_dir).toBe('D:\\法院文书');
    expect(store.aiConfigForm.api_url).toBe('https://my/api');
  });

  it('getSettings 抛错：init 冒出异常（吞错策略留在调用方，与旧 App.vue 一致）', async () => {
    mockElectronAPI({
      getSettings: async () => {
        throw new Error('db locked');
      },
    });
    const store = useSettingsFormsStore();
    await expect(store.init()).rejects.toThrow('db locked');
  });

  /* ---------------- ② DeepSeek→Volcano 归一（表驱动） ---------------- */

  const aiCases: Array<{ name: string; kv: Record<string, string>; want: { api_url: string; api_key: string; model: string } }> = [
    {
      name: '两键都是旧 DeepSeek 默认 → 全换火山，key 保留',
      kv: { ai_api_url: OLD_URL, ai_model: OLD_MODEL, ai_api_key: 'sk-keep' },
      want: { api_url: VOLCANO_API_URL, api_key: 'sk-keep', model: VOLCANO_MODEL },
    },
    {
      name: '只有 url 是旧默认 → 只迁 url',
      kv: { ai_api_url: OLD_URL, ai_model: 'my-vision' },
      want: { api_url: VOLCANO_API_URL, api_key: '', model: 'my-vision' },
    },
    {
      name: '只有 model 是旧默认 → 只迁 model',
      kv: { ai_api_url: 'https://custom/api', ai_model: OLD_MODEL },
      want: { api_url: 'https://custom/api', api_key: '', model: VOLCANO_MODEL },
    },
    {
      name: '用户自配的非默认值原样透传（不得被迁移改写）',
      kv: { ai_api_url: 'https://my.v1/chat', ai_model: 'deepseek-v3', ai_api_key: 'k' },
      want: { api_url: 'https://my.v1/chat', api_key: 'k', model: 'deepseek-v3' },
    },
    {
      name: '两键全缺省 → 火山默认（旧空值回退链）',
      kv: {},
      want: { api_url: VOLCANO_API_URL, api_key: '', model: VOLCANO_MODEL },
    },
  ];
  for (const c of aiCases) {
    it(`normalizeAiConfig：${c.name}`, () => {
      expect(normalizeAiConfig(c.kv)).toEqual(c.want);
    });
  }

  it('init 也走同一归一（读旧 DeepSeek 默认即归火山）', async () => {
    mockElectronAPI({ getSettings: async () => ({ ai_api_url: OLD_URL, ai_model: OLD_MODEL }) });
    const store = useSettingsFormsStore();
    await store.init();
    expect(store.aiConfigForm.api_url).toBe(VOLCANO_API_URL);
    expect(store.aiConfigForm.model).toBe(VOLCANO_MODEL);
  });

  /* ---------------- ③ 各域 save 只提交本域字段 ---------------- */

  it('savePushForm：载荷键集合恰为推送域 6 键（不带法院/AI 键）', async () => {
    let payload: Record<string, string> | null = null;
    mockElectronAPI({ saveSettings: async (p: Record<string, string>) => { payload = p; } });
    const store = useSettingsFormsStore();
    await store.savePushForm();
    expect(Object.keys(payload!).sort()).toEqual([
      'local_notification_enabled',
      'notification_type',
      'tg_bot_token',
      'tg_chat_id',
      'wecom_smartsheet_webhook',
      'wecom_webhook',
    ]);
  });

  it('saveCourtForm：载荷键集合恰为法院域 2 键', async () => {
    let payload: Record<string, string> | null = null;
    mockElectronAPI({ saveSettings: async (p: Record<string, string>) => { payload = p; } });
    const store = useSettingsFormsStore();
    await store.saveCourtForm();
    expect(Object.keys(payload!).sort()).toEqual(['court_download_dir', 'court_enabled']);
  });

  it('saveAiConfigForm：载荷恰为 ai_api_url/ai_api_key/ai_model（api_* 域内名映射）', async () => {
    let payload: Record<string, string> | null = null;
    mockElectronAPI({ saveSettings: async (p: Record<string, string>) => { payload = p; } });
    const store = useSettingsFormsStore();
    store.aiConfigForm.api_url = 'https://a';
    store.aiConfigForm.api_key = 'k';
    store.aiConfigForm.model = 'm';
    await store.saveAiConfigForm();
    expect(payload).toEqual({ ai_api_url: 'https://a', ai_api_key: 'k', ai_model: 'm' });
  });

  it('各域 save 互不牵连：只动 pushForm 时 court/ai 载荷不受影响', async () => {
    const payloads: Array<Record<string, string>> = [];
    mockElectronAPI({
      getSettings: async () => ({}),
      saveSettings: async (p: Record<string, string>) => { payloads.push(p); },
    });
    const store = useSettingsFormsStore();
    await store.init();
    store.pushForm.tg_chat_id = '99';
    await store.savePushForm();
    await store.saveCourtForm();
    expect(payloads[0].tg_chat_id).toBe('99');
    expect(payloads[1]).not.toHaveProperty('tg_chat_id');
    expect(payloads[1]).toEqual({ court_enabled: 'false', court_download_dir: '' });
  });
});
