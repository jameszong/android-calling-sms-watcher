/**
 * 批量下载工具服务（2026-12-01 法院签收回执 v2 / B 卡，任务书 §2 D1/D4/D5/D6、§3.5）。
 *
 * 职责：把原 `main.js batchDownloadCourtPdfs` handler 的全部业务——
 * 短信拆分 → 逐链接下载 → 入库 → flush 富化 → （开关开时）逐 sdbh 签收 → 结果整形——
 * 收进本模块。所有 IO/SQL/回执依赖均由调用方注入（main.js 只装配生产依赖 + 发事件），
 * 因此本模块可零网络/零真机/零生产库单测（见 test/batchCourtDownload.test.ts）。
 *
 * 签收语义（与任务书逐条对应）：
 *  - 仅 `court_receipt_enabled` 为开才进入回执阶段；关：零回执读/零建行/零写调用；
 *  - 仅 `kind==='wssd'` 且参数完整的链接参与；dxqm/unknown 永不建行（dxqm 只下载）；
 *  - 同一 sdbh 多链接去重为一条结果：**完整链接优先**（任一链接 expected>0 且
 *    downloaded>=expected 即视为该批次已全量落盘）；court_receipts 主键是 sdbh，
 *    故 qdbh/sdsin 不同的同 sdbh 链接也只记一次（批次身份以 sdbh 为准）；
 *  - 库内已 sent → 直接产出 `{status:'sent', skipped:true}`，不重复调内核/写端点；
 *  - 部分下载 → `shouldAutoReceipt` 判定后 `markReceiptSkippedPartial`（DB 记
 *    skipped_partial，零 HTTP）；已 sent 的 partial 不降级；
 *  - 完整 → 串行调用共享内核 `sendReceiptForSdbh`（发送/幂等/核验全在内核），
 *    内核抛错不阻断整批，本 sdbh 记 failed；
 *  - smsId/deviceId 来自 `findLatestSmsDeviceIdBySdbh`（接收方向优先，内核同口径）。
 *
 * 文件面（D5）：`addCourtDocument` 的哈希去重可能删除刚落盘的新副本，故返回给
 * 渲染层的 `files` 只保留 `fileExists` 仍为真的路径；`pdfCount` 仍保留**下载成功数**
 * （过滤前），下载成功与去重副作用是两个事实，不得互相吞掉。传票事件同样只用
 * 仍存在的路径构造（不向 UI 递已删路径）。
 *
 * 红线（任务书 §5）：errors/receipts 不含完整手机号；errors.url 的 `sdsin` 值脱敏；
 * 本模块不发任何 HTTP（只经注入的 sendReceipt 内核），不做日志输出。
 */
import { normalizeVerifyMethod, shouldAutoReceipt } from './courtReceipt';
import type {
  CourtReceiptDeps,
  ReceiptParams,
  SendReceiptContext,
  SendReceiptOutcome,
} from './courtReceipt';
import type {
  CourtReceiptRow,
  LatestSmsDeviceHit,
  ReceiptSkippedPartialInput,
} from './db/courtReceiptService';

/* ============================== 形状 ============================== */

export type CourtLinkKind = 'wssd' | 'dxqm' | 'unknown';

/** processCourtLinkDetailed 的文件项（本模块只消费，不解析 URL/不落盘） */
export interface BatchDownloadedFile {
  name: string;
  filePath: string;
  fileSize: number;
  originalUrl: string;
}

/** processCourtLinkDetailed 的详细结果（字段与下载器导出契约一致） */
export interface ProcessedCourtLink {
  files: BatchDownloadedFile[];
  originalUrl: string;
  kind: CourtLinkKind;
  params: ReceiptParams | null;
  expected: number;
  downloaded: number;
  complete?: boolean;
}

/** 入库行（形状与 main.js 既有 addCourtDocument 调用逐字一致） */
export interface BatchCourtDocumentInput {
  sms_id: number | null;
  original_url: string;
  document_name: string;
  file_path: string;
  file_size: number;
  download_time: string;
  status: string;
  source_type: string;
}

/** 单条回执结果（任务书 §3.5 的 receipts[] 元素） */
export interface BatchDownloadReceiptEntry {
  sdbh: string;
  status: 'sent' | 'failed' | 'skipped_partial';
  verify?: string | null;
  /**
   * 本次/库内核验方式（2026-12-01 P2 收口）：sjhm=手机号后 4 位，
   * zjhm=原告证件号后 4 位；未核验（partial/无候选等）时缺省。
   */
  verifyMethod?: 'sjhm' | 'zjhm' | null;
  lastError?: string;
  skipped?: boolean;
}

