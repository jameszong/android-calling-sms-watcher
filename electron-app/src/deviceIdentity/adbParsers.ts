/**
 * adb 文本输出解析纯函数（T3a，依据设计方案 §3.3/§5.2）。
 *
 * 本文件**刻意零 IO**：不 import child_process / adb.js / electron / node:fs，
 * 只吃字符串吐结构化结果，adbDiscovery.ts 负责喂数据。所有口径在这里一处定义、
 * 表驱动测试钉死，拿不准的行一律「跳过或 unknown 保留」，绝不抛异常——
 * 上游是 5s 轮询循环，任何解析崩溃都会打断设备发现。
 */
import { parseEndpoint, formatEndpoint, normalizeTransportSerial } from './identity';

// ---------------------------------------------------------------------------
// `adb devices -l`
// ---------------------------------------------------------------------------

/**
 * adb 上报的 transport 状态（任务书 T3a 白名单）。adb 自身还有 bootloader/
 * rescue/disconnecting 等状态，本工具不用它们，统一折叠成 unknown 但保留
 * serial——后续 tick 状态可能自己变好，不能直接丢行。
 */
export type RawTransportState =
  | 'device'
  | 'offline'
  | 'unauthorized'
  | 'recovery'
  | 'sideload'
  | 'unknown';

export interface RawTransport {
  /** transport serial 原样保留（裸序列号 / ip:port / mDNS 名，均可能含端口冒号） */
  serial: string;
  state: RawTransportState;
  /** -l 行里的 model: 字段（adb 会把空格换成下划线）；缺失为 undefined */
  model?: string;
  /** transport_id: 字段数值；缺失/非法为 undefined */
  transportId?: number;
}

const DEVICES_HEADER_RE = /^list of devices attached/i;
/**
 * adb 可识别的设备状态词（adb 源码里的 BUILD_STATE_* / connect 状态集）。
 * 不在集合内的状态词不做猜测，归 unknown 并保留 serial。
 */
const KNOWN_DEVICE_STATES = new Set<RawTransportState>([
  'device',
  'offline',
  'unauthorized',
  'recovery',
  'sideload',
]);

/**
 * 解析 `adb devices -l` 输出。真实行形如：
 *   `R5CN90784DH device product:... model:SM_G9880 device:... transport_id:1`
 *   `192.168.100.175:43013 device ... transport_id:2`
 *   `adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp device ... transport_id:3`
 *   `R5CN80700YZ offline`
 *   `emulator-5554 unauthorized`
 *
 * 跳过：首行表头（`List of devices attached`）、纯空白行、`*` 开头的
 * daemon 噪声行（`* daemon started successfully`）、token 不足两行的残行
 * （serial 可能含冒号但绝不含空白，按空白切列，不用 Tab 假设）。
 *
 * model/transport_id 从**任意列位置**提取（-l 字段顺序各 adb 版本不一），
 * 解析不依赖 product/model/device 的相对顺序。
 */
export function parseAdbDevicesOutput(stdout: string | null | undefined): RawTransport[] {
  if (typeof stdout !== 'string' || stdout === '') return [];

  const transports: RawTransport[] = [];
  // adb -l 列间是不定宽空白；裸 serial 不含空格，ip:port 与 mDNS 名也不含
  for (const rawLine of stdout.split(/\r?\n|\r/)) {
    const line = rawLine.trim();
    if (line === '') continue;
    if (line.startsWith('*')) continue;
    if (DEVICES_HEADER_RE.test(line)) continue;

    const tokens = line.split(/\s+/);
    if (tokens.length < 2) continue;

    // FQDN 尾点归一（T11-A）：部分 adb 把无线 transport 列成 `…_tcp.` 带根点形态，
    // 在解析边界统一剥点，保证与 mdns services 两源名字字符串相等（同址合并前提）。
    const serial = normalizeTransportSerial(tokens[0]);
    // 版本失配噪声（T3a 评审 P2-1）：新版 adbd 对旧 platform-tools 时会在
    // 设备行前打整段诊断，首词就是 `adb:` / `error:`，如
    // `adb: error: failed to get feature set: protocol fault (couldn't read status)`。
    // 这不是 serial（真正的 serial 不会以冒号结尾），整行跳过，否则会被
    // 当成 unknown 状态的幽灵 transport。
    if (/^(adb|error):$/i.test(serial)) continue;
    const stateToken = tokens[1];
    const state: RawTransportState = KNOWN_DEVICE_STATES.has(stateToken as RawTransportState)
      ? (stateToken as RawTransportState)
      : 'unknown';

    const transport: RawTransport = { serial, state };

    // 从第 3 列起扫 key:value（不假定字段顺序，缺哪个都能活）
    for (const token of tokens.slice(2)) {
      const eq = token.indexOf(':');
      if (eq <= 0) continue;
      const key = token.slice(0, eq);
      const value = token.slice(eq + 1);
      if (key === 'model' && value !== '') {
        transport.model = value;
      } else if (key === 'transport_id' && /^\d+$/.test(value)) {
        const id = Number(value);
        if (Number.isInteger(id) && id >= 0) transport.transportId = id;
      }
    }

    transports.push(transport);
  }

  return transports;
}

