<!--
  通话录音转写 · 时间轴主视图（D7-1，2026-09-23）

  布局基准：docs/最终方案-录音转写HTML时间轴视图-裁决版-2026-09-22.html（顶栏 meta /
  证据可信度条 / 正文（笔录 ∨ 对轨）/ 播放条）。本卡刻意不渲染的裁决版块：
  搜索、筛选按钮、数据校验抽屉、打印、Canvas 迷你图（后卡；没有功能的按钮一个都不出现）。

  四条不可让渡的实现原则：
   1. **展示零判定**：话轮/重叠/对轨/跳重叠全部出自 callAudio/timelineLayout.ts（零 IO 纯函数、
      表驱动单测钉）；说话人 label 出自 transcriptExport.speakerViewLabels（与气泡视图同口径，
      聚类件严禁「我方/对方」）；排序唯一出处 dialogue.orderSegments。
   2. **<audio> 属主在本 SFC**：URL 只走 rendererUtil/recordingMediaUrl（appmedia 契约，
      禁手拼 file://）；宿主弹窗内不得再有第二个 audio 元素（源守卫钉 frontend.commGuards）。
      @error 行内「播放失败（文件不可读或已移动）」沿用 appmedia 显失败文案契约，src 变化复位。
   3. **证据条只报行字段真值**：SHA/文件时长/话单/精度全部来自 CallRecordingRow 与话轮实测形态，
      缺失显「—」，不得编造（时间戳精度一格按话轮 words 实测派生，不按供应商标注）。
   4. watch 源全部原始值（row.id / audioSrc 字符串），零数组源（死循环红线，见复核弹窗 T-5 事故注记）。
