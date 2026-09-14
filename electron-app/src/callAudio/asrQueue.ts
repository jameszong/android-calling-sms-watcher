/**
 * ASR 串行队列（MiMo-V2.5-ASR）。
 *
 * 设计边界：
 *  - **纯函数**（门禁判定、退避计算、分片规划、结果拼装）与**副作用**（读文件、发请求、写库）
 *    严格分开，副作用全部走注入端口，所以单测零网络零设备。
 *  - **三重门禁**：`asrEnabled` + `asrConsentAt` + `asrApiKey` 缺一不可，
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
  channelSliceWav,
  readPcm16,
  parseWav,
  splitChannels,
} from './wavUtil';
import {
  DIALOGUE_SPEAKERS,
  dialogueToText,
  planDialogue,
  type DialogueSegment,
  type DialogueFallbackReason,
} from './dialogue';
import {
  buildAsrRequest,
  transcribeChunk,
  DEFAULT_ASR_MODEL,
  DEFAULT_ASR_PROVIDER,
  MIMO_BASE64_LIMIT,
  type AsrParsed,
  type FetchLike,
} from './mimoAsr';
import type { AsrStatus, CallAudioSettings } from '../db/types';
import { applySettingsDefaults, type AsrPatch } from '../db/callRecordingService';

/** 最多 3 次尝试（首发 + 2 次重试），退避 2s / 8s / 20s */
export const MAX_ASR_ATTEMPTS = 3;
export const BACKOFF_BASE_MS = [2_000, 8_000, 20_000] as const;

export type GatingReason = '' | 'asrDisabled' | 'noConsent' | 'noApiKey';

export interface AsrGating {
  allowed: boolean;
  reason: GatingReason;
}

/** 三重门禁（纯函数） */
export function resolveGating(raw: Partial<CallAudioSettings> | null | undefined): AsrGating {
  const cfg = applySettingsDefaults(raw ?? {});
  if (!cfg.asrEnabled) return { allowed: false, reason: 'asrDisabled' };
  if (!cfg.asrConsentAt.trim()) return { allowed: false, reason: 'noConsent' };
  if (!cfg.asrApiKey.trim()) return { allowed: false, reason: 'noApiKey' };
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
}

export type AsrPhase =
  | 'start'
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
export interface AsrPorts {
  loadSettings(): Partial<CallAudioSettings>;
  readMasterWav(path: string): Buffer;
  request(spec: ReturnType<typeof buildAsrRequest>): Promise<AsrParsed>;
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
}

/**
 * 转写一条录音（可能多片，片内串行）。
 * 不抛异常：一切失败都归一成 outcome + 已落库的 asr_* 状态。
 */
