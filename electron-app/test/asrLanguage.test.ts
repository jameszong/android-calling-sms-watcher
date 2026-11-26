/**
 * ASR 语种单一出处（P0-1）表驱动测试：零 IO、零网络、零 electron。
 *
 * 钉死的产品裁决（2026-11-26）：
 *  - 应用层只有 auto / zh / en 三值，默认 auto；不提供粤语入口；
 *  - 豆包 auto = **省略 audio.language**（不是发字符串 auto）；zh→zh-CN；en→en-US；
 *  - 说话人分离/ssd_version 仅在豆包 + 单声道 + auto/zh + 用户开关时生效；en 与双声道不发；
 *  - MiMo 只接受 auto/zh/en；invalid 直接 supported=false（队列零请求）。
 */
import { describe, it, expect } from 'vitest';
import {
  ASR_DDC_DIALECT_HINT,
  ASR_GLOBAL_LANGUAGE_OPTIONS,
  ASR_LANGUAGE_INVALID_MESSAGE,
  ASR_LANGUAGE_INVALID_REASON,
  ASR_LANGUAGE_VALUES,
  ASR_PROVIDER_LABELS,
  DEFAULT_ASR_LANGUAGE,
  asrDdcHint,
  asrLanguageHint,
  asrLanguageLabel,
  asrProviderLabel,
  asrRunKey,
  asrSettingsMismatchNotice,
  isAsrLanguageSetting,
  parseAsrLanguageSetting,
  resolveAsrRequestPlan,
  type AsrLanguageResolution,
  type AsrLanguageSetting,
  type AsrProviderId,
} from '../src/callAudio/asrLanguage';

describe('常量与选项（唯一出处）', () => {
  it('默认 auto；应用层只有 auto/zh/en 三值', () => {
    expect(DEFAULT_ASR_LANGUAGE).toBe('auto');
    expect(ASR_LANGUAGE_VALUES).toEqual(['auto', 'zh', 'en']);
    expect(isAsrLanguageSetting('auto')).toBe(true);
    expect(isAsrLanguageSetting('zh')).toBe(true);
    expect(isAsrLanguageSetting('en')).toBe(true);
    for (const bad of ['zh-CN', 'en-US', 'yue-CN', 'AUTO', '', null, undefined, 1, {}]) {
      expect(isAsrLanguageSetting(bad)).toBe(false);
    }
  });

  it('全局设置只有三项，标签与任务书一致，且不含粤语', () => {
    expect(ASR_GLOBAL_LANGUAGE_OPTIONS.map((o) => o.value)).toEqual(['auto', 'zh', 'en']);
    expect(ASR_GLOBAL_LANGUAGE_OPTIONS.map((o) => o.label)).toEqual([
      '自动（不指定语种，中英+方言/官话）',
      '中文（普通话）',
      '英文',
    ]);
    expect(ASR_GLOBAL_LANGUAGE_OPTIONS.some((o) => /粤语/.test(o.label))).toBe(false);
  });

  it('门禁机器码与用户文案各只有一份', () => {
    expect(ASR_LANGUAGE_INVALID_REASON).toBe('invalidLanguageSetting');
    expect(ASR_LANGUAGE_INVALID_MESSAGE).toBe('语种设置无效，请重新选择');
  });
});

describe('parseAsrLanguageSetting：缺失/空 → default，非法 wire 串不当别名', () => {
  it.each([undefined, null, '', '   '])('缺失/空值 %j → auto/default（不携带 raw）', (raw) => {
    expect(parseAsrLanguageSetting(raw as string | null | undefined)).toEqual({
      value: 'auto',
      status: 'default',
    });
  });

  it.each(['auto', 'zh', 'en'] as const)('精确值 %s → valid', (raw) => {
    expect(parseAsrLanguageSetting(raw)).toEqual({ value: raw, status: 'valid' });
  });

  it('外围空白按 trim 解析（KV 容忍），有效值落 trim 后形态', () => {
    expect(parseAsrLanguageSetting('  zh  ')).toEqual({ value: 'zh', status: 'valid' });
  });

  it.each(['zh-CN', 'en-US', 'yue-CN', 'bogus', 'AUTO', '中文', 'fr'])(
    'wire/脏值 %s → auto/invalid，保留 trim 后 raw',
    (raw) => {
      expect(parseAsrLanguageSetting(raw)).toEqual({ value: 'auto', status: 'invalid', raw });
    },
  );

  it('空白脏值 raw 为 trim 值（不把外围空白带进 UI）', () => {
    expect(parseAsrLanguageSetting('  zh-CN  ')).toEqual({
      value: 'auto',
      status: 'invalid',
      raw: 'zh-CN',
    });
  });
});

