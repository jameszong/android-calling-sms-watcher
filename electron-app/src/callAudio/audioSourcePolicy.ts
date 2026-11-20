/**
 * 音频源唯一裁决（单源策略，2026-11-20 用户拍板）：
 * **一台设备同一时刻只用一种音频源**——scrcpy 直采能录到就不用系统录音文件；
 * 扫描 MIUI 录音文件只是回落（直采能力 unsupported，或本次直采实际失败）。
 * 两台手机各自裁决互不串（per-serial，判定本身是纯函数，并发天然隔离）。
 *
 * 判定顺序即纪律：
 *  1. 无快照 / 全 null ⇒ **false**——「没证据」不等于「该扫」，unknown 永不判死；
 *  2. MIUI 文件源不存在（miuiRecordingImport≠supported）⇒ **false**——
 *     三星等非 MIUI 机型根本没有系统录音目录，force 也救不回来，扫了也是空 adb；
 *  3. force=true（本次直采刚失败）⇒ true——绕开第 4 条的 supported 结论：
 *     能力判「能录」与「这次真录到了」是两回事，失败事实优先；
 *  4. 无 force：仅 callAudio=unsupported ⇒ true（老机型唯一音源）；
 *     supported / unknown ⇒ false（能录到 / 不确定时都不抢直采的活）。
 *
 * 消费点（接线侧，判定逻辑零下沉）：
 *  - MiuiImportService.scheduleScanPlan 每档触发前问一次（挂机/接入自动计划）；
 *  - bootstrap.requestFileFallback（CallAudioService 能力闸拦截 / far 路失败回调）；
 *  - 手动 callAudioMiuiScanNow **不经本判定**——用户显式点名扫描是排查入口，不拦。
 */
import type { DeviceCapabilities } from '../deviceCompat';

export interface FileSourcePolicyOptions {
  /** true = 本次直采失败触发的回落（能力快照可能仍说 supported，失败事实优先） */
  force?: boolean;
}

export function shouldUseFileSource(
  caps: DeviceCapabilities | null | undefined,
  opts: FileSourcePolicyOptions = {},
): boolean {
  if (!caps) return false;
  if (caps.miuiRecordingImport?.state !== 'supported') return false;
  if (opts.force === true) return true;
  return caps.callAudio?.state === 'unsupported';
}
