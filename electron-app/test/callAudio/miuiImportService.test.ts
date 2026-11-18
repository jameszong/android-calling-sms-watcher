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
  MIUI_SCAN_RETRY_DELAYS_MS,
  type MiuiImportDeps,
} from '../../src/callAudio/miuiImportService.js';
import { AsrQueue } from '../../src/callAudio/asrQueue.js';
import type { InsertImportedInput } from '../../src/db/callRecordingService.js';
import type { AsrJobRow } from '../../src/callAudio/asrQueue.js';
import type { AsrParsed } from '../../src/callAudio/mimoAsr.js';
import type { AsrPatch } from '../../src/db/callRecordingService.js';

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
  timers: Array<{ ms: number; run: () => void; cancelled: boolean }>;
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
    // N2：返回取消函数（与生产 clearTimeout 同形）；cancelled 旗标供重排断言
    setTimer: (ms, run) => {
      const slot = { ms, run, cancelled: false };
      timers.push(slot);
      return () => {
        slot.cancelled = true;
      };
    },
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

/* ==================== N1（2026-11-18）：导入成功后 onImported 唤醒端口 ==================== */

describe('N1 onImported：真正插入且 probe 非 null 才回调', () => {
  it('新导入成功 ⇒ onImported(id) 恰好一次，id = insert 返回值', async () => {
    const h = makeHarness();
    const seen: number[] = [];
    h.deps.onImported = (id) => seen.push(id);
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    const s = await h.svc.scan('S');
    expect(s.imported).toBe(1);
    expect(h.inserted).toHaveLength(1);
    expect(seen).toEqual([1001]); // harness insert 返回 1000+序号
  });

  it('sha 命中跳过 / 文件名跳过 / 第一道闸跳过 ⇒ onImported 零调用', async () => {
    const h = makeHarness();
    const seen: number[] = [];
    h.deps.onImported = (id) => seen.push(id);
    // ① sha 命中
    const content = fakeMp3('a');
    h.deviceFiles.set(GOOD_REMOTE, content);
    h.shaSet.add(crypto.createHash('sha256').update(content).digest('hex'));
    await h.svc.scan('S');
    // ② 脏名
    h.deviceFiles.set(`${MIUI_RECORD_DIR}/无法解析的名字.mp3`, fakeMp3('b'));
    // ③ 第一道闸（remotePath|size|mtime 命中）
    h.deviceFiles.set(`${MIUI_RECORD_DIR}/13900000000(王五)_20261112020202.mp3`, fakeMp3('c'));
    const f3 = `${MIUI_RECORD_DIR}/13900000000(王五)_20261112020202.mp3`;
    h.deps.listImportedKeys = () => new Set([`${f3}|${fakeMp3('c').length}|${(1763000000 + 7) * 1000}`]);
    const s = await h.svc.scan('S');
    expect(s.imported).toBe(0);
    expect(h.inserted).toHaveLength(0);
    expect(seen).toEqual([]);
  });

  it('probeFailed（probe 为 null 的坏件仍入库）⇒ onImported 不调用（不可播行不送转写）', async () => {
    const h = makeHarness();
    const seen: number[] = [];
    h.deps.onImported = (id) => seen.push(id);
    h.deviceFiles.set(GOOD_REMOTE, Buffer.from('definitely not an mp3 frame stream'));
    const s = await h.svc.scan('S');
    expect(s.imported).toBe(1);
    expect(h.inserted).toHaveLength(1);
    expect(h.inserted[0].integrity!.probeFailed).toBe(true);
    expect(seen).toEqual([]);
  });

  it('onImported 抛错 ⇒ 吞掉记 log，导入计数与 summary 不受影响', async () => {
    const h = makeHarness();
    const logs: string[] = [];
    h.deps.log = (m) => logs.push(m);
    h.deps.onImported = () => {
      throw new Error('队列炸了');
    };
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    const s = await h.svc.scan('S');
    expect(s.imported).toBe(1);
    expect(s.errorCount).toBe(0);
    expect(logs.some((l) => l.includes('队列炸了'))).toBe(true);
  });

  it('onImported 未注入 ⇒ 导入照常（端口可选，向后兼容）', async () => {
    const h = makeHarness();
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    const s = await h.svc.scan('S');
    expect(s.imported).toBe(1);
  });
});

/* ==================== N2（2026-11-18）：挂机后有界重试 scheduleScanPlan ==================== */

