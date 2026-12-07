import { parseCallStateMax, parseCallCounts, type CallCounts } from './callAudioService';
/**
 * 通话录音 · 接线层（production wiring）。
 *
 * 职责：把 `callAudioService` / `asrQueue` 的注入端口接上真实实现（adb、fs、crypto、
 * scrcpy、SQLite），让 `main.js` 只做「注册 IPC + 转发生命周期」，不在主进程入口堆业务
 * 逻辑（CLAUDE.md 第 5 条）。
 *
 * 为什么这里不 import database.js / adb.js：
 *  - `src/*.js` 不在 tsconfig.include 内，TS 侧拿不到类型；
 *  - 与 `src/db/callRecordingService.ts` 既有约定一致：需要跨层时用 connection.ts 的
 *    短连接直连同一个 SQLite 文件，而不是反向 import，避免循环依赖。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { app, BrowserWindow, shell } from 'electron';
import { getAdbPathSync } from '../adbPath';

import { CallAudioService, isPlayable, parseDialingActive, type CallAudioDeps, type CallState, type StartResult } from './callAudioService';
import { MirrorManager, MIRROR_OFF, type MirrorActionResult, type MirrorState } from './mirrorService';
import {
  AsrQueue,
  createDefaultAsrPorts,
  planAsrTaskResetForSettingsChange,
  type AsrJobRow,
  type AsrQueueDeps,
} from './asrQueue';
import { SummaryQueue, createDefaultSummaryDeps, type SummaryRefineResult } from './summaryQueue';
import { resolveScrcpy, type ScrcpyResolution } from './paths';
import { startCapture, stopCapture, startMirror, isChildAlive, killAllLiveChildren, probeScrcpyVersion, MIN_MEANINGFUL_BYTES } from './scrcpyRunner';
import { waitProducingOrExit } from './produceWait';
import type { AsrParsed } from './mimoAsr';
import { loadVisionApiConfig } from '../settingsService';
import { applyCorrections, correctionsAuditNote, parseDialogue } from './dialogue';
import { buildLinedTranscript, buildSrtArtifact, type TranscriptFormat, type TranscriptHeaderInfo } from './transcriptExport';
// P0-4：loadJob 的「语种/供应商不符 ⇒ 清号重排」使用语种单一出处的解析函数。
import { parseAsrLanguageSetting } from './asrLanguage';
import {
  applySettingsDefaults,
  assignCase,
  confirmCallRecording,
  deleteCallRecording,
  finalizeRecording,
  findCallIdNear,
  getCallRecording,
  getCallRecordingAsrText,
  getCallSnapshot,
  linkedCallIds,
  listUnlinkedForDevice,
  clearCallLink,
  clearAsrTaskId,
  patchRecordingNumber,
  renameRecording,
  getDeviceDisplayName,
  hasDeferredAsr,
  insertCapturing,
  insertImportedRecording,
  findImportedIdBySha,
  listImportedRemoteKeys,
  readMiuiImportEnabled,
  writeMiuiImportEnabled,
  listAbortedForRepair,
  listCallRecordings,
  markAbortedOnBoot,
  pendingAsrIds,
  purgeExpiredRaw,
  listDeviceProfiles,
  readCallAudioSettings,
  readDeviceProfileMap,
  readDeviceRecordingEnabledMap,
  readDeviceRecordingEnabledOverride,
  readDeviceProfile,
  writeDeviceProfile,
  requeueStaleAsr,
  statsCallRecordings,
  storageStats,
  toSettingsView,
  updateAsr,
  backfillAsrProvider,
  writeCallAudioSettingsGuarded,
  writeDeviceRecordingEnabled,
  type AsrPatch,
  type FinalizeInput,
} from '../db/callRecordingService';
// ⑩-0A：serial⇄canonicalId 边界读（deviceRepository 是 .ts，可按本层既有约定直连
// 同一 SQLite 文件，不构成对 .js 的反向 import）。
import { getCanonicalByTransport, listDevices } from '../deviceIdentity/deviceRepository';
import type { CallAudioSettings, CallAudioSettingsView, CallRecordingListOptions, CallRecordingRow } from '../db/types';
// P1 设备自适应：profile 形状归一（写侧门禁与读侧回落共用同一纯函数）与类型（ getState 投影/IPC 信封）。
import { isAudioSource, normalizeDeviceProfile, type AudioSource, type DeviceRecordingProfile } from './deviceProfile';
import { CalibrationService } from './calibrationService';
import type { CallProbeResult, DryRunProbeResult, StaticProbeResult } from './deviceProbe';
// M1（2026-11-12）MIUI 系统录音导入：pull 薄壳 + 编排类（发现/解析在 miuiRecorder，
// 编排骨架在本层装配真实 IO；编排类本身零 IO、全靠注入，单测不打设备）。
import { pullMiuiRecording } from './miuiRecorder';
import { MiuiImportService, type MiuiImportStateView, type MiuiScanSummary } from './miuiImportService';
// L-A（老机型兼容）：直采能力闸的接线——进程级共享缓存 + 判定类型。
// **评审轮 P2 起本层零探测发起**：端口只读 waitInflight（新鲜快照/在途合流），
// 探测发起权归 deviceMonitor kick / 自动同步 / device:capabilities IPC 三个消费点，
// 故此处不再 import deviceCompatProbe（arm 热路径绝不亲自发 adb）。
import { getSharedCompatCache } from '../deviceCompatCache';
import type { DeviceCapabilities } from '../deviceCompat';
// 音频源单源裁决（2026-11-20）：纯函数判定在 audioSourcePolicy，本层只做
// 「serial → peek 能力缓存」的取证适配，判定逻辑零下沉（CLAUDE.md 一件事一个出处）。
import { shouldUseFileSource } from './audioSourcePolicy';

/** main.js 注入的一行式适配器（纯转发，不含逻辑） */
export interface HostAdapters {
  deviceName?(serial: string): string | null;
  /** 本机号码：拿不到不报错，UI 显示为空 */
  ownNumber?(serial: string): Promise<string | null>;
}

/** 录音根目录缺省值：settings.dir 为空时落 userData/通话录音 */
export function defaultRecordingRoot(): string {
  return path.join(app.getPath('userData'), '通话录音');
}

/**
 * 设置快照 + **原始语种串**（P0-2）。
 *
 * `asrLanguage` 是解析后的有效值（auto/zh/en）；`asrLanguageRaw` 是 settings 表里的原值
 * （可能非法，如 `zh-CN`），供 `toSettingsView` 计算 status/raw、供 ASR 队列判定 MiMo
 * invalid 零请求。派生字段只在快照/视图层，绝不写回 KV。
 */
export type ResolvedCallAudioSettings = CallAudioSettings & { asrLanguageRaw?: string };

/**
 * 设置快照。
 * ⚠ 必须在这里补 dir 默认值：`callAudioService` 用 `cfg.dir || '.'` 决定落盘目录，
 * 而 KV 里 dir 的默认值是空串 —— 不补就会把录音写进进程工作目录（安装目录，
 * 通常无写权限且卸载即丢），所以默认值在本层落地而不是 KV 层。
 */
export function loadSettingsResolved(): ResolvedCallAudioSettings {
  const raw = readCallAudioSettings();
  const cfg = applySettingsDefaults(raw);
  if (!cfg.dir.trim()) cfg.dir = defaultRecordingRoot();
  // 原始 asrLanguage 串随快照带出（缺失 = undefined；空串照带，parse 会落 default）。
  const asrLanguageRaw = typeof raw.asrLanguage === 'string' ? raw.asrLanguage : undefined;
  return asrLanguageRaw === undefined ? cfg : { ...cfg, asrLanguageRaw };
}

const ownNumberCache = new Map<string, string | null>();

/** 一次 adb 调用：不继承 shell、超时强杀、超大输出截断（stdout/stderr 都收，评审 P1-1） */
function adbShell(
  serial: string,
  args: string[],
  timeoutMs = 6000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(getAdbPathSync(), ['-s', serial, ...args], { windowsHide: true });
    } catch {
      resolve({ code: -1, stdout: '', stderr: '' });
      return;
    }
    let out = '';
    let err = '';
    let settled = false;
    const done = (code: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        /* 已退出 */
      }
      done(-1);
    }, timeoutMs);
    child.stdout?.on('data', (c: Buffer) => {
      out += c.toString('utf8');
      if (out.length > 2_000_000) done(0);
    });
    // adb 客户端自身的错误（`adb.exe: device 'X' not found`）与 toybox 命令的报错
    // （`ls: ...: No such file or directory`）都走 **stderr**——只收 stdout 等于把全部
    // 失败证据丢掉（评审 P1-1：dirMissing/deviceUnreachable 真机恒 false 的根因）。
    child.stderr?.on('data', (c: Buffer) => {
      err += c.toString('utf8');
      if (err.length > 2_000_000) done(0);
    });
    child.on('error', () => done(-1));
    child.on('close', (code) => done(code ?? 0));
  });
}

function sendToAll(channel: string, payload: unknown): void {
  for (const w of BrowserWindow.getAllWindows()) {
    try {
      if (!w.isDestroyed()) w.webContents.send(channel, payload);
    } catch {
      /* 窗口正在关闭 */
    }
  }
}

