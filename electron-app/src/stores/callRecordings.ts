/**
 * 通话录音页状态（Pinia）
 *
 * 数据全部经 callAudio:* IPC 从主进程取，渲染层不直连数据库、不联网、不碰 adb。
 * 后端契约：docs/开发任务书-通话录音.md §2.5 / §3 / §4。
 *
 * 两条来自实测的正确性约束（见 docs/通话录音实测记录-2026-09-11.md §6）：
 *  1. 只有 playable=true（即 status 已 finalized/ready 且 WAV 头已回填）的记录
 *     才允许渲染 <audio controls>，否则播放器会"静默失败"，用户以为没录到。
 *  2. captured_sec 必然 ≤ 话单时长（VOICE_DOWNLINK 静音期不出包），
 *     两者差值不是 bug，但需要作为完整性信号暴露给人工。
 */
import { defineStore } from 'pinia';
import { ref, reactive, computed } from 'vue';
import { useDevicesStore } from './devices';
// P1/P2 设备自适应：档案类型走权威出处（零 IO 纯函数层，渲染层可直接 import；
// 不在本文件复述形状——types.d.ts 的镜像由 deviceProfile.test.ts 的漂移钉看着）
import type { AudioSource, DeviceRecordingProfile } from '../callAudio/deviceProfile';
import type { StaticProbeResult, DryRunProbeResult, CallProbeResult } from '../callAudio/deviceProbe';
import { coverageDisplay, type CoverageDisplay, type CoverageTone } from '../callAudio/coverageDisplay';
import { billGapWarns, billGapSentence } from '../callAudio/wavUtil';
// D7-6 在采侧（盲区/续录/重启结局）的规则与文案唯一出处（零依赖纯函数，本层只转发）
import {
  captureLiveDisplay,
  captureRestartText,
  parseIntegrity,  // D13-6: 与 spliceDisplay 统一单源，消除 store 内重复实现
  RESTART_MAX_ATTEMPTS,
  type CaptureLiveDisplay,
} from '../callAudio/spliceDisplay';
import type { MirrorState } from '../callAudio/mirrorService';
// L-C：MIUI 导入回显/扫描摘要的形状（type-only，编译期擦除，不把主进程代码带进渲染层）
import type { MiuiImportStateView, MiuiScanSummary } from '../callAudio/miuiImportService';
// L-C：开关读回失败提示的用户文案唯一出处（store 只转发，不写文案。
// M2 转写解禁后「导入件 skipped 特例标签」文案族已随 display 退役，ASR 列按真实状态呈现）
import { miuiEnabledDefaultNote } from '../rendererUtil/deviceCompatDisplay';

/** 后端未就绪时的空态（与 mirrorService 的 MIRROR_OFF 同形状；type-only 导入不进运行时） */
const MIRROR_OFF_STATE: MirrorState = {
  status: 'off',
  serial: null,
  deviceName: null,
  pid: null,
  startedAt: null,
  error: null,
  instances: 0,
  watchdogSec: 6 * 3600,
  endedReason: null,
};
import type {
  CallRecordingRow,
  CallRecordingListRow,
  CallRecordingStats,
  CallRecordingListOptions,
  CallRecordingIntegrity,
  AsrStatus,
  CallAudioSettingsView,
  StorageStats,
} from '../db/types';

// appmedia 协议化（2026-09-22）：旧 file:// 拼接（rendererUtil/fileUrl 的 toAudioUrl re-export）
// 已零消费者删净——媒体 URL 唯一出处 = rendererUtil/mediaUrl（只传整数 id，URL 不携带路径）。

/**
 * 渲染层视图类型。权威声明在 src/types.d.ts 的 ElectronAPI 里，
 * 但那份 .d.ts 中这些 interface 是模块局部的、无法 import，故此处按同构形状复述。
 * 字段含义以 types.d.ts 与 src/callAudio/callAudioService.ts 为准。
 */
export interface CallAudioActiveInfo {
  serial: string;
  recordingId: number;
  startedAt: number;
  preArmed: boolean;
  source: string;
  outPath: string;
  conflictSuspect: boolean;
  /** D7-6：本通话已定格的采集段数（0＝从未断连的正常单路） */
  sealedSegments: number;
  /** D7-6：本通话已发起的自动重启次数 */
  restartAttempts: number;
  /** D7-6：当前是否处于变盲区（设备失联/采集器死，等重连决定重启） */
  blind: boolean;
  /** D7-6（F-5）：本通重启额度已尽且不会再重试（后端 getState 纯派生原样透传；
   *  上限是后端常量，渲染层不复写数字、也不就地推导） */
  giveUp: boolean;
}

export interface CallAudioState {
  /** ⑩-0A R6：派生聚合（任一 tracked 设备开 ⇒ true），仅作总览/空态回显；
   *  逐设备真值看 deviceEnabled，写入口在首页设备行（callAudioSetDeviceEnabled） */
  enabled: boolean;
  /** ⑩-0A：每设备录音开关回显，键 = canonicalId（值 = R1 生效读法：每设备键 ?? 旧全局键 ?? false）。
   *  首页设备行开关的唯一来源（⑩-0B：组件不另立第二状态源）。 */
  deviceEnabled?: Record<string, boolean>;
  /**
   * P1 设备自适应：每设备录音档案回显，键 = canonicalId（getState 投影，deviceEnabled 同维）。
   * 与 deviceEnabled 的有意差异：只含**已落库**档案——无键 = 未校准 = 采集走全局兜底
   * （判定纯函数 resolveCaptureConfig 两端共用，徽标口径不分叉）。形状对齐 types.d.ts。
   */
  deviceProfiles?: Record<string, DeviceRecordingProfile>;
  unavailable: string | null;
  devices: string[];
  active: CallAudioActiveInfo[];
  asrProcessingId: number | null;
  gating: { allowed: boolean; reason: string };
  settings: CallAudioSettingsView;
  root: string;
  /** 投影模式（单实例镜像）状态；type-only 导入，不会把主进程代码带进渲染层 */
  mirror: MirrorState;
}

export interface CallAudioTestResult {
  ok: boolean;
  bytes: number;
  durationSec: number;
  peak: number;
  meanAbs: number;
  silent: boolean;
  error: string | null;
  source: string;
}

export type CallRecordingEvent =
  | { type: 'boot'; enabled: boolean; unavailable: string | null; requeuedAsr: number; repairedOnBoot: number; purgedRawFiles: number }
  | { type: 'error'; error: string }
  | { type: 'capturing'; id: number; serial: string; startedAt: number; source: string; conflictSuspect: boolean }
  | { type: 'finalized'; id: number; serial: string; masterPath: string | null; capturedSec: number; truncated: boolean;
      /** D7-6：拼接件时随事件直达（仅 ≥2 段的拼接件携带；单段录音三键缺省＝既有形状） */
      splice?: boolean; segmentCount?: number; gapSec?: number }
  | { type: 'capture-failed'; id: number | null; serial: string; error: string }
  | { type: 'unavailable'; serial: string; error: string }
  /** L-B/L-A：能力门禁拦下直采（每 serial 每服务生命周期一次；reason 为后端原文，前端零改写） */
  | { type: 'unsupported'; serial: string; reason: string }
  /** D7-6：采集变盲首观测（服务侧只标记，等重连再决定重启/封存） */
  | { type: 'capture-blind'; id: number; serial: string; reason: 'device-lost' | 'collector-dead' }
  /** D7-6：一次自动重启的结局（segment=新一段段号；attemptsLeft=本通话剩余额度） */
  | { type: 'capture-restart'; id: number; serial: string; segment: number; ok: boolean; attemptsLeft: number }
  /** 投影模式状态变更（开/收/失败） */
  | { type: 'mirror'; status: 'off' | 'starting' | 'running' | 'error'; serial: string | null; error: string | null }
  /** phase 全集对齐主侧 summaryQueue.SummaryEvent（'skipped'＝未配 AI key 静默跳过，D-SUM 裁决 4） */
  | { type: 'summary-event'; id: number; phase: 'running' | 'done' | 'failed' | 'skipped' }
  | { type: 'asr-progress'; id: number; phase: 'start' | 'gating-skipped' | 'chunk-start' | 'chunk-done' | 'done' | 'failed' | 'retry-scheduled'; chunkIndex?: number; chunkCount?: number; error?: string };

/** 列表筛选条件（界面态）；'' 表示不限 */
interface Filters {
  deviceSerial: string;
  asrStatus: AsrStatus | '';
  /** '' 不限 | 'pending' 待确认 | 'kept' 已保存 | 'discarded' 已丢弃 */
  decision: '' | 'pending' | 'kept' | 'discarded';
  /** ⑩a §3：与统计条「待确认」同口径的后端参数（keep_decision IS NULL ∧ status ∈ finalized/ready），
   *  比 decision='pending'（仅判 keep_decision IS NULL）略严——showPending 走这里，二者不混用。 */
  pendingOnly: boolean;
  q: string;
  /** el-date-picker 的 [from, to]，'YYYY-MM-DD' */
  range: [string, string] | null;
  caseId: number | null;
}

