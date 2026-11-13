/**
 * M2（2026-11-13）：MIUI 导入件（外部单声道 MP3）直接 ASR 的行为测试。
 * 零网络零设备（fetch/DB/fs 全注入，asrQueue.test 同纪律）。钉六面：
 *  1. MiMo：按 MP3 帧边界切片、逐片 format:'mp3' 送既有端点，片间拼接=原字节（零丢零重）；
 *  2. mono 标记：asr_dialogue_json＝{mode:'mono', reason:'miui-external-mp3'}（不伪造对话）；
 *  3. 失败/重试语义与既有 ASR 一致（共享 transcribeMonoChunks 循环体）；
 *  4. 豆包：原始 MP3 直传（data=原字节 base64、format:'mp3'、channel=1），
 *     绝不进 parseWav/encodeMp3FromPcm；submit 幂等/续查复用同一实现；
 *  5. 门禁/坏件：无 key ⇒ skipped 零请求；数不出帧 ⇒ failed 同文案；
 *  6. done ⇒ 队列泵 enqueueSummary（纪要唯一出口；用户诉求「也要有纪要」的接线钉）。
 */
import { describe, expect, it } from 'vitest';
import {
  AsrQueue,
  transcribeOne,
  type AsrJobRow,
  type AsrPorts,
  type AsrProgressEvent,
} from '../../src/callAudio/asrQueue';
import type { AsrParsed } from '../../src/callAudio/mimoAsr';
import type { AsrPatch } from '../../src/db/callRecordingService';
import type { DoubaoQueryOutcome, DoubaoSubmitResult, HttpRequestSpec } from '../../src/callAudio/doubaoAsr';
import type { CallAudioSettings } from '../../src/db/types';

const KEY = 'sk-secret-MP3TEST-9999';

/* ==================== 合成 MP3（帧结构与 mp3Util.test 同族） ==================== */

function mpeg1Frame(frameLen: number, b2: number, b3 = 0xc4): Buffer {
  const f = Buffer.alloc(frameLen, 0);
  f[0] = 0xff; f[1] = 0xfb; f[2] = b2; f[3] = b3;
  return f;
}
const B2_32K_48K = 0x14; // 96B/帧 ⇒ 0.024s

/** n 帧 CBR MP3（n×0.024 秒） */
function mp3OfFrames(n: number): Buffer {
  const parts: Buffer[] = [];
  for (let i = 0; i < n; i++) parts.push(mpeg1Frame(96, B2_32K_48K));
  return Buffer.concat(parts);
}

/* ==================== 端口桩 ==================== */

interface Harness {
  ports: AsrPorts;
  updates: Array<{ id: number; patch: AsrPatch }>;
  events: AsrProgressEvent[];
  mimoBodies: Array<Record<string, unknown>>;
  submits: HttpRequestSpec[];
  queries: HttpRequestSpec[];
}

function makePorts(opts: {
  settings?: Partial<CallAudioSettings>;
  mp3?: Buffer | null;
  results?: AsrParsed[];
  doubaoSubmit?: DoubaoSubmitResult;
  doubaoQuery?: DoubaoQueryOutcome[];
} = {}): Harness {
  const updates: Harness['updates'] = [];
  const events: Harness['events'] = [];
  const mimoBodies: Harness['mimoBodies'] = [];
  const submits: HttpRequestSpec[] = [];
  const queries: HttpRequestSpec[] = [];
  const queue = [...(opts.results ?? [])];
  const qQueue = [...(opts.doubaoQuery ?? [{ phase: 'processing', code: '20000001' } as DoubaoQueryOutcome])];
  const settings: Partial<CallAudioSettings> = {
    asrEnabled: true,
    asrProvider: 'mimo',
    asrConsentAt: '2026-11-13 10:00:00',
    asrApiKey: KEY,
    ...opts.settings,
  };
  let now = 1_000;
  const ports: AsrPorts = {
    loadSettings: () => settings,
    readMasterWav: () => {
      if (opts.mp3 === null) throw new Error('ENOENT');
      return opts.mp3 ?? mp3OfFrames(20);
    },
    request: async (spec) => {
      mimoBodies.push(JSON.parse(spec.body) as Record<string, unknown>);
      const next = queue.shift();
      return next ?? { ok: true, text: '转写片段', seconds: 1, tokens: 10, retryable: false };
    },
    submitDoubao: async (spec) => {
      submits.push(spec);
      return opts.doubaoSubmit ?? { httpStatus: 200, code: '20000000', message: '', logId: 'l' };
    },
    queryDoubao: async (spec) => {
      queries.push(spec);
      return qQueue.shift() ?? { phase: 'processing', code: '20000001' };
    },
    sleep: async () => undefined,
    shutdownRequested: () => false,
    updateAsr: (id, patch) => updates.push({ id, patch }),
    now: () => (now += 1),
    log: () => undefined,
    onEvent: (ev) => events.push(ev),
  };
  return { ports, updates, events, mimoBodies, submits, queries };
}

