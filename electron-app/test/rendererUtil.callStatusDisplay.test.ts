/**
 * EC20 三栏化卡（2026-11-24）先红测试：rendererUtil/callStatusDisplay ——
 * 通话记录页 call_status 如实显示的**唯一出处**（单一出处纪律：组件零本地文案/配色）。
 *
 * 生产事故钉（call id 28408）：EC20 呼入被用户拒接（call_status='rejected'），
 * 通话页却按 direction=呼入 染绿「呼入」——看起来一切如已接通。本模块钉死：
 *  ① EC20 行（call_status 非空）：如实映射 rejected=已拒接/missed=未接/
 *     failed=未接通/busy=对方忙/no_answer=无应答/ended=已接通/active=通话中/
 *     ringing=来电——绝不把未接通说成「已接通」，绝不给未接通行绿色（success）；
 *  ② ADB 行（call_status 为 null/undefined）：不显示状态条（由既有方向列承担），
 *     返回 null——不臆造状态；
 *  ③ tagType 诚实：ended/active=success，rejected/busy/no_answer=warning，
 *     missed/failed=danger，ringing=info；绝不给未接通行 success。
 *
 * 零 IO / 零依赖：环境 node，表驱动。
 */
import { describe, it, expect } from 'vitest';
import {
  callStatusView,
  callRowDirectionTag,
  type CallStatusView,
} from '../src/rendererUtil/callStatusDisplay';
import { ec20CallStatusLabel } from '../src/rendererUtil/ec20CallDisplay';
import { hangupTerminalStatus } from '../src/ec20/callState';

/* ============================== ① 终态/进行态如实标签 ============================== */

describe('callStatusView（EC20 call_status → 中文标签 + tagType 闭集）', () => {
  const cases: Array<[string, string, CallStatusView['tagType']]> = [
    ['ended', '已接通', 'success'],
    ['active', '通话中', 'success'],
    ['ringing', '呼叫中', 'info'],
    ['missed', '未接', 'danger'],
    ['rejected', '已拒接', 'warning'],
    ['failed', '未接通', 'danger'],
    ['busy', '对方忙', 'warning'],
    ['no_answer', '无应答', 'warning'],
  ];
  for (const [status, label, tagType] of cases) {
    it(`call_status=${status} → 「${label}」(${tagType})`, () => {
      const v = callStatusView({ call_status: status as never });
      expect(v).not.toBeNull();
      expect(v?.label).toBe(label);
      expect(v?.tagType).toBe(tagType);
    });
  }

  it('生产事故行 id 28408（direction=呼入 + call_status=rejected）→「已拒接」非绿', () => {
    const v = callStatusView({
      id: 28408,
      direction: '呼入',
      call_status: 'rejected',
    });
    expect(v?.label).toBe('已拒接');
    expect(v?.tagType).not.toBe('success');
  });

  it('未接通族（missed/failed/busy/no_answer/rejected）绝不用 success 绿', () => {
    for (const s of ['missed', 'failed', 'busy', 'no_answer', 'rejected'] as const) {
      const v = callStatusView({ call_status: s });
      expect(v?.tagType, s).not.toBe('success');
    }
  });
});

/* ============================== ② ADB 行 / 未知值降级 ============================== */

describe('callStatusView（ADB 行/未知值降级，不臆造状态）', () => {
  it('call_status null/undefined → null（ADB 行只显方向列）', () => {
    expect(callStatusView({ call_status: null })).toBeNull();
    expect(callStatusView({ call_status: undefined })).toBeNull();
    expect(callStatusView({})).toBeNull();
    expect(callStatusView({ call_status: null, direction: '呼入' })).toBeNull();
  });

  it('未知 call_status 串 → null（不编造标签）', () => {
    expect(callStatusView({ call_status: 'weird' as never })).toBeNull();
    expect(callStatusView({ call_status: '' as never })).toBeNull();
  });
});

/* ============================== ②b 跨层：终态映射 → 通话页显示 ============================== */

/**
 * 核心不变量（P1 卡重设计整改）：`ended` 只能代表已接通。
 * hangupTerminalStatus（主进程口径唯一出处）→ CallsPage 的 callStatusView
 * （渲染层唯一出处）必须端到端一致：外呼取消 / 退出收尾的非 active 结果
 * 绝不落到 success 绿色「已接通」。
 */
