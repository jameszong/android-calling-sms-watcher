/**
 * 通话录音编排层单测：**零设备、零网络**（采集/adb/fs/DB/ASR 全注入）。
 *
 * 重点守的门禁线（都来自 docs/通话录音实测记录-2026-09-11.md 的教训）：
 *  - 未 finalized 的记录绝不暴露可播路径；
 *  - 产物为空/不可解析必须显式 failed + truncated，不得假装成功；
 *  - 封存档必须留下 raw/master 双份 sha256 与 captured_sec；
 *  - 多设备各自一路，互不串号；
 *  - 话单没对上时宁可留空，绝不猜 call_id。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  CALL_STATE,
  CallAudioService,
  isPlayable,
  parseCallStateMax,
  parseDurationToSec,
  planTransitions,
  rawLoss,
  type CallAudioDbPort,
  type CallAudioDeps,
  type CallAudioEvent,
  type Transition,
} from '../src/callAudio/callAudioService.js';
import { encodeWav, parseWav } from '../src/callAudio/wavUtil.js';
import type { CallState } from '../src/callAudio/callAudioService.js';
import type { CaptureSession } from '../src/callAudio/scrcpyRunner.js';
import type { CallAudioSettings, CallRecordingRow } from '../src/db/types.js';
import crypto from 'node:crypto';

/** scrcpy 产物的样子：48kHz 立体声 PCM16 */
function deviceWav(seconds: number): Buffer {
  const n = Math.round(seconds * 48000);
  const s = new Int16Array(n * 2);
  for (let i = 0; i < n; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * 300 * i) / 48000) * 5000);
    s[i * 2] = v;
    s[i * 2 + 1] = v;
  }
  return encodeWav(s, 48000, 2);
}

/* ============================ 纯函数 ============================ */

describe('parseCallStateMax', () => {
  it.each([
    ['单行 IDLE', 'mCallState=0', 0],
    ['单行 RINGING', '  mCallState=1 ', 1],
    ['单行 OFFHOOK', 'mCallState=2', 2],
    ['双卡取最大值', 'mCallState=0\nmCallState=2', 2],
    ['空格写法', 'mCallState 1', 1],
    ['带订阅后缀', 'mCallState=2 {subId=2}', 2],
    ['无相关行', 'mSrvState=3\nsomething', -1],
    ['空输入', '', -1],
    ['null', null, -1],
    ['越界值忽略', 'mCallState=9', -1],
    ['多行混合取最大', 'mCallState=1\nmCallState=0\nmCallState=2', 2],
  ])('%s → %s', (_n, dump, want) => {
    expect(parseCallStateMax(dump as string | null)).toBe(want as CallState);
  });
});

describe('planTransitions 状态机决策', () => {
  const base = { enabled: true, hasActive: false, preArmed: false };
  /**
   * 表式用例必须显式标注：否则 `0/1/2/-1` 会被推断成 `number`，
   * 而 planTransitions 要的是 `CallState = 0|1|2|-1`（测试里也不得用 as any 糊）。
   */
  const cases: Array<[string, CallState, CallState, typeof base, Transition['kind']]> = [
    ['功能关闭一切不动', 0, 2, { ...base, enabled: false }, 'noop'],
    ['空闲→响铃 预启动', 0, 1, base, 'arm'],
    ['空闲→接通 直接起录', 0, 2, base, 'arm'],
    ['响铃→接通 预启动转正', 1, 2, { ...base, hasActive: true, preArmed: true }, 'promote'],
    ['接通→空闲 封存', 2, 0, { ...base, hasActive: true }, 'finalize'],
    ['响铃→空闲 也要封存', 1, 0, { ...base, hasActive: true }, 'finalize'],
    ['响铃中又来电 标记多方', 2, 1, { ...base, hasActive: true }, 'multiCall'],
    ['同态不动作', 2, 2, { ...base, hasActive: true }, 'noop'],
    ['解析失败(-1)不动作', 0, -1, base, 'noop'],
    ['空闲且无活动 无需封存', 1, 0, base, 'noop'],
  ];
  it.each(cases)('%s → %s', (_n, prev, next, opts, kind) => {
    expect(planTransitions(prev, next, opts).kind).toBe(kind);
  });
  it('关闭开关时任何跃迁都是 noop', () => {
    expect(planTransitions(0, 2, { enabled: false, hasActive: false, preArmed: false }).kind).toBe('noop');
  });
  it('arm 的 reason 区分来电预启动与去电直启', () => {
    expect(planTransitions(0, 1, { enabled: true, hasActive: false, preArmed: false }).reason).toBe('ringing');
    expect(planTransitions(0, 2, { enabled: true, hasActive: false, preArmed: false }).reason).toBe('offhook');
  });
});

