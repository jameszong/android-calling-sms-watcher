<template>
  <div class="cases-page">
    <div class="page-header">
      <h2>📁 案件</h2>
      <div class="cases-toolbar">
        <el-input
          v-model="store.keyword"
          placeholder="搜索案号 / 案由 / 法院"
          size="small"
          style="width: 240px"
          clearable
          @keyup.enter="store.loadList()"
          @clear="store.loadList()"
        />
        <el-radio-group v-model="store.statusFilter" size="small" @change="store.loadList()">
          <el-radio-button value="">全部</el-radio-button>
          <el-radio-button value="active">在办</el-radio-button>
          <el-radio-button value="closed">已结</el-radio-button>
        </el-radio-group>
        <el-button size="small" :loading="store.listLoading" @click="store.loadList()">刷新</el-button>
        <el-button size="small" @click="showRules = true">学习规则</el-button>
        <el-button size="small" :loading="classifying" @click="reclassifyAll">重新识别全部文书</el-button>
      </div>
    </div>

    <el-table
      :data="store.rows"
      size="small"
      v-loading="store.listLoading"
      @row-click="(row: CaseRow) => store.openCase(row.case_number)"
      style="cursor: pointer"
      empty-text="暂无案件——收到法院文书并识别到案号后会自动出现在这里"
    >
      <el-table-column prop="case_number" label="案号" min-width="220" />
      <el-table-column prop="court_name" label="法院" min-width="150">
        <template #default="{ row }">{{ row.court_name || '—' }}</template>
      </el-table-column>
      <el-table-column label="类型" width="100">
        <template #default="{ row }">
          <el-tag size="small" :type="caseTypeTag(row.case_type)">{{ caseTypeLabel(row.case_type) }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="阶段" width="100">
        <template #default="{ row }">{{ stageLabel(row.stage) }}</template>
      </el-table-column>
      <el-table-column prop="title" label="案由/案件名" min-width="150">
        <template #default="{ row }">{{ row.title || '—' }}</template>
      </el-table-column>
      <el-table-column label="下次开庭" width="150">
        <template #default="{ row }">{{ row.next_hearing_at ? fmt(row.next_hearing_at) : '—' }}</template>
      </el-table-column>
      <el-table-column label="状态" width="80">
        <template #default="{ row }">
          <el-tag size="small" :type="row.status === 'active' ? 'success' : 'info'">
            {{ row.status === 'active' ? '在办' : '已结' }}
          </el-tag>
        </template>
      </el-table-column>
    </el-table>

    <div class="cases-footer">
      共 {{ store.total }} 件，在办 {{ store.activeCount }} 件
    </div>

    <CaseDetailDrawer />

    <el-dialog v-model="showRules" title="文书分类学习规则" width="640px">
      <div style="font-size: 12px; color: #909399; margin-bottom: 10px">
        你在案件详情里手动改过归类后，系统会从文件名 learned 出规则；下次同类文件自动归对。删除规则即回退到内置规则。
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
import { ref, onMounted, onBeforeUnmount } from 'vue';
import { ElMessage } from 'element-plus';
import { useCasesStore } from '../stores/cases';
import type { CaseRow } from '../db/types';
import type { ChecklistItem } from '../classifier/checklist';
import CaseDetailDrawer from './CaseDetailDrawer.vue';

const store = useCasesStore();
const showRules = ref(false);
const classifying = ref(false);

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

const fmt = (s: string) => (s || '').slice(0, 16).replace('T', ' ');

const caseTypeLabel = (t: string) =>
  (({ civil: '民事', criminal: '刑事', administrative: '行政', enforcement: '执行', bankruptcy: '破产', unknown: '未知' }) as Record<string, string>)[t] || t;

const caseTypeTag = (t: string) =>
  (({ civil: '', criminal: 'danger', administrative: 'warning', enforcement: 'info', bankruptcy: 'warning' }) as Record<string, any>)[t] || 'info';

const stageLabel = (s: string) =>
  (({ first_trial: '一审', second_trial: '二审', retrial: '再审', enforcement: '执行', preservation: '保全', other: '其他', unknown: '—' }) as Record<string, string>)[s] || s;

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

const unsubscribers: (() => void)[] = [];

onMounted(async () => {
  await Promise.all([store.loadList(), store.loadRules(), loadChecklist()]);
  const api = (window as any).electronAPI;
  // 启动迁移完成 / 法院文书下载 / 手动上传 —— 三个事件都要刷案件列表，
  // 以前只在挂载时拉一次，导致新收文书必须重启才出现在案件页。
  for (const key of ['onCasesChanged', 'onCourtDocsArrived', 'onLegalDocsUploaded']) {
    const off = api[key]?.(() => store.loadList());
    if (typeof off === 'function') unsubscribers.push(off);
  }
});

onBeforeUnmount(() => {
  unsubscribers.forEach((fn) => fn());
  unsubscribers.length = 0;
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
</style>
