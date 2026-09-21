/**
 * N 裁决 · rendererUtil/identityDisplay（号码身份卡文案唯一出口）表驱动测试。
 * 查找钉：只按 rawNumbers 精确串 / number 精确串命中，渲染层零归一（④a D-3）。
 */
import { describe, expect, it } from 'vitest';
import { describeNumberIdentity, findIdentityRow } from '../src/rendererUtil/identityDisplay';

const binding = (over: Partial<NumberIdentityBinding> = {}): NumberIdentityBinding => ({
  partyId: 1,
  boundPartyId: 1,
  contactId: 10,
  partyName: '张三',
  side: 'plaintiff',
  caseNumbers: ['（2026）京01民初1号'],
  ...over,
});

const row = (over: Partial<NumberIdentityRow> = {}): NumberIdentityRow => ({
  number: '13800000000',
  rawNumbers: ['13800000000'],
  isService: false,
  bindings: [],
  courtBindings: [],
  ...over,
});

const courtBinding = (
  over: Partial<NumberIdentityCourtBinding> = {},
): NumberIdentityCourtBinding => ({
  courtId: 1,
  courtName: '上海市浦东新区人民法院',
  caseCount: 2,
  ...over,
});

describe('rendererUtil/identityDisplay · describeNumberIdentity', () => {
  it('缺席（未绑定非服务号）→ unbound 徽标', () => {
    const d = describeNumberIdentity({ number: '13900000000', identities: [row()] });
    expect(d.badge).toBe('unbound');
    expect(d.text).toBe('未绑定');
    expect(d.tooltip).toContain('归案');
  });

  it('防御：畸形行（在场但零绑定且非服务号）按未绑定，不误标服务号', () => {
    const d = describeNumberIdentity({ number: '13800000000', identities: [row()] });
    expect(d.badge).toBe('unbound');
  });

  it('服务号且无绑定 → service 徽标', () => {
    const d = describeNumberIdentity({
      number: '95588',
      identities: [row({ number: '95588', rawNumbers: ['95588'], isService: true })],
    });
    expect(d.badge).toBe('service');
    expect(d.text).toBe('服务号');
  });

  /* ---------- ⑩c-1B 徽标第四态「法院号（法院名）」（设计 §5.3 态 2） ---------- */

  it('纯法院绑定行（bindings 空 + courtBindings 非空）→ court 徽标，不再降级「未绑定」', () => {
    const d = describeNumberIdentity({
      number: '02112368',
      identities: [row({ number: '02112368', rawNumbers: ['021-12368'], courtBindings: [courtBinding()] })],
    });
    expect(d.badge).toBe('court');
    expect(d.text).toBe('法院号（上海市浦东新区人民法院）');
    expect(d.tooltip).toContain('当前 2 案');
  });

  it('优先级：当事人绑定 > 法院绑定（同行两态并存在 bindings 非空时出 party）', () => {
    const d = describeNumberIdentity({
      number: '13800000000',
      identities: [row({ bindings: [binding()], courtBindings: [courtBinding()] })],
    });
    expect(d.badge).toBe('party');
  });

  it('优先级：法院绑定 > 服务号（显式绑定压过启发式，12368 类服务号被用户标法院后出 court）', () => {
    const d = describeNumberIdentity({
      number: '12368',
      identities: [row({ number: '12368', rawNumbers: ['12368'], isService: true, courtBindings: [courtBinding()] })],
    });
    expect(d.badge).toBe('court');
  });

  it('多法院绑定 → text 首个 + 「等N法院」，tooltip 逐行（courtId 升序由后端保证）', () => {
    const d = describeNumberIdentity({
      number: '13800000000',
      identities: [row({
        courtBindings: [
          courtBinding(),
          courtBinding({ courtId: 2, courtName: '北京市第一中级人民法院', caseCount: 5 }),
        ],
      })],
    });
    expect(d.text).toBe('法院号（上海市浦东新区人民法院）等2法院');
    expect(d.tooltip.split('\n')).toHaveLength(2);
    expect(d.tooltip).toContain('北京市第一中级人民法院：当前 5 案');
  });

  it('防御：旧形状行缺 courtBindings 键 ⇒ 按无法院绑定处理（service/unbound 旧口径不回归）', () => {
    const legacy = { number: '95588', rawNumbers: ['95588'], isService: true, bindings: [] } as unknown as NumberIdentityRow;
    expect(describeNumberIdentity({ number: '95588', identities: [legacy] }).badge).toBe('service');
    const legacy2 = { number: '13800000000', rawNumbers: ['13800000000'], bindings: [] } as unknown as NumberIdentityRow;
    expect(describeNumberIdentity({ number: '13800000000', identities: [legacy2] }).badge).toBe('unbound');
  });

  it('单绑定单案 → 姓名（side）· 案号', () => {
    const d = describeNumberIdentity({
      number: '13800000000',
      identities: [row({ bindings: [binding()] })],
    });
    expect(d.badge).toBe('party');
    expect(d.text).toBe('张三（原告） · （2026）京01民初1号');
    expect(d.tooltip).toBe('张三（原告）：（2026）京01民初1号');
  });

  it('side=null → 姓名不带括号', () => {
    const d = describeNumberIdentity({
      number: '13800000000',
      identities: [row({ bindings: [binding({ side: null })] })],
    });
    expect(d.text).toBe('张三 · （2026）京01民初1号');
  });

  it('未知 side 原样显示（不吞值）', () => {
    const d = describeNumberIdentity({
      number: '13800000000',
      identities: [row({ bindings: [binding({ side: 'executor' })] })],
    });
    expect(d.text).toContain('（executor）');
  });

  it('跨案消歧（D-4）：多案 → text 首个 + 「等N案」，tooltip 全量', () => {
    const cases = ['（2026）京01民初1号', '（2026）京02民终2号', '（2025）沪74执3号'];
    const d = describeNumberIdentity({
      number: '13800000000',
      identities: [row({ bindings: [binding({ caseNumbers: cases })] })],
    });
    expect(d.text).toBe('张三（原告） · （2026）京01民初1号 等3案');
    expect(d.tooltip).toContain(cases.join(' / '));
  });

  it('多绑定 → text 计数、tooltip 逐行', () => {
    const d = describeNumberIdentity({
      number: '13800000000',
      identities: [row({
        bindings: [
          binding(),
          binding({ partyId: 2, boundPartyId: 2, contactId: 11, partyName: '李四', side: 'defendant' }),
        ],
      })],
    });
    expect(d.text).toBe('2 个当事人');
    expect(d.tooltip.split('\n')).toHaveLength(2);
    expect(d.tooltip).toContain('李四（被告）');
  });

  it('查找只认 rawNumbers/number 精确串，零归一（D-3）', () => {
    const identities = [row({ number: '13800000000', rawNumbers: ['+8613800000000', '13800000000'], bindings: [binding()] })];
    expect(describeNumberIdentity({ number: '+8613800000000', identities }).badge).toBe('party');
    // 未提供原始形态的输入不做任何变形，查不到就是未绑定
    expect(describeNumberIdentity({ number: ' 13800000000', identities }).badge).toBe('unbound');
    expect(describeNumberIdentity({ number: '138-0000-0000', identities }).badge).toBe('unbound');
  });
});

