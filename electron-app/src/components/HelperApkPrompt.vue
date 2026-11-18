<!--
  HelperApkPrompt（H1，2026-11-19）：连接低版本安卓且历史读取被系统拒、helper 处于
  absent/pending 时的**主动**安装/授权引导弹窗（App 根挂载常驻）。
  纪律：
   - 组件零直调 IPC：数据唯一来源 = devices store（devices/capabilities；安装/授权页/
     能力重探三动作只经 store.installHelper / store.openHelperSettings / store.loadCapabilities）；
   - 零判定零措辞自写：该不该弹唯一走 rendererUtil/helperPrompt.helperPromptPlan，
     标题/正文/动作词全部消费 plan 字段（组件零字面量）；四态判据不内联（display 单源）；
   - 同一时刻只弹一个设备；「稍后」按 `${target}:${kind}` 记本会话内存 Set
     （不持久化，重启可再提示）；用户操作成功后不抑制（授权步骤要继续走）；
   - 不弹条件天然成立：离线行/caps 未装载/helper ready/unknown/现代机 ⇒ helperPromptPlan
     出 null 即不渲染；不伪造状态、无假按钮。
-->
<template>
  <el-dialog
    v-model="visible"
    :title="plan?.title || ''"
    width="520px"
    :close-on-click-modal="false"
    :show-close="true"
    @close="onLater"
  >
    <div class="helper-prompt-body">{{ plan?.body }}</div>
    <template #footer>
      <el-button @click="onLater">{{ plan?.laterText }}</el-button>
      <el-button
        v-if="plan?.kind === 'install'"
        type="primary"
        :loading="busy"
        @click="onInstall"
      >{{ plan?.confirmText }}</el-button>
      <el-button
        v-else-if="plan?.kind === 'pending'"
        type="primary"
        :loading="busy"
        @click="onOpenAuth"
      >{{ plan?.confirmText }}</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { useDevicesStore } from '../stores/devices';
import {
  nextHelperPromptSlot,
  type HelperPromptSlot,
} from '../rendererUtil/helperPrompt';
import { shortCanonicalLabel } from '../deviceIdentity/display';
import {
  helperInstallDoneText,
  helperOpenSettingsDoneText,
} from '../rendererUtil/deviceCompatDisplay';

const store = useDevicesStore();

/**
 * 本会话「稍后」抑制集合：键=`${target}:${kind}`（内存态，重启可再提示，不写持久化）。
 * 必须是 ref<Set>：computed 依赖它重算 current——普通 Set 的 .add 不触发响应式，
 * 「稍后」后弹窗不会关（H1 修复点）；每次抑制用新 Set 替换引用。
 */
const suppressed = ref<Set<string>>(new Set());

/**
 * 当前要弹的提示（单槽，先到先得）：遍历在线设备，取第一个 helperPromptPlan 非 null
 * 且未抑制者。离线行/caps 未装载/ready/unknown/现代机由 plan 门天然滤除（不伪造）。
 * 判定逻辑单源 = nextHelperPromptSlot（rendererUtil 纯函数，组件零自写）。
 */
const current = computed<HelperPromptSlot | null>(() =>
  nextHelperPromptSlot(
    store.devices,
    (target) => store.capabilities.get(target) ?? null,
    suppressed.value,
    (d) => d.displayName || shortCanonicalLabel(d.canonicalId),
  ),
);

const plan = computed(() => current.value?.plan ?? null);
const visible = computed({
  get: () => current.value !== null,
  set: (v: boolean) => {
    if (!v) onLater();
  },
});
/** 当前目标操作在途（按钮 loading；按 target 查 helperBusy，store 记账键同口径） */
const busy = computed(() => (current.value ? store.helperBusy[current.value.target] === true : false));

/** 「稍后」：关弹并记本会话抑制（同一 target+kind 本轮会话不再打扰） */
function onLater(): void {
  const c = current.value;
  if (!c) return;
  // 替换 Set 引用触发响应式（原地 .add 不通知依赖，current 会留在旧值）
  suppressed.value = new Set([...suppressed.value, `${c.target}:${c.kind}`]);
}

/**
 * 安装：按钮即确认（正文已含四事实）→ store.installHelper →
 * 成功 ElMessage(helperInstallDoneText) + 强制重探该设备能力（装完即翻成 pending，
 * helperPromptPlan 接着出授权步骤）；失败 error 原文上浮，弹窗保留供重试。
 */
async function onInstall(): Promise<void> {
  const c = current.value;
  if (!c) return;
  const res = await store.installHelper(c.target);
  if (res.ok) {
    ElMessage.success(helperInstallDoneText());
    await store.loadCapabilities(c.target, true);
  } else {
    ElMessage.error(res.error || '安装失败');
  }
}

/** 打开手机端授权页：成功只转述「已打开」；授权与否以下轮 helper 状态为准（不谎报） */
async function onOpenAuth(): Promise<void> {
  const c = current.value;
  if (!c) return;
  const res = await store.openHelperSettings(c.target);
  if (res.ok) {
    ElMessage.success(helperOpenSettingsDoneText());
    // 授权完成确认靠用户回设备管理页刷新或下轮能力重探（本弹已提示指路，不代刷）
    onLater();
  } else {
    ElMessage.error(res.error || '打开授权页面失败');
  }
}
</script>

<style scoped>
.helper-prompt-body {
  white-space: pre-wrap;
  line-height: 1.7;
  color: var(--el-text-color-primary);
}
</style>
