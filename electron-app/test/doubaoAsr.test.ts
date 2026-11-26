import { describe, it, expect } from 'vitest';
import {
  buildDoubaoSubmit,
  parseDoubaoSubmit,
  buildDoubaoQuery,
  parseDoubaoQuery,
  utterancesToSegments,
  speakerAttributionOf,
  DOUBAO_CODE,
  type MappableUtterance,
} from '../src/callAudio/doubaoAsr';
import { resolveAsrRequestPlan, type AsrLanguageSetting } from '../src/callAudio/asrLanguage';
import { segmentsToAsrText } from '../src/callAudio/dialogue';

describe('buildDoubaoSubmit（P0-3：只编码已解析 plan，不再自行猜语种）', () => {
  const base = {
    apiKey: 'test-key',
    taskId: 'uuid-1',
    format: 'wav' as const,
    channel: 2 as 1 | 2,
    /** punc/itn 显式传值：builder 不再给默认 */
    req: { punc: true, itn: true },
  };
  const planOf = (
    language: AsrLanguageSetting,
    opts: { channel?: 1 | 2; speakerInfo?: boolean; ddc?: boolean } = {},
  ) => resolveAsrRequestPlan('doubao', language, opts);

  it('缺 key 抛配置错误', () => {
    expect(() => buildDoubaoSubmit({ ...base, apiKey: '', plan: planOf('auto') })).toThrow(/API Key/);
  });

  it('data/url 必须二选一：都没有', () => {
    expect(() => buildDoubaoSubmit({ ...base, plan: planOf('auto') })).toThrow(/二选一/);
  });

  it('data/url 必须二选一：都提供', () => {
    expect(() =>
      buildDoubaoSubmit({ ...base, plan: planOf('auto'), data: 'aaa', url: 'http://x' }),
    ).toThrow(/二选一/);
  });

  it('双声道：channel_split + vad_segment，不发 speaker/ssd；show_utterances 恒真', () => {
    const spec = buildDoubaoSubmit({
      ...base,
      data: 'bbb',
      plan: planOf('auto', { channel: 2, speakerInfo: true }),
    });
    expect(spec.headers['X-Api-Resource-Id']).toBe('volc.seedasr.auc');
    expect(spec.headers['X-Api-Sequence']).toBe('-1');
    const body = JSON.parse(spec.body);
    expect(body.request.enable_channel_split).toBe(true);
    expect(body.request.vad_segment).toBe(true);
    expect(body.request.enable_speaker_info).toBeUndefined();
    expect(body.request.ssd_version).toBeUndefined();
    expect(body.request.show_utterances).toBe(true);
    expect(body.audio.data).toBe('bbb');
    expect(body.audio.channel).toBe(2);
    expect(body.audio.language).toBeUndefined(); // auto = 省略字段
  });

  it('单声道 auto + speaker 开：speaker=true + ssd=200 + show_utterances=true；language 省略', () => {
    const spec = buildDoubaoSubmit({
      ...base,
      channel: 1,
      url: 'http://x/a.wav',
      plan: planOf('auto', { channel: 1, speakerInfo: true }),
    });
    const body = JSON.parse(spec.body);
    expect(body.audio.language).toBeUndefined();
    expect(body.audio.url).toBe('http://x/a.wav');
    expect(body.request.enable_speaker_info).toBe(true);
    expect(body.request.ssd_version).toBe('200');
    expect(body.request.show_utterances).toBe(true);
  });

  it('单声道 auto + speaker 关：speaker/ssd 两者都不发（旧实现会误发 ssd）', () => {
    const spec = buildDoubaoSubmit({
      ...base,
      channel: 1,
      data: 'x',
      plan: planOf('auto', { channel: 1, speakerInfo: false }),
    });
    const r = JSON.parse(spec.body).request;
    expect(r.enable_speaker_info).toBeUndefined();
    expect(r.ssd_version).toBeUndefined();
  });

  it('zh：language=zh-CN + 单声道 speaker/ssd', () => {
    const spec = buildDoubaoSubmit({
      ...base,
      channel: 1,
      data: 'x',
      plan: planOf('zh', { channel: 1, speakerInfo: true }),
    });
    const body = JSON.parse(spec.body);
    expect(body.audio.language).toBe('zh-CN');
    expect(body.request.enable_speaker_info).toBe(true);
    expect(body.request.ssd_version).toBe('200');
  });

  it.each([1, 2] as const)('en（channel=%i）：language=en-US，绝不发 speaker/ssd', (channel) => {
    const spec = buildDoubaoSubmit({
      ...base,
      channel,
      data: 'x',
      plan: planOf('en', { channel, speakerInfo: true }),
    });
    const body = JSON.parse(spec.body);
    expect(body.audio.language).toBe('en-US');
    expect(body.request.enable_speaker_info).toBeUndefined();
    expect(body.request.ssd_version).toBeUndefined();
  });

  it('plan.ddc 是唯一来源：true 时透传 enable_ddc', () => {
    const spec = buildDoubaoSubmit({
      ...base,
      channel: 1,
      data: 'x',
      plan: planOf('zh', { channel: 1, ddc: true }),
    });
    expect(JSON.parse(spec.body).request.enable_ddc).toBe(true);
  });

  it('punc/itn 显式传值（false 也如实写 false，不是缺省）', () => {
    const spec = buildDoubaoSubmit({
      ...base,
      channel: 1,
      data: 'x',
      plan: planOf('auto', { channel: 1 }),
      req: { punc: false, itn: false },
    });
    const r = JSON.parse(spec.body).request;
    expect(r.enable_punc).toBe(false);
    expect(r.enable_itn).toBe(false);
  });

  it.each(['auto', 'zh', 'en'] as const)('show_utterances 恒 true（%s）', (lang) => {
    const spec = buildDoubaoSubmit({
      ...base,
      channel: 1,
      data: 'x',
      plan: planOf(lang, { channel: 1 }),
    });
    expect(JSON.parse(spec.body).request.show_utterances).toBe(true);
  });
});

