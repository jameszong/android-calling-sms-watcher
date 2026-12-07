/**
 * waitProducingOrExit — 采集“起录后是否真的在产字节”的有界等待（纯函数、零 IO）。
 *
 * 2026-12-03 真机事故（通话 #93）：scrcpy 客户端在启动约 1.2s 后以
 * `0xC0000005`（ACCESS_VIOLATION）退出；旧 `bootstrap.waitProducing` 只轮询
 * 产物大小，不看子进程是否还活着，于是仍等满 `LEG_PRODUCE_WAIT_MS`（9s）才
 * 返回 false，下一次重试被拖到通话结束之后。
 *
 * 本函数把「文件已产出」与「子进程还活着」拆成两个判据：
 *  - 先看文件（达到 `minBytes` 即成功，保持旧语义：有产物就不因进程随后退出而丢弃）；
 *  - 文件未产出时再看 PID 存活；子进程已退出 ⇒ 本次 attempt 立即失败，让调用方马上重试。
 *
 * 不在这里判定音频内容是否全零：`coverage=silent` 的语义归 `wavUtil.describeCoverage`，
 * ASR 门禁归 `asrQueue.shouldSkipAsrForNoVoice`，本函数只回答“起录有没有产出”。
 */

export interface ProduceWaitSession {
  pid: number;
}

export interface ProduceWaitDeps {
  exists(path: string): boolean;
  size(path: string): number;
  /** 子进程是否仍在本工具的登记表里（`scrcpyRunner.isChildAlive`） */
  isAlive(pid: number): boolean;
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** 轮询间隔：沿用旧实现 200ms，250ms 通话态轮询下足够快 */
export const PRODUCE_WAIT_POLL_MS = 200;

/**
 * @param minBytes 文件至少多少字节才算“真的开始产音频”。默认 44（仅 WAV 头），
 *   生产接线传 `scrcpyRunner.MIN_MEANINGFUL_BYTES`（8044），避免“只写了头就崩”的
 *   文件被当成成功。
 */
export async function waitProducingOrExit(
  session: ProduceWaitSession,
  outPath: string,
  timeoutMs: number,
  deps: ProduceWaitDeps,
  minBytes = 44,
): Promise<boolean> {
  const deadline = deps.now() + Math.max(0, timeoutMs);
  while (deps.now() < deadline) {
    try {
      if (deps.exists(outPath) && deps.size(outPath) >= minBytes) return true;
    } catch {
      /* 文件还没建/被重试路径清理，继续等 */
    }
    // 文件未产出时，死进程的“静默失败”没有任何等待价值：立即失败以触发重试。
    if (!deps.isAlive(session.pid)) return false;
    await deps.sleep(PRODUCE_WAIT_POLL_MS);
  }
  return false;
}