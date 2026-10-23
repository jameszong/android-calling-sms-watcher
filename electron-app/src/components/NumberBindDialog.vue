<script setup lang="ts">
/**
 * 号码归属弹窗（切片④b 归当事人 + ⑩c-1B 归法院 · 通话/短信/彩信三屏共用；标题收口 C-4 改「号码归属」）
 *
 * 组件零直调 IPC：读写全走 stores/sms（归案写路径与身份读路径的唯一取数口——
 * cases store 那族 openWorkspace/partyContact* 带全局状态副作用且吞 existed/changed，
 * 禁动亦不可复用，故走 sms store 无状态转发，已报 Tom 评审）。
 *
 * 裁决落点：
 *  - L/③b D-5：建档走 caseEnsureByNumber（回旧形状不合成 V2 行），建成后靠
 *    「按案号远程搜索」把它带进选项；搜索失败只让下拉暂缺行，不误报「建案失败」；
 *  - M：绑定固定 label:null（contact.label 是全局标签，非通信域概念）；
 *  - D-2：解绑必须用绑定行 boundPartyId（终态 partyId 在合并留行场景 UPDATE 零命中），
 *    changed:0 提示「未生效」，且 revoke/bind 后 store 内防御性重取身份卡；
 *  - 同主体双活行解绑首见行后卡面仍显绑定 = 既定语义（记账 6），不当 bug 处理。
 * watch 源只用原始值（modelValue boolean / rawNumber string）。
 *
 * ⑩c-1 追加（设计 §5.3 态 2）：
 *  - 「归法院」区：法院选择走 cases store 法院主数据缓存 + **el-select-v2 虚拟化**
 *    （3710 行量级禁原生 el-option 全量渲染，收尾卡② WorkbenchAcceptDialog 先例；
 *    EP2.14.2 清空产 undefined → :value-on-clear="null" 钉类型卫生）；
 *    回显=身份卡 courtBindings（含 caseCount），读写经 sms store
 *    bindNumberToCourt/unbindNumberFromCourt（组件零直调 IPC；写成功 store 内重取
 *    身份卡 ⇒ 头部徽标第四态与回显同源刷新）；
 *  - claimHint prop：工作台认领深链带来的窗口通信计数（待办 detail 原样，行自带勿二造），
 *    非空才显示——三屏常规入口不传，零扰动。
 */
import { computed, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { useSmsStore } from '../stores/sms';
import { useCasesStore } from '../stores/cases';
import { caseOptionFullLabel, type CaseOptionRow } from './caseOptionDisplay';
import { describeNumberIdentity, findIdentityRow } from '../rendererUtil/identityDisplay';
import { identityBadgeTag } from './commDisplay';
import type { PartyOption } from '../stores/sms';

const props = defineProps<{
  modelValue: boolean;
  rawNumber: string;
  /** ⑩c-1 认领深链头部提示（「通话 a / 短信 b / 彩信 c」，待办 detail 原样）；常规入口不传 */
  claimHint?: string;
}>();
const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void;
  /** 绑定/解绑成功后（身份卡已在 store 内重取，父级可借此刷新自身显示） */
  (e: 'changed'): void;
}>();

const smsStore = useSmsStore();
const casesStore = useCasesStore();

// ---------- 案件选择（caseListV2 远程搜索，标签口径=caseOptionDisplay 唯一出口） ----------
const caseOptions = ref<CaseOptionRow[]>([]);
const caseLoading = ref(false);
const caseId = ref<number | null>(null);

const selectedCase = computed(() => caseOptions.value.find((c) => c.id === caseId.value));

async function searchCases(kw: string): Promise<void> {
  caseLoading.value = true;
  try {
    const res = await smsStore.searchCaseOptions(kw);
    const list: CaseOptionRow[] = 'error' in res ? [] : res.rows;
    // 已选案件即使不在搜索结果里也要留在选项中，否则下拉显示空 ID（复核对话框同口径）
    const cur = caseId.value;
    if (cur != null && !list.some((c) => c.id === cur) && selectedCase.value) {
      list.unshift(selectedCase.value);
    }
    caseOptions.value = list;
  } finally {
    caseLoading.value = false;
  }
}

// ---------- 建档入口（L 裁决 ③b D-5 口径逐字承接 ReviewDialog.ensureCase） ----------
const newCaseNumber = ref('');
const creating = ref(false);

