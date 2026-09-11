/**
 * call_recordings 持久层单测：临时 SQLite + 注入删文件回调，
 * 不依赖 electron / 网络 / 真实设备。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { CREATE_CASES_TABLE } from '../src/db/schema.js';
import {
  applySettingsDefaults,
  assignCase,
  callRecordingsForCase,
  confirmCallRecording,
  deleteCallRecording,
  ensureCallRecordingSchema,
  finalizeRecording,
  findCallIdNear,
  getCallRecording,
  insertCapturing,
  listCallRecordings,
  markAbortedOnBoot,
  pendingAsrIds,
  promoteToFinalized,
  purgeExpiredRaw,
  setAsrStatus,
  statsCallRecordings,
  storageStats,
  updateAsr,
} from '../src/db/callRecordingService.js';

let tmpDir: string;
let dbFile: string;

/** 最小 calls 表（database.js 里 finalize 只会碰 recording_file） */
const CREATE_CALLS_MIN = `
  CREATE TABLE IF NOT EXISTS calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    time TEXT, direction TEXT, number TEXT, duration TEXT,
    device_id TEXT, recording_file TEXT, android_id TEXT
  )
`;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-db-'));
  dbFile = path.join(tmpDir, 'test.db');
  const db = new Database(dbFile);
  db.exec(CREATE_CALLS_MIN);
  db.exec(CREATE_CASES_TABLE);
  ensureCallRecordingSchema(db);
  db.close();
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** 造一条正在采集的记录 */
function seed(over: Partial<Parameters<typeof insertCapturing>[0]> = {}) {
  return insertCapturing(
    {
      device_serial: over.device_serial ?? 'R5CN90784DH',
      device_name: over.device_name ?? '星云',
      number: over.number ?? '02112368',
      direction: over.direction ?? 'out',
      call_start_ms: over.call_start_ms ?? 1789090927969,
      audio_source: over.audio_source ?? 'voice-call',
      tmp_path: over.tmp_path ?? path.join(tmpDir, 'cap.raw.wav'),
      ...('sim_slot' in over ? { sim_slot: over.sim_slot } : {}),
    },
    dbFile,
  );
}

function seedFinalized(over: {
  serial?: string;
  startMs?: number;
  number?: string;
  keep?: 0 | 1 | null;
  caseId?: number | null;
} = {}) {
  const id = seed({ device_serial: over.serial, number: over.number, call_start_ms: over.startMs });
  finalizeRecording(
    id,
    {
      status: 'finalized',
      call_end_ms: (over.startMs ?? 1789090927969) + 38000,
      bill_duration_sec: 38,
      captured_sec: 33.2,
      raw_path: path.join(tmpDir, `${id}.raw.wav`),
      raw_size: 1_000_000,
      raw_sha256: 'a'.repeat(64),
      master_path: path.join(tmpDir, `${id}.wav`),
      master_size: 500_000,
      master_sha256: 'b'.repeat(64),
      sample_rate: 16000,
      channels: 1,
      raw_expires_ms: Date.now() + 7 * 864e5,
    },
    dbFile,
  );
  if (over.keep !== null && over.keep !== undefined) {
    confirmCallRecording(id, { keep: over.keep, caseId: over.caseId ?? null }, dbFile);
  }
  return id;
}

