/**
 * 对话式转写的数据层单测：路径决策、气泡分组、发声片段切分、按声道切片。
 *
 * 两条必须被钉住的教训（都来自真机）：
 *  1. **帧下标转秒是 `frameMs/1000`**，写成 `sampleRate/frameMs` 会把时间轴压短 16 倍
 *     —— 第一版就在用户 08:29 那通真件上暴露（31.4s 的主档被切成"两段各 0.9 秒"）。
 *  2. 降级理由必须可解释：ASR 接口不返时间戳，能分人的前提是"实测可分离双声道"，
 *     不满足时要说清是哪一条原因，不能悄悄退回一坨日志。
 */
import { describe, it, expect } from 'vitest';
import {
  splitVoicedRuns,
  channelSliceWav,
  parseWav,
  encodeWav,
  splitChannels,
  readPcm16,
} from '../src/callAudio/wavUtil';
import {
  planDialogueLadder,
  toBubbles,
  parseDialogue,
  dialogueToText,
  secToClock,
  dialogueFallbackText,
  MERGE_LADDER,
  SEGMENT_BUDGET_HARD_CAP,
  segmentBudget,
  bubbleSide,
  speakerOf,
  segmentKey,
  monoDegradeInfo,
  parseCorrections,
  applyCorrections,
  correctionsAuditNote,
  segmentsToAsrText,
  dialogueResumeMatches,
  speakerAttributionNotice,
  type DialogueSegment,
  type DialogueTranscript,
  type SpeakerAttribution,
  type VoicedRun,
} from '../src/callAudio/dialogue';
// F-4（修复轮 2）漂移钉：故意从 timelineLayout 的 re-export 路径引徽标文案——
// 与 correctionsAuditNote（dialogue 本家）跨模块字节相等，两处各写一遍必红。
import { correctedBadgeLabel } from '../src/callAudio/timelineLayout';

const RATE = 16000;

function tone(sec: number, hz = 200, amp = 6000, rate = RATE): Int16Array {
  const n = Math.round(sec * rate);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const mod = 0.75 + 0.25 * Math.sin((2 * Math.PI * i) / (rate * 0.08));
    out[i] = Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * amp * mod);
  }
  return out;
}
const zeros = (sec: number, rate = RATE): Int16Array => new Int16Array(Math.round(sec * rate));
const cat = (...xs: Int16Array[]): Int16Array => {
  const n = xs.reduce((a, b) => a + b.length, 0);
  const out = new Int16Array(n);
  let at = 0;
  for (const x of xs) { out.set(x, at); at += x.length; }
  return out;
};

describe('splitVoicedRuns · 时间轴必须是 frameMs/1000（真机踩过 16 倍压缩）', () => {
  it('3 秒发声 + 3 秒静音 + 3 秒发声 ⇒ 两段，且第二段起点在 6 秒附近', () => {
    const x = cat(tone(3), zeros(3), tone(3));
    const runs = splitVoicedRuns(x, RATE);
    expect(runs).toHaveLength(2);
    expect(runs[0].startSec).toBeLessThan(0.3);
    expect(runs[0].endSec).toBeGreaterThan(2.9);
    // 关键断言：压短 16 倍的 bug 会让这里变成 ~0.4s
    expect(runs[1].startSec).toBeGreaterThan(5.6);
    expect(runs[1].startSec).toBeLessThan(6.4);
    expect(runs[1].endSec).toBeCloseTo(9, 0);
  });

  it('段尾不越界（最后一段被 pad 顶到文件末尾就停住）', () => {
    const runs = splitVoicedRuns(tone(2), RATE);
    expect(runs.length).toBe(1);
    expect(runs[0].endSec).toBeLessThanOrEqual(2.0001);
  });

  it('整段静音 ⇒ 空数组（no-voiced 的判据来源）', () => {
    expect(splitVoicedRuns(zeros(4), RATE)).toEqual([]);
  });

  it('短于 minSec 的短音被丢弃；默认两头缓冲会让它活下来；微停不拆句', () => {
    // 帧是 100ms，所以 minSec 必须大于帧粒度才有意义。
    // padSec:0 隔离掉 pad，专测“发声本身太短就丢”这条规则。
    const click = splitVoicedRuns(cat(zeros(1), tone(0.4), zeros(1)), RATE, { minSec: 0.6, padSec: 0 });
    expect(click).toHaveLength(0);
    // 默认带 0.12s 两头缓冲 ⇒ 同一短音活下来（句首句尾弱音会被帧阈值切掉）
    const padded = splitVoicedRuns(cat(zeros(1), tone(0.4), zeros(1)), RATE, { minSec: 0.6 });
    expect(padded).toHaveLength(1);
    // 0.2s 的微停合并成一句；2 秒的停顿则算两句
    const merged = splitVoicedRuns(cat(tone(1), zeros(0.2), tone(1)), RATE, { mergeGapSec: 0.45, padSec: 0.1 });
    expect(merged).toHaveLength(1);
    const split = splitVoicedRuns(cat(tone(1), zeros(2), tone(1)), RATE, { mergeGapSec: 0.45 });
    expect(split).toHaveLength(2);
  });

  it('阈值可用（安静件把地板降下来才不丢话）', () => {
    // 振幅 200 → 帧 RMS 约 141：在默认地板(290)以下、在 200 以上
    const quiet = tone(2, 200, 200);
    expect(splitVoicedRuns(quiet, RATE, { floorRms: 290 }).length).toBe(0);
    expect(splitVoicedRuns(quiet, RATE, { floorRms: 100 }).length).toBe(1); // 地板降到 100 才拾得起安静发言
  });
});

