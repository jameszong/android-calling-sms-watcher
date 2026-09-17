/**
 * T18/M1 §6.1 副本升级验收兜底工具（卡片允许的可复用生成器）。
 *
 * 默认不写盘（skipIf），CI/本地 `npx vitest run` 只验证生成器本身可用；
 * 需要一份"旧形状 + 样例行"库文件做 §6.1 对照/演示时：
 *
 *   APM_WRITE_LEGACY_FIXTURE=D:\tmp\legacy-pre-m1.db npx vitest run test/db/legacyFixtureWrite.test.ts
 *
 * 生成后可直接喂给升级链复演（验收脚本步骤 1/3）：
 *   用该文件替换副本库 → npm start → 查新表；再 npm start → 应全零增量。
 * 真实用户旧库永远是第一选择，本工具仅兜底。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { createLegacyDb, seedDemoLegacyRows } from './legacyFixture';
import { applyDomainSchema, migrateCasesToDomain } from '../../src/db/domainMigration';

describe('legacyFixture 生成器', () => {
  it('内存内自检：旧形状可建、样例可种、升级链可跑通（不落盘）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-m1-fixture-'));
    const file = path.join(dir, 'android_monitor.db');
    try {
      const db = createLegacyDb(file);
      seedDemoLegacyRows(db);
      const n = (db.prepare('SELECT COUNT(*) AS c FROM cases').get() as { c: number }).c;
      expect(n).toBe(4);
      const ddl = String(
        (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='cases'").get() as {
          sql: string;
        }).sql,
      );
      expect(/UNIQUE/i.test(ddl)).toBe(true); // 交付前必须是旧形状（重建发生在目标机）
      db.close();
      // 复演一遍升级链，保证交付的 fixture 真能被 M1 代码接住
      const db2 = new Database(file);
      applyDomainSchema(db2);
      db2.close();
      const s = migrateCasesToDomain(file);
      expect(s.casesScanned).toBe(4);
      expect(s.failed).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!process.env.APM_WRITE_LEGACY_FIXTURE)(
    '按环境变量输出旧形状 .db 文件（§6.1 兜底源）',
    () => {
      const out = String(process.env.APM_WRITE_LEGACY_FIXTURE);
      const dir = path.dirname(out);
      fs.mkdirSync(dir, { recursive: true });
      if (fs.existsSync(out)) fs.rmSync(out);
      const db = createLegacyDb(out);
      seedDemoLegacyRows(db);
      db.close();
      console.log(`[fixture] 旧形状库已写入 ${out}（cases 4 行 / 文书 2 / 开庭 1）`);
      expect(fs.statSync(out).size).toBeGreaterThan(0);
    },
  );
});
