/**
 * AI PDF Extractor（TypeScript 版，2026-09 替代旧 aiPdfExtractor.js）
 *
 * 用视觉大模型从法院文书（传票等）PDF 首页提取开庭信息 / 案号 / 交费通知书期限金额。
 *
 * HTTP 与 JSON 容错解析唯一在 requestVisionJson（2026-10-08 收编），
 * callVisionAPI（开庭四要素归一）与 extractFeeInfoByAI（交费字段归一）共消费该管线。
 *
 * 与旧版唯一的能力差异：PDF 首页渲染不再 spawn 外部 `python + PyMuPDF`，
 * 改为纯 JS/WASM 的 pdfKit（pdfjs-dist + @napi-rs/canvas），彻底消除本机 Python 运行时依赖（见 CLAUDE.md 架构宪法）。
 *
 * 出站请求只发往用户在设置中自配 API key 的 AI 服务；未配置 key 直接返回错误，不调用网络。
 */
import fs from 'node:fs';
import { renderPdfFirstPageBase64 } from './pdfKit';
// 交费提取结果形状（type-only：编译期擦除，与本文件的运行时依赖图无环；
// 字段形状单一出处在 fees/feeExtractor 的 FeeExtraction，禁再造第二份同名接口）。
import type { FeeExtraction } from './fees/feeExtractor';

/** 视觉模型配置（全部来自 settings，由调用方 main.js 组装） */
export interface VisionApiConfig {
  apiUrl: string;
  apiKey: string;
  model: string;
}

/** 开庭四要素提取结果（字段缺失时为空字符串） */
export interface HearingExtraction {
  court_name: string;
  case_number: string;
  hearing_time: string;
  hearing_location: string;
}

/**
 * 将 PDF 首页渲染为 base64 PNG（无 data URI 前缀）。
 * 保留旧函数名 pdfPageToBase64 以兼容既有调用习惯。
 */
export async function pdfPageToBase64(pdfPath: string, dpi = 150): Promise<string> {
  const { data } = await renderPdfFirstPageBase64(pdfPath, dpi);
  return data;
}

/** 开庭信息提取 prompt */
export function buildExtractionPrompt(): string {
  return `你是一个法院传票信息提取助手。请从这张传票图片中精确提取开庭信息，以严格的JSON格式返回。

返回格式（不要添加markdown代码块标记，只返回纯JSON）：
{"court_name":"法院全称","case_number":"案号","hearing_time":"YYYY-MM-DD HH:mm","hearing_location":"开庭地点"}

字段提取规则：
- court_name: 传票顶部的法院名称，如"宣威市人民法院"。如果图片中法院名称不完整，从案号中的省份缩写推断
- case_number: 案号格式为（年份）汉字+数字+案件类型+序号+号，如"（2026）云0381民初3259号"。注意"执保""执"等类型
- hearing_time: "应到时间"后的日期时间，转换为YYYY-MM-DD HH:mm格式。中文数字需转换（如"○"→"0"、"十七日"→"17"）
- hearing_location: "应到处所"后的地点文字

如果某个字段在图片中找不到，该字段值设为空字符串""。`;
}

/** 案号提取 prompt */
export function buildCaseNumberPrompt(): string {
  return `你是一个法院文书案号提取助手。请从这张法院文书图片中查找案号并返回严格的JSON。

案号格式示例：
- （2026）云2504民初1928号
- （2025）京0105民初12345号
- （2026）黔0221执225号
- （2024）粤0305民初8888号

返回格式（不要添加markdown代码块标记，只返回纯JSON）：
{"case_number":"完整案号"}

规则：
- case_number 必须是完整案号，包含全角括号（）、省份/法院代码、案件类型、序号和"号"字
- 如果图片中能找到案号，返回完整案号；找不到则 case_number 设为空字符串""
- 注意区分正文中的日期和案号，只提取格式正确的案号`;
}

