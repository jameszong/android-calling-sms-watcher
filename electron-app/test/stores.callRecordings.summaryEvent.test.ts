/**
 * D-UI：callRecordings store 对 summary-event 的消费（四相位含 'skipped'，
 * 联合类型与主侧 summaryQueue.SummaryEvent.phase 对齐）。
 *
 * 走的是**真实接线路径**：store.attach() → electronAPI.onCallRecordingEvent(cb)
 * 捕获到的 cb 才是主进程事件进 store 的唯一门（onEvent 是内部函数、不对外暴露，
 * 从 cb 打事件等于把「 preload 回调 → onEvent 分支 → openDetail/refresh/notice」
 * 整条链端到端钉住，不是只测一个孤分支）。
 *
 * 钉三件事：
 *  ① 复核弹窗开着且事件 id 命中 store.current → 重取该行（分级刷新，弹窗不关也能看到
 *     纪要状态变化——D-SUM 事件链渲染层消费的卡验收条件）；弹窗关/id 不命中都不许多取；
 *  ② failed/skipped 给短横幅指引（完整文案真源在行字段/主侧单一出处，store 不复制第二份）；
 *     running/done 不发横幅（skipped≠异常，静默跳过的解释在弹窗里）；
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

function makeHarness(opts: { dialogOpen: boolean; currentId: number | null }) {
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
  store.dialogVisible = opts.dialogOpen;
  store.current = opts.currentId != null ? ({ id: opts.currentId } as never) : null;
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

describe('callRecordings store：summary-event 分级刷新（D-UI，经 attach 端到端）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });

  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('弹窗开着且 id 命中：重取 store.current（四相位都重取，running 也要让弹窗跟上）', async () => {
    for (const phase of ['running', 'done', 'failed', 'skipped'] as const) {
      const { store, calls, send } = makeHarness({ dialogOpen: true, currentId: 7 });
      send(summaryEv(phase));
      await flush();
      expect(calls.get, `phase=${phase}`).toBe(1);
      expect((store.current as { summary_status?: string }).summary_status).toBe('skipped');
    }
  });

  it('弹窗开着但 id 不命中：不重取（别拿别人的事件覆盖正在看的那行）', async () => {
    const { store, calls, send } = makeHarness({ dialogOpen: true, currentId: 8 });
    send(summaryEv('done'));
    await flush();
    expect(calls.get).toBe(0);
    expect(calls.list).toBe(1); // refresh 照常
  });

  it('弹窗关着：即使 current 残留命中 id 也不重取（openDetail 会强开弹窗，不允许）', async () => {
    const { store, calls, send } = makeHarness({ dialogOpen: false, currentId: 7 });
    send(summaryEv('skipped'));
    await flush();
    expect(calls.get).toBe(0);
  });

  it('任何相位都 refresh() 一次（列表/统计/运行态跟随），running 也不例外地多发一次重取以外的全量', async () => {
    const { calls, send } = makeHarness({ dialogOpen: false, currentId: null });
    send(summaryEv('running'));
    await flush();
    expect(calls.list).toBe(1);
    expect(calls.stats).toBe(1);
  });

  it('failed：warn 横幅点名记录与去处，文案不复制主侧完整 guard 文案', async () => {
    const { store, send } = makeHarness({ dialogOpen: false, currentId: null });
    send(summaryEv('failed'));
    await flush();
    expect(store.notice?.level).toBe('warn');
    expect(store.notice?.text).toContain('#7');
    expect(store.notice?.text).toContain('复核弹窗');
  });

  it('skipped：横幅说「未生成+未上传+可手动」，口径是静默跳过而非报错', async () => {
    const { store, send } = makeHarness({ dialogOpen: false, currentId: null });
    send(summaryEv('skipped'));
    await flush();
    expect(store.notice?.level).toBe('warn');
    expect(store.notice?.text).toContain('未配置');
    expect(store.notice?.text).toContain('未上传');
    expect(store.notice?.text).not.toContain('失败');
  });

  it('running/done：不发横幅（进行中与成功都不是异常）', async () => {
    for (const phase of ['running', 'done'] as const) {
      const { store, send } = makeHarness({ dialogOpen: false, currentId: null });
      store.notice = null;
      send(summaryEv(phase));
      await flush();
      expect(store.notice, `phase=${phase}`).toBeNull();
    }
  });

  it('detach() 真实退订：preload 侧回调被摘门，store 不再持有任何订阅', async () => {
    const { store, isUnsubscribed } = makeHarness({ dialogOpen: true, currentId: 7 });
    store.detach();
    // 退订函数确实被调用过（unsubscribed 由 mock 的返回函数置位）；
    // 不伪造「已断开还打进事件」的假路径——摘门动作本身就是 App.vue 卸载要钉的契约
    expect(isUnsubscribed()).toBe(true);
    void store;
  });
});
