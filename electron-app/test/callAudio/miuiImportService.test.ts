/**
 * M1 miuiImportService 编排单测（2026-11-12）。
 * 全假 deps：假 adb（ls/stat 走真 listMiuiRecordings 代码路径）、假 fs/内存盘、
 * 假 DB（insert 收件 + sha 预检表）——零真实设备/文件系统/DB/网络。
 * 钉：新导入全链形状、双闸去重（triple 跳过零 pull／sha 跳过回收副本）、
 * 目录缺失/设备不可达/开关关闭三态不触设备、并发合流、call_id 命中与留空、
 * 失败不抛、重名 _2 永不覆盖、脏名跳过、probe 失败如实入库、errors 截断计数、状态记账。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// miuiRecorder → adbPath 顶层 import electron；本套测试不碰真实 adb，mock 掉模块加载即可
vi.mock('electron', () => ({ app: { getAppPath: () => '/fake/app', getPath: () => '/tmp/fake-userdata' } }));

import { MIUI_RECORD_DIR, type MiuiRunAdb } from '../../src/callAudio/miuiRecorder.js';
import {
  MiuiImportService,
  MIUI_SCAN_DELAY_MS,
  MIUI_SCAN_ERROR_CAP,
  type MiuiImportDeps,
} from '../../src/callAudio/miuiImportService.js';
import type { InsertImportedInput } from '../../src/db/callRecordingService.js';

/** 10 帧 × 96B：0.24s @32k/48k mono——够 probe 出全部元数据又不造大 buffer */
function fakeMp3(seed: string): Buffer {
  const parts: Buffer[] = [];
  for (let i = 0; i < 10; i++) {
    const f = Buffer.alloc(96, 0);
    f[0] = 0xff;
    f[1] = 0xfb;
    f[2] = 0x14;
    f[3] = 0xc4;
    f.write(`frame-${seed}-${i}`, 4, 20, 'utf8');
    parts.push(f);
  }
  return Buffer.concat(parts);
}

const START_MS = new Date(2026, 10, 12, 13, 55, 6).getTime();
const GOOD_NAME = '13900000000(13900000000)_20261112135506.mp3';
const GOOD_REMOTE = `${MIUI_RECORD_DIR}/${GOOD_NAME}`;

interface Harness {
  deps: MiuiImportDeps;
  svc: MiuiImportService;
  /** 设备端：remotePath → 内容（mtime 固定表派生） */
  deviceFiles: Map<string, Buffer>;
  /** 本机内存盘：path → 内容 */
  localFs: Map<string, Buffer>;
  localDirs: Set<string>;
  inserted: InsertImportedInput[];
  pullCalls: Array<{ serial: string; remote: string; local: string }>;
  runAdbCalls: number;
  timers: Array<{ ms: number; run: () => void }>;
  statFail: Set<string>;
  lsOutcome: { ok: boolean; output: string } | null;
  shaSet: Set<string>;
  callIdFor: () => number | null;
}

