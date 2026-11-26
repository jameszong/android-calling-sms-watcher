/**
 * ASR 语种域**单一出处**（P0-1，2026-11-26 用户裁决：默认 auto、不加设置项、不做粤语自动判定）。
 *
 * 本模块零依赖纯函数，主进程与渲染层可共用：
 *  - 应用层只有 auto / zh / en 三值；`auto` 对豆包 = **省略 audio.language**（不是发字符串
 *    `auto`），对 MiMo = `asr_options.language: 'auto'`。两家语义不同，不得混同。
 *  - 显式枚举里唯一的汉语方言码是 `yue-CN`（粤语），但本波**不提供 yue 入口**：
 *    `auto` 已包含粤语；显式 yue 会关闭说话人分离（官方仅未指定或 zh-CN 生效），
 *    且没有 A/B 证据。见 docs/开发任务书-ASR默认auto与方言兼容-2026-11-26.md。
 *  - 未知/脏值：豆包保持「省略 language」，MiMo 阻止请求；由 status=invalid 区分，
 *    不得把 `zh-CN`/`en-US` 当设置别名静默归一（那会把「自动」改成「普通话」）。
 *  - 说话人分离/ssd_version 只在豆包单声道且语种为 auto|zh 时生效；en 与双声道不发。
 *  - 队列、builder、设置视图、文案全部只调本模块；禁止在 asrQueue/doubaoAsr/mimoAsr
 *    再写第二套三元表达式。
 */

export type AsrProviderId = 'doubao' | 'mimo';
export type AsrLanguageSetting = 'auto' | 'zh' | 'en';
export type AsrLanguageStatus = 'valid' | 'default' | 'invalid';

export interface AsrLanguageResolution {
  /** 解析后的有效设置值；invalid 时按 auto 处理（仅豆包；MiMo 会因 status 被阻止） */
  value: AsrLanguageSetting;
  status: AsrLanguageStatus;
  /** invalid 时的原始串（trim 后），供 UI 显示；合法值不携带 */
  raw?: string;
}

export const DEFAULT_ASR_LANGUAGE: AsrLanguageSetting = 'auto';
export const ASR_LANGUAGE_VALUES = ['auto', 'zh', 'en'] as const;
/** 门禁机器码（与 asr_error「门禁未通过：<code>」同源） */
export const ASR_LANGUAGE_INVALID_REASON = 'invalidLanguageSetting';
/** 门禁机器串：服务层写库与队列 skip 共用同一条，禁止各自拼字符串 */
export const ASR_LANGUAGE_GATE_ERROR = `门禁未通过：${ASR_LANGUAGE_INVALID_REASON}`;
/** 面向用户的无效值文案（设置页/提示共用） */
export const ASR_LANGUAGE_INVALID_MESSAGE = '语种设置无效，请重新选择';

/**
 * DDC（语义顺滑）在方言/自动场景的能力边界提示（**唯一文案出处**，P2）：
 * 官方只保证中英文 DDC 语义顺滑；auto 承诺的正是不指定语种（含方言/官话），
 * 所以此时开关可以开、但不得暗示效果有保证。**设置页只调 asrDdcHint**；
 * 复核工作区没有 DDC 控件（不提供开关、也不展示该提示），不要为它接一份。
 */
export const ASR_DDC_DIALECT_HINT = '方言/自动场景官方未保证语义顺滑（仅中英文有官方支持）';

export interface AsrLanguageOption {
  value: AsrLanguageSetting;
  label: string;
}

/**
 * 全局设置页选项（**唯一出处**）。本波只有三项，不新增任何设置项；
 * 文案刻意不写「自动检测」——官方没有检测回执，留空只是默认多方言模型。
 */
export const ASR_GLOBAL_LANGUAGE_OPTIONS: readonly AsrLanguageOption[] = [
  { value: 'auto', label: '自动（不指定语种，中英+方言/官话）' },
  { value: 'zh', label: '中文（普通话）' },
  { value: 'en', label: '英文' },
] as const;

export function isAsrLanguageSetting(v: unknown): v is AsrLanguageSetting {
  return v === 'auto' || v === 'zh' || v === 'en';
}

/** 供应商基础显示名唯一出处（差异提示句/工作区共用）。设置页卡片标题另有带 ASR 后缀的展示形态（如「豆包 ASR」），不在本映射范围。 */
export const ASR_PROVIDER_LABELS: Record<AsrProviderId, string> = {
  doubao: '豆包',
  mimo: 'MiMo',
};

export function asrProviderLabel(provider: AsrProviderId): string {
  return ASR_PROVIDER_LABELS[provider];
}

function isAsrProviderId(v: unknown): v is AsrProviderId {
  return v === 'doubao' || v === 'mimo';
}