describe('parseDurationToSec', () => {
  it.each([
    ['151', 151],
    ['2:31', 151],
    ['0:02:31', 151],
    ['0:00', 0],
    ['', null],
    ['abc', null],
    [null, null],
    [undefined, null],
    [' 42 ', 42],
  ])('%j → %j', (input, want) => {
    expect(parseDurationToSec(input as string | null)).toBe(want);
  });
});

describe('rawLoss 缺尾判定', () => {
  it('完整文件无缺尾', () => {
    expect(rawLoss(deviceWav(2))).toEqual({ lostSec: 0, truncated: false });
  });
  it('被截断的文件报缺尾', () => {
    const full = deviceWav(2);
    expect(rawLoss(full.subarray(0, full.length - 4000)).truncated).toBe(true);
  });
  it('非 WAV 字节流按 truncated 处理（不得当成功）', () => {
    expect(rawLoss(Buffer.from('not a wav at all')).truncated).toBe(true);
  });
});

describe('isPlayable', () => {
  it.each([
    ['finalized 且待确认', { status: 'finalized', keep_decision: null, master_path: 'm' }, true],
    ['ready 且已保存', { status: 'ready', keep_decision: 1, master_path: 'm' }, true],
    ['capturing 不可播', { status: 'capturing', keep_decision: null, master_path: 'm' }, false],
    ['aborted 不可播', { status: 'aborted', keep_decision: null, master_path: 'm' }, false],
    ['已丢弃不可播', { status: 'finalized', keep_decision: 0, master_path: 'm' }, false],
    ['没有主档路径不可播', { status: 'finalized', keep_decision: 1, master_path: null }, false],
  ])('%s → %s', (_n, row, want) => {
    expect(isPlayable(row as never)).toBe(want);
  });
});

/* ============================ 集成（假依赖） ============================ */

interface Options {
  raw?: Buffer | 'missing';
  conflictSuspect?: boolean;
  abortRows?: Array<{ id: number; raw_path: string | null; device_serial: string; call_start_ms: number }>;
  callId?: number | null;
  settings?: Partial<CallAudioSettings>;
}

type SettingsLike = Partial<CallAudioSettings>;

