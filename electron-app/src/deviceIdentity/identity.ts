/**
 * 物理设备身份归一——纯函数层（T1，依据设计方案 §2/§3/§7）。
 *
 * 本文件**刻意零 IO**：禁止 import node:fs / node:path / electron / adb.js。
 * 唯一的非标准依赖是 node:crypto（计算 anon 指纹），可被主进程、Vitest、
 * （若以后需要）渲染层安全引用。所有规则在这里一处定义、表驱动测试钉死，
 * 发现层（adbDiscovery.ts）与注册表层（transportRegistry.ts）只负责喂数据。
 *
 * canonical id 两种形态：
 *   android:<RO_SERIALNO>            高置信（序列号交叉验证通过）
 *   anon:<sha1(len前缀(androidId,model,manufacturer)) 前 16 位 hex>  中置信（序列号缺失）
 * 带前缀是为了与旧值（裸 serial、ip:port、mDNS 名）一眼区分，T9 迁移时不可能撞键。
 */
import { createHash } from 'node:crypto';

// ---------------------------------------------------------------------------
// 通用类型
// ---------------------------------------------------------------------------

export type TransportKind = 'usb' | 'wifi-ip' | 'wifi-mdns' | 'unknown';

/** 归一化后的网络端点。host 一律小写；IPv6 host 为 RFC 5952 压缩形式（不带方括号）。 */
export interface Endpoint {
  host: string;
  port: number;
}

export interface MdnsServiceName {
  /** 服务名里内嵌的序列号段（与 ro.serialno 同值，确定性 100%） */
  serial: string;
  /** 随机组：adb 固定 6 位字母数字（[A-Za-z0-9]），每次无线调试会话都变 */
  suffix: string;
}

// ---------------------------------------------------------------------------
// mDNS 服务名解析
// ---------------------------------------------------------------------------

/**
 * `adb-<SERIAL>-<6位随机组>._adb-tls-connect._tcp`（pairing 服务
 * `._adb-tls-pairing._tcp` 不是数据通道，必须拒绝）。
 * 真实规则（adb 生成规则）：随机组是**恰好 6 位字母数字** [A-Za-z0-9]，
 * 不含 `-`/`_`；序列号段允许含 `-`，无法从左切，先剥固定前缀/后缀，
 * 再从**右**找分隔 `-`，右边 6 字符为随机组、左边为序列号。
 */
// 捕获组只到服务后缀前的那个点为止（点写在捕获组外）：adb-(<SERIAL>-<6位组>)._adb-…
const MDNS_SERVICE_NAME_RE = /^adb-(.+)\._adb-tls-connect\._tcp$/;

/**
 * mDNS FQDN 根点形态后缀（T11-A）。部分 adb 版本（真机 SM-G9880/Android 13
 * 实测）会把无线 transport 列成带 DNS 根点的 FQDN：
 *   `adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp.`（末尾多一个点）
 * 不剥这一点则 parseMdnsServiceName 不匹配、SEGMENT_CHAR 不含点 → 整行归
 * unknown（UI 出现"未知通道"），且与 `adb mdns services` 的无尾点同名服务
 * 字符串不等，同址合并失效。
 */
const MDNS_FQDN_ROOT_DOT_SUFFIXES = ['._adb-tls-connect._tcp.', '._adb-tls-pairing._tcp.'] as const;

/**
 * transport serial 的 FQDN 尾点归一（**唯一出处**，发现层与解析层共用）：
 * 仅当串以 mDNS FQDN 根点形态（上述两种服务后缀 + 一个根点）结尾时剥掉
 * **末尾那一个**根点，其余输入原样返回——绝不误伤 ip:port、裸 USB serial、
 * 主机名；`…_tcp..`（双点）这类畸形串不匹配单一根点形态（endsWith 判假），
 * 原样返回，不循环剥。
 */
export function normalizeTransportSerial(serial: string): string {
  if (typeof serial !== 'string') return serial;
  for (const sfx of MDNS_FQDN_ROOT_DOT_SUFFIXES) {
    if (serial.endsWith(sfx)) return serial.slice(0, -1);
  }
  return serial;
}

