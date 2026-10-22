/**
 * D14-4B：法院电话 CRUD 服务。
 *
 * 单一出处：court_numbers 表的**手动**读写（列表 / 手工增改删）。
 * D14-3 的自动提取写路径仍走 documentService → caseDomain.bindCourtNumber
 * （那是「提取绑定」，带 verified=1 人工保护语义，本模块不与之争夺口径）。
 * 前端（D14-5/6）经 IPC court:listPhones / addPhone / updatePhone / deletePhone 消费。
 *
 * 口径与纪律：
 *  - 归一唯一出处 db/partyContact.normalizePhoneNumber（本模块零清洗逻辑，禁抄第二套）；
 *  - 去重靠表约束 UNIQUE(court_id, normalized_number) + `INSERT OR IGNORE`，
 *    `changes === 0` 即「同法院下该号已存在」，回 { success:false, error }；
 *  - 失败一律走信封（不抛），前端可直接展示；唯一例外见 listCourtPhones 注释；
 *  - created_at 写**东八区 naive 串**（caseService.fromEpochMsCst，与 caseDomain 的
 *    nowCst 同口径）：时间轴（D14-4）用 toEpochMs 把 naive 串解释为东八区墙上时间，
 *    若这里写 `datetime('now')`（UTC naive）会整体偏 8 小时，排序与展示都错；
 *  - 连接形态沿 openDb 短连接（每次操作新开、用完即关，WAL），与 caseDomain 一致；
 *  - 表读写 SQL 出处：本文件是 domainGrepGuard 白名单第六处（D14-4B 预裁）。
 */
import { openDb, type DB } from './connection';
import { normalizePhoneNumber } from './partyContact';
import { fromEpochMsCst } from './caseService';
import { matchByNumber } from '../callAudio/courtPhoneMatcher';
import type { CourtNumberRow } from './types';

/** created_at 时间口径（东八区 naive，与 caseDomain.nowCst 逐字同形） */
const nowCst = (): string => fromEpochMsCst(Date.now());

/**
 * D15-3：反向匹配的时间窗（用户裁决「只匹配近 3 天，不要兜底」）。
 * 时间基准是**通话开始时刻** `call_start_ms`（与录音列表排序同一列），不是行创建时间。
 */
const REVERSE_MATCH_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
const REVERSE_MATCH_WINDOW_DAYS = 3;

/**
 * `court_numbers` 行形状的显式列清单（**不用 `SELECT *`**）：
 *  - ipcGuards 的「每表 SELECT * 出处白名单」不因本模块扩张（新读出口不必再登记）；
 *  - 列集与 db/types.CourtNumberRow 一一对应，D14-1 五扩展列由幂等 ALTER 保证存在。
 */
const COURT_NUMBER_COLUMNS =
  'id, court_id, normalized_number, created_at, department, source_doc_id, confidence, verified, note';

/** 新增电话入参（形状单一出处＝本接口，types.d.ts 以 import type 转发） */
export interface CourtPhoneAddInput {
  courtId: number;
  phoneNumber: string;
  department?: string | null;
  sourceDocId?: number | null;
  confidence?: number | null;
  note?: string | null;
}

/** 更新电话入参：只有出现的键才进 SET（undefined = 不改） */
export interface CourtPhoneUpdateInput {
  department?: string | null;
  confidence?: number | null;
  verified?: boolean | number;
  note?: string | null;
}

/** 增删改统一信封（list 例外：返回行数组） */
export interface CourtPhoneWriteResult {
  success: boolean;
  /** 仅 add 成功时返回新行 id */
  id?: number;
  error?: string;
}

function isPositiveInt(v: unknown): boolean {
  const n = Number(v);
  return Number.isInteger(n) && n > 0;
}

/**
 * 列出法院的所有电话。
 *
 * @param courtId 法院 ID（正整数）
 * @returns 电话列表，排序 verified DESC, confidence DESC, created_at DESC
 *          （已核实的在上，其次置信度高，再按新到旧）
 *
 * 注意：本函数返回数组（无信封），非法 courtId 只能抛；IPC handler 侧先把
 * `Number(courtId) || 0` 归一，故前端收到的是 rejection 而非静默空列表
 * ——「参数错」与「法院没有电话」必须可区分。
 */
