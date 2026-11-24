<!--
  DevicePage（⑤b，原型屏 8「设备与采集」）：
  topbar（ADB 诊断 / 重新扫描 / ＋无线配对）+ DeviceListPanel 主视图
  + B2 辅助 APK 信息卡 + iPhone 备份导入卡 + 采集事件日志卡。
  （E2：投影入口已迁首页「采集状态」卡，本页不再挂投影控件）
  legacy 裸 serial 表不迁直接删（A 裁决，原型 note①）。
  组件零直调 IPC（不变量 12）：全部经 stores/devices 与 stores/iosImport；
  同步对话框编排留 App.vue（L 裁决），本组件只上抛 @sync/@cancel-sync。
-->
<template>
  <div class="device-page">
    <div class="page-header">
      <h2>设备管理</h2>
      <div class="topbar-actions">
        <el-button size="small" :loading="adbChecking" @click="checkAdb">ADB 诊断</el-button>
        <el-button size="small" :loading="store.loading" @click="rescan">重新扫描</el-button>
        <el-button size="small" type="primary" @click="showConnectDialog = true">＋ 无线配对</el-button>
      </div>
    </div>

    <!-- T4 物理设备折叠视图（主视图）；断开操作在面板行内（⑤b N/屏8） -->
    <DeviceListPanel @sync="(t: string) => emit('sync', t)" @cancel-sync="(t: string) => emit('cancel-sync', t)" />

    <!-- P1-U1：EC20 4G 模块卡（与手机同一区块；「打开面板」上抛 App 展开右侧 EC20 dock） -->
    <Ec20DeviceCard @open-panel="emit('open-ec20-dock')" />

    <!-- B2/L-C：辅助 APK 信息卡——老机型历史读取通道的状态与授权指引（判据/文案单源 display） -->
    <HelperApkCard />

    <!-- ===== iPhone 备份导入卡 ===== -->
    <div class="ios-card">
      <div class="page-header">
        <h3>📱 iPhone 备份导入</h3>
        <el-button type="primary" size="small" @click="openIosWizard">添加 iPhone 备份</el-button>
      </div>
      <el-table v-if="ios.devices.length > 0" :data="ios.devices" stripe size="small" style="width: 100%">
        <el-table-column label="设备" width="180">
          <template #default="{ row }">
            <span v-if="!ios.renamingUdid || ios.renamingUdid !== row.udid">{{ ios.displayLabel(row) }}</span>
            <el-input v-else v-model="ios.renamingName" size="small" @keyup.enter="ios.saveRename(row)" @blur="ios.saveRename(row)" />
          </template>
        </el-table-column>
        <el-table-column label="iOS 版本" width="90">
          <template #default="{ row }">{{ row.ios_version || '-' }}</template>
        </el-table-column>
        <el-table-column label="上次导入" width="160">
          <template #default="{ row }">{{ formatLocaleDateTime(row.last_import_at) }}</template>
        </el-table-column>
        <el-table-column label="短信 / 通话" width="110">
          <template #default="{ row }">{{ row.last_sms_count ?? '-' }} / {{ row.last_call_count ?? '-' }}</template>
        </el-table-column>
        <el-table-column label="操作" min-width="280" align="center">
          <template #default="{ row }">
            <el-button size="small" type="primary" :loading="ios.importingUdid === row.udid" @click="openIosWizardForDevice(row)">导入备份</el-button>
            <el-button size="small" v-if="ios.renamingUdid !== row.udid" @click="ios.startRename(row)">改名</el-button>
            <el-button size="small" type="danger" @click="removeIosDevice(row)">移除</el-button>
          </template>
        </el-table-column>
      </el-table>
      <div v-else style="color:#909399;font-size:13px;padding:8px 0;">
        尚未添加 iPhone 备份。iPhone 不支持实时监听，请在电脑上用 Finder/iTunes 完成备份后，在这里导入。
      </div>
    </div>

    <!-- ===== 采集事件日志卡（M 裁决：数据源 = devices store events） ===== -->
    <div class="events-card">
      <div class="page-header">
        <h3>实时事件</h3>
        <el-button size="small" @click="store.clearEvents()" v-if="store.events.length">清空</el-button>
      </div>
      <el-table :data="store.events" stripe size="small" max-height="250" style="width: 100%">
        <el-table-column prop="time" label="时间" width="170" class-name="mono-cell" />
        <el-table-column prop="type" label="类型" width="110">
          <template #default="{ row }">
            <el-tag size="small" :type="eventTagType(row.type)">{{ row.type }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="设备" width="160">
          <template #default="{ row }">{{ store.labelFor(row.serial) }}</template>
        </el-table-column>
        <el-table-column prop="data" label="数据" show-overflow-tooltip class-name="mono-cell" />
      </el-table>
    </div>

    <!-- ===== 无线连接/配对对话框（迁自 App.vue :465-490；判定已移主进程，O 裁决） ===== -->
    <el-dialog v-model="showConnectDialog" title="添加设备" width="450px">
      <el-form label-width="100px" size="small">
        <el-divider content-position="left">直接连接</el-divider>
        <el-form-item label="IP 地址">
          <el-input v-model="connectForm.ip" placeholder="192.168.1.xxx" />
        </el-form-item>
        <el-form-item label="连接端口">
          <el-input v-model="connectForm.port" placeholder="5555" />
        </el-form-item>
        <el-form-item>
          <el-button type="primary" @click="connectDev" :loading="connecting">连接</el-button>
        </el-form-item>

        <el-divider content-position="left">无线配对</el-divider>
        <el-form-item label="配对端口">
          <el-input v-model="connectForm.pairPort" placeholder="xxxxx" />
        </el-form-item>
        <el-form-item label="配对码">
          <el-input v-model="connectForm.pairCode" placeholder="xxxxxx" />
        </el-form-item>
        <el-form-item>
          <el-button type="primary" @click="pairAndConnect" :loading="connecting">配对并连接</el-button>
        </el-form-item>
      </el-form>
    </el-dialog>

    <!-- ===== iPhone 备份导入向导（迁自 App.vue :492-567；状态机在 iosImport store） ===== -->
    <el-dialog v-model="showIosWizard" title="导入 iPhone 备份" width="640px" :close-on-click-modal="false">
      <el-steps :active="ios.step" finish-status="success" simple style="margin-bottom:18px;">
        <el-step title="定位备份" />
        <el-step title="确认范围" />
        <el-step title="导入进度" />
      </el-steps>

      <div v-if="ios.step === 0">
        <el-form label-width="110px">
          <el-form-item label="备份位置">
            <el-select v-model="ios.backupDir" filterable placeholder="从扫描结果选择，或手动选择文件夹" style="width:100%;">
              <el-option v-for="opt in ios.backupOptions" :key="opt.dir" :label="opt.label" :value="opt.dir" />
            </el-select>
          </el-form-item>
          <el-form-item label="扫描">
            <el-button size="small" :loading="ios.scanning" @click="ios.loadBackupOptions()">重新扫描默认目录</el-button>
            <el-button size="small" @click="ios.selectBackupDir()">手动选择文件夹…</el-button>
          </el-form-item>
          <el-form-item v-if="!ios.backupOptions.length && !ios.backupDir" label="找不到备份？">
            <div style="color:#909399;font-size:12px;line-height:1.8;">
              1) 先用 <b>Finder（macOS）/ iTunes 或 Windows 资源管理器</b> 对 iPhone 做一次备份（建议加密备份）；<br />
              2) 备份默认在 <b>%LOCALAPPDATA%\Apple\MobileSync\Backup</b>，每个 40 位十六进制文件夹是一台设备的备份；<br />
              3) 点“手动选择文件夹”选中那个 40 位设备码文件夹（里面有 Manifest.plist）。
            </div>
          </el-form-item>
          <el-form-item label="备份密码">
            <el-input v-model="ios.password" type="password" show-password placeholder="加密备份时设置的密码" style="width:260px;" />
            <el-checkbox v-model="ios.rememberPw" style="margin-left:12px;">记住密码</el-checkbox>
          </el-form-item>
        </el-form>
        <el-alert v-if="ios.verifyError" :title="ios.verifyError" type="error" :closable="false" style="margin-bottom:8px;" />
        <el-alert v-if="ios.verifyInfo" :title="ios.verifyInfo" type="success" :closable="false" style="margin-bottom:8px;" />
      </div>

      <div v-if="ios.step === 1">
        <el-descriptions :column="1" size="small" border style="margin-bottom:16px;">
          <el-descriptions-item label="备份目录">{{ ios.backupDir }}</el-descriptions-item>
          <el-descriptions-item v-if="ios.verifyInfo" label="数据预览">{{ ios.verifyInfo }}</el-descriptions-item>
        </el-descriptions>
        <el-checkbox v-model="ios.opts.importSms">导入短信 / iMessage（含 MMS 附件）</el-checkbox>
        <div style="height:8px;" />
        <el-checkbox v-model="ios.opts.importCalls">导入通话记录</el-checkbox>
        <div style="height:8px;" />
        <el-checkbox v-model="ios.opts.processCourtLinks">处理短信中的法院文书链接（下载 PDF、识别案号、开庭提醒）</el-checkbox>
        <div style="color:#909399;font-size:12px;margin-top:14px;line-height:1.7;">
          重复数据会自动跳过（按 GUID + 设备去重），可随吋对同一备份重复导入实现增量补导。
        </div>
      </div>

      <div v-if="ios.step === 2">
        <div v-if="!ios.report">
          <el-progress :percentage="ios.progressPct" />
          <div style="color:#909399;font-size:13px;margin-top:10px;">{{ ios.progressText }}</div>
          <el-button type="danger" size="small" style="margin-top:14px;" @click="ios.cancelImport()">取消导入</el-button>
        </div>
        <div v-else>
          <el-descriptions :column="1" size="small" border>
            <el-descriptions-item label="新导入通话">{{ ios.report.calls.inserted }} 条（跳过重复 {{ ios.report.calls.skipped }}）</el-descriptions-item>
            <el-descriptions-item label="新导入短信">{{ ios.report.sms.inserted }} 条（跳过重复 {{ ios.report.sms.skipped }}）</el-descriptions-item>
            <el-descriptions-item label="新导入 MMS">{{ ios.report.mms.inserted }} 条（附件 {{ ios.report.mms.attachments }} 个）</el-descriptions-item>
            <el-descriptions-item v-if="ios.report.cancelled" label="状态">已取消（部分数据已导入）</el-descriptions-item>
            <el-descriptions-item v-if="ios.report.errors && ios.report.errors.length" label="问题">
              <div v-for="(e, i) in ios.report.errors" :key="i" style="color:#f56c6c;">{{ e }}</div>
            </el-descriptions-item>
          </el-descriptions>
        </div>
      </div>

      <template #footer>
        <el-button v-if="ios.step === 1" @click="ios.step = 0">上一步</el-button>
        <el-button v-if="ios.step === 0" type="primary" :disabled="!ios.backupDir || !ios.password" :loading="ios.verifying" @click="ios.verify()">验证并继续</el-button>
        <el-button v-if="ios.step === 1" type="primary" @click="startIosImport">开始导入</el-button>
        <el-button v-if="ios.step === 2 && ios.report" type="primary" @click="closeIosWizard">完成</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { reactive, ref, onMounted } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import DeviceListPanel from './DeviceListPanel.vue';
