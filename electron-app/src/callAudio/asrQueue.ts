/**
 * ASR 串行队列（MiMo-V2.5-ASR）。
 *
 * 设计边界：
 *  - **纯函数**（门禁判定、退避计算、分片规划、结果拼装、可中断等待 `napInterruptible`）
 *    与**副作用**（读文件、发请求、写库）严格分开，副作用全部走注入端口，所以单测零网络零设备。
 *  - **三重门禁**：`asrEnabled` + `asrConsentAt` + **所选供应商的 key**（二选一：
 *    mimo→`asrApiKey` / doubao→`asrApiKeyDoubao`，无回退链，解析唯一出处
 *    `asrProvider.resolveAsrKey`）缺一不可，
 *    不满足时标 `skipped` 且**一次请求都不发**（架构宪法①：这是本项目唯一的外发内容通道）。
 *  - 失败时**不写半截文本**：宁可整条重来，也不让"看起来完整其实被截断"的逐字稿
 *    被当成证据（同实测记录 §6 的教训思路：绝不静默呈现不完整的东西）。
 *  - 日志/错误里不得出现 API Key 明文，也不得出现音频内容。
 */
import fs from 'node:fs';
import {
  planAsrChunks,
  sliceWav,
  toMonoWavForAsr,
  wavDurationSec,
  base64Length,
  splitVoicedRuns,
  prepareChannelSource,
  sliceFromSource,
  type ChannelSource,
  readPcm16,
  parseWav,
  splitChannels,
} from './wavUtil';
import {
  DIALOGUE_SPEAKERS,
  dialogueResumeMatches,
  dialogueToText,
  parseDialogue,
  planDialogueLadder,
  segmentBudget,
  segmentKey,
  segmentsToAsrText,
  sumSec,
  type DialogueSegment,
  type DialogueFallbackReason,
  type DialogueTranscript,
  type MergeAttempt,
} from './dialogue';
import {
  DEFAULT_RATE_LIMITS,
  emptyRateWindow,
  estimateTokensPerRequest,
  penaltyForRateLimit,
  rateWindowSummary,
  recordRequest,
  settleTokens,
  tryAcquire,
  type RateWindow,
} from './asrRateLimit';
import {
  buildAsrRequest,
  transcribeChunk,
  DEFAULT_ASR_MODEL,
  DEFAULT_ASR_PROVIDER,
  MIMO_BASE64_LIMIT,
  type AsrParsed,
  type FetchLike,
} from './mimoAsr';
import {
  DOUBAO_CODE,
  buildDoubaoSubmit,
  buildDoubaoQuery,
  submitDoubaoTask,
  queryDoubaoTask,
  speakerAttributionOf,
  utterancesToSegments,
  newTaskId,
} from './doubaoAsr';
import { encodeMp3FromPcm } from './mp3Encode';
import { probeMp3, splitMp3ByDurationDetailed } from './mp3Util';
import { resolveAsrKey } from './asrProvider';
import type { DoubaoQueryOutcome, DoubaoSubmitResult, FetchLike as DoubaoFetchLike, HttpRequestSpec } from './doubaoAsr';
import type { AsrStatus, CallAudioSettings } from '../db/types';
import { applySettingsDefaults, type AsrPatch } from '../db/callRecordingService';
// P0-1/P0-3：语种解析/映射/门禁文案的唯一出处（零依赖纯模块，不构成循环）。
// 本队列只调 resolveAsrRequestPlan，禁止再写第二套三元映射。
import {
  ASR_LANGUAGE_GATE_ERROR,
  ASR_LANGUAGE_INVALID_REASON,
  asrRunKey,
  isAsrLanguageSetting,
  parseAsrLanguageSetting,
  resolveAsrRequestPlan,
  type AsrLanguageResolution,
  type AsrLanguageSetting,
  type AsrProviderId,
  type AsrRequestPlan,
} from './asrLanguage';

/** 最多 3 次尝试（首发 + 2 次重试），退避 2s / 8s / 20s */
export const MAX_ASR_ATTEMPTS = 3;
/** 对话式转写里**单个片段**的尝试次数（Q5=A：失败只重试这一段，不重跑全通） */
export const SEGMENT_MAX_ATTEMPTS = 2;
/** 片段级重试的固定间隔（毫秒）——上游抖动通常是瞬时的 */
export const SEGMENT_RETRY_MS = 1500;
export const BACKOFF_BASE_MS = [2_000, 8_000, 20_000] as const;

export type GatingReason = '' | 'asrDisabled' | 'noConsent' | 'noApiKey';

export interface AsrGating {
  allowed: boolean;
  reason: GatingReason;
}

/**
 * 三重门禁（纯函数）。key 判定 = **所选供应商那一把**（二选一，无任何回退链，
 * 出处 `asrProvider.resolveAsrKey`）：只配了另一家供应商的 key 不放行——
 * 实测三家凭证互不通用（全 401），拿别人的 key 放行只会撞一鼻子鉴权错并浪费额度。
 */
export function resolveGating(raw: Partial<CallAudioSettings> | null | undefined): AsrGating {
  const cfg = applySettingsDefaults(raw ?? {});
  if (!cfg.asrEnabled) return { allowed: false, reason: 'asrDisabled' };
  if (!cfg.asrConsentAt.trim()) return { allowed: false, reason: 'noConsent' };
  if (!resolveAsrKey(cfg)) return { allowed: false, reason: 'noApiKey' };
  return { allowed: true, reason: '' };
}

/**
 * 第 `attemptsUsed` 次尝试失败后应等待的毫秒数。
 * attemptsUsed 从 1 起算；越界钳到最长一档。429 加倍（上游明确提示频率限制）。
 */
export function backoffMs(attemptsUsed: number, opts: { rateLimited?: boolean } = {}): number {
  const idx = Math.max(0, Math.min(BACKOFF_BASE_MS.length - 1, Math.trunc(attemptsUsed) - 1));
  const base = BACKOFF_BASE_MS[idx];
  return opts.rateLimited ? base * 2 : base;
}

/** 是否还值得重试（纯函数）：401/403 与结构异常 retryable=false，直接终态 */
export function shouldRetry(parsed: Pick<AsrParsed, 'retryable'>, attemptsUsed: number): boolean {
  if (attemptsUsed >= MAX_ASR_ATTEMPTS) return false;
  return !!parsed.retryable;
}

/** 429 的识别只依赖 parseAsrResponse 产出的中文提示，不碰响应体 */
export function isRateLimited(error: string | null | undefined): boolean {
  return !!error && /429|频繁|rate.?limit/i.test(error);
}

/** 上游错误文本可能回显请求头/参数，入库前必须把 key 剥掉（实测过这类“反常但真实”的泄露面） */
export function scrubSecret(text: string | null | undefined, key: string): string {
  const t = (text || '').slice(0, 300);
  const k = (key || '').trim();
  if (!k || k.length < 6) return t;
  return t.split(k).join('••••');
}

/** 分片结果拼接：丢空片、按顺序换行，保证与时间轴一致 */
export function joinChunkTexts(texts: Array<string | null | undefined>): string {
  return texts
    .map((t) => (t || '').trim())
    .filter((t) => t.length > 0)
    .join('\n');
}

export interface AsrJobRow {
  id: number;
  master_path: string | null;
  asr_attempts: number | null;
  status: string;
  /**
   * 主档声道数（1/2）。对话式转写的前提，缺失就当 1（退回整片路径）。
   */
  channels?: number | null;
  /**
   * `integrity.coverage`：只有 `stereo-self-peer`（实测两声道分属两人）才走分轨分句。
   * 拿声道数当依据是不够的——旧双路件也是 2 声道，但两轨时间轴没对齐。
   */
  coverage?: string | null;
  /** 两声道各自测到的人声秒数之和（决定段数预算；来自封存时写入的 channelStats） */
  voicedTotalSec?: number;
  /** 每声道实测峰值（全 0 = 数字静音） */
  channelPeaks?: number[];
  /** 上一次的对话结构（断点续传用） */
  asr_dialogue_json?: string | null;
  /** 豆包任务 UUID（重启续查；已存在则只 query 不重提） */
  asr_task_id?: string | null;
  /**
   * 行上记录的**新 submit 语种**（P0-4 审计列 `call_recordings.asr_language`）。
   * 精确 auto/zh/en 才算已知；null/空/历史 wire 串（zh-CN 等）一律按「未记录」处理
   * （保持「有 task_id 只 query」的旧契约，UI 显示未记录）。
   */
  asr_language?: string | null;
  /** 行上记录的供应商（doubao/mimo）；null/未知 = 未记录 */
  asr_provider?: string | null;
  /** 行当前 ASR 状态（loadJob 对账用；running 行不自动重提） */
  asr_status?: string | null;
  /** 行当前 ASR 错误文案（对账后返回更新后的投影；调用方不必回读库） */
  asr_error?: string | null;
  /**
   * 主档来源（db 列 audio_source）。`'miui-builtin'` ＝ MIUI 系统录音导入件
   * （外部单声道 MP3）：M2 分派走 MP3 帧边界切片路径，**不进 WAV 管线、不进分轨对话**；
   * 缺失/null ⇒ scrcpy 采集链（既有语义逐字节不变）。
   */
  audio_source?: string | null;
}

/** `loadJob` 对账目标：当前**有效**语种（parse 后）与当前供应商（applySettingsDefaults 后） */
export interface AsrJobSettingsTarget {
  language: AsrLanguageSetting;
  provider: AsrProviderId;
}

