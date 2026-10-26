/**
 * 法院文书分类 / 学习规则 / 哈希去重 持久化服务（2026-09 新增）。
 *
 * 分类逻辑（关键词规则）在 classifier/* 中，本模块只负责：
 *   - 读写 court_documents 的分类列；
 *   - 维护 archive_rules 学习规则（人工改判即学习）；
 *   - 计算内容 SHA-256 去重、批量回填、按归档项分组。
 * 测试可传入 dbPath 指向临时库。
 */
import { openDb, type DB } from './connection';
import { sha256FileSync, sha256File as sha256FileAsync } from '../hashUtil';
import type {
  ArchiveRuleRow,
  ClassificationPatch,
  DocumentGroup,
  DocumentRow,
} from './types';
import {
  classifyDocument,
  detectLearningConflict,
  extractLearnableKeywords,
} from '../classifier/documentClassifier';
import {
  getChecklistItemName,
  DOC_TYPE_TITLES,
  type DocType,
} from '../classifier/rules';
import { getArchiveItemFolder } from '../classifier/checklist';
import { toEpochMs, upsertCaseOnDb, fromEpochMsCst } from './caseService';
// 交费通知书要素提取（fee_notice → court_documents.fee_deadline/fee_amount，fire-and-forget 队列）
import { extractFeeInfoFromPdf } from '../fees/feeExtractor';
import { extractPartiesFromDocument } from '../partyExtractor';
import { generateCaseName, isTitleUnnamed } from '../caseNaming';
import path from 'node:path';
import fs from 'node:fs';
// LLM 回退用的视觉模型配置形状（type-only，值本体在 worker 内动态 import settingsService 取）
import type { VisionApiConfig } from '../aiPdf';
// 卡⑧（裁决 E）：存量回填与管道继承（courtPdfDownloader）共用同一抽取口径，
// 单一出处在 batchCaseNumber（其内部即 database.js:1512 的 extractCaseNumber + normalizeCaseNumber）。
import { extractFileCaseNumber, extractSmsBodyCaseNumber } from './batchCaseNumber';
// T17③a：传票文件名判定**唯一出处**（courtPdfDownloader.js，经本地 .d.ts 声明）；
// onlySubpoena 经 db.function 在 SQL 层调用本函数，禁抄第二份正则/匹配串。
import { isSubpoenaFile } from '../courtPdfDownloader.js';
// 错误形态与 case 域同形（type-only import，运行时零依赖、无循环）
import type { DomainError } from './caseDomain';

/**
 * 给 court_documents 行附加展示用标签（不写库，仅返回时加工）。
 *
 * UI 直接读 doc_type_label / archive_item_name，避免在渲染层重复维护映射表。
 */
/**
 * 给 court_documents 行附加展示用标签（不写库，仅返回时加工）。
 *
 * 约束用 object 而非 Record<string, unknown>：DocumentRow 等接口没有索引签名，
 * 用过窄约束会让调用方被迫写双重断言。
 */
export function decorateDocRow<T extends object>(row: T): T & { doc_type_label: string; archive_item_name: string } {
  const r = row as Record<string, unknown>;
  const docType = (r.doc_type as string | null) || '';
  const archiveItem = (r.archive_item as string | null) || '';
  return {
    ...row,
    doc_type_label: docType ? ((DOC_TYPE_TITLES as Record<string, string>)[docType as DocType] || docType) : '',
    archive_item_name: archiveItem ? getChecklistItemName(archiveItem) : '',
  };
}

/* ==================== 文书库唯一读出口（T17③a / documents:query） ==================== */

/**
 * 「未识别」SQL 片段**单一常量**（任务书 §3.3）：query 的 unlinked 参数与 count 通道共用。
 * 口径＝**未归案**（case_id IS NULL），不是「case_number 为空」——旧分组通道的
 * COALESCE『未识别案号』随旧模板消亡（§2.2），本常量是全仓唯一的新口径出处。
 */
export const UNLINKED_WHERE_SQL = 'case_id IS NULL';

/** 文书库排序口径**单一常量**（任务书 §3.4，T13 模式）；legacy download_time 混格式行漂移记账不特判（§1.10）。 */
export const DOC_ORDER_BY_SQL = 'ORDER BY download_time DESC, id DESC';

/** documents:query 的 limit 默认值（任务书 §4.1） */
export const DOC_QUERY_DEFAULT_LIMIT = 200;

/**
 * 文书列表投影（任务 D：IPC 载荷裁剪）——**唯一被排除的列是 `ocr_text`**。
 *
 * 为什么只砍这一列：单份扫描件的 OCR 全文常见数十万字符，`documents:query` 的
 * 默认窗口 200 行 ⇒ 单次 IPC 可达数十 MB（渲染层只是渲染列表，一个字都不读它）。
 * 其余列（含 ocr_status/ocr_model/ocr_at 三个小字段）保留：列表页/短信页/日历传票
 * 缓存都是现成消费者，砍掉即静默缺字段。
 *
 * 全文按需读：`documents:getOcrText`（getDocumentOcrText）。
 *
 * ⚠ 加列纪律：本常量是显式列名，**新增列不会自动出现在列表里**，需在此登记。
 * 也**不得**登记只在生产库存在的 ALTER 列（fee_deadline / fee_amount /
 * case_number_id：前两者由 database.js 私有 newDocColumns 建、后者由
 * DOMAIN_M1_ADD_COLUMNS 建，测试夹具不建）——那会让 `no such column` 在测试库炸开。
 * 这三列当前零列表消费者（fee 的消费者是 caseDomain 自己发 SQL 的待办投影），
 * 需要时走详情通道，不要塞回列表。
 */
export const DOC_LIST_COLUMNS = `
    id, sms_id, original_url, document_name, file_path, file_size,
    download_time, status, case_number, source_type,
    doc_type, doc_title, archive_item, content_hash, sort_order,
    classifier_src, case_id,
    ocr_status, ocr_model, ocr_at`;

/** 文书 OCR 全文（documents:getOcrText 出口；列表投影外的大文本按需读） */
export interface DocumentOcrTextRow {
  ocr_text: string | null;
  ocr_status: string | null;
  ocr_model: string | null;
  ocr_at: string | null;
}

/**
 * 按 id 取 OCR 全文（`documents:getOcrText` 唯一实现体）。
 * 不存在返回 null（与 `{error}` 判别：null＝行没了，调用方按空态处理）。
 */
export function getDocumentOcrText(id: number, dbPath?: string): DocumentOcrTextRow | null {
  if (!Number.isInteger(id)) return null;
  const db = openDb(dbPath);
  try {
    return (
      (db
        .prepare('SELECT ocr_text, ocr_status, ocr_model, ocr_at FROM court_documents WHERE id = ?')
        .get(id) as DocumentOcrTextRow | undefined) ?? null
    );
  } finally {
    db.close();
  }
}

/**
 * main 线收尾卡③「未识别案号」**分组键** SQL 片段（任务书 §2-口径 B）：
 * NULL 与 '' 归并为 NULL 一组（service 返回该组 case_number: null，显示串归渲染层 documentsDisplay）。
 * ⚠ 对任务书字面值（单参 COALESCE 包 NULLIF）的**规格修正**：SQLite 的 COALESCE 要求 ≥2 参，
 * 单参形态运行期报 `wrong number of arguments to function COALESCE()`（交付实测）；
 * 任务书写 COALESCE 的唯一理由是老版本需要第二参兜底串『未识别案号』，而口径 B 已把显示串移到渲染层，
 * 故取语义等价的合法形态 NULLIF(x, '')（本列上 NULL/'' → NULL）。
 * 与 UNLINKED_WHERE_SQL（口径 F：未归案 case_id IS NULL）是**不同概念的两个出处**，不是重复。
 */
export const EMPTY_CASE_NUMBER_KEY_SQL = "NULLIF(case_number, '')";

/** queryDocuments 的「案号串空」条件（与 EMPTY_CASE_NUMBER_KEY_SQL 同区同模式，同文件单一出处） */
export const EMPTY_CASE_NUMBER_WHERE_SQL = "(case_number IS NULL OR case_number = '')";

/**
 * 旧分组通道的『未识别案号』显示串（database.js getCourtDocumentGroups 的 COALESCE 值）。
 * 旧读通道 getCourtDocumentsByCaseNumber 的薄转发在 ③b 删除前仍会收到这个字面量
 * （App.vue 未识别分组展开即传它），故 queryDocuments 把它**兼容映射**回 §3.3 新口径；
 * 它不是新契约的公开取值（③b 起前端只传 unlinked:true），③b 删除旧通道后本常量随之退役。
 */
export const LEGACY_UNRECOGNIZED_GROUP_LABEL = '未识别案号';

/** documents:query 入参（任务书 §4.1 全参数；null/undefined = 不过滤该维） */
export interface DocumentQueryOptions {
  /** 原始串精确匹配（写入侧零归一是事实，UI 不得另做归一第二出处） */
  caseNumber?: string | null;
  /** 三合一关键词：case_number / document_name / doc_title 单条 SQL LIKE */
  keyword?: string | null;
  sourceType?: string | null;
  docType?: string | null;
  archiveItem?: string | null;
  smsId?: number | null;
  /** 传票筛选：复用 isSubpoenaFile 判定（SQL 层 db.function，禁抄第二份正则） */
  onlySubpoena?: boolean;
  /** 未识别＝未归案（UNLINKED_WHERE_SQL 单一常量） */
  unlinked?: boolean;
  /**
   * main 线收尾卡③（口径 B）：仅案号**串空**行（NULL 或 ''，EMPTY_CASE_NUMBER_WHERE_SQL 单一常量）。
   * 与 unlinked（case_id IS NULL）是不同概念（口径 F）；与 caseNumber 互斥，同传 → {error}。
   */
  caseNumberEmpty?: boolean;
  /** 默认 DOC_QUERY_DEFAULT_LIMIT(200)；须为非负整数 */
  limit?: number;
  /** 默认 0；须为非负整数 */
  offset?: number;
}

/** 装饰后的文书行（decorateDocRow 出口产物；全仓文书读通道的统一行形状） */
export interface DecoratedDocRow extends DocumentRow {
  doc_type_label: string;
  archive_item_name: string;
}

export interface DocumentQueryResult {
  rows: DecoratedDocRow[];
  total: number;
}

