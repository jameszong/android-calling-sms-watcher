/**
 * Court PDF Downloader Module
 * Downloads PDF documents from court electronic service links (zxfw.court.gov.cn)
 * Ported from Python version: court_pdf_downloader.py
 */

import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { matchBuiltin } from './classifier/rules.ts';
import { getArchiveItemFolder } from './classifier/checklist.ts';
import { sanitizePathSegment } from './pathUtil';

// API Endpoint for fetching document list
const API_ENDPOINT_URL = 'https://zxfw.court.gov.cn/yzw/yzw-zxfw-sdfw/api/v1/sdfw/getWsListBySdbhNew';

// URL pattern to detect court links
const COURT_URL_PATTERN = /(https?:\/\/zxfw\.court\.gov\.cn\/[^\s]+)/g;

// Regex to extract case number (案号) from SMS content
// Matches patterns like: 【（2024）京0105民初12345号】 or （2026）云2504民初1928号
// Format: （年份）省份缩写+法院代码+案件类型+程序类型+序号+号
// Province abbreviations cover all 31 mainland China provincial-level regions
// 【】 brackets are optional as some SMS don't include them
// Procedure type chars include: 初(first) 终(final) 申(appeal) 再(retrial) 撤(withdraw) 赔(compensation) 恢(recover) 保(preservation) 异(objection)
// Procedure type is optional ({0,2}) because enforcement (执) cases often omit it, e.g. （2026）黔0221执225号
const CASE_NUMBER_REGEX = /【?(（\d{4}）[京津沪渝蒙晋冀辽吉黑苏浙皖闽赣鲁豫鄂湘粤桂琼川黔云滇藏陕甘宁青新]\d{4}[民行刑执][初终申再撤赔恢保异]{0,2}\d+号)】?/;

// Headers to mimic browser
const API_HEADERS = {
  'Accept': '*/*',
  'Accept-Language': 'zh-CN,zh;q=0.9',
  'Connection': 'keep-alive',
  'Content-Type': 'application/json',
  'DNT': '1',
  'Origin': 'https://zxfw.court.gov.cn',
  'Referer': 'https://zxfw.court.gov.cn/zxfw/',
  'Sec-Fetch-Dest': 'empty',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Site': 'same-origin',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
  'sec-ch-ua': '"Google Chrome";v="135", "Not-A.Brand";v="8", "Chromium";v="135"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"'
};

/**
 * Make an HTTPS request and return the response.
 * @param {string|URL} urlObj - URL object
 * @param {object} options - Additional request options
 * @returns {Promise<{statusCode: number, data: string, headers: object}>}
 */
function httpsRequest(urlObj, options = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(urlObj, options, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          data: Buffer.concat(chunks),
          headers: res.headers
        });
      });
    });
    req.on('error', (e) => reject(e));
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timeout')); });
    req.end();
  });
}

/**
 * POST JSON data via HTTPS.
 * @param {string} urlStr - Full URL
 * @param {string|Buffer} body - Request body
 * @param {object} headers - Custom headers
 * @param {number} timeout - Timeout in ms
 * @returns {Promise<{statusCode: number, data: Buffer}>}
 */
function httpsPost(urlStr, body, headers = {}, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(urlStr);
    const options = {
      method: 'POST',
      headers: { ...headers },
      timeout,
    };
    const req = https.request(urlObj, options, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        resolve({ statusCode: res.statusCode, data: Buffer.concat(chunks) });
      });
    });
    req.on('error', (e) => reject(e));
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timeout')); });
    req.write(body);
    req.end();
  });
}

/**
 * Extract court URLs from text content.
 * @param {string} text - SMS content text
 * @returns {string[]} Array of court.gov.cn URLs found
 */
function extractCourtUrls(text) {
  if (!text) return [];
  const urls = [];
  let match;
  const regex = new RegExp(COURT_URL_PATTERN);
  while ((match = regex.exec(text)) !== null) {
    urls.push(match[1]);
  }
  return urls;
}

