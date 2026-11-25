<template>
  <el-container class="app-container">
    <el-aside width="200px" class="app-aside">
      <div class="app-logo">
        <h3>Android Monitor</h3>
      </div>
      <el-menu :default-active="activeTab" @select="onMenuSelect" class="app-menu" :default-openeds="settingsOpen">
        <el-menu-item index="dashboard"><span>🏠 首页</span></el-menu-item>
        <el-sub-menu index="comm-group">
          <template #title><span>📡 通信记录</span></template>
          <el-menu-item index="calls"><span>📞 通话记录</span></el-menu-item>
          <el-menu-item index="sms"><span>💬 短信记录</span></el-menu-item>
          <el-menu-item index="mms"><span>📷 彩信记录</span></el-menu-item>
          <el-menu-item index="call-recordings"><span>🎙️ 通话录音</span></el-menu-item>
        </el-sub-menu>
        <el-menu-item index="court-docs">
          <!-- badge＝未识别案号数（documents:count unlinked，与文书库页/工作台同一出处）；anchor 插槽触发 EP is-fixed=absolute → 文字与气泡同行（⑨b §2-I） -->
          <span>⚖️ 文书库
            <el-badge v-if="documentsStore.badgeUnlinked" :value="documentsStore.badgeUnlinked" :max="999" class="menu-badge">
              <span class="menu-badge-anchor" />
            </el-badge>
          </span>
        </el-menu-item>
        <el-menu-item index="cases"><span>📁 案件</span></el-menu-item>
        <el-menu-item index="court-calendar"><span>📅 开庭日历</span></el-menu-item>
        <el-sub-menu index="settings-group">
          <template #title><span>⚙️ 设置</span></template>
          <el-menu-item index="devices"><span>📱 设备管理</span></el-menu-item>
          <el-menu-item index="settings"><span>⚙️ 设置</span></el-menu-item>
          <el-menu-item index="court-library"><span>🏛️ 法院库</span></el-menu-item>
        </el-sub-menu>
      </el-menu>
    </el-aside>

    <!-- 11 页全为独立 SFC + 惰性挂载包装（②b P0 教训：包装留属主 App，visible prop
         只驱动取数 watch、不控渲染）。任务 G：v-if 首访挂载 + v-show 切换显隐——
         首屏只挂 dashboard，其余页面首次访问才 onMounted 取数，之后常驻（切回不重取、不丢页内态）。
         `mountedTabs` 是唯一挂载账本；本页壳不内联任何业务 UI。

         ⚠ 已知且**有意接受**的行为变化（惰性挂载的直接后果，非缺陷）：
         通信三页的 store.attach（通话状态/短信到达/彩信到达三个事件）随页面首访才注册
         （T15a 页面属主不变量，frontend.commGuards 钉死「App 不得注册这三频道」）。
         因此**访问短信/通话/彩信页之前**到达的事件不会进入「设备管理 → 实时事件」账本
         （账本由 App 的 eventHooks 回调写，回调只在页面挂载后才会被 store 调用）。
         账本是排障用的最近 100 条滚动记录，首个通信页挂载后即恢复记录；
         各页取数正确性不受影响（各页 onMounted 首拉）。若要恢复「开机即记账」，
         需要另一张卡把账本改成主进程侧事件源（不能在 App 根重挂这三个频道——那是 T15a 红线）。 -->
    <el-main class="app-main">
      <!-- EC20 应用内来电横幅（三栏化卡：app 开着时任何页面可见；仅 phase=incoming。
           接听/拒接是用户显式点击——绝不自动接听；「打开面板」展开右侧 dock。 -->
      <div v-if="ec20IncomingBanner.visible" class="ec20-incoming-banner">
        <span class="ec20-incoming-title">{{ ec20IncomingBanner.title }}</span>
        <span class="ec20-incoming-actions">
          <el-button size="small" type="success" :loading="ec20BannerBusy === 'answer'" :disabled="ec20BannerBusy !== null" @click="onBannerAnswer">接听</el-button>
          <el-button size="small" type="danger" :loading="ec20BannerBusy === 'reject'" :disabled="ec20BannerBusy !== null" @click="onBannerReject">拒接</el-button>
          <el-button size="small" @click="openEc20Dock">打开面板</el-button>
        </span>
      </div>
      <!-- EC20 新短信横幅（ec20:sms-arrived 载荷投影，任何页面可见；
           点击 → 短信页认领深链，关闭 → 本地复位。不自称系统通知可交互。） -->
      <div v-if="ec20SmsBanner" class="ec20-sms-banner">
        <span class="ec20-sms-main" @click="onEc20SmsBannerClick">
          <span class="ec20-sms-title">{{ ec20SmsBanner.title }}</span>
          <span v-if="ec20SmsBanner.preview" class="ec20-sms-preview">{{ ec20SmsBanner.preview }}</span>
          <span class="ec20-sms-time">{{ formatLocaleDateTime(ec20SmsBanner.time) }}</span>
        </span>
        <el-button size="small" text class="ec20-sms-close" @click="ec20Store.clearSmsArrived()">✕</el-button>
      </div>
      <div class="app-body">
      <div class="app-pages">
      <div v-if="mountedTabs.has('dashboard')" v-show="activeTab === 'dashboard'">
        <WorkbenchPage :visible="activeTab === 'dashboard'" :now-epoch-ms="clock.nowEpochMs" :clock-source="clock.ntpSource" @navigate="onWbNavigate" />
      </div>
      <div v-if="mountedTabs.has('devices')" v-show="activeTab === 'devices'">
        <DevicePage @sync="startSyncDevice" @cancel-sync="cancelSyncDevice" @open-ec20-dock="openEc20Dock" />
      </div>
      <!-- 通信三页：eventHooks＝App 的到达事件 UI 副作用注入（展示账本） -->
      <div v-if="mountedTabs.has('calls')" v-show="activeTab === 'calls'">
        <CallsPage :event-hooks="callsHooks" @navigate="onWbNavigate" />
      </div>
      <div v-if="mountedTabs.has('sms')" v-show="activeTab === 'sms'">
        <SmsPage
          :event-hooks="smsHooks"
          :claim="smsClaim"
          @claim-handled="smsClaim = null"
          @navigate="onWbNavigate"
        />
      </div>
      <div v-if="mountedTabs.has('mms')" v-show="activeTab === 'mms'">
        <MmsPage :event-hooks="mmsHooks" />
      </div>
      <div v-if="mountedTabs.has('court-docs')" v-show="activeTab === 'court-docs'">
        <DocumentsPage :visible="activeTab === 'court-docs'" @navigate="onWbNavigate" />
      </div>
      <div v-if="mountedTabs.has('cases')" v-show="activeTab === 'cases'">
        <CasesPage @navigate="onWbNavigate" />
      </div>
      <div v-if="mountedTabs.has('court-library')" v-show="activeTab === 'court-library'">
        <CourtLibrary />
      </div>
      <div v-if="mountedTabs.has('call-recordings')" v-show="activeTab === 'call-recordings'">
        <CallRecordingsPage />
      </div>
      <!-- 开庭日历整屏迁 CourtCalendarPage（§2-A/B：开庭对话框 append-to-body） -->
      <div v-if="mountedTabs.has('court-calendar')" v-show="activeTab === 'court-calendar'">
        <CourtCalendarPage :visible="activeTab === 'court-calendar'" />
      </div>
      <div v-if="mountedTabs.has('settings')" v-show="activeTab === 'settings'">
        <SettingsPage />
      </div>
      </div>

      <!-- EC20 常驻第三栏（三栏化卡）：已登记/已接模块才出现（ec20DockVisible 门禁，
           唯一出处 ec20Display）；可折叠——「打开面板」/横幅「打开面板」都走
           openEc20Dock 展开。能力=旧全页面板逐字承接（拨号/接听/拒接/挂断/短信/诊断）。 -->
      <div v-if="ec20DockShown" class="ec20-dock-col">
        <div v-if="ec20DockCollapsed" class="ec20-dock-rail" @click="ec20DockCollapsed = false">
          <span class="ec20-dock-rail-text">EC20</span>
          <span class="ec20-dock-rail-arrow">«</span>
        </div>
        <!-- P2 修复（三栏化卡评审）：折叠用 v-show 不卸载——拨号草稿/短信草稿/
             诊断展开态/终态条 dismiss 全部保留；rail 仍 v-if（无状态，且
             :has(.ec20-dock-rail) 宽度收缩需要它真不在 DOM）。 -->
        <Ec20Dock v-show="!ec20DockCollapsed" @navigate-sms="onEc20NavigateSms" @collapse="ec20DockCollapsed = true" />
      </div>
      </div>
    </el-main>

    <!-- 同步进度对话框展示已抽 SyncProgressDialog（§2-I）；编排（开关/取消/关窗重读）留 App＝L 裁决 -->
    <SyncProgressDialog
      v-model:visible="showSyncDialog"
      :label="physicalDevices.labelFor(currentSyncTarget)"
      :progress="syncProgress[currentSyncTarget]"
      :overall-percentage="syncOverallPercentage"
      @cancel="cancelSyncDevice(currentSyncTarget)"
      @close="closeSyncDialog"
    />
    <HelperApkPrompt />
  </el-container>
