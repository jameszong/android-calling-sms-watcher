/**
 * 本地媒体 URL 唯一出口（appmedia:// 协议化，2026-09-22）。
 *
 * 取代旧 `rendererUtil/fileUrl`（file:// 拼接）：dev 模式页面 origin 是 http，
 * `file:` 子资源被 Chromium 跨源安全**静默拦截**（无报错、点了没反应）。
 * 现在渲染层只传**整数 id**，媒体 URL 不再携带路径 —— 契约见 src/mediaProtocol.ts 头注释。
 *
 * 组件不得手拼 `appmedia://` 字符串（源守卫钉 frontend.commGuards）。
 */

/** 通话录音主档 → <audio src> 形态 */
export function recordingMediaUrl(id: number): string {
  return `appmedia://recording/${id}`;
}

/** 彩信附件 → <img src> 等形态 */
export function attachmentMediaUrl(id: number): string {
  return `appmedia://attachment/${id}`;
}
