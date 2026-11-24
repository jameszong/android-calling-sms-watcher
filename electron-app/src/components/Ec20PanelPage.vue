<!--
  Ec20PanelPage（P1-U1，2026-11-23；P1-S3b 2026-11-24 扩通话区）：EC20 全页面板
  （应用内工作区，非模态/非独立窗口）。需求评审 P0-4 定案：应用内全页工作区 +
  全局来电横幅；本页不叫「投影」。

  本卡范围：状态/诊断区 + 短信编写发送 + 通话控制（拨号/来电/通话中/终态）。

  发送口径：ec20:smsSend 信封原样转发；submitted → 「已提交」（+CDS 未接，
  绝不伪造「已送达」）；failed → error 原文。文案唯一出处 rendererUtil/ec20Display。
  「短信记录」入口跳短信记录页（该页无号码预筛能力——P1-2 评审后只切 tab、
  不夹带号码，不谎称「最近短信(<number>)」预填）。

  通话口径（S3b）：ec20:callState 快照驱动四态（idle 拨号盘 / incoming 横幅 /
  dialing·answering·active 通话中 / 终态失败如实给原因）；按钮可点性走
  ec20CallDisplay.ec20CallButtons（唯一出处）——不自动接听、不伪造可点性、
  不编造「录音中」。audio/recording 状态原样透出（audio failed 如实标）。
