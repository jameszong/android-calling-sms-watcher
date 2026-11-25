/**
 * EC20 P1-S3a 通话控制器（严格 TDD：本文件先于实现编写并跑红）。
 *
 * 覆盖任务书 §3 S3 的可测后端：
 *  - RING/+CLIP → 恰好一行 calls（direction=呼入 / ringing），绝不自动接听；
 *  - 拨号白名单 + 拨号开始即落 calls 行；ATD 带 `;`；
 *  - answer：音频四路就绪 → QPCMV=1,2 → ATA；QPCMV/音频失败绝不 ATA；
 *  - CLCC 只认 mode=0，stat=0/1 才 promote active（不伪造接通）；
 *  - NO CARRIER/BUSY/NO ANSWER → 诚实 call_status + call_end_ms；
 *  - 录音：active 才 insertCapturing（ec20-uac），结束时 finalizeRecording；
 *    失败/未接/忙/无应答不产录音行；无音频帧不得伪造 finalized；
 *  - dispose 后不再接听/拨号；进行中的录音以 aborted 收尾。
 *
 * 隔离：临时 SQLite（真 initDb）+ 假音频端口/假 WAV 文件/假 AT 命令/假计时器。
 * 零真实串口、零真实音频设备、零生产库。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import type { AtCommandResult, AtTimer } from '../../src/ec20/atEngine.js';
import type { AudioDevice, AudioPort } from '../../src/ec20/audioBridge';
import type { WavFileOpener } from '../../src/ec20/wavSink';
import {
  createEc20CallController,
  createEc20CallRecordingStoreAdapter,
  createEc20CallStoreAdapter,
  type Ec20CallRecordingIo,
} from '../../src/ec20/callController';
import type {
  Ec20CallActionResult,
  Ec20CallController,
  Ec20CallStateView,
  Ec20IncomingCallEvent,
} from '../../src/ec20/callTypes';
import type { WindowsAudioRegistryRaw } from '../../src/ec20/registrySnapshot';
import { callStatusView, type CallRowStatus } from '../../src/rendererUtil/callStatusDisplay';
import { FakeAudioPort, MemoryWavFile } from './fakes';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-ec20-calls-'));
vi.mock('electron', () => ({ app: { getPath: () => tmpDir } }));

const dbFile = path.join(tmpDir, 'android_monitor.db');
// @ts-expect-error TS7016 database.js 无类型声明
const dbMod: { initDb: () => void } = await import('../../src/database.js');

type SqliteDb = InstanceType<typeof Database>;

const IMEI = '861234567890123';
const DISPLAY = 'EC20 尾号0123';
const AT_PNP = 'USB\\VID_2C7C&PID_0125&MI_02\\6&ABC&0&2';
const CONTAINER = '{CONTAINER-EC20}';
const EC20_RENDER = '{EC20-RENDER-GUID}';
const EC20_CAPTURE = '{EC20-CAPTURE-GUID}';
const HOST_MIC = '{HOST-MIC-GUID}';
const HOST_SPEAKER = '{HOST-SPEAKER-GUID}';
const START_MS = 1_700_000_000_000;
const CALL_NUMBER = '+8613800138000';
const NORMALIZED_NUMBER = '13800138000';

function wasapiDevice(
  guid: string,
  kind: 'input' | 'output',
  isDefault = false,
): AudioDevice {
  return {
    id: `wasapi:{0.0.1.00000000}.${guid}`,
    guid,
    name: `${kind}:${guid}`,
    index: Math.abs(guid.length * 7 + kind.length),
    kind,
    isDefault,
  };
}

const ec20Render = wasapiDevice(EC20_RENDER, 'output', true);
const ec20Capture = wasapiDevice(EC20_CAPTURE, 'input', true);
const hostMic = wasapiDevice(HOST_MIC, 'input');
const hostSpeaker = wasapiDevice(HOST_SPEAKER, 'output');

const RAW_REGISTRY: WindowsAudioRegistryRaw = {
  usbContainers: { 'USB\\VID_2C7C&PID_0125&MI_05\\6&ABC&0&5': CONTAINER },
  swdContainers: {
    [`{0.0.1.00000000}.${EC20_RENDER}`]: CONTAINER,
    [`{0.0.1.00000000}.${EC20_CAPTURE}`]: CONTAINER,
  },
};

/* ============================== 假计时器 ============================== */

function fakeTimer(start = START_MS) {
  let now = start;
  const pending: Array<{ at: number; fn: () => void; id: number }> = [];
  let seq = 1;
  const timer: AtTimer = {
    now: () => now,
    setTimeout(fn, ms) {
      const id = seq++;
      pending.push({ at: now + ms, fn, id });
      return id;
    },
    clearTimeout(id) {
      const i = pending.findIndex((p) => p.id === id);
      if (i >= 0) pending.splice(i, 1);
    },
  };
  return {
    timer,
    now: () => now,
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const due = pending.filter((p) => p.at <= target).sort((a, b) => a.at - b.at);
        if (!due.length) break;
        const p = due[0];
        pending.splice(pending.indexOf(p), 1);
        now = p.at;
        p.fn();
      }
      now = target;
    },
    pendingCount: () => pending.length,
  };
}

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
}

/* ============================== 假 AT 命令 ============================== */

class FakeCommands {
  readonly log: string[] = [];
  readonly events: string[];
  clccLines: string[] = [];
  readonly overrides = new Map<
    string,
    AtCommandResult | (() => AtCommandResult | Promise<AtCommandResult>)
  >();
  constructor(events: string[]) {
    this.events = events;
  }

  set(cmd: string, result: AtCommandResult | (() => AtCommandResult | Promise<AtCommandResult>)): void {
    this.overrides.set(cmd, result);
  }

  command = async (cmd: string): Promise<AtCommandResult> => {
    this.log.push(cmd);
    this.events.push(`cmd:${cmd}`);
    if (cmd === 'AT+CLCC') {
      return { status: 'ok', lines: [...this.clccLines] };
    }
    const override = this.overrides.get(cmd);
    if (typeof override === 'function') return await override();
    if (override) return override;
    return { status: 'ok', lines: [] };
  };
}

/* ============================== 假录音 IO ============================== */

type FinalizeFailure = 'none' | 'before-rename' | 'after-rename';

class FakeRecordingIo implements Ec20CallRecordingIo {
  readonly dirs: string[] = [];
  readonly files = new Map<string, MemoryWavFile>();
  readonly finalizeCalls: Array<{ tmp: string; final: string; size: number | null }> = [];
  readonly removed: string[] = [];
  /** 注入封存失败：before-rename = rename 前抛；after-rename = rename 成功、stat 抛（P1-2） */
  failFinalize: FinalizeFailure = 'none';
  private readonly events: string[];

  constructor(events: string[] = []) {
    this.events = events;
  }

  ensureDir(dir: string): void {
    this.dirs.push(dir);
    this.events.push('io:ensureDir');
  }

  openWavFile(tmpPath: string): WavFileOpener {
    const file = new MemoryWavFile();
    this.files.set(tmpPath, file);
    return async () => file;
  }

  existsFile = (p: string): boolean => this.files.has(p);

  async finalizeFile(tmpPath: string, finalPath: string): Promise<{ size: number | null }> {
    this.events.push('io:finalize');
    if (this.failFinalize === 'before-rename') {
      throw new Error('rename failed (fake)');
    }
    const file = this.files.get(tmpPath);
    const size = file ? file.data.length : null;
    this.finalizeCalls.push({ tmp: tmpPath, final: finalPath, size });
    if (file) {
      this.files.delete(tmpPath);
      this.files.set(finalPath, file);
    }
    if (this.failFinalize === 'after-rename') {
      throw new Error('stat failed after rename (fake)');
    }
    return { size };
  }

  async removeFile(p: string): Promise<void> {
    this.events.push(`io:remove:${p}`);
    this.removed.push(p);
    this.files.delete(p);
  }
}

/* ============================== 带事件的音频端口 ============================== */

class LoggedAudioPort extends FakeAudioPort {
  constructor(private readonly events: string[]) {
    super();
  }

  override async startInput(opts: Parameters<AudioPort['startInput']>[0]) {
    this.events.push(`audio:startInput:${opts.deviceId ?? 'default'}`);
    return super.startInput(opts);
  }

  override async startOutput(opts: Parameters<AudioPort['startOutput']>[0]) {
    this.events.push(`audio:startOutput:${opts.deviceId ?? 'default'}`);
    return super.startOutput(opts);
  }
}

/* ============================== 装配 ============================== */