export function listCourtPhones(courtId: number): CourtNumberRow[] {
  if (!isPositiveInt(courtId)) {
    throw new Error('courtId 必须是正整数');
  }
  const db = openDb();
  try {
    return db
      .prepare(
        `SELECT ${COURT_NUMBER_COLUMNS}
           FROM court_numbers
          WHERE court_id = ?
          ORDER BY verified DESC, confidence DESC, created_at DESC`,
      )
      .all(Number(courtId)) as CourtNumberRow[];
  } finally {
    db.close();
  }
}

/**
 * 添加法院电话（手动）。
 *
 * @returns 成功 { success:true, id }；失败 { success:false, error }，
 *          error ∈ { courtId 必须是正整数, phoneNumber 不能为空, 电话号码格式无效,
 *                    法院不存在, 该号码已存在 }
 *
 * 默认值：department/sourceDocId/note = NULL（手动行无来源文书），confidence = 1.0
 * （D14-1 口径：手动添加最高置信），verified = 0（待人工核实）。
 */
export function addCourtPhone(input: CourtPhoneAddInput | undefined): CourtPhoneWriteResult {
  const {
    courtId,
    phoneNumber,
    department = null,
    sourceDocId = null,
    confidence = 1.0,
    note = null,
  } = input ?? ({} as CourtPhoneAddInput);

  if (!isPositiveInt(courtId)) return { success: false, error: 'courtId 必须是正整数' };
  if (typeof phoneNumber !== 'string' || !phoneNumber.trim()) {
    return { success: false, error: 'phoneNumber 不能为空' };
  }

  const normalized = normalizePhoneNumber(phoneNumber);
  if (!normalized) return { success: false, error: '电话号码格式无效' };

  const db = openDb();
  let newPhoneId: number;
  try {
    if (!courtExists(db, Number(courtId))) return { success: false, error: '法院不存在' };

    // INSERT OR IGNORE 只挡 UNIQUE 冲突；FK 违规同样会被 OR IGNORE 吞掉，
    // 故 court 行存在性必须先显式查询（见上）。
    const result = db
      .prepare(
        `INSERT OR IGNORE INTO court_numbers
           (court_id, normalized_number, department, source_doc_id, confidence, verified, note, created_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(Number(courtId), normalized, department, sourceDocId, confidence, note, nowCst());

    if (result.changes === 0) return { success: false, error: '该号码已存在' };
    newPhoneId = Number(result.lastInsertRowid);
  } finally {
    db.close();
  }

  // D15-3 反向匹配：新加的法院电话 ⇒ 回头匹配**近 3 天**的通话录音（用户裁决：
  // 只匹配近 3 天，不做兜底全库扫描）。刻意 fire-and-forget：
  //  - 本函数是 IPC 写口，匹配含 SQL 扫描 + 批间让出，await 会拖住「添加成功」的反馈；
  //  - 匹配失败（库忙/域表未就位）**不回滚电话**——号码已经加对了，匹配只是锦上添花，
  //    下一次批量匹配（callAudio:matchCourtPhones）会再看到它，不丢结果。
  // 放在 try/finally 之外：此刻短连接已关闭，否则并发开第二连接写同一库会撞 SQLITE_BUSY。
  // includePhoneId 不可省：手动行 verified=0/source_doc_id=NULL，不显式纳入则本轮空转
  // （见 caseDomain.listCourtNumberMatchSources 的 JSDoc）。
  void matchByNumber({
    includePhoneId: newPhoneId,
    sinceMs: Date.now() - REVERSE_MATCH_WINDOW_MS,
  }).catch((e: unknown) => {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[DB] 法院电话反向匹配失败（近 ${REVERSE_MATCH_WINDOW_DAYS} 天）：${msg}`);
  });

  return { success: true, id: newPhoneId };
}

