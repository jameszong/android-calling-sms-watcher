/**
 * D7-5 采集会话日志：序列化/命名/消毒/写入器的表驱动单测（零 IO、零设备、零网络）。
 * 另附 scrcpyRunner 退出码旁路记账（takeChildExit）的假 child 测试。
 */
import { describe, it, expect } from 'vitest';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import {
  openSessionLog,
  sanitizeRunnerLine,
  serializeSessionEvent,
  sessionLogFileName,
  sessionLogPathNear,
  SESSION_LOG_MAX_EVENTS,
  type SessionLogEvent,
} from '../src/callAudio/sessionLog';
import { registerChild, takeChildExit } from '../src/callAudio/scrcpyRunner';

/* ============================ 序列化形状（钉 JSONL 结构） ============================ */

describe('serializeSessionEvent：一行一条 JSON＋换行', () => {
  it('promote 最小事件＝键序即字面量序', () => {
    expect(serializeSessionEvent({ ts: 5, type: 'promote' })).toBe('{"ts":5,"type":"promote"}\n');
  });
  it('session-start 全字段形状', () => {
    const ev: SessionLogEvent = {
      ts: 1, type: 'session-start', id: 42, serial: 'R5CN90784DH',
      preArm: true, dialing: false, exeSource: 'packaged',
    };
    expect(serializeSessionEvent(ev)).toBe(
      '{"ts":1,"type":"session-start","id":42,"serial":"R5CN90784DH","preArm":true,"dialing":false,"exeSource":"packaged"}\n',
    );
  });
  it('summary 数值原样（零双记账引用同一份数字）', () => {
    const ev: SessionLogEvent = {
      ts: 2, type: 'summary', reason: 'idle', wallSec: 228.4, packetSec: 0.8, voicedSec: 0.5,
      truncated: true, ungracefulStop: false, collectorDiedEarly: true, repaired: false,
      coverage: 'peer-only', verdict: 'one-sided',
    };
    expect(JSON.parse(serializeSessionEvent(ev))).toMatchObject({ wallSec: 228.4, packetSec: 0.8, collectorDiedEarly: true });
  });
  it('leg-stop 退出码可为 null（进程还挂在别处的降级面）', () => {
    const ev: SessionLogEvent = {
      ts: 3, type: 'leg-stop', leg: 'far', graceful: false, exitedEarly: true, exitCode: null, exitSignal: 'SIGTERM',
    };
    expect(serializeSessionEvent(ev)).toContain('"exitCode":null,"exitSignal":"SIGTERM"');
  });
});

/* ============================ 文件命名与路径推导（零 PII 钉） ============================ */

describe('sessionLogFileName / sessionLogPathNear', () => {
  it.each([
    [7, '采集日志-7.jsonl'],
    [1, '采集日志-1.jsonl'],
    [100, '采集日志-100.jsonl'],
  ])('id=%i → %s（文件名只挂行 id，永不挂号码）', (id, want) => {
    expect(sessionLogFileName(id)).toBe(want);
  });
  it('从 raw 路径推导：同目录 + id 命名；号码随改名蒸发', () => {
    const raw = path.join('D:', '录音', '手机A', '2026-09-23', '143012_02112368_in.raw.wav');
    const p = sessionLogPathNear(raw, 21);
    expect(p).toBe(path.join('D:', '录音', '手机A', '2026-09-23', '采集日志-21.jsonl'));
    expect(p).not.toContain('02112368'); // 派单红线：文件名里的号码一律不出现在日志命名
    // 号码回填改名（同目录换基名）后推导结果不变=清理判定不随改名漂移
    const renamed = path.join('D:', '录音', '手机A', '2026-09-23', '143012_13900000000_in.raw.wav');
    expect(sessionLogPathNear(renamed, 21)).toBe(p);
  });
});

/* ============================ stderr 行消毒（零 PII 防线） ============================ */

describe('sanitizeRunnerLine', () => {
  it.each([
    ['盘符路径整体剥离', 'Recording to "D:/录音/x.wav" failed', 'Recording to "[path]" failed'],
    ['裸盘符路径', 'D:/tmp/a.wav gone', '[path] gone'],
    ['反斜杠盘符路径', 'C:\\Temp\\f.wav', '[path]'],
    ['POSIX 多段路径', 'pushed /data/local/tmp/scrcpy-server.jar ok', 'pushed [path] ok'],
    ['POSIX 行首路径', '/data/x died', '[path] died'],
    ['UNC 路径', '\\\\HOST\\share\\f', '[path]'],
    ['无路径原样保留（退出前兆可见性）', 'WARN: cleaning up handlers', 'WARN: cleaning up handlers'],
    ['serial 允许保留（契约明确）', 'device R5CN90784DH attached', 'device R5CN90784DH attached'],
    ['分数样文本不误伤', 'ratio 50/50 stable', 'ratio 50/50 stable'],
    ['空串', '', ''],
  ])('%s', (_n, input, want) => {
    expect(sanitizeRunnerLine(input)).toBe(want);
  });
  it('超长行截断加省略号（防病态行刷盘）', () => {
    const out = sanitizeRunnerLine('x'.repeat(500), 400);
    expect(out).toHaveLength(401);
    expect(out.endsWith('…')).toBe(true);
  });
});

