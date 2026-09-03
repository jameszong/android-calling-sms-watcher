/**
 * SyncManager - Historical data sync engine
 * Fetches ALL call/SMS/MMS records from Android device and batch-inserts
 * into local database with deduplication.
 */

import { exec } from 'child_process';
import { promisify } from 'util';
import path from 'node:path';
import fs from 'node:fs';
import { app } from 'electron';
import { EventEmitter } from 'events';
import { addCallsBatch, addSmsBatch, addMmsBatch, addMmsAttachment, updateMmsAttachmentFilepath, updateMmsDetails, addCourtDocument, getSetting } from './database.js';
import { checkAndProcessCourtLinks, extractCaseNumber } from './courtPdfDownloader.js';
import { runAdbExecOut } from './adb.js';

const execAsync = promisify(exec);

class SyncManager extends EventEmitter {
  constructor(serial) {
    super();
    this.serial = serial;
    this.cancelled = false;
    this.running = false;
  }

  /**
   * Cancel an in-progress sync
   */
  cancel() {
    this.cancelled = true;
    console.log(`[Sync:${this.serial}] Cancellation requested`);
  }

  /**
   * Run an adb shell command with proper quoting for content queries
   */
  async runShellCommand(cmd) {
    try {
      const { stdout, stderr } = await execAsync(cmd, {
        timeout: 30000,
        maxBuffer: 50 * 1024 * 1024, // 50MB buffer for large content query outputs
        windowsHide: true,
        encoding: 'utf8',
      });
      return { success: true, output: stdout || stderr };
    } catch (error) {
      return { success: false, output: error.message };
    }
  }

  /**
   * Main entry point: sync all data types
   */
  async syncAll() {
    if (this.running) {
      throw new Error('Sync already in progress');
    }
    this.running = true;
    this.cancelled = false;

    const summary = { calls: { inserted: 0, skipped: 0 }, sms: { inserted: 0, skipped: 0, pdfCount: 0 }, mms: { inserted: 0, skipped: 0 } };

    try {
      // Phase 1: Sync call logs
      console.log(`[Sync:${this.serial}] Phase 1: Syncing call logs...`);
      const callResult = await this.syncCalls();
      summary.calls = callResult;
      if (this.cancelled) { summary.cancelled = true; return summary; }

      // Phase 2: Sync SMS
      console.log(`[Sync:${this.serial}] Phase 2: Syncing SMS...`);
      const smsResult = await this.syncSms();
      summary.sms = smsResult;
      if (this.cancelled) { summary.cancelled = true; return summary; }

      // Phase 3: Sync MMS
      console.log(`[Sync:${this.serial}] Phase 3: Syncing MMS...`);
      const mmsResult = await this.syncMms();
      summary.mms = mmsResult;
      if (this.cancelled) { summary.cancelled = true; return summary; }

      console.log(`[Sync:${this.serial}] Sync completed:`, summary);
    } catch (error) {
      console.error(`[Sync:${this.serial}] Sync error:`, error);
      this.emit('error', error.message);
      summary.error = error.message;
    } finally {
      this.running = false;
    }

    this.emit('completed', summary);
    return summary;
  }

  /**
   * Sync all call logs from the device
   */
  async syncCalls() {
    const cmd = this.serial
      ? `adb -s ${this.serial} shell "content query --uri content://call_log/calls --projection _id:date:type:number:duration --sort 'date ASC'"`
      : `adb shell "content query --uri content://call_log/calls --projection _id:date:type:number:duration --sort 'date ASC'"`;

    this.emit('progress', { phase: 'calls', current: 0, total: 0 });

    const { success, output } = await this.runShellCommand(cmd);
    if (!success || !output) {
      console.log(`[Sync:${this.serial}] No call log data or query failed`);
      this.emit('progress', { phase: 'calls', current: 0, total: 0 });
      return { inserted: 0, skipped: 0 };
    }

    const records = this.parseCallLogs(output);
    if (records.length === 0) {
      this.emit('progress', { phase: 'calls', current: 0, total: 0 });
      return { inserted: 0, skipped: 0 };
    }

    this.emit('progress', { phase: 'calls', current: 0, total: records.length });

    // Batch insert in chunks of 1000
    const BATCH_SIZE = 1000;
    let totalInserted = 0;
    let totalSkipped = 0;

    for (let i = 0; i < records.length; i += BATCH_SIZE) {
      if (this.cancelled) break;
      const batch = records.slice(i, i + BATCH_SIZE);
      const result = addCallsBatch(batch);
      totalInserted += result.inserted;
      totalSkipped += result.skipped;
      this.emit('progress', { phase: 'calls', current: Math.min(i + BATCH_SIZE, records.length), total: records.length });
    }

    console.log(`[Sync:${this.serial}] Calls: ${totalInserted} inserted, ${totalSkipped} skipped`);
    return { inserted: totalInserted, skipped: totalSkipped };
  }

