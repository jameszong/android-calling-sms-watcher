/**
 * ⑤a hearingReminder.ts 表驱动单测（任务书 §4.2 第 2 条，J 裁决）。
 * 点名用例：enabled 开关 / 时刻命中 / 当日幂等 / 非当日不触发 / 无当日开庭不写账；
 * 另钉「先推后写账」（全失败不写账）与部分成功写账。
 *
 * 零真实定时器：判定+执行本体 runHearingReminderTick(now) 直接喂假 Date；
 * start/stop 注册语义用 vi.useFakeTimers()（假时钟推进，不真等 60s）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  initHearingReminder,
  runHearingReminderTick,
  startHearingReminder,
  stopHearingReminder,
  localDateKey,
  localHhmm,
  isHearingOnDate,
  __setClock,
  HEARING_REMINDER_ENABLED_KEY,
  HEARING_REMINDER_LAST_FIRED_KEY,
  HEARING_REMINDER_FIRE_AT,
  HEARING_REMINDER_INTERVAL_MS,
  type HearingReminderRow,
} from '../src/hearingReminder';

interface Harness {
  values: Record<string, string>;
  monthQueries: Array<{ year: number; month: number }>;
  hearings: HearingReminderRow[];
  pushed: HearingReminderRow[];
  pushResults: Array<{ success: boolean; message?: string }>;
  writes: Array<{ key: string; value: string }>;
}

let h: Harness;

function wire(opts?: {
  enabled?: string;
  lastFired?: string;
  hearings?: HearingReminderRow[];
  pushResults?: Array<{ success: boolean; message?: string }>;
}) {
  h = {
    values: {
      ...(opts?.enabled !== undefined ? { [HEARING_REMINDER_ENABLED_KEY]: opts.enabled } : {}),
      ...(opts?.lastFired !== undefined ? { [HEARING_REMINDER_LAST_FIRED_KEY]: opts.lastFired } : {}),
    },
    monthQueries: [],
    hearings: opts?.hearings ?? [],
    pushed: [],
    pushResults: opts?.pushResults ?? [{ success: true }],
    writes: [],
  };
  initHearingReminder({
    getSetting: (key, def = '') => h.values[key] ?? def,
    setSetting: (key, value) => {
      h.writes.push({ key, value });
      h.values[key] = value;
    },
    getHearingsByMonth: (year, month) => {
      h.monthQueries.push({ year, month });
      return h.hearings;
    },
    pushHearing: async (hearing) => {
      h.pushed.push(hearing);
      return h.pushResults[Math.min(h.pushed.length - 1, h.pushResults.length - 1)];
    },
  });
}

const AT_0830 = new Date(2026, 8, 20, 8, 30, 5); // 2026-09-20 08:30:05 本地
const hearingToday = (over: Partial<HearingReminderRow> = {}): HearingReminderRow => ({
  id: 1,
  hearing_time: '2026-09-20 09:30:00',
  ...over,
});

beforeEach(() => wire());
afterEach(() => {
  stopHearingReminder(); // 兜底：任何用例遗留的定时器都清掉
  __setClock(null);
});

/* ---------------- 纯函数 ---------------- */

describe('localDateKey / localHhmm / isHearingOnDate', () => {
  const TABLE: Array<[Date, string, string]> = [
    [new Date(2026, 8, 20, 8, 30, 0), '2026-09-20', '08:30'],
    [new Date(2026, 0, 5, 0, 0, 0), '2026-01-05', '00:00'],
    [new Date(2026, 11, 31, 23, 59, 59), '2026-12-31', '23:59'],
  ];
  it.each(TABLE)('%s → 键 %s / 时刻 %s', (d, key, hhmm) => {
    expect(localDateKey(d)).toBe(key);
    expect(localHhmm(d)).toBe(hhmm);
  });

  const HEARING_TABLE: Array<[string | null | undefined, boolean]> = [
    ['2026-09-20 09:30:00', true],
    ['2026-09-20', true], // 前缀命中即可（naive 日期串防御）
    ['2026-09-21 09:30:00', false],
    ['2026-09-1 9:30:00', false], // 未补零脏格式不误命中
    [null, false],
    [undefined, false],
    ['', false],
  ];
  it.each(HEARING_TABLE)('isHearingOnDate(%o, 2026-09-20) → %s', (t, expected) => {
    expect(isHearingOnDate({ hearing_time: t }, '2026-09-20')).toBe(expected);
  });

  it('常量口径钉死（改值必须同步任务书/复测清单）', () => {
    expect(HEARING_REMINDER_FIRE_AT).toBe('08:30');
    expect(HEARING_REMINDER_INTERVAL_MS).toBe(60_000);
    expect(HEARING_REMINDER_ENABLED_KEY).toBe('hearing_reminder_enabled');
    expect(HEARING_REMINDER_LAST_FIRED_KEY).toBe('hearing_reminder_last_fired');
  });
});