/**
 * documents:groups 组行形状（main 线收尾卡③ 口径 A/B/C）：
 * `case_number: null` ＝ 未识别组（案号串空），显示串『未识别案号』归渲染层单一出口。
 */
export interface DocumentGroupRow {
  case_number: string | null;
  count: number;
  last_download: string | null;
}

const isNonNegInt = (v: unknown): v is number =>
  v === undefined || v === null || (typeof v === 'number' && Number.isInteger(v) && v >= 0);

/**
 * court_documents 行读**唯一通道**（任务书 §3.1）；main.js 的新旧读 handler 一律薄转发到这里。
 *
 * - WHERE 组合：unlinked(§3.3 常量) / caseNumber(精确，兼容映射旧分组字面量) /
 *   caseNumberEmpty(收尾卡③ 口径 B，与 caseNumber 互斥) /
 *   keyword(case_number|document_name|doc_title 三字段 LIKE，单条 SQL) /
 *   sourceType / docType / archiveItem / smsId / onlySubpoena(db.function→isSubpoenaFile) —— 全部 AND；
 * - 排序唯一 = DOC_ORDER_BY_SQL；
 * - **出口强制 decorateDocRow**（§3.2 装饰唯一点）：经本函数的通道行形状统一，
 *   旧裸行消费者（短信 BySms / 日历传票）只拿到纯增量列，兼容。
 *
 * 同步实现（better-sqlite3 短连接）；limit/offset 非整数或负数 → DomainError（{error}，
 * 与 case 域写操作错误形态同形，渲染层可用 `'error' in res` 判别）。
 */
