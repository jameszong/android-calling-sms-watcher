<template>
  <el-container class="app-container">
    <!-- Sidebar -->
    <el-aside width="200px" class="app-aside">
      <div class="app-logo">
        <h3>Android Monitor</h3>
      </div>
      <el-menu :default-active="activeTab" @select="onMenuSelect" class="app-menu" :default-openeds="settingsOpen">
        <el-menu-item index="dashboard">
          <span>🏠 首页</span>
        </el-menu-item>
        <!-- ④b：通信组导航（原四个平级项收进子菜单；index 值不变，activeTab 语义不动） -->
        <el-sub-menu index="comm-group">
          <template #title><span>📡 通信记录</span></template>
          <el-menu-item index="calls"><span>📞 通话记录</span></el-menu-item>
          <el-menu-item index="sms"><span>💬 短信记录</span></el-menu-item>
          <el-menu-item index="mms"><span>📷 彩信记录</span></el-menu-item>
          <el-menu-item index="call-recordings"><span>🎙️ 通话录音</span></el-menu-item>
        </el-sub-menu>
        <el-menu-item index="court-docs">
          <!-- ③b：badge＝未识别案号数（documents:count {unlinked:true}，与文书库页/工作台卡同一出处） -->
          <span>⚖️ 文书库
            <el-badge
              v-if="documentsStore.badgeUnlinked"
              :value="documentsStore.badgeUnlinked"
              :max="999"
              class="menu-badge"
            />
          </span>
        </el-menu-item>
        <el-menu-item index="cases">
          <span>📁 案件</span>
        </el-menu-item>
        <!-- ③b：「批量下载」独立页并入文书库页的批量下载工具对话框（DocumentsPage），菜单去重 -->
        <el-menu-item index="court-calendar">
          <span>📅 开庭日历</span>
        </el-menu-item>
        <!-- ⑤b（§5.2.4）：子菜单 6→3；rules/ai-config/call-audio-settings 收进
             SettingsPage 分仓（F/G/B 裁决），录音设置经设置页仓进入 -->
        <el-sub-menu index="settings-group">
          <template #title><span>⚙️ 设置</span></template>
          <el-menu-item index="devices"><span>📱 设备管理</span></el-menu-item>
          <el-menu-item index="settings"><span>⚙️ 设置</span></el-menu-item>
          <el-menu-item index="court-library"><span>🏛️ 法院库</span></el-menu-item>
        </el-sub-menu>
      </el-menu>
    </el-aside>

    <!-- Main Content -->
    <el-main class="app-main">

      <!-- ===== 首页工作台（切片②b：整屏替换旧仪表盘；导航意图上抛，切页仍归 activeTab）
           ②b 收口修复（Tom P0-1）：与其它页同款 v-show 包裹——visible prop 只驱动取数
           watch、不控渲染，缺包裹时整屏常驻叠加在所有 tab 之上。 -->
      <div v-show="activeTab === 'dashboard'">
        <WorkbenchPage
          :visible="activeTab === 'dashboard'"
          :now-epoch-ms="nowEpochMs"
          :clock-source="ntpSource"
          @navigate="onWbNavigate"
        />
      </div>

      <!-- ===== 设备管理（⑤b：整屏迁 DevicePage.vue——屏 8 topbar/DeviceListPanel/
           iPhone 导入卡/事件日志卡；legacy 裸 serial 表按 A 裁决删除不迁。
           同步对话框编排留本文件（L 裁决），DevicePage 只上抛 @sync/@cancel-sync） ===== -->
      <div v-show="activeTab === 'devices'">
        <DevicePage @sync="startSyncDevice" @cancel-sync="cancelSyncDevice" />
      </div>

      <!-- ===== 通话记录（④b：整屏迁 CallsPage.vue；v-show 包装留属主 App——②b P0 教训。
           eventHooks＝App 的「通话状态」事件流 UI 副作用注入（取数刷新已在 calls store attach 内）） ===== -->
      <div v-show="activeTab === 'calls'">
        <CallsPage :event-hooks="{ onCallStateChanged: onCallStateChangedUi }" />
      </div>

      <!-- ===== 短信记录（④b：整屏迁 SmsPage.vue；「本案文书」dialog/搜索/分组/pin/身份卡
           全部随页面走 stores/sms，取数刷新与 court-docs-arrived/sync-completed 事件亦在 store 内） ===== -->
      <div v-show="activeTab === 'sms'">
        <SmsPage :event-hooks="{ onSmsArrived: onSmsArrivedUi }" @navigate="onWbNavigate" />
      </div>

      <!-- ===== 彩信记录（④b：整屏迁 MmsPage.vue，附件 dialog 随页走 stores/mms 新契约） ===== -->
      <div v-show="activeTab === 'mms'">
        <MmsPage :event-hooks="{ onMmsArrived: onMmsArrivedUi }" />
      </div>

      <!-- ===== 文书库（③b：整页迁至 DocumentsPage.vue，App 只留 v-show 包装——②b P0 教训：包装在本属主处） ===== -->
      <div v-show="activeTab === 'court-docs'">
        <DocumentsPage :visible="activeTab === 'court-docs'" @navigate="onWbNavigate" />
      </div>

      <!-- ===== 案件（文书卷宗 / 时间线 / 一键归档）===== -->
      <div v-show="activeTab === 'cases'">
        <CasesPage />
      </div>

      <!-- ===== 法院库（C 裁决：保持独立子菜单，不进 SettingsPage） ===== -->
      <div v-show="activeTab === 'court-library'">
        <CourtLibrary />
      </div>

      <!-- ===== 通话录音（ADB 采集 + 云端转写 + 人工归案）；录音设置已并入
           SettingsPage「通话录音采集」仓（B 裁决，call-audio-settings tab 删） ===== -->
      <div v-show="activeTab === 'call-recordings'">
        <CallRecordingsPage />
      </div>

      <!-- ===== 开庭日历 ===== -->
      <div v-show="activeTab === 'court-calendar'">
        <div class="page-header">
          <h2>开庭日历</h2>
          <div style="display:flex;gap:8px;">
            <el-button size="small" @click="openPdfImport" :loading="aiExtracting">从 PDF 导入</el-button>
            <el-button size="small" @click="pushAllHearings" :loading="pushingAll" type="warning">同步到企业微信</el-button>
            <el-button type="primary" size="small" @click="openAddHearing">新建开庭</el-button>
          </div>
        </div>

        <div style="display:flex;gap:16px;height:calc(100vh - 140px);overflow:hidden;">
          <!-- Calendar Panel -->
          <div style="flex:1 1 0;min-width:0;overflow-y:auto;">
            <el-calendar v-model="calendarDate" @change="onCalendarMonthChange">
              <template #date-cell="{ data }">
                <div @click.stop="onCalendarDateClick(data)" style="cursor:pointer;position:relative;">
                  <span>{{ data.day.split('-').slice(2).join('-') }}</span>
                  <span v-if="hearingDates.has(data.day)" style="position:absolute;bottom:2px;left:50%;transform:translateX(-50%);width:6px;height:6px;border-radius:50%;background:#409eff;display:inline-block;"></span>
                </div>
              </template>
            </el-calendar>
          </div>

          <!-- Hearing List Panel -->
          <div style="flex:1 1 0;min-width:0;overflow-y:auto;border-left:1px solid #ebeef5;padding-left:16px;">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
              <h3 style="margin:0;">
                {{ hearingFilter === 'upcoming' ? '近期开庭' : hearingFilter === 'date' ? '当日开庭' : '全部开庭' }}
                <el-tag size="small" type="info" style="margin-left:6px;">{{ filteredHearings.length }}</el-tag>
              </h3>
              <el-button-group size="small">
                <el-button :type="hearingFilter === 'upcoming' ? 'primary' : ''" @click="setHearingFilter('upcoming')">即将开庭</el-button>
                <el-button :type="hearingFilter === 'all' ? 'primary' : ''" @click="setHearingFilter('all')">全部</el-button>
              </el-button-group>
            </div>

            <el-empty v-if="filteredHearings.length === 0" description="暂无开庭安排" />

            <div v-for="h in filteredHearings" :key="h.id" style="margin-bottom:10px;">
              <el-card shadow="hover" :body-style="{ padding: '12px 16px' }">
                <div style="display:flex;justify-content:space-between;align-items:flex-start;">
                  <div style="flex:1;">
                    <div style="font-weight:bold;font-size:15px;margin-bottom:4px;">{{ h.court_name }}</div>
                    <div style="color:#409eff;font-size:13px;margin-bottom:4px;">{{ h.case_number }}</div>
                    <div style="font-size:13px;color:#303133;margin-bottom:2px;">
                      🕐 {{ formatHearingTime(h.hearing_time) }}
                    </div>
                    <div v-if="h.hearing_location" style="font-size:13px;color:#606266;">
                      📍 {{ h.hearing_location }}
                    </div>
                    <div v-if="h.notes" style="font-size:12px;color:#909399;margin-top:4px;">{{ h.notes }}</div>
                    <div v-if="h.source_type !== 'manual'" style="font-size:11px;color:#c0c4cc;margin-top:4px;">
                      来源: {{ h.source_type === 'pdf_ai' ? 'AI提取' : 'OCR提取' }}
                    </div>
                    <div v-if="hearingSubpoenaDocs(h).length > 0 || h.source_pdf_path" style="margin-top:6px;display:flex;flex-wrap:wrap;gap:6px;">
                      <el-tag
                        v-for="d in hearingSubpoenaDocs(h)"
                        :key="d.id"
                        size="small"
                        type="warning"
                        style="cursor:pointer;"
                        @click="openFilePath(d.file_path)"
                      >
                        📄 传票 · {{ docFileName(d.file_path) }}
                      </el-tag>
                      <el-tag
                        v-if="h.source_pdf_path"
                        size="small"
                        type="danger"
                        style="cursor:pointer;"
                        @click="openFilePath(h.source_pdf_path)"
                      >
                        📎 关联PDF · {{ docFileName(h.source_pdf_path) }}
                      </el-tag>
                    </div>
                  </div>
                  <div style="display:flex;flex-direction:column;gap:4px;margin-left:12px;">
                    <el-button size="small" @click="editHearing(h)">编辑</el-button>
                    <el-button size="small" type="danger" @click="deleteHearing(h.id)">删除</el-button>
                  </div>
                </div>
              </el-card>
            </div>
          </div>
        </div>
      </div>

      <!-- ===== 设置（⑤b：原型屏 9「按域分仓」整屏迁 SettingsPage.vue——
           通知与推送/短信转发规则/AI 模型与识别/通话录音采集/文书下载与存储
           五仓 v-show 常驻 + 每仓独立保存；rules/ai-config/call-audio-settings
           三个旧 tab 随迁删除） ===== -->
      <div v-show="activeTab === 'settings'">
        <SettingsPage />
      </div>

    </el-main>

    <!-- ⑤b：连接设备 / iPhone 导入向导 / 转发规则三个对话框随页面迁往
         DevicePage.vue 与 SettingsPage.vue（组件本地弹层态），此处不留第二份 -->

    <!-- 历史同步进度对话框 -->
    <el-dialog v-model="showSyncDialog" :title="`同步历史记录 - ${physicalDevices.labelFor(currentSyncTarget)}`" width="480px" :close-on-click-modal="false">
      <div v-if="syncProgress[currentSyncTarget]">
        <!-- 通话记录 -->
        <div style="margin-bottom: 12px;">
          <div style="display:flex;align-items:center;gap:8px;">
            <span>📞 通话记录:</span>
            <span>{{ syncProgress[currentSyncTarget].calls?.current || 0 }} / {{ syncProgress[currentSyncTarget].calls?.total || 0 }}</span>
            <el-tag v-if="syncProgress[currentSyncTarget].calls?.total > 0 && syncProgress[currentSyncTarget].calls?.current >= syncProgress[currentSyncTarget].calls?.total" size="small" type="success">✓</el-tag>
            <el-tag v-else-if="syncProgress[currentSyncTarget].phase === 'calls'" size="small" type="warning">⏳</el-tag>
          </div>
        </div>

        <!-- 短信记录 -->
        <div style="margin-bottom: 12px;">
          <div style="display:flex;align-items:center;gap:8px;">
            <span>💬 短信记录:</span>
            <span>{{ syncProgress[currentSyncTarget].sms?.current || 0 }} / {{ syncProgress[currentSyncTarget].sms?.total || 0 }}</span>
            <el-tag v-if="syncProgress[currentSyncTarget].sms?.total > 0 && syncProgress[currentSyncTarget].sms?.current >= syncProgress[currentSyncTarget].sms?.total" size="small" type="success">✓</el-tag>
            <el-tag v-else-if="syncProgress[currentSyncTarget].phase === 'sms'" size="small" type="warning">⏳</el-tag>
          </div>
          <div v-if="(syncProgress[currentSyncTarget].pdfCount || 0) > 0" style="margin-left: 28px; font-size: 12px; color: #909399;">
            └ 法院PDF: {{ syncProgress[currentSyncTarget].pdfCount }} 个已下载
          </div>
        </div>

        <!-- 彩信记录 -->
        <div style="margin-bottom: 16px;">
          <div style="display:flex;align-items:center;gap:8px;">
            <span>📷 彩信记录:</span>
            <span>{{ syncProgress[currentSyncTarget].mms?.current || 0 }} / {{ syncProgress[currentSyncTarget].mms?.total || 0 }}</span>
            <el-tag v-if="syncProgress[currentSyncTarget].mms?.total > 0 && syncProgress[currentSyncTarget].mms?.current >= syncProgress[currentSyncTarget].mms?.total" size="small" type="success">✓</el-tag>
            <el-tag v-else-if="syncProgress[currentSyncTarget].phase === 'mms'" size="small" type="warning">⏳</el-tag>
          </div>
        </div>

        <!-- 总体进度条 -->
        <div v-if="syncProgress[currentSyncTarget].phase !== 'completed'">
          <el-progress :percentage="syncOverallPercentage" :stroke-width="16" :text-inside="true" />
        </div>

        <!-- 完成汇总 -->
        <el-alert v-if="syncProgress[currentSyncTarget].phase === 'completed'"
          :title="`同步完成：通话${syncProgress[currentSyncTarget].completed?.calls?.inserted || 0}条，短信${syncProgress[currentSyncTarget].completed?.sms?.inserted || 0}条，彩信${syncProgress[currentSyncTarget].completed?.mms?.inserted || 0}条`"
          type="success" :closable="false" show-icon />
        <el-alert v-if="syncProgress[currentSyncTarget].phase === 'completed' && syncProgress[currentSyncTarget].completed?.cancelled"
          title="同步已被取消" type="warning" :closable="false" show-icon style="margin-top:8px;" />
        <el-alert v-if="syncProgress[currentSyncTarget].phase === 'error'"
          :title="`同步出错: ${syncProgress[currentSyncTarget].error || '未知错误'}`"
          type="error" :closable="false" show-icon />
      </div>
      <div v-else style="text-align:center;padding:40px;color:#909399;">
        正在准备同步...
      </div>

      <template #footer>
        <el-button v-if="syncProgress[currentSyncTarget]?.phase !== 'completed' && syncProgress[currentSyncTarget]?.phase !== 'error'"
          @click="cancelSyncDevice(currentSyncTarget)">取消同步</el-button>
        <el-button @click="closeSyncDialog">关闭</el-button>
      </template>
    </el-dialog>

    <!-- 新建/编辑开庭对话框 -->
    <el-dialog v-model="showHearingDialog" :title="editingHearingId ? '编辑开庭' : '新建开庭'" width="500px" @close="resetHearingForm()">
      <el-form label-width="90px" size="small" @submit.prevent>
        <el-form-item label="法院名称" required>
          <el-input v-model="hearingForm.court_name" placeholder="如：宣威市人民法院" />
        </el-form-item>
        <el-form-item label="案号" required>
          <el-input v-model="hearingForm.case_number" placeholder="如：（2026）云0381民初3259号" />
        </el-form-item>
        <el-form-item label="开庭时间" required>
          <el-date-picker v-model="hearingForm.hearing_time" type="datetime" placeholder="选择开庭时间" format="YYYY-MM-DD HH:mm" value-format="YYYY-MM-DD HH:mm:ss" style="width:100%;" />
        </el-form-item>
        <el-form-item label="开庭地点">
          <el-input v-model="hearingForm.hearing_location" placeholder="如：第十审判法庭" />
        </el-form-item>
        <el-form-item label="备注">
          <el-input v-model="hearingForm.notes" type="textarea" :rows="2" placeholder="备注信息" />
        </el-form-item>
        <el-form-item label="关联传票">
          <div style="display:flex;gap:8px;width:100%;align-items:center;">
            <el-input v-model="hearingForm.source_pdf_path" placeholder="选择传票 PDF 文件" readonly style="flex:1;" />
            <el-button size="small" @click="pickSubpoenaPdf">选择 PDF</el-button>
            <el-button v-if="hearingForm.source_pdf_path" size="small" type="danger" @click="hearingForm.source_pdf_path = ''">清除</el-button>
          </div>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showHearingDialog = false">取消</el-button>
        <el-button type="primary" @click="submitHearing">{{ editingHearingId ? '保存' : '确定' }}</el-button>
      </template>
    </el-dialog>
  </el-container>
