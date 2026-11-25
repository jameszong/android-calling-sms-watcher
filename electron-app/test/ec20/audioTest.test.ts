/**
 * EC20 音频测试后端（A1）——严格 TDD：本文件先于实现编写并跑红。
 *
 * 契约（任务书 A1，2026-11-25）：
 *  - 麦克风测试：显式输入端点（稳定 id / WASAPI GUID），按间隔推送 RMS 电平 0..1，
 *    5s 自动停；stop 幂等；**不落任何业务录音/DB 行**；结束/异常必须释放流。
 *  - 扬声器测试：显式输出端点播放 500–1000ms 低音量短音；**绝不改系统默认端点**。
 *  - 显式端点规则与 hostAudioSelection 同源（audioRouting 仅兼容再导出）：
 *    拒绝 {kind:'default'}、仅显示名、EC20 自身 UAC 端点；缺失/歧义 fail closed；
 *    通话中拒绝测试。
 *  - 失败一律 typed envelope（{ok:false,code,error}），IPC 永不 reject。
 *  - 端口/计时器全部注入：单测不加载 decibri 原生绑定、不碰真实设备/注册表/DB。
 *
 * 源码守卫（零运行时副作用）：main/preload/types 五层接线与 decibri 惰性加载。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AudioPortError, type AudioDevice } from '../../src/ec20/audioBridge';
import { resolveExplicitHostEndpoint } from '../../src/ec20/hostAudioSelection';
import { recommendEc20HostEndpoints } from '../../src/ec20/audioDevices';
import { collectEc20UacGuids, type WindowsAudioRegistryRaw } from '../../src/ec20/registrySnapshot';
import {
  EC20_AUDIO_TEST_LEVEL_CHANNEL,
  EC20_AUDIO_TEST_LEVEL_INTERVAL_MS,
  EC20_AUDIO_TEST_LOW_TONE_AMPLITUDE,
  EC20_AUDIO_TEST_TIMEOUT_MS,
  LevelAccumulator,
  computeRmsLevel,
  createEc20AudioTester,
  ec20AudioTestFailure,
  generateTestTone,
  type Ec20AudioTestDeps,
  type Ec20AudioTestLevelEvent,
  type Ec20AudioTestTimer,
} from '../../src/ec20/audioTest';
import { FakeAudioPort } from './fakes';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/* ============================== 夹具 ============================== */

const HOST_MIC_GUID = '{HOST-MIC-GUID}';
const HOST_SPK_GUID = '{HOST-SPK-GUID}';
const EC20_MIC_GUID = '{EC20-MIC-GUID}';
const EC20_SPK_GUID = '{EC20-SPK-GUID}';
const HOST_MIC_ID = `wasapi:{0.0.1.00000000}.${HOST_MIC_GUID}`;
const HOST_SPK_ID = `wasapi:{0.0.1.00000000}.${HOST_SPK_GUID}`;
const EC20_MIC_ID = `wasapi:{0.0.1.00000000}.${EC20_MIC_GUID}`;
const EC20_SPK_ID = `wasapi:{0.0.1.00000000}.${EC20_SPK_GUID}`;

function device(
  id: string,
  guid: string,
  kind: 'input' | 'output',
  over: Partial<AudioDevice> = {},
): AudioDevice {
  return {
    id,
    guid,
    name: `${kind}-${guid}`,
    index: Math.abs(id.length + kind.length),
    kind,
    isDefault: false,
    ...over,
  };
}

/** 手动计时器：测试推进时间，不依赖真实等待，也不依赖 vitest 假时钟与 Promise 的交互。 */
class ManualTimer implements Ec20AudioTestTimer {
  clock = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; every: number | null; fn: () => void }>();

  now(): number {
    return this.clock;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { at: this.clock + Math.max(0, ms), every: null, fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(Number(handle));
  }

  setInterval(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { at: this.clock + Math.max(1, ms), every: Math.max(1, ms), fn });
    return id;
  }

  clearInterval(handle: unknown): void {
    this.timers.delete(Number(handle));
  }

  /** 推进时钟并按到期顺序执行（含回调中新排的定时器；同刻按插入顺序）。 */
  advance(ms: number): void {
    const target = this.clock + ms;
    for (;;) {
      let picked: { id: number; at: number; every: number | null; fn: () => void } | null = null;
      for (const [id, t] of this.timers) {
        if (t.at > target) continue;
        if (!picked || t.at < picked.at) picked = { id, at: t.at, every: t.every, fn: t.fn };
      }
      if (!picked) break;
      this.clock = picked.at;
      if (picked.every === null) this.timers.delete(picked.id);
      else {
        const entry = this.timers.get(picked.id);
        if (entry) entry.at = picked.at + picked.every;
      }
      picked.fn();
    }
    this.clock = target;
  }

  get pending(): number {
    return this.timers.size;
  }
}

