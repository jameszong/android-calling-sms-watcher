/**
 * aiPdf 交费 LLM 回退单测（2026-10-08 一体功能卡）。
 *
 * 零真实网络/零 WASM 渲染：fetch 用 vi.stubGlobal（pusher.test.ts 先例）、
 * pdfKit 渲染用 vi.mock（表驱动测纯归一函数 + 合同测试测包装器）。
 *
 * 钉合同：
 *  - normalizeFeeExtraction：deadline 只认 YYYY-MM-DD（缺失/错格式/类型不符一律 null，
 *    宁缺勿错）；amount 必须含数字、去千分位逗号（与正则侧 P1-1 落库口径一致）、
 *    缺「元」补后缀（含逗号又缺元 → 两步都做，钉死「1,234」→「1234元」组合洞）；
 *  - extractFeeInfoByAI：未配 key 在渲染**之前**拦截（不出站不白渲染，宪法①）；
 *    任何失败（渲染抛/HTTP 非 2xx/网络拒/JSON 不可解）一律 resolve 双 null **永不抛**
 *    ——worker 靠此合同写 '' 哨兵；
 *  - markdown 围栏兼容随共享管线（requestVisionJson）自动生效＝管线复用钉。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/* ---- pdfKit 首页渲染替身（aiPdf 静态 import 的是模块图解析结果，mock 同路径拦截） ---- */
const renderState = vi.hoisted(() => ({ calls: 0, throwOnRender: false }));
vi.mock('../../src/pdfKit', () => ({
  renderPdfFirstPageBase64: async () => {
    renderState.calls += 1;
    if (renderState.throwOnRender) throw new Error('render boom');
    return { data: 'ZmFrZS1wbmctYmFzZTY0', pages: 1 };
  },
}));

import { extractFeeInfoByAI, normalizeFeeExtraction, buildFeeExtractionPrompt } from '../../src/aiPdf';
import type { FeeExtraction } from '../../src/fees/feeExtractor';

const cfg = { apiUrl: 'https://ark.example.invalid/chat/completions', apiKey: 'test-key', model: 'test-model' };
const noKeyCfg = { ...cfg, apiKey: '' };

/** 出站 fetch 替身：返回 OpenAI 兼容 shape；calls 计数钉「未配置即不调用」 */
const fetchState = vi.hoisted(() => ({ calls: 0 }));
function stubFetchJson(content: string): void {
  vi.stubGlobal('fetch', async () => {
    fetchState.calls += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content } }] }),
    };
  });
}