</template>

<script setup lang="ts">
// 收尾卡（T16-11）App 归壳：lang="ts"、零电子 API 点式直调（§5-2）；保留＝侧栏菜单、
// 11 页 v-show 包装、同步编排、导航、事件流 UI 钩子、六 store attach/detach + §2-M 两频道登记。
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import CallRecordingsPage from './components/CallRecordingsPage.vue'
import CasesPage from './components/CasesPage.vue'
import CallsPage from './components/CallsPage.vue'
import CourtCalendarPage from './components/CourtCalendarPage.vue'
import CourtLibrary from './components/CourtLibrary.vue'
import DevicePage from './components/DevicePage.vue'
import DocumentsPage from './components/DocumentsPage.vue'
import Ec20Dock from './components/Ec20Dock.vue'
import HelperApkPrompt from './components/HelperApkPrompt.vue'
import MmsPage from './components/MmsPage.vue'
import SettingsPage from './components/SettingsPage.vue'
import SmsPage from './components/SmsPage.vue'
import SyncProgressDialog from './components/SyncProgressDialog.vue'
import WorkbenchPage from './components/WorkbenchPage.vue'
import type { NumberClaimTarget, WorkbenchNav } from './components/workbenchDisplay'
import { useCallRecordingsStore } from './stores/callRecordings'
import { useCallsStore, type CallsEventOptions } from './stores/calls'
import { useCasesStore } from './stores/cases'
import { useClockStore } from './stores/clock'
import { useDevicesStore, syncOverallPercentage as calcSyncOverallPercentage } from './stores/devices'
import { useDocumentsStore } from './stores/documents'
import { useHearingsStore } from './stores/hearings'
import { useIosImportStore } from './stores/iosImport'
import { useMmsStore } from './stores/mms'
import { useSmsStore, type SmsEventOptions } from './stores/sms'
import { useWorkbenchStore } from './stores/workbench'
import { useEc20Store } from './stores/ec20'
import { ec20CallBannerView } from './rendererUtil/ec20CallDisplay'
import { ec20DockVisible, ec20NotificationTarget, ec20SmsBannerTarget, ec20SmsBannerView } from './rendererUtil/ec20Display'
import { formatLocaleDateTime } from './rendererUtil/format'
import { describeExtractOutcome, type HearingToast } from './rendererUtil/hearingExtractDisplay'
import { syncCompletedEventParts } from './rendererUtil/deviceCompatDisplay'

