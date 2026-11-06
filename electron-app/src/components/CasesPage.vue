<template>
  <div class="cases-page">
    <!-- ===== 案件列表（原型屏 2；工作区打开时整体让位） ===== -->
    <div v-show="!store.workspaceVisible">
      <div class="page-header">
        <h2>📁 案件</h2>
        <!-- 状态 Tab（D11-2：原 el-radio-group 升级为 el-tabs，带数量角标）
             D15：三个角标一律取 store 的全库计数（allCount/activeCount/closedCount），
             不得用 store.total 或 rows 反推——那些随筛选变，切标签时数字会自己跳。 -->
        <el-tabs v-model="store.statusFilter" @tab-change="store.loadList()" class="status-tabs">
          <el-tab-pane name="">
            <template #label>全部 <span class="tab-count">{{ store.allCount }}</span></template>
          </el-tab-pane>
          <el-tab-pane name="active">
            <template #label>在办 <span class="tab-count">{{ store.activeCount }}</span></template>
          </el-tab-pane>
          <el-tab-pane name="closed">
            <template #label>已结 <span class="tab-count">{{ store.closedCount }}</span></template>
          </el-tab-pane>
        </el-tabs>
        <div class="cases-toolbar">
          <div class="search-box">
            <el-input
              v-model="store.keyword"
              placeholder="搜索案号 / 案件名 / 法院"
              size="small"
              style="width: 220px"
              clearable
              @keyup.enter="store.loadList()"
              @clear="store.loadList()"
            />
            <el-button size="small" :icon="Search" @click="store.loadList()" />
          </div>
          <el-select
            v-model="store.stageFilter"
            size="small"
            style="width: 120px"
            placeholder="阶段：全部"
            clearable
            @change="store.loadList()"
          >
            <el-option v-for="s in STAGE_OPTIONS" :key="s.value" :label="s.label" :value="s.value" />
          </el-select>
          <!-- ⑦-3 裁决 J：remote 搜索（3710 全量 option 卡顿）；选中值/绑定契约不动 -->
          <el-select
            v-model="store.courtFilterId"
            size="small"
            style="width: 180px"
            placeholder="法院：全部"
            clearable
            filterable
            remote
            reserve-keyword
            :remote-method="searchCourts"
            :loading="courtSearching"
            @change="store.loadList()"
          >
            <el-option v-for="c in courtOptions" :key="c.id" :label="c.name" :value="c.id" />
          </el-select>
          <el-button size="small" :loading="store.listLoading" @click="store.loadList()">刷新</el-button>
          <!-- ③b：「学习规则」管理入口随文书域迁往文书库页（DocumentsPage），此处不再放第二入口 -->
          <el-button size="small" :loading="classifying" @click="reclassifyAll">重新识别全部文书</el-button>
          <el-button size="small" type="primary" plain @click="openCreateDialog">＋ 手动建档</el-button>
        </div>
      </div>

      <!-- ①a→①b 交接⑥：域表未就位（启动迁移前窗口）等以可重试提示呈现，不白屏 -->
      <el-alert
        v-if="store.listError"
        type="warning"
        :closable="false"
        show-icon
        style="margin-bottom: 10px"
        :title="store.listError"
      >
        <el-button size="small" type="warning" plain :loading="store.listLoading" @click="store.loadList()">
          重试
        </el-button>
      </el-alert>

      <el-table
        :data="store.rows"
        size="small"
        v-loading="store.listLoading"
               empty-text="暂无案件——手动建档，或收到法院文书识别到案号后自动出现在这里"
      >
        <el-table-column type="expand">
          <template #default="{ row }">
            <div class="expand-row">
              <span class="mini">
                最近动态：{{ row.latest_events.length ? '' : '—' }}
                <template v-for="(e, i) in row.latest_events" :key="i">
                  {{ i ? '；' : '' }}{{ fmtMin(e.at) }} {{ e.text }}
                </template>
              </span>
              <div style="flex: 1"></div>
              <el-button size="small" @click="store.openWorkspace(row.id)">打开工作区</el-button>
              <el-button size="small" @click="store.openWorkspace(row.id, { tab: 'timeline' })">时间线</el-button>
              <el-button size="small" :disabled="!primaryOf(row)" @click="openArchiveForRow(row)">生成卷宗</el-button>
              <el-button size="small" @click="openFolderForRow(row)">打开文件夹</el-button>
            </div>
          </template>
        </el-table-column>
        <el-table-column label="案件 / 程序案号" min-width="260">
          <template #default="{ row }">
            <b class="case-title" @click="store.openWorkspace(row.id)">{{ row.title || '未命名案件' }}</b>
            <!-- D12-4：别名（案件名下方灰色小字） -->
            <div class="alias-row">
              <template v-if="editingAliasId === row.id">
                <el-input
                  v-model="aliasDraft"
                  size="small"
                  style="width: 200px"
                  placeholder="输入别名"
                  @keyup.enter="saveAlias(row.id)"
                />
                <el-button size="small" :icon="Check" type="success" link @click="saveAlias(row.id)" />
                <el-button size="small" :icon="Close" type="danger" link @click="editingAliasId = null" />
              </template>
              <template v-else>
                <span v-if="row.alias" class="alias-text">{{ row.alias }}</span>
                <el-button v-if="row.alias" size="small" :icon="EditPen" link @click.stop="startAliasEdit(row)" title="编辑别名" />
                <el-button v-else size="small" link @click.stop="startAliasEdit(row)" class="alias-add">+ 别名</el-button>
              </template>
            </div>
            <div class="mini num-line">
              <span class="muted">程序案号：</span>
              <el-tag
                v-for="n in row.case_numbers"
                :key="n.id"
                size="small"
                :type="n.is_primary === 1 ? 'primary' : 'info'"
                :effect="n.is_primary === 1 ? 'dark' : 'plain'"
                class="num-tag"
                @click="store.openWorkspace(row.id, { numberId: n.id })"
              >
                {{ numberTagLabel(n) }}
              </el-tag>
              <el-tag v-if="!row.case_numbers.length" size="small" type="info" effect="plain">诉前案件·暂无案号</el-tag>
            </div>
          </template>
        </el-table-column>
        <el-table-column label="当事人" min-width="160">
          <template #default="{ row }">
            <div>{{ partySummaryText(row.party_summary.label) }}</div>
            <div class="mini muted">
              原告 {{ row.party_summary.plaintiff }} · 被告 {{ row.party_summary.defendant }} · 第三人
              {{ row.party_summary.third_party }} · 代理人 {{ row.party_summary.agents }}
            </div>
          </template>
        </el-table-column>
        <el-table-column label="主审法院" min-width="130">
          <template #default="{ row }">{{ row.current_court_name || '—' }}</template>
        </el-table-column>
        <el-table-column label="当前阶段" width="130">
          <template #default="{ row }">
            <el-tag size="small" :type="caseTypeTag(row.case_type)">{{ caseTypeLabel(row.case_type) }}</el-tag>
            <el-tag size="small" type="info" style="margin-left: 4px">{{ stageLabel(row.current_stage) }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="下次开庭" width="130">
          <template #default="{ row }">
            <span v-if="row.next_hearing_at" class="hearing-at">{{ fmtMin(row.next_hearing_at) }}</span>
            <span v-else class="muted">—</span>
          </template>
        </el-table-column>
        <el-table-column label="材料" width="90">
          <template #default="{ row }">
            <el-tag v-if="!row.checklist" size="small" type="info" effect="plain">—</el-tag>
            <el-tag v-else size="small" :type="row.checklist.done < row.checklist.total ? 'warning' : 'success'">
              {{ row.checklist.done }}/{{ row.checklist.total }} 项
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="动态" min-width="150">
          <template #default="{ row }">
            <div v-if="!row.latest_events.length" class="muted mini">—</div>
            <div v-for="(e, i) in row.latest_events" :key="i" class="mini">
              {{ fmtMin(e.at) }} {{ e.text.slice(0, 18) }}
            </div>
          </template>
        </el-table-column>
        <el-table-column label="状态" width="72">
          <template #default="{ row }">
            <el-tag size="small" :type="row.status === 'active' ? 'success' : 'info'">
              {{ row.status === 'active' ? '在办' : '已结' }}
            </el-tag>
          </template>
        </el-table-column>
      </el-table>

      <!-- D15：筛选命中数用 total（随筛选/搜索变），在办用全库 activeCount——
           两件事不同口径，故分开陈述，不再写「共 N 件，本页在办 N 件」的联动措辞。 -->
      <div class="cases-footer">当前筛选 {{ store.total }} 件 · 全库在办 {{ store.activeCount }} 件</div>
    </div>

    <!-- ===== 案件工作区（原型屏 3，整屏替代旧抽屉） ===== -->
    <CaseWorkspace v-if="store.workspaceVisible" @navigate="(nav: WorkbenchNav) => emit('navigate', nav)" />

    <!-- ===== 手动建档（无文书也可先建案件；屏 2 注 1） ===== -->
    <el-dialog v-model="showCreate" title="手动建档（诉前案件，可暂无案号）" width="480px" append-to-body>
      <el-form label-width="80px" size="small">
        <el-form-item label="案件名" required>
          <el-input v-model="createForm.title" placeholder="如：张某 诉 李某 · 民间借贷纠纷" />
        </el-form-item>
        <el-form-item label="案由">
          <el-input v-model="createForm.cause" placeholder="如：民间借贷纠纷" />
        </el-form-item>
        <el-form-item label="我方">
          <el-input v-model="createForm.ourRole" placeholder="如：原告代理人" />
        </el-form-item>
        <el-form-item label="标的额">
          <el-input-number v-model="createForm.subjectAmount" :min="0" :controls="false" placeholder="元" style="width: 160px" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button size="small" @click="showCreate = false">取消</el-button>
        <el-button type="primary" size="small" :loading="creating" @click="createCase">建档并进入工作区</el-button>
      </template>
    </el-dialog>

    <!-- ===== 生成卷宗（列表快捷入口：主案号；工作区内有选号入口） ===== -->
    <ArchiveDialog v-model="showArchive" :case-number="archiveCaseNumber" />

    <!-- ③b：学习规则对话框（含表格/删除）整体迁往 DocumentsPage.vue，此处不留第二份 -->
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, onMounted, onBeforeUnmount } from 'vue';
import { ElMessage } from 'element-plus';
import { Search, EditPen, Check, Close } from '@element-plus/icons-vue';
import { useCasesStore } from '../stores/cases';
// CaseListRowV2 / CaseNumberBrief 为全局形状别名（types.d.ts 声明，第五红线：组件零 ../db/* import）
import {
  STAGE_OPTIONS,
  caseTypeLabel,
  caseTypeTag,
  fmtMin,
  numberTagLabel,
  partySummaryText,
  stageLabel,
} from './caseDisplay';
import CaseWorkspace from './CaseWorkspace.vue';
import ArchiveDialog from './ArchiveDialog.vue';
import type { WorkbenchNav } from './workbenchDisplay';

