/**
 * MiMo-V2.5-ASR 客户端。
 *
 * 请求体/响应解析是纯函数（可单测），网络层只有一个薄壳。
 * 接口契约来自 2026-09-11 的真实调用验证（见 `docs/开发任务书-通话录音.md` §2.4）：
 *   POST {base}/chat/completions, header `api-key`, model `mimo-v2.5-asr`,
 *   content=[{type:'input_audio', input_audio:{data:<base64>, format:'wav'}}],
 *   asr_options.language ∈ auto|zh|en → choices[0].message.content 即转写正文。
 *
 * 隐私边界（架构宪法①）：这是本项目**唯一**允许把用户内容送出本机的通道，
 *  且只在用户自配 key + 显式开关 + 显式合规确认三者齐备时才发请求；
 *  日志/错误信息里不得出现 key 明文，也不得出现音频内容。
 */
import { base64Length } from './wavUtil';
import { isAsrLanguageSetting } from './asrLanguage';
import type { AsrLanguageSetting } from './asrLanguage';

export const DEFAULT_ASR_BASE = 'https://api.xiaomimimo.com/v1';
export const DEFAULT_ASR_MODEL = 'mimo-v2.5-asr';
export const DEFAULT_ASR_PROVIDER = 'mimo';
/** MiMo 侧硬限制：base64 字符串上限 10,000,000 字符 */
export const MIMO_BASE64_LIMIT = 10_000_000;
/** 兼容外部既有名；单一出处 = asrLanguage.AsrLanguageSetting（P2 收编）。 */
export type AsrLanguage = AsrLanguageSetting;

/** 拼接 completions 端点，容忍用户填了带斜杠或带完整路径的 base */
export function asrEndpoint(base: string | undefined | null): string {
  const raw = (base || DEFAULT_ASR_BASE).trim().replace(/\/+$/, '');
  if (/\/chat\/completions$/.test(raw)) return raw;
  return `${raw}/chat/completions`;
}

export interface AsrRequestSpec {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
}

export interface AsrRequestInput {
  base?: string;
  apiKey: string;
  model?: string;
  /** 音频的 base64（不含 data: 前缀） */
  wavBase64: string;
  format?: 'wav' | 'mp3';
  language?: AsrLanguage;
}

export class AsrConfigError extends Error {}

/** 构造请求（不发网络）。key 缺失或音频超限在这里挡掉。 */
export function buildAsrRequest(input: AsrRequestInput): AsrRequestSpec {
  const apiKey = (input.apiKey || '').trim();
  if (!apiKey) throw new AsrConfigError('未配置 MiMo API Key');
  const b64 = input.wavBase64 || '';
  if (!b64) throw new AsrConfigError('音频为空');
  if (b64.length > MIMO_BASE64_LIMIT) {
    throw new AsrConfigError(
      `音频 base64 长度 ${b64.length} 超过 MiMo 上限 ${MIMO_BASE64_LIMIT}，需缩短分片`,
    );
  }
  // P0-3：只接受 auto/zh/en；未知串绝不进入 asr_options.language。
  // 队列在更早一层已按 invalid 零请求 skip，本处是纵深防御（防其它调用点绕过队列）。
  const language: unknown = input.language ?? 'auto';
  if (!isAsrLanguageSetting(language)) {
    throw new AsrConfigError('语种设置无效（invalidLanguageSetting）');
  }
  const body = JSON.stringify({
    model: input.model || DEFAULT_ASR_MODEL,
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'input_audio',
            input_audio: { data: b64, format: input.format || 'wav' },
          },
        ],
      },
    ],
    asr_options: { language },
  });
  return {
    url: asrEndpoint(input.base),
    method: 'POST',
    headers: { 'api-key': apiKey, 'Content-Type': 'application/json' },
    body,
  };
}

export interface AsrParsed {
  ok: boolean;
  text?: string;
  error?: string;
  /** 该次请求在服务端处理的音频秒数（usage.seconds） */
  seconds?: number;
  tokens?: number;
  /** 是否值得重试（401/403 与响应结构异常不重试） */
  retryable: boolean;
}

/** 解析响应。`payload` 允许是已解析对象或原始文本。 */
export function parseAsrResponse(status: number, payload: unknown): AsrParsed {
  if (status === 401 || status === 403) {
    return { ok: false, error: `API Key 无效或无权限（HTTP ${status}）`, retryable: false };
  }
  if (status === 429) {
    return { ok: false, error: '请求过于频繁（HTTP 429）', retryable: true };
  }
  let obj: Record<string, unknown> | null = null;
  if (typeof payload === 'string') {
    try {
      obj = JSON.parse(payload) as Record<string, unknown>;
    } catch {
      obj = null;
    }
  } else if (payload && typeof payload === 'object') {
    obj = payload as Record<string, unknown>;
  }
  if (status < 200 || status >= 300) {
    const remoteMsg =
      obj && typeof obj === 'object'
        ? ((obj as { error?: { message?: string }; message?: string }).error?.message ||
            (obj as { message?: string }).message ||
            '')
        : '';
    return {
      ok: false,
      error: `HTTP ${status}${remoteMsg ? `：${String(remoteMsg).slice(0, 200)}` : ''}`,
      retryable: status >= 500 || status === 408 || status === 0,
    };
  }
  const choices = obj?.choices;
  const first = Array.isArray(choices) ? choices[0] : undefined;
  const content = (first as { message?: { content?: unknown } } | undefined)?.message?.content;
  if (typeof content !== 'string') {
    return { ok: false, error: '响应缺少 choices[0].message.content', retryable: false };
  }
  const usage = obj?.usage as
    | { seconds?: unknown; total_tokens?: unknown }
    | undefined;
  return {
    ok: true,
    text: content,
    seconds: typeof usage?.seconds === 'number' ? usage.seconds : undefined,
    tokens: typeof usage?.total_tokens === 'number' ? usage.total_tokens : undefined,
    retryable: false,
  };
}

export interface FetchLike {
  (url: string, init: Record<string, unknown>): Promise<{
    status: number;
    text(): Promise<string>;
  }>;
}

/**
 * 发一次分片请求。`fetchImpl` 仅为单测注入，生产用全局 fetch（Electron 主进程内置）。
 * 网络异常归一化成 `retryable: true`，不往上抛原始异常（其 message 可能带 URL 凭据）。
 */
export async function transcribeChunk(
  spec: AsrRequestSpec,
  fetchImpl?: FetchLike,
  timeoutMs = 120_000,
): Promise<AsrParsed> {
  const doFetch = fetchImpl ?? (globalThis.fetch as unknown as FetchLike | undefined);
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
    const text = await res.text();
    return parseAsrResponse(res.status, text);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: `网络请求失败：${msg.slice(0, 160)}`, retryable: true };
  } finally {
    clearTimeout(timer);
  }
}

/** 16k 单声道 PCM16 下，给定 base64 上限可容纳的秒数（用于自检/调参） */
export function maxSecondsForLimit(limit = MIMO_BASE64_LIMIT, sampleRate = 16000, channels = 1): number {
  const bytesPerSec = sampleRate * channels * 2;
  for (let s = 1; s <= 3600 * 4; s++) {
    if (base64Length(s * bytesPerSec) > limit) return s - 1;
  }
  return 3600 * 4;
}

/** key 掩码：只保留后 4 位，供 UI 回显 */
export function maskKey(key: string | null | undefined): string {
  const k = (key || '').trim();
  if (!k) return '';
  if (k.length <= 4) return '••••';
  return `••••${k.slice(-4)}`;
}
