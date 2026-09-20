/**
 * ⑤a ruleService.ts 表驱动单测（任务书《开发任务书-设备设置组-切片⑤.md》§4.2 第 1 条）。
 *
 * 覆盖：
 *  - parseWecomUsers / serializeWecomUsers（array⇄JSON 唯一出处；绝不抛；
 *    收口 C-3：JSON 数组原语义，其余「string 非 JSON 数组」= 历史逗号串逗号切分兜底，
 *    切分为空才 null；空数组、null 三态；任务书点名用例）；
 *  - listRules（视图解析 + device_serial null 原样回 + total）；
 *  - addRuleSafe（校验分支：wecom_users 非数组拒写；成功回 {ok,id}）；
 *  - updateRuleSafe / deleteRuleSafe（changed 语义：行存在=true / 不存在=false；
 *    id 非法={ok:false,error}；损坏行不受影响）。
 * 零真实 DB：database.js 四函数全部注入假件（依赖注入口径同 settingsService）。
 */
import { describe, it, expect, beforeEach } from 'vitest';
import {
  initRuleService,
  parseWecomUsers,
  serializeWecomUsers,
  listRules,
  addRuleSafe,
  updateRuleSafe,
  deleteRuleSafe,
  type ForwardRuleRow,
} from '../src/ruleService';

/* ---------------- 假件 ---------------- */

interface FakeDb {
  rows: ForwardRuleRow[];
  addCalls: ForwardRuleRow[];
  updateCalls: Array<{ id: number; row: ForwardRuleRow }>;
  deleteCalls: number[];
}

let fake: FakeDb;

function row(over: Partial<ForwardRuleRow> & { id: number }): ForwardRuleRow {
  return {
    device_serial: null,
    sender_number: '',
    wecom_agentid: '',
    wecom_secret: '',
    wecom_name: '',
    wecom_corpid: '',
    wecom_users: null,
    ...over,
  };
}

function wire() {
  fake = {
    rows: [
      row({ id: 1, device_serial: 'SERIAL_A', wecom_users: '["alice","bob"]' }),
      row({ id: 2, device_serial: null, wecom_users: 'not-json, legacy-comma' }),
      row({ id: 3, wecom_users: '[]' }),
      row({ id: 4, wecom_users: '{"a":1}' }),
      row({ id: 5, wecom_users: null }),
      row({ id: 6, wecom_users: '' }),
    ],
    addCalls: [],
    updateCalls: [],
    deleteCalls: [],
  };
  initRuleService({
    getRules: () => fake.rows.map((r) => ({ ...r })),
    addRule: (rule) => {
      fake.addCalls.push(rule);
      return 100 + fake.addCalls.length;
    },
    updateRule: (id, rule) => {
      fake.updateCalls.push({ id, row: rule });
      const at = fake.rows.findIndex((r) => r.id === id);
      if (at >= 0) fake.rows[at] = { ...rule, id };
    },
    deleteRule: (id) => {
      fake.deleteCalls.push(id);
      fake.rows = fake.rows.filter((r) => r.id !== id);
    },
  });
}

beforeEach(wire);

/* ---------------- 转换纯函数 ---------------- */

describe('parseWecomUsers（DB 存储态 → 视图态，绝不抛；C-3 逗号切分兜底）', () => {
  // C-3（James 授权覆写 ⑤a 口径）：兜底面=所有「string 但非 JSON 数组」输入，
  // 含 JSON.parse 成功但非数组者（注意裸手机号 "13800138000" 是合法 JSON number，
  // 走「非数组」分支而非 catch）。脏数据边角按新语义如实改钉。
  const TABLE: Array<[unknown, string[] | null, string]> = [
    ['["alice","bob"]', ['alice', 'bob'], '合法 JSON 数组'],
    ['[]', [], '空数组（显式清空收件人）'],
    ['["x", 42, null]', ['x', '42', 'null'], '元素逐个 String()'],
    ['null', ['null'], '"null"（合法 JSON 非标量数组）→ 按原文切分（C-3 改钉）'],
    ['{"a":1}', ['{"a":1}'], '合法 JSON 对象 → 按原文切分（脏数据边角，C-3 如实改钉）'],
    ['42', ['42'], '合法 JSON 数字标量 → ["42"]（C-3 改钉）'],
    ['"just-a-string"', ['"just-a-string"'], '合法 JSON 字符串标量 → 按原文（含引号）切分（C-3 改钉）'],
    ['not-json, legacy-comma', ['not-json', 'legacy-comma'], '历史逗号脏串（非法 JSON）→ 切分兜底（C-3 修复通道）'],
    ['13800138000', ['13800138000'], '单用户裸手机号脏串（合法 JSON number 分支）→ 保住转发收件人'],
    ['13800138000,13900139000', ['13800138000', '13900139000'], '多用户逗号脏串 → 两个收件人'],
    [' 138 , 139 ', ['138', '139'], '逗号串带空白 → trim 后两个'],
    ['138,,139', ['138', '139'], '连续逗号 → 滤空后两个'],
    ['', null, '空串 → null'],
    ['   ', null, '纯空白 → null'],
    [null, null, 'null → null'],
    [undefined, null, 'undefined → null'],
    [['a', 'b'], ['a', 'b'], '已是数组（防御性透传）'],
    [123, null, '非字符串非数组 → null'],
  ];

  it.each(TABLE)('%o → %o（%s）', (raw, expected) => {
    expect(parseWecomUsers(raw)).toEqual(expected);
  });
});

