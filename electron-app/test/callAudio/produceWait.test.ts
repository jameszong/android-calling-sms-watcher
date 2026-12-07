import { describe, expect, it } from 'vitest';
import {
  PRODUCE_WAIT_POLL_MS,
  waitProducingOrExit,
  type ProduceWaitDeps,
  type ProduceWaitSession,
} from '../../src/callAudio/produceWait';

function makeDeps(over: Partial<ProduceWaitDeps> = {}): {
  deps: ProduceWaitDeps;
  sleeps: number[];
} {
  let now = 0;
  const sleeps: number[] = [];
  const deps: ProduceWaitDeps = {
    exists: () => false,
    size: () => 0,
    isAlive: () => true,
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    ...over,
  };
  return { deps, sleeps };
}

const SESSION: ProduceWaitSession = { pid: 1234 };

describe('waitProducingOrExit —— 起录产字节等待（2026-12-03 #93 回归）', () => {
  it('文件达到阈值即成功，不依赖进程随后是否存活（保持“有产物就收”的旧语义）', async () => {
    const { deps, sleeps } = makeDeps({
      exists: () => true,
      size: () => 9000,
      isAlive: () => false,
    });
    await expect(waitProducingOrExit(SESSION, 'x.wav', 9000, deps, 8044)).resolves.toBe(true);
    expect(sleeps).toEqual([]);
  });

  it('子进程在文件产出前已死 ⇒ 立即 false，不烧满 9s（#93 的核心修复）', async () => {
    const { deps, sleeps } = makeDeps({
      exists: () => false,
      isAlive: () => false,
    });
    await expect(waitProducingOrExit(SESSION, 'x.wav', 9000, deps, 8044)).resolves.toBe(false);
    expect(sleeps).toEqual([]);
  });

  it('子进程在等待中退出 ⇒ 下一次轮询立即 false，而不是等到超时', async () => {
    let alive = true;
    const { deps, sleeps } = makeDeps({
      exists: () => false,
      isAlive: () => alive,
      sleep: async (ms) => {
        sleeps.push(ms);
        alive = false;
      },
    });
    await expect(waitProducingOrExit(SESSION, 'x.wav', 9000, deps, 8044)).resolves.toBe(false);
    expect(sleeps).toEqual([PRODUCE_WAIT_POLL_MS]);
  });

  it('进程活着但迟迟不到阈值（只有 WAV 头）⇒ 超时 false', async () => {
    const { deps, sleeps } = makeDeps({
      exists: () => true,
      size: () => 44,
      isAlive: () => true,
    });
    await expect(waitProducingOrExit(SESSION, 'x.wav', 1000, deps, 8044)).resolves.toBe(false);
    expect(sleeps).toHaveLength(5);
  });

  it('文件在等待中增长到阈值 ⇒ true', async () => {
    let size = 44;
    let now = 0;
    const { deps } = makeDeps({
      exists: () => true,
      size: () => size,
      isAlive: () => true,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
        size = 9000;
      },
    });
    await expect(waitProducingOrExit(SESSION, 'x.wav', 9000, deps, 8044)).resolves.toBe(true);
  });
});