/**
 * P1 设备自适应 · deviceProfile 纯函数层表驱动测试 + 接线守卫。
 *
 * 守的三条线：
 *  1. **零回归钉**：resolveCaptureConfig(cfg, null) ≡ 现行全局读法
 *     （source 缺省 voice-call、MIC 伴生 = uplinkMode 收敛值、主路 mic 不另开第二路）；
 *  2. **脏值收敛**：normalizeDeviceProfile 对未知版本/坏形状一律 null（fail-safe 回落全局），
 *     读写两侧共用同一道闸（判定零分叉）；
 *  3. **先验不越权**：BUILTIN_PROFILES 行是展示形状（自检通过归一闸），confidence 恒 builtin，
 *     匹配只认 deviceModel——表里的 canonicalId 是占位标识，绝不参与采集决策。
 *
 * 接线守卫段（readSrc 家族 = summaryRefineWiring.test.ts 先例）：
 *  单测够不到的五层链两端（main.js 注册 / preload 桥 / types.d.ts 声明 / bootstrap 端口与投影）
 *  靠字符串黏合，漂移即静默失效——本段把通道串/桥名/字段名钉成断言，并钉白名单零第二拷贝。
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  AUDIO_SOURCES,
  BUILTIN_PROFILES,
  isAudioSource,
  matchBuiltinProfile,
  normalizeDeviceProfile,
  resolveCaptureConfig,
  type AudioSource,
  type DeviceRecordingProfile,
  type GlobalCaptureConfig,
} from '../../src/callAudio/deviceProfile';
import { AUDIO_SOURCES as RUNNER_SOURCES, isAudioSource as runnerIsAudioSource } from '../../src/callAudio/scrcpyRunner';

const ROOT = path.resolve(__dirname, '..', '..');
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** 归一后的合法档案样本（与 normalize 输出同形） */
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

/** 全局入参造形：KV 里 source 是串（可能带脏值），现行读法原样穿透——测试面用显式收敛转换，不留 as any */
function globalCfg(audioSource: string, micFallback: boolean): GlobalCaptureConfig {
  return { audioSource: audioSource as AudioSource, micFallback };
}

/* ============================ resolveCaptureConfig ============================ */

describe('resolveCaptureConfig · profile 优先，全局兜底（零回归钉）', () => {
  it.each([
    // —— profile 在场：全局两个字段全被无视
    ['档案换源', globalCfg('voice-call', true), prof({ audioSource: 'mic' }), { source: 'mic', micFallback: false, provenance: 'profile' }],
    ['档案开伴生（全局 off）', globalCfg('voice-call', false), prof({ audioSource: 'voice-call-downlink', micFallback: true }), { source: 'voice-call-downlink', micFallback: true, provenance: 'profile' }],
    ['档案关伴生（全局开）', globalCfg('voice-call', true), prof({ audioSource: 'voice-call', micFallback: false }), { source: 'voice-call', micFallback: false, provenance: 'profile' }],
    // —— 无 profile：逐字节 = 现行读法
    ['无档案·正常全局', globalCfg('voice-call', true), null, { source: 'voice-call', micFallback: true, provenance: 'global' }],
    ['无档案·空全局落默认', globalCfg('', false), null, { source: 'voice-call', micFallback: false, provenance: 'default' }],
    ['无档案·脏串穿透（闸在 scrcpyRunner，不在这里加第二道）', globalCfg('garbage', false), null, { source: 'garbage' as AudioSource, micFallback: false, provenance: 'global' }],
    ['无档案·空脏串落默认', globalCfg('   ', true), null, { source: '   ' as AudioSource, micFallback: true, provenance: 'global' }],
  ] as const)('%s', (_n, g, p, want) => {
    expect(resolveCaptureConfig(g, p)).toEqual(want);
  });

  it('守卫折叠（主路 mic ⇒ 绝不另开 mic 第二路）：两分支都过闸', () => {
    expect(resolveCaptureConfig(globalCfg('mic', true), null).micFallback).toBe(false);
    expect(resolveCaptureConfig(globalCfg('voice-call', true), prof({ audioSource: 'mic', micFallback: true })).micFallback).toBe(false);
    expect(resolveCaptureConfig(globalCfg('mic', false), null).source).toBe('mic');
  });

  it('零回归公式钉：对全部白名单源×伴生开关，resolve(…, null) 与「现行读法」逐点相等', () => {
    // 现行读法（改前三处消费点的合取式）：
    //   source = cfg.source || 'voice-call'
    //   mic路  = uplinkMode==='mic-fallback' && source !== 'mic'
    const current = (g: GlobalCaptureConfig) => ({
      source: g.audioSource || 'voice-call',
      micStarts: !!g.micFallback && (g.audioSource || 'voice-call') !== 'mic',
    });
    const dirtyStrings = [...AUDIO_SOURCES, 'playback2', '', '  ', 'VOICE-CALL', 'mic-voice-communication'];
    for (const s of dirtyStrings) {
      for (const mic of [true, false]) {
        const g = globalCfg(s, mic);
        const r = resolveCaptureConfig(g, null);
        const c = current(g);
        expect(r.source).toBe(c.source);
        expect(r.micFallback).toBe(c.micStarts);
      }
    }
  });
});