let service: CallAudioService | null = null;
let queue: AsrQueue | null = null;
let summaryQueue: SummaryQueue | null = null;
let mirror: MirrorManager | null = null;
let miuiImport: MiuiImportService | null = null;

/**
 * 投影模式管理器（单实例）。
 *
 * 与录音共用同一套 scrcpyRunner 回收纪律：只杀本工具自己 spawn 的 PID 与自己那路 scid。
 * 它**故意不是单例在 callAudioService 里**：录音是自动状态机，镜像是人手动开的窗口，
 * 两者的生命周期与失败后果不同（镜像起不来不影响录音，只影响一个窗口）。
 */
export function getMirror(host: HostAdapters = {}): MirrorManager {
  if (mirror) return mirror;
  mirror = new MirrorManager({
    loadSettings: () => loadSettingsResolved(),
    resolveExe: (cfg) =>
      resolveScrcpy({
        configuredPath: cfg.scrcpyPath,
        resourcesPath: process.resourcesPath,
        appRoot: app.getAppPath(),
        exists: (p) => fs.existsSync(p),
      }),
    deviceInfo: (serial) => ({ name: host.deviceName ? host.deviceName(serial) : getDeviceDisplayName(serial) }),
    startMirror: (input) => startMirror(input),
    stopMirror: (session, opts) => stopCapture(session, opts),
    isAlive: (pid) => isChildAlive(pid),
    log: (msg) => console.log(`[CallMirror] ${msg}`),
    emit: (ev) => sendToAll('call-recording-event', ev),
    now: () => Date.now(),
  });
  return mirror;
}

/**
 * MIUI 系统录音导入服务（单例，懒建——非 MIUI 设备零成本：只有扫描被触发才实例化）。
 *
 * 生产装配全在这一个闭包里：adb 只读列目录/pull、fs、crypto、SQLite 幂等闸、话单关联窗。
 * 判定/编排骨架在 miuiImportService.ts（零 IO），本层只接线（CLAUDE.md 第 5 条：
 * main.js 不堆业务，本文件不做逻辑）。
 */
/**
 * 单源裁决取证口：serial → canonicalId → 共享能力缓存 **peek**（只读既有快照，
 * 零等待零 adb——回落判定不是消费点，绝不新发探测；无快照/过期 ⇒ null 按 unknown）。
 * 与 deviceCapabilities 端口同键同缓存 ⇒ 闸刚读到的快照这里 peek 得到。
 */
function peekDeviceCaps(serial: string): DeviceCapabilities | null {
  try {
    const hit = getCanonicalByTransport(serial);
    return getSharedCompatCache().peek(hit?.canonicalId ?? null, serial);
  } catch {
    return null;
  }
}

/**
 * requestFileFallback 生产实现（CallAudioService deps）：
 *  - 'failed'（本次直采失败）⇒ 先 peek 确认 MIUI 文件源 supported 才 force 排期——
 *    三星等无文件源设备不排（五档计时器连排空扫都不该有）；
 *  - 'unsupported'（能力闸已拦）⇒ 排常力档：每档触发时还会按当时快照再问一次
 *    shouldUseFileSource（unsupported ⇒ true；万一重探翻案成 supported 自动不扫）。
 * 旁路纪律与回调侧同：任何一步抛错只记日志，绝不炸回采集状态机。
 */
function requestFileFallback(serial: string, reason: 'unsupported' | 'failed'): void {
  try {
    if (reason === 'failed') {
      const caps = peekDeviceCaps(serial);
      if (caps?.miuiRecordingImport?.state !== 'supported') return;
      getMiuiImport().scheduleScanPlan(serial, { force: true });
      return;
    }
    getMiuiImport().scheduleScanPlan(serial);
  } catch (e) {
    console.log(`[MiuiImport] 文件源回落排期失败（${serial}/${reason}）：${e instanceof Error ? e.message : String(e)}`);
  }
}

export function getMiuiImport(): MiuiImportService {
  if (miuiImport) return miuiImport;
  miuiImport = new MiuiImportService({
    // 与 makeProbeRunAdb 不同维：那边 (args) 已绑 serial，这边 MiuiRunAdb 契约自带 serial。
    // 评审 P1-1：output 取 **stdout || stderr**（仓内先例 syncManager.runShellCommand 同口径）——
    // toybox ls/stat 的报错与 adb 客户端错误都走 stderr，只读 stdout 会让
    // dirMissing/deviceUnreachable 在真机恒 false（假绿：分类逻辑全量失效但测试仍绿）。
    runAdb: async (serial, args, timeoutSec) => {
      const { code, stdout, stderr } = await adbShell(serial, args, (timeoutSec ?? 10) * 1000);
      return { ok: code === 0, output: stdout || stderr };
    },
    pull: (serial, remotePath, localPath) => pullMiuiRecording(serial, remotePath, localPath),
    readFile: (p) => fs.promises.readFile(p),
    exists: (p) => fs.existsSync(p),
    mkdir: (p) => fs.mkdirSync(p, { recursive: true }),
    rmQuiet: (p) => {
      // 只删本编排刚拉起的重复副本；失败就留下（目录里多一个无主副本无害于数据正确性）
      try {
        fs.rmSync(p, { force: true });
      } catch {
        /* 吞错：清理失败不改变导入判定 */
      }
    },
    importRoot: () => path.join(loadSettingsResolved().dir, 'miui-import'),
    isEnabled: () => readMiuiImportEnabled(),
    listImportedKeys: (serial) => listImportedRemoteKeys(serial),
    findExistingIdBySha: (sha) => findImportedIdBySha(sha),
    insert: (input) => insertImportedRecording(input),
    // N1（2026-11-18）：导入成功叫醒 ASR 链——MIUI 行与 scrcpy 封存件同权入队
    // （此前导入件只能等重启/手动转写；queue 未 boot 时 enqueue 只是排队，不丢）。
    onImported: (id) => queue?.enqueue(id),
    findCallId: (args) => findCallIdNear(args),
    sha256: (buf: Buffer) => crypto.createHash('sha256').update(buf).digest('hex'),
    deviceName: (serial) => getDeviceDisplayName(serial),
    now: () => Date.now(),
    nowIso: () => new Date().toISOString(),
    log: (msg) => console.log(`[MiuiImport] ${msg}`),
    // unref：延迟扫描不得吊住进程退出（asrQueue/summaryQueue 同纪律）。
    // N2 起返回取消函数：scheduleScanPlan 在同 serial 重排时靠它撤掉旧 plan 未触发的档。
    setTimer: (ms, run) => {
      const t = setTimeout(run, ms);
      t.unref?.();
      return () => clearTimeout(t);
    },
    // 单源裁决适配器：判定逻辑在 audioSourcePolicy（唯一出处），本闭包只取证
    // （peek 共享缓存）。每档触发时现问——快照在档间可能翻案，排期时的结论不预支。
    shouldUseFileSource: (serial, force) => shouldUseFileSource(peekDeviceCaps(serial), { force }),
  });
  return miuiImport;
}

function buildSummaryQueue0(): SummaryQueue {
  const deps = createDefaultSummaryDeps({
    loadEnabled: () => loadSettingsResolved().summaryEnabled,
    loadChatConfig: () => loadVisionApiConfig(),
    loadJob: (id) => {
      const r = getCallRecording(id);
      if (!r) return null;
      return {
        id: r.id, asrStatus: r.asr_status, asrText: r.asr_text,
        summaryStatus: r.summary_status ?? 'none',
        // D9-2：校订要读当前纪要正文（改写基底 + 「无现有纪要」前置判定）
        summaryText: r.summary_text ?? null,
      };
    },
    setTimer: (ms, run) => {
      const t = setTimeout(run, ms);
      t.unref?.();
      return () => clearTimeout(t);
    },
    log: (msg) => console.log(`[CallSummary] ${msg}`),
    onEvent: (ev) => sendToAll('call-recording-event', ev),
  });
  return new SummaryQueue(deps, { limit: 20 });
}

/**
 * `AsrQueue` 的 loadJob 实现（P0-4 起独立导出，供真接线测试；生产唯一调用点=下方 deps）。
 *
 * 除既有的 coverage/channelStats 投影外，本函数承担 **task_id 设置对账**：
 * 行上有任务号但语种/供应商与当前设置不符时，当场清号 + 置 queued + 写中文原因，
 * 返回清理后的行；transcribeOne 据此自然按新设置 submit（不保留旧号、不进 failed 死循环）。
 * 处理点只在这里，不在 pump 里扫全表；running 行与 legacy 未记录语种由纯决策函数
 * `planAsrTaskResetForSettingsChange` 判定为「不碰」。
 */