export interface AsrTaskResetPlan {
  /** 清理后的行投影：task_id=null、asr_status='queued'、asr_error=原因 */
  row: AsrJobRow;
  /** 要写进 `asr_error` 的中文原因（调用方 updateAsr 与返回行共用一个字符串） */
  asrError: string;
}

/**
 * 已有 `task_id` 的行与当前设置对账（P0-4，2026-11-26）。
 *
 * **唯一决策出处**：生产调用点只有 `bootstrap.loadJob`（拿到行后、返回给队列前）；
 * 命中后由 loadJob 做两步副作用 `clearAsrTaskId(id)` + `updateAsr(id, {queued, error})`，
 * `transcribeOne` 拿到的已是无任务号的行 ⇒ 自然按新设置 submit，
 * **不保留旧 task_id、不进入 failed 死循环、也不在 pump 里扫全表**。
 *
 * 触发条件（OR）：
 *  - 行上 `asr_language` 是精确 auto|zh|en 且 != 当前有效语种；
 *  - 行上 `asr_provider` 是 doubao|mimo 且 != 当前供应商。
 *
 * 刻意不触发（保持旧契约）：
 *  - 无 task_id（没东西可清）；
 *  - `asr_status='running'`（不自动重提正在跑的任务；遗留 running 由 requeueStale 处理）；
 *  - 语种为 null/空/历史 wire 串（zh-CN 等）且供应商相同/未记录 ⇒ 继续「有 task_id 只 query」。
 */
export function planAsrTaskResetForSettingsChange(
  row: AsrJobRow,
  current: AsrJobSettingsTarget,
): AsrTaskResetPlan | null {
  const taskId = (row.asr_task_id ?? '').trim();
  if (!taskId) return null;
  if (row.asr_status === 'running') return null;

  const recordedLanguage: AsrLanguageSetting | null = isAsrLanguageSetting(row.asr_language)
    ? row.asr_language
    : null;
  const languageChanged = recordedLanguage !== null && recordedLanguage !== current.language;

  const recordedProvider: AsrProviderId | null =
    row.asr_provider === 'doubao' || row.asr_provider === 'mimo' ? row.asr_provider : null;
  const providerChanged = recordedProvider !== null && recordedProvider !== current.provider;

  if (!languageChanged && !providerChanged) return null;

  const asrError = languageChanged
    ? `语种已变更（原：${recordedLanguage}，当前：${current.language}）；旧任务号已清除，将按新语种重新提交`
    : `供应商已变更（原：${recordedProvider}，当前：${current.provider}）；旧任务号已清除，将按当前设置重新提交`;
  return {
    row: { ...row, asr_task_id: null, asr_status: 'queued', asr_error: asrError },
    asrError,
  };
}

export type AsrPhase =
  | 'start'
  /** 限流窗口在等（RPM/TPM），error 带原因；前端可显示“限流等待中” */
  | 'rate-limited'
  | 'gating-skipped'
  | 'chunk-start'
  | 'chunk-done'
  | 'done'
  | 'failed'
  | 'retry-scheduled';

export interface AsrProgressEvent {
  type: 'asr-progress';
  id: number;
  phase: AsrPhase;
  chunkIndex?: number;
  chunkCount?: number;
  error?: string;
}

/** 副作用端口：单测里全部替换成假实现 */
/** 注入的等待：单测用假时钟，不真 sleep */
export type SleepFn = (ms: number) => Promise<void>;

export interface AsrPorts {
  /**
   * 生效设置。P0-2/P0-3：可选 `asrLanguageRaw` = settings 表里的**原始** asrLanguage 串
   * （可能非法，如 `zh-CN`）；队列据此区分 valid/default/invalid。缺失时回落到
   * 已解析的 `asrLanguage`（生产装配 bootstrap.loadSettingsResolved 会带出原始串）。
   */
  loadSettings(): Partial<CallAudioSettings> & { asrLanguageRaw?: string };
  /**
   * ASR 完成后触发纪要队列。**唯一调用点在队列泵**（`pump` 里 `out.ok` 之后，
   * D-SUM 裁决 2：两 provider 分发一处，禁止在 transcribeOne 各 done 分支再各写一遍）。
   */
  enqueueSummary?(id: number): void;
  /** 等待（限流窗口与片段重试用）。未提供 = 不等待（单测里通常不需要限流） */
  sleep?(ms: number): Promise<void>;
  /**
   * 读主档。**允许返回 Promise**（D8-0）：主档可达 ~99MB，同步 `readFileSync` 实测在
   * 用户数据盘上要 3.0–3.4s 连续占住主进程 event loop（同为"假死"段），故生产装配走
   * `fs.promises.readFile`。既有单测注入同步 Buffer 仍然合法（`await` 非 Promise 即取原值），
   * 所以本口是「同步/异步双收」的并集签名，不是双出处的两套实现。
   */
  readMasterWav(path: string): Buffer | Promise<Buffer>;
  request(spec: ReturnType<typeof buildAsrRequest>): Promise<AsrParsed>;
  /**
   * 豆包 submit/query 网络端口（与 `request` 同纪律：单测注入假实现，零网络）。
   * 未提供 = 走 doubaoAsr 的默认薄壳（仅生产装配允许）。
   */
  submitDoubao?(spec: HttpRequestSpec): Promise<DoubaoSubmitResult>;
  queryDoubao?(spec: HttpRequestSpec): Promise<DoubaoQueryOutcome>;
  /**
   * 队列停机信号（每设备状态机既有机制 `AsrQueue.stop()` 的 shutdown 标志，
   * 由队列注入，不新造全局标志）：豆包 30 分钟轮询循环**每轮**检查，置位即退出
   * 且把录音留在可重试态（task_id 已落库 ⇒ 重启只续查不重提）。
   */
  shutdownRequested?(): boolean;
  updateAsr(id: number, patch: AsrPatch): void;
  now(): number;
  log(msg: string): void;
  onEvent(ev: AsrProgressEvent): void;
}

export interface TranscribeOutcome {
  ok: boolean;
  text: string;
  error: string | null;
  chunks: number;
  seconds: number;
  tokens: number;
  attemptsUsed: number;
  /** 下次重试时间（未安排则为 null） */
  nextRetryMs: number | null;
  /**
   * 非致命提示（P0-3）：如豆包 invalid 语种按 auto 提交时回传 `invalidLanguageSetting`，
   * 供上层 UI 提示；不改变成功/失败语义。
   */
  warning?: string;
}

/**
 * 转写一条录音（可能多片，片内串行）。
 * 不抛异常：一切失败都归一成 outcome + 已落库的 asr_* 状态。
 */
/**
 * 转写一条录音。`rate` 由调用方（AsrQueue）持有并复用：滑窗必须是**跨任务**的，
 * 每条录音新建一个窗口等于没有限流（一批排队的行会把 RPM 同时打满）。
 * 不传则退化为不等待（单测与旧调用点）。
 */
