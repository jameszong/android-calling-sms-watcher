<script setup lang="ts">
/**
 * 短信记录页（切片④b · 原型屏 5，自 App.vue 通信段搬家并补齐新能力）
 *
 * 布局：左号码列表（pin 分组 + 组分页 + 身份卡徽标）/ 右气泡会话（「本案文书」角标
 * + 就地 dialog）/ 顶部搜索。新增：身份卡文案（唯一出口 rendererUtil/identityDisplay）、
 * 归案入口（NumberBindDialog）、链接失效→「复制内容去批量下载」（剪贴板 + 跳转文书库，J 裁决）。
 *
 * 组件零直调 IPC：组/会话/搜索/pin/角标/身份卡走 stores/sms；本案文书 dialog 的
 * 「打开」复用 documents store 的 shell 转发 openLocalPath（同一口径不另立第二出处；
 * openFilePath 无新契约等价物，④a 边界内由任务书 §5.1 点名沿用）。
 * T15a：attach/detach 在本页；App「短信到达」事件流 UI 经 eventHooks 承接。
 * 本页唯一 watch=⑩c-1 认领深链（源为原始串 props.claim?.number，非新对象）。
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { useSmsStore, type SmsEventOptions, type SmsGroupRow } from '../stores/sms';
import { useDocumentsStore } from '../stores/documents';
import { useDevicesStore } from '../stores/devices';
import { formatChatTime, formatLocaleDateTime, formatFileSizeKb } from '../rendererUtil/format';
import { describeNumberIdentity } from '../rendererUtil/identityDisplay';
import { identityBadgeTag, smsDirectionTag } from './commDisplay';
import type { NumberClaimTarget } from './workbenchDisplay';
import NumberBindDialog from './NumberBindDialog.vue';

/**
 * claim=⑩c-1 认领深链（工作台 new_number_claim「去处理」→ App 切页并下传递号号码）：
 * 消费即上抛 claim-handled 让 App 复位（同一号码二次认领还能再触发）。
 * watch 源=props.claim?.number **原始字符串**（引用比较红线，CLAUDE.md 第 4 节）。
 */
const props = defineProps<{ eventHooks?: SmsEventOptions; claim?: NumberClaimTarget | null }>();
const emit = defineEmits<{
  (e: 'navigate', nav: { tab: 'court-docs' }): void;
  (e: 'claim-handled'): void;
}>();

const store = useSmsStore();
const documentsStore = useDocumentsStore();
const devices = useDevicesStore();

// 搜索框草稿（store 只吃最终关键词，草稿不进 store——非 watch 源，无引用比较风险）
const keyword = ref('');

function onSearch(): void {
  void store.search(keyword.value);
}
function onClear(): void {
  keyword.value = '';
  store.exitSearch();
}

// ---------- 归案弹窗（原始值 ref：null=关闭） ----------
const bindNumber = ref<string | null>(null);
/** ⑩c-1 认领深链头部提示（待办 detail 原样）；仅 claim 打开时有值，常规入口 openBind 清零 */
const claimHint = ref('');

function openBind(number: string): void {
  if (!number) return; // 空号不弹窗（旧 `bindNumber = store.currentNumber` 置 null 即不开的语义保留）
  claimHint.value = '';
  bindNumber.value = number;
}

// 认领深链消费：先落提示与预填号（弹窗自身 open watcher 负责复位+取数），再上抛复位。
// **immediate 是惰性挂载（任务 G）的必要条件**：App 在切 tab 的同一 tick 里先置 activeTab
// 再投递 smsClaim，本页此刻尚未挂载（v-if mountedTabs）——首次挂载时 claim 已非空，
// 非 immediate 的 watch 只认变化、会把首次深链整条吞掉。空值分支即 return，常规挂载零副作用。
watch(
  () => props.claim?.number,
  (n) => {
    if (!n) return;
    claimHint.value = props.claim?.hint ?? '';
    bindNumber.value = n;
    emit('claim-handled');
  },
  { immediate: true },
);

function identityFor(number: string) {
  return describeNumberIdentity({ number, identities: store.identities });
}

/** 置顶切换：成功/失败提示口径逐字保持旧 App togglePinSms（失败不静默吞错，规范⑦） */
async function onPin(g: SmsGroupRow): Promise<void> {
  const wasPinned = !!g.pinned_at;
  const res = await store.togglePin(g);
  if (!res.ok) {
    ElMessage.error(res.error || '置顶操作失败');
    return;
  }
  ElMessage.success(`${wasPinned ? '已取消置顶' : '已置顶'}：${g.number}`);
}

