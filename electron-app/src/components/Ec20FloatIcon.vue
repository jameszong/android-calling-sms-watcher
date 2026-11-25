<!--
  Ec20FloatIcon（EC20 浮层化改版，2026-11-25）：主窗口内可拖拽的小浮层图标。
  点击经 ec20:openWindow 打开独立 EC20 窗口（store.openWindow 薄转发）；
  无 EC20 / 设备管理全部停用 / 持续离线 ⇒ 图标消失（有效可见性唯一出处
  createEc20FloatGate：offline 有界宽限、no-device/disabled 立即隐）；
  图标变隐时同时关 EC20 独立窗口（store.closeWindow）。
  拖拽几何/默认位/持久化唯一出处 rendererUtil/ec20Float；tooltip/aria-label
  唯一出处 rendererUtil/ec20Display.ec20FloatIconView。组件零本地口径、零直调桥。
-->
<template>
  <div
    v-if="visible"
    ref="iconEl"
    class="ec20-float-icon"
    :style="{ left: `${pos.x}px`, top: `${pos.y}px` }"
    role="button"
    tabindex="0"
    :aria-label="view.ariaLabel"
    @pointerdown="onPointerDown"
    @keydown.enter.prevent="onOpen"
    @keydown.space.prevent="onOpen"
  >
    <el-tooltip :content="view.tooltip" placement="left" :enterable="false">
      <span class="ec20-float-icon-inner">
        <!-- 4G 模块信号格条（inline SVG，零外链资源） -->
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
          <rect x="2" y="12" width="3.2" height="6" rx="0.8" fill="currentColor" />
          <rect x="6.8" y="9" width="3.2" height="9" rx="0.8" fill="currentColor" />
          <rect x="11.6" y="6" width="3.2" height="12" rx="0.8" fill="currentColor" />
          <rect x="16.4" y="3" width="3.2" height="15" rx="0.8" fill="currentColor" />
        </svg>
      </span>
    </el-tooltip>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { useEc20Store } from '../stores/ec20';
import { ec20FloatIconView } from '../rendererUtil/ec20Display';
import {
  EC20_FLOAT_ICON_SIZE,
  EC20_FLOAT_POS_KEY,
  clampFloatPosition,
  createEc20FloatGate,
  defaultFloatPosition,
  parseEc20FloatPos,
  serializeEc20FloatPos,
  type Ec20FloatPos,
} from '../rendererUtil/ec20Float';

const store = useEc20Store();
const iconEl = ref<HTMLElement | null>(null);

/**
 * 有效可见性唯一入口 = 一个 gate + 一个 computed（不变量：gate 每被消费一次
 * 计一个 tick；多消费点会双倍计数、宽限减半——本组件只此一个 computed 调 next）。
 * offline（有启用行但不在线）给有界宽限；no-device/disabled 立即隐。
 */
const gate = createEc20FloatGate();
const visible = computed(() => gate.next(store.status, store.devices));
const view = computed(() => ec20FloatIconView(store.status, store.devices));

/** 图标变隐（gate 有效判定 true→false）⇒ 同时关 EC20 独立窗口（不留孤儿窗）。 */
watch(visible, (v, prev) => {
  if (prev === true && v === false) {
    void store.closeWindow();
  }
});

/* ---------------- 位置：localStorage 持久化 + resize 重钳 ---------------- */
const pos = ref<Ec20FloatPos>({ x: 0, y: 0 });

function viewport(): { w: number; h: number } {
  return { w: window.innerWidth, h: window.innerHeight };
}

function clamp(p: Ec20FloatPos): Ec20FloatPos {
  const { w, h } = viewport();
  return clampFloatPosition(p.x, p.y, w, h, EC20_FLOAT_ICON_SIZE);
}

function persist(): void {
  try {
    localStorage.setItem(EC20_FLOAT_POS_KEY, serializeEc20FloatPos(pos.value));
  } catch {
    /* localStorage 禁用时不持久化（图标仍可用） */
  }
}

function onResize(): void {
  pos.value = clamp(pos.value);
  persist();
}

/* ---------------- 拖拽 vs 点击 ---------------- */
let dragging = false;
let moved = false;
let startX = 0;
let startY = 0;
let originX = 0;
let originY = 0;
const DRAG_THRESHOLD = 5; // px：超过才算拖拽（否则视为点击）

function onPointerMove(e: PointerEvent): void {
  if (!dragging) return;
  const dx = e.clientX - startX;
  const dy = e.clientY - startY;
  if (!moved && Math.hypot(dx, dy) >= DRAG_THRESHOLD) moved = true;
  if (moved) {
    pos.value = clamp({ x: originX + dx, y: originY + dy });
  }
}

function onPointerUp(e: PointerEvent): void {
  if (!dragging) return;
  dragging = false;
  iconEl.value?.releasePointerCapture?.(e.pointerId);
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', onPointerUp);
  if (moved) {
    pos.value = clamp(pos.value);
    persist();
  } else {
    onOpen();
  }
}

function onPointerDown(e: PointerEvent): void {
  if (e.button !== 0) return;
  dragging = true;
  moved = false;
  startX = e.clientX;
  startY = e.clientY;
  originX = pos.value.x;
  originY = pos.value.y;
  iconEl.value?.setPointerCapture?.(e.pointerId);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  e.preventDefault();
}

/* ---------------- 点击开窗 ---------------- */
const opening = ref(false);
async function onOpen(): Promise<void> {
  if (opening.value) return;
  opening.value = true;
  try {
    const r = await store.openWindow();
    if (!r.ok) ElMessage.warning(r.error || '打开 EC20 窗口失败');
  } finally {
    opening.value = false;
  }
}

onMounted(() => {
  const { w, h } = viewport();
  const saved = parseEc20FloatPos(
    typeof localStorage !== 'undefined' ? localStorage.getItem(EC20_FLOAT_POS_KEY) : null,
  );
  pos.value = saved ? clamp(saved) : defaultFloatPosition(w, h, EC20_FLOAT_ICON_SIZE);
  window.addEventListener('resize', onResize);
});
onBeforeUnmount(() => {
  window.removeEventListener('resize', onResize);
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', onPointerUp);
});
</script>

<style scoped>
.ec20-float-icon {
  position: fixed;
  z-index: 3000;
  width: 40px;
  height: 40px;
  border-radius: 50%;
  background: #fff;
  border: 1px solid var(--el-border-color);
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.18);
  cursor: grab;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--el-color-primary);
  user-select: none;
  touch-action: none;
}
.ec20-float-icon:active {
  cursor: grabbing;
}
.ec20-float-icon:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 2px;
}
.ec20-float-icon-inner {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 100%;
}
</style>