/**
 * 宽松 JSON 对象解析（视觉/文本模型输出的容错单一出处，D15-2 收编）：
 * 依次尝试 ①整串 JSON ②markdown 代码块内 JSON ③正文中首个 `{…}` 片段。
 * 全部失败抛错（调用方决定是否降级）。
 * **顺序即语义**：整串优先，避免正文里的花括号片段抢在真 JSON 之前命中。
 */
export function parseLooseJsonObject(content: string): Record<string, unknown> {
  try {
    return JSON.parse(content) as Record<string, unknown>;
  } catch {
    // 兼容模型返回 markdown 代码块或前后带说明文字的情况
    const jsonMatch = content.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
    if (jsonMatch) {
      return JSON.parse(jsonMatch[1].trim()) as Record<string, unknown>;
    }
    const braceMatch = content.match(/\{[\s\S]*\}/);
    if (braceMatch) {
      return JSON.parse(braceMatch[0]) as Record<string, unknown>;
    }
    throw new Error(`Could not parse JSON from response: ${content.substring(0, 200)}`);
  }
}

/** chat/completions 请求体（视觉与纯文本两形态共用；仅响应格式与 token 上限不同） */
interface ChatPayloadOptions {
  maxTokens: number;
  /** true ⇒ 请求体带 response_format: json_object */
  jsonMode: boolean;
}

/**
 * chat/completions HTTP 薄壳（**本文件唯一出口**）：组包 → POST → 取回 content 文本。
 * requestVisionJson / callVisionApiForText / callTextChatJson 三处共用，Bearer 头、
 * 非 2xx 错误串、空响应判定只有这一份（CLAUDE.md「一件事只允许一个出处」）。
 * @param content 一组 OpenAI 兼容消息内容块（视觉=image+text，纯文本=[{type:'text'}]）
 */
async function postChatCompletion(
  content: Array<Record<string, unknown>>,
  config: VisionApiConfig,
  opts: ChatPayloadOptions,
  timeoutMs: number,
): Promise<string> {
  const { apiUrl, apiKey, model } = config;
  const requestBody: Record<string, unknown> = {
    model: model || 'doubao-vision-pro-32k',
    messages: [{ role: 'user', content }],
    max_tokens: opts.maxTokens,
    temperature: 0,
  };
  if (opts.jsonMode) requestBody.response_format = { type: 'json_object' };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`Vision API error ${response.status}: ${errText.substring(0, 200)}`);
    }

    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = data?.choices?.[0]?.message?.content;
    if (!text) {
      throw new Error('Empty response from Vision API');
    }
    return text;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * 视觉模型调用核心（2026-10-08 交费 LLM 回退时自 callVisionAPI 收编）：
 * 组装 OpenAI 兼容请求体 → POST（60s 超时）→ 解析模型返回的 JSON
 * （含 markdown 代码块 / 裸文本内嵌 JSON 兼容），**不做任何字段归一**，失败抛错。
 * callVisionAPI（开庭四要素）与 extractFeeInfoByAI（交费期限/金额）共用本管线——
 * HTTP 与解析规则单一出处（CLAUDE.md「一件事只允许一个出处」），不得再造第二份拷贝。
 * @param base64Image PDF 首页 PNG（base64，无前缀）
 * @param config 用户自配的 API 配置
 * @param promptText prompt 正文（缺省文本由调用方解析后传入，本函数不做 || 兜底）
 */
export async function requestVisionJson(
  base64Image: string,
  config: VisionApiConfig,
  promptText: string,
): Promise<Record<string, string>> {
  const content = await postChatCompletion(
    [
      {
        type: 'image_url',
        image_url: {
          url: `data:image/png;base64,${base64Image}`,
          detail: 'high',
        },
      },
      {
        type: 'text',
        text: promptText,
      },
    ],
    config,
    { maxTokens: 500, jsonMode: true },
    60000,
  );
  return parseLooseJsonObject(content) as Record<string, string>;
}

/**
 * 调用 OpenAI 兼容的视觉模型接口（火山引擎豆包视觉等）。
 * 行为与 requestVisionJson 收编前逐字一致：HTTP/解析走共享核心，
 * 本函数只保留开庭四要素归一（其余字段在归一中被丢弃——交费字段不得走本函数，
 * 请直接消费 requestVisionJson，见 extractFeeInfoByAI）。
 * @param base64Image PDF 首页 PNG（base64，无前缀）
 * @param config 用户自配的 API 配置
 * @param promptText 自定义 prompt；缺省用开庭四要素 prompt
 */
