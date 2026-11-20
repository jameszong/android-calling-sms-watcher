/**
 * 音频源单源裁决 · 集成面（2026-11-20）：
 *  - MiuiImportService.scheduleScanPlan(serial, opts)：每档触发前用注入的
 *    shouldUseFileSource(serial, force) 判定，false ⇒ 跳过该档（零 adb）；
 *    force=true 透传给判定；同 serial 重排语义不变。
 *  - CallAudioService：能力闸拦截 ⇒ requestFileFallback('unsupported')；
 *    直采 far 路失败 ⇒ requestFileFallback('failed')；成功 ⇒ 不回调；
 *    回调抛错吞掉记日志，不影响失败行落库。
 *  - _callAudioCapabilityBlocked 拿到 caps 后缓存快照（lastCapabilities）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getAppPath: () => '/fake/app', getPath: () => '/tmp/fake-userdata' } }));

import { CALL_STATE, CallAudioService, type CallAudioDeps, type CallAudioEvent } from '../../src/callAudio/callAudioService';
import { MiuiImportService, type MiuiImportDeps } from '../../src/callAudio/miuiImportService';
import type { CaptureSession } from '../../src/callAudio/scrcpyRunner';
import type { CapabilityState, DeviceCapabilities } from '../../src/deviceCompat';
import type { CallRecordingRow } from '../../src/db/types';

const capItem = (state: CapabilityState) => ({ state, reason: `r-${state}`, checkedAt: 1 });
function capsOf(callAudio: CapabilityState, miui: CapabilityState): DeviceCapabilities {
  return {
    serial: 'S', sdk: 29, release: '9', model: 'Mi Note 3',
    smsHistory: capItem('unknown'), callLogHistory: capItem('unknown'), mmsHistory: capItem('unknown'),
    callAudio: capItem(callAudio), miuiRecordingImport: capItem(miui),
    helper: {
      state: 'unknown', available: false, installed: false, providerOk: false,
      smsMaxId: null, smsCount: null, callMaxId: null, callCount: null, reason: '', checkedAt: 1,
    },
    checkedAt: 1,
  };
}

/* ---------- MiuiImportService plan 门控 ---------- */

function makeMiuiDeps(over: Partial<MiuiImportDeps> = {}) {
  const timers: Array<{ ms: number; run: () => void; cancelled: boolean }> = [];
  const logs: string[] = [];
  let runAdbCalls = 0;
  const deps: MiuiImportDeps = {
    runAdb: async (_s, args) => {
      runAdbCalls++;
      if (args[1] === 'ls') return { ok: true, output: '' };
      return { ok: false, output: 'stat: No such file or directory' };
    },
    pull: async () => ({ ok: false, error: 'never' }),
    readFile: async () => { throw new Error('never'); },
    exists: () => false,
    mkdir: () => undefined,
    rmQuiet: () => undefined,
    importRoot: () => 'C:/rec/miui-import',
    isEnabled: () => true,
    listImportedKeys: () => new Set<string>(),
    findExistingIdBySha: () => null,
    insert: () => 1,
    findCallId: () => null,
    sha256: (b) => crypto.createHash('sha256').update(b).digest('hex'),
    deviceName: () => 'Mi Note 3',
    now: () => 1_700_000_000_000,
    nowIso: () => '2026-11-20T00:00:00.000Z',
    log: (m) => logs.push(m),
    setTimer: (ms, run) => {
      const slot = { ms, run, cancelled: false };
      timers.push(slot);
      return () => { slot.cancelled = true; };
    },
    ...over,
  };
  return {
    deps, timers, logs,
    get runAdbCalls() { return runAdbCalls; },
  };
}

