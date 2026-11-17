/**
 * B2（老机型兼容，2026-11-13）：辅助 APK 的 PC 端读取客户端（src/helper/helperClient.ts）。
 *
 * 背景：Android 9 上 adb shell 无 READ_SMS/READ_CALL_LOG（任务书 §1.1），L 线的
 * 通知栏/telephony 兜底只覆盖「实时增量」，历史短信/通话记录与**发送的短信**取不到。
 * B1 已构建并安装只读辅助 APK（helper-apk/ExportProvider.java）：
 *  - authority `com.zongxin.androidphonemonitor.helper.exports`，exported Provider，
 *    query 只放行 shell/root UID，clearCallingIdentity 后以 APK 自身权限读系统 provider；
 *  - `/sms`（_id,date,type,address,body）、`/calllog`（_id,date,type,number,duration,name）
 *    固定投影、每次最多 200 行（`_id ASC`），增量靠 selection `_id > cursor`；
 *  - `/status` 聚合一行：sms_max_id,sms_count,call_max_id,call_count；查询失败侧记 -1。
 * MIUI 12 权限中心仍拦截数据查询，需用户在手机端一次性授权（B1 真机实证）——
 * 授权前 status 全 -1 / 查询 0 行，本模块**绝不伪造数据**，如实报 providerOk=false。
 *
 * **B2 微修（2026-11-13 真机实证，用户手动授权后）**：MIUI 12 会**按侧**拒绝 `/status`
 * 的聚合（实测 `sms_max_id=130, sms_count=129, call_max_id=-1, call_count=-1`），而
 * `/calllog` 逐行查询完全正常（113 行、type 1/3/5 俱在）——只看 status 会把通话侧误判
 * 成「不可读」，deviceCompat 的 overlay 便永不把 callLogHistory 升级为 via='helper'，
 * 老机型的话单历史/实时增量整个通道被白白放弃。现按侧取证：status 某侧 max<0/null ⇒
 * 补一次 `_id DESC` 逐行查询定该案（逐行读通 ⇒ 该侧 ok，max 取真值、空表记 0；
 * SecurityException/命令失败 ⇒ 该侧不 ok），证据面 additively 暴露 `smsOk`/`callOk`，
 * `providerOk` = 至少一侧 ok；reason 如实写「通话侧 status 聚合不可用，逐行可读」。
 *
 * 分层（IO 与纯函数分离，红线）：
 *  - 纯函数：parseHelperStatus / parseHelperRows / mapSmsRow / mapCallRow（零依赖，
 *    content query 输出格式进、与既有 parseSmsLog/parseCallLog **同形状**的 logData 出；
 *    脏行永不抛）；
 *  - IO：probeHelper / queryHelperSms / queryHelperCalls / queryHelperSmsMaxId /
 *    queryHelperCallsMaxId（后两者=probeHelperSideByRows 的 max 薄转发）—— 只发
 *    `pm path` 与 `content query` **只读**命令（严禁 insert/delete/update；APK 侧
 *    本来就抛 UnsupportedOperationException），runAdb 注入（形状与
 *    deviceCompatProbe.ProbeRunAdb 一致，单测零真实设备）。
 *
 * 分页纪律（A9 `content` 工具无 --limit）：每页 `--where '_id > <cursor>'`，
 * cursor = 本页 max(_id)，页满 200 继续、不足 200 / 空集 / 取消 ⇒ 停；cursor 数字
 * 校验后才拼进命令（防注入）；「游标不前进」硬停防设备端异常形态死循环；
 * maxPages 总量兜底（默认 1000 页 = 20 万行，触顶如实带 error 返回，不静默截断）。
 *
 * 能力判定归 deviceCompat.ts（applyHelperOverlay / historyReadViaHelper 唯一出处）；
 * 本文件只产证据与数据，不做「用不用 helper」的决策。
 */
import {
  classifyContentQueryFailure,
  type HelperProbeResult,
} from '../deviceCompat';
import { quoteShellArg, looksDeviceError } from '../callAudio/miuiRecorder';

