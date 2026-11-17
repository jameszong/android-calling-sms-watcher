/**
 * L-B（实时通话兜底，2026-11-12）——`dumpsys telephony.registry` 实况元数据解析。
 *
 * 零 IO 纯函数：文本进、结构出，全部可表驱动单测；状态机接线在 deviceMonitor.js。
 *
 * 真机事实（A9/MIUI，Jerry 取证 2026-11-12）：
 *  - `Phone Id=0/1` 各有一行 `mCallState=`，双卡要取**跨卡最大值**合成一个总线
 *    （任卡通话即算在途）；
 *  - `mCallIncomingNumber=` idle 时为空，通话中应填对端号码（去电接通后也回填）；
 *  - `mForegroundCallState` 取 AOSP `PreciseCallState` 常量（IDLE=0 / ACTIVE=1 /
 *    HOLDING=2 / **DIALING=3** / ALERTING=4）：`=3` 才判去电 DIALING（通话记录
 *    type 拿不到时的方向证据）；**本机通话中 dump 尚未取得，该映射待真机复测确认**
 *    （L-B 评审轮 P1-1：旧实现误把 1 当 DIALING，1 实为 ACTIVE）；
 *  - A9 shell 可读该 dump（不需要 provider 权限）——这正是「callLogHistory=unsupported
 *    的机型仍能在挂断瞬间拿到状态翻转」的依据，兜底话单由此而来。
 *
 * 任务书 §4 任务 2（2026-11-13 呼出修复）：真机呼出链的 mCallState 可取 AOSP 全枚举
 * 0..8（3=DIALING、4=ALERTING、5=INCOMING、6=WAITING、7=DISCONNECTED、
 * 8=DISCONNECTING），旧实现只认 0..2，把 3..8 判成「无意见」⇒ 呼出整通不落账、
 * 收尾零兜底行。现 state 取**跨行最大值（0..8 域内；>8/非数字忽略）**，方向证据
 * 由 state 值语义派生：ringing=1/5，offhook=2，dialing=3（或 mForegroundCallState=3），
 * 4/6/7/8 只表示「非 idle」——保证呼出/异常态也建账，但**不伪造方向证据**。
 *
 * 与 parseCallState 的分工：既有 `DeviceMonitor.parseCallState`（含 3..8 全枚举、
 * 驱动状态翻转事件）**一字不改**；本模块只补 L-B 兜底账需要的四样：
 * state（0..8 钳域）、incomingNumber、ringing/offhook/dialing 语义旗标。
 */

export interface LiveCallMeta {
  /** 跨 Phone 的 mCallState 最大值（AOSP 0..8 全枚举）；一个都没解析出来 ⇒ -1（无意见） */
  state: number;
  /** 第一个非空 mCallIncomingNumber（trim；空串/'null' ⇒ null） */
  incomingNumber: string | null;
  /** state===1（RINGING）或 state===5（INCOMING）：来电振铃证据 */
  ringing: boolean;
  /** state===2（OFFHOOK）：已接通（方向证据之外的接通事实） */
  offhook: boolean;
  /** state===3（DIALING）或任一 mForegroundCallState=3（AOSP PreciseCallState.DIALING）：去电建立证据 */
  dialing: boolean;
}

export function parseLiveCallMeta(dump: string | null | undefined): LiveCallMeta {
  const out: LiveCallMeta = { state: -1, incomingNumber: null, ringing: false, offhook: false, dialing: false };
  if (typeof dump !== 'string' || !dump) return out;

  let foregroundDialing = false;
  for (const rawLine of dump.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

    // mCallState=1 与 mCallState 1 两种写法都认；脏值（非数字或 >8）忽略不表态。
    // 2026-11-13 呼出修复：合法域从 0..2 扩到 AOSP 全枚举 0..8（见文件头）。
    const stateMatch = line.match(/mCallState(?:\s*=\s*|\s+)(\d+)/);
    if (stateMatch) {
      const v = parseInt(stateMatch[1], 10);
      if (v >= 0 && v <= 8 && v > out.state) out.state = v;
    }

    if (out.incomingNumber === null) {
      const numMatch = line.match(/mCallIncomingNumber\s*=\s*(.*)$/);
      if (numMatch) {
        const v = numMatch[1].trim();
        if (v && v !== 'null') out.incomingNumber = v;
      }
    }

    if (!foregroundDialing) {
      // AOSP PreciseCallState：DIALING=3（IDLE=0/ACTIVE=1/HOLDING=2/ALERTING=4）。
      // 1 是 ACTIVE（已接通），旧实现误当 DIALING（L-B 评审轮 P1-1）。
      const fgMatch = line.match(/mForegroundCallState\s*=\s*(\d+)/);
      if (fgMatch && parseInt(fgMatch[1], 10) === 3) foregroundDialing = true;
    }
  }

  // 方向证据由 state 值语义派生（表驱动口径见文件头；4/6/7/8 无证据旗标）。
  out.ringing = out.state === 1 || out.state === 5;
  out.offhook = out.state === 2;
  out.dialing = out.state === 3 || foregroundDialing;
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
