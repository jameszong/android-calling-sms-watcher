/**
 * P1-U1（2026-11-23）先红测试：stores/ec20 —— EC20 渲染层 store。
 *
 * 钉死：
 *  ① 轮询：start() 首拉一次 status+list 并起定时器；stop() 清定时器，
 *     卸载后不再发 IPC（无事件流，U1 只用轮询）；
 *  ② 信封直用：status/list/reconnect/smsSend 全部 envelope 转发，零字符串嗅探；
 *     rejection 归并 {ok:false,error} 不冒出；
 *  ③ sendSms 诚实：ok/error 原样转发，绝不本地伪造 delivered；
 *  ④ 标签合并：ec20 devices 提供 labelFor 扩展——`ec20:` 键走 ec20 标签表，
 *     非 ec20 键回落 devices store 原逻辑，ADB 行为零变化；
 *  ⑤ 无 any：全部走 types.d.ts 全局别名（ElectronAPI.Ec20Status 等）。
 *
 * mock window.electronAPI（environment=node），零真实 IPC/串口。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useEc20Store } from '../src/stores/ec20';

let prevWindow: unknown;

function mockElectronAPI(handlers: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).window = { electronAPI: handlers };
}

const STOPPED_STATUS = {
  state: 'stopped',
  displayName: null,
  imeiMasked: null,
  phone: null,
  phoneSource: null,
  simIdentity: null,
  operator: null,
  signal: null,
  signalDbm: null,
  registration: null,
  registrationStat: null,
  atPort: null,
  firmware: null,
  sim: null,
  lastError: null,
  lastErrorCode: null,
  lastSeenMs: null,
};

const READY_STATUS = {
  ...STOPPED_STATUS,
  state: 'ready',
  displayName: 'EC20 尾号1234',
  imeiMasked: '***********1234',
  operator: '中国电信',
  signal: 20,
  signalDbm: -73,
  registration: 'registered',
  registrationStat: 1,
  atPort: 'COM5',
};

const DEVICE_ROW = {
  imeiMasked: '***********1234',
  displayName: 'EC20 尾号1234',
  phoneNumber: '13800001234',
  phoneSource: 'cnum' as const,
  simIdentity: null,
  firmware: 'FW1',
  lastAtPort: 'COM5',
  lastSeenMs: 1700000000000,
  enabled: true,
  recordingEnabled: true,
};

const IDLE_CALL = {
  phase: 'idle' as const,
  callId: null,
  callStatus: null,
  direction: null,
  number: null,
  startedAtMs: null,
  audio: 'off' as const,
  recording: false,
  lastError: null,
};

const INCOMING_CALL = {
  ...IDLE_CALL,
  phase: 'incoming' as const,
  callId: 7,
  callStatus: 'ringing' as const,
  direction: '呼入' as const,
  number: '13900001111',
  startedAtMs: 1700000000000,
};

const ACTIVE_CALL = {
  ...IDLE_CALL,
  phase: 'active' as const,
  callId: 7,
  callStatus: 'active' as const,
  direction: '呼入' as const,
  number: '13900001111',
  startedAtMs: 1700000000000,
  audio: 'running' as const,
  recording: true,
};

function bridges(over: Record<string, unknown> = {}) {
  return {
    ec20Status: async () => ({ ok: true, status: READY_STATUS }),
    ec20List: async () => ({ ok: true, devices: [DEVICE_ROW] }),
    ec20Reconnect: async () => ({ ok: true, status: READY_STATUS, error: null }),
    ec20SmsSend: async () => ({ ok: true, outboxId: 'o1', status: 'submitted' }),
    ec20CallState: async () => ({ ok: true, state: IDLE_CALL }),
    ec20CallDial: async () => ({ ok: true, state: IDLE_CALL }),
    ec20CallAnswer: async () => ({ ok: true, state: IDLE_CALL }),
    ec20CallReject: async () => ({ ok: true, state: IDLE_CALL }),
    ec20CallHangup: async () => ({ ok: true, state: IDLE_CALL }),
    ...over,
  };
}

describe('ec20 store（P1-U1）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  /* ---------------- ① 轮询生命周期 ---------------- */

  it('start：立即首拉 status+list；stop：清定时器不再发 IPC', async () => {
    let statusCalls = 0;
    let listCalls = 0;
    mockElectronAPI(
      bridges({
        ec20Status: async () => {
          statusCalls += 1;
          return { ok: true, status: READY_STATUS };
        },
        ec20List: async () => {
          listCalls += 1;
          return { ok: true, devices: [DEVICE_ROW] };
        },
      }),
    );
    const store = useEc20Store();
    store.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls).toBe(1);
    expect(listCalls).toBe(1);
    expect(store.status?.state).toBe('ready');
    expect(store.devices).toHaveLength(1);

    // 推进一个轮询周期 → 再拉一次（list 不每轮刷——状态高频、列表低频）
    await vi.advanceTimersByTimeAsync(5000);
    expect(statusCalls).toBeGreaterThanOrEqual(2);

    store.stop();
    const before = statusCalls;
    await vi.advanceTimersByTimeAsync(20000);
    expect(statusCalls).toBe(before); // stop 后零 IPC
  });

  it('重复 start 不叠定时器；stop 幂等', async () => {
    let statusCalls = 0;
    mockElectronAPI(
      bridges({
        ec20Status: async () => {
          statusCalls += 1;
          return { ok: true, status: READY_STATUS };
        },
      }),
    );
    const store = useEc20Store();
    store.start();
    store.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(statusCalls).toBe(1);
    store.stop();
    store.stop();
    await vi.advanceTimersByTimeAsync(20000);
    expect(statusCalls).toBe(1);
  });

  /* ---------------- ② 信封直用 + rejection 归并 ---------------- */

  it('status 信封 {ok:false,status,error} → lastError 记录、status 仍落快照', async () => {
    mockElectronAPI(
      bridges({
        ec20Status: async () => ({ ok: false, status: STOPPED_STATUS, error: '服务未启动' }),
      }),
    );
    const store = useEc20Store();
    await store.refreshStatus();
    expect(store.status?.state).toBe('stopped');
    expect(store.lastError).toBe('服务未启动');
  });

  it('status/list rejection 各自归并 lastError/devicesError，不冒出（错误通道分离）', async () => {
    mockElectronAPI(
      bridges({
        ec20Status: async () => {
          throw new Error('ipc dead');
        },
        ec20List: async () => {
          throw new Error('ipc dead');
        },
      }),
    );
    const store = useEc20Store();
    await expect(store.refreshStatus()).resolves.toBeUndefined();
    expect(store.lastError).toBe('ipc dead');
    await expect(store.refreshDevices()).resolves.toBeUndefined();
    // 2026-11-25 评审修订：列表通道错误独立记 devicesError——status 成功不该
    // 清掉列表错误、列表失败也不该冒充状态错误（两通道各记各的）。
    expect(store.devicesError).toBe('ipc dead');
  });

  it('reconnect：{ok,status,error} 直用 + 成功后刷新状态', async () => {
    let reconnectCalls = 0;
    mockElectronAPI(
      bridges({
        ec20Reconnect: async () => {
          reconnectCalls += 1;
          return { ok: true, status: READY_STATUS, error: null };
        },
      }),
    );
    const store = useEc20Store();
    const r = await store.reconnect();
    expect(r.ok).toBe(true);
    expect(reconnectCalls).toBe(1);
    expect(store.status?.state).toBe('ready');
  });

  it('reconnect 失败信封与 rejection 都归并 {ok:false,error}', async () => {
    mockElectronAPI(
      bridges({
        ec20Reconnect: async () => ({ ok: false, status: STOPPED_STATUS, error: '无可用串口' }),
      }),
    );
    const store = useEc20Store();
    expect(await store.reconnect()).toEqual({ ok: false, error: '无可用串口' });
    mockElectronAPI({
      ec20Reconnect: async () => {
        throw new Error('gone');
      },
    });
    expect(await store.reconnect()).toEqual({ ok: false, error: 'gone' });
  });

  /* ---------------- ③ sendSms 诚实转发 ---------------- */

  it('sendSms：submitted 原样转发；不伪造 delivered', async () => {
    mockElectronAPI(bridges());
    const store = useEc20Store();
    const r = await store.sendSms({ destination: '13900001111', text: '你好' });
    expect(r.ok).toBe(true);
    expect(r.status).toBe('submitted');
    expect(r.outboxId).toBe('o1');
    expect(r.status).not.toBe('delivered');
  });

  it('sendSms：失败信封原样（含 error 原文）；rejection 归并失败信封', async () => {
    mockElectronAPI(
      bridges({
        ec20SmsSend: async () => ({ ok: false, outboxId: 'o2', status: 'failed', error: '网络拥塞（CMS:42）' }),
      }),
    );
    const store = useEc20Store();
    const r = await store.sendSms({ destination: '13900001111', text: 'x' });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('网络拥塞');
    mockElectronAPI({
      ec20SmsSend: async () => {
        throw new Error('ipc gone');
      },
    });
    const r2 = await store.sendSms({ destination: '13900001111', text: 'x' });
    expect(r2.ok).toBe(false);
    expect(r2.error).toBe('ipc gone');
  });

  /* ---------------- ④ 标签合并 ---------------- */

  it('labelFor：ec20: 键走 ec20 标签表（display_name），非 ec20 键回落', () => {
    mockElectronAPI(bridges());
    const store = useEc20Store();
    store.devices = [DEVICE_ROW];
    expect(store.labelFor('ec20:1234')).toBe('EC20 尾号1234');
    expect(store.labelFor('emulator-5554')).toBe('emulator-5554');
    // 任何标签都不含 15 位完整 IMEI
    expect(store.labelFor('ec20:1234')).not.toMatch(/\d{15}/);
  });

  it('labelFor：生产形状 ec20:<15位IMEI> 按尾4解析，miss 回退 EC20 尾号，绝不原样穿透', () => {
    mockElectronAPI(bridges());
    const store = useEc20Store();
    store.devices = [DEVICE_ROW]; // 尾 1234
    expect(store.labelFor('ec20:8613800001234')).toBe('EC20 尾号1234');
    const miss = store.labelFor('ec20:8613800009999');
    expect(miss).toBe('EC20 尾号9999');
    expect(miss).not.toMatch(/\d{15}/);
    expect(miss).not.toBe('ec20:8613800009999');
  });
});

