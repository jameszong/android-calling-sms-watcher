/**
 * D-ASR：供应商→key 解析与写入守卫的纯函数表驱动测试（零 IO、零网络）。
 * 钉死的契约（2026-09-22 用户裁决）：
 *  - 二选一、无回退链：只配了另一家的 key 一律解析为空；
 *  - 生效态门禁：云端转写开着 ⇒ 合规确认 + 所选供应商那把 key；关闭态放行；
 *  - 文案含供应商与获取路径（doubao＝火山引擎控制台→豆包语音→API Key（UUID））。
 */
import { describe, it, expect } from 'vitest';
import {
  ASR_CONSENT_REQUIRED,
  asrKeyMissingMessage,
  evaluateAsrSettingsGate,
  looksLikeDoubaoKey,
  resolveAsrKey,
} from '../src/callAudio/asrProvider';
import { applySettingsDefaults } from '../src/db/callRecordingService';
import type { CallAudioSettings } from '../src/db/types';

const full = (over: Partial<CallAudioSettings>): CallAudioSettings =>
  applySettingsDefaults(over);

describe('resolveAsrKey：provider 决定唯一取键（无回退）', () => {
  it.each([
    ['mimo + 本家有 key', { asrProvider: 'mimo', asrApiKey: 'm-key', asrApiKeyDoubao: '' }, 'm-key'],
    ['mimo + 只有 doubao key → 空', { asrProvider: 'mimo', asrApiKey: '', asrApiKeyDoubao: 'd-key' }, ''],
    ['doubao + 本家有 key', { asrProvider: 'doubao', asrApiKey: '', asrApiKeyDoubao: 'd-key' }, 'd-key'],
    ['doubao + 只有 mimo key → 空', { asrProvider: 'doubao', asrApiKey: 'm-key', asrApiKeyDoubao: '' }, ''],
    ['doubao + 两把都有 → 只取 doubao', { asrProvider: 'doubao', asrApiKey: 'm-key', asrApiKeyDoubao: 'd-key' }, 'd-key'],
    ['trim 生效（空白不算配置）', { asrProvider: 'mimo', asrApiKey: '  ' }, ''],
    ['undefined key 字段不抛', { asrProvider: 'doubao' }, ''],
  ] as Array<[string, Partial<CallAudioSettings>, string]>)('%s → %j', (_n, s, want) => {
    expect(resolveAsrKey(s as Pick<CallAudioSettings, 'asrProvider' | 'asrApiKey' | 'asrApiKeyDoubao'>)).toBe(want);
  });
});

describe('looksLikeDoubaoKey：豆包 key 形状嗅探（修复轮 Tom D1，中性样本非真 key）', () => {
  it.each([
    ['实取证形状：36 位小写 hex UUID 8-4-4-4-12', 'deadbe00-1111-2222-3333-444455556666', true],
    ['带外围空白仍命中（trim 后判定）', '  cafebabe-0000-1111-2222-333344445555\n', true],
    ['MiMo 常态 key（tp- 前缀长串）→ false', 'tp-c8my0kq7v2xxyzabcdef0123456789', false],
    ['方舟常态 key（sk- 前缀）→ false', 'sk-abcdef0123456789abcdef0123456789', false],
    ['大写 hex（判定收窄，宁可漏判不误迁）→ false', 'DEADBEEF-1111-2222-3333-444455556666', false],
    ['无连字符 32 位 hex → false', 'deadbeef000011112222333344445555', false],
    ['分段错（含非 hex 字符 g）→ false', 'deadbeeg-1111-2222-3333-444455556666', false],
    ['空/null/undefined → false', '', false],
  ] as Array<[string, string, boolean]>)('%s → %j', (_n, v, want) => {
    expect(looksLikeDoubaoKey(v)).toBe(want);
  });
  it('null/undefined 入参不抛', () => {
    expect(looksLikeDoubaoKey(null)).toBe(false);
    expect(looksLikeDoubaoKey(undefined)).toBe(false);
  });
});

describe('asrKeyMissingMessage：文案含供应商与获取路径', () => {
  it('doubao 文案指向 火山引擎控制台 → 豆包语音 → API Key（UUID 格式）', () => {
    const msg = asrKeyMissingMessage('doubao');
    expect(msg).toContain('豆包');
    expect(msg).toContain('火山引擎控制台 → 豆包语音 → API Key（UUID 格式）');
    expect(msg).toContain('不通用');
  });
  it('mimo 文案指向 MiMo，且不引导去填方舟 key', () => {
    const msg = asrKeyMissingMessage('mimo');
    expect(msg).toContain('MiMo');
    expect(msg).toContain('不通用');
  });
});

describe('evaluateAsrSettingsGate：生效态写入守卫（裁决 3）', () => {
  const enabled = { asrEnabled: true, asrConsentAt: '2026-09-22 10:00:00' };
  it.each([
    ['关闭态：什么都没配也放行（不发送任何东西）', { asrEnabled: false }, true],
    ['开启 + mimo 本家 key → 放行', { ...enabled, asrProvider: 'mimo', asrApiKey: 'k' }, true],
    ['开启 + doubao 本家 key → 放行', { ...enabled, asrProvider: 'doubao', asrApiKeyDoubao: 'k' }, true],
    ['开启 + doubao 但只有 mimo key → 拒', { ...enabled, asrProvider: 'doubao', asrApiKey: 'k' }, false],
    ['开启 + mimo 但只有 doubao key → 拒', { ...enabled, asrProvider: 'mimo', asrApiKeyDoubao: 'k' }, false],
    ['开启 + 无 key → 拒', { ...enabled }, false],
    ['开启 + 缺合规确认 → 拒（即使 key 齐）', { asrEnabled: true, asrProvider: 'mimo', asrApiKey: 'k' }, false],
  ] as Array<[string, Partial<CallAudioSettings>, boolean]>)('%s → ok=%s', (_n, s, wantOk) => {
    const r = evaluateAsrSettingsGate(full(s));
    expect(r.ok).toBe(wantOk);
    if (!wantOk) expect(r.error).toBeTruthy();
    else expect(r.error).toBeNull();
  });
  it('拒因分两级：先合规确认、后 key（key 文案按供应商取）', () => {
    const noConsent = evaluateAsrSettingsGate(full({ asrEnabled: true, asrProvider: 'doubao' }));
    expect(noConsent.error).toBe(ASR_CONSENT_REQUIRED);
    const noKey = evaluateAsrSettingsGate(full({ asrEnabled: true, asrConsentAt: 't', asrProvider: 'doubao' }));
    expect(noKey.error).toBe(asrKeyMissingMessage('doubao'));
  });
});