export function queryDocuments(
  opts: DocumentQueryOptions = {},
  dbPath?: string,
): DocumentQueryResult | DomainError {
  if (!isNonNegInt(opts.limit)) return { error: 'limit 必须为非负整数' };
  if (!isNonNegInt(opts.offset)) return { error: 'offset 必须为非负整数' };
  if (opts.smsId != null && !(typeof opts.smsId === 'number' && Number.isInteger(opts.smsId))) {
    return { error: 'smsId 必须为整数' };
  }

  const limit = opts.limit ?? DOC_QUERY_DEFAULT_LIMIT;
  const offset = opts.offset ?? 0;

  const db = openDb(dbPath);
  try {
    const conds: string[] = [];
    const params: (string | number)[] = [];

    if (opts.unlinked) conds.push(UNLINKED_WHERE_SQL);
    if (opts.caseNumberEmpty) {
      // 口径 B/F（收尾卡③）：串空筛选与精确案号互斥；与 unlinked 可 AND 叠加（交集合法）
      if (opts.caseNumber != null) return { error: 'caseNumber 与 caseNumberEmpty 不能同时指定' };
      conds.push(EMPTY_CASE_NUMBER_WHERE_SQL);
    }
    if (opts.caseNumber != null) {
      if (opts.caseNumber === LEGACY_UNRECOGNIZED_GROUP_LABEL) conds.push(UNLINKED_WHERE_SQL);
      else {
        conds.push('case_number = ?');
        params.push(opts.caseNumber);
      }
    }
    const kw = typeof opts.keyword === 'string' ? opts.keyword : '';
    if (kw) {
      conds.push('(case_number LIKE ? OR document_name LIKE ? OR doc_title LIKE ?)');
      const like = `%${kw}%`;
      params.push(like, like, like);
    }
    if (opts.sourceType) {
      conds.push('source_type = ?');
      params.push(opts.sourceType);
    }
    if (opts.docType) {
      conds.push('doc_type = ?');
      params.push(opts.docType);
    }
    if (opts.archiveItem) {
      conds.push('archive_item = ?');
      params.push(opts.archiveItem);
    }
    if (opts.smsId != null) {
      conds.push('sms_id = ?');
      params.push(opts.smsId);
    }
    if (opts.onlySubpoena) {
      // SQL 层复用判定单一出处：注册 is_subpoena 走 isSubpoenaFile，不复制正则。
      db.function('is_subpoena', (name: unknown) => (isSubpoenaFile(name as string | null) ? 1 : 0));
      conds.push('is_subpoena(document_name) = 1');
    }
    const whereSql = conds.length ? ` WHERE ${conds.join(' AND ')}` : '';

    const totalRow = db
      .prepare(`SELECT COUNT(*) AS total FROM court_documents${whereSql}`)
      .get(...params) as { total: number };
    const rows = db
      .prepare(
        // 任务 D：列表投影走 DOC_LIST_COLUMNS（不含 ocr_text），详情全文按需走
        // documents:getOcrText。**禁止**在本通道恢复 SELECT *（载荷回归）。
        `SELECT ${DOC_LIST_COLUMNS} FROM court_documents${whereSql} ${DOC_ORDER_BY_SQL} LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as DocumentRow[];

    return { rows: rows.map((r) => decorateDocRow(r)), total: totalRow.total };
  } finally {
    db.close();
  }
}

/**
 * court_documents **按案号分组汇总**唯一读通道（main 线收尾卡③ documents:groups；口径 A–D）。
 *
 * - 组键＝case_number 原始串（写入侧零归一，分组口径不得另做归一第二出处）；
 *   NULL 与 '' 经 EMPTY_CASE_NUMBER_KEY_SQL 并入同一 `case_number: null` 未识别组（口径 B）；
 * - 排序 last_download = MAX(download_time) DESC（老版本逐字口径，混格式行字典序漂移
 *   与 DOC_ORDER_BY_SQL 既有记账同口径，不特判，口径 C）；
 * - limit 校验与默认值同 queryDocuments（口径 D）；组内行读**不开新通道**，
 *   复用 documents:query（caseNumber / caseNumberEmpty，口径 E）。
 *
 * 同步实现（better-sqlite3 短连接，开闭同 queryDocuments）；空表返回 []。
 */
export function queryDocumentGroups(
  limit?: number,
  dbPath?: string,
): DocumentGroupRow[] | DomainError {
  if (!isNonNegInt(limit)) return { error: 'limit 必须为非负整数' };
  const groupLimit = limit ?? DOC_QUERY_DEFAULT_LIMIT;
  const db = openDb(dbPath);
  try {
    return db
      .prepare(
        `SELECT ${EMPTY_CASE_NUMBER_KEY_SQL} AS case_number,
                COUNT(*) AS count,
                MAX(download_time) AS last_download
           FROM court_documents
          GROUP BY ${EMPTY_CASE_NUMBER_KEY_SQL}
          ORDER BY last_download DESC
          LIMIT ?`,
      )
      .all(groupLimit) as DocumentGroupRow[];
  } finally {
    db.close();
  }
}

/** documents:count 入参（任务书 §4.1：合并旧 getCourtDocumentsCount 与已废 BySource 总数两口径） */
export interface DocumentCountOptions {
  /** 未识别＝未归案（与 query 共用 UNLINKED_WHERE_SQL 常量，§3.3） */
  unlinked?: boolean;
  sourceType?: string | null;
}

/**
 * court_documents 总数**唯一 count 出口**（documents:count）；旧 getCourtDocumentsCount
 * 通道 = 本函数空参薄转发。
 */
export function countDocuments(opts: DocumentCountOptions = {}, dbPath?: string): number {
  const conds: string[] = [];
  const params: string[] = [];
  if (opts.unlinked) conds.push(UNLINKED_WHERE_SQL);
  if (opts.sourceType) {
    conds.push('source_type = ?');
    params.push(opts.sourceType);
  }
  const whereSql = conds.length ? ` WHERE ${conds.join(' AND ')}` : '';

  const db = openDb(dbPath);
  try {
    const row = db
      .prepare(`SELECT COUNT(*) AS total FROM court_documents${whereSql}`)
      .get(...params) as { total: number };
    return row.total;
  } finally {
    db.close();
  }
}

/* ------------------------------ 哈希 ------------------------------ */

/** 计算文件 SHA-256（hex）；文件不存在/不可读返回 null（流式，不整文件进内存） */
export function sha256File(filePath: string): string | null {
  return sha256FileSync(filePath);
}

/* --------------------------- 分类读写 --------------------------- */

export function setDocumentClassification(
  docId: number,
  c: ClassificationPatch,
  dbPath?: string,
): void {
  const db = openDb(dbPath);
  try {
    db.prepare(
      `UPDATE court_documents
         SET archive_item = ?, doc_type = ?, doc_title = ?, classifier_src = ?
       WHERE id = ?`,
    ).run(c.item_code, c.doc_type, c.doc_title, c.source, docId);
  } finally {
    db.close();
  }
}

export function relinkDocumentCase(
  docId: number,
  caseId: number,
  caseNumber: string,
  dbPath?: string,
): void {
  const db = openDb(dbPath);
  try {
    db.prepare(
      'UPDATE court_documents SET case_id = ?, case_number = ? WHERE id = ?',
    ).run(caseId, caseNumber, docId);
  } finally {
    db.close();
  }
}

/** 按归档项分组返回某案件的文书（含 p10/未分类兜底组） */
export function getDocumentsGroupedByArchiveItem(
  caseNumber: string,
  dbPath?: string,
): DocumentGroup[] {
  const db = openDb(dbPath);
  try {
    const rows = db
      .prepare(
        // 同 queryDocuments：分组行也是列表面（案件工作区卷宗清单），走同一投影。
        `SELECT ${DOC_LIST_COLUMNS} FROM court_documents
          WHERE case_number = ?
          ORDER BY COALESCE(sort_order, 0) ASC, document_name ASC, id ASC`,
      )
      .all(caseNumber) as DocumentRow[];

    const map = new Map<string, DocumentRow[]>();
    for (const doc of rows) {
      const code = doc.archive_item || 'p10';
      const bucket = map.get(code);
      if (bucket) bucket.push(doc);
      else map.set(code, [doc]);
    }

    return [...map.entries()].map(([itemCode, docs]) => ({
      itemCode,
      itemName: getChecklistItemName(itemCode),
      // 与文书列表类查询保持同一返回形状（附 doc_type_label / archive_item_name）
      docs: docs.map((d) => decorateDocRow(d)),
    }));
  } finally {
    db.close();
  }
}

/** 内容哈希查重；可限定同一案号内查 */
export function findDocumentByHash(
  contentHash: string,
  caseNumber?: string,
  dbPath?: string,
): DocumentRow | null {
  if (!contentHash) return null;
  const db = openDb(dbPath);
  try {
    if (caseNumber) {
      return (
        (db
          .prepare(
            'SELECT * FROM court_documents WHERE content_hash = ? AND case_number = ? LIMIT 1',
          )
          .get(contentHash, caseNumber) as DocumentRow | undefined) ?? null
      );
    }
    return (
      (db
        .prepare('SELECT * FROM court_documents WHERE content_hash = ? LIMIT 1')
        .get(contentHash) as DocumentRow | undefined) ?? null
      );
  } finally {
    db.close();
  }
}

/**
 * 存量文书哈希去重（卡⑥ 裁决 E，2026-09-20）。
 *
 * 键口径与 `addCourtDocument` 入库判重完全一致：**（规范 case_number, content_hash）
 * 双非空**分组，保 `MIN(id)`、删其余行。若保留行 `doc_type` 为空，从被删兄弟行中
 * 取 id 最小且 `doc_type` 非空的一行，回填其分类五字段（doc_type/doc_title/
 * archive_item/classifier_src/case_id），防手动/学习分类随去重丢失
 * （保留行 classifier_src='manual' 时不覆盖，沿用 enrichDocumentOnInsert 的手动行保护不变量）。
 *
 * **只删库行，绝不删磁盘文件**（用户证据目录，自动删文件越权）。
 * 幂等自愈：由 runPostSchemaMigrations 每启动调用，removed>0 才由调用方打日志。
 */
export interface CourtDocDedupResult {
  groups: number;
  removed: number;
}

export function dedupCourtDocumentsByHash(dbPath?: string): CourtDocDedupResult {
  const db = openDb(dbPath);
  try {
    const run = db.transaction((): CourtDocDedupResult => {
      const dupGroups = db
        .prepare(
          `SELECT case_number AS case_number, content_hash AS content_hash, MIN(id) AS keep_id
             FROM court_documents
            WHERE content_hash IS NOT NULL AND content_hash != '' AND case_number IS NOT NULL AND case_number != ''
            GROUP BY case_number, content_hash
           HAVING COUNT(*) > 1`,
        )
        .all() as Array<{ case_number: string; content_hash: string; keep_id: number }>;
      let removed = 0;
      for (const grp of dupGroups) {
        const keep = db
          .prepare('SELECT doc_type, classifier_src FROM court_documents WHERE id = ?')
          .get(grp.keep_id) as { doc_type: string | null; classifier_src: string | null } | undefined;
        if (keep && !keep.doc_type && keep.classifier_src !== 'manual') {
          const sibling = db
            .prepare(
              `SELECT doc_type, doc_title, archive_item, classifier_src, case_id
                 FROM court_documents
                WHERE case_number = ? AND content_hash = ? AND id != ?
                  AND doc_type IS NOT NULL AND doc_type != ''
                ORDER BY id ASC LIMIT 1`,
            )
            .get(grp.case_number, grp.content_hash, grp.keep_id) as
            | { doc_type: string; doc_title: string | null; archive_item: string | null; classifier_src: string | null; case_id: number | null }
            | undefined;
          if (sibling) {
            db.prepare(
              `UPDATE court_documents
                  SET doc_type = ?, doc_title = ?, archive_item = ?, classifier_src = ?, case_id = ?
                WHERE id = ?`,
            ).run(sibling.doc_type, sibling.doc_title, sibling.archive_item, sibling.classifier_src, sibling.case_id, grp.keep_id);
          }
        }
        const del = db
          .prepare('DELETE FROM court_documents WHERE case_number = ? AND content_hash = ? AND id != ?')
          .run(grp.case_number, grp.content_hash, grp.keep_id);
        removed += del.changes;
      }
      return { groups: dupGroups.length, removed };
    });
    return run();
  } finally {
    db.close();
  }
}

/* --------------------------- 卡⑧：案号继承存量回填（裁决 E） --------------------------- */

/** backfillSmsDocCaseNumbers 报告（linked=写库变更行数；跳过计数按行、批数按组） */
export interface CaseNumberInheritanceReport {
  linked: number;
  batches: number;
  ambiguousSkipped: number;
  noSource: number;
  casesCreated: number;
}

/**
 * 存量「未归案」文书（case_id IS NULL）按批继承唯一案号并归案（卡⑧裁决 E）。
 * 启动自愈链第 5 块调用（database.js runPostSchemaMigrations，⑥ dedup 块之后）。
 *
 * 口径（与管道侧 batchCaseNumber.deriveBatchCaseInheritance 同一抽取函数）：
 *  - 分组：sms_id 非空 → 按 sms_id 归组（S 含该短信正文案号）；
 *    sms_id 为空 → 单文档组（S=自身 name/URL 抽取）；
 *  - |S|==1 ⇒ 组内每个未关联行 UPDATE case_number（**仅当为空**，不覆写既有串）
 *    + case_id（经 upsertCaseOnDb——与 enrichDocumentOnInsert 同一函数同一语义；
 *    **不写 case_number_id**：案件时间线有 case_number IN 兜底，caseDomain §事实5）；
 *  - |S|>1 歧义不猜、|S|==0 无源可继 → 整组不动（仍按现行分支产待办）。
 *
 * 只改库行、不碰文件系统、无任何 DELETE；幂等=只触 case_id IS NULL，
 * 回填成功行下轮出 scope（linked=0）。单批脏案号（upsert 抛错）try/catch
 * 逐批跳过不炸整体（与领域迁移同策略）。
 */
export function backfillSmsDocCaseNumbers(dbPath?: string): CaseNumberInheritanceReport {
  const db = openDb(dbPath);
  try {
    const run = db.transaction((): CaseNumberInheritanceReport => {
      const rows = db
        .prepare(
          `SELECT id, sms_id, document_name, original_url, case_number
             FROM court_documents
            WHERE case_id IS NULL
            ORDER BY (sms_id IS NULL) ASC, sms_id ASC, id ASC`,
        )
        .all() as Array<{
        id: number;
        sms_id: number | null;
        document_name: string | null;
        original_url: string | null;
        case_number: string | null;
      }>;
      // 分组：Map 保插入序（sms_id 非空组按 sms_id、id 升序；单文档组按 id 升序）
      const groups = new Map<string, typeof rows>();
      for (const row of rows) {
        const key = row.sms_id != null ? `sms:${row.sms_id}` : `single:${row.id}`;
        const g = groups.get(key);
        if (g) g.push(row);
        else groups.set(key, [row]);
      }
      const out: CaseNumberInheritanceReport = {
        linked: 0,
        batches: 0,
        ambiguousSkipped: 0,
        noSource: 0,
        casesCreated: 0,
      };
      const linkOnly = db.prepare('UPDATE court_documents SET case_id = ? WHERE id = ?');
      const linkBoth = db.prepare('UPDATE court_documents SET case_number = ?, case_id = ? WHERE id = ?');
      const bodyCaseOf = db.prepare('SELECT content FROM sms WHERE id = ?');
      const caseExists = db.prepare('SELECT id FROM cases WHERE case_number = ?');
      for (const [key, grp] of groups) {
        // S：组级案号集（每来源至多贡献首个命中值——与 database.js:1512 逐串口径一致）
        const set = new Set<string>();
        const smsId = grp[0].sms_id;
        if (smsId != null) {
          const sms = bodyCaseOf.get(smsId) as { content: string | null } | undefined;
          const body = extractSmsBodyCaseNumber(sms?.content);
          if (body) set.add(body);
        }
        for (const row of grp) {
          const own = extractFileCaseNumber({ name: row.document_name, originalUrl: row.original_url });
          if (own) set.add(own);
        }
        if (set.size === 0) {
          out.noSource += grp.length;
          continue;
        }
        if (set.size > 1) {
          out.ambiguousSkipped += grp.length;
          continue;
        }
        const target = [...set][0];
        try {
          const existed = caseExists.get(target) as { id: number } | undefined;
          const caseRow = upsertCaseOnDb(db, target);
          if (!existed) out.casesCreated += 1;
          for (const row of grp) {
            if (row.case_number) linkOnly.run(caseRow.id, row.id);
            else linkBoth.run(target, caseRow.id, row.id);
            out.linked += 1;
          }
          out.batches += 1;
        } catch (e) {
          // 单批脏数据跳过：行保持原状，待办仍按现行分支可见（不因一批炸整轮）
          console.warn(`[DB] 案号继承回填：批 ${key} 跳过（建案异常）:`, e && (e as Error).message ? (e as Error).message : e);
        }
      }
      return out;
    });
    return run();
  } finally {
    db.close();
  }
}

/* --------------------------- 学习规则 --------------------------- */

/**
 * 写入学习/手动规则（scope+keyword 唯一）。
 * 已存在且指向同一归档项：hit_count 自增；指向不同归档项：不覆盖（视为冲突，created=false）。
 */
export function upsertArchiveRule(
  scope: string,
  keyword: string,
  itemCode: string,
  source: 'learned' | 'manual',
  dbPath?: string,
): { created: boolean } {
  const kw = keyword.trim();
  if (!kw) return { created: false };
  const sc = scope || '*';

  const db = openDb(dbPath);
  try {
    const existing = db
      .prepare('SELECT * FROM archive_rules WHERE scope = ? AND keyword = ?')
      .get(sc, kw) as ArchiveRuleRow | undefined;

    if (existing) {
      if (existing.item_code === itemCode) {
        db.prepare(
          `UPDATE archive_rules
             SET hit_count = hit_count + 1, source = ?, updated_at = datetime('now')
           WHERE id = ?`,
        ).run(source, existing.id);
        return { created: false };
      }
      // 冲突：保留原规则，不学习（调用方可用 detectLearningConflict 提前告知用户）
      return { created: false };
    }

    db.prepare(
      `INSERT INTO archive_rules (scope, keyword, item_code, hit_count, source, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, datetime('now'), datetime('now'))`,
    ).run(sc, kw, itemCode, source);
    return { created: true };
  } finally {
    db.close();
  }
}

export function listArchiveRules(dbPath?: string): ArchiveRuleRow[] {
  const db = openDb(dbPath);
  try {
    return db
      .prepare('SELECT * FROM archive_rules ORDER BY scope, item_code, keyword')
      .all() as ArchiveRuleRow[];
  } finally {
    db.close();
  }
}

export function deleteArchiveRule(id: number, dbPath?: string): { deleted: boolean; recomputedDocs: number } {
  const db = openDb(dbPath);
  try {
    const rule = db.prepare('SELECT scope, keyword FROM archive_rules WHERE id = ?').get(id) as
      | { scope: string; keyword: string }
      | undefined;
    if (!rule) return { deleted: false, recomputedDocs: 0 };
    db.prepare('DELETE FROM archive_rules WHERE id = ?').run(id);
    // 删规则后，曾被该规则影响的非人工行必须重算，否则错判会留在库里
    // （UI 文案“删除规则即回退到内置规则”依赖这一步）。
    const recomputed = recomputeNonManualDocs(db, dbPath);
    return { deleted: true, recomputedDocs: recomputed };
  } finally {
    db.close();
  }
}

/**
 * 重算所有非人工改判的文书分类（classifier_src IN ('builtin','learned') 或空）。
 * 人工改判行永不触碰，保持 manual > learned > builtin 的优先级契约。
 */
function recomputeNonManualDocs(db: DB, dbPath?: string): number {
  const rows = db
    .prepare(
      `SELECT id, document_name, file_path, case_id FROM court_documents
        WHERE classifier_src IS NULL OR classifier_src != 'manual'`,
    )
    .all() as Pick<DocumentRow, 'id' | 'document_name' | 'file_path' | 'case_id'>[];
  const rules = db.prepare('SELECT * FROM archive_rules').all() as ArchiveRuleRow[];
  const del = db.prepare(
    "UPDATE court_documents SET archive_item = NULL, doc_type = NULL, classifier_src = NULL WHERE id = ?",
  );
  const ins = db.prepare(
    'UPDATE court_documents SET archive_item = ?, doc_type = ?, classifier_src = ? WHERE id = ?',
  );
  let changed = 0;
  for (const doc of rows) {
    del.run(doc.id);
    const caseType =
      doc.case_id != null
        ? ((db.prepare('SELECT case_type FROM cases WHERE id = ?').get(doc.case_id) as
            | { case_type?: string }
            | undefined)?.case_type ?? undefined)
        : undefined;
    const result = classifyDocument(
      {
        filename: doc.document_name ?? '',
        relativePath: doc.file_path ?? undefined,
        caseType: caseType && caseType !== 'unknown' ? caseType : undefined,
      },
      rules,
    );
    if (result) {
      ins.run(result.itemCode, result.docType, result.source, doc.id);
      if (result.docType === 'fee_notice' && doc.file_path) scheduleFeeExtraction(doc.id, doc.file_path, dbPath);
    }
    changed += 1;
  }
  return changed;
}

/* --------------------------- 改判即学习 --------------------------- */

/**
 * 人工把某文书改判到指定归档项：
 * 从文件名提取可学习关键词，做同 scope 冲突检测，写入学习规则，并更新文档分类。
 * 不抛业务异常；冲突的关键词跳过（至少文档本身仍被改判）。
 */
export function reclassifyAndLearn(docId: number, itemCode: string, dbPath?: string): void {
  const db = openDb(dbPath);
  try {
    const doc = db.prepare('SELECT * FROM court_documents WHERE id = ?').get(docId) as
      | DocumentRow
      | undefined;
    if (!doc) return;

    const caseType = inferScopeFromCase(db, doc);
    const rules = db.prepare('SELECT * FROM archive_rules').all() as ArchiveRuleRow[];
    const filename = doc.document_name ?? '';
    const keywords = extractLearnableKeywords(filename);

    for (const kw of keywords) {
      // 同 scope 已映射到别的归档项 → 冲突，跳过该关键词
      if (detectLearningConflict(kw, itemCode, caseType, rules)) continue;
      const result = upsertArchiveRule(caseType, kw, itemCode, 'learned', dbPath);
      if (result.created) {
        rules.push({
          id: 0,
          scope: caseType,
          keyword: kw,
          item_code: itemCode,
          hit_count: 1,
          source: 'learned',
          created_at: '',
          updated_at: '',
        });
      }
    }

    const title = getChecklistItemName(itemCode);
    db.prepare(
      `UPDATE court_documents
         SET archive_item = ?, classifier_src = 'manual',
             doc_title = CASE WHEN doc_title IS NULL OR doc_title = '' THEN ? ELSE doc_title END
       WHERE id = ?`,
    ).run(itemCode, title, docId);
    // 本函数不改 doc_type（manual 保护口径），但行现为 fee_notice 且账本未开（如入库时
    // 文件缺失未提取）→ 借用户触碰改判的时机补排提取；已扫描行由 worker 幂等跳过。
    if (doc.doc_type === 'fee_notice' && doc.file_path) scheduleFeeExtraction(docId, doc.file_path, dbPath);
  } finally {
    db.close();
  }
}

/** 推断学习规则 scope：能从案件表拿到 case_type 则用之，否则 '*' */
function inferScopeFromCase(db: DB, doc: DocumentRow): string {
  if (doc.case_id != null) {
    const c = db.prepare('SELECT case_type FROM cases WHERE id = ?').get(doc.case_id) as
      | { case_type: string }
      | undefined;
    if (c?.case_type && c.case_type !== 'unknown') return c.case_type;
  }
  return '*';
}

/* --------------------------- 写入即富化 --------------------------- */

export interface InsertEnrichInput {
  docId: number;
  filePath?: string | null;
  documentName?: string | null;
  caseNumber?: string | null;
  sourceType?: string | null;
}

export interface InsertEnrichResult {
  classified: boolean;
  caseId: number | null;
}

/**
 * 文书入库后立即补上：内容哈希 / 内置+学习分类 / 案件建联。
 *
 * 为什么要接在写入路径：这些列过去只在 app 启动时的 `initDb` 回填里写，
 * 导致律师刚收到的文书在“案件”页看不到、也没有种类标鉴，必须重启才生效。
 *
 * 安全约束：人工改判过的行（classifier_src='manual'）永不覆盖；
 * 文件已丢失的行写入空串哨兵值（区别于 NULL），使其不会每次启动被重扫。
 * 去重判定只限于短信自动下载（source_type='sms'）：12368 重复推送是真问题，
 * 而手动上传同名不同件是合理行为，不能默默合并。
 */
export function enrichDocumentOnInsert(db: DB, input: InsertEnrichInput): InsertEnrichResult {
  const out: InsertEnrichResult = { classified: false, caseId: null };
  const { docId, filePath, documentName, caseNumber, sourceType } = input;

  // 1) 分类（不覆盖人工改判）——纯字符串+少量 SQL，微秒级，可安全跑在主进程同步路径
  const row = db
    .prepare('SELECT archive_item, classifier_src, case_id, content_hash FROM court_documents WHERE id = ?')
    .get(docId) as
    | { archive_item: string | null; classifier_src: string | null; case_id: number | null; content_hash: string | null }
    | undefined;
  if (row && row.classifier_src !== 'manual' && !row.archive_item) {
    const rules = db.prepare('SELECT * FROM archive_rules').all() as ArchiveRuleRow[];
    const caseType =
      row.case_id != null
        ? ((db.prepare('SELECT case_type FROM cases WHERE id = ?').get(row.case_id) as { case_type?: string } | undefined)?.case_type ?? undefined)
        : undefined;
    const result = classifyDocument(
      {
        filename: documentName ?? '',
        relativePath: filePath ?? undefined,
        caseType: caseType && caseType !== 'unknown' ? caseType : undefined,
      },
      rules,
    );
    if (result) {
      db.prepare(
        `UPDATE court_documents SET archive_item = ?, doc_type = ?, doc_title = ?, classifier_src = ? WHERE id = ?`,
      ).run(result.itemCode, result.docType, result.docTitle, result.source, docId);
      out.classified = true;
      // 交费通知书 → 缴费期限/金额异步提取（不阻塞写入热路径；失败静默、启动 backfill 自愈）。
      // dbPath 此处不可得：openDb() 无参解析与 database.js addCourtDocument 尾部的
      // scheduleDocumentHash(id) 同一先例（生产=userData 默认库，测试=setTestDbPath）。
      if (result.docType === 'fee_notice' && filePath) scheduleFeeExtraction(docId, filePath);
      // D11-5: 全分类结果与预分类（文件名内置规则）可能不一致。若实际归档项与文件路径中的不符，移动文件。
      if (filePath) {
        void moveFileToCorrectArchiveFolder(docId, filePath, result.itemCode);
      }
    }
  }

  // D14-2：所有入库文书 → OCR 全量文本提取（用户裁决：不限文书类型）。
  // 放在分类块**之外**：规格书示例将其置于 `if (result)` 内，那样「分类不命中」
  // （文件名无关键词的手动上传、未识别件）永远不 OCR，与「所有文书」验收冲突。
  // 幂等由队列消费点的 ocr_status 护栏承担（重复排入=零成本）；未配 key 立即记 failed 即退。
  // 注意：本触发只覆盖**新入库**；存量行（D14-1 建列后为 pending）与卡在 processing 的行
  // 需手动 documents:ocrFullText 或另卡批量补救——不做启动即全库 OCR（会一次性打满额度）。
  if (filePath) scheduleOcrExtraction(docId, filePath);

  // 2) 建案 + 关联（同连接，不额外开关）
  if (caseNumber) {
    try {
      const caseRow = upsertCaseOnDb(db, caseNumber);
      out.caseId = caseRow.id;
      db.prepare('UPDATE court_documents SET case_id = ? WHERE id = ?').run(caseRow.id, docId);
    } catch {
      // 案号异常不阻断写入主流程
    }
  }

  // D12-3: 自动命名——如果案件 title 为空，尝试从文书名提取原被告并生成案件名。
  // 每案只识别一次：检查 party_membership 是否已有记录，有则跳过。
  if (out.caseId) {
    try {
      const caseRow = db
        .prepare('SELECT title, cause FROM cases WHERE id = ?')
        .get(out.caseId) as { title: string | null; cause: string | null } | undefined;
      if (caseRow && isTitleUnnamed(caseRow.title)) {
        // 检查是否已有当事人记录（已识别过 → 跳过）
        const hasParties = db
          .prepare('SELECT 1 AS x FROM party_membership WHERE case_id = ? LIMIT 1')
          .get(out.caseId) as { x: number } | undefined;
        if (!hasParties) {
          const parties = extractPartiesFromDocument('', documentName ?? '');
          if (parties.plaintiff || parties.defendant) {
            const name = generateCaseName(parties.plaintiff, parties.defendant, caseRow.cause);
            if (name) {
              db.prepare('UPDATE cases SET title = ?, updated_at = datetime(\'now\') WHERE id = ?').run(name, out.caseId);
            }
          }
        }
      }
    } catch {
      // 自动命名失败不阻断主流程
    }
  }

  // 3) 哈希不在这里算！法院扫描件常见 5–30MB，同步读会卡住主进程事件循环
  //（设备轮询、通知、其它 IPC 均排队）。由 scheduleDocumentHash() 写后异步补算。
  return out;
}

/* ------------------- 入库富化异步队列（D15 紧急修复） ------------------- */

/**
 * 入库富化串行队列（fire-and-forget）。
 *
 * 为什么异步：`addCourtDocument` 位于「收到短信 → 下载文书 → 入库」的同步返回路径上，
 * 而富化内部要跑分类、建案/关联、排入 OCR 队列。同步执行等于把整段耗时压进设备轮询
 * 的同步栈，短信到达时主进程事件循环被占住 ⇒ 渲染层 IPC 全部排队
 * （用户侧表现：「收到一条短信后 app 完全卡死」）。
 *
 * 为什么串行：一条 12368 短信可带多份 PDF，`processSmsCourtLinks` 是循环入库；
 * 若每份都独立开连接并发写同一 WAL 库，会触发 SQLITE_BUSY（与 hashQueue/ocrQueue 同型，
 * 见 scheduleDocumentHash 的踩坑注释）。
 *
 * 为什么让出必须是 setImmediate **宏任务**：`Promise.resolve().then()` 之类的微任务
 * 不把控制权交回 event loop，主进程照样停摆（D8-0 已实测取证，见 callAudio/mp3Encode.ts）。
 *
 * 连接归属：调用方（database.js addCourtDocument）的 `db` 在其返回前就会 close，
 * 故本队列**必须自行 openDb()**，绝不能复用调用方的连接（复用=恒抛
 * "database connection is not open"，富化静默全失效）。
 */
let enrichQueue: Promise<unknown> = Promise.resolve();

/** 队列消费点：自己开关连接 + 行存在性守卫，**永不 throw 进队列** */
function runEnrichOnInsert(input: InsertEnrichInput, dbPath?: string): void {
  const db = openDb(dbPath);
  try {
    // 行可能在排队窗口内被删（用户删档/测试清理）：不为不存在的文书建案。
    const exists = db
      .prepare('SELECT 1 AS x FROM court_documents WHERE id = ?')
      .get(input.docId) as { x: number } | undefined;
    if (!exists) return;
    enrichDocumentOnInsert(db, input);
  } finally {
    db.close();
  }
}

/**
 * 排入入库富化（fire-and-forget 语义）：`addCourtDocument` 写入后立即返回，不占同步栈。
 * 失败只记日志、不阻断写入（既有纪律）——原同步路径的 try/catch 由本队列尾部承担。
 *
 * 返回本次入队的 promise（**永不 reject**）：只给需要"等富化可见"的调用方
 * （下载链路在发 courtDocsArrived 前）用，默认调用方直接丢弃即可。
 */
export function scheduleEnrichOnInsert(input: InsertEnrichInput, dbPath?: string): Promise<void> {
  if (!input || !input.docId) return Promise.resolve();
  const run = enrichQueue
    .catch(() => undefined)
    .then(() => new Promise<void>((resolve) => setImmediate(resolve)))
    .then(() => runEnrichOnInsert(input, dbPath))
    .catch((e) => {
      console.error(
        `[DB] 文书 #${input.docId} 入库富化失败（不阻断写入）:`,
        e && e.message ? e.message : e,
      );
    });
  enrichQueue = run.catch(() => undefined);
  return run;
}