export async function transcribeOne(
  row: AsrJobRow,
  ports: AsrPorts,
  rate?: RateGate,
): Promise<TranscribeOutcome> {
  // 原始设置只读一次：cfg 是解析后的有效态；asrLanguageRaw 保留 KV 原串（P0-3）。
  const rawSettings = ports.loadSettings();
  const cfg = applySettingsDefaults(rawSettings);
  /** 本次实际使用的 key = 所选供应商那一把（脱敏与发送共用同一个解析结果，防两处口径分叉） */
  const asrKey = resolveAsrKey(cfg);
  /** 上游/文件系统错误文本入库前统一脱敏 */
  const safe = (s: string | null | undefined) => scrubSecret(s, asrKey);
  const base: Omit<TranscribeOutcome, 'ok' | 'text' | 'error' | 'chunks'> = {
    seconds: 0,
    tokens: 0,
    attemptsUsed: Math.max(0, row.asr_attempts ?? 0),
    nextRetryMs: null,
  };
  const finish = (
    ok: boolean,
    text: string,
    error: string | null,
    chunks: number,
    extra: Partial<TranscribeOutcome> = {},
  ): TranscribeOutcome => ({
    ok,
    text,
    error,
    chunks,
    ...base,
    ...extra,
  });

  // Q6=A：全段在噪声地板以下（数字静音）不送云端——那只会花一次额度换回上游
  // 在静音上编出来的几个字（真机见过：peak=0 的 65 秒件被标成「转写完成」）。
  const noVoice = shouldSkipAsrForNoVoice(row);
  if (noVoice) {
    ports.updateAsr(row.id, {
      asr_status: 'skipped',
      asr_error: noVoice,
      asr_dialogue_json: JSON.stringify(monoMarker({ reason: 'no-voice-skip' })),
    });
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'gating-skipped', error: noVoice });
    return finish(false, '', noVoice, 0);
  }

  const gating = resolveGating(cfg);
  if (!gating.allowed) {
    ports.updateAsr(row.id, { asr_status: 'skipped', asr_error: `门禁未通过：${gating.reason}` });
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'gating-skipped', error: gating.reason });
    return finish(false, '', `门禁未通过：${gating.reason}`, 0);
  }

  /* ---- 语种解析（P0-3：在无语音/门禁之后、任何文件读取/外发之前） ----
   * 原始 KV 串优先（invalid 由 status 区分；豆包按 auto 提交，MiMo 零请求）；
   * 缺失时回落到已解析值。映射唯一出处 = asrLanguage.resolveAsrRequestPlan。 */
  const langSetting = parseAsrLanguageSetting(
    typeof rawSettings.asrLanguageRaw === 'string'
      ? rawSettings.asrLanguageRaw
      : rawSettings.asrLanguage,
  );
  const provider: AsrProviderId = cfg.asrProvider === 'mimo' ? 'mimo' : 'doubao';
  const langPlan = resolveAsrRequestPlan(provider, langSetting, {
    speakerInfo: cfg.asrSpeakerInfo,
    ddc: cfg.asrEnableDdc,
  });
  if (!langPlan.supported) {
    // MiMo invalid：队列零请求（连主档都不读），错误串与设置写入共用同一机器码。
    ports.updateAsr(row.id, { asr_status: 'skipped', asr_error: ASR_LANGUAGE_GATE_ERROR });
    ports.onEvent({
      type: 'asr-progress',
      id: row.id,
      phase: 'gating-skipped',
      error: ASR_LANGUAGE_INVALID_REASON,
    });
    return finish(false, '', ASR_LANGUAGE_GATE_ERROR, 0);
  }

  if (!row.master_path) {
    const msg = '主档路径为空';
    ports.updateAsr(row.id, { asr_status: 'failed', asr_error: msg });
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'failed', error: msg });
    return finish(false, '', msg, 0);
  }

  let buf: Buffer;
  try {
    // await 双收：同步 Buffer（既有假端口）与异步读（生产装配，D8-0）同一行；Promise 拒绝
    // 也落在同一个 catch 里，错误文案与状态与旧同步抛错逐字一致
    buf = await ports.readMasterWav(row.master_path);
  } catch (e) {
    // 文件不在了：不重试（重试也不会自己出现），但也不静默——留下明确错误
    const msg = safe(`主档读取失败：${e instanceof Error ? e.message : String(e)}`);
    ports.updateAsr(row.id, { asr_status: 'failed', asr_error: msg });
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'failed', error: msg });
    return finish(false, '', msg, 0);
  }

  // **M2 分派（老机型兼容）**：MIUI 导入件的主档是设备端系统录音的原生单声道 MP3，
  // 时长/切片必须按 MP3 帧头走（wavDurationSec 对 MP3 恒 0——正是 M1 时代必败的根因）。
  // 放在三重门禁与主档路径检查**之后**：门禁/路径语义与既有链路完全一致；
  // 放 provider 分发与 WAV 声道解析**之前**：单声道外部件不进分轨/对话式路径。
  if (row.audio_source === 'miui-builtin') {
    return await transcribeMiuiMp3(
      row, ports, cfg, buf, asrKey, safe, base, finish, langSetting, langPlan,
    );
  }

  const duration = wavDurationSec(buf);
  if (duration <= 0) {
    const msg = '音频不可解析或长度为 0';
    ports.updateAsr(row.id, { asr_status: 'failed', asr_error: msg });
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'failed', error: msg });
    return finish(false, '', msg, 0);
  }

  // 供应商分发：豆包录音文件识别（默认）走独立的 submit→query 异步路径。
  if (cfg.asrProvider !== 'mimo') {
    return await transcribeDoubao(row, ports, cfg, buf, duration, asrKey, langSetting);
  }

  /**
   * 路径选择：**能分人就分轨分句**（对话式转写），否则整片单声道转写。
   * 前提硬条件：主档是 2 声道且 `integrity.coverage === 'stereo-self-peer'`
   * （实测两声道确实分属两个说话人）——旧双路件也是 2 声道但时间轴没对齐，
   * 拿它做气泡会造出"谁在何时说了什么"的假话，所以不能只看声道数。
   * 降级原因会写进 asr_dialogue_json（UI 必须能回答“为什么这条不是气泡”）。
   */
  let chData: { left: Int16Array; right: Int16Array; rate: number } | null = null;
  try {
    const info = parseWav(buf);
    if (info.channels >= 2) {
      const parts = splitChannels(info, readPcm16(buf, info));
      chData = { left: parts[0], right: parts[1], rate: info.sampleRate };
    }
  } catch {
    chData = null;
  }
  const decision = chData
    ? planDialogueLadder({
        stereoSeparable: row.coverage === 'stereo-self-peer',
        enabled: cfg.asrDialogue,
        voicedTotalSec: row.voicedTotalSec ?? 0,
        cut: (attempt: MergeAttempt) => ({
          left: splitVoicedRuns(chData.left, chData.rate, { mergeGapSec: attempt.mergeGapSec, minSec: attempt.minSec }),
          right: splitVoicedRuns(chData.right, chData.rate, { mergeGapSec: attempt.mergeGapSec, minSec: attempt.minSec }),
        }),
      })
    : planDialogueLadder({ stereoSeparable: false, enabled: cfg.asrDialogue, voicedTotalSec: 0, cut: () => ({ left: [], right: [] }) });
  if (decision.mode === 'dialogue' && chData && decision.attempt) {
    return await transcribeDialogue(
      ports, row, cfg, buf, decision.items,
      {
        mergeLabel: decision.attempt.label,
        budget: decision.budget ?? segmentBudget(row.voicedTotalSec ?? 0),
        audioSec: decision.audioSec ?? 0,
        voicedTotalSec: row.voicedTotalSec ?? 0,
      },
      safe, base, finish, rate ?? makeRateGate(ports, { rpm: cfg.asrRpm, tpm: cfg.asrTpm }),
      asrKey,
      langPlan,
    );
  }

  const plans = planAsrChunks(duration, cfg.asrMaxSec);
  return await transcribeMonoChunks({
    row, ports, cfg, apiKey: asrKey, safe, base, finish,
    languagePlan: langPlan,
    count: plans.length,
    format: 'wav',
    marker: monoMarker(decision),
    getPiece: (i) => ({
      // 先切片再混单声道：立体声主档（L=我方/R=对方）直传会使 base64 翻倍，
      // 180s@16k 立体声≈15.4MB，直接超出接口 10MB 硬上限。
      buf: toMonoWavForAsr(sliceWav(buf, plans[i].startSec, plans[i].endSec)),
      sec: plans[i].endSec - plans[i].startSec,
    }),
  });
}

/* ==================== MiMo 整片单声道公共循环（WAV 与 MIUI MP3 单源，M2） ==================== */

interface MonoChunkArgs {
  row: AsrJobRow;
  ports: AsrPorts;
  cfg: CallAudioSettings;
  /** 门禁已放行的 MiMo key（resolveAsrKey 结果；与豆包路径同法穿透，取键唯一出处） */
  apiKey: string;
  /** 已解析的 MiMo 请求计划（supported 入口已判定；MiMo wire == value） */
  languagePlan: AsrRequestPlan;
  safe: (s: string | null | undefined) => string;
  base: Omit<TranscribeOutcome, 'ok' | 'text' | 'error' | 'chunks'>;
  finish: (
    ok: boolean,
    text: string,
    error: string | null,
    chunks: number,
    extra?: Partial<TranscribeOutcome>,
  ) => TranscribeOutcome;
  /** 片数（asr_chunks 与 start/done 事件 chunkCount 同源） */
  count: number;
  format: 'wav' | 'mp3';
  /** running 与 done 两处写的 mono 标记（WAV 路径＝阶梯降级决策；MP3 路径＝miui-external-mp3） */
  marker: DialogueTranscript;
  /** 取第 i 片的原始字节与时长（秒）。内部抛错 ⇒ 归一为该分片不可重试失败（旧路径语义逐字一致） */
  getPiece(i: number): { buf: Buffer; sec: number };
}

/**
 * MiMo 整片路径的**唯一循环体**（M1 时代的 transcribeOne 尾部逐行收编，事件序 /
 * updateAsr 字段 / 退避记账与改前逐字节一致；M2 的 MIUI MP3 分片走同一函数，
 * 失败/重试语义天然与既有 ASR 一致，不存在第二套）。
 */