// N1：CaseWorkspace 的「查看录音」经本页冒泡到 App（与 DocumentsPage/SmsPage 同一跳转链形态）
const emit = defineEmits<{ (e: 'navigate', nav: WorkbenchNav): void }>();

const store = useCasesStore();

/* D12-4: 列表页别名内联编辑 */
const editingAliasId = ref<number | null>(null);
const aliasDraft = ref('');
function startAliasEdit(row: { id: number; alias: string | null }): void {
  editingAliasId.value = row.id;
  aliasDraft.value = row.alias ?? '';
}
async function saveAlias(caseId: number): Promise<void> {
  const val = aliasDraft.value.trim() || null;
  await store.updateAliasDirect(caseId, val);
  editingAliasId.value = null;
}

const showCreate = ref(false);
const classifying = ref(false);
const creating = ref(false);

const createForm = reactive({ title: '', cause: '', ourRole: '', subjectAmount: undefined as number | undefined });

const showArchive = ref(false);
const archiveCaseNumber = ref('');

/* ==================== ⑦-3 裁决 J：法院筛选 remote 搜索 ====================
 * 全量 3710 行不再直接渲染为 option；options 只放当前搜索结果（截前 50）
 * 与已选行（常驻，防 el-select 选中项 label 退化为 id 数字）。
 * 防抖 250ms 对齐仓库既有写法（CasePartyDialog.vue 的 searchTimer 先例）。 */