/** 仅供测试/退出前等待队列排空 */
export function flushEnrichQueue(): Promise<unknown> {
  return enrichQueue.catch(() => undefined);
}

/**
 * 写后异步计哈希（流式，不阻塞事件循环）；仅短信下载路径顺带做同案号内容去重判定。
 * 失败静默（下次启动的 backfill 会重扫 content_hash IS NULL 的行）。
 */
export async function hashDocumentAsync(docId: number, dbPath?: string): Promise<string | null> {
  const db = openDb(dbPath);
  try {
    const row = db
      .prepare('SELECT file_path, case_number, source_type, content_hash FROM court_documents WHERE id = ?')
      .get(docId) as
      | { file_path: string | null; case_number: string | null; source_type: string | null; content_hash: string | null }
      | undefined;
    if (!row || row.content_hash) return null;
    const hash = row.file_path ? await sha256FileAsync(row.file_path) : null;
    db.prepare('UPDATE court_documents SET content_hash = ? WHERE id = ?').run(hash ?? '', docId);
    // 同内容去重判定（哈希可用后才能做）：不删行（保留送达审计痕迹），
    // 仅留痕；生成卷宗时按 content_hash 去重。
    if (hash && (row.source_type ?? 'sms') === 'sms') {
      const dup = db
        .prepare(
          `SELECT id FROM court_documents
            WHERE content_hash = ? AND id != ? AND case_number IS ?
            ORDER BY id ASC LIMIT 1`,
        )
        .get(hash, docId, row.case_number ?? null) as { id: number } | undefined;
      if (dup) {
        console.log(`[DB] 文书 #${docId} 与 #${dup.id} 内容重复（同案号），归档时会自动去重`);
      }
    }
    return hash;
  } finally {
    db.close();
  }
}

