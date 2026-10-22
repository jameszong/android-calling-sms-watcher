/**
 * D13-2: pdfjs-dist 性能/质量基准测试
 * npx tsx scratch/bench-pdfjs.ts
 */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

const DB_PATH = path.join(os.homedir(), 'AppData', 'Roaming', 'Android Phone Monitor', 'android_monitor.db');

async function main() {
  if (!fs.existsSync(DB_PATH)) {
    console.error('❌ 数据库不存在:', DB_PATH);
    process.exit(1);
  }

  const Database = (await import('better-sqlite3-multiple-ciphers')).default;
  const db = new Database(DB_PATH, { readonly: true });

  const { renderPdfFirstPageBase64, extractPdfText } = await import('../src/pdfKit');
  const { matchFeeAmount } = await import('../src/fees/feeExtractor');

  // ========== 1. 首次加载时间 ==========
  console.log('\n===== 1. 首次加载时间 =====');
  const memBefore = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  // 触发首次加载（调用任意 pdfKit 函数即可触发 loadPdfjs）
  const renderFiles = db.prepare(`
    SELECT id, file_path, file_size FROM court_documents
    WHERE file_path IS NOT NULL AND file_path LIKE '%.pdf'
    ORDER BY file_size DESC LIMIT 10
  `).all() as Array<{ id: number; file_path: string; file_size: number }>;

  if (renderFiles.length === 0) {
    console.log('⚠️  无 PDF 文件可测试');
    db.close();
    return;
  }

  // 第一个文件触发冷启动
  const firstFile = renderFiles.find(f => fs.existsSync(f.file_path));
  if (!firstFile) {
    console.log('⚠️  所有 PDF 文件路径不存在');
    db.close();
    return;
  }

  await renderPdfFirstPageBase64(firstFile.file_path, 150);
  const coldTime = performance.now() - t0;
  const memAfterCold = process.memoryUsage().heapUsed;

  // 第二次调用（热启动）
  const t1 = performance.now();
  await renderPdfFirstPageBase64(firstFile.file_path, 150);
  const warmTime = performance.now() - t1;

  console.log(`冷启动（含首次 WASM 加载）: ${coldTime.toFixed(0)} ms`);
  console.log(`热启动（缓存后）: ${warmTime.toFixed(0)} ms`);
  console.log(`内存增量（冷启动）: ${((memAfterCold - memBefore) / 1024 / 1024).toFixed(1)} MB`);

  // ========== 2. 渲染性能 ==========
  console.log('\n===== 2. 渲染性能（150 DPI 首页 PNG） =====');
  console.log('id\t| size(KB)\t| time(ms)\t| PNG(KB)\t| WxH');
  console.log('-'.repeat(70));

  const renderResults: Array<{ id: number; size: number; time: number; pngSize: number; w: number; h: number }> = [];
  for (const row of renderFiles) {
    if (!fs.existsSync(row.file_path)) continue;
    const t = performance.now();
    const result = await renderPdfFirstPageBase64(row.file_path, 150);
    const elapsed = performance.now() - t;
    const pngSize = Math.round(result.data.length * 3 / 4 / 1024); // base64 → bytes approx
    console.log(`#${row.id}\t| ${(row.file_size / 1024).toFixed(0)}\t\t| ${elapsed.toFixed(0)}\t\t| ${pngSize}\t\t| ${result.width}x${result.height}`);
    renderResults.push({ id: row.id, size: row.file_size, time: elapsed, pngSize, w: result.width, h: result.height });
  }

  const avgRenderTime = renderResults.reduce((s, r) => s + r.time, 0) / renderResults.length;
  console.log(`\n平均渲染耗时: ${avgRenderTime.toFixed(0)} ms`);

  // ========== 3. 文本提取质量 ==========
  console.log('\n===== 3. 文本提取质量（交费通知书） =====');
  const feeNotices = db.prepare(`
    SELECT id, file_path, fee_amount FROM court_documents
    WHERE doc_type = 'fee_notice' AND file_path IS NOT NULL
    LIMIT 5
  `).all() as Array<{ id: number; file_path: string; fee_amount: string | null }>;

  console.log('id\t| textLen\t| extracted\t| dbStored\t| match?');
  console.log('-'.repeat(70));

  for (const row of feeNotices) {
    if (!fs.existsSync(row.file_path)) continue;
    const text = await extractPdfText(row.file_path, 2);
    const extracted = matchFeeAmount(text);
    const dbStored = row.fee_amount || '(null)';
    const match = extracted === row.fee_amount ? '✅' : (extracted ? '⚠️' : '❌');
    console.log(`#${row.id}\t| ${text.length}\t\t| ${extracted || '(null)'}\t| ${dbStored}\t| ${match}`);
  }

  // ========== 4. 内存最终 ==========
  const memFinal = process.memoryUsage();
  console.log(`\n===== 4. 内存 =====`);
  console.log(`Heap used: ${(memFinal.heapUsed / 1024 / 1024).toFixed(1)} MB`);
  console.log(`Heap total: ${(memFinal.heapTotal / 1024 / 1024).toFixed(1)} MB`);
  console.log(`RSS: ${(memFinal.rss / 1024 / 1024).toFixed(1)} MB`);

  db.close();
  console.log('\n✅ 基准测试完成');
}

main().catch(e => {
  console.error('❌', e);
  process.exit(1);
});
