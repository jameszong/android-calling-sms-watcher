/**
 * 决策 C 的界面口径：coverage（管线口径）+ selfBleedSuspected（串音实测）**必须同时说话**。
 *
 * 规则本体在 `src/callAudio/coverageDisplay.ts`（零依赖纯函数）。这一层以前长在 Pinia
 * store 里，而 store 没有单测基建 ⇒ 文案规则完全测不到，评审才反复出现"UI 话说不清"。
 * 现在 store 只转发，规则在这里被表驱动钉死。
 */
import { describe, it, expect } from 'vitest';
import { coverageDisplay, type CoverageInput } from '../src/callAudio/coverageDisplay';

function show(input: CoverageInput): { text: string; type: string } {
  const d = coverageDisplay(input);
  return { text: d.text, type: d.type };
}

describe('coverageDisplay · 双字段各说各事', () => {
  it('仅对端通道 + 实测检出第二人 ⇒ 一句话里两个字段都要出现（决策 C 的原话）', () => {
    const d = coverageDisplay({
      coverage: 'peer-only',
      selfBleedSuspected: true,
      channels: 1,
      selfBleedEvidence: { separation: 1.84, clustersHz: [136, 250], framesSampled: 268 },
    });
    expect(d.text).toBe('仅对端通道，检测到疑似我方串音');
    expect(d.type).toBe('warning');
    // 文案必须继续解释"仍不是双向录音"，不能让人误读成完整双方
    expect(d.note).toContain('仅对端通道');
    expect(d.note).toContain('两个基频可分开的说话人');
    expect(d.note).toContain('136Hz / 250Hz');
    expect(d.note).toContain('1.84');
    expect(d.note).toContain('请先试听');
  });

  it('仅对端通道 + 实测未检出 ⇒ 不提串音，且不说"保证没有"', () => {
    const d = coverageDisplay({ coverage: 'peer-only', selfBleedSuspected: false, channels: 1 });
    expect(d.text).toBe('仅对端通道');
    expect(d.type).toBe('info');
    expect(d.note).toContain('单一说话人');
    expect(d.note).toContain('不等于');
  });

  it('串音字段缺失（历史行）⇒ 只说口径，并明说未做检测', () => {
    const d = coverageDisplay({ coverage: 'peer-only', channels: 1 });
    expect(d.text).toBe('仅对端通道');
    expect(d.note).toContain('未做串音检测');
  });

  it.each([
    ['stereo-self-peer', '双声道：L=我方 / R=对方', 'success'],
    ['self-only', '仅我方通道', 'info'],
    ['both-mixed', '双方混在一条轨', 'warning'],
    ['silent', '未采到声音', 'warning'],
  ] as const)('口径 %s ⇒「%s」', (coverage, text, type) => {
    const r = show({ coverage, channels: coverage === 'stereo-self-peer' ? 2 : 1 });
    expect(r.text).toBe(text);
    expect(r.type).toBe(type);
  });

  it('可分离双声道不得同时报串音（两方已分轨，旗标无意义）', () => {
    const d = coverageDisplay({ coverage: 'stereo-self-peer', selfBleedSuspected: true, channels: 2 });
    expect(d.text).toBe('双声道：L=我方 / R=对方');
    expect(d.text).not.toContain('串音');
  });

  it('self-only 口径下串音旗标同样不外显（第二人是对方漏音，不是我方串进对端轨）', () => {
    const d = coverageDisplay({ coverage: 'self-only', selfBleedSuspected: true, channels: 1 });
    expect(d.text).toBe('仅我方通道');
    expect(d.text).not.toContain('串音');
  });
});

describe('coverageDisplay · 历史口径不得被悄悄改写', () => {
  it('duplicated-mono（smart-mix 写法：把测量当口径）⇒ 仍原样说明，不回填推定', () => {
    const d = coverageDisplay({ coverage: 'duplicated-mono', channels: 1 });
    expect(d.text).toContain('单声道（两声道同源·旧口径）');
    expect(d.note).toContain('测量结果');
    expect(d.note).toContain('决策 C');
  });

  it('mixed-self-peer（已删除的混音路径）⇒ 继续警告时间错位', () => {
    const d = coverageDisplay({ coverage: 'mixed-self-peer', channels: 2 });
    expect(d.text).toBe('双方混音（未验证）');
    expect(d.type).toBe('warning');
    expect(d.note).toContain('时间错位');
  });

  it('peer + mic-file ⇒ 说明我方在独立文件且不可当同轴双轨', () => {
    const d = coverageDisplay({
      coverage: 'peer + mic-file',
      channels: 1,
      micFilePath: 'D:/录音/190236_未知号码_out_我方MIC.wav',
    });
    expect(d.text).toBe('主档仅对端 + 我方另存');
    expect(d.note).toContain('我方MIC.wav');
  });

  it('完全没有 coverage 的双声道存量行 ⇒ 只能标"旧双路（时间轴未对齐）"', () => {
    const r = show({ coverage: null, channels: 2 });
    expect(r.text).toBe('旧双路（时间轴未对齐）');
    expect(r.type).toBe('warning');
  });

  it('完全没有 coverage 的单声道存量行 ⇒ 用"未实测标注"，不当成测过', () => {
    const d = coverageDisplay({ coverage: null, channels: 1 });
    expect(d.text).toBe('仅对端通道（未实测标注）');
    expect(d.note).toContain('无法从数据里断定');
  });

  it('脏值（库里存了个没见过的字串）⇒ 落到最保守的分支，不抛错也不编造承诺', () => {
    const d = coverageDisplay({ coverage: 'whatever-老版本写的', channels: 1 });
    expect(d.text).toBe('仅对端通道（未实测标注）');
  });
});