describe('resolveAsrRequestPlan：豆包', () => {
  it('auto：省略 wire；单声道 speaker 开 → speaker=true + ssd=200 + show_utterances=true', () => {
    const p = resolveAsrRequestPlan('doubao', 'auto', { channel: 1, speakerInfo: true });
    expect(p.supported).toBe(true);
    expect(p.wireLanguage).toBeUndefined();
    expect(p.speakerInfoRequested).toBe(true);
    expect(p.speakerInfoEffective).toBe(true);
    expect(p.ssdVersion).toBe('200');
    expect(p.showUtterances).toBe(true);
    expect(p.ddc).toBe(false);
  });

  it('auto：speaker 关 → 不发 speaker、不发 ssd', () => {
    const p = resolveAsrRequestPlan('doubao', 'auto', { channel: 1, speakerInfo: false });
    expect(p.speakerInfoEffective).toBe(false);
    expect(p.ssdVersion).toBeUndefined();
  });

  it('auto：双声道 → 不发 speaker/ssd（channel_split 由 builder 按 channel 编码）', () => {
    const p = resolveAsrRequestPlan('doubao', 'auto', { channel: 2, speakerInfo: true });
    expect(p.speakerInfoEffective).toBe(false);
    expect(p.ssdVersion).toBeUndefined();
  });

  it('zh：wire=zh-CN；单声道 speaker 开 → speaker+ssd', () => {
    const p = resolveAsrRequestPlan('doubao', 'zh', { channel: 1, speakerInfo: true });
    expect(p.wireLanguage).toBe('zh-CN');
    expect(p.speakerInfoEffective).toBe(true);
    expect(p.ssdVersion).toBe('200');
  });

  it.each([
    ['单声道', 1],
    ['双声道', 2],
  ] as const)('en：wire=en-US，%s 都不发 speaker/ssd（官方不支持）', (_n, channel) => {
    const p = resolveAsrRequestPlan('doubao', 'en', { channel, speakerInfo: true });
    expect(p.wireLanguage).toBe('en-US');
    expect(p.speakerInfoRequested).toBe(true); // 用户开关原样记录，但不得生效
    expect(p.speakerInfoEffective).toBe(false);
    expect(p.ssdVersion).toBeUndefined();
  });

  it('invalid：豆包按 auto 省略 language，但**不发 speaker/ssd**（§4 脏值矩阵）；invalid 只由 status 表达', () => {
    const setting: AsrLanguageResolution = { value: 'auto', status: 'invalid', raw: 'bogus' };
    const p = resolveAsrRequestPlan('doubao', setting, { channel: 1, speakerInfo: true });
    expect(p.supported).toBe(true);
    expect(p.value).toBe('auto');
    expect(p.status).toBe('invalid');
    expect(p.wireLanguage).toBeUndefined();
    expect(p.speakerInfoRequested).toBe(true); // 用户开关原样记录
    expect(p.speakerInfoEffective).toBe(false); // 但脏值不推测能力
    expect(p.ssdVersion).toBeUndefined();
  });

  it.each(['zh-CN', 'en-US', 'yue-CN', 'bogus'] as const)(
    'invalid 原串 %s：省略 language，但绝不发 speaker/ssd（与 auto 的区别钉死）',
    (raw) => {
      const p = resolveAsrRequestPlan(
        'doubao',
        { value: 'auto', status: 'invalid', raw },
        { channel: 1, speakerInfo: true },
      );
      expect(p.wireLanguage).toBeUndefined();
      expect(p.speakerInfoEffective).toBe(false);
      expect(p.ssdVersion).toBeUndefined();
    },
  );

  it('auto + ddc 开：保留用户开关；DDC 方言边界由 asrDdcHint 表达（计划不再带 warning 字段）', () => {
    const p = resolveAsrRequestPlan('doubao', 'auto', { channel: 1, ddc: true });
    expect(p.ddc).toBe(true);
    expect(asrDdcHint('doubao', 'auto')).toBe(ASR_DDC_DIALECT_HINT);
  });

  it.each(['zh', 'en'] as const)('%s + ddc 开：无方言提示（官方支持中英文 DDC）', (value) => {
    const p = resolveAsrRequestPlan('doubao', value, { channel: 1, ddc: true });
    expect(p.ddc).toBe(true);
    expect(asrDdcHint('doubao', value)).toBeNull();
  });

  it('ssd_version 只有 200 一档（300 不在本波能力面）', () => {
    const p = resolveAsrRequestPlan('doubao', 'auto', { channel: 1, speakerInfo: true });
    expect(p.ssdVersion).toBe('200');
  });
});

