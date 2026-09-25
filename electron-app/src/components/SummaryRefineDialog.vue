<script setup lang="ts">
/**
 * 纪要按指令调整对话框（D9-2）——复核工作区「通话纪要」动作组里「调整纪要」的落点。
 *
 * 独立 SFC：工作区（CallRecordingWorkspace，1292 行）只持一个可见性布尔，指令草稿与在途态
 * 归本组件自己（唯一消费者）——宿主不留无人消费的态（`refineInstruction`/`isRefining` 若挂在
 * 宿主就只有一份转发，属假元件）。取数与落库全走 callRecordings store，本组件零 IPC 直调。
 *
 * 职责边界：
 *  - 唯一写路径＝store.refineSummary；本组件不直调 IPC、不出现裸通道串；
 *  - 门禁的**权威在后端**（无转写文本 / 无现有纪要 / 未配 AI key 都在服务侧判）：本组件只把
 *    信封 error 原样上浮，不在渲染层复读第二份前置校验；唯一自持的门是「空指令不能提交」
 *    （空白串不算内容）与「在途不重入」；
 *  - 「当前纪要」是宿主传来的行字段（只读回显）：调整成功后由 store 写后回读换行，宿主 props
 *    随之更新；本组件从不改行数据。
 *
 * 契约假设（需与后端口径对齐，出处＝任务书 §3.1.2：refineSummary `await runSummaryRequest`
 * 之后才返回）：IPC 在 LLM 请求**结束后**才 resolve ⇒ isRefining 覆盖整个请求窗口，成功文案
 * 「纪要调整成功」与「库里已换新纪要」同真。若后端改成「入队即返回」，这句文案必须同步改成
 * 「已提交调整」——否则界面会说一句库还没兑现的话。
 *
 * 中途关窗（取消钮 / 右上 X / Esc / 点遮罩——四路同一语义）一律不拦：请求已在服务侧跑，
 * **成功时**行状态变化由 store 经 openDetail 回读换行；**跳过/失败行状态零改动**（后端不写
 * running/failed/skipped，行没变也就没有可刷新的状态），成败只在这里的提示里说；
 * 本组件不伪造「已取消」。
 */