const SEGMENT_CHAR_RE = /^[A-Za-z0-9_-]+$/;
/** 随机组：恰好 6 位字母数字（无连字符/下划线），{6} 即 adb 固定长度 */
const RANDOM_GROUP_RE = /^[A-Za-z0-9]{6}$/;

/**
 * 解析 mDNS 服务名。合法名（随机组严格 6 位字母数字）返回 `{ serial, suffix }`，
 * 否则 null。
 *
 * 注意「随机组长度变化」的语义（任务书 T1）：6 位是 adb 生成规则固定的，
 * 所以长度不为 6（5 位/7 位，由 RANDOM_GROUP_RE 的 {6} 钉死）的名字**不是
 * 本协议服务名**，必须返回 null；组内出现 `-`/`_` 等非字母数字字符同样不是
 * adb 数据通道服务名，一律 null。
 */
export function parseMdnsServiceName(name: string | null | undefined): MdnsServiceName | null {
  if (typeof name !== 'string') return null;
  // 先过尾点归一（T11-A）：已持久化的尾点旧值再进来时仍须可解析
  const trimmed = normalizeTransportSerial(name.trim());
  const m = MDNS_SERVICE_NAME_RE.exec(trimmed);
  if (!m) return null;

  // 捕获组形如 `<SERIAL>-<6位组>`（点已被正则排除）
  const core = m[1];
  if (!core || !SEGMENT_CHAR_RE.test(core)) return null;

  const splitAt = core.lastIndexOf('-');
  if (splitAt <= 0) return null;
  const serial = core.slice(0, splitAt);
  const suffix = core.slice(splitAt + 1);
  // 序列号段非空（splitAt>0 已保证，字符集由上面的 core 校验覆盖）；
  // 随机组必须恰好 6 位字母数字
  if (!RANDOM_GROUP_RE.test(suffix)) return null;

  return { serial, suffix };
}

// ---------------------------------------------------------------------------
// endpoint 提取与归一化
// ---------------------------------------------------------------------------

