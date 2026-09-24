/**
 * D-UI：callRecordings store 对 summary-event 的消费（四相位含 'skipped'，
 * 联合类型与主侧 summaryQueue.SummaryEvent.phase 对齐）。
 * D8-1 修复轮（F-2）扩钉 asr-progress：**同一个 attach 门**（preload 回调 → onEvent）
 * 也钉转写终态三路（done/failed/gating-skipped）复取该行——旧弹窗时代 asr 与纪要
 * 两分支各有一份「开着就重取」，载体迁移时 asr 那份漏改（双出处之一被删没），本文件
 * 把两条分支的门一并钉住，防止「只剩纪要会刷新」的静默回归。
 *
 * 走的是**真实接线路径**：store.attach() → electronAPI.onCallRecordingEvent(cb)
 * 捕获到的 cb 才是主进程事件进 store 的唯一门（onEvent 是内部函数、不对外暴露，
 * 从 cb 打事件等于把「 preload 回调 → onEvent 分支 → openDetail/refresh/notice」
 * 整条链端到端钉住，不是只测一个孤分支）。
 *
 * 钉三件事：
 *  ① 复核工作区开着且事件 id 命中 store.current → 重取该行（分级刷新，不离开工作区也能看到
 *     纪要状态变化——D-SUM 事件链渲染层消费的卡验收条件）；关/id 不命中都不许多取；
 *  ② failed/skipped 给短横幅指引（完整文案真源在行字段/主侧单一出处，store 不复制第二份）；
 *     running/done 不发横幅（skipped≠异常，静默跳过的解释在工作区里）；
 *  ③ 任何相位 refresh() 一次（列表/统计/运行态跟随）；detach() 后事件不再进门。
 * mock window.electronAPI（environment=node），零真实 IPC。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useCallRecordingsStore, type CallRecordingEvent } from '../src/stores/callRecordings';

let prevWindow: unknown;

interface HarnessCalls {
  get: number;
  list: number;
  state: number;
  stats: number;
}

function makeHarness(opts: { reviewOpen: boolean; currentId: number | null; reviewId?: number | null }) {
  const calls: HarnessCalls = { get: 0, list: 0, state: 0, stats: 0 };
  let captured: ((ev: CallRecordingEvent) => void) | null = null;
  let unsubscribed = false;
  (globalThis as Record<string, unknown>).window = {
    electronAPI: {
      callAudioGet: async (id: number) => {
        calls.get += 1;
        // 重取返回的行带上「纪要已跳过」形态：验证 current 被真替换而非只加计数
        return { ok: true, row: { id, asr_status: 'done', summary_status: 'skipped', summary_error: 'NOTE' }, playable: true };
      },
      callAudioList: async () => {
        calls.list += 1;
        return { ok: true, rows: [] };
      },
      callAudioGetState: async () => {
        calls.state += 1;
        return { ok: true };
      },
      callAudioStats: async () => {
        calls.stats += 1;
        return { ok: true, stats: { pending: 0 }, storage: {} };
      },
      // 真实订阅面：preload 把主进程事件转交给这个 callback；测试从它打进事件
      onCallRecordingEvent: (cb: (ev: CallRecordingEvent) => void) => {
        captured = cb;
        return () => {
          captured = null;
          unsubscribed = true;
        };
      },
    },
  };
  // 每个 harness 一个全新 pinia：同一 pinia 里 useCallRecordingsStore() 返回同一实例，
  // 第二个 harness 的 attach() 会因上一实例已订阅而短路，测的就不再是干净的一次挂载
  setActivePinia(createPinia());
  const store = useCallRecordingsStore();
  // D8-1：可见性字段随载体更名（dialogVisible→reviewVisible），本 harness 同步改对象、不放宽
  store.reviewVisible = opts.reviewOpen;
  store.current = opts.currentId != null ? ({ id: opts.currentId } as never) : null;
  // F-2（修复轮）：asr-progress 的门是 reviewId（openReviewWorkspace 置位、close 复位）；
  // 真实世界「行已加载」态下 reviewId===current.id，故缺省按 currentId 派生（与 store 生命周期一致），
  // 不新增第三个入参面；summary-event 读的是 current?.id，两门各钉各的。
  store.reviewId = opts.reviewId !== undefined ? opts.reviewId : (opts.reviewOpen ? opts.currentId : null);
  store.attach(); // App.vue 挂载时就是这一步；不 attach 就没有门
  const send = (ev: CallRecordingEvent): void => {
    expect(captured, 'attach() 后应已拿到 preload 事件回调').toBeTypeOf('function');
    (captured as (e: CallRecordingEvent) => void)(ev);
  };
  return { store, calls, send, isUnsubscribed: () => unsubscribed };
}

/** onEvent 里的 openDetail/refresh 都是异步 fire-and-forget：给足微任务+宏任务排空 */
async function flush(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
}

function summaryEv(phase: 'running' | 'done' | 'failed' | 'skipped', id = 7): CallRecordingEvent {
  return { type: 'summary-event', id, phase };
}

/** F-2：asr-progress 相位全集（终态三路 done/failed/gating-skipped，其余为进行中） */
type AsrPhase = 'start' | 'gating-skipped' | 'chunk-start' | 'chunk-done' | 'done' | 'failed' | 'retry-scheduled';
function asrEv(phase: AsrPhase, id = 7): CallRecordingEvent {
  return phase === 'failed'
    ? { type: 'asr-progress', id, phase, error: 'NET' }
    : { type: 'asr-progress', id, phase };
}