import Ec20DeviceCard from './Ec20DeviceCard.vue';
import HelperApkCard from './HelperApkCard.vue';
import { useDevicesStore, eventTagType } from '../stores/devices';
import type { IosDeviceRow } from '../stores/iosImport';
import { useIosImportStore } from '../stores/iosImport';
import { useWorkbenchStore } from '../stores/workbench';
import { adbDiagnosticTitle } from '../deviceIdentity/display';
import { formatLocaleDateTime } from '../rendererUtil/format';

// 同步对话框编排留 App.vue（L 裁决）：本组件只透传面板 emit；
// open-ec20-dock 同路上抛（App 展开 EC20 dock 的属主，本页不直接控制 dock 折叠态）。
const emit = defineEmits<{
  (e: 'sync', target: string): void;
  (e: 'cancel-sync', target: string): void;
  (e: 'open-ec20-dock'): void;
}>();

const store = useDevicesStore();
const ios = useIosImportStore();
const workbenchStore = useWorkbenchStore();

// ===== topbar：ADB 诊断 / 重新扫描（口径文案唯一出处 display.ts） =====
const adbChecking = ref(false);
async function checkAdb(): Promise<void> {
  adbChecking.value = true;
  try {
    await store.fetchAdbStatus();
    if (store.adbStatus) {
      ElMessage.warning(adbDiagnosticTitle(store.adbStatus.reason));
    } else {
      ElMessage.success('ADB 服务正常，未发现异常');
    }
  } finally {
    adbChecking.value = false;
  }
}
async function rescan(): Promise<void> {
  await store.refreshNow();
}