interface HarnessOverrides {
  inputs?: AudioDevice[];
  outputs?: AudioDevice[];
  failInsertCapturing?: boolean;
  /** 让控制器走「音频端点不可用」路径（无任何宿主端点） */
  ec20OnlyEndpoints?: boolean;
  clccMaxPolls?: number;
  /** 通话建立时的有效本机号码（或 getter；null = 无本机号码）。 */
  phoneNumberOwner?: string | null | (() => string | null);
  /**
   * 2026-11-25：EC20 每设备录音开关（服务注入的实时 getter）。
   * boolean 或 getter；缺省 = 开启。
   */
  recordingEnabled?: boolean | (() => boolean);
  /** 额外监听来电通知回调（抛错隔离测试用）；harness 自身总会记录到 incomingCalls */
  onIncomingCall?: (event: Ec20IncomingCallEvent) => void;
}

function makeHarness(over: HarnessOverrides = {}) {
  const timer = fakeTimer();
  const events: string[] = [];
  const commands = new FakeCommands(events);
  const port = new LoggedAudioPort(events);
  port.inputs = over.ec20OnlyEndpoints
    ? [ec20Capture]
    : (over.inputs ?? [ec20Capture, hostMic]);
  port.outputs = over.ec20OnlyEndpoints
    ? [ec20Render]
    : (over.outputs ?? [ec20Render, hostSpeaker]);
  const io = new FakeRecordingIo(events);
  const finalizedIds: number[] = [];
  const errors: Error[] = [];
  const incomingCalls: Ec20IncomingCallEvent[] = [];

  const recordingStore = createEc20CallRecordingStoreAdapter(dbFile);
  const store = over.failInsertCapturing
    ? {
        insertCapturing: () => {
          throw new Error('SQLITE_BUSY: database is locked');
        },
        finalizeRecording: recordingStore.finalizeRecording,
      }
    : recordingStore;

  const controller = createEc20CallController({
    imei: IMEI,
    displayName: DISPLAY,
    atPnpId: AT_PNP,
    command: commands.command,
    store: createEc20CallStoreAdapter(dbFile),
    audio: {
      createPort: async () => port,
      readRegistry: async () => RAW_REGISTRY,
      hostMic: null,
      hostSpeaker: null,
      frameMs: 40,
    },
    recordings: {
      rootDir: path.join(tmpDir, 'recordings'),
      store,
      io,
      isEnabled: () => {
        const v = over.recordingEnabled;
        return typeof v === 'function' ? v() : v !== false;
      },
    },
    timer: timer.timer,
    now: timer.now,
    clccPollMs: 1000,
    clccMaxPolls: over.clccMaxPolls ?? 4,
    getPhoneNumberOwner: () => {
      const v = over.phoneNumberOwner;
      if (typeof v === 'function') return v();
      return v ?? null;
    },
    onRecordingFinalized: (id) => finalizedIds.push(id),
    onIncomingCall: (event) => {
      incomingCalls.push(event);
      over.onIncomingCall?.(event);
    },
    onError: (e) => errors.push(e),
  });

  return {
    controller,
    timer,
    commands,
    port,
    io,
    events,
    finalizedIds,
    errors,
    incomingCalls,
  };
}

/* ============================== DB 读数 ============================== */

function withDb<T>(fn: (db: SqliteDb) => T): T {
  const db = new Database(dbFile);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

interface CallRow {
  id: number;
  time: string;
  direction: string;
  number: string;
  device_id: string;
  android_id: string;
  duration: string | null;
  call_status: string | null;
  call_end_ms: number | null;
  joined_mid_call: number;
}

interface RecordingRow {
  id: number;
  device_serial: string;
  device_name: string | null;
  phone_number_owner: string | null;
  number: string | null;
  direction: string | null;
  call_start_ms: number;
  call_end_ms: number | null;
  captured_sec: number | null;
  raw_path: string | null;
  master_path: string | null;
  sample_rate: number | null;
  channels: number | null;
  audio_source: string | null;
  status: string;
  truncated: number | null;
  integrity_json: string | null;
  call_id: number | null;
}

function calls(): CallRow[] {
  return withDb((db) => db.prepare('SELECT * FROM calls ORDER BY id').all() as CallRow[]);
}

function recordings(): RecordingRow[] {
  return withDb(
    (db) => db.prepare('SELECT * FROM call_recordings ORDER BY id').all() as RecordingRow[],
  );
}

function callCount(): number {
  return withDb((db) => (db.prepare('SELECT COUNT(*) AS c FROM calls').get() as { c: number }).c);
}

function recordingCount(): number {
  return withDb(
    (db) => (db.prepare('SELECT COUNT(*) AS c FROM call_recordings').get() as { c: number }).c,
  );
}

/** 8000Hz/40ms = 320 样本/帧；1280 字节 = 640 样本 = 2 帧。 */
/** 失败信封断言（TS 判别联合；失败时必须带 error 字符串）。 */
function failed(res: Ec20CallActionResult, pattern?: RegExp): string {
  if (res.ok) throw new Error('期望失败信封，实际 ok:true');
  if (pattern) expect(res.error).toMatch(pattern);
  return res.error;
}

function emitFrames(port: LoggedAudioPort): void {
  port.emitInput(hostMic.id, Buffer.alloc(1280, 7));
  port.emitInput(ec20Capture.id, Buffer.alloc(1280, 9));
}

/** 走到「已接通 + 有录音行」的来电（CLCC stat=0 已轮询一次）。 */
async function answerActiveCall(h: ReturnType<typeof makeHarness>): Promise<void> {
  h.commands.clccLines = [`+CLCC: 1,1,0,0,0,"${CALL_NUMBER}",145`];
  await h.controller.start();
  await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
  await h.controller.handleUrc({
    urc: 'CLIP',
    text: '+CLIP: "+8613800138000",145',
    fields: { number: CALL_NUMBER },
  });
  await h.controller.answer();
  h.timer.advance(1000);
  await flush();
}

/* ============================== 生命周期 ============================== */

beforeAll(() => {
  dbMod.initDb();
});

beforeEach(() => {
  withDb((db) => {
    db.exec('DELETE FROM calls; DELETE FROM call_recordings;');
  });
});

afterAll(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* Windows 偶发句柄未放 */
  }
});

/* ============================== 来电 ============================== */

describe('来电：RING → 恰好一行 ringing，不自动接听', () => {
  it('RING 建一行呼入 ringing；重复 RING 不重复建行；+CLIP 回填号码', async () => {
    const h = makeHarness();
    await h.controller.start();
    expect(h.commands.log).toContain('AT+CLIP=1');

    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });

    expect(callCount()).toBe(1);
    let [row] = calls();
    expect(row.direction).toBe('呼入');
    expect(row.call_status).toBe('ringing');
    expect(row.device_id).toBe(`ec20:${IMEI}`);
    expect(row.number).toBe('未知');

    await h.controller.handleUrc({
      urc: 'CLIP',
      text: '+CLIP: "+8613800138000",145',
      fields: { number: CALL_NUMBER },
    });
    [row] = calls();
    expect(callCount()).toBe(1);
    expect(row.number).toBe(NORMALIZED_NUMBER);

    // 绝不自动接听、绝不自动开音频
    expect(h.commands.log).not.toContain('ATA');
    expect(h.commands.log).not.toContain('AT+QPCMV=1,2');
    expect(h.port.starts).toEqual([]);
  });

  it('未接（NO CARRIER）→ missed + call_end_ms；不产录音行', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });

    const [row] = calls();
    expect(row.call_status).toBe('missed');
    expect(row.call_end_ms).not.toBeNull();
    expect(recordingCount()).toBe(0);
    expect(h.commands.log).not.toContain('AT+QPCMV=1,2');
    expect(h.controller.getState().phase).toBe('idle');
  });

  it('拒接 → rejected + CHUP；不产录音行', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });

    const res = await h.controller.reject();
    expect(res.ok).toBe(true);
    const [row] = calls();
    expect(row.call_status).toBe('rejected');
    expect(row.call_end_ms).not.toBeNull();
    expect(h.commands.log).toContain('AT+CHUP');
    expect(recordingCount()).toBe(0);
    expect(h.controller.getState().phase).toBe('idle');
  });
});

/* ============================== 接听：音频闸门 ============================== */

