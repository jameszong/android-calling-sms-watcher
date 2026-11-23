/**
 * EC20 出站短信控制器（P1-S2b）：校验 → PDU → 发件箱先落库 → CMGS → 入库 → push-only。
 *
 * 数据流：
 *   sendSms({destination,text,outboxId?})
 *     → validateSmsDestination/validateSmsText（**原始串绝不进 AT 命令**）
 *     → buildSubmitPdu（单段 pdu / 多段 pdus；encoding 由 node-pdu 判定）
 *     → createOutbox（**先落发件箱再写串口**；同 outboxId 幂等）
 *     → AT+CMGF=0（每条连接一次；PDU 模式）
 *     → 逐片 AT+CMGS=<TPDU 八位组数>，payload=PDU hex（ASCII），引擎等 `>` 后写
 *       payload + Ctrl-Z，最终 OK 响应行里消费 `+CMGS: <mr>`
 *     → 第一片提交成功才 insertSms（direction='发送'、device_id=ec20:<IMEI>、
 *       android_id=ec20:<IMEI>:sms:<outboxId>），随即 markOutboxSubmitted({smsId,mr})
 *     → isNew 才跑共享 afterNewSms，**push-only**（forward=false、court=false）
 *
 * 硬纪律：
 *  - 单飞队列：start（重启补发）与 sendSms 不交叉，分片保持连续；
 *  - 失败（timeout/CME/CMS/io-error/rejected/aborted）一律 markOutboxFailed，
 *    原因文案只在本文件的 describeSmsSendFailure 产出；
 *  - **绝不重发已提交分片**：submitted/delivered 行直接返回既有状态；
 *    failed 且 submitted_ms 非空（多段中途失败）也拒绝再次发送；
 *  - **CMGS OK 即视为已提交**（P1-1）：先登记进程级 knownSubmitted（跨重连控制器存活），
 *    再入库/写回；markSubmitted 重试一次仍失败 ⇒ 返回 pending/failed 信封（绝不伪装
 *    submitted），同 outboxId 的重试与 start() drain 在本进程内一律不再 CMGS；
 *  - 重启 drain 只补 status='pending'，且补发前重跑 validateSmsDestination（挡脏数据）；
 *    listPendingOutbox 里的 submitted 只等 +CDS。
 *    本波 CNMI `<ds>=0`（+CDS 续行 P0 引擎无法安全解析，显式延后），
 *    因此绝不 markOutboxDelivered、绝不伪造送达状态；
 *  - 零 IO：command/store/insertSms/pipeline/时钟全部注入；单测零串口/网络/生产库；
 *  - 日志与推送只用 D1 display_name（完整 IMEI 不出现）；不打印短信正文。
 */
import { randomUUID } from 'node:crypto';
import { normalizePhoneNumber } from '../db/partyContact.js';
import {
  afterNewSms,
  type NewSmsRow,
  type SmsPipelineDeps,
  type SmsPipelineLog,
} from '../smsPipeline.js';
import type { AtCommandResult, CommandOptions } from './atEngine.js';
import { buildSubmitPdu, submitPduTpduLength } from './smsPdu.js';
import {
  createOutbox,
  ec20AndroidId,
  ec20DeviceId,
  ec20DisplayName,
  getOutbox,
  listPendingOutbox,
  markOutboxFailed,
  markOutboxSubmitted,
  type CreateOutboxInput,
  type Ec20OutboxRow,
  type Ec20OutboxStatus,
  type OutboxSubmittedPatch,
} from './store.js';

/* ============================== 校验（纯函数） ============================== */

/**
 * E.164 号码数字上限（不含 `+`/`00` 前缀）。
 * 只允许**完整国际号或本地号**；过长值一律拒绝，绝不截断后发送。
 */
export const EC20_SMS_MAX_DESTINATION_DIGITS = 15;

/**
 * `00` 国际前缀后的最短数字位数。
 * 真实国际号 = 国家码（1..3 位）+ 用户号，剥前缀后不足 5 位不可能是可路由号码；
 * 本地短号（如 `10086`）不写 `00` 前缀，因此不受此下限影响。
 */
export const EC20_SMS_MIN_INTERNATIONAL_DIGITS = 5;

/**
 * 紧急号码硬禁用（任务书 §0：拨号/短信收件人紧急号码拒绝）。
 * 按**完整数字串精确匹配**——`13911000000` 不会被误杀（不使用 last-3 后缀）。
 */