/** adb mdns services 行里可能出现的 IPv4/主机名 endpoint（adb 自身只会列出 IP 形式） */
const IPV4_OR_HOST_RE = /^(?:\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}|[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*)$/;
const IPV4_OCTET_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function normalizePort(token: string | undefined): number | null {
  if (!token || !/^\d+$/.test(token)) return null;
  const port = Number(token);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

/**
 * 规范化 IPv6 字面量（输入不带方括号，不含 zone id）。
 * 展开 `::`、小写化、按 RFC 5952 压缩，并将 IPv4-mapped 地址
 * （`::ffff:192.168.1.1`，dotted 或纯 hex 两种写法）解包为对应 IPv4——
 * 同一台无线设备可能分别以 v4 与 v4-mapped v6 两种 endpoint 出现，
 * sameEndpoint 必须把它们判成同址。解析失败返回 null。
 */
function normalizeIPv6(input: string): string | null {
  let addr = input.trim();
  // adb 的 ip:port 端点不带 zone（fe80::1%wlan0）；带 zone 的拿不准，拒绝
  if (addr.includes('%')) return null;

  // 尾部点分十进制（::ffff:192.168.100.175）先转成两个 16 位 hex 组，
  // 之后与普通 IPv6 走同一条展开路径，避免两套计数。
  const lastColon = addr.lastIndexOf(':');
  const tail = lastColon >= 0 ? addr.slice(lastColon + 1) : '';
  const v4m = IPV4_OCTET_RE.exec(tail);
  if (v4m) {
    // 与 normalizeIPv4 同一口径：前导零有八进制歧义，拿不准一律拒绝
    const octets = parseIPv4Octets(tail);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = addr.split('::');
  if (halves.length > 2) return null;
  let groups: string[];
  if (halves.length === 2) {
    const head = halves[0] === '' ? [] : halves[0].split(':');
    const rhs = halves[1] === '' ? [] : halves[1].split(':');
    if (head.some((g) => g === '') || rhs.some((g) => g === '')) return null;
    const missing = 8 - head.length - rhs.length; // '::' 时两半皆空，missing=8 即全零地址
    if (missing < 0) return null;
    groups = [...head, ...new Array<string>(missing).fill('0'), ...rhs];
  } else {
    groups = halves[0] === '' ? [] : halves[0].split(':');
    if (groups.some((g) => g === '')) return null;
  }
  if (groups.length !== 8) return null;
  if (!groups.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  const values = groups.map((g) => parseInt(g, 16));

  // IPv4-mapped（::ffff:a.b.c.d / ::ffff:HHHH:HHHH）解包为 v4 字符串
  if (values.slice(0, 5).every((v) => v === 0) && values[5] === 0xffff) {
    const hi = values[6];
    const lo = values[7];
    // hex 写法天然无前导零歧义；解包结果不会出现前导零（数值直接转十进制）
    return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.');
  }

  // RFC 5952 压缩（去前导零、最长连续全零段用 ::，并列时取最左）
  const hex = values.map((v) => v.toString(16));
  let bestStart = -1;
  let bestLen = 0;
  let runStart = -1;
  for (let i = 0; i <= 8; i += 1) {
    if (i < 8 && values[i] === 0) {
      if (runStart < 0) runStart = i;
    } else if (runStart >= 0) {
      const len = i - runStart;
      if (len > bestLen) {
        bestLen = len;
        bestStart = runStart;
      }
      runStart = -1;
    }
  }
  if (bestLen < 2) return hex.join(':');
  const left = hex.slice(0, bestStart).join(':');
  const right = hex.slice(bestStart + bestLen).join(':');
  return `${left}::${right}`;
}

/**
 * 解析四段点分十进制：逐段越界即拒绝；**前导零一律拒绝**。
 * 前导零检查下沉到这里是唯一出处——裸 IPv4（normalizeIPv4）与
 * v4-mapped IPv6 内嵌点分段（normalizeIPv6）都走本函数，保证同一口径，
 * 避免 [::ffff:192.168.000.175] 这类地址绕过拒绝被错误解包。
 */
function parseIPv4Octets(input: string): number[] | null {
  const m = IPV4_OCTET_RE.exec(input);
  if (!m) return null;
  const tokens = [m[1], m[2], m[3], m[4]];
  // 前导零有八进制歧义（POSIX inet_aton 把 010 当 8，Windows/WSA 又按十进制），
  // 拿不准一律视为不可解析（single "0" 合法）——宁可漏并，不可错并。
  if (tokens.some((t) => t.length > 1 && t.startsWith('0'))) return null;
  const octets = tokens.map((s) => parseInt(s, 10));
  if (octets.some((o) => o > 255)) return null;
  return octets;
}

function normalizeIPv4(input: string): string | null {
  const octets = parseIPv4Octets(input);
  if (!octets) return null;
  return octets.join('.');
}

/**
 * 解析 `ip:port` 形式的端点，兼容三种 host：
 *  - 方括号 IPv6：`[2001:db8::1]:43013`、`[::ffff:192.168.100.175]:43013`
 *  - IPv4：`192.168.100.175:43013`
 *  - 域名：`phone.lan:43013`（无线 connect 允许写主机名，小写归一）
 *
 * 拿不准（无端口的裸 IP、不带方括号的裸 IPv6、端口越位）一律返回 null，
 * 由上层归 unknown，不做猜测。
 */
export function parseEndpoint(text: string | null | undefined): Endpoint | null {
  if (typeof text !== 'string') return null;
  const raw = text.trim();
  if (!raw) return null;

  if (raw.startsWith('[')) {
    const close = raw.indexOf(']:');
    if (close < 0) return null;
    const host6 = normalizeIPv6(raw.slice(1, close));
    if (host6 === null) return null;
    const port = normalizePort(raw.slice(close + 2));
    if (port === null) return null;
    return { host: host6, port };
  }

  const colonAt = raw.lastIndexOf(':');
  if (colonAt <= 0) return null;
  // 多于一个冒号又没有方括号 = 裸 IPv6（adb 不会产生这种 serial），拒绝
  if (raw.indexOf(':') !== colonAt) return null;
  const hostRaw = raw.slice(0, colonAt);
  const port = normalizePort(raw.slice(colonAt + 1));
  if (port === null) return null;

  // 先按 IPv4 解释：既负责 octet 越界拒绝（999.1.1.1），也负责前导零拒绝。
  // 必须先于域名正则，否则 192.168.000.001 会被当成主机名原样放行。
  const dotted = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostRaw);
  if (dotted) {
    const v4 = normalizeIPv4(hostRaw);
    return v4 === null ? null : { host: v4, port };
  }
  // 纯数字+点构成但不是四段 IPv4（如 1.2.3）也不得当域名放行
  if (/^[\d.]+$/.test(hostRaw)) return null;
  if (IPV4_OR_HOST_RE.test(hostRaw)) return { host: hostRaw.toLowerCase(), port };
  return null;
}

/** endpoint 序列化为稳定字符串（IPv6 重新加方括号） */
export function formatEndpoint(ep: Endpoint): string {
  return ep.host.includes(':') ? `[${ep.host}]:${ep.port}` : `${ep.host}:${ep.port}`;
}

/**
 * 从 `adb mdns services` 输出行提取 endpoint。
 * 真实输出形如（不同平台 adb 版本列数略有差异，行尾常带 `\r`）：
 *   `adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp    192.168.100.175:43013`
 * 也接受 `(name, endpoint)` 已经拆开调用的场景。
 * 纯服务名本身不含 endpoint ⇒ 返回 null（endpoint 是 mdns 解析器另行报告的）。
 */
export function endpointOfMdns(lineOrName: string | null | undefined, endpointField?: string): Endpoint | null {
  if (typeof lineOrName !== 'string') return null;
  if (endpointField !== undefined) {
    const direct = parseEndpoint(endpointField);
    if (direct) return direct;
  }
  const tokens = lineOrName.trim().split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    const ep = parseEndpoint(token);
    if (ep) return ep;
  }
  return null;
}

/**
 * 从 `adb devices` 里的 transport serial 提取 endpoint：
 * wifi-ip 的 `ip:port` 直接解析；mDNS 名与裸序列号都没有内联 endpoint ⇒ null。
 */
export function endpointFromSerial(serial: string | null | undefined): Endpoint | null {
  if (typeof serial !== 'string') return null;
  const trimmed = serial.trim();
  if (!trimmed || parseMdnsServiceName(trimmed)) return null;
  return parseEndpoint(trimmed);
}

/**
 * 同一端点判定（方案 §3.3 预去重的唯一口径）：
 * 去方括号、host 小写、端口数值化后比较；IPv6 走 RFC 5952 压缩、
 * IPv4-mapped v6 解包为 v4。任一不可解析 ⇒ false（绝不猜同址）。
 */
export function sameEndpoint(
  a: string | Endpoint | null | undefined,
  b: string | Endpoint | null | undefined,
): boolean {
  const ea = typeof a === 'string' || a == null ? parseEndpoint(a ?? undefined) : a;
  const eb = typeof b === 'string' || b == null ? parseEndpoint(b ?? undefined) : b;
  if (!ea || !eb) return false;
  return ea.host === eb.host && ea.port === eb.port;
}

// ---------------------------------------------------------------------------
// transport 分类
// ---------------------------------------------------------------------------

/**
 * 判定 adb transport serial 的通道类型。
 *
 * 边界（评审重点）：
 *  - 先认 mDNS 全名（mDNS 名也可能被 `adb devices` 直接列出，此时它就是 wifi-mdns，
 *    绝不能按裸序列号当 USB）；
 *  - 再认可严格解析的 `ip:port`（IPv4 / 方括号 IPv6 / 域名 + 合法端口）→ wifi-ip；
 *  - 其余形如 adb 序列号 token（[A-Za-z0-9_-]+，如 R5CN90784DH、emulator-5554）→ usb；
 *  - 拿不准（裸 IPv6 无方括号、无端口的裸 IP/域名、含空格等）→ unknown。
 *    分类器只负责识别，不负责猜，unknown 由上层走 pending/人工流程。
 */
export function classifyTransportKind(serial: string | null | undefined): TransportKind {
  if (typeof serial !== 'string') return 'unknown';
  // 尾点归一先于分类（T11-A，防御已持久化的尾点旧值）
  const trimmed = normalizeTransportSerial(serial.trim());
  if (!trimmed) return 'unknown';

  if (parseMdnsServiceName(trimmed)) return 'wifi-mdns';
  if (parseEndpoint(trimmed)) return 'wifi-ip';
  if (SEGMENT_CHAR_RE.test(trimmed)) return 'usb';
  return 'unknown';
}

// ---------------------------------------------------------------------------
// 指纹 shell 输出解析（方案 §3.1 的一次合并 shell）
// ---------------------------------------------------------------------------

/**
 * `getprop ro.serialno; getprop ro.boot.serialno;
 *  getprop ro.product.manufacturer; getprop ro.product.model;
 *  settings get secure android_id`
 * 五行按**行序**解析。空行 / 仅 `\r` / `unknown` / `null` 一律视为读不到 → null；
 * 多余输出行（daemon 启动噪声、ROM 多打内容）容忍忽略，不抛错。
 */
export interface DeviceFingerprint {
  serialno: string | null;
  bootSerialno: string | null;
  manufacturer: string | null;
  model: string | null;
  androidId: string | null;
}

/**
 * adb/ROM 哨兵值归一（唯一出处）：trim 后的空串 / 'unknown' / 'null' /
 * '(null)' / 'none' 都表示"读不到"，一律归 null。shell 行解析
 * （normalizeFingerprintValue）、resolveIdentity 入口、纪元不连续判定
 * （isFingerprintDiscontinuous）与 deviceRepository 共用同一口径。
 */
export function sentinelToNull(value: string | null | undefined): string | null {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v || v === 'unknown' || v === 'null' || v === '(null)' || v === 'none') return null;
  return v;
}

