/**
 * 交费通知书要素提取表驱动单测（2026-10-08 交费通知书→待办波次，纯函数零 IO；
 * 同日修复轮改写期限口径与千分位钉）。
 *
 * 钉口径（修复轮 P1-2 修正期限＝关键词锚定优先 → referenceDate 回退过滤 → 未传保持取最早）：
 *  - 期限＝① 缴费语境关键词（「日+缴付动词」直接后置、前缴纳/缴费截止/期限类词）锚定，
 *      取距关键词最近日期、同距取较早——立案日期不落缴费语境，不再被「取最早」当期限；
 *    ② 无锚 → 不早于 referenceDate（到达时间）的最早日期，全早于到达 → null（宁缺勿错走兜底）；
 *    ③ referenceDate 未传/无效 → 旧「取最早」（向后兼容）；
 *  - 年月日＝YYYY-MM-DD 补零、2020–2099 合法域外一律 null；
 *  - 金额＝关键词 > 符号 > 裸数三档优先级，千分位（1,234.56）整体捕获去逗号归一
 *    （修复轮 P1-1——禁再截断成 234.56 丢高位），统一归一为 `<数>元`；
 *  - 空/null/无匹配一律 null（或双 null），不抛；
 *  - extractFeeInfoFromPdf 对不可读路径**不 reject**（合同＝失败返回空账本）。
 */
import { describe, it, expect } from 'vitest';
import path from 'node:path';
import {
  extractFeeInfoFromText,
  extractFeeInfoFromPdf,
  matchFeeDeadline,
  matchFeeDeadlineByKeyword,
  matchFeeAmount,
} from '../../src/fees/feeExtractor';

/** 东八区历日正午的毫秒数（referenceDateMs 构造基准；避开边界时刻，只验历日粒度） */
const msCstNoon = (isoDate: string): number => Date.parse(`${isoDate}T04:00:00Z`);

/* ============================ 期限·关键词锚定单钉 ============================ */

describe('matchFeeDeadlineByKeyword：锚定单函数（未命中＝null，交调用方回退）', () => {
  const table: Array<{ name: string; text: string; want: string | null }> = [
    { name: '「日+前缴纳」直接后置', text: '请于2026年10月15日前缴纳', want: '2026-10-15' },
    { name: '「日+缴付动词」无「前」也算后置', text: '应于2026年10月15日缴纳案件受理费', want: '2026-10-15' },
    { name: '缴费截止 引导词在前', text: '缴费截止日期：2026年10月15日', want: '2026-10-15' },
    { name: '期限类词与日期隔 14 字（≤40 窗内）', text: '缴纳期限 详见本通知书附页第三栏记载的2026年10月15日为准', want: '2026-10-15' },
    { name: '多缴付日期同距最近 → 取较早', text: '2026年10月15日前缴纳诉讼费，2026年11月1日前交纳保全费', want: '2026-10-15' },
    { name: '立案语境不带缴付词 → null（不硬猜）', text: '机关于2026年9月1日立案，书记员：张三', want: null },
    { name: '无日期 → null', text: '请缴费用', want: null },
    { name: '空串', text: '', want: null },
    { name: 'null 入参不抛', text: null as unknown as string, want: null },
  ];
  it.each(table)('$name', ({ text, want }) => {
    expect(matchFeeDeadlineByKeyword(text)).toBe(want);
  });

  it('窗口半径边界钉：关键词距日期 40 字符命中、41 字符不命中', () => {
    const hit = `缴纳期限${'附'.repeat(40)}2026年10月15日`;
    const miss = `缴纳期限${'附'.repeat(41)}2026年10月15日`;
    expect(matchFeeDeadlineByKeyword(hit)).toBe('2026-10-15');
    expect(matchFeeDeadlineByKeyword(miss)).toBeNull();
  });
});

/* ============================ 期限·组合策略 ============================ */

