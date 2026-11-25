/**
 * EC20 独立窗口显示兜底（2026-11-25）。
 *
 * 背景：独立窗口以 `show: false` 构造，等 `ready-to-show` 再显示以消除白屏。
 * 若渲染层加载/绘制失败，该事件可能永不触发——用户点浮层图标后「看起来什么都没
 * 发生」。主窗口已有同款 3s 兜底（QW-5，src/main.js）；本模块把 EC20 窗口的
 * 兜底抽成可测的纯调度函数：到点仍未可见则强制 show + focus，失败可见性优先。
 *
 * 纪律：
 *  - 3s 与主窗口先例一致，是硬上限不是延时显示；
 *  - 已销毁/已可见一律不碰窗口（关闭后不得被计时器拉起来）；
 *  - 返回 cancel() 供 `ready-to-show` / `closed` 清理，幂等可重复调用；
 *  - 零 Electron import（只依赖注入的窗口形状），node 环境可 fake timers 单测。
 */

/** 显示兜底上限（ms）：与主窗口 QW-5 的 3000ms 保持同一先例。 */
export const EC20_WINDOW_SHOW_FALLBACK_MS = 3000;

/** BrowserWindow 中本模块需要的最小能力面（测试可注入假件）。 */
export interface Ec20ShowFallbackWindow {
  isDestroyed(): boolean;
  isVisible(): boolean;
  show(): void;
  focus(): void;
}

export interface Ec20ShowFallbackOptions {
  /** 仅测试注入用；生产不传，取 EC20_WINDOW_SHOW_FALLBACK_MS。 */
  delayMs?: number;
}

/**
 * 给 EC20 窗口装上有界显示兜底。
 * @returns cancel：清除计时器；可重复调用（ready-to-show 与 closed 可能都触发）。
 */
export function armEc20WindowShowFallback(
  win: Ec20ShowFallbackWindow,
  options: Ec20ShowFallbackOptions = {},
): () => void {
  const delayMs =
    typeof options.delayMs === 'number' && options.delayMs >= 0
      ? options.delayMs
      : EC20_WINDOW_SHOW_FALLBACK_MS;
  let stopped = false;
  const timer = setTimeout(() => {
    stopped = true;
    if (win.isDestroyed() || win.isVisible()) return;
    win.show();
    win.focus();
  }, delayMs);
  return () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
  };
}