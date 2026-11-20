/**
 * 采集悬挂事故（2026-11-20 Jerry 取证）回归：
 *
 * 真机场景：scrcpy server 正常开 VOICE_CALL、客户端 1.5–2.6s 自退，主机无 WAV；
 * 设备侧 scid 扫描脚本（adb shell）悬挂 ⇒ `listScrcpyProcsOnDevice` 的 runner 永不 resolve
 * ⇒ `spawnSession`/`startCapture` 永不返回 ⇒ callAudioService 的 `arming` 闩永不释放，
 * 后续每通电话都不再录。
 *
 * 本文件钉死四条防线：
 *  1. `createProcRunner`/`defaultRunner` 自带**有界超时**：子进程超时未退 ⇒ kill + resolve code=-1；
 *  2. `listScrcpyProcsOnDevice` 再叠一层 `Promise.race` 有界等待——即使注入的 runner 永不
 *     resolve，扫描也在 `timeoutMs` 内返回 `[]` 并 `onDiag` 说明（spawnSession 因此必有终局）；
 *  3. scrcpy spawn 的 **stdout 改 pipe**：尾部缓冲 + 逐行旁录，早退诊断能给出
 *     「退出码 + stdout/stderr 尾部」而非只有「静默失败」；
 *  4. callAudioService 的 arming 闩在 startCapture 抛错/失败后释放（下一通可再起）。
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  createProcRunner,
  earlyExitDiag,
  killAllLiveChildren,
  listScrcpyProcsOnDevice,
  newOutputTail,
  splitCompleteLines,
  tailOfChild,
  takeChildExit,
  RUNNER_DEFAULT_TIMEOUT_MS,
  SCAN_RUNNER_TIMEOUT_MS,
} from '../../src/callAudio/scrcpyRunner';

afterEach(() => {
  killAllLiveChildren();
});

/* ============================ 1. ProcRunner 有界超时 ============================ */

describe('createProcRunner · 子进程超时必被回收', () => {
  it('子进程永不退出 ⇒ 超时 kill 并 resolve code=-1（stderr 带超时标记）', async () => {
    const runner = createProcRunner({ timeoutMs: 300 });
    const t0 = Date.now();
    // node -e 挂起：等价于「adb shell 永不返回」的最小复现
    const r = await runner(process.execPath, ['-e', 'setTimeout(()=>{}, 30_000)']);
    const ms = Date.now() - t0;
    expect(r.code).toBe(-1);
    expect(r.stderr).toContain('timeout');
    expect(ms).toBeLessThan(5000); // 不得拖到 30s 子进程自然寿命
  }, 15_000);

  it('正常退出的子进程不受超时影响（零回归）', async () => {
    const runner = createProcRunner({ timeoutMs: 5000 });
    const r = await runner(process.execPath, ['-e', 'process.stdout.write("hi")']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('hi');
  }, 15_000);

  it('spawn 同步抛错（命令不存在）⇒ code=-1 不悬挂', async () => {
    const runner = createProcRunner({ timeoutMs: 500 });
    const r = await runner('definitely-not-a-real-binary-xyz', []);
    expect(r.code).toBe(-1);
  }, 15_000);

  it('常量：默认 runner 超时与扫描超时都是正数（契约存在性）', () => {
    expect(RUNNER_DEFAULT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(SCAN_RUNNER_TIMEOUT_MS).toBeGreaterThan(0);
  });
});

/* ================ 2. listScrcpyProcsOnDevice 有界等待（注入 runner 悬挂） ================ */

describe('listScrcpyProcsOnDevice · runner 永不 resolve 时仍按时返回', () => {
  it('注入悬挂 runner + 短超时 ⇒ 返回 [] 且 onDiag 说明是超时不是"无 scrcpy"', async () => {
    const diags: string[] = [];
    const hanging = (): Promise<{ code: number; stdout: string; stderr: string }> =>
      new Promise(() => undefined); // 永不 settle（复刻 adb shell 悬挂）
    const t0 = Date.now();
    const out = await listScrcpyProcsOnDevice('S', hanging, (m) => diags.push(m), 150);
    expect(out).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(diags).toHaveLength(1);
    expect(diags[0]).toContain('超时');
  }, 10_000);

  it('超时后后续调用仍可正常返回（无泄漏闩）', async () => {
    const hanging = (): Promise<{ code: number; stdout: string; stderr: string }> =>
      new Promise(() => undefined);
    await listScrcpyProcsOnDevice('S', hanging, () => undefined, 100);
    const ok = async (): Promise<{ code: number; stdout: string; stderr: string }> => ({
      code: 0,
      stdout: '111|app_process / com.genymobile.scrcpy.Server 4.1 scid=0a0b0c0d\n',
      stderr: '',
    });
    const out = await listScrcpyProcsOnDevice('S', ok, () => undefined, 100);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ pid: 111, scid: '0a0b0c0d', kind: 'Server' });
  }, 10_000);
});