// --- State：各域唯一读写面（IPC/事件订阅在属主 store，本文件只编排） ---
const activeTab = ref('dashboard')

/**
 * 任务 G（渲染刷新）：惰性挂载账本。首屏只挂 dashboard，其余页面首次成为 activeTab 时才
 * 挂载（onMounted 取数随之延后），之后一直保留（v-show 只切显隐）——
 * 切回旧页不重复取数、不丢页内草稿/滚动位；响应式 Set，模板直读 has()。
 *
 * `flush: 'sync'`：登记的时机必须早于本次渲染 —— 默认 pre 队列虽也在渲染前，但同 tick 内
 * 还有别的响应式写入，显式同步登记能把「切页那一帧主区空白」这类竞态彻底排除（登记本身只是
 * Set.add，零成本）。
 *
 * ⚠ 首屏常驻面的接替关系（改挂载策略时必查）：侧栏「文书库」badge 与工作台统计原先由
 * DocumentsPage 的 `watch(visible, immediate)` 冷启动分支喂（refreshArrivals→refreshCounts）。
 * 该页改为首访挂载后，**首屏由 dashboard 的 refreshAll 承接**（内含
 * docStore.refreshArrivals()，同一条 documents:count 通道、同一出处）。因此 dashboard 必须
 * 留在初始 Set 里；若将来把 dashboard 也改成惰性，需另找一个常驻 trigger 来喂 badge。
 */
const mountedTabs = reactive(new Set<string>(['dashboard']))
watch(
  activeTab,
  (tab) => {
    mountedTabs.add(tab)
  },
  { flush: 'sync' },
)