</template>

<script setup>
import { ref, reactive, computed, onMounted, onBeforeUnmount, watch } from 'vue'
// ⑤b：ElMessageBox 随改名 prompt / iOS 移除确认 / 修复确认迁往各属主组件
import { ElMessage } from 'element-plus'
import CasesPage from './components/CasesPage.vue'
import CallRecordingsPage from './components/CallRecordingsPage.vue'
// ⑤b：设备管理整屏迁 DevicePage.vue、设置五仓迁 SettingsPage.vue（含 CallRecordingSettings
// 嵌入与 DeviceListPanel 子挂载），App 不再直接引这两者
import DevicePage from './components/DevicePage.vue'
import SettingsPage from './components/SettingsPage.vue'
import CourtLibrary from './components/CourtLibrary.vue'
import DocumentsPage from './components/DocumentsPage.vue'
import WorkbenchPage from './components/WorkbenchPage.vue'
import CallsPage from './components/CallsPage.vue'
import SmsPage from './components/SmsPage.vue'
import MmsPage from './components/MmsPage.vue'
import { useCallRecordingsStore } from './stores/callRecordings'
import { useCasesStore } from './stores/cases'
import { useDevicesStore } from './stores/devices'
import { useDocumentsStore } from './stores/documents'
import { useHearingsStore } from './stores/hearings'
import { useWorkbenchStore } from './stores/workbench'
import { useSettingsFormsStore } from './stores/settingsForms'
// ⑤b：iOS 导入状态机归 iosImport store；App 根保留 onIosImportProgress 唯一订阅
// （导入跨页面存续，退订在 onBeforeUnmount），回调只转发 store.handleProgress
import { useIosImportStore } from './stores/iosImport'
import { pushNowOutcome } from './rendererUtil/hearingPushDisplay'
// ④b：通信三 store——App 只在同步/修复等用户动作后调 refresh（页面挂载期
// 的事件刷新在各自 store attach 内），不再持有任何通信域取数函数
import { useCallsStore } from './stores/calls'
import { useSmsStore } from './stores/sms'
import { useMmsStore } from './stores/mms'
import { cstDateKey } from './components/workbenchDisplay'
// ⑤b：iOS 表时间列随导入卡迁 DevicePage（formatLocaleDateTime 唯一出处在
// rendererUtil/format，那边 import），App 内已无消费者，import 收掉