const COURT_OPTION_LIMIT = 50;
const courtOptions = ref<CourtRow[]>([]);
const courtSearching = ref(false);

let courtSearchTimer: ReturnType<typeof setTimeout> | null = null;
function searchCourts(kw: string): void {
  if (courtSearchTimer) clearTimeout(courtSearchTimer);
  courtSearchTimer = setTimeout(() => void loadCourtOptions(kw), 250);
}

/** 搜索结果 + 已选行合并去重（按 id；先例 CallRecordingReviewDialog.searchCases） */
function withSelectedRow(list: CourtRow[]): CourtRow[] {
  const cur = store.courtFilterId;
  if (cur == null || list.some((c) => c.id === cur)) return list;
  const selected = store.courts.find((c) => c.id === cur);
  return selected ? [selected, ...list] : list;
}

async function loadCourtOptions(kw: string): Promise<void> {
  const k = kw.trim();
  courtSearching.value = true;
  try {
    // 空词（打开下拉/清空）→ 取回全量后客户端取前 50；有词 → 后端 keyword 过滤后同样截 50
    const all = await store.courtList(k ? { keyword: k } : {});
    courtOptions.value = withSelectedRow(all.slice(0, COURT_OPTION_LIMIT));
  } finally {
    courtSearching.value = false;
  }
}

