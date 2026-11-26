/**
 * T15c · rendererUtil/format（审计 §2.3#15 点名手抄口径收编）表驱动测试。
 * 语义钉 = 被收编原点的既有行为；本测试防后续卡片顺手"修正"展示口径。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatDateTime,
  formatDateDay,
  formatLocaleDateTime,
  formatChatTime,
  formatFileSizeKb,
  formatElapsedMmSs,
  formatMb,
  ASR_SKIPPED_HINT,
  asrErrorDisplay,
} from '../src/rendererUtil/format';

const local = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) =>
  new Date(y, mo - 1, d, h, mi, s).getTime();

describe('rendererUtil/format · formatDateTime（原 CallRecordingsPage.fmtMs）', () => {
  it.each([
    [null, '—'],
    [undefined, '—'],
    [0, '—'],
  ])('空值 %s → %s', (input, expected) => {
    expect(formatDateTime(input as number | null | undefined)).toBe(expected);
  });

  it('本地时区固定格式 YYYY-MM-DD HH:mm:ss', () => {
    expect(formatDateTime(local(2026, 1, 2, 3, 4, 5))).toBe('2026-01-02 03:04:05');
    expect(formatDateTime(local(2026, 12, 31, 23, 59, 59))).toBe('2026-12-31 23:59:59');
  });
});

describe('rendererUtil/format · formatLocaleDateTime（原 App.formatTime）', () => {
  it('空值回 "-"；有值走 toLocaleString', () => {
    expect(formatLocaleDateTime(null)).toBe('-');
    expect(formatLocaleDateTime('')).toBe('-');
    const ms = local(2026, 9, 18, 10, 0, 0);
    expect(formatLocaleDateTime(ms)).toBe(new Date(ms).toLocaleString());
  });
});

describe('rendererUtil/format · formatChatTime（原 App.formatSmsTime）', () => {
  afterEach(() => vi.useRealTimers());

  it('空值回空串', () => {
    expect(formatChatTime(null)).toBe('');
    expect(formatChatTime(0)).toBe('');
  });

  it('今天 → HH:mm（24 小时制）', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 8, 18, 14, 25, 0));
    expect(formatChatTime(local(2026, 9, 18, 9, 5, 0))).toBe('09:05');
  });

  it('跨天 → M/D', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 8, 18, 14, 0, 0));
    expect(formatChatTime(local(2026, 9, 3, 8, 0, 0))).toBe(
      new Date(2026, 8, 3).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' }),
    );
  });
});

describe('rendererUtil/format · formatFileSizeKb（③b formatDocSize 口径上收；App 两处内联并入）', () => {
  it.each([
    [1024, '1.0 KB'],
    [1536, '1.5 KB'],
    [0, '0.0 KB'],
    [null, '—'],
    [undefined, '—'],
    [Number.NaN, '—'],
  ])('%s → %s', (input, expected) => {
    expect(formatFileSizeKb(input as number | null | undefined)).toBe(expected);
  });

  it('documentsDisplay.formatDocSize 是其纯转发（单一出处，防双抄复活）', async () => {
    const { formatDocSize } = await import('../src/components/documentsDisplay');
    expect(formatDocSize(1024)).toBe('1.0 KB');
    expect(formatDocSize(null)).toBe('—');
  });

  it('documentsDisplay.formatDocTime 是 formatLocaleDateTime 的纯转发', async () => {
    const { formatDocTime } = await import('../src/components/documentsDisplay');
    const ms = local(2026, 9, 18, 10, 0, 0);
    expect(formatDocTime(ms)).toBe(formatLocaleDateTime(ms));
    expect(formatDocTime('')).toBe('-');
  });
});

describe('rendererUtil/format · formatElapsedMmSs（原 Page/HomeCard 逐字同两份）', () => {
  it.each([
    [0, 0, '00:00'],
    [1000, 66_000, '01:05'],
    [1000, 3_601_000, '60:00'], // 分钟不设上限（既有语义）
    [10_000, 5_000, '00:00'], // now < start 钳到 0
  ])('elapsed(%i, now=%i) → %s', (start, nowMs, expected) => {
    expect(formatElapsedMmSs(start, nowMs)).toBe(expected);
  });
});

describe('rendererUtil/format · formatDateDay（⑩a 统计条「今日」筛选值）', () => {
  it.each([
    [local(2026, 9, 21, 0, 0, 0), '2026-09-21'],
    [local(2026, 9, 21, 23, 59, 59), '2026-09-21'],
    [local(2026, 1, 2, 3, 4, 5), '2026-01-02'],
  ])('%s → %s（formatDateTime 同源的日期段）', (ms, expected) => {
    expect(formatDateDay(ms)).toBe(expected);
  });
});

describe('rendererUtil/format · formatMb（原 Page 有守卫 vs Settings 无守卫）', () => {
  it.each([
    [0, '0.0'],
    [1048576, '1.0'],
    [1572864, '1.5'],
    [undefined, '0.0'], // 收编取带守卫语义（Settings 侧 undefined 原为 'NaN'）
  ])('%s → %s', (input, expected) => {
    expect(formatMb(input as number | null | undefined)).toBe(expected);
  });
});

describe('rendererUtil/format · ASR_SKIPPED_HINT', () => {
  it('文案钉（Page/Workspace 共用兜底，改字即红）', () => {
    expect(ASR_SKIPPED_HINT).toBe('转写未开启或未配 key，请到「设置 → 通话录音」处理');
  });
});

/* ==================== M2（2026-11-18）：asr_error 门禁句友好化 ==================== */