/** adb getprop 对未设置属性返回空串；部分 ROM 返回 "unknown"，settings 未授权时可能返回 null */
function normalizeFingerprintValue(line: string): string | null {
  return sentinelToNull(line.replace(/\r$/, ''));
}

export function parseFingerprintShellOutput(stdout: string | null | undefined): DeviceFingerprint {
  // \r\n 与裸 \r（个别 adb/Windows 管道）都按行拆；行尾 \r 在取值时也会剥掉
  const lines = typeof stdout === 'string' ? stdout.split(/\r?\n|\r/) : [];
  const fields: Array<keyof DeviceFingerprint> = [
    'serialno',
    'bootSerialno',
    'manufacturer',
    'model',
    'androidId',
  ];
  const result: DeviceFingerprint = {
    serialno: null,
    bootSerialno: null,
    manufacturer: null,
    model: null,
    androidId: null,
  };
  fields.forEach((field, i) => {
    const line = lines[i];
    result[field] = line === undefined ? null : normalizeFingerprintValue(line);
  });
  return result;
}

// ---------------------------------------------------------------------------
// canonical id 解析（方案 §3.2）
// ---------------------------------------------------------------------------

export type IdentitySource = 'serialno' | 'fingerprint' | 'manual-merge';
export type IdentityConfidence = 'high' | 'medium' | 'conflict';

