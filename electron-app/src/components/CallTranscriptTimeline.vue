<!--
  通话录音转写 · 时间轴主视图（D7-1，2026-09-23）

  布局基准：docs/最终方案-录音转写HTML时间轴视图-裁决版-2026-09-22.html（顶栏 meta /
  证据可信度条 / 工具栏 / Canvas 迷你图导航 / 正文（笔录 ∨ 对轨）/ 播放条 / 校验抽屉 / 打印出件）。
  D7-1 建骨架与播放条；D7-2 补齐工具栏（搜索/筛选五态/数据校验/打印）、迷你图导航、跟随滚动。
  D7-3B 落逐句内联校对：**双击笔录行**编辑，草稿（键=dialogue.segmentKey，基线=存量校订）随宿主
  「确认保存」经 corrections-payload 事件提交（**零新按钮**，载荷构造唯一出处 correctionsPayloadOf）；
  「已校订」徽标＝键存在性派生，与 ⚠ 数据质量警示面完全分离。
  归案仍在宿主工作区侧栏（CasePickerField）；D7-4 落地的 SRT 导出与纪要复制同样在宿主
  （D8-1 起=CallRecordingWorkspace：顶栏导出双格式钮 / 侧栏纪要区复制按钮）——
  本时间轴组件自身不承载这些动作，没有功能的按钮一个都不出现。
  D7-6B 落**采集缺口面**（USB 断连自动重启续录的后果）：迷你图上的虚线竖线（位置=后段 offsetSec）、
  笔录正文化的「采集缺口」分隔行（只在筛选「全部」下出现，点击=seekTo 跳到缺口之后）、
  证据条缺口格、打印头的缺口行 + 出件不藏洞的缺口分隔行。位置/秒数/文案全部出自
  callAudio/spliceDisplay（本组件零判定、零文案）；无缺口 ⇒ 这一套面一个都不出现。

  四条不可让渡的实现原则：
   1. **展示零判定**：话轮/重叠/对轨/跳重叠全部出自 callAudio/timelineLayout.ts（零 IO 纯函数、
      表驱动单测钉）；说话人 label 出自 transcriptExport.speakerViewLabels（与气泡视图同口径，
      聚类件严禁「我方/对方」）；排序唯一出处 dialogue.orderSegments。
   2. **<audio> 属主在本 SFC**：URL 只走 rendererUtil/recordingMediaUrl（appmedia 契约，
      禁手拼 file://）；宿主工作区内不得再有第二个 audio 元素（源守卫钉 frontend.commGuards）。
      @error 行内「播放失败（文件不可读或已移动）」沿用 appmedia 显失败文案契约，src 变化复位。
   3. **证据条只报行字段真值**：SHA/文件时长/话单/精度全部来自 CallRecordingRow 与话轮实测形态，
      缺失显「—」，不得编造（时间戳精度一格按话轮 words 实测派生，不按供应商标注）。
   4. watch 源全部原始值（row.id / audioSrc 字符串），零数组源（死循环红线，见复核弹窗 T-5 事故注记）。