const EMERGENCY_NUMBERS: ReadonlySet<string> = new Set([
  '110',
  '112',
  '119',
  '120',
  '122',
  '911',
  '999',
  '000',
]);

/**
 * 选定的「国家码 + 紧急号码」拨号形式（P1-2）：
 * 只列真实存在的紧急号与常用国家码组合，不做任意前缀的模糊后缀匹配
 * （否则 `13911000000` 这类正常手机号会被误杀）。
 * 原始数字串与剥掉 `+`/`00` 前缀后的数字串都要查这个集合。
 */
const EMERGENCY_COUNTRY_FORMS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['86', ['110', '112', '119', '120', '122']], // 中国
  ['1', ['911']], // 北美
  ['44', ['999']], // 英国
  ['61', ['000']], // 澳大利亚
];

const EMERGENCY_DIAL_FORMS: ReadonlySet<string> = new Set([
  ...EMERGENCY_NUMBERS,
  ...EMERGENCY_COUNTRY_FORMS.flatMap(([cc, numbers]) => numbers.map((n) => `${cc}${n}`)),
]);

function isEmergencyDigits(digits: string): boolean {
  return EMERGENCY_DIAL_FORMS.has(digits);
}

export type SmsOutboundValidationCode = 'destination' | 'text' | 'outbox-id';

/** 输入校验错误（IPC 层据此返回可读原因，不 throw 到渲染层）。 */
export class SmsOutboundValidationError extends Error {
  readonly code: SmsOutboundValidationCode;
  constructor(code: SmsOutboundValidationCode, message: string) {
    super(message);
    this.name = 'SmsOutboundValidationError';
    this.code = code;
  }
}

/**
 * 收件号码白名单校验：
 *  - 只允许「可选的开头 `+` / `00` 国际前缀 + 数字」；
 *  - 拒绝空串、任何空白（含 CR/LF/Tab/首尾空格）、`;`、引号、字母、`*`/`#`、
 *    逗号、反斜杠及所有控制字符；
 *  - `+` 只能在开头且最多一个；
 *  - 去前缀后的数字 1..15 位（E.164 上限）；
 *  - 紧急号码按「原始数字串」与「剥前缀后的数字串」**双向精确匹配**拒绝
 *    （P1-2：`000` 曾被当作 `00` 前缀剥成 `0` 放行；`+86110`/`0086110`
 *    也曾因只查剥前缀结果而放行）；全零号码与 `00` 后过短号码同属无效；
 *  - 正常手机号（含 `13911000000` 这类带 110 片段的号码）绝不误杀。
 * 返回**原串**（不在这里做号码归一；入库口径仍走 normalizePhoneNumber）。
 */
export function validateSmsDestination(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new SmsOutboundValidationError('destination', '收件号码必须是字符串');
  }
  const value = raw;
  if (!value) {
    throw new SmsOutboundValidationError('destination', '收件号码不能为空');
  }
  if (/\s/.test(value)) {
    throw new SmsOutboundValidationError('destination', '收件号码不得包含空白/换行');
  }
  // 控制字符（CR/LF 已被 \s 覆盖；这里兜住 NUL 等不可见注入面）
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new SmsOutboundValidationError('destination', '收件号码不得包含控制字符');
  }
  if (!/^[+0-9]+$/.test(value)) {
    throw new SmsOutboundValidationError(
      'destination',
      '收件号码只允许数字与开头的 +（不得包含字母、分号、引号、*、# 等）',
    );
  }
  if (!value.startsWith('+') && value.includes('+')) {
    throw new SmsOutboundValidationError('destination', '+ 只能出现在号码开头');
  }
  if (value.indexOf('+', 1) !== -1) {
    throw new SmsOutboundValidationError('destination', '收件号码最多只能有一个 +');
  }

  // 原始数字串（仅去掉开头 `+`；正则已保证其余全是数字）
  const rawDigits = value.startsWith('+') ? value.slice(1) : value;
  const hasZeroPrefix = !value.startsWith('+') && value.startsWith('00');
  const digits = value.startsWith('+') ? value.slice(1) : hasZeroPrefix ? value.slice(2) : value;

  if (!/^\d+$/.test(digits)) {
    throw new SmsOutboundValidationError('destination', '收件号码缺少有效数字');
  }
  if (digits.length > EC20_SMS_MAX_DESTINATION_DIGITS) {
    throw new SmsOutboundValidationError(
      'destination',
      `收件号码过长（最多 ${EC20_SMS_MAX_DESTINATION_DIGITS} 位数字）`,
    );
  }
  // 紧急号码双向查：`000`（raw）与 `00` 剥前缀后的 `0` 都必须命中拒绝；
  // `+86110`（raw=86110）与 `0086110`（剥前缀=86110）同样命中选定国家码形式。
  if (isEmergencyDigits(rawDigits) || isEmergencyDigits(digits)) {
    throw new SmsOutboundValidationError('destination', '紧急号码禁止用于短信发送');
  }
  // 全零号（000/0000/… 的剥前缀残留）不是可路由目的地
  if (/^0+$/.test(rawDigits) || /^0+$/.test(digits)) {
    throw new SmsOutboundValidationError('destination', '无效的收件号码（全零）');
  }
  // 00 国际前缀后必须保留合理长度的号码（截短的 001/009 等一律拒绝）
  if (hasZeroPrefix && digits.length < EC20_SMS_MIN_INTERNATIONAL_DIGITS) {
    throw new SmsOutboundValidationError(
      'destination',
      `00 国际前缀后的号码长度不合理（至少 ${EC20_SMS_MIN_INTERNATIONAL_DIGITS} 位数字）`,
    );
  }
  return value;
}

