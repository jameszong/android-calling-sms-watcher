import { describe, it, expect } from 'vitest';
import {
  extractPartiesFromSms,
  extractPartiesFromDocument,
  extractPartiesFromText,
} from '../src/partyExtractor';

/* ======================== extractPartiesFromText ======================== */

describe('extractPartiesFromText：标签+冒号格式', () => {
  const cases = [
    {
      name: '标准格式：原告：XXX，被告：XXX',
      text: '原告：张三，被告：李四，本案现已审理终结。',
      want: { plaintiff: '张三', defendant: '李四' },
    },
    {
      name: '英文冒号兼容',
      text: '原告: 王五, 被告: 赵六',
      want: { plaintiff: '王五', defendant: '赵六' },
    },
    {
      name: '换行分隔',
      text: '原告：张三\n被告：李四\n案由：合同纠纷',
      want: { plaintiff: '张三', defendant: '李四' },
    },
    {
      name: '多人取第一个（顿号）',
      text: '原告：张三、张四，被告：李四',
      want: { plaintiff: '张三', defendant: '李四' },
    },
    {
      name: '多人取第一个（逗号）',
      text: '原告：张三，张四，被告：李四',
      want: { plaintiff: '张三', defendant: '李四' },
    },
    {
      name: '上诉人/被上诉人',
      text: '上诉人：王五\n被上诉人：赵六',
      want: { plaintiff: '王五', defendant: '赵六' },
    },
    {
      name: '申请人/被申请人',
      text: '申请人：张三\n被申请人：李四',
      want: { plaintiff: '张三', defendant: '李四' },
    },
  ];
  for (const c of cases) {
    it(c.name, () => {
      expect(extractPartiesFromText(c.text)).toEqual(c.want);
    });
  }
});

describe('extractPartiesFromText：XXX诉XXX格式', () => {
  const cases = [
    {
      name: '标准"诉"格式',
      text: '张三诉李四服务合同纠纷一案',
      want: { plaintiff: '张三', defendant: '李四' },
    },
    {
      name: '"诉"格式带纠纷',
      text: '关于张三诉李四合同纠纷一案的通知',
      want: { plaintiff: '张三', defendant: '李四' },
    },
    {
      name: '"诉"格式不带纠纷后缀',
      text: '张三诉李四一案',
      want: { plaintiff: '张三', defendant: '李四' },
    },
    {
      name: '只有原告无被告',
      text: '原告：张三',
      want: { plaintiff: '张三', defendant: null },
    },
    {
      name: '只有被告无原告',
      text: '被告：李四',
      want: { plaintiff: null, defendant: '李四' },
    },
  ];
  for (const c of cases) {
    it(c.name, () => {
      expect(extractPartiesFromText(c.text)).toEqual(c.want);
    });
  }
});

describe('extractPartiesFromText：无匹配 / 空', () => {
  it('空字符串', () => {
    expect(extractPartiesFromText('')).toEqual({ plaintiff: null, defendant: null });
  });
  it('无关内容', () => {
    expect(extractPartiesFromText('今天天气真好')).toEqual({ plaintiff: null, defendant: null });
  });
  it('null-like', () => {
    expect(extractPartiesFromText(null as unknown as string)).toEqual({ plaintiff: null, defendant: null });
  });
});

/* ======================== extractPartiesFromSms ======================== */

describe('extractPartiesFromSms', () => {
  it('法院通知短信', () => {
    const sms = '【北京朝阳法院】张三诉李四服务合同纠纷一案，案号（2026）京0105民初1234号，请及时应诉。';
    expect(extractPartiesFromSms(sms)).toEqual({ plaintiff: '张三', defendant: '李四' });
  });
  it('标签格式短信', () => {
    const sms = '原告：王五，被告：赵六，案号（2026）沪0115民初5678号。';
    expect(extractPartiesFromSms(sms)).toEqual({ plaintiff: '王五', defendant: '赵六' });
  });
});

/* ======================== extractPartiesFromDocument ======================== */

describe('extractPartiesFromDocument', () => {
  it('文件名含"诉"格式', () => {
    const result = extractPartiesFromDocument('', '张三诉李四民事起诉状.pdf');
    expect(result).toEqual({ plaintiff: '张三', defendant: '李四' });
  });
  it('文件名+内容互补', () => {
    const result = extractPartiesFromDocument('被告：李四，男，汉族', '民事起诉状.pdf');
    expect(result).toEqual({ plaintiff: null, defendant: '李四' });
  });
  it('文件名优先', () => {
    const result = extractPartiesFromDocument('原告：王五', '张三诉李四起诉状.pdf');
    expect(result.plaintiff).toBe('张三'); // 文件名优先
    expect(result.defendant).toBe('李四');
  });
  it('无文件名', () => {
    const result = extractPartiesFromDocument('原告：张三，被告：李四');
    expect(result).toEqual({ plaintiff: '张三', defendant: '李四' });
  });
  it('"诉讼"不应被误拆为"X诉Y"（D12 修复：交费通知书误匹配）', () => {
    // 文件名含"诉讼费用"，"诉"是"诉讼"的一部分，不是"X诉Y"动作
    const result = extractPartiesFromDocument('', '交纳诉讼费用通知书.pdf');
    expect(result).toEqual({ plaintiff: null, defendant: null });
  });
  it('"诉讼"在正文中也不应误匹配', () => {
    const result = extractPartiesFromDocument('本案诉讼费用由被告承担');
    expect(result).toEqual({ plaintiff: null, defendant: null });
  });
});