  /**
   * Sync all SMS records from the device
   */
  async syncSms() {
    const cmd = this.serial
      ? `adb -s ${this.serial} shell "content query --uri content://sms --projection _id:date:type:address:body --sort 'date ASC'"`
      : `adb shell "content query --uri content://sms --projection _id:date:type:address:body --sort 'date ASC'"`;

    this.emit('progress', { phase: 'sms', current: 0, total: 0 });

    const { success, output } = await this.runShellCommand(cmd);
    if (!success || !output) {
      console.log(`[Sync:${this.serial}] No SMS data or query failed`);
      this.emit('progress', { phase: 'sms', current: 0, total: 0 });
      return { inserted: 0, skipped: 0, pdfCount: 0 };
    }

    const records = this.parseSmsLogs(output);
    if (records.length === 0) {
      this.emit('progress', { phase: 'sms', current: 0, total: 0 });
      return { inserted: 0, skipped: 0, pdfCount: 0 };
    }

    this.emit('progress', { phase: 'sms', current: 0, total: records.length });

    // Batch insert in chunks of 500 (SMS content can be larger)
    const BATCH_SIZE = 500;
    let totalInserted = 0;
    let totalSkipped = 0;
    let totalPdfCount = 0;

    for (let i = 0; i < records.length; i += BATCH_SIZE) {
      if (this.cancelled) break;
      const batch = records.slice(i, i + BATCH_SIZE);
      const result = addSmsBatch(batch);
      totalInserted += result.inserted;
      totalSkipped += result.skipped;

      // For new SMS records, check for court PDF links
      if (result.newRecords && result.newRecords.length > 0) {
        for (const { id: smsId, content } of result.newRecords) {
          if (content) {
            const pdfCount = await this.processCourtLinksForSms(smsId, content);
            totalPdfCount += pdfCount;
          }
        }
      }

      this.emit('progress', {
        phase: 'sms',
        current: Math.min(i + BATCH_SIZE, records.length),
        total: records.length,
        pdfCount: totalPdfCount,
      });

      // Small delay between batches to avoid hammering the device
      await this._sleep(100);
    }

    console.log(`[Sync:${this.serial}] SMS: ${totalInserted} inserted, ${totalSkipped} skipped, ${totalPdfCount} PDFs`);
    return { inserted: totalInserted, skipped: totalSkipped, pdfCount: totalPdfCount };
  }

  /**
   * Sync all MMS records from the device.
   * Phase 1: Batch fetch all MMS headers, batch insert.
   * Phase 2: For new MMS, fetch addr + parts + download attachments.
   */
  async syncMms() {
    const cmd = this.serial
      ? `adb -s ${this.serial} shell "content query --uri content://mms --projection _id:sub:date:msg_box --sort 'date ASC'"`
      : `adb shell "content query --uri content://mms --projection _id:sub:date:msg_box --sort 'date ASC'"`;

    this.emit('progress', { phase: 'mms', current: 0, total: 0 });

    const { success, output } = await this.runShellCommand(cmd);
    if (!success || !output) {
      console.log(`[Sync:${this.serial}] No MMS data or query failed`);
      this.emit('progress', { phase: 'mms', current: 0, total: 0 });
      return { inserted: 0, skipped: 0 };
    }

    // Phase 1: Parse all headers and batch insert
    const headers = this.parseMmsLogs(output);
    if (headers.length === 0) {
      this.emit('progress', { phase: 'mms', current: 0, total: 0 });
      return { inserted: 0, skipped: 0 };
    }

    this.emit('progress', { phase: 'mms', current: 0, total: headers.length });

    // Build records from headers (direction/number/attachment_count filled later)
    const mmsRecords = headers.map(h => ({
      time: h.date || '',
      direction: '接收', // Will be updated after addr query
      number: '',        // Will be updated after addr query
      subject: h.subject || '',
      content: '',       // Will be updated after parts query
      attachment_count: 0, // Will be updated
      device_id: this.serial,
      android_id: h.android_id || null,
    }));

    const batchResult = addMmsBatch(mmsRecords);
    console.log(`[Sync:${this.serial}] MMS headers: ${batchResult.inserted} inserted, ${batchResult.skipped} skipped`);

    // Phase 2: For new MMS records, fetch full details (addr + parts + attachments)
    if (batchResult.newRecords && batchResult.newRecords.length > 0) {
      const totalNew = batchResult.newRecords.length;
      for (let i = 0; i < totalNew; i++) {
        if (this.cancelled) break;

        const { id: dbId, androidId } = batchResult.newRecords[i];
        try {
          await this.fetchAndUpdateMmsDetails(dbId, androidId);
        } catch (e) {
          console.error(`[Sync:${this.serial}] Error fetching MMS details for id=${androidId}:`, e.message);
        }

        this.emit('progress', { phase: 'mms', current: i + 1, total: totalNew, detailFetch: true });
        // Rate limit: delay between MMS detail fetches
        await this._sleep(200);
      }
    }

    this.emit('progress', { phase: 'mms', current: headers.length, total: headers.length });
    return { inserted: batchResult.inserted, skipped: batchResult.skipped };
  }

