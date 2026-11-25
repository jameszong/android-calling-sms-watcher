/**
 * EC20 浮层图标 + 独立窗口路由 纯函数先红测试（2026-11-25）。
 *
 * 钉死：
 *  ① 可见性：有启用行 → 可见；全部停用/无行 → 不可见（设备管理关闭连接 ⇒ 图标消失）；
 *     例外——快照证明模块仍活跃（ready/connecting/needs-reinit）时列表竞态不闪图标；
 *  ② 图标投影：tooltip/aria-label 含设备名与状态文案，绝不含完整 IMEI/ICCID/IMSI；
 *  ③ 拖拽几何：clamp 把图标钳在视口内；默认位置右下；位置序列化/解析往返稳定、
 *     脏数据安全回退 null（不抛、不猜）；
 *  ④ 窗口路由：`?ec20Window=1` 才挂独立 EC20 根，其余参数/缺参一律挂主 App。
 *
 * 零 IO / 零依赖：环境 node，表驱动。
 */
import { describe, it, expect } from 'vitest';
import {
  EC20_FLOAT_OFFLINE_GRACE_TICKS,
  EC20_FLOAT_POS_KEY,
  EC20_SMS_PREFILL_KEY,
  clampFloatPosition,
  createEc20FloatGate,
  defaultFloatPosition,
  isEc20WindowRoute,
  parseEc20FloatPos,
  serializeEc20FloatPos,
} from '../src/rendererUtil/ec20Float';
import {
  ec20FloatIconView,
  ec20FloatVerdict,
  ec20FloatVisible,
  type Ec20Status,
  type Ec20DeviceView,
} from '../src/rendererUtil/ec20Display';

function status(state: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { state, ...over };
}

function device(over: Partial<Ec20DeviceView> = {}): Ec20DeviceView {
  return {
    imeiMasked: '***********1234',
    displayName: 'EC20 尾号1234',
    phoneNumber: '13800001234',
    phoneSource: 'cnum',
    simIdentity: null,
    firmware: null,
    lastAtPort: 'COM5',
    lastSeenMs: 1700000000000,
    enabled: true,
    recordingEnabled: true,
    ...over,
  };
}

/* ============================== ① 浮层图标可见性 ============================== */

/**
 * 2026-11-25 评审修订：用户拍板「没有 EC20 时图标消失」。
 * 即时判定 `ec20FloatVisible` 收窄为「活跃态 && 非全停用」；启用但缺席/离线的行
 * 走 `hidden-offline`，由 `createEc20FloatGate` 给有界宽限（连续 N 次判定 offline
 * 才真隐）——USB 重枚举瞬态不闪图标/不关窗，持续缺席最终必隐。
 * 无启用行（空表）且不活跃 → hidden-no-device 立即隐；全部停用 → hidden-disabled
 * 立即隐（停用是确定用户信号，不吃宽限）。
 */
describe('ec20FloatVisible（即时判定：活跃态 && 非全停用）', () => {
  it('启用行 + 活跃态（ready/connecting/needs-reinit）→ 可见', () => {
    for (const s of ['ready', 'connecting', 'needs-reinit'] as const) {
      expect(ec20FloatVisible(status(s) as never, [device()]), s).toBe(true);
    }
  });

  it('启用行但模块缺席/离线（absent/discovering/error/stopped）→ 即时判定不可见（宽限在 gate 层）', () => {
    for (const s of ['absent', 'discovering', 'error', 'stopped'] as const) {
      expect(ec20FloatVisible(status(s) as never, [device()]), s).toBe(false);
    }
  });

  it('全部行已停用 → 不可见（设备管理关闭连接 ⇒ 图标消失；即使快照仍 ready）', () => {
    const rows = [device({ enabled: false }), device({ enabled: false, imeiMasked: '***********5678' })];
    for (const s of ['stopped', 'absent', 'ready', 'connecting', 'needs-reinit'] as const) {
      expect(ec20FloatVisible(status(s) as never, rows), s).toBe(false);
    }
  });

  it('无登记行且快照不活跃 → 不可见（没有 EC20 ⇒ 无图标）', () => {
    for (const s of ['absent', 'stopped', 'discovering', 'error'] as const) {
      expect(ec20FloatVisible(status(s) as never, []), s).toBe(false);
    }
    expect(ec20FloatVisible(null, [])).toBe(false);
    expect(ec20FloatVisible(undefined, [])).toBe(false);
  });

  it('无登记行但快照仍活跃（ready/connecting/needs-reinit）→ 可见（列表竞态不闪/不关窗）', () => {
    for (const s of ['ready', 'connecting', 'needs-reinit'] as const) {
      expect(ec20FloatVisible(status(s) as never, []), s).toBe(true);
    }
  });

  it('部分启用部分停用 + 活跃 → 可见；+ 离线 → 即时不可见', () => {
    const rows = [device({ enabled: false }), device({ enabled: true, imeiMasked: '***********5678' })];
    expect(ec20FloatVisible(status('ready') as never, rows)).toBe(true);
    expect(ec20FloatVisible(status('absent') as never, rows)).toBe(false);
  });
});