async function transcribeMonoChunks(a: MonoChunkArgs): Promise<TranscribeOutcome> {
  const { row, ports, cfg, apiKey, languagePlan, safe, base, finish, count, format, marker, getPiece } = a;
  ports.updateAsr(row.id, {
    asr_status: 'running',
    asr_requested_at: ports.now(),
    asr_error: null,
    asr_provider: DEFAULT_ASR_PROVIDER,
    asr_model: cfg.asrModel || DEFAULT_ASR_MODEL,
    // P0-3 审计：新请求写有效逻辑值（MiMo 只会到这里，invalid 已在入口 skip）
    asr_language: languagePlan.value,
    asr_chunks: count,
    // 重新转写先清掉旧的对话结构：否则界面上会拿着上一版的分段配新一版文本
    asr_dialogue_json: JSON.stringify(marker),
  });
  ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'start', chunkCount: count });

  const texts: string[] = [];
  const chunkSeconds: number[] = [];
  let seconds = 0;
  let tokens = 0;

  for (let i = 0; i < count; i++) {
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'chunk-start', chunkIndex: i, chunkCount: count });
    let parsed: AsrParsed;
    let pieceSec = 0;
    try {
      const piece = getPiece(i);
      pieceSec = piece.sec;
      if (base64Length(piece.buf.length) > MIMO_BASE64_LIMIT) {
        throw new Error(`分片 ${i + 1} 超出 base64 上限，需调小 asrMaxSec`);
      }
      const spec = buildAsrRequest({
        base: cfg.asrBase,
        // 用门禁放行的那把（resolveAsrKey 结果，修复轮 Tom D4）：不在此自行取键
        apiKey,
        model: cfg.asrModel,
        wavBase64: piece.buf.toString('base64'),
        format,
        // MiMo wire == 有效值（auto/zh/en）；mapper 唯一出处仍是 asrLanguage 的 plan
        language: languagePlan.value,
      });
      parsed = await ports.request(spec);
    } catch (e) {
      // buildAsrRequest 的配置错误（缺 key / 超限）不该重试轰炸
      parsed = { ok: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 200), retryable: false };
    }

    if (!parsed.ok) {
      const attemptsUsed = base.attemptsUsed + 1;
      const errText = safe(parsed.error || '未知错误');
      const retry = shouldRetry(parsed, attemptsUsed);
      const nextRetryMs = retry ? ports.now() + backoffMs(attemptsUsed, { rateLimited: isRateLimited(errText) }) : null;
      ports.updateAsr(row.id, {
        asr_status: retry ? 'queued' : ('failed' as AsrStatus),
        asr_error: errText,
        asr_attempts: attemptsUsed,
        asr_next_retry_ms: nextRetryMs,
        integrity: { chunkSeconds },
      });
      ports.onEvent(
        retry
          ? { type: 'asr-progress', id: row.id, phase: 'retry-scheduled', chunkIndex: i, error: errText }
          : { type: 'asr-progress', id: row.id, phase: 'failed', chunkIndex: i, error: errText },
      );
      return finish(false, '', errText, i + 1, { attemptsUsed, nextRetryMs, seconds, tokens });
    }

    texts.push(parsed.text || '');
    chunkSeconds.push(Math.round(pieceSec * 10) / 10);
    if (typeof parsed.seconds === 'number') seconds += parsed.seconds;
    if (typeof parsed.tokens === 'number') tokens += parsed.tokens;
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'chunk-done', chunkIndex: i, chunkCount: count });
  }

  const text = joinChunkTexts(texts);
  ports.updateAsr(row.id, {
    asr_status: 'done',
    asr_text: text,
    asr_error: null,
    asr_chunks: count,
    // 整片路径完成时也要留下“为什么不是对话”的标记（含阶梯试过哪些阈值），
    // UI 与事后读库都得能回答“为什么这条不是气泡”。
    asr_dialogue_json: JSON.stringify(marker),
    asr_attempts: base.attemptsUsed + 1,
    asr_next_retry_ms: null,
    asr_completed_at: ports.now(),
    asr_seconds: Math.round(seconds * 10) / 10,
    asr_tokens: tokens,
    integrity: { chunkSeconds },
  });
  ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'done', chunkCount: count });
  return finish(true, text, null, count, { seconds, tokens, attemptsUsed: base.attemptsUsed + 1 });
}

/**
 * MIUI 外部 MP3 路径的 mono 标记（M2）。
 * ⚠ 前提声明：MIUI 自动录音是**单声道系统录音**（真机取证 §10.1），容器层无法分离
 * 说话人——mono 是事实，不是降级。`'miui-external-mp3'` 尚未进 dialogue.ts 的
 * DialogueFallbackReason 联合（该文件不在本卡清单，单写纪律）⇒ 此处**单点 cast**，
 * 运行期形状与 monoMarker 完全同构；后续卫生卡把该 reason 与 dialogueFallbackText
 * 专属文案并入（现阶段落 default 句，不算谎：确实未走分轨路径）。
 */
function miuiMonoMarker(): DialogueTranscript {
  return {
    mode: 'mono',
    reason: 'miui-external-mp3' as DialogueFallbackReason,
    segments: [],
  };
}

/**
 * MIUI 导入件（外部单声道 MP3）转写入口（M2）。
 *  - 时长判据＝probeMp3 完整帧累加（与切片共用 mp3Util 单源）；数不出帧 ⇒ 与 WAV
 *    路径逐字同文案的终态失败；
 *  - MiMo：按 cfg.asrMaxSec 沿 **MP3 帧边界**切片逐片送（format:'mp3'，零解码零再编码），
 *    base64 上限校验与 mono 标记进公共循环；
 *  - 豆包：整份 MP3 直传（audioOverride），不再 parseWav/encodeMp3FromPcm——
 *    submit/query/幂等/重试/停机逻辑与 WAV 路径同一函数体逐字节复用；
 *  - 纪要触发不在这里（D-SUM 裁决 2：done→纪要唯一出口在队列泵）。
 */
async function transcribeMiuiMp3(
  row: AsrJobRow,
  ports: AsrPorts,
  cfg: CallAudioSettings,
  buf: Buffer,
  apiKey: string,
  safe: (s: string | null | undefined) => string,
  base: Omit<TranscribeOutcome, 'ok' | 'text' | 'error' | 'chunks'>,
  finish: (
    ok: boolean,
    text: string,
    error: string | null,
    chunks: number,
    extra?: Partial<TranscribeOutcome>,
  ) => TranscribeOutcome,
  /** 语种解析结果（原始 KV→有效值；豆包 invalid 按 auto、MiMo invalid 入口已 skip） */
  langSetting: AsrLanguageResolution,
  /** MiMo 请求计划（MIUI 分支只用 MiMo 时读；豆包分支传 langSetting 重新按声道解析） */
  langPlan: AsrRequestPlan,
): Promise<TranscribeOutcome> {
  const probe = probeMp3(buf);
  const duration = probe?.durationSec ?? 0;
  if (duration <= 0) {
    // 与 WAV 路径同文案（诚实优先：判据不同、口径同一）
    const msg = '音频不可解析或长度为 0';
    ports.updateAsr(row.id, { asr_status: 'failed', asr_error: msg });
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'failed', error: msg });
    return finish(false, '', msg, 0);
  }
  if (cfg.asrProvider !== 'mimo') {
    return await transcribeDoubao(row, ports, cfg, buf, duration, apiKey, langSetting, {
      dataB64: buf.toString('base64'),
      format: 'mp3',
      channels: 1,
    });
  }
  const slices = splitMp3ByDurationDetailed(buf, cfg.asrMaxSec);
  return await transcribeMonoChunks({
    row, ports, cfg, apiKey, safe, base, finish,
    languagePlan: langPlan,
    count: slices.length,
    format: 'mp3',
    marker: miuiMonoMarker(),
    getPiece: (i) => ({ buf: slices[i].data, sec: slices[i].durationSec }),
  });
}

/**
 * 整片路径写进 asr_dialogue_json 的降级标记：除原因外还带阶梯每一档切出多少段，
 * 否则一句「退回整片」在用户眼里就是又一次没有依据的结论。
 */
function monoMarker(d: {
  reason: DialogueFallbackReason | '';
  tried?: Array<{ label: string; segments: number; budget: number }>;
  budget?: number;
}): DialogueTranscript {
  return {
    mode: 'mono',
    reason: d.reason || '',
    segments: [],
    mergeLabel: d.tried?.length ? d.tried.map((x) => `${x.label}→${x.segments}段`).join(' | ') : undefined,
    budget: d.budget,
  };
}

/** 轮询等待的可中断切片粒度（修复轮 Tom D3）：stop() 置位后 **≤1 tick 内退出** */
export const ASR_POLL_TICK_MS = 500;

/**
 * 可中断等待（纯函数，表驱动可测）：把 `totalMs` 的长睡眠按 `tickMs` 分片，
 * 每片 sleep 后查一次 `stopped()`。返回 true = 停机命中（调用方走 exitOnStop 路径），
 * false = 睡满正常返回。旧写法一次 await 30s 裸 sleep，停机信号最长要等整轮才可见。
 */
export async function napInterruptible(
  totalMs: number,
  sleep: (ms: number) => Promise<void>,
  stopped: () => boolean,
  tickMs: number = ASR_POLL_TICK_MS,
): Promise<boolean> {
  const tick = Math.max(1, Math.floor(tickMs));
  let waited = 0;
  while (waited < totalMs) {
    const slice = Math.min(tick, totalMs - waited);
    await sleep(slice);
    waited += slice;
    if (stopped()) return true;
  }
  return false;
}

/* ==================== 豆包录音文件识别（submit→query） ==================== */

/**
 * 豆包标准版转写。与 MiMo 路径的根本区别：**音频整段提交一次，
 * 句级/字级时间戳由大模型在完整音频上产出**，不依赖本地能量切片，
 * 因此不会把句中停顿误切成两段。任务 UUID **submit 成功后才落** asr_task_id
 * （幂等契约，见 submit 段注）；重启后凭它只 query 不重提。
 *
 * 默认提交 MP3（体积 ≈ PCM 5%，几乎所有通话「一通一任务」）；
 * MP3 编码失败则回退 WAV（base64 较大，超大文件后续走分片）。
 *
 * M2 重构：本函数只剩「准备容器 → 委托 runDoubaoSubmitQuery」两步；
 * submit/query/幂等/退避/停机/终态清理逻辑收进后者**唯一一份**，
 * WAV 链（现编容器）与 MIUI 链（audioOverride 原始 MP3 直传）共用同一实现体——
 * 两条链的行为差异被压缩到容器准备一处，其余逐字节同源。
 */
async function transcribeDoubao(
  row: AsrJobRow,
  ports: AsrPorts,
  cfg: CallAudioSettings,
  buf: Buffer,
  duration: number,
  /** 门禁已放行的豆包 key（resolveAsrKey 的结果；此处不再自行取键，杜绝第二出处） */
  apiKey: string,
  /** 语种解析结果（原始 KV→有效值）；plan 在拿到真实声道数后由 runDoubaoSubmitQuery 生成 */
  langSetting: AsrLanguageResolution,
  /**
   * M2：MIUI 外部 MP3 的容器参数（原始字节 base64、format:'mp3'、channel:1）。
   * 传入即**跳过 parseWav/encodeMp3FromPcm**（对 MP3 跑 WAV 解析正是 M1 必败根因）；
   * 不传 = WAV 采集链，编码/回退行为逐字节不变。
   */
  audioOverride?: DoubaoAudio,
): Promise<TranscribeOutcome> {
  const audio = audioOverride ?? await prepareDoubaoAudio(ports, buf);
  return await runDoubaoSubmitQuery(row, ports, cfg, audio, duration, apiKey, langSetting);
}

