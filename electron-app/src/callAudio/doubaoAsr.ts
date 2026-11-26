/**
 * 豆包「录音文件识别标准版」客户端（模型 2.0，resource = volc.seedasr.auc）。
 *
 * 协议事实（2026-09-21 取证）：
 *  - 提交 POST https://openspeech.bytedance.com/api/v3/auc/bigmodel/submit
 *    新版控制台仅需 header `X-Api-Key`；另有 X-Api-Resource-Id/X-Api-Request-Id(=task UUID)/
 *    X-Api-Sequence=-1。submit 实际接受 `audio.data`(base64)（官方文档仅列 url，data 可用）。
 *  - 查询 POST .../api/v3/auc/bigmodel/query，body 恒 {}，状态码读
 *    body.header.code ?? 响应头 X-Api-Status-Code。
 *  - 20000000 成功 / 20000001 处理中 / 20000002 排队中 / 20000003 静音。
 *
 * 请求构造与响应解析全部为纯函数（表驱动测试）；网络层只有两个薄壳。
 * 密钥只从 settings 来，日志/错误不得出现 key 明文与音频内容（架构宪法①④）。
 */
import crypto from 'node:crypto';
import type { AsrRequestPlan } from './asrLanguage';
import type { SpeakerAttribution } from './dialogue';

export const DOUBAO_SUBMIT_URL = 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/submit';
export const DOUBAO_QUERY_URL = 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/query';
export const DOUBAO_RESOURCE_ID = 'volc.seedasr.auc';

export const DOUBAO_CODE = {
  ok: '20000000',
  processing: '20000001',
  queued: '20000002',
  silent: '20000003',
  badRequest: '45000001',
  emptyAudio: '45000002',
  invalidKey: '45000010',
  tooBig: '45000132',
  badFormat: '45000151',
} as const;

export type DoubaoCode = typeof DOUBAO_CODE[keyof typeof DOUBAO_CODE];

/** 大小写不敏感读取 header（fetch Headers / 普通对象均适配） */
export type HeaderBag = Record<string, string> | Headers;

export function getHeader(h: HeaderBag, name: string): string {
  if (typeof (h as Headers).get === 'function') return (h as Headers).get(name) ?? '';
  const lower = name.toLowerCase();
  for (const k of Object.keys(h as Record<string, string>)) {
    if (k.toLowerCase() === lower) return (h as Record<string, string>)[k] ?? '';
  }
  return '';
}

export function newTaskId(): string {
  return crypto.randomUUID();
}

/* ============================ submit ============================ */

export interface DoubaoWordInput {
  text: string;
  startMs: number;
  endMs: number;
  blankMs: number;
}

export interface DoubaoUtteranceInput {
  text: string;
  startMs: number;
  endMs: number;
  additions: { speaker?: string; channel_id?: string };
  words: DoubaoWordInput[];
}

/**
 * builder 只消费请求计划中的**编码字段**。语种/能力判定唯一出处 =
 * `asrLanguage.resolveAsrRequestPlan`；本模块不得再按 language 值自行推断
 * speaker_info / ssd_version（P0-1 单一出处契约）。
 */
export type DoubaoSubmitPlan = Pick<
  AsrRequestPlan,
  'wireLanguage' | 'speakerInfoEffective' | 'ssdVersion' | 'ddc'
>;

export interface DoubaoSubmitOptions {
  apiKey: string;
  taskId: string;
  /** base64 音频（无 data: 前缀）或可下载 URL，二选一 */
  data?: string;
  url?: string;
  format: 'wav' | 'mp3' | 'ogg' | 'raw';
  /** 1 单声道 / 2 立体声 */
  channel: 1 | 2;
  /** 已解析的请求计划（唯一出处 asrLanguage.resolveAsrRequestPlan） */
  plan: DoubaoSubmitPlan;
  req: {
    /** 标点 / ITN：**显式传值**（调用方从设置取；本模块不设默认，避免第二套口径） */
    punc: boolean;
    itn: boolean;
  };
}

export interface HttpRequestSpec {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: string;
}

export class DoubaoConfigError extends Error {}

