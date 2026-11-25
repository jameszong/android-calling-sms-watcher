/**
 * audioBridge 单测：注入假端口/假帧汇，验证四路路由、L/R 交织、端点解析
 * （缺失/歧义/仅显示名/占用）、启动与收尾顺序、幂等、错误失败关闭、重采样安全网、
 * 溢出丢弃。
 *
 * 绝不打开真实音频设备；也不加载 decibri（真实适配器是 lazy import，测试不触发）。
 */
import { describe, it, expect } from 'vitest';
import {
  AudioBridge,
  AudioBridgeError,
  AudioPortError,
  resolveEndpoint,
  extractWasapiGuid,
} from '../../src/ec20/audioBridge.js';
import type {
  AudioBridgeOptions,
  AudioDevice,
  AudioOutputHandle,
  EndpointSelector,
  StereoFrameSink,
} from '../../src/ec20/audioBridge.js';
import { FakeAudioPort, FakeStereoFrameSink, BlockingFrameSink } from './fakes.js';

const HOST_MIC_ID = 'wasapi:{0.0.1.00000000}.{11111111-AAAA-BBBB-CCCC-000000000001}';
const HOST_SPK_ID = 'wasapi:{0.0.0.00000000}.{22222222-AAAA-BBBB-CCCC-000000000002}';
const EC20_SPK_ID = 'wasapi:{0.0.0.00000000}.{33333333-AAAA-BBBB-CCCC-000000000003}';
const EC20_MIC_ID = 'wasapi:{0.0.1.00000000}.{44444444-AAAA-BBBB-CCCC-000000000004}';

const HOST_MIC_GUID = '{11111111-AAAA-BBBB-CCCC-000000000001}';
const HOST_SPK_GUID = '{22222222-AAAA-BBBB-CCCC-000000000002}';
const EC20_SPK_GUID = '{33333333-AAAA-BBBB-CCCC-000000000003}';
const EC20_MIC_GUID = '{44444444-AAAA-BBBB-CCCC-000000000004}';

const HOST_MIC: AudioDevice = {
  id: HOST_MIC_ID,
  guid: HOST_MIC_GUID,
  // 本地化显示名：选择绝不允许依赖它
  name: '麦克风阵列 (Realtek(R) Audio)',
  index: 0,
  kind: 'input',
  isDefault: true,
};
const HOST_SPK: AudioDevice = {
  id: HOST_SPK_ID,
  guid: HOST_SPK_GUID,
  name: '扬声器 (Realtek(R) Audio)',
  index: 0,
  kind: 'output',
  isDefault: true,
};
const EC20_SPK: AudioDevice = {
  id: EC20_SPK_ID,
  guid: EC20_SPK_GUID,
  name: 'Headset Earphone (Quectel USB Audio)',
  index: 3,
  kind: 'output',
  isDefault: false,
};
const EC20_MIC: AudioDevice = {
  id: EC20_MIC_ID,
  guid: EC20_MIC_GUID,
  name: 'Headset Microphone (Quectel USB Audio)',
  index: 3,
  kind: 'input',
  isDefault: false,
};

function portWithDevices(): FakeAudioPort {
  const port = new FakeAudioPort();
  port.inputs = [HOST_MIC, EC20_MIC];
  port.outputs = [HOST_SPK, EC20_SPK];
  return port;
}

const LOCAL_MIC: EndpointSelector = { kind: 'default' };
const LOCAL_SPEAKER: EndpointSelector = { kind: 'default' };
const REMOTE_MIC: EndpointSelector = { kind: 'guid', guid: EC20_MIC_GUID };
const REMOTE_SPEAKER: EndpointSelector = { kind: 'guid', guid: EC20_SPK_GUID };