/**
 * Extract case number (案号) from SMS text content using regex.
 * Matches patterns like: 【（2024）京0105民初12345号】, （2026）云2504民初1928号,
 * or enforcement cases without procedure type like （2026）黔0221执225号
 * @param {string} text - SMS content text
 * @returns {string|null} Case number string (without 【】 brackets) if found, null otherwise
 */
function extractCaseNumber(text) {
  if (!text) return null;
  const match = text.match(CASE_NUMBER_REGEX);
  if (match && match[1]) {
    console.log(`[CourtPDF] Extracted case number: ${match[1]}`);
    return match[1];
  }
  return null;
}

/**
 * Extract sdbh, qdbh, sdsin parameters from a court URL.
 * Handles SPA URLs where query params appear in the fragment (#) part.
 * @param {string} url - Full court URL
 * @returns {{ sdbh: string, qdbh: string, sdsin: string } | null}
 */
function extractUrlParams(url) {
  try {
    const parsed = new URL(url);
    let queryPart = parsed.searchParams.toString();

    // If no normal query string, try the fragment (SPA hash routing)
    if (!queryPart) {
      const frag = parsed.hash; // e.g. "#/pagesAjkj/app/wssd/index?qdbh=..."
      const qIdx = frag.indexOf('?');
      if (qIdx !== -1) {
        queryPart = frag.substring(qIdx + 1);
      }
    }

    // If the searchParams fallback didn't get anything, try parsing the query directly
    const searchParams = new URLSearchParams(queryPart);
    let sdbh = searchParams.get('sdbh');
    let qdbh = searchParams.get('qdbh');
    let sdsin = searchParams.get('sdsin');

    // Fallback: if URL had no normal query but has '?' in the full URL string
    if (!sdbh || !qdbh || !sdsin) {
      const qMarkIdx = url.indexOf('?');
      if (qMarkIdx !== -1) {
        const rawQuery = url.substring(qMarkIdx + 1);
        const sp = new URLSearchParams(rawQuery);
        sdbh = sdbh || sp.get('sdbh');
        qdbh = qdbh || sp.get('qdbh');
        sdsin = sdsin || sp.get('sdsin');
      }
    }

    if (sdbh && qdbh && sdsin) {
      console.log(`[CourtPDF] Extracted params: sdbh=${sdbh}, qdbh=${qdbh}, sdsin=${sdsin}`);
      return { sdbh, qdbh, sdsin };
    } else {
      console.warn(`[CourtPDF] Could not extract all required params from URL: ${url}`);
      return null;
    }
  } catch (e) {
    console.error(`[CourtPDF] Error parsing URL params from ${url}:`, e.message);
    return null;
  }
}

/**
 * Fetch document list from court API.
 * @param {{ sdbh: string, qdbh: string, sdsin: string }} params - URL parameters
 * @returns {Promise<Array<{ name: string, url: string }>>} Array of documents
 */
async function fetchDocumentList(params) {
  const documents = [];
  const payload = JSON.stringify({
    sdbh: params.sdbh,
    qdbh: params.qdbh,
    sdsin: params.sdsin
  });

  console.log(`[CourtPDF] Calling API: ${API_ENDPOINT_URL} with params: sdbh=${params.sdbh}`);

  try {
    const response = await httpsPost(API_ENDPOINT_URL, payload, API_HEADERS);
    const responseText = response.data.toString('utf-8');
    const apiData = JSON.parse(responseText);

    if (apiData && apiData.code === 200 && apiData.data && Array.isArray(apiData.data)) {
      console.log(`[CourtPDF] Found ${apiData.data.length} documents in API response`);

      for (const doc of apiData.data) {
        const name = doc.c_wsmc;
        const url = doc.wjlj;
        if (name && url) {
          documents.push({ name, url });
          console.log(`[CourtPDF] Document: ${name} -> ${url}`);
        } else {
          console.warn(`[CourtPDF] Skipping document entry missing name/url:`, JSON.stringify(doc).slice(0, 200));
        }
      }
    } else {
      console.error(`[CourtPDF] Unexpected API response: code=${apiData?.code}, msg=${apiData?.msg}`);
    }
  } catch (e) {
    console.error(`[CourtPDF] Error fetching documents:`, e.message);
  }

  return documents;
}

