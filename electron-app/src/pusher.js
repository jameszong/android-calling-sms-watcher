import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { Notification, app } from 'electron';
import { getSetting, getRulesByDevice } from './database.js';
import { toEpochMs } from './db/caseService';
import { runAdbCommand } from './adb.js';
import { createChannelQueue, PUSH_CHANNEL_INTERVALS } from './pushRateLimit';

/**
 * T7c：每渠道一只串行限流队列（间隔唯一出处 = pushRateLimit.ts 的 PUSH_CHANNEL_INTERVALS）。
 * 只把「网络体」包进队列；缺配置早退留在队列外（不占队列、不占间隔）。
 * 注意：sendTelegramMessage 与 sendTelegramDocument 共用 telegram 渠道（同一端点/同一 chat）。
 */
const wecomApiQueue = createChannelQueue({ minIntervalMs: PUSH_CHANNEL_INTERVALS.wecomApi });
const wecomWebhookQueue = createChannelQueue({ minIntervalMs: PUSH_CHANNEL_INTERVALS.wecomWebhook });
const telegramQueue = createChannelQueue({ minIntervalMs: PUSH_CHANNEL_INTERVALS.telegram });
const smartSheetQueue = createChannelQueue({ minIntervalMs: PUSH_CHANNEL_INTERVALS.smartSheet });

/**
 * Send HTTP JSON request
 */
function httpPost(url, data, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const mod = urlObj.protocol === 'https:' ? https : http;
    const postData = JSON.stringify(data);

    const req = mod.request(urlObj, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData),
      },
      timeout,
    }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        try {
          resolve({ success: true, data: JSON.parse(body) });
        } catch {
          resolve({ success: false, data: body });
        }
      });
    });

    req.on('error', (e) => reject(e));
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timeout')); });
    req.write(postData);
    req.end();
  });
}

/**
 * Send WeCom webhook markdown message
 */
async function sendWecomWebhook(webhookUrl, title, contentDict) {
  if (!webhookUrl) return { success: false, message: 'Webhook URL 未配置' };

  const mdLines = [`### ${title}`];
  for (const [k, v] of Object.entries(contentDict)) {
    if (k === '内容' || k === '短信内容') {
      mdLines.push(`> **${k}**: \n> ${v}`);
    } else {
      let valStr = String(v);
      if (/呼入|接收|成功/.test(valStr)) valStr = `<font color="info">${v}</font>`;
      else if (/呼出|发送/.test(valStr)) valStr = `<font color="warning">${v}</font>`;
      else if (/未接|拒接/.test(valStr)) valStr = `<font color="comment">${v}</font>`;
      else if (/时长/.test(k)) valStr = `<font color="comment">${v}</font>`;
      else valStr = `\`${v}\``;
      mdLines.push(`> **${k}**: ${valStr}`);
    }
  }

  const data = { msgtype: 'markdown', markdown: { content: mdLines.join('\n') } };
  return wecomWebhookQueue.enqueue(async () => {
    try {
      const res = await httpPost(webhookUrl, data, 5000);
      if (res.success && (res.data.errcode === 0)) {
        return { success: true, message: '发送成功' };
      }
      return { success: false, message: `发送失败: ${res.data.errmsg || JSON.stringify(res.data)}` };
    } catch (e) {
      return { success: false, message: e.message };
    }
  });
}

/**
 * Send WeCom API message (via lcm.npaicu.cn proxy)
 */
async function sendWecomApi(agentid, secret, name, corpid, message, users) {
  const url = 'https://lcm.npaicu.cn/prod-api/gzh/wx/sendWx/sendMsg';
  const data = {
    agentId: parseInt(agentid, 10),
    secret,
    name,
    corpId: corpid,
    message,
    users,
  };

  console.log(`[WeCom API] Sending to ${url}:`, JSON.stringify({ ...data, secret: '***' }).slice(0, 500));

  return wecomApiQueue.enqueue(async () => {
    try {
      const res = await httpPost(url, data);
      const resultStr = res.success ? JSON.stringify(res.data).slice(0, 300) : 'HTTP failure';
      console.log(`[WeCom API] Response: ${resultStr}`);
      if (res.success && (res.data.code === 200 || res.data.errcode === 0)) {
        return { success: true, data: res.data };
      }
      return { success: false, data: res.data };
    } catch (e) {
      console.error(`[WeCom API] Error:`, e.message);
      return { success: false, data: e.message };
    }
  });
}

