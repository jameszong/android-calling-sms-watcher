/**
 * 案件实体服务（2026-09 新增）。
 *
 * 案件以"案号"为业务主键。短信 / 法院文书 / 开庭均通过案号串到同一案件，
 * 时间线按发生时间正序聚合三源。所有函数默认操作 userData 下的生产库，
 * 测试可传入 dbPath 指向临时库。
 */
import path from 'node:path';
import { openDb, type DB } from './connection';
import { sanitizePathSegment } from '../pathUtil';
import type {
  CaseRow,
  CaseStage,
  CaseStatus,
  CaseType,
  CaseListOptions,
  TimelineEvent,
} from './types';

/**
 * 从案号汉字推断案件类型与审理阶段。
 * - 类型优先级：破产 > 刑事 > 行政 > 执行 > 民事（"行"须在"民"前判定）；
 * - "执保"是民事财产保全，不归执行；"执"（执/执恢/执异等）才是执行；
 * - 阶段：执保=preservation，执=enforcement，终=二审，再=再审，初=一审。
 */
export function inferCaseTypeAndStage(caseNumber: string): {
  case_type: CaseType;
  stage: CaseStage;
} {
  const n = (caseNumber || '').replace(/\s/g, '');
  if (!n) return { case_type: 'unknown', stage: 'unknown' };

  const isPreservation = n.includes('执保');
  const isEnforcementChar = !isPreservation && n.includes('执');

  let caseType: CaseType;
  if (n.includes('破')) caseType = 'bankruptcy';
  else if (n.includes('刑')) caseType = 'criminal';
  else if (n.includes('行')) caseType = 'administrative';
  else if (isEnforcementChar) caseType = 'enforcement';
  // "执保"是民事案件的财产保全（案号常写作"粤0605执保88号"，不含"民"字）
  else if (n.includes('民') || isPreservation) caseType = 'civil';
  else caseType = 'unknown';

  let stage: CaseStage;
  if (isPreservation) stage = 'preservation';
  else if (isEnforcementChar) stage = 'enforcement';
  else if (n.includes('终')) stage = 'second_trial';
  else if (n.includes('再')) stage = 'retrial';
  else if (n.includes('初')) stage = 'first_trial';
  else stage = caseType === 'unknown' ? 'unknown' : 'other';

  return { case_type: caseType, stage };
}

/**
 * 案号规范化（全仓唯一入口）。
 *
 * 不规范化会导致同一真实案件分裂为多条 cases（全/半角括号、内部空格差异），
 * 并使 `WHERE case_number = ?` 精确匹配的文书/开庭静默漏出案件与卷宗。
 *
 * 规则：去首尾空白 → 内部空白全删 → 半角 () 转全角（） → 若能从串中抽取
 * 标准案号子串则用抽取结果（AI/用户粘贴的长串也能归一）。
 */
export function normalizeCaseNumber(raw: string | null | undefined): string {
  if (!raw) return '';
  let s = String(raw).trim().replace(/\s+/g, '').replace(/\(/g, '（').replace(/\)/g, '）');
  const m = CASE_NUMBER_EXTRACT.exec(s);
  if (m) s = m[0];
  return s;
}

/** 标准案号子串（与 courtPdfDownloader.js 的 CASE_NUMBER_REGEX 保持同一口径） */
const CASE_NUMBER_EXTRACT =
  /（\d{4}）[京津沪渝蒙晋冀辽吉黑苏浙皖闽赣鲁豫鄂湘粤桂琼川黔云滇藏陕甘宁青新]\d{4}[民行刑执][初终申再撤赔恢保异]{0,2}\d+号/;

/** 东八区偏移（毫秒） */
const CST_OFFSET_MS = 8 * 60 * 60 * 1000;

/**
 * 把库里混用的两种时间串归一为 epoch 毫秒与东八区展示串。
 *
 * 背景：court_documents.download_time / sms.time 是 `new Date().toISOString()`
 * （UTC，含 T 与 Z），而 court_hearings.hearing_time 是**中国本地** naive 串
 * （`YYYY-MM-DD HH:mm:ss`，无时区标记）。两者直接字典序比较会错 8 小时，
 * 且 `' '`(0x20) < `'T'`(0x54) 会让开庭被排到当天所有事件之前。
 */
