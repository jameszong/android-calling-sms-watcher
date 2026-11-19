/**
 * `app:info` 契约形状唯一出处（2026-11-19 设置页内部版本显示任务书 §1）。
 *
 * 主进程 handler（Nick 面 main.js / preload.js / types.d.ts）与本文件的
 * 字段一一对应；渲染层只消费 AppInfoEnvelope（经 settingsForms store，
 * 组件零 electronAPI 直调）。
 *
 * 信封语义：
 *  - `{ ok: true, info }`：version=app.getVersion()（打包态=package.json 版本）；
 *  - `{ ok: false, error }`：主进程异常收敛面（永不向渲染层抛）。
 */

/** app:info 成功载荷（字段缺失如实省略，渲染层不拼 null/空段） */
export interface AppInfo {
  /** app.getVersion()：打包态 = package.json 版本，dev 态 = electron 版本 */
  version: string;
  /** process.versions.electron */
  electron: string;
  /** process.versions.chrome */
  chrome: string;
  /** process.versions.node */
  node: string;
  /** process.platform（'win32' 等） */
  platform: string;
  /** process.arch（'x64' 等） */
  arch: string;
  /** app.isPackaged */
  isPackaged: boolean;
}

/** app:info 信封：失败不抛，error 透出供显示行如实渲染 */
export type AppInfoEnvelope = { ok: true; info: AppInfo } | { ok: false; error: string };
