/**
 * 法院文书签收回执编排（2026-12-01 卡 v1；2026-12-01 v2/A2 双卡与证件号兜底）。
 *
 * 职责：判断「是否应签收」→ 调法院只读核验与签收端点 → 落 court_receipts。
 * 纯判定与 IO 分离：shouldAutoReceipt / isReceiptSuccess / isCheckSuccess /
 * buildVerifyCandidates 为纯函数；sendReceiptForSdbh 是自动链与批量下载的
 * **共享内核**，依赖全部可注入（HTTP/存储/设置/时钟/原告证件号查询）。
 *
 * 核验候选序列（v2 §3.4 D3）：手机号（≤2，jylx='sjhm'）→ 原告证件号后 4 位
 * （jylx='zjhm'）。HTTP 2xx+code===200 成功；2xx+code!==200 业务失败试下一候选；
 * 非 2xx/网络异常 → check_error 并**停止后续候选**（429/5xx 不是业务失败）。
 *
 * 红线（任务书 §3.7 / §5）：
 *  - 只允许 `getSfhyKg`（只读）、`checkSdryxx`（核验）、`updateSdxxBySdzt`（签收）；
 *  - dxqm 链接永不触发回执；不 import deviceMonitor/ec20（号码由调用方注入）；
 *  - 只把后 4 位发往法院；court_receipts 只存 jyz_last4；日志不带完整号码/sdsin；
 *  - 任何异常不抛穿：自动/批量路径最坏延迟函数返回。
 */
import { postCourtJson } from './courtApi';
import {
  getReceiptBySdbh,
  upsertReceiptAttempt,
  markReceiptSent,
  markReceiptFailed,
  markReceiptSkippedPartial,
  findLatestSmsDeviceIdBySdbh,
  type CourtReceiptRow,
  type ReceiptAttemptInput,
  type ReceiptFailedInput,
  type ReceiptSentInput,
  type ReceiptSkippedPartialInput,
  type ReceiptVerifyResult,
} from './db/courtReceiptService';
import { isCourtReceiptEnabled } from './settingsService';
import { ownPhoneLast4 } from './phoneNumber';
import { findDeviceWithOwnNumbers } from './deviceIdentity/deviceRepository';
import { collectOwnPhoneNumbers } from './devicePhoneNumbers';
import { findPlaintiffIdLast4 } from './db/partyQuery';

/* ============================== 端点与超时 ============================== */

const API_BASE = 'https://zxfw.court.gov.cn/yzw/yzw-zxfw-sdfw/api/v1/sdfw';
export const GET_SFHY_KG_URL = `${API_BASE}/getSfhyKg`;
export const CHECK_SDRYXX_URL = `${API_BASE}/checkSdryxx`;
export const UPDATE_SDXX_BY_SDZT_URL = `${API_BASE}/updateSdxxBySdzt`;

/** 超时（任务书 §3.3.2：核验 10s，签收 15s） */
export const RECEIPT_TIMEOUTS = {
  getSfhyKg: 10000,
  checkSdryxx: 10000,
  updateSdxxBySdzt: 15000,
} as const;


/* ============================== 进程内幂等守卫 ============================== */
/**
 * P2-3（2026-12-01 收口）：同一 sdbh 的进程内并发/重复写保护。
 *  - `inFlightSdbh`：编排进行中（自动并发/手动连点/自动+手动交叉）⇒ 后来者直接跳过，
 *    绝不并发调用 updateSdxxBySdzt；
 *  - `sentInProcess`：本进程内已签收成功（**即使 markReceiptSent 落库失败也保留**）——
 *    库内状态可能仍是 pending/failed，若无此守卫会在下一次触发时立即重复写端点。
 * 写端点跨进程幂等未实测，故只做进程内；进程重启后仍以 court_receipts.status 为准。
 */
const inFlightSdbh = new Set<string>();
const sentInProcess = new Set<string>();

/** 单测专用：重置进程内守卫（避免用例间状态串扰；生产不调用）。 */
export function __resetReceiptGuardsForTest(): void {
  inFlightSdbh.clear();
  sentInProcess.clear();
}

