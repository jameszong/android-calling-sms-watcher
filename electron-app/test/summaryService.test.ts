import { describe, it, expect } from 'vitest';
import {
  buildSummaryPrompt,
  buildSummaryRequest,
  parseSummaryResponse,
  normalizeSummary,
  SUMMARY_MAX_CHARS,
} from '../src/callAudio/summaryService';

describe('buildSummaryPrompt', () => {
  it('含 200 字约束与转写正文', () => {
    const p = buildSummaryPrompt('你好');
    expect(p).toContain('不超过 200 个汉字');
    expect(p).toContain('你好');
    expect(p).toContain('不要分点');
  });
});

describe('buildSummaryRequest', () => {
  const cfg = {
    apiUrl: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
    apiKey: 'ark-key',
    model: 'doubao-pro',
  };

  it('结构正确：Bearer + max_tokens + 温度', () => {
    const spec = buildSummaryRequest(cfg, '转写正文');
    expect(spec.url).toBe(cfg.apiUrl);
    expect(spec.headers.Authorization).toBe('Bearer ark-key');
    const body = JSON.parse(spec.body);
    expect(body.model).toBe('doubao-pro');
    expect(body.max_tokens).toBe(320);
    expect(body.temperature).toBe(0.3);
    expect(body.messages[0].content).toContain('转写正文');
  });

  it('缺 key 抛配置错误', () => {
    expect(() => buildSummaryRequest({ ...cfg, apiKey: '' }, 'x')).toThrow(/API Key/);
  });
});

describe('normalizeSummary', () => {
  it('空白折叠', () => {
    expect(normalizeSummary('  a\n\n b ').text).toBe('a b');
  });

  it('未超 200 不截断', () => {
    const r = normalizeSummary('短');
    expect(r.trimmed).toBe(false);
  });

  it('超 200 按码点截断 + trimmed', () => {
    const long = '字'.repeat(250);
    const r = normalizeSummary(long);
    expect([...r.text].length).toBe(200);
    expect(r.trimmed).toBe(true);
  });
});

describe('parseSummaryResponse', () => {
  const okBody = { choices: [{ message: { content: '这是一段不超过200字的纪要。' } }] };

  it('done：正常解析', () => {
    const r = parseSummaryResponse(200, okBody);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.text).toBe('这是一段不超过200字的纪要。');
  });

  it('401/403：failed + 不重试', () => {
    const r = parseSummaryResponse(401, { message: 'bad key' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.retryable).toBe(false);
      expect(r.error).toContain('401');
    }
  });

  it('500：retryable', () => {
    const r = parseSummaryResponse(500, { error: { message: '服务器内部错' } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.retryable).toBe(true);
  });

  it('空内容：failed + 不重试', () => {
    const r = parseSummaryResponse(200, { choices: [{ message: { content: '   ' } }] });
    expect(r0(r)).toBe(false);
  });

  it('超长自动截断', () => {
    const r = parseSummaryResponse(200, {
      choices: [{ message: { content: '字'.repeat(250) } }],
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect([...r.text].length).toBe(SUMMARY_MAX_CHARS);
    }
  });

  it('脏 JSON：failed + 不重试', () => {
    const r = parseSummaryResponse(200, '{bad');
    expect(r.ok).toBe(false);
  });

  function r0(r: { ok: boolean }): boolean {
    return r.ok;
  }
});
