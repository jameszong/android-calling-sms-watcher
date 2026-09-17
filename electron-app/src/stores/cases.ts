/**
 * 案件页状态（Pinia）
 *
 * 所有数据经 IPC 从主进程服务层取，渲染层不直连数据库、不联网。
 */
import { defineStore } from 'pinia';
import { ref, computed } from 'vue';
import type {
  CaseRow,
  TimelineEvent,
  DocumentGroup,
  ArchiveRuleRow,
  BuildArchiveResult,
  ArchiveTemplate,
} from '../db/types';
import type { ChecklistItem } from '../classifier/checklist';

type Template = ArchiveTemplate;

export const useCasesStore = defineStore('cases', () => {
  // ---- 列表 ----
  const rows = ref<CaseRow[]>([]);
  const total = ref(0);
  const keyword = ref('');
  const statusFilter = ref<'' | 'active' | 'closed'>('');
  const listLoading = ref(false);

  // ---- 详情（抽屉）----
  const current = ref<CaseRow | null>(null);
  const timeline = ref<TimelineEvent[]>([]);
  const groups = ref<DocumentGroup[]>([]);
  const detailLoading = ref(false);
  const drawerVisible = ref(false);

  // ---- 学习规则 ----
  const rules = ref<ArchiveRuleRow[]>([]);

  // ---- 归档清单缓存（template -> items）----
  const checklistCache = ref<Partial<Record<Template, ChecklistItem[]>>>({});

  const activeCount = computed(() => rows.value.filter((r) => r.status === 'active').length);

  function api(): any {
    return (window as any).electronAPI;
  }

  async function loadList(): Promise<void> {
    listLoading.value = true;
    try {
      const res = await api().caseList({
        keyword: keyword.value || undefined,
        status: statusFilter.value || undefined,
        limit: 300,
      });
      rows.value = res.rows;
      total.value = res.total;
    } finally {
      listLoading.value = false;
    }
  }

  async function openCase(caseNumber: string): Promise<void> {
    drawerVisible.value = true;
    detailLoading.value = true;
    try {
      const [c, tl, gr] = await Promise.all([
        api().caseGetByNumber(caseNumber),
        api().caseTimeline(caseNumber),
        api().docGroupsByCase(caseNumber),
      ]);
      current.value = c;
      timeline.value = tl;
      groups.value = gr;
    } finally {
      detailLoading.value = false;
    }
  }

  function closeCase(): void {
    drawerVisible.value = false;
    current.value = null;
    timeline.value = [];
    groups.value = [];
  }

  async function saveCase(patch: Partial<CaseRow>): Promise<boolean> {
    if (!current.value) return false;
    await api().caseUpdate(current.value.id, patch);
    await openCase(current.value.case_number);
    await loadList();
    return true;
  }

  async function setStatus(status: 'active' | 'closed'): Promise<void> {
    if (!current.value) return;
    if (status === 'closed') await api().caseClose(current.value.id);
    else await api().caseReopen(current.value.id);
    await openCase(current.value.case_number);
    await loadList();
  }

  /** 人工改判归档项：主进程会同时学习出规则 */
  async function reclassify(docId: number, itemCode: string): Promise<void> {
    await api().docReclassify(docId, itemCode);
    if (current.value) {
      groups.value = await api().docGroupsByCase(current.value.case_number);
      rules.value = await api().docRulesList();
    }
  }

  async function loadChecklist(template: Template): Promise<ChecklistItem[]> {
    const cached = checklistCache.value[template];
    if (cached) return cached;
    const list = (await api().archiveChecklist(template)) as ChecklistItem[];
    checklistCache.value[template] = list;
    return list;
  }

  async function buildArchive(template: Template): Promise<BuildArchiveResult> {
    if (!current.value) {
      return { ok: false, outDir: '', files: [], missingRequired: [], warnings: [], pages: 0, error: '未选择案件' };
    }
    return api().archiveBuild({ caseNumber: current.value.case_number, template }) as Promise<BuildArchiveResult>;
  }

  async function loadRules(): Promise<void> {
    rules.value = await api().docRulesList();
  }

  /**
   * T11b：删除学习规则的唯一出口（CasesPage 不再直调 IPC）。
   * 删除成功后本 store 内 reload 规则列表（旧组件直调路径漏了刷新）。
   * 返回主进程结果（含 recomputedDocs）供调用方组织提示文案。
   */
  async function deleteRule(
    id: number,
  ): Promise<{ deleted?: boolean; recomputedDocs?: number }> {
    const res = await api().docRulesDelete(id);
    await loadRules();
    return res;
  }

  /** 手动触发一次全量哈希+分类回填 */
  async function classifyAll(): Promise<{ hashed: number; classified: number }> {
    const res = await api().docClassifyAll();
    if (current.value) groups.value = await api().docGroupsByCase(current.value.case_number);
    return res;
  }

  return {
    rows, total, keyword, statusFilter, listLoading,
    current, timeline, groups, detailLoading, drawerVisible,
    rules, activeCount,
    loadList, openCase, closeCase, saveCase, setStatus,
    reclassify, loadChecklist, buildArchive,
    loadRules, deleteRule, classifyAll,
  };
});
