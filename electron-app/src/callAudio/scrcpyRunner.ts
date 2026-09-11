/**
 * scrcpy 子进程管理：启动/停止通话音频采集。
 *
 * 两条来自实测教训的硬规则（见 docs/通话录音实测记录-2026-09-11.md §5.1）：
 *  1. **绝不按进程名批量杀 scrcpy**。用户自己也会开 scrcpy 镜像窗口，
 *     全局 `pkill -f scrcpy` / `Stop-Process -Name scrcpy` 会误杀它，
 *     而且残留的手机侧 app_process 会占住采集线程，让下一次录音被
 *     Android 并发捕获策略静音（本次调研差点因此得出假阴性）。
 *     因此：只杀**本模块 spawn 的 PID**，以及**启动前后 ps 快照差集**里的设备侧 PID。
 *  2. Windows 下无法给子进程发真 SIGINT，所以"优雅退出"只能尽力而为；
 *     **停止后一律由调用方修复 WAV 头**，不依赖进程自己收尾。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';

/** 采集源白名单（与 scrcpy ≥3.3 的 --audio-source 取值一致） */
export const AUDIO_SOURCES = [
  'voice-call',
  'voice-call-uplink',
  'voice-call-downlink',
  'voice-performance',
  'output',
  'playback',
  'mic',
] as const;
export type AudioSource = (typeof AUDIO_SOURCES)[number];

export function isAudioSource(v: unknown): v is AudioSource {
  return typeof v === 'string' && (AUDIO_SOURCES as readonly string[]).includes(v);
}

export interface ScrcpyArgsInput {
  serial: string;
  outPath: string;
  source: string;
  /** 看门狗：即使我们没停下来，进程也会自己退出（秒） */
  maxSeconds?: number;
}

/**
 * 组装命令行。纯函数，便于单测锁死参数：
 *  - 必须 headless（--no-window/--no-video/--no-control），录音不该弹窗；
 *  - 必须 --no-audio-playback，不能把通话声音外放到电脑；
 *  - 必须 raw+wav，才有可修复的流式容器（mp4 的 moov 收尾才写，杀了就整份作废）。
 */
export function buildScrcpyArgs(i: ScrcpyArgsInput): string[] {
  const args = [
    '--serial',
    i.serial,
    '--no-window',
    '--no-video',
    '--no-control',
    '--no-audio-playback',
    '--audio-source',
    isAudioSource(i.source) ? i.source : 'voice-call',
    '--audio-codec',
    'raw',
    '--record-format',
    'wav',
    '--record',
    i.outPath,
  ];
  if (i.maxSeconds && i.maxSeconds > 0) {
    args.push('--time-limit', String(Math.floor(i.maxSeconds)));
  }
  return args;
}

export function newScid(): string {
  return randomBytes(4).toString('hex');
}

export interface ProcRunner {
  (cmd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
}

/**
 * 默认执行器：不落 shell，避免参数注入。
 * 注意 spawn **不接受** `encoding` 选项（那是 execFile 的参数），否则 TS 重载不匹配、
 * child 会被推断成 never；这里显式标注 ChildProcess 并自己把 Buffer 转成字符串。
 */
const defaultRunner: ProcRunner = (cmd, args) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: e instanceof Error ? e.message : String(e) });
      return;
    }
    child.stdout?.on('data', (d: Buffer | string) => {
      stdout += String(d);
    });
    child.stderr?.on('data', (d: Buffer | string) => {
      stderr += String(d);
    });
    child.on('error', (e: Error) => resolve({ code: -1, stdout, stderr: e.message }));
    child.on('close', (code: number | null) => resolve({ code: code ?? -1, stdout, stderr }));
  });

/** 手机侧 scrcpy 相关进程（Server / CleanUp）及其 cmdline */
export interface DeviceScrcpyProc {
  pid: number;
  /** server 的 scid（CleanUp 没有） */
  scid: string | null;
  kind: 'Server' | 'CleanUp' | 'other';
  cmdline: string;
}

/**
 * 扫描设备上的 scrcpy server 进程。
 *
 * 为什么不能只看进程名：设备上 `app_process` 是**通用名**——
 * `content query` / `am` / `pm` 都以它运行（本项目的 deviceMonitor 轮询就是
 * `app_process ... com.android.commands.content.Content`）。按名字或按 PID 差集杀
 * 会误伤自家轮询与用户自己的 scrcpy。因此必须读 cmdline 按签名认人。
 */