-->
<template>
  <div class="ttl">
    <!-- D8-1：屏显顶栏（旧 .ttl-top：标题+案号/对方/通话开始）上收宿主工作区顶栏——
         全页只留一条 meta 行，两屏各挂一份＝分叉起点。caseText/peerText/startText 仍喂
         打印附卷头（ttl-print-top），展示派生零丢失。 -->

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
      <!-- D7-6②：采集缺口格（有中断才出现）。缺口秒=墙钟缺失；与话单差值是两件事（那是静音期不出包） -->
      <div v-if="gapEvidence" class="ttl-cell warn">
        <span class="k">采集中断（缺口）</span><b>{{ gapEvidence }}</b>
      </div>
      <div class="ttl-cell">
        <span class="k">时间戳精度来源</span><b>{{ precisionText }}</b>
      </div>
      <div class="ttl-cell ttl-cell-sem">
        <span class="k">时间语义声明</span><span>{{ timeSemantic }}</span>
      </div>
    </section>

    <!-- P0-5：说话人归属诚实退化提示（非阻断；full/旧 JSON 无字段不显示） -->
    <div v-if="speakerNotice" class="ttl-speaker-notice">{{ speakerNotice }}</div>

    <!-- ============ 工具栏（D7-2：裁决版全部按钮出齐且逐个真接线，零假按钮） ============ -->
    <div class="ttl-toolbar">
      <span class="ttl-search">
        <input
          ref="searchEl"
          v-model="query"
          class="ttl-q"
          type="search"
          placeholder="搜索正文…（ / ）"
          aria-label="搜索正文"
          @keydown.enter.prevent="gotoHit(1)"
          @keydown.escape="clearSearch"
        >
        <span class="ttl-hits" :class="{ zero: !!query.trim() && !hits.length }">{{ hitCountText }}</span>
        <button
          type="button"
          class="ttl-btn"
          :disabled="!hits.length || hitIdx === 0"
          title="上一处命中（未定位时进最后一处；到第一处禁用，不环绕）"
          @click="gotoHit(-1)"
        >↑</button>
        <button
          type="button"
          class="ttl-btn"
          :disabled="!hits.length || hitIdx === hits.length - 1"
          title="下一处命中（未定位时进第一处；到最后一处禁用，不环绕）"
          @click="gotoHit(1)"
        >↓</button>
      </span>
      <span v-if="!isMiuiRow" class="ttl-fgroup" role="group" aria-label="筛选">
        <button
          v-for="f in filterButtons"
          :key="f.mode"
          type="button"
          class="ttl-btn"
          :class="{ on: filterMode === f.mode }"
          :disabled="dualMode && f.mode !== 'all'"
          :title="dualMode && f.mode !== 'all' ? '筛选在笔录视图生效（裁决版口径），先返回笔录' : f.title"
          @click="applyFilterMode(f.mode)"
        >{{ f.label }}</button>
      </span>
      <!-- B5 无对轨红线：MIUI 导入件恒单声道（听筒+麦克风混音），两声道轨不存在——
           对轨钮对其禁用并以 tooltip 呈现唯一出处说明（miuiNoDualTrackNote），
           绝不放开一个「点了只会看到空轨」的入口（假元件）；toggleDualMode 同挂谓词防程序性重入。 -->
      <button
        type="button"
        class="ttl-btn"
        :class="{ on: dualMode }"
        :disabled="isMiuiRow"
        :title="isMiuiRow ? miuiNoDualTrackNote() : ''"
        @click="toggleDualMode"
      >{{ dualMode ? '返回笔录' : '对轨模式' }}</button>
      <button type="button" class="ttl-btn" :class="{ on: auditOpen }" title="证据一致性检查（裁决版 #audit 生产移植，8 项）" @click="auditOpen = !auditOpen">数据校验</button>
      <button
        type="button"
        class="ttl-btn"
        :disabled="!hasTurns"
        :title="hasTurns ? '按附卷出件打印：隐藏工具栏/迷你图/播放条，附重叠清单页（导出在工作区顶栏，不归本视图）' : '暂无话轮可打印'"
        @click="doPrint"
      >打印</button>
      <span v-if="hasTurns" class="ttl-legend">
        <i class="ttl-dot ttl-dot--self" />{{ labels.self }}
        <i class="ttl-dot ttl-dot--peer" />{{ labels.peer }}
        <i class="ttl-dot ttl-dot--ov" />重叠 {{ overlaps.list.length }} 处
      </span>
      <span v-if="hasTurns" class="ttl-count">话轮 {{ turns.length }} 行 · {{ totalLabel }}</span>
      <!-- 件级「已校订」徽标（B 块：键存在性派生，非 ⚠ 警示面；含未保存草稿，保存后才落库） -->
      <span
        v-if="correctedCount"
        class="ttl-fixedtag"
        :title="correctedBadgeLabel(correctedCount) + '（按校订草稿键数，含未保存改动，随「确认保存」落库）· 与 ⚠ 数据质量警示分离，人工干预不等于数据有问题'"
      >{{ correctedBadgeLabel(correctedCount) }}</span>
    </div>

    <!-- ============ 迷你图导航（D7-2：真等比缩略 + 点击/拖拽定位 + 播放头随 timeupdate） ============ -->
    <section v-if="hasTurns" class="ttl-miniwrap" aria-label="全局概览导航">
      <div class="ttl-minihead">
        <b>全局概览导航</b>
        <span>真等比缩略 · 点击/拖拽定位（仅全局跳转，非逐行对齐）</span>
        <span class="ttl-legend">
          <i class="ttl-dot ttl-dot--peer" />{{ labels.peer }}<i class="ttl-dot ttl-dot--self" />{{ labels.self }}<i class="ttl-dot ttl-dot--ov" />重叠</span>
        <!-- D7-6②：缺口图例（虚线竖线＝采集中断边界；仅在真有缺口时出现，不给永恒图例） -->
        <span v-if="gapMarks.length" class="ttl-legend">
          <i class="ttl-dot ttl-dot--gap" />采集中断 {{ gapMarks.length }} 处</span>
      </div>
      <canvas
        ref="miniEl"
        class="ttl-mini"
        aria-label="通话全局缩略时间轴"
        @pointerdown="onMiniDown"
        @pointermove="onMiniMove"
        @pointerup="onMiniUp"
        @pointercancel="onMiniCancel"
      />
    </section>

    <!-- ============ 打印出件头（屏显 display:none；打印时排在笔录正文之前） ============ -->
    <section class="ttl-print ttl-print-top" aria-hidden="true">
      <div class="ttl-print-head">
        <h1>通话录音转写时间轴（附卷出件）</h1>
        <div>案号：{{ caseText }}&emsp;对方号码：{{ peerText }}&emsp;通话开始：{{ startText }}</div>
        <div>文件时长：{{ fileDurText }}&emsp;话单：{{ billText }}&emsp;SHA-256（前12位）：{{ shaText }}</div>
        <div>时间戳精度：{{ precisionText }}&emsp;话轮 {{ turns.length }} 行&emsp;实质重叠 {{ overlaps.list.length }} 处</div>
        <div>{{ timeSemantic }}&emsp;生成时间：{{ printAt }}</div>
        <!-- D7-6②：出件不藏洞——采集中断与缺口秒数必须上纸（正文里另有「采集缺口」分隔行）。
             F-1：「不补静音」与「时间跳变不是静音」两句都不在这里重写，引 spliceDisplay 的常量
             （同一句话一个出处：此前这句是第三份手写措辞，已漂移）。 -->
        <div v-if="gapEvidence" class="ttl-print-note">
          采集中断：{{ gapEvidence }}（{{ SPLICE_NO_SILENCE_NOTE }}；正文中的「采集缺口」分隔行即此处，{{ SPLICE_TIME_JUMP_NOTE }}）
        </div>
        <div class="ttl-print-note">机器线索不作为定性结论，仅供人工核验。</div>
      </div>
    </section>

    <!-- ============ 正文 ============ -->
    <div class="ttl-body">
      <div v-if="!hasRows" class="ttl-fallback">{{ emptyHint }}</div>

      <!-- 笔录（默认）：单栏线性 行号/时间/说话人/整句/重叠 chip（D7-2 起受搜索高亮与筛选可见性影响） -->
      <main
        v-else-if="!dualMode"
        ref="transcriptEl"
        class="ttl-transcript"
        aria-label="笔录正文"
        @wheel="follow = false"
        @scroll="onBodyScroll"
      >
        <!-- 修复轮 2 F-1：话轮与删空占位按时间交错为单一渲染列表（互补两半同源 segments 主轴） -->
        <template v-for="row in renderRows" :key="row.key">
          <article
            v-if="row.kind === 'turn'"
            class="ttl-turn"
            :data-ln="row.turn.lineNo"
            :class="[
              row.turn.ch === 0 ? 'is-self' : 'is-peer',
              {
                active: row.turn.lineNo === activeLineNo,
                seekable: canPlay,
                hit: hitSet.has(row.turn.lineNo),
                'hit-cur': row.turn.lineNo === curHitLine,
              },
            ]"
            :title="canPlay ? `点击跳至 ${formatTurnClock(row.turn.startSec)}` : '本条不可播放，无法定位试听'"
            @click="onTurnClick(row.turn)"
          >
            <div class="ttl-ln">{{ formatLineNo(row.turn.lineNo) }}</div>
            <div class="ttl-time">{{ formatTurnClock(row.turn.startSec) }}–{{ formatTurnClock(row.turn.endSec) }}</div>
            <div class="ttl-who">{{ labelOf(row.turn.ch) }}</div>
            <div class="ttl-main">
              <!-- D7-3B A 块：双击行进入内联编辑（零新按钮，提交随宿主「确认保存」）。
                   缓冲只在 blur 时进草稿；Esc 弃缓冲。行点击 seek 先行触发（双击=至多两次 seek，无害）。 -->
              <div v-if="editingKey === row.key" class="ttl-editbox" @click.stop>
                <textarea
                  :ref="setEditEl"
                  v-model="editText"
                  class="ttl-editarea"
                  rows="2"
                  aria-label="校订本句"
                  @keydown.escape.prevent="cancelEdit"
                  @blur="commitEdit(row.turn)"
                />
                <div class="ttl-edithint" :title="'ASR 原文：' + originalOf(row.turn)">
                  原文：{{ hintOneLine(originalOf(row.turn)) }}（改回与原文一致＝取消本句校订；清空＝本句从时间轴与各出件面剔除）
                </div>
              </div>
              <p v-else class="ttl-text" title="双击校对本句（改后随「确认保存」提交，无单独保存钮）" @dblclick="startEdit(row.turn)">{{ row.turn.text }}</p>
              <div v-if="chipsOf(row.turn.lineNo).length || warnOf(row.turn.lineNo).length || isCorrected(row.turn)" class="ttl-tag">
                <span
                  v-for="(c, ci) in chipsOf(row.turn.lineNo)"
                  :key="ci"
                  class="ttl-chip ttl-chip--ov"
                  :class="{ seekable: canPlay }"
                  :title="canPlay ? '点击跳至重叠起点' : '本条不可播放，无法定位试听'"
                  @click.stop="onChipClick(c)"
                >重叠 {{ c.dur.toFixed(2) }}s · 与第 {{ formatLineNo(c.otherLineNo) }} 行 · {{ c.role === 'interrupter' ? '插话' : '被插话' }} · 起 {{ formatTurnClock(c.fromSec) }}</span>
                <span
                  v-for="(w, wi) in warnOf(row.turn.lineNo)"
                  :key="'w' + wi"
                  class="ttl-chip ttl-chip--warn"
                  :title="'行级警示（字级降级 ∪ 句尾超界，timelineLayout.turnWarnReasons 口径）'"
                >⚠ {{ w }}</span>
                <span
                  v-if="isCorrected(row.turn)"
                  class="ttl-chip ttl-chip--fixed"
                  :title="'人工校订（ASR 原文：' + originalOf(row.turn) + '）· 与 ⚠ 数据质量警示两面分离'"
                >{{ CORRECTED_BADGE_LABEL }}</span>
              </div>
            </div>
          </article>
          <!-- 删空占位行（修复轮 2 F-1）：灰置+虚线、**无行号**（事实层序数不可占，占号 chip 全漂移）、
               无重叠 chip、永不显示 ASR 原文（清空动机常为出件去名；原文只在编辑态 hint）；
               双击=复用 startEdit 恢复入口（输入与原文一致＝删键恢复），点击=seekTo 同款定位。 -->
          <div
            v-else-if="row.kind === 'tomb'"
            class="ttl-turn ttl-tomb"
            :class="[row.tomb.ch === 0 ? 'is-self' : 'is-peer', { seekable: canPlay }]"
            :title="`本句已被校订删空：不出现在导出、打印与整片文本；双击可重新输入（输入与 ASR 原文一致＝恢复原句）。${canPlay ? `点击跳至 ${formatTurnClock(row.tomb.startSec)} 试听` : '本条不可播放，无法定位试听'}`"
            @click="onTombClick(row.tomb)"
          >
            <div class="ttl-ln" aria-hidden="true"></div>
            <div class="ttl-time">{{ formatTurnClock(row.tomb.startSec) }}–{{ formatTurnClock(row.tomb.endSec) }}</div>
            <div class="ttl-who">{{ labelOf(row.tomb.ch) }}</div>
            <div class="ttl-main">
              <div v-if="editingKey === row.key" class="ttl-editbox" @click.stop>
                <textarea
                  :ref="setEditEl"
                  v-model="editText"
                  class="ttl-editarea"
                  rows="2"
                  aria-label="重新输入已删空的句子"
                  @keydown.escape.prevent="cancelEdit"
                  @blur="commitEdit(row.tomb)"
                />
                <div class="ttl-edithint" :title="'ASR 原文：' + originalOf(row.tomb)">
                  原文：{{ hintOneLine(originalOf(row.tomb)) }}（输入与原文一致＝恢复原句；再次留空＝维持删空）
                </div>
              </div>
              <p v-else class="ttl-tombtext" @dblclick="startEdit(row.tomb)">已删空</p>
            </div>
          </div>
          <!-- 采集缺口分隔行（D7-6②）：位置=后一段在主档音频轴上的起点（缺口本身无音频、不补静音）。
               点击=跳至缺口之后音频恢复处（seekTo 单点；不可播时不产生假动作，title 说明原因，
               形态与话轮行同纪律）。形态（虚线上下的窄条 + 无行号无说话人列）与「已删空」占位行、
               话轮行都不同类，不会被读成一句话；缺口成因/秒数说明走 gapMarkerNote（唯一出处）。 -->
          <div
            v-else
            class="ttl-gap"
            :class="{ seekable: canPlay }"
            :title="gapTitle(row.gap)"
            @click="onGapClick(row.gap)"
          >
            <span class="ttl-gap-mark">采集缺口</span>
            <span class="ttl-gap-text">{{ gapMarkerText(row.gap) }}</span>
            <span class="ttl-gap-why">（第 {{ row.gap.nextIndex }} 段音频自 {{ formatTurnClock(row.gap.atSec) }} 起）</span>
          </div>
        </template>
        <div v-if="filterMode !== 'all' && !shownTurns.length" class="ttl-fallback">当前筛选没有匹配的话轮（行号保持原号，不重排）。</div>
      </main>

      <!-- 对轨模式：packRows 双道渲染（本卡唯一视图切换，两态都真渲染） -->
      <section v-else ref="rowsEl" class="ttl-rows" aria-label="对轨视图" @wheel="follow = false" @scroll="onBodyScroll">
        <!-- 修复轮 2 F-1 ⑤：对轨=读重叠，删空句不参与（不在 turns，packRows 无从分配）——接受；
             但 packed 空而有占位行时给一行诚实空态（指回笔录恢复入口），不许白屏。 -->
        <div v-if="!packed.length && tombs.length" class="ttl-fallback">
          对轨视图只呈现话轮与重叠；本条有 {{ tombs.length }} 句已被校订删空，不在此列——回「笔录」视图双击灰色占位行可重新输入恢复。
        </div>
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
              :data-ln="t.lineNo"
              :class="{ active: t.lineNo === activeLineNo }"
              @click="onTurnClick(t)"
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
              :data-ln="t.lineNo"
              :class="{ active: t.lineNo === activeLineNo }"
              @click="onTurnClick(t)"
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

    <!-- ============ 数据校验抽屉（D7-2：auditTimeline，只报事实不定性；D7-3B 起恒 8 项） ============ -->
    <aside v-if="auditOpen" class="ttl-drawer" aria-label="数据校验">
      <div class="ttl-drawerhead">
        <b>数据校验（证据一致性）</b>
        <button type="button" class="ttl-btn" @click="auditOpen = false">关闭</button>
      </div>
      <p class="ttl-drawerstats">
        话轮 {{ audit.stats.turnCount }} · 实质重叠 {{ audit.stats.overlapCount }} ·
        警示行 {{ audit.stats.warnLineCount }} · 字级不一致 {{ audit.stats.wordsMismatchCount }}
      </p>
      <ul class="ttl-checks">
        <!-- Y-1 三态：✓ 绿=通过 / ✗ 红=失败 / — 中性=未检查（未知不得染绿，也不得判红） -->
        <li
          v-for="(c, ci) in audit.checks"
          :key="ci"
          class="ttl-check"
          :class="c.pass === null ? 'unk' : c.pass ? 'ok' : 'no'"
        >
          <span class="m">{{ c.pass === null ? '—' : c.pass ? '✓' : '✗' }}</span>
          <div><b>{{ c.name }}</b><span class="d">{{ c.detail }}</span></div>
        </li>
      </ul>
      <p class="ttl-drawernote">机器线索不作为定性结论，仅供人工核验。</p>
    </aside>

    <!-- ============ 打印重叠清单页（ovpage 语义；屏显 display:none，另起一页） ============ -->
    <section class="ttl-print ttl-print-ov" aria-hidden="true">
      <h2>重叠清单</h2>
      <table v-if="ovPrint.length">
        <thead>
          <tr><th>#</th><th>区间</th><th>时长</th><th>话轮</th><th>插话方（后开口）</th><th>文本片段</th></tr>
        </thead>
        <tbody>
          <tr v-for="(o, oi) in ovPrint" :key="oi">
            <td>{{ oi + 1 }}</td>
            <td>{{ o.range }}</td>
            <td>{{ o.dur }}</td>
            <td>{{ o.lines }}</td>
            <td>{{ o.who }}</td>
            <td>{{ o.snippet }}</td>
          </tr>
        </tbody>
      </table>
      <p v-else>本通无实质重叠。</p>
      <p class="ttl-print-note">重叠仅表示发声时间交叠，不代表过错；本页由机器生成，须与录音原件核对。</p>
    </section>

    <!-- 播放器属主：只此一个（宿主工作区内不得再有第二个 audio，守卫钉） -->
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
import { computed, nextTick, onBeforeUnmount, onMounted, onScopeDispose, ref, watch } from 'vue';
import {
  parseDialogue,
  dialogueFallbackText,
  monoDegradeInfo,
  segmentKey,
  orderSegments,
  parseCorrections,
  applyCorrections,
  speakerAttributionNotice,
  type CorrectionEntry,
  type DialogueSegment,
} from '../callAudio/dialogue';
import { speakerViewLabels } from '../callAudio/transcriptExport';
// 缺口阈值判定唯一出处（D7-1 评审 P1-1：口径/阈值类判定归 wavUtil，组件只转发）
import { billGapWarns } from '../callAudio/wavUtil';
// D7-6②：采集缺口（中断区间）的**位置与文案唯一出处**（零依赖纯函数，表驱动单测钉）。
// 位置=后一段的 offsetSec（音频轴上的边界）；缺口秒=墙钟缺失、不进入音频（禁伪造静音），
// 所以缺口标记表达的是**时间跳变**：播放头到边界处即跨过一段无音频区间。
import {
  SPLICE_NO_SILENCE_NOTE,
  SPLICE_TIME_JUMP_NOTE,
  gapEvidenceText,
  gapInsertBefore,
  gapMarkerNote,
  gapMarkerText,
  parseSpliceLedger,
  spliceGapMarkers,
  type SpliceGapMarker,
  type SpliceLedger,
} from '../callAudio/spliceDisplay';
import {
  buildTurns,
  buildTombstones,
  buildOverlaps,
  packRows,
  jumpOverlapIndex,
  buildMiniBars,
  buildMiniOverlapBands,
  searchTurns,
  nextHitIndex,
  matchesFilter,
  buildWarnIndex,
  auditTimeline,
  overlapPrintSnippet,
  correctionsPayloadOf,
  CORRECTED_BADGE_LABEL,
  correctedBadgeLabel,
  formatTurnClock,
  formatLineNo,
  timestampPrecisionLabel,
  TIMELINE_TIME_SEMANTIC_NOTE,
  type OverlapChip,
  type TimelineFilterMode,
  type TimelineTombstone,
  type TimelineTurn,
} from '../callAudio/timelineLayout';
// appmedia 契约：媒体 URL 唯一出处（只传整数 id，禁手拼 file://）
import { recordingMediaUrl } from '../rendererUtil/mediaUrl';
import { formatDateTime } from '../rendererUtil/format';
// L-C：MIUI 导入件的时间轴如实呈现（无波形/无分句/失败证据），判据文案单源；
// M2（2026-11-13）转写接通后空态句只让位于「尚无正文」，有整片正文走单声道提示句
// B5：无对轨说明（对轨钮禁用态 tooltip 唯一出处；判据 isMiuiImportedRow 单源）
import {
  isMiuiImportedRow,
  miuiNoDualTrackNote,
  miuiTimelineEmptyText,
  miuiTimelineMonoText,
  miuiFailedNoPlayText,
} from '../rendererUtil/deviceCompatDisplay';
import { useCallRecordingsStore } from '../stores/callRecordings';
import type { CallRecordingRow } from '../db/types';

