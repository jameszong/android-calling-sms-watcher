/**
 * L-C 评审 P1-1（2026-11-13，Nick）：callAudioOpen 信封与打开路径**单一出处**。
 *
 * 三层钉法（教训 D7-4/6B：守卫必须钉接线，不只钉纯函数）：
 *  A. 纯判定表驱动（resolveOpenTarget / isFolderOpenable，零 IO，exists 注入）；
 *  B. 信封层（注入 getRow/exists/openPath 假端口：钉「拒绝时绝不 openPath」「dirname 精确」「参数归一」）；
 *  C. 接线端到端（真临时库落 failed/ready 导入件 + vi.mock electron shell：默认 deps 全链在位，
 *     「目录不存在」用真实 fs 删除复现）。
 *
 * 基座 = test/db/callRecordingImport.test.ts（vi.mock electron + ensureCallRecordingSchema + setTestDbPath）。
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
  getCallRecording,
  insertImportedRecording,
  type InsertImportedInput,
} from '../../src/db/callRecordingService.js';
import type { OpenTargetRow } from '../../src/callAudio/bootstrap';
import type { CallRecordingStatus, KeepDecision } from '../../src/db/types';

/** shell.openPath 假桩：C 段默认 deps 全链会打到这里，绝不真开资源管理器 */
const { openPathSpy } = vi.hoisted(() => ({ openPathSpy: vi.fn(async (_p: string) => '') }));

vi.mock('electron', () => ({
  app: { getAppPath: () => '/fake/app', getPath: () => '/tmp/fake-userdata' },
  BrowserWindow: class {},
  shell: { openPath: openPathSpy },
}));

/** 动态导入 bootstrap（electron 已被 mock；与 P1-3b 先例同形态） */
async function boot() {
  return import('../../src/callAudio/bootstrap');
}

/** 测试用行形状：路径固定两条（master 与其 dirname），断言可直接比对 */
const MASTER = path.join('T:', '录音证据', '13900000000(13900000000)_20261112135506.mp3');
const DIR = path.dirname(MASTER);
const FILE_MSG = '该录音尚未封存或已丢弃，不可播放'; // 旧措辞，file 模式逐字节不变
const DIR_MISSING_MSG = '证据文件目录不存在';

const row = (status: CallRecordingStatus, keep: KeepDecision, master: string | null): OpenTargetRow => ({
  status,
  keep_decision: keep,
  master_path: master,
});
const existsYes = () => true;
const existsNo = () => false;

/* ============================ A. 纯判定（表驱动） ============================ */

type Case = [name: string, r: OpenTargetRow | null, mode: 'file' | 'folder', exists: (p: string) => boolean, want: { ok: true; path: string } | { ok: false; error: string }];

