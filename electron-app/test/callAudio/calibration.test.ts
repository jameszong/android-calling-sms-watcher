/**
 * P3 打分推荐 + 校准会话单测。守的门禁线：
 *  1. **打分矩阵逐档钉死**（设计文档 §3.2）——每个 verdict/coverage/三态组合对应唯一分，
 *     且顺序敏感：先剔 error/silent、再判有效性门槛（voicedSec<3 降档 inconclusive）、最后才按形态给分；
 *  2. **micFallback 触发条件**（推荐源不含我方 + mic 干跑有声）；
 *  3. **allSilent** 与「无证据降级」不产假推荐；
 *  4. **profile 证据映射**（recommendationToProbe）与**建档形状**（buildCalibratedProfile/confidence）
 *     过 normalizeDeviceProfile 同一道闸；
 *  5. **会话编排**（CalibrationService）零测量零判定：全转发 deviceProbe/deviceProfile；串行 + 间隔。
 *
 * 全部零设备零网络：探针结果用夹具直接喂纯函数；CalibrationService 用注入假件。
 */
import { describe, expect, it } from 'vitest';
import {
  SCORE,
  VALIDITY_MIN_VOICED_SEC,
  scoreAndRecommend,
  recommendationToProbe,
  normalizeDeviceProfile,
} from '../../src/callAudio/deviceProfile';
import type { CallProbeResult, DryRunProbeResult, StaticProbeResult } from '../../src/callAudio/deviceProbe';
import { buildCalibratedProfile, calibrationConfidenceOf } from '../../src/callAudio/deviceProfileDisplay';
import { CalibrationService } from '../../src/callAudio/calibrationService';
import type { AudioSource } from '../../src/callAudio/deviceProfile';

/* ---------- 探针结果夹具（verdict/coverage 取 describeCoverage/analyzeChannels 的真实取值域） ---------- */

function call(over: Partial<CallProbeResult> & { source: AudioSource }): CallProbeResult {
  return {
    verdict: 'silent', coverage: 'silent', voicedSec: 8,
    selfF0Hz: null, peerF0Hz: null, error: null,
    ...over,
  };
}

function mic(over: Partial<DryRunProbeResult> = {}): DryRunProbeResult {
  return { source: 'mic', success: true, duration: 8, voicedSec: 5, error: null, f0MedianHz: 130, ...over };
}

const noStatic: StaticProbeResult | null = null;

describe('scoreAndRecommend · 打分矩阵（设计 §3.2 逐档）', () => {
  it.each([
    ['separable 分轨 = 100', call({ source: 'voice-call', verdict: 'separable-speakers', coverage: 'stereo-self-peer', voicedSec: 10 }), SCORE.separable],
    ['duplicated + 疑似我方 = 70', call({ source: 'voice-call', verdict: 'duplicated', coverage: 'peer-only', selfBleedSuspected: true }), SCORE.dupWithBleed],
    ['duplicated + 无结论 = 55', call({ source: 'voice-call', verdict: 'duplicated', coverage: 'peer-only', selfBleedSuspected: undefined }), SCORE.dupNoConclusion],
    ['duplicated + 干净(未检出) = 55', call({ source: 'voice-call', verdict: 'duplicated', coverage: 'peer-only', selfBleedSuspected: false }), SCORE.dupNoConclusion],
    ['both-mixed（强制降轨但双方俱在） = 70', call({ source: 'voice-call', verdict: 'separable-speakers', coverage: 'both-mixed' }), SCORE.dupWithBleed],
    ['peer-only + 疑似我方 = 50', call({ source: 'voice-call-downlink', verdict: 'one-sided', coverage: 'peer-only', selfBleedSuspected: true }), SCORE.peerWithBleed],
    ['peer-only 干净 = 40', call({ source: 'voice-call-downlink', verdict: 'one-sided', coverage: 'peer-only', selfBleedSuspected: false }), SCORE.peerClean],
    ['self-only = 10', call({ source: 'voice-call-uplink', verdict: 'one-sided', coverage: 'self-only' }), SCORE.selfOnly],
    ['silent = 0', call({ source: 'voice-performance', verdict: 'silent', coverage: 'silent' }), SCORE.silent],
    ['open-failed = -1', call({ source: 'voice-call', error: '起录失败', verdict: 'unknown', coverage: 'unknown' }), SCORE.openFailed],
    ['有声不足门槛 = inconclusive 5', call({ source: 'voice-call', verdict: 'separable-speakers', coverage: 'stereo-self-peer', voicedSec: VALIDITY_MIN_VOICED_SEC - 0.5 }), SCORE.inconclusive],
  ])('%s → %i', (_n, probe, want) => {
    const rec = scoreAndRecommend(noStatic, [], [probe]);
    expect(rec.perSource[0].score).toBe(want);
  });

  it('error 优先级高于内容形态：有声但报错仍判 open-failed(-1)', () => {
    const rec = scoreAndRecommend(noStatic, [], [call({ source: 'voice-call', verdict: 'separable-speakers', coverage: 'stereo-self-peer', error: '尾部异常' })]);
    expect(rec.perSource[0].score).toBe(SCORE.openFailed);
    expect(rec.perSource[0].outcome).toBe('open-failed');
  });
});

