<!--
  Ec20PanelPage（P1-U1，2026-11-23）：EC20 全页面板（应用内工作区，非模态/非独立窗口）。
  需求评审 P0-4 定案：应用内全页工作区 +（后续）全局来电横幅/托盘；本页不叫「投影」。

  本卡范围：状态/诊断区 + 短信编写发送 + 通话能力占位说明。
  拨号/接听/挂断控制 **U1 不做**（S3 落地）——只展示「通话能力未接入」如实说明，
  不出任何伪造按钮。

  发送口径：ec20:smsSend 信封原样转发；submitted → 「已提交」（+CDS 未接，
  绝不伪造「已送达」）；failed → error 原文。文案唯一出处 rendererUtil/ec20Display。
  「短信记录」入口跳短信记录页（该页无号码预筛能力——P1-2 评审后只切 tab、
  不夹带号码，不谎称「最近短信(<number>)」预填）。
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
      <template #header><span>通话</span></template>
      <el-alert type="info" :closable="false" show-icon :title="callNote" />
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
  ec20CallCapabilityNote,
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
const callNote = ec20CallCapabilityNote();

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

onMounted(() => store.start());
onBeforeUnmount(() => store.stop());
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
</style>