/**
 * Download a single PDF file from the court document URL.
 * @param {string} pdfUrl - URL of the PDF to download
 * @param {string} filename - Desired filename (will be sanitized)
 * @param {string} downloadDir - Directory to save the file
 * @param {string|null} [suffix=null] - Optional suffix inserted before .pdf extension
 *   to prevent filename collisions when multiple SMS share the same case number
 * @returns {Promise<string|null>} Full file path on success, null on failure
 */
async function downloadPdf(pdfUrl, filename, downloadDir, suffix = null) {
  // Ensure directory exists
  fs.mkdirSync(downloadDir, { recursive: true });

  // Ensure filename has .pdf extension
  if (!filename.toLowerCase().endsWith('.pdf')) {
    filename += '.pdf';
  }

  // Insert suffix before .pdf extension to disambiguate duplicates
  // e.g. "传票.pdf" + suffix "123" → "传票_123.pdf"
  if (suffix) {
    filename = filename.replace(/\.pdf$/i, `_${suffix}.pdf`);
  }

  // Sanitize filename
  filename = filename.replace(/[<>:"/\\|?*]/g, '_');
  const filepath = path.join(downloadDir, filename);

  return new Promise((resolve) => {
    try {
      const urlObj = new URL(pdfUrl);
      const options = {
        method: 'GET',
        headers: {
          'User-Agent': API_HEADERS['User-Agent'],
          'Referer': 'https://zxfw.court.gov.cn/zxfw/',
        },
        timeout: 60000,
      };

      const req = https.request(urlObj, options, (res) => {
        // Follow redirects (301, 302)
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const redirectUrl = res.headers.location;
          console.log(`[CourtPDF] Redirecting to: ${redirectUrl}`);
          downloadPdf(redirectUrl, filename, downloadDir).then(resolve);
          return;
        }

        if (res.statusCode !== 200) {
          console.error(`[CourtPDF] HTTP ${res.statusCode} when downloading: ${pdfUrl}`);
          resolve(null);
          return;
        }

        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          try {
            const data = Buffer.concat(chunks);
            fs.writeFileSync(filepath, data);
            const fileSize = fs.statSync(filepath).size;
            console.log(`[CourtPDF] Downloaded: ${filename} (${fileSize} bytes)`);
            resolve(filepath);
          } catch (e) {
            console.error(`[CourtPDF] Error writing file ${filename}:`, e.message);
            // Clean up partial file
            try { fs.unlinkSync(filepath); } catch (_) { /* ignore */ }
            resolve(null);
          }
        });
      });

      req.on('error', (e) => {
        console.error(`[CourtPDF] Error downloading ${pdfUrl}:`, e.message);
        resolve(null);
      });
      req.on('timeout', () => {
        req.destroy();
        console.error(`[CourtPDF] Timeout downloading: ${pdfUrl}`);
        resolve(null);
      });
      req.end();
    } catch (e) {
      console.error(`[CourtPDF] Error setting up download for ${pdfUrl}:`, e.message);
      resolve(null);
    }
  });
}

/**
 * Split pasted text into individual SMS messages.
 * Each SMS typically starts with 【CourtName法院/人民法院】.
 * If no court-name boundaries are found, returns the entire text as one message.
 * @param {string} text - Full pasted text possibly containing multiple SMS
 * @returns {string[]} Array of individual SMS message strings
 */
