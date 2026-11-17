/**
 * M1 导入件持久层单测（2026-11-12）＋ M2 契约翻案（2026-11-13）：临时 SQLite + 最小
 * calls/settings 表，零真实设备/网络。钉 insertImportedRecording 行形状与幂等、
 * calls.recording_file 回填的「已有值绝不覆盖」、listImportedRemoteKeys 按设备取键与
 * 脏 json 容错、readMiuiImportEnabled 裸键口径（缺省开）、findImportedIdBySha 预检。
 * **M2 翻案**：新行 `asr_status='none'`+`asr_error=NULL`（不再 skipped+占位文案）、
 * pendingAsrIds **不再豁免** miui 行（MP3 切片转写已接通）、
 * M1 存量占位行由 ensureCallRecordingSchema 幂等翻回 'none'、
 * callAudioTranscribe 对导入行**不再拒绝**（与自动窗语义对齐）。
 * 评审修复轮追加：probeFailed⇒status='failed' 且双闸仍认领（P1-3 方案 A）、truncated 透传列。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { CREATE_CASES_TABLE } from '../../src/db/schema.js';
import { setTestDbPath } from '../../src/db/connection';
import {
  ensureCallRecordingSchema,
  findImportedIdBySha,
  getCallRecording,
  insertImportedRecording,
  listImportedRemoteKeys,
  MIUI_IMPORTED_ASR_NOTE,
  pendingAsrIds,
  readMiuiImportEnabled,
  writeMiuiImportEnabled,
  type InsertImportedInput,
} from '../../src/db/callRecordingService.js';

let tmpDir: string;
let dbFile: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'miui-db-'));
  dbFile = path.join(tmpDir, 'test.db');
  const db = new Database(dbFile);
  db.exec(`
    CREATE TABLE IF NOT EXISTS calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      time TEXT, direction TEXT, number TEXT, duration TEXT,
      device_id TEXT, recording_file TEXT, android_id TEXT
    )
  `);
  db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)');
  db.exec(CREATE_CASES_TABLE); // call_recordings 的 DDL/触发链引用 cases（callAudioDb 夹具先例）
  ensureCallRecordingSchema(db);
  db.close();
  setTestDbPath(dbFile);
});

afterEach(() => {
  setTestDbPath(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function shaOf(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function baseInput(over: Partial<InsertImportedInput> = {}): InsertImportedInput {
  return {
    device_serial: '1a80ac91',
    device_name: 'Mi Note 3',
    number: '13900000000',
    direction: null,
    call_start_ms: 1763000106000,
    call_end_ms: 1763000119944,
    captured_sec: 13.944,
    master_path: path.join(tmpDir, 'miui-import', '13900000000(13900000000)_20261112135506.mp3'),
    master_size: 55776,
    master_sha256: shaOf('mp3-bytes-A'),
    sample_rate: 48000,
    channels: 1,
    integrity: {
      source: 'miui-builtin',
      remotePath: '/storage/emulated/0/MIUI/sound_recorder/call_rec/13900000000(13900000000)_20261112135506.mp3',
      remoteSize: 55776,
      remoteMtimeMs: 1763000200000,
      contact: '13900000000',
      format: 'mp3',
      bitrateKbps: 32,
      durationSec: 13.944,
      importedAt: '2026-11-12T08:00:00.000Z',
      note: '单声道系统录音，无法按声道区分说话人',
    },
    call_id: null,
    ...over,
  };
}

describe('insertImportedRecording 行形状（任务书列清单逐键钉；M2 起 asr 进自动窗）', () => {
  it('落行后回读：ready/miui-builtin/**none+NULL asr**/无 raw_path/keep NULL/integrity 全账', () => {
    const id = insertImportedRecording(baseInput());
    const row = getCallRecording(id)!;
    expect(row).toBeTruthy();
    expect(row.status).toBe('ready');
    expect(row.audio_source).toBe('miui-builtin');
    expect(row.raw_path).toBeNull();
    expect(row.truncated).toBe(0);
    expect(row.keep_decision).toBeNull();
    // M2：与 scrcpy 封存件同一自动转写起点——'none' 且不带任何占位文案
    expect(row.asr_status).toBe('none');
    expect(row.asr_error).toBeNull();
    expect(row.captured_sec).toBe(13.944);
    expect(row.call_end_ms).toBe(1763000119944);
    expect(row.sample_rate).toBe(48000);
    expect(row.channels).toBe(1);
    expect(row.master_sha256).toBe(shaOf('mp3-bytes-A'));
    const ig = JSON.parse(row.integrity_json!);
    expect(ig).toMatchObject({ source: 'miui-builtin', remoteSize: 55776, bitrateKbps: 32, format: 'mp3' });
  });

  it('幂等：同 sha 再插返回既有 id，行数与既有行字节零变化', () => {
    const first = insertImportedRecording(baseInput());
    const before = getCallRecording(first)!;
    const again = insertImportedRecording(
      baseInput({ master_path: path.join(tmpDir, 'other-copy.mp3'), call_start_ms: 999 }),
    );
    expect(again).toBe(first);
    const after = getCallRecording(first)!;
    expect(after.created_at).toBe(before.created_at);
    expect(after.call_start_ms).toBe(before.call_start_ms);
    const db = new Database(dbFile);
    const n = (db.prepare('SELECT COUNT(*) AS c FROM call_recordings').get() as { c: number }).c;
    db.close();
    expect(n).toBe(1);
  });

  it('call_id 给定时回填 calls.recording_file；话单已有值绝不覆盖', () => {
    const db = new Database(dbFile);
    db.prepare('INSERT INTO calls (id, time, number, device_id, recording_file) VALUES (1, ?, ?, ?, NULL)').run(
      '2026-11-12T05:55:06.000Z', '13900000000', '1a80ac91',
    );
    db.prepare('INSERT INTO calls (id, time, number, device_id, recording_file) VALUES (2, ?, ?, ?, ?)').run(
      '2026-11-12T05:55:06.000Z', '13900000000', '1a80ac91', 'OLD.wav',
    );
    db.close();
    const inp = baseInput();
    insertImportedRecording({ ...inp, call_id: 1 });
    let d2 = new Database(dbFile);
    expect((d2.prepare('SELECT recording_file FROM calls WHERE id=1').get() as { recording_file: string }).recording_file)
      .toBe(inp.master_path);
    d2.close();
    insertImportedRecording(
      baseInput({ call_id: 2, master_sha256: shaOf('different-bytes') }),
    );
    d2 = new Database(dbFile);
    expect((d2.prepare('SELECT recording_file FROM calls WHERE id=2').get() as { recording_file: string }).recording_file)
      .toBe('OLD.wav');
    d2.close();
  });
});