/** IPC 返回 envelope（types.d.ts 的 batchDownloadCourtPdfs 声明同步本形状） */
export interface BatchDownloadEnvelope {
  success: boolean;
  urlCount?: number;
  pdfCount?: number;
  caseNumber?: string | null;
  files?: Array<{ name: string; size: number; path: string }>;
  hasSubpoena?: boolean;
  errors?: Array<{ url: string; error: string }>;
  receipts: BatchDownloadReceiptEntry[];
  message?: string;
}

/** 服务结果：envelope 回 IPC；subpoenaFiles 供 main.js 发既有事件（已过滤存在路径） */
export interface BatchCourtDownloadResult {
  envelope: BatchDownloadEnvelope;
  subpoenaFiles: Array<{ name: string; filePath: string }>;
}

/**
 * 全部依赖注入（生产装配见 main.js batchDownloadCourtPdfs）：
 *  - 下载/入库/flush/文件存在性/传票判定；
 *  - 回执：开关、幂等读、partial 写、短信归属、共享内核；
 *  - receiptDeps 只在单测用真实内核 + 假 HTTP/store 时注入；生产省略（内核用默认依赖）。
 */
export interface BatchCourtDownloadDeps {
  splitIntoSmsMessages(text: string): string[];
  extractCourtUrls(text: string): string[];
  extractCaseNumber(text: string): string | null;
  processCourtLinkDetailed(
    url: string,
    downloadDir: string,
    caseNumber: string | null,
  ): Promise<ProcessedCourtLink>;
  addCourtDocument(input: BatchCourtDocumentInput): void;
  flushEnrichQueue(): Promise<void>;
  isReceiptEnabled(): boolean;
  getReceiptBySdbh(sdbh: string): CourtReceiptRow | null;
  markReceiptSkippedPartial(input: ReceiptSkippedPartialInput): void;
  findLatestSmsDeviceIdBySdbh(sdbh: string): LatestSmsDeviceHit | null;
  sendReceipt(
    params: ReceiptParams,
    ctx: SendReceiptContext,
    deps?: CourtReceiptDeps,
  ): Promise<SendReceiptOutcome>;
  receiptDeps?: CourtReceiptDeps;
  resolveDeviceOwnNumbers(deviceId: string | null): string[] | Promise<string[]>;
  isSubpoenaFile(name: string): boolean;
  fileExists(filePath: string): boolean;
  now(): string;
}

/** 采集期的一条链接（sourceText = 该条短信正文；空白消息归一为 null） */
interface CollectedLink {
  link: ProcessedCourtLink;
  caseNumber: string | null;
  sourceText: string | null;
}

/** 去重后的签收目标（sdbh 维度） */
interface ReceiptTarget {
  params: ReceiptParams;
  kind: 'wssd';
  expected: number;
  downloaded: number;
  complete: boolean;
  caseNumber: string | null;
  sourceText: string | null;
}

/* ============================== 小工具 ============================== */

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error === null || error === undefined) return '';
  return String(error);
}

/**
 * errors.url / 错误串里的 `sdsin` 查询值脱敏（任务书 §5：errors 不含 sdsin）。
 * 只替换参数值，保留 host/path/sdbh/qdbh 供排障。
 */