/**
 * Send Telegram message
 */
async function sendTelegramMessage(botToken, chatId, title, contentDict) {
  if (!botToken || !chatId) return { success: false, message: 'Bot Token 或 Chat ID 未配置' };

  const lines = [`*${title}*`];
  for (const [k, v] of Object.entries(contentDict)) {
    if (k === '内容' || k === '短信内容') {
      lines.push(`\n*${k}*:\n${v}`);
    } else {
      lines.push(`*${k}*: \`${v}\``);
    }
  }

  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const data = { chat_id: chatId, text: lines.join('\n'), parse_mode: 'Markdown' };

  return telegramQueue.enqueue(async () => {
    try {
      const res = await httpPost(url, data);
      if (res.success && res.data.ok) {
        return { success: true, message: '发送成功' };
      }
      return { success: false, message: `发送失败: ${res.data.description || JSON.stringify(res.data)}` };
    } catch (e) {
      return { success: false, message: e.message };
    }
  });
}

/**
 * Send a PDF file via Telegram sendDocument API using multipart/form-data.
 *
 * 任务 I（2026-10-24）：读文件改异步——原先 `existsSync + readFileSync` 是两次同步
 * syscall，法院文书 PDF 常有数 MB，取值那一刻就把主进程事件循环按住。
 * **读取仍在入队之前**（"缺文件早退不进队列、不占间隔"的既有语义不变），
 * 只是改为 `await fs.promises.readFile`：存在性由 ENOENT 给出，不另做同步探测。
 *
 * @param {string} botToken - Telegram bot token
 * @param {string} chatId - Telegram chat ID
 * @param {string} filePath - Absolute path to the PDF file
 * @returns {Promise<{ success: boolean, message: string }>}
 */
async function sendTelegramDocument(botToken, chatId, filePath) {
  if (!botToken || !chatId) return { success: false, message: 'Bot Token 或 Chat ID 未配置' };

  const url = `https://api.telegram.org/bot${botToken}/sendDocument`;
  const filename = path.basename(filePath);
  let fileBuffer;
  try {
    fileBuffer = await fs.promises.readFile(filePath);
  } catch (e) {
    if (e && e.code === 'ENOENT') return { success: false, message: `文件不存在: ${filePath}` };
    return { success: false, message: e?.message ?? String(e) };
  }
  const fileSize = fileBuffer.length;

  return telegramQueue.enqueue(async () => {
    try {
      // Use native fetch with FormData for multipart upload
      const formData = new FormData();
      formData.append('chat_id', chatId);
      formData.append('document', new Blob([fileBuffer], { type: 'application/pdf' }), filename);

      const response = await fetch(url, { method: 'POST', body: formData });
      const result = await response.json();

      if (result.ok) {
        console.log(`[Telegram] PDF sent: ${filename} (${fileSize} bytes)`);
        return { success: true, message: '发送成功' };
      }
      return { success: false, message: `发送失败: ${result.description || JSON.stringify(result)}` };
    } catch (e) {
      console.error(`[Telegram] Send PDF error:`, e.message);
      return { success: false, message: e.message };
    }
  });
}

/**
 * Push notification based on current settings
 *
 * ⑤a（H 裁决，行为变更 B-1）：远程渠道**路由实际生效**——读 `notification_type`
 * 决定推哪个远程渠道（此前该设置项纯装饰，按配置存在性全推）：
 *   'WeCom'    → 仅企微 webhook；'Telegram' → 仅 Telegram；'None' → 不远程推；
 *   缺失/空/其他旧值 → 维持现行为（全推已配置渠道）——用户从未保存过的旧库零突变。
 * 远程渠道选择唯一出处 = 本函数（设置页 select 值域与这里一一对应）。
 * 本地桌面通知分支（showLocalNotification 读 local_notification_enabled）不经此函数，不受影响。
 */
