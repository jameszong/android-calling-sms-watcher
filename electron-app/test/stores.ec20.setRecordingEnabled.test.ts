/**
 * stores/ec20.setRecordingEnabled（2026-11-25，采集状态卡「录音」开关）先红测试。
 *
 * 钉死（与 setEnabled 同口径）：
 *  ① 信封直用：{imeiMasked?, enabled} → bridge.ec20SetRecordingEnabled；
 *     成功回 {ok:true, enabled}，失败 {ok:false,error}；rejection 归并不冒；
 *  ② 成功后立即刷新 devices+status（回显真实行，不等到下轮 5s）；
 *  ③ 不本地伪造：失败不修改 devices/status；
 *  ④ 无桥 → {ok:false,'Electron 桥不可用'}；
 *  ⑤ 入参只传脱敏 IMEI——桥被调用时 payload 不得含 15 位完整 IMEI。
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

const STATUS = {
  state: 'ready',
  displayName: 'EC20 尾号1234',
  imeiMasked: '***********1234',
  phone: '13800001234',
  phoneSource: 'cnum',
  simIdentity: null,
  operator: '中国电信',
  signal: 20,
  signalDbm: -73,
  registration: 'registered',
  registrationStat: 1,
  atPort: 'COM5',
  firmware: null,
  sim: 'READY',
  lastError: null,
  lastErrorCode: null,
  lastSeenMs: 1700000000000,
  recordingEnabled: false,
};

const ROW = {
  imeiMasked: '***********1234',
  displayName: 'EC20 尾号1234',
  phoneNumber: '13800001234',
  phoneSource: 'cnum' as const,
  simIdentity: null,
  firmware: 'FW1',
  lastAtPort: 'COM5',
  lastSeenMs: 1700000000000,
  enabled: true,
  recordingEnabled: false,
};

function bridges(over: Record<string, unknown> = {}) {
  return {
    ec20Status: async () => ({ ok: true, status: STATUS }),
    ec20List: async () => ({ ok: true, devices: [ROW] }),
    ...over,
  };
}

describe('ec20 store：setRecordingEnabled（采集状态卡录音开关）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('成功信封 → {ok:true, enabled}；立即刷新 devices+status；只传脱敏 IMEI', async () => {
    let called: unknown = null;
    let listCalls = 0;
    let statusCalls = 0;
    mockElectronAPI(
      bridges({
        ec20SetRecordingEnabled: async (input: unknown) => {
          called = input;
          return { ok: true, enabled: false };
        },
        ec20List: async () => {
          listCalls += 1;
          return { ok: true, devices: [ROW] };
        },
        ec20Status: async () => {
          statusCalls += 1;
          return { ok: true, status: STATUS };
        },
      }),
    );
    const store = useEc20Store();
    const r = await store.setRecordingEnabled({ imeiMasked: '***********1234', enabled: false });
    expect(r).toEqual({ ok: true, enabled: false });
    expect(called).toEqual({ imeiMasked: '***********1234', enabled: false });
    // 红线：payload 不含完整 IMEI
    expect(JSON.stringify(called)).not.toMatch(/\d{15}/);
    // 成功即刷（不等到下轮 poll）
    expect(listCalls).toBe(1);
    expect(statusCalls).toBe(1);
    expect(store.devices[0]?.recordingEnabled).toBe(false);
    expect(store.status?.recordingEnabled).toBe(false);
  });

  it('失败信封 → {ok:false,error} 原样；不伪造关态（devices/status 不冒写）', async () => {
    mockElectronAPI(
      bridges({
        ec20SetRecordingEnabled: async () => ({ ok: false, error: '无法解析目标设备' }),
      }),
    );
    const store = useEc20Store();
    store.devices = [{ ...ROW, recordingEnabled: true }];
    const r = await store.setRecordingEnabled({ imeiMasked: '***********1234', enabled: false });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('无法解析目标设备');
    expect(store.devices[0].recordingEnabled).toBe(true); // last-good 不被覆盖
  });

  it('rejection 归并 {ok:false,error} 不冒异常', async () => {
    mockElectronAPI(
      bridges({
        ec20SetRecordingEnabled: async () => {
          throw new Error('ipc gone');
        },
      }),
    );
    const store = useEc20Store();
    const r = await store.setRecordingEnabled({ imeiMasked: '***********1234', enabled: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('ipc gone');
  });

  it('无桥 → {ok:false,Electron 桥不可用}', async () => {
    (globalThis as Record<string, unknown>).window = {};
    const store = useEc20Store();
    const r = await store.setRecordingEnabled({ enabled: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toBe('Electron 桥不可用');
  });
});