export function loadAsrJobForQueue(id: number): AsrJobRow | null {
  const r = getCallRecording(id);
  if (!r) return null;
  // 对话式转写的准入判断需要 coverage（不能只看声道数：旧双路件也是 2 声道，
  // 但两轨时间轴没对齐，拿它做气泡就是造“谁在何时说了什么”的假话）
  let coverage: string | null = null;
  let ig: Record<string, unknown> = {};
  try {
    ig = JSON.parse(r.integrity_json ?? '{}') as Record<string, unknown>;
    coverage = typeof ig.coverage === 'string' ? ig.coverage : null;
  } catch {
    coverage = null;
  }
  // 有声秒数与峰值来自封存时写入的 channelStats：缺字段就是“没测过”，
  // 必须保持 undefined 让限流/跳过判定知道“不知道”，不要拿 0 冒充 0
  let voicedTotalSec: number | undefined;
  let channelPeaks: number[] | undefined;
  try {
    const cs = ig.channelStats;
    if (Array.isArray(cs) && cs.length) {
      voicedTotalSec = cs.reduce((s: number, c: { voicedSec?: number }) => s + (c?.voicedSec ?? 0), 0);
      channelPeaks = cs.map((c: { peak?: number }) => c?.peak ?? 0);
    }
  } catch {
    /* 没有 channelStats 就走保守分支 */
  }
  const job: AsrJobRow = {
    id: r.id,
    master_path: r.master_path,
    asr_attempts: r.asr_attempts,
    status: r.status,
    channels: r.channels,
    coverage,
    voicedTotalSec,
    channelPeaks,
    asr_dialogue_json: r.asr_dialogue_json ?? null,
    asr_task_id: r.asr_task_id ?? null,
    // M2（2026-11-13）：主档来源透传——'miui-builtin' 行由 transcribeOne 分派到
    // MP3 帧切片路径（不进 WAV 管线/分轨对话）；scrcpy 行为 null/其它值，路径不变。
    audio_source: r.audio_source ?? null,
    // P0-4（2026-11-26）：任务号对账字段透传（null/未知 = 未记录，保持旧契约）。
    asr_language: r.asr_language ?? null,
    asr_provider: r.asr_provider ?? null,
    asr_status: r.asr_status ?? null,
    asr_error: r.asr_error ?? null,
  };
  const settings = loadSettingsResolved();
  const plan = planAsrTaskResetForSettingsChange(job, {
    language: parseAsrLanguageSetting(
      typeof settings.asrLanguageRaw === 'string' ? settings.asrLanguageRaw : settings.asrLanguage,
    ).value,
    provider: settings.asrProvider,
  });
  if (!plan) return job;
  clearAsrTaskId(id);
  updateAsr(id, { asr_status: 'queued', asr_error: plan.asrError });
  return plan.row;
}

function buildAsrQueue(): AsrQueue {
  const ports = createDefaultAsrPorts({
    loadSettings: () => loadSettingsResolved(),
    updateAsr: (id: number, patch: AsrPatch) => updateAsr(id, patch),
    onEvent: (ev) => sendToAll('call-recording-event', ev),
    log: (msg) => console.log(`[CallASR] ${msg}`),
    enqueueSummary: (id) => summaryQueue?.enqueue(id),
  });
  const deps: AsrQueueDeps = {
    ...ports,
    pendingIds: (limit) => pendingAsrIds(limit),
    loadJob: (id) => loadAsrJobForQueue(id),
    requeueStale: (maxAgeMs) => requeueStaleAsr(maxAgeMs),
    hasDeferred: () => hasDeferredAsr(),
    // 定时器 unref：否则退出时会被自己的退避计时器拖住
    setTimer: (ms, run) => {
      const t = setTimeout(run, ms);
      t.unref?.();
      return () => clearTimeout(t);
    },
  };
  return new AsrQueue(deps, { limit: 20 });
}

const DUMP_REUSE_MS = 220;
const dumpCache = new Map<string, { at: number; out: string }>();

/**
 * 一次 dumpsys 同时供 readCallState / readDialingState / readCallCounts 使用。
 * 此前空闲稳态每拍发两次全量 dumpsys（4 次/秒），与 deviceMonitor 的 3s 轮询抢 adb，
 * 且 adbShell 有 2MB 截断，超大 dump 可能被砍掉尾部字段（评审 P2-9）。
 */
async function dumpTelephony(serial: string): Promise<string> {
  const hit = dumpCache.get(serial);
  if (hit && Date.now() - hit.at < DUMP_REUSE_MS) return hit.out;
  const { code, stdout } = await adbShell(serial, ['shell', 'dumpsys', 'telephony.registry']);
  const out = code === 0 && stdout ? stdout : '';
  dumpCache.set(serial, { at: Date.now(), out });
  return out;
}

function buildDeps(host: HostAdapters, asr: AsrQueue): CallAudioDeps {
  return {
    loadSettings: () => loadSettingsResolved(),
    /**
     * ⑩-0A R1 服务侧读端口：serial → canonicalId（transport 表反查，含 legacy 裸 serial
     * 监控路径）→ 每设备显式键；查无 canonical / 查无键一律返回 null ⇒ 服务回落旧全局键。
     */
    readDeviceEnabledOverride(serial: string): boolean | null {
      const hit = getCanonicalByTransport(serial);
      return hit ? readDeviceRecordingEnabledOverride(hit.canonicalId) : null;
    },
    /**
     * P1 设备自适应（与上方 ⑩-0A 开关端口同形态）：serial → canonicalId（transport 表反查）
     * → `callAudio.profile.<canonicalId>` 单键读。查无 canonical / 查无键 / 脏形状一律
     * 返回 null ⇒ 服务回落全局配置（fail-safe，与 normalizeDeviceProfile 读侧语义一致）。
     */
    readDeviceProfileOverride(serial: string): DeviceRecordingProfile | null {
      const hit = getCanonicalByTransport(serial);
      return hit ? readDeviceProfile(hit.canonicalId) : null;
    },
    /**
     * L-A 直采闸能力读端口：serial → canonical（transport 表反查）→ 共享能力缓存。
     * 与 deviceMonitor / device:capabilities IPC 同键同缓存 ⇒ 同机只探一次。
     * **评审轮 P2：arm 热路径只读/只等，绝不发起探测**——走 waitInflight：
     *  新鲜快照 ⇒ 立即给；在途探针 ⇒ 最多等 2s 吃它的结果；冷/过期且无在途 ⇒
     *  立即 null（unknown ⇒ 服务放行走现行路径）。旧写法把 probe 传进 get，冷缓存
     *  时会在通话热路径新发 8 条 adb（超时合计 68s）再空等 2s，任务书未授权。
     * 探测发起权只属于 kick/自动同步/IPC 三个消费点（monitor 侧另有 TTL 保鲜续探，
     * 故闸的拦截能力不依赖本端口起探）。任何异常 ⇒ null（fail-open，闸不添堵）。
     */
    async deviceCapabilities(serial: string): Promise<DeviceCapabilities | null> {
      try {
        const hit = getCanonicalByTransport(serial);
        return await getSharedCompatCache().waitInflight(hit?.canonicalId ?? null, serial, 2000);
      } catch {
        return null;
      }
    },
    // 单源裁决旁路：能力闸拦截 / far 路失败时由服务回调（实现见同文件函数；
    // 判定与 peek 取证都收敛在那一个出处，deps 面零内联逻辑）
    requestFileFallback: (serial, reason) => requestFileFallback(serial, reason),
    async readCallState(serial: string): Promise<CallState> {
      return parseCallStateMax(await dumpTelephony(serial));
    },
    /** 去电 dialing（已拨未通）——把起录从 OFFHOOK 提前到拨号瞬间 */
    async readDialingState(serial: string): Promise<boolean> {
      return parseDialingActive(await dumpTelephony(serial));
    },
    /** 双卡/呼叫等待：同一份 dump 里数出各态数量，不额外发 adb 命令 */
    async readCallCounts(serial: string): Promise<CallCounts> {
      return parseCallCounts(await dumpTelephony(serial));
    },
    /**
     * 等某一路真的开始产字节。用于：
     *  1) 错开两路启动（同刻并发 spawn 实测会有一条 Server connection failed）；
     *  2) 识别“进程活着但零字节”的静默失败（实测 1/5），以便重试。
     */
    async waitProducing(session, outPath: string, timeoutMs: number): Promise<boolean> {
      // 2026-12-03 #93：scrcpy 早退后旧实现仍等满 9s 才重试。纯逻辑见 produceWait：
      // 文件达标即成功；文件未产出且子进程已死 ⇒ 立即失败，让 startLeg 马上重试。
      return waitProducingOrExit(session, outPath, timeoutMs, {
        exists: (p) => fs.existsSync(p),
        size: (p) => fs.statSync(p).size,
        isAlive: (pid) => isChildAlive(pid),
        now: () => Date.now(),
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      }, MIN_MEANINGFUL_BYTES);
    },
    deviceInfo(serial: string) {
      return {
        name: host.deviceName ? host.deviceName(serial) : getDeviceDisplayName(serial),
        ownNumber: ownNumberCache.get(serial) ?? null,
        // SIM 槽位与 subId 的映射在不同 ROM 上不一致，误判会把同一人的通话拆成两条
        // 线索 → 宁可留空，UI 显示「未知」。
        simSlot: null,
      };
    },
    resolveExe(cfg: CallAudioSettings): ScrcpyResolution {
      return resolveScrcpy({
        configuredPath: cfg.scrcpyPath,
        resourcesPath: process.resourcesPath,
        appRoot: app.getAppPath(),
        exists: (p) => fs.existsSync(p),
      });
    },
    startCapture: (input) => startCapture(input),
    stopCapture: (session, opts) => stopCapture(session, opts),
    fs: {
      readFile: (p) => fs.readFileSync(p),
      writeFile: (p, buf) => {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, buf);
      },
      exists: (p) => fs.existsSync(p),
      size: (p) => {
        try {
          return fs.statSync(p).size;
        } catch {
          return 0;
        }
      },
      rm: (p) => {
        try {
          fs.rmSync(p, { force: true });
        } catch {
          /* 交给调用方计数 */
        }
      },
      mkdir: (p) => fs.mkdirSync(p, { recursive: true }),
      rename: (from, to) => fs.renameSync(from, to),
      // D7-5 采集会话日志（任务 I 起**保持 fd**，不再每事件 appendFileSync）：
      // open 惰性发生在首次事件，writeSync 返回即已交 OS——collector 早死也留得下。
      // 抛错由 sessionLog 写入器吞并计数，采集主链路不感知（旁路记账纪律）；
      // 句柄由 finalize 的 finally / 一次性写入点自行 close，绝不泄漏。
      openAppend: (p) => fs.openSync(p, 'a'),
      writeAppend: (fd, text) => fs.writeSync(fd, text),
      closeAppend: (fd) => fs.closeSync(fd),
    },
    sha256: (buf: Buffer) => crypto.createHash('sha256').update(buf).digest('hex'),
    db: {
      insertCapturing: (input) => insertCapturing(input),
      // 端口签名是 Record<string, unknown>，DB 层要 FinalizeInput：由服务内部构造，字段集固定
      finalizeRecording: (id, patch) => finalizeRecording(id, patch as FinalizeInput),
      getCallRecording: (id) => getCallRecording(id),
      markAbortedOnBoot: () => markAbortedOnBoot(),
      listAbortedForRepair: () => listAbortedForRepair(),
      findCallIdNear: (args) => findCallIdNear(args),
      linkedCallIds: (exceptRowId) => linkedCallIds(exceptRowId),
      getCallSnapshot: (callId) => getCallSnapshot(callId),
      listUnlinkedForDevice: (serial, limit) => listUnlinkedForDevice(serial, limit),
      clearCallLink: (id) => clearCallLink(id),
      patchRecordingNumber: (id, number) => patchRecordingNumber(id, number),
      renameRecording: (id, paths, integrity) => renameRecording(id, paths, integrity),
      purgeExpiredRaw: () => purgeExpiredRaw(),
    },
    asr,
    now: () => Date.now(),
    setTimer: (ms, run) => {
      const t = setTimeout(() => {
        t.unref?.();
        run();
      }, ms);
      return () => clearTimeout(t);
    },
    log: (msg) => console.log(`[CallAudio] ${msg}`),
    emit: (ev) => sendToAll('call-recording-event', ev),
    /* pollMs 故意不覆写：让 callAudioService 的默认 250ms 真正生效
       （评审 P1-6：此前这里显式传 500，把服务默认值与文档承诺全部抵消） */
  };
}