describe('scoreAndRecommend · 推荐/兜底/降级', () => {
  it('推荐 = 最高分源；同分按稳定优先（voice-call 家族 > downlink）', () => {
    const rec = scoreAndRecommend(noStatic, [], [
      call({ source: 'voice-call-downlink', verdict: 'duplicated', coverage: 'peer-only', selfBleedSuspected: undefined }),
      call({ source: 'voice-call', verdict: 'duplicated', coverage: 'peer-only', selfBleedSuspected: undefined }),
    ]);
    expect(rec.recommended).toBe('voice-call');
    expect(rec.score).toBe(SCORE.dupNoConclusion);
  });

  it('推荐是纯对端(不含我方) + mic 干跑有声 ⇒ micFallback 开', () => {
    const rec = scoreAndRecommend(noStatic, [mic()], [call({ source: 'voice-call-downlink', verdict: 'one-sided', coverage: 'peer-only', selfBleedSuspected: false })]);
    expect(rec.micFallback).toBe(true);
    expect(rec.reason).toContain('MIC 伴生');
  });

  it('推荐是纯对端但 mic 无声 ⇒ micFallback 关 + reason 说明', () => {
    const rec = scoreAndRecommend(noStatic, [mic({ voicedSec: 0 })], [call({ source: 'voice-call-downlink', verdict: 'one-sided', coverage: 'peer-only' })]);
    expect(rec.micFallback).toBe(false);
    expect(rec.reason).toContain('mic 干跑未采到声');
  });

  it('推荐已含我方（separable）⇒ 不需要 micFallback，mic 有声也不开', () => {
    const rec = scoreAndRecommend(noStatic, [mic()], [call({ source: 'voice-call', verdict: 'separable-speakers', coverage: 'stereo-self-peer' })]);
    expect(rec.micFallback).toBe(false);
  });

  it('全部源 ≤0 ⇒ allSilent + 不产假推荐（落默认 voice-call、score 非正）', () => {
    const rec = scoreAndRecommend(noStatic, [mic()], [
      call({ source: 'voice-call', verdict: 'silent', coverage: 'silent' }),
      call({ source: 'voice-call-downlink', error: '打不开', verdict: 'unknown', coverage: 'unknown' }),
    ]);
    expect(rec.allSilent).toBe(true);
    expect(rec.recommended).toBe('voice-call');
    expect(rec.micFallback).toBe(false);
  });

  it('无真通话证据 ⇒ recommended 默认 voice-call、score 0、allSilent false', () => {
    const rec = scoreAndRecommend(noStatic, [mic()], []);
    expect(rec.recommended).toBe('voice-call');
    expect(rec.score).toBe(0);
    expect(rec.allSilent).toBe(false);
    expect(rec.reason).toContain('未产生实测推荐');
  });

  it('静态层只进 reason（A16+旧 scrcpy 提示），不改分数', () => {
    const st: StaticProbeResult = { scrcpyVersion: 'v3.1', deviceModel: 'SM-S916U', androidVersion: '16', sdkVersion: 36, audioPolicyDump: 'ok' };
    const rec = scoreAndRecommend(st, [], [call({ source: 'voice-call', verdict: 'separable-speakers', coverage: 'stereo-self-peer' })]);
    expect(rec.score).toBe(SCORE.separable);
    expect(rec.reason).toContain('#5698');
  });
});

