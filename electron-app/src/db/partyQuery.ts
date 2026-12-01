/**
 * 当事人查询：原告证件号后 4 位（2026-12-01 法院签收回执 v2 / A2；任务书 §3.3）。
 *
 * 用途：法院 `checkSdryxx` 手机号后 4 位核验失败/无手机号时，用原告证照号码
 * 后 4 位走 `jylx='zjhm'` 官方兜底。**只返回 4 位，绝不向上游交出完整证件号。**
 *
 * 两条来源（顺序即优先级）：
 *  1. 案号路径：normalizeCaseNumber → `case_number` 域表 ∪ `cases.case_number`
 *     → `party_membership.side='plaintiff' AND exit_status IS NULL`
 *     → 终态 party（`merged_into` 一跳）→ `COALESCE(NULLIF(TRIM(normalized_id_number),''),
 *     NULLIF(TRIM(id_number),''))` → `idLast4`；`side_index` 升序取首，多原告不自动试其余。
 *  2. 断链兜底：短信正文（smsId）或调用方直传文本，对「有活跃 plaintiff 身份
 *     （`exit_status IS NULL`，与案号路径同口径）且证件号非空」的终态 party 做
 *     `sourceText.includes(party.name)` 完全匹配；
 *     **恰好唯一命中**才用；多命中/无命中 → null。**禁止**「全库唯一持证原告」自动兜底。
 *
 * 纪律：本文件是 party/party_membership/case_number 读 SQL 的合法出处
 * （test/db/domainGrepGuard.test.ts 白名单）；sms 正文读取复用
 * courtReceiptService.getSmsContentById（不在本文件再写第二条 sms SQL）。
 * 零网络；连接约定同 courtReceiptService（短连接、用完即关）。
 */
import { openDb } from './connection';
import { normalizeCaseNumber } from './caseNumber';
import { idLast4 } from './partyContact';
import { getSmsContentById } from './courtReceiptService';

export interface PlaintiffIdQueryInput {
  /** 案号（可含全角/半角括号、空白；内部 normalizeCaseNumber） */
  caseNumber?: string | null;
  /** 短信 id：用于取正文做原告抬头唯一匹配 */
  smsId?: number | null;
  /** 调用方直传正文（批量粘贴文本等）；优先于 smsId 查询 */
  sourceText?: string | null;
}

/** 案号路径：side_index 最小的活跃原告 → 终态 party 的证件号原串 */
function findCaseNumberPlaintiffId(
  db: ReturnType<typeof openDb>,
  normalizedCaseNumber: string,
): string | null | undefined {
  const row = db
    .prepare(
      `SELECT COALESCE(NULLIF(TRIM(t.normalized_id_number), ''),
                      NULLIF(TRIM(t.id_number), '')) AS id_number
         FROM party_membership m
         JOIN party p ON p.id = m.party_id
         LEFT JOIN party t ON t.id = COALESCE(p.merged_into, p.id)
        WHERE m.case_id IN (
                SELECT case_id FROM case_number WHERE case_number = ?
                UNION
                SELECT id FROM cases WHERE case_number = ?
              )
          AND m.side = 'plaintiff'
          AND m.exit_status IS NULL
        ORDER BY (m.side_index IS NULL), m.side_index ASC, m.id ASC
        LIMIT 1`,
    )
    .get(normalizedCaseNumber, normalizedCaseNumber) as
    | { id_number: string | null }
    | undefined;
  return row ? (row.id_number ?? null) : undefined;
}

interface PlaintiffNameRow {
  terminal_id: number;
  name: string;
  id_number: string | null;
}

/** 断链兜底候选：有**活跃** plaintiff 身份且证件号非空的终态 party（去重） */
function listPlaintiffsWithId(db: ReturnType<typeof openDb>): PlaintiffNameRow[] {
  return db
    .prepare(
      `SELECT DISTINCT COALESCE(p.merged_into, p.id) AS terminal_id,
              t.name AS name,
              COALESCE(NULLIF(TRIM(t.normalized_id_number), ''),
                       NULLIF(TRIM(t.id_number), '')) AS id_number
         FROM party_membership m
         JOIN party p ON p.id = m.party_id
         JOIN party t ON t.id = COALESCE(p.merged_into, p.id)
        WHERE m.side = 'plaintiff'
          AND m.exit_status IS NULL
          AND COALESCE(NULLIF(TRIM(t.normalized_id_number), ''),
                       NULLIF(TRIM(t.id_number), '')) IS NOT NULL`,
    )
    .all() as PlaintiffNameRow[];
}

/**
 * 查原告证件号后 4 位。任何输入缺失/查询落空/歧义 → null（不抛、绝不猜）。
 * 函数不返回完整证件号；日志侧也不得打印本函数输入之外的敏感值。
 */
export function findPlaintiffIdLast4(
  input?: PlaintiffIdQueryInput | null,
  dbPath?: string,
): string | null {
  const db = openDb(dbPath);
  try {
    // 1) 案号路径：命中任一原告即以其为准（side_index 最小者；不自动试其余）
    const normalized = normalizeCaseNumber(input?.caseNumber ?? null);
    if (normalized) {
      const idNumber = findCaseNumberPlaintiffId(db, normalized);
      if (idNumber !== undefined) return idLast4(idNumber);
    }

    // 2) 断链兜底：正文唯一完全包含原告姓名
    let sourceText = typeof input?.sourceText === 'string' ? input.sourceText.trim() : '';
    if (!sourceText && input?.smsId !== null && input?.smsId !== undefined) {
      sourceText = (getSmsContentById(input.smsId, dbPath) ?? '').trim();
    }
    if (!sourceText) return null;

    const matched = new Map<number, PlaintiffNameRow>();
    for (const row of listPlaintiffsWithId(db)) {
      if (!row.name) continue;
      if (!sourceText.includes(row.name)) continue;
      matched.set(row.terminal_id, row);
    }
    if (matched.size !== 1) return null;
    const [only] = [...matched.values()];
    return idLast4(only.id_number);
  } finally {
    db.close();
  }
}