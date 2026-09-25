<!--
  选案字段（⑩a §4，P4「一件事只允许一个出处」）：
  「远程搜索既有案件 + ＋新建就地建档」的共用块——归案对话框与复核工作区（D8-1 起替代旧复核弹窗）唯一入口。
  背景：同能力曾在复核弹窗（remote 搜索）与录音页去归案（案号自由文本 prompt）各写一份、
  其一未升级，本组件收敛之（缺陷即「两处各写一遍必然不一致」先例的第三次兑现）。

  纪律：
  - 取数一律经 cases store 薄转发（searchCaseOptions/ensureCaseByNumber），组件零直调 IPC；
  - 展示口径唯一出口 caseOptionDisplay.caseOptionFullLabel，不在此自拼；
  - 「清空」语义 = 移出案件（emit null）；EP 2.14.2 clear 产 undefined，在 onPick 归一为 null；
  - 建案失败要说清（ElMessage.error），建案成功但搜索回填失败只让下拉暂缺行、不误报失败
    （③b D-5 口径原样迁入）。
-->
<template>
  <div class="cpf">
    <el-select
      :model-value="modelValue"
      class="cpf-select"
      filterable
      remote
      reserve-keyword
      :clearable="allowClear"
      :placeholder="placeholder"
      :remote-method="search"
      :loading="loading"
      @update:model-value="onPick"
    >
      <el-option v-for="c in mergedOptions" :key="c.id" :label="caseOptionFullLabel(c)" :value="c.id" />
    </el-select>
    <el-button size="small" @click="createVisible = !createVisible">＋ 新建</el-button>
    <div v-if="createVisible" class="cpf-create">
      <el-input
        v-model="newCaseNumber"
        size="small"
        placeholder="输入完整案号后自动建案并选中"
        @keyup.enter="ensure"
      />
      <el-button size="small" type="primary" :loading="creating" @click="ensure">建案并选中</el-button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { useCasesStore } from '../stores/cases';
import { caseOptionFullLabel, type CaseOptionRow } from './caseOptionDisplay';

const props = withDefaults(
  defineProps<{
    /** 选中的案件 id；null = 未选/已清空（移出案件语义由调用方解释） */
    modelValue: number | null;
    /** clearable=「移出案件」入口；批量归案等不允许空目标的场景传 false */
    allowClear?: boolean;
    placeholder?: string;
    /** 当前已绑案件行（可能落在远程搜索窗口外）：仅用于保证选中项有可读标签 */
    currentRow?: CaseOptionRow | null;
  }>(),
  { allowClear: true, placeholder: '按案号搜索（如 (2026)沪01民初1234号）', currentRow: null },
);

const emit = defineEmits<{ (e: 'update:modelValue', v: number | null): void }>();

const casesStore = useCasesStore();
const options = ref<CaseOptionRow[]>([]);
const loading = ref(false);
const createVisible = ref(false);
const newCaseNumber = ref('');
const creating = ref(false);

/** 当前案件行不在搜索结果里时并进选项，否则下拉只剩裸 id（③b 起 id 不是用户口径） */
const mergedOptions = computed<CaseOptionRow[]>(() => {
  const cur = props.currentRow;
  if (cur && props.modelValue === cur.id && !options.value.some((c) => c.id === cur.id)) {
    return [cur, ...options.value];
  }
  return options.value;
});

async function search(kw: string): Promise<void> {
  loading.value = true;
  try {
    // V2 行结构上是 CaseOptionRow 超集（Pick 子集关系），取最小形状即可；unshift 保留行同形
    const list: CaseOptionRow[] = await casesStore.searchCaseOptions(kw);
    // 已选案件即使不在搜索结果里也要留在选项中，否则下拉显示空 ID（自复核弹窗原口径迁入）
    const cur = props.modelValue;
    if (cur != null && !list.some((c) => c.id === cur)) {
      const keep = mergedOptions.value.find((c) => c.id === cur);
      if (keep) list.unshift(keep);
    }
    options.value = list;
  } finally {
    loading.value = false;
  }
}

function onPick(v: number | null | undefined): void {
  // EP 2.14.2：clearable 清空产 undefined——归一为 null（②卡 value-on-clear 教训）
  emit('update:modelValue', v ?? null);
}

async function ensure(): Promise<void> {
  const num = newCaseNumber.value.trim();
  if (!num) {
    ElMessage.warning('请输入完整案号');
    return;
  }
  creating.value = true;
  try {
    const created = await casesStore.ensureCaseByNumber(num);
    if (!created.ok || created.id == null) {
      ElMessage.error(`建案失败：${created.error || '未知原因'}`);
      return;
    }
    // 新案必命中「按案号搜索」，用远程刷新把它带进选项。搜索失败只让下拉暂缺行
    // （案件已建成），不得误报「建案失败」，选中赋值必须照跑（③b D-5 口径）。
    if (!options.value.some((c) => c.id === created.id)) {
      try {
        await search(num);
      } catch { /* 下拉暂缺行：不影响建案结果 */ }
    }
    emit('update:modelValue', created.id);
    newCaseNumber.value = '';
    createVisible.value = false;
    ElMessage.success(`已建案：${created.caseNumber ?? num}`);
  } finally {
    creating.value = false;
  }
}

// 打开即种子一页（EP 2.14.2 下拉展开也会触发 remote-method('')，双保障——⑦ 记账）
onMounted(() => {
  void search('');
});
</script>

<style scoped>
.cpf {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.cpf-select {
  flex: 1;
  min-width: 220px;
}
.cpf-create {
  display: flex;
  gap: 8px;
  width: 100%;
}
</style>