async function ensureCase(): Promise<void> {
  const num = newCaseNumber.value.trim();
  if (!num) {
    ElMessage.warning('请输入完整案号');
    return;
  }
  creating.value = true;
  try {
    const created = await smsStore.ensureCaseByNumber(num);
    if (!('id' in created) || !created.id) {
      throw new Error('error' in created ? created.error : '建案失败');
    }
    if (!caseOptions.value.some((c) => c.id === created.id)) {
      try {
        await searchCases(num);
      } catch {
        /* 下拉暂缺行：不影响建案结果（③b D-5） */
      }
    }
    await onCaseSelected(created.id);
    newCaseNumber.value = '';
    ElMessage.success(`已建案：${created.case_number}`);
  } catch (e) {
    ElMessage.error(`建案失败：${e instanceof Error ? e.message : e}`);
  } finally {
    creating.value = false;
  }
}

// ---------- 当事人选择（caseWorkspace 拍平；空列表不开选择，L 裁决） ----------
const parties = ref<PartyOption[]>([]);
const partiesLoading = ref(false);
const partyId = ref<number | null>(null);

async function loadParties(id: number): Promise<void> {
  partiesLoading.value = true;
  partyId.value = null;
  parties.value = [];
  try {
    const res = await smsStore.partiesOfCase(id);
    if (!res.ok) {
      ElMessage.error(res.error);
      return;
    }
    if (res.parties.length === 0) {
      ElMessage.info('该案暂无当事人，请先在案件工作区添加');
      return;
    }
    parties.value = res.parties;
  } finally {
    partiesLoading.value = false;
  }
}

async function onCaseSelected(id: number | null): Promise<void> {
  caseId.value = id;
  if (id == null) {
    parties.value = [];
    partyId.value = null;
    return;
  }
  await loadParties(id);
}

// ---------- 绑定 ----------
const binding = ref(false);

async function bind(): Promise<void> {
  if (caseId.value == null || partyId.value == null || !props.rawNumber) return;
  binding.value = true;
  try {
    const res = await smsStore.bindNumberToParty({ partyId: partyId.value, rawNumber: props.rawNumber });
    if (!res.ok) {
      ElMessage.error(res.error);
      return;
    }
    // existed=true＝该当事人名下已有此号的生效绑定（同主体双活行防重由后端守）
    res.existed
      ? ElMessage.info('已绑定：该号码此前已绑定到该当事人')
      : ElMessage.success(`已绑定到：${parties.value.find((p) => p.partyId === partyId.value)?.name ?? ''}`);
    emit('changed');
  } finally {
    binding.value = false;
  }
}

// ---------- 现有绑定与解绑（身份卡绑定行 = identities 查找，零归一 D-3；
// 谓词唯一出处 identityDisplay.findIdentityRow，与徽标文案共用同一处，T-5 消手抄） ----------
const identityRow = computed(() => findIdentityRow(props.rawNumber, smsStore.identities));
const identityDisplay = computed(() =>
  describeNumberIdentity({ number: props.rawNumber, identities: smsStore.identities }),
);
const bindings = computed(() => identityRow.value?.bindings ?? []);

const revoking = ref<number | null>(null);

async function revoke(contactId: number, boundPartyId: number): Promise<void> {
  revoking.value = contactId;
  try {
    const res = await smsStore.revokeBinding({ boundPartyId, contactId, rawNumber: props.rawNumber });
    if (!res.ok) {
      ElMessage.error(res.error);
      return;
    }
    // changed:0 = UPDATE 零命中（行已被别处撤掉/键不对），提示「未生效」；身份卡已在 store 内重取
    res.changed > 0 ? ElMessage.success('已解绑') : ElMessage.warning('解绑未生效（绑定行可能已被更新）');
    emit('changed');
  } finally {
    revoking.value = null;
  }
}

// ---------- ⑩c-1 归法院（态 2）：主数据下拉 + courtBindings 回显 + 绑/解 ----------
/** 法院下拉选项（cases store 全量缓存 → 虚拟化 el-select-v2；label=法院名，与②卡同构） */
const courtOptions = computed(() => casesStore.courts.map((c) => ({ value: c.id, label: c.name })));
const courtBindings = computed(() => identityRow.value?.courtBindings ?? []);
const courtId = ref<number | null>(null);
const courtBindingBusy = ref(false);
const courtUnbindingId = ref<number | null>(null);