/** callAudioTestCapture 的返回信封（T11c：store 薄转发归口，含 ok/error/result） */
export type TestCaptureEnvelope = Awaited<ReturnType<typeof window.electronAPI.callAudioTestCapture>>;

/**
 * 首页「最近 3 条」行类型：从 bridge 签名推导（与原 CallRecordingHomeCard
 * BridgeRow 同源；组件已随 ⑩-0B R6 删除，recent/loadRecent 待 M4 清理卡回收）。
 *
 * 任务 D 起 bridge 返回的是**列表投影行**（无 asr_text/asr_dialogue_json/summary_text，
 * 带 asr_brief 摘要），故这里自然推导出 `CallRecordingListRow`，不再手抄第二份形状。
 */
export type CallAudioListRow = Awaited<
  ReturnType<typeof window.electronAPI.callAudioList>
>['rows'][number];

/** N1：话单→录音关联的最小投影（通话记录页专用；形状单一出处在本 store） */
export interface CallRecordingLinkRow {
  id: number;
  call_id: number | null;
  status: CallRecordingRow['status'];
  keep_decision: number | null;
}

/**
 * L-C：某设备 MIUI 导入视图（store 持事实；lastScanAt/importedCount/lastError 的
 * 后端持久账在 state，本轮手动扫描账在 lastSummary/scanError，两套并存各说各话，
 * 组件合并呈现时不做二次判定）。
 */
export interface MiuiImportEntryView {
  /** 至少完成过一次 importState 回读 */
  loaded: boolean;
  /** 回读在途 */
  loading: boolean;
  /** 手动扫描在途（按设备防双击；后端另有同 serial 合流） */
  scanning: boolean;
  /** 后端持久状态视图（null=未读到） */
  state: MiuiImportStateView | null;
  /** importState 通道错误原文（成功回读后清除） */
  error: string | null;
  /** 本轮手动扫描完整摘要（ok:false 也可能带，如实回显） */
  lastSummary: MiuiScanSummary | null;
  /** 本轮手动扫描通道错误（后端已把 disabled/unreachable/dirMissing 归并成人话） */
  scanError: string | null;
}

const PAGE_SIZE = 50;

function api(): any {
  return (window as any).electronAPI;
}