const props = withDefaults(
  defineProps<{
    /** 复核对象行（store.current）；null = 工作区还没取到数 */
    row?: CallRecordingRow | null;
    /** 可播性 = store.currentPlayable 的转发（权威判定在主进程 isPlayable，勿在此补条件） */
    playable?: boolean;
    /** 顶栏案号（宿主按 caseNumberCellLabel 口径传入；未归案/案件行未加载 → null → 「—」） */
    caseNumber?: string | null;
  }>(),
  { row: null, playable: false, caseNumber: null },
);

const store = useCallRecordingsStore();

/** D7-3B：校订载荷变化上报宿主（D8-1 起=CallRecordingWorkspace，随既有「确认保存/标记丢弃」经 store.confirm 提交） */
const emit = defineEmits<{ (e: 'corrections-payload', v: string | null): void }>();

/* ---------- 展示数据管线（全部纯函数派生，零判定内联） ---------- */
const parsed = computed(() => parseDialogue(props.row?.asr_dialogue_json ?? null));
/** ASR 原段（几何与原文；校订只替换 text，不动 start/end/ch ⇒ segmentKey 恒可回推） */
const rawSegments = computed(() => parsed.value?.segments ?? []);
/** P0-5：说话人归属诚实退化提示（dialogue.speakerAttributionNotice 单源；full/无字段 → null 不显示） */
const speakerNotice = computed(() => speakerAttributionNotice(parsed.value?.speakerAttribution));
/** 存量校订原文（corrections_json；写侧契约见 callRecordingService.confirmCallRecording JSDoc） */
const persistedRaw = computed(() => props.row?.corrections_json ?? null);
/**
 * 内联校对草稿（A 块）：键=segmentKey、值=CorrectionEntry。基线=存量（parseCorrections），
 * 编辑一句=写键（at=当前时刻）、改回 ASR 原文=删键、清空=合法校订（t:''）。
 */
const draft = ref<Map<string, CorrectionEntry>>(new Map());
/** confirm 的 correctionsJson 载荷：Y-A 三规则唯一构造点（timelineLayout §⑦），组件不序列化 */
const correctionsPayload = computed(() => correctionsPayloadOf(draft.value, persistedRaw.value));
/* F 块：turns 源改经 applyCorrections 有效读——时间轴/搜索/筛选/对轨/打印全呈现校订后文本。
   载荷为 null（未动/等价）时回退存量原文，两路对有效读等价。 */
const segments = computed(() => applyCorrections(rawSegments.value, correctionsPayload.value ?? persistedRaw.value));
const turns = computed<TimelineTurn[]>(() => buildTurns(segments.value));
const overlaps = computed(() => buildOverlaps(turns.value));
const packed = computed(() => packRows(turns.value));
const labels = computed(() => speakerViewLabels(segments.value));
const hasTurns = computed(() => turns.value.length > 0);
/* D7-6②：采集缺口标记（位置=后段 offsetSec；缺口秒=墙钟缺失）。数据源=行字段 integrity_json，
   判据/合并/文案全在 callAudio/spliceDisplay：非拼接件 ⇒ 空账 ⇒ 零标记（不出空标记面）。
   注意与上面的 `segments` 区分：那是 **ASR 对话分句**，这里的 segments 是**采集段**（USB 断连分段）。 */
