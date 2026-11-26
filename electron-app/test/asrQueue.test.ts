/**
 * ASR 队列单测：**零网络、零设备**，fetch/文件/DB 全注入。
 *
 * 守的门禁线：
 *  - 三重门禁缺一即 `skipped`，且**一次请求都不发**（隐私边界）；
 *  - 401/403 不重试，429 退避加倍，最多 3 次尝试；
 *  - 任一分片失败时**不得写入半截 asr_text**；
 *  - 任何落库/日志文本里不得出现 API Key 明文。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { CREATE_CASES_TABLE } from '../src/db/schema.js';
import { setTestDbPath } from '../src/db/connection';
import { ensureCallRecordingSchema, getCallRecording } from '../src/db/callRecordingService.js';
import {
  AsrQueue,
  ASR_POLL_TICK_MS,
  MAX_ASR_ATTEMPTS,
  backoffMs,
  isRateLimited,
  joinChunkTexts,
  napInterruptible,
  planAsrTaskResetForSettingsChange,
  resolveGating,
  shouldRetry,
  transcribeOne,
  type AsrJobRow,
  type AsrPorts,
  type AsrProgressEvent,
} from '../src/callAudio/asrQueue.js';
import type { AsrPatch } from '../src/db/callRecordingService.js';
import { asrRunKey, parseAsrLanguageSetting } from '../src/callAudio/asrLanguage.js';
import type { AsrLanguageSetting, AsrProviderId } from '../src/callAudio/asrLanguage.js';

// bootstrap.ts 顶层 import electron；P0-4 的接线用例（loadJob / callAudioTranscribe /
// callAudioWriteSettings）动态 import 它 ⇒ 假 electron 足够，不启动任何服务/窗口。
vi.mock('electron', () => ({
  app: { getAppPath: () => '/fake/app', getPath: () => '/tmp/fake-userdata', isPackaged: false },
  BrowserWindow: class {
    static getAllWindows(): unknown[] { return []; }
  },
  shell: { openPath: () => undefined },
}));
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
  /** asrLanguageRaw：P0-2 起生产装配会带出的原始 KV 串（可为脏值） */
  settings?: Partial<CallAudioSettings> & { asrLanguageRaw?: string };
  wav?: Buffer | null;
  results?: AsrParsed[];
  now?: number;
} = {}): Harness {
  const updates: Array<{ id: number; patch: AsrPatch }> = [];
  const events: AsrProgressEvent[] = [];
  const specs: Harness['specs'] = [];
  const queue = [...(opts.results ?? [])];
  const settings: Partial<CallAudioSettings> & { asrLanguageRaw?: string } = {
    asrEnabled: true,
    // 既有用例测的是 MiMo 路径：harness 默认 mimo，需要测豆包的用例显式覆盖
    asrProvider: 'mimo',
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

describe('resolveGating 三重门禁（D-ASR：二选一、无回退链）', () => {
  const ok = { asrEnabled: true, asrConsentAt: 't', asrProvider: 'mimo' as const, asrApiKey: 'k' };
  it.each([
    ['三项齐备（mimo：本家 key）', ok, true, ''],
    ['开关关闭', { ...ok, asrEnabled: false }, false, 'asrDisabled'],
    ['未勾合规确认', { ...ok, asrConsentAt: '' }, false, 'noConsent'],
    ['确认串是空白', { ...ok, asrConsentAt: '   ' }, false, 'noConsent'],
    ['没有 key', { ...ok, asrApiKey: '' }, false, 'noApiKey'],
    ['key 是空白', { ...ok, asrApiKey: '  ' }, false, 'noApiKey'],
    ['什么都没配', {}, false, 'asrDisabled'],
    // —— 门禁矩阵核心：provider × 本家/另一家/都没有 ——
    ['doubao：本家 doubao key 有 → 放行', { asrEnabled: true, asrConsentAt: 't', asrProvider: 'doubao', asrApiKeyDoubao: 'd-key' }, true, ''],
    ['doubao：只配了 MiMo 那把 → 不放行（二选一语义核心）', { asrEnabled: true, asrConsentAt: 't', asrProvider: 'doubao', asrApiKey: 'm-key' }, false, 'noApiKey'],
    ['doubao：两把都没有 → 不放行', { asrEnabled: true, asrConsentAt: 't', asrProvider: 'doubao' }, false, 'noApiKey'],
    ['mimo：本家 asrApiKey 有 → 放行', { asrEnabled: true, asrConsentAt: 't', asrProvider: 'mimo', asrApiKey: 'm-key' }, true, ''],
    ['mimo：只配了豆包那把 → 不放行', { asrEnabled: true, asrConsentAt: 't', asrProvider: 'mimo', asrApiKeyDoubao: 'd-key' }, false, 'noApiKey'],
    ['mimo：两把都有但本家空白 → 不放行（空白不算）', { asrEnabled: true, asrConsentAt: 't', asrProvider: 'mimo', asrApiKey: '  ', asrApiKeyDoubao: 'd-key' }, false, 'noApiKey'],
    ['默认供应商（未设 provider=doubao）：只有 MiMo key → 不放行', { asrEnabled: true, asrConsentAt: 't', asrApiKey: 'm-key' }, false, 'noApiKey'],
  ] as Array<[string, Partial<CallAudioSettings>, boolean, string]>)('%s → allowed=%s reason=%s', (_name, s, allowed, reason) => {
    const g = resolveGating(s);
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

  /* ---------- N1（2026-11-18）：wake() 唤醒空闲队列 ---------- */

  it('wake()：空闲后排程一次泵，从 pendingIds 补到 id 并处理（设置变更免重启补转）', async () => {
    const seen: number[] = [];
    const timerRuns: Array<() => void> = [];
    const deps = {
      ...makePorts().ports,
      pendingIds: (() => {
        let given = false;
        return () => (given ? [] : ((given = true), [55]));
      })(),
      loadJob: (id: number) => {
        seen.push(id);
        return row({ id });
      },
      requeueStale: () => 0,
      hasDeferred: () => false,
      setTimer: (_ms: number, run: () => void) => {
        timerRuns.push(run);
        return () => undefined;
      },
    };
    const q = new AsrQueue(deps);
    // 未 start 过的空闲队列：wake 仍应排程（与 enqueue 同通道，幂等）
    q.wake();
    expect(timerRuns.length).toBeGreaterThan(0);
    // 定时器回调触发 ⇒ 泵跑起来吃到 pendingIds 的 55
    timerRuns[timerRuns.length - 1]();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(seen).toContain(55);
  });

  it('wake() 幂等：排程在途时再 wake 不叠加（scheduled 闩）', () => {
    const timerRuns: Array<() => void> = [];
    const deps = {
      ...makePorts().ports,
      pendingIds: () => [],
      loadJob: (id: number) => row({ id }),
      requeueStale: () => 0,
      hasDeferred: () => false,
      setTimer: (_ms: number, run: () => void) => {
        timerRuns.push(run);
        return () => undefined;
      },
    };
    const q = new AsrQueue(deps);
    q.wake();
    q.wake();
    q.wake();
    expect(timerRuns).toHaveLength(1); // scheduled 闩挡掉重复排程
  });

  it('stop() 后 wake 不启动（shutdown 语义不变）', () => {
    const timerRuns: Array<() => void> = [];
    const deps = {
      ...makePorts().ports,
      pendingIds: () => [77],
      loadJob: (id: number) => row({ id }),
      requeueStale: () => 0,
      hasDeferred: () => false,
      setTimer: (_ms: number, run: () => void) => {
        timerRuns.push(run);
        return () => undefined;
      },
    };
    const q = new AsrQueue(deps);
    q.start();
    timerRuns.length = 0; // 清掉 start 自己排的那次
    q.stop();
    q.wake();
    expect(timerRuns).toHaveLength(0);
  });
});

/* ==================== 对话式转写（分轨分句：谁在何时说了什么） ==================== */

/** 12 秒立体声主档：左右各有 3 段、彼此间隔 2 秒 ⇒ 阶梯第一档仍切出 6 段（测断点续传用） */
function stereoMasterSixSegments(): Buffer {
  const rate = 16000;
  const n = 12 * rate;
  const s = new Int16Array(n * 2);
  const voiced = (t: number) => (t % 4) < 2;            // 每 4 秒里前 2 秒有声
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    s[i * 2] = voiced(t) ? Math.round(Math.sin((2 * Math.PI * 120 * i) / rate) * 7000) : 0;
    s[i * 2 + 1] = !voiced(t) ? Math.round(Math.sin((2 * Math.PI * 240 * i) / rate) * 7000) : 0;
  }
  return encodeWav(s, rate, 2);
}

/** 4 秒立体声主档：左 120Hz 只在 0–2s 有声，右 240Hz 只在 2–4s 有声 ⇒ 两个片段 */
function stereoMaster(): Buffer {
  const rate = 16000;
  const n = 4 * rate;
  const s = new Int16Array(n * 2);
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const l = t < 2 ? Math.sin((2 * Math.PI * 120 * i) / rate) * 7000 : 0;
    const r = t >= 2 ? Math.sin((2 * Math.PI * 240 * i) / rate) * 7000 : 0;
    s[i * 2] = Math.round(l);
    s[i * 2 + 1] = Math.round(r);
  }
  return encodeWav(s, rate, 2);
}

describe('transcribeOne 对话式转写路径', () => {
  it('coverage=stereo-self-peer + 开关开 ⇒ 按声道分片段逐句送，写 asr_dialogue_json', async () => {
    const h = makePorts({
      wav: stereoMaster(),
      results: [okParsed('我方第一句', 1), okParsed('对方第一句', 1), okParsed('我方第二句', 1), okParsed('对方第二句', 1)],
    });
    const out = await transcribeOne(
      row({ channels: 2, coverage: 'stereo-self-peer', voicedTotalSec: 40 }),
      h.ports,
    );
    const done = h.updates.find((u) => u.patch.asr_status === 'done');
    expect(done).toBeTruthy();
    const dlg = JSON.parse(String(done!.patch.asr_dialogue_json));
    expect(dlg.mode).toBe('dialogue');
    // 每个片段都带声道归属与时间坐标（气泡视图与「点气泡定位」全靠它）
    expect(dlg.segments.length).toBeGreaterThan(0);
    for (const s of dlg.segments) {
      expect([0, 1]).toContain(s.ch);
      expect(typeof s.startSec).toBe('number');
      expect(s.endSec).toBeGreaterThan(s.startSec);
      expect(s.text.trim().length).toBeGreaterThan(0);
    }
    expect(dlg.speakers).toEqual({ self: '我方', peer: '对方（对端）' });

    expect(dlg.mergeLabel).toContain('1.2');   // Q3=A：默认第一档
    // 请求次数 = 片段数（成本必须可核对）
    expect(dlg.requests).toBe(h.specs.length);
    expect(out.chunks).toBe(h.specs.length);
    // asr_text 仍是可读纯文本且带抬头：列表摘要与关键词 LIKE 不受影响
    expect(String(done!.patch.asr_text)).toMatch(/我方：|对方（对端）：/);
  });

  it('非可分离双声道 ⇒ 退回整片路径，并把原因写进 json（UI 要能回答「为什么不是气泡」）', async () => {
    const h = makePorts({ wav: stereoMaster() });
    await transcribeOne(row({ channels: 2, coverage: 'peer-only' }), h.ports);
    const done = h.updates.find((u) => u.patch.asr_status === 'done')!;
    const dlg = JSON.parse(String(done.patch.asr_dialogue_json));
    expect(dlg.mode).toBe('mono');
    expect(dlg.reason).toBe('not-stereo');
    expect(h.specs.length).toBe(1); // 整片只送一次
  });

  it('设置里关掉对话式转写 ⇒ 一次都不多送，reason=disabled', async () => {
    const h = makePorts({ wav: stereoMaster(), settings: { asrDialogue: false } });
    await transcribeOne(row({ channels: 2, coverage: 'stereo-self-peer', voicedTotalSec: 40 }), h.ports);
    const done = h.updates.find((u) => u.patch.asr_status === 'done')!;
    expect(JSON.parse(String(done.patch.asr_dialogue_json)).reason).toBe('disabled');
    expect(h.specs.length).toBe(1);
  });

  it('片段失败 ⇒ 保留已得片段并标 partial，排重试只补剩余段（Q5=A）', async () => {
    const h = makePorts({
      wav: stereoMaster(),
      results: [
        okParsed('第一句'),
        { ok: false, error: 'bad request', retryable: false } as AsrParsed,
      ],
    });
    const out = await transcribeOne(row({ channels: 2, coverage: 'stereo-self-peer', voicedTotalSec: 40 }), h.ports);
    expect(out.ok).toBe(false);
    const last = h.updates.filter((u) => u.patch.asr_status === 'failed' || u.patch.asr_status === 'queued').pop()!;
    expect(String(last.patch.asr_error)).toContain('段失败');
    // Q5=A：已成功的片段必须留下（钱已经花了），并标 partial —— 重试只补剩余片段
    const t = JSON.parse(String(last.patch.asr_dialogue_json));
    expect(t.mode).toBe('dialogue');
    expect(t.partial).toBe(true);
    expect(t.reason).toBe('asr-failed');
    expect(t.segments.length).toBeGreaterThan(0);
    expect(String(last.patch.asr_text)).toContain('我方');
    // 有进展 ⇒ 排 retry（不是终态 failed），并给出续跑提示
    expect(last.patch.asr_status).toBe('queued');
    expect(String(last.patch.asr_error)).toContain('重试只补剩余');
  });

  interface SavedDialogueJson {
    mode: string;
    partial?: boolean;
    reason?: string;
    runKey?: string;
    language?: string;
    plan: Array<{ ch: 0 | 1; startSec: number; endSec: number }>;
    segments: Array<{ ch: 0 | 1; startSec: number; endSec: number; text: string; rawSpeaker?: string }>;
  }
  const parseSaved = (json: string): SavedDialogueJson => JSON.parse(json) as SavedDialogueJson;
  const dialogueJobRow = (): AsrJobRow => ({
    id: 7, master_path: 'D:/x/master.wav', asr_attempts: 0, status: 'finalized',
    channels: 2, coverage: 'stereo-self-peer', voicedTotalSec: 24,
  } as AsrJobRow);

  /** 跑一次「第 2 段连续失败」的首轮，返回半途落库 JSON 供续跑/缓存隔离用例 */
  async function failedDialogueFirstRun(
    settings: Partial<CallAudioSettings> & { asrLanguageRaw?: string } = {},
  ): Promise<{ jobRow: AsrJobRow; plan: SavedDialogueJson; json: string; total: number }> {
    const first = makePorts({
      wav: stereoMasterSixSegments(),
      settings,
      results: [
        okParsed('第一句'),
        { ok: false, error: '临时网络错误', retryable: true } as AsrParsed,
        { ok: false, error: '临时网络错误', retryable: true } as AsrParsed,
      ],
    });
    const r1 = await transcribeOne(dialogueJobRow(), first.ports);
    expect(r1.ok).toBe(false);
    const saved = first.updates.filter((u) => u.patch.asr_dialogue_json).pop()!;
    const json = String(saved.patch.asr_dialogue_json);
    const plan = parseSaved(json);
    return { jobRow: dialogueJobRow(), json, plan, total: plan.plan.length };
  }

  /** 首轮半途 JSON ⇒ 继续跑完（全部片段请求成功） */
  async function resumeWith(
    json: string,
    settings: Partial<CallAudioSettings> & { asrLanguageRaw?: string } = {},
  ): Promise<{ specs: Harness['specs']; done: SavedDialogueJson; ok: boolean }> {
    const total = parseSaved(json).plan.length;
    const again = makePorts({
      wav: stereoMasterSixSegments(),
      settings,
      results: Array.from({ length: total }, () => okParsed('续跑补上')),
    });
    const out = await transcribeOne(
      { ...dialogueJobRow(), asr_dialogue_json: json, asr_attempts: 1 },
      again.ports,
    );
    const done = parseSaved(
      String(again.updates.filter((u) => u.patch.asr_dialogue_json).pop()!.patch.asr_dialogue_json),
    );
    return { specs: again.specs, done, ok: out.ok };
  }

  // Q5=A 的核心价值：第二次跑**只补没成功的段**，不重送已花钱拿到的内容
  it('失败后重试 ⇒ 已成功片段直接跳过，只请求剩余片段', async () => {
    const { jobRow, json, plan, total } = await failedDialogueFirstRun();
    expect(total).toBeGreaterThanOrEqual(4);
    expect(plan.segments).toHaveLength(1);
    expect(plan.partial).toBe(true);

    // 第二次：把已得的 json 当作行上现状传入（真实链路里它就在 DB 里）⇒ 只补剩下的
    const { specs, done, ok } = await resumeWith(json);
    expect(ok).toBe(true);
    // 关键断言：只请求剩下的 total-1 段，那 1 段已花钱的不重送
    expect(specs.length).toBe(total - 1);
    expect(done.segments).toHaveLength(total);
    expect(done.partial).toBe(false);
    expect(jobRow.id).toBe(7);
  });

  /* ---------- P0-4：runKey 缓存身份（partial 与 done 两次快照都带） ---------- */

  it('partial 与 done 两次快照都写 runKey/language；同 runKey 续跑只补缺段', async () => {
    const { json, plan, total } = await failedDialogueFirstRun();
    // runKey 唯一出处 = asrLanguage.asrRunKey（provider+有效语种+model+format）；
    // MiMo 对话路径的 format 恒 'wav'，model 取 cfg.asrModel（默认空串）
    const wantKey = asrRunKey('mimo', parseAsrLanguageSetting(undefined), '', 'wav');
    expect(plan.runKey).toBe(wantKey);
    expect(plan.language).toBe('auto');
    // 半途快照（partial）已带身份 ⇒ 同语种续跑能安全复用
    const { specs, done } = await resumeWith(json);
    expect(specs.length).toBe(total - 1);
    expect(done.runKey).toBe(wantKey);
    expect(done.language).toBe('auto');
    expect(done.segments).toHaveLength(total);
  });

  it('runKey 不同（语种变更）⇒ 旧片段全量重发，不跨语种复用', async () => {
    const { json, plan, total } = await failedDialogueFirstRun();
    expect(plan.segments).toHaveLength(1);
    // 首轮 auto，续跑 zh ⇒ runKey 变化（语种进入缓存身份）
    const { specs, done } = await resumeWith(json, { asrLanguage: 'zh' });
    expect(specs.length).toBe(total);                 // 一段都不复用
    expect(done.segments).toHaveLength(total);
    expect(done.segments.map((s) => s.text)).not.toContain('第一句');
    expect(done.runKey).toBe(asrRunKey('mimo', 'zh', '', 'wav'));
    expect(done.language).toBe('zh');
  });

  it('旧 JSON 无 runKey（升级前存量）⇒ 全量重发（发布说明的一次性费用）', async () => {
    const { json, total } = await failedDialogueFirstRun();
    const legacy = parseSaved(json);
    delete legacy.runKey;
    delete legacy.language;
    const { specs, done } = await resumeWith(JSON.stringify(legacy));
    expect(specs.length).toBe(total);
    expect(done.segments).toHaveLength(total);
    expect(done.runKey).toBe(asrRunKey('mimo', parseAsrLanguageSetting(undefined), '', 'wav'));
  });

  // Q6=A：数字静音不送云端（真机见过 peak=0 的 65 秒件被转成 2 个字的幻觉文本）
  it.each([
    ['coverage=silent', { coverage: 'silent' }],
    ['两声道 peak 全 0', { channelPeaks: [0, 0] }],
    ['测得人声 0 秒', { voicedTotalSec: 0 }],
  ])('%s ⇒ skipped 且一次请求都不发', async (_name, over) => {
    const h = makePorts({ wav: stereoMaster() });
    const out = await transcribeOne({ id: 7, master_path: 'D:/x/master.wav', asr_attempts: 0, status: 'finalized', ...over } as AsrJobRow, h.ports);
    expect(out.ok).toBe(false);
    expect(h.specs).toHaveLength(0);
    const skip = h.updates.find((u) => u.patch.asr_status === 'skipped')!;
    expect(String(skip.patch.asr_error)).toContain('有效语音|人声|'.slice(0, 0) || '不送云端转写');
    expect(JSON.parse(String(skip.patch.asr_dialogue_json)).reason).toBe('no-voice-skip');
  });

  it('channelStats 缺失（老数据）⇒ 不能当作「没语音」而静默跳过', async () => {
    const h = makePorts({ wav: stereoMaster() });
    await transcribeOne({ id: 7, master_path: 'D:/x/master.wav', asr_attempts: 0, status: 'finalized', channels: 1 } as AsrJobRow, h.ports);
    expect(h.specs.length).toBeGreaterThan(0);   // 整片路径照跑
  });
  it('门禁未过仍然一次都不发（对话路径不得绕过三重门禁）', async () => {
    const h = makePorts({ wav: stereoMaster(), settings: { asrApiKey: '' } });
    const out = await transcribeOne(row({ channels: 2, coverage: 'stereo-self-peer' }), h.ports);
    expect(out.ok).toBe(false);
    expect(h.specs).toHaveLength(0);
  });
});

/* ==================== 豆包路径：submit 幂等 + 轮询停机（D-ASR 裁决 5/6/7） ==================== */

import type {
  DoubaoQueryOutcome,
  DoubaoSubmitResult,
  DoubaoUtteranceInput,
  HttpRequestSpec,
} from '../src/callAudio/doubaoAsr';

// 中性假 key（修复轮 Tom D8/凭证卫生）：不用任何真实 key 的前缀做夹具
const DKEY = 'deadbeef-secret-uuid-0000';

const submitOk = (): DoubaoSubmitResult => ({ httpStatus: 200, code: '20000000', message: 'OK', logId: 'l' });
const submitErr = (code: string, message = 'boom'): DoubaoSubmitResult => ({ httpStatus: 200, code, message, logId: '' });
const queryDone = (utterances: DoubaoUtteranceInput[] = []): DoubaoQueryOutcome =>
  ({ phase: 'done', code: '20000000', text: '', utterances });
const queryProcessing = (): DoubaoQueryOutcome => ({ phase: 'processing', code: '20000001' });
const queryQueued = (): DoubaoQueryOutcome => ({ phase: 'queued', code: '20000003' });
const querySilent = (): DoubaoQueryOutcome => ({ phase: 'silent', code: '20000002' });

interface DoubaoHarness {
  ports: AsrPorts;
  updates: Array<{ id: number; patch: AsrPatch }>;
  events: AsrProgressEvent[];
  submitSpecs: HttpRequestSpec[];
  querySpecs: HttpRequestSpec[];
  /** 每次 sleep 实际请求的毫秒数（tick 分片可观察：修复轮 Tom D3） */
  sleepSlices: number[];
  /** 手动置位停机信号（模拟「sleep  await 期间才翻转」的时序） */
  stop: () => void;
  submitCalls: () => number;
  queryCalls: () => number;
}

/** 豆包假端口：submit/query 全注入，零网络；sleep 记录 tick 不真等 */
function makeDoubaoPorts(opts: {
  submit?: () => Promise<DoubaoSubmitResult>;
  query?: (round: number) => Promise<DoubaoQueryOutcome>;
  shutdownAfterRound?: number;
  /** asrLanguageRaw：P0-2 起生产装配会带出的原始 KV 串（可为脏值） */
  settings?: Partial<CallAudioSettings> & { asrLanguageRaw?: string };
  /** 第 N 次 sleep 返回时置位停机（精确测「≤1 tick 退出」） */
  stopAfterSleepTicks?: number;
  /** 时钟注入：测 30 分钟硬期限分支用（缺省每次 +1ms） */
  now?: () => number;
  /** 主档读口注入（D8-0）：缺省同步 Buffer；可给异步口测「生产异步读」路径 */
  readMasterWav?: () => Buffer | Promise<Buffer>;
} = {}): DoubaoHarness {
  const updates: Array<{ id: number; patch: AsrPatch }> = [];
  const events: AsrProgressEvent[] = [];
  const submitSpecs: HttpRequestSpec[] = [];
  const querySpecs: HttpRequestSpec[] = [];
  const sleepSlices: number[] = [];
  let submitCalls = 0;
  let queryCalls = 0;
  const settings: Partial<CallAudioSettings> & { asrLanguageRaw?: string } = {
    asrEnabled: true,
    asrProvider: 'doubao',
    asrConsentAt: '2026-09-22 10:00:00',
    asrApiKeyDoubao: DKEY,
    ...opts.settings,
  };
  let now = 1_000;
  let round = 0;
  let stopFlag = false;
  const ports: AsrPorts = {
    loadSettings: () => settings,
    readMasterWav: opts.readMasterWav ?? (() => wavOf(3)),
    request: async () => okParsed('不该走到 MiMo request'),
    submitDoubao: async (spec) => {
      submitCalls += 1;
      submitSpecs.push(spec);
      return opts.submit ? opts.submit() : submitOk();
    },
    queryDoubao: async (spec) => {
      queryCalls += 1;
      querySpecs.push(spec);
      round += 1;
      return opts.query ? opts.query(round) : queryDone();
    },
    shutdownRequested: () =>
      stopFlag || (opts.shutdownAfterRound !== undefined && round >= opts.shutdownAfterRound),
    sleep: async (ms) => {
      sleepSlices.push(ms);
      if (opts.stopAfterSleepTicks !== undefined && sleepSlices.length >= opts.stopAfterSleepTicks) {
        stopFlag = true;
      }
    },
    updateAsr: (id, patch) => updates.push({ id, patch }),
    now: opts.now ?? (() => ++now),
    log: () => undefined,
    onEvent: (ev) => events.push(ev),
  };
  return {
    ports, updates, events, submitSpecs, querySpecs, sleepSlices,
    stop: () => { stopFlag = true; },
    submitCalls: () => submitCalls,
    queryCalls: () => queryCalls,
  };
}

describe('豆包 submit 幂等（裁决 5：task_id 只在发送成功后落库）', () => {
  it('submit 成功前不写 asr_task_id；成功后立刻写，且与请求头 X-Api-Request-Id 同值', async () => {
    const h = makeDoubaoPorts();
    await transcribeOne(row(), h.ports);
    // 第 1 条更新 = running 预写：不得携带 task_id（旧实现先发后写 ⇒ 瞬时网络错永卡假任务）
    expect(h.updates[0].patch.asr_status).toBe('running');
    expect(h.updates[0].patch.asr_requested_at).toBeTruthy();
    expect(h.updates[0].patch.asr_task_id).toBeUndefined();
    // submit 成功后、进入轮询前的那条更新 = 只写 task_id
    expect(h.updates[1].patch.asr_task_id).toBe(h.submitSpecs[0].headers['X-Api-Request-Id']);
  });

  it('瞬时网络错（空 code）→ queued + attempts=1 + 退避，且 task_id 显式清空、不发 query', async () => {
    const h = makeDoubaoPorts({ submit: async () => submitErr('', '提交失败：fetch failed') });
    const out = await transcribeOne(row(), h.ports);
    expect(out.ok).toBe(false);
    expect(h.queryCalls()).toBe(0);
    const p = h.updates.at(-1)!.patch;
    expect(p.asr_status).toBe('queued');
    expect(p.asr_attempts).toBe(1);
    expect(p.asr_next_retry_ms).toBeTypeOf('number');
    expect(p.asr_task_id).toBeNull();
  });

  it('550 网关类可重试；45000010（key 无效）与 45000151（格式）终态 failed', async () => {
    for (const [code, want] of [['55000001', 'queued'], ['45000010', 'failed'], ['45000151', 'failed']] as const) {
      const h = makeDoubaoPorts({ submit: async () => submitErr(code, 'x') });
      await transcribeOne(row(), h.ports);
      expect(h.updates.at(-1)!.patch.asr_status).toBe(want);
    }
  });

  it('到尝试上限的瞬时错 → 终态 failed（与 MiMo 退避口径同出处）', async () => {
    const h = makeDoubaoPorts({ submit: async () => submitErr('', 'net') });
    await transcribeOne(row({ asr_attempts: MAX_ASR_ATTEMPTS - 1 }), h.ports);
    const p = h.updates.at(-1)!.patch;
    expect(p.asr_status).toBe('failed');
    expect(p.asr_attempts).toBe(MAX_ASR_ATTEMPTS);
    expect(p.asr_next_retry_ms).toBeNull();
  });

  it('错误文本入库前脱敏：豆包 key 明文不得出现', async () => {
    const h = makeDoubaoPorts({ submit: async () => submitErr('45000010', `X-Api-Key ${DKEY} invalid`) });
    await transcribeOne(row(), h.ports);
    const p = h.updates.at(-1)!.patch;
    expect(String(p.asr_error)).not.toContain(DKEY);
  });

  it('query 退避重试（queued）保留 task_id 续查；终态 failed 清 task_id 使手动重转重新提交', async () => {
    const qFail = (retryable: boolean): DoubaoQueryOutcome =>
      ({ phase: 'failed', code: retryable ? '55000001' : '45000004', message: 'x', retryable });
    const keep = makeDoubaoPorts({ query: async () => qFail(true) });
    await transcribeOne(row({ asr_task_id: 'resume-1' }), keep.ports);
    const kp = keep.updates.at(-1)!.patch;
    expect(kp.asr_status).toBe('queued');
    expect('asr_task_id' in kp).toBe(false); // 不清：下一轮凭它只 query 不重提
    const wipe = makeDoubaoPorts({ query: async () => qFail(false) });
    await transcribeOne(row({ asr_task_id: 'resume-2' }), wipe.ports);
    const wp = wipe.updates.at(-1)!.patch;
    expect(wp.asr_status).toBe('failed');
    expect(wp.asr_task_id).toBeNull();
  });

  it('行上已有 task_id（重启续查）→ 绝不再 submit，只 query 同一 UUID', async () => {
    const h = makeDoubaoPorts();
    await transcribeOne(row({ asr_task_id: 'resume-uuid-1' }), h.ports);
    expect(h.submitCalls()).toBe(0);
    expect(h.querySpecs[0].headers['X-Api-Request-Id']).toBe('resume-uuid-1');
    expect(h.updates.at(-1)!.patch.asr_status).toBe('done');
  });
});

describe('豆包轮询停机响应（裁决 6）', () => {
  it('stop 于第 2 轮 → 循环退出，录音回到 queued 可重试态且不留终态半态', async () => {
    const h = makeDoubaoPorts({ query: async () => queryProcessing(), shutdownAfterRound: 2 });
    const out = await transcribeOne(row(), h.ports);
    expect(out.ok).toBe(false);
    const last = h.updates.at(-1)!.patch;
    expect(last.asr_status).toBe('queued');
    expect(last.asr_next_retry_ms).toBeNull();
    expect(String(last.asr_error)).toContain('中断');
    // task_id 已在 submit 成功后落库：停机不得再改写/清空它
    expect(h.updates.some((u) => 'asr_task_id' in u.patch && u.patch.asr_task_id === null)).toBe(false);
    expect(h.events.at(-1)!.phase).toBe('retry-scheduled');
    // 停机后不再发 query
    expect(h.queryCalls()).toBe(2);
  });

  it('未停机时 processing 会持续轮询（对照：证明上一例的退出确由停机信号触发）', async () => {
    const h = makeDoubaoPorts({ query: async (r) => (r >= 3 ? queryDone() : queryProcessing()) });
    const out = await transcribeOne(row(), h.ports);
    expect(out.ok).toBe(true);
    expect(h.queryCalls()).toBe(3);
  });
});

describe('豆包 cluster 落库数据面（裁决 7：不翻译身份）', () => {
  it('单声道聚类：rawSpeaker 逐句原样落库；asr_text 用「说话人N」，无我方/对方字样', async () => {
    const utts: DoubaoUtteranceInput[] = [
      { text: '你好', startMs: 0, endMs: 1000, additions: { speaker: '2' }, words: [] },
      { text: '喂', startMs: 500, endMs: 900, additions: { speaker: '1' }, words: [] },
      { text: '是我', startMs: 1200, endMs: 1800, additions: { speaker: '2' }, words: [] },
    ];
    const h = makeDoubaoPorts({ query: async () => queryDone(utts) });
    await transcribeOne(row(), h.ports);
    const p = h.updates.at(-1)!.patch;
    expect(p.asr_status).toBe('done');
    const t = JSON.parse(String(p.asr_dialogue_json)) as {
      mode: string;
      segments: Array<{ rawSpeaker?: string; ch: number; text: string }>;
    };
    expect(t.mode).toBe('dialogue');
    // 首现序只决定**展示槽位**（speaker '2' 首现 → ch0）；聚类号原样随句落库
    expect(t.segments.map((s) => s.rawSpeaker)).toEqual(['2', '1', '2']);
    expect(String(p.asr_text)).toContain('说话人2');
    expect(String(p.asr_text)).not.toMatch(/我方|对方/);
  });
});

/* ============ 修复轮（2026-09-22 Tom D2/D3/D6）：终态 task_id 纪律 + 轮询可中断 ============ */

describe('豆包 query 三终态统一「清 task_id」、硬期限唯一保留（Tom D2）', () => {
  it('done：落库即清 task_id——改参数重新转写必须重新 submit，否则按钮说谎', async () => {
    const h = makeDoubaoPorts();
    const out = await transcribeOne(row(), h.ports);
    expect(out.ok).toBe(true);
    const p = h.updates.at(-1)!.patch;
    expect(p.asr_status).toBe('done');
    expect(p.asr_task_id).toBeNull();
  });
  it('silent（skipped）：同样清 task_id——静音判定不追旧任务', async () => {
    const h = makeDoubaoPorts({ query: async () => querySilent() });
    await transcribeOne(row(), h.ports);
    const p = h.updates.at(-1)!.patch;
    expect(p.asr_status).toBe('skipped');
    expect(p.asr_task_id).toBeNull();
  });
  it('30 分钟硬期限 failed：**保留** task_id（唯一续查是设计路径的终态）', async () => {
    let rounds = 0;
    const h = makeDoubaoPorts({
      query: async () => { rounds += 1; return queryProcessing(); },
      // 第 2 轮起时钟跳到 31 分钟后 ⇒ while 条件失效走出硬期限分支
      now: () => (rounds >= 2 ? 1_000 + 31 * 60_000 : 1_000),
    });
    const out = await transcribeOne(row(), h.ports);
    expect(out.ok).toBe(false);
    const p = h.updates.at(-1)!.patch;
    expect(p.asr_status).toBe('failed');
    expect(String(p.asr_error)).toContain('硬期限');
    expect('asr_task_id' in p).toBe(false); // 不写不清 = 行上 submit 后落的号原样保留
    expect(h.queryCalls()).toBe(2);
  });
});

describe('停机不丢弃刚拿到的终态结果（Tom D6）', () => {
  it('query 等待期间 stop 置位、返回 done ⇒ 仍走 done 落库并成功返回，不被 queued 覆盖', async () => {
    // stopRef 注入：模拟「query 在途时用户才按下退出」的时序（不自我引用 const，lint 干净）
    let stopRef: (() => void) | null = null;
    const h = makeDoubaoPorts({
      query: async () => { stopRef?.(); return queryDone(); },
    });
    stopRef = h.stop;
    const out = await transcribeOne(row(), h.ports);
    expect(out.ok).toBe(true);
    const p = h.updates.at(-1)!.patch;
    expect(p.asr_status).toBe('done');
    expect(h.events.at(-1)!.phase).toBe('done');
    // 没有任何一条「轮询已中断」的 queued 覆盖写入
    expect(h.updates.some((u) => String(u.patch.asr_error ?? '').includes('中断'))).toBe(false);
  });
});

describe('轮询长 sleep 的 tick 分片停机（Tom D3）', () => {
  it('queued 排队长等待中 stop ⇒ ≤1 tick 退出；行 queued + task_id 保留 + next_retry 清', async () => {
    // 第 1 轮 processing（2000ms = 4 tick），第 2 轮起 queued（delay 跳 15000ms 长等待）；
    // 第 5 个 tick（= 长等待的第 1 个 tick）结束时置位停机 ⇒ 当 tick 即退。
    const h = makeDoubaoPorts({
      query: async (r) => (r === 1 ? queryProcessing() : queryQueued()),
      stopAfterSleepTicks: 5,
    });
    const out = await transcribeOne(row(), h.ports);
    expect(out.ok).toBe(false);
    expect(h.sleepSlices).toEqual([500, 500, 500, 500, 500]); // 30s 级等待没有睡完整轮
    expect(h.queryCalls()).toBe(1);                            // 停在本该发第 2 发 query 之前
    const p = h.updates.at(-1)!.patch;
    expect(p.asr_status).toBe('queued');
    expect(String(p.asr_error)).toContain('中断');
    expect(p.asr_next_retry_ms).toBeNull();
    expect('asr_task_id' in p).toBe(false); // 保留：重启后只续查不重提
    expect(h.submitCalls()).toBe(1);
  });
});

describe('napInterruptible（纯函数，表驱动）', () => {
  it('tick 粒度常量 = 500ms（停机延迟上限的口径出处）', () => {
    expect(ASR_POLL_TICK_MS).toBe(500);
  });
  it.each([
    ['睡满正常返回：2000ms → 4×500', 2000, 0, false, [500, 500, 500, 500], undefined],
    ['末片取余数：1200ms → 500/500/200', 1200, 0, false, [500, 500, 200], undefined],
    ['第 3 tick 命中停机：只睡 1500ms 就返回 true', 30_000, 3, true, [500, 500, 500], undefined],
    ['totalMs=0：一次都不 sleep', 0, 1, false, [], undefined],
    ['自定义 tick：3000ms@1000 → 3×1000', 3000, 0, false, [1000, 1000, 1000], 1000],
  ] as Array<[string, number, number, boolean, number[], number | undefined]>)('%s', async (_n, total, stopAt, wantRet, wantSlices, tickMs) => {
    const got: number[] = [];
    const r = await napInterruptible(total, async (ms) => { got.push(ms); }, () => stopAt > 0 && got.length >= stopAt, tickMs);
    expect(r).toBe(wantRet);
    expect(got).toEqual(wantSlices);
  });
});

/* ==================== D-SUM 裁决 2：done→纪要触发唯一出口在队列泵 ==================== */

describe('done→纪要单一出口（AsrQueue.pump，两 provider 一处分发）', () => {
  function pumpDeps(ports: AsrPorts, enq: number[]) {
    return {
      ...ports,
      enqueueSummary: (id: number) => enq.push(id),
      pendingIds: () => [],
      loadJob: (id: number) => row({ id }),
      requeueStale: () => 0,
      hasDeferred: () => false,
      setTimer: (_ms: number, _run: () => void) => () => undefined,
    };
  }

  it('MiMo 成功 ⇒ pump 恰一次 enqueueSummary(id)', async () => {
    const enq: number[] = [];
    const mp = makePorts({ results: [okParsed('转写文本')] });
    const q = new AsrQueue(pumpDeps(mp.ports, enq));
    q.enqueue(7);
    await q.pump();
    expect(enq).toEqual([7]);
  });

  it('豆包成功 ⇒ 同一出口恰一次（不再各写一遍：done 分支的直接调用已删）', async () => {
    const enq: number[] = [];
    const h = makeDoubaoPorts();
    const q = new AsrQueue(pumpDeps(h.ports, enq));
    q.enqueue(7);
    await q.pump();
    expect(enq).toEqual([7]);
  });

  it('转写未成功（门禁 skipped）⇒ 一次都不挂', async () => {
    const enq: number[] = [];
    const mp = makePorts({ settings: { asrEnabled: false } });
    const q = new AsrQueue(pumpDeps(mp.ports, enq));
    q.enqueue(7);
    await q.pump();
    expect(enq).toEqual([]);
  });

  it('transcribeOne 内不再直接触碰 ports.enqueueSummary（防第二出处复活）', async () => {
    let direct = 0;
    const h = makeDoubaoPorts();
    await transcribeOne(row(), { ...h.ports, enqueueSummary: () => { direct += 1; } });
    expect(direct).toBe(0);
  });
});

/* ==================== D8-0：主进程不再被同步重活卡住 ==================== */

describe('D8-0 豆包路径不再同步阻塞主进程（首转与重转共用同一条路）', () => {
  it('主档读口返回 Promise（生产异步读装配）照样走通，仍提交 mp3 且首条更新仍是 running 预写', async () => {
    const h = makeDoubaoPorts({ readMasterWav: async () => wavOf(3) });
    const out = await transcribeOne(row(), h.ports);
    expect(out.ok).toBe(true);
    expect(h.submitCalls()).toBe(1);
    expect(JSON.parse(h.submitSpecs[0].body).audio.format).toBe('mp3');
    expect(h.updates[0].patch.asr_status).toBe('running');
  });

  it('异步读口拒绝 → failed + 既有诚实文案，一次 submit 都不发（不重试轰炸）', async () => {
    const h = makeDoubaoPorts({
      readMasterWav: async () => {
        throw new Error('ENOENT: master 文件不存在');
      },
    });
    const out = await transcribeOne(row(), h.ports);
    expect(out.ok).toBe(false);
    expect(h.submitCalls()).toBe(0);
    const p = h.updates.at(-1)!.patch;
    expect(p.asr_status).toBe('failed');
    expect(String(p.asr_error)).toContain('主档读取失败');
  });

  it('转写期间 event loop 持续可呼吸（真编码 + 默认宏任务让出）：同步实现下这里恒为 0', async () => {
    const h = makeDoubaoPorts();
    let spins = 0;
    let alive = true;
    const spin = (): void => {
      if (!alive) return;
      spins += 1;
      setImmediate(spin);
    };
    setImmediate(spin);
    try {
      await transcribeOne(row(), h.ports);
    } finally {
      alive = false;
    }
    // 3s 单声道主档 = 42 个编码块 ⇒ 块边界逐次让出；改前同步编码期间轮数为 0
    expect(spins).toBeGreaterThanOrEqual(20);
  });
});

/* ============ P0-3（2026-11-26）：语种映射与审计 —— 统一 resolveAsrRequestPlan ============ */

describe('P0-3 队列语种映射（唯一出处 asrLanguage）', () => {
  interface ParsedBody {
    audio?: { language?: string; channel?: number };
    request?: Record<string, unknown>;
    asr_options?: { language?: string };
  }
  const bodyOf = (spec: { body: string }): ParsedBody => JSON.parse(spec.body) as ParsedBody;

  it('MiMo invalid（原始 KV 脏值）→ skipped + 门禁未通过：invalidLanguageSetting，零请求', async () => {
    const h = makePorts({ settings: { asrLanguageRaw: 'zh-CN' } });
    const out = await transcribeOne(row(), h.ports);
    expect(out.ok).toBe(false);
    expect(h.specs).toHaveLength(0);
    const p = h.updates.at(-1)!.patch;
    expect(p.asr_status).toBe('skipped');
    expect(p.asr_error).toBe('门禁未通过：invalidLanguageSetting');
    expect(h.events.at(-1)!.phase).toBe('gating-skipped');
  });

  it('MiMo invalid 时连 master 都不读（语种门在文件读取之前）', async () => {
    let reads = 0;
    const h = makePorts({ settings: { asrLanguageRaw: 'bogus' } });
    const ports: AsrPorts = {
      ...h.ports,
      readMasterWav: () => {
        reads += 1;
        return wavOf(3);
      },
    };
    await transcribeOne(row(), ports);
    expect(reads).toBe(0);
  });

  it.each(['auto', 'zh', 'en'] as const)(
    'MiMo %s：wire 与 running 预写 asr_language 同为有效值',
    async (lang) => {
      const h = makePorts({ settings: { asrLanguage: lang } });
      const out = await transcribeOne(row(), h.ports);
      expect(out.ok).toBe(true);
      expect(h.specs).toHaveLength(1);
      expect(bodyOf(h.specs[0]).asr_options?.language).toBe(lang);
      expect(h.updates[0].patch.asr_language).toBe(lang);
    },
  );

  it.each([
    ['auto', undefined],
    ['zh', 'zh-CN'],
    ['en', 'en-US'],
  ] as const)('豆包 %s → audio.language=%s（golden payload）', async (lang, wire) => {
    const h = makeDoubaoPorts({ settings: { asrLanguage: lang } });
    const out = await transcribeOne(row(), h.ports);
    expect(out.ok).toBe(true);
    const body = bodyOf(h.submitSpecs[0]);
    if (wire === undefined) expect(body.audio).not.toHaveProperty('language');
    else expect(body.audio?.language).toBe(wire);
    expect(body.request?.show_utterances).toBe(true);
  });

  it('豆包默认 auto + speaker 开：单声道 speaker/ssd 均发', async () => {
    const h = makeDoubaoPorts();
    await transcribeOne(row(), h.ports);
    const r = bodyOf(h.submitSpecs[0]).request!;
    expect(r.enable_speaker_info).toBe(true);
    expect(r.ssd_version).toBe('200');
  });

  it('豆包 speaker 关：enable_speaker_info 与 ssd_version 都不发（旧实现会误发 ssd）', async () => {
    const h = makeDoubaoPorts({ settings: { asrSpeakerInfo: false } });
    await transcribeOne(row(), h.ports);
    const r = bodyOf(h.submitSpecs[0]).request!;
    expect(r.enable_speaker_info).toBeUndefined();
    expect(r.ssd_version).toBeUndefined();
  });

  it('豆包 en：绝不发 speaker/ssd（即使 speaker 开关开）', async () => {
    const h = makeDoubaoPorts({ settings: { asrLanguage: 'en', asrSpeakerInfo: true } });
    await transcribeOne(row(), h.ports);
    const body = bodyOf(h.submitSpecs[0]);
    expect(body.audio?.language).toBe('en-US');
    expect(body.request?.enable_speaker_info).toBeUndefined();
    expect(body.request?.ssd_version).toBeUndefined();
  });

  it('豆包双声道：channel_split + vad_segment，不发 speaker/ssd', async () => {
    const h = makeDoubaoPorts({ readMasterWav: () => stereoMaster() });
    await transcribeOne(row({ channels: 2 }), h.ports);
    const body = bodyOf(h.submitSpecs[0]);
    expect(body.audio?.channel).toBe(2);
    expect(body.request?.enable_channel_split).toBe(true);
    expect(body.request?.vad_segment).toBe(true);
    expect(body.request?.enable_speaker_info).toBeUndefined();
    expect(body.request?.ssd_version).toBeUndefined();
  });

  it('豆包 invalid：按 auto 提交（无 language、无 speaker/ssd）', async () => {
    const h = makeDoubaoPorts({ settings: { asrLanguageRaw: 'zh-CN' } });
    const out = await transcribeOne(row(), h.ports);
    expect(out.ok).toBe(true);
    const body = bodyOf(h.submitSpecs[0]);
    expect(body.audio).not.toHaveProperty('language');
    // §4 脏值矩阵：未知值不推测能力面——即使 asrSpeakerInfo 默认开也不发 speaker/ssd
    expect(body.request?.enable_speaker_info).toBeUndefined();
    expect(body.request?.ssd_version).toBeUndefined();
  });

  it('豆包新 submit 写逻辑 asr_language；已有 task_id 的 query 续查不覆盖', async () => {
    const fresh = makeDoubaoPorts({ settings: { asrLanguage: 'zh' } });
    await transcribeOne(row(), fresh.ports);
    expect(fresh.updates.some((u) => u.patch.asr_language === 'zh')).toBe(true);

    const resume = makeDoubaoPorts();
    await transcribeOne(row({ asr_task_id: 'resume-lang' }), resume.ports);
    expect(resume.submitCalls()).toBe(0);
    expect(resume.updates.some((u) => 'asr_language' in u.patch)).toBe(false);
  });
});

/* ============ P0-4（2026-11-26）：已有 task_id 的语种/供应商对账（loadJob 处理点） ============ */

describe('planAsrTaskResetForSettingsChange：known mismatch 清号重排（纯决策，bootstrap.loadJob 单点调用）', () => {
  const current = (language: AsrLanguageSetting, provider: AsrProviderId) => ({ language, provider });
  const job = (over: Partial<AsrJobRow> = {}): AsrJobRow => ({
    id: 9,
    master_path: 'D:/x/master.wav',
    asr_attempts: 0,
    status: 'finalized',
    asr_task_id: 'task-old',
    asr_language: 'zh',
    asr_provider: 'doubao',
    ...over,
  });

  it('已记录语种与当前不同 ⇒ 清号 + queued + 中文原因；返回新行，不改入参', () => {
    const base = job();
    const got = planAsrTaskResetForSettingsChange(base, current('auto', 'doubao'));
    expect(got).not.toBeNull();
    expect(got!.row.asr_task_id).toBeNull();
    expect(got!.row.asr_status).toBe('queued');
    expect(got!.row.asr_error).toBe(
      '语种已变更（原：zh，当前：auto）；旧任务号已清除，将按新语种重新提交',
    );
    // 入参不被就地修改（调用方拿到的是新投影）
    expect(base.asr_task_id).toBe('task-old');
    expect(base.asr_status).toBeUndefined();
    expect(base.asr_error).toBeUndefined();
  });

  it.each([
    ['语种相同、供应商相同', { asr_language: 'auto', asr_provider: 'doubao' }, current('auto', 'doubao')],
    ['历史 null 语种（legacy）⇒ 保持有 task_id 只 query', { asr_language: null, asr_provider: 'doubao' }, current('auto', 'doubao')],
    ['历史 wire 串 zh-CN 不算已知语种', { asr_language: 'zh-CN', asr_provider: 'doubao' }, current('en', 'doubao')],
    ['供应商未知（null）且语种相同', { asr_language: 'auto', asr_provider: null }, current('auto', 'mimo')],
    ['running 行不碰（不自动重提正在跑的任务）', { asr_language: 'zh', asr_status: 'running' }, current('auto', 'doubao')],
    ['无 task_id ⇒ 无需对账', { asr_language: 'zh', asr_task_id: null }, current('auto', 'doubao')],
    ['task_id 是空白 ⇒ 无需对账', { asr_language: 'zh', asr_task_id: '   ' }, current('auto', 'doubao')],
  ] as Array<[string, Partial<AsrJobRow>, { language: AsrLanguageSetting; provider: AsrProviderId }]>)(
    '%s ⇒ 不返回计划',
    (_name, over, cur) => {
      expect(planAsrTaskResetForSettingsChange(job(over), cur)).toBeNull();
    },
  );

  it('供应商已知且不同 ⇒ 同样清号，但原因如实写「供应商已变更」（不谎称语种变更）', () => {
    const got = planAsrTaskResetForSettingsChange(
      job({ asr_language: 'auto', asr_provider: 'doubao' }),
      current('auto', 'mimo'),
    );
    expect(got).not.toBeNull();
    expect(got!.row.asr_task_id).toBeNull();
    expect(got!.row.asr_status).toBe('queued');
    expect(got!.row.asr_error).toBe(
      '供应商已变更（原：doubao，当前：mimo）；旧任务号已清除，将按当前设置重新提交',
    );
  });

  it('语种与供应商同时变更 ⇒ 以语种原因为准（语种变化本身已解释重排）', () => {
    const got = planAsrTaskResetForSettingsChange(job(), current('en', 'mimo'));
    expect(got!.row.asr_error).toContain('语种已变更（原：zh，当前：en）');
  });

  it('下一轮 pump 用清理后的行提交新语种、绝不 query 旧 task_id', async () => {
    const h = makeDoubaoPorts({ settings: { asrLanguage: 'auto' } });
    const stale = job({ asr_language: 'zh', asr_provider: 'doubao', asr_task_id: 'old-task-uuid' });
    let cleared = 0;
    const deps = {
      ...h.ports,
      pendingIds: (() => {
        let given = false;
        return () => (given ? [] : ((given = true), [9]));
      })(),
      loadJob: () => {
        // 复刻 bootstrap.loadJob：判定 → clearAsrTaskId → updateAsr(queued/原因) → 返回新行
        const plan = planAsrTaskResetForSettingsChange(stale, { language: 'auto', provider: 'doubao' });
        if (!plan) return stale;
        cleared += 1;
        return plan.row;
      },
      requeueStale: () => 0,
      hasDeferred: () => false,
      setTimer: () => () => undefined,
    };
    const q = new AsrQueue(deps);
    q.enqueue(9);
    await q.pump();
    expect(cleared).toBe(1);
    expect(h.submitCalls()).toBe(1);                 // 按当前语种重新提交
    // 唯一的一次 query 只能查**新提交**的任务号；旧任务号一个请求都收不到
    expect(h.querySpecs).toHaveLength(1);
    const newTaskId = h.submitSpecs[0].headers['X-Api-Request-Id'];
    expect(h.querySpecs[0].headers['X-Api-Request-Id']).toBe(newTaskId);
    expect(newTaskId).not.toBe('old-task-uuid');
    expect(h.submitSpecs[0].headers['X-Api-Request-Id']).not.toBe('old-task-uuid');
    expect(JSON.parse(h.submitSpecs[0].body).audio).not.toHaveProperty('language'); // auto
  });

  it('legacy null 语种：仍按旧契约只 query 现有 task_id（不清号、不重提）', async () => {
    const h = makeDoubaoPorts();
    const legacy = job({ asr_language: null, asr_provider: 'doubao', asr_task_id: 'legacy-uuid' });
    expect(planAsrTaskResetForSettingsChange(legacy, { language: 'auto', provider: 'doubao' })).toBeNull();
    await transcribeOne(legacy, h.ports);
    expect(h.submitCalls()).toBe(0);
    expect(h.querySpecs[0].headers['X-Api-Request-Id']).toBe('legacy-uuid');
  });
});

/* ============ P0-4（2026-11-26）：forceResubmit / clearedTaskIds / loadJob 真接线 ============ */

interface TranscribeProbe {
  calls: string[];
  deps: {
    queue: { enqueue(id: number): void; enqueueNow(id: number): void } | null;
    getRow(id: number): { asr_status?: string | null } | null;
    clearTaskId(id: number): void;
  };
}

/** callAudioTranscribe 的信封探针（注入端口，零 DB/零队列） */
function transcribeProbe(row: { asr_status?: string | null } | null, queueUp = true): TranscribeProbe {
  const calls: string[] = [];
  return {
    calls,
    deps: {
      queue: queueUp
        ? {
            enqueue: (id) => calls.push(`enqueue:${id}`),
            enqueueNow: (id) => calls.push(`now:${id}`),
          }
        : null,
      getRow: () => row,
      clearTaskId: (id) => calls.push(`clear:${id}`),
    },
  };
}

describe('P0-4 forceResubmit（现有 callAudio:transcribe opts 扩展，不新增 IPC）', () => {
  it('forceResubmit ⇒ 先清 task_id 再入队（now=true 走 enqueueNow）', async () => {
    const { callAudioTranscribe } = await import('../src/callAudio/bootstrap');
    const p = transcribeProbe({ asr_status: 'queued' });
    expect(callAudioTranscribe(5, { forceResubmit: true, now: true }, p.deps)).toEqual({ ok: true });
    expect(p.calls).toEqual(['clear:5', 'now:5']);
  });

  it('forceResubmit + now 缺省 ⇒ 清号后走普通 enqueue（不插队）', async () => {
    const { callAudioTranscribe } = await import('../src/callAudio/bootstrap');
    const p = transcribeProbe({ asr_status: 'queued' });
    expect(callAudioTranscribe(6, { forceResubmit: true }, p.deps)).toEqual({ ok: true });
    expect(p.calls).toEqual(['clear:6', 'enqueue:6']);
  });

  it('running 行 ⇒ 拒绝且不清号不入队', async () => {
    const { callAudioTranscribe } = await import('../src/callAudio/bootstrap');
    const p = transcribeProbe({ asr_status: 'running' });
    expect(callAudioTranscribe(7, { forceResubmit: true, now: true }, p.deps)).toEqual({
      ok: false,
      error: '转写进行中，不能强制重新提交',
    });
    expect(p.calls).toEqual([]);
  });

  it('默认（无 forceResubmit）⇒ 不读行、不清号，保持「有 task_id 只 query」契约', async () => {
    const { callAudioTranscribe } = await import('../src/callAudio/bootstrap');
    const p = transcribeProbe({ asr_status: 'queued' });
    expect(callAudioTranscribe(8, { now: true }, p.deps)).toEqual({ ok: true });
    expect(p.calls).toEqual(['now:8']);
  });

  it('队列未启动 ⇒ {ok:false} 且不触行/不清号', async () => {
    const { callAudioTranscribe } = await import('../src/callAudio/bootstrap');
    const p = transcribeProbe({ asr_status: 'queued' }, false);
    expect(callAudioTranscribe(9, { forceResubmit: true }, p.deps)).toEqual({ ok: false });
    expect(p.calls).toEqual([]);
  });
});

describe('P0-4 bootstrap 真接线：loadJob 清号重排 + settings clearedTaskIds 透传', () => {
  let tmpDir: string;
  let dbFile: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asr-p04-'));
    dbFile = path.join(tmpDir, 'test.db');
    const db = new Database(dbFile);
    db.exec(`
      CREATE TABLE IF NOT EXISTS calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        time TEXT, direction TEXT, number TEXT, duration TEXT,
        device_id TEXT, recording_file TEXT, android_id TEXT
      )
    `);
    db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)');
    db.exec(CREATE_CASES_TABLE);
    ensureCallRecordingSchema(db);
    db.close();
    setTestDbPath(dbFile);
  });

  afterEach(() => {
    setTestDbPath(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function insertRow(
    over: {
      asr_language?: string | null;
      asr_provider?: string | null;
      asr_task_id?: string | null;
      asr_status?: string | null;
    } = {},
  ): number {
    const db = new Database(dbFile);
    const info = db
      .prepare(
        `INSERT INTO call_recordings
           (device_serial, call_start_ms, status, master_path, asr_status, asr_language, asr_provider, asr_task_id)
         VALUES ('serial-1', 1763000000000, 'finalized', 'D:/x/master.wav', ?, ?, ?, ?)`,
      )
      .run(
        over.asr_status === undefined ? 'queued' : over.asr_status,
        over.asr_language === undefined ? 'zh' : over.asr_language,
        over.asr_provider === undefined ? 'doubao' : over.asr_provider,
        over.asr_task_id === undefined ? 'old-task' : over.asr_task_id,
      );
    db.close();
    return Number(info.lastInsertRowid);
  }

  it('known mismatch（行 zh / 当前默认 auto）⇒ loadJob 内清号 + queued + 中文原因；返回行已无任务号', async () => {
    const { loadAsrJobForQueue } = await import('../src/callAudio/bootstrap');
    const id = insertRow();
    const job = loadAsrJobForQueue(id);
    expect(job).not.toBeNull();
    expect(job!.asr_task_id).toBeNull();
    expect(job!.asr_status).toBe('queued');
    expect(job!.asr_error).toBe('语种已变更（原：zh，当前：auto）；旧任务号已清除，将按新语种重新提交');
    const after = getCallRecording(id)!;
    expect(after.asr_task_id).toBeNull();
    expect(after.asr_status).toBe('queued');
    expect(after.asr_error).toBe('语种已变更（原：zh，当前：auto）；旧任务号已清除，将按新语种重新提交');
  });

  it('legacy null 语种 ⇒ 原样返回，task_id 保留（重启只 query 不重提）', async () => {
    const { loadAsrJobForQueue } = await import('../src/callAudio/bootstrap');
    const id = insertRow({ asr_language: null });
    const job = loadAsrJobForQueue(id);
    expect(job!.asr_task_id).toBe('old-task');
    expect(getCallRecording(id)!.asr_task_id).toBe('old-task');
    expect(getCallRecording(id)!.asr_status).toBe('queued');
  });

  it('历史 wire 串 zh-CN ⇒ 不视为已知语种，保持只 query', async () => {
    const { loadAsrJobForQueue } = await import('../src/callAudio/bootstrap');
    const id = insertRow({ asr_language: 'zh-CN' });
    expect(loadAsrJobForQueue(id)!.asr_task_id).toBe('old-task');
    expect(getCallRecording(id)!.asr_task_id).toBe('old-task');
  });

  it('running 行 ⇒ 不碰（不自动重提正在跑的任务）', async () => {
    const { loadAsrJobForQueue } = await import('../src/callAudio/bootstrap');
    const id = insertRow({ asr_status: 'running' });
    const job = loadAsrJobForQueue(id);
    expect(job!.asr_task_id).toBe('old-task');
    expect(getCallRecording(id)!.asr_task_id).toBe('old-task');
    expect(getCallRecording(id)!.asr_status).toBe('running');
  });

  it('bootstrap.callAudioWriteSettings 透传 guarded 的 clearedTaskIds（语种变更清 queued 旧任务号）', async () => {
    const { callAudioWriteSettings } = await import('../src/callAudio/bootstrap');
    const queued = insertRow({ asr_status: 'queued', asr_language: 'auto' });
    insertRow({ asr_status: 'running', asr_language: 'auto' });
    const res = callAudioWriteSettings({ asrLanguage: 'zh' });
    expect(res.ok).toBe(true);
    expect(res.clearedTaskIds).toEqual([queued]);
    // 语种未变 ⇒ 字段不出现（UI 用 0/1/N 三态 toast，不得把「无变化」当「清除 0 条」）
    const same = callAudioWriteSettings({ asrLanguage: 'zh' });
    expect(same.ok).toBe(true);
    expect(same.clearedTaskIds).toBeUndefined();
  });
});

/* ============ P0-5（2026-11-26）：豆包 done 快照的说话人归属诚实退化 ============ */

describe('P0-5 豆包 done 快照的 speakerAttribution（先统计、后回填；双声道不写）', () => {
  const utt = (text: string, speaker?: string): DoubaoUtteranceInput => ({
    text,
    startMs: 0,
    endMs: 1000,
    additions: speaker === undefined ? {} : { speaker },
    words: [],
  });
  interface AttributionMeta {
    speakerAttribution?: string;
    speakerCount?: number;
    segments: Array<{ rawSpeaker?: string }>;
  }
  const metaOf = (h: DoubaoHarness): AttributionMeta =>
    JSON.parse(String(h.updates.at(-1)!.patch.asr_dialogue_json)) as AttributionMeta;

  it('单声道 + speaker 开关开 + 全部返回 ⇒ full + 去重人数', async () => {
    const h = makeDoubaoPorts({
      query: async () => queryDone([utt('甲', '1'), utt('乙', '2'), utt('丙', '1')]),
    });
    await transcribeOne(row(), h.ports);
    const t = metaOf(h);
    expect(t.speakerAttribution).toBe('full');
    expect(t.speakerCount).toBe(2);
  });

  it('部分缺失 ⇒ partial；缺失处仍是结构占位 "1"（不得译成双方）', async () => {
    const h = makeDoubaoPorts({ query: async () => queryDone([utt('甲', '2'), utt('乙')]) });
    await transcribeOne(row(), h.ports);
    const t = metaOf(h);
    expect(t.speakerAttribution).toBe('partial');
    expect(t.speakerCount).toBe(1);
    expect(t.segments.map((s) => s.rawSpeaker)).toEqual(['2', '1']);
  });

  it('全部缺失/空白 ⇒ none + speakerCount 0；占位保留', async () => {
    const h = makeDoubaoPorts({ query: async () => queryDone([utt('甲'), utt('乙', '')]) });
    await transcribeOne(row(), h.ports);
    const t = metaOf(h);
    expect(t.speakerAttribution).toBe('none');
    expect(t.speakerCount).toBe(0);
    expect(t.segments.map((s) => s.rawSpeaker)).toEqual(['1', '1']);
  });

  it('说话人开关关 + 响应无 speaker ⇒ not-requested，且不写 speakerCount', async () => {
    const h = makeDoubaoPorts({
      settings: { asrSpeakerInfo: false },
      query: async () => queryDone([utt('甲')]),
    });
    await transcribeOne(row(), h.ports);
    const t = metaOf(h);
    expect(t.speakerAttribution).toBe('not-requested');
    expect('speakerCount' in t).toBe(false);
  });

  it.each([
    ['全部句子返回', [utt('甲', '1'), utt('乙', '2')], 'full', 2],
    ['部分句子返回', [utt('甲', '1'), utt('乙')], 'partial', 1],
  ] as Array<[string, DoubaoUtteranceInput[], string, number]>)(
    '说话人开关关、但服务端实际返回 speaker（%s）⇒ 按实际结果写归属与人数（不再按当前 plan 误判 not-requested）',
    async (_name, utterances, attribution, count) => {
      const h = makeDoubaoPorts({
        settings: { asrSpeakerInfo: false },
        query: async () => queryDone(utterances),
      });
      await transcribeOne(row(), h.ports);
      const t = metaOf(h);
      expect(t.speakerAttribution).toBe(attribution);
      expect(t.speakerCount).toBe(count);
    },
  );

  it('en（说话人能力面不生效）+ 响应无 speaker ⇒ not-requested', async () => {
    const h = makeDoubaoPorts({
      settings: { asrLanguage: 'en', asrSpeakerInfo: true },
      query: async () => queryDone([utt('a')]),
    });
    await transcribeOne(row(), h.ports);
    expect(metaOf(h).speakerAttribution).toBe('not-requested');
  });

  it('双声道 ⇒ 不写 speakerAttribution/speakerCount（身份由 channel_id 承载）', async () => {
    const h = makeDoubaoPorts({ readMasterWav: () => stereoMaster() });
    await transcribeOne(row({ channels: 2 }), h.ports);
    const t = metaOf(h);
    expect('speakerAttribution' in t).toBe(false);
    expect('speakerCount' in t).toBe(false);
  });
});