describe('接听：音频四路先就绪，QPCMV 成功后才 ATA', () => {
  it('宿主端点不可用 ⇒ fail closed：不 QPCMV、不 ATA、仍在响铃', async () => {
    const h = makeHarness({ ec20OnlyEndpoints: true });
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });

    const res = await h.controller.answer();
    failed(res, /宿主|音频|端点/);
    expect(h.commands.log).not.toContain('AT+QPCMV=1,2');
    expect(h.commands.log).not.toContain('ATA');
    expect(h.port.starts).toEqual([]);
    expect(calls()[0].call_status).toBe('ringing');
    expect(recordingCount()).toBe(0);
  });

  it('QPCMV 失败 ⇒ 不 ATA；桥已回滚；仍在响铃', async () => {
    const h = makeHarness();
    h.commands.set('AT+QPCMV=1,2', { status: 'error', lines: [], errorCode: 'CME:3' });
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });

    const res = await h.controller.answer();
    failed(res, /CME:3/);
    expect(h.commands.log).not.toContain('ATA');
    expect(h.port.starts).toHaveLength(4);
    expect(h.port.stopLog).toHaveLength(4);
    expect(calls()[0].call_status).toBe('ringing');
    expect(recordingCount()).toBe(0);
  });

  it('ATA 命令失败（+CME）⇒ 仍在响铃、无录音行；QPCMV 已回零', async () => {
    const h = makeHarness();
    h.commands.set('ATA', { status: 'error', lines: [], errorCode: 'CME:3' });
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });

    const res = await h.controller.answer();
    failed(res, /CME:3/);
    expect(h.commands.log).toContain('ATA');
    expect(h.commands.log).toContain('AT+QPCMV=0');
    expect(calls()[0].call_status).toBe('ringing');
    expect(recordingCount()).toBe(0);
    expect(h.port.stopLog).toHaveLength(4);
    expect(h.controller.getState().phase).toBe('incoming');
  });

  it('成功路径：音频启动 → QPCMV → ATA → CLCC stat=0 才 active + 建录音行', async () => {
    const h = makeHarness();
    h.commands.clccLines = [`+CLCC: 1,1,0,0,0,"${CALL_NUMBER}",145`];
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    await h.controller.handleUrc({
      urc: 'CLIP',
      text: '+CLIP: "+8613800138000",145',
      fields: { number: CALL_NUMBER },
    });

    const res = await h.controller.answer();
    expect(res.ok).toBe(true);

    // 音频四路（2 输出 + 2 输入）必须先于 QPCMV，QPCMV 先于 ATA
    const qpcmvAt = h.events.indexOf('cmd:AT+QPCMV=1,2');
    const audioStarts = h.events
      .map((e, i) => ({ e, i }))
      .filter((x) => x.e.startsWith('audio:start'));
    expect(qpcmvAt).toBeGreaterThanOrEqual(0);
    expect(audioStarts).toHaveLength(4);
    expect(audioStarts.every((x) => x.i < qpcmvAt)).toBe(true);
    expect(h.commands.log.indexOf('AT+QPCMV=1,2')).toBeGreaterThanOrEqual(0);
    expect(h.commands.log.indexOf('AT+QPCMV=1,2')).toBeLessThan(h.commands.log.indexOf('ATA'));

    // ATA 成功还不是 active（绝不伪造接通）；等 CLCC stat=0
    expect(calls()[0].call_status).toBe('ringing');
    expect(recordingCount()).toBe(0);

    h.timer.advance(1000);
    await flush();

    expect(calls()[0].call_status).toBe('active');
    expect(recordingCount()).toBe(1);
    const [rec] = recordings();
    expect(rec.device_serial).toBe(`ec20:${IMEI}`);
    expect(rec.device_name).toBe(DISPLAY);
    expect(rec.audio_source).toBe('ec20-uac');
    expect(rec.direction).toBe('in');
    expect(rec.number).toBe(NORMALIZED_NUMBER);
    expect(rec.status).toBe('capturing');
    expect(rec.call_start_ms).toBe(START_MS);
    expect(rec.raw_path).toContain('capturing.wav');
  });

  it('CLCC 方向/号码不属于当前通话 ⇒ 不 promote active（No false active）', async () => {
    const h = makeHarness();
    h.commands.clccLines = ['+CLCC: 9,0,0,0,0,"+8613900000000",145'];
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    await h.controller.handleUrc({
      urc: 'CLIP',
      text: '+CLIP: "+8613800138000",145',
      fields: { number: CALL_NUMBER },
    });
    expect((await h.controller.answer()).ok).toBe(true);

    h.timer.advance(1000);
    await flush();
    expect(calls()[0].call_status).toBe('ringing');
    expect(recordingCount()).toBe(0);

    h.commands.clccLines = [`+CLCC: 1,1,0,0,0,"${CALL_NUMBER}",145`];
    h.timer.advance(1000);
    await flush();
    expect(calls()[0].call_status).toBe('active');
  });

  it('CLCC 幽灵行（mode=1）不 promote active', async () => {
    const h = makeHarness();
    h.commands.clccLines = ['+CLCC: 2,1,0,1,0,"",128'];
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    expect((await h.controller.answer()).ok).toBe(true);

    h.timer.advance(1000);
    await flush();
    expect(calls()[0].call_status).toBe('ringing');
    expect(recordingCount()).toBe(0);

    h.commands.clccLines = [`+CLCC: 1,1,0,0,0,"${CALL_NUMBER}",145`];
    h.timer.advance(1000);
    await flush();
    expect(calls()[0].call_status).toBe('active');
  });
});

/* ============================== 接听：录音封存 ============================== */

describe('接听成功后的录音封存', () => {
  it('NO CARRIER 收尾：finalized、raw/master 路径、时长/声道/采样率/integrity/call_id', async () => {
    const h = makeHarness();
    h.commands.clccLines = [`+CLCC: 1,1,0,0,0,"${CALL_NUMBER}",145`];
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    await h.controller.handleUrc({
      urc: 'CLIP',
      text: '+CLIP: "+8613800138000",145',
      fields: { number: CALL_NUMBER },
    });
    await h.controller.answer();
    h.timer.advance(1000);
    await flush();

    emitFrames(h.port);
    await flush();

    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });

    const [call] = calls();
    expect(call.call_status).toBe('ended');
    expect(call.call_end_ms).not.toBeNull();

    const [rec] = recordings();
    expect(rec.status).toBe('finalized');
    expect(rec.call_end_ms).not.toBeNull();
    expect(rec.master_path).toBeTruthy();
    expect(rec.raw_path).toBe(rec.master_path);
    expect(rec.sample_rate).toBe(8000);
    expect(rec.channels).toBe(2);
    expect(rec.captured_sec).toBeGreaterThan(0);
    expect(rec.call_id).toBe(call.id);
    expect(rec.direction).toBe('in');
    expect(rec.number).toBe(NORMALIZED_NUMBER);

    const integrity = JSON.parse(rec.integrity_json ?? '{}') as {
      coverage?: string;
      streamMode?: string;
      ec20?: { frames?: number; droppedFrames?: number; inputOverruns?: number };
    };
    expect(integrity.coverage).toBe('stereo-self-peer');
    expect(integrity.streamMode).toBe('stereo-self-peer');
    expect(integrity.ec20?.frames).toBeGreaterThan(0);

    expect(h.io.finalizeCalls).toHaveLength(1);
    expect(h.io.finalizeCalls[0].final).toBe(rec.master_path);
    expect(h.finalizedIds).toEqual([rec.id]);
    expect(h.commands.log).toContain('AT+QPCMV=0');
    // 四路都停了
    expect(h.port.stopLog).toHaveLength(4);
  });

  it('录音 owner：起录时快照有效本机号码；无有效号码为 null', async () => {
    const withOwner = makeHarness({ phoneNumberOwner: '13800138000' });
    await answerActiveCall(withOwner);
    expect(recordings()[0].phone_number_owner).toBe('13800138000');
    await withOwner.controller.hangup();

    const noOwner = makeHarness();
    await answerActiveCall(noOwner);
    expect(recordings()[1].phone_number_owner).toBeNull();
  });

  it('录音 owner：起录时无号、封存前才拿到有效号 ⇒ 封存补齐（只补 NULL，不覆盖已有值）', async () => {
    let owner: string | null = null;
    const h = makeHarness({ phoneNumberOwner: () => owner });
    await answerActiveCall(h);
    expect(recordings()[0].phone_number_owner).toBeNull();

    owner = '13900139000';
    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });
    expect(recordings()[0].phone_number_owner).toBe('13900139000');
  });

  it('录音 owner：起录已有快照，封存时有效号变化 ⇒ 绝不覆盖起录值', async () => {
    let owner: string | null = '13800138000';
    const h = makeHarness({ phoneNumberOwner: () => owner });
    await answerActiveCall(h);
    expect(recordings()[0].phone_number_owner).toBe('13800138000');

    owner = '13900139000';
    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });
    expect(recordings()[0].phone_number_owner).toBe('13800138000');
  });

  it('无音频帧 ⇒ status=failed（绝不伪造 finalized），无 ASR 回调', async () => {
    const h = makeHarness();
    h.commands.clccLines = [`+CLCC: 1,1,0,0,0,"${CALL_NUMBER}",145`];
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    await h.controller.answer();
    h.timer.advance(1000);
    await flush();

    await h.controller.hangup();

    const [rec] = recordings();
    expect(rec.status).toBe('failed');
    expect(rec.master_path).toBeNull();
    expect(rec.captured_sec).toBe(0);
    const integrity = JSON.parse(rec.integrity_json ?? '{}') as { error?: string };
    expect(integrity.error).toMatch(/音频帧|音频/);
    expect(h.finalizedIds).toEqual([]);
  });

  it('insertCapturing 失败 ⇒ 不伪造录音行/成功回调；通话照常收尾', async () => {
    const h = makeHarness({ failInsertCapturing: true });
    h.commands.clccLines = [`+CLCC: 1,1,0,0,0,"${CALL_NUMBER}",145`];
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    await h.controller.answer();
    h.timer.advance(1000);
    await flush();
    emitFrames(h.port);
    await flush();

    expect(recordingCount()).toBe(0);
    expect(h.controller.getState().recording).toBe(false);
    expect(h.controller.getState().lastError).toMatch(/SQLITE_BUSY|录音/);

    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });
    expect(calls()[0].call_status).toBe('ended');
    expect(recordingCount()).toBe(0);
    expect(h.finalizedIds).toEqual([]);
  });
});

