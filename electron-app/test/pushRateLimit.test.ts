/**
 * T7c-push-limit：pushRateLimit.ts（createChannelQueue / PUSH_CHANNEL_INTERVALS）单测。
 *
 * 全部用注入的假时钟（范式同 test/asrRateLimit.test.ts 的 gateWith），零真等待、零网络。
 * 钉死三条队列口径：FIFO、最小间隔（start-to-start）、错误隔离；外加 resetForTest。
 */
import { describe, it, expect } from 'vitest';
import { PUSH_CHANNEL_INTERVALS, createChannelQueue } from '../src/pushRateLimit';

/** 假时钟：sleep 不真睡，直接把时钟拨过去（因此间隔断言可以钉到毫秒精确值） */
function fakeClock(t0 = 1_000_000) {
  let nowMs = t0;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => nowMs,
    advance: (ms: number) => { nowMs += ms; },
    ports: {
      now: (): number => nowMs,
      sleep: async (ms: number): Promise<void> => { sleeps.push(ms); nowMs += ms; },
    },
  };
}

describe('PUSH_CHANNEL_INTERVALS（每渠道最小间隔唯一出处）', () => {
  it('表驱动钉值：改动任何一个数值都必须是有意识的决策', () => {
    expect(PUSH_CHANNEL_INTERVALS).toEqual({
      wecomApi: 500,
      wecomWebhook: 300,
      telegram: 300,
      smartSheet: 500,
    });
  });
});

describe('createChannelQueue — FIFO', () => {
  it('5 个并发 enqueue 严格按提交顺序执行、结果各归其主', async () => {
    const clock = fakeClock();
    const q = createChannelQueue({ minIntervalMs: 100, ...clock.ports });
    const order: number[] = [];
    const ps = [0, 1, 2, 3, 4].map((i) =>
      q.enqueue(async () => {
        order.push(i);
        return `r${String(i)}`;
      }),
    );
    const results = await Promise.all(ps);
    expect(order).toEqual([0, 1, 2, 3, 4]);
    expect(results).toEqual(['r0', 'r1', 'r2', 'r3', 'r4']);
  });

  it('后提交的任务不会插队（慢任务之后仍是提交序）', async () => {
    const clock = fakeClock();
    const q = createChannelQueue({ minIntervalMs: 10, ...clock.ports });
    const order: string[] = [];
    const pSlow = q.enqueue(async () => {
      order.push('slow');
      clock.advance(100);
    });
    const pA = q.enqueue(async () => { order.push('A'); });
    const pB = q.enqueue(async () => { order.push('B'); });
    await Promise.all([pSlow, pA, pB]);
    expect(order).toEqual(['slow', 'A', 'B']);
  });
});

describe('createChannelQueue — 最小间隔', () => {
  it('minInterval=100 连发 3 个：相邻开始差恰为 100（≥间隔且不过度等待）', async () => {
    const clock = fakeClock(5000);
    const q = createChannelQueue({ minIntervalMs: 100, ...clock.ports });
    const starts: number[] = [];
    await Promise.all([0, 1, 2].map(() => q.enqueue(async () => { starts.push(clock.now()); })));
    expect(starts).toEqual([5000, 5100, 5200]);
    // 队首不等待 ⇒ 只有后两次各 sleep 100，无任何多付的等待
    expect(clock.sleeps).toEqual([100, 100]);
  });

  it('start-to-start 口径：任务本身跑得比间隔还久时，下一个立即开始（不向后累积惩罚）', async () => {
    const clock = fakeClock(0);
    const q = createChannelQueue({ minIntervalMs: 100, ...clock.ports });
    const starts: number[] = [];
    await Promise.all([
      q.enqueue(async () => { starts.push(clock.now()); clock.advance(250); }),
      q.enqueue(async () => { starts.push(clock.now()); }),
    ]);
    expect(starts).toEqual([0, 250]);
    expect(clock.sleeps).toEqual([]);
  });

  it('间隔之后空闲的队首不等待（记账随 now 自然过期，不残留欠账）', async () => {
    const clock = fakeClock(0);
    const q = createChannelQueue({ minIntervalMs: 100, ...clock.ports });
    await q.enqueue(async () => undefined);   // 队首：不 sleep
    clock.advance(500);                         // 真实世界里发完就空闲
    await q.enqueue(async () => undefined);    // 间隔早已过期 ⇒ 立即开始
    expect(clock.sleeps).toEqual([]);
  });
});

describe('createChannelQueue — 错误隔离', () => {
  it('中间任务 reject：只回传给它的调用方，前后任务照常执行', async () => {
    const clock = fakeClock();
    const q = createChannelQueue({ minIntervalMs: 10, ...clock.ports });
    const ran: number[] = [];
    const p1 = q.enqueue(async () => { ran.push(1); return 'a'; });
    const p2 = q.enqueue(async () => { ran.push(2); throw new Error('boom'); });
    const p3 = q.enqueue(async () => { ran.push(3); return 'c'; });
    await expect(p1).resolves.toBe('a');
    await expect(p2).rejects.toThrow('boom');
    await expect(p3).resolves.toBe('c');
    expect(ran).toEqual([1, 2, 3]);
  });

  it('连发多任务各自独立失败/成功，互不吞没', async () => {
    const clock = fakeClock();
    const q = createChannelQueue({ minIntervalMs: 5, ...clock.ports });
    const settled = await Promise.allSettled([
      q.enqueue(async () => { throw new Error('e1'); }),
      q.enqueue(async () => 'ok'),
      q.enqueue(async () => { throw new Error('e3'); }),
    ]);
    expect(settled.map((s) => (s.status === 'fulfilled' ? s.value : (s.reason as Error).message)))
      .toEqual(['e1', 'ok', 'e3']);
  });
});

describe('createChannelQueue — resetForTest', () => {
  it('清空时间记账：reset 后下一条立即开始（不等间隔）', async () => {
    const clock = fakeClock(0);
    const q = createChannelQueue({ minIntervalMs: 1000, ...clock.ports });
    const starts: number[] = [];
    await q.enqueue(async () => { starts.push(clock.now()); });
    q.resetForTest();
    await q.enqueue(async () => { starts.push(clock.now()); });
    expect(starts).toEqual([0, 0]);
    expect(clock.sleeps).toEqual([]);
  });

  it('清空链：reset 后新任务不必排在 reset 前已 resolve 的旧链之后（行为等价、可独立复用）', async () => {
    const clock = fakeClock(0);
    const q = createChannelQueue({ minIntervalMs: 100, ...clock.ports });
    const ran: string[] = [];
    const before = q.enqueue(async () => { ran.push('before'); });
    q.resetForTest();
    const after = q.enqueue(async () => { ran.push('after'); });
    await Promise.all([before, after]);
    expect(ran).toContain('before');
    expect(ran).toContain('after');
  });
});
