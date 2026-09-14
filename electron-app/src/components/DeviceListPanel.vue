<!--
  DeviceListPanel（T4，M1）：物理设备折叠视图。
  一台物理机一行（USB/无线 mDNS/无线 IP 三个 transport 折叠），展开看通道明细；
  pending/未授权设备灰显；监控开关保持手动（D6，识别自动、监控手动）。
  口径文案一律来自 src/deviceIdentity/display.ts，本组件不写判定。
-->
<template>
  <div class="device-list-panel">
    <div class="panel-header">
      <span class="panel-title">物理设备（按身份折叠）</span>
      <el-button size="small" :loading="store.loading" @click="store.refreshNow()">刷新识别</el-button>
    </div>

    <el-alert
      v-if="store.lastError"
      :title="store.lastError"
      type="warning"
      show-icon
      :closable="false"
      style="margin-bottom: 8px;"
    />

    <el-empty v-if="!store.loading && store.devices.length === 0 && store.pending.length === 0"
      description="未发现设备：请用 USB 连接手机并在手机上允许调试，或使用“添加设备”通过无线调试接入" />

    <el-table
      v-if="store.devices.length > 0"
      :data="store.devices"
      size="small"
      row-key="canonicalId"
      :expand-row-keys="expandedCanonicalIds"
      @expand-change="onExpandChange"
    >
      <el-table-column type="expand">
        <template #default="{ row }">
          <div class="transport-detail">
            <div v-for="t in row.transports" :key="t.serial" class="transport-detail-row">
              <el-tag size="small" :type="transportStateTagType(t.state)">
                {{ transportStateLabel(t.state) }}
              </el-tag>
              <el-tag size="small" effect="plain">{{ transportKindLabel(t.kind) }}</el-tag>
              <span class="mono">{{ t.serial }}</span>
              <span v-if="t.endpoint" class="muted">{{ t.endpoint }}</span>
              <span v-if="t.aliases.length" class="muted">别名：{{ t.aliases.join('，') }}</span>
              <span class="muted">
                最近出现：{{ formatRelativeSeenAt(t.lastSeenAt) || '—' }}
              </span>
            </div>
          </div>
        </template>
      </el-table-column>

      <el-table-column label="设备" min-width="220">
        <template #default="{ row }">
          <span class="status-dot" :class="row.online ? 'online' : 'offline'" />
          <span class="device-name">{{ row.displayName || shortCanonicalLabel(row.canonicalId) }}</span>
        </template>
      </el-table-column>

      <el-table-column label="身份" width="100">
        <template #default="{ row }">
          <el-tag v-if="confidenceLabel(row.confidence)" size="small"
            :type="confidenceTagType(row.confidence)">
            {{ confidenceLabel(row.confidence) }}
          </el-tag>
          <span v-else class="muted">—</span>
        </template>
      </el-table-column>

      <el-table-column label="通道" min-width="200">
        <template #default="{ row }">
          <el-tag
            v-for="t in onlineTransports(row)"
            :key="t.serial"
            size="small"
            class="channel-tag"
            :type="t.serial === row.activeTransportSerial ? 'success' : 'info'"
            :effect="t.serial === row.activeTransportSerial ? 'dark' : 'plain'"
          >
            {{ transportKindLabel(t.kind) }}
            <span v-if="t.serial === row.activeTransportSerial">（当前）</span>
          </el-tag>
          <span v-if="!row.online" class="muted">全部离线</span>
        </template>
      </el-table-column>

      <el-table-column label="监控" width="80" align="center">
        <template #default="{ row }">
          <el-switch
            :model-value="isMonitored(row)"
            :disabled="!row.online"
            size="small"
            @change="(v: string | number | boolean) => toggleMonitor(row, v)"
          />
        </template>
      </el-table-column>

      <el-table-column label="选路" width="140">
        <template #default="{ row }">
          <el-select
            :model-value="row.routePreference"
            size="small"
            @change="(v: string | number | boolean | Record<string, unknown>) => changePreference(row, v)"
          >
            <el-option
              v-for="opt in ROUTE_PREFERENCE_OPTIONS"
              :key="opt.value"
              :label="opt.label"
              :value="opt.value"
            />
          </el-select>
        </template>
      </el-table-column>
    </el-table>

    <!-- 待授权 / 身份冲突：见得到但不可用的 transport，灰显区 -->
    <div v-if="store.pending.length > 0" class="pending-zone">
      <div v-for="p in store.pending" :key="p.transportSerial" class="pending-row">
        <el-tag size="small" type="warning">{{ transportKindLabel(p.kind) }}</el-tag>
        <span class="mono muted">{{ p.transportSerial }}</span>
        <span v-if="p.endpoint" class="muted">{{ p.endpoint }}</span>
        <el-tag
          size="small"
          :type="p.reason === 'identity-conflict' ? 'danger' : 'warning'"
          effect="plain"
        >
          {{ pendingReasonLabel(p.reason) }}
        </el-tag>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount } from 'vue';