const emptySpliceLedger: SpliceLedger = {
  segments: [],
  ledgerReadable: false,
  segmentCount: null,
  withAudioCount: null,
  gapSec: null,
  gapLowerBound: false,
};
const spliceLedger = computed(() => parseSpliceLedger(props.row?.integrity_json ?? null) ?? emptySpliceLedger);
const gapMarks = computed<SpliceGapMarker[]>(() => spliceGapMarkers(spliceLedger.value));
/** 证据条单元格文案（null＝无缺口、不出该格；部分时段未记录时明说是下界） */
const gapEvidence = computed(() => gapEvidenceText(gapMarks.value));
/* 修复轮 2 F-1：删空占位行（互补另一半=纯函数 buildTombstones；打印/对轨/搜索不消费它）。
   hasRows=正文空态谓词：全删空的录音**不是**「无分句结构」——emptyHint 只在无 turn 且无
   tombstone 时落位，末分支谎言（指路不存在的整片校对面）随结构收窄自动消失（文案零改动）。 */
const tombs = computed(() => buildTombstones(segments.value));
const tombByKey = computed(() => new Map(tombs.value.map((b) => [b.key, b])));
const hasRows = computed(() => turns.value.length > 0 || tombs.value.length > 0);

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
  // L-C/M2（2026-11-13）：MIUI 导入件恒无话轮（mono 结构是容器事实，不是缺能力）——
  // 有整片正文时走单声道提示句并指到正文真实出口（空态句不得盖住已产出的转写正文），
  // 尚无正文（未转写/排队/门禁 skipped/坏件失败）才落空态句；两句都不承诺「分句会出现」。
  // L-C 评审 P2-6：「文件格式未识别已保留证据」两句重复中的一份留在播放条
  // （miuiFailedNoPlayText），此处不再前置证据句。
  if (isMiuiImportedRow(r)) {
    return (r.asr_text ?? '').trim() ? miuiTimelineMonoText() : miuiTimelineEmptyText();
  }
  if (r.asr_status !== 'done') return '本条还没有分句转写，时间轴暂无内容（转写完成后自动出现）。';
  const d = monoDegradeInfo(r.asr_dialogue_json);
  if (d) return dialogueFallbackText(d.reason || null, { tried: d.tried, budget: d.budget });
  // P2-4：done 但既无话轮、整片文本也是空的（JSON 半截/丢失）——不能再指「文本见校对/编辑」，那里没有文本
  if (!(r.asr_text ?? '').trim()) {
    return '本条没有分句结构，也没有可显示的整片文本（转写数据可能不完整，可尝试重新转写）。';
  }
  return '本条是整片转写（没有分句结构），时间轴无话轮；文本见复核工作区右侧「校对 / 编辑整片文本」。';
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
  // D7-2：换行/换源后工具栏与导航状态全部回默认（搜索、筛选、抽屉、拖拽预览不留残态）
  query.value = '';
  hitIdx.value = -1;
  filterMode.value = 'all';
  auditOpen.value = false;
  miniDragging.value = false;
  miniPreviewSec.value = 0;
  follow.value = true;
  // D7-3B：换源即收起编辑器（缓冲未提交即弃；草稿由行身份 watch 负责重装）
  editingKey.value = null;
});

/* 作用域销毁（关窗/换行卸载）时停声保险带：audio 元素随组件消失前 onPause 未必触发（P2-5） */
onScopeDispose(() => {
  audioEl.value?.pause?.();
});

const canPlay = computed(() => !!audioSrc.value && !audioFailed.value);

/** L-C：该行 integrity.probeFailed（读面单源 store.parseIntegrity，不自行 JSON.parse） */
const rowProbeFailed = computed(() => {
  const r = props.row;
  return r ? store.parseIntegrity(r.integrity_json)?.probeFailed === true : false;
});

/**
 * B5：该行是否 MIUI 系统录音导入件（判据单源 isMiuiImportedRow，组件零本地字符串比较）。
 * 单声道混音没有可分轨的两个声道 ⇒ 对轨钮禁用、筛选/声道选择整族不渲染
 * （空对轨轨与假声道选择都是假元件；说话人徽标本已由 hasTurns 门挡住）。
 */
const isMiuiRow = computed(() => isMiuiImportedRow(props.row));