/* ============================ 写入器（吞错/触顶/ts 注入） ============================ */

describe('openSessionLog', () => {
  function harness(appendImpl?: (p: string, text: string) => void) {
    const lines: string[] = [];
    let n = 0;
    const w = openSessionLog({
      filePath: 'L',
      append: appendImpl ?? ((p, text) => void lines.push(text)),
      now: () => (n += 10),
    });
    return { w, lines };
  }

  it('逐事件写行，ts 由注入时钟补齐；written 计数', () => {
    const { w, lines } = harness();
    w.line({ type: 'promote' });
    w.line({ type: 'finalize', reason: 'idle' });
    expect(lines).toEqual(['{"type":"promote","ts":10}\n', '{"type":"finalize","reason":"idle","ts":20}\n']);
    expect(w.written).toBe(2);
    expect(w.capped).toBe(false);
  });

  it('触顶：写一条 log-truncated 后全部丢弃（病态 stderr 循环兜底）', () => {
    const { w, lines } = harness();
    // 默认上限存在且为正数（形状钉）；触顶分支用小上限走：
    expect(SESSION_LOG_MAX_EVENTS).toBeGreaterThan(0);
    const capped: string[] = [];
    const w3 = openSessionLog({ filePath: 'L', append: (_p, x) => void capped.push(x), now: () => 7, maxEvents: 2 });
    w3.line({ type: 'promote' });
    w3.line({ type: 'promote' });
    w3.line({ type: 'promote' }); // 触顶 → 写 log-truncated
    w3.line({ type: 'promote' }); // 之后 no-op
    expect(capped).toHaveLength(3);
    expect(JSON.parse(capped[2])).toEqual({ type: 'log-truncated', cap: 2, ts: 7 });
    expect(w3.capped).toBe(true);
    expect(w3.written).toBe(3);
  });

  it('append 抛错被吞：failed 计数、不 throw、采集侧无感（宪法级旁路纪律）', () => {
    let boom = true;
    const w = openSessionLog({
      filePath: 'L',
      append: () => {
        if (boom) throw new Error('EROFS');
      },
      now: () => 1,
    });
    expect(() => w.line({ type: 'promote' })).not.toThrow();
    expect(w.failed).toBe(1);
    expect(w.written).toBe(0);
    boom = false;
    w.line({ type: 'promote' }); // 恢复后继续可写（不是一次性熔断）
    expect(w.written).toBe(1);
  });
});

/* ============================ scrcpyRunner 退出码旁路（D7-5 接线） ============================ */

function fakeChild(): { child: ChildProcess; fire: (ev: string, ...args: unknown[]) => void } {
  const handlers = new Map<string, (...args: unknown[]) => void>();
  const child = {
    once: (ev: string, cb: (...args: unknown[]) => void) => void handlers.set(ev, cb),
  } as unknown as ChildProcess;
  return { child, fire: (ev, ...args) => handlers.get(ev)?.(...args) };
}

describe('takeChildExit（只记不判：日志旁路，不参与回收决策）', () => {
  it('exit 后取到 code/signal/atMs；take 一次性；未知 pid 返回 null', () => {
    const pid = 987_654;
    const { child, fire } = fakeChild();
    registerChild(pid, child);
    expect(takeChildExit(pid)).toBeNull(); // 还没退出
    fire('exit', 3, 'SIGTERM');
    const rec = takeChildExit(pid);
    expect(rec).not.toBeNull();
    expect(rec!.code).toBe(3);
    expect(rec!.signal).toBe('SIGTERM');
    expect(rec!.atMs).toBeGreaterThan(0);
    expect(takeChildExit(pid)).toBeNull(); // 取走即清
    expect(takeChildExit(pid + 1)).toBeNull();
  });

  it('被强杀（code=null + signal）也留痕——事故场景正是这种', () => {
    const pid = 987_655;
    const { child, fire } = fakeChild();
    registerChild(pid, child);
    fire('exit', null, 'SIGKILL');
    expect(takeChildExit(pid)).toMatchObject({ code: null, signal: 'SIGKILL' });
  });
});
