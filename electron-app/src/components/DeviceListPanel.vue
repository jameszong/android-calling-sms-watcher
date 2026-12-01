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

    <!-- T2-adb-rescan：ADB 服务诊断提示条（原因文案唯一出处 display.ts）。
         自动 rescan（连续 6 tick 全空）在后台跑；这里给用户一个显式出口。 -->
    <el-alert
      v-if="store.adbStatus"
      :title="adbDiagnosticTitle(store.adbStatus.reason)"
      :type="store.adbStatus.level === 'error' ? 'error' : 'warning'"
      show-icon
      :closable="false"
      style="margin-bottom: 8px;"
    >
      <template #default>
        <div class="adb-diag-row">
          <span v-if="store.adbStatus.detail" class="muted adb-diag-detail">{{ store.adbStatus.detail }}</span>
          <el-button
            size="small"
            type="primary"
            plain
            :loading="store.adbRescanning"
            @click="rescanAdbServer"
          >
            重启 ADB 服务
          </el-button>
        </div>
      </template>
    </el-alert>

    <!-- L-C 页头 alert：仅当**已监控**设备存在实测 unsupported 时出现
         （Android 13 支持机零告警噪音红线）。判定与措辞唯一出处
         rendererUtil/deviceCompatDisplay；不承诺工具侧可开通可修。
         B2（辅助 APK）：短信/话单被系统拒且辅助通道处于待授权/未安装时，
         display 在同一条 alert 里追加逐设备指引行；已授权/够不着（未检测）不出行。 -->
    <el-alert
      v-if="compatNoticeLines.length > 0"
      type="warning"
      show-icon
      :closable="false"
      style="margin-bottom: 8px;"
    >
      <template #title>已监控设备存在「系统限制不可读取」项</template>
      <div v-for="(line, li) in compatNoticeLines" :key="li">{{ line }}</div>
      <div class="compat-alert-note">{{ unsupportedAlertText() }}</div>
    </el-alert>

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
          <el-button link size="small" class="rename-btn" @click="renameDevice(row)">改名</el-button>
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

      <!-- L-C 能力列：三态标签（判定/文案零本地复制，全部出自 deviceCompatDisplay；
           通话录音走 callAudioCapabilityView 合并 MIUI 导入视图）。
           caps 缺失=「未检测」灰显降级，绝不凭空判可用/不可用。 -->
      <el-table-column label="能力" min-width="240">
        <template #default="{ row }">
          <el-tooltip
            v-for="tag in capsTagsFor(row)"
            :key="tag.key"
            :content="tag.tooltip"
            placement="top"
          >
            <el-tag size="small" :type="tag.type" class="cap-tag">{{ tag.text }}</el-tag>
          </el-tooltip>
          <span v-if="capsTagsFor(row).length === 0" class="muted">未检测</span>
          <div v-if="capsErrorText(row)" class="cap-err">{{ capsErrorText(row) }}</div>
          <div class="cap-reprobe">
            <el-tooltip v-if="!row.online" content="设备离线：通道恢复后可重新检测" placement="top">
              <span><el-button link size="small" disabled>重新检测</el-button></span>
            </el-tooltip>
            <el-button
              v-else
              link
              size="small"
              :loading="!!store.capabilitiesLoading[capsKey(row)]"
              @click="reprobeRow(row)"
            >重新检测</el-button>
          </div>
        </template>
      </el-table-column>

      <!-- 2026-12-01 法院签收回执 v2 / A1：本机号码双卡列（ownNumber/ownNumber2，
           显示文案唯一出处 deviceIdentity/display.ts ownNumbersLabel）+ 编辑对话框
           （SIM1/SIM2 双输入 + 「自动读取」按 slotIndex 回填；保存调 store.setOwnNumbers，
           自动读取调 store.autoPhoneNumbers——组件不直调桥层）。
           说明：法院身份核验用；可填两个卡号，核验时依次尝试；留空自动读取/继续签收。 -->
      <el-table-column label="本机号码" min-width="200">
        <template #default="{ row }">
          <span>{{ ownNumbersLabel(row) }}</span>
          <el-button link size="small" class="own-number-btn" @click="editOwnNumber(row)">
            {{ (row.ownNumber || row.ownNumber2) ? '编辑' : '设置' }}
          </el-button>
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
          <el-tooltip :content="routeAutoSwitchHint()" placement="top">
            <div class="route-hint">{{ routeAutoSwitchHintShort() }}</div>
          </el-tooltip>
        </template>
      </el-table-column>

      <!-- T1：历史同步入口（设计方案:198 要求同步按钮以 canonical id 为参数）。
           旧裸表断连时为空 → 按钮不可见的回归在此补齐；进度态来自 store 的
           syncingDevices（target 键 + 事件裸 serial 键并存）。 -->
      <el-table-column label="同步" width="180" align="center">
        <template #default="{ row }">
          <el-tooltip v-if="!row.online && !isSyncing(row)" content="通道不可用，通道恢复后可补同步" placement="top">
            <span><el-button size="small" type="success" disabled>同步历史</el-button></span>
          </el-tooltip>
          <el-button v-else size="small" type="success" :loading="isSyncing(row)"
            @click="emit('sync', row.canonicalId)">同步历史</el-button>
          <el-button v-if="isSyncing(row)" size="small" type="danger" plain
            @click="emit('cancel-sync', row.canonicalId)">取消同步</el-button>
        </template>
      </el-table-column>

      <!-- ⑤b（屏 8 note③）：断开操作（原型「操作=投影/断开」列；投影在 DevicePage
           页面级，单实例不允许逐行复制）。作用于当前 active transport。 -->
      <el-table-column label="操作" width="90" align="center">
        <template #default="{ row }">
          <el-tooltip v-if="!row.activeTransportSerial" content="无在线通道可断" placement="top">
            <span><el-button size="small" type="danger" disabled plain>断开</el-button></span>
          </el-tooltip>
          <el-button v-else size="small" type="danger" plain @click="disconnectRow(row)">断开</el-button>
        </template>
      </el-table-column>
    </el-table>

    <!-- 2026-12-01 v2：本机号码用途说明（法院签收回执卡；双卡口径） -->
    <div class="own-number-note muted">
      「本机号码」用于法院身份核验（签收送达文书时验证后 4 位）；可填两个卡号，核验时依次尝试；留空自动读取/继续签收。
    </div>

    <!-- 2026-12-01 v2 / A1：本机号码编辑对话框（SIM1/SIM2 双输入 + 自动读取） -->
    <el-dialog
      v-model="ownNumDialog"
      :title="`本机号码 · ${ownNumTargetLabel}`"
      width="440px"
      :close-on-click-modal="false"
    >
      <el-form label-width="80px" size="small" @submit.prevent>
        <el-form-item label="SIM1（卡1）">
          <el-input
            v-model="ownNumPrimary"
            placeholder="留空 = 清空/自动读取"
            clearable
          />
        </el-form-item>
        <el-form-item label="SIM2（卡2）">
          <el-input
            v-model="ownNumSecondary"
            placeholder="留空 = 无第二张卡"
            clearable
          />
        </el-form-item>
        <div class="own-num-actions">
          <el-button size="small" :loading="ownNumAutoLoading" @click="autoReadOwnNumbers">
            自动读取
          </el-button>
          <span v-if="ownNumAutoError" class="own-num-err">{{ ownNumAutoError }}</span>
        </div>
        <div class="own-num-hint muted">
          法院身份核验用；可填两个卡号，核验时依次尝试；留空自动读取/继续签收。
        </div>
      </el-form>
      <template #footer>
        <el-button size="small" @click="ownNumDialog = false">取消</el-button>
        <el-button size="small" type="primary" :loading="ownNumSaving" @click="saveOwnNumbers">
          保存
        </el-button>
      </template>
    </el-dialog>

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
import { computed, ref, onMounted, onBeforeUnmount } from 'vue';
// 生命周期：首拉 + onDeviceEvent 订阅已提升到 store（引用计数，App.vue 仪表盘与本组件共享一份订阅）
import { ElMessage, ElMessageBox } from 'element-plus';
import { useDevicesStore } from '../stores/devices';
import {
  capabilityTags,
  unsupportedNoticeLines,
  unsupportedAlertText,
  type CapabilityTagView,
} from '../rendererUtil/deviceCompatDisplay';
import {
  ROUTE_PREFERENCE_OPTIONS,
  adbDiagnosticTitle,
  adbRescanResultLabel,
  autoReadFailLabel,
  confidenceLabel,
  confidenceTagType,
  formatRelativeSeenAt,
  ownNumbersLabel,
  pendingReasonLabel,
  routeAutoSwitchHint,
  routeAutoSwitchHintShort,
  routePreferenceLabel,
  shortCanonicalLabel,
  transportKindLabel,
  transportStateLabel,
  transportStateTagType,
} from '../deviceIdentity/display';
import type { PhysicalDeviceView, TransportSummary } from '../deviceIdentity/transportRegistry';
import type { RoutePreference } from '../deviceIdentity/deviceRepository';

