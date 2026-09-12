/**
 * 投影模式（mirror-mode）：**单实例**设备镜像 + 通话录音并存。
 *
 * 为什么单独一层：镜像窗口是"用户看得见的进程"，它的生命周期必须可预期——
 *  1. **单实例**：全应用最多一路镜像。同一设备重复点 = 幂等（不双开窗口）；
 *     换设备 = 先收掉旧窗口再起新的（"搬家"，绝不留下两个孤儿窗口）。
 *  2. **只杀自己生的**：回收沿用 scrcpyRunner 的铁律——按本工具 PID + 本路 scid 精确回收，
 *     绝不按进程名批量杀（任务书 §2.3；用户自己开的 scrcpy 窗口必须活着）。
 *  3. **与录音并存**：镜像带 `--no-audio`，不占 AudioRecord ⇒ 不进入 Android 并发捕获策略的
 *     适用面，录音路不会被它静音；反过来 scrcpyRunner 的"自己人"登记表保证录音侧
 *     冲突探测不会把自己的镜像当成外部会话、给每一通录音贴上假的"可能被并发静音"告警。
 *  4. **有看门狗**：默认 6 小时自动收尾，App 崩溃时不会留下永久镜像窗口。
 */
import type { CallAudioSettings } from '../db/types';
import type { ScrcpyResolution } from './paths';
import type { CaptureSession, StopResult } from './scrcpyRunner';

/** 镜像窗口看门狗（秒）：6 小时，够覆盖一个工作日，又不至于留孤儿 */
export const MIRROR_WATCHDOG_SEC = 6 * 3600;
/** 默认限宽（像素）：两边同时跑时少抢设备侧编码资源 */
export const MIRROR_MAX_SIZE = 1024;

export type MirrorStatusKind = 'off' | 'starting' | 'running' | 'error';

export interface MirrorState {
  status: MirrorStatusKind;
  serial: string | null;
  deviceName: string | null;
  pid: number | null;
  startedAt: number | null;
  error: string | null;
  /** 本工具当前存活的镜像路数（设计上恒 ≤1，>1 就说明单实例约束被破坏） */
  instances: number;
  watchdogSec: number;
  /** status=off 但并非用户主动收起时写原因（例：看门狗到点、窗口被关掉） */
  endedReason?: string | null;
}

export const MIRROR_OFF: MirrorState = {
  status: 'off',
  serial: null,
  deviceName: null,
  pid: null,
  startedAt: null,
  error: null,
  instances: 0,
  watchdogSec: MIRROR_WATCHDOG_SEC,
  endedReason: null,
};

export interface MirrorDeps {
  loadSettings(): CallAudioSettings;
  resolveExe(cfg: CallAudioSettings): ScrcpyResolution;
  deviceInfo(serial: string): { name: string | null };
  startMirror(input: {
    exe: string;
    serial: string;
    title?: string;
    maxSize?: number;
    readOnly?: boolean;
    maxSeconds?: number;
    log?: (m: string) => void;
  }): Promise<CaptureSession>;
  stopMirror(session: CaptureSession, opts?: { log?: (m: string) => void }): Promise<StopResult>;
  /** 子进程是否还活着（用户手动关掉窗口时状态要能自己纠正） */
  isAlive(pid: number): boolean;
  log(msg: string): void;
  emit?(ev: { type: 'mirror'; status: MirrorStatusKind; serial: string | null; error: string | null }): void;
  now(): number;
}

export interface MirrorActionResult {
  ok: boolean;
  error: string | null;
  state: MirrorState;
  /** true = 目标设备已在镜像中，本次是幂等空操作（没有开第二个窗口） */
  alreadyRunning?: boolean;
  /** 换设备时写清"从哪台搬走的"，UI 好告诉用户旧窗口是被本工具关掉的 */
  movedFrom?: string | null;
}

/** 窗口标题：让用户在任务栏/标题栏一眼认出是本工具开的 */
export function mirrorWindowTitle(serial: string, name: string | null): string {
  return `通话录音·设备投影 — ${name || serial}`;
}

export class MirrorManager {
  private session: CaptureSession | null = null;

  private startingSerial: string | null = null;

  private lastError: string | null = null;

  /** 窗口不是被用户“收起”而是自己没了时的说明（看门狗到点 / 窗口被手关） */
  private endedReason: string | null = null;

  /**
   * 启动过程中被要求取消的目标（设备被 untrack，评审 P2-5）：
   * stopFor() 看不见还没成型的 session，只能标取消，由 start() 在提交前复查并丢弃。
   */
  private cancelSerial: string | null = null;

  constructor(private readonly deps: MirrorDeps) {}

