/**
 * P3 探针原语单测：**零设备、零网络、零 spawn**（runAdb / runScrcpyVersion / 采集端口全注入假件）。
 *
 * 守的门禁线：
 *  - 静态探针**逐项独立**：一命令炸只作废该字段（null），不拖垮整轮；sdk 解析不成整数 = null；
 *  - audio_policy 在 JS 侧切 2KB（不依赖设备端 `| head`）；
 *  - 干跑/真通话**只吃 port.testCapture**，不自起采集；mic 才有声纹 f0；
 *  - 声道归属只认**实测双声道**：mono 的 ch0 绝不冒充「我方」（self/peer = null）；
 *  - 三态串音 undefined 原样传下去，不得塌成 false（评审 P1-1 同族）。
 */
import { describe, expect, it } from 'vitest';
import {
  runStaticProbe,
  runDryRunProbe,
  runCallProbe,
  type ProbeCapturePort,
  type ProbeCaptureResult,
  type RunAdb,
} from '../../src/callAudio/deviceProbe';

/* ---------- 假 adb：按 args 尾段匹配命令，返回预置结果或抛错 ---------- */

type AdbTable = Record<string, { ok: boolean; output: string } | 'throw'>;

function fakeAdb(table: AdbTable): RunAdb {
  return async (args) => {
    // 用命令最后一段（prop 名 / dumpsys 目标）做键
    const key = args[args.length - 1];
    const hit = table[key];
    if (!hit) return { ok: false, output: '' };
    if (hit === 'throw') throw new Error(`adb 炸：${key}`);
    return hit;
  };
}

function captureResult(over: Partial<ProbeCaptureResult> = {}): ProbeCaptureResult {
  return {
    ok: true, bytes: 1000, durationSec: 20, silent: false, error: null,
    source: 'voice-call', channels: 2, voicedSec: 8, verdict: 'separable-speakers',
    coverage: 'stereo-self-peer', clustersHz: [110, 240], f0MediansHz: [110, 240],
    ...over,
  };
}

function fakePort(result: ProbeCaptureResult | 'throw'): ProbeCapturePort {
  return {
    async testCapture() {
      if (result === 'throw') throw new Error('采集起不来');
      return result;
    },
  };
}

/* ============================ runStaticProbe ============================ */

describe('runStaticProbe · 逐项独立 + 宽松解析', () => {
  const fullTable: AdbTable = {
    'ro.product.model': { ok: true, output: 'SM-G9880\n' },
    'ro.build.version.release': { ok: true, output: '13' },
    'ro.build.version.sdk': { ok: true, output: '33' },
    'media.audio_policy': { ok: true, output: 'x'.repeat(5000) },
  };

  it('全命令成功：四字段取到、model 去空白、audio_policy 切 2KB、版本走注入探测', async () => {
    const r = await runStaticProbe('S', fakeAdb(fullTable), async () => 'v4.1');
    expect(r.deviceModel).toBe('SM-G9880');
    expect(r.androidVersion).toBe('13');
    expect(r.sdkVersion).toBe(33);
    expect(r.audioPolicyDump).toHaveLength(2048);
    expect(r.scrcpyVersion).toBe('v4.1');
  });

  it('某条命令 ok:false ⇒ 仅该字段 null，其余不受影响（独立超时/失败不阻塞）', async () => {
    const table: AdbTable = { ...fullTable, 'ro.build.version.release': { ok: false, output: '' } };
    const r = await runStaticProbe('S', fakeAdb(table));
    expect(r.deviceModel).toBe('SM-G9880');
    expect(r.androidVersion).toBeNull();
    expect(r.sdkVersion).toBe(33);
  });

  it('某条命令抛错 ⇒ 仅该字段 null，不冒泡', async () => {
    const table: AdbTable = { ...fullTable, 'ro.product.model': 'throw' };
    const r = await runStaticProbe('S', fakeAdb(table));
    expect(r.deviceModel).toBeNull();
    expect(r.sdkVersion).toBe(33);
  });

  it('sdk 非整数（脏串）⇒ sdkVersion null（不猜 0）', async () => {
    const table: AdbTable = { ...fullTable, 'ro.build.version.sdk': { ok: true, output: 'abc' } };
    const r = await runStaticProbe('S', fakeAdb(table));
    expect(r.sdkVersion).toBeNull();
  });

  it('空输出 prop ⇒ null（不当成空字符串型号）', async () => {
    const table: AdbTable = { ...fullTable, 'ro.product.model': { ok: true, output: '   ' } };
    const r = await runStaticProbe('S', fakeAdb(table));
    expect(r.deviceModel).toBeNull();
  });

  it('未提供版本探测 / 版本探测抛错 ⇒ scrcpyVersion null（advisory 不阻断）', async () => {
    const a = await runStaticProbe('S', fakeAdb(fullTable));
    expect(a.scrcpyVersion).toBeNull();
    const b = await runStaticProbe('S', fakeAdb(fullTable), async () => {
      throw new Error('scrcpy 不在');
    });
    expect(b.scrcpyVersion).toBeNull();
    expect(b.deviceModel).toBe('SM-G9880');
  });
});