/* ============================== 每设备录音开关（2026-11-25） ============================== */

describe('录音开关：关闭时通话音频照常，但不建 WAV/录音行/ASR', () => {
  it('关闭：四路音频/ATA/active 正常；无 WAV 文件、无录音行、无 ASR', async () => {
    const h = makeHarness({ recordingEnabled: false });
    h.commands.clccLines = [`+CLCC: 1,1,0,0,0,"${CALL_NUMBER}",145`];
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    await h.controller.handleUrc({
      urc: 'CLIP',
      text: '+CLIP: "+8613800138000",145',
      fields: { number: CALL_NUMBER },
    });

    const res = await h.controller.answer();
    expect(res.ok).toBe(true);
    h.timer.advance(1000);
    await flush();

    // 通话本体照常：音频四路已起、CLCC 接通
    expect(h.port.starts).toHaveLength(4);
    expect(calls()[0].call_status).toBe('active');
    expect(h.controller.getState().audio).toBe('running');
    expect(h.controller.getState().recording).toBe(false);

    // 录音关闭：不建目录/不打开 WAV/不落行
    expect(h.io.dirs).toEqual([]);
    expect(h.io.files.size).toBe(0);
    expect(recordingCount()).toBe(0);

    emitFrames(h.port);
    await flush();
    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });

    expect(calls()[0].call_status).toBe('ended');
    expect(recordingCount()).toBe(0);
    expect(h.io.finalizeCalls).toEqual([]);
    expect(h.io.files.size).toBe(0);
    expect(h.finalizedIds).toEqual([]);
    expect(h.controller.getState().recording).toBe(false);
  });

  it('关闭且零音频帧：绝不产生 failed/空录音行（无行可 finalize）', async () => {
    const h = makeHarness({ recordingEnabled: false });
    await answerActiveCall(h);

    await h.controller.hangup();

    expect(calls()[0].call_status).toBe('ended');
    expect(recordingCount()).toBe(0);
    expect(h.io.dirs).toEqual([]);
    expect(h.io.finalizeCalls).toEqual([]);
    expect(h.finalizedIds).toEqual([]);
  });

  it('通话中切换只影响下一通：当前通话保持起录决定', async () => {
    let enabled = true;
    const h = makeHarness({ recordingEnabled: () => enabled });
    await answerActiveCall(h);
    expect(recordingCount()).toBe(1);
    expect(h.controller.getState().recording).toBe(true);
    const dirsAfterFirst = h.io.dirs.length;

    // 通话进行中关闭：当前这一通已经起录，继续录完（不改写已开始的事实）
    enabled = false;
    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });
    expect(recordingCount()).toBe(1);

    // 下一通遵守新开关：不再建录音行/目录
    await answerActiveCall(h);
    expect(recordingCount()).toBe(1);
    expect(h.io.dirs).toHaveLength(dirsAfterFirst);
    expect(h.controller.getState().recording).toBe(false);
  });

  it('显式开启：仍按既有路径建行/封存（行为不回退）', async () => {
    const h = makeHarness({ recordingEnabled: true });
    await answerActiveCall(h);
    emitFrames(h.port);
    await flush();
    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });

    const [rec] = recordings();
    expect(rec.status).toBe('finalized');
    expect(rec.master_path).toBeTruthy();
    expect(h.finalizedIds).toEqual([rec.id]);
  });

  it('getter 抛错：不阻断通话，按「无法确认即不录」fail closed', async () => {
    const h = makeHarness({
      recordingEnabled: () => {
        throw new Error('device row unavailable');
      },
    });
    await answerActiveCall(h);

    expect(calls()[0].call_status).toBe('active');
    expect(h.port.starts).toHaveLength(4);
    expect(recordingCount()).toBe(0);
    expect(h.controller.getState().recording).toBe(false);
  });
});

/* ============================== 外呼 ============================== */

describe('外呼：白名单 + 落行 + ATD 分号', () => {
  it('非法号码（注入）⇒ 不落行、不发任何 ATD/QPCMV', async () => {
    const h = makeHarness();
    await h.controller.start();

    const res = await h.controller.dial({ number: '1;AT+CFUN=1,1' });
    expect(res.ok).toBe(false);
    expect(callCount()).toBe(0);
    expect(h.commands.log.some((c) => c.startsWith('ATD'))).toBe(false);
    expect(h.commands.log).not.toContain('AT+QPCMV=1,2');
  });

  it('拨号开始即落一行呼出 ringing；音频先起、QPCMV 后 ATD<号码>;', async () => {
    const h = makeHarness();
    await h.controller.start();

    const res = await h.controller.dial({ number: CALL_NUMBER });
    expect(res.ok).toBe(true);

    const [row] = calls();
    expect(row.direction).toBe('呼出');
    expect(row.call_status).toBe('ringing');
    expect(row.number).toBe(NORMALIZED_NUMBER);

    expect(h.commands.log).toContain(`ATD${CALL_NUMBER};`);
    const atd = h.commands.log.findIndex((c) => c.startsWith('ATD'));
    expect(h.commands.log.indexOf('AT+QPCMV=1,2')).toBeLessThan(atd);
    const qpcmvAt = h.events.indexOf('cmd:AT+QPCMV=1,2');
    const audioStarts = h.events
      .map((e, i) => ({ e, i }))
      .filter((x) => x.e.startsWith('audio:start'));
    expect(audioStarts).toHaveLength(4);
    expect(audioStarts.every((x) => x.i < qpcmvAt)).toBe(true);

    // 尚未 CLCC active ⇒ 无录音行（绝不在拨号瞬间伪造通话成功）
    expect(recordingCount()).toBe(0);
    expect(h.controller.getState().phase).toBe('dialing');
  });

  it('CLCC stat=0 → active + 录音行；挂断 → ended + 录音 finalized', async () => {
    const h = makeHarness();
    h.commands.clccLines = [`+CLCC: 1,0,0,0,0,"${CALL_NUMBER}",145`];
    await h.controller.start();
    await h.controller.dial({ number: CALL_NUMBER });
    h.timer.advance(1000);
    await flush();

    expect(calls()[0].call_status).toBe('active');
    expect(recordingCount()).toBe(1);
    emitFrames(h.port);
    await flush();

    const res = await h.controller.hangup();
    expect(res.ok).toBe(true);
    expect(h.commands.log).toContain('AT+CHUP');
    expect(h.commands.log).toContain('AT+QPCMV=0');
    expect(calls()[0].call_status).toBe('ended');
    expect(recordings()[0].status).toBe('finalized');
    expect(h.finalizedIds).toHaveLength(1);
  });

  it('BUSY ⇒ busy；不产录音行；后续 NO CARRIER 不覆盖 busy', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.dial({ number: CALL_NUMBER });

    await h.controller.handleUrc({ urc: 'BUSY', text: 'BUSY' });
    expect(calls()[0].call_status).toBe('busy');
    expect(calls()[0].call_end_ms).not.toBeNull();
    expect(recordingCount()).toBe(0);
    expect(h.commands.log).toContain('AT+QPCMV=0');
    expect(h.io.removed.length).toBeGreaterThan(0);

    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });
    expect(calls()[0].call_status).toBe('busy');
  });

  it('NO ANSWER ⇒ no_answer；不产录音行', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.dial({ number: CALL_NUMBER });
    await h.controller.handleUrc({ urc: 'NO_ANSWER', text: 'NO ANSWER' });
    expect(calls()[0].call_status).toBe('no_answer');
    expect(recordingCount()).toBe(0);
  });

  it('ATD 命令失败 ⇒ failed + call_end_ms；不产录音行', async () => {
    const h = makeHarness();
    h.commands.set(`ATD${CALL_NUMBER};`, { status: 'error', lines: [], errorCode: 'CME:11' });
    await h.controller.start();
    const res = await h.controller.dial({ number: CALL_NUMBER });
    failed(res, /CME:11/);
    expect(calls()[0].call_status).toBe('failed');
    expect(calls()[0].call_end_ms).not.toBeNull();
    expect(recordingCount()).toBe(0);
  });

  it('响铃中再拨号 ⇒ 拒绝（单通话控制器）', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    const res = await h.controller.dial({ number: CALL_NUMBER });
    expect(res.ok).toBe(false);
    expect(callCount()).toBe(1);
  });
});

