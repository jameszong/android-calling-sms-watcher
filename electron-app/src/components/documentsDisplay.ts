/**
 * 文书库展示层唯一出口（切片③b · documentsDisplay）
 *
 * 零依赖纯函数 + 静态选项表：来源 tag / 未识别显示 / 类型·归档项文案 / 筛选态标签 /
 * 分页摘要 / 上传暂存（拖拽落文件的行草稿）全部在此，store 与组件只转发（workbenchDisplay 先例）。
 *
 * 「一件事只允许一个出处」：
 * - 文书行类型标签的唯一出处是主进程 decorateDocRow（DOC_TYPE_TITLES/checklist 名），
 *   本模块对行**只读装饰列**（doc_type_label / archive_item_name），不再手抄映射；
 * - 工具栏「文书类型」筛选下拉的选项表直接由 DOC_TYPE_TITLES（唯一出处）生成，
 *   不复制第二份码表（与 CasesPage 对 checklist 的禁令不冲突：checklist 将 DB 化且已有
 *   archive:checklist 通道；doc_type 码表无通道，值 import 同一模块即单一出处）；
 * - 「未识别」计数口径唯一 = documents:count {unlinked:true}（case_id IS NULL，后端常量）；
 *   本模块的 UNLINKED_CELL 只是行内 case_number 为空时的**显示串**，不是口径；
 * - 分组视图（main 线收尾卡③b）同族：组键映射/未识别组显示串/最近文书名/目录抽取在本段，
 *   分组**口径**（组键 SQL、排序、案号串空判定）唯一出处在后端 documentService 常量，两边不互抄。
 * - 案号正则 / 传票判定在暂存草稿里只是 UI 预览（与 App 旧 dropzone 逐字一致的轻量拷贝），
 *   生效判定永远在主进程写入侧（casePdfDownloader 的案号解析与 isSubpoenaFile）。
 */
import { DOC_TYPE_TITLES } from '../classifier/rules';
// T15c：日期/字节口径上收到 rendererUtil/format（跨域共享），本模块两函数改纯转发保出口名
import { formatFileSizeKb, formatLocaleDateTime } from '../rendererUtil/format';

/* ==================== 筛选态 ==================== */

export type LinkState = 'all' | 'linked' | 'unlinked';

export interface DocFilterState {
  /** 三合一关键词（案号/文件名/文书标题，后端单条 SQL LIKE） */
  keyword: string;
  /** source_type 精确值；'' = 不过滤 */
  sourceType: string;
  /** doc_type 码；'' = 不过滤 */
  docType: string;
  /** archive_item 码（p01..p10）；'' = 不过滤 */
  archiveItem: string;
  linkState: LinkState;
  /** 1 起 */
  page: number;
}

export const DOC_PAGE_SIZE = 50;

/**
 * 全量取数行数上限（③b 收口修复 P1：store 全量取数 + 前端精确分页；
 * 单机律师量级 court_documents 远低于此上限，越界退化为最新 5000 条窗口，
 * 届时等 documents:query 的 linked 契约参数落地，见任务书记账）。
 */
export const DOC_FETCH_LIMIT = 5000;

/** 筛选初始态工厂（每次调用返回新对象——只用于初始化，不得作 watch 源） */
export function emptyDocFilters(): DocFilterState {
  return { keyword: '', sourceType: '', docType: '', archiveItem: '', linkState: 'all', page: 1 };
}

/**
 * 筛选态 → documents:query 入参（纯函数，表驱动测试钉死映射）。
 * - unlinked:true 走后端唯一常量；「已归案」后端契约无对应参数（③a 缺口已上报 James），
 *   过渡形态：unlinked:false（后端视作不过滤）+ 行级 display 过滤 isLinkedRow，
 *   计数用 documents:count 差值（total-unlinked，两者均精确），行分页为近似；
 * - 空串一律归一为 undefined（不发送空条件）。
 */
export function buildDocumentQuery(
  f: DocFilterState,
  opts?: { limit?: number; offset?: number },
): DocumentQueryOptions {
  const q: DocumentQueryOptions = {};
  const kw = f.keyword.trim();
  if (kw) q.keyword = kw;
  if (f.sourceType) q.sourceType = f.sourceType;
  if (f.docType) q.docType = f.docType;
  if (f.archiveItem) q.archiveItem = f.archiveItem;
  if (f.linkState === 'unlinked') q.unlinked = true;
  else if (f.linkState === 'linked') q.unlinked = false;
  q.limit = opts?.limit ?? DOC_PAGE_SIZE;
  q.offset = opts?.offset ?? (Math.max(1, f.page) - 1) * DOC_PAGE_SIZE;
  return q;
}

