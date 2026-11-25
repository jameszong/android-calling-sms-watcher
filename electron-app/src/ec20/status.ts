/**
 * EC20 状态投影与 AT 应答解析（P1-S1，任务书 §3 S1）。
 *
 * 单一出处纪律：
 *  - 状态闭集、注册态标签、CSQ→dBm 换算只在本文件定义；
 *  - IMEI 脱敏与设备显示名复用 D1 store 的 maskImei / ec20DisplayName
 *    （同一套尾号策略，不在这里写第二份）；
 *  - **完整 IMEI 绝不出现在 Ec20Status 里**：只接收原始 IMEI 计算脱敏值；
 *  - 未读到的字段一律 null / 'unknown'——不编造（99 ≠ 0 格信号；
 *    缺 CEREG ≠ 未注册；未读 CPIN ≠ READY）。
 *
 * 零 IO / 零依赖（除 store / db/partyContact 的纯函数）：表驱动可单测。
 */
import { ec20DisplayName, maskImei, type Ec20DeviceRow } from './store';
import { normalizePhoneNumber } from '../db/partyContact';
import {
  deriveSimIdentity,
  projectSimIdentity,
  resolveEffectivePhone,
  type Ec20PhoneSource,
  type Ec20SimIdentityView,
} from './simIdentity';

/* ============================== 状态闭集 ============================== */

/**
 * 服务状态机（任务书 S1）：
 *  absent（没找到模块）→ discovering（枚举串口）→ connecting（打开+初始化）
 *  → ready（可用）；运行中出错走 needs-reinit（close/reopen/replay），
 *  重试耗尽或配置性失败 → error；宿主退出/用户停用 → stopped。
 */
export const EC20_SERVICE_STATES = [
  'absent',
  'discovering',
  'connecting',
  'ready',
  'needs-reinit',
  'error',
  'stopped',
] as const;
export type Ec20ServiceState = (typeof EC20_SERVICE_STATES)[number];

/** +CEREG <stat> 的显示标签（3GPP 27.007 §10.1.28；原始 stat 另行保留）。 */
export type Ec20Registration =
  | 'registered'
  | 'roaming'
  | 'searching'
  | 'denied'
  | 'not-registered'
  | 'unknown';

/** >UI 只消费本形状；完整 IMEI 不在此结构中（只给 imeiMasked）。 */
export interface Ec20Status {
  state: Ec20ServiceState;
  /** D1 设备行 display_name（用户命名优先）或 `EC20 尾号xxxx` 兜底 */
  displayName: string | null;
  /** 脱敏 IMEI（只留尾 4 位）；完整 IMEI 绝不进入状态面 */
  imeiMasked: string | null;
  /**
   * 有效本机号码（完整号码，不脱敏）：CNUM 非空时取 CNUM；
   * 否则取当前 SIM 手工档案；都无 = null。绝不回退到其它设备的号码。
   */
  phone: string | null;
  /** 有效号码来源（cnum 权威 / sim-manual 兜底）；无号码 = null */
  phoneSource: Ec20PhoneSource | null;
  /**
   * 当前 SIM 身份安全视图（`ICCID ••••1234` / `IMSI ••••7890`）。
   * **只含 kind + 尾 4 位**；完整 ICCID/IMSI 绝不跨 IPC。未读到 = null。
   */
  simIdentity: Ec20SimIdentityView | null;
  operator: string | null;
  /** CSQ rssi 0..31；99/未读 = null（绝不落 0） */
  signal: number | null;
  /** 3GPP 27.007 换算：-113 + 2*rssi；signal 为 null 时同样 null */
  signalDbm: number | null;
  /** null = 尚未读到 CEREG（≠ 未注册） */
  registration: Ec20Registration | null;
  /** 原始 stat（0..5），诊断/显示面双口径；null = 未读 */
  registrationStat: number | null;
  atPort: string | null;
  firmware: string | null;
  /** +CPIN 原样值（READY / SIM PIN / …）；null = 未读 */
  sim: string | null;
  lastError: string | null;
  /** 机器可判别错误码（imei-invalid / urc-port-mismatch / …）；正常为 null */
  lastErrorCode: string | null;
  lastSeenMs: number | null;
  /**
   * 每设备通话录音开关（2026-11-25，来自 ec20_devices.record_enabled）。
   * false = 通话/音频/短信照常，但不建 call_recordings / WAV / ASR。
   * 无设备行的快照（absent/stopped）按 schema 默认 true，不伪造“已关闭”。
   */
  recordingEnabled: boolean;
}

