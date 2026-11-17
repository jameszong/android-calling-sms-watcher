/**
 * M1 miuiRecorder 表驱动单测（2026-11-12 老机型兼容波）。
 * 零真实设备/子进程/网络：adb 全部走注入的假 runAdb；electron 被 mock（adbPath 顶层 import）。
 * 钉五面：文件名解析（含嵌套括号/本地时区回验）、shell 引号、ls/stat 解析与分类、
 * pull 参数数组直传（假 spawn）、probeMp3 合成帧数学（CBR/VBR/pad/ID3/截断/非 L3/垃圾）。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getAppPath: () => '/fake/app', getPath: () => '/tmp/fake-userdata' } }));

import {
  MIUI_RECORD_DIR,
  listMiuiRecordings,
  parseLsLines,
  parseMiuiRecordingName,
  parseMiuiTimestamp,
  parseStatLine,
  probeMp3,
  pullMiuiRecording,
  quoteShellArg,
  type MiuiRunAdb,
} from '../../src/callAudio/miuiRecorder.js';

/* ==================== 合成 MP3 帧 ==================== */

/** MPEG1 LayerIII 帧（b1=0xFB 无 CRC）；b2 高位码率索引、位 3-2 采样率、位 1 pad */
function mpeg1Frame(frameLen: number, b2: number, b3 = 0xc4): Buffer {
  const f = Buffer.alloc(frameLen, 0);
  f[0] = 0xff;
  f[1] = 0xfb;
  f[2] = b2;
  f[3] = b3;
  return f;
}

/** 32kbps @ 48kHz：帧长 floor(144*32000/48000)=96；mono b3=0xC4（mode=11） */
const B2_32K_48K_NOPAD = 0x14;
const B2_32K_48K_PAD = 0x16; // pad 位=1 ⇒ 帧长 97
const B2_40K_48K = 0x24; // 40kbps ⇒ 120B（VBR 混帧用）

function cbrFile(frames: number, frame: () => Buffer): Buffer {
  const parts: Buffer[] = [];
  for (let i = 0; i < frames; i++) parts.push(frame());
  return Buffer.concat(parts);
}

/* ==================== 文件名解析 ==================== */

describe('parseMiuiRecordingName（真机形态 + 边界）', () => {
  it.each([
    // [文件名, 号码, 联系人, 期望 startMs 构造参数（本地时区）]
    ['13900000000(13900000000)_20261112135506.mp3', '13900000000', '13900000000', [2026, 10, 12, 13, 55, 6]],
    ['张伟(李娜)_20261112010101.mp3', '张伟', '李娜', [2026, 10, 12, 1, 1, 1]],
    ['13900000000()_20261112000000.mp3', '13900000000', '', [2026, 10, 12, 0, 0, 0]],
    ['10086(张 三 )_20261112235959.mp3', '10086', '张 三 ', [2026, 10, 12, 23, 59, 59]],
    ['10086(张(三))_20261112120000.mp3', '10086', '张(三)', [2026, 10, 12, 12, 0, 0]],
    ['123(abc)_20261112120000.MP3', '123', 'abc', [2026, 10, 12, 12, 0, 0]],
  ])('合法名 %s', (name, number, contact, [y, mo, d, h, mi, s]) => {
    const r = parseMiuiRecordingName(name);
    expect(r).not.toBeNull();
    expect(r!.number).toBe(number);
    expect(r!.contact).toBe(contact);
    expect(r!.startMs).toBe(new Date(y, mo, d, h, mi, s).getTime());
  });

  it.each([
    '无括号.mp3',
    '13900000000(联系人).mp3',
    '13900000000()_20261112135506.wav',
    '()_20261112135506.mp3',
    ' ()_20261112135506.mp3', // 号码段只剩空格：trim 后为空 ⇒ 不猜
    '(  )_20261112135506.mp3',
    '13900000000 ()_20261112135506.txt',
    '13900000000()_2026111213550.mp3', // 13 位时间戳
    '13900000000()_20261312135506.mp3', // 月 13
    '13900000000()_20261132135506.mp3', // 日 32（Date 会进位 ⇒ 回验必须拒）
    '13900000000()_20260230135506.mp3', // 2 月 30
    '13900000000()_20261112255506.mp3', // 时 25
    '13900000000()_20261112136006.mp3', // 分 60
    '13900000000()_20261112135560.mp3', // 秒 60
    '',
  ])('非法名 %j ⇒ null', (name) => {
    expect(parseMiuiRecordingName(name)).toBeNull();
  });

  it('非字符串入参不抛', () => {
    expect(parseMiuiRecordingName(undefined as unknown as string)).toBeNull();
    expect(parseMiuiRecordingName(null as unknown as string)).toBeNull();
  });
});