-->
<template>
  <div class="ttl">
    <!-- ============ 顶栏 ============ -->
    <header class="ttl-top">
      <h4 class="ttl-title">通话录音转写 · 时间轴视图</h4>
      <div class="ttl-meta">
        <span>案号 {{ caseText }}</span>
        <span>对方号码 {{ peerText }}</span>
        <span>通话开始 {{ startText }}</span>
      </div>
    </header>

    <!-- ============ 证据可信度条 ============ -->
    <section class="ttl-evidence" aria-label="证据可信度披露">
      <div class="ttl-cell">
        <span class="k">文件 SHA-256（前12位）</span><b>{{ shaText }}</b>
      </div>
      <div class="ttl-cell">
        <span class="k">录音文件时长</span><b>{{ fileDurText }}</b>
      </div>
      <div class="ttl-cell" :class="{ warn: billGapWarn }">
        <span class="k">话单时长</span><b>{{ billText }}</b>
      </div>
      <div class="ttl-cell">
        <span class="k">时间戳精度来源</span><b>{{ precisionText }}</b>
      </div>
      <div class="ttl-cell ttl-cell-sem">
        <span class="k">时间语义声明</span><span>{{ timeSemantic }}</span>
      </div>
    </section>

    <!-- ============ 工具栏（本卡唯一开关：对轨模式） ============ -->
    <div class="ttl-toolbar">
      <button
        type="button"
        class="ttl-btn"
        :class="{ on: dualMode }"
        @click="dualMode = !dualMode"
      >{{ dualMode ? '返回笔录' : '对轨模式' }}</button>
      <span v-if="hasTurns" class="ttl-legend">
        <i class="ttl-dot ttl-dot--self" />{{ labels.self }}
        <i class="ttl-dot ttl-dot--peer" />{{ labels.peer }}
        <i class="ttl-dot ttl-dot--ov" />重叠 {{ overlaps.list.length }} 处
      </span>
      <span v-if="hasTurns" class="ttl-count">话轮 {{ turns.length }} 行 · {{ totalLabel }}</span>
    </div>

    <!-- ============ 正文 ============ -->
    <div class="ttl-body">
      <div v-if="!hasTurns" class="ttl-fallback">{{ emptyHint }}</div>

      <!-- 笔录（默认）：单栏线性 行号/时间/说话人/整句/重叠 chip -->
      <main v-else-if="!dualMode" class="ttl-transcript" aria-label="笔录正文">
        <article
          v-for="t in turns"
          :key="t.lineNo"
          class="ttl-turn"
          :class="[t.ch === 0 ? 'is-self' : 'is-peer', { active: t.lineNo === activeLineNo, seekable: canPlay }]"
          :title="canPlay ? `点击跳至 ${formatTurnClock(t.startSec)}` : '本条不可播放，无法定位试听'"
          @click="seekTo(t.startSec)"
        >
          <div class="ttl-ln">{{ formatLineNo(t.lineNo) }}</div>
          <div class="ttl-time">{{ formatTurnClock(t.startSec) }}–{{ formatTurnClock(t.endSec) }}</div>
          <div class="ttl-who">{{ labelOf(t.ch) }}</div>
          <div class="ttl-main">
            <p class="ttl-text">{{ t.text }}</p>
            <div v-if="chipsOf(t.lineNo).length" class="ttl-tag">
              <span
                v-for="(c, ci) in chipsOf(t.lineNo)"
                :key="ci"
                class="ttl-chip"
                :class="{ seekable: canPlay }"
                :title="canPlay ? '点击跳至重叠起点' : '本条不可播放，无法定位试听'"
                @click.stop="seekTo(c.fromSec)"
              >重叠 {{ c.dur.toFixed(2) }}s · 与第 {{ formatLineNo(c.otherLineNo) }} 行 · {{ c.role === 'interrupter' ? '插话' : '被插话' }} · 起 {{ formatTurnClock(c.fromSec) }}</span>
            </div>
          </div>
        </article>
      </main>

      <!-- 对轨模式：packRows 双道渲染（本卡唯一视图切换，两态都真渲染） -->
      <section v-else class="ttl-rows" aria-label="对轨视图">
        <div v-for="r in packed" :key="r.rowNo" class="ttl-row">
          <div class="ttl-row-time">
            <b>{{ formatTurnClock(r.startSec) }}</b>跨度 {{ (r.endSec - r.startSec).toFixed(1) }}s ·
            {{ r.lanes[0].length + r.lanes[1].length }} 句
          </div>
          <div class="ttl-col ttl-col--self">
            <div
              v-for="t in r.lanes[0]"
              :key="t.lineNo"
              class="ttl-item seekable"
              :class="{ active: t.lineNo === activeLineNo }"
              @click="seekTo(t.startSec)"
            >
              <div class="t">[{{ formatLineNo(t.lineNo) }}] {{ formatTurnClock(t.startSec) }}–{{ formatTurnClock(t.endSec) }}</div>
              <div class="x">{{ t.text }}</div>
            </div>
          </div>
          <div class="ttl-col ttl-col--peer">
            <div
              v-for="t in r.lanes[1]"
              :key="t.lineNo"
              class="ttl-item seekable"
              :class="{ active: t.lineNo === activeLineNo }"
              @click="seekTo(t.startSec)"
            >
              <div class="t">[{{ formatLineNo(t.lineNo) }}] {{ formatTurnClock(t.startSec) }}–{{ formatTurnClock(t.endSec) }}</div>
              <div class="x">{{ t.text }}</div>
            </div>
          </div>
        </div>
      </section>
    </div>

    <!-- ============ 播放条 ============ -->
    <footer class="ttl-player">
      <template v-if="canPlay">
        <button type="button" class="ttl-btn" @click="togglePlay">{{ isPlaying ? '⏸ 暂停' : '▶ 播放' }}</button>
        <span class="ttl-cur">{{ formatTurnClock(curSec) }} / {{ formatTurnClock(totalSec) }}</span>
        <input
          class="ttl-range"
          type="range"
          min="0"
          max="1000"
          step="1"
          :value="sliderValue"
          :disabled="totalSec <= 0"
          aria-label="播放进度"
          @pointerdown="dragging = true"
          @pointerup="dragging = false"
          @pointercancel="dragging = false"
          @input="onSlider"
          @change="onSliderCommit"
        >
        <button type="button" class="ttl-btn" :disabled="!canPrevOv" @click="jumpOv(-1)">↑ 上一处重叠</button>
        <button type="button" class="ttl-btn" :disabled="!canNextOv" @click="jumpOv(1)">下一处重叠 ↓</button>
      </template>
      <div v-else class="ttl-noplay">{{ noPlayText }}</div>
    </footer>

    <!-- 播放器属主：只此一个（宿主弹窗内不得再有第二个 audio，守卫钉） -->
    <audio
      v-if="audioSrc"
      ref="audioEl"
      class="ttl-audio"
      :src="audioSrc"
      preload="metadata"
      @loadedmetadata="onMeta"
      @durationchange="onMeta"
      @timeupdate="onTick"
      @play="isPlaying = true"
      @pause="isPlaying = false"
      @ended="isPlaying = false"
      @error="audioFailed = true"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from 'vue';