// --- State ---
const activeTab = ref('dashboard')
const callRecordings = useCallRecordingsStore()
const casesStore = useCasesStore()
// ③b：文书域唯一读面（行/计数/建议/规则/写族 + 文书到达事件）；侧栏 badge 只转发 badgeUnlinked
const documentsStore = useDocumentsStore()
// T4 物理设备折叠视图（DeviceListPanel 共享 store 与同一份事件订阅；②b 起首页设备卡归 WorkbenchPage）
const physicalDevices = useDevicesStore()
// ②b：court_hearings 全局读写唯一面（日历页与本文件的一切开庭取数经此 store）
const hearingsStore = useHearingsStore()
const workbenchStore = useWorkbenchStore()
// ④b：通信三 store（事件订阅在页面 attach；App 只在同步/修复等动作后调 refresh）
const callsStore = useCallsStore()
const smsStore = useSmsStore()
const mmsStore = useMmsStore()
// ⑤b：设备裸表 state（devices/deviceNames/phoneNumber/monitoredDevices）、事件流
// events、转发规则 rules、设置页法院修复态（testCourtUrl/courtTesting/courtRepairing/
// courtRepairResult/showRepairDetail）整体删除——分别归 stores/devices（events/addEvent）、
// stores/forwardRules、stores/iosImport、SettingsPage 组件本地态与 store。
const iosImport = useIosImportStore()