/** 让 finalize 里的 await handle.stop() 等 Promise 链走完（不引入真实延迟）。 */
async function flushMicrotasks(times = 12): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

interface Harness {
  tester: ReturnType<typeof createEc20AudioTester>;
  port: FakeAudioPort;
  events: Ec20AudioTestLevelEvent[];
  timer: ManualTimer;
  setCallActive(value: boolean): void;
  setCallStateThrows(value: boolean): void;
}

function harness(over: Partial<Ec20AudioTestDeps> = {}): Harness {
  const port = new FakeAudioPort();
  port.inputs = [device(HOST_MIC_ID, HOST_MIC_GUID, 'input'), device(EC20_MIC_ID, EC20_MIC_GUID, 'input')];
  port.outputs = [device(HOST_SPK_ID, HOST_SPK_GUID, 'output'), device(EC20_SPK_ID, EC20_SPK_GUID, 'output')];
  const events: Ec20AudioTestLevelEvent[] = [];
  const timer = new ManualTimer();
  let callActive = false;
  let callThrows = false;

  const tester = createEc20AudioTester({
    createPort: async () => port,
    getEc20Guids: async () => new Set([EC20_MIC_GUID, EC20_SPK_GUID]),
    isCallActive: () => {
      if (callThrows) throw new Error('call state unavailable');
      return callActive;
    },
    emitLevel: (event) => events.push(event),
    timer,
    ...over,
  });
  return {
    tester,
    port,
    events,
    timer,
    setCallActive: (value) => {
      callActive = value;
    },
    setCallStateThrows: (value) => {
      callThrows = value;
    },
  };
}

function pcm(samples: readonly number[]): Buffer {
  const out = Buffer.alloc(samples.length * 2);
  samples.forEach((value, i) => out.writeInt16LE(value, i * 2));
  return out;
}

function toneBytes(writes: Array<{ bytes: Buffer }>): Buffer {
  return Buffer.concat(writes.map((w) => w.bytes));
}

function maxAbsSample(pcmBytes: Buffer): number {
  let max = 0;
  for (let at = 0; at + 1 < pcmBytes.length; at += 2) {
    max = Math.max(max, Math.abs(pcmBytes.readInt16LE(at)));
  }
  return max;
}

/* ============================== 电平数学 ============================== */

describe('computeRmsLevel：RMS 归一化到 0..1', () => {
  it('空样本/全零 = 0（不编造电平）', () => {
    expect(computeRmsLevel(new Int16Array(0))).toBe(0);
    expect(computeRmsLevel(new Int16Array([0, 0, 0, 0]))).toBe(0);
  });

  it('半幅常量 16384 ≈ 0.5；满幅 ±32767 ≈ 1', () => {
    expect(computeRmsLevel(new Int16Array([16384, 16384, 16384, 16384]))).toBeCloseTo(0.5, 6);
    // Int16 满幅按 1/32768 归一：32767/32768 略小于 1（~0.999985），不硬凑成 1。
    expect(computeRmsLevel(new Int16Array([32767, -32768, 32767, -32768]))).toBeCloseTo(1, 4);
  });

  it('结果永远夹在 0..1（不把越界值透给 UI）', () => {
    const level = computeRmsLevel(new Int16Array([32767, -32768]));
    expect(level).toBeGreaterThanOrEqual(0);
    expect(level).toBeLessThanOrEqual(1);
  });
});

describe('LevelAccumulator：跨 chunk 累计、take 后复位', () => {
  it('多个 chunk 合并计算，take 返回样本数并清零', () => {
    const acc = new LevelAccumulator();
    acc.add(pcm([16384, 16384]));
    acc.add(pcm([16384, 16384]));
    const taken = acc.take();
    expect(taken.samples).toBe(4);
    expect(taken.level).toBeCloseTo(0.5, 6);
    expect(acc.take()).toEqual({ level: 0, samples: 0 });
  });

  it('奇数字节尾部半个样本被忽略（不崩、不产生假样本）', () => {
    const acc = new LevelAccumulator();
    acc.add(Buffer.from([0x00, 0x40, 0x7f])); // 一个完整样本 + 半个
    const taken = acc.take();
    expect(taken.samples).toBe(1);
    expect(taken.level).toBeCloseTo(0.5, 6);
  });

  it('无数据 = level 0 / samples 0（调用方据此区分「静音」与「没数据」）', () => {
    expect(new LevelAccumulator().take()).toEqual({ level: 0, samples: 0 });
  });
});

/* ============================== 测试音生成 ============================== */

