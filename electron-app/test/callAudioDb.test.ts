/**
 * call_recordings 持久层单测：临时 SQLite + 注入删文件回调，
 * 不依赖 electron / 网络 / 真实设备。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { CREATE_CASES_TABLE } from '../src/db/schema.js';
import { setTestDbPath } from '../src/db/connection';
import {
  applySettingsDefaults,
  normalizeUplinkMode,
  assignCase,
  backfillLegacyKeepSemantics,
  clearAsrTaskId,
  clearCallLink,
  clearQueuedAsrTaskIdsForLanguageChange,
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
  parseCallTimeToMs,
  normalizeDirection,
  pickNearestCall,
  linkedCallIds,
  getCallSnapshot,
  listUnlinkedForDevice,
  renameRecording,
  toSettingsView,
  deviceEnabledKey,
  readDeviceRecordingEnabled,
  readDeviceRecordingEnabledMap,
  readDeviceRecordingEnabledOverride,
  readCallAudioSettings,
  writeCallAudioSettings,
  writeCallAudioSettingsGuarded,
  writeDeviceRecordingEnabled,
} from '../src/db/callRecordingService.js';
// D7-5：会话日志命名推导的单一出处（断言与清理共用同名函数=同口径守卫，不另写字面量）
import { sessionLogFileName } from '../src/callAudio/sessionLog.js';
// F-1 修复轮：可播判读直接断主进程单一出处 isPlayable（测试侧不另抄条件，同 caseDisplay 对齐纪律）
import { isPlayable } from '../src/callAudio/callAudioService.js';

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

/** 最小 settings KV 表（⑩-0A 每设备开关读写的载体；形状与 database.js:97 一致） */
const CREATE_SETTINGS_MIN = `
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  )
`;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-db-'));
  dbFile = path.join(tmpDir, 'test.db');
  const db = new Database(dbFile);
  db.exec(CREATE_CALLS_MIN);
  db.exec(CREATE_SETTINGS_MIN);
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
    // P0-2（2026-11-26 用户裁决）：默认语种从 zh 改为 auto；显式 zh/en 不静默迁移。
    expect(empty.asrLanguage).toBe('auto');
    expect(applySettingsDefaults({ asrLanguage: 'zh' }).asrLanguage).toBe('zh');
    expect(applySettingsDefaults({ asrLanguage: 'en' }).asrLanguage).toBe('en');
    // 未知串解析为有效值 auto；原始串由 readCallAudioSettings / toSettingsView 保留，不写回 KV
    expect(applySettingsDefaults({ asrLanguage: 'zh-CN' as never }).asrLanguage).toBe('auto');
    // 旧值收敛：mix / separate-file 都只能落到 mic-fallback（混音路径已删），
    // 脏值/空值一律 off。KV 表里什么年代的字串都可能存着，不收敛会直接进逻辑层。
    expect(applySettingsDefaults({}).uplinkMode).toBe('off');
    expect(normalizeUplinkMode('mix')).toBe('mic-fallback');
    expect(normalizeUplinkMode('separate-file')).toBe('mic-fallback');
    expect(normalizeUplinkMode('mic-fallback')).toBe('mic-fallback');
    for (const dirty of [undefined, null, '', 'true', 'on', 'stereo', 1]) {
      expect(normalizeUplinkMode(dirty)).toBe('off');
    }
  });

  /*
   * F-2c（2026-11-06，James 裁决「做」）：存量矛盾行幂等回填。
   * 两类矛盾：① keep=1 + status='discarded' 且有主档（旧两态写法遗留，生产 id=14）；
   * ② case_id 非空 + keep NULL + 无法院号签名（旧 assignCase 只写 case_id 遗留，生产 id=22）。
   * 反例：自动/人工确认关联行必带法院号签名（court_phone_id 或 court_match_reason），不得误补 keep。
   */
  it('存量回填：两类矛盾行被修、关联行不误伤、重跑零变化（幂等）', () => {
    const db = new Database(dbFile);
    const caseId = Number(
      db.prepare("INSERT INTO cases (case_number, case_type, stage, status) VALUES ('（2026）沪01民初9号','civil','first_trial','active')").run()
        .lastInsertRowid,
    );

    // ①a 矛盾行：keep=1 + discarded + 有主档 ⇒ 应恢复 finalized（updated_at 保持原值——维护迁移非用户动作）
    const a = seedFinalized();
    db.prepare("UPDATE call_recordings SET keep_decision = 1, status = 'discarded', updated_at = '2001-01-01 00:00:00' WHERE id = ?").run(a);
    // ①b 同形但无主档（failed 被 keep=0 覆盖的遗留）：不得恢复——与 F-2a 恢复守卫同判据
    const b = seed();
    db.prepare("UPDATE call_recordings SET keep_decision = 1, status = 'discarded' WHERE id = ?").run(b);
    // ② 旧人工归案遗留：case_id 非空 + keep NULL + 无法院号签名 ⇒ 补 keep=1
    const c = seedFinalized();
    db.prepare('UPDATE call_recordings SET case_id = ? WHERE id = ?').run(caseId, c);
    // 反例 a：LLM/自动关联（court_phone_id 非空）——绝不补 keep（机器不替人做保留决策）
    const d = seedFinalized();
    db.prepare(
      "UPDATE call_recordings SET case_id = ?, court_phone_id = 7, court_match_confidence = 0.9, court_match_reason = 'single_case_auto' WHERE id = ?",
    ).run(caseId, d);
    // 反例 b：confirmManualMatch 形态——court_phone_id 可为 NULL，但 reason='manual_confirm' 必在
    const e = seedFinalized();
    db.prepare(
      "UPDATE call_recordings SET case_id = ?, court_phone_id = NULL, court_match_confidence = 1.0, court_match_reason = 'manual_confirm' WHERE id = ?",
    ).run(caseId, e);
    // 反例 c：deleteCourtPhone 解引用形态——自动关联后法院号被置 NULL，reason 留痕
    const f = seedFinalized();
    db.prepare(
      "UPDATE call_recordings SET case_id = ?, court_phone_id = NULL, court_match_confidence = 0.9, court_match_reason = 'llm_judgment' WHERE id = ?",
    ).run(caseId, f);
    // 正例：无矛盾行不受影响（普通待确认 finalized）
    const clean = seedFinalized();

    const first = backfillLegacyKeepSemantics(db);
    expect(first).toEqual({ statusRestored: 1, keepBackfilled: 1 });

    const ra = db.prepare('SELECT status, keep_decision, updated_at FROM call_recordings WHERE id = ?').get(a)! as { status: string; keep_decision: number | null; updated_at: string };
    expect(ra.status).toBe('finalized');
    expect(ra.keep_decision).toBe(1);
    expect(ra.updated_at).toBe('2001-01-01 00:00:00'); // 保留原审计时间

    const rb = db.prepare('SELECT status, keep_decision FROM call_recordings WHERE id = ?').get(b)! as { status: string; keep_decision: number | null };
    expect(rb.status).toBe('discarded'); // 无主档不恢复（守卫同判据）
    expect(rb.keep_decision).toBe(1);

    const rc = db.prepare('SELECT keep_decision, case_id FROM call_recordings WHERE id = ?').get(c)! as { keep_decision: number | null; case_id: number };
    expect(rc.keep_decision).toBe(1);
    expect(rc.case_id).toBe(caseId);

    for (const id of [d, e, f]) {
      const r = db.prepare('SELECT keep_decision, case_id FROM call_recordings WHERE id = ?').get(id)! as { keep_decision: number | null; case_id: number };
      expect(r.keep_decision).toBeNull(); // 关联引擎行不补决策
      expect(r.case_id).toBe(caseId);
    }
    expect((db.prepare('SELECT keep_decision FROM call_recordings WHERE id = ?').get(clean)! as { keep_decision: number | null }).keep_decision).toBeNull();

    // 幂等：重跑谓词不再命中（ensureCallRecordingSchema 内的接线同此）
    const second = backfillLegacyKeepSemantics(db);
    expect(second).toEqual({ statusRestored: 0, keepBackfilled: 0 });
    db.close();
  });
});

/* ============ P0-2（2026-11-26）：全局语种变更清 queued task_id（无新表/列） ============ */