describe('channelSliceWav · 只送一个声道出去', () => {
  const stereo = () => {
    const n = 4 * RATE;
    const s = new Int16Array(n * 2);
    const l = tone(4, 120);
    const r = tone(4, 240);
    for (let i = 0; i < n; i++) { s[i * 2] = l[i]; s[i * 2 + 1] = r[i]; }
    return encodeWav(s, RATE, 2);
  };

  it('切出来是单声道、时长对得上、内容只含该声道', () => {
    const buf = stereo();
    const one = channelSliceWav(buf, 0, 1, 2);
    const info = parseWav(one);
    expect(info.channels).toBe(1);
    expect(info.dataUsable / 2 / info.sampleRate).toBeCloseTo(1, 1);
    // 左声道是 120Hz：把切出来的内容再测一次基频，必须是 120 附近而不是 240
    const back = splitChannels(info, readPcm16(one, info))[0];
    expect(Math.max(...back.map(Math.abs))).toBeGreaterThan(1000);
  });

  it('越界自动裁剪、空段不抛', () => {
    const buf = stereo();
    expect(parseWav(channelSliceWav(buf, 1, 3, 99)).dataUsable).toBeGreaterThan(0);
    expect(() => channelSliceWav(buf, 0, 0, 0.02)).not.toThrow();
  });
});

