import { describe, it, expect } from 'vitest';
import {
  secToHms,
  msToSrtTime,
  toTranscriptLines,
  buildLinedTranscript,
  buildSrt,
  buildSrtArtifact,
  hasClusterSegments,
  speakerLabelOfSegment,
  clusterLabelForCh,
  speakerViewLabels,
  CLUSTER_HEADER_NOTE,
} from '../src/callAudio/transcriptExport';
import type { DialogueSegment } from '../src/callAudio/dialogue';
import { speakerAttributionNotice } from '../src/callAudio/dialogue';

describe('secToHms', () => {
  it.each([
    [0, '00:00:00'],
    [9, '00:00:09'],
    [61, '00:01:01'],
    [3661, '01:01:01'],
    [-5, '00:00:00'],
  ])('%s → %s', (input, out) => {
    expect(secToHms(input)).toBe(out);
  });
});

describe('msToSrtTime', () => {
  it('格式 HH:MM:SS,mmm', () => {
    expect(msToSrtTime(3661500)).toBe('01:01:01,500');
    expect(msToSrtTime(0)).toBe('00:00:00,000');
  });
});

const segs: DialogueSegment[] = [
  { ch: 1, startSec: 3, endSec: 9.2, text: '请问是李律师吗？' },
  { ch: 0, startSec: 0, endSec: 3, text: '喂你好。' },
];

describe('toTranscriptLines', () => {
  it('排序、编号、说话人标签', () => {
    const lines = toTranscriptLines(segs);
    expect(lines.map((l) => [l.no, l.ch, l.speaker, l.text])).toEqual([
      [1, 0, '我方', '喂你好。'],
      [2, 1, '对方（对端）', '请问是李律师吗？'],
    ]);
  });

  it('空文本不建行', () => {
    expect(toTranscriptLines([{ ch: 0, startSec: 0, endSec: 1, text: ' ' }])).toEqual([]);
  });
});

describe('buildLinedTranscript', () => {
  const header = {
    caseNumber: '（2026）云0381民初3259号',
    peerNumber: '13800000000',
    callStartText: '2026-09-21 08:29:10',
    callDurationText: '4分30秒',
    fileName: 'a.wav',
    fileDurationText: '3:58',
  };

  it('含表头、分隔线与行式正文（tab 分隔、行号 4 位）', () => {
    const { text } = buildLinedTranscript(segs, { header });
    const lines = text.split('\n');
    expect(lines[0]).toBe('通话录音转写');
    expect(lines[1]).toBe('案号：（2026）云0381民初3259号');
    expect(lines.some((l) => l.includes('通话开始'))).toBe(true);
    expect(lines.some((l) => l.includes('录音位置'))).toBe(true);
    const body = lines.filter((l) => /^\d{4}\t/.test(l));
    expect(body[0]).toBe('0001\t[00:00:00-00:00:03]\t我方：喂你好。');
    expect(body[1]).toBe('0002\t[00:00:03-00:00:09]\t对方（对端）：请问是李律师吗？');
  });

  it('空表头字段自动跳过', () => {
    const { text } = buildLinedTranscript(segs, { header: {} });
    expect(text.includes('案号')).toBe(false);
    expect(text.includes('录音位置')).toBe(true);
  });
});

describe('buildSrt', () => {
  it('SRT 结构：序号 + 时间轴 + 文本', () => {
    const srt = buildSrt(segs);
    const blocks = srt.trim().split('\n\n');
    expect(blocks.length).toBe(2);
    expect(blocks[0].split('\n')).toEqual([
      '1',
      '00:00:00,000 --> 00:00:03,000',
      '我方：喂你好。',
    ]);
  });

  it('零时长字幕补 200ms', () => {
    const srt = buildSrt([{ ch: 0, startSec: 1, endSec: 1, text: '啊' }]);
    expect(srt).toContain('00:00:01,000 --> 00:00:01,200');
  });
});