describe('rendererUtil/format · asrErrorDisplay（门禁未通过 → 中文指引，单源）', () => {
  it('三种门禁原因各映射到用户可读指引，且都指「设置 → 通话录音」', () => {
    expect(asrErrorDisplay('门禁未通过：asrDisabled')).toContain('未开启');
    expect(asrErrorDisplay('门禁未通过：noConsent')).toContain('合规');
    expect(asrErrorDisplay('门禁未通过：noApiKey')).toContain('Key');
    for (const r of ['asrDisabled', 'noConsent', 'noApiKey']) {
      expect(asrErrorDisplay(`门禁未通过：${r}`)).toContain('设置 → 通话录音');
    }
  });
  it('invalidLanguageSetting（P0-5 语种校验失败）映射为中文并指设置页', () => {
    const t = asrErrorDisplay('门禁未通过：invalidLanguageSetting')!;
    expect(t).toContain('语种设置无效');
    expect(t).toContain('设置 → 通话录音');
    expect(t).not.toContain('invalidLanguageSetting');
  });
  it('门禁前缀但未知原因 ⇒ 保留前缀 + 原文透传（不认得的错误不吞）', () => {
    expect(asrErrorDisplay('门禁未通过：newReason')).toBe('门禁未通过：newReason');
    expect(asrErrorDisplay('门禁未通过：')).toBe('门禁未通过：');
  });
  it('非门禁错误原文透传（静音跳过/上游报错不映射）', () => {
    expect(asrErrorDisplay('未采到有效语音，未送转写')).toBe('未采到有效语音，未送转写');
    expect(asrErrorDisplay('HTTP 401')).toBe('HTTP 401');
  });
  it('空值/null/undefined ⇒ null（调用方落 ASR_SKIPPED_HINT 兜底，不冒充有原因）', () => {
    for (const v of [null, undefined, '', '   ']) {
      expect(asrErrorDisplay(v)).toBeNull();
    }
  });
  it('禁词钉：门禁句不得出现「无法转写」「不支持转写」归因', () => {
    for (const r of ['asrDisabled', 'noConsent', 'noApiKey']) {
      const t = asrErrorDisplay(`门禁未通过：${r}`)!;
      expect(t).not.toContain('无法转写');
      expect(t).not.toContain('不支持转写');
    }
  });
});