describe('pendingAsrIds M2 起纳入 MIUI 导入件（豁免撤销）', () => {
  it('ready+none 的 miui 行会被取；scrcpy 行语义不变；failed 状态/丢弃/无主档仍不取', () => {
    const miuiId = insertImportedRecording(baseInput()); // ready + none + 有主档
    const db = new Database(dbFile);
    const scrcpy = db
      .prepare(
        `INSERT INTO call_recordings (
           device_serial, call_start_ms, status, audio_source, master_path, master_sha256,
           keep_decision, asr_status, created_at, updated_at
         ) VALUES ('1a80ac91', 1, 'finalized', 'voice-call', ?, 'wavsha', NULL, 'skipped', '2026-11-12', '2026-11-12')`,
      )
      .run(path.join(tmpDir, 'scrcpy.wav'));
    // 探针失败件：status='failed' ⇒ 即使 asr 'none' 也不进自动窗（取数窗 status 谓词单源）
    const brokenId = insertImportedRecording(
      baseInput({ master_sha256: shaOf('broken-mp3'), integrity: { ...baseInput().integrity!, probeFailed: true } }),
    );
    // 丢弃件：keep_decision=0 ⇒ 不取
    const discardedId = insertImportedRecording(baseInput({ master_sha256: shaOf('discarded-mp3') }));
    db.prepare('UPDATE call_recordings SET keep_decision = 0 WHERE id = ?').run(discardedId);
    // 无主档的 miui 行（脏形）⇒ 不取（F-2a 硬前提对两条链同权）
    db.prepare(
      `INSERT INTO call_recordings (device_serial, call_start_ms, status, audio_source, master_path, asr_status, created_at, updated_at)
       VALUES ('1a80ac91', 9, 'ready', 'miui-builtin', '', 'none', '2026-11-13', '2026-11-13')`,
    ).run();
    db.close();
    const taken = pendingAsrIds(50);
    expect(taken).toContain(miuiId);
    expect(taken).toContain(Number(scrcpy.lastInsertRowid)); // scrcpy skipped 仍可补跑（既有语义不变）
    expect(taken).not.toContain(brokenId);
    expect(taken).not.toContain(discardedId);
  });
});

