/**
 * rendererUtil/mediaUrl（appmedia URL 形态唯一出口）· 逐字钉测试。
 *
 * 旧 rendererUtil/fileUrl（file:// 拼接）已随协议化删净；形态若漂移，
 * 主进程 parseMediaUrl 回环由 test/mediaProtocol.test.ts 交叉钉，这里只钉字面量。
 */
import { describe, it, expect } from 'vitest';
import { recordingMediaUrl, attachmentMediaUrl } from '../src/rendererUtil/mediaUrl';

describe('rendererUtil/mediaUrl · URL 形态逐字钉', () => {
  it('recordingMediaUrl(id) = appmedia://recording/<id>', () => {
    expect(recordingMediaUrl(1)).toBe('appmedia://recording/1');
    expect(recordingMediaUrl(42)).toBe('appmedia://recording/42');
    expect(recordingMediaUrl(999999)).toBe('appmedia://recording/999999');
  });

  it('attachmentMediaUrl(id) = appmedia://attachment/<id>', () => {
    expect(attachmentMediaUrl(1)).toBe('appmedia://attachment/1');
    expect(attachmentMediaUrl(42)).toBe('appmedia://attachment/42');
    expect(attachmentMediaUrl(999999)).toBe('appmedia://attachment/999999');
  });

  it('产物只携带整数 id：host 之后仅一段纯数字 path，无查询串（契约面）', () => {
    const r = new URL(recordingMediaUrl(7));
    expect(r.hostname).toBe('recording');
    expect(r.pathname).toBe('/7');
    expect(r.search).toBe('');
    const a = new URL(attachmentMediaUrl(7));
    expect(a.hostname).toBe('attachment');
    expect(a.pathname).toBe('/7');
    expect(a.search).toBe('');
  });
});
