import Database from 'better-sqlite3';
import path from 'node:path';

// Check both possible paths
for (const name of ['Android Phone Monitor', 'android-phone-monitor']) {
  const dbPath = path.join(process.env.APPDATA, name, 'android_monitor.db');
  console.log(`\n=== ${name} ===`);
  console.log('Path:', dbPath);
  try {
    const db = new Database(dbPath);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    console.log('Tables:', tables.map(t => t.name));
    try {
      const sms = db.prepare('SELECT COUNT(*) as c FROM sms').get();
      console.log('SMS count:', sms.c);
    } catch(e) { console.log('No sms table'); }
    try {
      const docs = db.prepare('SELECT COUNT(*) as c FROM court_documents').get();
      console.log('Court docs:', docs.c);
    } catch(e) { console.log('No court_documents table'); }
    const settings = db.prepare('SELECT key, value FROM settings').all();
    for (const s of settings) console.log(`  Setting: ${s.key} = ${s.value}`);
    db.close();
  } catch(e) {
    console.log('Cannot open:', e.message);
  }
}
