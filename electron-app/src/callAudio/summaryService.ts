/**
 * 通话纪要：ASR 完成后，把转写全文投递给火山方舟文本模型（与 OCR/案号识别同一个
 * OpenAI 兼容 chat/completions、同一份 ai_api_key），异步产出**不超过 200 字**的浓缩纪要。
 * D9-2 起本文件还承载**校订** prompt（`buildRefinementPrompt`：按用户指令在既有纪要上重写）。
 *
 * 请求构造与响应解析为纯函数（表驱动测试）；队列与重试在 summaryQueue。
 * 出站仅发往用户自配 key 的服务（架构宪法①）；**未配 key 一律不触网**——
 * 队列侧落 `skipped` 态（D-SUM 裁决 4；D9-2 校订同口径），本文件的 key 检查只是纵深防御。
 */

export const SUMMARY_MAX_CHARS = 200;
/** 请求侧 max_tokens：200 汉字上限留余量；320 实测会掐断长句尾（D-SUM 上调） */
export const SUMMARY_MAX_TOKENS = 512;

/**
 * 「未配 AI key」用户文案的**单一出处**（D-SUM 裁决 4：静默跳过≠谎报失败——
 * 状态要能解释"为什么没有纪要"，同时明示**什么都没上传**，隐私口径一次说清）。
 */
export const SUMMARY_NO_KEY_NOTE =
  '未配置 AI API Key，已跳过纪要生成（转写文本未上传）；在「设置 → AI」配置后可对该录音手动生成纪要';

/**
 * 纪要 prompt（纯函数，D-SUM 用户指令「提示词看下怎么优化」的落点）：
 *  - 角色锚＝律师的助理（产出面向执业场景，而不是泛泛摘要）；
 *  - 明示输入是**含噪声的原始 ASR 文本**（同音错字/断句错/说话人混排是常态）；
 *  - 疑似错字**不照抄也不猜改**——无法确信时标「不详」，宁可留白不造事实；
 *  - 法院指示与关键法律信息优先保留（对本产品这是纪要的核心价值）；
 *  - 正文 ≤200 字，单自然段，不编造。
 */
export function buildSummaryPrompt(transcript: string): string {
  return [
    '你是律师的助理，为律师撰写一通电话的通话纪要。',
    '输入是含噪声的原始语音转写文本：可能存在同音错字、断句错误或说话人混排。',
    '规则：',
    `1. 正文不超过 ${SUMMARY_MAX_CHARS} 字，一个自然段；不分点、不加标题、不复述原话、不得编造转写中没有的信息。`,
    '2. 优先保留：法院/程序的指示与安排、案号、当事人身份与关系、金额、日期、关键法律信息、结论与待办事项。',
    '3. 遇到疑似转写错误的词：能依据上下文确信纠正的才纠正；不能确信的**不要照抄、也不要猜改**，在该处标「不详」。',
    '',
    '通话转写：',
    transcript.trim(),
  ].join('\n');
}

/**
 * D9-2 纪要**校订** prompt（纯函数）：在既有纪要上按用户指令重写一版。
 *
 * 与 `buildSummaryPrompt`（从零写纪要）是同一族的两个任务，刻意不复用同一个 prompt：
 * 本任务的事实源是**转写**（不是上一版纪要），上一版纪要只是改写基底。
 * 结构契约（任务书 §3.1.1）：
 *  - 角色锚＝律师助理；
 *  - 三个输入块原文照给：原始转写 / 当前纪要 / 用户调整指令；
 *  - 四条要求：≤200 字 + **形态约束**（一个自然段、不分点、不加标题、不复述原话，
 *    F-5 补齐：与首发 `buildSummaryPrompt` 第 1 条同口径，阈值单一出处 `SUMMARY_MAX_CHARS`）/
 *    准确执行指令 / 不添加转写中没有的信息 / 指令与转写矛盾时以转写为准；
 *  - 第 5 条为**出件纯净性**（本卡补足，非任务书原文）：只输出正文——模型惯于前缀
 *    「修改后的纪要：」这类标签，而 `normalizeSummary` 只折叠空白、不剥标签，标签会
 *    原样落库进卷宗文本。
 * 输入一律 trim（空值由调用方前置拒绝，本函数不抛）。
 */
export function buildRefinementPrompt(
  transcript: string,
  currentSummary: string,
  instruction: string,
): string {
  return [
    '你是一位律师助理。用户已经有一份通话纪要，现在需要根据用户的调整指令进行修改。',
    '',
    '原始转写文本：',
    (transcript || '').trim(),
    '',
    '当前纪要：',
    (currentSummary || '').trim(),
    '',
    '用户调整指令：',
    (instruction || '').trim(),
    '',
    '请根据用户的调整指令修改纪要。要求：',
    `1. 保持纪要的简洁性（不超过 ${SUMMARY_MAX_CHARS} 字，一个自然段，不分点、不加标题、不复述原话）`,
    '2. 准确执行用户的调整要求',
    '3. 不要添加转写文本中没有的信息',
    '4. 如果用户的指令与原始转写矛盾，以转写为准',
    '5. 只输出修改后的纪要正文，不要任何解释、标题或前后缀',
    '',
    '修改后的纪要：',
  ].join('\n');
}