export interface Ec20CeregResult {
  stat: number;
  state: Ec20Registration;
}

/* ============================== 解析器（纯函数） ============================== */

/** AT+GSN/AT+CGSN 响应中取第一行纯 15 位数字；其他形态一律 null（不猜）。 */
export function parseImei(lines: readonly string[]): string | null {
  for (const raw of lines) {
    const line = typeof raw === 'string' ? raw.trim() : '';
    if (/^\d{15}$/.test(line)) return line;
  }
  return null;
}

/**
 * +CSQ: <rssi>,<ber> → rssi。
 * 99（未知）、越界值、非数、缺行一律 null——绝不把「未知」说成 0 格信号。
 */
export function parseCsq(lines: readonly string[]): number | null {
  for (const raw of lines) {
    const line = typeof raw === 'string' ? raw.trim() : '';
    if (!line.startsWith('+CSQ:')) continue;
    const first = line.slice('+CSQ:'.length).split(',')[0]?.trim() ?? '';
    if (!/^\d+$/.test(first)) return null;
    const rssi = Number.parseInt(first, 10);
    return rssi >= 0 && rssi <= 31 ? rssi : null;
  }
  return null;
}

/** 3GPP 27.007：dBm = -113 + 2 * rssi（rssi=99 视为未知 → null）。 */
export function csqToDbm(rssi: number | null): number | null {
  return rssi === null || !Number.isInteger(rssi) || rssi < 0 || rssi > 31 ? null : -113 + 2 * rssi;
}

/**
 * +CEREG 解析：查询响应 `+CEREG: <n>,<stat>[,<tac>,<ci>,<AcT>]`；
 * 少数模组回单字段形态。取数值段中第二段（有 n 时）或第一段作 stat。
 * 无响应 / 畸形 → null（未读到 ≠ 未注册）。
 */
export function parseCereg(lines: readonly string[]): Ec20CeregResult | null {
  for (const raw of lines) {
    const line = typeof raw === 'string' ? raw.trim() : '';
    if (!line.startsWith('+CEREG:')) continue;
    const body = line.slice('+CEREG:'.length).trim();
    const numbers = body
      .split(',')
      .map((part) => part.trim())
      .map((part) => (/^-?\d+$/.test(part) ? Number.parseInt(part, 10) : null))
      .filter((n): n is number => n !== null);
    if (numbers.length === 0) return null;
    const stat = numbers.length >= 2 ? numbers[1] : numbers[0];
    return { stat, state: registrationFromStat(stat) ?? 'unknown' };
  }
  return null;
}

/** +CEREG <stat> → 标签（1 本地注册 / 5 漫游注册）；未知值如实落 unknown。 */
export function registrationFromStat(stat: number | null): Ec20Registration | null {
  if (stat === null || !Number.isInteger(stat)) return null;
  switch (stat) {
    case 0:
      return 'not-registered';
    case 1:
      return 'registered';
    case 2:
      return 'searching';
    case 3:
      return 'denied';
    case 4:
      return 'unknown';
    case 5:
      return 'roaming';
    default:
      return 'unknown';
  }
}

/** +COPS: <mode>,<format>,"<operator>",<AcT> → 运营商名；无引号串 → null。 */
export function parseCopsOperator(lines: readonly string[]): string | null {
  for (const raw of lines) {
    const line = typeof raw === 'string' ? raw.trim() : '';
    if (!line.startsWith('+COPS:')) continue;
    const m = /"[^"]*"/.exec(line);
    if (!m) return null;
    const name = m[0].slice(1, -1).trim();
    return name || null;
  }
  return null;
}

