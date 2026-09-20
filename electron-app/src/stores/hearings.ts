/**
 * 开庭日程单一读写面（切片②b 建立 · 收尾卡 §2-C 扩域）
 *
 * **本文件之后，全仓 court_hearings 全局面的 IPC（查询 / 增删改 / PDF 提取开庭要素）
 * 只允许出现在本文件**。旧通道（getCourtHearings 等，types.d.ts 已标 @deprecated）只在这里薄转发；
 * 日历页（components/CourtCalendarPage.vue）与工作台读卡都消费本 store 的同一行集
 * （「即将开庭」是 rows 的派生，不再单独查 getUpcomingHearings——两查询两个时刻，
 * 历史上就出现过徽标与列表对不上）。
 *
 * 收尾卡扩域（原 App.vue 开庭域逻辑 :363-380 / :532-793 对等迁入，零行为漂移）：
 *  ① 传票附件缓存（loadHearingSubpoenas 经 documents store 读面，§2-E）；
 *  ② 新建/编辑对话框态与提交（校验/结果以结构化返回值上抛，toast 在 UI 层——store 零 ElMessage）；
 *  ③ 传票 AI 提取管线（串行锁+队列语义逐字保持，结果映射 AiExtractOutcome 返回，
 *     文案唯一出口 rendererUtil/hearingExtractDisplay）；
 *  ④ 零 IO 纯函数导出（normalizeHearingTime / hasAllHearingFields / docFileName /
 *     formatHearingTime），表驱动测试。
 *
 * 留痕：case 域的 `caseHearings`（case:hearings 时间线投影，①b 契约）不属全局面，
 * 仍由 stores/cases.ts 承载；本 store 只管 court_hearings 表的日历读写。
 *
 * 行形状取自通道唯一出处（CourtHearing 是 types.d.ts 模块局部接口，不进全局别名）：
 * HearingRow / HearingInput 都是 `typeof window.electronAPI.xxx` 的派生别名，不手抄字段。
 */
import { defineStore } from 'pinia';
import { reactive, ref } from 'vue';
import { cstDateTimeString, upcomingHearings } from '../components/workbenchDisplay';
import type { AiExtractOutcome } from '../rendererUtil/hearingExtractDisplay';
import { useDocumentsStore } from './documents';

type HearingRow = Awaited<ReturnType<typeof window.electronAPI.getCourtHearings>>[number];
type HearingInput = Parameters<typeof window.electronAPI.addCourtHearing>[0];
type ExtractResult = Awaited<ReturnType<typeof window.electronAPI.extractHearingFromPdf>>;
type ExtractData = NonNullable<ExtractResult['data']>;

/** 与 stores/cases.ts 同一结果归一形状（组件按 ok/error 组织提示） */
export interface HearingOpResult {
  ok: boolean;
  error?: string;
  id?: number;
}

/** 对话框表单态形状（字段集 = CourtHearingInput 消费面，初值逐字原 App hearingForm） */
export interface HearingFormState {
  court_name: string;
  case_number: string;
  hearing_time: string;
  hearing_location: string;
  notes: string;
  source_type: string;
  source_sms_id: number | null;
  source_pdf_path: string;
}

/**
 * submitHearing 的结构化结果（§2-C：校验文案归 store 返回值，UI 层只 toast 分发）。
 */
export type SubmitHearingOutcome =
  | { step: 'invalid'; message: string }
  | { step: 'update-failed'; error: string }
  | { step: 'updated' }
  | { step: 'add-failed'; error: string }
  | { step: 'added'; push: { success: boolean; message?: string } };

/**
 * ⚠ 局部窄接口 `WecomPushBridge`（收尾卡 §1.4）：`pushCourtHearingToWecom` 是
 * ⑤ parity 取证保留的 UNBOUND 冻结桥（preload :152），types.d.ts 无成员声明且
 * 本卡禁补（§2-N）；单点受控转型（同 IosBridge 先例），消费面只读 success/message。
 */
interface WecomPushBridge {
  // 形参用 unknown：types.d.ts 未声明该桥（§2-N 禁补），实际 IPC 仅序列化转发；
  // 消费面是 CourtHearingInput 等无索引签名对象，Record 形参会强加索引签名要求（TS2345）。
  pushCourtHearingToWecom(hearingData: unknown): Promise<{ success?: boolean; message?: string } | undefined>;
}

// ==================== 零 IO 纯函数（§2-C④，表驱动测试） ====================

/** 日历列表用可读时间串；非法值走 catch 原样返回（locale 输出环境相关，不钉） */
export function formatHearingTime(t: string | null | undefined): string {
  if (!t) return '-'
  try {
    const d = new Date(t)
    return d.toLocaleString('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', weekday: 'short' })
  } catch { return t }
}