const callRecordings = useCallRecordingsStore()
const callsStore = useCallsStore()
const casesStore = useCasesStore()
const clock = useClockStore() // §2-G NTP 时钟（App 只 start/stop + 回窗重校准）
const physicalDevices = useDevicesStore() // T4 折叠视图（DeviceListPanel 共享订阅）
const hearingsStore = useHearingsStore() // court_hearings 单读面（②b）
const documentsStore = useDocumentsStore() // 文书域唯一读面（badge 只转发）
const smsStore = useSmsStore()
const mmsStore = useMmsStore()
const workbenchStore = useWorkbenchStore()
const iosImport = useIosImportStore() // §2-H onIosImportProgress 订阅归队
const ec20Store = useEc20Store() // P1-S3b：通话态轮询驱动来电横幅（app 存续期常驻）

// Sync state——T1 目标键（canonicalId|legacy 裸 serial）统一口径；进度唯一写入口在
// devices store（T11a），此处只读别名（getter 不返回新对象）
const showSyncDialog = ref(false)
const currentSyncTarget = ref('')
const syncProgress = computed(() => physicalDevices.syncProgress)
// §2-J 算术归 devices store 纯导出，这里只剩一行转发（L-C 行数对冲：多行箭头折单行，语义逐字不变）
const syncOverallPercentage = computed(() => calcSyncOverallPercentage(physicalDevices.syncProgress[currentSyncTarget.value]))

// 子菜单自动展开（当前 tab 是子项时）
const SETTINGS_CHILDREN = ['devices', 'settings', 'court-library'], COMM_CHILDREN = ['calls', 'sms', 'mms', 'call-recordings']
const settingsOpen = computed(() => {
  if (SETTINGS_CHILDREN.includes(activeTab.value)) return ['settings-group']
  if (COMM_CHILDREN.includes(activeTab.value)) return ['comm-group']
  return []
})

// §2-A：'court-calendar' 重读分支删除——CourtCalendarPage 自管 watch(visible)
const onMenuSelect = (index: string) => {
  activeTab.value = index
}

// ⑩c-1 认领深链载荷（null=无进行中的认领）：SmsPage 消费后经 claim-handled 复位，
// 保证同一号码二次「去处理」仍能触发（watch 源是原始串，值不变不复发）。壳只持导航态，
// 弹窗实例与取数全在 SmsPage/NumberBindDialog（④b 消费者守卫：NumberBindDialog 恰三屏）。
const smsClaim = ref<NumberClaimTarget | null>(null)

// EC20 三栏化卡：dock「短信记录」→ 短信记录页。只切 tab（无号码预筛能力，
// P1-2 评审后不带号码参数，不谎称按号预填）。
const onEc20NavigateSms = () => {
  activeTab.value = 'sms'
}

// EC20 三栏化卡：常驻右侧第三栏。可见性唯一出处 ec20DockVisible（已登记/已接
// 模块才挂）；折叠态本地 ref，「打开面板」/横幅都经 openEc20Dock 展开。
const ec20DockCollapsed = ref(false)
const ec20DockShown = computed(() => ec20DockVisible(ec20Store.status, ec20Store.devices))
const openEc20Dock = () => {
  ec20DockCollapsed.value = false
}

// EC20 应用内来电横幅投影（唯一出处 ec20CallDisplay.ec20CallBannerView）。
// 接听/拒接是用户显式点击（store.answer/reject 仅 IPC 意图转发，裁决在主进程）
// ——绝不自动接听；「打开面板」展开右侧 dock。不谎称 Windows 通知可交互。
const ec20IncomingBanner = computed(() =>
  ec20CallBannerView(
    ec20Store.callState ?? {
      phase: 'idle',
      callId: null,
      callStatus: null,
      direction: null,
      number: null,
      startedAtMs: null,
      audio: 'off',
      recording: false,
      lastError: null,
    },
  ),
)
const ec20BannerBusy = ref<'answer' | 'reject' | null>(null)
const runEc20BannerAction = async (kind: 'answer' | 'reject', fn: () => Promise<{ ok: boolean; error?: string }>) => {
  if (ec20BannerBusy.value !== null) return
  ec20BannerBusy.value = kind
  try {
    const r = await fn()
    if (!r.ok) ElMessage.warning(r.error || '操作失败')
  } finally {
    ec20BannerBusy.value = null
  }
}
const onBannerAnswer = () => void runEc20BannerAction('answer', () => ec20Store.answer())
const onBannerReject = () => void runEc20BannerAction('reject', () => ec20Store.reject())

