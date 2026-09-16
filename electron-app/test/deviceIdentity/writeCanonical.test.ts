/**
 * T5a writeCanonical 纯函数表驱动测试（零 IO：transportLookup 全部用假函数）。
 */
import { describe, it, expect } from 'vitest';
import {
  withCanonical,
  dedupeKey,
  sameBusinessRow,
  resolvePhysicalRef,
  type BusinessTableKind,
} from '../../src/deviceIdentity/writeCanonical.js';

const CANON = 'android:R5CN90784DH';
const CANON_2 = 'android:SMISOL12345';
const ANON = 'anon:0123456789abcdef';

// ---------------------------------------------------------------------------
// withCanonical
// ---------------------------------------------------------------------------

describe('withCanonical', () => {
  const immutabilityCases: Array<{ name: string; row: Record<string, unknown> }> = [
    { name: '普通行', row: { time: '2026-09-15 10:00:00', number: '10086', android_id: '7' } },
    { name: '空对象', row: {} },
  ];
  for (const c of immutabilityCases) {
    it(`不可变：${c.name} —— 返回新对象且原对象不被修改`, () => {
      const before = { ...c.row };
      const out = withCanonical(c.row, CANON, 1);
      expect(out).toEqual({ ...before, physical_device_id: CANON, identity_epoch: 1 });
      expect(out).not.toBe(c.row);
      expect(c.row).toEqual(before);
      expect('physical_device_id' in c.row).toBe(false);
    });
  }

  it('epoch 默认 0；anon: 形态同样合法', () => {
    expect(withCanonical({ a: 1 }, CANON).identity_epoch).toBe(0);
    expect(withCanonical({ a: 1 }, ANON, 2).physical_device_id).toBe(ANON);
  });

  const invalidIdCases: Array<{ name: string; id: unknown }> = [
    { name: '裸序列号（旧值形态）', id: 'R5CN90784DH' },
    { name: 'ip:port', id: '192.168.100.175:43013' },
    { name: 'mDNS 名', id: 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp' },
    { name: 'android: 空尾', id: 'android:' },
    { name: 'android: 含冒号', id: 'android:a:b' },
    { name: 'anon 长度不足 16 hex', id: 'anon:0123' },
    { name: 'anon 含非 hex', id: 'anon:0123456789abcdeg' },
    { name: '空串', id: '' },
    { name: 'null/undefined', id: null },
  ];
  for (const c of invalidIdCases) {
    it(`非法 canonical id 抛 TypeError：${c.name}`, () => {
      expect(() => withCanonical({ x: 1 }, c.id as string)).toThrow(TypeError);
    });
  }

  const badEpochCases: Array<{ name: string; epoch: unknown }> = [
    { name: '负数', epoch: -1 },
    { name: '小数', epoch: 1.5 },
    { name: 'NaN', epoch: Number.NaN },
    { name: '字符串', epoch: '0' },
  ];
  for (const c of badEpochCases) {
    it(`非法 epoch 抛 TypeError：${c.name}`, () => {
      expect(() => withCanonical({}, CANON, c.epoch as number)).toThrow(TypeError);
    });
  }
});

// ---------------------------------------------------------------------------
// dedupeKey
// ---------------------------------------------------------------------------

describe('dedupeKey', () => {
  const nullCases: Array<{ name: string; androidId: null | undefined | string }> = [
    { name: 'null', androidId: null },
    { name: 'undefined', androidId: undefined },
    { name: '空串', androidId: '' },
    { name: '纯空白', androidId: '   ' },
  ];
  for (const c of nullCases) {
    it(`android_id 缺失（${c.name}）返回 null——不进唯一索引，走内容级判定`, () => {
      expect(dedupeKey(CANON, 0, c.androidId)).toBeNull();
    });
  }

  it('number 形态的 _id 被串化（0 是合法 _id，不得当空值）', () => {
    expect(dedupeKey(CANON, 0, 0)?.androidId).toBe('0');
    expect(dedupeKey(CANON, 0, 42)?.androidId).toBe('42');
  });

  it('同 (canonical, epoch, androidId) 结构化相等，且结果被冻结', () => {
    const k1 = dedupeKey(CANON, 0, '100')!;
    const k2 = dedupeKey(CANON, 0, '100')!;
    expect(k1).not.toBe(k2); // 引用不同
    expect(k1).toEqual(k2); // 结构化相等
    expect(Object.isFrozen(k1)).toBe(true);
    expect(() => {
      (k1 as { epoch: number }).epoch = 5;
    }).toThrow();
  });

  const unequalCases: Array<{
    name: string;
    a: { id: string; epoch: number; aid: string };
    b: { id: string; epoch: number; aid: string };
  }> = [
    {
      name: '不同 canonical（两台机各自 _id 空间）',
      a: { id: CANON, epoch: 0, aid: '100' },
      b: { id: CANON_2, epoch: 0, aid: '100' },
    },
    {
      name: '不同 epoch（恢复出厂 _id 重用）',
      a: { id: CANON, epoch: 0, aid: '100' },
      b: { id: CANON, epoch: 1, aid: '100' },
    },
    {
      name: '不同 android_id',
      a: { id: CANON, epoch: 0, aid: '100' },
      b: { id: CANON, epoch: 0, aid: '101' },
    },
  ];
  for (const c of unequalCases) {
    it(`不同键不结构相等：${c.name}`, () => {
      const ka = dedupeKey(c.a.id, c.a.epoch, c.a.aid)!;
      const kb = dedupeKey(c.b.id, c.b.epoch, c.b.aid)!;
      expect(ka).not.toEqual(kb);
    });
  }

  it('非法 canonical / epoch 抛 TypeError（即使 android_id 也缺失，先校验身份）', () => {
    expect(() => dedupeKey('raw-serial', 0, null)).toThrow(TypeError);
    expect(() => dedupeKey(CANON, -1, '1')).toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------
// sameBusinessRow
// ---------------------------------------------------------------------------

describe('sameBusinessRow', () => {
  interface RowCase {
    name: string;
    a: Record<string, unknown> | null;
    b: Record<string, unknown> | null;
    want: boolean;
  }

  const callsBase = { time: '2026-09-15 10:00:00', number: '10086', direction: 'in', duration: '12' };
  const smsBase = { time: '2026-09-15 10:01:00', number: '10086', content: '你好', direction: 'in' };
  const mmsBase = { time: '2026-09-15 10:02:00', number: '10086', subject: '传票', content: '正文' };

  const casesByKind: Record<BusinessTableKind, { base: Record<string, unknown>; cases: RowCase[] }> = {
    calls: {
      base: callsBase,
      cases: [
        { name: '正例：三字段全等（duration 不同不参与）', a: callsBase, b: { ...callsBase, duration: '99' }, want: true },
        { name: '反例：time 不等', a: callsBase, b: { ...callsBase, time: '2026-09-15 10:00:01' }, want: false },
        { name: '反例：number 不等', a: callsBase, b: { ...callsBase, number: '10010' }, want: false },
        { name: '反例：direction 参与判定', a: callsBase, b: { ...callsBase, direction: 'out' }, want: false },
        {
          name: 'time 严格字符串相等：不同格式不判同（不解析）',
          a: callsBase,
          b: { ...callsBase, time: '2026/9/15 10:00:00' },
          want: false,
        },
        {
          name: 'number 不 trim：前后空白不等',
          a: callsBase,
          b: { ...callsBase, number: ' 10086' },
          want: false,
        },
        {
          name: '缺字段两侧皆 null 视为相等',
          a: { time: 't', number: null, direction: undefined },
          b: { time: 't', number: undefined, direction: null },
          want: true,
        },
        { name: '一侧缺 number（null vs 有值）不等', a: { ...callsBase, number: null }, b: callsBase, want: false },
      ],
    },
    sms: {
      base: smsBase,
      cases: [
        { name: '正例：四字段全等', a: smsBase, b: { ...smsBase }, want: true },
        { name: '反例：content 不等', a: smsBase, b: { ...smsBase, content: '你好啊' }, want: false },
        { name: '反例：direction 参与判定', a: smsBase, b: { ...smsBase, direction: 'out' }, want: false },
        { name: '反例：number 不等', a: smsBase, b: { ...smsBase, number: '10010' }, want: false },
        { name: '反例：time 不等', a: smsBase, b: { ...smsBase, time: '2026-09-15 10:01:05' }, want: false },
        {
          name: 'content 一侧缺失（undefined vs 空串）不判等',
          a: { ...smsBase, content: undefined },
          b: { ...smsBase, content: '' },
          want: false,
        },
        {
          name: '两侧 content 皆 null 视为相等',
          a: { ...smsBase, content: null },
          b: { ...smsBase, content: undefined },
          want: true,
        },
      ],
    },
    mms: {
      base: mmsBase,
      cases: [
        { name: '正例：四字段全等（direction 不参与 mms）', a: mmsBase, b: { ...mmsBase, direction: 'in' }, want: true },
        { name: '反例：subject 不等', a: mmsBase, b: { ...mmsBase, subject: '裁定' }, want: false },
        { name: '反例：content 不等', a: mmsBase, b: { ...mmsBase, content: '正文2' }, want: false },
        { name: '反例：number 不等', a: mmsBase, b: { ...mmsBase, number: '10010' }, want: false },
        { name: '反例：time 不等', a: mmsBase, b: { ...mmsBase, time: '2026-09-15 10:02:09' }, want: false },
        {
          name: 'subject 一侧缺失、一侧有值不判等；两侧皆缺判等',
          a: { ...mmsBase, subject: null },
          b: { ...mmsBase, subject: undefined },
          want: true,
        },
      ],
    },
  };

  for (const kind of ['calls', 'sms', 'mms'] as BusinessTableKind[]) {
    describe(kind, () => {
      for (const c of casesByKind[kind].cases) {
        it(`${c.want ? '应判同' : '应判异'}：${c.name}`, () => {
          expect(sameBusinessRow(kind, c.a, c.b)).toBe(c.want);
        });
      }
    });
  }

  it('行对象为 null/undefined：两侧皆空判等，一侧有值判异', () => {
    expect(sameBusinessRow('calls', null, undefined)).toBe(true);
    expect(sameBusinessRow('calls', null, null)).toBe(true);
    expect(sameBusinessRow('sms', {}, null)).toBe(false);
    expect(sameBusinessRow('mms', undefined, {})).toBe(false);
  });

  it('未知 kind 抛 TypeError', () => {
    expect(() => sameBusinessRow('nope' as BusinessTableKind, {}, {})).toThrow(TypeError);
  });
});

// ---------------------------------------------------------------------------
// resolvePhysicalRef
// ---------------------------------------------------------------------------

describe('resolvePhysicalRef', () => {
  it('命中：lookup 返回合法 canonical 时透传', () => {
    const lookup = (s: string) => (s === 'usbA' ? CANON : null);
    expect(resolvePhysicalRef('usbA', lookup)).toBe(CANON);
  });

  it('lookup 返回 undefined 同样视为无映射 → null', () => {
    expect(resolvePhysicalRef('x', () => undefined)).toBeNull();
  });

  const nullPassthrough: Array<{ name: string; serial: unknown; lookup: (s: string) => string | null | undefined }> = [
    { name: '未登记 transport', serial: 'ghost', lookup: () => null },
    { name: 'serial 为 null 不发起查询', serial: null, lookup: () => CANON },
    { name: 'serial 为空串不发起查询', serial: '', lookup: () => CANON },
    { name: 'serial 纯空白不发起查询', serial: '  ', lookup: () => CANON },
    {
      name: 'lookup 返回脏值（裸序列号，非 canonical 形态）→ null',
      serial: '1.2.3.4:5',
      lookup: () => 'R5CN90784DH',
    },
    {
      name: 'lookup 返回空串 → null',
      serial: 's',
      lookup: () => '',
    },
  ];
  for (const c of nullPassthrough) {
    it(`拿不到映射返回 null（拒绝入库）：${c.name}`, () => {
      let queried = false;
      const lookup = (s: string) => {
        queried = true;
        return c.lookup(s);
      };
      expect(resolvePhysicalRef(c.serial as string, lookup)).toBeNull();
      if (c.serial == null || String(c.serial).trim() === '') {
        expect(queried).toBe(false);
      }
    });
  }

  it('lookup 抛真实 DB 错误时异常向上抛（不吞错、不伪装无映射）', () => {
    const boom = () => {
      throw new Error('SQLITE_BUSY: database is locked');
    };
    expect(() => resolvePhysicalRef('usbA', boom)).toThrow(/SQLITE_BUSY/);
  });
});
