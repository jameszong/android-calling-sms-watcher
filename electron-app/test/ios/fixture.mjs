/**
 * Generates a fake but structurally faithful iOS MobileSync backup:
 * Manifest.plist + SQLCipher-encrypted sms.db (iOS 17 hash) and
 * CallHistoryDB + a media attachment file.
 * Lets the importer be developed/verified without a real iPhone.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3-multiple-ciphers';

export const UDID = '4a8c0f1e2d3b4a5968778695a4b3c2d1e0f9a8b7';
const HASH_SMS = '561c4678371c168e70d2bc6f96bacd7e7af65f10';
const HASH_CALL = '0e343a2d0a70c1579a24c7755ed061cf706c03d5';
const HASH_MEDIA = '42686129126abd4c0b554e4b8fb1da57c3428435';

export function sqlcipherKey(password) {
  return 'x' + crypto.createHash('sha256').update(String(password), 'utf8').digest('hex');
}

function openEncrypted(file, password) {
  const db = new Database(file);
  db.pragma("cipher = 'SQLCipher'");
  db.pragma(`key = "${sqlcipherKey(password)}"`);
  return db;
}

export function createFixtureBackup(rootDir, { password = 'test1234', iosVersion = '17.4' } = {}) {
  const backupDir = path.join(rootDir, UDID);
  fs.mkdirSync(backupDir, { recursive: true });
  const manifest = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    '  <key>Backup State Key</key><integer>3</integer>',
    `  <key>System Version Key</key><string>${iosVersion}</string>`,
    '  <key>Device Name Key</key><string>iPhone</string>',
    '  <key>Files</key><dict>',
    `    <key>DomainLevel/${HASH_SMS}</key><dict><key>Relative Path</key><string>${HASH_SMS}</string><key>File Name</key><string>sms.db</string></dict>`,
    `    <key>DomainLevel/${HASH_CALL}</key><dict><key>Relative Path</key><string>${HASH_CALL}</string><key>File Name</key><string>CallHistoryDB</string></dict>`,
    `    <key>DomainLevel/${HASH_MEDIA}</key><dict><key>Relative Path</key><string>${HASH_MEDIA}</string><key>File Name</key><string>Media</string></dict>`,
    '  </dict></dict></plist>',
  ].join('\n');
  fs.writeFileSync(path.join(backupDir, 'Manifest.plist'), manifest);
  const photo = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0xff, 0xd9]);
  const smsDb = openEncrypted(path.join(backupDir, HASH_SMS), password);
  smsDb.exec(`
    CREATE TABLE sms (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      TEXT TEXT, GUID TEXT, DATE REAL, IS_FROM_ME INTEGER,
      ADDRESS TEXT, CHIS INTEGER, ACCOUNT TEXT,
      HANDLER TEXT, SERVICE_PROVIDER TEXT, TYPE INTEGER
    );
    CREATE TABLE mmstbl (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      ROWID2 INTEGER, GUID TEXT, MMSTYPE INTEGER,
      NAME TEXT, MIMEPART INTEGER, FILENAME TEXT, DATA BLOB
    );
  `);
  const ins = smsDb.prepare(
    'INSERT INTO sms (TEXT, GUID, DATE, IS_FROM_ME, ADDRESS, CHIS, ACCOUNT, HANDLER, SERVICE_PROVIDER, TYPE) VALUES (?,?,?,?,?,?,?,?,?,?)');
  const t1 = 755000000;
  ins.run('I', 'guid-1', t1, 0, '+8613800138000', null, 'acct-1', 'SM', 'carrier', 1);
  ins.run('O', 'guid-2', t1 + 60, 1, 'apple.com', null, 'acct-1', 'IM', 'carrier', 1);
  // long SMS split: head + continuation (CHIS = head ROWID)
  const head = ins.run('Part one. ', 'guid-3', t1 + 120, 0, '+8613900139000', null, 'acct-1', 'SM', 'carrier', 1);
  ins.run('Part two.', null, t1 + 121, 0, '+8613900139000', Number(head.lastInsertRowid), 'acct-1', 'SM', 'carrier', 2);
  const mmsRow = ins.run('MMS', 'guid-4', t1 + 200, 0, '+8613700137000', null, 'acct-1', 'SM', 'carrier', 0);
  smsDb.prepare(
    'INSERT INTO mmstbl (ROWID2, GUID, MMSTYPE, NAME, MIMEPART, FILENAME, DATA) VALUES (?,?,?,?,?,?,?)')
    .run(Number(mmsRow.lastInsertRowid), 'guid-4', 1, 'image', 0, 'img-001.jpg', photo);
  smsDb.close();

  const callDb = openEncrypted(path.join(backupDir, HASH_CALL), password);
  callDb.exec(`
    CREATE TABLE sms (
      ROWID INTEGER PRIMARY KEY AUTOINCREMENT,
      GUID TEXT, CALLTYPE INTEGER, NUMBER TEXT,
      STARTED REAL, DURATION REAL, OTHERPARTYNAME TEXT
    );
  `);
  const cins = callDb.prepare(
    'INSERT INTO sms (GUID, CALLTYPE, NUMBER, STARTED, DURATION, OTHERPARTYNAME) VALUES (?,?,?,?,?,?)');
  cins.run('call-1', 0, '+8613800138000', t1 + 10, 359, '张三');
  cins.run('call-2', 1, '+8613900139000', t1 + 300, 45, null);
  cins.run('call-3', 2, '+8613700137000', t1 + 500, 0, null);
  callDb.close();

  const mediaDir = path.join(backupDir, HASH_MEDIA);
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.writeFileSync(path.join(mediaDir, 'img-001.jpg'), photo);
  return { backupDir, udid: UDID, password, mediaFile: path.join(mediaDir, 'img-001.jpg'), t1 };
}