// Court hearing (开庭日历) state —— 行数据本体在 stores/hearings（②b 单读面），这里只留 UI 态
const calendarDate = ref(new Date())
const showHearingDialog = ref(false)
const editingHearingId = ref(null)
const hearingFilter = ref('upcoming')
const selectedDate = ref(null)
const pushingAll = ref(false)
const hearingSubpoenas = reactive({})
const hearingForm = reactive({
  court_name: '',
  case_number: '',
  hearing_time: '',
  hearing_location: '',
  notes: '',
  source_type: 'manual',
  source_sms_id: null,
  source_pdf_path: '',
})

// ③b：批量下载状态（batchText/batchDownloading/batchResult）与手动上传状态
// （isLegalDocDragging/legalDocUploading/legalDocPendingFiles/legalDocDetectedCaseNumber）
// 整体删除——批量下载工具对话框与上传抽屉在 DocumentsPage；downloadDir 展示位已无消费方，一并删。

// Sync state
const showSyncDialog = ref(false)
const currentSyncTarget = ref('')   // T1：同步目标键（canonicalId | legacy 裸 serial），统一口径
// T1：同步进度状态提升到 devices store（DeviceListPanel 与本文件对话框共享）；
// 模板/脚本仍经 syncProgress 别名读取（源是 store 记录，getter 不返回新对象）
const syncProgress = computed(() => physicalDevices.syncProgress)
const syncOverallPercentage = computed(() => {
  const s = syncProgress.value[currentSyncTarget.value];
  if (!s) return 0;
  // Each phase contributes 33% (calls, sms, mms)
  let pct = 0;
  const phases = ['calls', 'sms', 'mms'];
  let totalWeight = 0;
  for (const ph of phases) {
    const phaseData = s[ph];
    if (phaseData && phaseData.total > 0) {
      pct += (phaseData.current / phaseData.total) * (1 / 3);
    }
    totalWeight += 1 / 3;
  }
  // If no phases have data yet, but a phase is in progress
  if (pct === 0 && s.phase) {
    return 5; // Show initial progress
  }
  return Math.min(Math.round(pct * 100), 99);
})

// ⑤b：连接对话框态（showConnectDialog/connecting/connectForm）、iPhone 导入向导
// 全部状态与 13 个函数（resetIosWizard…removeIosDevice）、规则对话框态与 ruleForm、
// deviceList computed（legacy 裸表源）整体删除——归 DevicePage.vue（对话框本地态）
// + stores/iosImport + stores/forwardRules；设置表单模板已随 SettingsPage 迁出，
// pushForm/courtForm/aiConfigForm 三个别名无消费者，仅留 store 稳定引用。
const settingsForms = useSettingsFormsStore()

// ---- 仪表盘时钟：NTP 同步 + 写死东八区 ----
const nowEpochMs = ref(Date.now())
const ntpSource = ref('local')
let clockTimer = null
let ntpRefreshTimer = null

// Use the same (NTP-synchronised) East-8 date for all day-based calculations.
// Keeping the date as YYYY-MM-DD also avoids browser timezone/DST differences
// when hearing_time is stored as a local date-time string.
// （cstDateKey/formatCstDateTime 已平移至 components/workbenchDisplay —— 单一出处，这里 import 转发）
const todayDateKey = computed(() => cstDateKey(nowEpochMs.value))

const syncNtpTime = async () => {
  try {
    const res = await window.electronAPI.getNtpTime()
    if (res && res.epochMs) {
      nowEpochMs.value = res.epochMs
      ntpSource.value = res.source || 'local'
    }
  } catch (e) { console.error(e) }
}

const initClock = () => {
  syncNtpTime()
  if (clockTimer) clearInterval(clockTimer)
  clockTimer = setInterval(() => { nowEpochMs.value += 1000 }, 1000)
  // 每 10 分钟重新与 NTP 校准，防止漂移
  if (ntpRefreshTimer) clearInterval(ntpRefreshTimer)
  ntpRefreshTimer = setInterval(syncNtpTime, 600000)
}

// Auto-expand sub-menu when activeTab is a child of one (④b：通信组子菜单同机制)
// ⑤b（§5.2.4）：设置子菜单 6→3，rules/ai-config/call-audio-settings 随迁 SettingsPage 分仓
const SETTINGS_CHILDREN = ['devices', 'settings', 'court-library']
const COMM_CHILDREN = ['calls', 'sms', 'mms', 'call-recordings']
const settingsOpen = computed(() => {
  if (SETTINGS_CHILDREN.includes(activeTab.value)) return ['settings-group']
  if (COMM_CHILDREN.includes(activeTab.value)) return ['comm-group']
  return []
})

// Filtered hearings based on current filter（行集来自 stores/hearings 单读面）
const filteredHearings = computed(() => {
  const rows = hearingsStore.rows
  if (hearingFilter.value === 'upcoming') {
    // Include today and all future dates (compare date-only strings, East-8 clock)
    const today = todayDateKey.value
    return rows.filter(h => h.hearing_time >= today)
  }
  if (hearingFilter.value === 'date' && selectedDate.value) {
    // selectedDate.value is already "YYYY-MM-DD" string from calendar data.day
    const dateStr = selectedDate.value
    return rows.filter(h => h.hearing_time.startsWith(dateStr))
  }
  return rows
})

// 日历红点日期集（同一行集派生；refresh 换数组引用即触发重算）
const hearingDates = computed(() => new Set(hearingsStore.rows.map(h => (h.hearing_time || '').substring(0, 10))))

// ③b：court-docs 页装载删除（openCourtDocsTab）——DocumentsPage 自己的
// watch(visible) 在页面转可见时调 documents store.refreshPage()，菜单/工作台两处导航都只切 tab。

