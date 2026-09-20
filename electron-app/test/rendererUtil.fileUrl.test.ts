/**
 * T15c · rendererUtil/fileUrl（file:// URL 唯一出口）表驱动测试。
 * 重点：中文/空格/井号路径必须编码，盘符不能被整体编码。
 *
 * 语义钉（自原版逐字保留，含尾部 `\/+ → /` 折叠）：产物前缀是 **`file:/`（单斜杠）**。
 * 这不是笔误——callRecordings.toAudioUrl 的真机回放验证即此形态（Chromium 接受），
 * 收编不许顺手"修正"为三斜杠；若未来改前缀必须重新过真机试听回归。
 */
import { describe, expect, it } from 'vitest';
import { toFileUrl, toAudioUrl } from '../src/rendererUtil/fileUrl';

describe('rendererUtil/fileUrl · toFileUrl', () => {
  it('空值回空串', () => {
    expect(toFileUrl(null)).toBe('');
    expect(toFileUrl(undefined)).toBe('');
    expect(toFileUrl('')).toBe('');
  });

  it.each([
    // [输入, 期望输出]
    ['C:\\Users\\law\\doc.jpg', 'file:/C:/Users/law/doc.jpg'],
    ['D:/录音/通话 1.wav', 'file:/D:/%E5%BD%95%E9%9F%B3/%E9%80%9A%E8%AF%9D%201.wav'],
    ['D:\\案件 A\\#送达\\开庭通知.pdf', 'file:/D:/%E6%A1%88%E4%BB%B6%20A/%23%E9%80%81%E8%BE%BE/%E5%BC%80%E5%BA%AD%E9%80%9A%E7%9F%A5.pdf'],
    // 反斜杠统一 + 重复分隔折叠
    ['C:\\tmp\\\\a b.png', 'file:/C:/tmp/a%20b.png'],
    // POSIX 绝对路径（首段空串，折叠后同形态）
    ['/tmp/录音 x.wav', 'file:/tmp/%E5%BD%95%E9%9F%B3%20x.wav'],
  ])('Windows/POSIX 混合形态：%s', (input, expected) => {
    expect(toFileUrl(input)).toBe(expected);
  });

  it('盘符段不被整体编码（旧整串 encodeURIComponent 的反例）', () => {
    expect(toFileUrl('D:\\a.wav')).toBe('file:/D:/a.wav');
    expect(toFileUrl('D:\\a.wav')).not.toContain('D%3A');
  });

  it('toAudioUrl 是 toFileUrl 的别名（单一出处，无第二实现）', () => {
    expect(toAudioUrl).toBe(toFileUrl);
  });
});
