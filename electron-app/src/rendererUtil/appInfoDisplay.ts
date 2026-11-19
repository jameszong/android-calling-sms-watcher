/**
 * 设置页底部「内部版本」行文案唯一出口（2026-11-19 任务书 §1）。
 *
 * 三态（零依赖纯函数、可单测；组件模板零字面量）：
 *  ① 未读（null/undefined）→「内部版本：读取中…」；
 *  ② 失败信封 →「内部版本：读取失败（<error>）」（error 缺失兜底「未知错误」）；
 *  ③ 成功 →「内部版本：v<version> · Electron <electron> · <platform>-<arch>」，
 *     字段缺失/空串如实省略整段（不拼 null、不留悬挂分隔符）。
 *
 * 容忍非信封形态：传入对象无 `ok` 键时按成功 info 处理（旧桥/直读 info 的
 * 防御面，不谎报失败）。
 */
import type { AppInfo, AppInfoEnvelope } from '../appInfo';

/** 显示行可消费的输入面：null=未读；envelope 或裸 AppInfo（防御面） */
export type AppVersionLineInput = AppInfoEnvelope | AppInfo | null | undefined;

function infoOf(input: AppVersionLineInput): AppInfo | null {
  if (input == null) return null;
  if ('ok' in (input as AppInfoEnvelope)) {
    const env = input as AppInfoEnvelope;
    return env.ok ? env.info : null;
  }
  return input as AppInfo;
}

function nonEmpty(s: string | undefined | null): s is string {
  return typeof s === 'string' && s.length > 0;
}

export function formatAppVersionLine(env: AppVersionLineInput): string {
  const prefix = '内部版本：';
  if (env == null) return `${prefix}读取中…`;
  if ('ok' in (env as AppInfoEnvelope) && (env as AppInfoEnvelope).ok === false) {
    const e = (env as { ok: false; error?: string }).error;
    return `${prefix}读取失败（${nonEmpty(e) ? e : '未知错误'}）`;
  }
  const info = infoOf(env);
  if (!info) return `${prefix}读取中…`;
  const segments: string[] = [];
  if (nonEmpty(info.version)) segments.push(`v${info.version}`);
  if (nonEmpty(info.electron)) segments.push(`Electron ${info.electron}`);
  if (nonEmpty(info.platform) && nonEmpty(info.arch)) {
    segments.push(`${info.platform}-${info.arch}`);
  } else if (nonEmpty(info.platform)) {
    segments.push(info.platform);
  } else if (nonEmpty(info.arch)) {
    segments.push(info.arch);
  }
  return `${prefix}${segments.join(' · ')}`;
}