describe('resolveAsrRequestPlan：MiMo', () => {
  it.each([
    ['auto', 'auto'],
    ['zh', 'zh'],
    ['en', 'en'],
  ] as const)('%s → wire=%s；无 speaker/ssd/ddc', (value, wire) => {
    const p = resolveAsrRequestPlan('mimo', value, { channel: 1, speakerInfo: true, ddc: true });
    expect(p.supported).toBe(true);
    expect(p.value).toBe(value);
    expect(p.wireLanguage).toBe(wire);
    expect(p.speakerInfoEffective).toBe(false);
    expect(p.ssdVersion).toBeUndefined();
    expect(p.ddc).toBe(false);
    expect(p.showUtterances).toBe(true);
  });

  it('invalid：supported=false（队列据此零请求），不带 wire；invalid 只由 status 表达', () => {
    const p = resolveAsrRequestPlan('mimo', { value: 'auto', status: 'invalid', raw: 'bogus' });
    expect(p.supported).toBe(false);
    expect(p.wireLanguage).toBeUndefined();
    expect(p.status).toBe('invalid');
    expect(asrDdcHint('mimo', 'auto')).toBeNull(); // MiMo 无 DDC 能力
  });
});

describe('asrRunKey：缓存身份（下一卡使用，本卡先锁形状）', () => {
  it('provider/有效语种/model/format 任一变化 → key 变化', () => {
    const base = asrRunKey('doubao', 'auto', 'volc.seedasr.auc', 'mp3');
    expect(asrRunKey('doubao', 'auto', 'volc.seedasr.auc', 'mp3')).toBe(base);
    expect(asrRunKey('doubao', 'zh', 'volc.seedasr.auc', 'mp3')).not.toBe(base);
    expect(asrRunKey('doubao', 'auto', 'other', 'mp3')).not.toBe(base);
    expect(asrRunKey('doubao', 'auto', 'volc.seedasr.auc', 'wav')).not.toBe(base);
    expect(asrRunKey('mimo', 'auto', 'volc.seedasr.auc', 'mp3')).not.toBe(base);
  });

  it('invalid 解析为 auto 后与 auto 同 key（不得用无效 raw 造第二套缓存）', () => {
    expect(asrRunKey('doubao', { value: 'auto', status: 'invalid', raw: 'bogus' }, 'm', 'mp3')).toBe(
      asrRunKey('doubao', 'auto', 'm', 'mp3'),
    );
  });

  it('空 model/format 稳定（不产生 undefined 字面量），且带缓存 schema 版本', () => {
    const k = asrRunKey('mimo', 'zh', null, undefined);
    expect(k).not.toContain('undefined');
    expect(k).toMatch(/^asr:v\d+\|mimo\|zh\|/);
  });
});

describe('asrLanguageHint：用户文案单一出处', () => {
  it('豆包 auto 说明默认多方言模型、不保证特定方言、不返回检测结果', () => {
    const hint = asrLanguageHint('doubao', 'auto');
    expect(hint).toMatch(/多方言/);
    expect(hint).toMatch(/不保证/);
    expect(hint).toMatch(/不返回检测结果/);
  });

  it('MiMo auto 明确不保证方言，并建议方言通话改用豆包', () => {
    const hint = asrLanguageHint('mimo', 'auto');
    expect(hint).toMatch(/不保证方言/);
    expect(hint).toMatch(/豆包/);
  });

  it('zh/en 提示各自的 wire 值', () => {
    expect(asrLanguageHint('doubao', 'zh')).toContain('zh-CN');
    expect(asrLanguageHint('doubao', 'en')).toContain('en-US');
    expect(asrLanguageHint('mimo', 'zh')).toContain('zh');
    expect(asrLanguageHint('mimo', 'en')).toContain('en');
  });

  it('invalid：显示无效值与「重新选择」，不把无效值伪装成合法中文', () => {
    const hint = asrLanguageHint('doubao', { value: 'auto', status: 'invalid', raw: 'zh-CN' });
    expect(hint).toContain('zh-CN');
    expect(hint).toContain('重新选择');
    expect(hint).not.toBe(ASR_GLOBAL_LANGUAGE_OPTIONS.find((o) => o.value === 'auto')!.label);
  });
});