export async function callVisionAPI(
  base64Image: string,
  config: VisionApiConfig,
  promptText: string | null = null,
): Promise<HearingExtraction> {
  const result = await requestVisionJson(base64Image, config, promptText || buildExtractionPrompt());

  // 规范化开庭时间为 YYYY-MM-DD HH:mm:ss
  let hearingTime = (result.hearing_time || '').replace('T', ' ');
  if (hearingTime && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(hearingTime)) {
    hearingTime += ':00';
  }

  return {
    court_name: result.court_name || '',
    case_number: result.case_number || '',
    hearing_time: hearingTime,
    hearing_location: result.hearing_location || '',
  };
}

/**
 * 从法院文书 PDF 提取案号（供"未识别案号"文书一键自动归档）。
 */
export async function extractCaseNumberFromPdf(
  pdfPath: string,
  apiConfig: VisionApiConfig,
): Promise<{ success: boolean; caseNumber?: string; error?: string }> {
  if (!apiConfig.apiKey) {
    return { success: false, error: '请先在设置中配置 AI API Key' };
  }
  if (!fs.existsSync(pdfPath)) {
    return { success: false, error: `PDF文件不存在: ${pdfPath}` };
  }

  console.log(`[AI CaseNumber] Processing: ${pdfPath}`);
  try {
    const base64Image = await pdfPageToBase64(pdfPath, 150);
    console.log(`[AI CaseNumber] Image base64 length: ${base64Image.length}`);

    const result = await callVisionAPI(base64Image, apiConfig, buildCaseNumberPrompt());
    const caseNumber = (result.case_number || '').trim();
    console.log(`[AI CaseNumber] Result: ${caseNumber || '(none)'}`);

    if (!caseNumber) {
      return { success: false, error: '未识别到案号' };
    }
    return { success: true, caseNumber };
  } catch (e) {
    console.error('[AI CaseNumber] Error:', (e as Error).message);
    return { success: false, error: `自动归档失败: ${(e as Error).message}` };
  }
}

/* ==================== D14-2：文书 OCR 全量文本提取 ==================== */

/**
 * D14-2：文书 OCR 全量文本提取。
 *
 * 调用视觉模型从 PDF 首页提取全量文字内容（纯文本，保持段落结构），
 * 供后续法院电话挖掘（D14-3）消费。
 *
 * 与 extractFeeInfoByAI 的合同差异：本函数**把失败原因交给调用方**（{success,error}），
 * 因为 OCR 状态要落库（failed 与未配置 key 都是可观测状态，不能静默吞成空文本）。
 * 未配置 key 在渲染**之前**拦截（不出站、也不白耗一次首页渲染；宪法①）。
 *
 * @param pdfPath PDF 文件路径
 * @param config 视觉模型配置（用户在设置中自配 API Key）
 * @returns { success, text?, error? }
 */
export async function ocrFullText(
  pdfPath: string,
  config: VisionApiConfig,
): Promise<{ success: boolean; text?: string; error?: string }> {
  if (!config.apiKey) {
    return { success: false, error: '请先在设置中配置 AI API Key' };
  }
  if (!fs.existsSync(pdfPath)) {
    return { success: false, error: `PDF文件不存在: ${pdfPath}` };
  }

  console.log(`[AI OCR] Processing: ${pdfPath}`);
  try {
    const base64Image = await pdfPageToBase64(pdfPath, 150);
    console.log(`[AI OCR] Image base64 length: ${base64Image.length}`);

    const result = await callVisionApiForText(base64Image, config, buildOcrPrompt());
    console.log(`[AI OCR] Result length: ${result.length}`);

    return { success: true, text: result };
  } catch (e) {
    console.error('[AI OCR] Error:', (e as Error).message);
    return { success: false, error: `OCR 失败: ${(e as Error).message}` };
  }
}

