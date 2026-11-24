/**
 * 通话记录页 call_status 如实显示**唯一出处**（EC20 三栏化卡，2026-11-24）。
 *
 * 生产事故（call id 28408）：EC20 呼入被用户拒接（call_status='rejected'），
 * 通话页按 direction=呼入 染绿——看着像已接通。本模块钉死：
 * EC20 行按真实 call_status 显示「已拒接/未接/未接通/对方忙/无应答/已接通/
 * 通话中/呼叫中」，绝不把未接通说成已接通、绝不给未接通行绿色；
 * ADB 行（call_status 为空）返回 null——方向列照旧，不臆造状态。
 *
 * 形状消费面＝db/types.ts CallRow 的 `call_status`（Ec20CallStatus 闭集，
 * 唯一出处 src/ec20/store.ts；经 types.d.ts → CallRow 进入渲染层）。
 * 本文件不 import ../db/*、不 import ../ec20/*（渲染层禁引 node:crypto 链）——
 * 最小本地接口钉住消费字段，同 ec20CallDisplay 先例。
 *
 * 零 IO / 零依赖纯函数（方向兜底配色委托 commDisplay.callDirectionTag——
 * 方向→颜色映射唯一出处仍在 commDisplay，本模块只叠加 EC20 行判定）。
 */

import { callDirectionTag } from '../components/commDisplay';

/** calls.call_status 闭集（与 src/ec20/store.ts EC20_CALL_STATUSES 同串；消费面最小化） */
export type CallRowStatus =
  | 'ringing'
  | 'active'
  | 'ended'
  | 'missed'
  | 'rejected'
  | 'failed'
  | 'busy'
  | 'no_answer';

export type CallStatusTagType = 'success' | 'warning' | 'danger' | 'info' | 'primary';

export interface CallStatusView {
  /** 中文标签（如实：未接通绝不写「已接通」） */
  label: string;
  /** el-tag 配色（未接通族不给 success 绿） */
  tagType: CallStatusTagType;
  /** 是否已接通态（ended/active）；录音入口等可据此前置 */
  answered: boolean;
}

const STATUS_VIEWS: Readonly<Record<CallRowStatus, CallStatusView>> = {
  ringing: { label: '呼叫中', tagType: 'info', answered: false },
  active: { label: '通话中', tagType: 'success', answered: true },
  ended: { label: '已接通', tagType: 'success', answered: true },
  missed: { label: '未接', tagType: 'danger', answered: false },
  rejected: { label: '已拒接', tagType: 'warning', answered: false },
  failed: { label: '未接通', tagType: 'danger', answered: false },
  busy: { label: '对方忙', tagType: 'warning', answered: false },
  no_answer: { label: '无应答', tagType: 'warning', answered: false },
};

/**
 * calls 行 → 状态条视图（唯一出处）。
 *  - call_status 非空（EC20 行）：如实映射；未知串返回 null（不编造）；
 *  - call_status null/undefined（ADB 旧行）：null——页面不显状态条，
 *    方向列（callDirectionTag）照旧承担。
 */
export function callStatusView(
  row: { call_status?: string | null } & Record<string, unknown>,
): CallStatusView | null {
  const status = row.call_status;
  if (status == null) return null;
  const view = STATUS_VIEWS[status as CallRowStatus];
  return view ? { ...view } : null;
}

/**
 * 通话页「方向」列 tagType（P2 修复，唯一出处）：
 *  - EC20 行（call_status 非空）且未接通（answered=false）→ 用该行真实
 *    状态的 tagType（danger/warning/info），**绝不染绿装已接通**
 *    （生产事故 id 28408：呼入+rejected 曾按「呼入」染绿）；
 *  - 已接通态（ended/active）或 ADB 行（call_status 空）→ 方向列照旧，
 *    委托 commDisplay.callDirectionTag（方向→颜色唯一出处不变）。
 */
export function callRowDirectionTag(row: {
  direction?: string | null;
  call_status?: string | null;
}): CallStatusTagType {
  const view = callStatusView(row);
  if (view !== null && !view.answered) return view.tagType;
  return callDirectionTag(row.direction);
}