/* ============================== 形状 ============================== */

export interface ReceiptParams {
  sdbh: string;
  qdbh: string;
  sdsin: string;
  mm?: string | null;
}

export type ReceiptLinkKind = 'wssd' | 'dxqm' | 'unknown';

/** processCourtLinkDetailed 产出的链接结果（本模块只消费，不依赖下载器内部） */
export interface ReceiptLink {
  originalUrl?: string;
  kind: ReceiptLinkKind;
  params: ReceiptParams | null;
  expected: number;
  downloaded: number;
  complete?: boolean;
}

export type AutoReceiptDecision = 'send' | 'skipped_partial' | 'skip';

/** 自动回执触发判定（纯函数，表驱动可测；任务书 §3.3.1） */
export interface ShouldAutoReceiptInput {
  /** 仅实时链路传入（opts.receipt === true） */
  enabled: boolean;
  /** court_receipt_enabled（缺省/空/未知视为开） */
  settingEnabled: boolean;
  kind: ReceiptLinkKind;
  paramsPresent: boolean;
  expected: number;
  downloaded: number;
  /** 库内既有 status（sent ⇒ 幂等跳过） */
  existingStatus: string | null;
}

export function shouldAutoReceipt(input: ShouldAutoReceiptInput): AutoReceiptDecision {
  if (!input.enabled || !input.settingEnabled) return 'skip';
  if (input.kind !== 'wssd' || !input.paramsPresent) return 'skip';
  if (input.existingStatus === 'sent') return 'skip';
  if (input.expected <= 0) return 'skip';
  if (input.downloaded < input.expected) return 'skipped_partial';
  return 'send';
}

/** 签收成功判据（任务书 §3.3.2）：HTTP 2xx 且（code===200 或 success===true）。 */
export function isReceiptSuccess(statusCode: number, json: unknown): boolean {
  if (!(statusCode >= 200 && statusCode < 300)) return false;
  if (!json || typeof json !== 'object') return false;
  const obj = json as { code?: unknown; success?: unknown };
  return obj.code === 200 || obj.success === true;
}

/**
 * 核验成功判据（v2 §3.4 D3）：HTTP 2xx 且 `json.code===200`。
 * 与签收判据分开：核验端点成功语义严格为 code 200；`success:true` 不冒充。
 */
export function isCheckSuccess(statusCode: number, json: unknown): boolean {
  if (!(statusCode >= 200 && statusCode < 300)) return false;
  if (!json || typeof json !== 'object') return false;
  return (json as { code?: unknown }).code === 200;
}

/** 一次 `checkSdryxx` 候选（jylx 决定 jyz 是手机号还是证件号后 4 位）。 */
export interface VerifyCandidate {
  method: 'sjhm' | 'zjhm';
  jyz: string;
}

/** 核验输入（v2 §3.4）：号码 ≤2、去重；证件号后 4 位可含字母。 */
export interface VerifyInput {
  phones: string[];
  idLast4: string | null;
}

/**
 * 显式候选序列（纯函数，表驱动可测）：先手机号（≤2，按输入序去重），
 * 再证件号后 4 位。手机号必须过 ownPhoneLast4（serial/短号天然拒绝）；
 * 证件号不套手机口径（USCC 尾段 `4U2Q` 合法）。
 */
export function buildVerifyCandidates(input: VerifyInput): VerifyCandidate[] {
  const out: VerifyCandidate[] = [];
  const phones = Array.isArray(input?.phones) ? input.phones : [];
  const seen = new Set<string>();
  for (const raw of phones) {
    if (typeof raw !== 'string') continue;
    const phone = raw.trim();
    if (!phone || seen.has(phone)) continue;
    seen.add(phone);
    const last4 = ownPhoneLast4(phone);
    if (!last4) continue;
    out.push({ method: 'sjhm', jyz: last4 });
    if (out.length >= 2) break;
  }
  const idLast4Value = typeof input?.idLast4 === 'string' ? input.idLast4.trim() : '';
  if (idLast4Value) out.push({ method: 'zjhm', jyz: idLast4Value });
  return out;
}