// ---------- 本案文书 dialog（原 App showCourtDocsForSms/openCourtDocFile 搬家） ----------
const docsVisible = ref(false);
const docsRows = ref<any[]>([]);
/** 当前 dialog 对应的短信行（「复制内容去批量下载」取 content） */
const docsSourceSms = ref<string | null>(null);

async function showCourtDocs(smsId: number): Promise<void> {
  const res = await store.loadCourtDocsForSms(smsId);
  if (!res.ok) {
    ElMessage.error(res.error);
    return;
  }
  docsRows.value = res.rows;
  docsVisible.value = true;
}

function openDocFromBubble(content: string, smsId: number): void {
  docsSourceSms.value = content;
  void showCourtDocs(smsId);
}

async function openDocFile(filePath: string | null | undefined): Promise<void> {
  if (!filePath) {
    ElMessage.error('文件路径为空');
    return;
  }
  const res = await documentsStore.openLocalPath(filePath);
  if (!res.ok) ElMessage.error('打开失败：' + (res.error || '未知错误'));
}

/** J 裁决：复制短信原文 → 跳文书库页（批量下载工具在 DocumentsPage 内） */
async function copyContentForBatchDownload(): Promise<void> {
  const content = docsSourceSms.value || '';
  if (!content) {
    ElMessage.warning('该短信无正文可复制');
    return;
  }
  try {
    await navigator.clipboard.writeText(content);
    ElMessage.success('短信内容已复制，请在「文书库 → 批量下载」中粘贴处理');
    docsVisible.value = false;
    emit('navigate', { tab: 'court-docs' });
  } catch (e) {
    ElMessage.error(`复制失败：${e instanceof Error ? e.message : e}`);
  }
}

onMounted(() => {
  store.attach(props.eventHooks);
  void store.loadGroups();
});
onBeforeUnmount(() => {
  store.detach();
});
</script>