// --- Helpers ---
const onMenuSelect = (index) => {
  activeTab.value = index
  if (index === 'dashboard') {
    // 工作台可见性刷新由 WorkbenchPage 自己的 watch(visible) 承担（无轮询；todo:list 带幂等写副作用）
  } else if (index === 'court-calendar') {
    // 进日历即重读单读面 store（覆盖其它页新增/删除开庭后的过期快照）
    void hearingsStore.refresh()
  }
}

// 工作台统计卡/待办行/新到材料的点击导航（目的地口径唯一出处=workbenchDisplay.todoNavTarget；
// App 只做 activeTab 切换与既有页面装载器的复用）
const onWbNavigate = (nav) => {
  activeTab.value = nav.tab === 'cases' ? 'cases' : nav.tab
  if (nav.tab === 'cases') {
    if (nav.openCaseId != null) {
      void casesStore.openWorkspace(nav.openCaseId)
    } else {
      casesStore.statusFilter = 'active'
      void casesStore.loadList()
    }
  } else if (nav.tab === 'call-recordings' && nav.preset === 'pending') {
    void callRecordings.showPending()
  }
  // ③b：nav.tab === 'court-docs' 的装载分支删除——切 tab 即可见，DocumentsPage 自刷
}

// ⑤b：formatTime 别名（iOS 表消费）、eventTagType/addEvent（事件流）、设备管理函数群
// （getDevices/getPhoneNumber/toggleMonitoring/editDeviceName/disconnectDev/connectDev/
// pairAndConnect）、规则 CRUD 群（loadRules/addNewRule/openAddRule/editRule/saveRule/
// submitRule/resetRuleForm/removeRule）整体删除——事件账本与 tag 口径归 stores/devices
// （addEvent/eventTagType），设备动作归其 connect/pairAndConnect/disconnect/renameDevice
// （新契约通道），规则归 stores/forwardRules + SettingsPage。

// ④b：通信三事件的 App 侧 UI 副作用（事件流展示），经 eventHooks 注入页面 store；
// 载荷文本口径逐字保持迁移前 listenIpc 回调。⑤b：账本换 devices store（DevicePage
// 「实时事件」卡同一出处），此处只做注入转发。
const onCallStateChangedUi = (data) => {
  physicalDevices.addEvent('通话状态', data.serial, data.state === 0 ? '挂断' : data.state === 1 ? '通话中' : `状态${data.state}`)
}
const onSmsArrivedUi = (data) => {
  physicalDevices.addEvent('短信到达', data.serial, '')
}
const onMmsArrivedUi = (data) => {
  const summary = data.number ? `${data.number}${data.subject ? ' [' + data.subject + ']' : ''}` : ''
  physicalDevices.addEvent('彩信到达', data.serial, summary || (data.attachmentCount ? `${data.attachmentCount}个附件` : ''))
}

// --- Court Hearings (开庭日历) ---
// （切片②b：首页专用「今天/几月几日/星期/钟点/倒计时」文案助手已对等删除，
//   唯一口径出处 = src/components/workbenchDisplay.ts；这里只留日历页仍在用的）
const formatHearingTime = (t) => {
  if (!t) return '-'
  try {
    const d = new Date(t)
    return d.toLocaleString('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', weekday: 'short' })
  } catch { return t }
}

// 切片②b：loadDashboard / loadHearings 双写已删——统计与「即将开庭」由 stores/workbench +
// stores/hearings（单读面）承载；日历角标 hearingDates 改为 store.rows 派生 computed。
// 传票附件缓存（getSubpoenaDocumentsByCaseNumber 是文书读，不属 hearing 全局面，留在 App）：
// ②b 收口修复（Tom P1-1）——旧 loadHearings() 内部与行集刷新成对调用本函数；store 拆分后
// 配对丢失（全新启动→日历传票区空白，直到下一次文书事件）。改单触发点：watch 行集身份串
// （id+case_number；含 case_number 以覆盖「同 id 换案号」的更新）。refresh 与写路径的自动
// 重读都经 store 换 rows ⇒ 此处一处承接全部刷新点，不再逐点手工配对。
// watch 源返回拼接串（原始值按值比较），不返回新建数组/对象。
const loadHearingSubpoenas = async () => {
  try {
    const caseNumbers = [...new Set(hearingsStore.rows.map(h => h.case_number).filter(Boolean))]
    await Promise.all(caseNumbers.map(async (cn) => {
      const docs = await window.electronAPI.getSubpoenaDocumentsByCaseNumber(cn, 20)
      hearingSubpoenas[cn] = docs || []
    }))
  } catch (e) { console.error(e) }
}

watch(
  () => hearingsStore.rows.map((h) => `${h.id}:${h.case_number ?? ''}`).join(','),
  () => { void loadHearingSubpoenas() },
)

const hearingSubpoenaDocs = (h) => {
  return (h && h.case_number && hearingSubpoenas[h.case_number]) || []
}

const docFileName = (fp) => {
  if (!fp) return ''
  return String(fp).split(/[\\/]/).pop()
}

const pickSubpoenaPdf = async () => {
  try {
    const filePath = await window.electronAPI.openPdfPicker()
    if (filePath) hearingForm.source_pdf_path = filePath
  } catch (e) { console.error(e) }
}

const onCalendarMonthChange = () => {
  // Calendar month changed - reload hearings for new month if needed
  void hearingsStore.refresh()
}

const onCalendarDateClick = (data) => {
  selectedDate.value = data.day
  hearingFilter.value = 'date'
}

const setHearingFilter = (filter) => {
  hearingFilter.value = filter
  if (filter !== 'date') selectedDate.value = null
}

const resetHearingForm = () => {
  editingHearingId.value = null
  Object.assign(hearingForm, {
    court_name: '',
    case_number: '',
    hearing_time: '',
    hearing_location: '',
    notes: '',
    source_type: 'manual',
    source_sms_id: null,
    source_pdf_path: '',
  })
}

const openAddHearing = () => {
  resetHearingForm()
  showHearingDialog.value = true
}

// Normalize hearing_time to YYYY-MM-DD HH:mm:ss for date-picker and DB
const normalizeHearingTime = (ht) => {
  if (!ht) return ''
  let t = ht.replace('T', ' ')
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(t)) t += ':00'
  return t
}

// Checks if all required fields for a hearing are present
const hasAllHearingFields = (data) => {
  return !!(data.court_name && data.case_number && data.hearing_time)
}

// Concurrency lock: process PDFs one-at-a-time to prevent
// API rate limits and DB write conflicts from multiple subpoena files
const aiProcessingLock = ref(false)
const aiPendingQueue = ref([])

const openPdfImport = async () => {
  try {
    const filePath = await window.electronAPI.openPdfPicker()
    if (filePath) {
      await doAiExtractAndFill(filePath)
    }
  } catch (e) { console.error(e) }
}

