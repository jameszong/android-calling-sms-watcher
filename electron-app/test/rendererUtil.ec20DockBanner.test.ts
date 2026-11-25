/**
 * EC20 三栏化卡（2026-11-24）先红测试：Ec20Dock 可见性门禁 + ec20:sms-arrived
 * 横幅投影（ec20Display 增员；单一出处纪律：组件零本地文案/判定）。
 *
 * 钉死：
 *  ① dock 可见性（三栏化卡评审 P1 修复）：只在「模块已登记/已见」时挂第三栏——
 *     devices 非空 / status.imeiMasked 非空（见过模块）/ state∈{ready,connecting,
 *     needs-reinit}（这三态蕴含见过模块）→ 可见；
 *     从未见过的模块绝不挂空 dock：stopped/discovering/error/absent 且
 *     devices 空且 imeiMasked 空 → 不可见；快照未达（null）且无登记 → 不可见；
 *  ② 短信横幅投影：displayName/号码/预览/时间原样透出；号码缺失如实「未知号码」；
 *     预览截断已由主进程做（≤100 字），渲染层不再二截；无完整 IMEI；
 *  ③ 横幅点击目的地：号码非空 → { tab:'sms', claim:{number,hint} }（⑩c-1 认领
 *     深链同口径）；号码为空 → { tab:'sms' } 只切页。
 *
 * 零 IO / 零依赖：环境 node，表驱动。
 */
import { describe, it, expect } from 'vitest';
import {
  ec20DockVisible,
  ec20SmsBannerView,
  ec20SmsBannerTarget,
  type Ec20SmsArrivedPayloadLike,
} from '../src/rendererUtil/ec20Display';

function status(state: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { state, ...over };
}

function payload(over: Partial<Ec20SmsArrivedPayloadLike> = {}): Ec20SmsArrivedPayloadLike {
  return {
    smsId: 42,
    number: '106901231234',
    preview: '【法院】您有新的电子送达文书，请点击链接查看。',
    time: '2026-11-24T08:00:00.000Z',
    displayName: 'EC20 尾号1234',
    deviceIdMasked: 'ec20:***********1234',
    ...over,
  };
}

/* ============================== ① dock 可见性门禁 ============================== */

describe('ec20DockVisible（只在模块已登记/已见时挂第三栏）', () => {
  it('state ready/connecting/needs-reinit → 可见（这三态蕴含链上见过模块）', () => {
    for (const s of ['ready', 'connecting', 'needs-reinit'] as const) {
      expect(ec20DockVisible(status(s) as never, []), s).toBe(true);
    }
  });

  it('已登记设备（devices 非空）→ 可见（离线模块仍占一席，不闪现）', () => {
    for (const s of ['absent', 'stopped', 'discovering', 'error'] as const) {
      expect(ec20DockVisible(status(s) as never, [{ imeiMasked: '***1' } as never]), s).toBe(true);
    }
  });

  it('status.imeiMasked 非空 → 可见（快照证明见过模块，即使 state=stopped/error）', () => {
    expect(ec20DockVisible(status('stopped', { imeiMasked: '***1234' }) as never, [])).toBe(true);
    expect(ec20DockVisible(status('error', { imeiMasked: '***1234' }) as never, [])).toBe(true);
    expect(ec20DockVisible(status('absent', { imeiMasked: '***1234' }) as never, [])).toBe(true);
  });

  it('P1 钉死：从未见过的模块绝不挂空 dock——stopped + devices空 + imeiMasked空 → 不可见', () => {
    // 服务未启动/从未接过模块时的合法快照：stopped 且 imeiMasked=null
    expect(ec20DockVisible(status('stopped') as never, [])).toBe(false);
    expect(ec20DockVisible(status('stopped', { imeiMasked: null }) as never, [])).toBe(false);
  });

  it('空 discovering/error/absent（devices空 + imeiMasked空）→ 不可见（空壳 dock 是假存在）', () => {
    for (const s of ['discovering', 'error', 'absent'] as const) {
      expect(ec20DockVisible(status(s) as never, []), s).toBe(false);
      expect(ec20DockVisible(status(s, { imeiMasked: null }) as never, []), s).toBe(false);
    }
  });

  it('status 快照未达（null）→ 看 devices：有登记可见，无登记不可见（不闪现）', () => {
    expect(ec20DockVisible(null, [{ imeiMasked: '***1' } as never])).toBe(true);
    expect(ec20DockVisible(null, [])).toBe(false);
    expect(ec20DockVisible(undefined, [])).toBe(false);
  });
});

/* ============================== ② 短信横幅投影 ============================== */

describe('ec20SmsBannerView（显示名/号码/预览/时间如实透出）', () => {
  it('正常载荷 → visible + 标题含号码 + 预览/时间原样', () => {
    const v = ec20SmsBannerView(payload());
    expect(v.visible).toBe(true);
    expect(v.title).toContain('106901231234');
    expect(v.preview).toBe('【法院】您有新的电子送达文书，请点击链接查看。');
    expect(v.time).toBe('2026-11-24T08:00:00.000Z');
    expect(v.smsId).toBe(42);
  });

  it('显示名进入标题（displayName 在前，号码随后）', () => {
    const v = ec20SmsBannerView(payload());
    expect(v.title).toContain('EC20 尾号1234');
  });

  it('号码缺失/空 → 「未知号码」（不编造）', () => {
    expect(ec20SmsBannerView(payload({ number: '' })).title).toContain('未知号码');
    expect(ec20SmsBannerView(payload({ number: null as never })).title).toContain('未知号码');
  });

  it('预览缺失 → 空串；displayName 缺失 → 不崩（标题仍可成串）', () => {
    const v = ec20SmsBannerView(payload({ preview: '', displayName: '' }));
    expect(v.preview).toBe('');
    expect(v.title.length).toBeGreaterThan(0);
  });

  it('载荷任何字段不得含 15 位完整 IMEI', () => {
    const v = ec20SmsBannerView(payload());
    for (const s of [v.title, v.preview, v.time]) {
      expect(s).not.toMatch(/\d{15}/);
    }
  });
});

/* ============================== ③ 横幅点击目的地 ============================== */

describe('ec20SmsBannerTarget（点击 → 短信页认领深链）', () => {
  it('号码非空 → { tab:sms, claim:{number,hint} }', () => {
    const t = ec20SmsBannerTarget(payload());
    expect(t.tab).toBe('sms');
    expect(t.claim?.number).toBe('106901231234');
    expect(t.claim?.hint).toBeTruthy();
  });

  it('号码为空 → { tab:sms } 只切页（无 claim，不谎称预填）', () => {
    const t = ec20SmsBannerTarget(payload({ number: '' }));
    expect(t.tab).toBe('sms');
    expect(t.claim).toBeUndefined();
  });
});