describe('N2 scheduleScanPlan：五档重试计划', () => {
  it('常量即规格：[2000,15000,45000,120000,300000] 五档覆盖 5 分钟', () => {
    expect(MIUI_SCAN_RETRY_DELAYS_MS).toEqual([2000, 15000, 45000, 120000, 300000]);
  });

  it('scheduleScanPlan 按序排期 5 次 setTimer，逐档延迟与常量一致', () => {
    const h = makeHarness();
    h.svc.scheduleScanPlan('S');
    expect(h.timers).toHaveLength(5);
    expect(h.timers.map((t) => t.ms)).toEqual([2000, 15000, 45000, 120000, 300000]);
  });

  it('每个计时器触发都真的发起一趟 scan（空目录也不阻止后续重试）', async () => {
    const h = makeHarness();
    // 目录为空：每趟扫描 scanned=0，但五趟都必须真跑（runAdbCalls 计数递增）
    h.svc.scheduleScanPlan('S');
    for (let i = 0; i < 5; i++) {
      const before = h.runAdbCalls;
      h.timers[i].run();
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      expect(h.runAdbCalls).toBeGreaterThan(before);
    }
  });

  it('同 serial 新 plan 取消旧 plan 未触发的计时器（重挂/重连不叠扫）', async () => {
    const h = makeHarness();
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('a'));
    h.svc.scheduleScanPlan('S');
    // 只触发第一档，剩余 4 档挂起
    h.timers[0].run();
    await new Promise((r) => setImmediate(r));
    h.svc.scheduleScanPlan('S');
    // 旧 plan 的第 2..5 档已被取消
    for (let i = 1; i < 5; i++) expect(h.timers[i].cancelled).toBe(true);
    // 新 plan 又排了 5 档
    expect(h.timers).toHaveLength(10);
    expect(h.timers.slice(5).map((t) => t.ms)).toEqual([2000, 15000, 45000, 120000, 300000]);
    // 新 plan 第一档触发仍真扫（第一趟已导入 ⇒ 第二趟 sha/三元组闸跳过，但 adb 必须真发）
    const before = h.runAdbCalls;
    h.timers[5].run();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(h.runAdbCalls).toBeGreaterThan(before);
  });

  it('空 serial ⇒ 不排期；异 serial 的 plan 互不取消', () => {
    const h = makeHarness();
    h.svc.scheduleScanPlan('');
    expect(h.timers).toHaveLength(0);
    h.svc.scheduleScanPlan('A');
    h.svc.scheduleScanPlan('B');
    expect(h.timers).toHaveLength(10);
    expect(h.timers.slice(0, 5).every((t) => !t.cancelled)).toBe(true);
  });

  it('既有 scheduleScan(serial, delay) 单次语义保留（旧调用点零回归）', () => {
    const h = makeHarness();
    h.svc.scheduleScan('S', 777);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBe(777);
    h.svc.scheduleScan('S');
    expect(h.timers[1].ms).toBe(MIUI_SCAN_DELAY_MS);
  });
});

/* ==================== N1+N2 接线守卫（bootstrap 源级钉） ==================== */