/* ============================== P1-S3b：通话态轮询 + 动作 ============================== */

describe('ec20 store 通话（P1-S3b）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('startCallPoll 首拉 callState 并起 1s 轮询；stopCallPoll 清定时器零 IPC', async () => {
    let calls = 0;
    mockElectronAPI(
      bridges({
        ec20CallState: async () => {
          calls += 1;
          return { ok: true, state: IDLE_CALL };
        },
      }),
    );
    const store = useEc20Store();
    store.startCallPoll();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    expect(store.callState?.phase).toBe('idle');
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toBeGreaterThanOrEqual(3);
    store.stopCallPoll();
    const before = calls;
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toBe(before);
  });

  it('callPoll 引用计数：面板+横幅同时订阅，一次 stopCallPoll 不停轮询', async () => {
    let calls = 0;
    mockElectronAPI(
      bridges({
        ec20CallState: async () => {
          calls += 1;
          return { ok: true, state: IDLE_CALL };
        },
      }),
    );
    const store = useEc20Store();
    store.startCallPoll();
    store.startCallPoll();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBeGreaterThanOrEqual(1);
    store.stopCallPoll(); // 还剩一个订阅者
    await vi.advanceTimersByTimeAsync(2000);
    const mid = calls;
    expect(mid).toBeGreaterThan(1); // 仍在轮询
    store.stopCallPoll(); // 归零停
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toBe(mid);
  });

  it('ec20CallState 信封直用：{ok:true,state} 落到 callState；{ok:false} 也落 state', async () => {
    mockElectronAPI(
      bridges({
        ec20CallState: async () => ({ ok: true, state: INCOMING_CALL }),
      }),
    );
    const store = useEc20Store();
    await store.refreshCallState();
    expect(store.callState?.phase).toBe('incoming');
    expect(store.callState?.number).toBe('13900001111');

    mockElectronAPI(
      bridges({
        ec20CallState: async () => ({ ok: false, state: IDLE_CALL, error: '服务未启动' }),
      }),
    );
    await store.refreshCallState();
    expect(store.callState?.phase).toBe('idle');
  });

  it('ec20CallState rejection → callState=null（诚实失联，不冒异常）', async () => {
    mockElectronAPI(
      bridges({
        ec20CallState: async () => {
          throw new Error('ipc dead');
        },
      }),
    );
    const store = useEc20Store();
    await expect(store.refreshCallState()).resolves.toBeUndefined();
    expect(store.callState).toBeNull();
  });

  it('dial 成功信封落 state；rejection 归并 {ok:false,state,error} 不冒异常', async () => {
    mockElectronAPI(
      bridges({
        ec20CallDial: async () => ({ ok: true, state: { ...IDLE_CALL, phase: 'dialing', number: '139' } }),
      }),
    );
    const store = useEc20Store();
    const r = await store.dial({ number: '139' });
    expect(r.ok).toBe(true);
    expect(store.callState?.phase).toBe('dialing');

    mockElectronAPI(
      bridges({
        ec20CallDial: async () => {
          throw new Error('ipc gone');
        },
      }),
    );
    const r2 = await store.dial({ number: '139' });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toBe('ipc gone');
    expect(r2.state).toBeDefined();
  });

  it('dial 无桥 → {ok:false,error:Electron 桥不可用}，state 不落 null', async () => {
    (globalThis as Record<string, unknown>).window = {}; // 无 electronAPI
    const store = useEc20Store();
    const r = await store.dial({ number: '1' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('Electron 桥不可用');
    expect(r.state).toBeDefined();
  });

  it('answer/reject/hangup 三动作各转发对应桥方法；失败信封原样', async () => {
    const calls: string[] = [];
    mockElectronAPI(
      bridges({
        ec20CallAnswer: async () => {
          calls.push('answer');
          return { ok: true, state: ACTIVE_CALL };
        },
        ec20CallReject: async () => {
          calls.push('reject');
          return { ok: false, state: IDLE_CALL, error: 'CHUP failed' };
        },
        ec20CallHangup: async () => {
          calls.push('hangup');
          return { ok: true, state: IDLE_CALL };
        },
      }),
    );
    const store = useEc20Store();
    const a = await store.answer();
    expect(a.ok).toBe(true);
    expect(store.callState?.phase).toBe('active');
    const r = await store.reject();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('CHUP failed');
    const h = await store.hangup();
    expect(h.ok).toBe(true);
    expect(calls).toEqual(['answer', 'reject', 'hangup']);
  });

  it('无 electronAPI 时 answer/reject/hangup 同口径归并', async () => {
    (globalThis as Record<string, unknown>).window = {};
    const store = useEc20Store();
    for (const fn of [store.answer, store.reject, store.hangup]) {
      const r = await fn();
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toBe('Electron 桥不可用');
    }
  });

  it('stop() 连通话轮询一起清（幂等）', async () => {
    let calls = 0;
    mockElectronAPI(
      bridges({
        ec20CallState: async () => {
          calls += 1;
          return { ok: true, state: IDLE_CALL };
        },
      }),
    );
    const store = useEc20Store();
    store.start();
    store.startCallPoll();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBeGreaterThanOrEqual(1);
    store.stop();
    const before = calls;
    await vi.advanceTimersByTimeAsync(10000);
    expect(calls).toBe(before);
  });

  /* ---- 终态本地关闭（S3b：会话级标记，按 endMs 键控；轮询不复活已关闭的终态） ---- */

  const TERMINAL_IDLE = {
    ...IDLE_CALL,
    terminalStatus: 'busy' as const,
    terminalReason: 'remote-busy' as const,
    endMs: 1700000001234,
  };

  it('dismissCallTerminal 关闭当前终态：callState 置 null 且轮询回来不再复活', async () => {
    mockElectronAPI(
      bridges({
        ec20CallState: async () => ({ ok: true, state: TERMINAL_IDLE }),
      }),
    );
    const store = useEc20Store();
    store.startCallPoll();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.callState?.terminalStatus).toBe('busy');

    store.dismissCallTerminal();
    expect(store.callState?.terminalStatus).toBeNull();
    expect(store.callState?.endMs).toBeNull();

    // 后端仍保留同一终态（同一 endMs）：轮询回来不得复活
    await vi.advanceTimersByTimeAsync(3000);
    expect(store.callState?.terminalStatus).toBeNull();
    store.stopCallPoll();
  });

  it('已关闭的终态在新终态（不同 endMs）出现时恢复显示', async () => {
    let state: typeof IDLE_CALL & {
      terminalStatus?: string | null;
      terminalReason?: string | null;
      endMs?: number | null;
    } = TERMINAL_IDLE;
    mockElectronAPI(
      bridges({
        ec20CallState: async () => ({ ok: true, state }),
      }),
    );
    const store = useEc20Store();
    await store.refreshCallState();
    store.dismissCallTerminal();
    expect(store.callState?.terminalStatus).toBeNull();

    // 下一通电话产生新终态（endMs 不同）→ 旧的 dismissed 标记不再压制
    state = { ...TERMINAL_IDLE, terminalStatus: 'no_answer', endMs: 1700000009999 };
    await store.refreshCallState();
    expect(store.callState?.terminalStatus).toBe('no_answer');
    expect(store.callState?.endMs).toBe(1700000009999);
  });

  it('终态被后端清空（新通话起点/无终态）后，dismissed 标记自动复位', async () => {
    let state: typeof IDLE_CALL & {
      terminalStatus?: string | null;
      terminalReason?: string | null;
      endMs?: number | null;
    } = TERMINAL_IDLE;
    mockElectronAPI(
      bridges({
        ec20CallState: async () => ({ ok: true, state }),
      }),
    );
    const store = useEc20Store();
    await store.refreshCallState();
    store.dismissCallTerminal();

    // 后端清掉终态（如用户又拨了一通）→ 标记复位
    state = IDLE_CALL;
    await store.refreshCallState();

    // 同一 endMs 的终态若再次出现（控制器重建重放），因标记已复位会重新显示——
    // 这不可区分于「复活」，但复位语义保证标记不会泄漏到无关终态上。
    state = TERMINAL_IDLE;
    await store.refreshCallState();
    expect(store.callState?.terminalStatus).toBe('busy');
  });

  it('dismissCallTerminal 在无终态时为幂等 no-op（不置乱 callState）', async () => {
    mockElectronAPI(
      bridges({
        ec20CallState: async () => ({ ok: true, state: IDLE_CALL }),
      }),
    );
    const store = useEc20Store();
    await store.refreshCallState();
    store.dismissCallTerminal();
    expect(store.callState?.phase).toBe('idle');
    expect(store.callState?.terminalStatus ?? null).toBeNull();
  });
});

