/**
 * EC20 入站短信控制器（P1-S2a）：PDU 模式接收 + 幂等入库 + 设备侧删除。
 *
 * 数据流：
 *   ready → start(): AT+CMGF=0 → AT+CNMI=2,1,0,0,0 → AT+CMGL=4（补收离线期间存量）
 *   +CMTI: "ME",idx → AT+CMGR=idx → 解析 +CMGR 元数据/PDU → decodeSmsPdu
 *     → 单段直接完成 / 多段交组装器（按 SCTS/from/ref/total）
 *     → 仅完整消息 addSms（注入）→ isNew 才跑共享 afterNewSms
 *     → 入库成功后 AT+CMGD=idx（多段则删除本次组内所有已读索引）
 *
 * 硬纪律：
 *  - 本文件零 IO：command/insertSms/pipeline 动作/时钟全部注入；单测零串口、零网络、
 *    零生产库；
 *  - 不读/不打印短信正文：日志只带设备侧索引、计数与错误消息（错误消息由解析器构造，
 *    不含 PDU/正文/号码）；
 *  - 入库失败 ⇒ 绝不删设备侧消息（下轮 CMGL/CMTI 重试，android_id/ref 幂等）；
 *  - 删除失败 ⇒ 只记录；已完成组留在内存墓碑里，重投时只重试删除、不重复入库；
 *  - 多段未到齐的分片**不删除**：服务重连后仍可凭设备侧残片重新组装；
 *  - 全部命令单飞由 AtEngine 保证；本层只做串行队列（CMTI 与补收/配置不交叉）。
 *
 * P1-S2a 评审修复：
 *  - P1-1：DB 行 `device_id` 仍是 `ec20:<IMEI>`，但**共享管线/court/日志/通知**
 *    一律使用 D1 `display_name`（完整 IMEI 绝不出现在后处理面）；
 *  - P1-2：android_id seed 增加确定性内容哈希，同秒同发件人不同短信不再被去重丢失；
 *  - P1-3：CMGL 补收属**历史来源**（source='drain'），只入库 + 法院链/建案，
 *    不 push/不转发；live CMTI 保持三连；
 *  - P1-4：EC20 转发默认关闭（`forwardEnabled` 缺省 false）——转发链路仍会经过
 *    `lcm.npaicu.cn` 第三方代理，违反架构宪法，**待用户裁决**；court/push 不受影响。
 *
 * P1-S2b 契约变更：CNMI 的 `<ds>` 从 1 改为 **0**（`AT_CNMI_PDU_NO_CDS`）。
 * P0 atEngine 不暴露 +CDS 的续行 PDU（只把首行当 URC），送达状态无法安全解析；
 * 本波显式关闭投递报告、不伪造 delivered，+CDS 延后到引擎支持续行的卡片。
 * 入站解析路径（CMTI/CMGR/CMGL）不受影响。
 */
import { createHash } from 'node:crypto';
import { normalizePhoneNumber } from '../db/partyContact.js';
import {
  afterNewSms,
  type SmsPipelineDeps,
  type SmsPipelineLog,
} from '../smsPipeline.js';
import type { AtCommandResult, CommandOptions, UrcEvent } from './atEngine.js';
import { AT_CNMI_PDU_NO_CDS } from './constants.js';
import {
  createMultipartAssembler,
  decodeSmsPdu,
  multipartGroupKey,
  type DecodedSms,
  type MultipartAssembler,
} from './smsPdu.js';
import { ec20AndroidId, ec20DeviceId, ec20DisplayName, maskImei } from './store.js';

/* ============================== 解析器（纯函数） ============================== */

/** 入站解析/响应结构错误（调用方记录日志后丢弃，不猜内容）。 */
export class SmsInboundParseError extends Error {
  readonly code: 'malformed' | 'missing-pdu';
  constructor(code: 'malformed' | 'missing-pdu', message: string) {
    super(message);
    this.name = 'SmsInboundParseError';
    this.code = code;
  }
}

export interface CmgrRecord {
  /** 27.005 <stat>：0 未读 / 1 已读 / 2 未发送 / 3 已发送 */
  stat: number;
  /** 紧跟元数据行的 PDU hex 串 */
  pdu: string;
}

export interface CmglRecord {
  /** 设备侧存储索引（CMGD 的入参） */
  index: number;
  stat: number;
  pdu: string;
}

