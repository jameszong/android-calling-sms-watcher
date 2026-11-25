/**
 * EC20 Windows 通知点击兜底载荷（P1-U2）。
 *
 * 背景：部分地区/机器的 Windows Toast 不派发 action/reply 回调（Electron
 * Notification 的 action/reply 事件依赖系统通知平台），用户点通知本体也无反应。
 * 主进程在通知 `click` 回调里聚焦窗口并广播本载荷，渲染层据此打开 EC20 dock
 * 并聚焦对应区域（来电横幅/短信预填），作为按钮/内联回复不可用时的兜底导航。
 *
 * 红线：
 *  - **点击只是导航，绝不自动接听/自动发送**（接听裁决仍归用户）；
 *  - 载荷只带已展示给用户的 kind/number/displayName，不含 IMEI、短信正文等；
 *  - 形状唯一出处＝本文件（types.d.ts type-only 转发）。
 */

export type Ec20NotificationClickKind = 'call' | 'sms';

export interface Ec20NotificationClickPayload {
  kind: Ec20NotificationClickKind;
  /** 来电/发件号码（置空串 = 未知，不编造） */
  number: string;
  /** D1 display_name 或尾号兜底（已脱敏） */
  displayName: string;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 构造通知点击载荷（唯一出处；主进程只传已展示过的字段）。 */
export function buildEc20NotificationClickPayload(
  kind: Ec20NotificationClickKind,
  number: unknown,
  displayName: unknown,
): Ec20NotificationClickPayload {
  return { kind, number: text(number), displayName: text(displayName) };
}