describe('generateTestTone：短促低音量，时长/幅度可控', () => {
  it('500ms 与 1000ms 生成精确样本数，且不超过低音量上限', () => {
    for (const ms of [500, 1000]) {
      const samples = generateTestTone({ tone: 'sine', ms, sampleRate: 8000, volume: 'low' });
      expect(samples.length).toBe((8000 * ms) / 1000);
      let max = 0;
      for (const s of samples) max = Math.max(max, Math.abs(s));
      expect(max).toBeGreaterThan(0);
      expect(max).toBeLessThanOrEqual(Math.ceil(32767 * EC20_AUDIO_TEST_LOW_TONE_AMPLITUDE) + 1);
    }
  });

  it('ding 与 sine 都是非静音、无越界样本', () => {
    for (const tone of ['ding', 'sine'] as const) {
      const samples = generateTestTone({ tone, ms: 700, sampleRate: 8000, volume: 'low' });
      let max = 0;
      for (const s of samples) {
        max = Math.max(max, Math.abs(s));
        expect(s).toBeGreaterThanOrEqual(-32768);
        expect(s).toBeLessThanOrEqual(32767);
      }
      expect(max).toBeGreaterThan(0);
    }
  });

  it('非法采样率/时长直接抛 RangeError（生产调用错误不静默）', () => {
    expect(() => generateTestTone({ tone: 'sine', ms: 0, sampleRate: 8000, volume: 'low' })).toThrow(
      RangeError,
    );
    expect(() =>
      generateTestTone({ tone: 'sine', ms: 700, sampleRate: 0, volume: 'low' }),
    ).toThrow(RangeError);
  });
});

/* ============================== 端点门禁复用 ============================== */

describe('resolveExplicitHostEndpoint：与通话链同一条显式端点规则', () => {
  const devices = [
    device(HOST_MIC_ID, HOST_MIC_GUID, 'input'),
    device(EC20_MIC_ID, EC20_MIC_GUID, 'input'),
  ];
  const ec20Guids = new Set([EC20_MIC_GUID]);

  it('default → reason=default；仅显示名 → label-only（开流前拒绝）', () => {
    expect(
      resolveExplicitHostEndpoint(devices, 'input', { kind: 'default' }, ec20Guids, 'micTest'),
    ).toMatchObject({ ok: false, reason: 'default' });
    expect(
      resolveExplicitHostEndpoint(
        devices,
        'input',
        { label: 'Headset' } as unknown as never,
        ec20Guids,
        'micTest',
      ),
    ).toMatchObject({ ok: false, reason: 'label-only' });
  });

  it('EC20 UAC 端点 → reason=ec20；未知 id → missing；多匹配 → ambiguous', () => {
    expect(
      resolveExplicitHostEndpoint(
        devices,
        'input',
        { kind: 'guid', guid: EC20_MIC_GUID },
        ec20Guids,
        'micTest',
      ),
    ).toMatchObject({ ok: false, reason: 'ec20' });
    expect(
      resolveExplicitHostEndpoint(devices, 'input', { kind: 'id', id: 'nope' }, ec20Guids, 'micTest'),
    ).toMatchObject({ ok: false, reason: 'missing' });
    const dup = [...devices, device(HOST_MIC_ID, HOST_MIC_GUID, 'input')];
    expect(
      resolveExplicitHostEndpoint(dup, 'input', { kind: 'id', id: HOST_MIC_ID }, ec20Guids, 'micTest'),
    ).toMatchObject({ ok: false, reason: 'ambiguous' });
  });

  it('显式宿主 id/GUID 正常解析（不经过 default）', () => {
    expect(
      resolveExplicitHostEndpoint(devices, 'input', { kind: 'id', id: HOST_MIC_ID }, ec20Guids, 'micTest'),
    ).toMatchObject({ ok: true, device: { id: HOST_MIC_ID } });
    expect(
      resolveExplicitHostEndpoint(
        devices,
        'input',
        { kind: 'guid', guid: HOST_MIC_GUID },
        ec20Guids,
        'micTest',
      ),
    ).toMatchObject({ ok: true, device: { id: HOST_MIC_ID } });
  });
});

/* ============================== 推荐端点 ============================== */

describe('A1 可直接测试推荐端点（与通话链同一自动选择结果）', () => {
  it('推荐麦克风 id 作为显式 deviceId 开流；绝不落到 EC20 端点', async () => {
    const h = harness();
    const rec = recommendEc20HostEndpoints(h.port.inputs, h.port.outputs, {
      ec20Guids: new Set([EC20_MIC_GUID, EC20_SPK_GUID]),
      friendlyNames: new Map(),
    });
    expect(rec.mic).not.toBeNull();
    const r = await h.tester.startMic({ deviceId: rec.mic!.id });
    expect(r.ok).toBe(true);
    expect(h.port.starts).toEqual([
      { kind: 'input', deviceId: HOST_MIC_ID, sampleRate: 8000, channels: 1 },
    ]);
    await h.tester.stopMic();
  });

  it('推荐扬声器 id 作为显式 deviceId 播放测试音；不开输入流、不碰 EC20', async () => {
    const h = harness();
    const rec = recommendEc20HostEndpoints(h.port.inputs, h.port.outputs, {
      ec20Guids: new Set([EC20_MIC_GUID, EC20_SPK_GUID]),
      friendlyNames: new Map(),
    });
    expect(rec.speaker).not.toBeNull();
    const r = await h.tester.playSpeaker({ deviceId: rec.speaker!.id });
    expect(r.ok).toBe(true);
    expect(h.port.starts).toEqual([
      { kind: 'output', deviceId: HOST_SPK_ID, sampleRate: 8000, channels: 1 },
    ]);
    expect(h.port.starts.every((s) => s.deviceId !== EC20_SPK_ID)).toBe(true);
  });
});

