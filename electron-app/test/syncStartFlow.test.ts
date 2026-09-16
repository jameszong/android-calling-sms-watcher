/**
 * T5-sync-relax：syncStartFlow.runManualSync 分支表驱动（假件注入，零 electron/adb）。
 *
 * 钉死：
 *  - 已开监控 ⇒ 原路径逐字不变（不开第二路、syncAllHistory→summary→recordSyncWatermark）；
 *  - 无监控但设备在线 ⇒ 自动代开（调用 startMonitoring 恰好一次）→ 等通道 → 同步；
 *  - 开监控超时 ⇒ success:false + 具体原因；**绝不调用任何 stop**（代开的监控保持运行）；
 *  - 设备完全离线（无 transport）⇒ 维持原拒绝语义，不凭空起监控；
 *  - T5c-1 水位：summary=null ⇒ 不写位且 error/message 文案不变；summary 有效 ⇒ 写位一次。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SYNC_WAIT_TIMEOUT_MS,
  NO_CHANNEL_OR_RUNNING_MESSAGE,
  NO_MONITOR_MESSAGE,
  runManualSync,
  type ManualSyncDeps,
  type SyncMonitorHandle,
} from '../src/syncStartFlow';

const TARGET = 'android:R5CN90784DH';

function fakeMonitor(summary: Record<string, unknown> | null = { sms: { inserted: 1 } }) {
  const handle: SyncMonitorHandle = {
    syncAllHistory: vi.fn(async () => summary),
    recordSyncWatermark: vi.fn(),
  };
  return handle;
}

function makeDeps(
  overrides: Partial<ManualSyncDeps> = {},
  opts: { channelReadyAfter?: number } = {},
) {
  // 假时钟：sleep 推进 now ⇒ 超时分支不真等 10s；channelReadyAfter = 第 N 次 sleep 后通道就绪
  let clock = 0;
  let sleeps = 0;
  const deps: ManualSyncDeps & { calls: string[] } = {
    calls: [],
    getMonitor: () => null,
    hasTransport: () => false,
    startMonitoring: (t) => {
      deps.calls.push(`start:${t}`);
      return { success: true };
    },
    channelReady: () => false,
    sleep: async (ms) => {
      deps.calls.push(`sleep:${ms}`);
      clock += ms;
      sleeps += 1;
      if (opts.channelReadyAfter && sleeps >= opts.channelReadyAfter) {
        deps.channelReady = () => true;
      }
    },
    now: () => clock,
    ...overrides,
  };
  return { deps, now: () => clock };
}

describe('runManualSync：已开监控（原路径）', () => {
  it('monitor 存在 ⇒ 不开监控不等待，等 summary 后逐类写水位', async () => {
    const monitor = fakeMonitor({ sms: { inserted: 2, queryFailed: false } });
    const { deps } = makeDeps({ getMonitor: () => monitor, hasTransport: () => true });
    const res = await runManualSync(deps, TARGET);
    expect(res).toEqual({ success: true, summary: { sms: { inserted: 2, queryFailed: false } } });
    expect(deps.calls).toEqual([]); // 没有 start / sleep
    expect(monitor.recordSyncWatermark).toHaveBeenCalledTimes(1);
    expect(monitor.recordSyncWatermark).toHaveBeenCalledWith({ sms: { inserted: 2, queryFailed: false } });
  });

  it('summary=null（无通道/已在进行）⇒ 不写位，error+message 保持 T5c-1 文案', async () => {
    const monitor = fakeMonitor(null);
    const { deps } = makeDeps({ getMonitor: () => monitor });
    const res = await runManualSync(deps, TARGET);
    expect(res).toEqual({ success: false, error: NO_CHANNEL_OR_RUNNING_MESSAGE, message: NO_CHANNEL_OR_RUNNING_MESSAGE });
    expect(monitor.recordSyncWatermark).not.toHaveBeenCalled();
  });

  it('syncAllHistory 抛异常 ⇒ success:false + 异常信息（原语义）', async () => {
    const monitor = fakeMonitor();
    (monitor.syncAllHistory as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('db busy'));
    const { deps } = makeDeps({ getMonitor: () => monitor });
    const res = await runManualSync(deps, TARGET);
    expect(res).toEqual({ success: false, message: 'db busy' });
  });
});

describe('runManualSync：无监控自动代开', () => {
  it('设备在线但无实例 ⇒ 代开监控一次 → 通道就绪 → 照常同步；全程无 stop（保持运行）', async () => {
    const monitor = fakeMonitor({ calls: { inserted: 3 } });
    const { deps } = makeDeps(
      {
        getMonitor: () => (deps.calls.some((c) => c.startsWith('start')) ? monitor : null),
        hasTransport: () => true,
      },
      { channelReadyAfter: 1 }, // 第一次 sleep 后通道回来
    );
    const res = await runManualSync(deps, TARGET);
    expect(res).toEqual({ success: true, summary: { calls: { inserted: 3 } } });
    expect(deps.calls[0]).toBe(`start:${TARGET}`);
    expect(deps.calls.some((c) => c.startsWith('sleep:'))).toBe(true);
    expect(deps.calls.some((c) => /stop/i.test(c))).toBe(false);
    expect(monitor.recordSyncWatermark).toHaveBeenCalledTimes(1);
  });

  it('通道 10s 预算内不回来 ⇒ success:false + 具体原因；监控已代开（不回收）', async () => {
    const { deps, now } = makeDeps({
      hasTransport: () => true,
      channelReady: () => false,
    });
    const res = await runManualSync(deps, TARGET);
    expect(res.success).toBe(false);
    expect((res as { message: string }).message).toContain('通道仍未就绪');
    expect((res as { message: string }).message).toContain('10 秒');
    expect(deps.calls[0]).toBe(`start:${TARGET}`);
    // 假时钟确认预算确实烧完（不再无限等）
    expect(now()).toBeGreaterThanOrEqual(DEFAULT_SYNC_WAIT_TIMEOUT_MS);
    expect(deps.calls.some((c) => /stop/i.test(c))).toBe(false);
  });

  it('startMonitoring 失败 ⇒ 透出具体原因，绝不进入等待', async () => {
    const { deps } = makeDeps({
      hasTransport: () => true,
      startMonitoring: () => ({ success: false, error: 'startPhysicalDevice: boom' }),
    });
    const res = await runManualSync(deps, TARGET);
    expect(res).toEqual({ success: false, message: '自动开启监控失败: startPhysicalDevice: boom' });
    expect(deps.calls.filter((c) => c.startsWith('sleep'))).toHaveLength(0);
  });

  it('设备完全离线（无 transport）⇒ 维持原拒绝语义，不起监控不等待', async () => {
    const startSpy = vi.fn(() => ({ success: true }));
    const { deps } = makeDeps({ hasTransport: () => false, startMonitoring: startSpy });
    const res = await runManualSync(deps, TARGET);
    expect(res).toEqual({ success: false, message: NO_MONITOR_MESSAGE });
    expect(startSpy).not.toHaveBeenCalled();
    expect(deps.calls).toEqual([]);
  });
});