/** 归案判定（显示层）：case_id 非空即已归案——与后端 UNLINKED_WHERE_SQL 同一事实的两面 */
export function isLinkedRow(row: DecoratedDocRow): boolean {
  return row.case_id != null;
}

/** 「已归案」过渡形态下行级补筛（后端无 linked 参数，见 buildDocumentQuery 注释） */
export function rowMatchesLinkState(row: DecoratedDocRow, f: DocFilterState): boolean {
  if (f.linkState === 'linked') return isLinkedRow(row);
  return true; // 'all' 与 'unlinked'（后者后端已筛）全通过
}

/* ==================== 选项表（值=后端筛选码，标签=唯一出处文案） ==================== */

export interface SelectOption {
  value: string;
  label: string;
}

/** source_type 取值出处：database.js 默认 'sms' / 回填 'test_download' / 手动上传 'manual_upload' / 批量下载 'batch_download' */
export const SOURCE_OPTIONS: SelectOption[] = [
  { value: 'sms', label: '短信自动' },
  { value: 'test_download', label: '测试下载' },
  { value: 'manual_upload', label: '手动上传' },
  { value: 'batch_download', label: '批量下载' },
];

export function sourceTagLabel(sourceType: string | null | undefined): string {
  if (!sourceType) return '短信自动'; // 旧行 source_type 默认 'sms'
  const hit = SOURCE_OPTIONS.find((o) => o.value === sourceType);
  return hit ? hit.label : sourceType;
}

/** 从 DOC_TYPE_TITLES（唯一出处）生成筛选选项；纯函数便于表驱动测试 */
export function docTypeOptions(titles: Record<string, string>): SelectOption[] {
  return Object.entries(titles).map(([value, label]) => ({ value, label }));
}

export const DOC_TYPE_OPTIONS: SelectOption[] = docTypeOptions(
  DOC_TYPE_TITLES as unknown as Record<string, string>,
);

/* ==================== 单元格显示 ==================== */

/** 行内 case_number 为空时的显示串（仅显示层；口径=count unlinked，勿与此串比较计数） */
export const UNLINKED_CELL = '未识别';

/** 案号列显示文本（空 → muted「未识别」由组件加样式类） */
export function caseCellText(row: DecoratedDocRow): string {
  return row.case_number || UNLINKED_CELL;
}

/** 案号列是否走「未识别」显示态 */
export function caseCellMuted(row: DecoratedDocRow): boolean {
  return !row.case_number;
}

/** 文书主标题：doc_title 优先，退回文件名 */
export function docCellTitle(row: DecoratedDocRow): string {
  return row.doc_title || row.document_name || '(未命名)';
}

/** 类型·归档项列：两行文本（第二行为空时只显一行） */
export function typeArchiveLines(row: DecoratedDocRow): string[] {
  const lines: string[] = [];
  if (row.doc_type_label) lines.push(row.doc_type_label);
  if (row.archive_item_name) lines.push(row.archive_item_name);
  return lines;
}

/** 「学习」角标：归档项来自学习规则时提示可追溯（改判入口在本页规则管理） */
export function learnedTagVisible(row: DecoratedDocRow): boolean {
  return row.classifier_src === 'learned';
}

/**
 * 「下载失败占位行」谓词（2026-10-12 12368 dxqm 卡）：court_documents.status='failed'
 * 的占位行 file_path 为空、无实文件 → 依赖本地文件的**无文件前提**操作
 * （打开 / 定位·所在文件夹 / AI 识别）必须禁用；编辑、删除、手动归案保持可用
 * （删除＝清掉占位的主出口，手动归案＝无案号占位可挂案）。
 * 行本身**必须仍可见**（红 tag 由组件 status !== 'completed' 分支显示，本谓词不控可见性）。
 * 单一出处：组件模板只调本函数，不就地判 status 字面量（与后端写入侧 'failed' 两面）。
 */
export function isFailedPlaceholder(row: { status: string | null }): boolean {
  return row.status === 'failed';
}

