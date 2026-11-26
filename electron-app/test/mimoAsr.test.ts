/**
 * MiMo ASR 客户端单测：**不发任何真实网络请求**，fetch 全部注入。
 *
 * 重点守三条线：
 *  - 请求体形状必须与 2026-09-11 实测通过的契约一致；
 *  - 401/403 不重试（避免拿无效 key 反复打）；
 *  - 任何错误信息里不得出现 API Key 明文。
 */
import { describe, it, expect } from 'vitest';
import {
  AsrConfigError,
  DEFAULT_ASR_MODEL,
  MIMO_BASE64_LIMIT,
  asrEndpoint,
  buildAsrRequest,
  maskKey,
  parseAsrResponse,
  transcribeChunk,
} from '../src/callAudio/mimoAsr.js';

const KEY = 'sk-test-key-abcdef123456';

describe('asrEndpoint', () => {
  it.each([
    ['裸 base', 'https://api.xiaomimimo.com/v1', 'https://api.xiaomimimo.com/v1/chat/completions'],
    ['带尾斜杠', 'https://api.xiaomimimo.com/v1/', 'https://api.xiaomimimo.com/v1/chat/completions'],
    ['已含完整路径', 'https://x.example/v1/chat/completions', 'https://x.example/v1/chat/completions'],
    ['空值回落默认', '', 'https://api.xiaomimimo.com/v1/chat/completions'],
    ['undefined 回落默认', undefined, 'https://api.xiaomimimo.com/v1/chat/completions'],
  ])('%s', (_n, input, expected) => {
    expect(asrEndpoint(input)).toBe(expected);
  });
});

describe('buildAsrRequest', () => {
  it('生成的请求与实测契约逐字段一致', () => {
    const spec = buildAsrRequest({ apiKey: KEY, wavBase64: 'QUJD', language: 'zh' });
    expect(spec.url).toBe('https://api.xiaomimimo.com/v1/chat/completions');
    expect(spec.method).toBe('POST');
    expect(spec.headers['api-key']).toBe(KEY);
    expect(spec.headers['Content-Type']).toBe('application/json');
    const body = JSON.parse(spec.body);
    expect(body.model).toBe(DEFAULT_ASR_MODEL);
    expect(body.asr_options).toEqual({ language: 'zh' });
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].role).toBe('user');
    expect(body.messages[0].content).toEqual([
      { type: 'input_audio', input_audio: { data: 'QUJD', format: 'wav' } },
    ]);
  });

  it('language 缺省时用 auto；model/base 可覆盖', () => {
    const spec = buildAsrRequest({
      apiKey: KEY,
      wavBase64: 'QUJD',
      base: 'https://token-plan-cn.xiaomimimo.com/v1',
      model: 'custom-asr',
    });
    const body = JSON.parse(spec.body);
    expect(body.asr_options.language).toBe('auto');
    expect(body.model).toBe('custom-asr');
    expect(spec.url).toBe('https://token-plan-cn.xiaomimimo.com/v1/chat/completions');
  });

  it.each(['auto', 'zh', 'en'] as const)('只接受 auto/zh/en：%s 原样进入 asr_options.language', (lang) => {
    const spec = buildAsrRequest({ apiKey: KEY, wavBase64: 'QUJD', language: lang });
    expect(JSON.parse(spec.body).asr_options.language).toBe(lang);
  });

  it.each(['zh-CN', 'en-US', 'yue-CN', 'bogus', 'AUTO'])(
    '未知语种 %s 直接挡下，绝不进入 asr_options.language（队列前还有一道 skip）',
    (bad) => {
      expect(() =>
        buildAsrRequest({ apiKey: KEY, wavBase64: 'QUJD', language: bad as never }),
      ).toThrow(AsrConfigError);
    },
  );

  it.each([
    ['缺 key', { apiKey: '', wavBase64: 'QUJD' }],
    ['只有空格', { apiKey: '   ', wavBase64: 'QUJD' }],
    ['空音频', { apiKey: KEY, wavBase64: '' }],
  ])('%s 直接挡下不发', (_n, input) => {
    expect(() => buildAsrRequest(input as never)).toThrow(AsrConfigError);
  });

  it('超过 10,000,000 字符 base64 时挡下（要求上层缩短分片）', () => {
    const big = 'A'.repeat(MIMO_BASE64_LIMIT + 1);
    expect(() => buildAsrRequest({ apiKey: KEY, wavBase64: big })).toThrow(/超过 MiMo 上限/);
  });
});