/** 正文只做最小校验（空内容不发送）；真实编码/分段全部交给 node-pdu。 */
export function validateSmsText(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new SmsOutboundValidationError('text', '短信内容必须是字符串');
  }
  if (!raw) {
    throw new SmsOutboundValidationError('text', '短信内容不能为空');
  }
  return raw;
}

/* ============================== CMGS 响应 / 失败映射（纯函数） ============================== */

/**
 * 从 `+CMGS: <mr>` 信息行取消息参考号（0..255）。
 * 缺行/非数字/越界返回 null（不猜）；OK 仍代表已提交，mr 仅用于未来的 +CDS 关联。
 */
export function parseCmgsMr(lines: readonly string[]): number | null {
  for (const raw of lines ?? []) {
    const line = String(raw ?? '').trim();
    if (!line.startsWith('+CMGS:')) continue;
    const token = line.slice('+CMGS:'.length).split(',')[0].trim();
    if (!/^\d+$/.test(token)) continue;
    const mr = Number.parseInt(token, 10);
    if (Number.isSafeInteger(mr) && mr >= 0 && mr <= 255) return mr;
  }
  return null;
}

/** CMS 错误码 → 可读原因（3GPP 27.005 §9.2.3.1 常用项；未知码保留原码）。 */
const CMS_REASONS: Readonly<Record<string, string>> = {
  '1': '目的地号码未分配',
  '8': '运营商禁止发送',
  '10': '禁止发送短信',
  '21': '短信被网络拒绝',
  '27': '对方号码不在服务区',
  '28': '对方号码无法识别',
  '29': '网络不支持该功能',
  '30': '对方号码未知',
  '38': '网络故障',
  '41': '网络临时故障',
  '42': '网络拥塞',
  '50': '未开通短信功能',
  '95': '短信内容非法',
  '96': '短信参数非法',
  '99': '短信参数非法',
  '111': '短信协议错误',
  '127': '网络互通错误',
  '500': '模块返回未知错误',
  '501': '模块返回未知错误',
  '502': '模块返回未知错误',
  '503': '模块返回未知错误',
  '504': '模块返回未知错误',
};

/** CME 错误码 → 可读原因（27.007 §9.2；SIM/网络类最常见）。 */
const CME_REASONS: Readonly<Record<string, string>> = {
  '10': 'SIM 卡未插入',
  '11': 'SIM 卡需要 PIN',
  '12': 'SIM 卡需要 PUK',
  '13': 'SIM 卡故障',
  '14': 'SIM 卡忙',
  '15': 'SIM 卡错误',
  '20': '模块存储已满',
  '30': '无网络服务',
  '31': '网络超时',
  '32': '网络不允许',
  '50': '参数错误',
};

/**
 * 发送失败原因**唯一出处**：把 AtCommandResult 映射成可读中文。
 * 保留原始错误码（CMS:42 等）供诊断；不包含号码/正文。
 */
