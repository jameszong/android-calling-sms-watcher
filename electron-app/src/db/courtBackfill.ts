/**
 * 卡⑨（2026-09-20 夜终裁 + 裁决 C-⑨，docs/开发任务书-⑨法院回填与界面修复.md
 * 裁决 A/B/C/D/E/F/G）：案件法院两级回填——「案号法院与案件法院双无」的存量案件，
 * **一级=案号代字精确匹配（确定性，优先）、二级=关联短信正文法院名（模糊，兜底）**，
 * 两级都只连既有 court 行（绝不造行），命中才写域三连。
 * 纯函数零 IO、零 electron、零网络；接线函数照 documentService.backfillSmsDocCaseNumbers
 * （卡⑧）形态模板：openDb/finally close + 单事务 + 逐案 try/catch + report。
 * 启动自愈链第 6 块调用（database.js runPostSchemaMigrations，第 5 块⑧归案之后
 * ——先归案再补法院，块序天然保证）。
 *
 * 口径（裁决逐字依据）：
 *  - A（scope=交集谓词）：主 case_number 行 court_id IS NULL **且**该案件在
 *    case_court 无任何 is_current=1 行。原「court_id IS NULL」单谓词所依赖的
 *    等价性断言（court_id 有值 ⇔ case_court 有 current 行）已被停手取证证伪，
 *    两条独立反向通路（任务书 §1.2 末条）：① 手动 setCaseCourt（caseDomain.ts
 *    :1475-1495，活 UI case:courtSet→CaseWorkspace「设置法院」对话框）只
 *    transfer+sync、零写 case_number；② 领域迁移（domainMigration.ts:474-495）
 *    legacy court_name→court+case_court current，不回填 case_number.court_id。
 *    交集谓词直接编码「真正无当前法院」，同时保护**手动 / legacy 迁移 / 代字
 *    派生**三类既有设置——transferCaseCourtOnDb 的翻转语义（:485-487 把旧
 *    current 置 0 再插新行）命中任何一类都会静默覆盖，必须挡在 scope。
 *    无主案号行或已有法院（任何形态）的案件不扫（不入 report，按设计不可见，
 *    ⑧ 同口径）。幂等：回填成功即写 court_id 出 scope ⇒ 二跑 updated=0。
 *  - B（C-⑨ 两级，代字级优先）：
 *    一级（案号代字，确定性，§1.3 时间差=本卡主体）：主案号串存值已归一，
 *    parseCaseNumberParts 直接解析 → parts.courtCode 非空 → 查
 *    Map<standard_code,id>（一次构建：`SELECT id, standard_code FROM court
 *    WHERE standard_code IS NOT NULL`）→ 命中（§1.3 不变量：重复代字已置 null +
 *    idx_court_standard_code 部分唯一索引 ⇒ 恒 ≤1，**无 ambiguous 分支**）→ 写，
 *    source='case-number'，**该案即完成，跳过二级**。背景：存量 court_id 写于
 *    ⑦ 法院库导入之前（当时 standard_code 基本全空→代字未命中），⑦ 裁决 L
 *    边界「存量 court_id 不回填」⇒ 用户库里大量「案号代字现在表里有、
 *    court_id 却是 NULL」的旧案件，一级就是补这批。
 *    二级（短信正文，模糊，兜底）：一级未命中（无代字/代字无匹配行）才走——
 *    该案件短信 = court_documents WHERE case_id=? AND sms_id IS NOT NULL 的
 *    DISTINCT sms_id → SELECT content FROM sms WHERE id=?；sms 行已删按空正文
 *    处理（undefined→''→零候选），不炸。**未命中不是终态**：二级仍用同一主案号
 *    串走一级入口判定后落空（代码即「不终态」实现，无独立分支），短信法院名
 *    照常补位。
 *  - C（抽取=宽松，宁多勿漏；**二级专用**）：extractCourtCandidates——「中文串 +
 *    法院类后缀」的最大候选串（后缀自右向左吞连续汉字，直到非汉字边界）；后缀表
 *    逐字取裁决 C。「【XX法院】」前缀形态天然适配：【】即非汉字边界，括内机构名
 *    整串抽出。抽取只产候选，**裁决权在 D 的严格解析**，候选不直接落库。
 *  - D（解析=严格，只连既有行；**二级专用**）：resolveKnownCourt——① court.name
 *    精确 ② court_alias.alias 精确 ③ 双向包含（candidate⊂name 或 name⊂
 *    candidate）且唯一命中；0 命中/多命中 → null。**绝不从短信新建 court 行**
 *    （法院库=审定种子+手动 court:save；自由文本造行=垃圾行风险）。name/alias
 *    两 Map 由接线层各一条 SELECT 一次构建（本函数每候选零 IO）。
 *  - E（判定=⑧ |S|==1 哲学；**二级口径**）：案件全部短信候选解析出的 distinct
 *    court 行集：恰 1 → 写；≥2 → ambiguous 跳过计数；0 → noSource 计数。
 *    unmatchedCandidates = 解析为 null 的候选计数（可观测面，§2-G）。一级命中的
 *    案件不进二级判定 ⇒ 不产 ambiguous/noSource/unmatched（report 后三字段
 *    = 二级口径）。
 *  - F（写=域三连，禁直写缓存；source 两级分判）：UPDATE case_number SET court_id
 *    （changes!==1 抛，逐案 catch 兜）→ transferCaseCourtOnDb(db, caseId,
 *    courtId, null, source) → syncLegacyCachesOnDb(db, caseId)。**一级
 *    source='case-number'**（与 ensureNumberRowOnDb :556-558 同值——§2-F 终裁
 *    点名的既有「代字派生」来源语义，同一事实同一标）；**二级 source=
 *    'sms-backfill'**。顺序必须 transfer 先于 sync（sync :428-432 读 transfer
 *    刚插的 current 行才写 court_name）。两函数按 §2-F 终裁以 export 复用
 *    （零行为变化；不建 wrapper、不改 link:accept :3458-3463）。**禁止
 *    UPDATE cases SET court_name=…**——court_name 是纯派生缓存，唯一写出处
 *    =syncLegacyCachesOnDb（caseService.ts:188-194；caseDomain.ts:446-451）。
 *  - G（report 七字段）：{ updated, updatedByCode, updatedBySms, casesScanned,
 *    ambiguous, noSource, unmatchedCandidates }——updatedByCode+updatedBySms
 *    =updated 的两级拆分；后三=二级口径。不得增删改。
 */
