<script setup lang="ts">
/**
 * 工作台首页（原型屏 1「工作台待办中心」整屏替换旧仪表盘 · 切片②b）
 *
 * 分区：问候头部（NTP 时钟 + 时间窗切换）→ 六张统计卡 → 今日与近期开庭 →
 * 采集状态 → 待办与下一步行动（派生待办 + 建议 + 手动，一条流）→ 新到材料（近 24h）。
 *
 * 纪律留痕：
 * - 组件零直调 IPC：一切经 stores/workbench（+ hearings/callRecordings/devices 转发）。
 * - watch 源只用原始值（props.visible；时间窗经 store.setWindow 动作），无新数组 getter。
 * - 待办标题/理由文案零自造：行自带（todoRules 模板经 todo:list 下发）；动作词/跳转/格式化
 *   全在 workbenchDisplay（唯一出口）。
 * - 无轮询：todo:list 服务端带幂等写副作用（②a 遗留 P2），只在可见/交互后取数。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { useWorkbenchStore } from '../stores/workbench';
import { useHearingsStore } from '../stores/hearings';
import { useDevicesStore } from '../stores/devices';
import { useCallRecordingsStore } from '../stores/callRecordings';
import { useEc20Store } from '../stores/ec20';
import { ec20CollectEmptyText, ec20RecordingTip, ec20WorkbenchRowView } from '../rendererUtil/ec20Display';
import type { PhysicalDeviceView } from '../deviceIdentity/transportRegistry';
import WorkbenchTodoDialog from './WorkbenchTodoDialog.vue';
import WorkbenchAcceptDialog from './WorkbenchAcceptDialog.vue';
import MirrorModeControl from './MirrorModeControl.vue';
import {
  ACT,
  arrivalLinkLabel,
  arrivalNav,
  arrivalTimeText,
  cstDateKey,
  formatCstDateTime,
  greetingText,
  hearingClock,
  hearingDaysLabel,
  hearingsInWindow,
  hearingMonthDay,
  hearingWeekday,
  isMultiCandidate,
  latestTodos,
  mbText,
  singletonSuggestions,
  stageBuckets,
  suggestionGroups,
  suggestionSubjectLabel,
  todoNavTarget,
  windowLabel,
  windowStartCstString,
  type NewArrivalItem,
  type WindowKey,
  type WorkbenchNav,
} from './workbenchDisplay';

const props = defineProps<{
  visible: boolean;
  /** NTP 同步的东八区时钟（单一出处 stores/clock，收尾卡 §2-G；App 只转发；原语值，满足 watch 源红线） */
  nowEpochMs: number;
  /** 时钟来源标注（'local' / NTP 源名） */
  clockSource?: string;
}>();

/** 点击跳转统一上抛给 App（页面切换是 App 的 activeTab 职责；store 不做导航） */
const emit = defineEmits<{
  (e: 'navigate', nav: WorkbenchNav): void;
}>();

const store = useWorkbenchStore();
const hearingStore = useHearingsStore();
const deviceStore = useDevicesStore();
/** ⑩-0B：每设备录音开关的状态唯一来源 = callRecordings store 的 deviceEnabledMap
 *  （callAudioGetState().deviceEnabled 视图）；本组件不另立状态，写也只经 store 动作。 */
const recStore = useCallRecordingsStore();
/** EC20 采集行（2026-11-25）：EC20 模块当一台设备列入同一采集状态卡；
 *  行集/计数/空态唯一出处 = ec20 store + rendererUtil/ec20Display 投影。 */
const ec20Store = useEc20Store();