function splitIntoSmsMessages(text) {
  if (!text) return [];
  // Match patterns like 【宣威市人民法院】, 【弥勒市人民法院】, 【福贡县人民法院】etc.
  const pattern = /(【[^】]*(?:人民法院|法院|检察院|仲裁委)】)/g;
  const parts = text.split(pattern);
  // parts[0]='', parts[1]='【宣威市人民法院】', parts[2]='content...', parts[3]='【弥勒市人民法院】', ...
  const messages = [];
  for (let i = 1; i < parts.length; i += 2) {
    if (i + 1 < parts.length && parts[i + 1].trim()) {
      messages.push((parts[i] + parts[i + 1]).trim());
    }
  }
  // If no court patterns detected, treat the entire text as one message
  if (messages.length === 0) {
    return [text.trim()];
  }
  return messages;
}

/**
 * Process a single court link through the full download pipeline.
 * @param {string} url - Court URL
 * @param {string} downloadDir - Base directory to save downloaded files
 * @param {string|null} [caseNumber=null] - Optional case number for subfolder; files saved to
 *   downloadDir/[案号消毒]/[归档项]/（与 legalDocUpload.js 同口径；无案号时落 downloadDir/未识别案号/[归档项]/）
 * @param {number|null} [smsId=null] - Optional unique ID used as filename suffix to prevent collisions
 *   when multiple SMS share the same case number (e.g. two 12368 messages arriving in quick succession)
 * @returns {Promise<Array<{ name: string, filePath: string, fileSize: number, originalUrl: string }>>}
 */
async function processCourtLink(url, downloadDir, caseNumber = null, smsId = null) {
  const params = extractUrlParams(url);
  if (!params) {
    console.error(`[CourtPDF] Failed to extract parameters from URL: ${url}`);
    return [];
  }

  const documents = await fetchDocumentList(params);
  if (!documents || documents.length === 0) {
    console.warn(`[CourtPDF] No documents found for URL: ${url}`);
    return [];
  }

  // Use smsId as filename suffix to prevent collisions when multiple SMS
  // share the same case number (Bug fix: duplicate case number → file overwrite)
  const fileSuffix = smsId != null ? String(smsId) : null;

  const downloadedFiles = [];
  for (const doc of documents) {
    // D11-5: 按归档分类建子目录。先做轻量分类（内置规则，无 DB），确定归档项。
    const builtinMatch = matchBuiltin(doc.name);
    const archiveItem = builtinMatch?.itemCode ?? 'p10'; // 未命中归入"其他材料"
    // 案号来自短信正文/文件名，必须与 legalDocUpload.js 同口径过 path 消毒；
    // 无案号时与上传管线一致，落「未识别案号」第一层文件夹（原先直接落在 downloadDir 顶层，
    // 归档项目录会与各案号文件夹混排）。
    const baseDir = caseNumber
      ? path.join(downloadDir, sanitizePathSegment(caseNumber), getArchiveItemFolder(archiveItem))
      : path.join(downloadDir, '未识别案号', getArchiveItemFolder(archiveItem));

    console.log(`[CourtPDF] Downloading to: ${baseDir}${caseNumber ? ' (case: ' + caseNumber + ')' : ''}${fileSuffix ? ' (suffix: ' + fileSuffix + ')' : ''} (archive: ${archiveItem})`);

    const filepath = await downloadPdf(doc.url, doc.name, baseDir, fileSuffix);
    if (filepath) {
      try {
        const fileSize = fs.statSync(filepath).size;
        downloadedFiles.push({
          name: doc.name,
          filePath: filepath,
          fileSize,
          originalUrl: url,
        });
      } catch (e) {
        console.error(`[CourtPDF] Stat error for ${filepath}:`, e.message);
      }
    }
  }

  console.log(`[CourtPDF] Downloaded ${downloadedFiles.length} of ${documents.length} documents`);
  return downloadedFiles;
}

/**
 * Check SMS content for court links and process all found links.
 * This is the main entry point called from deviceMonitor.js.
 * @param {string} smsContent - SMS text content
 * @param {string} downloadDir - Directory to save downloaded files
 * @param {string|null} [caseNumber=null] - Optional case number; if provided, files saved to
 *   downloadDir/[案号消毒]/[归档项]/（无案号时落 downloadDir/未识别案号/[归档项]/）
 * @param {number|null} [smsId=null] - Optional unique ID used as filename suffix to prevent collisions
 *   when multiple SMS share the same case number
 * @returns {Promise<Array<{ name: string, filePath: string, fileSize: number, originalUrl: string }>>}
 */
