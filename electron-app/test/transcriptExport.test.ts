import { describe, it, expect } from 'vitest';
import {
  secToHms,
  msToSrtTime,
  toTranscriptLines,
  buildLinedTranscript,
  buildSrt,
} from '../src/callAudio/transcriptExport';
import type { DialogueSegment } from '../src/callAudio/dialogue';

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
