/**
 * EC20 通话 UI 文案与视图投影**唯一出处**（P1-S3b，2026-11-24）。
 *
 * 单一出处纪律（CLAUDE.md §4）：组件只转发本模块产出，零本地文案；
 * 判定类逻辑（phase→标签、phase→按钮门禁、拨号预检、时长投影）全部表驱动
 * 纯函数、可单测。
 *
 * 形状唯一事实源＝src/ec20/callTypes.ts 的 `Ec20CallStateView`（经 types.d.ts
 * 全局别名转发）；本文件**不 import ../ec20/***（渲染层禁引 node:crypto 链）——
 * 与 ec20Display.ts 同一先例，视图形状用一个最小本地接口钉住。
 *
 * 红线：
 *  - 不自动接听（横幅/按钮只发用户意图，主进程控制器裁决）；
 *  - 终态如实：missed=未接、rejected=已拒接、busy=对方忙、no_answer=无应答、
 *    failed=失败、ended=已结束——绝不把未接通说成「已结束」；
 *  - recording 只在真落库后才「录音中」，audio failed 如实「音频失败」，
 *    绝不伪造「录音中」或「双向音频」；
 *  - 来电横幅不自称「系统通知可直接接听」——首期只有应用内横幅；
 *  - 音频端点无显式选择 UI（设置键 ec20_host_mic/speaker 未入保存白名单，
 *    属 U2 范围）——如实标「自动选择（唯一非默认非 EC20 端点）」，
 *    绝不编造设备列表。
 */

/* ============================== 形状（最小本地接口） ============================== */

/**
 * Ec20CallStateView 的最小消费面（与 types.d.ts 全局别名形状一致；
 * 本地接口钉住消费字段，防渲染层反向依赖 src/ec20/*）。
 */
export interface Ec20CallStateViewLike {
  phase: 'idle' | 'incoming' | 'dialing' | 'answering' | 'active';
  callId: number | null;
  callStatus:
    | 'ringing'
    | 'active'
    | 'ended'
    | 'missed'
    | 'rejected'
    | 'failed'
    | 'busy'
    | 'no_answer'
    | null;
  direction: '呼入' | '呼出' | null;
  number: string | null;
  startedAtMs: number | null;
  audio: 'off' | 'starting' | 'running' | 'failed';
  recording: boolean;
  lastError: string | null;
  /**
   * S3b 终态投影（后端 callTypes.Ec20CallStateView 的可选消费面）：
   * 通话结束后跨 idle 保留，直到下一次拨号/接听/新来电；标签直接用
   * ec20CallStatusLabel(terminalStatus)（如 busy→「对方忙」、missed→「未接」）。
   * 可选是为了让既有最小对象字面量（store 兜底/横幅兜底）不必手填——缺失
   * 一律按「无终态」处理，绝不臆造结果。
   */
  terminalStatus?: 'ended' | 'missed' | 'rejected' | 'failed' | 'busy' | 'no_answer' | null;
  /**
   * 终态来源机器码（闭集与后端 callTypes.Ec20CallTerminalReason 同步；
   * 渲染层不据此拼用户文案——用户文案只走 terminalStatus + ec20CallStatusLabel）。
   */
  terminalReason?:
    | 'remote-busy'
    | 'remote-no-answer'
    | 'remote-no-carrier'
    | 'user-rejected'
    | 'user-hangup'
    | 'command-failed'
    | 'audio-failed'
    | 'local-error'
    | 'shutdown'
    | null;
  /** 终态结束时刻（epoch ms）；无终态为 null */
  endMs?: number | null;
  /**
   * 终态通话号码（后端 callTypes.Ec20CallStateView 的可选消费面，与 terminalStatus
   * 同一生命周期）：结束瞬间取 calls 行号码，跨 idle 保留，下一次通话起点清空。
   * 供渲染层拼「上一条通话『号码』未接」；缺失/「未知」一律按无号码处理。
   */
  terminalNumber?: string | null;
}

/* ============================== ① 阶段/终态标签 ============================== */

const PHASE_LABELS: Readonly<Record<Ec20CallStateViewLike['phase'], string>> = {
  idle: '无通话',
  incoming: '来电',
  dialing: '呼叫中',
  answering: '接听中',
  active: '通话中',
};