describe('parseAsrResponse', () => {
  const okBody = {
    choices: [{ message: { content: '案件查询请按一', role: 'assistant' } }],
    usage: { seconds: 35, total_tokens: 334 },
  };

  it('200 正常：取回正文与 usage', () => {
    const r = parseAsrResponse(200, JSON.stringify(okBody));
    expect(r.ok).toBe(true);
    expect(r.text).toBe('案件查询请按一');
    expect(r.seconds).toBe(35);
    expect(r.tokens).toBe(334);
    expect(r.retryable).toBe(false);
  });

  it('空文本也算成功（通话全程无对端语音是合法结果）', () => {
    const r = parseAsrResponse(200, { choices: [{ message: { content: '' } }] });
    expect(r.ok).toBe(true);
    expect(r.text).toBe('');
  });

  it.each([
    ['401', 401, false],
    ['403', 403, false],
    ['429', 429, true],
    ['500', 500, true],
    ['502', 502, true],
    ['408', 408, true],
    ['400', 400, false],
  ])('HTTP %s → retryable=%s', (_n, status, retryable) => {
    const r = parseAsrResponse(status, { error: { message: 'bad' } });
    expect(r.ok).toBe(false);
    expect(r.retryable).toBe(retryable);
  });

  it('401 提示 key 无效', () => {
    expect(parseAsrResponse(401, {}).error).toMatch(/API Key 无效/);
  });

  it('结构缺失不重试', () => {
    for (const payload of ['不是 JSON', '{}', '{"choices":[]}', '{"choices":[{}]}', '{"choices":[{"message":{}}]}']) {
      const r = parseAsrResponse(200, payload);
      expect(r.ok).toBe(false);
      expect(r.retryable).toBe(false);
    }
  });

  it('HTTP 错误里带上服务端 message 便于排障', () => {
    const r = parseAsrResponse(400, { error: { message: 'audio format unsupported' } });
    expect(r.error).toContain('audio format unsupported');
    expect(r.error).toContain('400');
  });

  it('任何错误信息都不得含 key 明文', () => {
    for (const [status, payload] of [
      [401, {}],
      [429, { error: { message: 'slow down' } }],
      [500, 'boom'],
      [200, 'garbage'],
    ] as Array<[number, unknown]>) {
      const r = parseAsrResponse(status, payload);
      expect(JSON.stringify(r)).not.toContain(KEY);
    }
  });
});

describe('transcribeChunk（注入 fetch）', () => {
  const spec = buildAsrRequest({ apiKey: KEY, wavBase64: 'QUJD' });

  it('成功路径', async () => {
    let seen: { url: string; init: Record<string, unknown> } | null = null;
    const fakeFetch = async (url: string, init: Record<string, unknown>) => {
      seen = { url, init };
      return { status: 200, text: async () => JSON.stringify(okBodyLite()) };
    };
    const r = await transcribeChunk(spec, fakeFetch);
    expect(r.ok).toBe(true);
    expect(r.text).toBe('喂你好');
    expect(seen!.url).toBe(spec.url);
    expect((seen!.init.headers as Record<string, string>)['api-key']).toBe(KEY);
    expect(seen!.init.body).toBe(spec.body);
  });

  it('fetch 抛异常 → retryable，且不泄漏内部信息', async () => {
    const r = await transcribeChunk(spec, async () => {
      throw new Error('getaddrinfo ENOTFOUND api.xiaomimimo.com');
    });
    expect(r.ok).toBe(false);
    expect(r.retryable).toBe(true);
    expect(r.error).toMatch(/网络请求失败/);
    expect(r.error!).not.toContain(KEY);
  });

  it('缺 fetch 且不注入时报错不崩', async () => {
    const saved = globalThis.fetch;
    // @ts-expect-error 测试环境下临时摘掉 fetch
    delete globalThis.fetch;
    const r = await transcribeChunk(spec, undefined);
    expect(r.ok).toBe(false);
    expect(r.retryable).toBe(false);
    globalThis.fetch = saved;
  });

  function okBodyLite() {
    return { choices: [{ message: { content: '喂你好' } }] };
  }
});

describe('maskKey', () => {
  it.each([
    ['长 key', 'sk-cr59...jv58r1wqa', `••••1wqa`],
    ['恰好 4 位', 'abcd', '••••'],
    ['短于 4 位', 'ab', '••••'],
    ['空', '', ''],
    ['null', null, ''],
  ])('%s → 只留后 4 位', (_n, input, expected) => {
    expect(maskKey(input as string | null)).toBe(expected);
  });

  it('掩码只留后 4 位，不暴露 key 主体', () => {
    const masked = maskKey(KEY);
    const tail = masked.replace('••••', '');
    expect(tail.length).toBe(4);
    expect(KEY.endsWith(tail)).toBe(true);
    expect(masked).not.toContain(KEY.slice(3, -4)); // 中段不得泄漏
    expect(masked).toBe(`••••${KEY.slice(-4)}`);
  });
});