/** 文本模型配置（来自 settingsService.loadVisionApiConfig） */
export interface ChatApiConfig {
  apiUrl: string;
  apiKey: string;
  model: string;
}

export interface SummaryRequestSpec {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
}

/**
 * 组装 chat/completions 请求（不发网络）。**prompt 级单一出口**：首发纪要
 * (`buildSummaryRequest`) 与 D9-2 校订 (`buildRefinementPrompt`) 共用它 ——
 * url/headers/max_tokens/temperature/模型兜底与「缺 key 判定」只有这一处。
 */
export function buildChatRequest(config: ChatApiConfig, prompt: string): SummaryRequestSpec {
  const apiKey = (config.apiKey || '').trim();
  if (!apiKey) {
    // 纵深防御：队列已在触网前拦截并落 skipped，这里的文案与它同出处（不另写一遍）
    const e = new Error(SUMMARY_NO_KEY_NOTE);
    e.name = 'SummaryConfigError';
    throw e;
  }
  return {
    url: config.apiUrl,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: config.model || 'doubao-pro-32k',
      messages: [{ role: 'user', content: prompt }],
      max_tokens: SUMMARY_MAX_TOKENS,
      temperature: 0.3,
    }),
  };
}

/** 首发纪要请求＝纪要 prompt + 通用 chat 组装（既有调用方与产物逐字节不变） */
export function buildSummaryRequest(
  config: ChatApiConfig,
  transcript: string,
): SummaryRequestSpec {
  return buildChatRequest(config, buildSummaryPrompt(transcript));
}

export type SummaryParseResult =
  | { ok: true; text: string; trimmed: boolean }
  | { ok: false; error: string; retryable: boolean };

/** 规整纪要文本：去空白、空内容判失败、超 200 字截断并标记 */
export function normalizeSummary(text: string, maxChars = SUMMARY_MAX_CHARS):
{ text: string; trimmed: boolean } {
  const t = (text || '').replace(/\s+/g, ' ').trim();
  if ([...t].length <= maxChars) return { text: t, trimmed: false };
  // 按码点（汉字）截断，避免截散多字节字符
  return { text: [...t].slice(0, maxChars).join(''), trimmed: true };
}

/**
 * 解析 chat/completions 响应。`payload` 允许对象或原始 JSON 文本。
 * 5xx 在调用方按 HTTP 状态判重试；结构错误不重试。
 */
export function parseSummaryResponse(
  httpStatus: number,
  payload: unknown,
): SummaryParseResult {
  if (httpStatus === 401 || httpStatus === 403) {
    return { ok: false, error: `AI API Key 无效或无权限（HTTP ${httpStatus}）`, retryable: false };
  }
  let body: Record<string, unknown> | null = null;
  if (typeof payload === 'string') {
    try {
      body = payload ? (JSON.parse(payload) as Record<string, unknown>) : null;
    } catch {
      body = null;
    }
  } else if (payload && typeof payload === 'object') {
    body = payload as Record<string, unknown>;
  }
  if (httpStatus < 200 || httpStatus >= 300) {
    const msg =
      (body?.error as { message?: string } | undefined)?.message ||
      `HTTP ${httpStatus}`;
    return { ok: false, error: String(msg).slice(0, 160), retryable: httpStatus >= 500 || httpStatus === 408 };
  }
  const choices = body?.choices;
  const content = (Array.isArray(choices) ? choices[0] : undefined) as
    | { message?: { content?: unknown } }
    | undefined;
  const text = content?.message?.content;
  if (typeof text !== 'string' || !text.trim()) {
    return { ok: false, error: '纪要模型返回内容为空或结构异常', retryable: false };
  }
  const n = normalizeSummary(text);
  return { ok: true, text: n.text, trimmed: n.trimmed };
}

export interface SummaryResponseLike {
  status: number;
  text(): Promise<string>;
}
export type SummaryFetchLike = (
  url: string,
  init: Record<string, unknown>,
) => Promise<SummaryResponseLike>;

/** 网络薄壳：异常归一为 retryable，不抛原始错误 */
export async function runSummaryRequest(
  spec: SummaryRequestSpec,
  fetchImpl?: SummaryFetchLike,
  timeoutMs = 60_000,
): Promise<SummaryParseResult> {
  const doFetch = fetchImpl ?? (globalThis.fetch as unknown as SummaryFetchLike | undefined);
  if (!doFetch) return { ok: false, error: '运行环境缺少 fetch', retryable: false };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await doFetch(spec.url, {
      method: spec.method,
      headers: spec.headers,
      body: spec.body,
      signal: ac.signal,
    });
    return parseSummaryResponse(res.status, await res.text());
  } catch (e) {
    return {
      ok: false,
      error: `纪要请求失败：${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`,
      retryable: true,
    };
  } finally {
    clearTimeout(timer);
  }
}
