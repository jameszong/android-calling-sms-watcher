/**
 * MIUI 自动录音（老机型兼容 M1，2026-11-12）——发现与解析层。
 *
 * 背景（docs/开发任务书-老机型兼容-Android9-2026-11-12.md §10，真机取证 1a80ac91 /
 * Mi Note 3 / Android 9）：scrcpy 音频采集门槛 Android 11+，A9 shell 无 RECORD_AUDIO，
 * 但 MIUI 拨号器自带的「自动录音」把每通电话落成 MP3（com.android.incallui Mp3Recorder），
 * 目录 shell 身份可读可 pull（uid 2000 + sdcard_rw 1015），无需 root。
 *
 * 本层职责（纯逻辑 + adb 薄壳，编排见 miuiImportService.ts）：
 *  - {@link MIUI_RECORD_DIR} 目录常量单一出处；
 *  - {@link parseMiuiRecordingName} 文件名 → {number, contact, startMs}（非法名 null）；
 *  - {@link listMiuiRecordings} `ls -1` + 逐文件 `stat -c '%s|%Y'`（注入 runAdb，零真实设备进单测）；
 *  - {@link pullMiuiRecording} `adb pull` spawn 参数数组直传（**不走 shell 拼接**，
 *    括号/空格/中文文件名天然安全；设备侧 stat 才需要 shell 引号，见 quoteShellArg）；
 *  - {@link probeMp3} 纯函数：不依赖第三方库遍历 MPEG-1/2/2.5 Layer III 帧头求时长/声道/码率。
 *
 * 红线（任务书 §10 + 宪法）：**只读设备文件**——不删除、不移动、不改设置；
 * 不新增出站网络；不新增第三方依赖。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { getAdbPathSync } from '../adbPath';

/** MIUI 通话录音目录（单一出处；测试注入其它路径时经 opts.dir 覆写，不得在别处抄字面量） */
export const MIUI_RECORD_DIR = '/storage/emulated/0/MIUI/sound_recorder/call_rec';

/* ==================== 文件名解析（纯函数） ==================== */

export interface MiuiNameInfo {
  /** 号码原串（不清洗、不归一——列表/UI 与话单关联都要吃原文） */
  number: string;
  /** 括号内联系人字段；可为空串（`号码()_ts.mp3` 形态） */
  contact: string;
  /** 录音起始时刻（ms）：yyyyMMddHHmmss 按**本机时区**解释（文件名即本地时间） */
  startMs: number;
}

/**
 * MIUI 命名：`{号码}({联系人/号码})_yyyyMMddHHmmss.mp3`。
 * 号码段**懒惰**匹配到第一个 `(`，联系人段贪婪吃到时间戳前的最后一个 `)`——
 * 嵌套括号名 `10086(张(三))_ts.mp3` 因此正确切成 number=`10086` / contact=`张(三)`。
 */
const MIUI_NAME_RE = /^(.+?)\((.*)\)_(\d{14})\.mp3$/i;

/**
 * `yyyyMMddHHmmss` → 本地时区 epoch ms。
 * 逐字段校验（月 1-12、日按该月实际天数回验，杜绝 `20261332...` 这类脏名被
 * Date 自动进位成另一天的日期）。非法 ⇒ null。
 */
export function parseMiuiTimestamp(ts14: string): number | null {
  if (!/^\d{14}$/.test(ts14)) return null;
  const y = Number(ts14.slice(0, 4));
  const mo = Number(ts14.slice(4, 6));
  const d = Number(ts14.slice(6, 8));
  const h = Number(ts14.slice(8, 10));
  const mi = Number(ts14.slice(10, 12));
  const s = Number(ts14.slice(12, 14));
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || s > 59) return null;
  const dt = new Date(y, mo - 1, d, h, mi, s);
  // 回验：Date 对越界日会进位到下月；这里要求逐字段原样落回
  if (
    dt.getFullYear() !== y ||
    dt.getMonth() !== mo - 1 ||
    dt.getDate() !== d ||
    dt.getHours() !== h ||
    dt.getMinutes() !== mi ||
    dt.getSeconds() !== s
  ) {
    return null;
  }
  return dt.getTime();
}

/**
 * 解析 MIUI 录音文件名（只吃 basename）。
 * 联系人可空 / 含空格 / 中文 / 嵌套括号（见 MIUI_NAME_RE 注释的切分规则）。
 * 非法名（缺括号/缺时间戳/非 .mp3/时间字段越界）⇒ null。
 */
export function parseMiuiRecordingName(name: string): MiuiNameInfo | null {
  if (typeof name !== 'string' || !name) return null;
  const m = MIUI_NAME_RE.exec(name);
  if (!m) return null;
  const number = m[1].trim();
  // 号码段为空（`()_ts.mp3`）或整段被空格吃掉 ⇒ 脏名，不猜
  if (!number) return null;
  const startMs = parseMiuiTimestamp(m[3]);
  if (startMs === null) return null;
  return { number, contact: m[2], startMs };
}