describe('buildSrtArtifact（D7-4A：SRT 落盘产物 + 空产物守卫单一收口，零 IO）', () => {
  it.each([
    ['零分段', []],
    ['全空文本（校订删空句的产物形态：toTranscriptLines 不建行 ⇒ 只剩 join 换行残留）', [
      { ch: 0, startSec: 0, endSec: 1, text: '  ' },
      { ch: 1, startSec: 1, endSec: 2, text: '' },
    ]],
  ])('%s ⇒ null（调用方据此拒写空文件、回既有诚实错误文案）', (_name, segments) => {
    expect(buildSrtArtifact(segments as DialogueSegment[])).toBeNull();
  });

  it('非空 ⇒ 与 buildSrt 逐字节相等（守卫只判空、不改内容；BOM 归落盘方不加）', () => {
    expect(buildSrtArtifact(segs)).toBe(buildSrt(segs));
    expect(buildSrtArtifact(clusterSegs)).toBe(buildSrt(clusterSegs));
  });

  it('产物形状：trim 非空、以换行结尾、块数=行数、块首为连续序号', () => {
    const srt = buildSrtArtifact(segs);
    expect(srt).not.toBeNull();
    expect((srt as string).trim().length).toBeGreaterThan(0);
    expect((srt as string).endsWith('\n')).toBe(true);
    const blocks = (srt as string).trim().split('\n\n');
    expect(blocks).toHaveLength(2);
    expect(blocks.map((b) => b.split('\n')[0])).toEqual(['1', '2']);
  });

  it('混合空/非空 ⇒ 只含有效行且序号连续（继承 toTranscriptLines 空句过滤，不留空块）', () => {
    const mixed: DialogueSegment[] = [
      { ch: 0, startSec: 0, endSec: 1, text: '甲' },
      { ch: 1, startSec: 1, endSec: 2, text: '' },
      { ch: 1, startSec: 2, endSec: 3, text: '乙' },
    ];
    const srt = buildSrtArtifact(mixed) as string;
    const blocks = srt.trim().split('\n\n');
    expect(blocks.map((b) => b.split('\n')[0])).toEqual(['1', '2']);
    expect(srt).toContain('我方：甲');
    expect(srt).toContain('对方（对端）：乙');
  });
});

/* ===================== 聚类说话人命名（D-ASR 裁决 7：数据面红线 → 呈现/导出面） ===================== */

/** 豆包单声道聚类件：ch 只是首现序展示槽位，rawSpeaker 才是模型给的聚类号 */
const clusterSegs: DialogueSegment[] = [
  { ch: 0, startSec: 0, endSec: 3, text: '喂你好。', rawSpeaker: '0' },
  { ch: 1, startSec: 3, endSec: 9, text: '您好，这里是法院。', rawSpeaker: '1' },
  { ch: 1, startSec: 9.2, endSec: 12, text: '请问是李律师吗？', rawSpeaker: '1' },
];

describe('hasClusterSegments', () => {
  it.each([
    ['无 rawSpeaker 字段（MiMo 分轨/立体声件）', [{ ch: 0 as const, startSec: 0, endSec: 1, text: 'a' }], false],
    ['空串聚类号视为无（异常数据回落旧口径，不造新语义）', [{ ch: 0 as const, startSec: 0, endSec: 1, text: 'a', rawSpeaker: '  ' }], false],
    ['出现聚类号即 cluster 件', clusterSegs, true],
    ['空片段集', [], false],
  ])('%s → %s', (_name, segments, expected) => {
    expect(hasClusterSegments(segments as DialogueSegment[])).toBe(expected);
  });
});

describe('speakerLabelOfSegment（导出行标签）', () => {
  it.each([
    ['聚类号 0', { ch: 0 as const, rawSpeaker: '0' }, '说话人0'],
    ['聚类号 1', { ch: 1 as const, rawSpeaker: '1' }, '说话人1'],
    ['聚类号带空白也 trim', { ch: 1 as const, rawSpeaker: ' 2 ' }, '说话人2'],
    ['无聚类号 ch0 → 物理声道语义不变', { ch: 0 as const, rawSpeaker: undefined }, '我方'],
    ['无聚类号 ch1 → 物理声道语义不变', { ch: 1 as const, rawSpeaker: undefined }, '对方（对端）'],
    ['空串聚类号（异常）→ 按无处理，回落物理语义', { ch: 0 as const, rawSpeaker: '' }, '我方'],
  ])('%s → %s', (_name, seg, expected) => {
    expect(speakerLabelOfSegment(seg)).toBe(expected);
  });
});

