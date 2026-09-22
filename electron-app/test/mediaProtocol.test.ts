/**
 * appmedia:// 协议化（2026-09-22）· 纯函数表驱动测试。
 *
 * 只钉零 IO 的两个内核：parseByteRange / parseMediaUrl（路由与 Range 的全部判定都在此，
 * handler 只剩「查库 → serveFile」的机械接线）。electron 用 vi.mock 顶掉（模式同
 * test/db/caseDomain.test.ts），零真实窗口/网络/文件。
 * 末组做「渲染层 mediaUrl → parseMediaUrl」回环钉：两侧形态漂移当场现形。
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('electron', () => ({
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
  app: { getPath: () => '/tmp/unused-media-protocol' },
}));

import { parseByteRange, parseMediaUrl, APP_MEDIA_SCHEME } from '../src/mediaProtocol';
import { recordingMediaUrl, attachmentMediaUrl } from '../src/rendererUtil/mediaUrl';

describe('mediaProtocol · parseByteRange', () => {
  it('合法两形态：bytes=start-end / bytes=start-', () => {
    const cases: Array<[string, { start: number; end: number | null } | null]> = [
      ['bytes=0-99', { start: 0, end: 99 }],
      ['bytes=100-', { start: 100, end: null }],
      ['bytes=0-0', { start: 0, end: 0 }],
      ['  bytes=7-7  ', { start: 7, end: 7 }], // 首尾空白容忍（fetch 规范值无空白，防御性）
    ];
    for (const [input, expected] of cases) {
      expect(parseByteRange(input), input).toEqual(expected);
    }
  });

  it('非法一律 null（负数/起点大于终点/非数字/后缀式/多区间/空/垃圾串/大小写）', () => {
    const bad: Array<string | null | undefined> = [
      '',
      '   ',
      'bytes=',
      'bytes=-',
      'bytes=-100', // 后缀式：媒体拖动用不到，按不支持钉死
      'bytes=abc-def',
      'bytes=10-5', // start > end
      'bytes=-1-2',
      'bytes=0-99,200-299', // 多区间
      'bytes=0-99;',
      'bytes=0- 99',
      'BYTES=0-99', // 大小写敏感的垃圾串也拒（Chromium 恒发小写）
      'range: bytes=0-99',
      'bytes=+1-2',
      null,
      undefined,
    ];
    for (const input of bad) {
      expect(parseByteRange(input), String(input)).toBeNull();
    }
  });

  it('超大数字不溢出成 float（Number.isSafeInteger 门禁）', () => {
    expect(parseByteRange(`bytes=0-${'9'.repeat(40)}`)).toBeNull();
  });
});

describe('mediaProtocol · parseMediaUrl', () => {
  it('两条正路由：recording / attachment，id 必须是唯一一段纯数字', () => {
    expect(parseMediaUrl('appmedia://recording/12')).toEqual({ kind: 'recording', id: 12 });
    expect(parseMediaUrl('appmedia://attachment/7')).toEqual({ kind: 'attachment', id: 7 });
    // id=0 是整数：放行给 DB 层（查无 → 404），不在 URL 解析层做业务判负
    expect(parseMediaUrl('appmedia://recording/0')).toEqual({ kind: 'recording', id: 0 });
  });

  it('非整数 id / 未知 host / 空 path / 多路径段 / 其它 scheme → null', () => {
    const bad = [
      'appmedia://recording/abc',
      'appmedia://recording/1.5',
      'appmedia://recording/-1',
      'appmedia://recording/',
      'appmedia://recording',
      'appmedia://recording/12/33', // 带路径段 = 试图递路径，一律拒
      'appmedia://recording/%2e%2e/x',
      'appmedia://unknown/1',
      'appmedia:///1',
      'http://localhost:5173/appmedia/recording/1',
      'file:///D:/a.wav',
      'appmedia:recording/12', // 无 host 形态（standard:true 下不会长成这样）
      '',
      'not a url',
    ];
    for (const input of bad) {
      expect(parseMediaUrl(input), input).toBeNull();
    }
  });

  it('scheme 常量与解析前缀交叉一致（改名只能改一处）', () => {
    expect(parseMediaUrl(`${APP_MEDIA_SCHEME}://recording/1`)).not.toBeNull();
    expect(APP_MEDIA_SCHEME).toBe('appmedia');
  });
});

describe('mediaProtocol · 渲染层 URL 回环（mediaUrl.ts → parseMediaUrl）', () => {
  it('mediaUrl 产出的形态必被协议端解析回同值', () => {
    for (const id of [1, 42, 999999]) {
      expect(parseMediaUrl(recordingMediaUrl(id))).toEqual({ kind: 'recording', id });
      expect(parseMediaUrl(attachmentMediaUrl(id))).toEqual({ kind: 'attachment', id });
    }
  });
});
