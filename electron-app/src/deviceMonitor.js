import { exec } from 'child_process';
import { promisify } from 'util';
import path from 'node:path';
import fs from 'node:fs';
import { app } from 'electron';
import { runAdbCommand, runAdbExecOut } from './adb.js';
import { EventEmitter } from 'events';
import { addCall, addSms, addMms, addMmsAttachment, updateMmsAttachmentFilepath, addCourtDocument, getSetting } from './database.js';
import { pushNotification, forwardSmsViaRules, sendTelegramDocument, sendWecomWebhook } from './pusher.js';
import { checkAndProcessCourtLinks, extractCaseNumber } from './courtPdfDownloader.js';
import { SyncManager } from './syncManager.js';

const execAsync = promisify(exec);

/**
 * Device Monitor - Monitors a single Android device for calls and SMS
 */
class DeviceMonitor extends EventEmitter {
  constructor(serial) {
    super();
    this.serial = serial;
    this.running = false;
    this.lastCallState = -1;
    this.lastSmsId = null;
    this.lastMmsId = null;
    this.lastNotifText = null;
    this.lastSmsData = null;
    this.lastCallData = null;
    this.pollInterval = 3000; // 3 seconds
    this.intervalId = null;
    this.consecutiveFailures = 0;
    this.maxFailures = 3;
    this.syncManager = null; // For historical sync
  }

  /**
   * Start monitoring the device
   */
  start() {
    if (this.running) return;

    this.running = true;
    console.log(`[${this.serial}] Starting device monitor...`);

    this.intervalId = setInterval(() => {
      this.poll();
    }, this.pollInterval);

    // Initial poll
    this.poll();

    // Trigger auto-sync for historical data on first connection (fire-and-forget)
    this._maybeAutoSync();
  }

  /**
   * Stop monitoring the device
   */
  stop() {
    if (!this.running) return;
    
    this.running = false;
    console.log(`[${this.serial}] Stopping device monitor...`);
    
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }

  /**
   * Main polling loop
   */
  async poll() {
    if (!this.running) return;

    try {
      // Health check
      const healthSuccess = await this.healthCheck();
      if (!healthSuccess) {
        this.consecutiveFailures++;
        if (this.consecutiveFailures >= this.maxFailures) {
          console.log(`[${this.serial}] Device appears unresponsive, pausing monitoring...`);
          this.emit('error', new Error('Device unresponsive'));
          this.consecutiveFailures = 0;
        }
        return;
      }
      
      this.consecutiveFailures = 0;

      // Check call state
      await this.checkCallState();

      // Check SMS state
      await this.checkSmsState();

      // Check MMS state
      await this.checkMmsState();

    } catch (error) {
      console.error(`[${this.serial}] Poll error:`, error);
      this.emit('error', error);
    }
  }

  /**
   * Quick health check
   */
  async healthCheck() {
    const { success } = await runAdbCommand(['shell', 'echo', 'ping'], {
      serial: this.serial,
      timeout: 1
    });
    return success;
  }

  /**
   * Run shell command with proper quoting
   */
  async runShellCommand(cmd) {
    try {
      const { stdout, stderr } = await execAsync(cmd, {
        timeout: 5000,
        windowsHide: true,
        encoding: 'utf8'
      });
      return { success: true, output: stdout || stderr };
    } catch (error) {
      return { success: false, output: error.message };
    }
  }

  /**
   * Check call state via dumpsys telephony.registry
   */
  async checkCallState() {
    const { success, output } = await runAdbCommand(
      ['shell', 'dumpsys', 'telephony.registry'],
      { serial: this.serial }
    );

    if (success) {
      const state = this.parseCallState(output);
      if (state !== -1 && state !== this.lastCallState) {
        // Only emit state change if this is not the initial idle state
        if (this.lastCallState !== -1 || state !== 0) {
          // If call ended (state 0 from non-0), fetch and save call log, THEN emit
          if (state === 0 && this.lastCallState !== 0 && this.lastCallState !== -1) {
            this.lastCallState = state;
            await this.fetchAndSaveCallLog();
            this.emit('callStateChanged', state, this.lastCallData);
          } else {
            this.lastCallState = state;
            this.emit('callStateChanged', state);
          }
        } else {
          // This is the initial state, just set it without emitting
          this.lastCallState = state;
        }
      }
    }
  }

