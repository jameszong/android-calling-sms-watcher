/**
 * T18/M1 grep 守卫（红线 3 / 验收）：新表名只允许出现在白名单文件——
 * src/database.js、src/db/schema.ts、src/db/domainMigration.ts，
 * 加 M2（五切片①a）的读写服务 src/db/caseDomain.ts（3→4）。
 * M4（五切片②a）：todo 物化表并入表名清单 13→14（任务书 M4 §3.6）；
 * todo/link_suggestion 的读写唯一出处仍是 caseDomain.ts（任务书 §5.1 校准：
 * todoService.ts 撤销，白名单不扩，保持 4 处）。
 * 卡⑨（2026-09-20 夜终裁，任务书 §4-4 正式预裁）：法院回填 src/db/courtBackfill.ts
 * 并入白名单（4→5）= 域表 SQL 的合法第五出处；其写面仅 case_number.court_id
 * 一列，case_court/cases.court_name 仍经 caseDomain export 的
 * transferCaseCourtOnDb/syncLegacyCachesOnDb 复用（§2-F，不另写第二套）。
 * 任何 UI 组件 / IPC 注册 / 其他服务摸到新表 = 有人提前接线，CI 红。
 *
 * 检测 SQL 用法（FROM/INTO/UPDATE/JOIN/TABLE/INDEX ON <表名>）。
 * **关键字大小写不敏感**（T18 评审 P2-4：旧实现只认大写，小写 `from court` 绕过守卫），
 * 散文误伤的代价转移到「先剥注释再匹配」：`/* … *\/` 块与 `//` 行注释整体剥除，
 * 剥注释用的 `[^:'"]` 前置守卫保证 `https://…` 这类串内 URL 不被当行注释截断。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SRC_ROOT = path.resolve(__dirname, '../../src');
const TABLES = [
  'party',
  'party_alias',
  'party_membership',
  'agent_representation',
  'contact',
  'party_contacts',
  'case_number',
  'court',
  'court_alias',
  'case_court',
  'link_suggestion',
  'merge_log',
  'related_case',
  // M4（五切片②a）：todo 物化表并入（13→14）；读写唯一出处仍是 caseDomain.ts
  'todo',
  // ⑩c-1（2026-09-21 设计 §5.3 态 2）：court_numbers 并入（14→15）；
  // 读写唯一出处仍是 caseDomain.ts + DDL 出处 schema.ts/domainMigration.ts——白名单不扩。
  'court_numbers',
  // 2026-12-01 法院签收回执卡：court_receipts 并入（15→16）；
  // DDL 出处 schema.ts（DOMAIN_CREATE_STATEMENTS），读写唯一出处
  // db/courtReceiptService.ts（白名单新增一处）。
  'court_receipts',
];
/** 白名单 = DDL 三处 + M2 起案件域读写服务（第四出处）+ 卡⑨ 法院回填（第五出处，§4-4 预裁） */
const WHITELIST = new Set([
  path.join('database.js'),
  path.join('db', 'schema.ts'),
  path.join('db', 'domainMigration.ts'),
  path.join('db', 'caseDomain.ts'),
  // 卡⑨（2026-09-20）：scope 交集谓词/两 Map 构建/UPDATE case_number.court_id
  // 均需域表 SQL；case_court/court_name 写面复用 caseDomain export 三连（不单设第二套）。
  path.join('db', 'courtBackfill.ts'),
  // D12-3：documentService 在文书入库时检查 party_membership 判断案件是否已识别当事人（每案只识别一次的幂等守卫）
  path.join('db', 'documentService.ts'),
  // D14-4B（2026-10-21 派单规格书 §1，预裁）：法院电话 CRUD 服务是 court_numbers
  // **手动读写**的合法第六出处（list/add/update/delete 四通道）。
  // 边界：D14-3 的自动提取写路径仍归 documentService→caseDomain.bindCourtNumber，
  // 本文件不接管提取口径；IPC 注册点（main.js）仍是薄转发，不摸表。
  path.join('db', 'courtPhoneService.ts'),
  // 2026-12-01 法院签收回执卡：court_receipts 的 SQL 唯一出口（get/upsert/mark/查找 sms）。
  // 编排层 courtReceipt.ts 不写 SQL；main.js 仍零逻辑薄转发。
  path.join('db', 'courtReceiptService.ts'),
  // 2026-12-01 法院签收回执 v2 / A2：原告证件号后 4 位查询（案号双路 + 短信抬头唯一兜底）。
  // 只读 party/party_membership/case_number/cases；sms 正文复用 courtReceiptService。
  path.join('db', 'partyQuery.ts'),
]);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(p));
    else if (/\.(ts|js|vue)$/.test(ent.name)) out.push(p);
  }
  return out;
}