const store = useDevicesStore();

// T1：同步入口只发 canonicalId，对话框编排（打开/标题/取消）留在 App.vue，
// 避免面板与仪表盘各自维护一套同步 UI 状态。
const emit = defineEmits<{
  (e: 'sync', canonicalId: string): void;
  (e: 'cancel-sync', canonicalId: string): void;
}>();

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

/**
 * T11-B2：别名编辑（唯一真源 devices.display_name）。
 * ⑤b（N 裁决红线修复）：IPC 调用收编进 devices store.renameDevice，本组件
 * 只保留 prompt 编排与提示。prompt 的取消按钮 = 恢复默认（传 null，主进程读时
 * 回落到型号兜底）；右上角关闭 = 放弃。留空直接确认同样视为恢复默认。
 */
async function renameDevice(row: PhysicalDeviceView): Promise<void> {
  const current = row.displayName ?? '';
  let input: string | null;
  try {
    const res = await ElMessageBox.prompt('为设备起一个显示名（列表与推送都会用）', `改名 · ${current || shortCanonicalLabel(row.canonicalId)}`, {
      inputValue: current,
      inputPlaceholder: '留空 = 恢复默认名',
      inputValidator: (v: string) => (String(v ?? '').trim().length <= 30 ? true : '别名最长 30 字'),
      confirmButtonText: '保存',
      cancelButtonText: '恢复默认',
      distinguishCancelAndClose: true,
      closeOnClickModal: false,
    });
    input = String(res.value ?? '').trim() || null;
  } catch (action) {
    if (action === 'cancel') input = null; // 恢复默认
    else return; // close / esc：放弃
  }
  const r = await store.renameDevice(row.canonicalId, input);
  if (!r.ok) {
    ElMessage.error(r.error || '别名保存失败');
    return;
  }
  ElMessage.success(input ? `已改名为「${input}」` : '已恢复默认名');
}