describe('recommendationToProbe + 建档：证据形状过归一闸', () => {
  it('证据行含核心四字段 + outcome，且整份档案 normalizeDeviceProfile 认得', () => {
    const rec = scoreAndRecommend(noStatic, [mic()], [
      call({ source: 'voice-call', verdict: 'duplicated', coverage: 'peer-only', selfBleedSuspected: true }),
    ]);
    const probe = recommendationToProbe(rec);
    expect(probe.perSource[0]).toMatchObject({ source: 'voice-call', verdict: 'duplicated', coverage: 'peer-only', outcome: 'voiced' });
    expect(probe.recommended).toBe('voice-call');
    const profile = buildCalibratedProfile({
      canonicalId: 'c1', deviceModel: 'SM-G9880',
      audioSource: rec.recommended, micFallback: rec.micFallback,
      probe, calibratedAt: '2026-10-11T00:00:00.000Z', confidence: 'calibrated',
    });
    const norm = normalizeDeviceProfile(profile);
    expect(norm).not.toBeNull();
    expect(norm?.confidence).toBe('calibrated');
    expect(norm?.calibratedAt).toBe('2026-10-11T00:00:00.000Z');
    expect(norm?.probe?.perSource[0].source).toBe('voice-call');
  });
});

describe('calibrationConfidenceOf：改选即 manual', () => {
  it('与推荐一致 = calibrated', () => {
    expect(calibrationConfidenceOf({ recommended: 'voice-call', recommendedMicFallback: true, chosen: 'voice-call', chosenMicFallback: true })).toBe('calibrated');
  });
  it('改源或改伴生任一项 = manual', () => {
    expect(calibrationConfidenceOf({ recommended: 'voice-call', recommendedMicFallback: true, chosen: 'mic', chosenMicFallback: true })).toBe('manual');
    expect(calibrationConfidenceOf({ recommended: 'voice-call', recommendedMicFallback: true, chosen: 'voice-call', chosenMicFallback: false })).toBe('manual');
  });
});

/* ============================ CalibrationService 会话编排 ============================ */

function fakeService() {
  const capture: ProbeCapturePortLike = {
    async testCapture(args) {
      if (args.source === 'mic') return callProbeShape('mic', 'voice-call'); // 结构占位，端口返回 ProbeCaptureResult
      return callProbeShape('voice-call', 'voice-call');
    },
  };
  // 直接造一个 deviceProbe 期望的 ProbeCaptureResult 形状
  return new CalibrationService({
    capture: capture as never,
    makeRunAdb: () => async () => ({ ok: false, output: '' }),
    runScrcpyVersion: async () => 'v4.1',
    sleep: async () => undefined,
    nowIso: () => '2026-10-11T08:00:00.000Z',
  });
}

function callProbeShape(_s: string, verdictSource: string) {
  return {
    ok: true, bytes: 2000, durationSec: 8, silent: false, error: null,
    source: verdictSource, channels: 2, voicedSec: 6, verdict: 'separable-speakers',
    coverage: 'stereo-self-peer', clustersHz: [110, 240], f0MediansHz: [110, 240],
  };
}

type ProbeCapturePortLike = { testCapture(a: { serial: string; seconds?: number; source?: string }): Promise<unknown> };

describe('CalibrationService · 串行编排 + 收口（全转发，零自算）', () => {
  it('静态→干跑→真通话→收口：会话累积证据，finish 产 calibrated 档案', async () => {
    const svc = fakeService();
    svc.startCalibration('c1', 'S1');
    await svc.runStaticPhase('c1');
    await svc.runDryRunPhase('c1', ['mic']);
    await svc.runCallPhase('c1', ['voice-call']);
    const rec = svc.recommend('c1');
    expect(rec.score).toBe(SCORE.separable);
    const profile = svc.finishCalibration('c1');
    expect(profile.confidence).toBe('calibrated');
    expect(profile.audioSource).toBe('voice-call');
    expect(profile.probe?.recommended).toBe('voice-call');
  });

  it('finish 传 chosen（用户改选）⇒ confidence 落 manual', async () => {
    const svc = fakeService();
    svc.startCalibration('c1', 'S1');
    await svc.runStaticPhase('c1');
    await svc.runCallPhase('c1', ['voice-call']);
    const profile = svc.finishCalibration('c1', { audioSource: 'mic', micFallback: false });
    expect(profile.confidence).toBe('manual');
    expect(profile.audioSource).toBe('mic');
  });

  it('多源串行：两源各调一次采集，间隔 sleep 生效', async () => {
    let calls = 0;
    let sleeps = 0;
    const svc = new CalibrationService({
      capture: { async testCapture() { calls++; return callProbeShape('x', 'voice-call'); } },
      makeRunAdb: () => async () => ({ ok: false, output: '' }),
      sleep: async () => { sleeps++; },
      nowIso: () => 't',
    });
    svc.startCalibration('c2', 'S2');
    await svc.runDryRunPhase('c2', ['voice-call', 'voice-call-downlink']);
    expect(calls).toBe(2);
    expect(sleeps).toBe(2);
  });

  it('cancel 丢会话；recommend 对缺失会话如实抛错（交薄封装包成 ok:false）', async () => {
    const svc = fakeService();
    svc.startCalibration('c3', 'S3');
    svc.cancelCalibration('c3');
    expect(svc.get('c3')).toBeNull();
    expect(() => svc.recommend('c3')).toThrow(/无校准会话/);
  });

  it('runStaticPhase 总是可重入（重校准从头来由向导调 startCalibration 保证）', async () => {
    const svc = fakeService();
    svc.startCalibration('c4', 'S4');
    await svc.runStaticPhase('c4');
    await svc.runStaticPhase('c4');
    expect(svc.get('c4')?.staticProbe?.scrcpyVersion).toBe('v4.1');
  });
});

