/**
 * T10 settings 单一出口 —— settingsService.ts 表驱动单测。
 * 覆盖：① resolveCourtDownloadDir（口径逐字等价）；② maskSettings/maskSecretValue
 * （masked 格式与 callAudio 链路 maskKey 等价、白名单透传、空值/非字符串/未知键）；
 * ③ loadVisionApiConfig（#94/#95 重复段，返回形状逐字不变）；
 * ④ 白名单常量 ↔ SettingsPage 设置表单键的对应守卫（漂移即红；⑤b 起 v-model
 * 源从 App.vue 换到 components/SettingsPage.vue，App.vue 侧反向守卫「不得复活」）。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  initSettingsService,
  resolveCourtDownloadDir,
  resolveCourtDirValue,
  defaultCourtDownloadDir,
  maskSecretValue,
  maskSettings,
  readSettingsMasked,
  loadVisionApiConfig,
  SETTINGS_PLAIN_WHITELIST,
  SETTING_SAVABLE_KEYS,
  saveSettingsKv,
  isCourtReceiptEnabled,
  COURT_RECEIPT_ENABLED_KEY,
} from '../src/settingsService';
// 既有掩码实现（被逐字照搬的出处），用于等价性对照
import { maskKey } from '../src/callAudio/mimoAsr';

const USER_DATA = 'C:\\userData';

function wire(opts: {
  values?: Record<string, string | undefined>;
  table?: Record<string, unknown>;
  userDataDir?: () => string;
}) {
  initSettingsService({
    getSetting: (key, def = '') => {
      const v = opts.values?.[key];
      return v === undefined ? def : v;
    },
    getAllSettings: () => opts.table ?? {},
    userDataDir: opts.userDataDir ?? (() => USER_DATA),
  });
}

beforeEach(() => wire({}));

/* ---------------- ① resolveCourtDownloadDir ---------------- */

describe('resolveCourtDownloadDir', () => {
  it('设置值为空 → 默认 <userData>/court_downloads（与旧五处内联逐字同口径）', () => {
    wire({ values: { court_download_dir: '' } });
    expect(resolveCourtDownloadDir()).toBe(path.join(USER_DATA, 'court_downloads'));
    expect(defaultCourtDownloadDir()).toBe(path.join(USER_DATA, 'court_downloads'));
  });

  it('键不存在（getSetting 回退默认参空串）→ 同默认目录', () => {
    wire({ values: {} });
    expect(resolveCourtDownloadDir()).toBe(path.join(USER_DATA, 'court_downloads'));
  });

  it('设置值非空 → 原样返回（不 trim、不改分隔符、不剥尾部反斜杠）', () => {
    const odd = '  D:\\下载\\法院文书\\  ';
    wire({ values: { court_download_dir: odd } });
    expect(resolveCourtDownloadDir()).toBe(odd);
  });

  it('仅空格设置值 → 真值透传（旧实现 falsy 判断仅拦空串，不得顺手加 trim）', () => {
    wire({ values: { court_download_dir: ' ' } });
    expect(resolveCourtDownloadDir()).toBe(' ');
  });
});

/* ---------------- ①b resolveCourtDirValue（T17③a §4.4 下载目录口径唯一纯函数） ---------------- */

describe('resolveCourtDirValue（表驱动：设置值 → 生效目录）', () => {
  const DEFAULT_DIR = path.join(USER_DATA, 'court_downloads');
  const TABLE: Array<[string | null | undefined, string]> = [
    ['D:\\法院文书', '非空值原样透传'],
    ['  D:\\奇 怪\\路径\\ ', '不 trim 不改分隔符'],
    ['', '空串回退默认'],
    [' ', '仅空格为真值，透传'],
    [null, 'null 回退默认'],
    [undefined, 'undefined 回退默认'],
  ];
  // 两个读点（resolveCourtDownloadDir 的 getSetting 段 / caseService.getDownloadDir 的
  // db 读段）共用本纯函数——表驱动锁定语义，防任一侧顺手加分支造成口径分歧。
  it.each(TABLE)('%s → %s', (value) => {
    const out = resolveCourtDirValue(value);
    if (value) expect(out).toBe(value);
    else expect(out).toBe(DEFAULT_DIR);
  });

  it('与 resolveCourtDownloadDir 同口径（后者=读设置段薄包装本函数）', () => {
    wire({ values: { court_download_dir: 'D:\\x' } });
    expect(resolveCourtDirValue('D:\\x')).toBe(resolveCourtDownloadDir());
    wire({ values: {} });
    expect(resolveCourtDirValue('')).toBe(resolveCourtDownloadDir());
  });
});