/** 剥除块注释与行注释（// 前置字符非 : 与引号，避免误伤 URL/串内容） */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
}

/**
 * 表名的 SQL 引用形态：关键字后紧跟裸表名（含 CREATE TABLE IF NOT EXISTS 前缀差异），
 * 大小写不敏感（防 `from party` 小写绕过）；调用方须先过 stripComments。
 */
function sqlUseRegex(table: string): RegExp {
  const kw = '(?:FROM|INTO|UPDATE|JOIN|TABLE)';
  return new RegExp(
    `\\b${kw}\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${table}\\b|\\bINDEX\\b[^;()\\n]*?\\bON\\s+${table}\\s*\\(`,
    'i',
  );
}

/** 组合判定：剥注释后是否含该表的 SQL 级引用 */
function refsTable(raw: string, table: string): boolean {
  return sqlUseRegex(table).test(stripComments(raw));
}

describe('新表名 grep 守卫', () => {
  it('src/ 下 SQL 级引用只出现在白名单文件', () => {
    const offenders: string[] = [];
    for (const file of walk(SRC_ROOT)) {
      const rel = path.relative(SRC_ROOT, file);
      if (WHITELIST.has(rel)) continue;
      const text = fs.readFileSync(file, 'utf8');
      for (const t of TABLES) {
        if (refsTable(text, t)) offenders.push(`${rel}: ${t}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('守卫自身有效（自测：能抓到伪造的越界引用）', () => {
    // 若下面任一模式不再被命中，说明守卫退化成了摆设
    expect(refsTable('SELECT * FROM party WHERE id=1', 'party')).toBe(true);
    expect(refsTable('INSERT INTO court (name) VALUES (?)', 'court')).toBe(true);
    expect(refsTable('UPDATE merge_log SET reverted_at=NULL', 'merge_log')).toBe(true);
    expect(refsTable('DELETE FROM party_membership', 'party_membership')).toBe(true);
    expect(
      refsTable('CREATE UNIQUE INDEX x ON case_court(case_id) WHERE is_current=1', 'case_court'),
    ).toBe(true);
    // P2-4 回归：小写关键字绕过路径必须被抓
    expect(refsTable('select id from party where id=1', 'party')).toBe(true);
    expect(refsTable('update case_number set is_primary=0', 'case_number')).toBe(true);
    // M4 回归：todo 表 SQL 级引用必须被抓（表名并入守卫清单）
    expect(refsTable("SELECT todo_key FROM todo WHERE status='open'", 'todo')).toBe(true);
    // 不误伤：注释性提及（含英文散文小写 from court…）/ 同前缀词（courts 复数）
    expect(refsTable('// case_number 是旧列', 'case_number')).toBe(false);
    expect(refsTable('const courts = []', 'court')).toBe(false);
    // 实测过的散文注释（旧实现靠「只认大写」躲开，现靠剥注释躲开）
    expect(
      refsTable('/**\n * Downloads PDF documents from court electronic service links\n */', 'court'),
    ).toBe(false);
  });
});