/* ============================ 五层接线守卫（单测够不到的字符串黏合层） ============================
 * 探针/暂停/收口这条链跨 bootstrap→main.js→preload→types.d.ts→store，任一层漏接即静默失效
 * （summaryRefineWiring.test.ts / deviceProfile.test.ts 同族先例）。这里把通道名/桥名钉成断言。 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel: string): string => readFileSync(path.join(ROOT, rel), 'utf8');

const CHANNELS = [
  'callAudio:pauseArm', 'callAudio:resumeArm',
  'callAudio:runStaticProbe', 'callAudio:runDryRunProbe', 'callAudio:runCallProbe',
  'callAudio:finishCalibration', 'callAudio:cancelCalibration',
];

describe('P3 IPC 五层接线守卫', () => {
  const main = read('src/main.js');
  const preload = read('src/preload.js');
  const types = read('src/types.d.ts');
  const boot = read('src/callAudio/bootstrap.ts');

  it('每条通道都在 main.js 注册 + preload 桥接 + types.d.ts 声明 + bootstrap 有导出', () => {
    for (const ch of CHANNELS) {
      expect(main).toContain(`ipcMain.handle('${ch}'`);
      const method = 'callAudio' + ch.split(':')[1].charAt(0).toUpperCase() + ch.split(':')[1].slice(1);
      expect(preload).toContain(`${method}:`);
      expect(preload).toContain(`'${ch}'`);
      expect(types).toContain(`${method}:`);
      expect(boot).toContain(`function ${method}`);
    }
  });

  it('main.js 从 bootstrap import 了全部 P3 封装（漏名即编译期 undefined）', () => {
    for (const fn of ['callAudioPauseArm', 'callAudioResumeArm', 'callAudioRunStaticProbe',
      'callAudioRunDryRunProbe', 'callAudioRunCallProbe',
      'callAudioFinishCalibration', 'callAudioCancelCalibration']) {
      expect(main).toContain(fn);
    }
  });

  it('finishCalibration 落库走 normalizeDeviceProfile 同一道闸（不旁写）', () => {
    const i = boot.indexOf('export function callAudioFinishCalibration');
    const seg = boot.slice(i, i + 1200);
    expect(seg).toContain('normalizeDeviceProfile');
    expect(seg).toContain('writeDeviceProfile');
  });

  it('testCapture 补 f0MediansHz：service 产出 + types.d.ts 声明 + probe port 结构一致（声道归属数据不断链）', () => {
    const svc = read('src/callAudio/callAudioService.ts');
    expect(svc).toContain('f0MediansHz: m.analysis.channels.map');
    expect(types).toContain('f0MediansHz: (number | null)[]');
    const probe = read('src/callAudio/deviceProbe.ts');
    expect(probe).toContain('f0MediansHz: (number | null)[]');
  });

  it('arm 暂停只落内存（pausedSerials 是 Set，无持久化写入）', () => {
    const svc = read('src/callAudio/callAudioService.ts');
    expect(svc).toContain('private pausedSerials = new Set<string>()');
    expect(svc).toContain('this.pausedSerials.has(serial)');
  });
});