const noPlayText = computed(() => {
  if (audioFailed.value) return '播放失败（文件不可读或已移动）';
  if (props.row) {
    // 失败导入件：文件按证据保留但格式未识别，「封存完成后会出现播放器」对它是谎
    //（后端不会再封存它）；诚实句与出口指引单源 display。
    const ev = miuiFailedNoPlayText(props.row, rowProbeFailed.value);
    if (ev) return ev;
    return `尚未封存或不可播放（当前状态：${props.row.status}），封存完成后此处才会出现播放器。`;
  }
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
  // seekTo 的调用方全部是用户显式定位（行/chip/滑杆/迷你图/命中/跳重叠）：手动定位即关跟随，
  // 只有「按播放」重开跟随（togglePlay）；裁决版 state.follow 语义。
  follow.value = false;
  const el = audioEl.value;
  if (!el) return;
  try {
    el.currentTime = Math.max(0, sec);
    curSec.value = Math.max(0, sec);
  } catch {
    /* 播放器还没就绪：忽略，用户再点一次即可（语义沿用旧弹窗原样迁移） */
  }
}

function togglePlay(): void {
  const el = audioEl.value;
  if (!el) return;
  if (el.paused) {
    follow.value = true; // 裁决版 :943：按播放即重开跟随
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
  if (pos != null) seekTo((pos / 1000) * totalSec.value); // 手动拉进度经 seekTo 关跟随（裁决版 slider-input 口径）
}

function onMeta(e: Event): void {
  const el = e.target as HTMLAudioElement | null;
  const d = el?.duration;
  if (d != null && Number.isFinite(d) && d > 0) audioDuration.value = d;
}
function onTick(e: Event): void {
  // 滑杆或迷你图拖拽中都不回写：进度显示冻结在按下前，松手 seek 后自然恢复（P2-1 同一模式）
  if (dragging.value || miniDragging.value) return;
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

/* ==================== D7-2 ① 搜索（只认正文） ====================
   裁决版原型 textContent 连行号/时间/chip 一起命中属演示脏口径，生产只 searchTurns 命中正文；
   跳转不环绕（nextHitIndex 到头返 -1 ⇒ 按钮真禁用）。 */
const query = ref('');
const searchEl = ref<HTMLInputElement | null>(null);
const hitIdx = ref(-1);
const hits = computed(() => searchTurns(turns.value, query.value));
const hitSet = computed(() => new Set(hits.value));
const curHitLine = computed(() => (hitIdx.value >= 0 ? hits.value[hitIdx.value] ?? 0 : 0));
const hitCountText = computed(() => {
  if (!query.value.trim()) return '';
  return `${hitIdx.value + 1}/${hits.value.length}`; // 未定位时显示 0/N（不假装已跳到第一处）
});
const turnByLine = computed(() => new Map(turns.value.map((t) => [t.lineNo, t])));

watch(query, () => {
  hitIdx.value = -1;
  const first = hits.value[0];
  if (first != null) void nextTick(() => scrollToLine(first)); // 打字即带看到首处命中（不 seek，不动播放头）
});

function gotoHit(dir: 1 | -1): void {
  const next = nextHitIndex(hits.value, hitIdx.value, dir);
  if (next < 0) return;
  hitIdx.value = next;
  const line = hits.value[next];
  // 命中行被筛选隐藏 / 在对轨视图外 ⇒ 先切回能看见它的路径，不让 ↑↓ 静默失灵
  if (filterMode.value !== 'all' && !shownTurns.value.some((t) => t.lineNo === line)) filterMode.value = 'all';
  if (dualMode.value) dualMode.value = false;
  const t = turnByLine.value.get(line);
  if (t) seekTo(t.startSec);
  void nextTick(() => scrollToLine(line));
}

function clearSearch(): void {
  query.value = '';
  searchEl.value?.blur(); // Esc＝清空并退出（焦点归还页面）
}

/* ==================== D7-2 ② 筛选五态（只决定可见性，行号永不重排） ==================== */
const filterMode = ref<TimelineFilterMode>('all');
const overlapLines = computed(() => new Set(overlaps.value.chipsByLine.keys()));
const warnIndex = computed(() => buildWarnIndex(turns.value, { capturedSec: props.row?.captured_sec ?? null }));
const warnLines = computed(() => new Set(warnIndex.value.keys()));
const filterCtx = computed(() => ({ overlapLines: overlapLines.value, warnLines: warnLines.value }));
const shownTurns = computed(() =>
  filterMode.value === 'all'
    ? turns.value
    : turns.value.filter((t) => matchesFilter(t, filterMode.value, filterCtx.value)),
);
/** 按钮文案走 speakerViewLabels 单源（聚类件禁「我方/对方」）；「含警示」= 行级警示（turnWarnReasons 口径） */
const filterButtons = computed(() => {
  const l = labels.value;
  return [
    { mode: 'all' as TimelineFilterMode, label: '全部', title: '显示全部话轮' },
    { mode: 'ov' as TimelineFilterMode, label: '仅重叠', title: '仅参与实质重叠的行' },
    { mode: 'peer' as TimelineFilterMode, label: `仅${l.peer}`, title: `仅「${l.peer}」的行` },
    { mode: 'self' as TimelineFilterMode, label: `仅${l.self}`, title: `仅「${l.self}」的行` },
    { mode: 'warn' as TimelineFilterMode, label: '含警示', title: '有行级警示（字级降级 ∪ 句尾超界）的行' },
  ];
});
function applyFilterMode(m: TimelineFilterMode): void {
  if (dualMode.value && m !== 'all') return; // 对轨下已 :disabled，此处防程序性重入
  filterMode.value = m;
}
function warnOf(lineNo: number): string[] {
  return warnIndex.value.get(lineNo) ?? [];
}

/* ==================== D7-3B ⑧ 内联校对（逐句编辑，提交随宿主「确认保存」，零新按钮） ====================
   草稿 Map（键=dialogue.segmentKey 单一出处，值=CorrectionEntry）：基线=存量校订；
   编辑=写键（at=当前时刻 ISO）；改回 ASR 原文=删键；清空=合法校订（t:''，各出件面剔除该句）。
   载荷构造唯一出处 correctionsPayloadOf（Y-A 三规则），组件只转发、不手写序列化。 */
const editingKey = ref<string | null>(null);
const editText = ref('');
/**
 * F-1（修复轮 P1）：textarea 位于 `v-for="t in shownTurns"` 内，**字符串模板 ref 会被编译器
 * 收成数组**（ref_for:true ⇒ editEl.value 恒为 [HTMLTextAreaElement]，startEdit 里
 * `.focus()` 每次双击必抛未捕获 TypeError——可选链只挡 null/undefined，不挡「数组上无此方法」）。
 * 改函数 ref（Jerry 倾向方案）：v-if 保证至多一个实例渲染，卸载时 Vue 传 null ⇒ 单值语义天然成立。
 * 具名方法 + instanceof 守卫与内联 `as` 等义，且不依赖模板编译器的 TS 语法射程。
 */
const editEl = ref<HTMLTextAreaElement | null>(null);
function setEditEl(el: unknown): void {
  editEl.value = el instanceof HTMLTextAreaElement ? el : null;
}
const rawBySegmentKey = computed(
  () => new Map(rawSegments.value.map((s) => [segmentKey(s.ch, s.startSec, s.endSec), s.text])),
);
/** 件级徽标计数（B 块：键存在性派生；含未保存草稿——保存后才与存量合一） */
const correctedCount = computed(() => draft.value.size);
/**
 * 内联编辑的结构子集（修复轮 2 F-1）：话轮行与删空占位行**共用同一编辑器与提交守卫**——
 * TimelineTurn / TimelineTombstone 均结构满足；commitEdit 三重守卫（迟到 blur／未改字不虚盖 at／
 * 改回原文删键）对恢复三分支零新逻辑全覆盖（占位行键必在草稿里 ⇒ 空 blur＝维持删空，
 * 输入 ASR 原文＝删键恢复，输入新文本＝写键恢复）。
 */
type EditableSeg = Pick<DialogueSegment, 'ch' | 'startSec' | 'endSec' | 'text'>;
function turnKey(t: EditableSeg): string {
  return segmentKey(t.ch, t.startSec, t.endSec);
}
function originalOf(t: EditableSeg): string {
  return rawBySegmentKey.value.get(turnKey(t)) ?? t.text;
}
function isCorrected(t: EditableSeg): boolean {
  return draft.value.has(turnKey(t));
}
/** 编辑器提示行的原文回显（纯显示截断：不进载荷、不进打印面） */
function hintOneLine(s: string): string {
  const one = s.replace(/\s*\n\s*/g, '⏎');
  return one.length > 40 ? `${one.slice(0, 40)}…` : one;
}
function startEdit(t: EditableSeg): void {
  const k = turnKey(t);
  editingKey.value = k;
  editText.value = draft.value.get(k)?.text ?? originalOf(t);
  void nextTick(() => {
    editEl.value?.focus();
    editEl.value?.select();
  });
}
function commitEdit(t: EditableSeg): void {
  const k = turnKey(t);
  if (editingKey.value !== k) return; // 取消/卸载后的迟到 blur 不回写
  editingKey.value = null;
  const cur = draft.value.get(k);
  if (cur && cur.text === editText.value) return; // 字没改就 blur：保留原校订时刻，at 不虚盖
  const d = new Map(draft.value);
  if (editText.value === originalOf(t)) d.delete(k); // 改回 ASR 原文＝删键
  else d.set(k, { text: editText.value, at: new Date().toISOString() });
  draft.value = d;
}
function cancelEdit(): void {
  editingKey.value = null; // Esc 弃缓冲（草稿不动）
}

/* 换行 / 存量校订被外部改写 / **识别身份变化** ⇒ 草稿重装修、编辑器收起。
   F-2（修复轮 P1）：源必须含 asr_dialogue_json——重新转写时存量常本就是 NULL（NULL→NULL 不变），
   只认 id+存量则草稿持旧失配键不放：件级徽标与行级零 chip 自相矛盾，保存还会把**失配死数据
   写回 corrections_json**（破 D7-3A「失配键在写侧清空保证下不存在」不变量）。
   识别身份=分段结构本身，重新转写即复位；全串比较=精确身份（字符串仍是合法原始值源，无死循环红线）。
   immediate 保证首挂即从存量装基线。 */
watch(
  () => `${props.row?.id ?? 0}|${persistedRaw.value ?? ''}|${props.row?.asr_dialogue_json ?? ''}`,
  () => {
    draft.value = parseCorrections(persistedRaw.value);
    editingKey.value = null;
    editText.value = '';
  },
  { immediate: true },
);
/* 载荷变化实时上报宿主；immediate=新挂载必报基线（null），灭宿主残留上一行草稿 */
watch(correctionsPayload, (v) => emit('corrections-payload', v), { immediate: true });

/* ==================== 修复轮 2 F-1：笔录面交错渲染（话轮 ∪ 删空占位） ====================
   主轴=有效读 segments（防御性再过 orderSegments——排序唯一出处）；逐段查 key→turn：
   命中=原话轮行（markup/类名零改动），未命中=占位行（互补钉保证「未命中⇒必为删空段」）。
   tombstone 只在筛选 'all' 下出现（筛选按钮是**话轮**筛选，占位行非话轮——不进任何筛选口径）；
   :key=segmentKey（几何身份：lineNo 是事实层序数，占位行无号可占，混排列表两态共用一键域）。 */
type TranscriptRow =
  | { kind: 'turn'; key: string; turn: TimelineTurn }
  | { kind: 'tomb'; key: string; tomb: TimelineTombstone }
  /** D7-6②：采集缺口分隔行（非话轮：位置=后段 offsetSec，键带 gap: 前缀不与 segmentKey 撞） */
  | { kind: 'gap'; key: string; gap: SpliceGapMarker };
const shownTurnKeys = computed(() => new Set(shownTurns.value.map((t) => turnKey(t))));
/** 行（话轮/占位）在主档音频轴上的起点秒——缺口行按它插位（三态都在此收口，模板外无第二处） */
function rowStartSec(r: TranscriptRow): number {
  if (r.kind === 'turn') return r.turn.startSec;
  if (r.kind === 'tomb') return r.tomb.startSec;
  return r.gap.atSec;
}
/**
 * 缺口分隔行的插入位（**排序规则不在本组件**：单点在 spliceDisplay.gapInsertBefore）。
 * 同「已删空」占位行的纪律：缺口不是话轮，**只在筛选「全部」下出现**
 * （筛选按钮是话轮筛选，缺口行不进任何筛选口径）。
 */
function gapRow(m: SpliceGapMarker): TranscriptRow {
  return { kind: 'gap', key: `gap:${m.atSec}`, gap: m };
}

const renderRows = computed<TranscriptRow[]>(() => {
  const byKey = new Map(turns.value.map((t) => [turnKey(t), t]));
  const all = filterMode.value === 'all';
  const rows: TranscriptRow[] = [];
  for (const s of orderSegments(segments.value)) {
    const k = segmentKey(s.ch, s.startSec, s.endSec);
    const t = byKey.get(k);
    if (t) {
      if (all || shownTurnKeys.value.has(k)) rows.push({ kind: 'turn', key: k, turn: t });
    } else if (all) {
      const b = tombByKey.value.get(k);
      if (b) rows.push({ kind: 'tomb', key: k, tomb: b });
    }
  }
  if (!all || !gapMarks.value.length || !rows.length) return rows;
  // 缺口按音频位置插到「缺口之后第一行」之前（末尾遗留的追加到正文尾部）
  const split = gapInsertBefore(rows.map(rowStartSec), gapMarks.value);
  const out: TranscriptRow[] = [];
  rows.forEach((r, i) => {
    for (const m of split.before[i]) out.push(gapRow(m));
    out.push(r);
  });
  for (const m of split.tail) out.push(gapRow(m));
  return out;
});
function onTombClick(b: TimelineTombstone): void {
  seekTo(b.startSec); // 与话轮同款 seekTo 单点关跟随；无行号⇒不参与 active/跟随滚动（按 data-ln 查找天然跳过）
}
/** D7-6②：缺口行点击=跳到缺口之后音频恢复处（seekTo 单点；不可播时 seekTo 自身早退，不产生假动作） */
function onGapClick(m: SpliceGapMarker): void {
  seekTo(m.atSec);
}
/** 缺口行 title：成因/秒数说明唯一出处 gapMarkerNote + 点击语义（与话轮行同一套「不可播即说明原因」） */
function gapTitle(m: SpliceGapMarker): string {
  return `${gapMarkerNote(m)}${canPlay.value ? ` 点击跳至缺口之后（${formatTurnClock(m.atSec)}）试听` : ' 本条不可播放，无法定位试听'}`;
}

/* ==================== D7-2 ③ 跟随滚动（D7-1 挂账，评审 Tom P2-1） ====================
   规则（裁决版 :943/:999-1008）：按播放重开跟随（togglePlay）；一切手动定位关跟随（seekTo 单点）；
   wheel 关跟随；active 行变化 → scrollIntoView，120ms 节流，暂停时 smooth、播放中 auto（避免动画拖尾）。
   重开路径：再按一次播放，或任何 seek 到别处后再按播放。 */
const transcriptEl = ref<HTMLElement | null>(null);
const rowsEl = ref<HTMLElement | null>(null);
const follow = ref(true);
let followTimer = 0;
let followLastAt = 0;
let followPending = 0;

watch(activeLineNo, (ln) => {
  if (!follow.value || !ln || dualMode.value) return; // 对轨双栏无「行」几何，不跟随（报告列明）
  const wait = Math.max(0, 120 - (Date.now() - followLastAt));
  if (wait === 0 && !followTimer) {
    followLastAt = Date.now();
    scrollTurnIntoView(ln);
    return;
  }
  followPending = ln; // 节流窗口内只保留最新目标（快速推进时跳帧不跳行号）
  if (!followTimer) {
    followTimer = window.setTimeout(() => {
      followTimer = 0;
      if (followPending) {
        followLastAt = Date.now();
        scrollTurnIntoView(followPending);
        followPending = 0;
      }
    }, wait);
  }
});

function scrollTurnIntoView(lineNo: number): void {
  const el = transcriptEl.value?.querySelector(`[data-ln="${lineNo}"]`);
  el?.scrollIntoView({ block: 'nearest', behavior: isPlaying.value ? 'auto' : 'smooth' });
}
function scrollToLine(lineNo: number): void {
  const root = dualMode.value ? rowsEl.value : transcriptEl.value;
  const el = root?.querySelector(`[data-ln="${lineNo}"]`);
  el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

function onTurnClick(t: TimelineTurn): void {
  seekTo(t.startSec); // seekTo 单点关跟随
}
function onChipClick(c: OverlapChip): void {
  seekTo(c.fromSec);
}
function toggleDualMode(): void {
  if (isMiuiRow.value) return; // B5：单声道导入件无轨可对（disabled 已挡点击，此处防程序性重入，applyFilterMode 同族纪律）
  dualMode.value = !dualMode.value;
  void nextTick(() => drawMini()); // 视口带来源元素切换（笔录 ⇄ 对轨）
}

/* ==================== D7-2 ④ Canvas 迷你图导航 ====================
   真等比缩略（x = 时间/总时长）；三泳道=上对方/下我方按 ch 着色、重叠独立第三道（buildMiniBars /
   buildMiniOverlapBands 真消费，非装饰）；点击/拖拽定位——拖拽中 rAF 节流只画预览线、松手才 seek；
   播放头随 curSec（timeupdate 驱动，零新增定时器）。 */
const miniEl = ref<HTMLCanvasElement | null>(null);
const miniBars = computed(() => buildMiniBars(turns.value));
const miniBands = computed(() => buildMiniOverlapBands(overlaps.value));
const miniDragging = ref(false);
const miniPreviewSec = ref(0);
let miniMoveRaf = 0;
let miniRo: ResizeObserver | null = null;

/** Canvas 色板：渲染侧本地常量（裁决版 drawMini 同色系）；颜色非判定出处、无语义口径可谈，
 *  说话人**文案**唯一出处仍是 speakerViewLabels（图例在模板直接绑 labels.self/peer）。 */
const MINI_COLORS = {
  railPeer: '#e9edf2',
  railSelf: '#e9edf2',
  railOv: '#f3e3c4',
  barPeer: '#2f5d9e',
  barSelf: '#8a4b1f',
  bandOv: '#b7791f',
  viewport: 'rgba(24,28,34,0.10)',
  viewportStroke: '#94a3b8',
  playhead: '#c0392b',
  /** D7-6②：采集中断边界（虚线竖线）。与播放头（实线红）异形异色，避免误读成「当前进度」 */
  gapMark: '#7f1d1d',
} as const;

/** 重绘签名（原始值字符串——watch 源红线：getter 不返回新对象）；只含影响几何的因素 */
/**
 * 重绘签名（原始值字符串——watch 源红线）。T2-3 补齐两类漏触发：
 *  - `row.id`：换行后 curSec 复位到 0，若两通行数/重叠数/时长恰等 ⇒ 旧签名不变、无触发源、
 *    画布残留上一通行的色条几何（形状相同≠内容相同）——身份必须入签名；
 *  - `shownTurns.length`：切筛选改变可见行与容器 scrollHeight，暂停且不滚动的窗口内视口带
 *    依赖它重算，不入签名则视口带失真。
 * 修复轮 2 F-1 第七因子 `tombs.length`：删空占位行进入笔录正文滚动流（改变 scrollHeight），
 * 与 shownTurns.length 同理——不入签名则全删空/恢复瞬间视口带失真（六因子→七因子）。
 * D7-6B 第八因子 `gapMarks.length`：缺口标记是画布上的独立几何（虚线竖线），行数/重叠数
 * 全等时数据仍可能变（同 id 不可能，但换行后行数恰等可致旧签名不变）——入签名才是「几何变了必重绘」。
 */
const miniDrawKey = computed(
  () =>
    `${props.row?.id ?? 0}|${totalSec.value}|${miniBars.value.length}|${miniBands.value.length}|${shownTurns.value.length}|${dualMode.value ? 1 : 0}|${tombs.value.length}|${gapMarks.value.length}`,
);

function drawMini(): void {
  const canvas = miniEl.value;
  if (!canvas) return;
  const cssW = canvas.clientWidth;
  const cssH = canvas.clientHeight;
  if (!cssW || !cssH) return;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(cssW * dpr));
  const h = Math.max(1, Math.round(cssH * dpr));
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, w, h);
  const laneH = h / 3;
  ctx.fillStyle = MINI_COLORS.railPeer;
  ctx.fillRect(0, 0, w, laneH);
  ctx.fillStyle = MINI_COLORS.railSelf;
  ctx.fillRect(0, laneH, w, laneH);
  ctx.fillStyle = MINI_COLORS.railOv;
  ctx.fillRect(0, laneH * 2, w, laneH);
  const total = totalSec.value;
  if (total <= 0) return;
  const x = (sec: number): number => Math.max(0, Math.min(w, (sec / total) * w));
  for (const b of miniBars.value) {
    const bx = x(b.startSec);
    const bw = Math.max(dpr, x(b.endSec) - bx);
    const top = b.ch === 0 ? laneH : 0; // 上道=对方(ch1)，中道=我方(ch0)
    ctx.fillStyle = b.ch === 0 ? MINI_COLORS.barSelf : MINI_COLORS.barPeer;
    ctx.fillRect(bx, top + 2 * dpr, bw, laneH - 4 * dpr);
  }
  for (const bd of miniBands.value) {
    ctx.fillStyle = MINI_COLORS.bandOv;
    ctx.fillRect(x(bd.startSec), laneH * 2 + 2 * dpr, Math.max(dpr, x(bd.endSec) - x(bd.startSec)), laneH - 4 * dpr);
  }
  // 视口带＝滚动比例投影（行高不均 ⇒ 比例近似，与裁决版同口径；故头注写明「仅全局跳转」）
  const root = dualMode.value ? rowsEl.value : transcriptEl.value;
  if (root && root.scrollHeight > 0) {
    const bx = (root.scrollTop / root.scrollHeight) * w;
    const bw = Math.max(2 * dpr, (root.clientHeight / root.scrollHeight) * w);
    ctx.fillStyle = MINI_COLORS.viewport;
    ctx.fillRect(bx, 0, bw, h);
    ctx.strokeStyle = MINI_COLORS.viewportStroke;
    ctx.lineWidth = dpr;
    ctx.strokeRect(bx, 0.5 * dpr, bw, h - dpr);
  }
  // D7-6②：采集中断边界（虚线竖线，贯穿三泳道）——缺口期间没有音频（不补静音），
  // 所以画布上这段区间本来就没有色条；虚线的作用是标明**时间跳变发生在这里**。
  // 画在播放头之前 ⇒ 播放头（实线）恒在最上层，不被盖住。
  if (gapMarks.value.length) {
    ctx.save();
    ctx.setLineDash([4 * dpr, 3 * dpr]);
    ctx.strokeStyle = MINI_COLORS.gapMark;
    ctx.lineWidth = 2 * dpr;
    for (const m of gapMarks.value) {
      const gx = x(m.atSec);
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, h);
      ctx.stroke();
    }
    ctx.restore();
  }
  const head = miniDragging.value ? miniPreviewSec.value : curSec.value;
  ctx.strokeStyle = MINI_COLORS.playhead;
  ctx.lineWidth = 1.5 * dpr;
  const hx = x(head);
  ctx.beginPath();
  ctx.moveTo(hx, 0);
  ctx.lineTo(hx, h);
  ctx.stroke();
}

function miniFrac(e: PointerEvent): number | null {
  const canvas = miniEl.value;
  if (!canvas) return null;
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0) return null;
  return Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
}
function onMiniDown(e: PointerEvent): void {
  if (!canPlay.value || totalSec.value <= 0) return; // 不可播 ⇒ 导航条无假交互（仍展示形状）
  miniEl.value?.setPointerCapture?.(e.pointerId);
  miniDragging.value = true;
  const f = miniFrac(e);
  if (f != null) miniPreviewSec.value = f * totalSec.value;
  drawMini();
}
function onMiniMove(e: PointerEvent): void {
  if (!miniDragging.value) return;
  const f = miniFrac(e);
  if (f != null) miniPreviewSec.value = f * totalSec.value;
  if (!miniMoveRaf) {
    miniMoveRaf = requestAnimationFrame(() => {
      miniMoveRaf = 0;
      drawMini(); // 拖拽中节流：每帧至多重绘一次，seek 留到松手
    });
  }
}
function onMiniUp(e: PointerEvent): void {
  if (!miniDragging.value) return;
  miniDragging.value = false;
  const f = miniFrac(e);
  if (f != null) seekTo(f * totalSec.value); // 松手到位（seekTo 关跟随）
  // T2-4 无条件补重绘：f!=null 但 seekTo 因 canPlay 在拖拽期间翻转（audio @error / 换行）而早退时，
  // curSec 不变 ⇒ watch(curSec) 不触发 ⇒ 播放头会冻结在拖拽预览的最后一帧。这里强制落回真实位置。
  drawMini();
}
function onMiniCancel(): void {
  miniDragging.value = false; // pointercancel：放弃预览，播放头回到真实位置
  drawMini();
}
function onBodyScroll(): void {
  if (!isPlaying.value) drawMini(); // 播放中由 timeupdate→curSec watch 覆盖，避免双触发
}

