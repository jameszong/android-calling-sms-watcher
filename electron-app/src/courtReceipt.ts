/**
 * 法院文书签收回执编排（2026-12-01 卡；任务书 §3.3）。
 *
 * 职责：判断「是否应签收」→ 调法院只读核验与签收端点 → 落 court_receipts。
 * 纯判定与 IO 分离：shouldAutoReceipt / isReceiptSuccess 为纯函数；
 * runAutoReceipts / sendManualReceipt 依赖全部可注入（HTTP/存储/设置/时钟）。
 *
 * 红线（任务书 §3.7）：
 *  - 只允许 `getSfhyKg`（只读）、`checkSdryxx`（核验）、`updateSdxxBySdzt`（签收）；
 *  - dxqm 链接永不触发回执；不 import deviceMonitor/ec20（号码由调用方注入）；
 *  - 只把后 4 位发往法院；court_receipts 只存 jyz_last4；日志不带完整号码/sdsin；
 *  - 任何异常不抛穿：自动路径最坏延迟函数返回，手动路径返回结构化错误。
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
} from './db/courtReceiptService';
import { isCourtReceiptEnabled } from './settingsService';
import { normalizeOwnPhone, ownPhoneLast4 } from './phoneNumber';
import { findDeviceWithOwnNumber } from './deviceIdentity/deviceRepository';
// 链接解析唯一出处仍是 courtPdfDownloader.js（dxqm 与 wssd 两条形态）；
// 本模块只是消费者，不复制 URL 解析规则。
import { extractDxqmParams, extractUrlParams } from './courtPdfDownloader.js';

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

/** 手动补签的唯一官方域（P2-2：解析 URL 前先校验 host，杜绝任意主机上的仿冒参数）。 */
const OFFICIAL_COURT_HOST = 'zxfw.court.gov.cn';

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

export interface CourtReceiptStore {
  getReceiptBySdbh(sdbh: string): CourtReceiptRow | null;
  upsertReceiptAttempt(input: ReceiptAttemptInput): void;
  markReceiptSent(input: ReceiptSentInput): void;
  markReceiptFailed(input: ReceiptFailedInput): void;
  markReceiptSkippedPartial(input: ReceiptSkippedPartialInput): void;
  findLatestSmsDeviceIdBySdbh(sdbh: string): { smsId: number; deviceId: string | null } | null;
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
  /** 手动补签「sms 行取不到 device_id」时的兜底号码（任意已配置 own_number 的设备） */
  findFallbackOwnNumber: () => string | null;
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
    findFallbackOwnNumber: () => findDeviceWithOwnNumber()?.own_number ?? null,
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

interface VerifyOutcome {
  verifyResult: 'ok' | 'fail' | 'no_phone' | 'not_required' | 'check_error';
  verifyMethod: string | null;
  jyzLast4: string | null;
}

const EMPTY_VERIFY: VerifyOutcome = {
  verifyResult: 'check_error',
  verifyMethod: null,
  jyzLast4: null,
};

/**
 * 身份核验：getSfhyKg →（需要时）checkSdryxx。
 * 任何失败都返回三态之一，**绝不 throw**——调用方无论核验结果如何都要继续签收。
 */
async function verifyIdentity(
  params: ReceiptParams,
  deps: CourtReceiptDeps,
  getPhone: () => Promise<string | null>,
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

  let phone: string | null = null;
  try {
    phone = normalizeOwnPhone(await getPhone());
  } catch {
    phone = null;
  }
  const last4 = ownPhoneLast4(phone);
  if (!last4) {
    // 用户裁决：取不到号仍尝试签收，并如实记 no_phone
    return { verifyResult: 'no_phone', verifyMethod: null, jyzLast4: null };
  }

  try {
    const res = await deps.request(
      CHECK_SDRYXX_URL,
      JSON.stringify(buildReceiptBody(params, { jylx: 'sjhm', jyz: last4 })),
      RECEIPT_TIMEOUTS.checkSdryxx,
    );
    return {
      verifyResult: isReceiptSuccess(res.statusCode, res.json) ? 'ok' : 'fail',
      verifyMethod: 'sjhm',
      jyzLast4: last4,
    };
  } catch {
    return { verifyResult: 'check_error', verifyMethod: 'sjhm', jyzLast4: last4 };
  }
}

export interface ReceiptRunResult {
  sdbh: string;
  status: 'sent' | 'failed' | 'skipped_partial';
  verify: string | null;
  lastError?: string | null;
}

interface SendOneContext {
  smsId?: number | null;
  deviceId?: string | null;
  caseNumber?: string | null;
}

/**
 * 一个 sdbh 的完整编排：pending → 核验 → **无论核验结果**签收 → sent/failed。
 * 不自动重试；异常不抛（返回 failed）。
 */
async function sendOne(
  params: ReceiptParams,
  ctx: SendOneContext,
  deps: CourtReceiptDeps,
  getPhone: () => Promise<string | null>,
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

  const verify = await verifyIdentity(params, deps, getPhone);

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
    ...(lastError ? { lastError } : {}),
  };
}

