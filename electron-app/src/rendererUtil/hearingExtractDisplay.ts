/**
 * 传票 AI 提取管线结果 → toast 文案唯一出口（收尾卡，任务书 §2-D）。
 *
 * store（stores/hearings aiExtractAndFill / submitHearing）零 ElMessage，
 * 只返回结构化结果；本模块把结果映射成 ElMessage 调用清单（type + message），
 * 调用点在 UI 层（日历页按钮路径 / App 事件路径），两串共用同一出处：
 * 「已同步到企业微信」/「推送企业微信失败：」。
 *
 * 文案**逐字**钉自迁移前 App.vue :679-711 / :762 / :764（Jerry diff 取证项）；
 * 零依赖纯函数、可单测（test/rendererUtil.hearingExtractDisplay.test.ts）。
 */

/** AI 管线单次结果（任务书 §4.3 形状钉死；needs-manual/extract-failed 时 store 已填表单并开对话框） */
export type AiExtractOutcome =
  | {
      step: 'auto-saved';
      courtName: string;
      hearingTime: string;
      push: { success: boolean; message?: string };
    }
  | { step: 'auto-save-failed'; error: string }
  | { step: 'needs-manual' }
  | { step: 'extract-failed'; error: string }
  | { step: 'extract-error'; error: string };

/** 单条 toast 指令（调用方按 type 分发 ElMessage.success/warning/error） */
export interface HearingToast {
  type: 'success' | 'warning' | 'error';
  message: string;
}

/**
 * 推送企微结果 → toast（逐字 App :684-688 / :761-765）：
 * 成功「已同步到企业微信」；失败「推送企业微信失败：」+（message 缺省「未知错误」）。
 * 管线 auto-saved 路径与 submitHearing 新添路径共用（§2-D 唯一出处）。
 */
export function describePushOutcome(push: { success: boolean; message?: string }): HearingToast[] {
  if (push.success) return [{ type: 'success', message: '已同步到企业微信' }];
  return [{ type: 'warning', message: '推送企业微信失败：' + (push.message || '未知错误') }];
}

/** 管线结果 → toast 序列（无 toast 的步骤返回空数组，调用方循环零判空） */
export function describeExtractOutcome(outcome: AiExtractOutcome): HearingToast[] {
  switch (outcome.step) {
    case 'auto-save-failed':
      // 逐字 App :679
      return [{ type: 'error', message: '自动保存开庭失败：' + (outcome.error || '未知错误') }];
    case 'auto-saved':
      // 逐字 App :681（半角冒号 + 空格、全角破折号两侧空格）+ :684-688
      return [
        { type: 'success', message: `已自动创建开庭: ${outcome.courtName} — ${outcome.hearingTime}` },
        ...describePushOutcome(outcome.push),
      ];
    case 'needs-manual':
      // 逐字 App :699
      return [{ type: 'warning', message: '部分信息未能识别，请手动补全' }];
    case 'extract-failed':
      // 逐字 App :704（result.error 缺省兜底）
      return [{ type: 'warning', message: outcome.error || 'AI 提取失败，请手动填写' }];
    case 'extract-error':
      // 逐字 App :711
      return [{ type: 'error', message: 'AI 提取出错: ' + (outcome.error || '未知错误') }];
  }
}
