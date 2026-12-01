/**
 * ⑤b 重写：stores/settingsForms.ts —— 设置区三域表单（换装 settings:get/settings:save）。
 * 钉死：
 *  ① 三域键集互不牵连（PUSH 6 含 hearing_reminder_enabled 不含 smartsheet；
 *     smartsheet **属 AI 域**=G 裁决；载荷由导出纯函数构造，表驱动直测）；
 *  ② F-5 缺失态可见：init 不虚构 'WeCom'（缺失=''）；pushFormToKv 自收口 C-2 起
 *     **恒写入** notification_type（空态显式落 ''，「未设定」可持久=F-1 同类腐蚀防再发）；
 *  ③ normalizeAiConfig 表驱动（DeepSeek→Volcano 读侧归一，与主进程 settingsService
 *     .loadVisionApiConfig 同规则——主进程那份在 settingsService.test.ts ③ 另有守卫，
 *     两处必须同步改）；
 *  ④ init/save 全部 envelope 化：失败不抛，返回 {ok:false,error}（规则 7 收口，
 *     取代旧 getSettings 抛穿与 console.error 吞错）。
 * mock window.electronAPI（environment=node），零真实 IPC。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import {
  useSettingsFormsStore,
  normalizeAiConfig,
  pushFormToKv,
  courtFormToKv,
  aiConfigFormToKv,
  PUSH_SETTING_KEYS,
  COURT_SETTING_KEYS,
  AI_SETTING_KEYS,
  VOLCANO_API_URL,
  VOLCANO_MODEL,
  type PushFormState,
} from '../src/stores/settingsForms';

const OLD_URL = 'https://api.deepseek.com/v1/chat/completions';
const OLD_MODEL = 'deepseek-chat';

let prevWindow: unknown;

function mockElectronAPI(handlers: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).window = { electronAPI: handlers };
}

/** settings:get 成功信封包装（masked 快照在 ⑤a 主进程侧，渲染层只见 {ok,settings}） */
function getOk(settings: Record<string, string>) {
  return async () => ({ ok: true, settings });
}

const basePush = (): PushFormState => ({
  local_notification_enabled: 'true',
  notification_type: '',
  wecom_webhook: '',
  tg_bot_token: '',
  tg_chat_id: '',
  hearing_reminder_enabled: 'false',
});

