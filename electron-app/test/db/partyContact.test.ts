/**
 * T18/M1 证件号/号码归一与公用号判定表驱动测试（任务书 §4 矩阵）。零 IO。
 */
import { describe, it, expect } from 'vitest';
import {
  idLast4,
  isServiceNumber,
  normalizeIdNumber,
  normalizePhoneNumber,
  numberRawVariants,
} from '../../src/db/partyContact';

describe('normalizeIdNumber（PRD §2.3 D1）', () => {
  it.each([
    // 身份证 18 位
    ['530111199001011234', '530111199001011234'],
    // 末位小写 x → 大写
    ['53011119900101123x', '53011119900101123X'],
    // 全角 X + 混入空格
    ['530111 19900101 123Ｘ', '53011119900101123X'],
    // 统一社会信用代码（GB32100 字符集：无 I/O/Z/S/V/Q）
    ['91530100MA6K3XYW1B', '91530100MA6K3XYW1B'],
    [' 91530100ma6k3xyw1b ', '91530100MA6K3XYW1B'],
  ])('合法：%s → %s', (raw, want) => {
    expect(normalizeIdNumber(raw)).toBe(want);
  });
  it.each([
    ['530111900101123'], // 15 位一代身份证 → 不认
    ['5301111990010112'], // 16 位
    ['5301111990010112345'], // 19 位
    ['53011119900101123I'], // 任何字符集外的字母（I 不在 USCC 表内）
    ['91530100MA6K3OYZ1B'], // USCC 字符集含 O → 不认
    [''], // 空串
    ['x'], // 无意义
    ['   '], // 全空白
    [null], // 空输入
    [undefined],
  ] as Array<[string | null | undefined]>)('非法 → null 不抛：%s', (raw) => {
    expect(normalizeIdNumber(raw)).toBeNull();
  });
});

/* ===== A2（2026-12-01 v2 §3.3）：证件号后 4 位（法院 checkSdryxx 的 zjhm 兜底） ===== */

describe('idLast4（证件号归一后末 4 位；字母允许，不走手机号口径）', () => {
  it.each([
    // 身份证 18 位：取末 4 位（含 X）
    ['530111199001011234', '1234'],
    ['53011119900101123X', '123X'],
    ['53011119900101123x', '123X'],
    // 统一社会信用代码：末 4 位可含字母（生产 party.id=1 尾 4U2Q）
    ['91310000MA1FL04U2Q', '4U2Q'],
    ['91310000ma1fl04u2q', '4U2Q'],
    // 全角/空白混输 → 归一后取末 4 位
    ['９１３１００００ＭＡ１ＦＬ０４Ｕ２Ｑ', '4U2Q'],
    [' 530111 19900101 1234 ', '1234'],
  ])('合法：%s → %s', (raw, want) => {
    expect(idLast4(raw)).toBe(want);
  });

  it.each([
    [null],
    [undefined],
    [''],
    ['   '],
    ['123'], // 不足 4 位（也不是合法 18 位证件号）
    ['5301111990010112'], // 16 位
    ['13800138000'], // 11 位手机号：绝不因是号码而取后 4 位
    ['not-an-id-number'],
  ] as Array<[string | null | undefined]>)('非法 → null 不抛：%s', (raw) => {
    expect(idLast4(raw)).toBeNull();
  });
});

describe('normalizePhoneNumber（PRD §2.4）', () => {
  it.each([
    // 手机号：去国家码与前导 0
    ['+8613800138000', '13800138000'],
    ['+86 138 0013 8000', '13800138000'],
    ['008613800138000', '13800138000'],
    ['13800138000', '13800138000'],
    ['013800138000', '13800138000'],
    // 固话保留区号（含前导 0）
    ['010-12345678', '01012345678'],
    ['(0871) 6318 8888', '087163188888'],
    ['+86 871 6318 8888', '87163188888'], // +86 剥离后按裸号原样（无区号 0 信息，不臆造）
    // 服务端口串原样清洗
    ['106900010681234', '106900010681234'],
    // 国际号保留 + 前缀
    ['+85212345678', '+85212345678'],
    // 空值
    ['', ''],
    [null, ''],
    [undefined, ''],
  ] as Array<[string | null | undefined, string]>)('%s → %s', (raw, want) => {
    expect(normalizePhoneNumber(raw)).toBe(want);
  });
});

describe('numberRawVariants（任务书 §4 comms 口径：三形态钉死 主/+86/0086，comms 预筛与 contact 查询共用）', () => {
  it.each([
    // 归一入参 → [主形态, +86形态, 0086形态]，顺序与内容不得漂移
    ['13800000000', ['13800000000', '+8613800000000', '008613800000000']],
    ['01012345678', ['01012345678', '+8601012345678', '008601012345678']],
  ] as Array<[string, string[]]>)('%s → %j', (raw, want) => {
    expect(numberRawVariants(raw)).toEqual(want);
  });
  it.each([[''], ['   '], [null], [undefined]] as Array<[string | null | undefined]>)(
    '空/空白入参 → 空数组：%s',
    (raw) => {
      expect(numberRawVariants(raw)).toEqual([]);
    },
  );
});

describe('isServiceNumber（PRD §2.4：端口与公用号不绑当事人）', () => {
  it.each([
    ['10681234567890', true],
    ['10690001234567', true],
    ['12368', true],
    ['123681234', true],
    ['+8613800138000', false],
    ['01012345678', false],
    ['', false],
    [null, false],
  ] as Array<[string | null | undefined, boolean]>)('%s → %s', (raw, want) => {
    expect(isServiceNumber(raw)).toBe(want);
  });
  it('法院总机清单由调用方注入（本模块不内置主数据）', () => {
    expect(isServiceNumber('0871-6318-8888')).toBe(false);
    expect(isServiceNumber('(0871) 6318 8888', ['087163188888'])).toBe(true);
  });
});
