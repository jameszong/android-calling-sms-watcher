/**
 * D7-6 USB 断连重连自动重启采集 —— 服务层集成（假依赖，**零设备零网络**）。
 *
 * 复刻 id=21 事故的修复现场：通话中途设备从总线消失 → 250ms 轮询标盲（不冷启）→
 * 设备回线且通话仍在 → 定格当前段并重启新一路 → 挂断时拼接出**单一主档**。
 * 断言硬纪律：
 *  - 禁伪造静音：主档音频秒＝Σ 段音频秒，gap 只进 gapSec 账、不进音频不进偏移；
 *  - 段文件定格后不被改写（消费式 rename）；
 *  - 未重启过的录音 integrity 键集与 D7-6 之前一致（回归零伤害）；
 *  - 失败不无限循环：额度封顶。
 */
import { describe, it, expect } from 'vitest';
import { encodeWav, parseWav } from '../src/callAudio/wavUtil.js';
import {
  CALL_STATE,
  CallAudioService,
  isPlayable,
  RESTART_MAX_ATTEMPTS,
  RESTART_MIN_INTERVAL_MS,
  type CallAudioDbPort,
  type CallAudioDeps,
  type CallAudioEvent,
  type CallState,
} from '../src/callAudio/callAudioService.js';
import type { CaptureSession } from '../src/callAudio/scrcpyRunner.js';
import type { CallAudioSettings, CallRecordingRow, CallRecordingIntegrity } from '../src/db/types.js';
import crypto from 'node:crypto';

/** 48k 立体声双音高（与 callAudioService.test 的 separable 形态同类，独立拷贝避免测试互依） */
function segWav(seconds: number, hz: number): Buffer {
  const n = Math.round(seconds * 48000);
  const s = new Int16Array(n * 2);
  for (let i = 0; i < n; i++) {
    s[i * 2] = Math.round(Math.sin((2 * Math.PI * hz * i) / 48000) * 5200);
    s[i * 2 + 1] = Math.round(Math.sin((2 * Math.PI * hz * 2 * i) / 48000) * 8600);
  }
  return encodeWav(s, 48000, 2);
}

interface ROpts {
  /** 每次 tick 的 readCallState 序列（超出后重复最后一个；-1＝adb 不可达） */
  states: CallState[];
  /** 自第 N 次 startCapture 起一律抛错（模拟重启起不来；1＝首采也失败） */
  failFromCapture?: number;
  /** stopCapture 回报 exitedEarly（叫停前进程已没了——断连现场的常态） */
  exitedEarly?: boolean;
  settings?: Partial<CallAudioSettings>;
  /** 第 k 路 capture 的产物（null＝不落文件） */
  legWav?: (k: number) => Buffer | null;
  /** F-7 假 fs：命中即抛（模拟 Windows 瞬时锁/AV/盘满的写盘失败） */
  failWrite?: (p: string) => boolean;
}

