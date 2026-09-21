<script setup lang="ts">
/**
 * 建议采纳的选择对话框（切片②b）——工作台与案件工作区「本案下一步」共用一份：
 * - 文书归案建议（族 1）：多候选 → 选案（候选单选 + 案件远程搜索兜底）；
 * - 代字法院建议（族 2）：suggestedCourtId=null（歧义/未命中）→ 选法院，可内联新建（courtSave）。
 * 零 IPC：accept 走 workbench store，法院主数据走 cases store；watch 源只用原始值。
 */
import { computed, reactive, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { useWorkbenchStore } from '../stores/workbench';
import { useDocumentsStore } from '../stores/documents';
import { useCasesStore } from '../stores/cases';

const props = defineProps<{
  modelValue: boolean;
  /** 目标建议 id（0=未指定；行数据从 store 现取，避免对象 prop 的引用比较问题） */
  suggestionId: number;
  /**
   * 采纳动作属主（调用方显式声明，③b 收口 P1）：决定 confirm 走哪个 store 的
   * acceptSuggestion——写后只刷新属主侧（documents 刷文书流 / workbench 刷 todo 流），
   * 另一侧在页面下次可见时自会重拉（防双写环）。
   */
  owner: 'workbench' | 'documents';
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void;
}>();

const wb = useWorkbenchStore();
const doc = useDocumentsStore();
const casesStore = useCasesStore();

/**
 * 行数据两个 store 可能同 id 同形（court_document 建议同源）：先查 wb 再回落 doc，
 * 只用于**展示**（标题/候选/建议法院）；写路径由 owner prop 显式路由（见 confirm），
 * 不按列表成员猜——两列表同 id 并存时旧写法会恒走 wb 侧，文书库页采纳后本页不刷
 * （③b 收口 P1 根因）。
 */
const wbSuggestion = computed(() => wb.suggestions.find((s) => s.id === props.suggestionId) ?? null);
const docSuggestion = computed(() => doc.suggestions.find((s) => s.id === props.suggestionId) ?? null);
const suggestion = computed(() => wbSuggestion.value ?? docSuggestion.value);
const mode = computed<'case' | 'court'>(() => (suggestion.value?.subjectKind === 'court_document' ? 'case' : 'court'));

/**
 * court 分支下拉选项（main 线收尾卡②：打开卡顿修复）。旧模板对 3710 个法院行
 * 一次性渲染 3710 个 el-option DOM，主线程阻塞 1–3s；改 el-select-v2（虚拟化，
 * 只渲染可视区）后选项数据走本 computed：纯对象映射开销可忽略，computed 缓存
 * ⇒ 仅在 courts 缓存（⑦ 不变量：恒全量或空）变化时重算一次。
 */
const courtOptions = computed(() =>
  casesStore.courts.map((c) => ({ value: c.id, label: c.name })),
);

const draft = reactive({
  selectedCaseId: null as number | null,
  caseQuery: '',
  caseOptions: [] as { value: string; id: number }[],
  selectedCourtId: null as number | null,
  newCourtName: '',
  newCourtCode: '',
  busy: false,
});

/** watch 源：原始值拼接串（modelValue + suggestionId），无新对象——红线 */
watch(
  () => `${props.modelValue}:${props.suggestionId}`,
  () => {
    if (!props.modelValue) return;
    const s = suggestion.value;
    draft.selectedCaseId = s && s.candidates.length === 1 ? s.candidates[0].caseId : null;
    draft.caseQuery = '';
    draft.caseOptions = [];
    draft.selectedCourtId = s?.suggestedCourtId ?? null;
    draft.newCourtName = '';
    draft.newCourtCode = '';
    if (mode.value === 'court') void casesStore.loadCourts();
  },
);

async function searchCaseOpts(q: string): Promise<void> {
  if (!q.trim()) {
    draft.caseOptions = [];
    return;
  }
  const rows = await wb.searchCases(q);
  draft.caseOptions = rows.map((r) => ({
    value: [r.title || `案件 #${r.id}`, r.case_numbers[0]?.case_number].filter(Boolean).join(' · '),
    id: r.id,
  }));
}

async function confirm(): Promise<void> {
  const s = suggestion.value;
  if (!s) {
    emit('update:modelValue', false);
    return;
  }
  draft.busy = true;
  try {
    if (mode.value === 'case') {
      // 零候选允许空选直采：后端 link:accept 对无案建议自动建档（caseDomain
      // ensureCaseFromCaseNumberOnDb，与工作台「0 候选＝服务端自动建档」同口径）；
      // 有候选（>1）则必须人工选案。
      if (draft.selectedCaseId == null && s.candidates.length > 0) {
        ElMessage.warning('请选择归入的案件');
        return;
      }
      // owner 显式路由（prop，调用方声明）：属主侧写后自刷，另一侧页面可见时重拉
      const res = props.owner === 'documents'
        ? await doc.acceptSuggestion(s.id, { caseId: draft.selectedCaseId })
        : await wb.acceptSuggestion(s.id, { caseId: draft.selectedCaseId });
      if (!res.ok) {
        ElMessage.error(res.error || '采纳失败');
        return;
      }
    } else {
      let courtId = draft.selectedCourtId;
      if (courtId == null && draft.newCourtName.trim()) {
        const saved = await casesStore.courtSave({
          name: draft.newCourtName.trim(),
          standardCode: draft.newCourtCode.trim() || null,
        });
        if (!saved.ok) {
          ElMessage.error(saved.error || '新建法院失败');
          return;
        }
        courtId = saved.courtId ?? null;
      }
      if (courtId == null) {
        ElMessage.warning('请选择法院，或输入新建法院名称');
        return;
      }
      const res = await wb.acceptSuggestion(s.id, { courtId });
      if (!res.ok) {
        ElMessage.error(res.error || '采纳失败');
        return;
      }
    }
    ElMessage.success('已采纳');
    emit('update:modelValue', false);
  } finally {
    draft.busy = false;
  }
}
</script>

<template>
  <el-dialog
    :model-value="modelValue"
    :title="mode === 'case' ? '选择归入的案件' : '确认法院'"
    width="460px"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div v-if="!suggestion" style="color:#909399;">该建议已处理或不在当前列表。</div>
    <template v-else>
      <div style="margin-bottom:10px;color:#606266;">对象：{{ suggestion.subjectTitle || '（无标题）' }}</div>
      <template v-if="mode === 'case'">
        <el-radio-group
          v-if="suggestion.candidates.length > 0"
          v-model="draft.selectedCaseId"
          style="display:flex;flex-direction:column;gap:6px;align-items:flex-start;"
        >
          <el-radio v-for="c in suggestion.candidates" :key="c.caseId" :value="c.caseId">
            {{ c.title || '（无标题）' }}<span v-if="c.numberBrief">（{{ c.numberBrief }}）</span>
          </el-radio>
        </el-radio-group>
        <div v-else style="color:#909399;margin-bottom:8px;">没有既有候选案件——直接采纳将自动建档；也可搜索指定：</div>
        <el-select
          v-model="draft.selectedCaseId"
          filterable
          remote
          :remote-method="searchCaseOpts"
          placeholder="搜索案件标题 / 案号"
          style="width:100%;margin-top:8px;"
          clearable
        >
          <el-option v-for="o in draft.caseOptions" :key="o.id" :label="o.value" :value="o.id" />
        </el-select>
      </template>
      <template v-else>
        <!-- 虚拟化下拉（收尾卡②）：EP2.14.2 el-select-v2 未设 value-on-clear 时清空产
             undefined（非 ''），仍会被 confirm 的 ==null 守卫拦住，但为守住
             draft.selectedCourtId: number|null 的声明类型，显式钉 null。 -->
        <el-select-v2
          v-model="draft.selectedCourtId"
          :options="courtOptions"
          filterable
          placeholder="选择法院主数据中的法院"
          clearable
          :value-on-clear="null"
          style="width:100%;"
        />
        <el-divider>或新建法院</el-divider>
        <div style="display:flex;gap:8px;">
          <el-input v-model="draft.newCourtName" placeholder="法院全称" />
          <el-input v-model="draft.newCourtCode" placeholder="代字（如京0105）" style="width:150px;" />
        </div>
      </template>
    </template>
    <template #footer>
      <el-button @click="emit('update:modelValue', false)">取消</el-button>
      <el-button type="primary" :loading="draft.busy" :disabled="!suggestion" @click="confirm">确定</el-button>
    </template>
  </el-dialog>
</template>
