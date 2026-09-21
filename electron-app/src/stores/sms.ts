/**
 * 短信页状态（Pinia · 切片④b）
 *
 * 读面（④a K 裁决：组聚合无新契约等价物，六桥保留薄转发地位，本 store 是唯一渲染层触点）：
 *  - 组列表：getSmsGroups / getSmsGroupsCount（组分页 20，pin 优先排序在 SQL）；
 *  - 当前会话：getSmsByNumber(number, 500)；
 *  - 搜索：searchSms(kw, 500)；pin 族 pinSmsNumber / unpinSmsNumber（**pin 后整表重拉**）；
 *  - 角标：getCourtDocCountsBySms(smsIds)（键=短信行 id，preload 桥→documents:smsCounts）；
 *  - 本案文书 dialog：getCourtDocumentsBySms(smsId)。
 * 身份卡：caseNumberIdentity 批量（组刷新时按当前页号码 + 会话号取；**按 row.rawNumbers
 * 回查、渲染层零归一**，④a D-3）。归案写路径（NumberBindDialog 唯一触点，无全局状态副作用，
 * 不走 stores/cases——那族的吞值/串状态语义见 ④b 任务书 §5.2）：
 * caseListV2（搜索）/ caseEnsureByNumber（建档，③b D-5 口径由 dialog 呈现）/
 * caseWorkspace（当事人列表）/ partyContactAdd（不传 label，M 裁决）/ partyContactRevoke
 * （**partyId 用绑定行 boundPartyId，D-2**；回值转发 changed——④a 记账 1 的解法）。
 * ⑩c-1 归法院写路径（同区触点）：caseCourtNumberBind/Unbind（{ok,changed} 信封，
 * 成功即重取该号身份卡——courtBindings 回显与徽标第四态同源刷新）。
 *
 * 事件（T15a）：sms-arrived（载荷无 number ⇒ 组列表+当前会话整表重取，F 裁决定语）/
 * court-docs-arrived（角标+组刷新）/ sync-completed（组+会话）。App 的「短信到达」
 * 事件流 UI（addEvent）经 attach opts 回调承接。
 */
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';

/** 组分页（与通话/彩信页同页数口径） */
export const SMS_GROUP_PAGE_SIZE = 20;
/** 单会话取数上限（App 旧语义原样） */
export const SMS_THREAD_LIMIT = 500;
/** 搜索取数上限（App 旧语义原样） */
export const SMS_SEARCH_LIMIT = 500;
/** caseNumberIdentity 单批上限（后端 numbers 上限内分批） */
const IDENTITY_BATCH_LIMIT = 500;

export interface OpResult {
  ok: boolean;
  error?: string;
}

/** getSmsGroups 行形状（database.js 聚合列；legacy 桥声明为 any[]，此处钉消费面） */
export interface SmsGroupRow {
  number: string;
  count: number;
  last_time: string | null;
  last_content: string | null;
  last_direction: string | null;
  device_id?: number | null;
  pinned_at: string | null;
}

/** 归案 dialog 的当事人候选（caseWorkspace.parties 三组拍平） */
export interface PartyOption {
  partyId: number;
  name: string;
  side: string;
}

type CaseEnsureResult = Awaited<ReturnType<typeof window.electronAPI.caseEnsureByNumber>>;
type CaseListV2Result = Awaited<ReturnType<typeof window.electronAPI.caseListV2>>;

const isErr = (x: unknown): x is { error: string } =>
  !!x && typeof x === 'object' && typeof (x as { error?: unknown }).error === 'string';

type SmsArrivedData = Parameters<Parameters<typeof window.electronAPI.onSmsArrived>[0]>[0];
type CourtDocsArrivedData = Parameters<Parameters<typeof window.electronAPI.onCourtDocsArrived>[0]>[0];

export interface SmsEventOptions {
  onSmsArrived?: (data: SmsArrivedData) => void;
}