  /**
   * Fetch full MMS details (addr, parts, attachments) and update the DB record.
   * This mirrors the logic in DeviceMonitor.fetchAndSaveMmsLog but is adapted for sync.
   */
  async fetchAndUpdateMmsDetails(dbId, mmsId) {
    // Query address
    const addrRes = await this.queryMmsAddr(mmsId);
    let number = '';
    let direction = '接收';
    if (addrRes.success) {
      const addr = this.parseMmsAddr(addrRes.output);
      if (addr) {
        number = addr.number;
        direction = addr.direction;
      }
    }

    // Query parts
    const partsRes = await this.queryMmsParts(mmsId);
    let textContent = '';
    const attachments = [];
    if (partsRes.success) {
      const parsed = this.parseMmsParts(partsRes.output);
      textContent = parsed.textContent;
      attachments.push(...parsed.attachments);
    }

    // Update MMS record with full details
    updateMmsDetails(dbId, {
      direction,
      number,
      content: textContent,
      attachment_count: attachments.length,
    });

    // Save attachments and download files
    for (const att of attachments) {
      const attId = addMmsAttachment({
        mms_id: dbId,
        part_id: att.partId,
        content_type: att.contentType,
        filename: att.filename,
        filepath: null,
        file_size: 0,
      });

      // Download attachment
      try {
        const fileInfo = await this.downloadMmsAttachment(att.partId, att.contentType, att.filename);
        if (fileInfo) {
          updateMmsAttachmentFilepath(attId, fileInfo.filepath, fileInfo.fileSize);
        }
      } catch (e) {
        console.error(`[Sync:${this.serial}] MMS attachment download error:`, e.message);
      }
    }
  }

  /**
   * Query MMS address
   */
  async queryMmsAddr(mmsId) {
    const cmd = this.serial
      ? `adb -s ${this.serial} shell "content query --uri content://mms/${mmsId}/addr"`
      : `adb shell "content query --uri content://mms/${mmsId}/addr"`;
    return await this.runShellCommand(cmd);
  }

  /**
   * Query MMS parts
   */
  async queryMmsParts(mmsId) {
    const cmd = this.serial
      ? `adb -s ${this.serial} shell "content query --uri content://mms/part --projection _id:mid:ct:text:_data:fn --where 'mid=${mmsId}'"`
      : `adb shell "content query --uri content://mms/part --projection _id:mid:ct:text:_data:fn --where 'mid=${mmsId}'"`;
    return await this.runShellCommand(cmd);
  }

  /**
   * Parse MMS address output
   */
  parseMmsAddr(output) {
    for (const line of output.split('\n')) {
      if (line.includes('address=')) {
        const addrMatch = line.match(/address=(\S+)/);
        const typeMatch = line.match(/type=(\d+)/);
        if (addrMatch) {
          const number = addrMatch[1].replace(/,/g, '');
          const addrType = typeMatch ? parseInt(typeMatch[1], 10) : 137;
          return {
            number,
            direction: addrType === 151 ? '发送' : '接收',
          };
        }
      }
    }
    return null;
  }

  /**
   * Parse MMS parts output
   */
  parseMmsParts(output) {
    let textContent = '';
    const attachments = [];

    for (const line of output.split('\n')) {
      if (!line.startsWith('Row:')) continue;

      const data = {};
      const parts = line.replace(/^Row: \d+ /, '').split(', ');
      for (const p of parts) {
        const eqIdx = p.indexOf('=');
        if (eqIdx > 0) {
          data[p.slice(0, eqIdx).trim()] = p.slice(eqIdx + 1).trim();
        }
      }

      const ct = (data.ct || '').toLowerCase();

      if (ct === 'text/plain' || ct === 'text/html') {
        if (data.text && data.text !== 'null') {
          if (textContent) textContent += '\n';
          textContent += data.text;
        }
        continue;
      }

      if (ct === 'application/smil') {
        continue;
      }

      const partId = data._id || '';
      const _data = (data._data || '').trim();
      const fn = (data.fn || '').trim() || `part_${partId}`;
      attachments.push({
        partId,
        contentType: ct || 'application/octet-stream',
        filename: fn,
        _dataPath: _data !== 'null' && _data !== '' ? _data : null,
      });
    }

    return { textContent, attachments };
  }

