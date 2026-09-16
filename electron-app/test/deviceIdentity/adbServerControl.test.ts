/**
 * T2-adb-rescan：ADB server 治理原语测试（adbServerControl.ts）。
 *
 * 零真机零 adb：exec/probePort/now/guards/trigger 全部注入假件；
 * 表驱动覆盖 启动接管归属判定 / rescan 预算与降级 / 自动触发纯 reducer
 * （空表×6 触发、冷却不触发、守卫阻止、计数清零）/ tracker 不循环与并发去重。
 */
import { describe, it, expect, vi } from 'vitest';
import {
  ADB_SERVER_OWNED_SETTING_KEY,
  AUTO_RESCAN_COOLDOWN_MS,
  AUTO_RESCAN_EMPTY_THRESHOLD,
  KILL_SERVER_TIMEOUT_SEC,
  START_SERVER_TIMEOUT_SEC,
  createAdbServerControl,
  createAutoRescanTracker,
  decideAutoRescan,
  isFullyEmptyObservation,
  looksLikeVersionMismatch,
  type AutoRescanState,
  type RescanObservation,
} from '../../src/deviceIdentity/adbServerControl';
import type { AdbRunner } from '../../src/deviceIdentity/adbDiscovery';
import type { RunAdbCommandOptions, RunAdbCommandResult } from '../../src/adb.js';

// ---------------------------------------------------------------------------
// 假 adb 执行器：记录调用序（args + timeout），按脚本表逐条应答
// ---------------------------------------------------------------------------

interface ExecCall {
  args: string[];
  options: RunAdbCommandOptions | undefined;
}

function makeExec(script: RunAdbCommandResult[]): AdbRunner & { calls: ExecCall[] } {
  const calls: ExecCall[] = [];
  let i = 0;
  const exec = ((cmdArgs: string[], options?: RunAdbCommandOptions): Promise<RunAdbCommandResult> => {
    calls.push({ args: cmdArgs, options });
    const r = script[i] ?? { success: true, output: '' };
    i += 1;
    return Promise.resolve(r);
  }) as AdbRunner & { calls: ExecCall[] };
  exec.calls = calls;
  return exec;
}

const OK = (output = '* daemon started successfully *'): RunAdbCommandResult => ({ success: true, output });
const FAIL = (output: string): RunAdbCommandResult => ({ success: false, output });

// ---------------------------------------------------------------------------
// looksLikeVersionMismatch 表驱动
// ---------------------------------------------------------------------------

