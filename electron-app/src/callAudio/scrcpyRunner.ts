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
import { getAdbPathSync } from '../adbPath';

// 采集源白名单的单一出处已迁至 deviceProfile.ts（P1 设备自适应：profile/决策层要与渲染层
// 共用同一白名单，而本模块带 node 依赖链，渲染层不可 import）。此处同名 re-export：
// 既有 import 路径、buildScrcpyArgs 末位闸行为与 AUDIO_SOURCES 内容零变更（caseNumber.ts 收编先例）。
import { AUDIO_SOURCES, isAudioSource, type AudioSource } from './deviceProfile';
export { AUDIO_SOURCES, isAudioSource, type AudioSource };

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

export interface MirrorArgsInput {
  serial: string;
  /** 窗口标题（让人能认出是本工具开的，不是自己双开的） */
  title?: string;
  /** 看门狗：即使我们没停下来也会自己退，防 App 崩了以后留孤儿窗口 */
  maxSeconds?: number;
  /** 限制分辨率（两边同时跑时少抢设备编码资源；默认 1024） */
  maxSize?: number;
  /** 只镜像不可控（默认 false：投影模式下用户可以操作手机） */
  readOnly?: boolean;
}

/**
 * 投影模式命令行。**与录音共存的关键只有一条：`--no-audio`。**
 *
 * 镜像只要视频、不开 AudioRecord ⇒ 不进入 Android 并发捕获策略的适用面，
 * 也不会把正在跑的录音采集路静音（实测两路**音频**并发才会）。因此投影模式下
 * 录音仍然照常自动进行，不需要任何“先停镜像再录音”的协调。
 *
 * 刻意不传的：`--no-window`/`--no-video`/`--record`（那都是采集路的参数），
 * 也不传 `--no-audio-playback`（不采音频就不存在外放问题）。
 */
export function buildMirrorArgs(i: MirrorArgsInput): string[] {
  const args = [
    '--serial',
    i.serial,
    '--no-audio',
    '--max-size',
    String(i.maxSize && i.maxSize > 0 ? Math.floor(i.maxSize) : 1024),
    '--window-title',
    i.title && i.title.trim() ? i.title.trim().slice(0, 80) : '通话录音设备投影',
  ];
  if (i.readOnly) args.push('--no-control');
  args.push('--time-limit', String(Math.floor(i.maxSeconds && i.maxSeconds > 0 ? i.maxSeconds : 6 * 3600)));
  return args;
}

export function newScid(): string {
  return randomBytes(4).toString('hex');
}

export interface ProcRunner {
  (cmd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
}

/**
 * defaultRunner 的有界超时（ms）。
 *
 * 2026-11-20 悬挂事故（Jerry 取证）：设备侧 scid 扫描的 `adb shell` 脚本悬挂，
 * 子进程永不退出 ⇒ runner 的 Promise 永不 settle ⇒ spawnSession/startCapture 永不返回，
 * callAudioService 的 arming 闩永不释放 ⇒ 后续每通电话都不再录。任何 spawn 类 runner
 * 都必须有终局：超时即 kill 子进程并 resolve code=-1（由调用方走既有失败分支）。
 */
export const RUNNER_DEFAULT_TIMEOUT_MS = 8000;

/**
 * 构造一个有界超时的执行器（不落 shell，避免参数注入）。
 * 超时：kill 子进程 + resolve {code:-1, stderr 追加 `[runner-timeout]`}——**永不悬挂**。
 * 注意 spawn **不接受** `encoding` 选项（那是 execFile 的参数），否则 TS 重载不匹配、
 * child 会被推断成 never；这里显式标注 ChildProcess 并自己把 Buffer 转成字符串。
 */
export function createProcRunner(opts?: { timeoutMs?: number }): ProcRunner {
  const timeoutMs = Math.max(1, Math.floor(opts?.timeoutMs ?? RUNNER_DEFAULT_TIMEOUT_MS));
  return (cmd, args) =>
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
      let settled = false;
      const finish = (r: { code: number; stdout: string; stderr: string }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(r);
      };
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* 已退出 */
        }
        finish({
          code: -1,
          stdout,
          stderr: `${stderr}${stderr ? '\n' : ''}[runner-timeout ${timeoutMs}ms]`,
        });
      }, timeoutMs);
      child.stdout?.on('data', (d: Buffer | string) => {
        stdout += String(d);
      });
      child.stderr?.on('data', (d: Buffer | string) => {
        stderr += String(d);
      });
      child.on('error', (e: Error) => finish({ code: -1, stdout, stderr: e.message }));
      child.on('close', (code: number | null) => finish({ code: code ?? -1, stdout, stderr }));
    });
}

