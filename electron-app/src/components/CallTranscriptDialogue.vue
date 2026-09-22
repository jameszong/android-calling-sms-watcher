<template>
  <div class="ctd">
    <!-- ============ 有对话结构：气泡视图 ============ -->
    <template v-if="bubbles.length">
      <div class="ctd-legend">
        <span class="ctd-legend-side">
          <i class="ctd-dot ctd-dot--left" />{{ peerName }}<em>{{ peerNote }}</em>
        </span>
        <span class="ctd-legend-side">
          <em>{{ selfNote }}</em>{{ selfName }}<i class="ctd-dot ctd-dot--right" />
        </span>
        <span class="ctd-legend-hint">点气泡跳到那句话</span>
      </div>
      <div v-if="usageLine" class="ctd-usage">{{ usageLine }}</div>
      <div
        v-for="(b, i) in bubbles"
        :key="i"
        class="ctd-row"
        :class="sideOf(b.ch) === 'left' ? 'ctd-row--left' : 'ctd-row--right'"
        role="button"
        tabindex="0"
        :title="`${nameOf(b.ch)} · 第 ${secToClock(b.startSec)}–${secToClock(b.endSec)} 秒${b.parts > 1 ? `（含 ${b.parts} 句）` : ''}`"
        @click="seek(b)"
        @keyup.enter="seek(b)"
      >
        <div class="ctd-bubble">
          <div class="ctd-who">{{ nameOf(b.ch) }}</div>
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
      <div v-if="usageLine" class="ctd-usage">{{ usageLine }}</div>
      <div class="ctd-plain">{{ text }}</div>
    </template>
    <div v-else class="ctd-empty">
      {{ emptyText }}
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 转写文本的「对话视图」（用户 2026-09-14 提；09-15 修正左右与降级说明）。
 *
 * 四条不可让渡的实现原则：
 *  1. **左右归属来自实测**：只有 `coverage=stereo-self-peer`（两声道确实分属两人）的行
 *     才有气泡数据；不做"按文本内容猜说话人"那种事。
 *  2. **时间坐标来自切片**：ASR 接口不返时间戳，气泡上的时间是分轨分句送转时的片段位置；
 *     所以点气泡能直接跳听那句话。
 *  3. **左右排布按 UI 惯例：对端在左、本端在右**（用户 09-15 指出）。映射只在
 *     `bubbleSide()` 一处；图例同时写出"采自哪条物理声道"，免得以后有人以为写反了。
 *  4. **没有气泡必须说明原因**：降级理由（not-stereo/disabled/too-many-segments/…）与
 *     阶梯尝试、段数、送出音频秒数一起显示，绝不让用户以为"坏了"或"只有一个人说话"。
 *  5. **聚类轨身份红线（D-ASR 裁决 7）**：豆包单声道声纹聚类件的 ch 只是展示槽位，
 *     命名走「说话人N（身份待确认）」，严禁「我方/对方」——图例声道注记同步改为聚类口径。
 */
import { computed } from 'vue';
import { InfoFilled } from '@element-plus/icons-vue';
import {
  bubbleSide,
  dialogueFallbackText,
  monoDegradeInfo,
  parseDialogue,
  secToClock,
  toBubbles,
  type DialogueBubble,
} from '../callAudio/dialogue';
// 说话人命名与导出面同一出处（transcriptExport，零依赖纯函数、表驱动单测钉）；
// D7-1 起图例/题头与时间轴共用 speakerViewLabels，本组件不再自算聚类判定。
import { speakerViewLabels } from '../callAudio/transcriptExport';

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
/** 左右只问这一个函数；物理声道与 UI 惯例的映射不在本文件里重复 */
const sideOf = bubbleSide;
/**
 * 说话人命名（D-ASR 裁决 7：数据面红线 → UI 呈现）。判定与文案全部在
 * transcriptExport.speakerViewLabels（聚类件=「说话人N（身份待确认）」严禁我方/对方；
 * 物理声道件=speakerOf），本组件只转发——时间轴视图同用这一出处，两屏永不打架。
 */
const viewLabels = computed(() => speakerViewLabels(parsed.value?.segments ?? []));
function nameOf(ch: 0 | 1): string {
  return ch === 0 ? viewLabels.value.self : viewLabels.value.peer;
}
const selfName = computed(() => viewLabels.value.self);
const peerName = computed(() => viewLabels.value.peer);
/** 图例声道注记：只有物理声道件才谈得上「采自左/右声道」；聚类件是单声道，左右仅是展示惯例 */
const peerNote = computed(() => viewLabels.value.peerNote);
const selfNote = computed(() => viewLabels.value.selfNote);

/** 成本与进度可见：段数 / 送出音频秒数 / 合并阈值 / 是否未完成 */
const usageLine = computed(() => {
  const p = parsed.value;
  if (!p || p.mode !== 'dialogue') return '';
  const bits: string[] = [];
  bits.push(`片段 ${p.segments.length}/${p.requests ?? p.segments.length}`);
  if (p.audioSec) bits.push(`送出音频 ${Math.round(p.audioSec)}s`);
  if (p.mergeLabel) bits.push(`合并阈值 ${p.mergeLabel}`);
  if (p.droppedEmpty) bits.push(`丢弃空片段 ${p.droppedEmpty}`);
  if (p.partial) bits.push('未完成：点「重试转写」只补失败段');
  return bits.join(' · ');
});

/* 降级行的补充依据（阶梯试过哪些阈值、预算多少）——只有 mode=mono 时用；
   JSON 抠取逻辑上收 dialogue.monoDegradeInfo（D7-1 与时间轴共用，组件不再自算） */
const degradeInfo = computed(() => monoDegradeInfo(props.dialogueJson));
/** 有 asr_dialogue_json 但 mode=mono 时，reason 就是"为什么不是气泡"的官方答案 */
const fallbackReason = computed(() => {
  if (parsed.value && parsed.value.mode === 'dialogue') return '';
  if (!props.text) return '';
  const d = degradeInfo.value;
  return dialogueFallbackText(d ? d.reason || null : null, { tried: d?.tried ?? [], budget: d?.budget });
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
.ctd-legend-side {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.ctd-legend em {
  font-style: normal;
  color: #c0c4cc;
  font-size: 11px;
}
.ctd-legend-hint {
  margin-left: auto;
}
.ctd-usage {
  font-size: 11px;
  color: #909399;
}
.ctd-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
}
.ctd-dot--left {
  background: #67c23a;
}
.ctd-dot--right {
  background: #409eff;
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
  background: #f5f7fa;
  border: 1px solid #e4e7ed;
  border-top-left-radius: 2px;
}
.ctd-row--right .ctd-bubble {
  background: #f0f7ff;
  border: 1px solid #d9ecff;
  border-top-right-radius: 2px;
}
.ctd-who {
  font-size: 11px;
  color: #a8abb2;
  margin-bottom: 2px;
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
