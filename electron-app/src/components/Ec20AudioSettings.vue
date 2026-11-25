<!--
  Ec20AudioSettings（EC20-A2 音频设置/测试，2026-11-25）：
  dock 诊断区（独立 EC20 窗复用同一 dock）的宿主音频面板——
  默认面「自动选择（推荐）」+ 推荐端点友好名，无需手动挑选；手动覆盖收在
  折叠的「高级」区（EC20 UAC 端点由投影唯一出处 ec20HostAudioOptions 剔除，
  组件零本地口径），并有「恢复自动」（清 ec20_host_mic/speaker 并持久化）。
  Zoom 式测试：试麦（电平条走 A1 ec20:audio-test-level 事件；后端 5s 自动停、
  通话开始自动停；绝不吃假电平）+ 试听（低音量测试音；通话中禁用并给原因）。

  诚实红线：
   - 元数据不可用/枚举失败/无候选 ⇒ 如实警告（ec20HostAudioModeView.available=false），
     绝不本地另算「推荐」；
   - 测试目标 id：自动=后端推荐 id，手动=覆盖 id；两者皆空 ⇒ 禁用并说明；
   - 电平只消费当前 testId 的事件；hasData=false 显「无数据」不画假静音；
   - 组件零直调 IPC（全部走 useEc20Store），零完整 GUID 回显。
-->
<template>
  <div class="audio-settings">
    <!-- ① 默认面：自动选择（推荐） -->
    <div class="audio-mode">
      <div class="audio-mode-row">
        <span class="audio-k">宿主麦克风</span>
        <el-tooltip :content="micView.hint" placement="top">
          <span class="audio-mode-value" :class="{ 'is-unavailable': !micView.available }">
            {{ micView.headline }}<template v-if="micView.detail">：{{ micView.detail }}</template>
          </span>
        </el-tooltip>
      </div>
      <div class="audio-mode-row">
        <span class="audio-k">宿主扬声器</span>
        <el-tooltip :content="spkView.hint" placement="top">
          <span class="audio-mode-value" :class="{ 'is-unavailable': !spkView.available }">
            {{ spkView.headline }}<template v-if="spkView.detail">：{{ spkView.detail }}</template>
          </span>
        </el-tooltip>
      </div>
      <div v-if="micOverridden || spkOverridden" class="audio-mode-actions">
        <el-button
          size="small"
          text
          type="primary"
          :loading="resetting"
          @click="resetToAuto"
        >
          恢复两路自动
        </el-button>
      </div>
      <el-alert
        v-if="!micView.available || !spkView.available"
        :title="unavailableAlert"
        type="warning"
        show-icon
        :closable="false"
        class="audio-alert"
      />
    </div>

    <!-- ② Zoom 式音频测试 -->
    <div class="audio-test">
      <div class="audio-test-head">
        <span>音频测试</span>
        <el-tooltip :content="testGate.reason" :disabled="!testGate.disabled" placement="top">
          <span class="audio-test-gate-reason" v-if="testGate.disabled">（{{ testGate.reason }}）</span>
        </el-tooltip>
      </div>
      <div class="audio-test-row" aria-live="polite" role="status">
        <span class="audio-k">麦克风</span>
        <template v-if="!store.micTesting">
          <el-button
            size="small"
            :disabled="!canMicTest"
            @click="onMicTestStart"
          >测试麦克风</el-button>
        </template>
        <template v-else>
          <el-button size="small" type="danger" plain @click="onMicTestStop">停止</el-button>
        </template>
        <span class="audio-level">
          <span class="audio-level-bar" aria-hidden="true">
            <span class="audio-level-fill" :style="{ width: levelView.percent + '%' }" />
          </span>
          <span class="audio-level-text">{{ store.micTesting ? (levelView.text || '采集中…') : '' }}</span>
        </span>
        <span v-if="!canMicTest && !testGate.disabled" class="audio-test-hint">
          {{ micTestUnavailableReason }}
        </span>
      </div>
      <div class="audio-test-row">
        <span class="audio-k">扬声器</span>
        <el-button
          size="small"
          :disabled="!canSpeakerTest"
          @click="onSpeakerTest"
        >播放测试音</el-button>
        <span v-if="!canSpeakerTest && !testGate.disabled" class="audio-test-hint">
          {{ speakerTestUnavailableReason }}
        </span>
      </div>
      <div v-if="audioTestMsg" class="audio-test-msg">{{ audioTestMsg }}</div>
      <div v-if="store.audioTestError" class="audio-test-msg">{{ store.audioTestError }}</div>
      <div class="audio-test-note">测试只试本机耳机端点（约 5 秒自动停），不产生任何通话录音。</div>
    </div>

    <!-- ③ 高级：手动覆盖（默认折叠） -->
    <div class="audio-advanced">
      <el-button
        size="small"
        text
        :aria-expanded="advancedOpen"
        @click="advancedOpen = !advancedOpen"
      >
        {{ advancedOpen ? '收起高级设置' : '高级（手动选择端点）' }}
      </el-button>
      <template v-if="advancedOpen">
        <div class="audio-adv-row">
          <span class="audio-k">麦克风端点</span>
          <el-select
            v-model="store.hostMicId"
            size="small"
            class="audio-adv-select"
            placeholder="留空=自动"
            :disabled="!metadata.registryAvailable"
          >
            <el-option v-for="o in micOptions" :key="o.value" :label="o.label" :value="o.value" />
          </el-select>
        </div>
        <div class="audio-adv-row">
          <span class="audio-k">扬声器端点</span>
          <el-select
            v-model="store.hostSpkId"
            size="small"
            class="audio-adv-select"
            placeholder="留空=自动"
            :disabled="!metadata.registryAvailable"
          >
            <el-option v-for="o in spkOptions" :key="o.value" :label="o.label" :value="o.value" />
          </el-select>
        </div>
        <div v-if="!metadata.registryAvailable" class="audio-test-hint" style="margin-bottom:6px">
          注册表不可用：无法可靠排除 EC20 自身端点，手动选择已停用（可先「刷新端点列表」重试）
        </div>
        <div class="audio-adv-actions">
          <el-button size="small" type="primary" :loading="saving" @click="saveOverrides">保存手动选择</el-button>
          <el-button size="small" :loading="loading" @click="refresh">刷新端点列表</el-button>
          <span v-if="saveMsg" class="audio-test-msg">{{ saveMsg }}</span>
        </div>
        <div class="audio-adv-note">
          手动选择只影响宿主端点；EC20 自身端点不提供（会回环）。清空并保存即恢复自动。
        </div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { useEc20Store } from '../stores/ec20';