/* ==================== 常量（与 B1 APK 契约逐字对齐） ==================== */

export const HELPER_PACKAGE = 'com.zongxin.androidphonemonitor.helper';
export const HELPER_AUTHORITY = 'com.zongxin.androidphonemonitor.helper.exports';
export const HELPER_SMS_URI = `content://${HELPER_AUTHORITY}/sms`;
export const HELPER_CALLLOG_URI = `content://${HELPER_AUTHORITY}/calllog`;
export const HELPER_STATUS_URI = `content://${HELPER_AUTHORITY}/status`;

/** 投影（列名顺序 = provider 固定投影顺序 = content query 输出顺序，解析锚定用） */
export const HELPER_SMS_COLUMNS = ['_id', 'date', 'type', 'address', 'body'] as const;
export const HELPER_CALLLOG_COLUMNS = ['_id', 'date', 'type', 'number', 'duration', 'name'] as const;
export const HELPER_STATUS_COLUMNS = ['sms_max_id', 'sms_count', 'call_max_id', 'call_count'] as const;

/** provider 单页行数上限（B1 ExportProvider.PAGE_LIMIT 的 PC 侧镜像，分页终止判据） */
export const HELPER_PAGE_LIMIT = 200;

/** 分页总量兜底（页）：触顶 ⇒ 带 error 早停（绝不静默丢数据，游标可续） */
const HELPER_MAX_PAGES = 1000;

/* ==================== 注入的 adb 执行器 ==================== */

/**
 * 与 deviceCompatProbe.ProbeRunAdb 同一形状的注入面（args 为 `adb -s <serial>`
 * 之后的参数数组；ok = 退出码 0）。此处独立声明避免 IO 模块互相 import 成环；
 * 结构类型一致，生产适配器（makeRunAdbProbeAdapter）两侧通用。
 */
export type HelperRunAdb = (
  serial: string,
  args: string[],
  timeoutSec?: number,
) => Promise<{ ok: boolean; output: string }>;

/** 单条命令超时（秒）：pm path 轻，status/分页数据量适中 */
const TIMEOUT_PM_SEC = 8;
const TIMEOUT_STATUS_SEC = 10;
const TIMEOUT_PAGE_SEC = 20;

/* ==================== 纯函数：输出解析 ==================== */

export interface HelperStatusFields {
  smsMaxId: number | null;
  smsCount: number | null;
  callMaxId: number | null;
  callCount: number | null;
}

/**
 * 解析 `/status` 输出（Row:0 一行四字段）。-1 **保留原值**（未授权/聚合失败的设备侧
 * 记号；probeHelper 负责归一成 null 并下 providerOk 判定）。
 * 缺键/'null'/非数字 ⇒ null；整串无 Row 行 ⇒ 四 null。永不抛。
 */
export function parseHelperStatus(output: string | null | undefined): HelperStatusFields {
  const line = firstRowLine(output);
  const pick = (key: string): number | null => {
    if (!line) return null;
    const m = new RegExp(`\\b${key}=(-?\\d+)\\b`).exec(line);
    if (!m) return null;
    const v = Number(m[1]);
    return Number.isSafeInteger(v) ? v : null;
  };
  return {
    smsMaxId: pick('sms_max_id'),
    smsCount: pick('sms_count'),
    callMaxId: pick('call_max_id'),
    callCount: pick('call_count'),
  };
}

export type HelperRowMap = Record<string, string>;

/** 剥 `Row: <n> ` 前缀（容忍 `Row:0`/`Row: 0`/空白差异）后的数据串；非 Row 行 ⇒ null */
function rowBody(line: string): string | null {
  const m = /^Row:\s*\d+\s+([\s\S]*)$/.exec(line.replace(/\r$/, ''));
  return m ? m[1] : null;
}

function firstRowLine(output: string | null | undefined): string | null {
  if (typeof output !== 'string' || !output) return null;
  for (const raw of output.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (rowBody(line) !== null) return line;
  }
  return null;
}