/* ---------------- ② 掩码 ---------------- */

describe('maskSecretValue（格式逐字 = callAudio/mimoAsr.ts maskKey）', () => {
  const samples: Array<[string | null | undefined, string]> = [
    ['', '空串'],
    ['   ', '仅空白'],
    [null, 'null'],
    [undefined, 'undefined'],
    ['ab', '2位短键'],
    ['abcd', '恰好4位'],
    ['abcde', '5位'],
    ['sk-1234567890abcdef', '长APIKey'],
    ['https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=deadbeef', 'webhook URL'],
  ];

  it.each(samples)('与 maskKey 逐字节等价: %s', (v) => {
    expect(maskSecretValue(v)).toBe(maskKey(v));
  });

  it('≤4 位分支钉死：3 位/4 位短 key 一律常量掩码，不得整值泄露（T10⑤ 行为锁定）', () => {
    expect(maskSecretValue('abc')).toBe('••••');
    expect(maskSecretValue('abcd')).toBe('••••');
  });
});

describe('maskSettings（默认 masked + 白名单透传）', () => {
  const TABLE: Record<string, unknown> = {
    // 白名单键（表单回显）
    court_download_dir: 'D:\\法院文书',
    notification_type: 'WeCom',
    wecom_webhook: 'https://qyapi.weixin.qq.com/x?key=abc12345',
    ai_api_key: 'sk-abcdefghijklmnop',
    // 敏感但不在白名单 → 必 masked
    'ios_password_4a8c0f': 'gAAAAABj…密文',
    'callAudio.asrApiKey': 'sk-abcdef1234',
    'callAudio.dir': 'C:\\userData\\通话录音',
    doc_backfill_last_run: '2026-09-10T00:00:00Z',
    // 未知键 → 默认 masked（宁遮勿漏）
    future_unknown_key: 'value-that-should-hide',
    // 空值/非字符串
    empty_secret: '',
    null_secret: null,
    number_secret: 1234567890,
  };

  it('白名单键原值透传，其余键一律掩码', () => {
    const out = maskSettings(TABLE);
    expect(out.court_download_dir).toBe('D:\\法院文书');
    expect(out.notification_type).toBe('WeCom');
    expect(out.wecom_webhook).toBe(TABLE.wecom_webhook);
    expect(out.ai_api_key).toBe(TABLE.ai_api_key);
    expect(out['ios_password_4a8c0f']).toBe(maskSecretValue(TABLE['ios_password_4a8c0f'] as string));
    expect(out['callAudio.asrApiKey']).toBe('••••1234');
    expect(out['callAudio.dir']).toBe('••••通话录音');
    expect(out.future_unknown_key).toBe('••••hide');
  });

  it('callAudio asr key 的掩码与旧 toSettingsView 内联式（>4 位区间）逐字节一致', () => {
    // 旧 toSettingsView 内联式（T10⑤ 前已删）的口径：key.trim() ? `••••${key.trim().slice(-4)}` : ''
    const k = TABLE['callAudio.asrApiKey'] as string;
    const oldFormat = k.trim() ? `••••${k.trim().slice(-4)}` : '';
    expect(maskSettings(TABLE)['callAudio.asrApiKey']).toBe(oldFormat);
  });

  it('空串/null → ""；非字符串脏值 → 常量掩码 "••••"（不强转、不泄形状）', () => {
    const out = maskSettings(TABLE);
    expect(out.empty_secret).toBe('');
    expect(out.null_secret).toBe('');
    expect(out.number_secret).toBe('••••');
  });

  it('白名单键的 null 归一为空串（前端 `||` 兜底链不破）', () => {
    const out = maskSettings({ tg_chat_id: null });
    expect(out.tg_chat_id).toBe('');
  });

  it('不修改入参对象', () => {
    const src = { ai_api_key: 'sk-abcdefgh', wecom_webhook: 'w' };
    const frozen = JSON.stringify(src);
    maskSettings(src);
    expect(JSON.stringify(src)).toBe(frozen);
  });

  it('键集合保持完整（掩码只换值不删键）', () => {
    expect(Object.keys(maskSettings(TABLE)).sort()).toEqual(Object.keys(TABLE).sort());
  });

  it('readSettingsMasked 走注入的 getAllSettings', () => {
    wire({ table: TABLE });
    expect(readSettingsMasked()['ios_password_4a8c0f']).toBe(
      maskSecretValue(TABLE['ios_password_4a8c0f'] as string),
    );
    expect(readSettingsMasked().court_download_dir).toBe('D:\\法院文书');
  });
});