/** 失败占位行无文件操作的统一 tooltip 文案（组件三处禁用按钮共用，单串）。 */
export const FAILED_PLACEHOLDER_TIP = '下载失败占位行：无本地文件，请先手动归案或删除后重新下载';

/**
 * 红 tag（`status !== 'completed'`）文案唯一出处（2026-10-12 P2-4 修复轮 2）。
 * 后端 status 枚举 → 中文：只映射已知的 'failed' → '下载失败'；
 * 其它非 completed 值**原样透传**（未来后端新增枚举不静默吞成空白，保留可诊断性）。
 * null 防御：返回 ''——与旧模板 `{{ row.status }}` 渲染 null 的行为逐字一致，不改既有边界。
 */
export function statusTagText(status: string | null): string {
  if (status === 'failed') return '下载失败';
  return status ?? '';
}

export function linkStateRadioLabel(state: LinkState, unlinkedCount: number): string {
  if (state === 'unlinked') return `未识别案号 ${unlinkedCount}`;
  return state === 'linked' ? '已归案' : '全部';
}

/** 分页摘要：「共 N 份 · 未识别 M」两个数都只来自 documents:count（同 badge 源） */
export function pagerSummary(total: number, unlinkedCount: number): string {
  return `共 ${total} 份 · 未识别 ${unlinkedCount}`;
}

/** T15c 转发：KB 口径唯一出处 = rendererUtil/format.formatFileSizeKb（出口名保留） */
export function formatDocSize(bytes: number | null | undefined): string {
  return formatFileSizeKb(bytes);
}

/** T15c 转发：本地时间串唯一出处 = rendererUtil/format.formatLocaleDateTime（出口名保留） */
export function formatDocTime(t: string | number | null | undefined): string {
  return formatLocaleDateTime(t);
}

/* ==================== 分组视图（main 线收尾卡③b · 口径 A/B/H/I/L） ==================== */

/** 未识别组在前端 groupDocs map 的键（数据键 null → 前端键，§7 有意偏离 4；不与任何案号串冲突） */
export const UNLINKED_GROUP_KEY = '__unlinked__';

/**
 * 组内行读上限（口径 L，与 DOC_FETCH_LIMIT 同模式）：documents:query 单组行数上限，
 * 组间排序/组键口径全在后端（documentService 单一出处），本常量只管"一组取多少行"。
 */
export const DOC_GROUP_FETCH_LIMIT = 200;

/** 组键映射单一出处（口径 A）：case_number 原始串；null（案号串空）→ UNLINKED_GROUP_KEY */
export function groupKeyOf(g: DocumentGroupRow): string {
  return g.case_number ?? UNLINKED_GROUP_KEY;
}

/**
 * 组拆分（主 tab / 未识别 tab 各取所需）：identified 保持入参原序（后端
 * last_download DESC 单一出处，渲染层不再排序）；unlinked＝case_number==null 的那组
 * （③a GROUP BY NULLIF 保证至多一组）。返回新对象——只作 computed 内部值，不作 watch 源。
 */
export function splitGroups(groups: DocumentGroupRow[]): {
  identified: DocumentGroupRow[];
  unlinked: DocumentGroupRow | null;
} {
  const identified: DocumentGroupRow[] = [];
  let unlinked: DocumentGroupRow | null = null;
  for (const g of groups) {
    if (g.case_number == null) unlinked = g;
    else identified.push(g);
  }
  return { identified, unlinked };
}

/** 组头显示串单一出处（口径 B）：有案号＝原始串；未识别组＝'未识别案号' */
export function groupHeaderLabel(g: DocumentGroupRow): string {
  return g.case_number ?? '未识别案号';
}

/**
 * 组头「最近文书」：组内行按 DOC_ORDER_BY_SQL 排序，首行即最近（未加载时 '-'）；
 * 标题链复用 docCellTitle（单一出处，与表格列同口径）。
 */
export function lastDocNameOf(docs: DecoratedDocRow[]): string {
  return docs[0] ? docCellTitle(docs[0]) : '-';
}

/**
 * 组头「所在文件夹」定位源（2026-10-12 P2-3 修复轮 2 唯一出处）：组内**首个有本地文件**的行。
 * 组内行按 DOC_ORDER_BY_SQL（download_time DESC）排序，失败占位行 download_time＝当下
 * ⇒ 常是组内首行但 file_path=''：直接取首行会 revealRow('') 弹「无法定位文件：路径为空」。
 * 故组头定位源必须跳过无文件行；全组无文件行时返回 null（调用方据此禁用按钮 + tooltip）。
 */