export async function listScrcpyProcsOnDevice(
  serial: string,
  runner: ProcRunner = defaultRunner,
): Promise<DeviceScrcpyProc[]> {
  const script =
    'for d in /proc/[0-9]*; do c=$(tr "\\0" " " < "$d/cmdline" 2>/dev/null); ' +
    'case "$c" in *com.genymobile.scrcpy*) echo "$(basename "$d")|$c";; esac; done';
  const { code, stdout } = await runner('adb', ['-s', serial, 'shell', script]);
  if (code !== 0) return [];
  const out: DeviceScrcpyProc[] = [];
  for (const line of stdout.split('\n')) {
    const idx = line.indexOf('|');
    if (idx <= 0) continue;
    const pid = Number(line.slice(0, idx).trim());
    if (!Number.isFinite(pid) || pid <= 0) continue;
    const cmdline = line.slice(idx + 1).trim();
    const m = /scid=([0-9a-fA-F]{1,8})/.exec(cmdline);
    out.push({
      pid,
      scid: m ? m[1].toLowerCase().padStart(8, '0') : null,
      kind: /scrcpy\.Server/.test(cmdline) ? 'Server' : /scrcpy\.CleanUp/.test(cmdline) ? 'CleanUp' : 'other',
      cmdline,
    });
  }
  return out;
}

/** 手机侧 `app_process` PID 列表（仅供诊断，**绝不用于杀进程决策**） */
export async function listDeviceAppProcessPids(
  serial: string,
  runner: ProcRunner = defaultRunner,
): Promise<number[]> {
  const { code, stdout } = await runner('adb', ['-s', serial, 'shell', 'ps', '-A', '-o', 'PID,NAME']);
  if (code !== 0) return [];
  const pids: number[] = [];
  for (const line of stdout.split('\n')) {
    const m = /^(\d+)\s+\S*app_process\S*$/.exec(line.trim());
    if (m) pids.push(Number(m[1]));
  }
  return pids;
}

/** PC 侧 scrcpy 进程 PID（只用于冲突探测的只读信息，不参与杀进程决策） */
export async function listPcScrcpyPids(
  platform: NodeJS.Platform = process.platform,
  runner: ProcRunner = defaultRunner,
): Promise<number[]> {
  if (platform === 'win32') {
    const { code, stdout } = await runner('tasklist', [
      '/FI',
      'IMAGENAME eq scrcpy.exe',
      '/FO',
      'CSV',
      '/NH',
    ]);
    if (code !== 0) return [];
    return stdout
      .split('\n')
      .map((l) => /"scrcpy\.exe","(\d+)"/i.exec(l.trim()))
      .filter((m): m is RegExpExecArray => !!m)
      .map((m) => Number(m[1]));
  }
  const { code, stdout } = await runner('pgrep', ['-f', 'scrcpy']);
  if (code !== 0) return [];
  return stdout
    .split('\n')
    .map((l) => Number(l.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
}

export interface StartCaptureInput {
  exe: string;
  serial: string;
  outPath: string;
  source: string;
  /** 看门狗秒数，默认 4 小时（防孤儿进程永久占线程） */
  maxSeconds?: number;
  runner?: ProcRunner;
  log?: (msg: string) => void;
}

export interface CaptureSession {
  serial: string;
  scid: string;
  pid: number;
  outPath: string;
  source: string;
  startedAt: number;
  /** 启动时检测到外部 scrcpy 会话（手机侧或 PC 侧），并发捕获可能致静音 */
  conflictSuspect: boolean;
  /** 手机侧已有 scrcpy server 在跑（别人的） */
  foreignDeviceServers: number[];
  /** 本次采集对应的设备侧 scid（启动后从 cmdline 学到） */
  deviceScid: string | null;
  /** 手机侧本路 server 的 PID（学到时记录，供精确回收） */
  devicePids: number[];
  /** 启动时设备侧已在跑的 scrcpy 进程（绝不触碰） */
  foreignDevicePids: number[];
  externalPcPids: number[];
}

export class ScrcpyUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScrcpyUnavailableError';
  }
}

/**
 * 启动一路采集。返回 session 供 stopCapture 精确回收。
 * 失败抛错（调用方负责把记录标 failed，不在这里静默降级）。
 */
