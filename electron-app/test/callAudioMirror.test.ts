/**
 * 投影模式（mirror-mode）：单实例镜像 + 与录音并存。
 *
 * 三条必须被测试钉死的契约（docs/开发任务书-通话录音.md §2.3 铁律 + 决策记录）：
 *  1. 镜像命令行**必须 `--no-audio`**：音频通路一旦被镜像占住，Android 并发捕获策略
 *     会把正在跑的录音静音（真机实测过），那等于"开了投影就录不到音"。
 *  2. **单实例**：同设备重复开 = 幂等不双开；换设备 = 先收旧窗口再起新的（搬家）。
 *  3. 回收只碰本工具自己起的 PID/scid；冲突探测不得把自己的镜像当"外部会话"
 *     （否则投影期间每通录音都会挂一个假的"可能被并发静音"告警）。
 *
 * 零设备、零 spawn：MirrorManager 走注入端口；命令行与"自己人"过滤是纯函数。
 */
import { describe, it, expect, vi } from 'vitest';
import {
  buildMirrorArgs,
  buildScrcpyArgs,
  foreignServerPids,
  listScrcpyProcsOnDevice,
  ownDeviceProcMatches,
  foreignDeviceProcs,
  foreignPcPids,
  type OwnInstance,
  type DeviceScrcpyProc,
  type CaptureSession,
  type StopResult,
} from '../src/callAudio/scrcpyRunner';
import { MirrorManager, mirrorWindowTitle, MIRROR_WATCHDOG_SEC, type MirrorDeps } from '../src/callAudio/mirrorService';
import type { CallAudioSettings } from '../src/db/types';

/* ============================ 命令行契约 ============================ */

describe('buildMirrorArgs · 投影必须带 --no-audio', () => {
  const args = buildMirrorArgs({ serial: 'R5CN90784DH' });

  it('不开音频采集（这是"投影 + 录音"能并存的唯一前提）', () => {
    expect(args).toContain('--no-audio');
    expect(args).not.toContain('--audio-source');
    expect(args.join(' ')).not.toMatch(/record/);
  });

  it('必须有窗口（不是 headless），且不能被误当成采集路参数', () => {
    expect(args).not.toContain('--no-window');
    expect(args).not.toContain('--no-video');
    expect(args).not.toContain('--no-audio-playback');
  });

  it('带设备、标题、看门狗与限宽', () => {
    expect(args.slice(args.indexOf('--serial') + 1, args.indexOf('--serial') + 2)).toEqual(['R5CN90784DH']);
    expect(args).toContain('--window-title');
    expect(args[args.indexOf('--window-title') + 1]).toBe('通话录音设备投影');
    expect(args[args.indexOf('--time-limit') + 1]).toBe(String(MIRROR_WATCHDOG_SEC));
    expect(Number(args[args.indexOf('--max-size') + 1])).toBeGreaterThan(0);
  });

  it('readOnly 才加 --no-control；默认允许操作手机', () => {
    expect(buildMirrorArgs({ serial: 'A' })).not.toContain('--no-control');
    expect(buildMirrorArgs({ serial: 'A', readOnly: true })).toContain('--no-control');
  });

  it('标题与限宽可覆盖，异常值回默认（不把 0/负数传下去）', () => {
    const a = buildMirrorArgs({ serial: 'A', title: '我的手机', maxSize: 800 });
    expect(a[a.indexOf('--window-title') + 1]).toBe('我的手机');
    expect(a[a.indexOf('--max-size') + 1]).toBe('800');
    const b = buildMirrorArgs({ serial: 'A', maxSize: 0 });
    expect(Number(b[b.indexOf('--max-size') + 1])).toBeGreaterThan(0);
  });

  it('超长标题截断（scrcpy 传参不换行，中文设备名很容易顶到 80）', () => {
    const a = buildMirrorArgs({ serial: 'A', title: 'x'.repeat(200) });
    expect(String(a[a.indexOf('--window-title') + 1]).length).toBeLessThanOrEqual(80);
  });
});