// ===== 无线连接/配对（envelope.ok 直用，零字符串嗅探=O 裁决） =====
const showConnectDialog = ref(false);
const connecting = ref(false);
const connectForm = reactive({ ip: '', port: '5555', pairPort: '', pairCode: '' });

async function connectDev(): Promise<void> {
  connecting.value = true;
  const r = await store.connect(`${connectForm.ip}:${connectForm.port}`);
  if (r.ok) {
    ElMessage.success('连接成功');
    showConnectDialog.value = false;
  } else {
    ElMessage.error(`连接失败: ${r.error || '未知错误'}`);
  }
  connecting.value = false;
}

async function pairAndConnect(): Promise<void> {
  connecting.value = true;
  const r = await store.pairAndConnect({
    ip: connectForm.ip,
    port: connectForm.port,
    pairPort: connectForm.pairPort,
    pairCode: connectForm.pairCode,
  });
  if (r.ok) {
    ElMessage.success('配对并连接成功');
    showConnectDialog.value = false;
  } else if (r.stage === 'connect') {
    // 配对成功但连接失败：旧 UI 用 warning（凭据已写入，重试连接即可）
    ElMessage.warning(`配对成功但连接失败: ${r.error}`);
  } else {
    ElMessage.error(`配对失败: ${r.error}`);
  }
  connecting.value = false;
}

