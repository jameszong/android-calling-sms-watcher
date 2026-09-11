/**
 * ASR 队列单测：**零网络、零设备**，fetch/文件/DB 全注入。
 *
 * 守的门禁线：
 *  - 三重门禁缺一即 `skipped`，且**一次请求都不发**（隐私边界）；
 *  - 401/403 不重试，429 退避加倍，最多 3 次尝试；
 *  - 任一分片失败时**不得写入半截 asr_text**；
 *  - 任何落库/日志文本里不得出现 API Key 明文。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  AsrQueue,
  MAX_ASR_ATTEMPTS,
  backoffMs,
  isRateLimited,
  joinChunkTexts,
  resolveGating,
  shouldRetry,
  transcribeOne,
  type AsrJobRow,
  type AsrPorts,
  type AsrProgressEvent,
} from '../src/callAudio/asrQueue.js';
import type { AsrPatch } from '../src/db/callRecordingService.js';
import { encodeWav } from '../src/callAudio/wavUtil.js';
import type { AsrParsed } from '../src/callAudio/mimoAsr.js';
import type { CallAudioSettings } from '../src/db/types.js';

const KEY = 'sk-secret-ABCDEFGH1234';

/** 造一段 n 秒的 16k 单声道正弦 WAV（有真实能量，不是静音） */
function wavOf(seconds: number, rate = 16000): Buffer {
  const n = Math.round(seconds * rate);
  const s = new Int16Array(n);
  for (let i = 0; i < n; i++) s[i] = Math.round(Math.sin((2 * Math.PI * 300 * i) / rate) * 6000);
  return encodeWav(s, rate, 1);
}

function okParsed(text: string, seconds = 1): AsrParsed {
  return { ok: true, text, seconds, tokens: 10, retryable: false };
}

interface Harness {
  ports: AsrPorts;
  updates: Array<{ id: number; patch: AsrPatch }>;
  events: AsrProgressEvent[];
  specs: Array<{ url: string; body: string; headers: Record<string, string> }>;
  now: number;
}

function makePorts(opts: {
  settings?: Partial<CallAudioSettings>;
  wav?: Buffer | null;
  results?: AsrParsed[];
  now?: number;
} = {}): Harness {
  const updates: Array<{ id: number; patch: AsrPatch }> = [];
  const events: AsrProgressEvent[] = [];
  const specs: Harness['specs'] = [];
  const queue = [...(opts.results ?? [])];
  const settings: Partial<CallAudioSettings> = {
    asrEnabled: true,
    asrConsentAt: '2026-09-11 10:00:00',
    asrApiKey: KEY,
    ...opts.settings,
  };
  let now = opts.now ?? 1_000;
  const ports: AsrPorts = {
    loadSettings: () => settings,
    readMasterWav: () => {
      if (opts.wav === null) throw new Error('ENOENT: master 文件不存在');
      return opts.wav ?? wavOf(3);
    },
    request: async (spec) => {
      specs.push(spec as unknown as Harness['specs'][number]);
      const next = queue.shift();
      return next ?? okParsed('默认转写结果');
    },
    updateAsr: (id, patch) => updates.push({ id, patch }),
    now: () => {
      now += 1;
      return now;
    },
    log: () => undefined,
    onEvent: (ev) => events.push(ev),
  };
  return { ports, updates, events, specs, now };
}

const row = (over: Partial<AsrJobRow> = {}): AsrJobRow => ({
  id: 7,
  master_path: 'D:/x/master.wav',
  asr_attempts: 0,
  status: 'finalized',
  ...over,
});

/* ============================ 纯函数 ============================ */

describe('resolveGating 三重门禁', () => {
  const ok = { asrEnabled: true, asrConsentAt: 't', asrApiKey: 'k' };
  it.each([
    ['三项齐备', ok, true, ''],
    ['开关关闭', { ...ok, asrEnabled: false }, false, 'asrDisabled'],
    ['未勾合规确认', { ...ok, asrConsentAt: '' }, false, 'noConsent'],
    ['确认串是空白', { ...ok, asrConsentAt: '   ' }, false, 'noConsent'],
    ['没有 key', { ...ok, asrApiKey: '' }, false, 'noApiKey'],
    ['key 是空白', { ...ok, asrApiKey: '  ' }, false, 'noApiKey'],
    ['什么都没配', {}, false, 'asrDisabled'],
  ])('%s → allowed=%s reason=%s', (_name, s, allowed, reason) => {
    const g = resolveGating(s as Partial<CallAudioSettings>);
    expect(g.allowed).toBe(allowed);
    expect(g.reason).toBe(reason);
  });
});