/* ---------------- tick 决策表 ---------------- */

describe('runHearingReminderTick（任务书 §4.2 点名用例全钉）', () => {
  it('开关缺省（未保存过）→ disabled：不查库不推送不写账', async () => {
    wire({ hearings: [hearingToday()] });
    const r = await runHearingReminderTick(AT_0830);
    expect(r).toEqual({ outcome: 'disabled', pushed: 0, failed: 0 });
    expect(h.monthQueries).toHaveLength(0);
    expect(h.pushed).toHaveLength(0);
    expect(h.writes).toHaveLength(0);
  });

  it("开关='false' → disabled；='true' 才继续（默认关，不变量 10）", async () => {
    wire({ enabled: 'false', hearings: [hearingToday()] });
    expect((await runHearingReminderTick(AT_0830)).outcome).toBe('disabled');
    wire({ enabled: 'true', hearings: [hearingToday()] });
    expect((await runHearingReminderTick(AT_0830)).outcome).toBe('pushed');
  });

  it('非 08:30 时刻（08:29/08:31）→ wrong-time，不查库（非当日/非当时不触发）', async () => {
    wire({ enabled: 'true', hearings: [hearingToday()] });
    expect((await runHearingReminderTick(new Date(2026, 8, 20, 8, 29, 59))).outcome).toBe('wrong-time');
    expect((await runHearingReminderTick(new Date(2026, 8, 20, 8, 31, 0))).outcome).toBe('wrong-time');
    expect(h.monthQueries).toHaveLength(0);
    expect(h.writes).toHaveLength(0);
  });

  it('当日已推（last_fired=今日）→ already-fired：重启/同分钟二次轮询不重推（幂等）', async () => {
    wire({ enabled: 'true', lastFired: '2026-09-20', hearings: [hearingToday()] });
    const r = await runHearingReminderTick(AT_0830);
    expect(r).toEqual({ outcome: 'already-fired', pushed: 0, failed: 0 });
    expect(h.pushed).toHaveLength(0);
  });

  it('昨日账不挡今日（last_fired=昨天 → 正常触发）', async () => {
    wire({ enabled: 'true', lastFired: '2026-09-19', hearings: [hearingToday()] });
    expect((await runHearingReminderTick(AT_0830)).outcome).toBe('pushed');
    expect(h.writes).toEqual([{ key: HEARING_REMINDER_LAST_FIRED_KEY, value: '2026-09-20' }]);
  });

  it('查当月用本地 年/月（month 1-12）', async () => {
    wire({ enabled: 'true' });
    await runHearingReminderTick(AT_0830);
    expect(h.monthQueries).toEqual([{ year: 2026, month: 9 }]);
  });

  it('当月有行但无当日行 → no-hearings 且**不写账**（任务书点名）', async () => {
    wire({ enabled: 'true', hearings: [{ id: 9, hearing_time: '2026-09-25 10:00:00' }] });
    const r = await runHearingReminderTick(AT_0830);
    expect(r).toEqual({ outcome: 'no-hearings', pushed: 0, failed: 0 });
    expect(h.pushed).toHaveLength(0);
    expect(h.writes).toHaveLength(0);
  });

  it('多条当日行逐条推，成功计数=当日行数；写账=今日', async () => {
    wire({
      enabled: 'true',
      hearings: [
        hearingToday({ id: 1, hearing_time: '2026-09-20 09:00:00' }),
        hearingToday({ id: 2, hearing_time: '2026-09-20 14:30:00' }),
        { id: 3, hearing_time: '2026-10-01 09:00:00' }, // 跨月行由月份查询天然排除，这里防越筛
      ],
      pushResults: [{ success: true }],
    });
    const r = await runHearingReminderTick(AT_0830);
    expect(r).toEqual({ outcome: 'pushed', pushed: 2, failed: 0 });
    expect(h.pushed.map((x) => x.id)).toEqual([1, 2]);
    expect(h.writes).toEqual([{ key: HEARING_REMINDER_LAST_FIRED_KEY, value: '2026-09-20' }]);
  });

  it('全部推送失败 → push-failed 且**不写账**（先推后写账；次日 08:30 才再推）', async () => {
    wire({
      enabled: 'true',
      hearings: [hearingToday({ id: 1 }), hearingToday({ id: 2 })],
      pushResults: [{ success: false, message: '未配置企微智能表格 webhook' }],
    });
    const r = await runHearingReminderTick(AT_0830);
    expect(r).toEqual({ outcome: 'push-failed', pushed: 0, failed: 2 });
    expect(h.writes).toHaveLength(0);
  });

  it('部分成功也写账（当日至多一轮语义优先于逐条补推）', async () => {
    wire({
      enabled: 'true',
      hearings: [hearingToday({ id: 1 }), hearingToday({ id: 2 })],
      pushResults: [{ success: true }, { success: false }],
    });
    const r = await runHearingReminderTick(AT_0830);
    expect(r).toEqual({ outcome: 'pushed', pushed: 1, failed: 1 });
    expect(h.writes).toHaveLength(1);
  });

  it('推送抛错按失败计（不冒泡崩轮询）；全抛错不写账', async () => {
    wire({ enabled: 'true', hearings: [hearingToday()] });
    initHearingReminder({
      getSetting: (key, def = '') => h.values[key] ?? def,
      setSetting: (key, value) => {
        h.writes.push({ key, value });
      },
      getHearingsByMonth: () => h.hearings,
      pushHearing: async () => {
        throw new Error('network down');
      },
    });
    const r = await runHearingReminderTick(AT_0830);
    expect(r).toEqual({ outcome: 'push-failed', pushed: 0, failed: 1 });
    expect(h.writes).toHaveLength(0);
  });
});