describe('clusterLabelForCh（气泡面命名，UI 与导出同口径 + 身份注记）', () => {
  it('槽位仅含一个聚类号 → 说话人N（身份待确认）', () => {
    expect(clusterLabelForCh(clusterSegs, 0)).toBe('说话人0（身份待确认）');
    expect(clusterLabelForCh(clusterSegs, 1)).toBe('说话人1（身份待确认）');
  });
  it('≥3 簇并进同一槽（首现序 ch1 混装聚类号 1/2）→ 泛称，不挑一个谎称单人', () => {
    const mixed: DialogueSegment[] = [
      { ch: 0, startSec: 0, endSec: 1, text: 'a', rawSpeaker: '0' },
      { ch: 1, startSec: 1, endSec: 2, text: 'b', rawSpeaker: '1' },
      { ch: 1, startSec: 2, endSec: 3, text: 'c', rawSpeaker: '2' },
    ];
    expect(clusterLabelForCh(mixed, 1)).toBe('多个说话人（身份待确认）');
  });
  it('聚类件里某槽位拿不到有效聚类号（异常）→ 泛称，**不**回落我方/对方', () => {
    const onlyCh0: DialogueSegment[] = [{ ch: 0, startSec: 0, endSec: 1, text: 'a', rawSpeaker: '0' }];
    expect(clusterLabelForCh(onlyCh0, 1)).toBe('说话人（身份待确认）');
  });
});

describe('聚类件的导出面红线', () => {
  it('导出行严禁「我方/对方」：说话人列一律「说话人N」', () => {
    const lines = toTranscriptLines(clusterSegs);
    expect(lines.map((l) => l.speaker)).toEqual(['说话人0', '说话人1', '说话人1']);
    const body = buildLinedTranscript(clusterSegs, { header: {} }).text
      .split('\n')
      .filter((l) => /^\d{4}\t/.test(l));
    for (const line of body) {
      expect(line).not.toContain('我方');
      // 「对方（对端）」是标签；表头「对方号码」是话单字段，不在红线射程（只钉正文行）
      expect(line).not.toContain('对方（对端）');
    }
  });

  it('表头追加聚类身份说明（仅聚类件；纯声道件不带）', () => {
    const { text } = buildLinedTranscript(clusterSegs, { header: { caseNumber: '（2026）云0381民初1号' } });
    expect(text).toContain(CLUSTER_HEADER_NOTE);
    expect(text.indexOf(CLUSTER_HEADER_NOTE)).toBeLessThan(text.indexOf('0001\t'));
    expect(buildLinedTranscript(segs, { header: {} }).text).not.toContain(CLUSTER_HEADER_NOTE);
  });

  it('SRT 同样走聚类命名（同一出处 toTranscriptLines，字幕不留我方）', () => {
    const srt = buildSrt(clusterSegs);
    expect(srt).toContain('说话人0：喂你好。');
    expect(srt).not.toContain('我方');
  });
});

describe('speakerViewLabels（D7-1：气泡图例与时间轴共用的标签单一出处）', () => {
  const stereo: DialogueSegment[] = [
    { ch: 0, startSec: 0, endSec: 1, text: 'a' },
    { ch: 1, startSec: 1, endSec: 2, text: 'b' },
  ];
  const cluster: DialogueSegment[] = [
    { ch: 0, startSec: 0, endSec: 1, text: 'a', rawSpeaker: '3' },
    { ch: 1, startSec: 1, endSec: 2, text: 'b', rawSpeaker: '7' },
  ];
  const clusterSameId: DialogueSegment[] = [
    { ch: 0, startSec: 0, endSec: 1, text: 'a', rawSpeaker: '1' },
    { ch: 1, startSec: 1, endSec: 2, text: 'b', rawSpeaker: '2' },
  ];
  const clusterMixedSlot: DialogueSegment[] = [
    { ch: 0, startSec: 0, endSec: 1, text: 'a', rawSpeaker: '1' },
    { ch: 0, startSec: 2, endSec: 3, text: 'b', rawSpeaker: '2' },
    { ch: 1, startSec: 4, endSec: 5, text: 'c', rawSpeaker: '3' },
  ];

  it.each([
    { name: '物理声道件', segs: stereo, isCluster: false, self: '我方', peer: '对方（对端）', selfNote: '采自左声道', peerNote: '采自右声道' },
    { name: '聚类件（异号异槽）', segs: cluster, isCluster: true, self: '说话人3（身份待确认）', peer: '说话人7（身份待确认）', selfNote: '单声道聚类·分不出谁是谁', peerNote: '单声道聚类·分不出谁是谁' },
    { name: '聚类件（同号同槽位各自单值）', segs: clusterSameId, isCluster: true, self: '说话人1（身份待确认）', peer: '说话人2（身份待确认）', selfNote: '单声道聚类·分不出谁是谁', peerNote: '单声道聚类·分不出谁是谁' },
    { name: '一个槽位混多簇 → 多个说话人，不挑一个谎报', segs: clusterMixedSlot, isCluster: true, self: '多个说话人（身份待确认）', peer: '说话人3（身份待确认）', selfNote: '单声道聚类·分不出谁是谁', peerNote: '单声道聚类·分不出谁是谁' },
  ])('$name', ({ segs, isCluster, self, peer, selfNote, peerNote }) => {
    expect(speakerViewLabels(segs)).toEqual({ isCluster, self, peer, selfNote, peerNote });
  });

  it('聚类件两态标签绝不出现「我方/对方」（时间轴与气泡同红的出处级保证）', () => {
    const l = speakerViewLabels(cluster);
    expect(`${l.self}${l.peer}`).not.toContain('我方');
    expect(`${l.self}${l.peer}`).not.toContain('对方');
  });
});

