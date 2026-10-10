/**
 * P2 设备自适应 · deviceProfileDisplay 展示纯函数层表驱动测试。
 *
 * 守四条线：
 *  1. **徽标三态不撒谎**：无档案时徽标必须如实说「按全局/缺省生效」，内置先验命中
 *     只加「参考」词、绝不让 UI 把它读成采集已按先验走（§4.3 红线）；
 *     'calibrated' 徽标只在真档案上出现，坏日期不伪造；
 *  2. **脏值穿透**：未知源串/坏 calibratedAt 原样展示或按缺失处理，不吞不译（与
 *     resolveCaptureConfig / normalize 的穿透-回落语义同口径）；
 *  3. **建档单点形状**：buildManualProfile 恒 version=1 + confidence='manual'、
 *     永不带 calibratedAt/probe（P2 占位保存记「手动」的诚实态钉）；
 *  4. **常量集不漂移**：阶段表 6 项顺序、清单 5 项键唯一、探针源集 ⊆ AUDIO_SOURCES 白名单
 *     （白名单本体由 deviceProfile.test.ts 钉，这里钉「展示侧引用不超集」）。
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { AUDIO_SOURCES, type DeviceRecordingProfile } from '../../src/callAudio/deviceProfile';
import {
  CALIBRATION_CHECKLIST,
  CALIBRATION_STAGES,
  CALL_SOURCES,
  DRYRUN_SOURCES,
  SOURCE_LABELS,
  audioSourceLabel,
  buildManualProfile,
  calibratedDateText,
  globalConfigFromSettings,
  micDisabledReason,
  prefillBasisLabel,
  profileSourceBadge,
  wizardPlaceholderNote,
} from '../../src/callAudio/deviceProfileDisplay';

/* ---------- helpers ---------- */

function prof(over: Partial<DeviceRecordingProfile> = {}): DeviceRecordingProfile {
  return {
    version: 1,
    canonicalId: 'canon-1',
    audioSource: 'voice-call',
    micFallback: false,
    confidence: 'calibrated',
    ...over,
  };
}

const badge = (args: Parameters<typeof profileSourceBadge>[0]) => profileSourceBadge(args);

describe('deviceProfileDisplay · 徽标（profileSourceBadge）', () => {
  it('表驱动：档案四置信度 × 在线态 → text/type/note', () => {
    const cases: Array<{
      name: string;
      input: Parameters<typeof profileSourceBadge>[0];
      text: string;
      type: 'success' | 'info' | 'warning' | 'danger';
      noteMustInclude: string[];
    }> = [
      {
        name: '已校准带日期',
        input: { profile: prof({ calibratedAt: '2026-10-10T12:34:56.000Z' }), provenance: 'profile', builtinHint: false, online: true },
        text: '已校准（2026-10-10）',
        type: 'success',
        noteMustInclude: ['下一次该设备采集即用此配置'],
      },
      {
        name: '已校准坏日期不伪造',
        input: { profile: prof({ calibratedAt: 'not-a-date' }), provenance: 'profile', builtinHint: false, online: true },
        text: '已校准',
        type: 'success',
        noteMustInclude: ['按本设备档案采集'],
      },
      {
        name: '手动指定',
        input: { profile: prof({ confidence: 'manual', audioSource: 'mic' }), provenance: 'profile', builtinHint: false, online: true },
        text: '手动指定',
        type: 'info',
        noteMustInclude: ['物理麦克风（mic）'],
      },
      {
        name: '观察固化',
        input: { profile: prof({ confidence: 'observed' }), provenance: 'profile', builtinHint: false, online: true },
        text: '观察固化',
        type: 'info',
        noteMustInclude: ['一键固化'],
      },
      {
        name: '先验落库形态（枚举含 builtin）',
        input: { profile: prof({ confidence: 'builtin' }), provenance: 'profile', builtinHint: false, online: true },
        text: '先验已落库',
        type: 'info',
        noteMustInclude: ['下一次该设备采集即用此配置'],
      },
      {
        name: '无档案 + 全局层 + 先验命中：徽标=参考词，note 说清实际按全局',
        input: { profile: null, provenance: 'global', builtinHint: true, online: true },
        text: '内置先验参考',
        type: 'warning',
        noteMustInclude: ['仅提示与向导预填，不影响采集', '实际按全局默认生效'],
      },
      {
        name: '无档案 + 全局层 + 无先验',
        input: { profile: null, provenance: 'global', builtinHint: false, online: true },
        text: '未校准',
        type: 'info',
        noteMustInclude: ['实际按全局默认生效'],
      },
      {
        name: '无档案 + 缺省层（全局 source 为空的穿透态）',
        input: { profile: null, provenance: 'default', builtinHint: false, online: true },
        text: '未校准',
        type: 'info',
        noteMustInclude: ['实际按内置缺省生效'],
      },
      {
        name: '离线改口：不承诺「下一次」',
        input: { profile: prof({ confidence: 'manual' }), provenance: 'profile', builtinHint: false, online: false },
        text: '手动指定',
        type: 'info',
        noteMustInclude: ['设备当前离线'],
      },
    ];
    for (const c of cases) {
      const b = badge(c.input);
      expect(b.text, c.name).toBe(c.text);
      expect(b.type, c.name).toBe(c.type);
      for (const s of c.noteMustInclude) expect(b.note, `${c.name} / ${s}`).toContain(s);
    }
  });

  it('先验命中但已有档案：徽标走档案态，不再叠「参考」词（一次只说一件事）', () => {
    const b = badge({ profile: prof({ confidence: 'manual' }), provenance: 'profile', builtinHint: true, online: true });
    expect(b.text).toBe('手动指定');
    expect(b.note).not.toContain('内置先验');
  });
});