/** 列名进正则前转义（列名来自本模块常量，仍按不可信输入处理） */
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 解析分页数据行（content query `Row:N key=value, key=value, …` 形态）。
 * 值可为空（`body=`）；值内可含逗号——按投影列序锚定「下一个 `, <col>=` 标记」切分
 * （与既有 parseSmsLogs 的 `date=… type=… address=… body=…` 正则同一思路，泛化到
 * 任意列序；末列贪婪到行尾）。标记不齐 ⇒ 回落 `', '` 分段 key=value 部分解析
 * （宁要部分值不丢行）；整行没有任何 kv ⇒ 脏行跳过。**永不抛**。
 */
export function parseHelperRows(
  output: string | null | undefined,
  columns: readonly string[],
): HelperRowMap[] {
  const out: HelperRowMap[] = [];
  if (typeof output !== 'string' || !output || columns.length === 0) return out;
  const marker = new RegExp(
    columns
      .map((c, i) => (i < columns.length - 1
        ? `${escapeRe(c)}=([\\s\\S]*?),\\s`
        : `${escapeRe(c)}=([\\s\\S]*)$`))
      .join(''),
  );
  for (const raw of output.split('\n')) {
    const body = rowBody(raw);
    if (body === null) continue;
    const m = marker.exec(body);
    if (m) {
      const row: HelperRowMap = {};
      columns.forEach((col, i) => {
        row[col] = (m[i + 1] ?? '').trim();
      });
      out.push(row);
      continue;
    }
    // 回落：', ' 分段（值里的 ', ' 会被切碎，但缺列/异形行至少保住已知键）
    const row: HelperRowMap = {};
    for (const piece of body.split(', ')) {
      const eq = piece.indexOf('=');
      if (eq > 0) row[piece.slice(0, eq).trim()] = piece.slice(eq + 1).trim();
    }
    if (Object.keys(row).length > 0) out.push(row);
  }
  return out;
}

/** `content query` 对 NULL 列打出的字面 'null'/缺失 ⇒ 空串（与既有 'null' 处理同口径） */
function clean(v: string | undefined): string {
  if (v === undefined || v === null) return '';
  return v === 'null' ? '' : v;
}

/** _id 仅认纯数字非负整数串；其余 ⇒ null（分页游标与 android_id 的唯一取值口） */
export function parseHelperId(raw: string | undefined): string | null {
  const s = (raw ?? '').trim();
  if (!/^\d+$/.test(s)) return null;
  return Number.isSafeInteger(Number(s)) ? s : null;
}

/* ==================== 纯函数：与既有 parseSmsLog/parseCallLog 同形状的行映射 ==================== */

/** deviceMonitor.parseSmsLog 的返回形状（字段名逐一对齐，消费方零分叉） */
export interface HelperSmsLogData {
  _id: string | null;
  date: string;
  type: string;
  /** = address（系统短信列名；与 parseSmsLog 的 number 键同名对齐） */
  number: string;
  body: string;
  direction: string;
  formatted_time: string;
  formatted_display_time: string;
  /** 设备原始 date epoch ms（内部字段，供阶段 maxDate；缺/非数字 ⇒ null，语义同 _rawDate） */
  rawDate: number | null;
}

/** deviceMonitor.parseCallLog 的返回形状（+ name 列：B1 投影有，calls 表无此列仅透传备查） */
export interface HelperCallLogData {
  _id: string | null;
  date: string;
  type: string;
  number: string;
  duration: string;
  name: string;
  direction: string;
  formatted_duration: string;
  formatted_time: string;
  formatted_display_time: string;
  rawDate: number | null;
}

const SMS_DIRECTION: Record<string, string> = { '1': '接收', '2': '发送' };
const CALL_DIRECTION: Record<string, string> = { '1': '呼入', '2': '呼出', '3': '未接', '5': '拒接' };

function formatDatePair(rawDate: number | null): { iso: string; display: string } {
  if (rawDate === null) return { iso: '', display: '' };
  const d = new Date(rawDate);
  return { iso: d.toISOString(), display: d.toLocaleString('zh-CN') };
}

