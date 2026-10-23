<!--
  案件当事人挂接/管理对话框（屏 3 · ①b）
  - 新增模式（membership=null）：从主体库挑选 或 行内新建主体；第三人可选子标；
    代理人最多 2 人（值域=本案已有主体，后端禁本人自代）。
    证件号冲突（同号已有主体）→ **不自动并**（合并只走显式 party:merge 操作）；
    提示后把已有主体直接挂为本案当事人。
  - 编辑模式（membership=行）：补证件号（verify；撞冲突→确认后并入已有主体 partyMerge）、
    号码管理（新增/回收；标签全局后写者覆盖 P2-8 提示）、代理人授权（partyAgents，0=清空）、退出标记。
  组件零直调 IPC：一律走 stores/cases（唯一取数口）。
-->
<template>
  <el-dialog
    v-model="visible"
    :title="dialogTitle"
    width="640px"
    :close-on-click-modal="false"
    append-to-body
  >
    <!-- ==================== 新增模式 ==================== -->
    <template v-if="!membership">
      <el-radio-group v-model="mode" size="small" style="margin-bottom: 12px">
        <el-radio-button value="library">从主体库选择</el-radio-button>
        <el-radio-button value="new">新建主体</el-radio-button>
      </el-radio-group>

      <template v-if="mode === 'library'">
        <el-input
          v-model="kw"
          placeholder="搜姓名 / 证件号（主体库全局共享）"
          clearable
          size="small"
          @input="onSearch"
        />
        <div class="pick-list">
          <div v-if="!hits.length" class="pick-empty">{{ searched ? '主体库无匹配，切「新建主体」' : '输入关键词搜索' }}</div>
          <div
            v-for="p in hits"
            :key="p.id"
            class="pick-row"
            :class="{ on: pickedId === p.id }"
            @click="pickedId = p.id"
          >
            <span class="nm">{{ p.name }}</span>
            <el-tag size="small" type="info">{{ partyKindLabel(p.kind) || '未填类型' }}</el-tag>
            <el-tag size="small" :type="p.verified ? 'success' : 'warning'">{{ p.verified ? '已验证' : '缺证件号' }}</el-tag>
            <span class="dim">{{ p.id_number || '' }}</span>
            <span class="dim">参与 {{ p.case_count }} 案</span>
          </div>
        </div>
      </template>

      <template v-else>
        <el-form label-width="72px" size="small">
          <el-form-item label="姓名" required>
            <el-input v-model="np.name" placeholder="自然人姓名或单位名称" />
          </el-form-item>
          <el-form-item label="主体类型">
            <el-radio-group v-model="np.kind">
              <el-radio value="person">自然人</el-radio>
              <el-radio value="org">法人/组织</el-radio>
            </el-radio-group>
          </el-form-item>
          <el-form-item label="证件类型">
            <el-select v-model="np.idKind" clearable filterable allow-create default-first-option placeholder="身份证 / 统一社会信用代码…">
              <el-option v-for="k in ID_KINDS" :key="k" :value="k" :label="k" />
            </el-select>
          </el-form-item>
          <el-form-item label="证件号码">
            <el-input v-model="np.idNumber" placeholder="留空则稍后在编辑里补（可先用号码挂接）" />
          </el-form-item>
        </el-form>
      </template>

      <el-form v-if="side === 'third_party'" label-width="72px" size="small" style="margin-top: 4px">
        <el-form-item label="第三人">
          <el-select v-model="tpKind" clearable placeholder="子标（可留空）">
            <el-option v-for="k in THIRD_PARTY_KINDS" :key="k.value" :value="k.value" :label="k.label" />
          </el-select>
        </el-form-item>
      </el-form>

      <el-form label-width="72px" size="small" style="margin-top: 4px">
        <el-form-item label="代理人">
          <el-select v-model="agentIds" multiple :multiple-limit="2" placeholder="从本案已有主体中选（≤2，可稍后再设）" style="width: 100%">
            <el-option v-for="c in agentCandidates" :key="c.id" :value="c.id" :label="c.name" />
          </el-select>
        </el-form-item>
        <el-form-item v-if="agentIds.length" label="授权范围">
          <el-radio-group v-model="agentScope">
            <el-radio value="general">一般授权</el-radio>
            <el-radio value="special">特别授权</el-radio>
          </el-radio-group>
        </el-form-item>
      </el-form>

      <div v-if="errMsg" class="err">{{ errMsg }}</div>
    </template>

    <!-- ==================== 编辑模式 ==================== -->
    <template v-else>
      <div class="head">
        <span class="nm">{{ membership.party.name }}</span>
        <el-tag size="small" type="info">{{ partyKindLabel(membership.party.kind) || '未填类型' }}</el-tag>
        <el-tag size="small" :type="membership.party.verified ? 'success' : 'warning'">
          {{ membership.party.verified ? '已验证' : '缺证件号' }}
        </el-tag>
        <el-tag v-if="membership.exit_status" size="small" type="danger">{{ exitLabel(membership.exit_status) }}</el-tag>
        <el-tag v-if="membership.sealed" size="small">已封存</el-tag>
      </div>

      <el-divider content-position="left">补 / 验证件号</el-divider>
      <div class="line">
        <el-select v-model="vf.kind" size="small" filterable allow-create default-first-option style="width: 170px">
          <el-option v-for="k in ID_KINDS" :key="k" :value="k" :label="k" />
        </el-select>
        <el-input v-model="vf.number" size="small" placeholder="证件号码" style="width: 220px" />
        <el-button size="small" type="primary" plain :loading="busy" @click="doVerify">验证</el-button>
      </div>
      <div class="dim" style="margin-top: 4px">
        验证通过后写回主体库并归一（同证件号自动指向同一主体）；若撞已有主体，确认后把本主体并入对方。
      </div>

      <el-divider content-position="left">联系号码</el-divider>
      <div class="chips">
        <el-tag
          v-for="c in membership.contacts"
          :key="c.contact_id"
          size="small"
          :type="c.valid_to ? 'info' : 'primary'"
          :class="{ strike: !!c.valid_to }"
          :closable="!c.valid_to"
          :title="contactSourceLabel(c.source) + (c.valid_to ? '（已回收）' : '（点 × 回收）')"
          @close="doRevoke(c.contact_id)"
        >
          {{ c.number }}<template v-if="c.label">·{{ c.label }}</template>
        </el-tag>
        <span v-if="!membership.contacts.length" class="dim">尚未绑定号码</span>
      </div>
      <div class="line" style="margin-top: 8px">
        <el-input v-model="ct.number" size="small" placeholder="号码" style="width: 170px" />
        <el-input v-model="ct.label" size="small" placeholder="标签（手机/办公室…）" style="width: 140px" />
        <el-button size="small" plain :loading="busy" @click="doContactAdd">绑定</el-button>
      </div>
      <div class="dim" style="margin-top: 4px">
        法院服务号（1068/1069/12368 等）不可绑定；标签是全局主数据——同号的标签以最后一次写入为准（P2-8）。
      </div>

      <el-divider content-position="left">委托代理人</el-divider>
      <div class="line">
        <el-select v-model="ag.ids" multiple :multiple-limit="2" size="small" placeholder="从本案已有主体中选（≤2）" style="flex: 1">
          <el-option v-for="c in agentCandidatesExcludingSelf" :key="c.id" :value="c.id" :label="c.name" />
        </el-select>
        <el-radio-group v-model="ag.scope" size="small">
          <el-radio-button value="general">一般</el-radio-button>
          <el-radio-button value="special">特别</el-radio-button>
        </el-radio-group>
        <el-button size="small" type="primary" plain :loading="busy" @click="doAgents">保存</el-button>
      </div>
      <div v-if="membership.agents.length" class="dim" style="margin-top: 4px">
        现任：{{ membership.agents.map((a) => a.name + (a.scope ? `（${agentScopeLabel(a.scope)}）` : '')).join('、') }}
      </div>
      <div class="dim" style="margin-top: 2px">清空选择并保存 = 撤销全部授权。</div>

      <el-divider content-position="left">退出标记</el-divider>
      <div class="line">
        <el-button size="small" plain type="warning" :disabled="!!membership.exit_status" @click="doExit('withdrawn')">标记退出诉讼</el-button>
        <el-button size="small" plain type="danger" :disabled="!!membership.exit_status" @click="doExit('dismissed')">标记被驳回</el-button>
        <span class="dim">退出只留痕，不删主体与号码。</span>
      </div>

      <div v-if="errMsg" class="err">{{ errMsg }}</div>
    </template>

    <template #footer>
      <el-button size="small" @click="visible = false">{{ membership ? '关闭' : '取消' }}</el-button>
      <el-button v-if="!membership" size="small" type="primary" :loading="busy" @click="submitAdd">挂接到本案</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { useCasesStore } from '../stores/cases';