export interface ResolvedIdentity {
  /** android:<SERIAL> / anon:<16hex>；无法落定时为 null（conflict） */
  canonicalId: string | null;
  source: IdentitySource;
  confidence: IdentityConfidence;
  /** 判定理由（中文，供 UI/审计展示；测试只断言关键片段） */
  reasons: string[];
}

export interface ResolveIdentityOptions {
  /**
   * 人工合并/拆分（方案 §3.4）：T10 执行人工归属时传入目标 canonical id，
   * 直接产出 manual-merge/high，不经自动规则。自动识别路径不传。
   */
  manualCanonicalId?: string | null;
}

/** canonical id 形态正则（display.ts 的 CANONICAL_ID_SHAPE_RE 镜像它，防漂移守卫见 display.test.ts） */
export const CANONICAL_ID_RE = /^(?:android:[A-Za-z0-9_-]+|anon:[0-9a-f]{16})$/;

/** 判断字符串是否为本模块产出的 canonical id（T9 别名规则复用） */
export function isCanonicalId(value: string | null | undefined): value is string {
  return typeof value === 'string' && CANONICAL_ID_RE.test(value);
}

function anonFingerprint(fp: DeviceFingerprint): string {
  // 成分与顺序固定：androidId / model / manufacturer（方案 §2）；null 成分用空串占位。
  // 用「长度前缀」单射编码（len:value 直接相接），而不是 join('|')：
  // 值本身可能含 '|'，分隔符拼接可被注入造成不同成分组撞料（['a|b','c'] vs ['a','b|c']）。
  const material = [fp.androidId ?? '', fp.model ?? '', fp.manufacturer ?? '']
    .map((v) => `${v.length}:${v}`)
    .join('');
  return createHash('sha1').update(material, 'utf8').digest('hex').slice(0, 16);
}