const CASES: Case[] = [
  // —— P1-1 核心：failed 证据件 folder 放行、file 仍拒 ——
  ['failed(keep NULL)+folder ⇒ 放行所在目录', row('failed', null, MASTER), 'folder', existsYes, { ok: true, path: DIR }],
  ['failed(keep NULL)+file ⇒ 拒（不可播放）', row('failed', null, MASTER), 'file', existsYes, { ok: false, error: FILE_MSG }],
  ['failed(keep 1)+folder ⇒ 放行', row('failed', 1, MASTER), 'folder', existsYes, { ok: true, path: DIR }],
  ['discarded failed(keep 0)+folder ⇒ 拒', row('failed', 0, MASTER), 'folder', existsYes, { ok: false, error: '该录音尚未封存或已丢弃，无证据文件目录' }],
  ['discarded failed(keep 0)+file ⇒ 拒', row('failed', 0, MASTER), 'file', existsYes, { ok: false, error: FILE_MSG }],
  // —— 现状保持：ready/finalized 两模式照旧 ——
  ['ready+folder ⇒ 所在目录（现状）', row('ready', null, MASTER), 'folder', existsYes, { ok: true, path: DIR }],
  ['ready+file ⇒ 主档本身（现状）', row('ready', null, MASTER), 'file', existsYes, { ok: true, path: MASTER }],
  ['ready(keep 1)+folder ⇒ 所在目录', row('ready', 1, MASTER), 'folder', existsYes, { ok: true, path: DIR }],
  ['finalized+folder ⇒ 所在目录', row('finalized', null, MASTER), 'folder', existsYes, { ok: true, path: DIR }],
  ['finalized+file ⇒ 主档本身', row('finalized', null, MASTER), 'file', existsYes, { ok: true, path: MASTER }],
  ['ready(keep 0 已丢弃)+folder ⇒ 拒', row('ready', 0, MASTER), 'folder', existsYes, { ok: false, error: '该录音尚未封存或已丢弃，无证据文件目录' }],
  // —— master_path 空 ⇒ 两模式都拒 ——
  ['failed+master_path 空串+folder ⇒ 拒', row('failed', null, ''), 'folder', existsYes, { ok: false, error: '该录音尚未封存或已丢弃，无证据文件目录' }],
  ['failed+master_path null+folder ⇒ 拒', row('failed', null, null), 'folder', existsYes, { ok: false, error: '该录音尚未封存或已丢弃，无证据文件目录' }],
  ['ready+master_path null+file ⇒ 拒（isPlayable 本就要求主档）', row('ready', null, null), 'file', existsYes, { ok: false, error: FILE_MSG }],
  // —— 未封存/矛盾形态 ⇒ 一律拒 ——
  ['capturing+folder ⇒ 拒', row('capturing', null, MASTER), 'folder', existsYes, { ok: false, error: '该录音尚未封存或已丢弃，无证据文件目录' }],
  ['aborted+folder ⇒ 拒', row('aborted', null, MASTER), 'folder', existsYes, { ok: false, error: '该录音尚未封存或已丢弃，无证据文件目录' }],
  ['discarded status(keep 1 矛盾行)+folder ⇒ 拒（非 ready/finalized/failed 白名单）', row('discarded', 1, MASTER), 'folder', existsYes, { ok: false, error: '该录音尚未封存或已丢弃，无证据文件目录' }],
  // —— 存在性：folder 双检（文件与目录缺一即结构化拒）；file 模式无存在性检查（现状） ——
  ['ready+folder+主档不在盘 ⇒ 结构化拒', row('ready', null, MASTER), 'folder', existsNo, { ok: false, error: DIR_MISSING_MSG }],
  ['failed+folder+主档不在盘 ⇒ 结构化拒', row('failed', null, MASTER), 'folder', existsNo, { ok: false, error: DIR_MISSING_MSG }],
  ['ready+folder+仅目录不在盘 ⇒ 结构化拒', row('ready', null, MASTER), 'folder', (p) => p !== DIR, { ok: false, error: DIR_MISSING_MSG }],
  ['ready+file+主档不在盘 ⇒ 仍放行（file 现状：无存在性门禁）', row('ready', null, MASTER), 'file', existsNo, { ok: true, path: MASTER }],
  // —— 行不存在 ——
  ['null 行+folder ⇒ 拒（记录不存在）', null, 'folder', existsYes, { ok: false, error: '记录不存在，无证据文件目录' }],
  ['null 行+file ⇒ 拒（旧措辞不变）', null, 'file', existsYes, { ok: false, error: FILE_MSG }],
];

describe('resolveOpenTarget 路径判定单源（表驱动，零 IO）', () => {
  it.each(CASES)('%s', async (_name, r, mode, exists, want) => {
    const { resolveOpenTarget } = await boot();
    expect(resolveOpenTarget(r, mode, exists)).toEqual(want);
  });

  it('isFolderOpenable 与判定同出处：failed+keep!==0+有主档 ⇒ true；其余门禁外形态 ⇒ false', async () => {
    const { isFolderOpenable } = await boot();
    expect(isFolderOpenable(row('failed', null, MASTER))).toBe(true);
    expect(isFolderOpenable(row('failed', 1, MASTER))).toBe(true);
    expect(isFolderOpenable(row('failed', 0, MASTER))).toBe(false);
    expect(isFolderOpenable(row('failed', null, null))).toBe(false);
    expect(isFolderOpenable(row('ready', null, MASTER))).toBe(true);
    expect(isFolderOpenable(row('capturing', null, MASTER))).toBe(false);
  });
});

/* ============================ B. 信封层（注入端口） ============================ */

function fakeDeps(r: OpenTargetRow | null, exists: (p: string) => boolean = existsYes) {
  const opened: string[] = [];
  const getRow = vi.fn(() => r);
  return { opened, getRow, deps: { getRow, exists, openPath: (p: string) => { opened.push(p); } } };
}

