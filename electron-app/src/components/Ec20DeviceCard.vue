<!--
  Ec20DeviceCard（P1-U1，2026-11-23）：EC20 4G 模块在设备管理页的状态卡。
  与手机同一区块（DevicePage 挂载，DeviceListPanel 之下）；
  状态/SIM/信号/运营商/AT 口/脱敏 IMEI/显示名 + 「打开面板」「重连」。
  文案/判定唯一出处 = rendererUtil/ec20Display.ts；组件零本地口径。
  离线/缺席：按钮禁用并给原因（不伪造可点性）；「屏幕投影」恒不支持。
  通话控制 U1 不做（S3 才落地）——本卡不出任何拨号/接听/挂断元件。
-->
<template>
  <div class="ec20-card">
    <div class="page-header">
      <h3>📶 EC20 4G 模块</h3>
      <div class="ec20-actions">
        <el-tooltip :content="gate.reason" placement="top" :disabled="gate.enabled">
          <span>
            <el-button size="small" type="primary" :disabled="!gate.enabled" @click="emit('open-panel')">
              打开面板
            </el-button>
          </span>
        </el-tooltip>
        <el-button size="small" :loading="reconnecting" @click="reconnect">重连</el-button>
      </div>
    </div>

    <el-alert
      v-if="store.lastError"
      :title="store.lastError"
      type="warning"
      show-icon
      :closable="false"
      style="margin-bottom: 8px;"
    />

    <el-descriptions :column="3" size="small" border>
      <el-descriptions-item label="设备">
        {{ deviceLabel }}
      </el-descriptions-item>
      <el-descriptions-item label="状态">
        <el-tag size="small" :type="stateType">{{ stateText }}</el-tag>
      </el-descriptions-item>
      <el-descriptions-item label="IMEI">
        <span class="mono">{{ status?.imeiMasked ?? '—' }}</span>
      </el-descriptions-item>
      <el-descriptions-item label="本机号码">{{ status?.phone ?? '—' }}</el-descriptions-item>
      <el-descriptions-item label="SIM">{{ status?.sim ?? '未读取' }}</el-descriptions-item>
      <el-descriptions-item label="运营商">{{ status?.operator ?? '—' }}</el-descriptions-item>
      <el-descriptions-item label="信号">{{ ec20SignalText(status?.signal ?? null, status?.signalDbm ?? null) }}</el-descriptions-item>
      <el-descriptions-item label="网络注册">{{ ec20RegistrationLabel(status?.registration ?? null) }}</el-descriptions-item>
      <el-descriptions-item label="AT 口">{{ status?.atPort ?? '—' }}</el-descriptions-item>
    </el-descriptions>

    <div class="ec20-caps">
      <el-tooltip v-for="t in ec20CapabilityTags()" :key="t.key" :content="t.tooltip" placement="top">
        <el-tag size="small" :type="t.type" class="ec20-cap-tag">{{ t.text }}</el-tag>
      </el-tooltip>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { useEc20Store } from '../stores/ec20';
import {
  ec20ActiveDeviceLabel,
  ec20CapabilityTags,
  ec20OpenPanelGate,
  ec20RegistrationLabel,
  ec20SignalText,
  ec20StateLabel,
  ec20StateTagType,
} from '../rendererUtil/ec20Display';

const emit = defineEmits<{
  (e: 'open-panel'): void;
}>();

const store = useEc20Store();

// 当前快照：null = 首拉未达（如实标「检测中」，不伪装 absent——评审核查 P2）；
// 服务缺席后返回合法 status（state=absent/stopped）无需兜底
const status = computed(() => store.status);

const gate = computed(() => ec20OpenPanelGate(status.value));

/** 状态标签：快照未达如实「检测中」（不谎称未检测到模块） */
const stateText = computed(() => (status.value ? ec20StateLabel(status.value.state) : '检测中'));
const stateType = computed(() => (status.value ? ec20StateTagType(status.value.state) : 'info'));

// 设备列标签：唯一出处 ec20ActiveDeviceLabel（status 优先，不拿 devices[0] 顶包）
const deviceLabel = computed(() => ec20ActiveDeviceLabel(status.value, store.devices));

const reconnecting = ref(false);
async function reconnect(): Promise<void> {
  reconnecting.value = true;
  try {
    const r = await store.reconnect();
    if (r.ok) ElMessage.success('EC20 已重新连接');
    else ElMessage.warning(r.error || '重连失败');
  } finally {
    reconnecting.value = false;
  }
}

onMounted(() => store.start());
onBeforeUnmount(() => store.stop());
</script>

<style scoped>
.ec20-card {
  margin-bottom: 16px;
}
.page-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
}
.page-header h3 {
  margin: 0;
  font-size: 15px;
  color: #303133;
}
.ec20-actions {
  display: flex;
  gap: 8px;
}
.ec20-caps {
  margin-top: 8px;
}
.ec20-cap-tag {
  margin: 0 6px 2px 0;
}
.mono {
  font-family: var(--el-font-family-monospace, monospace);
}
</style>
