import { describe, it, expect } from 'vitest';
import {
  buildSummaryPrompt,
  buildSummaryRequest,
  parseSummaryResponse,
  normalizeSummary,
  SUMMARY_MAX_CHARS,
  SUMMARY_MAX_TOKENS,
  SUMMARY_NO_KEY_NOTE,
} from '../src/callAudio/summaryService';

describe('buildSummaryPrompt（D-SUM 优化：律师助理锚 + ASR 噪声口径 + 不详）', () => {
  const p = buildSummaryPrompt('张三：喂，下周去法院拿材两料。');
  it.each([
    ['角色锚＝律师的助理', '律师的助理'],
    ['声明输入是含噪声的原始 ASR/转写文本', '含噪声的原始语音转写文本'],
    ['疑似错字不照抄不猜改，标「不详」', '不要照抄、也不要猜改'],
    ['「不详」指令在文', '标「不详」'],
    ['法院/程序指示优先保留', '法院/程序的指示'],
    ['关键法律信息保留', '关键法律信息'],
    ['正文 ≤200 字约束', '不超过 200 字'],
    ['转写正文原样在尾部', '下周去法院'],
  ] as Array<[string, string]>)('%s', (_n, needle) => {
    expect(p).toContain(needle);
  });
  it('空转写不抛，仍出完整指令体', () => {
    expect(buildSummaryPrompt('   ')).toContain('通话转写：');
  });
});

describe('SUMMARY_NO_KEY_NOTE（未配 key 文案单一出处，D-SUM 裁决 4）', () => {
  it('明示跳过 + 未上传 + 配好后可手动生成', () => {
    expect(SUMMARY_NO_KEY_NOTE).toContain('未配置 AI API Key');
    expect(SUMMARY_NO_KEY_NOTE).toContain('未上传');
    expect(SUMMARY_NO_KEY_NOTE).toContain('手动生成');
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
    expect(body.max_tokens).toBe(512); // D-SUM：320 实测掐断长句尾
    expect(SUMMARY_MAX_TOKENS).toBe(512);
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
