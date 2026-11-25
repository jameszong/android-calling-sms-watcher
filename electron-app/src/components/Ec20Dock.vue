<!--
  Ec20Dock（EC20 三栏化卡，2026-11-24；2026-11-25 浮层化改版后挂 Ec20Window
  standalone）：EC20 能力面板本体（拨号/接听/短信/诊断）。原 App 常驻第三栏
  已摘净——现在唯一宿主是独立 EC20 窗口（?ec20Window=1 → Ec20Window 根）；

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
        <el-tooltip v-if="!standalone" content="收起面板" placement="left">
          <el-button size="small" text class="dock-collapse" @click="emit('collapse')">«</el-button>
        </el-tooltip>
      </div>
      <div class="dock-sub">
        <span>{{ deviceLabel }}</span>
        <el-tooltip content="给 EC20 设备改名（与手机别名一样）" placement="top">
          <el-button
            size="small"
            text
            class="dock-rename-btn"
            :disabled="!gate.enabled"
            aria-label="重命名 EC20 设备"
            @click="openRename"
          >
            <el-icon><EditPen /></el-icon>
          </el-button>
        </el-tooltip>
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
      <!-- EC20-U2：设备身份 ≠ SIM 号码。头区设备槽改述「EC20 设备 <tail>」
           （唯一出处 ec20DockDeviceIdentityLabel），手机号槽 = status.phone 单一有效源
           （ec20DockPhoneLabel；后端 resolveEffectivePhone 已合并 CNUM+SIM 手工档案）
           ——防把模块 IMEI 尾号误读为手机号尾号。 -->
      <div class="dock-signal">
        <!-- 信号格条（4 级 + 未知灰），tooltip 保留原始值 -->
        <el-tooltip :content="signalView.tooltip" placement="top">
          <span class="dock-signal-icon" role="img" :aria-label="signalView.tooltip">
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <rect
                v-for="i in 4"
                :key="i"
                :x="(i - 1) * 4 + 1"
                :y="14 - i * 3"
                width="3"
                :height="i * 3"
                rx="0.5"
                :fill="i <= signalView.filled ? signalColor : '#dcdfe6'"
              />
            </svg>
            <span class="dock-signal-label">{{ signalView.label }}</span>
          </span>
        </el-tooltip>
        <!-- 注册态指示点（实心=已注册可视）+ 标签 -->
        <el-tooltip :content="regDot.label" placement="top">
          <span class="dock-reg-dot" role="img" :aria-label="`注册状态：${regDot.label}`">
            <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
              <circle
                cx="4"
                cy="4"
                r="3"
                :fill="regDot.filled ? regColor : 'none'"
                :stroke="regColor"
                stroke-width="1.5"
              />
            </svg>
            <span class="dock-reg-label">{{ regDot.label }}</span>
          </span>
        </el-tooltip>
        <!-- 运营商徽标（中性 SVG，无商标） -->
        <el-tooltip :content="opBadge.tooltip" placement="top">
          <span class="dock-op-badge" role="img" :aria-label="`运营商：${opBadge.label}`">
            <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
              <rect x="1" y="1" width="12" height="12" rx="2" fill="none" :stroke="opBadgeColor" stroke-width="1.5" />
              <text
                x="7"
                y="9.5"
                text-anchor="middle"
                font-size="7"
                font-weight="700"
                :fill="opBadgeColor"
              >{{ opBadgeMonogram }}</text>
            </svg>
            <span class="dock-op-label">{{ opBadge.label }}</span>
          </span>
        </el-tooltip>
      </div>
      <!-- SIM 手工号（绑当前 SIM，非模块 IMEI）：编辑器在头区手机号旁 -->
      <div v-if="simEditor.enabled" class="dock-sim-phone">
        <span class="dock-sim-label">本机号码</span>
        <span class="dock-sim-identity mono">{{ simEditor.maskedIdentity }}</span>
        <el-tag v-if="simEditor.phoneSource === 'cnum'" size="small" type="success" class="dock-sim-src">CNUM</el-tag>
        <el-tag v-else-if="simEditor.phoneSource === 'sim-manual'" size="small" type="info" class="dock-sim-src">手动</el-tag>
        <el-input
          v-model="simPhoneDraft"
          size="small"
          class="dock-sim-input"
          placeholder="SIM 未提供时手动填写"
          aria-label="本机号码（绑定当前 SIM）"
          clearable
          :disabled="!simEditor.enabled"
          @keyup.enter="onSimPhoneSave"
        />
        <el-button size="small" text :loading="simPhoneSaving" @click="onSimPhoneSave">保存</el-button>
      </div>
      <div v-else-if="simEditor.disableReason" class="dock-sim-phone dock-sim-disabled">
        <span class="dock-sim-label">本机号码</span>
        <span class="dock-sim-disabled-reason">{{ simEditor.disableReason }}</span>
      </div>

      <!-- 诊断面板：并入头区折叠（不再占底部独立 section） -->
      <template v-if="diagOpen">
        <div class="dock-diag-grid">
          <span class="dock-diag-k">SIM</span><span>{{ status?.sim ?? '未读取' }}</span>
          <span class="dock-diag-k">模块标识（尾号）</span><span class="mono">{{ status?.imeiMasked ?? '—' }}</span>
          <span class="dock-diag-k">本机号码</span><span>{{ status?.phone ?? '—' }}</span>
          <span class="dock-diag-k">信号 CSQ</span><span>{{ status?.signal ?? '—' }}{{ status?.signalDbm != null ? ` (${status.signalDbm} dBm)` : '' }}</span>
          <span class="dock-diag-k">运营商</span><span>{{ status?.operator ?? '—' }}</span>
          <span class="dock-diag-k">注册态</span><span>{{ status?.registration ?? '—' }}（stat={{ status?.registrationStat ?? '—' }}）</span>
          <span class="dock-diag-k">AT 口</span><span>{{ status?.atPort ?? '—' }}</span>
          <span class="dock-diag-k">固件</span><span>{{ status?.firmware ?? '—' }}</span>
        </div>

        <!-- EC20-U2：宿主音频端点显式选择（修复「有 N 个非默认宿主麦克风端点，
             拒绝猜测」拨号/接听失败）。候选=非默认且非 EC20 端点（唯一出处
             ec20HostAudioOptions）；选 ''=未选择 可持久（回退主进程「唯一候选」
             自动选择口径）。设置键 ec20_host_mic/ec20_host_speaker 原值=稳定 id。 -->
        <div class="dock-audio-prefs">
          <div class="dock-audio-row">
            <span class="dock-diag-k">宿主麦克风</span>
            <el-select
              v-model="store.hostMicId"
              size="small"
              class="dock-audio-select"
              :placeholder="micPlaceholder"
              clearable
              @change="onAudioPrefChange"
            >
              <el-option
                v-for="o in micOptions"
                :key="o.value"
                :label="o.label"
                :value="o.value"
              />
            </el-select>
          </div>
          <div class="dock-audio-row">
            <span class="dock-diag-k">宿主扬声器</span>
            <el-select
              v-model="store.hostSpkId"
              size="small"
              class="dock-audio-select"
              :placeholder="spkPlaceholder"
              clearable
              @change="onAudioPrefChange"
            >
              <el-option
                v-for="o in spkOptions"
                :key="o.value"
                :label="o.label"
                :value="o.value"
              />
            </el-select>
          </div>
          <div class="dock-audio-status" aria-live="polite" role="status">
            麦克风：{{ micSelectionLabel }}；扬声器：{{ spkSelectionLabel }}
          </div>
          <el-button size="small" text :loading="audioDevicesLoading" @click="refreshAudio">
            刷新端点列表
          </el-button>
        </div>

        <div class="dock-prefs-actions">
          <el-button size="small" type="primary" :loading="savingPrefs" @click="savePrefs">
            保存端点
          </el-button>
          <span v-if="prefsSaveMsg" class="dock-prefs-msg">{{ prefsSaveMsg }}</span>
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
        <el-button v-if="!standalone" size="small" link type="primary" @click="emit('navigate-sms')">{{ smsHistoryLabel }}</el-button>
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

    <el-dialog v-model="renameOpen" title="EC20 设备改名" width="360px" append-to-body>
      <el-input
        v-model="renameDraft"
        maxlength="40"
        show-word-limit
        placeholder="例如：前台 4G、值班手机"
        @keyup.enter="submitRename"
      />
      <div v-if="renameMsg" class="dock-validation" aria-live="polite" role="status">{{ renameMsg }}</div>
      <div class="dock-rename-note">名称只用于本机展示，不写入手机设备名，也不包含完整设备编号。</div>
      <template #footer>
        <el-button size="small" @click="renameOpen = false">取消</el-button>
        <el-button size="small" type="primary" :loading="renameSaving" @click="submitRename">保存</el-button>
      </template>
    </el-dialog>

  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { ArrowDown, EditPen, InfoFilled } from '@element-plus/icons-vue';
