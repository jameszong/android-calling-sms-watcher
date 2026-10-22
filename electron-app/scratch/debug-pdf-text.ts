/**
 * 调试：查看提取的文本内容，定位 CJK 提取问题
 */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

const DB_PATH = path.join(os.homedir(), 'AppData', 'Roaming', 'Android Phone Monitor', 'android_monitor.db');

async function main() {
  const Database = (await import('better-sqlite3-multiple-ciphers')).default;
  const db = new Database(DB_PATH, { readonly: true });
  const { extractPdfText } = await import('../src/pdfKit');
  const { matchFeeAmount } = await import('../src/fees/feeExtractor');

  // 取一份有问题的交费通知书
  const row = db.prepare(`
    SELECT id, file_path, fee_amount FROM court_documents
    WHERE id = 179
  `).get() as { id: number; file_path: string; fee_amount: string | null };

  if (!row || !fs.existsSync(row.file_path)) {
    console.log('文件不存在');
    db.close();
    return;
  }

  console.log(`文件: ${row.file_path}`);
  console.log(`DB fee_amount: ${row.fee_amount}`);
  console.log(`文件大小: ${(fs.statSync(row.file_path).size / 1024).toFixed(0)} KB`);
  console.log('\n--- 提取文本 ---');
  const text = await extractPdfText(row.file_path, 2);
  console.log(text);
  console.log('\n--- 金额匹配 ---');
  console.log('matchFeeAmount:', matchFeeAmount(text));

  db.close();
}

main().catch(e => { console.error(e); process.exit(1); });