describe('parseMiuiTimestamp', () => {
  it('逐字段落回本地 Date（不做 UTC 误读）', () => {
    expect(parseMiuiTimestamp('20261112135506')).toBe(new Date(2026, 10, 12, 13, 55, 6).getTime());
  });
  it.each(['', '2026', '2026111213550A', '20261332130000'])('脏串 %j ⇒ null', (s) => {
    expect(parseMiuiTimestamp(s)).toBeNull();
  });
});

/* ==================== shell 引号 / 输出解析 ==================== */

describe('quoteShellArg', () => {
  it.each([
    ['/a/b.mp3', "'/a/b.mp3'"],
    ["it's", `'it'\\''s'`],
    ['13900000000(13900000000)_20261112135506.mp3', "'13900000000(13900000000)_20261112135506.mp3'"],
    ['$HOME`id`', "'$HOME`id`'"], // 单引号形态压死展开——注入防线本体
  ])('%s', (input, want) => {
    expect(quoteShellArg(input)).toBe(want);
  });
});

describe('parseLsLines', () => {
  it('剥 \\r、过滤目录行/隐藏件/非 mp3、保留空格与中文', () => {
    const out =
      ' 13900000000(13900000000)_20261112135506.mp3\r\n' +
      '子目录/\r\n' +
      '.hidden.mp3\r\n' +
      '说明.txt\r\n' +
      '\r\n' +
      '张伟(李娜)_20261112010101.mp3\r\n';
    expect(parseLsLines(out)).toEqual([
      '13900000000(13900000000)_20261112135506.mp3',
      '张伟(李娜)_20261112010101.mp3',
    ]);
  });
});

describe('parseStatLine', () => {
  it.each([
    ['55776|1763000000', { sizeBytes: 55776, mtimeMs: 1763000000000 }],
    ['  55776|1763000000\r\n', { sizeBytes: 55776, mtimeMs: 1763000000000 }],
    ['abc', null],
    ['55776|abc', null],
    ['', null],
  ])('%j', (line, want) => {
    expect(parseStatLine(line)).toEqual(want);
  });
});

/* ==================== listMiuiRecordings（假 adb） ==================== */