import {
  agentScopeLabel,
  contactSourceLabel,
  exitLabel,
  partyKindLabel,
  sideBadgeLabel,
  THIRD_PARTY_KINDS,
  type Side,
} from './caseDisplay';

const props = defineProps<{
  modelValue: boolean;
  side: Side;
  thirdPartyKind?: string | null;
  /** null = 新增模式；非 null = 编辑该 membership 行 */
  membership?: PartyMembershipRow | null;
}>();
const emit = defineEmits<{ 'update:modelValue': [v: boolean] }>();

const store = useCasesStore();
const visible = computed({
  get: () => props.modelValue,
  set: (v) => emit('update:modelValue', v),
});

const ID_KINDS = ['身份证', '统一社会信用代码', '营业执照', '军官证', '护照'];

const busy = ref(false);
const errMsg = ref('');

const dialogTitle = computed(() => {
  if (props.membership) return `当事人 · ${sideBadgeLabel(props.membership.side, props.membership.third_party_kind, props.membership.side_index)} ${props.membership.party.name}`;
  return `添加${sideBadgeLabel(props.side, props.thirdPartyKind ?? null)}`;
});

/* 打开时复位草稿（watch 源用原始值，避免自触发死循环——CLAUDE.md 红线） */
watch(
  // 源是单一原始值（打开时的身份键），不得返回新建数组——见 CLAUDE.md watch 红线
  () => (props.modelValue ? (props.membership?.membership_id ?? 'new') : ''),
  (openKey) => {
    if (!openKey) return;
    mode.value = 'library';
    kw.value = '';
    hits.value = [];
    searched.value = false;
    pickedId.value = null;
    np.name = '';
    np.kind = 'person';
    np.idKind = '';
    np.idNumber = '';
    tpKind.value = props.thirdPartyKind ?? '';
    agentIds.value = [];
    agentScope.value = 'general';
    // CasePartyBrief 契约不含证件号（投影刻意不携），验证必须由用户现场输入证件号撞库
    vf.kind = '身份证';
    vf.number = '';
    ct.number = '';
    ct.label = '';
    ag.ids = (props.membership?.agents ?? []).map((a) => a.party_id);
    ag.scope = props.membership?.agents?.[0]?.scope === 'special' ? 'special' : 'general';
    errMsg.value = '';
  },
);