export interface CourtReceiptStore {
  getReceiptBySdbh(sdbh: string): CourtReceiptRow | null;
  upsertReceiptAttempt(input: ReceiptAttemptInput): void;
  markReceiptSent(input: ReceiptSentInput): void;
  markReceiptFailed(input: ReceiptFailedInput): void;
  markReceiptSkippedPartial(input: ReceiptSkippedPartialInput): void;
  findLatestSmsDeviceIdBySdbh(
    sdbh: string,
  ): { smsId: number; deviceId: string | null; smsContent: string | null } | null;
}

export interface CourtHttpResponse {
  statusCode: number;
  json: unknown;
  raw: string;
}

/** 依赖注入（生产默认值见 defaultDeps；单测全部注入假件）。 */
export interface CourtReceiptDeps {
  request: (url: string, body: string, timeoutMs: number) => Promise<CourtHttpResponse>;
  store: CourtReceiptStore;
  isSettingEnabled: () => boolean;
  now: () => string;
  /**
   * 「sms 行无 device_id / 未命中」时的兜底号码候选（任意已配置主/副号的设备，
   * 主→副顺序、去重、最多 2）。v2 §3.4：只在 deviceId === null 时使用。
   */
  findFallbackOwnNumbers: () => string[];
  /** 原告证件号后 4 位查询（v2 §3.3；缺省 = db/partyQuery，测试注入假件） */
  findPlaintiffIdLast4: (input: {
    caseNumber?: string | null;
    smsId?: number | null;
    sourceText?: string | null;
  }) => string | null;
}

function defaultDeps(): CourtReceiptDeps {
  return {
    request: postCourtJson,
    store: {
      getReceiptBySdbh,
      upsertReceiptAttempt,
      markReceiptSent,
      markReceiptFailed,
      markReceiptSkippedPartial,
      findLatestSmsDeviceIdBySdbh,
    },
    isSettingEnabled: () => isCourtReceiptEnabled(),
    now: () => new Date().toISOString(),
    findFallbackOwnNumbers: () => findDeviceWithOwnNumbers()?.numbers ?? [],
    findPlaintiffIdLast4,
  };
}

/* ============================== 内部工具 ============================== */

/** 请求体：{sdbh,qdbh,sdsin} + 非空 mm（任务书 §3.5；无 mm 行为不变）。 */
export function buildReceiptBody(
  params: ReceiptParams,
  extra?: Record<string, string>,
): Record<string, string> {
  const body: Record<string, string> = {
    sdbh: params.sdbh,
    qdbh: params.qdbh,
    sdsin: params.sdsin,
  };
  if (params.mm) body.mm = params.mm;
  if (extra) Object.assign(body, extra);
  return body;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error === null || error === undefined) return '';
  return String(error);
}

function describeUpdateFailure(res: CourtHttpResponse): string {
  if (!(res.statusCode >= 200 && res.statusCode < 300)) return `HTTP ${res.statusCode}`;
  const code =
    res.json && typeof res.json === 'object'
      ? (res.json as { code?: unknown }).code
      : undefined;
  return code !== undefined ? `业务返回失败（code=${String(code)}）` : '业务返回失败（无法解析响应）';
}

/**
 * 核验结果（v2 §3.4 D3）：
 *  - ok / fail / check_error / not_required；
 *  - no_credential：既无手机号也无原告证件号（v2 取代旧 no_phone；`court_receipts`
 *    `verify_result` 取值域同步扩此值，列 TEXT 无 DDL 变更）。
 * `verify_method` 记最后一次候选的 sjhm|zjhm；`jyz_last4` 可含字母。
 */
export type VerifyResultValue = ReceiptVerifyResult;

interface VerifyOutcome {
  verifyResult: VerifyResultValue;
  verifyMethod: 'sjhm' | 'zjhm' | null;
  jyzLast4: string | null;
}

const EMPTY_VERIFY: VerifyOutcome = {
  verifyResult: 'check_error',
  verifyMethod: null,
  jyzLast4: null,
};

