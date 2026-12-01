/**
 * Court PDF Downloader Module
 * Downloads PDF documents from court electronic service links (zxfw.court.gov.cn)
 * Ported from Python version: court_pdf_downloader.py
 */

import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
// P1-1（2026-10-12 修复轮 2）：短信时效判定复用 toEpochMs 单一出处（禁自造第二份
// 解析器；先例：pusher.js 同款 .js→.ts 静态 import）。环说明：本文件 ⇄ caseService
// ⇄ caseDomain（caseDomain 静态 import 本文件 isSubpoenaFile）——三方顶层都只有声明
// 与常量、不求值对方导出，与 caseService⇄caseDomain 既有环同一安全论证（ESM 提升）。
import { toEpochMs } from './db/caseService';
import { matchBuiltin } from './classifier/rules.ts';
import { getArchiveItemFolder } from './classifier/checklist.ts';
import { sanitizePathSegment } from './pathUtil';
// 2026-11-20 同名覆盖修复：同批文书名消歧（_1/_2）与写盘防覆盖（_2/_3）单一出处；
// 命名面替代旧的「smsId/msgIdx 后缀 + writeFileSync 覆盖」事故组合（任务书 §1.1）。
import { assignCourtFileNames, ensureUniqueFilePath } from './courtFileName.ts';
// 2026-12-01 签收回执卡：API_HEADERS / postCourtJson 单一出处（courtReceipt.ts 共用，
// 禁止在本文件再抄一份浏览器头）。
import { API_HEADERS, postCourtJson } from './courtApi';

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
 * 日志脱敏：只保留 `protocol//host/pathname`，**丢弃 search 与 hash**（P1-2，2026-12-01）。
 * 法院短信链接的 sdbh/qdbh/sdsin 与 SPA hash 路由、OSS 文件签名参数全部在 query/hash 里，
 * 完整 URL 一旦进 console 就随日志落盘；本函数是日志面唯一 URL 出口（禁止再直接拼接 url）。
 * @param {string} url - 任意 URL（可为 null/undefined/非法串）
 * @returns {string} 仅 `https://host/path`；解析失败 → '[invalid-url]'
 */
function redactCourtUrl(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return '[invalid-url]';
  }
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
    // 2026-12-01 签收回执卡：新链接形态带 mm（原三参契约保留，mm 缺省 null）。
    let mm = searchParams.get('mm');

    // Fallback: if URL had no normal query but has '?' in the full URL string
    if (!sdbh || !qdbh || !sdsin) {
      const qMarkIdx = url.indexOf('?');
      if (qMarkIdx !== -1) {
        const rawQuery = url.substring(qMarkIdx + 1);
        const sp = new URLSearchParams(rawQuery);
        sdbh = sdbh || sp.get('sdbh');
        qdbh = qdbh || sp.get('qdbh');
        sdsin = sdsin || sp.get('sdsin');
        mm = mm || sp.get('mm');
      }
    }

    if (sdbh && qdbh && sdsin) {
      // 2026-12-01 签收回执卡隐私口径（任务书 §3.7）：日志不带 sdsin；
      // 号码解析日志同理只留来源、不留完整号码。
      console.log(`[CourtPDF] Extracted params: sdbh=${sdbh}, qdbh=${qdbh}`);
      return { sdbh, qdbh, sdsin, mm: mm || null };
    } else {
      console.warn(`[CourtPDF] Could not extract all required params from URL: ${redactCourtUrl(url)}`);
      return null;
    }
  } catch (e) {
    console.error(`[CourtPDF] Error parsing URL params from ${redactCourtUrl(url)}:`, e.message);
    return null;
  }
}

/**
 * dxqm（短信签名/签字确认）两步取件端点（2026-10-12 12368 新链接兼容）。
 * 只读 GET，无鉴权、无 cookie，仅需 UA+Referer（复用 API_HEADERS）。
 * 红线：**只允许这两个端点**，严禁 submitDxqm / signPdf* 等任何变更/签署端点。
 */