describe('matchFeeDeadline：锚定优先 → referenceDate 回退过滤 → 未传取最早（修复轮 P1-2）', () => {
  const table: Array<{ name: string; text: string; ref?: number; want: string | null }> = [
    // —— 锚定命中：缴费日期赢，即使有更早的立案日期（旧「取最早」错误语义的修正钉）——
    { name: '标准带「前」后缀', text: '请于2026年10月15日前缴纳诉讼费用', want: '2026-10-15' },
    { name: '无「前」字（仅日期串）', text: '缴费截止日期：2026年10月15日', want: '2026-10-15' },
    { name: '年月日之间夹空格', text: '请于 2026 年 10 月 15 日 前缴纳', want: '2026-10-15' },
    { name: '月日补零（个位数）', text: '请于2026年7月9日前缴纳', want: '2026-07-09' },
    {
      name: '立案+缴费双日期 → 锚定取缴费日（修复轮改写：旧钉「取最早＝立案日」是错语义）',
      text: '机关于2026年9月1日立案，请于2026年10月15日前缴纳',
      want: '2026-10-15',
    },
    {
      name: '锚定优先于 referenceDate：期限早于到达时间也如实提取（已过期由调用方呈现）',
      text: '机关于2026年9月1日立案，请于2026年10月15日前缴纳',
      ref: msCstNoon('2026-10-20'),
      want: '2026-10-15',
    },
    // —— 锚定未命中 → referenceDate 过滤「不早于到达日的最早日期」 ——
    {
      name: '无关键词多日期 + referenceDate → 立案日(早于到达)被排除，取开庭日',
      text: '本院于2026年9月1日立案，开庭时间定于2026年12月3日',
      ref: msCstNoon('2026-10-01'),
      want: '2026-12-03',
    },
    {
      name: '无关键词 + 未传 referenceDate → 旧「取最早」（向后兼容）',
      text: '本院于2026年9月1日立案，开庭时间定于2026年12月3日',
      want: '2026-09-01',
    },
    {
      name: 'referenceDate 为 NaN → 视同未传（回退取最早，不抛）',
      text: '多日期文本2026年9月1日及2026年12月3日',
      ref: NaN,
      want: '2026-09-01',
    },
    {
      name: '全部日期早于 referenceDate → null（宁缺勿错，调用方走兜底）',
      text: '机关于2026年9月1日立案，书记员：张三',
      ref: msCstNoon('2026-10-01'),
      want: null,
    },
    {
      name: '日期恰为到达历日 → 保留（>= 语义）',
      text: '本通知2026年10月1日发出',
      ref: msCstNoon('2026-10-01'),
      want: '2026-10-01',
    },
    // —— 合法域与旧钉保持 ——
    { name: '案号年份不误匹配（无年月日结构）', text: '（2026）云0111民初9号 请缴费', want: null },
    { name: '年域外（1999 < 2020）', text: '请于1999年12月31日前缴纳', want: null },
    { name: '年域外（2100 > 2099）', text: '请于2100年1月1日前缴纳', want: null },
    { name: '非法月份（13月）', text: '请于2026年13月1日前缴纳', want: null },
    { name: '非法日（40日）', text: '请于2026年10月40日前缴纳', want: null },
    { name: '无日期文本', text: '本通知书自发出之日起生效', want: null },
    { name: '空串', text: '', want: null },
    { name: 'null 入参不抛', text: null as unknown as string, want: null },
  ];
  it.each(table)('$name', ({ text, ref, want }) => {
    expect(matchFeeDeadline(text, ref)).toBe(want);
  });
});

/* ============================ 金额 ============================ */

