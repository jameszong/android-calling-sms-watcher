/**
 * T4-quit-cleanup：退出受控 adb 收尾测试（quitCleanup.ts）。
 *
 * 零真机零 adb：getMemoryOwned / readSetting / killServer 全部注入假件；
 * 表驱动覆盖 kill 决策（owned→杀 / unowned→不杀 / 未知→不杀 / 配置 off→不杀），
 * 并覆盖执行器的一次性闩（重复触发只 kill 一次）与超时/抛错只 warn 不阻塞。
 */
import { describe, it, expect, vi } from 'vitest';
import {
  KILL_ADB_ON_QUIT_SETTING_KEY,
  QUIT_KILL_SERVER_BUDGET_MS,
  createQuitAdbCleanup,
  decideAdbQuitCleanup,
  type QuitAdbDecisionInput,
} from '../../src/deviceIdentity/quitCleanup';
import { ADB_SERVER_OWNED_SETTING_KEY, KILL_SERVER_TIMEOUT_SEC } from '../../src/deviceIdentity/adbServerControl';

// ---------------------------------------------------------------------------
// decideAdbQuitCleanup：纯决策表驱动
// ---------------------------------------------------------------------------

describe('decideAdbQuitCleanup（表驱动）', () => {
  it.each<[string, QuitAdbDecisionInput, { kill: boolean; reason: string }]>([
    ['内存 owned → 杀', { memoryOwned: true, ownershipRecord: null, killSetting: null }, { kill: true, reason: 'kill' }],
    ['落盘 1 → 杀', { memoryOwned: false, ownershipRecord: '1', killSetting: null }, { kill: true, reason: 'kill' }],
    ['owned + 配置任意非 false → 杀', { memoryOwned: true, ownershipRecord: '1', killSetting: '1' }, { kill: true, reason: 'kill' }],
    ['unowned（内存 false + 落盘 0）→ 不杀', { memoryOwned: false, ownershipRecord: '0', killSetting: null }, { kill: false, reason: 'unowned' }],
    ['归属未知（无记录）→ 不杀', { memoryOwned: false, ownershipRecord: null, killSetting: null }, { kill: false, reason: 'ownership-unknown' }],
    ['未知 + 脏记录 → 不杀', { memoryOwned: false, ownershipRecord: 'yes', killSetting: undefined }, { kill: false, reason: 'ownership-unknown' }],
    ['owned + 配置 0 → 不杀（用户意图优先）', { memoryOwned: true, ownershipRecord: '1', killSetting: '0' }, { kill: false, reason: 'disabled-by-setting' }],
    ['owned + 配置 false → 不杀', { memoryOwned: true, ownershipRecord: '1', killSetting: false }, { kill: false, reason: 'disabled-by-setting' }],
    ['owned + 配置 FALSE（大小写/空格容忍）→ 不杀', { memoryOwned: true, ownershipRecord: '1', killSetting: ' False ' }, { kill: false, reason: 'disabled-by-setting' }],
    ['unowned + 配置 off → 不杀（reason 记 disabled）', { memoryOwned: false, ownershipRecord: '0', killSetting: '0' }, { kill: false, reason: 'disabled-by-setting' }],
  ])('%s', (_name, input, want) => {
    const d = decideAdbQuitCleanup(input);
    expect(d.kill).toBe(want.kill);
    expect(d.reason).toBe(want.reason);
  });

  it('缺省 killSetting（旧版从未写过配置）= 默认 true', () => {
    expect(decideAdbQuitCleanup({ memoryOwned: true }).kill).toBe(true);
    expect(decideAdbQuitCleanup({ memoryOwned: true }).killEnabled).toBe(true);
  });

  it('配置键与归属键不混用（KILL_ADB_ON_QUIT 存在且与归属键不同）', () => {
    expect(KILL_ADB_ON_QUIT_SETTING_KEY).toBe('kill_adb_on_quit');
    expect(KILL_ADB_ON_QUIT_SETTING_KEY).not.toBe(ADB_SERVER_OWNED_SETTING_KEY);
  });

  it('预算常量与 adbServerControl 的 3s 口径同源', () => {
    expect(QUIT_KILL_SERVER_BUDGET_MS).toBe(KILL_SERVER_TIMEOUT_SEC * 1000);
    expect(QUIT_KILL_SERVER_BUDGET_MS).toBe(3000);
  });
});

// ---------------------------------------------------------------------------
// createQuitAdbCleanup：注入执行 + 闩 + 失败/超时兜底
// ---------------------------------------------------------------------------

type Settings = Record<string, string | null>;
type Deps = Parameters<typeof createQuitAdbCleanup>[0];