/* ============================== 轮询边界 / 生命周期 ============================== */

describe('CLCC 轮询有界 + dispose', () => {
  it('clccMaxPolls 到顶后不再发 AT+CLCC（仍有 URC 通道）', async () => {
    const h = makeHarness({ clccMaxPolls: 1 });
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });

    h.timer.advance(1000);
    await flush();
    const first = h.commands.log.filter((c) => c === 'AT+CLCC').length;
    expect(first).toBe(1);

    h.timer.advance(5000);
    await flush();
    expect(h.commands.log.filter((c) => c === 'AT+CLCC').length).toBe(1);
  });

  it('dispose 后 RING 不再建行、dial/answer 一律失败', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.dispose();

    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    expect(callCount()).toBe(0);
    const dial = await h.controller.dial({ number: CALL_NUMBER });
    const answer = await h.controller.answer();
    expect(dial.ok).toBe(false);
    expect(answer.ok).toBe(false);
    expect(h.commands.log.some((c) => c.startsWith('ATD'))).toBe(false);
    expect(h.commands.log).not.toContain('ATA');
    expect(h.timer.pendingCount()).toBe(0);
  });

  it('进行中的通话 dispose ⇒ 录音 aborted（非伪造 finalized）+ calls ended', async () => {
    const h = makeHarness();
    h.commands.clccLines = [`+CLCC: 1,1,0,0,0,"${CALL_NUMBER}",145`];
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    await h.controller.answer();
    h.timer.advance(1000);
    await flush();
    emitFrames(h.port);
    await flush();

    await h.controller.dispose();

    expect(calls()[0].call_status).toBe('ended');
    expect(recordings()[0].status).toBe('aborted');
    expect(h.finalizedIds).toEqual([]);
    expect(h.port.stopLog).toHaveLength(4);
  });
});

/* ============================== P1-2 证据保留 ============================== */

describe('P1-2 失败/中断录音：frames>0 保留证据，仅无帧/无行才删', () => {
  it('aborted 且 frames>0 ⇒ 封 WAV 并落 raw/master（状态仍 aborted）', async () => {
    const h = makeHarness();
    await answerActiveCall(h);
    emitFrames(h.port);
    await flush();

    await h.controller.shutdown({ timeoutMs: 1000 });

    const [rec] = recordings();
    expect(rec.status).toBe('aborted');
    expect(rec.raw_path).toBeTruthy();
    expect(rec.master_path).toBe(rec.raw_path);
    expect(h.io.finalizeCalls).toHaveLength(1);
    expect(h.io.files.has(rec.master_path!)).toBe(true);
    expect(h.io.removed).not.toContain(rec.master_path);
    expect(h.finalizedIds).toEqual([]);
  });

  it('输入流运行中失败 ⇒ calls failed + 录音 failed 但证据保留、不入 ASR', async () => {
    const h = makeHarness();
    await answerActiveCall(h);
    emitFrames(h.port);
    await flush();

    h.port.emitInputError(hostMic.id, new Error('mic unplugged'));
    await flush(20);

    expect(calls()[0].call_status).toBe('failed');
    const [rec] = recordings();
    expect(rec.status).toBe('failed');
    expect(rec.raw_path).toBeTruthy();
    expect(rec.master_path).toBe(rec.raw_path);
    expect(h.io.files.has(rec.master_path!)).toBe(true);
    expect(h.io.removed).not.toContain(rec.master_path);
    expect(h.finalizedIds).toEqual([]);
  });

  it('输出流运行中失败 ⇒ calls failed + 录音 failed 但证据保留、不入 ASR', async () => {
    const h = makeHarness();
    await answerActiveCall(h);
    emitFrames(h.port);
    await flush();

    h.port.emitOutputError(hostSpeaker.id, new Error('speaker unplugged'));
    await flush(20);

    expect(calls()[0].call_status).toBe('failed');
    const [rec] = recordings();
    expect(rec.status).toBe('failed');
    expect(rec.master_path).toBeTruthy();
    expect(h.io.files.has(rec.master_path!)).toBe(true);
    expect(h.io.removed).not.toContain(rec.master_path);
    expect(h.finalizedIds).toEqual([]);
  });

  it('封存时 rename 成功但 stat 失败 ⇒ 不丢 master、不删 tmp（无孤儿）', async () => {
    const h = makeHarness();
    h.io.failFinalize = 'after-rename';
    await answerActiveCall(h);
    emitFrames(h.port);
    await flush();

    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });

    const [rec] = recordings();
    expect(rec.status).toBe('finalized');
    expect(rec.master_path).toBeTruthy();
    expect(h.io.files.has(rec.master_path!)).toBe(true);
    expect(h.io.removed).not.toContain(rec.master_path);
  });

  it('封存 rename 前失败 ⇒ 保留 tmp 证据并落路径（状态 failed）', async () => {
    const h = makeHarness();
    h.io.failFinalize = 'before-rename';
    await answerActiveCall(h);
    emitFrames(h.port);
    await flush();

    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });

    const [rec] = recordings();
    expect(rec.status).toBe('failed');
    expect(rec.raw_path).toContain('capturing.wav');
    expect(rec.master_path).toBe(rec.raw_path);
    expect(h.io.files.has(rec.raw_path!)).toBe(true);
    expect(h.io.removed).not.toContain(rec.raw_path);
    expect(h.finalizedIds).toEqual([]);
  });

  it('无帧但有录音行 ⇒ failed + 删 tmp、路径为空（不伪造证据）', async () => {
    const h = makeHarness();
    await answerActiveCall(h);

    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });

    const [rec] = recordings();
    expect(rec.status).toBe('failed');
    expect(rec.raw_path).toBeNull();
    expect(rec.master_path).toBeNull();
    expect(h.io.finalizeCalls).toHaveLength(0);
  });
});

/* ============================== P1-3 有界退出 ============================== */

describe('P1-3 shutdown：停采→封 WAV→写库→CHUP→QPCMV=0，且有界', () => {
  it('命令顺序：封存先于 AT+CHUP，CHUP 先于 AT+QPCMV=0', async () => {
    const h = makeHarness();
    await answerActiveCall(h);
    emitFrames(h.port);
    await flush();

    await h.controller.shutdown({ timeoutMs: 1000 });

    expect(calls()[0].call_status).toBe('ended');
    expect(calls()[0].call_end_ms).not.toBeNull();
    const [rec] = recordings();
    expect(rec.status).toBe('aborted');
    expect(rec.master_path).toBeTruthy();

    const finalizeAt = h.events.indexOf('io:finalize');
    // 启动时已补发过一次 QPCMV=0；这里要看收尾那一次（最后一条）。
    const chupAt = h.events.lastIndexOf('cmd:AT+CHUP');
    const qpcmvOffAt = h.events.lastIndexOf('cmd:AT+QPCMV=0');
    expect(finalizeAt).toBeGreaterThanOrEqual(0);
    expect(chupAt).toBeGreaterThan(finalizeAt);
    expect(qpcmvOffAt).toBeGreaterThan(chupAt);
    expect(h.io.removed).not.toContain(rec.master_path);
  });

  it('CHUP 挂死 ⇒ shutdown 在预算内返回且 DB/录音已落库', async () => {
    const h = makeHarness();
    await answerActiveCall(h);
    emitFrames(h.port);
    await flush();

    h.commands.set('AT+CHUP', () => new Promise<AtCommandResult>(() => {}));
    const p = h.controller.shutdown({ timeoutMs: 400 });
    await flush();
    h.timer.advance(400);
    await p;

    expect(calls()[0].call_status).toBe('ended');
    const [rec] = recordings();
    expect(rec.status).toBe('aborted');
    expect(rec.master_path).toBeTruthy();
  });

  it('启动先补发 QPCMV=0（best-effort），随后配置 CLIP', async () => {
    const h = makeHarness();
    await h.controller.start();
    const offAt = h.commands.log.indexOf('AT+QPCMV=0');
    const clipAt = h.commands.log.indexOf('AT+CLIP=1');
    expect(offAt).toBeGreaterThanOrEqual(0);
    expect(clipAt).toBeGreaterThan(offAt);
  });
});