describe('backoffMs 指数退避', () => {
  it.each([
    [1, 2_000],
    [2, 8_000],
    [3, 20_000],
    [4, 20_000], // 越界钳到最长一档，不无限增长
    [0, 2_000],
    [-5, 2_000],
  ])('第 %i 次失败 → %i ms', (n, ms) => {
    expect(backoffMs(n)).toBe(ms);
  });
  it.each([
    [1, 4_000],
    [2, 16_000],
    [3, 40_000],
  ])('429 时加倍：第 %i 次 → %i ms', (n, ms) => {
    expect(backoffMs(n, { rateLimited: true })).toBe(ms);
  });
});

describe('shouldRetry / isRateLimited', () => {
  it('retryable=false 绝不重试（401/403/结构异常）', () => {
    expect(shouldRetry({ retryable: false }, 1)).toBe(false);
  });
  it('超过 MAX_ASR_ATTEMPTS 不再重试', () => {
    expect(shouldRetry({ retryable: true }, MAX_ASR_ATTEMPTS)).toBe(false);
    expect(shouldRetry({ retryable: true }, MAX_ASR_ATTEMPTS - 1)).toBe(true);
  });
  it.each([
    ['请求过于频繁（HTTP 429）', true],
    ['rate limit exceeded', true],
    ['HTTP 500', false],
    [null, false],
  ])('isRateLimited(%s) = %s', (msg, want) => {
    expect(isRateLimited(msg as string | null)).toBe(want);
  });
});

describe('joinChunkTexts', () => {
  it.each([
    [['a', 'b'], 'a\nb'],
    [['a', '', null, '  ', 'b'], 'a\nb'],
    [[], ''],
    [['  hi  '], 'hi'],
  ])('%j → %s', (parts, want) => {
    expect(joinChunkTexts(parts as Array<string | null>)).toBe(want);
  });
});

/* ============================ transcribeOne ============================ */

describe('transcribeOne 门禁', () => {
  it('门禁不过时一次请求都不发，且标 skipped', async () => {
    const h = makePorts({ settings: { asrEnabled: false } });
    const out = await transcribeOne(row(), h.ports);
    expect(h.specs).toHaveLength(0);
    expect(out.ok).toBe(false);
    expect(h.updates.at(-1)?.patch.asr_status).toBe('skipped');
    expect(out.error).toContain('门禁');
  });

  it('master_path 为空 → failed 且不发请求', async () => {
    const h = makePorts();
    const out = await transcribeOne(row({ master_path: null }), h.ports);
    expect(h.specs).toHaveLength(0);
    expect(h.updates.at(-1)?.patch.asr_status).toBe('failed');
    expect(out.error).toContain('路径');
  });

  it('主档文件读不到 → failed，不重试轰炸', async () => {
    const h = makePorts({ wav: null });
    const out = await transcribeOne(row(), h.ports);
    expect(out.ok).toBe(false);
    expect(h.updates.at(-1)?.patch.asr_next_retry_ms).toBeFalsy();
  });

  it('音频长度为 0 → failed', async () => {
    const h = makePorts({ wav: encodeWav(new Int16Array(0), 16000, 1) });
    const out = await transcribeOne(row(), h.ports);
    expect(h.specs).toHaveLength(0);
    expect(out.error).toMatch(/长度|不可解析/);
  });
});

describe('transcribeOne 成功路径', () => {
  it('3 秒音频单片完成，写回文本与用量', async () => {
    const h = makePorts({ results: [okParsed('你好，欢迎拨打上海法院幺二三六八热线', 3)] });
    const out = await transcribeOne(row(), h.ports);
    expect(out.ok).toBe(true);
    expect(h.specs).toHaveLength(1);
    const last = h.updates.at(-1)!.patch;
    expect(last.asr_status).toBe('done');
    expect(last.asr_text).toContain('幺二三六八');
    expect(last.asr_chunks).toBe(1);
    expect(last.asr_completed_at).toBeTruthy();
    expect(out.text).toContain('热线');
  });

  it('400 秒音频按 ≤180s 分 3 片，顺序拼接', async () => {
    const h = makePorts({
      wav: wavOf(400),
      results: [okParsed('第一段'), okParsed('第二段'), okParsed('第三段')],
    });
    const out = await transcribeOne(row(), h.ports);
    expect(h.specs).toHaveLength(3);
    expect(out.text).toBe('第一段\n第二段\n第三段');
    expect(h.updates.at(-1)?.patch.asr_chunks).toBe(3);
    expect(h.updates.at(-1)?.patch.asr_tokens).toBe(30);
  });

  it('事件序列完整：start → chunk-start/done → done', async () => {
    const h = makePorts({ results: [okParsed('x')] });
    await transcribeOne(row(), h.ports);
    const phases = h.events.map((e) => e.phase);
    expect(phases).toEqual(['start', 'chunk-start', 'chunk-done', 'done']);
  });
});