beforeEach(() => {
  renderState.calls = 0;
  renderState.throwOnRender = false;
  fetchState.calls = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/* ============================ 归一纯函数（表驱动） ============================ */

describe('normalizeFeeExtraction：AI JSON → FeeExtraction 防御归一', () => {
  const table: Array<{ name: string; data: Record<string, unknown>; want: FeeExtraction }> = [
    { name: '标准双字段透传', data: { deadline: '2026-10-15', amount: '520元' }, want: { deadline: '2026-10-15', amount: '520元' } },
    { name: 'deadline 带夹缝空白 → trim 后有效', data: { deadline: ' 2026-10-15 ', amount: null }, want: { deadline: '2026-10-15', amount: null } },
    { name: 'deadline 错格式（斜杠）→ null', data: { deadline: '2026/10/15', amount: '520元' }, want: { deadline: null, amount: '520元' } },
    { name: 'deadline 中文日期 → null（归一严格形态，宁缺勿错）', data: { deadline: '2026年10月15日', amount: null }, want: { deadline: null, amount: null } },
    { name: 'deadline 数字裸值（无分隔形态）→ null', data: { deadline: 20261015, amount: null }, want: { deadline: null, amount: null } },
    { name: 'deadline null/缺失 → null', data: { deadline: null, amount: '520元' }, want: { deadline: null, amount: '520元' } },
    { name: 'deadline 对象 → null 不抛', data: { deadline: { y: 2026 }, amount: null }, want: { deadline: null, amount: null } },
    { name: 'amount 千分位+元 → 去逗号', data: { deadline: null, amount: '1,234.56元' }, want: { deadline: null, amount: '1234.56元' } },
    { name: 'amount 千分位且缺元 → 两步都做（组合洞钉）', data: { deadline: null, amount: '1,234' }, want: { deadline: null, amount: '1234元' } },
    { name: 'amount 裸数字（number 型）→ 字符串化补元', data: { deadline: null, amount: 520 }, want: { deadline: null, amount: '520元' } },
    { name: 'amount 缺元后缀 → 补', data: { deadline: null, amount: '260.50' }, want: { deadline: null, amount: '260.50元' } },
    { name: 'amount 无数字纯文字 → null', data: { deadline: null, amount: '待定' }, want: { deadline: null, amount: null } },
    { name: 'amount 空串 → null', data: { deadline: null, amount: '' }, want: { deadline: null, amount: null } },
    { name: 'amount 带货币符号 → 后缀规则照派（派单口径）', data: { deadline: null, amount: '¥520' }, want: { deadline: null, amount: '¥520元' } },
    { name: '多余字段忽略', data: { deadline: '2026-10-15', amount: '520元', court_name: '杂音' }, want: { deadline: '2026-10-15', amount: '520元' } },
    { name: '空对象 → 双 null', data: {}, want: { deadline: null, amount: null } },
  ];
  it.each(table)('$name', ({ data, want }) => {
    expect(normalizeFeeExtraction(data)).toEqual(want);
  });
});

/* ============================ 包装器合同 ============================ */

describe('extractFeeInfoByAI：管线复用与永不抛合同', () => {
  it('正常 JSON（含 markdown 噪声）→ 提取成功，渲染与出站各一次', async () => {
    stubFetchJson('```json\n{"deadline":"2026-10-15","amount":"520元"}\n```');
    await expect(extractFeeInfoByAI('D:\\court\\交费通知书.pdf', cfg)).resolves.toEqual({
      deadline: '2026-10-15',
      amount: '520元',
    });
    expect(renderState.calls).toBe(1);
    expect(fetchState.calls).toBe(1); // markdown 围栏兼容＝requestVisionJson 共享管线随附（复用钉）
  });

  it('未配 key：双 null 且渲染/出站**零调用**（宪法①：未配置即不出站，也不白渲染）', async () => {
    stubFetchJson('{"deadline":"2026-10-15","amount":"520元"}');
    await expect(extractFeeInfoByAI('D:\\court\\x.pdf', noKeyCfg)).resolves.toEqual({
      deadline: null,
      amount: null,
    });
    expect(renderState.calls).toBe(0);
    expect(fetchState.calls).toBe(0);
  });

  it('HTTP 非 2xx → 双 null 不抛', async () => {
    vi.stubGlobal('fetch', async () => ({
      ok: false,
      status: 500,
      text: async () => 'internal error',
    }));
    await expect(extractFeeInfoByAI('D:\\court\\x.pdf', cfg)).resolves.toEqual({
      deadline: null,
      amount: null,
    });
  });

  it('网络 reject → 双 null 不抛', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new Error('ECONNREFUSED');
    });
    await expect(extractFeeInfoByAI('D:\\court\\x.pdf', cfg)).resolves.toEqual({
      deadline: null,
      amount: null,
    });
  });

  it('模型输出不可解析 → 双 null 不抛', async () => {
    stubFetchJson('模型跑飞了，这不是 JSON');
    await expect(extractFeeInfoByAI('D:\\court\\x.pdf', cfg)).resolves.toEqual({
      deadline: null,
      amount: null,
    });
  });

  it('渲染抛（文件不存在等）→ 双 null 不抛，且不发站外请求', async () => {
    renderState.throwOnRender = true;
    stubFetchJson('{"deadline":"2026-10-15","amount":"520元"}');
    await expect(extractFeeInfoByAI('D:\\court\\ghost.pdf', cfg)).resolves.toEqual({
      deadline: null,
      amount: null,
    });
    expect(fetchState.calls).toBe(0);
  });
});

describe('buildFeeExtractionPrompt：返回形状与正则账本同字段名', () => {
  it('钉字段名与格式指令（与 FeeExtraction/落库列名对齐，改名须过本钉）', () => {
    const p = buildFeeExtractionPrompt();
    expect(p).toContain('"deadline":"YYYY-MM-DD"');
    expect(p).toContain('"amount":"金额元"');
    expect(p).toContain('null');
  });
});