describe('ec20FloatVerdict（可见性原因投影：hidden-offline 给宽限门控用）', () => {
  it('活跃态 + 非全停用（含空表竞态）→ visible', () => {
    for (const s of ['ready', 'connecting', 'needs-reinit'] as const) {
      expect(ec20FloatVerdict(status(s) as never, [device()]), s).toBe('visible');
      expect(ec20FloatVerdict(status(s) as never, []), `${s} + 空表`).toBe('visible');
    }
  });

  it('全部停用 → hidden-disabled（任何快照态，含 ready）', () => {
    const rows = [device({ enabled: false })];
    for (const s of ['ready', 'absent', 'stopped', 'error'] as const) {
      expect(ec20FloatVerdict(status(s) as never, rows), s).toBe('hidden-disabled');
    }
  });

  it('无启用行（空表）+ 不活跃 → hidden-no-device', () => {
    for (const s of ['absent', 'stopped', 'discovering', 'error'] as const) {
      expect(ec20FloatVerdict(status(s) as never, []), s).toBe('hidden-no-device');
    }
    expect(ec20FloatVerdict(null, [])).toBe('hidden-no-device');
  });

  it('有启用行但状态不在线（absent/error/stopped/discovering）→ hidden-offline（宽限候选）', () => {
    for (const s of ['absent', 'stopped', 'discovering', 'error'] as const) {
      expect(ec20FloatVerdict(status(s) as never, [device()]), s).toBe('hidden-offline');
    }
    expect(ec20FloatVerdict(null, [device()])).toBe('hidden-offline');
  });
});

describe('createEc20FloatGate（有效可见性：offline 宽限，no-device/disabled 立即）', () => {
  it('offline 宽限期内仍可见；连续判定超过宽限才真隐', () => {
    const gate = createEc20FloatGate();
    const absent = () => gate.next(status('absent') as never, [device()]);
    // 前 EC20_FLOAT_OFFLINE_GRACE_TICKS 次 offline 判定仍给 visible（USB 重枚举不闪）
    for (let i = 0; i < EC20_FLOAT_OFFLINE_GRACE_TICKS; i += 1) {
      expect(absent(), `第 ${i + 1} 次 offline 判定`).toBe(true);
    }
    // 持续缺席 → 最终必隐
    expect(absent()).toBe(false);
    expect(absent()).toBe(false);
  });

  it('离线宽限中恢复活跃 → 立即可见并复位计数（不欠款）', () => {
    const gate = createEc20FloatGate();
    expect(gate.next(status('absent') as never, [device()])).toBe(true);
    expect(gate.next(status('ready') as never, [device()])).toBe(true);
    // 复位后宽限重新计满
    for (let i = 0; i < EC20_FLOAT_OFFLINE_GRACE_TICKS; i += 1) {
      expect(gate.next(status('absent') as never, [device()])).toBe(true);
    }
    expect(gate.next(status('absent') as never, [device()])).toBe(false);
  });

  it('no-device（无启用行 + 不活跃）→ 立即隐，不吃宽限', () => {
    const gate = createEc20FloatGate();
    // 先喂若干 offline 判定把宽限烧掉一半——no-device 仍应立即隐
    gate.next(status('absent') as never, [device()]);
    gate.next(status('absent') as never, [device()]);
    expect(gate.next(status('absent') as never, [])).toBe(false);
  });

  it('disabled（全部停用）→ 立即隐，即使此前在宽限期内且快照 ready', () => {
    const gate = createEc20FloatGate();
    gate.next(status('absent') as never, [device()]);
    // 用户停用：快照可能还停在 ready，列表已先落 enabled=false → 立即隐
    expect(gate.next(status('ready') as never, [device({ enabled: false })])).toBe(false);
  });

  it('停用后再启用 + 活跃 → 重新可见（标记不泄漏）', () => {
    const gate = createEc20FloatGate();
    expect(gate.next(status('ready') as never, [device({ enabled: false })])).toBe(false);
    expect(gate.next(status('ready') as never, [device()])).toBe(true);
  });

  it('自定义宽限 tick=1：第一次 offline 可见，第二次即隐', () => {
    const gate = createEc20FloatGate(1);
    expect(gate.next(status('absent') as never, [device()])).toBe(true);
    expect(gate.next(status('absent') as never, [device()])).toBe(false);
  });
});

