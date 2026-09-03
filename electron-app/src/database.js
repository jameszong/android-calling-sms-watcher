import Database from 'better-sqlite3-multiple-ciphers';
import path from 'node:path';
import fs from 'node:fs';
import { app } from 'electron';

// Case number pattern (案号), e.g. （2026）云2504民初1928号
// Used to derive case_number from file paths / document names
const CASE_NUMBER_PATTERN = /（\d{4}）[京津沪渝蒙晋冀辽吉黑苏浙皖闽赣鲁豫鄂湘粤桂琼川黔云滇藏陕甘宁青新]\d{4}[民行刑执][初终申再撤赔恢保异]{0,2}\d+号/;

function extractCaseNumber(text) {
  if (!text) return '';
  const m = String(text).match(CASE_NUMBER_PATTERN);
  return m ? m[0] : '';
}

// Database file path
const DB_FILE = path.join(app.getPath('userData'), 'android_monitor.db');

/**
 * Initialize database and create tables
 */
function initDb() {
  const db = new Database(DB_FILE);
  
  // Enable WAL mode for better concurrency
  db.pragma('journal_mode = WAL');
  
  // Create calls table
  db.exec(`
    CREATE TABLE IF NOT EXISTS calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      time TEXT,
      direction TEXT,
      number TEXT,
      duration TEXT,
      device_id TEXT,
      recording_file TEXT
    )
  `);
  
  // Create sms table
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

  // Create sms_pins table (置顶的短信号码)
  db.exec(`
    CREATE TABLE IF NOT EXISTS sms_pins (
      number TEXT PRIMARY KEY,
      pinned_at TEXT DEFAULT (datetime('now'))
    )
  `);
  
  // Create settings table
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    )
  `);
  
  // Create sms_forward_rules table
  db.exec(`
    CREATE TABLE IF NOT EXISTS sms_forward_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      device_serial TEXT,
      sender_number TEXT,
      wecom_agentid TEXT,
      wecom_secret TEXT,
      wecom_name TEXT,
      wecom_corpid TEXT,
      wecom_users TEXT
    )
  `);
  
  // Create mms table
  db.exec(`
    CREATE TABLE IF NOT EXISTS mms (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      time TEXT,
      direction TEXT,
      number TEXT,
      subject TEXT,
      content TEXT,
      attachment_count INTEGER DEFAULT 0,
      device_id TEXT
    )
  `);

  // Create mms_attachments table
  db.exec(`
    CREATE TABLE IF NOT EXISTS mms_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      mms_id INTEGER,
      part_id TEXT,
      content_type TEXT,
      filename TEXT,
      filepath TEXT,
      file_size INTEGER DEFAULT 0
    )
  `);

  // Create device_names table
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_names (
      serial TEXT PRIMARY KEY,
      display_name TEXT
    )
  `);

  // Create ios_devices table (iPhone MobileSync backups)
  db.exec(`
    CREATE TABLE IF NOT EXISTS ios_devices (
      udid TEXT PRIMARY KEY,
      ios_version TEXT,
      device_name TEXT,
      backup_dir TEXT,
      first_import_at TEXT,
      last_import_at TEXT,
      last_sms_count INTEGER,
      last_call_count INTEGER
    )
  `);

  // Create court_documents table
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

  // Create court_hearings table (开庭日历)
  db.exec(`
    CREATE TABLE IF NOT EXISTS court_hearings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      court_name TEXT NOT NULL,
      case_number TEXT NOT NULL,
      hearing_time TEXT NOT NULL,
      hearing_location TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      source_type TEXT DEFAULT 'manual',
      source_sms_id INTEGER,
      source_pdf_path TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )
  `);

  // Migration: Add columns if they don't exist
  try {
    db.exec('ALTER TABLE calls ADD COLUMN device_id TEXT');
  } catch (e) {
    // Column already exists
  }

  try {
    db.exec('ALTER TABLE calls ADD COLUMN recording_file TEXT');
  } catch (e) {
    // Column already exists
  }

  try {
    db.exec('ALTER TABLE sms ADD COLUMN device_id TEXT');
  } catch (e) {
    // Column already exists
  }

  // Migration: Add android_id columns for reliable dedup (historical sync)
  try {
    db.exec('ALTER TABLE calls ADD COLUMN android_id TEXT');
  } catch (e) {
    // Column already exists
  }
  try {
    db.exec('ALTER TABLE sms ADD COLUMN android_id TEXT');
  } catch (e) {
    // Column already exists
  }
  try {
    db.exec('ALTER TABLE mms ADD COLUMN android_id TEXT');
  } catch (e) {
    // Column already exists
  }

  // Migration: Add case_number column to court_documents
  try {
    db.exec('ALTER TABLE court_documents ADD COLUMN case_number TEXT');
  } catch (e) {
    // Column already exists
  }

  // Migration: Add source_type column to court_documents (sms / manual_upload / test_download / batch_download)
  try {
    db.exec("ALTER TABLE court_documents ADD COLUMN source_type TEXT DEFAULT 'sms'");
  } catch (e) {
    // Column already exists
  }
  // Backfill: existing rows.
  //   - sms_id NOT NULL          → 'sms' (came from the auto-downloader)
  //   - sms_id NULL + original_url containing zxfw.court.gov.cn → 'test_download'
  //   - sms_id NULL + original_url containing extractCourtUrls result → 'batch_download'
  //   - sms_id NULL + no URL at all                         → 'manual_upload' (new module, shouldn't exist yet but be safe)
  try {
    db.exec("UPDATE court_documents SET source_type = 'sms' WHERE source_type IS NULL AND sms_id IS NOT NULL");
    db.exec("UPDATE court_documents SET source_type = 'test_download' WHERE source_type IS NULL AND sms_id IS NULL AND (original_url LIKE '%zxfw.court.gov.cn%' OR original_url LIKE '%court.gov.cn%')");
    // The batch-download and test-download paths both use the same URL pattern;
    // we can't perfectly disambiguate historical records, so the conservative
    // choice is to leave them as 'test_download' (the more common case).
    db.exec("UPDATE court_documents SET source_type = 'manual_upload' WHERE source_type IS NULL AND sms_id IS NULL AND (original_url IS NULL OR original_url = '')");
  } catch (e) {
    // ignore
  }

  // Index for fast source-type filtering
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_court_documents_source ON court_documents(source_type)
  `);

  // Backfill case_number for existing court documents (derived from file path / document name / url)
  const backfillDocs = db.prepare(
    "SELECT id, file_path, document_name, original_url FROM court_documents WHERE case_number IS NULL OR case_number = ''"
  ).all();
  if (backfillDocs.length > 0) {
    const updCase = db.prepare('UPDATE court_documents SET case_number = ? WHERE id = ?');
    const tx = db.transaction((rows) => {
      for (const doc of rows) {
        const caseNumber = extractCaseNumber(
          `${doc.file_path || ''} ${doc.document_name || ''} ${doc.original_url || ''}`
        );
        if (caseNumber) updCase.run(caseNumber, doc.id);
      }
    });
    tx(backfillDocs);
    console.log(`[DB] Backfilled case_number for ${backfillDocs.length} court document(s)`);
  }

  // Unique indexes for android_id + device_id dedup
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_calls_android_id ON calls(android_id, device_id)
  `);
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_sms_android_id ON sms(android_id, device_id)
  `);
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mms_android_id ON mms(android_id, device_id)
  `);

  db.close();
  console.log('Database initialized:', DB_FILE);
}

