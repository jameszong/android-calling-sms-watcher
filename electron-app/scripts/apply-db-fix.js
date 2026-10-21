#!/usr/bin/env node
/**
 * 执行数据库修复 SQL
 */
const Database = require('better-sqlite3-multiple-ciphers');
const fs = require('fs');
const path = require('path');

const dbPath = process.env.APPDATA + '/Android Phone Monitor/android_monitor.db';
const sqlPath = path.join(__dirname, '../scratch/fix-db-paths.sql');

console.log('数据库:', dbPath);
console.log('SQL 文件:', sqlPath);

const db = new Database(dbPath);
const sql = fs.readFileSync(sqlPath, 'utf8');

console.log('\n开始执行 SQL...');
db.exec(sql);
console.log('SQL 执行完成');

// 验证
const remaining = db.prepare('SELECT COUNT(*) as c FROM court_documents WHERE file_path LIKE ?').get('%未识别案号%');
console.log('\n验证: 还剩', remaining.c, '条指向"未识别案号"的记录');

if (remaining.c === 0) {
  console.log('✅ 修复成功');
} else {
  console.log('❌ 仍有未修复的记录');
}

db.close();