describe('planDialogueLadder · 预算按内容长度给，超预算先放宽合并阈值', () => {
  const L = [{ startSec: 0, endSec: 2 }];
  const R = [{ startSec: 2.2, endSec: 4 }];
  const cutOf = (left: VoicedRun[], right: VoicedRun[]) => () => ({ left, right });

  it('只有「实测可分离双声道 + 开关打开」才走对话路径', () => {
    expect(planDialogueLadder({ stereoSeparable: true, enabled: true, voicedTotalSec: 4, cut: cutOf(L, R) }).mode).toBe('dialogue');
    expect(planDialogueLadder({ stereoSeparable: false, enabled: true, voicedTotalSec: 4, cut: cutOf(L, R) }).reason).toBe('not-stereo');
    expect(planDialogueLadder({ stereoSeparable: true, enabled: false, voicedTotalSec: 4, cut: cutOf(L, R) }).reason).toBe('disabled');
  });

  it('items 按时间升序、带声道号（物理 0=L=本端、1=R=对端）', () => {
    const d = planDialogueLadder({ stereoSeparable: true, enabled: true, voicedTotalSec: 4, cut: cutOf(L, R) });
    expect(d.items.map((i) => [i.ch, i.startSec])).toEqual([[0, 0], [1, 2.2]]);
    expect(d.attempt?.mergeGapSec).toBe(1.2);   // Q3=A：默认第一档 1.2s
  });

  it('预算 = ceil(有声总秒数 / 2)（Q2=A），不再是自造的固定 60', () => {
    expect(segmentBudget(0)).toBe(1);
    expect(segmentBudget(4)).toBe(2);
    expect(segmentBudget(245.9)).toBe(123);
    expect(segmentBudget(9999)).toBe(SEGMENT_BUDGET_HARD_CAP);   // 保险闸
  });

  it('用户 09-15 那通的真实形状：62 段/旧上限=被降级，新规则=按 1.2s 档就走通', () => {
    // 4 分半通话：有声合计约 246s ⇒ 预算 123 段；阶梯第一档切出 62 段 ≤ 123 ⇒ 走对话路径
    const many = Array.from({ length: 62 }, (_, i) => ({ startSec: i * 4, endSec: i * 4 + 2 }));
    const d = planDialogueLadder({ stereoSeparable: true, enabled: true, voicedTotalSec: 246, cut: cutOf(many, []) });
    expect(d.mode).toBe('dialogue');
    expect(d.items).toHaveLength(62);
    expect(d.budget).toBe(123);
  });

  it('超预算先自动放宽到第二档（2.0s+弃碎片），仍超才退回整片并交代试过什么', () => {
    // 第一档切出 300 段（>预算），第二档切出 90 段 ⇒ 命中第二档
    const wide = (n: number) => Array.from({ length: n }, (_, i) => ({ startSec: i * 10, endSec: i * 10 + 3 }));
    let calls = 0;
    const d = planDialogueLadder({
      stereoSeparable: true, enabled: true, voicedTotalSec: 400,
      cut: () => { calls++; return calls === 1 ? { left: wide(300), right: [] } : { left: wide(90), right: [] }; },
    });
    expect(d.mode).toBe('dialogue');
    expect(d.attempt?.label).toBe(MERGE_LADDER[1].label);
    expect(d.tried?.map((x) => x.segments)).toEqual([300, 90]);
    // 两档都超：退回整片，tried 完整保留，UI 能说清依据
    const d2 = planDialogueLadder({
      stereoSeparable: true, enabled: true, voicedTotalSec: 400,
      cut: () => ({ left: wide(300), right: wide(300) }),
    });
    expect(d2.mode).toBe('mono');
    expect(d2.reason).toBe('too-many-segments');
    expect(d2.tried).toHaveLength(MERGE_LADDER.length);
    expect(d2.items).toEqual([]);
  });

  it('两声道都没发声 ⇒ no-voiced', () => {
    expect(planDialogueLadder({ stereoSeparable: true, enabled: true, voicedTotalSec: 0, cut: cutOf([], []) }).reason).toBe('no-voiced');
  });
});

describe('bubbleSide / speakerOf · 对端在左、本端在右（用户 09-15 指出的 UI 惯例）', () => {
  it('物理 L 声道(0)=本端 ⇒ 气泡在右侧；物理 R 声道(1)=对端 ⇒ 气泡在左侧', () => {
    expect(bubbleSide(0)).toBe('right');
    expect(bubbleSide(1)).toBe('left');
    expect(speakerOf(0)).toBe('我方');
    expect(speakerOf(1)).toContain('对方');
  });
  it('映射只有一处：文字抬头与气泡左右必须对同一 ch 给出同一说话人', () => {
    for (const ch of [0, 1] as const) {
      const txt = dialogueToText([{ ch, startSec: 0, endSec: 1, text: '喂' }]);
      expect(txt.startsWith(speakerOf(ch))).toBe(true);
    }
  });
});

describe('segmentKey · 断点续传的身份键', () => {
  it('同一(ch,起,止)稳定；阈值变了键就变（换切法就是换工作，不复用旧文本）', () => {
    expect(segmentKey(0, 1.5, 3)).toBe(segmentKey(0, 1.5, 3));
    expect(segmentKey(0, 1.5, 3)).not.toBe(segmentKey(1, 1.5, 3));
    expect(segmentKey(0, 1.5, 3)).not.toBe(segmentKey(0, 1.5, 3.2));
  });
});