// ---------------------------------------------------------------------------
// `adb mdns services`
// ---------------------------------------------------------------------------

/** mdns 发现状态：已解析到 endpoint → resolved；只看到服务名（pending 发现）→ pending */
export type MdnsServiceState = 'resolved' | 'pending';

export interface RawMdnsService {
  /** 服务名原样（adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp） */
  name: string;
  /** 形如 192.168.100.175:43013；尚未解析到端点时为 null */
  endpoint: string | null;
  state: MdnsServiceState;
}

/**
 * adb mdns 广播两种 adb 服务（connect 数据通道 / pairing 配对通道），
 * 名称都以 adb- 开头、含 ._adb-tls- 片段且以 ._tcp 结尾。CNAME 行
 * （`_adb-tls-connect._tcp ...`，首词不带 adb- 前缀）与表头据此排除。
 */
function looksLikeAdbMdnsName(token: string): boolean {
  return (
    token.startsWith('adb-') &&
    token.includes('._adb-tls-') &&
    token.endsWith('._tcp')
  );
}

/**
 * 解析 `adb mdns services` 输出。真实行形如：
 *   `List of discovered mdns services`      ← 表头（旧版本；新版本无表头）
 *   `adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp    192.168.100.175:43013`
 *   `adb-R5CN90784DH-aB3xZ9._adb-tls-pairing._tcp    192.168.100.175:39075`
 *   `_adb-tls-connect._tcp    adb-R5CN90784DH-...    CNAME ...` ← mDNS 原始广播噪声
 *   `adb-XYZ-000000._adb-tls-connect._tcp`             ← 尚未解析 endpoint
 *
 * 跳过：空行、表头、首列不是 adb- 服务名的 CNAME/噪声行、解析不了的行。
 * 列以任意空白分隔；endpoint 用 identity.ts 的 parseEndpoint 严格校验
 * （v4/方括号 v6/域名 + 合法端口），没有合法 endpoint 的服务名保留为
 * state=pending、endpoint=null。
 */
export function parseAdbMdnsOutput(stdout: string | null | undefined): RawMdnsService[] {
  if (typeof stdout !== 'string' || stdout === '') return [];

  const services: RawMdnsService[] = [];
  for (const rawLine of stdout.split(/\r?\n|\r/)) {
    const line = rawLine.trim();
    if (line === '') continue;

    const tokens = line.split(/\s+/);
    // 服务名同样过尾点归一（T11-A），与 devices -l 解析同一口径
    const name = normalizeTransportSerial(tokens[0]);
    if (!looksLikeAdbMdnsName(name)) continue;

    // 其余列里找第一个能严格解析成 host:port 的 token（CNAME 尾巴不影响）
    let endpoint: string | null = null;
    for (const token of tokens.slice(1)) {
      const ep = parseEndpoint(token);
      if (ep) {
        // 归一化后回写（v6 加括号、host 小写、v4 校验拒绝前导零），
        // Registry 的 sameEndpoint 同址去重才能拿字符串直接参与
        endpoint = formatEndpoint(ep);
        break;
      }
    }

    services.push({
      name,
      endpoint,
      state: endpoint === null ? 'pending' : 'resolved',
    });
  }

  return services;
}