describe('语种变更清 queued task_id（P0-2）', () => {
  function setAsr(id: number, status: string, taskId: string | null) {
    const db = new Database(dbFile);
    db.prepare('UPDATE call_recordings SET asr_status = ?, asr_task_id = ? WHERE id = ?').run(status, taskId, id);
    db.close();
  }
  function taskOf(id: number): { asr_status: string; asr_task_id: string | null } {
    const db = new Database(dbFile);
    const r = db.prepare('SELECT asr_status, asr_task_id FROM call_recordings WHERE id = ?').get(id) as {
      asr_status: string;
      asr_task_id: string | null;
    };
    db.close();
    return r;
  }

  it('实际变化：只清 queued 且 task_id 非空的行，返回被清 id；running/done 不动', () => {
    const q1 = seedFinalized();
    const q2 = seedFinalized();
    const running = seedFinalized();
    const done = seedFinalized();
    const queuedNoTask = seedFinalized();
    setAsr(q1, 'queued', 't-1');
    setAsr(q2, 'queued', 't-2');
    setAsr(running, 'running', 't-3');
    setAsr(done, 'done', 't-4');
    setAsr(queuedNoTask, 'queued', null);
    writeCallAudioSettings({ asrLanguage: 'zh' }, dbFile);

    const r = writeCallAudioSettingsGuarded({ asrLanguage: 'auto' }, dbFile);
    expect(r.ok).toBe(true);
    expect([...(r.clearedTaskIds ?? [])].sort((a, b) => a - b)).toEqual([q1, q2].sort((a, b) => a - b));

    expect(taskOf(q1)).toEqual({ asr_status: 'queued', asr_task_id: null });
    expect(taskOf(q2)).toEqual({ asr_status: 'queued', asr_task_id: null });
    expect(taskOf(running).asr_task_id).toBe('t-3'); // 不碰在跑的
    expect(taskOf(done).asr_task_id).toBe('t-4'); // 不碰已完成的
    expect(taskOf(queuedNoTask).asr_task_id).toBeNull();
  });

  it('未实际变化：zh→zh 不返回 clearedTaskIds、task_id 原样保留', () => {
    const q = seedFinalized();
    setAsr(q, 'queued', 'keep-me');
    writeCallAudioSettings({ asrLanguage: 'zh' }, dbFile);
    const r = writeCallAudioSettingsGuarded({ asrLanguage: 'zh' }, dbFile);
    expect(r.ok).toBe(true);
    expect(r.clearedTaskIds).toBeUndefined();
    expect(taskOf(q).asr_task_id).toBe('keep-me');
  });

  it('invalid 原值（有效值 auto）→ 选择 auto 不算实际变化，不清任务号', () => {
    const q = seedFinalized();
    setAsr(q, 'queued', 'invalid-keep');
    writeCallAudioSettings({ asrLanguage: 'bogus' as never }, dbFile);
    const r = writeCallAudioSettingsGuarded({ asrLanguage: 'auto' }, dbFile);
    expect(r.ok).toBe(true);
    expect(r.clearedTaskIds).toBeUndefined();
    expect(taskOf(q).asr_task_id).toBe('invalid-keep');
  });

  it('clearAsrTaskId 单行幂等：第一次 true，第二次 false，行上恒 NULL', () => {
    const id = seedFinalized();
    setAsr(id, 'queued', 'single');
    expect(clearAsrTaskId(id, dbFile)).toBe(true);
    expect(clearAsrTaskId(id, dbFile)).toBe(false);
    expect(taskOf(id).asr_task_id).toBeNull();
  });

  it('批量清口可重复调用（幂等）：第二次返回空数组', () => {
    const q = seedFinalized();
    setAsr(q, 'queued', 'once');
    expect(clearQueuedAsrTaskIdsForLanguageChange(dbFile)).toEqual([q]);
    expect(clearQueuedAsrTaskIdsForLanguageChange(dbFile)).toEqual([]);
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

  /*
   * 2026-11-06 F-1 修复轮（James 裁决）：**撤销丢弃 = 保存**。
   * 旧两态 CASE 下 keep=1 不动 status ⇒ 同一行决策「已保存」而 status 仍 'discarded'：
   * isPlayable=false（不可播）、pendingAsrIds 不取（永不转写）、时间轴仍灰显——
   * 这是早于归案改动的既有缺陷。现在 keep=1 把 'discarded' 行恢复为 'finalized'。
   */
  it('丢弃后再保存 ⇒ status 恢复 finalized，keep=1，重新可播并重入转写取数', () => {
    const id = seedFinalized(); // 带 master_path ⇒ 可播断言不缺前提
    confirmCallRecording(id, { keep: 0 }, dbFile);
    const dropped = getCallRecording(id, dbFile)!;
    expect(dropped.status).toBe('discarded');
    expect(isPlayable(dropped)).toBe(false);
    expect(pendingAsrIds(50, dbFile)).not.toContain(id);

    confirmCallRecording(id, { keep: 1 }, dbFile);
    const restored = getCallRecording(id, dbFile)!;
    expect(restored.status).toBe('finalized');
    expect(restored.keep_decision).toBe(1);
    expect(isPlayable(restored)).toBe(true);
    // 缺陷的另一半是「不再被转写」：status 恢复必须让 pendingAsrIds 重新取到（asr_status='none'）
    expect(pendingAsrIds(50, dbFile)).toContain(id);
  });

  it('丢弃后再归案 ⇒ status 恢复 finalized、keep=1、case_id 同落（assignCase 同口径）', () => {
    const db = new Database(dbFile);
    const caseId = Number(
      db.prepare("INSERT INTO cases (case_number, case_type, stage, status) VALUES ('（2026）沪01民初2号','civil','first_trial','active')").run()
        .lastInsertRowid,
    );
    db.close();
    const id = seedFinalized();
    confirmCallRecording(id, { keep: 0 }, dbFile);
    expect(getCallRecording(id, dbFile)!.status).toBe('discarded');

    assignCase(id, caseId, dbFile);
    const row = getCallRecording(id, dbFile)!;
    expect(row.status).toBe('finalized');
    expect(row.keep_decision).toBe(1);
    expect(row.case_id).toBe(caseId);
    expect(isPlayable(row)).toBe(true);
    expect(callRecordingsForCase(caseId, dbFile).map((r) => r.id)).toContain(id);
  });

  /*
   * F-2b（2026-11-06，评审 P2-2 负向钉）：failed/aborted 行被 keep=0 覆盖成 'discarded' 后，
   * failed 身份已丢——这类行通常无 master_path。若恢复分支无差别翻 'finalized'，等于替
   * 采集层伪造封存成功，行随即进入 pendingAsrIds 取数窗（无音频可送、failed 无退避 ⇒
   * 每轮空转）。守卫判据 = master_path 非空（与存量回填①、isPlayable 同一出处语义）。
   */
  it('F-2b：无主档 discarded 行 keep=1 保存/归案均不翻 finalized、不入 ASR 取数窗', () => {
    const db = new Database(dbFile);
    const caseId = Number(
      db.prepare("INSERT INTO cases (case_number, case_type, stage, status) VALUES ('（2026）沪01民初8号','civil','first_trial','active')").run()
        .lastInsertRowid,
    );
    db.close();

    // ── 路径一：confirm(keep=0) → confirm(keep=1) ──
    const noMaster = seed();
    (() => {
      const w = new Database(dbFile);
      w.prepare("UPDATE call_recordings SET status = 'failed', master_path = NULL WHERE id = ?").run(noMaster);
      w.close();
    })();
    confirmCallRecording(noMaster, { keep: 0 }, dbFile);
    expect(getCallRecording(noMaster, dbFile)!.status).toBe('discarded'); // 既有行为不变

    confirmCallRecording(noMaster, { keep: 1 }, dbFile);
    const r1 = getCallRecording(noMaster, dbFile)!;
    expect(r1.status).toBe('discarded'); // F-2a：无主档不恢复（修复前此处会伪造 finalized）
    expect(r1.keep_decision).toBe(1);    // 决策照常落（两本账正交）
    expect(isPlayable(r1)).toBe(false);
    expect(pendingAsrIds(50, dbFile)).not.toContain(noMaster);

    // ── 路径二：assignCase（人工归案同口径）──
    const noMaster2 = seed();
    (() => {
      const w = new Database(dbFile);
      w.prepare("UPDATE call_recordings SET status = 'aborted', master_path = NULL WHERE id = ?").run(noMaster2);
      w.close();
    })();
    confirmCallRecording(noMaster2, { keep: 0 }, dbFile);
    assignCase(noMaster2, caseId, dbFile);
    const r2 = getCallRecording(noMaster2, dbFile)!;
    expect(r2.status).toBe('discarded');
    expect(r2.keep_decision).toBe(1);
    expect(r2.case_id).toBe(caseId);     // 归案照常落（人工动作语义不丢）
    expect(isPlayable(r2)).toBe(false);
    expect(pendingAsrIds(50, dbFile)).not.toContain(noMaster2);
  });

  /*
   * F-2b 正向钉：守卫不能过严——有主档的 discarded 行恢复行为与 F-1 完全一致
   * （防 master 守卫把正常「丢弃→恢复保存」的正常行也挡掉）。
   */
  it('F-2b：有主档 discarded 行 keep=1/归案仍恢复 finalized（守卫不误伤）', () => {
    const db = new Database(dbFile);
    const caseId = Number(
      db.prepare("INSERT INTO cases (case_number, case_type, stage, status) VALUES ('（2026）沪01民初7号','civil','first_trial','active')").run()
        .lastInsertRowid,
    );
    db.close();

    const a = seedFinalized(); // 有 master
    confirmCallRecording(a, { keep: 0 }, dbFile);
    confirmCallRecording(a, { keep: 1 }, dbFile);
    const ra = getCallRecording(a, dbFile)!;
    expect(ra.status).toBe('finalized');
    expect(ra.keep_decision).toBe(1);
    expect(isPlayable(ra)).toBe(true);
    expect(pendingAsrIds(50, dbFile)).toContain(a);

    const b = seedFinalized();
    confirmCallRecording(b, { keep: 0 }, dbFile);
    assignCase(b, caseId, dbFile);
    const rb = getCallRecording(b, dbFile)!;
    expect(rb.status).toBe('finalized');
    expect(rb.keep_decision).toBe(1);
    expect(rb.case_id).toBe(caseId);
    expect(isPlayable(rb)).toBe(true);
    expect(pendingAsrIds(50, dbFile)).toContain(b);
  });

  /*
   * 恢复射程只限 'discarded'：捕获失败/中止是采集层的事实，人工点「保存」
   * 不能把它翻成「封存成功」。决策列照常写入（keep 与 status 两本账正交），
   * isPlayable 因 status/master_path 仍为 false ⇒ 不会产假可播。
   */
  it('failed / aborted 行 keep=1 保存不改写 status', () => {
    const failed = seed();
    (() => {
      const db = new Database(dbFile);
      db.prepare("UPDATE call_recordings SET status = 'failed' WHERE id = ?").run(failed);
      db.close();
    })();
    confirmCallRecording(failed, { keep: 1 }, dbFile);
    const f = getCallRecording(failed, dbFile)!;
    expect(f.status).toBe('failed');
    expect(f.keep_decision).toBe(1);
    expect(isPlayable(f)).toBe(false);

    const aborted = seed();
    const boot = markAbortedOnBoot(dbFile); // 既有夹具路径：boot 清理把 capturing → aborted
    expect(boot.ids).toContain(aborted);
    confirmCallRecording(aborted, { keep: 1 }, dbFile);
    const a = getCallRecording(aborted, dbFile)!;
    expect(a.status).toBe('aborted');
    expect(a.keep_decision).toBe(1);
    expect(isPlayable(a)).toBe(false);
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

  /*
   * 2026-11-06 用户报修裁决：**手动归入案件 = 已确认保留**。
   * 旧语义「assignCase 只动 case_id，决策仍待确认」与列表「决策/案件」列对不上
   * （生产 id=22：case_id=6 已落库，keep_decision 仍 NULL）。
   * 移出案件则**不**动决策——整理动作不该改写用户此前的保存/丢弃判断。
   */
  it('assignCase 归案即确认保留；移出案件不改决策', () => {
    const db = new Database(dbFile);
    const caseId = Number(
      db.prepare("INSERT INTO cases (case_number, case_type, stage, status) VALUES ('（2026）沪01民初1号','civil','first_trial','active')").run()
        .lastInsertRowid,
    );
    db.close();
    const asc = (ids: number[]) => [...ids].sort((a, b) => a - b);

    // ① 归案：未决策行 + 已保存行都出现在案件时间线取数里（keep 已被归案写成 1）
    const kept = seedFinalized();
    const notKept = seedFinalized();
    confirmCallRecording(kept, { keep: 1, caseId }, dbFile);
    assignCase(notKept, caseId, dbFile);
    expect(getCallRecording(notKept, dbFile)!.keep_decision).toBe(1);
    expect(asc(callRecordingsForCase(caseId, dbFile).map((r) => r.id))).toEqual(asc([kept, notKept]));

    // ② 此前已丢弃的行被人工归案：人工动作优先，keep 0 → 1 且 status 一并恢复（离开回收箱）
    const wasDropped = seedFinalized();
    confirmCallRecording(wasDropped, { keep: 0 }, dbFile);
    assignCase(wasDropped, caseId, dbFile);
    const droppedRow = getCallRecording(wasDropped, dbFile)!;
    expect(droppedRow.case_id).toBe(caseId);
    expect(droppedRow.keep_decision).toBe(1);
    // F-1：只翻 keep 不翻 status 会留下「已保存却不可播/不转写」的矛盾行（详见上方专测）
    expect(droppedRow.status).toBe('finalized');

    // ③ 移出案件（caseId=null）：只清 case_id，两态决策各自原样保留
    assignCase(kept, null, dbFile);
    const keptAfterUnassign = getCallRecording(kept, dbFile)!;
    expect(keptAfterUnassign.case_id).toBeNull();
    expect(keptAfterUnassign.keep_decision).toBe(1);

    const droppedAgain = seedFinalized();
    confirmCallRecording(droppedAgain, { keep: 0, caseId }, dbFile);
    expect(getCallRecording(droppedAgain, dbFile)!.keep_decision).toBe(0);
    assignCase(droppedAgain, null, dbFile);
    const droppedAfterUnassign = getCallRecording(droppedAgain, dbFile)!;
    expect(droppedAfterUnassign.case_id).toBeNull();
    expect(droppedAfterUnassign.keep_decision).toBe(0); // 移出 ≠ 改判为「已保存」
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

  it('封存 owner 只补 NULL：起录时已快照的号码绝不被后到的有效号码覆盖', () => {
    const captured = insertCapturing(
      {
        device_serial: 'S1',
        call_start_ms: 1,
        phone_number_owner: '13800000000',
      },
      dbFile,
    );
    finalizeRecording(
      captured,
      { status: 'finalized', phone_number_owner: '13900139000' },
      dbFile,
    );
    expect(getCallRecording(captured, dbFile)!.phone_number_owner).toBe('13800000000');

    const missing = insertCapturing({ device_serial: 'S1', call_start_ms: 2 }, dbFile);
    finalizeRecording(
      missing,
      { status: 'finalized', phone_number_owner: '13900139000' },
      dbFile,
    );
    expect(getCallRecording(missing, dbFile)!.phone_number_owner).toBe('13900139000');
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

  /*
   * N1（2026-10-28）：callIds 反查维度（话单页「这通电话有没有录音/录音 id」）。
   * 语义四条：单值命中 / 多值 IN / **空数组=空集（不得退化成不过滤）** / 超 500 截断+警告；
   * 另钉「与 caseId 等既有条件 AND 叠加」与 idx_cr_call 真的被用上。
   */
  describe('N1 callIds 反查', () => {
    /** 造一条带 call_id 的已封存录音（call_id 只由 finalize 写，直接 UPDATE 会绕过记账） */
    function seedWithCallId(callId: number, over: { startMs?: number; caseId?: number | null } = {}) {
      const id = seedFinalized({ startMs: over.startMs ?? 1789090927969 });
      finalizeRecording(id, { status: 'finalized', call_id: callId }, dbFile);
      // 归案走 assignCase（seedFinalized 的 caseId 只在同时给 keep 时才写）
      if (over.caseId != null) assignCase(id, over.caseId, dbFile);
      return id;
    }

    it('单值 / 多值：命中行按 call_start_ms DESC 返回，total 同步收窄', () => {
      const a = seedWithCallId(101, { startMs: 1000 });
      const b = seedWithCallId(102, { startMs: 2000 });
      const c = seedWithCallId(103, { startMs: 3000 });
      expect(listCallRecordings({ callIds: [101] }, dbFile).rows.map((r) => r.id)).toEqual([a]);
      const multi = listCallRecordings({ callIds: [101, 103] }, dbFile);
      expect(multi.rows.map((r) => r.id)).toEqual([c, a]);
      expect(multi.total).toBe(2);
      expect(multi.rows.map((r) => r.id)).not.toContain(b);
    });

    it('空数组 = 空集（钉死「不得退化成不过滤」——全库有 2 行也必须返 0）', () => {
      seedWithCallId(201);
      seedWithCallId(202);
      expect(listCallRecordings({}, dbFile).total).toBe(2); // 前提：库里有行
      const empty = listCallRecordings({ callIds: [] }, dbFile);
      expect(empty.rows).toEqual([]);
      expect(empty.total).toBe(0);
    });

    it('无命中 id（合法但库里没有）：空集，非报错', () => {
      seedWithCallId(301);
      const r = listCallRecordings({ callIds: [999, 998] }, dbFile);
      expect(r.rows).toEqual([]);
      expect(r.total).toBe(0);
    });

    it('去重 + 非整数过滤：重复/脏值不进 SQL 占位符', () => {
      const a = seedWithCallId(401);
      const r = listCallRecordings(
        { callIds: [401, 401, 401] as number[] },
        dbFile,
      );
      expect(r.rows.map((x) => x.id)).toEqual([a]);
      // 全是非整数 ⇒ 有效集为空 ⇒ 空集（同空数组语义，不是不过滤）
      expect(listCallRecordings({ callIds: [1.5, NaN] as number[] }, dbFile).total).toBe(0);
    });

    it('契约外形态 fail-closed：callIds 非数组 ⇒ 空集（绝不滑成「全库」）', () => {
      seedWithCallId(451);
      expect(listCallRecordings({}, dbFile).total).toBe(1); // 前提：库里有行
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const r = listCallRecordings({ callIds: '451' as unknown as number[] }, dbFile);
        expect(r.rows).toEqual([]);
        expect(r.total).toBe(0);
        expect(warn).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
      // null = 不限（与其它可选筛选项同约定；只有 Array 分支才收窄）
      expect(listCallRecordings({ callIds: null as unknown as number[] }, dbFile).total).toBe(1);
    });

    it('超 500 截断 + console.warn 一次（不静默、不抛 SQL 变量上限）', () => {
      const a = seedWithCallId(500);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const ids = Array.from({ length: 600 }, (_, i) => 1000 + i);
        ids[0] = 500; // 被截断保留的第一个恰好是命中行
        const r = listCallRecordings({ callIds: ids }, dbFile);
        expect(r.rows.map((x) => x.id)).toEqual([a]);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0])).toContain('500');
      } finally {
        warn.mockRestore();
      }
    });

    it('与 caseId 等既有条件 AND 叠加（不是 OR）', () => {
      const db = new Database(dbFile);
      let caseA = 0;
      let caseB = 0;
      try {
        caseA = Number(db.prepare("INSERT INTO cases (case_number, title) VALUES ('（2026）云0111民初1001号','甲')").run().lastInsertRowid);
        caseB = Number(db.prepare("INSERT INTO cases (case_number, title) VALUES ('（2026）云0111民初1002号','乙')").run().lastInsertRowid);
      } finally {
        db.close();
      }
      const inA = seedWithCallId(601, { caseId: caseA });
      const inB = seedWithCallId(602, { caseId: caseB });
      const noCase = seedWithCallId(603);
      // call_id 命中但案不同 ⇒ 被 caseId 排除
      expect(listCallRecordings({ caseId: caseA, callIds: [601, 602] }, dbFile).rows.map((r) => r.id)).toEqual([inA]);
      // caseId 命中但 call_id 不在请求集 ⇒ 被 callIds 排除
      expect(listCallRecordings({ caseId: caseA, callIds: [602] }, dbFile).rows).toEqual([]);
      // 不带 caseId 时两条都在（证明上一条不是「什么都没返回」的假绿）
      expect(listCallRecordings({ callIds: [601, 602] }, dbFile).rows.map((r) => r.id).sort()).toEqual([inA, inB].sort());
      expect(listCallRecordings({ callIds: [603] }, dbFile).rows.map((r) => r.id)).toEqual([noCase]);
    });

    it('走 idx_cr_call（EXPLAIN QUERY PLAN 不出现全表扫 call_recordings 的 SCAN）', () => {
      seedWithCallId(701);
      const db = new Database(dbFile);
      try {
        const plan = db
          .prepare('EXPLAIN QUERY PLAN SELECT id FROM call_recordings WHERE call_id IN (?, ?)')
          .all(701, 702) as Array<{ detail: string }>;
        const detail = plan.map((p) => p.detail).join(' | ');
        // 允许 "SEARCH call_recordings USING INDEX idx_cr_call"，不允许裸 "SCAN call_recordings"
        expect(detail).toContain('idx_cr_call');
        expect(detail).not.toMatch(/SCAN call_recordings(?! USING)/);
      } finally {
        db.close();
      }
    });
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

  /*
   * 2026-11-06「已丢弃 = 回收箱」：excludeDiscarded 给活动视图用（只返回未决策 + 已保存），
   * 与 keepDecision 精确过滤 AND 叠加、互不覆盖（矛盾组合 = 空集，不是某一边偷偷赢）。
   */
  it('excludeDiscarded 只过滤列表，不改 keepDecision 精确语义', () => {
    const kept = seedFinalized();
    const dropped = seedFinalized();
    const pending = seedFinalized();
    confirmCallRecording(kept, { keep: 1 }, dbFile);
    confirmCallRecording(dropped, { keep: 0 }, dbFile);
    const asc = (ids: number[]) => [...ids].sort((a, b) => a - b);

    const active = listCallRecordings({ excludeDiscarded: true }, dbFile);
    expect(asc(active.rows.map((r) => r.id))).toEqual(asc([kept, pending]));
    expect(active.total).toBe(2); // total 按最终 where 计，与行数同源

    // 不传 = 不限（回收箱/全量视图仍看得见丢弃件）
    const all = listCallRecordings({}, dbFile);
    expect(all.rows).toHaveLength(3);
    expect(all.total).toBe(3);

    // 既有精确过滤语义零回归
    expect(listCallRecordings({ keepDecision: 0 }, dbFile).rows.map((r) => r.id)).toEqual([dropped]);
    expect(listCallRecordings({ keepDecision: null }, dbFile).rows.map((r) => r.id)).toEqual([pending]);
    // AND 叠加：excludeDiscarded + keepDecision:0 互相矛盾 ⇒ 空集
    const contradictory = listCallRecordings({ excludeDiscarded: true, keepDecision: 0 }, dbFile);
    expect(contradictory.rows).toEqual([]);
    expect(contradictory.total).toBe(0);
    // excludeDiscarded: false / 省略 等价（不产谓词）
    expect(listCallRecordings({ excludeDiscarded: false }, dbFile).total).toBe(3);
  });

  /*
   * 2026-11-06「已丢弃 = 回收箱」新口径：total / today / asrFailed 三个活动视图计数
   * 排除 keep_decision = 0；pending / kept / discarded / asrRunning / asrQueued 定义不变。
   */
  it('stats 各计数自洽（总计/今日/ASR 失败不计已丢弃）', () => {
    const pending = seedFinalized();
    const kept = seedFinalized();
    const dropped = seedFinalized();
    confirmCallRecording(kept, { keep: 1 }, dbFile);
    confirmCallRecording(dropped, { keep: 0 }, dbFile);
    setAsrStatus(pending, 'running', dbFile); // 在跑的落在非丢弃行上
    updateAsr(kept, { asr_status: 'failed' }, dbFile);
    updateAsr(dropped, { asr_status: 'failed' }, dbFile); // 丢弃行的失败不进活动计数
    const s = statsCallRecordings(dbFile);
    expect(s.total).toBe(2); // pending + kept，丢弃件在回收箱单独呈现
    expect(s.pending).toBe(1);
    expect(s.kept).toBe(1);
    expect(s.discarded).toBe(1);
    expect(s.asrRunning).toBe(1);
    expect(s.asrFailed).toBe(1); // 两行 failed，只有非丢弃那行计数
  });

  it('stats today 排除已丢弃（同 total 的活动视图口径）', () => {
    const now = Date.now();
    const keptToday = seedFinalized({ startMs: now });
    const droppedToday = seedFinalized({ startMs: now });
    confirmCallRecording(keptToday, { keep: 1 }, dbFile);
    confirmCallRecording(droppedToday, { keep: 0 }, dbFile);
    const s = statsCallRecordings(dbFile);
    expect(s.today).toBe(1);
    expect(s.discarded).toBe(1);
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

  /*
   * F-2a（2026-11-06）：「无音频绝不入队列」。'finalized'/'ready' 状态面 ≠ 有主档
   * （promoteToFinalized 可无 master 写 finalized；旧恢复分支伪造行曾是另一来源）。
   * 无守卫时此类行入队→空主档判 failed 无退避→下一轮再捞回，空转烧 asr_attempts。
   */
  it('F-2a：finalized 但无 master 的行不入队（取数侧纵深）', () => {
    const noMaster = seed();
    (() => {
      const db = new Database(dbFile);
      db.prepare("UPDATE call_recordings SET status = 'finalized', master_path = NULL WHERE id = ?").run(noMaster);
      db.close();
    })();
    expect(getCallRecording(noMaster, dbFile)!.status).toBe('finalized');
    expect(pendingAsrIds(50, dbFile)).not.toContain(noMaster);
    // 对照：有主档的 finalized 行照常入队（守卫不误伤）
    const hasMaster = seedFinalized({ startMs: 1789090927970 });
    expect(pendingAsrIds(50, dbFile)).toContain(hasMaster);
    expect(pendingAsrIds(50, dbFile)).not.toContain(noMaster);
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

  it('只删到期原始件，保留 sha256 与主档；未到期不动（D7-5：会话日志同批清理）', () => {
    const expiring = seedFinalized();
    const staying = seedFinalized();
    updateAsr(expiring, {}, dbFile);
    finalizeRecording(expiring, { raw_expires_ms: Date.now() - 1000 }, dbFile);
    finalizeRecording(staying, { raw_expires_ms: Date.now() + 864e5 }, dbFile);
    const deleted: string[] = [];
    const res = purgeExpiredRaw({ removeFile: (p) => deleted.push(p) }, dbFile);
    expect(res.deletedFiles).toBe(1); // 计数语义不变：只算 raw
    expect(res.clearedPaths).toBe(1);
    expect(res.errors).toEqual([]);
    // D7-5：raw 与同目录会话日志**同批**删除（生命周期随录音）
    expect(deleted).toEqual([
      path.join(tmpDir, `${expiring}.raw.wav`),
      path.join(tmpDir, sessionLogFileName(expiring)),
    ]);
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

  it('D7-5：会话日志删不掉时本轮不清 raw_path（日志永不成为无主孤儿），下轮幂等重试', () => {
    const id = seedFinalized();
    finalizeRecording(id, { raw_expires_ms: 1 }, dbFile);
    const deleted: string[] = [];
    const res = purgeExpiredRaw(
      {
        removeFile: (p) => {
          if (p.endsWith('.jsonl')) throw new Error('ELocked');
          deleted.push(p);
        },
      },
      dbFile,
    );
    expect(res.deletedFiles).toBe(1); // raw 删成功照记
    expect(res.clearedPaths).toBe(0); // 但日志没落地 ⇒ 路径不清，保留重试线索
    expect(res.errors[0]).toContain('会话日志');
    expect(res.errors[0]).toContain('ELocked');
    expect(getCallRecording(id, dbFile)!.raw_path).toBeTruthy();
    // 第二轮（日志也删得掉）：raw 路径虽已空文件，removeFile 幂等，路径此时才清
    const res2 = purgeExpiredRaw({ removeFile: () => undefined }, dbFile);
    expect(res2.clearedPaths).toBe(1);
    expect(getCallRecording(id, dbFile)!.raw_path).toBeNull();
  });

  it('deleteCallRecording 删 raw/主档/MIC 派生名/会话日志并移除记录（S23：派生名无条件尝试=空删纪律同日志）', () => {
    const id = seedFinalized();
    const removed: string[] = [];
    const r = deleteCallRecording(id, (p) => removed.push(p), dbFile);
    expect(removed).toEqual([
      path.join(tmpDir, `${id}.raw.wav`),
      path.join(tmpDir, `${id}.wav`),
      path.join(tmpDir, `${id}_我方MIC.wav`),
      path.join(tmpDir, sessionLogFileName(id)),
    ]);
    expect(r.masterPath).toBeTruthy();
    expect(getCallRecording(id, dbFile)).toBeNull();
  });

  // ---------- S23：物理删除必须带走 MIC 伴生件（含我方人声，「丢弃」后不得留盘） ----------
  const s23Cases: Array<{
    name: string;
    /** 写入 integrity.micFilePath 的账本值（undefined/脏值＝不走账本，靠派生名兜底） */
    ledger: (id: number) => unknown;
    /** 期望的 MIC 删除序列（排在主档之后、日志之前） */
    wantMics: (id: number) => string[];
  }> = [
    {
      name: '账本 micFilePath＝派生名：只删一次（Set 去重，不双发 rm）',
      ledger: (id) => path.join(tmpDir, `${id}_我方MIC.wav`),
      wantMics: (id) => [path.join(tmpDir, `${id}_我方MIC.wav`)],
    },
    {
      name: '账本指向别处（历史改名滞后）：账本路径与派生路径一并删',
      ledger: (id) => path.join(tmpDir, `${id}_10086_in_我方MIC.wav`),
      wantMics: (id) => [
        path.join(tmpDir, `${id}_10086_in_我方MIC.wav`),
        path.join(tmpDir, `${id}_我方MIC.wav`),
      ],
    },
    {
      name: '账本缺键（从未开 mic 兜底的多数行）：派生名空删尝试，rm 幂等无副作用',
      ledger: () => undefined,
      wantMics: (id) => [path.join(tmpDir, `${id}_我方MIC.wav`)],
    },
    {
      name: 'micFilePath 被脏账写成非串：只认派生名，不拿脏值去删',
      ledger: () => ({ nested: true }),
      wantMics: (id) => [path.join(tmpDir, `${id}_我方MIC.wav`)],
    },
  ];
  it.each(s23Cases)('S23 delete：$name', ({ ledger, wantMics }) => {
    const id = seedFinalized();
    const mic = ledger(id);
    finalizeRecording(
      id,
      // 脏值经类型绕行直写 JSON（生产里就是这种脏行要兜住）
      { integrity: typeof mic === 'string' ? { micFilePath: mic } : ({ micFilePath: mic } as never) },
      dbFile,
    );
    const removed: string[] = [];
    deleteCallRecording(id, (p) => removed.push(p), dbFile);
    expect(removed).toEqual([
      path.join(tmpDir, `${id}.raw.wav`),
      path.join(tmpDir, `${id}.wav`),
      ...wantMics(id),
      path.join(tmpDir, sessionLogFileName(id)),
    ]);
    expect(getCallRecording(id, dbFile)).toBeNull();
  });

  it('S23 delete：integrity_json 坏（账本不可解析）时仍按主档名删 MIC（隐私 fail-open 只朝多删）', () => {
    const id = seedFinalized();
    const db = new Database(dbFile);
    db.prepare("UPDATE call_recordings SET integrity_json = '{坏掉的json' WHERE id = ?").run(id);
    db.close();
    const removed: string[] = [];
    deleteCallRecording(id, (p) => removed.push(p), dbFile);
    expect(removed).toEqual([
      path.join(tmpDir, `${id}.raw.wav`),
      path.join(tmpDir, `${id}.wav`),
      path.join(tmpDir, `${id}_我方MIC.wav`),
      path.join(tmpDir, sessionLogFileName(id)),
    ]);
    expect(getCallRecording(id, dbFile)).toBeNull();
  });

  // ---------- D7-6 拼接行的段文件清理 ----------
  function seedSpliced() {
    const id = seedFinalized();
    finalizeRecording(
      id,
      {
        raw_expires_ms: 1, // 立即到期
        // 多段行 raw_size 语义＝各段字节之和（此处沿用 seedFinalized 的 1_000_000，freedBytes 只加它一次）
        integrity: {
          splice: true,
          gapSec: 3,
          segments: [
            { index: 1, rawPath: path.join(tmpDir, `${id}.raw.wav`), wallSec: 1.2, packetSec: 1.2, endReason: 'device-lost' },
            { index: 2, rawPath: path.join(tmpDir, `${id}.seg2.raw.wav`), wallSec: 0.8, packetSec: 0.8, endReason: 'call-end', bytes: 7 },
          ],
        },
      },
      dbFile,
    );
    return id;
  }

  it('D7-6 purge：到期拼接行删除全部段文件（枚举真值=integrity.segments），freedBytes 不逐段双计', () => {
    const id = seedSpliced();
    const deleted: string[] = [];
    const res = purgeExpiredRaw({ removeFile: (p) => deleted.push(p) }, dbFile);
    // raw_path 列（段1）先删 → 段2（账本里 ≠ raw_path）→ 会话日志
    expect(deleted).toEqual([
      path.join(tmpDir, `${id}.raw.wav`),
      path.join(tmpDir, `${id}.seg2.raw.wav`),
      path.join(tmpDir, sessionLogFileName(id)),
    ]);
    // deletedFiles 只算 raw 类文件（段1+段2=2），会话日志不入计数（D7-5 既有纪律）
    expect(res.deletedFiles).toBe(2);
    // freedBytes 只等于 raw_size 一次（=各段字节之和），段2 的 bytes 不再重复累加
    expect(res.freedBytes).toBe(1_000_000);
    expect(res.errors).toEqual([]);
    expect(getCallRecording(id, dbFile)!.raw_path).toBeNull();
  });

  it('D7-6 purge：任一段文件删不掉则本轮不清路径，下轮幂等重试（日志不成孤儿纪律延伸）', () => {
    const id = seedSpliced();
    const res = purgeExpiredRaw(
      {
        removeFile: (p) => {
          if (p.includes('.seg2.')) throw new Error('EBUSY-seg');
        },
      },
      dbFile,
    );
    expect(res.errors[0]).toContain('EBUSY-seg');
    expect(getCallRecording(id, dbFile)!.raw_path).toBeTruthy(); // 未清，留待下轮
    // 下轮全删成功才清
    expect(purgeExpiredRaw({ removeFile: () => undefined }, dbFile).clearedPaths).toBe(1);
    expect(getCallRecording(id, dbFile)!.raw_path).toBeNull();
  });

  it('D7-6 delete：拼接行物理删除连段文件一起（raw/master/MIC 派生名/日志/段2）', () => {
    const id = seedSpliced();
    const removed: string[] = [];
    deleteCallRecording(id, (p) => removed.push(p), dbFile);
    expect(removed).toEqual([
      path.join(tmpDir, `${id}.raw.wav`),
      path.join(tmpDir, `${id}.wav`),
      // S23：拼接行同样带 MIC 派生名尝试（seedSpliced 账本无 micFilePath＝空删纪律）
      path.join(tmpDir, `${id}_我方MIC.wav`),
      path.join(tmpDir, sessionLogFileName(id)),
      path.join(tmpDir, `${id}.seg2.raw.wav`),
    ]);
    expect(getCallRecording(id, dbFile)).toBeNull();
  });

  it('D7-6：integrity_json 坏（账本不可解析）时 purge 按普通行处理，宁漏删不删错', () => {
    const id = seedFinalized();
    finalizeRecording(id, { raw_expires_ms: 1 }, dbFile);
    // 直接把 integrity_json 写成非法串模拟损坏
    const db = new Database(dbFile);
    db.prepare("UPDATE call_recordings SET integrity_json = '{坏掉的json' WHERE id = ?").run(id);
    db.close();
    const deleted: string[] = [];
    const res = purgeExpiredRaw({ removeFile: (p) => deleted.push(p) }, dbFile);
    expect(deleted).toEqual([
      path.join(tmpDir, `${id}.raw.wav`),
      path.join(tmpDir, sessionLogFileName(id)),
    ]);
    expect(res.errors).toEqual([]);
  });
});

describe('findCallIdNear', () => {
  it('android_id 命中仍须满过 fail-closed 门禁（缺 device_id 或时间解不出来就不匹配）', () => {
    // 本用例旧版断言的是修复前的语义（无 device_id 也能靠 android_id 命中、
    // 且候选行的 time 解不出来也当有效），R1 已把这两条定为危险行为：
    // 前者会在多手机下串号，后者正是真机 7302 秒错挂的直接原因。
    const db = new Database(dbFile);
    const good = Number(
      db
        .prepare("INSERT INTO calls (time, number, device_id, android_id) VALUES ('2026-09-11T09:00:00.000Z','999','dev-9','A1')")
        .run().lastInsertRowid,
    );
    const noDevice = Number(
      db.prepare("INSERT INTO calls (time, number, device_id, android_id) VALUES ('2026-09-11T09:00:00.000Z','02112368',NULL,'A2')").run()
        .lastInsertRowid,
    );
    db.close();
    const at = Date.parse('2026-09-11T09:00:00.000Z');
    // 1) 有 device_id、时间可解、在窗口内 → 命中
    expect(
      findCallIdNear({ device_id: 'dev-9', android_id: 'A1', timeLike: '', call_start_ms: at + 500 }, dbFile),
    ).toBe(good);
    // 2) 缺 device_id → 一律 null（宁 NULL 不串号）
    expect(
      findCallIdNear({ device_id: null, android_id: 'A2', timeLike: '', call_start_ms: at + 500 }, dbFile),
    ).toBeNull();
    // 3) 话单行自身的 time 解不出来 → 不得被当作命中（fail-closed，宁 NULL）
    const dbBad = new Database(dbFile);
    dbBad
      .prepare("INSERT INTO calls (time, number, device_id, android_id) VALUES ('T9','555','dev-bad','A9')")
      .run();
    dbBad.close();
    expect(
      findCallIdNear({ device_id: 'dev-bad', timeLike: '', call_start_ms: at + 500 }, dbFile),
    ).toBeNull();
    void noDevice;
  });
});

/* ───────────── 真机 P0「话单回填行错位」回归：时间窗口匹配 ───────────── */

describe('parseCallTimeToMs（calls.time 是文本列，格式不唯一）', () => {
  const T = new Date(2026, 8, 11, 16, 56, 54).getTime();
  it.each([
    ['2026/9/11 16:56:54', T],
    ['2026-09-11 16:56:54', T],
    ['2026-09-11T16:56:54', T],
    ['2026-09-11 16:56:54', T],
    [String(T), T],
    [String(Math.floor(T / 1000)), Math.floor(T / 1000) * 1000],
    [T, T],
  ])('%s → %s', (raw, want) => {
    expect(parseCallTimeToMs(raw)).toBe(want);
  });
  it('认不出的一律 null，绝不猜', () => {
    for (const bad of ['', '   ', null, undefined, '未知', 'T1', '2026-13-45 99:99:99', 'abc']) {
      expect(parseCallTimeToMs(bad)).toBeNull();
    }
  });
});

describe('normalizeDirection', () => {
  it.each([
    ['in', 'in'], ['呼入', 'in'], ['来电', 'in'], ['1', 'in'], [1, 'in'],
    ['out', 'out'], ['呼出', 'out'], ['去电', 'out'], ['2', 'out'],
    ['missed', 'missed'], ['未接', 'missed'], ['3', 'missed'],
    ['', null], [null, null], ['乱七八糟', null],
  ])('%s → %s', (raw, want) => expect(normalizeDirection(raw)).toBe(want));
});

describe('toSettingsView 掩码（T10⑤：口径收敛到 settingsService.maskSecretValue）', () => {
  it('>4 位 key：••••+后4位，与旧内联式逐字节不变', () => {
    const view = toSettingsView({ asrApiKey: 'sk-abcdef1234' });
    expect(view.asrApiKeyMasked).toBe('••••1234');
    expect(view.asrKeyConfigured).toBe(true);
  });

  it('≤4 位 key：常量掩码不泄整值（安全修复；旧内联式会回显 ••••+整值）', () => {
    expect(toSettingsView({ asrApiKey: 'abc' }).asrApiKeyMasked).toBe('••••');
    expect(toSettingsView({ asrApiKey: 'abcd' }).asrApiKeyMasked).toBe('••••');
    expect(toSettingsView({ asrApiKey: 'abcd' }).asrKeyConfigured).toBe(true);
  });

  it('空/仅空白 key：masked 为空串、configured=false（与旧实现一致）', () => {
    expect(toSettingsView({ asrApiKey: '' }).asrApiKeyMasked).toBe('');
    expect(toSettingsView({ asrApiKey: '   ' }).asrApiKeyMasked).toBe('');
    expect(toSettingsView({ asrApiKey: '   ' }).asrKeyConfigured).toBe(false);
  });
});

describe('pickNearestCall（纯函数，行错位的守门人）', () => {
  const T0 = new Date(2026, 8, 11, 17, 0, 52).getTime();
  const mk = (id: number, secOffset: number, extra: Record<string, unknown> = {}) => ({
    id, time: String(T0 + secOffset * 1000), number: '10086', direction: 'out', ...extra,
  });
  it('容差内取时间最近的一条，而不是最新一条', () => {
    const rows = [mk(1, 0), mk(2, 30), mk(3, -8)];
    expect(pickNearestCall(rows, { callStartMs: T0, number: '10086' })).toEqual({ id: 1, deltaMs: 0 });
  });
  it('超出容差全部拒绝（宁可留 NULL 下次再试）', () => {
    expect(pickNearestCall([mk(1, 400)], { callStartMs: T0, toleranceMs: 120_000 })).toBeNull();
  });
  it('Δ 优先：方向不一致的更近候选仍赢过方向一致的较远候选（评审 P1-2 改契约）', () => {
    // 旧断言是“方向一致的较远候选胜出”，靠的是 key 字典序永远压过毫秒级 Δ。
    // 那违反 R1 字面契约（|Δ| 最小），且真机 60 秒窗口内的两通电话可以凭“号码/方向对得上”
    // 抢走离自己更近的话单。现在跨秒一律听时间，方向只能在同一秒内参与消歧。
    const rows = [mk(1, 2, { direction: 'in' }), mk(2, 6, { direction: 'out' })];
    expect(pickNearestCall(rows, { callStartMs: T0, direction: 'out' })?.id).toBe(1);
    // 同一秒内才拿方向消歧：两条 Δ 都落在同一秒带时，方向一致者胜。
    const same = [mk(1, 0, { direction: 'in' }), mk(2, 0, { direction: 'out' })];
    expect(pickNearestCall(same, { callStartMs: T0, direction: 'out' })?.id).toBe(2);
  });
  it('号码只是加分项：唯一候选号码不一致仍要匹配（否则去电永远“未知”）', () => {
    // 旧断言是「号码不一致就不匹配」，而采集行在去电起录时手里根本没号码，
    // 硬过滤会永假，真机 id=3 的 number/call_id/bill 全 NULL 就是这么来的。
    expect(pickNearestCall([mk(1, 0, { number: '10010' })], { callStartMs: T0, number: '10086' })?.id).toBe(1);
    // 但号码**不得压过时间**（评审 P1-2）：离自己更近的那条即使号码对不上也不能被抢。
    expect(
      pickNearestCall(
        [mk(1, 2, { number: '10086' }), mk(2, 0, { number: '10010' })],
        { callStartMs: T0, number: '10086' },
      )?.id,
    ).toBe(2);
    // 同一秒内平分时，才由号码一致者胜出。
    expect(
      pickNearestCall(
        [mk(1, 1, { number: '10086' }), mk(2, 1, { number: '10010' })],
        { callStartMs: T0, number: '10086' },
      )?.id,
    ).toBe(1);
  });
  it('P1-1 重跑匹配必须清掉指向本行文件的反向指针（否则正确录音永远不出现）', () => {
    // 真机路径：id=2 错挂了 22718 ⇒ relink 后 calls.recording_file 仍指 id=2 的主档，
    // 而 finalizeRecording 只在 recording_file 为空时才写 ⇒ id=3 挂上来后通话记录页
    // 显示的仍是 17:00 那通的音频。另外 renameRecording 会把这条错指针同步到新文件名。
    const db = new Database(dbFile);
    const r1 = db
      .prepare("INSERT INTO calls (time, number, device_id, android_id) VALUES ('2026-09-11T09:00:00.000Z','10086','dev-A','C1')")
      .run();
    const r2 = db
      .prepare("INSERT INTO calls (time, number, device_id, android_id) VALUES ('2026-09-11T09:05:00.000Z','10086','dev-A','C2')")
      .run();
    const callA = Number(r1.lastInsertRowid);
    const callB = Number(r2.lastInsertRowid);
    db.close();

    const t = Date.parse('2026-09-11T09:00:00.000Z');
    const wrong = insertCapturing({ device_serial: 'dev-A', call_start_ms: t, raw_path: 'X:/w.raw.wav' }, dbFile);
    finalizeRecording(wrong, { status: 'finalized', master_path: 'X:/w.wav', call_id: callA }, dbFile);
    // 另一条采集行已正当占用第二条话单，它的指针不得被误清
    const right = insertCapturing({ device_serial: 'dev-A', call_start_ms: t + 5 * 60_000, raw_path: 'X:/r.raw.wav' }, dbFile);
    finalizeRecording(right, { status: 'finalized', master_path: 'X:/r.wav', call_id: callB }, dbFile);

    expect(clearCallLink(wrong, dbFile)).toBe(true);

    const chk = new Database(dbFile);
    expect(chk.prepare('SELECT recording_file FROM calls WHERE id = ?').get(callA)).toEqual({ recording_file: null });
    expect(chk.prepare('SELECT recording_file FROM calls WHERE id = ?').get(callB)).toEqual({ recording_file: 'X:/r.wav' });
    chk.close();

    // 清完后新行必须能重新占上这个话单（不清则永远写不进去）
    const later = insertCapturing({ device_serial: 'dev-A', call_start_ms: t, raw_path: 'X:/l.raw.wav' }, dbFile);
    finalizeRecording(later, { status: 'finalized', master_path: 'X:/l.wav', call_id: callA }, dbFile);
    const chk2 = new Database(dbFile);
    expect(chk2.prepare('SELECT recording_file FROM calls WHERE id = ?').get(callA)).toEqual({ recording_file: 'X:/l.wav' });
    chk2.close();
  });

  it('excludeCallIds 生效：一条话单不会被两条采集行同时占用', () => {
    const rows = [mk(1, 0), mk(2, 1)];
    expect(pickNearestCall(rows, { callStartMs: T0, excludeCallIds: [1] })?.id).toBe(2);
    expect(pickNearestCall(rows, { callStartMs: T0, excludeCallIds: [1, 2] })).toBeNull();
  });
  it('time 解析不出来的候选跳过，不抛错也不猜', () => {
    expect(pickNearestCall([{ id: 9, time: 'T1' }, mk(10, 3)], { callStartMs: T0 })?.id).toBe(10);
  });
  it('空候选与缺参数都返回 null', () => {
    expect(pickNearestCall([], { callStartMs: T0 })).toBeNull();
    expect(pickNearestCall([mk(1, 0)], { callStartMs: NaN })).toBeNull();
  });
});

describe('findCallIdNear 时间窗口（真库）', () => {
  function seedCalls() {
    const db = new Database(dbFile);
    db.prepare("INSERT INTO calls (time, number, device_id, direction, duration) VALUES (?,?,?,?,?)")
      .run('2026/9/11 16:56:54', '10086', 'dev-A', 'out', '15');
    db.prepare("INSERT INTO calls (time, number, device_id, direction, duration) VALUES (?,?,?,?,?)")
      .run('2026/9/11 17:00:52', '10086', 'dev-A', 'out', '86');
    db.prepare("INSERT INTO calls (time, number, device_id, direction, duration) VALUES (?,?,?,?,?)")
      .run('2026/9/11 17:00:52', '10086', 'dev-B', 'out', '86');   // 另一台手机，不得串号
    db.close();
  }
  const T1 = new Date(2026, 8, 11, 16, 56, 54).getTime();
  const T2 = new Date(2026, 8, 11, 17, 0, 52).getTime();

  it('采集起点贴近哪通就挂哪通（两通同号，正是用户实测的场景）', () => {
    seedCalls();
    const near1 = findCallIdNear({ device_id: 'dev-A', timeLike: '', call_start_ms: T1, number: '10086', direction: 'out' }, dbFile);
    const near2 = findCallIdNear({ device_id: 'dev-A', timeLike: '', call_start_ms: T2, number: '10086', direction: 'out' }, dbFile);
    expect(near1).not.toBeNull();
    expect(near2).not.toBeNull();
    expect(near1).not.toBe(near2);
    expect(getCallSnapshot(near2!, dbFile)!.duration).toBe('86');
    expect(getCallSnapshot(near1!, dbFile)!.duration).toBe('15');
  });
  it('多手机：同时间同号码也只匹配本设备', () => {
    seedCalls();
    const a = findCallIdNear({ device_id: 'dev-A', timeLike: '', call_start_ms: T2, number: '10086' }, dbFile);
    const b = findCallIdNear({ device_id: 'dev-B', timeLike: '', call_start_ms: T2, number: '10086' }, dbFile);
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a).not.toBe(b);
    expect(findCallIdNear({ device_id: 'dev-NOPE', timeLike: '', call_start_ms: T2, number: '10086' }, dbFile)).toBeNull();
  });
  it('无 device_id 时不猜（防串号），时间窗口路径直接放弃', () => {
    seedCalls();
    expect(findCallIdNear({ timeLike: '', call_start_ms: T2, number: '10086' }, dbFile)).toBeNull();
  });
});

describe('回填幂等与 recording_file 护栏（真库）', () => {
  function makeCallRow(): { callId: number; t: number } {
    const t = new Date(2026, 8, 11, 12, 0, 0).getTime();
    const db = new Database(dbFile);
    const r = db.prepare("INSERT INTO calls (time, number, device_id, direction, duration) VALUES (?,?,?,?,?)")
      .run('2026/9/11 12:00:00', '10086', 'dev-A', 'out', '33');
    db.close();
    return { callId: Number(r.lastInsertRowid), t };
  }

  it('finalizeRecording 不得覆盖已有的 calls.recording_file', () => {
    const { callId, t } = makeCallRow();
    const id = insertCapturing({ device_serial: 'dev-A', call_start_ms: t, raw_path: 'X:/a.raw.wav' }, dbFile);
    finalizeRecording(id, { status: 'finalized', master_path: 'X:/new.wav', call_id: callId }, dbFile);
    const db = new Database(dbFile);
    expect(db.prepare('SELECT recording_file FROM calls WHERE id = ?').get(callId)).toEqual({ recording_file: 'X:/new.wav' });
    // 第二次带不同路径再挂：原值必须保持
    finalizeRecording(id, { status: 'finalized', master_path: 'X:/other.wav', call_id: callId }, dbFile);
    expect(db.prepare('SELECT recording_file FROM calls WHERE id = ?').get(callId)).toEqual({ recording_file: 'X:/new.wav' });
    db.close();
  });

  it('同一行重复关联结果不变；另一行不得复用同一条话单', () => {
    const { callId, t } = makeCallRow();
    const id = insertCapturing({ device_serial: 'dev-A', call_start_ms: t, raw_path: 'X:/b.raw.wav' }, dbFile);
    finalizeRecording(id, { status: 'finalized', master_path: 'X:/b.wav', call_id: callId, bill_duration_sec: 33, number: '10086' }, dbFile);
    const before = getCallRecording(id, dbFile)!;
    finalizeRecording(id, { status: 'finalized', master_path: 'X:/b.wav' }, dbFile);
    const after = getCallRecording(id, dbFile)!;
    // updated_at 由生产 SQL 以 datetime('now','localtime') **秒级**写入且 finalizeRecording
    // 每次必刷；两次调用跨秒即变化（2026-11-26 复现：10 轮第 2 轮 18:08:52→18:08:53）。
    // 本用例守的是「重复关联结果不变」，时间戳不是关联结果 ⇒ 对比时剔除该列；
    // 其余所有字段必须逐字不变（只改测试，不改生产 SQL/时间戳语义）。
    const { updated_at: _beforeAt, ...beforeRest } = before;
    const { updated_at: _afterAt, ...afterRest } = after;
    expect(afterRest).toEqual(beforeRest);   // 部分补丁不会动到已正确的关联
    expect(linkedCallIds(-1, dbFile)).toContain(callId);
    // 本行自己的话单不在“排除”名单里（允许重挂回同一行），但新行必须拿不到了
    expect(linkedCallIds(id, dbFile)).not.toContain(callId);
    const other = insertCapturing({ device_serial: 'dev-A', call_start_ms: t + 1000, raw_path: 'X:/c.raw.wav' }, dbFile);
    expect(
      findCallIdNear(
        { device_id: 'dev-A', timeLike: '', call_start_ms: t + 1000, number: '10086', exclude_call_ids: linkedCallIds(other, dbFile) },
        dbFile,
      ),
    ).toBeNull();
  });

  it('listUnlinkedForDevice 按设备分列、只给已封存且未关联的行、按时间倒序', () => {
    const db = new Database(dbFile);
    db.close();
    const t0 = new Date(2026, 8, 11, 13, 0, 0).getTime();
    const a = insertCapturing({ device_serial: 'dev-A', call_start_ms: t0, raw_path: 'X:/a1.raw.wav' }, dbFile);
    const b = insertCapturing({ device_serial: 'dev-A', call_start_ms: t0 + 60_000, raw_path: 'X:/a2.raw.wav' }, dbFile);
    const c = insertCapturing({ device_serial: 'dev-B', call_start_ms: t0, raw_path: 'X:/b1.raw.wav' }, dbFile);
    finalizeRecording(a, { status: 'finalized', master_path: 'X:/a1.wav' }, dbFile);
    finalizeRecording(c, { status: 'finalized', master_path: 'X:/b1.wav' }, dbFile);
    const un = listUnlinkedForDevice('dev-A', 5, dbFile);
    expect(un.map((r) => r.id)).toEqual([a]);            // b 还在 capturing 不算；c 属另一台设备
    finalizeRecording(b, { status: 'finalized', master_path: 'X:/a2.wav' }, dbFile);
    expect(listUnlinkedForDevice('dev-A', 5, dbFile).map((r) => r.id)).toEqual([b, a]);
    expect(listUnlinkedForDevice('dev-A', 1, dbFile).map((r) => r.id)).toEqual([b]);
  });

  it("renameRecording 只改路径并合并 integrity，不丢已有完整度信息", () => {
    const t0 = new Date(2026, 8, 11, 14, 0, 0).getTime();
    const id = insertCapturing({ device_serial: "dev-A", call_start_ms: t0, raw_path: "X:/o.raw.wav", integrity: { conflictSuspect: true } }, dbFile);
    finalizeRecording(id, { status: "finalized", master_path: "X:/o.wav", raw_path: "X:/o.raw.wav" }, dbFile);
    renameRecording(id, { master_path: "X:/10086.wav", raw_path: "X:/10086.raw.wav" }, { renamedFrom: "X:/o.wav" }, dbFile);
    const r = getCallRecording(id, dbFile)!;
    expect(r.master_path).toBe("X:/10086.wav");
    expect(r.raw_path).toBe("X:/10086.raw.wav");
    const ij = (typeof r.integrity_json === "string" ? JSON.parse(r.integrity_json) : r.integrity_json) as Record<string, unknown>;
    expect(ij.conflictSuspect).toBe(true);
    expect(ij.renamedFrom).toBe("X:/o.wav");
  });

  /**
   * 真机链路：linkCall 先写 calls.recording_file = 旧主档路径，紧接着 applyNumberRename
   * 把文件改名。renameRecording 若不动 calls，通话记录页/案件时间线就指向一个
   * 已不存在的「…_未知号码_….wav」——证据链断在路径上（评审 P1-3）。
   */
  it('renameRecording 同步更新 calls.recording_file（不留失效路径）', () => {
    const t0 = new Date(2026, 8, 11, 14, 0, 0).getTime();
    const id = insertCapturing({ device_serial: 'dev-A', call_start_ms: t0, raw_path: 'X:/o.raw.wav' }, dbFile);
    finalizeRecording(id, { status: 'finalized', master_path: 'X:/未知号码_out.wav', raw_path: 'X:/o.raw.wav' }, dbFile);
    const db = new Database(dbFile);
    db.prepare("INSERT INTO calls (time, direction, number, duration, device_id, recording_file) VALUES ('2026/9/11 14:00:00','out','10086','15','dev-A',?)")
      .run('X:/未知号码_out.wav');
    const callId = Number((db.prepare('SELECT id FROM calls LIMIT 1').get() as { id: number }).id);
    db.close();
    finalizeRecording(id, { call_id: callId }, dbFile);

    renameRecording(id, { master_path: 'X:/10086_out.wav', raw_path: 'X:/o.raw.wav' }, { renamedFrom: 'X:/未知号码_out.wav' }, dbFile);

    const db2 = new Database(dbFile);
    const cf = (db2.prepare('SELECT recording_file FROM calls WHERE id = ?').get(callId) as { recording_file: string | null }).recording_file;
    db2.close();
    expect(cf).toBe('X:/10086_out.wav');
  });
});

/**
 * R1 关联算法反例（对应 docs/通话录音真机缺陷诊断-2026-09-11.md「第二轮复测事实」）：
 * 真机数据是 17:00:52 那通的采集行拿到了 19:02:34 那通的话单（相差 7302 秒），
 * 而 19:02 那自己的行 number/call_id/bill 全 NULL。根因是 calls.time 的 ISO 带 Z 格式
 * 解不出来 ⇒ pickNearestCall 拒当候选（fail-closed）、findCallIdNear 跳过窗口（fail-open）。
 */
describe('R1 关联：真机行错位反例', () => {
  /** 真实时间戳（用户环境为 UTC+8；DB 里存的是 UTC ISO 串） */
  const CALL_1700 = '2026-09-11T09:00:51.572Z'; // 本地 17:00:51，10086，0:01:26
  const CALL_1902 = '2026-09-11T11:02:34.795Z'; // 本地 19:02:34，02112368，0:01:01

  function seedCalls(dbFile2: string): { id1700: number; id1902: number } {
    const db = new Database(dbFile2);
    const a = db
      .prepare("INSERT INTO calls (time, number, device_id, direction, duration, android_id) VALUES (?,?,?,?,?,?)")
      .run(CALL_1700, '10086', 'R5CN90784DH', '呼出', '0:01:26', '1227');
    const b = db
      .prepare("INSERT INTO calls (time, number, device_id, direction, duration, android_id) VALUES (?,?,?,?,?,?)")
      .run(CALL_1902, '02112368', 'R5CN90784DH', '呼出', '0:01:01', '1228');
    db.close();
    return { id1700: Number(a.lastInsertRowid), id1902: Number(b.lastInsertRowid) };
  }

  it('ISO 带毫秒与 Z 的 calls.time 必须能解析成绝对时刻（解析失败是本次错位的总根）', () => {
    expect(parseCallTimeToMs(CALL_1902)).toBe(Date.parse(CALL_1902));
    expect(parseCallTimeToMs(CALL_1700)).toBe(Date.parse(CALL_1700));
    // 旧格式（本地无时区）仍按本地解，且垃圾输入照旧拒绝
    expect(parseCallTimeToMs('2026-09-11 17:00:51')).toBe(new Date(2026, 8, 11, 17, 0, 51).getTime());
    expect(parseCallTimeToMs('2026-13-45 99:99:99')).toBeNull();
    expect(parseCallTimeToMs('')).toBeNull();
  });

  it('两通相差 2 小时、话单乱序到达：各自只能匹配自己那通，绝不允许跨 7302 秒错挂', () => {
    const { id1700, id1902 } = seedCalls(dbFile);
    const tA = Date.parse(CALL_1700);
    const tB = Date.parse(CALL_1902);

    // 采集行 A：17:00:52 起录（比话单晚 0.4 秒）。故意不带任何 hint，纯靠时间最近。
    const recA = seed({ call_start_ms: tA + 400, number: null });
    // 采集行 B：19:02:36 起录
    const recB = seed({ call_start_ms: tB + 1600, number: null });

    const hitA = findCallIdNear(
      { device_id: 'R5CN90784DH', timeLike: '', call_start_ms: tA + 400, direction: 'out', exclude_call_ids: linkedCallIds(recA, dbFile) },
      dbFile,
    );
    const hitB = findCallIdNear(
      { device_id: 'R5CN90784DH', timeLike: '', call_start_ms: tB + 1600, direction: 'out', exclude_call_ids: linkedCallIds(recB, dbFile) },
      dbFile,
    );
    expect(hitA).toBe(id1700);
    expect(hitB).toBe(id1902);
    expect(hitA).not.toBe(hitB);
    void recB;
  });

  it('错误的 android_id 提示不得穿过时间窗（fail-closed，防 hint 错配）', () => {
    const { id1902 } = seedCalls(dbFile);
    const tA = Date.parse(CALL_1700);
    // 17:00 的采集行却收到 19:02 话单的 android_id：窗口必须把它挡掉
    const hit = findCallIdNear(
      {
        device_id: 'R5CN90784DH',
        android_id: '1228',
        timeLike: '',
        call_start_ms: tA + 400,
        direction: 'out',
        exclude_call_ids: [],
      },
      dbFile,
    );
    expect(hit).not.toBe(id1902);
  });

  it('一条话单不可能同时被两条采集行占用', () => {
    const { id1902 } = seedCalls(dbFile);
    const tB = Date.parse(CALL_1902);
    const r1 = seed({ call_start_ms: tB + 1000, number: null });
    const r2 = seed({ call_start_ms: tB + 1200, number: null });

    const first = findCallIdNear(
      { device_id: 'R5CN90784DH', timeLike: '', call_start_ms: tB + 1000, exclude_call_ids: linkedCallIds(r1, dbFile) },
      dbFile,
    );
    expect(first).toBe(id1902);
    // 把 r1 的占用落到库里，再看 r2：必须拿不到同一条
    const db = new Database(dbFile);
    db.prepare('UPDATE call_recordings SET call_id = ? WHERE id = ?').run(id1902, r1);
    db.close();
    const second = findCallIdNear(
      { device_id: 'R5CN90784DH', timeLike: '', call_start_ms: tB + 1200, exclude_call_ids: linkedCallIds(r2, dbFile) },
      dbFile,
    );
    expect(second).not.toBe(id1902);
    void r2;
  });

  it('缺 device_id 一律不匹配（多手机宁可留 NULL 也不串号）', () => {
    seedCalls(dbFile);
    const hit = findCallIdNear(
      { device_id: null, timeLike: '', call_start_ms: Date.parse(CALL_1902) + 500, exclude_call_ids: [] },
      dbFile,
    );
    expect(hit).toBeNull();
  });

  it('号码只作加分项：采集行手里没有号码也必须能匹配上（否则去电永远「未知」）', () => {
    const { id1902 } = seedCalls(dbFile);
    const tB = Date.parse(CALL_1902);
    const hit = findCallIdNear(
      { device_id: 'R5CN90784DH', number: null, timeLike: '', call_start_ms: tB + 900, direction: null, exclude_call_ids: [] },
      dbFile,
    );
    expect(hit).toBe(id1902);
  });
});

/* ============================ ⑩-0A 每设备录音开关 KV（R1） ============================ */

describe('⑩-0A 每设备开关 KV：R1 读法 = 每设备键 ?? 旧全局键 ?? false', () => {
  /** 直接写全局键（模拟旧版本存量；'1'/'0' 与 SETTINGS_BOOL_KEYS 同形） */
  function seedGlobal(v: string | null): void {
    const db = new Database(dbFile);
    if (v === null) db.prepare('DELETE FROM settings WHERE key = ?').run('callAudio.enabled');
    else db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('callAudio.enabled', v);
    db.close();
  }
  function rawValue(key: string): string | null {
    const db = new Database(dbFile);
    const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string | null } | undefined;
    db.close();
    return r ? r.value : null;
  }

  // writeCallAudioSettings 无 dbPath 形参（生产写口），走 connection 的测试注入钩子，
  // 保证本 describe 也只落临时夹具库，绝不触碰 %APPDATA% 真实库（documentsQuery.test.ts 先例）。
  beforeEach(() => setTestDbPath(dbFile));
  afterEach(() => setTestDbPath(null));

  it('只有每设备键：命中其值；别的设备不受牵连（皆无 → false）', () => {
    writeDeviceRecordingEnabled('canon-A', true, dbFile);
    expect(readDeviceRecordingEnabled('canon-A', dbFile)).toBe(true);
    expect(readDeviceRecordingEnabled('canon-B', dbFile)).toBe(false);
    // 键形态钉死：每设备一条，不写旧全局键（旧 UI 删开关前不得被这里带偏）
    expect(rawValue(deviceEnabledKey('canon-A'))).toBe('1');
    expect(rawValue('callAudio.enabled')).toBeNull();
  });

  it('只有旧全局键：所有设备（含新设备外的存量）兜底读全局值；全局=0 也是显式 0', () => {
    seedGlobal('1');
    expect(readDeviceRecordingEnabled('canon-A', dbFile)).toBe(true);
    expect(readDeviceRecordingEnabled(null, dbFile)).toBe(true);
    seedGlobal('0');
    expect(readDeviceRecordingEnabled('canon-A', dbFile)).toBe(false);
  });

  it('两者都有：每设备键优先（存量设备不静默停录 ⇒ 反过来全局开着也拦不住显式关掉的设备）', () => {
    seedGlobal('1');
    writeDeviceRecordingEnabled('canon-A', false, dbFile);
    expect(readDeviceRecordingEnabled('canon-A', dbFile)).toBe(false);
    expect(readDeviceRecordingEnabled('canon-B', dbFile)).toBe(true); // 无每设备键 ⇒ 兜底全局
    seedGlobal('0');
    writeDeviceRecordingEnabled('canon-A', true, dbFile);
    expect(readDeviceRecordingEnabled('canon-A', dbFile)).toBe(true);
  });

  it('皆无 → false（与现行默认关一致）；override 读把「没键」与「键=0」区分开', () => {
    expect(readDeviceRecordingEnabled('canon-A', dbFile)).toBe(false);
    expect(readDeviceRecordingEnabledOverride('canon-A', dbFile)).toBeNull();
    writeDeviceRecordingEnabled('canon-A', false, dbFile);
    expect(readDeviceRecordingEnabledOverride('canon-A', dbFile)).toBe(false); // 显式 0 ≠ 没键
    writeDeviceRecordingEnabled('canon-A', true, dbFile);
    expect(readDeviceRecordingEnabledOverride('canon-A', dbFile)).toBe(true);
  });

  it('override 读不吃全局键（服务侧播种必须区分「未显式设定」）', () => {
    seedGlobal('1');
    expect(readDeviceRecordingEnabledOverride('canon-A', dbFile)).toBeNull();
  });

  it('批量读（getState 回显投影）：逐 id 走 R1 读法；空集合不连库', () => {
    seedGlobal('1');
    writeDeviceRecordingEnabled('canon-A', false, dbFile);
    const m = readDeviceRecordingEnabledMap(['canon-A', 'canon-B'], dbFile);
    expect(m).toEqual({ 'canon-A': false, 'canon-B': true });
    expect(readDeviceRecordingEnabledMap([], dbFile)).toEqual({});
  });

  it('单读 × 批量交叉一致（收口 T-2 漂移哨兵）：显式1/显式0/无键+全局开/无键+全局关/无键+无全局 逐 id 相等且期望值独立钉死', () => {
    writeDeviceRecordingEnabled('canon-A', true, dbFile); // 显式 1
    writeDeviceRecordingEnabled('canon-B', false, dbFile); // 显式 0
    const ids = ['canon-A', 'canon-B', 'canon-C']; // C = 无键，吃全局兜底
    for (const gv of ['1', '0', null] as const) {
      seedGlobal(gv);
      const map = readDeviceRecordingEnabledMap(ids, dbFile);
      for (const id of ids) expect(map[id]).toBe(readDeviceRecordingEnabled(id, dbFile));
      // 双路各自再对独立期望值断言：防「两处同错」让交叉断言失去哨兵意义
      const g = gv === null ? false : gv === '1';
      expect(map).toEqual({ 'canon-A': true, 'canon-B': false, 'canon-C': g });
    }
  });

  it('键跨 untrack 保留：本层没有任何删键出口（写一次→读一次→再读还是它）', () => {
    writeDeviceRecordingEnabled('canon-A', true, dbFile);
    // 服务侧 untrackDevice 只清运行态；这里钉持久面：重复读不变、且不受 settings 通用写口牵连
    expect(readDeviceRecordingEnabled('canon-A', dbFile)).toBe(true);
    writeCallAudioSettings({ rawKeepDays: 3 });
    expect(readDeviceRecordingEnabled('canon-A', dbFile)).toBe(true);
    expect(rawValue(deviceEnabledKey('canon-A'))).toBe('1');
  });

  it('R2 边界钉：旧全局键的既有写路径不受影响（enabled 仍走 writeCallAudioSettings 白名单）', () => {
    writeCallAudioSettings({ enabled: true });
    expect(rawValue('callAudio.enabled')).toBe('1');
    // 通用读丢弃 `enabled.<id>` 形态（这正是任务书点名「专用读、勿硬复用」的原因）
    writeDeviceRecordingEnabled('canon-A', true, dbFile);
    const db = new Database(dbFile);
    db.prepare('DELETE FROM settings WHERE key = ?').run('callAudio.enabled');
    db.close();
    // readCallAudioSettings 的键过滤：专用读仍然命中
    expect(readDeviceRecordingEnabled('canon-A', dbFile)).toBe(true);
  });
});

/* ============================ D7-3A 校对持久化：confirm 写通道 + 重新识别清空 ============================ */

describe('D7-3A confirmCallRecording 校对补丁（correctionsJson 与 asr_text 重生成）', () => {
  /** 两条分轨片段（0@0-1=甲、1@1-2=乙），dialogueToText 的期望投影手算不借实现 */
  const dialogueJson = JSON.stringify({
    mode: 'dialogue',
    segments: [
      { ch: 0, startSec: 0, endSec: 1, text: '甲' },
      { ch: 1, startSec: 1, endSec: 2, text: '乙' },
    ],
  });
  const ORIG_TEXT = '我方：甲\n对方（对端）：乙';
  const corrJson = (t: string) => JSON.stringify({ '0@0.00-1.00': { t, at: '2026-09-23T12:00:00.000Z' } });

  function seededWithDialogue(asrText = ORIG_TEXT) {
    const id = seedFinalized();
    updateAsr(id, { asr_status: 'done', asr_text: asrText, asr_dialogue_json: dialogueJson }, dbFile);
    return id;
  }

  it('行投影：list/get 都带 corrections_json 列（初值 null）', () => {
    const id = seededWithDialogue();
    expect(getCallRecording(id, dbFile)!.corrections_json).toBeNull();
    expect(listCallRecordings({}, dbFile).rows[0]).toHaveProperty('corrections_json');
  });

  it('corrections 独供 + 有 dialogue ⇒ asr_text 恒从校订重生成，note 标「人工校订转写」', () => {
    const id = seededWithDialogue();
    confirmCallRecording(id, { keep: 1, correctionsJson: corrJson('甲改') }, dbFile);
    const row = getCallRecording(id, dbFile)!;
    expect(row.asr_text).toBe('我方：甲改\n对方（对端）：乙');
    expect(JSON.parse(row.corrections_json!)['0@0.00-1.00'].t).toBe('甲改');
    expect(row.note).toContain('人工校订');
  });

  it('双提供 ⇒ 重生成让位规则：asrText 参数被忽略（分段是唯一权威）', () => {
    const id = seededWithDialogue();
    confirmCallRecording(id, { keep: 1, asrText: '整片手改（应让位）', correctionsJson: corrJson('甲改') }, dbFile);
    const row = getCallRecording(id, dbFile)!;
    expect(row.asr_text).toBe('我方：甲改\n对方（对端）：乙');
  });

  it('corrections 独供 + 无 dialogue ⇒ asr_text 原样保留（corrections 落库但读侧无段可命中）', () => {
    const id = seedFinalized();
    updateAsr(id, { asr_status: 'done', asr_text: '整片原文' }, dbFile);
    confirmCallRecording(id, { keep: 1, correctionsJson: corrJson('甲改') }, dbFile);
    const row = getCallRecording(id, dbFile)!;
    expect(row.asr_text).toBe('整片原文');
    expect(row.corrections_json).not.toBeNull();
    expect(row.note).toContain('人工校订'); // correctionsChanged 也标
  });

  it('asrText 独供（无 corrections）⇒ 原参数路径不变；有 dialogue 也不触发重生成', () => {
    const id = seededWithDialogue();
    confirmCallRecording(id, { keep: 1, asrText: '只改整片' }, dbFile);
    const row = getCallRecording(id, dbFile)!;
    expect(row.asr_text).toBe('只改整片');
    expect(row.corrections_json).toBeNull();
  });

  it('双缺省（null/undefined）⇒ COALESCE 保留存量文本与存量校订；两态皆未变 ⇒ 不写 note', () => {
    const id = seededWithDialogue();
    confirmCallRecording(id, { keep: 1, correctionsJson: corrJson('甲改') }, dbFile);
    confirmCallRecording(id, { keep: 1, asrText: null, correctionsJson: null }, dbFile);
    const row = getCallRecording(id, dbFile)!;
    expect(row.asr_text).toBe('我方：甲改\n对方（对端）：乙');
    expect(row.corrections_json).toContain('甲改');
    // 第三次：不提供任何校对，只翻 keep —— note 已有则保留（COALESCE），不得清成 NULL
    confirmCallRecording(id, { keep: 1, note: '当事人确认无误' }, dbFile);
    expect(getCallRecording(id, dbFile)!.note).toBe('当事人确认无误');
  });

  it('corrections 传 ""（真实清空）⇒ 存量校订被清，asr_text 回到未校订重生成态', () => {
    const id = seededWithDialogue();
    confirmCallRecording(id, { keep: 1, correctionsJson: corrJson('甲改') }, dbFile);
    confirmCallRecording(id, { keep: 1, correctionsJson: '' }, dbFile);
    const row = getCallRecording(id, dbFile)!;
    expect(row.corrections_json).toBe('');
    expect(row.asr_text).toBe(ORIG_TEXT);
  });

  it('note 三态：文本变→标；文本不变但 corrections 变→标；两者都不变→不标', () => {
    const a = seededWithDialogue();
    confirmCallRecording(a, { keep: 1, asrText: ORIG_TEXT }, dbFile);
    expect(getCallRecording(a, dbFile)!.note).toBeNull(); // 文本没变
    const b = seededWithDialogue();
    confirmCallRecording(b, { keep: 1, correctionsJson: '{}' }, dbFile);
    // '{}' 与存量 NULL 不同 ⇒ correctionsChanged ⇒ 标（存的是「用户显式清了校对」这一事实）
    expect(getCallRecording(b, dbFile)!.note).toContain('人工校订');
  });

  // Y-F 红线钉（修复轮）：cluster 件校订保存后，asr_text 重生成体必须是「说话人N：」，
  // 一个字的「我方/对方」都不许出现（曾误用无条件 dialogueToText ⇒ 数据面谎报身份，
  // 纪要/AI 下游读的就是这列）。期望串手算不借实现。
  it('Y-F cluster 件 + corrections ⇒ asr_text 含「说话人1：」且不含我方/对方', () => {
    // mode 恒为 'dialogue'（parseDialogue 只认 dialogue/mono）：cluster/channel 之分
    // 在**段级 rawSpeaker 标记**，不在 mode——这正是 segmentsToAsrText 按段判定的理由
    const clusterJson = JSON.stringify({
      mode: 'dialogue',
      segments: [
        { ch: 0, startSec: 0, endSec: 1, text: '甲', rawSpeaker: '1' },
        { ch: 1, startSec: 1, endSec: 2, text: '乙', rawSpeaker: '2' },
      ],
    });
    const id = seedFinalized();
    updateAsr(id, { asr_status: 'done', asr_text: '说话人1：甲\n说话人2：乙', asr_dialogue_json: clusterJson }, dbFile);
    confirmCallRecording(id, { keep: 1, correctionsJson: corrJson('甲改') }, dbFile);
    const row = getCallRecording(id, dbFile)!;
    expect(row.asr_text).toBe('说话人1：甲改\n说话人2：乙');
    expect(row.asr_text).not.toContain('我方');
    expect(row.asr_text).not.toContain('对方');
    expect(row.note).toContain('人工校订');
  });

  // Y-F channel 字节钉：重生成体逐字节等于旧 dialogueToText 口径（上方常量即旧口径手抄，
  // 本用例锁「收编到 segmentsToAsrText 后 channel 分支零变更」）
  it('Y-F channel 件 + corrections ⇒ 逐字节等于旧 dialogueToText 常量口径', () => {
    const id = seededWithDialogue();
    confirmCallRecording(id, { keep: 1, correctionsJson: corrJson('甲改') }, dbFile);
    expect(getCallRecording(id, dbFile)!.asr_text).toBe('我方：甲改\n对方（对端）：乙');
  });
});

describe('D7-3A 重新识别清空单点：updateAsr 写 asr_dialogue_json ⇒ 同一 UPDATE 清 corrections_json', () => {
  const dialogueJson = JSON.stringify({ mode: 'dialogue', segments: [{ ch: 0, startSec: 0, endSec: 1, text: '甲' }] });

  function withCorrections() {
    const id = seedFinalized();
    updateAsr(id, { asr_status: 'done', asr_text: '我方：甲', asr_dialogue_json: dialogueJson }, dbFile);
    confirmCallRecording(id, { keep: 1, correctionsJson: JSON.stringify({ '0@0.00-1.00': { t: '甲改' } }) }, dbFile);
    return id;
  }

  it('重写 asr_dialogue_json（重新识别）⇒ corrections_json 变 NULL', () => {
    const id = withCorrections();
    expect(getCallRecording(id, dbFile)!.corrections_json).not.toBeNull();
    updateAsr(id, { asr_status: 'running', asr_dialogue_json: JSON.stringify({ mode: 'mono', reason: '', segments: [] }) }, dbFile);
    expect(getCallRecording(id, dbFile)!.corrections_json).toBeNull();
  });

  it('显式清空（asr_dialogue_json: null）同样清 corrections——写入语义含“置空”', () => {
    const id = withCorrections();
    updateAsr(id, { asr_dialogue_json: null }, dbFile);
    expect(getCallRecording(id, dbFile)!.corrections_json).toBeNull();
  });

  it('未提供 asr_dialogue_json 的局部更新（如只写 asr_status/asr_text）⇒ 校订原样保留', () => {
    const id = withCorrections();
    updateAsr(id, { asr_status: 'done', asr_text: '我方：甲改', integrity: { dialogueSegments: 1 } }, dbFile);
    const row = getCallRecording(id, dbFile)!;
    expect(row.corrections_json).toContain('甲改');
    expect(row.integrity_json).toContain('dialogueSegments');
  });
});