describe('建表与幂等', () => {
  it('重复执行 DDL 不报错，索引齐全', () => {
    const db = new Database(dbFile);
    expect(() => ensureCallRecordingSchema(db)).not.toThrow();
    expect(() => ensureCallRecordingSchema(db)).not.toThrow();
    const idx = (db.prepare("PRAGMA index_list('call_recordings')").all() as Array<{ name: string }>).map(
      (r) => r.name,
    );
    for (const want of ['idx_cr_dev_time', 'idx_cr_pending', 'idx_cr_asr', 'idx_cr_case', 'idx_cr_call']) {
      expect(idx).toContain(want);
    }
    db.close();
  });

  it('applySettingsDefaults 补齐默认值并夹住非法数值', () => {
    const d = applySettingsDefaults({ rawKeepDays: -5, asrMaxSec: 1, enabled: true });
    expect(d.enabled).toBe(true);
    expect(d.source).toBe('voice-call');
    expect(d.rawKeepDays).toBe(0); // 负数夹到 0（0 = 不留原始件）
    expect(d.asrMaxSec).toBe(10); // 下限 10 秒，避免退化成一个字节的分片
    expect(d.asrEnabled).toBe(false);
    const empty = applySettingsDefaults({});
    expect(empty.rawKeepDays).toBe(7);
    expect(empty.asrLanguage).toBe('zh');
  });
});

describe('采集 → 封存 → 确认 → 归案 全链路', () => {
  it('insertCapturing 立刻可见为 capturing，且不会污染 pending 队列', () => {
    const id = seed();
    const row = getCallRecording(id, dbFile)!;
    expect(row.status).toBe('capturing');
    expect(row.device_serial).toBe('R5CN90784DH');
    expect(row.keep_decision).toBeNull();
    expect(row.asr_status).toBe('none');
    expect(pendingAsrIds(10, dbFile)).not.toContain(id);
  });

  it('finalize 落齐字段并回填 calls.recording_file', () => {
    const callId = (() => {
      const db = new Database(dbFile);
      const r = db
        .prepare("INSERT INTO calls (time, number, device_id, android_id) VALUES ('2026-09-11 09:55:27','02112368','dev-1','123')")
        .run();
      db.close();
      return Number(r.lastInsertRowid);
    })();
    const id = seed();
    finalizeRecording(
      id,
      {
        status: 'finalized',
        call_id: callId,
        android_call_id: '123',
        master_path: 'D:/录音/1.wav',
        master_size: 111,
        master_sha256: 'c'.repeat(64),
        captured_sec: 33.2,
      },
      dbFile,
    );
    const row = getCallRecording(id, dbFile)!;
    expect(row.status).toBe('finalized');
    expect(row.call_id).toBe(callId);
    const db = new Database(dbFile);
    const call = db.prepare('SELECT recording_file FROM calls WHERE id = ?').get(callId) as {
      recording_file: string;
    };
    db.close();
    expect(call.recording_file).toBe('D:/录音/1.wav');
  });

  it('integrity_json 是合并写而非覆盖', () => {
    const id = seed();
    finalizeRecording(id, { status: 'finalized', integrity: { conflictSuspect: true } }, dbFile);
    finalizeRecording(id, { integrity: { repaired: true } }, dbFile);
    const j = JSON.parse(getCallRecording(id, dbFile)!.integrity_json!);
    expect(j).toMatchObject({ conflictSuspect: true, repaired: true });
  });

  it.each([
    [1, 'finalized'],
    [0, 'discarded'],
  ] as const)('人工确认 keep=%i → status=%s', (keep, expectedStatus) => {
    const id = seedFinalized();
    confirmCallRecording(id, { keep }, dbFile);
    const row = getCallRecording(id, dbFile)!;
    expect(row.keep_decision).toBe(keep);
    expect(row.status).toBe(expectedStatus);
  });

  it('人工校订转写：改了文本才写 note，未改不动 note', () => {
    const id = seedFinalized();
    updateAsr(id, { asr_status: 'done', asr_text: '原文' }, dbFile);
    confirmCallRecording(id, { keep: 1, asrText: '原文' }, dbFile);
    expect(getCallRecording(id, dbFile)!.note).toBeNull();
    confirmCallRecording(id, { keep: 1, asrText: '校订后' }, dbFile);
    const row = getCallRecording(id, dbFile)!;
    expect(row.asr_text).toBe('校订后');
    expect(row.note).toContain('人工校订');
  });

  it('assignCase 与 callRecordingsForCase 只暴露已保存的', () => {
    const db = new Database(dbFile);
    const caseId = Number(
      db.prepare("INSERT INTO cases (case_number, case_type, stage, status) VALUES ('（2026）沪01民初1号','civil','first_trial','active')").run()
        .lastInsertRowid,
    );
    db.close();
    const kept = seedFinalized();
    const notKept = seedFinalized();
    confirmCallRecording(kept, { keep: 1, caseId }, dbFile);
    assignCase(notKept, caseId, dbFile); // 归案但未确认保存
    const list = callRecordingsForCase(caseId, dbFile);
    expect(list.map((r) => r.id)).toEqual([kept]);
  });
});

