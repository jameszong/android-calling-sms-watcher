/**
 * 收尾卡 §2-D：传票 AI 提取管线结果 → toast 文案唯一出口（零依赖纯函数）。
 * 断言逐字钉迁移前 App.vue :679-711 / :762 / :764 的提示文案（Jerry diff 取证项），
 * 半角/全角冒号、破折号两侧空格、兜底「未知错误」均为契约的一部分。
 */
import { describe, it, expect } from 'vitest';
import {
  describeExtractOutcome,
  describePushOutcome,
  type AiExtractOutcome,
} from '../src/rendererUtil/hearingExtractDisplay';

describe('describePushOutcome（推送企微两串唯一出处，App :684-688/:761-765 逐字）', () => {
  it('成功 → success「已同步到企业微信」', () => {
    expect(describePushOutcome({ success: true })).toEqual([
      { type: 'success', message: '已同步到企业微信' },
    ]);
  });

  it('失败带 message → warning「推送企业微信失败：」+message', () => {
    expect(describePushOutcome({ success: false, message: 'webhook 未配置' })).toEqual([
      { type: 'warning', message: '推送企业微信失败：webhook 未配置' },
    ]);
  });

  it('失败无 message → 兜底「未知错误」', () => {
    expect(describePushOutcome({ success: false })).toEqual([
      { type: 'warning', message: '推送企业微信失败：未知错误' },
    ]);
    expect(describePushOutcome({ success: false, message: '' })).toEqual([
      { type: 'warning', message: '推送企业微信失败：未知错误' },
    ]);
  });
});

describe('describeExtractOutcome（五 outcome 映射，App :679-711 逐字）', () => {
  const pushOk = { success: true };
  const pushBad = { success: false, message: 'boom' };

  const cases: Array<{ name: string; outcome: AiExtractOutcome; want: Array<{ type: 'success' | 'warning' | 'error'; message: string }> }> = [
    {
      name: 'auto-save-failed 带因',
      outcome: { step: 'auto-save-failed', error: 'db down' },
      want: [{ type: 'error', message: '自动保存开庭失败：db down' }],
    },
    {
      name: 'auto-save-failed 空因兜底未知错误',
      outcome: { step: 'auto-save-failed', error: '' },
      want: [{ type: 'error', message: '自动保存开庭失败：未知错误' }],
    },
    {
      name: 'auto-saved + 推送成功（两 toast，半角冒号 + 空格包裹的 —）',
      outcome: { step: 'auto-saved', courtName: '宣威市人民法院', hearingTime: '2026-09-19 09:00:00', push: pushOk },
      want: [
        { type: 'success', message: '已自动创建开庭: 宣威市人民法院 — 2026-09-19 09:00:00' },
        { type: 'success', message: '已同步到企业微信' },
      ],
    },
    {
      name: 'auto-saved + 推送失败（成功 toast 后跟 warning，推送不吞创建结果）',
      outcome: { step: 'auto-saved', courtName: 'A院', hearingTime: '2026-10-01 08:30:00', push: pushBad },
      want: [
        { type: 'success', message: '已自动创建开庭: A院 — 2026-10-01 08:30:00' },
        { type: 'warning', message: '推送企业微信失败：boom' },
      ],
    },
    {
      name: 'needs-manual',
      outcome: { step: 'needs-manual' },
      want: [{ type: 'warning', message: '部分信息未能识别，请手动补全' }],
    },
    {
      name: 'extract-failed 带因（warning 文案域）',
      outcome: { step: 'extract-failed', error: '未配置 AI key' },
      want: [{ type: 'warning', message: '未配置 AI key' }],
    },
    {
      name: 'extract-failed 空因兜底',
      outcome: { step: 'extract-failed', error: '' },
      want: [{ type: 'warning', message: 'AI 提取失败，请手动填写' }],
    },
    {
      name: 'extract-error（error 文案域）',
      outcome: { step: 'extract-error', error: 'TypeError: x' },
      want: [{ type: 'error', message: 'AI 提取出错: TypeError: x' }],
    },
    {
      name: 'extract-error 空因兜底未知错误',
      outcome: { step: 'extract-error', error: '' },
      want: [{ type: 'error', message: 'AI 提取出错: 未知错误' }],
    },
  ];

  for (const c of cases) {
    it(c.name, () => {
      expect(describeExtractOutcome(c.outcome)).toEqual(c.want);
    });
  }
});