export function firstLocatedRow(docs: DecoratedDocRow[] | null | undefined): DecoratedDocRow | null {
  if (!docs) return null;
  for (const d of docs) if (d.file_path) return d;
  return null;
}

/** 剥末段取目录（老版本 dirOf 同形：'/' 与 '\' 均处理；无分隔符原样返回；空值 ''） */
export function docDirOf(fp: string | null | undefined): string {
  if (!fp) return '';
  return String(fp).replace(/[\\/][^\\/]*$/, '');
}

/* ==================== 上传抽屉：落文件 → 行草稿（自 App.vue 原样迁移，逻辑逐字保持） ==================== */

export interface PendingDocRow {
  sourcePath: string;
  displayName: string;
  /** 自动识别结果（UI 预览，不可再编辑） */
  autoCaseNumber: string | null;
  /** 用户最终案号（可改，'' = 不归案） */
  caseNumber: string;
  isSubpoena: boolean;
}

/** 传票文件名轻量判定（UI 高亮专用；生效判定唯一出处＝主进程 isSubpoenaFile） */
export function subpoenaNameHint(name: string | null | undefined): boolean {
  if (!name) return false;
  return /传票/.test(String(name));
}

/** 案号识别（UI 预览专用轻量拷贝，与 App 旧 dropzone 逐字一致；主进程为权威） */
const CASE_RE = /[（(]\d{4}[）)][京津沪渝蒙晋冀辽吉黑苏浙皖闽赣鲁豫鄂湘粤桂琼川黔云滇藏陕甘宁青新]\d{4}[民行刑执][初终申再撤赔恢保异]{0,2}\d+号/;

/**
 * 落文件 → 待上传草稿（纯函数：不改 existing，返回新数组与最近检测案号）。
 * 行为与 App.vue 旧 stageLegalDocFiles 一致：文件名优先、父目录兜底、多次落文件累积。
 */
export function stagePathsToRows(
  filePaths: string[],
  existing: PendingDocRow[],
): { rows: PendingDocRow[]; detected: string | null; added: number } {
  const out = [...existing];
  let detected: string | null = null;
  for (const fp of filePaths) {
    const base = String(fp).split(/[\\/]/).pop() || fp;
    const parent = String(fp).split(/[\\/]/).slice(-2, -1)[0] || '';
    const fromName = base.match(CASE_RE)?.[0] || null;
    const fromDir = parent.match(CASE_RE)?.[0] || null;
    const autoCase = fromName || fromDir || null;
    out.push({
      sourcePath: fp,
      displayName: base,
      autoCaseNumber: autoCase,
      caseNumber: autoCase || '',
      isSubpoena: subpoenaNameHint(base),
    });
    if (autoCase) detected = autoCase;
  }
  return { rows: out, detected, added: filePaths.length };
}

/** 草稿行高亮：识别到但用户清空了案号 → 提醒行 */
export function pendingRowClass(row: PendingDocRow): string {
  if (!row.caseNumber && row.autoCaseNumber) return 'legal-doc-row-warn';
  return '';
}

/** 草稿 → documents:upload 入参 */
export function uploadItemsFromPending(
  rows: PendingDocRow[],
): Array<{ sourcePath: string; displayName?: string; caseNumber?: string | null }> {
  return rows.map((f) => ({
    sourcePath: f.sourcePath,
    displayName: f.displayName,
    caseNumber: f.caseNumber || null,
  }));
}

/* ==================== 校验文件位置结果摘要 ==================== */

export interface VerifyPathsSummary {
  total: number;
  repairedCount: number;
  missingCount: number;
}

/** 校验结果的展示摘要（toast 文案唯一出口；原始结构由 documents store 透传） */
export function verifySummary(s: VerifyPathsSummary): string {
  if (s.repairedCount > 0) return `文件校验完成：修复了 ${s.repairedCount} 条记录的位置`;
  return `文件校验完成：共 ${s.total} 条记录${s.missingCount > 0 ? `，${s.missingCount} 条缺失` : '，均有效'}`;
}

/* ==================== 规则管理（自 CasesPage 收编，列口径不变） ==================== */

/** 学习规则 scope 显示：'*' = 通用，否则原样为案件类型码 */
export function ruleScopeLabel(scope: string): string {
  return scope === '*' ? '通用' : scope;
}

