/**
 * 案件工作区展示文案与标签口径（①b；零依赖纯函数、可单测）。
 *
 * 「一件事只允许一个出处」：程序阶段/案件类型/当事人阵营/结案方式等**面向用户的文案**
 * 唯一出口在本文件，CasesPage / CaseWorkspace / 各对话框只 import 使用，不各自另写映射。
 * 值集与后端对齐：
 *  - 程序阶段 = src/db/caseNumber.ts 的 CaseProgramStage（PRD §2.2，current_stage 列）；
 *  - 结案方式 = case:close 的 method（判决/调解/撤诉/终本/执结）；
 *  - 案件类型 = 旧 cases.case_type（§3.2 冻结，只读展示）。
 */

/* ==================== 程序阶段（CaseProgramStage） ==================== */

export const STAGE_LABELS: Record<string, string> = {
  pre_litigation: '诉前',
  first: '一审',
  preservation_review: '保全审查',
  preservation_exec: '保全执行',
  second: '二审',
  retrial: '再审',
  enforcement: '执行',
  enforcement_resume: '恢复执行',
  enforcement_objection: '执行异议',
  other: '其他',
};

/** 阶段下拉/标签用（顺序即展示顺序）；值集 = 后端 stageFromTypeCode 值域 */
export const STAGE_OPTIONS: { value: string; label: string }[] = Object.entries(STAGE_LABELS).map(
  ([value, label]) => ({ value, label }),
);

export function stageLabel(s: string | null | undefined): string {
  if (!s) return '—';
  return STAGE_LABELS[s] ?? s;
}

/* ==================== 旧案件类型（只读展示，§3.2 冻结） ==================== */

const CASE_TYPE_LABELS: Record<string, string> = {
  civil: '民事',
  criminal: '刑事',
  administrative: '行政',
  enforcement: '执行',
  bankruptcy: '破产',
  unknown: '未知',
};

export function caseTypeLabel(t: string | null | undefined): string {
  if (!t) return '—';
  return CASE_TYPE_LABELS[t] ?? t;
}

export function caseTypeTag(t: string | null | undefined): 'success' | 'danger' | 'warning' | 'info' | 'primary' {
  switch (t) {
    case 'civil':
      return 'primary';
    case 'criminal':
      return 'danger';
    case 'administrative':
    case 'bankruptcy':
      return 'warning';
    default:
      return 'info';
  }
}

/* ==================== 当事人阵营 / 第三人子标 ==================== */

export const SIDES = ['plaintiff', 'defendant', 'third_party'] as const;
export type Side = (typeof SIDES)[number];

export const SIDE_LABELS: Record<Side, string> = {
  plaintiff: '原告',
  defendant: '被告',
  third_party: '第三人',
};

/** 值集 = PRD §2.3（third_party_kind 列事实值域，后端不校验、UI 只提供合法选项） */
export const THIRD_PARTY_KINDS = [
  { value: 'with_independent_claim', label: '有独三' },
  { value: 'without_independent_claim', label: '无独三' },
];

export const THIRD_PARTY_KIND_LABELS: Record<string, string> = {
  with_independent_claim: '有独三',
  without_independent_claim: '无独三',
};

export function thirdPartyKindLabel(k: string | null | undefined): string {
  if (!k) return '第三人';
  return THIRD_PARTY_KIND_LABELS[k] ?? k;
}

/** 阵营徽标（原告一/被告二/无独三…）；side_index 缺省时只显阵营名 */
export function sideBadgeLabel(side: string, thirdKind?: string | null, index?: number | null): string {
  if (side === 'third_party') return thirdPartyKindLabel(thirdKind);
  const base = SIDE_LABELS[side as Side] ?? side;
  return index != null ? `${base}${CN_NUM[Math.min(Math.max(index, 1), 8)] ?? index}` : base;
}

const CN_NUM = ['', '一', '二', '三', '四', '五', '六', '七', '八'];

/* ==================== 证件 / 退出 / 授权范围 / 号码来源 ==================== */

export const EXIT_LABELS: Record<string, string> = {
  withdrawn: '已退出',
  dismissed: '被驳回',
};

export function exitLabel(s: string | null | undefined): string {
  return s ? EXIT_LABELS[s] ?? s : '';
}

export const AGENT_SCOPE_LABELS: Record<string, string> = {
  general: '一般授权',
  special: '特别授权',
};