/* ==================== 新增模式 ==================== */

const mode = ref<'library' | 'new'>('library');
const kw = ref('');
const hits = ref<PartyLibraryRow[]>([]);
const searched = ref(false);
const pickedId = ref<number | null>(null);
const np = reactive({ name: '', kind: 'person', idKind: '', idNumber: '' });
const tpKind = ref('');
const agentIds = ref<number[]>([]);
const agentScope = ref<'general' | 'special'>('general');

let searchTimer: ReturnType<typeof setTimeout> | null = null;
function onSearch(): void {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void runSearch(), 250);
}
async function runSearch(): Promise<void> {
  const k = kw.value.trim();
  if (!k) {
    hits.value = [];
    searched.value = false;
    return;
  }
  hits.value = await store.partyList({ keyword: k, limit: 20 });
  searched.value = true;
}

// 卸载清理：防抖定时器若在途会在组件销毁后触发 IPC 取数（CasesPage.vue:392 同款清理）
onBeforeUnmount(() => {
  if (searchTimer) clearTimeout(searchTimer);
  searchTimer = null;
});

/** 本案已有主体（代理人候选；后端禁自代，选自己的入口不存在） */
const caseParties = computed(() => {
  const p = store.workspace?.parties;
  if (!p) return [] as { id: number; name: string }[];
  const seen = new Set<number>();
  const out: { id: number; name: string }[] = [];
  for (const row of [...p.plaintiff, ...p.defendant, ...p.third_party]) {
    if (!seen.has(row.party.id)) {
      seen.add(row.party.id);
      out.push({ id: row.party.id, name: row.party.name });
    }
  }
  return out;
});
const agentCandidates = computed(() => caseParties.value);
const agentCandidatesExcludingSelf = computed(() =>
  caseParties.value.filter((c) => c.id !== props.membership?.party.id),
);