/** 豆包请求的音频容器参数（M2 公共化的接缝：WAV 编码产物 / MIUI 原始 MP3 都归一到这一个形状） */
interface DoubaoAudio {
  /** 音频 base64（无 data: 前缀） */
  dataB64: string;
  format: 'wav' | 'mp3';
  /** 主档声道数（2 ⇒ submit channel=2 且按 channel 口径映射说话人；其余按 cluster） */
  channels: number;
}

/** WAV 主档 → 豆包容器：优先 MP3 编码，失败回退 WAV（回退仍需 parseWav 拿声道数；
 *  解析抛错向上传由队列捕获——旧语义原样）。 */
async function prepareDoubaoAudio(ports: AsrPorts, buf: Buffer): Promise<DoubaoAudio> {
  try {
    const info = parseWav(buf);
    const pcm = readPcm16(buf, info);
    // 默认码率：立体声 48/单声道 24（kbps=总码率）。
    // 必须 await：编码器内部按块让出 event loop（D8-0 假死修复），漏 await 就退回同步阻塞
    const mp3Buf = await encodeMp3FromPcm({ channels: info.channels, sampleRate: info.sampleRate, samples: pcm });
    return { dataB64: mp3Buf.toString('base64'), format: 'mp3', channels: info.channels };
  } catch (e) {
    ports.log(`豆包路径 MP3 编码失败，回退 WAV：${e instanceof Error ? e.message : String(e)}`);
    const info = parseWav(buf);   // 回退路径仍需声道信息；若解析失败会向上抛出由队列捕获
    return { dataB64: buf.toString('base64'), format: 'wav', channels: info.channels };
  }
}

/**
 * 豆包 submit→query 全生命周期（**唯一实现体**）：幂等 task_id、三终态清号、
 * 自适应轮询、可中断停机、数据面身份红线（cluster 不翻译成人）全部原样收编自 M2 前
 * 的 transcribeDoubao，两链共用，禁止再复制第二份。
 */
async function runDoubaoSubmitQuery(
  row: AsrJobRow,
  ports: AsrPorts,
  cfg: CallAudioSettings,
  audio: DoubaoAudio,
  duration: number,
  /** 门禁已放行的豆包 key（resolveAsrKey 的结果；此处不再自行取键，杜绝第二出处） */
  apiKey: string,
  /** 语种解析结果（原始 KV→有效值）；invalid 按 auto 提交 */
  langSetting: AsrLanguageResolution,
): Promise<TranscribeOutcome> {
  const safe = (s: string | null | undefined) => scrubSecret(s, apiKey);
  // P0-3：请求计划唯一出处。真实声道数在这里才确定（MIUI 链恒 1；WAV 链来自主档）。
  const plan = resolveAsrRequestPlan('doubao', langSetting, {
    channel: audio.channels === 2 ? 2 : 1,
    speakerInfo: cfg.asrSpeakerInfo,
    ddc: cfg.asrEnableDdc,
  });
  /** invalid 不阻断（按 auto 提交），但提示随结果回传，不能静默丢 */
  const langWarning = plan.status === 'invalid' ? ASR_LANGUAGE_INVALID_REASON : undefined;
  const base: Omit<TranscribeOutcome, 'ok' | 'text' | 'error' | 'chunks'> = {
    seconds: 0, tokens: 0,
    attemptsUsed: Math.max(0, row.asr_attempts ?? 0), nextRetryMs: null,
  };
  const finish = (ok: boolean, text: string, error: string | null, chunks: number,
    extra: Partial<TranscribeOutcome> = {}): TranscribeOutcome =>
    ({
      ok, text, error, chunks, ...base,
      ...(langWarning ? { warning: langWarning } : {}),
      ...extra,
    });

  if (!apiKey) {
    // 理论不可达（resolveGating 已挡）；保留为纵深防御：宁可 skipped 也不发无 key 请求
    ports.updateAsr(row.id, { asr_status: 'skipped', asr_error: '门禁未通过：noApiKey' });
    return finish(false, '', '门禁未通过：noApiKey', 0);
  }

  /* ---- submit ----
   * **幂等契约（D-ASR 裁决 5）：task_id 只在发送成功后落库。**
   * 旧实现在 submit 前就写 asr_task_id ⇒ 一次瞬时网络错就让该行带着一个服务端
   * 根本不存在的 UUID，此后所有重试都走「只 query 不重提」分支 → 永不可恢复。
   * 失败侧口径与 MiMo 重试一致（同一 backoffMs/MAX_ASR_ATTEMPTS 出处）：
   * attempts+1 + asr_next_retry_ms，并显式清 task_id（防御存量坏行）。 */
  const existingTaskId = (row.asr_task_id ?? '').trim();
  ports.updateAsr(row.id, {
    asr_status: 'running', asr_error: null,
    asr_provider: 'doubao', asr_model: 'volc.seedasr.auc',
    asr_chunks: 1, asr_requested_at: ports.now(),
    // P0-3 审计：新 submit 写逻辑值 auto/zh/en；已有 task_id 的 query 续查**不覆盖**行上原值
    ...(existingTaskId ? {} : { asr_language: plan.value }),
  });
  let taskId = existingTaskId;
  if (!taskId) {
    taskId = newTaskId();
    const spec = buildDoubaoSubmit({
      apiKey, taskId, data: audio.dataB64, format: audio.format,
      channel: (audio.channels === 2 ? 2 : 1) as 1 | 2,
      plan,
      req: { punc: cfg.asrEnablePunc, itn: cfg.asrEnableItn },
    });
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'start', chunkCount: 1 });
    const sub = await (ports.submitDoubao?.(spec) ?? submitDoubaoTask(spec));
    if (sub.code !== DOUBAO_CODE.ok) {
      const msg = safe(`提交失败（${sub.code}）：${sub.message}`);
      // 550*＝网关/瞬时；空 code＝网络异常/缺 fetch（submitDoubaoTask 已归一）。
      // 其余（45000010 鉴权、45000151 格式等参数类）重试也不会好 → 终态。
      // （旧写法在此前的 `!== '45000010'` 是与后半个正则互斥的死条件，已删。）
      const retryable = /^550|^$/.test(sub.code);
      const attemptsUsed = base.attemptsUsed + 1;
      const retry = shouldRetry({ retryable }, attemptsUsed);
      const nextRetryMs = retry ? ports.now() + backoffMs(attemptsUsed, { rateLimited: isRateLimited(sub.message) }) : null;
      ports.updateAsr(row.id, {
        asr_status: retry ? 'queued' : 'failed',
        asr_error: msg,
        asr_attempts: attemptsUsed,
        asr_next_retry_ms: nextRetryMs,
        asr_task_id: null,
      });
      ports.onEvent({ type: 'asr-progress', id: row.id, phase: retry ? 'retry-scheduled' : 'failed', error: msg });
      return finish(false, '', msg, 0, { attemptsUsed, nextRetryMs });
    }
    // 发送成功才落 UUID：此后任何中断都可靠它「只 query 不重提」续查
    ports.updateAsr(row.id, { asr_task_id: taskId });
  }

  /* ---- query：自适应轮询（2→3→5→8→10s；排队 15→30s；软期限10min降60s；硬30min） ----
   * 停机响应（D-ASR 裁决 6 + 修复轮 Tom D3）：等待按 500ms tick 分片查停机信号——
   * `AsrQueue.stop()` 置位后 **≤1 tick（≤500ms）内退出**（旧写法一次 await 30s 裸
   * sleep，信号最长要等整轮才可见）；退出时录音回到 queued 可重试态且 **task_id 保留**
   * （重启后只续查、不重提、不重复计费）。 */
  const querySpec = buildDoubaoQuery(apiKey, taskId);
  const stopped = () => !!ports.shutdownRequested?.();
  const nap = (ms: number): Promise<void> =>
    ports.sleep ? ports.sleep(ms) : new Promise<void>((r) => setTimeout(r, ms));
  const exitOnStop = (): TranscribeOutcome => {
    const stopMsg = '应用退出：轮询已中断（任务仍在服务端；task_id 已保留，重启后只续查不重提）';
    ports.updateAsr(row.id, { asr_status: 'queued', asr_error: stopMsg, asr_next_retry_ms: null });
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'retry-scheduled', error: stopMsg });
    return finish(false, '', stopMsg, 0);
  };
  const t0 = ports.now();
  let delay = 2000;
  while (ports.now() - t0 < 30 * 60_000) {
    if (stopped()) return exitOnStop();
    if (await napInterruptible(delay, nap, stopped)) return exitOnStop();
    const q = await (ports.queryDoubao?.(querySpec) ?? queryDoubaoTask(querySpec));
    if (q.phase === 'processing' || q.phase === 'queued') {
      // 未终态才查停机（修复轮 Tom D6）：query 刚花钱拿到的**终态结果绝不丢弃**——
      // done/silent/failed 一律先落库再原样返回；停机由「本轮返回 + 泵不再继续」生效。
      if (stopped()) return exitOnStop();
      ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'chunk-start', chunkIndex: 0, chunkCount: 1 });
      delay = q.phase === 'queued'
        ? (delay >= 15_000 ? 30_000 : 15_000)
        : (ports.now() - t0 > 10 * 60_000 ? 60_000 : Math.min(10_000, Math.round(delay * 1.6)));
      continue;
    }
    if (q.phase === 'silent') {
      const msg = '豆包判定为静音音频，没有检测到人声';
      // 终态清 task_id（修复轮 Tom D2 裁决，三终态统一「query 终态=清」）：
      // 「重新转写」必须重新提交音频——静音判定随参数/音频变化，追着旧任务
      // 只会让按钮说谎；多花一次提交费是按钮契约统一的代价。
      ports.updateAsr(row.id, { asr_status: 'skipped', asr_error: msg, asr_task_id: null });
      ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'gating-skipped', error: msg });
      return finish(false, '', msg, 0);
    }
    if (q.phase === 'failed') {
      const msg = safe(q.message);
      const retry = q.retryable;
      // 退避重试（queued）保留 task_id：任务还在服务端生命周期里，续查不重提；
      // **终态失败清 task_id**：手动再转写应重新提交音频，而不是永远追着一个死任务
      // （也顺带治愈旧 bug 留下的“从未提交成功的假 task_id”行——清一次即自愈）。
      // 有意**不记 asr_attempts**（修复轮 Tom D5）：query 侧无重提、无计费风险
      // （服务端任务已有定论，续查免费），与 MiMo 路径 MAX_ASR_ATTEMPTS 的
      // 记账不对称是**有意设计**，不是漏账——勿"顺手补齐"。
      ports.updateAsr(row.id, {
        asr_status: retry ? 'queued' : 'failed',
        asr_error: msg,
        ...(retry ? {} : { asr_task_id: null }),
      });
      ports.onEvent({ type: 'asr-progress', id: row.id, phase: retry ? 'retry-scheduled' : 'failed', error: msg });
      return finish(false, '', msg, 0);
    }

    /* done：映射 → 落库。
     * **数据面身份红线（D-ASR 裁决 7）**：cluster 模式下 `additions.speaker` 只是聚类号，
     * ch 0/1 仅是展示槽位（首现序），**不得**被翻译成「我方/对方」——rawSpeaker 原样随
     * 句落库，身份呈现（「说话人N（身份待确认）」）归 UI 层（D-UI 卡）。 */
    const isStereo = audio.channels === 2;
    // P0-5 时序红线：统计必须在 utterancesToSegments 回填占位 '1' **之前**
    // （回填后统计会把「服务端没给 speaker」误报成 full，诚实退化失效）。
    const speakerTally = isStereo ? null : speakerAttributionOf(q.utterances);
    const segments = utterancesToSegments(q.utterances, isStereo ? 'channel' : 'cluster');
    const t: DialogueTranscript = {
      mode: 'dialogue', provider: 'doubao', resourceId: 'volc.seedasr.auc',
      speakers: { self: DIALOGUE_SPEAKERS.self, peer: DIALOGUE_SPEAKERS.peer },
      segments, requests: 1, partial: false, audioSec: duration,
      // 单声道才写归属元数据：not-requested = 语种/开关没请求（不是请求失败）；
      // 请求了则如实记 full/partial/none 与实际聚类人数。双声道不写（身份由 channel_id 承载）。
      ...(speakerTally
        ? {
            speakerAttribution: plan.speakerInfoEffective
              ? speakerTally.attribution
              : ('not-requested' as const),
            ...(plan.speakerInfoEffective ? { speakerCount: speakerTally.speakerCount } : {}),
          }
        : {}),
    };
    // asr_text 投影单点（D7-3A 修复轮 Y-F 收编）：channel→我方/对方、cluster→说话人N
    // 的分支判定唯一在 dialogue.segmentsToAsrText（按段自身 rawSpeaker，非 isStereo），
    // 本行输出与旧三元逐字等价（cluster 恒有 rawSpeaker、channel 恒无，取证见其 JSDoc）。
    const asrText = segmentsToAsrText(segments);
    // 落库同时清 task_id（修复轮 Tom D2 裁决，三终态统一）：done 后行上留一个
    // 已完结任务号毫无意义，且「改参数重新转写」必须重新 submit 拿新结果，
    // 否则续查旧任务 = 按钮说谎。
    ports.updateAsr(row.id, {
      asr_status: 'done', asr_text: asrText,
      asr_dialogue_json: JSON.stringify(t), asr_error: null,
      asr_chunks: 1, asr_completed_at: ports.now(), asr_task_id: null,
    });
    // 纪要触发不在这里：done→纪要的唯一出口在队列泵（D-SUM 裁决 2）
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'done', chunkIndex: 0, chunkCount: 1 });
    return finish(true, asrText, null, 1);
  }
  // 超硬期限是 query 侧**唯一保留 task_id 的终态**（James 裁定保留）：服务端可能
  // 仍在处理，重启后「只续查不重提」是设计路径——清号反而逼用户重付一次提交费。
  const msg = '超过 30 分钟硬期限（任务仍在服务端处理；task_id 已保留，可稍后重试）';
  ports.updateAsr(row.id, { asr_status: 'failed', asr_error: msg });
  return finish(false, '', msg, 0);
}

