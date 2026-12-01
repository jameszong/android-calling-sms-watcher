/**
 * ⑤b 新增：stores/devices.ts —— 设备操作换装（device:* 新通道）+ 采集事件日志。
 * 钉死：
 *  ① addEvent：unshift 最新在前、>100 截断、data 非字符串 JSON 化（M 裁决，
 *     与迁移前 App.vue 逐字一致）；eventTagType 表（含 'SMS' 混写口径）；
 *  ② connect/pairAndConnect/disconnect/renameDevice：**envelope.ok 直用、零字符串
 *     嗅探**（O 裁决——旧实现靠 output 包含 'connected'/'Successfully paired' 判成功，
 *     新通道成功判定在主进程）；pairAndConnect 的 stage 分支（pair vs connect，
 *     组件据此 warning/error 分级）；成功后 refreshNow/refreshList 刷新语义；
 *  ③ syncHistory：终态以事件为权威，仅无记录/进行中才用 summary 兜底落终态
 *     （T11a 时序不变量，⑤a D-1 追认 summary 不得丢）；失败 {ok:false,error}；
 *  ④ syncMonitored：{rows} 信封解包成 Set/Map。
 * mock window.electronAPI（environment=node），零真实 IPC。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useDevicesStore, eventTagType } from '../src/stores/devices';

let prevWindow: unknown;

function mockElectronAPI(handlers: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).window = { electronAPI: handlers };
}

/** 多数操作成功后走 refreshNow（deviceRefresh+deviceList），给一套安静默认 */
function refreshBridges(calls: { refresh?: number; list?: number }) {
  return {
    deviceRefresh: async () => { calls.refresh = (calls.refresh ?? 0) + 1; return { ok: true }; },
    deviceList: async () => { calls.list = (calls.list ?? 0) + 1; return { ok: true, devices: [], pending: [] }; },
  };
}