/** Normalize hearing_time to YYYY-MM-DD HH:mm:ss for date-picker and DB */
export function normalizeHearingTime(ht: string | null | undefined): string {
  if (!ht) return '';
  let t = ht.replace('T', ' ');
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(t)) t += ':00';
  return t;
}

/** Checks if all required fields for a hearing are present */
export function hasAllHearingFields(data: {
  court_name?: string | null;
  case_number?: string | null;
  hearing_time?: string | null;
}): boolean {
  return !!(data.court_name && data.case_number && data.hearing_time);
}

/** 路径尾段文件名（正/反斜杠均可） */
export function docFileName(fp: string | null | undefined): string {
  if (!fp) return '';
  return String(fp).split(/[\\/]/).pop() ?? '';
}

/** 一次拉全量的上限（旧日历页同款 200；本机工具量级下即「全量」） */
const HEARING_FETCH_LIMIT = 200;

/** 传票缓存每案号取回上限（原 App loadHearingSubpoenas 的 20，逐字） */
const SUBPOENA_PER_CASE_LIMIT = 20;

const emptyHearingForm = (): HearingFormState => ({
  court_name: '',
  case_number: '',
  hearing_time: '',
  hearing_location: '',
  notes: '',
  source_type: 'manual',
  source_sms_id: null,
  source_pdf_path: '',
});