/* watch 源全部原始值：curSec 数字 / miniDrawKey 字符串 / miniEl 元素引用（挂载时机） */
watch(curSec, () => drawMini());
watch(miniDrawKey, () => drawMini());
watch(miniEl, (el) => {
  miniRo?.disconnect();
  miniRo = null;
  if (el && typeof ResizeObserver !== 'undefined') {
    miniRo = new ResizeObserver(() => drawMini()); // 窗口/弹窗宽度变化重绘（不 watch 尺寸对象）
    miniRo.observe(el);
  }
  void nextTick(() => drawMini());
});

/* ==================== D7-2 ⑤ 数据校验抽屉 ====================
   检查项全部出自 auditTimeline（纯函数，D7-3B 起**恒 8 项**）；第 7 项「整录完整性」注入
   store.integrityHints 口径，第 8 项「重叠覆盖完备性」（T2-6 吸收）纯几何重算防漏算，
   组件零判定。行级警示（筛选「含警示」同源）在正文行内以 ⚠ chip 呈现；
   ⚠（数据质量）与「已校订」（人工干预）是两面，判定与文案各自单源、互不掺混。 */
const auditOpen = ref(false);
const audit = computed(() =>
  auditTimeline(turns.value, overlaps.value, packed.value, {
    capturedSec: props.row?.captured_sec ?? null,
    recordingHints: props.row ? store.integrityHints(props.row) : [],
  }),
);