describe('looksLikeVersionMismatch', () => {
  it.each([
    [`adb server version (41) doesn't match this client (39); killing...`, true],
    ['adb server version (40) does not match this client (39)', true],
    ['ADB SERVER VERSION (41) DOESN\'T MATCH THIS CLIENT (39)', true],
    ['* daemon started successfully *', false],
    ['', false],
    ['error: no devices/emulators found', false],
    ["adb server version (41) doesn't start correctly", false], // 含版本串但非失配话术 ⇒ 不误判接管
  ])('output=%j → %j', (output, expected) => {
    expect(looksLikeVersionMismatch(output)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// ensureOnStartup：归属判定与降级
// ---------------------------------------------------------------------------

describe('createAdbServerControl.ensureOnStartup', () => {
  it('5037 未监听 → start-server 成功 ⇒ 归属=本应用拉起，落盘 true', async () => {
    const exec = makeExec([OK()]);
    const persisted: boolean[] = [];
    const c = createAdbServerControl({
      exec,
      probePort: async () => false,
      persistOwnership: (v) => persisted.push(v),
    });
    const r = await c.ensureOnStartup();
    expect(r).toMatchObject({ ok: true, ownedByApp: true, reason: null });
    expect(exec.calls[0].args).toEqual(['start-server']);
    expect(exec.calls[0].options?.timeout).toBe(START_SERVER_TIMEOUT_SEC); // 10s 预算
    expect(persisted).toEqual([true]);
    expect(c.isOwnedByApp()).toBe(true);
  });

  it('5037 已监听且输出干净 ⇒ 归属=false（不冒领别人的 server）', async () => {
    const exec = makeExec([OK('* daemon running successfully *')]);
    const persisted: boolean[] = [];
    const c = createAdbServerControl({
      exec,
      probePort: async () => true,
      persistOwnership: (v) => persisted.push(v),
    });
    const r = await c.ensureOnStartup();
    expect(r).toMatchObject({ ok: true, ownedByApp: false });
    expect(persisted).toEqual([false]);
  });

  it('版本失配接管（输出含 doesn\'t match）⇒ 归属=true（即使 client 报错也算强制重启过）', async () => {
    const exec = makeExec([
      FAIL(`adb server version (41) doesn't match this client (39); killing...\n* daemon not running; starting now`),
    ]);
    const c = createAdbServerControl({ exec, probePort: async () => true });
    const r = await c.ensureOnStartup();
    expect(r.ownedByApp).toBe(true);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe('version-mismatch'); // 失败原因透出 UI（诊断）
  });

  it('start-server 超时 ⇒ ok:false + reason=timeout（降级继续轮询），归属不变', async () => {
    const exec = makeExec([FAIL('Command timeout')]);
    const persisted: boolean[] = [];
    const c = createAdbServerControl({
      exec,
      probePort: async () => false,
      persistOwnership: (v) => persisted.push(v),
    });
    const r = await c.ensureOnStartup();
    expect(r).toMatchObject({ ok: false, ownedByApp: true, reason: 'timeout' });
    // 判定为拉起过（端口未监听）就记录归属，即便命令超时进程可能已后台存活
    expect(persisted).toEqual([true]);
  });

  it('PATH 无 adb（ENOENT）⇒ reason=no-adb', async () => {
    const exec = makeExec([FAIL('spawn adb ENOENT')]);
    const c = createAdbServerControl({ exec, probePort: async () => false });
    const r = await c.ensureOnStartup();
    expect(r).toMatchObject({ ok: false, reason: 'no-adb' });
  });
});

// ---------------------------------------------------------------------------
// rescan：kill → start → 归属与降级
// ---------------------------------------------------------------------------

describe('createAdbServerControl.rescan', () => {
  it('顺序与预算：kill-server 3s → start-server 10s，归属=true', async () => {
    const exec = makeExec([OK(), OK()]);
    const c = createAdbServerControl({ exec, probePort: async () => true });
    const r = await c.rescan();
    expect(exec.calls.map((x) => x.args[0])).toEqual(['kill-server', 'start-server']);
    expect(exec.calls[0].options?.timeout).toBe(KILL_SERVER_TIMEOUT_SEC);
    expect(exec.calls[1].options?.timeout).toBe(START_SERVER_TIMEOUT_SEC);
    expect(r).toMatchObject({ ok: true, killOk: true, ownedByApp: true, reason: null });
  });

  it('kill-server 失败被容忍，start-server 成功仍算成功', async () => {
    const exec = makeExec([FAIL('Command timeout'), OK()]);
    const c = createAdbServerControl({ exec, probePort: async () => false });
    const r = await c.rescan();
    expect(r).toMatchObject({ ok: true, killOk: false, ownedByApp: true });
  });

  it('start-server 失败 ⇒ 降级（ok:false + reason），不 throw', async () => {
    const exec = makeExec([OK(), FAIL('Command timeout')]);
    const c = createAdbServerControl({ exec, probePort: async () => false });
    const r = await c.rescan();
    expect(r).toMatchObject({ ok: false, killOk: true, reason: 'timeout' });
    expect(c.lastTakeoverAt()).toBeNull(); // 未成功接管不记时间
  });
});

// ---------------------------------------------------------------------------
// decideAutoRescan 纯 reducer：表驱动
// ---------------------------------------------------------------------------

const obsEmpty: RescanObservation = { devicesOk: true, deviceCount: 0, mdnsCount: 0, onlineCount: 0 };
const obsWithDevice: RescanObservation = { devicesOk: true, deviceCount: 1, mdnsCount: 0, onlineCount: 1 };
const obsMdnsOnly: RescanObservation = { devicesOk: true, deviceCount: 0, mdnsCount: 2, onlineCount: 0 };
const obsDevicesFailed: RescanObservation = { devicesOk: false, deviceCount: 0, mdnsCount: 0, onlineCount: 0 };

const S = (emptyStreak: number, lastTriggerAt: number | null = null): AutoRescanState => ({
  emptyStreak,
  lastTriggerAt,
});

describe('decideAutoRescan', () => {
  it('连续 6 个全空 tick ⇒ 第 6 个触发一次，计数清零 + lastTriggerAt 记录', () => {
    let state = S(0);
    for (let i = 1; i < AUTO_RESCAN_EMPTY_THRESHOLD; i++) {
      const d = decideAutoRescan(state, obsEmpty, i * 5000);
      expect(d.trigger).toBe(false);
      state = d.state;
    }
    const last = decideAutoRescan(state, obsEmpty, 6 * 5000);
    expect(last.trigger).toBe(true);
    expect(last.state.emptyStreak).toBe(0);
    expect(last.state.lastTriggerAt).toBe(6 * 5000);
  });

  it('冷却内（<10min）再攒满 6 个空 tick ⇒ 不触发（停，不循环），计数清零', () => {
    const triggeredAt = 6 * 5000;
    let state = S(0, triggeredAt);
    let fired = false;
    for (let i = 1; i <= AUTO_RESCAN_EMPTY_THRESHOLD; i++) {
      const d = decideAutoRescan(state, obsEmpty, triggeredAt + i * 5000);
      state = d.state;
      if (d.trigger) fired = true;
    }
    expect(fired).toBe(false);
    expect(state.lastTriggerAt).toBe(triggeredAt); // 不触发也不动冷却起点
    expect(state.emptyStreak).toBe(0);
  });

  it('冷却结束后再攒满 6 个空 tick ⇒ 允许第二次触发', () => {
    const last = S(5, 0); // 已攒 5 个，上次触发在 t=0
    const d = decideAutoRescan(last, obsEmpty, AUTO_RESCAN_COOLDOWN_MS + 1);
    expect(d.trigger).toBe(true);
    expect(d.state.lastTriggerAt).toBe(AUTO_RESCAN_COOLDOWN_MS + 1);
  });

  it('守卫阻止（blocked=true）⇒ 达阈值也不触发，清零计数', () => {
    const d = decideAutoRescan(S(5), obsEmpty, 1000, { blocked: true });
    expect(d).toEqual({ state: { emptyStreak: 0, lastTriggerAt: null }, trigger: false });
  });

  it.each([
    ['设备在场', obsWithDevice],
    ['仅 mdns 服务', obsMdnsOnly],
    ['devices 路失败（非空表）', obsDevicesFailed],
  ])('%s ⇒ 计数清零不触发', (_name, obs) => {
    const d = decideAutoRescan(S(3), obs, 1000);
    expect(d).toEqual({ state: { emptyStreak: 0, lastTriggerAt: null }, trigger: false });
  });

  it('isFullyEmptyObservation 表驱动', () => {
    expect(isFullyEmptyObservation(obsEmpty)).toBe(true);
    expect(isFullyEmptyObservation(obsWithDevice)).toBe(false);
    expect(isFullyEmptyObservation(obsMdnsOnly)).toBe(false);
    expect(isFullyEmptyObservation(obsDevicesFailed)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// tracker：observe→trigger 编排、并发去重、守卫现取
// ---------------------------------------------------------------------------

describe('createAutoRescanTracker', () => {
  function feed(tracker: ReturnType<typeof createAutoRescanTracker>, n: number, obs = obsEmpty) {
    for (let i = 0; i < n; i++) tracker.observe(obs);
  }

  /** tracker 把 trigger 推到微任务（Promise.resolve().then）；断言前 flush 一轮 */
  async function flush(): Promise<void> {
    await new Promise((r) => setTimeout(r, 0));
  }

  it('空表×6 ⇒ trigger 恰好一次；之后仍空冷却内不再触发（不循环）', async () => {
    let clock = 0;
    const trigger = vi.fn(async () => {
      clock += 5000;
    });
    const tracker = createAutoRescanTracker({ now: () => clock, trigger });
    feed(tracker, AUTO_RESCAN_EMPTY_THRESHOLD);
    await flush();
    expect(trigger).toHaveBeenCalledTimes(1);
    // 时钟推进到 30s：再 20 个空 tick 仍在 10min 冷却内 ⇒ 不循环
    clock = 30_000;
    feed(tracker, 20);
    await flush();
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it('非空观测打断连击：5 空 + 1 有设备 + 5 空 ⇒ 不触发；补齐第 6 个连续空才触发', async () => {
    const trigger = vi.fn();
    const tracker = createAutoRescanTracker({ now: () => 0, trigger });
    feed(tracker, 5);
    tracker.observe(obsWithDevice);
    feed(tracker, 5);
    await flush();
    expect(trigger).not.toHaveBeenCalled();
    feed(tracker, 1); // 第 6 个连续空 ⇒ 触发
    await flush();
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it('守卫活跃（录音/同步）⇒ 达阈值不触发，且守卫每 tick 现取（恢复后可触发）', async () => {
    let guards = { recordingActive: true, syncActive: false };
    const trigger = vi.fn();
    const tracker = createAutoRescanTracker({ now: () => 0, guards: () => guards, trigger });
    feed(tracker, AUTO_RESCAN_EMPTY_THRESHOLD);
    await flush();
    expect(trigger).not.toHaveBeenCalled();
    guards = { recordingActive: false, syncActive: false };
    feed(tracker, AUTO_RESCAN_EMPTY_THRESHOLD);
    await flush();
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it('trigger 在途时后续满足条件不并发起第二路（并发去重 + 冷却回灌）', async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const trigger = vi.fn(async () => {
      await gate;
    });
    let clock = 0;
    const tracker = createAutoRescanTracker({ now: () => clock, trigger });
    feed(tracker, AUTO_RESCAN_EMPTY_THRESHOLD); // 触发并开始 await gate
    await flush();
    expect(trigger).toHaveBeenCalledTimes(1);
    clock = 5 * 60_000; // 5min < 冷却：再攒 6 个空 tick 也不得并发第二路
    feed(tracker, AUTO_RESCAN_EMPTY_THRESHOLD);
    await flush();
    expect(trigger).toHaveBeenCalledTimes(1);
    release();
  });

  it('trigger 抛错被吞，不炸轮询、reset 后可再触发', async () => {
    const trigger = vi.fn(async () => {
      throw new Error('boom');
    });
    const tracker = createAutoRescanTracker({ now: () => 0, trigger });
    feed(tracker, AUTO_RESCAN_EMPTY_THRESHOLD);
    await flush();
    expect(trigger).toHaveBeenCalledTimes(1); // 抛错不影响已完成的第一次
    // 冷却语义：生产由时间推进处理；测试用 reset 清零再验证第二路
    tracker.reset();
    feed(tracker, AUTO_RESCAN_EMPTY_THRESHOLD);
    await flush();
    expect(trigger).toHaveBeenCalledTimes(2);
  });

  it('guards 抛错 ⇒ 按无守卫降级（不静默卡死自愈路径）', async () => {
    const trigger = vi.fn();
    const tracker = createAutoRescanTracker({
      now: () => 0,
      guards: () => {
        throw new Error('monitor not ready');
      },
      trigger,
    });
    feed(tracker, AUTO_RESCAN_EMPTY_THRESHOLD);
    await flush();
    expect(trigger).toHaveBeenCalledTimes(1);
  });
});

describe('常量与设置键', () => {
  it('预算与阈值钉死（任务书数值）', () => {
    expect(START_SERVER_TIMEOUT_SEC).toBe(10);
    expect(KILL_SERVER_TIMEOUT_SEC).toBe(3);
    expect(AUTO_RESCAN_EMPTY_THRESHOLD).toBe(6);
    expect(AUTO_RESCAN_COOLDOWN_MS).toBe(10 * 60_000);
    expect(ADB_SERVER_OWNED_SETTING_KEY).toBe('adb_server_owned_by_app');
  });
});
