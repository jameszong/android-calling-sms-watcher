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

  it('仅对端通道 + 样本够且未检出 ⇒ 说“测过了”，并把两个方向的边界都写出来', () => {
    const d = coverageDisplay({
      coverage: 'peer-only',
      selfBleedSuspected: false,
      channels: 1,
      selfBleedEvidence: { separation: 1.5, clustersHz: [190], framesSampled: 335 },
    });
    expect(d.text).toBe('仅对端通道');
    expect(d.type).toBe('info');
    expect(d.note).toContain('只测出单一说话人');
    expect(d.note).toContain('分不出来');   // 假阴性边界写在脸上
    expect(d.note).toContain('误报');       // 假阳性来源也写在脸上
  });

  // 评审 P1-1：这是决策 C 那类错话的**反向**版本——把“没测出来”说成“实测未见”
  it('浊音帧不足 24 ⇒ 必须写“未做串音判定 + 样本不足”，不得写成“实测未见”', () => {
    const d = coverageDisplay({
      coverage: 'peer-only',
      selfBleedSuspected: false,
      channels: 1,
      selfBleedEvidence: { separation: 0, clustersHz: [], framesSampled: 7 },
    });
    expect(d.text).toBe('仅对端通道（未做串音判定）');
    expect(d.note).toContain('浊音帧只有 7 帧');
    expect(d.note).not.toContain('只测出单一说话人');
    expect(d.note).not.toContain('存在两个基频可分开的说话人');
  });

  it('旗标 false 但证据整体缺失 ⇒ 也算无结论（不假设它测过）', () => {
    const d = coverageDisplay({ coverage: 'peer-only', selfBleedSuspected: false, channels: 1 });
    expect(d.text).toBe('仅对端通道（未做串音判定）');
  });

  it('串音字段缺失（历史行）⇒ 只说口径，并明说本条没有可用实测', () => {
    const d = coverageDisplay({ coverage: 'peer-only', channels: 1 });
    expect(d.text).toBe('仅对端通道（未做串音判定）');
    expect(d.note).toContain('没有可用的串音实测结果');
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
    // 非“仅对端通路”的口径下连证据都不该带（服务层不写，这里也不读）：
    // 写了就会库里躺在“selfBleedSuspected=false”旁边两个簇，互相矛盾
    const noEv = coverageDisplay({ coverage: 'stereo-self-peer', channels: 2 });
    expect(noEv.note).not.toContain('基频簇');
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
