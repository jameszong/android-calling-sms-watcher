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
        <el-tooltip :content="enableSwitchTooltip" placement="top">
          <span class="ec20-enable">
            <span class="ec20-enable-label">连接</span>
            <el-switch
              :model-value="connEnabled"
              :loading="enableBusy"
              :disabled="enableDisabled"
              @change="onToggleEnabled"
            />
          </span>
        </el-tooltip>
        <el-tooltip :content="gate.reason" placement="top" :disabled="gate.enabled">
          <span>
            <el-button size="small" type="primary" :disabled="!gate.enabled" @click="openWindow">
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
      <el-descriptions-item label="运营商">
        <el-tooltip :content="opBadge.tooltip" placement="top">
          <span class="ec20-op-badge" role="img" :aria-label="`运营商：${opBadge.label}`">
            <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
              <rect x="1" y="1" width="12" height="12" rx="2" fill="none" :stroke="opBadgeColor" stroke-width="1.5" />
              <text
                x="7"
                y="9.5"
                text-anchor="middle"
                font-size="7"
                font-weight="700"
                :fill="opBadgeColor"
              >{{ opBadgeMonogram }}</text>
            </svg>
            <span class="ec20-op-label">{{ opBadge.label }}</span>
          </span>
        </el-tooltip>
      </el-descriptions-item>
      <el-descriptions-item label="信号">
        <el-tooltip :content="signalView.tooltip" placement="top">
          <span class="ec20-signal-icon" role="img" :aria-label="signalView.tooltip">
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <rect
                v-for="i in 4"
                :key="i"
                :x="(i - 1) * 4 + 1"
                :y="14 - i * 3"
                width="3"
                :height="i * 3"
                rx="0.5"
                :fill="i <= signalView.filled ? signalColor : '#dcdfe6'"
              />
            </svg>
            <span class="ec20-signal-label">{{ signalView.label }}</span>
          </span>
        </el-tooltip>
      </el-descriptions-item>
      <el-descriptions-item label="网络注册">
        <el-tooltip :content="regTooltip" placement="top">
          <span class="ec20-reg-dot" role="img" :aria-label="`注册状态：${regDot.label}`">
            <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
              <circle
                cx="4"
                cy="4"
                r="3"
                :fill="regDot.filled ? regColor : 'none'"
                :stroke="regColor"
                stroke-width="1.5"
              />
            </svg>
            <span class="ec20-reg-label">{{ regDot.label }}</span>
          </span>
        </el-tooltip>
      </el-descriptions-item>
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
  ec20OperatorBadge,
  ec20RegistrationDot,
  ec20SignalView,
  ec20StateLabel,
  ec20StateTagType,
} from '../rendererUtil/ec20Display';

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

// 信号/运营商/注册态 视图投影（与 dock 同口径，唯一出处 rendererUtil/ec20Display；
// 原始数值保留在 tooltip——signalView.tooltip/opBadge.tooltip/regDot.label 均含 raw）。
const signalView = computed(() => ec20SignalView(status.value?.signal ?? null, status.value?.signalDbm ?? null));
const signalColor = computed(() => {
  const t = signalView.value.tone;
  if (t === 'success') return 'var(--el-color-success)';
  if (t === 'primary') return 'var(--el-color-primary)';
  if (t === 'warning') return 'var(--el-color-warning)';
  return 'var(--el-color-info)';
});
const regDot = computed(() => ec20RegistrationDot(status.value?.registration ?? null));
// 注册态 tooltip 保留原始枚举 + stat（调试可见，与 dock 诊断区同口径）
const regTooltip = computed(() => {
  const raw = status.value?.registration ?? '—';
  const stat = status.value?.registrationStat;
  return `${regDot.value.label}（raw=${raw}${stat != null ? `, stat=${stat}` : ''}）`;
});
const regColor = computed(() => {
  const t = regDot.value.tone;
  if (t === 'success') return 'var(--el-color-success)';
  if (t === 'warning') return 'var(--el-color-warning)';
  if (t === 'danger') return 'var(--el-color-danger)';
  return 'var(--el-color-info)';
});
const opBadge = computed(() => ec20OperatorBadge(status.value?.operator ?? null));
const opBadgeMonogram = computed(() => {
  const k = opBadge.value.iconKey;
  if (k === 'ct') return 'CT';
  if (k === 'cu') return 'CU';
  if (k === 'cm') return 'CM';
  if (k === 'cbtn') return '广';
  return '?';
});
const opBadgeColor = computed(() => 'var(--el-color-primary)');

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

/* ---------------- 浮层化改版（2026-11-25）：打开面板 → 独立窗；连接开关 ---------------- */

/** 「打开面板」→ 独立 EC20 窗口（store.openWindow 薄转发；不再上抛 App 折叠第三栏）。 */
async function openWindow(): Promise<void> {
  const r = await store.openWindow();
  if (!r.ok) ElMessage.warning(r.error || '打开 EC20 窗口失败');
}

/**
 * 连接开关目标行：只按 status.imeiMasked 在 devices 里解析（完整 IMEI 绝不跨 IPC）。
 * 无活动模块时回落「唯一已登记行」（与后端 resolveEc20EnableTarget 同口径）；
 * 多台且无活动行 → null（开关禁用如实给原因，不任选一台）。
 */
const resolvedRow = computed(() => {
  const masked = (status.value?.imeiMasked ?? '').trim();
  if (masked) return store.devices.find((d) => d.imeiMasked === masked) ?? null;
  return store.devices.length === 1 ? store.devices[0] : null;
});
const connEnabled = computed(() => resolvedRow.value?.enabled === true);
const enableBusy = ref(false);
const enableDisabled = computed(() => resolvedRow.value === null);
const enableSwitchTooltip = computed(() => {
  if (resolvedRow.value === null) {
    return store.devices.length === 0 ? '未发现已登记的 EC20 设备' : '存在多台 EC20 设备，无法判定连接目标';
  }
  return connEnabled.value ? '已连接（点击停用 EC20 服务）' : '已停用（点击启动 EC20 服务）';
});

async function onToggleEnabled(next: boolean | string | number): Promise<void> {
  const enabled = next === true || next === 'true' || next === 1;
  const row = resolvedRow.value;
  if (!row || enableBusy.value) return;
  enableBusy.value = true;
  try {
    const r = await store.setEnabled({ imeiMasked: row.imeiMasked, enabled });
    if (!r.ok) {
      // 失败（含通话中拒绝停用）如实报错；:model-value 绑真实行，视觉自动回到原态（不伪造关态）
      ElMessage.warning(r.error || '操作失败');
    }
  } finally {
    enableBusy.value = false;
  }
}

onMounted(() => {
  store.start();
  // 评审修复：App 可能已 start（幂等 no-op）——挂载必须显式拉一次列表，
  // 否则首次插入/重连后 status 已 ready、devices 仍空，连接开关空挂到下轮 poll。
  void store.refreshDevices();
});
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
  align-items: center;
}
.ec20-enable {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.ec20-enable-label {
  font-size: 12px;
  color: var(--el-text-color-regular);
}
.ec20-caps {
  margin-top: 8px;
}
.ec20-cap-tag {
  margin: 0 6px 2px 0;
}
.ec20-signal-icon,
.ec20-reg-dot,
.ec20-op-badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.ec20-signal-label,
.ec20-reg-label,
.ec20-op-label {
  font-size: 12px;
}
.mono {
  font-family: var(--el-font-family-monospace, monospace);
}
</style>