async function submitAdd(): Promise<void> {
  errMsg.value = '';
  const side = props.side;
  const third = side === 'third_party' ? tpKind.value || null : null;
  let input: Parameters<typeof store.partyAdd>[0];
  if (mode.value === 'library') {
    if (pickedId.value == null) {
      errMsg.value = '请在主体库中选一个主体（或切「新建主体」）';
      return;
    }
    input = { side, partyId: pickedId.value, thirdPartyKind: third };
  } else {
    const name = np.name.trim();
    if (!name) {
      errMsg.value = '姓名/名称不能为空';
      return;
    }
    input = {
      side,
      newParty: { name, kind: np.kind, idKind: np.idKind.trim() || null, idNumber: np.idNumber.trim() || null },
      thirdPartyKind: third,
    };
  }
  busy.value = true;
  try {
    const r = await store.partyAdd(input);
    if (!r.ok && r.conflictPartyId != null) {
      // 设计口径：冲突不自动并（合并只走显式 party:merge）——提示后把【已有主体】直接挂为当事人
      try {
        await ElMessageBox.confirm(
          '该证件号已存在于其他主体。直接把已有主体挂为本案当事人？（不合并、不新建）',
          '同号已有主体',
          { type: 'warning', confirmButtonText: '挂已有主体', cancelButtonText: '返回修改' },
        );
      } catch {
        return;
      }
      const retry = await store.partyAdd({
        side,
        partyId: r.conflictPartyId,
        thirdPartyKind: third,
      });
      if (!retry.ok) {
        errMsg.value = retry.error || '挂接失败';
        return;
      }
      ElMessage.success('已挂接已有主体');
      visible.value = false;
      return;
    }
    if (!r.ok) {
      errMsg.value = r.error || '挂接失败';
      return;
    }
    if (mode.value === 'new' && agentIds.value.length && r.partyId != null) {
      const m = findMembershipByParty(r.partyId);
      if (m) await applyAgents(m.membership_id, agentIds.value, agentScope.value);
    }
    ElMessage.success('当事人已挂接');
    visible.value = false;
  } finally {
    busy.value = false;
  }
}

function findMembershipByParty(partyId: number): PartyMembershipRow | null {
  const p = store.workspace?.parties;
  if (!p) return null;
  for (const row of [...p.plaintiff, ...p.defendant, ...p.third_party]) {
    if (row.party.id === partyId && !row.exit_status) return row;
  }
  return null;
}

async function applyAgents(membershipId: number, ids: number[], scope: 'general' | 'special'): Promise<void> {
  const r = await store.partyAgents(membershipId, ids, scope);
  if (!r.ok) ElMessage.warning(r.error || '代理人授权未保存（可在编辑里重试）');
}

/* ==================== 编辑模式 ==================== */

const vf = reactive({ kind: '身份证', number: '' });
const ct = reactive({ number: '', label: '' });
const ag = reactive({ ids: [] as number[], scope: 'general' as 'general' | 'special' });