/**
 * 分轨分句转写：每声道按发声片段切，逐片段送 ASR，时间坐标 = 切片位置。
 *
 * 为什么要这么贵：MiMo 只回文本不回时间戳，“按说话时序左右分开”必须靠切片得到坐标。
 * 因此片段数已在 `planDialogue` 里卡上限（DIALOGUE_MAX_SEGMENTS），超了整条退回单声道。
 * 失败语义与整片路径一致：任一片不可重试失败 ⇒ 整条终态失败，**不写半截对话**。
 */
async function transcribeDialogue(
  ports: AsrPorts,
  row: AsrJobRow,
  cfg: ReturnType<typeof applySettingsDefaults>,
  buf: Buffer,
  items: Array<{ ch: 0 | 1; startSec: number; endSec: number }>,
  meta: { mergeLabel: string; budget: number; audioSec: number; voicedTotalSec: number },
  safe: (s: string | null | undefined) => string,
  base: { seconds: number; tokens: number; attemptsUsed: number; nextRetryMs: number | null },
  finish: (
    ok: boolean,
    text: string,
    error: string | null,
    chunks: number,
    extra?: Partial<TranscribeOutcome>,
  ) => TranscribeOutcome,
  rate: RateGate,
  /** 门禁已放行的 MiMo key（resolveAsrKey 结果；与 transcribeDoubao 同法穿透，
   *  不再自行取 cfg——取键唯一出处，修复轮 Tom D4） */
  apiKey: string,
  /** 已解析的 MiMo 请求计划（supported 入口已判定；MiMo wire == value） */
  languagePlan: AsrRequestPlan,
): Promise<TranscribeOutcome> {
  /**
   * 断点续传（用户 09-15 拍板 Q5=A）：已成功的片段先落库，重跑时**只补没成功的**，
   * 不重送全通 —— 已花出去的额度不能白费。键是 `ch@起-止`（阈值变了键就变，
   * 那正是我们要的：换了切法就等于换了一份工作，不该复用旧文本）。
   *
   * P0-4（2026-11-26）：段键之上再加一层**缓存身份** `runKey`（provider+有效语种+
   * model+format）。旧 JSON 无 runKey（升级前存量）或身份不同（改语种/模型）⇒
   * 旧片段一律不复用、全量重发——跨语种复用会让「文本是谁说的/是哪国语种」自相矛盾。
   * 判定唯一出处 = dialogue.dialogueResumeMatches，勿在此自写比较。
   */
  const runKey = asrRunKey('mimo', languagePlan, cfg.asrModel, 'wav');
  const previous = parseDialogue(row.asr_dialogue_json);
  const done = new Map<string, DialogueSegment>();
  if (dialogueResumeMatches(previous, runKey)) {
    for (const s of previous.segments) {
      done.set(segmentKey(s.ch, s.startSec, s.endSec), s);
    }
  }
  const pending = items.filter((it) => !done.has(segmentKey(it.ch, it.startSec, it.endSec)));

  ports.updateAsr(row.id, {
    asr_status: 'running',
    asr_requested_at: ports.now(),
    asr_error: null,
    asr_provider: DEFAULT_ASR_PROVIDER,
    asr_model: cfg.asrModel || DEFAULT_ASR_MODEL,
    // P0-3 审计：新请求写有效逻辑值（MiMo invalid 已在入口 skip，绝不落脏串）
    asr_language: languagePlan.value,
    asr_chunks: items.length,
  });
  ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'start', chunkCount: items.length });

  let seconds = 0;
  let tokens = 0;
  let droppedEmpty = 0;
  let failedAt: number | null = null;
  let failedErr = '';

  const snapshot = (partial: boolean): DialogueTranscript => {
    const segs = items
      .map((it) => done.get(segmentKey(it.ch, it.startSec, it.endSec)))
      .filter((s): s is DialogueSegment => !!s);
    const t: DialogueTranscript = {
      mode: 'dialogue',
      speakers: { self: DIALOGUE_SPEAKERS.self, peer: DIALOGUE_SPEAKERS.peer },
      segments: segs,
      mergeLabel: meta.mergeLabel,
      budget: meta.budget,
      audioSec: Math.round(meta.audioSec * 10) / 10,
      requests: items.length,
      droppedEmpty,
      plan: items,
      partial,
      // P0-4：partial 与 done **两次快照都写**当前缓存身份（只写 done 会让半途
      // 续跑把旧片段当无身份数据全量重发，断点续传价值归零）
      runKey,
      language: languagePlan.value,
    };
    if (!partial) delete t.reason;
    return t;
  };
  /** 每段成功就落一次库：中途崩溃/退出也不丢已花钱拿到的文本 */
  const persist = (partial: boolean) => {
    const t = snapshot(partial);
    ports.updateAsr(row.id, {
      asr_text: dialogueToText(t.segments),
      asr_dialogue_json: JSON.stringify(t),
      integrity: { dialogueSegments: t.segments.length, dialogueDroppedEmpty: droppedEmpty || undefined },
    });
  };

  /** 主档整份解码的结果（惰性：只在真的要切第一段时算一次，之后所有片段共用） */
  let src: ChannelSource | null = null;

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const key = segmentKey(it.ch, it.startSec, it.endSec);
    if (done.has(key)) continue;                 // 已成功过：不重复花钱
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'chunk-start', chunkIndex: i, chunkCount: items.length });

    let piece: Buffer;
    try {
      // 只取"这一个声道的这一段时间"：绝不把两声道一起送（两个人会互相干扰，
      // 而且那正好丢掉"是谁说的"这个唯一价值）
      //
      // **解码一次、切片 N 次**：整份解码（修头→拆声道→重采样）是这条路径唯一的重活，
      // 旧写法每段都调一次 `channelSliceWav` ⇒ 60 段就把同一份主档拆了 60 遍。
      // 惰性初始化（而不是循环前无条件解）保持两种情况下的行为不变：
      // 全部片段都已成功（纯续传补零段）时一次都不解码；解码失败仍落在下面同一个
      // catch → 记在首个待办片段上，错误文案与改前逐字相同。
      if (!src) src = prepareChannelSource(buf);
      piece = sliceFromSource(src, it.ch, it.startSec, it.endSec);
      if (base64Length(piece.length) > MIMO_BASE64_LIMIT) throw new Error('片段超出 base64 上限');
    } catch (e) {
      failedAt = i;
      failedErr = safe(e instanceof Error ? e.message : String(e));
      break;
    }

    // 每段独立重试（Q5=A）：失败只重试这一段，不整条从头再来
    let parsed: AsrParsed | null = null;
    for (let attempt = 0; attempt < SEGMENT_MAX_ATTEMPTS; attempt++) {
      const gate = await rate.acquire();          // 限流等待（RPM/TPM 滑窗）
      const sentAt = ports.now();
      try {
        const spec = buildAsrRequest({
          base: cfg.asrBase,
          apiKey,
          model: cfg.asrModel,
          wavBase64: piece.toString('base64'),
          format: 'wav',
          // MiMo wire == 有效值（auto/zh/en）；mapper 唯一出处仍是 asrLanguage 的 plan
          language: languagePlan.value,
        });
        parsed = await ports.request(spec);
        rate.settle(sentAt, typeof parsed.tokens === 'number' ? parsed.tokens : 0);
      } catch (e) {
        parsed = { ok: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 200), retryable: true };
      }
      if (parsed.ok) break;
      if (!parsed.retryable) break;               // 401/403/结构异常：重试也不会好
      if (isRateLimited(parsed.error)) {
        rate.penalty();                           // 429：把这次也算进窗口，下一段自然多等
        ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'rate-limited', chunkIndex: i, error: '上游 429，已按滑窗退避' });
      }
      if (attempt + 1 < SEGMENT_MAX_ATTEMPTS) await rate.sleep(SEGMENT_RETRY_MS);
    }

    if (!parsed || !parsed.ok) {
      failedAt = i;
      failedErr = safe(parsed?.error || '未知错误');
      break;
    }
    const text = (parsed.text || '').trim();
    if (!text) droppedEmpty += 1;                 // 静音/噪声段常回空：丢掉，不造一个空气泡
    else done.set(key, { ch: it.ch, startSec: it.startSec, endSec: it.endSec, text });
    if (typeof parsed.seconds === 'number') seconds += parsed.seconds;
    if (typeof parsed.tokens === 'number') tokens += parsed.tokens;
    persist(true);                                // 逐段落库（可被中断，不丢已花的钱）
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'chunk-done', chunkIndex: i, chunkCount: items.length });
  }

  const t = snapshot(failedAt !== null);
  const got = t.segments.length;

  if (failedAt !== null) {
    const attemptsUsed = base.attemptsUsed + 1;
    // 有进展就值得再来一次（断点续传只会补失败段）；整段都没成功且上游不可重试才终态
    const resume = got > 0;
    const nextRetryMs = resume ? ports.now() + backoffMs(attemptsUsed, { rateLimited: isRateLimited(failedErr) }) : null;
    const terminal = !resume && !isRetryableMessage(failedErr);
    ports.updateAsr(row.id, {
      asr_status: terminal || !resume ? ('failed' as AsrStatus) : ('queued' as AsrStatus),
      asr_error: `第 ${failedAt + 1}/${items.length} 段失败：${failedErr}${resume ? `（已完成 ${got} 段，重试只补剩余 ${items.length - got} 段）` : ''}`,
      // 这一次 UPDATE 自带已完成片段与 asr_text：不依赖「前面那次写过」，
      // 免得中途崩溃/并发写就把已花钱拿到的文本丢掉（Q5=A 的断点续传前提）
      asr_text: dialogueToText(t.segments),
      asr_attempts: attemptsUsed,
      asr_next_retry_ms: nextRetryMs,
      asr_chunks: items.length,
      asr_seconds: Math.round(seconds * 10) / 10,
      asr_tokens: tokens,
      asr_dialogue_json: JSON.stringify({ ...t, reason: 'asr-failed' } as DialogueTranscript),
    });
    ports.onEvent({
      type: 'asr-progress', id: row.id,
      phase: resume && nextRetryMs ? 'retry-scheduled' : 'failed',
      chunkIndex: failedAt, error: failedErr,
    });
    return finish(false, dialogueToText(t.segments), failedErr, items.length, { seconds, tokens, attemptsUsed });
  }

  ports.updateAsr(row.id, {
    asr_status: 'done',
    asr_text: dialogueToText(t.segments),
    asr_error: null,
    asr_chunks: items.length,
    asr_attempts: base.attemptsUsed + 1,
    asr_next_retry_ms: null,
    asr_completed_at: ports.now(),
    asr_seconds: Math.round(seconds * 10) / 10,
    asr_tokens: tokens,
    asr_dialogue_json: JSON.stringify(t),
  });
  ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'done', chunkCount: items.length });
  return finish(true, dialogueToText(t.segments), null, items.length, { seconds, tokens, attemptsUsed: base.attemptsUsed + 1 });
}