<template>
  <div>
    <div class="page-header">
      <h2>短信记录</h2>
      <div style="display:flex;gap:8px;">
        <el-input
          v-model="keyword"
          placeholder="搜索短信内容 / 号码..."
          clearable
          style="width:260px;"
          size="small"
          @keyup.enter="onSearch"
          @clear="onClear"
        />
        <el-button type="primary" size="small" @click="onSearch">搜索</el-button>
        <el-button size="small" @click="onClear">刷新</el-button>
      </div>
    </div>

    <el-alert v-if="store.error" type="error" :closable="false" show-icon :title="store.error" style="margin-bottom:8px;" />

    <!-- 搜索结果视图 -->
    <template v-if="store.searching">
      <el-table :data="store.searchResults" stripe size="small" style="width:100%" v-if="store.searchResults.length > 0">
        <el-table-column prop="time" label="时间" width="170">
          <template #default="{ row }">{{ formatLocaleDateTime(row.time) }}</template>
        </el-table-column>
        <el-table-column prop="number" label="号码" width="150">
          <template #default="{ row }">
            <el-button size="small" link type="primary" @click="store.openSearchResult(row.number ?? '')">{{ row.number }}</el-button>
          </template>
        </el-table-column>
        <el-table-column prop="direction" label="方向" width="80">
          <template #default="{ row }">
            <el-tag size="small" :type="smsDirectionTag(row.direction)">{{ row.direction }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column prop="content" label="内容" min-width="200" show-overflow-tooltip />
        <el-table-column label="设备" width="150">
          <template #default="{ row }">{{ devices.labelFor(row.device_id ?? '') }}</template>
        </el-table-column>
      </el-table>
      <el-empty v-else description="未找到匹配的短信" />
    </template>

    <!-- 分组会话视图 -->
    <template v-else>
      <div class="sms-conversation" v-if="store.groups.length > 0">
        <!-- 左侧：号码分组列表（pin 置顶标记 + 组分页 + 身份卡徽标） -->
        <div class="sms-group-list">
          <div
            v-for="g in store.groups"
            :key="g.number"
            class="sms-group-item"
            :class="{ active: store.currentNumber === g.number }"
            @click="store.selectGroup(g.number)"
          >
            <div class="sms-group-avatar">{{ g.number.slice(-4) }}</div>
            <div class="sms-group-info">
              <div class="sms-group-top">
                <span class="sms-group-number">
                  <span v-if="g.pinned_at" class="sms-pin-mark" title="已置顶">📌</span>
                  {{ g.number }}
                </span>
                <span class="sms-group-time">{{ formatChatTime(g.last_time) }}</span>
              </div>
              <div class="sms-group-identity">
                <el-tag
                  size="small"
                  :type="identityBadgeTag(identityFor(g.number).badge)"
                  :title="identityFor(g.number).tooltip"
                >
                  {{ identityFor(g.number).text }}
                </el-tag>
              </div>
              <div class="sms-group-preview">
                <span class="sms-group-direction" :class="g.last_direction === '接收' ? 'in' : 'out'">
                  {{ g.last_direction === '接收' ? '收' : '发' }}
                </span>
                {{ g.last_content || '（无内容）' }}
              </div>
            </div>
            <div class="sms-group-actions">
              <el-badge :value="g.count" :max="99" class="sms-group-badge" />
              <el-button
                size="small"
                link
                class="sms-pin-btn"
                :class="{ pinned: !!g.pinned_at }"
                :title="g.pinned_at ? '取消置顶' : '置顶'"
                @click.stop="onPin(g)"
              >
                📌
              </el-button>
              <el-button size="small" link title="归案（绑定当事人）" @click.stop="openBind(g.number)">⚖</el-button>
            </div>
          </div>
          <div v-if="store.groupsTotal > store.groupPageSize" style="padding:10px;display:flex;justify-content:center;">
            <el-pagination
              :current-page="store.groupPage"
              :page-size="store.groupPageSize"
              :total="store.groupsTotal"
              layout="prev, pager, next"
              @current-change="(p: number) => store.setGroupPage(p)"
              size="small"
            />
          </div>
        </div>

        <!-- 右侧：选中号码的消息气泡 -->
        <div class="sms-message-panel">
          <div v-if="store.currentNumber" class="sms-message-header">
            <div style="display:flex;align-items:center;gap:8px;">
              <span style="font-weight:600;font-size:14px;">{{ store.currentNumber }}</span>
              <el-tag v-if="store.messages.length" size="small" type="info">{{ store.messages.length }} 条</el-tag>
              <el-tag
                size="small"
                :type="identityBadgeTag(identityFor(store.currentNumber).badge)"
                :title="identityFor(store.currentNumber).tooltip"
              >
                {{ identityFor(store.currentNumber).text }}
              </el-tag>
            </div>
            <div style="display:flex;gap:8px;">
              <el-button size="small" @click="openBind(store.currentNumber ?? '')">归案</el-button>
              <el-button size="small" @click="store.loadMessages(store.currentNumber!)">刷新</el-button>
            </div>
          </div>
          <div class="sms-messages" v-if="store.currentNumber">
            <div
              v-for="m in store.messages"
              :key="m.id"
              class="sms-bubble-row"
              :class="m.direction === '接收' ? 'in' : 'out'"
            >
              <div class="sms-bubble" :class="m.direction === '接收' ? 'in' : 'out'">
                <div class="sms-bubble-time">{{ formatChatTime(m.time) }}</div>
                <div class="sms-bubble-content">{{ m.content }}</div>
                <div v-if="(store.courtDocCounts[m.id] ?? 0) > 0" class="sms-bubble-docs">
                  <el-button size="small" link type="primary" @click="openDocFromBubble(m.content ?? '', m.id)">
                    📄 {{ store.courtDocCounts[m.id] }} 个法院文书
                  </el-button>
                </div>
              </div>
            </div>
          </div>
          <div v-else class="sms-message-empty">
            选择左侧号码查看短信对话
          </div>
        </div>
      </div>
      <el-empty v-else description="暂无短信记录" />
    </template>

    <!-- 本案文书 dialog（自 App 搬家 + J 裁决「复制内容去批量下载」） -->
    <el-dialog v-model="docsVisible" title="法院文书" width="650px">
      <el-table :data="docsRows" stripe size="small" style="width: 100%" v-if="docsRows.length > 0">
        <el-table-column prop="document_name" label="文档名称" min-width="200" />
        <el-table-column prop="file_size" label="大小" width="100">
          <template #default="{ row }">{{ formatFileSizeKb(row.file_size) }}</template>
        </el-table-column>
        <el-table-column prop="download_time" label="下载时间" width="180">
          <template #default="{ row }">{{ formatLocaleDateTime(row.download_time) }}</template>
        </el-table-column>
        <el-table-column label="操作" width="80" align="center">
          <template #default="{ row }">
            <el-button size="small" @click="openDocFile(row.file_path)">打开</el-button>
          </template>
        </el-table-column>
      </el-table>
      <el-empty v-else description="暂无法院文书" />
      <template #footer>
        <el-button @click="copyContentForBatchDownload">复制内容去批量下载</el-button>
        <el-button @click="docsVisible = false">关闭</el-button>
      </template>
    </el-dialog>

    <NumberBindDialog
      :model-value="bindNumber != null"
      :raw-number="bindNumber ?? ''"
      :claim-hint="claimHint"
      @update:model-value="(v: boolean) => { if (!v) { bindNumber = null; claimHint = '' } }"
    />
  </div>
</template>

<style scoped>
/* 以下自 App.vue 通信段逐字搬家（.menu-badge 留 App——侧栏角标属主在壳） */
.page-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
}
.page-header h2 {
  margin: 0;
  font-size: 18px;
}
.sms-conversation {
  display: flex;
  height: calc(100vh - 160px);
  border: 1px solid #ebeef5;
  border-radius: 8px;
  overflow: hidden;
  background: #fff;
}
.sms-group-list {
  width: 300px;
  flex-shrink: 0;
  border-right: 1px solid #ebeef5;
  overflow-y: auto;
  background: #fafafa;
}
.sms-group-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 12px;
  cursor: pointer;
  border-bottom: 1px solid #f0f0f0;
  transition: background .15s;
}
.sms-group-item:hover {
  background: #f0f2f5;
}
.sms-group-item.active {
  background: #ecf5ff;
}
.sms-group-avatar {
  width: 38px;
  height: 38px;
  border-radius: 50%;
  background: #409eff;
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  font-weight: 600;
  flex-shrink: 0;
}
.sms-group-info {
  flex: 1;
  min-width: 0;
}
.sms-group-top {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px;
}
.sms-group-number {
  font-size: 13px;
  font-weight: 600;
  color: #303133;
}
.sms-group-time {
  font-size: 11px;
  color: #c0c4cc;
  flex-shrink: 0;
}
.sms-group-preview {
  font-size: 12px;
  color: #909399;
  margin-top: 3px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sms-group-direction {
  display: inline-block;
  width: 14px;
  height: 14px;
  border-radius: 3px;
  font-size: 10px;
  text-align: center;
  line-height: 14px;
  margin-right: 4px;
  vertical-align: middle;
}
.sms-group-direction.in {
  background: #e1f3d8;
  color: #67c23a;
}
.sms-group-direction.out {
  background: #ecf5ff;
  color: #409eff;
}
.sms-group-badge {
  flex-shrink: 0;
}
.sms-message-panel {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: #f5f7fa;
}
.sms-message-header {
  padding: 10px 16px;
  border-bottom: 1px solid #ebeef5;
  background: #fff;
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.sms-messages {
  flex: 1;
  overflow-y: auto;
  padding: 16px;
}
.sms-bubble-row {
  display: flex;
  margin-bottom: 10px;
}
.sms-bubble-row.in {
  justify-content: flex-start;
}
.sms-bubble-row.out {
  justify-content: flex-end;
}
.sms-bubble {
  max-width: 72%;
  padding: 8px 12px;
  border-radius: 10px;
  font-size: 13px;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.05);
}
.sms-bubble.in {
  background: #fff;
  border: 1px solid #ebeef5;
}
.sms-bubble.out {
  background: #409eff;
  color: #fff;
}
.sms-bubble-time {
  font-size: 10px;
  color: #c0c4cc;
  margin-bottom: 3px;
}
.sms-bubble.out .sms-bubble-time {
  color: rgba(255, 255, 255, 0.75);
  text-align: right;
}
.sms-bubble-content {
  white-space: pre-wrap;
  word-break: break-all;
}
.sms-bubble-docs {
  margin-top: 4px;
}
.sms-bubble.out .sms-bubble-docs :deep(.el-button) {
  color: #fff;
}
.sms-message-empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #909399;
}
.sms-pin-mark {
  margin-right: 2px;
}
.sms-group-actions {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}
.sms-pin-btn {
  font-size: 13px;
  color: #c0c4cc;
  padding: 0;
}
.sms-pin-btn.pinned {
  color: #e6a23c;
}
/* ④b 新增：组列表身份卡徽标行 */
.sms-group-identity {
  margin-top: 2px;
}
</style>