/* ============================== 浮层化改版修复（2026-11-25 评审）：热插拔/列表刷新 ============================== */

describe('ec20 store 热插拔与列表保活（浮层化评审修复）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('轮询每 tick 刷新列表（不只刷 status）：首插/重连后 devices 能长出启用行', async () => {
    let listCalls = 0;
    let devices: unknown[] = [];
    mockElectronAPI(
      bridges({
        ec20List: async () => {
          listCalls += 1;
          return { ok: true, devices };
        },
      }),
    );
    const store = useEc20Store();
    store.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.devices).toHaveLength(0);

    // 首次插入：下一个轮询 tick 列表必须刷新出启用行（连接开关可用）
    devices = [DEVICE_ROW];
    await vi.advanceTimersByTimeAsync(5000);
    expect(listCalls).toBeGreaterThanOrEqual(2);
    expect(store.devices).toHaveLength(1);
    expect(store.devices[0].enabled).toBe(true);

    store.stop();
  });

  it('ec20List 信封 ok:false → 不清空最后一份好列表，错误另记 devicesError', async () => {
    let failList = false;
    mockElectronAPI(
      bridges({
        ec20List: async () => {
          if (failList) return { ok: false, devices: [], error: '列表查询失败' };
          return { ok: true, devices: [DEVICE_ROW] };
        },
      }),
    );
    const store = useEc20Store();
    store.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.devices).toHaveLength(1);

    // 下一轮 poll 列表失败：last-good 必须保住（否则连接开关/图标会假丢设备）
    failList = true;
    await vi.advanceTimersByTimeAsync(5000);
    expect(store.devices).toHaveLength(1); // 不被 [] 覆盖
    expect(store.devicesError).toBe('列表查询失败');
    // 列表错误不得污染 status 通道的 lastError（两通道错误分离——评审要求）
    expect(store.lastError).toBeNull();

    // 恢复后再刷回好表，devicesError 复位
    failList = false;
    await vi.advanceTimersByTimeAsync(5000);
    expect(store.devices).toHaveLength(1);
    expect(store.devicesError).toBeNull();

    store.stop();
  });

  it('ec20List rejection → 不清空 devices；devicesError 记录', async () => {
    let rejectList = false;
    mockElectronAPI(
      bridges({
        ec20List: async () => {
          if (rejectList) throw new Error('ipc dead');
          return { ok: true, devices: [DEVICE_ROW] };
        },
      }),
    );
    const store = useEc20Store();
    store.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.devices).toHaveLength(1);

    rejectList = true;
    await vi.advanceTimersByTimeAsync(5000);
    expect(store.devices).toHaveLength(1);
    expect(store.devicesError).toBe('ipc dead');

    store.stop();
  });

  it('ok:false 且带 devices 字段也不采用（信封失败即不信任载荷）', async () => {
    mockElectronAPI(
      bridges({
        ec20List: async () => ({ ok: false, devices: [{ ...DEVICE_ROW, enabled: false }], error: 'partial' }),
      }),
    );
    const store = useEc20Store();
    store.devices = [DEVICE_ROW]; // last-good
    await store.refreshDevices();
    expect(store.devices[0].enabled).toBe(true); // 仍保 last-good
    expect(store.devicesError).toBe('partial');
  });
});

