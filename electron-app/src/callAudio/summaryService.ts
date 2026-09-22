/**
 * 通话纪要：ASR 完成后，把转写全文投递给火山方舟文本模型（与 OCR/案号识别同一个
 * OpenAI 兼容 chat/completions、同一份 ai_api_key），异步产出**不超过 200 字**的浓缩纪要。
 *
 * 请求构造与响应解析为纯函数（表驱动测试）；队列与重试在 summaryQueue。
 * 出站仅发往用户自配 key 的服务（架构宪法①），未配 key 直接失败不调用网络。
 */

export const SUMMARY_MAX_CHARS = 200;
/** 请求侧 max_tokens：200 汉字上限并留余量 */
export const SUMMARY_MAX_TOKENS = 320;

/** 纪要 prompt（纯函数） */
export function buildSummaryPrompt(transcript: string): string {
  return [
    '请把以下通话转写浓缩为一段通顺的中文纪要。',
    `要求：不超过 ${SUMMARY_MAX_CHARS} 个汉字；保留通话主题、双方身份与诉求、关键金额/日期/案号、`,
    '结论或待办事项；输出为一个自然段落，不要分点、不要标题、不要复述原话、不得编造转写中没有的信息。',
    '',
    '通话转写：',
    transcript.trim(),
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

/** 组装 chat/completions 请求（不发网络） */
export function buildSummaryRequest(
  config: ChatApiConfig,
  transcript: string,
): SummaryRequestSpec {
  const apiKey = (config.apiKey || '').trim();
  if (!apiKey) {
    const e = new Error('未配置 AI API Key，无法生成纪要');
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
      messages: [{ role: 'user', content: buildSummaryPrompt(transcript) }],
      max_tokens: SUMMARY_MAX_TOKENS,
      temperature: 0.3,
    }),
  };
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