function toRawDate(dateStr: string): number | null {
  if (!/^-?\d+$/.test(dateStr)) return null;
  const n = Number(dateStr);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * content query 行 → 与 parseSmsLog 同形状 logData。
 * 方向口径逐字照抄 parseSmsLog（typeMap['1'/'2']，其余 `其他(<type>)`）；
 * 'null' 洗成空串；_id 仅认纯数字。
 */
export function mapSmsRow(row: HelperRowMap): HelperSmsLogData {
  const date = clean(row.date);
  const type = clean(row.type);
  const rawDate = toRawDate(date);
  const { iso, display } = formatDatePair(rawDate);
  return {
    _id: parseHelperId(row._id),
    date,
    type,
    number: clean(row.address),
    body: clean(row.body),
    direction: SMS_DIRECTION[type] || `其他(${type})`,
    formatted_time: iso,
    formatted_display_time: display,
    rawDate,
  };
}

/** 秒 → 'h:mm:ss'（与 parseCallLogs/parseCallLog 的 duration 格式逐字同口径） */
function formatDurationHms(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec) || sec < 0) return '';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec) % 60;
  const h = Math.floor(m / 60);
  return `${h}:${(m % 60).toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
}

/**
 * content query 行 → 与 parseCallLog 同形状 logData（方向/号码/时长均为设备真实值，
 * B2 红线：不用 live: 兜底的墙钟估算冒充）。duration 非法 ⇒ formatted_duration ''
 * （消费方 `|| '0:00:00'` 兜底，与 provider 链口径一致）。
 */
export function mapCallRow(row: HelperRowMap): HelperCallLogData {
  const date = clean(row.date);
  const type = clean(row.type);
  const rawDate = toRawDate(date);
  const { iso, display } = formatDatePair(rawDate);
  const durStr = clean(row.duration);
  const dur = /^\d+$/.test(durStr) ? Number(durStr) : null;
  return {
    _id: parseHelperId(row._id),
    date,
    type,
    number: clean(row.number),
    duration: durStr,
    name: clean(row.name),
    direction: CALL_DIRECTION[type] || `其他(${type})`,
    formatted_duration: formatDurationHms(dur),
    formatted_time: iso,
    formatted_display_time: display,
    rawDate,
  };
}

/* ==================== IO：取证与分页查询 ==================== */

/** 跑一条命令并兜住一切异常（假件 throw / 适配器 reject ⇒ 视作失败证据，不崩调用方） */
async function runSafe(
  runAdb: HelperRunAdb,
  serial: string,
  args: string[],
  timeoutSec: number,
): Promise<{ ok: boolean; output: string }> {
  try {
    const r = await runAdb(serial, args, timeoutSec);
    return {
      ok: r?.ok === true,
      output: typeof r?.output === 'string' ? r.output : '',
    };
  } catch {
    return { ok: false, output: '' };
  }
}

function firstMeaningfulLine(text: string): string {
  const line = (text || '')
    .split('\n')
    .map((l) => l.replace(/\r$/, '').trim())
    .find(Boolean);
  return (line ?? '').slice(0, 200);
}

/**
 * 一次 helper content query 的失败语义（成功 ⇒ null）。
 * 归类复用 deviceCompat.classifyContentQueryFailure 唯一出处（content 吞异常 exit 0 的坑
 * 与 L-A 同纪律）；'unknown' 类杂音不算失败（与 recognizeQueryFailure 口径一致：
 * 无害告警伴随正常 stdout 时不得把好数据扔掉）。
 */
function queryFailureMessage(r: { ok: boolean; output: string }): string | null {
  const kind = classifyContentQueryFailure(r.output);
  if (kind === 'permission-denied') {
    return '辅助 APK 数据查询被系统权限拦截（需在手机端为辅助 APK 完成读取授权）';
  }
  if (kind === 'provider-error') {
    return `辅助 APK provider 报错：${firstMeaningfulLine(r.output)}`;
  }
  if (!r.ok) {
    if (!r.output.trim() || looksDeviceError(r.output) || /timeout/i.test(r.output)) {
      return '设备无响应或辅助查询超时';
    }
    return `辅助查询失败：${firstMeaningfulLine(r.output)}`;
  }
  return null;
}

/**
 * 探测辅助 APK（能力取证用；deviceCompatProbe 每轮调用，结果进 evidence.helper）。
 * 三步：
 *  1. `pm path <pkg>`：包在不在（exit0 无包路径 ⇒ 未安装；adb 失败/超时/空响应 ⇒
 *     available=false「够不着」，绝不当「未安装」定罪——unknown 不得错报成 unsupported）；
 *  2. 未安装 ⇒ 不再发 status（省一条必败 adb）；
 *  3. `content query /status` 定两侧，再**按侧**补逐行证据（B2 微修 2026-11-13）：
 *     - 某侧 status max ≥0 ⇒ 该侧 ok，直接用 status 读数，零额外 adb——两侧都如此时
 *       命令面与 B2 主波逐字相同（A13/已正常授权设备零回归）；
 *     - 某侧 max<0 / 缺键 ⇒ 发一次 `_id DESC` 逐行查询定该案：读通 ⇒ 该侧 ok（空表
 *       max 记 0，不记 -1 也不谎称未授权），读不通 ⇒ 该侧 ok=false；MIUI 12 实测
 *       「聚合被拒（call_max_id=-1）而 /calllog 逐行可读」正落这一支；
 *     - providerOk = 至少一侧 ok；两侧都不通时：status 有可解析行 ⇒ 未授权文案
 *       （红线：绝不伪造可读），status 连行都没有 ⇒ 如实写 provider 异形；
 *     - 单侧不通不影响另一侧升级（deviceCompat 按 smsOk/callOk 各自 overlay）。
 * 永不 reject（一切异常 ⇒ 对应证据缺失形态）。
 */
export async function probeHelper(
  serial: string,
  runAdb: HelperRunAdb,
): Promise<HelperProbeResult> {
  const trimmed = typeof serial === 'string' ? serial.trim() : '';
  const noFields = { smsMaxId: null, smsCount: null, callMaxId: null, callCount: null };
  if (!trimmed) {
    return { available: false, installed: false, providerOk: false, ...noFields, reason: '无可用通道，未探测辅助 APK' };
  }

  const pm = await runSafe(runAdb, trimmed, ['shell', 'pm', 'path', HELPER_PACKAGE], TIMEOUT_PM_SEC);
  const installed = /package:|\S+\.apk/.test(pm.output);
  let available = false;
  if (installed) available = true;
  else if (pm.ok) available = true; // 设备答了（exit0）但没有包路径 ⇒ 够得着、未安装
  else if (pm.output.trim() && !looksDeviceError(pm.output) && !/timeout/i.test(pm.output)) {
    available = true; // 设备回了非 adb 层错误的文本 ⇒ 够得着
  }
  if (!available) {
    return { available: false, installed: false, providerOk: false, ...noFields, reason: '设备无响应，未能确认辅助 APK 状态' };
  }
  if (!installed) {
    return { available: true, installed: false, providerOk: false, ...noFields, reason: `未安装辅助 APK（${HELPER_PACKAGE}）` };
  }

  const status = await runSafe(
    runAdb, trimmed,
    ['shell', 'content', 'query', '--uri', HELPER_STATUS_URI],
    TIMEOUT_STATUS_SEC,
  );
  const fail = queryFailureMessage(status);
  if (fail) {
    return { available: true, installed: true, providerOk: false, ...noFields, reason: fail };
  }

  const fields = parseHelperStatus(status.output);
  const statusHasRow = [fields.smsMaxId, fields.smsCount, fields.callMaxId, fields.callCount]
    .some((v) => v !== null);
  const norm = (v: number | null): number | null => (v !== null && v >= 0 ? v : null);

  /**
   * 单侧定案：status 给了非负 max ⇒ 直接采信（fromStatus=true，不多烧 adb）；
   * 否则逐行兜底。逐行读通但空表 ⇒ max 0（= 全量可拉的诚实下界，与 B1 status
   * 的「空库 0」契约同值）；读不通 ⇒ ok=false、max=null（overlay 层绝不升级该侧）。
   */
  const decideSide = async (
    maxFromStatus: number | null,
    uri: string,
    columns: readonly string[],
  ): Promise<{ ok: boolean; max: number | null; fromStatus: boolean }> => {
    if (maxFromStatus !== null && maxFromStatus >= 0) {
      return { ok: true, max: maxFromStatus, fromStatus: true };
    }
    const p = await probeHelperSideByRows(trimmed, uri, columns, runAdb);
    return { ok: p.readable, max: p.readable ? (p.maxId ?? 0) : null, fromStatus: false };
  };

  const smsSide = await decideSide(fields.smsMaxId, HELPER_SMS_URI, HELPER_SMS_COLUMNS);
  const callSide = await decideSide(fields.callMaxId, HELPER_CALLLOG_URI, HELPER_CALLLOG_COLUMNS);

  if (!smsSide.ok && !callSide.ok) {
    // 「两侧都拿不到读数」：此时逐行兜底已实际跑过 ⇒ ok=false 是有据的否定，不是不表态。
    // status 有行 ⇒ 未授权（reason 指手机权限中心，红线：不伪造）；
    // status 连可解析行都没有 ⇒ provider 异形，不表态可读。
    return {
      available: true, installed: true, providerOk: false,
      smsOk: false, callOk: false,
      ...noFields,
      reason: statusHasRow
        ? '辅助 APK provider 查询未放行：请在手机「权限中心」为它开启「读取短信信息/读取通话记录」（一次性授权）'
        : '辅助 APK status 未返回可解析数据行，逐行查询也不可读（provider 异常形态，不表态）',
    };
  }

  // reason 如实反映证据出处：靠逐行兜底才确认可的侧、以及整体仍授权却拿不通的侧
  const fellBack: string[] = [];
  if (smsSide.ok && !smsSide.fromStatus) fellBack.push('短信侧');
  if (callSide.ok && !callSide.fromStatus) fellBack.push('通话侧');
  const dead: string[] = [];
  if (!smsSide.ok) dead.push('短信侧');
  if (!callSide.ok) dead.push('通话侧');
  let reason = '辅助 APK 已授权（status 探测可读）';
  if (fellBack.length > 0 || dead.length > 0) {
    const heads: string[] = [];
    if (fellBack.length > 0) heads.push(`${fellBack.join('/')} status 聚合不可用，逐行可读`);
    if (dead.length > 0) heads.push(`${dead.join('/')} status 与逐行查询均不可读`);
    reason = `辅助 APK 已授权（${heads.join('；')}）`;
  }

  return {
    available: true,
    installed: true,
    providerOk: true, // = 至少一侧 ok（按侧真相见 smsOk/callOk，overlay 各自消费）
    smsOk: smsSide.ok,
    callOk: callSide.ok,
    smsMaxId: smsSide.max,
    smsCount: norm(fields.smsCount),
    callMaxId: callSide.max,
    callCount: norm(fields.callCount),
    reason,
  };
}

export interface HelperQueryOpts {
  /** 每页开始前询问（取消/停机）；true ⇒ 停止并返回已收的行（无 error） */
  shouldStop?: () => boolean;
  /** 每页完成后回调（累计行数，本页行数）——供上层限频推进 progress */
  onPage?: (totalRows: number, pageRows: number) => void;
  /** 覆盖总量兜底页数（默认 1000） */
  maxPages?: number;
}

export interface HelperQueryResult<Row> {
  rows: Row[];
  /** 已推进到的游标（本页 max _id；一行未取到 ⇒ null，调用方游标原地不动） */
  maxId: number | null;
  pages: number;
  /** 早停成因（权限/超时/游标不前进/触顶）；正常取完 ⇒ null */
  error: string | null;
}

/** sinceId 归一：仅认非负安全整数，其余（null/undefined/NaN/负数/非数字串）⇒ 0（= 全量） */
function normalizeCursor(sinceId: number | null | undefined): number {
  return typeof sinceId === 'number' && Number.isSafeInteger(sinceId) && sinceId >= 0 ? sinceId : 0;
}

/**
 * 分页拉取核心：`--where '_id > <cursor>'`（cursor 数字校验后内联；A9 content 工具
 * 无 --limit，页窗由 provider 固定 200 行截断），`_id ASC` 为 provider 默认排序。
 * 终止：不足一页 / 空集 / shouldStop / 失败归类 / 游标不前进（硬停） / 触顶（带 error）。
 * error 发生时已收的行照常返回（上层据此「部分入库 + 不写水位」，android_id
 * `helper:` 前缀幂等，下次续拉自动去重）。永不 reject。
 */
async function queryHelperPaged<Row>(
  serial: string,
  uri: string,
  columns: readonly string[],
  sinceId: number | null | undefined,
  runAdb: HelperRunAdb,
  mapRow: (row: HelperRowMap) => Row,
  opts: HelperQueryOpts = {},
): Promise<HelperQueryResult<Row>> {
  const trimmed = typeof serial === 'string' ? serial.trim() : '';
  const rows: Row[] = [];
  let cursor = normalizeCursor(sinceId);
  let lastAdvanced: number | null = null;
  let pages = 0;
  let error: string | null = null;
  const maxPages = typeof opts.maxPages === 'number' && Number.isSafeInteger(opts.maxPages) && opts.maxPages > 0
    ? opts.maxPages
    : HELPER_MAX_PAGES;

  if (!trimmed) return { rows, maxId: null, pages, error: '无可用通道，未发起辅助查询' };

  for (;;) {
    if (opts.shouldStop && opts.shouldStop()) break;
    // `_id > <数字>`：cursor 已过 normalizeCursor 白名单，注入面为零
    const r = await runSafe(
      runAdb, trimmed,
      [
        'shell', 'content', 'query',
        '--uri', uri,
        '--projection', columns.join(':'),
        '--where', quoteShellArg(`_id > ${cursor}`),
      ],
      TIMEOUT_PAGE_SEC,
    );
    pages++;
    const fail = queryFailureMessage(r);
    if (fail) { error = fail; break; }

    const pageRows = parseHelperRows(r.output, columns);
    if (pageRows.length === 0) break; // 本窗空集 ⇒ 取完（含空库正常态）

    let advanced = false;
    for (const row of pageRows) {
      const id = parseHelperId(row._id);
      if (id !== null) {
        const n = Number(id);
        if (n > cursor) { cursor = n; advanced = true; }
      }
      rows.push(mapRow(row));
    }
    if (opts.onPage) opts.onPage(rows.length, pageRows.length);
    if (!advanced) {
      error = '辅助分页游标未前进（设备端返回形态异常），本轮早停';
      break;
    }
    lastAdvanced = cursor;
    if (pageRows.length < HELPER_PAGE_LIMIT) break;
    if (pages >= maxPages) {
      error = `辅助分页达到 ${maxPages} 页上限，本轮停止（可从 _id > ${cursor} 续拉）`;
      break;
    }
  }
  return { rows, maxId: lastAdvanced, pages, error };
}

/**
 * 历史/增量短信分页拉取（`_id > sinceId`）。rows 为 mapSmsRow 形状（含 _id——
 * 调用方以 `'helper:' + _id` 落 android_id；_id 提不出数字的行保留但 _id=null，
 * 由调用方丢弃，绝不写无溯源行）。
 */
export function queryHelperSms(
  serial: string,
  sinceId: number | null | undefined,
  runAdb: HelperRunAdb,
  opts: HelperQueryOpts = {},
): Promise<HelperQueryResult<HelperSmsLogData>> {
  return queryHelperPaged(serial, HELPER_SMS_URI, HELPER_SMS_COLUMNS, sinceId, runAdb, mapSmsRow, opts);
}

/** 历史/增量通话记录分页拉取（形状同上，mapCallRow） */
export function queryHelperCalls(
  serial: string,
  sinceId: number | null | undefined,
  runAdb: HelperRunAdb,
  opts: HelperQueryOpts = {},
): Promise<HelperQueryResult<HelperCallLogData>> {
  return queryHelperPaged(serial, HELPER_CALLLOG_URI, HELPER_CALLLOG_COLUMNS, sinceId, runAdb, mapCallRow, opts);
}

/**
 * 一侧的逐行读通取证（`_id DESC` 单查询）：status 该侧 max<0/null 时的兜底判据，
 * 也是 queryHelperSmsMaxId/queryHelperCallsMaxId 的共同内核。
 *  - readable：命令成功且归类不是权限/provider 失败。**空表（`No result found.`，
 *    真机实测 exit 0）⇒ readable=true、maxId=null**（查通了、只是没数据——与「查不通」
 *    是两件事，红线：不混淆也不伪造）；
 *  - maxId：返回窗内 max(_id)（取全页最大值而非信排序，DESC 只是优化；provider 单页
 *    200 行上限下 DESC 顶行即全表最大）；
 *  - failure：读不通时的成因文本（供 probeHelper 写 reason；不直接面向用户）。
 * ⚠ 解析按**该 uri 的完整固定投影**锚定：B1 provider 无视 `--projection`、恒回自身列
 * （2026-11-13 真机实证 `--projection _id` 仍回 `_id,date,type,number,duration,name`）。
 * 若按 `['_id']` 单列解析，末列贪婪到行尾会把整行吃进 _id ⇒ 数字校验不过 ⇒ max 恒 null。
 */
async function probeHelperSideByRows(
  serial: string,
  uri: string,
  columns: readonly string[],
  runAdb: HelperRunAdb,
): Promise<{ readable: boolean; maxId: number | null; failure: string | null }> {
  const trimmed = typeof serial === 'string' ? serial.trim() : '';
  if (!trimmed) return { readable: false, maxId: null, failure: '无可用通道，未发起辅助查询' };
  const r = await runSafe(
    runAdb, trimmed,
    [
      'shell', 'content', 'query',
      '--uri', uri,
      '--projection', '_id',
      '--sort', quoteShellArg('_id DESC'),
    ],
    TIMEOUT_PAGE_SEC,
  );
  const fail = queryFailureMessage(r);
  if (fail) return { readable: false, maxId: null, failure: fail };
  let max: number | null = null;
  for (const row of parseHelperRows(r.output, columns)) {
    const id = parseHelperId(row._id);
    if (id !== null) {
      const n = Number(id);
      if (max === null || n > max) max = n;
    }
  }
  return { readable: true, maxId: max, failure: null };
}

/**
 * 单次取 max(_id)（status 全 -1/该侧 null 时的游标播种兜底，任务书「用一次 query 取 max」）：
 * `_id DESC` 排序透传 provider，一页 200 行足够。失败/无行 ⇒ null（调用方下轮重试）。
 * 取 max 用全页最大值而非首行——排序仅是优化，值正确性不依赖它。
 * （空表与查不通在本薄转发里同为 null；要区分「读通但空」用 probeHelper 的 smsOk/callOk。）
 */
async function queryHelperMaxId(
  serial: string,
  uri: string,
  columns: readonly string[],
  runAdb: HelperRunAdb,
): Promise<number | null> {
  return (await probeHelperSideByRows(serial, uri, columns, runAdb)).maxId;
}

export function queryHelperSmsMaxId(serial: string, runAdb: HelperRunAdb): Promise<number | null> {
  return queryHelperMaxId(serial, HELPER_SMS_URI, HELPER_SMS_COLUMNS, runAdb);
}

export function queryHelperCallsMaxId(serial: string, runAdb: HelperRunAdb): Promise<number | null> {
  return queryHelperMaxId(serial, HELPER_CALLLOG_URI, HELPER_CALLLOG_COLUMNS, runAdb);
}
