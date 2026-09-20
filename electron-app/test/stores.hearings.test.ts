/**
 * 收尾卡 §2-C④：stores/hearings 零 IO 纯函数表驱动测试。
 * 形状与语义钉迁移前 App.vue :535-541（formatHearingTime）/ :570-573（docFileName）/
 * :617-622（normalizeHearingTime）/ :625-627（hasAllHearingFields）。
 * formatHearingTime 只钉空→'-' 与非法→原样（catch 分支）；zh-CN locale 输出
 * 环境相关不钉（任务书 §4.1 / §6-5）。
 */
import { describe, it, expect } from 'vitest';
import {
  normalizeHearingTime,
  hasAllHearingFields,
  docFileName,
  formatHearingTime,
} from '../src/stores/hearings';

describe('normalizeHearingTime（T→空格 / :00 补秒 / 空串早退 / 已含秒不补）', () => {
  const cases: Array<{ name: string; input: string | null | undefined; want: string }> = [
    { name: '空串 → 空串', input: '', want: '' },
    { name: 'null → 空串', input: null, want: '' },
    { name: 'undefined → 空串', input: undefined, want: '' },
    { name: 'ISO T 分隔换空格', input: '2026-09-19T08:00', want: '2026-09-19 08:00:00' },
    { name: 'YYYY-MM-DD HH:mm 补 :00', input: '2026-09-19 08:00', want: '2026-09-19 08:00:00' },
    { name: '已含秒原样', input: '2026-09-19 08:00:30', want: '2026-09-19 08:00:30' },
    { name: 'T 分隔且已含秒只换 T', input: '2026-09-19T08:00:30', want: '2026-09-19 08:00:30' },
    { name: '非日期串原样（只换 T、不强补秒）', input: 'garbage', want: 'garbage' },
    { name: '缺分钟不补（正则不匹配）', input: '2026-09-19 08', want: '2026-09-19 08' },
    { name: '仅日期不补', input: '2026-09-19', want: '2026-09-19' },
  ];
  for (const c of cases) {
    it(c.name, () => {
      expect(normalizeHearingTime(c.input)).toBe(c.want);
    });
  }
});

describe('hasAllHearingFields（三必填齐才算全，假值即缺）', () => {
  const full = { court_name: '宣威市人民法院', case_number: '（2026）云0381民初3259号', hearing_time: '2026-09-19 08:00:00' };
  const cases: Array<{ name: string; data: typeof full | Record<string, string>; want: boolean }> = [
    { name: '三项齐 → true', data: full, want: true },
    { name: '缺 court_name → false', data: { ...full, court_name: '' }, want: false },
    { name: '缺 case_number → false', data: { ...full, case_number: '' }, want: false },
    { name: '缺 hearing_time → false', data: { ...full, hearing_time: '' }, want: false },
    { name: 'court_name null 视作缺 → false', data: { ...full, court_name: null as unknown as string }, want: false },
    { name: '多余字段不影响 → true', data: { ...full, notes: 'x' }, want: true },
  ];
  for (const c of cases) {
    it(c.name, () => {
      expect(hasAllHearingFields(c.data)).toBe(c.want);
    });
  }
});

describe('docFileName（正/反斜杠均可取尾段；空 → 空串）', () => {
  const cases: Array<{ name: string; fp: string | null | undefined; want: string }> = [
    { name: '反斜杠路径（Windows）', fp: 'D:\\downloads\\传票 (1).pdf', want: '传票 (1).pdf' },
    { name: '正斜杠路径', fp: '/data/x/传票.pdf', want: '传票.pdf' },
    { name: '混合分隔符取最后一段', fp: 'a/b\\c/d.pdf', want: 'd.pdf' },
    { name: '裸文件名原样', fp: 'solo.pdf', want: 'solo.pdf' },
    { name: '空串 → 空串', fp: '', want: '' },
    { name: 'null → 空串', fp: null, want: '' },
    { name: 'undefined → 空串', fp: undefined, want: '' },
  ];
  for (const c of cases) {
    it(c.name, () => {
      expect(docFileName(c.fp)).toBe(c.want);
    });
  }
});

describe('formatHearingTime（只钉空→\'-\'与 catch 分支原样；locale 输出不钉）', () => {
  it('空串/null/undefined → \'-\'', () => {
    expect(formatHearingTime('')).toBe('-');
    expect(formatHearingTime(null)).toBe('-');
    expect(formatHearingTime(undefined)).toBe('-');
  });

  it('转换即抛的非法输入走 catch 原样返回（Symbol 隐式转数字必抛 TypeError）', () => {
    const weird = Symbol('not-a-date') as unknown as string;
    expect(formatHearingTime(weird)).toBe(weird);
  });

  it('抛错对象输入同样原样返回（Date 构造读 Symbol.toPrimitive 即抛）', () => {
    const boom = {
      [Symbol.toPrimitive]() {
        throw new Error('boom');
      },
    } as unknown as string;
    expect(formatHearingTime(boom)).toBe(boom);
  });
});