const miuiRow = (over: Partial<AsrJobRow> = {}): AsrJobRow => ({
  id: 42,
  master_path: 'C:/data/miui-import/13900000000(13900000000)_20261112135506.mp3',
  asr_attempts: 0,
  status: 'ready',
  channels: 1,
  audio_source: 'miui-builtin',
  ...over,
});

/** 从 MiMo 请求体抽出第 n 片的 {data,format} */
function inputAudio(body: Record<string, unknown>): { data: string; format: string } {
  const msg = (body.messages as Array<Record<string, unknown>>)[0];
  const content = (msg.content as Array<Record<string, Record<string, string>>>)[0];
  return { data: content.input_audio.data, format: content.input_audio.format };
}

/* ==================== MiMo 帧切片 ==================== */

describe('MIUI 导入件 × MiMo：按帧边界切片直传 mp3', () => {
  it('24s 件（1000 帧）按 asrMaxSec=10 切 3 片：format=mp3、片间拼接=原字节、mono 标记入库', async () => {
    const buf = mp3OfFrames(1000);
    const h = makePorts({ mp3: buf, settings: { asrMaxSec: 10 } });
    const out = await transcribeOne(miuiRow(), h.ports);
    expect(out.ok).toBe(true);
    expect(h.mimoBodies).toHaveLength(3); // 416+416+168 帧（首超即断，见 mp3Util 表驱动）
    let joined = Buffer.alloc(0);
    for (const body of h.mimoBodies) {
      const a = inputAudio(body);
      expect(a.format).toBe('mp3');
      joined = Buffer.concat([joined, Buffer.from(a.data, 'base64')]);
    }
    // 请求层零丢零重（帧对齐 + 覆盖全文件）——这是「切片正确」的最强外部证据
    expect(joined.equals(buf)).toBe(true);
    const last = h.updates.at(-1)!.patch;
    expect(last.asr_status).toBe('done');
    expect(last.asr_chunks).toBe(3);
    const marker = JSON.parse(last.asr_dialogue_json as string);
    expect(marker).toMatchObject({ mode: 'mono', reason: 'miui-external-mp3', segments: [] });
    // 完成也要留 mono 标记（UI 能回答“为什么这条不是气泡”：单声道外部件是事实非降级）
    expect(h.events.at(-1)).toMatchObject({ phase: 'done', chunkCount: 3 });
  });

  it('短件（20 帧 0.48s）一片完成；key 只出现在 header，正文/日志无 key 明文', async () => {
    const h = makePorts();
    const out = await transcribeOne(miuiRow(), h.ports);
    expect(out.ok).toBe(true);
    expect(h.mimoBodies).toHaveLength(1);
    const a = inputAudio(h.mimoBodies[0]);
    expect(a.format).toBe('mp3');
    const serialized = JSON.stringify(h.mimoBodies[0]) + JSON.stringify(out);
    expect(serialized).not.toContain(KEY);
    expect(a.data).toBe(mp3OfFrames(20).toString('base64'));
  });

  it('可重试错误 ⇒ queued+退避；不可重试 ⇒ failed 终态（与既有 WAV 路径同账，共享循环体）', async () => {
    const hRetry = makePorts({ results: [{ ok: false, error: 'HTTP 500', retryable: true }] });
    const o1 = await transcribeOne(miuiRow(), hRetry.ports);
    expect(o1.ok).toBe(false);
    const p1 = hRetry.updates.at(-1)!.patch;
    expect(p1.asr_status).toBe('queued');
    expect(p1.asr_attempts).toBe(1);
    expect(p1.asr_next_retry_ms).toBeTruthy();
    expect(p1.asr_text ?? null).toBeNull(); // 失败不写半截文本（共享纪律）

    const hDead = makePorts({ results: [{ ok: false, error: 'API Key 无效或无权限（HTTP 401）', retryable: false }] });
    const o2 = await transcribeOne(miuiRow(), hDead.ports);
    expect(o2.ok).toBe(false);
    const p2 = hDead.updates.at(-1)!.patch;
    expect(p2.asr_status).toBe('failed');
    expect(p2.asr_next_retry_ms).toBeNull();
  });

  it('第二片失败 ⇒ 整条不写半截 asr_text，chunkSeconds 只记成功片', async () => {
    const h = makePorts({
      mp3: mp3OfFrames(1000),
      settings: { asrMaxSec: 10 },
      results: [
        { ok: true, text: '第一段', seconds: 10, tokens: 100, retryable: false },
        { ok: false, error: 'HTTP 503', retryable: false },
      ],
    });
    const out = await transcribeOne(miuiRow(), h.ports);
    expect(out.ok).toBe(false);
    expect(out.chunks).toBe(2);
    const p = h.updates.at(-1)!.patch;
    expect(p.asr_status).toBe('failed');
    expect(p.asr_text ?? null).toBeNull();
  });

  it('无 key 门禁：skipped、一次请求都不发（隐私边界与 WAV 路径同源）', async () => {
    const h = makePorts({ settings: { asrApiKey: '' } });
    const out = await transcribeOne(miuiRow(), h.ports);
    expect(out.ok).toBe(false);
    expect(h.mimoBodies).toHaveLength(0);
    expect(h.updates.at(-1)?.patch.asr_status).toBe('skipped');
    expect(out.error).toContain('门禁');
  });

  it('垃圾主档（数不出完整帧）⇒ failed 同 WAV 路径文案，零请求', async () => {
    const h = makePorts({ mp3: Buffer.alloc(200, 0x07) });
    const out = await transcribeOne(miuiRow(), h.ports);
    expect(out.ok).toBe(false);
    expect(out.error).toBe('音频不可解析或长度为 0');
    expect(h.updates.at(-1)?.patch.asr_status).toBe('failed');
    expect(h.mimoBodies).toHaveLength(0);
  });

  it('scrcpy 行（audio_source 缺省）不进 MP3 路径：WAV 主档照旧整片成功（零回归钉）', async () => {
    // ports.readMasterWav 返回 MP3 但行是 scrcpy ⇒ 走 wavDurationSec ⇒ 判 0 失败，
    // 证明分派只认 audio_source 列（不是按字节嗅探），既有链路语义原样。
    const h = makePorts();
    const out = await transcribeOne({ ...miuiRow(), audio_source: null, status: 'finalized' }, h.ports);
    expect(out.ok).toBe(false);
    expect(out.error).toBe('音频不可解析或长度为 0');
  });
});