/** +CPIN: READY / SIM PIN / … → 原样值（不把 SIM PIN 洗成 READY）。 */
export function parseCpin(lines: readonly string[]): string | null {
  for (const raw of lines) {
    const line = typeof raw === 'string' ? raw.trim() : '';
    if (!line.startsWith('+CPIN:')) continue;
    const value = line.slice('+CPIN:'.length).trim();
    return value || null;
  }
  return null;
}

/**
 * +CNUM 本机号码行解析（3GPP 27.007 §7.12）：
 * `+CNUM: <alpha>,<number>,<type>`，alpha 可空、可省略引号，number 可空。
 *  - 多行（多号 SIM）取第一条**非空**号码；
 *  - 号码统一走 normalizePhoneNumber（全库唯一归一出处）后再返回；
 *  - 空号/缺字段/无 +CNUM 行（ERROR、OK-only）一律 null——**未读取 ≠ 编造号码**。
 * 号码与 IMEI 不同：这里返回完整号码（不做脱敏/掩码）。
 */
export function parseCnum(lines: readonly string[]): string | null {
  for (const raw of lines) {
    const line = typeof raw === 'string' ? raw.trim() : '';
    if (!line.startsWith('+CNUM:')) continue;
    const tokens = splitQuotedCsv(line.slice('+CNUM:'.length));
    if (tokens.length < 2) continue;
    const numberRaw = unquote(tokens[1] ?? '');
    if (!numberRaw) continue;
    const normalized = normalizePhoneNumber(numberRaw);
    // 只有 + / 分隔符而没有数字的脏值不算号码
    if (!/\d/.test(normalized)) continue;
    return normalized;
  }
  return null;
}

/**
 * AT+QCCID（Quectel ICCID）响应：`+QCCID: <digits>`（部分固件带引号）。
 * 只认明确前缀 + 18–22 位纯数字；ERROR/空值/长度不符/杂串一律 null（不猜）。
 * 完整 ICCID 只留在进程内（选 SIM key / 写库），绝不跨 IPC。
 */
export function parseQccid(lines: readonly string[]): string | null {
  for (const raw of lines) {
    const line = typeof raw === 'string' ? raw.trim() : '';
    if (!line.startsWith('+QCCID:')) continue;
    const body = line.slice('+QCCID:'.length).trim();
    const value = body.length >= 2 && body.startsWith('"') && body.endsWith('"')
      ? body.slice(1, -1).trim()
      : body;
    return /^\d{18,22}$/.test(value) ? value : null;
  }
  return null;
}

/**
 * AT+CIMI 响应：EC20 实测为**裸 IMSI 数字行**（无前缀）；少数固件回 `+CIMI: <digits>`。
 * 只认 14–16 位纯数字；ERROR/空值/长度不符/含字母一律 null（不猜）。
 */
export function parseCimi(lines: readonly string[]): string | null {
  for (const raw of lines) {
    const line = typeof raw === 'string' ? raw.trim() : '';
    if (!line) continue;
    if (line.startsWith('+CIMI:')) {
      const value = line.slice('+CIMI:'.length).trim();
      return /^\d{14,16}$/.test(value) ? value : null;
    }
    // 裸数字行是 EC20 的实际形态；长度不符同样 fail closed（不是“继续找下一行”）
    if (/^\d+$/.test(line)) {
      return /^\d{14,16}$/.test(line) ? line : null;
    }
  }
  return null;
}

/** ATI 的 `Revision: xxx` 行 → 固件串；没有 Revision 就不编造（返回 null）。 */
export function parseAtiFirmware(lines: readonly string[]): string | null {
  for (const raw of lines) {
    const line = typeof raw === 'string' ? raw.trim() : '';
    const m = /^Revision:\s*(.+)$/i.exec(line);
    if (m) {
      const value = m[1].trim();
      if (value) return value;
    }
  }
  return null;
}