-->
<template>
  <div class="ec20-panel">
    <div class="page-header">
      <h2>EC20 面板（无屏幕）</h2>
      <el-tag size="small" :type="stateType">{{ stateText }}</el-tag>
    </div>

    <el-alert
      v-if="store.lastError"
      :title="store.lastError"
      type="warning"
      show-icon
      :closable="false"
      style="margin-bottom: 12px;"
    />

    <!-- ===== 状态 / 诊断 ===== -->
    <el-card shadow="never" class="panel-section">
      <template #header>
        <div class="section-header">
          <span>状态与诊断</span>
          <el-button size="small" :loading="reconnecting" @click="reconnect">重连模块</el-button>
        </div>
      </template>
      <el-descriptions :column="3" size="small" border>
        <el-descriptions-item label="设备">{{ deviceLabel }}</el-descriptions-item>
        <el-descriptions-item label="IMEI"><span class="mono">{{ status?.imeiMasked ?? '—' }}</span></el-descriptions-item>
        <el-descriptions-item label="本机号码">{{ status?.phone ?? '—' }}</el-descriptions-item>
        <el-descriptions-item label="SIM">{{ status?.sim ?? '未读取' }}</el-descriptions-item>
        <el-descriptions-item label="运营商">{{ status?.operator ?? '—' }}</el-descriptions-item>
        <el-descriptions-item label="信号">{{ ec20SignalText(status?.signal ?? null, status?.signalDbm ?? null) }}</el-descriptions-item>
        <el-descriptions-item label="网络注册">{{ ec20RegistrationLabel(status?.registration ?? null) }}</el-descriptions-item>
        <el-descriptions-item label="AT 口">{{ status?.atPort ?? '—' }}</el-descriptions-item>
        <el-descriptions-item label="固件">{{ status?.firmware ?? '—' }}</el-descriptions-item>
      </el-descriptions>
      <div v-if="status?.lastError" class="diag-error">最近错误：{{ status.lastError }}</div>
      <div class="caps-row">
        <el-tooltip v-for="t in ec20CapabilityTags()" :key="t.key" :content="t.tooltip" placement="top">
          <el-tag size="small" :type="t.type" class="cap-tag">{{ t.text }}</el-tag>
        </el-tooltip>
      </div>
    </el-card>

    <!-- ===== 通话 ===== -->
    <el-card shadow="never" class="panel-section">
      <template #header>
        <div class="section-header">
          <span>通话</span>
          <el-tag size="small" :type="callPhaseType">{{ callPhaseText }}</el-tag>
        </div>
      </template>

      <!-- incoming：来电横幅（面板内） -->
      <el-alert
        v-if="callState?.phase === 'incoming'"
        type="warning"
        show-icon
        :closable="false"
        class="call-banner"
      >
        <template #title>
          <div class="call-banner-row">
            <span class="call-banner-number">{{ callBanner.title }}</span>
            <span class="call-banner-actions">
              <el-tooltip :content="callButtons.answer.reason" :disabled="callButtons.answer.enabled" placement="top">
                <span>
                  <el-button
                    type="success"
                    size="small"
                    :loading="callActionBusy === 'answer'"
                    :disabled="!callButtons.answer.enabled || callActionBusy !== null"
                    @click="onAnswer"
                  >接听</el-button>
                </span>
              </el-tooltip>
              <el-tooltip :content="callButtons.reject.reason" :disabled="callButtons.reject.enabled" placement="top">
                <span>
                  <el-button
                    type="danger"
                    size="small"
                    :loading="callActionBusy === 'reject'"
                    :disabled="!callButtons.reject.enabled || callActionBusy !== null"
                    @click="onReject"
                  >拒接</el-button>
                </span>
              </el-tooltip>
            </span>
          </div>
        </template>
      </el-alert>

      <!-- active/dialing/answering：通话状态 + 挂断 -->
      <div v-else-if="callState && callState.phase !== 'idle'" class="call-active">
        <div class="call-active-row">
          <span class="call-active-number">{{ callDisplayNumber }}</span>
          <el-tag size="small" :type="callPhaseType">{{ callPhaseText }}</el-tag>
          <span v-if="callDuration" class="call-duration mono">{{ callDuration }}</span>
        </div>
        <div class="call-active-meta">
          <span>音频：{{ callAudioText }}</span>
          <span>录音：{{ callRecordingText }}</span>
        </div>
        <div class="call-active-actions">
          <el-tooltip :content="callButtons.hangup.reason" :disabled="callButtons.hangup.enabled" placement="top">
            <span>
              <el-button
                type="danger"
                size="small"
                :loading="callActionBusy === 'hangup'"
                :disabled="!callButtons.hangup.enabled || callActionBusy !== null"
                @click="onHangup"
              >挂断</el-button>
            </span>
          </el-tooltip>
        </div>
      </div>

      <!-- callState 未达（首次轮询未返回）→ 中性「检测中」，不冒 idle 拨号盘 -->
      <div v-else-if="callState === null" class="call-loading">
        <span class="call-loading-text">通话状态检测中…</span>
      </div>

      <!-- idle：拨号盘 + 上一条通话终态（如实：busy=对方忙/missed=未接…） -->
      <div v-else class="call-idle">
        <el-alert
          v-if="terminalResult"
          :type="terminalResultType"
          :closable="false"
          show-icon
          class="call-terminal"
        >
          <template #title>
            <div class="call-terminal-row">
              <span class="call-terminal-label">上一条通话：{{ terminalResult.label }}</span>
              <el-button size="small" link type="info" @click="onDismissTerminal">知道了</el-button>
            </div>
          </template>
        </el-alert>
        <div class="dial-row">
          <el-input
            v-model="dialNumber"
            placeholder="手机号 / +国际号（紧急号码禁用）"
            clearable
            style="max-width: 260px;"
            @keyup.enter="onDial"
          />
          <el-tooltip :content="dialDisabledReason" :disabled="callButtons.dial.enabled && !dialValidationMsg" placement="top">
            <span>
              <el-button
                type="primary"
                :loading="callActionBusy === 'dial'"
                :disabled="!callButtons.dial.enabled || !!dialValidationMsg || callActionBusy !== null"
                @click="onDial"
              >拨打</el-button>
            </span>
          </el-tooltip>
        </div>
        <div v-if="dialValidationMsg" class="validation-msg" aria-live="polite" role="status">
          {{ dialValidationMsg }}
        </div>
        <div class="audio-note">{{ audioEndpointNote }}</div>
      </div>

      <!-- lastError / 终态原因：如实透出 -->
      <el-alert
        v-if="callLastError"
        type="error"
        show-icon
        :closable="false"
        :title="callLastError"
        style="margin-top: 8px;"
      />
    </el-card>

    <!-- ===== 短信 ===== -->
    <el-card shadow="never" class="panel-section">
      <template #header>
        <div class="section-header">
          <span>发送短信</span>
          <el-button size="small" link type="primary" @click="openSmsHistory">
            {{ smsHistoryLabel }}
          </el-button>
        </div>
      </template>
      <el-form label-width="80px" size="small" @submit.prevent>
        <el-form-item label="收件人">
          <el-input
            v-model="smsForm.destination"
            placeholder="手机号 / +国际号（紧急号码禁用）"
            clearable
            style="max-width: 320px;"
          />
        </el-form-item>
        <el-form-item label="正文">
          <el-input
            v-model="smsForm.text"
            type="textarea"
            :rows="4"
            placeholder="短信内容（长短信自动分段）"
            style="max-width: 560px;"
          />
          <div class="char-count">{{ smsForm.text.length }} 字</div>
        </el-form-item>
        <el-form-item>
          <el-button type="primary" :loading="sending" :disabled="!canSend" @click="send">
            发送
          </el-button>
          <span v-if="validationMsg" class="validation-msg" aria-live="polite" role="status">{{ validationMsg }}</span>
        </el-form-item>
      </el-form>
      <el-alert
        v-if="sendResult"
        :type="sendResult.ok ? 'success' : 'error'"
        :closable="false"
        show-icon
        :title="sendResultText"
        style="margin-top: 8px;"
      />
    </el-card>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { useEc20Store } from '../stores/ec20';