/**
 * 2026-12-01 法院签收回执 v2 / A1：本机号码编辑对话框（双卡）。
 * 唯一写口 store.setOwnNumbers(deviceId, primary, secondary)，留空=清空；
 * 「自动读取」调 store.autoPhoneNumbers 按 slotIndex（0/1）回填两框，
 * 无/多余槽位忽略；失败提示走 display.autoReadFailLabel（文案唯一出处）。
 * 组件不直调桥层；说明文案在对话框内与模板底部 own-number-note 行。
 */
const ownNumDialog = ref(false);
const ownNumTarget = ref<PhysicalDeviceView | null>(null);
const ownNumTargetLabel = ref('');
const ownNumPrimary = ref('');
const ownNumSecondary = ref('');
const ownNumAutoLoading = ref(false);
const ownNumAutoError = ref('');
const ownNumSaving = ref(false);

function editOwnNumber(row: PhysicalDeviceView): void {
  ownNumTarget.value = row;
  ownNumTargetLabel.value = row.displayName || shortCanonicalLabel(row.canonicalId);
  ownNumPrimary.value = row.ownNumber ?? '';
  ownNumSecondary.value = row.ownNumber2 ?? '';
  ownNumAutoError.value = '';
  ownNumDialog.value = true;
}

async function autoReadOwnNumbers(): Promise<void> {
  const target = ownNumTarget.value;
  if (!target || ownNumAutoLoading.value) return;
  ownNumAutoLoading.value = true;
  ownNumAutoError.value = '';
  try {
    const r = await store.autoPhoneNumbers(target.canonicalId);
    if (!r.ok) {
      ownNumAutoError.value = autoReadFailLabel(r.error);
      return;
    }
    const numbers = r.numbers ?? [];
    if (numbers.length === 0) {
      ownNumAutoError.value = autoReadFailLabel(null);
      return;
    }
    for (const n of numbers) {
      if (n.slotIndex === 0) ownNumPrimary.value = n.number;
      else if (n.slotIndex === 1) ownNumSecondary.value = n.number;
      // slotIndex 0/1 之外的副卡不自动回填（避免错配卡位，可手填）
    }
    ElMessage.success(`已读取 ${numbers.length} 个号码`);
  } finally {
    ownNumAutoLoading.value = false;
  }
}