export const useHearingsStore = defineStore('hearings', () => {
  /** hearing_time 升序全量行（服务端 ORDER BY hearing_time ASC） */
  const rows = ref<HearingRow[]>([]);
  const loading = ref(false);
  const lastError = ref<string | null>(null);
  /** 首次成功加载前为 false：组件据此分流「加载中」与「确实没有开庭」 */
  const loaded = ref(false);

  function api(): typeof window.electronAPI | null {
    return typeof window !== 'undefined' && window.electronAPI ? window.electronAPI : null;
  }
  function wecomBridge(): WecomPushBridge | null {
    if (typeof window === 'undefined' || !window.electronAPI) return null;
    return window.electronAPI as unknown as WecomPushBridge;
  }

  /** 重读日历全量（工作台可见时 / 任何写操作后调用；无轮询） */
  async function refresh(): Promise<void> {
    const el = api();
    if (!el) {
      lastError.value = '渲染层未注入 electronAPI';
      return;
    }
    loading.value = true;
    try {
      const list = await el.getCourtHearings(HEARING_FETCH_LIMIT, 0);
      rows.value = Array.isArray(list) ? list : [];
      lastError.value = null;
    } catch (err) {
      lastError.value = String((err as Error)?.message ?? err);
    } finally {
      loading.value = false;
      loaded.value = true;
    }
  }

  /**
   * 即将开庭（含现在这一刻起）：由同一行集派生，nowMs 用外部时钟（NTP）字符串口径。
   * 语义与已废弃的 getUpcomingHearings 通道一致（升序 >= now，截前 limit）。
   */
  function upcoming(limit = 6, nowMs: number = Date.now()): HearingRow[] {
    return upcomingHearings(rows.value, limit, cstDateTimeString(nowMs));
  }

  // ==================== 写操作（薄转发 + 成功后自动重读，组件拿 {ok,error}） ====================

  async function addHearing(data: HearingInput): Promise<HearingOpResult> {
    const el = api();
    if (!el) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const id = await el.addCourtHearing(data);
      await refresh();
      return { ok: true, id };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  async function updateHearing(id: number, data: HearingInput): Promise<HearingOpResult> {
    const el = api();
    if (!el) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = await el.updateCourtHearing(id, data);
      if (!res?.success) return { ok: false, error: '更新失败' };
      await refresh();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  async function deleteHearing(id: number): Promise<HearingOpResult> {
    const el = api();
    if (!el) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = await el.deleteCourtHearing(id);
      if (!res?.success) return { ok: false, error: '删除失败' };
      await refresh();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /**
   * PDF → 开庭四要素提取（AI 通道；凭证全部来自主进程 settings）。
   * 放进来只为满足「hearing 相关 IPC 单一出处」——data 为通道声明的 CourtHearingInput
   * 派生形状，调用方直接摊进表单。
   */
  async function extractHearingFromPdf(
    filePath: string,
  ): Promise<{ ok: boolean; error?: string; data?: ExtractData }> {
    const el = api();
    if (!el) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = await el.extractHearingFromPdf(filePath);
      if (res?.success === false) return { ok: false, error: res.error || '提取失败' };
      return { ok: true, data: res.data };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  // ==================== 传票附件缓存（原 App :545-568 语义逐字） ====================

  /** case_number → 传票文书行（文书读经 documents store 唯一出处，§2-E） */
  const hearingSubpoenas = reactive<Record<string, DecoratedDocRow[]>>({});

  /**
   * 传票附件缓存重读。触发点集合不变（§3-4）：日历页 rows 身份串 watch（无
   * immediate）+ 文书两回调（App 编排）。②b 收口修复（Tom P1-1）口径保持：
   * 此处一处承接全部刷新点，不逐点手工配对。
   */
  async function loadHearingSubpoenas(): Promise<void> {
    try {
      const documentsStore = useDocumentsStore();
      const caseNumbers = [...new Set(rows.value.map((h) => h.case_number).filter((cn): cn is string => !!cn))];
      await Promise.all(
        caseNumbers.map(async (cn) => {
          const docs = await documentsStore.subpoenaDocsByCaseNumber(cn, SUBPOENA_PER_CASE_LIMIT);
          hearingSubpoenas[cn] = docs || [];
        }),
      );
    } catch (e) {
      console.error(e);
    }
  }

  /** 某开庭行挂附的传票文书（缓存缺失/无案号 → 空数组，逐字原 App hearingSubpoenaDocs） */
  function hearingSubpoenaDocs(h: { case_number?: string | null } | null | undefined): DecoratedDocRow[] {
    return (h && h.case_number && hearingSubpoenas[h.case_number]) || [];
  }

  // ==================== 新建/编辑对话框态（原 App :365-380 / :597-614 / :724-737） ====================

  const showHearingDialog = ref(false);
  const editingHearingId = ref<number | null>(null);
  const hearingForm = reactive<HearingFormState>(emptyHearingForm());

  function resetHearingForm(): void {
    editingHearingId.value = null;
    Object.assign(hearingForm, emptyHearingForm());
  }

  function openAddDialog(): void {
    resetHearingForm();
    showHearingDialog.value = true;
  }

  function openEditDialog(h: HearingRow): void {
    editingHearingId.value = h.id;
    Object.assign(hearingForm, {
      court_name: h.court_name,
      case_number: h.case_number,
      hearing_time: h.hearing_time,
      hearing_location: h.hearing_location || '',
      notes: h.notes || '',
      source_type: h.source_type || 'manual',
      source_sms_id: h.source_sms_id || null,
      source_pdf_path: h.source_pdf_path || '',
    });
    showHearingDialog.value = true;
  }

  /** 对话框「选择 PDF」：openPdfPicker 薄转发并写入表单（逐字原 pickSubpoenaPdf） */
  async function pickPdf(): Promise<void> {
    const filePath = await choosePdfPath();
    if (filePath) hearingForm.source_pdf_path = filePath;
  }

  /** 「从 PDF 导入」用：只取路径不碰表单（逐字原 openPdfImport 的 openPdfPicker 段） */
  async function choosePdfPath(): Promise<string | null> {
    try {
      const el = api();
      return el ? await el.openPdfPicker() : null;
    } catch (e) {
      console.error(e);
      return null;
    }
  }

  /**
   * 对话框提交（原 App :739-769 逐字语义）：校验/写库/推送结果结构化上抛，
   * toast 由 UI 层按 step 分发；成功路径关对话框+重置表单（原 :767-768 语义）。
   */
  async function submitHearing(): Promise<SubmitHearingOutcome> {
    if (!hearingForm.court_name || !hearingForm.case_number || !hearingForm.hearing_time) {
      return { step: 'invalid', message: '请填写法院名称、案号和开庭时间' };
    }
    // 切片②b：写操作走本 store（成功即自动 refresh，日历/工作台共用同一行集）
    if (editingHearingId.value) {
      const r = await updateHearing(editingHearingId.value, { ...hearingForm });
      if (!r.ok) return { step: 'update-failed', error: r.error || '更新失败' };
      showHearingDialog.value = false;
      resetHearingForm();
      return { step: 'updated' };
    }
    const r = await addHearing({ ...hearingForm });
    if (!r.ok) return { step: 'add-failed', error: r.error || '添加失败' };
    // 推送到企业微信智能表格（原 :754-760 字段集逐字；先取表单值，成功收尾再清空）
    const push = await pushSingleHearing({
      court_name: hearingForm.court_name,
      case_number: hearingForm.case_number,
      hearing_time: hearingForm.hearing_time,
      hearing_location: hearingForm.hearing_location,
      notes: hearingForm.notes,
    });
    showHearingDialog.value = false;
    resetHearingForm();
    return { step: 'added', push };
  }

  // ==================== AI 提取管线（原 App :629-722，锁+队列语义逐字） ====================

  // Concurrency lock: process PDFs one-at-a-time to prevent
  // API rate limits and DB write conflicts from multiple subpoena files
  const aiProcessingLock = ref(false);
  const aiPendingQueue = ref<Array<{ pdfPath: string; resolve: (o: AiExtractOutcome) => void }>>([]);
  const aiExtracting = ref(false);

  /** 单份传票推送（UNBOUND 窄桥；异常归一 {success:false,message}，逐字原 pushSingleHearing） */
  async function pushSingleHearing(
    hearingData: unknown,
  ): Promise<{ success: boolean; message?: string }> {
    try {
      const el = wecomBridge();
      const res = el ? await el.pushCourtHearingToWecom(hearingData) : undefined;
      return { success: !!res?.success, message: res?.message };
    } catch (e) {
      return { success: false, message: (e as Error)?.message };
    }
  }

  /**
   * Shared function: run AI extraction on a PDF.
   * If all fields extracted → auto-save directly (no dialog).
   * If fields missing → open dialog for manual completion.
   * 零 ElMessage：结果以 AiExtractOutcome 上抛，文案唯一出口 hearingExtractDisplay。
   */
  async function aiExtractAndFill(pdfPath: string): Promise<AiExtractOutcome> {
    // If already processing another PDF, enqueue this one
    if (aiProcessingLock.value) {
      return new Promise<AiExtractOutcome>((resolve) => {
        aiPendingQueue.value.push({ pdfPath, resolve });
      });
    }

    aiProcessingLock.value = true;
    aiExtracting.value = true;

    try {
      // 切片②b：extract/add 走本 store 单读面（add 成功即自动 refresh，不再手动 loadHearings）
      const result = await extractHearingFromPdf(pdfPath);

      if (result.ok && result.data) {
        const data = result.data;
        data.hearing_time = normalizeHearingTime(data.hearing_time);

        if (hasAllHearingFields(data)) {
          // All fields present → auto-save, skip dialog
          const saved = await addHearing({
            court_name: data.court_name,
            case_number: data.case_number,
            hearing_time: data.hearing_time,
            hearing_location: data.hearing_location || '',
            notes: '',
            source_type: 'pdf_ai',
            source_sms_id: null,
            source_pdf_path: pdfPath,
          });
          if (!saved.ok) {
            return { step: 'auto-save-failed', error: saved.error || '未知错误' };
          }
          // 推送到企业微信智能表格
          const pushRes = await pushSingleHearing(data);
          return {
            step: 'auto-saved',
            courtName: data.court_name,
            hearingTime: data.hearing_time,
            push: pushRes,
          };
        }
        // Missing fields → open dialog for manual completion
        resetHearingForm();
        hearingForm.source_pdf_path = pdfPath;
        hearingForm.source_type = 'pdf_ai';
        hearingForm.court_name = data.court_name || '';
        hearingForm.case_number = data.case_number || '';
        hearingForm.hearing_time = data.hearing_time;
        hearingForm.hearing_location = data.hearing_location || '';
        showHearingDialog.value = true;
        return { step: 'needs-manual' };
      }
      // API extraction failed → open empty dialog
      resetHearingForm();
      hearingForm.source_pdf_path = pdfPath;
      hearingForm.source_type = 'pdf_ai';
      showHearingDialog.value = true;
      return { step: 'extract-failed', error: result.error || '' };
    } catch (e) {
      return { step: 'extract-error', error: (e as Error)?.message || '未知错误' };
    } finally {
      aiExtracting.value = false;
      aiProcessingLock.value = false;

      // Process next queued PDF
      if (aiPendingQueue.value.length > 0) {
        const next = aiPendingQueue.value.shift();
        if (next) aiExtractAndFill(next.pdfPath).then(next.resolve);
      }
    }
  }

  return {
    rows,
    loading,
    loaded,
    lastError,
    refresh,
    upcoming,
    addHearing,
    updateHearing,
    deleteHearing,
    extractHearingFromPdf,
    // 传票缓存
    hearingSubpoenas,
    loadHearingSubpoenas,
    hearingSubpoenaDocs,
    // 对话框态
    showHearingDialog,
    editingHearingId,
    hearingForm,
    resetHearingForm,
    openAddDialog,
    openEditDialog,
    submitHearing,
    pickPdf,
    choosePdfPath,
    // AI 管线
    aiExtracting,
    aiExtractAndFill,
    pushSingleHearing,
  };
});