function makeBridge(
  port: FakeAudioPort,
  sink: StereoFrameSink = new FakeStereoFrameSink(),
  overrides: Partial<AudioBridgeOptions> = {},
): { bridge: AudioBridge; sink: StereoFrameSink } {
  const bridge = new AudioBridge({
    port,
    sink,
    localMic: LOCAL_MIC,
    localSpeaker: LOCAL_SPEAKER,
    remoteMic: REMOTE_MIC,
    remoteSpeaker: REMOTE_SPEAKER,
    ...overrides,
  });
  return { bridge, sink };
}

/** 生成 ramp 单声道样本（便于核对重采样） */
function ramp(n: number, start = 0): Int16Array {
  return Int16Array.from({ length: n }, (_, i) => start + i);
}

function toBytes(samples: Int16Array): Buffer {
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
}

/** 断言同步抛出的 AudioBridgeError 具体 code（不依赖 toThrowError 的匹配器语义） */
function expectBridgeErrorCode(fn: () => unknown, code: string): void {
  let caught: unknown = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(AudioBridgeError);
  expect((caught as AudioBridgeError).code).toBe(code);
}

describe('resolveEndpoint', () => {
  const devices: AudioDevice[] = [HOST_MIC, EC20_MIC, HOST_SPK, EC20_SPK];

  it('按稳定 GUID 选择（大小写不敏感）', () => {
    const d = resolveEndpoint(devices, { kind: 'guid', guid: EC20_MIC_GUID.toLowerCase() }, 'input', 'remoteMic');
    expect(d.id).toBe(EC20_MIC_ID);
  });

  it('按精确 id 选择', () => {
    const d = resolveEndpoint(devices, { kind: 'id', id: EC20_SPK_ID }, 'output', 'remoteSpeaker');
    expect(d.guid).toBe(EC20_SPK_GUID);
  });

  it('default 选择该方向的系统默认设备', () => {
    expect(resolveEndpoint(devices, { kind: 'default' }, 'input', 'localMic').id).toBe(HOST_MIC_ID);
    expect(resolveEndpoint(devices, { kind: 'default' }, 'output', 'localSpeaker').id).toBe(HOST_SPK_ID);
  });

  it('缺失 → endpoint-missing', () => {
    expectBridgeErrorCode(
      () => resolveEndpoint([HOST_MIC], { kind: 'guid', guid: EC20_MIC_GUID }, 'input', 'remoteMic'),
      'endpoint-missing',
    );
  });

  it('同 GUID 多个设备 → endpoint-ambiguous（不猜）', () => {
    const dup: AudioDevice = { ...EC20_MIC, id: 'wasapi:clone' };
    expectBridgeErrorCode(
      () => resolveEndpoint([HOST_MIC, EC20_MIC, dup], REMOTE_MIC, 'input', 'remoteMic'),
      'endpoint-ambiguous',
    );
  });

  it('仅显示名（label-only）→ 拒绝，绝不按本地化名字选设备', () => {
    const labelOnly = { kind: 'label', label: 'Headset Microphone (Quectel USB Audio)' } as unknown;
    expectBridgeErrorCode(
      () => resolveEndpoint(devices, labelOnly as EndpointSelector, 'input', 'remoteMic'),
      'endpoint-label-only',
    );
  });
});

describe('extractWasapiGuid', () => {
  it('从 decibri wasapi id 提取尾部 GUID', () => {
    expect(extractWasapiGuid(EC20_SPK_ID)).toBe(EC20_SPK_GUID);
    expect(extractWasapiGuid('wasapi:{0.0.1.00000000}.{abc-def}')).toBe('{abc-def}');
  });

  it('非 WASAPI / 无 GUID 的设备 id → null', () => {
    expect(extractWasapiGuid('alsa:hw:0,0')).toBeNull();
    expect(extractWasapiGuid('')).toBeNull();
  });
});