export function describeSmsSendFailure(result: AtCommandResult): string {
  const code = String(result.errorCode ?? '').trim();
  switch (result.status) {
    case 'ok':
      return '';
    case 'timeout':
      return '发送超时：模块未在时限内应答（串口状态不可信，已停止后续分片）';
    case 'io-error':
      return `串口错误：${code || '未知 IO 错误'}`;
    case 'rejected':
      return 'EC20 未就绪，短信未发送';
    case 'aborted':
      return '发送被来电中止，短信未确认提交';
    case 'error':
    default:
      if (code.startsWith('CMS:')) {
        const n = code.slice('CMS:'.length).trim();
        const reason = CMS_REASONS[n];
        return reason ? `${reason}（CMS:${n}）` : `发送被网络/模块拒绝（CMS:${n || '未知'}）`;
      }
      if (code.startsWith('CME:')) {
        const n = code.slice('CME:'.length).trim();
        const reason = CME_REASONS[n];
        return reason ? `${reason}（CME:${n}）` : `模块返回错误（CME:${n || '未知'}）`;
      }
      return `发送被模块拒绝（${code || 'ERROR'}）`;
  }
}

/* ============================== 信封 / 端口 ============================== */

export interface Ec20SmsSendInput {
  destination: string;
  text: string;
  /** 调用方幂等键；缺省生成一次（UUID），绝不从时间/SCTS 推导。 */
  outboxId?: string;
}

/**
 * `ec20:smsSend` 的唯一返回形状（IPC 五层契约：types.d.ts type-only 转发本类型）。
 * 永不 reject；失败也带 outboxId（调用方给了就回显）与可读 error。
 */
export interface Ec20SmsSendResult {
  ok: boolean;
  outboxId: string;
  smsId?: number;
  status: Ec20OutboxStatus;
  error?: string;
}

/** 失败信封工厂（服务层/IPC 层共用，形状只在这里造）。 */
export function createSmsSendFailureResult(
  outboxId: string | null | undefined,
  error: string,
  status: Ec20OutboxStatus = 'failed',
  smsId?: number | null,
): Ec20SmsSendResult {
  const id = typeof outboxId === 'string' ? outboxId.trim() : '';
  const result: Ec20SmsSendResult = {
    ok: false,
    outboxId: id,
    status,
    error: String(error ?? '').trim() || '短信发送失败',
  };
  if (smsId !== undefined && smsId !== null) result.smsId = smsId;
  return result;
}

/** 出站短信入库行（生产 = database.addSms 的入参；测试 = 假库）。 */
export interface OutboundSmsRow {
  time: string;
  direction: '发送';
  number: string;
  content: string;
  device_id: string;
  android_id: string;
}

export interface OutboundSmsInsertResult {
  id: number;
  isNew: boolean;
}

export type OutboundSmsInsert = (row: OutboundSmsRow) => OutboundSmsInsertResult;

/**
 * D1 store 注入端口（SQL 只在 store.ts；本文件零 SQL）。
 * 只暴露本卡需要的最小读/写：create/get/listPending/markSubmitted/markFailed。
 * 不包含 markDelivered：本波 +CDS 延后（ds=0），绝不伪造送达状态。
 */
export interface Ec20OutboxStorePort {
  createOutbox(input: CreateOutboxInput): Ec20OutboxRow;
  getOutbox(outboxId: string): Ec20OutboxRow | null;
  listPendingOutbox(imei: string): Ec20OutboxRow[];
  markSubmitted(outboxId: string, patch?: OutboxSubmittedPatch): Ec20OutboxRow;
  markFailed(outboxId: string, error: string): Ec20OutboxRow;
}

/** 生产适配器（main.js 只做一次接线；测试注入内存假件）。 */
export function createEc20OutboxStoreAdapter(dbPath?: string): Ec20OutboxStorePort {
  return {
    createOutbox: (input) => createOutbox(input, dbPath),
    getOutbox: (outboxId) => getOutbox(outboxId, dbPath),
    listPendingOutbox: (imei) => listPendingOutbox(imei, dbPath),
    markSubmitted: (outboxId, patch) => markOutboxSubmitted(outboxId, patch ?? {}, dbPath),
    markFailed: (outboxId, error) => markOutboxFailed(outboxId, error, dbPath),
  };
}

/* ============================== 控制器 ============================== */

/**
 * 进程级「CMGS 已确认提交」登记（P1-1）。
 *
 * 为什么是模块级而不是控制器闭包变量：EC20 服务每次 ready/reinit 都会新建控制器
 * （service.attachOutbound），若登记只活在单个控制器里，重连后的 start() drain
 * 会在 markSubmitted 仍未持久化时再次 CMGS——重复短信/重复计费。任务要求
 * 「本进程内不得对同一 outboxId 二次 CMGS」，因此登记必须跨控制器存活。
 *
 * 语义：CMGS 返回 OK 时加入（早于任何入库/持久化）；markSubmitted 成功持久化后移除
 * （DB 成为唯一事实源）。只有「已提交但无法写库」的 id 常驻，集合体量≈故障次数；
 * 进程退出即失效（跨重启保护需要 DB 写入成功，本波不做额外持久化）。
 */
