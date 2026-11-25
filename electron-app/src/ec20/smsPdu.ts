/**
 * smsPdu：node-pdu 的窄封装（S1-3）。
 *
 * 为什么窄封装而不是直接散用 node-pdu：
 *  1. node-pdu 的 Deliver.toString() **不含用户数据**——完整 PDU 必须经
 *     `getParts().map(p => p.toString(d))` 组装（S1 探针实测）；这个反直觉点
 *     只允许存在一个出处；
 *  2. SCTS 时区、UDH 重组、typed failure 是我们自己的口径，库本身返回的是
 *     对象不是「业务消息」；
 *  3. 外发必须显式 outboxId（上层发件幂等键）——绝不从 SCTS 推导，
 *     同一时间戳重发场景下 SCTS 会撞键。
 *
 * 本模块零 IO：不发真实短信、不碰串口。AT 链路归 atEngine。
 */
import { parse, Deliver, Submit, utils } from 'node-pdu';
import type { Report } from 'node-pdu';

/** 解码失败统一 typed error（调用方 catch 后可按 code 分流） */
export class SmsPduDecodeError extends Error {
  readonly code: 'malformed' | 'unsupported';
  constructor(code: 'malformed' | 'unsupported', message: string) {
    super(message);
    this.name = 'SmsPduDecodeError';
    this.code = code;
  }
}

/** 多段短信的 UDH 元数据（8bit ref 或 16bit ref 统一成 number） */
export interface ConcatInfo {
  /** 重组引用号（同一批分片相同） */
  ref: number;
  /** 总分片数 */
  total: number;
  /** 本分片序号（1 基） */
  seq: number;
}

/** 一条解码后的（单段或单分片）短信 */
export interface DecodedSms {
  /** 发件人号码（PDU 里的地址字段，已去引号；国际号通常带国家码无前导+） */
  from: string;
  /** 本 PDU 携带的文本（单段=全文；多段=本分片文本，由 assembler 拼接） */
  text: string;
  /** SCTS 折算成的 UTC ISO（yyyy-mm-ddTHH:MM:SS.sssZ） */
  sentAtIso: string;
  /** 编码：gsm7 / ucs2 / unknown */
  encoding: 'gsm7' | 'ucs2' | 'unknown';
  /** 多段元数据；单段为 null */
  concat: ConcatInfo | null;
}

const HEX_RE = /^[0-9A-Fa-f]+$/;

/**
 * 剥掉用户数据区尾部的 NUL 填充（真机电信 10000 自动回复实测：UCS2 正文后
 * 跟 2 个以上 `\u0000`）。只剥尾部：正文内部若出现 NUL 仍按原样保留，
 * 避免把真实内容静默改写。多段拼接后也要再剥一次（各段填充会落在拼接串中间）。
 */
function stripTrailingNul(text: unknown): string {
  return typeof text === 'string' ? text.replace(/\u0000+$/u, '') : '';
}

/**
 * 解码一条 PDU。畸形输入抛 `SmsPduDecodeError(code='malformed')`，
 * 不抛库的原生异常（库的报错文案不稳定，不该透出给上层）。
 */