describe('parseDoubaoSubmit', () => {
  it('从响应头读取（大小写不敏感）', () => {
    const r = parseDoubaoSubmit(200, {
      'x-api-status-code': '20000000',
      'X-Api-Message': 'OK',
      'X-Tt-Logid': 'log-1',
    });
    expect(r).toEqual({ httpStatus: 200, code: '20000000', message: 'OK', logId: 'log-1' });
  });
});

describe('buildDoubaoQuery', () => {
  it('body 恒为 {}，缺 key 报错', () => {
    const spec = buildDoubaoQuery('k', 'tid');
    expect(spec.body).toBe('{}');
    expect(spec.headers['X-Api-Request-Id']).toBe('tid');
    expect(() => buildDoubaoQuery('', 'tid')).toThrow();
  });
});

describe('parseDoubaoQuery', () => {
  const doneBody = {
    header: { code: DOUBAO_CODE.ok },
    result: {
      text: '全文',
      utterances: [
        {
          text: '第一句', start_time: 0, end_time: 1200,
          additions: { channel_id: '1' },
          words: [{ text: '第', start_time: 0, end_time: 600, blank_duration: 0 }],
        },
      ],
    },
  };

  it('done：body 正常解析 utterances/words', () => {
    const r = parseDoubaoQuery(200, {}, doneBody);
    expect(r.phase).toBe('done');
    if (r.phase !== 'done') return;
    expect(r.text).toBe('全文');
    expect(r.utterances[0].startMs).toBe(0);
    expect(r.utterances[0].additions.channel_id).toBe('1');
    expect(r.utterances[0].words[0]).toMatchObject({ text: '第', endMs: 600 });
  });

  it.each([
    ['silent', DOUBAO_CODE.silent],
    ['processing', DOUBAO_CODE.processing],
    ['queued', DOUBAO_CODE.queued],
  ])('%s 状态', (phase, code) => {
    const r = parseDoubaoQuery(200, { 'X-Api-Status-Code': code }, '');
    expect(r.phase).toBe(phase);
  });

  it('body.header.code 优先于响应头', () => {
    const r = parseDoubaoQuery(200, { 'X-Api-Status-Code': DOUBAO_CODE.processing }, doneBody);
    expect(r.phase).toBe('done');
  });

  it('脏 JSON：回退响应头状态', () => {
    const r = parseDoubaoQuery(200, { 'X-Api-Status-Code': DOUBAO_CODE.processing }, '{bad');
    expect(r.phase).toBe('processing');
  });

  it('550 服务错误：failed + retryable', () => {
    const r = parseDoubaoQuery(200, { 'X-Api-Status-Code': '55000031' }, '');
    expect(r.phase).toBe('failed');
    if (r.phase === 'failed') expect(r.retryable).toBe(true);
  });

  it('450 参数错误：failed + 不重试', () => {
    const r = parseDoubaoQuery(200, { 'X-Api-Status-Code': '45000001' }, '');
    expect(r.phase).toBe('failed');
    if (r.phase === 'failed') expect(r.retryable).toBe(false);
  });
});