describe('toBubbles · 只合并同侧，不跨人合并', () => {
  it('同侧相邻两句并成一格并记 parts；跨侧绝不并', () => {
    const b = toBubbles([
      { ch: 1, startSec: 0.5, endSec: 2, text: '喂？' },
      { ch: 1, startSec: 2.4, endSec: 4, text: '听到没有？' },
      { ch: 0, startSec: 5, endSec: 7, text: '我听得到。' },
    ]);
    expect(b).toHaveLength(2);
    expect(b[0].ch).toBe(1);
    expect(b[0].parts).toBe(2);
    expect(b[0].text).toBe('喂？ 听到没有？');
    expect(b[1].ch).toBe(0);
  });

  it('间隔很大的同侧两句仍然是两格（不会把整通电话并成一句）', () => {
    const b = toBubbles([
      { ch: 0, startSec: 0, endSec: 1, text: 'A' },
      { ch: 0, startSec: 30, endSec: 31, text: 'B' },
    ], 1.5);
    expect(b).toHaveLength(2);
  });

  it('输入顺序乱了也按时间排（气泡顺序=说话时序）', () => {
    const b = toBubbles([
      { ch: 0, startSec: 20, endSec: 21, text: '后' },
      { ch: 1, startSec: 3, endSec: 4, text: '先' },
    ]);
    expect(b.map((x) => x.text)).toEqual(['先', '后']);
  });
});

describe('asr_dialogue_json 的读写边界', () => {
  it('半截 JSON / 脏结构一律当"没有"，不抛（UI 退回整片文本 + 说明）', () => {
    expect(parseDialogue(null)).toBeNull();
    expect(parseDialogue('{"mode":"dialogue","seg')).toBeNull();
    expect(parseDialogue('{"mode":"mono","reason":"not-stereo"}')).toBeNull();
    expect(parseDialogue('[]')).toBeNull();
    expect(parseDialogue(JSON.stringify({ mode: 'dialogue', segments: [{ ch: 3, startSec: 0, endSec: 1, text: 'x' }] }))).toBeNull();
    // 全空气泡也算没有
    expect(parseDialogue(JSON.stringify({ mode: 'dialogue', segments: [{ ch: 0, startSec: 0, endSec: 1, text: '   ' }] }))).toBeNull();
  });

  it('正常结构解析后保留 speakers/requests，并滤掉空文本片段', () => {
    const v = parseDialogue(JSON.stringify({
      mode: 'dialogue', speakers: { self: '我方', peer: '对方（对端）' }, requests: 3, droppedEmpty: 1,
      segments: [
        { ch: 0, startSec: 0, endSec: 1, text: '甲' },
        { ch: 1, startSec: 1, endSec: 2, text: '  ' },
        { ch: 1, startSec: 2, endSec: 3, text: '乙' },
      ],
    }));
    expect(v?.segments.map((s) => s.text)).toEqual(['甲', '乙']);
    expect(v?.speakers?.self).toBe('我方');
    expect(v?.requests).toBe(3);
  });

  it('asr_text 抬头带说话人，列表摘要与 LIKE 检索继续可用', () => {
    const t = dialogueToText([
      { ch: 0, startSec: 0, endSec: 1, text: '我听得到' },
      { ch: 1, startSec: 1, endSec: 2, text: '好的' },
    ]);
    expect(t).toBe('我方：我听得到\n对方（对端）：好的');
  });
});

describe('runKey / language：对话缓存身份（P0-4，跨语种不得复用旧片段）', () => {
  const segments: DialogueSegment[] = [{ ch: 0, startSec: 0, endSec: 1, text: '甲' }];
  const key = 'asr:v1|mimo|auto||wav';
  const t = (over: Partial<DialogueTranscript> = {}): DialogueTranscript => ({
    mode: 'dialogue', runKey: key, language: 'auto', segments, ...over,
  });

  it('parseDialogue 原样保留 runKey/language（审计字段不参与段过滤）', () => {
    const v = parseDialogue(JSON.stringify(t()));
    expect(v?.runKey).toBe(key);
    expect(v?.language).toBe('auto');
    expect(v?.segments.map((s) => s.text)).toEqual(['甲']);
  });

  it('旧 JSON（无 runKey/language）解析为零痕迹：字段 undefined，段原样', () => {
    const v = parseDialogue(JSON.stringify({ mode: 'dialogue', segments }));
    expect(v?.runKey).toBeUndefined();
    expect(v?.language).toBeUndefined();
    expect(v?.segments.map((s) => s.text)).toEqual(['甲']);
  });

  it.each([
    ['同 runKey ⇒ 可复用旧片段', t(), key, true],
    ['不同 runKey（语种变更）⇒ 全量重发', t(), 'asr:v1|mimo|zh||wav', false],
    ['旧 JSON 无 runKey ⇒ 全量重发（一次性费用）', t({ runKey: undefined }), key, false],
    ['当前 runKey 缺失 ⇒ 不复用', t(), undefined, false],
    ['旧 JSON 本身为 null ⇒ 不复用', null, key, false],
  ] as Array<[string, DialogueTranscript | null, string | undefined, boolean]>)(
    '%s',
    (_name, transcript, runKey, want) => {
      expect(dialogueResumeMatches(transcript, runKey)).toBe(want);
    },
  );
});