export function decodeSmsPdu(pdu: string): DecodedSms {
  const trimmed = pdu.trim().toUpperCase();
  if (!trimmed.length || trimmed.length % 2 !== 0 || !HEX_RE.test(trimmed)) {
    throw new SmsPduDecodeError('malformed', `PDU 不是合法 hex 串（len=${trimmed.length}）`);
  }
  let parsed: Deliver | Submit | Report;
  try {
    parsed = parse(trimmed);
  } catch (e) {
    throw new SmsPduDecodeError('malformed', `node-pdu 解析失败：${(e as Error).message}`);
  }
  if (!(parsed instanceof Deliver)) {
    throw new SmsPduDecodeError('unsupported', `仅支持 SMS-DELIVER，实际=${parsed.constructor.name}`);
  }
  const parts = parsed.getParts();
  const part0 = parts[0];
  // text：getText() 对带 UDH 的单条返回本段文本；多段各自解码由 assembler 拼。
  // node-pdu 对 UCS2 末尾 NUL 填充原样返回（真机电信 10000 回复实测），必须剥掉，
  // 否则正文/法院链接会带着不可见 NUL 入库。
  const text = stripTrailingNul(parsed.data?.getText?.() ?? part0?.text ?? '');
  const hdr = part0?.header ?? null;
  let concat: ConcatInfo | null = null;
  if (hdr) {
    const j = hdr.toJSON();
    if (j.SEGMENTS !== undefined) {
      // node-pdu 对畸形 UDH 不报错（实测：seq=3/total=2、total=0 都能解析），
      // 所以分片元数据的合法性必须由适配层把关——否则重组器会产出空文本消息
      // 或让非法分片永久占坑。
      const total = j.SEGMENTS;
      const seq = j.CURRENT;
      const ref = j.POINTER ?? 0;
      const ok =
        Number.isInteger(total) &&
        total >= 1 &&
        total <= 255 &&
        seq !== undefined &&
        Number.isInteger(seq) &&
        seq >= 1 &&
        seq <= total &&
        Number.isInteger(ref) &&
        ref >= 0 &&
        ref <= 0xffff;
      if (!ok || seq === undefined) {
        throw new SmsPduDecodeError(
          'malformed',
          `UDH 分片元数据非法：ref=${String(j.POINTER)} seq=${String(j.CURRENT)} total=${String(total)}`,
        );
      }
      // total=1 的「单分片 UDH」按普通单条处理（concat 元数据无意义）
      if (total > 1) concat = { ref, total, seq };
    }
  }
  const sentAtIso = sctsToIso(parsed.serviceCenterTimeStamp);
  const encoding: DecodedSms['encoding'] = parsed.data?.isUnicode ? 'ucs2' : 'gsm7';
  return {
    from: parsed.address?.phone ?? '',
    text,
    sentAtIso,
    encoding,
    concat,
  };
}

/**
 * SCTS → UTC ISO。node-pdu 的 `serviceCenterTimeStamp.time` 是「已扣掉时区偏移的
 * epoch 秒」（探针实测：tz=+8 时 getIsoString() 显示 local 但 .time 是 UTC 基准）。
 * 稳妥做法：直接用 `new Date(scts.time * 1000).toISOString()`，不读 getIsoString()
 * 那个自定义 "+5.5:00" 格式。
 */
function sctsToIso(scts: { time: number; getIsoString(): string } | undefined): string {
  if (!scts || !Number.isFinite(scts.time)) return '';
  return new Date(scts.time * 1000).toISOString();
}

/* ============================ 多段重组 ============================ */

/**
 * 多段组的稳定键（`from|ref|total|SCTS`）；单段/已拼齐消息返回 null。
 *
 * 为什么导出：重组器内部按此键聚组，入站控制器还要用同一键登记「已吸收但未到齐」
 * 的设备侧索引，并在组拼齐后一并删除（CMGD）。键格式若各写一份，两处必然漂移。
 */
export function multipartGroupKey(
  m: Pick<DecodedSms, 'from' | 'sentAtIso' | 'concat'>,
): string | null {
  if (!m.concat) return null;
  return `${m.from}|${m.concat.ref}|${m.concat.total}|${m.sentAtIso}`;
}

export interface MultipartAssembler {
  /** 推入一个分片；返回 null=未到齐/重复/无关，返回完整消息=已拼齐 */
  push(m: DecodedSms): DecodedSms | null;
  /** 当前未完组数（诊断） */
  pendingCount(): number;
  /**
   * 丢弃 SCTS 早于 beforeIso 的未完组，返回被丢弃组数。
   * 非法时间串 fail-loud（不静默按 0 处理——静默会让清理形同虚设）。
   */
  prune(beforeIso: string): number;
  /**
   * 以 `nowMs - ttlMs` 为界清理过期未完组（ttlMs 缺省 MULTIPART_TTL_MS），
   * 返回被丢弃组数。不依赖墙钟：由调用方给 nowMs（便于定时器接线与单测）。
   */
  dropExpired(nowMs: number, ttlMs?: number): number;
}

/**
 * 未完多段组的默认存活上限。分片本应在秒级到齐；超过 TTL 仍未凑齐的组
 * 要么被网关丢了段、要么是重投/ref 复用的残渣，必须清理——
 * 否则缺段永驻、且同一 ref 的新消息会与残片拼成污染文本（P0-1）。
 */
export const MULTIPART_TTL_MS = 60 * 60 * 1000;

interface Group {
  ref: number;
  from: string;
  total: number;
  encoding: DecodedSms['encoding'];
  sentAtIso: string;
  /** 过期判定锚点（epoch ms）：SCTS 可解析时用 SCTS，否则用创建时的最新观测 */
  anchorMs: number;
  parts: Map<number, string>;
}