/**
 * D11-5: 全分类结果与预分类不一致时，将文件移动到正确的归档子目录。
 * 异步执行，失败静默（文件留在原处不影响功能，下次启动的迁移会重试）。
 */
async function moveFileToCorrectArchiveFolder(
  docId: number,
  filePath: string,
  correctArchiveItem: string,
): Promise<void> {
  try {
    const currentDir = path.dirname(filePath);
    const fileName = path.basename(filePath);
    const expectedFolder = getArchiveItemFolder(correctArchiveItem);
    const currentFolder = path.basename(currentDir);

    // 已在正确目录 → 跳过
    if (currentFolder === expectedFolder) return;

    // 检查当前目录是否符合「案号/归档项」结构（父目录应为案号）
    const caseDir = path.dirname(currentDir);
    const caseDirName = path.basename(caseDir);
    // 如果父目录看起来不像案号（不含"号"字），说明文件在扁平目录，
    // 不在根目录造归档子文件夹，直接跳过（migrateFilesToArchiveFolders 同样不处理）
    if (!caseDirName.includes('号')) return;

    const targetDir = path.join(caseDir, expectedFolder);
    const targetPath = path.join(targetDir, fileName);

    // 确保目标目录存在
    await fs.promises.mkdir(targetDir, { recursive: true });

    // 检查目标文件是否已存在（同名不同件：确保唯一性）
    let finalPath = targetPath;
    if (await fileExistsAsync(targetPath)) {
      const ext = path.extname(fileName);
      const base = path.basename(fileName, ext);
      let counter = 2;
      do {
        finalPath = path.join(targetDir, `${base}_${counter}${ext}`);
        counter++;
      } while (await fileExistsAsync(finalPath));
    }

    // 移动文件（复制+删除，比 rename 更安全，跨盘也能工作）
    await fs.promises.copyFile(filePath, finalPath);
    await fs.promises.unlink(filePath);

    // 清理旧目录（如果为空）
    try {
      const remaining = await fs.promises.readdir(currentDir);
      if (remaining.length === 0) {
        await fs.promises.rmdir(currentDir);
      }
    } catch {
      // 清理失败不影响主流程
    }

    // 更新数据库中的 file_path
    const db = openDb();
    try {
      db.prepare('UPDATE court_documents SET file_path = ? WHERE id = ?').run(finalPath, docId);
    } finally {
      db.close();
    }
  } catch (e) {
    console.error(`[DB] moveFileToCorrectArchiveFolder #${docId} failed:`, e && (e as Error).message);
  }
}

/** 检查文件是否存在（async 版本） */
async function fileExistsAsync(filePath: string): Promise<boolean> {
  try {
    await fs.promises.access(filePath, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * D11-5: 存量文件归档目录巡检。
 *
 * **红线**：归档子文件夹只允许挂在案号文件夹内。本函数绝不在案号文件夹之外
 * （尤其是下载根目录）创建归档子文件夹——历史上的生产事故就是这样在
 * `X:\法院文书\` 根下凭空造出「09-送达与通知\」。
 *
 * 因此当前实现只做巡检与计数（moved 恒为 0）：
 *   - 已在正确归档子目录 → skipped；
 *   - 文件在扁平目录/根目录（父级不含"号"字）→ skipped，**不迁移、不建目录**；
 *   - 父级是案号但子目录名不匹配 → skipped，交由 moveFileToCorrectArchiveFolder 处理。
 *
 * 幂等：可重复调用。应在应用启动后异步调用（不阻塞 initDb）。
 */
export async function migrateFilesToArchiveFolders(dbPath?: string): Promise<{ moved: number; skipped: number; errors: number }> {
  const db = openDb(dbPath);
  // moved 恒为 0：本函数已不再移动文件（扁平目录不迁，见下方分支注释），
  // 保留该字段只为维持既有返回契约（调用方读 moved）。故用 const 表达「不会变」。
  const moved = 0;
  let skipped = 0;
  let errors = 0;

  try {
    const rows = db
      .prepare(
        `SELECT id, file_path, archive_item FROM court_documents
         WHERE file_path IS NOT NULL AND archive_item IS NOT NULL AND case_id IS NOT NULL`,
      )
      .all() as Array<{ id: number; file_path: string; archive_item: string }>;

    for (const row of rows) {
      try {
        const currentDir = path.dirname(row.file_path);
        const currentFolder = path.basename(currentDir);
        const expectedFolder = getArchiveItemFolder(row.archive_item);

        // 已在正确目录 → 跳过
        if (currentFolder === expectedFolder) {
          skipped++;
          continue;
        }

        // 剩余情形一律不迁移，只计数：
        //  1) 文件在扁平目录/归档根目录下：其父级（往往是下载根目录）不含"号"，
        //     若在此拼接 expectedFolder 会在根目录凭空造出「09-送达与通知」这类
        //     归档子文件夹（已发生过的生产事故）。归档子文件夹只允许挂在案号文件夹内。
        //  2) 父目录是案号文件夹，但当前子目录名不匹配（预分类与全分类不一致）：
        //     这种情况由 moveFileToCorrectArchiveFolder 处理。
        // 待文件归属到具体案号后，由 moveFileToCorrectArchiveFolder 正常移动。
        skipped++;
      } catch (e) {
        console.error(`[DB] migrateFilesToArchiveFolders #${row.id} failed:`, e && (e as Error).message);
        errors++;
      }
    }
  } finally {
    db.close();
  }

  return { moved, skipped, errors };
}

