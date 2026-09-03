/**
 * AI PDF Extractor Module
 * Extracts court hearing info from 传票.pdf using Volcano Engine (火山引擎) vision API.
 *
 * Pipeline: PDF → PyMuPDF(fitz) → PNG images → base64 → Volcano Engine API → JSON
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Convert the first page of a PDF to a base64-encoded PNG image.
 * Uses Python + PyMuPDF (fitz) which handles CID-encoded Chinese fonts.
 * @param {string} pdfPath - Path to the PDF file
 * @param {number} [dpi=150] - Resolution for rendering
 * @returns {Promise<string>} Base64-encoded PNG data (without data URI prefix)
 */
async function pdfPageToBase64(pdfPath, dpi = 150) {
  const pythonScript = `
import fitz, sys, base64, json
try:
    doc = fitz.open(sys.argv[1])
    page = doc[0]
    pix = page.get_pixmap(dpi=${dpi})
    img_bytes = pix.tobytes("png")
    result = base64.b64encode(img_bytes).decode("ascii")
    print(json.dumps({"success": True, "data": result, "width": pix.width, "height": pix.height}))
except Exception as e:
    print(json.dumps({"success": False, "error": str(e)}))
`;

  const tmpScript = path.join(os.tmpdir(), `pdf2img_${Date.now()}.py`);
  fs.writeFileSync(tmpScript, pythonScript, 'utf-8');

  try {
    const pythonCmd = process.platform === 'win32' ? 'python' : 'python3';
    const { stdout } = await execFileAsync(pythonCmd, [tmpScript, pdfPath], {
      timeout: 30000,
      maxBuffer: 50 * 1024 * 1024, // 50MB for base64 image
    });

    const result = JSON.parse(stdout.trim());
    if (!result.success) {
      throw new Error(`Python error: ${result.error}`);
    }
    return result.data; // base64 string
  } finally {
    // Clean up temp script
    try { fs.unlinkSync(tmpScript); } catch (_) { /* ignore */ }
  }
}

/**
 * Build the extraction prompt for the LLM.
 * @returns {string}
 */
function buildExtractionPrompt() {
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

/**
 * Call Volcano Engine (火山引擎) API with an image for vision-based extraction.
 * Uses the OpenAI-compatible chat completions endpoint.
 * @param {string} base64Image - Base64-encoded PNG image
 * @param {{ apiUrl: string, apiKey: string, model: string }} config - API configuration
 * @param {string|null} [promptText=null] - Optional custom prompt; defaults to hearing extraction prompt
 * @returns {Promise<{ court_name: string, case_number: string, hearing_time: string, hearing_location: string }>}
 */
async function callVisionAPI(base64Image, config, promptText = null) {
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
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`Vision API error ${response.status}: ${errText.substring(0, 200)}`);
    }

    const data = await response.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error('Empty response from Vision API');
    }

    // Parse the JSON from the response
    let result;
    try {
      result = JSON.parse(content);
    } catch {
      // Try to extract JSON from markdown code blocks
      const jsonMatch = content.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
      if (jsonMatch) {
        result = JSON.parse(jsonMatch[1].trim());
      } else {
        // Try to find any JSON object in the text
        const braceMatch = content.match(/\{[\s\S]*\}/);
        if (braceMatch) {
          result = JSON.parse(braceMatch[0]);
        } else {
          throw new Error(`Could not parse JSON from response: ${content.substring(0, 200)}`);
        }
      }
    }

    // Normalize hearing_time: ensure YYYY-MM-DD HH:mm:ss format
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
 * Build the prompt for extracting only the case number (案号) from a court document.
 * @returns {string}
 */
function buildCaseNumberPrompt() {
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
 * Extract only the case number (案号) from a court document PDF.
 * @param {string} pdfPath - Path to the PDF file
 * @param {{ apiUrl: string, apiKey: string, model: string }} apiConfig - AI API configuration
 * @returns {Promise<{ success: boolean, caseNumber?: string, error?: string }>}
 */
async function extractCaseNumberFromPdf(pdfPath, apiConfig) {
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
    console.error('[AI CaseNumber] Error:', e.message);
    return { success: false, error: `自动归档失败: ${e.message}` };
  }
}

/**
 * Main entry point: extract hearing info from a 传票.pdf file.
 * @param {string} pdfPath - Path to the PDF file
 * @param {{ apiUrl: string, apiKey: string, model: string }} apiConfig - AI API configuration
 * @returns {Promise<{ success: boolean, data?: object, error?: string }>}
 */
async function extractHearingFromPdf(pdfPath, apiConfig) {
  if (!apiConfig.apiKey) {
    return { success: false, error: '请先在设置中配置 AI API Key' };
  }

  if (!fs.existsSync(pdfPath)) {
    return { success: false, error: `PDF文件不存在: ${pdfPath}` };
  }

  console.log(`[AI Extract] Processing: ${pdfPath}`);

  try {
    // Step 1: Convert PDF to image
    console.log('[AI Extract] Converting PDF to image...');
    const base64Image = await pdfPageToBase64(pdfPath, 150);
    console.log(`[AI Extract] Image base64 length: ${base64Image.length}`);

    // Step 2: Call Volcano Engine Vision API
    console.log(`[AI Extract] Calling ${apiConfig.model || 'doubao-vision-pro-32k'} API...`);
    const result = await callVisionAPI(base64Image, apiConfig);

    console.log(`[AI Extract] Result: ${JSON.stringify(result)}`);

    // Validate: at minimum we need court_name + case_number + hearing_time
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
    console.error('[AI Extract] Error:', e.message);
    return { success: false, error: `AI 提取失败: ${e.message}` };
  }
}

export {
  pdfPageToBase64,
  buildExtractionPrompt,
  buildCaseNumberPrompt,
  callVisionAPI,
  extractHearingFromPdf,
  extractCaseNumberFromPdf,
};