function makeR(o: ROpts) {
  const files = new Map<string, Buffer>();
  const rows = new Map<number, CallRecordingRow>();
  const patches: Array<{ id: number; patch: Record<string, unknown> }> = [];
  const events: CallAudioEvent[] = [];
  const timers: Array<{ ms: number; run: () => void }> = [];
  const enqueued: number[] = [];
  const sessions: Array<{ outPath: string; pid: number; source: string }> = [];
  const alive = new Set<number>();
  /** 会话日志假 fd 表（任务 I：open/write/close；用于钉 finalsize 收口不泄漏） */
  const fds = new Map<number, string>();
  let nextFd = 0;
  const clock = { ms: 1_700_000_000_000 };
  let nextId = 100;
  let nextPid = 4000;
  let captureN = 0;
  let stateI = 0;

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
        // 生产语义（callRecordingService.insertCapturing）：采集中 raw_path 列＝当前活段 tmp
        raw_path: input.tmp_path ?? input.raw_path ?? null,
        number: null,
        direction: input.direction ?? null,
        call_id: null,
        asr_attempts: 0,
        audio_source: input.audio_source ?? null,
        integrity_json: input.integrity ? JSON.stringify(input.integrity) : null,
      } as unknown as CallRecordingRow);
      return id;
    },
    finalizeRecording: (id, patch) => {
      patches.push({ id, patch });
      const cur = rows.get(id);
      if (!cur) return;
      const merged: Record<string, unknown> = { ...cur };
      for (const [k, v] of Object.entries(patch)) {
        if (k === 'integrity' || k === 'truncated') continue;
        if (v !== undefined && v !== null) merged[k] = v; // COALESCE 语义
      }
      if (patch.truncated !== undefined) merged.truncated = patch.truncated ? 1 : 0;
      if (patch.integrity) {
        const base = JSON.parse((cur.integrity_json as string | null) ?? '{}') as Record<string, unknown>;
        // 与生产 mergeIntegrity 同式：stringify({...base,...patch}) —— undefined 值被丢弃＝清键
        merged.integrity_json = JSON.stringify({ ...base, ...(patch.integrity as object) });
      }
      rows.set(id, merged as unknown as CallRecordingRow);
    },
    getCallRecording: (id) => rows.get(id) ?? null,
    markAbortedOnBoot: () => ({ markedAborted: aborted.length, ids: aborted.map((r) => r.id) }),
    listAbortedForRepair: () => aborted,
    findCallIdNear: () => null,
    linkedCallIds: () => [],
    getCallSnapshot: () => null,
    listUnlinkedForDevice: () => [],
    clearCallLink: () => false,
    patchRecordingNumber: () => false,
    renameRecording: () => undefined,
    purgeExpiredRaw: () => ({ deletedFiles: 0, freedBytes: 0 }),
  };
  const aborted: Array<{ id: number; raw_path: string | null; device_serial: string; call_start_ms: number }> = [];

  const deps: CallAudioDeps = {
    loadSettings: () => ({
      enabled: true,
      source: 'voice-call',
      dir: 'D:/录音',
      rawKeepDays: 7,
      asrEnabled: true,
      asrConsentAt: '2026-09-11',
      asrProvider: 'mimo',
      asrApiKey: 'sk-x',
      ...(o.settings ?? {}),
    } as CallAudioSettings),
    readCallState: async () => {
      const s = o.states[Math.min(stateI, o.states.length - 1)];
      stateI++;
      return s;
    },
    deviceInfo: () => ({ name: '手机A', ownNumber: '13800000000', simSlot: 0 }),
    resolveExe: () => ({ exe: 'D:/scrcpy/scrcpy.exe', source: 'repo', tried: [] }),
    isChildAlive: (pid) => alive.has(pid),
    startCapture: async (input) => {
      captureN++;
      if (o.failFromCapture !== undefined && captureN >= o.failFromCapture) {
        throw new Error(`起录失败#${captureN}`);
      }
      const pid = ++nextPid;
      alive.add(pid);
      const s: CaptureSession = {
        serial: input.serial, scid: 'abcd1234', pid, outPath: input.outPath,
        source: input.source, kind: 'capture', startedAt: clock.ms,
        conflictSuspect: false, foreignDeviceServers: [], foreignDevicePids: [],
        deviceScid: 's', devicePids: [], externalPcPids: [],
      };
      sessions.push({ outPath: input.outPath, pid, source: input.source });
      const wav = (o.legWav ?? ((k: number) => segWav(4 + k, 300)))(captureN);
      if (wav) files.set(input.outPath, wav);
      return s;
    },
    stopCapture: async (session) => {
      alive.delete(session.pid);
      return { graceful: true, killedDevicePids: [], untouchedDevicePids: [], exitedEarly: o.exitedEarly || undefined };
    },
    fs: {
      readFile: (p) => {
        const b = files.get(p);
        if (!b) throw new Error(`ENOENT ${p}`);
        return b;
      },
      writeFile: (p, b) => {
        if (o.failWrite?.(p)) throw new Error(`EBUSY 写盘失败 ${p}`);
        files.set(p, b);
      },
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
      // 任务 I：会话日志改为保持 fd（open/write/close），假件同语义
      openAppend: (p) => {
        const fd = 8000 + nextFd++;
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
      start: () => ({ requeued: 0 }),
      stop: () => undefined,
      processingId: null,
    },
    now: () => clock.ms,
    setTimer: (ms, run) => {
      timers.push({ ms, run });
      return () => undefined;
    },
    log: () => undefined,
    emit: (ev) => events.push(ev),
    pollMs: 250,
  };

  const svc = new CallAudioService(deps);
  const tickOnce = async (): Promise<void> => {
    // 既有先例（callAudioService.test.ts ⑩-0A）：直接 await 私有 tick，免真实计时器竞态
    await svc['tick']();
  };
  return {
    svc, deps, files, rows, patches, events, enqueued, sessions, alive, clock, tickOnce, aborted, fds,
    rowIntegrity: (id: number): CallRecordingIntegrity =>
      JSON.parse((rows.get(id)?.integrity_json as string | null) ?? '{}') as CallRecordingIntegrity,
    /** 本通话路径族（段 1 占既有基名；段 N 带 .segN 中缀） */
    pathsOf: () => {
      const tmp1 = sessions[0].outPath;
      const base = tmp1.replace(/\.capturing\.wav$/, '');
      return {
        tmp1,
        raw1: `${base}.raw.wav`,
        master: `${base}.wav`,
        tmp: (n: number) => (n === 1 ? tmp1 : `${base}.seg${n}.capturing.wav`),
        raw: (n: number) => (n === 1 ? `${base}.raw.wav` : `${base}.seg${n}.raw.wav`),
        micRaw: (n: number) => (n === 1 ? `${base}.mic.raw.wav` : `${base}.mic.seg${n}.raw.wav`),
        micMaster: `${base}_我方MIC.wav`,
      };
    },
    sessionLogLines: (): Array<Record<string, unknown>> => {
      const key = [...files.keys()].find((k) => k.includes('采集日志'));
      if (!key) return [];
      return (files.get(key) as Buffer).toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
    },
    /** 会话日志**原文**（零 PII 双钉用；不解析、直接扫磁盘落盘文本） */
    sessionLogText: (): string => {
      const key = [...files.keys()].find((k) => k.includes('采集日志'));
      return key ? (files.get(key) as Buffer).toString('utf8') : '';
    },
  };
}