describe('utterancesToSegments', () => {
  const us: MappableUtterance[] = [
    { text: '句一', startMs: 3000, endMs: 5000, additions: { channel_id: '2' }, words: [] },
    { text: '句零', startMs: 0, endMs: 2000, additions: { channel_id: '1' }, words: [] },
  ];

  it('channel 模式：channel_id 1→ch0、2→ch1，输出按时间排序，ms→sec', () => {
    const s = utterancesToSegments(us, 'channel');
    expect(s.map((x) => [x.ch, x.startSec, x.endSec, x.text])).toEqual([
      [0, 0, 2, '句零'],
      [1, 3, 5, '句一'],
    ]);
    expect(s[0].rawSpeaker).toBeUndefined();
  });

  it('cluster 模式：speaker 按首次出现顺序映射，保留 rawSpeaker', () => {
    const cs: MappableUtterance[] = [
      { text: 'a', startMs: 0, endMs: 1000, additions: { speaker: '2' }, words: [] },
      { text: 'b', startMs: 1000, endMs: 2000, additions: { speaker: '1' }, words: [] },
      { text: 'c', startMs: 2000, endMs: 3000, additions: { speaker: '2' }, words: [] },
    ];
    const s = utterancesToSegments(cs, 'cluster');
    expect(s.map((x) => [x.ch, x.rawSpeaker])).toEqual([
      [0, '2'],
      [1, '1'],
      [0, '2'],
    ]);
  });

  // F-1 红线前提钉（修复轮 2）：豆包对全部 utterances 返回空/纯空白 speaker 时，
  // 归一不变量保证 rawSpeaker 恒非空 ⇒ segmentsToAsrText 谓词必判 cluster ⇒
  // asr_text 出「说话人」体，绝不以「我方/对方」谎报声道身份（D-ASR 裁决 7）。
  it('cluster 全空/空白 speaker ⇒ rawSpeaker 归 "1"，投影仍是说话人体（无我方/对方）', () => {
    const blanks: MappableUtterance[] = [
      { text: '甲', startMs: 0, endMs: 1000, additions: { speaker: '' }, words: [] },
      { text: '乙', startMs: 1000, endMs: 2000, additions: { speaker: '   ' }, words: [] },
      { text: '丙', startMs: 2000, endMs: 3000, additions: {}, words: [] },
    ];
    const s = utterancesToSegments(blanks, 'cluster');
    expect(s.map((x) => x.rawSpeaker)).toEqual(['1', '1', '1']);
    const out = segmentsToAsrText(s);
    expect(out).toBe('说话人1：甲\n说话人1：乙\n说话人1：丙');
    expect(out).not.toContain('我方');
    expect(out).not.toContain('对方');
  });

  it('空文本段过滤，字级 words 转换', () => {
    const s = utterancesToSegments(
      [
        {
          text: '  ', startMs: 0, endMs: 500,
          additions: { channel_id: '1' }, words: [],
        },
        {
          text: '有字', startMs: 500, endMs: 900,
          additions: { channel_id: '1' },
          words: [{ text: '有', startMs: 500, endMs: 700, blankMs: 100 }],
        },
      ],
      'channel',
    );
    expect(s.length).toBe(1);
    expect(s[0].words?.[0]).toMatchObject({ text: '有', startSec: 0.5, blankSec: 0.1 });
  });
});

/* ================= P0-5（2026-11-26）：说话人归属诚实退化（先统计、后回填） ================= */

describe('speakerAttributionOf：按非空文本句统计 full/partial/none', () => {
  const u = (text: string, speaker?: string): MappableUtterance => ({
    text, startMs: 0, endMs: 1000, words: [],
    additions: speaker === undefined ? {} : { speaker },
  });

  it.each([
    ['全部带 speaker（两个不同编号）', [u('甲', '1'), u('乙', '2')], 'full', 2],
    ['全部带 speaker（同一编号）', [u('甲', '1'), u('乙', '1')], 'full', 1],
    ['部分缺失（空串/纯空白/无字段）', [u('甲', '1'), u('乙', ''), u('丙', '  '), u('丁')], 'partial', 1],
    ['全部缺失', [u('甲'), u('乙', ''), u('丙', '   ')], 'none', 0],
    ['空文本句不参与统计（有字句全带 speaker ⇒ full）', [u('甲', '1'), u('   '), u('', '2')], 'full', 1],
    ['全为空文本 ⇒ none', [u('   '), u('', '1')], 'none', 0],
    ['空数组 ⇒ none', [], 'none', 0],
  ] as Array<[string, MappableUtterance[], string, number]>)(
    '%s',
    (_name, utterances, attribution, speakerCount) => {
      expect(speakerAttributionOf(utterances)).toEqual({ attribution, speakerCount });
    },
  );

  // 时序红线的可执行说明：必须在 utterancesToSegments 把空 speaker 归一成 '1' **之前**
  // 统计。若先回填再统计，下面这件会被误报成 full（服务端其实一个 speaker 都没给）。
  it('时序钉：先统计 ⇒ none；随后回填的 "1" 只是结构占位（不得当成真实归属）', () => {
    const raw: MappableUtterance[] = [u('甲'), u('乙', '  ')];
    const before = speakerAttributionOf(raw);
    const segments = utterancesToSegments(raw, 'cluster');
    expect(before).toEqual({ attribution: 'none', speakerCount: 0 });
    expect(segments.map((s) => s.rawSpeaker)).toEqual(['1', '1']);
    // 反证：对回填后的 segments 直接统计（错误顺序）会把占位当真实说话人
    const afterBackfill = speakerAttributionOf(
      segments.map((s) => ({ text: s.text, startMs: 0, endMs: 0, words: [], additions: { speaker: s.rawSpeaker } })),
    );
    expect(afterBackfill.attribution).toBe('full');
  });
});