import { parseDialogue, dialogueFallbackText, monoDegradeInfo } from '../callAudio/dialogue';
import { speakerViewLabels } from '../callAudio/transcriptExport';
// 缺口阈值判定唯一出处（D7-1 评审 P1-1：口径/阈值类判定归 wavUtil，组件只转发）
import { billGapWarns } from '../callAudio/wavUtil';
import {
  buildTurns,
  buildOverlaps,
  packRows,
  jumpOverlapIndex,
  formatTurnClock,
  formatLineNo,
  timestampPrecisionLabel,
  TIMELINE_TIME_SEMANTIC_NOTE,
  type OverlapChip,
  type TimelineTurn,
} from '../callAudio/timelineLayout';
// appmedia 契约：媒体 URL 唯一出处（只传整数 id，禁手拼 file://）
import { recordingMediaUrl } from '../rendererUtil/mediaUrl';
import { formatDateTime } from '../rendererUtil/format';
import { useCallRecordingsStore } from '../stores/callRecordings';
import type { CallRecordingRow } from '../db/types';

const props = withDefaults(
  defineProps<{
    /** 复核对象行（store.current）；null = 弹窗还没取到数 */
    row?: CallRecordingRow | null;
    /** 可播性 = store.currentPlayable 的转发（权威判定在主进程 isPlayable，勿在此补条件） */
    playable?: boolean;
    /** 顶栏案号（宿主按 caseNumberCellLabel 口径传入；未归案/案件行未加载 → null → 「—」） */
    caseNumber?: string | null;
  }>(),
  { row: null, playable: false, caseNumber: null },
);

const store = useCallRecordingsStore();

/* ---------- 展示数据管线（全部纯函数派生，零判定内联） ---------- */
const parsed = computed(() => parseDialogue(props.row?.asr_dialogue_json ?? null));
const segments = computed(() => parsed.value?.segments ?? []);
const turns = computed<TimelineTurn[]>(() => buildTurns(segments.value));
const overlaps = computed(() => buildOverlaps(turns.value));
const packed = computed(() => packRows(turns.value));
const labels = computed(() => speakerViewLabels(segments.value));
const hasTurns = computed(() => turns.value.length > 0);

function labelOf(ch: 0 | 1): string {
  return ch === 0 ? labels.value.self : labels.value.peer;
}
function chipsOf(lineNo: number): OverlapChip[] {
  return overlaps.value.chipsByLine.get(lineNo) ?? [];
}

const timeSemantic = TIMELINE_TIME_SEMANTIC_NOTE;
const caseText = computed(() => props.caseNumber || '—');
const peerText = computed(() => props.row?.number || '—');
const startText = computed(() => formatDateTime(props.row?.call_start_ms ?? null));
const shaText = computed(() => (props.row?.master_sha256 ? props.row.master_sha256.slice(0, 12) : '—'));
const fileDurText = computed(() => {
  const v = props.row?.captured_sec;
  return v != null && v > 0 ? `${formatTurnClock(v)}（录音文件）` : '—';
});
const mismatch = computed(() => (props.row ? store.mismatchSec(props.row) : null));
const billText = computed(() => {
  const b = props.row?.bill_duration_sec;
  if (b == null) return '—';
  return mismatch.value != null ? `${formatTurnClock(b)}（与文件差 ${Math.abs(mismatch.value).toFixed(1)}s）` : formatTurnClock(b);
});
const billGapWarn = computed(() => billGapWarns(mismatch.value));
const precisionText = computed(() => {
  const t = timestampPrecisionLabel(turns.value);
  return t || '—';
});
const totalLabel = computed(() => {
  const t = turns.value[turns.value.length - 1];
  return t ? `末行 ${formatTurnClock(t.endSec)}` : '';
});

