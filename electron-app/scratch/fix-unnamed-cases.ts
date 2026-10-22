/**
 * 一次性修复：为所有"未命名案件"自动生成案件名。
 *
 * 用法：npx tsx scratch/fix-unnamed-cases.ts [--dry-run]
 */

import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

const DB_PATH = path.join(os.homedir(), 'AppData', 'Roaming', 'Android Phone Monitor', 'android_monitor.db');
const dryRun = process.argv.includes('--dry-run');

async function main() {
  if (!fs.existsSync(DB_PATH)) {
    console.error(`❌ 数据库不存在: ${DB_PATH}`);
    process.exit(1);
  }

  // 动态导入
  const Database = (await import('better-sqlite3-multiple-ciphers')).default;
  const db = new Database(DB_PATH);

  // 初始化 settingsService（需要 getSetting 从 DB 读）
  const { initSettingsService, loadVisionApiConfig } = await import('../src/settingsService');
  initSettingsService({
    getSetting: (key: string, defaultValue: string) => {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
      return row?.value ?? defaultValue;
    },
    getAllSettings: () => {
      const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>;
      const result: Record<string, string> = {};
      for (const r of rows) result[r.key] = r.value;
      return result;
    },
    userDataDir: () => path.dirname(DB_PATH),
    setSetting: (key: string, value: string) => {
      db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
    },
  });

  const { extractPartiesFromDocument } = await import('../src/partyExtractor');
  const { generateCaseName } = await import('../src/caseNaming');

  // AI 模块（可选，未配 key 时跳过 AI 提取）
  let pdfPageToBase64: ((p: string, d?: number) => Promise<string>) | null = null;
  let requestVisionJson: ((b: string, c: any, p: string) => Promise<Record<string, string>>) | null = null;
  let aiConfig: { apiUrl: string; apiKey: string; model: string } | null = null;

  try {
    const aiPdf = await import('../src/aiPdf');
    pdfPageToBase64 = aiPdf.pdfPageToBase64;
    requestVisionJson = aiPdf.requestVisionJson;
    aiConfig = loadVisionApiConfig();
  } catch (e) {
    console.log('⚠️  AI 模块加载失败，仅用正则:', (e as Error).message);
  }

  const hasAi = Boolean(aiConfig?.apiKey);

  // 1. 查找未命名案件
  const unnamedCases = db.prepare(`
    SELECT id, title, cause FROM cases
    WHERE title IS NULL OR title = '未命名案件' OR title = ''
  `).all() as Array<{ id: number; title: string | null; cause: string | null }>;

  console.log(`📋 找到 ${unnamedCases.length} 个未命名案件\n`);

  if (unnamedCases.length === 0) {
    console.log('✅ 无需修复');
    db.close();
    return;
  }

  console.log(`🤖 AI 配置: ${hasAi ? `已配置 (${aiConfig!.model})` : '未配置（仅用正则）'}`);
  console.log(`📝 模式: ${dryRun ? 'DRY RUN（不修改）' : 'LIVE（将修改数据库）'}\n`);

  // 不含当事人信息的文书类型（文件名关键词黑名单）
  const SKIP_DOC_KEYWORDS = [
    '交费通知', '缴费通知', '诉讼费用', '收费通知',
    '送达地址', '地址确认', '领款账号', '账号确认',
    '传票', '送达回证',
  ];

  // 含当事人信息的文书类型（优先级高→低）
  const PRIORITY_DOC_KEYWORDS = [
    '起诉状', '起诉状', '申请书',
    '判决书', '裁定书', '调解书', '决定书',
    '受理通知', '应诉通知',
    '执行裁定', '执行通知',
  ];

  let renamed = 0;
  let skipped = 0;

  for (const caseRow of unnamedCases) {
    console.log(`--- 案件 #${caseRow.id} ---`);

    // 2. 查找关联文书
    const docs = db.prepare(`
      SELECT id, document_name, file_path, doc_title
      FROM court_documents
      WHERE case_id = ? AND file_path IS NOT NULL
      ORDER BY download_time DESC
      LIMIT 10
    `).all(caseRow.id) as Array<{ id: number; document_name: string | null; file_path: string; doc_title: string | null }>;

    if (docs.length === 0) {
      console.log(`  ⚠️  无关联文书，跳过`);
      skipped++;
      continue;
    }

    console.log(`  📄 ${docs.length} 份文书`);

    // 3. 过滤 + 排序：跳过不含当事人的文书，优先用起诉状/判决书
    const relevantDocs = docs.filter(d => {
      const name = (d.doc_title || d.document_name || '');
      return !SKIP_DOC_KEYWORDS.some(kw => name.includes(kw));
    }).sort((a, b) => {
      const nameA = a.doc_title || a.document_name || '';
      const nameB = b.doc_title || b.document_name || '';
      const prioA = PRIORITY_DOC_KEYWORDS.findIndex(kw => nameA.includes(kw));
      const prioB = PRIORITY_DOC_KEYWORDS.findIndex(kw => nameB.includes(kw));
      const scoreA = prioA === -1 ? 999 : prioA;
      const scoreB = prioB === -1 ? 999 : prioB;
      return scoreA - scoreB;
    });

    if (relevantDocs.length === 0) {
      console.log(`  ⚠️  全部文书均为非当事人类（缴费/送达等），跳过`);
      skipped++;
      continue;
    }

    console.log(`  📋 ${relevantDocs.length} 份相关文书（优先: ${relevantDocs[0].doc_title || relevantDocs[0].document_name}）`);

    // 4. 先从文件名正则提取（按优先级遍历）
    let plaintiff: string | null = null;
    let defendant: string | null = null;

    for (const doc of relevantDocs) {
      const name = doc.doc_title || doc.document_name || '';
      if (!name) continue;
      const extracted = extractPartiesFromDocument('', name);
      if (extracted.plaintiff || extracted.defendant) {
        plaintiff = extracted.plaintiff;
        defendant = extracted.defendant;
        console.log(`  ✅ 正则提取: 原告=${plaintiff}, 被告=${defendant} (来自: ${name})`);
        break;
      }
    }

    // 5. 正则失败 → 尝试 AI 从 PDF 图片提取（按优先级遍历相关文书）
    if (!plaintiff && !defendant && hasAi && pdfPageToBase64 && requestVisionJson) {
      console.log(`  🤖 正则未命中，尝试 AI...`);

      for (const doc of relevantDocs) {
        if (!doc.file_path.endsWith('.pdf')) continue;
        if (!fs.existsSync(doc.file_path)) continue;

        try {
          const base64 = await pdfPageToBase64(doc.file_path, 150);
          const prompt = `你是一个法院文书当事人信息提取助手。请从这张图片中精确提取原告和被告信息，以严格的JSON格式返回。

返回格式（不要添加markdown代码块标记，只返回纯JSON）：
{"plaintiff":"原告姓名","defendant":"被告姓名"}

字段提取规则：
- plaintiff: 原告（或申请人、上诉人）的姓名或名称
- defendant: 被告（或被申请人、被上诉人）的姓名或名称
- 如果图片中有多个原告或被告，只提取第一个
- 如果某个字段在图片中找不到，该字段值设为null`;

          const data = await requestVisionJson(base64, aiConfig!, prompt);
          const p = typeof data.plaintiff === 'string' ? data.plaintiff.trim() || null : null;
          const d = typeof data.defendant === 'string' ? data.defendant.trim() || null : null;

          if (p || d) {
            plaintiff = p;
            defendant = d;
            console.log(`  ✅ AI 提取: 原告=${plaintiff}, 被告=${defendant} (来自: ${path.basename(doc.file_path)})`);
            break;
          } else {
            console.log(`  ⚠️  AI 返回空 (${path.basename(doc.file_path)})`);
          }
        } catch (e) {
          console.log(`  ⚠️  AI 失败 (${path.basename(doc.file_path)}): ${(e as Error).message}`);
        }
      }
    }

    // 6. 生成案件名
    if (!plaintiff && !defendant) {
      console.log(`  ❌ 无法提取原被告，跳过`);
      skipped++;
      continue;
    }

    const newName = generateCaseName(plaintiff, defendant, caseRow.cause);
    if (!newName) {
      console.log(`  ❌ 信息不足无法生成案件名（原告=${plaintiff}, 被告=${defendant}），跳过`);
      skipped++;
      continue;
    }

    console.log(`  📝 新名称: ${newName}`);

    // 7. 更新数据库
    if (dryRun) {
      console.log(`  [DRY RUN] 不执行 UPDATE`);
    } else {
      db.prepare(`UPDATE cases SET title = ?, updated_at = datetime('now') WHERE id = ?`).run(newName, caseRow.id);
      console.log(`  ✅ 已更新`);
    }
    renamed++;
    console.log('');
  }

  // 8. 汇总
  console.log('\n========== 汇总 ==========');
  console.log(`总计: ${unnamedCases.length} 个未命名案件`);
  console.log(`重命名: ${renamed}`);
  console.log(`跳过: ${skipped}`);

  db.close();
}

main().catch((e) => {
  console.error('❌ 脚本错误:', e);
  process.exit(1);
});