describe('serializeWecomUsers（视图态 → DB 存储态，写入唯一序列化口）', () => {
  const TABLE: Array<[string[] | null | undefined, string | null, string]> = [
    [['alice', 'bob'], '["alice","bob"]', '数组 → JSON 字符串'],
    [[], '[]', '空数组 → "[]"（存 JSON 空数组，非 null）'],
    [null, null, 'null → null（列存 NULL）'],
    [undefined, null, 'undefined → null'],
    [['x', 42 as unknown as string], '["x","42"]', '脏元素 String() 归一'],
  ];

  it.each(TABLE)('%o → %o（%s）', (list, expected) => {
    expect(serializeWecomUsers(list)).toBe(expected);
  });

  it('非数组入参 → undefined（由校验层拦下，不落库）', () => {
    expect(serializeWecomUsers('a,b' as unknown as string[])).toBeUndefined();
  });

  it('round-trip：serialize→parse 保序保值', () => {
    expect(parseWecomUsers(serializeWecomUsers(['a', 'b', 'c']))).toEqual(['a', 'b', 'c']);
  });
});

/* ---------------- listRules ---------------- */

describe('listRules（rule:list 实现体）', () => {
  it('rows 全量解析为视图态；total=rows.length', () => {
    const res = listRules();
    expect(res.total).toBe(6);
    expect(res.rows.map((r) => r.wecom_users)).toEqual([
      ['alice', 'bob'],
      ['not-json', 'legacy-comma'], // 历史逗号脏串 → 切分兜底（C-3：编辑保存不再清空收件人）
      [],
      ['{"a":1}'], // JSON 对象脏数据 → 按原文切分（C-3 改钉）
      null,
      null, // 空串 → null
    ]);
  });

  it('device_serial null 原样回（「全部设备」是渲染层显示逻辑）', () => {
    const res = listRules();
    expect(res.rows.find((r) => r.id === 2)!.device_serial).toBeNull();
    expect(res.rows.find((r) => r.id === 1)!.device_serial).toBe('SERIAL_A');
  });

  it('未接线时不炸穿渲染层？——接线后正常（防误删 init 路径的冒烟）', () => {
    expect(() => listRules()).not.toThrow();
  });
});

/* ---------------- addRuleSafe ---------------- */

