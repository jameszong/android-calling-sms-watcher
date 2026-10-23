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
 * 可播门禁：主进程侧复用 callAudioService.isPlayable 单一出处 + 文件级 `stat` 校验
 * （任务 I 起异步，且带 5s TTL 解析缓存）：未封存/已丢弃/文件缺失一律 404 + 中文短句 JSON，
 * 绝不把半成品 WAV 交给播放器（未回填长度的 WAV 会"不报错也不发声"）。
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

/**
 * Node Readable → Response body（Electron 的 protocol.handle 支持流式响应）。
 *
 * `onError` 用于让调用方在"缓存里的路径已失效"时清掉缓存条目：解析缓存让
 * 「stat 成功 → 开流」之间出现最长 RESOLVE_TTL_MS 的可乘之机（文件被移走/删除/改名）。
 * 未处理的 'error' 会让整个主进程收到 uncaught exception，故必须吞掉并结束这条流
 * （播放器侧表现为一次加载失败，符合 @error 已有文案的预期）。
 */
function streamBody(
  filePath: string,
  range: { start?: number; end?: number } | null,
  onError: () => void,
): ReadableStream<Uint8Array> {
  const nodeStream =
    range && range.start !== undefined && range.end !== undefined
      ? fs.createReadStream(filePath, { start: range.start, end: range.end })
      : fs.createReadStream(filePath);
  nodeStream.on('error', (e) => {
    console.error('[appmedia] stream failed:', e instanceof Error ? e.message : e);
    onError();
    nodeStream.destroy();
  });
  return Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
}

/**
 * 已解析的媒体目标（一次 DB 查 + 一次 stat 的结果）。
 * `size`/`mtimeMs` 是响应头与 Range 判定的**唯一依据**——不再每次请求重 stat。
 */
interface ResolvedMedia {
  filePath: string;
  contentType: string;
  size: number;
  mtimeMs: number;
}

interface MmsAttachmentMediaRow {
  filepath: string | null;
  content_type: string | null;
}

/**
 * 解析结果缓存（任务 I，2026-10-24）。
 *
 * 为什么需要：播放/拖动一次音频，Chromium 会发**大量** Range 请求（每段 seek 一个），
 * 原实现每次都要 `openDb() + close() + existsSync + statSync`，而这些在两次 seek 之间
 * 不可能变化。5s TTL 足够覆盖一次拖动风暴，又短到用户替换文件后不会长期看旧尺寸。
 *
 * 两条纪律：
 *  - **只缓存成功解析**（negative 不缓存）：未封存/已丢弃/文件缺失都必须即时反映，
 *    否则用户刚封存完还要等 TTL 才能播。
 *  - key = `kind:id`，与 URL 同构（URL 里也只有这两段），不引入第三维。
 *
 * 已知可接受窗口（不是缺陷，勿"顺手修"）：号码回填改名（applyNumberRename）会把
 * master_path 换新，而缓存里仍是旧路径 ⇒ 该 id 在 TTL 内的下一次请求会走到
 * 「stat 失败 → 404 + 删条目」，Chromium 的重试随即命中新路径自愈。代价是一次加载重试；
 * 反过来在 mediaProtocol 里挂回 callAudio 的改名事件，会造出一条只为消一次 404 的
 * 跨模块反向依赖，不值得。（若文件在 stat 之后才消失，流层 error 也会自清该 key，见 streamBody。）
 */
const RESOLVE_TTL_MS = 5000;
const resolveCache = new Map<string, { at: number; media: ResolvedMedia }>();

/** 仅供测试：清空解析缓存（生产代码不得调用） */
export function resetMediaCacheForTest(): void {
  resolveCache.clear();
}

/** 解析失败＝带中文短句的 404 结果（错误文案与缓存无关，由各路由给出） */
type MediaLookup = { ok: true; media: ResolvedMedia } | { ok: false; error: string };

/**
 * 查路径（DB）→ 校验可播/可读 → 异步 stat（任务 I：statSync 换 stat）。
 * 命中缓存直接返回；未命中先清掉旧条目再解析，失败也清（防止过期条目在 TTL 内复活）。
 */
async function resolveMedia(kind: MediaKind, id: number): Promise<MediaLookup> {
  const key = `${kind}:${id}`;
  const cached = resolveCache.get(key);
  if (cached && Date.now() - cached.at < RESOLVE_TTL_MS) return { ok: true, media: cached.media };

  const looked = await lookupMedia(kind, id);
  if (!looked.ok) {
    resolveCache.delete(key);
    return looked;
  }
  resolveCache.set(key, { at: Date.now(), media: looked.media });
  return looked;
}