describe('MiuiImportService.scheduleScanPlan 策略门控', () => {
  it('deps.shouldUseFileSource 返 false ⇒ 该档跳过（零 adb、零错误）', async () => {
    const h = makeMiuiDeps({ shouldUseFileSource: () => false });
    const svc = new MiuiImportService(h.deps);
    svc.scheduleScanPlan('S');
    expect(h.timers).toHaveLength(5);
    for (const t of h.timers) {
      t.run();
      await new Promise((r) => setImmediate(r));
    }
    expect(h.runAdbCalls).toBe(0);
  });

  it('返 true ⇒ 该档照常扫描（空目录也真发 adb）', async () => {
    const h = makeMiuiDeps({ shouldUseFileSource: () => true });
    const svc = new MiuiImportService(h.deps);
    svc.scheduleScanPlan('S');
    h.timers[0].run();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(h.runAdbCalls).toBeGreaterThan(0);
  });

  it('逐档独立判定：前 false 后 true，只在放行档发 adb', async () => {
    const verdicts = [false, true, false, true, true];
    const calls: Array<{ serial: string; force: boolean }> = [];
    let i = 0;
    const h = makeMiuiDeps({
      shouldUseFileSource: (serial, force) => { calls.push({ serial, force }); return verdicts[i++]; },
    });
    const svc = new MiuiImportService(h.deps);
    svc.scheduleScanPlan('S');
    for (const t of h.timers) {
      t.run();
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
    }
    expect(calls).toHaveLength(5);
    expect(calls.every((c) => c.serial === 'S' && c.force === false)).toBe(true);
    // 三档放行各发一次 ls（空目录即返，stat/pull 零发）
    expect(h.runAdbCalls).toBe(3);
  });

  it('scheduleScanPlan(serial, {force:true}) ⇒ force 逐档透传给判定', () => {
    const forces: boolean[] = [];
    const h = makeMiuiDeps({ shouldUseFileSource: (_s, f) => { forces.push(f); return false; } });
    const svc = new MiuiImportService(h.deps);
    svc.scheduleScanPlan('S', { force: true });
    for (const t of h.timers) t.run();
    expect(forces).toEqual([true, true, true, true, true]);
  });

  it('未注入 shouldUseFileSource ⇒ 逐档放行（向后兼容：与接策略前逐果等价）', async () => {
    const h = makeMiuiDeps();
    const svc = new MiuiImportService(h.deps);
    svc.scheduleScanPlan('S');
    h.timers[0].run();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(h.runAdbCalls).toBeGreaterThan(0);
  });

  it('判定抛错 ⇒ 该档跳过不抛（热路径纪律：scan 与判定都不能炸出栈）', async () => {
    const h = makeMiuiDeps({ shouldUseFileSource: () => { throw new Error('caps 爆炸'); } });
    const svc = new MiuiImportService(h.deps);
    svc.scheduleScanPlan('S');
    expect(() => h.timers[0].run()).not.toThrow();
    await new Promise((r) => setImmediate(r));
    expect(h.runAdbCalls).toBe(0);
  });
});

/* ---------- CallAudioService requestFileFallback ---------- */

function makeServiceDeps(over: Partial<CallAudioDeps> = {}) {
  const files = new Map<string, Buffer>();
  const rows = new Map<number, CallRecordingRow>();
  let nextId = 200;
  const events: CallAudioEvent[] = [];
  const patches: Array<{ id: number; patch: Record<string, unknown> }> = [];
  const fallbackCalls: Array<{ serial: string; reason: string }> = [];
  const logs: string[] = [];
  const deps: CallAudioDeps = {
    loadSettings: () => ({ enabled: true, source: 'voice-call', dir: 'D:/rec', rawKeepDays: 7 }),
    readCallState: async () => -1,
    deviceInfo: (serial) => ({ name: serial, ownNumber: null, simSlot: null }),
    resolveExe: () => ({ exe: 'D:/scrcpy/scrcpy.exe', source: 'repo', tried: [] }),
    startCapture: async (input) => ({
      serial: input.serial, scid: 'aa', pid: 7001, outPath: input.outPath, source: input.source,
      kind: 'capture', startedAt: 1, conflictSuspect: false, foreignDeviceServers: [],
      foreignDevicePids: [], deviceScid: 'aa', devicePids: [], externalPcPids: [],
    }),
    stopCapture: async () => ({ graceful: true, killedDevicePids: [], untouchedDevicePids: [] }),
    waitProducing: async () => true,
    fs: {
      readFile: (p) => files.get(p)!,
      writeFile: (p, b) => void files.set(p, b),
      exists: (p) => files.has(p),
      size: (p) => files.get(p)?.length ?? 0,
      rm: (p) => void files.delete(p),
      mkdir: () => undefined,
      rename: () => undefined,
      openAppend: () => 1,
      writeAppend: () => undefined,
      closeAppend: () => undefined,
    },
    sha256: (b) => crypto.createHash('sha256').update(b).digest('hex'),
    db: {
      insertCapturing: (input) => {
        const id = nextId++;
        rows.set(id, { id, device_serial: input.device_serial, call_start_ms: input.call_start_ms, status: 'capturing', keep_decision: null, master_path: null, raw_path: input.raw_path ?? null, tmp_path: input.tmp_path ?? null } as unknown as CallRecordingRow);
        return id;
      },
      finalizeRecording: (id, patch) => { patches.push({ id, patch }); const r = rows.get(id); if (r) rows.set(id, { ...r, ...patch } as CallRecordingRow); },
      getCallRecording: (id) => rows.get(id) ?? null,
      markAbortedOnBoot: () => ({ markedAborted: 0, ids: [] }),
      listAbortedForRepair: () => [],
      findCallIdNear: () => null,
      linkedCallIds: () => [],
      getCallSnapshot: () => null,
      listUnlinkedForDevice: () => [],
      clearCallLink: () => false,
      patchRecordingNumber: () => false,
      renameRecording: () => undefined,
      purgeExpiredRaw: () => ({ deletedFiles: 0, freedBytes: 0 }),
    },
    asr: { enqueue: () => undefined, enqueueNow: () => undefined, start: () => ({ requeued: 0 }), stop: () => undefined, processingId: null },
    now: () => 1_700_000_000_000,
    setTimer: () => () => undefined,
    log: (m) => logs.push(m),
    emit: (ev) => events.push(ev),
    pollMs: 60000,
    requestFileFallback: (serial, reason) => { fallbackCalls.push({ serial, reason }); },
    ...over,
  };
  return { deps, files, rows, events, patches, fallbackCalls, logs };
}