function makeDeps(overrides: Partial<Deps> & { settings?: Settings } = {}) {
  const { settings: extra = {}, ...depOverrides } = overrides;
  const settings: Settings = { [ADB_SERVER_OWNED_SETTING_KEY]: '1', ...extra };
  const calls: number[] = [];
  const logs: string[] = [];
  const warns: string[] = [];
  const deps = {
    getMemoryOwned: () => false,
    readSetting: (key: string) => settings[key] ?? null,
    killServer: () => {
      calls.push(1);
      return Promise.resolve({ success: true, output: '' });
    },
    log: (m: string) => void logs.push(m),
    warn: (m: string) => void warns.push(m),
    ...depOverrides,
  };
  return { deps, calls, logs, warns };
}

describe('createQuitAdbCleanup', () => {
  it('owned → 执行 kill-server 一次，attempted/killed 均 true', async () => {
    const { deps, calls } = makeDeps();
    const c = createQuitAdbCleanup(deps);
    const r = await c.runOnce();
    expect(r).toMatchObject({ attempted: true, killed: true, timedOut: false });
    expect(r.decision?.reason).toBe('kill');
    expect(calls).toHaveLength(1);
  });

  it('重复触发（二次 before-quit）→ 只执行一次', async () => {
    const { deps, calls } = makeDeps();
    const c = createQuitAdbCleanup(deps);
    await c.runOnce();
    const r2 = await c.runOnce();
    expect(r2).toMatchObject({ attempted: false, killed: false });
    expect(r2.decision).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it('unowned → 不调 killServer', async () => {
    const { deps, calls, logs } = makeDeps({ settings: { [ADB_SERVER_OWNED_SETTING_KEY]: '0' } });
    const r = await createQuitAdbCleanup(deps).runOnce();
    expect(r).toMatchObject({ attempted: false, killed: false });
    expect(r.decision?.reason).toBe('unowned');
    expect(calls).toHaveLength(0);
    expect(logs.some((l) => l.includes('unowned'))).toBe(true);
  });

  it('归属未知 → 不杀且 log 提示（旧版升级场景）', async () => {
    const { deps, calls, logs } = makeDeps({ settings: { [ADB_SERVER_OWNED_SETTING_KEY]: null } });
    const r = await createQuitAdbCleanup(deps).runOnce();
    expect(r.decision?.reason).toBe('ownership-unknown');
    expect(calls).toHaveLength(0);
    expect(logs.some((l) => l.includes('归属未知'))).toBe(true);
  });

  it('配置 killAdbOnQuit=0 → owned 也不杀', async () => {
    const { deps, calls } = makeDeps({ settings: { [KILL_ADB_ON_QUIT_SETTING_KEY]: '0' } });
    const r = await createQuitAdbCleanup(deps).runOnce();
    expect(r.decision?.reason).toBe('disabled-by-setting');
    expect(calls).toHaveLength(0);
  });

  it('内存 owned=true 但落盘缺失 → 仍杀（双源并集）', async () => {
    const { deps, calls } = makeDeps({
      getMemoryOwned: () => true,
      settings: { [ADB_SERVER_OWNED_SETTING_KEY]: null },
    });
    const r = await createQuitAdbCleanup(deps).runOnce();
    expect(r.killed).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it('kill-server 失败（success:false）→ warn 不 throw，killed=false', async () => {
    const { deps, warns } = makeDeps({
      killServer: () => Promise.resolve({ success: false, output: 'adb: cannot connect to daemon' }),
    });
    const r = await createQuitAdbCleanup(deps).runOnce();
    expect(r).toMatchObject({ attempted: true, killed: false, timedOut: false });
    expect(warns.some((w) => w.includes('cannot connect'))).toBe(true);
  });

  it('kill-server 抛错 → warn 不阻塞退出', async () => {
    const { deps, warns } = makeDeps({
      killServer: () => Promise.reject(new Error('spawn boom')),
    });
    const r = await createQuitAdbCleanup(deps).runOnce();
    expect(r).toMatchObject({ attempted: true, killed: false, timedOut: false });
    expect(warns.some((w) => w.includes('spawn boom'))).toBe(true);
  });

  it('kill-server 永不 settle → 预算超时后 warn 返回，不阻塞（不 kill 第二次）', async () => {
    const never = vi.fn(() => new Promise<never>(() => {}));
    const { deps, warns } = makeDeps({ killServer: never, budgetMs: 30 });
    const start = Date.now();
    const r = await createQuitAdbCleanup(deps).runOnce();
    expect(r).toMatchObject({ attempted: true, killed: false, timedOut: true });
    expect(Date.now() - start).toBeLessThan(1000);
    expect(warns.some((w) => w.includes('超时'))).toBe(true);
  });

  it('readSetting 抛错（DB 异常）→ 按无记录降级，不 throw', async () => {
    const { deps, calls, warns } = makeDeps({
      readSetting: () => {
        throw new Error('SQLITE_BUSY');
      },
    });
    const r = await createQuitAdbCleanup(deps).runOnce();
    expect(r).toMatchObject({ attempted: false, killed: false });
    expect(r.decision?.reason).toBe('ownership-unknown');
    expect(calls).toHaveLength(0);
    expect(warns.length).toBeGreaterThan(0);
  });
});