// EC20 新短信横幅（ec20:sms-arrived 载荷投影，唯一出处 ec20SmsBannerView）。
// 主进程已过滤历史补收；载荷号码原样（库内归一形态），点击 → 短信页认领深链
// （ec20SmsBannerTarget 唯一出处）；关闭 → store.clearSmsArrived 本地复位。
const ec20SmsBanner = computed(() => (ec20Store.smsArrived ? ec20SmsBannerView(ec20Store.smsArrived) : null))
const onEc20SmsBannerClick = () => {
  const payload = ec20Store.smsArrived
  if (!payload) return
  const target = ec20SmsBannerTarget(payload)
  ec20Store.clearSmsArrived()
  activeTab.value = 'sms'
  smsClaim.value = null
  if (target.claim) smsClaim.value = { number: target.claim.number, hint: target.claim.hint }
}

// EC20-U2：Windows 通知点击（onEc20NotificationClick，Nick 卡 IPC）。目的地投影
// 唯一出处 ec20NotificationTarget：openDock 恒真——点击通知的兜底语义=聚焦应用+
// 展开 dock；sms 预填收件号在 dock 侧消费（同一 store.notificationClick 载荷，
// App 只负责展开、不清除——清除权归 dock 消费方）。
watch(
  () => ec20Store.notificationClick,
  (payload) => {
    if (!payload) return
    const target = ec20NotificationTarget(payload)
    if (target.openDock) openEc20Dock()
  },
)

// 工作台点击导航（目的地口径唯一出处=workbenchDisplay.todoNavTarget，App 只切 tab/复用装载器）
const onWbNavigate = (nav: WorkbenchNav) => {
  activeTab.value = nav.tab === 'cases' ? 'cases' : nav.tab
  if (nav.tab === 'sms') {
    // 先复位再投递（⑩a 统计条 handler 模式）：非认领类切页清掉陈旧 claim
    smsClaim.value = null
    if (nav.claim) smsClaim.value = { number: nav.claim.number, hint: nav.claim.hint }
  }
  if (nav.tab === 'cases') {
    if (nav.openCaseId != null) {
      void casesStore.openWorkspace(nav.openCaseId)
    } else {
      casesStore.statusFilter = 'active'
      void casesStore.loadList()
    }
  } else if (nav.tab === 'call-recordings' && nav.preset === 'pending') {
    void callRecordings.showPending()
  } else if (nav.tab === 'call-recordings' && nav.recordingId != null) {
    // N1：话单/案件时间线直达录音复核。先切 tab（mountedTabs watch flush:'sync' ⇒ 同帧挂载
    // CallRecordingsPage → 其内部 v-if="store.reviewVisible" 挂工作区），再置可见性；
    // 取数仍由工作区挂载后的 openDetail 发起（openReviewWorkspace 只置位不取数）。
    //
    // 已开着另一条录音时（先开复核 → 切到话单页 → 再点「查看录音」）：工作区是 v-if 挂载
    // 模型、只在 onMounted 取数，同一挂载周期内换 reviewId 不会重取——先关再下一帧开，
    // 让它重新挂载走 onMounted（不改工作区内部逻辑，卡面禁令）。
    if (callRecordings.reviewVisible && callRecordings.reviewId !== nav.recordingId) {
      callRecordings.closeReviewWorkspace()
      void nextTick(() => callRecordings.openReviewWorkspace(nav.recordingId as number))
    } else {
      callRecordings.openReviewWorkspace(nav.recordingId)
    }
  }
}

// ④b：通信三事件的 App 侧 UI 副作用（到达展示账本），经 eventHooks 注入页面 store；载荷文本口径逐字保持
const onCallStateChangedUi: NonNullable<CallsEventOptions['onCallStateChanged']> = (data) => {
  physicalDevices.addEvent('通话状态', data.serial, data.state === 0 ? '挂断' : data.state === 1 ? '通话中' : `状态${data.state}`)
}
const onSmsArrivedUi: NonNullable<SmsEventOptions['onSmsArrived']> = (data) => {
  physicalDevices.addEvent('短信到达', data.serial, '')
}
// 彩信载荷运行时为 main.js:893 `{serial,...data}` 摊平（types.d.ts 声明 {serial,data} 系历史失实、D-2 禁改）：窄接口=账本消费面，零漂移
const onMmsArrivedUi = (data: { serial: string; number?: string; subject?: string; attachmentCount?: number }) => {
  const summary = data.number ? `${data.number}${data.subject ? ' [' + data.subject + ']' : ''}` : ''
  physicalDevices.addEvent('彩信到达', data.serial, summary || (data.attachmentCount ? `${data.attachmentCount}个附件` : ''))
}