/* ============================== 自动回执 ============================== */

export interface RunAutoReceiptsInput {
  links: readonly ReceiptLink[];
  smsId?: number | null;
  deviceId?: string | null;
  caseNumber?: string | null;
  /** opts.receipt === true（仅实时链路） */
  enabled: boolean;
  /** 号码解析注入；每批只调一次并缓存，抛错按 null */
  resolvePhone?: () => string | null | Promise<string | null>;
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

  // 号码解析每批只调一次并缓存（任务书 §3.3.3）；抛错按 null。
  let phonePromise: Promise<string | null> | null = null;
  const getPhone = (): Promise<string | null> => {
    if (!phonePromise) {
      phonePromise = Promise.resolve()
        .then(() => (input.resolvePhone ? input.resolvePhone() : null))
        .catch(() => null)
        .then((value) => normalizeOwnPhone(value));
    }
    return phonePromise;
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

      // P2-3：进程内去重——同一 sdbh 正在签收 / 本进程已签收 ⇒ 静默跳过
      //（不建行、不调用；并发两条短信/自动+手动交叉都安全）。
      if (inFlightSdbh.has(sdbh) || sentInProcess.has(sdbh)) continue;
      inFlightSdbh.add(sdbh);
      try {
        results.push(
          await sendOne(
            params,
            {
              smsId: input.smsId ?? null,
              deviceId: input.deviceId ?? null,
              caseNumber: input.caseNumber ?? null,
            },
            d,
            getPhone,
          ),
        );
      } finally {
        inFlightSdbh.delete(sdbh);
      }
    } catch (e) {
      // 单链接异常不阻断整批；错误消息不含号码/请求体。
      console.error('[CourtReceipt] 自动回执编排异常:', errorMessage(e));
      const sdbh = link && link.params ? link.params.sdbh : '';
      if (sdbh) results.push({ sdbh, status: 'failed', verify: null, lastError: '编排异常' });
    }
  }
  return results;
}

/* ============================== 手动补签 ============================== */

export interface ManualReceiptInput {
  url: string;
  deviceId?: string | null;
  caseNumber?: string | null;
  /** 按 deviceId 解析本机号码（生产 = main.js resolveDeviceOwnNumber）；抛错按 null */
  resolvePhone?: (deviceId: string | null) => string | null | Promise<string | null>;
}

export interface ManualReceiptResult {
  ok: boolean;
  status?: string;
  verify?: string;
  message: string;
  sdbh?: string;
}

/**
 * 用户显式「补签收」：跳过实时/设置门（用户动作），但仍先读 court_receipts——
 * sent 直接返回；failed 可重试。dxqm/未知链接明确报错，绝不调用写端点。
 */