/* ============================== P2 ============================== */

describe('P2：拒绝竞态、时长、尾帧', () => {
  it('拒接时 NO CARRIER 先到 ⇒ 仍记 rejected（不误记 missed）', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    h.commands.set('AT+CHUP', async () => {
      await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });
      return { status: 'ok', lines: [] };
    });

    const res = await h.controller.reject();
    await flush(20);

    expect(res.ok).toBe(true);
    expect(calls()[0].call_status).toBe('rejected');
    expect(calls()[0].call_end_ms).not.toBeNull();
  });

  it('calls.duration 由 call_end_ms - 起始时刻计算（H:MM:SS）', async () => {
    const h = makeHarness();
    await answerActiveCall(h);
    h.timer.advance(64_000);
    await flush();

    await h.controller.shutdown({ timeoutMs: 1000 });

    expect(calls()[0].duration).toBe('0:01:05');
  });

  it('尾帧在 bridge.stop 时补出 ⇒ 短通话不误判无帧', async () => {
    const h = makeHarness();
    await answerActiveCall(h);
    // 160 字节 = 80 样本/侧（不足 40ms 一帧）：旧实现停桥前读 frames=0 会误 failed
    h.port.emitInput(hostMic.id, Buffer.alloc(160, 7));
    h.port.emitInput(ec20Capture.id, Buffer.alloc(160, 9));
    await flush();

    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });

    const [rec] = recordings();
    expect(rec.status).toBe('finalized');
    expect(rec.captured_sec).toBeGreaterThan(0);
    expect(h.finalizedIds).toHaveLength(1);
  });
});

/* ============================== S3b 终态投影 ============================== */

/**
 * 终态（busy/no_answer/missed/rejected/failed/ended）必须在 idle 后仍可从
 * ec20:callState 读到——旧实现把 call/callStatus 全部清空，渲染层永远看不到
 * 「对方忙/无应答/未接/已拒接/通话失败/已结束」。
 * 终态只保留到下一次拨号/接听/新来电（或控制器重建），绝不把终态伪装成 active。
 */
describe('S3b 终态投影：idle 后保留，下一次通话起点才清', () => {
  function expectTerminal(
    state: Ec20CallStateView,
    status: string,
    reason: string,
  ): void {
    // 当前通话已收口为 idle，终态走独立字段（绝不继续占着 callStatus/active）
    expect(state.phase).toBe('idle');
    expect(state.callId).toBeNull();
    expect(state.callStatus).toBeNull();
    expect(state.terminalStatus).toBe(status);
    expect(state.terminalReason).toBe(reason);
    expect(typeof state.endMs).toBe('number');
    expect(state.endMs).not.toBeNull();
    expect(state.terminalStatus).not.toBe('active');
  }

  it('BUSY ⇒ busy / remote-busy，idle 后可见且与落库 call_end_ms 一致；迟到 URC 不覆盖', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.dial({ number: CALL_NUMBER });
    await h.controller.handleUrc({ urc: 'BUSY', text: 'BUSY' });

    const state = h.controller.getState();
    expectTerminal(state, 'busy', 'remote-busy');
    expect(state.endMs).toBe(calls()[0].call_end_ms);

    // 不是一次性快照：重复读取仍保留
    expect(h.controller.getState().terminalStatus).toBe('busy');
    // 迟到的 NO CARRIER 不得把 busy 改写成 missed/no_answer
    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });
    expectTerminal(h.controller.getState(), 'busy', 'remote-busy');
  });

  it('NO ANSWER ⇒ no_answer / remote-no-answer', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.dial({ number: CALL_NUMBER });
    await h.controller.handleUrc({ urc: 'NO_ANSWER', text: 'NO ANSWER' });

    expectTerminal(h.controller.getState(), 'no_answer', 'remote-no-answer');
    expect(h.controller.getState().endMs).toBe(calls()[0].call_end_ms);
  });

  it('呼入未接（NO CARRIER 未接通）⇒ missed / remote-no-carrier', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });

    expectTerminal(h.controller.getState(), 'missed', 'remote-no-carrier');
  });

  it('已接通后 NO CARRIER ⇒ ended / remote-no-carrier（绝不记成 missed）', async () => {
    const h = makeHarness();
    await answerActiveCall(h);
    emitFrames(h.port);
    await flush();

    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });

    expectTerminal(h.controller.getState(), 'ended', 'remote-no-carrier');
  });

  it('拒接 ⇒ rejected / user-rejected', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });

    const res = await h.controller.reject();
    expect(res.ok).toBe(true);
    expectTerminal(h.controller.getState(), 'rejected', 'user-rejected');
    expect(h.controller.getState().endMs).toBe(calls()[0].call_end_ms);
  });

  it('通话中挂断 ⇒ ended / user-hangup', async () => {
    const h = makeHarness();
    await answerActiveCall(h);
    emitFrames(h.port);
    await flush();

    const res = await h.controller.hangup();
    expect(res.ok).toBe(true);
    expectTerminal(h.controller.getState(), 'ended', 'user-hangup');
  });

  it('ATD 命令失败 ⇒ failed / command-failed；lastError 保留原码', async () => {
    const h = makeHarness();
    h.commands.set(`ATD${CALL_NUMBER};`, { status: 'error', lines: [], errorCode: 'CME:11' });
    await h.controller.start();

    const res = await h.controller.dial({ number: CALL_NUMBER });
    failed(res, /CME:11/);

    const state = h.controller.getState();
    expectTerminal(state, 'failed', 'command-failed');
    expect(state.lastError).toMatch(/CME:11/);
  });

  it('运行中音频失败 ⇒ failed / audio-failed（不把失败通话留在 active）', async () => {
    const h = makeHarness();
    await answerActiveCall(h);
    emitFrames(h.port);
    await flush();

    h.port.emitInputError(hostMic.id, new Error('mic unplugged'));
    await flush(20);

    expectTerminal(h.controller.getState(), 'failed', 'audio-failed');
  });

  it('退出收尾结束通话 ⇒ ended / shutdown（终态不被 shutdown 清掉）', async () => {
    const h = makeHarness();
    await answerActiveCall(h);
    emitFrames(h.port);
    await flush();

    await h.controller.shutdown({ timeoutMs: 1000 });

    expectTerminal(h.controller.getState(), 'ended', 'shutdown');
  });

  it('下一次拨号清掉上一条终态（terminalStatus/reason/endMs 全清）', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.dial({ number: CALL_NUMBER });
    await h.controller.handleUrc({ urc: 'BUSY', text: 'BUSY' });
    expectTerminal(h.controller.getState(), 'busy', 'remote-busy');

    const res = await h.controller.dial({ number: CALL_NUMBER });
    expect(res.ok).toBe(true);
    const state = h.controller.getState();
    expect(state.phase).toBe('dialing');
    expect(state.terminalStatus).toBeNull();
    expect(state.terminalReason).toBeNull();
    expect(state.endMs).toBeNull();
  });

  it('新一轮来电清掉上一条终态（不让旧结果混进新来电）', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });
    expectTerminal(h.controller.getState(), 'missed', 'remote-no-carrier');

    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    const state = h.controller.getState();
    expect(state.phase).toBe('incoming');
    expect(state.terminalStatus).toBeNull();
    expect(state.terminalReason).toBeNull();
    expect(state.endMs).toBeNull();
  });
});

/* ==================== 终态号码投影（terminalNumber） ==================== */