describe('rendererUtil/identityDisplay · findIdentityRow（T-5：谓词唯一出口）', () => {
  const identities = [
    row({ number: '13800000000', rawNumbers: ['+8613800000000', '13800000000'], bindings: [binding()] }),
    row({ number: '95588', rawNumbers: ['95588'], isService: true }),
  ];

  it('raw 形态/归一形态两形精确命中，返回首匹配行', () => {
    expect(findIdentityRow('+8613800000000', identities)?.number).toBe('13800000000');
    expect(findIdentityRow('13800000000', identities)?.number).toBe('13800000000');
    expect(findIdentityRow('95588', identities)?.isService).toBe(true);
  });

  it('未命中回 undefined；零变形（半角/带空格输入不猜）', () => {
    expect(findIdentityRow('13900000000', identities)).toBeUndefined();
    expect(findIdentityRow(' 95588', identities)).toBeUndefined();
    expect(findIdentityRow('', identities)).toBeUndefined();
  });

  it('describeNumberIdentity 与本谓词同源（同一输入结论一致）', () => {
    for (const n of ['+8613800000000', '95588', '13900000000']) {
      const d = describeNumberIdentity({ number: n, identities });
      const r = findIdentityRow(n, identities);
      // unbound ⇔ 行缺席，或在场但零当事人绑定、零法院绑定且非服务号（与 describe 防御分支同口径，
      // ⑩c-1B 起判据补 courtBindings 一段；本组号码均无法院绑定，结论不变）
      expect(d.badge === 'unbound').toBe(
        r === undefined || (r.bindings.length === 0 && (r.courtBindings?.length ?? 0) === 0 && !r.isService),
      );
    }
  });
});