/**
 * 按 `(from, ref, total, SCTS)` 分键重组。纪律：
 *  - 重复 seq：幂等吸收（返回 null），不覆盖已有分片；
 *  - 缺段：由 prune/dropExpired 与 push 内的自动清理兜底（不猜网络到达时延）；
 *  - 拼齐后组被移除，并记入**有界完成墓碑**：短信网关重投整组时不会二次产出，
 *    也不会留下「再来一片就拼齐」的幽灵组。
 *
 * SCTS 为什么必须进组键与墓碑（P0-1）：8bit UDH ref 只有 256 个值，同一发件人
 * 长期运行必然复用；键里没有 SCTS 时，旧消息的缺段残片会与新消息（同 ref）
 * 的分片拼成一条内容污染的消息，且 `sentAtIso` 取到旧消息的时间——证据失真。
 * 同一条长短信的各分片由 SMSC 在接收时统一盖 SCTS，分片之间必然一致。
 */
export function createMultipartAssembler(): MultipartAssembler {
  const groups = new Map<string, Group>();
  /** 已完成组的墓碑：与组键同形（含 SCTS）→ 吸收迟到重投 */
  const completed = new Set<string>();
  const COMPLETED_CAP = 256;
  /** 观测到的最大 SCTS（epoch ms）：没有注入墙钟时用它当「网络时钟」驱动过期清理 */
  let observedMs = 0;

  const keyOf = (m: DecodedSms): string => multipartGroupKey(m)!;
  const sctsMsOf = (iso: string): number | null => {
    const v = Date.parse(iso);
    return Number.isFinite(v) ? v : null;
  };

  function pruneBefore(cutoffMs: number): number {
    let dropped = 0;
    for (const [k, g] of groups) {
      if (g.anchorMs < cutoffMs) {
        groups.delete(k);
        dropped++;
      }
    }
    return dropped;
  }

  const push = (m: DecodedSms): DecodedSms | null => {
    // 任何入站消息都是一次「网络时钟」采样：先顺手清掉超 TTL 的残组（生命周期接线）
    const ms = sctsMsOf(m.sentAtIso);
    if (ms !== null && ms > observedMs) observedMs = ms;
    if (observedMs > 0) pruneBefore(observedMs - MULTIPART_TTL_MS);
    if (!m.concat) return m; // 单段直接通过
    const k = keyOf(m);
    if (completed.has(k)) return null; // 已完成组的迟到重投
    let g = groups.get(k);
    if (!g) {
      g = {
        ref: m.concat.ref,
        from: m.from,
        total: m.concat.total,
        encoding: m.encoding,
        sentAtIso: m.sentAtIso,
        anchorMs: ms ?? observedMs,
        parts: new Map(),
      };
      groups.set(k, g);
    }
    if (!g.parts.has(m.concat.seq)) {
      g.parts.set(m.concat.seq, m.text);
    }
    if (g.parts.size < g.total) return null;
    // 拼齐：按 seq 1..total 顺序拼接（seq 合法性已在 decode 侧校验）
    let text = '';
    for (let i = 1; i <= g.total; i++) text += g.parts.get(i) ?? '';
    // 分片级已剥尾部 NUL；拼接后再剥一次，防末片填充以外的多段脏数据。
    text = stripTrailingNul(text);
    groups.delete(k);
    completed.add(k);
    if (completed.size > COMPLETED_CAP) {
      const oldest = completed.values().next().value;
      if (oldest !== undefined) completed.delete(oldest);
    }
    return { from: g.from, text, sentAtIso: g.sentAtIso, encoding: g.encoding, concat: null };
  };

  const prune = (beforeIso: string): number => {
    const cutoff = Date.parse(beforeIso);
    if (!Number.isFinite(cutoff)) throw new Error(`prune: beforeIso 不是合法 ISO 时间（${beforeIso}）`);
    return pruneBefore(cutoff);
  };

  const dropExpired = (nowMs: number, ttlMs = MULTIPART_TTL_MS): number => {
    if (!Number.isFinite(nowMs)) throw new Error(`dropExpired: nowMs 不是有限数（${String(nowMs)}）`);
    if (!Number.isFinite(ttlMs) || ttlMs < 0) throw new Error(`dropExpired: ttlMs 非法（${String(ttlMs)}）`);
    return pruneBefore(nowMs - ttlMs);
  };

  return { push, pendingCount: () => groups.size, prune, dropExpired };
}

/* ============================ 外发构造 ============================ */