/* ============================== 麦克风测试 ============================== */

describe('ec20AudioTestMicStart/Stop：采集、电平、自动停、幂等', () => {
  it('显式 id 启动采集并只调用一次 startInput（不开输出/不落盘）', async () => {
    const h = harness();
    const r = await h.tester.startMic({ deviceId: HOST_MIC_ID });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.testId).toBeTruthy();
    expect(r.levelIntervalMs).toBe(EC20_AUDIO_TEST_LEVEL_INTERVAL_MS);
    expect(r.timeoutMs).toBe(EC20_AUDIO_TEST_TIMEOUT_MS);
    expect(h.tester.micRunning).toBe(true);
    expect(h.port.starts).toEqual([
      { kind: 'input', deviceId: HOST_MIC_ID, sampleRate: 8000, channels: 1 },
    ]);
  });

  it('GUID 形态的 deviceId 也按显式 GUID 解析（启动仍传稳定 id）', async () => {
    const h = harness();
    const r = await h.tester.startMic({ deviceId: HOST_MIC_GUID });
    expect(r.ok).toBe(true);
    expect(h.port.starts[0]?.deviceId).toBe(HOST_MIC_ID);
  });

  it('按 100ms 推送 RMS 电平；无数据的区间如实 hasData=false', async () => {
    const h = harness();
    await h.tester.startMic({ deviceId: HOST_MIC_ID });
    h.port.emitInput(HOST_MIC_ID, pcm(Array.from({ length: 800 }, () => 16384)));
    h.timer.advance(EC20_AUDIO_TEST_LEVEL_INTERVAL_MS);
    const first = h.events.at(-1);
    expect(first).toMatchObject({ done: false, hasData: true, level: 0.5 });
    expect(first?.elapsedMs).toBe(EC20_AUDIO_TEST_LEVEL_INTERVAL_MS);
    expect(first?.atMs).toBe(EC20_AUDIO_TEST_LEVEL_INTERVAL_MS);

    h.timer.advance(EC20_AUDIO_TEST_LEVEL_INTERVAL_MS);
    const second = h.events.at(-1);
    expect(second).toMatchObject({ done: false, hasData: false, level: 0 });
  });

  it('5s 自动停止：释放输入流、推送唯一 final 事件、micRunning=false', async () => {
    const h = harness();
    await h.tester.startMic({ deviceId: HOST_MIC_ID });
    h.port.emitInput(HOST_MIC_ID, pcm(Array.from({ length: 400 }, () => 0)));
    h.timer.advance(EC20_AUDIO_TEST_TIMEOUT_MS);
    await flushMicrotasks();

    expect(h.tester.micRunning).toBe(false);
    expect(h.port.stopLog).toEqual([`input:${HOST_MIC_ID}`]);
    const finals = h.events.filter((e) => e.done);
    expect(finals).toHaveLength(1);
    expect(finals[0]).toMatchObject({ done: true, elapsedMs: EC20_AUDIO_TEST_TIMEOUT_MS });
    expect(finals[0]?.code).toBeUndefined();
    expect(h.timer.pending).toBe(0);
  });

  it('stop 幂等：重复 stop 不多停、不重复推 final；未启动时 stop 也 ok', async () => {
    const h = harness();
    expect(await h.tester.stopMic()).toEqual({ ok: true });
    const started = await h.tester.startMic({ deviceId: HOST_MIC_ID });
    expect(started.ok).toBe(true);
    const first = await h.tester.stopMic();
    const second = await h.tester.stopMic();
    expect(first).toEqual({ ok: true });
    expect(second).toEqual({ ok: true });
    expect(h.port.stopLog).toHaveLength(1);
    expect(h.events.filter((e) => e.done)).toHaveLength(1);
    expect(h.tester.micRunning).toBe(false);
  });

  it('通话中拒绝启动（typed call-active，且不开流）', async () => {
    const h = harness();
    h.setCallActive(true);
    const r = await h.tester.startMic({ deviceId: HOST_MIC_ID });
    expect(r).toMatchObject({ ok: false, code: 'call-active' });
    expect(h.port.starts).toHaveLength(0);
  });

  it('通话在测试中开始 → 自动停止并推送失败 final（code=call-active）', async () => {
    const h = harness();
    await h.tester.startMic({ deviceId: HOST_MIC_ID });
    h.setCallActive(true);
    h.timer.advance(EC20_AUDIO_TEST_LEVEL_INTERVAL_MS);
    await flushMicrotasks();
    expect(h.tester.micRunning).toBe(false);
    expect(h.port.stopLog).toEqual([`input:${HOST_MIC_ID}`]);
    const final = h.events.filter((e) => e.done).at(-1);
    expect(final).toMatchObject({ done: true, code: 'call-active' });
  });

  it('通话态读取异常 → fail closed（call-state-unknown，不开流）', async () => {
    const h = harness();
    h.setCallStateThrows(true);
    const r = await h.tester.startMic({ deviceId: HOST_MIC_ID });
    expect(r).toMatchObject({ ok: false, code: 'call-state-unknown' });
    expect(h.port.starts).toHaveLength(0);
  });

  it('设备采集错误 → 释放流并推送 device-gone final', async () => {
    const h = harness();
    await h.tester.startMic({ deviceId: HOST_MIC_ID });
    h.port.emitInputError(HOST_MIC_ID, new Error('device unplugged'));
    await flushMicrotasks();
    expect(h.tester.micRunning).toBe(false);
    expect(h.port.stopLog).toEqual([`input:${HOST_MIC_ID}`]);
    const final = h.events.filter((e) => e.done).at(-1);
    expect(final).toMatchObject({ done: true, code: 'device-gone' });
    expect(final?.error).toContain('device unplugged');
  });

  it('重复 start → mic-already-running（不并发开第二路）', async () => {
    const h = harness();
    await h.tester.startMic({ deviceId: HOST_MIC_ID });
    const second = await h.tester.startMic({ deviceId: HOST_MIC_ID });
    expect(second).toMatchObject({ ok: false, code: 'mic-already-running' });
    expect(h.port.starts).toHaveLength(1);
  });
});