export async function startCapture(input: StartCaptureInput): Promise<CaptureSession> {
  const { exe, serial, outPath, source } = input;
  const runner = input.runner ?? defaultRunner;
  const log = input.log ?? (() => undefined);
  if (!exe || !fs.existsSync(exe)) {
    throw new ScrcpyUnavailableError(`找不到 scrcpy 可执行文件：${exe || '(未配置)'}`);
  }
  fs.mkdirSync(outPath.replace(/[\\/][^\\/]+$/, ''), { recursive: true });

  const scid = newScid();
  const prefixed = (m: string): void => log(`[capture ${scid}] ${m}`);

  // 启动前先拍“别人已有的 scrcpy 进程”快照：之后只允许动不在这份快照里、
  // 且 scid 能对上本路的进程。
  const foreign = await listScrcpyProcsOnDevice(serial, runner);
  const foreignDevicePids = foreign.map((p) => p.pid);
  const foreignScids = new Set(foreign.map((p) => p.scid).filter((s): s is string => !!s));
  const externalPcPids = (await listPcScrcpyPids()).filter((p) => p !== process.pid);
  const conflictSuspect = foreignDevicePids.length > 0 || externalPcPids.length > 0;
  if (conflictSuspect) {
    prefixed(
      `已有外部 scrcpy（设备侧 ${foreignDevicePids.length} 个 / PC 侧 ${externalPcPids.length} 个），` +
        'Android 并发捕获策略可能把本路音频静音',
    );
  }

  const args = buildScrcpyArgs({
    serial,
    outPath,
    source,
    maxSeconds: input.maxSeconds ?? 4 * 3600,
  });
  const child = spawn(exe, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stderr?.on('data', (d: Buffer | string) => {
    const line = String(d).replace(/\s+$/, '');
    if (line) prefixed(line.slice(0, 400));
  });
  const pid = child.pid;
  if (!pid) {
    throw new ScrcpyUnavailableError('scrcpy 启动失败：拿不到子进程 PID');
  }
  // 登记到本模块唯一持有者，stopCapture 才能精确杀“自己生的”那一个
  registerChild(pid, child);

  // 从设备侧 cmdline 学回于本路对应的 scid（scrcpy 4.1 无 --scid CLI 选项，
  // scid 由客户端自己生成后传给 server，我们只能从 /proc/<pid>/cmdline 读到）。
  let deviceScid: string | null = null;
  let devicePids: number[] = [];
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const procs = await listScrcpyProcsOnDevice(serial, runner);
    const mine = procs.filter(
      (p) => p.kind === 'Server' && !foreignDevicePids.includes(p.pid) && (!p.scid || !foreignScids.has(p.scid)),
    );
    if (mine.length) {
      deviceScid = mine[0].scid;
      const scidOf = deviceScid;
      devicePids = procs
        .filter((p) => (scidOf ? p.scid === scidOf : mine.some((m) => m.pid === p.pid)))
        .map((p) => p.pid);
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  if (!deviceScid) {
    prefixed('未能从设备侧识别本路 scrcpy server 的 scid，停止时将只能按已学到的 PID 回收');
  }

  return {
    serial,
    scid,
    pid,
    outPath,
    source,
    startedAt: Date.now(),
    conflictSuspect,
    foreignDeviceServers: foreignDevicePids,
    foreignDevicePids,
    deviceScid,
    devicePids,
    externalPcPids,
  };
}

export interface StopResult {
  /** 子进程在自己消失前退出（视为优雅） */
  graceful: boolean;
  /** 实际被我们杀掉的本工具设备侧 PID */
  killedDevicePids: number[];
  /** 没杀、只是报告的其它 PID（绝不触碰） */
  untouchedDevicePids: number[];
  error?: string;
}

/**
 * 停止一路采集并精确回收资源。
 * 只杀：① 本 session 的 PC 侧 PID；② 手机侧「启动后新增」的 app_process PID。
 * 手机侧基线内的 PID 一律视为别人的（例如用户自己的镜像或本项目轮询），绝不触碰。
 */
export async function stopCapture(
  session: CaptureSession,
  opts: { gracefulMs?: number; runner?: ProcRunner; log?: (m: string) => void } = {},
): Promise<StopResult> {
  const runner = opts.runner ?? defaultRunner;
  const log = opts.log ?? (() => undefined);
  const gracefulMs = opts.gracefulMs ?? 1500;

    // 尽力优雅：关 stdin 并写一个 q，等它自己收尾（Windows 下通常无效但不致命）
  let graceful = false;
  try {
    const child = findLiveChild(session.pid);
    if (child) {
      try {
        child.stdin?.write('q\n');
        child.stdin?.end();
      } catch {
        /* ignore */
      }
      graceful = await waitExit(session.pid, gracefulMs);
      if (!graceful) {
        // Windows 下 child.kill() 等价 TerminateProcess，不给 scrcpy 回填 WAV 长度字段的机会。
        // 先试 taskkill（不带 /F → 发 WM_CLOSE）鼓它自己收尾，真能走到 ffmpeg 的 muxer close。
        try {
          await runner('taskkill', ['/PID', String(session.pid)]);
          graceful = await waitExit(session.pid, gracefulMs);
        } catch (e) {
          log(`taskkill 优雅关闭不可用，降级强杀：${e instanceof Error ? e.message : String(e)}`);
        }
      }
      if (!graceful) {
        try {
          child.kill();
        } catch (e) {
          log(`kill 失败：${e instanceof Error ? e.message : String(e)}`);
        }
      }
    } else {
      graceful = true; // 已经不在了
    }
  } catch (e) {
    return {
      graceful: false,
      killedDevicePids: [],
      untouchedDevicePids: [],
      error: e instanceof Error ? e.message : String(e),
    };
  }

  // 设备侧：只杀“能确认是本路”的进程——优先按 scid，学不到 scid 时按启动时学到的 PID。
  // 绝不按进程名、绝不按 app_process 差集：那会误杀本项目的 content 轮询与用户自己的 scrcpy。
  const procs = await listScrcpyProcsOnDevice(session.serial, runner);
  const mineIds = new Set(session.devicePids);
  const targets = procs.filter(
    (p) =>
      (session.deviceScid && p.scid === session.deviceScid) ||
      (!session.deviceScid && mineIds.has(p.pid)),
  );
  const untouched = procs.filter((p) => !targets.includes(p)).map((p) => p.pid);
  const killedDevicePids: number[] = [];
  for (const p of targets) {
    const r = await runner('adb', ['-s', session.serial, 'shell', 'kill', '-9', String(p.pid)]);
    if (r.code === 0) killedDevicePids.push(p.pid);
    else log(`设备侧 PID ${p.pid} 回收失败：${r.stderr.slice(0, 120)}`);
  }
  return { graceful, killedDevicePids, untouchedDevicePids: untouched };
}

/* ------------------------- 子进程登记表（仅本工具自己 spawn 的） ------------------------- */

const liveChildren = new Map<number, import('node:child_process').ChildProcess>();

/** startCapture 内部调用；测试可注入 */
function findLiveChild(pid: number): import('node:child_process').ChildProcess | undefined {
  return liveChildren.get(pid);
}

function waitExit(pid: number, ms: number): Promise<boolean> {
  const child = liveChildren.get(pid);
  if (!child) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms);
    child.once('close', () => {
      clearTimeout(t);
      liveChildren.delete(pid);
      resolve(true);
    });
  });
}

