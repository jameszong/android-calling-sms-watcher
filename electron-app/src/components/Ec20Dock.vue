<!--
  Ec20Dock（EC20 三栏化卡，2026-11-24）：EC20 常驻右侧第三栏（应用内 dock，
  非页面/非模态/非独立窗口）。由 App 按 ec20DockVisible 门禁挂载——已登记/已接
  模块才出现，「打开面板」入口聚焦/展开本栏。

  能力逐字承接旧 Ec20PanelPage：拨号/接听/拒接/挂断/终态结果条 + 短信编写发送
  + 状态/诊断（诊断区折叠）。所有文案/判定唯一出处 = rendererUtil/ec20Display +
  rendererUtil/ec20CallDisplay；组件零本地口径、零直调 IPC。
  诚实红线不变：不自动接听、不伪造可点性、不编造「录音中」、submitted 不升格
  delivered、不完整 IMEI。
-->
<template>
  <div class="ec20-dock">
    <!-- ===== 状态头（诊断并入：默认只显设备名+手机号+状态，ⓘ/chevron 展开诊断面板） ===== -->
    <div class="dock-header">
      <div class="dock-title-row">
        <span class="dock-title">EC20</span>
        <el-tag size="small" :type="stateType">{{ stateText }}</el-tag>
        <el-tooltip content="收起面板" placement="left">
          <el-button size="small" text class="dock-collapse" @click="emit('collapse')">«</el-button>
        </el-tooltip>
      </div>
      <div class="dock-sub">
        <span>{{ deviceLabel }}</span>
        <span class="mono">{{ phoneLabel }}</span>
        <el-tooltip :content="diagOpen ? '收起诊断' : '展开诊断'" placement="top">
          <el-button
            size="small"
            text
            class="dock-diag-toggle-btn"
            :aria-expanded="diagOpen"
            aria-label="诊断信息"
            @click="diagOpen = !diagOpen"
          >
            <el-icon><InfoFilled /></el-icon>
            <el-icon class="dock-diag-chevron" :class="{ 'is-open': diagOpen }"><ArrowDown /></el-icon>
          </el-button>
        </el-tooltip>
      </div>
      <div class="dock-signal">
        <span>信号 {{ ec20SignalText(status?.signal ?? null, status?.signalDbm ?? null) }}</span>
        <span>{{ ec20RegistrationLabel(status?.registration ?? null) }}</span>
        <span>{{ status?.operator ?? '' }}</span>
      </div>

      <!-- 诊断面板：并入头区折叠（不再占底部独立 section） -->
      <template v-if="diagOpen">
        <div class="dock-diag-grid">
          <span class="dock-diag-k">SIM</span><span>{{ status?.sim ?? '未读取' }}</span>
          <span class="dock-diag-k">模块识别（尾号）</span><span class="mono">{{ status?.imeiMasked ?? '—' }}</span>
          <span class="dock-diag-k">本机号码</span><span>{{ status?.phone ?? '—' }}</span>
          <span class="dock-diag-k">AT 口</span><span>{{ status?.atPort ?? '—' }}</span>
          <span class="dock-diag-k">固件</span><span>{{ status?.firmware ?? '—' }}</span>
        </div>
        <div class="caps-row">
          <el-tooltip v-for="t in ec20CapabilityTags()" :key="t.key" :content="t.tooltip" placement="top">
            <el-tag size="small" :type="t.type" class="cap-tag">{{ t.text }}</el-tag>
          </el-tooltip>
        </div>
        <el-button size="small" :loading="reconnecting" class="dock-reconnect" @click="reconnect">重连模块</el-button>
        <div v-if="status?.lastError" class="dock-diag-error">最近错误：{{ status.lastError }}</div>
      </template>
    </div>

    <el-alert
      v-if="store.lastError"
      :title="store.lastError"
      type="warning"
      show-icon
      :closable="false"
      class="dock-alert"
    />

    <!-- ===== 通话 ===== -->
    <div class="dock-section">
      <div class="dock-section-head">
        <span>通话</span>
        <el-tag size="small" :type="callPhaseType">{{ callPhaseText }}</el-tag>
      </div>

      <!-- incoming：来电（接听/拒接，不自动接听） -->
      <el-alert
        v-if="callState?.phase === 'incoming'"
        type="warning"
        show-icon
        :closable="false"
        class="dock-call-banner"
      >
        <template #title>
          <div class="dock-call-banner-row">
            <span class="dock-call-number">{{ callBanner.title }}</span>
          </div>
          <div class="dock-call-actions">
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
          </div>
        </template>
      </el-alert>

      <!-- active/dialing/answering：通话状态 + 挂断 -->
      <div v-else-if="callState && callState.phase !== 'idle'" class="dock-call-active">
        <div class="dock-call-active-row">
          <span class="dock-call-number">{{ callDisplayNumber }}</span>
          <span v-if="callDuration" class="mono">{{ callDuration }}</span>
        </div>
        <div class="dock-call-meta">
          <span>音频：{{ callAudioText }}</span>
          <span>录音：{{ callRecordingText }}</span>
        </div>
        <div class="dock-call-actions">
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

      <!-- callState 未达 → 中性「检测中」 -->
      <div v-else-if="callState === null" class="dock-call-loading">通话状态检测中…</div>

      <!-- idle：拨号盘 + 终态结果条 -->
      <div v-else class="dock-call-idle">
        <el-alert
          v-if="terminalResult"
          :type="terminalResultType"
          :closable="false"
          show-icon
          class="dock-terminal"
        >
          <template #title>
            <div class="dock-terminal-row">
              <span>{{ terminalResult.text }}</span>
              <el-button size="small" link type="info" @click="onDismissTerminal">知道了</el-button>
            </div>
          </template>
        </el-alert>
        <div class="dock-dial">
          <el-input
            v-model="dialNumber"
            placeholder="号码（紧急号禁用）"
            clearable
            size="small"
            @keyup.enter="onDial"
          />
          <el-tooltip :content="dialDisabledReason" :disabled="callButtons.dial.enabled && !dialValidationMsg" placement="top">
            <span>
              <el-button
                type="primary"
                size="small"
                :loading="callActionBusy === 'dial'"
                :disabled="!callButtons.dial.enabled || !!dialValidationMsg || callActionBusy !== null"
                @click="onDial"
              >拨打</el-button>
            </span>
          </el-tooltip>
        </div>
        <div v-if="dialValidationMsg" class="dock-validation" aria-live="polite" role="status">
          {{ dialValidationMsg }}
        </div>
        <!-- P2 修复（三栏化卡评审）：idle 恢复端点诚实说明——首期无显式端点选择
             UI，文案唯一出处 ec20CallAudioEndpointNote，绝不编造设备列表。
             2026-11-24 起折叠为 ⓘ 图标 + tooltip（不占段落，键盘可聚焦）。 -->
        <el-tooltip :content="audioEndpointNote" placement="top" :enterable="false">
          <el-icon class="dock-info-icon" tabindex="0" role="img" aria-label="音频端点说明">
            <InfoFilled />
          </el-icon>
        </el-tooltip>
      </div>

      <el-alert
        v-if="callLastError"
        type="error"
        show-icon
        :closable="false"
        :title="callLastError"
        class="dock-alert"
      />
    </div>

    <!-- ===== 短信 ===== -->
    <div class="dock-section">
      <div class="dock-section-head">
        <span>短信</span>
        <el-button size="small" link type="primary" @click="emit('navigate-sms')">{{ smsHistoryLabel }}</el-button>
      </div>
      <el-input
        v-model="smsForm.destination"
        placeholder="收件号码"
        clearable
        size="small"
        class="dock-sms-dest"
      />
      <el-input
        v-model="smsForm.text"
        type="textarea"
        :rows="3"
        placeholder="短信内容（长短信自动分段）"
        size="small"
      />
      <div class="dock-sms-foot">
        <span class="dock-char-count">{{ smsForm.text.length }} 字</span>
        <el-button type="primary" size="small" :loading="sending" :disabled="!canSend" @click="send">发送</el-button>
      </div>
      <div v-if="validationMsg" class="dock-validation" aria-live="polite" role="status">{{ validationMsg }}</div>
      <el-alert
        v-if="sendResult"
        :type="sendResult.ok ? 'success' : 'error'"
        :closable="false"
        show-icon
        :title="sendResultText"
        class="dock-alert"
      />
    </div>

  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { ArrowDown, InfoFilled } from '@element-plus/icons-vue';
