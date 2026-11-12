/**
 * L-B（实时通话兜底，2026-11-12）——`dumpsys telephony.registry` 实况元数据解析。
 *
 * 零 IO 纯函数：文本进、结构出，全部可表驱动单测；状态机接线在 deviceMonitor.js。
 *
 * 真机事实（A9/MIUI，Jerry 取证 2026-11-12）：
 *  - `Phone Id=0/1` 各有一行 `mCallState=0/1/2`（0=idle、1=ringing、2=offhook），
 *    双卡要取**跨卡最大值**合成一个总线（任卡通话即算在途）；
 *  - `mCallIncomingNumber=` idle 时为空，通话中应填对端号码（去电接通后也回填）；
 *  - `mForegroundCallState` 取 AOSP `PreciseCallState` 常量（IDLE=0 / ACTIVE=1 /
 *    HOLDING=2 / **DIALING=3** / ALERTING=4）：`=3` 才判去电 DIALING（通话记录
 *    type 拿不到时的方向证据）；**本机通话中 dump 尚未取得，该映射待真机复测确认**
 *    （L-B 评审轮 P1-1：旧实现误把 1 当 DIALING，1 实为 ACTIVE）；
 *  - A9 shell 可读该 dump（不需要 provider 权限）——这正是「callLogHistory=unsupported
 *    的机型仍能在挂断瞬间拿到状态翻转」的依据，兜底话单由此而来。
 *
 * 与 parseCallState 的分工：既有 `DeviceMonitor.parseCallState`（含 3..8 全枚举、
 * 驱动状态翻转事件）**一字不改**；本模块只补 L-B 兜底账需要的三样：
 * 钳到 0..2 的 state、incomingNumber、dialing 旗标。
 */

export interface LiveCallMeta {
  /** 跨 Phone 的 mCallState 最大值，钳到 0..2；一个都没解析出来 ⇒ -1（无意见） */
  state: number;
  /** 第一个非空 mCallIncomingNumber（trim；空串/'null' ⇒ null） */
  incomingNumber: string | null;
  /** 任一 mForegroundCallState=3（AOSP PreciseCallState.DIALING，去电证据；1=ACTIVE 不算） */
  dialing: boolean;
}

export function parseLiveCallMeta(dump: string | null | undefined): LiveCallMeta {
  const out: LiveCallMeta = { state: -1, incomingNumber: null, dialing: false };
  if (typeof dump !== 'string' || !dump) return out;

  for (const rawLine of dump.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

    // mCallState=1 与 mCallState 1 两种写法都认；脏值（非数字或超 0..2）忽略不表态。
    const stateMatch = line.match(/mCallState(?:\s*=\s*|\s+)(\d+)/);
    if (stateMatch) {
      const v = parseInt(stateMatch[1], 10);
      if (v >= 0 && v <= 2 && v > out.state) out.state = v;
    }

    if (out.incomingNumber === null) {
      const numMatch = line.match(/mCallIncomingNumber\s*=\s*(.*)$/);
      if (numMatch) {
        const v = numMatch[1].trim();
        if (v && v !== 'null') out.incomingNumber = v;
      }
    }

    if (!out.dialing) {
      // AOSP PreciseCallState：DIALING=3（IDLE=0/ACTIVE=1/HOLDING=2/ALERTING=4）。
      // 1 是 ACTIVE（已接通），旧实现误当 DIALING（L-B 评审轮 P1-1）。
      const fgMatch = line.match(/mForegroundCallState\s*=\s*(\d+)/);
      if (fgMatch && parseInt(fgMatch[1], 10) === 3) out.dialing = true;
    }
  }
  return out;
}

/**
 * 兜底话单时长格式 `h:mm:ss`（与 parseCallLog 消费的 calls.duration 同形态）。
 * 语义：从「计时起点」到「挂断时刻」的墙钟秒差，向下取整；负值/脏输入 ⇒ 0。
 * 计时起点 = offhookAtMs ?? startMs（没接通就取振铃起点，与任务书口径一致）。
 */
export function formatLiveCallDurationHms(startMs: number, endMs: number): string {
  const ok =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs;
  const totalSec = ok ? Math.floor((endMs - startMs) / 1000) : 0;
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
