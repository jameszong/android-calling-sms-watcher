/**
 * 「立即同步全部开庭到企微」结果 toast 文案唯一出口（⑤b，K 裁决通道）。
 *
 * 两个按钮共用同一动作：开庭日历顶栏「同步到企业微信」与设置页通知仓
 * 「立即同步全部开庭到企微」——三态口径若两处各写一遍即违反「一件事只允许
 * 一个出处」（CLAUDE.md 第 4 节）。本模块零依赖纯函数、可单测
 * （test/rendererUtil.hearingPushDisplay.test.ts）；ElMessage 调用在组件层。
 *
 * 三态语义逐字承接迁移前 App.vue pushAllHearings（旧通道 envelope
 * {success,succeeded,failed,message} → 新 hearing:pushNow envelope
 * {ok,pushed,total?,failed?,error?} 的映射在主进程 pushNowEnvelope）：
 *  1. 全部成功 → success「全部推送成功（N 条）」；
 *  2. 部分失败（有 total/failed 计数）→ warning「推送完成：成功 X 条，失败 Y 条」；
 *  3. 一次性拦截（配置缺失等，主进程 message 已并入 error）→ warning(error)，
 *     如实告知，不弹误导性的计数汇总。
 */

/** hearing:pushNow 信封最小面（与 types.d.ts settingsForms.pushNow 返回一致） */
export interface PushNowEnvelope {
  ok: boolean;
  pushed: number;
  error?: string;
  total?: number;
  failed?: number;
}

export interface PushNowOutcome {
  type: 'success' | 'warning';
  message: string;
}

export function pushNowOutcome(r: PushNowEnvelope): PushNowOutcome {
  if (r.ok) return { type: 'success', message: `全部推送成功（${r.pushed} 条）` };
  if (r.total && r.failed != null) {
    return { type: 'warning', message: `推送完成：成功 ${r.pushed} 条，失败 ${r.failed} 条` };
  }
  return { type: 'warning', message: r.error || '推送失败' };
}