/**
 * 用户要求「上一条通话『来电号码』未接」这种文案：终态必须同时保留**号码**，
 * 否则 idle 后只剩状态词，渲染层无从拼出「谁打来的」。
 * 口径与 terminalStatus/terminalReason/endMs 完全一致：
 *  - 结束瞬间从当前 calls 行取号码（+CLIP 已回填则用回填值，未回填如实「未知」）；
 *  - 跨 idle 保留（重复读取仍是同一号码）；
 *  - 只在下一次拨号/接听/新来电（clearTerminal）清空。
 */
describe('终态号码投影（terminalNumber）：结束即记住，idle 保留，下一次通话起点清空', () => {
  it('呼入未接（missed）⇒ terminalNumber=来电号码，idle 后重复读取仍保留', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    await h.controller.handleUrc({
      urc: 'CLIP',
      text: '+CLIP: "+8613800138000",145',
      fields: { number: CALL_NUMBER },
    });
    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });

    const state = h.controller.getState();
    expect(state.phase).toBe('idle');
    expect(state.terminalStatus).toBe('missed');
    expect(state.terminalNumber).toBe(NORMALIZED_NUMBER);
    // 不是一次性快照：重复读取仍保留同一条终态的号码
    expect(h.controller.getState().terminalNumber).toBe(NORMALIZED_NUMBER);
  });

  it('呼入拒接（rejected）⇒ terminalNumber=来电号码', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    await h.controller.handleUrc({
      urc: 'CLIP',
      text: '+CLIP: "+8613800138000",145',
      fields: { number: CALL_NUMBER },
    });

    expect((await h.controller.reject()).ok).toBe(true);

    const state = h.controller.getState();
    expect(state.terminalStatus).toBe('rejected');
    expect(state.terminalNumber).toBe(NORMALIZED_NUMBER);
  });

  it('呼入已接通后 NO CARRIER（ended）⇒ terminalNumber=来电号码', async () => {
    const h = makeHarness();
    await answerActiveCall(h);
    expect(calls()[0].call_status).toBe('active');
    emitFrames(h.port);
    await flush();

    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });

    const state = h.controller.getState();
    expect(state.terminalStatus).toBe('ended');
    expect(state.terminalNumber).toBe(NORMALIZED_NUMBER);
  });

  it('呼出未接通 NO CARRIER（no_answer）⇒ terminalNumber=拨出号码', async () => {
    const h = makeHarness();
    await h.controller.start();
    expect((await h.controller.dial({ number: CALL_NUMBER })).ok).toBe(true);
    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });

    const state = h.controller.getState();
    expect(state.terminalStatus).toBe('no_answer');
    expect(state.terminalNumber).toBe(NORMALIZED_NUMBER);
  });

  it('+CLIP 未到达即结束 ⇒ terminalNumber 如实「未知」（不编造号码）', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });

    const state = h.controller.getState();
    expect(state.terminalStatus).toBe('missed');
    expect(state.terminalNumber).toBe('未知');
  });

  it('下一次拨号清空 terminalNumber（与 terminalStatus 同一生命周期）', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    await h.controller.handleUrc({ urc: 'NO_CARRIER', text: 'NO CARRIER' });
    expect(h.controller.getState().terminalNumber).toBe('未知');

    expect((await h.controller.dial({ number: CALL_NUMBER })).ok).toBe(true);
    const state = h.controller.getState();
    expect(state.phase).toBe('dialing');
    expect(state.terminalStatus).toBeNull();
    expect(state.terminalNumber).toBeNull();
  });

  it('新一轮来电清空 terminalNumber（旧结果不得混进新来电）', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    await h.controller.handleUrc({
      urc: 'CLIP',
      text: '+CLIP: "+8613800138000",145',
      fields: { number: CALL_NUMBER },
    });
    await h.controller.reject();
    expect(h.controller.getState().terminalNumber).toBe(NORMALIZED_NUMBER);

    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    const state = h.controller.getState();
    expect(state.phase).toBe('incoming');
    expect(state.terminalStatus).toBeNull();
    expect(state.terminalNumber).toBeNull();
  });

  it('通话进行中 terminalNumber 为 null（只在结束后投影）', async () => {
    const h = makeHarness();
    await answerActiveCall(h);
    expect(h.controller.getState().phase).toBe('active');
    expect(h.controller.getState().terminalNumber).toBeNull();
  });
});

/* ==================== 来电通知回调（onIncomingCall） ==================== */

/**
 * Windows 本地通知的**唯一触发点**：控制器在每个新来电 RING 落库后回调一次。
 *  - 重复 RING / 呼叫等待（phase != idle）/ 接听动作都不得再触发；
 *  - +CLIP 已先到 ⇒ 事件携带归一号码；RING 后才到的 +CLIP 只回填，不补发通知；
 *  - 回调异常隔离：绝不阻断 calls 行落库/响铃。
 */
describe('onIncomingCall：每个新来电 RING 恰好一次', () => {
  it('RING 建行后回调一次（号码未知如实「未知」）；重复 RING/接听不重复回调', async () => {
    const h = makeHarness();
    await h.controller.start();

    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    expect(h.incomingCalls).toHaveLength(1);
    expect(h.incomingCalls[0]).toEqual({
      callId: calls()[0].id,
      number: '未知',
      displayName: DISPLAY,
      startedAtMs: START_MS,
    });

    // 重复 RING（同一通电话的后续振铃）不得再弹通知
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    expect(h.incomingCalls).toHaveLength(1);

    // 接听动作不是新来电
    expect((await h.controller.answer()).ok).toBe(true);
    expect(h.incomingCalls).toHaveLength(1);
  });

  it('+CLIP 先于 RING ⇒ 事件携带归一号码；RING 后到的 +CLIP 不补发通知', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.handleUrc({
      urc: 'CLIP',
      text: '+CLIP: "+8613800138000",145',
      fields: { number: CALL_NUMBER },
    });
    expect(h.incomingCalls).toHaveLength(0); // 没有 RING 就不算新来电

    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    expect(h.incomingCalls).toHaveLength(1);
    expect(h.incomingCalls[0].number).toBe(NORMALIZED_NUMBER);

    await h.controller.handleUrc({
      urc: 'CLIP',
      text: '+CLIP: "+8613800138000",145',
      fields: { number: CALL_NUMBER },
    });
    expect(h.incomingCalls).toHaveLength(1);
    expect(calls()[0].number).toBe(NORMALIZED_NUMBER);
  });

  it('通话中（active）再来的 RING（呼叫等待）不触发通知', async () => {
    const h = makeHarness();
    await answerActiveCall(h);
    expect(h.incomingCalls).toHaveLength(1);

    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    expect(h.incomingCalls).toHaveLength(1);
    expect(h.controller.getState().phase).toBe('active');
  });

  it('回调抛错被隔离：RING 仍落库、仍响铃、错误进 onError', async () => {
    const h = makeHarness({
      onIncomingCall: () => {
        throw new Error('notify boom');
      },
    });
    await h.controller.start();

    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });

    expect(h.incomingCalls).toHaveLength(1);
    expect(callCount()).toBe(1);
    expect(calls()[0].call_status).toBe('ringing');
    expect(h.controller.getState().phase).toBe('incoming');
    expect(h.errors.some((e) => /notify boom/.test(e.message))).toBe(true);
  });
});

/* ==================== EC20 通话结果口径：拒接 vs 挂断 ==================== */

/**
 * 生产事故（call id 28408）：呼入振铃中用户操作结束，DB 写 rejected，但通话页
 * 只渲染方向+时长 ⇒ 看起来像「已接通 8 秒」。本组钉死**用户结束动作**的诚实终态：
 *   - reject()（明确拒接）                     ⇒ rejected；
 *   - hangup() 而振铃中尚未接听（ringing）      ⇒ rejected（等价拒接，不是 missed/ended）；
 *   - answer() 已发 ATA 但 CLCC 尚未 promote active（answering）⇒ failed（未接通：
 *     接听动作已发生但通话从未建立；既不写成 rejected=用户拒接，也不写成 ended=已通话）；
 *   - 已接通（active）后 hangup()               ⇒ ended。
 * 四条路径都必须保留 call_end_ms 与 duration，且终态投影同口径。
 */