/**
 * 更新法院电话（只改传入的字段）。
 *
 * 可改：department / confidence / verified / note。
 * **不改号码本身**：normalized_number 是主键语义的一半（UNIQUE(court_id, number)），
 * 改号请删后重加——那会自然重置去重与时间戳，避免「悄悄改号」导致的重复行。
 *
 * @returns 成功 { success:true }；失败 { success:false, error }，
 *          error ∈ { phoneId 必须是正整数, 无更新字段, 电话不存在 }
 */
export function updateCourtPhone(
  phoneId: number,
  updates: CourtPhoneUpdateInput | undefined,
): CourtPhoneWriteResult {
  if (!isPositiveInt(phoneId)) return { success: false, error: 'phoneId 必须是正整数' };

  const u = updates ?? {};
  const fields: string[] = [];
  const values: unknown[] = [];

  if (u.department !== undefined) {
    fields.push('department = ?');
    values.push(u.department);
  }
  if (u.confidence !== undefined) {
    fields.push('confidence = ?');
    values.push(u.confidence);
  }
  if (u.verified !== undefined) {
    fields.push('verified = ?');
    values.push(u.verified ? 1 : 0);
  }
  if (u.note !== undefined) {
    fields.push('note = ?');
    values.push(u.note);
  }

  if (fields.length === 0) return { success: false, error: '无更新字段' };

  values.push(Number(phoneId));

  const db = openDb();
  try {
    const result = db
      .prepare(`UPDATE court_numbers SET ${fields.join(', ')} WHERE id = ?`)
      .run(...values);
    // 注意：SQLite 对「值未变」的 UPDATE 仍计 changes（按匹配行数），故 0 只可能是行不存在。
    if (result.changes === 0) return { success: false, error: '电话不存在' };
    return { success: true };
  } finally {
    db.close();
  }
}

/**
 * deleteCourtPhone 的「行不存在」信号：必须在事务内抛出才能**回滚**已执行的解引用
 * UPDATE——失败信封不得留下任何写入（better-sqlite3 的事务在函数正常返回时即提交，
 * 返回 `{ success:false }` 不会回滚）。
 */
class PhoneNotFound extends Error {}

/**
 * 删除法院电话。
 *
 * 硬删除：court_numbers 是绑定关系式数据，无软删语义；时间轴上的
 * 「发现法院电话」事件（D14-4 从本表派生）随之消失，属预期。
 *
 * 孤儿引用清理（D15-1 评审 P1-1）：`call_recordings.court_phone_id` 指向本行的
 * 录音同步置 NULL。该列**没有** FK（DDL 顺序约束：call_recordings 建表在
 * initDb:377，court_numbers 在 initDb:618，详见 schema.ts 该列注释），
 * 所以清理必须由本函数负责——删号不删录音（录音本身是证据），只解除关联。
 * 两条语句同一事务：不能出现「号没了、录音还指着已不存在的 id」的中间态。
 *
 * @returns 成功 { success:true }；失败 { success:false, error }
 */
export function deleteCourtPhone(phoneId: number): CourtPhoneWriteResult {
  if (!isPositiveInt(phoneId)) return { success: false, error: 'phoneId 必须是正整数' };

  const db = openDb();
  try {
    const run = db.transaction((): CourtPhoneWriteResult => {
      // 先解引用再删行：即使将来给该列补上 FK（RESTRICT），顺序也同样成立。
      db.prepare('UPDATE call_recordings SET court_phone_id = NULL WHERE court_phone_id = ?').run(
        Number(phoneId),
      );
      const result = db.prepare('DELETE FROM court_numbers WHERE id = ?').run(Number(phoneId));
      if (result.changes === 0) throw new PhoneNotFound('电话不存在');
      return { success: true };
    });
    return run();
  } catch (e) {
    if (e instanceof PhoneNotFound) return { success: false, error: '电话不存在' };
    throw e;
  } finally {
    db.close();
  }
}

/** court 行存在性（add 专用；与 caseDomain.courtRowGuard 同谓词） */
function courtExists(db: DB, courtId: number): boolean {
  return !!db.prepare('SELECT 1 AS x FROM court WHERE id = ?').get(courtId);
}