/**
 * 清单仅从主进程取（archive:checklist，缓存在 cases store）——③b：本页只保留
 * 「生成卷宗」打开前的缓存预热（openArchiveForRow）；学习规则对话框的「归入」列名
 * 消费面已随对话框迁往 DocumentsPage。渲染层不得 import classifier/checklist 的
 * 运行时值：否则主进程与渲染层各持一份清单，日后清单改为可 DB 配置时两边会静默错位。
 */
function warmChecklist() {
  void store.loadChecklist('practical');
}

/** 主案号（§3.1 缓存列口径的界面投影）；无主案号 → 列表快捷「生成卷宗」不可用 */
function primaryOf(row: CaseListRowV2): CaseNumberBrief | null {
  return row.case_numbers.find((n) => n.is_primary === 1) ?? null;
}

function openArchiveForRow(row: CaseListRowV2) {
  const p = primaryOf(row);
  if (!p) return;
  archiveCaseNumber.value = p.case_number;
  warmChecklist();
  showArchive.value = true;
}

async function openFolderForRow(row: CaseListRowV2) {
  if (row.folder_path) {
    const r = await store.openLocalFolder(row.folder_path);
    if (r && !r.success) ElMessage.warning(r.error || '打开失败');
  } else {
    await store.openDownloadDir();
  }
}

function openCreateDialog() {
  createForm.title = '';
  createForm.cause = '';
  createForm.ourRole = '';
  createForm.subjectAmount = undefined;
  showCreate.value = true;
}

async function createCase() {
  if (!createForm.title.trim()) {
    ElMessage.warning('请填写案件名');
    return;
  }
  creating.value = true;
  try {
    const r = await store.createCase({
      title: createForm.title.trim(),
      cause: createForm.cause.trim() || null,
      ourRole: createForm.ourRole.trim() || null,
      subjectAmount: createForm.subjectAmount ?? null,
    });
    if (!r.ok || r.caseId == null) {
      ElMessage.error(r.error || '建档失败');
      return;
    }
    showCreate.value = false;
    ElMessage.success('已建档（诉前案件，暂无案号也合法）');
    await store.openWorkspace(r.caseId);
  } finally {
    creating.value = false;
  }
}

async function reclassifyAll() {
  classifying.value = true;
  try {
    const r = await store.classifyAll();
    ElMessage.success(`已回填：哈希 ${r.hashed} 个，分类 ${r.classified} 个`);
  } catch (e: any) {
    ElMessage.error(e?.message || '识别失败');
  } finally {
    classifying.value = false;
  }
}

// ①b：cases-changed 的监听收口在 cases store 的 attach（App.vue 根挂载时注册一次；
// T15a 不变量）。③b：文书两事件的监听改收口在 documents store 的 attach。本组件不注册监听。
onMounted(() => {
  void Promise.all([store.loadList(), store.loadCourts()]).then(() => {
    // 初始 options = 全量前 50（loadCourts 内部即 courtList({}) 取回全量，
    // 直接切片免二次 0.5MB IPC；后续空词/清空走 loadCourtOptions('') 刷新）
    courtOptions.value = withSelectedRow(store.courts.slice(0, COURT_OPTION_LIMIT));
  });
});

onBeforeUnmount(() => {
  if (courtSearchTimer) clearTimeout(courtSearchTimer);
});
</script>

<style scoped>
.status-tabs {
  margin-bottom: 8px;
}
.status-tabs :deep(.el-tabs__header) {
  margin-bottom: 0;
}
.tab-count {
  margin-left: 4px;
  font-size: 12px;
  color: #909399;
  background: #f4f4f5;
  padding: 0 6px;
  border-radius: 10px;
}
.search-box {
  display: flex;
  gap: 6px;
  align-items: center;
}
.cases-toolbar {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
}
.cases-footer {
  margin-top: 10px;
  font-size: 12px;
  color: #909399;
}
.expand-row {
  padding: 10px 14px;
  background: #fafafa;
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.case-title {
  cursor: pointer;
}
.case-title:hover {
  color: var(--el-color-primary);
}
/* D12-4: 别名行 */
.alias-row {
  display: flex;
  align-items: center;
  gap: 2px;
  margin-top: 2px;
  min-height: 20px;
}
.alias-text {
  font-size: 12px;
  color: #909399;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 240px;
}
.alias-add {
  font-size: 12px;
  color: #c0c4cc;
  padding: 0;
}
.alias-add:hover {
  color: var(--el-color-primary);
}
.num-line {
  margin-top: 4px;
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.num-tag {
  cursor: pointer;
}
.hearing-at {
  font-weight: 600;
}
.mini {
  font-size: 12px;
}
.muted {
  color: #909399;
}
</style>