describe('AudioBridge：四路路由', () => {
  it('启动顺序 = 两个输出在前、两个输入在后，全部 8k 单声道', async () => {
    const port = portWithDevices();
    const { bridge } = makeBridge(port);
    await bridge.start();
    expect(bridge.state).toBe('running');
    expect(port.starts.map((s) => `${s.kind}:${s.deviceId ?? 'default'}`)).toEqual([
      `output:default`,
      `output:${EC20_SPK_ID}`,
      `input:default`,
      `input:${EC20_MIC_ID}`,
    ]);
    for (const s of port.starts) {
      expect(s.sampleRate).toBe(8000);
      expect(s.channels).toBe(1);
    }
    await bridge.stop();
  });

  it('PC 默认麦克风 → EC20 speaker：原始字节直通不被改写', async () => {
    const port = portWithDevices();
    const { bridge } = makeBridge(port);
    await bridge.start();
    const chunk = toBytes(Int16Array.from([1, 2, 3, 4]));
    port.emitInput(null, chunk);
    const toEc20 = port.outputWrites.filter((w) => w.deviceId === EC20_SPK_ID);
    expect(toEc20.map((w) => Array.from(w.bytes))).toEqual([Array.from(chunk)]);
    await bridge.stop();
  });

  it('EC20 麦克风 → PC 默认扬声器：原始字节直通不被改写', async () => {
    const port = portWithDevices();
    const { bridge } = makeBridge(port);
    await bridge.start();
    const chunk = toBytes(Int16Array.from([-1, -2, -3]));
    port.emitInput(EC20_MIC_ID, chunk);
    const toHost = port.outputWrites.filter((w) => w.deviceId === null);
    expect(toHost.map((w) => Array.from(w.bytes))).toEqual([Array.from(chunk)]);
    await bridge.stop();
  });

  it('两路同时 tee 进录音汇：L=我方(PC mic) / R=对方(EC20 mic)，精确交织', async () => {
    const port = portWithDevices();
    const sink = new FakeStereoFrameSink();
    const { bridge } = makeBridge(port, sink);
    await bridge.start();

    const left = ramp(320, 1);
    const right = ramp(320, 1001);
    // 故意按奇数字节切块喂入：半个样本跨 chunk，由 MonoChunker 拼接
    const leftBytes = toBytes(left);
    const rightBytes = toBytes(right);
    port.emitInput(null, leftBytes.subarray(0, 101));
    port.emitInput(EC20_MIC_ID, rightBytes.subarray(0, 77));
    port.emitInput(null, leftBytes.subarray(101));
    port.emitInput(EC20_MIC_ID, rightBytes.subarray(77));

    expect(sink.frames.length).toBe(1);
    expect(sink.frames[0].left).toEqual(Array.from(left));
    expect(sink.frames[0].right).toEqual(Array.from(right));
    await bridge.stop();
  });

  it('帧切分：960 样本两侧 → 3 帧（320×3）', async () => {
    const port = portWithDevices();
    const sink = new FakeStereoFrameSink();
    const { bridge } = makeBridge(port, sink);
    await bridge.start();
    port.emitInput(null, toBytes(ramp(960, 1)));
    port.emitInput(EC20_MIC_ID, toBytes(ramp(960, 1001)));
    expect(sink.frames.map((f) => f.left.length)).toEqual([320, 320, 320]);
    expect(sink.frames[2].left[319]).toBe(960);
    expect(sink.frames[2].right[0]).toBe(1001 + 640);
    await bridge.stop();
  });

  it('stop 时 flush：两侧余量补齐成一帧（短侧补零）', async () => {
    const port = portWithDevices();
    const sink = new FakeStereoFrameSink();
    const { bridge } = makeBridge(port, sink);
    await bridge.start();
    port.emitInput(null, toBytes(ramp(100, 1)));
    port.emitInput(EC20_MIC_ID, toBytes(ramp(40, 1001)));
    expect(sink.frames.length).toBe(0);
    await bridge.stop();
    expect(sink.frames.length).toBe(1);
    expect(sink.frames[0].left.length).toBe(100);
    expect(sink.frames[0].right.slice(0, 40)).toEqual(Array.from(ramp(40, 1001)));
    expect(sink.frames[0].right.slice(40)).toEqual(new Array(60).fill(0));
    expect(sink.flushCount).toBe(1);
  });
});