describe('跨层不变量：hangupTerminalStatus → callStatusView 未接通绝不染绿', () => {
  const cases: Array<{
    label: string;
    ctx: Parameters<typeof hangupTerminalStatus>[0];
    status: string;
  }> = [
    {
      label: '外呼拨号/响铃中用户取消（从未 active）',
      ctx: { target: 'auto', callStatus: 'ringing', direction: '呼出', answered: false },
      status: 'no_answer',
    },
    {
      label: '退出收尾：呼入振铃中（shutdown 复用 hangup 口径）',
      ctx: { target: 'auto', callStatus: 'ringing', direction: '呼入', answered: false },
      status: 'rejected',
    },
    {
      label: '退出收尾：呼入已 ATA 但未 active（shutdown 复用 hangup 口径）',
      ctx: { target: 'auto', callStatus: 'ringing', direction: '呼入', answered: true },
      status: 'failed',
    },
    {
      label: '方向未知且从未 active',
      ctx: { target: 'auto', callStatus: 'ringing', direction: null, answered: false },
      status: 'no_answer',
    },
  ];

  for (const { label, ctx, status } of cases) {
    it(`${label} → ${status} → 非 success / 非「已接通」`, () => {
      const resolved = hangupTerminalStatus(ctx);
      expect(resolved).toBe(status);

      const view = callStatusView({ call_status: resolved });
      expect(view).not.toBeNull();
      expect(view?.answered).toBe(false);
      expect(view?.tagType).not.toBe('success');
      expect(view?.label).not.toBe('已接通');
    });
  }

  it('已接通（active）仍是唯一落 success/已接通的挂断路径', () => {
    const resolved = hangupTerminalStatus({
      target: 'auto',
      callStatus: 'active',
      direction: '呼入',
      answered: true,
    });
    expect(resolved).toBe('ended');
    const view = callStatusView({ call_status: resolved });
    expect(view?.answered).toBe(true);
    expect(view?.tagType).toBe('success');
    expect(view?.label).toBe('已接通');
  });
});

/* ============================== ③ 方向列配色（P2 修复：未接通行不染绿） ============================== */

describe('callRowDirectionTag（方向列：EC20 未接通行绝不染绿装已接通）', () => {
  it('生产事故行（呼入 + rejected）→ 方向列非 success', () => {
    const t = callRowDirectionTag({ direction: '呼入', call_status: 'rejected' });
    expect(t).not.toBe('success');
    expect(t).toBe('warning');
  });

  it('呼入 + missed/failed → 方向列 danger（未接族不给绿）', () => {
    for (const s of ['missed', 'failed'] as const) {
      expect(callRowDirectionTag({ direction: '呼入', call_status: s }), s).toBe('danger');
    }
  });

  it('呼入 + busy/no_answer → 方向列 warning', () => {
    for (const s of ['busy', 'no_answer'] as const) {
      expect(callRowDirectionTag({ direction: '呼入', call_status: s }), s).toBe('warning');
    }
  });

  it('呼入 + ringing → 方向列 info（振铃中未接通，不提前染绿）', () => {
    expect(callRowDirectionTag({ direction: '呼入', call_status: 'ringing' })).toBe('info');
  });

  it('已接通态（ended/active）→ 方向列照旧（呼入绿/呼出黄，诚实）', () => {
    for (const s of ['ended', 'active'] as const) {
      expect(callRowDirectionTag({ direction: '呼入', call_status: s }), s).toBe('success');
      expect(callRowDirectionTag({ direction: '呼出', call_status: s }), s).toBe('warning');
    }
  });

  it('ADB 行（call_status 空）→ 方向列照旧（呼入绿/呼出黄/未接拒接红）', () => {
    expect(callRowDirectionTag({ direction: '呼入', call_status: null })).toBe('success');
    expect(callRowDirectionTag({ direction: '呼出' })).toBe('warning');
    expect(callRowDirectionTag({ direction: '未接', call_status: null })).toBe('danger');
    expect(callRowDirectionTag({ direction: '拒接' })).toBe('danger');
    expect(callRowDirectionTag({ direction: '其他' })).toBe('info');
  });
});

/* ============================== ④ 与 ec20CallDisplay 标签一致性（P2：唯一口径） ============================== */

describe('call_status 标签一致性（callStatusDisplay ≡ ec20CallDisplay，同一串同一标签）', () => {
  const ALL: Array<string> = [
    'ringing',
    'active',
    'ended',
    'missed',
    'rejected',
    'failed',
    'busy',
    'no_answer',
  ];
  it('八个 call_status 值两出处标签完全一致', () => {
    for (const s of ALL) {
      const v = callStatusView({ call_status: s as never });
      expect(v, s).not.toBeNull();
      expect(ec20CallStatusLabel(s as never), s).toBe(v!.label);
    }
  });
  it('failed=未接通、ended=已接通（诚实口径钉死）', () => {
    expect(ec20CallStatusLabel('failed')).toBe('未接通');
    expect(ec20CallStatusLabel('ended')).toBe('已接通');
    expect(callStatusView({ call_status: 'failed' })?.label).toBe('未接通');
  });
});