function redactSdsin(text: string): string {
  return String(text ?? '').replace(/([?&#]sdsin=)[^&#\s]*/gi, '$1***');
}

/** 完整手机号（含可选 +86 前缀，且不得是更长数字串的一部分）。 */
const MOBILE_NUMBER_RE = /(?<!\d)(?:\+?86)?1[3-9]\d{9}(?!\d)/g;

/**
 * errors/回执错误串的统一脱敏（任务书 §5 隐私红线）：
 * `sdsin` 参数值 + 完整手机号（本机只应把后 4 位发往法院）。
 * 只替换敏感值，保留其余文本供排障。
 */
function redactSensitive(text: string): string {
  return redactSdsin(String(text ?? '')).replace(MOBILE_NUMBER_RE, '***');
}

function safeLatestSmsDevice(
  deps: BatchCourtDownloadDeps,
  sdbh: string,
): LatestSmsDeviceHit | null {
  try {
    return deps.findLatestSmsDeviceIdBySdbh(sdbh);
  } catch {
    // 归属查询失败不阻断签收：smsId/deviceId/sourceText 按空处理，内核仍会兜底
    return null;
  }
}

/* ============================== 目标收集 ============================== */

/**
 * 收集签到目标：仅 wssd+完整参数；同 sdbh 去重，完整链接覆盖 partial。
 * 保持插入序（Map 语义）＝按用户粘贴/链接出现顺序串行签收。
 */
function buildReceiptTargets(links: readonly CollectedLink[]): Map<string, ReceiptTarget> {
  const targets = new Map<string, ReceiptTarget>();
  for (const item of links) {
    const link = item.link;
    if (!link || link.kind !== 'wssd' || !link.params) continue;
    const sdbh = typeof link.params.sdbh === 'string' ? link.params.sdbh.trim() : '';
    if (!sdbh) continue;

    const expected = Number(link.expected) || 0;
    const downloaded = Number(link.downloaded) || 0;
    const complete = expected > 0 && downloaded >= expected;
    const prev = targets.get(sdbh);
    if (prev && (!complete || prev.complete)) continue;
    targets.set(sdbh, {
      params: link.params,
      kind: 'wssd',
      expected,
      downloaded,
      complete,
      caseNumber: item.caseNumber,
      sourceText: item.sourceText,
    });
  }
  return targets;
}

/* ============================== 回执编排 ============================== */

function mapKernelOutcome(
  sdbh: string,
  outcome: SendReceiptOutcome,
): BatchDownloadReceiptEntry | null {
  switch (outcome.outcome) {
    case 'done': {
      const { result } = outcome;
      const verifyMethod = normalizeVerifyMethod(result.verifyMethod);
      return {
        sdbh,
        status: result.status,
        verify: result.verify ?? null,
        ...(verifyMethod ? { verifyMethod } : {}),
        // 内核错误串可能含上游异常文本：出口统一脱敏（sdsin/完整手机号）
        ...(result.lastError ? { lastError: redactSensitive(result.lastError) } : {}),
      };
    }
    case 'skipped_sent': {
      const verifyMethod = normalizeVerifyMethod(outcome.verifyMethod);
      return {
        sdbh,
        status: 'sent',
        verify: outcome.verify ?? null,
        ...(verifyMethod ? { verifyMethod } : {}),
        skipped: true,
      };
    }
    case 'sent_in_process':
      return { sdbh, status: 'sent', verify: null, skipped: true };
    default:
      // in_flight：另一批次正在签收同一 sdbh；本批不重复记账、不等待
      return null;
  }
}

async function processReceiptTarget(
  sdbh: string,
  target: ReceiptTarget,
  deps: BatchCourtDownloadDeps,
): Promise<BatchDownloadReceiptEntry | null> {
  let existing: CourtReceiptRow | null;
  try {
    existing = deps.getReceiptBySdbh(sdbh);
  } catch {
    // 读不到既有状态时不得盲写（可能把 sent 降级），如实记 failed 并继续其他 sdbh
    return { sdbh, status: 'failed', verify: null, lastError: '读取回执失败' };
  }

  // 已 sent 幂等：不重复写端点；partial 也不得降级（任务书 §3.5 / Tom P2）
  if (existing?.status === 'sent') {
    const verifyMethod = normalizeVerifyMethod(existing.verify_method);
    return {
      sdbh,
      status: 'sent',
      verify: existing.verify_result ?? null,
      ...(verifyMethod ? { verifyMethod } : {}),
      skipped: true,
    };
  }

  const decision = shouldAutoReceipt({
    enabled: true,
    settingEnabled: true,
    kind: target.kind,
    paramsPresent: true,
    expected: target.expected,
    downloaded: target.downloaded,
    existingStatus: existing?.status ?? null,
  });
  if (decision === 'skip') return null;

  const hit = safeLatestSmsDevice(deps, sdbh);

  if (decision === 'skipped_partial') {
    try {
      deps.markReceiptSkippedPartial({
        sdbh,
        qdbh: target.params.qdbh,
        sdsin: target.params.sdsin,
        smsId: hit?.smsId ?? null,
        deviceId: hit?.deviceId ?? null,
        caseNumber: target.caseNumber,
        downloaded: target.downloaded,
        expected: target.expected,
        now: deps.now(),
      });
      return { sdbh, status: 'skipped_partial', verify: null };
    } catch {
      return { sdbh, status: 'failed', verify: null, lastError: '记录部分下载失败' };
    }
  }

  const ctx: SendReceiptContext = {
    smsId: hit?.smsId ?? null,
    deviceId: hit?.deviceId ?? null,
    caseNumber: target.caseNumber,
    // 采集期短信正文优先；批量场景无正文（空白消息）时用最新短信正文兜底。
    sourceText: target.sourceText ?? hit?.smsContent ?? null,
    resolvePhones: (deviceId) => deps.resolveDeviceOwnNumbers(deviceId),
  };

  try {
    const outcome = await deps.sendReceipt(target.params, ctx, deps.receiptDeps);
    return mapKernelOutcome(sdbh, outcome);
  } catch (e) {
    // 单 sdbh 内核异常不阻断整批；消息不含请求体/号码
    return {
      sdbh,
      status: 'failed',
      verify: null,
      lastError: redactSensitive(errorText(e)) || '签收失败',
    };
  }
}

async function collectReceipts(
  links: readonly CollectedLink[],
  deps: BatchCourtDownloadDeps,
): Promise<BatchDownloadReceiptEntry[]> {
  const receipts: BatchDownloadReceiptEntry[] = [];
  const targets = buildReceiptTargets(links);
  // 每链接串行（任务书 §3.5）：await 完一个 sdbh 再下一个，避免并发写端点。
  for (const [sdbh, target] of targets) {
    try {
      const entry = await processReceiptTarget(sdbh, target, deps);
      if (entry) receipts.push(entry);
    } catch (e) {
      receipts.push({
        sdbh,
        status: 'failed',
        verify: null,
        lastError: redactSensitive(errorText(e)) || '编排异常',
      });
    }
  }
  return receipts;
}

/* ============================== 主流程 ============================== */

/**
 * 批量下载 + 批量补签收（任务书 §2 D1/D4/D5/D6、§3.5）。
 *
 * @param textContent 用户粘贴的短信全文（可含多条）
 * @param downloadDir 法院文书下载根目录（生产 = resolveCourtDownloadDir()）
 * @param deps 注入的下载/入库/回执依赖（生产装配见 main.js）
 * @returns envelope（IPC 返回）+ subpoenaFiles（main.js 发 subpoena-downloaded 事件）
 */
export async function runBatchCourtDownload(
  textContent: string,
  downloadDir: string,
  deps: BatchCourtDownloadDeps,
): Promise<BatchCourtDownloadResult> {
  const fail = (message: string): BatchCourtDownloadResult => ({
    envelope: { success: false, message, receipts: [] },
    subpoenaFiles: [],
  });

  if (!textContent || !String(textContent).trim()) return fail('请输入短信内容');

  const messages = deps.splitIntoSmsMessages(textContent);
  const allFiles: BatchDownloadedFile[] = [];
  const collected: CollectedLink[] = [];
  const errors: Array<{ url: string; error: string }> = [];
  const caseNumbers: string[] = [];
  let totalUrls = 0;

  for (const smsText of messages) {
    const urls = deps.extractCourtUrls(smsText);
    if (urls.length === 0) continue;

    // 案号按「本消息」提取（不同法院短信可属不同案件）
    const caseNumber = deps.extractCaseNumber(smsText);
    if (caseNumber) caseNumbers.push(caseNumber);
    totalUrls += urls.length;

    // 去重口径沿用旧实现：同一条短信内重复 URL 只处理一次
    const seenUrls = new Set<string>();
    for (const url of urls) {
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);
      try {
        const detailed = await deps.processCourtLinkDetailed(url, downloadDir, caseNumber);
        allFiles.push(...detailed.files);
        collected.push({
          link: detailed,
          caseNumber,
          // 空白消息文本不构成「原告抬头」证据，归一为 null（内核再按最新短信正文兜底）
          sourceText: typeof smsText === 'string' && smsText.trim() ? smsText : null,
        });
      } catch (e) {
        errors.push({ url: redactSdsin(url), error: redactSensitive(errorText(e)) });
      }
    }
  }

  if (totalUrls === 0) return fail('未找到法院文书链接');

  const downloadTime = deps.now();
  for (const file of allFiles) {
    deps.addCourtDocument({
      sms_id: null,
      original_url: file.originalUrl,
      document_name: file.name,
      file_path: file.filePath,
      file_size: file.fileSize,
      download_time: downloadTime,
      status: 'completed',
      source_type: 'batch_download',
    });
  }
  await deps.flushEnrichQueue();

  // 开关读取失败按关处理：不在配置面失效时写法院端点（与 settingsService 同口径）
  let receiptEnabled = false;
  try {
    receiptEnabled = deps.isReceiptEnabled() === true;
  } catch {
    receiptEnabled = false;
  }
  const receipts = receiptEnabled ? await collectReceipts(collected, deps) : [];

  // D5：哈希去重可能删新副本 → 只向 UI 递仍存在的路径；pdfCount 保持下载成功数。
  const visibleFiles = allFiles.filter((file) => {
    try {
      return deps.fileExists(file.filePath) === true;
    } catch {
      return false;
    }
  });
  const subpoenaFiles = visibleFiles
    .filter((file) => {
      try {
        return deps.isSubpoenaFile(file.name) === true;
      } catch {
        return false;
      }
    })
    .map((file) => ({ name: file.name, filePath: file.filePath }));

  return {
    envelope: {
      success: true,
      urlCount: totalUrls,
      pdfCount: allFiles.length,
      caseNumber: caseNumbers.join(', ') || null,
      files: visibleFiles.map((file) => ({
        name: file.name,
        size: file.fileSize,
        path: file.filePath,
      })),
      hasSubpoena: subpoenaFiles.length > 0,
      receipts,
      ...(errors.length > 0 ? { errors } : {}),
    },
    subpoenaFiles,
  };
}