/** 无分句结构时把「为什么没有」说清楚（降级理由唯一出处 dialogueFallbackText） */
const emptyHint = computed(() => {
  const r = props.row;
  if (!r) return '没有可复核的录音行。';
  if (r.asr_status !== 'done') return '本条还没有分句转写，时间轴暂无内容（转写完成后自动出现）。';
  const d = monoDegradeInfo(r.asr_dialogue_json);
  if (d) return dialogueFallbackText(d.reason || null, { tried: d.tried, budget: d.budget });
  // P2-4：done 但既无话轮、整片文本也是空的（JSON 半截/丢失）——不能再指「文本见校对/编辑」，那里没有文本
  if (!(r.asr_text ?? '').trim()) {
    return '本条没有分句结构，也没有可显示的整片文本（转写数据可能不完整，可尝试重新转写）。';
  }
  return '本条是整片转写（没有分句结构），时间轴无话轮；文本见弹窗「校对 / 编辑整片文本」。';
});

/* ---------- 音频属主（appmedia 契约） ---------- */
const audioEl = ref<HTMLAudioElement | null>(null);
const audioSrc = computed(() => (props.playable && props.row ? recordingMediaUrl(props.row.id) : ''));
const audioFailed = ref(false);
const isPlaying = ref(false);
const curSec = ref(0);
/** 滑杆按下未松开的本地标志（P2-1）：拖动期间 timeupdate 不回写进度，松手 @change 才 seek */
const dragging = ref(false);
const audioDuration = ref(0);
const dualMode = ref(false);

/* watch 源全部原始值（字符串/数字）——getter 返新数组会自触发死循环（复核弹窗「只有转圈」事故红线） */
watch(audioSrc, () => {
  audioFailed.value = false;
  isPlaying.value = false;
  curSec.value = 0;
  audioDuration.value = 0;
  dualMode.value = false;
  dragging.value = false;
});

/* 作用域销毁（关窗/换行卸载）时停声保险带：audio 元素随组件消失前 onPause 未必触发（P2-5） */
onScopeDispose(() => {
  audioEl.value?.pause?.();
});

const canPlay = computed(() => !!audioSrc.value && !audioFailed.value);
const noPlayText = computed(() => {
  if (audioFailed.value) return '播放失败（文件不可读或已移动）';
  if (props.row) return `尚未封存或不可播放（当前状态：${props.row.status}），封存完成后此处才会出现播放器。`;
  return '没有可复核的录音行。';
});

const totalSec = computed(() => {
  if (Number.isFinite(audioDuration.value) && audioDuration.value > 0) return audioDuration.value;
  const cap = props.row?.captured_sec;
  if (cap != null && cap > 0) return cap;
  const last = turns.value[turns.value.length - 1];
  return last ? last.endSec : 0;
});

/** 当前活动行：start ≤ t 的最后一行（静音期保持最近句高亮，裁决版 paint 口径） */
const activeLineNo = computed(() => {
  const ts = turns.value;
  for (let i = ts.length - 1; i >= 0; i--) {
    if (ts[i].startSec <= curSec.value + 1e-6) return ts[i].lineNo;
  }
  return 0;
});

const sliderValue = computed(() =>
  totalSec.value > 0 ? Math.min(1000, Math.round((curSec.value / totalSec.value) * 1000)) : 0,
);

function seekTo(sec: number): void {
  if (!canPlay.value) return; // 不可播时点击不产生假动作（行 title 已说明原因）
  const el = audioEl.value;
  if (!el) return;
  try {
    el.currentTime = Math.max(0, sec);
    curSec.value = Math.max(0, sec);
  } catch {
    /* 播放器还没就绪：忽略，用户再点一次即可（沿用复核弹窗既有语义） */
  }
}

function togglePlay(): void {
  const el = audioEl.value;
  if (!el) return;
  if (el.paused) {
    void el.play?.()?.catch?.(() => {
      isPlaying.value = false;
    });
  } else {
    el.pause?.();
  }
}

/** 事件目标里的滑杆值 → 0..1000 夹取；非数 → null */
function sliderPos(e: Event): number | null {
  const v = Number((e.target as HTMLInputElement).value);
  return Number.isFinite(v) ? Math.max(0, Math.min(1000, v)) : null;
}

function onSlider(e: Event): void {
  if (dragging.value) return; // 拖动中只让原生 thumb 跟手，不 seek（P2-1：否则被 timeupdate 拽回）
  const pos = sliderPos(e); // 键盘改值无 pointerdown，仍即时 seek
  if (pos != null) seekTo((pos / 1000) * totalSec.value);
}

