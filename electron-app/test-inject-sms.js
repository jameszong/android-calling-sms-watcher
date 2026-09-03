/**
 * Test script: inject a mock SMS with court link and test the PDF download pipeline.
 * Run with: node test-inject-sms.js
 */

import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Get target DB from command line arg, or default
const DB_TARGET = process.argv[2] || 'packaged'; // 'dev' uses 'Android Phone Monitor', 'packaged' now also uses 'Android Phone Monitor'
// Both dev and packaged use productName: Android Phone Monitor
const DB_DIR = path.join(process.env.APPDATA || '', 'Android Phone Monitor');
const DB_FILE = path.join(DB_DIR, 'android_monitor.db');

// Ensure the directory exists
fs.mkdirSync(DB_DIR, { recursive: true });
console.log('DB path:', DB_FILE);
console.log('DB exists:', fs.existsSync(DB_FILE));

const TEST_SMS_CONTENT = `【惠水县人民法院】上海金锜镒信息服务有限公司你好，请查收（2026）黔2731民初2352号案件中你的送达文书。点击链接查阅：https://zxfw.court.gov.cn/zxfw/#/pagesAjkj/app/wssd/index?qdbh=af5ef4a9850142ae9c4ce62d291bacbb&sdbh=695164e67bc64f2b8e55c0f33b4f4a37&sdsin=97003f97484ad9e4fb4d617f6d686bb5`;

const DOWNLOAD_DIR = path.join(__dirname, 'court_downloads');

// ----- Step 1: Insert mock SMS into database -----
function injectSms() {
  const db = new Database(DB_FILE);

  // Create tables if they don't exist (matching initDb in database.js)
  db.exec(`
    CREATE TABLE IF NOT EXISTS sms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      time TEXT,
      direction TEXT,
      number TEXT,
      content TEXT,
      device_id TEXT
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS court_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sms_id INTEGER,
      original_url TEXT,
      document_name TEXT,
      file_path TEXT,
      file_size INTEGER DEFAULT 0,
      download_time TEXT,
      status TEXT DEFAULT 'completed'
    )
  `);

  // Check if settings exist
  const courtEnabled = db.prepare("SELECT value FROM settings WHERE key = 'court_enabled'").get();

  if (!courtEnabled) {
    console.log('Enabling court PDF download feature...');
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('court_enabled', 'true')").run();
  } else if (courtEnabled.value !== 'true') {
    console.log('Enabling court PDF download feature (was', courtEnabled.value, ')');
    db.prepare("UPDATE settings SET value = 'true' WHERE key = 'court_enabled'").run();
  }

  const now = new Date().toISOString();

  // Insert the mock SMS
  const result = db.prepare(`
    INSERT INTO sms (time, direction, number, content, device_id)
    VALUES (?, ?, ?, ?, ?)
  `).run(now, '接收', '12345678901', TEST_SMS_CONTENT, 'test-device');

  const smsId = result.lastInsertRowid;
  console.log('Mock SMS inserted with id:', smsId);
  db.close();
  return smsId;
}

// ----- Step 2: Process court links -----
async function processCourtLinks() {
  // Dynamic import since courtPdfDownloader uses ES module syntax
  const { checkAndProcessCourtLinks } = await import('./src/courtPdfDownloader.js');

  console.log('\nExtracting and processing court links from SMS...');
  console.log('Download directory:', DOWNLOAD_DIR);

  const files = await checkAndProcessCourtLinks(TEST_SMS_CONTENT, DOWNLOAD_DIR);

  if (files.length === 0) {
    console.log('\n❌ No PDF files were downloaded.');
    return false;
  }

  console.log(`\n✅ Downloaded ${files.length} PDF file(s):`);
  for (const f of files) {
    console.log(`   - ${f.name} (${(f.fileSize / 1024).toFixed(1)} KB) => ${f.filePath}`);
  }
  return files;
}

// ----- Step 3: Record in court_documents table -----
function recordCourtDocs(smsId, files) {
  const db = new Database(DB_FILE);
  const now = new Date().toISOString();
  for (const f of files) {
    db.prepare(`
      INSERT INTO court_documents (sms_id, original_url, document_name, file_path, file_size, download_time, status)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(smsId, f.originalUrl, f.name, f.filePath, f.fileSize, now, 'completed');
    console.log(`Recorded court doc: ${f.name}`);
  }
  db.close();
}

// ----- Main -----
console.log('=== Court PDF Download Test ===');
console.log('Target:', DB_TARGET, '→', DB_FILE);
console.log('Testing URL: https://zxfw.court.gov.cn/zxfw/#/pagesAjkj/app/wssd/index?...\n');

try {
  const smsId = injectSms();
  const files = await processCourtLinks();

  if (files.length > 0) {
    recordCourtDocs(smsId, files);
    console.log('\n🎉 Test passed! PDFs downloaded and recorded.');
    console.log('Now restart the packaged app and check the UI.');
  } else {
    console.log('\n⚠️  No PDFs were downloaded. Check the API connectivity and response.');
  }
} catch (e) {
  console.error('\n❌ Test failed:', e.message);
  console.error(e.stack);
}