describe('CallAudioService 文件源回落回调', () => {
  it('能力闸拦截（callAudio unsupported）⇒ requestFileFallback(serial, unsupported)，零采集零行', async () => {
    const { deps, fallbackCalls, events } = makeServiceDeps({
      deviceCapabilities: async () => capsOf('unsupported', 'supported'),
    });
    const svc = new CallAudioService(deps);
    await svc.boot();
    svc.trackDevice('MI-A9');
    await svc.onCallState('MI-A9', CALL_STATE.OFFHOOK);
    expect(fallbackCalls).toEqual([{ serial: 'MI-A9', reason: 'unsupported' }]);
    expect(svc.getState().active).toHaveLength(0);
    expect(events.some((e) => e.type === 'unsupported')).toBe(true);
  });

  it('能力闸缓存快照：拿到 caps 后 lastCapabilities 可读；端口异常 ⇒ 不缓存不放行回落', async () => {
    const caps = capsOf('unsupported', 'supported');
    const { deps } = makeServiceDeps({ deviceCapabilities: async () => caps });
    const svc = new CallAudioService(deps);
    await svc.boot();
    svc.trackDevice('MI-A9');
    await svc.onCallState('MI-A9', CALL_STATE.OFFHOOK);
    expect(svc.lastCapabilities('MI-A9')).toBe(caps);

    const h2 = makeServiceDeps({ deviceCapabilities: async () => { throw new Error('boom'); } });
    const svc2 = new CallAudioService(h2.deps);
    await svc2.boot();
    svc2.trackDevice('S2');
    await svc2.onCallState('S2', CALL_STATE.OFFHOOK);
    expect(svc2.lastCapabilities('S2')).toBeNull();
    // fail-open：端口异常 ⇒ 直采放行 ⇒ 成功起录 ⇒ 不触发文件回落
    expect(h2.fallbackCalls).toHaveLength(0);
    expect(svc2.getState().active).toHaveLength(1);
  });

  it('直采 far 路失败（retries 用尽）⇒ requestFileFallback(serial, failed) + 失败行落库 + capture-failed 事件', async () => {
    const { deps, fallbackCalls, patches, events } = makeServiceDeps({
      deviceCapabilities: async () => capsOf('supported', 'supported'),
      startCapture: async () => { throw new Error('scrcpy 客户端早退'); },
    });
    const svc = new CallAudioService(deps);
    await svc.boot();
    svc.trackDevice('S');
    await svc.onCallState('S', CALL_STATE.OFFHOOK);
    expect(fallbackCalls).toEqual([{ serial: 'S', reason: 'failed' }]);
    expect(patches.some((p) => p.patch.status === 'failed')).toBe(true);
    expect(events.some((e) => e.type === 'capture-failed')).toBe(true);
    expect(svc.getState().active).toHaveLength(0);
  });

  it('直采成功 ⇒ requestFileFallback 零调用（scrcpy 能录到就不用系统录音文件）', async () => {
    const { deps, fallbackCalls } = makeServiceDeps({
      deviceCapabilities: async () => capsOf('supported', 'unsupported'),
    });
    const svc = new CallAudioService(deps);
    await svc.boot();
    svc.trackDevice('S');
    await svc.onCallState('S', CALL_STATE.OFFHOOK);
    expect(svc.getState().active).toHaveLength(1);
    expect(fallbackCalls).toHaveLength(0);
  });

  it('requestFileFallback 抛错 ⇒ 吞掉记日志，失败行照常落库、事件照常发', async () => {
    const h = makeServiceDeps({
      deviceCapabilities: async () => capsOf('supported', 'supported'),
      startCapture: async () => { throw new Error('静默失败'); },
      requestFileFallback: () => { throw new Error('回调爆炸'); },
    });
    const svc = new CallAudioService(h.deps);
    await svc.boot();
    svc.trackDevice('S');
    await svc.onCallState('S', CALL_STATE.OFFHOOK);
    expect(h.patches.some((p) => p.patch.status === 'failed')).toBe(true);
    expect(h.events.some((e) => e.type === 'capture-failed')).toBe(true);
    expect(h.logs.some((m) => m.includes('回调爆炸') || m.includes('文件源回落'))).toBe(true);
  });

  it('未注入 requestFileFallback ⇒ 失败路径零回归（旧行为逐果等价）', async () => {
    const h = makeServiceDeps({ requestFileFallback: undefined, startCapture: async () => { throw new Error('x'); } });
    const svc = new CallAudioService(h.deps);
    await svc.boot();
    svc.trackDevice('S');
    await svc.onCallState('S', CALL_STATE.OFFHOOK);
    expect(h.patches.some((p) => p.patch.status === 'failed')).toBe(true);
  });
});