/* ============================== EC20-U2：宿主音频端点 / 手动号码 / 通知点击 ============================== */

describe('ec20 store 音频端点与本机号码（EC20-U2）', () => {
  const AUDIO_DEVS = {
    ok: true,
    inputs: [
      { id: 'mic-a', guid: '{A}', name: '耳机麦', kind: 'input', isDefault: false, isEc20: false },
      { id: 'mic-ec20', guid: '{E}', name: 'EC20', kind: 'input', isDefault: false, isEc20: true },
    ],
    outputs: [
      { id: 'spk-a', guid: '{B}', name: '耳机扬', kind: 'output', isDefault: false, isEc20: false },
    ],
  };
  const SETTINGS_OK = {
    ec20_host_mic: 'mic-a',
    ec20_host_speaker: 'spk-a',
    ec20_phone_number: '13911112222',
  };

  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('refreshAudioDevices：信封直用落 inputs/outputs；桥缺席/rejection 归并不冒异常', async () => {
    mockElectronAPI(
      bridges({
        ec20AudioDevices: async () => AUDIO_DEVS,
      }),
    );
    const store = useEc20Store();
    await store.refreshAudioDevices();
    expect(store.audioInputs).toHaveLength(2);
    expect(store.audioOutputs).toHaveLength(1);

    mockElectronAPI(
      bridges({
        ec20AudioDevices: async () => {
          throw new Error('enum dead');
        },
      }),
    );
    await expect(store.refreshAudioDevices()).resolves.toBeUndefined();
    expect(store.lastError).toBe('enum dead');
    // 桥方法未提供（Nick 未落地）→ 静默无候选，不抛
    mockElectronAPI(bridges());
    const store2 = useEc20Store();
    await expect(store2.refreshAudioDevices()).resolves.toBeUndefined();
    expect(store2.audioInputs).toEqual([]);
  });

  it('saveEc20Prefs：只写宿主端点两键（本机号码已迁 ec20:simPhoneSet）', async () => {
    let savedKv: Record<string, string> | null = null;
    mockElectronAPI(
      bridges({
        settingsSave: async (input: { kv: Record<string, string> }) => {
          savedKv = input.kv;
          return { ok: true, saved: Object.keys(input.kv) };
        },
      }),
    );
    const store = useEc20Store();
    store.hostMicId = 'mic-a';
    store.hostSpkId = 'spk-a';
    const r = await store.saveEc20Prefs();
    expect(r.ok).toBe(true);
    expect(savedKv).toEqual({
      ec20_host_mic: 'mic-a',
      ec20_host_speaker: 'spk-a',
    });
    // 本机号码绝不随 settings:save 落库（已迁 SIM 档案）
    expect(savedKv).not.toHaveProperty('ec20_phone_number');
    // 清空选择 = 写 ''（「未选择」可持久）
    store.hostMicId = '';
    const r2 = await store.saveEc20Prefs();
    expect(r2.ok).toBe(true);
    expect((savedKv as Record<string, string> | null)?.ec20_host_mic).toBe('');
  });

  it('loadEc20Prefs：不再读 ec20_phone_number（本机号码已迁 SIM 档案）', async () => {
    mockElectronAPI(
      bridges({
        settingsGet: async () => ({ ok: true, settings: SETTINGS_OK }),
      }),
    );
    const store = useEc20Store();
    await store.loadEc20Prefs();
    expect(store.hostMicId).toBe('mic-a');
    expect(store.hostSpkId).toBe('spk-a');
    // 本机号码不再从 settings 读，也不再以任何形式暴露 manualPhone 字段
    // （评审修复 2026-11-25：单一有效源 = status.phone，后端 resolveEffectivePhone 已合并）
    expect('manualPhone' in store).toBe(false);
  });

  it('setSimPhone：成功信封落 status（phone/phoneSource/simIdentity 即时反映）', async () => {
    const UPDATED_STATUS = {
      ...READY_STATUS,
      phone: '13900001111',
      phoneSource: 'sim-manual' as const,
      simIdentity: { kind: 'iccid' as const, masked: 'ICCID ••••1234' },
    };
    let calledWith: { phone: string } | null = null;
    mockElectronAPI(
      bridges({
        ec20SimPhoneSet: async (input: { phone: string }) => {
          calledWith = input;
          return { ok: true, status: UPDATED_STATUS };
        },
      }),
    );
    const store = useEc20Store();
    const r = await store.setSimPhone('13900001111');
    expect(r.ok).toBe(true);
    expect(calledWith).toEqual({ phone: '13900001111' });
    // status 立即刷新（不等到下个轮询）
    expect(store.status?.phone).toBe('13900001111');
    expect(store.status?.phoneSource).toBe('sim-manual');
    expect(store.status?.simIdentity?.masked).toBe('ICCID ••••1234');
  });

  it('setSimPhone：空串 = 清空（透传不拦截）', async () => {
    let calledWith: { phone: string } | null = null;
    mockElectronAPI(
      bridges({
        ec20SimPhoneSet: async (input: { phone: string }) => {
          calledWith = input;
          return { ok: true, status: { ...READY_STATUS, phone: null, phoneSource: null } };
        },
      }),
    );
    const store = useEc20Store();
    const r = await store.setSimPhone('   ');
    expect(r.ok).toBe(true);
    expect(calledWith).toEqual({ phone: '   ' });
  });

  it('setSimPhone：失败信封/rejection 归并 {ok:false,error} 不冒异常', async () => {
    mockElectronAPI(
      bridges({
        ec20SimPhoneSet: async () => ({ ok: false, error: '无法识别当前 SIM 身份' }),
      }),
    );
    const store = useEc20Store();
    const r = await store.setSimPhone('139');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('无法识别当前 SIM 身份');

    mockElectronAPI(
      bridges({
        ec20SimPhoneSet: async () => {
          throw new Error('ipc gone');
        },
      }),
    );
    const r2 = await store.setSimPhone('139');
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toBe('ipc gone');
  });

  it('setSimPhone：无桥 → {ok:false,Electron 桥不可用}', async () => {
    (globalThis as Record<string, unknown>).window = {};
    const store = useEc20Store();
    const r = await store.setSimPhone('139');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('Electron 桥不可用');
  });

  it('attachNotificationClick/detachNotificationClick 配对；载荷原样落 notificationClick', () => {
    let cb: ((d: unknown) => void) | null = null;
    const off = vi.fn();
    mockElectronAPI(
      bridges({
        onEc20NotificationClick: (fn: (d: unknown) => void) => {
          cb = fn;
          return off;
        },
      }),
    );
    const store = useEc20Store();
    store.attachNotificationClick();
    expect(cb).not.toBeNull();
    cb!({ kind: 'sms', number: '139' });
    expect(store.notificationClick).toEqual({ kind: 'sms', number: '139' });
    store.detachNotificationClick();
    expect(off).toHaveBeenCalledOnce();
    store.clearNotificationClick();
    expect(store.notificationClick).toBeNull();
  });
});
