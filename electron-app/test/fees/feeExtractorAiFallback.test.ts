/**
 * extractFeeInfoFromPdf LLM 回退矩阵（2026-10-08 一体功能卡）。
 *
 * vi.mock pdfKit（文本层可控）+ vi.mock aiPdf（extractFeeInfoByAI spy 可控）；
 * **正则侧真函数不 mock**——合并语义必须用真实正则口径钉（锚定/三档金额，见
 * feeExtractor.test.ts 的既有表驱动，本文件只管「谁进合并、谁被调用」）。
 *
 * 钉矩阵：
 *  - 正则双命中 + config → AI 零调用（不浪费额度红线）；
 *  - 任一 miss → 正则命中项不被 AI 覆盖（?? 语义），AI 只补 null 项；
 *  - 双 miss → AI 结果整体过账；AI 入参＝(pdfPath, apiConfig) 原样透传；
 *  - 无文本层 + config → 整体走 AI；无 config → 双 null 旧合同；
 *  - AI 抛（契约漂移保险丝）→ 正则已命中项**不丢**；
 *  - 不传第三参（两参调用）→ 行为与改造前一致（向后兼容钉，含 null 显式传入）。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'node:path';

const textLayer = vi.hoisted(() => ({ value: '' }));
const aiCalls = vi.hoisted(() => ({
  n: 0,
  lastPdfPath: null as string | null,
  lastCfg: null as unknown,
  result: { deadline: null, amount: null } as { deadline: string | null; amount: string | null },
  throwOnCall: false,
}));

vi.mock('../../src/pdfKit', () => ({
  extractPdfText: async () => textLayer.value,
}));
vi.mock('../../src/aiPdf', () => ({
  extractFeeInfoByAI: async (pdfPath: string, cfg: unknown) => {
    aiCalls.n += 1;
    aiCalls.lastPdfPath = pdfPath;
    aiCalls.lastCfg = cfg;
    if (aiCalls.throwOnCall) throw new Error('ai boom');
    return aiCalls.result;
  },
}));

import { extractFeeInfoFromPdf } from '../../src/fees/feeExtractor';

const PDF = path.join(process.env.TEMP ?? 'C:\\Temp', 'fee-ai-fallback.pdf');
const cfg = { apiUrl: 'https://ark.example.invalid/chat/completions', apiKey: 'k', model: 'm' };

/** 正则口径样本（真函数消费，非 mock）： */
const TEXT_FULL = '请于2026年10月15日前交纳案件受理费人民币520元。'; // 双命中
const TEXT_ONLY_DEADLINE = '请于2026年10月15日前缴纳'; // amount miss
const TEXT_ONLY_AMOUNT = '人民币520元'; // deadline miss
const TEXT_MISS_BOTH = '本通知书自发出之日起生效'; // 双 miss

beforeEach(() => {
  textLayer.value = '';
  aiCalls.n = 0;
  aiCalls.lastPdfPath = null;
  aiCalls.lastCfg = null;
  aiCalls.result = { deadline: null, amount: null };
  aiCalls.throwOnCall = false;
});

describe('extractFeeInfoFromPdf：正则先行 + AI 补全矩阵', () => {
  it('正则双命中 + config → 直接返回正则结果，AI 零调用（额度红线）', async () => {
    textLayer.value = TEXT_FULL;
    await expect(extractFeeInfoFromPdf(PDF, undefined, cfg)).resolves.toEqual({
      deadline: '2026-10-15',
      amount: '520元',
    });
    expect(aiCalls.n).toBe(0);
  });

  it('amount miss → AI 只补金额；AI 若返回不同期限也不得覆盖正则命中项（?? 语义）', async () => {
    textLayer.value = TEXT_ONLY_DEADLINE;
    aiCalls.result = { deadline: '2099-01-01', amount: '800元' };
    await expect(extractFeeInfoFromPdf(PDF, undefined, cfg)).resolves.toEqual({
      deadline: '2026-10-15', // 正则赢
      amount: '800元', // AI 补
    });
    expect(aiCalls.n).toBe(1);
    expect(aiCalls.lastPdfPath).toBe(PDF);
    expect(aiCalls.lastCfg).toBe(cfg); // 原样透传（worker→包装器→aiPdf 同一对象）
  });

  it('deadline miss → AI 只补期限，金额保正则口径（千分位归一后的原值）', async () => {
    textLayer.value = '人民币1,234元';
    aiCalls.result = { deadline: '2026-11-01', amount: '9999元' };
    await expect(extractFeeInfoFromPdf(PDF, undefined, cfg)).resolves.toEqual({
      deadline: '2026-11-01', // AI 补
      amount: '1234元', // 正则赢（含 P1-1 去逗号归一）
    });
  });

  it('双 miss → AI 结果整体过账', async () => {
    textLayer.value = TEXT_MISS_BOTH;
    aiCalls.result = { deadline: '2026-12-05', amount: '2000元' };
    await expect(extractFeeInfoFromPdf(PDF, undefined, cfg)).resolves.toEqual({
      deadline: '2026-12-05',
      amount: '2000元',
    });
    expect(aiCalls.n).toBe(1);
  });

  it('双 miss 且 AI 也空 → 双 null（worker 写空串哨兵语义不变）', async () => {
    textLayer.value = TEXT_MISS_BOTH;
    await expect(extractFeeInfoFromPdf(PDF, undefined, cfg)).resolves.toEqual({
      deadline: null,
      amount: null,
    });
  });

  it('无文本层（扫描件）+ config → 整体交 AI，正则不参与', async () => {
    textLayer.value = '';
    aiCalls.result = { deadline: '2026-10-15', amount: '520元' };
    await expect(extractFeeInfoFromPdf(PDF, undefined, cfg)).resolves.toEqual({
      deadline: '2026-10-15',
      amount: '520元',
    });
    expect(aiCalls.n).toBe(1);
  });

  it('无文本层且无 config → 双 null 旧合同，AI 零调用', async () => {
    textLayer.value = '';
    await expect(extractFeeInfoFromPdf(PDF)).resolves.toEqual({ deadline: null, amount: null });
    expect(aiCalls.n).toBe(0);
  });

  it('referenceDateMs 与回退共存：正则锚定/回退口径先行，AI 只吃剩下的 miss', async () => {
    // 立案日早于到达日被回退过滤判 null → 该 miss 交 AI 补；金额正则命中不被扰动
    textLayer.value = '机关于2026年9月1日立案，受理费520元';
    aiCalls.result = { deadline: '2026-12-20', amount: null };
    const refMs = Date.parse('2026-10-01T04:00:00Z'); // 东八区 10-01 正午
    await expect(extractFeeInfoFromPdf(PDF, refMs, cfg)).resolves.toEqual({
      deadline: '2026-12-20', // 正则 null → AI 补
      amount: '520元', // 正则命中保留
    });
  });

  it('AI 抛（契约漂移保险丝）→ 正则已命中项不丢、整体不 reject', async () => {
    textLayer.value = TEXT_ONLY_DEADLINE; // deadline 正则命中、amount miss
    aiCalls.throwOnCall = true;
    await expect(extractFeeInfoFromPdf(PDF, undefined, cfg)).resolves.toEqual({
      deadline: '2026-10-15', // 内层保险丝保住正则成果
      amount: null,
    });
  });

  it('显式传 null config → 与两参调用等价（向后兼容钉）', async () => {
    textLayer.value = TEXT_ONLY_AMOUNT;
    await expect(extractFeeInfoFromPdf(PDF, undefined, null)).resolves.toEqual({
      deadline: null,
      amount: '520元',
    });
    expect(aiCalls.n).toBe(0);
  });
});
