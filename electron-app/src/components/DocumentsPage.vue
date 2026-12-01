<script setup lang="ts">
/**
 * 文书库（切片③b · 原型屏 7 整屏；main 线收尾卡③b 恢复「按案号分组」为默认视图）
 *
 * 双视图（口径 K）：grouped＝一案号一卡片（可展开、惰性组行）+ 未识别案号独立 tab；
 * list＝单一表格（③b 收口 P1 成果，保留为二级视图）。工具栏筛选只在 list 渲染（口径 G），
 * 分组数据全由 store 驱动，viewMode 不是 watch 源、本组件不新增 watch。
 *
 * （列表视图）单一表格 + 工具栏（三合一搜索 / 来源 / 类型 / 归档项 / 全部·已归案·未识别 /
 * 校验文件位置）+ 分页 + 上传抽屉（旧手动上传区收进抽屉，暂存/拖拽/上传管线原样迁移）
 * + 批量下载工具（旧独立页收进对话框，流程逐字保留）+ 行内 AI识别/手动归案
 * + 未归案文书建议行（采纳复用 ②b WorkbenchAcceptDialog，忽略走 link:dismiss）
 * + 学习规则管理（自案件页收编，规则管理入口收敛本页）。
 *
 * 组件零直调 IPC：取数/写操作全走 stores/documents（文书唯一读面）；
 * 展示口径全部在 documentsDisplay.ts（唯一出口）；归档项选项表来自 cases store 的
 * archive:checklist 缓存（清单值唯一出处仍是主进程，组件不 import classifier 值）。
 * watch 源只允许原始值（visible 是 boolean prop）。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { useDocumentsStore } from '../stores/documents';
import { useCasesStore } from '../stores/cases';
import { useSettingsFormsStore } from '../stores/settingsForms';
import WorkbenchAcceptDialog from './WorkbenchAcceptDialog.vue';
import type { ChecklistItem } from '../classifier/checklist';
// DecoratedDocRow / SuggestionRow 为全局形状别名（types.d.ts 声明，第五红线：组件零 ../db/* import）
import {
  DOC_TYPE_OPTIONS,
  FAILED_PLACEHOLDER_TIP,
  SOURCE_OPTIONS,
  UNLINKED_GROUP_KEY,
  batchReceiptSummaryText,
  caseCellText,
  docCellTitle,
  docDirOf,
  firstLocatedRow,
  formatDocSize,
  formatDocTime,
  groupHeaderLabel,
  groupKeyOf,
  isFailedPlaceholder,
  lastDocNameOf,
  learnedTagVisible,
  linkStateRadioLabel,
  pagerSummary,
  pendingRowClass,
  receiptItemLabel,
  receiptTagType,
  ruleScopeLabel,
  sourceTagLabel,
  splitGroups,
  stagePathsToRows,
  statusTagText,
  typeArchiveLines,
  uploadItemsFromPending,
  verifySummary,
  type LinkState,
  type PendingDocRow,
} from './documentsDisplay';
import type { WorkbenchNav } from './workbenchDisplay';

const props = defineProps<{ visible: boolean }>();
const emit = defineEmits<{ (e: 'navigate', nav: WorkbenchNav): void }>();

const store = useDocumentsStore();
const casesStore = useCasesStore();
const settingsForms = useSettingsFormsStore();

/* ==================== 筛选与分页 ==================== */

const keywordDraft = ref('');

function applyKeyword(): void {
  store.setFilters({ keyword: keywordDraft.value });
}

function setLinkState(v: LinkState): void {
  store.setFilters({ linkState: v });
}

const hasActiveFilter = computed(() => {
  const f = store.filters;
  return !!(f.keyword.trim() || f.sourceType || f.docType || f.archiveItem) || f.linkState !== 'all';
});

/** 页脚「共 N 份」：无筛选时给全局精确数（与 badge 同源），筛选时给命中数（前端精确） */
const pagerGlobalTotal = computed(() => !hasActiveFilter.value);

/* ==================== 视图切换与分组视图（main 线收尾卡③b，口径 G/H/I/J/K/L） ==================== */

/** 默认「按案号」分组视图（口径 K，用户诉求）；viewMode 不作 watch 源（红线） */
const viewMode = ref<'grouped' | 'list'>('grouped');
const groupTab = ref('all');

const identifiedGroups = computed(() => splitGroups(store.groups).identified);
const unlinkedGroup = computed(() => splitGroups(store.groups).unlinked);
const unlinkedRows = computed<DecoratedDocRow[]>(() =>
  unlinkedGroup.value ? store.groupDocs[UNLINKED_GROUP_KEY] || [] : [],
);

/**
 * 未识别组行惰性触发（口径 H）：首次切到该 tab 才取行（事件回调，非 watch，合规）。
 * 组头计数与行缓存的已知边界（LEGACY 字面量「未识别案号」案号串，③a 评审注记）：
 * 该类组按 identified 走 caseNumber 分支读取，本组件不做特判（防口径第二出处）。
 */
function onGroupTabChange(name: string | number): void {
  if (String(name) !== 'unassigned') return;
  if (!unlinkedGroup.value) return;
  if (!store.groupDocs[UNLINKED_GROUP_KEY]) void store.loadGroupDocs(UNLINKED_GROUP_KEY);
}

/** 未识别组行缓存被重置（写后/转可见）后的显式补拉入口（③b 收口，替代静默假空；事件回调非 watch） */
function loadUnlinkedRows(): void {
  void store.loadGroupDocs(UNLINKED_GROUP_KEY);
}

/**
 * 组卡头「所在文件夹」定位源（口径 I + 2026-10-12 P2-3）：组内首个**有本地文件**的行。
 * 组内行按 download_time DESC 排序，失败占位行（file_path=''）常是首行 ⇒ 取首行会定位空路径；
 * 全组无文件行 → null（按钮禁用 + FAILED_PLACEHOLDER_TIP tooltip）。谓词单一出处＝documentsDisplay。
 */
function groupHeadTarget(key: string): DecoratedDocRow | null {
  return firstLocatedRow(store.groupDocs[key]);
}

/** 组卡头「所在文件夹」（口径 I）：定位该组已加载首个有文件行（revealRow 单一 shell 出口） */
function revealGroupHead(key: string): void {
  const target = groupHeadTarget(key);
  if (target) void revealRow(target);
}

/* ==================== 归档项选项（清单值唯一出处=主进程，经 cases store 缓存） ==================== */

const checklist = ref<ChecklistItem[]>([]);
const archiveOptions = computed(() => checklist.value.map((c) => ({ value: c.code, label: c.name })));
const itemNameMap = computed(() => new Map(checklist.value.map((c) => [c.code, c.name])));
function itemName(code: string): string {
  return itemNameMap.value.get(code) || code;
}

/* ==================== 行操作（提示语逐字沿用旧页） ==================== */

const autoArchivingId = ref<number | null>(null);

async function openRow(row: DecoratedDocRow): Promise<void> {
  // file_path 可空（下载未落盘行）：空串进 store 即「路径为空」错误提示，与旧页 shell 失败同归
  const res = await store.openLocalPath(row.file_path || '');
  if (!res.ok) ElMessage.error('打开失败：' + (res.error || '未知错误'));
}

