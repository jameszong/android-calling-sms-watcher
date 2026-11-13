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
import { pickNearestCall, parseCallTimeToMs } from '../src/db/callRecordingService.js';
import { parseCallCounts, isMultiCall } from '../src/callAudio/callAudioService';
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
// S23：伴生件命名断言与实现同口径（micPathOf 单一出处，不在测试里另抄 `_我方MIC.wav` 字面量）
import { micPathOf } from '../src/callAudio/paths.js';
import { autoAsrDecision } from '../src/callAudio/callAudioService.js';
import type { CallState } from '../src/callAudio/callAudioService.js';
import type { CaptureSession } from '../src/callAudio/scrcpyRunner.js';
import type { DeviceRecordingProfile } from '../src/callAudio/deviceProfile.js';
import type { CallAudioSettings, CallRecordingRow } from '../src/db/types.js';
// L-A 直采闸：能力快照假件**用真 decide 纯函数造**（不手抄 DeviceCapabilities 形状，防漂移；
// 判定语义本身另有 test/deviceCompat.test.ts 表驱动钉）
import { decideDeviceCapabilities, type DeviceCapabilities } from '../src/deviceCompat';
import crypto from 'node:crypto';
import path from 'node:path';

/**
 * 48k 立体声、两声道为两个不同音高的“说话人”（复刻真机 HAL 的实测形态：
 * L=120Hz 男声=我方、R=240Hz 女声=对端 IVR）。
 */
function deviceWavSeparable(seconds: number): Buffer {
  const n = Math.round(seconds * 48000);
  const s = new Int16Array(n * 2);
  for (let i = 0; i < n; i++) {
    const mod = 0.75 + 0.25 * Math.sin((2 * Math.PI * i) / 48000 / 6);
    s[i * 2] = Math.round(Math.sin((2 * Math.PI * 120 * i) / 48000) * 5200 * mod);
    s[i * 2 + 1] = Math.round(Math.sin((2 * Math.PI * 240 * i) / 48000) * 8600 * mod);
  }
  return encodeWav(s, 48000, 2);
}

/**
 * 48k 立体声、两声道同源，但内容里先后出现了两个不同基频的人
 * ⇒ 口径仍是“仅对端通路”，但串音实测会报第二人（决策 C 的双字段场景）。
 */
function deviceWavDuplicatedTwoSpeakers(): Buffer {
  const rate = 48000;
  const segs = [240, 120, 240, 120];
  const n = 3 * segs.length * rate;
  const s = new Int16Array(n * 2);
  for (let i = 0; i < n; i++) {
    const hz = segs[Math.min(segs.length - 1, Math.floor(i / rate / 3))];
    const mod = 0.75 + 0.25 * Math.sin((2 * Math.PI * i) / (rate * 0.08));
    const v = Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 6000 * mod);
    s[i * 2] = v;
    s[i * 2 + 1] = v;
  }
  return encodeWav(s, rate, 2);
}

/** scrcpy 产物的默认样子：48kHz 立体声、单一音高且两声道完全相同 */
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
  /** 注入的话单候选集：让服务层测试走真实的 pickNearestCall 时间窗口匹配 */
  calls?: Array<{ id: number; time: string; number: string; duration: string | null; direction: string | null; android_id?: string; device_id?: string }>;
  /**
   * ⑩-0A：模拟 KV 里的每设备显式键（serial → true/false；null 或未列 = 无键，回落旧全局键）。
   * 走 deps.readDeviceEnabledOverride 端口，与生产 bootstrap 同一形状。
   */
  deviceEnabled?: Record<string, boolean | null>;
  /**
   * P1 设备自适应：模拟每设备录音档案（serial → 档案；未列/null = 未校准 ⇒ 全局兜底）。
   * 走 deps.readDeviceProfileOverride 端口，与生产 bootstrap 同一形状（边界解析归接线层，服务零 DB）。
   */
  deviceProfile?: Record<string, DeviceRecordingProfile | null>;
  /**
   * L-A（老机型兼容）：直采能力端口。未提供 ⇒ deps.deviceCapabilities 缺席
   *（闸全旁路，既有 85K 用例逐字节不变）；提供 ⇒ 走真实闸判定。
   */
  deviceCapabilities?: (serial: string) => Promise<import('../src/deviceCompat').DeviceCapabilities | null>;
}

type SettingsLike = Partial<CallAudioSettings>;

