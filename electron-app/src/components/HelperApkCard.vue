<!--
  HelperApkCard（B2/L-C 前端 2026-11-13；B5 初始化引导 2026-11-13）：「辅助 APK」信息卡
  （应用名/包名等标识符全部经 display 常量渲染，本注释不复写以免与守卫禁词同源歧义）。
  老机型（如 Android 9）系统通道读不到历史短信/通话记录时，唯一的救援通道是这个
  随包分发的只读 ContentProvider APK；B5 起本卡把「装 → 授权 → 刷新确认」做成
  PC 侧可发起的引导（工具不静默安装：安装必过 ElMessageBox 确认框，授权必落手机端）。
  红线：
   - 组件零直调 IPC：数据唯一来源 = devices store（capabilities/helperApk；安装/授权页
     两动作也只经 store.installHelper / store.openHelperSettings，绝不碰 electronAPI）；
   - 零判定零措辞自写：四态标签/指引/确认框文面/成功提示/离线禁用句全部 import
     rendererUtil/deviceCompatDisplay（helperStatusView/helperPendingGrantNote/…，
     组件内出现文案族字面量即违宪，守卫钉 test/components.lcCompatWiring.test.ts）；
   - 按钮按 helper 四态**条件渲染**（守卫钉）：安装钮只在 absent（证实未安装）态；
     授权页钮只在 pending（装而未授权）态；ready/unknown 不出现安装/授权入口
     （不伪造可点性＝假元件守卫同门；unknown=无证据，无证据就不给动作）；
   - 能力口径诚实：B1 provider 只读（只暴露 /sms /calllog /status），
     不发送短信、不录音、不修改设备端数据（helperChannelNote）。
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
      <el-descriptions-item label="随包 APK">
        <span class="mono">{{ helperApkInfoText(store.helperApk) }}</span>
      </el-descriptions-item>
    </el-descriptions>

    <el-table v-if="rows.length > 0" :data="rows" size="small" style="width: 100%; margin-top: 8px;">
      <el-table-column label="设备" min-width="180">
        <template #default="{ row }">
          <span class="status-dot" :class="row.online ? 'online' : 'offline'" />
          <span>{{ row.label }}</span>
        </template>
      </el-table-column>
      <el-table-column label="辅助 APK 状态" min-width="220">
        <template #default="{ row }">
          <el-tooltip v-if="row.view" :content="row.view.guidance" placement="top">
            <el-tag size="small" :type="row.view.type">{{ row.view.text }}</el-tag>
          </el-tooltip>
          <!-- 无 helper 条目（未探测/旧快照）⇒ 中性指路句，绝不落成未安装/待授权（不伪造） -->
          <span v-else class="muted">{{ helperProbeHint() }}</span>
          <div v-if="row.actionKey === 'pending'" class="muted helper-pending-note">
            {{ helperPendingGrantNote() }}
          </div>
        </template>
      </el-table-column>
      <el-table-column label="读数" min-width="160">
        <template #default="{ row }">
          <span v-if="row.counts" class="muted">{{ row.counts }}</span>
          <span v-else class="muted">—</span>
        </template>
      </el-table-column>
      <el-table-column label="操作" min-width="300">
        <template #default="{ row }">
          <!-- 安装钮只在 absent 态渲染（后端证实未安装）；确认框文面单源 display -->
          <el-button
            v-if="row.actionKey === 'absent'"
            size="small"
            type="primary"
            :loading="row.busyAction"
            :disabled="!row.online"
            :title="row.online ? '' : helperOfflineDisabledHint()"
            @click="onInstall(row)"
          >安装辅助 APK</el-button>
          <!-- 授权页钮只在 pending 态渲染（装而未授权）；只跳转系统设置，不代点开关 -->
          <el-button
            v-if="row.actionKey === 'pending'"
            size="small"
            :loading="row.busyAction"
            :disabled="!row.online"
            :title="row.online ? '' : helperOfflineDisabledHint()"
            @click="onOpenAuth(row)"
          >打开手机授权页面</el-button>
          <!-- 刷新状态：所有态都有（ready 态唯一动作；unknown 态给重探出口）；离线禁用+说明 -->
          <el-button
            size="small"
            :loading="row.busyProbe"
            :disabled="!row.online"
            :title="row.online ? '' : helperOfflineDisabledHint()"
            @click="refreshRow(row)"
          >刷新状态</el-button>
        </template>
      </el-table-column>
    </el-table>
    <div v-else class="muted helper-empty">{{ helperNoDeviceHint() }}</div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { useDevicesStore } from '../stores/devices';
