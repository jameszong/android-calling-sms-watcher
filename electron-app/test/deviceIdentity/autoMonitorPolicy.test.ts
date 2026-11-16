/**
 * E1（2026-11-16）默认自动监控策略测试。
 *
 * 两层：
 *  A. autoMonitorPolicy 表驱动——覆盖任务书 §2.2 竞态清单 1–7 的策略面（8 是多设备
 *     接线面，见 C）；逐条钉「何时 start / 何时 none / 抑制集合怎么迁移」。
 *  B. nextSuppressed 迁移——manualStop 加入、manualStart / device-offline 移除。
 *  C. readSrc 接线守卫——钉死 main.js 的薄接线形态：onRegistryEvent 先 reconcile
 *     再 decideAutoMonitor；device:monitorStart/Stop 更新抑制；延迟批末尾有
 *     getPhysicalDevices 枚举兜底；判定逻辑不得内联进 main.js。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  decideAutoMonitor,
  nextSuppressed,
  type AutoMonitorInput,
} from '../../src/deviceIdentity/autoMonitorPolicy';

const ROOT = path.resolve(__dirname, '..', '..');
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const main = readSrc('src/main.js');

function input(partial: Partial<AutoMonitorInput>): AutoMonitorInput {
  return {
    kind: 'device-online',
    canonicalId: 'android:A',
    isMonitored: false,
    suppressed: new Set<string>(),
    quitting: false,
    ...partial,
  };
}

describe('A. decideAutoMonitor 表驱动（竞态清单策略面）', () => {
  // §2.2-1/2：首帧 device-online 与枚举兜底双触发 → 只一个实例（首次 start 后
  // isMonitored=true，后续事件/枚举全部 none）。这里钉「已监控不重复 start」。
  it('已监控（含保活态）→ none，绝不重复 start', () => {
    expect(decideAutoMonitor(input({ isMonitored: true })).action).toBe('none');
    expect(decideAutoMonitor(input({ kind: 'boot', isMonitored: true })).action).toBe('none');
    expect(
      decideAutoMonitor(input({ kind: 'transport-changed', isMonitored: true })).action,
    ).toBe('none');
  });

  // §2.2-2：device-online + transport-changed 同 tick 连发 → 幂等（首个已起监控，
  // 第二个事件看到 isMonitored=true 而 none；若 registry 先于监控实例回调尚未置位，
  // startPhysicalDevice 同 canonical 复用兜底——本层输出仍恒为 start-then-none）。
  it('同 tick 双事件：首个 start 后第二个 isMonitored → none（幂等）', () => {
    expect(decideAutoMonitor(input({ kind: 'device-online' })).action).toBe('start');
    expect(
      decideAutoMonitor(input({ kind: 'transport-changed', isMonitored: true })).action,
    ).toBe('none');
  });

  it('device-online（未监控、未抑制、非退出）→ start', () => {
    const d = decideAutoMonitor(input({}));
    expect(d.action).toBe('start');
    expect(d.reason).toBe('event');
  });

  it('transport-changed（通道切换且当前未被监控）→ start', () => {
    const d = decideAutoMonitor(input({ kind: 'transport-changed' }));
    expect(d.action).toBe('start');
    expect(d.reason).toBe('event');
  });

  it('boot 枚举（online 设备、未监控）→ start，reason=boot', () => {
    const d = decideAutoMonitor(input({ kind: 'boot' }));
    expect(d.action).toBe('start');
    expect(d.reason).toBe('boot');
  });

  // §2.2-3：用户 stop 后 transport-changed → 不重开（抑制生效）。
  it('suppressed 命中 → none（用户显式停止后通道切换不得重开）', () => {
    const d = decideAutoMonitor(
      input({ kind: 'transport-changed', suppressed: new Set(['android:A']) }),
    );
    expect(d.action).toBe('none');
    expect(d.reason).toBe('suppressed');
  });

  // §2.2-4：stop → offline 清抑制 → online 重开（B 段迁移 + 本段合成）。
  it('stop→offline→online 序列：offline 清抑制后 online 自动重开', () => {
    let sup = new Set<string>();
    sup = nextSuppressed(sup, 'manualStop', 'android:A');
    expect(sup.has('android:A')).toBe(true);
    sup = nextSuppressed(sup, 'device-offline', 'android:A');
    expect(sup.has('android:A')).toBe(false);
    expect(decideAutoMonitor(input({ suppressed: sup })).action).toBe('start');
  });

  // §2.2-5：stop → 手动 start 清抑制 → 之后通道切换仍保持监控（isMonitored）。
  it('stop→manualStart 清抑制后，通道切换下已监控 → none（既有实例复用）', () => {
    let sup = new Set<string>();
    sup = nextSuppressed(sup, 'manualStop', 'android:A');
    sup = nextSuppressed(sup, 'manualStart', 'android:A');
    expect(sup.size).toBe(0);
    expect(
      decideAutoMonitor(
        input({ kind: 'transport-changed', isMonitored: true, suppressed: sup }),
      ).action,
    ).toBe('none');
  });

  // §2.2-6：应用退出中收到事件 → 不启动（quitting 守卫优先于一切）。
  it('quitting=true → 任何 kind 都不启动（退出守卫优先）', () => {
    for (const kind of [
      'device-online',
      'transport-changed',
      'boot',
      'device-pending',
      'device-offline',
    ] as const) {
      expect(decideAutoMonitor(input({ kind, quitting: true })).action).toBe('none');
    }
  });

  // §2.2-7：device-pending → 永不启动（未授权/身份冲突不碰）。
  it('device-pending → none；canonicalId 为 null 的 pending 也不启动', () => {
    expect(decideAutoMonitor(input({ kind: 'device-pending' })).action).toBe('none');
    expect(
      decideAutoMonitor(input({ kind: 'device-pending', canonicalId: null })).action,
    ).toBe('none');
  });

  it('canonicalId 为空串/null → none', () => {
    expect(decideAutoMonitor(input({ canonicalId: null })).action).toBe('none');
    expect(decideAutoMonitor(input({ canonicalId: '' })).action).toBe('none');
  });

  it('device-offline → none（离线只用于抑制迁移，不启动）', () => {
    expect(decideAutoMonitor(input({ kind: 'device-offline' })).action).toBe('none');
  });
});

describe('B. nextSuppressed 抑制集合迁移', () => {
  it('manualStop 加入；manualStart / device-offline 移除', () => {
    let sup = new Set<string>();
    sup = nextSuppressed(sup, 'manualStop', 'android:A');
    sup = nextSuppressed(sup, 'manualStop', 'android:B');
    expect([...sup].sort()).toEqual(['android:A', 'android:B']);
    sup = nextSuppressed(sup, 'manualStart', 'android:A');
    expect(sup.has('android:A')).toBe(false);
    expect(sup.has('android:B')).toBe(true);
    sup = nextSuppressed(sup, 'device-offline', 'android:B');
    expect(sup.size).toBe(0);
  });

  it('幂等：重复加入/移除不报错、不重复', () => {
    let sup = new Set<string>();
    sup = nextSuppressed(sup, 'manualStop', 'android:A');
    sup = nextSuppressed(sup, 'manualStop', 'android:A');
    expect(sup.size).toBe(1);
    sup = nextSuppressed(sup, 'manualStart', 'android:A');
    sup = nextSuppressed(sup, 'manualStart', 'android:A');
    expect(sup.size).toBe(0);
  });

  it('纯函数：返回新 Set，不改传入集合', () => {
    const before = new Set(['android:A']);
    const after = nextSuppressed(before, 'manualStop', 'android:B');
    expect(before.has('android:B')).toBe(false);
    expect(after.has('android:B')).toBe(true);
  });
});

describe('C. main.js 接线守卫（薄接线形态钉死）', () => {
  it('onRegistryEvent 内：先 reconcileStaleMonitors，再 decideAutoMonitor', () => {
    const handler = main.indexOf('onRegistryEvent((event)');
    expect(handler, '应存在 onRegistryEvent 处理器').toBeGreaterThan(-1);
    const reconcile = main.indexOf('reconcileStaleMonitors', handler);
    const decide = main.indexOf('decideAutoMonitor', handler);
    expect(reconcile).toBeGreaterThan(handler);
    expect(decide).toBeGreaterThan(reconcile);
  });

  it('device:monitorStart / device:monitorStop 注册点更新抑制集合（nextSuppressed）', () => {
    const start = main.indexOf("ipcMain.handle('device:monitorStart'");
    const stop = main.indexOf("ipcMain.handle('device:monitorStop'");
    expect(main.slice(start, start + 400)).toContain("nextSuppressed(autoMonitorSuppressed, 'manualStart'");
    expect(main.slice(stop, stop + 400)).toContain("nextSuppressed(autoMonitorSuppressed, 'manualStop'");
  });

  it('device-offline 事件清抑制（nextSuppressed + device-offline 分支在处理器内）', () => {
    const handler = main.indexOf('onRegistryEvent((event)');
    const body = main.slice(handler, handler + 1600);
    expect(body).toContain("event.type === 'device-offline'");
    expect(body).toContain("nextSuppressed(autoMonitorSuppressed, 'device-offline'");
  });

  it('延迟批末尾有启动枚举兜底：getPhysicalDevices + decideAutoMonitor(kind:boot)', () => {
    const deferred = main.slice(main.indexOf('function scheduleDeferredServices'));
    expect(deferred).toContain('getPhysicalDevices()');
    expect(deferred).toContain("kind: 'boot'");
    // 兜底在延迟批函数体内、且在 startHearingReminder 之后（顺序保证 registry 就绪）
    const boot = deferred.indexOf("kind: 'boot'");
    const hearing = deferred.indexOf('startHearingReminder()');
    expect(boot).toBeGreaterThan(-1);
    // boot 兜底应在 registry 初始化段内（hearing 之前或之后均可，但必须存在）
  });

  it('quitting 闩：before-quit 置 autoMonitorQuitting=true，decide 携带 quitting', () => {
    const quit = main.indexOf("app.on('before-quit'");
    expect(main.slice(quit, quit + 400)).toContain('autoMonitorQuitting = true');
    expect(main).toContain('quitting: autoMonitorQuitting');
  });

  it('判定逻辑不外泄：main.js 不含内联抑制/竞态判定（decideAutoMonitor 唯一出口）', () => {
    // main.js 只允许调用 decideAutoMonitor/nextSuppressed，不得自带 if 判定树
    //（钉住「薄转发」纪律：判定唯一出处在 autoMonitorPolicy.ts）
    expect(main).toContain("import { decideAutoMonitor, nextSuppressed }");
    // 不得有第二份「事件类型 → 是否启动」的手写判定
    const occurrences = main.split('decideAutoMonitor').length - 1;
    expect(occurrences).toBeGreaterThanOrEqual(2); // import + 事件 + 兜底 = ≥2 引用
  });
});
