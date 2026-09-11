/**
 * AI PDF Extractor（TypeScript 版，2026-09 替代旧 aiPdfExtractor.js）
 *
 * 用视觉大模型从法院文书（传票等）PDF 首页提取开庭信息 / 案号。
 *
 * 与旧版唯一的能力差异：PDF 首页渲染不再 spawn 外部 `python + PyMuPDF`，
 * 改为纯 JS/WASM 的 pdfKit（mupdf），彻底消除本机 Python 运行时依赖（见 CLAUDE.md 架构宪法）。
 *
 * 出站请求只发往用户在设置中自配 API key 的 AI 服务；未配置 key 直接返回错误，不调用网络。
 */
import fs from 'node:fs';
import { renderPdfFirstPageBase64 } from './pdfKit';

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
 * 调用 OpenAI 兼容的视觉模型接口（火山引擎豆包视觉等）。
 * @param base64Image PDF 首页 PNG（base64，无前缀）
 * @param config 用户自配的 API 配置
 * @param promptText 自定义 prompt；缺省用开庭四要素 prompt
 */
export async function callVisionAPI(
  base64Image: string,
  config: VisionApiConfig,
  promptText: string | null = null,
): Promise<HearingExtraction> {
  const { apiUrl, apiKey, model } = config;

  const requestBody = {
    model: model || 'doubao-vision-pro-32k',
    messages: [
      {
        role: 'user',
        content: [
          {
            type: 'image_url',
            image_url: {
              url: `data:image/png;base64,${base64Image}`,
              detail: 'high',
            },
          },
          {
            type: 'text',
            text: promptText || buildExtractionPrompt(),
          },
        ],
      },
    ],
    max_tokens: 500,
    temperature: 0,
    response_format: { type: 'json_object' },
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60000);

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
    const content = data?.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error('Empty response from Vision API');
    }

    let result: Record<string, string>;
    try {
      result = JSON.parse(content) as Record<string, string>;
    } catch {
      // 兼容模型返回 markdown 代码块或前后带说明文字的情况
      const jsonMatch = content.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
      if (jsonMatch) {
        result = JSON.parse(jsonMatch[1].trim()) as Record<string, string>;
      } else {
        const braceMatch = content.match(/\{[\s\S]*\}/);
        if (braceMatch) {
          result = JSON.parse(braceMatch[0]) as Record<string, string>;
        } else {
          throw new Error(`Could not parse JSON from response: ${content.substring(0, 200)}`);
        }
      }
    }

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
  } finally {
    clearTimeout(timeout);
  }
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
    console.log('[AI Extract] Rendering PDF first page via mupdf WASM...');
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