describe('deviceProfileDisplay · 源标签（audioSourceLabel）', () => {
  it('白名单全集各有非空中文标签，且标签含原始源串（可核对）', () => {
    for (const s of AUDIO_SOURCES) {
      const label = audioSourceLabel(s);
      expect(label.length, s).toBeGreaterThan(0);
      expect(label, s).toContain(s);
    }
  });

  it('脏串/空串原样穿透（UI 不翻译脏值=不掩盖问题）', () => {
    expect(audioSourceLabel('weird-source')).toBe('weird-source');
    expect(audioSourceLabel('')).toBe('');
  });

  it('mic 禁用理由只在主路=mic 时给出（决策层折叠守卫的人话出口）', () => {
    expect(micDisabledReason('mic')).toContain('强制关闭');
    for (const s of AUDIO_SOURCES.filter((x) => x !== 'mic')) {
      expect(micDisabledReason(s)).toBeNull();
    }
  });
});

describe('deviceProfileDisplay · 日期（calibratedDateText）', () => {
  it('缺失/坏串 → null；好串 → YYYY-MM-DD', () => {
    expect(calibratedDateText(null)).toBeNull();
    expect(calibratedDateText(undefined)).toBeNull();
    expect(calibratedDateText('')).toBeNull();
    expect(calibratedDateText('nonsense')).toBeNull();
    const good = calibratedDateText('2026-10-10T01:30:00.000Z');
    expect(good).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('deviceProfileDisplay · 全局映射（globalConfigFromSettings）', () => {
  const cases: Array<{ settings: { source: string; uplinkMode: string }; micFallback: boolean; audioSource: string }> = [
    { settings: { source: 'voice-call', uplinkMode: 'off' }, micFallback: false, audioSource: 'voice-call' },
    { settings: { source: 'voice-call', uplinkMode: 'mic-fallback' }, micFallback: true, audioSource: 'voice-call' },
    // 脏串穿透不拦截（闸在 scrcpyRunner 末位，本层加第二闸就破 P1 零回归钉）
    { settings: { source: 'bogus', uplinkMode: 'mic-fallback' }, micFallback: true, audioSource: 'bogus' },
    // 非二值的 uplinkMode 脏值 ⇒ false（只认 'mic-fallback'）
    { settings: { source: 'mic', uplinkMode: 'whatever' }, micFallback: false, audioSource: 'mic' },
  ];
  it('表驱动', () => {
    for (const c of cases) {
      const g = globalConfigFromSettings(c.settings);
      expect(g.audioSource).toBe(c.audioSource);
      expect(g.micFallback).toBe(c.micFallback);
    }
  });
});

describe('deviceProfileDisplay · 建档（buildManualProfile）', () => {
  it('恒 version=1 + manual，永不带 calibratedAt/probe（P2 诚实态钉）', () => {
    const p = buildManualProfile({ canonicalId: 'c1', deviceModel: 'SM-G9880', audioSource: 'voice-call', micFallback: true });
    expect(p).toEqual({
      version: 1,
      canonicalId: 'c1',
      audioSource: 'voice-call',
      micFallback: true,
      confidence: 'manual',
      deviceModel: 'SM-G9880',
    });
    expect('calibratedAt' in p).toBe(false);
    expect('probe' in p).toBe(false);
  });

  it('型号缺失/空白 ⇒ 字段不落（不拿别名冒充型号，normalize 侧同样按缺失处理）', () => {
    expect(buildManualProfile({ canonicalId: 'c1', deviceModel: null, audioSource: 'mic', micFallback: false })).not.toHaveProperty('deviceModel');
    expect(buildManualProfile({ canonicalId: 'c1', deviceModel: '   ', audioSource: 'mic', micFallback: false })).not.toHaveProperty('deviceModel');
    // 有型号则 trim 后落
    const p = buildManualProfile({ canonicalId: 'c1', deviceModel: ' SM-S916U ', audioSource: 'mic', micFallback: false });
    expect(p.deviceModel).toBe('SM-S916U');
  });

  it('建出的形状必过 P1 归一闸（读写同闸 ⇒ 展示层构造不得造出被拒形状）', async () => {
    const { normalizeDeviceProfile } = await import('../../src/callAudio/deviceProfile');
    const p = buildManualProfile({ canonicalId: 'c1', deviceModel: 'SM-G9880', audioSource: 'output', micFallback: true });
    expect(normalizeDeviceProfile(p)).toEqual(p);
  });
});

describe('deviceProfileDisplay · 常量集不漂移', () => {
  it('六阶段：数量=6、键唯一、顺序=派单定义、首尾固定', () => {
    expect(CALIBRATION_STAGES).toHaveLength(6);
    expect(CALIBRATION_STAGES.map((s) => s.key)).toEqual(['checklist', 'static', 'dryrun', 'call', 'score', 'save']);
    expect(CALIBRATION_STAGES.map((s) => s.title)).toEqual(['前置清单', '静态探针', '干跑探针', '真通话探针', '打分推荐', '确认保存']);
    expect(new Set(CALIBRATION_STAGES.map((s) => s.key)).size).toBe(6);
    // 阶段 1/2 自动推进（到点走），阶段 3/5 需要用户动作
    expect(CALIBRATION_STAGES.filter((s) => s.mode === 'auto').map((s) => s.key)).toEqual(['static', 'dryrun', 'score']);
  });

  it('前置清单=5 项、键唯一、标签非空', () => {
    expect(CALIBRATION_CHECKLIST).toHaveLength(5);
    expect(new Set(CALIBRATION_CHECKLIST.map((c) => c.key)).size).toBe(5);
    for (const c of CALIBRATION_CHECKLIST) expect(c.label.trim().length).toBeGreaterThan(0);
  });

  it('干跑/真通话探针源集非空、无重复、全部在白名单内（超集即红）', () => {
    for (const set of [DRYRUN_SOURCES, CALL_SOURCES]) {
      expect(set.length).toBeGreaterThan(0);
      expect(new Set(set).size).toBe(set.length);
      for (const s of set) {
        expect(AUDIO_SOURCES as readonly string[]).toContain(s);
      }
    }
    // 真通话顺序=设计文档 §3.1-C 串行序列
    expect([...CALL_SOURCES]).toEqual(['voice-call', 'voice-call-downlink', 'voice-call-uplink', 'voice-performance']);
    // 干跑：mic 在首位（先采声纹做 §3.4 归属比对基准）
    expect(DRYRUN_SOURCES[0]).toBe('mic');
  });

  it('SOURCE_LABELS 与 AUDIO_SOURCES 逐字同集（新增源不配标签即红）', () => {
    expect(Object.keys(SOURCE_LABELS).sort()).toEqual([...AUDIO_SOURCES].sort());
  });
});

describe('deviceProfileDisplay · types.d.ts 镜像漂移钉（readSrc 家族先例）', () => {
  const typesSrc = fs.readFileSync(path.resolve(__dirname, '../../src/types.d.ts'), 'utf8');
  const probeBlock = (() => {
    const i = typesSrc.indexOf('interface DeviceRecordingProfile');
    expect(i).toBeGreaterThan(-1);
    return typesSrc.slice(i, typesSrc.indexOf('\n}', i));
  })();

  it('ambient probe.recommended/score 与模块一致=可选（P1 决策 2；P2 起 store 直传模块类型编译）', () => {
    expect(probeBlock).toContain('recommended?: CallAudioDeviceSource');
    expect(probeBlock).toContain('score?: number');
    expect(probeBlock).not.toMatch(/recommended: CallAudioDeviceSource/);
    expect(probeBlock).not.toMatch(/\bscore: number/);
  });

  it('ambient CallAudioState.deviceProfiles 投影声明在场（getState 回显五层的渲染侧末端）', () => {
    expect(typesSrc).toMatch(/deviceProfiles: Record<string, DeviceRecordingProfile>/);
  });
});

describe('deviceProfileDisplay · 文案单源', () => {
  it('占位保存说明含「P3」「手动」与预填来源词，且不含「已校准」（诚实态禁词）', () => {
    const note = wizardPlaceholderNote('内置先验参考');
    expect(note).toContain('P3');
    expect(note).toContain('手动指定');
    expect(note).toContain('内置先验参考');
    expect(note).not.toContain('已校准');
  });

  it('预填来源词表驱动（与徽标词同源，不另造第三套）', () => {
    expect(prefillBasisLabel({ hasProfile: true, builtinHint: true, provenance: 'profile' })).toBe('本设备现有档案');
    expect(prefillBasisLabel({ hasProfile: false, builtinHint: true, provenance: 'global' })).toBe('内置先验参考');
    expect(prefillBasisLabel({ hasProfile: false, builtinHint: false, provenance: 'global' })).toBe('全局默认配置');
    expect(prefillBasisLabel({ hasProfile: false, builtinHint: false, provenance: 'default' })).toBe('内置缺省配置');
  });
});
