<template>
  <el-dialog v-model="visible" title="一键生成卷宗" width="600px" append-to-body>
    <el-form label-width="90px" size="small">
      <el-form-item label="案号">
        <span>{{ caseNumber }}</span>
      </el-form-item>
      <el-form-item label="清单模板">
        <el-select v-model="template" style="width: 240px" @change="previewMissing">
          <el-option label="实用版（按诉讼进程 10 项）" value="practical" />
          <!--
            评查版（诉讼/刑事/非诉）本期不提供：早期草案的条目名称与顺序派生自
            Elastic License 2.0 仓库的数据表，已删除；待按公开行业规范独立
            取证后开放（见 src/classifier/checklist.ts 头部说明）。
          -->
        </el-select>
      </el-form-item>
      <el-form-item label="完整度">
        <div style="width: 100%">
          <div class="miss-line">
            当前清单 {{ items.length }} 项，已有材料 {{ withDocs }} 项
          </div>
          <el-alert
            v-if="missing.length"
            type="warning"
            :closable="false"
            show-icon
            title="以下必需材料缺失（仍会生成，打印前请自行补齐）"
            :description="missing.join('、')"
            style="margin-top: 6px"
          />
        </div>
      </el-form-item>
      <el-form-item label="输出位置">
        <span style="font-size: 12px; color: #909399">案件文件夹 / 归档 / 日期（封面+登记表+卷内目录 docx，卷宗材料.pdf 带页码）</span>
      </el-form-item>
    </el-form>

    <div v-if="progress" class="miss-line" style="margin-bottom:8px">
      {{ progressLabel }}
      <el-progress :percentage="progressPct" :stroke-width="6" :show-text="false" style="margin-top:4px" />
    </div>

    <div v-if="result">
      <el-divider content-position="left">生成结果</el-divider>
      <div v-for="f in result.files || []" :key="f.path" class="out-file">
        <span>{{ kindLabel(f.kind) }}</span>
        <span class="out-path" :title="f.path">{{ baseName(f.path) }}</span>
        <el-button size="small" link type="primary" @click="reveal(f.path)">定位</el-button>
      </div>
      <div v-if="result.pages" class="miss-line">卷宗材料共 {{ result.pages }} 页</div>
      <div v-for="w in result.warnings || []" :key="w" class="warn-line">⚠️ {{ w }}</div>
    </div>

    <template #footer>
      <el-button size="small" @click="visible = false">关闭</el-button>
      <el-button v-if="result?.ok" size="small" @click="openOutDir">打开归档目录</el-button>
      <el-button type="primary" size="small" :loading="building" @click="build">
        {{ result?.ok ? '重新生成' : '开始生成' }}
      </el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { useCasesStore } from '../stores/cases';
// ①b props 化：案号由调用方传入（工作区/列表各持自己的号）；
// 第五红线：不 import ../db/*——清单形状取自 classifier（非 db 域），
// 模板与结果类型从 store 签名推导（契约唯一出处仍是 store/主进程）。
import type { ChecklistItem } from '../classifier/checklist';

const props = defineProps<{ modelValue: boolean; caseNumber: string }>();
const emit = defineEmits<{ (e: 'update:modelValue', v: boolean): void }>();


const store = useCasesStore();
// 契约从 store 签名推导（模板枚举/结果形状的唯一出处在 store 与主进程）
type Template = Parameters<typeof store.buildArchive>[1];
type BuildArchiveResult = Awaited<ReturnType<typeof store.buildArchive>>;
const visible = computed({
  get: () => props.modelValue,
  set: (v: boolean) => emit('update:modelValue', v),
});

const template = ref<Template>('practical');
const items = ref<ChecklistItem[]>([]);
const missing = ref<string[]>([]);
const building = ref(false);
const result = ref<BuildArchiveResult | null>(null);
const progress = ref<{ phase: string; done: number; total: number } | null>(null);

const PHASE_TEXT: Record<string, string> = {
  group: '整理归档清单',
  merge: '合并卷宗 PDF 与页码',
  docx: '生成封面/登记表/卷内目录',
  done: '完成',
};
const progressLabel = computed(() =>
  progress.value
    ? `${PHASE_TEXT[progress.value.phase] || progress.value.phase}（${progress.value.done}/${progress.value.total || '?'}）`
    : '',
);
const progressPct = computed(() => {
  const p = progress.value;
  if (!p) return 0;
  if (p.phase === 'done') return 100;
  const base = { group: 5, merge: 20, docx: 70 }[p.phase as 'group' | 'merge' | 'docx'] ?? 0;
  const span = p.phase === 'merge' ? 50 : p.phase === 'docx' ? 25 : 15;
  return Math.min(99, base + Math.round((p.done / (p.total || 1)) * span));
});

const withDocs = computed(() => {
  const codes = new Set(store.groups.map((g) => g.itemCode));
  return items.value.filter((it) => !it.generated && codes.has(it.code)).length;
});

function previewMissing() {
  // 清单经 IPC 取自主进程（单一事实源），渲染层不携带副本
  store.loadChecklist(template.value).then((list) => {
    items.value = list;
    const have = new Set(store.groups.map((g) => g.itemCode));
    missing.value = list
      .filter((it) => !it.generated && it.required && !have.has(it.code))
      .map((it) => it.name);
  });
}

async function build() {
  if (!props.caseNumber) {
    ElMessage.warning('该案还没有主案号，先生成/绑定案号再打卷宗');
    return;
  }
  building.value = true;
  progress.value = null;
  const off = store.subscribeArchiveProgress((d) => {
    progress.value = { phase: d.phase, done: d.done, total: d.total };
  });
  try {
    result.value = await store.buildArchive(props.caseNumber, template.value);
    if (result.value.ok) {
      ElMessage.success('卷宗已生成');
      previewMissing();
    } else {
      ElMessage.error((result.value as any).error || '生成失败');
    }
  } catch (e: any) {
    ElMessage.error(e?.message || '生成失败');
  } finally {
    if (typeof off === 'function') off();
    progress.value = null;
    building.value = false;
  }
}

const baseName = (p: string) => (p || '').split(/[\\/]/).pop() || p;
const reveal = (p: string) => void store.openLocalFile(p);
const openOutDir = async () => {
  if (!result.value?.outDir) return;
  const r = await store.openLocalFolder(result.value.outDir);
  if (r && !r.success) ElMessage.warning(r.error || '打开失败');
};
const kindLabel = (k: string) =>
  (({ cover: '封面', register: '登记表', catalog: '卷内目录', merged_pdf: '卷宗PDF' }) as Record<string, string>)[k] || k;

watch(visible, (v) => {
  if (v) {
    result.value = null;
    previewMissing();
  }
});
</script>

<style scoped>
.miss-line {
  font-size: 12px;
  color: #606266;
}
.warn-line {
  font-size: 12px;
  color: #e6a23c;
  margin-top: 4px;
}
.out-file {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  padding: 2px 0;
}
.out-path {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #303133;
}
</style>
