/**
 * file:// URL 唯一出口（T15c / ④b）。
 *
 * 旧状：`stores/callRecordings.ts` 的 toAudioUrl 与 App.vue 的 filePathToUrl 各一份，
 * 后者**完全不编码**（中文目录/空格路径必坏）。本文件收编为单一出处，
 * 语义取 toAudioUrl 原版（逐段 encodeURIComponent、盘符段保留、折叠多余斜杠）；
 * 组件不得再手抄任何 file:// 拼接（源守卫钉）。
 */

/**
 * 本地绝对路径 → 可供 `<audio src>` / `<img src>` 使用的 file:// URL。
 *
 * 两个易错点（Windows）：
 *  - 整条路径一起 encodeURIComponent 会把盘符 "D:" 变成 "D%3A"，路径失效；
 *  - 不编码又会在中文目录名/空格上崩。
 * 因此逐段编码、盘符段原样保留。
 *
 * 产物前缀为 `file:/`（单斜杠）：原版尾部 `\/+ → /` 折叠是真机回放验证过的形态，
 * 收编逐字保留，改前缀须重新过真机试听回归（测试已钉）。
 */
export function toFileUrl(absolutePath: string | null | undefined): string {
  if (!absolutePath) return '';
  const flat = absolutePath.replace(/\\/g, '/');
  const encoded = flat
    .split('/')
    .map((seg, i) => (i === 0 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');
  return `file:///${encoded}`.replace(/\/+/g, '/');
}

/** 兼容既有 import 路径的别名（stores/callRecordings.ts re-export 同一函数） */
export const toAudioUrl = toFileUrl;
