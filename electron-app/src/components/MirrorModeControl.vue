<template>
  <div class="mmc" :class="{ 'mmc-compact': compact }">
    <span v-if="!compact" class="mmc-label">📱 投影模式</span>
    <el-select
      v-if="showDeviceSelect"
      v-model="picked"
      size="small"
      class="mmc-select"
      placeholder="投影目标设备"
      :disabled="running || store.mirrorBusy"
    >
      <el-option v-for="d in store.deviceOptions" :key="d.serial" :label="d.label" :value="d.serial" />
    </el-select>
    <el-tooltip :content="tip" placement="bottom">
      <el-button
        size="small"
        :type="running ? 'warning' : 'default'"
        :loading="store.mirrorBusy"
        :disabled="!target"
        @click="onClick"
      >
        {{ running ? '■ 收起投影' : '▶ 投影模式' }}
      </el-button>
    </el-tooltip>
    <span v-if="stateText" class="mmc-state" :class="`mmc-state--${store.mirror.status}`">{{ stateText }}</span>
  </div>
</template>

<script setup lang="ts">
/**
 * 投影模式开关（单实例镜像 + 与录音并存）。
 *
 * 独立成组件而不是在页面里各写一份：首页卡与「通话录音」页工具栏都要有这个开关，
 * 而它的语义（单实例、搬家、不带音频、看门狗）一旦在两处各写一遍文案，
 * 就会像 coverage 那样出现"一处说真话一处说假话"。这里做唯一一份。
 *
 * 逻辑全在 store（`mirrorStart`/`mirrorStop`）与主进程（`mirrorService.ts` 的 MirrorManager），
 * 本组件只管选设备、发指令、如实回显状态。
 */
import { computed, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { useCallRecordingsStore } from '../stores/callRecordings';
import { useDevicesStore } from '../stores/devices';

const props = withDefaults(defineProps<{ compact?: boolean; alignDefault?: string | null }>(), {
  compact: false,
  alignDefault: null,
});

const store = useCallRecordingsStore();
// T11-C：别名映射单一出处，本组件只转发
const devicesStore = useDevicesStore();

/** 投影目标显示名：别名优先；m.deviceName 是旧表快照，仅在 labelFor 未命中时兜底 */
function mirrorDeviceLabel(serial: string | null, snapshotName?: string | null): string {
  if (!serial) return snapshotName || '';
  const aliased = devicesStore.labelFor(serial);
  return aliased !== serial ? aliased : (snapshotName || serial);
}
const picked = ref('');

/** 只有一台设备时不必占位下拉（首页上更紧凑） */
const showDeviceSelect = computed(() => store.deviceOptions.length > 1);
const target = computed<string>(
  () => picked.value || props.alignDefault || store.deviceOptions[0]?.serial || store.mirror.serial || '',
);
const running = computed(() => store.mirror.status === 'running' || store.mirror.status === 'starting');

const stateText = computed(() => {
  const m = store.mirror;
  if (m.status === 'running') return `正在投影 ${mirrorDeviceLabel(m.serial, m.deviceName)}`;
  if (m.status === 'starting') return '正在打开窗口…';
  if (m.status === 'error') return `启动失败：${m.error || '原因见日志'}`;
  // off 也分两种：主动收起 vs 窗口自己没了（看门狗到点 / 被关掉）
  return m.endedReason ? m.endedReason : '';
});

const tip = computed(() =>
  running.value
    ? '收起的只可能是本工具自己开的窗口；你自己另外开的 scrcpy 不会被碰。'
    : '全应用最多一个投影窗口（单实例）：换设备会先收旧窗口再开新的。' +
      '镜像不带音频（--no-audio），不会和录音抢采集通路，通话录音照旧自动进行。' +
      `窗口最迟 ${Math.round(store.mirror.watchdogSec / 3600)} 小时后自动收尾（防孤儿进程）。`,
);

// 用户选了设备后又切走时，别把选择留在一个已经不存在的设备上
watch(
  () => store.deviceOptions,
  (list) => {
    if (picked.value && !list.some((d) => d.serial === picked.value)) picked.value = '';
  },
  { deep: true },
);

async function onClick(): Promise<void> {
  if (store.mirror.status === 'running' || store.mirror.status === 'starting') {
    const r = await store.mirrorStop();
    if (!r.ok) ElMessage.error(r.error || '收起投影失败');
    else ElMessage.success('投影窗口已收起');
    return;
  }
  if (!target.value) {
    ElMessage.warning('没有可选设备：先接上手机并开始监控');
    return;
  }
  const r = await store.mirrorStart(target.value);
  if (!r.ok) {
    ElMessage.error(r.error || '投影启动失败');
    return;
  }
  ElMessage.success(r.alreadyRunning ? '该设备已在投影中（没开第二个窗口）' : '投影窗口已打开，录音不受影响');
}
</script>

<style scoped>
.mmc {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.mmc-label {
  font-size: 13px;
  color: #606266;
}
.mmc-select {
  width: 190px;
}
.mmc-state {
  font-size: 12px;
  color: #909399;
}
.mmc-state--running {
  color: #b88230;
}
.mmc-state--error {
  color: #c45656;
}
.mmc-compact .mmc-select {
  width: 160px;
}
</style>
