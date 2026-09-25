/**
 * D-SUM：纪要队列状态机单测（**零真实网络**：request 端口全注入、假时钟）。
 * 钉死的契约（2026-09-22 用户裁决 + 评审 P1 收口）：
 *  - 未配 AI key ⇒ `skipped`：一次请求都不发、不标 failed、不进重试、文案单一出处；
 *  - 转写前置不满足 ⇒ failed + 可呈现原因（不静默）；
 *  - 重试：可重试错最多 1+SUMMARY_MAX_ATTEMPTS 次请求，每次 running 都发事件；
 *  - done→running→done 事件链完整（主侧 emit 可靠性，评审 P1「纪要事件链断」）；
 *  - 开关关闭 ⇒ 泵空转零触碰；
 *  - `none` 不自动上传（泵只从 pendingIds 捡 queued/failed，SQL 面另有 DB 钉）；
 *  - **防二次 POST 双闸（D-SUM 修复轮）**：在途期间重复 enqueue 幂等吞掉；
 *    读行已 `done`/`running` ⇒ 终态短路零网络零写；
 *  - **F-2**：配置读取崩 ⇒ failed（可再命）+ 真实原因截断，**不是** skipped；
 *  - **F-3**：enqueue 给 none 行落 queued（缩崩溃窗），done/failed/running/skipped 不碰；
 *  - **F-5**：stop() 后至多一个在途请求完成且被丢弃（零写库零事件）；
 *  - **wake()（D-UI 修复轮 T-1）**：关闭期滞留 queued ⇒ 翻开后 wake 消费到终态；
 *    空队列 wake = no-op；泵在途 wake 不引发重复处理（scheduled 单飞 + running 守卫）。
 *  - **D9-2 校订 `refineSummary`**（人工一次性请求，**不走泵**）：四前置 + 两条并发门
 *    （行状态 / 同 id 在途）全为 {ok:false} 且零网络；未配 key ⇒ 回 `{ok:true, skipped:true,
 *    note}`（F-1：行状态零改动、零事件）；LLM 失败 ⇒ 回 `{ok:false, error}` 且**不自动重试**、
 *    **行状态零改动**（F-1：保 done + 旧正文、零事件、全程不写 running）；请求在途时
 *    stop() ⇒ 结果丢弃（零写零事件）；成功后可再次调整（在途集合 finally 释放）。
 */
import { describe, it, expect } from 'vitest';
import {
  SummaryQueue,
  SUMMARY_MAX_ATTEMPTS,
  type SummaryEvent,
  type SummaryJobRow,
  type SummaryQueueDeps,
} from '../src/callAudio/summaryQueue';
import { SUMMARY_NO_KEY_NOTE, type SummaryParseResult, type SummaryRequestSpec } from '../src/callAudio/summaryService';
import type { SummaryPatch } from '../src/db/callRecordingService';

interface H {
  q: SummaryQueue;
  updates: Array<{ id: number; patch: SummaryPatch }>;
  events: SummaryEvent[];
  specs: SummaryRequestSpec[];
  logs: string[];
  /**
   * 立刻触发全部待触发的 **0 延时排程回调**（模拟 setTimeout(0) 到期），返回触发个数。
   * wake()/enqueue/enqueueNow 的 schedule(0) 都走这一收集通道 ⇒ 计数即「排程单飞」证据
   * （重复 wake 不叠第二定时器；在途 wake 到期被 pump 的 running 守卫挡回）。
   */
  flushTimers(): number;
}