describe('AudioBridge：启动失败失败关闭', () => {
  it('端点缺失 → endpoint-missing，且不打开任何流', async () => {
    const port = portWithDevices();
    port.inputs = [HOST_MIC]; // EC20 mic 不在
    const { bridge } = makeBridge(port);
    await expect(bridge.start()).rejects.toMatchObject({ code: 'endpoint-missing' });
    expect(port.starts).toEqual([]);
    expect(bridge.state).toBe('failed');
  });

  it('端点歧义 → endpoint-ambiguous，且不打开任何流', async () => {
    const port = portWithDevices();
    port.inputs = [HOST_MIC, EC20_MIC, { ...EC20_MIC, id: 'wasapi:duplicate' }];
    const { bridge } = makeBridge(port);
    await expect(bridge.start()).rejects.toMatchObject({ code: 'endpoint-ambiguous' });
    expect(port.starts).toEqual([]);
  });

  it('设备被占用 → endpoint-occupied，已开流按逆序关闭', async () => {
    const port = portWithDevices();
    port.failOnStart = (kind, deviceId) =>
      kind === 'output' && deviceId === EC20_SPK_ID ? new AudioPortError('device-busy', 'WASAPI busy') : null;
    const { bridge } = makeBridge(port);
    await expect(bridge.start()).rejects.toMatchObject({ code: 'endpoint-occupied' });
    expect(port.stopLog).toEqual(['output:default']);
    expect(bridge.state).toBe('failed');
  });

  it('启动非占用类错误 → start-failed，同样清理已开流', async () => {
    const port = portWithDevices();
    port.failOnStart = (kind) => (kind === 'input' ? new AudioPortError('device-failed', 'boom') : null);
    const { bridge } = makeBridge(port);
    await expect(bridge.start()).rejects.toMatchObject({ code: 'start-failed' });
    // 两个输出已开 → 逆序关闭
    expect(port.stopLog).toEqual([`output:${EC20_SPK_ID}`, 'output:default']);
    expect(bridge.state).toBe('failed');
  });

  it('start 串行：运行中再次 start → already-started', async () => {
    const port = portWithDevices();
    const { bridge } = makeBridge(port);
    await bridge.start();
    await expect(bridge.start()).rejects.toMatchObject({ code: 'already-started' });
    await bridge.stop();
  });

  it('未启动时 stop 是幂等空操作', async () => {
    const port = portWithDevices();
    const { bridge } = makeBridge(port);
    await bridge.stop();
    await bridge.stop();
    expect(port.stopLog).toEqual([]);
    expect(bridge.state).toBe('stopped');
  });
});

describe('AudioBridge：状态真实性与收尾', () => {
  it('流未全部就绪前不得谎报 running', async () => {
    const port = portWithDevices();
    port.deferNextOutputStart = true;
    const { bridge } = makeBridge(port);
    const started = bridge.start();
    await Promise.resolve();
    expect(bridge.state).toBe('starting');
    expect(bridge.running).toBe(false);
    port.releaseDeferredOutputs();
    await started;
    expect(bridge.state).toBe('running');
    expect(bridge.running).toBe(true);
    await bridge.stop();
  });

  it('stop 逆序收尾（先输入后输出），且 stop 幂等只结算一次', async () => {
    const port = portWithDevices();
    const sink = new FakeStereoFrameSink();
    const { bridge } = makeBridge(port, sink);
    await bridge.start();
    await bridge.stop();
    await bridge.stop();
    expect(port.stopLog).toEqual([
      `input:${EC20_MIC_ID}`,
      'input:default',
      `output:${EC20_SPK_ID}`,
      'output:default',
    ]);
    expect(sink.flushCount).toBe(1);
    expect(bridge.state).toBe('stopped');
  });

  it('捕获流错误 → stream-failed 回调、全部停流、状态 failed', async () => {
    const port = portWithDevices();
    const errors: AudioBridgeError[] = [];
    const { bridge } = makeBridge(port, new FakeStereoFrameSink(), { onError: (e) => errors.push(e) });
    await bridge.start();
    port.emitInputError(null, new Error('device lost'));
    await bridge.stop();
    expect(errors.length).toBe(1);
    expect(errors[0]).toMatchObject({ code: 'stream-failed' });
    expect(bridge.state).toBe('failed');
    expect(port.stopLog.length).toBe(4);
  });

  it('音频未就绪时不写坏数据：采集在 start 之前不可能喂入（端口未注册）', () => {
    const port = portWithDevices();
    expect(() => port.emitInput(null, Buffer.from([1, 2]))).toThrow();
  });
});