import {
  ec20ActiveDeviceLabel,
  ec20CapabilityTags,
  ec20OpenPanelGate,
  ec20RegistrationLabel,
  ec20SignalText,
  ec20SmsHistoryLabel,
  ec20SmsSendResultText,
  ec20SmsValidationMessage,
  ec20StateLabel,
  ec20StateTagType,
  type Ec20SmsSendResult,
} from '../rendererUtil/ec20Display';
import {
  ec20CallAudioEndpointNote,
  ec20CallAudioLabel,
  ec20CallBannerView,
  ec20CallButtons,
  ec20CallDialValidationMessage,
  ec20CallDurationText,
  ec20CallLastErrorText,
  ec20CallPhaseLabel,
  ec20CallRecordingLabel,
  ec20CallTerminalResultView,
  type Ec20CallStateViewLike,
} from '../rendererUtil/ec20CallDisplay';

const emit = defineEmits<{
  /** 跳短信记录页（无号码预筛能力——P1-2 评审：不带号码参数，不谎述预填）。 */
  (e: 'navigate-sms'): void;
}>();

const store = useEc20Store();

// 当前快照：null = 首拉未达（如实标「检测中」，不伪装 absent——评审核查 P2）；
// 服务缺席后返回合法 status（state=absent/stopped）无需兜底
const status = computed(() => store.status);

/** 状态标签：快照未达如实「检测中」（不谎称未检测到模块） */
const stateText = computed(() => (status.value ? ec20StateLabel(status.value.state) : '检测中'));
const stateType = computed(() => (status.value ? ec20StateTagType(status.value.state) : 'info'));

// 设备列标签：唯一出处 ec20ActiveDeviceLabel（status 优先，不拿 devices[0] 顶包）
const deviceLabel = computed(() => ec20ActiveDeviceLabel(status.value, store.devices));

const gate = computed(() => ec20OpenPanelGate(status.value));

// ---------------- 通话（S3b） ----------------
const callState = computed(() => store.callState);
const CALL_STATE_FALLBACK: Ec20CallStateViewLike = {
  phase: 'idle',
  callId: null,
  callStatus: null,
  direction: null,
  number: null,
  startedAtMs: null,
  audio: 'off',
  recording: false,
  lastError: null,
};
const callButtons = computed(() => ec20CallButtons(callState.value ?? CALL_STATE_FALLBACK));
// 面板内来电横幅文案唯一出处 = ec20CallBannerView（与 App 顶部横幅同函数）；
// 方向守卫在内：phase=incoming 但 direction≠呼入 → visible=false（模板已按
// phase 分支渲染，这里仍消费同一投影，绝不手拼「来电 XXX」）。
const callBanner = computed(() => ec20CallBannerView(callState.value ?? CALL_STATE_FALLBACK));
// 上一条通话终态（idle+terminalStatus 才有值；进行态/无终态=null）。
const terminalResult = computed(() => ec20CallTerminalResultView(callState.value ?? CALL_STATE_FALLBACK));
const terminalResultType = computed(() => {
  const s = terminalResult.value?.status;
  if (s === 'ended') return 'info';
  if (s === 'missed' || s === 'rejected') return 'warning';
  return 'error'; // failed/busy/no_answer：未如愿接通，如实标非成功
});
const callPhaseText = computed(() =>
  callState.value ? ec20CallPhaseLabel(callState.value.phase) : '检测中',
);
const callPhaseType = computed(() => {
  const p = callState.value?.phase;
  if (p === 'active') return 'success';
  if (p === 'incoming') return 'warning';
  if (p === 'dialing' || p === 'answering') return 'primary';
  return 'info';
});
const callDisplayNumber = computed(() => (callState.value?.number ?? '').trim() || '未知号码');
const callAudioText = computed(() => ec20CallAudioLabel(callState.value?.audio ?? 'off'));
const callRecordingText = computed(() => ec20CallRecordingLabel(callState.value?.recording ?? false));
const callLastError = computed(() => (callState.value ? ec20CallLastErrorText(callState.value) : ''));
const audioEndpointNote = ec20CallAudioEndpointNote();

// 滚动表盘：active/dialing/answering/incoming 期间每秒重算（仅本组件本地 tick）
const nowTick = ref(Date.now());
let tickTimer: ReturnType<typeof setInterval> | null = null;
const callDuration = computed(() => {
  const st = callState.value;
  if (!st || st.phase === 'idle' || st.startedAtMs == null) return '';
  return ec20CallDurationText(st.startedAtMs, nowTick.value);
});

const dialNumber = ref('');
const dialValidationMsg = computed(() => ec20CallDialValidationMessage(dialNumber.value.trim()));
const dialDisabledReason = computed(() => {
  if (!callButtons.value.dial.enabled) return callButtons.value.dial.reason;
  return dialValidationMsg.value ?? '';
});

