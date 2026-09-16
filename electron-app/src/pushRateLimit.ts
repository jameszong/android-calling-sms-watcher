/**
 * T7c-push-limit：推送渠道限流队列（零 IO 纯模块）。
 *
 * 「一件事只允许一个出处」：**每渠道最小间隔只在本文件定义**（PUSH_CHANNEL_INTERVALS），
 * pusher.js 的各发送函数只消费队列，不再各自记时间。
 *
 * 为什么必须串行化（背景）：同步增量（T5 起）是 fire-and-forget，数百条新短信会
 * 并发调 forwardSmsViaRules ⇒ 每条命中规则立刻发起一次企业微信应用消息 HTTP
 * （经第三方代理）。企微应用消息 API 限额约 200 次/分钟，突发必撞限流、整批全失败。
 * 实时路径单条无感，同步路径批量必炸。
 *
 * 队列语义（三条硬口径，全部有单测钉死）：
 *  - **FIFO**：无论并发提交多少，按提交顺序串行执行（promise 链）；
 *  - **最小间隔**：相邻两次任务*开始*时间差 ≥ minIntervalMs（start-to-start 口径，
 *    任务本身跑得久不会向后累积惩罚）；
 *  - **错误隔离**：某任务 reject 只传递给该调用方，队列继续跑下一个。
 *
 * 所有间隔均为**保守串行化**而非精确限流器（无滑动窗口/配额计数）：
 *  - wecomApi 500ms —— 企微应用消息 API ~200 次/分 + 经第三方代理（lcm.npaicu.cn，
 *    已知遗留风险，见 docs/评审与修复记录-文书卷宗.md），留余量；
 *  - wecomWebhook 300ms —— 企微群机器人 webhook ~2000 次/分；
 *  - telegram 300ms —— Telegram Bot API 全局 ~30 次/秒，但单 chat 保守 300ms；
 *  - smartSheet 500ms —— 同走企微系 webhook，按应用消息级别从紧。
 */

/** 每渠道最小发送间隔（毫秒）。唯一出处；调整口径只改这里。 */
export const PUSH_CHANNEL_INTERVALS = {
  wecomApi: 500,
  wecomWebhook: 300,
  telegram: 300,
  smartSheet: 500,
} as const;

export type PushChannel = keyof typeof PUSH_CHANNEL_INTERVALS;

export interface ChannelQueue {
  /** 按 FIFO 串行执行 task，返回该任务自己的结果/错误（错误不污染队列后续任务）。 */
  enqueue<T>(task: () => Promise<T>): Promise<T>;
  /** 清空链与时间记账。**仅供测试使用**（跨用例隔离队列状态），生产代码不得调用。 */
  resetForTest(): void;
}

export interface ChannelQueueOptions {
  minIntervalMs: number;
  /** 注入点：单测用假时钟零真等待；缺省 setTimeout/Date.now。 */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * 创建单渠道串行限流队列。
 * 默认 sleep/now 用箭头函数包裹（而非直接捕获函数引用），保证运行期读全局实现，
 * 让 vi.useFakeTimers() 对**模块级队列**也生效。
 */
export function createChannelQueue(opts: ChannelQueueOptions): ChannelQueue {
  const sleep: (ms: number) => Promise<void> =
    opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const now: () => number = opts.now ?? (() => Date.now());
  const minIntervalMs = Math.max(0, Number.isFinite(opts.minIntervalMs) ? opts.minIntervalMs : 0);

  // 链尾（永不 reject：上一个任务的失败已单独回传给它的调用方）
  let chain: Promise<unknown> = Promise.resolve();
  // 上一个任务的*开始*时刻（start-to-start 记账；-∞ = 队首不等待）
  let lastStartMs = Number.NEGATIVE_INFINITY;

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const waitMs = lastStartMs + minIntervalMs - now();
      if (waitMs > 0) await sleep(waitMs);
      lastStartMs = now();
      return task();
    };
    const result = chain.then(run);
    // 无论成败都让链继续；错误只经 result 回传给本任务调用方
    //（调用方必须消费 result，否则将产生 unhandled rejection——与直接 await 网络调用同规）
    chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function resetForTest(): void {
    chain = Promise.resolve();
    lastStartMs = Number.NEGATIVE_INFINITY;
  }

  return { enqueue, resetForTest };
}
