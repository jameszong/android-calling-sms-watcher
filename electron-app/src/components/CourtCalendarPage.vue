<template>
  <!-- 开庭日历（收尾卡 §2-A：模板自 App.vue :110-195 逐字抽出；行数据/表单/传票缓存
       全走 stores/hearings 单读写面，零 electronAPI 直调）。
       新建/编辑开庭对话框随页迁入并 append-to-body（§2-B）：传票 AI 事件可从任意 tab
       打开对话框，v-show 隐藏父容器内的就地渲染会不可见——挂 body 保持迁移前可见性。 -->
  <div class="page-header">
    <h2>开庭日历</h2>
    <div style="display:flex;gap:8px;">
      <el-button size="small" @click="openPdfImport" :loading="hearingsStore.aiExtracting">从 PDF 导入</el-button>
      <el-button size="small" @click="pushAllHearings" :loading="pushingAll" type="warning">同步到企业微信</el-button>
      <el-button type="primary" size="small" @click="hearingsStore.openAddDialog()">新建开庭</el-button>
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
              <div v-if="hearingsStore.hearingSubpoenaDocs(h).length > 0 || h.source_pdf_path" style="margin-top:6px;display:flex;flex-wrap:wrap;gap:6px;">
                <el-tag
                  v-for="d in hearingsStore.hearingSubpoenaDocs(h)"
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
              <el-button size="small" @click="hearingsStore.openEditDialog(h)">编辑</el-button>
              <el-button size="small" type="danger" @click="deleteHearing(h.id)">删除</el-button>
            </div>
          </div>
        </el-card>
      </div>
    </div>
  </div>

  <!-- 新建/编辑开庭对话框（§2-B append-to-body：从任意 tab 被事件打开时可见） -->
  <el-dialog v-model="hearingsStore.showHearingDialog" :title="hearingsStore.editingHearingId ? '编辑开庭' : '新建开庭'" width="500px" append-to-body @close="hearingsStore.resetHearingForm()">
    <el-form label-width="90px" size="small" @submit.prevent>
      <el-form-item label="法院名称" required>
        <el-input v-model="hearingsStore.hearingForm.court_name" placeholder="如：宣威市人民法院" />
      </el-form-item>
      <el-form-item label="案号" required>
        <el-input v-model="hearingsStore.hearingForm.case_number" placeholder="如：（2026）云0381民初3259号" />
      </el-form-item>
      <el-form-item label="开庭时间" required>
        <el-date-picker v-model="hearingsStore.hearingForm.hearing_time" type="datetime" placeholder="选择开庭时间" format="YYYY-MM-DD HH:mm" value-format="YYYY-MM-DD HH:mm:ss" style="width:100%;" />
      </el-form-item>
      <el-form-item label="开庭地点">
        <el-input v-model="hearingsStore.hearingForm.hearing_location" placeholder="如：第十审判法庭" />
      </el-form-item>
      <el-form-item label="备注">
        <el-input v-model="hearingsStore.hearingForm.notes" type="textarea" :rows="2" placeholder="备注信息" />
      </el-form-item>
      <el-form-item label="关联传票">
        <div style="display:flex;gap:8px;width:100%;align-items:center;">
          <el-input v-model="hearingsStore.hearingForm.source_pdf_path" placeholder="选择传票 PDF 文件" readonly style="flex:1;" />
          <el-button size="small" @click="hearingsStore.pickPdf()">选择 PDF</el-button>
          <el-button v-if="hearingsStore.hearingForm.source_pdf_path" size="small" type="danger" @click="hearingsStore.hearingForm.source_pdf_path = ''">清除</el-button>
        </div>
      </el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="hearingsStore.showHearingDialog = false">取消</el-button>
      <el-button type="primary" @click="onSubmitHearing">{{ hearingsStore.editingHearingId ? '保存' : '确定' }}</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
// 收尾卡 §2-A/§2-D/§2-L 执行注记：行集/表单/对话框态/传票缓存/AI 管线全在
// stores/hearings（toast 经 hearingExtractDisplay 纯函数出口在本组件分发）；
// 「同步到企业微信」按钮整体随页走（pushingAll 页本地 + settingsForms.pushNow，
// 三态文案唯一出处 rendererUtil/hearingPushDisplay——与设置页通知仓同一口径）；
// 时钟按日口径取 stores/clock（东八区 NTP）。
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { useHearingsStore, docFileName, formatHearingTime } from '../stores/hearings'
import { useClockStore } from '../stores/clock'
import { useDocumentsStore } from '../stores/documents'
import { useSettingsFormsStore } from '../stores/settingsForms'
import { pushNowOutcome } from '../rendererUtil/hearingPushDisplay'
import { describeExtractOutcome, describePushOutcome, type HearingToast } from '../rendererUtil/hearingExtractDisplay'

const props = defineProps<{ visible: boolean }>()

const hearingsStore = useHearingsStore()
const clock = useClockStore()
const documentsStore = useDocumentsStore()
const settingsForms = useSettingsFormsStore()

// 页内 UI 态（原 App :364-369；对话框/表单态已并入 hearings store §2-C）
const calendarDate = ref(new Date())
const hearingFilter = ref<'upcoming' | 'all' | 'date'>('upcoming')
const selectedDate = ref<string | null>(null)
const pushingAll = ref(false)

