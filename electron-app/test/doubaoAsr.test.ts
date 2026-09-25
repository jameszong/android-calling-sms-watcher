import { describe, it, expect } from 'vitest';
import {
  buildDoubaoSubmit,
  parseDoubaoSubmit,
  buildDoubaoQuery,
  parseDoubaoQuery,
  utterancesToSegments,
  DOUBAO_CODE,
  type MappableUtterance,
} from '../src/callAudio/doubaoAsr';
import { segmentsToAsrText } from '../src/callAudio/dialogue';

describe('buildDoubaoSubmit', () => {
  const base = {
    apiKey: 'test-key',
    taskId: 'uuid-1',
    format: 'wav' as const,
    channel: 2 as 1 | 2,
    req: {},
  };

  it('缺 key 抛配置错误', () => {
    expect(() => buildDoubaoSubmit({ ...base, apiKey: '' })).toThrow(/API Key/);
  });

  it('data/url 必须二选一：都没有', () => {
    expect(() => buildDoubaoSubmit({ ...base })).toThrow(/二选一/);
  });

  it('data/url 必须二选一：都提供', () => {
    expect(() => buildDoubaoSubmit({ ...base, data: 'aaa', url: 'http://x' })).toThrow(/二选一/);
  });

  it('双声道：channel_split + vad_segment，不含 speaker_info', () => {
    const spec = buildDoubaoSubmit({ ...base, data: 'bbb' });
    expect(spec.headers['X-Api-Resource-Id']).toBe('volc.seedasr.auc');
    expect(spec.headers['X-Api-Sequence']).toBe('-1');
    const body = JSON.parse(spec.body);
    expect(body.request.enable_channel_split).toBe(true);
    expect(body.request.vad_segment).toBe(true);
    expect(body.request.enable_speaker_info).toBeUndefined();
    expect(body.audio.data).toBe('bbb');
    expect(body.audio.channel).toBe(2);
  });

  it('单声道：speaker_info + ssd_version=200', () => {
    const spec = buildDoubaoSubmit({ ...base, channel: 1, url: 'http://x/a.wav' });
    const body = JSON.parse(spec.body);
    expect(body.request.enable_speaker_info).toBe(true);
    expect(body.request.ssd_version).toBe('200');
    expect(body.audio.url).toBe('http://x/a.wav');
  });

  it('指定非中文语种时不带 ssd_version', () => {
    const spec = buildDoubaoSubmit({ ...base, channel: 1, data: 'x', language: 'en-US' });
    expect(JSON.parse(spec.body).request.ssd_version).toBeUndefined();
  });

  it('开关：punc/itn/ddc 透传', () => {
    const spec = buildDoubaoSubmit({
      ...base, channel: 1, data: 'x',
      req: { punc: false, itn: false, ddc: true },
    });
    const r = JSON.parse(spec.body).request;
    expect(r.enable_punc).toBe(false);
    expect(r.enable_itn).toBe(false);
    expect(r.enable_ddc).toBe(true);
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