/** 组装 submit 请求（不发网络） */
export function buildDoubaoSubmit(input: DoubaoSubmitOptions): HttpRequestSpec {
  const apiKey = (input.apiKey || '').trim();
  if (!apiKey) throw new DoubaoConfigError('未配置语音服务 API Key');
  const hasData = !!input.data;
  const hasUrl = !!input.url;
  if (hasData === hasUrl) {
    throw new DoubaoConfigError('audio.data 与 audio.url 必须二选一');
  }
  const audio: Record<string, unknown> = {
    format: input.format,
    channel: input.channel,
    ...(hasData ? { data: input.data } : { url: input.url }),
    // auto = 省略 language（不是发字符串 auto）；zh/en 由 plan 映射成 wire 值
    ...(input.plan.wireLanguage ? { language: input.plan.wireLanguage } : {}),
  };
  const request: Record<string, unknown> = {
    model_name: 'bigmodel',
    // 官方取 speaker/utterances 的前提：恒真（测试钉死；不由 plan 传入，防被脏计划关掉）
    show_utterances: true,
    enable_itn: input.req.itn,
    enable_punc: input.req.punc,
    enable_ddc: input.plan.ddc,
  };
  if (input.channel === 2) {
    // 官方：双声道通常需要同时打开 VAD 分句；双声道不发 speaker/ssd
    request.enable_channel_split = true;
    request.vad_segment = true;
  } else if (input.plan.speakerInfoEffective) {
    // 仅 plan 判定生效时发送（豆包 + 单声道 + auto/zh + 用户开关开）；
    // ssd_version 只有 200 一档（本波能力面）
    request.enable_speaker_info = true;
    if (input.plan.ssdVersion) request.ssd_version = input.plan.ssdVersion;
  }
  return {
    url: DOUBAO_SUBMIT_URL,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Api-Key': apiKey,
      'X-Api-Resource-Id': DOUBAO_RESOURCE_ID,
      'X-Api-Request-Id': input.taskId,
      'X-Api-Sequence': '-1',
    },
    body: JSON.stringify({
      user: { uid: 'android-phone-monitor' },
      audio,
      request,
    }),
  };
}

export interface DoubaoSubmitResult {
  httpStatus: number;
  code: string;
  message: string;
  logId: string;
}

/** 解析 submit 响应（body 为空，只看响应头）——纯函数 */
export function parseDoubaoSubmit(httpStatus: number, headers: HeaderBag): DoubaoSubmitResult {
  return {
    httpStatus,
    code: getHeader(headers, 'X-Api-Status-Code'),
    message: getHeader(headers, 'X-Api-Message'),
    logId: getHeader(headers, 'X-Tt-Logid'),
  };
}

/* ============================ query ============================ */

export function buildDoubaoQuery(apiKey: string, taskId: string): HttpRequestSpec {
  const key = (apiKey || '').trim();
  if (!key) throw new DoubaoConfigError('未配置语音服务 API Key');
  return {
    url: DOUBAO_QUERY_URL,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Api-Key': key,
      'X-Api-Resource-Id': DOUBAO_RESOURCE_ID,
      'X-Api-Request-Id': taskId,
      'X-Api-Sequence': '-1',
    },
    body: '{}',
  };
}

export type DoubaoQueryOutcome =
  | { phase: 'done'; code: string; text: string; utterances: DoubaoUtteranceInput[] }
  | { phase: 'silent'; code: string }
  | { phase: 'processing'; code: string }
  | { phase: 'queued'; code: string }
  | { phase: 'failed'; code: string; message: string; retryable: boolean };

function toUtterance(u: Record<string, unknown>): DoubaoUtteranceInput {
  const additions = (u.additions ?? {}) as Record<string, unknown>;
  const words = Array.isArray(u.words)
    ? (u.words as Array<Record<string, unknown>>).map((w) => ({
        text: String(w.text ?? ''),
        startMs: Number(w.startMs ?? w.start_time ?? 0),
        endMs: Number(w.endMs ?? w.end_time ?? 0),
        blankMs: Number(w.blankMs ?? w.blank_duration ?? 0),
      }))
    : [];
  return {
    text: String(u.text ?? ''),
    startMs: Number(u.startMs ?? u.start_time ?? 0),
    endMs: Number(u.endMs ?? u.end_time ?? 0),
    additions: {
      ...(additions.speaker != null ? { speaker: String(additions.speaker) } : {}),
      ...(additions.channel_id != null ? { channel_id: String(additions.channel_id) } : {}),
    },
    words,
  };
}