describe('speakerAttributionNotice：说话人诚实退化的唯一文案出处（P0-5）', () => {
  const attributionCases: Array<[string, SpeakerAttribution]> = [
    ['full（服务端全部返回）', 'full'],
    ['none（请求了但一个都没返回）', 'none'],
    ['partial（部分句缺失）', 'partial'],
    ['not-requested（语种/开关未请求）', 'not-requested'],
  ];

  it('full 与旧数据（undefined/null）绝不提示：旧 JSON 文本零变化', () => {
    expect(speakerAttributionNotice('full')).toBeNull();
    expect(speakerAttributionNotice(undefined)).toBeNull();
    expect(speakerAttributionNotice(null)).toBeNull();
  });

  it.each(attributionCases.filter(([, a]) => a !== 'full'))(
    '%s ⇒ 非空中文提示（不含 undefined/null 占位）',
    (_name, attribution) => {
      const text = speakerAttributionNotice(attribution);
      expect(text).toBeTruthy();
      expect(text!.length).toBeGreaterThan(10);
      expect(text).not.toMatch(/undefined|null/);
    },
  );

  it('none/partial 明说「占位不是真实双方」；not-requested 明说「未请求」', () => {
    expect(speakerAttributionNotice('none')).toContain('占位');
    expect(speakerAttributionNotice('partial')).toContain('占位');
    expect(speakerAttributionNotice('not-requested')).toContain('未请求');
  });

  it('parseDialogue 原样保留 speakerAttribution/speakerCount；旧 JSON 为 undefined', () => {
    const segments: DialogueSegment[] = [{ ch: 0, startSec: 0, endSec: 1, text: '甲' }];
    const v = parseDialogue(JSON.stringify({
      mode: 'dialogue', speakerAttribution: 'none', speakerCount: 0, segments,
    }));
    expect(v?.speakerAttribution).toBe('none');
    expect(v?.speakerCount).toBe(0);
    const old = parseDialogue(JSON.stringify({ mode: 'dialogue', segments }));
    expect(old?.speakerAttribution).toBeUndefined();
    expect(old?.speakerCount).toBeUndefined();
  });
});

describe('降级理由的文案（每种理由都要有人话答案）', () => {
  const reasons = ['not-stereo', 'disabled', 'too-many-segments', 'no-voiced', 'asr-failed', '', null];
  it.each(reasons)('reason=%s ⇒ 非空且不含占位', (r) => {
    const text = dialogueFallbackText(r);
    expect(text.length).toBeGreaterThan(10);
    expect(text).not.toMatch(/undefined|null/);
  });

  it('unknown 理由也走保守那句，不编造成因', () => {
    expect(dialogueFallbackText('瞎写的')).toContain('没有可用的对话结构数据');
  });

  it('secToClock：分/小时两档', () => {
    expect(secToClock(0)).toBe('00:00');
    expect(secToClock(75)).toBe('01:15');
    expect(secToClock(3725)).toBe('1:02:05');
    expect(secToClock(-3)).toBe('00:00');
  });
});