/* ==================== adb 只读列目录 ==================== */

/** 注入的 adb 执行器：args 为 `adb -s <serial>` 之后的参数数组；output=stdout 原文 */
export type MiuiRunAdb = (
  serial: string,
  args: string[],
  timeoutSec?: number,
) => Promise<{ ok: boolean; output: string }>;

export interface MiuiRemoteFile {
  /** 设备端绝对路径（ls 目录 + '/' + 文件名） */
  remotePath: string;
  sizeBytes: number;
  mtimeMs: number;
}

export interface MiuiListResult {
  files: MiuiRemoteFile[];
  /** 目录不存在 / 无权限 ⇒ true（调用方据此给结构化错误，不当异常抛） */
  dirMissing: boolean;
  /**
   * adb 层错误（`error: device ... not found` / no devices / offline / unauthorized）⇒ true。
   * 与 dirMissing **必须分开**：前者是「没连上手机」，后者是「连上了但这台机没有该目录」，
   * UI 话术与重试策略完全不同；toybox 的 `ls: ...: No such file` 走 dirMissing。
   */
  deviceUnreachable: boolean;
  /** 逐文件 stat 失败等软错误；单文件失败只跳过该文件并在此记录 */
  errors: string[];
}

/**
 * Android shell（toybox sh）单引号安全包裹：`'` ⇒ `'\''`。
 * stat 参数会进设备 shell 重新解释，文件名含括号/空格/中文必须引用；
 * 单引号形态连 `$()`/反引号/分号一并压死（注入防线：路径串永远只是字面量）。
 */
export function quoteShellArg(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** `ls -1` 输出 → 文件名数组（剥 \r、去空行、去目录内非 .mp3 与隐藏件） */
export function parseLsLines(out: string): string[] {
  return out
    .split('\n')
    .map((l) => l.replace(/\r$/, '').trim())
    .filter((l) => l && !l.startsWith('.') && /\.mp3$/i.test(l) && !l.includes('/'));
}

/** `stat -c '%s|%Y'` 单行输出 → {sizeBytes, mtimeMs}；异常行 ⇒ null */
export function parseStatLine(line: string): { sizeBytes: number; mtimeMs: number } | null {
  const m = /^\s*(\d+)\|(\d+)\s*$/.exec(line ?? '');
  if (!m) return null;
  const sizeBytes = Number(m[1]);
  const sec = Number(m[2]);
  if (!Number.isFinite(sizeBytes) || !Number.isFinite(sec)) return null;
  return { sizeBytes, mtimeMs: sec * 1000 };
}

/**
 * adb 层错误判定（命令还没进设备 shell 就失败了）；**先于目录缺失判定**。
 * 真实文案（评审 P1-1，均以 stderr 呈现，依赖 bootstrap 适配器透传）：
 *  - `adb.exe: device 'X' not found` / `adb: device 'X' not found`（adb 客户端错误，
 *    **无 `error:` 前缀**——旧写法只匹配 `error:\s*device` 会整类漏网，且其 "not found"
 *    字样会被 looksDirMissing 误吸收成「这台机没录音目录」）；
 *  - `error: device offline` / `error: device unauthorized...` / `error: no devices/emulators found`。
 * ⚠ L-A 评审轮 P2 起为**全仓唯一定义**并导出：deviceCompatProbe 复用同一份谓词
 * （曾有两处逐字节复刻、同更义务靠人肉＝必然漂移；接线守卫钉死不得出现第二份正则）。
 * 导出仅加关键字，语义/行为零改动（M1 冻结语义）。
 */
export function looksDeviceError(output: string): boolean {
  return /device(\s+'[^']*')?\s+not found|device offline|unauthorized|no devices/i.test(
    output ?? '',
  );
}

/**
 * 目录缺失/不可读的判定（toybox ls 报错形态；大小写不敏感）：
 * `No such file or directory` / `Permission denied`。
 * ⚠ "not found" 字样**不在这里**——那是 adb 客户端文案的专属领地（见 looksDeviceError），
 * 留在此处只会被用来误判「没连上手机」。Permission denied 与「目录不存在」同归
 * dirMissing（两者对用户同为「这台机没有可用的录音目录」，重试策略一致；
 * 区分靠 errors 里透传的原始 stderr）。
 */
function looksDirMissing(output: string): boolean {
  return /no such file|permission denied/i.test(output ?? '');
}

/**
 * 列出设备端 MIUI 通话录音：`ls -1 <dir>` → 逐文件 `stat -c '%s|%Y' <quoted>`。
 * 全部只读；单文件 stat 失败只跳过并记入 errors；目录缺失 ⇒ dirMissing:true。
 */