describe('M2 存量迁移：M1 占位行翻回 none（幂等；只吃这一批）', () => {
  /** 直接按 M1 当时的 INSERT 形状造旧行（asr_status='skipped' + 固定文案） */
  function seedLegacyRow(opts: {
    asrStatus?: string;
    asrError?: string | null;
    source?: string;
    master?: string | null;
  } = {}): number {
    const db = new Database(dbFile);
    const info = db
      .prepare(
        `INSERT INTO call_recordings (
           device_serial, call_start_ms, status, audio_source, master_path, master_sha256,
           keep_decision, asr_status, asr_error, created_at, updated_at
         ) VALUES ('1a80ac91', 1, 'ready', ?, ?, 'legacy-sha', NULL, ?, ?, '2026-11-12', '2026-11-12')`,
      )
      .run(
        opts.source ?? 'miui-builtin',
        opts.master ?? path.join(tmpDir, 'legacy.mp3'),
        opts.asrStatus ?? 'skipped',
        opts.asrError === undefined ? MIUI_IMPORTED_ASR_NOTE : opts.asrError,
      );
    db.close();
    return Number(info.lastInsertRowid);
  }

  function reopenAndMigrate(): void {
    const db = new Database(dbFile);
    ensureCallRecordingSchema(db); // boot 走的就是这个函数（幂等三步 + 存量回填 + M2 迁移）
    db.close();
  }

  it('旧占位行（skipped+固定文案）⇒ none+NULL；重跑为 no-op 且不动 updated_at', () => {
    const legacy = seedLegacyRow();
    reopenAndMigrate();
    let row = getCallRecording(legacy)!;
    expect(row.asr_status).toBe('none');
    expect(row.asr_error).toBeNull();
    const before = row.updated_at;
    reopenAndMigrate(); // 第二次：谓词不再命中
    row = getCallRecording(legacy)!;
    expect(row.asr_status).toBe('none');
    expect(row.updated_at).toBe(before); // 维护性迁移不动审计时间（F-2c 先例）
  });

  it('用户/门禁 skipped（asr_error≠固定文案）、scrcpy 行、done 行：一概不碰', () => {
    const userSkipped = seedLegacyRow({ asrError: '门禁未通过：noApiKey' });
    const noErrSkipped = seedLegacyRow({ asrError: null, master: path.join(tmpDir, 'b.mp3') });
    const scrcpyLegacy = seedLegacyRow({ source: 'voice-call', master: path.join(tmpDir, 'c.wav') });
    const done = seedLegacyRow({ asrStatus: 'done', asrError: null, master: path.join(tmpDir, 'd.mp3') });
    reopenAndMigrate();
    expect(getCallRecording(userSkipped)!.asr_status).toBe('skipped');
    expect(getCallRecording(userSkipped)!.asr_error).toBe('门禁未通过：noApiKey');
    expect(getCallRecording(noErrSkipped)!.asr_status).toBe('skipped'); // 无固定文案 ⇒ 不在射程
    expect(getCallRecording(scrcpyLegacy)!.asr_status).toBe('skipped'); // 非 miui ⇒ 不在射程
    expect(getCallRecording(done)!.asr_status).toBe('done');
  });

  it('迁移后行形状=新契约形状且进自动取数窗（迁移与取数两改动合流钉）', () => {
    const legacy = seedLegacyRow();
    reopenAndMigrate();
    const row = getCallRecording(legacy)!;
    expect(row.asr_status).toBe('none');
    expect(row.asr_error).toBeNull();
    expect(pendingAsrIds(50)).toContain(legacy);
  });
});