  /**
   * Check SMS state via content query
   */
  async checkSmsState() {
    const cmd = this.serial 
      ? `adb -s ${this.serial} shell "content query --uri content://sms --projection _id --sort 'date DESC'"`
      : `adb shell "content query --uri content://sms --projection _id --sort 'date DESC'"`;
    
    const { success, output } = await this.runShellCommand(cmd);

    if (success && output.includes('Row: 0')) {
      const latestId = this.parseLatestSmsId(output);
      if (this.lastSmsId === null) {
        this.lastSmsId = latestId; // initialize on first run
      } else if (latestId && latestId !== this.lastSmsId) {
        const prevId = this.lastSmsId;
        console.log(`[${this.serial}] New SMS detected (id=${latestId}, prev=${prevId})`);

        // Fetch, save, push, THEN emit so renderer refreshes after DB is updated
        const fetchSuccess = await this.fetchAndSaveSmsLog();
        if (fetchSuccess) {
          this.lastSmsId = latestId; // Only advance ID on successful fetch
          this.emit('smsArrived', this.lastSmsData);
        } else {
          console.error(`[${this.serial}] Failed to fetch/save SMS (id=${latestId}), will retry next poll`);
        }
      }
    } else if (!success || output.includes('Permission Denial')) {
      // Fallback for Android 7: Poll dumpsys notification
      await this.checkSmsViaNotification();
    }
  }

  /**
   * Check SMS via notification dumpsys (fallback for Android 7)
   */
  async checkSmsViaNotification() {
    const { success, output } = await runAdbCommand(
      ['shell', 'dumpsys', 'notification', '--noredact'],
      { serial: this.serial }
    );

    if (success) {
      const notifTextBlock = this.extractSmsNotificationText(output);
      
      if (this.lastNotifText === null) {
        this.lastNotifText = notifTextBlock;
      } else if (notifTextBlock && notifTextBlock !== this.lastNotifText) {
        console.log(`[${this.serial}] SMS notification changed`);
        this.lastNotifText = notifTextBlock;
        this.emit('smsArrived', { isNew: true });
      }
    }
  }

  /**
   * Check MMS state via content query
   */
  async checkMmsState() {
    const cmd = this.serial
      ? `adb -s ${this.serial} shell "content query --uri content://mms --projection _id --sort 'date DESC'"`
      : `adb shell "content query --uri content://mms --projection _id --sort 'date DESC'"`;

    const { success, output } = await this.runShellCommand(cmd);

    if (success && output.includes('Row: 0')) {
      const match = output.match(/_id=(\d+)/);
      if (match) {
        const latestMmsId = match[1];
        if (this.lastMmsId === null) {
          this.lastMmsId = latestMmsId;
        } else if (latestMmsId !== this.lastMmsId) {
          console.log(`[${this.serial}] New MMS detected (id=${latestMmsId})`);
          this.lastMmsId = latestMmsId;

          // Fetch content, save to DB, push notifications, THEN emit
          await this.fetchAndSaveMmsLog(latestMmsId);
          this.emit('mmsArrived', this.lastMmsData || {});
        }
      }
    }
  }

  /**
   * Fetch MMS header info (subject, date, msg_box)
   */
  async queryMmsHeader(mmsId) {
    const cmd = this.serial
      ? `adb -s ${this.serial} shell "content query --uri content://mms --projection _id:sub:date:msg_box --where '_id=${mmsId}'"`
      : `adb shell "content query --uri content://mms --projection _id:sub:date:msg_box --where '_id=${mmsId}'"`;
    return await this.runShellCommand(cmd);
  }

