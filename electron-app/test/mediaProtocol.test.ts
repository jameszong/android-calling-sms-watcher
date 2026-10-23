/**
 * appmedia:// 协议化（2026-09-22）· 纯函数表驱动测试。
 *
 * 只钉零 IO 的两个内核：parseByteRange / parseMediaUrl（路由与 Range 的全部判定都在此，
 * handler 只剩「查库 → serveFile」的机械接线）。electron 用 vi.mock 顶掉（模式同
 * test/db/caseDomain.test.ts），零真实窗口/网络/文件。
 * 末组做「渲染层 mediaUrl → parseMediaUrl」回环钉：两侧形态漂移当场现形。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('electron', () => ({
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
  app: { getPath: () => '/tmp/unused-media-protocol' },
}));

/** 库与可播判定打桩：本组只关心「解析→响应」的 IO 行为，不碰真实 SQLite */
const lookup = vi.hoisted(() => ({
  recording: null as null | { id: number; master_path: string | null; status: string },
  attachment: null as null | { filepath: string | null; content_type: string | null },
}));

vi.mock('../src/db/connection', () => ({
  openDb: () => ({
    prepare: () => ({ get: () => lookup.attachment ?? undefined }),
    close: () => undefined,
  }),
}));
vi.mock('../src/db/callRecordingService', () => ({
  getCallRecording: () => lookup.recording,
}));
vi.mock('../src/callAudio/callAudioService', () => ({
  isPlayable: (row: { status?: string }) => row?.status === 'finalized',
}));

import {
  parseByteRange,
  parseMediaUrl,
  APP_MEDIA_SCHEME,
  handleAppMediaRequest,
  resetMediaCacheForTest,
} from '../src/mediaProtocol';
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

/* ==================== 任务 I：解析缓存 + ETag/Last-Modified + 异步 IO ==================== */

describe('mediaProtocol · 解析缓存与响应头（任务 I）', () => {
  let tmpDir: string;
  let mediaFile: string;

  beforeEach(() => {
    resetMediaCacheForTest();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'appmedia-test-'));
    mediaFile = path.join(tmpDir, 'a.wav');
    fs.writeFileSync(mediaFile, Buffer.alloc(100, 7));
    lookup.recording = { id: 1, master_path: mediaFile, status: 'finalized' };
    lookup.attachment = null;
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    lookup.recording = null;
    lookup.attachment = null;
  });

  it('200 全量：带 ETag / Last-Modified / Accept-Ranges / Content-Length', async () => {
    const res = await handleAppMediaRequest(recordingMediaUrl(1), null);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-length')).toBe('100');
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('last-modified')).toBeTruthy();
    // 弱校验：size-mtime 两要素
    expect(res.headers.get('etag')).toMatch(/^W\/"100-\d+"$/);
    await res.body?.cancel();
  });

  it('206 切片：Content-Range 与 Content-Length 按区间收口', async () => {
    const res = await handleAppMediaRequest(recordingMediaUrl(1), 'bytes=10-19');
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 10-19/100');
    expect(res.headers.get('content-length')).toBe('10');
    await res.body?.cancel();
  });

  it('416 越界：Content-Range 回 */total', async () => {
    const res = await handleAppMediaRequest(recordingMediaUrl(1), 'bytes=100-');
    expect(res.status).toBe(416);
    expect(res.headers.get('content-range')).toBe('bytes */100');
  });

  it('TTL 内命中缓存：同一 id 的成串 Range 请求只 stat 一次（拖动风暴）', async () => {
    const spy = vi.spyOn(fs.promises, 'stat');
    try {
      const r1 = await handleAppMediaRequest(recordingMediaUrl(1), 'bytes=0-9');
      const r2 = await handleAppMediaRequest(recordingMediaUrl(1), 'bytes=10-19');
      const r3 = await handleAppMediaRequest(recordingMediaUrl(1), null);
      expect([r1.status, r2.status, r3.status]).toEqual([206, 206, 200]);
      expect(spy).toHaveBeenCalledTimes(1);
      await r1.body?.cancel();
      await r2.body?.cancel();
      await r3.body?.cancel();
    } finally {
      spy.mockRestore();
    }
  });

  it('缓存按 kind:id 分键：recording 与 attachment 不串', async () => {
    const other = path.join(tmpDir, 'b.jpg');
    fs.writeFileSync(other, Buffer.alloc(50, 1));
    lookup.recording = { id: 7, master_path: mediaFile, status: 'finalized' };
    lookup.attachment = { filepath: other, content_type: 'image/jpeg' };
    const r = await handleAppMediaRequest(recordingMediaUrl(7), null);
    const a = await handleAppMediaRequest(attachmentMediaUrl(7), null);
    expect(r.headers.get('content-length')).toBe('100');
    expect(a.headers.get('content-type')).toBe('image/jpeg');
    expect(a.headers.get('content-length')).toBe('50');
    await r.body?.cancel();
    await a.body?.cancel();
  });

  it('失败结果不缓存：封存后立刻可播（不需要等 TTL）', async () => {
    // 第一次：未封存 ⇒ 404
    lookup.recording = { id: 1, master_path: mediaFile, status: 'capturing' };
    const r1 = await handleAppMediaRequest(recordingMediaUrl(1), null);
    expect(r1.status).toBe(404);
    // 状态变成可播（模拟刚封存）⇒ 同一 URL 立即 200，不被上一个 negative 结果挡住
    lookup.recording = { id: 1, master_path: mediaFile, status: 'finalized' };
    const r2 = await handleAppMediaRequest(recordingMediaUrl(1), null);
    expect(r2.status).toBe(200);
    await r2.body?.cancel();
  });

  it('文件被删除：下一次未命中直接 404（不返回过期条目）', async () => {
    const r1 = await handleAppMediaRequest(recordingMediaUrl(1), null);
    expect(r1.status).toBe(200);
    await r1.body?.cancel();
    fs.rmSync(mediaFile);
    resetMediaCacheForTest(); // 绕过 TTL，模拟条目过期
    const r2 = await handleAppMediaRequest(recordingMediaUrl(1), null);
    expect(r2.status).toBe(404);
    const body = (await r2.json()) as { error: string };
    expect(body.error).toContain('已移动或缺失');
  });
});
