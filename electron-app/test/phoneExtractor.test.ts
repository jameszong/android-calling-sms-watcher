/**
 * D14-3：法院电话提取纯函数测试。
 *
 * 覆盖：座机正则匹配（含边界形态）/ 原文去重保插入序 / 部门纯映射 /
 * 置信度定值 / 空输入与非法输入不抛 / 归一化转发单一出处。
 *
 * 零 IO、零 DB、零网络（纯函数表驱动）。
 */
import { describe, it, expect } from 'vitest';
import {
  extractCourtPhonesFromText,
  inferDepartment,
  normalizePhone,
  REGEX_PHONE_CONFIDENCE,
} from '../src/phoneExtractor';
import { normalizePhoneNumber } from '../src/db/partyContact';

describe('extractCourtPhonesFromText · 正则提取', () => {
  it('应提取座机格式号码并带部门与置信度', () => {
    const text = '法院电话：010-12345678，请联系立案庭。';
    expect(extractCourtPhonesFromText(text, 'acceptance')).toEqual([
      { phoneNumber: '010-12345678', department: '立案庭', confidence: 0.7 },
    ]);
  });

  it('置信度常量与结果一致（口径单点）', () => {
    const [hit] = extractCourtPhonesFromText('010-12345678', null);
    expect(hit.confidence).toBe(REGEX_PHONE_CONFIDENCE);
    expect(REGEX_PHONE_CONFIDENCE).toBe(0.7);
  });

  it('应去重且保持文档中首次出现顺序', () => {
    const text = '电话：010-12345678、0871-1234567。再次联系：010-12345678。';
    const result = extractCourtPhonesFromText(text, null);
    expect(result.map((r) => r.phoneNumber)).toEqual(['010-12345678', '0871-1234567']);
  });

  it('3 位与 4 位区号、7 位与 8 位本地号四种组合均可匹配', () => {
    const text = '010-12345678 / 010-1234567 / 0871-12345678 / 0871-1234567';
    expect(extractCourtPhonesFromText(text, null).map((r) => r.phoneNumber)).toEqual([
      '010-12345678',
      '010-1234567',
      '0871-12345678',
      '0871-1234567',
    ]);
  });

  it('非座机形态不提取（手机号、无区号、无连字符、本地号长度不合）', () => {
    const text = [
      '13800138000', // 手机号
      '12345678', // 无区号
      '01012345678', // 无连字符
      '010-1234', // 本地号过短
      '010-123456', // 本地号 6 位（不足 7）
    ].join('\n');
    expect(extractCourtPhonesFromText(text, null)).toEqual([]);
  });

  it('4 位区号形态（如 0100-…）按 0\\d{2,3} 口径视为合法座机', () => {
    // 0\d{2,3} 贪婪吃掉 4 位区号；0871 同属 4 位，二者不可区分，故一律接受。
    expect(extractCourtPhonesFromText('0100-12345678', null).map((r) => r.phoneNumber)).toEqual([
      '0100-12345678',
    ]);
  });

  it('数字边界：超长本地号不被截断成合法号（规格修正回归）', () => {
    // 裸正则 /0\d{2,3}-\d{7,8}/ 会从 "010-123456789" 截出 "010-12345678" 当合法号入库。
    expect(extractCourtPhonesFromText('010-123456789', null)).toEqual([]);
  });

  it('数字边界：长数字串内嵌片段不被误提（规格修正回归）', () => {
    // 裸正则会从 "1010-12345678" 第 2 位起匹配出 "010-12345678"。
    expect(extractCourtPhonesFromText('1010-12345678', null)).toEqual([]);
  });

  it('夹在中文/标点中仍能提取（无边界断言的实际行为）', () => {
    const text = '（联系电话010-12345678；传真010-87654321）';
    expect(extractCourtPhonesFromText(text, null).map((r) => r.phoneNumber)).toEqual([
      '010-12345678',
      '010-87654321',
    ]);
  });
});

describe('extractCourtPhonesFromText · 部门推断', () => {
  it.each([
    ['acceptance', '立案庭'],
    ['summons', '审判庭'],
    ['fee_notice', '财务室'],
  ])('%s → %s', (docType, expected) => {
    const [hit] = extractCourtPhonesFromText('0871-1234567', docType);
    expect(hit.department).toBe(expected);
  });

  it('无映射的文书类型/未知字符串 → department 为 null（不猜）', () => {
    for (const docType of [null, undefined, 'judgment', 'not_a_doc_type', '']) {
      const [hit] = extractCourtPhonesFromText('0871-1234567', docType);
      expect(hit.department).toBeNull();
    }
  });

  it('同文书中多个号码共享同一部门（按文书类型推断的固有精度上限）', () => {
    const text = '总机 010-12345678，财务室 010-87654321';
    const result = extractCourtPhonesFromText(text, 'fee_notice');
    expect(result).toHaveLength(2);
    expect(result.map((r) => r.department)).toEqual(['财务室', '财务室']);
  });
});

describe('extractCourtPhonesFromText · 空输入与异常输入', () => {
  it('空文本 → 空数组', () => {
    expect(extractCourtPhonesFromText('', null)).toEqual([]);
  });

  it('null/undefined 文本 → 空数组（不抛）', () => {
    expect(extractCourtPhonesFromText(null, null)).toEqual([]);
    expect(extractCourtPhonesFromText(undefined, 'summons')).toEqual([]);
  });

  it('无号码的长文本 → 空数组', () => {
    expect(extractCourtPhonesFromText('本院定于二〇二六年十一月一日开庭审理。', 'summons')).toEqual([]);
  });
});

describe('inferDepartment · 纯映射', () => {
  it('三张已知映射', () => {
    expect(inferDepartment('acceptance')).toBe('立案庭');
    expect(inferDepartment('summons')).toBe('审判庭');
    expect(inferDepartment('fee_notice')).toBe('财务室');
  });

  it('null/undefined/未知 → null', () => {
    expect(inferDepartment(null)).toBeNull();
    expect(inferDepartment(undefined)).toBeNull();
    expect(inferDepartment('judgment')).toBeNull();
  });
});

describe('normalizePhone · 转发 partyContact 单一出处', () => {
  it('与 normalizePhoneNumber 输出逐例相等（同号同串，无第二套清洗）', () => {
    for (const raw of ['010-12345678', '+86 010 12345678', '0871-1234567', '０１０-１２３４５６７８', '', 'abc']) {
      expect(normalizePhone(raw)).toBe(normalizePhoneNumber(raw));
    }
  });

  it('座机保留区号前导 0、剥离连字符（court_numbers 落库口径）', () => {
    expect(normalizePhone('010-12345678')).toBe('01012345678');
    expect(normalizePhone('0871-1234567')).toBe('08711234567');
  });

  it('null/undefined → 空串（不抛）', () => {
    expect(normalizePhone(null)).toBe('');
    expect(normalizePhone(undefined)).toBe('');
  });
});