// QW-4：eventHooks 常量（稳定身份）。模板内联对象字面量会随 App 每次重渲染（clock.nowEpochMs 每秒
// 变化）产生新 prop 身份，令已挂载的三页收到虚假 prop 变更；此处抬成常量后引用恒定。
// 位置约束：三个 handler 均为 const 箭头函数，常量求值不能早于其声明（TDZ），故紧随其后而非置顶。
const callsHooks = { onCallStateChanged: onCallStateChangedUi }
const smsHooks = { onSmsArrived: onSmsArrivedUi }
const mmsHooks = { onMmsArrived: onMmsArrivedUi }

// --- Sync Operations（T1：后端 resolveSyncMonitor 双支持，进度事件键 = canonicalId||serial） ---
const startSyncDevice = async (target: string) => {
  // E4D（2026-11-16）：先开窗再 await——syncHistory 要等主进程能力快照
  //（A9 实测 6-9s）甚至整轮同步才 resolve，旧口径「成功才开窗」让用户点了
  // 数秒无反馈。空 progress 时对话框显示「正在准备同步...」（SyncProgressDialog
  // 空态分支既有）；自动同步的事件驱动开窗路径不动。
  currentSyncTarget.value = target
  showSyncDialog.value = true
  const r = await physicalDevices.syncHistory(target)
  if (!r.ok) {
    // 失败才考虑关窗：该 target 有非终态进度（同步中集合命中=另一轮同步在跑）
    // ⇒ 窗留展示在途进度；无在途进度 ⇒ 关闭，避免「准备中」空窗挂着。
    if (!physicalDevices.syncingDevices.has(target)) {
      showSyncDialog.value = false
    }
    ElMessage.warning(r.error || '启动同步失败')
  }
  // r.ok：窗已开着，无需重复置位（快速同步无进度事件时 resolve 即终态，窗同样成立）
}

const cancelSyncDevice = async (target: string) => {
  const r = await physicalDevices.cancelSync(target)
  if (r.ok) ElMessage.info('正在取消同步...')
}

const closeSyncDialog = () => {
  showSyncDialog.value = false
  // 关窗兜底重读（sync-completed 已由三 store 自订刷新）；同步可能生成开庭→重读单读面（②b）
  void callsStore.refresh()
  void smsStore.refresh()
  void mmsStore.refresh()
  void documentsStore.refreshPage()
  void hearingsStore.refresh()
}