async function pushNotification(title, contentDict) {
  const results = [];

  // ⑤a：远程路由三态（'WeCom'/'Telegram'/'None'），其余值兜底=双渠道都试（旧行为）
  const notifType = getSetting('notification_type', '');
  const tryWecom = notifType !== 'Telegram' && notifType !== 'None';
  const tryTelegram = notifType !== 'WeCom' && notifType !== 'None';

  // Try WeCom webhook if configured
  const webhookUrl = getSetting('wecom_webhook', '');
  if (tryWecom && webhookUrl) {
    try {
      const res = await sendWecomWebhook(webhookUrl, title, contentDict);
      results.push({ channel: 'WeCom', ...res });
    } catch (e) {
      results.push({ channel: 'WeCom', success: false, message: e.message });
    }
  }

  // Try Telegram if configured
  const botToken = getSetting('tg_bot_token', '');
  const chatId = getSetting('tg_chat_id', '');
  if (tryTelegram && botToken && chatId) {
    try {
      const res = await sendTelegramMessage(botToken, chatId, title, contentDict);
      results.push({ channel: 'Telegram', ...res });
    } catch (e) {
      results.push({ channel: 'Telegram', success: false, message: e.message });
    }
  }

  return results;
}

/**
 * Normalize phone number for comparison: strip country code prefix (+86, 86),
 * spaces, dashes, and non-digit characters except leading +
 */
function normalizeNumber(num) {
  if (!num) return '';
  // Remove spaces, dashes
  let cleaned = num.replace(/[\s\-\(\)]/g, '');
  // Strip +86 or 86 prefix (Chinese country code)
  cleaned = cleaned.replace(/^(\+?86)/, '');
  return cleaned;
}

/**
 * Handle SMS forwarding via rules
 */
async function forwardSmsViaRules(deviceSerial, senderNumber, smsContent) {
  const rules = getRulesByDevice(deviceSerial);
  const results = [];
  const normalizedSender = normalizeNumber(senderNumber);

  console.log(`[SMS Forward] Checking ${rules.length} rules for device=${deviceSerial}, sender=${senderNumber} (normalized=${normalizedSender})`);

  for (const rule of rules) {
    // Check if sender matches (empty sender_number means match all)
    const normalizedRuleSender = normalizeNumber(rule.sender_number);
    const matches = !rule.sender_number || normalizedRuleSender === normalizedSender;

    console.log(`[SMS Forward] Rule ${rule.id}: rule_sender="${rule.sender_number}"(normalized="${normalizedRuleSender}") matches=${matches}`);

    if (!matches) {
      continue;
    }

    const message = `[短信转发]\n发件人: ${senderNumber}\n内容: ${smsContent}`;
    let users = rule.wecom_users;
    try {
      users = JSON.parse(users);
      if (!Array.isArray(users)) users = [String(users)];
    } catch {
      // Not valid JSON — treat the raw string as a single user
      users = [String(users)];
    }

    try {
      const res = await sendWecomApi(
        rule.wecom_agentid,
        rule.wecom_secret,
        rule.wecom_name,
        rule.wecom_corpid,
        message,
        users
      );
      results.push({ ruleId: rule.id, ...res });
      console.log(`[SMS Forward] Rule ${rule.id}: ${res.success ? 'OK' : 'FAIL'}`);
    } catch (e) {
      results.push({ ruleId: rule.id, success: false, data: e.message });
      console.error(`[SMS Forward] Rule ${rule.id} error:`, e.message);
    }
  }

  return results;
}

/**
 * Get the app icon path for notifications.
 */
function getAppIconPath() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'app-icon.ico');
  }
  // In development, resolve from project root
  return path.join(app.getAppPath(), 'app-icon.ico');
}

/**
 * 活动中的交互式通知引用（有界）。
 * Electron 的 Notification 是 JS 对象：若调用方不持有引用，GC 后按钮/内联回复的
 * 事件回调可能不再触发。这里按最近 32 条保留引用（close 后由后续入列自然淘汰）。
 */
const activeInteractiveNotifications = [];
const MAX_ACTIVE_INTERACTIVE_NOTIFICATIONS = 32;

/**
 * Show a local desktop notification (Windows toast / macOS notification center).
 * Only shows if local notifications are enabled in settings.
 * @param {string} title - Notification title
 * @param {string} body - Notification body text
 * @param {Function} [onClick] - Optional callback when notification is clicked
 * @param {{
 *   actions?: Array<{ type: 'button' | 'selection', text?: string, items?: string[] }>,
 *   hasReply?: boolean,
 *   replyPlaceholder?: string,
 *   onAction?: (actionIndex: number) => void,
 *   onReply?: (reply: string) => void,
 * }} [options] - Optional interactive actions / inline reply (Windows/macOS).
 * @returns {import('electron').Notification | null} 通知实例；开关关闭/系统不支持/构造失败 → null
 */