/**
 * 身份核验：getSfhyKg →（需要时）按候选序列逐个 checkSdryxx。
 *
 * 分类（v2 §3.4 / Tom P2 裁决）：
 *  - HTTP 2xx + code===200 → ok(method)；
 *  - HTTP 2xx + code!==200 → 业务失败，试下一候选（phone2 / zjhm）；
 *  - HTTP 非 2xx / 网络异常 → check_error，**立即停止**（429/5xx 不得被当业务失败）；
 *  - 无任何候选 → no_credential；候选全业务失败 → fail。
 * 任何失败都返回结果对象，**绝不 throw**——调用方无论核验结果如何都要继续签收。
 */
async function verifyIdentity(
  params: ReceiptParams,
  deps: CourtReceiptDeps,
  input: VerifyInput,
): Promise<VerifyOutcome> {
  const body = buildReceiptBody(params);
  let kg: CourtHttpResponse;
  try {
    kg = await deps.request(GET_SFHY_KG_URL, JSON.stringify(body), RECEIPT_TIMEOUTS.getSfhyKg);
  } catch {
    return { ...EMPTY_VERIFY };
  }
  // P2-1（2026-12-01 收口）：官方 bundle 同时接受 boolean true 与字符串 'true'。
  // 只有 HTTP 200 且二者之一才进入核验；其余响应（false/非 200/不可解析）记
  // not_required 并继续签收（用户裁决：核验失败不阻断）。网络/超时异常仍是 check_error。
  const data = kg.json && typeof kg.json === 'object'
    ? (kg.json as { data?: unknown }).data
    : undefined;
  const needsVerify = kg.statusCode === 200 && (data === true || data === 'true');
  if (!needsVerify) {
    return { verifyResult: 'not_required', verifyMethod: null, jyzLast4: null };
  }

  const candidates = buildVerifyCandidates(input);
  if (candidates.length === 0) {
    // 无手机号且无原告证件号：仍按用户裁决继续签收，如实记 no_credential
    return { verifyResult: 'no_credential', verifyMethod: null, jyzLast4: null };
  }

  let last: VerifyCandidate | null = null;
  for (const candidate of candidates) {
    last = candidate;
    let res: CourtHttpResponse;
    try {
      res = await deps.request(
        CHECK_SDRYXX_URL,
        JSON.stringify(
          buildReceiptBody(params, { jylx: candidate.method, jyz: candidate.jyz }),
        ),
        RECEIPT_TIMEOUTS.checkSdryxx,
      );
    } catch {
      // 网络/超时：不把瞬时故障当业务失败，也不再换候选
      return {
        verifyResult: 'check_error',
        verifyMethod: candidate.method,
        jyzLast4: candidate.jyz,
      };
    }
    if (!(res.statusCode >= 200 && res.statusCode < 300)) {
      // 429/5xx 等：check_error 并停止后续候选（不是“口令错误”）
      return {
        verifyResult: 'check_error',
        verifyMethod: candidate.method,
        jyzLast4: candidate.jyz,
      };
    }
    if (isCheckSuccess(res.statusCode, res.json)) {
      return {
        verifyResult: 'ok',
        verifyMethod: candidate.method,
        jyzLast4: candidate.jyz,
      };
    }
    // HTTP 2xx 但 code!==200：业务失败 → 下一候选
  }

  return {
    verifyResult: 'fail',
    verifyMethod: last?.method ?? null,
    jyzLast4: last?.jyz ?? null,
  };
}

export interface ReceiptRunResult {
  sdbh: string;
  status: 'sent' | 'failed' | 'skipped_partial';
  verify: string | null;
  /**
   * 本次实际尝试（或成功）的核验方式（2026-12-01 P2 收口）：
   * 来自 verifyIdentity 的 verify.verifyMethod；未进入核验（not_required /
   * no_credential / 建账失败）时缺省——面板不得显示伪方式。
   */
  verifyMethod?: 'sjhm' | 'zjhm' | null;
  lastError?: string | null;
}

/**
 * 把库内/上游的 verify_method 收敛到 sjhm|zjhm|null。
 * 历史脏值不冒充核验方式（面板与回执投影共用本判据）。
 */