/** 上游"值得重试"的粗判：401/403/鉴权类不重试，其它（网络/5xx/超时）值得续跑 */
function isRetryableMessage(err: string): boolean {
  return !/401|403|unauthorized|forbidden|api.?key|密钥/i.test(err || '');
}


/**
 * 这条录音值不值得送云端（Q6=A，纯函数）。返回非空 = 跳过并把原因写进 asr_error。
 * 判据只用**实测**字段：coverage=silent、两声道 peak 全 0、或没测到任何人声秒数。
 * 话单 0 秒（未接通）**不**在此判：那也可能有留言声，内容层面的取舍留给用户。
 */
export function shouldSkipAsrForNoVoice(row: AsrJobRow): string {
  if (row.coverage === 'silent') return '未采到有效语音（coverage=silent）：不送云端转写';
  const peaks = row.channelPeaks ?? [];
  if (peaks.length && peaks.every((v) => !Number.isFinite(v) || v <= 0)) {
    return '未采到有效语音（两声道 peak 均为 0）：不送云端转写';
  }
  // 只有**确实测过**（channelStats 在）且为 0 才算无语音；字段缺失是'不知道'，
  // 不知道就不能当成判定依据——否则老行/异常行会被静默跳过转写。
  if (typeof row.voicedTotalSec === 'number' && row.voicedTotalSec <= 0) {
    return '未测到任何人声秒数：不送云端转写';
  }
  return '';
}

/** 一个 ASR 请求配额闸门（RPM/TPM 滑窗）。窗口状态挂在实例上，跨多条录音连续生效。 */
export interface RateGate {
  /** 取得发送许可（必要时等待）；返回等待毫秒数（0=没等） */
  acquire(): Promise<number>;
  /** 回包后用上游实测 tokens 结算那次预占 */
  settle(sentAt: number, actualTokens: number): void;
  /** 上游 429：把这次计入窗口（下一段自然多等） */
  penalty(): void;
  sleep(ms: number): Promise<void>;
  summary(): string;
}

export function makeRateGate(
  ports: Pick<AsrPorts, 'now'> & { sleep?: (ms: number) => Promise<void> },
  limits: { rpm: number; tpm: number },
  window?: RateWindow,
): RateGate {
  let w: RateWindow = window ?? emptyRateWindow();
  const nap = async (ms: number) => {
    if (ms <= 0) return;
    const nap0 = (ports as { sleep?: (m: number) => Promise<void> }).sleep;
    if (nap0) { await nap0(ms); return; }
    await new Promise((r) => setTimeout(r, ms));
  };
  return {
    async acquire() {
      let waited = 0;
      for (let guard = 0; guard < 50; guard++) {
        const r = tryAcquire(w, ports.now(), limits, estimateTokensPerRequest(w));
        if (r.ok) {
          const at = ports.now();
          w = recordRequest(w, at, estimateTokensPerRequest(w));
          (this as { _sentAt?: number })._sentAt = at;
          return waited;
        }
        await nap(r.waitMs);
        waited += r.waitMs;
      }
      return waited;
    },
    settle(sentAt, actualTokens) { w = settleTokens(w, sentAt, actualTokens); },
    penalty() { w = penaltyForRateLimit(w, ports.now()); },
    async sleep(ms) { await nap(ms); },
    summary() { return rateWindowSummary(w, ports.now(), limits); },
  };
}

