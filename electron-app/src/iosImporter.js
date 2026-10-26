/**
 * iOS backup importer.
 * Reads an iTunes/Finder (MobileSync) backup folder, decrypts the SMS and
 * CallHistory databases (SQLCipher, key = SHA256(password)), and imports
 * records into the shared app database. Post-processing (court link
 * downloads, notifications) is identical to the Android pipeline.
 *
 * Event: 'progress' { phase, done, total }
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import plist from 'plist';
import Database from 'better-sqlite3-multiple-ciphers';
import { app, safeStorage } from 'electron';
import {
  SMS_DB_HASHES, CALL_HISTORY_HASHES, MEDIA_DIR_HASH,
  pickExistingFile, assembleSmsMessages, parseCallRecords,
} from './ios/parser.js';
import {
  addCallsBatch, addSmsBatch, addMmsBatch, addMmsAttachment,
  upsertIosDevice,
} from './database.js';
import { processSmsCourtLinks } from './courtPdfDownloader.js';

/** iOS backup SQLCipher key: 'x' + SHA256(password utf8) hex */
export function sqlcipherKey(password) {
  return 'x' + crypto.createHash('sha256').update(String(password), 'utf8').digest('hex');
}

/**
 * Default iTunes/Finder backup root directories for the current OS.
 * Each returned path is a folder that (if present) contains one subfolder
 * per device udid. Users can still point the wizard at a custom location.
 */
export function defaultBackupRoots() {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return [path.join(home, 'Library', 'Application Support', 'MobileSync', 'Backup')];
  }
  if (process.platform === 'win32') {
    const roots = [path.join(home, 'AppData', 'Roaming', 'Apple Computer', 'MobileSync', 'Backup')];
    // Older iTunes versions sometimes stored backups under Local.
    roots.push(path.join(home, 'AppData', 'Local', 'Apple Computer', 'MobileSync', 'Backup'));
    return roots;
  }
  // Linux (third-party tools such as idevicebackup): conventional location.
  return [path.join(home, '.local', 'share', 'MobileSync', 'Backup')];
}

/** Encrypt a backup password for the settings table (DPAPI via safeStorage). */
export function encryptPassword(password) {
  if (!password) return '';
  if (safeStorage.isEncryptionAvailable()) {
    return 'enc:' + safeStorage.encryptString(password).toString('base64');
  }
  return 'b64:' + Buffer.from(password, 'utf8').toString('base64');
}

export function decryptPassword(stored) {
  if (!stored) return '';
  try {
    if (stored.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(stored.slice(4), 'base64'));
    if (stored.startsWith('b64:')) return Buffer.from(stored.slice(4), 'base64').toString('utf8');
    return stored;
  } catch {
    return '';
  }
}

function openBackupDb(file, password, readonly = true) {
  const db = new Database(file, readonly ? { readonly: true } : {});
  db.pragma("cipher = 'SQLCipher'");
  db.pragma(`key = "${sqlcipherKey(password)}"`);
  return db;
}

/**
 * Scan a backup root (e.g. %LOCALAPPDATA%\Apple\MobileSync\Backup) for
 * device backup folders. A valid folder is named with a 40-hex UDID.
 * @returns {Array<{udid, path, hasManifest, hasSms, hasCallHistory, hasMedia}>}
 */