function makeFake(opts: Options = {}) {
  const files = new Map<string, Buffer>();
  const rows = new Map<number, CallRecordingRow>();
  const inserted: unknown[] = [];
  const patches: Array<{ id: number; patch: Record<string, unknown> }> = [];
  const events: CallAudioEvent[] = [];
  const timers: Array<{ ms: number; run: () => void }> = [];
  const enqueued: number[] = [];
  const sessions: CaptureSession[] = [];
  let nextId = 100;

  const raw = opts.raw ?? deviceWav(6);
  const db: CallAudioDbPort = {
    insertCapturing: (input) => {
      const id = nextId++;
      rows.set(id, {
        id,
        device_serial: input.device_serial,
        call_start_ms: input.call_start_ms,
        status: 'capturing',
        keep_decision: null,
        master_path: null,
        raw_path: input.raw_path ?? null,
        number: input.number ?? null,
        direction: input.direction ?? null,
        call_id: null,
        asr_attempts: 0,
      } as unknown as CallRecordingRow);
      inserted.push(input);
      return id;
    },
    finalizeRecording: (id, patch) => {
      patches.push({ id, patch });
      const cur = rows.get(id);
      if (cur) rows.set(id, { ...cur, ...patch } as CallRecordingRow);
    },
    getCallRecording: (id) => rows.get(id) ?? null,
    markAbortedOnBoot: () => ({ markedAborted: (opts.abortRows ?? []).length, ids: (opts.abortRows ?? []).map((r) => r.id) }),
    listAbortedForRepair: () => opts.abortRows ?? [],
    findCallIdNear: () => opts.callId ?? null,
    purgeExpiredRaw: () => ({ deletedFiles: 2, freedBytes: 123 }),
  };

  const deps: CallAudioDeps = {
    loadSettings: () => ({
      enabled: true,
      source: 'voice-call',
      dir: 'D:/录音',
      rawKeepDays: 7,
      asrEnabled: true,
      asrConsentAt: '2026-09-11',
      asrApiKey: 'sk-x',
      ...(opts.settings ?? {}),
    } as SettingsLike),
    readCallState: async () => -1,
    deviceInfo: (serial) => ({ name: serial === 'A' ? '手机A' : '手机B', ownNumber: '13800000000', simSlot: 0 }),
    resolveExe: () => ({ exe: 'D:/scrcpy/scrcpy.exe', source: 'repo', tried: ['D:/scrcpy/scrcpy.exe'] }),
    startCapture: async (input) => {
      const s: CaptureSession = {
        serial: input.serial,
        scid: 'abcd1234',
        pid: 4242,
        outPath: input.outPath,
        source: input.source,
        startedAt: 1000,
        conflictSuspect: !!opts.conflictSuspect,
        foreignDeviceServers: [],
        foreignDevicePids: [],
        deviceScid: 'abcd1234',
        devicePids: [911],
        externalPcPids: [],
      };
      sessions.push(s);
      if (raw !== 'missing') files.set(input.outPath, raw);
      return s;
    },
    stopCapture: async () => ({ graceful: true, killedDevicePids: [911], untouchedDevicePids: [] }),
    fs: {
      readFile: (p) => {
        const b = files.get(p);
        if (!b) throw new Error(`ENOENT ${p}`);
        return b;
      },
      writeFile: (p, b) => void files.set(p, b),
      exists: (p) => files.has(p),
      size: (p) => files.get(p)?.length ?? 0,
      rm: (p) => void files.delete(p),
      mkdir: () => undefined,
    },
    sha256: (b) => crypto.createHash('sha256').update(b).digest('hex'),
    db,
    asr: {
      enqueue: (id) => void enqueued.push(id),
      enqueueNow: (id) => void enqueued.push(id),
      start: () => ({ requeued: 1 }),
      stop: () => undefined,
      processingId: null,
    },
    now: () => 1_700_000_000_000,
    setTimer: (ms, run) => {
      timers.push({ ms, run });
      return () => undefined;
    },
    log: () => undefined,
    emit: (ev) => events.push(ev),
    pollMs: 500,
  };
  return { deps, files, rows, inserted, patches, events, timers, enqueued, sessions, db };
}

describe('CallAudioService 来电全流程', () => {
  let f: ReturnType<typeof makeFake>;
  let svc: CallAudioService;

  beforeEach(async () => {
    f = makeFake();
    svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.RINGING);
  });

  it('响铃即预启动并落一行 capturing', () => {
    expect(f.sessions).toHaveLength(1);
    expect(f.inserted).toHaveLength(1);
    const ev = f.events.find((e) => e.type === 'capturing');
    expect(ev).toBeTruthy();
    expect(svc.getState().active).toHaveLength(1);
  });

  it('接通→挂断：修头、出主档、双 sha256、入 ASR 队列', async () => {
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const last = f.patches.at(-1)!;
    expect(last.patch.status).toBe('finalized');
    expect(typeof last.patch.raw_sha256).toBe('string');
    expect(String(last.patch.raw_sha256).length).toBe(64);
    expect(last.patch.master_sha256).toBeTruthy();
    expect(last.patch.captured_sec).toBeCloseTo(6, 0);
    expect(last.patch.sample_rate).toBe(16000);
    expect(last.patch.channels).toBe(1);
    expect(last.patch.truncated).toBeFalsy();
    expect(last.patch.asr_status).toBe('queued');
    expect(f.enqueued.length).toBe(1);
    expect(f.events.some((e) => e.type === 'finalized')).toBe(true);
  });

  it('封存后活动表清空，重复 IDLE 不再产生第二条', async () => {
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    expect(svc.getState().active).toHaveLength(0);
    const before = f.patches.length;
    await svc.onCallState('A', CALL_STATE.IDLE);
    expect(f.patches.length).toBe(before);
  });

  it('临时文件被清掉，raw 与 master 都在', async () => {
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const paths = [...f.files.keys()];
    expect(paths.some((p) => p.endsWith('.capturing.wav'))).toBe(false);
    expect(paths.filter((p) => p.endsWith('.wav')).length).toBeGreaterThanOrEqual(2);
    // 主档必须长度自洽（头声明 == 可用字节），否则播放器会静默失败
    const master = [...f.files.entries()].find(([p]) => p.endsWith('.wav') && !p.includes('.raw.'))?.[1];
    const info = parseWav(master!);
    expect(info.dataDeclared).toBe(info.dataUsable);
  });

  it('录制中的记录不给可播路径，封存后才给', async () => {
    const id = f.sessions.length ? Number((f.events.find((e) => e.type === 'capturing') as { id: number }).id) : 0;
    expect(svc.playablePath(id)).toBeNull();
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    expect(typeof svc.playablePath(id)).toBe('string');
  });

  it('外部 scrcpy 存在时记 conflictSuspect（非阻断）', async () => {
    const g = makeFake({ conflictSuspect: true });
    const s2 = new CallAudioService(g.deps);
    await s2.boot();
    s2.trackDevice('A');
    await s2.onCallState('A', CALL_STATE.OFFHOOK);
    expect(g.patches[0].patch.integrity).toMatchObject({ conflictSuspect: true });
    expect(g.sessions).toHaveLength(1); // 没被阻断
    await s2.onCallState('A', CALL_STATE.IDLE);
    expect(g.patches.at(-1)!.patch.integrity).toMatchObject({ conflictSuspect: true });
  });

  it('第二路来电：标记 multiCall 且不开第二个采集进程', async () => {
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.RINGING);
    expect(f.sessions).toHaveLength(1);
    const p = f.patches.find((x) => x.patch.integrity && (x.patch.integrity as { multiCall?: boolean }).multiCall);
    expect(p).toBeTruthy();
    expect(p!.patch.truncated).toBe(true);
  });
});