function makeFake(opts: Options = {}) {
  const files = new Map<string, Buffer>();
  const rows = new Map<number, CallRecordingRow>();
  /** 会话日志假 fd 表（任务 I：open/write/close 三件套；用来钉 fd 不泄漏） */
  const fds = new Map<number, string>();
  let nextFd = 0;
  const inserted: unknown[] = [];
  const patches: Array<{ id: number; patch: Record<string, unknown> }> = [];
  const events: CallAudioEvent[] = [];
  /** cancelled 由取消回调置位：⑩-0A 用它钉「全关停轮询 / 任一开恢复」 */
  const timers: Array<{ ms: number; run: () => void; cancelled: boolean }> = [];
  const enqueued: number[] = [];
  const sessions: CaptureSession[] = [];
  // 双路改造后每通会有两路：主路（对方）与 mic 路（我方）。
  // 既有断言全部指主路，mic 路单独记账，避免把语义改动和回归混在一起。
  const micSessions: CaptureSession[] = [];
  /** 假时钟当前值；测试用 advanceClock() 模拟通话经过的墙钟时间 */
  let clockMs = 1_700_000_000_000;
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
    // 复刻生产 findCallIdNear 的三分支顺序与统一门禁（评审 P1-2）。
    // 此前只调 pickNearestCall，绕开了生产中几乎总会命中的 android_id / number+time 快路径，
    // 于是"行错位"的回归测试在当前生产代码上是假绿灯。
    findCallIdNear: opts.calls
      ? (a) => {
          // 与生产同源：不再在命子里复刻 android_id / number+time 短路（那套 fail-open
          // 开窗正是真机行错位的成因），统一交给真实的纯函数 pickNearestCall 做单一决策。
          if (!a.device_id) return null;
          const cs = (opts.calls ?? []) as Array<Record<string, unknown>>;
          return (
            pickNearestCall(cs as never, {
              callStartMs: Number(a.call_start_ms),
              toleranceMs: a.tolerance_ms,
              number: a.number ?? null,
              direction: a.direction ?? null,
              excludeCallIds: a.exclude_call_ids ?? [],
            })?.id ?? null
          );
        }
      : () => opts.callId ?? null,
    linkedCallIds: (exceptRowId) =>
      [...rows.values()].filter((r) => r.call_id && r.id !== exceptRowId).map((r) => Number(r.call_id)),
    getCallSnapshot: (callId) => {
      const c = (opts.calls ?? []).find((k) => k.id === callId);
      return c
        ? { id: c.id, time: c.time, number: c.number, duration: c.duration, direction: c.direction, recording_file: null }
        : { id: callId, time: null, number: opts.callId === callId ? '02112368' : null, duration: opts.callId === callId ? '38' : null, direction: null, recording_file: null };
    },
    listUnlinkedForDevice: (serial, limit = 5) =>
      [...rows.values()]
        .filter((r) => r.device_serial === serial && !r.call_id && (r.status === 'finalized' || r.status === 'ready'))
        .sort((a, b) => Number(b.call_start_ms) - Number(a.call_start_ms))
        .slice(0, limit)
        .map((r) => ({
          id: r.id,
          call_start_ms: Number(r.call_start_ms),
          direction: r.direction ?? null,
          number: r.number ?? null,
          master_path: r.master_path ?? null,
          raw_path: r.raw_path ?? null,
        })),
    clearCallLink: (id) => {
      const r = rows.get(id);
      if (!r) return false;
      r.call_id = null;
      r.android_call_id = null;
      r.bill_duration_sec = null;
      return true;
    },
    patchRecordingNumber: (id, number) => {
      const r = rows.get(id);
      if (!r) return false;
      r.number = number;
      return true;
    },
    renameRecording: (id, paths, integrity) => {
      const cur = rows.get(id);
      if (!cur) return;
      const prev = typeof cur.integrity_json === 'string'
        ? JSON.parse(cur.integrity_json || '{}') as Record<string, unknown>
        : (cur.integrity_json ?? {}) as unknown as Record<string, unknown>;
      rows.set(id, {
        ...cur,
        master_path: paths.master_path,
        raw_path: paths.raw_path ?? cur.raw_path,
        integrity_json: { ...prev, ...integrity } as unknown as CallRecordingRow['integrity_json'],
      } as CallRecordingRow);
    },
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
      // D-ASR 二选一契约：asrApiKey 是 **MiMo** 那把——harness 必须同时声明供应商，
      // 否则默认 doubao + 只有 mimo key ⇒ 门禁按新契约拒放行（这正是二选一的语义）。
      asrProvider: 'mimo',
      asrApiKey: 'sk-x',
      ...(opts.settings ?? {}),
    } as SettingsLike),
    readCallState: async () => -1,
    // ⑩-0A：每设备显式键端口（未列的 serial = 无键 → null → 回落旧全局键）
    readDeviceEnabledOverride: (serial) => opts.deviceEnabled?.[serial] ?? null,
    // P1 设备自适应：每设备档案端口（未列/null = 未校准 → 回落全局配置；与生产 bootstrap 同形态）
    readDeviceProfileOverride: (serial) => opts.deviceProfile?.[serial] ?? null,
    deviceInfo: (serial) => ({ name: serial === 'A' ? '手机A' : '手机B', ownNumber: '13800000000', simSlot: 0 }),
    resolveExe: () => ({ exe: 'D:/scrcpy/scrcpy.exe', source: 'repo', tried: ['D:/scrcpy/scrcpy.exe'] }),
    startCapture: async (input) => {
      const s: CaptureSession = {
        serial: input.serial,
        scid: 'abcd1234',
        pid: 4242,
        outPath: input.outPath,
        source: input.source,
        kind: 'capture',
        startedAt: 1000,
        conflictSuspect: !!opts.conflictSuspect,
        foreignDeviceServers: [],
        foreignDevicePids: [],
        deviceScid: 'abcd1234',
        devicePids: [911],
        externalPcPids: [],
      };
      // 按产物路径归类（主路本身也可以配成 mic，按 source 归类会串）
      if (input.outPath.endsWith('.mic.capturing.wav')) micSessions.push(s); else sessions.push(s);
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
      rename: (from, to) => {
        const b = files.get(from);
        if (!b) throw new Error(`ENOENT ${from}`);
        files.delete(from);
        files.set(to, b);
      },
      // D7-5 会话日志：与生产「保持 fd」模型同语义的内存假件（open 绑定路径，
      // write 逐行累积，close 解绑）。fd 从 9000 起单调递增（不复用），便于钉泄漏。
      openAppend: (p) => {
        const fd = 9000 + nextFd++;
        fds.set(fd, p);
        return fd;
      },
      writeAppend: (fd, text) => {
        const p = fds.get(fd);
        if (p === undefined) throw new Error(`EBADF ${fd}`);
        files.set(p, Buffer.concat([files.get(p) ?? Buffer.alloc(0), Buffer.from(text, 'utf8')]));
      },
      closeAppend: (fd) => {
        if (!fds.delete(fd)) throw new Error(`EBADF ${fd}`);
      },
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
    // 可推进的假时钟：封存要算墙钟覆盖时长（captured_sec = endMs - startedAt），
    // 固定时钟会让这个量恒为 0，测不出「起录偏晚」这类真缺陷。
    now: () => clockMs,
    setTimer: (ms, run) => {
      const t = { ms, run, cancelled: false };
      timers.push(t);
      return () => { t.cancelled = true; };
    },
    log: () => undefined,
    emit: (ev) => events.push(ev),
    pollMs: 500,
  };
  // L-A 直采闸端口：**只在假件提供时挂上**——缺席=闸旁路，既有全部用例零变化
  if (opts.deviceCapabilities) deps.deviceCapabilities = opts.deviceCapabilities;
  const advanceClock = (ms: number): void => { clockMs += ms; };
  return { advanceClock, deps, files, rows, inserted, patches, events, timers, enqueued, sessions, micSessions, db, fds };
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
    // 默认 uplinkMode=off：绝不偷偷开第二路 MIC。原因不是“MIC 被系统静音”
    // （那轮判断已被分声道能量实测推翻：MIC 路一直在录），而是两路时间基准不同、
    // 混音会做出时间错位的假双轨 ⇒ 要第二路必须用户显式选 MIC 兜底。
    expect(f.micSessions).toHaveLength(0);
    expect(f.sessions.every((s) => s.source !== 'mic')).toBe(true);
    expect(f.inserted).toHaveLength(1);
    const ev = f.events.find((e) => e.type === 'capturing');
    expect(ev).toBeTruthy();
    expect(svc.getState().active).toHaveLength(1);
  });

  it('接通→挂断：修头、出主档、双 sha256、入 ASR 队列', async () => {
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    f.advanceClock(9000); // 通话经过 9 秒墙钟，其中只有 6 秒产包
    await svc.onCallState('A', CALL_STATE.IDLE);
    const last = f.patches.at(-1)!;
    expect(last.patch.status).toBe('finalized');
    expect(typeof last.patch.raw_sha256).toBe('string');
    expect(String(last.patch.raw_sha256).length).toBe(64);
    expect(last.patch.master_sha256).toBeTruthy();
    // captured_sec = 墙钟覆盖时长（与话单同量纲），包时长另记 integrity.packetSec：
    // 真机静音期不产包，两者必然不等，混用会让每通正常电话都误报「少了 N 秒」
    expect(last.patch.captured_sec).toBeCloseTo(9, 0);
    expect((last.patch.integrity as { packetSec?: number }).packetSec).toBeCloseTo(6, 0);
    expect(last.patch.sample_rate).toBe(16000);
    // R2 回归：默认不开第二路，主档回到单声道——不再产出“L=我方”那种实际是死轨的立体声
    expect(last.patch.channels).toBe(1);
    const ig0 = last.patch.integrity as {
      streamMode?: string; coverage?: string; selfBleedSuspected?: boolean; verdict?: string; legSeconds?: unknown;
    };
    expect(ig0.streamMode).toBe('mono-far');
    // 决策 C：coverage 只说管线口径（假 raw 两声道完全相同 ⇒ 降单声道 ⇒ 单条通路 = peer-only），
    // “里面是不是还有第二人”另记 selfBleedSuspected（单一音高 ⇒ 已测、未检出）。
    expect(ig0.coverage).toBe('peer-only');
    expect(ig0.selfBleedSuspected).toBe(false);
    expect(ig0.verdict).toBe('duplicated');
    expect(ig0.legSeconds).toBeUndefined();   // 单路不得出现 left/right 不同步剖面
    expect((last.patch.integrity as { streamMode?: string }).streamMode).toBeDefined();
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
    // 任务 I 钉：起录失败是「没有 ActiveState 接管」的早退路径，必须自己关句柄（否则漏 fd）
    expect(f.fds.size).toBe(0);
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
    const ok = await svc.linkCall(id, { serial: 'A', number: '02112368', timeLike: '2026/9/11 10:00:00' });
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

describe('CallAudioService 会合与行错位回归（真机 P0）', () => {
  /** 跑完一次完整采集并返回记录 id（封存后仍未关联话单） */
  async function captureOnce(svc: CallAudioService, serial: string): Promise<number> {
    const before = svc['lastFinalized'].get(serial);
    await svc.onCallState(serial, CALL_STATE.OFFHOOK);
    await svc.onCallState(serial, CALL_STATE.IDLE);
    const id = svc['lastFinalized'].get(serial);
    expect(id).toBeTruthy();
    expect(id).not.toBe(before);
    return Number(id);
  }

  it('call#2 的话单不得挂到尚未会合的 call#1 行上', async () => {
    const T1 = new Date('2026/9/11 16:56:54').getTime();
    const T2 = new Date('2026/9/11 17:00:52').getTime();
    const f = makeFake({
      calls: [{ id: 902, time: '2026/9/11 17:00:52', number: '10086', duration: '86', direction: 'out' }],
    });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    const id1 = await captureOnce(svc, 'A');
    f.rows.get(id1)!.call_start_ms = T1;                       // 上一通：话单当初没到，行留着
    const id2 = await captureOnce(svc, 'A');
    f.rows.get(id2)!.call_start_ms = T2;                       // 本通：话单现在才到

    await svc.onCallState('A', CALL_STATE.IDLE, { number: '10086', time: '2026/9/11 17:00:52', duration: '86', direction: '呼出' });

    expect(f.rows.get(id2)!.call_id).toBe(902);                // 挂到时间最近的本通行
    expect(f.rows.get(id1)!.call_id ?? null).toBeNull();       // 不得回挂到上一通（就是用户看到的错位）
    expect(f.rows.get(id2)!.bill_duration_sec).toBe(86);
    expect(f.rows.get(id2)!.number).toBe('10086');
    expect(f.rows.get(id1)!.bill_duration_sec ?? null).toBeNull();
  });

  it('两通间隔 5 秒且话单乱序到达：各自匹配到正确行', async () => {
    const TA = new Date('2026/9/11 18:00:00').getTime();
    const TB = TA + 5000;
    const f = makeFake({
      calls: [
        { id: 501, time: '2026/9/11 18:00:00', number: '116114', duration: '20', direction: 'out' },
        { id: 502, time: '2026/9/11 18:00:05', number: '10010', duration: '30', direction: 'in' },
      ],
    });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    const idA = await captureOnce(svc, 'A');
    f.rows.get(idA)!.call_start_ms = TA;
    f.rows.get(idA)!.direction = 'out';
    const idB = await captureOnce(svc, 'A');
    f.rows.get(idB)!.call_start_ms = TB;
    f.rows.get(idB)!.direction = 'in';

    // 先到的话单是后一通（乱序）
    await svc.onCallState('A', CALL_STATE.IDLE, { number: '10010', time: '2026/9/11 18:00:05', duration: '30', direction: '呼入' });
    expect(f.rows.get(idB)!.call_id).toBe(502);
    expect(f.rows.get(idA)!.call_id ?? null).toBeNull();

    // 再补先一通的话单：应挂到 idA，而不是把 idB 改成另一条
    await svc.onCallState('A', CALL_STATE.IDLE, { number: '116114', time: '2026/9/11 18:00:00', duration: '20', direction: '呼出' });
    expect(f.rows.get(idA)!.call_id).toBe(501);
    expect(f.rows.get(idA)!.number).toBe('116114');
    expect(f.rows.get(idB)!.call_id).toBe(502);                // 不被覆写
  });

  it('同一行重复回填结果不变（幂等）', async () => {
    const f = makeFake({ calls: [{ id: 601, time: '2026/9/11 19:00:00', number: '12368', duration: '44', direction: 'out' }] });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    const id = await captureOnce(svc, 'A');
    f.rows.get(id)!.call_start_ms = new Date('2026/9/11 19:00:00').getTime();
    await svc.onCallState('A', CALL_STATE.IDLE, { number: '12368', time: '2026/9/11 19:00:00', duration: '44', direction: '呼出' });
    const snapshot = JSON.stringify(f.rows.get(id));
    await svc.linkCall(id, { serial: 'A', number: '99999', timeLike: '2020/1/1 0:0:0' });
    await svc.onCallState('A', CALL_STATE.IDLE, { number: '99999', time: '2020/1/1 00:00:00', duration: '1', direction: '呼入' });
    expect(JSON.stringify(f.rows.get(id))).toBe(snapshot);
  });

  it('无话单可匹配时 call_id/number/bill 保持 NULL，但行仍为 finalized 可播', async () => {
    const f = makeFake({ calls: [] });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    const id = await captureOnce(svc, 'A');
    await svc.onCallState('A', CALL_STATE.IDLE, { number: '10086', time: '2026/9/11 20:00:00', duration: '12', direction: '呼出' });
    const r = f.rows.get(id)!;
    expect(r.call_id ?? null).toBeNull();
    expect(r.bill_duration_sec ?? null).toBeNull();
    expect(r.status).toBe('finalized');
    expect(isPlayable(r)).toBe(true);                             // 没话单也得能听录音
  });

  /**
   * 真机 P0-1 的直接复现：deviceMonitor 的 IDLE 事件**带 android_id**，
   * 生产因此走优先级 1；该快路径此前既不看 exclude_call_ids 也不看时间窗，
   * 加上 linkPending 命中后不 break ⇒ 同一条话单被两条采集行同时占用。
   */
  it('android_id 快路径下，一条话单仍不得匹配给两条采集行', async () => {
    const T = new Date('2026/9/11 21:30:00').getTime();
    const f = makeFake({
      calls: [{ id: 711, time: '2026/9/11 21:30:00', number: '10086', duration: '15', direction: 'out', android_id: '777', device_id: 'A' }],
    });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    const id1 = await captureOnce(svc, 'A');
    f.rows.get(id1)!.call_start_ms = T;
    const id2 = await captureOnce(svc, 'A');
    f.rows.get(id2)!.call_start_ms = T;                          // 同一时刻两行（病态）
    await svc.onCallState('A', CALL_STATE.IDLE, { number: '10086', time: '2026/9/11 21:30:00', duration: '15', direction: '呼出', android_id: '777' });
    const holders = [id1, id2].filter((i) => f.rows.get(i)!.call_id === 711);
    expect(holders).toHaveLength(1);
    expect(f.rows.get(holders[0])!.bill_duration_sec).toBe(15);
  });

  /** 两通相隔很近且各自带 android_id：必须各挂各的，不许串 */
  it('两通各带 android_id 时按各自话单回填（真机 15s/86s 错位场景）', async () => {
    const T1 = new Date('2026/9/11 16:56:54').getTime();
    const T2 = new Date('2026/9/11 17:00:52').getTime();
    const f = makeFake({
      calls: [
        { id: 801, time: '2026/9/11 16:56:54', number: '10086', duration: '15', direction: 'out', android_id: 'aaa', device_id: 'A' },
        { id: 802, time: '2026/9/11 17:00:52', number: '10086', duration: '86', direction: 'out', android_id: 'bbb', device_id: 'A' },
      ],
    });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    const r1 = await captureOnce(svc, 'A'); f.rows.get(r1)!.call_start_ms = T1;
    const r2 = await captureOnce(svc, 'A'); f.rows.get(r2)!.call_start_ms = T2;
    // 第二通的 IDLE 先到（第一通的话单当初没赶上的真机情形）
    await svc.onCallState('A', CALL_STATE.IDLE, { number: '10086', time: '2026/9/11 17:00:52', duration: '86', direction: '呼出', android_id: 'bbb' });
    expect(f.rows.get(r2)!.call_id).toBe(802);
    expect(f.rows.get(r2)!.bill_duration_sec).toBe(86);
    expect(f.rows.get(r1)!.call_id ?? null).toBeNull();           // 绝不能把 86s 挂到 15s 那通
    await svc.onCallState('A', CALL_STATE.IDLE, { number: '10086', time: '2026/9/11 16:56:54', duration: '15', direction: '呼出', android_id: 'aaa' });
    expect(f.rows.get(r1)!.call_id).toBe(801);
    expect(f.rows.get(r1)!.bill_duration_sec).toBe(15);
    expect(f.rows.get(r2)!.bill_duration_sec).toBe(86);           // 不被后到的提示覆写
  });

  it('一条话单不得同时匹配给两条采集行', async () => {
    const T = new Date('2026/9/11 21:00:00').getTime();
    const f = makeFake({ calls: [{ id: 701, time: '2026/9/11 21:00:00', number: '10086', duration: '15', direction: 'out' }] });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    const id1 = await captureOnce(svc, 'A');
    f.rows.get(id1)!.call_start_ms = T;
    const id2 = await captureOnce(svc, 'A');
    f.rows.get(id2)!.call_start_ms = T;                        // 同一时刻的两行（病态情况）
    await svc.onCallState('A', CALL_STATE.IDLE, { number: '10086', time: '2026/9/11 21:00:00', duration: '15', direction: '呼出' });
    const holders = [id1, id2].filter((i) => f.rows.get(i)!.call_id === 701);
    expect(holders).toHaveLength(1);
  });
});

describe('双卡/呼叫等待的第二路（评审 P1-7：只看 max 会吞掉并存事实）', () => {
  const d = (states: number[]) =>
    states.map((s, i) => `  mCallState=${s} subscription=${i}`).join('\n');

  it('SIM1 OFFHOOK + SIM2 RINGING：max 仍是 2，但 counts 必须判出第二路', () => {
    const c = parseCallCounts(d([2, 1]));
    expect(c.max).toBe(2);
    expect(c.offhook).toBe(1);
    expect(c.ringing).toBe(1);
    expect(isMultiCall(c)).toBe(true);
  });

  it('双卡同时通话（2+2）判为 multiCall', () => {
    expect(isMultiCall(parseCallCounts(d([2, 2])))).toBe(true);
  });

  it('单卡通话 / 单卡振铃都不算第二路', () => {
    expect(isMultiCall(parseCallCounts(d([2])))).toBe(false);
    expect(isMultiCall(parseCallCounts(d([1])))).toBe(false);
    expect(isMultiCall(parseCallCounts(d([0])))).toBe(false);
  });

  it('一路 idle 一路 offhook（挂断中）不算第二路', () => {
    expect(isMultiCall(parseCallCounts(d([0, 2])))).toBe(false);
  });

  it('空格写法的 ROM 也能数出来（mCallState 2）', () => {
    const c = parseCallCounts('mCallState 2\n  mCallState 1');
    expect(c.offhook).toBe(1);
    expect(c.ringing).toBe(1);
    expect(isMultiCall(c)).toBe(true);
  });
});

describe('CallAudioService P2 号码回填后改名', () => {
  async function captureUnlinked(f: ReturnType<typeof makeFake>): Promise<number> {
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    return Number(svc['lastFinalized'].get('A'));
  }

  it('真号到位后：主档与原始件改名、DB 路径同步、原名进 integrity，不残留「未知号码」', async () => {
    const T = new Date('2026/9/11 22:00:00').getTime();
    const f = makeFake({ calls: [{ id: 801, time: '2026/9/11 22:00:00', number: '02112368', duration: '25', direction: 'out' }] });
    const id = await captureUnlinked(f);
    const row = f.rows.get(id)!;
    row.call_start_ms = T;
    row.direction = 'out';
    const oldMaster = String(row.master_path);
    const oldRaw = String(row.raw_path);
    expect(oldMaster).toContain('未知号码');

    await new CallAudioService(f.deps).linkCall(id, { serial: 'A', number: '02112368', timeLike: '2026/9/11 22:00:00' });

    const after = f.rows.get(id)!;
    expect(String(after.master_path)).toContain('02112368');
    expect(String(after.master_path)).not.toContain('未知号码');
    expect(f.files.has(String(after.master_path))).toBe(true);
    expect(f.files.has(oldMaster)).toBe(false);                // 旧名不残留
    expect(f.files.has(String(after.raw_path))).toBe(true);
    expect(f.files.has(oldRaw)).toBe(false);
    expect((after.integrity_json as unknown as { renamedFrom?: string }).renamedFrom).toBe(oldMaster);
  });

  it('目标名已被占用时追加 _2，不覆盖已有文件', async () => {
    const T = new Date('2026/9/11 23:00:00').getTime();
    const f = makeFake({ calls: [{ id: 802, time: '2026/9/11 23:00:00', number: '10086', duration: '9', direction: 'out' }] });
    const id = await captureUnlinked(f);
    const row = f.rows.get(id)!;
    row.call_start_ms = T;
    row.direction = 'out';
    const full = String(row.master_path);
    const sep = full.lastIndexOf(String.fromCharCode(92)) > full.lastIndexOf('/') ? String.fromCharCode(92) : '/';
    const dir = full.slice(0, full.lastIndexOf(sep) + 1);
    // 占位名必须从“自然目标名”推导（同时间戳 + 真号 + 保留文件名里的覆盖范围标），
    // 写死一个理名会因为命名规则变化而测不到“冲突追 _2”这条真路径。
    const base = full.slice(full.lastIndexOf(sep) + 1);
    const clash = dir + base.replace(/^\d{6}/, '230000').replace('未知号码', '10086');
    f.files.set(clash, Buffer.from('occupier'));

    await new CallAudioService(f.deps).linkCall(id, { serial: 'A', number: '10086', timeLike: '2026/9/11 23:00:00' });

    expect(String(f.rows.get(id)!.master_path)).toContain('_2');
    expect(f.files.get(clash)).toEqual(Buffer.from('occupier'));  // 被占的文件分毫未动
  });

  it("已经按真号命名过则不重复改名（不产生 _2）", async () => {
    const T = new Date("2026/9/11 23:30:00").getTime();
    const f = makeFake({ calls: [{ id: 803, time: "2026/9/11 23:30:00", number: "10086", duration: "9", direction: "out" }] });
    const id = await captureUnlinked(f);
    const row = f.rows.get(id)!;
    row.call_start_ms = T;
    row.direction = "out";

    await new CallAudioService(f.deps).linkCall(id, { serial: "A", number: "10086", timeLike: "2026/9/11 23:30:00" });
    const afterFirst = String(f.rows.get(id)!.master_path);
    expect(afterFirst).toContain("10086");

    // 模拟话单再次会合：名字已是真号，不得再变成 _2
    f.rows.get(id)!.call_id = null;
    await new CallAudioService(f.deps).linkCall(id, { serial: "A", number: "10086", timeLike: "2026/9/11 23:30:00" });
    expect(String(f.rows.get(id)!.master_path)).toBe(afterFirst);
  });
});

/* ==================== S23：号码回填时 MIC 伴生件随主档改名 ====================
 * 缺陷（S23 调研 bug 2）：applyNumberRename 只改主档+raw，`_我方MIC.wav`（含我方人声）
 * 名滞后、integrity.micFilePath 指向已不存在的路径。修复纪律：
 *  旧路径＝账本优先、派生名（micPathOf 单一出处）兜底；目标被占绝不覆盖；
 *  伴生件失败不拖垮主档改名（账本保持原值＝文件与账本仍一致）。
 */
describe('CallAudioService S23 MIC 伴生件随主档改名', () => {
  const T = new Date('2026/9/12 10:00:00').getTime();

  async function captureWithMic(): Promise<ReturnType<typeof makeFake> & { id: number; oldMaster: string }> {
    const f = makeFake({
      settings: { uplinkMode: 'mic-fallback' },
      calls: [{ id: 811, time: '2026/9/12 10:00:00', number: '02112368', duration: '25', direction: 'out' }],
    });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const id = Number(svc['lastFinalized'].get('A'));
    const row = f.rows.get(id)!;
    row.call_start_ms = T;
    row.direction = 'out';
    return Object.assign(f, { id, oldMaster: String(row.master_path) });
  }

  function naturalTargetOf(f: ReturnType<typeof makeFake>, id: number): string {
    const m = String(f.rows.get(id)!.master_path);
    const sep = m.includes(String.fromCharCode(92)) ? String.fromCharCode(92) : '/';
    return m.slice(0, m.lastIndexOf(sep) + 1) + '100000_02112368_out.wav';
  }

  async function rename(f: ReturnType<typeof makeFake>, id: number): Promise<void> {
    await new CallAudioService(f.deps).linkCall(id, {
      serial: 'A',
      number: '02112368',
      timeLike: '2026/9/12 10:00:00',
    });
  }

  it('封存账本无 integrity_json 键（旧行/修复行形状）：按主档名反推伴生件，名随主档走、账本回填', async () => {
    const f = await captureWithMic();
    const oldMic = micPathOf(f.oldMaster);
    expect(oldMic).toContain('未知号码');
    expect(f.files.has(oldMic)).toBe(true);
    const micBytes = f.files.get(oldMic)!;
    // 假 db 的 finalizeRecording 把 integrity 存在 patch 键上，row.integrity_json 本就是
    // undefined——正等于生产的「账本缺 micFilePath」形态，派生名兜底被自然走到。

    await rename(f, f.id);

    const after = f.rows.get(f.id)!;
    const newMaster = String(after.master_path);
    expect(newMaster).toContain('02112368');
    const newMic = micPathOf(newMaster);
    expect(f.files.has(newMic)).toBe(true);
    expect(f.files.get(newMic)).toEqual(micBytes); // 字节随迁，未重编码
    expect(f.files.has(oldMic)).toBe(false);       // 旧伴生名零残留
    const ig = after.integrity_json as unknown as { micFilePath?: string; renamedFrom?: string };
    expect(ig.micFilePath).toBe(newMic);
    expect(ig.renamedFrom).toBe(f.oldMaster);
  });

  it('账本 micFilePath 指向滞后旧名（历史改名残局）：以账本为权威路径，文件与账本一起归位', async () => {
    const f = await captureWithMic();
    const staleMic = micPathOf(f.oldMaster.replace('未知号码', '旧号'));
    f.files.set(staleMic, f.files.get(micPathOf(f.oldMaster))!);
    f.files.delete(micPathOf(f.oldMaster));
    f.rows.get(f.id)!.integrity_json = JSON.stringify({ micFilePath: staleMic });

    await rename(f, f.id);

    const after = f.rows.get(f.id)!;
    const newMic = micPathOf(String(after.master_path));
    expect(f.files.has(staleMic)).toBe(false);
    expect(f.files.has(newMic)).toBe(true);
    expect((after.integrity_json as unknown as { micFilePath?: string }).micFilePath).toBe(newMic);
  });

  it('目标伴生名已被他人占用：绝不覆盖，主档照改，伴生件保持旧名旧指针（账本与文件仍一致）', async () => {
    const f = await captureWithMic();
    const oldMic = micPathOf(f.oldMaster);
    // 生产行的账本形状：封存时 micFilePath 已写进 integrity_json（假 db 把它存在 patch.integrity
    // 上，这里手动落成行上的字符串，让「账本原指针保持」这一步有真值可断言）
    f.rows.get(f.id)!.integrity_json = JSON.stringify({ micFilePath: oldMic });
    const clashMic = micPathOf(naturalTargetOf(f, f.id));
    const neighbor = Buffer.from('邻居的含声文件');
    f.files.set(clashMic, neighbor);

    await rename(f, f.id);

    const after = f.rows.get(f.id)!;
    expect(f.files.get(clashMic)).toEqual(neighbor); // 邻居分毫未动
    expect(f.files.has(oldMic)).toBe(true);          // 我方伴生件留在原名上
    expect(String(after.master_path)).toContain('02112368');
    const ig = after.integrity_json as unknown as { micFilePath?: string; renamedFrom?: string };
    expect(ig.micFilePath).toBe(oldMic);
    expect(ig.renamedFrom).toBe(f.oldMaster);        // 主档改名不因此回退
  });

  it('D7-6 拼接行整体跳过改名（既有守卫）：伴生件与账本同样一步不动', async () => {
    const f = await captureWithMic();
    const oldMic = micPathOf(f.oldMaster);
    const raw1 = String(f.rows.get(f.id)!.raw_path);
    f.rows.get(f.id)!.integrity_json = JSON.stringify({
      splice: true,
      gapSec: 3,
      micFilePath: oldMic,
      segments: [
        { index: 1, rawPath: raw1, wallSec: 1, packetSec: 1, endReason: 'device-lost' },
        { index: 2, rawPath: raw1.replace('.raw.wav', '.seg2.raw.wav'), wallSec: 1, packetSec: 1, endReason: 'call-end' },
      ],
    });

    await rename(f, f.id);

    const after = f.rows.get(f.id)!;
    expect(String(after.master_path)).toBe(f.oldMaster); // 未改名（段账本为路径唯一真值）
    expect(f.files.has(oldMic)).toBe(true);
    expect(String(after.integrity_json)).toContain('我方MIC');
  });

  it('未开 mic 兜底的普通行：改名行为与修复前逐键一致（不新增 micFilePath 键、伴生名零误动）', async () => {
    const f = makeFake({
      calls: [{ id: 812, time: '2026/9/12 10:00:00', number: '02112368', duration: '25', direction: 'out' }],
    });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const id = Number(svc['lastFinalized'].get('A'));
    const row = f.rows.get(id)!;
    row.call_start_ms = T;
    row.direction = 'out';
    const oldMaster = String(row.master_path);

    await rename(f, id);

    const after = f.rows.get(id)!;
    const ig = after.integrity_json as unknown as Record<string, unknown>;
    expect(ig.micFilePath).toBeUndefined(); // 空 micPatch＝键根本不出现（merge 保留原账本）
    expect(ig.renamedFrom).toBe(oldMaster);
    expect(f.files.has(micPathOf(oldMaster))).toBe(false); // 没有伴生件就没有任何「疑似伴生」被搬动
  });
});

function parseWavSafe(b: Buffer): boolean {
  try {
    return parseWav(b).dataUsable > 0;
  } catch {
    return false;
  }
}

describe('双路（L=我方/R=对方）降级与重试', () => {
  it('默认 off：不起第二路，主档单声道且数据层标为仅对端', async () => {
    const f = makeFake();
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const last = f.patches.at(-1)!;
    expect(f.micSessions).toHaveLength(0);
    expect(last.patch.channels).toBe(1);
    const ig = last.patch.integrity as {
      coverage?: string; selfBleedSuspected?: boolean; uplinkMissing?: boolean; legSeconds?: unknown; verdict?: string;
    };
    // 假 raw 两声道完全相同 ⇒ 管线只产出一条通路 ⇒ coverage=peer-only（旧写法 duplicated-mono
    // 把测量结果当成了口径，决策 C 已拆）；串音实测已跑且只检出一个音高 ⇒ false。
    expect(ig.coverage).toBe('peer-only');
    expect(ig.selfBleedSuspected).toBe(false);
    expect(ig.verdict).toBe('duplicated');
    expect(ig.uplinkMissing).toBe(true);
    expect(ig.legSeconds).toBeUndefined();
    // 文件名不再声称覆盖范围；覆盖范围只存在于 DB 的 integrity.coverage 与 UI 徽标
    expect(String(last.patch.master_path)).not.toMatch(/仅对端|双方混音/);
  });

  it('真机形态回归：单条 voice-call 里 L/R 是两个说话人 ⇒ 主档必须保立体声并标 stereo-self-peer', async () => {
    // 这是“只有机器人声音”那个缺陷的端到端防线：旧实现无条件 downmix 会在这里退回单声道
    const f = makeFake({ raw: deviceWavSeparable(6) });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const last = f.patches.at(-1)!;
    expect(last.patch.channels).toBe(2);
    const ig = last.patch.integrity as { coverage?: string; verdict?: string; streamMode?: string };
    expect(ig.verdict).toBe('separable-speakers');
    expect(ig.coverage).toBe('stereo-self-peer');
    expect(ig.streamMode).toBe('stereo-self-peer');
    // 覆盖范围不得再写进文件名（它只存在于 DB，改名时也不会丢）
    expect(String(last.patch.master_path)).not.toMatch(/仅对端|双方混音/);
  });

  // 评审 P2-9：采集器半路死了，墙钟与修好的 WAV 头都会把它伪装成“完整录音”
  // Q6=A：未接通（整程没进 OFFHOOK）不自动送云端，但记录与音频照旧保留
  it('振铃后未接通 ⇒ asr_status=skipped、不排队，原因里告诉人还能手动转写', async () => {
    const f = makeFake();
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.RINGING);   // 预启动
    f.advanceClock(6000);
    await svc.onCallState('A', CALL_STATE.IDLE);      // 一直没接通就挂了
    const last = f.patches.at(-1)!;
    expect(last.patch.status).toBe('finalized');
    expect(last.patch.asr_status).toBe('skipped');
    expect(String(last.patch.asr_error)).toContain('未接通');
    expect(String(last.patch.asr_error)).toContain('转写');
    const ig = last.patch.integrity as { noConnect?: boolean };
    expect(ig.noConnect).toBe(true);
    expect(f.enqueued).toHaveLength(0);               // 一次都不排进 ASR 队列
  });

  it('autoAsrDecision 纯函数：门禁未过 / 未接通 / 正常 三种结果', () => {
    expect(autoAsrDecision({ allowed: false })).toEqual({ status: 'skipped', reason: '' });
    expect(autoAsrDecision({ allowed: true, noConnect: true }).status).toBe('skipped');
    expect(autoAsrDecision({ allowed: true, noConnect: true }).reason).toContain('可在列表点「转写」');
    expect(autoAsrDecision({ allowed: true })).toEqual({ status: 'queued', reason: '' });
  });
  it('采集进程在挂断前就自己退出 ⇒ 必须标 truncated + collectorDiedEarly', async () => {
    const f = makeFake();
    f.deps.stopCapture = async () => ({
      graceful: true, killedDevicePids: [], untouchedDevicePids: [], exitedEarly: true,
    });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    f.advanceClock(9000);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const last = f.patches.at(-1)!;
    expect(last.patch.status).toBe('finalized');      // 文件仍可用（不该丢证据）
    expect(last.patch.truncated).toBeTruthy();        // 但必须按截断处理
    const ig = last.patch.integrity as { collectorDiedEarly?: boolean; ungracefulStop?: boolean };
    expect(ig.collectorDiedEarly).toBe(true);
    // 只靠 ungracefulStop 是看不出来的：graceful:true 时它就是 undefined
    expect(ig.ungracefulStop).toBeFalsy();
  });

  it('决策 C 端到端：口径=仅对端 + 串音实测=检出第二人 ⇒ 两个字段同时落库', async () => {
    // 物理场景：HAL 只给一条对端通路（两声道同源），但我方讲话被听筒/外放回采混了进去。
    // 旧写法要么只写 peer-only（把实测藏了），要么写 duplicated-mono（把测量当口径）——都不行。
    const f = makeFake({ raw: deviceWavDuplicatedTwoSpeakers() });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const last = f.patches.at(-1)!;
    expect(last.patch.channels).toBe(1);
    const ig = last.patch.integrity as {
      coverage?: string; selfBleedSuspected?: boolean; verdict?: string;
      selfBleedEvidence?: { separation: number; clustersHz: number[]; framesSampled: number };
    };
    expect(ig.coverage).toBe('peer-only');
    expect(ig.selfBleedSuspected).toBe(true);
    expect(ig.verdict).toBe('duplicated');
    // 证据要能复核：两个簇中心与分离度都写进去，而不是只给一个布尔
    expect(ig.selfBleedEvidence?.clustersHz).toEqual([120, 239]);
    expect(ig.selfBleedEvidence?.separation).toBeGreaterThanOrEqual(1.6);
    expect(ig.selfBleedEvidence?.framesSampled).toBeGreaterThan(24);
  });

  it('墙钟/包时长/有声时长三个量分开记账（拿包时长比话单会让每通正常电话都告警）', async () => {
    const f = makeFake({ raw: deviceWavSeparable(6) });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    f.advanceClock(9000);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const last = f.patches.at(-1)!;
    const ig = last.patch.integrity as { wallSec?: number; packetSec?: number; voicedSec?: number; firstPacketAtMs?: number };
    expect(typeof ig.wallSec).toBe('number');
    expect(typeof ig.packetSec).toBe('number');
    expect(typeof ig.voicedSec).toBe('number');
    expect(ig.firstPacketAtMs).toBeGreaterThan(0);
    expect(ig.wallSec).toBeCloseTo(9, 0);
    expect(ig.packetSec).toBeCloseTo(6, 0);
    expect(Number(last.patch.captured_sec)).toBeCloseTo(Number(ig.wallSec), 1);
    expect(ig.wallSec).toBeGreaterThan(Number(ig.packetSec)); // 三个量各归各，不许互相顶替
  });

  it('显式 mic 兜底：主档仍按实测布局，我方另存独立文件，绝不做混音双轨', async () => {
    const f = makeFake({ settings: { uplinkMode: 'mic-fallback' } });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const last = f.patches.at(-1)!;
    expect(f.micSessions).toHaveLength(1);            // 只有显式开启才起第二路
    // 主档布局只取决于主路实测（假 raw 两声道相同 ⇒ 单声道），第二路绝不参与混音
    expect(last.patch.channels).toBe(1);
    const ig = last.patch.integrity as { coverage?: string; micFilePath?: string };
    expect(ig.micFilePath).toBeTruthy();
    expect(String(ig.micFilePath)).toContain('我方MIC');
  });

  it('mic-fallback 时 coverage 仍按实测判定，不因开了兜底就谎称双向', async () => {
    const f = makeFake({ settings: { uplinkMode: 'mic-fallback' } });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const last = f.patches.at(-1)!;
    expect(last.patch.channels).toBe(1);
    const ig = last.patch.integrity as { coverage?: string; selfBleedSuspected?: boolean; micFilePath?: string; legSeconds?: unknown };
    expect(ig.coverage).toBe('peer-only');
    expect(ig.selfBleedSuspected).toBe(false);      // 开了兜底也不得把主档说成双向
    expect(String(ig.micFilePath)).toContain('我方MIC');
    expect(ig.legSeconds).toBeUndefined();            // 不混音就不会出现 L/R 秒数剖面
  });

  it('上行路起不来（显式兜底下）：仍封存成功，但标记 mono-far + uplinkMissing，绝不谎称双向', async () => {
    const f = makeFake();
    const orig = f.deps.startCapture;
    f.deps.startCapture = async (input) => {
      if (input.source === 'mic') throw new Error('mic 路起不来');
      return orig(input);
    };
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const last = f.patches.at(-1)!;
    expect(last.patch.status).toBe('finalized');
    expect(last.patch.channels).toBe(1);
    const ig = last.patch.integrity as { streamMode?: string; uplinkMissing?: boolean };
    expect(ig.streamMode).toBe('mono-far');
    expect(ig.uplinkMissing).toBe(true);
    expect(f.micSessions).toHaveLength(0);
    expect(f.sessions).toHaveLength(1); // 只有主路成功登记
  });

  it('主路静默失败（零字节）：重试一次，仍失败则整通标 failed 而不是产出空文件', async () => {
    const f = makeFake();
    f.deps.waitProducing = async () => false; // 模拟实测 1/5 的“进程活着但一字节不产”
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    // 两路都不会登记成功，因此不得留下可播的封存记录
    const fails = f.patches.filter((p) => p.patch.status === 'failed');
    expect(fails.length).toBe(1);
    const ig = fails[0].patch.integrity as { startRetries?: number; error?: string };
    expect(ig.startRetries).toBe(1);           // 确实重试过一次
    expect(String(ig.error)).toContain('未产出音频');
    expect(f.rows.size).toBe(1);               // 只建了一行，不重复建行
    expect(svc.getState().active).toHaveLength(0);
    // 重试路径必须把失败的那一路自己停掉，不能留孤儿采集线程
    expect(f.sessions.length).toBeGreaterThanOrEqual(2);
  });

  it('主路选了 mic 时不再另开第二路（避免两路同源于 MIC）', async () => {
    const f = makeFake({ settings: { source: 'mic' } });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    expect(f.sessions).toHaveLength(1);
    expect(f.micSessions).toHaveLength(0);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const ig = f.patches.at(-1)!.patch.integrity as { streamMode?: string };
    expect(ig.streamMode).toBe('mono-mic');
  });

  it('上行临时文件与主路文件不同路径，封存后两者都被清理', async () => {
    // R2 后默认不开第二路；本例考的就是“两路各写各的”，所以必须显式开启
    const f = makeFake({ settings: { uplinkMode: 'mic-fallback' } });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    const paths = new Set([...f.sessions, ...f.micSessions].map((s) => s.outPath));
    expect(paths.size).toBe(2);                       // 两路各写各的，互不覆盖
    await svc.onCallState('A', CALL_STATE.IDLE);
    const left = [...f.files.keys()].filter((p) => p.endsWith('.capturing.wav'));
    expect(left).toHaveLength(0);                     // 封存完不留临时件
  });
});

/* ───────────── R1/R4 人工回收入口：relink 与手动补号 ───────────── */

describe('relink / setNumber（真机「对方=未知」的人工回收）', () => {
  /** 两个话单相差 2 小时：与真机 id=2 抢走 19:02 话单的场景同构 */
  const CALLS = [
    { id: 700, time: '2026-09-11T09:00:51.572Z', number: '10086', duration: '86', direction: 'out', device_id: 'A' },
    { id: 701, time: '2026-09-11T11:02:34.795Z', number: '02112368', duration: '61', direction: 'out', device_id: 'A' },
  ];

  async function finalizeOneWithoutHint(): Promise<{ f: ReturnType<typeof makeFake>; svc: CallAudioService; id: number }> {
    const f = makeFake({ calls: CALLS });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    // 不带 callData：没有任何 hint 可用 ⇒ 关联必须留空，等人工或下次会合
    await svc.onCallState('A', CALL_STATE.IDLE);
    const id = [...f.rows.keys()].pop()!;
    return { f, svc, id };
  }

  it('没有话单提示时不得猜挂（call_id 保持 NULL，避免 7302 秒错挂）', async () => {
    const { f, id } = await finalizeOneWithoutHint();
    expect(f.rows.get(id)!.call_id ?? null).toBeNull();
  });

  it('relink 按时间最近挂到自己那通，并回填号码与话单时长', async () => {
    const { f, svc, id } = await finalizeOneWithoutHint();
    f.rows.get(id)!.call_start_ms = Date.parse(CALLS[1].time) + 1600;   // 19:02 那通的采集行
    const r = await svc.relink(id);
    expect(r.ok).toBe(true);
    expect(r.linked).toBe(true);
    const row = f.rows.get(id)!;
    expect(row.call_id).toBe(701);
    expect(row.number).toBe('02112368');
    expect(row.bill_duration_sec).toBe(61);
  });

  it('relink 幂等：重复点不会改挂到另一通', async () => {
    const { f, svc, id } = await finalizeOneWithoutHint();
    f.rows.get(id)!.call_start_ms = Date.parse(CALLS[0].time) + 400;    // 17:00 那通
    await svc.relink(id);
    expect(f.rows.get(id)!.call_id).toBe(700);
    await svc.relink(id);
    expect(f.rows.get(id)!.call_id).toBe(700);
  });

  it('手动补号：写回号码，非法号码被拒', async () => {
    const { f, svc, id } = await finalizeOneWithoutHint();
    const bad = await svc.setNumber(id, 'abc!!');
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain('格式');
    const ok = await svc.setNumber(id, '13800001111');
    expect(ok.ok).toBe(true);
    expect(f.rows.get(id)!.number).toBe('13800001111');
  });
});

/* ============================ ⑩-0A 每设备录音开关（R5 门禁） ============================ */

describe('CallAudioService 每设备开关（⑩-0A：off 只封一路 / 全关停轮询 / R1 播种）', () => {
  /** 轮询假设计时器：fake deps 的 pollMs=500，其余 setTimer 用于 sleep（1000ms 步进） */
  const pollTimers = (f: ReturnType<typeof makeFake>) => f.timers.filter((t) => t.ms === 500);

  it('两台在录，关其中一台：只封存该设备一路，另一台不受牵连', async () => {
    const f = makeFake({ deviceEnabled: { A: true, B: true } });
    const svc = new CallAudioService(f.deps);
    svc.trackDevice('A');
    svc.trackDevice('B');
    await svc.boot();
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('B', CALL_STATE.OFFHOOK);
    expect(svc.getState().active.map((a) => a.serial)).toEqual(['A', 'B']);

    const res = await svc.setDeviceEnabled('A', false);
    expect(res.enabled).toBe(false);
    // A 被封存（走 finalize 'disabled'），B 仍在录
    expect(svc.getState().active.map((a) => a.serial)).toEqual(['B']);
    expect(f.patches.some((p) => p.patch.status === 'finalized')).toBe(true);
    const idA = Number((f.events.find((e) => e.type === 'capturing') as { id: number }).id);
    expect(f.rows.get(idA)!.device_serial).toBe('A');
  });

  it('聚合轮询：仍有一台开 → 轮询续；全关 → 轮询计时器被取消；再开一台 → 重新排定', async () => {
    const f = makeFake({ deviceEnabled: { A: true, B: true } });
    const svc = new CallAudioService(f.deps);
    svc.trackDevice('A');
    svc.trackDevice('B');
    await svc.boot();
    expect(pollTimers(f).filter((t) => !t.cancelled)).toHaveLength(1);

    await svc.setDeviceEnabled('A', false);
    expect(pollTimers(f).filter((t) => !t.cancelled)).toHaveLength(1); // B 还开着 ⇒ 不停

    await svc.setDeviceEnabled('B', false);
    expect(pollTimers(f).filter((t) => !t.cancelled)).toHaveLength(0); // 全关 ⇒ adb 不空转

    const res = await svc.setDeviceEnabled('A', true);
    expect(res.polling).toBe(true);
    expect(pollTimers(f).filter((t) => !t.cancelled)).toHaveLength(1); // 新计时器排定
  });

  it('tick 逐设备门禁：关掉的那台连一次 readCallState 都不发（省 adb），开着的照常采', async () => {
    const f = makeFake({ deviceEnabled: { A: false, B: true } });
    const seen: string[] = [];
    f.deps.readCallState = async (serial) => {
      seen.push(serial);
      return -1;
    };
    const svc = new CallAudioService(f.deps);
    svc.trackDevice('A');
    svc.trackDevice('B');
    await svc.boot();
    await svc['tick']();
    expect(seen).toEqual(['B']);
    // tick 尾部自动续排：boot 的第 1 个计时器（视作已触发）+ finally 里新排的第 2 个，均未被 cancel
    expect(pollTimers(f)).toHaveLength(2);
    expect(pollTimers(f).at(-1)!.cancelled).toBe(false);
  });

  it('boot 逐设备恢复：旧全局开着，但某设备有显式关键 → 该设备不起录，其它设备照录', async () => {
    // loadSettings 默认 enabled:true（旧全局键=1）；B 有显式 0 键
    const f = makeFake({ deviceEnabled: { B: false } });
    const svc = new CallAudioService(f.deps);
    svc.trackDevice('A'); // 无键 ⇒ 兜底全局（存量设备升级后不静默停录）
    svc.trackDevice('B'); // 显式 0 ⇒ 盖过全局
    const res = await svc.boot();
    expect(res.enabled).toBe(true); // 聚合：仍有一台开
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('B', CALL_STATE.OFFHOOK);
    expect(f.sessions.map((s) => s.serial)).toEqual(['A']);
    expect(svc.getState().active.map((a) => a.serial)).toEqual(['A']);
  });

  it('键跨 untrack 保留：断开→重连（track→untrack→track）后仍按持久键恢复，不回落默认关', async () => {
    // 全局关 + A 有显式开键：若 untrack 误清持久面，重连后 A 将不再起录
    const f = makeFake({ settings: { enabled: false }, deviceEnabled: { A: true } });
    const svc = new CallAudioService(f.deps);
    svc.trackDevice('A');
    await svc.boot();
    await svc.untrackDevice('A');
    svc.trackDevice('A');
    expect(svc.getState().enabled).toBe(true);
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    expect(f.sessions.map((s) => s.serial)).toEqual(['A']);
  });

  it('旧全局总开关只作用「无显式键」的设备（R1 优先级在运行态同样成立）', async () => {
    const f = makeFake({ deviceEnabled: { A: false, B: true } });
    const svc = new CallAudioService(f.deps);
    svc.trackDevice('A');
    svc.trackDevice('B');
    await svc.boot();

    // 全局关：显式开的 B 不受牵连
    const off = await svc.setEnabled(false);
    expect(off.enabled).toBe(false); // 返回值仍是全局值（视图兼容）
    await svc.onCallState('B', CALL_STATE.OFFHOOK);
    expect(svc.getState().active.map((a) => a.serial)).toEqual(['B']);

    // 全局开：显式关的 A 不受复活；无键的 C 兜底跟全局
    await svc.setEnabled(true);
    svc.trackDevice('C');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('C', CALL_STATE.OFFHOOK);
    expect(f.sessions.map((s) => s.serial)).toEqual(['B', 'C']);
  });
});

/* ============================ D7-5 采集会话日志落盘（集成） ============================ */

/** 从假 fs 里取会话日志行（路径挂录音行 id，目录由 buildRecordingPaths 决定，不在此重复推导） */
function readSessionLog(
  files: Map<string, Buffer>,
  id = 100,
): Array<Record<string, unknown>> {
  const entry = [...files.entries()].find(([p]) => p.endsWith(`采集日志-${id}.jsonl`));
  if (!entry) throw new Error('会话日志文件不存在（旁路记账丢失）');
  return entry[1].toString('utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('D7-5 会话日志：正常通话全周期', () => {
  it('session-start→leg-start→promote→finalize→leg-stop→summary 依序落盘，summary 与 integrity 同一份数字', async () => {
    const f = makeFake();
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.RINGING);
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    f.advanceClock(9000);
    await svc.onCallState('A', CALL_STATE.IDLE);

    const evs = readSessionLog(f.files);
    expect(evs.map((e) => e.type)).toEqual([
      'session-start', 'leg-start', 'promote', 'finalize', 'leg-stop', 'summary',
    ]);
    const start = evs[0];
    expect(start).toMatchObject({ serial: 'A', preArm: true, dialing: false, exeSource: 'repo' });
    expect(typeof start.ts).toBe('number');
    expect(evs[1]).toMatchObject({
      leg: 'far', attempt: 0, pid: 4242, scid: 'abcd1234', deviceScid: 'abcd1234',
      source: 'voice-call', conflictSuspect: false,
    });
    const stop = evs[4];
    expect(stop).toMatchObject({ leg: 'far', graceful: true, exitedEarly: false, exitCode: null, exitSignal: null });
    // 零双记账钉：summary 引用的是 finalize 写库的同一份 integrity 数字
    const fin = f.patches.find((p) => p.patch.status === 'finalized')!;
    const ig = fin.patch.integrity as Record<string, unknown>;
    expect(evs[5]).toMatchObject({
      reason: 'idle',
      wallSec: ig.wallSec,
      packetSec: ig.packetSec,
      voicedSec: ig.voicedSec,
      truncated: fin.patch.truncated,
    });
    // 任务 I 钉：finalize 收口 → 会话日志 fd 归零（保持 fd 模型的唯一泄漏风险点）
    expect(f.fds.size).toBe(0);
  });

  it('mic 兜底双路：两条 leg-start / 两条 leg-stop 各归其 leg', async () => {
    const f = makeFake({ settings: { uplinkMode: 'mic-fallback' } });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    expect(f.micSessions).toHaveLength(1);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const evs = readSessionLog(f.files);
    expect(evs.filter((e) => e.type === 'leg-start').map((e) => e.leg)).toEqual(['far', 'mic']);
    expect(evs.filter((e) => e.type === 'leg-stop').map((e) => e.leg)).toEqual(['far', 'mic']);
  });

  it('零 PII：日志内容与文件名都不含本机号码', async () => {
    const f = makeFake();
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    f.advanceClock(5000);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const key = [...f.files.keys()].find((p) => p.includes('采集日志-'))!;
    expect(path.basename(key)).toBe('采集日志-100.jsonl'); // 文件名只挂行 id
    const text = f.files.get(key)!.toString('utf8');
    expect(text).not.toContain('13800000000'); // deviceInfo.ownNumber 不得入日志
    expect(text).not.toContain('手机A'); // 目录名不写进事件内容
  });

  it('scrcpyRunner log 回调行经 sanitize 进会话日志（stderr 盲区根修接线）', async () => {
    const f = makeFake();
    const orig = f.deps.startCapture;
    f.deps.startCapture = async (input) => {
      input.log?.('remove D:/录音/手机A/2026-01-01/x.capturing.wav failed');
      input.log?.('WARN: cleaning up handlers');
      return orig(input);
    };
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const lines = readSessionLog(f.files).filter((e) => e.type === 'runner-line');
    expect(lines.map((e) => e.line)).toEqual(['remove [path] failed', 'WARN: cleaning up handlers']);
    expect(lines.every((e) => e.leg === 'far')).toBe(true);
  });

  it('空产物失败分支：leg-stop + error 照记（collector 半路死的取证面）', async () => {
    const f = makeFake({ raw: 'missing' });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const evs = readSessionLog(f.files);
    expect(evs.map((e) => e.type)).toEqual([
      'session-start', 'leg-start', 'finalize', 'leg-stop', 'error',
    ]);
    expect(evs[4]).toMatchObject({ where: 'artifact-check', message: '采集产物为空' });
  });

  it('写日志故障绝不拖垮采集（write 抛错→封存照常完成，fd 仍被收口）', async () => {
    const f = makeFake();
    // 保持 fd 模型下"写失败"发生在 writeAppend；打开成功 ⇒ 写入器必须自己关掉旧句柄
    f.deps.fs.writeAppend = () => {
      throw new Error('EROFS read-only file system');
    };
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    f.advanceClock(4000);
    await svc.onCallState('A', CALL_STATE.IDLE);
    const fin = f.patches.find((p) => p.patch.status === 'finalized');
    expect(fin).toBeTruthy(); // 日志全灭，封存管线毫发无损
    expect(f.fds.size).toBe(0); // fd 不泄漏：写失败自清 + finalize 收口双保险
  });
});

