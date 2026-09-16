/**
 * T4-quit-cleanup：退出时的受控 adb 收尾（before-quit 决策 + 执行，一次性闩）。
 *
 * 背景：before-quit 过去只杀自 spawn 的 scrcpy，`adb -L tcp:5037 fork-server server`
 * 是孤儿进程必然残留（关窗又只是隐藏托盘，放大「已关闭」错觉）。收尾规则（任务书）：
 *  - 仅当「server 归属 = 本应用拉起」且配置 killAdbOnQuit ≠ false（默认 true）时
 *    才执行 `adb kill-server`（走 adb.js runAdbCommand 口径，预算 3s）；
 *  - 归属未知（settings 无记录 / 旧版升级）→ 不杀，仅 log 提示——别人的 server 不动；
 *  - 退出路径上任何失败/超时只 warn/log，绝不阻塞退出；
 *  - 多窗口/二次 before-quit 不重复执行（runOnce 自带闩，main.js 侧另有 quitCleanupDone）。
 *
 * 归属判定输入双源（决策纯函数入参化，单测零进程）：
 *  - memoryOwned：本进程接管结论（registryHost.isAdbServerOwnedByApp()，未接管过时为 false）；
 *  - ownershipRecord：落盘记录 settings[ADB_SERVER_OWNED_SETTING_KEY]（'1'/'0'/缺失），
 *    覆盖「本次会话接管前就退出」与「落盘失败退内存」两侧盲区。
 * 纪律：零 electron / 零 database 依赖；readSetting、killServer 由 main.js 注入。
 */
import {
  ADB_SERVER_OWNED_SETTING_KEY,
  KILL_SERVER_TIMEOUT_SEC,
} from './adbServerControl';

/** settings KV 键：退出时是否允许 kill-server（缺失/任意非 false 值 = 默认允许） */
export const KILL_ADB_ON_QUIT_SETTING_KEY = 'kill_adb_on_quit';

/** kill-server 整体预算（毫秒）：与 adbServerControl 的 3s 口径同源 */
export const QUIT_KILL_SERVER_BUDGET_MS = KILL_SERVER_TIMEOUT_SEC * 1000;

// ---------------------------------------------------------------------------
// 纯决策
// ---------------------------------------------------------------------------

export type OwnershipState = 'owned' | 'unowned' | 'unknown';

export interface QuitAdbDecisionInput {
  /** 本进程接管内存结论（true = 确定由本应用拉起） */
  memoryOwned: boolean;
  /** settings 归属落盘（'1'/'0'/null|undefined = 无记录） */
  ownershipRecord?: string | null;
  /** settings killAdbOnQuit 原值（false/'0'/'false' = 关；其余含缺失 = 默认 true） */
  killSetting?: string | boolean | null;
}

export interface QuitAdbDecision {
  kill: boolean;
  ownership: OwnershipState;
  killEnabled: boolean;
  reason: 'kill' | 'disabled-by-setting' | 'unowned' | 'ownership-unknown';
}

/** 配置视为 false 的落盘形态（settings KV 只能存字符串，兼容布尔入参便于测试） */
function settingIsOff(v: string | boolean | null | undefined): boolean {
  if (v === false) return true;
  if (typeof v !== 'string') return false;
  const s = v.trim().toLowerCase();
  return s === '0' || s === 'false';
}

/**
 * 纯函数：退出收尾 kill 决策。规则顺序 = 用户意图优先：
 * 配置 off → 一律不杀；否则 owned→杀、unowned→不杀、unknown→不杀（调用方 log 提示）。
 * 归属：内存 true 或落盘 '1' → owned；落盘 '0' → unowned；其余 → unknown。
 */
export function decideAdbQuitCleanup(input: QuitAdbDecisionInput): QuitAdbDecision {
  const killEnabled = !settingIsOff(input.killSetting);
  const record = typeof input.ownershipRecord === 'string' ? input.ownershipRecord.trim() : '';
  const ownership: OwnershipState =
    input.memoryOwned === true || record === '1' ? 'owned' : record === '0' ? 'unowned' : 'unknown';
  if (!killEnabled) {
    return { kill: false, ownership, killEnabled: false, reason: 'disabled-by-setting' };
  }
  if (ownership === 'owned') {
    return { kill: true, ownership, killEnabled: true, reason: 'kill' };
  }
  return {
    kill: false,
    ownership,
    killEnabled: true,
    reason: ownership === 'unowned' ? 'unowned' : 'ownership-unknown',
  };
}