/**
 * 行上记录的语种值 → 显示文案（唯一出处）：**仅精确** auto|zh|en 命中选项 label；
 * null/空/历史 wire 串（zh-CN、en-US 等）与任何未知值一律「未记录」——
 * 不 trim、不做别名归一，避免把未知渲染成已知。
 */
export function asrLanguageLabel(value: string | null | undefined): string {
  const opt = ASR_GLOBAL_LANGUAGE_OPTIONS.find((o) => o.value === value);
  return opt ? opt.label : '未记录';
}

/**
 * 解析设置原值。**不把 wire 串当别名**：`zh-CN`/`en-US`/`yue-CN` 都是 invalid，
 * 因为当前豆包对它们的实际行为不是「等价设置值」，归一会静默改变请求。
 */
export function parseAsrLanguageSetting(
  raw: string | null | undefined,
): AsrLanguageResolution {
  const t = (raw ?? '').trim();
  if (!t) return { value: DEFAULT_ASR_LANGUAGE, status: 'default' };
  if (isAsrLanguageSetting(t)) return { value: t, status: 'valid' };
  return { value: DEFAULT_ASR_LANGUAGE, status: 'invalid', raw: t };
}

function normalizeResolution(
  setting: AsrLanguageSetting | AsrLanguageResolution,
): AsrLanguageResolution {
  return typeof setting === 'string' ? parseAsrLanguageSetting(setting) : setting;
}

export type AsrWireLanguage = AsrLanguageSetting | 'zh-CN' | 'en-US';

export interface AsrRequestPlanOptions {
  /** 1=单声道，2=双声道；默认 1 */
  channel?: 1 | 2;
  /** 用户是否打开「说话人分离」开关 */
  speakerInfo?: boolean;
  /** 用户是否打开「语义顺滑」开关 */
  ddc?: boolean;
}

export interface AsrRequestPlan {
  provider: AsrProviderId;
  /** 有效设置值（auto/zh/en）；invalid 已解析为 auto */
  value: AsrLanguageSetting;
  status: AsrLanguageStatus;
  /** false = 该 provider 不接受此设置，调用方必须零请求（MiMo invalid） */
  supported: boolean;
  /** 豆包：auto→undefined（省略字段）；zh→zh-CN；en→en-US。MiMo：auto/zh/en */
  wireLanguage?: AsrWireLanguage;
  speakerInfoRequested: boolean;
  /**
   * 实际能否生效：豆包 + 单声道 + **valid** auto/zh + 用户开关。
   * 注意 invalid（脏值）虽然按 auto 省略 language，但**不推测能力面** ⇒ 恒 false
   * （《任务书》§4 脏值矩阵：未知值的 speaker/ssd 均不发）。
   */
  speakerInfoEffective: boolean;
  /** 只有 speakerInfoEffective 才是 '200'；其余不发送 */
  ssdVersion?: '200';
  ddc: boolean;
  /** 官方取 speaker/utterances 的前提；恒 true */
  showUtterances: true;
}

/**
 * 应用设置 → 请求计划。**唯一映射出处**：队列、builder 都只消费本函数的产物，
 * 不得再按 raw 设置值自行推断 wire/speaker/ssd。
 */
export function resolveAsrRequestPlan(
  provider: AsrProviderId,
  setting: AsrLanguageSetting | AsrLanguageResolution,
  opts: AsrRequestPlanOptions = {},
): AsrRequestPlan {
  const res = normalizeResolution(setting);
  const channel = opts.channel ?? 1;
  const speakerInfoRequested = opts.speakerInfo === true;
  const base = {
    provider,
    value: res.value,
    status: res.status,
    speakerInfoRequested,
    showUtterances: true as const,
  };

  if (provider === 'mimo') {
    if (res.status === 'invalid') {
      return {
        ...base,
        supported: false,
        speakerInfoEffective: false,
        ddc: false,
      };
    }
    return {
      ...base,
      supported: true,
      wireLanguage: res.value,
      speakerInfoEffective: false,
      ddc: false,
    };
  }

  /* 豆包：auto 省略字段；zh/en 显式映射。invalid 按 auto 提交，invalid 只由 status 表达。 */
  const wireLanguage: AsrWireLanguage | undefined =
    res.value === 'auto' ? undefined : res.value === 'zh' ? 'zh-CN' : 'en-US';
  // 脏值（invalid）不推测说话人能力：§4 矩阵明确「未知/脏值 → speaker/ssd 都不发」。
  const speakerInfoEffective =
    res.status !== 'invalid' &&
    channel === 1 &&
    speakerInfoRequested &&
    (res.value === 'auto' || res.value === 'zh');
  const ddc = opts.ddc === true;

  return {
    ...base,
    supported: true,
    wireLanguage,
    speakerInfoEffective,
    ssdVersion: speakerInfoEffective ? '200' : undefined,
    ddc,
  };
}

