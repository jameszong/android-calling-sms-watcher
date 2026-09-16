<template>
  <el-card shadow="never" class="cr-home" body-style="padding:14px 16px;">
    <!-- ============ 未开启：给引导而不是空表（契约 §5.2）============ -->
    <div v-if="!store.enabled" class="cr-home-guide">
      <div class="cr-home-guide-icon">🎙️</div>
      <div class="cr-home-guide-body">
        <div class="cr-home-guide-title">通话录音未开启</div>
        <div class="cr-home-guide-sub">
          开启后，本机连接的每台手机<b>每一通</b>蜂窝通话都会自动录下通话音频并异步转写
          （默认<b>只录对端</b>；本机 HAL 的 VOICE_CALL 实测不含我方上行，可选「我方另存文件」）；
          转写完成后由你在「通话录音」页确认是否保存、归入哪个案件。
        </div>
        <div class="cr-home-guide-note">
          需要手机保持连接电脑（USB 或已配对的无线调试）。此方式录音<b>对方听不到任何提示音</b>，告知义务由使用者承担。
        </div>
      </div>
      <div class="cr-home-guide-actions">
        <el-button type="primary" size="small" :loading="enabling" @click="enableNow">一键开启</el-button>
        <el-button size="small" link type="primary" @click="emit('settings')">前往录音设置 →</el-button>
      </div>
      <!-- 投影开关不属于录音开关：即使未开录音也可以镜像看机，所以两个分支都挂 -->
      <div class="cr-home-mirror">
        <MirrorModeControl compact />
      </div>
    </div>

    <!-- ============ 已开启：待处理 + 录制状态 + 最近三条 ============ -->
    <template v-else>
      <div class="cr-home-head">
        <span class="cr-home-title">🎙️ 通话录音</span>
        <span v-if="store.isRecording" class="cr-home-rec">
          <i class="cr-dot" /> 正在录制 {{ store.activeList.length }} 路：
          <span v-for="a in store.activeList" :key="a.serial" class="cr-home-rec-one">
            {{ deviceLabel(a.serial) }} {{ elapsed(a.startedAt) }}{{ a.preArmed ? '（振铃预启动）' : '' }}
          </span>
        </span>
        <span v-else-if="store.unavailable" class="cr-home-warn">采集不可用</span>
        <span v-else-if="!hasDevices" class="cr-home-muted">没有受监控的设备</span>
        <span v-else class="cr-home-muted">待机中</span>
        <el-button size="small" link type="primary" @click="goList()">进入通话录音 →</el-button>
      </div>

      <!-- 投影模式（单实例镜像）：开关本体在 MirrorModeControl，与录音页共用同一份 -->
      <div class="cr-home-mirror">
        <MirrorModeControl compact :align-default="recordingSerial" />
      </div>

      <el-alert
        v-if="store.unavailable"
        type="error"
        show-icon
        :closable="false"
        class="cr-home-alert"
        :title="`采集能力不可用：${store.unavailable}`"
        description="把 scrcpy 放到 应用目录/resources/scrcpy/scrcpy.exe（不要附带 adb.exe），或在录音设置里指定路径。"
      />
      <el-alert
        v-else-if="store.conflictSuspect"
        type="warning"
        show-icon
        :closable="false"
        class="cr-home-alert"
        title="检测到其它 scrcpy 会话，本路录音可能被静音"
        description="Android 并发捕获策略可能让录音文件存在却无人声。建议关掉镜像窗口，或在录音设置里做一次自检。"
      />

      <div class="cr-home-body">
        <!-- 左：待确认大数字 + 次级计数 -->
        <div class="cr-home-metrics">
          <div class="cr-home-pending" role="button" tabindex="0" @click="goPending()" @keyup.enter="goPending()">
            <div class="cr-home-pending-value">{{ store.pendingCount }}</div>
            <div class="cr-home-pending-label">待确认</div>
          </div>
          <div class="cr-home-chips">
            <span class="cr-chip" :class="{ 'is-active': store.asrBusy > 0 }">
              转写中 <b>{{ store.asrBusy }}</b>
            </span>
            <span class="cr-chip" :class="{ 'is-bad': (store.stats?.asrFailed ?? 0) > 0 }">
              转写失败 <b>{{ store.stats?.asrFailed ?? 0 }}</b>
            </span>
            <span class="cr-chip">今日 <b>{{ store.stats?.today ?? 0 }}</b></span>
            <span class="cr-chip">已保存 <b>{{ store.stats?.kept ?? 0 }}</b></span>
          </div>
          <div v-if="gatingReason" class="cr-home-gating">{{ gatingReason }}</div>
        </div>

        <!-- 右：最近 3 条 -->
        <div class="cr-home-recent">
          <div v-if="recent.length === 0" class="cr-home-recent-empty">
            还没有录音。接上手机打一通电话试试，或先做一次自检。
          </div>
          <div
            v-for="r in recent"
            :key="r.id"
            class="cr-home-item"
            role="button"
            tabindex="0"
            @click="goList()"
            @keyup.enter="goList()"
          >
            <div class="cr-home-item-main">
              <span class="cr-home-item-who">
                {{ r.contact_name || r.number || '未知号码' }}
                <span class="cr-home-item-dev">· {{ deviceLabel(r.device_serial) }}</span>
              </span>
              <span class="cr-home-item-text">{{ asrPreview(r) }}</span>
            </div>
            <div class="cr-home-item-side">
              <span class="cr-home-item-time">{{ clockOf(r) }}</span>
              <el-tag size="small" :type="statusTag(r).type" effect="plain">{{ statusTag(r).text }}</el-tag>
            </div>
          </div>
        </div>
      </div>
    </template>
  </el-card>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { useCallRecordingsStore } from '../stores/callRecordings';