async function revealRow(row: DecoratedDocRow): Promise<void> {
  const res = await store.revealFile(row.file_path || '');
  if (!res.ok) ElMessage.error('无法定位文件：' + (res.error || '未知错误'));
}

async function autoArchiveRow(row: DecoratedDocRow): Promise<void> {
  autoArchivingId.value = row.id;
  ElMessage.info(`正在OCR识别案号：${row.document_name || row.file_path}，请稍候...`);
  try {
    const res = await store.autoArchiveDoc(row.id, row.file_path || '');
    if (res.ok) ElMessage.success(`已自动归档到案号：${res.caseNumber}`);
    else ElMessage.warning(res.error || '未识别到案号，可手动归类');
  } finally {
    autoArchivingId.value = null;
  }
}

async function removeRow(row: DecoratedDocRow): Promise<void> {
  try {
    await ElMessageBox.confirm(
      `确定删除「${row.document_name}」吗？\n默认同时删除磁盘上的文件。`,
      '删除确认',
      { confirmButtonText: '删除', cancelButtonText: '取消', type: 'warning' },
    );
  } catch {
    return;
  }
  const res = await store.removeDoc(row.id, true);
  if (res.ok) ElMessage.success(res.removedFile ? '已删除文件与记录' : '已删除记录');
  else ElMessage.error(res.error || '删除失败');
}

async function refreshCaseNumberRow(row: DecoratedDocRow): Promise<void> {
  const res = await store.refreshCaseNumber(row.id);
  if (res.ok) ElMessage.success(res.caseNumber ? `已重新识别案号：${res.caseNumber}` : '重侦完成：仍未识别到案号');
  else ElMessage.error(res.error || '重侦失败');
}

/** 行内改判归档项（写学习规则；选项=归档清单） */
const reclassDoc = ref<DecoratedDocRow | null>(null);
const reclassItem = ref('');

function openReclassify(row: DecoratedDocRow): void {
  reclassDoc.value = row;
  reclassItem.value = row.archive_item || '';
}

async function confirmReclassify(): Promise<void> {
  const row = reclassDoc.value;
  if (!row || !reclassItem.value) return;
  const res = await store.reclassifyDoc(row.id, reclassItem.value);
  if (res.ok) {
    ElMessage.success(`已改判为「${itemName(reclassItem.value)}」并学习该规则`);
    reclassDoc.value = null;
  } else ElMessage.error(res.error || '改判失败');
}

function goCase(row: DecoratedDocRow): void {
  if (row.case_id != null) emit('navigate', { tab: 'cases', openCaseId: row.case_id });
}

/* ==================== 校验文件位置（旧按钮流程原样） ==================== */

const verifying = ref(false);
const missingDocs = ref<Awaited<ReturnType<typeof store.verifyPositions>>['missing']>([]);
const showMissingDialog = ref(false);

async function verifyPositions(): Promise<void> {
  verifying.value = true;
  try {
    const res = await store.verifyPositions();
    if (!res.ok) {
      ElMessage.error('文件校验出错：' + (res.error || '未知错误'));
      return;
    }
    if (res.summary) ElMessage.success(verifySummary(res.summary));
    if (res.missing && res.missing.length > 0) {
      missingDocs.value = res.missing;
      showMissingDialog.value = true;
    }
  } finally {
    verifying.value = false;
  }
}

/* ==================== 手动归案 / 编辑 对话框（旧对话框原样迁移） ==================== */

const allCaseNumbers = computed(() => store.caseNumbers);
async function ensureCaseNumbers(): Promise<void> {
  if (allCaseNumbers.value.length === 0) await store.loadCaseNumbers();
}

const showAssignDialog = ref(false);
const assignDoc = ref<DecoratedDocRow | null>(null);
const assignTargetCaseNumber = ref('');

function openAssignDialog(row: DecoratedDocRow): void {
  assignDoc.value = row;
  assignTargetCaseNumber.value = '';
  showAssignDialog.value = true;
  void ensureCaseNumbers();
}

const assigning = ref(false);

async function confirmAssignDoc(): Promise<void> {
  const doc = assignDoc.value;
  const cn = (assignTargetCaseNumber.value || '').trim();
  if (!doc || !cn) {
    ElMessage.warning('请输入或选择案号');
    return;
  }
  assigning.value = true;
  try {
    const res = await store.assign(doc.id, cn);
    if (res.ok) {
      ElMessage.success(`已归入案号：${cn}`);
      showAssignDialog.value = false;
      assignDoc.value = null;
    } else ElMessage.error(res.error || '归类失败');
  } finally {
    assigning.value = false;
  }
}

const showEditDialog = ref(false);
const editForm = reactive({ id: null as number | null, document_name: '', case_number: '', file_path: '' });
const editSaving = ref(false);

function openEditDialog(row: DecoratedDocRow): void {
  editForm.id = row.id;
  editForm.document_name = row.document_name || '';
  editForm.case_number = row.case_number || '';
  editForm.file_path = row.file_path || '';
  showEditDialog.value = true;
  void ensureCaseNumbers();
}

async function saveEdit(): Promise<void> {
  if (editForm.id == null) return;
  editSaving.value = true;
  try {
    const res = await store.updateDoc(editForm.id, {
      document_name: editForm.document_name,
      case_number: editForm.case_number || null,
    });
    if (res.ok) {
      ElMessage.success('已保存');
      showEditDialog.value = false;
    } else ElMessage.error(res.error || '保存失败');
  } finally {
    editSaving.value = false;
  }
}

/* ==================== 上传抽屉（旧手动上传区原样迁入，暂存草稿纯函数在 documentsDisplay） ==================== */

const showUploadDrawer = ref(false);
const isDragging = ref(false);
const uploading = ref(false);
const pendingFiles = ref<PendingDocRow[]>([]);
const detectedCaseNumber = ref('');

function openUploadDrawer(): void {
  showUploadDrawer.value = true;
  void ensureCaseNumbers();
}

function stageFiles(paths: string[]): void {
  if (!paths.length) return;
  const r = stagePathsToRows(paths, pendingFiles.value);
  pendingFiles.value = r.rows;
  if (r.detected) detectedCaseNumber.value = r.detected;
  ElMessage.success(`已添加 ${r.added} 个文件到待上传列表，请检查案号后确认上传。`);
}

async function pickAndUpload(): Promise<void> {
  const r = await store.pickFiles();
  if (r.error) {
    ElMessage.error(r.error);
    return;
  }
  if (r.paths && r.paths.length > 0) stageFiles(r.paths);
}