describe('listImportedRemoteKeys 第一道闸', () => {
  it('按设备取三元组键；跨设备隔离；脏 json 行吞掉不抛', () => {
    insertImportedRecording(baseInput());
    insertImportedRecording(
      baseInput({
        device_serial: 'OTHER',
        master_sha256: shaOf('bytes-B'),
        integrity: { ...baseInput().integrity!, remotePath: '/x/b.mp3', remoteSize: 10, remoteMtimeMs: 2000 },
      }),
    );
    const keysA = listImportedRemoteKeys('1a80ac91');
    expect(keysA).toContain(`${baseInput().integrity!.remotePath}|55776|1763000200000`);
    expect([...keysA].some((k) => k.includes('/x/b.mp3'))).toBe(false);
    expect(listImportedRemoteKeys('OTHER').size).toBe(1);
    const db = new Database(dbFile);
    db.prepare(`INSERT INTO call_recordings (device_serial, call_start_ms, status, audio_source, integrity_json, master_path)
      VALUES ('1a80ac91', 1, 'ready', 'miui-builtin', '{坏json', '/x/c.mp3')`).run();
    db.close();
    expect(() => listImportedRemoteKeys('1a80ac91')).not.toThrow();
    expect(listImportedRemoteKeys('1a80ac91').size).toBe(1);
  });

  it('scrcpy 行不参与取键（audio_source 过滤）', () => {
    const db = new Database(dbFile);
    db.prepare(`INSERT INTO call_recordings (device_serial, call_start_ms, status, audio_source, integrity_json, master_path)
      VALUES ('1a80ac91', 1, 'finalized', 'voice-call', '{"remotePath":"/x/d.mp3","remoteSize":1,"remoteMtimeMs":2}', '/d.mp3')`).run();
    db.close();
    expect(listImportedRemoteKeys('1a80ac91').size).toBe(0);
  });
});

describe('readMiuiImportEnabled 裸键口径（缺省=开）', () => {
  it.each([
    [undefined, true],
    ['', true],
    ['true', true],
    ['1', true],
    ['anything-else', true],
    ['false', false],
    ['0', false],
    [' FALSE ', false],
  ] as Array<[string | undefined, boolean]>)('值 %j ⇒ %s', (value, want) => {
    const db = new Database(dbFile);
    if (value === undefined) {
      db.close();
      expect(readMiuiImportEnabled()).toBe(want);
      return;
    }
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(
      'miuiImportEnabled', value,
    );
    db.close();
    expect(readMiuiImportEnabled()).toBe(want);
  });
});

describe('writeMiuiImportEnabled 写口（L-C 前端开关的后端，2026-11-13）', () => {
  it('true ⇒ 裸键落 "1" 回读 true；false ⇒ 落 "0" 回读 false；返回值=写后回读生效值', () => {
    expect(writeMiuiImportEnabled(true)).toBe(true);
    let db = new Database(dbFile);
    expect(
      (db.prepare('SELECT value FROM settings WHERE key = ?').get('miuiImportEnabled') as { value: string }).value,
    ).toBe('1');
    db.close();
    expect(readMiuiImportEnabled()).toBe(true);

    expect(writeMiuiImportEnabled(false)).toBe(false);
    db = new Database(dbFile);
    expect(
      (db.prepare('SELECT value FROM settings WHERE key = ?').get('miuiImportEnabled') as { value: string }).value,
    ).toBe('0');
    db.close();
    expect(readMiuiImportEnabled()).toBe(false);
  });

  it('反复切换＝单行幂等覆盖；写的是顶层裸键，不产生 callAudio.* 前缀行（与读面同键单源）', () => {
    writeMiuiImportEnabled(true);
    writeMiuiImportEnabled(false);
    writeMiuiImportEnabled(true);
    const db = new Database(dbFile);
    const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>;
    db.close();
    expect(rows).toEqual([{ key: 'miuiImportEnabled', value: '1' }]);
  });
});