import { useDevicesStore } from '../stores/devices';
import MirrorModeControl from './MirrorModeControl.vue';

/**
 * 行型**从 bridge 签名推导**，而不是 import `../db/types` 里那份：
 * types.d.ts（穿 IPC 的全局声明）与 db/types.ts 是同形两套声明，
 * `asr_status`/`asr_attempts` 的可空性不一致，混用会逼出无意义的 cast。
 */
type BridgeRow = Awaited<ReturnType<typeof window.electronAPI.callAudioList>>['rows'][number];

/**
 * 首页「通话录音」待处理卡（契约 §5.2）。
 *
 * 只做展示与跳转：数据一律走 store（store.attach() 已在 App.vue 订阅后端事件，
 * finalized / asr-progress 会自动 refresh，本卡因此是响应式的）。
 * 「最近 3 条」刻意自己发一次 limit=3 的查询，不复用 store.rows——那是控制台页
 * 带筛选条件的分页列表，首页借用会互相污染。
 */
const props = withDefaults(defineProps<{ visible?: boolean }>(), { visible: false });
const emit = defineEmits<{ (e: 'navigate'): void; (e: 'settings'): void }>();

const store = useCallRecordingsStore();
// T11-C：别名映射单一出处（deviceOptions 的 label 已在 store 侧走 labelFor，含离线后缀）
const devicesStore = useDevicesStore();
const recent = ref<BridgeRow[]>([]);
const enabling = ref(false);
const now = ref(Date.now());
let tick: number | null = null;

const hasDevices = computed(() => (store.state?.devices?.length ?? 0) > 0);

/** 后端 gating 只在「录制中但被门禁挡住」时才需要教育用户，平时不打扰 */
const gatingReason = computed(() => {
  const g = store.state?.gating;
  if (!g || g.allowed) return '';
  if (g.reason === 'noKey') return '云端转写未配置 API Key，录音仍正常保存，转写已排队等待。';
  if (g.reason === 'noConsent') return '未勾选合规确认，云端转写不会上传任何音频。';
  if (g.reason === 'disabled') return '云端转写未开启，只录音不转写。';
  return '';
});

function deviceLabel(serial: string): string {
  // opt.label 已由 store 统一走 devicesStore.labelFor（别名 + 离线后缀），此处只转发；
  // 不在选项里的（如刚开播还没入历史）再按 别名 > recent 快照 device_name > 裸 serial 兜底。
  const opt = store.deviceOptions.find((d) => d.serial === serial);
  if (opt) return opt.label;
  const aliased = devicesStore.labelFor(serial);
  if (aliased !== serial) return aliased;
  return recent.value.find((r) => r.device_serial === serial)?.device_name || serial;
}