/** 通话进程内阶段 → 中文标签（闭集，唯一出处）。 */
export function ec20CallPhaseLabel(phase: Ec20CallStateViewLike['phase']): string {
  return PHASE_LABELS[phase] ?? '未知';
}

/**
 * call_status → 中文标签（与 callStatusDisplay.STATUS_VIEWS 同一口径，
 * 一致性由 test/rendererUtil.callStatusDisplay.test.ts §4 钉死）：
 * ended=已接通（ended 只在真接过才落库，绝不把未接通说成已接通）、
 * failed=未接通——同一 DB 串在话单页与面板终态条绝不出现两套文案。
 */
const CALL_STATUS_LABELS: Readonly<Record<NonNullable<Ec20CallStateViewLike['callStatus']>, string>> = {
  ringing: '呼叫中',
  active: '通话中',
  ended: '已接通',
  missed: '未接',
  rejected: '已拒接',
  failed: '未接通',
  busy: '对方忙',
  no_answer: '无应答',
};

/**
 * calls.call_status（DB 终态）→ 中文标签（闭集，唯一出处）。
 * null/未知 → 空串（调用方决定显不显）；绝不把 missed 说成 ended。
 */
export function ec20CallStatusLabel(status: Ec20CallStateViewLike['callStatus']): string {
  if (status === null || status === undefined) return '';
  return CALL_STATUS_LABELS[status] ?? '';
}

/* ============================== ② 按钮门禁闭集 ============================== */

export interface Ec20CallButtonGate {
  enabled: boolean;
  /** 禁用原因（enabled=true 时为空串）。 */
  reason: string;
}

export interface Ec20CallButtonsView {
  dial: Ec20CallButtonGate;
  answer: Ec20CallButtonGate;
  reject: Ec20CallButtonGate;
  hangup: Ec20CallButtonGate;
}

const PHASE_ACTION_MATRIX: Readonly<
  Record<Ec20CallStateViewLike['phase'], Record<keyof Ec20CallButtonsView, Ec20CallButtonGate>>
> = {
  idle: {
    dial: { enabled: true, reason: '' },
    answer: { enabled: false, reason: '当前没有来电' },
    reject: { enabled: false, reason: '当前没有来电' },
    hangup: { enabled: false, reason: '当前没有通话' },
  },
  incoming: {
    dial: { enabled: false, reason: '来电振铃中，不能拨号' },
    answer: { enabled: true, reason: '' },
    reject: { enabled: true, reason: '' },
    hangup: { enabled: false, reason: '来电尚未接通，用「拒接」结束' },
  },
  dialing: {
    dial: { enabled: false, reason: '拨号进行中' },
    answer: { enabled: false, reason: '呼出中不能接听' },
    reject: { enabled: false, reason: '呼出中用「挂断」取消' },
    hangup: { enabled: true, reason: '' },
  },
  answering: {
    dial: { enabled: false, reason: '接听进行中' },
    answer: { enabled: false, reason: '接听进行中' },
    reject: { enabled: false, reason: '接听进行中用「挂断」取消' },
    hangup: { enabled: true, reason: '' },
  },
  active: {
    dial: { enabled: false, reason: '通话中不能拨号' },
    answer: { enabled: false, reason: '通话已接通' },
    reject: { enabled: false, reason: '通话已接通，用「挂断」结束' },
    hangup: { enabled: true, reason: '' },
  },
};

/**
 * phase → 四键可点性（闭集，唯一出处）：
 *  - idle 只可拨号；incoming 只可接听/拒接；dialing/answering/active 只可挂断；
 *  - 禁用键必有非空原因（绝不静默不可点）；
 *  - 可选 moduleGate（ec20OpenPanelGate 投影，P2 修复）：模块未就绪时收紧
 *    dial（phase 允许但模块没 ready → 禁用并给模块真实原因）；moduleGate
 *    只收紧不放松——phase 已禁的键仍保留 phase 原因。
 */
export function ec20CallButtons(
  state: Ec20CallStateViewLike,
  moduleGate?: Ec20CallButtonGate,
): Ec20CallButtonsView {
  const row = PHASE_ACTION_MATRIX[state.phase] ?? PHASE_ACTION_MATRIX.idle;
  const dial = { ...row.dial };
  if (moduleGate && dial.enabled && !moduleGate.enabled) {
    dial.enabled = false;
    dial.reason = moduleGate.reason || '模块未就绪';
  }
  return {
    dial,
    answer: { ...row.answer },
    reject: { ...row.reject },
    hangup: { ...row.hangup },
  };
}

