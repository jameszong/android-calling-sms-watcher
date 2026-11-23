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
  firmware: 'FW1',
  lastAtPort: 'COM5',
  lastSeenMs: 1700000000000,
  enabled: true,
};

function bridges(over: Record<string, unknown> = {}) {
  return {
    ec20Status: async () => ({ ok: true, status: READY_STATUS }),
    ec20List: async () => ({ ok: true, devices: [DEVICE_ROW] }),
    ec20Reconnect: async () => ({ ok: true, status: READY_STATUS, error: null }),
    ec20SmsSend: async () => ({ ok: true, outboxId: 'o1', status: 'submitted' }),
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

  it('status/list rejection 归并 lastError，不冒出', async () => {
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
    expect(store.lastError).toBe('ipc dead');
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
