/**
 * 声道形态实测 → 主档布局决策 → 分声道增益。
 *
 * 三条真机事实是本文件的测试对象（docs/通话录音真机缺陷诊断-2026-09-11.md 第二轮）：
 *  1. 本机 HAL 在**同一条** voice-call 流里把双方分好了左右声道
 *     （`190236…raw.wav`：48kHz 立体声，L 基频 122Hz=男声（我方）、R 236Hz=女声（IVR），
 *      两路相关系数 0、相同样本比 0.00）。旧实现无条件 `downmixMono` 把这个信息销毁了。
 *  2. 整条流共用一个峰值增益时，R(RMS 897) 会把 L(RMS 484) 压住 ⇒ 用户报告"只有机器人"。
 *  3. 上一版用「第二路 MIC + 墙钟差补头部静音」造立体声是错的：那是拿墙钟差去补
 *     **包序号时间轴**（主路只在有声时产包），60 秒通话漂了 89.7 秒，
 *     产出 L 内容落在 89.6–105.9s、R 落在 0–46.9s 的假双轨。该路径已删除。
 */
import { describe, it, expect } from 'vitest';
import {
  analyzeChannels,
  analyzeWavBuffer,
  coverageOfVerdict,
  applyAdaptiveGain,
  encodeWav,
  parseWav,
  readPcm16,
  splitChannels,
  toMasterWav,
  mixChannelsMono,
} from '../src/callAudio/wavUtil';

const RATE = 16000;

/** 单条正弦（可带静音前/后缀，用来造"有声时长"差异） */
function tone(freq: number, seconds: number, amp: number, rate = RATE, silentLeadSec = 0): Int16Array {
  const lead = Math.round(silentLeadSec * rate);
  const n = lead + Math.round(seconds * rate);
  const out = new Int16Array(n);
  for (let i = lead; i < n; i++) {
    // 加一点调制，避免纯周期自相关在特定 lag 上出尖峰（更接近真人声）
    const mod = 0.75 + 0.25 * Math.sin((2 * Math.PI * (i - lead)) / (rate * 0.08));
    out[i] = Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * amp * mod);
  }
  return out;
}

/** 两条等长声道交织成 stereo PCM buffer（模拟 scrcpy 的 48k 立体声原始件） */
function stereoRaw(left: Int16Array, right: Int16Array, rate = RATE): Buffer {
  const n = Math.max(left.length, right.length);
  const s = new Int16Array(n * 2);
  for (let i = 0; i < n; i++) {
    s[i * 2] = i < left.length ? left[i] : 0;
    s[i * 2 + 1] = i < right.length ? right[i] : 0;
  }
  return encodeWav(s, rate, 2);
}

function chan(buf: Buffer, idx: number): Int16Array {
  const info = parseWav(buf);
  return splitChannels(info, readPcm16(buf, info))[idx];
}

describe('analyzeChannels · 声道形态判定', () => {
  it('两个不同音高的说话人分处两声道 ⇒ separable-speakers（真机 HAL 的实测形态）', () => {
    const a = analyzeChannels([tone(120, 6, 6000), tone(240, 6, 9000)], RATE);
    expect(a.verdict).toBe('separable-speakers');
    expect(a.correlation).toBeLessThan(0.3);
    expect(a.identicalRatio).toBeLessThan(0.05);
    // 基频实测要能把"男声/女声"分开（这是判定不靠猜的证据）
    expect(a.channels[0].f0MedianHz).not.toBeNull();
    expect(a.channels[1].f0MedianHz! / a.channels[0].f0MedianHz!).toBeGreaterThan(1.5);
  });

  it('两声道是同一内容的复制 ⇒ duplicated（不得当成双轨，也不得白付一倍体积）', () => {
    const one = tone(200, 5, 8000);
    const a = analyzeChannels([one, one.slice()], RATE);
    expect(a.verdict).toBe('duplicated');
    expect(a.identicalRatio).toBeGreaterThan(0.9);
  });

  it('只有一路有声 ⇒ one-sided，且指出是哪一路', () => {
    const quiet = new Int16Array(RATE * 5);
    const a = analyzeChannels([quiet, tone(230, 5, 9000)], RATE);
    expect(a.verdict).toBe('one-sided');
    expect(a.activeChannel).toBe(1);
  });

  it('两路都有声但内容高度相关（同音高同包络）⇒ mixed-in-both，分轨无价值', () => {
    const x = tone(200, 5, 9000);
    const y = x.slice();
    for (let i = 0; i < y.length; i++) y[i] = Math.round(y[i] * 0.6) + (i % 7 === 0 ? 3 : 0);
    const a = analyzeChannels([x, y], RATE);
    expect(['mixed-in-both', 'duplicated']).toContain(a.verdict);
    expect(a.correlation).toBeGreaterThan(0.9);
  });

  it('全静音 ⇒ silent（有字节但没声音，必须能判出来）', () => {
    const z = new Int16Array(RATE * 4);
    const a = analyzeChannels([z, z.slice()], RATE);
    expect(a.verdict).toBe('silent');
    expect(a.voicedSec).toBe(0);
  });

  it('overlapSec 是真实"两路同时有声"秒数，不是"输出长减主路长"那种假指标', () => {
    // L 只在 0–3s 有声，R 只在 3–6s 有声：轮替对话 ⇒ 重叠≈0
    const left = Int16Array.from([...tone(120, 3, 7000), ...new Int16Array(RATE * 3)]);
    const right = Int16Array.from([...new Int16Array(RATE * 3), ...tone(240, 3, 7000)]);
    const a = analyzeChannels([left, right], RATE);
    expect(a.channels[0].voicedSec).toBeGreaterThan(2);
    expect(a.channels[1].voicedSec).toBeGreaterThan(2);
    expect(a.overlapSec).toBeLessThan(0.5);
    expect(a.verdict).toBe('separable-speakers');
  });

  it('identicalRatio 只在有声样本上统计（否则两边都是 0 的静音段会造出假 duplicated）', () => {
    const a = analyzeChannels(
      [tone(120, 4, 6000, RATE, 6), tone(240, 4, 9000, RATE, 6)],
      RATE,
    );
    // 前 6 秒两路都是数字 0，但两路内容互不相同 ⇒ 不得被判成 duplicated
    expect(a.verdict).not.toBe('duplicated');
    expect(a.identicalRatio).toBeLessThan(0.2);
  });
});