/* ============================== ② 图标投影（tooltip/aria-label） ============================== */

describe('ec20FloatIconView（设备名 + 状态文案，脱敏红线）', () => {
  it('就绪设备 → tooltip 含设备名与状态标签', () => {
    const v = ec20FloatIconView(
      status('ready', { displayName: '前台模块', imeiMasked: '***********1234' }) as never,
      [device({ displayName: '前台模块' })],
    );
    expect(v.tooltip).toContain('前台模块');
    expect(v.tooltip).toContain('已就绪');
    expect(v.ariaLabel).toBeTruthy();
  });

  it('快照未达（null）→ 诚实兜底文案，不编造状态', () => {
    const v = ec20FloatIconView(null, [device()]);
    expect(v.tooltip.length).toBeGreaterThan(0);
    expect(v.ariaLabel.length).toBeGreaterThan(0);
  });

  it('任何输出绝不含 15 位完整 IMEI', () => {
    const v = ec20FloatIconView(
      status('ready', { displayName: 'EC20 尾号1234', imeiMasked: '***********1234' }) as never,
      [device()],
    );
    for (const s of [v.tooltip, v.ariaLabel]) {
      expect(s).not.toMatch(/\d{15}/);
    }
  });
});

/* ============================== ③ 拖拽几何 ============================== */

describe('clampFloatPosition（图标钳制在视口内）', () => {
  it('正常位置原样', () => {
    expect(clampFloatPosition(100, 200, 1200, 800, 40)).toEqual({ x: 100, y: 200 });
  });

  it('越界钳回 [0, viewport-size]', () => {
    expect(clampFloatPosition(-50, -20, 1200, 800, 40)).toEqual({ x: 0, y: 0 });
    expect(clampFloatPosition(2000, 2000, 1200, 800, 40)).toEqual({ x: 1160, y: 760 });
  });

  it('视口比图标还小 → 钳到 0（不出现负上限）', () => {
    expect(clampFloatPosition(10, 10, 30, 30, 40)).toEqual({ x: 0, y: 0 });
  });

  it('非数输入钳到 0（不冒 NaN）', () => {
    const r = clampFloatPosition(Number.NaN, Number.NaN, 1200, 800, 40);
    expect(r).toEqual({ x: 0, y: 0 });
  });
});

describe('defaultFloatPosition / 位置序列化', () => {
  it('默认位置在视口右下且不越界', () => {
    const p = defaultFloatPosition(1200, 800, 40);
    expect(p.x).toBeGreaterThan(0);
    expect(p.y).toBeGreaterThan(0);
    expect(p.x + 40).toBeLessThanOrEqual(1200);
    expect(p.y + 40).toBeLessThanOrEqual(800);
    // 语义：靠近右下角
    expect(p.x).toBeGreaterThan(1200 / 2);
    expect(p.y).toBeGreaterThan(800 / 2);
  });

  it('serialize/parse 往返稳定', () => {
    const p = { x: 123.5, y: 456 };
    expect(parseEc20FloatPos(serializeEc20FloatPos(p))).toEqual(p);
  });

  it('脏数据回退 null（不抛不猜：坏 JSON/非对象/非数/负值越界）', () => {
    for (const bad of ['', 'null', '{}', '{"x":"a"}', '{"x":-1,"y":0}', '[1,2]', '42', 'undefined']) {
      expect(parseEc20FloatPos(bad), bad).toBeNull();
    }
    expect(parseEc20FloatPos(null)).toBeNull();
  });

  it('本地存储键与短信预填键为稳定常量（双窗口同源）', () => {
    expect(EC20_FLOAT_POS_KEY).toBeTruthy();
    expect(EC20_SMS_PREFILL_KEY).toBeTruthy();
    expect(EC20_FLOAT_POS_KEY).not.toBe(EC20_SMS_PREFILL_KEY);
  });
});

/* ============================== ④ 独立窗口路由 ============================== */

describe('isEc20WindowRoute（?ec20Window=1 → 独立 EC20 根）', () => {
  it('ec20Window=1 → true', () => {
    expect(isEc20WindowRoute('?ec20Window=1')).toBe(true);
    expect(isEc20WindowRoute('ec20Window=1')).toBe(true);
    expect(isEc20WindowRoute('?foo=bar&ec20Window=1&x=2')).toBe(true);
  });

  it('缺参/其他值/非 1 → false（挂主 App）', () => {
    expect(isEc20WindowRoute('')).toBe(false);
    expect(isEc20WindowRoute('?ec20Window=0')).toBe(false);
    expect(isEc20WindowRoute('?ec20Window=true')).toBe(false);
    expect(isEc20WindowRoute('?other=ec20Window%3D1')).toBe(false);
  });
});