function harness(opts: {
  row?: SummaryJobRow | null;
  enabled?: boolean;
  apiKey?: string;
  results?: SummaryParseResult[];
  pending?: number[];
  /** 替换出网请求实现（如可控 promise，制造「在途窗口」）；仍计入 specs 计数 */
  requestImpl?: (spec: SummaryRequestSpec) => Promise<SummaryParseResult>;
  /** F-2：让 loadChatConfig 抛指定错误（模拟 settings/DB 瞬态读崩） */
  chatConfigError?: Error;
} = {}): H {
  const updates: Array<{ id: number; patch: SummaryPatch }> = [];
  const events: SummaryEvent[] = [];
  const specs: SummaryRequestSpec[] = [];
  const logs: string[] = [];
  /** 待触发的 0 延时排程回调（schedule(0) 通道；flushTimers 手动到期） */
  const zeroTimers: Array<() => void> = [];
  const remaining = [...(opts.results ?? [])];
  const job: SummaryJobRow | null =
    opts.row === undefined
      ? { id: 7, asrStatus: 'done', asrText: '甲：下周去法院拿材料。', summaryStatus: 'none', summaryText: null }
      : opts.row;
  const deps: SummaryQueueDeps = {
    loadEnabled: () => opts.enabled ?? true,
    loadChatConfig: () => {
      if (opts.chatConfigError) throw opts.chatConfigError;
      return { apiUrl: 'https://ark.example/chat/completions', apiKey: opts.apiKey ?? 'ark-key', model: 'm' };
    },
    loadJob: () => job,
    updateSummary: (id, patch) => updates.push({ id, patch }),
    pendingIds: () => opts.pending ?? [],
    requeueStale: () => 0,
    request: async (spec) => {
      specs.push(spec);
      if (opts.requestImpl) return opts.requestImpl(spec);
      return remaining.shift() ?? { ok: true, text: '纪要正文', trimmed: false };
    },
    // 假时钟：schedule(0) 不自动起泵（测试手动 await q.pump() 或 flushTimers() 触发）；sleep(>0) 立即放行
    setTimer: (ms, run) => {
      if (ms > 0) {
        run();
        return () => undefined;
      }
      zeroTimers.push(run);
      return () => {
        const i = zeroTimers.indexOf(run);
        if (i >= 0) zeroTimers.splice(i, 1);
      };
    },
    now: () => 1000,
    log: (m) => logs.push(m),
    onEvent: (ev) => events.push(ev),
  };
  const flushTimers = (): number => {
    const pendingRuns = zeroTimers.splice(0);
    for (const run of pendingRuns) run();
    return pendingRuns.length;
  };
  return { q: new SummaryQueue(deps, { limit: 5 }), updates, events, specs, logs, flushTimers };
}

const doneRow = (over: Partial<SummaryJobRow> = {}): SummaryJobRow => ({
  id: 7, asrStatus: 'done', asrText: '甲：正文', summaryStatus: 'none', ...over,
});

describe('未配 AI key ⇒ skipped（D-SUM 裁决 4）', () => {
  it('零网络、不标 failed、不发 running 事件；文案用单一出处', async () => {
    const h = harness({ apiKey: '   ' });
    h.q.enqueue(7);
    await h.q.pump();
    expect(h.specs).toHaveLength(0); // 一次网络都不发
    const statuses = h.updates.map((u) => u.patch.summary_status);
    // enqueue 落 queued（F-3）⇒ skipped；中间无 running 预写、无 failed
    expect(statuses).toEqual(['queued', 'skipped']);
    expect(h.updates[1].patch.summary_error).toBe(SUMMARY_NO_KEY_NOTE);
    expect(h.events).toEqual([{ type: 'summary-event', id: 7, phase: 'skipped' }]);
  });
});

describe('F-2（Tom 评审）：配置读取崩 ⇒ failed 可再命，不再吞成 skipped', () => {
  it('loadChatConfig 抛错 ⇒ failed + 真实原因 + safe 日志；零网络零重试（未配 key 才走 skipped）', async () => {
    const h = harness({ chatConfigError: new Error('settings NOT_INITIALIZED') });
    h.q.enqueue(7);
    await h.q.pump();
    expect(h.specs).toHaveLength(0);
    const last = h.updates.at(-1)!.patch;
    expect(last.summary_status).toBe('failed'); // 可再命：failed 在 pendingSummaryIds 捡回射程（SQL 面由 DB 钉）
    expect(String(last.summary_error)).toContain('NOT_INITIALIZED');
    expect(String(last.summary_error)).not.toContain('未配置 AI API Key'); // 不再谎报归因
    expect(h.events.at(-1)!.phase).toBe('failed');
    expect(h.logs.join('\n')).toContain('NOT_INITIALIZED'); // 一条 safe 日志（含 id 行）
    expect(h.logs.join('\n')).toContain('id=7');
  });

  it('异常超长原因被码点截断（防整段转储流入库/用户可见面）', async () => {
    const h = harness({ chatConfigError: new Error('E'.repeat(9999)) });
    h.q.enqueue(7);
    await h.q.pump();
    const err = String(h.updates.at(-1)!.patch.summary_error);
    expect([...err].length).toBeLessThanOrEqual(210); // 200 码点 + 截断标记
    expect(err).toContain('(已截断)');
  });
});