describe('findImportedIdBySha 预检', () => {
  it('空 sha ⇒ null；未导入 ⇒ null；已导入 ⇒ 既有 id（与 insert 闸同 SQL 同口径）', () => {
    const id = insertImportedRecording(baseInput());
    expect(findImportedIdBySha('')).toBeNull();
    expect(findImportedIdBySha(shaOf('never-seen'))).toBeNull();
    expect(findImportedIdBySha(shaOf('mp3-bytes-A'))).toBe(id);
  });
});

/* ==================== 评审 P1-3：probe 失败行落库口径（方案 A） ==================== */

describe('probeFailed 行＝status failed 但证据保留（P1-3 方案 A）', () => {
  const failedInput = (): InsertImportedInput =>
    baseInput({ integrity: { ...baseInput().integrity!, probeFailed: true } });

  it('integrity.probeFailed=true ⇒ status=failed；master_path/sha/尺寸/integrity 账保留', () => {
    const id = insertImportedRecording(failedInput());
    const row = getCallRecording(id)!;
    expect(row.status).toBe('failed');
    expect(row.audio_source).toBe('miui-builtin');
    expect(row.master_path).toBe(baseInput().master_path);
    expect(row.master_sha256).toBe(shaOf('mp3-bytes-A'));
    expect(row.master_size).toBe(55776);
    // 可播性天然为假：appmedia 门禁与列表 PLAYABLE_STATUS 只认 finalized/ready
    expect(row.status).not.toBe('ready');
    // M2：failed 行的 asr 两列与新契约同形（'none'+NULL）；不进自动窗的判据只有 status
    expect(row.asr_status).toBe('none');
    expect(row.asr_error).toBeNull();
    expect(JSON.parse(row.integrity_json!).probeFailed).toBe(true);
  });

  it('failed 行仍被双闸认领：第一道闸含三元组、第二道闸 sha 命中 ⇒ 坏件不逐轮重拉重算哈希', () => {
    const id = insertImportedRecording(failedInput());
    expect(listImportedRemoteKeys('1a80ac91')).toContain(
      `${baseInput().integrity!.remotePath}|55776|1763000200000`,
    );
    expect(findImportedIdBySha(shaOf('mp3-bytes-A'))).toBe(id);
    const again = insertImportedRecording(
      baseInput({ integrity: { ...baseInput().integrity!, probeFailed: true }, master_path: path.join(tmpDir, 'rerun.mp3') }),
    );
    expect(again).toBe(id);
  });

  it('probeFailed 缺省（undefined）⇒ 照旧 ready（回归钉：正常导入件零伤害）', () => {
    const id = insertImportedRecording(baseInput({ master_sha256: shaOf('normal-probe') }));
    expect(getCallRecording(id)!.status).toBe('ready');
  });

  it('truncated=true 透传到列＝1（probe 实测「末尾帧不完整」不再被 INSERT 硬编码吞掉）', () => {
    const id = insertImportedRecording(baseInput({ master_sha256: shaOf('trunc-B'), truncated: true }));
    expect(getCallRecording(id)!.truncated).toBe(1);
  });
});

/* ==================== M2（2026-11-13）：P1-3b 拒绝分支退役——miui 行手动入口与 scrcpy 同权 ==================== */

