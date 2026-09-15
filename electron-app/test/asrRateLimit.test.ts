/**
 * 本机滑窗限流器单测（用户 2026-09-15 拍板 Q1=A：RPM 80 / TPM 9000）。
 *
 * 这个模块存在的原因是上一版犯了个典型错误：**用一个自造的固定段数上限（60）去顶替
 * 真正的限流**，结果一通 4 分半的正常电话（实测 62 段）只差 2 段就被降级成整片转写。
 * 所以下面每条用例都在钉"按上游公布的两个量控制、超了就等、不静默丢工作"。
 *
 * 全部用注入的假时钟，零真等待、零网络。
 */
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_RATE_LIMITS,
  RATE_WINDOW_MS,
  emptyRateWindow,
  estimateTokensPerRequest,
  penaltyForRateLimit,
  pruneWindow,
  rateWindowSummary,
  recordRequest,
  settleTokens,
  tryAcquire,
  type RateWindow,
} from '../src/callAudio/asrRateLimit';
import { makeRateGate } from '../src/callAudio/asrQueue';

const T0 = 1_000_000;
const LIM = { rpm: 5, tpm: 1000 };

function windowWith(times: number[], tokens: Array<{ at: number; n: number }> = []): RateWindow {
  return { at: [...times], tokens };
}

describe('滑窗基础', () => {
  it('空窗口直接放行；默认额度就是用户拍板的 80/9000', () => {
    expect(tryAcquire(emptyRateWindow(), T0, LIM, 100)).toEqual({ ok: true, waitMs: 0, blockedBy: '' });
    expect(DEFAULT_RATE_LIMITS).toEqual({ rpm: 80, tpm: 9000 });
    expect(RATE_WINDOW_MS).toBe(60_000);
  });

  it('窗口外的记录被剔除（"一分钟"就是字面意义的一分钟）', () => {
    const w = windowWith(
      [T0 - 61_000, T0 - 1],
      [{ at: T0 - 61_000, n: 500 }, { at: T0 - 1, n: 30 }],
    );
    const p = pruneWindow(w, T0);
    expect(p.at).toEqual([T0 - 1]);
    expect(p.tokens.map((t) => t.at)).toEqual([T0 - 1]);
  });
});

describe('RPM 维度', () => {
  it('打满 rpm 就把下一次请求推到"最早那次滑出窗口"的时刻，而不是丢弃', () => {
    const w = windowWith([T0, T0 + 1, T0 + 2, T0 + 3, T0 + 4]);
    const r = tryAcquire(w, T0 + 5, LIM, 10);
    expect(r.ok).toBe(false);
    expect(r.blockedBy).toBe('rpm');
    // 最早那条 T0 要到 T0+60000 才滑出 ⇒ 从 T0+5 起还要等 59995ms（含边界余量）
    expect(r.waitMs).toBeGreaterThanOrEqual(59_995);
    expect(r.waitMs).toBeLessThanOrEqual(60_000);
  });

  it('窗口滑动后立刻恢复额度（等够时间就该放行）', () => {
    const w = windowWith([T0, T0 + 1, T0 + 2, T0 + 3, T0 + 4]);
    expect(tryAcquire(w, T0 + 60_001, LIM, 10).ok).toBe(true);
  });

  it('rpm 被配成 0/负数/NaN 也不会变成"永久阻塞"或"无限放行"', () => {
    const w = windowWith([T0]);
    expect(tryAcquire(w, T0 + 1, { rpm: 0, tpm: 1000 }, 10).ok).toBe(false); // 夹到 1：至少还能发，但要等
    expect(tryAcquire(w, T0 + 60_000, { rpm: Number.NaN, tpm: 1000 }, 10).ok).toBe(true);
  });
});

