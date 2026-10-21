<!--
  法院库页（原型屏 9 · ①b；新页挂 settings-group 菜单，App.vue 增量 ≤8 行）
  - court:list 搜索 + 表（名称/级别/代字/区划/电话/别名/来源）。
  - ⑦-3（裁决 I）：客户端分页——3710 行一次取回（IPC ≈0.5MB 可接受，裁决 F），
    表格绑当前页切片；搜索/重载回第 1 页。
  - 新建/编辑对话框走 court:save（名称与代字冲突由 store 翻译提示）。
  - 级别不做固定枚举下拉（值域=库内 distinct 值，可自由输入）——COURT_LEVELS 仅是展示参照。
  - 别名添加：court:aliasAdd（供文书/短信模糊匹配回填主数据）。
  组件零直调 IPC：一律走 stores/cases。
-->
<template>
  <div class="court-lib">
    <div class="bar">
      <el-input
        v-model="kw"
        placeholder="搜名称 / 代字 / 别名"
        clearable
        size="small"
        style="width: 260px"
        @keyup.enter="reload"
        @clear="reload"
      />
      <el-button size="small" @click="reload">搜索</el-button>
      <el-button size="small" type="primary" plain @click="openEdit(null)">＋ 新建法院</el-button>
      <span class="dim">共 {{ rows.length }} 条（同名人/代字全局唯一，冲突会提示）</span>
    </div>

    <el-table :data="pagedRows" size="small" v-loading="loading" max-height="560" :empty-text="emptyText">
      <el-table-column prop="name" label="名称" min-width="180" />
      <el-table-column prop="level" label="级别" width="110">
        <template #default="{ row }">{{ row.level || '—' }}</template>
      </el-table-column>
      <el-table-column label="代字" width="96">
        <template #default="{ row }">{{ row.standard_code || '—' }}</template>
      </el-table-column>
      <el-table-column prop="region" label="区划" width="120">
        <template #default="{ row }">{{ row.region || '—' }}</template>
      </el-table-column>
      <el-table-column label="电话" min-width="200">
        <template #default="{ row }">
          <template v-if="phonesOf(row.id).length">
            <el-tag
              v-for="p in phonesOf(row.id)"
              :key="p.id"
              size="small"
              :type="phoneTagType(p.verified)"
              style="margin-right: 4px"
            >
              {{ p.normalized_number }}<span v-if="p.department">{{ phoneDepartmentText(p.department) }}</span>
            </el-tag>
          </template>
          <span v-else class="dim">{{ row.phone || '—' }}</span>
        </template>
      </el-table-column>
      <el-table-column label="别名" min-width="160">
        <template #default="{ row }">
          <el-tag v-for="a in row.aliases.slice(0, 3)" :key="a" size="small" style="margin-right: 4px">{{ a }}</el-tag>
          <span v-if="row.aliases.length > 3" class="dim">＋{{ row.aliases.length - 3 }}</span>
          <el-button link type="primary" size="small" @click="addAlias(row)">＋别名</el-button>
        </template>
      </el-table-column>
      <el-table-column label="来源" width="86">
        <template #default="{ row }">
          <el-tag size="small" :type="row.created_source === 'manual' ? 'info' : 'success'">
            {{ row.created_source === 'manual' ? '手工' : row.created_source === 'import' ? '导入' : row.created_source }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="操作" width="70" fixed="right">
        <template #default="{ row }">
          <el-button link type="primary" size="small" @click="openEdit(row)">编辑</el-button>
        </template>
      </el-table-column>
    </el-table>

    <!-- ⑦-3 裁决 I：客户端分页（页码布局对齐通话/彩信页既有惯例） -->
    <div v-if="rows.length > PAGE_SIZE" class="court-pager">
      <el-pagination
        :current-page="page"
        :page-size="PAGE_SIZE"
        :total="rows.length"
        layout="prev, pager, next, total"
        size="small"
        @current-change="onPageChange"
      />
    </div>

    <el-dialog v-model="editVisible" :title="edit.id ? '编辑法院' : '新建法院'" width="520px" append-to-body>
      <el-form label-width="80px" size="small">
        <el-form-item label="名称" required>
          <el-input v-model="edit.name" placeholder="如：北京市西城区人民法院" />
        </el-form-item>
        <el-form-item label="级别">
          <el-autocomplete
            v-model="edit.level"
            :fetch-suggestions="levelSuggestions"
            placeholder="基层 / 中级 / 高级 / 最高…（可自由填写）"
            clearable
            style="width: 100%"
          />
        </el-form-item>
        <el-form-item label="代字">
          <el-input v-model="edit.code" placeholder="案号法院代字，如 京0102（可留空后补）" />
        </el-form-item>
        <el-form-item label="区划">
          <el-input v-model="edit.region" />
        </el-form-item>
        <el-form-item label="电话">
          <div class="phone-cell">
            <el-input v-model="edit.phone" placeholder="总机 / 主联系号（可选）" />
            <!-- D14-6：多号码电话簿（部门电话/自动提取）走同一管理弹窗，与案件工作区共用实现 -->
            <template v-if="edit.id">
              <el-button size="small" plain @click="phoneDlgVisible = true">
                管理电话{{ editPhoneCount ? `（${editPhoneCount}）` : '' }}
              </el-button>
            </template>
            <span v-else class="dim">保存后可为该法院维护多部门电话</span>
          </div>
        </el-form-item>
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
        <el-button size="small" type="primary" :loading="busy" @click="save">保存</el-button>
      </template>
    </el-dialog>

    <!-- D14-6：多号码电话管理（与案件工作区共用 CourtPhoneManager，逻辑零重写） -->
    <CourtPhoneManager
      v-model="phoneDlgVisible"
      :court-id="edit.id"
      :court-name="edit.name"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { useCasesStore } from '../stores/cases';
import CourtPhoneManager from './CourtPhoneManager.vue';
import { phoneDepartmentText, phoneTagType } from './courtPhoneDisplay';

const store = useCasesStore();

const kw = ref('');
const rows = ref<CourtRow[]>([]);
const loading = ref(false);
const busy = ref(false);

/* ==================== ⑦-3 裁决 I：客户端分页 ==================== */
/** 数据一次取回（后端不动，裁决 F：3710 行 IPC ≈0.5MB 可接受），表格只绑当前页切片 */
const PAGE_SIZE = 50;
const page = ref(1);

const pagedRows = computed(() => rows.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE));

