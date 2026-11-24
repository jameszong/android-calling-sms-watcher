/**
 * src/pusher.js 已核对的导出子集类型声明（T7c-push-limit；范式同 src/adb.d.ts）。
 *
 * pusher.js 是历史 .js 模块（不在 tsconfig.include 内，不被 tsc 直接检查）。
 * 本卡新增的 test/pusher.test.ts 首次以**值**方式 import 该模块（其余调用方均为 .js），
 * 故按先例补本文件；返回形状逐函数与 pusher.js 实际 return 语句核对（缺配置早退与
 * 网络失败统一 resolve、不 reject，sendWecomApi 失败载荷在 data 字段）。
 * pusher.js 其余内部实现（httpPost / sendWecomSmartSheet / 队列实例）不在导出面。
 */
import type { Notification } from 'electron';

/** 推送通道通用结果（webhook / telegram / smartSheet 系：message 给人看）。 */
export interface PushMessageResult {
  success: boolean;
  message: string;
}

/** 企业微信应用消息（经第三方代理）结果：载荷在 data（成功=响应体，失败=错误消息/响应体）。 */
export interface WecomApiResult {
  success: boolean;
  data: unknown;
}

/** pushNotification 的多渠道结果行。 */
export interface NotificationChannelResult {
  channel: 'WeCom' | 'Telegram' | (string & {});
  success: boolean;
  message?: string;
}

/** forwardSmsViaRules 的逐规则结果行（与 syncIncrement.ForwardRuleResult 对齐）。 */
export interface ForwardRuleResultRow {
  ruleId: number | string;
  success: boolean;
  data?: unknown;
  message?: string;
}

/** court_hearings 行推送智能表格所需子集（宽松：未知列透传不报错）。 */
export interface HearingPushRow {
  id?: number | string;
  hearing_time?: string | null;
  court_name?: string | null;
  case_number?: string | null;
  hearing_location?: string | null;
  notes?: string | null;
  [key: string]: unknown;
}

/** 企业微信群机器人 markdown 推送；webhookUrl 为空 ⇒ 不占队列直接早退。 */
export function sendWecomWebhook(
  webhookUrl: string | null | undefined,
  title: string,
  contentDict: Record<string, unknown>,
): Promise<PushMessageResult>;

/** 企业微信应用消息（lcm.npaicu.cn 代理，已知遗留风险见 docs/评审与修复记录-文书卷宗.md）。 */
export function sendWecomApi(
  agentid: string | number,
  secret: string,
  name: string,
  corpid: string,
  message: string,
  users: string[],
): Promise<WecomApiResult>;

/** Telegram sendMessage；token/chatId 缺失 ⇒ 不占队列直接早退。 */
export function sendTelegramMessage(
  botToken: string | null | undefined,
  chatId: string | null | undefined,
  title: string,
  contentDict: Record<string, unknown>,
): Promise<PushMessageResult>;

/** Telegram sendDocument（PDF multipart 上传）；缺配置/缺文件 ⇒ 不占队列直接早退。 */
export function sendTelegramDocument(
  botToken: string | null | undefined,
  chatId: string | null | undefined,
  filePath: string,
): Promise<PushMessageResult>;

/**
 * 按 settings 跑 WeCom webhook + Telegram（各自渠道队列）。
 * ⑤a（H 裁决）：远程路由读 notification_type——'WeCom' 仅企微 / 'Telegram' 仅 TG /
 * 'None' 不远程推 / 缺失、空或其他值全推已配置渠道（旧行为兜底）。
 */
export function pushNotification(
  title: string,
  contentDict: Record<string, unknown>,
): Promise<NotificationChannelResult[]>;

/** 逐规则匹配并 sendWecomApi 转发；无匹配/规则失败均 resolve。 */
export function forwardSmsViaRules(
  deviceSerial: string,
  senderNumber: string,
  smsContent: string,
): Promise<ForwardRuleResultRow[]>;

export function showLocalNotification(
  title: string,
  body: string,
  onClick?: () => void,
  options?: LocalNotificationOptions,
): Notification | null;

/**
 * 本地通知交互能力（EC20 来电接听/拒接、新短信内联回复）。
 * 形状只覆盖本项目实际用到的 Electron Notification 选项；不手抄 Electron 内部类型。
 */
export interface LocalNotificationAction {
  /** 'button' = 普通按钮；'selection' 仅 Windows 支持 */
  type: 'button' | 'selection';
  /** 按钮文案（type='button' 必填） */
  text?: string;
  /** 下拉选项（type='selection' 时使用） */
  items?: string[];
}

export interface LocalNotificationOptions {
  /** 通知按钮（Windows/macOS，Electron 42 起 action 事件双平台可用） */
  actions?: LocalNotificationAction[];
  /** 是否提供内联文本输入（Windows/macOS） */
  hasReply?: boolean;
  /** 内联输入框占位文案 */
  replyPlaceholder?: string;
  /** 按钮点击：actionIndex 与 actions 数组下标一致 */
  onAction?: (actionIndex: number) => void;
  /** 内联回复：reply 为用户输入文本 */
  onReply?: (reply: string) => void;
}

/** adb 本地置已读（非出站网络，不经渠道队列）；任何失败吞掉。 */
export function markCallAsRead(serial: string, number: string): Promise<void>;

export function markSmsAsRead(serial: string, number: string): Promise<void>;

/** sendWecomSmartSheet 的便捷包装（hearing:pushNow / pushCourtHearingToWecom 的实际出口；
 *  ⑤ parity：旧 pushAllHearingsToWecom 通道已整链删除）。 */
export function pushHearingToWecom(hearingData: HearingPushRow | null | undefined): Promise<PushMessageResult>;

/** 企微智能表格 webhook 是否已配置（配置判定唯一出处，判定=非空字符串）。 */
export function isSmartSheetConfigured(): boolean;