/** 单例：主进程只持一个 service（内部按 serial 分设备，多手机互不串号） */
export function getCallAudio(host: HostAdapters = {}): CallAudioService {
  if (service) return service;
  // 纪要队列先建：ASR 端口的 enqueueSummary 闭包引用它
  summaryQueue = buildSummaryQueue0();
  queue = buildAsrQueue();
  service = new CallAudioService(buildDeps(host, queue));
  return service;
}

/** 启动：先做 ASR 供应商存量回填，再「遗留 ASR 恢复 + 未封存录音修头 + 过期原始件清理」 */
export async function bootCallAudio(host: HostAdapters = {}): Promise<StartResult> {
  // D-ASR 裁决 4 + 修复轮形状嗅探（幂等）：无 asrProvider 时，旧 asrApiKey 命中豆包
  // UUID 形状 ⇒ doubao 并迁移键值；非空未命中 ⇒ mimo；空 ⇒ doubao。
  // 必须先于队列实例化：泵一旦被 start 就用生效设置做门禁判定。
  const backfilled = backfillAsrProvider();
  if (backfilled) {
    console.log(`[CallAudio] 存量 ASR 供应商回填：asrProvider=${backfilled}`);
    if (backfilled === 'mimo') {
      // best-effort 嗅探的兜底提示：形状没命中不代表 key 来源没错（非常规形态的
      // 火山 key 理论上存在），把纠偏路径显式告诉用户，而不是让他对着 401 猜。
      console.log('[ASR] 回填按 MiMo Key 处理：若该 Key 实为火山语音（豆包）服务 Key，请在设置中把供应商切换为豆包并将 Key 填入豆包字段');
    }
  }
  getCallAudio(host);   // 确保两个队列已实例化
  summaryQueue?.start();
  const r = await service?.boot();
  return r as StartResult;
}

/** 退出：先置位 ASR 停机信号 → 停轮询与队列并封存所有在录 → 收掉投影窗口 → 兜底杀子进程 */
export async function shutdownCallAudio(): Promise<{ activeFinalized: number; killed: number }> {
  // 停机信号必须先于逐设备封存循环置位（修复轮 Tom D3）：封存循环逐台 await，
  // 若按旧序（service.shutdown 尾部才 asr.stop()），豆包轮询里正在长 sleep 的
  // 任务要到全部封存完才看得见信号。queue.stop() 是幂等闩，service 内部再调一次无害。
  queue?.stop();
  let activeFinalized = 0;
  if (service) {
    activeFinalized = service.getState().active.length;
    await service.shutdown();
  }
  // 纪要队列先停（不接受新任务）
  summaryQueue?.stop();
  // 投影窗口是本工具开的 ⇒ 退出前必须自己收干净（只能按 PID+scid，不得按名字杀）
  if (mirror) await mirror.shutdown();
  const killed = killAllLiveChildren();
  return { activeFinalized, killed };
}

/** 设备接入时缓存本机号码（失败不影响录音，只影响 UI 显示） */
export function primeOwnNumber(serial: string, host: HostAdapters): void {
  if (!host.ownNumber) return;
  void host
    .ownNumber(serial)
    .then((n) => ownNumberCache.set(serial, n || null))
    .catch(() => ownNumberCache.set(serial, null));
}

/* ============================ IPC 用的薄封装 ============================ */

export interface CallAudioStateView {
  enabled: boolean;
  unavailable: string | null;
  devices: string[];
  active: ReturnType<CallAudioService['getState']>['active'];
  asrProcessingId: number | null;
  gating: { allowed: boolean; reason: string };
  settings: CallAudioSettingsView;
  /** 当前生效的录音根目录（UI 要告诉用户文件落在哪） */
  root: string;
  /** 投影模式（单实例镜像）当前状态；UI 靠它渲染按钮/状态牌，不另开 IPC 轮询 */
  mirror: MirrorState;
  /**
   * ⑩-0A（R4）：每设备录音开关回显，**键 = canonicalId**（与首页设备行同维）。
   * 值 = R1 生效读法（每设备键 ?? 旧全局键 ?? false）；覆盖 registry 里全部已知设备
   * （未监测设备的开关也须可见其保存值——UI 禁用态是 R3 的事）。
   */
  deviceEnabled: Record<string, boolean>;
  /**
   * P1 设备自适应：每设备录音档案回显，**键 = canonicalId**（与 deviceEnabled 同维同形）。
   * 有意差异：不铺全设备表——只回**已落库**的档案（校准/手动设定过才有键）；
   * 无键 = 未校准 = 采集走全局兜底（UI 徽标据此区分形态，resolveCaptureConfig 的
   * provenance 语义在渲染层同函数重算，口径不分叉）。
   */
  deviceProfiles: Record<string, DeviceRecordingProfile>;
}

export function callAudioState(host: HostAdapters = {}): CallAudioStateView {
  const svc = getCallAudio(host);
  const cfg = loadSettingsResolved();
  return {
    ...svc.getState(),
    deviceEnabled: readDeviceRecordingEnabledMap(listDevices().map((d) => d.canonical_id)),
    deviceProfiles: readDeviceProfileMap(),
    settings: toSettingsView(cfg),
    root: cfg.dir,
    mirror: getMirror(host).status(),
  };
}

/**
 * ⑩-0A（R4/R5）：每设备录音开关的编排口（main.js 把 canonicalId 解析成 active serial 后进来）。
 * 持久化按 canonicalId（KV 单键写），运行态按 serial（仅当有 active 通道）——两个维度各自落位：
 *  - 无 active 通道（未监测/离线）：只落 KV，设备接入时 trackDevice → seedDeviceEnabled 承接；
 *  - 无 canonicalId（legacy 裸 serial 且 registry 查无）：只改运行态，持久无从挂键（返回值如实标 persisted:false）。
 */
export async function callAudioSetDeviceEnabled(
  canonicalId: string | null,
  serial: string | null,
  enabled: boolean,
  host: HostAdapters = {},
): Promise<{ ok: boolean; error: string | null; persisted: boolean; polling: boolean }> {
  let persisted = false;
  try {
    if (canonicalId) {
      writeDeviceRecordingEnabled(canonicalId, enabled);
      persisted = true;
    }
    if (serial) {
      const r = await getCallAudio(host).setDeviceEnabled(serial, enabled);
      return { ok: true, error: null, persisted, polling: r.polling };
    }
    return { ok: true, error: null, persisted, polling: false };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), persisted, polling: false };
  }
}