const DXQM_DATA_URL = 'https://zxfw.court.gov.cn/yzw/yzw-qrcode/api/v1/dxqm/getDxqmData';
const DXQM_PDF_URL = 'https://zxfw.court.gov.cn/yzw/yzw-qrcode/qrcode/pub/openapi/v1/downloadDxqmPdf';

/**
 * id 尾部连续「标点/空白」字符集（2026-10-12 修复轮 R3）。
 * 中文短信里链接后常**无空格直接跟「。」**，而 COURT_URL_PATTERN 的 `[^\s]+`
 * 会把标点吞进 URL ⇒ id 带脏尾 ⇒ 取件端 success=false ⇒ 72h 窗口一过，
 * 文书因一个标点永久丢失。
 * 口径：只剥**尾部**（首尾空白另有 trim 兜底，前缀不动）；剥离后为空 → null
 * （fail-loud，由调用方落失败占位行）。字符集 = 空白 + 全角
 * `。，、；：！？）】」』…“”‘’` + 半角 `" ' , . ; : ! ? ) ]`。
 * **不做 hex 白名单**（服务端权威、格式演化不猜——James 裁决，勿加）。
 */
const DXQM_ID_TRAILING_JUNK_RE = /[\s。，、；：！？）】」』…“”‘’"'.,;:!?)\]]+$/;

/**
 * Extract the dsrid of a dxqm（签字确认）SPA link.
 * The link shape is `…/zxfw/index.html#/pagesOther/pc/dxqm/index?id=<hex>`：
 * the route + query live in the **hash fragment**, so `URL.searchParams` never
 * sees them (Same trap as extractUrlParams, kept as a separate exported function
 * so the list-link contract of extractUrlParams stays untouched).
 * @param {string} url - Full court URL
 * @returns {{ id: string } | null} `{ id }`（已剥尾部标点/空白）when the route matches and the
 * cleaned id is non-empty, else null
 */
function extractDxqmParams(url) {
  try {
    const parsed = new URL(url);
    const frag = parsed.hash || '';
    const qIdx = frag.indexOf('?');
    if (qIdx === -1) return null;
    if (!frag.slice(0, qIdx).includes('pagesOther/pc/dxqm/index')) return null;
    const rawId = new URLSearchParams(frag.slice(qIdx + 1)).get('id');
    if (!rawId || !rawId.trim()) return null;
    // 去首尾空白 + 剥离尾部标点（见 DXQM_ID_TRAILING_JUNK_RE 口径注释）；
    // 其余字符原样透传：真脏 id 仍由取件端 success=false + 失败占位行兜底，
    // 这里不做格式猜测。
    const cleanId = rawId.trim().replace(DXQM_ID_TRAILING_JUNK_RE, '');
    if (!cleanId) return null;
    return { id: cleanId };
  } catch (e) {
    console.warn(`[CourtPDF] Error parsing dxqm params from ${redactCourtUrl(url)}:`, e.message);
    return null;
  }
}

/**
 * Fetch document list from court API.
 * @param {{ sdbh: string, qdbh: string, sdsin: string, mm?: string|null }} params - URL parameters
 * @returns {Promise<Array<{ name: string, url: string }>>} Array of documents
 */
async function fetchDocumentList(params) {
  const documents = [];
  // 2026-12-01 签收回执卡：新链接形态带 mm；仅非空时进 body（无 mm 行为不变）。
  const payloadObj = {
    sdbh: params.sdbh,
    qdbh: params.qdbh,
    sdsin: params.sdsin
  };
  if (params.mm) payloadObj.mm = params.mm;
  const payload = JSON.stringify(payloadObj);

  console.log(`[CourtPDF] Calling API: ${API_ENDPOINT_URL} with params: sdbh=${params.sdbh}`);

  try {
    const response = await postCourtJson(API_ENDPOINT_URL, payload, 30000);
    const apiData = response.json;

    if (apiData && apiData.code === 200 && apiData.data && Array.isArray(apiData.data)) {
      console.log(`[CourtPDF] Found ${apiData.data.length} documents in API response`);

      for (const doc of apiData.data) {
        const name = doc.c_wsmc;
        const url = doc.wjlj;
        // c_wsbh = 法院侧每条文书唯一编号（同名两页也各一个），旧实现丢弃导致
        // 同名覆盖后无法审计区分；保留供消歧/审计（命名仍走 assignCourtFileNames）。
        const wsbh = doc.c_wsbh;
        if (name && url) {
          documents.push({ name, url, wsbh });
          console.log(`[CourtPDF] Document: ${name} -> ${redactCourtUrl(url)}`);
        } else {
          // P1-2：不 dump 原始 doc（wjlj 是带签名的 OSS URL）——只留字段存在性与文书名。
          console.warn(
            '[CourtPDF] Skipping document entry missing name/url:',
            JSON.stringify({ name: name ?? null, hasUrl: Boolean(url), wsbh: wsbh ?? null }).slice(0, 200),
          );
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
 * @returns {Promise<string|null>} Full file path on success（ensureUniqueFilePath
 *   消歧后的实际路径，同名既有文件时带 _2/_3…），null on failure
 */
async function downloadPdf(pdfUrl, filename, downloadDir) {
  // Ensure directory exists
  fs.mkdirSync(downloadDir, { recursive: true });

  // Ensure filename has .pdf extension
  if (!filename.toLowerCase().endsWith('.pdf')) {
    filename += '.pdf';
  }

  // Sanitize filename（2026-11-20 起同批消歧归 assignCourtFileNames/_2 落盘防覆盖；
  // 旧 smsId 后缀参数已移除——批量误把 msgIdx 当 smsId 传 → 整批 _0 覆盖丢页）
  filename = filename.replace(/[<>:"/\\|?*]/g, '_');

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
          console.log(`[CourtPDF] Redirecting to: ${redactCourtUrl(redirectUrl)}`);
          downloadPdf(redirectUrl, filename, downloadDir).then(resolve);
          return;
        }

        if (res.statusCode !== 200) {
          console.error(`[CourtPDF] HTTP ${res.statusCode} when downloading: ${redactCourtUrl(pdfUrl)}`);
          resolve(null);
          return;
        }

        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          try {
            const data = Buffer.concat(chunks);
            // 绝不覆盖：目标已存在落到 _2/_3…（同名覆盖丢页事故的根修；
            // 重定向递归分支同名同待遇——递归调用重新走一遍本函数）。
            const finalPath = ensureUniqueFilePath(downloadDir, filename, fs.existsSync);
            fs.writeFileSync(finalPath, data);
            const fileSize = fs.statSync(finalPath).size;
            console.log(`[CourtPDF] Downloaded: ${path.basename(finalPath)} (${fileSize} bytes)`);
            resolve(finalPath);
          } catch (e) {
            console.error(`[CourtPDF] Error writing file ${filename}:`, e.message);
            resolve(null);
          }
        });
      });

      req.on('error', (e) => {
        console.error(`[CourtPDF] Error downloading ${redactCourtUrl(pdfUrl)}:`, e.message);
        resolve(null);
      });
      req.on('timeout', () => {
        req.destroy();
        console.error(`[CourtPDF] Timeout downloading: ${redactCourtUrl(pdfUrl)}`);
        resolve(null);
      });
      req.end();
    } catch (e) {
      console.error(`[CourtPDF] Error setting up download for ${redactCourtUrl(pdfUrl)}:`, e.message);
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
 * Process a single court link through the full download pipeline — **detailed 层**
 * （2026-12-01 签收回执卡）。旧 `processCourtLink` 是本函数的 files 薄包装。
 *
 * @param {string} url - Court URL
 * @param {string} downloadDir - Base directory to save downloaded files
 * @param {string|null} [caseNumber=null] - Optional case number for subfolder
 * @param {number|null} [smsId=null] - 保留入参（调用方签名兼容）
 * @returns {Promise<{
 *   files: Array<{ name: string, filePath: string, fileSize: number, originalUrl: string }>,
 *   originalUrl: string,
 *   kind: 'wssd'|'dxqm'|'unknown',
 *   params: { sdbh: string, qdbh: string, sdsin: string, mm: string|null } | null,
 *   expected: number,
 *   downloaded: number,
 *   complete: boolean
 * }>}
 */
async function processCourtLinkDetailed(url, downloadDir, caseNumber = null, smsId = null) {
  // dxqm（短信签名/签字确认）是单文件两步取件的另一条链路，与 sdbh/qdbh/sdsin
  // 列表链路无关：命中即整条走专用实现，列表逻辑零改动。dxqm 永不产生回执。
  void smsId; // 签名兼容占位（不再参与文件名后缀，2026-11-20）
  const dxqm = extractDxqmParams(url);
  if (dxqm) {
    const files = await processDxqmLink(url, downloadDir, caseNumber, smsId, dxqm.id);
    return {
      files,
      originalUrl: url,
      kind: 'dxqm',
      params: null,
      expected: 1,
      downloaded: files.length,
      complete: files.length === 1,
    };
  }

  const params = extractUrlParams(url);
  if (!params) {
    console.error(`[CourtPDF] Failed to extract parameters from URL: ${redactCourtUrl(url)}`);
    return {
      files: [],
      originalUrl: url,
      kind: 'unknown',
      params: null,
      expected: 0,
      downloaded: 0,
      complete: false,
    };
  }

  const documents = await fetchDocumentList(params);
  if (!documents || documents.length === 0) {
    console.warn(`[CourtPDF] No documents found for URL: ${redactCourtUrl(url)}`);
    return {
      files: [],
      originalUrl: url,
      kind: 'wssd',
      params,
      expected: 0,
      downloaded: 0,
      complete: false,
    };
  }

  // 同名覆盖修复（任务书 §1.1）：同批文件名由 assignCourtFileNames 统一消歧
  // （同名 → _1/_2，唯一名不动），替代旧的 smsId 后缀（批量曾把 msgIdx 当
  // smsId 传 → 整批 _0 直接覆盖丢页）；落盘再经 downloadPdf 的
  // ensureUniqueFilePath 双保险，绝不覆盖磁盘既有文件。
  const assignedNames = assignCourtFileNames(documents);

  const downloadedFiles = [];
  for (const [docIndex, doc] of documents.entries()) {
    // D11-5: 按归档分类建子目录。先做轻量分类（内置规则，无 DB），确定归档项。
    const builtinMatch = matchBuiltin(doc.name);
    const archiveItem = builtinMatch?.itemCode ?? 'p10'; // 未命中归入"其他材料"
    // 案号来自短信正文/文件名，必须与 legalDocUpload.js 同口径过 path 消毒；
    // 无案号时与上传管线一致，落「未识别案号」第一层文件夹（原先直接落在 downloadDir 顶层，
    // 归档项目录会与各案号文件夹混排）。
    const baseDir = caseNumber
      ? path.join(downloadDir, sanitizePathSegment(caseNumber), getArchiveItemFolder(archiveItem))
      : path.join(downloadDir, '未识别案号', getArchiveItemFolder(archiveItem));

    const assignedName = assignedNames[docIndex];
    console.log(`[CourtPDF] Downloading to: ${baseDir}${caseNumber ? ' (case: ' + caseNumber + ')' : ''} (archive: ${archiveItem}, name: ${assignedName})`);

    const filepath = await downloadPdf(doc.url, assignedName, baseDir);
    if (filepath) {
      try {
        const fileSize = fs.statSync(filepath).size;
        downloadedFiles.push({
          // name = 最终落盘文件名（含 _1/_2 消歧后缀），让 DB document_name/标题
          // 能区分同名两页；不再记 API 原名（同名时两页同名无法分辨）。
          name: path.basename(filepath),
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
  return {
    files: downloadedFiles,
    originalUrl: url,
    kind: 'wssd',
    params,
    expected: documents.length,
    downloaded: downloadedFiles.length,
    complete: downloadedFiles.length === documents.length,
  };
}

/**
 * 旧导出（手动测试下载/批量/修复路径）：返回 detailed.files，签名与行为不变。
 * @param {string} url - Court URL
 * @param {string} downloadDir - Base directory to save downloaded files
 * @param {string|null} [caseNumber=null] - Optional case number for subfolder
 * @param {number|null} [smsId=null] - 保留入参（调用方签名兼容）
 * @returns {Promise<Array<{ name: string, filePath: string, fileSize: number, originalUrl: string }>>}
 */
async function processCourtLink(url, downloadDir, caseNumber = null, smsId = null) {
  const detailed = await processCourtLinkDetailed(url, downloadDir, caseNumber, smsId);
  return detailed.files;
}

/**
 * Download the single PDF behind a dxqm（短信签名/签字确认）link — two steps:
 *   1. GET getDxqmData?dsrid=<id>  → { success, createId, sfyqm, message }
 *   2. GET downloadDxqmPdf?id=<createId>&random=<float> → raw PDF bytes
 * `sfyqm === true`（已签）时 createId 仍然返回，照常下载（不做签署状态分支）。
 * 硬约束：PDF 只在 72h 签字窗口内可取；窗口关闭时 success=false ⇒ 返回 []，
 * 由调用方的失败占位行兜底（取不到属预期，不是缺陷）。
 * @param {string} url - Original dxqm court URL (记录为 originalUrl，供失败占位/去重比对)
 * @param {string} downloadDir - Base directory to save the file
 * @param {string|null} [caseNumber=null] - Optional case number for subfolder
 * @param {number|null} [smsId=null] - 保留入参（调用方签名兼容），不再用于文件名后缀
 * @param {string} id - dsrid extracted by extractDxqmParams
 * @returns {Promise<Array<{ name: string, filePath: string, fileSize: number, originalUrl: string }>>}
 */
async function processDxqmLink(url, downloadDir, caseNumber = null, smsId = null, id) {
  void smsId; // 签名兼容占位（不再参与文件名后缀，2026-11-20）
  if (!id) {
    console.error(`[CourtPDF] processDxqmLink called without dsrid: ${redactCourtUrl(url)}`);
    return [];
  }

  const detailUrl = `${DXQM_DATA_URL}?dsrid=${encodeURIComponent(id)}`;
  let data;
  try {
    const response = await httpsRequest(new URL(detailUrl), { headers: API_HEADERS, timeout: 30000 });
    if (response.statusCode !== 200) {
      console.warn(`[CourtPDF] dxqm getDxqmData HTTP ${response.statusCode} for ${redactCourtUrl(url)}`);
      return [];
    }
    data = JSON.parse(response.data.toString('utf-8'));
  } catch (e) {
    console.warn(`[CourtPDF] dxqm getDxqmData failed for ${redactCourtUrl(url)}:`, e.message);
    return [];
  }

  if (!data || !data.success || !data.createId) {
    // 窗口已关/链接失效的正常路径：message 是法院侧原因，如实记日志
    console.warn(
      `[CourtPDF] dxqm link not retrievable for ${redactCourtUrl(url)}: success=${data ? data.success : 'n/a'}` +
        (data && data.message ? `, message=${data.message}` : ''),
    );
    return [];
  }

  const targetDir = caseNumber ? path.join(downloadDir, caseNumber) : downloadDir;
  const baseName = caseNumber ? `${caseNumber}-签字确认` : '签字确认文书';
  const pdfUrl = `${DXQM_PDF_URL}?id=${encodeURIComponent(data.createId)}&random=${Math.random()}`;
  console.log(`[CourtPDF] dxqm PDF: ${baseName} -> ${targetDir}${caseNumber ? ' (case: ' + caseNumber + ')' : ''}`);

  const filepath = await downloadPdf(pdfUrl, baseName, targetDir);
  if (!filepath) return [];

  // P2-5（修复轮 2）：%PDF 魔数校验——downloadDxqmPdf 若对失效 createId 返
  // 200 错误页（HTML/JSON），现状会被记 completed 绕过失败占位兜底（列表链路
  // 同源旧习，本卡只对 dxqm 分支收口，不碰 downloadPdf 本体）。
  // 只读头 5 字节（勿整文件 readFileSync——文书可达数十 MB）。
  // 读失败（罕见 IO 异常）保文件不删：判不了≠不是 PDF，维持旧行为。
  let notPdf = false;
  try {
    const fd = fs.openSync(filepath, 'r');
    try {
      const head = Buffer.alloc(5);
      const read = fs.readSync(fd, head, 0, 5, 0);
      notPdf = read < 5 || head.toString('latin1') !== '%PDF-';
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    console.warn(`[CourtPDF] dxqm magic-check read failed for ${filepath} (keep file):`, e.message);
  }
  if (notPdf) {
    console.warn(
      `[CourtPDF] dxqm download is not a PDF (missing %PDF magic) for ${redactCourtUrl(url)} — discarding ${filepath}`,
    );
    try {
      fs.unlinkSync(filepath);
    } catch (e) {
      console.warn(`[CourtPDF] dxqm magic-check unlink failed for ${filepath}:`, e.message);
    }
    return []; // → 调用方失败占位兜底
  }

  try {
    const fileSize = fs.statSync(filepath).size;
    // name 记展示名（不含 smsId 落盘后缀），与列表链路 record doc.name 的既有口径一致
    return [{ name: `${baseName}.pdf`, filePath: filepath, fileSize, originalUrl: url }];
  } catch (e) {
    console.error(`[CourtPDF] Stat error for ${filepath}:`, e.message);
    return [];
  }
}

/**
 * Check SMS content for court links and process all found links — **detailed 层**
 * （2026-12-01 签收回执卡：给回执编排 expected/downloaded/kind/params）。
 * 旧 `checkAndProcessCourtLinks` 是本函数的 files 薄包装。
 * @param {string} smsContent - SMS text content
 * @param {string} downloadDir - Directory to save downloaded files
 * @param {string|null} [caseNumber=null] - Optional case number
 * @param {number|null} [smsId=null] - 透传保留（签名兼容）
 * @returns {Promise<{ files: Array<object>, links: Array<object> }>}
 */
async function checkAndProcessCourtLinksDetailed(smsContent, downloadDir, caseNumber = null, smsId = null) {
  const urls = extractCourtUrls(smsContent);
  if (!urls || urls.length === 0) {
    return { files: [], links: [] };
  }

  console.log(`[CourtPDF] Found ${urls.length} court link(s) in SMS` + (caseNumber ? ` (case: ${caseNumber})` : ''));

  const files = [];
  const links = [];
  for (const url of urls) {
    console.log(`[CourtPDF] Processing court link: ${redactCourtUrl(url)}`);
    const detailed = await processCourtLinkDetailed(url, downloadDir, caseNumber, smsId);
    files.push(...detailed.files);
    links.push(detailed);
  }

  return { files, links };
}

/**
 * Check SMS content for court links and process all found links.
 * This is the main entry point called from deviceMonitor.js（及同步/iOS 导入）。
 * @param {string} smsContent - SMS text content
 * @param {string} downloadDir - Directory to save downloaded files
 * @param {string|null} [caseNumber=null] - Optional case number; if provided, files saved to
 *   downloadDir/[案号消毒]/[归档项]/（无案号时落 downloadDir/未识别案号/[归档项]/）
 * @param {number|null} [smsId=null] - 透传保留（签名兼容），不再参与文件名后缀
 * @returns {Promise<Array<{ name: string, filePath: string, fileSize: number, originalUrl: string }>>}
 */
async function checkAndProcessCourtLinks(smsContent, downloadDir, caseNumber = null, smsId = null) {
  const detailed = await checkAndProcessCourtLinksDetailed(smsContent, downloadDir, caseNumber, smsId);
  return detailed.files;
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
  extractDxqmParams,
  redactCourtUrl,
  fetchDocumentList,
  downloadPdf,
  processCourtLink,
  processCourtLinkDetailed,
  processDxqmLink,
  checkAndProcessCourtLinks,
  checkAndProcessCourtLinksDetailed,
  shouldTrackDownloadFailure,
  FAILURE_TRACK_MAX_AGE_DAYS,
  isSubpoenaFile,
  findSubpoenaFiles,
};

/**
 * 下载失败占位行/待办/通知的短信时效上限（天）。
 * P1-1 裁决（2026-10-12 修复轮 2）：首轮全量同步/新设备/iOS 全量导入会把全部
 * 历史法院短信一次性派发，陈年死链接逐条落占位行+派生待办+本地通知＝通知风暴
 * +工作台被假紧急待办灌满（syncManager.js:407「历史批量必然刷屏」先例，当年
 * 因此显式跳过 pushNotification，本卡本地通知继承同一抑制口径）。
 * **与工作台待办到达窗默认 7 天口径同参**（caseDomain.collectWorkbenchSnapshot
 * windowDays 缺省 7）。
 */
const FAILURE_TRACK_MAX_AGE_DAYS = 7;

/**
 * 该短信的下载失败是否值得落占位行/派生待办/弹通知（纯函数，可单测）。
 * 时效内（距今 ≤ FAILURE_TRACK_MAX_AGE_DAYS 天）→ true；
 * 时间缺失/不可解析 → **fail-open 视为新鲜**（宁多占位不漏报近期链接；
 * 与 caseDomain 到达窗「为空/不可解析按窗内处理」同一口径）。
 * @param {string|null|undefined} smsTime - 短信时间串（ISO-Z 或 naive-CST，双格式经 toEpochMs）
 * @param {number} [nowMs] - 注入的「现在」（测试用；生产走 Date.now()）
 * @returns {boolean}
 */
function shouldTrackDownloadFailure(smsTime, nowMs = Date.now()) {
  const ms = toEpochMs(smsTime == null ? null : String(smsTime));
  if (ms === null) return true;
  return nowMs - ms <= FAILURE_TRACK_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
}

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
 * @param {{ notify?: boolean, smsTime?: string|null, receipt?: boolean,
 *   resolveReceiptPhones?: () => string[]|Promise<string[]> }} [opts] - P1-1 门控参数：
 *   `smsTime` = 短信时间（缺省/不可解析 = 视为新鲜）；仅时效内才落失败占位行。
 *   `notify` = 本地通知开关（缺省开）；批量路径（同步增量/iOS 导入）传
 *   `{ notify: false, smsTime }`——失败静默回落旧行为（仅 console log）。
 *   `receipt` = 2026-12-01 签收回执卡：仅**实时**链路传 true；缺省 false（同步/iOS/
 *   手动测试下载不自动签收）。`resolveReceiptPhones` = 双卡号码候选注入（复数，
 *   每批只调一次）。
 */
export async function processSmsCourtLinks(smsId, smsContent, deviceId, onCourtDocsArrived, opts = {}) {
  const { getSetting, addCourtDocument, addFailedCourtDocument } = await import('./database.js');
  const { sendWecomWebhook, sendTelegramDocument, showLocalNotification } = await import('./pusher.js');
  // T10：下载目录解析收敛到 settingsService（口径不变：设置值或 <userData>/court_downloads）
  const { resolveCourtDownloadDir } = await import('./settingsService');

  const enabled = getSetting('court_enabled', 'false');
  if (enabled !== 'true') return;
  const downloadDir = resolveCourtDownloadDir();
  const caseNumber = extractCaseNumber(smsContent);
  if (caseNumber) console.log(`[${deviceId}] Case number detected: ${caseNumber}`);
  const courtUrls = extractCourtUrls(smsContent);
  // 建案不再只靠「下载成功入库」这一副作用：法院短信（带链接）只要有案号就建档，
  // 下载成败与建案解耦（链接过期/窗口关闭也要能见到案件）。幂等单一建档入口，
  // 失败只记日志、绝不阻断下载主流程。
  // ⚠ P1-1 裁决明确**建案不加时效门控**（勿后人「顺手」补）：历史法院短信的案号
  // 是真实案件，归档是 ⑧ 同批继承回填的先行语义；案号去重幂等，非逐链接噪音。
  if (caseNumber && courtUrls.length > 0) {
    try {
      const { upsertCaseFromCaseNumber } = await import('./db/caseService');
      upsertCaseFromCaseNumber(caseNumber);
      console.log(`[${deviceId}] Case ensured from SMS case number: ${caseNumber}`);
    } catch (e) {
      console.error(`[${deviceId}] Ensure case from case number failed:`, e.message);
    }
  }
  console.log(`[${deviceId}] Checking for court PDF links in SMS #${smsId}...`);
  try {
    // 2026-12-01：detailed 层同时给出每个链接的 kind/expected/downloaded，
    // 供回执编排判定「该送达批次是否全部落盘」；旧文件数组语义不变。
    const { files: downloadedFiles, links } = await checkAndProcessCourtLinksDetailed(
      smsContent,
      downloadDir,
      caseNumber,
      smsId,
    );
    // 失败兜底：链接没产出任何文件（链接过期/72h 窗口关闭/端点变更）时落一条
    // status='failed' 占位行——用户可见（文书库红 tag）+ 派生待办 doc_download_failed。
    // addFailedCourtDocument 自身幂等（同 sms_id+url），重复同步不重复占位。
    // P1-1（修复轮 2）：占位块整体按短信时效门控（四路统一：实时/历史同步/增量/
    // iOS 导入都经本函数）；陈旧短信只 console log 静默回落旧行为——
    // syncManager.js:407「历史批量必然刷屏」先例同款抑制。
    // 通知（仅时效命中时才有）额外要 opts.notify !== false；「已记入待办」
    // 文案真值由门控结构保证（通知在占位块内，块内即已建行）。
    const succeededUrls = new Set(downloadedFiles.map(f => f.originalUrl));
    const failedUrls = courtUrls.filter(u => !succeededUrls.has(u));
    if (failedUrls.length > 0) {
      console.log(`[${deviceId}] ${failedUrls.length} court link(s) not downloaded from SMS #${smsId}`);
    }
    if (failedUrls.length > 0 && shouldTrackDownloadFailure(opts.smsTime)) {
      for (const failedUrl of failedUrls) {
        try {
          addFailedCourtDocument({
            sms_id: smsId,
            original_url: failedUrl,
            case_number: caseNumber || null,
          });
        } catch (e) {
          console.error(`[${deviceId}] Failed to record failed court document:`, e.message);
        }
      }
      if (opts.notify !== false) {
        try {
          // T11-D 同口径：通知正文「设备」行走别名（deviceId 可能是 serial 或 iOS udid）
          const { resolveDeviceLabel } = await import('./deviceIdentity/deviceLabels');
          const deviceLabel = resolveDeviceLabel(deviceId) || deviceId;
          showLocalNotification(
            '⚖️ 法院文书下载失败',
            `设备: ${deviceLabel}\n${failedUrls.length} 个法院链接未能自动下载，已记入待办`,
          );
        } catch (e) {
          console.error(`[${deviceId}] Failed to show download-failure notification:`, e.message);
        }
      }
    }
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
    // 2026-12-01 签收回执（任务书 §3.3.3）：放在成功分支末尾——文件已落盘、
    // addCourtDocument 已执行、flushEnrichQueue 已完成、通知/事件已发出之后。
    // 仅 opts.receipt === true（实时链路）会真正进入编排；模块内部全 try/catch，
    // 此处再兜一层：回执失败绝不阻断下载、入库、事件或推送。
    // v2/A2：号码注入为复数（主进程 = resolveDeviceOwnNumbers，双卡候选 ≤2）。
    // smsContent 供证件号断链兜底做原告抬头唯一匹配。
    try {
      const { runAutoReceipts } = await import('./courtReceipt');
      const resolvePhones = opts.resolveReceiptPhones;
      await runAutoReceipts({
        links,
        smsId,
        deviceId,
        caseNumber,
        smsContent,
        enabled: opts.receipt === true,
        resolvePhones,
      });
    } catch (e) {
      console.error(`[${deviceId}] Court receipt error:`, e.message);
    }
  } catch (e) {
    console.error(`[${deviceId}] Error processing court PDFs:`, e.message);
  }
}