export async function transcribeOne(
  row: AsrJobRow,
  ports: AsrPorts,
): Promise<TranscribeOutcome> {
  const cfg = applySettingsDefaults(ports.loadSettings());
  /** 上游/文件系统错误文本入库前统一脱敏 */
  const safe = (s: string | null | undefined) => scrubSecret(s, cfg.asrApiKey);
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

  const gating = resolveGating(cfg);
  if (!gating.allowed) {
    ports.updateAsr(row.id, { asr_status: 'skipped', asr_error: `门禁未通过：${gating.reason}` });
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'gating-skipped', error: gating.reason });
    return finish(false, '', `门禁未通过：${gating.reason}`, 0);
  }

  if (!row.master_path) {
    const msg = '主档路径为空';
    ports.updateAsr(row.id, { asr_status: 'failed', asr_error: msg });
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'failed', error: msg });
    return finish(false, '', msg, 0);
  }

  let buf: Buffer;
  try {
    buf = ports.readMasterWav(row.master_path);
  } catch (e) {
    // 文件不在了：不重试（重试也不会自己出现），但也不静默——留下明确错误
    const msg = safe(`主档读取失败：${e instanceof Error ? e.message : String(e)}`);
    ports.updateAsr(row.id, { asr_status: 'failed', asr_error: msg });
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'failed', error: msg });
    return finish(false, '', msg, 0);
  }

  const duration = wavDurationSec(buf);
  if (duration <= 0) {
    const msg = '音频不可解析或长度为 0';
    ports.updateAsr(row.id, { asr_status: 'failed', asr_error: msg });
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'failed', error: msg });
    return finish(false, '', msg, 0);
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
  const decision = planDialogue({
    stereoSeparable: row.coverage === 'stereo-self-peer' && !!chData,
    enabled: cfg.asrDialogue,
    left: chData ? splitVoicedRuns(chData.left, chData.rate) : [],
    right: chData ? splitVoicedRuns(chData.right, chData.rate) : [],
  });
  if (decision.mode === 'dialogue' && chData) {
    return await transcribeDialogue(ports, row, cfg, buf, chData, decision.items, safe, base, finish);
  }

  const plans = planAsrChunks(duration, cfg.asrMaxSec);
  ports.updateAsr(row.id, {
    asr_status: 'running',
    asr_requested_at: ports.now(),
    asr_error: null,
    asr_provider: DEFAULT_ASR_PROVIDER,
    asr_model: cfg.asrModel || DEFAULT_ASR_MODEL,
    asr_language: cfg.asrLanguage,
    asr_chunks: plans.length,
    // 重新转写先清掉旧的对话结构：否则界面上会拿着上一版的分段配新一版文本
    asr_dialogue_json: JSON.stringify({ mode: 'mono', reason: decision.reason || '' } as DialogueMono),
  });
  ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'start', chunkCount: plans.length });

  const texts: string[] = [];
  const chunkSeconds: number[] = [];
  let seconds = 0;
  let tokens = 0;

  for (let i = 0; i < plans.length; i++) {
    const plan = plans[i];
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'chunk-start', chunkIndex: i, chunkCount: plans.length });
    let parsed: AsrParsed;
    try {
      // 先切片再混单声道：立体声主档（L=我方/R=对方）直传会使 base64 翻倍，
      // 180s@16k 立体声≈15.4MB，直接超出接口 10MB 硬上限。
      const chunkBuf = toMonoWavForAsr(sliceWav(buf, plan.startSec, plan.endSec));
      if (base64Length(chunkBuf.length) > MIMO_BASE64_LIMIT) {
        throw new Error(`分片 ${i + 1} 超出 base64 上限，需调小 asrMaxSec`);
      }
      const spec = buildAsrRequest({
        base: cfg.asrBase,
        apiKey: cfg.asrApiKey,
        model: cfg.asrModel,
        wavBase64: chunkBuf.toString('base64'),
        format: 'wav',
        language: cfg.asrLanguage,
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
    chunkSeconds.push(Math.round((plan.endSec - plan.startSec) * 10) / 10);
    if (typeof parsed.seconds === 'number') seconds += parsed.seconds;
    if (typeof parsed.tokens === 'number') tokens += parsed.tokens;
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'chunk-done', chunkIndex: i, chunkCount: plans.length });
  }

  const text = joinChunkTexts(texts);
  ports.updateAsr(row.id, {
    asr_status: 'done',
    asr_text: text,
    asr_error: null,
    asr_chunks: plans.length,
    // 整片路径完成时也要留下“为什么不是对话”的标记：UI 与事后读库都得能回答，
    // 而不是拿着一个 null 去猜（只在 running 那一次写的话，中途改设置就会丢原因）。
    asr_dialogue_json: JSON.stringify({ mode: 'mono', reason: decision.reason || '' } as DialogueMono),
    asr_attempts: base.attemptsUsed + 1,
    asr_next_retry_ms: null,
    asr_completed_at: ports.now(),
    asr_seconds: Math.round(seconds * 10) / 10,
    asr_tokens: tokens,
    integrity: { chunkSeconds },
  });
  ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'done', chunkCount: plans.length });
  return finish(true, text, null, plans.length, { seconds, tokens, attemptsUsed: base.attemptsUsed + 1 });
}