/* ============================ normalizeDeviceProfile ============================ */

describe('normalizeDeviceProfile · 脏值收敛（未知版本绝不按旧语义猜读）', () => {
  it.each([
    ['合法最小形', prof(), prof()],
    ['合法全形（含 probe/型号/时间）', prof({
      deviceModel: 'SM-S916U',
      calibratedAt: '2026-10-10T21:00:00',
      probe: {
        perSource: [{ source: 'voice-call', verdict: 'duplicated', coverage: 'call-mixed', voicedSec: 18.4 }],
        recommended: 'voice-call',
        score: 70,
      },
    }), prof({
      deviceModel: 'SM-S916U',
      calibratedAt: '2026-10-10T21:00:00',
      probe: {
        perSource: [{ source: 'voice-call', verdict: 'duplicated', coverage: 'call-mixed', voicedSec: 18.4 }],
        recommended: 'voice-call',
        score: 70,
      },
    })],
    ['playback 在白名单内（scrcpy 7 值单一出处，不许悄悄收窄成 6）', { version: 1, canonicalId: 'c', audioSource: 'playback', confidence: 'manual' }, prof({ canonicalId: 'c', audioSource: 'playback', confidence: 'manual' })],
    ['micFallback 只认真布尔 true', { version: 1, canonicalId: 'c', audioSource: 'voice-call', confidence: 'manual', micFallback: 'true' }, prof({ canonicalId: 'c', confidence: 'manual' })],
    ['deviceModel/calibratedAt 非串 → 剥掉', { version: 1, canonicalId: 'c', audioSource: 'voice-call', confidence: 'manual', deviceModel: 42, calibratedAt: {} }, prof({ canonicalId: 'c', confidence: 'manual' })],
    ['deviceModel/calibratedAt 空串 → 剥掉（空串不冒充「有值」）', { version: 1, canonicalId: 'c', audioSource: 'voice-call', confidence: 'manual', deviceModel: '', calibratedAt: '' }, prof({ canonicalId: 'c', confidence: 'manual' })],
    ['未知字段剥离（输出键集恒等于归一形状）', { version: 1, canonicalId: 'c', audioSource: 'voice-call', confidence: 'manual', channelAssign: { self: 0 }, foo: 1 }, prof({ canonicalId: 'c', confidence: 'manual' })],
    ['probe 脏（perSource 非数组）→ 只丢 probe，档案存活', { version: 1, canonicalId: 'c', audioSource: 'voice-call', confidence: 'calibrated', probe: { perSource: 'x' } }, prof({ canonicalId: 'c' })],
    ['probe 脏（元素源不在白名单）→ 整份 probe 丢（证据链不部分伪造）', { version: 1, canonicalId: 'c', audioSource: 'voice-call', confidence: 'calibrated', probe: { perSource: [{ source: 'mic-unprocessed', verdict: 'v', coverage: 'c', voicedSec: 1 }], recommended: 'voice-call', score: 1 } }, prof({ canonicalId: 'c' })],
    ['probe 脏（score=NaN）→ 丢 probe', { version: 1, canonicalId: 'c', audioSource: 'voice-call', confidence: 'calibrated', probe: { perSource: [], recommended: 'voice-call', score: Number.NaN } }, prof({ canonicalId: 'c' })],
    ['probe 脏（recommended 不合法）→ 丢 probe', { version: 1, canonicalId: 'c', audioSource: 'voice-call', confidence: 'calibrated', probe: { perSource: [], recommended: 'aux', score: 3 } }, prof({ canonicalId: 'c' })],
    ['probe 富形状透传（设计文档 §4.1 的 outcome/peak/selfF0Hz/halVoiceCallInput/scrcpyVersion 无裁于 P1 ⇒ 原样保留；recommended/score 缺席不强迫）', {
      version: 1, canonicalId: 'c', audioSource: 'voice-call', confidence: 'calibrated',
      probe: {
        perSource: [{ source: 'voice-call', verdict: 'duplicated', coverage: 'peer-only', voicedSec: 18.4, outcome: 'voiced', peak: 0.62, separation: 0.0 }],
        selfF0Hz: 118.5, halVoiceCallInput: true, scrcpyVersion: 'v4.1',
      },
    }, prof({
      canonicalId: 'c',
      probe: {
        perSource: [{ source: 'voice-call', verdict: 'duplicated', coverage: 'peer-only', voicedSec: 18.4, outcome: 'voiced', peak: 0.62, separation: 0.0 }],
        selfF0Hz: 118.5, halVoiceCallInput: true, scrcpyVersion: 'v4.1',
      },
    })],
  ])('%s', (_n, raw, want) => {
    expect(normalizeDeviceProfile(raw)).toEqual(want);
  });

  it.each([
    ['null', null],
    ['字符串', 'voice-call'],
    ['数组', []],
    ['undefined', undefined],
    ['version=2（未来格式）', { version: 2, canonicalId: 'c', audioSource: 'voice-call', confidence: 'manual' }],
    ['version 缺失', { canonicalId: 'c', audioSource: 'voice-call', confidence: 'manual' }],
    ['version 是串 "1"', { version: '1', canonicalId: 'c', audioSource: 'voice-call', confidence: 'manual' }],
    ['canonicalId 缺失', { version: 1, audioSource: 'voice-call', confidence: 'manual' }],
    ['canonicalId 空串', { version: 1, canonicalId: '', audioSource: 'voice-call', confidence: 'manual' }],
    ['audioSource 缺失', { version: 1, canonicalId: 'c', confidence: 'manual' }],
    ['audioSource 不在白名单（疑点⑤：mic-* 变体本期未入）', { version: 1, canonicalId: 'c', audioSource: 'mic-voice-communication', confidence: 'manual' }],
    ['confidence 旧名 known-good（疑点④改名前的形态）', { version: 1, canonicalId: 'c', audioSource: 'voice-call', confidence: 'known-good' }],
    ['confidence 缺失', { version: 1, canonicalId: 'c', audioSource: 'voice-call' }],
  ])('%s → null（回落全局）', (_n, raw) => {
    expect(normalizeDeviceProfile(raw)).toBeNull();
  });

  it('归一幂等 + JSON 往返同形（KV 存取的形状承诺）', () => {
    const full = prof({
      deviceModel: 'SM-G9880',
      calibratedAt: '2026-10-11',
      probe: {
        perSource: [
          { source: 'voice-call', verdict: 'separable-speakers', coverage: 'stereo-self-peer', voicedSec: 21.7 },
          { source: 'mic', verdict: 'self-only', coverage: 'self-only', voicedSec: 19.9 },
        ],
        recommended: 'voice-call',
        score: 100,
      },
    });
    const once = normalizeDeviceProfile(JSON.parse(JSON.stringify(full)));
    expect(once).toEqual(full);
    expect(normalizeDeviceProfile(once)).toEqual(full);
  });

  it('confidence 四态全收（builtin/calibrated/observed/manual 都是合法形状）', () => {
    for (const c of ['builtin', 'calibrated', 'observed', 'manual'] as const) {
      expect(normalizeDeviceProfile(prof({ confidence: c }))?.confidence).toBe(c);
    }
  });
});