describe('settingsForms store（⑤b）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });

  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  /* ---------------- ① 三域键集互不牵连 ---------------- */

  it('键集表常量：PUSH 6 键含 hearing_reminder_enabled 不含 smartsheet；smartsheet 属 AI 域（G 裁决）', () => {
    expect([...PUSH_SETTING_KEYS].sort()).toEqual([
      'hearing_reminder_enabled',
      'local_notification_enabled',
      'notification_type',
      'tg_bot_token',
      'tg_chat_id',
      'wecom_webhook',
    ]);
    expect(COURT_SETTING_KEYS).toEqual(['court_enabled', 'court_download_dir', 'court_receipt_enabled']);
    expect([...AI_SETTING_KEYS].sort()).toEqual([
      'ai_api_key',
      'ai_api_url',
      'ai_model',
      'wecom_smartsheet_webhook',
    ]);
    // 互斥：任一键不得跨域出现
    for (const k of AI_SETTING_KEYS) expect(PUSH_SETTING_KEYS).not.toContain(k);
    for (const k of COURT_SETTING_KEYS) {
      expect(PUSH_SETTING_KEYS).not.toContain(k);
      expect(AI_SETTING_KEYS).not.toContain(k);
    }
    expect(PUSH_SETTING_KEYS).not.toContain('wecom_smartsheet_webhook');
  });

  it('pushFormToKv：默认态（notification_type=空）恒写入该键且落 \'\'（收口 C-2：「未设定」可持久，旧值不残留）', () => {
    const kv = pushFormToKv(basePush());
    expect(Object.keys(kv).sort()).toEqual([
      'hearing_reminder_enabled',
      'local_notification_enabled',
      'notification_type',
      'tg_bot_token',
      'tg_chat_id',
      'wecom_webhook',
    ]);
    expect(kv.notification_type).toBe('');
  });

  it('pushFormToKv：选定值原样写入（含 None=关闭；恒写=不变量，无条件下沉）', () => {
    const kv = pushFormToKv({ ...basePush(), notification_type: 'None' });
    expect(kv.notification_type).toBe('None');
    expect(kv).toHaveProperty('hearing_reminder_enabled', 'false');
  });

  it('courtFormToKv / aiConfigFormToKv：恰为本域键（AI 域表单短名映射 settings 全名）', () => {
    expect(Object.keys(courtFormToKv({ court_enabled: 'true', court_download_dir: 'D:\\x', court_receipt_enabled: 'true' })).sort())
      .toEqual(['court_download_dir', 'court_enabled', 'court_receipt_enabled']);
    expect(aiConfigFormToKv({
      api_url: 'https://a', api_key: 'k', model: 'm', wecom_smartsheet_webhook: 'https://s',
    })).toEqual({
      ai_api_url: 'https://a', ai_api_key: 'k', ai_model: 'm', wecom_smartsheet_webhook: 'https://s',
    });
  });

  /* ---------------- ② init（settings:get masked 回读） ---------------- */

  it('KV 缺省：notification_type 落 ’\'（不虚构 WeCom=F-5），其余键走旧默认，hearing_reminder_enabled 默认关', async () => {
    mockElectronAPI({ settingsGet: getOk({}) });
    const store = useSettingsFormsStore();
    const r = await store.init();
    expect(r.ok).toBe(true);
    expect(store.pushForm.notification_type).toBe('');
    expect(store.pushForm).toMatchObject({
      local_notification_enabled: 'true',
      hearing_reminder_enabled: 'false',
      wecom_webhook: '',
      tg_bot_token: '',
      tg_chat_id: '',
    });
    expect(store.courtForm).toEqual({ court_enabled: 'false', court_download_dir: '', court_receipt_enabled: 'true' });
    expect(store.aiConfigForm).toMatchObject({ api_url: VOLCANO_API_URL, model: VOLCANO_MODEL, wecom_smartsheet_webhook: '' });
  });

  it('KV 有值：三域各回各表（12 键全在 plain 白名单 → masked 回读=原值）', async () => {
    mockElectronAPI({ settingsGet: getOk({
      local_notification_enabled: 'false',
      notification_type: 'Telegram',
      wecom_webhook: 'https://w/x',
      tg_bot_token: 'tok',
      tg_chat_id: '42',
      hearing_reminder_enabled: 'true',
      court_enabled: 'true',
      court_download_dir: 'D:\\法院文书',
      court_receipt_enabled: 'false',
      ai_api_url: 'https://my/api',
      ai_api_key: 'sk-k',
      ai_model: 'my-vision',
      wecom_smartsheet_webhook: 'https://s/y',
    }) });
    const store = useSettingsFormsStore();
    await store.init();
    expect(store.pushForm).toMatchObject({
      notification_type: 'Telegram', hearing_reminder_enabled: 'true', tg_chat_id: '42',
    });
    expect(store.courtForm.court_download_dir).toBe('D:\\法院文书');
    expect(store.courtForm.court_receipt_enabled).toBe('false');
    expect(store.aiConfigForm.wecom_smartsheet_webhook).toBe('https://s/y');
  });

  it('init 失败（envelope ok:false）：不抛，回默认值并带出 error 供组件提示', async () => {
    mockElectronAPI({ settingsGet: async () => ({ ok: false, error: 'db locked', settings: {} }) });
    const store = useSettingsFormsStore();
    store.pushForm.tg_chat_id = 'keep-me';
    const r = await store.init();
    expect(r).toEqual({ ok: false, error: 'db locked' });
    // 失败走空表兜底：表单键回默认（与吞错语义等值的可感知版本）
    expect(store.pushForm.tg_chat_id).toBe('');
  });

  it('init rejection：归并进 {ok:false,error}，绝不抛出', async () => {
    mockElectronAPI({ settingsGet: async () => { throw new Error('boom'); } });
    const store = useSettingsFormsStore();
    const r = await store.init();
    expect(r.ok).toBe(false);
    expect(r.error).toContain('boom');
  });

  /* ---------------- ②b ensureInit（任务 G 惰性挂载配套） ---------------- */

  it('ensureInit：只读一次（并发双调共用同一发），重复调用 no-op', async () => {
    let gets = 0;
    mockElectronAPI({ settingsGet: async () => { gets += 1; return { ok: true, settings: { court_download_dir: 'D:\\a' } }; } });
    const store = useSettingsFormsStore();
    await Promise.all([store.ensureInit(), store.ensureInit()]);
    await store.ensureInit();
    expect(gets).toBe(1);
    expect(store.courtForm.court_download_dir).toBe('D:\\a');
  });

  it('ensureInit 失败后不置门：下次调用会重读（一次性失败不得让跨页只读值永久默认）', async () => {
    let fail = true;
    let gets = 0;
    mockElectronAPI({
      settingsGet: async () => {
        gets += 1;
        return fail ? { ok: false, error: 'db locked', settings: {} } : { ok: true, settings: { court_download_dir: 'D:\\b' } };
      },
    });
    const store = useSettingsFormsStore();
    await store.ensureInit();
    expect(store.courtForm.court_download_dir).toBe('');
    fail = false;
    await store.ensureInit();
    expect(gets).toBe(2);
    expect(store.courtForm.court_download_dir).toBe('D:\\b');
  });

  it('init 恒重读（设置页「进入即刷新外部改动」的既有语义不被 ensureInit 门破坏）', async () => {
    let dir = 'D:\\first';
    let gets = 0;
    mockElectronAPI({ settingsGet: async () => { gets += 1; return { ok: true, settings: { court_download_dir: dir } }; } });
    const store = useSettingsFormsStore();
    await store.ensureInit();
    dir = 'D:\\second';
    await store.init();
    expect(gets).toBe(2);
    expect(store.courtForm.court_download_dir).toBe('D:\\second');
  });

  /* ---------------- ②c court_receipt_enabled（2026-12-01 签收开关：默认开，仅显式 false 关） ---------------- */

  it('默认态（库中无该键）→ court_receipt_enabled=\'true\'（默认开）', async () => {
    mockElectronAPI({ settingsGet: getOk({}) });
    const store = useSettingsFormsStore();
    await store.init();
    expect(store.courtForm.court_receipt_enabled).toBe('true');
  });

  it('库中仅显式 \'false\' 显示关；空串/未知值均显示开', async () => {
    const CASES: Array<[string | undefined, string]> = [
      [undefined, 'true'],   // 缺省
      ['', 'true'],          // 空串
      ['true', 'true'],      // 显式 true
      ['TRUE', 'true'],      // 未知形态（大小写）→ 开
      ['garbage', 'true'],   // 未知值 → 开
      ['false', 'false'],    // 仅显式 false 关闭
    ];
    for (const [value, expected] of CASES) {
      mockElectronAPI({
        settingsGet: getOk(
          value === undefined ? {} : { court_receipt_enabled: value },
        ),
      });
      const store = useSettingsFormsStore();
      await store.init();
      expect(store.courtForm.court_receipt_enabled).toBe(expected);
    }
  });

  it('courtFormToKv：含 court_receipt_enabled 键', () => {
    const kv = courtFormToKv({
      court_enabled: 'true',
      court_download_dir: 'D:\\x',
      court_receipt_enabled: 'false',
    });
    expect(kv.court_receipt_enabled).toBe('false');
    expect(Object.keys(kv).sort()).toEqual(['court_download_dir', 'court_enabled', 'court_receipt_enabled']);
  });

  it('saveCourtForm：载荷含 court_receipt_enabled（签收开关经本仓保存）', async () => {
    let payload: Record<string, string> | null = null;
    mockElectronAPI({
      settingsSave: async (p: { kv: Record<string, string> }) => { payload = p.kv; return { ok: true, saved: 0 }; },
    });
    const store = useSettingsFormsStore();
    store.courtForm.court_receipt_enabled = 'false';
    await store.saveCourtForm();
    expect(payload).toHaveProperty('court_receipt_enabled', 'false');
  });

  /* ---------------- ③ DeepSeek→Volcano 归一（表驱动） ---------------- */

  const aiCases: Array<{ name: string; kv: Record<string, string>; want: { api_url: string; api_key: string; model: string; wecom_smartsheet_webhook: string } }> = [
    {
      name: '两键都是旧 DeepSeek 默认 → 全换火山，key 保留',
      kv: { ai_api_url: OLD_URL, ai_model: OLD_MODEL, ai_api_key: 'sk-keep' },
      want: { api_url: VOLCANO_API_URL, api_key: 'sk-keep', model: VOLCANO_MODEL, wecom_smartsheet_webhook: '' },
    },
    {
      name: '只有 url 是旧默认 → 只迁 url',
      kv: { ai_api_url: OLD_URL, ai_model: 'my-vision' },
      want: { api_url: VOLCANO_API_URL, api_key: '', model: 'my-vision', wecom_smartsheet_webhook: '' },
    },
    {
      name: '只有 model 是旧默认 → 只迁 model',
      kv: { ai_api_url: 'https://custom/api', ai_model: OLD_MODEL },
      want: { api_url: 'https://custom/api', api_key: '', model: VOLCANO_MODEL, wecom_smartsheet_webhook: '' },
    },
    {
      name: '用户自配的非默认值原样透传（不得被迁移改写）',
      kv: { ai_api_url: 'https://my.v1/chat', ai_model: 'deepseek-v3', ai_api_key: 'k' },
      want: { api_url: 'https://my.v1/chat', api_key: 'k', model: 'deepseek-v3', wecom_smartsheet_webhook: '' },
    },
    {
      name: '两键全缺省 → 火山默认（旧空值回退链）',
      kv: {},
      want: { api_url: VOLCANO_API_URL, api_key: '', model: VOLCANO_MODEL, wecom_smartsheet_webhook: '' },
    },
    {
      name: 'smartsheet 只回显不迁移（属 AI 域=G 裁决）',
      kv: { wecom_smartsheet_webhook: 'https://s/y' },
      want: { api_url: VOLCANO_API_URL, api_key: '', model: VOLCANO_MODEL, wecom_smartsheet_webhook: 'https://s/y' },
    },
  ];
  for (const c of aiCases) {
    it(`normalizeAiConfig：${c.name}`, () => {
      expect(normalizeAiConfig(c.kv)).toEqual(c.want);
    });
  }

  it('init 也走同一归一（读旧 DeepSeek 默认即归火山）', async () => {
    mockElectronAPI({ settingsGet: getOk({ ai_api_url: OLD_URL, ai_model: OLD_MODEL }) });
    const store = useSettingsFormsStore();
    await store.init();
    expect(store.aiConfigForm.api_url).toBe(VOLCANO_API_URL);
    expect(store.aiConfigForm.model).toBe(VOLCANO_MODEL);
  });

  /* ---------------- ④ save（settings:save envelope） ---------------- */

  it('savePushForm：载荷恰为 PUSH 域键集（表单值即载荷；不带法院/AI 键）', async () => {
    let payload: Record<string, string> | null = null;
    mockElectronAPI({
      settingsSave: async (p: { kv: Record<string, string> }) => { payload = p.kv; return { ok: true, saved: 0 }; },
    });
    const store = useSettingsFormsStore();
    store.pushForm.tg_chat_id = '99';
    store.pushForm.notification_type = 'WeCom';
    const r = await store.savePushForm();
    expect(r.ok).toBe(true);
    expect(Object.keys(payload!).sort()).toEqual([
      'hearing_reminder_enabled',
      'local_notification_enabled',
      'notification_type',
      'tg_bot_token',
      'tg_chat_id',
      'wecom_webhook',
    ]);
    expect(payload!.tg_chat_id).toBe('99');
    expect(payload!).not.toHaveProperty('wecom_smartsheet_webhook');
  });

  it('saveCourtForm / saveAiConfigForm：各只提交本域字段（互不牵连=不变量 2）', async () => {
    const payloads: Array<Record<string, string>> = [];
    mockElectronAPI({
      settingsSave: async (p: { kv: Record<string, string> }) => { payloads.push(p.kv); return { ok: true, saved: 0 }; },
    });
    const store = useSettingsFormsStore();
    await store.saveCourtForm();
    await store.saveAiConfigForm();
    expect(payloads[0]).toEqual({ court_enabled: 'false', court_download_dir: '', court_receipt_enabled: 'true' });
    expect(payloads[1]).toEqual({
      ai_api_url: VOLCANO_API_URL, ai_api_key: '', ai_model: VOLCANO_MODEL, wecom_smartsheet_webhook: '',
    });
  });

  it('save 白名单整批拒绝（{ok:false,error}）：不抛，error 透出给组件 toast', async () => {
    mockElectronAPI({
      settingsSave: async () => ({ ok: false, error: '不允许的键: x' }),
    });
    const store = useSettingsFormsStore();
    const r = await store.savePushForm();
    expect(r).toEqual({ ok: false, error: '不允许的键: x' });
  });

  it('save rejection：归并进 {ok:false,error}', async () => {
    mockElectronAPI({
      settingsSave: async () => { throw new Error('ipc down'); },
    });
    const store = useSettingsFormsStore();
    const r = await store.saveCourtForm();
    expect(r.ok).toBe(false);
    expect(r.error).toContain('ipc down');
  });

  /* ---------------- 测试动作（不变量 3：用输入框当前值，非已存值） ---------------- */

  it('testWecom 用表单当前值；{success,message} 归一 {ok,error}', async () => {
    let seen = '';
    mockElectronAPI({
      testWecomWebhook: async (url: string) => { seen = url; return { success: false, message: 'bad hook' }; },
      testTelegram: async () => ({ success: true }),
    });
    const store = useSettingsFormsStore();
    store.pushForm.wecom_webhook = 'https://unsaved/y';
    const r = await store.testWecom();
    expect(seen).toBe('https://unsaved/y');
    expect(r).toEqual({ ok: false, error: 'bad hook' });
    expect(await store.testTelegram()).toEqual({ ok: true });
  });

  it('testLocalNotification rejection → {ok:false,error}', async () => {
    mockElectronAPI({
      testLocalNotification: async () => { throw new Error('no window'); },
    });
    const store = useSettingsFormsStore();
    const r = await store.testLocalNotification();
    expect(r.ok).toBe(false);
    expect(r.error).toContain('no window');
  });

  /* ---------------- hearing:pushNow 透传（K 裁决） ---------------- */

  it('pushNow：envelope 原样透传；rejection 归并 {ok:false,pushed:0,error}', async () => {
    mockElectronAPI({
      hearingPushNow: async () => ({ ok: false, pushed: 3, error: '部分失败', total: 5, failed: 2 }),
    });
    const store = useSettingsFormsStore();
    expect(await store.pushNow()).toEqual({ ok: false, pushed: 3, error: '部分失败', total: 5, failed: 2 });
    mockElectronAPI({ hearingPushNow: async () => { throw new Error('main dead'); } });
    const r = await store.pushNow();
    expect(r.ok).toBe(false);
    expect(r.pushed).toBe(0);
    expect(r.error).toContain('main dead');
  });

  /* ---------------- selectCourtDownloadDir 回填 ---------------- */

  it('目录选择成功即回填 courtForm；取消（空串）无操作', async () => {
    let dir: string | null = 'D:\\picked';
    mockElectronAPI({ openCourtDownloadDir: async () => dir });
    const store = useSettingsFormsStore();
    const r = await store.selectCourtDownloadDir();
    expect(r.ok).toBe(true);
    expect(store.courtForm.court_download_dir).toBe('D:\\picked');
    dir = '';
    const r2 = await store.selectCourtDownloadDir();
    expect(r2.ok).toBe(true);
    expect(store.courtForm.court_download_dir).toBe('D:\\picked');
  });

  /* ---------------- 内部版本（app:info，2026-11-19 任务书 §1） ---------------- */

  it('loadAppInfo 成功：envelope 写入 appInfo（{ok:true,info}），不抛', async () => {
    const info = {
      version: '1.0.0', electron: '42.4.1', chrome: '142', node: '22',
      platform: 'win32', arch: 'x64', isPackaged: true,
    };
    mockElectronAPI({ appInfo: async () => ({ ok: true, info }) });
    const store = useSettingsFormsStore();
    expect(store.appInfo).toBeNull(); // 未读 = null
    const r = await store.loadAppInfo();
    expect(r).toEqual({ ok: true });
    expect(store.appInfo).toEqual({ ok: true, info });
  });

  it('loadAppInfo 失败信封：{ok:false,error} 写入 appInfo 且返回同形，不抛', async () => {
    mockElectronAPI({ appInfo: async () => ({ ok: false, error: 'ipc dead' }) });
    const store = useSettingsFormsStore();
    const r = await store.loadAppInfo();
    expect(r).toEqual({ ok: false, error: 'ipc dead' });
    expect(store.appInfo).toEqual({ ok: false, error: 'ipc dead' });
  });

  it('loadAppInfo rejection：归并 {ok:false,error}（不抛出），envelope 落库', async () => {
    mockElectronAPI({ appInfo: async () => { throw new Error('main dead'); } });
    const store = useSettingsFormsStore();
    const r = await store.loadAppInfo();
    expect(r.ok).toBe(false);
    expect(r.error).toContain('main dead');
    expect(store.appInfo && store.appInfo.ok).toBe(false);
  });

  it('loadAppInfo 幂等：并发双调只发一次 IPC、复用同一发', async () => {
    let calls = 0;
    mockElectronAPI({
      appInfo: async () => {
        calls += 1;
        return { ok: true, info: { version: '9', electron: '1', chrome: '', node: '', platform: 'p', arch: 'a', isPackaged: false } };
      },
    });
    const store = useSettingsFormsStore();
    await Promise.all([store.loadAppInfo(), store.loadAppInfo()]);
    expect(calls).toBe(1);
    await store.loadAppInfo(); // 已读 = no-op
    expect(calls).toBe(1);
    expect(store.appInfo && store.appInfo.ok).toBe(true);
  });

  it('loadAppInfo 桥缺失（appInfo 未挂）：结构化失败信封，不抛 TypeError', async () => {
    mockElectronAPI({}); // 无 appInfo 成员（旧 preload / 未接线态）
    const store = useSettingsFormsStore();
    const r = await store.loadAppInfo();
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
    expect(store.appInfo && store.appInfo.ok).toBe(false);
  });

  /* ---------------- 手动补签（2026-12-01 court:receiptSend 转发） ---------------- */

  it('receiptSend：成功信封透传 {ok,status,verify,message,sdbh}', async () => {
    let seen = '';
    mockElectronAPI({
      courtReceiptSend: async (input: { url: string }) => {
        seen = input.url;
        return { ok: true, status: 'sent', verify: 'ok', message: '签收成功', sdbh: 'abc123' };
      },
    });
    const store = useSettingsFormsStore();
    const r = await store.receiptSend('https://zxfw.court.gov.cn/xx');
    expect(seen).toBe('https://zxfw.court.gov.cn/xx');
    expect(r).toEqual({ ok: true, status: 'sent', verify: 'ok', message: '签收成功', sdbh: 'abc123' });
  });

  it('receiptSend：失败信封原样透传 {ok:false,status,message}；rejection 归并 {ok:false,error}', async () => {
    mockElectronAPI({
      courtReceiptSend: async () => ({ ok: false, status: 'error', message: 'dxqm 链接不支持' }),
    });
    const store = useSettingsFormsStore();
    const r = await store.receiptSend('https://zxfw.court.gov.cn/dxqm');
    expect(r.ok).toBe(false);
    expect(r.status).toBe('error');
    expect(r.message).toContain('dxqm');
    // rejection 归并
    mockElectronAPI({
      courtReceiptSend: async () => { throw new Error('ipc dead'); },
    });
    const r2 = await store.receiptSend('https://zxfw.court.gov.cn/x');
    expect(r2.ok).toBe(false);
    expect(r2.error).toContain('ipc dead');
  });
});