/**
 * 解析 query 响应。状态码：body.header.code 优先，其次响应头 X-Api-Status-Code。
 * `payload` 允许对象或原始 JSON 文本。
 */
export function parseDoubaoQuery(
  httpStatus: number,
  headers: HeaderBag,
  payload: unknown,
): DoubaoQueryOutcome {
  let body: Record<string, unknown> | null = null;
  if (typeof payload === 'string') {
    try {
      body = payload ? (JSON.parse(payload) as Record<string, unknown>) : null;
    } catch {
      body = null;
    }
  } else if (payload && typeof payload === 'object') {
    body = payload as Record<string, unknown>;
  }
  const header = (body?.header ?? {}) as Record<string, unknown>;
  const code = String(
    header.code ?? getHeader(headers, 'X-Api-Status-Code') ?? '',
  );
  if (code === DOUBAO_CODE.ok) {
    const result = (body?.result ?? {}) as Record<string, unknown>;
    const utterances = Array.isArray(result.utterances)
      ? (result.utterances as Array<Record<string, unknown>>).map(toUtterance)
      : [];
    return { phase: 'done', code, text: String(result.text ?? ''), utterances };
  }
  if (code === DOUBAO_CODE.silent) return { phase: 'silent', code };
  if (code === DOUBAO_CODE.processing) return { phase: 'processing', code };
  if (code === DOUBAO_CODE.queued) return { phase: 'queued', code };
  const message =
    String(header.message ?? getHeader(headers, 'X-Api-Message') ?? '').slice(0, 200) ||
    `语音服务返回 ${code}`;
  return {
    phase: 'failed',
    code,
    message,
    // 5xx 与网关类错误可重试；鉴权/参数错误不重试
    retryable: /^550/.test(code) || httpStatus === 408 || httpStatus === 0,
  };
}

/* ============================ utterances → DialogueSegment ============================ */

/**
 * 豆包 utterances → DialogueSegment（见 dialogue.ts）。两种模式：
 *  - channel：双声道，additions.channel_id '1'→ch0(我方)、'2'→ch1(对方)；
 *  - cluster：单声道聚类，additions.speaker 只是聚类号 ⇒ 按**首次出现顺序**映射为
 *    ch 0/1（speaker '1'→0, '2'→1），UI 必须标注「说话人N（身份待确认）」。
 *
 * 纯函数，零 IO；输出按 startSec 升序。
 */
export interface MappableUtterance {
  text: string;
  startMs: number;
  endMs: number;
  additions: { speaker?: string; channel_id?: string };
  words: DoubaoWordInput[];
}

export interface MappedSegment {
  ch: 0 | 1;
  startSec: number;
  endSec: number;
  text: string;
  rawSpeaker?: string;
  words?: Array<{ text: string; startSec: number; endSec: number; blankSec: number }>;
}

export interface SpeakerAttributionTally {
  attribution: Exclude<SpeakerAttribution, 'not-requested'>;
  /** 非空 speaker 编号去重计数（none ⇒ 0） */
  speakerCount: number;
}

/**
 * 说话人归属诚实统计（P0-5，2026-11-26）。**按非空文本句**统计：全带 speaker ⇒ full，
 * 部分带 ⇒ partial，一个都没带 ⇒ none；空文本句不参与（那是占位/噪声，不是发言）。
 *
 * ⚠ **时序红线：必须在 `utterancesToSegments` 之前调用。** 后者对空 speaker 归一为
 * `'1'` 结构占位（cluster 模式的投影不变量），回填后再统计会把「服务端一个 speaker
 * 都没给」误报成 full——诚实退化失效。`test/doubaoAsr.test.ts` 有顺序反证钉，
 * 重构时不得把本函数挪到映射之后。
 */
export function speakerAttributionOf(
  utterances: Array<Pick<MappableUtterance, 'text' | 'additions'>>,
): SpeakerAttributionTally {
  const withText = utterances.filter((u) => (u.text ?? '').trim() !== '');
  if (!withText.length) return { attribution: 'none', speakerCount: 0 };
  const speakers = new Set<string>();
  let attributed = 0;
  for (const u of withText) {
    const sp = (u.additions?.speaker ?? '').trim();
    if (!sp) continue;
    attributed += 1;
    speakers.add(sp);
  }
  const attribution: SpeakerAttributionTally['attribution'] =
    attributed === 0 ? 'none' : attributed === withText.length ? 'full' : 'partial';
  return { attribution, speakerCount: speakers.size };
}