export interface SubmitBuildResult {
  outboxId: string;
  /**
   * 本条短信实际使用的编码（outbox.encoding 的唯一出处）：
   * node-pdu 的 `Data.isUnicode` 判定，不在这里另写一遍字符集规则。
   */
  encoding: 'gsm7' | 'ucs2';
  /** 单段时的唯一 PDU */
  pdu?: string;
  /** 多段时按序发送的 PDU 列表 */
  pdus?: string[];
}

/**
 * PDU 模式 `AT+CMGS=<length>` 的 `<length>`：
 * **TPDU 八位组数，不含 SMSC 地址字段**（3GPP 27.005 §4.5）。
 *
 * 首字节是 SMSC 地址长度（字节数，其后是 SMSC 地址字段）；缺省 SMSC 形如 `00`，
 * 所以常见 PDU 的 length = `pdu.length / 2 - 1`。直接把 `pdu.length / 2`
 * 填进 CMGS 会多算 SMSC 字段，真机按 CMS:305（invalid PDU）拒绝。
 * 畸形输入 fail-loud（不猜、不截断）。
 */
export function submitPduTpduLength(pdu: string): number {
  const hex = typeof pdu === 'string' ? pdu.trim() : '';
  if (!hex.length || hex.length % 2 !== 0 || !HEX_RE.test(hex) || hex.length < 4) {
    throw new SmsPduDecodeError('malformed', `CMGS 长度：PDU 不是合法 hex 串（len=${hex.length}）`);
  }
  const smscLength = Number.parseInt(hex.slice(0, 2), 16);
  const totalOctets = hex.length / 2;
  const tpduOctets = totalOctets - 1 - smscLength;
  // 少于 2 个八位组不可能是 SMS-SUBMIT（连 TPDU 首字节+消息参考都放不下）
  if (!Number.isInteger(tpduOctets) || tpduOctets < 2) {
    throw new SmsPduDecodeError(
      'malformed',
      `CMGS 长度：TPDU 八位组数非法（total=${totalOctets} smsc=${smscLength}）`,
    );
  }
  return tpduOctets;
}

/**
 * 目标号码归一：**node-pdu 的自动 TON 探测会吞数字**（实测 2.1.2：
 * `Address.detectScaType` 里 `/00\d+$/` 未锚定，任何含 "00" 的号码都被
 * `substring(2)` —— `8613900000000` 变 `13900000000`，`10086` 变 `086`）。
 * 规避方式：一律先补 `+` 让库走 international 分支拿到原样数字；
 * 原始输入没有国际前缀时，再把 TON 改回 unknown(0x81)，由 SMSC 按本地/短号解析。
 * 调用方应尽量传 E.164（带 `+` 或 `00`），纯数字按字面保留、不猜国家码。
 */
function normalizeDestination(raw: string): { number: string; international: boolean } {
  const compact = raw.trim().replace(/[\s()-]/g, '');
  if (!/^\+?\d{1,20}$/.test(compact)) {
    throw new Error('buildSubmitPdu: 号码必须是数字串（可带 + 前缀或 00 国际前缀）');
  }
  if (compact.startsWith('+')) return { number: '+' + compact.slice(1), international: true };
  if (compact.startsWith('00')) {
    const digits = compact.slice(2);
    if (!digits.length) throw new Error('buildSubmitPdu: 00 国际前缀后缺少号码');
    return { number: '+' + digits, international: true };
  }
  return { number: '+' + compact, international: false };
}

/**
 * 构造 SMS-SUBMIT PDU。`outboxId` 必填（上层发件幂等键）——
 * 缺省抛错而不是默默生成：「从 SCTS/时间戳推导幂等」已被裁决为反模式。
 */
export function buildSubmitPdu(input: { to: string; text: string; outboxId: string }): SubmitBuildResult {
  if (!input.outboxId) {
    throw new Error('buildSubmitPdu: outboxId 必填（幂等键唯一出处，禁止从 SCTS 推导）');
  }
  const { number, international } = normalizeDestination(input.to);
  const s = new Submit(number, input.text);
  if (!international) {
    // 绕过库的坏探测后，把 TON 从 international 改回 unknown（0x81 ISDN）
    s.address.type.setType(utils.SCAType.TYPE_UNKNOWN);
  }
  const parts = s.getParts();
  const pdus = parts.map((p) => p.toString(s));
  const encoding: SubmitBuildResult['encoding'] = s.data.isUnicode ? 'ucs2' : 'gsm7';
  return pdus.length === 1
    ? { outboxId: input.outboxId, encoding, pdu: pdus[0] }
    : { outboxId: input.outboxId, encoding, pdus };
}