async function bindToCourt(): Promise<void> {
  if (courtId.value == null || !props.rawNumber) return;
  courtBindingBusy.value = true;
  try {
    const res = await smsStore.bindNumberToCourt({ courtId: courtId.value, rawNumber: props.rawNumber });
    if (!res.ok) {
      ElMessage.error(res.error);
      return;
    }
    // changed=false=该号已绑该法院（后端幂等，⑩c-1A 信封）；成功回显经 store 内重取身份卡自动刷新
    res.changed
      ? ElMessage.success('已标记为法院号码')
      : ElMessage.info('已绑定：该号码此前已绑定到该法院');
    courtId.value = null;
    emit('changed');
  } finally {
    courtBindingBusy.value = false;
  }
}

async function unbindFromCourt(id: number): Promise<void> {
  if (!props.rawNumber) return;
  courtUnbindingId.value = id;
  try {
    const res = await smsStore.unbindNumberFromCourt({ courtId: id, rawNumber: props.rawNumber });
    if (!res.ok) {
      ElMessage.error(res.error);
      return;
    }
    // changed=false=已无该绑定（幂等），如实提示不谎报成功（规范⑦单一风格）
    res.changed
      ? ElMessage.success('已解除法院绑定')
      : ElMessage.warning('解绑未生效（绑定行可能已被更新）');
    emit('changed');
  } finally {
    courtUnbindingId.value = null;
  }
}

// ---------- 打开时重置（源=原始值 boolean/string，非新建对象）----------
// **immediate 必需**（任务 G 惰性挂载 + 认领深链）：SmsPage 首次挂载时 claim 已在 setup 里
// 落成 bindNumber，本弹窗随之**以 modelValue=true 首挂**——非 immediate 的 watch 只认变化，
// 首开将跳过案件/法院/身份卡的预取（弹窗空白且已绑定号误显「未绑定」）。
// 关闭态挂载（常规情况）在首行即 return，零副作用。
watch(
  () => props.modelValue,
  (open) => {
    if (!open) return;
    caseId.value = null;
    partyId.value = null;
    parties.value = [];
    newCaseNumber.value = '';
    courtId.value = null;
    // 先复位再取数（⑩a 统计条 handler 模式）：法院主数据缓存非空即早退，认领首开也仅一次全量读
    void casesStore.loadCourts();
    void searchCases('');
    // T-2（④b 收口，Tom P1-1）：通话/彩信屏没有身份卡预取（sms store 批量只跟组刷新走），
    // 打开即按当前号补一次——否则已绑定号误显「未绑定」且解绑区不出。
    // 空号防御：refreshIdentity([]) 是清空语义，不得从弹窗触发；
    // store 合并语义（T-1）保证不覆写其它号码的既有行。
    if (props.rawNumber) void smsStore.refreshIdentity([props.rawNumber]);
  },
  { immediate: true },
);
</script>

