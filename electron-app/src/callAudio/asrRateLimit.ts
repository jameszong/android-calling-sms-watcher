/**
 * 云端转写的**本机滑窗限流器**（纯函数 + 极薄的异步闸门）。
 *
 * 为什么要有它（2026-09-15 用户拍板 Q1=A）：对话式转写把"每通 1 次请求"变成
 * "每个发言片段 1 次请求"，一通 4 分半的电话是 39~62 次。上一版我用一个
 * **自己拍的固定段数上限（60）**去顶替真正的限流，结果一通正常长通话只差 2 段
 * 就被降级成整片转写 —— 那是"把没实现的东西写成保护"。
 *
 * 上游（MiMo）公布的是 **RPM / TPM**，所以这里就按这两个量做**滑动窗口**：
 *  - `rpm`：每分钟请求次数（默认 80，用户拍板值）
 *  - `tpm`：每分钟 token 数（默认 9000，用户拍板值）—— 用上游回的 `usage` **实测**计数，
 *    不靠"每秒音频约 10 token"这种估算（估算就是下一次错判的种子）；
 *    请求**前**按上一段的平均每段 tokens 预估占位，回包后用真实值替换。
 *
 * 设计约束：本文件**零依赖、时间从外部注入**（`now`），所以窗口边界、并发排队、
 * 上游 429 的加倍惩罚全部可单测；真正的 `sleep` 由调用方注入（`asrQueue` 用它自己的
 * 假时钟），这样单测不靠真等。
 */

export interface RateWindow {
  /** 窗口内已完成请求的时间戳（毫秒） */
  at: number[];
  /** 窗口内已消耗的 token（含预占） */
  tokens: Array<{ at: number; n: number }>;
}

export interface RateLimits {
  rpm: number;
  tpm: number;
}

/** 用户拍板的默认值；同时是"别把上游打爆"的兜底，可在设置里调 */
export const DEFAULT_RATE_LIMITS: RateLimits = { rpm: 80, tpm: 9000 };

/** 窗口长度：1 分钟（RPM/TPM 的定义域，不要改成别的值） */
export const RATE_WINDOW_MS = 60_000;

export const emptyRateWindow = (): RateWindow => ({ at: [], tokens: [] });

/** 只保留窗口内的记录（顺带排序，避免调用方传乱序时间戳） */
export function pruneWindow(w: RateWindow, now: number, windowMs = RATE_WINDOW_MS): RateWindow {
  const floor = now - windowMs;
  return {
    at: w.at.filter((t) => t > floor).sort((a, b) => a - b),
    tokens: w.tokens.filter((t) => t.at > floor).sort((a, b) => a.at - b.at),
  };
}

export interface AcquireResult {
  /** 现在能不能发 */
  ok: boolean;
  /** 不能发时还要等多久（毫秒）；0 = 不用等 */
  waitMs: number;
  /** 被哪一条挡住：请求数 / token 数 */
  blockedBy: '' | 'rpm' | 'tpm';
}

/**
 * 问一句"现在发这一条会不会越界"。**纯函数**：不修改窗口。
 * 等待时间取"窗口内最早那次请求滑出去"的时刻，两条限制取更大值。
 */
export function tryAcquire(
  w: RateWindow,
  now: number,
  limits: RateLimits,
  estTokens: number,
  windowMs = RATE_WINDOW_MS,
): AcquireResult {
  const win = pruneWindow(w, now, windowMs);
  const rpm = Math.max(1, Math.trunc(limits.rpm));
  const tpm = Math.max(1, Math.trunc(limits.tpm));
  let waitMs = 0;
  let blockedBy: AcquireResult['blockedBy'] = '';

  if (win.at.length >= rpm) {
    // 第 rpm 次之前必须等到最早那次滑出窗口
    const w0 = Math.max(0, win.at[0] + windowMs - now) + 5;   // +5ms：跨过"> floor"的严格比较边界
    if (w0 > waitMs) { waitMs = w0; blockedBy = 'rpm'; }
  }
  const used = win.tokens.reduce((a, t) => a + t.n, 0);
  if (used + Math.max(0, estTokens) > tpm) {
    let acc = 0;
    let releaseAt = 0;
    const need = used + Math.max(0, estTokens) - tpm;
    for (const t of win.tokens) {
      acc += t.n;
      if (acc >= need) { releaseAt = t.at + windowMs; break; }
    }
    const w0 = releaseAt ? Math.max(0, releaseAt - now) + 5 : windowMs;
    if (w0 > waitMs) { waitMs = w0; blockedBy = 'tpm'; }
  }
  return { ok: waitMs <= 0, waitMs, blockedBy };
}

/** 记账：一次请求发出（预占 estTokens） */
export function recordRequest(w: RateWindow, now: number, estTokens: number, windowMs = RATE_WINDOW_MS): RateWindow {
  const win = pruneWindow(w, now, windowMs);
  return { at: [...win.at, now], tokens: [...win.tokens, { at: now, n: Math.max(0, estTokens) }] };
}

/**
 * 回包后用**上游实测的 tokens** 替换那次请求的预占值。
 * `matchedAt` 用 recordRequest 时的时间戳定位；找不到就当作追加（宁可多算也不要少算）。
 */
export function settleTokens(
  w: RateWindow,
  matchedAt: number,
  actualTokens: number,
  windowMs = RATE_WINDOW_MS,
): RateWindow {
  const win = pruneWindow(w, matchedAt, windowMs);
  let hit = false;
  const tokens = win.tokens.map((t) => {
    if (!hit && t.at === matchedAt) { hit = true; return { at: t.at, n: Math.max(0, actualTokens) }; }
    return t;
  });
  if (!hit) tokens.push({ at: matchedAt, n: Math.max(0, actualTokens) });
  return { at: win.at, tokens };
}

/** 429 的惩罚：把这次请求计入窗口（上游已经明确拒绝，占位不能省），并让调用方多等一档 */
export function penaltyForRateLimit(w: RateWindow, now: number, windowMs = RATE_WINDOW_MS): RateWindow {
  return recordRequest(w, now, 0, windowMs);
}

/** 平均每段消耗多少 token（给下一次请求做预占）；无历史时用保守默认 60 */
export function estimateTokensPerRequest(w: RateWindow, fallback = 60): number {
  const ns = w.tokens.filter((t) => t.n > 0).map((t) => t.n).sort((a, b) => a - b);
  if (!ns.length) return fallback;
  return Math.max(1, Math.ceil(ns[Math.floor(ns.length / 2)] * 1.25));   // 中位数再留 25% 余量
}

/** 给 UI/日志的一句话：现在还剩多少额度（不要暴露 key，也不要有音频内容） */
export function rateWindowSummary(w: RateWindow, now: number, limits: RateLimits, windowMs = RATE_WINDOW_MS): string {
  const win = pruneWindow(w, now, windowMs);
  const used = win.tokens.reduce((a, t) => a + t.n, 0);
  return `本分钟请求 ${win.at.length}/${Math.trunc(limits.rpm)} 次 · token ${used}/${Math.trunc(limits.tpm)}`;
}