describe('D7-6 重启→拼接主链路（事故 id=21 复刻）', () => {
  it('盲→回线重启→挂断拼接：单一主档、零伪造静音、段文件不被改写', async () => {
    const f = makeR({
      states: [CALL_STATE.OFFHOOK, -1, CALL_STATE.OFFHOOK],
      // 段 1＝1.2s 48k立体声、段 2＝0.8s（够短让拼接分析在测试超时内完成，仍跨 MIN_RECORDING_BYTES）
      legWav: (k) => (k === 1 ? segWav(1.2, 300) : k === 2 ? segWav(0.8, 300) : null),
    });
    f.svc.trackDevice('A');
    await f.svc.boot();

    await f.tickOnce(); // 接通起录（段 1）
    expect(f.sessions).toHaveLength(1);
    const P = f.pathsOf();
    const seg1Original = f.files.get(P.tmp1) as Buffer;

    f.clock.ms += 2000;
    await f.tickOnce(); // st=-1 → mark-blind：只标记，不定格不冷启
    expect(f.events.some((e) => e.type === 'capture-blind' && e.reason === 'device-lost')).toBe(true);
    expect(f.files.has(P.raw1)).toBe(false);
    expect(f.sessions).toHaveLength(1);

    f.clock.ms += 3000;
    await f.tickOnce(); // 回线且通话在 → 定格段 1、起段 2
    expect(f.files.has(P.raw1)).toBe(true);
    // 基线 2：定格件字节级＝采集原件（规范头，之后无人再写它）
    expect(f.files.get(P.raw1)).toEqual(seg1Original);
    expect(f.sessions).toHaveLength(2);
    expect(f.events.some((e) => e.type === 'capture-restart' && e.ok === true && e.segment === 2)).toBe(true);
    // 崩溃存活：段账＋活段指针在 restart-ok 那刻即持久化
    const cp = f.patches.at(-1)!;
    expect((cp.patch.integrity as { segments: unknown[] }).segments).toHaveLength(1);
    expect(cp.patch.raw_path).toBe(P.tmp(2));

    f.clock.ms += 4000;
    await f.svc.onCallState('A', 0); // 挂断封存

    const ig = f.rowIntegrity(100);
    expect(ig.splice).toBe(true);
    expect(ig.segments).toHaveLength(2);
    expect(ig.gapSec).toBe(3); // 盲区＝(T+5000 首包) − (T+2000 变盲) = 3.0s，gap 不进音频
    expect(ig.segments![0].index).toBe(1);
    expect(ig.segments![0].endReason).toBe('device-lost');
    expect(ig.segments![0].offsetSec).toBe(0);
    expect(ig.segments![1].index).toBe(2);
    expect(ig.segments![1].endReason).toBe('call-end');
    // 基线 1/6：偏移＝前段音频累计（gap 不进入），主档总时长≈两段之和、不含 gap
    expect(ig.segments![1].offsetSec).toBe(ig.segments![0].packetSec);
    expect(typeof ig.segments![0].voicedSec).toBe('number');
    const expectedAudio = ig.segments![0].packetSec + ig.segments![1].packetSec;
    const mi = parseWav(f.files.get(P.master) as Buffer);
    expect(Math.abs(mi.durationSec - expectedAudio)).toBeLessThan(0.1);
    expect(expectedAudio).toBeLessThan(3); // 2.0s 音频 ≪ 9s 墙钟 → 证明 gap（7s）没被伪造成静音塞进文件
    // 播放门禁：还是那条 master_path 走既有 isPlayable（零新谓词）
    expect(isPlayable(f.rows.get(100) as never)).toBe(true);
    // 段文件留存可查（诊断区数据源），活段 tmp 消费出局
    expect(f.files.has(P.raw(2))).toBe(true);
    expect(f.files.has(P.tmp(2))).toBe(false);
    const fin = f.events.filter((e) => e.type === 'finalized').at(-1);
    expect(fin).toMatchObject({ splice: true, segmentCount: 2, gapSec: 3 });
    expect(f.enqueued).toEqual([100]); // ASR 送拼接主档（等价性论证在交付报告）
    // 会话日志链完整（D7-5 兜底：重启事件全落盘）
    const types = f.sessionLogLines().map((l) => l.type);
    for (const want of ['capture-blind', 'restart-attempt', 'segment-sealed', 'restart-ok']) {
      expect(types).toContain(want);
    }
    // 零 PII 双钉（D7-5 callAudioService.test 同范式）：重启/定格事件全新增后，
    // 会话日志**原文**仍不得含本机号码或设备名（路径不入日志、serial 允许、其余经 sanitize）
    const logText = f.sessionLogText();
    expect(logText.length).toBeGreaterThan(0); // 非空才有意义
    expect(logText).not.toContain('13800000000'); // ownNumber
    expect(logText).not.toContain('手机A'); // 设备名（目录含它，但日志内容不含）
  });

  it('盲区中等来挂断：不重启，既有封存链原样（integrity 不长新键）', async () => {
    const f = makeR({ states: [CALL_STATE.OFFHOOK, -1], exitedEarly: true, legWav: () => segWav(5, 300) });
    f.svc.trackDevice('A');
    await f.svc.boot();
    await f.tickOnce();
    f.clock.ms += 1000;
    await f.tickOnce(); // mark-blind
    await f.svc.onCallState('A', 0); // 挂断（设备可能还没回来）
    const ig = f.rowIntegrity(100);
    expect(ig.segments).toBeUndefined();
    expect(ig.splice).toBeUndefined();
    expect(ig.gapSec).toBeUndefined();
    // 「采集器半路死了」不许静默：既有旗标照常
    expect(ig.collectorDiedEarly).toBe(true);
    expect(f.patches.some((p) => p.patch.truncated === true)).toBe(true);
    expect(f.sessions).toHaveLength(1); // 从未重启
  });

  it('adb 瞬断虚惊（采集器还活着）：标盲→撤销，零冷启动零定格', async () => {
    const f = makeR({ states: [CALL_STATE.OFFHOOK, -1, CALL_STATE.OFFHOOK, CALL_STATE.OFFHOOK] });
    f.svc.trackDevice('A');
    await f.svc.boot();
    await f.tickOnce();
    await f.tickOnce(); // mark-blind（child 仍活）
    await f.tickOnce(); // 回线且 child 活 → clear-blind
    expect(f.events.some((e) => e.type === 'capture-restart')).toBe(false);
    expect(f.sessions).toHaveLength(1);
    await f.svc.onCallState('A', 0);
    expect(f.rowIntegrity(100).segments).toBeUndefined();
    expect(f.sessionLogLines().map((l) => l.type)).toContain('blind-cleared');
  });

  it('重启反复失败：额度封顶 give-up，事件与日志只落应有次数（禁无限循环）', async () => {
    const f = makeR({
      states: [CALL_STATE.OFFHOOK, -1, CALL_STATE.OFFHOOK],
      failFromCapture: 2, // 首采 OK，其后全失败
      legWav: () => segWav(1.2, 300),
    });
    f.svc.trackDevice('A');
    await f.svc.boot();
    await f.tickOnce(); // arm
    f.clock.ms += 1000;
    await f.tickOnce(); // mark-blind
    // 每拍推进 ≥ RESTART_MIN_INTERVAL：退避下限只是把三次立即失败尝试拉开到不同拍，
    // 不改变「反复失败到封顶 then give-up」的结论（GAP_CONFIRM 也一并满足）
    for (let k = 0; k < RESTART_MAX_ATTEMPTS + 2; k++) {
      f.clock.ms += RESTART_MIN_INTERVAL_MS;
      await f.tickOnce();
    }
    const fails = f.events.filter((e) => e.type === 'capture-restart' && !e.ok);
    expect(fails).toHaveLength(RESTART_MAX_ATTEMPTS);
    const logTypes = f.sessionLogLines().map((l) => l.type);
    expect(logTypes.filter((t) => t === 'restart-given-up')).toHaveLength(1);
    expect(logTypes.filter((t) => t === 'restart-attempt')).toHaveLength(RESTART_MAX_ATTEMPTS);
    // F-3 退避钉：连续两次 restart-attempt 的 ts 间隔 ≥ RESTART_MIN_INTERVAL_MS
    // （立即失败形态被显式拉开，不再 ~750ms 烧光额度）
    const attemptTs = f.sessionLogLines().filter((l) => l.type === 'restart-attempt').map((l) => l.ts as number);
    expect(attemptTs.length).toBeGreaterThanOrEqual(2);
    for (let k = 1; k < attemptTs.length; k++) {
      expect(attemptTs[k] - attemptTs[k - 1]).toBeGreaterThanOrEqual(RESTART_MIN_INTERVAL_MS);
    }
    // F-5 后端钉：额度用尽且仍在盲区 ⇒ getState().active[].giveUp 为真（渲染层据此把盲区文案
    // 收敛为「额度已用尽、不再重试」）；该判定是既有两字段的纯派生，planCollectorWatch 零改动
    const live = f.svc.getState().active;
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ blind: true, restartAttempts: RESTART_MAX_ATTEMPTS, giveUp: true });
    // 挂断：段 1 已定格在盘 → 行仍按已有段封存（不伪装成功也不吞掉证据）
    await f.svc.onCallState('A', 0);
    const row = f.rows.get(100)!;
    expect(row.status).toBe('finalized');
    const ig = f.rowIntegrity(100);
    expect(ig.splice).toBeUndefined(); // 只有 1 段有效产物＝谈不上拼接
    expect(ig.segments).toBeUndefined(); // 在途半成品账被显式清掉
    expect(ig.collectorDiedEarly).toBe(true);
  });

  it('F-5 giveUp 派生：正常在采 / 盲区但额度未尽一律 false（不谎报额度用尽）', async () => {
    // (a) 正常单路在采：非盲、额度未动 ⇒ giveUp=false（并入既有「正常单路不上徽标」的语义）
    const a = makeR({ states: [CALL_STATE.OFFHOOK] });
    a.svc.trackDevice('A');
    await a.svc.boot();
    await a.tickOnce();
    expect(a.svc.getState().active).toHaveLength(1);
    expect(a.svc.getState().active[0]).toMatchObject({ blind: false, restartAttempts: 0, giveUp: false });
    await a.svc.onCallState('A', 0);

    // (b) 变盲但一次重启都还没发起（设备只是刚走开）⇒ giveUp=false：
    //     此时仍该如实承诺「等待设备重连」，不许因「当下盲着」就谎报额度用尽
    const b = makeR({ states: [CALL_STATE.OFFHOOK, -1] });
    b.svc.trackDevice('A');
    await b.svc.boot();
    await b.tickOnce();
    b.clock.ms += 1000;
    await b.tickOnce(); // mark-blind（只标记，尚未重启）
    expect(b.svc.getState().active[0]).toMatchObject({ blind: true, restartAttempts: 0, giveUp: false });
    await b.svc.onCallState('A', 0);
  });

  it('mic-fallback：重启只复活主路，MIC 路定格入账（限制口径钉死）', async () => {
    const f = makeR({
      states: [CALL_STATE.OFFHOOK, -1, CALL_STATE.OFFHOOK],
      settings: { uplinkMode: 'mic-fallback' },
      // capture 顺序：1=主路段1，2=mic 路（armLocked 里主路先起）…3=重启主路段 2
      legWav: (k) => (k === 1 ? segWav(1.2, 300) : k === 2 ? segWav(1.0, 200) : k === 3 ? segWav(0.8, 300) : null),
    });
    f.svc.trackDevice('A');
    await f.svc.boot();
    await f.tickOnce();
    expect(f.sessions.filter((s) => s.source === 'mic')).toHaveLength(1);
    await f.tickOnce(); // mark-blind
    f.clock.ms += 2000;
    await f.tickOnce(); // restart：mic 一起定格、不复活
    const P = f.pathsOf();
    expect(f.files.has(P.micRaw(1))).toBe(true);
    expect(f.sessions.filter((s) => s.source === 'mic')).toHaveLength(1); // 没起第二路 mic
    await f.svc.onCallState('A', 0);
    const ig = f.rowIntegrity(100);
    expect(ig.splice).toBe(true);
    expect(ig.segments).toHaveLength(2); // 账本只记主路（mic 不入 segments）
    expect(ig.micFilePath).toBeTruthy();
    expect(f.files.has(P.micMaster)).toBe(true); // mic 段 1 照常出独立主档
    expect(f.files.has(P.micRaw(1))).toBe(false); // 转档后临时 raw 出局（与单段行为一致）
  });

  it('全段颗粒无收：failed 但盲区账入库（不假装成功，也不丢断连事实）', async () => {
    const f = makeR({
      states: [CALL_STATE.OFFHOOK, -1, CALL_STATE.OFFHOOK],
      // 首采 10 字节（< MIN_RECORDING_BYTES）：定格成 rawPath=null 的诚实账行
      legWav: () => Buffer.alloc(10),
    });
    f.svc.trackDevice('A');
    await f.svc.boot();
    await f.tickOnce();
    await f.tickOnce();
    f.clock.ms += 1000;
    await f.tickOnce(); // restart 起段 2（也是 10 字节）
    await f.svc.onCallState('A', 0);
    const row = f.rows.get(100)!;
    expect(row.status).toBe('failed');
    const ig = f.rowIntegrity(100);
    expect(ig.segments).toHaveLength(2);
    expect(ig.segments!.every((s) => s.rawPath === null && s.packetSec === 0)).toBe(true);
    expect((ig.error ?? '').length).toBeGreaterThan(0);
  });
});