/* ==================== 接线守卫（bootstrap/main 源级钉） ==================== */

describe('单源裁决接线守卫（bootstrap/main 源级）', () => {
  const ROOT = path.resolve(__dirname, '../../');
  const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const BOOT = readSrc('src/callAudio/bootstrap.ts');
  const MAIN = readSrc('src/main.js');

  it('buildDeps 注入 requestFileFallback（不落内联逻辑）', () => {
    expect(BOOT).toMatch(/requestFileFallback:\s*\(serial,\s*reason\)\s*=>\s*requestFileFallback\(serial,\s*reason\)/);
  });

  it('requestFileFallback 实现：failed 分支先 peek 缓存判 miuiRecordingImport，supported 才 force 排期', () => {
    const fn = /function requestFileFallback[\s\S]*?\n\}/.exec(BOOT)?.[0] ?? '';
    expect(fn).not.toBe('');
    expect(fn).toContain("reason === 'failed'");
    expect(fn).toMatch(/getSharedCompatCache\(\)\.peek|peekDeviceCaps/);
    expect(fn).toContain("miuiRecordingImport?.state !== 'supported'");
    expect(fn).toContain('scheduleScanPlan(serial, { force: true })');
    // unsupported 分支排常力档（逐档再由 shouldUseFileSource 判定）
    expect(fn).toContain('getMiuiImport().scheduleScanPlan(serial)');
  });

  it('getMiuiImport deps 注入 shouldUseFileSource 适配器（peek + 纯函数，判定零下沉）', () => {
    const fn = /export function getMiuiImport[\s\S]*?\n\s*return miuiImport;\n\}/.exec(BOOT)?.[0] ?? '';
    expect(fn).not.toBe('');
    expect(fn).toMatch(/shouldUseFileSource:\s*\(serial,\s*force\)/);
    expect(fn).toContain('shouldUseFileSource(peekDeviceCaps(serial)');
  });

  it('main.js 挂机/接入仍调 callAudioMiuiScheduleScan（不再传 force——策略在档内判）', () => {
    const calls = MAIN.match(/callAudioMiuiScheduleScan\(\w+\)/g) ?? [];
    // 三处既有调用点：startMonitoringInternal 双分支 + callStateChanged 挂机
    expect(calls.length).toBeGreaterThanOrEqual(3);
    expect(MAIN).not.toMatch(/callAudioMiuiScheduleScan\([^)]*,\s*\{/);
    expect(MAIN).not.toMatch(/callAudioMiuiScheduleScan\([^)]*force/);
  });

  it('手动 callAudioMiuiScanNow 不经策略门控（用户显式入口不拦）', () => {
    const fn = /export async function callAudioMiuiScanNow[\s\S]*?\n\}/.exec(BOOT)?.[0] ?? '';
    expect(fn).not.toBe('');
    expect(fn).toContain('getMiuiImport().scan(serial)');
    expect(fn).not.toContain('shouldUseFileSource');
  });
});