// --- 全局事件挂载（T15a：六域 store attach/detach 各自配对） ---
// §2-M 记账例外：仅剩 2 个无域属主频道经 listenIpc 登记反订阅——onWindowShown（窗口
// 生命周期，壳承接）/ onSubpoenaDownloaded（跨域文书→开庭，组合根承接，同 documentsStore
// 回调先例）。两频道 types.d.ts 均有成员；点式归零（§5-2），括号式仅此后 2 处点名（§5-3）。
type ListenIpcMethod = 'onWindowShown' | 'onSubpoenaDownloaded'
const ipcEventOffs: Array<() => void> = []
function listenIpc(name: ListenIpcMethod, off: (() => void) | undefined): void {
  if (typeof off === 'function') ipcEventOffs.push(off)
}
/** toast 分发（store 零 toast 纪律；文案唯一出处 hearingExtractDisplay） */
function showToasts(items: HearingToast[]): void {
  for (const t of items) {
    if (t.type === 'success') ElMessage.success(t.message)
    else if (t.type === 'warning') ElMessage.warning(t.message)
    else ElMessage.error(t.message)
  }
}
onMounted(() => {
  callRecordings.attach() // 通话录音主进程事件走 store 订阅
  iosImport.attach() // §2-H：导入跨页面存续，回调只转发 handleProgress

  // P1-S3b：应用存续期启动 EC20 通话态轮询——任何页面都能看到来电横幅。
  // 引用计数 1（App 层级）；面板挂载时会再 +1，卸时 -1 不停 App 这路。
  ec20Store.startCallPoll()
  // EC20 三栏化卡：dock 可见性要 status+devices（App 层级常驻轮询，与通话轮询同路）；
  // 全局新短信横幅订阅（ec20:sms-arrived，T15a attach/detach 配对）。
  ec20Store.start()
  ec20Store.attachSmsArrived()
  ec20Store.attachNotificationClick() // EC20-U2：Windows 通知点击（Nick 桥缺席时 no-op）

  // 托盘 hide/show：回窗即重读，使隐藏期间的编辑立即可见；
  // 渲染定时器隐藏期被节流 → 同时重校准，防日计数停留旧日期
  listenIpc('onWindowShown', window.electronAPI['onWindowShown']?.(() => {
    void clock.syncNtpTime()
    if (activeTab.value === 'dashboard') {
      void workbenchStore.refreshAll(clock.nowEpochMs) // 工作台走 refreshAll（含 todo/统计/开庭/新到）
    } else {
      void hearingsStore.refresh() // 其余页面只保证日历单读面不过期
    }
  }))

  // 同步事件：状态写入唯一入口在 devices store handleSyncEvent（T11a），
  // 以下回调只剩 App 自持 UI 副作用：事件流（L-C P2-5：同步完成一行文本单源 syncCompletedEventParts，
  // queryFailed 相位不再谎报「完成 0」）/ 数据刷新 / 对话框自动打开 / 错误 toast
  physicalDevices.attach({
    onSyncProgress: (data, key) => {
      if (!showSyncDialog.value && data.phase !== 'completed' && data.phase !== 'error') {
        currentSyncTarget.value = key
        showSyncDialog.value = true
      }
    },
    onSyncCompleted: (data, key) => {
      const ev = syncCompletedEventParts(data)
      physicalDevices.addEvent(ev.type, key, ev.data)
      // 通信三域刷新已随各自 store attach 订阅（不留第二调用点）；传票短信可生成开庭 → 单读面
      void documentsStore.refreshPage()
      void hearingsStore.refresh()
    },
    onSyncError: (data, key) => {
      physicalDevices.addEvent('同步错误', key, data.error)
      ElMessage.error(`设备 ${physicalDevices.labelFor(key)} 同步出错: ${data.error}`)
    },
    onDeviceError: (data) => {
      physicalDevices.addEvent('设备错误', data.serial, data.error)
    },
  })

  // 文书到达族注册点随域在 documents store；以下＝旧监听行为逐字承接（传票 AI 管线本体
  // 归 hearings.aiExtractAndFill §2-C③，文案 §2-D；info 提示留原处）
  documentsStore.attach({
    onCourtDocsArrived: (data) => {
      physicalDevices.addEvent('法院文书', data.serial, `下载了 ${data.count} 个PDF`)
      void hearingsStore.loadHearingSubpoenas() // 新下载可能含传票 → 日历挂附变化
      void casesStore.loadList()
    },
    onLegalDocsUploaded: (data) => {
      // 事件载荷 {uploaded, subpoenas}：任何入口手动上传同覆盖
      const subpoenas = Array.isArray(data?.subpoenas) ? data.subpoenas : []
      if (subpoenas.length === 0) return
      ElMessage.info(`检测到 ${subpoenas.length} 份传票，正在用 AI 提取开庭信息...`)
      void (async () => {
        for (const sp of subpoenas) {
          // Sequential: avoids API rate limits / DB write conflicts
          if (!sp.file_path) continue
          try {
            showToasts(describeExtractOutcome(await hearingsStore.aiExtractAndFill(sp.file_path)))
          } catch (e) {
            console.error('[LegalDocUpload] AI extract failed for', sp.file_path, e)
          }
        }
      })()
    },
    onMutated: () => {
      // 写操作（归案/改判/删除/重侦）后日历传票挂附可能变化 → 钩子一处
      void hearingsStore.loadHearingSubpoenas()
    },
  })

  // cases-changed 注册点仍在 cases store（列表刷新在 store 内先发起）；App 无额外副作用 ⇒ 空挂载
  casesStore.attach()

  // 传票下载事件 → AI 提取（§2-M 跨域事件：点②；逐文件串行同上口径）
  listenIpc('onSubpoenaDownloaded', window.electronAPI['onSubpoenaDownloaded']?.(async (data) => {
    if (data?.files && data.files.length > 0) {
      const names = data.files.map((f) => f.name).join('、')
      ElMessage.info(`检测到 ${data.files.length} 个传票文件: ${names}，正在使用 AI 提取...`)
      for (const file of data.files) {
        showToasts(describeExtractOutcome(await hearingsStore.aiExtractAndFill(file.filePath)))
      }
    }
  }))

  physicalDevices.init() // T4 首拉折叠视图 + registry 订阅（引用计数共享）

  // 首拉分工（④b/③b/②b）：通信在各自页面 onMounted、文书在 DocumentsPage watch、设置归
  // SettingsPage、工作台自触发；日历首拉走单读面留 App（§3-4 触发点集合不变）。
  void hearingsStore.refresh()
  clock.start()
})