describe('callAudioOpen 信封（注入端口）：拒绝零 openPath、放行路径精确', () => {
  it('failed+folder ⇒ {ok:true}，openPath 恰一次且 = dirname(master_path)', async () => {
    const { callAudioOpen } = await boot();
    const f = fakeDeps(row('failed', null, MASTER));
    expect(callAudioOpen(1, 'folder', f.deps)).toEqual({ ok: true, error: null });
    expect(f.opened).toEqual([DIR]);
  });

  it('failed+file ⇒ {ok:false, 不可播放}，openPath 零调用', async () => {
    const { callAudioOpen } = await boot();
    const f = fakeDeps(row('failed', null, MASTER));
    expect(callAudioOpen(1, 'file', f.deps)).toEqual({ ok: false, error: FILE_MSG });
    expect(f.opened).toEqual([]);
  });

  it('目录不存在 ⇒ {ok:false, 证据文件目录不存在}，openPath 零调用（绝不开空目录）', async () => {
    const { callAudioOpen } = await boot();
    const f = fakeDeps(row('failed', null, MASTER), existsNo);
    expect(callAudioOpen(1, 'folder', f.deps)).toEqual({ ok: false, error: DIR_MISSING_MSG });
    expect(f.opened).toEqual([]);
  });

  it('master_path 空 ⇒ 拒且零 openPath；null 行 ⇒ 拒且零 openPath', async () => {
    const { callAudioOpen } = await boot();
    const a = fakeDeps(row('failed', null, ''));
    expect(callAudioOpen(1, 'folder', a.deps).ok).toBe(false);
    expect(a.opened).toEqual([]);
    const b = fakeDeps(null);
    expect(callAudioOpen(1, 'folder', b.deps).ok).toBe(false);
    expect(b.opened).toEqual([]);
  });

  it('参数归一 Number(id)：字符串 id 进、整数 id 查库（路径只来自行，入参无路径面）', async () => {
    const { callAudioOpen } = await boot();
    const f = fakeDeps(row('ready', null, MASTER));
    expect(callAudioOpen('7' as unknown as number, 'file', f.deps)).toEqual({ ok: true, error: null });
    expect(f.getRow).toHaveBeenCalledWith(7);
    expect(f.opened).toEqual([MASTER]);
  });
});

/* ============================ C. 接线端到端（真库 + 假 shell，默认 deps） ============================ */

let tmpDir: string;
let dbFile: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-open-'));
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
  db.exec(CREATE_CASES_TABLE);
  ensureCallRecordingSchema(db);
  db.close();
  setTestDbPath(dbFile);
  openPathSpy.mockClear();
});

