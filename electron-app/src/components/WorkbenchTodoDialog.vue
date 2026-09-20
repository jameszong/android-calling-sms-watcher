<script setup lang="ts">
/**
 * 手动新建待办对话框（切片②b）——工作台与案件工作区「本案下一步」卡共用一份，
 * 避免同一表单两处各写一遍（「一件事只允许一个出处」）。
 * 零 IPC：取数/落库全走 workbench store；组件只管草稿状态与归一结果提示。
 */
import { reactive, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { useWorkbenchStore } from '../stores/workbench';

const props = defineProps<{
  modelValue: boolean;
  /** 案件工作区打开时预挂本案；工作台为 null（可搜索挂案） */
  presetCaseId?: number | null;
  presetCaseTitle?: string | null;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void;
}>();

const store = useWorkbenchStore();

const draft = reactive({ title: '', dueAt: '', note: '' });
const caseQuery = ref('');
const pickedCase = ref<{ id: number; label: string } | null>(null);
const busy = ref(false);

/** watch 源是原始字符串（两个原始值拼合），不返回新数组/对象——红线：新引用会被按引用比较⇒自触发 */
watch(
  () => `${props.modelValue}:${props.presetCaseId ?? ''}`,
  () => {
    if (!props.modelValue) return;
    draft.title = '';
    draft.dueAt = '';
    draft.note = '';
    caseQuery.value = '';
    pickedCase.value =
      props.presetCaseId != null
        ? { id: props.presetCaseId, label: props.presetCaseTitle || `案件 #${props.presetCaseId}` }
        : null;
  },
  { immediate: true },
);

interface CaseSuggest {
  value: string;
  id: number;
}

async function fetchCases(queryString: string, cb: (items: CaseSuggest[]) => void): Promise<void> {
  const rows = await store.searchCases(queryString);
  cb(
    rows.map((r) => ({
      value: [r.title || `案件 #${r.id}`, r.case_numbers[0]?.case_number].filter(Boolean).join(' · '),
      id: r.id,
    })),
  );
}

function onCaseSelect(item: Record<string, unknown>): void {
  const row = item as unknown as CaseSuggest;
  pickedCase.value = { id: row.id, label: row.value };
}

async function submit(): Promise<void> {
  const title = draft.title.trim();
  if (!title) {
    ElMessage.warning('请输入待办标题');
    return;
  }
  busy.value = true;
  const res = await store.addManual({
    title,
    caseId: pickedCase.value?.id ?? null,
    dueAt: draft.dueAt || null,
    note: draft.note.trim() || null,
  });
  busy.value = false;
  if (!res.ok) {
    ElMessage.error(res.error || '新建待办失败');
    return;
  }
  ElMessage.success('已添加待办');
  emit('update:modelValue', false);
}
</script>

<template>
  <el-dialog
    :model-value="modelValue"
    title="新建待办"
    width="440px"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <el-form label-width="72px" @submit.prevent>
      <el-form-item label="标题">
        <el-input v-model="draft.title" maxlength="120" show-word-limit placeholder="要做什么，一句话说清" />
      </el-form-item>
      <el-form-item label="挂案">
        <div style="display:flex;gap:8px;width:100%;">
          <el-autocomplete
            v-if="!pickedCase"
            v-model="caseQuery"
            :fetch-suggestions="fetchCases"
            placeholder="搜索案件标题 / 案号（可留空）"
            clearable
            style="flex:1;"
            @select="onCaseSelect"
          />
          <template v-else>
            <el-tag closable type="primary" style="max-width:100%;" @close="pickedCase = null">
              {{ pickedCase.label }}
            </el-tag>
          </template>
        </div>
      </el-form-item>
      <el-form-item label="期限">
        <el-date-picker
          v-model="draft.dueAt"
          type="datetime"
          placeholder="可选：截止时间"
          value-format="YYYY-MM-DD HH:mm:ss"
          style="width:100%;"
        />
      </el-form-item>
      <el-form-item label="备注">
        <el-input v-model="draft.note" type="textarea" :rows="2" maxlength="200" placeholder="可选" />
      </el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="emit('update:modelValue', false)">取消</el-button>
      <el-button type="primary" :loading="busy" @click="submit">添加</el-button>
    </template>
  </el-dialog>
</template>