/**
 * 按方案 §3.2 规则把指纹解析为 canonical id：
 *  1. serialno 非空且与 bootSerialno 一致（或 boot 为空）→ android:<serial> high；
 *  2. 两者不一致 → conflict，canonicalId=null，两个值进 reasons，等待人工归属；
 *  3. serialno 空 → anon:<sha1 前 16 位> medium；
 *  4. serialno 与 androidId 都缺失 → conflict，canonicalId=null
 *     （model+manufacturer 只作展示盐，绝不单独当身份）。
 *
 * 规则 4 里「unauthorized/offline/超时 → 不落定」发生在发现层（根本拿不到
 * 输出），本函数对全空输出同样给出 conflict，语义一致。
 */
export function resolveIdentity(fp: DeviceFingerprint, opts?: ResolveIdentityOptions): ResolvedIdentity {
  // 入口哨兵归一（与 parseFingerprintShellOutput 同一出处 sentinelToNull）：
  // 上层也可能手工/缓存喂入未归一的指纹（如 'unknown'），不能让 'unknown'
  // 被当成真实序列号产出 android:unknown。只归一参与身份判定的三字段。
  const fpNorm: DeviceFingerprint = {
    serialno: sentinelToNull(fp.serialno),
    bootSerialno: sentinelToNull(fp.bootSerialno),
    androidId: sentinelToNull(fp.androidId),
    manufacturer: fp.manufacturer,
    model: fp.model,
  };
  fp = fpNorm;
  const manual = opts?.manualCanonicalId;
  if (manual != null && manual !== '') {
    if (!isCanonicalId(manual)) {
      return {
        canonicalId: null,
        source: 'manual-merge',
        confidence: 'conflict',
        reasons: [`人工合并目标不是合法 canonical id：${manual}`],
      };
    }
    return {
      canonicalId: manual,
      source: 'manual-merge',
      confidence: 'high',
      reasons: [`人工归属到 ${manual}，不经自动规则`],
    };
  }

  if (fp.serialno) {
    if (!fp.bootSerialno || fp.serialno === fp.bootSerialno) {
      return {
        canonicalId: `android:${fp.serialno}`,
        source: 'serialno',
        confidence: 'high',
        reasons: [
          fp.bootSerialno
            ? `ro.serialno 与 ro.boot.serialno 一致（${fp.serialno}），硬件级高置信`
            : `ro.serialno=${fp.serialno}，boot 序列号缺失，按一致处理`,
        ],
      };
    }
    return {
      canonicalId: null,
      source: 'serialno',
      confidence: 'conflict',
      reasons: [
        `ro.serialno=${fp.serialno} 与 ro.boot.serialno=${fp.bootSerialno} 不一致`,
        '两个序列号都保留，需人工归属，不自动落定',
      ],
    };
  }

  // serialno 读不到（ROM/模拟器）：androidId 在场才允许 anon
  if (fp.androidId) {
    const id = `anon:${anonFingerprint(fp)}`;
    return {
      canonicalId: id,
      source: 'fingerprint',
      confidence: 'medium',
      reasons: [
        'ro.serialno 缺失，用 sha1(长度前缀编码(androidId,model,manufacturer)) 生成匿名 id',
        '后续读到真实序列号可升级合并到 android: 身份',
      ],
    };
  }

  return {
    canonicalId: null,
    source: 'fingerprint',
    confidence: 'conflict',
    reasons: ['ro.serialno 与 android_id 均缺失，model/manufacturer 不足以唯一识别设备，不落定'],
  };
}