/** 默认执行器（8s 上限）：扫描/探测类短命令的兜底生命线 */
const defaultRunner: ProcRunner = createProcRunner();

/**
 * scrcpy 版本探测（P3 静态探针）：`scrcpy --version` 首行形如 `scrcpy 4.1 …`。
 * 解析出 `v<major>.<minor>[.<patch>]`；解析失败/进程炸/无版本 = null（**咨询性**，
 * 绝不当硬门禁——设计文档 §2.1「版本解析失败不阻断」）。识别 <3.2 旧版在 A16 上的假性静音
 * 只是报告线索，采不采由逐文件实测说了算。
 */
export async function probeScrcpyVersion(
  exe: string,
  runner: ProcRunner = defaultRunner,
): Promise<string | null> {
  if (!exe) return null;
  try {
    const { code, stdout, stderr } = await runner(exe, ['--version']);
    // scrcpy --version 在个别构建把 banner 打到 stderr；两路都嗅，任一路命中版本即算成功
    const text = (code === 0 ? stdout : '') || stdout || stderr || '';
    const m = /scrcpy\s+v?(\d+\.\d+(?:\.\d+)?)/i.exec(text);
    return m ? `v${m[1]}` : null;
  } catch {
    return null;
  }
}

/** 手机侧 scrcpy 相关进程（Server / CleanUp）及其 cmdline */
export interface DeviceScrcpyProc {
  pid: number;
  /** server 的 scid（CleanUp 没有） */
  scid: string | null;
  kind: 'Server' | 'CleanUp' | 'other';
  cmdline: string;
}

/* ============================ 输出尾部与行切分（纯函数，零 IO） ============================ */

/**
 * 有界尾部缓冲：诊断要的是「进程死前最后说了什么」，不是全文。
 * 只保留最近 `maxChars` 字符（默认 64KB）；scrcpy 采集期 stdout 通常安静，
 * 真正有价值的是早退前那几行 ERROR。
 */
export function newOutputTail(opts?: { maxChars?: number }): { push(s: string): void; text(): string } {
  const maxChars = Math.max(1, Math.floor(opts?.maxChars ?? 64 * 1024));
  let buf = '';
  return {
    push(s: string) {
      buf += String(s);
      if (buf.length > maxChars) buf = buf.slice(-maxChars);
    },
    text() {
      return buf;
    },
  };
}

/**
 * 行切分器：child stdout/stderr 的 data 事件按 chunk 到达、不保证行对齐，
 * 拼出完整行吐出、末尾半行留在内部余量里；flush 取走残余。CRLF 归一 LF。
 * 逐行旁录会话日志（runner-line）必须用整行，半行直写会把事件流切碎。
 */
export function splitCompleteLines(): { push(chunk: string): string[]; flush(): string } {
  let rest = '';
  return {
    push(chunk: string) {
      const text = (rest + String(chunk)).replace(/\r\n/g, '\n');
      const idx = text.lastIndexOf('\n');
      if (idx < 0) {
        rest = text;
        return [];
      }
      rest = text.slice(idx + 1);
      return text.slice(0, idx).split('\n').filter((l) => l.length > 0);
    },
    flush() {
      const r = rest;
      rest = '';
      return r;
    },
  };
}

/**
 * 早退诊断文案（纯函数）：「无 outPath / 0 字节」失败时的错误说明。
 * 进程已死 ⇒ 报退出码 + 输出尾部；进程还活着 ⇒ 如实说「仍在运行」，绝不编造退出码。
 */
export function earlyExitDiag(
  exit: ChildExitRecord | null,
  tail: { stdoutTail: string; stderrTail: string },
): string {
  const tailText = (tail.stderrTail.trim() || tail.stdoutTail.trim()).slice(-300);
  const parts: string[] = [];
  if (exit) {
    parts.push(`客户端退出码 ${exit.code ?? 'null'}${exit.signal ? `，信号 ${exit.signal}` : ''}`);
  } else {
    parts.push('客户端仍在运行');
  }
  if (tailText) parts.push(`输出尾部：${tailText}`);
  return `（${parts.join('；')}）`;
}