async function checkAndProcessCourtLinks(smsContent, downloadDir, caseNumber = null, smsId = null) {
  const urls = extractCourtUrls(smsContent);
  if (!urls || urls.length === 0) {
    return [];
  }

  console.log(`[CourtPDF] Found ${urls.length} court link(s) in SMS` + (caseNumber ? ` (case: ${caseNumber})` : ''));

  const allFiles = [];
  for (const url of urls) {
    console.log(`[CourtPDF] Processing court link: ${url}`);
    const files = await processCourtLink(url, downloadDir, caseNumber, smsId);
    allFiles.push(...files);
  }

  return allFiles;
}

/**
 * Check if a filename matches "传票" (court summons) pattern.
 * Matches filenames like: 传票.pdf, 传票（上海金锜镒信息服务有限公司）.pdf
 * @param {string} filename - Filename to check
 * @returns {boolean}
 */
function isSubpoenaFile(filename) {
  if (!filename) return false;
  return /传票/.test(filename);
}

/**
 * Find subpoena (传票) files from a list of downloaded file objects.
 * @param {Array<{ name: string, filePath: string }>} files - Array of downloaded file objects
 * @returns {Array<{ name: string, filePath: string }>} Files that match "传票"
 */
function findSubpoenaFiles(files) {
  if (!files || files.length === 0) return [];
  return files.filter(f => isSubpoenaFile(f.name));
}

export {
  extractCourtUrls,
  extractCaseNumber,
  splitIntoSmsMessages,
  extractUrlParams,
  fetchDocumentList,
  downloadPdf,
  processCourtLink,
  checkAndProcessCourtLinks,
  isSubpoenaFile,
  findSubpoenaFiles,
};

/**
 * Shared court-link post-processing for a freshly saved SMS.
 * Downloads PDFs from court e-service links, records them in the DB,
 * sends WeCom/Telegram notifications and detects subpoena files.
 * Used by BOTH the Android device monitor and the iOS backup importer
 * so the two pipelines behave identically.
 * @param {number} smsId - SMS database record ID
 * @param {string} smsContent - SMS text content
 * @param {string} deviceId - serial (Android) or UDID (iOS) for logs
 * @param {(event: object) => void} [onCourtDocsArrived] - optional UI event sink
 */