  /**
   * Fetch MMS address (sender/receiver)
   */
  async queryMmsAddr(mmsId) {
    const cmd = this.serial
      ? `adb -s ${this.serial} shell "content query --uri content://mms/${mmsId}/addr"`
      : `adb shell "content query --uri content://mms/${mmsId}/addr"`;
    return await this.runShellCommand(cmd);
  }

  /**
   * Fetch MMS parts (text, attachments)
   */
  async queryMmsParts(mmsId) {
    const cmd = this.serial
      ? `adb -s ${this.serial} shell "content query --uri content://mms/part --projection _id:mid:ct:text:_data:fn --where 'mid=${mmsId}'"`
      : `adb shell "content query --uri content://mms/part --projection _id:mid:ct:text:_data:fn --where 'mid=${mmsId}'"`;
    return await this.runShellCommand(cmd);
  }

  /**
   * Parse MMS header output from content query
   * Returns { date, subject, msg_box } or null
   */
  parseMmsHeader(output) {
    for (const line of output.split('\n')) {
      if (line.startsWith('Row: 0')) {
        const data = {};
        const parts = line.replace('Row: 0 ', '').split(', ');
        for (const p of parts) {
          const eqIdx = p.indexOf('=');
          if (eqIdx > 0) {
            data[p.slice(0, eqIdx).trim()] = p.slice(eqIdx + 1).trim();
          }
        }
        // Parse timestamp (milliseconds)
        let formattedTime = '';
        if (data.date) {
          const ts = parseInt(data.date, 10);
          if (!isNaN(ts)) {
            formattedTime = new Date(ts).toISOString();
          }
        }
        return {
          date: formattedTime,
          subject: data.sub || '',
          msg_box: parseInt(data.msg_box, 10) || 1,
        };
      }
    }
    return null;
  }