const knownSubmittedOutboxIds = new Set<string>();

export type SmsPipelineFn = (
  serial: string,
  row: NewSmsRow,
  deps: SmsPipelineDeps,
) => void;

export interface SmsOutboundControllerDeps {
  /** 完整 IMEI（device_id/android_id 由它派生；不进入日志/推送） */
  imei: string;
  /** D1 display_name（推送/日志唯一展示标签）；缺省尾号兜底 */
  displayName?: string | null;
  /** ready 守卫的 AT 命令口（生产 = service 包装；测试 = 假件） */
  command: (cmd: string, opts?: CommandOptions) => Promise<AtCommandResult>;
  /** D1 发件箱单口（生产 = createEc20OutboxStoreAdapter） */
  store: Ec20OutboxStorePort;
  /** 生产 = database.addSms */
  insertSms: OutboundSmsInsert;
  /** 共享 afterNewSms 的 push 动作（forward/court 在本控制器内强制 no-op） */
  pushNotification: SmsPipelineDeps['pushNotification'];
  /** 共享管线（缺省真实 afterNewSms；单测注入以断言射程参数） */
  pipeline?: SmsPipelineFn;
  /**
   * 发件箱 boot epoch：与 +CDS 的 mr 一起用于将来跨重启关联（本波 +CDS 延后，
   * 只落库不消费）。缺省 null。
   */
  bootEpoch?: string | null;
  emitError?: (error: Error) => void;
  log?: SmsPipelineLog;
  /** 日志前缀（缺省 = displayName；绝不使用完整 IMEI） */
  logSerial?: string;
  now?: () => number;
  /** 服务 stop/reinit 后为 false：在途分片不再下发 */
  isAlive?: () => boolean;
  /** outboxId 生成器（缺省 randomUUID；单测注入确定性值） */
  newOutboxId?: () => string;
}

export interface SmsOutboundController {
  /** 重启补发：只处理 pending（submitted 只等 +CDS，绝不重发）。 */
  start(): Promise<void>;
  /** 发送（校验/落 outbox/CMGS/入库/推送）；永不 throw。 */
  sendSms(input: Ec20SmsSendInput): Promise<Ec20SmsSendResult>;
  dispose(): void;
}

function messageOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error ?? '');
  return text || '短信发送失败';
}

interface PreparedSend {
  outboxId: string;
  destination: string;
  text: string;
  pdus: string[];
  encoding: 'gsm7' | 'ucs2';
}

