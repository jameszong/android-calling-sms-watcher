/**
 * EC20 P1-D2：新短信后处理共享管线（**三连动作单一出处**）。
 *
 * 抽取自 `DeviceMonitor._afterNewSms`（L-B 评审轮 P1-3 的实时单源），供 ADB 手机链
 * （provider / 通知栏 / 辅助 APK）与后续 EC20 短信链共用同一组射程与文案：
 *  - push：缺省跑（`push !== false`）；**历史补收/排空**（EC20 CMGL backlog、
 *    断线重连后的离线消息）传 false——否则一次重连会把整箱旧短信逐条弹通知；
 *  - forward：仅 `forward !== false` 时跑（缺省 true）；发送方向（自己外发的回复）传
 *    false——取件权威在对方收件箱，二次转发/下载只会重复；历史补收同传 false；
 *  - court：仅 `court !== false` 时跑（缺省 true），发送方向同上传 false；
 *  - 三者均 fire-and-forget：发起顺序 push → forward → court；任一失败只落日志，
 *    绝不向调用方抛出、也不得成为未处理拒绝（T5c-0b P2-6 纪律）。
 *
 * 依赖边界（P1 任务书 §0）：本模块**零运行时依赖**，设备/执法相关动作全部注入；
 * 不得 import deviceMonitor / adb / deviceIdentity / syncManager / callAudioService /
 * scrcpyRunner / bootstrap。调用方注入 pusher/法院管线真实现，单测注入假件 ⇒
 * 物理上不碰网络、DB、设备。
 */

/** 转发规则逐条结果（形状与 pusher.forwardSmsViaRules 一致；data 失败时为错误载荷） */
export interface ForwardRuleResultRow {
  ruleId: number | string;
  success: boolean;
  data?: unknown;
  message?: string;
}

/** 法院链来源：live = 实时接收（新到短信）；drain = 历史补收/排空（EC20 CMGL、重连 backlog） */
export type SmsPipelineSource = 'live' | 'drain';

/** 一条刚入库短信的后处理输入（字段口径与 DeviceMonitor._afterNewSms 第二参相同） */
export interface NewSmsRow {
  /** sms 表行 id（法院文书链入参） */
  id: number;
  /** 原始号码；空 /「未知」⇒ push 显示「未知」、forward 匹配键 ''（不伪装号码） */
  number?: string | null;
  content?: string | null;
  /** 展示时间；缺省沿用 new Date().toLocaleString()（旧 provider 链兜底口径） */
  displayTime?: string | null;
  /**
   * 短信方向（`'接收' | '发送' | ...`，与 sms.direction 同源）。2026-12-01 收口 P1-1 起
   * 随 meta 透传给法院链：发送方向只关闭自动签收，既有下载行为不变。
   */
  direction?: string | null;
  /** 推送射程；缺省 true。历史补收（drain/backlog）传 false，避免逐条刷屏 */
  push?: boolean;
  /** 转发规则射程；缺省 true（与抽取前逐字等价）。发送方向/历史补收传 false */
  forward?: boolean;
  /** 法院文书链射程；缺省 true。发送方向传 false */
  court?: boolean;
  /**
   * 法院链来源（2026-12-01 签收回执卡）：透传给 processCourtLinks 第 4 参。
   * 主进程适配器据此决定是否自动签收（仅 live）；缺省 undefined 按非实时处理。
   */
  source?: SmsPipelineSource;
}

/** 日志小口（默认 console；单测注入假件断言文案） */
export interface SmsPipelineLog {
  error: (...args: unknown[]) => void;
  log: (...args: unknown[]) => void;
}

/** 注入依赖。前三项为动作本体；后四项为呈现/错误出口。 */
export interface SmsPipelineDeps {
  pushNotification: (
    title: string,
    contentDict: Record<string, unknown>,
  ) => Promise<unknown> | unknown;
  forwardSmsViaRules: (
    deviceSerial: string,
    senderNumber: string,
    smsContent: string,
  ) => Promise<ForwardRuleResultRow[]> | ForwardRuleResultRow[];
  processCourtLinks: (
    smsId: number,
    smsContent: string,
    serial: string,
    meta?: { source?: SmsPipelineSource; direction?: string },
  ) => Promise<unknown> | unknown;
  /** 设备展示别名；缺省/返回空 ⇒ 回落 serial（旧实现 resolveDeviceLabel(serial) || serial） */
  resolveDeviceLabel?: (serial: string) => string | null | undefined;
  /** 转发规则失败的外露口（DeviceMonitor 注入 this.emit('error', err)）；缺省只 log */
  emitError?: (error: Error) => void;
  /** 日志出口；缺省 console */
  log?: SmsPipelineLog;
  /** 日志前缀用的 serial（生产传 DeviceMonitor.this.serial；缺省 = 本轮 serial） */
  logSerial?: string | null;
}

