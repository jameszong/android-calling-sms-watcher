/**
 * 路径与文件名片段消毒（纯函数，无 IO）。
 *
 * 主进程里凡是用案号/文书名拼接磁盘路径的地方都必须过一遍，
 * 否则 Windows 下 `<>:"/\|?*` 与控制字符会生成无法创建的目录/文件。
 */

/** 去掉 Windows/macOS 非法文件名字符；限长 120，空值回退「未命名」 */
export function sanitizePathSegment(name: string | null | undefined): string {
  const cleaned = String(name ?? '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '');
  return cleaned.slice(0, 120) || '未命名';
}
