/**
 * EC20 独立窗口 ready-to-show 兜底（2026-11-25）。
 *
 * 缺陷：窗口 `show:false` + `ready-to-show` 只有在渲染层首帧绘制后才显示；若渲染层
 * 崩溃/加载失败导致该事件永不触发，用户点浮层图标后「看起来什么都没发生」。
 * 修复：3s 硬上限——仍未可见就强制 show/focus（失败可见性优先于观感），并在
 * ready-to-show / closed 时取消计时器，避免窗口已关闭后又被拉起来。
 *
 * 本文件只测纯调度函数（注入假窗口 + fake timers），不创建 BrowserWindow。
 * 主窗口既有的 3s 兜底是同一先例，本波不改动它。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  armEc20WindowShowFallback,
  EC20_WINDOW_SHOW_FALLBACK_MS,
} from '../../src/ec20/windowFallback';

interface FakeWindow {
  destroyed: boolean;
  visible: boolean;
  shown: number;
  focused: number;
  isDestroyed(): boolean;
  isVisible(): boolean;
  show(): void;
  focus(): void;
}

function makeWindow(patch: Partial<Pick<FakeWindow, 'destroyed' | 'visible'>> = {}): FakeWindow {
  return {
    destroyed: false,
    visible: false,
    shown: 0,
    focused: 0,
    ...patch,
    isDestroyed() {
      return this.destroyed;
    },
    isVisible() {
      return this.visible;
    },
    show() {
      this.shown += 1;
      this.visible = true;
    },
    focus() {
      this.focused += 1;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('EC20 窗口显示兜底（3s 有界）', () => {
  it('默认上限为 3000ms（与主窗口 QW-5 先例一致）', () => {
    expect(EC20_WINDOW_SHOW_FALLBACK_MS).toBe(3000);
  });

  it('渲染层始终未绘制：3s 后强制 show + focus', () => {
    const win = makeWindow();
    armEc20WindowShowFallback(win);

    vi.advanceTimersByTime(EC20_WINDOW_SHOW_FALLBACK_MS - 1);
    expect(win.shown).toBe(0);
    expect(win.focused).toBe(0);

    vi.advanceTimersByTime(1);
    expect(win.shown).toBe(1);
    expect(win.focused).toBe(1);
    expect(win.visible).toBe(true);
  });

  it('ready-to-show 已正常显示：兜底到点不重复 show/focus', () => {
    const win = makeWindow();
    armEc20WindowShowFallback(win);
    win.visible = true; // ready-to-show 已 show 过

    vi.advanceTimersByTime(EC20_WINDOW_SHOW_FALLBACK_MS);
    expect(win.shown).toBe(0);
    expect(win.focused).toBe(0);
  });

  it('窗口已销毁：兜底到点不碰窗口（防已关闭窗口被复活）', () => {
    const win = makeWindow({ destroyed: true });
    armEc20WindowShowFallback(win);

    vi.advanceTimersByTime(EC20_WINDOW_SHOW_FALLBACK_MS);
    expect(win.shown).toBe(0);
    expect(win.focused).toBe(0);
  });

  it('closed/ready-to-show 取消后，计时器不再触发（cleanup on close）', () => {
    const win = makeWindow();
    const cancel = armEc20WindowShowFallback(win);

    vi.advanceTimersByTime(1000);
    cancel(); // 对应 closed 或 ready-to-show 的清理
    vi.advanceTimersByTime(EC20_WINDOW_SHOW_FALLBACK_MS);

    expect(win.shown).toBe(0);
    expect(win.focused).toBe(0);
  });

  it('取消可重复调用（closed 与 ready-to-show 可能都发生）', () => {
    const win = makeWindow();
    const cancel = armEc20WindowShowFallback(win);
    cancel();
    expect(() => cancel()).not.toThrow();
    vi.advanceTimersByTime(EC20_WINDOW_SHOW_FALLBACK_MS);
    expect(win.shown).toBe(0);
  });
});