describe('多手机隔离（核心维度）', () => {
  it('同一号码不同 serial 互不串', () => {
    const a = seedFinalized({ serial: 'SERIAL_A' });
    const b = seedFinalized({ serial: 'SERIAL_B' });
    const ra = listCallRecordings({ deviceSerial: 'SERIAL_A' }, dbFile);
    expect(ra.rows.map((r) => r.id)).toEqual([a]);
    expect(ra.total).toBe(1);
    expect(listCallRecordings({ deviceSerial: 'SERIAL_B' }, dbFile).rows.map((r) => r.id)).toEqual([b]);
    expect(listCallRecordings({}, dbFile).total).toBe(2);
    expect(getCallRecording(a, dbFile)!.device_serial).toBe('SERIAL_A');
  });

  it('sim_slot 与本机号码被如实记录（双卡取证要能区分线路）', () => {
    const id = insertCapturing(
      { device_serial: 'S1', call_start_ms: 1, sim_slot: 1, phone_number_owner: '13800000000' },
      dbFile,
    );
    const row = getCallRecording(id, dbFile)!;
    expect(row.sim_slot).toBe(1);
    expect(row.phone_number_owner).toBe('13800000000');
  });

  it('storageStats 按设备分列', () => {
    seedFinalized({ serial: 'S1' });
    seedFinalized({ serial: 'S1' });
    seedFinalized({ serial: 'S2' });
    const s = storageStats(dbFile);
    expect(s.masterBytes).toBe(1_500_000);
    expect(s.rawBytes).toBe(3_000_000);
    expect(s.byDevice).toHaveLength(2);
    expect(s.byDevice[0]).toMatchObject({ device_serial: 'S1', files: 2, bytes: 3_000_000 });
  });
});