import {
  ec20AudioTestCallBlock,
  ec20HostAudioModeView,
  ec20HostAudioOptions,
  ec20MicLevelView,
} from '../rendererUtil/ec20Display';

const store = useEc20Store();

const advancedOpen = ref(false);
const resetting = ref(false);
const saving = ref(false);
const loading = ref(false);
const saveMsg = ref('');
const audioTestMsg = ref('');

/* ---------------- 默认面（自动推荐）投影 ---------------- */
const micOptions = computed(() => ec20HostAudioOptions(store.audioInputs, 'input'));
const spkOptions = computed(() => ec20HostAudioOptions(store.audioOutputs, 'output'));

const metadata = computed(() => ({
  registryAvailable: store.audioMeta?.registryAvailable !== false,
  warnings: store.audioMeta?.warnings ?? [],
  enumerateError: store.audioMeta?.enumerateError ?? null,
}));

const micView = computed(() =>
  ec20HostAudioModeView(store.hostMicId, micOptions.value, store.audioRecommendedMic, metadata.value),
);
const spkView = computed(() =>
  ec20HostAudioModeView(store.hostSpkId, spkOptions.value, store.audioRecommendedSpeaker, metadata.value),
);

const micOverridden = computed(() => (store.hostMicId ?? '').trim() !== '');
const spkOverridden = computed(() => (store.hostSpkId ?? '').trim() !== '');

const unavailableAlert = computed(() => {
  const hints = [micView.value.available ? '' : micView.value.hint, spkView.value.available ? '' : spkView.value.hint]
    .filter(Boolean);
  return hints.join('；') || '部分宿主端点无法自动推荐，可在高级区手动选择';
});

/* ---------------- 恢复自动 / 保存手动 ---------------- */
async function resetToAuto(): Promise<void> {
  if (resetting.value) return;
  resetting.value = true;
  try {
    const r = await store.resetHostAudioToAuto();
    if (r.ok) {
      saveMsg.value = '已恢复自动选择';
      ElMessage.success('已恢复自动选择');
    } else {
      saveMsg.value = r.error || '恢复自动失败';
      ElMessage.warning(saveMsg.value);
    }
  } finally {
    resetting.value = false;
  }
}

async function saveOverrides(): Promise<void> {
  if (saving.value) return;
  saving.value = true;
  try {
    const r = await store.saveEc20Prefs();
    saveMsg.value = r.ok ? '已保存手动选择' : r.error || '保存失败';
  } finally {
    saving.value = false;
  }
}