export function agentScopeLabel(s: string | null | undefined): string {
  return s ? AGENT_SCOPE_LABELS[s] ?? s : '';
}

export function contactSourceLabel(s: string | null | undefined): string {
  if (!s) return '';
  return s === 'manual' ? '手动' : s;
}

/* ==================== 主体类型 / 结案方式 ==================== */

export const PARTY_KIND_LABELS: Record<string, string> = {
  person: '自然人',
  org: '法人',
};

export function partyKindLabel(k: string | null | undefined): string {
  return k ? PARTY_KIND_LABELS[k] ?? k : '';
}

export const CLOSE_METHODS = ['判决', '调解', '撤诉', '终本', '执结'];

/* ==================== 程序案号标记短标（屏 2/3 的「民初2841」） ==================== */

/** 案号标记文字：type_code+seq_no（缺要素时退回全串）；primary=实心 */
export function numberTagLabel(n: {
  case_number: string;
  type_code?: string | null;
  seq_no?: string | null;
}): string {
  const tc = n.type_code && n.type_code !== 'other' ? n.type_code : '';
  if (tc && n.seq_no) return `${tc}${n.seq_no}`;
  return n.case_number;
}

/* ==================== 列表/时间线通用 ==================== */

/** 东八区展示串裁剪：'2026-09-17 09:41:00' → '2026-09-17 09:41'（后端已归一时区，此处纯裁剪） */
export function fmtMin(s: string | null | undefined): string {
  return (s || '').slice(0, 16).replace('T', ' ');
}

/** 当事人概要 label 为空的占位口径（后端 name ?? '' 防御空串 → UI 统一显「—」） */
export function partySummaryText(label: string | null | undefined): string {
  const t = (label || '').trim();
  return t || '—';
}

/** 时间线对象类型筛选（M2 三源 + D14-4 court_phone；通话/录音/彩信 = M3 不上轴） */
export const TIMELINE_KIND_LABELS: Record<string, string> = {
  '': '全部',
  document: '📄 文书',
  hearing: '🕐 开庭',
  sms: '💬 短信',
  // D14-5：法院电话发现事件（D14-4 后端上轴；键序=筛选按钮展示序）
  court_phone: '📞 法院电话',
};

export const TIMELINE_KIND_ICONS: Record<string, string> = {
  document: '📄',
  hearing: '🕐',
  sms: '💬',
  // D14-5：与上方 label 同一键集（新增 kind 必须两表同步，否则筛选按钮出现空图标）
  court_phone: '📞',
};

/* ==================== 法院级别（court.level，手工维护值集） ==================== */

/**
 * 仅用于展示参考；**不得**拿它做 courtFilterId 筛选下拉或法院编辑表单的锁定值集
 * （court.level 无固定枚举，值域 = 主数据实际取值 distinct）。
 */
export const COURT_LEVELS = ['最高', '高级', '中级', '基层'];

/* ==================== 通信 tab（屏 3；行形状 = caseDomain.getCaseComms 投影） ==================== */

export function commDirectionLabel(d: unknown): string {
  const s = String(d ?? '');
  if (s === 'incoming') return '呼入';
  if (s === 'outgoing') return '呼出';
  return s || '—';
}

/** 话单秒数 → 中文时长（'—' 为无话单） */
export function fmtDurationSec(sec: unknown): string {
  const n = Number(sec);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 60) return `${n}秒`;
  const m = Math.floor(n / 60);
  const r = n % 60;
  return r ? `${m}分${r}秒` : `${m}分`;
}