import { openDb } from './connection';
import { syncLegacyCachesOnDb, transferCaseCourtOnDb } from './caseDomain';
import { parseCaseNumberParts } from './caseNumber';

/** 裁决 C 后缀表（逐字钉任务书 §2-C；顺序即正则选择支顺序，无相互包含） */
const COURT_SUFFIXES = [
  '人民法院',
  '人民检察院',
  '仲裁委员会',
  '海事法院',
  '知识产权法院',
  '金融法院',
  '互联网法院',
  '军事法院',
] as const;

/** 汉字（BMP 基本区）——候选左界的边界判定用；【】、全半角标点、数字、字母均为边界 */
function isCjkChar(ch: string): boolean {
  return ch >= '一' && ch <= '鿿';
}

/**
 * 裁决 C 主函数（二级）：从自由文本宽松抽取法院名候选串。
 * 每个后缀命中处自后缀起点向左吞连续汉字，得「最大候选串」；
 * 按出现顺序去重保序。空/null/undefined → []。
 * 注：候选可能吞入前文（如「已由甲城人民法院」），宁多勿漏——
 * 由 resolveKnownCourt 的双向包含段消化。
 */
export function extractCourtCandidates(text: string | null | undefined): string[] {
  if (!text) return [];
  const re = new RegExp(COURT_SUFFIXES.join('|'), 'g');
  const out: string[] = [];
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    let i = m.index;
    while (i > 0 && isCjkChar(text[i - 1])) i--;
    const cand = text.slice(i, m.index + m[0].length);
    if (!seen.has(cand)) {
      seen.add(cand);
      out.push(cand);
    }
  }
  return out;
}

/**
 * 裁决 D 主函数（二级）：候选 → 既有 court 行 id（严格，只连既有行，绝不造行）。
 * 三段优先级：① name 精确 ② alias 精确 ③ 双向包含且唯一命中（仅对 name 集）。
 * 0 命中 / 多命中 → null。两 Map 由调用方一次构建（每候选零 IO）。
 */