describe('transcribeOne 失败与重试', () => {
  it('401 不重试，直接终态', async () => {
    const h = makePorts({
      results: [{ ok: false, error: 'API Key 无效或无权限（HTTP 401）', retryable: false }],
    });
    const out = await transcribeOne(row(), h.ports);
    expect(out.ok).toBe(false);
    const p = h.updates.at(-1)!.patch;
    expect(p.asr_status).toBe('failed');
    expect(p.asr_next_retry_ms).toBeNull();
    expect(p.asr_attempts).toBe(1);
  });

  it('500 可重试：queued + now+2s，且 attempts 递增', async () => {
    const h = makePorts({ results: [{ ok: false, error: 'HTTP 500', retryable: true }] });
    await transcribeOne(row(), h.ports);
    const p = h.updates.at(-1)!.patch;
    expect(p.asr_status).toBe('queued');
    expect(Number(p.asr_next_retry_ms)).toBeGreaterThan(h.now + 1_000);
    expect(p.asr_attempts).toBe(1);
  });

  it('429 退避加倍（比 500 更久）', async () => {
    const a = makePorts({ results: [{ ok: false, error: 'HTTP 500', retryable: true }] });
    const b = makePorts({ results: [{ ok: false, error: '请求过于频繁（HTTP 429）', retryable: true }] });
    await transcribeOne(row(), a.ports);
    await transcribeOne(row(), b.ports);
    const d500 = Number(a.updates.at(-1)!.patch.asr_next_retry_ms) - a.now;
    const d429 = Number(b.updates.at(-1)!.patch.asr_next_retry_ms) - b.now;
    expect(d429).toBeGreaterThan(d500);
  });

  it('已是最后一次尝试 → 终态 failed', async () => {
    const h = makePorts({ results: [{ ok: false, error: 'HTTP 503', retryable: true }] });
    await transcribeOne(row({ asr_attempts: MAX_ASR_ATTEMPTS - 1 }), h.ports);
    const p = h.updates.at(-1)!.patch;
    expect(p.asr_status).toBe('failed');
    expect(p.asr_attempts).toBe(MAX_ASR_ATTEMPTS);
  });

  it('第 2 片失败时不得写入半截 asr_text', async () => {
    const h = makePorts({
      wav: wavOf(400),
      results: [okParsed('第一段'), { ok: false, error: 'HTTP 500', retryable: false }],
    });
    const out = await transcribeOne(row(), h.ports);
    expect(out.ok).toBe(false);
    for (const u of h.updates) {
      expect(u.patch.asr_text).toBeUndefined();
    }
  });

  it('错误信息里绝不出现 API Key 明文', async () => {
    const h = makePorts({
      results: [{ ok: false, error: `上游拒绝：${KEY}`, retryable: false }],
    });
    await transcribeOne(row(), h.ports);
    const dump = JSON.stringify(h.updates) + JSON.stringify(h.events);
    expect(dump).not.toContain(KEY);
  });
});

/* ============================ 队列 ============================ */