/** 整片路径时写进 asr_dialogue_json 的降级标记（UI 靠 reason 说清为什么不是气泡） */
interface DialogueMono {
  mode: 'mono';
  reason: DialogueFallbackReason | '';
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
  chData: { left: Int16Array; right: Int16Array; rate: number },
  items: Array<{ ch: 0 | 1; startSec: number; endSec: number }>,
  safe: (s: string | null | undefined) => string,
  base: { seconds: number; tokens: number; attemptsUsed: number; nextRetryMs: number | null },
  finish: (
    ok: boolean,
    text: string,
    error: string | null,
    chunks: number,
    extra?: Partial<TranscribeOutcome>,
  ) => TranscribeOutcome,
): Promise<TranscribeOutcome> {
  ports.updateAsr(row.id, {
    asr_status: 'running',
    asr_requested_at: ports.now(),
    asr_error: null,
    asr_provider: DEFAULT_ASR_PROVIDER,
    asr_model: cfg.asrModel || DEFAULT_ASR_MODEL,
    asr_language: cfg.asrLanguage,
    asr_chunks: items.length,
  });
  ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'start', chunkCount: items.length });

  const segments: DialogueSegment[] = [];
  let seconds = 0;
  let tokens = 0;
  let droppedEmpty = 0;

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'chunk-start', chunkIndex: i, chunkCount: items.length });
    let parsed: AsrParsed;
    try {
      // 从主档按“声道 + 时间”取一段单声道 WAV：绝不把两声道一起送（两个人会互相干扰，
      // ASR 会把两边的字捣成一团，而且那就丢掉了“是谁说的”这个唯一价值）
      const piece = channelSliceWav(buf, it.ch, it.startSec, it.endSec);
      if (base64Length(piece.length) > MIMO_BASE64_LIMIT) {
        throw new Error(`片段 ${i + 1} 超出 base64 上限`);
      }
      const spec = buildAsrRequest({
        base: cfg.asrBase,
        apiKey: cfg.asrApiKey,
        model: cfg.asrModel,
        wavBase64: piece.toString('base64'),
        format: 'wav',
        language: cfg.asrLanguage,
      });
      parsed = await ports.request(spec);
    } catch (e) {
      parsed = { ok: false, error: (e instanceof Error ? e.message : String(e)).slice(0, 200), retryable: false };
    }

    if (!parsed.ok) {
      const attemptsUsed = base.attemptsUsed + 1;
      const errText = safe(parsed.error || '未知错误');
      const retry = shouldRetry(parsed, attemptsUsed);
      const nextRetryMs = retry ? ports.now() + backoffMs(attemptsUsed, { rateLimited: isRateLimited(errText) }) : null;
      ports.updateAsr(row.id, {
        asr_status: retry ? 'queued' : ('failed' as AsrStatus),
        asr_error: `第 ${i + 1}/${items.length} 个片段失败：${errText}`,
        asr_attempts: attemptsUsed,
        asr_next_retry_ms: nextRetryMs,
        // 不写半截对话：清掉旧的，UI 回到“未完成”而不是把上一版当本可的结论
        asr_dialogue_json: JSON.stringify({ mode: 'mono', reason: 'asr-failed' } as DialogueMono),
        integrity: { dialogueFailedAt: i },
      });
      ports.onEvent(
        retry
          ? { type: 'asr-progress', id: row.id, phase: 'retry-scheduled', chunkIndex: i, error: errText }
          : { type: 'asr-progress', id: row.id, phase: 'failed', chunkIndex: i, error: errText },
      );
      return finish(false, '', errText, i + 1, { attemptsUsed, nextRetryMs, seconds, tokens });
    }

    const t = (parsed.text || '').trim();
    if (!t) {
      droppedEmpty += 1; // 静音/噪声片段 ASR 常给空：丢掉而不是造一个空气泡
    } else {
      segments.push({ ch: it.ch, startSec: it.startSec, endSec: it.endSec, text: t });
    }
    if (typeof parsed.seconds === 'number') seconds += parsed.seconds;
    if (typeof parsed.tokens === 'number') tokens += parsed.tokens;
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'chunk-done', chunkIndex: i, chunkCount: items.length });
  }

  // 两声道都没回文本 ⇒ 当整片路径处理，不产一个空对话结构
  if (!segments.length) {
    ports.updateAsr(row.id, {
      asr_status: 'done',
      asr_text: '',
      asr_error: null,
      asr_chunks: items.length,
      asr_attempts: base.attemptsUsed + 1,
      asr_next_retry_ms: null,
      asr_completed_at: ports.now(),
      asr_seconds: Math.round(seconds * 10) / 10,
      asr_tokens: tokens,
      asr_dialogue_json: JSON.stringify({ mode: 'mono', reason: 'no-voiced' } as DialogueMono),
    });
    ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'done', chunkCount: items.length });
    return finish(true, '', null, items.length, { seconds, tokens, attemptsUsed: base.attemptsUsed + 1 });
  }

  const text = dialogueToText(segments);
  ports.updateAsr(row.id, {
    asr_status: 'done',
    // asr_text 仍是可读纯文本（带“我方/对方”抬头）：列表摘要与关键词 LIKE 继续可用
    asr_text: text,
    asr_error: null,
    asr_chunks: items.length,
    asr_attempts: base.attemptsUsed + 1,
    asr_next_retry_ms: null,
    asr_completed_at: ports.now(),
    asr_seconds: Math.round(seconds * 10) / 10,
    asr_tokens: tokens,
    asr_dialogue_json: JSON.stringify({
      mode: 'dialogue',
      speakers: DIALOGUE_SPEAKERS,
      segments,
      requests: items.length,
      droppedEmpty,
    }),
    integrity: { dialogueSegments: segments.length, dialogueDroppedEmpty: droppedEmpty || undefined },
  });
  ports.onEvent({ type: 'asr-progress', id: row.id, phase: 'done', chunkCount: items.length });
  return finish(true, text, null, items.length, { seconds, tokens, attemptsUsed: base.attemptsUsed + 1 });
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
  private running = false;
  private currentId: number | null = null;
  private cancelTimer: (() => void) | null = null;
  private scheduled = false;
  /** 只有 stop() 会置位；默认 false 以免“忘了 start”造成永不转写的静默失败 */
  private shutdown = false;

  constructor(deps: AsrQueueDeps, opts: AsrQueueOptions = {}) {
    this.deps = deps;
    this.limit = opts.limit ?? 20;
    this.staleRunningMs = opts.staleRunningMs ?? 10 * 60_000;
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
          await transcribeOne(row, this.deps);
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
  loadSettings: () => Partial<CallAudioSettings>;
  updateAsr: (id: number, patch: AsrPatch) => void;
  onEvent?: (ev: AsrProgressEvent) => void;
  log?: (msg: string) => void;
  fetchImpl?: FetchLike;
  now?: () => number;
}

export function createDefaultAsrPorts(input: DefaultPortsInput): AsrPorts {
  return {
    loadSettings: input.loadSettings,
    readMasterWav: (p) => fs.readFileSync(p),
    request: (spec) => transcribeChunk(spec, input.fetchImpl),
    updateAsr: input.updateAsr,
    now: input.now ?? (() => Date.now()),
    log: input.log ?? (() => undefined),
    onEvent: input.onEvent ?? (() => undefined),
  };
}

export type { AsrStatus };