describe('AudioBridge：重采样安全网与溢出', () => {
  it('设备原生 48k 回退：1920 样本一帧 → 8k 320 样本，播放与录音同源', async () => {
    const port = portWithDevices();
    port.inputSampleRateOverride = 48000; // 设备只能在 48k 打开
    const sink = new FakeStereoFrameSink();
    const { bridge } = makeBridge(port, sink);
    await bridge.start();
    const left48k = ramp(1920, 0);
    const right48k = ramp(1920, 10000);
    port.emitInput(null, toBytes(left48k));
    port.emitInput(EC20_MIC_ID, toBytes(right48k));

    // 8k 帧 = 320 样本，每 6 个 48k 样本取 1 个
    expect(sink.frames.length).toBe(1);
    expect(sink.frames[0].left.length).toBe(320);
    expect(sink.frames[0].left[0]).toBe(0);
    expect(sink.frames[0].left[1]).toBe(6);
    expect(sink.frames[0].right[319]).toBe(10000 + 1914);
    // 播放侧同样落到 8k
    const toEc20 = port.outputWrites.filter((w) => w.deviceId === EC20_SPK_ID);
    expect(toEc20.length).toBe(1);
    expect(toEc20[0].bytes.length).toBe(320 * 2);
    await bridge.stop();
  });

  it('录音汇背压超限 → 丢帧计数 + onOverflow，不无限占内存', async () => {
    const port = portWithDevices();
    const sink = new BlockingFrameSink();
    const overflow: number[] = [];
    const { bridge } = makeBridge(port, sink, { maxPendingFrames: 1, onOverflow: (n) => overflow.push(n) });
    await bridge.start();
    port.emitInput(null, toBytes(ramp(960, 1)));
    port.emitInput(EC20_MIC_ID, toBytes(ramp(960, 1001)));
    expect(sink.frames.length).toBe(1);
    expect(bridge.stats.droppedFrames).toBe(2);
    expect(overflow).toEqual([2]);
    sink.releaseAll();
    await bridge.stop();
  });
});

/** 让挂起的 Promise 链（writeAsync → then → pump）跑完 */
async function flushMicrotasks(rounds = 64): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