describe('CallAudioService 失败路径', () => {
  it('产物为空 → failed + truncated，不写主档、不入 ASR 队列', async () => {
    const f = makeFake({ raw: 'missing' });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const last = f.patches.at(-1)!;
    expect(last.patch.status).toBe('failed');
    expect(last.patch.truncated).toBe(true);
    expect(f.enqueued).toHaveLength(0);
    expect([...f.files.values()].some((b) => b.length > 1000 && parseWavSafe(b))).toBe(false);
    expect(f.events.some((e) => e.type === 'capture-failed')).toBe(true);
  });

  it('起录抛错（scrcpy 起不来）→ 该行标 failed 并发事件', async () => {
    const f = makeFake();
    f.deps.startCapture = async () => {
      throw new Error('adb 断开');
    };
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    const last = f.patches.at(-1)!;
    expect(last.patch.status).toBe('failed');
    expect(String((last.patch.integrity as { error?: string }).error)).toContain('adb 断开');
    expect(svc.getState().active).toHaveLength(0);
  });

  it('找不到 scrcpy 时是 unavailable 状态而非崩溃', async () => {
    const f = makeFake();
    f.deps.resolveExe = () => ({ exe: null, source: 'none', tried: ['a', 'b'] });
    const svc = new CallAudioService(f.deps);
    const res = await svc.boot();
    expect(res.unavailable).toContain('未找到 scrcpy');
    svc.trackDevice('A');
    await expect(svc.onCallState('A', CALL_STATE.OFFHOOK)).resolves.toBeUndefined();
    expect(svc.getState().active).toHaveLength(0);
  });

  it('关闭开关时任何通话都不起录', async () => {
    const f = makeFake({ settings: { enabled: false } });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.boot();
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    expect(f.sessions).toHaveLength(0);
    expect(f.inserted).toHaveLength(0);
  });

  it('门禁未过时封存记录标 skipped（不静默转写）', async () => {
    const f = makeFake({ settings: { asrEnabled: false } });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    expect(f.patches.at(-1)!.patch.asr_status).toBe('skipped');
  });
});

describe('CallAudioService 多设备隔离', () => {
  it('两台手机各自一路，互不封对方的录音', async () => {
    const f = makeFake();
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    svc.trackDevice('B');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('B', CALL_STATE.OFFHOOK);
    expect(svc.getState().active).toHaveLength(2);
    expect(f.sessions.map((s) => s.serial)).toEqual(['A', 'B']);
    await svc.onCallState('A', CALL_STATE.IDLE);
    expect(svc.getState().active.map((a) => a.serial)).toEqual(['B']);
    const done = f.patches.filter((p) => p.patch.status === 'finalized');
    expect(done).toHaveLength(1);
    const idA = Number((f.events.find((e) => e.type === 'capturing') as { id: number }).id);
    expect(f.rows.get(idA)!.device_serial).toBe('A');
  });

  it('设备断开时把它的在录封存，不影响另一台', async () => {
    const f = makeFake();
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    svc.trackDevice('B');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('B', CALL_STATE.OFFHOOK);
    await svc.untrackDevice('A');
    expect(svc.getState().active.map((a) => a.serial)).toEqual(['B']);
    expect(f.patches.some((p) => p.patch.status === 'finalized')).toBe(true);
  });
});

