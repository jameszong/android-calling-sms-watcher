/**
 * EC20 音频设置/测试 store 扩展（A2，2026-11-25）——先红测试。
 *
 * 钉死：
 *  ① refreshAudioDevices 直用新信封：inputs/outputs + recommendedMic/Speaker +
 *     registryAvailable/warnings/enumerateError 全部落 store（旧实现把推荐与
 *     元数据全丢了——UI 无法「自动选择（推荐）」）；枚举失败（ok:false）记
 *     enumerateError（原 error 进 hint），**绝不半份列表冒充成功**；
 *  ② attachAudioTestLevel/detachAudioTestLevel 配对（T15a 同口径）：电平事件
 *     原样落 audioTestLevel；done 事件清 micTesting 并把 code/error 落 audioTestError；
 *     startMicTest 清残影；桥缺席/rejection 归并不冒异常；
 *  ③ startMicTest/stopMicTest/playSpeakerTest 信封直转发 + micTesting 真实记账
 *     （成功才 running=true；失败 running=false + error 原文，绝不假「测试中」）；
 *  ④ resetHostAudioToAuto：写空两键（ec20_host_mic='' / ec20_host_speaker=''）
 *     走 saveEc20Prefs 唯一出口——「恢复自动」可持久。
 *
 * mock window.electronAPI（environment=node），零真实 IPC/音频设备。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useEc20Store } from '../src/stores/ec20';

let prevWindow: unknown;

function mockElectronAPI(handlers: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).window = { electronAPI: handlers };
}

function bridges(over: Record<string, unknown> = {}) {
  return {
    ec20Status: async () => ({ ok: true, status: { state: 'ready' } }),
    ec20List: async () => ({ ok: true, devices: [] }),
    ...over,
  };
}

const ENVELOPE_OK = {
  ok: true,
  inputs: [
    { id: 'mic-a', guid: '{A}', name: '麦A', friendlyName: '麦A', isDefault: false, isEc20: false, isVirtual: false, kind: 'input' },
  ],
  outputs: [
    { id: 'spk-a', guid: '{B}', name: '箱A', friendlyName: '箱A', isDefault: true, isEc20: false, isVirtual: false, kind: 'output' },
  ],
  recommendedMic: { id: 'mic-a', displayLabel: '麦A', reason: '宿主麦克风: 采用系统默认麦克风', reasonCode: 'system-default' },
  recommendedSpeaker: { id: 'spk-a', displayLabel: '箱A', reason: '宿主扬声器: 采用系统默认扬声器', reasonCode: 'system-default' },
  registryAvailable: true,
  warnings: [],
};

describe('ec20 store 音频推荐元数据（A2-①）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('refreshAudioDevices：推荐/registryAvailable/warnings 全部落 store', async () => {
    mockElectronAPI(bridges({ ec20AudioDevices: async () => ENVELOPE_OK }));
    const store = useEc20Store();
    await store.refreshAudioDevices();
    expect(store.audioRecommendedMic).toEqual(ENVELOPE_OK.recommendedMic);
    expect(store.audioRecommendedSpeaker).toEqual(ENVELOPE_OK.recommendedSpeaker);
    expect(store.audioMeta.registryAvailable).toBe(true);
    expect(store.audioMeta.warnings).toEqual([]);
    expect(store.audioMeta.enumerateError).toBeNull();
  });

  it('registryAvailable=false + warnings 如实转发（推荐停用面不假数据）', async () => {
    mockElectronAPI(
      bridges({
        ec20AudioDevices: async () => ({
          ...ENVELOPE_OK,
          registryAvailable: false,
          recommendedMic: null,
          recommendedSpeaker: null,
          warnings: ['注册表不可用'],
        }),
      }),
    );
    const store = useEc20Store();
    await store.refreshAudioDevices();
    expect(store.audioMeta.registryAvailable).toBe(false);
    expect(store.audioMeta.warnings).toEqual(['注册表不可用']);
    expect(store.audioRecommendedMic).toBeNull();
  });

  it('枚举失败信封（ok:false）：enumerateError=原 error，lastError 记录，inputs/outputs 清空', async () => {
    mockElectronAPI(
      bridges({
        ec20AudioDevices: async () => ({
          ok: false,
          inputs: [],
          outputs: [],
          recommendedMic: null,
          recommendedSpeaker: null,
          registryAvailable: false,
          warnings: [],
          error: 'decibri 原生模块缺失',
        }),
      }),
    );
    const store = useEc20Store();
    await store.refreshAudioDevices();
    expect(store.audioMeta.enumerateError).toBe('decibri 原生模块缺失');
    expect(store.lastError).toBe('decibri 原生模块缺失');
    expect(store.audioInputs).toEqual([]);
  });

  it('rejection 归并 lastError，不冒异常、enumerateError 也如实记录', async () => {
    mockElectronAPI(
      bridges({
        ec20AudioDevices: async () => {
          throw new Error('ipc dead');
        },
      }),
    );
    const store = useEc20Store();
    await expect(store.refreshAudioDevices()).resolves.toBeUndefined();
    expect(store.lastError).toBe('ipc dead');
    expect(store.audioMeta.enumerateError).toBe('ipc dead');
  });

  it('桥方法缺席：推荐/元数据复位（无候选、无假推荐），不抛', async () => {
    mockElectronAPI(bridges());
    const store = useEc20Store();
    await store.refreshAudioDevices();
    expect(store.audioInputs).toEqual([]);
    expect(store.audioRecommendedMic).toBeNull();
    expect(store.audioRecommendedSpeaker).toBeNull();
    expect(store.audioMeta.enumerateError).toBeNull();
  });
});

describe('ec20 store 音频测试动作（A2-②③）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('startMicTest：ok 信封 → micTesting=true，残影清空；入参 deviceId 原样透传', async () => {
    let called: unknown = null;
    mockElectronAPI(
      bridges({
        ec20AudioTestMicStart: async (input: unknown) => {
          called = input;
          return { ok: true, testId: 't1', sampleRate: 8000, levelIntervalMs: 100, timeoutMs: 5000 };
        },
      }),
    );
    const store = useEc20Store();
    const r = await store.startMicTest('mic-a');
    expect(r.ok).toBe(true);
    expect(called).toEqual({ deviceId: 'mic-a' });
    expect(store.micTesting).toBe(true);
    expect(store.audioTestLevel).toBeNull();
    expect(store.audioTestError).toBeNull();
  });

  it('startMicTest：失败信封 → running 保持 false + error 原文（绝不假「测试中」）', async () => {
    mockElectronAPI(
      bridges({
        ec20AudioTestMicStart: async () => ({ ok: false, code: 'call-active', error: '通话进行中，不能测试音频' }),
      }),
    );
    const store = useEc20Store();
    const r = await store.startMicTest('mic-a');
    expect(r.ok).toBe(false);
    expect(r.error).toBe('通话进行中，不能测试音频');
    expect(store.micTesting).toBe(false);
    expect(store.audioTestError).toBe('通话进行中，不能测试音频');
  });

  it('startMicTest：桥缺席/rejection → {ok:false}，不冒异常', async () => {
    mockElectronAPI(bridges());
    const store = useEc20Store();
    const r = await store.startMicTest('mic-a');
    expect(r.ok).toBe(false);

    mockElectronAPI(
      bridges({
        ec20AudioTestMicStart: async () => {
          throw new Error('boom');
        },
      }),
    );
    const r2 = await store.startMicTest('mic-a');
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toBe('boom');
  });

  it('stopMicTest：幂等 ok → running=false（残影保留给收尾展示，错误清空）', async () => {
    mockElectronAPI(
      bridges({
        ec20AudioTestMicStart: async () => ({ ok: true, testId: 't1', sampleRate: 8000, levelIntervalMs: 100, timeoutMs: 5000 }),
        ec20AudioTestMicStop: async () => ({ ok: true }),
      }),
    );
    const store = useEc20Store();
    await store.startMicTest('mic-a');
    const r = await store.stopMicTest();
    expect(r.ok).toBe(true);
    expect(store.micTesting).toBe(false);
  });

  it('电平事件：非 done 原样落 audioTestLevel；done=true 清 running，带 code/error 落 audioTestError', async () => {
    let emit: ((d: unknown) => void) | null = null;
    const off = vi.fn();
    mockElectronAPI(
      bridges({
        onEc20AudioTestLevel: (cb: (d: unknown) => void) => {
          emit = cb;
          return off;
        },
        ec20AudioTestMicStart: async () => ({ ok: true, testId: 't1', sampleRate: 8000, levelIntervalMs: 100, timeoutMs: 5000 }),
      }),
    );
    const store = useEc20Store();
    store.attachAudioTestLevel();
    await store.startMicTest('mic-a');

    emit!({ testId: 't1', level: 0.42, hasData: true, elapsedMs: 100, atMs: 1, done: false });
    expect(store.audioTestLevel).toMatchObject({ level: 0.42, hasData: true, done: false });
    expect(store.micTesting).toBe(true);

    emit!({ testId: 't1', level: 0.1, hasData: true, elapsedMs: 5000, atMs: 2, done: true });
    expect(store.micTesting).toBe(false);
    expect(store.audioTestError).toBeNull();

    emit!({ testId: 't1', level: 0, hasData: false, elapsedMs: 500, atMs: 3, done: true, code: 'device-gone', error: '设备断开' });
    expect(store.micTesting).toBe(false);
    expect(store.audioTestError).toBe('设备断开');

    store.detachAudioTestLevel();
    expect(off).toHaveBeenCalledOnce();
    store.detachAudioTestLevel(); // 幂等
    expect(off).toHaveBeenCalledOnce();
  });

  it('playSpeakerTest：信封直转发；失败 error 原文', async () => {
    let called: unknown = null;
    mockElectronAPI(
      bridges({
        ec20AudioTestSpeaker: async (input: unknown) => {
          called = input;
          return { ok: true, tone: 'ding', ms: 700, sampleRate: 8000, volume: 'low' };
        },
      }),
    );
    const store = useEc20Store();
    const r = await store.playSpeakerTest('spk-a');
    expect(r.ok).toBe(true);
    expect(called).toMatchObject({ deviceId: 'spk-a' });

    mockElectronAPI(
      bridges({
        ec20AudioTestSpeaker: async () => ({ ok: false, code: 'endpoint-ec20', error: '拒绝 EC20 端点' }),
      }),
    );
    const r2 = await store.playSpeakerTest('spk-ec20');
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).toBe('拒绝 EC20 端点');
  });

  it('resetHostAudioToAuto：两键清空并经 settings:save 持久化（恢复自动）', async () => {
    let savedKv: Record<string, string> | null = null;
    mockElectronAPI(
      bridges({
        settingsSave: async (input: { kv: Record<string, string> }) => {
          savedKv = input.kv;
          return { ok: true };
        },
      }),
    );
    const store = useEc20Store();
    store.hostMicId = 'mic-a';
    store.hostSpkId = 'spk-a';
    const r = await store.resetHostAudioToAuto();
    expect(r.ok).toBe(true);
    expect(store.hostMicId).toBe('');
    expect(store.hostSpkId).toBe('');
    expect(savedKv).toEqual({ ec20_host_mic: '', ec20_host_speaker: '' });
  });

  it('resetHostAudioToAuto：settingsSave 失败 → 恢复快照 ids，返回 {ok:false,error}', async () => {
    mockElectronAPI(
      bridges({
        settingsSave: async () => ({ ok: false, error: 'disk full' }),
      }),
    );
    const store = useEc20Store();
    store.hostMicId = 'mic-a';
    store.hostSpkId = 'spk-a';
    const r = await store.resetHostAudioToAuto();
    expect(r.ok).toBe(false);
    expect(r.error).toBe('disk full');
    // 持久化失败必须回滚本地 ref——否则 UI 显示「自动」但通话链仍读旧手动 id
    expect(store.hostMicId).toBe('mic-a');
    expect(store.hostSpkId).toBe('spk-a');
  });

  it('resetHostAudioToAuto：settingsSave rejection → 恢复快照 ids 并归并 {ok:false}', async () => {
    mockElectronAPI(
      bridges({
        settingsSave: async () => {
          throw new Error('ipc dead');
        },
      }),
    );
    const store = useEc20Store();
    store.hostMicId = 'mic-x';
    store.hostSpkId = 'spk-y';
    const r = await store.resetHostAudioToAuto();
    expect(r.ok).toBe(false);
    expect(r.error).toBe('ipc dead');
    expect(store.hostMicId).toBe('mic-x');
    expect(store.hostSpkId).toBe('spk-y');
  });
});
