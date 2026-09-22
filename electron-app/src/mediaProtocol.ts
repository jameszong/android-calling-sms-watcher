/**
 * 本地媒体自定义协议 `appmedia://`（2026-09-22 本卡）。
 *
 * 根因（James 已实证，勿再排查）：dev 模式页面 origin 是 http://localhost:5173，
 * `<audio src="file:/...">` / `<img src="file:/...">` 被 Chromium 跨源安全**静默拦截**
 * ——播放器渲染出来、点了没反应、控制台无报错。生产 loadFile（file:// origin）无此问题。
 * 修法：媒体不走 file://，统一走本协议；dev/prod 同一条路，且天然支持 Range 拖动。
 *
 * ## URL 契约（安全红线，JSDoc 钉死）
 * 路由只有两条，**URL 里只允许出现整数 id，任何路径串都不接受**：
 *  - `appmedia://recording/<id>`   → call_recordings.master_path（可播门禁见下）
 *  - `appmedia://attachment/<id>`  → mms_attachments.filepath
 * 媒体 URL 不再携带路径；主进程绝不按 URL 里的任意字符串读文件，
 * 媒体路径唯一出处 = SQLite 登记行本身（防任意文件读）。
 *
 * 可播门禁：主进程侧复用 callAudioService.isPlayable 单一出处 + 文件级 existsSync
 * 校验：未封存/已丢弃/文件缺失一律 404 + 中文短句 JSON，绝不把半成品 WAV 交给播放器
 * （未回填长度的 WAV 会"不报错也不发声"）。
 *
 * 接线（main.js）：
 *  - app ready **之前**（模块顶层）调 `registerAppMediaScheme()`；
 *  - app ready **之后**调 `setupAppMediaProtocol()`（protocol.handle 只能在 ready 后注册）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { protocol } from 'electron';
import { openDb } from './db/connection';
import { getCallRecording } from './db/callRecordingService';
import { isPlayable } from './callAudio/callAudioService';

/** 协议名（渲染层 mediaUrl.ts 的 URL 形态与此交叉一致，由源守卫钉） */
export const APP_MEDIA_SCHEME = 'appmedia';

export type MediaKind = 'recording' | 'attachment';

/**
 * Range 解析结果。`end: null` = 开放尾（`bytes=start-`），由调用方按文件长度收口。
 * （任务书给的签名是 { start; end }，本卡按"自定但钉死"条款取此形态，测试逐例钉。）
 */
export interface ByteRange {
  start: number;
  end: number | null;
}

/**
 * 零依赖纯函数：HTTP Range 头 → { start, end }。
 * 只支持 Chromium 媒体实际会发的两种形态：`bytes=start-end` / `bytes=start-`。
 * 其余一律 null（负数字面量进不了 \d；多区间/后缀式/垃圾串/空串都算非法）。
 */
export function parseByteRange(header: string | null | undefined): ByteRange | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  // `bytes=-`（两头皆空）与 `bytes=-N`（后缀式，媒体拖动用不到）：按不支持归 null
  if (!rawStart) return null;
  const start = Number(rawStart);
  const end = rawEnd ? Number(rawEnd) : null;
  if (!Number.isSafeInteger(start) || (end !== null && !Number.isSafeInteger(end))) return null;
  if (end === null) return { start, end: null };
  if (start > end) return null;
  return { start, end };
}

/**
 * 零依赖纯函数：appmedia URL → { kind, id }。
 * 非法（非整数 id / 未知 host / 空 path / 多路径段 / 其它 scheme）一律 null。
 * standard:true 下 Chromium 按 URL 规范解析：`appmedia://recording/12` →
 * hostname='recording'、pathname='/12'，所以 id 只允许出现在唯一一段里。
 */
export function parseMediaUrl(url: string): { kind: MediaKind; id: number } | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== `${APP_MEDIA_SCHEME}:`) return null;
  const kind: MediaKind | null =
    u.hostname === 'recording' ? 'recording' : u.hostname === 'attachment' ? 'attachment' : null;
  if (!kind) return null;
  const m = /^\/(\d+)$/.exec(u.pathname);
  if (!m) return null;
  const id = Number(m[1]);
  if (!Number.isSafeInteger(id)) return null;
  return { kind, id };
}

/** 扩展名兜底 MIME（附件 content_type 列可能为空；只覆盖本项目会遇到的类型） */
const EXT_MIME: Record<string, string> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.aac': 'audio/aac',
  '.amr': 'audio/amr',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.3gp': 'video/3gpp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.vcf': 'text/vcard; charset=utf-8',
};