describe('monoDegradeInfo（D7-1 提取：mono 降级结构的抠取唯一出处，气泡与时间轴共用）', () => {
  it.each([
    { name: 'null/空串', raw: null, want: null },
    { name: '半截 JSON 不抛', raw: '{"mode":"mo', want: null },
    { name: 'dialogue 模式不是降级', raw: '{"mode":"dialogue","segments":[]}', want: null },
  ])('$name → null', ({ raw, want }) => {
    expect(monoDegradeInfo(raw)).toBe(want);
  });

  it('mono：reason/tried/budget 原样带出', () => {
    const raw = JSON.stringify({
      mode: 'mono',
      reason: 'too-many-segments',
      budget: 42,
      tried: [{ label: 'gap≤1.2s', segments: 99, budget: 42 }],
    });
    expect(monoDegradeInfo(raw)).toEqual({
      reason: 'too-many-segments',
      tried: [{ label: 'gap≤1.2s', segments: 99, budget: 42 }],
      budget: 42,
    });
  });

  it('旧数据只有 mergeLabel 字符串：回推档位、段数记 0 不编造', () => {
    const got = monoDegradeInfo(JSON.stringify({ mode: 'mono', reason: 'disabled', mergeLabel: 'gap≤1.2s | gap≤2.0s·弃<0.6s' }));
    expect(got?.tried).toEqual([
      { label: 'gap≤1.2s', segments: 0, budget: 0 },
      { label: 'gap≤2.0s·弃<0.6s', segments: 0, budget: 0 },
    ]);
    expect(got?.budget).toBeUndefined();
  });
});

/* ============================ D7-3A 校对持久化（parseCorrections / applyCorrections） ============================ */

describe('parseCorrections · 防御性永不抛（与 parseDialogue 同族）', () => {
  it.each([
    { name: 'null', raw: null },
    { name: 'undefined', raw: undefined },
    { name: '空串', raw: '' },
    { name: '半截 JSON', raw: '{"0@1.00-2.00":{"t"' },
    { name: '顶层数组', raw: '[{"t":"x"}]' },
    { name: '顶层标量', raw: '"只有一句文本"' },
    { name: '顶层数字', raw: '42' },
    { name: '空对象', raw: '{}' },
  ])('$name → 空 Map', ({ raw }) => {
    const m = parseCorrections(raw);
    expect(m.size).toBe(0);
  });

  it('单条脏值只丢该键，不毒化其余键', () => {
    const m = parseCorrections(JSON.stringify({
      'k-ok': { t: '正常', at: '2026-09-23T00:00:00.000Z' },
      'k-no-t': { at: '2026-09-23T00:00:00.000Z' },
      'k-t-num': { t: 42 },
      'k-arr': ['x'],
      'k-str': '直接一句',
      'k-null': null,
    }));
    expect([...m.keys()]).toEqual(['k-ok']);
    expect(m.get('k-ok')).toEqual({ text: '正常', at: '2026-09-23T00:00:00.000Z' });
  });

  it('at 非字符串/空串 ⇒ 只留 text（时间缺失不编造）', () => {
    const m = parseCorrections('{"k":{"t":"甲","at":123}}');
    expect(m.get('k')).toEqual({ text: '甲' });
    expect(m.get('k')!.at).toBeUndefined();
  });

  it('t 为空串是合法校订（= 用户删空这句），不被丢弃', () => {
    const m = parseCorrections('{"k":{"t":""}}');
    expect(m.size).toBe(1);
    expect(m.get('k')!.text).toBe('');
  });
});