describe('devices store（⑤b）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  /* ---------------- ① 事件日志 ---------------- */

  it('addEvent：最新在前 + data 字符串化 + 恰好 100 不截、101 截断', () => {
    const store = useDevicesStore();
    store.addEvent('短信到达', 'emulator-5554', '');
    store.addEvent('通话状态', 'emulator-5554', { state: 1 });
    expect(store.events[0].type).toBe('通话状态');
    expect(store.events[0].data).toBe('{"state":1}');
    expect(store.events[1].data).toBe('');
    expect(typeof store.events[0].time).toBe('string');
    for (let i = 0; i < 120; i++) store.addEvent('类型', 's', String(i));
    expect(store.events.length).toBe(100);
    expect(store.events[0].data).toBe('119');
    store.clearEvents();
    expect(store.events).toEqual([]);
  });

  const tagCases: Array<[string, 'success' | 'warning' | 'danger' | 'info']> = [
    ['短信到达', 'success'],
    ['SMS in', 'success'],
    ['通话状态', 'warning'],
    ['Call state', 'warning'],
    ['同步错误', 'danger'],
    ['设备错误', 'danger'],
    ['法院文书', 'info'],
    ['同步完成', 'info'],
  ];
  for (const [type, want] of tagCases) {
    it(`eventTagType：${type} → ${want}`, () => {
      expect(eventTagType(type)).toBe(want);
    });
  }

  /* ---------------- ② 设备操作（envelope 直用，零嗅探） ---------------- */

  it('connect：ok=true 触发刷新并原样返回；失败 error 透出且**不**刷新', async () => {
    const calls: { refresh?: number; list?: number } = {};
    let seen = '';
    mockElectronAPI({
      ...refreshBridges(calls),
      deviceConnect: async (p: { address: string }) => {
        seen = p.address;
        return p.address === '10.0.0.2:5555' ? { ok: true } : { ok: false, error: 'cannot connect' };
      },
    });
    const store = useDevicesStore();
    const ok = await store.connect('10.0.0.2:5555');
    expect(ok).toEqual({ ok: true });
    expect(seen).toBe('10.0.0.2:5555');
    expect(calls.refresh).toBe(1);
    const bad = await store.connect('10.0.0.9:5555');
    expect(bad).toEqual({ ok: false, error: 'cannot connect' });
    expect(calls.refresh).toBe(1); // 失败不刷新
  });

  it('connect rejection：归并 {ok:false,error}，不冒出', async () => {
    mockElectronAPI({
      deviceConnect: async () => { throw new Error('ipc dead'); },
      deviceRefresh: async () => ({ ok: true }),
      deviceList: async () => ({ ok: true, devices: [], pending: [] }),
    });
    const store = useDevicesStore();
    expect(await store.connect('a:1')).toEqual({ ok: false, error: 'ipc dead' });
  });

  it('pairAndConnect：配对用 pairPort、连接用 ip:port；stage=pair 失败不试连', async () => {
    const calls: { refresh?: number; list?: number } = {};
    const seen: Array<{ bridge: string; port: string }> = [];
    mockElectronAPI({
      ...refreshBridges(calls),
      devicePair: async (p: { ip: string; port: string }) => {
        seen.push({ bridge: 'pair', port: p.port });
        return p.port === '39421' ? { ok: true } : { ok: false, error: 'pair refused' };
      },
      deviceConnect: async (p: { address: string }) => {
        seen.push({ bridge: 'connect', port: p.address });
        return p.address === '192.168.1.5:5555' ? { ok: true } : { ok: false, error: 'connect refused' };
      },
    });
    const store = useDevicesStore();
    const input = { ip: '192.168.1.5', port: '5555', pairPort: '39421', pairCode: '888666' };
    expect(await store.pairAndConnect(input)).toEqual({ ok: true });
    expect(seen).toEqual([
      { bridge: 'pair', port: '39421' },
      { bridge: 'connect', port: '192.168.1.5:5555' },
    ]);
    expect(calls.refresh).toBe(1);

    // 配对即败：不再尝试连接，stage='pair'
    const r1 = await store.pairAndConnect({ ...input, pairPort: '1' });
    expect(r1).toEqual({ ok: false, error: 'pair refused', stage: 'pair' });
    // 配对成功连接失败：stage='connect'（组件按旧语义弹 warning）
    const r2 = await store.pairAndConnect({ ...input, port: '1' });
    expect(r2).toEqual({ ok: false, error: 'connect refused', stage: 'connect' });
    expect(calls.refresh).toBe(1); // 两条失败路径都不刷新
  });

  it('disconnect：ok 直用 + 成功刷新；error 兜底文案不出现于成功路径', async () => {
    const calls: { refresh?: number; list?: number } = {};
    mockElectronAPI({
      ...refreshBridges(calls),
      deviceDisconnect: async (p: { target: string }) =>
        p.target === 'ok-1' ? { ok: true } : { ok: false, error: 'not connected' },
    });
    const store = useDevicesStore();
    expect(await store.disconnect('ok-1')).toEqual({ ok: true });
    expect(calls.refresh).toBe(1);
    expect(await store.disconnect('gone')).toEqual({ ok: false, error: 'not connected' });
    expect(calls.refresh).toBe(1);
  });

  it('renameDevice（N 裁决红线收编）：null=恢复默认仍走同桥；失败不刷新列表', async () => {
    const calls: { list?: number } = {};
    const seen: Array<string | null> = [];
    mockElectronAPI({
      deviceList: async () => { calls.list = (calls.list ?? 0) + 1; return { ok: true, devices: [], pending: [] }; },
      deviceSetDisplayName: async (_id: string, name: string | null) => {
        seen.push(name);
        return name === 'bad' ? { ok: false, error: '非法字符' } : { ok: true };
      },
    });
    const store = useDevicesStore();
    expect(await store.renameDevice('cid-1', '我的手机')).toEqual({ ok: true });
    expect(await store.renameDevice('cid-1', null)).toEqual({ ok: true });
    expect(seen).toEqual(['我的手机', null]);
    expect(calls.list).toBe(2);
    const bad = await store.renameDevice('cid-1', 'bad');
    expect(bad).toEqual({ ok: false, error: '非法字符' });
    expect(calls.list).toBe(2); // 失败不刷新
  });

  /* ---------------- ③ syncHistory（summary 兜底与时序不变量） ---------------- */

  it('syncHistory：ok 且无事件记录 → summary 落 completed 终态（D-1 兜底依赖）', async () => {
    mockElectronAPI({
      deviceSyncStart: async () => ({
        ok: true,
        summary: { calls: { inserted: 7, skipped: 1 }, sms: { inserted: 2 }, mms: {} },
      }),
    });
    const store = useDevicesStore();
    const r = await store.syncHistory('cid-1');
    expect(r).toEqual({ ok: true });
    const entry = store.syncProgress['cid-1'];
    expect(entry.phase).toBe('completed');
    expect(entry.completed?.calls).toEqual({ inserted: 7, skipped: 1 });
  });

  it('syncHistory：事件已到终态 → promise 结果**不得**覆写（T11a 时序不变量）', async () => {
    mockElectronAPI({
      deviceSyncStart: async () => ({ ok: true, summary: { calls: { inserted: 0 } } }),
    });
    const store = useDevicesStore();
    store.handleSyncEvent('error', { serial: 'cid-1', error: 'adb offline' });
    const r = await store.syncHistory('cid-1');
    expect(r).toEqual({ ok: true });
    expect(store.syncProgress['cid-1'].phase).toBe('error');
    expect(store.syncProgress['cid-1'].error).toBe('adb offline');
  });

  it('syncHistory：ok 无 summary → 初始条目（可被后续事件推进）', async () => {
    mockElectronAPI({ deviceSyncStart: async () => ({ ok: true }) });
    const store = useDevicesStore();
    await store.syncHistory('cid-2');
    expect(store.syncProgress['cid-2'].phase).toBe('starting');
  });

  it('syncHistory：失败 {ok:false,error}（主进程已归并 message||error）；rejection 归并', async () => {
    mockElectronAPI({
      deviceSyncStart: async (p: { target: string }) =>
        p.target === 'boom' ? { ok: false, error: '已有同步在跑' } : { ok: true },
    });
    const store = useDevicesStore();
    expect(await store.syncHistory('boom')).toEqual({ ok: false, error: '已有同步在跑' });
    mockElectronAPI({
      deviceSyncStart: async () => { throw new Error('ipc gone'); },
    });
    expect(await store.syncHistory('x')).toEqual({ ok: false, error: 'ipc gone' });
  });

  it('cancelSync：{ok} 转发；rejection → {ok:false}', async () => {
    mockElectronAPI({
      deviceSyncCancel: async (p: { target: string }) => (p.target === 'bad' ? { ok: false, error: '无进行中同步' } : { ok: true }),
    });
    const store = useDevicesStore();
    expect(await store.cancelSync('t1')).toEqual({ ok: true });
    expect(await store.cancelSync('bad')).toEqual({ ok: false });
  });

  /* ---------------- ④ syncMonitored：rows 信封解包 ---------------- */

  it('deviceMonitored/deviceMonitoredPhysical 的 {rows} 解包成 Set/Map', async () => {
    mockElectronAPI({
      deviceMonitored: async () => ({ rows: ['emulator-5554', '192.168.1.5:5555'] }),
      deviceMonitoredPhysical: async () => ({
        rows: [{ canonicalId: 'cid-a', available: true }, { canonicalId: 'cid-b', available: false }],
      }),
    });
    const store = useDevicesStore();
    await store.syncMonitored();
    expect([...store.monitoredSerials].sort()).toEqual(['192.168.1.5:5555', 'emulator-5554']);
    expect(store.monitoredPhysical.get('cid-a')).toBe(true);
    expect(store.monitoredPhysical.get('cid-b')).toBe(false);
  });

  /* ---------------- ⑤ setOwnNumbers/autoPhoneNumbers（v2 A1：双卡本机号码编辑/清空/自动读取） ---------------- */

  it('setOwnNumbers：成功走 deviceOwnNumbersSet 并刷新列表；返回 {ok:true, canonicalId, primary, secondary}', async () => {
    const calls: { list?: number } = {};
    const seen: Array<{ deviceId: string; primary?: string | null; secondary?: string | null }> = [];
    mockElectronAPI({
      deviceList: async () => { calls.list = (calls.list ?? 0) + 1; return { ok: true, devices: [], pending: [] }; },
      deviceOwnNumbersSet: async (input: { deviceId: string; primary?: string | null; secondary?: string | null }) => {
        seen.push(input);
        return { ok: true, canonicalId: input.deviceId, primary: input.primary ?? null, secondary: input.secondary ?? null };
      },
    });
    const store = useDevicesStore();
    const r = await store.setOwnNumbers('cid-1', '15580082668', '13800000000');
    expect(r).toEqual({ ok: true, canonicalId: 'cid-1', primary: '15580082668', secondary: '13800000000' });
    expect(seen).toEqual([{ deviceId: 'cid-1', primary: '15580082668', secondary: '13800000000' }]);
    expect(calls.list).toBe(1); // 成功刷新
  });

  it('setOwnNumbers：清空（primary/secondary=null）同桥；失败 {ok:false,error} 不刷新列表', async () => {
    const calls: { list?: number } = {};
    mockElectronAPI({
      deviceList: async () => { calls.list = (calls.list ?? 0) + 1; return { ok: true, devices: [], pending: [] }; },
      deviceOwnNumbersSet: async (input: { deviceId: string; primary?: string | null; secondary?: string | null }) =>
        input.deviceId === 'bad'
          ? { ok: false, error: '设备不存在' }
          : { ok: true, canonicalId: input.deviceId, primary: input.primary ?? null, secondary: input.secondary ?? null },
    });
    const store = useDevicesStore();
    const ok = await store.setOwnNumbers('cid-1', null, null);
    expect(ok).toEqual({ ok: true, canonicalId: 'cid-1', primary: null, secondary: null });
    const bad = await store.setOwnNumbers('bad', 'x', null);
    expect(bad).toEqual({ ok: false, error: '设备不存在' });
    expect(calls.list).toBe(1); // 失败不刷新
  });

  it('setOwnNumbers：rejection 归并 {ok:false,error}，不冒出', async () => {
    mockElectronAPI({
      deviceOwnNumbersSet: async () => { throw new Error('ipc dead'); },
      deviceList: async () => ({ ok: true, devices: [], pending: [] }),
    });
    const store = useDevicesStore();
    const r = await store.setOwnNumbers('cid-1', '1', null);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('ipc dead');
  });

  it('autoPhoneNumbers：成功返回 numbers 数组（不刷新列表）；失败 {ok:false,error}', async () => {
    const calls: { list?: number } = {};
    mockElectronAPI({
      deviceList: async () => { calls.list = (calls.list ?? 0) + 1; return { ok: true, devices: [], pending: [] }; },
      deviceAutoPhoneNumbers: async (input: { deviceId: string }) =>
        input.deviceId === 'bad'
          ? { ok: false, error: '设备离线' }
          : { ok: true, numbers: [{ subId: 1, slotIndex: 0, number: '15580082668' }, { subId: 2, slotIndex: 1, number: '13800000000' }] },
    });
    const store = useDevicesStore();
    const r = await store.autoPhoneNumbers('cid-1');
    expect(r).toEqual({
      ok: true,
      numbers: [
        { subId: 1, slotIndex: 0, number: '15580082668' },
        { subId: 2, slotIndex: 1, number: '13800000000' },
      ],
    });
    const bad = await store.autoPhoneNumbers('bad');
    expect(bad).toEqual({ ok: false, error: '设备离线' });
    expect(calls.list).toBeUndefined(); // 自动读取不触发列表刷新
  });

  it('autoPhoneNumbers：rejection 归并 {ok:false,error}，不冒出', async () => {
    mockElectronAPI({
      deviceAutoPhoneNumbers: async () => { throw new Error('ipc dead'); },
    });
    const store = useDevicesStore();
    const r = await store.autoPhoneNumbers('cid-1');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('ipc dead');
  });

  it('startMonitoring/stopMonitoring：device:monitor* 换名后 envelope/兜底文案不变', async () => {
    const stopped: string[] = [];
    mockElectronAPI({
      deviceMonitorStart: async (p: { target: string }) => (p.target === 'bad' ? { ok: false, error: '无可用通道' } : { ok: true }),
      deviceMonitorStop: async (p: { target: string }) => { stopped.push(p.target); return { ok: true }; },
      deviceMonitored: async () => ({ rows: [] }),
      deviceMonitoredPhysical: async () => ({ rows: [] }),
    });
    const store = useDevicesStore();
    expect(await store.startMonitoring('cid-a')).toEqual({ ok: true });
    expect(await store.startMonitoring('bad')).toEqual({ ok: false, error: '无可用通道' });
    await store.stopMonitoring('cid-a');
    expect(stopped).toEqual(['cid-a']);
  });
});
