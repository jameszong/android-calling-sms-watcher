<template>
  <div class="mmc" :class="{ 'mmc-compact': compact }">
    <span v-if="!compact" class="mmc-label">📱 投影模式</span>
    <el-select
      v-if="showDeviceSelect"
      v-model="picked"
      size="small"
      class="mmc-select"
      placeholder="投影目标设备"
      :disabled="store.mirrorBusy"
    >
      <el-option v-for="d in candidates" :key="d.serial" :label="d.label" :value="d.serial" />
    </el-select>
    <!-- 恰好一台候选：不占下拉位但如实报设备名（E2：0 台不给假按钮、1 台不藏名字） -->
    <span v-else-if="singleCandidate" class="mmc-single" :title="singleCandidate.serial">{{ singleCandidate.label }}</span>
    <el-tooltip :content="tip" placement="bottom">
      <el-button
        size="small"
        :type="running ? 'warning' : 'default'"
        :loading="store.mirrorBusy"
        :disabled="buttonDisabled"
        @click="onClick"
      >
        {{ buttonText }}
      </el-button>
    </el-tooltip>
    <!-- 运行中且用户另选了设备：给显式「切换到该设备」入口（后端单实例搬家，失败回退） -->
    <el-button
      v-if="switchVisible"
      size="small"
      type="primary"
      plain
      :loading="store.mirrorBusy"
      @click="onSwitch"
    >
      切换到该设备
    </el-button>
    <span v-if="stateText" class="mmc-state" :class="`mmc-state--${store.mirror.status}`">{{ stateText }}</span>
  </div>
</template>

<script setup lang="ts">
/**
 * 投影模式开关（单实例镜像 + 与录音并存）。
 *
 * 独立成组件而不是在页面里各写一份：首页「采集状态」卡与「通话录音」页工具栏
 * 都要有这个开关，而它的语义（单实例、搬家、不带音频、看门狗）一旦在两处各写
 * 一遍文案，就会像 coverage 那样出现"一处说真话一处说假话"。这里做唯一一份。
 *
 * E2（2026-11-16）：候选设备改从 devices store 的 PhysicalDeviceView 派生
 * （online && activeTransportSerial，纯函数 mirrorCandidates 唯一出处）——
 * 旧口径录音域设备下拉含离线/历史设备（查询筛选语义），拿来当投影候选
 * 会列出根本起不了 scrcpy 的设备。
 *
 * 逻辑全在 store（`mirrorStart`/`mirrorStop`）与主进程（`mirrorService.ts` 的
 * MirrorManager），本组件只管选设备、发指令、如实回显状态。
 */
