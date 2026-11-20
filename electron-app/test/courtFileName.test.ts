/**
 * courtFileName 纯函数表驱动测试（2026-11-20 同名覆盖修复卡）。
 *
 * 红测试先行：assignCourtFileNames（同批消歧）与 ensureUniqueFilePath（写盘
 * 防覆盖）的契约钉。口径见 docs/开发任务书-法院文书文件名覆盖修复-2026-11-20.md §1.1：
 *   - 同名组按 API 顺序追加 _1/_2…；唯一名保持原名；绝不生成 _0；
 *   - ensureUniqueFilePath 目标已存在 → _2/_3…（不覆盖）。
 */
import { describe, it, expect } from 'vitest';
import { assignCourtFileNames, ensureUniqueFilePath } from '../src/courtFileName';

describe('assignCourtFileNames：同批文书名消歧（纯函数）', () => {
  it('唯一名保持原名主体，仅补 .pdf', () => {
    expect(assignCourtFileNames([{ name: '传票' }])).toEqual(['传票.pdf']);
    expect(assignCourtFileNames([{ name: '执行通知书.pdf' }])).toEqual(['执行通知书.pdf']);
  });

  it('同名组按 API 顺序追加 _1/_2，且不产出 _0', () => {
    const names = assignCourtFileNames([
      { name: '执行异议申请书' },
      { name: '执行异议申请书' },
      { name: '还款计划' },
    ]);
    expect(names).toEqual(['执行异议申请书_1.pdf', '执行异议申请书_2.pdf', '还款计划.pdf']);
    for (const n of names) expect(n).not.toMatch(/_0\.pdf$/);
  });

  it('同名 3 项 → _1/_2/_3', () => {
    expect(assignCourtFileNames([{ name: 'a' }, { name: 'a' }, { name: 'a' }])).toEqual([
      'a_1.pdf',
      'a_2.pdf',
      'a_3.pdf',
    ]);
  });

  it('大小写扩展名重复也先剥再补（.PDF 不叠出 .PDF.pdf）', () => {
    expect(assignCourtFileNames([{ name: '传票.PDF' }])).toEqual(['传票.pdf']);
    expect(assignCourtFileNames([{ name: 'a.pdf' }, { name: 'a.PDF' }])).toEqual([
      'a_1.pdf',
      'a_2.pdf',
    ]);
  });

  it('Windows 非法字符清洗（与下载口径一致：非法字符 → _）', () => {
    expect(assignCourtFileNames([{ name: '传票:第1页' }])).toEqual(['传票_第1页.pdf']);
    expect(assignCourtFileNames([{ name: 'a/b\\c' }])).toEqual(['a_b_c.pdf']);
  });

  it('wsbh 字段透传接受（不影响命名）', () => {
    expect(
      assignCourtFileNames([
        { name: '执行异议申请书', wsbh: 'WSBH-1' },
        { name: '执行异议申请书', wsbh: 'WSBH-2' },
      ]),
    ).toEqual(['执行异议申请书_1.pdf', '执行异议申请书_2.pdf']);
  });
});

describe('ensureUniqueFilePath：写盘防覆盖（exists 谓词注入，纯函数）', () => {
  const DIR = 'D:\\法院文书\\案号\\07-执行文书';
  it('目标不存在 → 原路径', () => {
    const p = ensureUniqueFilePath(DIR, '传票.pdf', () => false);
    expect(p).toBe('D:\\法院文书\\案号\\07-执行文书\\传票.pdf');
  });

  it('目标已存在 → _2（绝不覆盖）', () => {
    const p = ensureUniqueFilePath(DIR, '传票.pdf', (cand) => cand.endsWith('传票.pdf'));
    expect(p).toBe('D:\\法院文书\\案号\\07-执行文书\\传票_2.pdf');
  });

  it('_2 也占用 → _3', () => {
    const taken = new Set(['传票.pdf', '传票_2.pdf']);
    const p = ensureUniqueFilePath(DIR, '传票.pdf', (cand) => taken.has(cand.slice(cand.lastIndexOf('\\') + 1)));
    expect(p).toBe('D:\\法院文书\\案号\\07-执行文书\\传票_3.pdf');
  });
});