describe('转写前置不满足 ⇒ failed（不静默跳过）', () => {
  // summaryStatus 预置 'queued'（= F-3 落标后的真实形态）：enqueue 不再改写，updates[0] 保持为 failed 钉
  it.each([
    ['转写未完成', doneRow({ asrStatus: 'running', summaryStatus: 'queued' })],
    ['转写文本空白', doneRow({ asrText: '  ', summaryStatus: 'queued' })],
    ['转写文本为 null', doneRow({ asrText: null, summaryStatus: 'queued' })],
  ] as Array<[string, SummaryJobRow]>)('%s', async (_n, row) => {
    const h = harness({ row });
    h.q.enqueue(7);
    await h.q.pump();
    expect(h.specs).toHaveLength(0);
    expect(h.updates[0].patch.summary_status).toBe('failed');
    expect(String(h.updates[0].patch.summary_error)).toContain('转写');
    expect(h.events.at(-1)!.phase).toBe('failed');
  });
});

describe('请求与事件链（主侧 emit 可靠性，评审 P1）', () => {
  it('happy：running→done 两事件；请求体带律师助理 prompt；done 落文本与时间戳', async () => {
    const h = harness({ results: [{ ok: true, text: '律师电话约定下周开庭。', trimmed: false }] });
    h.q.enqueue(7);
    await h.q.pump();
    expect(h.events.map((e) => e.phase)).toEqual(['running', 'done']);
    expect(h.specs[0].body).toContain('律师的助理');
    const last = h.updates.at(-1)!.patch;
    expect(last.summary_status).toBe('done');
    expect(last.summary_text).toBe('律师电话约定下周开庭。');
    expect(last.summary_completed_at).toBeTypeOf('number');
  });

  it('可重试错：共 1+MAX_ATTEMPTS 次请求，每次 running 都有事件，终态 failed', async () => {
    const r: SummaryParseResult = { ok: false, error: 'HTTP 503', retryable: true };
    const h = harness({ results: [r, r, { ok: false, error: 'HTTP 502', retryable: true }] });
    h.q.enqueue(7);
    await h.q.pump();
    expect(h.specs).toHaveLength(1 + SUMMARY_MAX_ATTEMPTS);
    expect(h.events.filter((e) => e.phase === 'running')).toHaveLength(1 + SUMMARY_MAX_ATTEMPTS);
    expect(h.events.at(-1)!.phase).toBe('failed');
    expect(h.updates.at(-1)!.patch.summary_status).toBe('failed');
  });

  it('不可重试错（401 类）：一次即终态，不轰炸用户额度', async () => {
    const h = harness({ results: [{ ok: false, error: 'AI API Key 无效（HTTP 401）', retryable: false }] });
    h.q.enqueue(7);
    await h.q.pump();
    expect(h.specs).toHaveLength(1);
    expect(h.events.map((e) => e.phase)).toEqual(['running', 'failed']);
  });

  it('loadJob 返回 null：静默让位（不写不发的 id 已被删），泵继续消化下一批', async () => {
    const h = harness({ row: null, pending: [7] });
    await h.q.pump();
    expect(h.updates).toHaveLength(0);
    expect(h.specs).toHaveLength(0);
  });
});

describe('开关与补挂射程', () => {
  it('summaryEnabled 关 ⇒ 泵空转：零写零网络零事件', async () => {
    const h = harness({ enabled: false, pending: [7] });
    await h.q.pump();
    expect(h.updates).toHaveLength(0);
    expect(h.specs).toHaveLength(0);
    expect(h.events).toHaveLength(0);
  });

  it('队列排空后从 pendingIds 捡回（queued/failed 的 SQL 口径由 DB 面钉死）', async () => {
    const h = harness({ pending: [7] });
    await h.q.pump();
    expect(h.specs).toHaveLength(1);
    expect(h.events.at(-1)!.phase).toBe('done');
  });

  it('stop 后 pump 立即收手：不再发任何请求', async () => {
    const h = harness({ pending: [7] });
    h.q.stop();
    await h.q.pump();
    expect(h.specs).toHaveLength(0);
  });
});