// Shared function: run AI extraction on a PDF.
// If all fields extracted → auto-save directly (no dialog).
// If fields missing → open dialog for manual completion.
const aiExtracting = ref(false)
const doAiExtractAndFill = async (pdfPath) => {
  // If already processing another PDF, enqueue this one
  if (aiProcessingLock.value) {
    return new Promise((resolve) => {
      aiPendingQueue.value.push({ pdfPath, resolve })
    })
  }

  aiProcessingLock.value = true
  aiExtracting.value = true

  try {
    // 切片②b：extract/add 走 stores/hearings 单读面（add 成功即自动 refresh，不再手动 loadHearings）
    const result = await hearingsStore.extractHearingFromPdf(pdfPath)

    if (result.ok && result.data) {
      const data = result.data
      data.hearing_time = normalizeHearingTime(data.hearing_time)

      if (hasAllHearingFields(data)) {
        // All fields present → auto-save, skip dialog
        const saved = await hearingsStore.addHearing({
          court_name: data.court_name,
          case_number: data.case_number,
          hearing_time: data.hearing_time,
          hearing_location: data.hearing_location || '',
          notes: '',
          source_type: 'pdf_ai',
          source_sms_id: null,
          source_pdf_path: pdfPath,
        })
        if (!saved.ok) {
          ElMessage.error('自动保存开庭失败：' + (saved.error || '未知错误'))
        } else {
          ElMessage.success(`已自动创建开庭: ${data.court_name} — ${data.hearing_time}`)
          // 推送到企业微信智能表格
          const pushRes = await pushSingleHearing(data)
          if (pushRes.success) {
            ElMessage.success('已同步到企业微信')
          } else {
            ElMessage.warning('推送企业微信失败：' + (pushRes.message || '未知错误'))
          }
        }
      } else {
        // Missing fields → open dialog for manual completion
        resetHearingForm()
        hearingForm.source_pdf_path = pdfPath
        hearingForm.source_type = 'pdf_ai'
        hearingForm.court_name = data.court_name || ''
        hearingForm.case_number = data.case_number || ''
        hearingForm.hearing_time = data.hearing_time
        hearingForm.hearing_location = data.hearing_location || ''
        ElMessage.warning('部分信息未能识别，请手动补全')
        showHearingDialog.value = true
      }
    } else {
      // API extraction failed → open empty dialog
      ElMessage.warning(result.error || 'AI 提取失败，请手动填写')
      resetHearingForm()
      hearingForm.source_pdf_path = pdfPath
      hearingForm.source_type = 'pdf_ai'
      showHearingDialog.value = true
    }
  } catch (e) {
    ElMessage.error('AI 提取出错: ' + (e.message || '未知错误'))
  } finally {
    aiExtracting.value = false
    aiProcessingLock.value = false

    // Process next queued PDF
    if (aiPendingQueue.value.length > 0) {
      const next = aiPendingQueue.value.shift()
      doAiExtractAndFill(next.pdfPath).then(next.resolve)
    }
  }
}

const editHearing = (h) => {
  editingHearingId.value = h.id
  Object.assign(hearingForm, {
    court_name: h.court_name,
    case_number: h.case_number,
    hearing_time: h.hearing_time,
    hearing_location: h.hearing_location || '',
    notes: h.notes || '',
    source_type: h.source_type || 'manual',
    source_sms_id: h.source_sms_id || null,
    source_pdf_path: h.source_pdf_path || '',
  })
  showHearingDialog.value = true
}

const submitHearing = async () => {
  if (!hearingForm.court_name || !hearingForm.case_number || !hearingForm.hearing_time) {
    ElMessage.warning('请填写法院名称、案号和开庭时间')
    return
  }
  // 切片②b：写操作走 stores/hearings（成功即自动 refresh，日历/工作台共用同一行集）
  if (editingHearingId.value) {
    const r = await hearingsStore.updateHearing(editingHearingId.value, { ...hearingForm })
    if (!r.ok) { ElMessage.error(r.error || '更新失败'); return }
    ElMessage.success('已更新')
  } else {
    const r = await hearingsStore.addHearing({ ...hearingForm })
    if (!r.ok) { ElMessage.error(r.error || '添加失败'); return }
    ElMessage.success('已添加')
    // 推送到企业微信智能表格
    const pushRes = await pushSingleHearing({
      court_name: hearingForm.court_name,
      case_number: hearingForm.case_number,
      hearing_time: hearingForm.hearing_time,
      hearing_location: hearingForm.hearing_location,
      notes: hearingForm.notes,
    })
    if (pushRes.success) {
      ElMessage.success('已同步到企业微信')
    } else {
      ElMessage.warning('推送企业微信失败：' + (pushRes.message || '未知错误'))
    }
  }
  showHearingDialog.value = false
  resetHearingForm()
}

const deleteHearing = async (id) => {
  const r = await hearingsStore.deleteHearing(id)
  if (!r.ok) { ElMessage.error(r.error || '删除失败'); return }
  ElMessage.success('已删除')
}

const pushSingleHearing = async (hearingData) => {
  try {
    const res = await window.electronAPI.pushCourtHearingToWecom(hearingData)
    return res
  } catch (e) {
    return { success: false, message: e.message }
  }
}

// ⑤b（K 裁决）：换 hearing:pushNow 契约（settingsForms.pushNow 转发），三态文案
// 唯一出处 rendererUtil/hearingPushDisplay（与 SettingsPage 通知仓按钮共享同一口径）
const pushAllHearings = async () => {
  pushingAll.value = true
  const out = pushNowOutcome(await settingsForms.pushNow())
  ElMessage[out.type](out.message)
  pushingAll.value = false
}

// ⑤b：设置装载/保存/测试函数群（loadSettings/saveAllSettings/saveAiConfig/
// testLocalNotify/testWecom/testTelegram）整体删除——init 与三域 save、测试按钮
// 归 settingsForms store（组件零直调 IPC），调用点随屏迁 SettingsPage.vue。

// --- shell 薄 helper（③b 删文书页函数群；④b 删短信侧「本案法院文书」对话框
//     showCourtDocsForSms/openCourtDocFile——dialog 与打开逻辑随短信页归 SmsPage
//     （其「打开」复用 documents store 的 openLocalPath，不在此留第二出处）） ---
// ⑤b：openCourtDocFolder 对等删除（HEAD 即零引用死 helper，取证 git show 仅命中定义行，
// 同 ②b isPhysicalMonitored 先例）；browseCourtDownloadDir 随法院仓迁 SettingsPage
// （目录选择动作归 settingsForms.selectCourtDownloadDir，store 内走新契约）。
const openFilePath = async (fp) => {
  if (!fp) return
  const res = await window.electronAPI.openFilePath(fp)
  if (res && !res.success) ElMessage.error('打开失败：' + (res.error || '未知错误'))
}