export async function sendManualReceipt(
  input: ManualReceiptInput,
  deps?: CourtReceiptDeps,
): Promise<ManualReceiptResult> {
  const d = deps ?? defaultDeps();
  const url = typeof input?.url === 'string' ? input.url.trim() : '';
  if (!url) return { ok: false, status: 'error', message: 'url 不能为空' };

  // P2-2（2026-12-01 收口）：手动补签是唯一显式写入口，**解析前**先校验官方域。
  // 只认 zxfw.court.gov.cn（URL 解析后 hostname 已小写化，比较大小写不敏感）；
  // 非官方域/不可解析 URL 一律拒绝，不读 sms、不调任何端点。
  let hostname = '';
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    hostname = '';
  }
  if (hostname !== OFFICIAL_COURT_HOST) {
    return {
      ok: false,
      status: 'error',
      message: '仅支持法院官方链接（zxfw.court.gov.cn）',
    };
  }

  try {
    if (extractDxqmParams(url)) {
      return {
        ok: false,
        status: 'error',
        message: 'dxqm 签字确认链接不支持签收（仅 wssd 送达链接）',
      };
    }
  } catch {
    /* 解析失败按未知链接处理 */
  }
  const params = extractUrlParams(url);
  if (!params) {
    return {
      ok: false,
      status: 'error',
      message: '未能解析送达批次参数（仅支持法院 wssd 送达链接）',
    };
  }

  const sdbh = params.sdbh;
  try {
    const existing = d.store.getReceiptBySdbh(sdbh);
    if (existing?.status === 'sent') {
      return {
        ok: true,
        status: 'sent',
        verify: existing.verify_result ?? undefined,
        message: '该送达批次已签收（幂等跳过）',
        sdbh,
      };
    }

    // P2-3：进程内守卫——同时刻只允许一个 sdbh 在途；本进程已签收成功（含落库失败）
    // 直接返回已签收，绝不再调写端点。检查与登记必须在首个 await 之前完成（同步段）。
    if (inFlightSdbh.has(sdbh)) {
      return {
        ok: false,
        status: 'pending',
        message: '该送达批次正在签收中，请稍后查看结果',
        sdbh,
      };
    }
    if (sentInProcess.has(sdbh)) {
      return {
        ok: true,
        status: 'sent',
        message: '该送达批次已签收（本次运行内已提交，幂等跳过）',
        sdbh,
      };
    }
    inFlightSdbh.add(sdbh);
    try {
      const hit = d.store.findLatestSmsDeviceIdBySdbh(sdbh);
      const deviceId = input.deviceId ?? hit?.deviceId ?? null;

      let phone: string | null = null;
      try {
        phone = normalizeOwnPhone(input.resolvePhone ? await input.resolvePhone(deviceId) : null);
      } catch {
        phone = null;
      }
      if (!phone && deviceId === null) {
        // 「取不到 sms 行」→ 任意已配置 own_number 的设备兜底（任务书 §3.3.4）。
        // 裁决（P2-4）：deviceId 非 null 时严格使用接收设备号码，绝不跨设备兜底。
        try {
          phone = normalizeOwnPhone(d.findFallbackOwnNumber());
        } catch {
          phone = null;
        }
      }

      const result = await sendOne(
        params,
        { smsId: hit?.smsId ?? null, deviceId, caseNumber: input.caseNumber ?? null },
        d,
        async () => phone,
      );
      return {
        ok: result.status === 'sent',
        status: result.status,
        verify: result.verify ?? undefined,
        message:
          result.status === 'sent'
            ? '已向法院标记该送达批次为已查阅/已签收'
            : result.lastError || '签收失败',
        sdbh,
      };
    } finally {
      inFlightSdbh.delete(sdbh);
    }
  } catch (e) {
    return { ok: false, status: 'error', message: errorMessage(e) || '签收失败', sdbh };
  }
}