async function lookupMedia(kind: MediaKind, id: number): Promise<MediaLookup> {
  // 1) 库登记行 → 路径（URL 绝不参与路径构造，见文件头安全红线）
  let filePath: string;
  let contentType: string;
  if (kind === 'recording') {
    const row = getCallRecording(id);
    if (!row) return { ok: false, error: '录音记录不存在' };
    // isPlayable 返回 boolean，不带类型谓词：master_path 的非空收窄仍由第二个条件负责
    if (!isPlayable(row) || !row.master_path) return { ok: false, error: '录音未封存或已丢弃，不可播放' };
    filePath = row.master_path;
    contentType = guessMime(filePath);
  } else {
    let row: MmsAttachmentMediaRow | undefined;
    const db = openDb();
    try {
      row = db
        .prepare('SELECT filepath, content_type FROM mms_attachments WHERE id = ?')
        .get(id) as MmsAttachmentMediaRow | undefined;
    } finally {
      db.close();
    }
    if (!row) return { ok: false, error: '附件记录不存在' };
    if (!row.filepath) return { ok: false, error: '附件尚未下载到本机' };
    filePath = row.filepath;
    contentType = row.content_type || guessMime(filePath);
  }

  // 2) 文件级校验：stat 一次同时给出「是否存在/是否普通文件」与响应头所需元数据
  try {
    const st = await fs.promises.stat(filePath);
    if (!st.isFile()) return { ok: false, error: kind === 'recording' ? '录音文件已移动或缺失' : '附件文件已移动或缺失' };
    return { ok: true, media: { filePath, contentType, size: st.size, mtimeMs: st.mtimeMs } };
  } catch {
    return { ok: false, error: kind === 'recording' ? '录音文件已移动或缺失' : '附件文件已移动或缺失' };
  }
}

/**
 * 单文件响应：Range 命中 → 206 + Content-Range + 切片流；无/非法 Range → 200 全量。
 * 一律带 Accept-Ranges / CORS / ETag / Last-Modified 头（dev http origin 的跨源兜底，无害）。
 *
 * 为何不发 304：媒体请求几乎恒带 Range，Chromium 期待的是 206；在 Range 上回 304
 * 属于自造分叉。省下来的重复解析已由 RESOLVE_TTL_MS 缓存承担。
 */
function serveFile(media: ResolvedMedia, rangeHeader: string | null, onStreamError: () => void): Response {
  const { filePath, contentType, size: total, mtimeMs } = media;
  const headers: Record<string, string> = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
    // 弱校验：同一文件被替换（尺寸或 mtime 变）即视为新实体
    ETag: `W/"${total}-${Math.floor(mtimeMs)}"`,
    'Last-Modified': new Date(mtimeMs).toUTCString(),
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
    return new Response(streamBody(filePath, { start, end }, onStreamError), {
      status: 206,
      headers: {
        ...headers,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Content-Length': String(end - start + 1),
      },
    });
  }
  return new Response(streamBody(filePath, null, onStreamError), {
    status: 200,
    headers: { ...headers, 'Content-Length': String(total) },
  });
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
  // protocol.handle 允许返回 Promise<Response>：解析链路上的 DB 查与 stat 均为异步，
  // 不能在这里缓冲成同步等待（那正是本卡要消除的主进程阻塞）。
  protocol.handle(APP_MEDIA_SCHEME, async (request) => {
    try {
      return await handleAppMediaRequest(request.url, request.headers.get('range'));
    } catch (e) {
      console.error('[appmedia] handler failed:', e instanceof Error ? e.message : e);
      return jsonError(500, '媒体服务内部错误');
    }
  });
}

/**
 * 路由内核（从 protocol.handle 剥出，入参只有 url + Range 头，便于评审与日后加测试缝）。
 * 任何错误都转 4xx/5xx 响应，不向上抛。
 *
 * 任务 I（2026-10-24）：改 async——DB 查与 `stat` 都不再同步阻塞；解析结果经
 * `resolveMedia` 的 5s TTL 缓存，一次拖动里的成串 Range 请求只解析一次。
 */
export async function handleAppMediaRequest(
  url: string,
  rangeHeader: string | null,
): Promise<Response> {
  try {
    const parsed = parseMediaUrl(url);
    if (!parsed) return jsonError(404, '不支持的媒体地址');
    const resolved = await resolveMedia(parsed.kind, parsed.id);
    if (!resolved.ok) return jsonError(404, resolved.error);
    // 流层失败（文件在 stat 之后被移走/改名）⇒ 清掉该 key，让下一次请求重新解析。
    // 这是「缓存 + 外部改名」唯一会留下陈旧路径的缝；不在此清，用户要等满 TTL 才能播。
    const key = `${parsed.kind}:${parsed.id}`;
    return serveFile(resolved.media, rangeHeader, () => resolveCache.delete(key));
  } catch (e) {
    console.error('[appmedia] handler failed:', e instanceof Error ? e.message : e);
    return jsonError(500, '媒体服务内部错误');
  }
}
