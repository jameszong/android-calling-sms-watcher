/**
 * 本机号码纯函数（法院签收回执卡，2026-12-01）表驱动测试。
 *
 * 口径来源：任务书 §3.2
 *  - normalizeOwnPhone：允许数字/开头 +/空格/横线/括号，3–20 位；其余拒绝；
 *  - ownPhoneLast4：归一后末 4 位；空/非法/不足 4 位 → null；
 *  - looksLikeMobile：归一后 ^1[3-9]\d{9}$（只用于 display_name 兜底）。
 *
 * 红线：任何 serial 形态（含字母、长度不符）必须被拒绝，绝不取 serial 末 4 位。
 */
import { describe, it, expect } from 'vitest';
import { normalizeOwnPhone, ownPhoneLast4, looksLikeMobile } from '../src/phoneNumber';

describe('normalizeOwnPhone（本机号码归一）', () => {
  const TABLE: Array<[unknown, string | null, string]> = [
    ['13800138000', '13800138000', '11 位手机号'],
    ['+86 138-0013-8000', '13800138000', '+86 + 空格/横线'],
    ['0086 138 0013 8000', '13800138000', '0086 前缀'],
    ['(010) 1234-5678', '01012345678', '座机带括号/横线'],
    ['+14155552671', '+14155552671', '他国国际号保留 +'],
    ['110', '110', '3 位短号形态合理即接受'],
    [' 13800138000 ', '13800138000', '首尾空白'],
    ['', null, '空串'],
    ['   ', null, '纯空白'],
    [null, null, 'null'],
    [undefined, null, 'undefined'],
    [13800138000, null, '非字符串'],
    ['abc', null, '带字母'],
    ['R5CN90784DH', null, '三星 serial'],
    ['1a80ac91', null, '小米 serial'],
    ['13800138000;', null, '带分号'],
    ['12', null, '太短（<3 位）'],
    ['123456789012345678901', null, '超长（>20 位）'],
    ['138 0013 8000 分机 8', null, '带文字'],
  ];

  it.each(TABLE)('%s → %s（%s）', (input, expected) => {
    expect(normalizeOwnPhone(input)).toBe(expected);
  });
});

describe('ownPhoneLast4（核验后 4 位，绝不取 serial 末 4 位）', () => {
  const TABLE: Array<[unknown, string | null, string]> = [
    ['13800138000', '8000', '11 位手机号'],
    ['+86 138-0013-8000', '8000', '+86 形态归一后取末 4'],
    ['0086 138 0013 8000', '8000', '0086 形态'],
    ['01012345678', '5678', '座机也取末 4'],
    ['15580082668', '2668', '三星 display_name 候选'],
    ['110', null, '不足 4 位 → null'],
    ['12', null, '非法短号'],
    ['', null, '空串'],
    ['   ', null, '纯空白'],
    [null, null, 'null'],
    [undefined, null, 'undefined'],
    ['R5CN90784DH', null, 'serial 拒绝（含字母）'],
    ['1a80ac91', null, 'serial 拒绝'],
    ['13800138000;', null, '非法字符拒绝'],
  ];

  it.each(TABLE)('%s → %s（%s）', (input, expected) => {
    expect(ownPhoneLast4(input)).toBe(expected);
  });
});

describe('looksLikeMobile（display_name 兜底闸）', () => {
  const TABLE: Array<[unknown, boolean, string]> = [
    ['13800138000', true, '11 位大陆手机号'],
    ['+86 138-0013-8000', true, '归一后合法'],
    ['0086 138 0013 8000', true, '0086 归一后合法'],
    ['15580082668', true, '三星 display_name 实际值'],
    ['12800138000', false, '第二位非 3-9'],
    ['01012345678', false, '座机不冒充手机'],
    ['110', false, '短号不是手机'],
    ['R5CN90784DH', false, 'serial'],
    ['1a80ac91', false, 'serial'],
    ['', false, '空串'],
    [null, false, 'null'],
    [undefined, false, 'undefined'],
    ['张三的手机', false, '设备名'],
    ['138001380001', false, '12 位不算手机'],
  ];

  it.each(TABLE)('%s → %s（%s）', (input, expected) => {
    expect(looksLikeMobile(input)).toBe(expected);
  });
});