  /**
   * 当前状态。自带纠正：窗口被用户手关（或看门狗到点自退）后，
   * 下一次读状态就回到 off，不需要额外定时器，也不会一直显示"在投影"。
   */
  status(): MirrorState {
    const s = this.session;
    if (!s) {
      return {
        ...MIRROR_OFF,
        status: this.startingSerial ? 'starting' : this.lastError ? 'error' : 'off',
        serial: this.startingSerial,
        error: this.lastError,
        endedReason: this.endedReason,
      };
    }
    if (!this.deps.isAlive(s.pid)) {
      // 进程没了：区分“看门狗到点”与“用户自己关窗口”，两者都得说人话（评审 P2-8）
      const watchdogHit =
        this.deps.now() - s.startedAt >= MIRROR_WATCHDOG_SEC * 1000 - 5000;
      this.endedReason = watchdogHit
        ? `投影已达 ${MIRROR_WATCHDOG_SEC / 3600} 小时自动收尾（防孤儿进程），需要重新打开`
        : '投影窗口已关闭（窗口被关掉或 scrcpy 自行退出）';
      this.session = null;
      return { ...MIRROR_OFF, endedReason: this.endedReason };
    }
    return {
      status: 'running',
      serial: s.serial,
      deviceName: this.deps.deviceInfo(s.serial).name,
      pid: s.pid,
      startedAt: s.startedAt,
      error: null,
      instances: 1,
      watchdogSec: MIRROR_WATCHDOG_SEC,
      endedReason: null,
    };
  }

  /**
   * 开（或换）镜像窗口。**单实例**：
   *  - 同一设备重复调用 ⇒ 幂等返回，不再 spawn；
   *  - 不同设备 ⇒ 先优雅收掉旧窗口，再起新的；
   *  - 正在启动中 ⇒ 直接拒绝（不排队，避免两个窗口叠出来）。
   */
  async start(serial: string): Promise<MirrorActionResult> {
    const target = String(serial ?? '').trim();
    if (!target) return { ok: false, error: '未指定设备', state: this.status() };
    if (this.startingSerial) {
      return { ok: false, error: `上一台投影还在启动中（${this.startingSerial}），请稍后再试`, state: this.status() };
    }
    const cur = this.status();
    if (cur.status === 'running' && cur.serial === target) {
      return { ok: true, error: null, state: cur, alreadyRunning: true };
    }
    // 闩必须在**任何 await 之前**上（评审 P2-4）：旧代码先 await stop() 再设闩，
    // 而 stop() 进门就把 session 置 null ⇒ 搬家期间 status() 读到 off，
    // 第二个 start() 会跳过收旧、直接 spawn，第一个调用恢复后又 spawn 一次 ⇒ 两个窗口。
    this.startingSerial = target;
    this.endedReason = null;
    this.deps.emit?.({ type: 'mirror', status: 'starting', serial: target, error: null });
    let movedFrom: string | null = null;
    try {
      const cfg = this.deps.loadSettings();
      const res = this.deps.resolveExe(cfg);
      if (!res.exe) {
        this.lastError = `未找到 scrcpy（已尝试：${res.tried.join('；')}）`;
        return { ok: false, error: this.lastError, state: this.status() };
      }
      if (cur.status === 'running') {
        // 单实例：换设备 = 搬家。旧窗口是本工具开的，所以允许收；
        // 收失败也不能起新的，否则会同时存在两个窗口。
        const stopped = await this.stop();
        if (!stopped.ok) return { ok: false, error: stopped.error, state: stopped.state };
        movedFrom = cur.serial;
      }
      const name = this.deps.deviceInfo(target).name;
      const session = await this.deps.startMirror({
        exe: res.exe,
        serial: target,
        title: mirrorWindowTitle(target, name),
        maxSize: MIRROR_MAX_SIZE,
        maxSeconds: MIRROR_WATCHDOG_SEC,
        log: (m) => this.deps.log(m),
      });
      // 启动期间设备被停止监控了（untrackDevice 只能标取消）⇒ 不提交这路窗口
      if (this.cancelSerial === target) {
        this.cancelSerial = null;
        this.startingSerial = null;
        await this.deps.stopMirror(session, { log: (m) => this.deps.log(m) }).catch(() => undefined);
        this.session = null;
        this.lastError = null;
        return { ok: false, error: '设备已停止监控，投影已取消', state: this.status() };
      }
      this.session = session;
      this.lastError = null;
      // scrcpy 在设备不在线/adb 报错时会“启动即退”，不查就会报一句错谎。
      // 探一下子进程还在不在，不在就归为失败（同时顺手把设备侧残留收掉）。
      if (!this.deps.isAlive(session.pid)) {
        this.session = null;
        await this.deps.stopMirror(session, { log: (m) => this.deps.log(m) }).catch(() => undefined);
        this.lastError = '镜像窗口启动后立即退出：多为设备已拔线/adb 连接断开，或 scrcpy 不可用（看日志里 scrcpy 自己的报错）';
        // 搬家搬到一半发现新设备起不来 ⇒ 原窗口已被收掉，尽力搬回去（闩仍持住，不起第二路）
        const restored = movedFrom ? await this.restore(movedFrom, res.exe) : null;
        if (restored) this.lastError += `（已重新打开原设备 ${this.deps.deviceInfo(restored).name || restored} 的投影）`;
        const st = this.status();
        this.deps.emit?.({ type: 'mirror', status: st.status, serial: st.serial, error: this.lastError });
        return { ok: false, error: this.lastError, state: st, movedFrom: restored ? null : movedFrom };
      }
      const state = this.status();
      this.deps.log(`投影模式已开启：${name || target}（pid ${session.pid}，${MIRROR_WATCHDOG_SEC / 3600}h 后自动收尾）`);
      this.deps.emit?.({ type: 'mirror', status: state.status, serial: state.serial, error: null });
      return { ok: true, error: null, state, movedFrom };
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
      // 搬家搬到一半失败 ⇒ 原来的窗口已经被收了。尽力搬回去：
      // 不能因为选错一台设备，就把用户本来能用的投影弄丢。
      const exe = this.deps.resolveExe(this.deps.loadSettings()).exe;
      const restored = movedFrom && exe ? await this.restore(movedFrom, exe) : null;
      if (restored) this.lastError += `（已重新打开原设备 ${this.deps.deviceInfo(restored).name || restored} 的投影）`;
      const stAfterFail = this.status();
      this.deps.emit?.({ type: 'mirror', status: stAfterFail.status, serial: stAfterFail.serial, error: this.lastError });
      return { ok: false, error: this.lastError, state: stAfterFail, movedFrom: restored ? null : movedFrom };
    } finally {
      // 闩只在 finally 里落（评审 P2-4）：之前任何一处提前清除都会给并发 start 开窗
      this.startingSerial = null;
    }
  }