// --- Sync Operations ---
// T1：target = canonicalId（DeviceListPanel 物理设备行）| legacy 裸 serial
//（旧裸表行）；后端 resolveSyncMonitor 双支持，进度事件键 = canonicalId||serial。
const startSyncDevice = async (target) => {
  const r = await physicalDevices.syncHistory(target)
  if (r.ok) {
    // 快速同步/水位裁剪无进度事件时 IPC resolve 即终态：也要打开对话框，
    // 用户应看到完成态而非无反馈（与 T5c-1r1 两种情况都要打开的口径一致）。
    currentSyncTarget.value = target
    showSyncDialog.value = true
  } else {
    ElMessage.warning(r.error || '启动同步失败')
  }
}

const cancelSyncDevice = async (target) => {
  const r = await physicalDevices.cancelSync(target)
  if (r.ok) {
    ElMessage.info('正在取消同步...')
  }
}

const closeSyncDialog = () => {
  showSyncDialog.value = false
  // Refresh data after sync dialog closes（④b：通信三域换 store 统一刷新入口；
  // sync-completed 事件本身已由三 store 各自订阅刷新，这里是关窗时的兜底重读）
  void callsStore.refresh()
  void smsStore.refresh()
  void mmsStore.refresh()
  // ③b：文书读面唯一在 documents store（旧 loadCourtDocs 已删）
  void documentsStore.refreshPage()
  // 切片②b：同步可能经传票短信生成开庭 → 重读单读面；旧仪表盘计数刷新由工作台可见性承担
  void hearingsStore.refresh()
}

// ⑤b：testCourtDownload / repairMissingCourtDocs 随法院仓迁 SettingsPage.vue——
// 动作本体归 settingsForms.testCourtDownload / repairMissingCourtDocuments（store
// 内走契约通道），成功后的 documentsStore/smsStore 联动刷新编排在组件层（屏 9 法院仓）。

// --- Event Listeners ---
// T15a：全部 IPC 事件订阅已结构性收口——同步三事件 + device-error 归 devices
// store（physicalDevices.attach/detach）；cases-changed 归 cases store
// （casesStore.attach/detach，消除 App+CasesPage 双头）；③b：court-docs /
// legal-docs 随文书域归 documents store（documentsStore.attach/detach，App 根
// 挂载时注入 UI 副作用回调）；call-recording-event 归 callRecordings store。
// ④b：通话/短信/彩信三频道随通信域迁往各自 store（页面 attach/detach），以下仅剩
// 3 个暂无对应域 store 的频道（iOS 导入/窗口生命周期/传票下载），一律经 listenIpc 收口：
// unsubscribe 存本地数组，onBeforeUnmount 全量调用，结构上可退订。App 对任何频道
// 不再有第二处 `electronAPI.on*` 直调。
const ipcEventOffs = []
function listenIpc(onMethod, handler) {
  const off = window.electronAPI[onMethod]?.(handler)
  if (typeof off === 'function') ipcEventOffs.push(off)
}

onMounted(() => {
  // 通话录音：主进程事件走 store 订阅，页面只做展示（卸载时解除）
  callRecordings.attach()
  // ⑤b：iOS 导入进度——订阅点留根（导入跨页面存续），状态机与展示归 iosImport store
  // + DevicePage 向导；设备列表/iOS 设备表/规则/设置首拉删除——各归 devices store
  // init（下方）、DevicePage onMounted、SettingsPage onMounted、store 自拉（页面常驻）。
  listenIpc('onIosImportProgress', (data) => iosImport.handleProgress(data))
  // BrowserWindow.hide()/show() is used by the system tray. Reload the
  // calendar and dashboard on every show so edits made while hidden are
  // reflected immediately.
  listenIpc('onWindowShown', () => {
    // Re-sync the clock as well: renderer timers may be throttled while the
    // window is hidden, otherwise the day counter could keep an old date.
    syncNtpTime()
    // 切片②b：回窗即重读——首页（工作台）走 refreshAll（含 todo 流/统计/开庭/新到材料），
    // 其余页面只保证日历单读面不过期（工作台可见性刷新覆盖它自己的场景）
    if (activeTab.value === 'dashboard') {
      void workbenchStore.refreshAll(nowEpochMs.value)
    } else {
      void hearingsStore.refresh()
    }
  })

  // ④b：通话/短信/彩信事件的**取数刷新**已在各域 store attach 内（页面挂载即订阅）；
  // 以下三个函数只剩旧监听回调里的 App UI 副作用（事件流 addEvent），
  // 经 eventHooks prop 注入对应页面 store（语义与时序逐字保持迁移前状态）。

  // Sync events — T11a：syncProgress 状态写入唯一入口在 devices store 的
  // handleSyncEvent；T15a：IPC 注册点也搬进 store（attach 在状态写后同步
  // 回调），以下回调只剩 App 自持的 UI 副作用：事件流 / 数据刷新 /
  // 对话框自动打开 / 错误 toast。语义与时序逐字保持 T11a 收口后状态。
  physicalDevices.attach({
    onSyncProgress: (data, key) => {
      // Auto-open dialog when sync starts if not already open
      if (!showSyncDialog.value && data.phase !== 'completed' && data.phase !== 'error') {
        currentSyncTarget.value = key
        showSyncDialog.value = true
      }
    },
    onSyncCompleted: (data, key) => {
      physicalDevices.addEvent('同步完成', key, `通话${data.calls?.inserted || 0} 短信${data.sms?.inserted || 0} 彩信${data.mms?.inserted || 0}`)
      // ④b：通信三域的 sync-completed 数据刷新已由各自 store attach 订阅（此处不留第二调用点）
      void documentsStore.refreshPage() // ③b：文书读面唯一在 documents store
      // 切片②b：同步链路可能生成开庭（传票短信）→ 单读面重读；工作台统计可见时自刷
      void hearingsStore.refresh()
    },
    onSyncError: (data, key) => {
      physicalDevices.addEvent('同步错误', key, data.error)
      ElMessage.error(`设备 ${physicalDevices.labelFor(key)} 同步出错: ${data.error}`)
    },
    // 设备族：device-error 只做事件流展示（副作用即 addEvent，逐字保留）
    onDeviceError: (data) => {
      physicalDevices.addEvent('设备错误', data.serial, data.error)
    },
  })

  // ③b：文书到达族（court-docs-arrived / legal-docs-uploaded）的唯一 IPC 注册点
  // 随文书域迁往 documents store（T15a 不变量在新属主处保持：store 内先做
  // refreshPage 再回调本处 UI 副作用）；以下回调＝旧 App 监听的行为逐字承接：
  // 事件流 / 短信组刷新 / 传票 AI 提取 / 日历传票挂附，外加旧「文书事件顺带刷
  // 案件列表」（原实现在 cases store attach 内 loadList，随注册点迁移编排于此）。
  documentsStore.attach({
    onCourtDocsArrived: (data) => {
      physicalDevices.addEvent('法院文书', data.serial, `下载了 ${data.count} 个PDF`)
      // ④b：短信组/角标刷新归 sms store（其 attach 自订 court-docs-arrived，不留第二调用点）
      loadHearingSubpoenas() // 旧回调逐字保留（新下载可能含传票 → 日历挂附变化）
      void casesStore.loadList()
    },
    onLegalDocsUploaded: (data) => {
      // 旧 confirmUploadLegalDocs 内联的传票 AI 提取改挂主进程事件载荷
      // （documentsUpload emit {uploaded, subpoenas}）：从任何入口手动上传都同覆盖。
      const subpoenas = Array.isArray(data?.subpoenas) ? data.subpoenas : []
      if (subpoenas.length === 0) return
      ElMessage.info(`检测到 ${subpoenas.length} 份传票，正在用 AI 提取开庭信息...`)
      void (async () => {
        // Sequential processing avoids API rate limits / DB write conflicts.
        for (const sp of subpoenas) {
          if (!sp.file_path) continue
          try {
            await doAiExtractAndFill(sp.file_path)
          } catch (e) {
            console.error('[LegalDocUpload] AI extract failed for', sp.file_path, e)
          }
        }
      })()
    },
    onMutated: () => {
      // 归案/改判/删除/重侦等写操作后，日历传票挂附可能变化（旧实现逐操作调
      // loadHearingSubpoenas，收口为写后钩子一处）
      loadHearingSubpoenas()
    },
  })

  // cases-changed：唯一 IPC 注册点仍在 cases store（列表刷新 loadList 在 store 内先发起）；
  // ③b 起文书两事件不再经它，App 无额外 UI 副作用 ⇒ 空挂载。
  casesStore.attach()

  // Subpoena downloaded event — auto-extract using AI
  listenIpc('onSubpoenaDownloaded', async (data) => {
    if (data?.files && data.files.length > 0) {
      const names = data.files.map(f => f.name).join('、')
      ElMessage.info(`检测到 ${data.files.length} 个传票文件: ${names}，正在使用 AI 提取...`)
      // Process files sequentially — avoids API rate limits and DB write conflicts
      for (const file of data.files) {
        await doAiExtractAndFill(file.filePath)
      }
    }
  })

  // T4：首拉物理设备折叠视图 + registry 事件订阅（引用计数，DeviceListPanel 共享同一份）
  physicalDevices.init()

  // Initial load
  // ④b：通信三域首拉不在这里——三页（v-show 常驻挂载）的 onMounted 自 attach+自拉，App 不留第二调用点。
  // ③b：文书首拉不在这里——DocumentsPage（v-show 常驻挂载）的 watch(visible, immediate)
  // 自管：冷启动先带计数+到达缓存（badge/工作台），转可见再全量 refreshPage；App 不留第二调用点。
  // ⑤b：getDevices/loadRules/loadSettings 删除——设备裸表随 A 裁决死；规则/设置回读
  // 归 SettingsPage onMounted（forwardRules.load / settingsForms.init），不留第二调用点。
  // 切片②b：日历角标/列表首拉走单读面；工作台（dashboard）首刷由 WorkbenchPage 的
  // watch(visible, immediate) 触发，不在 App 挂载序列里双写
  void hearingsStore.refresh()
  initClock()
})