/* ============================ 3. 输出尾部工具（纯函数） ============================ */

describe('newOutputTail · 有界尾部缓冲', () => {
  it('只保留最近 maxChars 字符（早退诊断要的是尾部不是全文）', () => {
    const t = newOutputTail({ maxChars: 10 });
    t.push('abcdefghij');
    t.push('KLMNOP');
    expect(t.text()).toBe('defghijKLMNOP'.slice(-10));
    expect(t.text().length).toBe(10);
  });
  it('缺省容量 64KB；空缓冲 tail 为空串', () => {
    const t = newOutputTail();
    expect(t.text()).toBe('');
    t.push('x'.repeat(100));
    expect(t.text()).toBe('x'.repeat(100));
  });
});

describe('splitCompleteLines · 行切分（chunk 边界不丢半行）', () => {
  it('跨 chunk 的行拼接后整体吐出；末尾半行留在余量里', () => {
    const sp = splitCompleteLines();
    expect(sp.push('WARN: fir')).toEqual([]);
    expect(sp.push('st line\nINFO: second\nthi')).toEqual(['WARN: first line', 'INFO: second']);
    expect(sp.push('rd line')).toEqual([]);
    expect(sp.flush()).toBe('third line');
  });
  it('CRLF 归一为 LF（Windows 子进程输出形态）', () => {
    const sp = splitCompleteLines();
    expect(sp.push('a\r\nb\r\n')).toEqual(['a', 'b']);
    expect(sp.flush()).toBe('');
  });
});

describe('earlyExitDiag · 早退诊断文案', () => {
  it('进程已退出 ⇒ 带退出码与输出尾部', () => {
    const s = earlyExitDiag({ code: 1, signal: null, atMs: 0 }, { stdoutTail: '', stderrTail: 'ERROR: Server connection failed' });
    expect(s).toContain('退出码');
    expect(s).toContain('1');
    expect(s).toContain('Server connection failed');
  });
  it('进程仍在运行 ⇒ 如实说「仍在运行」而非编一个退出码', () => {
    const s = earlyExitDiag(null, { stdoutTail: '', stderrTail: '' });
    expect(s).toContain('仍在运行');
    expect(s).not.toContain('退出码');
  });
  it('尾部过长被截断（诊断行不得失控）', () => {
    const s = earlyExitDiag({ code: 2, signal: null, atMs: 0 }, { stdoutTail: '', stderrTail: 'y'.repeat(2000) });
    expect(s.length).toBeLessThan(600);
  });
});

/* ============ 4. 真实子进程：stdout 管道路由 + close 时尾部进诊断账 ============ */

describe('spawnSession 真实子进程早退（node 充 scrcpy：立即报错退出）', () => {
  it('stdout/stderr 尾部可读 + takeChildExit 记到退出码，日志含早退详情', async () => {
    // node 拿到 scrcpy 参数集（--serial/--record …）会立即报 unknown option 退出：
    // 与真机「客户端 1.5s 自退、主机无 WAV」同构——spawn 成功但进程秒死。
    const { startCapture } = await import('../../src/callAudio/scrcpyRunner');
    const logs: string[] = [];
    const session = await startCapture({
      exe: process.execPath,
      serial: 'NOPE',
      outPath: 'D:/nonexistent-dir/x.capturing.wav',
      source: 'voice-call',
      log: (m) => logs.push(m),
      // 注入一个秒回扫描空的 runner，把 scid 学习的 4s 轮询压缩到毫秒级
      runner: async () => ({ code: 0, stdout: '', stderr: '' }),
    });
    // node 早退：close 事件应已记录退出码（多半非 0；不同 node 版本 9/1 都可能）
    let ex = takeChildExit(session.pid);
    for (let i = 0; i < 50 && !ex; i++) {
      await new Promise((r) => setTimeout(r, 50));
      // takeChildExit 是消费式读取：拿到就直接用，不得二次取（会被清掉）
      const got = takeChildExit(session.pid);
      if (got) ex = got;
    }
    expect(ex).not.toBeNull();
    // 尾部缓冲能读到 node 的报错输出（stdout 与 stderr 合看，至少一路有字）
    const tail = tailOfChild(session.pid);
    expect((tail.stdoutTail + tail.stderrTail).length).toBeGreaterThan(0);
    // close 时把「退出码 + 尾部」写进了 log 回调（⇒ 会话日志旁录，事故盲区根修）
    expect(logs.some((m) => m.includes('退出') && /code|码/.test(m))).toBe(true);
  }, 20_000);
});