import { computed, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { useCallRecordingsStore } from '../stores/callRecordings';

const props = defineProps<{
  /** 可见性（v-model；开/关的单门在宿主） */
  modelValue: boolean;
  /** 目标录音行 id（宿主 row.id；无行传 null ⇒ 提交禁用） */
  recordingId: number | null;
  /** 当前纪要正文（宿主行字段，只读回显） */
  currentSummary: string;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', v: boolean): void;
}>();

const store = useCallRecordingsStore();

/**
 * 单次调整指令长度上限（任务书 §5.2：校订每次都会真实调用一次 AI，成本要有上限）。
 * UI 侧上限，服务端未设同类闸 ⇒ 不存在「同一口径两处各写一遍」；上限值只此一处。
 */
const INSTRUCTION_MAX = 500;

const instruction = ref('');
const isRefining = ref(false);

/**
 * 提交门（模板禁用钮与 submit 前置共用这一个谓词）：非空白指令 ∧ 无在途请求。
 * trim **只用于这道门**（纯空白不算内容）；送后端的是原文——渲染层不改写用户输入，
 * 指令口径的加工（若将来需要）归后端单点。
 */
const canSubmit = computed(() => instruction.value.trim().length > 0 && !isRefining.value);

/**
 * 每次打开都从空白指令开始：上一次的指令已随上一版纪要消费掉，留着会让「再点一次提交」
 * 看起来像新调整（验收标准最后一条「可以多次调整」＝每次开窗都是一次独立指令）。
 * watch 源是拼合出的**原始字符串**（打开态 + 目标 id）——不得返回新建数组/对象：
 * Vue 只按引用比较，getter 返新引用⇒回调里写任一依赖就自触发（本仓「只有转圈」事故形态）。
 */
watch(
  () => `${props.modelValue}:${props.recordingId ?? ''}`,
  () => {
    if (!props.modelValue) return;
    instruction.value = '';
  },
  { immediate: true },
);

function close(): void {
  emit('update:modelValue', false);
}

/**
 * 提交：唯一写路径＝store.refineSummary（不直调 IPC）。信封三态各给一条明白的反馈
 * （F-1：后端已不写行状态，界面不能靠事件相位猜结果）：
 *  - 成功 ⇒ 关窗 + 成功提示（新纪要靠 store 写后回读换到宿主行上）；
 *  - 跳过（`ok:true, skipped`）⇒ warning 说清「未配 Key，纪要未调整」（文案单一出处
 *    在后端 note），**不关窗**：一次请求都没发出去，行也没变，关窗会让用户以为成了；
 *  - 失败信封 ⇒ error 原样上浮（不吞、不假报成功），**同样不关窗**——留在窗内可改指令重试；
 *  - bridge 抛错 ⇒ 收敛成同一种提示（与既有写路径同风格）。
 * isRefining 覆盖整个请求窗口，可提交门随之关闭（防连点发出第二份指令）。
 */
async function submit(): Promise<void> {
  const id = props.recordingId;
  if (id == null || !canSubmit.value) return;
  isRefining.value = true;
  try {
    const res = await store.refineSummary(id, instruction.value);
    if (!res.ok) {
      // 失败：行状态零改动（后端不写 failed），留在窗内让用户改指令重试、错误信息看得见
      ElMessage.error(res.error || '调整失败');
      return;
    }
    if (res.skipped) {
      // 未配 AI key：一次请求都没发出去（不是失败，也不是成功）；行状态零改动 ⇒ 不关窗，
      // 让用户看见到底发生了什么（note 文案单一出处＝后端 SUMMARY_NO_KEY_NOTE）
      ElMessage.warning(res.note || '未配置 AI Key，纪要未调整');
      return;
    }
    ElMessage.success('纪要调整成功');
    close();
  } catch (e) {
    ElMessage.error(`调整失败：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    isRefining.value = false;
  }
}
</script>

<template>
  <el-dialog
    :model-value="modelValue"
    title="调整纪要"
    width="520px"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <div class="srd-form">
      <div class="srd-block">
        <h4>当前纪要</h4>
        <!-- 只读回显宿主行字段（本组件不改行数据）；空态给一句实话而不是空白框 -->
        <div class="srd-preview">{{ currentSummary || '（当前没有纪要正文）' }}</div>
      </div>
      <div class="srd-block">
        <h4>调整指令</h4>
        <el-input
          v-model="instruction"
          type="textarea"
          :rows="4"
          resize="vertical"
          :maxlength="INSTRUCTION_MAX"
          show-word-limit
          placeholder="请输入调整指令，如：请强调法院开庭时间、补充对方态度描述..."
        />
        <div class="srd-hint">
          将把原始转写、当前纪要与你的指令一起交给 AI 重新生成纪要（消耗一次 API 调用）。
        </div>
      </div>
    </div>
    <template #footer>
      <!-- 取消钮在途也**不禁用**：关这一格与右上 X / Esc / 点遮罩是同一动作（请求已在服务侧
           跑，界面退出不会让它停下），给同一动作留两种门＝界面自相矛盾；想等的用户看提交钮的
           loading 即可，不等就关窗——成功时行由 store 回读换新，跳过/失败行状态零改动
           （本组件不伪造「已取消」）。 -->
      <el-button @click="close">取消</el-button>
      <el-button type="primary" :loading="isRefining" :disabled="!canSubmit" @click="submit">
        {{ isRefining ? '正在调整...' : '提交调整' }}
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.srd-form {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.srd-block h4 {
  margin: 0 0 8px;
  font-size: 14px;
  font-weight: 600;
}
.srd-preview {
  padding: 12px;
  background: var(--el-fill-color-light);
  border-radius: 4px;
  font-size: 13px;
  line-height: 1.7;
  color: var(--el-text-color-primary);
  max-height: 200px;
  overflow-y: auto;
  /* 纪要可能含换行（模型输出），按段呈现而不是挤成一行（与侧栏正文同族） */
  white-space: pre-wrap;
  word-break: break-word;
}
.srd-hint {
  margin-top: 6px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--el-text-color-secondary);
}
</style>