/**
 * 排入异步哈希（ fire-and-forget ）：主进程写入路径调这个，
 * 把 IO 让给事件循环，不阻断设备监控。
 */
let hashQueue: Promise<unknown> = Promise.resolve();

/**
 * 排入异步哈希队列（fire-and-forget）。
 *
 * 必须串行：批量下载一次可产生几十上百个链接，若每个都 setImmediate 起一条
 * 独立连接去写同一 WAL 库，会瞬时并发写并触发 SQLITE_BUSY（better-sqlite3
 * 默认不重试），失败即静默丢失 content_hash，去重随之失效。
 */
export function scheduleDocumentHash(docId: number, dbPath?: string): void {
  hashQueue = hashQueue
    .catch(() => undefined)
    .then(() => hashDocumentAsync(docId, dbPath))
    .catch((e) => {
      console.error(`[DB] 文书 #${docId} 异步哈希失败:`, e && e.message ? e.message : e);
    });
}

/** 仅供测试/退出前等待队列排空 */
export function flushDocumentHashQueue(): Promise<unknown> {
  return hashQueue.catch(() => undefined);
}

/* --------------------------- 交费通知书要素提取（fee_notice） --------------------------- */

/**
 * 交费通知书缴费期限/金额提取（fire-and-forget 串行队列）。
 *
 * 为什么异步：extractFeeInfoFromPdf 走 pdfjs-dist WASM 文本提取，单份 PDF 数百毫秒级
 * IO+CPU，不得进写入热路径（D8-0 主进程冻结教训）。与 hashQueue 同型**串行**：
 * 批量下载几十上百件并发写同一 WAL 库触发 SQLITE_BUSY 是哈希队列已踩过的坑。
 *
 * 收敛哨兵：扫描完成后两列**必写**（提取不到的值写 '' 哨兵，与 content_hash
 * 死数据哨兵同型）——''=扫描过未提取到、NULL=从未扫描；启动 backfill/recompute
 * 循环据此不再重复起提取。文件缺失同样封 ''（路径修复归启动 verify 链，不为坏文件复扫）。
 *
 * 幂等护栏双检：入队消费时行仍须 doc_type='fee_notice' 且账本未开（两列皆 NULL）；
 * 写回 UPDATE 同条件兜底（提取期间被改判/并发扫描不覆写）。提取失败不抛进任何主流程。
 *
 * LLM 回退（2026-10-08 一体功能）：正则 miss 且用户在设置配了 AI key 时，
 * extractFeeInfoFromPdf 内改走视觉模型补全。本 worker 只负责把 settings 里的
 * config 递进去——未配 key（或 settingsService 取数异常）一律传 null＝纯正则，
 * 账本口径与哨兵语义零变化。AI 调用只发生在 miss 行上，串行队列天然限速。
 */
let feeQueue: Promise<unknown> = Promise.resolve();

export function scheduleFeeExtraction(docId: number, filePath: string, dbPath?: string): void {
  if (!docId || !filePath) return;
  feeQueue = feeQueue
    .catch(() => undefined)
    .then(() => runFeeExtraction(docId, filePath, dbPath))
    .catch((e) => {
      console.error(`[DB] 文书 #${docId} 交费要素异步提取失败:`, e && e.message ? e.message : e);
    });
}

/** 仅供测试/退出前等待队列排空 */
export function flushFeeExtractionQueue(): Promise<unknown> {
  return feeQueue.catch(() => undefined);
}

async function runFeeExtraction(docId: number, filePath: string, dbPath?: string): Promise<void> {
  const pre = openDb(dbPath);
  let referenceMs: number | undefined;
  try {
    const row = pre
      .prepare(
        `SELECT cd.doc_type, cd.fee_deadline, cd.fee_amount, cd.download_time, s.time AS sms_time
           FROM court_documents cd
           LEFT JOIN sms s ON s.id = cd.sms_id
          WHERE cd.id = ?`,
      )
      .get(docId) as
      | {
          doc_type: string | null;
          fee_deadline: string | null;
          fee_amount: string | null;
          download_time: string | null;
          sms_time: string | null;
        }
      | undefined;
    if (!row) return;
    if (row.doc_type !== 'fee_notice') return; // 排队期间已改判 → 跳过
    // 已扫描护栏：null=未扫描（需提取）；''=扫描过但未提取到（完成标记，不重扫）；
    // '0元'=旧正则 bug 的错误提取（2026-10-20 修复：最左匹配命中「其他诉讼费0元」而非「合计244元」），
    // 视为无效哨兵，允许重新提取。存量数据由 database.js 幂等迁移批量置 NULL，
    // 此处兜底防漏网之鱼。
    if (row.fee_deadline != null || (row.fee_amount != null && row.fee_amount !== '0元')) return;
    // 修复轮 P1-2：期限提取的回退基准＝文书到达时刻（源短信时间优先，其次下载时间，
    // 与快照兜底 due_at 同一取数序）；关键词锚定命中时该基准不参与，仅过滤无锚多日期场景。
    const ref = toEpochMs(row.sms_time) ?? toEpochMs(row.download_time);
    if (ref != null) referenceMs = ref;
  } finally {
    pre.close();
  }
  // LLM 回退配置：取数唯一出处 settingsService（动态 import，不扩静态依赖面）；
  // 空 key（未配置）视同无 config——省掉渲染与出站两道白工，extractFeeInfoByAI 内另有同款自检。
  // 加载/接线失败只关回退、不碰正则提取。
  let aiConfig: VisionApiConfig | null = null;
  try {
    const { loadVisionApiConfig } = await import('../settingsService');
    const cfg = loadVisionApiConfig();
    if (cfg.apiKey) aiConfig = cfg;
  } catch {
    /* settingsService 未接线/读取异常：按未配置处理 */
  }
  const info = await extractFeeInfoFromPdf(filePath, referenceMs, aiConfig);
  const db = openDb(dbPath);
  try {
    db.prepare(
      `UPDATE court_documents
          SET fee_deadline = ?, fee_amount = ?
        WHERE id = ? AND doc_type = 'fee_notice'
          AND (fee_deadline IS NULL OR fee_deadline = '')
          AND (fee_amount IS NULL OR fee_amount = '' OR fee_amount = '0元')`,
    ).run(info.deadline ?? '', info.amount ?? '', docId);
  } finally {
    db.close();
  }
}

/* --------------------------- D14-2：OCR 全量文本提取 --------------------------- */

/**
 * 文书 OCR 全量文本提取队列（fire-and-forget 串行队列）。
 *
 * 为什么异步：ocrFullText 走视觉模型 API，单次调用 10–30s（渲染 + 网络 + 推理），
 * 不得进写入热路径（D8-0 主进程冻结教训）。与 feeQueue/hashQueue 同型**串行**：
 * 批量下载几十上百件并发调用既触发 API 限流，也会并发写同一 WAL 库。
 *
 * 收敛哨兵：ocr_status ∈ pending（D14-1 建列 DEFAULT）/ processing / completed / failed。
 * - pending：入库默认值（待处理）
 * - processing：开始 OCR 前写入（防重入；本队列串行，护栏主要防手动 IPC 并发）
 * - completed：ocr_text 已写入（成功或自同哈希复制）
 * - failed：OCR 失败（不自动重试；手动 documents:ocrFullText 可重跑）
 *
 * 幂等护栏：消费时重读行，completed/processing 一律跳过。
 * content_hash 去重：同哈希已有完成行则**复制** ocr_text/ocr_model，不重复调用 API。
 *
 * 遗留（未在本卡实现）：消费点读到 processing 即跳过 ⇒ 若进程在 OCR 期间退出，
 * 该行会永久停在 processing（自动触发只在入库时发生一次）。当前出口＝手动
 * documents:ocrFullText（其护栏只挡 completed）；存量/卡死行的批量补救需另卡裁决。
 */
let ocrQueue: Promise<unknown> = Promise.resolve();

/**
 * 串行入队（单一实现体）：自动触发与手动 IPC 共用同一条链，
 * 手动触发因此不会与后台队列并发 ping 同一个 API/同一个库行。
 */
function enqueueOcrTask<T>(task: () => Promise<T>): Promise<T> {
  const run = ocrQueue.catch(() => undefined).then(task);
  ocrQueue = run.catch(() => undefined);
  return run;
}

export function scheduleOcrExtraction(docId: number, filePath: string, dbPath?: string): void {
  if (!docId || !filePath) return;
  void enqueueOcrTask(() => runOcrExtraction(docId, filePath, dbPath)).catch((e) => {
    console.error(`[DB] 文书 #${docId} OCR 异步提取失败:`, e && e.message ? e.message : e);
  });
}

/** 仅供测试/退出前等待队列排空 */
export function flushOcrExtractionQueue(): Promise<unknown> {
  return ocrQueue.catch(() => undefined);
}

/** OCR 执行结果（队列消费方忽略；手动 IPC 原样透出） */
export interface OcrExtractionOutcome {
  success: boolean;
  text?: string;
  error?: string;
  /** 幂等跳过（行已是 completed/processing）：text 为库内既有值 */
  skipped?: boolean;
  /** 结果取自同 content_hash 的既有完成行：本次零 API 调用 */
  copied?: boolean;
}