describe('防二次 POST 双闸（D-SUM 修复轮，Jerry 疑点 4）', () => {
  it('在途期间重复 enqueue（纪要请求发送中 done 钩子再触发）⇒ 不发生第二次 POST', async () => {
    let release: ((r: SummaryParseResult) => void) | null = null;
    const h = harness({ requestImpl: () => new Promise<SummaryParseResult>((res) => (release = res)) });
    h.q.enqueue(7);
    const p = h.q.pump(); // 不 await：请求在途、泵停在 await 上
    await new Promise((r) => setImmediate(r));
    h.q.enqueue(7); // 在途窗口内的重复入队 ⇒ 幂等吞掉（假 loadJob 恒返 none，无短路可挡，只钉得住这一闸）
    release!({ ok: true, text: '纪要', trimmed: false });
    await p;
    expect(h.specs).toHaveLength(1);
    expect(h.events.map((e) => e.phase)).toEqual(['running', 'done']);
    // 幂等先于 F-3 落标：在途重复 enqueue 也不得二次落 queued（假 loadJob 恒返 none，能单独钉住顺序）
    expect(h.updates.filter((u) => u.patch.summary_status === 'queued')).toHaveLength(1);
  });

  it.each([
    ['done（首轮已成功，钩子再触发/补挂再入队）', 'done'],
    ['running（别的作业在飞；超期遗留已由 boot requeue 翻 queued，不伤恢复）', 'running'],
  ] as const)('读行即 %s ⇒ 终态短路：零网络零写零事件', async (_n, status) => {
    const h = harness({ row: doneRow({ summaryStatus: status }) });
    h.q.enqueue(7);
    await h.q.pump();
    expect(h.specs).toHaveLength(0);
    expect(h.updates).toHaveLength(0);
    expect(h.events).toHaveLength(0);
  });
});

describe('F-3（Tom 评审）：enqueue 对 none 行即落 queued，缩崩溃丢失窗', () => {
  it('none 行 enqueue ⇒ 入队瞬间落 queued（不等泵消费；崩在间隙也能被 boot 捡回）', async () => {
    const h = harness();
    h.q.enqueue(7);
    expect(h.updates).toEqual([{ id: 7, patch: { summary_status: 'queued' } }]);
    await h.q.pump();
    expect(h.specs).toHaveLength(1); // 正常走完
    expect(h.events.at(-1)!.phase).toBe('done');
  });

  it('done 行 enqueue ⇒ 不落标（翻 queued 会破坏终态短路重开二次 POST）且零网络', async () => {
    const h = harness({ row: doneRow({ summaryStatus: 'done' }) });
    h.q.enqueue(7);
    expect(h.updates).toHaveLength(0); // DB 保持 done
    await h.q.pump();
    expect(h.specs).toHaveLength(0);
    expect(h.events).toHaveLength(0);
  });
});

describe('F-5（Tom 评审）：停机纪律——stop() 后至多一个在途请求完成且被丢弃', () => {
  it('第二次请求在途时 stop() ⇒ 成功结果被丢弃：零写库零事件，行停 running 由 boot requeue 自愈', async () => {
    let calls = 0;
    let release: ((r: SummaryParseResult) => void) | null = null;
    const h = harness({
      requestImpl: () => {
        calls += 1;
        return calls === 1
          ? Promise.resolve({ ok: false, error: 'HTTP 503', retryable: true })
          : new Promise<SummaryParseResult>((res) => (release = res));
      },
    });
    h.q.enqueue(7);
    const p = h.q.pump();
    await new Promise((r) => setImmediate(r)); // 假时钟 sleep 直接放行 ⇒ 此刻停在第二次请求 await 上
    expect(calls).toBe(2);
    const writesBefore = h.updates.length;
    const eventsBefore = h.events.length;
    h.q.stop();
    release!({ ok: true, text: '纪要', trimmed: false });
    await p;
    expect(h.specs).toHaveLength(2); // 请求已发出不可召回，只丢弃结果
    expect(h.updates).toHaveLength(writesBefore); // stop 后：零写库
    expect(h.events).toHaveLength(eventsBefore); // stop 后：零事件
    expect(h.updates.some((u) => u.patch.summary_status === 'done')).toBe(false);
  });
});

