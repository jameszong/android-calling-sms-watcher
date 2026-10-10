/**
 * D7-6 USB 断连重连自动重启采集 —— 零 IO 纯函数层（表驱动）。
 *
 * 覆盖三条硬纪律的数学面：
 *  - 禁伪造静音：拼接件 PCM 长度＝各段之和（gap 不进音频、不进偏移）；
 *  - 消费式定格的分段命名（段 1 占既有基名 ⇒ 未重启录音的产物字节级不变）；
 *  - 重启监视状态机（零新增轮询、有限重试、挂断不重启）。
 */
import { describe, it, expect } from 'vitest';
import { encodeWav, parseWav, concatWavPcm, WavFormatError } from '../src/callAudio/wavUtil.js';
import { segmentTmpPath, segmentRawPath, masterPathOfPiece, micPathOf } from '../src/callAudio/paths.js';
import {
  planCollectorWatch,
  computeSpliceLedger,
  segmentReasonFromFinalize,
  RESTART_MAX_ATTEMPTS,
  RESTART_MIN_INTERVAL_MS,
  GAP_CONFIRM_MS,
  type CollectorWatchInput,
} from '../src/callAudio/callAudioService.js';
import type { CallRecordingSegmentEndReason } from '../src/db/types.js';

/** 生成一段合法 PCM16 WAV（mono/stereo 可选），用于拼接数学 */
function tone(seconds: number, rate: number, channels: number, hz: number): Buffer {
  const n = Math.round(seconds * rate);
  const s = new Int16Array(n * channels);
  for (let i = 0; i < n; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 6000);
    for (let c = 0; c < channels; c++) s[i * channels + c] = v;
  }
  return encodeWav(s, rate, channels);
}

/* ============================ concatWavPcm ============================ */

describe('concatWavPcm（分段拼接的音频数学）', () => {
  it('同格式多段：帧数＝各段之和，零填充（拼接件里没有任何一帧是造出来的）', () => {
    const a = tone(1, 16000, 1, 300);
    const b = tone(0.5, 16000, 1, 440);
    const c = tone(2, 16000, 1, 220);
    const out = parseWav(concatWavPcm([a, b, c]));
    expect(out.frames).toBe(16000 + 8000 + 32000);
    expect(out.durationSec).toBeCloseTo(3.5, 6);
    expect(out.channels).toBe(1);
    expect(out.sampleRate).toBe(16000);
    // RIFF/data 头部长度字段与真实字节自洽（可播门禁之外的第二道：播放器读到的必须是全量）
    expect(out.dataDeclared).toBe(out.dataUsable);
  });

  it('立体声两条拼一条：交织序保持（L/R 不串位）', () => {
    const a = tone(1, 48000, 2, 120);
    const b = tone(1, 48000, 2, 240);
    const joined = concatWavPcm([a, b]);
    const info = parseWav(joined);
    expect(info.channels).toBe(2);
    expect(info.frames).toBe(96000);
    // 前半段样本逐点等于 a 的可用区，后半段等于 b（拼接不重排不改写）
    const ai = parseWav(a);
    let same = true;
    for (let i = 0; i < ai.dataUsable; i++) if (joined[44 + i] !== a[44 + i]) { same = false; break; }
    expect(same).toBe(true);
  });

  it('格式不一致即抛（禁猜格式静默混拼）', () => {
    const r16 = tone(1, 16000, 1, 300);
    const r48 = tone(1, 48000, 1, 300);
    const st2 = tone(1, 16000, 2, 300);
    expect(() => concatWavPcm([r16, r48])).toThrow(WavFormatError);
    expect(() => concatWavPcm([r16, st2])).toThrow(WavFormatError);
    expect(() => concatWavPcm([])).toThrow(WavFormatError);
  });

  it('段头声明长度大于实际字节（未 finalize 件）：只取可用区，不吞假字节', () => {
    const a = tone(1, 16000, 1, 300);
    const broken = Buffer.from(a);
    broken.writeUInt32LE(999999, 40); // data 声明虚高（强杀现场）
    const out = parseWav(concatWavPcm([broken, a]));
    expect(out.frames).toBe(32000); // 每段只贡献真实可读的 16000 帧
  });
});

/* ============================ 分段命名 ============================ */