/** 从任意拒绝值安全取 message（旧实现直取 e.message；null/undefined 拒绝会二次抛错） */
function messageOf(error: unknown): unknown {
  return error == null ? undefined : (error as { message?: unknown }).message;
}

/**
 * 发起一个动作：同步调用（保持三连发起顺序），同步抛错与 Promise 拒绝都收敛到
 * onError；保证不外抛、不留未处理拒绝。
 */
function schedule(
  start: () => Promise<unknown> | unknown,
  onError: (error: unknown) => void,
): void {
  try {
    Promise.resolve(start()).catch(onError);
  } catch (error) {
    onError(error);
  }
}

/**
 * 新短信入库后的三连后处理（push / forward / court），**唯一出处**。
 *
 * 调用纪律：仅 `result.isNew` 时调用、每条新行恰好一次。
 *  - push 射程：`push !== false`（缺省跑）；历史补收显式 false —— 只压通知，
 *    forward/court 的射程各自独立判定；
 *  - push 载荷：设备/方向/号码/短信内容/时间；号码空或「未知」统一显示「未知」；
 *    时间由调用方传，未传时兜底 new Date().toLocaleString()；
 *  - forward：`number && number !== '未知' ? number : ''`（不把「未知」伪装成号码）；
 *    逐规则失败 log + emitError（文案「转发规则 #<id> 失败: <msg>」）；
 *  - court：`processCourtLinks(id, content || '', serial)`，异常统一 log
 *    'Court PDF processing error'。
 *
 * @param serial 本轮已解析的 active serial（与 addSms.device_id 同源）
 * @param row 新短信行 + 射程参数
 * @param deps 注入的动作与呈现依赖
 */
export function afterNewSms(serial: string, row: NewSmsRow, deps: SmsPipelineDeps): void {
  const {
    pushNotification,
    forwardSmsViaRules,
    processCourtLinks,
    resolveDeviceLabel,
    emitError,
    log = console,
    logSerial = serial,
  } = deps;
  const forwardNumber = row.number && row.number !== '未知' ? row.number : '';
  // 射程口径与抽取前逐字等价：解构默认只对 undefined 生效，其余值走真值判定
  //（null/0/'' 均视为“不跑”，不得被 `?? true` 误升为缺省 true）。
  const runPush = row.push === undefined ? true : row.push;
  const runForward = row.forward === undefined ? true : row.forward;
  const runCourt = row.court === undefined ? true : row.court;

  if (runPush) {
    schedule(
      () => pushNotification('💬 短信消息', {
        '设备': (resolveDeviceLabel ? resolveDeviceLabel(serial) : null) || serial,
        '方向': row.direction || '未知',
        '号码': forwardNumber || '未知',
        '短信内容': row.content || '',
        '时间': row.displayTime || new Date().toLocaleString(),
      }),
      (e) => log.error(`[${logSerial}] Push SMS notification error:`, messageOf(e)),
    );
  }

  // Forward SMS via rules（入口同源 serial；T6 转发规则 canonical 化）
  if (runForward) {
    schedule(
      () => Promise.resolve(forwardSmsViaRules(serial, forwardNumber, row.content || ''))
        .then((results) => {
          for (const result of results) {
            if (!result.success) {
              const errMsg = typeof result.data === 'object'
                ? JSON.stringify(result.data)
                : (result.message || String(result.data));
              log.error(`[${logSerial}] Forward rule ${result.ruleId} failed:`, errMsg);
              emitError?.(new Error(`转发规则 #${result.ruleId} 失败: ${errMsg}`));
            } else {
              log.log(`[${logSerial}] Forward rule ${result.ruleId}: OK`);
            }
          }
        }),
      (e) => log.error(`[${logSerial}] SMS forward error:`, messageOf(e)),
    );
  }

  // Process court PDF links in SMS content（fire-and-forget, non-blocking）
  // 2026-12-01 收口 P1-1：direction 与 source 一并透传——provider 链不区分方向，
  // 发送方向的短信（含转发的历史法院短信）也会进法院链；适配器据此只关闭自动签收，
  // 既有下载行为保持不变。
  if (runCourt) {
    schedule(
      () => processCourtLinks(row.id, row.content || '', serial, {
        source: row.source,
        direction: row.direction ?? undefined,
      }),
      (e) => log.error(`[${logSerial}] Court PDF processing error:`, messageOf(e)),
    );
  }
}