/** 已录时长 mm:ss（多手机逐路各自计时） */
function elapsed(startMs: number): string {
  const s = Math.max(0, Math.floor((now.value - startMs) / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function clockOf(r: BridgeRow): string {
  const d = new Date(r.call_start_ms);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(
    d.getHours(),
  ).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function asrPreview(r: BridgeRow): string {
  if (r.asr_status === 'running' || r.asr_status === 'queued') return '转写中…';
  if (r.asr_status === 'failed') return `转写失败：${(r.asr_error || '未知原因').slice(0, 20)}`;
  const text = (r.asr_text || '').replace(/\s+/g, ' ').trim();
  if (!text) return r.status === 'capturing' || r.status === 'captured' ? '录制中，尚未封存' : '暂无转写';
  return text.length > 20 ? `${text.slice(0, 20)}…` : text;
}

function statusTag(r: BridgeRow): { type: 'success' | 'warning' | 'danger' | 'info' | 'primary'; text: string } {
  if (r.status === 'capturing') return { type: 'primary', text: '录制中' };
  if (Number(r.truncated) === 1) return { type: 'danger', text: '可能不完整' };
  if (r.keep_decision === null || r.keep_decision === undefined)
    return { type: 'warning', text: r.asr_status === 'done' ? '待确认' : '待处理' };
  if (r.keep_decision === 0) return { type: 'info', text: '已丢弃' };
  return { type: 'success', text: r.case_id ? '已归案' : '已保存' };
}

async function loadRecent(): Promise<void> {
  try {
    const res = await window.electronAPI.callAudioList({ limit: 3, order: 'desc' });
    recent.value = res?.ok ? res.rows.slice(0, 3) : [];
  } catch {
    recent.value = [];
  }
}

async function refreshAll(): Promise<void> {
  await Promise.all([store.loadState(), store.loadStats(), loadRecent()]);
}

async function goPending(): Promise<void> {
  await store.showPending();
  emit('navigate');
}

function goList(): void {
  emit('navigate');
}

async function enableNow(): Promise<void> {
  enabling.value = true;
  try {
    const res = await store.updateSettings({ enabled: true });
    if (res.ok) {
      ElMessage.success('通话录音已开启');
      await refreshAll();
    } else {
      ElMessage.error(res.error || '开启失败');
    }
  } finally {
    enabling.value = false;
  }
}

// 只在真的在录时才走秒，避免首页常驻一个 1s 定时器空转
function ensureTick(): void {
  if (store.isRecording && tick === null) {
    tick = window.setInterval(() => {
      now.value = Date.now();
    }, 1000);
  } else if (!store.isRecording && tick !== null) {
    window.clearInterval(tick);
    tick = null;
  }
}

watch(() => store.isRecording, ensureTick);
/** 投影默认跟当前正在录音那台设备走（律师场景：看的是正在打电话的手机） */
const recordingSerial = computed<string | null>(() => store.activeList[0]?.serial ?? null);
watch(
  () => props.visible,
  (v) => {
    if (v) void refreshAll();
  },
);

onMounted(() => {
  void refreshAll();
  ensureTick();
});
onBeforeUnmount(() => {
  if (tick !== null) window.clearInterval(tick);
  tick = null;
});
</script>

<style scoped>
.cr-home {
  margin-top: 16px;
}
.cr-home-head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
}
.cr-home-mirror {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 0 10px;
  margin-bottom: 8px;
  border-top: 1px dashed #ebeef5;
  border-bottom: 1px dashed #ebeef5;
}
.cr-home-title {
  font-weight: 600;
  font-size: 14px;
}
.cr-home-rec {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: #f56c6c;
  font-size: 12px;
  flex-wrap: wrap;
}
.cr-home-rec-one {
  font-variant-numeric: tabular-nums;
}
.cr-home-rec-one + .cr-home-rec-one::before {
  content: '、';
}
.cr-home-warn {
  color: #e6a23c;
  font-size: 12px;
}
.cr-home-muted {
  color: #909399;
  font-size: 12px;
}
.cr-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #f56c6c;
  animation: cr-blink 1.2s infinite;
}
@keyframes cr-blink {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.25;
  }
}
.cr-home-alert {
  margin-bottom: 10px;
}
.cr-home-body {
  display: flex;
  gap: 20px;
  align-items: flex-start;
}
.cr-home-metrics {
  flex: 0 0 190px;
}
.cr-home-pending {
  display: flex;
  align-items: baseline;
  gap: 8px;
  cursor: pointer;
}
.cr-home-pending-value {
  font-size: 30px;
  font-weight: 700;
  line-height: 1;
  color: #e6a23c;
}
.cr-home-pending-label {
  font-size: 13px;
  color: #606266;
}
.cr-home-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 10px;
}
.cr-chip {
  font-size: 12px;
  color: #606266;
  background: #f4f4f5;
  border-radius: 3px;
  padding: 2px 6px;
}
.cr-chip.is-active {
  background: #ecf5ff;
  color: #409eff;
}
.cr-chip.is-bad {
  background: #fef0f0;
  color: #f56c6c;
}
.cr-home-gating {
  margin-top: 8px;
  font-size: 12px;
  color: #e6a23c;
}
.cr-home-recent {
  flex: 1;
  min-width: 0;
  border-left: 1px solid #ebeef5;
  padding-left: 20px;
}
.cr-home-recent-empty {
  color: #909399;
  font-size: 12px;
  padding: 12px 0;
}
.cr-home-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 0;
  border-bottom: 1px dashed #f0f2f5;
  cursor: pointer;
}
.cr-home-item:last-child {
  border-bottom: none;
}
.cr-home-item-main {
  min-width: 0;
  flex: 1;
}
.cr-home-item-who {
  font-size: 13px;
  color: #303133;
}
.cr-home-item-dev {
  color: #909399;
  font-size: 12px;
}
.cr-home-item-text {
  font-size: 12px;
  color: #606266;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cr-home-item-side {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
}
.cr-home-item-time {
  font-size: 12px;
  color: #909399;
}
.cr-home-guide {
  display: flex;
  gap: 14px;
  align-items: center;
}
.cr-home-guide-icon {
  font-size: 26px;
  width: 44px;
  height: 44px;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #f4f4f5;
  border-radius: 8px;
  flex: 0 0 auto;
}
.cr-home-guide-body {
  flex: 1;
  min-width: 0;
}
.cr-home-guide-title {
  font-size: 14px;
  font-weight: 600;
}
.cr-home-guide-sub,
.cr-home-guide-note {
  font-size: 12px;
  color: #909399;
  margin-top: 3px;
}
.cr-home-guide-actions {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 0 0 auto;
}
</style>