/* ============================ 队列 ============================ */

export interface AsrQueueDeps extends AsrPorts {
  /** 取待处理 id（到期 + 已封存 + 未丢弃） */
  pendingIds(limit: number): number[];
  /** 读一条任务所需字段 */
  loadJob(id: number): AsrJobRow | null;
  /** 把上次进程崩溃遗留的 running 恢复成 queued */
  requeueStale(maxAgeMs: number): number;
  /** 是否存在“退避等待中”的任务（用于自驱动重泵） */
  hasDeferred?(): boolean;
  /** 排程一次 `run`，返回取消函数（单测可注入假时钟） */
  setTimer(ms: number, run: () => void): () => void;
}

export interface AsrQueueOptions {
  concurrency?: 1;
  limit?: number;
  /** 进程重启后认为 running 超过此时长即为遗留 */
  staleRunningMs?: number;
}

/**
 * 串行队列：同一时刻只有一条转写在跑（避免并发撞 MiMo 频率限制，
 * 也让"哪条在转写"对 UI 是可解释的单一事实）。
 */
export class AsrQueue {
  private readonly deps: AsrQueueDeps;
  private readonly limit: number;
  private readonly staleRunningMs: number;
  private queue: number[] = [];
  /** 全队列共用一只限流闸门（窗口跨任务累积）；设置改了就要重建 */
  private rateGate: RateGate | null = null;

  private rateGateKey = '';

  /** 取（并按需重建）闸门：rpm/tpm 变了就重置窗口，不拿旧额度卡新策略 */
  private rateOf(): RateGate {
    const cfg = applySettingsDefaults(this.deps.loadSettings());
    const key = `${cfg.asrRpm}/${cfg.asrTpm}`;
    if (!this.rateGate || this.rateGateKey !== key) {
      this.rateGate = makeRateGate(this.deps, { rpm: cfg.asrRpm, tpm: cfg.asrTpm });
      this.rateGateKey = key;
    }
    return this.rateGate;
  }
  private running = false;
  private currentId: number | null = null;
  private cancelTimer: (() => void) | null = null;
  private scheduled = false;
  /** 只有 stop() 会置位；默认 false 以免“忘了 start”造成永不转写的静默失败 */
  private shutdown = false;
  /**
   * 交给 transcribeOne 的端口视图 = 外部 deps + 本队列的停机信号（裁决 6：
   * 复用既有状态机的 shutdown 标志，不新造全局变量；长轮询循环每轮自查）。
   */
  private readonly jobPorts: AsrQueueDeps;

  constructor(deps: AsrQueueDeps, opts: AsrQueueOptions = {}) {
    this.deps = deps;
    this.limit = opts.limit ?? 20;
    this.staleRunningMs = opts.staleRunningMs ?? 10 * 60_000;
    this.jobPorts = { ...deps, shutdownRequested: () => this.shutdown };
  }

  /** 进程启动时调用：恢复遗留 + 开始泵 */
  start(): { requeued: number } {
    let requeued = 0;
    try {
      requeued = this.deps.requeueStale(this.staleRunningMs);
    } catch (e) {
      this.deps.log(`恢复遗留 ASR 任务失败：${e instanceof Error ? e.message : String(e)}`);
    }
    this.shutdown = false;
    this.schedule(0);
    return { requeued };
  }

  stop(): void {
    this.shutdown = true;
    if (this.cancelTimer) {
      this.cancelTimer();
      this.cancelTimer = null;
    }
    this.scheduled = false;
  }

  /** 新录音封存后入队（去重，保持先旧后新） */
  enqueue(id: number): void {
    if (!this.queue.includes(id)) this.queue.push(id);
    this.schedule(0);
  }

  /** 手动重试：立刻跑，不等退避 */
  enqueueNow(id: number): void {
    this.queue = [id, ...this.queue.filter((x) => x !== id)];
    this.schedule(0);
  }

  /**
   * 外部事件唤醒（N1，2026-11-18）：排程一轮泵，从 `pendingIds` 补批待转写行。
   *
   * 动机：泵只在 start()/enqueue()/泵尾自排程三个点被触发；「设置里刚开启转写/刚配好
   * key」这种不改变队列内容的变更此前无人叫醒它，pending 行只能等下一次封存/重启。
   * 与 SummaryQueue.wake 同形态（D-UI T-1 先例）：复用 schedule 单飞通道——
   * scheduled 闩挡重复排程、shutdown 闩挡停机后唤醒，空转代价 = 一次 pendingIds 空读。
   */
  wake(): void {
    this.schedule(0);
  }

  get busy(): boolean {
    return this.running;
  }

  get pending(): number[] {
    return [...this.queue];
  }

  /** 当前正在转写的记录 id（UI 显示"转写中"用） */
  get processingId(): number | null {
    return this.currentId;
  }

  private schedule(ms: number): void {
    if (this.shutdown || this.scheduled) return;
    this.scheduled = true;
    this.cancelTimer = this.deps.setTimer(ms, () => {
      this.scheduled = false;
      this.cancelTimer = null;
      void this.pump();
    });
  }

  /** 泵一轮：本地队列空了就向 DB 补一批 */
  async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    /**
     * 本轮已尝试过的 id。
     * 没有这个集合，`pump()` 存在**死循环**路径：本地队列排空后再向 DB 补一批，
     * 若这批 id 因为任何原因仍是 pending（loadJob 返回 null、状态写回失败、
     * 退避时间已过期但本轮未消化……），就会同一批 id 无穷地重泵 ——
     * 实际后果不是报错而是内存打满、进程被 0OM 掉（单测里已真实复现）。
     * 跨轮的退避重试不受影响：schedule(2s) 会新建一个 pump 并重置该集合。
     */
    const attempted = new Set<number>();
    try {
      while (!this.shutdown) {
        if (!this.queue.length) {
          const ids = this.deps.pendingIds(this.limit).filter((id) => !attempted.has(id));
          if (!ids.length) break;
          this.queue = ids;
        }
        const id = this.queue.shift();
        if (id === undefined) break;
        attempted.add(id);
        const row = this.deps.loadJob(id);
        if (!row) continue;
        this.currentId = id;
        try {
          const out = await transcribeOne(row, this.jobPorts, this.rateOf());
          // done→纪要的**单一出口**（D-SUM 裁决 2）：凡转写成功一律入纪要队列——
          // MiMo 整片/对话与豆包 submit→query 三条 done 路径在此统一分发，
          // 不再在各 done 分支各写一遍（旧现状：只有豆包挂纪要，MiMo 永不产纪要）。
          if (out.ok) this.deps.enqueueSummary?.(id);
        } finally {
          this.currentId = null;
        }
      }
    } catch (e) {
      this.deps.log(`ASR 队列异常：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.running = false;
      // 本轮可能又排了新任务（或还有退避待重试的）→ 延时再泵一次
      if (!this.shutdown && (this.queue.length || this.deps.hasDeferred?.())) this.schedule(2_000);
    }
  }
}

/** 生产环境的默认端口装配（唯一的"脏"地方：真 fs / 真 fetch / 真 DB） */
export interface DefaultPortsInput {
  /** 生产装配传 bootstrap.loadSettingsResolved（带原始 asrLanguageRaw，P0-3） */
  loadSettings: () => Partial<CallAudioSettings> & { asrLanguageRaw?: string };
  updateAsr: (id: number, patch: AsrPatch) => void;
  onEvent?: (ev: AsrProgressEvent) => void;
  log?: (msg: string) => void;
  fetchImpl?: FetchLike;
  now?: () => number;
  enqueueSummary?: (id: number) => void;
}

export function createDefaultAsrPorts(input: DefaultPortsInput): AsrPorts {
  // MiMo 与豆包两套 ResponseLike 各自贴合本家解析；注入同一实现时结构一致即可，
  // 类型面在此收口（全仓唯一允许 cast 的一处，因为 fetch 是环境提供的鸭子类型）。
  const doubaoFetch = input.fetchImpl as unknown as DoubaoFetchLike | undefined;
  return {
    loadSettings: input.loadSettings,
    ...(input.enqueueSummary ? { enqueueSummary: input.enqueueSummary } : {}),
    // 异步读（D8-0）：主档可达 ~99MB，同步读实测占住主进程 event loop 3.0–3.4s
    readMasterWav: (p) => fs.promises.readFile(p),
    request: (spec) => transcribeChunk(spec, input.fetchImpl),
    // 豆包薄壳与 MiMo request 走同一 fetchImpl 注入口（单测零网络的端口纪律一致）
    submitDoubao: (spec) => submitDoubaoTask(spec, doubaoFetch),
    queryDoubao: (spec) => queryDoubaoTask(spec, doubaoFetch),
    updateAsr: input.updateAsr,
    now: input.now ?? (() => Date.now()),
    log: input.log ?? (() => undefined),
    onEvent: input.onEvent ?? (() => undefined),
  };
}

export type { AsrStatus };