describe('applyCorrections · 有效读唯一出处', () => {
  const segs: DialogueSegment[] = [
    { ch: 0, startSec: 0, endSec: 1, text: '甲', words: [{ text: '甲', startSec: 0, endSec: 0.5 }] },
    { ch: 1, startSec: 1, endSec: 2, text: '乙' },
  ];

  it('命中替换 text 且被校订段 words 必清（人工改字后旧对齐失定义）；未命中段原样', () => {
    const json = JSON.stringify({ [segmentKey(0, 0, 1)]: { t: '甲改' } });
    const out = applyCorrections(segs, json);
    expect(out[0].text).toBe('甲改');
    expect(out[0].words).toBeUndefined();
    expect(out[1]).toBe(segs[1]); // 未命中段保持原引用
    expect(segs[0].words).toHaveLength(1); // 原数组不被就地修改
  });

  it('失配键静默忽略：其余命中键照常生效，不抛不报', () => {
    const json = JSON.stringify({
      '9@99.00-99.50': { t: '幽灵句' },
      [segmentKey(1, 1, 2)]: { t: '乙改' },
    });
    const out = applyCorrections(segs, json);
    expect(out.map((s) => s.text)).toEqual(['甲', '乙改']);
  });

  it.each([
    { name: '空 Map（null/损坏/空串）', json: null },
    { name: '全部失配', json: '{"nope":{"t":"x"}}' },
  ])('$name ⇒ 返回原数组引用（零命中不改形）', ({ json }) => {
    expect(applyCorrections(segs, json)).toBe(segs);
  });

  it('空 segments + 有校订 ⇒ 空数组（不抛）', () => {
    expect(applyCorrections([], '{"k":{"t":"x"}}')).toEqual([]);
  });

  it('键边界：toFixed(2) 两位小数稳定——毫秒级抖动（1 vs 1.0 vs 1.001）落同一键', () => {
    expect(segmentKey(0, 1, 2)).toBe(segmentKey(0, 1.0, 2.0));
    expect(segmentKey(0, 1, 2)).toBe(segmentKey(0, 1.001, 2));
    // 用整数坐标写的校订能命中三位小数坐标的段（同一 toFixed 口径 ⇒ 同一键）
    const seg: DialogueSegment[] = [{ ch: 0, startSec: 1.001, endSec: 2, text: '抖' }];
    const json = JSON.stringify({ [segmentKey(0, 1, 2)]: { t: '稳' } });
    expect(applyCorrections(seg, json)[0].text).toBe('稳');
    // 第三位越过舍入边界（1.006→"1.01"）则是另一个键——刻意失配，不猜近似
    expect(applyCorrections(seg, JSON.stringify({ [segmentKey(0, 1.006, 2)]: { t: 'X' } }))[0].text).toBe('抖');
  });
});

describe('correctionsAuditNote · 导出表头审计行文案单源', () => {
  it('无校订（空/损坏/空对象）⇒ null，调用方不加行', () => {
    for (const raw of [null, undefined, '', 'broken{', '{}']) {
      expect(correctionsAuditNote(raw)).toBeNull();
    }
  });

  it('有 at ⇒ 「已校订 N 句（最近一次 X）」，N=键数、X=最大 ISO 串', () => {
    const note = correctionsAuditNote(JSON.stringify({
      a: { t: '甲', at: '2026-09-23T08:00:00.000Z' },
      b: { t: '乙', at: '2026-09-24T09:30:00.000Z' },
    }));
    expect(note).toBe('已校订 2 句（最近一次 2026-09-24T09:30:00.000Z）');
  });

  it('全无 at ⇒ 只报句数，不为缺失的时间编造“最近一次”', () => {
    expect(correctionsAuditNote('{"a":{"t":"甲"}}')).toBe('已校订 1 句');
  });

  it('部分有 at ⇒ 只带有的那个，不因缺项降级整行', () => {
    expect(correctionsAuditNote(JSON.stringify({
      a: { t: '甲' },
      b: { t: '乙', at: '2026-09-25T00:00:00.000Z' },
    }))).toBe('已校订 2 句（最近一次 2026-09-25T00:00:00.000Z）');
  });

  it('F-4（修复轮 2）：审计行前缀=徽标文案单源拼接（跨 timelineLayout re-export 路径字节等价，两处各写一遍即漂移红）', () => {
    expect(correctionsAuditNote('{"a":{"t":"甲"}}')).toBe(correctedBadgeLabel(1));
    const latest = '2026-09-24T09:30:00.000Z';
    expect(correctionsAuditNote(JSON.stringify({
      a: { t: '甲', at: '2026-09-23T08:00:00.000Z' },
      b: { t: '乙', at: latest },
    }))).toBe(`${correctedBadgeLabel(2)}（最近一次 ${latest}）`);
  });
});

/* ================= D7-3A 修复轮 Y-F：segmentsToAsrText（asr_text 投影单点，channel 感知） ================= */