export const useCallRecordingsStore = defineStore('callRecordings', () => {
  // ---- 列表 ----
  /** 列表行＝`CallRecordingListRow`（任务 D 投影：无 asr_text/asr_dialogue_json/summary_text） */
  const rows = ref<CallRecordingListRow[]>([]);
  const loading = ref(false);
  const filters = reactive<Filters>({
    deviceSerial: '',
    asrStatus: '',
    decision: '',
    pendingOnly: false,
    q: '',
    range: null,
    caseId: null,
  });
  const page = ref(1);
  const pageSize = ref(PAGE_SIZE);
  /** 后端无 total 计数，多取一条判断"还有下一页" */
  const hasMore = ref(false);
  const selectedIds = ref<number[]>([]);
  /**
   * T11c：首页「最近 3 条」（原 CallRecordingHomeCard 消费；组件已随 ⑩-0B R6 删除，
   * recent/loadRecent 待 M4 清理卡回收）。
   * 刻意独立于 rows（那是控制台页带筛选的分页列表，共用会互相污染），
   * 但 IPC 出口归本 store：组件不再自发 callAudioList。
   */
  const recent = ref<CallAudioListRow[]>([]);

  // ---- 统计 / 运行态 ----
  const stats = ref<CallRecordingStats | null>(null);
  const storage = ref<StorageStats | null>(null);
  const state = ref<CallAudioState | null>(null);
  /** 主进程推来的最近一条异常，供页面横幅展示（不弹 toast，避免打扰） */
  const notice = ref<{ level: 'warn' | 'error'; text: string } | null>(null);

  // ---- 复核工作区（D8-1：弹窗退役改全页载体，CasesPage workspaceVisible + <CaseWorkspace v-if> 同构）----
  const current = ref<CallRecordingRow | null>(null);
  const currentPlayable = ref(false);
  // appmedia 协议化：详情不再单独回路径字段（currentPath 已删净）；路径证据仍随 row 既有字段展示，可播性=currentPlayable
  /**
   * P2-1：detailLoading 是**在途请求数**的布尔投影，不是一个"最后完成者说了算"的开关。
   * 并发取数（事件回推 + 挂载取数）时，先完成者归零会把仍在途的请求显示成已加载完。
   */
  const detailInFlight = ref(0);
  const detailLoading = computed(() => detailInFlight.value > 0);
  /** 工作区可见性（旧名 dialogVisible，随弹窗退役更名——名字不得比载体活得久） */
  const reviewVisible = ref(false);
  /** 复核目标行 id：openReviewWorkspace 只置位不取数，取数由工作区组件挂载时发起（单一取数路径，勿在此双开） */
  const reviewId = ref<number | null>(null);
  const busyIds = ref<number[]>([]);
  /** 投影模式开/收请求进行中（防连点：连点会“搬家”两次，窗口闪来闪去） */
  const mirrorBusy = ref(false);

  // ---- D15-5：法院关联（关联引擎的人工面） ----
  /** 「匹配法院关联」批量动作进行中（防连点：第二层会逐条调 LLM，连点=重复烧额度） */
  const matchBusy = ref(false);
  /** 建议对话框取数中（只挡对话框内骨架/确认钮，不复用列表 loading） */
  const suggestionLoading = ref(false);

  /**
   * D7-6 在采侧实时态（**事件侧真源**，与 `state.active[]` 的持久真值分开）：
   *  - `liveBlind`：最近一次 capture-blind（只多给一个**成因**：state.active[].blind 是布尔，
   *    事件里才有 device-lost/collector-dead）。**仅在对应行 blind===true 时**才被消费，
   *    所以不会出现「事件说盲、状态说好」两口径打架；
   *  - `liveRestart`：最近一次 capture-restart 的结局（段号/成败/剩余额度），供在采横幅
   *    与告警条共用一个文案出处（spliceDisplay.captureRestartText）。
   * 两者都按 recordingId 门控显示（见 activeLiveHint / restartLine）：**不靠清理，靠判据**，
   * 上一通的残留事件不会冒充这一通的状态；capturing/finalized 命中同 id 时顺手清干净。
   */
  const liveBlind = ref<{ id: number; serial: string; reason: 'device-lost' | 'collector-dead' } | null>(null);
  const liveRestart = ref<{ id: number; serial: string; segment: number; ok: boolean; attemptsLeft: number } | null>(null);

  let unsubscribe: (() => void) | null = null;

  // ===================== getters =====================

  const isRecording = computed(() => (state.value?.active?.length ?? 0) > 0);
  const activeList = computed<CallAudioActiveInfo[]>(() => state.value?.active ?? []);
  /** 任意一路采集检测到**别人**的 scrcpy 会话 → 并发捕获可能把音频静音，需要黄色告警。
   * 本工具自己的投影窗口已被后端「自己人」登记表排除，不会被误报成冲突。 */
  const conflictSuspect = computed(() => activeList.value.some((a) => a.conflictSuspect));
  /** 投影模式（单实例镜像）状态。后端未就绪时给恒定 off，UI 不用到处判空 */
  const mirror = computed<MirrorState>(() => state.value?.mirror ?? MIRROR_OFF_STATE);
  const pendingCount = computed(() => stats.value?.pending ?? 0);
  const asrBusy = computed(() => (stats.value?.asrQueued ?? 0) + (stats.value?.asrRunning ?? 0));
  const enabled = computed(() => state.value?.enabled === true);
  /** ⑩-0B：每设备开关回显视图（state 未取到给恒定空对象，UI 不用到处判空） */
  const deviceEnabledMap = computed<Record<string, boolean>>(() => state.value?.deviceEnabled ?? {});
  /** P2 设备自适应：每设备档案回显视图（同上：只含已落库档案，无键=未校准走全局） */
  const deviceProfileMap = computed<Record<string, DeviceRecordingProfile>>(() => state.value?.deviceProfiles ?? {});
  const unavailable = computed(() => state.value?.unavailable ?? null);

  /**
   * D7-6 在采一路的实时徽标（盲区 / 已续录）。**规则与文案全在 callAudio/spliceDisplay**
   * （零依赖纯函数、表驱动单测），本层只把「事件里的变盲成因」与「state 里的四字段」拼起来转发；
   * 正常单路返回 null（不出「一切正常」这种假徽标）。`blind` 以 **state 为权威**，
   * 事件只补成因 ⇒ 两口径不会打架。F-5：`giveUp` 同样以 state 为权威（后端派生态原样透传）。
   */
  function activeLiveHint(a: CallAudioActiveInfo): CaptureLiveDisplay | null {
    return captureLiveDisplay({
      blind: a.blind === true,
      sealedSegments: a.sealedSegments ?? 0,
      restartAttempts: a.restartAttempts ?? 0,
      blindReason: liveBlind.value && liveBlind.value.id === a.recordingId ? liveBlind.value.reason : null,
      giveUp: a.giveUp === true,
    });
  }

  /**
   * 最近一次自动重启结局行（文案单源=captureRestartText）。
   * 门控＝**该 recordingId 仍在在采列表中**：上一通的残留事件不会冒充这一通（不靠清理靠判据）。
   * F-4：多设备可各启一路，行首带设备前缀（走 captureRestartText 的 serial 出口）——
   * 本行与告警条调**同一个函数、同一份入参对象**，所以两处逐字同串，不是各拼一份前缀。
   */
  const restartLine = computed<string | null>(() => {
    const r = liveRestart.value;
    if (!r) return null;
    return activeList.value.some((a) => a.recordingId === r.id) ? captureRestartText(r) : null;
  });
  /** 重启失败（横幅据此上警示色；同 restartLine 门控，无残留） */
  const restartFailed = computed(() => liveRestart.value?.ok === false && restartLine.value !== null);

  /** 设备下拉：运行态里的受控设备 ∪ 历史里出现过的设备（含已拔线的）。
   *  T11-C：label 统一走 devices store 的 labelFor（别名映射单一出处，未命中原样 serial）；
   *  serial 仍是 value/查询键，离线后缀逻辑不变。 */
  const deviceOptions = computed(() => {
    const devicesStore = useDevicesStore();
    const map = new Map<string, string>();
    for (const s of state.value?.devices ?? []) map.set(s, s);
    // 历史设备从**未按设备过滤**的存储统计取：否则按设备 A 筛选后，
    // 离线设备 B 会从下拉里消失，“设备是第一维度”形同虚设。
    for (const d of storage.value?.byDevice ?? []) if (!map.has(d.device_serial)) map.set(d.device_serial, d.device_serial);
    for (const r of rows.value) if (!map.has(r.device_serial)) map.set(r.device_serial, r.device_serial);
    return [...map.entries()].map(([serial]) => ({
      serial,
      label: `${devicesStore.labelFor(serial)}${state.value?.devices?.includes(serial) ? '' : '（离线）'}`,
    }));
  });

  /** 话单时长与实收时长的差（秒）。返回 null 表示无法比较。 */
  function mismatchSec(row: CallRecordingListRow): number | null {
    if (row.bill_duration_sec == null || row.captured_sec == null) return null;
    return row.bill_duration_sec - row.captured_sec;
  }

  /** D13-6: parseIntegrity 已统一从 spliceDisplay 导入（带缓存，单源） */
  function parseIntegrityRow(row: CallRecordingListRow): CallRecordingIntegrity | null {
    return parseIntegrity(row.integrity_json) as CallRecordingIntegrity | null;
  }

  /**
   * 决策 C：「本条到底录到了谁」拆两个字段各说各事——
   *  - `integrity.coverage` 只说**管线口径**（哪条通路、以什么声道形态产出）；
   *  - `integrity.selfBleedSuspected` 只说**串音实测**（那条轨里是不是还有第二人）。
   * 规则本体在 src/callAudio/coverageDisplay.ts（零依赖纯函数，表驱动单测覆盖），
   * 本处只转发：store 这一层没有单测基建，规则写在这里就测不到（评审反复提过）。
   */
  function coverageDisplayOf(row: CallRecordingListRow): CoverageDisplay {
    const it = parseIntegrityRow(row);
    return coverageDisplay({
      coverage: it?.coverage ?? null,
      selfBleedSuspected: it?.selfBleedSuspected ?? null,
      selfBleedEvidence: it?.selfBleedEvidence ?? null,
      micFilePath: it?.micFilePath ?? null,
      verdict: it?.verdict ?? null,
      channels: row.channels,
    });
  }

  function coverageLabel(row: CallRecordingListRow): { text: string; type: CoverageTone } {
    const d = coverageDisplayOf(row);
    return { text: d.text, type: d.type };
  }

  function coverageNote(row: CallRecordingListRow): string {
    return coverageDisplayOf(row).note;
  }

  /**
   * 转写状态的人话。`skipped` 的原因有两类（用户 09-15 Q6）：
   *  - 门禁未过（没开/没配 key/没勾合规）→ 未开启
   *  - 本条没采到有效语音（静音/未接通）→ 无语音，不该送云端
   * M2（2026-11-13）：MIUI 导入件与直采件同一条转写链（MP3 帧切片），
   * L-C 评审 P2-7 的「来源特例标签（不支持）」随占位形状退役——所有行一律按真实
   * asr_status 呈现，skipped 不再按 audio_source 分叉。
   */
  function asrStateText(row: CallRecordingListRow): string {
    if (row.asr_status !== 'skipped') {
      return ({ none: '未转写', queued: '排队中', running: '转写中', done: '已完成', failed: '失败' } as Record<string, string>)[row.asr_status] || row.asr_status;
    }
    return /有效语音|人声|静音|coverage=silent/.test(row.asr_error || '') ? '无语音（未送转写）' : '未开启';
  }

  /** 需要黄警的完整性问题（不含"静音期不出包"这种预期内的差值细节） */

  function integrityHints(row: CallRecordingListRow): string[] {
    const out: string[] = [];
    const it = parseIntegrityRow(row);
    if (row.truncated) out.push('录音被截断（进程异常退出或未优雅停止）');
    if (it?.ungracefulStop) out.push('非优雅停止：WAV 头由本工具回填');
    if (it?.collectorDiedEarly) out.push('采集进程在挂断前就自己退出了：后半段可能没录上（已按截断处理，勿当完整证据）');
    if (it?.repaired) out.push('启动时修复过 WAV 头');
    if (it?.multiCall) out.push('期间存在呼叫等待/三方，可能多路混成一档');
    if (it?.lostSec && it.lostSec > 0.5) out.push(`头部声明比实际音频多 ${it.lostSec.toFixed(1)}s`);
    if (it?.conflictSuspect) out.push('采集时检测到其它 scrcpy 会话，音频可能被并发策略静音');
    // D13-6：重启额度耗尽并入警示分级（"多次中断未产出音频"→正式警示）
    if (it?.restartAttempts != null && it.restartAttempts >= RESTART_MAX_ATTEMPTS) {
      out.push(`采集多次中断（${it.restartAttempts} 次重启），部分时段可能未录到音频`);
    }
    const d = mismatchSec(row);
    if (billGapWarns(d)) out.push(`${billGapSentence(d)}（静音期不出包属正常，差过大请试听确认）`);
    return out;
  }

  // ===================== actions =====================

  function buildOpts(): CallRecordingListOptions {
    const opts: CallRecordingListOptions = {
      limit: pageSize.value + 1, // 多取一条用于判断是否有下一页
      offset: (page.value - 1) * pageSize.value,
      order: 'desc',
    };
    if (filters.deviceSerial) opts.deviceSerial = filters.deviceSerial;
    if (filters.asrStatus) opts.asrStatus = filters.asrStatus;
    if (filters.q.trim()) opts.q = filters.q.trim();
    if (filters.caseId != null) opts.caseId = filters.caseId;
    if (filters.decision === 'pending') opts.keepDecision = null;
    else if (filters.decision === 'kept') opts.keepDecision = 1;
    else if (filters.decision === 'discarded') opts.keepDecision = 0;
    // 2026-11-06「已丢弃=回收箱」：所有活动视图（总计/今日/待确认/已保存/失败）不返回丢弃行；
    // 只有显式 decision='discarded' 的回收箱视图才放开。谓词/计数口径在后端单源。
    if (filters.decision !== 'discarded') opts.excludeDiscarded = true;
    if (filters.pendingOnly) opts.pendingOnly = true;
    if (filters.range?.[0]) opts.fromMs = new Date(`${filters.range[0]}T00:00:00`).getTime();
    if (filters.range?.[1]) opts.toMs = new Date(`${filters.range[1]}T23:59:59.999`).getTime();
    return opts;
  }

  async function load(): Promise<void> {
    loading.value = true;
    try {
      const res = await api().callAudioList(buildOpts());
      if (res?.ok === false) {
        notice.value = { level: 'error', text: res.error || '列表读取失败' };
        rows.value = [];
        hasMore.value = false;
        return;
      }
      const list: CallRecordingListRow[] = res?.rows ?? [];
      hasMore.value = list.length > pageSize.value;
      rows.value = list.slice(0, pageSize.value);
      // 切页后清掉跨页选择，避免"看不见的行被批量操作"
      selectedIds.value = selectedIds.value.filter((id) => rows.value.some((r) => r.id === id));
    } finally {
      loading.value = false;
    }
  }

  /** T11c：首页「最近 3 条」查询（原 HomeCard 直调 callAudioList，逐字搬入） */
  async function loadRecent(): Promise<void> {
    try {
      const res = await window.electronAPI.callAudioList({ limit: 3, order: 'desc' });
      recent.value = res?.ok ? res.rows.slice(0, 3) : [];
    } catch {
      recent.value = [];
    }
  }

  async function loadState(): Promise<void> {
    const res = await api().callAudioGetState();
    if (res?.ok !== false) state.value = res as unknown as CallAudioState;
  }

  async function loadStats(): Promise<void> {
    const res = await api().callAudioStats();
    if (res?.ok !== false) {
      stats.value = res.stats ?? null;
      storage.value = res.storage ?? null;
    }
  }

  /** 一次拉齐列表 + 运行态 + 统计。任何写操作后都应调用它。 */
  async function refresh(): Promise<void> {
    await Promise.all([load(), loadState(), loadStats()]);
  }

  function resetFilters(): void {
    filters.deviceSerial = '';
    filters.asrStatus = '';
    filters.decision = '';
    filters.pendingOnly = false;
    filters.q = '';
    filters.range = null;
    filters.caseId = null;
    page.value = 1;
  }

  /**
   * 首页卡片"待确认 N 条"点进来的深链 & 统计条「待确认」点击。
   * ⑩a §3：改走后端现成参数 pendingOnly——与 stats.pending 同 SQL 口径
   * （keep_decision IS NULL ∧ status IN (finalized, ready)），消掉旧 decision='pending'
   * 的 status 微差：旧口径会把录制中（尚未封存、不可能确认）的行也列出来，与统计数字对不上。
   */
  async function showPending(): Promise<void> {
    resetFilters();
    filters.pendingOnly = true;
    await load();
  }

  async function goPage(delta: number): Promise<void> {
    const next = page.value + delta;
    if (next < 1) return;
    page.value = next;
    await load();
  }

  /**
   * 打开复核工作区（D8-1）：只置「看哪一行、开不开」，不取数——
   * 取数由工作区组件挂载后调 openDetail 发起（错误上浮/草稿装载都在组件里，与旧弹窗分工一致）。
   */
  function openReviewWorkspace(id: number): void {
    reviewId.value = id;
    reviewVisible.value = true;
  }

  /** 关闭复核工作区：可见性/目标行/行快照一并释放（重开同行必重取，拿不到过期快照） */
  function closeReviewWorkspace(): void {
    reviewId.value = null;
    closeDetail();
  }

  /**
   * 拉单条详情进 current（工作区取数与事件回推重取共用的唯一读路径；不翻可见性——开合归 open/closeReviewWorkspace）。
   *
   * P2-1 身份守卫：await 之后只在「该请求仍是复核目标」时采纳应答。复核目标（reviewId）在
   * 取数途中被换掉/关闭后，晚到的旧应答不得写进 current（否则 B 的工作区显示 A 的行＝证据错配）。
   * 五个调用点（工作区 onMounted、summary-event、asr-progress、updateSummaryText、refineSummary）
   * 都只在 id 命中当前复核目标时发起，故用 reviewId 作判据不会误伤（无需请求序号）。
   * 被取代不算失败：返回 ok（调用方不弹错误），且 finally 照常归还 loading 计数。
   */
  async function openDetail(id: number): Promise<{ ok: boolean; error?: string }> {
    detailInFlight.value += 1;
    try {
      const res = await api().callAudioGet(id);
      if (reviewId.value !== id) return { ok: true }; // 目标已换/已关：丢弃晚到应答
      if (res?.ok === false) {
        notice.value = { level: 'error', text: `读取录音 #${id} 失败：${res.error ?? '未知原因'}` };
        current.value = null;
        currentPlayable.value = false;
        return { ok: false, error: String(res.error ?? '未知原因') };
      }
      // res.path（主进程绝对路径）不再落到 store：播放器改走 appmedia://<id>，媒体 URL 不再携带路径
      current.value = res?.row ?? null;
      currentPlayable.value = res?.playable === true;
      if (!res?.row) return { ok: false, error: '库里找不到这条记录（可能已被清理）' };
      return { ok: true };
    } catch (e) {
      // 失败路径与成功路径对称：已被换掉的请求不把错误报给新目标的用户
      if (reviewId.value !== id) return { ok: true };
      // IPC 抛错不能只变成“空弹窗 + 转圈”：得把原因贴到脸上
      const msg = e instanceof Error ? e.message : String(e);
      notice.value = { level: 'error', text: `读取录音 #${id} 失败：${msg}` };
      return { ok: false, error: msg };
    } finally {
      detailInFlight.value = Math.max(0, detailInFlight.value - 1);
    }
  }

  function closeDetail(): void {
    reviewVisible.value = false;
    current.value = null;
    currentPlayable.value = false;
  }

  function setBusy(id: number, on: boolean): void {
    const s = new Set(busyIds.value);
    if (on) s.add(id);
    else s.delete(id);
    busyIds.value = [...s];
  }

  /** 人工确认：保存/丢弃 + 归案 + 可校订的转写文本（D7-3A 起可带 correctionsJson 逐句校订） */
  async function confirm(
    id: number,
    input: {
      keep: boolean;
      caseId?: number | null;
      asrText?: string | null;
      note?: string | null;
      correctionsJson?: string | null;
    },
  ): Promise<{ ok: boolean; error?: string }> {
    setBusy(id, true);
    try {
      const res = await api().callAudioConfirm(id, input);
      if (res?.ok) await refresh();
      return { ok: res?.ok === true, error: res?.error ?? undefined };
    } finally {
      setBusy(id, false);
    }
  }

  async function assignCase(id: number, caseId: number | null): Promise<{ ok: boolean; error?: string }> {
    setBusy(id, true);
    try {
      const res = await api().callAudioAssignCase(id, caseId);
      if (res?.ok) await refresh();
      return { ok: res?.ok === true, error: res?.error ?? undefined };
    } finally {
      setBusy(id, false);
    }
  }

  /** 触发/重试一次转写。后端门禁不满足时返回 gating 原因，不会发网络请求。
   *  P0-5：opts 增加 forceResubmit（先清旧 task_id 再入队；仅 legacy 任务号/显式确认后使用）。 */
  async function transcribe(id: number, opts?: { now?: boolean; forceResubmit?: boolean }): Promise<{ ok: boolean; error?: string }> {
    setBusy(id, true);
    try {
      const res = await api().callAudioTranscribe(id, opts);
      if (res?.ok) await loadState();
      return { ok: res?.ok === true, error: res?.error ?? undefined };
    } finally {
      setBusy(id, false);
    }
  }

  /** R1：重跑话单匹配。真机行错位（话单挂到另一通录音上）的人工回收口。 */
  async function relink(
    id: number,
  ): Promise<{ ok: boolean; linked?: boolean; number?: string | null; error?: string }> {
    setBusy(id, true);
    try {
      const res = await api().callAudioRelink(id);
      if (res?.ok) await refresh();
      return { ok: res?.ok === true, linked: res?.linked, number: res?.number, error: res?.error ?? undefined };
    } finally {
      setBusy(id, false);
    }
  }

  /** R4：手动补号（写回 call_recordings 并按真号改名，顺手再跑一次匹配）。 */
  async function setNumber(
    id: number,
    number: string,
  ): Promise<{ ok: boolean; linked?: boolean; number?: string | null; error?: string }> {
    setBusy(id, true);
    try {
      const res = await api().callAudioSetNumber(id, number);
      if (res?.ok) await refresh();
      return {
        ok: res?.ok === true,
        linked: res?.linked,
        number: res?.number,
        error: res?.error ?? undefined,
      };
    } finally {
      setBusy(id, false);
    }
  }

  /** 硬删（含文件）由后端 IPC `callAudio:delete` 提供；契约 §5.1 的行内操作只有
   *  「丢弃」（软删），所以本 store 不保留无人调用的 remove() 包装。 */

  /* ==================== D15-5：法院关联（三步走的人工面） ==================== */

  /**
   * 「匹配法院关联」：手动触发 D15-2 引擎跑一轮（第一层号码匹配 + 第二层 LLM 判断）。
   *
   * **force 恒为 false（刻意）**：已关联行（case_id 非空）由后端 `skipped_linked` 跳过。
   * 重算已关联行会把人工确认（manual_confirm）的结论冲掉，那是数据损失而不是「刷新」。
   * 需要把某条已关联录音改挂别案时，走「归入案件 / 移出案件」这两个显式动作。
   *
   * 第二层走用户在设置里自填的 key（后端 main.js 注入 loadVisionApiConfig）；
   * 未配 key 时后端只跑第一层并回 `llmSkippedNoKey=true` —— 这是诚实记账，不是失败。
   * 跑完**必刷列表**（matched/ambiguous 都体现在行字段上），失败也要把列表刷回来
   * （第一层可能已写入部分行，界面对不上库才是更糟的谎）。
   */
  async function matchCourtPhones(): Promise<{
    ok: boolean;
    error?: string;
    matched: number;
    ambiguous: number;
    llmQueued: number;
    llmSkippedNoKey: boolean;
  }> {
    if (matchBusy.value) {
      // 连点保护：返回「未做」而不是静默 resolve，调用方据此不弹成功 toast
      return { ok: false, error: '匹配进行中', matched: 0, ambiguous: 0, llmQueued: 0, llmSkippedNoKey: false };
    }
    matchBusy.value = true;
    try {
      const res = await api().callAudioMatchCourtPhones({ force: false });
      return {
        ok: res?.ok === true,
        error: res?.error ?? undefined,
        matched: Number(res?.matched ?? 0),
        ambiguous: Number(res?.ambiguous ?? 0),
        llmQueued: Number(res?.llm_queued ?? 0),
        llmSkippedNoKey: res?.llm_skipped_no_key === true,
      };
    } catch (e) {
      return {
        ok: false,
        error: String((e as { message?: string })?.message ?? e),
        matched: 0,
        ambiguous: 0,
        llmQueued: 0,
        llmSkippedNoKey: false,
      };
    } finally {
      matchBusy.value = false;
      // 无论成败都把列表拉回库值（第一层可能已部分写入）
      await load();
    }
  }

  /**
   * 取某录音的关联建议（对话框打开时调用）。
   *
   * 顺带补一层**候选案件**：后端 `MatchSuggestion` 只回 courtPhoneId/caseId/confidence/reason，
   * 不回案件名——`ambiguous` 行 caseId 恒为 null，用户要挑案就必须有候选列表。候选来源
   * 取 cases store 的选案行（`case:listV2`，与归案下拉同一份，不新开取数通道）。
   * 候选**不在这里裁剪**：为什么是这几起案件由后端第一层的法院归属决定，
   * 前端猜不出来；对话框只把「该号码所属法院下有多起在办案件」说清楚，让用户自己选。
   *
   * 录音不存在/参数非法 ⇒ suggestion=null（后端不是报错），调用方显示「暂无关联建议」。
   */
  async function loadMatchSuggestion(recordingId: number): Promise<{
    ok: boolean;
    error?: string;
    suggestion: MatchSuggestion | null;
  }> {
    suggestionLoading.value = true;
    try {
      const res = await api().callAudioGetMatchSuggestion(recordingId);
      return {
        ok: res?.ok !== false,
        error: res?.ok === false ? (res as { error?: string }).error : undefined,
        suggestion: (res?.suggestion ?? null) as MatchSuggestion | null,
      };
    } catch (e) {
      return { ok: false, error: String((e as { message?: string })?.message ?? e), suggestion: null };
    } finally {
      suggestionLoading.value = false;
    }
  }

  /**
   * 人工确认关联（第三层兜底）：写 case_id + court_phone_id + confidence=1.0 +
   * reason='manual_confirm'（让「这通电话是谁找到的」可复盘）。
   *
   * 与 `assignCase` 的分工见后端 JSDoc（2026-11-06 语义更新）：assignCase 是**人工归案**通道，
   * 归案同时置 keep_decision=1 并恢复 'discarded'→'finalized'（撤销丢弃），
   * 移出案件（caseId=null）只清 case_id；本通道连同 case_id 一并落匹配元数据，
   * 与自动路径一样刻意**不写 keep_decision**（写 keep 只属于列表/工作区的归案与保存动作）——
   * UI 上「确认关联」必须走这个，否则列表的
   * 「已关联」徽标虽然亮了，匹配元数据却仍是上一轮的 ambiguous。
   *
   * 成功后刷新列表（徽标/建议按钮随之收敛）；失败不乐观回显（行不动，由调用方报错）。
   */
  async function confirmMatch(
    recordingId: number,
    caseId: number,
  ): Promise<{ ok: boolean; error?: string }> {
    setBusy(recordingId, true);
    try {
      const res = await api().callAudioConfirmMatch(recordingId, caseId);
      if (res?.ok) await load();
      return { ok: res?.ok === true, error: res?.error ?? undefined };
    } finally {
      setBusy(recordingId, false);
    }
  }

  /**
   * D15-5：案件工作区通信 tab 的「已关联到本案」录音（关联引擎归案的录音）。
   *
   * 为什么需要这一路：`getCaseComms` 的 recordings 窗是**当事人绑号专用**（后端注释
   * 「法院窗三表共用不含 call_recordings」，D15-2/⑩c-1 裁决），所以法院号码径归案的录音
   * 在通信 tab 里一条都不出——UI 上「关联成功了却看不到」。
   * 这里走已有的 `callAudioList({ caseId })`（case_id 等值过滤，D15-1 就有的列），
   * **不新开 IPC 通道、不在渲染层拼 SQL**；只取通信 tab 需要的字段子集。
   *
   * 归并去重由调用方（cases store / 工作区）按 id 做：同一录音可能同时命中绑号窗与本案窗，
   * 那属于正常重叠（绑号窗已有 party_name，保留它、只补 via_match 标记即可）。
   */
  async function listLinkedByCase(caseId: number, limit = 200): Promise<{ ok: boolean; rows: CallRecordingListRow[]; error?: string }> {
    try {
      const res = await api().callAudioList({ caseId, limit });
      if (res?.ok === false) {
        return { ok: false, rows: [], error: (res as { error?: string }).error };
      }
      return { ok: true, rows: (res?.rows ?? []) as CallRecordingListRow[] };
    } catch (e) {
      return { ok: false, rows: [], error: String((e as { message?: string })?.message ?? e) };
    }
  }

  /**
   * N1（2026-10-28）：按话单 id 批量反查录音关联（通话记录页「查看录音」用）。
   *
   * 判据唯一出处 = `call_recordings.call_id`（后端 `callIds` 参数走 idx_cr_call）；
   * `calls.recording_file` 路径串**不得**作判据（冗余列可悬空）。
   *
   * 返回最小投影 `{ id, call_id, status, keep_decision }`：调用方只需要「有没有、
   * 打开哪一条、还能不能点（capturing 不可复核）」。空 ids 直接返回、不发 IPC
   * （后端空数组语义虽已 fail-closed 为空集，这里省一次往返）。
   *
   * 失败返回空集（静默）：通话页没有错误展示位，且关联是增值能力——失败只是
   * 本轮不显示「录音」列，下次 load/翻页自动重取，不把整页打成错误态。
   */
  async function loadLinksByCallIds(ids: number[]): Promise<CallRecordingLinkRow[]> {
    if (!ids.length) return [];
    try {
      // 一页 20 通话、正常情况下 1 通 1 行；limit 取后端上限 500 保证一次取齐不翻页
      const res = await api().callAudioList({ callIds: ids, limit: 500 });
      if (res?.ok === false) return [];
      return (res?.rows ?? []).map((r: CallRecordingListRow) => ({
        id: r.id,
        call_id: r.call_id ?? null,
        status: r.status,
        keep_decision: r.keep_decision ?? null,
      }));
    } catch {
      return [];
    }
  }
  /**
   * 按需取录音大文本（任务 D：列表投影已裁掉 asr_text/asr_dialogue_json/summary_text）。
   *
   * 唯一读出口＝`callAudio:getAsrText`（主进程 getCallRecordingAsrText）。
   * 用途限定在「手里只有列表行、却要展示/出件全文」的页面（案件工作区通信 tab 的
   * 经关联归案录音段）：详情行（`current`）一律走 callAudio:get，不经本函数。
   * 返回空串＝行不存在或文本为空——调用方按「转写为空」呈现，不区分。
   */
  async function loadAsrText(id: number): Promise<{ ok: boolean; asrText: string; error?: string }> {
    try {
      const res = await api().callAudioGetAsrText(id);
      if (res?.ok === false) return { ok: false, asrText: '', error: String(res.error ?? '读取转写失败') };
      return { ok: true, asrText: res?.row?.asr_text ?? '' };
    } catch (e) {
      return { ok: false, asrText: '', error: String((e as { message?: string })?.message ?? e) };
    }
  }

  async function openFile(id: number, mode: 'file' | 'folder'): Promise<{ ok: boolean; error?: string }> {
    const res = await api().callAudioOpen(id, mode);
    return { ok: res?.ok === true, error: res?.error ?? undefined };
  }

  /** 导出转写（确定性落盘）。format：'txt'（缺省，带行号+时间区间）/ 'srt'（字幕，D7-4A 契约）。
   *  两格式同为**已落库 corrections 投影**出件（有效读单点），本层只透传不改值；
   *  缺省单参调用与旧行为逐字节一致（主进程白名单归一：非 'srt' 一律落 'txt'）。 */
  async function saveTranscript(
    id: number,
    format?: 'txt' | 'srt',
  ): Promise<{ ok: boolean; error?: string; path?: string }> {
    const res = await api().callAudioSaveTranscript(id, format);
    return { ok: res?.ok === true, error: res?.error ?? undefined, path: res?.path };
  }

  /** 纪要失败手动重试 */
  async function retrySummary(id: number): Promise<{ ok: boolean; error?: string }> {
    const res = await api().callAudioRetrySummary(id);
    return { ok: res?.ok === true, error: res?.error ?? undefined };
  }

  /**
   * D9-1：纪要文本人工编辑的**唯一写出口**（组件不直调 IPC）。口径全部在后端单点——
   * 空内容拒写、行不存在、落库前的 trim 归一都在那里，本层不复读第二份校验也不动手 trim。
   *
   * 写成功后**重取该行**（写后回读＝权威口径，仿 updateSettings/setDeviceEnabled 先例）：
   * 界面回显的真源是库值，所以「界面带空白、库里已裁剪」这类两处不一致不会出现。
   * 失败**不乐观回显**（本地行不动，由调用方按信封 error 说清）。
   * 只重取「当前正被复核的那一行」——别的行被改时不惊动已打开的工作区（调用方自行决定刷新）。
   */
  async function updateSummaryText(id: number, text: string): Promise<{ ok: boolean; error?: string }> {
    const res = await window.electronAPI.updateSummaryText(id, text);
    const ok = res?.ok === true;
    if (ok && current.value?.id === id) await openDetail(id);
    return { ok, error: res?.error ?? undefined };
  }

  /**
   * D9-2：按用户指令二次调整纪要（LLM 校订）的**唯一写出口**（组件不直调 IPC）。
   * 前置门禁全在后端单点——无转写文本 / 无现有纪要都由服务侧拒绝并回 error 信封，
   * 本层不复读第二份前置校验。
   *
   * 信封三态（F-1 契约，后端 summaryQueue.refineSummary 为单一出处）：
   *  - 成功 `{ok:true}` ⇒ 落 done + 新正文（发 `done` 事件）；
   *  - 跳过 `{ok:true, skipped:true, note}` ⇒ 未配 AI key，后端回 `{ok:true, skipped:true}`，
   *    **行状态零改动**（旧纪要原文与可见性都保住），本层原样透传 skipped/note、不伪造失败；
   *  - 失败 `{ok:false, error}` ⇒ **行状态零改动**，error 原样上浮。
   *
   * **只有真成功才重取该行**（写后回读＝界面真源是库值，仿 updateSummaryText 先例）；
   * 跳过与失败都不回读——行没变，回读只会白跑一次 IPC，也谈不上「不乐观回显」的补救。
   * 只重取「当前正被复核的那一行」——别的行被调整时不惊动已打开的工作区。
   *
   * 契约假设（出处＝任务书 §3.1.2）：IPC 在 LLM 请求结束后才 resolve（后端 await 完整请求
   * 后才回 {ok}）。调用方（SummaryRefineDialog）的「正在调整…」态据此覆盖整个请求窗口；
   * 若后端改为「入队即返回」，调用方的成功文案需同步改成「已提交调整」。
   */
  async function refineSummary(
    id: number,
    instruction: string,
  ): Promise<{ ok: boolean; error?: string; skipped?: boolean; note?: string }> {
    const res = await window.electronAPI.refineSummary(id, instruction);
    const ok = res?.ok === true;
    if (ok && !res.skipped && current.value?.id === id) await openDetail(id);
    return { ok, error: res?.error ?? undefined, skipped: res?.skipped, note: res?.note };
  }

  /**
   * T11c：录音设置读写的唯一出口（组件不再直调 callAudio:* 设置 IPC）。
   * getSettings 薄转发后端 envelope；masked 语义在后端（两把 key 各自
   * '••••'+后4位 / 常量掩码 + configured 布尔），本层不改值。
   * D-ASR 二选一契约：asrApiKey=MiMo、asrApiKeyDoubao=豆包语音，明文只进（保存）、永不回（回显 masked）。
   */
  async function getSettings(): Promise<{ ok: boolean; view?: CallAudioSettingsView }> {
    return window.electronAPI.callAudioGetSettings();
  }

  async function updateSettings(
    patch: Partial<CallAudioSettingsView> & { asrApiKey?: string; asrApiKeyDoubao?: string },
  ): Promise<{ ok: boolean; error?: string; view?: CallAudioSettingsView; clearedTaskIds?: number[] }> {
    const res = await api().callAudioUpdateSettings(patch);
    if (res?.ok && state.value) state.value = { ...state.value, settings: res.view };
    else await loadState();
    // view 一并回传：设置页保存成功后要就地刷新草稿基线（original 快照）
    // P0-5：clearedTaskIds 原样透传（语种实际变化时后端才携带；0/1/N 三态提示在设置页）
    return { ok: res?.ok === true, error: res?.error ?? undefined, view: res?.view, clearedTaskIds: res?.clearedTaskIds };
  }

  /**
   * ⑩-0B：单设备录音开/关（首页设备行开关的唯一写出口，组件不直调 IPC）。
   * 契约（单一出处 = types.d.ts :509-516，⑩-0A）：
   *  - 成功（r.ok）后**重取 getState**——回显 deviceEnabled 与聚合 enabled 一起刷新，
   *    失败同样回读一次（写未生效时让开关弹回真值，不靠组件本地回滚）；
   *  - **polling 不参与判败**（设备未监测时轮询由 trackDevice 在接入时承接）；
   *    离线只落 KV 的正确组合 = persisted=true + polling=false，同属成功；
   *  - persisted=false ⇔ 设备身份未识别（legacy 裸 serial 且 registry 查无 canonical）
   *    = 未落 KV、仅运行态 no-op；本层仍只按 r.ok 判败不抛（F-1 收口：如实上浮，
   *    由组件层按 warning 呈现「未持久化」，不得渲染为已保存）。
   */
  async function setDeviceEnabled(
    canonicalId: string,
    enabled: boolean,
  ): Promise<{ ok: boolean; error?: string; persisted?: boolean; polling?: boolean }> {
    const res = await window.electronAPI.callAudioSetDeviceEnabled({ canonicalId, enabled });
    await loadState();
    return {
      ok: res?.ok === true,
      error: res?.error ?? undefined,
      persisted: res?.persisted,
      polling: res?.polling,
    };
  }

  /**
   * P2 设备自适应：读单设备档案（canonicalId 维）。getState 投影已含全量已落库档案，
   * 本方法是派单契约要求的显式读口（组件常态消费 deviceProfileMap，这里兜异常场景）。
   * 无键/脏形状 ⇒ profile:null = 未校准（采集走全局兜底），**不是失败**。
   */
  async function getDeviceProfile(
    canonicalId: string,
  ): Promise<{ ok: boolean; error?: string; profile: DeviceRecordingProfile | null }> {
    const res = await window.electronAPI.callAudioGetDeviceProfile(canonicalId);
    return { ok: res?.ok === true, error: res?.error ?? undefined, profile: res?.profile ?? null };
  }

  /**
   * P2 设备自适应：档案写的**唯一出口**（组件不直调 IPC，setDeviceEnabled 同纪律）。
   * 契约（单一出处 = types.d.ts 的 callAudioSetDeviceProfile 声明）：
   *  - 主进程先过 normalizeDeviceProfile 闸（与读侧同一函数），脏形状 ⇒ {ok:false} 零触库；
   *  - 成功回显**归一后的落库形**（可能与入参不同形）——本层把它原样上浮，调用方以回显为准；
   *  - 无论成败都回读 getState：写未生效时让界面弹回库值，不做乐观回显（setDeviceEnabled 先例）。
   */
  async function setDeviceProfile(
    profile: DeviceRecordingProfile,
  ): Promise<{ ok: boolean; error?: string; profile: DeviceRecordingProfile | null }> {
    const res = await window.electronAPI.callAudioSetDeviceProfile(profile);
    await loadState();
    return { ok: res?.ok === true, error: res?.error ?? undefined, profile: res?.profile ?? null };
  }

  /** 采集自检薄转发（含失败原因；调用方逐源串行使用）。归口后组件不再直调。 */
  async function testCapture(
    serial: string,
    seconds = 5,
    source?: string,
  ): Promise<TestCaptureEnvelope> {
    return window.electronAPI.callAudioTestCapture({ serial, seconds, source });
  }

  // ===================== P3 校准探针 / arm 暂停（薄转发，组件不直调 electronAPI）=====================

  /** 校准期暂停该设备自动 arm（阶段 0 进入时）；内存态，向导 close 必须配对 resumeArm */
  async function pauseArm(serial: string): Promise<{ ok: boolean; error?: string }> {
    const res = await window.electronAPI.callAudioPauseArm(serial);
    return { ok: res?.ok === true, error: res?.error ?? undefined };
  }

  /** 解除暂停（阶段 5 完成/取消）；幂等 */
  async function resumeArm(serial: string): Promise<{ ok: boolean; error?: string }> {
    const res = await window.electronAPI.callAudioResumeArm(serial);
    return { ok: res?.ok === true, error: res?.error ?? undefined };
  }

  /** 静态探针（阶段 1，无通话）：总是重开会话（重校准从头来） */
  async function runStaticProbe(canonicalId: string, serial: string): Promise<{ ok: boolean; error?: string; result: StaticProbeResult | null }> {
    const res = await window.electronAPI.callAudioRunStaticProbe({ canonicalId, serial });
    return { ok: res?.ok === true, error: res?.error ?? undefined, result: res?.result ?? null };
  }

  /** 干跑探针（阶段 2，逐源，无通话） */
  async function runDryRunProbe(canonicalId: string, serial: string, source: AudioSource): Promise<{ ok: boolean; error?: string; result: DryRunProbeResult | null }> {
    const res = await window.electronAPI.callAudioRunDryRunProbe({ canonicalId, serial, source });
    return { ok: res?.ok === true, error: res?.error ?? undefined, result: res?.result ?? null };
  }

  /** 真通话探针（阶段 3，逐源，需通话中） */
  async function runCallProbe(canonicalId: string, serial: string, source: AudioSource): Promise<{ ok: boolean; error?: string; result: CallProbeResult | null }> {
    const res = await window.electronAPI.callAudioRunCallProbe({ canonicalId, serial, source });
    return { ok: res?.ok === true, error: res?.error ?? undefined, result: res?.result ?? null };
  }

  /** 收口落库（阶段 5 保存）；写未生效如实回 {ok:false}，回读 getState 让界面弹回 */
  async function finishCalibration(
    canonicalId: string,
    chosen?: { audioSource: AudioSource; micFallback: boolean },
  ): Promise<{ ok: boolean; error?: string; profile: DeviceRecordingProfile | null }> {
    const res = await window.electronAPI.callAudioFinishCalibration({ canonicalId, chosen });
    await loadState();
    return { ok: res?.ok === true, error: res?.error ?? undefined, profile: res?.profile ?? null };
  }

  /** 取消校准（丢会话内存，不动已落库档案、不代理解 arm） */
  async function cancelCalibration(canonicalId: string): Promise<{ ok: boolean; error?: string }> {
    const res = await window.electronAPI.callAudioCancelCalibration(canonicalId);
    return { ok: res?.ok === true, error: res?.error ?? undefined };
  }

  // ===================== 投影模式（单实例镜像）=====================

  /**
   * 开/换镜像窗口。后端保证单实例：同设备幂等、异设备先收旧窗口再起新的，
   * 镜像带 `--no-audio` ⇒ 不抢录音的采集通路，录音照常自动进行。
   */
  async function mirrorStart(serial: string): Promise<{ ok: boolean; error?: string; alreadyRunning?: boolean }> {
    mirrorBusy.value = true;
    try {
      const res = await api().callAudioMirrorStart(serial);
      await loadState();
      return { ok: res?.ok === true, error: res?.error ?? undefined, alreadyRunning: res?.alreadyRunning === true };
    } finally {
      mirrorBusy.value = false;
    }
  }

  /** 只收本工具自己开的那一路，用户自己双开的 scrcpy 窗口不会被碰 */
  async function mirrorStop(): Promise<{ ok: boolean; error?: string }> {
    mirrorBusy.value = true;
    try {
      const res = await api().callAudioMirrorStop();
      await loadState();
      return { ok: res?.ok === true, error: res?.error ?? undefined };
    } finally {
      mirrorBusy.value = false;
    }
  }

  // ===================== 批量（后端无批量接口，前端串行调用单条）=====================

  /** 串行而非并发：ASR 队列与采集本身就是单路，并发只会互相排队并放大失败面 */
  async function runBatch(
    ids: number[],
    fn: (id: number) => Promise<{ ok: boolean; error?: string }>,
  ): Promise<{ done: number; failed: Array<{ id: number; error: string }> }> {
    const failed: Array<{ id: number; error: string }> = [];
    let done = 0;
    for (const id of ids) {
      setBusy(id, true);
      try {
        const r = await fn(id);
        if (r.ok) done += 1;
        else failed.push({ id, error: r.error || '失败' });
      } catch (e: any) {
        failed.push({ id, error: e?.message || '异常' });
      } finally {
        setBusy(id, false);
      }
    }
    await refresh();
    return { done, failed };
  }

  function targets(ids?: number[]): number[] {
    return ids && ids.length ? ids : [...selectedIds.value];
  }

  /**
   * 批量转写。M2（2026-11-13）：L-C 评审 P2-7 的「发出前滤掉 MIUI 导入件」退役——
   * 后端 callAudioTranscribe 已对所有行一律入队、asrQueue 按 audio_source 分派 MP3 帧
   * 切片路径，导入件与直采件同一条成败记账（过滤反而会把可转的行悄悄藏掉）。
   * 列表查不到的 id 保守放行（交后端裁决，口径与旧一致）。
   */
  async function batchTranscribe(ids?: number[]) {
    return runBatch(targets(ids), (id) => transcribeQuiet(id));
  }

  /** 批量里不逐条刷新运行态，避免 N 次 IPC；统一交给 runBatch 末尾的 refresh */
  async function transcribeQuiet(id: number): Promise<{ ok: boolean; error?: string }> {
    const res = await api().callAudioTranscribe(id);
    return { ok: res?.ok === true, error: res?.error ?? undefined };
  }

  async function batchAssign(caseId: number | null) {
    return runBatch(targets(), (id) => api().callAudioAssignCase(id, caseId).then((r: any) => ({ ok: r?.ok === true, error: r?.error })));
  }

  async function batchKeep(keep: boolean) {
    return runBatch(targets(), (id) => api().callAudioConfirm(id, { keep }).then((r: any) => ({ ok: r?.ok === true, error: r?.error })));
  }

  // ===================== L-C 老机型兼容：能力门禁台账 + MIUI 导入 =====================

  /**
   * notice 前缀的设备名（L-C 评审 P2-7）：裸 serial 对用户不可读；显示名唯一出处
   * = devices store labelFor（T11-B2 反查链），未命中按 display.ts 语义原样返回，
   * 不编造名字。台账/查询键仍用裸 serial（value 不变，只换措辞面）。
   */
  function noticeDeviceName(serial: string): string {
    return useDevicesStore().labelFor(serial);
  }

  /**
   * 能力门禁拦截台账：serial → 后端 reason 原文（'unsupported' 事件，后端每 serial
   * 每服务生命周期仅发一次）。页面常驻 alert 的唯一数据源（设备名由 devices
   * labelFor 解析）；notice 一闪即散，「这台设备录不了直采」是本服务生命周期内
   * 持续为真的事实，不得随 notice 消失。前端不改写 reason（判定零双出处）。
   */
  const unsupportedSerials = ref<Map<string, string>>(new Map());

  /** 一台设备「MIUI 导入」视图：持久状态回显 + 本轮手动扫描结果（判定/措辞归组件+display） */
  const miuiImportBySerial = ref<Map<string, MiuiImportEntryView>>(new Map());
  /** MIUI 导入总开关生效值（全局裸键；null=未读回）。enabledHint 非空 ⇒ 按默认「开」显示 */
  const miuiImportEnabled = ref<boolean | null>(null);
  const miuiEnabledHint = ref<string | null>(null);
  const miuiEnabledSaving = ref(false);

  /** 取/建某设备的 MIUI 视图条目（Map 深回反应：字段就地改写即可触发渲染） */
  function miuiEntry(target: string): MiuiImportEntryView {
    const existing = miuiImportBySerial.value.get(target);
    if (existing) return existing;
    const fresh: MiuiImportEntryView = {
      loaded: false,
      loading: false,
      scanning: false,
      state: null,
      error: null,
      lastSummary: null,
      scanError: null,
    };
    const next = new Map(miuiImportBySerial.value);
    next.set(target, fresh);
    miuiImportBySerial.value = next;
    // 深 ref 会把存入的 plain 对象包成代理；返回代理本身供就地改写
    return miuiImportBySerial.value.get(target) ?? fresh;
  }

  /** 读回某设备导入持久状态（并顺带回显全局开关生效值；读回失败按后端默认「开」+ 提示） */
  async function loadMiuiImportState(serial: string): Promise<void> {
    if (!serial) return;
    const entry = miuiEntry(serial);
    entry.loading = true;
    try {
      const r = await window.electronAPI.callAudioMiuiImportState({ serial });
      if (r.ok) {
        entry.state = r.state ?? null;
        entry.error = null;
        if (typeof r.enabled === 'boolean') {
          miuiImportEnabled.value = r.enabled;
          miuiEnabledHint.value = null;
        } else {
          // 信封缺 enabled 键（异常路径）：与读失败同策——后端 isEnabled 缺省为开，
          // 不静默停掉一个本来开着的能力，也不谎称已验证。
          if (miuiImportEnabled.value === null) {
            miuiImportEnabled.value = true;
            miuiEnabledHint.value = miuiEnabledDefaultNote();
          }
        }
      } else {
        entry.error = r.error ?? 'MIUI 导入状态读取失败';
        if (miuiImportEnabled.value === null) {
          miuiImportEnabled.value = true;
          miuiEnabledHint.value = miuiEnabledDefaultNote();
        }
      }
    } catch (err) {
      entry.error = String((err as Error)?.message ?? err);
      if (miuiImportEnabled.value === null) {
        miuiImportEnabled.value = true;
        miuiEnabledHint.value = miuiEnabledDefaultNote();
      }
    } finally {
      entry.loading = false;
      entry.loaded = true;
    }
  }

  /** 手动「立即扫描」某设备（ok:false 的 disabled/unreachable/dirMissing 后端已归并成结构化文案，原样呈现） */
  async function scanMiuiNow(serial: string): Promise<{ ok: boolean; error?: string }> {
    if (!serial) return { ok: false, error: '未选择设备' };
    const entry = miuiEntry(serial);
    if (entry.scanning) return { ok: false, error: '该设备已有扫描在途' };
    entry.scanning = true;
    entry.scanError = null;
    let r: { ok: boolean; summary?: MiuiScanSummary; error?: string };
    try {
      r = await window.electronAPI.callAudioMiuiScanNow({ serial });
    } catch (err) {
      r = { ok: false, error: String((err as Error)?.message ?? err) };
    }
    entry.scanning = false;
    // 信封口径：ok:false 也可能带 summary（如 disabled 时零触设备仍回结构）——照带回显
    entry.lastSummary = r.summary ?? null;
    entry.scanError = r.ok ? null : r.error ?? '扫描失败';
    // 扫描后持久状态（lastScanAt/importedCount）与列表都要反映新导入行
    void loadMiuiImportState(serial);
    refresh();
    if (!r.ok) notice.value = { level: 'warn', text: `${noticeDeviceName(serial)}：${entry.scanError}` };
    return { ok: r.ok, error: r.error };
  }

  /** 写全局导入开关：成功态以写后回读的生效值为准（信封 enabled=读面真相），失败保持原值让 UI 自动回弹 */
  async function setMiuiImportEnabled(enabled: boolean): Promise<{ ok: boolean; error?: string }> {
    if (miuiEnabledSaving.value) return { ok: false, error: '开关正在保存中' };
    miuiEnabledSaving.value = true;
    try {
      const r = await window.electronAPI.callAudioMiuiSetEnabled({ enabled });
      if (r.ok) {
        miuiImportEnabled.value = typeof r.enabled === 'boolean' ? r.enabled : enabled;
        miuiEnabledHint.value = null;
        return { ok: true };
      }
      return { ok: false, error: r.error ?? '开关保存失败' };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    } finally {
      miuiEnabledSaving.value = false;
    }
  }

  // ===================== 事件 =====================

  function onEvent(ev: CallRecordingEvent): void {
    switch (ev.type) {
      case 'capturing':
        // 新一通开始（本 id 刚建档）：上一条留在事件侧的在采残留（盲区成因/重启结局）一并作废
        liveBlind.value = null;
        liveRestart.value = null;
        loadState();
        load();
        break;
      case 'capture-blind':
        // 只标记、不冷启（后端 planCollectorWatch 语义）：成因存事件侧，盲区本身以 getState 回读为准
        liveBlind.value = { id: ev.id, serial: ev.serial, reason: ev.reason };
        loadState();
        break;
      case 'capture-restart':
        liveRestart.value = { id: ev.id, serial: ev.serial, segment: ev.segment, ok: ev.ok, attemptsLeft: ev.attemptsLeft };
        // 失败＝这一段音频大概率丢了，值得一条能留住眼的警示；成功只进在采横幅（不打扰）。
        // 文案与横幅同串：同一函数、同一事件对象（F-4 前缀也在这一个出口里，别在这里再拼一次）。
        if (!ev.ok) notice.value = { level: 'warn', text: captureRestartText(ev) };
        loadState();
        break;
      case 'mirror':
        // 投影窗口开/关不成都会影响顶部状态牌；失败时还要说人话
        if (ev.status === 'error' && ev.error) notice.value = { level: 'error', text: `投影模式：${ev.error}` };
        loadState();
        break;
      case 'finalized':
      case 'capture-failed':
      case 'unavailable':
        if (ev.type === 'capture-failed') notice.value = { level: 'error', text: `${ev.serial}：${ev.error}` };
        if (ev.type === 'unavailable') notice.value = { level: 'error', text: `${ev.serial}：${ev.error}` };
        // 该行已封存：在采残留（盲区成因/重启结局）随之作废（restartLine 的门控本就挡住，这里顺手清）
        if (liveBlind.value?.id === (ev as { id?: number }).id) liveBlind.value = null;
        if (liveRestart.value?.id === (ev as { id?: number }).id) liveRestart.value = null;
        refresh();
        break;
      case 'unsupported': {
        // L-A 能力门禁拦下直采：台账（页面常驻 alert 数据源）+ 一条 notice。
        // reason 为后端原文（含「已切换 MIUI 系统录音导入」的合并态），前端零改写；
        // Map 换引用触发深响应（monitoredPhysical 先例）。
        const next = new Map(unsupportedSerials.value);
        next.set(ev.serial, ev.reason);
        unsupportedSerials.value = next;
        notice.value = { level: 'warn', text: `${noticeDeviceName(ev.serial)}：${ev.reason}` };
        break;
      }
      case 'summary-event': {
        // D-SUM 事件链渲染层消费（四相位 running/done/failed/skipped）。
        // 复核工作区开着且 id 命中 → 重取该行（分级刷新，仿 asr-progress：
        // 不离开工作区也能看到纪要状态变化；纪要正文/归因文案的真源是重取后的行字段）。
        if (reviewVisible.value && current.value?.id === ev.id) void openDetail(ev.id);
        // 仿 asr 的 gating-skipped 先例：这两个相位若不吭声，用户会一直等一份永远不会到的纪要。
        // 横幅只给短指引，完整口径（SUMMARY_NO_KEY_NOTE 等）不在这里复制第二份。
        if (ev.phase === 'failed') {
          notice.value = { level: 'warn', text: `纪要生成失败（#${ev.id}）：可在复核工作区重试` };
        }
        if (ev.phase === 'skipped') {
          notice.value = { level: 'warn', text: `纪要未生成（#${ev.id}）：火山引擎 API Key 未配置，转写文本未上传；配好后可在复核工作区手动生成` };
        }
        refresh();
        break;
      }
      case 'asr-progress':
        if (ev.phase === 'done' || ev.phase === 'failed' || ev.phase === 'gating-skipped') {
          if (ev.phase === 'failed') notice.value = { level: 'warn', text: `转写失败（#${ev.id}）：${ev.error || '未知原因'}` };
          // 门禁未满足时后端只“入队”不会上传，不提示就会让用户以为已在转写
          if (ev.phase === 'gating-skipped') {
            notice.value = { level: 'warn', text: `未上传（#${ev.id}）：${ev.error || '云端转写门禁未满足'}` };
          }
          // F-2（D8-1 修复轮）：终态三路一律复取该行（照抄 summary-event 既有写法，同口径单出处）——
          // 复核工作区开着且 id 命中 ⇒ 转写状态变化当场可见，不必离开工作区等列表刷新。
          if (reviewVisible.value && reviewId.value === ev.id) void openDetail(ev.id);
          refresh();
        } else {
          loadState();
        }
        break;
      case 'boot':
        if (ev.unavailable) notice.value = { level: 'warn', text: ev.unavailable };
        refresh();
        break;
      case 'error':
        notice.value = { level: 'error', text: ev.error };
        break;
    }
  }

  /** App.vue 挂载时调用一次；重复调用安全（先卸再装） */
  function attach(): void {
    if (unsubscribe) return;
    unsubscribe = api().onCallRecordingEvent(onEvent) ?? null;
    loadState();
  }

  function detach(): void {
    if (unsubscribe) {
      try {
        unsubscribe();
      } catch {
        /* 渲染层卸载时的订阅失效可忽略 */
      }
      unsubscribe = null;
    }
  }

  function clearNotice(): void {
    notice.value = null;
  }

  return {
    // state
    rows, loading, filters, page, pageSize, hasMore, selectedIds, recent,
    stats, storage, state, notice,
    current, currentPlayable, detailLoading, reviewVisible, reviewId, busyIds,
    // D15-5：法院关联（批量匹配进行中 / 建议取数中 / 三个动作）
    matchBusy, suggestionLoading,
    matchCourtPhones, loadMatchSuggestion, confirmMatch, listLinkedByCase, loadLinksByCallIds, loadAsrText,
    // getters
    isRecording, activeList, conflictSuspect, pendingCount, asrBusy, enabled, unavailable,
    deviceEnabledMap, deviceProfileMap, liveBlind, liveRestart, activeLiveHint, restartLine, restartFailed,
    deviceOptions, mismatchSec, integrityHints, parseIntegrity, coverageLabel, coverageNote, asrStateText,
    mirror, mirrorBusy,
    // actions
    load, loadRecent, loadState, loadStats, refresh, resetFilters, showPending, goPage,
    openReviewWorkspace, closeReviewWorkspace,
    openDetail, closeDetail, confirm, assignCase, transcribe, relink, setNumber, openFile,
    saveTranscript, retrySummary, updateSummaryText, refineSummary,
    getSettings, updateSettings, setDeviceEnabled, getDeviceProfile, setDeviceProfile,
    testCapture, mirrorStart, mirrorStop,
    pauseArm, resumeArm, runStaticProbe, runDryRunProbe, runCallProbe,
    finishCalibration, cancelCalibration,
    batchTranscribe, batchAssign, batchKeep,
    // L-C：能力门禁台账与 MIUI 导入（三个 IPC 的唯一渲染层出口；组件不得绕过本 store 直调）
    unsupportedSerials,
    miuiImportBySerial, miuiImportEnabled, miuiEnabledHint, miuiEnabledSaving,
    loadMiuiImportState, scanMiuiNow, setMiuiImportEnabled,
    attach, detach, clearNotice,
  };
});
