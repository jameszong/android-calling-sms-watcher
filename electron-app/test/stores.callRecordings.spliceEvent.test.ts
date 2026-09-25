/**
 * D7-6B：callRecordings store 对**采集分段实时事件**的消费（capture-blind / capture-restart）
 * 与在采侧四字段（blind / sealedSegments / restartAttempts / giveUp）的转发。
 *
 * 走真实接线路径（先例 stores.callRecordings.summaryEvent.test.ts）：store.attach() →
 * electronAPI.onCallRecordingEvent(cb) 捕获到的 cb 才是主进程事件进 store 的唯一门，
 * 从 cb 打事件＝把「preload 回调 → onEvent 分支 → loadState 回读 → 徽标文案」整条链端到端钉住。
 *
 * 钉四件事：
 *  ① capture-blind 只把**成因**存在事件侧，盲区本身以 getState 回读的 `blind` 为权威
 *     （事件说盲、状态说好 ⇒ 不显示盲区徽标，两口径不打架）；成因按 recordingId 门控，
 *     别通的残留成因不会贴到这一通上；
 *  ② capture-restart 成功只进在采横幅（不打扰），失败给一条能留住眼的告警——两处文案同一出处；
 *  ③ `restartLine` 以「该 recordingId 仍在在采列表」为门控（不靠清理靠判据：上一通的残留
 *     不会冒充这一通）；capturing/finalized 命中同 id 时事件侧残留顺手清干净；
 *  ④ detach() 真退订（订阅必须可退订红线）。
 * mock window.electronAPI（environment=node），零真实 IPC、零音频。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import {
  useCallRecordingsStore,
  type CallAudioActiveInfo,
  type CallRecordingEvent,
} from '../src/stores/callRecordings';

let prevWindow: unknown;

/** 在采一路（getState().active[] 的形状；D7-6 三字段 + F-5 giveUp 显式给出） */
function activeLeg(over: Partial<CallAudioActiveInfo> = {}): CallAudioActiveInfo {
  return {
    serial: 'R5CN90784DH',
    recordingId: 21,
    startedAt: 1_700_000_000_000,
    preArmed: false,
    source: 'voice-call',
    outPath: 'D:/录音/2026_138_out.raw.wav',
    conflictSuspect: false,
    sealedSegments: 0,
    restartAttempts: 0,
    blind: false,
    giveUp: false,
    ...over,
  };
}

function makeHarness(active: CallAudioActiveInfo[]) {
  let captured: ((ev: CallRecordingEvent) => void) | null = null;
  let unsubscribed = false;
  let stateCalls = 0;
  (globalThis as Record<string, unknown>).window = {
    electronAPI: {
      callAudioGetState: async () => {
        stateCalls += 1;
        return { ok: true, active, settings: {}, gating: { allowed: true, reason: '' } };
      },
      callAudioList: async () => ({ ok: true, rows: [] }),
      callAudioStats: async () => ({ ok: true, stats: { pending: 0 }, storage: {} }),
      onCallRecordingEvent: (cb: (ev: CallRecordingEvent) => void) => {
        captured = cb;
        return () => {
          captured = null;
          unsubscribed = true;
        };
      },
    },
  };
  setActivePinia(createPinia());
  const store = useCallRecordingsStore();
  store.attach();
  const send = (ev: CallRecordingEvent): void => {
    expect(captured, 'attach() 后应已拿到 preload 事件回调').toBeTypeOf('function');
    (captured as (e: CallRecordingEvent) => void)(ev);
  };
  return { store, send, stateCalls: () => stateCalls, isUnsubscribed: () => unsubscribed };
}

/** onEvent 里的 loadState/refresh 都是异步 fire-and-forget：给足微任务+宏任务排空 */
async function flush(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
}

const blindEv = (id = 21, reason: 'device-lost' | 'collector-dead' = 'device-lost'): CallRecordingEvent =>
  ({ type: 'capture-blind', id, serial: 'R5CN90784DH', reason });
const restartEv = (over: Partial<{ id: number; serial: string; segment: number; ok: boolean; attemptsLeft: number }> = {}): CallRecordingEvent =>
  ({ type: 'capture-restart', id: 21, serial: 'R5CN90784DH', segment: 2, ok: true, attemptsLeft: 2, ...over });