/** 手动触发（documents:ocrFullText）：走到与自动队列**同一执行体**，仅多一层出参形态 */
export async function ocrDocumentFullText(
  docId: number,
  dbPath?: string,
): Promise<{ success: boolean; text?: string; error?: string; cached?: boolean }> {
  if (!docId) return { success: false, error: '文书不存在' };
  const db = openDb(dbPath);
  let filePath: string | null = null;
  try {
    const row = db
      .prepare('SELECT file_path FROM court_documents WHERE id = ?')
      .get(docId) as { file_path: string | null } | undefined;
    if (!row) return { success: false, error: '文书不存在' };
    filePath = row.file_path;
  } finally {
    db.close();
  }
  if (!filePath) return { success: false, error: '文书文件路径为空' };

  const out = await enqueueOcrTask(() => runOcrExtraction(docId, filePath as string, dbPath));
  if (out.skipped) {
    // 已完成行：返回库内既有文本（cached），与规格书「completed → cached」一致；
    // processing 行则如实报忙，不冒充结果。
    if (out.text != null) return { success: true, text: out.text, cached: true };
    return { success: false, error: out.error ?? '该文书 OCR 正在处理中，请稍候' };
  }
  if (out.success) return { success: true, text: out.text, cached: out.copied ? true : undefined };
  return { success: false, error: out.error };
}

/** OCR 失败落账（唯一出处；success 分支列不同、单独写） */
function markOcrFailed(docId: number, dbPath?: string): void {
  const db = openDb(dbPath);
  try {
    db.prepare(
      `UPDATE court_documents
          SET ocr_status = 'failed', ocr_at = ?
        WHERE id = ?`,
    ).run(fromEpochMsCst(Date.now()), docId);
  } finally {
    db.close();
  }
}

async function runOcrExtraction(
  docId: number,
  filePath: string,
  dbPath?: string,
): Promise<OcrExtractionOutcome> {
  // 1) 幂等护栏：已完成的跳过；processing 的跳过（防手动 IPC 与队列并发双跑）
  // fetchPath：入参可能已过期——enrichDocumentOnInsert 同期还排了 moveFileToCorrectArchiveFolder
  // （复制+unlink 源文件），入队路径可能在消费前被移走。库登记行是路径唯一真值
  // （mediaProtocol 同一原则），故消费时重读 file_path，库值优先、入参兜底。
  const pre = openDb(dbPath);
  let row:
    | { ocr_status: string | null; ocr_text: string | null; content_hash: string | null; file_path: string | null }
    | undefined;
  try {
    row = pre
      .prepare(`SELECT ocr_status, ocr_text, content_hash, file_path FROM court_documents WHERE id = ?`)
      .get(docId) as typeof row | undefined;
    if (!row) return { success: false, error: '文书不存在' };
    if (row.ocr_status === 'completed') {
      return { success: true, text: row.ocr_text ?? '', skipped: true };
    }
    if (row.ocr_status === 'processing') {
      return { success: false, skipped: true, error: '该文书 OCR 正在处理中，请稍候' };
    }
  } finally {
    pre.close();
  }
  const targetPath = row.file_path || filePath;

  // 2) content_hash 去重：同哈希已有完成行则复制结果（省一次 API 调用）
  let contentHash = row.content_hash;
  if (!contentHash && targetPath) {
    // 竞态说明：入库时 enrich 先排 OCR、addCourtDocument 尾部才排哈希，
    // 首个消费点读到的 content_hash 常仍为 NULL——若在此直接放行，本卡验收
    // 「同 content_hash 不重复调用 API」在生产路径上永远不生效。故按 hashUtil
    // 唯一实现补算并回写（hashDocumentAsync 回读时 content_hash 非空即早退，
    // 双写同值、幂等；不另立哈希口径）。读失败（文件缺失）保持 NULL，继续走 OCR
    // 由其报「文件不存在」→ failed。
    const h = await sha256FileAsync(targetPath);
    if (h) {
      const dbHash = openDb(dbPath);
      try {
        dbHash
          .prepare(`UPDATE court_documents SET content_hash = ? WHERE id = ? AND content_hash IS NULL`)
          .run(h, docId);
      } finally {
        dbHash.close();
      }
      contentHash = h;
    }
  }
  if (contentHash) {
    const db = openDb(dbPath);
    try {
      const existing = db
        .prepare(
          `SELECT ocr_text, ocr_model FROM court_documents
            WHERE content_hash = ? AND ocr_status = 'completed' AND id != ?
            LIMIT 1`,
        )
        .get(contentHash, docId) as { ocr_text: string | null; ocr_model: string | null } | undefined;
      if (existing?.ocr_text) {
        db.prepare(
          `UPDATE court_documents
              SET ocr_text = ?, ocr_status = 'completed',
                  ocr_model = ?, ocr_at = ?
            WHERE id = ?`,
        ).run(existing.ocr_text, existing.ocr_model, fromEpochMsCst(Date.now()), docId);
        console.log(`[DB] 文书 #${docId} OCR 复制自同哈希已有结果`);
        // D14-3：复制件同样是完整 OCR 文本，同权触发电话提取（不因「没花 API 额度」而漏采）
        scheduleCourtPhoneExtraction(docId, existing.ocr_text, dbPath);
        return { success: true, text: existing.ocr_text, copied: true };
      }
    } finally {
      db.close();
    }
  }

  // 3) 标记为处理中（防并发）
  const db1 = openDb(dbPath);
  try {
    db1.prepare(`UPDATE court_documents SET ocr_status = 'processing' WHERE id = ?`).run(docId);
  } finally {
    db1.close();
  }

  // 4) 加载 AI 配置（取数唯一出处 settingsService；动态 import 不扩静态依赖面）
  let aiConfig: VisionApiConfig | null = null;
  try {
    const { loadVisionApiConfig } = await import('../settingsService');
    const cfg = loadVisionApiConfig();
    if (cfg.apiKey) aiConfig = cfg;
  } catch {
    /* settingsService 未接线/读取异常：按未配置处理 */
  }

  if (!aiConfig) {
    // 未配置 API Key → failed（不重试，避免每次启动白跑；配 key 后可手动触发）
    markOcrFailed(docId, dbPath);
    return { success: false, error: '请先在设置中配置 AI API Key' };
  }

  // 5) 调用 OCR（aiPdf 静态依赖 pdfKit/NAPI canvas，动态 import 免把重依赖拖进 boot 与单测）
  const { ocrFullText } = await import('../aiPdf');
  const result = await ocrFullText(targetPath, aiConfig);
  if (result.success && result.text) {
    const db2 = openDb(dbPath);
    try {
      db2.prepare(
        `UPDATE court_documents
            SET ocr_text = ?, ocr_status = 'completed',
                ocr_model = ?, ocr_at = ?
          WHERE id = ?`,
      ).run(result.text, aiConfig.model, fromEpochMsCst(Date.now()), docId);
      // D14-3：OCR 成功后自动触发电话提取（fire-and-forget，不阻塞本队列）。
      // 入队位置在此（成功分支内、连接关闭前）——与「复制自同哈希」分支同权：
      // 两者都把 ocr_text 落库完成，故两者都触发（复制件同样是完整文本）。
      scheduleCourtPhoneExtraction(docId, result.text, dbPath);
    } finally {
      db2.close();
    }
    console.log(`[DB] 文书 #${docId} OCR 完成，文本长度 ${result.text.length}`);
    return { success: true, text: result.text };
  }
  // 失败落账唯一出口：未配置 key 与调用失败共用 markOcrFailed（列口径不二写）
  markOcrFailed(docId, dbPath);
  console.error(`[DB] 文书 #${docId} OCR 失败: ${result.error}`);
  return { success: false, error: result.error };
}

/* --------------------------- D14-3：法院电话提取 --------------------------- */

/**
 * 电话提取队列（fire-and-forget，**串行**）。
 *
 * 为什么串行：与 hashQueue/feeQueue 同型——批量 OCR 完成后逐个 `bindCourtNumber`
 * 会开/关大量短连接去写同一 WAL 库，并发即 SQLITE_BUSY（哈希队列已踩过的坑，
 * better-sqlite3 默认 busy_timeout 在此路径靠 openDb 的 5000ms 兜底，但串行更省）。
 *
 * 为什么独立于 ocrQueue：电话提取只是 OCR 结果的派生产物，若并入 ocrQueue，
 * 一次写库抖动会把后续文书的 OCR 挡在队列里（OCR 才是耗时段）。独立链 = 互不阻塞。
 *
 * dbPath 语义：测试注入临时库时必传（与 OCR/fee 队列同约定），生产为 undefined。
 */
let phoneQueue: Promise<unknown> = Promise.resolve();

/**
 * 排入电话提取（fire-and-forget）：OCR 成功后调用，**永不 throw 进 OCR 队列**。
 * 无 ocrText 即直接返回（复制分支与被跳过分支不会带空文本进来）。
 */
export function scheduleCourtPhoneExtraction(
  docId: number,
  ocrText: string | null | undefined,
  dbPath?: string,
): void {
  if (!docId || !ocrText) return;
  phoneQueue = phoneQueue
    .catch(() => undefined)
    .then(() => runCourtPhoneExtraction(docId, ocrText, dbPath))
    .catch((e) => {
      console.error(`[DB] 文书 #${docId} 法院电话提取失败:`, e && e.message ? e.message : e);
    });
}

/** 仅供测试/退出前等待队列排空 */
export function flushCourtPhoneExtractionQueue(): Promise<unknown> {
  return phoneQueue.catch(() => undefined);
}

/** runCourtPhoneExtraction 结果（IPC 手动触发原样透出；队列消费方忽略） */
export interface CourtPhoneExtractionOutcome {
  success: boolean;
  /** 本次实际写入 court_numbers 的行数（重复绑定不计） */
  saved?: number;
  /** 正则提取到的唯一号码数（含后续被跳过的） */
  extracted?: number;
  error?: string;
}

/**
 * 从 OCR 文本提取法院电话并写入 court_numbers（唯一实现体）。
 *
 * 口径（规格书 §2 + 本仓约束）：
 *  - 文书未归案（case_id IS NULL）或本案无当前法院（case_court is_current=1）⇒ 不写，
 *    返回 success:false 并带原因（法院电话必须挂在某法院下，否则 court_numbers 的
 *    UNIQUE(court_id, normalized_number) 语义无处落脚）；
 *  - 每个号码先 `normalizePhone`（partyContact 单一出处）→ `bindCourtNumber`
 *    （INSERT OR IGNORE 去重 + 域表就位检查 + court 行存在检查）→ 成功后用
 *    `source_doc_id` 做**写入凭证**回填 department/confidence；
 *  - **不覆写人工核实过的行**：`verified=1` 的行一律跳过扩展字段回填
 *    （D14-1 语义「是否已核实」；自动提取不得冲掉人工标注的部门/备注）。
 *    这一条是规格书的补充：规格书只写「bindCourtNumber 后 UPDATE」，未提人工数据保护。
 *  - 失败不抛（不阻塞 OCR 队列）。
 */