// ---------------------------------------------------------------------------
// 身份纪元（D3：恢复出厂后话单 _id 从 1 重用）
// ---------------------------------------------------------------------------

/**
 * 参与「指纹不连续」判定的最小字段。manufacturer/model 漂移（大小写、空格、
 * ROM 升级改型号字符串）**不**算不连续——只有「序列号相同且 android_id 变化」
 * 才算恢复出厂（方案 §7：序列号不变仍是同一台机，但 _id 体系重置）。
 */
export interface EpochFingerprint {
  serialno?: string | null;
  androidId?: string | null;
  model?: string | null;
  manufacturer?: string | null;
}

/**
 * 判据（评审重点，宁可漏不可错 +1）：
 *  - 两任指纹都有非空 androidId 且**值不同**，并且
 *  - 两任指纹都有非空 serialno 且**相同**
 * 才判定为恢复出厂。
 * 反例（不 +1）：首次出现无 prev、任一侧 androidId 缺失（读不到 ≠ 恢复出厂）、
 * model 大小写/空格漂移、序列号变化（那是换主板/另一台机，走人工合并，不自动 +1）。
 */
export function isFingerprintDiscontinuous(prev: EpochFingerprint | null, next: EpochFingerprint | null): boolean {
  if (!prev || !next) return false;
  // 必须走 sentinelToNull 口径而不是裸 trim：两侧 serialno 同为 'unknown'
  // 时并没有有效序列号可锚定"同一台机"，androidId 变化只能按无有效序列号
  // 处理（返回 false），不得误判恢复出厂把 epoch +1。
  const prevSerial = sentinelToNull(prev.serialno);
  const nextSerial = sentinelToNull(next.serialno);
  if (!prevSerial || !nextSerial || prevSerial !== nextSerial) return false;
  // androidId 同理：'unknown'/'null' 哨兵一律视作读不到
  const prevAid = sentinelToNull(prev.androidId);
  const nextAid = sentinelToNull(next.androidId);
  if (!prevAid || !nextAid) return false;
  return prevAid !== nextAid;
}

/**
 * 计算下一纪元号。prev 缺省视为 0；discontinuity 为 true（恢复出厂）时 +1，
 * 否则原样返回。调用方也可直接传 boolean（已由 isFingerprintDiscontinuous 算好）。
 */
export function nextEpoch(prev: number | null | undefined, discontinuity: boolean): number {
  const base = typeof prev === 'number' && Number.isInteger(prev) && prev >= 0 ? prev : 0;
  return discontinuity ? base + 1 : base;
}

// ---------------------------------------------------------------------------
// 数据证据（T9 迁移归并先用，纯集合统计）
// ---------------------------------------------------------------------------

export interface OverlapEvidence {
  /** 两设备 android_id 交集大小 */
  shared: number;
  /** 仅 A 有的 id 数 */
  aOnly: number;
  /** 仅 B 有的 id 数 */
  bOnly: number;
  /** Jaccard = |交| / |并|；两集合皆空时 ratio=0（没有证据，不构成归并理由） */
  ratio: number;
}

/**
 * 两组业务 id（T9 实际传话单/短信的 android_id 集合）的重合证据。
 * 自动归并阈值（ratio≥0.90 且样本≥50）由 T9 aliasRules 持有，这里只算数，
 * 不放阈值——一件事一个出处。
 */
export function overlapEvidence(
  deviceIds: ReadonlyArray<string | null | undefined>,
  otherIds: ReadonlyArray<string | null | undefined>,
): OverlapEvidence {
  const a = new Set((deviceIds ?? []).filter((x): x is string => typeof x === 'string' && x !== ''));
  const b = new Set((otherIds ?? []).filter((x): x is string => typeof x === 'string' && x !== ''));
  let shared = 0;
  for (const id of a) {
    if (b.has(id)) shared += 1;
  }
  const aOnly = a.size - shared;
  const bOnly = b.size - shared;
  const union = a.size + b.size - shared;
  return {
    shared,
    aOnly,
    bOnly,
    ratio: union === 0 ? 0 : shared / union,
  };
}