/* ==================== 批量下载「签收」结果摘要（2026-12-01 法院签收回执 v2 / B 卡） ==================== */

/**
 * types.d.ts `batchDownloadCourtPdfs.receipts[]` 的最小投影（只读呈现，不手抄 IPC 壳）。
 * status 三态：sent（已签收）/ failed（签收失败）/ skipped_partial（部分未签）；
 * skipped=true 表示库内已 sent 的幂等跳过（仍计入「已签收」，附注明）。
 */
export interface BatchReceiptItem {
  sdbh: string;
  status: 'sent' | 'failed' | 'skipped_partial';
  /** verify_result 原值（ok/fail/not_required/check_error/no_credential） */
  verify?: string | null;
  /**
   * 本次/库内核验方式（2026-12-01 P2 收口）：sjhm=手机号后 4 位，
   * zjhm=原告证件号后 4 位；未核验（partial/无候选等）时缺省。
   */
  verifyMethod?: 'sjhm' | 'zjhm' | null;
  lastError?: string;
  skipped?: boolean;
}

export interface BatchReceiptSummary {
  /** 已签收（含库内已 sent 的幂等跳过） */
  sent: number;
  /** 签收失败 */
  failed: number;
  /** 部分未签（送达批次未全下载成功） */
  partial: number;
  /** 幂等跳过条数（subset of sent） */
  skipped: number;
  /** 明细条目（原序透传，组件逐条渲染 tag） */
  items: BatchReceiptItem[];
}

/** receipts → 三态计数（skipped 记入 sent 并单独计数附注） */
export function summarizeBatchReceipts(
  receipts: readonly BatchReceiptItem[] | null | undefined,
): BatchReceiptSummary | null {
  if (receipts == null) return null;
  const items = [...receipts];
  let sent = 0;
  let failed = 0;
  let partial = 0;
  let skipped = 0;
  for (const it of items) {
    if (it.status === 'sent') {
      sent += 1;
      if (it.skipped === true) skipped += 1;
    } else if (it.status === 'skipped_partial') {
      partial += 1;
    } else {
      failed += 1;
    }
  }
  return { sent, failed, partial, skipped, items };
}

/**
 * 「签收」摘要行文案。receipts 未返回（旧后端）⇒ null（组件隐藏行）；
 * 空数组 ⇒ 「开关关闭未签（或无送达链接）」；否则「已签收 N / 失败 M / 部分未签 K」，
 * 幂等跳过附注「（含已签跳过 X）」。
 */
export function batchReceiptSummaryText(
  receipts: readonly BatchReceiptItem[] | null | undefined,
): string | null {
  const s = summarizeBatchReceipts(receipts);
  if (s == null) return null;
  if (s.items.length === 0) return '签收：开关关闭未签（或无送达链接）';
  const skipNote = s.skipped > 0 ? `（含已签跳过 ${s.skipped}）` : '';
  return `签收：已签收 ${s.sent}${skipNote} / 失败 ${s.failed} / 部分未签 ${s.partial}`;
}

/** status → 中文短文案（逐条 tag 内联显示） */
export function receiptStatusLabel(status: BatchReceiptItem['status']): string {
  switch (status) {
    case 'sent':
      return '已签收';
    case 'skipped_partial':
      return '部分未签';
    default:
      return '签收失败';
  }
}

/** status → Element Plus tag type */
export function receiptTagType(
  status: BatchReceiptItem['status'],
): 'success' | 'warning' | 'danger' {
  switch (status) {
    case 'sent':
      return 'success';
    case 'skipped_partial':
      return 'warning';
    default:
      return 'danger';
  }
}

/**
 * 逐条明细 tag 文本：sdbh + 状态 + 核验附注（2026-12-01 P2 收口）。
 * 附注优先显核验方式 verifyMethod（核验:sjhm / 核验:zjhm，面板须体现本次是
 * 手机号还是证件号核验）；verifyMethod 缺省/null（未核验或旧后端未透传）时
 * 回退显 verify 结果原值，不虚构方式；两者皆无则只显 sdbh + 状态。
 */
export function receiptItemLabel(it: BatchReceiptItem): string {
  const parts = [it.sdbh, receiptStatusLabel(it.status)];
  const verifyNote = it.verifyMethod ?? it.verify;
  if (verifyNote) parts.push(`核验:${verifyNote}`);
  return parts.join(' ');
}