/* ============================== 麦克风端点/端口失败 ============================== */

describe('麦克风测试：端点与端口失败如实 typed（绝不猜/不默认）', () => {
  it('未选择/空 deviceId → invalid-input，不开流', async () => {
    const h = harness();
    for (const input of [{}, { deviceId: '' }, { deviceId: '   ' }, null, 'x']) {
      const r = await h.tester.startMic(input as never);
      expect(r).toMatchObject({ ok: false, code: 'invalid-input' });
    }
    expect(h.port.starts).toHaveLength(0);
  });

  it('{kind:"default"} → endpoint-default；仅显示名 → endpoint-label-only', async () => {
    const h = harness();
    const def = await h.tester.startMic({ deviceId: { kind: 'default' } } as never);
    expect(def).toMatchObject({ ok: false, code: 'endpoint-default' });
    const labelled = await h.tester.startMic({ deviceId: { label: 'Headset' } } as never);
    expect(labelled).toMatchObject({ ok: false, code: 'endpoint-label-only' });
    expect(h.port.starts).toHaveLength(0);
  });

  it('EC20 UAC 麦克风 → endpoint-ec20；未知 id → endpoint-missing', async () => {
    const h = harness();
    expect(await h.tester.startMic({ deviceId: EC20_MIC_ID })).toMatchObject({
      ok: false,
      code: 'endpoint-ec20',
    });
    expect(await h.tester.startMic({ deviceId: 'wasapi:{missing}' })).toMatchObject({
      ok: false,
      code: 'endpoint-missing',
    });
    expect(h.port.starts).toHaveLength(0);
  });

  it('多匹配 → endpoint-ambiguous；端口枚举失败 → port-unavailable', async () => {
    const h = harness();
    h.port.inputs = [
      device(HOST_MIC_ID, HOST_MIC_GUID, 'input'),
      device(HOST_MIC_ID, HOST_MIC_GUID, 'input'),
      device(EC20_MIC_ID, EC20_MIC_GUID, 'input'),
    ];
    expect(await h.tester.startMic({ deviceId: HOST_MIC_ID })).toMatchObject({
      ok: false,
      code: 'endpoint-ambiguous',
    });

    const broken = harness({ createPort: async () => Promise.reject(new Error('decibri missing')) });
    expect(await broken.tester.startMic({ deviceId: HOST_MIC_ID })).toMatchObject({
      ok: false,
      code: 'port-unavailable',
    });
  });

  it('EC20 GUID 拒绝名单读取失败 → ec20-guard-unavailable（不允许无名单测试）', async () => {
    const h = harness({
      getEc20Guids: async () => {
        throw new Error('registry query failed');
      },
    });
    const r = await h.tester.startMic({ deviceId: HOST_MIC_ID });
    expect(r).toMatchObject({ ok: false, code: 'ec20-guard-unavailable' });
    expect(h.port.starts).toHaveLength(0);
  });

  it('设备被占用 → endpoint-occupied；启动时已消失 → device-gone', async () => {
    const busy = harness();
    busy.port.failOnStart = () => new AudioPortError('device-busy', 'WASAPI exclusive');
    expect(await busy.tester.startMic({ deviceId: HOST_MIC_ID })).toMatchObject({
      ok: false,
      code: 'endpoint-occupied',
    });

    const gone = harness();
    gone.port.failOnStart = () => new AudioPortError('device-not-found', 'unplugged');
    expect(await gone.tester.startMic({ deviceId: HOST_MIC_ID })).toMatchObject({
      ok: false,
      code: 'device-gone',
    });
  });
});