describe('AudioBridge：P1-1 输出错误通道', () => {
  it('输出流错误 → typed stream-failed、四路全部停止、状态 failed', async () => {
    const port = portWithDevices();
    const errors: AudioBridgeError[] = [];
    const { bridge } = makeBridge(port, new FakeStereoFrameSink(), { onError: (e) => errors.push(e) });
    await bridge.start();
    port.emitInput(null, toBytes(ramp(320, 1))); // 已有数据在流动
    port.emitOutputError(null, new Error('speaker lost'));
    await bridge.stop();

    expect(errors.length).toBe(1);
    expect(errors[0]).toBeInstanceOf(AudioBridgeError);
    expect(errors[0].code).toBe('stream-failed');
    expect(errors[0].role).toBe('localSpeaker');
    expect(bridge.state).toBe('failed');
    expect(bridge.failed).toBe(true);
    expect(bridge.running).toBe(false);
    expect(port.stopLog.length).toBe(4);
  });

  it('首帧数据之前输出报错 → 失败关闭，不谎报 running', async () => {
    const port = portWithDevices();
    const errors: AudioBridgeError[] = [];
    const { bridge } = makeBridge(port, new FakeStereoFrameSink(), { onError: (e) => errors.push(e) });
    await bridge.start();
    expect(bridge.running).toBe(true);
    expect(port.outputWrites.length).toBe(0);

    port.emitOutputError(EC20_SPK_ID, new Error('device removed'));
    await bridge.stop();

    expect(errors.length).toBe(1);
    expect(errors[0].role).toBe('remoteSpeaker');
    expect(bridge.failed).toBe(true);
    expect(bridge.running).toBe(false);
  });

  it('输出错误重复上报只结算一次（onError 一次、收尾一次）', async () => {
    const port = portWithDevices();
    const errors: AudioBridgeError[] = [];
    const { bridge } = makeBridge(port, new FakeStereoFrameSink(), { onError: (e) => errors.push(e) });
    await bridge.start();
    port.emitOutputError(null, new Error('first'));
    port.emitOutputError(null, new Error('second'));
    await bridge.stop();

    expect(errors.length).toBe(1);
    expect(port.stopLog.length).toBe(4);
  });

  it('适配器：speaker error 事件 → typed AudioPortError；句柄转发异步写与欠载计数', async () => {
    const mod = await import('../../src/ec20/audioBridge.js');
    const factory = (mod as Record<string, unknown>).createSpeakerAudioOutputHandle as
      | ((speaker: unknown, sampleRate: number, onError: (err: AudioPortError) => void) => AudioOutputHandle)
      | undefined;
    expect(typeof factory).toBe('function');

    const listeners: Array<(err: Error) => void> = [];
    const writes: number[] = [];
    const stops: number[] = [];
    let drains = 0;
    const speaker = {
      writeAsync: async (pcm: Buffer) => {
        writes.push(pcm.length);
      },
      drainAsync: async () => {
        drains++;
      },
      on: (event: string, listener: (err: Error) => void) => {
        if (event === 'error') listeners.push(listener);
        return speaker;
      },
      stop: () => {
        stops.push(1);
      },
      underrunCount: 7,
    };

    const portErrors: AudioPortError[] = [];
    const handle = factory!(speaker, 8000, (err) => portErrors.push(err));
    expect(handle.sampleRate).toBe(8000);
    expect(handle.underrunCount).toBe(7);
    await handle.writeAsync(Buffer.alloc(4));
    expect(writes).toEqual([4]);
    await handle.drainAsync();
    expect(drains).toBe(1);

    expect(listeners.length).toBe(1);
    listeners[0](Object.assign(new Error('device removed'), { code: 'DEVICE_FAILED' }));
    expect(portErrors.length).toBe(1);
    expect(portErrors[0]).toBeInstanceOf(AudioPortError);
    expect(portErrors[0].code).toBe('device-failed');

    await handle.stop();
    await handle.stop();
    expect(stops.length).toBe(1);
  });

  it('适配器：decibri 错误映射为 typed AudioPortError（busy/not-found/failed）', async () => {
    const mod = await import('../../src/ec20/audioBridge.js');
    const map = (mod as Record<string, unknown>).mapDecibriError as ((err: unknown) => unknown) | undefined;
    expect(typeof map).toBe('function');

    const table: Array<{ err: Error & { code: string }; code: string }> = [
      { err: Object.assign(new Error('no such device'), { code: 'SPEAKER_NOT_FOUND' }), code: 'device-not-found' },
      { err: Object.assign(new Error('Device busy (exclusive mode)'), { code: 'STREAM_OPEN_FAILED' }), code: 'device-busy' },
      { err: Object.assign(new Error('stream died'), { code: 'DEVICE_FAILED' }), code: 'device-failed' },
    ];
    for (const row of table) {
      const mapped = map!(row.err);
      expect(mapped).toBeInstanceOf(AudioPortError);
      expect((mapped as AudioPortError).code).toBe(row.code);
    }
  });
});