describe('correctionsNote 表头审计行（D7-3A：导出卷宗面自带校订记录）', () => {
  const segs: DialogueSegment[] = [{ ch: 0, startSec: 0, endSec: 1, text: '甲' }];

  it('提供 ⇒ 出现在表头（时间语义说明之前）；正文行号不受影响', () => {
    const { text, lines } = buildLinedTranscript(segs, {
      header: { correctionsNote: '已校订 2 句（最近一次 2026-09-24T09:30:00.000Z）' },
    });
    expect(text).toContain('已校订 2 句（最近一次 2026-09-24T09:30:00.000Z）');
    expect(text.indexOf('已校订')).toBeLessThan(text.indexOf('说明：下列时间为'));
    expect(lines).toHaveLength(1);
  });

  // Y-10（修复轮）：用例名承诺「逐字节一致」，断言必须给到严格字符串相等；
  // not.toContain 只挡关键字、挡不住多塞空行/空白差异（Y-7 报告纪律同源教训）。
  it('缺省/空串 ⇒ 零痕迹：与不传 header 字段版严格逐字节相等', () => {
    const without = buildLinedTranscript(segs, { header: {} });
    const withEmpty = buildLinedTranscript(segs, { header: { correctionsNote: '' } });
    expect(withEmpty.text).toBe(without.text);
    expect(withEmpty.text).not.toContain('已校订');
    expect(withEmpty.lines).toEqual(without.lines);
  });
});

/* ================= P0-5（2026-11-26）：说话人归属提示（txt 表头加、SRT 不动） ================= */

describe('speakerAttribution 导出提示（文案唯一出处=dialogue.speakerAttributionNotice）', () => {
  const voiceSegs: DialogueSegment[] = [{ ch: 0, startSec: 0, endSec: 3, text: '甲' }];

  it.each(['none', 'partial', 'not-requested'] as const)(
    '%s ⇒ txt 表头追加同一提示，位于正文之前',
    (attribution) => {
      const note = speakerAttributionNotice(attribution);
      expect(note).toBeTruthy();
      const { text } = buildLinedTranscript(voiceSegs, { header: { speakerAttribution: attribution } });
      expect(text).toContain(note as string);
      expect(text.indexOf(note as string)).toBeLessThan(text.indexOf('0001\t'));
    },
  );

  it('full / 缺省 / 旧 JSON（undefined）⇒ 零痕迹：与不传字段逐字节相等', () => {
    const base = buildLinedTranscript(voiceSegs, { header: {} }).text;
    expect(buildLinedTranscript(voiceSegs, { header: { speakerAttribution: 'full' } }).text).toBe(base);
    expect(buildLinedTranscript(voiceSegs, { header: { speakerAttribution: undefined } }).text).toBe(base);
    expect(base).not.toContain('占位');
    expect(base).not.toContain('未请求说话人');
  });

  it('SRT 不变：字幕格式无表头，不掺说话人归属提示', () => {
    const srt = buildSrt(voiceSegs);
    expect(srt).toContain('我方：甲');
    expect(srt).not.toContain('占位');
    expect(srt).not.toContain('未请求说话人');
    expect(buildSrtArtifact(voiceSegs)).toBe(srt);
  });
});