async function saveOwnNumbers(): Promise<void> {
  const target = ownNumTarget.value;
  if (!target || ownNumSaving.value) return;
  ownNumSaving.value = true;
  try {
    const primary = ownNumPrimary.value.trim() || null;
    const secondary = ownNumSecondary.value.trim() || null;
    const r = await store.setOwnNumbers(target.canonicalId, primary, secondary);
    if (!r.ok) {
      ElMessage.error(r.error || '本机号码保存失败');
      return;
    }
    ElMessage.success(primary || secondary ? '本机号码已保存' : '已清空本机号码');
    ownNumDialog.value = false;
  } finally {
    ownNumSaving.value = false;
  }
}

/** ⑤b（屏 8）：断开当前 active transport（成功判定在主进程，envelope.ok 直用） */
async function disconnectRow(row: PhysicalDeviceView): Promise<void> {
  const target = row.activeTransportSerial;
  if (!target) return;
  const r = await store.disconnect(target);
  if (r.ok) ElMessage.success(`已断开「${row.displayName || shortCanonicalLabel(row.canonicalId)}」的当前通道`);
  else ElMessage.error(r.error || '断开失败');
}

function isMonitored(row: PhysicalDeviceView): boolean {
  // T5b2：监控灯按物理设备记账（保活态 active 为 null 也保持亮）
  return store.monitoredPhysical.has(row.canonicalId);
}

/** T1：该物理设备是否有同步在进行（store 键 = canonicalId） */
function isSyncing(row: PhysicalDeviceView): boolean {
  return store.syncingDevices.has(row.canonicalId);
}

/* ===== L-C 能力列：键与投影（判定零本地复制，全部转发 deviceCompatDisplay） ===== */

/** 能力缓存键（与 store 装载口径一致：canonicalId 优先，退化裸 active serial） */
function capsKey(row: PhysicalDeviceView): string {
  return row.canonicalId || row.activeTransportSerial || '';
}

/** 行能力标签（caps 缺失 ⇒ 空数组 ⇒ 模板灰显「未检测」，不凭空判可用） */
function capsTagsFor(row: PhysicalDeviceView): CapabilityTagView[] {
  return capabilityTags(store.capabilities.get(capsKey(row))) ?? [];
}

/** 行最近一次检测错误（成功回填即清；旧缓存标签保留，失败不谎报为空） */
function capsErrorText(row: PhysicalDeviceView): string {
  const e = store.capabilitiesError[capsKey(row)];
  return e ? `检测失败：${e}` : '';
}

