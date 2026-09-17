<template>
  <div class="cases-page">
    <!-- ===== 案件列表（原型屏 2；工作区打开时整体让位） ===== -->
    <div v-show="!store.workspaceVisible">
      <div class="page-header">
        <h2>📁 案件</h2>
        <div class="cases-toolbar">
          <el-input
            v-model="store.keyword"
            placeholder="搜索案号 / 案件名 / 法院"
            size="small"
            style="width: 220px"
            clearable
            @keyup.enter="store.loadList()"
            @clear="store.loadList()"
          />
          <el-radio-group v-model="store.statusFilter" size="small" @change="store.loadList()">
            <el-radio-button value="">全部</el-radio-button>
            <el-radio-button value="active">在办</el-radio-button>
            <el-radio-button value="closed">已结</el-radio-button>
          </el-radio-group>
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
          <el-select
            v-model="store.courtFilterId"
            size="small"
            style="width: 180px"
            placeholder="法院：全部"
            clearable
            filterable
            @change="store.loadList()"
          >
            <el-option v-for="c in store.courts" :key="c.id" :label="c.name" :value="c.id" />
          </el-select>
          <el-button size="small" :loading="store.listLoading" @click="store.loadList()">刷新</el-button>
          <el-button size="small" @click="showRules = true">学习规则</el-button>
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

      <div class="cases-footer">共 {{ store.total }} 件，本页在办 {{ store.activeCount }} 件</div>
    </div>

    <!-- ===== 案件工作区（原型屏 3，整屏替代旧抽屉） ===== -->
    <CaseWorkspace v-if="store.workspaceVisible" />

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

    <el-dialog v-model="showRules" title="文书分类学习规则" width="640px">
      <div style="font-size: 12px; color: #909399; margin-bottom: 10px">
        你在案件工作区里手动改过归类后，系统会从文件名 learned 出规则；下次同类文件自动归对。删除规则即回退到内置规则。
      </div>
      <el-table :data="store.rules" size="small" max-height="380" empty-text="尚无学习到的规则">
        <el-table-column prop="keyword" label="文件名关键词" min-width="140" />
        <el-table-column label="归入" min-width="150">
          <template #default="{ row }">{{ itemName(row.item_code) }}（{{ row.item_code }}）</template>
        </el-table-column>
        <el-table-column prop="scope" label="作用域" width="110" />
        <el-table-column prop="hit_count" label="命中" width="70" />
        <el-table-column label="操作" width="80">
          <template #default="{ row }">
            <el-button size="small" link type="danger" @click="removeRule(row.id)">删除</el-button>
          </template>
        </el-table-column>
      </el-table>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, onMounted } from 'vue';
import { ElMessage } from 'element-plus';
import { useCasesStore } from '../stores/cases';
import type { ChecklistItem } from '../classifier/checklist';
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

const store = useCasesStore();
const showRules = ref(false);
const showCreate = ref(false);
const classifying = ref(false);
const creating = ref(false);

const createForm = reactive({ title: '', cause: '', ourRole: '', subjectAmount: undefined as number | undefined });

const showArchive = ref(false);
const archiveCaseNumber = ref('');

/**
 * 清单仅从主进程取（archive:checklist）。
 * 渲染层不得 import classifier/checklist 的运行时值：否则主进程与渲染层各持一份
 * 清单，日后清单改为可 DB 配置时两边会静默错位。
 */
const checklistItems = ref<ChecklistItem[]>([]);
const nameByCode = ref<Record<string, string>>({});

async function loadChecklist() {
  if (checklistItems.value.length) return;
  checklistItems.value = await store.loadChecklist('practical');
  nameByCode.value = Object.fromEntries(checklistItems.value.map((c) => [c.code, c.name]));
}

const itemName = (code: string) => nameByCode.value[code] || code;

/** 主案号（§3.1 缓存列口径的界面投影）；无主案号 → 列表快捷「生成卷宗」不可用 */
function primaryOf(row: CaseListRowV2): CaseNumberBrief | null {
  return row.case_numbers.find((n) => n.is_primary === 1) ?? null;
}

function openArchiveForRow(row: CaseListRowV2) {
  const p = primaryOf(row);
  if (!p) return;
  archiveCaseNumber.value = p.case_number;
  loadChecklist();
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

async function removeRule(id: number) {
  // T11b：删除 + 规则列表 reload 归 store（本组件只转发 + 组织提示文案）
  const res = await store.deleteRule(id);
  ElMessage.success(
    res && res.recomputedDocs
      ? `规则已删除，${res.recomputedDocs} 份非人工文书已重算`
      : '规则已删除',
  );
}

store.loadChecklist('practical'); // 学习规则对话框的「归入」列名（单一出处仍是主进程）

// ①b：cases-changed / court-docs-arrived / legal-docs-uploaded 的监听收口在
// cases store 的 attach（App.vue 根挂载时注册一次；T15a 不变量）。本组件不注册监听。
onMounted(() => {
  void Promise.all([store.loadList(), store.loadRules(), store.loadCourts()]);
});
</script>

<style scoped>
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
