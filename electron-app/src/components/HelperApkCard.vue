<!--
  HelperApkCard（B2/L-C 前端，2026-11-13）：「辅助 APK」信息卡（应用名/包名等标识符
  全部经 display 常量渲染，本注释不复写以免与守卫禁词同源歧义）。
  老机型（如 Android 9）系统通道读不到历史短信/通话记录时，唯一的救援通道是这个
  随包分发的只读 ContentProvider APK；本卡只呈现事实与授权指引。
  红线：
   - 组件零直调 IPC：数据唯一来源 = devices store.capabilities（device:capabilities
     由 store 装载，卡上「刷新」也只走 store.loadCapabilities，绝不碰 electronAPI）；
   - 零判定零措辞自写：四态标签/指引/应用名/包名全部 import rendererUtil/deviceCompatDisplay
     （helperStatusView/helperGrantPath/…，组件内出现标签族字面量即违宪，
     守卫钉 test/components.lcCompatWiring.test.ts）；
   - 无安装/授权按钮：APK 已随包、安装与授权都是用户手机端手动一次性操作，
     工具侧不存在开通口（不伪造可点性＝假元件守卫同门）；
   - 能力口径诚实：B1 provider 只读（只暴露 /sms /calllog /status），
     任务书草稿中「发送短信」与产物不符（manifest 无该权限），卡面按实际能力写
     （helperChannelNote：不发送短信、不录音、不修改设备端数据）。
-->
<template>
  <div class="helper-apk-card">
    <div class="page-header">
      <h3>🔌 辅助 APK（老机型历史读取通道）</h3>
      <el-button size="small" :loading="anyLoading" @click="refreshAll">刷新状态</el-button>
    </div>

    <el-descriptions :column="1" size="small" border class="helper-desc">
      <el-descriptions-item label="应用名">{{ HELPER_APP_NAME }}</el-descriptions-item>
      <el-descriptions-item label="包名">
        <span class="mono">{{ HELPER_PACKAGE_NAME }}</span>
      </el-descriptions-item>
      <el-descriptions-item label="读取能力">{{ helperChannelNote() }}</el-descriptions-item>
      <el-descriptions-item label="授权路径（MIUI）">{{ helperGrantPath() }}</el-descriptions-item>
      <el-descriptions-item label="安装方式">{{ helperInstallNote() }}</el-descriptions-item>
    </el-descriptions>

    <el-table v-if="rows.length > 0" :data="rows" size="small" style="width: 100%; margin-top: 8px;">
      <el-table-column label="设备" min-width="180">
        <template #default="{ row }">
          <span class="status-dot" :class="row.online ? 'online' : 'offline'" />
          <span>{{ row.label }}</span>
        </template>
      </el-table-column>
      <el-table-column label="辅助 APK 状态" min-width="200">
        <template #default="{ row }">
          <el-tooltip v-if="row.view" :content="row.view.guidance" placement="top">
            <el-tag size="small" :type="row.view.type">{{ row.view.text }}</el-tag>
          </el-tooltip>
          <!-- 无 helper 条目（未探测/旧快照）⇒ 中性指路句，绝不落成未安装/待授权（不伪造） -->
          <span v-else class="muted">{{ helperProbeHint() }}</span>
        </template>
      </el-table-column>
      <el-table-column label="读数" min-width="160">
        <template #default="{ row }">
          <span v-if="row.counts" class="muted">{{ row.counts }}</span>
          <span v-else class="muted">—</span>
        </template>
      </el-table-column>
    </el-table>
    <div v-else class="muted helper-empty">{{ helperNoDeviceHint() }}</div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { useDevicesStore } from '../stores/devices';
import { shortCanonicalLabel } from '../deviceIdentity/display';
import {
  HELPER_APP_NAME,
  HELPER_PACKAGE_NAME,
  helperChannelNote,
  helperCountsText,
  helperGrantPath,
  helperInstallNote,
  helperNoDeviceHint,
  helperProbeHint,
  helperStatusView,
  type HelperStatusView,
} from '../rendererUtil/deviceCompatDisplay';

/**
 * 每设备一行：状态投影唯一走 display 的 helperStatusView（四态标签/指引单源）；
 * caps 未装载 ⇒ view=null，模板落「待检测」中性句（helperNoDeviceHint 只在整卡无设备
 * 时用；行级缺证据=helperProbeHint 指路重新检测，绝不渲染成未安装/待授权＝不伪造）。
 * 「刷新状态」只对已装载过能力或有监控的设备重探（refresh=true 经 store，串行纪律
 * 由 store 的在途合流保证），零新 IPC。
 */
const store = useDevicesStore();

interface HelperRow {
  key: string;
  label: string;
  online: boolean;
  view: HelperStatusView | null;
  counts: string;
}

/** 能力缓存键（与 DeviceListPanel/ store 装载口径一致：canonicalId 优先） */
function capsKey(canonicalId: string, activeTransportSerial: string | null): string {
  return canonicalId || activeTransportSerial || '';
}

const rows = computed<HelperRow[]>(() =>
  store.devices.map((d) => {
    const caps = store.capabilities.get(capsKey(d.canonicalId, d.activeTransportSerial)) ?? null;
    const view = helperStatusView(caps?.helper ?? null);
    return {
      key: d.canonicalId,
      label: d.displayName || shortCanonicalLabel(d.canonicalId),
      online: d.online,
      view,
      counts: helperCountsText(caps?.helper ?? null),
    };
  }),
);

const anyLoading = computed(() =>
  store.devices.some((d) => store.capabilitiesLoading[d.canonicalId || d.activeTransportSerial || ''] === true),
);

/** 逐台串行补探（store 内建在途合流/串行扫掠纪律；失败只写 capabilitiesError 不弹断言） */
async function refreshAll(): Promise<void> {
  for (const d of store.devices) {
    if (!d.online) continue;
    const target = capsKey(d.canonicalId, d.activeTransportSerial);
    if (target) await store.loadCapabilities(target, true);
  }
}
</script>

<style scoped>
.helper-apk-card {
  margin-top: 20px;
}
.page-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
}
.page-header h3 {
  margin: 0;
  color: #303133;
}
.mono {
  font-family: var(--el-font-family-monospace, monospace);
}
.muted {
  color: var(--el-text-color-secondary);
}
.helper-empty {
  padding: 8px 0;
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
</style>