onBeforeUnmount(() => {
  // T15a：全部事件订阅可退订（store detach 各自清零；本地数组逐项调用）
  ec20Store.stopCallPoll() // S3b：退订 App 层级通话轮询（计数归零即停）
  ec20Store.detachSmsArrived() // 三栏化卡：退订全局新短信横幅
  ec20Store.detachNotificationClick() // EC20-U2：退订 Windows 通知点击
  ec20Store.stop() // 三栏化卡：退订 App 层级状态轮询
  callRecordings.detach()
  physicalDevices.detach()
  physicalDevices.release()
  casesStore.detach()
  documentsStore.detach()
  iosImport.detach()
  for (const off of ipcEventOffs.splice(0)) {
    try {
      off()
    } catch {
      /* 卸载期反订阅异常可忽略（与 store detach 同口径） */
    }
  }
  clock.stop() // 双 timer 由 clock store 自清（§2-G）
})
</script>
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
.app-menu :deep(.el-sub-menu__title) {
  color: #bfcbd9;
  background: transparent;
}
.app-menu :deep(.el-sub-menu__title:hover) {
  background-color: #263445;
  color: #409eff;
}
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
  display: flex;
  flex-direction: column;
}
/* EC20 三栏化卡：主区+常驻第三栏（flex 布局；dock 定宽 320px，可折叠成细 rail） */
.app-body {
  display: flex;
  gap: 16px;
  flex: 1;
  min-height: 0;
}
.app-pages {
  flex: 1;
  min-width: 0;
}
.ec20-dock-col {
  width: 320px;
  flex-shrink: 0;
  background: #fff;
  border: 1px solid var(--el-border-color-light);
  border-radius: 6px;
  padding: 12px;
  overflow-y: auto;
  max-height: calc(100vh - 40px);
}
.ec20-dock-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  padding: 6px 0;
  color: var(--el-text-color-secondary);
}
.ec20-dock-col:has(.ec20-dock-rail) {
  width: 36px;
  padding: 8px 4px;
}
.ec20-dock-rail-text {
  writing-mode: vertical-rl;
  letter-spacing: 2px;
  font-weight: 600;
}
.ec20-dock-rail-arrow {
  font-size: 14px;
}
/* .page-header/.el-calendar-table 深选择器随开庭日历页迁 CourtCalendarPage scoped；全局
   style 块按 §2-K 删除（index.css 唯一出处）；`.sms-*`/`.attachment-*` 已随页迁出（④b）。 */
/* 定位全交 EP is-fixed（absolute）；旧 vertical-align 带 px 为非法声明已删（⑨b §2-I） */
.menu-badge { margin-left: 6px; }
.menu-badge-anchor { display: inline-block; width: 0; height: 14px; }
/* 应用内来电横幅（顶部条；不遮侧栏）。非模态——不打断当前操作；
   接听/拒接是用户显式点击，「打开面板」展开右侧 dock。不谎称系统通知可交互。 */
.ec20-incoming-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 14px;
  margin-bottom: 12px;
  background: var(--el-color-warning-light-9);
  border: 1px solid var(--el-color-warning-light-7);
  border-radius: 4px;
}
.ec20-incoming-title {
  font-weight: 600;
  color: var(--el-color-warning-dark-2);
}
.ec20-incoming-actions {
  display: inline-flex;
  gap: 8px;
}
/* EC20 新短信横幅（顶部条，任何页面可见）：点击主体跳短信页认领深链；
   ✕ 仅本地关闭，不自称系统通知可交互。 */
.ec20-sms-banner {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 14px;
  margin-bottom: 12px;
  background: var(--el-color-primary-light-9);
  border: 1px solid var(--el-color-primary-light-7);
  border-radius: 4px;
}
.ec20-sms-main {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex: 1;
  min-width: 0;
  cursor: pointer;
}
.ec20-sms-title {
  font-weight: 600;
  color: var(--el-color-primary-dark-2);
  white-space: nowrap;
}
.ec20-sms-preview {
  color: var(--el-text-color-regular);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
  min-width: 0;
}
.ec20-sms-time {
  color: var(--el-text-color-secondary);
  font-size: 12px;
  white-space: nowrap;
}
.ec20-sms-close {
  flex-shrink: 0;
}
</style>