describe('mirrorWindowTitle', () => {
  it('优先设备名，没有名字时退回 serial（任务栏里必须能认出是哪台）', () => {
    expect(mirrorWindowTitle('R5CN', 'SM-G9880')).toContain('SM-G9880');
    expect(mirrorWindowTitle('R5CN', null)).toContain('R5CN');
  });
});

/* ============================ 冲突探测的"自己人"识别 ============================ */

const own = (over: Partial<OwnInstance> = {}): OwnInstance => ({
  pcPid: 1000,
  serial: 'R5CN',
  kind: 'mirror',
  deviceScid: '0a0b0c0d',
  devicePids: [777],
  ...over,
});

describe('自己人过滤 · 投影与录音互不当成冲突', () => {
  it('设备侧：scid 或 PID 命中任一自有会话 ⇒ 不是外人', () => {
    expect(ownDeviceProcMatches([own()], { pid: 777, scid: null })).toBe(true);
    expect(ownDeviceProcMatches([own()], { pid: 999, scid: '0a0b0c0d' })).toBe(true);
    expect(ownDeviceProcMatches([own()], { pid: 999, scid: 'ffffffff' })).toBe(false);
    expect(foreignDeviceProcs([own()], [{ pid: 777, scid: '0a0b0c0d' }, { pid: 999, scid: 'ffffffff' }])).toEqual([999]);
  });

  it('镜像尚未学到 deviceScid 时，不能把录音那路 server 认成自己的（学 scid 时必须排除已登记会话）', () => {
    // own() 已登记 777/0a0b0c0d；另一台镜像还没学到 ⇒ 空登记不能匹配任何东西
    const fresh = own({ pcPid: 1001, deviceScid: null, devicePids: [] });
    expect(ownDeviceProcMatches([fresh], { pid: 777, scid: '0a0b0c0d' })).toBe(false);
    expect(ownDeviceProcMatches([fresh, own()], { pid: 777, scid: '0a0b0c0d' })).toBe(true);
  });

  it('PC 侧：自有 PID 与当前进程都不算外人', () => {
    expect(foreignPcPids([own()], [1000, 2222, process.pid], process.pid)).toEqual([2222]);
    expect(foreignPcPids([], [2222, process.pid], process.pid)).toEqual([2222]);
  });

  it('冲突计数只数 Server：自己那路的 CleanUp 不得造成假告警（真机复现过）', () => {
    const procs = [
      { pid: 777, scid: '0a0b0c0d', kind: 'Server' as const },
      { pid: 888, scid: null, kind: 'CleanUp' as const }, // 自己这路稍后出现的收尾进程，无 scid
      { pid: 999, scid: 'ffffffff', kind: 'Server' as const }, // 真正的外人
      { pid: 998, scid: null, kind: 'CleanUp' as const },       // 外人的 CleanUp（不重复计数）
    ];
    expect(foreignServerPids([own()], procs)).toEqual([999]);
    // 基线（哪些 PID 不是本路的候选）仍看全部类型：自己的 CleanUp 不带 scid、认不出来，
    // 把它列进去只会让它不被当成“本路新出现的 Server”参与 scid 学习——这正是我们要的；
    // 真正的外人 Server/CleanUp 也一个不跑。两边都不能只按 kind 筛。
    expect(foreignDeviceProcs([own()], procs)).toEqual([888, 999, 998]);
  });
});

/* ============================ 设备侧扫描本身 ============================ */