export async function processSmsCourtLinks(smsId, smsContent, deviceId, onCourtDocsArrived) {
  const { getSetting, addCourtDocument } = await import('./database.js');
  const { sendWecomWebhook, sendTelegramDocument } = await import('./pusher.js');
  // T10：下载目录解析收敛到 settingsService（口径不变：设置值或 <userData>/court_downloads）
  const { resolveCourtDownloadDir } = await import('./settingsService');

  const enabled = getSetting('court_enabled', 'false');
  if (enabled !== 'true') return;
  const downloadDir = resolveCourtDownloadDir();
  const caseNumber = extractCaseNumber(smsContent);
  if (caseNumber) console.log(`[${deviceId}] Case number detected: ${caseNumber}`);
  console.log(`[${deviceId}] Checking for court PDF links in SMS #${smsId}...`);
  try {
    const downloadedFiles = await checkAndProcessCourtLinks(smsContent, downloadDir, caseNumber, smsId);
    if (downloadedFiles.length === 0) {
      console.log(`[${deviceId}] No court PDFs found/downloaded from SMS #${smsId}`);
      return;
    }
    console.log(`[${deviceId}] Downloaded ${downloadedFiles.length} court PDF(s) from SMS #${smsId}`);
    const now = new Date().toISOString();
    // 卡⑧（裁决 B）：同批案号继承——本批抽不到案号的文件，若批内案号集
    // S={正文}∪{各文件 name/URL 抽取} 唯一，则显式带 case_number 入库
    // （写入即富化自动建案关联）。文件落盘位置**不变**：正文无案号时文件
    // 仍在「未识别案号」目录，行案号更新、文件不搬。
    // 动态 import 与本函数既有 database/pusher/settingsService 加载方式一致
    // （batchCaseNumber.ts 静态依赖本文件取抽取口径，动态侧避免静态环）。
    const { deriveBatchCaseInheritance } = await import('./db/batchCaseNumber');
    const inheritedList = deriveBatchCaseInheritance(
      downloadedFiles.map(f => ({ name: f.name, filePath: f.filePath, originalUrl: f.originalUrl })),
      smsContent,
    );
    // D15：入库富化已异步化（addCourtDocument 不再同步分类/建案）。
    // 循环入库后、事件/通知发出前等队列排空，否则渲染层收到 courtDocsArrived 时
    // 分类标签与案件关联还没落库（旧同步语义是「返回即可见」）。
    // 队列为毫秒级 SQL 的串行链，await 不阻塞 event loop。
    for (let i = 0; i < downloadedFiles.length; i++) {
      const file = downloadedFiles[i];
      const inheritedCaseNumber = inheritedList[i];
      if (inheritedCaseNumber) {
        console.log(`[CourtPDF] 案号未识别，继承同批: ${inheritedCaseNumber} (file=${file.name})`);
      }
      addCourtDocument({
        sms_id: smsId,
        original_url: file.originalUrl,
        document_name: file.name,
        file_path: file.filePath,
        file_size: file.fileSize,
        download_time: now,
        status: 'completed',
        // null/undefined → addCourtDocument 内部走既有 file_path+name+url 派生兜底（零改动）
        case_number: inheritedCaseNumber || null,
      });
    }
    // flush 永久 resolve（失败已在队列尾部记日志），不影响本函数既有 try/catch 语义。
    const { flushEnrichQueue } = await import('./db/documentService');
    await flushEnrichQueue();
    const webhookUrl = getSetting('wecom_webhook', '');
    if (webhookUrl) {
      const fileList = downloadedFiles.map(f =>
        `- ${f.name} (${(f.fileSize / 1024).toFixed(1)} KB)`
      ).join('\n');
      // T11-D：推送正文"设备"行走别名（deviceId 可能是 serial 或 iOS udid，
      // resolveDeviceLabel 旧 device_names 兜底层按原入参键查，两种形态都安全）。
      const { resolveDeviceLabel } = await import('./deviceIdentity/deviceLabels');
      const deviceLabel = resolveDeviceLabel(deviceId) || deviceId;
      const message = `法院文书 PDF 已下载\n\n设备: ${deviceLabel}\n共 ${downloadedFiles.length} 个文件:\n${fileList}`;
      sendWecomWebhook(webhookUrl, '⚖️ 法院文书下载', { '内容': message })
        .then(res => console.log(`[${deviceId}] WeCom court notification: ${res.success ? 'OK' : 'FAIL'}`))
        .catch(e => console.error(`[${deviceId}] WeCom court notification error:`, e.message));
    }
    const botToken = getSetting('tg_bot_token', '');
    const chatId = getSetting('tg_chat_id', '');
    if (botToken && chatId) {
      for (const file of downloadedFiles) {
        sendTelegramDocument(botToken, chatId, file.filePath)
          .then(res => console.log(`[${deviceId}] Telegram PDF forward: ${file.name} -> ${res.success ? 'OK' : 'FAIL'}`))
          .catch(e => console.error(`[${deviceId}] Telegram PDF forward error:`, e.message));
      }
    }
    const subpoenaFiles = findSubpoenaFiles(downloadedFiles);
    if (typeof onCourtDocsArrived === 'function') {
      onCourtDocsArrived({
        smsId,
        count: downloadedFiles.length,
        hasSubpoena: subpoenaFiles.length > 0,
        subpoenaFiles: subpoenaFiles.map(f => ({ name: f.name, filePath: f.filePath })),
      });
    }
  } catch (e) {
    console.error(`[${deviceId}] Error processing court PDFs:`, e.message);
  }
}