export function utterancesToSegments(
  utterances: MappableUtterance[],
  mode: 'channel' | 'cluster',
): MappedSegment[] {
  const clusterOrder: string[] = [];
  const out = utterances.map((u) => {
    let ch: 0 | 1 = 0;
    let rawSpeaker: string | undefined;
    if (mode === 'channel') {
      ch = u.additions.channel_id === '2' ? 1 : 0;
    } else {
      // 归一不变量（D-ASR 裁决 7 红线的安全前提，修复轮 F-1）：空/纯空白 speaker
      // 一律归 '1' 占位——segmentsToAsrText 的「任一 rawSpeaker trim 非空 ⇒ cluster」
      // 谓词依赖本行保证 cluster 件恒带非空标记；**勿回退为 `?? '1'`**（那只挡
      // null/undefined，豆包全空串时会整件误走 channel 口径 ⇒ 我方/对方谎报身份）。
      const sp = (u.additions.speaker ?? '').trim() || '1';
      rawSpeaker = sp;
      if (!clusterOrder.includes(sp)) clusterOrder.push(sp);
      ch = clusterOrder.indexOf(sp) === 0 ? 0 : 1;
    }
    const words = u.words.length
      ? u.words.map((w) => ({
          text: w.text,
          startSec: w.startMs / 1000,
          endSec: w.endMs / 1000,
          blankSec: w.blankMs / 1000,
        }))
      : undefined;
    return {
      ch,
      startSec: u.startMs / 1000,
      endSec: u.endMs / 1000,
      text: u.text.trim(),
      ...(rawSpeaker != null ? { rawSpeaker } : {}),
      ...(words ? { words } : {}),
    };
  });
  // 设计裁决（2026-09-22 一票否决硬前置）：数据层**不截断**重叠话轮——重叠是话轮之间的
  // 关系，由展示层（时间轴 timelineLayout.buildOverlaps）现算；落库保持完整句 + words 逐字不变。
  return out
    .filter((s) => s.text)
    .sort((a, b) => a.startSec - b.startSec || a.ch - b.ch);
}

/* ============================ 网络薄壳 ============================ */

export interface ResponseLike {
  status: number;
  headers: HeaderBag;
  text(): Promise<string>;
}

export type FetchLike = (url: string, init: Record<string, unknown>) => Promise<ResponseLike>;

/** submit 网络薄壳：异常归一，不抛含 header 的原始错误 */
export async function submitDoubaoTask(
  spec: HttpRequestSpec,
  fetchImpl?: FetchLike,
  timeoutMs = 60_000,
): Promise<DoubaoSubmitResult> {
  const doFetch = fetchImpl ?? (globalThis.fetch as unknown as FetchLike | undefined);
  if (!doFetch) return { httpStatus: 0, code: '', message: '运行环境缺少 fetch', logId: '' };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await doFetch(spec.url, {
      method: spec.method,
      headers: spec.headers,
      body: spec.body,
      signal: ac.signal,
    });
    return parseDoubaoSubmit(res.status, res.headers);
  } catch (e) {
    return {
      httpStatus: 0,
      code: '',
      message: `提交失败：${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`,
      logId: '',
    };
  } finally {
    clearTimeout(timer);
  }
}

/** query 网络薄壳 */
export async function queryDoubaoTask(
  spec: HttpRequestSpec,
  fetchImpl?: FetchLike,
  timeoutMs = 30_000,
): Promise<DoubaoQueryOutcome> {
  const doFetch = fetchImpl ?? (globalThis.fetch as unknown as FetchLike | undefined);
  if (!doFetch) {
    return { phase: 'failed', code: '', message: '运行环境缺少 fetch', retryable: false };
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await doFetch(spec.url, {
      method: spec.method,
      headers: spec.headers,
      body: spec.body,
      signal: ac.signal,
    });
    return parseDoubaoQuery(res.status, res.headers, await res.text());
  } catch (e) {
    return {
      phase: 'failed',
      code: '',
      message: `查询失败：${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`,
      retryable: true,
    };
  } finally {
    clearTimeout(timer);
  }
}