describe('addRuleSafe（rule:add 实现体）', () => {
  it('合法数组入参 → {ok,id}；落库载荷 wecom_users 为 JSON 字符串', () => {
    const res = addRuleSafe({
      device_serial: 'SERIAL_B',
      sender_number: '10086',
      wecom_agentid: '1',
      wecom_secret: 's',
      wecom_name: 'n',
      wecom_corpid: 'c',
      wecom_users: ['alice', 'bob'],
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.id).toBe(101);
    expect(fake.addCalls[0].wecom_users).toBe('["alice","bob"]');
    expect(fake.addCalls[0].device_serial).toBe('SERIAL_B');
  });

  it('wecom_users null/缺省 → 落库 null；device_serial 缺省 → null', () => {
    const res = addRuleSafe({ sender_number: '10086' });
    expect(res.ok).toBe(true);
    expect(fake.addCalls[0].wecom_users).toBeNull();
    expect(fake.addCalls[0].device_serial).toBeNull();
    expect(fake.addCalls[0].sender_number).toBe('10086');
  });

  it('wecom_users 非数组（逗号串/对象）→ {ok:false,error}，零写入', () => {
    const res = addRuleSafe({ wecom_users: 'a,b' as unknown as string[] });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('wecom_users');
    expect(fake.addCalls).toHaveLength(0);
  });

  it('文本列非 string（数字）→ {ok:false,error} 指名违规键，零写入', () => {
    const res = addRuleSafe({ sender_number: 42 as unknown as string });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('sender_number');
    expect(fake.addCalls).toHaveLength(0);
  });

  it('入参非对象 → {ok:false,error}', () => {
    expect(addRuleSafe(null as never).ok).toBe(false);
    expect(addRuleSafe('x' as never).ok).toBe(false);
    expect(addRuleSafe([] as never).ok).toBe(false);
  });

  it('db 抛错 → {ok:false,error=message}（不向 IPC 抛 rejection）', () => {
    initRuleService({
      ...fakeDeps(),
      addRule: () => {
        throw new Error('SQLITE_BUSY');
      },
    });
    const res = addRuleSafe({ wecom_users: null });
    expect(res).toEqual({ ok: false, error: 'SQLITE_BUSY' });
  });
});

function fakeDeps() {
  return {
    getRules: () => fake.rows.map((r) => ({ ...r })),
    addRule: (_rule: ForwardRuleRow) => 1,
    updateRule: (_id: number, _row: ForwardRuleRow) => undefined,
    deleteRule: (_id: number) => undefined,
  };
}

/* ---------------- updateRuleSafe / deleteRuleSafe ---------------- */

describe('updateRuleSafe（rule:update 实现体，changed=目标行被命中）', () => {
  it('行存在 → {ok,changed:true}，落库为序列化后的 JSON 字符串', () => {
    const res = updateRuleSafe({ id: 2, wecom_users: ['carol'] });
    expect(res).toEqual({ ok: true, changed: true });
    expect(fake.updateCalls).toHaveLength(1);
    expect(fake.updateCalls[0].row.wecom_users).toBe('["carol"]');
    expect(fake.rows.find((r) => r.id === 2)!.wecom_users).toBe('["carol"]');
  });

  it('行不存在 → {ok:true,changed:false}，零 UPDATE', () => {
    const res = updateRuleSafe({ id: 999, wecom_users: ['x'] });
    expect(res).toEqual({ ok: true, changed: false });
    expect(fake.updateCalls).toHaveLength(0);
  });

  const BAD_IDS: Array<[unknown, string]> = [
    [0, '0'],
    [-1, '负数'],
    [1.5, '小数'],
    ['a', '非数字串'],
    [undefined, '缺省'],
    [null, 'null'],
  ];
  it.each(BAD_IDS)('id 非法（%s）→ {ok:false,error}，零写入', (id) => {
    const res = updateRuleSafe({ id: id as never, wecom_users: null });
    expect(res.ok).toBe(false);
    expect(fake.updateCalls).toHaveLength(0);
  });

  it('wecom_users 非数组 → {ok:false,error}，零 UPDATE', () => {
    const res = updateRuleSafe({ id: 1, wecom_users: 'dave' as unknown as string[] });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('wecom_users');
    expect(fake.updateCalls).toHaveLength(0);
  });
});

describe('deleteRuleSafe（rule:delete 实现体，changed=目标行被删除）', () => {
  it('行存在 → {ok,changed:true} 且行消失', () => {
    const res = deleteRuleSafe({ id: 3 });
    expect(res).toEqual({ ok: true, changed: true });
    expect(fake.deleteCalls).toEqual([3]);
    expect(fake.rows.find((r) => r.id === 3)).toBeUndefined();
  });

  it('行不存在 → {ok:true,changed:false}，零 DELETE', () => {
    const res = deleteRuleSafe({ id: 999 });
    expect(res).toEqual({ ok: true, changed: false });
    expect(fake.deleteCalls).toHaveLength(0);
  });

  it('id 非正整数 → {ok:false,error}', () => {
    expect(deleteRuleSafe({ id: 0 }).ok).toBe(false);
    expect(deleteRuleSafe({}).ok).toBe(false);
    expect(deleteRuleSafe(null).ok).toBe(false);
    expect(fake.deleteCalls).toHaveLength(0);
  });
});

/* ---------------- 不变量 5 防回归（写入不碰转发读链路的存储形态） ---------------- */

describe('转换收口后 DB 存储形态钉死（pusher JSON.parse 兜单串读路径零改的前提）', () => {
  it('add/update 落库永远是 string | null（绝不落数组对象）', () => {
    addRuleSafe({ wecom_users: ['a'] });
    updateRuleSafe({ id: 1, wecom_users: ['b', 'c'] });
    const stored = [...fake.addCalls, ...fake.updateCalls.map((u) => u.row)].map(
      (r) => r.wecom_users,
    );
    for (const v of stored) expect(v === null || typeof v === 'string').toBe(true);
  });
});