describe('列表查询', () => {
  it('关键词命中号码与转写文本', () => {
    const a = seedFinalized({ number: '13900001111' });
    const b = seedFinalized({ number: '02112368' });
    updateAsr(b, { asr_text: '案件查询请按一' }, dbFile);
    expect(listCallRecordings({ q: '1390' }, dbFile).rows.map((r) => r.id)).toEqual([a]);
    // 文本命中（与号码列无关，证明 asr_text 进入可检索范围）
    expect(listCallRecordings({ q: '请按一' }, dbFile).rows.map((r) => r.id)).toEqual([b]);
    expect(listCallRecordings({ q: '案件' }, dbFile).total).toBe(1);
    expect(listCallRecordings({ q: '查无此词' }, dbFile).total).toBe(0);
  });

  it('时间窗、分页、排序方向', () => {
    seedFinalized({ startMs: 1000 });
    seedFinalized({ startMs: 2000 });
    const c = seedFinalized({ startMs: 3000 });
    expect(listCallRecordings({ fromMs: 2000 }, dbFile).rows.map((r) => r.call_start_ms)).toEqual([3000, 2000]);
    expect(listCallRecordings({ toMs: 2000 }, dbFile).total).toBe(2);
    const asc = listCallRecordings({ order: 'asc', limit: 2 }, dbFile);
    expect(asc.rows.map((r) => r.call_start_ms)).toEqual([1000, 2000]);
    expect(asc.total).toBe(3);
    expect(listCallRecordings({ limit: 1, offset: 2, order: 'asc' }, dbFile).rows.map((r) => r.id)).toEqual([c]);
    // DESC 下 offset=2 拿到的是最旧一条
    expect(listCallRecordings({ limit: 1, offset: 2 }, dbFile).rows.map((r) => r.call_start_ms)).toEqual([1000]);
  });

  it('pendingOnly 排除未封存与已决策', () => {
    const pending = seedFinalized();
    const decided = seedFinalized();
    confirmCallRecording(decided, { keep: 1 }, dbFile);
    const stillCapturing = seed();
    const ids = listCallRecordings({ pendingOnly: true }, dbFile).rows.map((r) => r.id);
    expect(ids).toEqual([pending]);
    expect(ids).not.toContain(stillCapturing);
  });

  it('stats 各计数自洽', () => {
    seedFinalized();
    const kept = seedFinalized();
    const dropped = seedFinalized();
    confirmCallRecording(kept, { keep: 1 }, dbFile);
    confirmCallRecording(dropped, { keep: 0 }, dbFile);
    setAsrStatus(kept, 'running', dbFile);
    updateAsr(dropped, { asr_status: 'failed' }, dbFile);
    const s = statsCallRecordings(dbFile);
    expect(s.total).toBe(3);
    expect(s.pending).toBe(1);
    expect(s.kept).toBe(1);
    expect(s.discarded).toBe(1);
    expect(s.asrRunning).toBe(1);
    expect(s.asrFailed).toBe(1);
  });
});

describe('ASR 队列取数', () => {
  it('只取已封存且未决策丢弃的，按时间正序', () => {
    const old = seedFinalized({ startMs: 100 });
    const newer = seedFinalized({ startMs: 200 });
    const dropped = seedFinalized({ startMs: 300 });
    confirmCallRecording(dropped, { keep: 0 }, dbFile);
    const capturing = seed();
    expect(pendingAsrIds(10, dbFile)).toEqual([old, newer]);
    setAsrStatus(old, 'running', dbFile);
    expect(pendingAsrIds(10, dbFile)).toEqual([newer]);
    updateAsr(newer, { asr_status: 'done' }, dbFile);
    expect(pendingAsrIds(10, dbFile)).toEqual([]);
    expect(getCallRecording(capturing, dbFile)!.status).toBe('capturing');
  });

  it('退避未到期的不取；到期后可取', () => {
    const id = seedFinalized();
    updateAsr(id, { asr_status: 'failed', asr_next_retry_ms: Date.now() + 60_000, asr_attempts: 1 }, dbFile);
    expect(pendingAsrIds(10, dbFile)).toEqual([]);
    updateAsr(id, { asr_next_retry_ms: Date.now() - 1 }, dbFile);
    expect(pendingAsrIds(10, dbFile)).toEqual([id]);
  });

  it('limit 生效', () => {
    seedFinalized({ startMs: 1 });
    seedFinalized({ startMs: 2 });
    expect(pendingAsrIds(1, dbFile)).toHaveLength(1);
  });
});

describe('updateAsr 局部更新', () => {
  it('未传的列保持原值', () => {
    const id = seedFinalized();
    updateAsr(id, { asr_status: 'done', asr_text: '甲', asr_tokens: 10 }, dbFile);
    updateAsr(id, { asr_status: 'failed', asr_error: 'boom' }, dbFile);
    const row = getCallRecording(id, dbFile)!;
    expect(row.asr_status).toBe('failed');
    expect(row.asr_text).toBe('甲'); // 未被覆盖
    expect(row.asr_tokens).toBe(10);
    expect(row.asr_error).toBe('boom');
  });

  it('空 patch 不报错', () => {
    const id = seedFinalized();
    const before = getCallRecording(id, dbFile)!.updated_at;
    updateAsr(id, {}, dbFile);
    expect(getCallRecording(id, dbFile)!.updated_at).toBe(before);
  });
});