import { shortCanonicalLabel } from '../deviceIdentity/display';
import {
  HELPER_APP_NAME,
  HELPER_PACKAGE_NAME,
  helperApkInfoText,
  helperChannelNote,
  helperCountsText,
  helperGrantPath,
  helperInstallConfirmMessage,
  helperInstallDoneText,
  helperInstallNote,
  helperNoDeviceHint,
  helperOfflineDisabledHint,
  helperOpenSettingsDoneText,
  helperPendingGrantNote,
  helperProbeHint,
  helperStatusView,
  type HelperStatusKey,
  type HelperStatusView,
} from '../rendererUtil/deviceCompatDisplay';

/**
 * 每设备一行：状态投影唯一走 display 的 helperStatusView（四态标签/指引单源），
 * 操作钮按其 key（ready/pending/absent/unknown）条件渲染——无证据态（helper 缺键
 * 或 unknown）只有「刷新状态」，绝不给安装/授权入口（不伪造状态＝红线）。
 * caps 未装载 ⇒ view=null，模板落中性指路句（helperProbeHint），零新告警。
 */
const store = useDevicesStore();

interface HelperRow {
  /** store 记账键（与 capabilities/capabilitiesLoading/helperBusy 同口径） */
  target: string;
  label: string;
  online: boolean;
  view: HelperStatusView | null;
  /** 四态键（按钮可见性唯一派生输入；null=caps 未装载/旧快照，无 helper 条目） */
  actionKey: HelperStatusKey | null;
  counts: string;
  /** 安装/授权页操作在该设备上的在途态 */
  busyAction: boolean;
  /** 能力重探在途态 */
  busyProbe: boolean;
}

/** 能力缓存键（与 DeviceListPanel/ store 装载口径一致：canonicalId 优先） */
function capsKey(canonicalId: string, activeTransportSerial: string | null): string {
  return canonicalId || activeTransportSerial || '';
}

const rows = computed<HelperRow[]>(() =>
  store.devices.map((d) => {
    const target = capsKey(d.canonicalId, d.activeTransportSerial);
    const caps = store.capabilities.get(target) ?? null;
    const view = helperStatusView(caps?.helper ?? null);
    return {
      target,
      label: d.displayName || shortCanonicalLabel(d.canonicalId),
      online: d.online,
      view,
      actionKey: view?.key ?? null,
      counts: helperCountsText(caps?.helper ?? null),
      busyAction: store.helperBusy[target] === true,
      busyProbe: store.capabilitiesLoading[target] === true,
    };
  }),
);

const anyLoading = computed(
  () =>
    store.devices.some(
      (d) =>
        store.capabilitiesLoading[d.canonicalId || d.activeTransportSerial || ''] === true ||
        store.helperBusy[d.canonicalId || d.activeTransportSerial || ''] === true,
    ) || store.helperApkLoading === true,
);

/** 卡顶「随包 APK」行首挂即读一次（结果/失败原文都进 store.helperApk，失败不弹断言） */
onMounted(() => {
  void store.loadHelperApkInfo();
});

/** 逐台串行补探（store 内建在途合流/串行扫掠纪律；失败只写 capabilitiesError 不弹断言） */
async function refreshAll(): Promise<void> {
  void store.loadHelperApkInfo(true);
  for (const d of store.devices) {
    if (!d.online) continue;
    const target = capsKey(d.canonicalId, d.activeTransportSerial);
    if (target) await store.loadCapabilities(target, true);
  }
}

/** 单台重探能力（各态通用；装载后四态与按钮可见性自动跟随） */
async function refreshRow(row: HelperRow): Promise<void> {
  if (!row.target) return;
  await store.loadCapabilities(row.target, true);
}

/**
 * 安装随包辅助 APK：确认框（文面四事实：本地随包/无 INTERNET/仅读取/改应用列表）先行，
 * 取消静默返回（用户反悔≠错误）；成功 ⇒ store 刷该设备能力 + helperInstallDoneText 提示；
 * 失败 ⇒ ElMessage.error 后端原文（不加工不吞）。
 */
async function onInstall(row: HelperRow): Promise<void> {
  if (!row.target) return;
  try {
    await ElMessageBox.confirm(helperInstallConfirmMessage(), '安装辅助 APK', {
      type: 'warning',
      confirmButtonText: '安装',
      cancelButtonText: '取消',
    });
  } catch {
    return; // 取消：无动作无提示
  }
  const res = await store.installHelper(row.target);
  if (res.ok) {
    ElMessage.success(helperInstallDoneText());
    await store.loadCapabilities(row.target, true);
  } else {
    ElMessage.error(res.error || '安装失败');
  }
}

/** 打开手机端授权设置页：成功提示只转述「已打开」，授权与否以下轮 helper 状态为准 */
async function onOpenAuth(row: HelperRow): Promise<void> {
  if (!row.target) return;
  const res = await store.openHelperSettings(row.target);
  if (res.ok) {
    ElMessage.success(helperOpenSettingsDoneText());
  } else {
    ElMessage.error(res.error || '打开授权页面失败');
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
.helper-pending-note {
  margin-top: 4px;
  font-size: 12px;
  line-height: 1.5;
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