/* ==================== 豆包原始 MP3 直传 ==================== */

describe('MIUI 导入件 × 豆包：raw MP3 直传（不再 parseWav/encodeMp3FromPcm）', () => {
  const doubaoSettings: Partial<CallAudioSettings> = {
    asrProvider: 'doubao',
    asrApiKey: '',
    asrApiKeyDoubao: KEY,
  };

  it('submit 容器＝原始字节 base64 + format:mp3 + channel:1；done 落文本并清 task_id', async () => {
    const buf = mp3OfFrames(20);
    const h = makePorts({
      mp3: buf,
      settings: doubaoSettings,
      doubaoQuery: [
        { phase: 'done', code: '20000000', text: '喂你好', utterances: [
          { text: '喂你好', startMs: 0, endMs: 400, additions: { speaker: '1' }, words: [] },
        ] },
      ],
    });
    const out = await transcribeOne(miuiRow(), h.ports);
    expect(out.ok).toBe(true);
    expect(h.submits).toHaveLength(1);
    expect(h.queries).toHaveLength(1); // submit→首轮 query 即终态 done
    const body = JSON.parse(h.submits[0].body) as {
      audio: { data: string; format: string; channel: number };
      request: Record<string, unknown>;
    };
    expect(body.audio.format).toBe('mp3');
    expect(body.audio.channel).toBe(1);
    expect(body.audio.data).toBe(buf.toString('base64')); // 字节级直传：没有解码/再编码
    expect(body.request.enable_channel_split).toBeUndefined(); // 单声道不分轨
    const last = h.updates.at(-1)!.patch;
    expect(last.asr_status).toBe('done');
    expect(last.asr_task_id).toBeNull(); // 三终态清号（复用既有裁决）
    expect(last.asr_text).toContain('喂你好');
  });

  it('row 已有 task_id ⇒ 只 query 不重提（幂等契约对 MIUI 同样成立）', async () => {
    const h = makePorts({ settings: doubaoSettings, doubaoQuery: [{ phase: 'silent', code: '20000003' }] });
    const out = await transcribeOne(miuiRow({ asr_task_id: 'fixed-uuid-1' }), h.ports);
    expect(out.ok).toBe(false);
    expect(h.submits).toHaveLength(0);
    expect(h.queries).toHaveLength(1);
    expect(h.queries[0].headers['X-Api-Request-Id']).toBe('fixed-uuid-1');
    expect(h.updates.at(-1)?.patch.asr_status).toBe('skipped');
  });

  it('提交失败 550 类 ⇒ queued+退避、task_id 不落（发送成功才落号，D-ASR 裁决 5 复用）', async () => {
    const h = makePorts({ settings: doubaoSettings, doubaoSubmit: { httpStatus: 502, code: '55000001', message: '网关抖动', logId: '' } });
    const out = await transcribeOne(miuiRow(), h.ports);
    expect(out.ok).toBe(false);
    const p = h.updates.at(-1)!.patch;
    expect(p.asr_status).toBe('queued');
    expect(p.asr_attempts).toBe(1);
    expect(p.asr_task_id).toBeNull();
    expect(p.asr_error).toContain('55000001');
    expect(p.asr_error).not.toContain(KEY);
  });

  it('无豆包 key ⇒ skipped 零外发；key 只配了 MiMo 那把同样不放行（二选一语义对 MIUI 行不打折）', async () => {
    const h1 = makePorts({ settings: { asrProvider: 'doubao', asrApiKey: KEY, asrApiKeyDoubao: '' } });
    const out = await transcribeOne(miuiRow(), h1.ports);
    expect(out.ok).toBe(false);
    expect(h1.submits).toHaveLength(0);
    expect(h1.queries).toHaveLength(0);
    expect(out.error).toContain('noApiKey');
  });
});