/**
 * Get database connection
 */
function getDb() {
  return new Database(DB_FILE);
}

/**
 * Settings operations
 */
function getSetting(key, defaultValue = '') {
  const db = getDb();
  const stmt = db.prepare('SELECT value FROM settings WHERE key = ?');
  const row = stmt.get(key);
  db.close();
  return row ? row.value : defaultValue;
}

function setSetting(key, value) {
  const db = getDb();
  const stmt = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
  stmt.run(key, value);
  db.close();
}

function getAllSettings() {
  const db = getDb();
  const stmt = db.prepare('SELECT key, value FROM settings');
  const rows = stmt.all();
  db.close();
  
  const settings = {};
  for (const row of rows) {
    settings[row.key] = row.value;
  }
  return settings;
}

/**
 * Call operations
 */
function addCall(callData) {
  const db = getDb();

  // Dedup: prefer android_id + device_id unique index
  if (callData.android_id) {
    const byAndroid = db.prepare(
      'SELECT id, recording_file FROM calls WHERE android_id = ? AND device_id = ?'
    ).get(callData.android_id, callData.device_id);
    if (byAndroid) {
      if (!byAndroid.recording_file && callData.recording_file) {
        db.prepare('UPDATE calls SET recording_file = ? WHERE id = ?').run(callData.recording_file, byAndroid.id);
      }
      db.close();
      return { id: byAndroid.id, isNew: false };
    }
  }

  // Fallback dedup: same time + number + device_id
  const existing = db.prepare(
    'SELECT id, recording_file FROM calls WHERE time = ? AND number = ? AND device_id = ?'
  ).get(callData.time, callData.number, callData.device_id);
  if (existing) {
    if (!existing.recording_file && callData.recording_file) {
      db.prepare('UPDATE calls SET recording_file = ? WHERE id = ?').run(callData.recording_file, existing.id);
    }
    db.close();
    return { id: existing.id, isNew: false };
  }

  const stmt = db.prepare(`
    INSERT INTO calls (time, direction, number, duration, device_id, recording_file, android_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const result = stmt.run(
    callData.time,
    callData.direction,
    callData.number,
    callData.duration,
    callData.device_id,
    callData.recording_file || null,
    callData.android_id || null
  );
  db.close();
  return { id: result.lastInsertRowid, isNew: true };
}

function getCalls(limit = 100, offset = 0) {
  const db = getDb();
  const stmt = db.prepare(`
    SELECT * FROM calls
    ORDER BY id DESC
    LIMIT ? OFFSET ?
  `);
  const rows = stmt.all(limit, offset);
  db.close();
  return rows;
}

function getCallsCount() {
  const db = getDb();
  const row = db.prepare('SELECT COUNT(*) as total FROM calls').get();
  db.close();
  return row ? row.total : 0;
}

function getCallsByDevice(deviceId, limit = 100) {
  const db = getDb();
  const stmt = db.prepare(`
    SELECT * FROM calls
    WHERE device_id = ?
    ORDER BY id DESC
    LIMIT ?
  `);
  const rows = stmt.all(deviceId, limit);
  db.close();
  return rows;
}

function updateCallRecordingFile(callId, recordingFile) {
  const db = getDb();
  const stmt = db.prepare('UPDATE calls SET recording_file = ? WHERE id = ?');
  stmt.run(recordingFile, callId);
  db.close();
}

/**
 * SMS operations
 */
function addSms(smsData) {
  const db = getDb();

  // Dedup: prefer android_id + device_id unique index
  if (smsData.android_id) {
    const byAndroid = db.prepare(
      'SELECT id FROM sms WHERE android_id = ? AND device_id = ?'
    ).get(smsData.android_id, smsData.device_id);
    if (byAndroid) {
      db.close();
      return { id: byAndroid.id, isNew: false };
    }
  }

  // Fallback dedup: same time + number + content + device_id
  const existing = db.prepare(
    'SELECT id FROM sms WHERE time = ? AND number = ? AND content = ? AND device_id = ?'
  ).get(smsData.time, smsData.number, smsData.content, smsData.device_id);
  if (existing) {
    db.close();
    return { id: existing.id, isNew: false };
  }

  const stmt = db.prepare(`
    INSERT INTO sms (time, direction, number, content, device_id, android_id)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const result = stmt.run(
    smsData.time,
    smsData.direction,
    smsData.number,
    smsData.content,
    smsData.device_id,
    smsData.android_id || null
  );
  db.close();
  return { id: result.lastInsertRowid, isNew: true };
}

function getSms(limit = 100, offset = 0) {
  const db = getDb();
  const stmt = db.prepare(`
    SELECT * FROM sms
    ORDER BY id DESC
    LIMIT ? OFFSET ?
  `);
  const rows = stmt.all(limit, offset);
  db.close();
  return rows;
}

function getSmsCount() {
  const db = getDb();
  const row = db.prepare('SELECT COUNT(*) as total FROM sms').get();
  db.close();
  return row ? row.total : 0;
}

/**
 * Group SMS records by phone number (conversation view).
 */
function getSmsGroups(limit = 100, offset = 0) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT
      s.number,
      COUNT(*) AS count,
      MAX(s.time) AS last_time,
      (SELECT content FROM sms s2 WHERE s2.number = s.number ORDER BY id DESC LIMIT 1) AS last_content,
      (SELECT direction FROM sms s3 WHERE s3.number = s.number ORDER BY id DESC LIMIT 1) AS last_direction,
      MAX(s.device_id) AS device_id,
      p.pinned_at
    FROM sms s
    LEFT JOIN sms_pins p ON p.number = s.number
    GROUP BY s.number
    ORDER BY (p.pinned_at IS NOT NULL) DESC, p.pinned_at DESC, last_time DESC
    LIMIT ? OFFSET ?
  `).all(limit, offset);
  db.close();
  return rows;
}

function getSmsGroupsCount() {
  const db = getDb();
  const row = db.prepare('SELECT COUNT(DISTINCT number) as total FROM sms').get();
  db.close();
  return row ? row.total : 0;
}

/**
 * Get SMS messages for a single number (chronological order for chat view).
 * Strictly newest-first: ORDER BY time DESC, id DESC.
 */
function getSmsByNumber(number, limit = 500) {
  const db = getDb();
  const rows = db.prepare(
    'SELECT * FROM sms WHERE number = ? ORDER BY time DESC, id DESC LIMIT ?'
  ).all(number, limit);
  db.close();
  return rows;
}

function pinSmsNumber(number) {
  if (!number) return;
  const db = getDb();
  db.prepare('INSERT OR REPLACE INTO sms_pins (number, pinned_at) VALUES (?, datetime(\'now\'))').run(number);
  db.close();
}

function unpinSmsNumber(number) {
  if (!number) return;
  const db = getDb();
  db.prepare('DELETE FROM sms_pins WHERE number = ?').run(number);
  db.close();
}

/**
 * Search SMS messages by content keyword (also matches number).
 * Newest-first.
 */
function searchSms(keyword, limit = 500) {
  const db = getDb();
  const like = `%${keyword}%`;
  const rows = db.prepare(`
    SELECT * FROM sms
    WHERE content LIKE ? OR number LIKE ?
    ORDER BY time DESC, id DESC
    LIMIT ?
  `).all(like, like, limit);
  db.close();
  return rows;
}

function getSmsByDevice(deviceId, limit = 100) {
  const db = getDb();
  const stmt = db.prepare(`
    SELECT * FROM sms 
    WHERE device_id = ?
    ORDER BY id DESC 
    LIMIT ?
  `);
  const rows = stmt.all(deviceId, limit);
  db.close();
  return rows;
}

/**
 * MMS operations
 */
function addMms(mmsData) {
  const db = getDb();

  // Dedup: prefer android_id + device_id unique index
  if (mmsData.android_id) {
    const byAndroid = db.prepare(
      'SELECT id FROM mms WHERE android_id = ? AND device_id = ?'
    ).get(mmsData.android_id, mmsData.device_id || '');
    if (byAndroid) {
      db.close();
      return { id: byAndroid.id, isNew: false };
    }
  }

  // Fallback dedup: same time + number + subject + device_id
  const existing = db.prepare(
    "SELECT id FROM mms WHERE time = ? AND number = ? AND COALESCE(subject, '') = ? AND device_id = ?"
  ).get(mmsData.time || '', mmsData.number || '', mmsData.subject || '', mmsData.device_id || '');
  if (existing) {
    db.close();
    return { id: existing.id, isNew: false };
  }

  const stmt = db.prepare(`
    INSERT INTO mms (time, direction, number, subject, content, attachment_count, device_id, android_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const result = stmt.run(
    mmsData.time || '',
    mmsData.direction || '未知',
    mmsData.number || '',
    mmsData.subject || '',
    mmsData.content || '',
    mmsData.attachment_count || 0,
    mmsData.device_id || '',
    mmsData.android_id || null
  );
  db.close();
  return { id: result.lastInsertRowid, isNew: true };
}

function getMms(limit = 100, offset = 0) {
  const db = getDb();
  const stmt = db.prepare(`
    SELECT * FROM mms
    ORDER BY id DESC
    LIMIT ? OFFSET ?
  `);
  const rows = stmt.all(limit, offset);
  db.close();
  return rows;
}

function getMmsCount() {
  const db = getDb();
  const row = db.prepare('SELECT COUNT(*) as total FROM mms').get();
  db.close();
  return row ? row.total : 0;
}

function getMmsByDevice(deviceId, limit = 100) {
  const db = getDb();
  const stmt = db.prepare(`
    SELECT * FROM mms
    WHERE device_id = ?
    ORDER BY id DESC
    LIMIT ?
  `);
  const rows = stmt.all(deviceId, limit);
  db.close();
  return rows;
}

/**
 * Update MMS record with full details after header-only insert.
 * Used by sync manager to fill in direction/number/content/attachments.
 */
function updateMmsDetails(id, details) {
  const db = getDb();
  const stmt = db.prepare(`
    UPDATE mms SET direction = ?, number = ?, content = ?, attachment_count = ?
    WHERE id = ?
  `);
  stmt.run(
    details.direction || '未知',
    details.number || '',
    details.content || '',
    details.attachment_count || 0,
    id
  );
  db.close();
}

function addMmsAttachment(attData) {
  const db = getDb();
  const stmt = db.prepare(`
    INSERT INTO mms_attachments (mms_id, part_id, content_type, filename, filepath, file_size)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const result = stmt.run(
    attData.mms_id,
    attData.part_id || '',
    attData.content_type || '',
    attData.filename || '',
    attData.filepath || null,
    attData.file_size || 0
  );
  db.close();
  return result.lastInsertRowid;
}

function getMmsAttachments(mmsId) {
  const db = getDb();
  const stmt = db.prepare('SELECT * FROM mms_attachments WHERE mms_id = ?');
  const rows = stmt.all(mmsId);
  db.close();
  return rows;
}

function updateMmsAttachmentFilepath(attId, filepath, fileSize) {
  const db = getDb();
  const stmt = db.prepare('UPDATE mms_attachments SET filepath = ?, file_size = ? WHERE id = ?');
  stmt.run(filepath, fileSize || 0, attId);
  db.close();
}

/**
 * SMS forward rules operations
 */
function addRule(ruleData) {
  const db = getDb();
  const stmt = db.prepare(`
    INSERT INTO sms_forward_rules (device_serial, sender_number, wecom_agentid, wecom_secret, wecom_name, wecom_corpid, wecom_users)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const result = stmt.run(
    ruleData.device_serial,
    ruleData.sender_number,
    ruleData.wecom_agentid,
    ruleData.wecom_secret,
    ruleData.wecom_name,
    ruleData.wecom_corpid,
    ruleData.wecom_users
  );
  db.close();
  return result.lastInsertRowid;
}

function updateRule(id, ruleData) {
  const db = getDb();
  const stmt = db.prepare(`
    UPDATE sms_forward_rules 
    SET device_serial = ?, sender_number = ?, wecom_agentid = ?, wecom_secret = ?, 
        wecom_name = ?, wecom_corpid = ?, wecom_users = ?
    WHERE id = ?
  `);
  stmt.run(
    ruleData.device_serial,
    ruleData.sender_number,
    ruleData.wecom_agentid,
    ruleData.wecom_secret,
    ruleData.wecom_name,
    ruleData.wecom_corpid,
    ruleData.wecom_users,
    id
  );
  db.close();
}

function deleteRule(id) {
  const db = getDb();
  const stmt = db.prepare('DELETE FROM sms_forward_rules WHERE id = ?');
  stmt.run(id);
  db.close();
}

function getRules() {
  const db = getDb();
  const stmt = db.prepare('SELECT * FROM sms_forward_rules');
  const rows = stmt.all();
  db.close();
  return rows;
}

function getRulesByDevice(deviceSerial) {
  const db = getDb();
  const stmt = db.prepare('SELECT * FROM sms_forward_rules WHERE device_serial = ?');
  const rows = stmt.all(deviceSerial);
  db.close();
  return rows;
}

/**
 * Device name operations
 */
function setDeviceName(serial, displayName) {
  const db = getDb();
  const stmt = db.prepare('INSERT OR REPLACE INTO device_names (serial, display_name) VALUES (?, ?)');
  stmt.run(serial, displayName);
  db.close();
}

function getDeviceName(serial) {
  const db = getDb();
  const stmt = db.prepare('SELECT display_name FROM device_names WHERE serial = ?');
  const row = stmt.get(serial);
  db.close();
  return row ? row.display_name : null;
}

function getAllDeviceNames() {
  const db = getDb();
  const stmt = db.prepare('SELECT serial, display_name FROM device_names');
  const rows = stmt.all();
  db.close();
  
  const names = {};
  for (const row of rows) {
    names[row.serial] = row.display_name;
  }
  return names;
}

/**
 * iOS device registration operations.
 * An iPhone "device" is identified by its MobileSync backup folder name (UDID).
 */

function getIosDevices() {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM ios_devices ORDER BY last_import_at DESC').all();
  db.close();
  return rows;
}

function getIosDevice(udid) {
  if (!udid) return null;
  const db = getDb();
  const row = db.prepare('SELECT * FROM ios_devices WHERE udid = ?').get(udid);
  db.close();
  return row || null;
}

/**
 * Insert or update an iOS device row. Only provided fields change;
 * first_import_at is preserved from the existing row.
 * @param {string} udid - backup folder name (40-hex device UDID)
 * @param {{ ios_version?: string|null, device_name?: string|null, backup_dir?: string|null, last_sms_count?: number|null, last_call_count?: number|null }} fields
 */
function upsertIosDevice(udid, fields = {}) {
  if (typeof udid !== 'string' || udid.length === 0) {
    throw new Error('upsertIosDevice: udid must be a non-empty string');
  }
  const db = getDb();
  const now = new Date().toISOString();
  const existing = db.prepare('SELECT * FROM ios_devices WHERE udid = ?').get(udid);
  const merged = {
    ios_version: fields.ios_version !== undefined ? fields.ios_version : (existing ? existing.ios_version : null),
    device_name: fields.device_name !== undefined ? fields.device_name : (existing ? existing.device_name : null),
    backup_dir: fields.backup_dir !== undefined ? fields.backup_dir : (existing ? existing.backup_dir : null),
    first_import_at: existing ? existing.first_import_at : now,
    last_import_at: now,
    last_sms_count: fields.last_sms_count !== undefined ? fields.last_sms_count : (existing ? existing.last_sms_count : null),
    last_call_count: fields.last_call_count !== undefined ? fields.last_call_count : (existing ? existing.last_call_count : null),
  };
  db.prepare(`
    INSERT INTO ios_devices (udid, ios_version, device_name, backup_dir, first_import_at, last_import_at, last_sms_count, last_call_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(udid) DO UPDATE SET
      ios_version = excluded.ios_version,
      device_name = excluded.device_name,
      backup_dir = excluded.backup_dir,
      last_import_at = excluded.last_import_at,
      last_sms_count = excluded.last_sms_count,
      last_call_count = excluded.last_call_count
  `).run(udid, merged.ios_version, merged.device_name, merged.backup_dir,
    merged.first_import_at, merged.last_import_at, merged.last_sms_count, merged.last_call_count);
  db.close();
  return getIosDevice(udid);
}

/**
 * Remove an iOS device registration only — imported history (calls/sms/mms
 * rows keyed by device_id) is intentionally left in place.
 */
function deleteIosDevice(udid) {
  const db = getDb();
  const result = db.prepare('DELETE FROM ios_devices WHERE udid = ?').run(udid);
  db.close();
  return result.changes > 0;
}

/**
 * Court document operations
 */
function addCourtDocument(docData) {
  const db = getDb();
  const caseNumber = docData.case_number
    || extractCaseNumber(`${docData.file_path || ''} ${docData.document_name || ''} ${docData.original_url || ''}`);
  const stmt = db.prepare(`
    INSERT INTO court_documents (sms_id, original_url, document_name, file_path, file_size, download_time, status, case_number, source_type)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const result = stmt.run(
    docData.sms_id || null,
    docData.original_url || '',
    docData.document_name || '',
    docData.file_path || '',
    docData.file_size || 0,
    docData.download_time || new Date().toISOString(),
    docData.status || 'completed',
    caseNumber || null,
    docData.source_type || (docData.sms_id ? 'sms' : 'manual_upload')
  );
  db.close();
  return result.lastInsertRowid;
}

/**
 * Update court document fields. Only the provided fields are modified.
 * Used by the manual-upload page to let users edit document_name / case_number after upload.
 * @param {number} id
 * @param {{ document_name?: string, case_number?: string|null, status?: string }} fields
 */
function updateCourtDocument(id, fields) {
  const db = getDb();
  const sets = [];
  const vals = [];
  if (fields.document_name !== undefined) { sets.push('document_name = ?'); vals.push(fields.document_name); }
  if (fields.case_number !== undefined) { sets.push('case_number = ?'); vals.push(fields.case_number || null); }
  if (fields.status !== undefined) { sets.push('status = ?'); vals.push(fields.status); }
  if (sets.length === 0) { db.close(); return; }
  vals.push(id);
  db.prepare(`UPDATE court_documents SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  db.close();
}

/**
 * Delete a court document by id. Returns the deleted row's file_path so the
 * caller can also delete the file from disk if requested.
 * @param {number} id
 * @returns {{ id: number, file_path: string|null } | null}
 */
function deleteCourtDocument(id) {
  const db = getDb();
  const row = db.prepare('SELECT id, file_path FROM court_documents WHERE id = ?').get(id);
  if (!row) { db.close(); return null; }
  db.prepare('DELETE FROM court_documents WHERE id = ?').run(id);
  db.close();
  return row;
}

/**
 * Get court documents filtered by source_type. Useful for the dedicated
 * "manual_upload" view that hides SMS-downloaded documents.
 * @param {string} sourceType - e.g. 'manual_upload', 'sms'
 * @param {number} [limit=500]
 */
function getCourtDocumentsBySource(sourceType, limit = 500) {
  const db = getDb();
  const rows = db.prepare(
    'SELECT * FROM court_documents WHERE source_type = ? ORDER BY id DESC LIMIT ?'
  ).all(sourceType, limit);
  db.close();
  return rows;
}

/**
 * Group court documents by case number for a given source_type. Used by the
 * "法律文书" page so SMS-downloaded docs don't leak into the manual-upload view.
 */
function getCourtDocumentGroupsBySource(sourceType, limit = 500) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT
      COALESCE(NULLIF(case_number, ''), '未识别案号') AS case_number,
      COUNT(*) AS count,
      MAX(download_time) AS last_download
    FROM court_documents
    WHERE source_type = ?
    GROUP BY COALESCE(NULLIF(case_number, ''), '未识别案号')
    ORDER BY last_download DESC
    LIMIT ?
  `).all(sourceType, limit);
  db.close();
  return rows;
}

/**
 * Count court documents filtered by source_type. Used by the dashboard tile
 * for the "法律文书" stat. Cheap to compute (a single COUNT with an index hit).
 */
function getCourtDocumentsCountBySource(sourceType) {
  const db = getDb();
  const row = db.prepare('SELECT COUNT(*) AS total FROM court_documents WHERE source_type = ?').get(sourceType);
  db.close();
  return row ? row.total : 0;
}

function getCourtDocuments(limit = 100) {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM court_documents ORDER BY id DESC LIMIT ?').all(limit);
  db.close();
  return rows;
}

/**
 * Fetch a single court document by id. Returns undefined when not found.
 * Used by the manual-upload page to re-detect a case number after a file
 * is renamed on disk.
 */
function getCourtDocument(id) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM court_documents WHERE id = ?').get(id);
  db.close();
  return row;
}

function getCourtDocumentsCount() {
  const db = getDb();
  const row = db.prepare('SELECT COUNT(*) as total FROM court_documents').get();
  db.close();
  return row ? row.total : 0;
}

/**
 * Verify court document file paths against the download directory.
 * For records whose file no longer exists at the recorded path, try to locate the file
 * by name inside the download directory and update the record. Returns repair summary.
 *
 * Lookup order when the original file_path is missing:
 *   1. If the record has a `case_number`, look inside `<downloadDir>/<case_number>/` for
 *      an exact match on `document_name` (also tolerates the `_smsId` suffix that
 *      `courtPdfDownloader` appends to avoid collisions when multiple SMS share
 *      a case number). This is the most common case after the user has changed
 *      the download directory and the old files were moved (rather than deleted).
 *   2. Fall back to a global fuzzy match by basename (existing behaviour).
 */
function verifyAndRepairCourtDocumentPaths() {
  const downloadDir = getSetting('court_download_dir', '') || path.join(app.getPath('userData'), 'court_downloads');
  const db = getDb();
  const docs = db.prepare('SELECT * FROM court_documents').all();
  const repaired = [];
  const missing = [];
  const updateStmt = db.prepare('UPDATE court_documents SET file_path = ? WHERE id = ?');

  // Build an index of all PDF files under the download directory (by lowercase filename)
  const fileIndex = new Map();
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.name.toLowerCase().endsWith('.pdf')) {
        const key = ent.name.toLowerCase();
        if (!fileIndex.has(key)) fileIndex.set(key, full);
      }
    }
  };
  if (fs.existsSync(downloadDir)) walk(downloadDir);

  const findCandidate = (doc) => {
    const fname = doc.document_name ? path.basename(doc.document_name) : '';
    if (!fname) return null;

    // (1) Case-number-scoped exact match. This catches the most common
    //     scenario: user changed `court_download_dir` from D:\Download\法院文书
    //     to e.g. X:\法院文书 and moved the case subfolders. The file is now at
    //     `<newDir>/<case_number>/<document_name>` (possibly with an `_smsId`
    //     suffix that the auto-downloader appends).
    if (doc.case_number) {
      const caseDir = path.join(downloadDir, doc.case_number);
      if (fs.existsSync(caseDir)) {
        const fnameLc = fname.toLowerCase();
        const stemLc = fnameLc.replace(/\.pdf$/i, '');
        try {
          const entries = fs.readdirSync(caseDir);
          for (const ent of entries) {
            const entLc = ent.toLowerCase();
            if (!entLc.endsWith('.pdf')) continue;
            if (entLc === fnameLc) return path.join(caseDir, ent);
            // Tolerate the `_smsId` suffix: e.g. 传票.pdf ↔ 传票_12368.pdf
            const entStem = entLc.replace(/\.pdf$/i, '');
            if (entStem === stemLc || entStem.startsWith(stemLc + '_')) return path.join(caseDir, ent);
          }
        } catch (_) { /* unreadable case dir, fall through */ }
      }
    }

    // (2) Global exact match by basename.
    const exact = fileIndex.get(fname.toLowerCase());
    if (exact) return exact;
    // (3) Global fuzzy: match by basename without extension.
    const base = fname.replace(/\.pdf$/i, '').toLowerCase();
    for (const [key, p] of fileIndex) {
      const kb = path.basename(key).replace(/\.pdf$/i, '');
      if (kb.includes(base) || base.includes(kb)) return p;
    }
    return null;
  };

  for (const doc of docs) {
    if (doc.file_path && fs.existsSync(doc.file_path)) continue;
    const candidate = findCandidate(doc);
    if (candidate) {
      updateStmt.run(candidate, doc.id);
      repaired.push({
        id: doc.id,
        document_name: doc.document_name,
        old_path: doc.file_path,
        new_path: candidate,
      });
    } else {
      missing.push({
        id: doc.id,
        document_name: doc.document_name,
        file_path: doc.file_path,
      });
    }
  }

  db.close();
  return {
    total: docs.length,
    downloadDir,
    repaired,
    missing,
  };
}

/**
 * Return all court_documents whose file is missing on disk, joined with the
 * originating SMS so the caller can re-download from the embedded 12368 URL.
 *
 * Used by the "修复历史法院文书" feature: when a user changes the download
 * directory (e.g. from D:\Download\法院文书\ to X:\法院文书\), the file_path
 * field in the DB still points at the old location. The DB row will be
 * re-paired with the freshly downloaded file (which lands under the *new*
 * download directory) by running `verifyAndRepairCourtDocumentPaths`
 * afterwards.
 */
function getMissingCourtDocuments() {
  const db = getDb();
  const rows = db.prepare(`
    SELECT
      d.id,
      d.sms_id,
      d.original_url,
      d.document_name,
      d.case_number,
      d.file_path,
      d.source_type,
      s.content  AS sms_content,
      s.time     AS sms_time,
      s.number   AS sms_number
    FROM court_documents d
    LEFT JOIN sms s ON s.id = d.sms_id
  `).all();
  db.close();
  return rows.filter(r => !r.file_path || !fs.existsSync(r.file_path));
}

/**
 * Group court documents by case number, ordered by most recent download.
 * Documents without a case number are grouped under '未识别案号'.
 */
function getCourtDocumentGroups(limit = 200) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT
      COALESCE(NULLIF(case_number, ''), '未识别案号') AS case_number,
      COUNT(*) AS count,
      MAX(download_time) AS last_download
    FROM court_documents
    GROUP BY COALESCE(NULLIF(case_number, ''), '未识别案号')
    ORDER BY last_download DESC
    LIMIT ?
  `).all(limit);
  db.close();
  return rows;
}

/**
 * Get court documents for a specific case number.
 * Pass '未识别案号' to fetch documents without a case number.
 */
function getCourtDocumentsByCaseNumber(caseNumber, limit = 200) {
  const db = getDb();
  let rows;
  if (caseNumber === '未识别案号') {
    rows = db.prepare(
      "SELECT * FROM court_documents WHERE case_number IS NULL OR case_number = '' ORDER BY id DESC LIMIT ?"
    ).all(limit);
  } else {
    rows = db.prepare(
      'SELECT * FROM court_documents WHERE case_number = ? ORDER BY id DESC LIMIT ?'
    ).all(caseNumber, limit);
  }
  db.close();
  return rows;
}

/**
 * Search court documents by case number (fuzzy), document name or file path.
 */
function searchCourtDocumentsByCaseNumber(keyword, limit = 500) {
  const db = getDb();
  const like = `%${keyword}%`;
  const rows = db.prepare(`
    SELECT * FROM court_documents
    WHERE case_number LIKE ? OR document_name LIKE ? OR file_path LIKE ?
    ORDER BY id DESC
    LIMIT ?
  `).all(like, like, like, limit);
  db.close();
  return rows;
}

/**
 * Get 传票 (subpoena) PDF documents for a case number.
 */
function getSubpoenaDocumentsByCaseNumber(caseNumber, limit = 20) {
  const db = getDb();
  const rows = db.prepare(
    "SELECT * FROM court_documents WHERE case_number = ? AND document_name LIKE '%传票%' ORDER BY id DESC LIMIT ?"
  ).all(caseNumber, limit);
  db.close();
  return rows;
}

/**
 * All distinct case numbers, sorted (for manual assignment dropdown).
 */
function getAllCaseNumbers(limit = 1000) {
  const db = getDb();
  const rows = db.prepare(
    "SELECT DISTINCT case_number FROM court_documents WHERE case_number IS NOT NULL AND case_number != '' ORDER BY case_number LIMIT ?"
  ).all(limit);
  db.close();
  return rows.map(r => r.case_number);
}

/**
 * Manually assign/reassign a court document to a case number.
 */
function updateCourtDocumentCaseNumber(docId, caseNumber) {
  const db = getDb();
  db.prepare('UPDATE court_documents SET case_number = ? WHERE id = ?').run(caseNumber || null, docId);
  db.close();
}

function getCourtDocumentsBySms(smsId) {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM court_documents WHERE sms_id = ? ORDER BY id DESC').all(smsId);
  db.close();
  return rows;
}

function getCourtDocCountsBySms(smsIds) {
  if (!smsIds || smsIds.length === 0) return {};
  const db = getDb();
  const placeholders = smsIds.map(() => '?').join(',');
  const rows = db.prepare(
    `SELECT sms_id, COUNT(*) as count FROM court_documents WHERE sms_id IN (${placeholders}) GROUP BY sms_id`
  ).all(...smsIds);
  db.close();
  const map = {};
  for (const r of rows) map[r.sms_id] = r.count;
  return map;
}

/**
 * Court hearing (开庭日历) operations
 */

function addCourtHearing(data) {
  const db = getDb();
  const stmt = db.prepare(`
    INSERT INTO court_hearings (court_name, case_number, hearing_time, hearing_location, notes, source_type, source_sms_id, source_pdf_path)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const result = stmt.run(
    data.court_name,
    data.case_number,
    data.hearing_time,
    data.hearing_location || '',
    data.notes || '',
    data.source_type || 'manual',
    data.source_sms_id || null,
    data.source_pdf_path || ''
  );
  db.close();
  return result.lastInsertRowid;
}

function updateCourtHearing(id, data) {
  const db = getDb();
  const stmt = db.prepare(`
    UPDATE court_hearings
    SET court_name = ?, case_number = ?, hearing_time = ?, hearing_location = ?,
        notes = ?, source_type = ?, source_sms_id = ?, source_pdf_path = ?,
        updated_at = datetime('now')
    WHERE id = ?
  `);
  stmt.run(
    data.court_name,
    data.case_number,
    data.hearing_time,
    data.hearing_location || '',
    data.notes || '',
    data.source_type || 'manual',
    data.source_sms_id || null,
    data.source_pdf_path || '',
    id
  );
  db.close();
}

function deleteCourtHearing(id) {
  const db = getDb();
  const stmt = db.prepare('DELETE FROM court_hearings WHERE id = ?');
  stmt.run(id);
  db.close();
}

function getCourtHearings(limit = 100, offset = 0) {
  const db = getDb();
  const rows = db.prepare(
    'SELECT * FROM court_hearings ORDER BY hearing_time ASC LIMIT ? OFFSET ?'
  ).all(limit, offset);
  db.close();
  return rows;
}

function getCourtHearingsCount() {
  const db = getDb();
  const row = db.prepare('SELECT COUNT(*) as total FROM court_hearings').get();
  db.close();
  return row.total;
}

function getCourtHearingsByMonth(year, month) {
  const db = getDb();
  const ym = `${year}-${String(month).padStart(2, '0')}`;
  const rows = db.prepare(
    "SELECT * FROM court_hearings WHERE strftime('%Y-%m', hearing_time) = ? ORDER BY hearing_time ASC"
  ).all(ym);
  db.close();
  return rows;
}

function getUpcomingHearings(limit = 50) {
  const db = getDb();
  const rows = db.prepare(
    // hearing_time is stored as China local time, while SQLite's now is UTC.
    "SELECT * FROM court_hearings WHERE hearing_time >= datetime('now', '+8 hours') ORDER BY hearing_time ASC LIMIT ?"
  ).all(limit);
  db.close();
  return rows;
}

/**
 * Batch insert call records with dedup.
 * Uses a single transaction for performance.
 * @param {Array} callsArray - Array of call record objects
 * @returns {{ inserted: number, skipped: number }}
 */
function addCallsBatch(callsArray) {
  if (!callsArray || callsArray.length === 0) return { inserted: 0, skipped: 0 };
  const db = getDb();
  let inserted = 0;
  let skipped = 0;

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO calls (time, direction, number, duration, device_id, recording_file, android_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const transaction = db.transaction((records) => {
    for (const call of records) {
      const result = insertStmt.run(
        call.time || '',
        call.direction || '未知',
        call.number || '未知',
        call.duration || '0:00:00',
        call.device_id || '',
        call.recording_file || null,
        call.android_id || null
      );
      if (result.changes > 0) {
        inserted++;
      } else {
        skipped++;
      }
    }
  });

  transaction(callsArray);
  db.close();
  return { inserted, skipped };
}

/**
 * Batch insert SMS records with dedup.
 * Uses a single transaction for performance.
 * @param {Array} smsArray - Array of SMS record objects
 * @returns {{ inserted: number, skipped: number, newRecords: Array<{id: number, content: string}> }}
 */
function addSmsBatch(smsArray) {
  if (!smsArray || smsArray.length === 0) return { inserted: 0, skipped: 0, newRecords: [] };
  const db = getDb();
  let inserted = 0;
  let skipped = 0;
  const newRecords = [];

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO sms (time, direction, number, content, device_id, android_id)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const transaction = db.transaction((records) => {
    for (const sms of records) {
      const result = insertStmt.run(
        sms.time || '',
        sms.direction || '未知',
        sms.number || '未知',
        sms.content || '',
        sms.device_id || '',
        sms.android_id || null
      );
      if (result.changes > 0) {
        inserted++;
        newRecords.push({ id: result.lastInsertRowid, content: sms.content || '' });
      } else {
        skipped++;
      }
    }
  });

  transaction(smsArray);
  db.close();
  return { inserted, skipped, newRecords };
}

/**
 * Batch insert MMS records with dedup.
 * Uses a single transaction for performance.
 * @param {Array} mmsArray - Array of MMS record objects
 * @returns {{ inserted: number, skipped: number, newRecords: Array<{id: number, androidId: string}> }}
 */
function addMmsBatch(mmsArray) {
  if (!mmsArray || mmsArray.length === 0) return { inserted: 0, skipped: 0, newRecords: [] };
  const db = getDb();
  let inserted = 0;
  let skipped = 0;
  const newRecords = [];

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO mms (time, direction, number, subject, content, attachment_count, device_id, android_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const transaction = db.transaction((records) => {
    for (const mms of records) {
      const result = insertStmt.run(
        mms.time || '',
        mms.direction || '未知',
        mms.number || '',
        mms.subject || '',
        mms.content || '',
        mms.attachment_count || 0,
        mms.device_id || '',
        mms.android_id || null
      );
      if (result.changes > 0) {
        inserted++;
        newRecords.push({ id: result.lastInsertRowid, androidId: mms.android_id || null });
      } else {
        skipped++;
      }
    }
  });

  transaction(mmsArray);
  db.close();
  return { inserted, skipped, newRecords };
}

export {
  initDb,
  getSetting,
  setSetting,
  getAllSettings,
  addCall,
  getCalls,
  getCallsCount,
  getCallsByDevice,
  updateCallRecordingFile,
  addSms,
  getSms,
  getSmsCount,
  getSmsGroups,
  getSmsGroupsCount,
  getSmsByNumber,
  searchSms,
  pinSmsNumber,
  unpinSmsNumber,
  getSmsByDevice,
  addMms,
  getMms,
  getMmsCount,
  getMmsByDevice,
  updateMmsDetails,
  addMmsAttachment,
  getMmsAttachments,
  updateMmsAttachmentFilepath,
  addRule,
  updateRule,
  deleteRule,
  getRules,
  getRulesByDevice,
  setDeviceName,
  getDeviceName,
  getAllDeviceNames,
  getIosDevices,
  getIosDevice,
  upsertIosDevice,
  deleteIosDevice,
  addCourtDocument,
  updateCourtDocument,
  deleteCourtDocument,
  getCourtDocument,
  getCourtDocuments,
  getCourtDocumentsCount,
  verifyAndRepairCourtDocumentPaths,
  getMissingCourtDocuments,
  getCourtDocumentGroups,
  getCourtDocumentsByCaseNumber,
  searchCourtDocumentsByCaseNumber,
  getSubpoenaDocumentsByCaseNumber,
  getAllCaseNumbers,
  updateCourtDocumentCaseNumber,
  getCourtDocumentsBySms,
  getCourtDocCountsBySms,
  getCourtDocumentsBySource,
  getCourtDocumentGroupsBySource,
  getCourtDocumentsCountBySource,
  addCourtHearing,
  updateCourtHearing,
  deleteCourtHearing,
  getCourtHearings,
  getCourtHearingsCount,
  getCourtHearingsByMonth,
  getUpcomingHearings,
  addCallsBatch,
  addSmsBatch,
  addMmsBatch,
};