type CallActionKind = 'dial' | 'answer' | 'reject' | 'hangup';
const callActionBusy = ref<CallActionKind | null>(null);

async function runCallAction(kind: CallActionKind, fn: () => Promise<{ ok: boolean; error?: string }>): Promise<void> {
  if (callActionBusy.value !== null) return;
  callActionBusy.value = kind;
  try {
    const r = await fn();
    if (!r.ok) ElMessage.warning(r.error || '操作失败');
  } finally {
    callActionBusy.value = null;
  }
}

function onDial(): void {
  const msg = dialValidationMsg.value;
  if (msg) {
    ElMessage.warning(msg);
    return;
  }
  void runCallAction('dial', () => store.dial({ number: dialNumber.value.trim() }));
}
function onAnswer(): void {
  void runCallAction('answer', () => store.answer());
}
function onReject(): void {
  void runCallAction('reject', () => store.reject());
}
function onHangup(): void {
  void runCallAction('hangup', () => store.hangup());
}
// 终态结果条「知道了」：本地关闭（后端终态跨 idle 保留，下通电话才清；
// 关闭标记按 endMs 键控，轮询不会把它复活——store 单一出处）。
function onDismissTerminal(): void {
  store.dismissCallTerminal();
}

// ---------------- 短信 ----------------
const smsForm = reactive({ destination: '', text: '' });
const sending = ref(false);
const sendResult = ref<Ec20SmsSendResult | null>(null);

const validationMsg = computed(() =>
  ec20SmsValidationMessage({ destination: smsForm.destination.trim(), text: smsForm.text }),
);
const canSend = computed(() => gate.value.enabled && validationMsg.value === null && !sending.value);
const sendResultText = computed(() => (sendResult.value ? ec20SmsSendResultText(sendResult.value) : ''));

async function send(): Promise<void> {
  const msg = validationMsg.value;
  if (msg) {
    ElMessage.warning(msg);
    return;
  }
  sending.value = true;
  sendResult.value = null;
  try {
    const r = await store.sendSms({ destination: smsForm.destination.trim(), text: smsForm.text });
    sendResult.value = r;
    if (r.ok) smsForm.text = '';
  } finally {
    sending.value = false;
  }
}

const reconnecting = ref(false);
async function reconnect(): Promise<void> {
  reconnecting.value = true;
  try {
    const r = await store.reconnect();
    if (r.ok) ElMessage.success('EC20 已重新连接');
    else ElMessage.warning(r.error || '重连失败');
  } finally {
    reconnecting.value = false;
  }
}

const smsHistoryLabel = ec20SmsHistoryLabel();
function openSmsHistory(): void {
  emit('navigate-sms');
}

onMounted(() => {
  store.start();
  store.startCallPoll();
  tickTimer = setInterval(() => {
    nowTick.value = Date.now();
  }, 1000);
});
onBeforeUnmount(() => {
  store.stop();
  store.stopCallPoll();
  if (tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
});
</script>

<style scoped>
.ec20-panel {
  max-width: 980px;
}
.page-header {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
}
.page-header h2 {
  margin: 0;
  font-size: 18px;
}
.panel-section {
  margin-bottom: 14px;
}
.section-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.caps-row {
  margin-top: 10px;
}
.cap-tag {
  margin: 0 6px 2px 0;
}
.diag-error {
  margin-top: 8px;
  font-size: 12px;
  color: var(--el-color-danger);
}
.char-count {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  margin-top: 4px;
}
.validation-msg {
  margin-left: 10px;
  font-size: 12px;
  color: var(--el-color-warning);
}
.mono {
  font-family: var(--el-font-family-monospace, monospace);
}
/* ===== 通话区（S3b） ===== */
.call-banner {
  margin-bottom: 0;
}
.call-banner-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
}
.call-banner-number {
  font-weight: 600;
}
.call-banner-actions {
  display: inline-flex;
  gap: 8px;
}
.call-active-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 6px;
}
.call-active-number {
  font-weight: 600;
  font-size: 15px;
}
.call-duration {
  color: var(--el-text-color-secondary);
  font-size: 14px;
}
.call-active-meta {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  display: flex;
  gap: 16px;
  margin-bottom: 8px;
}
.call-active-actions {
  display: flex;
  gap: 8px;
}
.call-loading {
  padding: 8px 0;
}
.call-loading-text {
  font-size: 13px;
  color: var(--el-text-color-secondary);
}
.call-terminal {
  margin-bottom: 10px;
}
.call-terminal-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.call-terminal-label {
  font-weight: 600;
}
.dial-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.audio-note {
  margin-top: 8px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
  line-height: 1.5;
}
</style>