describe('用户结束通话的终态口径：拒接 / 响铃挂断 / 接听后未接通 / 已接通挂断', () => {
  it('reject()（振铃中拒接）⇒ rejected / user-rejected', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });

    const res = await h.controller.reject();
    expect(res.ok).toBe(true);

    const [row] = calls();
    expect(row.call_status).toBe('rejected');
    expect(row.call_end_ms).toBe(START_MS);
    expect(row.duration).toBe('0:00:00');
    const state = h.controller.getState();
    expect(state.phase).toBe('idle');
    expect(state.terminalStatus).toBe('rejected');
    expect(state.terminalReason).toBe('user-rejected');
    expect(state.endMs).toBe(row.call_end_ms);
  });

  it('hangup()（振铃中未接听直接挂断）⇒ rejected / user-rejected（不写 missed/ended）', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });

    const res = await h.controller.hangup();
    expect(res.ok).toBe(true);
    expect(h.commands.log).toContain('AT+CHUP');

    const [row] = calls();
    expect(row.call_status).toBe('rejected');
    expect(row.call_status).not.toBe('missed');
    expect(row.call_status).not.toBe('ended');
    expect(row.call_end_ms).toBe(START_MS);
    expect(recordingCount()).toBe(0);
    const state = h.controller.getState();
    expect(state.terminalStatus).toBe('rejected');
    expect(state.terminalReason).toBe('user-rejected');
    expect(state.endMs).toBe(row.call_end_ms);
  });

  it('接听已发 ATA 但 CLCC 尚未 active 时 hangup() ⇒ failed / user-hangup（未接通，不是 rejected/ended）', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });

    const answered = await h.controller.answer();
    expect(answered.ok).toBe(true);
    // ATA 已成功、CLCC 尚未 promote：阶段仍是 answering，DB 仍是 ringing。
    expect(h.controller.getState().phase).toBe('answering');
    expect(calls()[0].call_status).toBe('ringing');
    expect(h.commands.log).toContain('ATA');

    h.timer.advance(3_000);
    await flush();

    const res = await h.controller.hangup();
    expect(res.ok).toBe(true);

    const [row] = calls();
    expect(row.call_status).toBe('failed');
    expect(row.call_status).not.toBe('rejected');
    expect(row.call_status).not.toBe('ended');
    expect(row.call_end_ms).toBe(START_MS + 3_000);
    expect(row.duration).toBe('0:00:03');
    expect(recordingCount()).toBe(0);

    const state = h.controller.getState();
    expect(state.phase).toBe('idle');
    expect(state.terminalStatus).toBe('failed');
    expect(state.terminalReason).toBe('user-hangup');
    expect(state.endMs).toBe(row.call_end_ms);
  });

  it('active 后 hangup() ⇒ ended / user-hangup，duration/call_end_ms 保留', async () => {
    const h = makeHarness();
    await answerActiveCall(h);
    expect(calls()[0].call_status).toBe('active');

    h.timer.advance(5_000);
    await flush();

    const res = await h.controller.hangup();
    expect(res.ok).toBe(true);

    const [row] = calls();
    expect(row.call_status).toBe('ended');
    expect(row.call_end_ms).toBe(START_MS + 6_000);
    expect(row.duration).toBe('0:00:06');
    const state = h.controller.getState();
    expect(state.terminalStatus).toBe('ended');
    expect(state.terminalReason).toBe('user-hangup');
    expect(state.endMs).toBe(row.call_end_ms);
  });
});

/* ==================== P1：ended 只能代表已接通（外呼取消 / 退出收尾） ==================== */

/**
 * 评审 P1（卡重设计核心整改）：
 *   - 外呼拨号/响铃中用户取消（从未 active）旧口径写 ended ⇒ 通话页显示绿色
 *     「已接通」。必须写 no_answer（未接通族），CallsPage 视图不得为 success；
 *   - doShutdown 旧口径自写「active→ended / 呼入→missed / 其余→ended」：
 *     呼入已 ATA 但未 active 时谎报 missed，外呼取消谎报 ended。必须复用
 *     hangupTerminalStatus，与用户挂断同口径。
 * 交叉层断言：落库 call_status → callStatusView（CallsPage 唯一出处）绝不染绿。
 */
describe('P1 修复：ended 只能代表已接通（外呼取消 / 退出收尾复用 hangup 口径）', () => {
  /** 测试夹具的 call_status 是 DB 裸串；显式收窄到闭集再喂渲染层唯一出处。 */
  function viewOf(row: CallRow) {
    return callStatusView({ call_status: row.call_status as CallRowStatus | null });
  }

  function expectNotAnsweredDisplay(row: CallRow): void {
    const view = viewOf(row);
    expect(view).not.toBeNull();
    expect(view?.answered).toBe(false);
    expect(view?.tagType).not.toBe('success');
    expect(view?.label).not.toBe('已接通');
  }

  it('外呼拨号中（未 active）hangup ⇒ no_answer / user-hangup，CallsPage 不为绿', async () => {
    const h = makeHarness();
    await h.controller.start();
    expect((await h.controller.dial({ number: CALL_NUMBER })).ok).toBe(true);
    expect(calls()[0].call_status).toBe('ringing');
    expect(h.controller.getState().phase).toBe('dialing');

    const res = await h.controller.hangup();
    expect(res.ok).toBe(true);
    expect(h.commands.log).toContain('AT+CHUP');

    const [row] = calls();
    expect(row.call_status).toBe('no_answer');
    expect(row.call_status).not.toBe('ended');
    expect(row.call_end_ms).not.toBeNull();
    expect(recordingCount()).toBe(0);

    const state = h.controller.getState();
    expect(state.phase).toBe('idle');
    expect(state.terminalStatus).toBe('no_answer');
    expect(state.terminalReason).toBe('user-hangup');
    expect(state.endMs).toBe(row.call_end_ms);
    expectNotAnsweredDisplay(row);
  });

  it('退出收尾：呼入振铃中 shutdown ⇒ rejected / shutdown（复用 hangup 口径，不写 missed/ended）', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });

    await h.controller.shutdown({ timeoutMs: 1000 });

    const [row] = calls();
    expect(row.call_status).toBe('rejected');
    expect(row.call_status).not.toBe('missed');
    expect(row.call_status).not.toBe('ended');
    expect(row.call_end_ms).not.toBeNull();

    const state = h.controller.getState();
    expect(state.terminalStatus).toBe('rejected');
    expect(state.terminalReason).toBe('shutdown');
    expect(state.endMs).toBe(row.call_end_ms);
    expectNotAnsweredDisplay(row);
  });

  it('退出收尾：呼入已 ATA 但未 active ⇒ failed / shutdown（不是 missed）', async () => {
    const h = makeHarness();
    await h.controller.start();
    await h.controller.handleUrc({ urc: 'RING', text: 'RING' });
    expect((await h.controller.answer()).ok).toBe(true);
    // ATA 已成功但 CLCC 尚未 promote：DB 仍是 ringing、阶段 answering。
    expect(calls()[0].call_status).toBe('ringing');
    expect(h.controller.getState().phase).toBe('answering');

    await h.controller.shutdown({ timeoutMs: 1000 });

    const [row] = calls();
    expect(row.call_status).toBe('failed');
    expect(row.call_status).not.toBe('missed');
    expect(row.call_status).not.toBe('ended');
    expect(recordingCount()).toBe(0);

    const state = h.controller.getState();
    expect(state.terminalStatus).toBe('failed');
    expect(state.terminalReason).toBe('shutdown');
    expect(state.endMs).toBe(row.call_end_ms);
    expectNotAnsweredDisplay(row);
  });

  it('退出收尾：呼出拨号中 shutdown ⇒ no_answer / shutdown（不是 ended）', async () => {
    const h = makeHarness();
    await h.controller.start();
    expect((await h.controller.dial({ number: CALL_NUMBER })).ok).toBe(true);

    await h.controller.shutdown({ timeoutMs: 1000 });

    const [row] = calls();
    expect(row.call_status).toBe('no_answer');
    expect(row.call_status).not.toBe('ended');

    const state = h.controller.getState();
    expect(state.terminalStatus).toBe('no_answer');
    expect(state.terminalReason).toBe('shutdown');
    expectNotAnsweredDisplay(row);
  });

  it('退出收尾：已接通（active）shutdown ⇒ ended / shutdown，通话页为已接通', async () => {
    const h = makeHarness();
    await answerActiveCall(h);
    emitFrames(h.port);
    await flush();

    await h.controller.shutdown({ timeoutMs: 1000 });

    const [row] = calls();
    expect(row.call_status).toBe('ended');
    const state = h.controller.getState();
    expect(state.terminalStatus).toBe('ended');
    expect(state.terminalReason).toBe('shutdown');
    const view = viewOf(row);
    expect(view?.answered).toBe(true);
    expect(view?.tagType).toBe('success');
    expect(view?.label).toBe('已接通');
  });
});