onBeforeUnmount(() => {
  // T15a：全部 IPC 事件订阅在此可退订（store detach 各自清零；本地数组逐项调用）
  callRecordings.detach()
  physicalDevices.detach()
  physicalDevices.release()
  casesStore.detach()
  documentsStore.detach() // ③b：文书到达族监听（原 cases store 名下两频道随域迁移）
  for (const off of ipcEventOffs.splice(0)) {
    try { off() } catch { /* 卸载期反订阅异常可忽略（与 store detach 同口径） */ }
  }
  if (clockTimer) clearInterval(clockTimer)
  if (ntpRefreshTimer) clearInterval(ntpRefreshTimer)
})
</script>

<style>
html, body {
  margin: 0;
  padding: 0;
  height: 100%;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif;
}
#app {
  height: 100vh;
}
</style>

<style scoped>
.app-container {
  height: 100vh;
}
.app-aside {
  background: #304156;
  color: #fff;
  overflow-y: auto;
}
.app-logo {
  padding: 16px;
  text-align: center;
  border-bottom: 1px solid #3e4c5e;
}
.app-logo h3 {
  margin: 0;
  color: #eee;
  font-size: 16px;
}
.app-menu {
  border-right: none;
  background: transparent;
}
.app-menu :deep(.el-menu-item) {
  color: #bfcbd9;
}
.app-menu :deep(.el-menu-item:hover),
.app-menu :deep(.el-menu-item.is-active) {
  background-color: #263445;
  color: #409eff;
}
/* Sub-menu (设置) — match same style as top-level items */
.app-menu :deep(.el-sub-menu__title) {
  color: #bfcbd9;
  background: transparent;
}
.app-menu :deep(.el-sub-menu__title:hover) {
  background-color: #263445;
  color: #409eff;
}
/* Sub-menu inline child items */
.app-menu :deep(.el-menu--inline) {
  background: rgba(0, 0, 0, 0.15);
}
.app-menu :deep(.el-menu--inline .el-menu-item) {
  padding-left: 56px;
  background-color: transparent;
  color: #bfcbd9;
}
.app-menu :deep(.el-menu--inline .el-menu-item:hover),
.app-menu :deep(.el-menu--inline .el-menu-item.is-active) {
  background-color: #263445;
  color: #409eff;
}
.app-main {
  background: #f5f7fa;
  padding: 20px;
  overflow-y: auto;
}
.page-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 16px;
}
.page-header h2, .page-header h3 {
  margin: 0;
  color: #303133;
}

/* ④b：短信会话视图 `.sms-*` 与彩信附件 `.attachment-*` 全段随页面迁往
   SmsPage.vue / MmsPage.vue 的 scoped style（逐字搬家，新增 .sms-group-identity 一行）。
   侧栏角标留此——属主是 App 菜单而非短信页。 */
/* ③b 侧栏「文书库」未识别角标（数值出处 documents:count，单一读面） */
.menu-badge {
  margin-left: 6px;
  vertical-align: 2px;
}

/* Prevent el-calendar table overflow */
:deep(.el-calendar-table) {
  table-layout: fixed;
}
:deep(.el-calendar-table .el-calendar-day) {
  overflow: hidden;
}

/* ⑤b：「修复历史法院文书 结果面板」.court-repair-* 全段随法院仓逐字迁往
   SettingsPage.vue scoped style，此处不留第二份 */
</style>