import { useEc20Store } from '../stores/ec20';
import {
  ec20CapabilityTags,
  ec20DockDeviceIdentityLabel,
  ec20DockPhoneLabel,
  ec20HostAudioOptions,
  ec20HostAudioSelectionLabel,
  ec20NotificationTarget,
  ec20OpenPanelGate,
  ec20OperatorBadge,
  ec20RegistrationDot,
  ec20SignalView,
  ec20SimPhoneEditorState,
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

withDefaults(
  defineProps<{
    /** 独立 EC20 窗口模式：隐藏折叠钮与「短信记录」跳转（跨窗无 tab——不伪造可导航性）。 */
    standalone?: boolean;
  }>(),
  { standalone: false },
);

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
// EC20-U2：设备身份槽改述「EC20 设备 <tail>」（唯一出处 ec20DockDeviceIdentityLabel），
// 默认 IMEI 尾号名不再用「尾号」字样——防与 SIM 号码混淆。
const deviceLabel = computed(() => ec20DockDeviceIdentityLabel(status.value, store.devices));
// 本机号码槽：单一有效源 = status.phone（后端 resolveEffectivePhone 已合并
// CNUM 权威 + SIM 手工档案兜底），渲染层不持本地副本（评审修复 2026-11-25：
// 原 store.manualPhone 为死字段——loadEc20Prefs 不再读、saveEc20Prefs 不再写，
// 已随本卡一并移除）。唯一出处 = ec20DockPhoneLabel。
const phoneLabel = computed(() => ec20DockPhoneLabel(status.value?.phone));
const gate = computed(() => ec20OpenPanelGate(status.value));

// EC20-U2/A3：设备改名（唯一名称源=ec20_devices.display_name）。草稿取当前展示名；
// 保存走 store.renameDevice（主进程校验空名/完整 IMEI，成功后刷新 status/list）。
const renameOpen = ref(false);
const renameDraft = ref('');
const renameSaving = ref(false);
const renameMsg = ref('');
function openRename(): void {
  renameDraft.value = deviceLabel.value;
  renameMsg.value = '';
  renameOpen.value = true;
}
async function submitRename(): Promise<void> {
  if (renameSaving.value) return;
  const name = renameDraft.value.trim();
  if (!name) {
    renameMsg.value = '设备名称不能为空';
    return;
  }
  renameSaving.value = true;
  renameMsg.value = '';
  try {
    const r = await store.renameDevice(name);
    if (r.ok) {
      renameOpen.value = false;
      ElMessage.success('设备名称已更新');
    } else {
      renameMsg.value = r.error || '改名失败';
    }
  } finally {
    renameSaving.value = false;
  }
}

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

// ---------------- 信号/运营商/注册态 视图投影（唯一出处 rendererUtil） ----------------
const signalView = computed(() => ec20SignalView(status.value?.signal ?? null, status.value?.signalDbm ?? null));
const signalColor = computed(() => {
  const t = signalView.value.tone;
  if (t === 'success') return 'var(--el-color-success)';
  if (t === 'primary') return 'var(--el-color-primary)';
  if (t === 'warning') return 'var(--el-color-warning)';
  return 'var(--el-color-info)';
});
const regDot = computed(() => ec20RegistrationDot(status.value?.registration ?? null));
const regColor = computed(() => {
  const t = regDot.value.tone;
  if (t === 'success') return 'var(--el-color-success)';
  if (t === 'warning') return 'var(--el-color-warning)';
  if (t === 'danger') return 'var(--el-color-danger)';
  return 'var(--el-color-info)';
});
const opBadge = computed(() => ec20OperatorBadge(status.value?.operator ?? null));
const opBadgeMonogram = computed(() => {
  const k = opBadge.value.iconKey;
  if (k === 'ct') return 'CT';
  if (k === 'cu') return 'CU';
  if (k === 'cm') return 'CM';
  if (k === 'cbtn') return '广';
  return '?';
});
const opBadgeColor = computed(() => 'var(--el-color-primary)');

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

// ---------------- EC20-U2：宿主音频端点选择 ----------------
// 候选/选中态全部走 rendererUtil/ec20Display 投影（唯一出处），组件零本地口径。
const micOptions = computed(() => ec20HostAudioOptions(store.audioInputs, 'input'));
const spkOptions = computed(() => ec20HostAudioOptions(store.audioOutputs, 'output'));
const micSelectionLabel = computed(() => ec20HostAudioSelectionLabel(store.hostMicId, micOptions.value));
const spkSelectionLabel = computed(() =>
  ec20HostAudioSelectionLabel(store.hostSpkId, spkOptions.value),
);
// 无候选时下拉占位如实说明（枚举失败/全被过滤——绝不编造设备）
const micPlaceholder = computed(() =>
  micOptions.value.length === 0 ? '无可用端点（自动选择）' : '未选择（自动选择）',
);
const spkPlaceholder = computed(() =>
  spkOptions.value.length === 0 ? '无可用端点（自动选择）' : '未选择（自动选择）',
);

const audioDevicesLoading = ref(false);
async function refreshAudio(): Promise<void> {
  audioDevicesLoading.value = true;
  try {
    await store.refreshAudioDevices();
  } finally {
    audioDevicesLoading.value = false;
  }
}

// ---------------- SIM 手工本机号码（绑当前 SIM，唯一出口 ec20:simPhoneSet） ----------------
const simEditor = computed(() => ec20SimPhoneEditorState(status.value));
const simPhoneDraft = ref('');
const simPhoneSaving = ref(false);

// 初始化草稿：SIM 手工档案号（非 CNUM 权威）→ 预填输入框
watch(
  () => simEditor.value.effectivePhone,
  (phone) => {
    // 只在 phoneSource='sim-manual' 或 null 时把值抄进草稿；
    // cnum 权威时草稿清空（显示 CNUM 不可编辑，只作参考）
    if (simEditor.value.phoneSource === 'sim-manual' && phone) {
      simPhoneDraft.value = phone;
    } else if (simEditor.value.phoneSource !== 'sim-manual') {
      simPhoneDraft.value = '';
    }
  },
  { immediate: true },
);

async function onSimPhoneSave(): Promise<void> {
  if (simPhoneSaving.value) return;
  simPhoneSaving.value = true;
  try {
    const r = await store.setSimPhone(simPhoneDraft.value.trim());
    if (r.ok) {
      ElMessage.success('本机号码已绑定当前 SIM');
    } else {
      ElMessage.warning(r.error || '保存失败');
    }
  } finally {
    simPhoneSaving.value = false;
  }
}

// ---------------- EC20-U2：保存端点（settings:save 整批两键） ----------------
const savingPrefs = ref(false);
const prefsSaveMsg = ref('');
function onAudioPrefChange(): void {
  // 选择变化只更新本地 ref——持久化统一走「保存端点」按钮（整批写，不半持久）。
  prefsSaveMsg.value = '';
}
async function savePrefs(): Promise<void> {
  savingPrefs.value = true;
  prefsSaveMsg.value = '';
  try {
    const r = await store.saveEc20Prefs();
    if (r.ok) {
      prefsSaveMsg.value = '已保存';
      ElMessage.success('EC20 端点已保存');
    } else {
      prefsSaveMsg.value = r.error || '保存失败';
      ElMessage.warning(r.error || '保存失败');
    }
  } finally {
    savingPrefs.value = false;
  }
}

const smsHistoryLabel = ec20SmsHistoryLabel();

// ---------------- EC20-U2：Windows 通知点击消费 ----------------
// store.notificationClick 原始对象载荷：每次点击 = 新对象（watch 引用触发）。
// 目的地投影唯一出处 ec20NotificationTarget：sms → 预填收件号（内联回复不支持
// 时的 fallback 路径，绝不假发送）；call → 展开 dock（来电横幅经 callState 轮询
// 已在显，接听/拒接仍用户点击，绝不自动接听）。dock 展开动作在 App 层。
watch(
  () => store.notificationClick,
  (payload) => {
    if (!payload) return;
    const target = ec20NotificationTarget(payload);
    if (target.prefillSmsNumber) {
      smsForm.destination = target.prefillSmsNumber;
    }
    store.clearNotificationClick();
  },
);

onMounted(() => {
  store.start();
  store.startCallPoll();
  // EC20-U2：诊断面板数据源（幂等，桥缺席静默空候选/默认空值）
  void store.refreshAudioDevices();
  void store.loadEc20Prefs();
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
  align-items: center;
}
.dock-signal-icon {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.dock-signal-label {
  font-size: 12px;
}
.dock-reg-dot {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.dock-reg-label {
  font-size: 12px;
}
.dock-op-badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}
.dock-op-label {
  font-size: 12px;
}
.dock-sim-phone {
  margin-top: 4px;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  flex-wrap: wrap;
}
.dock-sim-disabled {
  color: var(--el-text-color-secondary);
}
.dock-sim-disabled-reason {
  font-size: 12px;
}
.dock-sim-label {
  color: var(--el-text-color-secondary);
  flex-shrink: 0;
}
.dock-sim-identity {
  font-size: 11px;
  color: var(--el-text-color-secondary);
}
.dock-sim-src {
  flex-shrink: 0;
}
.dock-sim-input {
  flex: 1;
  min-width: 120px;
  max-width: 160px;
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
.dock-rename-btn {
  padding: 0 2px;
  height: 18px;
}
.dock-rename-note {
  margin-top: 8px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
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