/* ============================ 白名单单一出处 ============================ */

describe('采集源白名单（单一出处，禁止第二拷贝）', () => {
  it('scrcpyRunner re-export 与 deviceProfile 定义是**同一个引用**（不是两份拷贝）', () => {
    expect(RUNNER_SOURCES).toBe(AUDIO_SOURCES);
    expect(runnerIsAudioSource).toBe(isAudioSource);
  });
  it('AUDIO_SOURCES 全项过 isAudioSource；表外值（含 mic-* 变体/大小写）全拒', () => {
    for (const s of AUDIO_SOURCES) expect(isAudioSource(s)).toBe(true);
    for (const bad of ['mic-unprocessed', 'mic-camcorder', 'VOICE-CALL', 'voice_call', '', 'playback ']) {
      expect(isAudioSource(bad)).toBe(false);
    }
  });
});

/* ============================ 内置先验表 ============================ */

describe('BUILTIN_PROFILES · 先验只给提示，不给采集', () => {
  it('每行过归一闸（展示形状合法）且 confidence 恒 builtin（先验不得冒充校准/手动）', () => {
    for (const p of BUILTIN_PROFILES) {
      expect(normalizeDeviceProfile(p)).toEqual(p);
      expect(p.confidence).toBe('builtin');
      expect(p.probe).toBeUndefined();     // 先验无探针证据：不伪造 calibratedAt/probe
      expect(p.calibratedAt).toBeUndefined();
    }
  });
});

