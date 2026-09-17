/**
 * T18/M1 grep 守卫（红线 3 / 验收）：13 张新域表名只允许出现在
 * "initDb DDL 三处"——src/database.js、src/db/schema.ts、src/db/domainMigration.ts
 * （加测试目录）。任何 UI 组件 / IPC 注册 / 其他服务摸到新表 = 有人提前接线，CI 红。
 *
 * 检测的是 SQL 用法（FROM/INTO/UPDATE/JOIN/TABLE/INDEX ON <表名>），
 * 不误伤注释里的名字提及。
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
];
/** 白名单 = 卡片说的"initDb DDL 三处"（database.js 接线 + schema.ts DDL + domainMigration.ts 迁移体） */
const WHITELIST = new Set([
  path.join('database.js'),
  path.join('db', 'schema.ts'),
  path.join('db', 'domainMigration.ts'),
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

/**
 * 表名的 SQL 引用形态：关键字后紧跟裸表名（含 CREATE TABLE IF NOT EXISTS 前缀差异）。
 * **关键字只认大写**（本仓 SQL 全部大写关键字是既有纪律）：
 * 大小写不敏感会把英文注释 "from court electronic service links" 之类
 * 散文误判成 SQL 引用（实测 courtPdfDownloader.js 中招）。
 */
function sqlUseRegex(table: string): RegExp {
  const kw = '(?:FROM|INTO|UPDATE|JOIN|TABLE)';
  return new RegExp(
    `\\b${kw}\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?${table}\\b|\\bINDEX\\b[^;()\\n]*?\\bON\\s+${table}\\s*\\(`,
  );
}

describe('新表名 grep 守卫', () => {
  it('src/ 下 SQL 级引用只出现在白名单文件', () => {
    const offenders: string[] = [];
    for (const file of walk(SRC_ROOT)) {
      const rel = path.relative(SRC_ROOT, file);
      if (WHITELIST.has(rel)) continue;
      const text = fs.readFileSync(file, 'utf8');
      for (const t of TABLES) {
        const re = sqlUseRegex(t);
        if (re.test(text)) offenders.push(`${rel}: ${t}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('守卫自身有效（自测：能抓到伪造的越界引用）', () => {
    // 若下面任一模式不再被 sqlUseRegex 命中，说明守卫退化成了摆设
    expect(sqlUseRegex('party').test('SELECT * FROM party WHERE id=1')).toBe(true);
    expect(sqlUseRegex('court').test('INSERT INTO court (name) VALUES (?)')).toBe(true);
    expect(sqlUseRegex('merge_log').test('UPDATE merge_log SET reverted_at=NULL')).toBe(true);
    expect(sqlUseRegex('party_membership').test('DELETE FROM party_membership')).toBe(true);
    expect(
      sqlUseRegex('case_court').test('CREATE UNIQUE INDEX x ON case_court(case_id) WHERE is_current=1'),
    ).toBe(true);
    // 不误伤：注释性提及 / 同前缀词（case_numbers 列名、courts 复数）
    expect(sqlUseRegex('case_number').test('// case_number 是旧列')).toBe(false);
    expect(sqlUseRegex('court').test('const courts = []')).toBe(false);
  });
});
