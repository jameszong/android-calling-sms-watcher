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
import { upsertCaseOnDb } from './caseService';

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
        `SELECT * FROM court_documents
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
    const recomputed = recomputeNonManualDocs(db);
    return { deleted: true, recomputedDocs: recomputed };
  } finally {
    db.close();
  }
}

/**
 * 重算所有非人工改判的文书分类（classifier_src IN ('builtin','learned') 或空）。
 * 人工改判行永不触碰，保持 manual > learned > builtin 的优先级契约。
 */
function recomputeNonManualDocs(db: DB): number {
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
    }
  }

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

  // 3) 哈希不在这里算！法院扫描件常见 5–30MB，同步读会卡住主进程事件循环
  //（设备轮询、通知、其它 IPC 均排队）。由 scheduleDocumentHash() 写后异步补算。
  return out;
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