describe('toMasterWav · 布局由实测决定', () => {
  it('可分离的 raw ⇒ 主档保留立体声（旧实现在这条上把双方混成一坨）', () => {
    const m = toMasterWav(stereoRaw(tone(120, 6, 6000), tone(240, 6, 9000)));
    expect(m.layout).toBe('stereo');
    expect(m.channels).toBe(2);
    expect(m.analysis.verdict).toBe('separable-speakers');
    expect(parseWav(m.buffer).channels).toBe(2);
  });

  it('复制轨 raw ⇒ 降单声道，体积减半且不谎称双轨', () => {
    const one = tone(200, 5, 8000);
    const m = toMasterWav(stereoRaw(one, one.slice()));
    expect(m.channels).toBe(1);
    expect(m.layout).toBe('mono');
  });

  it('one-sided ⇒ 取有声那一路，而不是与静音求均值把音量削一半', () => {
    const far = tone(230, 5, 9000);
    // gainMode:'none' 隔离掉增益，专测“取哪一路”：均值会只剩 ~4500 峰值
    const m = toMasterWav(stereoRaw(new Int16Array(far.length), far), { gainMode: 'none' });
    expect(m.channels).toBe(1);
    let peak = 0;
    for (const v of chan(m.buffer, 0)) peak = Math.max(peak, Math.abs(v));
    expect(peak).toBeGreaterThan(8000);
  });

  it('one-sided 取左路时同理（L=上行=我方的约定不被写反）', () => {
    const near = tone(120, 5, 9000);
    const m = toMasterWav(stereoRaw(near, new Int16Array(near.length)), { gainMode: 'none' });
    let peak = 0;
    for (const v of chan(m.buffer, 0)) peak = Math.max(peak, Math.abs(v));
    expect(peak).toBeGreaterThan(8000);
    expect(m.analysis.activeChannel).toBe(0);
  });

  it('channelMode 显式覆盖实测：mono 强制单路、stereo 强制双路', () => {
    const sep = stereoRaw(tone(120, 5, 6000), tone(240, 5, 9000));
    expect(toMasterWav(sep, { channelMode: 'mono' }).channels).toBe(1);
    const dup = stereoRaw(tone(200, 5, 6000), tone(200, 5, 6000));
    expect(toMasterWav(dup, { channelMode: 'stereo' }).channels).toBe(2);
  });

  it('轻的一路被抬起来：两路 RMS 差从 ~1.9 倍缩到 <1.4 倍（"只有机器人"的正解）', () => {
    const raw = stereoRaw(tone(120, 6, 4000), tone(240, 6, 7600)); // 复刻真机 484 vs 897 的比例
    const before = analyzeChannels(splitChannels(parseWav(raw), readPcm16(raw, parseWav(raw))), RATE);
    const m = toMasterWav(raw);
    const after = analyzeChannels([chan(m.buffer, 0), chan(m.buffer, 1)], RATE);
    const ratio = (c: typeof before) => Math.max(c.channels[0].rms, c.channels[1].rms) / Math.max(1, Math.min(c.channels[0].rms, c.channels[1].rms));
    expect(ratio(before)).toBeGreaterThan(1.5);
    expect(ratio(after)).toBeLessThan(1.4);
    expect(m.channelGains.length).toBe(2);
  });

  it('targetDbfs:null 与原 gainMode:none 都表示不动增益（旧调用方语义保持）', () => {
    const raw = stereoRaw(tone(120, 4, 6000), tone(240, 4, 9000));
    for (const o of [{ targetDbfs: null }, { gainMode: 'none' } as const]) {
      const m = toMasterWav(raw, o);
      const a = analyzeChannels([chan(m.buffer, 0), chan(m.buffer, 1)], RATE);
      expect(a.channels[0].peak).toBeLessThanOrEqual(32767);
      expect(m.gain).toBe(1);
    }
  });
});