  /**
   * Download an MMS attachment
   */
  async downloadMmsAttachment(partId, contentType, filename) {
    const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_') || `part_${partId}`;
    const ext = this._extFromMime(contentType);
    const fileName = `${partId}_${safeName}${ext}`;

    const mmsDir = path.join(app.getPath('userData'), 'mms_attachments');
    if (!fs.existsSync(mmsDir)) {
      fs.mkdirSync(mmsDir, { recursive: true });
    }
    const destPath = path.join(mmsDir, fileName);

    try {
      // Use binary-safe exec-out to avoid UTF-8 encoding corruption
      const { success, data } = await runAdbExecOut(this.serial, [
        'content', 'read', '--uri', `content://mms/part/${partId}`,
      ]);
      if (!success || !data || data.length < 50) {
        console.log(`[Sync:${this.serial}] MMS attachment ${partId}: empty or failed, skipped`);
        return null;
      }
      fs.writeFileSync(destPath, data);
      const stats = fs.statSync(destPath);
      console.log(`[Sync:${this.serial}] MMS attachment saved: ${destPath} (${stats.size} bytes)`);
      return { filepath: destPath, fileSize: stats.size };
    } catch (e) {
      console.error(`[Sync:${this.serial}] Download MMS attachment ${partId} failed:`, e.message);
      return null;
    }
  }

  /**
   * Guess file extension from MIME type
   */
  _extFromMime(ct) {
    const map = {
      'image/jpeg': '.jpg',
      'image/png': '.png',
      'image/gif': '.gif',
      'image/webp': '.webp',
      'video/mp4': '.mp4',
      'video/3gpp': '.3gp',
      'audio/mp3': '.mp3',
      'audio/mpeg': '.mp3',
      'audio/ogg': '.ogg',
      'audio/amr': '.amr',
      'text/plain': '.txt',
      'text/html': '.html',
      'application/octet-stream': '.bin',
    };
    return map[ct] || '.bin';
  }

  /**
   * Process court PDF links for an SMS during sync.
   * Downloads PDFs and records in DB.
   */
  async processCourtLinksForSms(smsId, smsContent) {
    const enabled = getSetting('court_enabled', 'false');
    if (enabled !== 'true') {
      return 0;
    }

    const downloadDir = getSetting('court_download_dir', '') ||
      path.join(app.getPath('userData'), 'court_downloads');

    const caseNumber = extractCaseNumber(smsContent);
    if (caseNumber) {
      console.log(`[Sync:${this.serial}] Case number detected: ${caseNumber}`);
    }

    console.log(`[Sync:${this.serial}] Checking for court PDF links in SMS #${smsId}...`);

    try {
      const downloadedFiles = await checkAndProcessCourtLinks(smsContent, downloadDir, caseNumber, smsId);
      if (downloadedFiles.length === 0) {
        return 0;
      }

      const now = new Date().toISOString();
      for (const file of downloadedFiles) {
        addCourtDocument({
          sms_id: smsId,
          original_url: file.originalUrl,
          document_name: file.name,
          file_path: file.filePath,
          file_size: file.fileSize,
          download_time: now,
          status: 'completed',
        });
      }

      console.log(`[Sync:${this.serial}] Downloaded ${downloadedFiles.length} court PDF(s) for SMS #${smsId}`);
      return downloadedFiles.length;
    } catch (e) {
      console.error(`[Sync:${this.serial}] Court PDF processing error:`, e.message);
      return 0;
    }
  }

  // ==================== Parsing Functions ====================