/**
 * 扫描设备上的 scrcpy server 进程。
 *
 * 为什么不能只看进程名：设备上 `app_process` 是**通用名**——
 * `content query` / `am` / `pm` 都以它运行（本项目的 deviceMonitor 轮询就是
 * `app_process ... com.android.commands.content.Content`）。按名字或按 PID 差集杀
 * 会误伤自家轮询与用户自己的 scrcpy。因此必须读 cmdline 按签名认人。
 *
 * 两条用真机测出来的硬约束（2026-09-13 验投影模式时发现，docs/通话录音真机缺陷诊断 末节）：
 *  1. **不得逐进程 fork `tr`/`basename`**：旧写法对 /proc 每个条目 fork 两次，SM-G9880 实测
 *     **单轮 24.2 秒**，而学习本路 scid 的窗口只有 4 秒 ⇒ scid 永远学不到、设备侧遗留 server
 *     清不掉、起录还白等两轮扫描（≈48 秒，才是“起录晚”的真正大头）。免 fork 写法
 *     （`$(< file)` + `${d#/proc/}`）同样输出实测 **0.76 秒**（≈32×），tr 只对命中的几个进程跑。
 *  2. **探测脚本必须排除自己**：脚本里含 `com.genymobile.scrcpy` 这个模式，而 `sh -c` 的 cmdline
 *     包含整段脚本 ⇒ 旧写法每次扫描都把自己匹配成 scrcpy 进程：conflictSuspect 恒为真
 *     （真机那个 true 的真因就是它，不是真的并发冲突），scid 还可能 latch 到临时 shell PID。
 *     现在用 `[ "$p" = "$$" ]` 把自己剔掉。
 */
/**
 * 设备侧扫描的**外层**有界等待（ms）。
 * 与 runner 自身超时是两层防线：runner 超时兜住「adb 子进程挂住」，
 * 本层兜住「注入的 runner 实现本身永不 settle」（悬挂事故的复现形态）。
 * 取值略大于 RUNNER_DEFAULT_TIMEOUT_MS——让 defaultRunner 的内层超时先开口
 * （stderr 里带 `[runner-timeout]` 标记，诊断面更清楚是哪层停的）。
 */
export const SCAN_RUNNER_TIMEOUT_MS = 10_000;