/* P2（2026-11-26）：DDC 方言提示单一出处 —— 设置页消费；工作区无 DDC 控件，不在组件另写文案 */
describe('asrDdcHint：豆包 auto（含 invalid 有效 auto）有提示，zh/en 与 MiMo 不含', () => {
  it('提示文案常量说清官方能力边界（仅中英文有官方支持）', () => {
    expect(ASR_DDC_DIALECT_HINT).toBe('方言/自动场景官方未保证语义顺滑（仅中英文有官方支持）');
  });

  it.each([
    ['豆包 + auto', 'doubao', 'auto', ASR_DDC_DIALECT_HINT],
    ['豆包 + invalid（有效值 auto）', 'doubao', { value: 'auto', status: 'invalid', raw: 'yue-CN' }, ASR_DDC_DIALECT_HINT],
    ['豆包 + 缺失（default → auto）', 'doubao', { value: 'auto', status: 'default' }, ASR_DDC_DIALECT_HINT],
    ['豆包 + zh', 'doubao', 'zh', null],
    ['豆包 + en', 'doubao', 'en', null],
    ['MiMo + auto（无 DDC 能力）', 'mimo', 'auto', null],
    ['MiMo + zh', 'mimo', 'zh', null],
    ['MiMo + en', 'mimo', 'en', null],
  ] as Array<[string, 'doubao' | 'mimo', 'auto' | 'zh' | 'en' | AsrLanguageResolution, string | null]>)(
    '%s → %j',
    (_name, provider, setting, want) => {
      expect(asrDdcHint(provider, setting)).toBe(want);
    },
  );
});

/* P2（2026-11-26）：标签与工作区差异提示下沉为纯函数 —— 组件只转发，不再本地拼句子 */
describe('供应商标签（唯一出处）', () => {
  it('doubao=豆包，mimo=MiMo，且只登记这两个供应商', () => {
    expect(ASR_PROVIDER_LABELS).toEqual({ doubao: '豆包', mimo: 'MiMo' });
    expect(Object.keys(ASR_PROVIDER_LABELS)).toHaveLength(2);
    expect(asrProviderLabel('doubao')).toBe('豆包');
    expect(asrProviderLabel('mimo')).toBe('MiMo');
  });
});

describe('asrLanguageLabel：仅精确 auto|zh|en → 选项 label，其余一律「未记录」', () => {
  it.each([
    ['auto', '自动（不指定语种，中英+方言/官话）'],
    ['zh', '中文（普通话）'],
    ['en', '英文'],
    [null, '未记录'],
    [undefined, '未记录'],
    ['', '未记录'],
    ['zh-CN', '未记录'],
    ['en-US', '未记录'],
    ['yue-CN', '未记录'],
    ['bogus', '未记录'],
    ['AUTO', '未记录'],
    [' auto ', '未记录'],
  ] as Array<[string | null | undefined, string]>)('%j → %s', (raw, want) => {
    expect(asrLanguageLabel(raw)).toBe(want);
  });
});