// ---------------------------------------------------------------------------
// 一次性执行器（注入 killServer，永不 throw / 永不超预算）
// ---------------------------------------------------------------------------

export interface QuitAdbKillResult {
  success: boolean;
  output?: string;
}

export interface QuitAdbCleanupDeps {
  /** registryHost.isAdbServerOwnedByApp 转发（本进程接管内存结论） */
  getMemoryOwned: () => boolean;
  /** getSetting 转发；抛错视为无记录（降级不杀） */
  readSetting: (key: string) => string | null | undefined;
  /** adb.js runAdbCommand(['kill-server'], { timeout: 3 }) 转发（命令级超时在内） */
  killServer: () => Promise<QuitAdbKillResult>;
  /** 整体预算（毫秒，双保险：Promise 永不 settle 时兜底），默认 3s */
  budgetMs?: number;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}

export interface QuitAdbRunOutcome {
  /** 是否真正发起了 kill-server（false = 决策跳过 / 已执行过 / 读配置抛错） */
  attempted: boolean;
  killed: boolean;
  timedOut: boolean;
  decision: QuitAdbDecision | null;
}

export interface QuitAdbCleanup {
  /** 首次调用执行决策，之后再调直接返回「已执行」——防二次 before-quit 重复 kill */
  runOnce(): Promise<QuitAdbRunOutcome>;
}

export function createQuitAdbCleanup(deps: QuitAdbCleanupDeps): QuitAdbCleanup {
  const budgetMs = deps.budgetMs ?? QUIT_KILL_SERVER_BUDGET_MS;
  const log = deps.log ?? ((msg: string) => console.log(msg));
  const warn = deps.warn ?? ((msg: string) => console.warn(msg));
  let done = false;

  const readSettingSafe = (key: string): string | null => {
    try {
      const v = deps.readSetting(key);
      return v === undefined ? null : v;
    } catch (err) {
      warn(`[quit] 读取设置 ${key} 失败（按缺失处理）：${String((err as Error)?.message ?? err)}`);
      return null;
    }
  };

  async function runOnce(): Promise<QuitAdbRunOutcome> {
    if (done) {
      return { attempted: false, killed: false, timedOut: false, decision: null };
    }
    done = true;
    let memoryOwned = false;
    try {
      memoryOwned = deps.getMemoryOwned() === true;
    } catch (err) {
      warn(`[quit] 读取 adb 归属内存标记失败（按未知处理）：${String((err as Error)?.message ?? err)}`);
    }
    const decision = decideAdbQuitCleanup({
      memoryOwned,
      ownershipRecord: readSettingSafe(ADB_SERVER_OWNED_SETTING_KEY),
      killSetting: readSettingSafe(KILL_ADB_ON_QUIT_SETTING_KEY),
    });
    if (!decision.kill) {
      if (decision.reason === 'ownership-unknown') {
        log('[quit] ADB server 归属未知（无接管记录/旧版升级），不执行 kill-server，避免影响其他工具的 adb');
      } else {
        log(`[quit] 跳过 adb kill-server（${decision.reason}）`);
      }
      return { attempted: false, killed: false, timedOut: false, decision };
    }
    // 双保险预算：命令级 3s 由 runAdbCommand 保证；这里再兜「Promise 永不 settle」
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), budgetMs);
    });
    const kill = Promise.resolve()
      .then(() => deps.killServer())
      .catch((err): QuitAdbKillResult => ({ success: false, output: String((err as Error)?.message ?? err) }));
    try {
      const raced = await Promise.race([kill, budget]);
      if (raced === 'timeout') {
        warn(`[quit] adb kill-server 超时（预算 ${budgetMs}ms），不阻塞退出`);
        return { attempted: true, killed: false, timedOut: true, decision };
      }
      if (!raced.success) {
        warn(`[quit] adb kill-server 未成功（容忍，不阻塞退出）：${(raced.output ?? '').trim()}`);
        return { attempted: true, killed: false, timedOut: false, decision };
      }
      log('[quit] adb kill-server 完成（server 由本应用拉起，正常收尾）');
      return { attempted: true, killed: true, timedOut: false, decision };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  return { runOnce };
}