/** OCR prompt：要求纯文本（非 JSON），保持原始段落结构 */
export function buildOcrPrompt(): string {
  return `你是一个法院文书 OCR 助手。请从这张图片中精确提取所有文字内容，保持原始段落结构，以纯文本格式返回（不要 JSON，不要 markdown，不要添加任何解释或说明）。`;
}

/**
 * D14-2：视觉模型调用（返回纯文本，非 JSON）。
 *
 * 与 requestVisionJson 的唯一差异：**不设 response_format**（默认 text），
 * 且直接返回模型输出的文本（不解析 JSON）。为什么不复用 requestVisionJson：
 * 后者固定 `response_format: { type: 'json_object' }` 且强制 JSON 解析，
 * OCR 要的是保持段落的纯文本，JSON 模式会把正文压成结构化字段。
 * 其余 HTTP 形态（Bearer、错误串、空响应判定）与 requestVisionJson 逐字同口径；
 * 若将来该管线也要加公共能力，请把差异抽成参数后合并，不要复制第二份 HTTP 逻辑。
 *
 * max_tokens=4096：OCR 全量文本远超开庭四要素/交费的 500 token；
 * 超时 120s：长文本推理明显慢于短字段提取。
 */
async function callVisionApiForText(
  base64Image: string,
  config: VisionApiConfig,
  promptText: string,
): Promise<string> {
  const content = await postChatCompletion(
    [
      {
        type: 'image_url',
        image_url: {
          url: `data:image/png;base64,${base64Image}`,
          detail: 'high',
        },
      },
      {
        type: 'text',
        text: promptText,
      },
    ],
    config,
    { maxTokens: 4096, jsonMode: false },
    120000,
  );
  return content.trim();
}

/**
 * D15-2：**纯文本** chat/completions 调用并返回 JSON 对象（无图片块）。
 *
 * 与 requestVisionJson 的关系：同一 HTTP 薄壳（postChatCompletion）、同一宽松 JSON 解析
 * （parseLooseJsonObject），差别只有「消息内容不含 image_url」这一条——语音转写/通话纪要
 * 这类纯文本输入不需要视觉模型，也不该为它另造第三份 fetch。
 * 请求体仍带 `response_format: json_object`，因为调用方（关联引擎）要的是确定性字段。
 *
 * @param config 用户自配 AI 配置（未配 key 时抛错——调用方在**触网前**拦截，宪法①）
 * @param promptText 完整 prompt 正文
 * @returns 解析后的 JSON 对象；HTTP/解析失败抛错
 */
export async function callTextChatJson(
  config: VisionApiConfig,
  promptText: string,
): Promise<Record<string, unknown>> {
  if (!(config.apiKey || '').trim()) {
    // 与 summaryService.SUMMARY_NO_KEY_NOTE 同一事实：未配 key 一律不触网
    throw new Error('请先在设置中配置 AI API Key');
  }
  const content = await postChatCompletion(
    [{ type: 'text', text: promptText }],
    config,
    { maxTokens: 500, jsonMode: true },
    60000,
  );
  return parseLooseJsonObject(content);
}

/**
 * 从传票 PDF 提取开庭四要素。
 */
export async function extractHearingFromPdf(
  pdfPath: string,
  apiConfig: VisionApiConfig,
): Promise<{
  success: boolean;
  data?: HearingExtraction & { source_type: string; source_pdf_path: string };
  error?: string;
}> {
  if (!apiConfig.apiKey) {
    return { success: false, error: '请先在设置中配置 AI API Key' };
  }
  if (!fs.existsSync(pdfPath)) {
    return { success: false, error: `PDF文件不存在: ${pdfPath}` };
  }

  console.log(`[AI Extract] Processing: ${pdfPath}`);
  try {
    console.log('[AI Extract] Rendering PDF first page via pdfjs-dist + @napi-rs/canvas...');
    const base64Image = await pdfPageToBase64(pdfPath, 150);
    console.log(`[AI Extract] Image base64 length: ${base64Image.length}`);

    console.log(`[AI Extract] Calling ${apiConfig.model || 'doubao-vision-pro-32k'} API...`);
    const result = await callVisionAPI(base64Image, apiConfig);
    console.log(`[AI Extract] Result: ${JSON.stringify(result)}`);

    if (!result.court_name && !result.case_number && !result.hearing_time) {
      return { success: false, error: 'AI 未能从传票中提取到有效信息，请手动填写' };
    }

    return {
      success: true,
      data: {
        ...result,
        source_type: 'pdf_ai',
        source_pdf_path: pdfPath,
      },
    };
  } catch (e) {
    console.error('[AI Extract] Error:', (e as Error).message);
    return { success: false, error: `AI 提取失败: ${(e as Error).message}` };
  }
}

