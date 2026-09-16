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
        rows: [{ id: 7, number: '13800000000', content: '开庭通知' }],
        expectTasks: [
          { kind: 'sms-forward', smsId: 7, number: '13800000000', body: '开庭通知' },
          { kind: 'sms-court', smsId: 7, body: '开庭通知' },
        ],
      },
      {
        name: 'number/content 为 null ⇒ 空串（实时 `|| ""` 口径），court 仍规划（门禁在管线内）',
        rows: [{ id: 8, number: null, content: null }],
        expectTasks: [
          { kind: 'sms-forward', smsId: 8, number: '', body: '' },
          { kind: 'sms-court', smsId: 8, body: '' },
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
          { kind: 'sms-court', smsId: 9, body: 'x' },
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
          { kind: 'sms-court', smsId: 10, body: 'p' },
          { kind: 'sms-forward', smsId: '11', number: 'C', body: 'q' },
          { kind: 'sms-court', smsId: '11', body: 'q' },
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
    expect(logs).toHaveLength(2);
    expect(logs[0]).toContain('转发规则 #2 失败');
    expect(logs[0]).toContain(JSON.stringify({ err: 'boom' }));
    expect(logs[1]).toContain('转发规则 #3 失败: net down');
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