/** 缓存身份 schema 版本：对话 runKey 变更时升级（旧 JSON 无 runKey 即全量重发） */
export const ASR_RUN_KEY_SCHEMA = 'v1';

/**
 * 对话式/缓存身份：provider + 有效语种 + model + format + 缓存 schema。
 * invalid 先解析成 auto，避免用脏 raw 造第二套缓存（与豆包请求语义一致）。
 * 注意：这是**额外身份**，不替换 dialogue.segmentKey（校订键格式不动）。
 */
export function asrRunKey(
  provider: AsrProviderId,
  setting: AsrLanguageSetting | AsrLanguageResolution,
  model: string | null | undefined,
  format: string | null | undefined,
): string {
  const res = normalizeResolution(setting);
  return `asr:${ASR_RUN_KEY_SCHEMA}|${provider}|${res.value}|${(model || '').trim()}|${(format || '').trim()}`;
}

/** provider × 语种 的用户提示（设置页/工作区共用；不得在组件另写一份） */
export function asrLanguageHint(
  provider: AsrProviderId,
  setting: AsrLanguageSetting | AsrLanguageResolution,
): string {
  const res = normalizeResolution(setting);
  if (res.status === 'invalid') {
    return `当前保存的语种值「${res.raw ?? ''}」无效（${ASR_LANGUAGE_INVALID_MESSAGE}）；重新选择后将按新语种重新提交。`;
  }
  if (res.value === 'auto') {
    return provider === 'doubao'
      ? '不发送 language，使用官方默认多方言模型；官方覆盖以当月文档为准，不保证特定方言，不返回检测结果。'
      : 'MiMo 按其自身策略自动识别；不保证方言覆盖，也不返回检测结果；方言通话建议改用豆包。';
  }
  if (res.value === 'zh') return '中文（普通话）：豆包发送 zh-CN；MiMo 发送 zh。';
  return '英文：豆包发送 en-US；MiMo 发送 en。';
}

/**
 * 工作区「本条记录 vs 当前设置」差异提示（P2，**唯一文案出处**，零 IO）：
 *  - 行上只有精确 auto|zh|en / doubao|mimo 才参与比较；null、空、历史 wire 串
 *    （zh-CN 等）与未知值一律视为「未记录」⇒ 不产生该维度提示；
 *  - 与当前设置不同的维度各出一句「本条提交时使用语种/供应商「X」；当前设置为「Y」。」，
 *    两句用空格连接；末尾追加「重新转写将按当前设置提交。」；
 *  - 无差异或无任何有效行值 ⇒ null（组件不显示提示）。
 * 用「本条提交时使用…」而非「按…转写」：行可能是 skipped/failed，从未真正按该设置转写。
 */
export function asrSettingsMismatchNotice(input: {
  rowLanguage?: string | null;
  rowProvider?: string | null;
  currentLanguage: AsrLanguageSetting;
  currentProvider: AsrProviderId;
}): string | null {
  const parts: string[] = [];
  const rowLanguage = input.rowLanguage;
  if (isAsrLanguageSetting(rowLanguage) && rowLanguage !== input.currentLanguage) {
    parts.push(
      `本条提交时使用语种「${asrLanguageLabel(rowLanguage)}」；当前设置为「${asrLanguageLabel(input.currentLanguage)}」。`,
    );
  }
  const rowProvider = input.rowProvider;
  if (isAsrProviderId(rowProvider) && rowProvider !== input.currentProvider) {
    parts.push(
      `本条提交时使用供应商「${asrProviderLabel(rowProvider)}」；当前设置为「${asrProviderLabel(input.currentProvider)}」。`,
    );
  }
  return parts.length ? `${parts.join(' ')} 重新转写将按当前设置提交。` : null;
}

/**
 * DDC 提示单一出处（P2，**设置页只调**；复核工作区无 DDC 控件，不消费本函数）：
 *  - 豆包 + 有效值 auto（含 invalid 解析为 auto、缺失 default）⇒ 返回方言边界提示；
 *  - 豆包 zh/en（官方支持 DDC）与 MiMo（无 DDC 能力）⇒ null（不提示）。
 * 判定只在有效值上做：invalid 的 wire 语义就是 auto，不另造第二种分支。
 */
export function asrDdcHint(
  provider: AsrProviderId,
  setting: AsrLanguageSetting | AsrLanguageResolution,
): string | null {
  if (provider !== 'doubao') return null;
  const res = normalizeResolution(setting);
  return res.value === 'auto' ? ASR_DDC_DIALECT_HINT : null;
}