import { useEc20Store } from '../stores/ec20';
import {
  ec20ActiveDeviceLabel,
  ec20CapabilityTags,
  ec20DockPhoneLabel,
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
  /** 跳短信记录页（无号码预筛能力——不带号码参数，不谎述预填）。 */
  (e: 'navigate-sms'): void;
  /** 收起 dock（App 属主决定收纳形态）。 */
  (e: 'collapse'): void;
}>();

const store = useEc20Store();

const status = computed(() => store.status);
const stateText = computed(() => (status.value ? ec20StateLabel(status.value.state) : '检测中'));
const stateType = computed(() => (status.value ? ec20StateTagType(status.value.state) : 'info'));
const deviceLabel = computed(() => ec20ActiveDeviceLabel(status.value, store.devices));
const phoneLabel = computed(() => ec20DockPhoneLabel(status.value?.phone));
const gate = computed(() => ec20OpenPanelGate(status.value));

// ---------------- 通话（与面板同口径，唯一出处 ec20CallDisplay） ----------------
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
// P2 修复（三栏化卡评审）：拨号键同时受模块门禁收紧——模块未 ready 时禁用
// 并给真实原因（gate=ec20OpenPanelGate 投影，与「打开面板」同一门禁口径，
// 绝不伪造可点性）；gate 只收紧 dial，不松 phase 门禁。
const callButtons = computed(() => ec20CallButtons(callState.value ?? CALL_STATE_FALLBACK, gate.value));
const callBanner = computed(() => ec20CallBannerView(callState.value ?? CALL_STATE_FALLBACK));
const terminalResult = computed(() => ec20CallTerminalResultView(callState.value ?? CALL_STATE_FALLBACK));
const terminalResultType = computed(() => {
  const s = terminalResult.value?.status;
  if (s === 'ended') return 'info';
  if (s === 'missed' || s === 'rejected') return 'warning';
  return 'error';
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
// idle 端点说明（唯一出处；首期无显式端点选择 UI，绝不编造设备列表）
const audioEndpointNote = ec20CallAudioEndpointNote();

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

// ---------------- 诊断（折叠） ----------------
const diagOpen = ref(false);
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

onMounted(() => {
  store.start();
  store.startCallPoll();
  tickTimer = setInterval(() => {
    nowTick.value = Date.now();
  }, 1000);
});
onBeforeUnmount(() => {
  // 状态轮询无引用计数（App 挂载时先 start，dock 的 start 只是幂等 no-op）——
  // dock 卸载不得停它，否则 App 的 dock 可见性/设备卡快照断更。
  // 通话轮询有引用计数：本组件 -1，App 仍持有一路（来电横幅轮询不受影响）。
  store.stopCallPoll();
  if (tickTimer !== null) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
});
</script>

<style scoped>
.ec20-dock {
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 13px;
}
.dock-header {
  border-bottom: 1px solid var(--el-border-color-light);
  padding-bottom: 8px;
}
.dock-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.dock-title {
  font-weight: 700;
  font-size: 15px;
}
.dock-collapse {
  margin-left: auto;
  font-size: 16px;
  padding: 0 6px;
}
.dock-sub {
  margin-top: 4px;
  color: var(--el-text-color-regular);
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.dock-signal {
  margin-top: 2px;
  display: flex;
  gap: 10px;
  color: var(--el-text-color-secondary);
  font-size: 12px;
  flex-wrap: wrap;
}
.dock-section {
  border-bottom: 1px solid var(--el-border-color-lighter);
  padding-bottom: 10px;
}
.dock-section:last-child {
  border-bottom: none;
}
.dock-section-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-weight: 600;
  margin-bottom: 6px;
}
.dock-alert {
  margin-top: 8px;
}
.dock-call-banner-row {
  margin-bottom: 6px;
}
.dock-call-number {
  font-weight: 600;
}
.dock-call-actions {
  display: inline-flex;
  gap: 8px;
}
.dock-call-active-row {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 4px;
}
.dock-call-meta {
  font-size: 12px;
  color: var(--el-text-color-secondary);
  display: flex;
  gap: 12px;
  margin-bottom: 6px;
}
.dock-call-loading {
  font-size: 13px;
  color: var(--el-text-color-secondary);
}
.dock-terminal {
  margin-bottom: 8px;
}
.dock-terminal-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dock-dial {
  display: flex;
  gap: 6px;
}
.dock-validation {
  margin-top: 4px;
  font-size: 12px;
  color: var(--el-color-warning);
}
.dock-info-icon {
  margin-top: 6px;
  font-size: 14px;
  color: var(--el-text-color-secondary);
  cursor: default;
  vertical-align: middle;
}
.dock-info-icon:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 2px;
  border-radius: 2px;
}
.dock-sms-dest {
  margin-bottom: 6px;
}
.dock-sms-foot {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-top: 6px;
}
.dock-char-count {
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
.dock-diag-toggle-btn {
  margin-left: auto;
  padding: 0 4px;
}
.dock-diag-chevron {
  transition: transform 0.2s;
}
.dock-diag-chevron.is-open {
  transform: rotate(180deg);
}
.dock-diag-grid {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 4px 10px;
  font-size: 12px;
  margin-bottom: 8px;
}
.dock-diag-k {
  color: var(--el-text-color-secondary);
}
.dock-diag-error {
  margin-top: 6px;
  font-size: 12px;
  color: var(--el-color-danger);
}
.caps-row {
  margin-bottom: 8px;
}
.cap-tag {
  margin: 0 6px 2px 0;
}
.dock-reconnect {
  margin-top: 2px;
}
.mono {
  font-family: var(--el-font-family-monospace, monospace);
}
</style>
