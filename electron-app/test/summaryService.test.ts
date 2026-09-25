import { describe, it, expect } from 'vitest';
import {
  buildSummaryPrompt,
  buildSummaryRequest,
  buildChatRequest,
  buildRefinementPrompt,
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

describe('buildRefinementPrompt（D9-2：按指令在既有纪要上重写）', () => {
  const transcript = '甲：下周三上午九点开庭，带齐材料。';
  const summary = '双方约定下周去法院。';
  const instruction = '请强调法院开庭时间';
  const p = buildRefinementPrompt(transcript, summary, instruction);
  it.each([
    ['角色锚＝律师助理', '律师助理'],
    ['三个输入块标题都在', '原始转写文本：'],
    ['当前纪要块标题在', '当前纪要：'],
    ['指令块标题在', '用户调整指令：'],
    ['转写原文原样在', '下周三上午九点开庭'],
    ['当前纪要原文原样在', '双方约定下周去法院'],
    ['指令原文原样在', '请强调法院开庭时间'],
    ['要求 1：≤200 字（阈值单一出处）', `不超过 ${SUMMARY_MAX_CHARS} 字`],
    ['要求 1：形态约束（F-5 补齐：一个自然段 + 不分点/不加标题/不复述原话）', '一个自然段，不分点、不加标题、不复述原话'],
    ['要求 2：准确执行指令', '准确执行用户的调整要求'],
    ['要求 3：不添加转写中没有的信息', '不要添加转写文本中没有的信息'],
    ['要求 4：矛盾时以转写为准', '以转写为准'],
    ['要求 5：只输出正文（防标签污染落库文本）', '只输出修改后的纪要正文'],
    ['以「修改后的纪要：」收尾', '修改后的纪要：'],
  ] as Array<[string, string]>)('%s', (_n, needle) => {
    expect(p).toContain(needle);
  });

  it('转写/纪要/指令两侧空白被 trim（服务侧口径加工唯一出处）', () => {
    const q = buildRefinementPrompt('  转写  ', '\n 纪要 \n', '  改一改  ');
    expect(q).toContain('\n转写\n');
    expect(q).toContain('\n纪要\n');
    expect(q).toContain('改一改');
    expect(q).not.toContain('  改一改');
  });

  it('F-5：形态约束与首发 buildSummaryPrompt 第 1 条同口径（同一条款两处措辞不得分叉）', () => {
    const form = '不分点、不加标题、不复述原话';
    expect(p).toContain(form);                                  // 校订 prompt
    expect(buildSummaryPrompt('任意转写')).toContain(form);       // 首发 prompt（口径基准）
    expect(p).toContain('保持纪要的简洁性');
  });

  it('空输入不抛，仍出完整指令体（空值前置拒绝归调用方）', () => {
    const q = buildRefinementPrompt('', '', '');
    expect(q).toContain('修改后的纪要：');
    expect(q).toContain('原始转写文本：');
  });
});

describe('buildChatRequest（prompt 级单一出口，D9-2 抽出）', () => {
  const cfg = { apiUrl: 'https://ark.example/v3/chat/completions', apiKey: 'ark-key', model: 'm' };

  it('prompt 原样进 content；鉴权/令牌/温度与首发同一份', () => {
    const spec = buildChatRequest(cfg, '任意 prompt 正文');
    expect(spec.url).toBe(cfg.apiUrl);
    expect(spec.method).toBe('POST');
    expect(spec.headers.Authorization).toBe('Bearer ark-key');
    const body = JSON.parse(spec.body);
    expect(body.messages[0].content).toBe('任意 prompt 正文');
    expect(body.max_tokens).toBe(SUMMARY_MAX_TOKENS);
    expect(body.temperature).toBe(0.3);
  });

  it('buildSummaryRequest ＝ buildChatRequest(buildSummaryPrompt(...))（委派不变量，产物逐字节同）', () => {
    expect(buildSummaryRequest(cfg, '转写正文').body).toBe(
      buildChatRequest(cfg, buildSummaryPrompt('转写正文')).body,
    );
  });

  it('model 缺省兜底在同一处（两条路径共享）', () => {
    expect(JSON.parse(buildChatRequest({ ...cfg, model: '' }, 'p').body).model).toBe('doubao-pro-32k');
  });

  it('缺 key 抛配置错误（纵深防御，文案与 SUMMARY_NO_KEY_NOTE 同出处）', () => {
    expect(() => buildChatRequest({ ...cfg, apiKey: '  ' }, 'p')).toThrow(SUMMARY_NO_KEY_NOTE);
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