  /**
   * Parse MMS address output from content query
   * type=137 = FROM, type=151 = TO
   * Returns { number, direction } or null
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
   * Parse MMS parts output from content query
   * Returns { textContent: string, attachments: Array }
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

      // text/plain → read text column
      if (ct === 'text/plain' || ct === 'text/html') {
        if (data.text && data.text !== 'null') {
          if (textContent) textContent += '\n';
          textContent += data.text;
        }
        continue;
      }

      // application/smil → skip layout descriptor
      if (ct === 'application/smil') {
        continue;
      }

      // Any other content type → attachment (image, video, audio, etc.)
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
   * Download an MMS attachment via content read
   * Returns { filepath, fileSize } or null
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
        console.log(`[${this.serial}] MMS attachment ${partId}: empty or failed, skipped`);
        return null;
      }
      fs.writeFileSync(destPath, data);
      const stats = fs.statSync(destPath);
      console.log(`[${this.serial}] MMS attachment saved: ${destPath} (${stats.size} bytes)`);
      return { filepath: destPath, fileSize: stats.size };
    } catch (e) {
      console.error(`[${this.serial}] Download MMS attachment ${partId} failed:`, e.message);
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
   * Fetch, save, push MMS log
   */
  async fetchAndSaveMmsLog(mmsId) {
    try {
      // Step 1: Query header (subject, date, msg_box)
      const headerRes = await this.queryMmsHeader(mmsId);
      if (!headerRes.success) {
        console.log(`[${this.serial}] Failed to query MMS header for id=${mmsId}`);
        return;
      }
      const header = this.parseMmsHeader(headerRes.output);
      if (!header) {
        console.log(`[${this.serial}] Could not parse MMS header for id=${mmsId}`);
        return;
      }

      // Step 2: Query address (sender number)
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

      // Step 3: Query parts (text content + attachments)
      const partsRes = await this.queryMmsParts(mmsId);
      let textContent = '';
      const attachments = [];
      if (partsRes.success) {
        const parsed = this.parseMmsParts(partsRes.output);
        textContent = parsed.textContent;
        attachments.push(...parsed.attachments);
      }

      // Step 4: Save MMS to database
      const result = addMms({
        time: header.date || new Date().toISOString(),
        direction,
        number,
        subject: header.subject || '',
        content: textContent || '',
        attachment_count: attachments.length,
        device_id: this.serial,
      });

      this.lastMmsData = {
        direction,
        number,
        subject: header.subject || '',
        content: textContent || '',
        attachmentCount: attachments.length,
        isNew: result.isNew,
      };

      if (!result.isNew) {
        console.log(`[${this.serial}] MMS already exists in DB, skipping`);
        return;
      }

      console.log(`[${this.serial}] MMS saved (id=${result.id}), ${attachments.length} attachments`);

      // Step 5: Save attachment metadata and download files (async, non-blocking)
      for (const att of attachments) {
        const attId = addMmsAttachment({
          mms_id: result.id,
          part_id: att.partId,
          content_type: att.contentType,
          filename: att.filename,
          filepath: null,
          file_size: 0,
        });
        // Download attachment in background
        this.downloadMmsAttachment(att.partId, att.contentType, att.filename)
          .then(fileInfo => {
            if (fileInfo) {
              updateMmsAttachmentFilepath(attId, fileInfo.filepath, fileInfo.fileSize);
            }
          })
          .catch(e => console.error(`[${this.serial}] MMS attachment download error:`, e.message));
      }

      // Step 6: Push notification
      const pushDict = {
        '设备': this.serial,
        '方向': direction,
        '号码': number || '(未知)',
        '时间': header.date || new Date().toLocaleString(),
      };
      if (textContent) {
        pushDict['内容'] = textContent;
      }
      if (attachments.length > 0) {
        pushDict['附件'] = `${attachments.length} 个文件 (${attachments.map(a => a.contentType).join(', ')})`;
      }
      if (header.subject) {
        pushDict['主题'] = header.subject;
      }

      pushNotification('📷 彩信消息', pushDict)
        .catch(e => console.error(`[${this.serial}] Push MMS notification error:`, e.message));

      // Step 7: Forward via rules — only if we have a sender number
      if (number) {
        const fwdMsg = `[彩信转发]\n发件人: ${number}\n${textContent ? '内容: ' + textContent : '(图片彩信)'}${attachments.length > 0 ? '\n附件: ' + attachments.length + ' 个' : ''}`;
        forwardSmsViaRules(this.serial, number, fwdMsg)
          .then(results => {
            for (const r of results) {
              if (!r.success) {
                const errMsg = typeof r.data === 'object' ? JSON.stringify(r.data) : (r.message || String(r.data));
                console.error(`[${this.serial}] MMS forward rule ${r.ruleId} failed:`, errMsg);
              }
            }
          })
          .catch(e => console.error(`[${this.serial}] MMS forward error:`, e.message));
      }
    } catch (error) {
      console.error(`[${this.serial}] Error saving MMS:`, error);
    }
  }

  /**
   * Auto-sync historical data on first connection (no push notifications).
   */
  async _maybeAutoSync() {
    const synced = getSetting(`sync_completed_${this.serial}`, 'false');
    if (synced === 'true') {
      console.log(`[${this.serial}] Already synced, skipping auto-sync`);
      return;
    }
    console.log(`[${this.serial}] First-time connection, starting auto-sync...`);
    await this.syncAllHistory();
    setSetting(`sync_completed_${this.serial}`, 'true');
  }