/* ---------------- 生命周期（假定时器，零真实等待） ---------------- */

describe('startHearingReminder / stopHearingReminder（60s 假定时器轮询）', () => {
  afterEach(() => {
    stopHearingReminder();
    vi.useRealTimers();
  });

  it('start 幂等：重复 start 不叠第二路定时器（tick 走注入时钟，disabled 早退零 IO）', async () => {
    vi.useFakeTimers();
    wire({ enabled: 'false' });
    __setClock(() => new Date(2026, 8, 20, 8, 30, 5));
    startHearingReminder();
    startHearingReminder(); // 幂等：若叠路，enabled 检查外的行为会翻倍（此处以零查库+零写入钉死）
    await vi.advanceTimersByTimeAsync(HEARING_REMINDER_INTERVAL_MS * 3 + 7);
    expect(h.monthQueries).toHaveLength(0);
    expect(h.writes).toHaveLength(0);
    stopHearingReminder();
    vi.useRealTimers();
  });

  it('start 后用注入时钟喂真实 tick：命中时刻即推送一次，随后 stop 不再触发', async () => {
    vi.useFakeTimers();
    wire({ enabled: 'true', hearings: [hearingToday()] });
    let fakeNow = new Date(2026, 8, 20, 8, 29, 0);
    __setClock(() => fakeNow);
    startHearingReminder();

    fakeNow = new Date(2026, 8, 20, 8, 30, 0);
    await vi.advanceTimersByTimeAsync(HEARING_REMINDER_INTERVAL_MS);
    expect(h.pushed).toHaveLength(1);

    // 同分钟第二次轮询：账已写 → already-fired，不重推（幂等经真实 tick 生效）
    await vi.advanceTimersByTimeAsync(HEARING_REMINDER_INTERVAL_MS);
    expect(h.pushed).toHaveLength(1);

    stopHearingReminder();
    h.hearings = [hearingToday({ id: 2 })];
    h.values[HEARING_REMINDER_LAST_FIRED_KEY] = '';
    await vi.advanceTimersByTimeAsync(HEARING_REMINDER_INTERVAL_MS * 2);
    expect(h.pushed).toHaveLength(1); // stop 后定时器已摘
    vi.useRealTimers();
  });
});
