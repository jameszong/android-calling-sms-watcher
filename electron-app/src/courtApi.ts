/**
 * 法院官方 API 的 HTTP 单一出处（法院签收回执卡，2026-12-01；任务书 §3.5）。
 *
 * 为什么单独成模块：`courtPdfDownloader.js` 的列表下载与 `courtReceipt.ts` 的
 * getSfhyKg/checkSdryxx/updateSdxxBySdzt 必须使用**同一份** UA/Origin/Referer/
 * Content-Type 头（法院侧按浏览器指纹校验）。复制第二份 headers 已被证明会漂移。
 *
 * 约束（架构宪法第 1 条）：只允许 zxfw.court.gov.cn 官方域；不带 Authorization
 * （短信链接场景没有 zxfwtoken，读端点无鉴权已取证；写端点按无 token 容错）。
 */
import https from 'node:https';

/** 法院官方 API 请求头（与旧 courtPdfDownloader.js 内联常量逐字一致） */
export const API_HEADERS = {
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
  'sec-ch-ua-platform': '"Windows"',
} as const;

export interface CourtJsonResponse {
  /** HTTP 状态码（0 = 未拿到响应） */
  statusCode: number;
  /** JSON.parse 结果；解析失败/空响应 → null（不抛） */
  json: unknown;
  /** 原始响应文本（诊断用；不得写入用户可见日志/通知） */
  raw: string;
}

/**
 * POST JSON 到法院端点并解析响应。
 * - 网络错误/超时 → reject（调用方按各自语义决定「继续签收」还是「记 check_error」）；
 * - JSON 解析失败 → resolve({ json: null })，让业务判定统一走「非成功」分支。
 */
export function postCourtJson(
  urlStr: string,
  body: string,
  timeoutMs = 30000,
): Promise<CourtJsonResponse> {
  return new Promise((resolve, reject) => {
    let urlObj: URL;
    try {
      urlObj = new URL(urlStr);
    } catch (e) {
      reject(e);
      return;
    }
    const options = {
      method: 'POST',
      headers: { ...API_HEADERS },
      timeout: timeoutMs,
    };
    const req = https.request(urlObj, options, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf-8');
        let json: unknown = null;
        if (raw) {
          try {
            json = JSON.parse(raw);
          } catch {
            json = null;
          }
        }
        resolve({ statusCode: res.statusCode ?? 0, json, raw });
      });
    });
    req.on('error', (e: Error) => reject(e));
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Request timeout'));
    });
    req.write(body);
    req.end();
  });
}