export async function listScrcpyProcsOnDevice(
  serial: string,
  runner: ProcRunner = defaultRunner,
  /** 扫描本身坏了（adb 失败/语法不被接受）时说一声：它与“设备上确实没有 scrcpy”
   *  返回同一个 []，不区分就会让 conflictSuspect 恒 false、scid 永远学不到（评审 P2-10） */
  onDiag?: (msg: string) => void,
  /** 有界等待上限；单测注入悬挂 runner 时传小值。0/负数 = 不限（不推荐） */
  timeoutMs: number = SCAN_RUNNER_TIMEOUT_MS,
): Promise<DeviceScrcpyProc[]> {
  const script =
    'for d in /proc/[0-9]*; do p=${d#/proc/}; [ "$p" = "$$" ] && continue; ' +
    'c=$(< "$d/cmdline"); case "$c" in *scrcpy*) printf "%s|" "$p"; tr "\\0" " " < "$d/cmdline"; printf "\\n";; esac; done 2>/dev/null';
  const scanP = runner(getAdbPathSync(), ['-s', serial, 'shell', script]);
  // 悬挂防线：runner 不响应也要在 timeoutMs 内收结论（2026-11-20 事故的根修）——
  // 底层子进程的生命周期归 runner 自己管（defaultRunner 会 kill），这里只放弃等待。
  const bounded =
    timeoutMs > 0
      ? await Promise.race([
          scanP,
          new Promise<null>((r) => setTimeout(() => r(null), timeoutMs)),
        ])
      : await scanP;
  if (bounded === null) {
    onDiag?.(`设备侧 scrcpy 扫描超时（${timeoutMs}ms 内 runner 未返回）——` +
      '本轮按“无外部会话”处理，冲突探测与 scid 学习会失准；采集起录不会被它吊死');
    return [];
  }
  const { code, stdout, stderr } = bounded;
  if (code !== 0) {
    onDiag?.(`设备侧 scrcpy 扫描失败（adb code=${code}）：${(stderr || '').slice(0, 160) || '无 stderr'}——` +
      '本轮按“无外部会话”处理，冲突探测与 scid 学习会失准');
    return [];
  }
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
  const { code, stdout } = await runner(getAdbPathSync(), ['-s', serial, 'shell', 'ps', '-A', '-o', 'PID,NAME']);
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
  /** 会话类型：录音采集路 / 投影镜像路（镜像路不写文件，source=''） */
  kind: 'capture' | 'mirror';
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

/* ---------------- 本工具自己起的会话登记（冲突探测要靠它认人） ---------------- */

export interface OwnInstance {
  pcPid: number;
  serial: string;
  kind: 'capture' | 'mirror';
  deviceScid: string | null;
  devicePids: number[];
}

const ownInstances = new Map<number, OwnInstance>();

/** 本工具自己起的 scrcpy 会话快照（只读，供状态展示与单测断言） */
export function ownInstancesSnapshot(): OwnInstance[] {
  return [...ownInstances.values()].map((o) => ({ ...o, devicePids: [...o.devicePids] }));
}

export function isOwnPcPid(pid: number): boolean {
  return ownInstances.has(pid);
}

/**
 * 设备侧进程是不是本工具自己的（纯函数，便于单测）：
 * PID 已登记，或 scid 能对上某一路自有会话。
 */
export function ownDeviceProcMatches(own: OwnInstance[], p: { pid: number; scid: string | null }): boolean {
  for (const o of own) {
    if (o.devicePids.includes(p.pid)) return true;
    if (p.scid && o.deviceScid && p.scid === o.deviceScid) return true;
  }
  return false;
}

/** 从设备侧进程列表里滤出“外人”（滤掉本工具自己的镜像与录音路） */
export function foreignDeviceProcs(own: OwnInstance[], procs: { pid: number; scid: string | null }[]): number[] {
  return procs.filter((p) => !ownDeviceProcMatches(own, p)).map((p) => p.pid);
}

/** PC 侧 scrcpy PID 里属于“外人”的那部分（排除自己进程与本工具登记的子进程） */
export function foreignPcPids(own: OwnInstance[], pids: number[], selfPid = process.pid): number[] {
  const mine = new Set(own.map((o) => o.pcPid));
  return pids.filter((p) => p !== selfPid && !mine.has(p));
}

/**
 * 冲突计数只看 Server：`CleanUp` 是每路 scrcpy 收尾时才出现的子进程，
 * 既不带 scid 也总是与自己的 Server 同时存在。把它算成"外部会话"会让
 * 投影模式下每一通录音都被贴一个假的 conflictSuspect（真机复现过）。
 */
export function foreignServerPids(
  own: OwnInstance[],
  procs: Array<{ pid: number; scid: string | null; kind: DeviceScrcpyProc['kind'] }>,
): number[] {
  return procs
    .filter((p) => p.kind === 'Server' && !ownDeviceProcMatches(own, p))
    .map((p) => p.pid);
}

/** 设备侧进程是否属于本工具（读登记表） */
export function isOwnDeviceProc(p: { pid: number; scid: string | null }): boolean {
  return ownDeviceProcMatches([...ownInstances.values()], p);
}

interface SpawnSessionInput {
  exe: string;
  serial: string;
  args: string[];
  source: string;
  outPath: string;
  kind: 'capture' | 'mirror';
  runner?: ProcRunner;
  log?: (msg: string) => void;
}

/**
 * 起一路本工具自己的 scrcpy 会话（录音路与投影路共用）：
 * 拍“别人已有”的快照 → spawn → 从设备侧 cmdline 学回本路 scid/PID → 登记为本工具自有会话。
 * 失败抛错（调用方负责降级与留痕，不在这里静默）。
 */
async function spawnSession(input: SpawnSessionInput): Promise<CaptureSession> {
  const { exe, serial, args, source, outPath, kind } = input;
  const runner = input.runner ?? defaultRunner;
  const log = input.log ?? (() => undefined);
  if (!exe || !fs.existsSync(exe)) {
    throw new ScrcpyUnavailableError(`找不到 scrcpy 可执行文件：${exe || '(未配置)'}`);
  }
  if (outPath) fs.mkdirSync(outPath.replace(/[\\/][^\\/]+$/, ''), { recursive: true });

  const scid = newScid();
  const prefixed = (m: string): void => log(`[${kind} ${scid}] ${m}`);

  // 启动前先拍“别人已有的 scrcpy 进程”快照：之后只允许动不在这份快照里、
  // 且 scid 能对上本路的进程。**自己的另一路（如投影）不算外人**——否则投影模式下
  // 每一通录音都会被贴一个假的“并发可能被静音”告警（真机复现过）。
  const foreignAll = await listScrcpyProcsOnDevice(serial, runner, prefixed);
  const ownNow = ownInstancesSnapshot();
  const foreignDevicePids = foreignDeviceProcs(ownNow, foreignAll);
  // 冲突判定只数 Server：CleanUp 是每路 scrcpy 自己的收尾进程，不带 scid 也总是与
  // 自己的 Server 同时出现，算进去只会造成假告警。
  const foreignServers = foreignServerPids(ownNow, foreignAll);
  const foreignScids = new Set(
    foreignAll.filter((p) => foreignDevicePids.includes(p.pid)).map((p) => p.scid).filter((s): s is string => !!s),
  );
  const externalPcPids = foreignPcPids(ownNow, await listPcScrcpyPids());
  const conflictSuspect = foreignServers.length > 0 || externalPcPids.length > 0;
  if (conflictSuspect) {
    prefixed(
      `已有外部 scrcpy（设备侧 ${foreignServers.length} 个 server / PC 侧 ${externalPcPids.length} 个），` +
        'Android 并发捕获策略可能把本路音频静音',
    );
  }

  // scrcpy 自己也要用 adb（查询设备/推送 server）。裸机 PATH 无 adb 时，解析到自带
  // adb.exe 的话必须经 **ADB 环境变量**传给 scrcpy（官方支持的覆盖方式），否则我们
  // 这边的路径兜底对 scrcpy 内部不生效，起录照样失败。系统形态（'adb'）不注入 = 行为与改动前一致。
  const adbBin = getAdbPathSync();
  const child = spawn(exe, args, {
    windowsHide: true,
    // stdout 改 pipe（原为 ignore）：早退事故（客户端 1.5–2.6s 自退、主机无 WAV）时
    // stdout/stderr 尾部是唯一的死因证据。两路都有消费者（有界缓冲），管道不会写满阻塞子进程。
    stdio: ['pipe', 'pipe', 'pipe'],
    env: adbBin === 'adb' ? process.env : { ...process.env, ADB: adbBin },
  });
  const pid = child.pid;
  if (!pid) {
    throw new ScrcpyUnavailableError('scrcpy 启动失败：拿不到子进程 PID');
  }
  // 两路输出：① 有界尾部缓冲（close 时随退出码写诊断账 + tailOfChild 供调用方取）；
  // ② 逐行旁录 log 回调（⇒ 会话日志 runner-line）。行必须整行拼（chunk 不对齐）。
  const stdoutTail = newOutputTail();
  const stderrTail = newOutputTail();
  const stdoutLines = splitCompleteLines();
  const stderrLines = splitCompleteLines();
  registerChildTail(pid, { stdoutTail, stderrTail });
  child.stdout?.on('data', (d: Buffer | string) => {
    const s = String(d);
    stdoutTail.push(s);
    for (const line of stdoutLines.push(s)) prefixed(line.slice(0, 400));
  });
  child.stderr?.on('data', (d: Buffer | string) => {
    const s = String(d);
    stderrTail.push(s);
    for (const line of stderrLines.push(s)) prefixed(line.slice(0, 400));
  });
  child.once('close', (code: number | null, signal: string | null) => {
    // 余量半行也算输出：进程死前没写完的那半行往往正是报错本体
    const lastOut = stdoutLines.flush();
    const lastErr = stderrLines.flush();
    if (lastOut) prefixed(lastOut.slice(0, 400));
    if (lastErr) prefixed(lastErr.slice(0, 400));
    const tailText = (stderrTail.text().trim() || stdoutTail.text().trim()).slice(-300);
    prefixed(
      `子进程已退出：code=${code ?? 'null'}${signal ? ` signal=${signal}` : ''}` +
        (tailText ? `；输出尾部：${tailText}` : ''),
    );
  });
  // 登记到本模块唯一持有者，stopCapture 才能精确杀“自己生的”那一个
  registerChild(pid, child);
  ownInstances.set(pid, { pcPid: pid, serial, kind, deviceScid: null, devicePids: [] });
  // 子进程**自己退出**（用户手关窗口、--time-limit 到点、scrcpy 自己崩）也必须摘登记。
  // 只删 liveChildren 不删 ownInstances 会留下陈旧的 devicePids：Android PID 会回绕复用，
  // 一旦某个真外部 server 拿到那个 PID，就会被当成“自己人”收养，
  // 后续 stopCapture 会去 kill 别人的设备侧进程（任务书 §2.3 铁律）。
  child.once('close', () => ownInstances.delete(pid));

  // 从设备侧 cmdline 学回于本路对应的 scid（scrcpy 4.1 无 --scid CLI 选项，
  // scid 由客户端自己生成后传给 server，我们只能从 /proc/<pid>/cmdline 读到）。
  let deviceScid: string | null = null;
  let devicePids: number[] = [];
  const deadline = Date.now() + 4000;
  // 候选必须**连续两轮都在**才采纳（评审 P2-7）：外部快照只在 spawn 前拍过一次，
  // 用户恰好在这 4 秒里启动他自己的 scrcpy 时，它的 server 也会“不在基线里”，
  // 单轮判定就会把它收养成本路 ⇒ 后续 stopCapture 会按那个 scid 去 kill 别人的 server。
  let lastCandidate: number | null = null;
  while (Date.now() < deadline) {
    const procs = await listScrcpyProcsOnDevice(serial, runner, prefixed);
    const mine = procs.filter(
      (p) =>
        p.kind === 'Server' &&
        !foreignDevicePids.includes(p.pid) &&
        (!p.scid || !foreignScids.has(p.scid)) &&
        !isOwnDeviceProc(p),
    );
    const candidate = mine.length ? mine[0].pid : null;
    if (candidate !== null && candidate === lastCandidate) {
      deviceScid = mine[0].scid;
      const scidOf = deviceScid;
      devicePids = procs
        .filter((p) => (scidOf ? p.scid === scidOf : mine.some((m) => m.pid === p.pid)))
        .map((p) => p.pid);
      break;
    }
    lastCandidate = candidate;
    await new Promise((r) => setTimeout(r, 250));
  }
  ownInstances.set(pid, { pcPid: pid, serial, kind, deviceScid, devicePids });
  if (!deviceScid) {
    prefixed('未能从设备侧识别本路 scrcpy server 的 scid，停止时将只能按已学到的 PID 回收');
  }

  return {
    serial,
    scid,
    pid,
    outPath,
    source,
    kind,
    startedAt: Date.now(),
    conflictSuspect,
    foreignDeviceServers: foreignDevicePids,
    foreignDevicePids,
    deviceScid,
    devicePids,
    externalPcPids,
  };
}

/**
 * 启动一路录音采集。返回 session 供 stopCapture 精确回收。
 * 失败抛错（调用方负责把记录标 failed，不在这里静默降级）。
 */
export async function startCapture(input: StartCaptureInput): Promise<CaptureSession> {
  const args = buildScrcpyArgs({
    serial: input.serial,
    outPath: input.outPath,
    source: input.source,
    maxSeconds: input.maxSeconds ?? 4 * 3600,
  });
  return spawnSession({
    exe: input.exe,
    serial: input.serial,
    args,
    source: input.source,
    outPath: input.outPath,
    kind: 'capture',
    runner: input.runner,
    log: input.log,
  });
}

export interface StartMirrorInput {
  exe: string;
  serial: string;
  title?: string;
  maxSize?: number;
  readOnly?: boolean;
  maxSeconds?: number;
  runner?: ProcRunner;
  log?: (m: string) => void;
}

/**
 * 启动一路**投影镜像**（有窗口、只要视频）。
 * 与录音的共存靠 `--no-audio`：不占 AudioRecord ⇒ 不触发并发捕获静音。
 * 回收与录音路走同一个 stopCapture（只杀本 PID + 本 scid，绝不按名字批量杀）。
 */
export async function startMirror(input: StartMirrorInput): Promise<CaptureSession> {
  const args = buildMirrorArgs({
    serial: input.serial,
    title: input.title,
    maxSize: input.maxSize,
    readOnly: input.readOnly,
    maxSeconds: input.maxSeconds,
  });
  return spawnSession({
    exe: input.exe,
    serial: input.serial,
    args,
    source: '',
    outPath: '',
    kind: 'mirror',
    runner: input.runner,
    log: input.log,
  });
}

export interface StopResult {
  /** 子进程在自己消失前退出（视为优雅） */
  graceful: boolean;
  /** 实际被我们杀掉的本工具设备侧 PID */
  killedDevicePids: number[];
  /** 没杀、只是报告的其它 PID（绝不触碰） */
  untouchedDevicePids: number[];
  /**
   * **子进程在我们叫停之前就已经没了**（评审 P2-9）。
   * 旧实现下这种情形会回 `graceful:true`（“已经不在了”），而墙钟计时照常用挂断时刻，
   * 于是“采集器半路死了”的录音会以完整、无告警的形式入库——取证工具最不能有的错。
   */
  exitedEarly?: boolean;
  error?: string;
}

/**
 * serial 是否无线 transport 形态（方案 C 判定，纯函数零 IO）：
 * mDNS 服务名（含子串 `._adb-tls-connect._tcp`，兼容 DNS 根点 FQDN 形态）
 * 或 IP:port（`^\d+\.\d+\.\d+\.\d+:\d+$`，形态判定非合法性校验）⇒ true；
 * 其余（USB 序列号/空/非字符串）⇒ false。
 *
 * 与 `adb.js isWirelessSerial`（方案 A 的 getHealthCheckTimeoutMs 与方案 D 的
 * deviceMonitor maxFailures 共同消费的 JS 侧谓词）**有意同规则**——两处各自
 * 消费一个面（A 定探活超时预算、C 定停止优雅关闭窗口、D 定判死阈值档），且跨
 * JS/TS 语言层不宜互相引依赖；一致性由测试对齐表钉住
 * （test/callAudioStopWindow.test.ts + test/deviceIdentity/adbPing.test.ts 同源钉），
 * **改一处必同步另一处**。
 */
export function isWirelessSerial(serial: string): boolean {
  if (typeof serial !== 'string' || serial === '') return false;
  if (serial.includes('._adb-tls-connect._tcp')) return true;
  return /^\d+\.\d+\.\d+\.\d+:\d+$/.test(serial);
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
  // 方案 C（2026-10-19 无线稳定性评审）：优雅关闭窗口按 transport 形态差异化。
  // 无线链路上 scrcpy 的优雅收尾（stdin 'q' / taskkill WM_CLOSE → ffmpeg 回填
  // WAV 尾长度字段）要走 TCP 往返、RTT P95 可达 1500–2000ms，固定 1500ms 窗口
  // 常在回填完成前就走到强杀分支 ⇒ header 未回填（真机 ENOENT/坏件面）。
  // 无线放宽到 3000ms；USB 维持 1500ms 零变更（向后兼容）；
  // 调用方显式 opts.gracefulMs 永远优先于形态默认。
  const defaultGracefulMs = isWirelessSerial(session.serial) ? 3000 : 1500;
  const gracefulMs = opts.gracefulMs ?? defaultGracefulMs;
  // 叫停前先看一眼：进程已经没了 = 采集器半路死了，不是“优雅退出”（评审 P2-9）
  const exitedEarly = !findLiveChild(session.pid);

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
    ownInstances.delete(session.pid);
    return {
      graceful: false,
      killedDevicePids: [],
      untouchedDevicePids: [],
      exitedEarly,
      error: e instanceof Error ? e.message : String(e),
    };
  }

  // 设备侧：只杀“能确认是本路”的进程——优先按 scid，学不到 scid 时按启动时学到的 PID。
  // 绝不按进程名、绝不按 app_process 差集：那会误杀本项目的 content 轮询与用户自己的 scrcpy。
  const procs = await listScrcpyProcsOnDevice(session.serial, runner, log);
  const mineIds = new Set(session.devicePids);
  const targets = procs.filter(
    (p) =>
      (session.deviceScid && p.scid === session.deviceScid) ||
      (!session.deviceScid && mineIds.has(p.pid)),
  );
  const untouched = procs.filter((p) => !targets.includes(p)).map((p) => p.pid);
  const killedDevicePids: number[] = [];
  for (const p of targets) {
    const r = await runner(getAdbPathSync(), ['-s', session.serial, 'shell', 'kill', '-9', String(p.pid)]);
    if (r.code === 0) killedDevicePids.push(p.pid);
    else log(`设备侧 PID ${p.pid} 回收失败：${r.stderr.slice(0, 120)}`);
  }
  // 本路不再存在：从“自己人”名单里摘掉，下次冲突探测才能把后来者当外人
  ownInstances.delete(session.pid);
  return { graceful, killedDevicePids, untouchedDevicePids: untouched, exitedEarly: exitedEarly || undefined };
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

/**
 * 子进程**退出码/信号**旁路记账（D7-5）：采集会话日志要记「scrcpy 退出原因与退出码」，
 * 但 child 句柄在 close 后即从 liveChildren 摘除，stopCapture 拿不到已消失进程的 exit。
 * 因此在登记时就挂一次 `exit` 监听把 {code, signal, atMs} 存起来，供事后取用。
 * **只记不判**：不参与任何回收/优雅性决策（那些仍按 liveChildren 与 scid 纪律走）。
 * 有界：最多存 64 条（插入序淘汰最旧）——镜像路等没人 take 的会话不会泄漏。
 */
export interface ChildExitRecord {
  code: number | null;
  signal: string | null;
  atMs: number;
}
const exitRecords = new Map<number, ChildExitRecord>();
const EXIT_RECORDS_MAX = 64;

/**
 * 每 PID 的输出尾部缓冲（stdout/stderr 各自的 64KB 有界尾）。
 * spawnSession 登记；close/exit 不主动清——早退诊断要在进程死后读尾部，
 * 64 条插入序上限防无界增长（镜像路等没人读的会话也不会泄漏）。
 */
const childTails = new Map<number, { stdoutTail: { push(s: string): void; text(): string }; stderrTail: { push(s: string): void; text(): string } }>();

function registerChildTail(pid: number, t: { stdoutTail: { push(s: string): void; text(): string }; stderrTail: { push(s: string): void; text(): string } }): void {
  if (childTails.size >= EXIT_RECORDS_MAX) {
    const oldest = childTails.keys().next().value;
    if (oldest !== undefined) childTails.delete(oldest);
  }
  childTails.set(pid, t);
}

/** 读某 PID 的 stdout/stderr 尾部（未登记/已淘汰返回空串）。仅供诊断，不参与回收决策。 */
export function tailOfChild(pid: number): { stdoutTail: string; stderrTail: string } {
  const t = childTails.get(pid);
  return { stdoutTail: t?.stdoutTail.text() ?? '', stderrTail: t?.stderrTail.text() ?? '' };
}

function recordChildExit(pid: number, code: number | null, signal: string | null): void {
  if (exitRecords.size >= EXIT_RECORDS_MAX) {
    const oldest = exitRecords.keys().next().value;
    if (oldest !== undefined) exitRecords.delete(oldest);
  }
  exitRecords.set(pid, { code, signal, atMs: Date.now() });
}

/** 取走（并清除）某 PID 的退出记录；没退出/没登记过返回 null。仅供日志旁路。 */
export function takeChildExit(pid: number): ChildExitRecord | null {
  const r = exitRecords.get(pid);
  if (r) exitRecords.delete(pid);
  return r ?? null;
}

/** 把 child 登记进本模块登记表（startCapture 用；导出以便单测替换） */
export function registerChild(pid: number, child: import('node:child_process').ChildProcess): void {
  liveChildren.set(pid, child);
  child.once('exit', (code, signal) => recordChildExit(pid, code, signal));
  child.once('close', () => liveChildren.delete(pid));
}

/** 本工具登记的某路子进程是否还活着（投影窗口被用户手关时要靠它自纠状态） */
export function isChildAlive(pid: number): boolean {
  return liveChildren.has(pid);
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
    ownInstances.delete(pid);
    exitRecords.delete(pid);
    childTails.delete(pid);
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