describe('listScrcpyProcsOnDevice · 扫描脚本契约', () => {
  /** 用假 runner 抓下真正下发给设备的脚本，不需要真机 */
  async function captureScript(): Promise<{ text: string; out: DeviceScrcpyProc[] }> {
    let text = '';
    const out = await listScrcpyProcsOnDevice('S', async (_c, args) => {
      text = String(args[args.length - 1] ?? '');
      return {
        code: 0,
        stdout: '24672|app_process / com.genymobile.scrcpy.Server 4.1 scid=0f2afe54 log_level=info audio=false \n',
        stderr: '',
      };
    });
    return { text, out };
  }

  it('不得逐进程 fork（tr/basename）：旧写法单轮 24.2 秒，学习 scid 只有 4 秒窗口', async () => {
    const { text } = await captureScript();
    expect(text).not.toContain('basename');
    expect(text).toContain('$(< "$d/cmdline")'); // 免 fork 读 cmdline
    expect(text).toContain('${d#/proc/}');        // 免 fork 取 PID
  });

  it('必须排除扫描脚本自己：否则每次扫描都把自己当成外部 scrcpy（conflictSuspect 恒真）', async () => {
    const { text } = await captureScript();
    expect(text).toContain('[ "$p" = "$$" ] && continue');
  });

  it('脚本里不得出现真 NUL/换行（`"\0"` 写成单反斜杠会让 spawn 直接报错，扫描永远空）', async () => {
    const { text } = await captureScript();
    expect(text).not.toContain('\0');
    expect(text).not.toMatch(/printf "\n"/);      // 要是这个，就是发了个真换行进去
    expect(text).toContain('tr "\\0" " "');        // 应该是转义后的 \0 交给设备 tr
  });

  it('解析结果保留 pid/scid/kind（回收与冲突判定都靠它）', async () => {
    const { out } = await captureScript();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ pid: 24672, scid: '0f2afe54', kind: 'Server' });
  });
});

/* ============================ 单实例语义 ============================ */

interface Fake {
  deps: MirrorDeps;
  started: Array<{ serial: string; title?: string }>;
  stopped: CaptureSession[];
  events: Array<{ status: string; serial: string | null; error: string | null }>;
  setAlive(v: boolean): void;
  advance(ms: number): void;
  blockNextStart(): void;
  unblockNextStart(): void;
  blockNextStop(): void;
  unblockNextStop(): void;
  setExe(v: string | null): void;
}

function fake(): Fake {
  let alive = true;
  let exe: string | null = 'D:/scrcpy/scrcpy.exe';
  let nextPid = 5000;
  let nowMs = 1_700_000_000_000;
  let gate: Promise<void> = Promise.resolve();
  let release: (() => void) | null = null;
  let stopGate: Promise<void> = Promise.resolve();
  let releaseStop: (() => void) | null = null;
  const started: Fake['started'] = [];
  const stopped: Fake['stopped'] = [];
  const events: Fake['events'] = [];
  const deps: MirrorDeps = {
    loadSettings: () => ({ scrcpyPath: '' } as CallAudioSettings),
    resolveExe: () => ({ exe, source: exe ? 'repo' : 'none', tried: exe ? [] : ['(未配置)'] }),
    deviceInfo: (serial) => ({ name: serial === 'A' ? '手机A' : serial === 'B' ? '手机B' : serial }),
    startMirror: async (input) => {
      await gate;
      started.push({ serial: input.serial, title: input.title });
      const s: CaptureSession = {
        serial: input.serial,
        scid: 'scid',
        pid: nextPid++,
        outPath: '',
        source: '',
        kind: 'mirror',
        startedAt: 1_700_000_000_000,
        conflictSuspect: false,
        foreignDeviceServers: [],
        foreignDevicePids: [],
        deviceScid: null,
        devicePids: [],
        externalPcPids: [],
      };
      return s;
    },
    stopMirror: async (session) => {
      await stopGate;
      stopped.push(session);
      const r: StopResult = { graceful: true, killedDevicePids: [9], untouchedDevicePids: [] };
      return r;
    },
    isAlive: () => alive,
    log: () => undefined,
    emit: (ev) => events.push({ status: ev.status, serial: ev.serial, error: ev.error }),
    now: () => nowMs,
  };
  return {
    deps,
    started,
    stopped,
    events,
    setAlive: (v) => { alive = v; },
    setExe: (v) => { exe = v; },
    advance: (ms) => { nowMs += ms; },
    blockNextStart: () => {
      gate = new Promise((res) => { release = res; });
    },
    unblockNextStart: () => { release?.(); release = null; gate = Promise.resolve(); },
    blockNextStop: () => {
      stopGate = new Promise((res) => { releaseStop = res; });
    },
    unblockNextStop: () => { releaseStop?.(); releaseStop = null; stopGate = Promise.resolve(); },
  };
}

