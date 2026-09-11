<template>
  <el-drawer
    v-model="store.drawerVisible"
    :title="store.current ? store.current.case_number : '案件'"
    size="60%"
    @close="store.closeCase()"
  >
    <div v-loading="store.detailLoading" v-if="store.current">
      <!-- 案件基本信息 -->
      <el-descriptions :column="2" border size="small">
        <el-descriptions-item label="案号">{{ store.current.case_number }}</el-descriptions-item>
        <el-descriptions-item label="状态">
          <el-tag size="small" :type="store.current.status === 'active' ? 'success' : 'info'">
            {{ store.current.status === 'active' ? '在办' : '已结' }}
          </el-tag>
          <el-button size="small" link type="primary" style="margin-left: 8px" @click="store.setStatus(store.current!.status === 'active' ? 'closed' : 'active')">
            {{ store.current.status === 'active' ? '结案' : '恢复在办' }}
          </el-button>
        </el-descriptions-item>
        <el-descriptions-item label="法院">
          <el-input v-model="editCourt" size="small" placeholder="法院名称" @blur="saveIfChanged" />
        </el-descriptions-item>
        <el-descriptions-item label="案由/案件名">
          <el-input v-model="editTitle" size="small" placeholder="如：追偿权纠纷" @blur="saveIfChanged" />
        </el-descriptions-item>
        <el-descriptions-item label="类型">{{ store.current.case_type }}</el-descriptions-item>
        <el-descriptions-item label="阶段">{{ store.current.stage }}</el-descriptions-item>
        <el-descriptions-item label="当事人" :span="2">
          <el-input v-model="editParties" size="small" placeholder="多个当事人用逗号分隔" @blur="saveIfChanged" />
        </el-descriptions-item>
      </el-descriptions>

      <div style="margin: 14px 0; display: flex; gap: 10px">
        <el-button type="primary" size="small" @click="archiveVisible = true">📦 一键生成卷宗</el-button>
        <el-button size="small" @click="openFolder">打开案件文件夹</el-button>
      </div>

      <!-- 文书：按归档项分区，可改判（即学习） -->
      <h4 style="margin: 18px 0 8px">文书材料（按归档项）</h4>
      <el-empty v-if="!store.groups.length" description="该案号下暂无文书" :image-size="60" />
      <el-collapse v-else>
        <el-collapse-item v-for="g in store.groups" :key="g.itemCode" :title="`${g.itemName}（${g.docs.length}）`">
          <div v-for="d in g.docs" :key="d.id" class="doc-row">
            <span class="doc-name" :title="d.document_name || ''">
              📄 {{ d.doc_title || d.document_name }}
            </span>
            <el-select
              :model-value="g.itemCode"
              size="small"
              style="width: 170px"
              @change="(code: string) => onReclassify(d, code)"
            >
              <el-option v-for="it in checklist" :key="it.code" :label="it.name" :value="it.code" />
            </el-select>
            <el-button size="small" link type="primary" @click="openFile(d.file_path)">定位</el-button>
          </div>
        </el-collapse-item>
      </el-collapse>

      <!-- 时间线 -->
      <h4 style="margin: 18px 0 8px">案件时间线</h4>
      <el-timeline v-if="store.timeline.length">
        <el-timeline-item
          v-for="(e, i) in store.timeline"
          :key="`${e.kind}-${e.refId}-${i}`"
          :timestamp="fmt(e.at)"
          :type="kindColor(e.kind)"
          size="small"
        >
          <b>{{ kindIcon(e.kind) }}</b> {{ e.title }}
        </el-timeline-item>
      </el-timeline>
      <el-empty v-else description="暂无时间线事件" :image-size="60" />
    </div>

    <ArchiveDialog v-model="archiveVisible" />
  </el-drawer>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { useCasesStore } from '../stores/cases';
import type { DocumentRow } from '../db/types';
import type { ChecklistItem } from '../classifier/checklist';
import ArchiveDialog from './ArchiveDialog.vue';

const store = useCasesStore();
const archiveVisible = ref(false);

// 清单经主进程 IPC 取（单一事实源），组件只 import type，不打进渲染层副本
const checklist = ref<ChecklistItem[]>([]);
store.loadChecklist('practical').then((list) => {
  checklist.value = list.filter((c) => !c.generated);
});

const editCourt = ref('');
const editTitle = ref('');
const editParties = ref('');

watch(
  () => store.current,
  (c) => {
    if (!c) return;
    editCourt.value = c.court_name || '';
    editTitle.value = c.title || '';
    try {
      const arr = JSON.parse(c.parties_json || '[]');
      editParties.value = Array.isArray(arr) ? arr.map((p: any) => p.name).filter(Boolean).join('，') : '';
    } catch {
      editParties.value = '';
    }
  },
  { immediate: true }
);

function partiesJson(text: string) {
  const names = text.split(/[，,、;；]/).map((s) => s.trim()).filter(Boolean);
  return JSON.stringify(names.map((name) => ({ name, role: 'unknown' })));
}

async function saveIfChanged() {
  const c = store.current;
  if (!c) return;
  const patch: any = {};
  if ((c.court_name || '') !== editCourt.value) patch.court_name = editCourt.value;
  if ((c.title || '') !== editTitle.value) patch.title = editTitle.value;
  if ((c.parties_json || '[]') !== partiesJson(editParties.value)) patch.parties_json = partiesJson(editParties.value);
  if (Object.keys(patch).length) {
    await store.saveCase(patch);
    ElMessage.success('已保存');
  }
}

async function onReclassify(doc: DocumentRow, code: string) {
  await store.reclassify(doc.id, code);
  ElMessage.success('已记住此分类规则，下次同类文件自动归对');
}

const api = () => (window as any).electronAPI;

function openFile(p: string | null) {
  if (!p) return ElMessage.warning('该记录无文件路径');
  api().openFilePathInFolder(p);
}

async function openFolder() {
  const c = store.current;
  if (c?.folder_path) {
    const r = await api().openFolderPath(c.folder_path);
    if (r && !r.success) ElMessage.warning(r.error || '打开失败');
  } else {
    api().openCourtDownloadDir();
  }
}

const fmt = (s: string) => (s || '').slice(0, 16).replace('T', ' ');
const kindIcon = (k: string) => (({ sms: '💬', document: '📄', hearing: '🕐' }) as Record<string, string>)[k] || '•';
const kindColor = (k: string) => (({ sms: 'info', document: 'primary', hearing: 'danger' }) as Record<string, any>)[k] || 'info';
</script>

<style scoped>
.doc-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 0;
}
.doc-name {
  flex: 1;
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