/** 统计卡「待办」点击：页内锚点滚动（DOM 行为留在组件，store 不碰 DOM） */
function scrollToTodo(): void {
  document.getElementById('wb-todo-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

/* ==================== 时钟分层（任务 G） ====================
 * 头部问候/时钟要秒级精度（template 直用 props.nowEpochMs）；而今日 key 与时间窗统计只需
 * 「分钟级」精度——它们原本也挂在 1s 时钟上，导致统计卡族每秒重算。
 * coarseNow = 30s 粗粒度快照，只喂 todayKey / windowHearings / upcomingSix / docsNewInWindow
 * 及其窗口起点。todayKey 一天只变一次，30s 滞后可忽略；可见性切回时同步对齐一次
 * （后台 timer 被 Chromium 节流，回窗立即补正，不等下一跳）。
 * 位置约束：必须早于下面 immediate 的可见性 watch（其回调同步执行，晚声明即 TDZ）。 */

const COARSE_TICK_MS = 30_000;
const coarseNow = ref(props.nowEpochMs);
const coarseTimer = setInterval(() => {
  coarseNow.value = props.nowEpochMs;
}, COARSE_TICK_MS);
onBeforeUnmount(() => clearInterval(coarseTimer));

// 可见性刷新：watch 源是原始布尔值；immediate 覆盖「默认页首挂载」场景
watch(
  () => props.visible,
  (v) => {
    if (v) {
      coarseNow.value = props.nowEpochMs; // 回窗立即对齐粗粒度时钟（后台 timer 被节流）
      void store.refreshAll(props.nowEpochMs);
      // ⑩-0B：录音回显 state 未取到才补一次（App 根 attach 一般已首拉，不重复打 IPC）
      if (recStore.state === null) void recStore.loadState();
      // EC20 热插拔瞬态自愈（2026-11-25）：工作台回可见时强制重拉 status+devices，
      // 让「断开→重插」后的旧快照（未检测到模块/空列表）立刻被真实态覆盖；
      // 不伪造 ready——仍缺席就如实显示 absent/reconnect 态。
      void ec20Store.refreshStatus();
      void ec20Store.refreshDevices();
    }
  },
  { immediate: true },
);

/* ⑩-0B：设备列表刷新后同步刷新录音回显（deviceEnabled 键=registry 全设备，新设备接入会出新键）。
   watch 源是 join 出的原始字符串（值比较，守「源不得返回新建数组/对象」红线；CLAUDE.md 第 4 节）。 */
watch(
  () => deviceStore.devices.map((d) => `${d.canonicalId}:${d.online ? 1 : 0}`).join('|'),
  () => {
    if (recStore.state !== null) void recStore.loadState();
  },
);

/* ==================== 头部 ==================== */

const greeting = computed(() => greetingText(props.nowEpochMs));
const clockText = computed(() => formatCstDateTime(props.nowEpochMs));

async function onWindowChange(w: WindowKey): Promise<void> {
  await store.setWindow(w);
}

function manualRefresh(): void {
  void store.refreshAll(props.nowEpochMs);
}

/* ==================== 统计卡数据 ==================== */

const todayKey = computed(() => cstDateKey(coarseNow.value));

const stageBucketsView = computed(() => stageBuckets(store.activeCaseRows));

const hearingRows = computed(() => store.hearingRows);
/** 窗内开庭（周一起算，含本周已过日期）；all=全部行——口径唯一出处 hearingsInWindow
 *  （②b 收口修复 Tom P1-2：旧内联 filter 与 workbenchDisplay 逐句同构，双写漂移风险） */
const windowHearings = computed(() =>
  hearingsInWindow(hearingRows.value, store.window, coarseNow.value),
);
const todayHearings = computed(() =>
  hearingRows.value.filter((r) => (r.hearing_time || '').startsWith(todayKey.value)),
);
/** 今日与近期开庭卡：同一行集派生（stores/hearings.upcoming），不再另查通道 */
const upcomingSix = computed(() => hearingStore.upcoming(6, coarseNow.value));
/** 统计卡窗内开庭的今日数（todayHearings ∩ 窗内） */
const todayInWindowCount = computed(() => {
  const ids = new Set(windowHearings.value.map((r) => r.id));
  return todayHearings.value.filter((r) => ids.has(r.id)).length;
});

/** 窗内新增文书（缓存内按 download_time 比较；缓存超限风险已在 store 注释留痕） */
const docsNewInWindow = computed(() => {
  const at = coarseNow.value;
  const wDays = store.window === 'all' ? null : store.window === 'week' ? 7 : 30;
  let startMs = 0;
  if (wDays != null) {
    const startStr = windowStartCstString(store.window, at);
    startMs = startStr ? Date.parse(`${startStr.replace(' ', 'T')}+08:00`) : 0;
  }
  return store.docsCache.filter((d) => {
    const t = d.download_time ? Date.parse(d.download_time) : NaN;
    if (!Number.isFinite(t)) return false;
    return wDays == null || t >= startMs;
  }).length;
});
// 未识别数=documents store badge 同数（③b 口径统一：documents:count {unlinked:true}，
// 旧为本页缓存行 !case_number 计数，两套数会分叉）

const recStats = computed(() => store.recordingStats);
const onlineCount = computed(() => store.onlineDeviceCount);

/* ==================== 待办流 ==================== */

const todoGroups = computed(() => suggestionGroups(store.suggestions));
const todoSingles = computed(() => singletonSuggestions(store.suggestions));
/** 待办卡截断（⑨b §2-J：「最近」=createdAt 新→旧，唯一出处 latestTodos；卡头总数不截断；
 *  建议组不纳入截断。§1.9 防回归：本行是纯函数唯一消费点，删除=截断静默失效 */
const displayTodos = computed(() => latestTodos(store.todos, 10));

const expandedReasons = ref(new Set<number>());
function toggleReason(id: number): void {
  const next = new Set(expandedReasons.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  expandedReasons.value = next;
}

function guard(res: { ok: boolean; error?: string }): void {
  if (!res.ok) ElMessage.error(res.error || '操作失败');
}

async function onDismiss(t: TodoRow): Promise<void> {
  guard(await store.setTodoStatus(t.todoKey, 'dismissed'));
}
async function onDefer(t: TodoRow): Promise<void> {
  guard(await store.setTodoStatus(t.todoKey, 'deferred'));
}
async function onRestore(t: TodoRow): Promise<void> {
  guard(await store.setTodoStatus(t.todoKey, 'open'));
}
async function onComplete(t: TodoRow): Promise<void> {
  guard(await store.setTodoStatus(t.todoKey, 'done'));
}
async function onDeleteManual(t: TodoRow): Promise<void> {
  try {
    await ElMessageBox.confirm(`删除待办「${t.title}」？删除后不可恢复（忽略请用「忽略」）。`, '删除手动待办', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
    });
  } catch {
    return; // 取消
  }
  guard(await store.deleteManual(t.todoKey));
}
function onProcess(t: TodoRow): void {
  const nav = todoNavTarget(t);
  if (nav) emit('navigate', nav);
}

/* 采纳 / 改判对话框：与案件工作区共用 WorkbenchAcceptDialog.vue（族1 选案 / 族2 选法院+内联新建），
 * 这里只登记目标 suggestionId——同一实现两个入口，不复制第二份表单。 */
const acceptDlgVisible = ref(false);
const acceptDlgId = ref(0);
function openAcceptPick(s: SuggestionRow): void {
  acceptDlgId.value = s.id;
  acceptDlgVisible.value = true;
}

async function onAcceptGroup(g: { rows: SuggestionRow[] }): Promise<void> {
  const res = await store.acceptSuggestionList(g.rows.map((r) => r.id));
  // ②b 收口修复（Tom P2-1）：部分失败 = ok:true 且 error 非空（组内非全败），
  // guard 只报 !ok 会静默吞掉失败文案——部分失败必须上浮 warning
  if (!res.ok) ElMessage.error(res.error || '采纳失败');
  else if (res.error) ElMessage.warning(res.error);
}

async function onAccept(s: SuggestionRow): Promise<void> {
  if (s.subjectKind === 'court_document') {
    if (isMultiCandidate(s)) openAcceptPick(s);
    else guard(await store.acceptSuggestion(s.id)); // 0 候选＝服务端自动建档归案；1 候选直取
  } else if (s.suggestedCourtId != null) {
    guard(await store.acceptSuggestion(s.id));
  } else {
    openAcceptPick(s);
  }
}

function onReclassify(s: SuggestionRow): void {
  openAcceptPick(s);
}

async function onDismissSuggestion(s: SuggestionRow): Promise<void> {
  guard(await store.dismissSuggestion(s.id));
}

const showNewTodo = ref(false);

/* ==================== 采集状态 ==================== */

function deviceLabel(canonicalId: string): string {
  return deviceStore.labelFor(canonicalId);
}
function isMonitored(canonicalId: string): boolean {
  return deviceStore.monitoredPhysical.get(canonicalId) === true;
}
async function onToggleMonitor(canonicalId: string, on: boolean): Promise<void> {
  if (on) {
    const r = await deviceStore.startMonitoring(canonicalId);
    if (!r.ok) ElMessage.error(r.error || '启动监控失败');
  } else {
    await deviceStore.stopMonitoring(canonicalId);
  }
  // ⑩-0B：监测集合变了，聚合 enabled（任一 tracked 设备开）与承接结果都可能变，回读一次
  void recStore.loadState();
}

/* ---- ⑩-0B：每设备录音开关（值=callAudioGetState().deviceEnabled 视图，写=store 动作） ---- */

/** R3 禁用条件：未监测或未在线（采集通路不成立时开关无效；文案提示给出下一步） */
function recordingBlocked(d: PhysicalDeviceView): boolean {
  return !d.online || !isMonitored(d.canonicalId);
}
function recordingTip(d: PhysicalDeviceView): string {
  if (recordingBlocked(d)) {
    return !d.online ? '设备离线：先连接设备' : '需先开启监测';
  }
  return '该设备的通话录音：开启后每一通蜂窝通话自动录制并异步转写';
}
async function onToggleRecording(d: PhysicalDeviceView, on: boolean): Promise<void> {
  const r = await recStore.setDeviceEnabled(d.canonicalId, on);
  // persisted=false ⇔ 设备身份未识别（legacy 裸 serial 且 registry 查无 canonical）= 未落 KV、仅运行态 no-op，如实 warning；
  // 离线只落 KV 的正确组合 = persisted=true + polling=false（契约单一出处 types.d.ts:511-512）；polling 不参与本组件任何判定。
  if (!r.ok) ElMessage.error(r.error || '切换录音开关失败');
  else if (r.persisted === false) ElMessage.warning('设备身份未识别，设置未持久化');
}

/* ---- EC20 采集行（2026-11-25）：EC20 模块当一台设备列入同一卡 ---- */

/** EC20 行集投影（唯一出处 ec20WorkbenchRowView；零本地口径） */
const ec20Rows = computed(() => ec20Store.devices.map((d) => ec20WorkbenchRowView(d, ec20Store.status)));

/** 空态：ADB + EC20 皆无才显示（EC20 存在时不出 ADB-only 空文案） */
const collectEmptyText = computed(() =>
  ec20CollectEmptyText(deviceStore.devices.length, ec20Store.devices.length),
);

/** 左开关=连接（ec20:setEnabled）；右开关=录音（ec20:setRecordingEnabled）。
 *  :model-value 绑真实行（失败自动回弹，不伪造态）。 */
async function onToggleEc20Enabled(r: { imeiMasked: string }, on: boolean): Promise<void> {
  const res = await ec20Store.setEnabled({ imeiMasked: r.imeiMasked, enabled: on });
  if (!res.ok) ElMessage.error(res.error || '操作失败');
}
async function onToggleEc20Recording(r: { imeiMasked: string }, on: boolean): Promise<void> {
  const res = await ec20Store.setRecordingEnabled({ imeiMasked: r.imeiMasked, enabled: on });
  if (!res.ok) ElMessage.error(res.error || '切换录音开关失败');
}
/** EC20 录音开关提示唯一出处 = rendererUtil ec20RecordingTip（评审修复 2026-11-25：
 *  原组件本地函数退役——通话进行中必须提示「下一通才生效」，口径不再两处各写一遍）。
 *  连接断开也可预置（后端允许离线写 record_enabled）。 */

/* ==================== 新到材料 ==================== */

function onArrival(item: NewArrivalItem): void {
  const nav = arrivalNav(item);
  if (nav) emit('navigate', nav);
}
</script>

<template>
  <div class="wb">
    <!-- 头部：问候 + 时钟 + 时间窗 -->
    <div class="wb-head">
      <div>
        <div class="wb-greet">{{ greeting }}</div>
        <div class="wb-clock">{{ clockText }}<span v-if="clockSource && clockSource !== 'local'" class="wb-clock-src">（{{ clockSource }} 校时）</span></div>
      </div>
      <div class="wb-head-right">
        <el-radio-group :model-value="store.window" size="small" @update:model-value="onWindowChange($event as WindowKey)">
          <el-radio-button value="week">本周</el-radio-button>
          <el-radio-button value="month">本月</el-radio-button>
          <el-radio-button value="all">全部</el-radio-button>
        </el-radio-group>
        <el-button size="small" :loading="store.todoLoading" @click="manualRefresh">刷新</el-button>
      </div>
    </div>

    <!-- 六张统计卡 -->
    <div class="wb-stats">
      <div class="wb-stat" role="button" tabindex="0" @click="emit('navigate', { tab: 'cases' })" @keyup.enter="emit('navigate', { tab: 'cases' })">
        <div class="wb-stat-v">{{ store.activeCaseTotal }}</div>
        <div class="wb-stat-k">在办案件（按阶段）</div>
        <div class="wb-stat-d">
          <span v-for="b in stageBucketsView.slice(0, 4)" :key="b.stage">{{ b.label }} {{ b.count }} </span>
          <span v-if="stageBucketsView.length === 0">—</span>
        </div>
      </div>
      <div class="wb-stat" role="button" tabindex="0" @click="emit('navigate', { tab: 'court-calendar' })" @keyup.enter="emit('navigate', { tab: 'court-calendar' })">
        <div class="wb-stat-v">{{ windowHearings.length }}</div>
        <div class="wb-stat-k">{{ windowLabel(store.window) }}开庭</div>
        <div class="wb-stat-d">
          <template v-if="todayInWindowCount > 0">今天 {{ todayInWindowCount }} 场<template v-if="todayHearings[0]">（{{ hearingClock(todayHearings[0].hearing_time) }} {{ todayHearings[0].court_name || '法院待定' }}）</template></template>
          <template v-else>今天暂无开庭</template>
        </div>
      </div>
      <div class="wb-stat wb-stat-accent" role="button" tabindex="0" @click="scrollToTodo" @keyup.enter="scrollToTodo">
        <div class="wb-stat-v">{{ store.ruleTodoCount + store.suggestionCount }}</div>
        <div class="wb-stat-k">待办与下一步</div>
        <div class="wb-stat-d">规则 {{ store.ruleTodoCount }} · 建议 {{ store.suggestionCount }}</div>
      </div>
      <div class="wb-stat" role="button" tabindex="0" @click="emit('navigate', { tab: 'court-docs' })" @keyup.enter="emit('navigate', { tab: 'court-docs' })">
        <div class="wb-stat-v">{{ store.docsTotal }}</div>
        <div class="wb-stat-k">文书总量</div>
        <div class="wb-stat-d">{{ windowLabel(store.window) }}新增 {{ docsNewInWindow }} · 未识别 {{ store.docsUnidentified }}</div>
      </div>
      <div class="wb-stat" role="button" tabindex="0" @click="emit('navigate', { tab: 'call-recordings' })" @keyup.enter="emit('navigate', { tab: 'call-recordings' })">
        <div class="wb-stat-v">{{ recStats.total }}</div>
        <div class="wb-stat-k">录音段</div>
        <div class="wb-stat-d">待确认 {{ recStats.pending }} · 待转写 {{ recStats.pendingAsr }} · {{ mbText(recStats.bytes) }}</div>
      </div>
      <div class="wb-stat" role="button" tabindex="0" @click="emit('navigate', { tab: 'devices' })" @keyup.enter="emit('navigate', { tab: 'devices' })">
        <div class="wb-stat-v">{{ onlineCount }}</div>
        <div class="wb-stat-k">采集设备在线</div>
        <div class="wb-stat-d">共 {{ store.collectDeviceTotal }} 台<span v-if="store.pendingTransportCount > 0"> · {{ store.pendingTransportCount }} 个连接待识别</span></div>
      </div>
    </div>

    <div class="wb-cols">
      <div class="wb-col-main">
        <!-- 待办与下一步行动 -->
        <el-card shadow="never" class="wb-card" id="wb-todo-card">
          <template #header>
            <div class="wb-card-head">
              <span>待办与下一步（{{ store.ruleTodoCount + store.suggestionCount }}）</span>
              <el-button size="small" type="primary" plain @click="showNewTodo = true">＋ 新建待办</el-button>
            </div>
          </template>
          <div v-if="store.todoError" class="wb-err">
            待办读取失败：{{ store.todoError }}
            <el-button size="small" link type="primary" @click="store.loadTodos()">重试</el-button>
          </div>
          <div v-else-if="store.todoLoading && !store.todoLoaded" style="color:#909399;padding:18px 0;text-align:center;">加载中…</div>
          <div v-else-if="store.ruleTodoCount + store.suggestionCount === 0" style="color:#909399;padding:18px 0;text-align:center;">
            {{ windowLabel(store.window) }}没有待办。规则只提醒可行动的事，处理完会自动消失。
          </div>
          <template v-else>
            <!-- 派生/手动待办行（最近 10 条投影，⑨b §2-J） -->
            <div v-for="t in displayTodos" :key="t.todoKey" class="wb-todo" :class="'wb-todo-' + t.status">
              <div class="wb-todo-main">
                <div class="wb-todo-title">
                  {{ t.title }}
                  <el-tag v-if="t.source === 'manual'" size="small" type="info" effect="plain">手动</el-tag>
                  <!-- 防御性分支（②b 收口注记 Tom P2-4）：todo:list 服务端只回 status='open'
                       行（deferred 未到期被藏、到期重现为 open；manual done 为终态不返回），
                       目前不可达；契约若改为回这些状态可直接显示 -->
                  <el-tag v-if="t.status === 'deferred'" size="small" type="warning" effect="plain">已延后</el-tag>
                  <el-tag v-else-if="t.status === 'done'" size="small" type="success" effect="plain">已完成</el-tag>
                </div>
                <div class="wb-todo-sub">
                  <span v-if="t.dueAt" class="wb-due">期限 {{ t.dueAt.slice(0, 16) }}</span>
                  <span v-if="t.detail">{{ t.detail }}</span>
                  <span v-else-if="t.caseTitle && t.kind === 'manual'">{{ t.caseTitle }}</span>
                </div>
              </div>
              <div class="wb-todo-acts">
                <el-button v-if="t.status === 'open'" size="small" type="primary" link :disabled="!todoNavTarget(t)" @click="onProcess(t)">{{ ACT.process }}</el-button>
                <el-button v-if="t.source === 'manual' && t.status === 'open'" size="small" type="success" link @click="onComplete(t)">{{ ACT.complete }}</el-button>
                <el-button v-if="t.status === 'deferred'" size="small" link @click="onRestore(t)">{{ ACT.undo }}</el-button>
                <el-button v-if="t.status === 'open'" size="small" link @click="onDefer(t)">{{ ACT.defer }}</el-button>
                <el-button v-if="t.status === 'open'" size="small" link type="info" @click="onDismiss(t)">{{ ACT.dismiss }}</el-button>
                <el-button v-if="t.source === 'manual'" size="small" link type="danger" @click="onDeleteManual(t)">{{ ACT.delete }}</el-button>
              </div>
            </div>
            <!-- >10 条时的卡尾提示（⑨b §2-J 文案钉死；样式仿空态行） -->
            <div v-if="displayTodos.length < store.todos.length" style="color:#909399;padding:18px 0;text-align:center;">
              显示最近 10 条 / 共 {{ store.todos.length }} 条，其余请在对应模块处理
            </div>
            <!-- 建议：成组（全部采纳） -->
            <div v-for="g in todoGroups" :key="'g' + g.caseId" class="wb-group">
              <div class="wb-group-head">
                <span>案件「{{ g.caseTitle || '#' + g.caseId }}」相关建议 {{ g.rows.length }} 条</span>
                <el-button size="small" type="primary" plain @click="onAcceptGroup(g)">{{ ACT.acceptAll }}</el-button>
              </div>
              <div v-for="s in g.rows" :key="s.id" class="wb-sug">
                <div class="wb-todo-main">
                  <div class="wb-todo-title">
                    <el-tag size="small" type="warning" effect="plain">建议</el-tag>
                    <el-tag size="small" effect="plain">{{ suggestionSubjectLabel(s.subjectKind) }}</el-tag>
                    {{ s.subjectTitle || '（无标题）' }} → {{ g.caseTitle || '归入该案' }}
                  </div>
                  <div class="wb-todo-sub">
                    <el-button size="small" link @click="toggleReason(s.id)">{{ expandedReasons.has(s.id) ? ACT.hideReasons : ACT.showReasons }}</el-button>
                    <div v-if="expandedReasons.has(s.id)" class="wb-reasons">
                      <div v-for="(r, i) in s.reasons" :key="i">· {{ r }}</div>
                    </div>
                  </div>
                </div>
                <div class="wb-todo-acts">
                  <el-button size="small" type="primary" link @click="onAccept(s)">{{ ACT.accept }}</el-button>
                  <el-button size="small" link @click="onReclassify(s)">{{ ACT.reclassify }}</el-button>
                  <el-button size="small" link type="info" @click="onDismissSuggestion(s)">{{ ACT.dismiss }}</el-button>
                </div>
              </div>
            </div>
            <!-- 建议：单条 -->
            <div v-for="s in todoSingles" :key="s.id" class="wb-sug">
              <div class="wb-todo-main">
                <div class="wb-todo-title">
                  <el-tag size="small" type="warning" effect="plain">建议</el-tag>
                  <el-tag size="small" effect="plain">{{ suggestionSubjectLabel(s.subjectKind) }}</el-tag>
                  {{ s.subjectTitle || '（无标题）' }}
                  <template v-if="s.suggestedCaseTitle"> → {{ s.suggestedCaseTitle }}</template>
                </div>
                <div class="wb-todo-sub">
                  <el-button size="small" link @click="toggleReason(s.id)">{{ expandedReasons.has(s.id) ? ACT.hideReasons : ACT.showReasons }}</el-button>
                  <div v-if="expandedReasons.has(s.id)" class="wb-reasons">
                    <div v-for="(r, i) in s.reasons" :key="i">· {{ r }}</div>
                  </div>
                </div>
              </div>
              <div class="wb-todo-acts">
                <el-button size="small" type="primary" link @click="onAccept(s)">{{ isMultiCandidate(s) ? ACT.pickCase : ACT.accept }}</el-button>
                <el-button size="small" link @click="onReclassify(s)">{{ ACT.reclassify }}</el-button>
                <el-button size="small" link type="info" @click="onDismissSuggestion(s)">{{ ACT.dismiss }}</el-button>
              </div>
            </div>
          </template>
        </el-card>

        <!-- 新到材料（近 24 小时） -->
        <el-card shadow="never" class="wb-card" style="margin-top:16px;">
          <template #header>
            <div class="wb-card-head">
              <span>新到材料（近 24 小时）</span>
              <span class="wb-card-sub">{{ store.arrivals.length }} 条</span>
            </div>
          </template>
          <div v-if="store.arrivals.length === 0" style="color:#909399;padding:14px 0;text-align:center;">近 24 小时没有新到文书 / 录音 / 彩信</div>
          <div v-for="a in store.arrivals" :key="a.key" class="wb-arrival" role="button" tabindex="0" @click="onArrival(a)" @keyup.enter="onArrival(a)">
            <span class="wb-arrival-ic">{{ a.kind === 'doc' ? '📄' : a.kind === 'recording' ? '🎙️' : '✉️' }}</span>
            <div class="wb-arrival-main">
              <div class="wb-arrival-title">{{ a.title }}</div>
              <div class="wb-arrival-sub">{{ a.meta }}</div>
            </div>
            <el-tag size="small" :type="a.linkState === 'linked' ? 'success' : a.linkState === 'unlinked' ? 'warning' : 'info'" effect="plain">
              {{ arrivalLinkLabel(a) }}
            </el-tag>
            <span class="wb-arrival-time">{{ arrivalTimeText(a, store.arrivalAtMs) }}</span>
          </div>
        </el-card>
      </div>

      <div class="wb-col-side">
        <!-- 今日与近期开庭 -->
        <el-card shadow="never" class="wb-card">
          <template #header>
            <div class="wb-card-head">
              <span>今日与近期开庭</span>
              <el-button size="small" link type="primary" @click="emit('navigate', { tab: 'court-calendar' })">全部日程 →</el-button>
            </div>
          </template>
          <div v-if="!store.hearingsLoaded" style="color:#909399;padding:14px 0;text-align:center;">加载中…</div>
          <div v-else-if="upcomingSix.length === 0" style="color:#909399;padding:14px 0;text-align:center;">暂无即将到来的开庭</div>
          <div v-for="h in upcomingSix" :key="h.id" class="wb-hear" :class="{ 'wb-hear-today': (h.hearing_time || '').startsWith(todayKey) }">
            <div class="wb-hear-date">
              <div class="wb-hear-md">{{ hearingMonthDay(h.hearing_time) }}</div>
              <div class="wb-hear-wd">{{ hearingWeekday(h.hearing_time) }}</div>
            </div>
            <div class="wb-hear-main">
              <div class="wb-hear-court">{{ h.court_name || '法院待定' }} · {{ hearingClock(h.hearing_time) }}</div>
              <div class="wb-hear-sub">{{ h.case_number || '无案号' }}{{ h.hearing_location ? ' · ' + h.hearing_location : '' }}</div>
            </div>
            <el-tag size="small" :type="(h.hearing_time || '').startsWith(todayKey) ? 'danger' : 'info'" effect="plain">
              {{ hearingDaysLabel(h.hearing_time, todayKey) }}
            </el-tag>
          </div>
        </el-card>

        <!-- 采集状态 -->
        <el-card shadow="never" class="wb-card" style="margin-top:16px;">
          <template #header>
            <div class="wb-card-head">
              <span>采集状态</span>
              <div class="wb-card-head-acts">
                <!-- E2：投影入口（唯一组件 MirrorModeControl；设备页入口已撤，
                     录音页保留工作流内入口） -->
                <MirrorModeControl compact />
                <el-button size="small" link type="primary" @click="emit('navigate', { tab: 'devices' })">设备管理 →</el-button>
              </div>
            </div>
          </template>
          <div v-if="deviceStore.loading && deviceStore.devices.length === 0 && ec20Store.devices.length === 0" style="color:#909399;padding:14px 0;text-align:center;">正在识别设备…</div>
          <div v-else-if="collectEmptyText !== null" style="color:#909399;padding:14px 0;text-align:center;">{{ collectEmptyText }}</div>
          <template v-else>
            <div v-for="d in deviceStore.devices" :key="d.canonicalId" class="wb-dev">
              <span class="wb-dev-dot" :class="d.online ? 'on' : 'off'" />
              <div class="wb-dev-main">
                <div>{{ deviceLabel(d.canonicalId) }}</div>
                <div class="wb-dev-sub">{{ d.online ? '在线' : '离线' }} · 路由 {{ d.routePreference }}</div>
              </div>
              <el-tooltip content="是否持续采集该设备（通话/短信/彩信轮询）" placement="top">
                <el-switch
                  :model-value="isMonitored(d.canonicalId)"
                  :disabled="!d.online"
                  size="small"
                  @update:model-value="onToggleMonitor(d.canonicalId, $event as boolean)"
                />
              </el-tooltip>
              <!-- ⑩-0B：每设备录音开关（与监测开关并排）。tooltip 触发面包一层 span：
                   事实（EP 2.14.2 源码级）——el-switch 根=div.el-switch，disabled 只落 .el-switch__input
                   （CSS opacity:0/零面积，永非 hover 目标），实际命中面 .el-switch__core 为普通 span、
                   事件照常冒泡（旁证：同排监测开关无包裹，禁用 tooltip 亦工作；「原生 button 不吃鼠标
                   事件」是 el-button 结构，不适用 el-switch）。span 保留=无害防御层：保证 el-tooltip
                   在任意 EP 版本结构下都有可 hover 的触发节点（R3） -->
              <div class="wb-dev-rec">
                <span class="wb-dev-rec-cap">录音</span>
                <el-tooltip :content="recordingTip(d)" placement="top">
                  <span>
                    <el-switch
                      :model-value="recStore.deviceEnabledMap[d.canonicalId] === true"
                      :disabled="recordingBlocked(d)"
                      size="small"
                      @update:model-value="onToggleRecording(d, $event as boolean)"
                    />
                  </span>
                </el-tooltip>
              </div>
            </div>
            <!-- EC20 采集行（2026-11-25）：与 ADB 行同一 wb-dev 结构；
                 左开关=连接（ec20:setEnabled），右开关=录音（ec20:setRecordingEnabled）。
                 行投影唯一出处 = ec20WorkbenchRowView（rendererUtil/ec20Display）；
                 :model-value 绑真实行回显，失败自动回弹不伪造态。 -->
            <div v-for="r in ec20Rows" :key="r.key" class="wb-dev">
              <span class="wb-dev-dot" :class="r.online ? 'on' : 'off'" />
              <div class="wb-dev-main">
                <div>{{ r.label }}</div>
                <div class="wb-dev-sub">{{ r.stateText }}<template v-if="r.summary"> · {{ r.summary }}</template><template v-if="r.phone"> · {{ r.phone }}</template></div>
              </div>
              <el-tooltip :content="r.enabled ? '已连接（点击停用 EC20 服务）' : '已停用（点击启动 EC20 服务）'" placement="top">
                <el-switch
                  :model-value="r.enabled"
                  size="small"
                  @update:model-value="onToggleEc20Enabled(r, $event as boolean)"
                />
              </el-tooltip>
              <div class="wb-dev-rec">
                <span class="wb-dev-rec-cap">录音</span>
                <el-tooltip :content="ec20RecordingTip({ enabled: r.enabled, callActive: (ec20Store.callState?.phase ?? 'idle') !== 'idle' })" placement="top">
                  <span>
                    <el-switch
                      :model-value="r.recordingEnabled"
                      size="small"
                      @update:model-value="onToggleEc20Recording(r, $event as boolean)"
                    />
                  </span>
                </el-tooltip>
              </div>
            </div>
            <div v-if="store.pendingTransportCount > 0" class="wb-dev-sub" style="margin-top:8px;">
              {{ store.pendingTransportCount }} 个连接待身份识别（到设备页确认）
            </div>
          </template>
        </el-card>
      </div>
    </div>

    <!-- 采纳 / 改判：共享对话框（与文书库同一实现）；owner 显式声明本侧为属主（③b 收口 P1） -->
    <WorkbenchAcceptDialog v-model="acceptDlgVisible" :suggestion-id="acceptDlgId" owner="workbench" />

    <WorkbenchTodoDialog v-model="showNewTodo" />
  </div>
</template>

<style scoped>
.wb { padding: 4px 2px; }
.wb-head { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 14px; }
.wb-greet { font-size: 18px; font-weight: 600; color: #303133; }
.wb-clock { font-size: 12px; color: #909399; margin-top: 2px; }
.wb-clock-src { color: #67c23a; }
.wb-head-right { display: flex; gap: 8px; align-items: center; }
.wb-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-bottom: 16px; }
.wb-stat { background: #fff; border: 1px solid #ebeef5; border-radius: 8px; padding: 12px 14px; cursor: pointer; transition: box-shadow .15s; }
.wb-stat:hover { box-shadow: 0 2px 8px rgba(0, 0, 0, .08); }
.wb-stat-accent { border-color: #c6e2ff; background: #f0f7ff; }
.wb-stat-v { font-size: 22px; font-weight: 700; color: #303133; line-height: 1.2; }
.wb-stat-k { font-size: 12px; color: #606266; margin-top: 2px; }
.wb-stat-d { font-size: 11px; color: #909399; margin-top: 4px; min-height: 15px; }
.wb-cols { display: flex; gap: 16px; align-items: flex-start; }
.wb-col-main { flex: 2; min-width: 0; }
.wb-col-side { flex: 1; min-width: 300px; }
@media (max-width: 1100px) { .wb-cols { flex-direction: column; } .wb-col-side { width: 100%; min-width: 0; } }
.wb-card-head { display: flex; justify-content: space-between; align-items: center; }
.wb-card-head-acts { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.wb-card-sub { font-size: 12px; color: #909399; }
.wb-err { color: #f56c6c; font-size: 13px; padding: 8px 0; }
.wb-todo, .wb-sug { display: flex; justify-content: space-between; gap: 10px; padding: 9px 2px; border-bottom: 1px dashed #f0f0f0; }
.wb-todo-deferred, .wb-todo-done { opacity: .65; }
.wb-sug { background: #fdf6ec22; }
.wb-todo-main { min-width: 0; flex: 1; }
.wb-todo-title { font-size: 13px; color: #303133; }
.wb-todo-sub { font-size: 12px; color: #909399; margin-top: 2px; }
.wb-due { color: #e6a23c; margin-right: 8px; }
.wb-todo-acts { white-space: nowrap; display: flex; align-items: center; }
.wb-reasons { background: #fafafa; border-radius: 4px; padding: 6px 8px; margin-top: 4px; font-size: 12px; color: #606266; }
.wb-group { margin-top: 10px; border: 1px solid #faecd8; border-radius: 6px; overflow: hidden; }
.wb-group-head { display: flex; justify-content: space-between; align-items: center; background: #fdf6ec; padding: 6px 10px; font-size: 13px; color: #b88230; }
.wb-group .wb-sug { padding-left: 14px; border-bottom: 1px dashed #f5e6cf; }
.wb-arrival { display: flex; align-items: center; gap: 10px; padding: 7px 2px; border-bottom: 1px dashed #f0f0f0; cursor: pointer; }
.wb-arrival:hover { background: #f5f7fa; }
.wb-arrival-ic { font-size: 16px; }
.wb-arrival-main { flex: 1; min-width: 0; }
.wb-arrival-title { font-size: 13px; color: #303133; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wb-arrival-sub { font-size: 12px; color: #909399; }
.wb-arrival-time { font-size: 12px; color: #c0c4cc; white-space: nowrap; }
.wb-hear { display: flex; align-items: center; gap: 10px; padding: 8px 2px; border-bottom: 1px dashed #f0f0f0; }
.wb-hear-today { background: #fef0f0aa; }
.wb-hear-date { text-align: center; min-width: 52px; }
.wb-hear-md { font-size: 14px; font-weight: 600; color: #303133; }
.wb-hear-wd { font-size: 11px; color: #909399; }
.wb-hear-main { flex: 1; min-width: 0; }
.wb-hear-court { font-size: 13px; color: #303133; }
.wb-hear-sub { font-size: 12px; color: #909399; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wb-dev { display: flex; align-items: center; gap: 8px; padding: 7px 2px; border-bottom: 1px dashed #f0f0f0; }
.wb-dev-rec { display: flex; align-items: center; gap: 4px; flex: none; }
.wb-dev-rec-cap { font-size: 11px; color: #909399; }
.wb-dev-main { flex: 1; min-width: 0; font-size: 13px; }
.wb-dev-sub { font-size: 11px; color: #909399; }
.wb-dev-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
.wb-dev-dot.on { background: #67c23a; }
.wb-dev-dot.off { background: #c0c4cc; }
</style>