describe('matchBuiltinProfile · 只认 deviceModel（canonicalId 字段是表内占位标识）', () => {
  it.each([
    ['SM-G9880 精确命中', 'SM-G9880', 'SM-G9880'],
    ['小写命中（大小写不敏感）', 'sm-g9880', 'SM-G9880'],
    ['带前后缀的 getprop 原串命中（包含匹配）', 'Galaxy SM-G9880/CHC', 'SM-G9880'],
    ['S23 Ultra 命中第二行', 'SM-S916U', 'SM-S916U'],
  ])('%s', (_n, input, wantModel) => {
    const hit = matchBuiltinProfile(input);
    expect(hit?.deviceModel).toBe(wantModel);
    expect(hit?.confidence).toBe('builtin');
  });

  it('SM-S918U（S24 Ultra，无实证）不命中——宁缺毋滥：^SM-S91 族正则是设计稿措辞，落库只写实证型号', () => {
    expect(matchBuiltinProfile('SM-S918U')).toBeNull();
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['空串', ''],
    ['未知机型', 'Pixel 9'],
    ['华为', 'JER-AN10'],
  ])('%s → null（UI 显示「未知机型，建议校准」）', (_n, input) => {
    expect(matchBuiltinProfile(input)).toBeNull();
  });
});

/* ============================ 接线守卫（五层对表，readSrc 家族） ============================ */

const MAIN = read('src/main.js');
const PRELOAD = read('src/preload.js');
const TYPES = read('src/types.d.ts');
const BOOTSTRAP = read('src/callAudio/bootstrap.ts');
const SERVICE = read('src/callAudio/callAudioService.ts');