export function normalizeVerifyMethod(value: unknown): 'sjhm' | 'zjhm' | null {
  return value === 'sjhm' || value === 'zjhm' ? value : null;
}

interface SendOneContext {
  smsId?: number | null;
  deviceId?: string | null;
  caseNumber?: string | null;
  /** 短信正文（证件号断链兜底输入；内核已用它查好 idLast4，此处一并记账/排障） */
  sourceText?: string | null;
  /** 号码候选（内核解析、去重、≤2；sendOne 不跨设备解析） */
  phones?: string[];
  /** 原告证件号后 4 位（内核查好；可含字母） */
  idLast4?: string | null;
}

/**
 * 一个 sdbh 的完整编排：pending → 核验 → **无论核验结果**签收 → sent/failed。
 * 不自动重试；异常不抛（返回 failed）。
 */
async function sendOne(
  params: ReceiptParams,
  ctx: SendOneContext,
  deps: CourtReceiptDeps,
): Promise<ReceiptRunResult> {
  const { sdbh, qdbh, sdsin } = params;
  try {
    deps.store.upsertReceiptAttempt({
      sdbh,
      qdbh,
      sdsin,
      smsId: ctx.smsId ?? null,
      deviceId: ctx.deviceId ?? null,
      caseNumber: ctx.caseNumber ?? null,
      now: deps.now(),
    });
  } catch (e) {
    // DB 写失败：不留半截状态，也不再调写端点（无法记账的签收是危险的）
    console.error('[CourtReceipt] 记录回执尝试失败:', errorMessage(e));
    return { sdbh, status: 'failed', verify: null, lastError: '记录回执失败' };
  }

  const verify = await verifyIdentity(params, deps, {
    phones: ctx.phones ?? [],
    idLast4: ctx.idLast4 ?? null,
  });

  let status: 'sent' | 'failed' = 'failed';
  let lastError: string | null = null;
  try {
    const res = await deps.request(
      UPDATE_SDXX_BY_SDZT_URL,
      JSON.stringify(buildReceiptBody(params)),
      RECEIPT_TIMEOUTS.updateSdxxBySdzt,
    );
    if (isReceiptSuccess(res.statusCode, res.json)) {
      status = 'sent';
    } else {
      lastError = describeUpdateFailure(res);
    }
  } catch (e) {
    lastError = errorMessage(e) || '签收请求失败';
  }

  // P2-3：签收成功即登记进程内 sent——**先于落库**；即使 markReceiptSent 随后抛错，
  // 守卫仍保留，避免「签收成功但记账失败」导致的下一次触发立即重复写端点。
  if (status === 'sent') sentInProcess.add(sdbh);

  try {
    if (status === 'sent') {
      deps.store.markReceiptSent({
        sdbh,
        verifyMethod: verify.verifyMethod,
        verifyResult: verify.verifyResult,
        jyzLast4: verify.jyzLast4,
        now: deps.now(),
      });
    } else {
      deps.store.markReceiptFailed({
        sdbh,
        verifyMethod: verify.verifyMethod,
        verifyResult: verify.verifyResult,
        jyzLast4: verify.jyzLast4,
        lastError,
        now: deps.now(),
      });
    }
  } catch (e) {
    console.error('[CourtReceipt] 回执状态落库失败:', errorMessage(e));
  }

  return {
    sdbh,
    status,
    verify: verify.verifyResult,
    ...(verify.verifyMethod ? { verifyMethod: verify.verifyMethod } : {}),
    ...(lastError ? { lastError } : {}),
  };
}

/* ============================== 共享内核（v2 §3.4 D4） ============================== */

/** 共享内核调用上下文（自动链/旧手动入口共用；号码/证件号由内核解析） */
export interface SendReceiptContext {
  smsId?: number | null;
  deviceId?: string | null;
  caseNumber?: string | null;
  /** 短信正文；缺省由 findLatestSmsDeviceIdBySdbh 的命中行补全 */
  sourceText?: string | null;
  /**
   * 号码候选解析（接收设备维度）。deviceId 非 null 时**不得**跨设备兜底；
   * deviceId 为 null 时内核用 deps.findFallbackOwnNumbers（主/副 ≤2）。
   */
  resolvePhones?: (deviceId: string | null) => string[] | Promise<string[]>;
}