/* ==================== D7-2 ⑥ 打印（附卷出件；不劫持全局打印） ====================
   门控：body.print-timeline 类只在 doPrint 期间存在；恒先回笔录全量（裁决版 print 前
   applyFilter('all')），重叠清单页照 ovpage 语义。

   T2-2（评审轮）· 与系统打印对话框的竞态：用户停留 >2s 是常态，兜底计时器提前摘类 ⇒
   此后渲染的打印件丢全部门控规则出垃圾件。三层处置（2s 兜底本体保留——Electron 有
   afterprint 不派发历史坑，只能做成可清理、可重挂）：
    1) 计时器句柄入 printFallbackTimer：doPrint 开头清（旧会话计时器不得误清新会话）、
       printDone 内清；setTimeout 注册挪到 window.print() **之前**（print 抛错兜底不悬空）；
    2) beforeprint → printRemountGate：会话未结束（!printClosed）就把被摘的门控类补挂回去；
    3) 清理三路径恒收口于 printDone（afterprint / 兜底 2s / onBeforeUnmount），
       beforeprint 与 afterprint 成对退订。 */
const printAt = ref('');
let printClosed = false;
let printFallbackTimer = 0;
function printDone(): void {
  if (printClosed) return;
  printClosed = true;
  if (printFallbackTimer) {
    clearTimeout(printFallbackTimer);
    printFallbackTimer = 0;
  }
  document.body.classList.remove('print-timeline');
  window.removeEventListener('afterprint', printDone);
  window.removeEventListener('beforeprint', printRemountGate);
}
function printRemountGate(): void {
  // 打印渲染前触发：若兜底已在对话框期间提前摘类而会话未清理，重新挂回门控
  if (!printClosed) document.body.classList.add('print-timeline');
}
const ovPrint = computed(() =>
  overlaps.value.list.map((o) => {
    const a = turnByLine.value.get(o.a);
    const b = turnByLine.value.get(o.b);
    const it = turnByLine.value.get(o.interrupter);
    return {
      range: `${formatTurnClock(o.from)}–${formatTurnClock(o.to)}`,
      dur: `${o.dur.toFixed(2)}s`,
      lines: `${formatLineNo(o.a)} ↔ ${formatLineNo(o.b)}`,
      who: it ? `${labelOf(it.ch)}（第 ${formatLineNo(o.interrupter)} 行）` : formatLineNo(o.interrupter),
      // Y-4：两侧各截 26 字（overlapPrintSnippet 纯函数单源），A 超长不再吞掉 B
      snippet: overlapPrintSnippet(a?.text ?? '', b?.text ?? ''),
    };
  }),
);
async function doPrint(): Promise<void> {
  if (!hasTurns.value) return;
  query.value = '';
  filterMode.value = 'all';
  dualMode.value = false;
  auditOpen.value = false;
  editingKey.value = null; // 编辑框不参与出件（缓冲弃置；已提交草稿随有效读进正文＝F 块语义）
  printAt.value = formatDateTime(Date.now());
  if (printFallbackTimer) {
    clearTimeout(printFallbackTimer); // 上一次打印的兜底计时器不得误清这一次（T2-2）
    printFallbackTimer = 0;
  }
  printClosed = false;
  document.body.classList.add('print-timeline');
  window.addEventListener('beforeprint', printRemountGate);
  window.addEventListener('afterprint', printDone);
  // Y-2 时序红线：状态重置只改了 ref，DOM 重渲染（对轨→笔录切换、抽屉卸载）在下一个微任务 flush。
  // 同步 window.print() 会让 Chromium 对**旧 DOM**拍快照——对轨态下笔录 DOM 不存在，
  // 出件「只剩打印头+重叠清单、整篇笔录缺失」；筛选态下只印匹配行。必须先 await nextTick()。
  await nextTick();
  // 兜底计时在 print() **之前**注册：window.print() 若抛，2s 后仍能收口清理（T2-2）
  printFallbackTimer = window.setTimeout(printDone, 2000);
  window.print();
}

/* ==================== D7-2 ⑦ 热键 + 退订（订阅必须可退订红线） ====================
   只做任务书点名的 `/` 聚焦与 Esc 退出；裁决版 J/K/空格/[ ] 不搬（报告列明偏差）。 */
function onHotkey(e: KeyboardEvent): void {
  const tag = (e.target as HTMLElement | null)?.tagName ?? '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return; // 打字时不抢键
  if (e.key === '/') {
    e.preventDefault();
    searchEl.value?.focus();
  }
}
onMounted(() => {
  window.addEventListener('keydown', onHotkey);
  void nextTick(() => drawMini());
});
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onHotkey);
  miniRo?.disconnect();
  if (miniMoveRaf) cancelAnimationFrame(miniMoveRaf);
  if (followTimer) clearTimeout(followTimer);
  printDone();
});
</script>