/* ---------------- ③b 法院签收回执开关读取口径（2026-12-01） ---------------- */

describe('isCourtReceiptEnabled（默认开；仅显式 false 关）', () => {
  const TABLE: Array<[string | undefined, boolean, string]> = [
    [undefined, true, '键不存在 → 默认开'],
    ['', true, '空串 → 开'],
    ['true', true, '显式 true'],
    ['TRUE', true, '未知形态（大小写）→ 开'],
    ['garbage', true, '未知值 → 开'],
    ['false', false, '仅显式 false 关闭'],
  ];

  it.each(TABLE)('%s → %s（%s）', (value, expected) => {
    wire({ values: { [COURT_RECEIPT_ENABLED_KEY]: value } });
    expect(isCourtReceiptEnabled()).toBe(expected);
  });

  it('未接线（纯 Node 环境未 init）→ false，绝不因配置面异常写法院端点', () => {
    // 直接构造一个未初始化的模块实例不可行（模块级单例已 wire），
    // 因此以「getSetting 抛错」模拟接线失效。
    initSettingsService({
      getSetting: () => {
        throw new Error('not initialized');
      },
      getAllSettings: () => ({}),
      userDataDir: () => USER_DATA,
    });
    expect(isCourtReceiptEnabled()).toBe(false);
  });
});

/* ---------------- ③ apiConfig 组装 ---------------- */

describe('loadVisionApiConfig（#94/#95 重复段收敛）', () => {
  const VOLCANO_URL = 'https://ark.cn-beijing.volces.com/api/v3/chat/completions';
  const VOLCANO_MODEL = 'doubao-vision-pro-32k';

  it('三键全缺省 → 火山默认 + 空 key，形状逐字 {apiUrl, apiKey, model}', () => {
    wire({ values: {} });
    const cfg = loadVisionApiConfig();
    expect(JSON.stringify(cfg)).toBe(
      JSON.stringify({ apiUrl: VOLCANO_URL, apiKey: '', model: VOLCANO_MODEL }),
    );
    expect(Object.keys(cfg)).toEqual(['apiUrl', 'apiKey', 'model']);
  });

  it('旧 DeepSeek 默认值 → 自动迁移为火山（与两个旧 handler 内联逻辑逐字一致）', () => {
    wire({
      values: {
        ai_api_url: 'https://api.deepseek.com/v1/chat/completions',
        ai_model: 'deepseek-chat',
        ai_api_key: 'sk-user-kept',
      },
    });
    expect(loadVisionApiConfig()).toEqual({ apiUrl: VOLCANO_URL, apiKey: 'sk-user-kept', model: VOLCANO_MODEL });
  });

  it('用户自配的非默认值原样透传（不得被迁移逻辑改写）', () => {
    wire({
      values: { ai_api_url: 'https://my.v1/chat', ai_model: 'my-vision', ai_api_key: 'k' },
    });
    expect(loadVisionApiConfig()).toEqual({ apiUrl: 'https://my.v1/chat', apiKey: 'k', model: 'my-vision' });
  });

  it('只迁移命中的那一项（url 已自配、model 还是旧默认）', () => {
    wire({ values: { ai_api_url: 'https://custom/api', ai_model: 'deepseek-chat' } });
    const cfg = loadVisionApiConfig();
    expect(cfg.apiUrl).toBe('https://custom/api');
    expect(cfg.model).toBe(VOLCANO_MODEL);
  });
});

/* ---------------- ④ 白名单 ↔ 设置表单 对应守卫 ---------------- */