describe('AsrQueue', () => {
  let fired: Array<() => void>;
  let calls: number[];
  let busy: Set<number>;

  beforeEach(() => {
    fired = [];
    calls = [];
    busy = new Set();
  });

  function makeQueue(opts: { pending?: number[][]; jobs?: Record<number, AsrJobRow>; requeued?: number } = {}) {
    const pendingBatches = opts.pending ?? [[]];
    let pumpCount = 0;
    const deps = {
      ...makePorts().ports,
      pendingIds: () => pendingBatches[Math.min(pumpCount++, pendingBatches.length - 1)],
      loadJob: (id: number) => opts.jobs?.[id] ?? row({ id }),
      requeueStale: () => opts.requeued ?? 0,
      hasDeferred: () => false,
      setTimer: (_ms: number, run: () => void) => {
        fired.push(run);
        return () => undefined;
      },
      updateAsr: (_id: number, patch: AsrPatch) => {
        calls.push(1);
        void patch;
      },
    };
    return new AsrQueue(deps, { limit: 5 });
  }

  it('start 会恢复上次遗留的 running 并返回条数', async () => {
    const q = makeQueue({ requeued: 3 });
    const res = q.start();
    expect(res.requeued).toBe(3);
    expect(fired.length).toBeGreaterThan(0);
    q.stop();
  });

  it('enqueue 去重：同一个 id 不会跑两遍', async () => {
    let ran = 0;
    const deps = {
      ...makePorts({ results: [okParsed('a')] }).ports,
      request: async () => {
        ran++;
        return okParsed('a');
      },
      pendingIds: () => [],
      loadJob: (id: number) => row({ id }),
      requeueStale: () => 0,
      hasDeferred: () => false,
      setTimer: () => () => undefined,
    };
    const q = new AsrQueue(deps);
    q.enqueue(11);
    q.enqueue(11);
    q.enqueue(11);
    expect(q.pending).toEqual([11]);
    await q.pump();
    expect(ran).toBe(1);
  });

  it('串行：一次 pump 按队列顺序处理完，且 processingId 只在处理中非空', async () => {
    const order: number[] = [];
    const deps = {
      ...makePorts().ports,
      request: async () => {
        // 取“当前正在处理哪条”而不是写字面量：这样 [id, id, id, id] 才能
        // 真正证明“load → 请求”严格交替、第=2 条没和第=1 条并发。
        // （原先这里 push(1) 是个常量，导致断言 [1,1,2,2] 其实是错的，
        // 只是这个用例以前从未被执行到——泵死循环把后面的用例全 OOM 掉了。）
        order.push(q.processingId ?? -1);
        return okParsed('t');
      },
      loadJob: (id: number) => {
        order.push(id);
        return row({ id });
      },
      pendingIds: () => [],
      requeueStale: () => 0,
      hasDeferred: () => false,
      setTimer: () => () => undefined,
    };
    const q = new AsrQueue(deps);
    q.enqueue(1);
    q.enqueue(2);
    busy.add(1);
    await q.pump();
    expect(order).toEqual([1, 1, 2, 2]); // 每条 id 紧接自己的请求 → 严格串行
    expect(q.processingId).toBeNull();
    expect(q.pending).toEqual([]);
  });

  it('本地队列空时向 DB 补一批（进程重启后靠这个恢复）', async () => {
    const seen: number[] = [];
    const deps = {
      ...makePorts().ports,
      // 真实语义：转写完成后行会离开 pendingAsrIds，所以只补一批就得空。
      // （写成恒返回 [21,22] 会退化为死循环——另见下面那条防死循环回归用例。）
      pendingIds: (() => {
        let given = false;
        return () => {
          if (given) return [];
          given = true;
          return [21, 22];
        };
      })(),
      loadJob: (id: number) => {
        seen.push(id);
        return row({ id });
      },
      requeueStale: () => 0,
      hasDeferred: () => false,
      setTimer: () => () => undefined,
    };
    const q = new AsrQueue(deps);
    await q.pump();
    expect(seen).toContain(21);
    expect(seen).toContain(22);
  });


  /**
   * 防死循环回归（真实事故）：之前 pump() 在 pendingIds 反复返回同一批时无限重泵，
   * updateAsr 记录无界增长直接把 vitest 子进程 OOM 打爆（表现是“worker exited
   * unexpectedly”，而不是“测试失败”）。生产环境同样会内存打满，所以必须锁住。
   */
  it('pendingIds 反复返回同一批也必须终止（防无界重泵）', async () => {
    let loads = 0;
    const deps = {
      ...makePorts().ports,
      pendingIds: () => [21, 22],   // 故意永不排空
      loadJob: (id: number) => { loads += 1; return row({ id }); },
      requeueStale: () => 0,
      hasDeferred: () => false,
      setTimer: () => () => undefined,
    };
    const q = new AsrQueue(deps);
    await q.pump();                 // 能返回就是胜利：不能永久 spin
    expect(loads).toBe(2);          // 本轮每个 id 只尝试一次
    expect(q.busy).toBe(false);
  });

  it('stop 之后 pump 不再处理', async () => {
    const deps = {
      ...makePorts().ports,
      pendingIds: () => [31],
      loadJob: (id: number) => row({ id }),
      requeueStale: () => 0,
      hasDeferred: () => false,
      setTimer: () => () => undefined,
    };
    const q = new AsrQueue(deps);
    q.start();
    q.stop();
    await q.pump();
    expect(q.pending).toEqual([]);
  });
});