describe('applyAdaptiveGain · 分帧增益与限幅', () => {
  it('绝不越界削顶：抬轻的同时把尖峰限住', () => {
    const x = tone(150, 3, 2000);
    for (let i = 0; i < x.length; i += 997) x[i] = 30000; // 偶发尖峰
    const r = applyAdaptiveGain(x, RATE);
    let peak = 0;
    for (const v of r.samples) {
      expect(Number.isFinite(v)).toBe(true);
      peak = Math.max(peak, Math.abs(v));
    }
    expect(peak).toBeLessThanOrEqual(32767);
    expect(peak).toBeGreaterThan(30000 * 0.4);
  });

  it('安静帧不被无限抬（底噪/数字静音保持原样）', () => {
    const x = new Int16Array(RATE * 2);
    for (let i = 0; i < 200; i++) x[i] = 30; // 阈值以下的残余噪声
    const r = applyAdaptiveGain(x, RATE);
    let peak = 0;
    for (const v of r.samples) peak = Math.max(peak, Math.abs(v));
    expect(peak).toBeLessThan(200);          // 没被抬起来
    expect(r.gainApplied.max).toBeLessThanOrEqual(1.001);
  });

  it('单帧最大提升不超过设定上限（默认 +18dB）', () => {
    const r = applyAdaptiveGain(tone(180, 4, 900), RATE, { maxGainDb: 12 });
    expect(r.gainApplied.max).toBeLessThanOrEqual(4.01); // 10^(12/20)≈3.98
  });

  it('长度守恒、不产生 NaN', () => {
    const x = tone(120, 2, 5000);
    const r = applyAdaptiveGain(x, RATE);
    expect(r.samples.length).toBe(x.length);
    expect(r.samples.every((v) => Number.isInteger(v))).toBe(true);
  });
});

describe('coverageOfVerdict · 覆盖范围的唯一来源', () => {
  it('可分离 + 立体声 ⇒ stereo-self-peer（L=我方/R=对方）', () => {
    expect(coverageOfVerdict({ verdict: 'separable-speakers', activeChannel: null }, 'voice-call', 'stereo')).toBe('stereo-self-peer');
  });
  it('可分离但被强制降为单路 ⇒ 只能算 both-mixed，不承诺分轨', () => {
    expect(coverageOfVerdict({ verdict: 'separable-speakers', activeChannel: null }, 'voice-call', 'mono')).toBe('both-mixed');
  });
  it('one-sided 按有声的是哪一路区分我方/对端（约定 L=上行、R=下行）', () => {
    expect(coverageOfVerdict({ verdict: 'one-sided', activeChannel: 1 }, 'voice-call', 'mono')).toBe('peer-only');
    expect(coverageOfVerdict({ verdict: 'one-sided', activeChannel: 0 }, 'voice-call', 'mono')).toBe('self-only');
  });
  it('mic 源一律是我方，voice-call 复制轨标 duplicated-mono（不假称只录到对方）', () => {
    expect(coverageOfVerdict({ verdict: 'one-sided', activeChannel: 1 }, 'mic', 'mono')).toBe('self-only');
    expect(coverageOfVerdict({ verdict: 'duplicated', activeChannel: null }, 'voice-call', 'mono')).toBe('duplicated-mono');
    expect(coverageOfVerdict({ verdict: 'silent', activeChannel: null }, 'voice-call', 'mono')).toBe('silent');
  });
});

describe('analyzeWavBuffer / mixChannelsMono · 边界', () => {
  it('不可解析的字节返回 null，不抛（上层据此标 failed，而不是假装分析过）', () => {
    expect(analyzeWavBuffer(Buffer.from('not a wav'))).toBeNull();
  });
  it('空声道数组不崩', () => {
    expect(mixChannelsMono([]).length).toBe(0);
    expect(mixChannelsMono([new Int16Array(0)]).length).toBe(0);
  });
  it('48k 立体声 raw → 16k 主档：时长守恒、采样率正确', () => {
    const raw = stereoRaw(tone(120, 5, 6000, 48000), tone(240, 5, 9000, 48000), 48000);
    const m = toMasterWav(raw);
    expect(m.sampleRate).toBe(RATE);
    expect(Math.abs(m.durationSec - 5) < 0.25).toBe(true);
  });
});