/**
 * T11d 起设置区拆为三个域表单（stores/settingsForms.ts 持状态）；⑤b 起模板 v-model
 * 在 **components/SettingsPage.vue**（屏 9 五仓；App.vue 设置模板已 parity 删除，
 * 守卫随之换源——④b 规则库测试换源 SettingsPage 同款先例）：
 * pushForm（推送/通知 6 键，含 ⑤a J 键 hearing_reminder_enabled）/
 * courtForm（法院送达 2 键）/ aiConfigForm（4 键，G 裁决 smartsheet 属 AI 域）。
 * ⑤a 收口 F-1 的「键先行唯一豁免」自本卡起**并入 pushForm 推导并删除显式项**
 * （⑤a 执行注记 D-1 点名 ⑤b 的动作）。白名单漂移即红。
 */
describe('SETTINGS_PLAIN_WHITELIST 与 SettingsPage 设置区三表单键一一对应', () => {
  const settingsVue = fs.readFileSync(
    new URL('../src/components/SettingsPage.vue', import.meta.url),
    'utf8',
  );
  // T11d：各域写回映射（api_url → ai_api_url 等）在 store 载荷纯函数内
  const formsFile = fs.readFileSync(
    new URL('../src/stores/settingsForms.ts', import.meta.url),
    'utf8',
  );
  const appVue = fs.readFileSync(new URL('../src/App.vue', import.meta.url), 'utf8');

  const pushKeys = [...settingsVue.matchAll(/v-model="pushForm\.([a-zA-Z0-9_]+)"/g)].map((m) => m[1]);
  const courtKeys = [...settingsVue.matchAll(/v-model="courtForm\.([a-zA-Z0-9_]+)"/g)].map((m) => m[1]);
  const aiFormKeys = [...settingsVue.matchAll(/v-model="aiConfigForm\.([a-zA-Z0-9_]+)"/g)].map((m) => m[1]);

  it('三个表单键集合钉死：push 6 键 / court 3 键 / ai 4 键（增删键必须同步本守卫与白名单）', () => {
    expect([...new Set(pushKeys)].sort()).toEqual([
      'hearing_reminder_enabled',
      'local_notification_enabled',
      'notification_type',
      'tg_bot_token',
      'tg_chat_id',
      'wecom_webhook',
    ]);
    expect([...new Set(courtKeys)].sort()).toEqual(['court_download_dir', 'court_enabled', 'court_receipt_enabled']);
    expect([...new Set(aiFormKeys)].sort()).toEqual([
      'api_key',
      'api_url',
      'model',
      'wecom_smartsheet_webhook',
    ]);
    // 旧单表单名不得复活（拆分后设置区不允许再有 settingsForm.* 的 v-model）
    expect([...settingsVue.matchAll(/v-model="settingsForm\./g)].length).toBe(0);
    // ⑤b parity：App.vue 设置模板已删净，三表单名 v-model 不得在根壳复活
    expect(appVue).not.toMatch(/v-model="(pushForm|courtForm|aiConfigForm)\./);
  });

  it('pushForm / courtForm 每个输入字段都在白名单（否则迁移后表单回显残缺）', () => {
    expect(pushKeys.length).toBeGreaterThan(0);
    expect(courtKeys.length).toBeGreaterThan(0);
    for (const k of new Set([...pushKeys, ...courtKeys])) {
      expect(SETTINGS_PLAIN_WHITELIST).toContain(k);
    }
  });

  it('AI 配置四键在 store 侧载荷纯函数映射后落在白名单（smartsheet 同名直传）', () => {
    // aiConfigFormToKv：api_url/api_key/model → ai_api_url/ai_api_key/ai_model；
    // wecom_smartsheet_webhook 表单名=settings 键名（G 裁决搬域**不改键名**=不变量 4）
    expect(formsFile).toMatch(/ai_api_url:\s*form\.api_url/);
    expect(formsFile).toMatch(/ai_api_key:\s*form\.api_key/);
    expect(formsFile).toMatch(/ai_model:\s*form\.model/);
    expect(formsFile).toMatch(/wecom_smartsheet_webhook:\s*form\.wecom_smartsheet_webhook/);
    for (const k of ['ai_api_url', 'ai_api_key', 'ai_model', 'wecom_smartsheet_webhook']) {
      expect(SETTINGS_PLAIN_WHITELIST).toContain(k);
    }
  });

  // EC20-U2（2026-11-25）：宿主端点选择两键。本卡只做 IPC/settings 接线（无 UI 表单），
  // 故显式并入推导集合，并反向钉死它们不得出现在设置页三表单。
  // ec20_phone_number 已废弃：本机号码迁 SIM 档案（ec20:simPhoneSet），绝不入 settings 白名单。
  const EC20_PREF_KEYS = ['ec20_host_mic', 'ec20_host_speaker'] as const;
  // 2026-12-01 法院签收回执卡：Mary 已把 court_receipt_enabled 接入 courtForm
  // （SettingsPage.vue「文书下载与存储」仓 v-model）。推导集合改从 courtKeys 取，
  // 不再作为「待接线」键单列。
  it('白名单恰好 = 三表单键推导集合 + EC20-U2 宿主音频两键', () => {
    const derived = new Set([
      ...pushKeys,
      ...courtKeys,
      'ai_api_url',
      'ai_api_key',
      'ai_model',
      'wecom_smartsheet_webhook',
      ...EC20_PREF_KEYS,
    ]);
    expect(new Set(SETTINGS_PLAIN_WHITELIST)).toEqual(derived);
    expect(SETTINGS_PLAIN_WHITELIST.length).toBe(new Set(SETTINGS_PLAIN_WHITELIST).size);
    expect(SETTINGS_PLAIN_WHITELIST.length).toBe(15);
    expect(SETTINGS_PLAIN_WHITELIST).toContain('hearing_reminder_enabled');
    // 废弃键不得借白名单复活（本机号码唯一落点 = ec20_sim_profiles）
    expect(SETTINGS_PLAIN_WHITELIST).not.toContain('ec20_phone_number');
    expect(SETTING_SAVABLE_KEYS).not.toContain('ec20_phone_number');
  });

  it('⑤a F-1 SETTING_SAVABLE_KEYS ≡ SETTINGS_PLAIN_WHITELIST（15 键读写同集，单一出处）', () => {
    expect([...SETTING_SAVABLE_KEYS].sort()).toEqual([...SETTINGS_PLAIN_WHITELIST].sort());
    expect(SETTING_SAVABLE_KEYS.length).toBe(15);
    expect(new Set(SETTING_SAVABLE_KEYS).size).toBe(15);
  });

  it('签收开关可保存可回显，已接入 courtForm（Mary 2026-12-01 接线完成）', () => {
    expect(SETTINGS_PLAIN_WHITELIST).toContain('court_receipt_enabled');
    expect(SETTING_SAVABLE_KEYS).toContain('court_receipt_enabled');
    // 已接入 courtForm：v-model 键集必须含本键
    expect(courtKeys).toContain('court_receipt_enabled');
  });

  it('EC20-U2 宿主音频两键可保存可回显（本卡无 UI 表单：不得混入设置页三表单 v-model）', () => {
    const formKeys = new Set([...pushKeys, ...courtKeys, ...aiFormKeys]);
    for (const key of EC20_PREF_KEYS) {
      expect(SETTINGS_PLAIN_WHITELIST).toContain(key);
      expect(SETTING_SAVABLE_KEYS).toContain(key);
      // 两键由 EC20 dock 自己的窄配置面读写；设置页表单不含它们
      expect(formKeys.has(key)).toBe(false);
    }
  });

  it('不变量 10：当日幂等内部键 hearing_reminder_last_fired 双白名单皆不入（渲染层不可写不可见）', () => {
    expect(SETTING_SAVABLE_KEYS).not.toContain('hearing_reminder_last_fired');
    expect(SETTINGS_PLAIN_WHITELIST).not.toContain('hearing_reminder_last_fired');
    // 内部键即便被塞进 masked 快照也只会以掩码现身——但读侧根本不该出现在设置表单消费面
    expect(SETTING_SAVABLE_KEYS).not.toContain('ios_password_x');
    expect(SETTING_SAVABLE_KEYS).not.toContain('callAudio.asrApiKey');
  });

  it('敏感键不得静默进入白名单（变更需 James 终审）', () => {
    // 现状终审清单：这四键敏感但设置表单确需回显原值供编辑
    const sensitiveExpectedPlain = [
      'wecom_webhook',
      'tg_bot_token',
      'wecom_smartsheet_webhook',
      'ai_api_key',
    ];
    const actual = SETTINGS_PLAIN_WHITELIST.filter((k) =>
      /webhook|token|api_key|password/.test(k),
    );
    expect(actual.sort()).toEqual(sensitiveExpectedPlain.sort());
  });
});

/* ---------------- ⑤（⑤a） saveSettingsKv —— settings:save 实现体 ---------------- */

describe('saveSettingsKv（白名单整批拒绝 + 值必须 string + saved 键序）', () => {
  let writes: Array<{ key: string; value: string }>;

  function wireSave() {
    writes = [];
    initSettingsService({
      getSetting: (_k, def = '') => def,
      getAllSettings: () => ({}),
      userDataDir: () => USER_DATA,
      setSetting: (key, value) => {
        writes.push({ key, value });
      },
    });
  }

  beforeEach(wireSave);

  it('空 kv（{} / kv 缺省…仅 {} 合法）→ {ok:true,saved:[]}', () => {
    expect(saveSettingsKv({})).toEqual({ ok: true, saved: [] });
    expect(writes).toHaveLength(0);
  });

  it('白名单内多键 → 逐键写入，saved=入参键序', () => {
    const res = saveSettingsKv({ notification_type: 'WeCom', hearing_reminder_enabled: 'true' });
    expect(res).toEqual({ ok: true, saved: ['notification_type', 'hearing_reminder_enabled'] });
    expect(writes).toEqual([
      { key: 'notification_type', value: 'WeCom' },
      { key: 'hearing_reminder_enabled', value: 'true' },
    ]);
  });

  it('EC20-U2 宿主音频两键：空串也合法写入（「未选择」可持久，C-2 先例）', () => {
    const res = saveSettingsKv({
      ec20_host_mic: '',
      ec20_host_speaker: 'wasapi:{0.0.1.00000000}.{SPK-GUID}',
    });
    expect(res).toEqual({
      ok: true,
      saved: ['ec20_host_mic', 'ec20_host_speaker'],
    });
    expect(writes).toEqual([
      { key: 'ec20_host_mic', value: '' },
      { key: 'ec20_host_speaker', value: 'wasapi:{0.0.1.00000000}.{SPK-GUID}' },
    ]);
  });

  it('废弃键 ec20_phone_number 不得经 settings:save 落库（本机号码已迁 SIM 档案）', () => {
    const res = saveSettingsKv({ ec20_phone_number: '13911112222' });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('ec20_phone_number');
    expect(writes).toHaveLength(0); // 整批拒绝，不部分写
  });

  it('非白名单键 → 整批拒绝（零写入），error 指名违规键', () => {
    const res = saveSettingsKv({ court_enabled: 'true', 'ios_password_abc': 'leak' });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('ios_password_abc');
    expect(writes).toHaveLength(0); // **合法键也不写**（不部分写）
  });

  it('值非 string（数字/布尔/null/对象/数组）→ 整批拒绝并指名违规键', () => {
    const BAD: Array<[unknown, string]> = [
      [1, 'number'],
      [true, 'boolean'],
      [null, 'null'],
      [{}, 'object'],
      [[], 'array'],
    ];
    for (const [value] of BAD) {
      writes.length = 0;
      const res = saveSettingsKv({ tg_chat_id: 'ok-but-paired', court_enabled: value });
      expect(res.ok).toBe(false);
      if (res.ok) continue;
      expect(res.error).toContain('court_enabled');
      expect(writes).toHaveLength(0);
    }
    // 单列非 string 指名
    const res2 = saveSettingsKv({ ai_model: 42 as unknown as string });
    expect(res2.ok).toBe(false);
    if (res2.ok) return;
    expect(res2.error).toContain('ai_model');
  });

  it('非白名单键与值类型错误同时存在 → 报键违规优先（先面后值）', () => {
    const res = saveSettingsKv({ evil_key: 1 });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('evil_key');
    expect(res.error).toContain('白名单');
  });

  it('入参非对象（null/数组/字符串）→ {ok:false,error}', () => {
    expect(saveSettingsKv(null)).toEqual({ ok: false, error: 'kv 必须是对象' });
    expect(saveSettingsKv([])).toEqual({ ok: false, error: 'kv 必须是对象' });
    expect(saveSettingsKv('x')).toEqual({ ok: false, error: 'kv 必须是对象' });
  });

  it('内部键 hearing_reminder_last_fired 拒写（不变量 10 的写侧防线）', () => {
    const res = saveSettingsKv({ hearing_reminder_last_fired: '2026-09-19' });
    expect(res.ok).toBe(false);
    expect(writes).toHaveLength(0);
  });
});