describe('D7-6 定格失败分类（F-7 证据保全红线：解析失败可弃 / 写失败留现场）', () => {
  /** 段 1 定格件的落点（唯一不带 .segN 中缀的 .raw.wav）＝只命中段 1 的写盘失败选择器 */
  const isSeg1Raw = (p: string): boolean => p.endsWith('.raw.wav') && !p.includes('.seg');

  /** 跑一次「段 1 定格失败 → 回线重启 → 起段 2」，返回现场（legWav/failWrite 可覆写） */
  async function runSeal(over: Partial<ROpts>) {
    const f = makeR({
      states: [CALL_STATE.OFFHOOK, -1, CALL_STATE.OFFHOOK],
      legWav: (k) => (k === 1 ? segWav(1.2, 300) : k === 2 ? segWav(0.8, 300) : null),
      ...over,
    });
    f.svc.trackDevice('A');
    await f.svc.boot();
    await f.tickOnce();   // 起段 1（tmp1 落 1.2s）
    f.clock.ms += 2000;
    await f.tickOnce();   // st=-1 → mark-blind
    f.clock.ms += 3000;
    await f.tickOnce();   // 回线 + 通话在 → 定格段 1（失败分类在此生效）+ 起段 2
    return f;
  }

  it('写盘失败：tmp 保留作现场、账目 rawPath=null/packetSec=0、error 事件可见', async () => {
    const f = await runSeal({ failWrite: isSeg1Raw });
    const P = f.pathsOf();
    // ①现场保留（证据保全红线）：写不出去的字节一个都不销毁
    expect(f.files.has(P.tmp1)).toBe(true);
    expect(f.files.has(P.raw1)).toBe(false);
    // 可见性：error 事件 where='seal-write' + segment-sealed 诚实记 bytes=0/packetSec=0
    expect(f.sessionLogLines().some((l) => l.type === 'error' && l.where === 'seal-write')).toBe(true);
    expect(f.sessionLogLines().find((l) => l.type === 'segment-sealed' && l.index === 1))
      .toMatchObject({ packetSec: 0, bytes: 0 });
    // 新事件 message 必须过 sanitizeRunnerLine：写失败原文含完整路径（带设备名目录），
    // 零 PII 红线下日志**原文**不得出现设备名（路径整体被换成 [path]）
    expect(f.sessionLogText()).not.toContain('手机A');
    // 终封：账目形状与「解析失败」同形；证据 tmp 仍在盘上（finalize 不删他人现场）
    await f.svc.onCallState('A', 0);
    const ig = f.rowIntegrity(100);
    expect(ig.segments).toHaveLength(2);
    expect(ig.segments![0]).toMatchObject({ index: 1, rawPath: null, packetSec: 0 });
    expect(f.files.has(P.tmp1)).toBe(true);
  });

  it('写失败段不吃偏移：下一段 offsetSec 不含该段音频（时间轴不谎报）', async () => {
    const f = await runSeal({ failWrite: isSeg1Raw });
    await f.svc.onCallState('A', 0);
    const ig = f.rowIntegrity(100);
    // ③ 写失败段的 packetSec=0 ⇒ 段 2 offsetSec 仍为 0。若失败行带真实 packetSec，
    //    段 2 偏移就会指向**不在主档里**的音频（该段 rawPath=null 不进拼接件）＝时轴谎报
    expect(ig.segments![0].packetSec).toBe(0);
    expect(ig.segments![1].offsetSec).toBe(0);
    expect(ig.segments![1].packetSec).toBeGreaterThan(0);
    // 主档只由唯一有效段（段 2）拼出，时长与段 2 音频秒一致（不含失败段）
    const mi = parseWav(f.files.get(f.pathsOf().master) as Buffer);
    expect(Math.abs(mi.durationSec - ig.segments![1].packetSec)).toBeLessThan(0.1);
  });

  it('解析垃圾（非 RIFF/够长）：判无产物、tmp 被删（既有行为回归钉）', async () => {
    const f = await runSeal({ legWav: (k) => (k === 1 ? Buffer.alloc(4096) : k === 2 ? segWav(0.8, 300) : null) });
    const P = f.pathsOf();
    expect(f.files.has(P.raw1)).toBe(false);
    expect(f.files.has(P.tmp1)).toBe(false); // 解析不出音频＝该段确无价值 ⇒ 可弃，tmp 必须删
    expect(f.sessionLogLines().some((l) => l.type === 'error' && l.where === 'seal-write')).toBe(false);
  });
});

