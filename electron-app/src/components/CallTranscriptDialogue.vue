<template>
  <div class="ctd">
    <!-- ============ 有对话结构：气泡视图 ============ -->
    <template v-if="bubbles.length">
      <div class="ctd-legend">
        <span class="ctd-legend-side">
          <i class="ctd-dot ctd-dot--left" />{{ speakers.left }}（主档左声道）
        </span>
        <span class="ctd-legend-side">
          <i class="ctd-dot ctd-dot--right" />{{ speakers.right }}（主档右声道）
        </span>
        <span class="ctd-legend-hint">点气泡可跳到那句话的录音位置</span>
      </div>
      <div
        v-for="(b, i) in bubbles"
        :key="i"
        class="ctd-row"
        :class="b.ch === 0 ? 'ctd-row--left' : 'ctd-row--right'"
        role="button"
        tabindex="0"
        :title="`第 ${secToClock(b.startSec)}–${secToClock(b.endSec)} 秒${b.parts > 1 ? `（含 ${b.parts} 句）` : ''}`"
        @click="seek(b)"
        @keyup.enter="seek(b)"
      >
        <div class="ctd-bubble">
          <div class="ctd-text">{{ b.text }}</div>
          <div class="ctd-time">{{ secToClock(b.startSec) }}</div>
        </div>
      </div>
    </template>

    <!-- ============ 没有对话结构：说清为什么，而不是默默给一坨文本 ============ -->
    <template v-else-if="text">
      <div v-if="fallbackReason" class="ctd-fallback">
        <el-icon><InfoFilled /></el-icon>
        <span>{{ fallbackReason }}</span>
      </div>
      <div class="ctd-plain">{{ text }}</div>
    </template>
    <div v-else class="ctd-empty">
      {{ emptyText }}
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 转写文本的「对话视图」（用户 2026-09-14 提:既然左右声道能分出我方/对方，
 * 文字就该像微信聊天那样按时序左右分开，而不是一坨日志）。
 *
 * 三点不可让渡的实现原则：
 *  1. **左右归属来自实测**：只有 `coverage=stereo-self-peer`（两声道确实分属两人）的行
 *     才有气泡数据；不做"按文本内容猜说话人"那种事。
 *  2. **时间坐标来自切片**：ASR 接口不返时间戳，气泡上的时间是分轨分句送转时的片段位置；
 *     所以点气泡能直接跳听那句话。
 *  3. **没有气泡必须说明原因**：降级理由（not-stereo/disabled/too-many-segments/…）
 *     原样显示，绝不让用户以为"坏了"或者"这通电话只有一个人在说"。
 */
import { computed } from 'vue';
import { InfoFilled } from '@element-plus/icons-vue';
import {
  dialogueFallbackText,
  parseDialogue,
  secToClock,
  toBubbles,
  type DialogueBubble,
} from '../callAudio/dialogue';

const props = withDefaults(
  defineProps<{
    /** `call_recordings.asr_dialogue_json` 原文 */
    dialogueJson?: string | null;
    /** `call_recordings.asr_text`（整片文本或降级文本） */
    text?: string | null;
    /** 转写状态：用于区分"还没转"与"转了但没有对话结构" */
    asrStatus?: string | null;
    /** 空态文案（由调用方决定：列表/弹窗/展开行各不相同） */
    emptyText?: string;
  }>(),
  { dialogueJson: null, text: null, asrStatus: null, emptyText: '还没有转写文本' },
);

const emit = defineEmits<{ (e: 'seek', sec: number): void }>();

const parsed = computed(() => parseDialogue(props.dialogueJson));
const bubbles = computed<DialogueBubble[]>(() => (parsed.value ? toBubbles(parsed.value.segments) : []));
const speakers = computed(() => parsed.value?.speakers ?? { left: '我方', right: '对方（对端）' });
/** 有 asr_dialogue_json 但 mode=mono 时，reason 就是"为什么不是气泡"的官方答案 */
const fallbackReason = computed(() => {
  if (parsed.value) return '';
  if (!props.text) return '';
  let reason = '';
  try {
    const v = props.dialogueJson ? JSON.parse(props.dialogueJson) : null;
    if (v && v.mode === 'mono') reason = String(v.reason ?? '');
  } catch {
    reason = '';
  }
  return dialogueFallbackText(reason || null);
});

function seek(b: DialogueBubble): void {
  emit('seek', b.startSec);
}
</script>

<style scoped>
.ctd {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ctd-legend {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 12px;
  color: #909399;
  flex-wrap: wrap;
}
.ctd-legend-hint {
  margin-left: auto;
}
.ctd-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  margin-right: 5px;
}
.ctd-dot--left {
  background: #409eff;
}
.ctd-dot--right {
  background: #67c23a;
}
.ctd-row {
  display: flex;
  cursor: pointer;
}
.ctd-row--left {
  justify-content: flex-start;
}
.ctd-row--right {
  justify-content: flex-end;
}
.ctd-bubble {
  max-width: 78%;
  padding: 7px 10px;
  border-radius: 8px;
  line-height: 1.5;
  font-size: 13px;
  word-break: break-word;
}
.ctd-row--left .ctd-bubble {
  background: #f0f7ff;
  border: 1px solid #d9ecff;
}
.ctd-row--right .ctd-bubble {
  background: #f0f9eb;
  border: 1px solid #e1f3d8;
}
.ctd-row--left .ctd-bubble {
  border-top-left-radius: 2px;
}
.ctd-row--right .ctd-bubble {
  border-top-right-radius: 2px;
}
.ctd-text {
  color: #303133;
}
.ctd-time {
  margin-top: 3px;
  font-size: 11px;
  color: #a8abb2;
  text-align: right;
}
.ctd-fallback {
  display: flex;
  gap: 6px;
  align-items: flex-start;
  font-size: 12px;
  color: #909399;
  background: #fafafa;
  border-left: 2px solid #dcdfe6;
  padding: 6px 8px;
}
.ctd-plain {
  white-space: pre-wrap;
  font-size: 13px;
  line-height: 1.6;
  color: #303133;
}
.ctd-empty {
  font-size: 12px;
  color: #909399;
}
</style>