describe('P1 接线守卫 · IPC 五层（main.js 注册 ↔ preload 桥 ↔ types.d.ts 声明 ↔ KV/投影/端口）', () => {
  it.each([
    ['callAudio:getDeviceProfile', 'callAudioGetDeviceProfile'],
    ['callAudio:setDeviceProfile', 'callAudioSetDeviceProfile'],
    ['callAudio:listDeviceProfiles', 'callAudioListDeviceProfiles'],
  ])('main.js 注册 %s 且注册点转发接线层薄封装 %s（信封零逻辑；单行注册点，取行即体）', (channel, wrapper) => {
    expect(MAIN).toContain(`ipcMain.handle('${channel}'`);
    // 取该 handle 所在**一行**（这三个注册点是一行式，同 callAudio:getState 纪律）；不做多行切片以免 EOL 敏感
    const line = MAIN.split(/\r?\n/).find((l) => l.includes(`ipcMain.handle('${channel}'`)) ?? '';
    expect(line).toContain(`${wrapper}(`);
  });

  it('preload 三桥与 main.js 通道串逐一对表（get 桥包 {canonicalId}，同 dispatch 契约）', () => {
    expect(PRELOAD).toMatch(/callAudioGetDeviceProfile:\s*\(canonicalId\)\s*=>\s*ipcRenderer\.invoke\('callAudio:getDeviceProfile',\s*\{ canonicalId \}\)/);
    expect(PRELOAD).toMatch(/callAudioSetDeviceProfile:\s*\(profile\)\s*=>\s*ipcRenderer\.invoke\('callAudio:setDeviceProfile',\s*profile\)/);
    expect(PRELOAD).toMatch(/callAudioListDeviceProfiles:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('callAudio:listDeviceProfiles'\)/);
  });

  it('types.d.ts 声明三方法与信封形状（ok/error/profile·profiles 与 bootstrap 返回对齐）', () => {
    expect(TYPES).toMatch(/callAudioGetDeviceProfile:\s*\(canonicalId:\s*string\)\s*=>\s*Promise<\{\s*ok:\s*boolean;\s*error:\s*string\s*\|\s*null;\s*profile:\s*DeviceRecordingProfile\s*\|\s*null\s*\}>/);
    expect(TYPES).toMatch(/callAudioSetDeviceProfile:\s*\(profile:\s*DeviceRecordingProfile\)\s*=>\s*Promise<\{\s*ok:\s*boolean;\s*error:\s*string\s*\|\s*null;\s*profile:\s*DeviceRecordingProfile\s*\|\s*null\s*\}>/);
    expect(TYPES).toMatch(/callAudioListDeviceProfiles:\s*\(\)\s*=>\s*Promise<\{\s*ok:\s*boolean;\s*error:\s*string\s*\|\s*null;\s*profiles:\s*DeviceRecordingProfile\[\]\s*\}>/);
  });

  it('CallAudioState.deviceProfiles 声明存在（getState 投影契约）', () => {
    expect(TYPES).toMatch(/deviceProfiles:\s*Record<string,\s*DeviceRecordingProfile>/);
  });

  it('types.d.ts 的源白名单镜像与 AUDIO_SOURCES 逐字同集（漂移守卫：d.ts 不能多值/少值/改值）', () => {
    const m = TYPES.match(/type CallAudioDeviceSource =([\s\S]*?);/);
    expect(m, 'types.d.ts 缺 CallAudioDeviceSource 联合类型').toBeTruthy();
    const declared = (m![1].match(/'[^']+'/g) ?? []).map((s) => s.replaceAll("'", '')).sort();
    expect(declared).toEqual([...AUDIO_SOURCES].sort());
  });

  it('bootstrap：serial→canonicalId→档案端口 + getState 投影 + 写侧过归一闸（三处接线齐全）', () => {
    expect(BOOTSTRAP).toContain('readDeviceProfileOverride(serial: string): DeviceRecordingProfile | null');
    expect(BOOTSTRAP).toContain('const hit = getCanonicalByTransport(serial);\n      return hit ? readDeviceProfile(hit.canonicalId) : null;');
    expect(BOOTSTRAP).toContain('deviceProfiles: readDeviceProfileMap()');
    expect(BOOTSTRAP).toMatch(/callAudioSetDeviceProfile\(input: unknown\)[\s\S]*?normalizeDeviceProfile\(input\)/);
  });

  it('服务消费点已接线（arm/testCapture 吃 resolveCapture；决策本体不在服务里重写）', () => {
    expect(SERVICE).toContain("import { resolveCaptureConfig, type AudioSource, type DeviceRecordingProfile, type ResolvedCaptureConfig } from './deviceProfile'");
    expect(SERVICE).toContain('const cap = this.resolveCapture(serial, cfg);');
    expect(SERVICE).toContain("const source = args.source || this.resolveCapture(args.serial, cfg).source;");
    // 单一出处：服务内不得再手拼「档案 ?? 全局」的比较式（判定全在纯函数）
    expect(SERVICE).not.toContain('profile?.audioSource ??');
  });

  it('KV 专用读写不进通用白名单（⑩-0A R1 纪律守卫：profile 键绝不被 readCallAudioSettings 吞）', () => {
    const CRS = read('src/db/callRecordingService.ts');
    // SETTINGS_*_KEYS 三张名单里不得出现 profile（键名后缀形态在通用读中必被丢弃）
    const lists = CRS.match(/const SETTINGS_(?:BOOL|NUM|STR)_KEYS = \[[\s\S]*?\] as const;/g) ?? [];
    expect(lists.length).toBe(3);
    for (const l of lists) expect(l).not.toContain('profile');
    // 键形态钉死
    expect(CRS).toContain("return `${SETTINGS_PREFIX}profile.${canonicalId}`;");
  });
});