/** 页码状态用原始值 ref + 事件回调管理，不引入返回新数组的 watch 源（CLAUDE.md watch 纪律） */
function onPageChange(p: number): void {
  page.value = p;
}

const emptyText = computed(() => (kw.value.trim() ? '未找到匹配的法院' : '暂无法院数据'));

async function reload(): Promise<void> {
  loading.value = true;
  try {
    rows.value = await store.courtList({ keyword: kw.value.trim() || undefined });
    // 搜索/清空/重载一律回第 1 页（总数由过滤后行数决定）
    page.value = 1;
  } finally {
    loading.value = false;
  }
}
onMounted(reload);

/* ==================== 电话（D14-6） ==================== */

const phoneDlgVisible = ref(false);

/** 某法院的电话行（读 store 缓存；缓存缺失时为空数组，不在此处取数） */
function phonesOf(courtId: number | null | undefined): CourtNumberRow[] {
  if (courtId == null) return [];
  return store.courtPhonesByCourt[courtId] ?? [];
}

/**
 * 表格电话列的取数：只取**当前页**的法院（一页 50 行 = 最多 50 次 IPC，已缓存则跳过）。
 * watch 源＝法院 id 拼接串（原始值，不返回新数组——CLAUDE.md watch 纪律）；
 * 翻页/搜索/重载都会换串，从而补取新露面行的电话。
 */
watch(
  () => pagedRows.value.map((r) => r.id).join(','),
  async (key) => {
    if (!key) return;
    await store.loadCourtPhonesFor(key.split(',').map(Number));
  },
  { immediate: true },
);

/* ==================== 新建 / 编辑 ==================== */

const editVisible = ref(false);
const editErr = ref('');
const edit = reactive({
  id: null as number | null,
  name: '',
  level: '',
  code: '',
  region: '',
  phone: '',
  address: '',
  note: '',
});

/** 编辑对话框「管理电话」按钮的计数（同一缓存；新建态 id=null → 0，按钮不渲染） */
const editPhoneCount = computed(() => phonesOf(edit.id).length);

function openEdit(row: CourtRow | null): void {
  editErr.value = '';
  edit.id = row?.id ?? null;
  edit.name = row?.name ?? '';
  edit.level = row?.level ?? '';
  edit.code = row?.standard_code ?? '';
  edit.region = row?.region ?? '';
  edit.phone = row?.phone ?? '';
  edit.address = row?.address ?? '';
  edit.note = row?.note ?? '';
  editVisible.value = true;
}

/** 级别建议 = 库内 distinct 值（不做固定枚举锁死；COURT_LEVELS 仅展示参照） */
function levelSuggestions(q: string, cb: (v: { value: string }[]) => void): void {
  const set = new Set<string>();
  for (const c of store.courts) if (c.level) set.add(c.level);
  for (const c of rows.value) if (c.level) set.add(c.level);
  const list = [...set].filter((v) => !q || v.includes(q)).map((value) => ({ value }));
  cb(list);
}

async function save(): Promise<void> {
  const name = edit.name.trim();
  if (!name) {
    editErr.value = '名称不能为空';
    return;
  }
  busy.value = true;
  const wasNew = edit.id == null;
  try {
    const r = await store.courtSave({
      id: edit.id ?? undefined,
      name,
      level: edit.level.trim() || null,
      standardCode: edit.code.trim() || null,
      region: edit.region.trim() || null,
      phone: edit.phone.trim() || null,
      address: edit.address.trim() || null,
      note: edit.note.trim() || null,
    });
    if (!r.ok) {
      editErr.value = r.error || '保存失败';
      return;
    }
    // 新建成功后记下 id：再次打开本对话框即可用「管理电话」维护多号码（本弹窗仍按原行为关闭）
    if (r.courtId != null) edit.id = r.courtId;
    ElMessage.success(wasNew ? '法院已新建' : '法院已更新');
    editVisible.value = false;
    await reload();
  } finally {
    busy.value = false;
  }
}

/* ==================== 别名 ==================== */

async function addAlias(row: CourtRow): Promise<void> {
  try {
    const { value } = await ElMessageBox.prompt(
      `给「${row.name}」添加别名（文书/短信里的写法，用于自动匹配）`,
      '添加别名',
      { confirmButtonText: '添加', cancelButtonText: '取消', inputPattern: /\S+/, inputErrorMessage: '别名不能为空' },
    );
    const r = await store.courtAliasAdd(row.id, String(value).trim());
    if (!r.ok) {
      ElMessage.error(r.error || '添加失败');
      return;
    }
    ElMessage.success('别名已添加');
    await reload();
  } catch {
    /* 用户取消 */
  }
}
</script>

<style scoped>
.court-lib {
  padding: 4px 2px;
}
.bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
  flex-wrap: wrap;
}
.dim {
  color: #909399;
  font-size: 12px;
}
.phone-cell {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  flex-wrap: wrap;
}
.court-pager {
  margin-top: 12px;
  display: flex;
  justify-content: center;
}
.err {
  color: #f56c6c;
  font-size: 13px;
}
</style>