/* ============================== 扬声器测试 ============================== */

describe('ec20AudioTestSpeaker：显式输出、短音、低音量、释放', () => {
  it('默认 ding/700ms/low：只在显式输出端点写 PCM，drain 后 stop', async () => {
    const h = harness();
    const r = await h.tester.playSpeaker({ deviceId: HOST_SPK_ID });
    expect(r).toMatchObject({ ok: true, tone: 'ding', ms: 700, volume: 'low' });
    expect(h.port.starts).toEqual([
      { kind: 'output', deviceId: HOST_SPK_ID, sampleRate: 8000, channels: 1 },
    ]);
    const bytes = toneBytes(h.port.outputWrites);
    expect(bytes.length).toBe(((8000 * 700) / 1000) * 2);
    expect(maxAbsSample(bytes)).toBeGreaterThan(0);
    expect(maxAbsSample(bytes)).toBeLessThanOrEqual(
      Math.ceil(32767 * EC20_AUDIO_TEST_LOW_TONE_AMPLITUDE) + 1,
    );
    expect(h.port.drainCount).toBe(1);
    expect(h.port.stopLog).toEqual([`output:${HOST_SPK_ID}`]);
  });

  it('sine + 500ms 边界合法，写满时长后释放', async () => {
    const h = harness();
    const r = await h.tester.playSpeaker({ deviceId: HOST_SPK_ID, tone: 'sine', ms: 500 });
    expect(r.ok).toBe(true);
    expect(toneBytes(h.port.outputWrites).length).toBe(((8000 * 500) / 1000) * 2);
    expect(h.port.stopLog).toEqual([`output:${HOST_SPK_ID}`]);
  });

  it('tone/ms/volume 越界或缺失 → invalid-input，不开流', async () => {
    const h = harness();
    const badInputs: unknown[] = [
      null,
      {},
      { deviceId: '' },
      { deviceId: HOST_SPK_ID, ms: 499 },
      { deviceId: HOST_SPK_ID, ms: 1001 },
      { deviceId: HOST_SPK_ID, ms: 700.5 },
      { deviceId: HOST_SPK_ID, ms: '700' },
      { deviceId: HOST_SPK_ID, tone: 'buzz' },
      { deviceId: HOST_SPK_ID, volume: 'loud' },
    ];
    for (const input of badInputs) {
      const r = await h.tester.playSpeaker(input as never);
      expect(r).toMatchObject({ ok: false, code: 'invalid-input' });
    }
    expect(h.port.starts).toHaveLength(0);
  });

  it('默认/仅显示名/EC20/缺失 → typed 拒绝，且不开输出流', async () => {
    const h = harness();
    expect(
      await h.tester.playSpeaker({ deviceId: { kind: 'default' } } as never),
    ).toMatchObject({ ok: false, code: 'endpoint-default' });
    expect(
      await h.tester.playSpeaker({ deviceId: { label: 'Headset' } } as never),
    ).toMatchObject({ ok: false, code: 'endpoint-label-only' });
    expect(await h.tester.playSpeaker({ deviceId: EC20_SPK_ID })).toMatchObject({
      ok: false,
      code: 'endpoint-ec20',
    });
    expect(await h.tester.playSpeaker({ deviceId: 'wasapi:{missing}' })).toMatchObject({
      ok: false,
      code: 'endpoint-missing',
    });
    expect(h.port.starts).toHaveLength(0);
  });

  it('通话中拒绝播放（call-active），即使当前无麦克风测试', async () => {
    const h = harness();
    h.setCallActive(true);
    const r = await h.tester.playSpeaker({ deviceId: HOST_SPK_ID });
    expect(r).toMatchObject({ ok: false, code: 'call-active' });
    expect(h.port.starts).toHaveLength(0);
  });

  it('同时只允许一路测试音：播放中再点 → speaker-busy', async () => {
    const h = harness();
    h.port.blockOutputWrites = true;
    const first = h.tester.playSpeaker({ deviceId: HOST_SPK_ID });
    await flushMicrotasks();
    const second = await h.tester.playSpeaker({ deviceId: HOST_SPK_ID });
    expect(second).toMatchObject({ ok: false, code: 'speaker-busy' });
    h.port.releaseBlockedOutputWrites();
    expect((await first).ok).toBe(true);
    expect(h.port.starts).toHaveLength(1);
  });

  it('播放流错误 → speaker-play-failed，且仍然 stop 释放', async () => {
    const h = harness();
    h.port.blockOutputWrites = true;
    const pending = h.tester.playSpeaker({ deviceId: HOST_SPK_ID });
    await flushMicrotasks();
    h.port.emitOutputError(HOST_SPK_ID, new AudioPortError('device-failed', 'speaker died'));
    h.port.releaseBlockedOutputWrites();
    const r = await pending;
    expect(r).toMatchObject({ ok: false, code: 'speaker-play-failed' });
    expect(h.port.stopLog).toEqual([`output:${HOST_SPK_ID}`]);
  });

  it('输出被占用/启动失败 → endpoint-occupied / speaker-start-failed', async () => {
    const busy = harness();
    busy.port.failOnStart = () => new AudioPortError('device-busy', 'in use');
    expect(await busy.tester.playSpeaker({ deviceId: HOST_SPK_ID })).toMatchObject({
      ok: false,
      code: 'endpoint-occupied',
    });

    const broken = harness();
    broken.port.failOnStart = () => new Error('SPEAKER_OPEN_FAILED');
    expect(await broken.tester.playSpeaker({ deviceId: HOST_SPK_ID })).toMatchObject({
      ok: false,
      code: 'speaker-start-failed',
    });
    expect(broken.port.stopLog).toHaveLength(0);
  });

  it('EC20 GUID 名单读取失败 → ec20-guard-unavailable', async () => {
    const h = harness({
      getEc20Guids: async () => {
        throw new Error('registry unavailable');
      },
    });
    expect(await h.tester.playSpeaker({ deviceId: HOST_SPK_ID })).toMatchObject({
      ok: false,
      code: 'ec20-guard-unavailable',
    });
  });
});