export interface CmglParseResult {
  records: CmglRecord[];
  /** 无法解析的记录数（只计数，不阻断其余记录；绝不把坏行当短信） */
  malformed: number;
}

/** 引号感知 CSV 切分（alpha 字段可能含逗号）。 */
function splitCsvQuoted(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuote = false;
  for (const ch of s) {
    if (ch === '"') {
      inQuote = !inQuote;
      cur += ch;
    } else if (ch === ',' && !inQuote) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function parseIntToken(raw: string | undefined): number | null {
  const t = (raw ?? '').trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number.parseInt(t, 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/** PDU 行：偶数长度 hex（真正的结构合法性由 smsPdu 把关）。 */
function isPduLine(line: string): boolean {
  return line.length > 0 && line.length % 2 === 0 && /^[0-9A-Fa-f]+$/.test(line);
}

/**
 * `+CMTI: "ME",7` → 7。
 * 存储介质字符串（SM/ME/…）与引号形态宽容处理；索引必须是非负整数，否则 null。
 */
export function parseCmtiIndex(line: string): number | null {
  const m = /^\+CMTI:\s*"?[^",]*"?\s*,\s*(\d+)\s*$/.exec(String(line ?? '').trim());
  if (!m) return null;
  return parseIntToken(m[1]);
}

/** 在元数据行之后找第一行合法 PDU；遇到下一条元数据/最终结果码即失败。 */
function findPduAfter(lines: readonly string[], start: number, label: string): string {
  for (let i = start; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    if (t === 'OK' || t === 'ERROR' || t.startsWith('+') || t.startsWith('>')) {
      throw new SmsInboundParseError('missing-pdu', `${label} 响应缺少 PDU 行`);
    }
    if (!isPduLine(t)) {
      throw new SmsInboundParseError('malformed', `${label} 的 PDU 行不是合法 hex`);
    }
    return t;
  }
  throw new SmsInboundParseError('missing-pdu', `${label} 响应缺少 PDU 行`);
}

/**
 * `AT+CMGR` 的响应（PDU 模式）：`+CMGR: <stat>,[<alpha>],<length>` + 下一行 PDU。
 * 结构不合法一律抛 typed error（绝不返回空消息/猜号码）。
 */
export function parseCmgrResponse(lines: readonly string[]): CmgrRecord {
  const headerIdx = lines.findIndex((l) => l.trim().startsWith('+CMGR:'));
  if (headerIdx < 0) {
    throw new SmsInboundParseError('malformed', '+CMGR 响应缺少元数据行');
  }
  const tokens = splitCsvQuoted(
    lines[headerIdx].trim().slice('+CMGR:'.length),
  ).map((t) => t.trim());
  const stat = parseIntToken(tokens[0]);
  if (stat === null) {
    throw new SmsInboundParseError('malformed', '+CMGR 元数据 stat 非法');
  }
  const pdu = findPduAfter(lines, headerIdx + 1, '+CMGR');
  return { stat, pdu };
}

/**
 * `AT+CMGL` 的响应（PDU 模式）：每条 `+CMGL: <index>,<stat>,[<alpha>],<length>`
 * 后跟一行 PDU。坏记录只计数，不吞掉后续合法记录。
 */
export function parseCmglResponse(lines: readonly string[]): CmglParseResult {
  const records: CmglRecord[] = [];
  let malformed = 0;
  let i = 0;
  while (i < lines.length) {
    const header = lines[i].trim();
    if (!header.startsWith('+CMGL:')) {
      i++;
      continue;
    }
    const tokens = splitCsvQuoted(header.slice('+CMGL:'.length)).map((t) => t.trim());
    const index = parseIntToken(tokens[0]);
    const stat = parseIntToken(tokens[1]);
    i++;
    while (i < lines.length && lines[i].trim() === '') i++;
    const pduLine = (lines[i] ?? '').trim();
    if (index === null || stat === null || !isPduLine(pduLine)) {
      malformed++;
      continue; // 不消费 pduLine（它可能是下一条 +CMGL 元数据）
    }
    records.push({ index, stat, pdu: pduLine });
    i++;
  }
  return { records, malformed };
}

/* ============================== 控制器 ============================== */

/** 入库行形状（生产 = database.addSms 的入参；测试 = 假库）。 */
export interface InboundSmsRow {
  time: string;
  direction: '接收';
  number: string;
  content: string;
  device_id: string;
  android_id: string;
}

export interface InboundSmsInsertResult {
  id: number;
  isNew: boolean;
}

export type InboundSmsInsert = (row: InboundSmsRow) => InboundSmsInsertResult;

/**
 * 全局新短信事件的正文预览上限（字符）。与手机链桌面 toast 的 100 字口径一致；
 * 全文只留在库里，事件/日志绝不携带。
 */
export const EC20_SMS_PREVIEW_MAX_CHARS = 100;

/**
 * `ec20:sms-arrived` 跨进程载荷（唯一形状出处；type-only 转发进 types.d.ts）。
 * 安全边界：无完整 IMEI（deviceIdMasked 只留尾 4 位）、无全文（preview 已截断）。
 */
export interface Ec20SmsArrivedPayload {
  /** 已持久化的 sms 行 id（渲染层据此取详情/跳转） */
  smsId: number;
  /** 发件号码（库内归一形态；未知 =「未知」） */
  number: string;
  /** 正文预览（至多 EC20_SMS_PREVIEW_MAX_CHARS 字符） */
  preview: string;
  /** 短信时间（SCTS ISO；缺失时 = 入库时刻 ISO） */
  time: string;
  /** D1 display_name（不含完整 IMEI） */
  displayName: string;
  /** 脱敏设备 id（`ec20:` + 尾 4 位掩码；完整 IMEI 绝不跨 IPC） */
  deviceIdMasked: string;
}

/**
 * 入站控制器的新短信窄事件：安全载荷 + 来源标记。
 * `historical=true`（CMGL 补收/重连排空）时宿主不得弹全局横幅/通知（防刷屏）。
 */
export interface Ec20InboundSmsEvent extends Ec20SmsArrivedPayload {
  historical: boolean;
}

/**
 * 短信来源：live = +CMTI 实时指示；drain = CMGL 历史补收（启动/重连/诊断）。
 * 历史来源抑制 push/forward（防一次重连把整箱旧短信逐条弹通知/转发），
 * 法院文书链与建案照跑（旧短信里的 12368 文书链接仍必须处理）。
 */
export type InboundSmsSource = 'live' | 'drain';

export interface SmsInboundControllerDeps {
  /** 完整 IMEI（device_id/android_id 由它派生，不伪造成 Android _id） */
  imei: string;
  /** D1 display_name（推送展示/日志前缀）；缺省尾号兜底 */
  displayName?: string | null;
  /** AT 命令口（生产 = service 的 ready 守卫包装；测试 = 假件） */
  command: (cmd: string, opts?: CommandOptions) => Promise<AtCommandResult>;
  insertSms: InboundSmsInsert;
  /** 共享 afterNewSms 的三连动作（生产 = pusher/courtPdfDownloader；测试 = 假件） */
  pushNotification: SmsPipelineDeps['pushNotification'];
  forwardSmsViaRules: SmsPipelineDeps['forwardSmsViaRules'];
  processCourtLinks: SmsPipelineDeps['processCourtLinks'];
  /**
   * P1-S2c：新短信窄事件（全局横幅数据源）。只在**完整消息首次持久化成功后**
   * （result.isNew）触发一次；重投/已存在/入库失败均不触发。drain 历史补收也
   * 触发，但 historical=true——宿主据此不弹横幅（防启动/重连排空风暴）。
   * 回调异常被隔离，绝不影响设备侧删除/后续接收；载荷无完整 IMEI、无全文。
   */
  onNewInboundSms?: (event: Ec20InboundSmsEvent) => void;
  emitError?: (error: Error) => void;
  log?: SmsPipelineLog;
  /**
   * EC20 转发规则开关：**缺省 false**（P1-4 红线）。转发链路仍会经
   * `lcm.npaicu.cn` 第三方代理，违反架构宪法第 1 条，**在用户裁决前不得启用**。
   * 显式 true 也只对 live 消息生效；drain 历史补收永不转发。
   */
  forwardEnabled?: boolean;
  /** 多段组装器/解码器/时钟可注入（单测表驱动；生产缺省真实实现） */
  assembler?: MultipartAssembler;
  decode?: (pdu: string) => DecodedSms;
  now?: () => number;
  /** 服务 stop/reinit 后为 false：在途任务不得再写库/删设备侧消息 */
  isAlive?: () => boolean;
  /** 日志前缀（缺省 = displayName；绝不使用完整 IMEI） */
  logSerial?: string;
}

export interface SmsInboundController {
  /** 配置 PDU 模式/新消息指示后补收存量；幂等（服务每次 ready 调一次） */
  start(): Promise<void>;
  /** 仅补收（诊断/测试）；与 CMTI 读取共用串行队列 */
  drain(): Promise<void>;
  /** AtEngine.onUrc 的入口（非 CMTI 忽略；永不抛出） */
  handleUrc(e: UrcEvent): Promise<void>;
  dispose(): void;
}

/** 未完成组的设备侧索引登记上限（防异常设备无限占内存）。 */
const PENDING_GROUP_CAP = 512;
/** 已完成组墓碑上限（重投清理用；只影响内存，不影响正确性）。 */
const DURABLE_GROUP_CAP = 1024;
/** 入库失败待重试组上限。 */
const FAILED_GROUP_CAP = 256;

/**
 * 未到齐多段组的登记：设备侧索引 + 来源。
 * 来源一旦有任一分片来自 drain，整组按历史消息处理（不 push/forward），
 * 避免「先补收一段、再实时到一段」的长短信在重连窗口触发半截通知。
 */
interface PendingGroup {
  indices: Set<number>;
  source: InboundSmsSource;
}

interface FailedGroup {
  message: DecodedSms;
  indices: number[];
  source: InboundSmsSource;
}

/** 内容哈希长度（hex 字符）：64 bit，足以消除同秒同发件人的正文碰撞。 */
const CONTENT_HASH_LEN = 16;

/**
 * 确定性内容哈希（SHA-256 前 64 bit）。只用于幂等键，零 IO、无随机源。
 * 为什么必须是**确定性**的：同一 PDU 重投/重连补收必须命中同一个 android_id，
 * 否则会重复入库；而只用 SCTS+from 会让同秒两条不同短信互相吞掉。
 */
function contentHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, CONTENT_HASH_LEN);
}

/** 事件预览（纯函数）：只截前 N 个字符；全文绝不进入事件/日志。 */
function previewSmsText(text: string): string {
  const s = typeof text === 'string' ? text : '';
  return s.length > EC20_SMS_PREVIEW_MAX_CHARS
    ? s.slice(0, EC20_SMS_PREVIEW_MAX_CHARS)
    : s;
}

/**
 * 稳定 android_id 种子（`scts|from|hash[|ref|total]`）：
 *  - 单段：`<scts>|<from>|<contentHash>`；
 *  - 多段完成：`<scts>|<from>|<contentHash>|<ref>|<total>`（seq 不参与——分片到达
 *    顺序不影响幂等键；hash 取拼齐后的全文，重投同样稳定）。
 * SCTS 缺失时落 `no-scts`；from 缺失落 `unknown`，绝不生成随机键。
 */
export function inboundSmsSeed(
  message: DecodedSms,
  group?: { ref: number; total: number } | null,
): string {
  const scts = message.sentAtIso || 'no-scts';
  const from = message.from || 'unknown';
  const hash = contentHash(message.text ?? '');
  if (group) return `${scts}|${from}|${hash}|${group.ref}|${group.total}`;
  if (message.concat) {
    return `${scts}|${from}|${hash}|${message.concat.ref}|${message.concat.seq}`;
  }
  return `${scts}|${from}|${hash}`;
}

export function createSmsInboundController(deps: SmsInboundControllerDeps): SmsInboundController {
  const imei = String(deps.imei ?? '').trim();
  if (!imei) throw new Error('EC20 入站短信控制器需要 IMEI');
  const deviceId = ec20DeviceId(imei);
  // 事件用脱敏设备 id：保留 ec20: 命名域 + 只留尾 4 位（完整 IMEI 绝不跨进程）
  const deviceIdMasked = `ec20:${maskImei(imei)}`;
  const label = String(deps.displayName ?? '').trim() || ec20DisplayName(imei);
  const logSerial = String(deps.logSerial ?? '').trim() || label;
  const log = deps.log ?? console;
  const assembler = deps.assembler ?? createMultipartAssembler();
  const decode = deps.decode ?? decodeSmsPdu;
  const now = deps.now ?? Date.now;
  const alive = deps.isAlive ?? (() => true);
  /** P1-4：缺省关闭；只有显式 true 才允许 live 消息走转发规则 */
  const forwardEnabled = deps.forwardEnabled === true;

  let disposed = false;
  let started = false;
  /** 串行队列：start/drain/CMTI 读取严格互斥（AT 单飞之外的业务顺序）。 */
  let queue: Promise<void> = Promise.resolve();
  /** 未到齐组的设备侧索引 + 来源：groupKey → {indices, source} */
  const pendingGroups = new Map<string, PendingGroup>();
  /** 已完成且入库成功的组（重投时只重试删除） */
  const durableGroups = new Set<string>();
  /** 入库失败的完整组（重投时重试入库，绝不静默丢消息） */
  const failedGroups = new Map<string, FailedGroup>();

  function report(message: string, error?: unknown): void {
    const detail = error instanceof Error ? error.message : error == null ? '' : String(error);
    try {
      log.error(`[${logSerial}] ${message}`, detail);
    } catch {
      /* 日志出口异常绝不影响接收链 */
    }
  }

  function capSet(set: Set<string>, max: number): void {
    while (set.size > max) {
      const first = set.values().next().value;
      if (first === undefined) break;
      set.delete(first);
    }
  }

  function capMap<T>(map: Map<string, T>, max: number): void {
    while (map.size > max) {
      const first = map.keys().next().value;
      if (first === undefined) break;
      map.delete(first);
    }
  }

  function expirePending(): void {
    try {
      assembler.dropExpired(now());
    } catch (e) {
      report('多段残片清理失败', e);
    }
  }

  function enqueue(task: () => Promise<void>): Promise<void> {
    const run = queue.then(() => {
      if (disposed || !alive()) return;
      return task();
    });
    const observed = run.catch((e) => {
      report('入站短信任务异常', e);
    });
    queue = observed;
    return observed;
  }

  async function command(cmd: string): Promise<AtCommandResult> {
    if (disposed || !alive()) {
      return { status: 'rejected', lines: [], errorCode: 'NOT-READY' };
    }
    try {
      return await deps.command(cmd);
    } catch (e) {
      report(`${cmd} 调用异常`, e);
      return {
        status: 'io-error',
        lines: [],
        errorCode: e instanceof Error ? e.message : String(e),
      };
    }
  }

  /** 构造入库行（时间/方向/号码/幂等键口径唯一出处）。 */
  function buildRow(message: DecodedSms, group: { ref: number; total: number } | null): InboundSmsRow {
    const time = message.sentAtIso || new Date(now()).toISOString();
    const rawFrom = String(message.from ?? '').trim();
    // 与 EC20 store 的号码口径一致：能归一则归一到全库统一形态；短信发件人可能是
    // 字母短号（如 BANK），归一为空时保留原串；真的空才写「未知」。
    const number = normalizePhoneNumber(rawFrom) || rawFrom || '未知';
    return {
      time,
      direction: '接收',
      number,
      content: message.text,
      device_id: deviceId,
      android_id: ec20AndroidId(imei, 'sms', inboundSmsSeed(message, group)),
    };
  }

  function runPipeline(row: InboundSmsRow, id: number, source: InboundSmsSource): void {
    const live = source === 'live';
    try {
      // P1-1：pipeline serial/logSerial/court 标签一律用 display_name。
      // DB 行（row.device_id / android_id）保持 `ec20:<IMEI>` 的内部口径，
      // 但绝不把该裸串交给推送/转发/法院日志（完整 IMEI 泄漏面）。
      afterNewSms(
        label,
        {
          id,
          number: row.number,
          content: row.content,
          displayTime: new Date(row.time).toLocaleString(),
          direction: '接收',
          // P1-3：历史补收只保留法院链/建案；P1-4：转发默认关闭且只对 live 生效
          push: live,
          forward: live && forwardEnabled,
          court: true,
          // 2026-12-01 签收回执卡：来源透传给法院链（仅 live 自动签收，drain 不签收）。
          source,
        },
        {
          pushNotification: deps.pushNotification,
          forwardSmsViaRules: deps.forwardSmsViaRules,
          processCourtLinks: deps.processCourtLinks,
          resolveDeviceLabel: () => label,
          emitError: deps.emitError,
          log,
          logSerial,
        },
      );
    } catch (e) {
      // afterNewSms 内部已隔离动作异常；这是最后防线（绝不阻断设备侧删除）
      report('短信后处理失败', e);
    }
  }

  /**
   * P1-S2c：完整消息首次持久化成功后广播窄事件。
   * 只在 isNew 时调用；drain 也发，但 historical=true 由宿主拦截（不弹横幅）。
   * 回调异常绝不外抛——设备侧删除与后续接收必须继续。
   */
  function emitNewInboundSms(
    row: InboundSmsRow,
    smsId: number,
    source: InboundSmsSource,
  ): void {
    const notify = deps.onNewInboundSms;
    if (!notify) return;
    try {
      notify({
        smsId,
        number: row.number,
        preview: previewSmsText(row.content),
        time: row.time,
        displayName: label,
        deviceIdMasked,
        historical: source === 'drain',
      });
    } catch (e) {
      // 日志只带错误消息，不带正文（report 的 detail 由订阅方异常提供）
      report('新短信事件回调失败', e);
    }
  }

  async function deleteIndices(indices: readonly number[]): Promise<void> {
    for (const idx of indices) {
      if (disposed || !alive()) return;
      const res = await command(`AT+CMGD=${idx}`);
      if (res.status !== 'ok') {
        report(`AT+CMGD=${idx} 失败，设备侧消息保留`, res.errorCode ?? res.status);
      }
    }
  }

  /**
   * 完整消息 → 入库 → （isNew 才）共享管线 → 删除设备侧消息。
   * 入库抛错：留在设备侧并登记待重试组（服务重启后靠 android_id 幂等重来）。
   */
  async function persistComplete(
    message: DecodedSms,
    group: { ref: number; total: number } | null,
    key: string | null,
    indices: readonly number[],
    source: InboundSmsSource,
  ): Promise<void> {
    const unique = [...new Set(indices)].sort((a, b) => a - b);
    const row = buildRow(message, group);

    let result: InboundSmsInsertResult;
    try {
      result = deps.insertSms(row);
    } catch (e) {
      if (key) {
        failedGroups.set(key, { message, indices: unique, source });
        capMap(failedGroups, FAILED_GROUP_CAP);
      }
      report(`短信入库失败（idx=${unique.join(',')}）`, e);
      return;
    }

    if (result.isNew) {
      // isNew = 本行第一次持久化：后处理必须恰好跑一次。即使服务在命令读回后
      // 被 stop（alive=false），也不跳过后处理——否则下次重投 isNew=false，
      // 推送/转发/法院链将永久丢失。动作全部注入且 fire-and-forget，不依赖串口。
      runPipeline(row, result.id, source);
      // P1-S2c：持久化成功后的窄事件（全局横幅）。drain 带 historical=true 由宿主拦截。
      emitNewInboundSms(row, result.id, source);
    }

    if (key) {
      durableGroups.add(key);
      capSet(durableGroups, DURABLE_GROUP_CAP);
      failedGroups.delete(key);
      pendingGroups.delete(key);
    }

    if (disposed || !alive()) return;
    await deleteIndices(unique);
  }

  /** 来源合并：任一分片来自历史补收 ⇒ 整组按历史来源处理（不刷屏）。 */
  function mergeSource(a: InboundSmsSource, b: InboundSmsSource): InboundSmsSource {
    return a === 'drain' || b === 'drain' ? 'drain' : 'live';
  }

  function addPendingIndices(key: string, index: number, source: InboundSmsSource): void {
    const existing = pendingGroups.get(key);
    if (existing) {
      existing.indices.add(index);
      existing.source = mergeSource(existing.source, source);
      return;
    }
    pendingGroups.set(key, { indices: new Set([index]), source });
    capMap(pendingGroups, PENDING_GROUP_CAP);
  }

  /** 处理一条已读到的 PDU（CMTI→CMGR = live；CMGL 补收 = drain）。 */
  async function handlePdu(
    index: number,
    pdu: string,
    source: InboundSmsSource,
  ): Promise<void> {
    let message: DecodedSms;
    try {
      message = decode(pdu);
    } catch (e) {
      // 畸形/非 DELIVER：留在设备侧（不猜内容），只记录索引与 typed 原因
      report(`PDU 解码失败（idx=${index}）`, e);
      return;
    }
    if (disposed || !alive()) return;

    let completed: DecodedSms | null;
    try {
      completed = assembler.push(message);
    } catch (e) {
      report(`多段重组失败（idx=${index}）`, e);
      return;
    }
    if (disposed || !alive()) return;

    const concat = message.concat;
    const group = concat ? { ref: concat.ref, total: concat.total } : null;
    const key = multipartGroupKey(message);

    if (!completed) {
      if (!key) {
        // 单段消息组装器必定原样返回；走到这里说明实现/注入件违反契约
        report(`单段消息被重组器丢弃（idx=${index}）`);
        return;
      }
      const retry = failedGroups.get(key);
      if (retry) {
        const indices = [...new Set([...retry.indices, index])];
        await persistComplete(
          retry.message,
          group,
          key,
          indices,
          mergeSource(retry.source, source),
        );
        return;
      }
      if (durableGroups.has(key)) {
        // 已完成组重投（上次删除失败/网关重投）：消息已入库，只补删当前索引
        await deleteIndices([index]);
        return;
      }
      addPendingIndices(key, index, source);
      return;
    }

    const pending = key ? pendingGroups.get(key) : undefined;
    const indices = key ? [...(pending?.indices ?? new Set<number>()), index] : [index];
    const effectiveSource = key ? mergeSource(pending?.source ?? 'live', source) : source;
    await persistComplete(completed, group, key, indices, effectiveSource);
  }

  async function readIndex(index: number): Promise<void> {
    const res = await command(`AT+CMGR=${index}`);
    if (disposed || !alive()) return;
    if (res.status !== 'ok') {
      report(`AT+CMGR=${index} 失败，设备侧消息保留`, res.errorCode ?? res.status);
      return;
    }
    let record: CmgrRecord;
    try {
      record = parseCmgrResponse(res.lines);
    } catch (e) {
      report(`+CMGR 响应解析失败（idx=${index}）`, e);
      return;
    }
    await handlePdu(index, record.pdu, 'live');
  }

  async function drainAll(): Promise<void> {
    const res = await command('AT+CMGL=4');
    if (disposed || !alive()) return;
    if (res.status !== 'ok') {
      report('AT+CMGL=4 补收失败', res.errorCode ?? res.status);
      return;
    }
    const parsed = parseCmglResponse(res.lines);
    if (parsed.malformed > 0) {
      report(`+CMGL 中有 ${parsed.malformed} 条记录无法解析`);
    }
    for (const record of parsed.records) {
      if (disposed || !alive()) return;
      // S2a 只处理入站：27.005 <stat> 0/1 = 未读/已读接收消息；2/3 = 设备侧未发/已发
      // （CMGL=4 会连它们一起返回）。发件箱不归本卡，且 SUBMIT PDU 也不可当 DELIVER 解码。
      if (record.stat !== 0 && record.stat !== 1) continue;
      // 历史来源：启动/重连补收的 backlog 不 push/不转发（只入库 + 法院链）
      await handlePdu(record.index, record.pdu, 'drain');
    }
  }

  function start(): Promise<void> {
    if (disposed) return Promise.resolve();
    if (started) return queue;
    started = true;
    return enqueue(async () => {
      expirePending();
      const cmgf = await command('AT+CMGF=0');
      if (disposed || !alive()) return;
      if (cmgf.status !== 'ok') {
        report('AT+CMGF=0 失败，PDU 模式未启用，短信接收停用', cmgf.errorCode ?? cmgf.status);
        return;
      }
      // <ds>=0：+CDS 续行本波无法安全解析，显式延后（见 constants.ts 注释）
      const cnmi = await command(AT_CNMI_PDU_NO_CDS);
      if (disposed || !alive()) return;
      if (cnmi.status !== 'ok') {
        // 实时指示不可用仍继续补收：离线期间的消息不能因为一条配置失败而丢失
        report('AT+CNMI 配置失败，实时新短信指示不可用', cnmi.errorCode ?? cnmi.status);
      }
      await drainAll();
    });
  }

  function drain(): Promise<void> {
    if (disposed) return Promise.resolve();
    return enqueue(async () => {
      expirePending();
      await drainAll();
    });
  }

  function handleUrc(e: UrcEvent): Promise<void> {
    if (disposed || !alive()) return Promise.resolve();
    if (!e || e.urc !== 'CMTI') return Promise.resolve();
    const index = parseCmtiIndex(e.text);
    if (index === null) {
      report('+CMTI 索引非法，已忽略');
      return Promise.resolve();
    }
    return enqueue(async () => {
      expirePending();
      await readIndex(index);
    });
  }

  function dispose(): void {
    disposed = true;
    pendingGroups.clear();
    durableGroups.clear();
    failedGroups.clear();
  }

  return { start, drain, handleUrc, dispose };
}