// bootstrap.ts / adbPath.ts 顶层 import electron；本用例只测 callAudioTranscribe 的
// 入队分派，不启动任何服务 ⇒ 假 electron 足够，queue 恒 null（未启动态）。
vi.mock('electron', () => ({
  app: { getAppPath: () => '/fake/app', getPath: () => '/tmp/fake-userdata' },
  BrowserWindow: class {},
  shell: {},
}));

describe('callAudioTranscribe：所有行一律入队（M2 撤销 miui 拒绝）', () => {
  it('miui-builtin 行不再收 MIUI 拒绝信封：与 scrcpy 行同走队列分支（队列未启动⇒{ok:false} 且无 error）', async () => {
    const { callAudioTranscribe } = await import('../../src/callAudio/bootstrap');
    const id = insertImportedRecording(baseInput());
    const res = callAudioTranscribe(id, { now: true });
    // 关键差异（与 M1 逐字相反的钉）：不再是 {ok:false, error:MIUI_IMPORTED_ASR_NOTE}
    expect(res).toEqual({ ok: false });
    expect(res.error).toBeUndefined();
    const after = getCallRecording(id)!;
    // 未启动态零副作用：入队意图不落库、不覆盖 asr 两列
    expect(after.asr_status).toBe('none');
    expect(after.asr_error).toBeNull();
    expect(callAudioTranscribe(id)).toEqual({ ok: false });
  });

  it('普通 scrcpy 行不受影响：走的仍是队列分支（此处队列未启动⇒{ok:false} 且无 MIUI 文案）', async () => {
    const { callAudioTranscribe } = await import('../../src/callAudio/bootstrap');
    const db = new Database(dbFile);
    const info = db
      .prepare(
        `INSERT INTO call_recordings (
           device_serial, call_start_ms, status, audio_source, master_path, master_sha256,
           keep_decision, asr_status, created_at, updated_at
         ) VALUES ('1a80ac91', 1, 'finalized', 'voice-call', ?, 'wavsha-x', NULL, 'skipped', '2026-11-12', '2026-11-12')`,
      )
      .run(path.join(tmpDir, 'scrcpy-normal.wav'));
    db.close();
    const scrcpyId = Number(info.lastInsertRowid);
    const res = callAudioTranscribe(scrcpyId, { now: true });
    expect(res.ok).toBe(false); // 队列未启动（本套测试不 boot bootstrap）
    expect(res.error).toBeUndefined();
  });

  it('不存在的 id ⇒ 同样落回队列分支（M1 的 row 预读已随拒绝分支一并退役，信封形状不变）', async () => {
    const { callAudioTranscribe } = await import('../../src/callAudio/bootstrap');
    const res = callAudioTranscribe(999999, { now: true });
    expect(res).toEqual({ ok: false });
  });
});


/* ==================== L-C：MIUI 导入开关写接口的信封（2026-11-13） ==================== */

describe('callAudioMiuiSetEnabled 信封（L-C 接线层；bootstrap 动态导入=上方 P1-3b 同基座）', () => {
  it('{enabled:true/false} ⇒ {ok:true, enabled=回读值}，读面生效值同步翻转', async () => {
    const { callAudioMiuiSetEnabled } = await import('../../src/callAudio/bootstrap');
    expect(callAudioMiuiSetEnabled({ enabled: true })).toEqual({ ok: true, enabled: true });
    expect(readMiuiImportEnabled()).toBe(true);
    expect(callAudioMiuiSetEnabled({ enabled: false })).toEqual({ ok: true, enabled: false });
    expect(readMiuiImportEnabled()).toBe(false);
  });

  it('非 boolean/缺参/脏信封 ⇒ {ok:false, error} 且零写入（不猜）；缺省开不动摇', async () => {
    const { callAudioMiuiSetEnabled } = await import('../../src/callAudio/bootstrap');
    for (const bad of [{}, { enabled: 'true' }, { enabled: 'false' }, { enabled: 0 }, { enabled: 1 },
      { enabled: null }, { enabled: undefined }, null, undefined, 'x', 42]) {
      const res = callAudioMiuiSetEnabled(bad);
      expect(res.ok).toBe(false);
      expect(res.enabled).toBeUndefined();
      expect(typeof res.error).toBe('string');
      expect(res.error).not.toBe('');
    }
    const db = new Database(dbFile);
    expect(db.prepare('SELECT value FROM settings WHERE key = ?').get('miuiImportEnabled')).toBeUndefined();
    db.close();
    expect(readMiuiImportEnabled()).toBe(true);
  });

  it('落库异常 ⇒ ok:false + error 不抛（异常信封；不可开库路径复刻 busy/损坏族）', async () => {
    const { callAudioMiuiSetEnabled } = await import('../../src/callAudio/bootstrap');
    const broken = path.join(tmpDir, 'no-such-dir', 'x.db'); // 父目录不存在：open 必抛
    setTestDbPath(broken);
    try {
      const res = callAudioMiuiSetEnabled({ enabled: false });
      expect(res.ok).toBe(false);
      expect(res.enabled).toBeUndefined();
      expect(typeof res.error).toBe('string');
      expect(res.error).not.toBe('');
    } finally {
      setTestDbPath(dbFile);
    }
  });
});

