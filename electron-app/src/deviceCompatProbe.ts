/**
 * 设备能力取证层（老机型兼容 L-A，2026-11-12）——IO 薄壳，判定全在 deviceCompat.ts。
 *
 * 职责：对一台在线设备跑一串**只读** adb 命令，把输出喂给纯函数 decideDeviceCapabilities：
 *  1. `getprop ro.build.version.sdk / ro.build.version.release / ro.product.model`（先验原料）；
 *  2. `dumpsys package com.android.shell`（权限快照 → parseShellPermissionDump）；
 *  3. `content query --uri content://sms|content://call_log/calls|content://mms --projection _id`
 *     （实测探测；每条独立成败，单条失败不影响其余——坑根源是 content 吞异常 exit 0，
 *      归类逻辑在 classifyContentQueryFailure，本层只搬运文本）；
 *  4. `ls -1 <MIUI 录音目录>`（**复用 M1 的 MIUI_RECORD_DIR 常量，绝不抄第二份字面量**）。
 *
 * 红线：全部命令只读（不改设备任何状态）；不新增依赖/网络/Python/APK/root；
 * 任何一条命令失败或超时 ⇒ 该项证据缺失（unknown 方向），整个探测**永不抛出**，
 * 调用方（缓存/deviceMonitor/IPC）拿到的永远是结构完整的 DeviceCapabilities。
 */
// L-A 评审轮 P2：looksDeviceError 复用 miuiRecorder 的全仓唯一定义（曾两处逐字节复刻）。
import { MIUI_RECORD_DIR, quoteShellArg, looksDeviceError } from './callAudio/miuiRecorder';
// B2（老机型兼容，2026-11-13）：辅助 APK 取证（pm path + /status 两条只读命令；
// providerOk 与否的**判定**在 deviceCompat.applyHelperOverlay，这里只搬证据）。
import { probeHelper } from './helper/helperClient';
import {
  classifyContentQueryFailure,
  decideDeviceCapabilities,
  parseShellPermissionDump,
  type ContentProbeOutcome,
  type ContentProbes,
  type DeviceCapabilities,
  type ShellPermissionSnapshot,
} from './deviceCompat';

/**
 * 注入的 adb 执行器（与 M1 miuiRecorder.MiuiRunAdb 同一形状，生产适配器见
 * makeRunAdbProbeAdapter；单测注入假件，零真实设备进测试）。
 * args 为 `adb -s <serial>` 之后的参数数组；timeoutSec 独立超时；ok = 退出码为 0。
 */
export type ProbeRunAdb = (
  serial: string,
  args: string[],
  timeoutSec?: number,
) => Promise<{ ok: boolean; output: string }>;

/** 每条命令独立超时（秒）：离线设备上单条快失败，不会互相拖死 */
const TIMEOUT_PROPS_SEC = 5;
const TIMEOUT_DUMPSYS_SEC = 15;
const TIMEOUT_CONTENT_SEC = 10;
const TIMEOUT_LS_SEC = 8;

/** 输出截断上限（字符）：dumpsys package 的权限节在前部，超大异常输出不进决策链 */
const MAX_OUTPUT_CHARS = 512_000;

/** adb 层「设备够不着」特征判定复用 miuiRecorder.looksDeviceError（全仓唯一出处，
 *  评审轮 P2 收编；此处不再复刻正则）。 */

/** 跑一条命令并兜住一切异常（假件 throw / 适配器 reject ⇒ 视作无证据，不崩探测） */
async function run(
  runAdb: ProbeRunAdb,
  serial: string,
  args: string[],
  timeoutSec: number,
): Promise<{ ok: boolean; output: string }> {
  try {
    const r = await runAdb(serial, args, timeoutSec);
    const output = typeof r?.output === 'string' ? r.output.slice(0, MAX_OUTPUT_CHARS) : '';
    return { ok: r?.ok === true, output };
  } catch {
    return { ok: false, output: '' };
  }
}

/**
 * getprop 单行值；**ok!==true（adb 层失败）⇒ null**（L-A 评审轮 P2：与 parseSdkValue
 * 同纪律——失败输出如 `adb.exe: device 'S' not found` 绝不被当版本/型号串写进快照）；
 * 'null'/空 ⇒ null。
 */
function parseGetpropValue(r: { ok: boolean; output: string } | null | undefined): string | null {
  if (!r || r.ok !== true) return null;
  const line = (r.output ?? '').split('\n', 1)[0].replace(/\r$/, '').trim();
  if (!line || line === 'null') return null;
  return line;
}