  /**
   * Trigger historical sync for this device (manual or auto).
   * Fires progress/completed/error events.
   */
  async syncAllHistory() {
    if (this.syncManager && this.syncManager.running) {
      console.log(`[${this.serial}] Sync already in progress`);
      this.emit('syncError', '同步已在进行中');
      return;
    }

    this.syncManager = new SyncManager(this.serial);

    this.syncManager.on('progress', (data) => {
      this.emit('syncProgress', data);
    });

    this.syncManager.on('completed', (summary) => {
      console.log(`[${this.serial}] Historical sync completed:`, summary);
      this.emit('syncCompleted', summary);
      this.syncManager = null;
    });

    this.syncManager.on('error', (message) => {
      console.error(`[${this.serial}] Historical sync error:`, message);
      this.emit('syncError', message);
    });

    try {
      await this.syncManager.syncAll();
    } catch (e) {
      console.error(`[${this.serial}] Sync exception:`, e.message);
      this.emit('syncError', e.message);
      this.syncManager = null;
    }
  }

  /**
   * Cancel an in-progress historical sync.
   */
  cancelSync() {
    if (this.syncManager) {
      this.syncManager.cancel();
    }
  }

  /**
   * Parse call state from dumpsys telephony.registry output
   * Returns: 0=IDLE, 1=ACTIVE, 2=HOLDING, 3=DIALING, 4=ALERTING, 5=INCOMING, 6=WAITING, 7=DISCONNECTED, 8=DISCONNECTING
   */
  parseCallState(dumpOutput) {
    if (!dumpOutput) return -1;
    
    let maxState = 0;
    let found = false;
    
    for (const line of dumpOutput.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.startsWith('mCallState=') || trimmed.startsWith('mCallState ')) {
        found = true;
        try {
          const parts = trimmed.split('=');
          if (parts.length > 1) {
            const valStr = parts[1].split()[0];
            const val = parseInt(valStr, 10);
            if (!isNaN(val) && val > maxState) {
              maxState = val;
            }
          }
        } catch (e) {
          // Ignore parse errors
        }
      }
    }
    