describe('分段命名（段 1 占既有基名＝未重启录音零变化）', () => {
  it.each([
    ['段 1 tmp 即既有 tmp', 'D:/r/x_capturing/1430_未知号码_in.capturing.wav', 1, '1430_未知号码_in.capturing.wav'],
    ['段 2 起插中缀', 'D:/r/1430_未知号码_in.capturing.wav', 2, '1430_未知号码_in.seg2.capturing.wav'],
    ['段 10 数字中缀', 'D:/r/1430_未知号码_in.capturing.wav', 10, '1430_未知号码_in.seg10.capturing.wav'],
  ])('segmentTmpPath %s', (_n, base, k, wantName) => {
    const got = segmentTmpPath(base, k);
    expect(got.endsWith(wantName)).toBe(true);
  });
  it.each([
    ['raw 段 1 原样', 'D:/r/a.raw.wav', 1, 'D:/r/a.raw.wav'],
    ['raw 段 3 插中缀', 'D:/r/a.raw.wav', 3, 'D:/r/a.seg3.raw.wav'],
    ['mic 家族同样成立', 'D:/r/a.mic.raw.wav', 2, 'D:/r/a.mic.seg2.raw.wav'],
  ])('segmentRawPath %s', (_n, base, k, want) => {
    expect(segmentRawPath(base, k)).toBe(want);
  });

  it.each([
    ['活段反推主档', 'D:/r/1430_x_in.seg2.capturing.wav', 'D:/r/1430_x_in.wav'],
    ['定格段反推主档', 'D:/r/1430_x_in.seg7.raw.wav', 'D:/r/1430_x_in.wav'],
    ['既有单段件反推主档', 'D:/r/1430_x_in.raw.wav', 'D:/r/1430_x_in.wav'],
    ['主档自身（幂等）', 'D:/r/1430_x_in.wav', 'D:/r/1430_x_in.wav'],
  ])('masterPathOfPiece %s', (_n, piece, want) => {
    expect(masterPathOfPiece(piece)).toBe(want);
  });

  // S23：MIC 伴生件命名单一出处。封存/改名/删除三处共用一条式，
  // 这张表钉的就是封存点（D7 前在 callAudioService 内联）的逐字行为。
  it.each([
    ['普通主档名（只剥覆盖标、不剥方向词——封存原式逐字）', 'D:/r/1430_未知号码_out.wav', 'D:/r/1430_未知号码_out_我方MIC.wav'],
    ['剥旧覆盖标 仅对端', 'D:/r/1430_x_out_仅对端.wav', 'D:/r/1430_x_out_我方MIC.wav'],
    ['剥旧覆盖标 双方混音未验证', 'D:/r/1430_x_out_双方混音未验证.wav', 'D:/r/1430_x_out_我方MIC.wav'],
    ['剥旧覆盖标 仅对端或我方', 'D:/r/1430_x_out_仅对端或我方.wav', 'D:/r/1430_x_out_我方MIC.wav'],
    ['重名避让 _2 保留在基名里', 'D:/r/1430_x_out_2.wav', 'D:/r/1430_x_out_2_我方MIC.wav'],
    ['_2 挡住尾缀剥离时不剥标（封存原样，别自作聪明）', 'D:/r/x_仅对端_2.wav', 'D:/r/x_仅对端_2_我方MIC.wav'],
  ])('micPathOf %s', (_n, master, want) => {
    expect(micPathOf(master)).toBe(want);
  });
});

/* ============================ planCollectorWatch ============================ */