/* ==================== 交费通知书 LLM 回退（2026-10-08 一体功能） ==================== */

/** 交费通知书提取 prompt（返回形状 = FeeExtraction，字段定义见 fees/feeExtractor） */
export function buildFeeExtractionPrompt(): string {
  return `你是一个法院交费通知书信息提取助手。请从这张图片中精确提取缴费信息，以严格的JSON格式返回。

返回格式（不要添加markdown代码块标记，只返回纯JSON）：
{"deadline":"YYYY-MM-DD","amount":"金额元"}

字段提取规则：
- deadline: 缴费截止日期，转换为YYYY-MM-DD格式。通常在"请于...前缴纳"或"缴费期限"等文字附近。中文数字需转换。
- amount: 缴费金额，包含"元"字后缀。如"520元"、"1234.56元"。

如果某个字段在图片中找不到，该字段值设为null。`;
}

/** 字段值 → 判定用文本：字符串 trim；有限数转字符串；其余（null/对象/布尔）视为空 */
function feeFieldToText(v: unknown): string {
  if (typeof v === 'string') return v.trim();
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return '';
}

/** AI 返回 JSON → FeeExtraction（防御性归一，纯函数可表驱动单测）：
 *  - deadline 只认 YYYY-MM-DD，其余形态（缺失/错格式/类型不符）一律 null（宁缺勿错，
 *    与正则侧 2020–2099 合法域之外的严格形态口径一致）；
 *  - amount 必须含数字，去千分位逗号（与正则侧修复轮 P1-1 归一口径一致——落库契约
 *    「千分位逗号已去除」对 AI 来源同样生效），缺「元」后缀补上；纯文字（无数字）null。 */
export function normalizeFeeExtraction(data: Record<string, unknown>): FeeExtraction {
  const deadline = feeFieldToText(data.deadline);
  const amount = feeFieldToText(data.amount).replace(/,/g, '');
  return {
    deadline: /^\d{4}-\d{2}-\d{2}$/.test(deadline) ? deadline : null,
    amount: /\d/.test(amount) ? (amount.endsWith('元') ? amount : `${amount}元`) : null,
  };
}

/**
 * 从交费通知书 PDF 提取缴费信息（视觉模型）——fees/feeExtractor 正则 miss 时的回退补全端。
 * 合同（与 extractFeeInfoFromPdf 的「失败返回空账本」同型）：未配 key / 渲染失败 /
 * 网络失败 / 模型输出不可解析，一律 resolve 为 { deadline: null, amount: null }，**永不抛**——
 * worker 靠此合同写 '' 哨兵，任何 AI 异常不得进提取队列。
 * 未配 key 在渲染**之前**拦截（不出站、也不白耗一次首页渲染；宪法①：未配置即不调用）。
 */
export async function extractFeeInfoByAI(
  pdfPath: string,
  apiConfig: VisionApiConfig,
): Promise<FeeExtraction> {
  if (!apiConfig.apiKey) {
    return { deadline: null, amount: null };
  }
  try {
    const base64 = await pdfPageToBase64(pdfPath, 150);
    const data = await requestVisionJson(base64, apiConfig, buildFeeExtractionPrompt());
    return normalizeFeeExtraction(data);
  } catch (e) {
    console.warn(`[AI Fee] 交费提取失败（回退空账本，不抛）: ${(e as Error).message}`);
    return { deadline: null, amount: null };
  }
}