/** SDK 整数；失败/脏值（'abc'/空/非正整数）⇒ null（判定层按「读不到版本」走 fail-open） */
function parseSdkValue(r: { ok: boolean; output: string } | null | undefined): number | null {
  const v = parseGetpropValue(r);
  if (v === null || !/^\d+$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** 一次 content query 的实测归类（见 ContentProbeOutcome 文档）。 */
async function probeContent(
  runAdb: ProbeRunAdb,
  serial: string,
  uri: string,
): Promise<ContentProbeOutcome> {
  const r = await run(
    runAdb,
    serial,
    ['shell', 'content', 'query', '--uri', uri, '--projection', '_id'],
    TIMEOUT_CONTENT_SEC,
  );
  const kind = classifyContentQueryFailure(r.output);
  const failureHit = kind === 'permission-denied' || kind === 'provider-error' ? kind : null;
  if (!r.ok) {
    // adb 本身失败（离线/超时）⇒ 无证据；但输出里若已带权限/provider 特征仍如实归类
    return failureHit;
  }
  // exit 0 但 stderr 被 content 吞进来的错误文本（任务书 §1.2 的坑）⇒ 按特征归类；
  // 其余（有行 / 空集 / 无害杂音）都算「读通了」
  return failureHit ?? 'ok';
}

/** MIUI 录音目录证据（三态；判定规则与 M1 导入层的分类保持一致） */
async function probeMiuiDir(
  runAdb: ProbeRunAdb,
  serial: string,
): Promise<boolean | null> {
  const r = await run(runAdb, serial, ['shell', 'ls', '-1', quoteShellArg(MIUI_RECORD_DIR)], TIMEOUT_LS_SEC);
  if (r.ok) return true;
  if (looksDeviceError(r.output)) return null; // 够不着设备：不表态
  if (/no such file|permission denied/i.test(r.output)) return false; // 目录缺失/不可读
  return null; // 其它失败形态：证据不足
}

/** dumpsys package 输出 ⇒ 权限快照；不可用（失败/输出里没有权限字样）⇒ null（无证据） */
function extractPermissions(r: { ok: boolean; output: string }): ShellPermissionSnapshot | null {
  if (!r.ok) return null;
  // dump 正常必含 android.permission.* 行；缺失 = 被拒/截断/异常输出 ⇒ 不采信为「啥都没声明」
  if (!r.output.includes('android.permission.')) return null;
  return parseShellPermissionDump(r.output);
}

/**
 * 探测一台设备的能力快照。**永不 reject**：单条命令失败只让对应证据缺失，
 * 全部失败也不过是整份 unknown（缓存层据此不写条目，见 isAllUnknownCaps）。
 * B2：每轮追加 probeHelper（pm path 1 条；installed 才补 /status 1 条——未安装
 * 设备只多一条轻量 pm path，A13 行为面零变化，helper 条目 state='unsupported'
 * 不影响五项判定）。
 */
export async function probeDeviceCapabilities(
  serial: string,
  runAdb: ProbeRunAdb,
  opts: { now?: () => number } = {},
): Promise<DeviceCapabilities> {
  const now = opts.now ?? (() => Date.now());
  const trimmed = typeof serial === 'string' ? serial.trim() : '';

  const propsOut = await run(runAdb, trimmed, ['shell', 'getprop', 'ro.build.version.sdk'], TIMEOUT_PROPS_SEC);
  const sdk = parseSdkValue(propsOut);
  const releaseOut = await run(runAdb, trimmed, ['shell', 'getprop', 'ro.build.version.release'], TIMEOUT_PROPS_SEC);
  const modelOut = await run(runAdb, trimmed, ['shell', 'getprop', 'ro.product.model'], TIMEOUT_PROPS_SEC);

  const dumpOut = await run(
    runAdb,
    trimmed,
    ['shell', 'dumpsys', 'package', 'com.android.shell'],
    TIMEOUT_DUMPSYS_SEC,
  );
  const perms = extractPermissions(dumpOut);

  const contentProbes: ContentProbes = {
    sms: await probeContent(runAdb, trimmed, 'content://sms'),
    callLog: await probeContent(runAdb, trimmed, 'content://call_log/calls'),
    mms: await probeContent(runAdb, trimmed, 'content://mms'),
  };

  const miuiDirOk = await probeMiuiDir(runAdb, trimmed);

  // B2：辅助 APK 取证（probeHelper 自带兜底永不 reject；空 serial 时它返回
  // available=false「不表态」，与其余证据缺失形态同纪律）
  const helper = await probeHelper(trimmed, runAdb);

  return decideDeviceCapabilities({
    serial: trimmed || null,
    sdk,
    release: parseGetpropValue(releaseOut),
    model: parseGetpropValue(modelOut),
    requested: perms ? perms.requested : null,
    granted: perms ? perms.granted : null,
    contentProbes,
    miuiDirOk,
    helper,
    checkedAt: now(),
  });
}

/**
 * 生产适配器（形状转换，零逻辑）：把 adb.js 的
 * `runAdbCommand(cmdArgs, {serial, timeout})` 包成 ProbeRunAdb。
 * runAdbCommand 的 output 本就是 `stdout || stderr`——A9 场景 stdout 为空、
 * 错误文本恰好落在 output，classifyContentQueryFailure 直接可用。
 * main.js（deviceMonitor 注入 / device:capabilities IPC）与 bootstrap.ts
 * （callAudio 能力端口）共用这一个出处，禁止各处再抄一行包装。
 */
export function makeRunAdbProbeAdapter(
  run: (
    cmdArgs: string[],
    options: { serial?: string; timeout?: number },
  ) => Promise<{ success: boolean; output: string }>,
): ProbeRunAdb {
  return (serial, args, timeoutSec = 10) =>
    run(args, { serial, timeout: timeoutSec }).then((r) => ({
      ok: r?.success === true,
      output: typeof r?.output === 'string' ? r.output : '',
    }));
}