describe('callRecordings store：summary-event 分级刷新（D-UI，经 attach 端到端）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });

  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('工作区开着且 id 命中：重取 store.current（四相位都重取，running 也要让界面跟上）', async () => {
    for (const phase of ['running', 'done', 'failed', 'skipped'] as const) {
      const { store, calls, send } = makeHarness({ reviewOpen: true, currentId: 7 });
      send(summaryEv(phase));
      await flush();
      expect(calls.get, `phase=${phase}`).toBe(1);
      expect((store.current as { summary_status?: string }).summary_status).toBe('skipped');
    }
  });

  it('工作区开着但 id 不命中：不重取（别拿别人的事件覆盖正在看的那行）', async () => {
    const { store, calls, send } = makeHarness({ reviewOpen: true, currentId: 8 });
    send(summaryEv('done'));
    await flush();
    expect(calls.get).toBe(0);
    expect(calls.list).toBe(1); // refresh 照常
  });

  it('工作区关着：即使 current 残留命中 id 也不重取（事件不许偷重取；openDetail 也不翻可见性，D8-1）', async () => {
    const { store, calls, send } = makeHarness({ reviewOpen: false, currentId: 7 });
    send(summaryEv('skipped'));
    await flush();
    expect(calls.get).toBe(0);
  });

  it('任何相位都 refresh() 一次（列表/统计/运行态跟随），running 也不例外地多发一次重取以外的全量', async () => {
    const { calls, send } = makeHarness({ reviewOpen: false, currentId: null });
    send(summaryEv('running'));
    await flush();
    expect(calls.list).toBe(1);
    expect(calls.stats).toBe(1);
  });

  it('failed：warn 横幅点名记录与去处，文案不复制主侧完整 guard 文案', async () => {
    const { store, send } = makeHarness({ reviewOpen: false, currentId: null });
    send(summaryEv('failed'));
    await flush();
    expect(store.notice?.level).toBe('warn');
    expect(store.notice?.text).toContain('#7');
    expect(store.notice?.text).toContain('复核工作区');
  });

  it('skipped：横幅说「未生成+未上传+可手动」，口径是静默跳过而非报错', async () => {
    const { store, send } = makeHarness({ reviewOpen: false, currentId: null });
    send(summaryEv('skipped'));
    await flush();
    expect(store.notice?.level).toBe('warn');
    expect(store.notice?.text).toContain('未配置');
    expect(store.notice?.text).toContain('未上传');
    expect(store.notice?.text).not.toContain('失败');
  });

  it('running/done：不发横幅（进行中与成功都不是异常）', async () => {
    for (const phase of ['running', 'done'] as const) {
      const { store, send } = makeHarness({ reviewOpen: false, currentId: null });
      store.notice = null;
      send(summaryEv(phase));
      await flush();
      expect(store.notice, `phase=${phase}`).toBeNull();
    }
  });

  it('detach() 真实退订：preload 侧回调被摘门，store 不再持有任何订阅', async () => {
    const { store, isUnsubscribed } = makeHarness({ reviewOpen: true, currentId: 7 });
    store.detach();
    // 退订函数确实被调用过（unsubscribed 由 mock 的返回函数置位）；
    // 不伪造「已断开还打进事件」的假路径——摘门动作本身就是 App.vue 卸载要钉的契约
    expect(isUnsubscribed()).toBe(true);
    void store;
  });
});

describe('callRecordings store：asr-progress 终态三路复取（D8-1 修复轮 F-2，同一 attach 门）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });

  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('done/failed/gating-skipped 三路终态：工作区开着且 id 命中都重取该行（转写状态当场可见，不等列表刷新）', async () => {
    for (const phase of ['done', 'failed', 'gating-skipped'] as const) {
      const { calls, send } = makeHarness({ reviewOpen: true, currentId: 7 });
      send(asrEv(phase));
      await flush();
      expect(calls.get, `phase=${phase}`).toBe(1);
      expect(calls.list, `phase=${phase} 终态照常 refresh`).toBe(1);
    }
  });

  it('进行中相位（start/chunk-*/retry-scheduled）不重取也不全量 refresh（只轻量子状态，别把逐片进度做成风暴）', async () => {
    for (const phase of ['start', 'chunk-start', 'chunk-done', 'retry-scheduled'] as const) {
      const { calls, send } = makeHarness({ reviewOpen: true, currentId: 7 });
      send(asrEv(phase));
      await flush();
      expect(calls.get, `phase=${phase}`).toBe(0);
      expect(calls.list, `phase=${phase}`).toBe(0);
      expect(calls.state, `phase=${phase} loadState 照常`).toBeGreaterThan(0);
    }
  });

  it('门不变量：工作区关着不重取；开着但 id 不命中也不重取（别人的转写完成不许覆盖正在看的行）', async () => {
    const closed = makeHarness({ reviewOpen: false, currentId: 7 });
    closed.send(asrEv('done'));
    await flush();
    expect(closed.calls.get, '关着：不偷取').toBe(0);

    const other = makeHarness({ reviewOpen: true, currentId: 8 });
    other.send(asrEv('done'));
    await flush();
    expect(other.calls.get, 'id 不命中：不覆盖').toBe(0);
  });

  it('终态横幅不随复取新增而丢失：failed 点名失败、gating-skipped 点名未上传（旧行为回归钉）', async () => {
    const { store, send } = makeHarness({ reviewOpen: false, currentId: null });
    send(asrEv('failed'));
    await flush();
    expect(store.notice?.level).toBe('warn');
    expect(store.notice?.text).toContain('转写失败');
    expect(store.notice?.text).toContain('NET');

    const h2 = makeHarness({ reviewOpen: false, currentId: null });
    h2.send(asrEv('gating-skipped'));
    await flush();
    expect(h2.store.notice?.level).toBe('warn');
    expect(h2.store.notice?.text).toContain('未上传');
  });
});