export const useSmsStore = defineStore('sms', () => {
  const el = () => (typeof window !== 'undefined' && window.electronAPI ? window.electronAPI : null);

  // ==================== 组列表 ====================
  const groups = ref<SmsGroupRow[]>([]);
  const groupsTotal = ref(0);
  const groupPage = ref(1);
  const groupsLoading = ref(false);
  const error = ref<string | null>(null);

  // ==================== 当前会话 ====================
  const currentNumber = ref<string | null>(null);
  const messages = ref<CommSmsRow[]>([]);
  const messagesLoading = ref(false);
  /** 气泡「本案文书」角标：键 = 短信行 id（getCourtDocCountsBySms 口径） */
  const courtDocCounts = ref<Record<number, number>>({});

  // ==================== 搜索 ====================
  const searching = ref(false);
  const searchResults = ref<CommSmsRow[]>([]);

  // ==================== 身份卡 ====================
  const identities = ref<NumberIdentityRow[]>([]);

  const identityCount = computed(() => identities.value.length);

  let groupsSeq = 0;
  async function loadGroups(): Promise<void> {
    const api = el();
    if (!api) {
      error.value = '渲染层未注入 electronAPI';
      return;
    }
    const seq = ++groupsSeq;
    groupsLoading.value = true;
    try {
      const offset = (Math.max(1, groupPage.value) - 1) * SMS_GROUP_PAGE_SIZE;
      const [rowsRes, countRes] = await Promise.all([
        api.getSmsGroups(SMS_GROUP_PAGE_SIZE, offset),
        api.getSmsGroupsCount(),
      ]);
      if (seq !== groupsSeq) return;
      error.value = null;
      groups.value = (rowsRes || []) as SmsGroupRow[];
      groupsTotal.value = typeof countRes === 'number' ? countRes : 0;
      // 身份卡批量跟随组刷新（当前会话号并入）
      const numbers = [...groups.value.map((g) => g.number)];
      if (currentNumber.value) numbers.push(currentNumber.value);
      void refreshIdentity(numbers);
    } catch (err) {
      if (seq !== groupsSeq) return;
      error.value = String((err as Error)?.message ?? err);
    } finally {
      if (seq === groupsSeq) groupsLoading.value = false;
    }
  }

  let threadSeq = 0;
  async function loadMessages(number: string): Promise<void> {
    const api = el();
    if (!api) return;
    const seq = ++threadSeq;
    messagesLoading.value = true;
    try {
      const rowsRes = await api.getSmsByNumber(number, SMS_THREAD_LIMIT);
      if (seq !== threadSeq) return;
      messages.value = (rowsRes || []) as CommSmsRow[];
      courtDocCounts.value = {};
      const ids = messages.value.map((s) => s.id).filter(Boolean);
      if (ids.length > 0) {
        const countsRes = await api.getCourtDocCountsBySms(ids);
        if (seq !== threadSeq) return;
        courtDocCounts.value = countsRes || {};
      }
    } catch (err) {
      if (seq !== threadSeq) return;
      error.value = String((err as Error)?.message ?? err);
    } finally {
      if (seq === threadSeq) messagesLoading.value = false;
    }
  }

  function selectGroup(number: string): Promise<void> {
    currentNumber.value = number;
    return loadMessages(number);
  }

  function setGroupPage(p: number): void {
    groupPage.value = Math.max(1, p);
    void loadGroups();
  }

  /** pin 切换后**整表重拉**（pin 优先排序变了，只改行内标记会错位；任务书 §5.1） */
  async function togglePin(group: SmsGroupRow): Promise<OpResult> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = group.pinned_at
        ? await api.unpinSmsNumber(group.number)
        : await api.pinSmsNumber(group.number);
      if (!res?.success) return { ok: false, error: '置顶操作未生效' };
      await loadGroups();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  // ==================== 搜索 ====================

  async function search(keyword: string): Promise<void> {
    const api = el();
    const kw = keyword.trim();
    if (!api) return;
    if (!kw) {
      // 空词=退回列表态并整表重拉（App 旧 doSmsSearch 空词分支同行为）
      exitSearch();
      return;
    }
    searching.value = true;
    try {
      searchResults.value = ((await api.searchSms(kw, SMS_SEARCH_LIMIT)) || []) as CommSmsRow[];
    } catch (err) {
      error.value = String((err as Error)?.message ?? err);
    }
  }

  function exitSearch(reloadGroups = true): void {
    searching.value = false;
    searchResults.value = [];
    if (reloadGroups) void loadGroups();
  }

  /** 搜索结果点击：退出搜索并打开该号码会话 */
  function openSearchResult(number: string): void {
    searching.value = false;
    searchResults.value = [];
    void selectGroup(number);
  }

  // ==================== 身份卡读取 ====================

  /**
   * 身份卡批量读取——**合并语义**（④b 收口 T-1，Tom P1-2：旧实现用查询子集整体覆写
   * 全数组，bind/revoke 单号后其余号码徽标全翻「未绑定」且无自愈）。三态规则
   * （匹配仅用 rawNumbers 回显 / number 相等两形纯串比较，语义同 identityDisplay.findIdentityRow
   * 谓词，渲染层零归一）：
   *  - 命中：结果行与本次输入集有交 ⇒ 按 row.number 整体替换该归一号的现有行组
   *    （一号码多主体＝多行，整组替换）；
   *  - 确认缺席：输入 i 无任何命中行回显 ⇒ 删除现有行集中匹配 i 的条目
   *    （查询已确认该号未绑定/非服务号，留旧行即假徽标）；
   *  - 未查询：其余现有行原样保留。
   * 查询失败/异常：整体保持旧值（徽标宁旧勿假零），错误不落页面 error 以免打断会话操作。
   */
  async function refreshIdentity(numbers: readonly string[]): Promise<void> {
    const api = el();
    if (!api) return;
    const uniq = [...new Set(numbers.filter((n) => typeof n === 'string' && n !== ''))];
    if (uniq.length === 0) {
      identities.value = [];
      return;
    }
    const fetched: NumberIdentityRow[] = [];
    try {
      for (let i = 0; i < uniq.length; i += IDENTITY_BATCH_LIMIT) {
        const res = await api.caseNumberIdentity({ numbers: uniq.slice(i, i + IDENTITY_BATCH_LIMIT) });
        if (isErr(res)) return;
        fetched.push(...res.rows);
      }
    } catch {
      return; /* 失败保旧值 */
    }
    const inputSet = new Set(uniq);
    const rowHits = (r: NumberIdentityRow): boolean =>
      r.rawNumbers.some((n) => inputSet.has(n)) || inputSet.has(r.number);
    const hitsByNumber = new Map<string, NumberIdentityRow[]>();
    for (const r of fetched) {
      if (!rowHits(r)) continue; // 防御：非本次输入的行不采信（不扩写数组）
      const g = hitsByNumber.get(r.number);
      if (g) g.push(r);
      else hitsByNumber.set(r.number, [r]);
    }
    const out: NumberIdentityRow[] = [];
    const flushed = new Set<string>();
    for (const old of identities.value) {
      const group = hitsByNumber.get(old.number);
      if (group) {
        if (!flushed.has(old.number)) {
          flushed.add(old.number);
          out.push(...group);
        }
        continue; // 命中：旧行组整组替换
      }
      if (rowHits(old)) continue; // 确认缺席：删除匹配本次输入的条目
      out.push(old); // 未查询：保留
    }
    for (const [num, group] of hitsByNumber) {
      if (!flushed.has(num)) out.push(...group); // 老数组没有该归一号 ⇒ 新行组并入
    }
    identities.value = out;
  }

  // ==================== ⑩c-1 号码级法院绑定（NumberBindDialog「归法院」区唯一触点，无状态） ====================

  /**
   * 绑定到法院（case:courtNumberBind，入参 number=对话框所持原始串，归一唯一出处在后端）。
   * 成功信封 {ok,changed}；changed=false=该号已绑该法院（幂等，UI 提示「已绑定」）；
   * 失败信封 {ok:false,error} **无 changed 键**（校验四分支未达写层）——按 ok 窄化。
   * 写成功必重取该号身份卡（courtBindings 回显与徽标第四态同步刷新，同 bindNumberToParty 纪律）。
   */
  async function bindNumberToCourt(input: {
    courtId: number;
    rawNumber: string;
  }): Promise<{ ok: true; changed: boolean } | { ok: false; error: string }> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = await api.caseCourtNumberBind({ courtId: input.courtId, number: input.rawNumber });
      if (!res.ok) return { ok: false, error: res.error };
      await refreshIdentity([input.rawNumber]);
      return { ok: true, changed: res.changed === true };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /**
   * 解除法院绑定（case:courtNumberUnbind，按归一键解——'+86…' 与裸号解同一行）。
   * changed=false=已无该绑定（幂等）；成功同样重取身份卡刷新回显。
   */
  async function unbindNumberFromCourt(input: {
    courtId: number;
    rawNumber: string;
  }): Promise<{ ok: true; changed: boolean } | { ok: false; error: string }> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = await api.caseCourtNumberUnbind({ courtId: input.courtId, number: input.rawNumber });
      if (!res.ok) return { ok: false, error: res.error };
      await refreshIdentity([input.rawNumber]);
      return { ok: true, changed: res.changed === true };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  // ==================== 本案文书 dialog ====================

  async function loadCourtDocsForSms(
    smsId: number,
  ): Promise<{ ok: true; rows: any[] } | { ok: false; error: string }> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      return { ok: true, rows: (await api.getCourtDocumentsBySms(smsId)) || [] };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  // ==================== 归案写路径（NumberBindDialog 唯一触点，全部无状态） ====================

  /** 案号候选搜索（caseListV2 原样转发；搜索失败≠建档失败，口径由 dialog 按 ③b D-5 呈现） */
  async function searchCaseOptions(keyword: string): Promise<CaseListV2Result> {
    const api = el();
    if (!api) return { error: '渲染层未注入 electronAPI' };
    try {
      return await api.caseListV2({ keyword: keyword.trim(), limit: 50 });
    } catch (err) {
      return { error: String((err as Error)?.message ?? err) };
    }
  }

  /** 按案号确保案件存在（旧桥 CaseRow | {error} 原样转发） */
  async function ensureCaseByNumber(caseNumber: string): Promise<CaseEnsureResult> {
    const api = el();
    if (!api) return { error: '渲染层未注入 electronAPI' };
    try {
      return await api.caseEnsureByNumber(caseNumber);
    } catch (err) {
      return { error: String((err as Error)?.message ?? err) };
    }
  }

  /** 案件当事人候选（caseWorkspace.parties 三组拍平；空列表回 {ok:true, parties:[]}） */
  async function partiesOfCase(
    caseId: number,
  ): Promise<{ ok: true; parties: PartyOption[] } | { ok: false; error: string }> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = await api.caseWorkspace({ caseId });
      if (isErr(res)) return { ok: false, error: res.error };
      const groups3 = res.parties;
      const parties: PartyOption[] = [];
      for (const side of ['plaintiff', 'defendant', 'third_party'] as const) {
        for (const m of groups3[side] || []) {
          parties.push({ partyId: m.party.id, name: m.party.name, side });
        }
      }
      return { ok: true, parties };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /**
   * 绑定：partyContactAdd({partyId, rawNumber:会话号, label:null})（M 裁决不传 label）。
   * existed=true = 已绑定（dialog 提示「已绑定」）；防御性重取该号身份卡。
   */
  async function bindNumberToParty(input: {
    partyId: number;
    rawNumber: string;
  }): Promise<{ ok: true; contactId: number; existed: boolean } | { ok: false; error: string }> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = await api.partyContactAdd({ partyId: input.partyId, rawNumber: input.rawNumber, label: null });
      if (isErr(res)) return { ok: false, error: res.error };
      await refreshIdentity([input.rawNumber]);
      return { ok: true, contactId: res.contactId, existed: res.existed === true };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /**
   * 解绑：**partyId 必须传绑定行 boundPartyId**（终态 partyId 在合并留行场景 UPDATE 零命中，④a D-2）。
   * changed 转发给 UI 区分「真撤/没撤」（④a 记账 1）；changed:0 后仍防御性重取身份卡。
   */
  async function revokeBinding(input: {
    boundPartyId: number;
    contactId: number;
    rawNumber: string;
  }): Promise<{ ok: true; changed: number } | { ok: false; error: string }> {
    const api = el();
    if (!api) return { ok: false, error: '渲染层未注入 electronAPI' };
    try {
      const res = await api.partyContactRevoke({ partyId: input.boundPartyId, contactId: input.contactId });
      if (isErr(res)) return { ok: false, error: res.error };
      await refreshIdentity([input.rawNumber]);
      return { ok: true, changed: res.changed };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  // ==================== 统一刷新入口（App/页面 onMounted 与事件共用） ====================

  let refreshInflight: Promise<void> | null = null;
  function refresh(): Promise<void> {
    if (refreshInflight) return refreshInflight;
    refreshInflight = Promise.all([
      loadGroups(),
      currentNumber.value ? loadMessages(currentNumber.value) : Promise.resolve(),
    ])
      .then(() => undefined)
      .finally(() => {
        refreshInflight = null;
      });
    return refreshInflight;
  }

  // ==================== 事件订阅（T15a） ====================

  const eventUnsubscribers: (() => void)[] = [];

  function attach(opts?: SmsEventOptions): void {
    detach();
    const api = el();
    if (!api) return;
    const reg = (off: (() => void) | undefined | void) => {
      if (typeof off === 'function') eventUnsubscribers.push(off);
    };
    if (typeof api.onSmsArrived === 'function') {
      reg(
        api.onSmsArrived((data) => {
          // 载荷裁剪为 {serial,isNew}，不带 number ⇒ 整表重取（F 裁决定语，旧行为一致）
          void refresh();
          opts?.onSmsArrived?.(data);
        }),
      );
    }
    if (typeof api.onCourtDocsArrived === 'function') {
      reg(
        api.onCourtDocsArrived(() => {
          // 角标（当前会话）+ 组列表（旧 App 行为）；载荷带 smsId，但计数以整表重取为准
          if (currentNumber.value) void loadMessages(currentNumber.value);
          void loadGroups();
        }),
      );
    }
    if (typeof api.onSyncCompleted === 'function') {
      reg(api.onSyncCompleted(() => void refresh()));
    }
  }

  function detach(): void {
    for (const off of eventUnsubscribers.splice(0)) {
      try {
        off();
      } catch {
        /* 反订阅异常可忽略（与 documents store 同口径） */
      }
    }
  }

  return {
    // 组列表
    groups,
    groupsTotal,
    groupPage,
    groupsLoading,
    error,
    groupPageSize: SMS_GROUP_PAGE_SIZE,
    loadGroups,
    setGroupPage,
    selectGroup,
    togglePin,
    // 会话
    currentNumber,
    messages,
    messagesLoading,
    courtDocCounts,
    loadMessages,
    // 搜索
    searching,
    searchResults,
    search,
    exitSearch,
    openSearchResult,
    // 身份卡
    identities,
    identityCount,
    refreshIdentity,
    // 本案文书
    loadCourtDocsForSms,
    // 归案写路径
    searchCaseOptions,
    ensureCaseByNumber,
    partiesOfCase,
    bindNumberToParty,
    revokeBinding,
    bindNumberToCourt,
    unbindNumberFromCourt,
    // 刷新与事件
    refresh,
    attach,
    detach,
  };
});

export type { SmsArrivedData, CourtDocsArrivedData };
