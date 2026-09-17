<!--
  主体库对话框（屏 3「主体库」按钮 · ①b；原型只给按钮无屏 → 最小闭环，§7 裁决表）
  - party:list 搜索（姓名/证件号）；行＝名称/类型/证件状态/号码/跨案件数。
  - 编辑：party:save 全字段；证件号撞库（conflictPartyId）→ 引导去「合并」。
  - 合并入口：选 from（当前行）+ to（搜索另一主体）→ party:merge 双确认。
  组件零直调 IPC：一律走 stores/cases。
-->
<template>
  <el-dialog v-model="visible" title="主体库" width="760px" append-to-body :close-on-click-modal="false">
    <div class="bar">
      <el-input
        v-model="kw"
        placeholder="搜姓名 / 证件号"
        clearable
        size="small"
        style="width: 240px"
        @keyup.enter="reload"
        @clear="reload"
      />
      <el-button size="small" @click="reload">搜索</el-button>
      <el-button size="small" type="primary" plain @click="openEdit(null)">＋ 新建主体</el-button>
    </div>

    <el-table :data="rows" size="small" max-height="360" v-loading="loading">
      <el-table-column prop="name" label="名称" min-width="130" />
      <el-table-column label="类型" width="86">
        <template #default="{ row }">{{ partyKindLabel(row.kind) || '—' }}</template>
      </el-table-column>
      <el-table-column label="证件" width="96">
        <template #default="{ row }">
          <el-tag size="small" :type="row.verified ? 'success' : 'warning'">
            {{ row.verified ? '已验证' : row.id_number ? '待验证' : '缺证件号' }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="号码" min-width="180">
        <template #default="{ row }">
          <el-tag
            v-for="n in row.numbers.slice(0, 3)"
            :key="n.contact_id"
            size="small"
            :type="n.valid_to ? 'info' : 'primary'"
            :class="{ strike: !!n.valid_to }"
            style="margin-right: 4px"
          >
            {{ n.number }}<template v-if="n.label">·{{ n.label }}</template>
          </el-tag>
          <span v-if="row.numbers.length > 3" class="dim">＋{{ row.numbers.length - 3 }}</span>
          <span v-if="!row.numbers.length" class="dim">—</span>
        </template>
      </el-table-column>
      <el-table-column prop="case_count" label="案件数" width="70" />
      <el-table-column label="操作" width="120" fixed="right">
        <template #default="{ row }">
          <el-button link type="primary" size="small" @click="openEdit(row)">编辑</el-button>
          <el-button
            link
            type="warning"
            size="small"
            :disabled="!!row.merged_into"
            @click="startMerge(row)"
          >
            合并
          </el-button>
        </template>
      </el-table-column>
    </el-table>
    <div v-if="!loading && !rows.length" class="dim" style="text-align: center; padding: 12px">
      无匹配主体{{ kw ? '' : '（域内还没有数据）' }}
    </div>

    <!-- 编辑 / 新建 -->
    <el-dialog v-model="editVisible" :title="edit.id ? '编辑主体' : '新建主体'" width="520px" append-to-body>
      <el-form label-width="88px" size="small">
        <el-form-item label="名称" required>
          <el-input v-model="edit.name" />
        </el-form-item>
        <el-form-item label="主体类型">
          <el-radio-group v-model="edit.kind">
            <el-radio value="person">自然人</el-radio>
            <el-radio value="org">法人/组织</el-radio>
          </el-radio-group>
        </el-form-item>
        <el-form-item label="证件类型">
          <el-select v-model="edit.idKind" clearable filterable allow-create default-first-option style="width: 100%">
            <el-option v-for="k in ID_KINDS" :key="k" :value="k" :label="k" />
          </el-select>
        </el-form-item>
        <el-form-item label="证件号码">
          <el-input v-model="edit.idNumber" placeholder="改号需与另一主体不冲突；冲突会被拒并提示改走合并" />
        </el-form-item>
        <template v-if="edit.kind === 'person'">
          <el-form-item label="性别">
            <el-radio-group v-model="edit.gender">
              <el-radio value="male">男</el-radio>
              <el-radio value="female">女</el-radio>
            </el-radio-group>
          </el-form-item>
        </template>
        <template v-else>
          <el-form-item label="法定代表人">
            <el-input v-model="edit.legalRepresentative" />
          </el-form-item>
          <el-form-item label="工商注册名">
            <el-input v-model="edit.orgName" placeholder="与名称不一致时填（用于文书核对）" />
          </el-form-item>
        </template>
        <el-form-item label="地址">
          <el-input v-model="edit.address" />
        </el-form-item>
        <el-form-item label="备注">
          <el-input v-model="edit.note" type="textarea" :rows="2" />
        </el-form-item>
      </el-form>
      <div v-if="editErr" class="err">{{ editErr }}</div>
      <template #footer>
        <el-button size="small" @click="editVisible = false">取消</el-button>
        <el-button size="small" type="primary" :loading="busy" @click="saveEdit">保存</el-button>
      </template>
    </el-dialog>

    <!-- 合并 -->
    <el-dialog v-model="mergeVisible" title="合并主体" width="520px" append-to-body>
      <div style="font-size: 13px; line-height: 1.7">
        把 <b>{{ mergeFrom?.name }}</b>（从）并入 →（到，主记录保留）：
      </div>
      <el-input
        v-model="mergeKw"
        placeholder="搜目标主体（姓名/证件号）"
        size="small"
        clearable
        style="margin: 8px 0"
        @keyup.enter="searchTo"
        @clear="toHits = []"
      >
        <template #append><el-button @click="searchTo">搜</el-button></template>
      </el-input>
      <div class="pick-list">
        <div
          v-for="p in toHits"
          :key="p.id"
          class="pick-row"
          :class="{ on: mergeToId === p.id }"
          @click="mergeToId = p.id"
        >
          <span class="nm">{{ p.name }}</span>
          <el-tag size="small" type="info">{{ partyKindLabel(p.kind) || '—' }}</el-tag>
          <span class="dim">{{ p.id_number || '无证件号' }} · {{ p.case_count }} 案</span>
        </div>
        <div v-if="!toHits.length" class="dim" style="padding: 10px; text-align: center">搜索后从这里点选目标</div>
      </div>
      <div class="dim" style="margin-top: 6px">合并＝从主体退场（merged_into 指向目标），案件关系、号码、代理关系全部重挂到目标；不可撤销。</div>
      <template #footer>
        <el-button size="small" @click="mergeVisible = false">取消</el-button>
        <el-button size="small" type="danger" :loading="busy" :disabled="mergeToId == null" @click="doMerge">确认合并</el-button>
      </template>
    </el-dialog>

    <template #footer>
      <el-button size="small" @click="visible = false">关闭</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { useCasesStore } from '../stores/cases';
import { partyKindLabel } from './caseDisplay';

const props = defineProps<{ modelValue: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [v: boolean] }>();
const store = useCasesStore();

const visible = computed({
  get: () => props.modelValue,
  set: (v) => emit('update:modelValue', v),
});

const ID_KINDS = ['身份证', '统一社会信用代码', '营业执照', '军官证', '护照'];

const kw = ref('');
const rows = ref<PartyLibraryRow[]>([]);
const loading = ref(false);
const busy = ref(false);

// 打开时拉一屏（源用原始值，防新数组 getter 自触发——CLAUDE.md watch 红线）
watch(
  () => props.modelValue,
  (open) => {
    if (open) void reload();
  },
);

async function reload(): Promise<void> {
  loading.value = true;
  try {
    rows.value = await store.partyList({ keyword: kw.value.trim() || undefined, limit: 50 });
  } finally {
    loading.value = false;
  }
}

/* ==================== 编辑 / 新建 ==================== */

const editVisible = ref(false);
const editErr = ref('');
const edit = reactive({
  id: null as number | null,
  name: '',
  kind: 'person',
  idKind: '',
  idNumber: '',
  gender: '',
  address: '',
  note: '',
  legalRepresentative: '',
  orgName: '',
});

function openEdit(row: PartyLibraryRow | null): void {
  editErr.value = '';
  edit.id = row?.id ?? null;
  edit.name = row?.name ?? '';
  edit.kind = row?.kind === 'org' ? 'org' : 'person';
  edit.idKind = row?.id_kind ?? '';
  edit.idNumber = row?.id_number ?? '';
  edit.gender = row?.gender ?? '';
  edit.address = row?.address ?? '';
  edit.note = row?.note ?? '';
  edit.legalRepresentative = row?.legal_representative ?? '';
  edit.orgName = row?.org_name ?? '';
  editVisible.value = true;
}

async function saveEdit(): Promise<void> {
  const name = edit.name.trim();
  if (!name) {
    editErr.value = '名称不能为空';
    return;
  }
  busy.value = true;
  try {
    const r = await store.partySave({
      id: edit.id ?? undefined,
      name,
      kind: edit.kind,
      idKind: edit.idKind.trim() || null,
      idNumber: edit.idNumber.trim() || null,
      gender: edit.gender || null,
      address: edit.address.trim() || null,
      note: edit.note.trim() || null,
      legalRepresentative: edit.legalRepresentative.trim() || null,
      orgName: edit.orgName.trim() || null,
    });
    if (!r.ok) {
      editErr.value =
        r.conflictPartyId != null
          ? `证件号已属主体 #${r.conflictPartyId}——请把两主体走「合并」而不是各存一份`
          : r.error || '保存失败';
      return;
    }
    ElMessage.success(edit.id ? '主体已更新' : '主体已新建');
    editVisible.value = false;
    await reload();
  } finally {
    busy.value = false;
  }
}

/* ==================== 合并 ==================== */

const mergeVisible = ref(false);
const mergeFrom = ref<PartyLibraryRow | null>(null);
const mergeKw = ref('');
const toHits = ref<PartyLibraryRow[]>([]);
const mergeToId = ref<number | null>(null);

function startMerge(row: PartyLibraryRow): void {
  mergeFrom.value = row;
  mergeKw.value = '';
  toHits.value = [];
  mergeToId.value = null;
  mergeVisible.value = true;
}

async function searchTo(): Promise<void> {
  const k = mergeKw.value.trim();
  if (!k) return;
  const hits = await store.partyList({ keyword: k, limit: 20 });
  toHits.value = hits.filter((p) => p.id !== mergeFrom.value?.id);
}

async function doMerge(): Promise<void> {
  const from = mergeFrom.value;
  if (!from || mergeToId.value == null) return;
  try {
    await ElMessageBox.confirm(
      `确认把「${from.name}」并入所选主体？案件关系与号码将自动重挂，操作不可撤销。`,
      '合并主体',
      { type: 'warning', confirmButtonText: '确认合并', cancelButtonText: '再想想' },
    );
  } catch {
    return;
  }
  busy.value = true;
  try {
    const r = await store.partyMerge(from.id, mergeToId.value);
    if (!r.ok) {
      ElMessage.error(r.error || '合并失败');
      return;
    }
    ElMessage.success('已合并（从主体退场）');
    mergeVisible.value = false;
    await reload();
  } finally {
    busy.value = false;
  }
}
</script>

<style scoped>
.bar {
  display: flex;
  gap: 8px;
  margin-bottom: 10px;
}
.dim {
  color: #909399;
  font-size: 12px;
}
.nm {
  font-weight: 600;
}
.strike :deep(.el-tag__content) {
  text-decoration: line-through;
}
.err {
  color: #f56c6c;
  font-size: 13px;
}
.pick-list {
  max-height: 200px;
  overflow-y: auto;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 4px;
}
.pick-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  cursor: pointer;
  font-size: 13px;
}
.pick-row:hover {
  background: var(--el-fill-color-light);
}
.pick-row.on {
  background: var(--el-color-primary-light-9);
}
</style>