/** 假设备：remotePath → {size, mtimeSec}；unquoted path 键 */
function fakeDevice(files: Record<string, { size: number; mtime: number } | 'statfail'>): {
  runAdb: MiuiRunAdb;
  calls: string[][];
} {
  const calls: string[][] = [];
  const runAdb: MiuiRunAdb = async (_serial, args) => {
    calls.push(args);
    if (args[1] === 'ls') {
      const names = Object.keys(files).map((p) => p.split('/').pop()!);
      return { ok: true, output: names.join('\n') };
    }
    // stat：arg[4] 是 quoteShellArg 包过的整路径
    const quoted = args[4];
    const p = quoted.replace(/^'|'$/g, '').replace(/'\\''/g, "'");
    const hit = files[p];
    if (!hit || hit === 'statfail') {
      return { ok: false, output: 'stat: No such file or directory' };
    }
    return { ok: true, output: `${hit.size}|${hit.mtime}\n` };
  };
  return { runAdb, calls };
}

describe('listMiuiRecordings', () => {
  it('ls+逐文件 stat：远程路径=目录+名，含空格/中文/括号名逐段过引号', async () => {
    const pA = `${MIUI_RECORD_DIR}/13900000000(13900000000)_20261112135506.mp3`;
    const pB = `${MIUI_RECORD_DIR}/张伟(李 娜)_20261112010101.mp3`;
    const { runAdb, calls } = fakeDevice({
      [pA]: { size: 55776, mtime: 1763000000 },
      [pB]: { size: 100, mtime: 1763000001 },
    });
    const r = await listMiuiRecordings('1a80ac91', runAdb);
    expect(r.dirMissing).toBe(false);
    expect(r.deviceUnreachable).toBe(false);
    expect(r.errors).toEqual([]);
    expect(r.files).toEqual([
      { remotePath: pA, sizeBytes: 55776, mtimeMs: 1763000000000 },
      { remotePath: pB, sizeBytes: 100, mtimeMs: 1763000001000 },
    ]);
    // stat 参数必须是引号包裹的字面量（注入防线：进设备 shell 重解释的唯一入口）
    const statB = calls.find((c) => c[1] === 'stat' && c[4].includes('李'));
    expect(statB?.[4]).toBe(`'${pB}'`);
    expect(statB?.[3]).toBe("'%s|%Y'");
  });

  it('单文件 stat 失败只跳过并记 errors，其余照常', async () => {
    const pA = `${MIUI_RECORD_DIR}/13900000000()_20261112000000.mp3`;
    const pB = `${MIUI_RECORD_DIR}/13900000001()_20261112000001.mp3`;
    const { runAdb } = fakeDevice({ [pA]: 'statfail', [pB]: { size: 10, mtime: 1 } });
    const r = await listMiuiRecordings('S', runAdb);
    expect(r.files).toEqual([{ remotePath: pB, sizeBytes: 10, mtimeMs: 1000 }]);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toContain(pA.split('/').pop());
  });

  it('目录缺失 ⇒ dirMissing（且不是 deviceUnreachable）', async () => {
    const runAdb: MiuiRunAdb = async () => ({
      ok: false,
      output: "ls: '/storage/emulated/0/MIUI/sound_recorder/call_rec': No such file or directory",
    });
    const r = await listMiuiRecordings('S', runAdb);
    expect(r.dirMissing).toBe(true);
    expect(r.deviceUnreachable).toBe(false);
    expect(r.files).toEqual([]);
  });

  it('adb 层 error 优先归类 deviceUnreachable（不被 “not found” 字样误判成无目录）', async () => {
    const runAdb: MiuiRunAdb = async () => ({ ok: false, output: "error: device '1a80ac91' not found" });
    const r = await listMiuiRecordings('S', runAdb);
    expect(r.deviceUnreachable).toBe(true);
    expect(r.dirMissing).toBe(false);
  });

  it('ls 失败输出为空 ⇒ 错误记录不抛', async () => {
    const runAdb: MiuiRunAdb = async () => ({ ok: false, output: '' });
    const r = await listMiuiRecordings('S', runAdb);
    expect(r.errors).toEqual(['列目录失败：无输出']);
  });

  // 评审 P1-1：真实 adb 文案表驱动（stderr 原文样本，此前 bootstrap 适配器只透传
  // stdout ⇒ 这些串全被吞、dirMissing/deviceUnreachable 真机恒 false）。
  // 分类纪律：adb 层错误**优先于**目录缺失——「device ... not found」含 "not found"
  // 字样，误吸收就把「没连上手机」谎报成「这台机没录音目录」（话术/重试完全不同）。
  describe.each([
    // [真实文案（stderr 原样），期望 deviceUnreachable, 期望 dirMissing]
    ["adb.exe: device '1a80ac91' not found", true, false],
    ["adb: device '1a80ac91' not found", true, false],
    ["error: device '1a80ac91' not found", true, false],
    ['error: device offline', true, false],
    ['error: device unauthorized.\nThis adb server\'s $ADB_VENDOR_KEYS is not set', true, false],
    ['error: no devices/emulators found', true, false],
    ["ls: '/storage/emulated/0/MIUI/sound_recorder/call_rec': No such file or directory", false, true],
    ["ls: '/storage/emulated/0/MIUI/sound_recorder/call_rec': Permission denied", false, true],
    ['ls: call_rec: No such file or directory', false, true],
  ])('ls 失败文案 %j', (output, wantUnreachable, wantDirMissing) => {
    it(`⇒ deviceUnreachable:${wantUnreachable} / dirMissing:${wantDirMissing}`, async () => {
      const runAdb: MiuiRunAdb = async () => ({ ok: false, output });
      const r = await listMiuiRecordings('1a80ac91', runAdb);
      expect(r.deviceUnreachable).toBe(wantUnreachable);
      expect(r.dirMissing).toBe(wantDirMissing);
      expect(r.files).toEqual([]);
      // 原始 stderr 透传进 errors（Permission denied 与「无目录」的区分证据就靠它）
      expect(r.errors[0]).toContain(output.slice(0, 20));
    });
  });
});

/* ==================== pullMiuiRecording（假 spawn） ==================== */

interface FakeChild {
  stdout: { on: (ev: string, cb: (c: Buffer) => void) => void };
  stderr: { on: (ev: string, cb: (c: Buffer) => void) => void };
  /** 真实 ChildProcess 的 on 有事件重载；假实现只走 close/error 两个字符串事件，参数放宽为 unknown */
  on: (ev: string, cb: (arg?: unknown) => void) => void;
  kill: (sig: string) => void;
  emit: (ev: string, arg?: unknown) => void;
}

function fakeSpawnFactory() {
  const calls: { bin: string; args: string[]; child: FakeChild }[] = [];
  const spawnFn = ((bin: string, args: string[]) => {
    const handlers: Record<string, ((a?: unknown) => void)[]> = {};
    const stream = { on: (_ev: string, cb: (c: Buffer) => void) => void cb };
    const child: FakeChild = {
      stdout: stream,
      stderr: stream,
      on: (ev, cb) => {
        (handlers[ev] ??= []).push(cb);
      },
      kill: () => {},
      emit: (ev, arg) => handlers[ev]?.forEach((h) => h(arg)),
    };
    calls.push({ bin, args, child });
    return child as never;
  }) as never;
  return { spawnFn, calls };
}

describe('pullMiuiRecording', () => {
  it('spawn 参数数组直传（绝不 shell 拼接），exit 0 + 本地存在才 ok', async () => {
    const { spawnFn, calls } = fakeSpawnFactory();
    const p = pullMiuiRecording('1a80ac91', '/x/139(赵)_20261112135506.mp3', 'C:/imp/a.mp3', {
      spawnFn,
      adbPath: () => 'C:/adb/adb.exe',
      exists: () => true,
    });
    const c = calls[0];
    expect(c.bin).toBe('C:/adb/adb.exe');
    expect(c.args).toEqual(['-s', '1a80ac91', 'pull', '/x/139(赵)_20261112135506.mp3', 'C:/imp/a.mp3']);
    c.child.emit('close', 0);
    await expect(p).resolves.toEqual({ ok: true });
  });

  it('exit 0 但本地文件不存在 ⇒ 结构化失败（pull 谎报不入库）', async () => {
    const { spawnFn, calls } = fakeSpawnFactory();
    const p = pullMiuiRecording('S', '/x/a.mp3', 'C:/imp/a.mp3', {
      spawnFn,
      adbPath: () => 'adb',
      exists: () => false,
    });
    calls[0].child.emit('close', 0);
    const r = await p;
    expect(r.ok).toBe(false);
    expect(r.error).toContain('本地文件不存在');
  });

  it('非零退出码带 stderr 摘要', async () => {
    const { spawnFn, calls } = fakeSpawnFactory();
    const p = pullMiuiRecording('S', '/x/a.mp3', 'C:/imp/a.mp3', {
      spawnFn,
      adbPath: () => 'adb',
      exists: () => true,
    });
    calls[0].child.emit('close', 1);
    const r = await p;
    expect(r.ok).toBe(false);
    expect(r.error).toContain('退出码 1');
  });
});

/* ==================== probeMp3（合成帧，禁真实号码/音频夹具） ==================== */

describe('probeMp3', () => {
  it('真机样本数学：581 × 96B 帧 ⇒ 55776B / 13.944s / 32kbps / 48kHz / mono', () => {
    const buf = cbrFile(581, () => mpeg1Frame(96, B2_32K_48K_NOPAD));
    expect(buf.length).toBe(55776);
    const r = probeMp3(buf)!;
    expect(r).not.toBeNull();
    expect(r.durationSec).toBeCloseTo(13.944, 3);
    expect(r.bitrateKbps).toBe(32);
    expect(r.sampleRate).toBe(48000);
    expect(r.channels).toBe(1);
    expect(r.frameCount).toBe(581);
    expect(r.truncated).toBe(false);
  });

  it('pad 帧 97B 数学正确（时长同 0.024s/帧）', () => {
    const r = probeMp3(cbrFile(10, () => mpeg1Frame(97, B2_32K_48K_PAD)))!;
    expect(r.frameCount).toBe(10);
    expect(r.durationSec).toBeCloseTo(0.24, 3);
  });

  it('VBR 混帧：时长按逐帧累加，bitrateKbps 报首帧标称', () => {
    const buf = Buffer.concat([
      mpeg1Frame(96, B2_32K_48K_NOPAD), // 0.024s
      mpeg1Frame(120, B2_40K_48K), // 0.024s
      mpeg1Frame(96, B2_32K_48K_NOPAD),
    ]);
    const r = probeMp3(buf)!;
    expect(r.frameCount).toBe(3);
    expect(r.durationSec).toBeCloseTo(0.072, 3);
    expect(r.bitrateKbps).toBe(32);
  });

  it('立体声 mode 位如实报 channels:2', () => {
    const r = probeMp3(cbrFile(5, () => mpeg1Frame(96, B2_32K_48K_NOPAD, 0x04)))!; // mode=00
    expect(r.channels).toBe(2);
  });

  it('MPEG2 LayerIII（576 samples/帧）时长正确', () => {
    const f = Buffer.alloc(48, 0);
    f[0] = 0xff;
    f[1] = 0xf3; // MPEG2 + Layer III
    f[2] = 0x24; // 16kbps @ 24kHz
    f[3] = 0xc4;
    const r = probeMp3(Buffer.concat([f, f]))!;
    expect(r.frameCount).toBe(2);
    expect(r.sampleRate).toBe(24000);
    expect(r.durationSec).toBeCloseTo(0.048, 3); // 2 × 576/24000
  });

  it('MPEG-2.5 LayerIII：采样率表中间档＝12000（评审 P2 修复前是 12250）', () => {
    const f = Buffer.alloc(48, 0);
    f[0] = 0xff;
    f[1] = 0xe3; // 111|00(MPEG2.5)|01(Layer III)|1 ⇒ ver 位=00
    f[2] = 0x14; // 8kbps（MPEG2 L3 表）＋ srIdx=1（中间档）
    f[3] = 0xc4;
    const r = probeMp3(Buffer.concat([f, f]))!;
    expect(r.frameCount).toBe(2);
    expect(r.sampleRate).toBe(12000);
    expect(r.bitrateKbps).toBe(8);
    expect(r.durationSec).toBeCloseTo(0.096, 3); // 2 × 576/12000；若表错 12250 ⇒ 帧长 47≠48 直接解析崩
  });

  it('跳过 ID3v2、剥离 ID3v1：时长与裸流一致', () => {
    const raw = cbrFile(10, () => mpeg1Frame(96, B2_32K_48K_NOPAD));
    const id3v2 = Buffer.alloc(10, 0);
    id3v2.set(Buffer.from('ID3'), 0);
    id3v2[3] = 4; // v2.4（footer 判定要求 ver>=4；flags=0 ⇒ 无 footer）
    id3v2[6] = 0;
    id3v2[7] = 0;
    id3v2[8] = 0;
    id3v2[9] = 100; // synchsafe 尺寸=100
    const body = Buffer.concat([id3v2, Buffer.alloc(100), raw, Buffer.alloc(32)]);
    const tag = Buffer.alloc(128, 0x20);
    tag.set(Buffer.from('TAG'), 0);
    const withBoth = Buffer.concat([id3v2, Buffer.alloc(100), raw, tag]);
    const r2 = probeMp3(withBoth)!;
    expect(r2.frameCount).toBe(10);
    expect(r2.durationSec).toBeCloseTo(0.24, 3);
    expect(probeMp3(body)!.frameCount).toBe(10);
  });

  it('尾部帧头有效但字节不足 ⇒ truncated:true 且只计完整帧', () => {
    const buf = Buffer.concat([
      mpeg1Frame(96, B2_32K_48K_NOPAD),
      mpeg1Frame(96, B2_32K_48K_NOPAD),
      // 第 3 帧只写下帧头 + 36B（<96）：帧头有效 ⇒ 必须判截断，不许当成「正常收尾」
      mpeg1Frame(96, B2_32K_48K_NOPAD).subarray(0, 40),
    ]);
    const r = probeMp3(buf)!;
    expect(r.frameCount).toBe(2);
    expect(r.truncated).toBe(true);
  });

  it.each([
    ['空 buffer', Buffer.alloc(0)],
    ['不足 4 字节', Buffer.from([0xff, 0xfb, 0x14])],
    ['纯文本', Buffer.from('hello world, not an mp3 at all!!')],
    ['全零', Buffer.alloc(2000, 0)],
    [
      'Layer II 头（本工具只收 L3）',
      (() => {
        const f = Buffer.alloc(96, 0);
        f[0] = 0xff;
        f[1] = 0xfd; // 111|11(MPEG1)|10(Layer II)|1 ⇒ layer 位=10，readFrameHeader 必须拒
        f[2] = 0x14;
        f[3] = 0xc4;
        return f;
      })(),
    ],
  ])('%s ⇒ null（绝不猜时长）', (_label, buf) => {
    expect(probeMp3(buf)).toBeNull();
  });

  it('null/undefined 入参不抛', () => {
    expect(probeMp3(null)).toBeNull();
    expect(probeMp3(undefined)).toBeNull();
  });
});