export function resolveKnownCourt(
  candidate: string,
  nameToId: Map<string, number>,
  aliasToId: Map<string, number>,
): number | null {
  if (!candidate) return null;
  const byName = nameToId.get(candidate);
  if (byName !== undefined) return byName;
  const byAlias = aliasToId.get(candidate);
  if (byAlias !== undefined) return byAlias;
  let hit: number | null = null;
  for (const [name, id] of nameToId) {
    if (candidate.includes(name) || name.includes(candidate)) {
      if (hit !== null && hit !== id) return null; // 多命中 → null
      hit = id;
    }
  }
  return hit;
}

/**
 * C-⑨ 一级：主案号串的法院代字（如「云0111」）；无代字/不可解析 → ''。
 * 复用 parseCaseNumberParts.courtCode（= resolveCourtForNumber/领域迁移同一
 * 抽取出处）。**与二级不同**：候选来源=案号串（确定性结构化字段，非自由文本），
 * 无后缀闸、无「宁多勿漏」宽松档——解析不出就是没有，不猜。
 */
export function extractCodeCandidate(caseNumberStr: string | null | undefined): string {
  if (!caseNumberStr) return '';
  return parseCaseNumberParts(caseNumberStr).courtCode ?? '';
}

/**
 * C-⑨ 一级解析：代字 → court.id 精确匹配 standard_code。
 * 纯查 Map 零 IO；§1.3 不变量（重复代字在种子入库时已置 NULL=一个 code 键至多
 * 对应一行 + 部分唯一索引 idx_court_standard_code 兜底）⇒ **恒 ≤1 命中，
 * 无 ambiguous 分支**。未命中 → null（调用方落二级，不终态）。
 */
export function resolveCourtByCode(code: string, codeToId: Map<string, number>): number | null {
  if (!code) return null;
  return codeToId.get(code) ?? null;
}

/** backfillCaseCourtsFromSms 报告（§2-G 七字段，不得增删改） */
export interface CaseCourtBackfillReport {
  updated: number;
  updatedByCode: number;
  updatedBySms: number;
  casesScanned: number;
  ambiguous: number;
  noSource: number;
  unmatchedCandidates: number;
}

/**
 * 存量「案号法院与案件法院双无」案件两级回填法院（卡⑨裁决 A/B/E/F + C-⑨）。
 * 启动自愈链第 6 块调用（database.js runPostSchemaMigrations，⑧ 第 5 块之后）。
 *
 * 逐案（单事务内，一案一 try/catch，脏案跳过不炸整体）：
 *  1. 一级：主案号串代字 → standard_code 精确（§1.3 不变量恒 ≤1）→ 命中即域三连
 *     写（source='case-number'），该案完成、跳过二级；
 *  2. 二级：DISTINCT sms_id 短信正文 → 裁决 C 抽取 → 裁决 D 解析 → distinct
 *     court 行集（裁决 E）：恰 1 → 域三连写（source='sms-backfill'）；
 *     ≥2 ambiguous；0 noSource；
 *  3. report 七字段（§2-G）。
 *
 * 幂等：回填成功行 court_id 出 scope（二跑 updated=0，两级同）；只改库行、
 * 不碰文件、无 DELETE；scope 外案件（无主案号行/已有任一形态法院）不扫不可见。
 */