/* ============================== ③ 拨号预检 ============================== */

/**
 * 渲染层提示级拨号预检（权威校验仍在主进程 callState.validateDialNumber；
 * 两套规则同口径——白名单 + 紧急号，防 AT 注入面进入输入框）。
 * 返回 null = 通过；非 null = 可直接展示的用户可读原因。
 */
export function ec20CallDialValidationMessage(raw: unknown): string | null {
  if (typeof raw !== 'string') return '拨号号码必须是字符串';
  const value = raw;
  if (!value) return '拨号号码不能为空';
  if (value.length > 32) return '拨号号码过长（最多 32 个字符）';
  if (/\s/.test(value)) return '拨号号码不得包含空白/换行';
  if (/[\u0000-\u001f\u007f]/.test(value)) return '拨号号码不得包含控制字符';
  if (!/^[+0-9*#]+$/.test(value)) {
    return '拨号号码只允许数字、开头的 +、*、#（不得包含字母、分号、引号、空白）';
  }
  if (!/\d/.test(value)) return '拨号号码必须包含数字';
  if (value.startsWith('+')) {
    if (value.indexOf('+', 1) !== -1) return '拨号号码最多只能有一个 +，且必须在开头';
    if (!/^\+\d+$/.test(value)) return '+ 开头的号码只能包含数字（不得混用 * / #）';
  } else if (value.includes('+')) {
    return '+ 只能出现在号码开头';
  }

  const digits = value.replace(/[^\d]/g, '');
  const stripped = !value.startsWith('+') && digits.startsWith('00') ? digits.slice(2) : digits;

  const EMERGENCY: ReadonlySet<string> = new Set([
    '110',
    '112',
    '119',
    '120',
    '122',
    '911',
    '999',
    '000',
    '86110',
    '86112',
    '86119',
    '86120',
    '86122',
    '1911',
    '44999',
    '61000',
  ]);
  if (EMERGENCY.has(digits) || EMERGENCY.has(stripped) || EMERGENCY.has(value.replace(/[^\d]/g, ''))) {
    return '紧急号码禁止用于拨号（请使用手机拨打）';
  }
  if (/^0+$/.test(digits)) return '无效的拨号号码（全零）';
  if (!value.startsWith('+') && digits.startsWith('00') && stripped.length < 5) {
    return '00 国际前缀后的号码长度不合理';
  }
  return null;
}

/* ============================== ④ 音频/录音诚实标签 ============================== */

const AUDIO_LABELS: Readonly<Record<Ec20CallStateViewLike['audio'], string>> = {
  off: '未启用',
  starting: '启动中',
  running: '双向音频',
  failed: '音频失败',
};

/** 音频会话态 → 中文标签（闭集；failed 如实「音频失败」）。 */
export function ec20CallAudioLabel(audio: Ec20CallStateViewLike['audio']): string {
  return AUDIO_LABELS[audio] ?? '未知';
}

/**
 * 录音态 → 中文标签：只有 recording=true（call_recordings 行已落库）才是
 * 「录音中」；其余一律「未录音」，绝不伪造。
 */
export function ec20CallRecordingLabel(recording: boolean): string {
  return recording ? '录音中' : '未录音';
}

/* ============================== ⑤ 时长投影 ============================== */

/**
 * startedAtMs→「M:SS」（<1h）或「H:MM:SS」（≥1h）滚动表盘。
 * null/未来/负值归 0:00（不猜）。
 */
export function ec20CallDurationText(
  startedAtMs: number | null | undefined,
  nowMs: number,
): string {
  const raw =
    typeof startedAtMs === 'number' && Number.isFinite(startedAtMs) && Number.isFinite(nowMs)
      ? Math.floor((nowMs - startedAtMs) / 1000)
      : 0;
  const total = Math.max(0, raw);
  const h = Math.floor(total / 3600);
  const m = Math.floor(total / 60) % 60;
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

/* ============================== ⑥ 来电横幅投影 ============================== */

export interface Ec20CallBannerView {
  /** phase=incoming 才可见。 */
  visible: boolean;
  /** 横幅标题（含号码或「未知号码」）。 */
  title: string;
  /** 附注（可选）。 */
  hint?: string;
  canAnswer: boolean;
  canReject: boolean;
}

/**
 * 应用内来电横幅投影（唯一出处）：
 *  - phase=incoming 且 direction=呼入 才可见；
 *  - 号码缺失如实「未知号码」，绝不编造；
 *  - 不自称「系统通知可直接接听」——首期只有应用内横幅。
 */
export function ec20CallBannerView(state: Ec20CallStateViewLike): Ec20CallBannerView {
  // 文档承诺的方向守卫必须真实生效：只有「来电」才出横幅，绝不能给呼出
  // 或方向未知（null）的状态拼一个「来电 XXX」标题。
  const visible = state.phase === 'incoming' && state.direction === '呼入';
  const number = (state.number ?? '').trim() || '未知号码';
  return {
    visible,
    title: visible ? `来电 ${number}` : '',
    hint: visible ? '点击面板接听或拒接' : undefined,
    canAnswer: visible,
    canReject: visible,
  };
}

/* ============================== ⑥b 终态结果投影 ============================== */

export interface Ec20CallTerminalResultView {
  /** 终态 DB 码（ended/missed/rejected/failed/busy/no_answer）。 */
  status: NonNullable<Ec20CallStateViewLike['callStatus']>;
  /** 终态中文标签（与 ec20CallStatusLabel 同口径，裸状态词如「未接」）。 */
  label: string;
  /**
   * 终态号码（投影解析后的消费面）：state.terminalNumber 非空且非「未知」→ 原样透出；
   * 否则如实「未知号码」。绝不编造、绝不省略号码槽位。
   */
  number: string;
  /**
   * 结果条整句文案（如「上一条通话「139…」未接」）——必须自带「通话」二字：
   * 裸「上一条：未接」曾被用户误认作上一条短信（dock 同栏有短信区），
   * 故整句文案唯一出处在投影层，组件不得再自拼前缀。
   */
  text: string;
  /** 结束时刻（epoch ms）；缺失为 null（不猜时刻）。 */
  endMs: number | null;
}

/**
 * 通话终态结果投影（唯一出处）：
 *  - 只在 phase=idle 且 terminalStatus 为真实终态时返回视图——
 *    进行态（incoming/dialing/answering/active）一律 null，绝不把上一条
 *    终态残留当成当前通话结果；
 *  - 缺失/未知终态返回 null（不臆造）；
 *  - 标签只走 ec20CallStatusLabel：missed=「未接」绝不说成「已结束」。
 */
export function ec20CallTerminalResultView(
  state: Ec20CallStateViewLike,
): Ec20CallTerminalResultView | null {
  if (state.phase !== 'idle') return null;
  const status = state.terminalStatus;
  if (status == null) return null;
  const label = ec20CallStatusLabel(status);
  if (!label) return null;
  // 终态号码投影（唯一出处）：state.terminalNumber 非空且非后端「未知」占位
  // → 原样透出；否则如实「未知号码」（绝不编造、绝不省略号码槽位）。
  const rawNumber = (state.terminalNumber ?? '').trim();
  const number = rawNumber && rawNumber !== '未知' ? rawNumber : '未知号码';
  return {
    status,
    label,
    number,
    text: `上一条通话「${number}」${label}`,
    endMs: typeof state.endMs === 'number' && Number.isFinite(state.endMs) ? state.endMs : null,
  };
}

/* ============================== ⑦ 音频端点说明 ============================== */

/**
 * idle 端点说明（唯一出处；A2 卡 2026-11-25 更新）：自动口径为
 * hostAudioSelection「物理默认优先、EC20 自身 UAC 与虚拟设备永不候选」，
 * 且面板音频区已有手动选择与试麦/试听——不再谎称「后续版本提供」。
 * 绝不编造具体设备名/列表。
 */
export function ec20CallAudioEndpointNote(): string {
  return (
    '宿主麦克风/扬声器默认自动选择（非 EC20、非虚拟的物理设备，系统默认优先）；' +
    '没有可用端点时会如实提示。可在面板音频区查看推荐端点、手动指定或恢复自动，' +
    '并试麦/试听。'
  );
}

/* ============================== lastError 透出 ============================== */

/** lastError → 用户可读串（null → 空串；原样透出，不加工）。 */
export function ec20CallLastErrorText(state: Pick<Ec20CallStateViewLike, 'lastError'>): string {
  return (state.lastError ?? '').trim();
}