describe('CallAudioService 启动恢复与清理', () => {
  it('boot 把遗留 aborted 行修头升级为可播', async () => {
    const rawPath = 'D:/录音/手机A/2026-09-11/101010_13900000000_out.raw.wav';
    const f = makeFake({ abortRows: [{ id: 55, raw_path: rawPath, device_serial: 'A', call_start_ms: 1 }], raw: 'missing' });
    f.files.set(rawPath, deviceWav(4));
    const svc = new CallAudioService(f.deps);
    const res = await svc.boot();
    expect(res.repairedOnBoot).toBe(1);
    const p = f.patches.find((x) => x.id === 55)!;
    expect(p.patch.status).toBe('finalized');
    expect(p.patch.integrity).toMatchObject({ repaired: true });
    expect(p.patch.master_sha256).toBeTruthy();
    expect(f.enqueued).toContain(55);
    expect(res.purgedRawFiles).toBe(2);
    expect(res.requeuedAsr).toBe(1);
  });

  it('遗留行文件也不在了 → 不假装修复', async () => {
    const f = makeFake({ abortRows: [{ id: 56, raw_path: 'D:/没了.wav', device_serial: 'A', call_start_ms: 1 }], raw: 'missing' });
    const svc = new CallAudioService(f.deps);
    const res = await svc.boot();
    expect(res.repairedOnBoot).toBe(0);
    expect(f.patches.find((x) => x.id === 56)).toBeUndefined();
  });

  it('boot 幂等：并发调用不会重复恢复', async () => {
    const f = makeFake();
    const svc = new CallAudioService(f.deps);
    const [a, b] = await Promise.all([svc.boot(), svc.boot()]);
    expect(a.requeuedAsr + b.requeuedAsr).toBeLessThanOrEqual(1);
  });

  it('shutdown 前把在录全部封存，不留未 finalize 的文件', async () => {
    const f = makeFake();
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.shutdown();
    expect(f.patches.some((p) => p.patch.status === 'finalized')).toBe(true);
    expect(svc.getState().active).toHaveLength(0);
  });
});

describe('CallAudioService 话单关联', () => {
  it('找到话单才回填，关联时带上主档路径', async () => {
    const f = makeFake({ callId: 777 });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const id = Number((f.events.find((e) => e.type === 'finalized') as { id: number }).id);
    const ok = await svc.linkCall(id, { serial: 'A', number: '02112368', timeLike: '2026/9/11 10:00:00', duration: '0:38' });
    expect(ok).toBe(true);
    const p = f.patches.filter((x) => x.id === id).at(-1)!;
    expect(p.patch.call_id).toBe(777);
    expect(p.patch.bill_duration_sec).toBe(38);
    expect(p.patch.master_path).toBeTruthy(); // 供回填 calls.recording_file
  });

  it('话单还没落库时返回 false 且不写 call_id（绝不猜）', async () => {
    const f = makeFake({ callId: null });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const id = Number((f.events.find((e) => e.type === 'finalized') as { id: number }).id);
    f.patches.length = 0;
    const ok = await svc.linkCall(id, { serial: 'A', number: '02112368' });
    expect(ok).toBe(false);
    expect(f.patches).toHaveLength(0);
  });

  it('已关联过的记录不重复关联', async () => {
    const f = makeFake({ callId: 888 });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const id = Number((f.events.find((e) => e.type === 'finalized') as { id: number }).id);
    await svc.linkCall(id, { serial: 'A', number: '1' });
    const n = f.patches.length;
    expect(await svc.linkCall(id, { serial: 'A', number: '1' })).toBe(true);
    expect(f.patches.length).toBe(n);
  });
});

function parseWavSafe(b: Buffer): boolean {
  try {
    return parseWav(b).dataUsable > 0;
  } catch {
    return false;
  }
}
