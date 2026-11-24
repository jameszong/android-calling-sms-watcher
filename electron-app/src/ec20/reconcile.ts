/**
 * EC20 崩溃对账（P1-4，boot 一次，幂等）。
 *
 * 进程被强杀/优雅退出失败后，SQLite 里可能留下：
 *  - calls：`ringing`/`active` 的 EC20 行（永远不会再收到终止 URC）；
 *  - call_recordings：EC20 的 `capturing` 行（WAV 可能还在盘上）。
 *
 * 诚实收口规则（需求规格 §5「应用重启时若有 active 通话」/评审 P1-4）：
 *  - ringing ⇒ `failed`：呼叫从未建立，且已无法得知后续；
 *  - active  ⇒ `failed` + `joined_mid_call=1`：进程重启前就开始的通话＝「接入前开始」，
 *    本次进程并未参与建立它，也不伪造续录；
 *  - `call_end_ms` 保持 NULL：不知道何时结束，绝不拿启动时刻冒充结束时刻；
 *  - EC20 capturing 录音 ⇒ `aborted` + `ec20Reclaimed`，保留 raw_path 证据，
 *    **不交给** callAudioService 的 scrcpy repair 语义。
 *
 * SQL 只在 store.ts / callRecordingService.ts；本文件只做编排。
 * 本文件不得 import adb/deviceMonitor/syncManager/callAudioService/scrcpyRunner/bootstrap。
 */
import { listNonTerminalEc20Calls, updateCallOutcome } from './store';
import { reclaimEc20CapturingRecordings } from '../db/callRecordingService';

export interface Ec20CrashReconcileResult {
  /** 收口的 calls 行数（ringing + active） */
  calls: number;
  /** 认领的 EC20 capturing 录音行数 */
  recordings: number;
}

export function reconcileEc20CrashState(dbPath?: string): Ec20CrashReconcileResult {
  let calls = 0;
  for (const row of listNonTerminalEc20Calls(dbPath)) {
    try {
      updateCallOutcome(
        row.id,
        {
          callStatus: 'failed',
          // active 行是「进程启动前就在进行」的通话；ringing 行没有这个语义。
          joinedMidCall: row.call_status === 'active' ? true : undefined,
        },
        dbPath,
      );
      calls += 1;
    } catch {
      // 单行脏数据/未知 id 只跳过：启动对账不得拖垮 app（幂等可重跑）。
    }
  }
  let recordings = 0;
  try {
    recordings = reclaimEc20CapturingRecordings(dbPath).ids.length;
  } catch {
    // 录音认领失败不改变 calls 对账结果；下次启动重试。
  }
  return { calls, recordings };
}