  /**
   * Parse ALL call log rows from content query output.
   * Returns array of call record objects.
   */
  parseCallLogs(output) {
    if (!output) return [];
    const records = [];

    for (const line of output.split('\n')) {
      if (!line.startsWith('Row:')) continue;

      const dataStr = line.replace(/^Row: \d+ /, '');
      const parts = dataStr.split(',');
      const logData = {};

      for (const part of parts) {
        if (part.includes('=')) {
          const [k, v] = part.split('=', 2);
          logData[k.trim()] = v.trim();
        }
      }

      // Format time
      let formattedTime = '';
      if (logData.date) {
        const timestamp = parseInt(logData.date, 10);
        if (!isNaN(timestamp)) {
          formattedTime = new Date(timestamp).toISOString();
        }
      }

      // Format direction
      let direction = '未知';
      if (logData.type) {
        const typeMap = { '1': '呼入', '2': '呼出', '3': '未接', '5': '拒接' };
        direction = typeMap[logData.type] || `其他(${logData.type})`;
      }

      // Format duration
      let formattedDuration = '0:00:00';
      if (logData.duration) {
        const durSeconds = parseInt(logData.duration, 10);
        if (!isNaN(durSeconds)) {
          const m = Math.floor(durSeconds / 60);
          const s = durSeconds % 60;
          const h = Math.floor(m / 60);
          const min = m % 60;
          formattedDuration = `${h}:${min.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
        }
      }

      records.push({
        time: formattedTime || new Date().toISOString(),
        direction,
        number: logData.number || '未知',
        duration: formattedDuration,
        device_id: this.serial,
        recording_file: null,
        android_id: logData._id || null,
      });
    }

    return records;
  }

  /**
   * Parse ALL SMS rows from content query output.
   * Returns array of SMS record objects.
   */
  parseSmsLogs(output) {
    if (!output) return [];
    const records = [];

    for (const line of output.split('\n')) {
      if (!line.startsWith('Row:')) continue;

      const dataStr = line.replace(/^Row: \d+ /, '');
      const match = dataStr.match(/date=(.*?), type=(.*?), address=(.*?), body=(.*)/);

      if (match) {
        const logData = {
          date: match[1].trim(),
          type: match[2].trim(),
          number: match[3].trim(),
          body: match[4].trim(),
        };

        // Also try to extract _id from the original data string
        const idMatch = dataStr.match(/_id=(\d+)/);
        logData._id = idMatch ? idMatch[1] : null;

        // Format time
        let formattedTime = '';
        const timestamp = parseInt(logData.date, 10);
        if (!isNaN(timestamp)) {
          formattedTime = new Date(timestamp).toISOString();
        }

        // Format direction
        const typeMap = { '1': '接收', '2': '发送' };
        const direction = typeMap[logData.type] || `其他(${logData.type})`;

        records.push({
          time: formattedTime || new Date().toISOString(),
          direction,
          number: logData.number || '未知',
          content: logData.body || '',
          device_id: this.serial,
          android_id: logData._id || null,
        });
      } else {
        // Fallback: try to parse key=value pairs generically
        const data = {};
        const parts = dataStr.split(', ');
        for (const p of parts) {
          const eqIdx = p.indexOf('=');
          if (eqIdx > 0) {
            data[p.slice(0, eqIdx).trim()] = p.slice(eqIdx + 1).trim();
          }
        }

        if (data.date && data.address) {
          let formattedTime = '';
          const timestamp = parseInt(data.date, 10);
          if (!isNaN(timestamp)) {
            formattedTime = new Date(timestamp).toISOString();
          }

          const typeMap = { '1': '接收', '2': '发送' };
          const direction = typeMap[data.type] || `其他(${data.type})`;

          records.push({
            time: formattedTime || new Date().toISOString(),
            direction,
            number: data.address || '未知',
            content: data.body || '',
            device_id: this.serial,
            android_id: data._id || null,
          });
        }
      }
    }

    return records;
  }

  /**
   * Parse ALL MMS header rows from content query output.
   * Returns array of { android_id, date, subject, msg_box } objects.
   */
  parseMmsLogs(output) {
    if (!output) return [];
    const headers = [];

    for (const line of output.split('\n')) {
      if (!line.startsWith('Row:')) continue;

      const data = {};
      const parts = line.replace(/^Row: \d+ /, '').split(', ');
      for (const p of parts) {
        const eqIdx = p.indexOf('=');
        if (eqIdx > 0) {
          data[p.slice(0, eqIdx).trim()] = p.slice(eqIdx + 1).trim();
        }
      }

      let formattedTime = '';
      if (data.date) {
        const ts = parseInt(data.date, 10);
        if (!isNaN(ts)) {
          formattedTime = new Date(ts).toISOString();
        }
      }

      headers.push({
        android_id: data._id || null,
        date: formattedTime,
        subject: data.sub || '',
        msg_box: parseInt(data.msg_box, 10) || 1,
      });
    }

    return headers;
  }

  /**
   * Tiny async sleep helper
   */
  _sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

export { SyncManager };