describe('MirrorManager · 单实例', () => {
  it('开机状态是 off，且 instances=0', () => {
    const m = new MirrorManager(fake().deps);
    expect(m.status()).toMatchObject({ status: 'off', serial: null, instances: 0 });
  });

  it('启动一次 ⇒ running，并带上设备名与 pid', async () => {
    const f = fake();
    const m = new MirrorManager(f.deps);
    const r = await m.start('A');
    expect(r.ok).toBe(true);
    expect(f.started).toHaveLength(1);
    expect(m.status()).toMatchObject({ status: 'running', serial: 'A', deviceName: '手机A', instances: 1 });
    expect(f.started[0].title).toContain('手机A');
  });

  it('同设备重复点 ⇒ 幂等：不再 spawn、不开第二个窗口', async () => {
    const f = fake();
    const m = new MirrorManager(f.deps);
    await m.start('A');
    const r = await m.start('A');
    expect(r.alreadyRunning).toBe(true);
    expect(f.started).toHaveLength(1);
    expect(m.status().pid).not.toBe(0);
  });

  it('换设备 ⇒ 先收旧窗口再起新的，并告知 movedFrom（任一时刻最多一路）', async () => {
    const f = fake();
    const m = new MirrorManager(f.deps);
    await m.start('A');
    const r = await m.start('B');
    expect(r.movedFrom).toBe('A');
    expect(r.ok).toBe(true);
    expect(f.stopped).toHaveLength(1);
    expect(f.stopped[0].serial).toBe('A');
    expect(f.started.map((s) => s.serial)).toEqual(['A', 'B']);
    expect(m.status()).toMatchObject({ status: 'running', serial: 'B' });
  });

  it('收旧窗口报错 ⇒ 绝不起第二路，且旧会话不丢（还能再点一次收起）', async () => {
    const f = fake();
    const m = new MirrorManager(f.deps);
    await m.start('A');
    f.deps.stopMirror = async () => { throw new Error('adb 无响应'); };
    const r = await m.start('B');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('adb 无响应');
    expect(f.started).toHaveLength(1); // 没有为 B 起第二路
    expect(m.status().serial).toBe('A'); // 旧窗口仍被跟踪（不能“忘了一个可能还开着的窗口”）
    // 再点一次收起：招后仍可重新回收（失败不得把会话弄丢）
    expect(await m.stopFor('B')).toBe(false);
    expect((await m.stop()).ok).toBe(false);
  });

  it('旧窗口未优雅退出但已被按 PID 回收 ⇒ 允许搬家（graceful:false 不等于窗口还开着）', async () => {
    const f = fake();
    const m = new MirrorManager(f.deps);
    await m.start('A');
    f.deps.stopMirror = async () => ({ graceful: false, killedDevicePids: [], untouchedDevicePids: [] });
    const r = await m.start('B');
    expect(r.ok).toBe(true);
    expect(f.started.map((s) => s.serial)).toEqual(['A', 'B']);
    expect(m.status()).toMatchObject({ status: 'running', serial: 'B' });
  });

  it('启动过程中再次调用 ⇒ 直接拒绝排队（不叠窗口）', async () => {
    const f = fake();
    const m = new MirrorManager(f.deps);
    f.blockNextStart();
    const p = m.start('A');
    const r2 = await m.start('B');
    expect(r2.ok).toBe(false);
    expect(r2.error).toContain('启动中');
    expect(m.status().status).toBe('starting');
    f.unblockNextStart();
    await p;
    expect(m.status().status).toBe('running');
  });

  it('搬家失败 ⇒ 把原设备的窗口搬回去（选错一台不得让用户丢掉本来能用的投影）', async () => {
    const f = fake();
    const m = new MirrorManager(f.deps);
    await m.start('A');
    const pidA = m.status().pid;
    // 只有新目标起不起来：B 抛错，A 仍可起
    const orig = f.deps.startMirror;
    f.deps.startMirror = async (i) => {
      if (i.serial === 'B') throw new Error('设备不在线');
      return orig(i);
    };
    const r = await m.start('B');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('设备不在线');
    expect(r.error).toContain('已重新打开原设备 手机A'); // 用设备名，不用人看不懂的 serial
    expect(r.movedFrom).toBeNull();           // 已经搬回去了，不再是“从 A 搬走”
    expect(m.status()).toMatchObject({ status: 'running', serial: 'A' });
    expect(m.status().pid).not.toBe(pidA);    // 是一个新进程（旧窗口已被收过）
  });

  it('搬回去也失败 ⇒ 诚实地说两手空空，不假称还在投影', async () => {
    const f = fake();
    const m = new MirrorManager(f.deps);
    await m.start('A');
    f.deps.startMirror = async (i) => {
      throw new Error(`${i.serial} 起不来`);
    };
    const r = await m.start('B');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('B 起不来');
    expect(r.error).not.toContain('已重新打开');  // 回退没成功就不说这个话
    expect(m.status().status).toBe('error');
    expect(m.status().instances).toBe(0);
  });

  it('搬家中（await stop 期间）并发 start 不得开窗：闩上在任何 await 之前（评审 P2-4）', async () => {
    const f = fake();
    const m = new MirrorManager(f.deps);
    await m.start('A');
    // 收旧窗口这个 await 就是旧实现的漏风口：此时 session 已被置 null
    f.blockNextStop();
    const moving = m.start('B');
    expect(m.status().status).toBe('starting'); // 不得读到 off
    const r2 = await m.start('C');
    expect(r2.ok).toBe(false);
    expect(r2.error).toContain('启动中');
    f.unblockNextStop();
    await moving;
    // 全程只 spawn 过两次（A 与 B），没有第三个窗口
    expect(f.started.map((s) => s.serial)).toEqual(['A', 'B']);
  });

  it('设备在启动过程中被 untrack ⇒ 刚起的那路窗口当场收掉（评审 P2-5）', async () => {
    const f = fake();
    const m = new MirrorManager(f.deps);
    f.blockNextStart();
    const p = m.start('A');
    expect(await m.stopFor('A')).toBe(true); // 看不见 session 也不能放行
    f.unblockNextStart();
    const r = await p;
    expect(r.ok).toBe(false);
    expect(r.error).toContain('已停止监控');
    expect(f.stopped).toHaveLength(1);        // 新窗口当场被收
    expect(m.status().instances).toBe(0);
  });

  it('窗口是自己没的 ⇒ 状态牌说得出原因（看门狗到点 vs 用户手关）（评审 P2-8）', async () => {
    const f = fake();
    const m = new MirrorManager(f.deps);
    await m.start('A');
    f.setAlive(false);
    const off = m.status();
    expect(off.status).toBe('off');
    expect(off.endedReason).toContain('投影窗口已关闭');
    // 跑满 6 小时后同样是“没了”，但原因不一样；deps.now() 得真被用上
    f.setAlive(true);
    await m.start('A');
    f.advance(6 * 3600 * 1000 + 1000);
    f.setAlive(false);
    expect(m.status().endedReason).toContain('自动收尾');
  });

  it('stop ⇒ 只收自己那一路；重复 stop 不重复杀', async () => {
    const f = fake();
    const m = new MirrorManager(f.deps);
    await m.start('A');
    expect((await m.stop()).ok).toBe(true);
    expect(f.stopped).toHaveLength(1);
    expect(m.status().status).toBe('off');
    await m.stop();
    expect(f.stopped).toHaveLength(1);
  });

  it('用户手动关掉窗口 ⇒ 下一次读状态自动纠正为 off（不需要额外定时器）', async () => {
    const f = fake();
    const m = new MirrorManager(f.deps);
    await m.start('A');
    expect(m.status().status).toBe('running');
    f.setAlive(false);
    expect(m.status()).toMatchObject({ status: 'off', serial: null, instances: 0 });
  });

  it('找不到 scrcpy ⇒ ok:false 且把试过的路径说清楚（不是静默失败）', async () => {
    const f = fake();
    f.setExe(null);
    const m = new MirrorManager(f.deps);
    const r = await m.start('A');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('未找到 scrcpy');
    expect(m.status().status).toBe('error');
  });

  it('spawn 抛错 ⇒ 状态 error、错误可读、不残留半路会话', async () => {
    const f = fake();
    f.deps.startMirror = async () => { throw new Error('scrcpy 启动失败：拿不到子进程 PID'); };
    const m = new MirrorManager(f.deps);
    const r = await m.start('A');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('拿不到子进程 PID');
    expect(m.status().status).toBe('error');
    expect(m.status().instances).toBe(0);
  });

  it('镜像进程启动即退（设备已拔线等）⇒ 不得谎称已打开，且要回收设备侧残留', async () => {
    const f = fake();
    f.setAlive(false); // scrcpy 子进程立刻就没了
    const m = new MirrorManager(f.deps);
    const r = await m.start('A');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('立即退出');
    expect(m.status().status).toBe('error');
    expect(m.status().instances).toBe(0); // 不留下“在跑”的假状态
    expect(f.stopped).toHaveLength(1);    // 顺手把本路设备侧残留收掉
  });

  it('空 serial ⇒ 直接拒，不碰 spawn', async () => {
    const f = fake();
    const m = new MirrorManager(f.deps);
    expect((await m.start('  ')).ok).toBe(false);
    expect(f.started).toHaveLength(0);
  });

  it('stopFor 只收挂在那台设备上的窗口（别的设备继续投）', async () => {
    const f = fake();
    const m = new MirrorManager(f.deps);
    await m.start('A');
    expect(await m.stopFor('B')).toBe(false);
    expect(f.stopped).toHaveLength(0);
    expect(await m.stopFor('A')).toBe(true);
    expect(f.stopped).toHaveLength(1);
  });

  it('状态变化都会 emit（前端靠它刷新状态牌，不必自己轮询）', async () => {
    const f = fake();
    const m = new MirrorManager(f.deps);
    await m.start('A');
    await m.stop();
    expect(f.events.map((e) => e.status)).toEqual(['starting', 'running', 'off']);
  });

  it('shutdown 等价于 stop（App 退出路径会调到）', async () => {
    const f = fake();
    const m = new MirrorManager(f.deps);
    await m.start('A');
    await m.shutdown();
    expect(f.stopped).toHaveLength(1);
    expect(m.status().status).toBe('off');
  });
});

/* ============================ 与录音并存 ============================ */

describe('投影与录音并存', () => {
  it('镜像会话标记 kind=mirror、不写文件（outPath 空 ⇒ 不会产出半个 WAV）', async () => {
    const f = fake();
    const seen: CaptureSession[] = [];
    const orig = f.deps.stopMirror;
    f.deps.stopMirror = async (s) => { seen.push(s); return orig(s); };
    const m = new MirrorManager(f.deps);
    await m.start('A');
    await m.stop();
    expect(seen).toHaveLength(1);
    expect(seen[0].kind).toBe('mirror');
    expect(seen[0].outPath).toBe('');
  });

  it('采集命令行仍然自带 headless + record（投影改动没动录音契约）', () => {
    const a = buildMirrorArgs({ serial: 'X' });
    const c = buildScrcpyArgs({ serial: 'X', outPath: 'D:/x/y.raw.wav', source: 'voice-call', maxSeconds: 3600 });
    expect(a).not.toContain('--record');
    expect(c).toContain('--record');
    expect(c).toContain('--no-window');
    expect(c).toContain('--audio-source');
  });
});