/* ============================== EC20 UAC GUID 拒绝名单 ============================== */

describe('collectEc20UacGuids：只读注册表两表收集 EC20 UAC 端点', () => {
  it('收集 VID_2C7C&PID_0125&MI_05 容器的 render/capture 端点 GUID（大小写不敏感）', () => {
    const raw: WindowsAudioRegistryRaw = {
      usbContainers: {
        'USB\\VID_2C7C&PID_0125&MI_05\\6&ABC&0&5': '{Ec20-Container}',
        'USB\\VID_2C7C&PID_0125&MI_02\\6&ABC&0&2': '{AT-Container}',
        'USB\\VID_1234&PID_5678&MI_05\\6&DEF&0&5': '{Other-Container}',
      },
      swdContainers: {
        'SWD\\MMDEVAPI\\{0.0.1.00000000}.{EC20-RENDER}': '{EC20-CONTAINER}',
        'SWD\\MMDEVAPI\\{0.0.1.00000000}.{EC20-CAPTURE}': '{ec20-container}',
        'SWD\\MMDEVAPI\\{0.0.1.00000000}.{AT-GUID}': '{AT-CONTAINER}',
        'SWD\\MMDEVAPI\\{0.0.1.00000000}.{OTHER-GUID}': '{OTHER-CONTAINER}',
      },
    };
    expect([...collectEc20UacGuids(raw)].sort()).toEqual(['{EC20-CAPTURE}', '{EC20-RENDER}']);
  });

  it('没有 MI_05/容器时返回空集（不编造拒绝名单）', () => {
    expect(
      collectEc20UacGuids({
        usbContainers: { 'USB\\VID_2C7C&PID_0125&MI_02\\6&ABC&0&2': '{AT}' },
        swdContainers: { 'SWD\\MMDEVAPI\\{0.0.1.0}.{X}': '{AT}' },
      }),
    ).toEqual(new Set());
  });
});

/* ============================== 失败信封工具 + 源码守卫 ============================== */