describe('matchFeeAmount：三档优先级归一为 <数>元（千分位钉＝修复轮 P1-1）', () => {
  const table: Array<{ name: string; text: string; want: string | null }> = [
    { name: '人民币前缀', text: '交纳案件受理费人民币520元', want: '520元' },
    { name: '半角 ¥ 无「元」字', text: '¥1234.56', want: '1234.56元' },
    { name: '全角 ￥ + 元', text: '￥99.99元', want: '99.99元' },
    { name: '共计前缀', text: '费用共计800元', want: '800元' },
    { name: '裸金额无前缀', text: '520元', want: '520元' },
    { name: '一位小数', text: '人民币1234.5元', want: '1234.5元' },
    { name: '关键词与数字间夹字（≤10 非数字）', text: '金额：受理费 260元', want: '260元' },
    { name: '关键词优先级＝首个命中（减半在前取前）', text: '诉讼费减半收取260元，全额520元', want: '260元' },
    // —— 模式 0「合计/金额」锚点优先（2026-10-20 修复：旧最左匹配命中「其他诉讼费0元」而非「合计244元」）——
    {
      name: '合计锚点优先于前置零值子项（真实案例：其他诉讼费0元 + 合计244元）',
      text: '案件受理费244元，申请费0元，保全费0元，其他诉讼费0元，合计244元',
      want: '244元',
    },
    {
      name: '金额锚点：「金额：…（小写￥244元）」格式',
      text: '金额：贰佰肆拾肆元整（小写￥244元）',
      want: '244元',
    },
    {
      name: '合计带千分位',
      text: '受理费1,200元，其他0元，合计1,200元',
      want: '1200元',
    },
    // —— 千分位（修复轮 P1-1：旧正则从逗号断裂点起匹配，1,234.56 被截成 234.56 丢高位）——
    { name: '千分位 + 人民币关键词', text: '人民币1,234.56元', want: '1234.56元' },
    { name: '千分位 + ¥ 符号档', text: '¥1,500元', want: '1500元' },
    { name: '千分位 + 共计关键词（4 位组）', text: '共计12,345元', want: '12345元' },
    { name: '多重千分位组（裸数档）', text: '1,000,000元', want: '1000000元' },
    { name: '千分位与小数并存（关键词档）', text: '交纳诉讼费1,200.50元', want: '1200.50元' },
    { name: '千分位整百（¥ 档）', text: '￥1,000', want: '1000元' },
    { name: '无金额文本', text: '本案诉讼费由你方负担', want: null },
    { name: '空串', text: '', want: null },
    { name: 'null 入参不抛', text: null as unknown as string, want: null },
  ];
  it.each(table)('$name', ({ text, want }) => {
    expect(matchFeeAmount(text)).toBe(want);
  });
});

/* ============================ 组合入口 ============================ */

describe('extractFeeInfoFromText：组合口径', () => {
  it('真实通知书样式（案号干扰 + 立案/缴费双日期）→ 修复轮 P1-2：期限＝缴费日而非立案日', () => {
    const text =
      '（2026）云0111民初9号 交纳诉讼费用通知书：本院于2026年9月1日立案，' +
      '请于2026年10月15日前交纳案件受理费人民币520元。';
    expect(extractFeeInfoFromText(text)).toEqual({ deadline: '2026-10-15', amount: '520元' });
  });
  it('referenceDateMs 透传期限回退过滤（组合入口面）', () => {
    const text = '机关于2026年9月1日立案，开庭时间定于2026年12月3日';
    expect(extractFeeInfoFromText(text)).toEqual({ deadline: '2026-09-01', amount: null });
    expect(extractFeeInfoFromText(text, msCstNoon('2026-10-01'))).toEqual({
      deadline: '2026-12-03',
      amount: null,
    });
  });
  it('千分位金额经组合入口同口径归一', () => {
    expect(extractFeeInfoFromText('请于2026年10月15日前缴纳人民币1,234.56元')).toEqual({
      deadline: '2026-10-15',
      amount: '1234.56元',
    });
  });
  it('无期限有金额 → deadline null，金额照常', () => {
    expect(extractFeeInfoFromText('人民币800元')).toEqual({ deadline: null, amount: '800元' });
  });
  it('有期限无金额 → amount null', () => {
    expect(extractFeeInfoFromText('请于2026年10月15日前缴纳')).toEqual({
      deadline: '2026-10-15',
      amount: null,
    });
  });
  it('空文本 → 双 null', () => {
    expect(extractFeeInfoFromText('')).toEqual({ deadline: null, amount: null });
  });
  it('2026-10-20 修复：前置零值子项不误匹配，合计锚点赢', () => {
    const text =
      '案件受理费244元，申请费0元，保全费0元，保证金0元，其他诉讼费0元，合计244元。' +
      '金额：贰佰肆拾肆元整（小写￥244元）。限你于收到本通知书次日起七日内交纳。';
    expect(extractFeeInfoFromText(text)).toEqual({ deadline: null, amount: '244元' });
  });
});

/* ============================ IO 包装器合同 ============================ */

describe('extractFeeInfoFromPdf：失败不抛，返回空账本', () => {
  const ghost = path.join(process.env.TEMP ?? 'C:\\Temp', `fee-extractor-ghost-${Date.now()}.pdf`);
  it('不存在路径 → {deadline:null, amount:null}（resolves，不 reject）', async () => {
    await expect(extractFeeInfoFromPdf(ghost)).resolves.toEqual({ deadline: null, amount: null });
  });
  it('带 referenceDateMs 入参 → 同合同（签名向后兼容钉）', async () => {
    await expect(extractFeeInfoFromPdf(ghost, Date.now())).resolves.toEqual({ deadline: null, amount: null });
  });
});