export function toEpochMs(at: string | null | undefined): number | null {
  if (!at) return null;
  const s = String(at).trim();
  if (!s) return null;
  // 带时区标记（Z 或 +hh:mm）→ 交给 Date 解析
  if (/Z$/i.test(s) || /[+-]\d{2}:?\d{2}$/.test(s)) {
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : t;
  }
  // naive 串：按东八区墙上时间解释
  const norm = s.replace('T', ' ').slice(0, 19);
  // 允许有/无秒：aiPdf.ts 的提示词要求模型输出 YYYY-MM-DD HH:mm，
  // 而 date-only（仅日期）也必须按东八区零点解释，不能落到 Date.parse 用本机时区。
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(norm);
  if (!m) {
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : t;
  }
  const [, y, mo, d, hh = '0', mm = '0', ss = '0'] = m;
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(hh), Number(mm), Number(ss)) - CST_OFFSET_MS;
}

/** epoch 毫秒 → 东八区 `YYYY-MM-DD HH:mm:ss`（UI 直接展示，不再二次换算） */
export function fromEpochMsCst(ms: number | null): string {
  if (ms == null) return '';
  const d = new Date(ms + CST_OFFSET_MS);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

/** 从 settings 取下载目录（惰性，缺失 electron 时安全回退） */
function getDownloadDir(db: DB): string {
  try {
    const row = db
      .prepare("SELECT value FROM settings WHERE key = 'court_download_dir'")
      .get() as { value?: string } | undefined;
    if (row?.value) return row.value;
  } catch {
    // settings 表在测试库可能不存在
  }
  return '';
}

/**
 * 按案号 upsert 案件（不存在则建，含类型/阶段推断与默认文件夹）。
 * extras 仅在新建时作为初始覆盖；案号本身以入参为准。
 */
export function upsertCaseFromCaseNumber(
  caseNumber: string,
  extras: Partial<CaseRow> = {},
  dbPath?: string,
): CaseRow {
  const db = openDb(dbPath);
  try {
    return upsertCaseOnDb(db, caseNumber, extras);
  } finally {
    db.close();
  }
}

/**
 * 已持有连接时的内部版本：迁移循环复用一个连接，
 * 避免每个案号开/关一次连接（N+1）。
 */
export function upsertCaseOnDb(db: DB, caseNumber: string, extras: Partial<CaseRow> = {}): CaseRow {
  const num = normalizeCaseNumber(caseNumber);
  if (!num) throw new Error('caseNumber 不能为空');

  const existing = db
      .prepare('SELECT * FROM cases WHERE case_number = ?')
      .get(num) as CaseRow | undefined;

    if (existing) {
      // 已存在：仅在类型仍为 unknown 时用最新推断补全，不覆盖人工值
      if (existing.case_type === 'unknown' || existing.stage === 'unknown') {
        const inf = inferCaseTypeAndStage(num);
        db.prepare(
          `UPDATE cases
             SET case_type = CASE WHEN case_type = 'unknown' THEN ? ELSE case_type END,
                 stage = CASE WHEN stage = 'unknown' THEN ? ELSE stage END,
                 updated_at = datetime('now')
           WHERE id = ?`,
        ).run(inf.case_type, inf.stage, existing.id);
        return db.prepare('SELECT * FROM cases WHERE id = ?').get(existing.id) as CaseRow;
      }
      return existing;
    }

    const inf = inferCaseTypeAndStage(num);
    const folder = getDownloadDir(db);
    const row: Omit<CaseRow, 'id'> = {
      case_number: num,
      court_name: extras.court_name ?? null,
      case_type: extras.case_type && extras.case_type !== 'unknown' ? extras.case_type : inf.case_type,
      stage: extras.stage && extras.stage !== 'unknown' ? extras.stage : inf.stage,
      title: extras.title ?? null,
      parties_json: extras.parties_json ?? '[]',
      status: extras.status ?? 'active',
      folder_path: extras.folder_path ?? (folder ? path.join(folder, sanitizePathSegment(num)) : null),
      next_hearing_at: extras.next_hearing_at ?? null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      closed_at: extras.closed_at ?? null,
    };

    const info = db
      .prepare(
        `INSERT INTO cases
          (case_number, court_name, case_type, stage, title, parties_json, status,
           folder_path, next_hearing_at, created_at, updated_at, closed_at)
         VALUES
          (@case_number, @court_name, @case_type, @stage, @title, @parties_json, @status,
           @folder_path, @next_hearing_at, @created_at, @updated_at, @closed_at)`,
      )
      .run(row as Record<string, unknown>);
    return db.prepare('SELECT * FROM cases WHERE id = ?').get(info.lastInsertRowid) as CaseRow;
}

export function getCaseByNumber(caseNumber: string, dbPath?: string): CaseRow | null {
  const num = normalizeCaseNumber(caseNumber);
  if (!num) return null;
  const db = openDb(dbPath);
  try {
    return (db.prepare('SELECT * FROM cases WHERE case_number = ?').get(num) as CaseRow | undefined) ?? null;
  } finally {
    db.close();
  }
}

export function listCases(
  opts: CaseListOptions = {},
  dbPath?: string,
): { rows: CaseRow[]; total: number } {
  const { status = '', limit = 200, offset = 0, keyword = '' } = opts;
  const db = openDb(dbPath);
  try {
    const where: string[] = [];
    const params: unknown[] = [];
    if (status) {
      where.push('status = ?');
      params.push(status);
    }
    if (keyword) {
      where.push('(case_number LIKE ? OR IFNULL(title,\'\') LIKE ? OR IFNULL(court_name,\'\') LIKE ?)');
      const like = `%${keyword}%`;
      params.push(like, like, like);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const total = (
      db.prepare(`SELECT COUNT(*) AS c FROM cases ${whereSql}`).get(...params) as { c: number }
    ).c;
    const rows = db
      .prepare(
        `SELECT * FROM cases ${whereSql}
         ORDER BY CASE WHEN IFNULL(next_hearing_at, '') = '' THEN 1 ELSE 0 END ASC,
                  next_hearing_at ASC,
                  updated_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as CaseRow[];
    return { rows, total };
  } finally {
    db.close();
  }
}

const UPDATABLE_FIELDS = [
  'court_name',
  'case_type',
  'stage',
  'title',
  'parties_json',
  'status',
  'folder_path',
  'next_hearing_at',
] as const;

export function updateCase(id: number, patch: Partial<CaseRow>, dbPath?: string): void {
  const keys = (Object.keys(patch) as (keyof CaseRow)[]).filter(
    (k) => (UPDATABLE_FIELDS as readonly string[]).includes(k),
  );
  if (keys.length === 0) return;
  const setSql = keys.map((k) => `${k} = ?`).join(', ');
  const values = keys.map((k) => (patch[k] ?? null) as unknown);

  const db = openDb(dbPath);
  try {
    db.prepare(
      `UPDATE cases SET ${setSql}, updated_at = datetime('now') WHERE id = ?`,
    ).run(...values, id);
  } finally {
    db.close();
  }
}

export function closeCase(id: number, dbPath?: string): void {
  const status: CaseStatus = 'closed';
  const db = openDb(dbPath);
  try {
    db.prepare(
      `UPDATE cases SET status = ?, closed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
    ).run(status, id);
  } finally {
    db.close();
  }
}

export function reopenCase(id: number, dbPath?: string): void {
  const status: CaseStatus = 'active';
  const db = openDb(dbPath);
  try {
    db.prepare(
      `UPDATE cases SET status = ?, closed_at = NULL, updated_at = datetime('now') WHERE id = ?`,
    ).run(status, id);
  } finally {
    db.close();
  }
}

/**
 * 回填案件的“下次开庭”时间（取该案号未来开庭的最早一条）。
 *
 * court_hearings.hearing_time 是东八区 naive 串，不能用 SQL 的 datetime('now')
 *（UTC）直接比较，因此取出候选后在 JS 里用 toEpochMs 判定“未过期”。
 * 在新增/修改/删除开庭后调用，以及迁移时全量刷一次。
 */
export function refreshCaseNextHearing(caseNumber: string, dbPath?: string): void {
  const db = openDb(dbPath);
  try {
    refreshCaseNextHearingWithDb(db, caseNumber);
  } finally {
    db.close();
  }
}

/** 已持有连接时的内部版本（避免迁移里 N+1 开关连接） */
export function refreshCaseNextHearingWithDb(db: DB, caseNumber: string): void {
  const num = normalizeCaseNumber(caseNumber);
  if (!num) return;
  const row = db
    .prepare('SELECT id FROM cases WHERE case_number = ?')
    .get(num) as { id: number } | undefined;
  if (!row) return;
  const hearings = db
    .prepare('SELECT hearing_time FROM court_hearings WHERE case_number = ?')
    .all(num) as { hearing_time: string | null }[];
  const now = Date.now();
  let bestMs: number | null = null;
  let bestRaw = '';
  for (const h of hearings) {
    const ms = toEpochMs(h.hearing_time);
    if (ms == null || ms < now) continue;
    if (bestMs == null || ms < bestMs) {
      bestMs = ms;
      bestRaw = fromEpochMsCst(ms);
    }
  }
  // 只有真的变了才更新：否则每次启动迁移都会把全表 updated_at 刷成 now，
  // 既造成写放大，又抹平列表「最近更新」的排序信号。
  db.prepare(
    `UPDATE cases
        SET next_hearing_at = ?, updated_at = datetime('now')
      WHERE id = ? AND IFNULL(next_hearing_at, '') <> IFNULL(?, '')`,
  ).run(bestRaw || null, row.id, bestRaw || null);
}

interface SmsRow {
  id: number;
  time: string | null;
  content: string | null;
}
interface HearingRow {
  id: number;
  court_name: string;
  hearing_time: string;
  hearing_location: string | null;
}
interface DocRow {
  id: number;
  document_name: string | null;
  doc_title: string | null;
  download_time: string | null;
  sms_id: number | null;
}

/**
 * 案件时间线：聚合 开庭(hearing) / 文书(document) / 短信(sms) 三源，按时间正序。
 * - hearings：按案号精确匹配；
 * - documents：按案号匹配，或其 sms_id 命中案号短信；
 * - sms：正文包含案号（LIKE），或被本案文书引用。
 * 时间缺失的事件排到末尾。
 */
export function getCaseTimeline(caseNumber: string, dbPath?: string): TimelineEvent[] {
  const num = normalizeCaseNumber(caseNumber);
  if (!num) return [];
  const db = openDb(dbPath);
  const events: TimelineEvent[] = [];
  try {
    // 1) 开庭
    const hearings = db
      .prepare('SELECT id, court_name, hearing_time, hearing_location FROM court_hearings WHERE case_number = ?')
      .all(num) as HearingRow[];
    for (const h of hearings) {
      events.push({
        kind: 'hearing',
        at: h.hearing_time,
        title: `开庭：${h.court_name}`,
        refId: h.id,
        meta: { location: h.hearing_location ?? '' },
      });
    }
    // 2) 文书
    const docs = db
      .prepare(
        `SELECT id, document_name, doc_title, download_time, sms_id
           FROM court_documents
          WHERE case_number = ?
          ORDER BY id ASC`,
      )
      .all(num) as DocRow[];
    const linkedSmsIds = new Set<number>();
    for (const d of docs) {
      if (d.sms_id != null) linkedSmsIds.add(d.sms_id);
      events.push({
        kind: 'document',
        at: d.download_time ?? '',
        title: `文书：${d.doc_title || d.document_name || '未命名文书'}`,
        refId: d.id,
      });
    }

    // 3) 短信：正文含案号，或被本案文书引用
    const like = `%${num}%`;
    let smsRows: SmsRow[] = [];
    if (linkedSmsIds.size > 0) {
      const placeholders = [...linkedSmsIds].map(() => '?').join(',');
      smsRows = db
        .prepare(
          `SELECT id, time, content FROM sms
            WHERE content LIKE ? OR id IN (${placeholders})
            ORDER BY id ASC`,
        )
        .all(like, ...linkedSmsIds) as SmsRow[];
    } else {
      smsRows = db
        .prepare('SELECT id, time, content FROM sms WHERE content LIKE ? ORDER BY id ASC')
        .all(like) as SmsRow[];
    }
    for (const s of smsRows) {
      events.push({
        kind: 'sms',
        at: s.time ?? '',
        title: '短信',
        refId: s.id,
        meta: { snippet: (s.content ?? '').slice(0, 80) },
      });
    }

    // 正序：统一换算为 epoch 毫秒再排（三源时间格式不一致，字典序不可靠）；
    // 无时间的排末尾，同时把东八区展示串写入 atLocal 供 UI 直接渲染。
    const withMs = events.map((e) => ({ e, ms: toEpochMs(e.at) }));
    withMs.sort((a, b) => {
      if (a.ms == null && b.ms == null) return a.e.refId - b.e.refId;
      if (a.ms == null) return 1;
      if (b.ms == null) return -1;
      return a.ms - b.ms;
    });
    return withMs.map(({ e, ms }) => (ms == null ? e : { ...e, at: fromEpochMsCst(ms) }));
  } finally {
    db.close();
  }
}

/**
 * 存量迁移：为所有带案号但无案件的 court_documents 建/关联案件，
 * 并把 court_documents.case_id 回填。可重入。
 */
export function migrateDocumentsToCases(dbPath?: string): {
  casesCreated: number;
  docsLinked: number;
  normalized: number;
  mergedCases: number;
} {
  const db = openDb(dbPath);
  let casesCreated = 0;
  let docsLinked = 0;
  let normalized = 0;
  let mergedCases = 0;
  try {
    // 全部写操作包在一个事务里：案号归一 → 分裂案件合并（含 DELETE）→
    // 建案关联 → 下次开庭回填。任一步失败即整体回滚，不留半迁移损坏状态。
    const runAll = db.transaction(() => {
    // 0) 先把存量案号归一（历史上全/半角括号与内部空格会裂成多条案件）。
    //    幂等：已等于规范值的行不会进入候选。
    const docNums = db
      .prepare(
        `SELECT DISTINCT case_number FROM court_documents
          WHERE case_number IS NOT NULL AND case_number != ''`,
      )
      .all() as { case_number: string }[];
    const updNum = db.prepare('UPDATE court_documents SET case_number = ? WHERE case_number = ?');
    for (const r of docNums) {
      const canon = normalizeCaseNumber(r.case_number);
      if (canon && canon !== r.case_number) {
        updNum.run(canon, r.case_number);
        normalized += 1;
      }
    }

    // 0b) 开庭表存量归一：时间线/下次开庭都按案号精确匹配，
    //     历史半角开庭不归一会永远漏。
    const hearingNums = db
      .prepare(
        `SELECT DISTINCT case_number FROM court_hearings
          WHERE case_number IS NOT NULL AND case_number != ''`,
      )
      .all() as { case_number: string }[];
    const updHNum = db.prepare('UPDATE court_hearings SET case_number = ? WHERE case_number = ?');
    for (const r of hearingNums) {
      const canon = normalizeCaseNumber(r.case_number);
      if (canon && canon !== r.case_number) {
        updHNum.run(canon, r.case_number);
        normalized += 1;
      }
    }

    // 1) 分裂案件合并。**必须在事务里**：否则中途失败会留下
    //    “案件行已删、文书 case_id 指向已删行”的不可恢复损坏状态。
    //    存活行选取：优先保留人工填过信息最多的一条（而非简单取最小 id），
    //    否则会把用户后填的法院/案由/当事人静默丢掉；信急相同才取小 id。
    const casesAll = db
      .prepare('SELECT * FROM cases ORDER BY id ASC')
      .all() as CaseRow[];
    const byCanonical = new Map<string, CaseRow[]>();
    for (const c of casesAll) {
      const key = normalizeCaseNumber(c.case_number) || c.case_number;
      const arr = byCanonical.get(key) ?? [];
      arr.push(c);
      byCanonical.set(key, arr);
    }
    for (const [key, group] of byCanonical) {
      if (group.length <= 1) continue;
      const score = (c: CaseRow) =>
        (c.court_name ? 2 : 0) +
        (c.title ? 2 : 0) +
        (c.parties_json && c.parties_json !== '[]' && c.parties_json !== '' ? 3 : 0) +
        (c.next_hearing_at ? 1 : 0) +
        (c.folder_path ? 1 : 0) +
        (c.status === 'active' ? 1 : 0);
      const ordered = [...group].sort((a, b) => score(b) - score(a) || a.id - b.id);
      const survivor = ordered[0];
      const dropped = ordered.slice(1);
      // 字段合并：存活行为主，空缺位用被删行里第一个非空值补上
      // 注意用「非空非空串」判定，不能用 ?? ：UI 清空字段写的是 ''，
      // 若只兜 null/undefined，存活行的 '' 会压掉被删行里真实的人工数据。
      const firstNonEmpty = (vals: (string | null | undefined)[]) =>
        vals.find((v) => v !== null && v !== undefined && v !== '') ?? null;
      const pick = (sel: (c: CaseRow) => string | null | undefined) =>
        firstNonEmpty([sel(survivor), ...dropped.map(sel)]);
      const dropIds = dropped.map((c) => c.id);
      const placeholders = dropIds.map(() => '?').join(',');

      db.prepare(
        `UPDATE cases SET
            case_number = ?, court_name = ?, title = ?, parties_json = ?,
            next_hearing_at = ?, folder_path = ?, case_type = ?, stage = ?,
            status = ?, updated_at = datetime('now')
          WHERE id = ?`,
      ).run(
        key,
        pick((c) => c.court_name),
        pick((c) => c.title),
        pick((c) => c.parties_json) ?? '[]',
        pick((c) => c.next_hearing_at),
        pick((c) => c.folder_path),
        survivor.case_type ?? 'unknown',
        survivor.stage ?? 'unknown',
        survivor.status,
        survivor.id,
      );
      db.prepare(
        `UPDATE court_documents SET case_id = ?, case_number = ?
          WHERE case_id IN (${placeholders})`,
      ).run(survivor.id, key, ...dropIds);
      // 开庭表只存案号串：按被删案件的原案号逐个改挂（不能归一后统一改，
      // 否则会误改到其他案件的旧写法）
      for (const d of dropped) {
        db.prepare('UPDATE court_hearings SET case_number = ? WHERE case_number = ?').run(key, d.case_number);
      }
      db.prepare(`UPDATE court_hearings SET case_number = ? WHERE case_number = ?`).run(key, survivor.case_number);
      db.prepare(`DELETE FROM cases WHERE id IN (${placeholders})`).run(...dropIds);
      mergedCases += dropIds.length;
    }

    // 2) 建案 + 关联（全程复用同一个连接）
    const rows = db
      .prepare(
        `SELECT DISTINCT case_number FROM court_documents
          WHERE case_number IS NOT NULL AND case_number != ''`,
      )
      .all() as { case_number: string }[];

    for (const { case_number: raw } of rows) {
      const num = normalizeCaseNumber(raw);
      if (!num) continue;
      let caseRow = db.prepare('SELECT * FROM cases WHERE case_number = ?').get(num) as
        | CaseRow
        | undefined;
      if (!caseRow) {
        caseRow = upsertCaseOnDb(db, num, {});
        casesCreated += 1;
      }
      const info = db
        .prepare(
          'UPDATE court_documents SET case_id = ? WHERE case_number = ? AND (case_id IS NULL OR case_id != ?)',
        )
        .run(caseRow.id, num, caseRow.id);
      docsLinked += info.changes;
    }

    // 3) 全量刷一次“下次开庭”
    for (const { case_number: raw } of rows) {
      const num = normalizeCaseNumber(raw);
      if (num) refreshCaseNextHearingWithDb(db, num);
    }

    });
    runAll();

    return { casesCreated, docsLinked, normalized, mergedCases };
  } finally {
    db.close();
  }
}
