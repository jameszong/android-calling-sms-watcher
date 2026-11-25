<!--
  Ec20Window（EC20 独立窗渲染根，2026-11-25 浮层化改版）：
  renderer.js 在 ?ec20Window=1 时挂本根（非第二个主 App——无侧栏/菜单/11 页）。
  独占窗宽挂 <Ec20Dock standalone>（隐藏折叠与短信跳转——后者跨窗无 tab）。
  设备管理停用/无启用行/持续离线 ⇒ gate 有效可见性变隐 ⇒ 本窗自闭
  （瞬态 absent/重连给有界宽限——见 createEc20FloatGate 口径）。
  短信预填跨窗交接唯一通道 = localStorage EC20_SMS_PREFILL_KEY
  （notification-click 频道只广播主窗口）：挂载消费一次（窗未开时写入的键）＋
  storage 事件监听（窗已开时主窗再写键 → 实时消费）；读后即删防陈旧残留。
-->
<template>
  <div class="ec20-window">
    <Ec20Dock standalone />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, watch } from 'vue';
import Ec20Dock from './Ec20Dock.vue';
import { useEc20Store } from '../stores/ec20';
import { createEc20FloatGate, EC20_SMS_PREFILL_KEY } from '../rendererUtil/ec20Float';
import type { Ec20NotificationClickPayloadLike } from '../rendererUtil/ec20Display';

const store = useEc20Store();

/**
 * 有效可见性唯一入口 = 一个 gate + 一个 computed（不变量同 Ec20FloatIcon：
 * gate 每消费一次计一个 tick）。与主窗图标同语义——offline 宽限后收窗；
 * no-device/disabled 立即收窗。
 */
const gate = createEc20FloatGate();
const effectiveVisible = computed(() => gate.next(store.status, store.devices));

const stopWatchVisible = watch(effectiveVisible, (v, prev) => {
  // 有效判定 true→false（持续缺席/停用/无启用行）⇒ 自闭。
  // prev 为 undefined 的首帧不触发（watch 无 immediate）——初始 false 不会误关。
  if (prev === true && v === false) {
    window.close();
  }
});

/**
 * 消费主窗口交接的短信收件号（读后即删）。复用 dock 既有 notificationClick
 * 预填链（不假造预填能力）。幂等：键为空/no-op；多源（挂载+storage）同走本函数。
 */
function consumeSmsPrefill(): void {
  try {
    const pending = localStorage.getItem(EC20_SMS_PREFILL_KEY);
    if (!pending) return;
    localStorage.removeItem(EC20_SMS_PREFILL_KEY);
    const payload: Ec20NotificationClickPayloadLike = { kind: 'sms', number: pending };
    store.notificationClick = payload; // dock 既有 watch 预填链消费
  } catch {
    /* localStorage 禁用时跳过预填（仍正常开窗） */
  }
}

/**
 * 已开窗口的实时交接：主窗口写键后 ec20:openWindow 只是 focus 既有窗口
 * （不再走 onMounted）——同 origin/分区下 storage 事件把写入推给本窗。
 * 只在 newValue 非空时消费：本窗 removeItem 回写的 storage 事件 newValue=null，
 * 不拦会二次预填陈旧值。
 * ⚠️ storage 事件要求同分区同 origin（dev 同 dev URL / prod 同 file origin，
 * 两窗加载同一渲染产物满足）；若某形态不派发，退回挂载时一次性消费不致命。
 */
function onStorage(e: StorageEvent): void {
  if (e.key === EC20_SMS_PREFILL_KEY && e.newValue) consumeSmsPrefill();
}

/**
 * 热插拔瞬态自愈（2026-11-25，用户实测「断开→手动复联→窗口仍显未检测到模块」）：
 * 窗口最小化/不可见时后台 timer 被 Chromium 节流，5s 轮询可能停跳，快照停在
 * absent。回可见（visibilitychange → !document.hidden）立即重拉 status+devices，
 * 让真实态（ready/重连中/仍缺席）当场覆盖陈旧快照；不伪造 ready——仍缺席
 * 就如实显示 absent/重连提示。
 * A2 卡补齐：窗从未最小化、只是失焦（后台可见）时同样可能被节流/停跳——
 * focus（用户把目光投回窗口的瞬间）也触发同一刷新，手动复插后立刻自愈。
 */
function onVisibilityRefresh(): void {
  if (document.hidden) return;
  void store.refreshStatus();
  void store.refreshDevices();
}

onMounted(() => {
  // 窗未开时写入的预填键（notification-click → 写键 → openWindow 新窗）：挂载即消费。
  consumeSmsPrefill();
  window.addEventListener('storage', onStorage);
  document.addEventListener('visibilitychange', onVisibilityRefresh);
  window.addEventListener('focus', onVisibilityRefresh);

  store.start();
  store.startCallPoll();
  // 设备列表随 store 轮询周期刷新（start() 的 5s tick 同刷 status+list——
  // 跨窗口停用同步唯一通道；不再另起私有 devicesTimer）。
});

onBeforeUnmount(() => {
  stopWatchVisible();
  window.removeEventListener('storage', onStorage);
  document.removeEventListener('visibilitychange', onVisibilityRefresh);
  window.removeEventListener('focus', onVisibilityRefresh);
  store.stopCallPoll();
  store.stop();
});
</script>

<style scoped>
.ec20-window {
  height: 100vh;
  overflow-y: auto;
  padding: 12px;
  background: #f5f6f8;
  box-sizing: border-box;
}
</style>