describe('启动恢复与原始件清理', () => {
  it('残留 capturing 全部标 aborted，并可修复升级为 finalized', () => {
    const a = seed();
    const b = seed();
    const r = markAbortedOnBoot(dbFile);
    expect(r.markedAborted).toBe(2);
    expect(new Set(r.ids)).toEqual(new Set([a, b]));
    expect(getCallRecording(a, dbFile)!.status).toBe('aborted');
    promoteToFinalized(a, { captured_sec: 12.5, integrity: { repaired: true } }, dbFile);
    const row = getCallRecording(a, dbFile)!;
    expect(row.status).toBe('finalized');
    expect(JSON.parse(row.integrity_json!).repaired).toBe(true);
  });

  it('只删到期原始件，保留 sha256 与主档；未到期不动', () => {
    const expiring = seedFinalized();
    const staying = seedFinalized();
    updateAsr(expiring, {}, dbFile);
    finalizeRecording(expiring, { raw_expires_ms: Date.now() - 1000 }, dbFile);
    finalizeRecording(staying, { raw_expires_ms: Date.now() + 864e5 }, dbFile);
    const deleted: string[] = [];
    const res = purgeExpiredRaw({ removeFile: (p) => deleted.push(p) }, dbFile);
    expect(res.deletedFiles).toBe(1);
    expect(res.clearedPaths).toBe(1);
    expect(res.errors).toEqual([]);
    expect(deleted).toHaveLength(1);
    const gone = getCallRecording(expiring, dbFile)!;
    expect(gone.raw_path).toBeNull();
    expect(gone.raw_size).toBeNull();
    expect(gone.raw_sha256).toBe('a'.repeat(64)); // 证据链不随文件删除而丢
    expect(gone.master_path).toBeTruthy();
    expect(getCallRecording(staying, dbFile)!.raw_path).toBeTruthy();
  });

  it('删不掉文件时不清路径，下次仍会重试', () => {
    const id = seedFinalized();
    finalizeRecording(id, { raw_expires_ms: 1 }, dbFile);
    const res = purgeExpiredRaw(
      {
        removeFile: () => {
          throw new Error('EBUSY');
        },
      },
      dbFile,
    );
    expect(res.deletedFiles).toBe(0);
    expect(res.errors[0]).toContain('EBUSY');
    expect(getCallRecording(id, dbFile)!.raw_path).toBeTruthy();
    expect(purgeExpiredRaw({ removeFile: () => undefined }, dbFile).deletedFiles).toBe(1);
  });

  it('deleteCallRecording 同时删两个文件并移除记录', () => {
    const id = seedFinalized();
    const removed: string[] = [];
    const r = deleteCallRecording(id, (p) => removed.push(p), dbFile);
    expect(removed).toHaveLength(2);
    expect(r.masterPath).toBeTruthy();
    expect(getCallRecording(id, dbFile)).toBeNull();
  });
});

describe('findCallIdNear', () => {
  it('优先 android_id，退化到号码+设备+时间', () => {
    const db = new Database(dbFile);
    const byAndroid = Number(
      db.prepare("INSERT INTO calls (time, number, device_id, android_id) VALUES ('T1','999','dev-9','A1')").run()
        .lastInsertRowid,
    );
    const byNumber = Number(
      db.prepare("INSERT INTO calls (time, number, device_id, android_id) VALUES ('T2','02112368','dev-8',NULL)").run()
        .lastInsertRowid,
    );
    db.close();
    expect(findCallIdNear({ android_id: 'A1', timeLike: 'T1' }, dbFile)).toBe(byAndroid);
    expect(findCallIdNear({ number: '02112368', device_id: 'dev-8', timeLike: 'T2' }, dbFile)).toBe(byNumber);
    expect(findCallIdNear({ number: '02112368', device_id: 'dev-8', timeLike: 'T9' }, dbFile)).toBeNull();
  });
});
