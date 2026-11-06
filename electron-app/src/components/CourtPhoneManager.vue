<!--
  法院电话管理弹窗（D14-5 + D14-6 共用实现，不做第二份）
  - 消费面两处：案件工作区头部「管理电话」（D14-5）、法院库编辑对话框内嵌电话管理区（D14-6）。
    两处一律挂本组件：列表/核实/增改删逻辑只写一遍，避免「两边口径各写一遍必不一致」。
  - 职责：读（store.loadCourtPhones）、标记已核实（store.courtVerifyPhone，M3 起核实后
    列表重取与案件工作区时间轴刷新都在该动作内完成，本组件不再自己 reload）、
    增/改（courtAddPhone/courtUpdatePhone）、删（courtDeletePhone）。写后列表一律以后端
    重取为准，绝不在前端就地改行（排序与来源列口径在后端，本地改会与后端排名分叉）。
  - 组件零直调 IPC：一律走 stores/cases（案件域唯一取数口）。
  - 号码本身不可改（后端契约：courtUpdatePhone 只收 department/confidence/verified/note），
    故编辑弹窗里号码输入框在编辑态只读，改号请「删除后重加」。
-->
<template>
  <el-dialog
    :model-value="modelValue"
    title="法院电话管理"
    width="760px"
    append-to-body
    :close-on-click-modal="false"
    @update:model-value="onVisible"
  >
    <div class="cpm-bar">
      <span class="cpm-court">{{ courtName || '当前法院' }}</span>
      <span class="cpm-dim">未核实的电话会以橙色提示；核实后即为人工确认口径。</span>
      <div class="cpm-spacer"></div>
      <el-button size="small" :loading="loading" @click="reload">刷新</el-button>
      <el-button size="small" type="primary" plain @click="openEdit(null)">＋ 手动添加电话</el-button>
    </div>

    <el-table :data="rows" size="small" max-height="360" v-loading="loading" empty-text="该法院暂无电话">
      <el-table-column label="电话号码" width="150">
        <template #default="{ row }">
          <b>{{ row.normalized_number }}</b>
        </template>
      </el-table-column>
      <el-table-column label="部门" width="120">
        <template #default="{ row }">{{ row.department || PHONE_EMPTY_TEXT }}</template>
      </el-table-column>
      <el-table-column label="来源" min-width="120">
        <template #default="{ row }">{{ phoneSourceText(row.source_doc_id) }}</template>
      </el-table-column>
      <el-table-column label="置信度" width="90">
        <template #default="{ row }">{{ phoneConfidenceText(row.confidence) }}</template>
      </el-table-column>
      <el-table-column label="状态" width="96">
        <template #default="{ row }">
          <el-tag :type="phoneTagType(row.verified)" size="small">{{ phoneVerifiedText(row.verified) }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="备注" min-width="120">
        <template #default="{ row }">
          <span class="cpm-note" :title="row.note || ''">{{ row.note || PHONE_EMPTY_TEXT }}</span>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="196" fixed="right">
        <template #default="{ row }">
          <el-button v-if="!row.verified" size="small" type="success" link :loading="busyId === row.id" @click="verify(row)">
            标记已核实
          </el-button>
          <el-button size="small" link type="primary" @click="openEdit(row)">编辑</el-button>
          <el-button size="small" link type="danger" :loading="busyId === row.id" @click="remove(row)">删除</el-button>
        </template>
      </el-table-column>
    </el-table>

    <!-- 添加 / 编辑（号码仅在新增时可填；部门可自由输入） -->
    <el-dialog v-model="editVisible" :title="editId == null ? '添加法院电话' : '编辑法院电话'" width="460px" append-to-body>
      <el-form label-width="72px" size="small">
        <el-form-item label="号码" required>
          <el-input
            v-model="editForm.number"
            :disabled="editId != null"
            placeholder="如 010-12345678（编辑态不可改号，请删除后重加）"
          />
        </el-form-item>
        <el-form-item label="部门">
          <el-select
            v-model="editForm.department"
            filterable
            allow-create
            default-first-option
            clearable
            placeholder="立案庭 / 审判庭 / 执行局 / 财务室…"
            style="width: 100%"
          >
            <el-option v-for="d in PHONE_DEPARTMENTS" :key="d" :label="d" :value="d" />
          </el-select>
        </el-form-item>
        <el-form-item label="备注">
          <el-input v-model="editForm.note" type="textarea" :rows="2" placeholder="如「王书记员」「总机转 8123」" />
        </el-form-item>
      </el-form>
      <div v-if="editErr" class="cpm-err">{{ editErr }}</div>
      <template #footer>
        <el-button size="small" @click="editVisible = false">取消</el-button>
        <el-button size="small" type="primary" :loading="saving" @click="submitEdit">保存</el-button>
      </template>
    </el-dialog>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { useCasesStore } from '../stores/cases';
import {
  PHONE_DEPARTMENTS,
  PHONE_EMPTY_TEXT,
  phoneConfidenceText,
  phoneSourceText,
  phoneTagType,
  phoneVerifiedText,
} from './courtPhoneDisplay';

const props = defineProps<{
  modelValue: boolean;
  /** 目标法院 ID；null = 未关联法院（弹窗不取数、操作全禁用） */
  courtId: number | null;
  /** 展示用法院名（空则显示「当前法院」） */
  courtName?: string | null;
}>();

const emit = defineEmits<{ (e: 'update:modelValue', v: boolean): void; (e: 'changed'): void }>();

const store = useCasesStore();

const loading = ref(false);
const saving = ref(false);
const busyId = ref<number | null>(null);

/** 行一律取 store 缓存（三处展示面共用一份，写后重取即同步到头部与法院库表格） */
const rows = computed<CourtNumberRow[]>(() => {
  const id = props.courtId;
  if (id == null) return [];
  return store.courtPhonesByCourt[id] ?? [];
});

async function reload(): Promise<void> {
  if (props.courtId == null) return;
  loading.value = true;
  try {
    await store.loadCourtPhones(props.courtId);
  } finally {
    loading.value = false;
  }
}

/** 弹窗打开即取数（watch 源＝原始值 courtId + 可见布尔，不返回新数组） */
watch(
  () => props.modelValue,
  (open) => {
    if (open) void reload();
  },
);

/** 打开态换法院（工作区切换案件）→ 重取，避免展示上一个法院的电话 */
watch(
  () => props.courtId,
  (id) => {
    if (props.modelValue && id != null) void reload();
  },
);

function onVisible(v: boolean): void {
  emit('update:modelValue', v);
}

/* ==================== 编辑 / 新增 ==================== */

/** courtId=null（未关联法院）时的警告文案（openEdit 与 verify 共用，本文件内单源） */
const NO_COURT_WARNING = '当前案件未关联法院，无法管理电话';

const editVisible = ref(false);
const editErr = ref('');
const editId = ref<number | null>(null);
const editForm = reactive({ number: '', department: '', note: '' });

function openEdit(row: CourtNumberRow | null): void {
  if (props.courtId == null) {
    ElMessage.warning(NO_COURT_WARNING);
    return;
  }
  editErr.value = '';
  editId.value = row?.id ?? null;
  editForm.number = row?.normalized_number ?? '';
  editForm.department = row?.department ?? '';
  editForm.note = row?.note ?? '';
  editVisible.value = true;
}

async function submitEdit(): Promise<void> {
  const courtId = props.courtId;
  if (courtId == null) return;
  const department = editForm.department.trim() || null;
  const note = editForm.note.trim() || null;

  saving.value = true;
  try {
    if (editId.value == null) {
      const number = editForm.number.trim();
      if (!number) {
        editErr.value = '号码不能为空';
        return;
      }
      const r = await store.courtAddPhone({ courtId, phoneNumber: number, department, note });
      if (!r.ok) {
        editErr.value = r.error || '添加失败';
        return;
      }
      ElMessage.success('电话已添加（未核实，请确认后标记）');
    } else {
      const r = await store.courtUpdatePhone(editId.value, { department, note });
      if (!r.ok) {
        editErr.value = r.error || '更新失败';
        return;
      }
      ElMessage.success('电话已更新');
    }
    editVisible.value = false;
    await reload();
    emit('changed');
  } finally {
    saving.value = false;
  }
}

/* ==================== 核实 / 删除 ==================== */

async function verify(row: CourtNumberRow): Promise<void> {
  const courtId = props.courtId;
  if (courtId == null) {
    ElMessage.warning(NO_COURT_WARNING);
    return;
  }
  busyId.value = row.id;
  try {
    // M3：核实走 store 单一动作——列表重取与时间轴刷新都在 courtVerifyPhone 内部完成
    // （上轴谓词口径在 caseDomain 后端），组件侧不再重复取列表。
    const r = await store.courtVerifyPhone(row.id, courtId);
    if (!r.ok) {
      ElMessage.error(r.error || '标记失败');
      return;
    }
    ElMessage.success(`${row.normalized_number} 已标记为已核实`);
    emit('changed');
  } finally {
    busyId.value = null;
  }
}

async function remove(row: CourtNumberRow): Promise<void> {
  try {
    await ElMessageBox.confirm(
      `确认删除法院电话 ${row.normalized_number}${row.department ? `（${row.department}）` : ''}？`,
      '删除法院电话',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' },
    );
  } catch {
    return; // 用户取消
  }
  busyId.value = row.id;
  try {
    const r = await store.courtDeletePhone(row.id);
    if (!r.ok) {
      ElMessage.error(r.error || '删除失败');
      return;
    }
    ElMessage.success('电话已删除');
    await reload();
    emit('changed');
  } finally {
    busyId.value = null;
  }
}
</script>

<style scoped>
.cpm-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
  flex-wrap: wrap;
}
.cpm-court {
  font-size: 13px;
  font-weight: 600;
  color: #303133;
}
.cpm-dim {
  font-size: 12px;
  color: #909399;
}
.cpm-spacer {
  flex: 1;
}
.cpm-note {
  display: inline-block;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: bottom;
  color: #606266;
}
.cpm-err {
  color: #f56c6c;
  font-size: 13px;
}
</style>