<template>
  <el-dialog
    :model-value="props.modelValue"
    title="号码归属"
    width="520px"
    append-to-body
    @update:model-value="(v: boolean) => emit('update:modelValue', v)"
  >
    <div class="nbd-number">
      号码 <b>{{ props.rawNumber || '（未选定）' }}</b>
      <el-tag size="small" :type="identityBadgeTag(identityDisplay.badge)" :title="identityDisplay.tooltip">
        {{ identityDisplay.text }}
      </el-tag>
    </div>
    <!-- ⑩c-1 认领深链头部：窗口通信计数（待办 detail 原样）+ 归一/原始形态回显
         （值全取后端身份卡行，渲染层零归一 D-3 不破；与所持原始串相同则不出归一行） -->
    <div v-if="props.claimHint" class="nbd-hint-line">窗口通信：{{ props.claimHint }}</div>
    <div v-if="identityRow && identityRow.number !== props.rawNumber" class="nbd-hint-line">
      归一：{{ identityRow.number }}
    </div>
    <div v-if="identityRow && identityRow.rawNumbers.length > 1" class="nbd-hint-line">
      原始形态：{{ identityRow.rawNumbers.join('、') }}
    </div>

    <div v-if="bindings.length > 0" class="nbd-bindings">
      <div class="nbd-section-title">现有绑定（当事人）</div>
      <div v-for="b in bindings" :key="b.contactId" class="nbd-binding-row">
        <span class="nbd-binding-who">{{ b.partyName }}{{ b.side ? `（${b.side}）` : '' }}</span>
        <span class="nbd-binding-cases">{{ b.caseNumbers.join(' / ') }}</span>
        <el-button
          size="small"
          link
          type="danger"
          :loading="revoking === b.contactId"
          @click="revoke(b.contactId, b.boundPartyId)"
        >
          解绑
        </el-button>
      </div>
    </div>

    <div class="nbd-section-title">归入案件</div>
    <div class="nbd-form">
      <el-select
        v-model="caseId"
        filterable
        remote
        reserve-keyword
        placeholder="搜索案号 / 案件标题"
        :remote-method="(kw: string) => void searchCases(kw)"
        :loading="caseLoading"
        style="width: 260px"
        @change="(v: number | null) => void onCaseSelected(v)"
      >
        <el-option v-for="c in caseOptions" :key="c.id" :label="caseOptionFullLabel(c)" :value="c.id" />
      </el-select>
      <template v-if="parties.length > 0">
        <el-select v-model="partyId" placeholder="选择当事人" :loading="partiesLoading" style="width: 160px">
          <el-option v-for="p in parties" :key="p.partyId" :label="`${p.name}（${p.side}）`" :value="p.partyId" />
        </el-select>
      </template>
      <el-button
        type="primary"
        size="small"
        :disabled="caseId == null || partyId == null"
        :loading="binding"
        @click="bind"
      >
        绑定
      </el-button>
    </div>
    <div class="nbd-form nbd-create">
      <el-input v-model="newCaseNumber" size="small" placeholder="输入完整案号建档并选中" style="width: 260px" @keyup.enter="ensureCase" />
      <el-button size="small" :loading="creating" @click="ensureCase">建档</el-button>
    </div>
    <div v-if="caseId != null && parties.length === 0 && !partiesLoading" class="nbd-hint">
      该案暂无当事人——请先在「案件工作区」添加当事人，再回来绑定号码。
    </div>

    <div class="nbd-section-title">归法院（该号是法院的诉讼服务号 / 法官·书记员电话）</div>
    <div v-if="courtBindings.length > 0" class="nbd-bindings">
      <div v-for="cb in courtBindings" :key="cb.courtId" class="nbd-binding-row">
        <span class="nbd-binding-who">{{ cb.courtName }}</span>
        <span class="nbd-binding-cases">当前 {{ cb.caseCount }} 案</span>
        <el-button
          size="small"
          link
          type="danger"
          :loading="courtUnbindingId === cb.courtId"
          @click="unbindFromCourt(cb.courtId)"
        >
          解绑
        </el-button>
      </div>
    </div>
    <div class="nbd-form">
      <!-- 虚拟化下拉（收尾卡② 先例）：3710 法院行禁全量 el-option；EP2.14.2 清空产
           undefined → value-on-clear=null 钉 number|null 声明类型卫生 -->
      <el-select-v2
        v-model="courtId"
        :options="courtOptions"
        filterable
        clearable
        :value-on-clear="null"
        placeholder="搜索法院名称"
        style="width: 260px"
      />
      <el-button
        type="primary"
        size="small"
        :disabled="courtId == null || !props.rawNumber"
        :loading="courtBindingBusy"
        @click="bindToCourt"
      >
        绑定
      </el-button>
    </div>

    <template #footer>
      <el-button size="small" @click="emit('update:modelValue', false)">关闭</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.nbd-number {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 10px;
  font-size: 13px;
  word-break: break-all;
}
.nbd-section-title {
  font-size: 12px;
  color: #909399;
  margin: 10px 0 6px;
}
.nbd-bindings {
  border-top: 1px dashed #ebeef5;
}
.nbd-binding-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  padding: 4px 0;
}
.nbd-binding-who {
  font-weight: 600;
}
.nbd-binding-cases {
  flex: 1;
  min-width: 0;
  color: #606266;
  word-break: break-all;
}
.nbd-form {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.nbd-create {
  margin-top: 8px;
}
.nbd-hint {
  margin-top: 8px;
  font-size: 12px;
  color: #e6a23c;
}
.nbd-hint-line {
  font-size: 12px;
  color: #909399;
  margin-bottom: 6px;
  word-break: break-all;
}
</style>
