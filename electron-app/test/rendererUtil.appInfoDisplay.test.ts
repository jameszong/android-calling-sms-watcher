/**
 * appInfoDisplay —— 设置页底部「内部版本」行文案唯一出口（2026-11-19 任务书 §1）。
 * 表驱动钉死三态：
 *  ① 未读（null）→「内部版本：读取中…」；
 *  ② 失败信封 →「内部版本：读取失败（<error>）」，error 缺失兜底；
 *  ③ 成功信封 →「内部版本：v<version> · Electron <electron> · <platform>-<arch>」，
 *     字段缺失如实省略（不拼 null/undefined/空串段、不留悬挂分隔符）；
 *  ④ 非信封形态（旧桥裸 info 对象）→ 按成功处理（type guard 不谎报失败）。
 */
import { describe, it, expect } from 'vitest';
import { formatAppVersionLine } from '../src/rendererUtil/appInfoDisplay';
import type { AppInfo, AppInfoEnvelope } from '../src/appInfo';

const FULL: AppInfo = {
  version: '1.0.0',
  electron: '42.4.1',
  chrome: '142.0.0',
  node: '22.0.0',
  platform: 'win32',
  arch: 'x64',
  isPackaged: true,
};

describe('formatAppVersionLine（内部版本行单源）', () => {
  it('未读（null）→「内部版本：读取中…」', () => {
    expect(formatAppVersionLine(null)).toBe('内部版本：读取中…');
  });

  it('未读（undefined 等价态）→「内部版本：读取中…」', () => {
    expect(formatAppVersionLine(undefined)).toBe('内部版本：读取中…');
  });

  it('失败信封 →「内部版本：读取失败（<error>）」', () => {
    const env: AppInfoEnvelope = { ok: false, error: 'IPC 通道未注册' };
    expect(formatAppVersionLine(env)).toBe('内部版本：读取失败（IPC 通道未注册）');
  });

  it('失败信封 error 缺失 → 兜底文案，不拼 undefined', () => {
    const env = { ok: false } as AppInfoEnvelope;
    expect(formatAppVersionLine(env)).toBe('内部版本：读取失败（未知错误）');
    expect(formatAppVersionLine(env)).not.toContain('undefined');
  });

  it('成功信封全字段 →「内部版本：v1.0.0 · Electron 42.4.1 · win32-x64」', () => {
    const env: AppInfoEnvelope = { ok: true, info: FULL };
    expect(formatAppVersionLine(env)).toBe('内部版本：v1.0.0 · Electron 42.4.1 · win32-x64');
  });

  it('缺字段如实省略：无 electron 段则不拼（不现 null/undefined）', () => {
    const env: AppInfoEnvelope = { ok: true, info: { ...FULL, electron: undefined as unknown as string } };
    const line = formatAppVersionLine(env);
    expect(line).toBe('内部版本：v1.0.0 · win32-x64');
    expect(line).not.toMatch(/null|undefined/);
  });

  it('缺 platform/arch：platform-arch 段整体省略（不留半截「-」）', () => {
    const env: AppInfoEnvelope = { ok: true, info: { ...FULL, platform: '', arch: '' } };
    expect(formatAppVersionLine(env)).toBe('内部版本：v1.0.0 · Electron 42.4.1');
  });

  it('仅 version 有值 → 单行「内部版本：v1.0.0」无悬挂分隔符', () => {
    const env: AppInfoEnvelope = {
      ok: true,
      info: {
        version: '1.0.0',
        electron: '',
        chrome: '',
        node: '',
        platform: '',
        arch: '',
        isPackaged: false,
      },
    };
    const line = formatAppVersionLine(env);
    expect(line).toBe('内部版本：v1.0.0');
    expect(line).not.toContain('·');
  });

  it('全空 info → 仍输出前缀行（不拼空段、不现 undefined/null）', () => {
    const env: AppInfoEnvelope = {
      ok: true,
      info: { version: '', electron: '', chrome: '', node: '', platform: '', arch: '', isPackaged: false },
    };
    const line = formatAppVersionLine(env);
    expect(line).toBe('内部版本：');
    expect(line).not.toMatch(/null|undefined|·/);
  });

  it('裸 info 对象（无 ok 键，旧桥形态）→ 按成功处理不谎报失败', () => {
    const line = formatAppVersionLine(FULL as unknown as AppInfoEnvelope);
    expect(line).toBe('内部版本：v1.0.0 · Electron 42.4.1 · win32-x64');
  });
});