export function scanBackupDevices(backupRoot) {
  const out = [];
  if (!backupRoot || !fs.existsSync(backupRoot)) return out;
  for (const entry of fs.readdirSync(backupRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (!/^[0-9a-fA-F]{40}$/.test(entry.name)) continue;
    const p = path.join(backupRoot, entry.name);
    let files = [];
    try { files = fs.readdirSync(p); } catch { continue; }
    const fileSet = new Set(files);
    out.push({
      udid: entry.name,
      path: p,
      hasManifest: fileSet.has('Manifest.plist'),
      hasSms: Boolean(pickExistingFile(SMS_DB_HASHES, fileSet)),
      hasCallHistory: Boolean(pickExistingFile(CALL_HISTORY_HASHES, fileSet)),
      hasMedia: fs.existsSync(path.join(p, MEDIA_DIR_HASH)),
    });
  }
  return out.sort((a, b) => a.udid.localeCompare(b.udid));
}

/**
 * Verify the backup password by trial-opening the SMS database.
 * @returns {{ ok: boolean, error?: string, smsCount?: number, callCount?: number,
 *             iosVersion?: string, deviceName?: string }}
 */
export function verifyBackup(backupDir, password) {
  try {
    const files = fs.readdirSync(backupDir);
    const fileSet = new Set(files);
    const smsFile = path.join(backupDir, pickExistingFile(SMS_DB_HASHES, fileSet) || '');
    if (!fs.existsSync(smsFile)) {
      return { ok: false, error: '备份中未找到短信数据库（SMS.db）' };
    }
    let iosVersion = null;
    let deviceName = null;
    try {
      const manifest = plist.parse(fs.readFileSync(path.join(backupDir, 'Manifest.plist'), 'utf8'));
      iosVersion = manifest['System Version Key'] || null;
      deviceName = manifest['Device Name Key'] || null;
    } catch { /* manifest optional */ }
    const db = openBackupDb(smsFile, password);
    const smsCount = db.prepare('SELECT COUNT(*) AS n FROM sms').get().n;
    let callCount = 0;
    const callFile = path.join(backupDir, pickExistingFile(CALL_HISTORY_HASHES, fileSet) || '');
    if (fs.existsSync(callFile)) {
      const cdb = openBackupDb(callFile, password);
      try {
        callCount = cdb.prepare('SELECT COUNT(*) AS n FROM sms').get().n;
      } finally { cdb.close(); }
    }
    db.close();
    return { ok: true, smsCount, callCount, iosVersion, deviceName };
  } catch (e) {
    return { ok: false, error: '密码错误或备份文件已损坏: ' + (e && e.message ? e.message : e) };
  }
}

const CALL_DIR_CN = { incoming: '呼入', outgoing: '呼出', missed: '未接', other: '其他' };
const SMS_DIR_CN = { in: '接收', out: '发送' };

/**
 * Orchestrates one import run. Emits 'progress' and 'courtDocsArrived'.
 */
export class IosImporter extends EventEmitter {
  constructor() {
    super();
    this.cancelled = false;
  }

  cancel() {
    this.cancelled = true;
  }

  /**
   * Run the import.
   * @param {{backupDir: string, udid: string, password: string,
   *          options?: {importSms?: boolean, importCalls?: boolean, processCourtLinks?: boolean}}} params
   */
  async import({ backupDir, udid, password, options = {} } = {}) {
    const opts = {
      importSms: options.importSms !== false,
      importCalls: options.importCalls !== false,
      processCourtLinks: options.processCourtLinks !== false,
    };
    const report = {
      udid,
      startedAt: new Date().toISOString(),
      cancelled: false,
      calls: { inserted: 0, skipped: 0 },
      sms: { inserted: 0, skipped: 0 },
      mms: { inserted: 0, skipped: 0, attachments: 0 },
      errors: [],
    };
    const emitProgress = (phase, done, total) =>
      this.emit('progress', { phase, done, total });
    return this._run({ backupDir, udid, password, opts, report, emitProgress });
  }

  async _run({ backupDir, udid, password, opts, report, emitProgress }) {
    try {
      const files = new Set(fs.readdirSync(backupDir));
      const smsFile = path.join(backupDir, pickExistingFile(SMS_DB_HASHES, files) || '');
      const callFile = path.join(backupDir, pickExistingFile(CALL_HISTORY_HASHES, files) || '');
      let iosVersion = null;
      let deviceName = null;
      try {
        const manifest = plist.parse(fs.readFileSync(path.join(backupDir, 'Manifest.plist'), 'utf8'));
        iosVersion = manifest['System Version Key'] || null;
        deviceName = manifest['Device Name Key'] || null;
      } catch { /* manifest optional */ }

      let newSmsRecords = [];
      let newMmsRecords = [];
      const mediaDir = path.join(backupDir, MEDIA_DIR_HASH);
      if (opts.importSms) {
        if (!fs.existsSync(smsFile)) {
          report.errors.push('备份中未找到短信数据库');
        } else {
          const db = openBackupDb(smsFile, password);
          let rows = [];
          let mmstblRows = [];
          try {
            rows = db.prepare(
              'SELECT ROWID, TEXT, GUID, DATE, IS_FROM_ME, ADDRESS, CHIS, HANDLER, TYPE FROM sms'
            ).all();
            mmstblRows = db.prepare(
              'SELECT ROWID2, GUID, MMSTYPE, NAME, MIMEPART, FILENAME, DATA FROM mmstbl'
            ).all();
          } finally { db.close(); }
          const messages = assembleSmsMessages(rows);
          const mmsByRow = new Map();
          for (const m of mmstblRows) {
            const k = Number(m.ROWID2);
            if (!mmsByRow.has(k)) mmsByRow.set(k, []);
            mmsByRow.get(k).push(m);
          }
          const smsRows = [];
          const mmsRows = [];
          for (const msg of messages) {
            const common = {
              time: msg.dateIso || new Date().toISOString(),
              direction: SMS_DIR_CN[msg.direction] || '接收',
              number: msg.address || '未知',
              device_id: udid,
              android_id: msg.guid || 'row' + msg.rid,
            };
            const parts = mmsByRow.get(msg.rid);
            if (parts && parts.length > 0) {
              mmsRows.push({ ...common, content: msg.text, _parts: parts });
            } else {
              smsRows.push({ ...common, content: msg.text });
            }
          }
          const BATCH = 500;
          for (let i = 0; i < smsRows.length; i += BATCH) {
            if (this.cancelled) break;
            const slice = smsRows.slice(i, i + BATCH);
            const res = addSmsBatch(slice);
            report.sms.inserted += res.inserted;
            report.sms.skipped += res.skipped;
            const smsByAndroid = new Map(slice.map(r => [r.android_id, r]));
            for (const nr of res.newRecords) {
              const src = smsByAndroid.get(nr.androidId);
              // P1-1（修复轮 2）：携带 time（= src.time，msg.dateIso ISO 串）供文书任务时效门控
              if (src) newSmsRecords.push({ id: nr.id, content: src.content, number: src.number, time: src.time ?? null });
            }
            emitProgress('sms', Math.min(i + BATCH, smsRows.length), smsRows.length);
          }
          for (let i = 0; i < mmsRows.length; i += BATCH) {
            if (this.cancelled) break;
            const slice = mmsRows.slice(i, i + BATCH);
            const res = addMmsBatch(slice.map(m => ({ ...m, attachment_count: m._parts.length })));
            report.mms.inserted += res.inserted;
            report.mms.skipped += res.skipped;
            const mmsByAndroid = new Map(slice.map(r => [r.android_id, r]));
            for (const saved of res.newRecords) {
              const src = mmsByAndroid.get(saved.androidId);
              if (!src) continue; // skipped (already existed)
              const attDir = path.join(app.getPath('userData'), 'ios_attachments', udid, String(saved.id));
              fs.mkdirSync(attDir, { recursive: true });
              let attCount = 0;
              for (let a = 0; a < src._parts.length; a++) {
                const part = src._parts[a];
                const rawName = String(part.FILENAME || '').replace(/[\/:*?"<>|]/g, '_').slice(0, 120);
                const filename = rawName || `part-${a}`;
                const dest = path.join(attDir, `${a}-${filename}`);
                let ok = false;
                if (part.DATA) {
                  fs.writeFileSync(dest, part.DATA);
                  ok = true;
                } else if (rawName && mediaDir && fs.existsSync(path.join(mediaDir, rawName))) {
                  fs.copyFileSync(path.join(mediaDir, rawName), dest);
                  ok = true;
                }
                if (!ok) continue;
                const size = fs.statSync(dest).size;
                addMmsAttachment({
                  mms_id: saved.id,
                  part_id: part.GUID || '',
                  content_type: String(part.NAME || '').toLowerCase(),
                  filename,
                  filepath: dest,
                  file_size: size,
                });
                attCount++;
              }
              report.mms.attachments += attCount;
              // P1-1（修复轮 2）：同 SMS 增量行，携带 time 供时效门控
              newMmsRecords.push({ id: saved.id, content: src.content, number: src.number, time: src.time ?? null });
            }
            emitProgress('mms', Math.min(i + BATCH, mmsRows.length), mmsRows.length);
          }
        }
      }

      if (opts.importCalls) {
        if (!fs.existsSync(callFile)) {
          report.errors.push('备份中未找到通话记录数据库');
        } else {
          const cdb = openBackupDb(callFile, password);
          let callRows = [];
          try {
            callRows = cdb.prepare(
              'SELECT GUID, CALLTYPE, NUMBER, STARTED, DURATION FROM sms'
            ).all();
          } finally { cdb.close(); }
          const parsed = parseCallRecords(callRows);
          const callRowsOut = parsed.map(c => ({
            time: c.startedAt || new Date().toISOString(),
            direction: CALL_DIR_CN[c.direction] || '其他',
            number: c.number,
            duration: c.duration || '0s',
            device_id: udid,
            android_id: c.guid || null,
          }));
          const BATCH = 500;
          for (let i = 0; i < callRowsOut.length; i += BATCH) {
            if (this.cancelled) break;
            const slice = callRowsOut.slice(i, i + BATCH);
            const res = addCallsBatch(slice);
            report.calls.inserted += res.inserted;
            report.calls.skipped += res.skipped;
            emitProgress('calls', Math.min(i + BATCH, callRowsOut.length), callRowsOut.length);
          }
        }
      }

      emitProgress('court', 0, newSmsRecords.length + newMmsRecords.length);
      if (opts.processCourtLinks) {
        const allNew = [...newSmsRecords, ...newMmsRecords];
        let done = 0;
        for (const rec of allNew) {
          if (this.cancelled) break;
          if (!rec.content || !/\bzxfw\.court\.gov\.cn\b/.test(rec.content)) {
            done++;
            continue;
          }
          const docCount = await new Promise((resolve) => {
            let count = 0;
            // P1-1（修复轮 2）：iOS 全量导入＝批量路径——notify:false + smsTime
            // 时效门控（陈年链接静默回落旧行为＝仅 console log，不落占位/不发通知）
            processSmsCourtLinks(rec.id, rec.content, udid, (evt) => {
              count = evt.count || 0;
              this.emit('courtDocsArrived', { ...evt, deviceId: udid });
              resolve(count);
            }, { notify: false, smsTime: rec.time ?? null }).catch(() => resolve(0));
          });
          done++;
          emitProgress('court', done, allNew.length);
        }
      }

      if (this.cancelled) report.cancelled = true;
      upsertIosDevice(udid, {
        ios_version: iosVersion,
        device_name: deviceName,
        backup_dir: backupDir,
        last_sms_count: report.sms.inserted + report.sms.skipped || null,
        last_call_count: report.calls.inserted + report.calls.skipped || null,
      });
      report.finishedAt = new Date().toISOString();
      this.emit('done', report);
      return report;
    } catch (e) {
      report.errors.push(String((e && e.message) || e));
      report.finishedAt = new Date().toISOString();
      this.emit('done', report);
      return report;
    }
  }
}

export default IosImporter;