describe('D7-6 启动恢复（崩溃在拼接行上）', () => {
  it('在途段账已持久化 + 活段在盘：boot 拼接恢复升级为可播，缺账时间戳不猜', async () => {
    const f = makeR({ states: [CALL_STATE.OFFHOOK], legWav: () => segWav(3, 300) });
    f.svc.trackDevice('A');
    await f.svc.boot();
    await f.tickOnce(); // 先正常首采一次，只为拿到**真实路径族**（与生产同源命名）
    const P = f.pathsOf();

    // 摆“上次进程崩溃现场”：capturing 行 + restart-ok 已持久化的段 1 账 + 段 1 定格件 + 段 2 在途 tmp
    const seg1 = segWav(1.2, 300);
    const seg2 = segWav(0.8, 300);
    f.files.set(P.raw1, seg1);
    f.files.set(P.tmp(2), seg2);
    f.rows.set(100, {
      ...(f.rows.get(100) as CallRecordingRow),
      status: 'capturing',
      master_path: null,
      raw_path: P.tmp(2),
      integrity_json: JSON.stringify({
        conflictSuspect: false,
        segments: [{
          index: 1, rawPath: P.raw1, wallSec: 1.2, packetSec: 1.2,
          endReason: 'device-lost', legStartMs: f.clock.ms, endWallMs: f.clock.ms + 1200, bytes: seg1.length,
        }],
      }),
    } as unknown as CallRecordingRow);

    // 模拟进程重启：新实例 + boot（旧实例不再被 tick，无需 shutdown——行状态上面已整行覆写）
    const svc2 = new CallAudioService(f.deps);
    f.aborted.push({ id: 100, raw_path: P.tmp(2), device_serial: 'A', call_start_ms: f.clock.ms });
    // 旧实例的会话日志句柄仍开着（那是活会话，合法持有）。这里只钉 boot-repair 不新增常开句柄。
    const fdsBeforeBoot = f.fds.size;
    const res = await svc2.boot();
    expect(res.repairedOnBoot).toBe(1);

    const row = f.rows.get(100)!;
    expect(row.status).toBe('finalized');
    const ig = f.rowIntegrity(100);
    expect(ig.splice).toBe(true);
    expect(ig.segments).toHaveLength(2);
    expect(ig.segments![0]).toMatchObject({ index: 1, packetSec: 1.2, offsetSec: 0 });
    // 在途段实测出的 packetSec 由 repair 现场计算（≈0.8），offset 累加已定格段
    expect(ig.segments![1].index).toBe(2);
    expect(ig.segments![1].endReason).toBe('boot-repair');
    expect(ig.segments![1].offsetSec).toBeCloseTo(1.2, 1);
    // 在途 boot 行没有 legStartMs——**该对 gap 记 0（缺侧不猜）**，但拼接事实与截断旗必须为真
    expect(ig.gapSec).toBe(0);
    expect(ig.collectorDiedEarly).toBe(true);
    expect((row as unknown as { truncated: 1 | 0 }).truncated).toBe(1);
    expect(isPlayable(row as never)).toBe(true);
    // 恢复件在盘：单一主档（≈2.0s，两段之和，不含崩溃前那 1.2s 墙钟之外）+ 两段原始件都在
    const mi = parseWav(f.files.get(P.master) as Buffer);
    expect(Math.abs(mi.durationSec - 2.0)).toBeLessThan(0.1);
    expect(f.files.has(P.raw(2))).toBe(true);
    expect(f.enqueued).toContain(100);
    expect(f.sessionLogLines().map((l) => l.type)).toContain('boot-repair');
    // 任务 I 钉：boot-repair 是**一次性写入**（写完即关），不得新增常开句柄
    expect(f.fds.size).toBe(fdsBeforeBoot);
  });
});
