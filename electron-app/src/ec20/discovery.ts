/**
 * EC20 串口发现（P1-S1）。
 *
 * 唯一职责：从 serialport.list()（注入）里挑出**唯一**的 EC20 AT 口：
 *   Quectel VID_2C7C + PID_0125 + MI_02（按 pnpId 判定；真机证据 2026-11-23 S3a）。
 *
 * 纪律：
 *  - 绝不硬编码 COM 号（真机 COM17 会因插拔/换口变化）；每次发现都重新 list；
 *  - 绝不调用 adb / 任何设备管理模块（P1 红线）；
 *  - 0 候选 / ≥2 候选一律 typed fail-loud：缺席是状态（服务层映射 absent），
 *    多模块同时插入时**不替用户猜**；
 *  - 只有 vendorId/productId 没有 pnpId 的条目不算候选（MI 号不可判定，
 *    盲选 MI_00 诊断口会让 AT 永远超时）。
 */
import type { SerialPortInfoLike } from './serialTransport';

export type { SerialPortInfoLike } from './serialTransport';

/** Quectel 的 USB 厂商号（S3a：VID_2C7C）。 */
export const QUECTEL_VENDOR_ID = '2C7C';
/** EC20 的 USB 产品号（S3a：PID_0125）。 */
export const EC20_PRODUCT_ID = '0125';
/** AT 命令口的 USB 接口号（S3a：MI_02）。 */
export const EC20_AT_INTERFACE = 'MI_02';

/** 发现失败的机器可判别原因（IPC/日志/测试都按 code 断言，不解析中文）。 */
export type Ec20DiscoveryErrorCode = 'list-failed' | 'not-found' | 'ambiguous';

export class Ec20DiscoveryError extends Error {
  code: Ec20DiscoveryErrorCode;
  constructor(code: Ec20DiscoveryErrorCode, message: string) {
    super(message);
    this.name = 'Ec20DiscoveryError';
    this.code = code;
  }
}

export interface Ec20PortMatch {
  /** 当前会话的 COM 口（每次发现重新取，绝不缓存） */
  path: string;
  /** 命中的 pnpId（诊断用；不含 IMEI） */
  pnpId: string | null;
}

export type ListPortsFn = () => Promise<readonly SerialPortInfoLike[]>;

const AT_PNP_PATTERN_MID = /VID_2C7C&PID_0125&MI_02(?:&|\\)/i;
const AT_PNP_PATTERN_END = /VID_2C7C&PID_0125&MI_02$/i;

/** 单条端口信息是否是 EC20 的 AT 口（pnpId 唯一判据）。 */
export function isEc20AtPort(info: SerialPortInfoLike): boolean {
  const pnpId = typeof info?.pnpId === 'string' ? info.pnpId : '';
  if (!pnpId) return false;
  return AT_PNP_PATTERN_MID.test(pnpId) || AT_PNP_PATTERN_END.test(pnpId);
}

function quectelSiblingCount(ports: readonly SerialPortInfoLike[]): number {
  return ports.filter((p) => {
    const pnpId = typeof p?.pnpId === 'string' ? p.pnpId : '';
    return /VID_2C7C&PID_0125/i.test(pnpId) && !isEc20AtPort(p);
  }).length;
}

/**
 * 从完整端口表挑唯一 AT 口。
 * @throws Ec20DiscoveryError not-found（0 个）/ ambiguous（≥2 个）
 */
export function selectEc20AtPort(ports: readonly SerialPortInfoLike[]): Ec20PortMatch {
  const candidates = ports.filter(isEc20AtPort);
  if (candidates.length === 0) {
    const siblings = quectelSiblingCount(ports);
    const detail = siblings
      ? `；发现 ${siblings} 个其它 EC20 接口但不含 AT 口（驱动未就绪？）`
      : '';
    throw new Ec20DiscoveryError(
      'not-found',
      `未找到 EC20 AT 口（VID_${QUECTEL_VENDOR_ID}/PID_${EC20_PRODUCT_ID}/${EC20_AT_INTERFACE}）${detail}`,
    );
  }
  if (candidates.length > 1) {
    const paths = candidates.map((c) => c.path).join(', ');
    throw new Ec20DiscoveryError(
      'ambiguous',
      `发现 ${candidates.length} 个 EC20 AT 口（${paths}）：多模块同时插入时不自动选择，请只保留一个`,
    );
  }
  const hit = candidates[0];
  return { path: hit.path, pnpId: typeof hit.pnpId === 'string' ? hit.pnpId : null };
}

/**
 * 枚举 → 选择。每次调用都重新枚举（COM 号变化/open 失败后的重新发现都走这里）。
 * list 自身抛错收敛为 typed list-failed（保留原始消息供诊断）。
 */
export async function discoverEc20AtPort(listPorts: ListPortsFn): Promise<Ec20PortMatch> {
  let ports: readonly SerialPortInfoLike[];
  try {
    ports = await listPorts();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    throw new Ec20DiscoveryError('list-failed', `串口枚举失败：${message}`);
  }
  return selectEc20AtPort(ports ?? []);
}