function onSliderCommit(e: Event): void {
  dragging.value = false;
  const pos = sliderPos(e);
  if (pos != null) seekTo((pos / 1000) * totalSec.value);
}

function onMeta(e: Event): void {
  const el = e.target as HTMLAudioElement | null;
  const d = el?.duration;
  if (d != null && Number.isFinite(d) && d > 0) audioDuration.value = d;
}
function onTick(e: Event): void {
  if (dragging.value) return; // 拖动期间不回写：进度显示冻结在按下前，松手 seek 后自然恢复（P2-1）
  const el = e.target as HTMLAudioElement | null;
  if (el) curSec.value = el.currentTime;
}

/* ---------- 跳重叠（越界 = 真禁用，不给按下去没反应的按钮） ---------- */
const canPrevOv = computed(() => jumpOverlapIndex(overlaps.value.starts, curSec.value, -1) >= 0);
const canNextOv = computed(() => jumpOverlapIndex(overlaps.value.starts, curSec.value, 1) >= 0);
function jumpOv(dir: 1 | -1): void {
  const idx = jumpOverlapIndex(overlaps.value.starts, curSec.value, dir);
  if (idx >= 0) seekTo(overlaps.value.starts[idx]);
}
</script>

<style scoped>
.ttl {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: #fff;
  border: 1px solid #ebeef5;
  border-radius: 6px;
  overflow: hidden;
  font-size: 13px;
  color: #181c22;
}

/* ---------- 顶栏 ---------- */
.ttl-top {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  padding: 8px 12px;
  border-bottom: 1px solid #dfe3e9;
}
.ttl-title {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
}
.ttl-meta {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: #5b6472;
}

/* ---------- 证据可信度条 ---------- */
.ttl-evidence {
  display: flex;
  gap: 0;
  flex-wrap: wrap;
  align-items: stretch;
  background: #fbfcfd;
  border-bottom: 1px solid #dfe3e9;
  font-size: 11.5px;
  color: #5b6472;
}
.ttl-cell {
  padding: 5px 12px;
  border-right: 1px solid #dfe3e9;
  display: flex;
  flex-direction: column;
  justify-content: center;
  white-space: nowrap;
}
.ttl-cell b {
  color: #181c22;
  font-weight: 600;
  font-family: Consolas, Menlo, monospace;
  font-size: 11px;
}
.ttl-cell .k {
  font-size: 10px;
  color: #8b94a3;
  letter-spacing: 0.4px;
}
.ttl-cell.warn b {
  color: #8a5a00;
}
.ttl-cell-sem {
  flex: 1;
  min-width: 240px;
  white-space: normal;
}

/* ---------- 工具栏 ---------- */
.ttl-toolbar {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
  padding: 6px 12px;
  border-bottom: 1px solid #dfe3e9;
}
.ttl-btn {
  font: inherit;
  font-size: 12px;
  padding: 3px 10px;
  border: 1px solid #dfe3e9;
  background: #fff;
  border-radius: 6px;
  cursor: pointer;
  color: #181c22;
}
.ttl-btn:hover {
  background: #f0f2f5;
}
.ttl-btn.on {
  background: #e7eefb;
  border-color: #a8c3ea;
  color: #123a72;
}
.ttl-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.ttl-legend {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 11.5px;
  color: #5b6472;
}
.ttl-dot {
  display: inline-block;
  width: 9px;
  height: 9px;
  border-radius: 2px;
  margin-right: 3px;
  vertical-align: -1px;
}
.ttl-dot--self {
  background: #8a4b1f;
}
.ttl-dot--peer {
  background: #2f5d9e;
}
.ttl-dot--ov {
  background: #b7791f;
}
.ttl-count {
  margin-left: auto;
  font-size: 11px;
  color: #8b94a3;
}

