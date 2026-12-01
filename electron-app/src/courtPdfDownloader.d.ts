/**
 * src/courtPdfDownloader.js（历史 .js 模块，不在 tsconfig.include）的最小类型声明。
 *
 * 仅声明 TS 消费方实际用到的导出的子集（传票文件名检测，M4 待办快照用，
 * 任务书 §4.3 summons_unscheduled 行——检测口径唯一出处仍是 .js 本体，
 * 本声明不复制正则）。后续 TS 消费方新增导出时按 .js 的 JSDoc 同步补，
 * 不得在此改写语义。先例：src/db/better-sqlite3-multiple-ciphers.d.ts。
 */

/** 文件名是否命中「传票」（/传票/ 测试；空入参 false） */
export function isSubpoenaFile(filename: string | null | undefined): boolean;

/** 从文本抽取标准案号子串（CASE_NUMBER_REGEX 组 1，去【】外壳；无命中 null。卡⑧ batchCaseNumber 消费，口径唯一出处仍是 .js 本体） */
export function extractCaseNumber(text: string | null | undefined): string | null;

/** 法院送达链接参数（2026-12-01 起含 mm；mm 仅出现在新链接形态） */
export interface CourtUrlParams {
  sdbh: string;
  qdbh: string;
  sdsin: string;
  mm: string | null;
}

/** 解析 sdbh/qdbh/sdsin（+可选 mm）——普通 query 与 SPA hash 路由双形态；缺参 → null */
export function extractUrlParams(url: string): CourtUrlParams | null;

/**
 * 日志脱敏（P1-2，2026-12-01）：只保留 `protocol//host/pathname`，丢弃 search/hash
 * （sdsin 与 SPA hash 路由、OSS 签名参数都在其中）；解析失败 → '[invalid-url]'。
 * 所有打印 URL 的日志必须经此函数（禁止直接拼接完整 URL）。
 */
export function redactCourtUrl(url: string): string;

/** 单链接 detailed 结果（2026-12-01 回执卡：给回执编排 expected/downloaded） */
export interface DetailedLinkResult {
  files: Array<{ name: string; filePath: string; fileSize: number; originalUrl: string }>;
  originalUrl: string;
  kind: 'wssd' | 'dxqm' | 'unknown';
  params: CourtUrlParams | null;
  expected: number;
  downloaded: number;
  complete: boolean;
}

/** 单链接 detailed 层（旧 processCourtLink 为其 files 薄包装） */
export function processCourtLinkDetailed(
  url: string,
  downloadDir: string,
  caseNumber?: string | null,
  smsId?: number | null,
): Promise<DetailedLinkResult>;

/** 多链接 detailed 层（旧 checkAndProcessCourtLinks 为 files 薄包装） */
export function checkAndProcessCourtLinksDetailed(
  smsContent: string,
  downloadDir: string,
  caseNumber?: string | null,
  smsId?: number | null,
): Promise<{ files: DetailedLinkResult['files']; links: DetailedLinkResult[] }>;

/** 从下载文件列表中筛出传票文件项 */
export function findSubpoenaFiles(
  files: Array<{ name: string; filePath: string }>,
): Array<{ name: string; filePath: string }>;

/**
 * 解析 dxqm（短信签名/签字确认）SPA 链接：hash 路由命中
 * `pagesOther/pc/dxqm/index?id=<hex>` 且 id 非空 → `{ id }`，否则 null。
 * 2026-10-12 卡新增（TS 消费方 = test/courtPdfDownloader.dxqm.test.ts）。
 */
export function extractDxqmParams(url: string): { id: string } | null;

/** dxqm 单文件两步取件（只读 GET getDxqmData → downloadDxqmPdf）；取不到返回空数组（失败占位由调用方兜底） */
export function processDxqmLink(
  url: string,
  downloadDir: string,
  caseNumber?: string | null,
  smsId?: number | null,
  id?: string,
): Promise<Array<{ name: string; filePath: string; fileSize: number; originalUrl: string }>>;

/** sdbh/qdbh/sdsin 列表 API 返回项（2026-11-20 起保留 c_wsbh 唯一编号） */
export function fetchDocumentList(params: {
  sdbh: string;
  qdbh: string;
  sdsin: string;
  mm?: string | null;
}): Promise<Array<{ name: string; url: string; wsbh?: string }>>;

/** 单文件下载（落盘经 ensureUniqueFilePath 防覆盖，返回实际路径；失败 null） */
export function downloadPdf(
  pdfUrl: string,
  filename: string,
  downloadDir: string,
): Promise<string | null>;

/** 单条法院链接全链路（dxqm 命中走专用实现，否则走 sdbh/qdbh/sdsin 列表链路） */
export function processCourtLink(
  url: string,
  downloadDir: string,
  caseNumber?: string | null,
  smsId?: number | null,
): Promise<Array<{ name: string; filePath: string; fileSize: number; originalUrl: string }>>;

/** processSmsCourtLinks 第 5 参（P1-1 门控；形状与 src/syncIncrement.ts SmsCourtPipelineOpts 一致） */
export interface SmsCourtLinkOpts {
  /** 本地通知开关（缺省开）；批量路径（同步增量/iOS 导入）传 false */
  notify?: boolean;
  /** 短信时间原样透传（不归一）；缺省/不可解析 = 管线内视为新鲜 fail-open */
  smsTime?: string | null;
  /** 2026-12-01 签收回执卡：仅实时链路传 true；缺省 false（同步/iOS/手动不自动签收） */
  receipt?: boolean;
  /**
   * 双卡号码候选注入（v2/A2；每批只调一次并缓存；抛错按空数组，继续签收）。
   * 候选 ≤2、按主→副顺序；未配置时改尝试原告证件号后 4 位。
   */
  resolveReceiptPhones?: () => string[] | Promise<string[]>;
}

/**
 * 法院链接后处理共享管线（Android 实时/iOS 导入/同步增量四路统一入口）。
 * 2026-10-12 修复轮 2（P1-1）：增第 5 参 opts——失败占位行按短信时效门控
 * （shouldTrackDownloadFailure），本地通知额外要 notify !== false。
 * TS 消费方 = test/courtPdfDownloader.dxqm.test.ts（门控接线钉）。
 */
export function processSmsCourtLinks(
  smsId: number,
  smsContent: string,
  deviceId: string,
  onCourtDocsArrived?: ((event: object) => void) | null,
  opts?: SmsCourtLinkOpts,
): Promise<void>;

/** 下载失败占位/待办/通知的短信时效上限（天）；与工作台待办到达窗默认 7 天同参（P1-1） */
export const FAILURE_TRACK_MAX_AGE_DAYS: number;

/**
 * 该短信的下载失败是否值得落占位行/派生待办/弹通知（纯函数，表驱动单测）。
 * 时效内（≤ FAILURE_TRACK_MAX_AGE_DAYS 天）true；时间缺失/不可解析 **fail-open 视为新鲜**。
 * 解析复用 caseService.toEpochMs（单一出处）；nowMs 注入仅供测试。
 */
export function shouldTrackDownloadFailure(
  smsTime: string | null | undefined,
  nowMs?: number,
): boolean;