async function refresh(): Promise<void> {
  loading.value = true;
  try {
    await store.refreshAudioDevices();
  } finally {
    loading.value = false;
  }
}

/* ---------------- 音频测试（与通话互斥；id 取自动推荐或手动覆盖） ---------------- */
const testGate = computed(() => ec20AudioTestCallBlock(store.callState?.phase ?? null));

const micTargetId = computed(() =>
  micOverridden.value ? store.hostMicId.trim() : (store.audioRecommendedMic?.id ?? '').trim(),
);
const speakerTargetId = computed(() =>
  spkOverridden.value ? store.hostSpkId.trim() : (store.audioRecommendedSpeaker?.id ?? '').trim(),
);

const micTestUnavailableReason = computed(() =>
  micTargetId.value ? '' : '没有可用的推荐麦克风端点（元数据不可用或无候选），请先在高级区手动选择',
);
const speakerTestUnavailableReason = computed(() =>
  speakerTargetId.value ? '' : '没有可用的推荐扬声器端点（元数据不可用或无候选），请先在高级区手动选择',
);

const canMicTest = computed(() => !testGate.value.disabled && micTargetId.value !== '');
const canSpeakerTest = computed(() => !testGate.value.disabled && speakerTargetId.value !== '');

/** 只消费当前会话电平：陈旧 testId 事件一律不吃（防串台/防假电平）。 */
const levelEvent = computed(() => {
  const ev = store.audioTestLevel;
  if (ev && store.audioTestTestId && ev.testId !== store.audioTestTestId) return null;
  return ev;
});
const levelView = computed(() => ec20MicLevelView(levelEvent.value, store.micTesting));

async function onMicTestStart(): Promise<void> {
  audioTestMsg.value = '';
  const r = await store.startMicTest(micTargetId.value);
  if (!r.ok) audioTestMsg.value = r.error || '试麦启动失败';
}
async function onMicTestStop(): Promise<void> {
  audioTestMsg.value = '';
  const r = await store.stopMicTest();
  if (!r.ok) audioTestMsg.value = r.error || '停止失败';
}
async function onSpeakerTest(): Promise<void> {
  audioTestMsg.value = '';
  const r = await store.playSpeakerTest(speakerTargetId.value);
  audioTestMsg.value = r.ok ? '测试音播放完成' : r.error || '播放测试音失败';
}

onMounted(() => {
  store.attachAudioTestLevel();
});
onBeforeUnmount(() => {
  // 卸载收尾：退订 + 尽力停麦（后端 stop 幂等；测试进行中不得随窗口关闭继续采集）
  if (store.micTesting) void store.stopMicTest();
  store.detachAudioTestLevel();
});
</script>

<style scoped>
.audio-settings {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 12px;
}
.audio-mode-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.audio-mode-actions {
  display: flex;
  justify-content: flex-end;
  padding-top: 2px;
}
.audio-k {
  color: var(--el-text-color-secondary);
  flex-shrink: 0;
}
.audio-mode-value {
  color: var(--el-text-color-primary);
}
.audio-mode-value.is-unavailable {
  color: var(--el-color-warning);
}
.audio-alert {
  margin-top: 2px;
}
.audio-test {
  border-top: 1px dashed var(--el-border-color-lighter);
  padding-top: 8px;
}
.audio-test-head {
  font-weight: 600;
  margin-bottom: 6px;
}
.audio-test-gate-reason {
  color: var(--el-text-color-secondary);
  font-weight: 400;
}
.audio-test-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
  flex-wrap: wrap;
}
.audio-level {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.audio-level-bar {
  display: inline-block;
  width: 90px;
  height: 8px;
  border-radius: 4px;
  background: var(--el-fill-color-light);
  overflow: hidden;
}
.audio-level-fill {
  display: block;
  height: 100%;
  background: var(--el-color-success);
  transition: width 90ms linear;
}
.audio-level-text {
  color: var(--el-text-color-secondary);
  min-width: 3.5em;
}
.audio-test-hint {
  color: var(--el-text-color-secondary);
}
.audio-test-msg {
  color: var(--el-color-warning);
}
.audio-test-note {
  color: var(--el-text-color-secondary);
}
.audio-advanced {
  border-top: 1px dashed var(--el-border-color-lighter);
  padding-top: 4px;
}
.audio-adv-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 6px 0;
}
.audio-adv-select {
  flex: 1;
  min-width: 160px;
}
.audio-adv-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.audio-adv-note {
  color: var(--el-text-color-secondary);
  margin-top: 4px;
}
</style>