/* ---------- P1 设备自适应 · 设备录音档案 IPC 薄封装 ---------- */

/**
 * 单档案读（canonicalId 进、回显出）。无键/脏形状 = null（调用方按「未校准走全局」呈现）。
 * 参数归一：非字符串/纯空白 ⇒ 视为非法入参回 ok:false（读面「查无此设备档案」仍走正常 null 分支，
 * 与「canonicalId 都不给」区分开——后者是调用方 bug，信封如实说）。
 */
export function callAudioGetDeviceProfile(canonicalId: unknown): { ok: boolean; error: string | null; profile: DeviceRecordingProfile | null } {
  if (typeof canonicalId !== 'string' || !canonicalId.trim()) {
    return { ok: false, error: 'canonicalId 不能为空', profile: null };
  }
  try {
    return { ok: true, error: null, profile: readDeviceProfile(canonicalId.trim()) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), profile: null };
  }
}

/**
 * 单档案写（整对象单键写，⑩-0A enabled 族同纪律）。
 * 写侧门禁 = normalizeDeviceProfile（与读侧回落共用**同一纯函数**，判定零分叉）：
 * 未知版本/缺 canonicalId/源不在白名单/confidence 非法 ⇒ 拒存 `{ok:false}`、**失败路径零触库**
 * （同 writeCallAudioSettingsGuarded 的先例形态）。成功回显**归一后的落库形**——调用方后续
 * 以此为准，不假设「写进去的和存下来的」同形（归一会剥掉未知字段/脏 probe）。
 */
export function callAudioSetDeviceProfile(input: unknown): { ok: boolean; error: string | null; profile: DeviceRecordingProfile | null } {
  const normalized = normalizeDeviceProfile(input);
  if (!normalized) {
    return { ok: false, error: '档案形状不合法：需要 version=1、非空 canonicalId、白名单内的 audioSource、合法 confidence', profile: null };
  }
  try {
    const saved = writeDeviceProfile(normalized);
    return saved
      ? { ok: true, error: null, profile: normalized }
      : { ok: false, error: '档案未能落库', profile: null };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), profile: null };
  }
}

/** 全列读（UI 概览/审计面；脏行由 KV 层逐条丢弃不连坐，见 listDeviceProfiles） */
export function callAudioListDeviceProfiles(): { ok: boolean; error: string | null; profiles: DeviceRecordingProfile[] } {
  try {
    return { ok: true, error: null, profiles: listDeviceProfiles() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), profiles: [] };
  }
}

/* ---------- P3 设备自适应 · 探针 / 校准会话 / arm 暂停 IPC 薄封装 ---------- */

/**
 * 校准会话单例（与录音服务同生命周期）。它把探针原语 + 打分纯函数 + 建档纯函数**编排**起来，
 * 自己不产测量、不产判定、不落库（落库走 {@link callAudioFinishCalibration} → normalize 闸）。
 */
let calibration: CalibrationService | null = null;

/** adbShell 绑定某 serial → deviceProbe 的 RunAdb（{ok, output}，命令失败/超时 ok:false） */
function makeProbeRunAdb(serial: string): (args: string[], timeoutSec?: number) => Promise<{ ok: boolean; output: string }> {
  return async (args, timeoutSec) => {
    const { code, stdout } = await adbShell(serial, args, (timeoutSec ?? 6) * 1000);
    return { ok: code === 0, output: stdout };
  };
}

/** scrcpy --version 探测（用当前设置的解析结果；解析不到 exe = null，advisory 不阻断） */
function probeScrcpyVersionCurrent(): Promise<string | null> {
  const cfg = loadSettingsResolved();
  const res = resolveScrcpy({
    configuredPath: cfg.scrcpyPath,
    resourcesPath: process.resourcesPath,
    appRoot: app.getAppPath(),
    exists: (p) => fs.existsSync(p),
  });
  if (!res.exe) return Promise.resolve(null);
  return probeScrcpyVersion(res.exe);
}

function getCalibration(host: HostAdapters = {}): CalibrationService {
  if (!calibration) {
    calibration = new CalibrationService({
      capture: { testCapture: (a) => getCallAudio(host).testCapture(a) },
      makeRunAdb: (serial) => makeProbeRunAdb(serial),
      runScrcpyVersion: () => probeScrcpyVersionCurrent(),
      // 逐源间隔用 unref 定时器：校准期间不得独自吊住事件循环（采集/关机优先）
      sleep: (ms) => new Promise<void>((r) => {
        const t = setTimeout(() => r(), ms);
        t.unref?.();
      }),
      nowIso: () => new Date().toISOString(),
      log: (m) => console.log(`[Calibration] ${m}`),
    });
  }
  return calibration;
}

/** 校验 {canonicalId, serial} 双非空串（探针按 serial 跑、会话按 canonicalId 存，两个都得有） */
function readCalibTarget(input: unknown): { canonicalId: string; serial: string } | null {
  if (!input || typeof input !== 'object') return null;
  const o = input as Record<string, unknown>;
  const canonicalId = typeof o.canonicalId === 'string' ? o.canonicalId.trim() : '';
  const serial = typeof o.serial === 'string' ? o.serial.trim() : '';
  if (!canonicalId || !serial) return null;
  return { canonicalId, serial };
}

/** 暂停/恢复某设备自动 arm（校准期专用；内存态，经 CallAudioService.pausedSerials） */
export function callAudioPauseArm(serial: unknown): { ok: boolean; error: string | null } {
  if (typeof serial !== 'string' || !serial.trim()) return { ok: false, error: 'serial 不能为空' };
  try {
    getCallAudio().pauseArm(serial.trim());
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export function callAudioResumeArm(serial: unknown): { ok: boolean; error: string | null } {
  if (typeof serial !== 'string' || !serial.trim()) return { ok: false, error: 'serial 不能为空' };
  try {
    getCallAudio().resumeArm(serial.trim());
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * 静态探针（阶段 1，无通话）。**总是重开会话**（重校准＝从头来，清掉上一轮残留证据），
 * 再跑静态。返回 StaticProbeResult。
 */
export async function callAudioRunStaticProbe(
  input: unknown,
  host: HostAdapters = {},
): Promise<{ ok: boolean; error: string | null; result: StaticProbeResult | null }> {
  const t = readCalibTarget(input);
  if (!t) return { ok: false, error: 'canonicalId 与 serial 均不能为空', result: null };
  try {
    const svc = getCalibration(host);
    svc.startCalibration(t.canonicalId, t.serial);
    const result = await svc.runStaticPhase(t.canonicalId);
    return { ok: true, error: null, result };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), result: null };
  }
}

/** 干跑单源探针（阶段 2，向导逐源点，串行由上层节奏保证）。会话缺省自动补开。 */
export async function callAudioRunDryRunProbe(
  input: { canonicalId?: string; serial?: string; source?: string },
  host: HostAdapters = {},
): Promise<{ ok: boolean; error: string | null; result: DryRunProbeResult | null }> {
  const t = readCalibTarget(input);
  if (!t) return { ok: false, error: 'canonicalId 与 serial 均不能为空', result: null };
  if (!isAudioSource(input.source)) return { ok: false, error: `未知采集源：${String(input.source)}`, result: null };
  try {
    const svc = getCalibration(host);
    if (!svc.get(t.canonicalId)) svc.startCalibration(t.canonicalId, t.serial);
    const [result] = await svc.runDryRunPhase(t.canonicalId, [input.source as AudioSource]);
    return { ok: true, error: null, result: result ?? null };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), result: null };
  }
}

/** 真通话单源探针（阶段 3，用户拨 IVR 后逐源串行）。会话缺省自动补开。 */
export async function callAudioRunCallProbe(
  input: { canonicalId?: string; serial?: string; source?: string },
  host: HostAdapters = {},
): Promise<{ ok: boolean; error: string | null; result: CallProbeResult | null }> {
  const t = readCalibTarget(input);
  if (!t) return { ok: false, error: 'canonicalId 与 serial 均不能为空', result: null };
  if (!isAudioSource(input.source)) return { ok: false, error: `未知采集源：${String(input.source)}`, result: null };
  try {
    const svc = getCalibration(host);
    if (!svc.get(t.canonicalId)) svc.startCalibration(t.canonicalId, t.serial);
    const [result] = await svc.runCallPhase(t.canonicalId, [input.source as AudioSource]);
    return { ok: true, error: null, result: result ?? null };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), result: null };
  }
}

/**
 * 收口并落库（阶段 5 保存）：finishCalibration 产档案 → normalize 闸（与手动写侧同一函数）
 * → writeDeviceProfile 单键写。用户改选走 chosen（confidence 落 manual）；未改选 = calibrated。
 * 落库失败零污染（与 callAudioSetDeviceProfile 同纪律）。
 */