export function createSmsOutboundController(
  deps: SmsOutboundControllerDeps,
): SmsOutboundController {
  const imei = String(deps.imei ?? '').trim();
  if (!imei) throw new Error('EC20 出站短信控制器需要 IMEI');
  const deviceId = ec20DeviceId(imei);
  const fallbackLabel = ec20DisplayName(imei);
  const displayName = String(deps.displayName ?? '').trim();
  // D1 store 已拒绝含完整 IMEI 的 display_name；这里再兜一层：调用方传错也绝不
  // 把完整 IMEI 交给日志/推送（tail 标签是唯一安全退路）。
  const label = !displayName || displayName.includes(imei) ? fallbackLabel : displayName;
  const requestedLogSerial = String(deps.logSerial ?? '').trim();
  const logSerial =
    requestedLogSerial && !requestedLogSerial.includes(imei) ? requestedLogSerial : label;
  const log = deps.log ?? console;
  const now = deps.now ?? Date.now;
  const alive = deps.isAlive ?? (() => true);
  const newOutboxId = deps.newOutboxId ?? (() => randomUUID());
  const pipeline: SmsPipelineFn = deps.pipeline ?? afterNewSms;
  const bootEpoch =
    deps.bootEpoch === undefined || deps.bootEpoch === null ? null : String(deps.bootEpoch);

  let disposed = false;
  /** PDU 模式配置缓存（每条连接=新控制器；reinit 后重配）。 */
  let pduModeReady = false;
  /** 单飞队列：start 补发与 sendSms 不交叉，多段分片保持连续。 */
  let queue: Promise<void> = Promise.resolve();

  function report(message: string, error?: unknown): void {
    const detail = error instanceof Error ? error.message : error == null ? '' : String(error);
    try {
      log.error(`[${logSerial}] ${message}`, detail);
    } catch {
      /* 日志出口异常绝不影响发送链 */
    }
  }

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(() => task());
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function command(cmd: string, opts?: CommandOptions): Promise<AtCommandResult> {
    if (disposed || !alive()) {
      return { status: 'rejected', lines: [], errorCode: 'NOT-READY' };
    }
    try {
      return await deps.command(cmd, opts);
    } catch (e) {
      report(`${cmd} 调用异常`, e);
      return { status: 'io-error', lines: [], errorCode: messageOf(e) };
    }
  }

  /** PDU 模式只配一次；失败返回原始结果，由调用方映射原因。 */
  async function ensurePduMode(): Promise<AtCommandResult> {
    if (pduModeReady) return { status: 'ok', lines: [] };
    const result = await command('AT+CMGF=0');
    if (result.status === 'ok') pduModeReady = true;
    return result;
  }

  function buildPdus(destination: string, text: string, outboxId: string): {
    pdus: string[];
    encoding: 'gsm7' | 'ucs2';
  } {
    const built = buildSubmitPdu({ to: destination, text, outboxId });
    const pdus = built.pdus ?? (built.pdu ? [built.pdu] : []);
    if (!pdus.length) throw new Error('短信 PDU 构造为空');
    return { pdus, encoding: built.encoding };
  }

  function buildSmsRow(outboxId: string, destination: string, text: string): OutboundSmsRow {
    return {
      time: new Date(now()).toISOString(),
      direction: '发送',
      number: normalizePhoneNumber(destination) || destination,
      content: text,
      device_id: deviceId,
      android_id: ec20AndroidId(imei, 'sms', outboxId),
    };
  }

  /**
   * 出站短信后处理：共享 afterNewSms，**只跑 push**。
   * forward/court 用 no-op 注入 + 射程 false 双保险——转发链路仍经
   * lcm.npaicu.cn 第三方代理（架构宪法第 1 条禁止项），绝不接线。
   */
  function runPipeline(row: OutboundSmsRow, smsId: number): void {
    try {
      pipeline(
        label,
        {
          id: smsId,
          number: row.number,
          content: row.content,
          displayTime: new Date(row.time).toLocaleString(),
          direction: '发送',
          push: true,
          forward: false,
          court: false,
        },
        {
          pushNotification: deps.pushNotification,
          forwardSmsViaRules: () => [],
          processCourtLinks: () => undefined,
          resolveDeviceLabel: () => label,
          emitError: deps.emitError,
          log,
          logSerial,
        },
      );
    } catch (e) {
      report('出站短信后处理失败', e);
    }
  }

  function submittedResult(row: Ec20OutboxRow): Ec20SmsSendResult {
    const result: Ec20SmsSendResult = { ok: true, outboxId: row.outbox_id, status: row.status };
    if (row.sms_id !== null) result.smsId = row.sms_id;
    return result;
  }

  function failRow(
    outboxId: string,
    reason: string,
    smsId: number | null,
  ): Ec20SmsSendResult {
    let effectiveSmsId = smsId;
    try {
      const updated = deps.store.markFailed(outboxId, reason);
      if (updated.sms_id !== null) effectiveSmsId = updated.sms_id;
    } catch (e) {
      report('发件箱失败状态写入失败', e);
    }
    return createSmsSendFailureResult(outboxId, reason, 'failed', effectiveSmsId);
  }

  interface SubmitPersistOutcome {
    ok: boolean;
    row: Ec20OutboxRow | null;
    error: string;
  }

  /**
   * 把「CMGS 已确认」写回 outbox（P1-1）：失败进程内重试一次，再重读判定。
   * 重读必要：写可能已生效但调用抛错（提交后错误/状态迁移竞态），
   * 只按异常返回会把已持久化的行误报成失败。
   */
  function persistSubmitted(
    outboxId: string,
    patch: OutboxSubmittedPatch,
  ): SubmitPersistOutcome {
    let lastError = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return { ok: true, row: deps.store.markSubmitted(outboxId, patch), error: '' };
      } catch (e) {
        lastError = messageOf(e);
        report(
          attempt === 0 ? '发件箱提交状态写入失败，进程内重试一次' : '发件箱提交状态重试仍失败',
          e,
        );
      }
    }
    try {
      const row = deps.store.getOutbox(outboxId);
      if (row && (row.status === 'submitted' || row.status === 'delivered')) {
        return { ok: true, row, error: '' };
      }
    } catch (e) {
      report('发件箱提交状态重读失败', e);
    }
    return { ok: false, row: null, error: lastError || '未知错误' };
  }

  /**
   * 执行一次已落库的发送（sendSms 与重启补发共用）。
   * 进入时再次读取 outbox 状态：已提交/已送达直接返回，绝不重发。
   */
  async function sendRow(
    initial: Ec20OutboxRow,
    destination: string,
    text: string,
    pdus: readonly string[],
  ): Promise<Ec20SmsSendResult> {
    const outboxId = initial.outbox_id;
    const current = deps.store.getOutbox(outboxId) ?? initial;
    if (current.status === 'submitted' || current.status === 'delivered') {
      return submittedResult(current);
    }
    if (current.status === 'failed' && current.submitted_ms !== null) {
      return createSmsSendFailureResult(
        outboxId,
        '该短信已有分片提交，禁止重发（避免重复短信/重复计费）',
        'failed',
        current.sms_id,
      );
    }
    // P1-1：本进程已确认提交、但 outbox 仍是 pending/failed（写库失败）——绝不再 CMGS。
    // 这是重试与 start() drain 的共同闸门；信封如实回显 DB 状态，不伪装 submitted。
    if (knownSubmittedOutboxIds.has(outboxId)) {
      return createSmsSendFailureResult(
        outboxId,
        '该短信已提交（CMGS 已确认），但发件箱状态未能持久化；本进程内禁止重发',
        current.status === 'failed' ? 'failed' : 'pending',
        current.sms_id,
      );
    }

    const init = await ensurePduMode();
    if (init.status !== 'ok') {
      const reason = `PDU 模式初始化失败：${describeSmsSendFailure(init)}`;
      return failRow(outboxId, reason, current.sms_id);
    }

    let smsId = current.sms_id;
    let submitted = false;
    let insertError: string | null = null;

    for (let i = 0; i < pdus.length; i++) {
      if (disposed || !alive()) {
        const reason = submitted
          ? '发送中断：EC20 连接已断开（部分分片可能已发出，不会自动重发）'
          : '发送中断：EC20 连接已断开';
        return failRow(outboxId, reason, smsId);
      }

      const pdu = pdus[i];
      let length: number;
      try {
        length = submitPduTpduLength(pdu);
      } catch (e) {
        return failRow(outboxId, `短信 PDU 构造异常：${messageOf(e)}`, smsId);
      }

      // 命令里只有数字 TPDU 长度；payload 只有 PDU hex（ASCII）。
      // prompt/`>`/Ctrl-Z 全由 AtEngine 负责，这里绝不手写控制字节。
      const result = await command(`AT+CMGS=${length}`, {
        payload: new TextEncoder().encode(pdu),
        terminators: ['+CMGS:'],
      });

      if (result.status !== 'ok') {
        const reason = describeSmsSendFailure(result) || '短信发送失败';
        return failRow(outboxId, reason, smsId);
      }

      if (!submitted) {
        submitted = true;
        // CMGS 已 OK：先登记进程级「已提交」事实，再做入库/持久化。
        // 任何后续失败都不得让同 outboxId 再次 CMGS（P1-1）。
        knownSubmittedOutboxIds.add(outboxId);
        if (smsId === null) {
          try {
            const row = buildSmsRow(outboxId, destination, text);
            const inserted = deps.insertSms(row);
            smsId = inserted.id;
            if (inserted.isNew) runPipeline(row, inserted.id);
          } catch (e) {
            insertError = messageOf(e);
            report('出站短信入库失败（消息已提交，绝不重发）', e);
          }
        }
        // outbox 只有一个 mr 列：记录**首片** MR。+CDS 本波 ds=0 延后；
        // 未来多片回执需要扩列/子表，届时以 (bootEpoch, mr) 关联。
        const persisted = persistSubmitted(outboxId, {
          mr: parseCmgsMr(result.lines),
          bootEpoch,
          smsId,
        });
        if (!persisted.ok) {
          // 持久化仍失败：保持 knownSubmitted 登记（重试/drain 一律拦下），
          // 信封不得把 pending/failed 行包装成 submitted。
          return createSmsSendFailureResult(
            outboxId,
            `短信已提交，但发件箱状态写入失败（已重试一次）：${persisted.error}` +
              `${insertError ? `；本地入库失败：${insertError}` : ''}；本进程内禁止重发`,
            current.status === 'failed' ? 'failed' : 'pending',
            smsId,
          );
        }
        // DB 已持久化：后续以 DB 为准，释放进程级登记
        knownSubmittedOutboxIds.delete(outboxId);
        if (persisted.row && persisted.row.sms_id !== null) smsId = persisted.row.sms_id;
      }
    }

    if (insertError) {
      return {
        ok: false,
        outboxId,
        ...(smsId !== null ? { smsId } : {}),
        status: 'submitted',
        error: `短信已提交，但本地入库失败：${insertError}`,
      };
    }
    return {
      ok: true,
      outboxId,
      ...(smsId !== null ? { smsId } : {}),
      status: 'submitted',
    };
  }

  function sendSms(input: Ec20SmsSendInput): Promise<Ec20SmsSendResult> {
    let outboxId = '';
    try {
      if (input === null || typeof input !== 'object') {
        throw new SmsOutboundValidationError('destination', '短信发送参数必须是对象');
      }
      const provided = input.outboxId;
      if (provided !== undefined && provided !== null && typeof provided !== 'string') {
        throw new SmsOutboundValidationError('outbox-id', 'outboxId 必须是字符串');
      }
      const hasProvidedId = typeof provided === 'string';
      outboxId = hasProvidedId ? provided.trim() : '';
      // 显式给了空/空白 outboxId 必须 fail-loud：静默换一个 id 会破坏幂等语义
      if (hasProvidedId && !outboxId) {
        throw new SmsOutboundValidationError('outbox-id', 'outboxId 不能为空');
      }

      const destination = validateSmsDestination(input.destination);
      const text = validateSmsText(input.text);
      if (!outboxId) outboxId = String(newOutboxId()).trim();
      if (!outboxId) {
        throw new SmsOutboundValidationError('outbox-id', 'outboxId 不能为空');
      }

      const { pdus, encoding } = buildPdus(destination, text, outboxId);
      const prepared: PreparedSend = { outboxId, destination, text, pdus, encoding };

      return enqueue(async () => {
        if (disposed) {
          return createSmsSendFailureResult(outboxId, 'EC20 出站短信控制器已停止');
        }
        let row: Ec20OutboxRow;
        try {
          row = deps.store.createOutbox({
            imei,
            destination: prepared.destination,
            body: prepared.text,
            encoding: prepared.encoding,
            parts: prepared.pdus.length,
            outboxId: prepared.outboxId,
            bootEpoch,
          });
        } catch (e) {
          return createSmsSendFailureResult(outboxId, messageOf(e));
        }
        return sendRow(row, prepared.destination, prepared.text, prepared.pdus);
      }).catch((e: unknown) => createSmsSendFailureResult(outboxId, messageOf(e)));
    } catch (e) {
      return Promise.resolve(createSmsSendFailureResult(outboxId, messageOf(e)));
    }
  }

  function start(): Promise<void> {
    if (disposed) return Promise.resolve();
    return enqueue(async () => {
      if (disposed || !alive()) return;
      let rows: Ec20OutboxRow[];
      try {
        rows = deps.store.listPendingOutbox(imei);
      } catch (e) {
        report('发件箱读取失败', e);
        return;
      }
      // D1 P2-1 契约：submitted = 已发送、只等 +CDS（本波 ds=0 延后），绝不再 CMGS。
      // failed 不在 listPendingOutbox 里；delivered 同理。
      const pending = rows.filter((row) => row.status === 'pending');
      for (const row of pending) {
        if (disposed || !alive()) return;
        // P1-1：本进程已确认提交但状态未持久化的行，drain 绝不重发（连校验/构 PDU 都不做）。
        if (knownSubmittedOutboxIds.has(row.outbox_id)) {
          report(`发件箱 ${row.outbox_id} 已提交但状态未持久化，跳过补发`);
          continue;
        }
        // P2（S2b 评审）：drain 重发前重跑完整目的地校验。store 已归一，但历史/手工
        // 脏数据（如 0000、紧急号码）不得借重启补发再次上链。
        try {
          validateSmsDestination(row.destination);
        } catch (e) {
          failRow(row.outbox_id, `发件箱目的地非法：${messageOf(e)}`, row.sms_id);
          continue;
        }
        let preparedPdus: string[];
        try {
          preparedPdus = buildPdus(row.destination, row.body, row.outbox_id).pdus;
        } catch (e) {
          failRow(row.outbox_id, `发件箱内容无法构造 PDU：${messageOf(e)}`, row.sms_id);
          continue;
        }
        await sendRow(row, row.destination, row.body, preparedPdus);
      }
    }).catch((e: unknown) => {
      report('出站短信补发任务异常', e);
    });
  }

  function dispose(): void {
    disposed = true;
  }

  return { start, sendSms, dispose };
}