describe('asrSettingsMismatchNotice：本条记录 vs 当前设置（工作区文案单一出处）', () => {
  const AUTO_LABEL = '自动（不指定语种，中英+方言/官话）';
  const ZH_LABEL = '中文（普通话）';
  const EN_LABEL = '英文';
  const TAIL = '重新转写将按当前设置提交。';
  const langSentence = (from: string, to: string) =>
    `本条提交时使用语种「${from}」；当前设置为「${to}」。`;
  const providerSentence = (from: string, to: string) =>
    `本条提交时使用供应商「${from}」；当前设置为「${to}」。`;

  it.each([
    [
      '相同（zh + doubao）',
      { rowLanguage: 'zh', rowProvider: 'doubao' },
      { currentLanguage: 'zh', currentProvider: 'doubao' },
      null,
    ],
    [
      'current 与 row 一致（auto + doubao）',
      { rowLanguage: 'auto', rowProvider: 'doubao' },
      { currentLanguage: 'auto', currentProvider: 'doubao' },
      null,
    ],
    [
      '仅语种不同',
      { rowLanguage: 'zh', rowProvider: 'doubao' },
      { currentLanguage: 'auto', currentProvider: 'doubao' },
      `${langSentence(ZH_LABEL, AUTO_LABEL)} ${TAIL}`,
    ],
    [
      '仅供应商不同',
      { rowLanguage: 'zh', rowProvider: 'doubao' },
      { currentLanguage: 'zh', currentProvider: 'mimo' },
      `${providerSentence('豆包', 'MiMo')} ${TAIL}`,
    ],
    [
      '两者都不同',
      { rowLanguage: 'en', rowProvider: 'mimo' },
      { currentLanguage: 'auto', currentProvider: 'doubao' },
      `${langSentence(EN_LABEL, AUTO_LABEL)} ${providerSentence('MiMo', '豆包')} ${TAIL}`,
    ],
    [
      'rowLanguage=null（未记录）且供应商相同',
      { rowLanguage: null, rowProvider: 'doubao' },
      { currentLanguage: 'auto', currentProvider: 'doubao' },
      null,
    ],
    [
      'rowLanguage=null 但供应商不同 ⇒ 只报供应商',
      { rowLanguage: null, rowProvider: 'doubao' },
      { currentLanguage: 'auto', currentProvider: 'mimo' },
      `${providerSentence('豆包', 'MiMo')} ${TAIL}`,
    ],
    [
      'rowLanguage=zh-CN（历史 wire 串不当设置值）且供应商相同',
      { rowLanguage: 'zh-CN', rowProvider: 'doubao' },
      { currentLanguage: 'en', currentProvider: 'doubao' },
      null,
    ],
    [
      'rowLanguage=zh-CN 但供应商不同 ⇒ 只报供应商',
      { rowLanguage: 'zh-CN', rowProvider: 'doubao' },
      { currentLanguage: 'auto', currentProvider: 'mimo' },
      `${providerSentence('豆包', 'MiMo')} ${TAIL}`,
    ],
    [
      'rowProvider=null（未记录）且语种相同',
      { rowLanguage: 'zh', rowProvider: null },
      { currentLanguage: 'zh', currentProvider: 'mimo' },
      null,
    ],
    [
      'rowProvider=null 但语种不同 ⇒ 只报语种',
      { rowLanguage: 'zh', rowProvider: null },
      { currentLanguage: 'auto', currentProvider: 'doubao' },
      `${langSentence(ZH_LABEL, AUTO_LABEL)} ${TAIL}`,
    ],
    [
      '未知 provider 不参与比较',
      { rowLanguage: 'zh', rowProvider: 'other' },
      { currentLanguage: 'zh', currentProvider: 'doubao' },
      null,
    ],
    [
      '未知 provider + 语种不同 ⇒ 只报语种',
      { rowLanguage: 'en', rowProvider: 'other' },
      { currentLanguage: 'zh', currentProvider: 'doubao' },
      `${langSentence(EN_LABEL, ZH_LABEL)} ${TAIL}`,
    ],
    [
      '行上语种/供应商都缺省（可选字段）',
      {},
      { currentLanguage: 'auto', currentProvider: 'doubao' },
      null,
    ],
  ] as Array<[
    string,
    { rowLanguage?: string | null; rowProvider?: string | null },
    { currentLanguage: AsrLanguageSetting; currentProvider: AsrProviderId },
    string | null,
  ]>)('%s → %j', (_name, row, current, want) => {
    expect(asrSettingsMismatchNotice({ ...row, ...current })).toBe(want);
  });

  it('用「本条提交时使用…」而非「按…转写」（skipped 行也不失真）', () => {
    const s = asrSettingsMismatchNotice({
      rowLanguage: 'zh',
      rowProvider: 'doubao',
      currentLanguage: 'en',
      currentProvider: 'doubao',
    });
    expect(s).toContain('本条提交时使用语种');
    expect(s).not.toContain('按「');
  });
});