export function backfillCaseCourtsFromSms(dbPath?: string): CaseCourtBackfillReport {
  const db = openDb(dbPath);
  try {
    const run = db.transaction((): CaseCourtBackfillReport => {
      const scope = db
        .prepare(
          `SELECT c.id AS case_id, n.id AS number_id, n.case_number AS case_number
             FROM cases c
             JOIN case_number n ON n.case_id = c.id AND n.is_primary = 1
            WHERE n.court_id IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM case_court cc
                 WHERE cc.case_id = c.id AND cc.is_current = 1
              )
            ORDER BY c.id ASC`,
        )
        .all() as Array<{ case_id: number; number_id: number; case_number: string }>;
      // 实现约束：三 Map 各一条 SELECT 一次构建，每候选零 IO。
      const nameToId = new Map<string, number>();
      for (const r of db.prepare('SELECT id, name FROM court ORDER BY id ASC').all() as Array<{
        id: number;
        name: string;
      }>) {
        nameToId.set(r.name, r.id);
      }
      const aliasToId = new Map<string, number>();
      for (const r of db.prepare('SELECT id, alias, court_id FROM court_alias ORDER BY id ASC').all() as Array<{
        id: number;
        alias: string;
        court_id: number;
      }>) {
        // 同别名指向多行属脏主数据：保留 id 最小行（确定性），后写不覆
        if (!aliasToId.has(r.alias)) aliasToId.set(r.alias, r.court_id);
      }
      // C-⑨ 一级 Map：同 caseDomain.resolveCourtForNumber :499 谓词口径
      const codeToId = new Map<string, number>();
      for (const r of db
        .prepare('SELECT id, standard_code FROM court WHERE standard_code IS NOT NULL ORDER BY id ASC')
        .all() as Array<{ id: number; standard_code: string }>) {
        codeToId.set(r.standard_code, r.id);
      }
      const out: CaseCourtBackfillReport = {
        updated: 0,
        updatedByCode: 0,
        updatedBySms: 0,
        casesScanned: 0,
        ambiguous: 0,
        noSource: 0,
        unmatchedCandidates: 0,
      };
      const docSmsIds = db.prepare(
        'SELECT DISTINCT sms_id FROM court_documents WHERE case_id = ? AND sms_id IS NOT NULL ORDER BY sms_id ASC',
      );
      const smsBody = db.prepare('SELECT content FROM sms WHERE id = ?');
      const setCourtId = db.prepare('UPDATE case_number SET court_id = ? WHERE id = ?');
      const writeTriple = (caseId: number, numberId: number, courtId: number, source: string): void => {
        // 裁决 F 域三连（顺序：UPDATE → transfer → sync，不得调换：
        // sync :428-432 读 transfer 刚插的 current 行才写 court_name）
        const info = setCourtId.run(courtId, numberId);
        if (info.changes !== 1) {
          throw new Error(`case_number#${numberId} court_id 更新行数=${info.changes}（应恰 1）`);
        }
        transferCaseCourtOnDb(db, caseId, courtId, null, source);
        syncLegacyCachesOnDb(db, caseId);
      };
      for (const c of scope) {
        out.casesScanned += 1;
        try {
          // —— C-⑨ 一级（案号代字，确定性，优先）——
          const courtIdByCode = resolveCourtByCode(extractCodeCandidate(c.case_number), codeToId);
          if (courtIdByCode !== null) {
            writeTriple(c.case_id, c.number_id, courtIdByCode, 'case-number');
            out.updated += 1;
            out.updatedByCode += 1;
            continue;
          }
          // —— 二级（短信正文法院名，模糊，兜底）——
          // 显式序依赖：二级仅在一级落空后执行；两级各自成对三连写，
          // **不引入共享中间结构**（James 记账裁决）。一级未命中=无代字或
          // 代字无匹配行，**不是终态**——二级照常补位（scope 内案件的串
          // 完全可能带代字但库无此行，正是兜底对象）。
          const resolved = new Set<number>();
          for (const row of docSmsIds.all(c.case_id) as Array<{ sms_id: number }>) {
            const sms = smsBody.get(row.sms_id) as { content: string | null } | undefined;
            // sms 行已删 → undefined → 空正文（裁决 B「按空正文处理，不炸」）
            for (const cand of extractCourtCandidates(sms?.content)) {
              const id = resolveKnownCourt(cand, nameToId, aliasToId);
              if (id === null) out.unmatchedCandidates += 1;
              else resolved.add(id);
            }
          }
          if (resolved.size === 0) {
            out.noSource += 1;
            continue;
          }
          if (resolved.size > 1) {
            out.ambiguous += 1;
            continue;
          }
          writeTriple(c.case_id, c.number_id, [...resolved][0], 'sms-backfill');
          out.updated += 1;
          out.updatedBySms += 1;
        } catch (e) {
          // 单案异常跳过不炸整体（⑧ 同策略）：该案行保持原状，下轮启动再自愈
          console.warn(
            `[DB] 法院回填：案件 #${c.case_id} 跳过:`,
            e instanceof Error ? e.message : e,
          );
        }
      }
      return out;
    });
    return run();
  } finally {
    db.close();
  }
}