/** 页头 alert：仅已监控设备产行（unknown/supported 不产行＝零噪音红线） */
const compatNoticeLines = computed(() =>
  unsupportedNoticeLines(
    store.devices
      .filter((d) => isMonitored(d))
      .map((d) => ({
        label: d.displayName || shortCanonicalLabel(d.canonicalId),
        caps: store.capabilities.get(capsKey(d)) ?? null,
      })),
  ),
);

/** 「重新检测」：refresh=true 强制重探；失败就地 warning（成功反馈=标签刷新本身） */
async function reprobeRow(row: PhysicalDeviceView): Promise<void> {
  const target = capsKey(row);
  if (!target) return;
  await store.loadCapabilities(target, true);
  const err = store.capabilitiesError[target];
  if (err) ElMessage.warning(`能力重新检测失败：${err}`);
}

async function toggleMonitor(row: PhysicalDeviceView, enabled: string | number | boolean): Promise<void> {
  if (enabled) {
    const r = await store.startMonitoring(row.canonicalId);
    if (!r.ok) {
      ElMessage.error(r.error || '启动监控失败');
      return;
    }
    ElMessage.success(`已开始监控「${row.displayName || shortCanonicalLabel(row.canonicalId)}」`);
  } else {
    // T5b2：保活态 activeTransportSerial 为 null 也必须能停（按 canonicalId 停）
    await store.stopMonitoring(row.canonicalId);
    ElMessage.success('已停止监控');
  }
}

/**
 * T2-adb-rescan：「重启 ADB 服务」按钮。结果提示文案走 display.ts
 * （adbRescanResultLabel，唯一出处）；失败不弹 error 打断，用 warning
 * 更贴合“稍后可重试”的守卫阻止语义。
 */
async function rescanAdbServer(): Promise<void> {
  const r = await store.rescanAdb();
  ElMessage({ type: r.ok ? 'success' : 'warning', message: adbRescanResultLabel(r) });
}

// ADB 诊断轮询：设备事件只在状态**变化**时推送，「首连被错过」恰好全程无事件，
// 提示条必须靠低频轮询才能出现；面板卸载即停，不做全局定时器。
let adbPollTimer: ReturnType<typeof setInterval> | null = null;

onMounted(() => {
  store.init();
  void store.fetchAdbStatus();
  adbPollTimer = setInterval(() => {
    void store.fetchAdbStatus();
  }, 10_000);
});

onBeforeUnmount(() => {
  if (adbPollTimer !== null) {
    clearInterval(adbPollTimer);
    adbPollTimer = null;
  }
  store.release();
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
.rename-btn {
  margin-left: 6px;
  vertical-align: baseline;
}
.channel-tag {
  margin-right: 6px;
}
/* L-C 能力列 */
.cap-tag {
  margin: 0 6px 2px 0;
}
.cap-err {
  font-size: 11px;
  line-height: 1.4;
  color: var(--el-color-warning);
  word-break: break-all;
}
.cap-reprobe {
  margin-top: 2px;
}
.compat-alert-note {
  margin-top: 4px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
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
.adb-diag-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 4px;
}
.adb-diag-detail {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
.route-hint {
  margin-top: 2px;
  font-size: 11px;
  line-height: 1.3;
  color: var(--el-text-color-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  cursor: default;
}
/* 2026-12-01：本机号码列与说明行 */
.own-number-btn {
  margin-left: 6px;
  vertical-align: baseline;
}
.own-number-note {
  margin-top: 8px;
  font-size: 12px;
  line-height: 1.5;
}
/* 2026-12-01 v2 / A1：本机号码编辑对话框（自动读取行 + 失败提示 + 说明行） */
.own-num-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 2px 0 6px 80px;
}
.own-num-err {
  color: var(--el-color-warning);
  font-size: 12px;
  line-height: 1.4;
}
.own-num-hint {
  margin-left: 80px;
  font-size: 12px;
  line-height: 1.5;
}
</style>