export function callAudioFinishCalibration(
  input: { canonicalId?: string; chosen?: { audioSource?: string; micFallback?: boolean } },
  host: HostAdapters = {},
): { ok: boolean; error: string | null; profile: DeviceRecordingProfile | null } {
  const canonicalId = typeof input?.canonicalId === 'string' ? input.canonicalId.trim() : '';
  if (!canonicalId) return { ok: false, error: 'canonicalId 不能为空', profile: null };
  try {
    const svc = getCalibration(host);
    const rawChosen = input?.chosen;
    const chosen =
      rawChosen && typeof rawChosen.audioSource === 'string'
        ? { audioSource: rawChosen.audioSource as AudioSource, micFallback: rawChosen.micFallback === true }
        : undefined;
    const built = svc.finishCalibration(canonicalId, chosen);
    const normalized = normalizeDeviceProfile(built);
    if (!normalized) return { ok: false, error: '档案形状不合法（源/置信度/证据未过归一闸）', profile: null };
    const saved = writeDeviceProfile(normalized);
    // 会话使命完成即清（arm 暂停由向导的 resumeArm 独立解除，二者不同闸，互不牵连）
    svc.cancelCalibration(canonicalId);
    return saved
      ? { ok: true, error: null, profile: normalized }
      : { ok: false, error: '档案未能落库', profile: null };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e), profile: null };
  }
}