/* ============================ runDryRunProbe ============================ */

describe('runDryRunProbe · testCapture 复用 + mic 声纹', () => {
  it('mic 有声 ⇒ f0MedianHz 取 ch0，success/voicedSec/duration 透传', async () => {
    const port = fakePort(captureResult({ source: 'mic', channels: 1, voicedSec: 3.2, f0MediansHz: [128] }));
    const r = await runDryRunProbe(port, 'S', 'mic', 8);
    expect(r).toEqual({ source: 'mic', success: true, duration: 20, voicedSec: 3.2, error: null, f0MedianHz: 128 });
  });

  it('mic 无声 ⇒ f0MedianHz null（用户没说话不硬造）', async () => {
    const port = fakePort(captureResult({ source: 'mic', channels: 1, voicedSec: 0, f0MediansHz: [null] }));
    const r = await runDryRunProbe(port, 'S', 'mic');
    expect(r.f0MedianHz).toBeNull();
  });

  it('非 mic 源 ⇒ 不报声纹（即便 f0Medians 有值）', async () => {
    const port = fakePort(captureResult({ source: 'voice-call' }));
    const r = await runDryRunProbe(port, 'S', 'voice-call');
    expect(r.f0MedianHz).toBeNull();
    expect(r.success).toBe(true);
  });

  it('testCapture 抛错 ⇒ success:false + error 捕获，零崩', async () => {
    const r = await runDryRunProbe(fakePort('throw'), 'S', 'voice-call-downlink');
    expect(r.success).toBe(false);
    expect(r.error).toContain('采集起不来');
    expect(r.voicedSec).toBe(0);
  });
});

/* ============================ runCallProbe ============================ */

describe('runCallProbe · 声道归属只认实测双声道', () => {
  it('立体声分轨 ⇒ self=ch0 f0 / peer=ch1 f0，verdict/coverage 原样', async () => {
    const port = fakePort(captureResult({ verdict: 'separable-speakers', coverage: 'stereo-self-peer', channels: 2, f0MediansHz: [110, 240] }));
    const r = await runCallProbe(port, 'S', 'voice-call');
    expect(r.verdict).toBe('separable-speakers');
    expect(r.coverage).toBe('stereo-self-peer');
    expect(r.selfF0Hz).toBe(110);
    expect(r.peerF0Hz).toBe(240);
  });

  it('单声道 ⇒ self/peer f0 都 null（不拿 ch0 冒充我方=违「逐文件实测、不推定」）', async () => {
    const port = fakePort(captureResult({ verdict: 'duplicated', coverage: 'peer-only', channels: 1, f0MediansHz: [240] }));
    const r = await runCallProbe(port, 'S', 'voice-call');
    expect(r.selfF0Hz).toBeNull();
    expect(r.peerF0Hz).toBeNull();
  });

  it('三态串音 undefined 原样不下沉为 false', async () => {
    const withFalse = await runCallProbe(fakePort(captureResult({ selfBleedSuspected: false })), 'S', 'voice-call');
    expect(withFalse.selfBleedSuspected).toBe(false);
    const undef = await runCallProbe(fakePort(captureResult({ selfBleedSuspected: undefined })), 'S', 'voice-call');
    expect('selfBleedSuspected' in undef).toBe(false);
    expect(undef.selfBleedSuspected).toBeUndefined();
  });

  it('testCapture 抛错 ⇒ verdict/coverage = unknown + error，零崩', async () => {
    const r = await runCallProbe(fakePort('throw'), 'S', 'voice-performance');
    expect(r.verdict).toBe('unknown');
    expect(r.coverage).toBe('unknown');
    expect(r.error).toContain('采集起不来');
  });
});
