/**
 * T5-sync-relax：syncIncrement.ts 表驱动单测（零设备/零网络/零 DB —— 管线全部假件注入）。
 *
 * 钉死的口径：
 *  - 新行跑、旧行不跑：规划层输入即去重层（addSmsBatch/addMmsBatch 的 newRecords）输出，
 *    规划层再做批内按 id 去重兜底（重复行只规划一次，同一条任何时刻只处理一次管线）；
 *  - SMS 增量：forward + court 两条任务（与实时 fetchAndSaveSmsLog 的 isNew 分支同口径，
 *    无条件规划，court_enabled 门禁在管线内部）；
 *  - MMS 增量：镜像实时 MMS 口径 —— 有发件号码才转发、无号码零任务、不产生 court 任务；
 *  - fire-and-forget 的失败隔离：单条任务 reject / 单条规则失败只 log，不影响其余任务；
 *  - 红线：forwardSmsViaRules 的 serial 入参原样透传（不做任何归一/映射）。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  buildMmsForwardMessage,
  dispatchIncrementTasks,
  planMmsIncrementTasks,
  planSmsIncrementTasks,
  type IncrementTask,
  type IncrementTaskDeps,
  type SmsIncrementRow,
  type MmsIncrementRow,
} from '../src/syncIncrement';

function makeDeps(overrides: Partial<IncrementTaskDeps> = {}) {
  const logs: string[] = [];
  const forward = vi.fn();
  forward.mockResolvedValue([]);
  const court = vi.fn();
  court.mockResolvedValue(undefined);
  const deps: IncrementTaskDeps = {
    serial: 'R5CN90784DH',
    forwardSmsViaRules: forward as unknown as IncrementTaskDeps['forwardSmsViaRules'],
    processSmsCourtLinks: court as unknown as IncrementTaskDeps['processSmsCourtLinks'],
    onCourtDocsArrived: vi.fn(),
    logError: (msg) => logs.push(msg),
    ...overrides,
  };
  return { deps, forward, court, logs };
}

// ---------------------------------------------------------------------------
// 1. SMS 规划
// ---------------------------------------------------------------------------
describe('planSmsIncrementTasks', () => {
  it('表驱动：每条新行恰好两条任务（forward+court），字段兜底与实时路径逐字一致', () => {
    const cases: Array<{ name: string; rows: SmsIncrementRow[]; expectTasks: IncrementTask[] }> = [
      {
        name: '普通新行',
        // P1-1（修复轮 2）：sms-court 增 smsTime（行缺 time ⇒ null，fail-open 语义在管线侧）
        rows: [{ id: 7, number: '13800000000', content: '开庭通知' }],
        expectTasks: [
          { kind: 'sms-forward', smsId: 7, number: '13800000000', body: '开庭通知' },
          { kind: 'sms-court', smsId: 7, body: '开庭通知', smsTime: null },
        ],
      },
      {
        name: 'number/content 为 null ⇒ 空串（实时 `|| ""` 口径），court 仍规划（门禁在管线内）',
        rows: [{ id: 8, number: null, content: null }],
        expectTasks: [
          { kind: 'sms-forward', smsId: 8, number: '', body: '' },
          { kind: 'sms-court', smsId: 8, body: '', smsTime: null },
        ],
      },
      {
        name: 'P1-1：time 原样透传进 sms-court.smsTime（不归一、forward 任务不吃 time）',
        rows: [{ id: 12, number: 'A', content: 'c', time: '2026-10-05 16:00:00' }],
        expectTasks: [
          { kind: 'sms-forward', smsId: 12, number: 'A', body: 'c' },
          { kind: 'sms-court', smsId: 12, body: 'c', smsTime: '2026-10-05 16:00:00' },
        ],
      },
      {
        name: 'P1-1：time 为 null ⇒ smsTime null（缺省=管线内视为新鲜 fail-open）',
        rows: [{ id: 13, number: 'A', content: 'c', time: null }],
        expectTasks: [
          { kind: 'sms-forward', smsId: 13, number: 'A', body: 'c' },
          { kind: 'sms-court', smsId: 13, body: 'c', smsTime: null },
        ],
      },
      {
        name: '空数组（旧行全被去重层挡掉 ⇒ newRecords 为空）⇒ 零任务',
        rows: [],
        expectTasks: [],
      },
      {
        name: '批内重复 id（同一行意外出现两次）⇒ 只规划一次',
        rows: [
          { id: 9, number: 'A', content: 'x' },
          { id: 9, number: 'A', content: 'x' },
        ],
        expectTasks: [
          { kind: 'sms-forward', smsId: 9, number: 'A', body: 'x' },
          { kind: 'sms-court', smsId: 9, body: 'x', smsTime: null },
        ],
      },
      {
        name: 'number 与 string 混合 id、数值/字符串同值 ⇒ 按 String(id) 归一去重',
        rows: [
          { id: 10, number: 'B', content: 'p' },
          { id: '10', number: 'B', content: 'p' },
          { id: '11', number: 'C', content: 'q' },
        ],
        expectTasks: [
          { kind: 'sms-forward', smsId: 10, number: 'B', body: 'p' },
          { kind: 'sms-court', smsId: 10, body: 'p', smsTime: null },
          { kind: 'sms-forward', smsId: '11', number: 'C', body: 'q' },
          { kind: 'sms-court', smsId: '11', body: 'q', smsTime: null },
        ],
      },
    ];
    for (const c of cases) {
      expect(planSmsIncrementTasks(c.rows), c.name).toEqual(c.expectTasks);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. MMS 规划（镜像实时 MMS 口径）
// ---------------------------------------------------------------------------
describe('planMmsIncrementTasks', () => {
  it('表驱动：有号码⇒恰好一条转发任务；无号码⇒零任务；不产生 court 任务', () => {
    const cases: Array<{ name: string; rows: MmsIncrementRow[]; expectTasks: IncrementTask[] }> = [
      {
        name: '号码+正文+附件',
        rows: [{ id: 3, number: '13800000000', textContent: '正文', attachmentCount: 2 }],
        expectTasks: [
          {
            kind: 'mms-forward',
            mmsId: 3,
            number: '13800000000',
            message: '[彩信转发]\n发件人: 13800000000\n内容: 正文\n附件: 2 个',
          },
        ],
      },
      {
        name: '无正文（图片彩信兜底文案）',
        rows: [{ id: 4, number: 'A', textContent: '', attachmentCount: 0 }],
        expectTasks: [{ kind: 'mms-forward', mmsId: 4, number: 'A', message: '[彩信转发]\n发件人: A\n(图片彩信)' }],
      },
      {
        name: '无号码 ⇒ 实时 `if (number)` 口径：零任务',
        rows: [{ id: 5, number: '', textContent: 'x', attachmentCount: 1 }],
        expectTasks: [],
      },
      {
        name: 'number null 同无号码',
        rows: [{ id: 6, number: null }],
        expectTasks: [],
      },
      {
        name: '批内重复 id 只规划一次',
        rows: [
          { id: 7, number: 'A', textContent: 't' },
          { id: '7', number: 'A', textContent: 't' },
        ],
        expectTasks: [{ kind: 'mms-forward', mmsId: 7, number: 'A', message: '[彩信转发]\n发件人: A\n内容: t' }],
      },
    ];
    for (const c of cases) {
      const got = planMmsIncrementTasks(c.rows) as IncrementTask[];
      expect(got, c.name).toEqual(c.expectTasks);
      expect(got.some((t) => t.kind === 'sms-court' || t.kind === 'sms-forward'), c.name).toBe(false);
    }
  });
});

describe('buildMmsForwardMessage', () => {
  it('与 deviceMonitor 实时路径（Step 7）改前字符串逐字同构', () => {
    const number = '13800000000';
    const textContent = '法院文书';
    const attachments = [{ contentType: 'image/png' }];
    const legacyExpr = `[彩信转发]\n发件人: ${number}\n${textContent ? '内容: ' + textContent : '(图片彩信)'}${attachments.length > 0 ? '\n附件: ' + attachments.length + ' 个' : ''}`;
    expect(buildMmsForwardMessage({ number, textContent, attachmentCount: attachments.length })).toBe(legacyExpr);
    expect(buildMmsForwardMessage({ number, textContent: '', attachmentCount: undefined })).toBe(
      `[彩信转发]\n发件人: ${number}\n(图片彩信)`,
    );
  });
});

// ---------------------------------------------------------------------------
// 3. 派发：serial 透传 / 失败隔离 / 事件链
// ---------------------------------------------------------------------------
describe('dispatchIncrementTasks', () => {
  it('SMS 两条任务都派发：forward 收口到注入的管线、serial 原样透传（红线）、court 带到达回调', async () => {
    const { deps, forward, court } = makeDeps();
    await dispatchIncrementTasks(planSmsIncrementTasks([{ id: 7, number: 'A', content: 'b' }]), deps);
    expect(forward).toHaveBeenCalledWith('R5CN90784DH', 'A', 'b');
    expect(court).toHaveBeenCalledTimes(1);
    expect(court.mock.calls[0][0]).toBe(7);
    expect(court.mock.calls[0][1]).toBe('b');
    expect(court.mock.calls[0][2]).toBe('R5CN90784DH');
  });

  it('P1-1：court 第 5 参 = { notify: false, smsTime: 行时间透传 }（批量路径不通知、按时效门控占位）', async () => {
    const { deps, court } = makeDeps();
    await dispatchIncrementTasks(
      planSmsIncrementTasks([
        { id: 7, number: 'A', content: 'b', time: '2026-10-05 16:00:00' },
        { id: 8, number: 'A', content: 'c' },
      ]),
      deps,
    );
    expect(court).toHaveBeenCalledTimes(2);
    expect(court.mock.calls[0][4]).toEqual({ notify: false, smsTime: '2026-10-05 16:00:00' });
    expect(court.mock.calls[1][4]).toEqual({ notify: false, smsTime: null });
  });

  it('单条任务 reject 不影响其余任务（fire-and-forget 同口径：失败只 log 不中断）', async () => {
    const { deps, court, logs } = makeDeps();
    const tasks = planSmsIncrementTasks([
      { id: 1, number: 'A', content: 'c1' },
      { id: 2, number: 'B', content: 'c2' },
    ]);
    (deps.processSmsCourtLinks as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      throw new Error('下载炸了');
    });
    await expect(dispatchIncrementTasks(tasks, deps)).resolves.toBeUndefined();
    expect((deps.processSmsCourtLinks as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(2);
    expect(logs.some((l) => l.includes('下载炸了'))).toBe(true);
    void court;
  });

  it('forwardSmsViaRules 逐规则结果：失败规则只 log（文案口径同实时），不抛出', async () => {
    const { deps, logs } = makeDeps({
      forwardSmsViaRules: async () => [
        { ruleId: 1, success: true },
        { ruleId: 2, success: false, data: { err: 'boom' } },
        { ruleId: 3, success: false, message: 'net down' },
      ],
    });
    await dispatchIncrementTasks(planSmsIncrementTasks([{ id: 1, number: 'A', content: 'b' }]), deps);
    // T7c 注：规则失败会额外触发**一条**单轮汇总（见下方新 describe），且汇总行会
    // 复用失败原因子串 ⇒ 逐规则日志按「含转发规则且非汇总行」过滤，原三条语义不变。
    const ruleLogs = logs.filter((l) => l.includes('转发规则') && !l.includes('增量后处理完成'));
    expect(ruleLogs).toHaveLength(2);
    expect(ruleLogs[0]).toContain('转发规则 #2 失败');
    expect(ruleLogs[0]).toContain(JSON.stringify({ err: 'boom' }));
    expect(ruleLogs[1]).toContain('转发规则 #3 失败: net down');
  });

  it('court 到达事件经 deps.onCourtDocsArrived 转发（pdfCount 落账与事件链的源头）', async () => {
    const { deps, forward } = makeDeps();
    (deps.processSmsCourtLinks as ReturnType<typeof vi.fn>).mockImplementation(
      async (_smsId: unknown, _c: unknown, _s: unknown, onArrived: (evt: unknown) => void) => {
        onArrived({ smsId: 7, count: 3, hasSubpoena: true, subpoenaFiles: [] });
      },
    );
    const arrived = vi.fn();
    await dispatchIncrementTasks(planSmsIncrementTasks([{ id: 7, number: 'A', content: 'b' }]), {
      ...deps,
      onCourtDocsArrived: arrived,
    });
    expect(arrived).toHaveBeenCalledTimes(1);
    expect(arrived.mock.calls[0][0]).toEqual({ smsId: 7, count: 3, hasSubpoena: true, subpoenaFiles: [] });
    void forward;
  });

  it('MMS 任务派发：转发入参 = (serial, number, message)，不触 court', async () => {
    const { deps, forward, court } = makeDeps();
    await dispatchIncrementTasks(
      planMmsIncrementTasks([{ id: 9, number: 'A', textContent: 't', attachmentCount: 1 }]),
      deps,
    );
    expect(forward).toHaveBeenCalledWith('R5CN90784DH', 'A', '[彩信转发]\n发件人: A\n内容: t\n附件: 1 个');
    expect(court).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 4. T7c-push-limit：单轮汇总（有失败→恰一条；全成功/空列表→不打扰）
// ---------------------------------------------------------------------------
describe('dispatchIncrementTasks 单轮汇总（T7c）', () => {
  /** 手工构造 N 条 sms-forward 任务：body='bad*' ⇒ forward 抛（可测截断） */
  function forwardTasks(bodies: string[]): IncrementTask[] {
    return bodies.map((body, i) => ({ kind: 'sms-forward', smsId: i + 1, number: 'A', body }));
  }

  it('5 任务 2 失败 → 恰一条汇总（共 5/失败 2/首因按任务序）；逐任务异常日志保留', async () => {
    const longMsg = 'x'.repeat(150);
    const { deps, logs } = makeDeps({
      forwardSmsViaRules: async (_s, _n, body) => {
        if (body === 'bad-long') throw new Error(longMsg);
        if (body === 'bad-short') throw new Error('other');
        return [];
      },
    });
    await expect(
      dispatchIncrementTasks(forwardTasks(['ok', 'bad-long', 'ok', 'bad-short', 'ok']), deps),
    ).resolves.toBeUndefined();
    const summaries = logs.filter((l) => l.includes('增量后处理完成'));
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toContain('共 5 条');
    expect(summaries[0]).toContain('失败 2 条');
    const m = summaries[0].match(/（首因：([\s\S]*)）$/);
    expect(m).not.toBeNull();
    // 首因 = 任务提交序里第一条失败（id=2 的异常），截断到 120 字符
    const raw = `增量任务 sms-forward（id=2）异常: ${longMsg}`;
    expect(m![1]).toBe(raw.slice(0, 120));
    expect(m![1]).toHaveLength(120);
    // 逐任务日志仍在（细节诊断靠它们，汇总不替代）；排除汇总行自身（首因含同型子串）
    expect(logs.filter((l) => l.includes('异常:') && !l.includes('增量后处理完成'))).toHaveLength(2);
  });

  it('首因不足 120 字符时原样带上（不截不 padding）', async () => {
    const { deps, logs } = makeDeps({
      forwardSmsViaRules: async () => {
        throw new Error('短原因');
      },
    });
    await dispatchIncrementTasks(forwardTasks(['boom']), deps);
    const m = logs.filter((l) => l.includes('增量后处理完成'))[0].match(/（首因：([\s\S]*)）$/);
    expect(m![1]).toBe('增量任务 sms-forward（id=1）异常: 短原因');
  });

  it('0 失败 → 无汇总行（成功路径不打扰）', async () => {
    const { deps, logs } = makeDeps();
    await dispatchIncrementTasks(planSmsIncrementTasks([{ id: 1, number: 'A', content: 'b' }]), deps);
    expect(logs).toHaveLength(0);
  });

  it('规则级失败（不抛异常）同样计数：M 按失败任务数、首因 = 首个失败规则', async () => {
    const { deps, logs } = makeDeps({
      forwardSmsViaRules: async (_s, _n, body) =>
        body === 'bad'
          ? [
              { ruleId: 9, success: false, message: 'net down' },
              { ruleId: 10, success: false, message: 'rate limited' },
            ]
          : [],
    });
    await dispatchIncrementTasks(forwardTasks(['ok', 'bad', 'ok']), deps);
    const summaries = logs.filter((l) => l.includes('增量后处理完成'));
    expect(summaries).toHaveLength(1);
    // 一个任务两条规则失败 ⇒ M=1（任务口径），不是 2
    expect(summaries[0]).toContain('共 3 条，失败 1 条');
    expect(summaries[0]).toContain('（首因：转发规则 #9 失败: net down）');
    // 两条逐规则日志保留（排除汇总行自身）
    expect(logs.filter((l) => l.includes('转发规则') && !l.includes('增量后处理完成'))).toHaveLength(2);
  });

  it('空任务列表 → resolve 且无汇总', async () => {
    const { deps, logs } = makeDeps();
    await expect(dispatchIncrementTasks([], deps)).resolves.toBeUndefined();
    expect(logs).toHaveLength(0);
  });

  it('MMS 任务失败也计入同一汇总（多类型共用单轮口径）', async () => {
    const { deps, logs } = makeDeps();
    (deps.forwardSmsViaRules as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('mms boom'));
    await dispatchIncrementTasks(planMmsIncrementTasks([{ id: 9, number: 'A', textContent: 't' }]), deps);
    const summaries = logs.filter((l) => l.includes('增量后处理完成'));
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toContain('共 1 条，失败 1 条');
    expect(summaries[0]).toContain('mms-forward');
  });
});