// 进日历即重读单读面 store（承接原 onMenuSelect 'court-calendar' 分支 :488-491，
// 覆盖其它页新增/删除开庭后的过期快照；事件源同一：tab 可见性变化）。
// **immediate 是惰性挂载（任务 G）的必要条件**：本页改为首次访问才挂载，挂载瞬间
// visible 已是 true，非 immediate 的 watch 收不到「false→true」，首次进入将不重读。
watch(
  () => props.visible,
  (v) => {
    if (v) void hearingsStore.refresh()
  },
  { immediate: true },
)

// 传票缓存触发点集合不变（§3-4）：rows 身份串 watch，**无 immediate 的历史理由**是
// 「初始装载靠 App onMounted 首拉 refresh 换 rows 触发」——该理由随惰性挂载（任务 G）
// 失效：本页首次挂载时 App 的首拉早已完成、rows 不会再变，非 immediate 的 watch 永远不
// 触发 ⇒ 日历传票挂附列静默为空。故改 immediate：挂载即按当前 rows 补一次缓存
// （loadHearingSubpoenas 幂等：按案号并发重取，重复调用只多一次读）。
// ②b 收口修复（Tom P1-1）口径保持：行集刷新唯一经 store 换 rows ⇒ 一处承接全部刷新点。
// watch 源返回拼接串（原始值按值比较），不得返回新建数组/对象（死循环红线）。
watch(
  () => hearingsStore.rows.map((h) => `${h.id}:${h.case_number ?? ''}`).join(','),
  () => {
    void hearingsStore.loadHearingSubpoenas()
  },
  { immediate: true },
)

// Filtered hearings based on current filter（行集来自 stores/hearings 单读面；按日比较走东八区时钟）
const filteredHearings = computed(() => {
  const rows = hearingsStore.rows
  if (hearingFilter.value === 'upcoming') {
    // Include today and all future dates (compare date-only strings, East-8 clock)
    const today = clock.todayDateKey
    return rows.filter((h) => h.hearing_time >= today)
  }
  if (hearingFilter.value === 'date' && selectedDate.value) {
    // selectedDate.value is already "YYYY-MM-DD" string from calendar data.day
    const dateStr = selectedDate.value
    return rows.filter((h) => h.hearing_time.startsWith(dateStr))
  }
  return rows
})

// 日历红点日期集（同一行集派生；refresh 换数组引用即触发重算）
const hearingDates = computed(() => new Set(hearingsStore.rows.map((h) => (h.hearing_time || '').substring(0, 10))))

/** toast 分发（store 零 ElMessage 纪律；文案出处 hearingExtractDisplay / 组件即时提示） */
function showToasts(items: HearingToast[]): void {
  for (const t of items) {
    if (t.type === 'success') ElMessage.success(t.message)
    else if (t.type === 'warning') ElMessage.warning(t.message)
    else ElMessage.error(t.message)
  }
}

const onCalendarMonthChange = () => {
  // Calendar month changed - reload hearings for new month if needed
  void hearingsStore.refresh()
}

const onCalendarDateClick = (data: { day: string }) => {
  selectedDate.value = data.day
  hearingFilter.value = 'date'
}

const setHearingFilter = (filter: 'upcoming' | 'all' | 'date') => {
  hearingFilter.value = filter
  if (filter !== 'date') selectedDate.value = null
}

// 「从 PDF 导入」：openPdfPicker 取路径（不碰表单）→ AI 管线 → 结果 toast
const openPdfImport = async () => {
  const filePath = await hearingsStore.choosePdfPath()
  if (!filePath) return
  showToasts(describeExtractOutcome(await hearingsStore.aiExtractAndFill(filePath)))
}

// 提交：写库/校验/推送结果结构化返回，toast 按 step 分发（文案逐字原 App :741-764）
const onSubmitHearing = async () => {
  const out = await hearingsStore.submitHearing()
  switch (out.step) {
    case 'invalid':
      ElMessage.warning(out.message)
      break
    case 'update-failed':
      ElMessage.error(out.error)
      break
    case 'updated':
      ElMessage.success('已更新')
      break
    case 'add-failed':
      ElMessage.error(out.error)
      break
    case 'added':
      showToasts([{ type: 'success', message: '已添加' }, ...describePushOutcome(out.push)])
      break
  }
}

const deleteHearing = async (id: number) => {
  const r = await hearingsStore.deleteHearing(id)
  if (!r.ok) {
    ElMessage.error(r.error || '删除失败')
    return
  }
  ElMessage.success('已删除')
}

// ⑤b（K 裁决）：hearing:pushNow 契约（settingsForms.pushNow 转发），三态文案
// 唯一出处 rendererUtil/hearingPushDisplay（与 SettingsPage 通知仓按钮共享同一口径）
const pushAllHearings = async () => {
  pushingAll.value = true
  const out = pushNowOutcome(await settingsForms.pushNow())
  showToasts([out])
  pushingAll.value = false
}

// §2-L：本机打开文件归 documents store 唯一出处（openLocalPath 薄转发），
// 失败 toast 在组件层（与 DocumentsPage/SmsPage 既有口径一致；空路径静默早退逐字原 App）
const openFilePath = async (fp: string | null | undefined) => {
  if (!fp) return
  const r = await documentsStore.openLocalPath(fp)
  if (!r.ok) ElMessage.error('打开失败：' + (r.error || '未知错误'))
}
</script>

<style scoped>
/* 收尾卡 §2-A：以下两段自 App.vue scoped style 逐字随页迁入
   （各页自带 .page-header 是本仓惯例——App 的 scoped 不会漏进来，见 SettingsPage 注释）。 */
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

/* Prevent el-calendar table overflow */
:deep(.el-calendar-table) {
  table-layout: fixed;
}
:deep(.el-calendar-table .el-calendar-day) {
  overflow: hidden;
}
</style>
