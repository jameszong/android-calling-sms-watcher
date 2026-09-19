/**
 * 全局时钟 store（收尾卡，任务书 §2-G；原 App.vue :420-449 对等迁入）。
 *
 * NTP 同步 + 写死东八区的仪表盘时钟：初同步 + 1s 自增 tick + 10min 重校准，
 * timer 句柄本 store 自持（stop 双清）。App 只在 onMounted `start()` /
 * onBeforeUnmount `stop()`；WorkbenchPage 经 props 消费 nowEpochMs/ntpSource
 * （原始值源，满足 watch 红线）。
 *
 * ⚠ 局部窄接口 `NtpBridge`（同 iosImport 的 `IosBridge` / settingsForms 的
 * `LegacyTestBridge` 受控转型口径）：`getNtpTime` 是 ⑤ parity 取证保留的
 * UNBOUND 冻结桥（preload :105），types.d.ts 无成员声明且本卡禁补（§2-N），
 * 故单点受控转型、签名对齐 App :434-438 消费形态与 preload。
 */
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { cstDateKey } from '../components/workbenchDisplay';

/** getNtpTime 返回的最小消费面（App 旧代码只读 epochMs/source 两字段） */
interface NtpBridge {
  getNtpTime(): Promise<{ epochMs?: number; source?: string } | null | undefined>;
}

function bridge(): NtpBridge | null {
  if (typeof window === 'undefined' || !window.electronAPI) return null;
  return window.electronAPI as unknown as NtpBridge;
}

export const useClockStore = defineStore('clock', () => {
  /** 当前毫秒时间戳（NTP 校准后每秒自增） */
  const nowEpochMs = ref(Date.now());
  /** 时钟来源标注（'local' / NTP 源名） */
  const ntpSource = ref('local');
  let clockTimer: ReturnType<typeof setInterval> | null = null;
  let ntpRefreshTimer: ReturnType<typeof setInterval> | null = null;

  // Use the same (NTP-synchronised) East-8 date for all day-based calculations.
  // Keeping the date as YYYY-MM-DD also avoids browser timezone/DST differences
  // when hearing_time is stored as a local date-time string.
  // （cstDateKey 唯一出处 = components/workbenchDisplay，这里 import 转发）
  /** 东八区今日 YYYY-MM-DD（日历「即将开庭」过滤等按日计算共用） */
  const todayDateKey = computed(() => cstDateKey(nowEpochMs.value));

  async function syncNtpTime(): Promise<void> {
    try {
      const el = bridge();
      const res = el ? await el.getNtpTime() : null;
      if (res && res.epochMs) {
        nowEpochMs.value = res.epochMs;
        ntpSource.value = res.source || 'local';
      }
    } catch (e) {
      console.error(e);
    }
  }

  /** 启动时钟：初同步 + 1s tick + 每 10 分钟重新与 NTP 校准，防止漂移（逐字 initClock） */
  function start(): void {
    void syncNtpTime();
    if (clockTimer) clearInterval(clockTimer);
    clockTimer = setInterval(() => {
      nowEpochMs.value += 1000;
    }, 1000);
    if (ntpRefreshTimer) clearInterval(ntpRefreshTimer);
    ntpRefreshTimer = setInterval(syncNtpTime, 600000);
  }

  /** 停止时钟：双 timer 全清（App onBeforeUnmount 配对调用，结构上可退订） */
  function stop(): void {
    if (clockTimer) clearInterval(clockTimer);
    if (ntpRefreshTimer) clearInterval(ntpRefreshTimer);
    clockTimer = null;
    ntpRefreshTimer = null;
  }

  return { nowEpochMs, ntpSource, todayDateKey, start, stop, syncNtpTime };
});