const onDragEnter = () => { isDragging.value = true; };
const onDragOver = () => { isDragging.value = true; };
const onDragLeave = (e: DragEvent) => {
  // dragleave 对子元素同样触发；currentTarget.contains(relatedTarget) 判真实离开（旧注释保留）
  if (!e.currentTarget || !(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) {
    isDragging.value = false;
  }
};
const onDrop = (e: DragEvent) => {
  isDragging.value = false;
  // Electron 在 File.path 上暴露绝对路径（非标准 web API，Chromium 一致行为；
  // DOM lib 类型不含 path，旧 App 为 JS 不检查，此处按键名收窄）
  const files = Array.from(e.dataTransfer?.files || []);
  if (files.length === 0) return;
  const paths = files.map((f) => (f as unknown as { path?: string }).path || '').filter(Boolean);
  if (paths.length === 0) {
    ElMessage.warning('拖拽上传失败：未能读取文件路径。请改用“选择文件上传”按钮。');
    return;
  }
  stageFiles(paths);
};

async function confirmUpload(): Promise<void> {
  if (pendingFiles.value.length === 0) return;
  uploading.value = true;
  try {
    const r = await store.upload(uploadItemsFromPending(pendingFiles.value));
    if (!r.ok) {
      ElMessage.error(r.error || '上传失败');
      return;
    }
    const res = r.res;
    if (res) {
      if (res.uploaded.length > 0) {
        let msg = `成功上传 ${res.uploaded.length} 份法律文书`;
        if (res.subpoenas.length > 0) msg += `（含 ${res.subpoenas.length} 份传票）`;
        ElMessage.success(msg);
      }
      if (res.failed.length > 0) ElMessage.warning(`${res.failed.length} 个文件上传失败，请查看日志。`);
    }
    // 传票 → 开庭日历的 AI 提取仍由 App 在 legal-docs-uploaded 事件里编排（载荷自带 subpoenas）
    pendingFiles.value = [];
    detectedCaseNumber.value = '';
    showUploadDrawer.value = false;
  } finally {
    uploading.value = false;
  }
}

/* ==================== 批量下载工具（旧独立页收进对话框，流程逐字保留） ==================== */

const showBatchDialog = ref(false);
const batchText = ref('');
const batchDownloading = ref(false);
const batchResult = ref<Awaited<ReturnType<typeof store.batchDownload>>['res'] | null>(null);
const downloadDir = computed(() => settingsForms.courtForm.court_download_dir || '');

/* 2026-12-01 法院签收回执 v2 / B 卡：批量结果「签收」摘要行。
   receipts 由后端随 batchDownloadCourtPdfs 返回（开关关/无 wssd 链接=空数组）；
   文案唯一出处 documentsDisplay 的 batchReceiptSummaryText/receiptItemLabel
   （组件零判定）；不新增按钮/对话框。 */
const batchReceiptText = computed(() => batchReceiptSummaryText(batchResult.value?.receipts));
const batchReceiptRows = computed(() => batchResult.value?.receipts ?? []);

async function doBatchDownload(): Promise<void> {
  if (!batchText.value.trim()) return;
  batchDownloading.value = true;
  batchResult.value = null;
  try {
    const r = await store.batchDownload(batchText.value);
    batchResult.value = (r.res as NonNullable<typeof r.res>) ?? { success: false, message: r.error };
    if (r.ok) ElMessage.success(`成功下载 ${(r.res as { pdfCount?: number })?.pdfCount ?? 0} 个PDF文件`);
    else ElMessage.warning(r.error || '批量下载失败');
  } finally {
    batchDownloading.value = false;
  }
}

async function openBatchFile(fp: string): Promise<void> {
  const res = await store.openLocalPath(fp);
  if (!res.ok) ElMessage.error('打开失败：' + (res.error || '未知错误'));
}

/* ==================== 学习规则对话框（自 CasesPage 收编） ==================== */

const showRulesDialog = ref(false);

function openRulesDialog(): void {
  showRulesDialog.value = true;
  if (!store.rulesLoaded) void store.loadRules();
}

async function removeRule(id: number): Promise<void> {
  // 删除 + 规则列表 reload 归 documents store（T11b 口径，入口随规则域收敛本页）
  const res = await store.deleteRule(id);
  if ('ok' in res && !res.ok) {
    ElMessage.error(res.error || '删除失败');
    return;
  }
  const r = res as { deleted?: boolean; recomputedDocs?: number };
  ElMessage.success(
    r.recomputedDocs
      ? `规则已删除，${r.recomputedDocs} 份非人工文书已重算`
      : '规则已删除',
  );
}

/* ==================== 建议行（未归案文书自动归案建议；采纳复用 ②b 对话框） ==================== */

const suggestions = computed(() => store.suggestions);
const acceptDlgVisible = ref(false);
const acceptDlgId = ref(0);

function openAcceptPick(s: SuggestionRow): void {
  acceptDlgId.value = s.id;
  acceptDlgVisible.value = true;
}

async function acceptDirect(s: SuggestionRow): Promise<void> {
  const res = await store.acceptSuggestion(s.id);
  if (!res.ok) ElMessage.error(res.error || '采纳失败');
  else ElMessage.success('已采纳，文书已归案');
}

async function dismissSuggestion(s: SuggestionRow): Promise<void> {
  const res = await store.dismissSuggestion(s.id);
  if (!res.ok) ElMessage.error(res.error || '忽略失败');
}

const suggestedCaseLabel = (s: SuggestionRow): string =>
  s.suggestedCaseTitle || (s.suggestedCaseId != null ? `案件 #${s.suggestedCaseId}` : '自动建档');

/** 多候选（>1）需人工选案；单候选直接采纳；零候选走对话框（内建「自动建档」说明） */
function needsPick(s: SuggestionRow): boolean {
  return s.candidates.length !== 1;
}

/* ==================== 页面级刷新 ==================== */

// watch 源=原始值 boolean（红线：getter 不返回新对象/数组）。
// 冷启动（immediate 且 visible=false）只带轻量面：refreshArrivals 内部已 await refreshCounts，
// 一次调用同时喂到侧栏 badge（未识别数）与工作台新到材料缓存——旧 App 启动序列里
// loadCourtDocs 的常驻面由此承接（勿在此重复调 refreshCounts，会双拉 documents:count）。
// 转可见才全量 refreshPage（行/建议/筛选），不在后台白拉分页。
watch(
  () => props.visible,
  (v) => {
    if (v) {
      void store.refreshPage();
    } else {
      void store.refreshArrivals();
    }
  },
  { immediate: true },
);

onMounted(() => {
  // 学习规则表与归档清单缓存首拉（旧 CasesPage 同语义；规则管理入口已收敛本页）
  void store.loadRules();
  void casesStore.loadChecklist('practical').then((list) => { checklist.value = list; });
  // 任务 G（惰性挂载配套）：设置页不再随 App 启动挂载，而「保存位置」等只读值来自
  // settingsForms（唯一出处）。本页只在**需要时**（批量下载结果面板）读它，
  // 故在此按需初始化（已加载则 no-op）；不进设置页也能显示真实下载目录。
  void settingsForms.ensureInit();
});
</script>

<template>
  <div class="documents-page">
    <div class="page-header">
      <h2>文书库</h2>
      <div style="display:flex;gap:8px;">
        <el-button size="small" @click="showBatchDialog = true">📥 批量下载工具</el-button>
        <el-button type="primary" size="small" @click="openUploadDrawer">⬆ 上传文书</el-button>
      </div>
    </div>

    <!-- 工具栏：list 视图＝搜索 + 来源/类型/归档项 + 归案三态（口径 G：筛选控件只在列表视图）；
         视图切换 + 校验 + 学习规则 两视图共用 -->
    <div class="doc-toolbar">
      <template v-if="viewMode === 'list'">
      <el-input
        v-model="keywordDraft"
        placeholder="案号 / 文件名 / 文书标题..."
        clearable
        style="width:240px;"
        size="small"
        @keyup.enter="applyKeyword"
        @clear="applyKeyword"
      />
      <el-select
        :model-value="store.filters.sourceType"
        size="small"
        style="width:120px;"
        placeholder="来源"
        clearable
        @update:model-value="(v: string) => store.setFilters({ sourceType: v || '' })"
      >
        <el-option v-for="o in SOURCE_OPTIONS" :key="o.value" :label="o.label" :value="o.value" />
      </el-select>
      <el-select
        :model-value="store.filters.docType"
        size="small"
        style="width:140px;"
        placeholder="文书类型"
        clearable
        filterable
        @update:model-value="(v: string) => store.setFilters({ docType: v || '' })"
      >
        <el-option v-for="o in DOC_TYPE_OPTIONS" :key="o.value" :label="o.label" :value="o.value" />
      </el-select>
      <el-select
        :model-value="store.filters.archiveItem"
        size="small"
        style="width:150px;"
        placeholder="归档项"
        clearable
        filterable
        @update:model-value="(v: string) => store.setFilters({ archiveItem: v || '' })"
      >
        <el-option v-for="o in archiveOptions" :key="o.value" :label="o.label" :value="o.value" />
      </el-select>
      <el-radio-group
        :model-value="store.filters.linkState"
        size="small"
        @update:model-value="(v: LinkState) => setLinkState(v)"
      >
        <el-radio-button value="all">{{ linkStateRadioLabel('all', store.unlinkedCount) }}</el-radio-button>
        <el-radio-button value="linked">{{ linkStateRadioLabel('linked', store.unlinkedCount) }}</el-radio-button>
        <el-radio-button value="unlinked">{{ linkStateRadioLabel('unlinked', store.unlinkedCount) }}</el-radio-button>
      </el-radio-group>
      </template>
      <!-- 视图切换（口径 K/G）：插在归案三态之后；两视图常驻 -->
      <el-radio-group :model-value="viewMode" size="small" @update:model-value="(v: 'grouped' | 'list') => viewMode = v">
        <el-radio-button value="grouped">按案号</el-radio-button>
        <el-radio-button value="list">列表</el-radio-button>
      </el-radio-group>
      <el-button size="small" :loading="verifying" @click="verifyPositions">校验文件位置</el-button>
      <el-button size="small" @click="openRulesDialog">学习规则</el-button>
      <el-button v-if="viewMode === 'list' && hasActiveFilter" size="small" text @click="keywordDraft = ''; store.resetFilters()">清空筛选</el-button>
    </div>

    <el-alert
      v-if="store.error"
      type="warning"
      :closable="false"
      show-icon
      :title="`文书列表读取失败：${store.error}`"
      style="margin-bottom:10px;"
    >
      <el-button size="small" @click="store.load()">重试</el-button>
    </el-alert>

    <!-- 未归案文书建议行（documents:suggestions；采纳/忽略后自动刷新） -->
    <el-card v-if="suggestions.length > 0" class="doc-suggest-card" shadow="never" :body-style="{ padding: '12px 16px' }">
      <template #header>
        <span style="font-weight:600;">自动归案建议（{{ suggestions.length }}）</span>
        <span style="font-size:12px;color:#909399;margin-left:8px;">依据短信/案号匹配生成，采纳即归案；改判请选案件</span>
      </template>
      <div v-for="s in suggestions" :key="s.id" class="doc-suggest-row">
        <span class="doc-suggest-title" :title="s.subjectTitle || ''">{{ s.subjectTitle || '（无标题文书）' }}</span>
        <span class="doc-suggest-arrow">→</span>
        <span class="doc-suggest-target">{{ suggestedCaseLabel(s) }}</span>
        <el-tooltip v-if="s.reasons.length" :content="s.reasons.join('；')" placement="top">
          <el-tag size="small" type="info" effect="plain">理由 {{ s.reasons.length }}</el-tag>
        </el-tooltip>
        <span style="flex:1;"></span>
        <el-button size="small" type="primary" link @click="needsPick(s) ? openAcceptPick(s) : acceptDirect(s)">采纳</el-button>
        <el-button v-if="needsPick(s)" size="small" link @click="openAcceptPick(s)">改判选案</el-button>
        <el-button size="small" link @click="dismissSuggestion(s)">忽略</el-button>
      </div>
    </el-card>

    <!-- ===== 分组视图（默认，口径 K）：一案号一卡片 + 未识别案号独立 tab（忠实老版本结构） ===== -->
    <template v-if="viewMode === 'grouped'">
      <div v-loading="store.groupsLoading" style="min-height:120px;">
        <el-tabs v-model="groupTab" @tab-change="onGroupTabChange">
          <el-tab-pane label="全部案号" name="all">
            <div v-if="identifiedGroups.length > 0">
              <el-card v-for="g in identifiedGroups" :key="groupKeyOf(g)" class="court-case-card" shadow="hover">
                <div class="court-case-header" @click="store.toggleGroup(groupKeyOf(g))">
                  <div class="court-case-title">
                    <span class="court-case-arrow" :class="{ expanded: store.expandedGroups.includes(groupKeyOf(g)) }">▸</span>
                    <span class="court-case-number">⚖️ {{ groupHeaderLabel(g) }}</span>
                    <el-tag size="small" type="info">{{ g.count }} 份</el-tag>
                  </div>
                  <div class="court-case-last">
                    <span class="court-case-last-label">最近文书：</span>
                    <span class="court-case-last-name">{{ lastDocNameOf(store.groupDocs[groupKeyOf(g)] || []) }}</span>
                  </div>
                  <!-- 口径 I：组卡头「所在文件夹」＝定位已加载首个有文件行；未加载时隐藏；
                       全组无文件行（失败占位）→ 禁用 + tooltip（与行级 8 点同门，P2-3） -->
                  <div class="court-case-actions" @click.stop>
                    <el-tooltip
                      v-if="(store.groupDocs[groupKeyOf(g)] || []).length > 0"
                      effect="dark"
                      placement="top"
                      :content="FAILED_PLACEHOLDER_TIP"
                      :disabled="!!groupHeadTarget(groupKeyOf(g))"
                    >
                      <span>
                        <el-button
                          size="small"
                          :title="docDirOf(groupHeadTarget(groupKeyOf(g))?.file_path)"
                          :disabled="!groupHeadTarget(groupKeyOf(g))"
                          @click="revealGroupHead(groupKeyOf(g))"
                        >所在文件夹</el-button>
                      </span>
                    </el-tooltip>
                  </div>
                </div>
                <el-collapse-transition>
                  <div
                    v-show="store.expandedGroups.includes(groupKeyOf(g))"
                    class="court-case-details"
                    v-loading="!!store.groupDocsLoading[groupKeyOf(g)]"
                  >
                    <div v-for="d in store.groupDocs[groupKeyOf(g)] || []" :key="d.id" class="court-case-doc-row">
                      <span class="court-case-doc-icon">📄</span>
                      <div class="court-case-doc-info">
                        <div class="court-case-doc-name">
                          {{ docCellTitle(d) }}
                          <el-tag v-if="d.status !== 'completed'" size="small" type="danger" style="margin-left:6px;">{{ statusTagText(d.status) }}</el-tag>
                        </div>
                        <div class="court-case-doc-meta">{{ formatDocSize(d.file_size) }} · {{ formatDocTime(d.download_time) }}</div>
                      </div>
                      <!-- 口径 J：行操作全部复用既有 handler；
                           下载失败占位行（status='failed'）无本地文件：打开/所在文件夹禁用（tooltip 说明），
                           编辑/删除保持可用（行本身仍可见，红 tag 由 status !== 'completed' 分支显示） -->
                      <div class="court-case-doc-actions">
                        <el-tooltip effect="dark" placement="top" :content="FAILED_PLACEHOLDER_TIP" :disabled="!isFailedPlaceholder(d)">
                          <span>
                            <el-button size="small" :disabled="isFailedPlaceholder(d)" @click="openRow(d)">打开</el-button>
                          </span>
                        </el-tooltip>
                        <el-tooltip effect="dark" placement="top" :content="FAILED_PLACEHOLDER_TIP" :disabled="!isFailedPlaceholder(d)">
                          <span>
                            <el-button size="small" :disabled="isFailedPlaceholder(d)" @click="revealRow(d)">所在文件夹</el-button>
                          </span>
                        </el-tooltip>
                        <el-button size="small" @click="openEditDialog(d)">编辑</el-button>
                        <el-button size="small" type="danger" @click="removeRow(d)">删除</el-button>
                      </div>
                    </div>
                  </div>
                </el-collapse-transition>
              </el-card>
            </div>
            <el-empty v-else description="暂无法院文书记录" />
          </el-tab-pane>

          <el-tab-pane :label="`未识别案号${unlinkedGroup ? ' (' + unlinkedGroup.count + ')' : ''}`" name="unassigned">
            <div v-loading="!!store.groupDocsLoading[UNLINKED_GROUP_KEY]" style="min-height:80px;">
              <div v-if="unlinkedRows.length > 0" class="court-doc-cards">
                <el-card v-for="d in unlinkedRows" :key="d.id" class="court-doc-card" shadow="hover">
                  <div class="court-doc-card-top">
                    <span class="court-doc-type">📄</span>
                    <el-tag size="small" type="warning">未识别</el-tag>
                  </div>
                  <div class="court-doc-name" :title="d.document_name || ''">
                    {{ docCellTitle(d) }}<el-tag v-if="d.doc_type_label" size="small" style="margin-left:6px;">{{ d.doc_type_label }}</el-tag>
                  </div>
                  <div class="court-doc-meta">{{ formatDocSize(d.file_size) }} · {{ formatDocTime(d.download_time) }}</div>
                  <!-- 口径 J：未识别卡片操作集（AI识别带 loading / 手动归案）；
                       失败占位行（无本地文件）：打开/所在文件夹/AI识别 禁用，手动归案/编辑/删除保持可用 -->
                  <div class="court-doc-actions">
                    <el-tooltip effect="dark" placement="top" :content="FAILED_PLACEHOLDER_TIP" :disabled="!isFailedPlaceholder(d)">
                      <span>
                        <el-button size="small" :disabled="isFailedPlaceholder(d)" @click="openRow(d)">打开</el-button>
                      </span>
                    </el-tooltip>
                    <el-tooltip effect="dark" placement="top" :content="FAILED_PLACEHOLDER_TIP" :disabled="!isFailedPlaceholder(d)">
                      <span>
                        <el-button size="small" :disabled="isFailedPlaceholder(d)" @click="revealRow(d)">所在文件夹</el-button>
                      </span>
                    </el-tooltip>
                    <el-tooltip effect="dark" placement="top" :content="FAILED_PLACEHOLDER_TIP" :disabled="!isFailedPlaceholder(d)">
                      <span>
                        <el-button size="small" type="primary" :disabled="isFailedPlaceholder(d)" :loading="autoArchivingId === d.id" @click="autoArchiveRow(d)">AI识别</el-button>
                      </span>
                    </el-tooltip>
                    <el-button size="small" @click="openAssignDialog(d)">手动归案</el-button>
                    <el-button size="small" @click="openEditDialog(d)">编辑</el-button>
                    <el-button size="small" type="danger" @click="removeRow(d)">删除</el-button>
                  </div>
                </el-card>
              </div>
              <el-button
                v-else-if="unlinkedGroup && !store.groupDocs[UNLINKED_GROUP_KEY]"
                type="primary"
                plain
                size="small"
                @click="loadUnlinkedRows"
              >点击加载未识别文书</el-button>
              <el-empty v-else description="没有未识别案号的文书" />
            </div>
          </el-tab-pane>
        </el-tabs>
      </div>
    </template>

    <!-- ===== 列表视图（既有平铺表格 + 前端分页，原样保留为二级视图） ===== -->
    <template v-else>
    <el-table v-loading="store.loading" :data="store.pagedRows" stripe size="small" style="width:100%" empty-text="暂无文书记录">
      <el-table-column label="文书" min-width="260">
        <template #default="{ row }">
          <span :title="row.document_name">{{ docCellTitle(row as DecoratedDocRow) }}</span>
          <el-tag v-if="row.status !== 'completed'" size="small" type="danger" style="margin-left:6px;">{{ statusTagText(row.status) }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="案号" width="220">
        <template #default="{ row }">
          <el-link
            v-if="row.case_id != null"
            type="primary"
            :underline="false"
            @click="goCase(row as DecoratedDocRow)"
          >{{ row.case_number }}</el-link>
          <span v-else class="doc-cell-muted">{{ caseCellText(row as DecoratedDocRow) }}</span>
        </template>
      </el-table-column>
      <el-table-column label="来源" width="100">
        <template #default="{ row }">
          <el-tag size="small" :type="row.source_type === 'manual_upload' ? 'warning' : 'info'" effect="plain">
            {{ sourceTagLabel(row.source_type) }}
          </el-tag>
        </template>
      </el-table-column>
      <el-table-column label="类型 · 归档项" width="160">
        <template #default="{ row }">
          <div v-for="(l, i) in typeArchiveLines(row as DecoratedDocRow)" :key="i" class="doc-type-line">
            {{ l }}<el-tag v-if="i === 1 && learnedTagVisible(row as DecoratedDocRow)" size="small" type="success" effect="plain" style="margin-left:4px;">学习</el-tag>
          </div>
          <span v-if="typeArchiveLines(row as DecoratedDocRow).length === 0" class="doc-cell-muted">—</span>
        </template>
      </el-table-column>
      <el-table-column label="时间" width="160">
        <template #default="{ row }">{{ formatDocTime(row.download_time) }}</template>
      </el-table-column>
      <el-table-column label="大小" width="90">
        <template #default="{ row }">{{ formatDocSize(row.file_size) }}</template>
      </el-table-column>
      <el-table-column label="操作" min-width="280" align="center">
        <template #default="{ row }">
          <!-- 失败占位行（无本地文件）：打开/定位/AI识别 禁用（tooltip 说明）；手动归案/更多菜单保持可用 -->
          <el-tooltip effect="dark" placement="top" :content="FAILED_PLACEHOLDER_TIP" :disabled="!isFailedPlaceholder(row)">
            <span>
              <el-button size="small" link :disabled="isFailedPlaceholder(row)" @click="openRow(row as DecoratedDocRow)">打开</el-button>
            </span>
          </el-tooltip>
          <el-tooltip effect="dark" placement="top" :content="FAILED_PLACEHOLDER_TIP" :disabled="!isFailedPlaceholder(row)">
            <span>
              <el-button size="small" link :disabled="isFailedPlaceholder(row)" @click="revealRow(row as DecoratedDocRow)">定位</el-button>
            </span>
          </el-tooltip>
          <el-tooltip
            v-if="row.case_id == null"
            effect="dark"
            placement="top"
            :content="FAILED_PLACEHOLDER_TIP"
            :disabled="!isFailedPlaceholder(row)"
          >
            <span>
              <el-button
                size="small"
                link
                type="primary"
                :disabled="isFailedPlaceholder(row)"
                :loading="autoArchivingId === row.id"
                @click="autoArchiveRow(row as DecoratedDocRow)"
              >AI识别</el-button>
            </span>
          </el-tooltip>
          <el-button v-if="row.case_id == null" size="small" link type="primary" @click="openAssignDialog(row as DecoratedDocRow)">手动归案</el-button>
          <el-dropdown size="small" trigger="click">
            <el-button size="small" link style="margin-left:8px;">更多</el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item @click="refreshCaseNumberRow(row as DecoratedDocRow)">重侦案号</el-dropdown-item>
                <el-dropdown-item @click="openReclassify(row as DecoratedDocRow)">改判归档项</el-dropdown-item>
                <el-dropdown-item @click="openEditDialog(row as DecoratedDocRow)">编辑</el-dropdown-item>
                <el-dropdown-item divided @click="removeRow(row as DecoratedDocRow)">
                  <span style="color:#f56c6c;">删除</span>
                </el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </template>
      </el-table-column>
    </el-table>

    <!-- 分页（页脚摘要两数与侧栏 badge 同源：documents:count） -->
    <div class="doc-pager">
      <span class="doc-pager-summary">{{ pagerGlobalTotal ? pagerSummary(store.totalCount, store.unlinkedCount) : `当前筛选命中 ${store.total} 份 · 全库` + ' ' + pagerSummary(store.totalCount, store.unlinkedCount) }}</span>
      <el-pagination
        background
        layout="prev, pager, next"
        size="small"
        :current-page="store.filters.page"
        :page-size="store.pageSize"
        :total="store.total"
        @current-change="store.setPage"
      />
    </div>
    </template>

    <!-- ===== 上传抽屉（旧手动上传区原样迁移） ===== -->
    <el-drawer v-model="showUploadDrawer" title="上传法律文书" size="62%" :close-on-click-modal="false">
      <div
        class="legal-doc-dropzone"
        :class="{ 'is-dragover': isDragging }"
        @dragenter.prevent.stop="onDragEnter"
        @dragover.prevent.stop="onDragOver"
        @dragleave.prevent.stop="onDragLeave"
        @drop.prevent.stop="onDrop"
      >
        <div class="legal-doc-dropzone-icon">📑</div>
        <div class="legal-doc-dropzone-title">手动上传法律文书</div>
        <div class="legal-doc-dropzone-sub">
          支持 PDF / 图片 / Word / Excel / TXT — 上传后会自动识别案号并归类到对应文件夹；含“传票”的文件会自动提取开庭信息并添加到开庭日历。
        </div>
        <div class="legal-doc-dropzone-hint" v-if="detectedCaseNumber">
          最近一次检测到案号：<b>{{ detectedCaseNumber }}</b>
        </div>
        <div style="margin-top:12px;display:flex;justify-content:center;gap:8px;">
          <el-button type="primary" :loading="uploading" @click="pickAndUpload">
            {{ uploading ? '上传中...' : '选择文件上传' }}
          </el-button>
          <el-button v-if="pendingFiles.length > 0" plain @click="pendingFiles = []">清空待上传 ({{ pendingFiles.length }})</el-button>
        </div>
      </div>

      <div v-if="pendingFiles.length > 0" class="legal-doc-pending">
        <h4 style="margin:12px 0 8px;">待上传（{{ pendingFiles.length }}）</h4>
        <el-table :data="pendingFiles" stripe size="small" max-height="240" :row-class-name="({ row }: { row: PendingDocRow }) => pendingRowClass(row)">
          <el-table-column label="原文件名" min-width="220">
            <template #default="{ row }">
              <span :title="row.sourcePath">{{ row.displayName }}</span>
            </template>
          </el-table-column>
          <el-table-column label="自动识别案号" width="200">
            <template #default="{ row }">
              <span :class="row.autoCaseNumber ? 'legal-doc-case-ok' : 'legal-doc-case-miss'">
                {{ row.autoCaseNumber || '未识别' }}
              </span>
            </template>
          </el-table-column>
          <el-table-column label="归入案件（可改）" width="280">
            <template #default="{ row }">
              <el-select
                v-model="row.caseNumber"
                filterable
                allow-create
                default-first-option
                placeholder="选择已有案号，或输入新案号"
                size="small"
                style="width:100%;"
              >
                <el-option v-for="cn in allCaseNumbers" :key="cn" :label="cn" :value="cn" />
              </el-select>
            </template>
          </el-table-column>
          <el-table-column label="文件名" min-width="180">
            <template #default="{ row }">
              <el-input v-model="row.displayName" size="small" />
            </template>
          </el-table-column>
          <el-table-column label="传票?" width="80" align="center">
            <template #default="{ row }">
              <el-tag v-if="row.isSubpoena" type="warning" size="small">传票</el-tag>
              <span v-else style="color:#c0c4cc;">—</span>
            </template>
          </el-table-column>
          <el-table-column label="操作" width="70" align="center">
            <template #default="{ $index }">
              <el-button size="small" type="danger" link @click="pendingFiles.splice($index, 1)">移除</el-button>
            </template>
          </el-table-column>
        </el-table>
        <div style="margin-top:12px;text-align:right;">
          <el-button type="primary" :loading="uploading" @click="confirmUpload">确认上传（{{ pendingFiles.length }}）</el-button>
        </div>
      </div>
    </el-drawer>

    <!-- ===== 手动归案对话框 ===== -->
    <el-dialog v-model="showAssignDialog" title="归类文书案号" width="480px">
      <div style="margin-bottom:12px;font-size:13px;color:#606266;">
        当前文件：<b>{{ assignDoc?.document_name }}</b>
      </div>
      <el-form label-width="70px" size="small">
        <el-form-item label="案号">
          <el-select
            v-model="assignTargetCaseNumber"
            filterable
            allow-create
            default-first-option
            placeholder="选择已有案号，或输入新案号"
            style="width:100%;"
          >
            <el-option v-for="cn in allCaseNumbers" :key="cn" :label="cn" :value="cn" />
          </el-select>
        </el-form-item>
        <el-form-item label="说明">
          <span style="font-size:12px;color:#909399;">可从下拉选择已有案号；没有合适案号时，直接输入新案号即可创建并归类。</span>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showAssignDialog = false">取消</el-button>
        <el-button type="primary" :loading="assigning" :disabled="!assignTargetCaseNumber.trim()" @click="confirmAssignDoc">确定归类</el-button>
      </template>
    </el-dialog>

    <!-- ===== 编辑文书对话框 ===== -->
    <el-dialog v-model="showEditDialog" title="编辑法院文书" width="480px" @close="editForm.id = null">
      <el-form label-width="80px" size="small" @submit.prevent>
        <el-form-item label="文件名">
          <el-input v-model="editForm.document_name" />
        </el-form-item>
        <el-form-item label="案号">
          <el-select
            v-model="editForm.case_number"
            filterable
            allow-create
            default-first-option
            placeholder="选择已有案号，或输入新案号"
            style="width:100%;"
          >
            <el-option v-for="cn in allCaseNumbers" :key="cn" :label="cn" :value="cn" />
          </el-select>
        </el-form-item>
        <el-form-item label="路径">
          <span style="font-size:12px;color:#909399;word-break:break-all;">{{ editForm.file_path }}</span>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showEditDialog = false">取消</el-button>
        <el-button type="primary" :loading="editSaving" @click="saveEdit">保存</el-button>
      </template>
    </el-dialog>

    <!-- ===== 改判归档项对话框（写学习规则；规则管理入口在本页） ===== -->
    <el-dialog :model-value="reclassDoc != null" title="改判归档项" width="420px" @update:model-value="(v: boolean) => { if (!v) reclassDoc = null; }">
      <div style="margin-bottom:10px;font-size:13px;color:#606266;">
        文书：<b>{{ reclassDoc?.document_name }}</b>
      </div>
      <el-select v-model="reclassItem" filterable placeholder="选择归档项" style="width:100%;" size="small">
        <el-option v-for="o in archiveOptions" :key="o.value" :label="`${o.label}（${o.value}）`" :value="o.value" />
      </el-select>
      <div style="margin-top:8px;font-size:12px;color:#909399;">改判会同时学习「文件名关键词 → 归档项」规则，可在「学习规则」里删除回退。</div>
      <template #footer>
        <el-button @click="reclassDoc = null">取消</el-button>
        <el-button type="primary" :disabled="!reclassItem" @click="confirmReclassify">改判</el-button>
      </template>
    </el-dialog>

    <!-- ===== 缺失文件清单对话框（校验文件位置结果） ===== -->
    <el-dialog v-model="showMissingDialog" title="文件缺失清单" width="640px">
      <el-alert
        type="warning"
        :closable="false"
        show-icon
        title="以下文书在本地未找到对应文件，可手动将文件移回法院文书下载目录后再次点击「校验文件位置」"
        style="margin-bottom:12px;"
      />
      <el-table :data="missingDocs" stripe size="small" style="width:100%" max-height="360">
        <el-table-column prop="document_name" label="文档名称" min-width="180" show-overflow-tooltip />
        <el-table-column prop="file_path" label="记录中的路径" min-width="240" show-overflow-tooltip />
      </el-table>
      <template #footer>
        <el-button @click="showMissingDialog = false">关闭</el-button>
      </template>
    </el-dialog>

    <!-- ===== 批量下载工具对话框（旧独立页原样迁入） ===== -->
    <el-dialog v-model="showBatchDialog" title="批量下载法院文书" width="720px">
      <el-card style="margin-bottom:16px;" shadow="never">
        <template #header>
          <span>将短信内容粘贴到下方文本框，点击按钮自动提取案号和链接并下载PDF</span>
        </template>
        <el-input
          v-model="batchText"
          type="textarea"
          :rows="10"
          placeholder="在此粘贴一条或多条短信内容...&#10;&#10;示例：&#10;【福贡县人民法院】宗昕，请点击链接查阅：https://zxfw.court.gov.cn/zxfw/#/....&#10;【弥勒市人民法院】向宗昕发送了:（2026）云2504民初1928号案件相关文书..."
        />
        <div style="margin-top:12px;display:flex;align-items:center;gap:12px;">
          <el-button type="primary" @click="doBatchDownload" :loading="batchDownloading" :disabled="!batchText.trim()">
            提取并下载
          </el-button>
          <el-tag v-if="batchResult" :type="batchResult.success ? 'success' : 'danger'" size="small">
            {{ batchResult.success ? `成功下载 ${batchResult.pdfCount} 个PDF` : batchResult.message }}
          </el-tag>
        </div>
      </el-card>

      <el-card v-if="batchResult?.success" shadow="never">
        <template #header>
          <span>下载结果</span>
        </template>
        <el-descriptions :column="2" border size="small" style="margin-bottom:16px;">
          <el-descriptions-item label="识别链接数">{{ batchResult.urlCount }}</el-descriptions-item>
          <el-descriptions-item label="下载PDF数">{{ batchResult.pdfCount }}</el-descriptions-item>
          <el-descriptions-item label="案号">{{ batchResult.caseNumber || '未识别' }}</el-descriptions-item>
          <el-descriptions-item label="保存位置">{{ downloadDir || '(默认)' }}</el-descriptions-item>
        </el-descriptions>
        <!-- 2026-12-01 v2 / B 卡：批量签收摘要（receipts 由后端随批量结果返回；
             无返回=旧后端隐藏行；空数组=开关关闭或无送达链接） -->
        <div v-if="batchReceiptText" class="batch-receipt-summary">
          <div class="batch-receipt-line">{{ batchReceiptText }}</div>
          <el-tag
            v-for="r in batchReceiptRows"
            :key="r.sdbh"
            size="small"
            :type="receiptTagType(r.status)"
            class="batch-receipt-tag"
          >{{ receiptItemLabel(r) }}</el-tag>
        </div>
        <el-table :data="batchResult.files" stripe size="small" style="width:100%" v-if="(batchResult.files?.length ?? 0) > 0">
          <el-table-column prop="name" label="文件名" min-width="250" show-overflow-tooltip />
          <el-table-column label="大小" width="100">
            <template #default="{ row }">{{ (row.size / 1024).toFixed(1) }} KB</template>
          </el-table-column>
          <el-table-column label="操作" width="80" align="center">
            <template #default="{ row }">
              <el-button size="small" @click="openBatchFile(row.path)">打开</el-button>
            </template>
          </el-table-column>
        </el-table>
        <div v-if="batchResult.errors?.length" style="margin-top:12px;">
          <el-alert v-for="(err, i) in batchResult.errors" :key="i"
            :title="`下载失败: ${err.url}`" :description="err.error"
            type="warning" :closable="false" show-icon style="margin-bottom:4px;" />
        </div>
      </el-card>
    </el-dialog>

    <!-- ===== 学习规则对话框（自案件页收编） ===== -->
    <el-dialog v-model="showRulesDialog" title="文书分类学习规则" width="640px">
      <div style="font-size: 12px; color: #909399; margin-bottom: 10px">
        在文书库或案件工作区里手动改过归类后，系统会从文件名 learned 出规则；下次同类文件自动归对。删除规则即回退到内置规则。
      </div>
      <el-table :data="store.rules" size="small" max-height="380" empty-text="尚无学习到的规则">
        <el-table-column prop="keyword" label="文件名关键词" min-width="140" />
        <el-table-column label="归入" min-width="150">
          <template #default="{ row }">{{ itemName(row.item_code) }}（{{ row.item_code }}）</template>
        </el-table-column>
        <el-table-column label="作用域" width="110">
          <template #default="{ row }">{{ ruleScopeLabel(row.scope) }}</template>
        </el-table-column>
        <el-table-column prop="hit_count" label="命中" width="70" />
        <el-table-column label="操作" width="80">
          <template #default="{ row }">
            <el-button size="small" link type="danger" @click="removeRule(row.id)">删除</el-button>
          </template>
        </el-table-column>
      </el-table>
    </el-dialog>

    <!-- 建议采纳的选案对话框（②b 组件复用）：owner 显式声明属主侧，confirm 按 owner 路由
         acceptSuggestion 到对应 store（③b 收口 P1；路由实现见 WorkbenchAcceptDialog 注释） -->
    <WorkbenchAcceptDialog v-model="acceptDlgVisible" :suggestion-id="acceptDlgId" owner="documents" />
  </div>
</template>

<style scoped>
.page-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 16px;
}
.page-header h2 {
  margin: 0;
  color: #303133;
}
.doc-toolbar {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
  margin-bottom: 12px;
}
.doc-cell-muted {
  color: #c0c4cc;
}
.doc-type-line {
  font-size: 12px;
  color: #606266;
  line-height: 1.7;
  white-space: nowrap;
}
.doc-pager {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-top: 12px;
}
.doc-pager-summary {
  font-size: 12px;
  color: #909399;
}
.doc-suggest-card {
  margin-bottom: 12px;
}
.doc-suggest-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 2px;
  border-bottom: 1px solid #f0f2f5;
  font-size: 13px;
}
.doc-suggest-row:last-child {
  border-bottom: none;
}
.doc-suggest-title {
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.doc-suggest-arrow {
  color: #c0c4cc;
}
.doc-suggest-target {
  color: #409eff;
}

/* ===== 上传抽屉（自 App.vue 原样迁移） ===== */
.legal-doc-dropzone {
  border: 2px dashed #d4dbe5;
  border-radius: 8px;
  background: #fafbfc;
  padding: 28px 16px;
  text-align: center;
  transition: border-color .15s ease, background .15s ease, transform .15s ease;
}
.legal-doc-dropzone.is-dragover {
  border-color: #409eff;
  background: #ecf5ff;
  transform: scale(1.005);
}
.legal-doc-dropzone-icon {
  font-size: 36px;
  margin-bottom: 8px;
}
.legal-doc-dropzone-title {
  font-size: 15px;
  font-weight: 600;
  color: #303133;
  margin-bottom: 4px;
}
.legal-doc-dropzone-sub {
  font-size: 12px;
  color: #909399;
  max-width: 460px;
  margin: 0 auto;
  line-height: 1.6;
}
.legal-doc-dropzone-hint {
  font-size: 12px;
  color: #67c23a;
  margin-top: 8px;
}
.legal-doc-pending {
  margin-top: 4px;
  border-top: 1px dashed #ebeef5;
  padding-top: 8px;
}
.legal-doc-case-ok {
  color: #67c23a;
  font-weight: 600;
}
.legal-doc-case-miss {
  color: #e6a23c;
}
:deep(.legal-doc-row-warn) {
  background: #fdf6ec;
}

/* ===== 法院文书卡片（main 线收尾卡③b：自 83e8f20^ App.vue :3204-3357 两块原样移植，类名不改；
   不含 .court-group-header / .attachment-card——任务书 §4-改动3 移植规则） ===== */
.court-doc-cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 12px;
}
.court-doc-card {
  border-radius: 8px;
}
.court-doc-card :deep(.el-card__body) {
  padding: 14px;
  display: flex;
  flex-direction: column;
}
.court-doc-card-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
}
.court-doc-type {
  font-size: 20px;
}
.court-doc-name {
  font-size: 13px;
  font-weight: 600;
  color: #303133;
  margin-bottom: 6px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.court-doc-meta {
  font-size: 12px;
  color: #909399;
  margin-bottom: 3px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.court-doc-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}

/* 一案号一卡片（可展开） */
.court-case-card {
  margin-bottom: 12px;
  border-radius: 8px;
}
.court-case-card :deep(.el-card__body) {
  padding: 0;
}
.court-case-header {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 14px 16px;
  cursor: pointer;
  border-radius: 8px;
}
.court-case-header:hover {
  background: #f5f7fa;
}
.court-case-title {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 240px;
}
.court-case-arrow {
  display: inline-block;
  color: #c0c4cc;
  transition: transform .2s;
  font-size: 12px;
}
.court-case-arrow.expanded {
  transform: rotate(90deg);
  color: #409eff;
}
.court-case-number {
  font-weight: 600;
  color: #303133;
}
.court-case-last {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  overflow: hidden;
}
.court-case-last-label {
  font-size: 12px;
  color: #909399;
  flex-shrink: 0;
}
.court-case-last-name {
  font-size: 13px;
  color: #303133;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.court-case-actions {
  flex-shrink: 0;
}
.court-case-details {
  border-top: 1px solid #ebeef5;
  padding: 6px 16px;
  background: #fafbfc;
}
.court-case-doc-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 4px;
  border-bottom: 1px solid #f0f2f5;
}
.court-case-doc-row:last-child {
  border-bottom: none;
}
.court-case-doc-icon {
  font-size: 16px;
  flex-shrink: 0;
}
.court-case-doc-info {
  flex: 1;
  min-width: 0;
}
.court-case-doc-name {
  font-size: 13px;
  color: #303133;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.court-case-doc-meta {
  font-size: 12px;
  color: #909399;
  margin-top: 2px;
}
.court-case-doc-actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}

/* ===== 批量下载「签收」摘要（2026-12-01 v2 / B 卡） ===== */
.batch-receipt-summary {
  margin: -4px 0 12px;
  padding: 8px 12px;
  background: #f5f7fa;
  border: 1px solid #e4e7ed;
  border-radius: 4px;
  font-size: 12px;
  line-height: 1.8;
}
.batch-receipt-line {
  color: #606266;
  margin-bottom: 4px;
}
.batch-receipt-tag {
  margin-right: 6px;
  margin-bottom: 4px;
}
</style>
