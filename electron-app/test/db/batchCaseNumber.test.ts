/**
 * 卡⑧（2026-09-20）批内案号继承纯函数测试（任务书 裁决 A/B，交付 8-1）。
 * 零 IO、零 electron、零 DB、零网络——表驱动直测。
 *
 * 期望值全部为 normalizeCaseNumber 后的全角标准串。
 */
import { describe, it, expect } from 'vitest';
import {
  deriveBatchCaseInheritance,
  extractFileCaseNumber,
  extractSmsBodyCaseNumber,
  type BatchFileRef,
} from '../../src/db/batchCaseNumber';

const N1 = '（2026）云2504民初2495号';
const N2 = '（2026）京0105民初1号';
/** N1 的半角形态（正文侧应被归一识别） */
const N1_HALF = '(2026)云2504民初2495号';

const f = (name: string | null, originalUrl: string | null = null): BatchFileRef => ({
  name,
  filePath: name ? `C:\\downloads\\未识别案号\\${name}` : null,
  originalUrl,
});

describe('deriveBatchCaseInheritance（裁决 A 全表）', () => {
  const table: Array<{ name: string; files: BatchFileRef[]; sms: string; expect: Array<string | null> }> = [
    {
      name: '仅正文有案号：批内全部文件继承',
      files: [f('合议庭组成通知书.pdf'), f('送达地址确认书.pdf')],
      sms: `您的文书已送达：${N1}，请注意查收`,
      expect: [N1, N1],
    },
    {
      name: '仅同批文件有案号：带号文件走既有派生(null)，其余继承',
      files: [f(`${N1}-廉政监督卡.pdf`), f('虚假诉讼风险告知书.pdf')],
      sms: '电子送达文书已送达，请查收',
      expect: [null, N1],
    },
    {
      name: '正文与文件名案号一致：S 去重后仍唯一',
      files: [f(`${N1}-传票.pdf`), f('举证通知书.pdf')],
      sms: `【${N1}】文书送达`,
      expect: [null, N1],
    },
    {
      name: '两案号（正文一号、另一文件一号）：歧义不继承',
      files: [f(`${N2}-裁定书.pdf`), f('通知书.pdf'), f('笔录.pdf')],
      sms: `案件${N1}文书送达`,
      expect: [null, null, null],
    },
    {
      name: '程序化文书批（正文/文件名皆无号）：S=0 不继承',
      files: [f('防止干预司法“三个规定”告知书.pdf'), f('廉政监督卡.pdf'), f('虚假诉讼风险告知书.pdf')],
      sms: '相关法律文书已送达，详见附件',
      expect: [null, null, null],
    },
    {
      name: '半角归一：正文半角案号 → 继承值为全角标准串',
      files: [f('应诉通知书.pdf'), f('起诉状.pdf')],
      sms: `文书已送达：${N1_HALF}，请查收`, // 正文仅含半角括号案号串
      expect: [N1, N1],
    },
    {
      name: '空批：返回空数组（不抛错）',
      files: [],
      sms: `${N1} 有号也无文件`,
      expect: [],
    },
    {
      name: '文件名带案号的自身不继承（两文件同带唯一号 → 全 null）',
      files: [f(`${N1}-判决书.pdf`), f(`${N1}-传票.pdf`)],
      sms: '文书送达',
      expect: [null, null],
    },
  ];
  it.each(table)('$name', ({ files, sms, expect: exp }) => {
    expect(deriveBatchCaseInheritance(files, sms)).toEqual(exp);
  });

  it('filePath 不参与抽取（裁决 A：路径前缀案号=正文案号已含于 S）', () => {
    // 名字/URL 均无号，但落盘路径含案号（旧正文有号时下载的形态）→ 不因此判「自身有号」
    const file: BatchFileRef = { name: '告知书.pdf', filePath: `D:\\dl\\${N1}\\告知书.pdf`, originalUrl: '' };
    expect(extractFileCaseNumber(file)).toBe('');
    expect(deriveBatchCaseInheritance([file], '无号正文')).toEqual([null]);
  });

  it('URL 抽取兜底：名字无号、original_url 带号 → 该文件自身有号(null)', () => {
    const file = f('文书.pdf', `https://zxfw.court.gov.cn/x/${N1}/file.pdf`);
    expect(extractFileCaseNumber(file)).toBe(N1);
    expect(deriveBatchCaseInheritance([file, f('另一文书.pdf')], '无号')).toEqual([null, N1]);
  });
});

describe('抽取函数口径钉', () => {
  it('extractSmsBodyCaseNumber：无案号正文返回空（normalize 非空 ≠ 有案号）', () => {
    expect(extractSmsBodyCaseNumber('廉政监督卡随附送达')).toBe('');
    expect(extractSmsBodyCaseNumber('')).toBe('');
    expect(extractSmsBodyCaseNumber(null)).toBe('');
    expect(extractSmsBodyCaseNumber(`【${N1}】`)).toBe(N1);
    expect(extractSmsBodyCaseNumber(`案件：${N1_HALF} 已送达`)).toBe(N1);
  });
  it('extractFileCaseNumber：与 database.js:1512 同口径（extractCaseNumber 先行，半角文件名不产号）', () => {
    expect(extractFileCaseNumber(f(`${N1}-判决书.pdf`))).toBe(N1);
    expect(extractFileCaseNumber(f('判决书.pdf'))).toBe('');
    expect(extractFileCaseNumber(f(null, null))).toBe('');
    // 半角括号文件名：extractCaseNumber 全角正则不命中（与入库派生一致，交给回填/待办豁免兜底）
    expect(extractFileCaseNumber(f(`${N1_HALF}-判决书.pdf`))).toBe('');
  });
});