describe('AudioBridge：P1-2 输出流控（有界异步队列）', () => {
  it('采集回调只入队不等待设备：首帧经 writeAsync 入队（不是同步写）', async () => {
    const port = portWithDevices();
    port.blockOutputWrites = true;
    const { bridge } = makeBridge(port);
    await bridge.start();

    port.emitInput(null, toBytes(ramp(320, 1)));
    // 回调返回时设备写入仍挂起：音频路径没有被同步写顶住
    expect(port.asyncWriteCount).toBe(1);
    expect(port.outputWrites.length).toBe(1);
    port.releaseBlockedOutputWrites();
    await flushMicrotasks();
    await bridge.stop();
  });

  it('输出队列满 → 丢帧计数 + onOverflow(kind=output)，输入被暂停', async () => {
    const port = portWithDevices();
    port.blockOutputWrites = true;
    const overflow: Array<[number, string]> = [];
    const { bridge } = makeBridge(port, new FakeStereoFrameSink(), {
      maxOutputQueueFrames: 4,
      onOverflow: (n, kind) => overflow.push([n, kind]),
    });
    await bridge.start();
    for (let i = 0; i < 10; i++) port.emitInput(null, toBytes(ramp(320, i * 320)));

    expect(bridge.stats.outputDroppedFrames).toBe(5);
    expect(overflow.reduce((sum, [n]) => sum + n, 0)).toBe(5);
    expect(overflow.length).toBeGreaterThan(0);
    expect(overflow.every(([, kind]) => kind === 'output')).toBe(true);
    // 队列高水位触发输入暂停（背压）
    expect(port.inputPauseLog).toEqual(['default']);
    expect(bridge.stats.inputPauses).toBe(1);

    port.releaseBlockedOutputWrites();
    await flushMicrotasks();
    // 排空后恢复输入采集
    expect(port.inputResumeLog).toEqual(['default']);
    await bridge.stop();
  });

  it('stats 暴露硬件 overrun/underrun 计数（收尾时采样，停流后仍可读）', async () => {
    const port = portWithDevices();
    port.setInputOverrun(EC20_MIC_ID, 2);
    port.setOutputUnderrun(null, 3);
    const { bridge } = makeBridge(port);
    await bridge.start();
    await bridge.stop();
    expect(bridge.stats.inputOverruns).toBe(2);
    expect(bridge.stats.outputUnderruns).toBe(3);
  });

  it('失败收尾不等待挂死的输出写入（不阻塞、不悬挂）', async () => {
    const port = portWithDevices();
    port.blockOutputWrites = true;
    const errors: AudioBridgeError[] = [];
    const { bridge } = makeBridge(port, new FakeStereoFrameSink(), { onError: (e) => errors.push(e) });
    await bridge.start();
    port.emitInput(null, toBytes(ramp(320, 1)));
    port.emitInput(EC20_MIC_ID, toBytes(ramp(320, 1001)));
    port.emitInputError(null, new Error('mic lost'));

    const timedOut = new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 250));
    const settled = await Promise.race([bridge.stop().then(() => false), timedOut]);
    expect(settled).toBe(false);
    expect(errors.length).toBe(1);
    expect(bridge.failed).toBe(true);
    port.releaseBlockedOutputWrites();
  });
});

describe('AudioBridge：P1-3 端点角色唯一性', () => {
  it('localMic 与 remoteMic 指向同一端点 → typed error，且不开任何流', async () => {
    const port = portWithDevices();
    // 系统默认输入恰好就是 EC20 的麦克风 → 本地麦与远端麦同一设备（回环）
    const { bridge } = makeBridge(port, new FakeStereoFrameSink(), {
      remoteMic: { kind: 'guid', guid: HOST_MIC_GUID },
    });
    await expect(bridge.start()).rejects.toMatchObject({ code: 'endpoint-duplicate-role' });
    expect(port.starts).toEqual([]);
    expect(bridge.state).toBe('failed');
    expect(bridge.running).toBe(false);
  });

  it('localSpeaker 与 remoteSpeaker 指向同一端点 → typed error，且不开任何流', async () => {
    const port = portWithDevices();
    const { bridge } = makeBridge(port, new FakeStereoFrameSink(), {
      remoteSpeaker: { kind: 'guid', guid: HOST_SPK_GUID },
    });
    await expect(bridge.start()).rejects.toMatchObject({ code: 'endpoint-duplicate-role' });
    expect(port.starts).toEqual([]);
    expect(bridge.state).toBe('failed');
    expect(bridge.running).toBe(false);
  });

  it('四路各不同时不误报（正常启动）', async () => {
    const port = portWithDevices();
    const { bridge } = makeBridge(port);
    await bridge.start();
    expect(bridge.state).toBe('running');
    await bridge.stop();
  });
});