function showLocalNotification(title, body, onClick, options = {}) {
  // Check if local notifications are enabled in settings
  const localEnabled = getSetting('local_notification_enabled', 'true');
  if (localEnabled !== 'true') {
    console.log('[LocalNotify] Local notifications are disabled in settings');
    return null;
  }

  if (!Notification.isSupported()) {
    console.log('[LocalNotify] Notification API is not supported on this system');
    return null;
  }

  const opts = options && typeof options === 'object' ? options : {};
  try {
    const notifOptions = {
      title,
      body,
      icon: getAppIconPath(),
      silent: false,
      urgency: 'normal',
    };
    if (Array.isArray(opts.actions) && opts.actions.length > 0) {
      notifOptions.actions = opts.actions;
    }
    if (opts.hasReply) notifOptions.hasReply = true;
    if (typeof opts.replyPlaceholder === 'string' && opts.replyPlaceholder) {
      notifOptions.replyPlaceholder = opts.replyPlaceholder;
    }
    // 交互通知（接听/拒接/短信内联回复）不能用系统默认几秒超时：用户还没看清
    // 就消失，等于按钮不存在。仅交互形态常驻；普通通知保持系统默认行为。
    if (
      (Array.isArray(opts.actions) && opts.actions.length > 0) ||
      opts.hasReply
    ) {
      notifOptions.timeoutType = 'never';
    }
    const notif = new Notification(notifOptions);
    if (typeof onClick === 'function') {
      notif.on('click', onClick);
    }
    if (typeof opts.onAction === 'function') {
      notif.on('action', (details, actionIndex) => {
        // Electron 42 新形态 details.actionIndex；旧回调参数也兼容（同值兜底）。
        const index =
          details && typeof details.actionIndex === 'number' ? details.actionIndex : actionIndex;
        try {
          opts.onAction(index);
        } catch (e) {
          console.error('[LocalNotify] Action handler failed:', e.message);
        }
      });
    }
    if (typeof opts.onReply === 'function') {
      notif.on('reply', (details, reply) => {
        const text = details && typeof details.reply === 'string' ? details.reply : reply;
        try {
          opts.onReply(text);
        } catch (e) {
          console.error('[LocalNotify] Reply handler failed:', e.message);
        }
      });
    }
    notif.show();
    if (
      typeof onClick === 'function' ||
      typeof opts.onAction === 'function' ||
      typeof opts.onReply === 'function'
    ) {
      activeInteractiveNotifications.push(notif);
      if (activeInteractiveNotifications.length > MAX_ACTIVE_INTERACTIVE_NOTIFICATIONS) {
        activeInteractiveNotifications.shift();
      }
    }
    console.log(`[LocalNotify] Notification shown: ${title}`);
    return notif;
  } catch (e) {
    console.error('[LocalNotify] Failed to show notification:', e.message);
    return null;
  }
}

/**
 * Mark an SMS as read on the Android device.
 * Matching reference code behavior from main.py (lines 2326-2328).
 * @param {string} serial - Device serial number
 * @param {string} number - Sender phone number
 */
async function markSmsAsRead(serial, number) {
  if (!serial || !number) return;
  try {
    const cmd = ['shell', `content update --uri content://sms --bind read:i:1 --where "address='${number}'"`];
    const { success } = await runAdbCommand(cmd, { serial, timeout: 5 });
    if (success) {
      console.log(`[${serial}] Marked SMS from ${number} as read`);
    }
  } catch (e) {
    console.error(`[${serial}] Failed to mark SMS as read:`, e.message);
  }
}

/**
 * Mark a missed call as read on the Android device.
 * Matching reference code behavior from main.py (lines 2330-2332).
 * @param {string} serial - Device serial number
 * @param {string} number - Phone number
 */
async function markCallAsRead(serial, number) {
  if (!serial || !number) return;
  try {
    const cmd = ['shell', `content update --uri content://call_log/calls --bind is_read:i:1 --bind new:i:0 --where "number='${number}'"`];
    const { success } = await runAdbCommand(cmd, { serial, timeout: 5 });
    if (success) {
      console.log(`[${serial}] Marked call from ${number} as read`);
    }
  } catch (e) {
    console.error(`[${serial}] Failed to mark call as read:`, e.message);
  }
}

/**
 * WeCom Smart Sheet field IDs for court hearing data
 */
