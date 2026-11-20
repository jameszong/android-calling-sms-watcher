/**
 * arming 闩释放回归（2026-11-20 悬挂事故第二现场）：
 *
 * 真机链路：startCapture 永不返回 ⇒ arm() 的 arming 闩留在 set 里 ⇒
 * 后续通话 `arming.has(serial)` 恒真 ⇒ 永远不再起录。修复后 runner 侧有界超时让
 * startCapture 必有终局，本文件钉服务层的另外半边：
 *  1. startCapture 抛错 ⇒ arm() finally 释放闩（下一通可重新 arm，行照常标 failed）；
 *  2. startCapture 成功但**零产出** ⇒ 失败重试后闩也释放；
 *  3. 零产出失败路径**不留下半截/空 outPath**（空文件清掉，非空件留作证据）。
 */
import { describe, it, expect } from 'vitest';
import { CALL_STATE, CallAudioService, type CallAudioDeps, type CallAudioEvent } from '../../src/callAudio/callAudioService';
import type { CaptureSession } from '../../src/callAudio/scrcpyRunner';
import type { CallRecordingRow } from '../../src/db/types';
import crypto from 'node:crypto';

function makeDeps(over: Partial<CallAudioDeps> = {}) {
  const files = new Map<string, Buffer>();
  const rows = new Map<number, CallRecordingRow>();
  const fds = new Map<number, string>();
  let nextFd = 0;
  let nextId = 200;
  const events: CallAudioEvent[] = [];
  const patches: Array<{ id: number; patch: Record<string, unknown> }> = [];
  const startCalls: string[] = [];

  const deps: CallAudioDeps = {
    loadSettings: () => ({ enabled: true, source: 'voice-call', dir: 'D:/rec', rawKeepDays: 7 }),
    readCallState: async () => -1,
    deviceInfo: (serial) => ({ name: serial, ownNumber: null, simSlot: null }),
    resolveExe: () => ({ exe: 'D:/scrcpy/scrcpy.exe', source: 'repo', tried: [] }),
    startCapture: async (input) => {
      startCalls.push(input.outPath);
      const s: CaptureSession = {
        serial: input.serial, scid: 'aa', pid: 7000 + startCalls.length, outPath: input.outPath,
        source: input.source, kind: 'capture', startedAt: 1, conflictSuspect: false,
        foreignDeviceServers: [], foreignDevicePids: [], deviceScid: 'aa', devicePids: [], externalPcPids: [],
      };
      return s;
    },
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
      openAppend: (p) => { const fd = 9500 + nextFd++; fds.set(fd, p); return fd; },
      writeAppend: (fd, t) => { const p = fds.get(fd); if (p === undefined) throw new Error('EBADF'); files.set(p, Buffer.concat([files.get(p) ?? Buffer.alloc(0), Buffer.from(t)])); },
      closeAppend: (fd) => { if (!fds.delete(fd)) throw new Error('EBADF'); },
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
    log: () => undefined,
    emit: (ev) => events.push(ev),
    pollMs: 60000,
    ...over,
  };
  return { deps, files, rows, events, patches, startCalls, fds };
}

describe('arming 闩释放（悬挂事故回归）', () => {
  it('startCapture 抛错 ⇒ 闩释放：下一通仍能走到 startCapture（此前闩卡死 = 永不录）', async () => {
    const { deps, startCalls } = makeDeps();
    let fail = true;
    deps.startCapture = async (input) => {
      startCalls.push(input.outPath);
      if (fail) throw new Error('scrcpy 客户端早退');
      const s: CaptureSession = {
        serial: input.serial, scid: 'aa', pid: 8000, outPath: input.outPath, source: input.source,
        kind: 'capture', startedAt: 1, conflictSuspect: false, foreignDeviceServers: [],
        foreignDevicePids: [], deviceScid: 'aa', devicePids: [], externalPcPids: [],
      };
      return s;
    };
    const svc = new CallAudioService(deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK); // 第一次：失败
    expect(svc.getState().active).toHaveLength(0);
    // 关键断言：arming 闩已释放（若残留，下一通会被 `arming.has` 短路、startCalls 不再增长）
    expect((svc as unknown as { arming: Set<string> }).arming.size).toBe(0);
    fail = false;
    await svc.onCallState('A', CALL_STATE.IDLE);
    await svc.onCallState('A', CALL_STATE.OFFHOOK); // 第二通：成功起录
    expect(startCalls.length).toBeGreaterThanOrEqual(3); // 首通(1次+1重试) + 第二通 1 次
    expect(svc.getState().active).toHaveLength(1);
  });

  it('零产出失败路径：retry 后闩释放 + 空 outPath 被清理（非空件留作证据）', async () => {
    const { deps, files, startCalls, fds } = makeDeps();
    deps.waitProducing = async () => false;
    // 第一路写 0 字节（半截/空文件），第二路重试写 0 字节 —— 都应被清掉
    deps.startCapture = async (input) => {
      startCalls.push(input.outPath);
      files.set(input.outPath, Buffer.alloc(0));
      return {
        serial: input.serial, scid: 'aa', pid: 9000 + startCalls.length, outPath: input.outPath,
        source: input.source, kind: 'capture', startedAt: 1, conflictSuspect: false,
        foreignDeviceServers: [], foreignDevicePids: [], deviceScid: 'aa', devicePids: [], externalPcPids: [],
      };
    };
    const svc = new CallAudioService(deps);
    await svc.boot();
    svc.trackDevice('A');
    await svc.onCallState('A', CALL_STATE.OFFHOOK);
    expect(svc.getState().active).toHaveLength(0);
    expect((svc as unknown as { arming: Set<string> }).arming.size).toBe(0);
    // 两路都试了（retries=1），且两个空 tmp 都被清掉
    expect(startCalls.length).toBe(2);
    for (const p of startCalls) expect(files.has(p)).toBe(false);
    // 会话日志 fd 不泄漏
    expect(fds.size).toBe(0);
  });
});
