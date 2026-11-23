/**
 * EC20 模块共享常量与协议字面量（S1 卡）。
 *
 * 单一出处纪律：AT 控制字节、URC 名、CLCC stat 映射只许在这里定义，
 * atLines/atEngine/上层服务一律引用本文件，不得各写一份字面量。
 */

/** Ctrl-Z：提交 CMGS payload */
export const AT_CTRL_Z = 0x1a;
/** ESC：中止未提交的 CMGS payload（RING 紧急车道用） */
export const AT_ESC = 0x1b;
/** 数据录入提示符：modem 收到 `>` 后等 payload */
export const AT_PROMPT_CHAR = '>';

/** URC 分类名（atLines 事件的 urc 字段取值，闭集） */
export type UrcName =
  | 'RING'
  | 'CLIP'
  | 'CMTI'
  | 'CDS'
  | 'NO_CARRIER'
  | 'BUSY'
  | 'NO_ANSWER'
  | 'CREG'
  | 'CEREG'
  | 'CLCC';

/**
 * +CLCC <stat>（0..5）如实映射：3GPP 27.007 §7.18。
 * 不虚构「接通中」之类的派生态——stat 就是 stat，语义归上层。
 */
export const CLCC_STAT_NAMES = ['active', 'held', 'dialing', 'alerting', 'incoming', 'waiting'] as const;
export type ClccStatName = (typeof CLCC_STAT_NAMES)[number];

/** 命令终结符（atEngine 默认）：成功与失败两侧 */
export const AT_FINAL_OK = 'OK';
export const AT_FINAL_ERROR = 'ERROR';
export const AT_ERROR_PREFIX_CME = '+CME ERROR:';
export const AT_ERROR_PREFIX_CMS = '+CMS ERROR:';

/**
 * 普通命令默认超时（P2-5）：5s 是 AT 查询类命令的经验上限。
 * 与 payload（CMGS）30s 口径分开——提交一条长短信要等网络回执，5s 必然误杀。
 */
export const AT_DEFAULT_TIMEOUT_MS = 5000;
/** CMGS（带 payload 的提交命令）默认超时：30s（P2-5） */
export const AT_CMGS_TIMEOUT_MS = 30_000;
/**
 * RING 中止 CMGS 后的「ESC 隔离」窗口（P0-2）：写 ESC 后 modem 会回一个
 * 最终应答（OK/ERROR/+CME/+CMS），它属于被中止的命令。在这段时间内引擎
 * 不泵队列；窗口到期仍无应答则按 aborted 结算并解除隔离，避免队列永挂。
 */
export const AT_ABORT_ISOLATION_TIMEOUT_MS = 1000;