/* ---------- 正文 ---------- */
.ttl-body {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.ttl-fallback {
  padding: 18px 14px;
  font-size: 12.5px;
  line-height: 1.8;
  color: #909399;
  background: #fafafa;
  border-left: 2px solid #dcdfe6;
  margin: 12px;
}
.ttl-transcript {
  flex: 1;
  overflow: auto;
  padding: 8px 12px;
}
.ttl-turn {
  display: grid;
  grid-template-columns: 44px 118px 92px 1fr;
  gap: 8px;
  align-items: start;
  padding: 7px 8px;
  border-radius: 8px;
  border-bottom: 1px solid #f5f5f5;
}
.ttl-turn.seekable {
  cursor: pointer;
}
.ttl-turn.seekable:hover {
  background: #eef1f5;
}
.ttl-turn.active {
  background: #fff7e2;
  box-shadow: inset 0 0 0 1px #eccb7a;
}
.ttl-ln {
  font-size: 11px;
  line-height: 1.9;
  font-family: Consolas, Menlo, monospace;
  color: #8b94a3;
  text-align: right;
}
.ttl-time {
  font-size: 11px;
  line-height: 1.9;
  font-family: Consolas, Menlo, monospace;
  color: #5b6472;
  white-space: nowrap;
}
.ttl-who {
  font-size: 12px;
  font-weight: 600;
  line-height: 1.7;
  padding-left: 8px;
  white-space: nowrap;
}
.ttl-turn.is-peer .ttl-who {
  color: #2f5d9e;
  border-left: 3px solid #2f5d9e;
}
.ttl-turn.is-self .ttl-who {
  color: #8a4b1f;
  border-left: 3px double #8a4b1f;
}
.ttl-main {
  padding: 4px 10px;
  border-radius: 7px;
  border: 1px solid;
  min-width: 0;
}
.ttl-turn.is-peer .ttl-main {
  background: #eef3fa;
  border-color: #d9e5f5;
  border-left: 3px solid #2f5d9e;
}
.ttl-turn.is-self .ttl-main {
  background: #fbf2ea;
  border-color: #f2ddca;
  border-left: 3px double #8a4b1f;
}
.ttl-text {
  margin: 0;
  font-size: 14px;
  line-height: 1.9;
  white-space: pre-wrap;
  word-break: break-word;
}
.ttl-tag {
  margin-top: 5px;
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  align-items: center;
}
.ttl-chip {
  font-size: 11px;
  line-height: 1.7;
  padding: 1px 7px;
  border-radius: 10px;
  border: 1px solid #eccb7a;
  background: #fff3d6;
  color: #8a5a00;
}
.ttl-chip.seekable {
  cursor: pointer;
}
.ttl-chip.seekable:hover {
  background: #ffe9ad;
}

/* ---------- 对轨模式 ---------- */
.ttl-rows {
  flex: 1;
  overflow: auto;
  padding: 8px 12px;
}
.ttl-row {
  display: grid;
  grid-template-columns: 110px 1fr 1fr;
  gap: 8px;
  padding: 6px 8px;
  border: 1px solid #dfe3e9;
  border-radius: 8px;
  margin-bottom: 6px;
  background: #fff;
}
.ttl-row-time {
  font-size: 11px;
  line-height: 1.7;
  font-family: Consolas, Menlo, monospace;
  color: #5b6472;
}
.ttl-row-time b {
  display: block;
  color: #181c22;
  font-weight: 600;
}
.ttl-col {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.ttl-col .ttl-item {
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid;
}
.ttl-col--self .ttl-item {
  background: #fbf2ea;
  border-color: #f2ddca;
  border-left: 3px double #8a4b1f;
}
.ttl-col--peer .ttl-item {
  background: #eef3fa;
  border-color: #d9e5f5;
  border-left: 3px solid #2f5d9e;
}
.ttl-col .ttl-item.active {
  box-shadow: 0 0 0 2px #eccb7a;
}
.ttl-item .t {
  font-size: 10.5px;
  line-height: 1.6;
  font-family: Consolas, Menlo, monospace;
  color: #5b6472;
}
.ttl-item .x {
  font-size: 13px;
  line-height: 1.8;
  white-space: pre-wrap;
  word-break: break-word;
}
.ttl-item.seekable {
  cursor: pointer;
}

/* ---------- 播放条 ---------- */
.ttl-player {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding: 7px 12px;
  border-top: 1px solid #dfe3e9;
  background: #fff;
}
.ttl-cur {
  font-size: 12px;
  font-family: Consolas, Menlo, monospace;
  color: #5b6472;
  white-space: nowrap;
  min-width: 130px;
}
.ttl-range {
  flex: 1;
  min-width: 120px;
  accent-color: #b7791f;
  cursor: pointer;
}
.ttl-noplay {
  font-size: 12px;
  color: #909399;
}
.ttl-audio {
  display: none;
}
</style>
