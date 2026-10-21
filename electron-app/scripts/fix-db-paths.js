#!/usr/bin/env node
/**
 * 修复数据库 file_path 记录
 * 将 X:\法院文书\未识别案号\<归档项>\<文件名> 改回 X:\法院文书\<归档项>\<文件名>
 */
const Database = require('better-sqlite3-multiple-ciphers');
const dbPath = process.env.APPDATA + '/Android Phone Monitor/android_monitor.db';
const db = new Database(dbPath);

const rows = db.prepare('SELECT id, file_path FROM court_documents WHERE file_path LIKE ?').all('%未识别案号%');
console.log('找到', rows.length, '条需要修复的记录');

const sql = [];
sql.push('-- 修复数据库 file_path 记录');
sql.push('-- 共 ' + rows.length + ' 条');
sql.push('BEGIN TRANSACTION;');

for (const row of rows) {
  const newPath = row.file_path.replace(/未识别案号[\\/]/, '');
  sql.push(`UPDATE court_documents SET file_path = '${newPath.replace(/'/g, "''")}' WHERE id = ${row.id};`);
}

sql.push('COMMIT;');

const fs = require('fs');
fs.writeFileSync('scratch/fix-db-paths.sql', sql.join('\n'), 'utf8');
console.log('SQL 脚本已生成: scratch/fix-db-paths.sql');
console.log('执行方式: sqlite3 android_monitor.db < scratch/fix-db-paths.sql');
console.log('或在数据库客户端中执行该 SQL 文件');

db.close();
