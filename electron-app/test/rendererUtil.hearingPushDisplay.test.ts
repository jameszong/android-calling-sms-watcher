/**
 * ⑤b 新增：rendererUtil/hearingPushDisplay —— 「立即同步全部开庭到企微」
 * 三态 toast 文案唯一出口（日历按钮与设置仓按钮共享，K 裁决通道）。
 * 表驱动钉死：全成功 success / 部分失败 warning 计数 / 一次性拦截 warning(error)
 * （无计数不误导）/ error 缺失兜底「推送失败」。零依赖纯函数。
 */
import { describe, it, expect } from 'vitest';
import { pushNowOutcome } from '../src/rendererUtil/hearingPushDisplay';

describe('pushNowOutcome（⑤b）', () => {
  const cases: Array<{ name: string; r: Parameters<typeof pushNowOutcome>[0]; want: { type: 'success' | 'warning'; message: string } }> = [
    {
      name: '全部成功 → success 计数',
      r: { ok: true, pushed: 5 },
      want: { type: 'success', message: '全部推送成功（5 条）' },
    },
    {
      name: '全成功但 0 条仍算成功（无排期）',
      r: { ok: true, pushed: 0 },
      want: { type: 'success', message: '全部推送成功（0 条）' },
    },
    {
      name: '部分失败（带 total/failed 计数）→ warning 双计数',
      r: { ok: false, pushed: 3, error: '部分失败', total: 5, failed: 2 },
      want: { type: 'warning', message: '推送完成：成功 3 条，失败 2 条' },
    },
    {
      name: '一次性拦截（配置缺失，无计数）→ warning 如实转述 error',
      r: { ok: false, pushed: 0, error: '未配置企业微信 webhook，已跳过推送' },
      want: { type: 'warning', message: '未配置企业微信 webhook，已跳过推送' },
    },
    {
      name: '拦截且 error 缺失 → 兜底「推送失败」',
      r: { ok: false, pushed: 0 },
      want: { type: 'warning', message: '推送失败' },
    },
    {
      name: 'failed=0 但 ok=false（有 total）→ 计数态优先于兜底',
      r: { ok: false, pushed: 2, total: 2, failed: 0 },
      want: { type: 'warning', message: '推送完成：成功 2 条，失败 0 条' },
    },
  ];
  for (const c of cases) {
    it(c.name, () => {
      expect(pushNowOutcome(c.r)).toEqual(c.want);
    });
  }
});
