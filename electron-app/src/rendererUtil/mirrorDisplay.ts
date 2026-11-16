/**
 * 投影模式候选设备派生（E2，2026-11-16）：零依赖纯函数、表驱动可单测。
 *
 * 候选唯一出处 = devices store 的 PhysicalDeviceView：online===true 且
 * activeTransportSerial 非空（主进程 registry 视图；渲染层零 adb 调用）。
 * 旧口径 callRecordingsStore.deviceOptions 含离线/历史设备（「设备是第一维度」
 * 查询筛选语义），不是投影候选——能投影的前提是当前在线。
 *
 * label = displayName || labelFor(serial)（别名映射单源 display.ts 兜底
 * shortCanonicalLabel/原样串；displayName 空串/纯空白视为未命名）。
 */
import type { PhysicalDeviceView } from '../deviceIdentity/transportRegistry';

/** 投影候选项（下拉 value=serial，label=展示名） */
export interface MirrorCandidate {
  /** 当前 active transport serial（mirrorStart 的目标） */
  serial: string;
  /** 展示名（displayName 优先，缺省走 labelFor 映射） */
  label: string;
}

/**
 * 从物理设备视图派生投影候选。零 IO：输入即 devices store.devices。
 * 顺序保持入参序（registry 返回序），不自行排序——排序口径若需要另开出处。
 */
export function mirrorCandidates(
  devices: readonly PhysicalDeviceView[],
  labelFor: (key: string) => string,
): MirrorCandidate[] {
  const out: MirrorCandidate[] = [];
  for (const d of devices) {
    if (!d.online) continue;
    const serial = (d.activeTransportSerial ?? '').trim();
    if (!serial) continue;
    const displayName = (d.displayName ?? '').trim();
    out.push({ serial, label: displayName || labelFor(serial) });
  }
  return out;
}

/**
 * 「正在投影 <设备>」的展示名：当前投影 serial 命中候选 ⇒ 用候选 label；
 * 未命中（设备在投影后离线/下线）⇒ labelFor 兜底并如实标「（离线）」。
 * 纯串判定，零 IO；running 态 serial 必非空由调用方门控。
 */
export function mirrorRunningLabel(
  serial: string,
  candidates: readonly MirrorCandidate[],
  labelFor: (key: string) => string,
): string {
  const hit = candidates.find((c) => c.serial === serial);
  if (hit) return hit.label;
  return `${labelFor(serial)}（离线）`;
}

/** 老机型说明句（任务书 §3.1 文案口径，单源；组件只引用本常量） */
export const MIRROR_COMPAT_NOTE = 'Android 5+ 可投影，仅视频不带音频，不影响通话录音';