  /**
   * 搬家失败后的回退：重新起原来那台。成功返回该 serial，失败返回 null（不抛）。
   * 不走 start()：避开单实例/启动中标记的递归判断。
   */
  private async restore(serial: string, exe: string): Promise<string | null> {
    try {
      const name = this.deps.deviceInfo(serial).name;
      const session = await this.deps.startMirror({
        exe,
        serial,
        title: mirrorWindowTitle(serial, name),
        maxSize: MIRROR_MAX_SIZE,
        maxSeconds: MIRROR_WATCHDOG_SEC,
        log: (m) => this.deps.log(`回退原设备：${m}`),
      });
      if (!this.deps.isAlive(session.pid)) {
        await this.deps.stopMirror(session, { log: (m) => this.deps.log(m) }).catch(() => undefined);
        return null;
      }
      this.session = session;
      this.deps.log(`已回退到原设备投影：${name || serial}`);
      return serial;
    } catch (e) {
      this.deps.log(`回退原设备投影失败：${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  /** 关掉镜像窗口（只关自己开的那一路） */
  async stop(): Promise<MirrorActionResult> {
    const s = this.session;
    if (!s) {
      this.lastError = null;
      this.cancelSerial = null;
      return { ok: true, error: null, state: MIRROR_OFF };
    }
    this.endedReason = null; // 用户主动收起 ⇒ 不再报“自己没了”的原因
    this.session = null; // 先摘掉：并发调用 stop() 不会重复杀
    try {
      const r = await this.deps.stopMirror(s, { log: (m) => this.deps.log(m) });
      // graceful=false 只代表“没跟它好好告别”（Windows 下常这样），进程已被按 PID 回收
      // ⇒ 窗口确实关了，允许继续后续动作；真正的失败只算抛错。
      const warn = r.graceful ? null : (r.error ?? '镜像进程未优雅退出（已按 PID 回收，不影响录音）');
      // 未优雅退出不是“错”：窗口已经没了。只把它当本次调用的提示，不留在状态里，
      // 否则状态牌会长期挂着“error”，而真正起不来的 error 会被淡化。
      this.lastError = null;
      this.deps.log(`投影模式已关闭：${s.serial}${r.killedDevicePids.length ? `（设备侧回收 ${r.killedDevicePids.length} 个进程）` : ''}`);
      const state = this.status();
      this.deps.emit?.({ type: 'mirror', status: state.status, serial: null, error: warn });
      return { ok: true, error: warn, state };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.lastError = msg;
      // 回收失败 ⇒ 把会话放回去：不能“忘了一个可能还开着的窗口”，
      // 否则用户再点一次也关不了，而 start() 会当成没窗口去起第二路。
      this.session ??= s;
      this.deps.emit?.({ type: 'mirror', status: 'error', serial: s.serial, error: msg });
      return { ok: false, error: msg, state: this.status() };
    }
  }

  /** 设备被移除/停止监控时：只收挂在这台设备上的窗口（包括正在启动中的那一路） */
  async stopFor(serial: string): Promise<boolean> {
    if (this.session?.serial === serial) {
      await this.stop();
      return true;
    }
    if (this.startingSerial === serial) {
      // 正在 spawn：标取消，start() 会在提交前把刚起的那路收掉
      this.cancelSerial = serial;
      return true;
    }
    return false;
  }

  /** 退出前收尾（bootstrap 的 shutdown 调） */
  async shutdown(): Promise<void> {
    await this.stop();
  }
}
