import { describe, it, expect } from 'vitest';
import { generateCaseName, isTitleUnnamed } from '../src/caseNaming';

describe('generateCaseName', () => {
  const cases = [
    {
      name: '全知道：原告+被告+案由',
      plaintiff: '张三',
      defendant: '李四',
      cause: '服务合同纠纷',
      want: '张三诉李四服务合同纠纷',
    },
    {
      name: '案由已含"纠纷"后缀→不重复',
      plaintiff: '张三',
      defendant: '李四',
      cause: '合同纠纷',
      want: '张三诉李四合同纠纷',
    },
    {
      name: '案由只有类型词（无纠纷后缀）',
      plaintiff: '张三',
      defendant: '李四',
      cause: '侵权责任',
      want: '张三诉李四侵权责任纠纷',
    },
    {
      name: '有原告有被告无案由',
      plaintiff: '张三',
      defendant: '李四',
      cause: null,
      want: '张三诉李四纠纷',
    },
    {
      name: '有原告有被告案由为空串',
      plaintiff: '张三',
      defendant: '李四',
      cause: '',
      want: '张三诉李四纠纷',
    },
    {
      name: '只有原告无被告→null',
      plaintiff: '张三',
      defendant: null,
      cause: '合同纠纷',
      want: null,
    },
    {
      name: '只有被告无原告→null',
      plaintiff: null,
      defendant: '李四',
      cause: '合同纠纷',
      want: null,
    },
    {
      name: '都没有→null',
      plaintiff: null,
      defendant: null,
      cause: '合同纠纷',
      want: null,
    },
    {
      name: '原告空串→null',
      plaintiff: '',
      defendant: '李四',
      cause: null,
      want: null,
    },
  ];
  for (const c of cases) {
    it(c.name, () => {
      expect(generateCaseName(c.plaintiff, c.defendant, c.cause)).toBe(c.want);
    });
  }
});

describe('isTitleUnnamed', () => {
  it('null → true', () => {
    expect(isTitleUnnamed(null)).toBe(true);
  });
  it('undefined → true', () => {
    expect(isTitleUnnamed(undefined)).toBe(true);
  });
  it('空串 → true', () => {
    expect(isTitleUnnamed('')).toBe(true);
  });
  it('"未命名案件" → true', () => {
    expect(isTitleUnnamed('未命名案件')).toBe(true);
  });
  it('" 未命名案件 " → true（去空白）', () => {
    expect(isTitleUnnamed('  未命名案件  ')).toBe(true);
  });
  it('"张三诉李四纠纷" → false', () => {
    expect(isTitleUnnamed('张三诉李四纠纷')).toBe(false);
  });
  it('"我的案件" → false', () => {
    expect(isTitleUnnamed('我的案件')).toBe(false);
  });
});