<style scoped>
.ttl {
  position: relative; /* 校验抽屉覆盖定位的参照系 */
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

/* 屏显顶栏一族（.ttl-top/.ttl-title/.ttl-meta）随 D8-1 上收宿主工作区顶栏删除；
   meta 三值（案号/对方/通话开始）仍由打印附卷头消费（数据路径未动）。 */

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

/* P0-5：说话人归属诚实退化提示（非阻断横幅，证据条与工具栏之间） */
.ttl-speaker-notice {
  padding: 5px 12px;
  font-size: 11.5px;
  line-height: 1.6;
  color: #8a5a00;
  background: #fdf6ec;
  border-bottom: 1px solid #dfe3e9;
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
/* D7-6②：缺口图例（短虚线块；画布上的缺口竖线是同色虚线，异形于播放头实线） */
.ttl-dot--gap {
  width: 3px;
  border-radius: 0;
  background: #7f1d1d;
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
/* 修复轮 2 F-1 删空占位行：继承 .ttl-turn 网格（同列对位），灰字+虚线框弱化存在感。
   选择器与 .ttl-turn.is-* .ttl-main 同特异度、后置覆盖（is-self/is-peer 底色边框让位于占位形态）。
   出件排除（display:none）归宿主 CallRecordingWorkspace 非scoped打印块同类名（T2-1 同门不同树出处纪律），
   本文件只管屏显形态。 */
.ttl-turn.ttl-tomb .ttl-main {
  background: #fafbfc;
  border-color: #cbd2dc;
  border-style: dashed;
}
.ttl-tombtext {
  margin: 0;
  font-size: 13px;
  line-height: 1.9;
  color: #98a2b0;
  font-style: italic;
  cursor: text;
  user-select: none;
}
/* 采集缺口分隔行（D7-6②，屏显形态）：虚线上下的窄条，横跨整行（无行号/说话人列），
   与话轮行、已删空占位行都不同类——不会被误读成一句话。点击=跳至缺口之后（seekTo 单点）。
   出件形态（打印规则）归本文件非 scoped 打印块（同一类名，同门不同树）。 */
.ttl-gap {
  display: flex;
  gap: 8px;
  align-items: baseline;
  flex-wrap: wrap;
  margin: 6px 0;
  padding: 3px 8px;
  border-top: 1px dashed #c0392b;
  border-bottom: 1px dashed #c0392b;
  background: #fdf5f5;
  font-size: 11.5px;
  color: #7f1d1d;
}
.ttl-gap.seekable {
  cursor: pointer;
}
.ttl-gap.seekable:hover {
  background: #fbe9e9;
}
.ttl-gap-mark {
  font-weight: 700;
}
.ttl-gap-text {
  color: #181c22;
}
.ttl-gap-why {
  color: #8b94a3;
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

/* ---------- 工具栏控件（D7-2） ---------- */
.ttl-search {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.ttl-q {
  font: inherit;
  font-size: 12px;
  width: 180px;
  padding: 3px 8px;
  border: 1px solid #dfe3e9;
  border-radius: 6px;
  color: #181c22;
  background: #fff;
}
.ttl-q:focus {
  outline: 2px solid #a8c3ea;
  border-color: #a8c3ea;
}
.ttl-hits {
  font-size: 11px;
  font-family: Consolas, Menlo, monospace;
  color: #5b6472;
  min-width: 42px;
  text-align: center;
}
.ttl-hits.zero {
  color: #b03a38;
}
.ttl-fgroup {
  display: inline-flex;
  gap: 4px;
  padding-right: 8px;
  border-right: 1px solid #dfe3e9;
}

/* ---------- 迷你图（D7-2） ---------- */
.ttl-miniwrap {
  border-bottom: 1px solid #dfe3e9;
  padding: 4px 12px 8px;
  background: #fbfcfd;
}
.ttl-minihead {
  display: flex;
  gap: 10px;
  align-items: baseline;
  flex-wrap: wrap;
  font-size: 11px;
  color: #5b6472;
}
.ttl-minihead b {
  font-size: 11.5px;
  color: #181c22;
}
.ttl-minihead .ttl-legend {
  margin-left: auto;
}
.ttl-mini {
  display: block;
  width: 100%;
  height: 62px;
  cursor: crosshair;
}

/* ---------- 命中高亮 / 警示 chip（D7-2） ---------- */
.ttl-turn.hit {
  box-shadow: inset 0 0 0 1px #eccb7a;
}
.ttl-turn.hit-cur {
  outline: 2px solid #b7791f;
  outline-offset: -2px;
}
.ttl-chip--warn {
  border-color: #e3b7b6;
  background: #fdf0f0;
  color: #a13d3b;
}

/* ---------- 内联校对（D7-3B）：徽标与编辑器。已校订=蓝灰（人工干预），与 ⚠ 红（数据质量）异色 ---------- */
.ttl-chip--fixed {
  border-color: #b7cdf0;
  background: #eef3fa;
  color: #123a72;
}
.ttl-fixedtag {
  font-size: 11px;
  padding: 2px 9px;
  border-radius: 10px;
  border: 1px solid #b7cdf0;
  background: #eef3fa;
  color: #123a72;
  white-space: nowrap;
}
.ttl-editbox {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ttl-editarea {
  font: inherit;
  font-size: 14px;
  line-height: 1.9;
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
  padding: 4px 8px;
  border: 1px solid #a8c3ea;
  border-radius: 6px;
  color: #181c22;
  background: #fff;
}
.ttl-editarea:focus {
  outline: 2px solid #a8c3ea;
}
.ttl-edithint {
  font-size: 10.5px;
  color: #8b94a3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ---------- 校验抽屉（D7-2） ---------- */
.ttl-drawer {
  position: absolute;
  top: 12px;
  right: 12px;
  width: 320px;
  max-height: calc(100% - 24px);
  overflow: auto;
  background: #fff;
  border: 1px solid #dfe3e9;
  border-radius: 8px;
  box-shadow: 0 6px 18px rgba(24, 28, 34, 0.18);
  padding: 8px 10px;
  z-index: 5;
}
.ttl-drawerhead {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.ttl-drawerstats {
  margin: 6px 0;
  font-size: 11px;
  color: #5b6472;
}
.ttl-checks {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ttl-check {
  display: flex;
  gap: 6px;
  font-size: 11.5px;
  line-height: 1.55;
}
.ttl-check b {
  display: block;
  font-weight: 600;
}
.ttl-check .d {
  color: #5b6472;
}
.ttl-check .m {
  font-weight: 700;
  width: 14px;
  flex: none;
}
.ttl-check.ok .m {
  color: #2c7a4b;
}
.ttl-check.no .m,
.ttl-check.no b {
  color: #a13d3b;
}
/* Y-1 未知态：中性灰，不绿不红（「未检查」既非通过也非失败） */
.ttl-check.unk .m {
  color: #8b94a3;
}
.ttl-drawernote {
  margin: 8px 0 0;
  font-size: 10.5px;
  color: #8b94a3;
}

/* ---------- 打印块：屏显恒隐藏（样式在下方非 scoped 的 @media print 层） ---------- */
.ttl-print {
  display: none;
}
.ttl-print-head h1 {
  font-size: 15pt;
  margin: 0 0 6px;
}
.ttl-print-head div {
  font-size: 10.5pt;
  margin: 2px 0;
}
.ttl-print-ov h2 {
  font-size: 12.5pt;
  margin: 14px 0 6px;
}
.ttl-print-note {
  font-size: 9.5pt;
  color: #555;
}
</style>

<!--
  打印出件层（D7-2）**非 scoped**：需要穿透宿主工作区正文容器（.ttl-body）的
  overflow/max-height 裁剪才能跨页排版。门控 body.print-timeline 类**只由本组件 doPrint 施加**、
  printDone（afterprint + 2s 兜底 + 卸载）清理——其他页面的打印路径完全不受影响
  （全仓 window.print 仅此一处，@page 无共享者）。
  D8-1：旧宿主是 teleport 到 body 的 el-dialog（本层当时代管 overlay 链的裁剪释放）；
  现宿主是全页工作区，App 布局链（el-container/el-aside/el-main）与 crw-* 几何的释放
  **归宿主非 scoped 打印块**（T2-1「谁持布局类谁管打印块」）——本层不再点名任何宿主类。
-->
<style>
@media print {
  @page {
    size: A4;
    margin: 16mm 14mm;
  }
  /* 整体隐藏、只放 .ttl 子树可见（visibility 保留几何，配合下面的裁剪释放） */
  body.print-timeline * {
    visibility: hidden;
  }
  body.print-timeline .ttl,
  body.print-timeline .ttl * {
    visibility: visible;
  }
  /* 本组件自持的正文容器：释放滚动/限高裁剪，否则内容在第一页后被截断 */
  body.print-timeline .ttl-body {
    position: static !important;
    overflow: visible !important;
    max-height: none !important;
    height: auto !important;
    display: block !important;
    background: none !important;
  }
  /* 交互 chrome 一律不出件（任务书：隐藏工具栏/迷你图/播放条） */
  body.print-timeline .ttl-evidence,
  body.print-timeline .ttl-toolbar,
  body.print-timeline .ttl-miniwrap,
  body.print-timeline .ttl-player,
  body.print-timeline .ttl-audio,
  body.print-timeline .ttl-drawer,
  body.print-timeline .ttl-rows {
    display: none !important;
  }
  body.print-timeline .ttl {
    display: block;
    position: static;
    height: auto;
    overflow: visible;
    border: none;
    border-radius: 0;
    color: #000;
  }
  body.print-timeline .ttl-transcript {
    overflow: visible;
    padding: 0;
  }
  /* 话轮：网格改行式，芯片降级为纯文字，话轮不跨页断行 */
  body.print-timeline .ttl-turn {
    display: block;
    break-inside: avoid;
    page-break-inside: avoid;
    border-bottom: 1px dotted #999;
    border-radius: 0;
    background: none;
    box-shadow: none;
    outline: none;
    padding: 4px 0;
  }
  body.print-timeline .ttl-ln,
  body.print-timeline .ttl-time,
  body.print-timeline .ttl-who,
  body.print-timeline .ttl-main {
    display: inline;
    background: none;
    border: none;
    padding: 0;
    text-align: left;
  }
  body.print-timeline .ttl-ln::after {
    content: '] ';
  }
  body.print-timeline .ttl-ln::before {
    content: '[ ';
  }
  body.print-timeline .ttl-who {
    font-weight: 700;
  }
  body.print-timeline .ttl-who::after {
    content: '：';
  }
  body.print-timeline .ttl-text {
    display: inline;
    font-family: SimSun, 'Songti SC', serif;
    font-size: 12.5pt;
    line-height: 1.75;
  }
  body.print-timeline .ttl-tag {
    display: inline;
    margin: 0;
  }
  body.print-timeline .ttl-chip {
    background: none;
    border: none;
    padding: 0 6px 0 0;
    font-size: 9.5pt;
    color: #333;
  }
  /* D7-6②：缺口分隔行照上纸——**出件不藏洞**（打印件里看不到采集中断＝把不完整冒充完整）。
     与屏显同为一族形态（虚线上下的窄条），不跨页断行；缺口秒数/成因文字一体出件。 */
  body.print-timeline .ttl-gap {
    display: block;
    break-inside: avoid;
    page-break-inside: avoid;
    margin: 4px 0;
    padding: 2px 0;
    border-top: 1px dashed #666;
    border-bottom: 1px dashed #666;
    background: none;
    font-family: SimSun, 'Songti SC', serif;
    font-size: 10.5pt;
    color: #333;
  }
  body.print-timeline .ttl-gap-mark {
    font-weight: 700;
  }
  /* 附卷头（正文前）+ 重叠清单页（另起一页，ovpage 语义） */
  body.print-timeline .ttl-print {
    display: block;
  }
  body.print-timeline .ttl-print-ov {
    break-before: page;
    page-break-before: always;
  }
  body.print-timeline .ttl-print table {
    border-collapse: collapse;
    width: 100%;
    font-size: 10pt;
  }
  body.print-timeline .ttl-print th,
  body.print-timeline .ttl-print td {
    border: 1px solid #666;
    padding: 2px 6px;
    text-align: left;
    vertical-align: top;
  }
}
</style>