afterEach(() => {
  setTestDbPath(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

let seq = 0;
function importInput(probeFailed: boolean): InsertImportedInput {
  seq += 1;
  return {
    device_serial: 'lc-serial',
    device_name: 'Mi Note 3',
    number: '13900000000',
    direction: null,
    call_start_ms: 1763000106000 + seq,
    call_end_ms: null,
    captured_sec: 13.944,
    master_path: path.join(tmpDir, 'miui-import', `证据${seq}.mp3`),
    master_size: 55776,
    master_sha256: crypto.createHash('sha256').update(`lc-open-${seq}`).digest('hex'),
    sample_rate: 48000,
    channels: 1,
    integrity: {
      source: 'miui-builtin',
      remotePath: '/storage/emulated/0/MIUI/sound_recorder/call_rec/x.mp3',
      importedAt: '2026-11-13T00:00:00.000Z',
      note: '单声道系统录音',
      ...(probeFailed ? { probeFailed: true } : {}),
    },
    call_id: null,
  };
}

/** 落一行导入件并把证据文件真实写盘（默认 deps 的 fs.existsSync 走真盘） */
function importRowOnDisk(probeFailed: boolean): number {
  const input = importInput(probeFailed);
  fs.mkdirSync(path.dirname(input.master_path), { recursive: true });
  fs.writeFileSync(input.master_path, 'fake-mp3-bytes');
  return insertImportedRecording(input);
}

describe('callAudioOpen 默认 deps 端到端（真临时库 + mock shell）', () => {
  it('failed 导入件（master_path 在盘）：folder ⇒ ok 且 openPath=dirname；file ⇒ 拒且不再调 openPath', async () => {
    const { callAudioOpen } = await boot();
    const id = importRowOnDisk(true);
    expect(getCallRecording(id)!.status).toBe('failed'); // 前置自证：probeFailed ⇒ failed
    expect(callAudioOpen(id, 'folder')).toEqual({ ok: true, error: null });
    expect(openPathSpy).toHaveBeenCalledTimes(1);
    expect(openPathSpy).toHaveBeenCalledWith(DIR_OF(id));
    openPathSpy.mockClear();
    expect(callAudioOpen(id, 'file')).toEqual({ ok: false, error: FILE_MSG });
    expect(openPathSpy).not.toHaveBeenCalled();
  });

  it('ready 导入件：folder/file 都 ok（现状 parity），路径分别 = dirname / 主档', async () => {
    const { callAudioOpen } = await boot();
    const id = importRowOnDisk(false);
    expect(callAudioOpen(id, 'folder')).toEqual({ ok: true, error: null });
    expect(openPathSpy).toHaveBeenLastCalledWith(DIR_OF(id));
    expect(callAudioOpen(id, 'file')).toEqual({ ok: true, error: null });
    expect(openPathSpy).toHaveBeenLastCalledWith(getCallRecording(id)!.master_path);
    expect(openPathSpy).toHaveBeenCalledTimes(2);
  });

  it('证据文件不在盘（副本被用户挪走/删掉的真实形态）⇒ folder 结构化拒「证据文件目录不存在」，openPath 零调用（默认 deps 真 fs）', async () => {
    const { callAudioOpen } = await boot();
    // 行登记 master_path 但文件从未落盘。**不用「写后再 rmSync」**：本机实测 Windows 杀软/索引器
    // 持句柄会让删除进入 delete-pending 状态，rmSync 不抛但 existsSync 短暂仍返回 true（假绿竞态）。
    const input = importInput(true);
    const id = insertImportedRecording(input);
    expect(fs.existsSync(input.master_path)).toBe(false); // 前置自证：盘上确实没有
    openPathSpy.mockClear();
    expect(callAudioOpen(id, 'folder')).toEqual({ ok: false, error: DIR_MISSING_MSG });
    expect(openPathSpy).not.toHaveBeenCalled();
  });

  it('failed 件被丢弃（keep_decision=0）⇒ folder/file 都拒，openPath 零调用', async () => {
    const { callAudioOpen } = await boot();
    const id = importRowOnDisk(true);
    const db = new Database(dbFile);
    db.prepare('UPDATE call_recordings SET keep_decision = 0 WHERE id = ?').run(id);
    db.close();
    expect(callAudioOpen(id, 'folder')).toEqual({ ok: false, error: '该录音尚未封存或已丢弃，无证据文件目录' });
    expect(callAudioOpen(id, 'file')).toEqual({ ok: false, error: FILE_MSG });
    expect(openPathSpy).not.toHaveBeenCalled();
  });

  it('查无此 id ⇒ folder/file 各自诚实拒绝，openPath 零调用', async () => {
    const { callAudioOpen } = await boot();
    expect(callAudioOpen(999999, 'folder')).toEqual({ ok: false, error: '记录不存在，无证据文件目录' });
    expect(callAudioOpen(999999, 'file')).toEqual({ ok: false, error: FILE_MSG });
    expect(openPathSpy).not.toHaveBeenCalled();
  });
});

/** 行主档的 dirname（真临时库路径，避免与顶层常量混淆） */
function DIR_OF(id: number): string {
  return path.dirname(getCallRecording(id)!.master_path!);
}

/* ============================ 接线守卫（源码现场，教训 D7-4/6B） ============================ */

describe('接线守卫：callAudioOpen 走单源判定，门禁面零旁路', () => {
  const bootSrc = fs.readFileSync(path.resolve(__dirname, '../../src/callAudio/bootstrap.ts'), 'utf8');

  it('callAudioOpen 体内只经 resolveOpenTarget 判定，不再直接 playablePath；生产端口=真 getCallRecording/fs/shell', () => {
    const i = bootSrc.indexOf('export function callAudioOpen');
    const body = bootSrc.slice(i, bootSrc.indexOf('\n}', i) + 2);
    expect(i).toBeGreaterThan(0);
    expect(body).toContain('resolveOpenTarget(deps.getRow(Number(id)), mode, deps.exists)');
    expect(body).not.toContain('playablePath');
    expect(bootSrc).toContain('getRow: (id) => getCallRecording(id),');
    expect(bootSrc).toContain('exists: (p) => fs.existsSync(p),');
    expect(bootSrc).toContain('void shell.openPath(p);');
  });

  it('folder 放行判据唯一出处 = isFolderOpenable（resolveOpenTarget 消费它，不另写一份）', () => {
    const i = bootSrc.indexOf('export function resolveOpenTarget');
    const body = bootSrc.slice(i, bootSrc.indexOf('\n}', i) + 2);
    expect(body).toContain('isFolderOpenable(row)');
    // failed 白名单条件在 bootSrc 中只住 isFolderOpenable 一处（判定不双写）
    expect((bootSrc.match(/status === 'failed'/g) ?? []).length).toBe(1);
  });

  it('mediaProtocol/appmedia 播放门禁零触碰：failed 不可播由 isPlayable 单源保证', () => {
    const mediaSrc = fs.readFileSync(path.resolve(__dirname, '../../src/mediaProtocol.ts'), 'utf8');
    expect(mediaSrc).toContain('isPlayable(row)');
    expect(mediaSrc).not.toContain('isFolderOpenable'); // 证据定位门禁不得渗入播放协议
  });
});
