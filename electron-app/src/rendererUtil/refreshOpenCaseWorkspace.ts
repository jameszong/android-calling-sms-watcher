/**
 * 录音侧跨域写后的**唯一刷新编排口**（2026-11-06 用户报修「归案后案件下看不到录音」）。
 *
 * 背景：录音的决策（保存/丢弃）与归案（归入/移出案件）落在 call_recordings，
 * 而案件工作区的时间轴与通信 tab 是另一域投影——工作区开着时跨页写库，
 * 两个投影不重取就停在旧数据（用户视角＝「点了归案，案件下看不到录音」）。
 * 本函数把「重取时间轴（refreshWorkspace 内含 loadTimeline）+ 重取通信」收拢为一处；
 * **组件不得各自拼 refreshWorkspace + loadComms**（同一编排两处各写一遍已反复被证明
 * 必然分叉，CLAUDE.md「一件事只允许一个出处」）。
 *
 * 失败语义（courtVerifyPhone 先例，stores/cases.ts D14-6/M3）：
 *  - 工作区未打开 / 无当前案件 ⇒ 直接返回，不发取数；
 *  - 重取信封失败由 store.workspaceError / timelineError 自行呈现，本层不再抛出——
 *    写成功是事实，不得被刷新侧出错翻转；
 *  - loadComms 为 fire-and-forget，与 openWorkspace 预取同语义（失败落 comms=null
 *    空态 + 组件重试，见 stores/cases.ts loadComms 注释）。
 */
import { useCasesStore } from '../stores/cases';

/** 录音决策/归案等跨域写后，刷新已打开的案件工作区（时间轴 + 通信 tab 同源）。 */
export async function refreshOpenCaseWorkspace(): Promise<void> {
  const cases = useCasesStore();
  if (!cases.workspaceVisible || cases.currentCaseId == null) return;
  await cases.refreshWorkspace();
  void cases.loadComms();
}