describe('TPM 维度（按上游 usage 实测，不靠估算）', () => {
  it('token 累计将超 tpm 时按"释放够用量为止"等待', () => {
    const w = windowWith([T0], [{ at: T0, n: 900 }]);
    const r = tryAcquire(w, T0 + 10, LIM, 150);   // 900+150 > 1000
    expect(r.ok).toBe(false);
    expect(r.blockedBy).toBe('tpm');
    expect(r.waitMs).toBeGreaterThan(59_000);
  });

  it('settleTokens 用实测值替换预占：预占偏大不该继续占着额度', () => {
    let w = recordRequest(emptyRateWindow(), T0, 600);
    expect(tryAcquire(w, T0 + 1, LIM, 500).ok).toBe(false);        // 600+500 > 1000
    w = settleTokens(w, T0, 60);                                   // 上游实际只用了 60
    const r = tryAcquire(w, T0 + 1, LIM, 500);
    expect(r.ok).toBe(true);
  });

  it('结算找不到对应预占时按追加处理（宁可多算也不能少算）', () => {
    const w = settleTokens(emptyRateWindow(), T0, 500);
    expect(w.tokens).toEqual([{ at: T0, n: 500 }]);
  });

  it('429 惩罚：把这次请求计入窗口，下一段自然多等', () => {
    const before = windowWith([T0, T0 + 1, T0 + 2, T0 + 3]);
    const after = penaltyForRateLimit(before, T0 + 4);
    expect(after.at).toHaveLength(5);
    expect(tryAcquire(after, T0 + 5, LIM, 10).ok).toBe(false);
  });
});

describe('每段 token 预估（限流的输入）', () => {
  it('无历史用保守默认；有历史取中位数 ×1.25（抖动留余量）', () => {
    expect(estimateTokensPerRequest(emptyRateWindow())).toBe(60);
    const w = windowWith([], [{ at: T0, n: 40 }, { at: T0 + 1, n: 60 }, { at: T0 + 2, n: 200 }]);
    expect(estimateTokensPerRequest(w)).toBe(Math.ceil(60 * 1.25));
  });
});

describe('makeRateGate（真正被 asrQueue 用的那只闸门）', () => {
  /** 假时钟：每次等待都把时钟往前推，不真睡 */
  function gateWith(limits = LIM, sleeps: number[] = []) {
    let nowMs = T0;
    const ports = {
      now: () => nowMs,
      sleep: async (ms: number) => { sleeps.push(ms); nowMs += ms; },
    };
    return makeRateGate(ports, limits);
  }

  it('前 rpm 次立刻通过，第 rpm+1 次会等待而不是被丢', async () => {
    const sleeps: number[] = [];
    const gate = gateWith(LIM, sleeps);
    for (let i = 0; i < 5; i++) expect(await gate.acquire()).toBe(0);
    const waited = await gate.acquire();
    expect(waited).toBeGreaterThan(0);
    expect(sleeps.length).toBeGreaterThan(0);
    // 等到窗口滑过去之后就能继续发
    expect(await gate.acquire()).toBeGreaterThanOrEqual(0);
  });

  it('不注入 sleep 时也能工作（走真 setTimeout；不单独测真等 60s，只测不报错的入口存在）', () => {
    expect(() => makeRateGate({ now: () => T0 }, { rpm: 1, tpm: 100_000 })).not.toThrow();
  });

  it('summary 给人看一眼就知道剩余额度（不含 key，不含音频内容）', async () => {
    const gate = gateWith(LIM);
    await gate.acquire();
    const s = gate.summary();
    expect(s).toContain('1/5');
    expect(s).not.toMatch(/api.?key|sk-/i);
  });
});

describe('rateWindowSummary', () => {
  it('两个维度一起报，数字取整', () => {
    const w = windowWith([T0, T0 + 1], [{ at: T0, n: 120 }]);
    expect(rateWindowSummary(w, T0 + 2, { rpm: 80, tpm: 9000 })).toBe('本分钟请求 2/80 次 · token 120/9000');
  });
});