describe('planCollectorWatch（重启监视状态机，基线 7）', () => {
  const base: CollectorWatchInput = {
    deviceReachable: true, callActive: true, childDead: false,
    blind: false, blindConfirmed: false, restarting: false, attemptsLeft: true,
  };
  const cases: Array<[string, Partial<CollectorWatchInput>, ReturnType<typeof planCollectorWatch>]> = [
    ['一切正常不动作', {}, 'none'],
    ['设备失联首观测 → 只标盲', { deviceReachable: false }, 'mark-blind'],
    ['设备在但采集器没了 → 标盲', { childDead: true }, 'mark-blind'],
    ['盲区中设备仍未回 → 等', { blind: true, deviceReachable: false }, 'none'],
    ['回线且采集器已死且通话在 → 立即重启（不等阈值）', { blind: true, childDead: true }, 'restart'],
    ['回线且进程活着但盲区已确认 → 重启（隧道半开录空档）', { blind: true, blindConfirmed: true }, 'restart'],
    ['回线且进程活着且盲区短暂 → 虚惊撤销', { blind: true }, 'clear-blind'],
    ['回线但通话已挂断 → 不重启（finalize 链接管）', { blind: true, childDead: true, callActive: false }, 'none'],
    ['额度用尽 → 放弃', { blind: true, childDead: true, attemptsLeft: false }, 'give-up'],
    ['重启在途 → 一切让路（并发闩）', { blind: true, childDead: true, restarting: true }, 'none'],
  ];
  it.each(cases)('%s', (_n, over, want) => {
    expect(planCollectorWatch({ ...base, ...over })).toBe(want);
  });

  it('常量红线：重启有限 + 有退避下限 + 虚惊阈值合理', () => {
    expect(RESTART_MAX_ATTEMPTS).toBeGreaterThanOrEqual(1);
    expect(RESTART_MAX_ATTEMPTS).toBeLessThanOrEqual(5);
    // GAP_CONFIRM 必须 > 单拍抖动（≥500ms）才不会 250ms 抽风就冷启
    expect(GAP_CONFIRM_MS).toBeGreaterThanOrEqual(500);
    // 退避下限须 > 轮询拍（否则对立即失败形态形同虚设），且不拖累真重连（≤5s）
    expect(RESTART_MIN_INTERVAL_MS).toBeGreaterThanOrEqual(1000);
    expect(RESTART_MIN_INTERVAL_MS).toBeLessThanOrEqual(5000);
  });
});

/* ============================ computeSpliceLedger ============================ */

describe('computeSpliceLedger（偏移与缺口数学，基线 1/6 的算术化表述）', () => {
  const seg = (packetSec: number, legStartMs?: number, endWallMs?: number) => ({ packetSec, legStartMs, endWallMs });

  it('偏移＝前段音频秒之和：gap 不进偏移（拼接件时基=音频位置）', () => {
    const led = computeSpliceLedger([
      seg(6.0, 1000, 3000),
      seg(4.0, 8000, 12000), // 与上一段之间盲 5000ms
      seg(2.5, 13000, 16000),
    ]);
    expect(led.offsets).toEqual([0, 6, 10]);
    expect(led.gapSec).toBe(6); // (8000-3000) + (13000-12000) = 5000 + 1000 = 6000ms
  });

  it('单段：零偏移零缺口（未断连行不该长出拼接键）', () => {
    const led = computeSpliceLedger([seg(12.3, 100, 99999)]);
    expect(led.offsets).toEqual([0]);
    expect(led.gapSec).toBe(0);
  });

  it('时间戳缺侧（boot 恢复行）：该对记 0，不猜缺口', () => {
    const led = computeSpliceLedger([seg(6, 1000, 2000), seg(3, undefined, undefined)]);
    expect(led.offsets).toEqual([0, 6]);
    expect(led.gapSec).toBe(0);
  });

  it('时钟回拨负差不入账（clamp 0，缺口不得为负）', () => {
    const led = computeSpliceLedger([seg(6, 5000, 9000), seg(3, 1000, 8000)]);
    expect(led.gapSec).toBe(0);
  });

  it('空段（颗粒无收）不位移偏移、但盲区照记（诚实账）', () => {
    const led = computeSpliceLedger([seg(0, 1000, 1000), seg(4, 6000, 9000)]);
    expect(led.offsets).toEqual([0, 0]);
    expect(led.gapSec).toBe(5);
  });
});

/* ============================ finalize reason → 段结束原因 ============================ */

describe('segmentReasonFromFinalize（映射单点，渲染层不再自造词）', () => {
  const cases: Array<[string, CallRecordingSegmentEndReason]> = [
    ['idle', 'call-end'],
    ['shutdown', 'shutdown'],
    ['disabled', 'disabled'],
    ['device-gone', 'device-gone'],
    // 未知串（含未来新增 reason）一律落 call-end：前向兼容，不造假枚举
    ['whatever', 'call-end'],
  ];
  it.each(cases)('%s → %s', (reason, want) => {
    expect(segmentReasonFromFinalize(reason)).toBe(want);
  });
});