function guessMime(filePath: string): string {
  return EXT_MIME[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

function jsonError(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

/** 文件尺寸；不存在/不是普通文件返回 null */
function statSize(filePath: string): number | null {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() ? st.size : null;
  } catch {
    return null;
  }
}

/** Node Readable → Response body（Electron 的 protocol.handle 支持流式响应） */
function streamBody(filePath: string, start?: number, end?: number): ReadableStream<Uint8Array> {
  const nodeStream =
    start !== undefined && end !== undefined
      ? fs.createReadStream(filePath, { start, end })
      : fs.createReadStream(filePath);
  return Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
}

/**
 * 单文件响应：Range 命中 → 206 + Content-Range + 切片流；无/非法 Range → 200 全量。
 * 一律带 Accept-Ranges / CORS 头（dev http origin 的跨源兜底，无害）。
 */
function serveFile(filePath: string, contentType: string, rangeHeader: string | null): Response {
  const total = statSize(filePath);
  if (total === null) return jsonError(404, '文件不存在或不可读');
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
  };
  const range = parseByteRange(rangeHeader);
  if (range) {
    if (range.start >= total) {
      // 起点越界按 RFC 9110 回 416（Chromium 会退回整文件请求，比塞全量更诚实）
      return new Response(null, {
        status: 416,
        headers: { ...headers, 'Content-Range': `bytes */${total}` },
      });
    }
    const start = range.start;
    const end = Math.min(range.end ?? total - 1, total - 1);
    return new Response(streamBody(filePath, start, end), {
      status: 206,
      headers: {
        ...headers,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': String(end - start + 1),
      },
    });
  }
  return new Response(streamBody(filePath), {
    status: 200,
    headers: { ...headers, 'Content-Length': String(total) },
  });
}

/** recording 路由：DB 行 → 可播门禁（callAudioService.isPlayable 单一出处）→ 文件级 existsSync → master_path */
function resolveRecording(id: number, rangeHeader: string | null): Response {
  const row = getCallRecording(id);
  if (!row) return jsonError(404, '录音记录不存在');
  // isPlayable 返回 boolean，不带类型谓词：master_path 的非空收窄仍由第二个条件负责
  if (!isPlayable(row) || !row.master_path) return jsonError(404, '录音未封存或已丢弃，不可播放');
  if (!fs.existsSync(row.master_path)) return jsonError(404, '录音文件已移动或缺失');
  return serveFile(row.master_path, guessMime(row.master_path), rangeHeader);
}

interface MmsAttachmentMediaRow {
  filepath: string | null;
  content_type: string | null;
}

/** attachment 路由：短连接读 mms_attachments（与 callRecordingService 同一开关连接纪律） */
function resolveAttachment(id: number, rangeHeader: string | null): Response {
  let row: MmsAttachmentMediaRow | undefined;
  const db = openDb();
  try {
    row = db
      .prepare('SELECT filepath, content_type FROM mms_attachments WHERE id = ?')
      .get(id) as MmsAttachmentMediaRow | undefined;
  } finally {
    db.close();
  }
  if (!row) return jsonError(404, '附件记录不存在');
  if (!row.filepath) return jsonError(404, '附件尚未下载到本机');
  if (!fs.existsSync(row.filepath)) return jsonError(404, '附件文件已移动或缺失');
  return serveFile(row.filepath, row.content_type || guessMime(row.filepath), rangeHeader);
}

/** 注册特权 scheme：**必须在 app ready 之前**（main.js 模块顶层调用） */
export function registerAppMediaScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: APP_MEDIA_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        corsEnabled: true,
      },
    },
  ]);
}

/** 挂载 handler：**必须在 app ready 之后**（main.js whenReady 内调用） */
export function setupAppMediaProtocol(): void {
  protocol.handle(APP_MEDIA_SCHEME, (request) => {
    try {
      return handleAppMediaRequest(request.url, request.headers.get('range'));
    } catch (e) {
      console.error('[appmedia] handler failed:', e instanceof Error ? e.message : e);
      return jsonError(500, '媒体服务内部错误');
    }
  });
}

/**
 * 路由内核（从 protocol.handle 剥出，入参只有 url + Range 头，便于评审与日后加测试缝）。
 * 任何错误都转 4xx/5xx 响应，不向上抛。
 */
export function handleAppMediaRequest(url: string, rangeHeader: string | null): Response {
  try {
    const parsed = parseMediaUrl(url);
    if (!parsed) return jsonError(404, '不支持的媒体地址');
    return parsed.kind === 'recording'
      ? resolveRecording(parsed.id, rangeHeader)
      : resolveAttachment(parsed.id, rangeHeader);
  } catch (e) {
    console.error('[appmedia] handler failed:', e instanceof Error ? e.message : e);
    return jsonError(500, '媒体服务内部错误');
  }
}