/** 把 child 登记进本模块登记表（startCapture 用；导出以便单测替换） */
export function registerChild(pid: number, child: import('node:child_process').ChildProcess): void {
  liveChildren.set(pid, child);
  child.once('close', () => liveChildren.delete(pid));
}

/**
 * 兵底：强制收尾本工具自己 spawn 的全部采集子进程（App 退出 / 异常恢复用）。
 *
 * 只碰登记表里的 PID——绝不按进程名批量杀，那会误伤用户自己开的 scrcpy 镜像
 * （任务书 §2.3 铁律）。返回实际发出信号的个数。
 */
export function killAllLiveChildren(): number {
  let n = 0;
  for (const [pid, child] of [...liveChildren.entries()]) {
    try {
      child.kill('SIGKILL');
      n += 1;
    } catch {
      /* 已退出 */
    }
    liveChildren.delete(pid);
  }
  return n;
}

/** 当前存活的本工具采集子进程数（状态上报 / 单测断言用） */
export function liveChildCount(): number {
  return liveChildren.size;
}

/** 采集产物的可用性判定：至少有这么多字节才认为"确实录到了东西"（0.5 秒 16k 立体声 ≈ 88KB） */
export const MIN_MEANINGFUL_BYTES = 44 + 8000;

export function captureFileLooksUsable(path: string): { ok: boolean; size: number } {
  try {
    const st = fs.statSync(path);
    return { ok: st.size >= MIN_MEANINGFUL_BYTES, size: st.size };
  } catch {
    return { ok: false, size: 0 };
  }
}