describe('wake()（D-UI 修复轮 T-1，wake-on-enable；根因＝「关了再开」后残留 queued 无唤醒路径）', () => {
  it('关闭期滞留 queued ⇒ merged 态翻 true 后 wake() 把残留行消费到 done（mock 模型，零真实网络）', async () => {
    const o: Parameters<typeof harness>[0] = {
      enabled: false,
      pending: [7], // queued 残留在 DB（pendingSummaryIds 射程），内存队列为空
      row: doneRow({ summaryStatus: 'queued' }),
      results: [{ ok: true, text: '已生成纪要。', trimmed: false }],
    };
    const h = harness(o);
    await h.q.pump(); // 泵顶 loadEnabled=false ⇒ break：滞留真实形态（零写零网络零事件）
    expect(h.specs).toHaveLength(0);
    expect(h.updates).toHaveLength(0);
    expect(h.events).toHaveLength(0);

    o.enabled = true; // 设置写库成功后的 merged 态
    h.q.wake(); // bootstrap 钩子形态：enabled 即唤醒
    h.flushTimers(); // 0 延时排程到期 ⇒ 起泵
    await new Promise((r) => setImmediate(r)); // 泵内全为微任务链，一轮宏任务即排空
    expect(h.specs).toHaveLength(1); // 残留行真被消费
    expect(h.events.map((e) => e.phase)).toEqual(['running', 'done']);
    expect(h.updates.at(-1)!.patch.summary_status).toBe('done');
  });

  it('空队列 wake = no-op：到期后无行可捡 ⇒ 零写零网络零事件', async () => {
    const h = harness({ pending: [] });
    h.q.wake();
    expect(h.flushTimers()).toBe(1);
    await new Promise((r) => setImmediate(r));
    expect(h.updates).toHaveLength(0);
    expect(h.specs).toHaveLength(0);
    expect(h.events).toHaveLength(0);
  });

  it('泵在途 wake 不引发重复处理：scheduled 单飞（不叠第二定时器）+ running 守卫挡回', async () => {
    let release: ((r: SummaryParseResult) => void) | null = null;
    const h = harness({
      row: doneRow({ summaryStatus: 'queued' }),
      requestImpl: () => new Promise<SummaryParseResult>((res) => (release = res)),
    });
    h.q.enqueue(7);
    h.q.wake(); // 已排程 ⇒ 幂等 no-op
    expect(h.flushTimers()).toBe(1); // 唯一回调来自 enqueue（wake 若另起通道此处即 2）
    await new Promise((r) => setImmediate(r)); // 泵在途（停在 await request）
    h.q.wake(); // 在途唤醒：新排程一次
    expect(h.flushTimers()).toBe(1); // 到期回调被 pump() 的 running 守卫直接挡回
    release!({ ok: true, text: '纪要', trimmed: false });
    await new Promise((r) => setImmediate(r));
    expect(h.q.busy).toBe(false);
    expect(h.specs).toHaveLength(1); // 全程至多一次 POST
    expect(h.events.map((e) => e.phase)).toEqual(['running', 'done']);
  });
});

/* ============ D9-2 校订：人工触发的一次性请求，**不走泵** ============
   与泵的对照是本组测试的核心：不落 queued、不排程、不重试、不受 enabled 门禁，
   但共用同一份 request 端口 / 事件链 / 停机纪律。 */