describe('N1+N2 接线守卫（bootstrap/main 源级）', () => {
  const ROOT = path.resolve(__dirname, '../../');
  const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const BOOT = readSrc('src/callAudio/bootstrap.ts');

  it('N1-①：miuiImport deps 的 insert 闭包保留返回值并 queue?.enqueue(id)，且注入 onImported', () => {
    const fn = /export function getMiuiImport[\s\S]*?\n\s*return miuiImport;\n\}/.exec(BOOT)?.[0] ?? '';
    expect(fn).not.toBe('');
    // insert 返回值必须接住（旧的 `insert: (input) => insertImportedRecording(input)` 已能返回值，
    // 这里钉的是「拿到 id 后叫醒队列」这条链）
    expect(fn).toMatch(/onImported/);
    expect(fn).toMatch(/queue\?\.enqueue\(/);
  });

  it('N1-②：callAudioWriteSettings 成功后 queue?.wake()（开启转写/配 key 后免重启补转）', () => {
    const fn = /export function callAudioWriteSettings\([\s\S]*?\n\}\n/.exec(BOOT)?.[0] ?? '';
    expect(fn).not.toBe('');
    expect(fn).toContain('queue?.wake()');
    // wake 必须在门禁成功分支之后（gate.ok=false 提前 return 的路径不许有 wake）
    const gateFail = fn.indexOf('if (!gate.ok)');
    const wakeAt = fn.indexOf('queue?.wake()');
    expect(gateFail).toBeGreaterThanOrEqual(0);
    expect(wakeAt).toBeGreaterThan(gateFail);
  });

  it('N1-③：AsrQueue 暴露公开 wake()，stop() 后 schedule 被 shutdown 闩挡住', () => {
    const ASRQ = readSrc('src/callAudio/asrQueue.ts');
    expect(ASRQ).toMatch(/wake\(\)\s*:\s*void|wake\(\)\s*\{/);
    expect(ASRQ).toMatch(/if \(this\.shutdown \|\| this\.scheduled\) return;/);
  });

  it('N2-①：callAudioMiuiScheduleScan 改调 scheduleScanPlan（挂机后五档重试的接线点）', () => {
    const fn = /export function callAudioMiuiScheduleScan[\s\S]*?\n\}\n/.exec(BOOT)?.[0] ?? '';
    expect(fn).not.toBe('');
    expect(fn).toContain('scheduleScanPlan');
  });

  it('N2-②：miuiImport deps.setTimer 返回 clearTimeout（plan 取消链的生产侧）', () => {
    const fn = /export function getMiuiImport[\s\S]*?\n\s*return miuiImport;\n\}/.exec(BOOT)?.[0] ?? '';
    const timerBlock = /setTimer:\s*\(ms,\s*run\)\s*=>\s*\{[\s\S]*?\}/.exec(fn)?.[0] ?? '';
    expect(timerBlock).toContain('clearTimeout');
    expect(timerBlock).toContain('unref');
  });
});

/* ==================== N1 端到端（假件）：导入 → enqueue → transcribe 成功 → 纪要入队 ==================== */

describe('N1 端到端：MIUI 导入 ⇒ onImported ⇒ AsrQueue 转写成功 ⇒ enqueueSummary 收到 id', () => {
  it('全链假件跑通（纪要链的唯一自动入口被唤醒）', async () => {
    const h = makeHarness();
    const summaryIds: number[] = [];
    const wavBuf = fakeMp3('e2e');

    // AsrQueue 假 deps：门禁全开 mimo、假 request 一次成功、计时器直存手动触发
    const timerRuns: Array<() => void> = [];
    const updates: Array<{ id: number; patch: AsrPatch }> = [];
    const q = new AsrQueue({
      loadSettings: () => ({
        asrEnabled: true,
        asrProvider: 'mimo',
        asrConsentAt: '2026-11-18 10:00:00',
        asrApiKey: 'sk-fake-e2e-key-123456',
      }),
      readMasterWav: () => wavBuf,
      request: async (): Promise<AsrParsed> => ({ ok: true, text: '端到端转写文本', seconds: 1, tokens: 5, retryable: false }),
      updateAsr: (id, patch) => updates.push({ id, patch }),
      now: () => Date.now(),
      log: () => undefined,
      onEvent: () => undefined,
      enqueueSummary: (id) => summaryIds.push(id),
      pendingIds: () => [],
      loadJob: (id): AsrJobRow => ({
        id,
        master_path: 'C:/rec/miui-import/e2e.mp3',
        asr_attempts: 0,
        status: 'finalized',
        channels: 1,
        audio_source: 'miui-builtin',
      }),
      requeueStale: () => 0,
      hasDeferred: () => false,
      setTimer: (_ms, run) => {
        timerRuns.push(run);
        return () => undefined;
      },
    });

    // 接线：onImported ⇒ queue.enqueue(id)（bootstrap 生产形态的同形重演）
    h.deps.onImported = (id) => q.enqueue(id);
    h.deviceFiles.set(GOOD_REMOTE, fakeMp3('e2e'));
    const s = await h.svc.scan('S');
    expect(s.imported).toBe(1);
    const importedId = 1001;

    // enqueue 排程的定时器触发 ⇒ 泵消化该 id ⇒ done ⇒ enqueueSummary
    expect(timerRuns.length).toBeGreaterThan(0);
    timerRuns[timerRuns.length - 1]();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    // 该 id 走过了转写（running → done 更新链），且纪要队列收到了同一个 id
    expect(updates.some((u) => u.id === importedId && u.patch.asr_status === 'done')).toBe(true);
    expect(summaryIds).toEqual([importedId]);
  });
});

/** 与 harness mtimeOf 同式的期望值（测试内唯一出处） */
function mtimeLocalMs(): number {
  return (1763000000 + 7) * 1000;
}