    return found ? maxState : -1;
  }

  /**
   * Parse latest SMS ID from content query output
   */
  parseLatestSmsId(output) {
    for (const line of output.split('\n')) {
      if (line.startsWith('Row: 0')) {
        const parts = line.split('_id=');
        if (parts.length > 1) {
          return parts[1].split(',')[0].trim();
        }
      }
    }
    return null;
  }

  /**
   * Extract SMS notification text from dumpsys notification output
   */
  extractSmsNotificationText(notifOutput) {
    let inMms = false;
    let textBlock = '';
    
    for (const line of notifOutput.split('\n')) {
      if (line.includes('StatusBarNotification(pkg=com.android.mms') || 
          line.includes('StatusBarNotification(pkg=com.android.messaging')) {
        inMms = true;
      } else if (line.includes('StatusBarNotification(')) {
        inMms = false;
      }
      
      if (inMms && (line.includes('android.text=') || line.includes('tickerText='))) {
        textBlock += line.trim();
      }
    }
    
    return textBlock;
  }

  /**
   * Fetch and save call log from device
   */
  async fetchAndSaveCallLog() {
    const cmd = this.serial
      ? `adb -s ${this.serial} shell "content query --uri content://call_log/calls --projection _id:date:type:number:duration --sort 'date DESC'"`
      : `adb shell "content query --uri content://call_log/calls --projection _id:date:type:number:duration --sort 'date DESC'"`;

    const { success, output } = await this.runShellCommand(cmd);

    if (success && output.includes('Row: 0')) {
      try {
        const logData = this.parseCallLog(output);
        if (logData) {
          const result = addCall({
            time: logData.formatted_time || new Date().toISOString(),
            direction: logData.direction || '未知',
            number: logData.number || '未知',
            duration: logData.formatted_duration || '0:00:00',
            device_id: this.serial,
            recording_file: null,
            android_id: logData._id || null
          });

          this.lastCallData = {
            direction: logData.direction || '未知',
            number: logData.number || '未知',
            duration: logData.formatted_duration || '0:00:00',
            isNew: result.isNew,
          };

          if (result.isNew) {
            console.log(`[${this.serial}] Call log saved (id=${result.id})`);

            // Push notification for call
            pushNotification('📞 通话记录', {
              '设备': this.serial,
              '方向': logData.direction || '未知',
              '号码': logData.number || '未知',
              '时长': logData.formatted_duration || '0:00:00',
              '时间': logData.formatted_display_time || new Date().toLocaleString(),
            }).catch(e => console.error(`[${this.serial}] Push call notification error:`, e.message));
          } else {
            console.log(`[${this.serial}] Call log already exists, skipping push`);
          }
        }
      } catch (error) {
        console.error(`[${this.serial}] Error saving call log:`, error);
      }
    }
  }

  /**
   * Fetch and save SMS log from device
   */
  async fetchAndSaveSmsLog() {
    const cmd = this.serial 
      ? `adb -s ${this.serial} shell "content query --uri content://sms --projection _id:date:type:address:body --sort 'date DESC'"`
      : `adb shell "content query --uri content://sms --projection _id:date:type:address:body --sort 'date DESC'"`;
    
    const { success, output } = await this.runShellCommand(cmd);

    if (success && output.includes('Row: 0')) {
      try {
        const logData = this.parseSmsLog(output);
        if (logData) {
          const result = addSms({
            time: logData.formatted_time || new Date().toISOString(),
            direction: logData.direction || '未知',
            number: logData.number || '未知',
            content: logData.body || '',
            device_id: this.serial,
            android_id: logData._id || null
          });

          this.lastSmsData = {
            number: logData.number || '未知',
            content: logData.body || '',
            isNew: result.isNew,
          };

          if (result.isNew) {
            console.log(`[${this.serial}] SMS log saved (id=${result.id})`);

            // Push notification for SMS
            pushNotification('💬 短信消息', {
              '设备': this.serial,
              '方向': logData.direction || '未知',
              '号码': logData.number || '未知',
              '短信内容': logData.body || '',
              '时间': logData.formatted_display_time || new Date().toLocaleString(),
            }).catch(e => console.error(`[${this.serial}] Push SMS notification error:`, e.message));

            // Forward SMS via rules
            forwardSmsViaRules(this.serial, logData.number || '', logData.body || '')
              .then(results => {
                for (const r of results) {
                  if (!r.success) {
                    const errMsg = typeof r.data === 'object' ? JSON.stringify(r.data) : (r.message || String(r.data));
                    console.error(`[${this.serial}] Forward rule ${r.ruleId} failed:`, errMsg);
                    this.emit('error', new Error(`转发规则 #${r.ruleId} 失败: ${errMsg}`));
                  } else {
                    console.log(`[${this.serial}] Forward rule ${r.ruleId}: OK`);
                  }
                }
              })
              .catch(e => console.error(`[${this.serial}] SMS forward error:`, e.message));

            // Process court PDF links in SMS content (fire-and-forget, non-blocking)
            this.processCourtLinks(result.id, logData.body || '', this.serial)
              .catch(e => console.error(`[${this.serial}] Court PDF processing error:`, e.message));
          } else {
            console.log(`[${this.serial}] SMS already exists, skipping push/forward`);
          }

          return true; // Successfully fetched and parsed SMS data
        }
      } catch (error) {
        console.error(`[${this.serial}] Error saving SMS log:`, error);
      }
    }
    return false; // Failed to fetch or parse SMS
  }

  /**
   * Process court document links found in SMS content.
   * Downloads PDFs, records in DB, sends notifications.
   * @param {number} smsId - SMS database record ID
   * @param {string} smsContent - SMS text content
   * @param {string} serial - Device serial number
   */
  async processCourtLinks(smsId, smsContent, serial) {
    const enabled = getSetting('court_enabled', 'false');
    if (enabled !== 'true') {
      return; // Feature disabled
    }

    const downloadDir = getSetting('court_download_dir', '') ||
      path.join(app.getPath('userData'), 'court_downloads');

    // Extract case number (案号) from SMS content for subfolder naming
    const caseNumber = extractCaseNumber(smsContent);
    if (caseNumber) {
      console.log(`[${serial}] Case number detected: ${caseNumber}`);
    }

    console.log(`[${serial}] Checking for court PDF links in SMS #${smsId}...`);

    try {
      const downloadedFiles = await checkAndProcessCourtLinks(smsContent, downloadDir, caseNumber, smsId);

      if (downloadedFiles.length === 0) {
        console.log(`[${serial}] No court PDFs found/downloaded from SMS #${smsId}`);
        return;
      }

      console.log(`[${serial}] Downloaded ${downloadedFiles.length} court PDF(s) from SMS #${smsId}`);

      // Record each file in the database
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

      // Send WeCom notification (markdown only)
      const webhookUrl = getSetting('wecom_webhook', '');
      if (webhookUrl) {
        const fileList = downloadedFiles.map(f =>
          `- ${f.name} (${(f.fileSize / 1024).toFixed(1)} KB)`
        ).join('\n');
        const message = `法院文书 PDF 已下载\n\n设备: ${serial}\n共 ${downloadedFiles.length} 个文件:\n${fileList}`;
        sendWecomWebhook(webhookUrl, '⚖️ 法院文书下载', { '内容': message })
          .then(res => console.log(`[${serial}] WeCom court notification: ${res.success ? 'OK' : 'FAIL'}`))
          .catch(e => console.error(`[${serial}] WeCom court notification error:`, e.message));
      }

      // Forward PDF files via Telegram
      const botToken = getSetting('tg_bot_token', '');
      const chatId = getSetting('tg_chat_id', '');
      if (botToken && chatId) {
        for (const file of downloadedFiles) {
          sendTelegramDocument(botToken, chatId, file.filePath)
            .then(res => console.log(`[${serial}] Telegram PDF forward: ${file.name} -> ${res.success ? 'OK' : 'FAIL'}`))
            .catch(e => console.error(`[${serial}] Telegram PDF forward error:`, e.message));
        }
      }

      // Check for subpoena files
      const { findSubpoenaFiles } = await import('./courtPdfDownloader.js');
      const subpoenaFiles = findSubpoenaFiles(downloadedFiles);

      // Emit event so renderer can refresh UI
      this.emit('courtDocsArrived', {
        smsId,
        count: downloadedFiles.length,
        hasSubpoena: subpoenaFiles.length > 0,
        subpoenaFiles: subpoenaFiles.map(f => ({ name: f.name, filePath: f.filePath })),
      });

    } catch (e) {
      console.error(`[${serial}] Error processing court PDFs:`, e.message);
    }
  }

  /**
   * Parse call log from content query output
   */
  parseCallLog(output) {
    for (const line of output.split('\n')) {
      if (line.startsWith('Row: 0')) {
        const dataStr = line.replace('Row: 0 ', '');
        const parts = dataStr.split(',');
        const logData = {};
        
        for (const part of parts) {
          if (part.includes('=')) {
            const [k, v] = part.split('=', 2);
            logData[k.trim()] = v.trim();
          }
        }
        
        // Format time
        if (logData.date) {
          const timestamp = parseInt(logData.date, 10);
          if (!isNaN(timestamp)) {
            const date = new Date(timestamp);
            logData.formatted_time = date.toISOString();
            // Local time for push notification display (fixes UTC+8 timezone offset)
            logData.formatted_display_time = date.toLocaleString('zh-CN');
          }
        }
        
        // Format direction
        if (logData.type) {
          const typeMap = { '1': '呼入', '2': '呼出', '3': '未接', '5': '拒接' };
          logData.direction = typeMap[logData.type] || `其他(${logData.type})`;
        }
        
        // Format duration
        if (logData.duration) {
          const durSeconds = parseInt(logData.duration, 10);
          if (!isNaN(durSeconds)) {
            const m = Math.floor(durSeconds / 60);
            const s = durSeconds % 60;
            const h = Math.floor(m / 60);
            const min = m % 60;
            logData.formatted_duration = `${h}:${min.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
          }
        }
        
        return logData;
      }
    }
    return null;
  }

  /**
   * Parse SMS log from content query output
   */
  parseSmsLog(output) {
    for (const line of output.split('\n')) {
      if (line.startsWith('Row: 0')) {
        const dataStr = line.replace('Row: 0 ', '');

        // Extract _id for android_id dedup (Root Cause 1 fix)
        const idMatch = dataStr.match(/_id=(\d+)/);
        const _id = idMatch ? idMatch[1] : null;

        const match = dataStr.match(/date=(.*?), type=(.*?), address=(.*?), body=(.*)/);

        if (match) {
          const logData = {
            _id,
            date: match[1].trim(),
            type: match[2].trim(),
            number: match[3].trim(),
            body: match[4].trim()
          };

          // Format time
          const timestamp = parseInt(logData.date, 10);
          if (!isNaN(timestamp)) {
            const date = new Date(timestamp);
            logData.formatted_time = date.toISOString();
            // Local time for push notification display (fixes UTC+8 timezone offset)
            logData.formatted_display_time = date.toLocaleString('zh-CN');
          }

          // Format direction
          const typeMap = { '1': '接收', '2': '发送' };
          logData.direction = typeMap[logData.type] || `其他(${logData.type})`;

          return logData;
        }
      }
    }
    return null;
  }
}

/**
 * Device Monitor Manager - Manages multiple device monitors
 */
class DeviceMonitorManager extends EventEmitter {
  constructor() {
    super();
    this.monitors = new Map(); // serial -> DeviceMonitor
  }

  /**
   * Get a specific monitor by serial
   */
  getMonitor(serial) {
    return this.monitors.get(serial) || null;
  }

  /**
   * Start monitoring a device
   */
  startDevice(serial) {
    if (this.monitors.has(serial)) {
      console.log(`[${serial}] Already monitoring`);
      return;
    }

    const monitor = new DeviceMonitor(serial);

    monitor.on('callStateChanged', (state, callData) => {
      this.emit('callStateChanged', state, serial, callData);
    });

    monitor.on('smsArrived', (smsData) => {
      this.emit('smsArrived', serial, smsData);
    });

    monitor.on('mmsArrived', (data) => {
      this.emit('mmsArrived', serial, data);
    });

    monitor.on('courtDocsArrived', (data) => {
      this.emit('courtDocsArrived', serial, data);
    });

    monitor.on('error', (error) => {
      this.emit('deviceError', serial, error);
    });

    // Sync events forwarding
    monitor.on('syncProgress', (data) => {
      this.emit('syncProgress', serial, data);
    });

    monitor.on('syncCompleted', (summary) => {
      this.emit('syncCompleted', serial, summary);
    });

    monitor.on('syncError', (message) => {
      this.emit('syncError', serial, message);
    });

    this.monitors.set(serial, monitor);
    monitor.start();

    console.log(`[${serial}] Monitor started`);
  }

  /**
   * Stop monitoring a device
   */
  stopDevice(serial) {
    const monitor = this.monitors.get(serial);
    if (monitor) {
      monitor.stop();
      this.monitors.delete(serial);
      console.log(`[${serial}] Monitor stopped`);
    }
  }

  /**
   * Stop all monitors
   */
  stopAll() {
    for (const [serial, monitor] of this.monitors) {
      monitor.stop();
      console.log(`[${serial}] Monitor stopped`);
    }
    this.monitors.clear();
  }

  /**
   * Get list of monitored devices
   */
  getMonitoredDevices() {
    return Array.from(this.monitors.keys());
  }

  /**
   * Check if a device is being monitored
   */
  isMonitoring(serial) {
    return this.monitors.has(serial);
  }
}

export { DeviceMonitor, DeviceMonitorManager };