/** 取消校准：只丢会话（内存），不动已落库档案，也不替向导解 arm（向导 close 路径自己 resumeArm） */
export function callAudioCancelCalibration(
  input: { canonicalId?: string },
  host: HostAdapters = {},
): { ok: boolean; error: string | null } {
  const canonicalId = typeof input?.canonicalId === 'string' ? input.canonicalId.trim() : '';
  if (!canonicalId) return { ok: false, error: 'canonicalId 不能为空' };
  try {
    getCalibration(host).cancelCalibration(canonicalId);
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 开/换投影窗口（单实例：同设备幂等、异设备先收旧的） */
export function callAudioMirrorStart(serial: string, host: HostAdapters = {}): Promise<MirrorActionResult> {
  return getMirror(host).start(serial);
}

/** 收掉本工具开的投影窗口（没开过就是空操作） */
export function callAudioMirrorStop(): Promise<MirrorActionResult> {
  if (!mirror) return Promise.resolve({ ok: true, error: null, state: MIRROR_OFF });
  return mirror.stop();
}

/** 镜像状态（不含副作用以外的读；status() 会自纠“窗口已被用户关掉”） */
export function callAudioMirrorState(host: HostAdapters = {}): MirrorState {
  return mirror ? getMirror(host).status() : MIRROR_OFF;
}

/**
 * 设备不再监控：先收掉挂在它上面的投影窗口，再停录音跟踪。
 * 逻辑放在这里而不是 main.js，是为了不让主进程入口继续堆业务（CLAUDE.md 第 5 条）。
 */
export async function callAudioUntrackDevice(serial: string, host: HostAdapters = {}): Promise<void> {
  if (mirror) await mirror.stopFor(serial);
  await getCallAudio(host).untrackDevice(serial);
}

export function callAudioList(opts: Partial<CallRecordingListOptions> = {}) {
  return listCallRecordings(opts as CallRecordingListOptions);
}

/**
 * 取单条 + 可播放性。
 * `playablePath` 是事故级门禁：未 finalize 的 WAV 播放器会「不报错也不发声」，
 * 所以这里宁可不给路径，也不能把半成品交给 <audio>。
 */
export function callAudioGet(id: number) {
  const row = getCallRecording(id);
  if (!row) return { row: null, playable: false, path: null };
  const p = getCallAudio().playablePath(id);
  return { row, playable: p !== null, path: p };
}

/**
 * 录音大文本三列（任务 D：列表已裁剪，全文按需读）。
 *
 * `callAudio:list` 的投影不含 asr_text / asr_dialogue_json / summary_text，
 * 需要全文/分段的调用方（导出、纪要编辑、逐句校对）走这里。
 * 与 `callAudio:get` 的区别：不回整行、不判可播性——它是**文本补读**，
 * 不是详情行的替代品。顺带返回 corrections_json：D7-3A 规定有效转写必须
 * 经 applyCorrections，单给 asr_text 会拿到未校订文本。
 */
export function callAudioGetAsrText(id: number) {
  try {
    return { ok: true as const, row: getCallRecordingAsrText(id) };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false as const, error: msg, row: null };
  }
}

export function callAudioConfirm(
  id: number,
  input: {
    keep: boolean;
    caseId?: number | null;
    asrText?: string | null;
    note?: string | null;
    /** 校对旁路 JSON（形状权威 = dialogue.ts parseCorrections；null/未提供=不动存量） */
    correctionsJson?: string | null;
  },
): { ok: boolean; error: string | null } {
  try {
    confirmCallRecording(id, {
      keep: input.keep ? 1 : 0,
      caseId: input.caseId === undefined ? undefined : input.caseId,
      asrText: input.asrText,
      note: input.note,
      correctionsJson: input.correctionsJson,
    });
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export function callAudioAssignCase(id: number, caseId: number | null): { ok: boolean; error: string | null } {
  try {
    assignCase(id, caseId);
    return { ok: true, error: null };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * 手动触发/重试转写（`callAudio:transcribe` 后端）。
 *
 * **M2（2026-11-13）撤销 M1 豁免（评审 P1-3b 的拒绝分支退役）**：
 * `audio_source='miui-builtin'` 导入行已接通 MP3 帧切片转写路径
 * （asrQueue.transcribeOne 按 audio_source 分派，见 M2），手动入口与自动取数窗
 * （pendingAsrIds）两侧语义对齐——**所有行一律入队**，成败由 transcribeOne 如实记账
 * （门禁不过 ⇒ skipped；probeFailed 坏件 ⇒ '音频不可解析或长度为 0'，不谎报）。
 * MIUI_IMPORTED_ASR_NOTE 只剩存量迁移识别键一个出处（M1 的前端禁用文案钉已随转写
 * 解禁退役），此处不再引用。
 * 队列未启动仍回 {ok:false}，与旧 boolean false 包壳等价。
 */
/** 手动转写端口（可注入：单测钉「forceResubmit 的副作用顺序」，生产用默认实现） */
export interface CallAudioTranscribeQueue {
  enqueue(id: number): void;
  enqueueNow(id: number): void;
}

export interface CallAudioTranscribeDeps {
  queue: CallAudioTranscribeQueue | null;
  /** 只读 asr_status（forceResubmit 的 running 拒绝判据） */
  getRow(id: number): { asr_status?: string | null } | null;
  /** 清单行 task_id（生产 = callRecordingService.clearAsrTaskId） */
  clearTaskId(id: number): void;
}

export function callAudioTranscribe(
  id: number,
  opts: { now?: boolean; forceResubmit?: boolean } = {},
  deps: CallAudioTranscribeDeps = {
    queue,
    getRow: (rowId) => getCallRecording(rowId),
    clearTaskId: (rowId) => {
      clearAsrTaskId(rowId);
    },
  },
): { ok: boolean; error?: string } {
  const q = deps.queue;
  if (!q) return { ok: false };
  /*
   * P0-4（2026-11-26）：forceResubmit 是现有 `callAudio:transcribe` 的 opts 扩展
   * （无新 IPC 通道）。语义：
   *  - 行在跑（asr_status='running'）⇒ 拒绝，绝不断一个进行中的任务；
   *  - 其余先清旧 task_id 再入队 ⇒ transcribeOne 走新 submit（仅 legacy/显式确认后使用）；
   *  - 缺省 false 保持「有 task_id 只 query」的既有契约，零行为变更。
   */
  if (opts.forceResubmit) {
    const row = deps.getRow(id);
    if (row?.asr_status === 'running') {
      return { ok: false, error: '转写进行中，不能强制重新提交' };
    }
    deps.clearTaskId(id);
  }
  if (opts.now) q.enqueueNow(id);
  else q.enqueue(id);
  return { ok: true };
}

export function callAudioDelete(id: number) {
  return deleteCallRecording(id);
}

/** R1：人工重跑话单匹配 */
export async function callAudioRelink(id: number) {
  const svc = getCallAudio();
  if (!svc) return { ok: false, error: '通话录音模块未启动' };
  try {
    return await svc.relink(Number(id));
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** R4：手动补号（写回并改名，顺手再跑一次匹配） */
export async function callAudioSetNumber(id: number, number: string) {
  const svc = getCallAudio();
  if (!svc) return { ok: false, error: '通话录音模块未启动' };
  try {
    return await svc.setNumber(Number(id), String(number ?? ''));
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export function callAudioStats() {
  return { stats: statsCallRecordings(), storage: storageStats() };
}

/** 转写导出「无可导出的分句」诚实错误文案单一出处（txt 前置校验与 srt 空产物守卫共用，D7-4A 不新造措辞） */
const NO_EXPORTABLE_TRANSCRIPT_ERROR = '该记录暂无可导出的分句转写';

/**
 * 生成转写并确定性落盘：<主档基名>.转写.txt / .转写.srt（UTF-8 BOM）。
 * 只允许对已封存、未丢弃的记录操作；文件名走 sanitize、重名 _2。
 *
 * D7-4A 加 format 参数（向后兼容：缺省 'txt'＝既有调用零行为变更，产物逐字节不变）：
 *  - 'txt'＝行式卷宗件（表头含 correctionsNote 审计行，既有路径零改动）；
 *  - 'srt'＝字幕件：**SRT 格式无表头概念 ⇒ correctionsNote 仅 txt 有**，
 *    SRT 正文本身＝校订后文本（applyCorrections 保证），内容准确不受影响——
 *    这是格式限制非缺陷。零带时间戳分段 ⇒ 复用既有诚实错误文案、不写空文件。
 *
 * 有效读单点纪律覆盖两格式：txt 与 srt 的出件都必须经 applyCorrections 投影，
 * 修复「改了校对、导出却是原文」的静默分叉（导出侧不存在第二读路径）。
 */
export function callAudioSaveTranscript(id: number, format: TranscriptFormat = 'txt'): { ok: boolean; error: string | null; path?: string } {
  const row = getCallRecording(id);
  if (!row || !row.master_path) return { ok: false, error: '记录不存在或未封存' };
  if (row.keep_decision === 0) return { ok: false, error: '该记录已丢弃' };
  const parsed = parseDialogue(row.asr_dialogue_json);
  if (!parsed) return { ok: false, error: NO_EXPORTABLE_TRANSCRIPT_ERROR };
  // 有效读单点：txt 与 srt 两格式的出件都必须经 applyCorrections，
  // 修复「改了校对、导出却是原文」的静默分叉
  const corrected = applyCorrections(parsed.segments, row.corrections_json);
  const baseName = path.basename(row.master_path, path.extname(row.master_path));
  if (format === 'srt') {
    // 空产物守卫（buildSrtArtifact）：零条带时间戳分段 ⇒ 复用既有诚实错误文案，不写空文件
    const srt = buildSrtArtifact(corrected);
    if (srt === null) return { ok: false, error: NO_EXPORTABLE_TRANSCRIPT_ERROR };
    const outPath = uniquePathLike(path.join(path.dirname(row.master_path), `${baseName}.转写.srt`));
    // BOM+utf8＝与 txt 先例一致（拍板固定：Windows 播放器中文字幕兼容）
    fs.writeFileSync(outPath, `\uFEFF${srt}`, 'utf8');
    return { ok: true, error: null, path: outPath };
  }
  const header: TranscriptHeaderInfo = {
    peerNumber: row.number ?? undefined,
    callStartText: formatClockMs(row.call_start_ms),
    callDurationText: row.captured_sec != null ? `${row.captured_sec.toFixed(0)}秒` : undefined,
    fileName: path.basename(row.master_path),
    fileDurationText: undefined,
    deviceName: row.device_name ?? undefined,
    // 卷宗审计面：有校订才出现这一行（文案出处=dialogue.correctionsAuditNote，零自造）
    correctionsNote: correctionsAuditNote(row.corrections_json) ?? undefined,
    // P0-5：说话人归属诚实提示（旧 JSON 无字段 ⇒ undefined ⇒ 导出文本逐字节不变）
    speakerAttribution: parsed.speakerAttribution,
  };
  const { text } = buildLinedTranscript(corrected, { header });
  const outPath = uniquePathLike(path.join(path.dirname(row.master_path), `${baseName}.转写.txt`));
  fs.writeFileSync(outPath, `\uFEFF${text}`, 'utf8');
  return { ok: true, error: null, path: outPath };
}

/** ms → YYYY-MM-DD HH:mm:ss（本地时区） */
function formatClockMs(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  const datePart = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  const timePart = `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  return `${datePart} ${timePart}`;
}

/** 重名避让：已存在则追加 _2/_3 */
function uniquePathLike(p: string): string {
  if (!fs.existsSync(p)) return p;
  const ext = path.extname(p);
  const stem = p.slice(0, p.length - ext.length);
  for (let i = 2; i < 100; i++) {
    const cand = `${stem}_${i}${ext}`;
    if (!fs.existsSync(cand)) return cand;
  }
  return `${stem}_x${ext}`;
}

/** 失败纪要手动重试（插队） */
export function callAudioRetrySummary(id: number): { ok: boolean; error: string | null } {
  if (!summaryQueue) getCallAudio();
  const row = getCallRecording(id);
  if (!row) return { ok: false, error: '记录不存在' };
  if (row.asr_status !== 'done') return { ok: false, error: '转写尚未完成，无法生成纪要' };
  summaryQueue?.enqueueNow(id);
  return { ok: true, error: null };
}

/**
 * D9-2：按指令二次调整纪要（LLM 校订）——通道 `summary:refine`。
 *
 * 归口在本层而非 `callAudioService`：`summaryQueue` 由 bootstrap 持有、未注入服务
 * （与既有 `callAudioRetrySummary` 同族先例；任务书 §3.1.3 的 `callAudioService.refineSummary`
 * 是示意名）。**信封由队列侧给出**（服务自带 `{ok,error}` ⇒ main.js 注册点零逻辑，
 * 与 `summary:update`/`callAudio:confirm` 同纪律）。
 *
 * 参数归一：`Number(id)`（同侪先例）+ 指令原样透传（口径加工＝服务侧 trim 单点）。
 * 信封**原样透传**（含 `skipped`/`note`，F-1）：前置不满足/请求失败/停机都回
 * `{ok:false, error}`；未配 AI key 回 `{ok:true, skipped:true, note}`（行状态零改动、
 * 旧纪要原样，见 summaryQueue.refineSummary 契约）。
 */
export async function callAudioRefineSummary(
  id: number,
  instruction: string,
): Promise<SummaryRefineResult> {
  try {
    if (!summaryQueue) getCallAudio();
    if (!summaryQueue) return { ok: false, error: '通话录音模块未启动' };
    return await summaryQueue.refineSummary(Number(id), String(instruction ?? ''));
  } catch (e) {
    // 兜底（接线层本身抛错，如 app.getPath 未就绪）：收敛成同一种信封，
    // 绝不让渲染层拿到看不懂的 IPC rejection（main.js 注册点因此保持一行转发、零 try/catch）
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export function callAudioReadSettings(): CallAudioSettingsView {
  return toSettingsView(loadSettingsResolved());
}

/**
 * 写设置。隐私/密钥门禁（架构宪法第 1/4 条 + D-ASR 裁决 3）收口在数据层
 * `writeCallAudioSettingsGuarded`（判定纯函数 `asrProvider.evaluateAsrSettingsGate`）：
 *  1. **生效态**（合并补丁后）开着云端转写 ⇒ 必须有合规确认 + **所选供应商那一把 key**
 *     （二选一、无回退链；只配了另一家的 key 同样拒存），否则拒绝且**失败路径零触库**；
 *     旧实现只看 `patch.asrEnabled===true`，挡不住「开着切换供应商到无 key 一家」/「清空已启用 key」。
 *  2. 返回一律是 masked 视图，明文 key 不穿 IPC、不回显。
 *
 * **wake-on-enable（D-UI 修复轮 T-1，P1）**：写库成功且 merged 态 `summaryEnabled===true`
 *  ⇒ `summaryQueue.wake()`。根因：旧触发点仅 boot start / ASR done / 手动 enqueueNow，
 *  「关了再开」后关闭期滞留的 queued 行永久卡「生成中」且无入口。**采「enabled 即唤醒」形态**
 *  （零先态记账；wake 复用 schedule 单飞通道、空队列至多一次空转、不绕过泵顶 loadEnabled
 *  门禁，重复保存的代价=一次 pendingIds 空读——读码未发现在途 wake 引重复处理的副作用）；
 *  拒绝/失败分支（gate.ok=false）**不唤醒**。summaryQueue 未 boot（null）时跳过即可：
 *  其后 `start()` 自会排程，不存在丢失唤醒窗口。
 */
export function callAudioWriteSettings(
  patch: Partial<CallAudioSettings>,
): { ok: boolean; error: string | null; view: CallAudioSettingsView; clearedTaskIds?: number[] } {
  const before = loadSettingsResolved();
  // 用户把目录清空 = 回到默认目录，不能让空串穿透到落盘层（默认值在本层落地，见 loadSettingsResolved 注）
  const eff: Partial<CallAudioSettings> = { ...patch };
  if (eff.dir !== undefined && !eff.dir.trim()) eff.dir = defaultRecordingRoot();
  const gate = writeCallAudioSettingsGuarded(eff);
  if (!gate.ok) return { ok: false, error: gate.error, view: toSettingsView(before) };
  const after = loadSettingsResolved();
  if (patch.enabled !== undefined) void getCallAudio().setEnabled(after.enabled);
  if (after.summaryEnabled) summaryQueue?.wake();
  // N1（2026-11-18）：ASR 设置变更同样唤醒转写队列——开启转写/配好 key 后，
  // 此前被门禁标 skipped/pending 的行无需重启即可被重取（pendingAsrIds 已含 skipped；
  // 幂等：scheduled 闩挡重复排程，代价至多一次 pendingIds 空读）。门禁未过的行不会
  // 因此转写：泵顶 resolveGating 仍逐行判定。
  queue?.wake();
  // P0-4：语种**实际变化**且写库成功时，guarded 已批量清掉 queued 行的旧 task_id；
  // 同一 IPC 响应把被清行 id 带给设置页（0/1/N 三态 toast；未变语种时字段不出现）。
  return {
    ok: true,
    error: null,
    view: toSettingsView(after),
    ...(gate.clearedTaskIds !== undefined ? { clearedTaskIds: gate.clearedTaskIds } : {}),
  };
}

/**
 * 「打开文件 / 打开所在目录」的路径判定**单一出处**（L-C 评审 P1-1，2026-11-13）。
 *
 * 两种模式的语义本就不同，旧实现却共用一把 playablePath（播放门禁）——MIUI probe 失败行
 * `status='failed'` + master_path 在盘（评审 P1-3 保留的证据件）在 folder 模式也被拒，
 * 前端已把「打开所在目录」对 failed 放宽为可点 ⇒ 点了没反应（可点空操作）。
 *
 *  - file ＝播放语义：仍严格 isPlayable（failed 永不放行，与 appmedia/mediaProtocol
 *    门禁同一出处；措辞与旧逐字节不变）。
 *  - folder ＝证据定位语义：master_path 非空且（isPlayable 或 failed 且未丢弃
 *    keep_decision!==0）⇒ 打开 master_path 的所在目录；证据文件/目录已不在盘 ⇒
 *    结构化拒绝（绝不 openPath 一个不存在的目录）。
 *
 * 安全红线不变：路径只来自 call_recordings 行的 master_path，入参只收整数 id，
 * 不接受任意路径串；mediaProtocol 可播门禁零触碰（failed 仍不可播）。
 */
export type OpenTargetRow = Pick<CallRecordingRow, 'status' | 'keep_decision' | 'master_path'>;
export type OpenTarget = { ok: true; path: string } | { ok: false; error: string };

/** folder 放行判据（单一出处）：有主档路径，且「可播」或「failed 但证据件未丢弃」。
 *  keep_decision=NULL（导入件缺省态）不算丢弃——null !== 0 是刻意的三态语义。 */
export function isFolderOpenable(row: OpenTargetRow): boolean {
  return !!row.master_path && (isPlayable(row) || (row.status === 'failed' && row.keep_decision !== 0));
}

/** 纯路径判定：行 + 模式 + 存在性探针 → 打开目标或拒绝理由。零 IO，表驱动可测。 */
export function resolveOpenTarget(
  row: OpenTargetRow | null,
  mode: 'file' | 'folder',
  exists: (p: string) => boolean,
): OpenTarget {
  if (mode === 'file') {
    // 现状逐字节保持：严格 playablePath 门禁，无存在性检查（旧行为）
    if (!row || !isPlayable(row)) return { ok: false, error: '该录音尚未封存或已丢弃，不可播放' };
    return { ok: true, path: row.master_path as string };
  }
  if (!row) return { ok: false, error: '记录不存在，无证据文件目录' };
  if (!isFolderOpenable(row)) return { ok: false, error: '该录音尚未封存或已丢弃，无证据文件目录' };
  const master = row.master_path as string;
  const dir = path.dirname(master);
  // 「文件/目录不存在」双检：证据件与所在目录都在盘才允许定位，否则给结构化错误
  if (!exists(master) || !exists(dir)) return { ok: false, error: '证据文件目录不存在' };
  return { ok: true, path: dir };
}

/** 可注入端口（信封可测，生产缺省 = 真 DB/fs/shell；测试注假端口钉「拒绝时绝不调 openPath」） */
export interface CallAudioOpenDeps {
  getRow(id: number): OpenTargetRow | null;
  exists(p: string): boolean;
  openPath(p: string): void;
}

const PRODUCTION_OPEN_DEPS: CallAudioOpenDeps = {
  getRow: (id) => getCallRecording(id),
  exists: (p) => fs.existsSync(p),
  openPath: (p) => {
    void shell.openPath(p);
  },
};

/** 打开录音文件/所在目录：只允许打开 DB 登记过且过门禁的路径，防任意路径打开（判定见 resolveOpenTarget） */
export function callAudioOpen(
  id: number,
  mode: 'file' | 'folder',
  deps: CallAudioOpenDeps = PRODUCTION_OPEN_DEPS,
): { ok: boolean; error: string | null } {
  // 参数归一：同侪先例 Number(id)；getRow 只按整数 id 查库，路径永不受入参影响
  const target = resolveOpenTarget(deps.getRow(Number(id)), mode, deps.exists);
  if (!target.ok) return { ok: false, error: target.error };
  deps.openPath(target.path);
  return { ok: true, error: null };
}

export async function callAudioTestCapture(args: { serial: string; seconds?: number; source?: string }) {
  return getCallAudio().testCapture(args);
}

/* ---------- M1 · MIUI 系统录音导入 IPC 薄封装 ---------- */

export interface MiuiScanEnvelope {
  ok: boolean;
  summary?: MiuiScanSummary;
  error?: string;
}

/**
 * 手动立即扫描（`callAudio:miuiScanNow` 后端）。信封约定：
 *  - 正常完成 ⇒ ok:true + summary（单文件级失败在 summary.errors 里如实带出，不改变 ok）；
 *  - 开关关闭 / 设备不可达 / 无目录 ⇒ ok:false + 结构化 error 文案 + summary（**不抛**，
 *    这三种都是「配置/机型现状」而不是程序错误）；
 *  - 编排自身意外 ⇒ ok:false + error，渲染层永远拿不到看不懂的 IPC rejection。
 */
export async function callAudioMiuiScanNow(input: unknown): Promise<MiuiScanEnvelope> {
  const serial = typeof (input as Record<string, unknown> | null)?.serial === 'string'
    ? String((input as Record<string, unknown>).serial).trim()
    : '';
  if (!serial) return { ok: false, error: 'serial 不能为空' };
  try {
    const summary = await getMiuiImport().scan(serial);
    if (summary.disabled) {
      return { ok: false, summary, error: 'MIUI 录音导入开关已关闭（设置项 miuiImportEnabled=false）' };
    }
    if (summary.deviceUnreachable) {
      return { ok: false, summary, error: '设备不可达：手机可能未连接或 ADB 授权已失效' };
    }
    if (summary.dirMissing) {
      return { ok: false, summary, error: '设备端没有 MIUI 通话录音目录（可能未开启自动录音，或该机非 MIUI）' };
    }
    return { ok: true, summary };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * 每设备扫描状态回显 + MIUI 导入总开关当前生效值（`callAudio:miuiImportState` 后端）。
 *  - state 面：纯内存读，零触设备；
 *  - enabled 面（L-C 前置小补丁，2026-11-13）：`readMiuiImportEnabled()` 一次 settings 裸键读——
 *    设置页开关的初始回显必须与 `writeMiuiImportEnabled` 写面**同一读出处**（读面真相，
 *    bootstrap 不另设第二份缓存）。开关读取异常 ⇒ ok:false + error，**不抛**
 *    （与 callAudioMiuiSetEnabled 同信封纪律；扫描行为零触碰）。
 */
export function callAudioMiuiImportState(input: unknown): { ok: boolean; enabled?: boolean; state?: MiuiImportStateView; error?: string } {
  const serial = typeof (input as Record<string, unknown> | null)?.serial === 'string'
    ? String((input as Record<string, unknown>).serial).trim()
    : '';
  if (!serial) return { ok: false, error: 'serial 不能为空' };
  try {
    return { ok: true, enabled: readMiuiImportEnabled(), state: getMiuiImport().stateOf(serial) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * MIUI 导入总开关写入（`callAudio:miuiSetEnabled` 后端；L-C 设置页开关，2026-11-13）。
 * 信封约定（同 miuiScanNow 家族）：参数只收 boolean（非 boolean ⇒ ok:false 不猜）；
 * 成功回显 writeMiuiImportEnabled 的**写后回读值**（读面真相，非写入意图）；
 * 落库异常 ⇒ ok:false + error，**不抛**（设置表瞬时忙不该炸成 IPC rejection）。
 * 热生效零副作用：编排侧 isEnabled 每趟扫描现读（miuiImportService 契约），关开关
 * 只拦**下一次**扫描在途行不回删（与扫描进行中共存安全）。
 */
export function callAudioMiuiSetEnabled(input: unknown): { ok: boolean; enabled?: boolean; error?: string } {
  const enabled = (input as Record<string, unknown> | null)?.enabled;
  if (typeof enabled !== 'boolean') return { ok: false, error: 'enabled 必须是 boolean' };
  try {
    return { ok: true, enabled: writeMiuiImportEnabled(enabled) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * 热路径入口（通话结束 / 设备接入）：排期一趟有界重试扫描计划（N2，2026-11-18）。
 * 旧实现只约单次 2s 扫描——MIUI 落盘晚于该窗口即错过，第一通录音实测要等第二通
 * 挂机才入库；现在改约五档重试（2s/15s/45s/2min/5min，详见 MIUI_SCAN_RETRY_DELAYS_MS），
 * 同 serial 新计划自动撤旧档。同步返回、永不抛——采集事件循环上「约了没约上」
 * 都不该影响通话状态转发。
 */
export function callAudioMiuiScheduleScan(serial: string): void {
  try {
    getMiuiImport().scheduleScanPlan(serial);
  } catch (e) {
    console.log(`[MiuiImport] 排期扫描失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

export type { AsrParsed };