/* ==================== L-C 前置小补丁：callAudioMiuiImportState 的 enabled 回显（2026-11-13） ==================== */

describe('callAudioMiuiImportState 信封的 enabled 回显（设置页开关初始值；读面单源=readMiuiImportEnabled）', () => {
  it('缺省（settings 无键）⇒ ok:true + enabled:true + 空态 state（老机型默认收益路径）', async () => {
    const { callAudioMiuiImportState } = await import('../../src/callAudio/bootstrap');
    const res = callAudioMiuiImportState({ serial: '1a80ac91' });
    expect(res.ok).toBe(true);
    expect(res.enabled).toBe(true);
    expect(res.state).toEqual({ lastScanAt: null, importedCount: 0, lastError: null });
  });

  it('writeMiuiImportEnabled(false) ⇒ 同一信封 enabled=false；写回 true ⇒ 跟着翻（与 readMiuiImportEnabled 逐次相等，无第二缓存）', async () => {
    const { callAudioMiuiImportState } = await import('../../src/callAudio/bootstrap');
    writeMiuiImportEnabled(false);
    expect(callAudioMiuiImportState({ serial: '1a80ac91' }).enabled).toBe(false);
    writeMiuiImportEnabled(true);
    const res = callAudioMiuiImportState({ serial: '1a80ac91' });
    expect(res.enabled).toBe(true);
    expect(res.enabled).toBe(readMiuiImportEnabled());
  });

  it('脏 serial（空/空白/null/非对象）⇒ ok:false + error，enabled/state 缺席（失败分支不猜值，setEnabled 家族同纪律）', async () => {
    const { callAudioMiuiImportState } = await import('../../src/callAudio/bootstrap');
    for (const bad of [{}, { serial: '' }, { serial: '   ' }, { serial: 42 }, null, undefined]) {
      const res = callAudioMiuiImportState(bad);
      expect(res.ok).toBe(false);
      expect(res.enabled).toBeUndefined();
      expect(res.state).toBeUndefined();
      expect(typeof res.error).toBe('string');
      expect(res.error).not.toBe('');
    }
  });

  it('开关读取异常 ⇒ ok:false + error 不抛（busy/损坏族：渲染层永不拿到 IPC rejection）', async () => {
    const { callAudioMiuiImportState } = await import('../../src/callAudio/bootstrap');
    const broken = path.join(tmpDir, 'no-such-dir', 'x.db'); // 父目录不存在：open 必抛
    setTestDbPath(broken);
    try {
      const res = callAudioMiuiImportState({ serial: '1a80ac91' });
      expect(res.ok).toBe(false);
      expect(res.enabled).toBeUndefined();
      expect(typeof res.error).toBe('string');
      expect(res.error).not.toBe('');
    } finally {
      setTestDbPath(dbFile);
    }
  });
});