describe('D9-2 · refineSummary（按指令校订）', () => {
  const refineRow = (over: Partial<SummaryJobRow> = {}): SummaryJobRow => ({
    id: 7,
    asrStatus: 'done',
    asrText: '甲：下周三上午九点开庭，带齐材料。',
    summaryStatus: 'done',
    summaryText: '双方约定下周去法院。',
    ...over,
  });

  it('happy：只发 done 一事件（校订全程不写 running，F-1）；请求体含转写+当前纪要+指令；落新正文与完成时间；回 {ok:true}', async () => {
    const h = harness({
      row: refineRow(),
      results: [{ ok: true, text: '双方下周三9:00在法院开庭，需带齐材料。', trimmed: false }],
    });
    const r = await h.q.refineSummary(7, '请强调法院开庭时间');
    expect(r).toEqual({ ok: true });
    expect(h.specs).toHaveLength(1);
    const content = JSON.parse(h.specs[0].body).messages[0].content as string;
    expect(content).toContain('下周三上午九点开庭');   // 事实源＝转写
    expect(content).toContain('双方约定下周去法院');   // 改写基底＝当前纪要
    expect(content).toContain('请强调法院开庭时间');   // 用户指令
    // 唯一事件是 done：不写 running（F-1），故无 running 事件、无 failed/skipped
    expect(h.events.map((e) => e.phase)).toEqual(['done']);
    // 唯一一次写库＝成功落新正文（无 running 预写）
    expect(h.updates).toHaveLength(1);
    const last = h.updates.at(-1)!.patch;
    expect(last.summary_status).toBe('done');
    expect(last.summary_text).toBe('双方下周三9:00在法院开庭，需带齐材料。');
    expect(last.summary_completed_at).toBeTypeOf('number');
    // 不走泵：零 queued 落标、零排程（flushTimers 无待触发回调）
    expect(h.updates.some((u) => u.patch.summary_status === 'queued')).toBe(false);
    expect(h.flushTimers()).toBe(0);
  });

  it('指令两侧空白由服务侧 trim（渲染层原样透传，口径加工唯一出处）', async () => {
    const h = harness({ row: refineRow(), results: [{ ok: true, text: '新纪要', trimmed: false }] });
    await h.q.refineSummary(7, '  请强调法院开庭时间  ');
    const content = JSON.parse(h.specs[0].body).messages[0].content as string;
    expect(content).toContain('请强调法院开庭时间');
    expect(content).not.toContain('  请强调法院开庭时间'); // 指令块无前导空白
  });

  it('失败（F-2）：行状态零改动（保 done + 旧正文）+ 零事件 + {ok:false}；只发一次（人工触发不重试）', async () => {
    const h = harness({
      row: refineRow(),
      // retryable=true 也不重试——重试策略只属于自动链
      results: [{ ok: false, error: 'HTTP 503', retryable: true }],
    });
    const r = await h.q.refineSummary(7, '指令');
    expect(r).toEqual({ ok: false, error: 'HTTP 503' });
    expect(h.specs).toHaveLength(1);
    // F-1：失败不落库、不发事件——done 行与旧正文原文与可见性都保住
    expect(h.updates).toHaveLength(0);
    expect(h.events).toHaveLength(0);
  });

  it.each([
    ['录音不存在', null, '指令', '录音不存在'],
    ['转写文本空白', refineRow({ asrText: '   ' }), '指令', '无转写文本'],
    ['转写文本为 null', refineRow({ asrText: null }), '指令', '无转写文本'],
    ['无现有纪要（null）', refineRow({ summaryText: null }), '指令', '无现有纪要'],
    ['无现有纪要（空白）', refineRow({ summaryText: '  ' }), '指令', '无现有纪要'],
    ['空白指令（纵深防御，防白烧额度）', refineRow(), '   ', '调整指令不能为空'],
  ] as Array<[string, SummaryJobRow | null, string, string]>)(
    '前置不满足 · %s ⇒ {ok:false} + 原因，零网络零写零事件',
    async (_n, row, instruction, expected) => {
      const h = harness({ row });
      const r = await h.q.refineSummary(7, instruction);
      expect(r.ok).toBe(false);
      expect(r.error).toBe(expected);
      expect(h.specs).toHaveLength(0);
      expect(h.updates).toHaveLength(0);
      expect(h.events).toHaveLength(0);
    },
  );

  it.each([
    ['queued（已入队待泵消费）', 'queued'],
    ['running（泵正在生成同一行）', 'running'],
  ] as const)('并发门 · 行处于 %s ⇒ 拒（挡与泵互写），零网络零写零事件', async (_n, st) => {
    const h = harness({ row: refineRow({ summaryStatus: st }) });
    const r = await h.q.refineSummary(7, '指令');
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain('生成中');
    expect(h.specs).toHaveLength(0);
    expect(h.updates).toHaveLength(0);
    expect(h.events).toHaveLength(0);
  });

  it('并发门 · 同 id 校订在途 ⇒ 第二枪被拒（额度与结果都不翻倍），首个仍成功；在途期零写行（F-1）', async () => {
    let release: ((r: SummaryParseResult) => void) | null = null;
    const h = harness({ row: refineRow(), requestImpl: () => new Promise<SummaryParseResult>((res) => (release = res)) });
    const first = h.q.refineSummary(7, '指令一');
    await new Promise((r) => setImmediate(r)); // 停在 await request：在途窗口
    // F-1：在途期不写 running（行保持 done）⇒ 工作区不会出现假「生成中」、崩溃也不会遗留 running
    expect(h.updates).toHaveLength(0);
    expect(h.events).toHaveLength(0);
    const second = await h.q.refineSummary(7, '指令二');
    expect(second.ok).toBe(false);
    expect(String(second.error)).toContain('正在进行中');
    expect(h.specs).toHaveLength(1);
    release!({ ok: true, text: '新纪要', trimmed: false });
    expect(await first).toEqual({ ok: true });
    expect(h.updates.at(-1)!.patch.summary_status).toBe('done');
  });

  it('未配 AI key ⇒ 回 {ok:true, skipped:true, note}；行状态零改动（保 done + 旧正文）、零网络零事件', async () => {
    const h = harness({ row: refineRow(), apiKey: '   ' });
    const r = await h.q.refineSummary(7, '指令');
    expect(r).toEqual({ ok: true, skipped: true, note: SUMMARY_NO_KEY_NOTE });
    expect(h.specs).toHaveLength(0);
    // F-1：不落 skipped、不发事件——旧纪要原文与可见性都保住，跳过只在信封里说
    expect(h.updates).toHaveLength(0);
    expect(h.events).toHaveLength(0);
  });

  it('配置读取崩 ⇒ {ok:false} + 真实原因 + 日志；绝不吞成 skipped、也零写行（F-1）', async () => {
    const h = harness({ row: refineRow(), chatConfigError: new Error('settings NOT_INITIALIZED') });
    const r = await h.q.refineSummary(7, '指令');
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain('NOT_INITIALIZED');
    expect(String(r.error)).not.toContain('未配置 AI API Key');
    expect(h.specs).toHaveLength(0);
    expect(h.updates).toHaveLength(0);
    expect(h.events).toHaveLength(0);
    expect(h.logs.join('\n')).toContain('id=7');
  });

  it('请求端口抛错 ⇒ {ok:false} + 真实原因；零写行零事件（不留在 running、旧纪要原样）', async () => {
    const h = harness({
      row: refineRow(),
      requestImpl: () => {
        throw new Error('boom: socket hang up');
      },
    });
    const r = await h.q.refineSummary(7, '指令');
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain('boom');
    expect(h.updates).toHaveLength(0); // 无 running 预写、无 failed 落库
    expect(h.events).toHaveLength(0);
    expect(h.logs.join('\n')).toContain('id=7');
  });

  it('停机纪律 · stop() 后起手即拒（不留 running 残行），零网络零写零事件', async () => {
    const h = harness({ row: refineRow() });
    h.q.stop();
    const r = await h.q.refineSummary(7, '指令');
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain('退出');
    expect(h.specs).toHaveLength(0);
    expect(h.updates).toHaveLength(0);
    expect(h.events).toHaveLength(0);
  });

  it('停机纪律 · 请求在途时 stop() ⇒ 结果被丢弃（零写零事件、旧纪要未被覆盖），回 {ok:false}', async () => {
    let release: ((r: SummaryParseResult) => void) | null = null;
    const h = harness({ row: refineRow(), requestImpl: () => new Promise<SummaryParseResult>((res) => (release = res)) });
    const p = h.q.refineSummary(7, '指令');
    await new Promise((r) => setImmediate(r));
    // 在途期零写行（F-1：不写 running）⇒ stop 后也没有 running 残行要等 boot 捡回
    expect(h.updates).toHaveLength(0);
    const writesBefore = h.updates.length;
    const eventsBefore = h.events.length;
    h.q.stop();
    release!({ ok: true, text: '不该落库的校订正文', trimmed: false });
    const r = await p;
    expect(r.ok).toBe(false);
    expect(String(r.error)).toContain('未保存');
    expect(h.updates).toHaveLength(writesBefore);
    expect(h.events).toHaveLength(eventsBefore);
    expect(h.updates.some((u) => u.patch.summary_text === '不该落库的校订正文')).toBe(false);
  });

  it('可多次调整（验收标准末条）：成功/失败后都释放在途集合，第二次基于最新一版', async () => {
    const h = harness({
      row: refineRow(),
      results: [
        { ok: false, error: 'HTTP 500', retryable: true },  // 第一枪失败
        { ok: true, text: '第一版校订', trimmed: false },    // 第二枪成功
        { ok: true, text: '第二版校订', trimmed: false },    // 第三枪成功
      ],
    });
    expect((await h.q.refineSummary(7, '指令一')).ok).toBe(false);
    expect(await h.q.refineSummary(7, '指令二')).toEqual({ ok: true });
    expect(await h.q.refineSummary(7, '指令三')).toEqual({ ok: true });
    expect(h.specs).toHaveLength(3); // 三枪三请求（失败后不被在途集合永久占住）
    const prompts = h.specs.map((s) => JSON.parse(s.body).messages[0].content as string);
    expect(prompts[2]).toContain('指令三');
  });
});