import { computed, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { useCallRecordingsStore } from '../stores/callRecordings';
import { useDevicesStore } from '../stores/devices';
import { MIRROR_COMPAT_NOTE, mirrorCandidates, mirrorRunningLabel } from '../rendererUtil/mirrorDisplay';

const props = withDefaults(defineProps<{ compact?: boolean; alignDefault?: string | null }>(), {
  compact: false,
  alignDefault: null,
});

const store = useCallRecordingsStore();
// T11-C：别名映射单一出处，本组件只转发
const devicesStore = useDevicesStore();

const picked = ref('');

/** E2：候选 = 在线物理设备的 active transport（零离线/历史行） */
const candidates = computed(() => mirrorCandidates(devicesStore.devices, devicesStore.labelFor));

/** 只有一台设备时不必占位下拉（首页上更紧凑），但设备名要显示 */
const showDeviceSelect = computed(() => candidates.value.length > 1);
const singleCandidate = computed(() => (candidates.value.length === 1 ? candidates.value[0] : null));

/** 当前投影 serial（running/starting 时必非空） */
const mirrorSerial = computed(() => store.mirror.serial || '');
const running = computed(() => store.mirror.status === 'running' || store.mirror.status === 'starting');

/**
 * 目标 serial：用户手选 > 当前投影 > alignDefault（录音页筛选对齐）> 首候选。
 * 当前投影优先于候选首项——正在投 A 时不能默认把目标写成 B。
 */
const target = computed<string>(
  () => picked.value || mirrorSerial.value || props.alignDefault || candidates.value[0]?.serial || '',
);

/** 用户选了一台「非当前投影」的设备 ⇒ 出现「切换到该设备」入口 */
const switchVisible = computed(
  () => running.value && !!picked.value && picked.value !== mirrorSerial.value,
);

/** 0 候选：按钮禁用但必须给出真实原因（不是假按钮） */
const buttonDisabled = computed(() => {
  if (store.mirrorBusy) return true;
  if (running.value) return false; // 运行中按钮=收起，恒可点
  return !target.value; // 无候选且无目标（0 台在线设备）
});

const buttonText = computed(() => {
  if (running.value) return '■ 收起投影';
  return '▶ 投影模式';
});

const stateText = computed(() => {
  const m = store.mirror;
  if (m.status === 'running') {
    // 投影中的设备已离线/不在候选也要如实显示（标注离线），不得装成还在线
    return `正在投影 ${mirrorRunningLabel(m.serial || '', candidates.value, devicesStore.labelFor)}`;
  }
  if (m.status === 'starting') return '正在打开窗口…';
  if (m.status === 'error') return `启动失败：${m.error || '原因见日志'}`;
  // off 也分两种：主动收起 vs 窗口自己没了（看门狗到点 / 被关掉）
  return m.endedReason ? m.endedReason : '';
});

const tip = computed(() => {
  if (running.value) {
    return '收起的只可能是本工具自己开的窗口；你自己另外开的 scrcpy 不会被碰。';
  }
  if (candidates.value.length === 0 && !mirrorSerial.value) {
    return '没有可投影的在线设备：先接上手机（USB 或 adb 无线）并完成识别。';
  }
  return (
    '全应用最多一个投影窗口（单实例）：换设备会先收旧窗口再开新的。' +
    `${MIRROR_COMPAT_NOTE}。` +
    `窗口最迟 ${Math.round(store.mirror.watchdogSec / 3600)} 小时后自动收尾（防孤儿进程）。`
  );
});

// 用户选了设备后又切走时，别把选择留在一个已经不在候选里的设备上
// （当前投影 serial 本身不在候选不清理——picked 只在用户显式选择后才有值）
watch(
  () => candidates.value.map((c) => c.serial).join('|'),
  () => {
    if (picked.value && !candidates.value.some((d) => d.serial === picked.value)) picked.value = '';
  },
);

async function onClick(): Promise<void> {
  if (store.mirror.status === 'running' || store.mirror.status === 'starting') {
    const r = await store.mirrorStop();
    if (!r.ok) ElMessage.error(r.error || '收起投影失败');
    else ElMessage.success('投影窗口已收起');
    return;
  }
  if (!target.value) {
    ElMessage.warning('没有可选设备：先接上手机并完成识别');
    return;
  }
  const r = await store.mirrorStart(target.value);
  if (!r.ok) {
    ElMessage.error(r.error || '投影启动失败');
    return;
  }
  ElMessage.success(r.alreadyRunning ? '该设备已在投影中（没开第二个窗口）' : '投影窗口已打开，录音不受影响');
}

/** 「切换到该设备」：后端单实例搬家（先收旧再开新，失败回退原设备） */
async function onSwitch(): Promise<void> {
  const serial = picked.value;
  if (!serial || serial === mirrorSerial.value) return;
  const r = await store.mirrorStart(serial);
  if (!r.ok) {
    ElMessage.error(r.error || '切换投影设备失败');
    return;
  }
  picked.value = '';
  ElMessage.success('投影窗口已切换（旧窗口由本工具收起）');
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
.mmc-single {
  font-size: 12px;
  color: #606266;
  max-width: 200px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
