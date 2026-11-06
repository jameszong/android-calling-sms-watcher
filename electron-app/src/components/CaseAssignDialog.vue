<!--
  归案对话框（⑩a §4）：替换录音页旧的「ElMessageBox.prompt 输完整案号」自由文本路径。
  旧形态只在本地 300 行缓存里逐字全等匹配（大库搜不到），未命中还提示「请先在案件页创建」（断链）；
  本对话框 = 关联优先（CasePickerField 远程搜索）+ 新增次之（就地建案），写路径不变：
  确认仅经 store.assignCase(id, caseId|null)（callAudio:assignCase；2026-11-06 语义：
  归案=确认保留，同时置 keep_decision=1 并恢复 'discarded'→'finalized'；
  移出案件（caseId=null）只清 case_id，不改此前的人工保留决策）。
  清空 = 移出案件（保留旧 prompt「留空以移出」语义）。
  写成功后经 rendererUtil/refreshOpenCaseWorkspace 唯一编排口重取已打开的案件工作区。
-->
<template>
  <el-dialog
    :model-value="modelValue"
    :title="`归入案件 · #${recordingId ?? ''}`"
    width="560px"
    :close-on-click-modal="false"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="cad-current">
      当前：<b>{{ currentCaseText }}</b>
    </div>
    <CasePickerField v-model="picked" :current-row="currentRow" />
    <div class="cad-hint">
      按案号搜索选择既有案件，或「＋ 新建」就地建档并选中；清空后确认 = 移出案件。
    </div>
    <template #footer>
      <el-button @click="close">取消</el-button>
      <el-button type="primary" :loading="submitting" :disabled="recordingId == null" @click="submit">
        确认归案
      </el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { useCallRecordingsStore } from '../stores/callRecordings';
// 2026-11-06 跨页刷新唯一编排口（时间轴/通信 tab 随归案落库重取）
import { refreshOpenCaseWorkspace } from '../rendererUtil/refreshOpenCaseWorkspace';
import { caseOptionFullLabel, type CaseOptionRow } from './caseOptionDisplay';
import CasePickerField from './CasePickerField.vue';

const props = withDefaults(
  defineProps<{
    modelValue: boolean;
    recordingId: number | null;
    /** 该录音当前已绑案件（null = 未归案） */
    currentCaseId?: number | null;
    /** 已绑案件的展示行（可能落在页面 300 行窗口外，取不到则只提示「已归案」） */
    currentRow?: CaseOptionRow | null;
  }>(),
  { currentCaseId: null, currentRow: null },
);

const emit = defineEmits<{ (e: 'update:modelValue', v: boolean): void }>();

const store = useCallRecordingsStore();
const picked = ref<number | null>(null);
const submitting = ref(false);

/* watch 源用原始值（布尔开关），不返回对象——自触发死循环事故教训（CLAUDE.md 强制规范 1）。
   每次打开都以行的当前绑案为草稿；关闭不清草稿（下次打开会重置）。 */
watch(
  () => props.modelValue,
  (open) => {
    if (open) picked.value = props.currentCaseId ?? null;
  },
  { immediate: true },
);

const currentCaseText = computed(() => {
  if (props.currentRow) return caseOptionFullLabel(props.currentRow);
  return props.currentCaseId != null ? '已归案（案号不在本地窗口）' : '未归案';
});

function close(): void {
  emit('update:modelValue', false);
}

async function submit(): Promise<void> {
  if (props.recordingId == null) return;
  submitting.value = true;
  try {
    const target = picked.value;
    // T-7（⑩a 收口批）：草稿与现状相等 = 空操作（未归案+留空确认 / 已归案未换选，含双 null）
    // ——不写库、不弹「已移出/已归入」虚假 toast；中性提示后关闭。真正换案/移出走下方原路径。
    if (target === (props.currentCaseId ?? null)) {
      ElMessage.info('未做变更');
      close();
      return;
    }
    const r = await store.assignCase(props.recordingId, target);
    if (r.ok) {
      ElMessage.success(target == null ? '已移出案件' : '已归入案件');
      close();
      // 2026-11-06 跨页刷新：归案/移出（target 任意）都改案件侧投影，
      // 已打开的案件工作区经唯一编排口重取（未写库的空操作分支在上方已提前返回，不刷）。
      await refreshOpenCaseWorkspace();
    } else {
      ElMessage.error(r.error || '归案失败');
    }
  } finally {
    submitting.value = false;
  }
}
</script>

<style scoped>
.cad-current {
  margin-bottom: 10px;
  font-size: 13px;
}
.cad-hint {
  margin-top: 8px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
</style>