describe('失败信封与源码守卫（不落盘 / 不碰 DB / decibri 惰性）', () => {
  it('ec20AudioTestFailure 产出 {ok:false,code,error}，error 可读', () => {
    expect(ec20AudioTestFailure('call-active', '通话中')).toEqual({
      ok: false,
      code: 'call-active',
      error: '通话中',
    });
    expect(ec20AudioTestFailure('mic-start-failed', new Error('boom')).error).toBe('boom');
  });

  it('audioTest.ts 不直接 import decibri、不 import DB/业务录音/文件系统', () => {
    const src = readSrc('src/ec20/audioTest.ts');
    expect(src).not.toMatch(/from\s+['"]decibri['"]/);
    expect(src).not.toMatch(/import\(\s*['"]decibri['"]\s*\)/);
    expect(src).not.toMatch(
      /from\s+['"][^'"]*(?:database|callAudioService|callController|wavSink|store|scrcpyRunner)[^'"]*['"]/,
    );
    expect(src).not.toMatch(/insertCapturing|appendStereoFrame|addCall\s*\(/);
    expect(src).not.toMatch(/node:fs|fs\.promises/);
  });

  it('audioTest.ts 不改变系统默认端点（无默认选择/无 default 设备写入）', () => {
    const src = readSrc('src/ec20/audioTest.ts');
    expect(src).not.toMatch(/kind\s*:\s*['"]default['"]/);
    expect(src).not.toMatch(/setDefault|setDefaultDevice|deviceId\s*:\s*null/);
  });
});

/* ============================== IPC 五层接线守卫 ============================== */

describe('A1 IPC 接线守卫（main / preload / types）', () => {
  it('main.js 注册三条测试通道并做信封收敛（永不 reject）', () => {
    const main = readSrc('src/main.js');
    expect(main).toMatch(
      /import\s*\{[^}]*\bcreateEc20AudioTester\b[^}]*\}\s*from\s*'\.\/ec20\/audioTest'/,
    );
    for (const channel of [
      'ec20:audioTestMicStart',
      'ec20:audioTestMicStop',
      'ec20:audioTestSpeaker',
    ]) {
      expect(main, `缺少 ipcMain.handle('${channel}')`).toContain(`ipcMain.handle('${channel}'`);
    }
    // 电平事件：走唯一渲染转发器 + 通道常量
    expect(main).toContain('EC20_AUDIO_TEST_LEVEL_CHANNEL');
    expect(main).toMatch(/sendToRenderer\(\s*EC20_AUDIO_TEST_LEVEL_CHANNEL/);
    // 通话中门禁来自 ec20Service.getCallState（不复制通话裁决）
    expect(main).toMatch(/getCallState\(\)/);
    expect(main).toMatch(/phase\s*!==\s*'idle'/);
    // 拒绝名单来自只读注册表快照
    expect(main).toMatch(/collectEc20UacGuids/);
    expect(main).toMatch(/readWindowsAudioRegistryRaw/);
    // 三个 handler 都有 try/catch（IPC 不得 reject）
    for (const channel of ['ec20:audioTestMicStart', 'ec20:audioTestMicStop', 'ec20:audioTestSpeaker']) {
      const at = main.indexOf(`ipcMain.handle('${channel}'`);
      const block = main.slice(at, at + 700);
      expect(block, `${channel} 缺少 try/catch`).toMatch(/try\s*\{[\s\S]*catch\s*\(/);
    }
  });

  it('preload.js 暴露三个 invoke 桥 + 电平事件反订阅', () => {
    const preload = readSrc('src/preload.js');
    expect(preload).toMatch(
      /ec20AudioTestMicStart\s*:\s*\(input\)\s*=>\s*ipcRenderer\.invoke\('ec20:audioTestMicStart',\s*input\)/,
    );
    expect(preload).toMatch(
      /ec20AudioTestMicStop\s*:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('ec20:audioTestMicStop'\)/,
    );
    expect(preload).toMatch(
      /ec20AudioTestSpeaker\s*:\s*\(input\)\s*=>\s*ipcRenderer\.invoke\('ec20:audioTestSpeaker',\s*input\)/,
    );
    expect(preload).toMatch(/onEc20AudioTestLevel\s*:\s*\(callback\)\s*=>\s*\{/);
    expect(preload).toContain("ipcRenderer.on('ec20:audio-test-level', listener)");
    expect(preload).toMatch(
      /return\s*\(\)\s*=>\s*ipcRenderer\.removeListener\('ec20:audio-test-level',\s*listener\)/,
    );
  });

  it('types.d.ts 声明 A1 四个成员且形状 type-only 转发自 src/ec20/audioTest.ts', () => {
    const types = readSrc('src/types.d.ts');
    expect(types).toMatch(
      /import\s+type\s*\{[\s\S]*?\bEc20AudioTestMicStartInput\b[\s\S]*?\}\s*from\s*'\.\/ec20\/audioTest'/,
    );
    expect(types).toMatch(
      /ec20AudioTestMicStart\s*:\s*\(input:\s*_Ec20AudioTestMicStartInput\)\s*=>\s*Promise<_Ec20AudioTestMicStartResult>/,
    );
    expect(types).toMatch(
      /ec20AudioTestMicStop\s*:\s*\(\)\s*=>\s*Promise<_Ec20AudioTestMicStopResult>/,
    );
    expect(types).toMatch(
      /ec20AudioTestSpeaker\s*:\s*\(input:\s*_Ec20AudioTestSpeakerInput\)\s*=>\s*Promise<_Ec20AudioTestSpeakerResult>/,
    );
    expect(types).toMatch(
      /onEc20AudioTestLevel\s*:\s*\(callback:\s*\(data:\s*_Ec20AudioTestLevelEvent\)\s*=>\s*void\)\s*=>\s*\(\)\s*=>\s*void/,
    );
    expect(types).toMatch(/type\s+Ec20AudioTestLevelEvent\s*=\s*_Ec20AudioTestLevelEvent/);
  });

  it('电平通道常量与事件约定一致（kebab-case，同 sms-arrived）', () => {
    expect(EC20_AUDIO_TEST_LEVEL_CHANNEL).toBe('ec20:audio-test-level');
  });
});