// ===== iPhone 导入（状态机在 iosImport store；对话框开合是组件本地弹层态） =====
const showIosWizard = ref(false);

function openIosWizard(): void {
  ios.resetWizard();
  showIosWizard.value = true;
  void ios.loadBackupOptions();
}

async function openIosWizardForDevice(row: IosDeviceRow): Promise<void> {
  ios.resetWizard();
  showIosWizard.value = true;
  await ios.openForDevice(row);
}

async function startIosImport(): Promise<void> {
  const r = await ios.startImport();
  if (r.ok) {
    // 旧 App 语义逐字：导入走法院文书后处理管线 → 工作台整体刷新一次
    void workbenchStore.refreshAll(Date.now());
  }
}

function closeIosWizard(): void {
  showIosWizard.value = false;
  ios.report = null;
}

async function removeIosDevice(row: IosDeviceRow): Promise<void> {
  try {
    await ElMessageBox.confirm(
      `确定移除 iPhone 设备 ${ios.displayLabel(row)}？已导入的通话/短信数据不会被删除。`,
      '移除设备',
      { type: 'warning' },
    );
  } catch {
    return;
  }
  const r = await ios.removeDevice(row);
  if (!r.ok) ElMessage.error(r.error || '移除失败');
}

onMounted(() => {
  void ios.loadDevices();
});
</script>

<style scoped>
.page-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 16px;
}
.page-header h2,
.page-header h3 {
  margin: 0;
  color: #303133;
}
.topbar-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.ios-card,
.events-card {
  margin-top: 20px;
}
/* 屏 8 note：事件日志 monospace */
:deep(.mono-cell .cell) {
  font-family: var(--el-font-family-monospace, monospace);
}
</style>