export async function listMiuiRecordings(
  serial: string,
  runAdb: MiuiRunAdb,
  opts: { dir?: string; timeoutSec?: number } = {},
): Promise<MiuiListResult> {
  const dir = opts.dir || MIUI_RECORD_DIR;
  const ls = await runAdb(serial, ['shell', 'ls', '-1', quoteShellArg(dir)], opts.timeoutSec ?? 10);
  if (!ls.ok) {
    const unreachable = looksDeviceError(ls.output);
    return {
      files: [],
      // `error: device not found` 也含 "not found"——必须先按 adb 层错误摘走，
      // 否则「没连上手机」会被误报成「这台机没有录音目录」（两种错文案/重试完全不同）
      dirMissing: !unreachable && looksDirMissing(ls.output),
      deviceUnreachable: unreachable,
      errors: [ls.output ? `列目录失败：${ls.output.slice(0, 200)}` : '列目录失败：无输出'],
    };
  }
  const names = parseLsLines(ls.output);
  const files: MiuiRemoteFile[] = [];
  const errors: string[] = [];
  for (const name of names) {
    const remotePath = `${dir}/${name}`;
    try {
      const st = await runAdb(
        serial,
        ['shell', 'stat', '-c', quoteShellArg('%s|%Y'), quoteShellArg(remotePath)],
        opts.timeoutSec ?? 10,
      );
      const parsed = st.ok ? parseStatLine(st.output) : null;
      if (!parsed) {
        errors.push(`stat 失败（跳过）：${name}`);
        continue;
      }
      files.push({ remotePath, sizeBytes: parsed.sizeBytes, mtimeMs: parsed.mtimeMs });
    } catch (e) {
      errors.push(`stat 异常（跳过）：${name}（${e instanceof Error ? e.message : String(e)}）`);
    }
  }
  return { files, dirMissing: false, deviceUnreachable: false, errors };
}

/* ==================== adb pull ==================== */

export interface MiuiPullDeps {
  /** 注入 spawn 以便单测零子进程；缺省为真实 child_process.spawn */
  spawnFn?: typeof spawn;
  /** 注入 adb 路径解析（缺省 getAdbPathSync） */
  adbPath?: () => string;
  /** 注入本地存在性判定 */
  exists?: (p: string) => boolean;
  timeoutMs?: number;
}

/**
 * `adb -s <serial> pull <remote> <local>`：spawn **参数数组直传**，绝不 shell 拼接
 * （任务红线：文件名含括号/空格——参数数组天然免引号问题，也就无设备/本机 shell 注入面）。
 * exit 0 且本地文件存在才算成功；超时强杀记失败。不碰设备端文件。
 */
export function pullMiuiRecording(
  serial: string,
  remotePath: string,
  localPath: string,
  deps: MiuiPullDeps = {},
): Promise<{ ok: boolean; error?: string }> {
  const spawnImpl = deps.spawnFn ?? spawn;
  const adbBin = (deps.adbPath ?? getAdbPathSync)();
  const exists = deps.exists ?? ((p: string) => fs.existsSync(p));
  const timeoutMs = deps.timeoutMs ?? 60_000;

  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(adbBin, ['-s', serial, 'pull', remotePath, localPath], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      resolve({ ok: false, error: `spawn 失败：${e instanceof Error ? e.message : String(e)}` });
      return;
    }
    let err = '';
    let out = '';
    let settled = false;
    const done = (r: { ok: boolean; error?: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已退出 */
      }
      done({ ok: false, error: `pull 超时（${timeoutMs}ms）` });
    }, timeoutMs);
    child.stdout?.on('data', (c: Buffer) => {
      out += c.toString('utf8');
    });
    child.stderr?.on('data', (c: Buffer) => {
      err += c.toString('utf8');
    });
    child.on('error', (e: Error) => done({ ok: false, error: `pull 进程错误：${e.message}` }));
    child.on('close', (code) => {
      if (code !== 0) {
        done({ ok: false, error: `pull 退出码 ${code}：${(err || out).slice(0, 200) || '无输出'}` });
        return;
      }
      if (!exists(localPath)) {
        done({ ok: false, error: 'pull 报成功但本地文件不存在' });
        return;
      }
      done({ ok: true });
    });
  });
}

/* ==================== MP3 帧头探测（收编为转发） ====================
 *
 * ⚠ M2（2026-11-13）：帧头解析/帧遍历/时长数学的**唯一出处已迁入 `mp3Util.ts`**
 * （M2 的按帧切分与 M1 的探测必须共用同一张 bitrate/采样率表——「一件事只允许一个
 * 出处」）。本文件按 caseNumber.ts 先例**原样转发**，既有 import 路径
 * （miuiImportService、各测试）与 probeMp3 行为零改动；**禁止在本文件恢复第二份帧长表**。
 */
export {
  probeMp3,
  readMp3FrameHeader,
  walkMp3Frames,
  splitMp3ByDuration,
  splitMp3ByDurationDetailed,
  type MiuiMp3Probe,
  type Mp3FrameInfo,
  type Mp3Slice,
  type Mp3WalkedFrame,
  type Mp3WalkResult,
} from './mp3Util';