import { ElMessage } from 'element-plus';
import { useDevicesStore } from '../stores/devices';
import {
  ROUTE_PREFERENCE_OPTIONS,
  confidenceLabel,
  confidenceTagType,
  formatRelativeSeenAt,
  pendingReasonLabel,
  routePreferenceLabel,
  shortCanonicalLabel,
  transportKindLabel,
  transportStateLabel,
  transportStateTagType,
} from '../deviceIdentity/display';
import type { PhysicalDeviceView, TransportSummary } from '../deviceIdentity/transportRegistry';
import type { RoutePreference } from '../deviceIdentity/deviceRepository';

const store = useDevicesStore();

// 展开行的 key（canonicalId 原始字符串数组）。
// CLAUDE.md 铁律：watch 源不得返回新建数组/对象。本组件不使用 watch 维护展开态——
// expand-change 事件直接增删这个字符串数组；设备事件只触发 store.refreshList()，
// 回调里不返回新数组/对象给任何 watcher，杜绝自触发死循环。
const expandedCanonicalIds = ref<string[]>([]);

function onExpandChange(row: PhysicalDeviceView | PhysicalDeviceView[], expandedRows: unknown): void {
  // el-table 单选 expand 回调签名：(row, expandedRowsArray)
  const changedRow = Array.isArray(row) ? row[row.length - 1] : row;
  if (!changedRow) return;
  const isExpanded = Array.isArray(expandedRows)
    ? expandedRows.some((r) => (r as PhysicalDeviceView)?.canonicalId === changedRow.canonicalId)
    : Boolean(expandedRows);
  const idx = expandedCanonicalIds.value.indexOf(changedRow.canonicalId);
  if (isExpanded && idx === -1) expandedCanonicalIds.value.push(changedRow.canonicalId);
  if (!isExpanded && idx !== -1) expandedCanonicalIds.value.splice(idx, 1);
}

function onlineTransports(row: PhysicalDeviceView): TransportSummary[] {
  return row.transports.filter((t) => t.state === 'online' || t.state === 'pending');
}

async function changePreference(row: PhysicalDeviceView, value: string | number | boolean | Record<string, unknown>): Promise<void> {
  const preference = String(value) as RoutePreference;
  const ok = await store.setRoutePreference(row.canonicalId, preference);
  if (ok) {
    ElMessage.success(`已将「${row.displayName || shortCanonicalLabel(row.canonicalId)}」选路改为${routePreferenceLabel(preference)}`);
  } else {
    ElMessage.error('选路偏好保存失败');
  }
}

function isMonitored(row: PhysicalDeviceView): boolean {
  const active = row.activeTransportSerial;
  return active !== null && store.monitoredSerials.has(active);
}

async function toggleMonitor(row: PhysicalDeviceView, enabled: string | number | boolean): Promise<void> {
  if (enabled) {
    const r = await store.startMonitoring(row.canonicalId);
    if (!r.ok) {
      ElMessage.error(r.error || '启动监控失败');
      return;
    }
    ElMessage.success(`已开始监控「${row.displayName || shortCanonicalLabel(row.canonicalId)}」`);
  } else if (row.activeTransportSerial) {
    await store.stopMonitoring(row.canonicalId, row.activeTransportSerial);
    ElMessage.success('已停止监控');
  }
}

let unsubscribe: (() => void) | null = null;

onMounted(async () => {
  await store.syncMonitored();
  await store.refreshList();
  // registry 事件（上线/离线/通道切换/pending）→ 回读折叠视图；
  // 不在组件拼状态，单一数据口径仍是 device:list。
  unsubscribe = window.electronAPI.onDeviceEvent(() => {
    // active serial 可能因故障切换变化，监控状态按 serial 记账（M1），一并回读
    void store.syncMonitored();
    void store.refreshList();
  });
});

onBeforeUnmount(() => {
  unsubscribe?.();
  unsubscribe = null;
});
</script>

<style scoped>
.device-list-panel {
  margin-bottom: 16px;
}
.panel-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
}
.panel-title {
  font-weight: 600;
}
.status-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  margin-right: 6px;
}
.status-dot.online {
  background: var(--el-color-success);
}
.status-dot.offline {
  background: var(--el-color-info);
}
.device-name {
  font-weight: 500;
}
.channel-tag {
  margin-right: 6px;
}
.transport-detail {
  padding: 6px 12px;
  background: var(--el-fill-color-light);
}
.transport-detail-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 3px 0;
}
.pending-zone {
  margin-top: 10px;
  padding: 8px 12px;
  border: 1px dashed var(--el-border-color);
  border-radius: 4px;
  background: var(--el-fill-color-lighter);
}
.pending-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 3px 0;
  opacity: 0.85;
}
.mono {
  font-family: var(--el-font-family-monospace, monospace);
}
.muted {
  color: var(--el-text-color-secondary);
}
</style>