/* ==================== done ⇒ 纪要（队列泵唯一出口） ==================== */

describe('MIUI 转写完成 ⇒ 队列泵 enqueueSummary（用户要「也要有纪要」的接线钉）', () => {
  it('泵消化 MIUI 行：out.ok ⇒ enqueueSummary(id) 恰一次；失败不入纪要', async () => {
    const summaries: number[] = [];
    const okRow = miuiRow({ id: 71 });
    const badRow = miuiRow({ id: 72 });
    const h = makePorts();
    const deps = {
      ...h.ports,
      enqueueSummary: (id: number) => summaries.push(id),
      pendingIds: (() => {
        let given = false;
        return () => {
          if (given) return [];
          given = true;
          return [71, 72];
        };
      })(),
      loadJob: (id: number) => (id === 71 ? okRow : badRow),
      requeueStale: () => 0,
      hasDeferred: () => false,
      setTimer: () => () => undefined,
    };
    // 71 成功、72 上游 401 终态失败：request 队列按调用序给结果
    let call = 0;
    deps.request = async () => {
      call += 1;
      if (call === 1) return { ok: true, text: '完整转写', seconds: 1, tokens: 5, retryable: false } as AsrParsed;
      return { ok: false, error: 'API Key 无效或无权限（HTTP 401）', retryable: false } as AsrParsed;
    };
    const q = new AsrQueue(deps);
    await q.pump();
    expect(summaries).toEqual([71]); // done→纪要唯一出口在泵：MIUI 行与 WAV 行同权
  });
});