const WECOM_SMARTSHEET_FIELDS = {
  plaintiff: 'f04Gwj',       // 原告
  arrangement: 'f2eU8g',    // 代开庭安排
  courtName: 'fkJtk7',      // 法院名
  caseNumber: 'fw4Aht',     // 案号
  hearingDate: 'fREm2E',    // 开庭日期 (date_time, epoch ms)
  location: 'f8OpEL',       // 开庭地点
  notes: 'fDhfyA',          // 备注
  endTime: 'fQE8XQ',        // 结束时间 (date_time, epoch ms)
};

/**
 * Webhook URL for WeCom Smart Sheet (开庭日历)
 * 必须来自用户在设置页自填的 key（wecom_smartsheet_webhook），禁止硬编码入源码。
 */

/**
 * Send court hearing data to WeCom Smart Sheet via webhook
 * @param {Object} hearingData - Court hearing record from DB
 * @returns {Promise<{success: boolean, message: string}>}
 */
/**
 * 是否已配置企微智能表格 webhook —— 配置判定的唯一出处
 * （sendWecomSmartSheet 早退与 main.js pushAllHearingsCore 一次性拦截共用，禁止两处各写一遍）。
 * 判定口径 = settings 值为非空字符串（与原 `if (!smartSheetWebhook)` 真值语义一致，不做 trim）。
 * @returns {boolean}
 */
function isSmartSheetConfigured() {
  return Boolean(getSetting('wecom_smartsheet_webhook', ''));
}

async function sendWecomSmartSheet(hearingData) {
  if (!hearingData) return { success: false, message: '数据为空' };

  // 缺配置早退：不进队列、不占间隔（批量推送时绝不因早退拖延后续任务）
  if (!isSmartSheetConfigured()) {
    return { success: false, message: '未配置企微智能表格 webhook' };
  }
  const smartSheetWebhook = getSetting('wecom_smartsheet_webhook', '');

  // hearing_time 是东八区 naive 串，必须用 toEpochMs 归一；
  // 直接 new Date(naive) 会按操作系统时区解释，非 UTC+8 机器上推送的开庭日期会整体偏移。
  const hearingTimeMs = toEpochMs(hearingData.hearing_time);

  const field = WECOM_SMARTSHEET_FIELDS;

  const payload = {
    schema: {
      [field.plaintiff]: { title: '原告', type: 'text' },
      [field.arrangement]: {
        title: '代开庭安排', type: 'single_select',
        enum: ['未安排', '无需安排', '已安排'],
      },
      [field.courtName]: { title: '法院名', type: 'text' },
      [field.caseNumber]: { title: '案号', type: 'text' },
      [field.hearingDate]: { title: '开庭日期', type: 'date_time' },
      [field.location]: { title: '开庭地点', type: 'text' },
      [field.notes]: { title: '备注', type: 'text' },
      [field.endTime]: { title: '结束时间', type: 'date_time' },
    },
    add_records: [
      {
        values: {
          [field.plaintiff]: '',
          [field.arrangement]: [{ text: '未安排' }],
          [field.courtName]: hearingData.court_name || '',
          [field.caseNumber]: hearingData.case_number || '',
          [field.hearingDate]: hearingTimeMs ? String(hearingTimeMs) : '',
          [field.location]: hearingData.hearing_location || '',
          [field.notes]: hearingData.notes || '',
          [field.endTime]: '',
        },
      },
    ],
  };

  return smartSheetQueue.enqueue(async () => {
    try {
      const res = await httpPost(smartSheetWebhook, payload, 10000);
      if (res.success && res.data && res.data.errcode === 0) {
        return { success: true, message: '推送成功' };
      }
      return {
        success: false,
        message: `推送失败: ${(res.data && res.data.errmsg) || JSON.stringify(res.data)}`,
      };
    } catch (e) {
      return { success: false, message: e.message };
    }
  });
}

/**
 * Push a single hearing to WeCom Smart Sheet (convenience wrapper)
 */
async function pushHearingToWecom(hearingData) {
  return sendWecomSmartSheet(hearingData);
}

export {
  sendWecomWebhook,
  sendWecomApi,
  sendTelegramMessage,
  sendTelegramDocument,
  pushNotification,
  forwardSmsViaRules,
  showLocalNotification,
  markCallAsRead,
  markSmsAsRead,
  pushHearingToWecom,
  isSmartSheetConfigured,
};