/** 引号感知 CSV 切分（QURCCFG 的响应很小，不引入通用解析器）。 */
function splitQuotedCsv(body: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuote = false;
  for (const ch of body) {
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

function unquote(token: string): string {
  const t = token.trim();
  return t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1).trim() : t;
}

/**
 * +QURCCFG 读取 `urcport` 的当前值。
 * 兼容两种真机/手册形态：`+QURCCFG: "urcport",usbat` 与 `+QURCCFG: "usbat",4`。
 * 找不到值 → null；未知值原样返回（由服务层 fail-loud 报出实际值）。
 */
export function parseQurcCfgPort(lines: readonly string[]): string | null {
  for (const raw of lines) {
    const line = typeof raw === 'string' ? raw.trim() : '';
    if (!line.startsWith('+QURCCFG:')) continue;
    const tokens = splitQuotedCsv(line.slice('+QURCCFG:'.length))
      .map(unquote)
      .filter((t) => t.length > 0);
    const values = tokens.filter((t) => t.toLowerCase() !== 'urcport');
    const known = values.find((t) => /^(usbat|usbmodem|uart\d+)$/i.test(t));
    if (known) return known;
    const nonNumeric = values.find((t) => !/^\d+$/.test(t));
    if (nonNumeric) return nonNumeric;
  }
  return null;
}

/* ============================== 投影 ============================== */

export interface Ec20StatusInput {
  state: Ec20ServiceState;
  /** 原始 IMEI（只用于计算脱敏值与默认显示名；不进入输出） */
  imei: string | null;
  /** D1 设备行（显示名/号码/最后 seen 的唯一来源） */
  device?: Ec20DeviceRow | null;
  /**
   * 有效本机号码（服务层用 resolveEffectivePhone 计算后传入）。
   * 未提供（undefined）时兼容旧调用：退回 device.phone_number 并视为 CNUM。
   * 显式 null = 当前无有效号码（不触发 device 回退）。
   */
  phone?: string | null;
  phoneSource?: Ec20PhoneSource | null;
  /** 当前 SIM 身份安全视图（只含 kind+尾 4 位）；服务层投影后传入。 */
  simIdentity?: Ec20SimIdentityView | null;
  operator?: string | null;
  signal?: number | null;
  registrationStat?: number | null;
  atPort?: string | null;
  firmware?: string | null;
  sim?: string | null;
  lastError?: string | null;
  lastErrorCode?: string | null;
  lastSeenMs?: number | null;
  /** 显式覆盖录音开关；缺省从 device.record_enabled 投影（无设备行 = true）。 */
  recordingEnabled?: boolean;
}

export function projectEc20Status(input: Ec20StatusInput): Ec20Status {
  const imei = typeof input.imei === 'string' && input.imei ? input.imei : null;
  const device = input.device ?? null;
  const signal = input.signal ?? null;
  const registrationStat = input.registrationStat ?? null;
  const phoneProvided = input.phone !== undefined || input.phoneSource !== undefined;
  const phone = phoneProvided ? (input.phone ?? null) : (device?.phone_number ?? null);
  const phoneSource = input.phoneSource !== undefined
    ? input.phoneSource
    : phone
      ? 'cnum'
      : null;
  return {
    state: input.state,
    displayName: device?.display_name ?? (imei ? ec20DisplayName(imei) : null),
    imeiMasked: imei ? maskImei(imei) : null,
    phone,
    phoneSource,
    simIdentity: input.simIdentity ?? null,
    operator: input.operator ?? null,
    signal,
    signalDbm: csqToDbm(signal),
    registration: registrationFromStat(registrationStat),
    registrationStat,
    atPort: input.atPort ?? null,
    firmware: input.firmware ?? null,
    sim: input.sim ?? null,
    lastError: input.lastError ?? null,
    lastErrorCode: input.lastErrorCode ?? null,
    lastSeenMs: input.lastSeenMs ?? device?.last_seen_ms ?? null,
    recordingEnabled: input.recordingEnabled ?? (device ? device.record_enabled === 1 : true),
  };
}

/** 未启动/已停用的快照（IPC 在服务尚未 start 时也返回合法形状）。 */
export function ec20StoppedStatus(): Ec20Status {
  return projectEc20Status({ state: 'stopped', imei: null });
}

/* ============================== 设备列表视图（ec20:list） ============================== */

/**
 * 设备列表视图（`ec20:list` 的唯一对外形状）：
 * **只带脱敏 IMEI（尾 4 位）**，完整 IMEI 绝不跨 IPC。
 * 缺席/离线设备同样可列——lastAtPort/lastSeenMs 是历史值，不代表当前在线。
 */
export interface Ec20DeviceView {
  imeiMasked: string;
  displayName: string;
  /** 有效本机号码（CNUM 优先，SIM 手工档案兜底；完整号码不脱敏） */
  phoneNumber: string | null;
  /** 有效号码来源；无号码 = null */
  phoneSource: Ec20PhoneSource | null;
  /** SIM 身份安全视图（只含 kind+尾 4 位）；未登记/未读到 = null */
  simIdentity: Ec20SimIdentityView | null;
  firmware: string | null;
  lastAtPort: string | null;
  lastSeenMs: number;
  /** 连接开关（设备管理「连接」） */
  enabled: boolean;
  /** 每设备通话录音开关（2026-11-25；与 enabled 独立） */
  recordingEnabled: boolean;
}

/**
 * SIM 投影输入（服务/离线列表共用）：
 *  - `profilePhone`：该设备最近使用的 SIM（ec20_devices.iccid）对应档案里的手工号码；
 *  - `identity`：当前活动设备的进程内身份视图（可覆盖行里持久化的 ICCID 诊断值）。
 * 两者都缺省时退化为「只看设备行」：号码来源按 CNUM、身份从 row.iccid 推导（脱敏）。
 */
export interface Ec20DeviceSimProjection {
  profilePhone?: string | null;
  identity?: Ec20SimIdentityView | null;
}

/** D1 设备行 → IPC 视图（脱敏唯一出处 = maskImei；enabled 0/1 → boolean）。 */
export function projectEc20DeviceView(
  row: Ec20DeviceRow,
  sim?: Ec20DeviceSimProjection | null,
): Ec20DeviceView {
  const identity =
    sim && sim.identity !== undefined
      ? sim.identity
      : projectSimIdentity(deriveSimIdentity(row.iccid, null));
  const effective = resolveEffectivePhone({
    cnumPhone: row.phone_number,
    simPhone: sim?.profilePhone ?? null,
  });
  return {
    imeiMasked: maskImei(row.imei),
    displayName: row.display_name,
    phoneNumber: effective.phone,
    phoneSource: effective.source,
    simIdentity: identity,
    firmware: row.firmware ?? null,
    lastAtPort: row.last_at_port ?? null,
    lastSeenMs: row.last_seen_ms,
    enabled: row.enabled === 1,
    recordingEnabled: row.record_enabled === 1,
  };
}

/**
 * `ec20:list` 的返回形状（IPC 五层契约：types.d.ts type-only 转发本类型）。
 * 失败时 devices 恒为空数组 + error（绝不回半份列表让人误以为设备丢了）。
 */
export type Ec20DeviceListEnvelope =
  | { ok: true; devices: Ec20DeviceView[] }
  | { ok: false; devices: Ec20DeviceView[]; error: string };

/* ============================== IPC 信封 ============================== */

/**
 * `ec20:status` 的返回形状（IPC 五层契约：types.d.ts type-only 转发本类型）。
 * 服务未启动/设备缺席时仍返回合法 status（state='stopped'/'absent'），不 reject。
 */
export type Ec20StatusEnvelope =
  | { ok: true; status: Ec20Status }
  | { ok: false; status: Ec20Status; error: string };

/** `ec20:reconnect` 的返回形状：失败也带当前快照，永不 reject。 */
export interface Ec20ReconnectResult {
  ok: boolean;
  status: Ec20Status;
  error: string | null;
}