/** 内核结果：执行完毕 / 库内已签收 / 并发在途 / 本进程已签收 */
export type SendReceiptOutcome =
  | { outcome: 'skipped_sent'; verify: string | null; verifyMethod?: 'sjhm' | 'zjhm' | null }
  | { outcome: 'in_flight' }
  | { outcome: 'sent_in_process' }
  | { outcome: 'done'; result: ReceiptRunResult };

/**
 * sdbh 级共享内核：sent 幂等 + 进程内守卫 + 按 sdbh 取最新短信归属
 * （smsId/deviceId/正文）+ 号码候选 + 原告证件号后 4 位 + sendOne。
 *
 * 不抛穿：号码/证件号查询失败按空处理（仍继续签收）；DB 幂等读失败则放弃本次
 * （无法确认是否已签收时绝不重复写端点）。
 */
export async function sendReceiptForSdbh(
  params: ReceiptParams,
  ctx: SendReceiptContext = {},
  deps?: CourtReceiptDeps,
): Promise<SendReceiptOutcome> {
  const d = deps ?? defaultDeps();
  const sdbh = params.sdbh;

  try {
    const existing = d.store.getReceiptBySdbh(sdbh);
    if (existing?.status === 'sent') {
      // 幂等跳过：库内 verify_method 只经 normalize（历史值不冒充 sjhm/zjhm）
      const verifyMethod = normalizeVerifyMethod(existing.verify_method);
      return {
        outcome: 'skipped_sent',
        verify: existing.verify_result ?? null,
        ...(verifyMethod ? { verifyMethod } : {}),
      };
    }
  } catch (e) {
    console.error('[CourtReceipt] 读取回执状态失败:', errorMessage(e));
    return {
      outcome: 'done',
      result: { sdbh, status: 'failed', verify: null, lastError: '读取回执失败' },
    };
  }

  // P2-3：检查与登记必须在首个 await 之前完成（同步段）。
  if (inFlightSdbh.has(sdbh)) return { outcome: 'in_flight' };
  if (sentInProcess.has(sdbh)) return { outcome: 'sent_in_process' };
  inFlightSdbh.add(sdbh);
  try {
    let hit: { smsId: number; deviceId: string | null; smsContent: string | null } | null = null;
    try {
      hit = d.store.findLatestSmsDeviceIdBySdbh(sdbh);
    } catch (e) {
      // 归属查询失败不阻断：用调用方上下文继续（deviceId/smsId 可能为 null）
      console.error('[CourtReceipt] 短信归属查询失败:', errorMessage(e));
      hit = null;
    }
    const deviceId = ctx.deviceId ?? hit?.deviceId ?? null;
    const smsId = ctx.smsId ?? hit?.smsId ?? null;
    const sourceText = ctx.sourceText ?? hit?.smsContent ?? null;

    let phones: string[] = [];
    try {
      const resolved = ctx.resolvePhones ? await ctx.resolvePhones(deviceId) : [];
      phones = collectOwnPhoneNumbers(resolved, 2);
    } catch {
      phones = [];
    }
    if (phones.length === 0 && deviceId === null) {
      // 「取不到 sms 行」→ 任意已配置主/副号的设备兜底（v2 §3.4）；
      // 裁决（P2-4 延续）：deviceId 非 null 时严格使用接收设备号码，绝不跨设备。
      try {
        phones = collectOwnPhoneNumbers(d.findFallbackOwnNumbers(), 2);
      } catch {
        phones = [];
      }
    }

    let idLast4Value: string | null = null;
    try {
      idLast4Value = d.findPlaintiffIdLast4({
        caseNumber: ctx.caseNumber ?? null,
        smsId,
        sourceText,
      });
    } catch {
      idLast4Value = null;
    }

    const result = await sendOne(
      params,
      {
        smsId,
        deviceId,
        caseNumber: ctx.caseNumber ?? null,
        sourceText,
        phones,
        idLast4: idLast4Value,
      },
      d,
    );
    return { outcome: 'done', result };
  } finally {
    inFlightSdbh.delete(sdbh);
  }
}