/* ============================ P1 设备自适应（档案消费点） ============================ */

/** 造一份归一后的合法档案（与 deviceProfile.normalizeDeviceProfile 输出同形） */
function prof(over: Partial<DeviceRecordingProfile> = {}): DeviceRecordingProfile {
  return {
    version: 1,
    canonicalId: 'canon-A',
    audioSource: 'voice-call-downlink',
    micFallback: false,
    confidence: 'calibrated',
    ...over,
  };
}

describe('P1 设备自适应：起录/自检消费「档案 ?? 全局」', () => {
  it('档案换源：起录行账与主路都用档案源（全局源此时只是兜底位）', async () => {
    const f = makeFake({ settings: { source: 'voice-call' }, deviceProfile: { A: prof() } });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    expect((f.inserted[0] as { audio_source: string }).audio_source).toBe('voice-call-downlink');
    expect(f.sessions[0].source).toBe('voice-call-downlink');
    expect(f.micSessions).toHaveLength(0); // 档案 micFallback=false ⇒ 不起第二路
  });

  it('档案 MIC 伴生开：主路按档案源、第二路起 mic、封存档出伴生件（全局 uplinkMode=off 被档案覆盖）', async () => {
    const f = makeFake({
      settings: { source: 'voice-call', uplinkMode: 'off' },
      deviceProfile: { A: prof({ audioSource: 'voice-call', micFallback: true }) },
    });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    expect(f.sessions[0].source).toBe('voice-call');
    expect(f.micSessions).toHaveLength(1);
    const last = f.patches.at(-1)!;
    const ig = last.patch.integrity as { micFilePath?: string };
    expect(String(ig.micFilePath)).toContain('我方MIC');
  });

  it('守卫折叠：档案 audioSource=mic 且 micFallback=true ⇒ 不另起 mic 路（自己录自己不合法）', async () => {
    const f = makeFake({ deviceProfile: { A: prof({ audioSource: 'mic', micFallback: true }) } });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    expect(f.sessions[0].source).toBe('mic');
    expect(f.micSessions).toHaveLength(0);
    // 封存侧同源口径：假件为单音 duplicated ⇒ mono 布局 + 实际源 mic ⇒ streamMode 如实标 mono-mic
    const ig = f.patches.at(-1)!.patch.integrity as { streamMode?: string };
    expect(ig.streamMode).toBe('mono-mic');
  });

  it('无档案设备逐字节回落全局：A 吃档案、B 吃全局（多设备互不串号延伸到档案维）', async () => {
    const f = makeFake({
      settings: { source: 'voice-call', uplinkMode: 'mic-fallback' },
      deviceProfile: { A: prof({ micFallback: false }) }, // A 有档案且伴生关
    });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    svc.trackDevice('B');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('B', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    await svc.onCallState('B', CALL_STATE.IDLE);
    const ins = f.inserted as Array<{ device_serial: string; audio_source: string }>;
    const rowA = ins.find((r) => r.device_serial === 'A')!;
    const rowB = ins.find((r) => r.device_serial === 'B')!;
    expect(rowA.audio_source).toBe('voice-call-downlink'); // 档案源
    expect(rowB.audio_source).toBe('voice-call');          // 全局源（现行读法原样）
    // B 按全局 mic-fallback 起伴生；A 按档案 micFallback=false 不起 ⇒ 第二路只有一根
    expect(f.micSessions).toHaveLength(1);
    expect(f.micSessions[0].serial).toBe('B');
  });

  it('档案端口抛错（KV 炸读）⇒ 回落全局照常起录，并记一行失败日志', async () => {
    const f = makeFake({ settings: { source: 'voice-call' } });
    const logs: string[] = [];
    f.deps.log = (m) => void logs.push(m);
    f.deps.readDeviceProfileOverride = () => {
      throw new Error('SQLITE_CORRUPT');
    };
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    expect(f.sessions[0].source).toBe('voice-call'); // 全局兜底，采集不受端口故障拖累
    expect(logs.some((m) => m.includes('回落全局配置') && m.includes('SQLITE_CORRUPT'))).toBe(true);
  });

  it('自检缺省源同读「档案 ?? 全局」；显式 source 仍最优先（人选哪个测哪个不变）', async () => {
    const f = makeFake({ settings: { source: 'voice-call' }, deviceProfile: { A: prof() } });
    const svc = new CallAudioService(f.deps);
    // 不 boot/track：避开轮询定时器，泵里只有自检自己那枚
    const p = svc.testCapture({ serial: 'A', seconds: 1 });
    for (let i = 0; i < 50 && f.timers.length === 0; i++) await Promise.resolve();
    expect(f.timers.length).toBeGreaterThan(0);
    f.timers.at(-1)!.run();
    const res = await p;
    expect(res.ok).toBe(true);
    expect(res.source).toBe('voice-call-downlink');
    expect(f.sessions.at(-1)!.source).toBe('voice-call-downlink');

    const p2 = svc.testCapture({ serial: 'A', seconds: 1, source: 'mic' });
    for (let i = 0; i < 50 && f.timers.length < 2; i++) await Promise.resolve();
    f.timers.at(-1)!.run();
    const res2 = await p2;
    expect(res2.source).toBe('mic'); // 显式选择压过档案（旧语义零变更）
  });

  it('零回归钉：档案端口整个缺席（旧注入形态）⇒ 行为与 P1 之前一致', async () => {
    const f = makeFake({ settings: { source: 'voice-call', uplinkMode: 'mic-fallback' } });
    delete f.deps.readDeviceProfileOverride;
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    await svc.onCallState('A', CALL_STATE.IDLE);
    expect((f.inserted[0] as { audio_source: string }).audio_source).toBe('voice-call');
    expect(f.micSessions).toHaveLength(1); // 全局 mic-fallback 照常生效
    const ig = f.patches.at(-1)!.patch.integrity as { micFilePath?: string };
    expect(String(ig.micFilePath)).toContain('我方MIC');
  });
});

describe('CallAudioService P3 校准 arm 暂停（内存态、只挡起录、不打断在途）', () => {
  it('pauseArm 后响铃不起录、不落 capturing 行；resumeArm 后恢复', async () => {
    const f = makeFake();
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    svc.pauseArm('A');
    await svc.onCallState('A', CALL_STATE.RINGING);
    // 暂停期一行 capturing 都不该落（否则校准电话留假正式录音行）
    expect(f.sessions).toHaveLength(0);
    expect(f.inserted).toHaveLength(0);
    expect(svc.getState().active).toHaveLength(0);
    // 回到空闲（无活动，noop），解除暂停后再次响铃应正常起录
    await svc.onCallState('A', CALL_STATE.IDLE);
    svc.resumeArm('A');
    await svc.onCallState('A', CALL_STATE.RINGING);
    expect(f.sessions).toHaveLength(1);
    expect(f.inserted).toHaveLength(1);
  });

  it('pauseArm/resumeArm 幂等 + isArmPaused 只反映该 serial（不跨设备串）', () => {
    const f = makeFake();
    const svc = new CallAudioService(f.deps);
    svc.pauseArm('A');
    svc.pauseArm('A');
    expect(svc.isArmPaused('A')).toBe(true);
    expect(svc.isArmPaused('B')).toBe(false);
    svc.resumeArm('A');
    svc.resumeArm('A');
    expect(svc.isArmPaused('A')).toBe(false);
  });

  it('空 serial 入参不污染暂停集', () => {
    const f = makeFake();
    const svc = new CallAudioService(f.deps);
    svc.pauseArm('');
    expect(svc.isArmPaused('')).toBe(false);
  });

  it('shutdown 清空暂停集（临时态不泄漏到重启后的采集）', async () => {
    const f = makeFake();
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.pauseArm('A');
    await svc.shutdown();
    expect(svc.isArmPaused('A')).toBe(false);
  });
});

/* ============================ L-A 直采能力闸（老机型兼容） ============================ */

describe('CallAudioService 直采能力闸', () => {
  /** 造能力快照：只给证据，判定走 decide 真函数（callAudio 项由 sdk/授予推导） */
  const caps = (e: {
    sdk: number | null;
    captureGranted?: boolean;
    miuiDirOk?: boolean | null;
  }): DeviceCapabilities =>
    decideDeviceCapabilities({
      sdk: e.sdk,
      requested: new Set(e.sdk !== null && e.sdk >= 30 ? ['RECORD_AUDIO', 'CAPTURE_AUDIO_OUTPUT'] : []),
      granted: new Set(e.sdk !== null && e.sdk >= 30 && e.captureGranted !== false ? ['RECORD_AUDIO', 'CAPTURE_AUDIO_OUTPUT'] : []),
      contentProbes: null,
      miuiDirOk: e.miuiDirOk ?? null,
      checkedAt: 1,
    });
  /** A9（Mi Note 3 实测形态）：sdk<30 ⇒ callAudio unsupported */
  const A9_MIUI = caps({ sdk: 28, miuiDirOk: true });
  const A9_NO_MIUI = caps({ sdk: 28, miuiDirOk: false });
  /** 全无线索 ⇒ unknown */
  const UNKNOWN = caps({ sdk: null });
  /** A13 支持机：sdk≥30 + 授予 ⇒ supported（现行路径逐字节不变） */
  const A13 = caps({ sdk: 33 });

  it('假件能力快照自证（A9=unsupported / A13=supported / 无线索=unknown）', () => {
    expect(A9_MIUI.callAudio.state).toBe('unsupported');
    expect(A13.callAudio.state).toBe('supported');
    expect(UNKNOWN.callAudio.state).toBe('unknown');
    expect(A9_MIUI.miuiRecordingImport.state).toBe('supported');
  });

  async function armWith(capsPort: DeviceCapabilities | null) {
    const f = makeFake({ deviceCapabilities: async () => capsPort });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.RINGING);
    return { f, svc };
  }

  it('unsupported + MIUI 导入可用 ⇒ 零插行零采集，一条诚实事件（切换措辞·无内部里程碑后缀）', async () => {
    const { f } = await armWith(A9_MIUI);
    expect(f.inserted).toHaveLength(0);
    expect(f.sessions).toHaveLength(0); // 不起 scrcpy ⇒ 不插行不采集（9s 产字节等待随之零发生）
    const uns = f.events.filter((e) => e.type === 'unsupported');
    expect(uns).toHaveLength(1);
    // L-C 评审 P1-2：用户可见文案去「（M1）」后缀（里程碑词不得进用户界面）
    expect((uns[0] as { reason: string }).reason)
      .toBe('工具直采不可用，已切换 MIUI 系统录音导入');
    expect((uns[0] as { reason: string }).reason).not.toContain('（M1）');
    // 语义钉（评审红线原文）：不得把「直采不可用」说成「录音全废」
    expect((uns[0] as { reason: string }).reason).not.toMatch(/录音完全不可用|录音全废/);
    expect(f.events.some((e) => e.type === 'capturing')).toBe(false);
    expect(f.events.some((e) => e.type === 'capture-failed')).toBe(false);
  });

  it('同机第二通电话不重复发 unsupported 事件；挂断不产假失败', async () => {
    const { f, svc } = await armWith(A9_MIUI);
    await svc.onCallState('A', CALL_STATE.IDLE);
    await svc.onCallState('A', CALL_STATE.RINGING);
    expect(f.events.filter((e) => e.type === 'unsupported')).toHaveLength(1);
    await svc.onCallState('A', CALL_STATE.IDLE);
    expect(f.events.filter((e) => e.type === 'capture-failed')).toHaveLength(0);
    expect(f.inserted).toHaveLength(0);
  });

  it('unsupported 且 MIUI 导入不可用 ⇒ reason 用能力项原文（不谎称已切换）', async () => {
    const { f } = await armWith(A9_NO_MIUI);
    const uns = f.events.filter((e) => e.type === 'unsupported');
    expect(uns).toHaveLength(1);
    const reason = (uns[0] as { reason: string }).reason;
    expect(reason).toContain('SDK 28');
    expect(reason).not.toContain('MIUI');
  });

  it.each([
    ['unknown（证据不足）', UNKNOWN],
    ['supported（A13）', A13],
    ['null（探测失败）', null],
  ])('能力=%s ⇒ 现行采集路径逐字节不变（fail-open）', async (_name, c) => {
    const { f } = await armWith(c);
    expect(f.inserted).toHaveLength(1);
    expect(f.sessions).toHaveLength(1);
    expect(f.events.filter((e) => e.type === 'unsupported')).toHaveLength(0);
  });

  it('端口缺席 ⇒ 闸整体旁路（makeFake 默认形态，与既有全部用例同路径）', async () => {
    const f = makeFake();
    expect(f.deps.deviceCapabilities).toBeUndefined();
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.RINGING);
    expect(f.inserted).toHaveLength(1);
  });

  /* ---------- 评审轮 P1：能力闸第一个 await 的窗口竞态（防僵尸 capturing） ---------- */

  /**
   * P1-1：能力闸 await（≤2s）期间观测到 IDLE ⇒ 纪元作废，放弃起录。
   * 闸 parked 后即便回授 supported 快照（A13 正常会插行起录）也不得续跑——
   * 否则通话已结束还插 capturing 行，st===prev 每拍 noop、永不 finalize（僵尸行）。
   */
  it('评审轮 P1：能力闸 await 期间 onCallState(IDLE) ⇒ 放弃起录（零插行零会话，防僵尸 capturing）', async () => {
    let resolveGate: ((c: DeviceCapabilities | null) => void) | null = null;
    const f = makeFake({
      deviceCapabilities: () => new Promise<DeviceCapabilities | null>((r) => { resolveGate = r; }),
    });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    const armP = svc.onCallState('A', CALL_STATE.RINGING);
    expect(resolveGate).not.toBeNull(); // 证明确实停在闸内第一个 await
    await svc.onCallState('A', CALL_STATE.IDLE); // await 窗口内通话结束 ⇒ 纪元 +1
    resolveGate!(A13); // 回授「支持直采」快照也必须被作废（不是靠能力拦下）
    await armP;
    expect(f.inserted).toHaveLength(0);
    expect(f.sessions).toHaveLength(0);
    expect(f.events.some((e) => e.type === 'capturing')).toBe(false);
    expect(f.events.filter((e) => e.type === 'capture-failed')).toHaveLength(0);
    expect(f.events.filter((e) => e.type === 'unsupported')).toHaveLength(0);
  });

  /**
   * P1-2：能力闸 await 期间 shutdown ⇒ disposed 复核作废，同样不得插行/起会话。
   */
  it('评审轮 P1：能力闸 await 期间 shutdown ⇒ 放弃起录（disposed 复核作废）', async () => {
    let resolveGate: ((c: DeviceCapabilities | null) => void) | null = null;
    const f = makeFake({
      deviceCapabilities: () => new Promise<DeviceCapabilities | null>((r) => { resolveGate = r; }),
    });
    const svc = new CallAudioService(f.deps);
    await svc.boot();
    svc.trackDevice('A');
    const armP = svc.onCallState('A', CALL_STATE.RINGING);
    expect(resolveGate).not.toBeNull();
    await svc.shutdown(); // await 窗口内服务退出
    resolveGate!(A13);
    await armP;
    expect(f.inserted).toHaveLength(0);
    expect(f.sessions).toHaveLength(0);
    expect(f.events.some((e) => e.type === 'capturing')).toBe(false);
  });
});