async function doVerify(): Promise<void> {
  const m = props.membership;
  if (!m) return;
  errMsg.value = '';
  const kind = vf.kind.trim();
  const num = vf.number.trim();
  if (!kind || !num) {
    errMsg.value = '请填写证件类型与号码';
    return;
  }
  busy.value = true;
  try {
    const r = await store.partyVerify(m.party.id, kind, num);
    if (r.ok) {
      ElMessage.success('证件号已验证并写回主体库');
      visible.value = false;
      return;
    }
    if (r.conflictPartyId != null) {
      // 卡文 §6.1：编辑态冲突 → 并入已有主体（from=本主体，to=已有主体）
      try {
        await ElMessageBox.confirm(
          '该证件号已属另一主体。把当前主体并入已有主体？案件关系与号码将自动重挂，不可撤销。',
          '并入已有主体',
          { type: 'warning', confirmButtonText: '并入', cancelButtonText: '取消' },
        );
      } catch {
        return;
      }
      const mg = await store.partyMerge(m.party.id, r.conflictPartyId);
      if (mg.ok) {
        ElMessage.success('已并入已有主体');
        visible.value = false;
      } else {
        errMsg.value = mg.error || '合并失败';
      }
      return;
    }
    errMsg.value = r.error || '验证失败';
  } finally {
    busy.value = false;
  }
}

async function doContactAdd(): Promise<void> {
  const m = props.membership;
  if (!m) return;
  errMsg.value = '';
  const num = ct.number.trim();
  if (!num) {
    errMsg.value = '请填写号码';
    return;
  }
  busy.value = true;
  try {
    const r = await store.partyContactAdd(m.party.id, num, ct.label.trim() || null);
    if (!r.ok) {
      errMsg.value = r.error || '绑定失败';
      return;
    }
    ElMessage.success('号码已绑定');
    ct.number = '';
    ct.label = '';
    visible.value = false; // 列表随 refreshWorkspace 更新；关窗避免旧行快照误导
  } finally {
    busy.value = false;
  }
}

async function doRevoke(contactId: number): Promise<void> {
  const m = props.membership;
  if (!m) return;
  const r = await store.partyContactRevoke(m.party.id, contactId);
  if (!r.ok) ElMessage.error(r.error || '回收失败');
  else {
    ElMessage.success('号码已回收（留痕，不物理删）');
    visible.value = false; // 列表随 refreshWorkspace 更新；关窗避免旧快照把已回收号码仍显「可回收」（①b 评审 P2）
  }
}

async function doAgents(): Promise<void> {
  const m = props.membership;
  if (!m) return;
  errMsg.value = '';
  busy.value = true;
  try {
    const r = await store.partyAgents(m.membership_id, ag.ids, ag.scope);
    if (!r.ok) errMsg.value = r.error || '保存失败';
    else ElMessage.success(ag.ids.length ? '代理人授权已保存' : '已撤销全部授权');
  } finally {
    busy.value = false;
  }
}

async function doExit(status: 'withdrawn' | 'dismissed'): Promise<void> {
  const m = props.membership;
  if (!m) return;
  const r = await store.partyExit(m.membership_id, status);
  if (r.ok) {
    ElMessage.success(`已标记${status === 'withdrawn' ? '退出' : '被驳回'}`);
    visible.value = false;
  } else {
    errMsg.value = r.error || '操作失败';
  }
}
</script>

<style scoped>
.pick-list {
  max-height: 220px;
  overflow-y: auto;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 4px;
  margin-top: 8px;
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
.pick-empty {
  padding: 12px;
  text-align: center;
}
.nm {
  font-weight: 600;
}
.dim {
  color: #909399;
  font-size: 12px;
}
.head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.line {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.chips {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}
.chips .strike :deep(.el-tag__content) {
  text-decoration: line-through;
}
.err {
  margin-top: 10px;
  color: #f56c6c;
  font-size: 13px;
}
</style>