describe('AudioBridge：P2-8 显式 reset 语义', () => {
  it('stop 后未 reset 不能再次 start；reset 后可重新启动', async () => {
    const port = portWithDevices();
    const { bridge } = makeBridge(port);
    await bridge.start();
    await bridge.stop();
    await expect(bridge.start()).rejects.toMatchObject({ code: 'already-started' });

    await bridge.reset();
    expect(bridge.state).toBe('idle');
    await bridge.start();
    expect(bridge.state).toBe('running');
    expect(port.starts.length).toBe(8);
    await bridge.stop();
  });

  it('failed 后 reset 可重来（重新打开四路）', async () => {
    const port = portWithDevices();
    port.failOnStart = () => new AudioPortError('device-failed', 'boom');
    const { bridge } = makeBridge(port);
    await expect(bridge.start()).rejects.toMatchObject({ code: 'start-failed' });

    port.failOnStart = null;
    await bridge.reset();
    await bridge.start();
    expect(bridge.state).toBe('running');
    await bridge.stop();
  });

  it('running 中 reset → invalid-state，不改变运行状态', async () => {
    const port = portWithDevices();
    const { bridge } = makeBridge(port);
    await bridge.start();
    await expect(bridge.reset()).rejects.toMatchObject({ code: 'invalid-state' });
    expect(bridge.state).toBe('running');
    await bridge.stop();
  });

  it('reset 清空会话统计（显式语义，不跨会话累积）', async () => {
    const port = portWithDevices();
    const sink = new BlockingFrameSink();
    const { bridge } = makeBridge(port, sink, { maxPendingFrames: 1 });
    await bridge.start();
    port.emitInput(null, toBytes(ramp(960, 1)));
    port.emitInput(EC20_MIC_ID, toBytes(ramp(960, 1001)));
    expect(bridge.stats.droppedFrames).toBe(2);
    sink.releaseAll();
    await bridge.stop();

    await bridge.reset();
    expect(bridge.stats).toMatchObject({
      droppedFrames: 0,
      outputDroppedFrames: 0,
      leftFrames: 0,
      rightFrames: 0,
      inputPauses: 0,
      inputOverruns: 0,
      outputUnderruns: 0,
    });
  });
});

describe('AudioBridge：P2-9 录音汇归属', () => {
  it('stop 关闭录音汇一次；空闲 stop 传 removeIfEmpty=true（不产空 WAV）', async () => {
    const port = portWithDevices();
    const sink = new FakeStereoFrameSink();
    const { bridge } = makeBridge(port, sink);
    await bridge.start();
    await bridge.stop();
    await bridge.stop();
    expect(sink.flushCount).toBe(1);
    expect(sink.closeCount).toBe(1);
    expect(sink.closeOptions[0]).toEqual({ removeIfEmpty: true });
  });

  it('有采集数据时 removeIfEmpty=false（保留录音文件）', async () => {
    const port = portWithDevices();
    const sink = new FakeStereoFrameSink();
    const { bridge } = makeBridge(port, sink);
    await bridge.start();
    port.emitInput(null, toBytes(ramp(100, 1)));
    await bridge.stop();
    expect(sink.closeOptions[0]).toEqual({ removeIfEmpty: false });
  });
});