/* ============================== 自动回执 ============================== */

export interface RunAutoReceiptsInput {
  links: readonly ReceiptLink[];
  smsId?: number | null;
  deviceId?: string | null;
  caseNumber?: string | null;
  /** 短信正文（证件号断链兜底；processSmsCourtLinks 直接传原文） */
  smsContent?: string | null;
  /** opts.receipt === true（仅实时链路） */
  enabled: boolean;
  /** 号码候选解析注入（复数）；每批只调一次并缓存，抛错按空数组 */
  resolvePhones?: () => string[] | Promise<string[]>;
}

/**
 * 自动回执入口（processSmsCourtLinks 成功分支末尾 await 调用）。
 * 不满足触发条件 → 零建行零 HTTP；永不抛。
 */
export async function runAutoReceipts(
  input: RunAutoReceiptsInput,
  deps?: CourtReceiptDeps,
): Promise<ReceiptRunResult[]> {
  const results: ReceiptRunResult[] = [];
  const d = deps ?? defaultDeps();

  if (input.enabled !== true) return results;

  let settingEnabled = false;
  try {
    settingEnabled = d.isSettingEnabled() === true;
  } catch {
    settingEnabled = false;
  }
  if (!settingEnabled) return results;

  // 号码解析每批只调一次并缓存（v1 §3.3.3 语义保留）；抛错按空数组。
  let phonesPromise: Promise<string[]> | null = null;
  const getPhones = (): Promise<string[]> => {
    if (!phonesPromise) {
      phonesPromise = Promise.resolve()
        .then(() => (input.resolvePhones ? input.resolvePhones() : []))
        .catch(() => [])
        .then((value) => (Array.isArray(value) ? value : []));
    }
    return phonesPromise;
  };

  const links = Array.isArray(input.links) ? input.links : [];
  const seen = new Set<string>();
  for (const link of links) {
    try {
      if (!link || link.kind !== 'wssd' || !link.params) continue;
      const params = link.params;
      const sdbh = params.sdbh;
      if (!sdbh || seen.has(sdbh)) continue;
      seen.add(sdbh);

      const existing = d.store.getReceiptBySdbh(sdbh);
      const decision = shouldAutoReceipt({
        enabled: true,
        settingEnabled: true,
        kind: link.kind,
        paramsPresent: true,
        expected: link.expected,
        downloaded: link.downloaded,
        existingStatus: existing?.status ?? null,
      });

      if (decision === 'skip') continue;
      if (decision === 'skipped_partial') {
        d.store.markReceiptSkippedPartial({
          sdbh,
          qdbh: params.qdbh,
          sdsin: params.sdsin,
          smsId: input.smsId ?? null,
          deviceId: input.deviceId ?? null,
          caseNumber: input.caseNumber ?? null,
          downloaded: link.downloaded,
          expected: link.expected,
          now: d.now(),
        });
        results.push({ sdbh, status: 'skipped_partial', verify: null });
        continue;
      }

      // 内核内部做进程内去重（inFlight / sentInProcess）：自动路径对
      // 「正在签收/本进程已签收」静默跳过，不产出结果（v1 语义保留）。
      const outcome = await sendReceiptForSdbh(
        params,
        {
          smsId: input.smsId ?? null,
          deviceId: input.deviceId ?? null,
          caseNumber: input.caseNumber ?? null,
          sourceText: input.smsContent ?? null,
          resolvePhones: () => getPhones(),
        },
        d,
      );
      if (outcome.outcome === 'done') results.push(outcome.result);
    } catch (e) {
      // 单链接异常不阻断整批；错误消息不含号码/请求体。
      console.error('[CourtReceipt] 自动回执编排异常:', errorMessage(e));
      const sdbh = link && link.params ? link.params.sdbh : '';
      if (sdbh) results.push({ sdbh, status: 'failed', verify: null, lastError: '编排异常' });
    }
  }
  return results;
}