/** 毫秒时间戳 → 'YYYY-MM-DD HH:mm'（录音 call_start_ms 为本地时钟，直接格式化） */
export function epochMsToText(ms: unknown): string {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '—';
  const d = new Date(n);
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 录音可播口径（与主进程 callAudioService.isPlayable 逐条件等价：status∈finalized/ready
 * && keep_decision !== 0 && master_path 非空；渲染层无法 import 主进程模块=结构性手抄，
 * appmedia 协议 404 门禁以 isPlayable 为单一出处）。
 */
export function recordingPlayable(r: Record<string, unknown>): boolean {
  const st = String(r.status ?? '');
  return !!r.master_path && (st === 'finalized' || st === 'ready') && r.keep_decision !== 0;
}

/* ==================== ⑩cB：通信 tab「通话」行归属徽标（via_recording 呈现派生） ==================== */

/** 派生行（⑩cA 读时投影：录音归案 ⇒ 通话传导）的中性轻标记文案；勿强绑当事人 */
export const VIA_RECORDING_LABEL = '经录音';

/** 派生行（⑩c-1 读时投影：号码级法院绑定 ⇒ 法院窗）的中性轻标记前缀；陈述来源勿强绑当事人 */
export const VIA_COURT_LABEL = '经法院';

/** 「经法院（法院名）」短标（法院名缺失时退回裸「经法院」，不出空括号） */
export function viaCourtLabel(courtName: string): string {
  return courtName ? `${VIA_COURT_LABEL}（${courtName}）` : VIA_COURT_LABEL;
}

/**
 * 行是否法院窗派生（短信/彩信段内联徽标的唯一判定出口，⑩c-1B 收口 C-1/Tom T-1）。
 * **布尔陷阱钉死**：必须 `=== true`——组件惯用的 `str(r,k)`（=String(r[k]??''）会把显式
 * `via_court:false` 串化成真值串 `'false'`，而后端已有显式 false 先例（⑩cB
 * via_recording，caseDomain.ts），届时所有未派生行全员错显法院徽标。
 * 禁 str() 串化判 truthy、禁 ==='true'（后端回的是真布尔）。
 */
export function commRowViaCourt(r: Record<string, unknown>): boolean {
  return r.via_court === true;
}

export interface CommCallBadge {
  text: string;
  type: 'success' | 'info' | 'primary';
}

/**
 * 「通话」行尾归属列徽标序列（唯一出处，组件只转发）。
 * **分支顺序硬约束（⑩cB 先例 + ⑩c-1 追加）：绑号(party_name 有值走原形态) →
 * via_recording → via_court → party_name 空态兜底（必须最后，不得插队）**——
 *  - via_recording=true 且归属为空 → 只出中性「经录音」，**不得**进入「未绑定」类
 *    待认领兜底：派生行按 ⑩c 规格 3 取案件任一当事人作归属，案件暂无人名行时才为
 *    null（caseDomain.ts caseParty 兜底），此时展示成「未绑定」会误导用户去认领；
 *  - via_recording=true 且归属有值 → 保留原 success 当事人徽标（位置/形态不挪动），
 *    其后追加「经录音」轻徽标（标记只陈述来源，不替代归属）；
 *  - via_court=true（⑩c-1 法院独占行，契约上 party_name=null、courtName 由后端投影）
 *    → 只出中性「经法院（法院名）」primary 轻徽标，**不得**落「未绑定」/空徽标
 *    （法院行误导认领与 ⑩cB 经录音同理）；防御：若同带归属值，当事人徽标在前、
 *    法院轻徽标追加（与 via_recording 分支同构，标记只陈述来源不替代归属）；
 *  - 非派生（号码径，含后端显式 false / 双派生标记皆无）→ 原形态逐字保留：单枚
 *    success 当事人徽标（party 空时即旧的虚空徽标，本卡不改该旧口径）。
 * 后端契约「同一号同时在绑号窗与法院窗=绑号优先不标 via_court」在 caseDomain 侧保证，
 * 本函数不重复该判定（一件事一个出处）。
 */
export function commCallBadges(r: Record<string, unknown>): CommCallBadge[] {
  const party = String(r.party_name ?? '').trim();
  if (r.via_recording) {
    return party
      ? [
          { text: party, type: 'success' },
          { text: VIA_RECORDING_LABEL, type: 'info' },
        ]
      : [{ text: VIA_RECORDING_LABEL, type: 'info' }];
  }
  if (r.via_court) {
    const court = viaCourtLabel(String(r.courtName ?? '').trim());
    return party
      ? [
          { text: party, type: 'success' },
          { text: court, type: 'primary' },
        ]
      : [{ text: court, type: 'primary' }];
  }
  return [{ text: party, type: 'success' }];
}

/** 转写动作按钮文案（done → 组件直接展开文本、无按钮；'__running__' 表示禁用态） */
export function asrActionLabel(s: unknown): string {
  switch (String(s ?? '')) {
    case 'queued':
    case 'running':
      return '转写中…';
    case 'done':
      return '转写';
    case 'failed':
      return '重试转写';
    default:
      return '转写';
  }
}