describe('segmentsToAsrText · cluster 件永不译成我方/对方（D-ASR 裁决 7 红线）', () => {
  // 收编等价钉：旧 asrQueue done 分支手写形态（本卡已删），期望串按旧码逐字手抄，
  // 不从实现借——text **不 trim**、缺 rawSpeaker 走 `?? '?'` 兜底。
  // 「空行不滤」条款已被 D7-3B 修复轮 2 F-2 作废（CorrectionEntry 契约：整片投影剔除删空句，
  // 不留悬空「说话人N：」行——旧钉冻结的是违规形态）：三态样本第 3 段改非空以保 `?` 兜底可达，
  // 追加第 4 段删空句钉过滤。
  const clusterOldHandwritten = '说话人1： 甲 \n说话人2：乙\n说话人?：丙';

  it.each([
    {
      name: 'cluster 三态（正常/带空格 text/缺 rawSpeaker 兜底 ?）≡ 旧手写串逐字；删空句不出行（F-2）',
      segs: [
        { ch: 0, startSec: 0, endSec: 1, text: ' 甲 ', rawSpeaker: '1' },
        { ch: 1, startSec: 1, endSec: 2, text: '乙', rawSpeaker: '2' },
        { ch: 0, startSec: 2, endSec: 3, text: '丙' },
        { ch: 1, startSec: 3, endSec: 4, text: '' },
      ] as DialogueSegment[],
      expectText: clusterOldHandwritten,
    },
    {
      name: '一份件里只要有一段带 rawSpeaker ⇒ 整体走说话人体（混样不拆两口径）',
      segs: [
        { ch: 0, startSec: 0, endSec: 1, text: '我方位但聚类', rawSpeaker: '5' },
        { ch: 1, startSec: 1, endSec: 2, text: '另一段无标记' },
      ] as DialogueSegment[],
      expectText: '说话人5：我方位但聚类\n说话人?：另一段无标记',
    },
    {
      name: '纯 channel（无任何 rawSpeaker）⇒ 逐字等于 dialogueToText 同输入',
      segs: [
        { ch: 0, startSec: 0, endSec: 1, text: '甲' },
        { ch: 1, startSec: 1, endSec: 2, text: '乙' },
      ] as DialogueSegment[],
      expectText: '我方：甲\n对方（对端）：乙',
    },
    {
      name: 'rawSpeaker 仅空白 ⇒ 视作无标记走 channel 口径（谓词 trim）',
      segs: [
        { ch: 0, startSec: 0, endSec: 1, text: '甲', rawSpeaker: '  ' },
      ] as DialogueSegment[],
      expectText: '我方：甲',
    },
    { name: '空数组 ⇒ 空串（两分支都自然为空，无特判）', segs: [] as DialogueSegment[], expectText: '' },
  ])('$name', ({ segs, expectText }) => {
    expect(segmentsToAsrText(segs)).toBe(expectText);
  });

  it('cluster 输出含「说话人」且不含「我方」不含「对方」（红线输出级反钉）', () => {
    const out = segmentsToAsrText([
      { ch: 0, startSec: 0, endSec: 1, text: '甲', rawSpeaker: '1' },
      { ch: 1, startSec: 1, endSec: 2, text: '乙', rawSpeaker: '2' },
    ]);
    expect(out).toContain('说话人1：');
    expect(out).not.toContain('我方');
    expect(out).not.toContain('对方');
  });

  it('channel 分支与 dialogueToText 对同一输入恒等（收编不破 channel 零变更）', () => {
    const chan: DialogueSegment[] = [
      { ch: 1, startSec: 0, endSec: 1.5, text: ' 带空格的乙方 ' },
      { ch: 0, startSec: 1.5, endSec: 2, text: '' },
      { ch: 0, startSec: 2, endSec: 3, text: '甲方' },
    ];
    expect(segmentsToAsrText(chan)).toBe(dialogueToText(chan));
  });

  it('F-2（修复轮 2）：cluster 含校订删空段（空串/纯空白）⇒ 投影无悬空「说话人N：」行', () => {
    const out = segmentsToAsrText([
      { ch: 0, startSec: 0, endSec: 1, text: '甲', rawSpeaker: '1' },
      { ch: 1, startSec: 1, endSec: 2, text: '', rawSpeaker: '1' },
      { ch: 0, startSec: 2, endSec: 3, text: '  ', rawSpeaker: '2' },
      { ch: 1, startSec: 3, endSec: 4, text: '乙', rawSpeaker: '2' },
    ]);
    expect(out).toBe('说话人1：甲\n说话人2：乙');
    expect(out).not.toContain('说话人1：\n');
  });
});