function makeHarness(): Harness {
  const deviceFiles = new Map<string, Buffer>();
  const localFs = new Map<string, Buffer>();
  const localDirs = new Set<string>();
  const inserted: InsertImportedInput[] = [];
  const pullCalls: Harness['pullCalls'] = [];
  const timers: Harness['timers'] = [];
  const statFail = new Set<string>();
  const shaSet = new Set<string>();
  let runAdbCalls = 0;
  let lsOutcome: Harness['lsOutcome'] = null;
  let callIdFor: () => number | null = () => null;

  const mtimeOf = (remote: string): number => 1763000000 + (deviceFiles.get(remote) ? 7 : 0);

  const runAdb: MiuiRunAdb = async (_serial, args) => {
    runAdbCalls++;
    if (args[1] === 'ls') {
      if (lsOutcome) return lsOutcome;
      const names = [...deviceFiles.keys()].map((p) => p.slice(p.lastIndexOf('/') + 1));
      return { ok: true, output: names.join('\n') };
    }
    const quoted = args[4];
    const p = quoted.replace(/^'|'$/g, '').replace(/'\\''/g, "'");
    const content = deviceFiles.get(p);
    if (!content || statFail.has(p)) return { ok: false, output: 'stat: No such file or directory' };
    return { ok: true, output: `${content.length}|${mtimeOf(p)}\n` };
  };

  const deps: MiuiImportDeps = {
    runAdb,
    pull: async (serial, remote, local) => {
      pullCalls.push({ serial, remote, local });
      const content = deviceFiles.get(remote);
      if (!content) return { ok: false, error: 'pull 退出码 1' };
      localFs.set(local, content);
      return { ok: true };
    },
    readFile: async (p) => {
      const b = localFs.get(p);
      if (!b) throw new Error(`ENOENT ${p}`);
      return b;
    },
    exists: (p) => localFs.has(p) || localDirs.has(p),
    mkdir: (p) => void localDirs.add(p),
    rmQuiet: (p) => void localFs.delete(p),
    importRoot: () => 'C:/rec/miui-import',
    isEnabled: () => true,
    listImportedKeys: () => new Set<string>(),
    findExistingIdBySha: (sha) => (shaSet.has(sha) ? 99 : null),
    insert: (input) => {
      inserted.push(input);
      return 1000 + inserted.length;
    },
    findCallId: (args) => {
      void args;
      return callIdFor();
    },
    sha256: (buf) => crypto.createHash('sha256').update(buf).digest('hex'),
    deviceName: () => 'Mi Note 3',
    now: () => 1763009999000,
    nowIso: () => '2026-11-12T08:00:00.000Z',
    log: () => {},
    setTimer: (ms, run) => void timers.push({ ms, run }),
  };

  const svc = new MiuiImportService(deps);
  return {
    deps, svc, deviceFiles, localFs, localDirs, inserted, pullCalls,
    get runAdbCalls() { return runAdbCalls; },
    set runAdbCalls(v: number) { runAdbCalls = v; },
    timers, statFail,
    get lsOutcome() { return lsOutcome; },
    set lsOutcome(v) { lsOutcome = v; },
    shaSet,
    get callIdFor() { return callIdFor; },
    set callIdFor(v) { callIdFor = v; },
  };
}

describe('MiuiImportService.scan 新导入全链', () => {
  it('一趟导入：入件形状＝任务书列清单（时间锚点/实测元数据/integrity 账/导入目录）', async () => {
    const h = makeHarness();
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    const s = await h.svc.scan('1a80ac91');
    expect(s).toMatchObject({ scanned: 1, imported: 1, skipped: 0, errorCount: 0 });
    expect(s.errors).toEqual([]);
    const row = h.inserted[0];
    expect(row).toBeDefined();
    expect(row.device_serial).toBe('1a80ac91');
    expect(row.device_name).toBe('Mi Note 3');
    expect(row.number).toBe('13900000000');
    expect(row.direction).toBeNull();
    expect(row.call_start_ms).toBe(START_MS);
    expect(row.captured_sec).toBeCloseTo(0.24, 3);
    expect(row.call_end_ms).toBe(START_MS + 240);
    expect(row.master_size).toBe(960);
    expect(row.sample_rate).toBe(48000);
    expect(row.channels).toBe(1);
    expect(row.master_path!.startsWith(path.join('C:/rec/miui-import', GOOD_NAME.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')))).toBe(true);
    expect(row.master_sha256).toBe(crypto.createHash('sha256').update(fakeMp3('a')).digest('hex'));
    const ig = row.integrity!;
    expect(ig).toMatchObject({
      source: 'miui-builtin',
      remotePath: GOOD_REMOTE,
      remoteSize: 960,
      format: 'mp3',
      bitrateKbps: 32,
      durationSec: 0.24,
      importedAt: '2026-11-12T08:00:00.000Z',
      contact: '13900000000',
      note: '单声道系统录音，无法按声道区分说话人',
    });
    expect(ig.remoteMtimeMs).toBe(mtimeLocalMs());
    expect(row.call_id).toBeNull();
    // 状态记账
    expect(h.svc.stateOf('1a80ac91')).toEqual({
      lastScanAt: 1763009999000, importedCount: 1, lastError: null,
    });
  });

  it('话单关联：命中 ⇒ call_id 落行；miss ⇒ 留空照常导入', async () => {
    const h = makeHarness();
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    let seenArgs: Parameters<MiuiImportDeps['findCallId']>[0] | null = null;
    h.deps.findCallId = (args) => {
      seenArgs = args;
      return 42;
    };
    await h.svc.scan('S');
    expect(h.inserted[0].call_id).toBe(42);
    expect(seenArgs).toMatchObject({ device_id: 'S', number: '13900000000', call_start_ms: START_MS });
    expect(new Date((seenArgs ?? { timeLike: '' }).timeLike).getTime()).toBe(START_MS);
    // miss：留空不阻断（GOOD 已导入 ⇒ 第一道闸喂三元组，防止本轮重导干扰计数）
    h.deps.listImportedKeys = () => new Set([`${GOOD_REMOTE}|960|${mtimeLocalMs()}`]);
    h.callIdFor = () => null;
    h.deps.findCallId = () => null;
    h.deviceFiles.set(`${MIUI_RECORD_DIR}/13900000000(李四)_20261112010101.mp3`, fakeMp3('b'));
    const s = await h.svc.scan('S');
    expect(s.imported).toBe(1);
    expect(h.inserted[1].call_id).toBeNull();
  });

  it('probe 解析失败 ⇒ 仍如实入库（probeFailed 旗标 + truncated 不猜），错误进摘要不吞', async () => {
    const h = makeHarness();
    h.deviceFiles.set(GOOD_REMOTE, Buffer.from('this is not an mp3 file at all, really'));
    const s = await h.svc.scan('S');
    expect(s.imported).toBe(1);
    expect(s.errors.some((e) => e.includes('MP3 帧头解析失败'))).toBe(true);
    expect(h.inserted[0].captured_sec).toBeNull();
    expect(h.inserted[0].call_end_ms).toBeNull();
    expect(h.inserted[0].integrity!.probeFailed).toBe(true);
    expect(h.inserted[0].integrity!.durationSec).toBeUndefined();
    // 评审 P1-3：status 派生在 insertImportedRecording（DB 层有专项钉）；编排层职责=
    // 把 probeFailed 旗标如实送下去，且无实测可依据时 truncated 必须 false（不猜）
    expect(h.inserted[0].truncated).toBe(false);
  });

  it('probe 成功且末尾帧完整 ⇒ truncated:false 透传（评审 P2 第 3 条）', async () => {
    const h = makeHarness();
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    await h.svc.scan('S');
    expect(h.inserted[0].truncated).toBe(false);
  });
});

describe('双闸去重', () => {
  it('第一道闸（remotePath|size|mtime 命中）⇒ 跳过且零 pull 零读', async () => {
    const h = makeHarness();
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    const mtime = (1763000000 + 7) * 1000;
    h.deps.listImportedKeys = () => new Set([`${GOOD_REMOTE}|960|${mtime}`]);
    const s = await h.svc.scan('S');
    expect(s).toMatchObject({ scanned: 1, imported: 0, skipped: 1 });
    expect(h.pullCalls).toHaveLength(0);
    expect(h.inserted).toHaveLength(0);
  });

  it('第二道闸（sha 已存在）⇒ 跳过并回收刚拉的副本，不入库', async () => {
    const h = makeHarness();
    const content = fakeMp3('a');
    h.deviceFiles.set(GOOD_REMOTE, content);
    h.shaSet.add(crypto.createHash('sha256').update(content).digest('hex'));
    const s = await h.svc.scan('S');
    expect(s).toMatchObject({ imported: 0, skipped: 1 });
    expect(h.inserted).toHaveLength(0);
    expect(h.pullCalls).toHaveLength(1); // 确实拉了，才被闸拦下
    expect(h.localFs.size).toBe(0); // 回收 = 删自己刚拉的，不留残留
  });

  it('同轮重复三元组不重复入库（known 集合滚动登记）', async () => {
    const h = makeHarness();
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    const s1 = await h.svc.scan('S');
    expect(s1.imported).toBe(1);
    // 第二趟：listImportedKeys 仍空（假 DB 未更新），但 sha 闸命中 ⇒ 跳过回收
    h.shaSet.add(h.inserted[0].master_sha256);
    const s2 = await h.svc.scan('S');
    expect(s2).toMatchObject({ imported: 0, skipped: 1 });
    expect(h.svc.stateOf('S').importedCount).toBe(1);
  });
});

describe('三态结构化返回（零 pull 零入库）', () => {
  it('开关关闭 ⇒ disabled 且完全不触设备', async () => {
    const h = makeHarness();
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    h.deps.isEnabled = () => false;
    const s = await h.svc.scan('S');
    expect(s.disabled).toBe(true);
    expect(h.runAdbCalls).toBe(0);
    expect(h.pullCalls).toHaveLength(0);
  });

  it('目录缺失 ⇒ dirMissing', async () => {
    const h = makeHarness();
    h.lsOutcome = { ok: false, output: "ls: '/storage/emulated/0/MIUI/sound_recorder/call_rec': No such file or directory" };
    const s = await h.svc.scan('S');
    expect(s.dirMissing).toBe(true);
    expect(s.deviceUnreachable).toBeUndefined();
    expect(h.pullCalls).toHaveLength(0);
  });

  it('设备不可达 ⇒ deviceUnreachable（与无目录分报）', async () => {
    const h = makeHarness();
    h.lsOutcome = { ok: false, output: "error: device 'S' not found" };
    const s = await h.svc.scan('S');
    expect(s.deviceUnreachable).toBe(true);
    expect(s.dirMissing).toBeUndefined();
  });

  it('serial 为空 ⇒ 空摘要不抛', async () => {
    const h = makeHarness();
    const s = await h.svc.scan('');
    expect(s.scanned).toBe(0);
  });
});

describe('并发与失败纪律', () => {
  it('同 serial 合流：并发两请求共享一趟扫描（pull 只发生一次）', async () => {
    const h = makeHarness();
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const realPull = h.deps.pull;
    h.deps.pull = async (serial, remote, local) => {
      await gate;
      return realPull(serial, remote, local);
    };
    const p1 = h.svc.scan('S');
    const p2 = h.svc.scan('S');
    expect(p2).toBe(p1);
    release();
    const [s1, s2] = await Promise.all([p1, p2]);
    expect(s1).toBe(s2);
    expect(h.pullCalls).toHaveLength(1);
    // 在途清干净后可再扫（第三趟真的又发起）
    h.deviceFiles.clear();
    await h.svc.scan('S');
    expect(h.runAdbCalls).toBeGreaterThan(1);
  });

  it('pull 失败 ⇒ 记错误、不入库、不抛', async () => {
    const h = makeHarness();
    // 设备有该文件的 ls 名但内容缺失 ⇒ pull 报退出码失败
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    h.deps.pull = async () => ({ ok: false, error: 'pull 退出码 1：device offline' });
    const s = await h.svc.scan('S');
    expect(s).toMatchObject({ scanned: 1, imported: 0 });
    expect(s.errors.some((e) => e.includes('拉取失败'))).toBe(true);
    expect(h.svc.stateOf('S').lastError).toContain('拉取失败');
    expect(h.inserted).toHaveLength(0);
  });

  it('单文件 stat 失败只跳过该文件，其余照常导入', async () => {
    const h = makeHarness();
    const good2 = `${MIUI_RECORD_DIR}/13900000000(李四)_20261112010101.mp3`;
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    h.deviceFiles.set(good2, fakeMp3('b'));
    h.statFail.add(GOOD_REMOTE);
    const s = await h.svc.scan('S');
    expect(s).toMatchObject({ scanned: 1, imported: 1 });
    expect(s.errors.some((e) => e.includes('stat 失败'))).toBe(true);
  });

  it('脏名文件 ⇒ 跳过并记录，不猜号码', async () => {
    const h = makeHarness();
    h.deviceFiles.set(`${MIUI_RECORD_DIR}/随手起的名字.mp3`, fakeMp3('a'));
    const s = await h.svc.scan('S');
    expect(s).toMatchObject({ scanned: 1, imported: 0, skipped: 1 });
    expect(s.errors.some((e) => e.includes('文件名无法解析'))).toBe(true);
  });

  it('errors 呈现截断 ≤CAP 但 errorCount 如实全量', async () => {
    const h = makeHarness();
    for (let i = 0; i < MIUI_SCAN_ERROR_CAP + 5; i++) {
      const ts = String(20261112000000 + i);
      h.deviceFiles.set(`${MIUI_RECORD_DIR}/坏名${i}.mp3_`.replace(/_$/, `_${ts}.mp3`), fakeMp3('x'));
    }
    // 全部名字非法 ⇒ 全部 skipped + 错误记录
    const s = await h.svc.scan('S');
    expect(s.errors.length).toBeLessThanOrEqual(MIUI_SCAN_ERROR_CAP);
    expect(s.errorCount).toBe(MIUI_SCAN_ERROR_CAP + 5);
    expect(s.skipped).toBe(MIUI_SCAN_ERROR_CAP + 5);
  });

  it('insert 抛错（DB 炸）⇒ 收敛进 errors，扫描整体不抛', async () => {
    const h = makeHarness();
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    h.deps.insert = () => { throw new Error('SQLITE_BUSY'); };
    const s = await h.svc.scan('S');
    expect(s.errors.some((e) => e.includes('SQLITE_BUSY'))).toBe(true);
    expect(s.imported).toBe(0);
  });
});

describe('scheduleScan 与本地文件纪律', () => {
  it('scheduleScan：缺省延迟 2000ms 经注入 setTimer，触发后真的扫描', async () => {
    const h = makeHarness();
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    h.svc.scheduleScan('S');
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(MIUI_SCAN_DELAY_MS);
    h.timers[0].run();
    await new Promise((r) => setImmediate(r));
    expect(h.inserted).toHaveLength(1);
  });

  it('scheduleScan 空 serial ⇒ 不排期', () => {
    const h = makeHarness();
    h.svc.scheduleScan('');
    expect(h.timers).toHaveLength(0);
  });

  it('重名避让 _2：既有同名文件内容分毫不动', async () => {
    const h = makeHarness();
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    const first = path.join('C:/rec/miui-import', GOOD_NAME);
    h.localFs.set(first, Buffer.from('USER-EXISTING'));
    const s = await h.svc.scan('S');
    expect(s.imported).toBe(1);
    expect(h.pullCalls[0].local).toBe(path.join('C:/rec/miui-import', GOOD_NAME.replace('.mp3', '_2.mp3')));
    expect(h.localFs.get(first)!.toString()).toBe('USER-EXISTING');
  });

  it('stateOf 未知设备 ⇒ 空态副本（不是 undefined）', () => {
    const h = makeHarness();
    const st = h.svc.stateOf('never-seen');
    expect(st).toEqual({ lastScanAt: null, importedCount: 0, lastError: null });
    st.importedCount = 99; // 副本改动不污染内部
    expect(h.svc.stateOf('never-seen').importedCount).toBe(0);
  });
});

/* ==================== 评审 P1-2：扫描异常收敛（热路径零 unhandled rejection） ==================== */

describe('扫描异常收敛（评审 P1-2）', () => {
  it('isEnabled 抛错 ⇒ scan 正常 resolve、errors/lastError 有账、不抛', async () => {
    const h = makeHarness();
    h.deps.isEnabled = () => {
      throw new Error('settings 表炸了');
    };
    const s = await h.svc.scan('S');
    expect(s.errors.some((e) => e.includes('settings 表炸了'))).toBe(true);
    expect(s.errorCount).toBe(1);
    expect(h.svc.stateOf('S').lastError).toContain('settings 表炸了');
  });

  it('importRoot 抛错（设备有文件时才走到）⇒ 同样收敛不抛', async () => {
    const h = makeHarness();
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    h.deps.importRoot = () => {
      throw new Error('盘符没了');
    };
    const s = await h.svc.scan('S');
    expect(s.errors.some((e) => e.includes('盘符没了'))).toBe(true);
    expect(s.imported).toBe(0);
    expect(h.pullCalls).toHaveLength(0);
    expect(h.svc.stateOf('S').lastError).toContain('盘符没了');
  });

  it('记账 finally 自身抛（deps.now 炸）⇒ scheduleScan 的 .catch 兜住，无 unhandledRejection', async () => {
    const h = makeHarness();
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    const logs: string[] = [];
    h.deps.log = (m) => logs.push(m);
    h.deps.now = () => {
      throw new Error('时钟炸了');
    };
    const unhandled: unknown[] = [];
    const grab = (r: unknown) => unhandled.push(r);
    process.on('unhandledRejection', grab);
    try {
      h.svc.scheduleScan('S');
      expect(h.timers).toHaveLength(1);
      // 旧写法 `void this.scan(serial)`：下面这行触发后 rejection 无主 → 监听必红
      h.timers[0].run();
      await new Promise((r) => setTimeout(r, 50));
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toHaveLength(0);
      expect(logs.some((l) => l.includes('时钟炸了'))).toBe(true);
    } finally {
      process.off('unhandledRejection', grab);
    }
  });

  it('scan() 直调时 deps.now 抛 ⇒ 由调用方 await 捕获（契约：reject 只发生在记账层）', async () => {
    const h = makeHarness();
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    h.deps.now = () => {
      throw new Error('clock-down');
    };
    await expect(h.svc.scan('S')).rejects.toThrow('clock-down');
  });
});

/* ==================== 评审 P2 第 6/7 条：本地副本纪律 ==================== */

describe('本地副本纪律（重名溢出 + 失败回收）', () => {
  const DIR = 'C:/rec/miui-import';
  const STEM = GOOD_NAME.slice(0, GOOD_NAME.length - '.mp3'.length);
  const p = (suffix: string) => path.join(DIR, `${STEM}${suffix}.mp3`);
  /** base + _2.._99 + _x.._x50 ＝ uniqueLocalPath 的全部候选槽 */
  function seedAllSlots(h: Harness): void {
    h.localFs.set(p(''), Buffer.from('X'));
    for (let i = 2; i < 100; i++) h.localFs.set(p(`_${i}`), Buffer.from('X'));
    h.localFs.set(p('_x'), Buffer.from('X'));
    for (let j = 2; j <= 50; j++) h.localFs.set(p(`_x${j}`), Buffer.from('X'));
  }

  it('_x 兜底同样过 exists 检查：_x 已占用 ⇒ 落 _x2（旧实现裸返回 _x＝覆盖既有文件）', async () => {
    const h = makeHarness();
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    h.localFs.set(p(''), Buffer.from('X'));
    for (let i = 2; i < 100; i++) h.localFs.set(p(`_${i}`), Buffer.from('X'));
    h.localFs.set(p('_x'), Buffer.from('X'));
    await h.svc.scan('S');
    expect(h.pullCalls[0].local).toBe(p('_x2'));
    expect(h.localFs.get(p('_x'))!.toString()).toBe('X');
  });

  it('候选全占满 ⇒ 显式抛错收敛为导入失败：零 pull、零覆盖、既有文件分毫不动', async () => {
    const h = makeHarness();
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    seedAllSlots(h);
    const before = h.localFs.size;
    const s = await h.svc.scan('S');
    expect(s.imported).toBe(0);
    expect(h.pullCalls).toHaveLength(0);
    expect(h.inserted).toHaveLength(0);
    expect(s.errors.some((e) => e.includes('拒绝覆盖'))).toBe(true);
    expect(h.localFs.size).toBe(before);
    for (const v of h.localFs.values()) expect(v.toString()).toBe('X');
  });

  it('readFile 抛错 ⇒ 本轮刚 pull 的副本被回收（不留 _2 孤儿累积）', async () => {
    const h = makeHarness();
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    const realRead = h.deps.readFile;
    h.deps.readFile = async (p2) => {
      await realRead(p2);
      throw new Error('EIO read');
    };
    const s = await h.svc.scan('S');
    expect(s.errors.some((e) => e.includes('EIO read'))).toBe(true);
    expect(s.imported).toBe(0);
    expect(h.localFs.size).toBe(0);
    expect(h.inserted).toHaveLength(0);
  });

  it('insert 抛错 ⇒ 副本回收；pull 前就存在的用户文件不牵连', async () => {
    const h = makeHarness();
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    h.localFs.set(p(''), Buffer.from('USER-EXISTING')); // 占原名 ⇒ 本轮落 _2
    h.deps.insert = () => {
      throw new Error('SQLITE_BUSY');
    };
    const s = await h.svc.scan('S');
    expect(s.errors.some((e) => e.includes('SQLITE_BUSY'))).toBe(true);
    expect(h.localFs.get(p(''))!.toString()).toBe('USER-EXISTING');
    expect(h.localFs.size).toBe(1); // _2 副本已回收，只剩用户原件
  });
});

/* ==================== M1 接线守卫（readSrc 家族；评审 P1 防假绿复发） ==================== */

describe('M1 接线守卫（readSrc）', () => {
  const ROOT = path.resolve(__dirname, '../../');
  const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const BOOT = readSrc('src/callAudio/bootstrap.ts');
  const MAIN = readSrc('src/main.js');
  const SVC = readSrc('src/callAudio/miuiImportService.ts');
  const DB = readSrc('src/db/callRecordingService.ts');

  it('P1-1：miui runAdb 适配器取 stdout || stderr，且 adbShell 真的收 stderr', () => {
    const getMiui = /export function getMiuiImport[\s\S]*?\n\s*return miuiImport;\n\}/.exec(BOOT)?.[0] ?? '';
    expect(getMiui).not.toBe('');
    expect(getMiui).toContain('stdout || stderr');
    expect(getMiui).not.toMatch(/output: stdout\s*\}/);
    const shell = /function adbShell[\s\S]*?\n\}\n/.exec(BOOT)?.[0] ?? '';
    expect(shell).toContain('child.stderr');
  });

  it('P1-2：scanOnce 外层 catch 在位，scheduleScan 无裸 void 调用', () => {
    expect(SVC).not.toMatch(/void this\.scan\(/);
    expect(SVC).toMatch(/扫描异常/);
    expect(SVC).toMatch(/this\.scan\(serial\)\.catch\(/);
  });

  it('P1-3：INSERT 的 status 由 probeFailed 派生（不再无条件 ready）', () => {
    expect(DB).toMatch(/probeFailed\s*\?\s*'failed'\s*:\s*'ready'/);
  });

  it('M2（2026-11-13）：P1-3b 拒绝分支退役＋MP3 分派接线在位（缺一环即静默回退 M1 行为）', () => {
    const ASRQ = readSrc('src/callAudio/asrQueue.ts');
    const fn = /export function callAudioTranscribe\([\s\S]*?\n\}\n/.exec(BOOT)?.[0] ?? '';
    // ① 手动入口：函数体内不再出现 miui 拒绝（与行为测试互为内外钉）
    expect(fn).not.toContain('miui-builtin');
    expect(fn).not.toContain('MIUI_IMPORTED_ASR_NOTE');
    // ② bootstrap 取数投影必须把 audio_source 交给 transcribeOne（分派的前提）
    expect(BOOT).toContain('audio_source: r.audio_source ?? null');
    // ③ asrQueue 按 audio_source 分派到 MP3 路径（不是按字节嗅探）
    expect(ASRQ).toContain("row.audio_source === 'miui-builtin'");
    // ④ DB 取数窗的 M1 豁免不得复活；迁移函数在位（存量行进窗的另一半）
    expect(DB).not.toContain("audio_source <> 'miui-builtin'");
    expect(DB).toContain('migrateMiuiSkippedPlaceholders');
    expect(MAIN).not.toMatch(/\{\s*ok:\s*callAudioTranscribe\(/);
  });

  it('L-C：callAudio:miuiSetEnabled 五层接线在位（service 导出↔bootstrap 封装↔main 注册↔preload 桥↔types 声明，缺一层即静默失效）', () => {
    const PRELOAD = readSrc('src/preload.js');
    const TYPES = readSrc('src/types.d.ts');
    expect(DB).toContain('export function writeMiuiImportEnabled(');
    const fn = /export function callAudioMiuiSetEnabled\([\s\S]*?\n\}\n/.exec(BOOT)?.[0] ?? '';
    expect(fn).not.toBe('');
    expect(fn).toContain('writeMiuiImportEnabled(enabled)');
    expect(MAIN).toContain("ipcMain.handle('callAudio:miuiSetEnabled'");
    // 注册点薄转发零逻辑（同 miuiScanNow 纪律）：体内只调 bootstrap 封装
    const handler = MAIN.slice(MAIN.indexOf("ipcMain.handle('callAudio:miuiSetEnabled'"));
    expect(handler.slice(0, handler.indexOf('});'))).toContain('callAudioMiuiSetEnabled(input)');
    expect(PRELOAD).toMatch(
      /callAudioMiuiSetEnabled:\s*\(input\)\s*=>\s*ipcRenderer\.invoke\('callAudio:miuiSetEnabled',\s*input\)/,
    );
    expect(TYPES).toMatch(
      /callAudioMiuiSetEnabled:\s*\(input:\s*\{\s*enabled:\s*boolean\s*\}\)\s*=>\s*Promise<\{\s*ok:\s*boolean;\s*enabled\?:\s*boolean;\s*error\?:\s*string\s*\}>/,
    );
  });

  it('L-C 前置小补丁：callAudio:miuiImportState 的 enabled 五层接线在位（service 读源↔bootstrap 信封↔main 注册↔preload 桥↔types 声明）', () => {
    const PRELOAD = readSrc('src/preload.js');
    const TYPES = readSrc('src/types.d.ts');
    // 值单源：enabled＝readMiuiImportEnabled 读面（与 writeMiuiImportEnabled 同键同出处），
    // bootstrap 只转发调用，不得另设第二份缓存/推导
    expect(DB).toContain('export function readMiuiImportEnabled(');
    const fn = /export function callAudioMiuiImportState\([\s\S]*?\n\}\n/.exec(BOOT)?.[0] ?? '';
    expect(fn).not.toBe('');
    expect(fn).toContain('enabled: readMiuiImportEnabled()');
    expect(fn).toMatch(/ok:\s*boolean;\s*enabled\?:\s*boolean;\s*state\?:\s*MiuiImportStateView;\s*error\?:\s*string/);
    // 读取异常收敛信封不抛（setEnabled 家族同纪律；state 面本就零 IO）
    expect(fn).toContain('catch');
    expect(MAIN).toContain("ipcMain.handle('callAudio:miuiImportState'");
    const handler = MAIN.slice(MAIN.indexOf("ipcMain.handle('callAudio:miuiImportState'"));
    expect(handler.slice(0, handler.indexOf('});'))).toContain('callAudioMiuiImportState(input)');
    expect(PRELOAD).toMatch(
      /callAudioMiuiImportState:\s*\(input\)\s*=>\s*ipcRenderer\.invoke\('callAudio:miuiImportState',\s*input\)/,
    );
    expect(TYPES).toMatch(
      /callAudioMiuiImportState:\s*\(input:\s*\{\s*serial:\s*string\s*\}\)\s*=>\s*Promise<\{\s*ok:\s*boolean;\s*enabled\?:\s*boolean;\s*state\?:\s*_MiuiImportStateView;\s*error\?:\s*string\s*\}>/,
    );
  });
});

/** 与 harness mtimeOf 同式的期望值（测试内唯一出处） */
function mtimeLocalMs(): number {
  return (1763000000 + 7) * 1000;
}