describe('callRecordings store：采集分段实时事件（D7-6B，经 attach 端到端）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });

  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('capture-blind：只存成因并回读状态；状态说盲 ⇒ 出盲区徽标（带成因），正常单路 ⇒ null', async () => {
    const { store, send, stateCalls } = makeHarness([activeLeg({ blind: true, sealedSegments: 1, restartAttempts: 1 })]);
    send(blindEv());
    await flush();
    expect(stateCalls()).toBeGreaterThan(0); // 事件后必回读（盲区权威在状态，不在事件）
    const a = store.activeList[0];
    const hint = store.activeLiveHint(a);
    expect(hint?.type).toBe('warning');
    expect(hint?.text).toBe('采集盲区（设备失联）：等待设备重连');
    // 盲着不说「已续录」（说人在录＝假元件）
    expect(hint?.text).not.toContain('已续录');
  });

  it('F-5 giveUp：状态回读 giveUp=true ⇒ 盲区徽标收敛为「额度已用尽、不再重试」（不再承诺重连）', async () => {
    const { store, send } = makeHarness([
      activeLeg({ blind: true, sealedSegments: 1, restartAttempts: 3, giveUp: true }),
    ]);
    send(blindEv());
    await flush();
    const hint = store.activeLiveHint(store.activeList[0]);
    expect(hint?.type).toBe('warning');
    expect(hint?.text).toBe('采集盲区（设备失联）：重启额度已用尽，不再重试');
    expect(hint?.text).not.toContain('等待设备重连'); // 后端已停手，旧文案＝乐观谎
    expect(hint?.text).not.toContain('已续录');
    expect(hint?.note).toContain('不会再尝试续录');
  });

  it('两口径不打架：事件说盲但状态 blind=false ⇒ 不出盲区徽标（事件只补成因，不是权威）', async () => {
    const { store, send } = makeHarness([activeLeg({ blind: false })]);
    send(blindEv());
    await flush();
    expect(store.activeLiveHint(store.activeList[0])).toBeNull();
  });

  it('成因按 recordingId 门控：别通的 capture-blind 不会把成因贴到这一通上', async () => {
    const { store, send } = makeHarness([activeLeg({ blind: true })]);
    send(blindEv(999, 'collector-dead'));
    await flush();
    const hint = store.activeLiveHint(store.activeList[0]);
    // 成因不匹配 ⇒ 只说盲区，不谎报「采集进程已退出」
    expect(hint?.text).toBe('采集盲区：等待设备重连');
  });

  it('capture-restart 成功：进在采横幅（带设备前缀）、不发告警（文案单源 captureRestartText）', async () => {
    const { store, send } = makeHarness([activeLeg({ sealedSegments: 1, restartAttempts: 1 })]);
    store.notice = null;
    send(restartEv({ ok: true, segment: 2, attemptsLeft: 2 }));
    await flush();
    expect(store.restartLine).toBe('R5CN90784DH：已自动重启续录（第 2 段，剩余额度 2）');
    expect(store.restartFailed).toBe(false);
    expect(store.notice).toBeNull();
  });

  it('F-4 capture-restart 失败：告警与横幅**逐字同一串**（含设备前缀），横幅警示色、额度用尽补下一步', async () => {
    const { store, send } = makeHarness([activeLeg({ sealedSegments: 1, restartAttempts: 2 })]);
    send(restartEv({ ok: false, segment: 3, attemptsLeft: 0 }));
    await flush();
    expect(store.notice?.level).toBe('warn');
    expect(store.notice?.text).toContain('R5CN90784DH');
    expect(store.notice?.text).toContain('自动重启失败（第 3 段，剩余额度 0）');
    expect(store.notice?.text).toContain('额度用尽');
    expect(store.restartFailed).toBe(true);
    // 同一函数、同一事件对象 ⇒ 两处逐字相同（旧钉是「告警拼前缀 + 横幅无前缀」的非对称关系）
    expect(store.restartLine).toBe(store.notice?.text);
  });

  it('F-4 双设备各自在采：前缀点名是哪一路重启（不会看成一通反复重启）', async () => {
    const { store, send } = makeHarness([
      activeLeg({ recordingId: 21, serial: 'R5CN90784DH' }),
      activeLeg({ recordingId: 22, serial: 'ABC1234567' }),
    ]);
    send(restartEv({ id: 22, serial: 'ABC1234567', ok: true, segment: 2, attemptsLeft: 3 }));
    await flush();
    expect(store.restartLine).toBe('ABC1234567：已自动重启续录（第 2 段，剩余额度 3）');
    send(restartEv({ id: 21, ok: false, segment: 3, attemptsLeft: 1 }));
    await flush();
    expect(store.restartLine).toBe('R5CN90784DH：自动重启失败（第 3 段，剩余额度 1）');
  });

  it('restartLine 门控=该行仍在在采列表：上一通的残留事件不冒充这一通', async () => {
    const { store, send } = makeHarness([activeLeg({ recordingId: 22 })]);
    send(restartEv({ id: 21, ok: true }));
    await flush();
    expect(store.restartLine).toBeNull();
    expect(store.restartFailed).toBe(false);
  });

  it('状态回读到 sealed/restart 计数 ⇒ 续录徽标（非盲区态）', async () => {
    const { store, send } = makeHarness([activeLeg({ sealedSegments: 2, restartAttempts: 1 })]);
    send(restartEv({ ok: true }));
    await flush();
    const hint = store.activeLiveHint(store.activeList[0]);
    expect(hint?.type).toBe('info');
    expect(hint?.text).toBe('已续录（定格 2 段·重启 1 次）');
  });

  it('新一通开始（capturing）与封存（finalized）：事件侧残留一并作废', async () => {
    const { store, send } = makeHarness([activeLeg()]);
    send(blindEv());
    send(restartEv({ ok: false, attemptsLeft: 0 }));
    await flush();
    expect(store.restartLine).not.toBeNull();
    send({ type: 'capturing', id: 21, serial: 'R5CN90784DH' } as CallRecordingEvent);
    await flush();
    expect(store.restartLine).toBeNull();
    expect(store.restartFailed).toBe(false);

    // finalized（命中 id）同样清干净：封存后横幅不该还挂着重启结局
    const h2 = makeHarness([activeLeg()]);
    h2.send(restartEv({ ok: true }));
    await flush();
    expect(h2.store.restartLine).not.toBeNull();
    h2.send({ type: 'finalized', id: 21, serial: 'R5CN90784DH', masterPath: 'D:/m.wav', capturedSec: 100, truncated: false } as CallRecordingEvent);
    await flush();
    expect(h2.store.restartLine).toBeNull();
  });

  it('detach() 真实退订：preload 侧回调被摘门', async () => {
    const { store, isUnsubscribed } = makeHarness([activeLeg()]);
    store.detach();
    expect(isUnsubscribed()).toBe(true);
  });
});