async function runCourtPhoneExtraction(
  docId: number,
  ocrText: string,
  dbPath?: string,
): Promise<CourtPhoneExtractionOutcome> {
  const { extractCourtPhonesFromText, normalizePhone } = await import('../phoneExtractor');
  const { bindCourtNumber } = await import('./caseDomain');

  const pre = openDb(dbPath);
  let docRow: { doc_type: string | null; case_id: number | null } | undefined;
  let courtId: number | null = null;
  try {
    // ocr_text 不从库重读：入参即刚落库的同一份文本（复制分支亦然），
    // 且 court_documents 的 SELECT * 出处守卫不允许本文件新增第三个读取面。
    docRow = pre
      .prepare('SELECT doc_type, case_id FROM court_documents WHERE id = ?')
      .get(docId) as { doc_type: string | null; case_id: number | null } | undefined;
    if (!docRow) return { success: false, error: '文书不存在' };
    if (!docRow.case_id) return { success: false, error: '文书未归案' };
    const courtRow = pre
      .prepare('SELECT court_id FROM case_court WHERE case_id = ? AND is_current = 1 LIMIT 1')
      .get(docRow.case_id) as { court_id: number } | undefined;
    courtId = courtRow?.court_id ?? null;
  } finally {
    pre.close();
  }
  if (!courtId) {
    console.log(`[DB] 文书 #${docId} 未关联法院，跳过电话提取`);
    return { success: false, error: '案件未关联法院' };
  }

  const phones = extractCourtPhonesFromText(ocrText, docRow?.doc_type ?? null);
  if (phones.length === 0) return { success: true, saved: 0, extracted: 0 };

  let saved = 0;
  for (const phone of phones) {
    const normalized = normalizePhone(phone.phoneNumber);
    if (!normalized) continue; // 归一失败（理论上正则会挡住，防御性跳过）
    const bound = bindCourtNumber({ courtId, number: normalized }, dbPath);
    if (!bound.ok) {
      console.warn(`[DB] 文书 #${docId} 号码绑定失败（${normalized}）: ${bound.error}`);
      continue;
    }
    // 扩展字段回填：department/confidence 只在「自动提取」状态下写，
    // 人工核实过的行（verified=1）保持人工值（note/department 归属人工）。
    const db = openDb(dbPath);
    try {
      const info = db
        .prepare(
          `UPDATE court_numbers
              SET department = ?, confidence = ?, source_doc_id = ?
            WHERE court_id = ? AND normalized_number = ?
              AND (verified IS NULL OR verified = 0)`,
        )
        .run(phone.department, phone.confidence, docId, courtId, normalized);
      if (info.changes > 0) saved++;
    } finally {
      db.close();
    }
  }

  if (saved > 0) console.log(`[DB] 文书 #${docId} 提取 ${saved} 个法院电话`);
  return { success: true, saved, extracted: phones.length };
}

/**
 * 手动触发（documents:extractPhones）：调试/重试用。
 * 走**同一实现体**（不入队列，同步等待结果以便透出计数与原因）。
 */
export async function extractCourtPhonesForDocument(
  docId: number,
  dbPath?: string,
): Promise<CourtPhoneExtractionOutcome> {
  if (!docId) return { success: false, error: '文书不存在' };
  const db = openDb(dbPath);
  let ocrText: string | null = null;
  try {
    const row = db
      .prepare('SELECT ocr_text FROM court_documents WHERE id = ?')
      .get(docId) as { ocr_text: string | null } | undefined;
    if (!row) return { success: false, error: '文书不存在' };
    ocrText = row.ocr_text;
  } finally {
    db.close();
  }
  if (!ocrText) return { success: false, error: '文书未 OCR 或不存在' };
  try {
    return await runCourtPhoneExtraction(docId, ocrText, dbPath);
  } catch (e) {
    return { success: false, error: e && (e as Error).message ? (e as Error).message : String(e) };
  }
}

/* --------------------------- 批量回填 --------------------------- */

export interface BackfillResult {
  hashed: number;
  classified: number;
  /** 规则修正后重算并改变的既有分类行数（人工改判行永不参与） */
  reclassified: number;
}

/**
 * 存量回填（可重入、**异步分片**）：
 *  1) 对尚无 content_hash 的文书计算 SHA-256（流式读，每 8 份让出一次事件循环）；
 *  2) 对尚无 archive_item 的文书跑一遍内置+学习分类。
 *
 * 为什么必须异步：法院扫描件常见 5–30MB，旧实现用同步 readSync 在一个 for 循环里
 * 把整库哈希完，老律师库（150 份）会冻结主进程事件循环 15–135 秒——期间设备轮询、
 * 托盘、通知与所有 IPC 全部排队，表现为"窗口出来了但点什么都没反应"。
 */
export async function backfillDocumentHashesAndClassification(
  dbPath?: string,
  opts: {
    yieldEvery?: number;
    onProgress?: (done: number, total: number) => void;
    /** 是否重算非人工行以吸收规则修正，默认 true */
    recomputeNonManual?: boolean;
  } = {},
): Promise<BackfillResult> {
  const yieldEvery = opts.yieldEvery ?? 8;
  const db = openDb(dbPath);
  let hashed = 0;
  let classified = 0;
  let reclassified = 0;
  try {
    // 1) 哈希。只扫 content_hash IS NULL 的行：文件不存在的行写入 '' 哨兵，
    //    下次不再进入候选（否则每次启动都重扫一遍死数据，永不收敛）。
    const pendingHash = db
      .prepare('SELECT id, file_path FROM court_documents WHERE content_hash IS NULL')
      .all() as { id: number; file_path: string | null }[];
    const updHash = db.prepare(
      'UPDATE court_documents SET content_hash = ? WHERE id = ?',
    );
    for (let i = 0; i < pendingHash.length; i += 1) {
      const row = pendingHash[i];
      const hash = row.file_path ? await sha256FileAsync(row.file_path) : null;
      updHash.run(hash ?? '', row.id);
      if (hash) hashed += 1;
      opts.onProgress?.(i + 1, pendingHash.length);
      // 定期让出事件循环，避免长时间独占主进程
      if ((i + 1) % yieldEvery === 0) await new Promise((r) => setImmediate(r));
    }

    // 2) 分类
    const rules = db.prepare('SELECT * FROM archive_rules').all() as ArchiveRuleRow[];
    const pendingClass = db
      .prepare(
        `SELECT id, document_name, file_path, case_id FROM court_documents
          WHERE archive_item IS NULL OR archive_item = ''`,
      )
      .all() as Pick<DocumentRow, 'id' | 'document_name' | 'file_path' | 'case_id'>[];

    const updClass = db.prepare(
      `UPDATE court_documents
         SET archive_item = ?, doc_type = ?, doc_title = COALESCE(NULLIF(doc_title,''), ?),
             classifier_src = ?
       WHERE id = ?`,
    );

    for (const doc of pendingClass) {
      const caseType = doc.case_id != null
        ? ((db.prepare('SELECT case_type FROM cases WHERE id = ?').get(doc.case_id) as
            | { case_type: string }
            | undefined)?.case_type ?? '*')
        : '*';
      const relativePath = doc.file_path ?? undefined;
      const result = classifyDocument(
        { filename: doc.document_name ?? '', relativePath, caseType: caseType === '*' ? undefined : caseType },
        rules,
      );
      if (result) {
        updClass.run(
          result.itemCode,
          result.docType,
          result.docTitle,
          result.source,
          doc.id,
        );
        classified += 1;
        if (result.docType === 'fee_notice' && doc.file_path) scheduleFeeExtraction(doc.id, doc.file_path, dbPath);
      }
    }

    if (opts.recomputeNonManual !== false) {
      const all = db
        .prepare(
          `SELECT id, document_name, file_path, case_id, archive_item, doc_type, classifier_src
             FROM court_documents
            WHERE classifier_src IS NULL OR classifier_src != 'manual'`
        ).all() as Pick<
          DocumentRow,
          'id' | 'document_name' | 'file_path' | 'case_id' | 'archive_item' | 'doc_type' | 'classifier_src'
        >[];
      const updRe = db.prepare(
        'UPDATE court_documents SET archive_item = ?, doc_type = ?, doc_title = ?, classifier_src = ? WHERE id = ?',
      );
      const clearRe = db.prepare(
        'UPDATE court_documents SET archive_item = NULL, doc_type = NULL, doc_title = NULL, classifier_src = NULL WHERE id = ?',
      );
      let touched = 0;
      for (const doc of all) {
        const caseType =
          doc.case_id != null
            ? ((db.prepare('SELECT case_type FROM cases WHERE id = ?').get(doc.case_id) as
                | { case_type?: string }
                | undefined)?.case_type ?? undefined)
            : undefined;
        const result = classifyDocument(
          {
            filename: doc.document_name ?? '',
            relativePath: doc.file_path ?? undefined,
            caseType: caseType && caseType !== 'unknown' ? caseType : undefined,
          },
          rules,
        );
        const nextItem = result?.itemCode ?? '';
        const nextType = result?.docType ?? '';
        const curItem = doc.archive_item ?? '';
        const curType = doc.doc_type ?? '';
        // 存量自愈：本功能上线前已判为 fee_notice 的行不会因「判词未变」被跳过补账——
        // 排队后由 worker 预检（已扫描/改判即返）保证每启动仅一次轻量 SELECT，收敛有哨兵。
        if (nextType === 'fee_notice' && doc.file_path) scheduleFeeExtraction(doc.id, doc.file_path, dbPath);
        if (nextItem !== curItem || nextType !== curType) {
          if (result) {
            updRe.run(result.itemCode, result.docType, result.docTitle, result.source, doc.id);
          } else {
            clearRe.run(doc.id);
          }
          reclassified += 1;
        }
        if (++touched % yieldEvery === 0) await new Promise((r) => setImmediate(r));
      }
    }

    return { hashed, classified, reclassified };
  } finally {
    db.close();
  }
}
