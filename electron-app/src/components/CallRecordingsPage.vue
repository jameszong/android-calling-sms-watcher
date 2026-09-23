<template>
  <div class="cr-page">
    <div class="page-header">
      <h2>🎙️ 通话录音</h2>
      <div class="cr-toolbar">
        <el-select v-model="filters.deviceSerial" size="small" style="width: 210px" clearable placeholder="全部设备" @change="onFilterChange">
          <el-option v-for="d in store.deviceOptions" :key="d.serial" :label="d.label" :value="d.serial" />
        </el-select>
        <el-select v-model="filters.decision" size="small" style="width: 120px" @change="onFilterChange">
          <el-option label="全部决策" value="" />
          <el-option label="待确认" value="pending" />
          <el-option label="已保存" value="kept" />
          <el-option label="已丢弃" value="discarded" />
        </el-select>
        <el-select v-model="filters.asrStatus" size="small" style="width: 130px" clearable placeholder="转写状态" @change="onFilterChange">
          <el-option label="未转写" value="none" />
          <el-option label="排队中" value="queued" />
          <el-option label="转写中" value="running" />
          <el-option label="已完成" value="done" />
          <el-option label="失败" value="failed" />
          <el-option label="未开启" value="skipped" />
        </el-select>
        <el-date-picker
          v-model="filters.range"
          type="daterange"
          size="small"
          style="width: 230px"
          value-format="YYYY-MM-DD"
          start-placeholder="开始日期"
          end-placeholder="结束日期"
          @change="onFilterChange"
        />
        <el-input
          v-model="filters.q"
          size="small"
          style="width: 200px"
          placeholder="号码 / 转写文本"
          clearable
          @keyup.enter="onFilterChange"
          @clear="onFilterChange"
        />
        <el-button size="small" :loading="store.loading" @click="store.refresh()">刷新</el-button>
        <!-- 投影模式：开关本体在 MirrorModeControl.vue（首页卡用同一份，避免两处文案各说一套） -->
        <MirrorModeControl :align-default="filters.deviceSerial" />
      </div>
    </div>

    <!-- 录制中横幅：多手机逐路列出 -->
    <el-card v-if="store.isRecording" shadow="never" class="cr-banner">
      <span class="cr-rec-dot" />
      <b>正在录制 {{ store.activeList.length }} 路：</b>
      <span v-for="a in store.activeList" :key="a.serial" class="cr-rec-item">
        {{ labelOf(a.serial) }} {{ a.preArmed ? '(振铃预启动)' : '' }} ({{ elapsed(a.startedAt) }})
        <!-- D7-6④ 在采实时态（盲区 / 已续录）：文案与判据唯一出处＝callAudio/spliceDisplay.captureLiveDisplay
             （盲区以 state.active[].blind 为权威、事件只补成因；正常单路返回 null ⇒ 不出现「一切正常」假徽标） -->
        <el-tooltip v-if="liveHint(a)" :content="liveHint(a)!.note" placement="top">
          <el-tag size="small" :type="liveHint(a)!.type" class="cr-live-tag">{{ liveHint(a)!.text }}</el-tag>
        </el-tooltip>
      </span>
      <!-- D7-6④ 自动重启结局（成功/失败同一文案出处 captureRestartText，本组件零文案）；
           门控在 store：该 recordingId 已不在在采列表即不显示（上一通的残留不冒充这一通） -->
      <div v-if="store.restartLine" class="cr-restart-line">
        <el-tag size="small" :type="store.restartFailed ? 'danger' : 'info'" class="cr-live-tag">{{ store.restartLine }}</el-tag>
      </div>
    </el-card>

    <el-alert v-if="store.conflictSuspect" type="warning" show-icon :closable="false" class="cr-alert"
      title="检测到其它 scrcpy 会话"
      description="Android 的并发音频捕获策略可能把本工具的采集静音（表现为录音文件存在但无人声）。这类会话指**你自己另外开的** scrcpy（带音频的镜像尤其危险）；本工具自己的投影模式不带音频，不在告警范围内。" />

    <el-alert v-if="store.unavailable" type="error" show-icon :closable="false" class="cr-alert"
      :title="`采集能力不可用：${store.unavailable}`"
      description="把 scrcpy 放到 应用目录/resources/scrcpy/scrcpy.exe，或在设置里指定其路径。注意不要附带 adb.exe，否则 scrcpy 会重启 adb server 打断本应用连接。" />

    <el-alert v-if="store.notice" :type="store.notice.level === 'error' ? 'error' : 'warning'" show-icon class="cr-alert"
      :closable="true" :title="store.notice.text" @close="store.clearNotice()" />

    <!-- 统计条（⑩a §3：五项可点=带预设的筛选入口；「转写中/排队」「占用」保持纯统计——Q5 已拍板） -->
    <el-card shadow="never" class="cr-stats">
      <el-link type="primary" :underline="false" @click="filterAll">总计 <b>{{ store.stats?.total ?? 0 }}</b></el-link>
      <el-divider direction="vertical" />
      <el-link type="primary" :underline="false" @click="filterToday">今日 <b>{{ store.stats?.today ?? 0 }}</b></el-link>
      <el-divider direction="vertical" />
      <el-link type="primary" :underline="false" @click="pendingFilter">待确认 <b>{{ store.pendingCount }}</b></el-link>
      <el-divider direction="vertical" />
      <el-link type="primary" :underline="false" @click="filterKept">已保存 <b>{{ store.stats?.kept ?? 0 }}</b></el-link>
      <el-divider direction="vertical" />
      <span>转写中/排队 <b>{{ store.asrBusy }}</b></span>
      <el-divider direction="vertical" />
      <el-link type="primary" :underline="false" @click="filterAsrFailed">失败 <b>{{ store.stats?.asrFailed ?? 0 }}</b></el-link>
      <el-divider direction="vertical" />
      <span>占用 <b>{{ mb(store.storage?.masterBytes) }}</b> MB
        <em class="cr-dim">（原始件 {{ mb(store.storage?.rawBytes) }} MB / {{ store.storage?.rawFiles ?? 0 }} 个，到期自动清理）</em>
      </span>
      <!-- ⑩-0B：旧全局开关面已删，录音改为每设备一个，入口在首页「采集状态」设备行 -->
    </el-card>

    <!-- 批量操作 -->
    <div v-if="store.selectedIds.length" class="cr-batch">
      已选 <b>{{ store.selectedIds.length }}</b> 条：
      <el-button size="small" :loading="batching" @click="doBatch('transcribe')">批量转写</el-button>
      <el-button size="small" :loading="batching" @click="doBatch('keep')">批量确认保存</el-button>
      <el-button size="small" :loading="batching" @click="doBatch('discard')">批量丢弃</el-button>
      <el-select v-model="batchCaseId" size="small" style="width: 220px" placeholder="批量归入案件" clearable filterable
        @change="(v: number | null) => v != null && doBatch('assign')">
        <el-option v-for="c in caseOptions" :key="c.id" :label="caseNumberCellLabel(c)" :value="c.id" />
      </el-select>
    </div>

    <el-table
      ref="tableRef"
      :data="store.rows"
      size="small"
      v-loading="store.loading"
      row-key="id"
      :empty-text="emptyText"
      @selection-change="onSelectionChange"
    >
      <el-table-column type="expand">
        <template #default="{ row }">
          <div class="cr-expand">
            <div class="cr-expand-col">
              <div class="cr-label">音频</div>
              <!-- 只有 playable（已 finalize 且头已回填）才可渲染播放器：
                   未回填长度的 WAV 会被播放器当 0 长度而静默失败，见实测记录 §6 -->
              <audio
                v-if="canPlay(row)"
                :src="audioSrc(row)"
                controls
                preload="none"
                class="cr-audio"
                @error="audioFailed[row.id] = true"
              />
              <!-- appmedia 404/文件缺失的兜底：点了没反应至少要让人看见原因 -->
              <div v-if="!canPlay(row)" class="cr-dim">
                {{ row.status === 'capturing' ? '录制中，尚未封存，不可播放' : `当前状态（${statusLabel(row.status)}）不可播放` }}
              </div>
              <div v-else-if="audioFailed[row.id]" class="cr-dim">播放失败（文件不可读或已移动）</div>
              <div class="cr-meta">
                采样 {{ row.sample_rate || '—' }}Hz / {{ row.channels || '—' }}ch ·
                源 {{ row.audio_source || '—' }} ·
                主档 {{ kb(row.master_size) }} KB ·
                <el-link :underline="false" @click="copySha(row.master_sha256)">主档 SHA-256</el-link>
              </div>
            </div>
            <div class="cr-expand-col">
              <div class="cr-label">转写文本</div>
              <!-- 对话视图：按左右声道分人、按发言时序排列；没有对话结构时组件自己说清原因 -->
              <CallTranscriptDialogue
                v-if="row.asr_text || row.asr_dialogue_json"
                :dialogue-json="row.asr_dialogue_json"
                :text="row.asr_text"
                :asr-status="row.asr_status"
                @seek="seekFromRow(row, $event)"
              />
              <div v-else-if="row.asr_status === 'failed'" class="cr-err">转写失败：{{ row.asr_error || '未知原因' }}（已试 {{ row.asr_attempts ?? 0 }} 次）</div>
              <div v-else class="cr-dim">
                {{ asrLabel(row.asr_status) }}
                <template v-if="row.asr_status === 'skipped'">——转写未开启或未配 key，请到「设置 → 通话录音」开启并确认合规告知</template>
              </div>
              <div v-if="parseIntegrity(row)" class="cr-integrity">
                <div class="cr-label">完整性明细</div>
                <pre>{{ JSON.stringify(parseIntegrity(row), null, 2) }}</pre>
              </div>
            </div>
          </div>
        </template>
      </el-table-column>
      <el-table-column type="selection" width="40" :selectable="(r: CallRecordingRow) => r.status !== 'capturing'" />

      <el-table-column label="通话时间" width="150">
        <template #default="{ row }">{{ fmtMs(row.call_start_ms) }}</template>
      </el-table-column>

      <el-table-column label="设备" min-width="150">
        <template #default="{ row }">
          <!-- T11-C：别名/快照统一走 labelOf（副行保留裸 serial 作调试信息） -->
          <div>{{ labelOf(row.device_serial) }}</div>
          <div class="cr-sub">
            <template v-if="row.phone_number_owner">本机 {{ row.phone_number_owner}} · </template>
            <template v-if="row.sim_slot != null">卡{{ row.sim_slot + 1 }} · </template>{{ row.device_serial }}
          </div>
        </template>
      </el-table-column>

      <el-table-column label="对方" min-width="170">
        <template #default="{ row }">
          <div>{{ row.contact_name || row.number || '未知' }}</div>
          <div v-if="row.contact_name && row.number" class="cr-sub">{{ row.number }}</div>
          <div class="cr-sub">
            <el-tooltip :content="store.coverageNote(row)" placement="top">
              <el-tag size="small" :type="store.coverageLabel(row).type">{{ store.coverageLabel(row).text }}</el-tag>
            </el-tooltip>
          </div>
          <!-- R1/R4：关联没对上时不给“死”的未知，给两个回收入口（只看不背锅：重跑不成会告知） -->
          <div v-if="!row.call_id || !row.number" class="cr-sub">
            <el-link type="primary" :underline="false" :disabled="isBusy(row.id)" @click="onRelink(row)">重跑匹配</el-link>
            <el-link type="primary" :underline="false" :disabled="isBusy(row.id)" @click="onSetNumber(row)">手动补号</el-link>
          </div>
        </template>
      </el-table-column>

      <el-table-column label="方向" width="70">
        <template #default="{ row }">
          <el-tag size="small" :type="dirTag(row.direction)">{{ dirLabel(row.direction) }}</el-tag>
        </template>
      </el-table-column>

      <el-table-column label="时长（话单/实收）" width="140">
        <template #default="{ row }">
          <el-tooltip v-if="store.integrityHints(row).length" placement="top">
            <template #content>
              <div v-for="(h, i) in store.integrityHints(row)" :key="i">{{ h }}</div>
            </template>
            <span class="cr-warn-time">⚠ {{ sec(row.bill_duration_sec) }} / {{ sec1(row.captured_sec) }}s</span>
          </el-tooltip>
          <span v-else>{{ sec(row.bill_duration_sec) }} / {{ sec1(row.captured_sec) }}s</span>
          <!-- D7-6① 多段拼接徽标：自成一面，**不并进上面那串 ⚠**——截断（尾部不完整）与
               拼接（中段缺口）是两个独立事实、可并存，混进同一串会把语义读混。
               判据/文案/缺失说明的唯一出处＝callAudio/spliceDisplay（本行零判定；
               单段录音、全空 failed 行、无拼接旗标的行一律返回 null ⇒ 不出徽标）。 -->
          <div v-if="spliceOf(row)" class="cr-splice-cell">
            <el-tooltip :content="spliceOf(row)!.note" placement="top">
              <el-tag size="small" :type="spliceOf(row)!.type" class="cr-splice-tag">{{ spliceOf(row)!.text }}</el-tag>
            </el-tooltip>
          </div>
        </template>
      </el-table-column>

      <el-table-column label="转写" width="260">
        <template #default="{ row }">
          <el-tag size="small" :type="asrTag(row.asr_status)">{{ store.asrStateText(row) }}</el-tag>
          <!-- 转写文本此前只在展开行里，列表上看不到（真机反馈“转录成功但找不到文本”） -->
          <div v-if="row.asr_text" class="cr-sub cr-text-brief" :title="row.asr_text">
            {{ row.asr_text.slice(0, 60) }}{{ row.asr_text.length > 60 ? '…' : '' }}
          </div>
          <div v-else-if="row.asr_status === 'failed'" class="cr-sub cr-err">{{ row.asr_error || '转写失败' }}</div>
          <!-- skipped 有两种原因（未开启 / 没采到语音），后端把原因写在 asr_error 里，这里原样说 -->
          <div v-else-if="row.asr_status === 'skipped'" class="cr-sub cr-dim">{{ row.asr_error || ASR_SKIPPED_HINT }}</div>
        </template>
      </el-table-column>

      <el-table-column label="决策 / 案件" width="150">
        <template #default="{ row }">
          <el-tag v-if="row.keep_decision == null && row.status !== 'capturing'" size="small" type="warning">待确认</el-tag>
          <el-tag v-else-if="row.keep_decision === 1" size="small" type="success">已保存</el-tag>
          <el-tag v-else-if="row.keep_decision === 0" size="small" type="info">已丢弃</el-tag>
          <el-tag v-else size="small" type="info">录制中</el-tag>
          <div v-if="caseNoOf(row.case_id)" class="cr-sub">{{ caseNoOf(row.case_id) }}</div>
        </template>
      </el-table-column>

      <el-table-column label="操作" width="230" fixed="right">
        <template #default="{ row }">
          <el-button link type="primary" size="small" :disabled="row.status === 'capturing'"
            @click="openReview(row)">复核</el-button>
          <el-button link type="primary" size="small" :disabled="!canPlay(row)" @click="toggleExpand(row)">试听</el-button>
          <el-button link type="primary" size="small" :loading="isBusy(row.id)"
            :disabled="row.status === 'capturing'" @click="doTranscribe(row)">
            {{ row.asr_status === 'done' ? '重新转写' : row.asr_status === 'failed' ? '重试' : '转写' }}
          </el-button>
          <el-button link type="success" size="small" :disabled="row.status === 'capturing' || row.keep_decision === 1"
            @click="doKeep(row)">保存</el-button>
          <el-button link type="danger" size="small" :disabled="row.status === 'capturing' || row.keep_decision === 0"
            @click="doDiscard(row)">丢弃</el-button>
          <el-dropdown trigger="click" @command="(cmd: any) => onRowCommand(row, cmd)">
            <el-button link size="small">更多</el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="file" :disabled="!canPlay(row)">打开文件</el-dropdown-item>
                <el-dropdown-item command="folder" :disabled="!canPlay(row)">打开所在目录</el-dropdown-item>
                <el-dropdown-item command="case" divided>归入案件…</el-dropdown-item>
                <el-dropdown-item command="uncase" :disabled="row.case_id == null">移出案件</el-dropdown-item>
              </el-dropdown-menu>
            </template>
          </el-dropdown>
        </template>
      </el-table-column>
    </el-table>

    <div class="cr-footer">
      <el-button size="small" :disabled="store.page <= 1" @click="store.goPage(-1)">上一页</el-button>
      <span>第 {{ store.page }} 页 · 每页 {{ store.pageSize }}</span>
      <el-button size="small" :disabled="!store.hasMore" @click="store.goPage(1)">下一页</el-button>
      <span class="cr-dim">（设备 {{ store.deviceOptions.length }} 台 · 多手机的录音按设备分列，不会互相串号）</span>
    </div>

    <!-- 人工复核弹窗：试听 + 校订转写 + 保存/丢弃 + 归案 -->
    <CallRecordingReviewDialog v-model="reviewVisible" :id="reviewId" />

    <!-- 归案对话框（⑩a §4）：保存→「去归案」 与 更多→「归入案件…」 两入口共用 -->
    <CaseAssignDialog
      v-model="assignVisible"
      :recording-id="assignRow?.id ?? null"
      :current-case-id="assignRow?.case_id ?? null"
      :current-row="assignCurrentRow"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { useCallRecordingsStore, type CallAudioActiveInfo } from '../stores/callRecordings';
// appmedia 协议化（2026-09-22）：URL 形态唯一出处 rendererUtil/mediaUrl，只传 id
import { recordingMediaUrl } from '../rendererUtil/mediaUrl';
import { useCasesStore } from '../stores/cases';
import { useDevicesStore } from '../stores/devices';
import CallRecordingReviewDialog from './CallRecordingReviewDialog.vue';
import CaseAssignDialog from './CaseAssignDialog.vue';
import CallTranscriptDialogue from './CallTranscriptDialogue.vue';
import MirrorModeControl from './MirrorModeControl.vue';
import {
  caseNumberCellLabel,
  type CaseOptionRow,
} from './caseOptionDisplay';
// T15c：#15 点名手抄口径收编进 rendererUtil/format（本组件只转发）
import { formatDateTime, formatElapsedMmSs, formatDateDay, formatMb, ASR_SKIPPED_HINT } from '../rendererUtil/format';
// D7-6：分段拼接/缺口/在采实时态的**判据与文案唯一出处**（零依赖纯函数，表驱动单测钉；
// 与后端 callAudioService 的拼接记账同源形状——见 spliceDisplay.ts 头注三条口径纪律）
import { spliceDisplayOf } from '../callAudio/spliceDisplay';
import type { CallRecordingRow } from '../db/types';

const store = useCallRecordingsStore();
// T11-C：设备显示名单一出处 = devices store 的 labelFor（本组件只转发，不建映射）
const devicesStore = useDevicesStore();
const filters = store.filters;
const batching = ref(false);
const batchCaseId = ref<number | null>(null);
const tableRef = ref<any>(null);

/** 人工复核弹窗：弹窗内部用 store.openDetail 拉单条详情，这里只管开关与目标 id */
const reviewVisible = ref(false);
const reviewId = ref<number | null>(null);
/** R1：重跑话单匹配 */
/** 展开行里点气泡：直接开播放器所在行不方便，就用系统播放器打开主档（至少给一个可用的下一步） */
function seekFromRow(row: CallRecordingRow, sec: number): void {
  void row;
  ElMessage.info(`该句在主档第 ${Math.round(sec)} 秒；逐句定位与试听请在「复核」里点气泡`);
}

async function onRelink(row: CallRecordingRow): Promise<void> {
  const r = await store.relink(row.id);
  if (!r.ok) {
    ElMessage.error(r.error || '重跑匹配失败');
    return;
  }
  if (r.linked) ElMessage.success('已关联到话单');
  else ElMessage.warning('没找到±60 秒内的候选话单；可先“手动补号”，或确认开着监控、通话已写入话单');
}

/** R4：手动补号 */
async function onSetNumber(row: CallRecordingRow): Promise<void> {
  let input: string;
  try {
    const res = await ElMessageBox.prompt('输入对方号码（仅数字与 + - * #）', '手动补号', {
      inputValue: row.number && row.number !== '未知' ? row.number : '',
      inputPattern: /^[0-9+\-*#]{3,24}$/,
      inputErrorMessage: '号码格式不对',
    });
    input = String(res.value ?? '').trim();
  } catch {
    return; // 用户取消
  }
  const r = await store.setNumber(row.id, input);
  if (!r.ok) ElMessage.error(r.error || '补号失败');
  else if (r.linked) ElMessage.success('已补号并关联到话单');
  else ElMessage.success('已补号（仍未找到对应话单，可稍后再“重跑匹配”）');
}

function openReview(row: CallRecordingRow): void {
  reviewId.value = row.id;
  reviewVisible.value = true;
}

/** 未开启 / 缺能力时的空态文案：必须给下一步动作，不只是"暂无数据" */
const emptyText = computed(() => {
  if (store.loading) return '加载中…';
  if (store.unavailable) return '未找到 scrcpy —— 放好 resources/scrcpy/scrcpy.exe 或在设置里指定路径';
  // ⑩-0B：录音开关改为「每设备一个」（首页采集状态区），旧全局总开关面已删
  if (!store.enabled) return '通话录音未开启 —— 请到首页「采集状态」为该设备开启「录音」开关，开启后每通蜂窝通话会自动录制通话音频（默认仅对端）并异步转写';
  return '暂无录音 —— 功能已开启，接通下一通电话后会自动出现在这里';
});

onMounted(async () => {
  ensureTick(); // 只在真的有录音在跑时才起 1s 计时器（本组件是 v-show 常驻）
  await Promise.all([store.refresh(), loadCaseOptions()]);
});

/* 案件号映射：无过滤全量读取归 cases store（收尾卡 §2-F——不用 casesStore.rows 的
 * 过滤污染理由注释已逐字随 loadCaseSelectRows 搬入 stores/cases.ts；④ 遗留组件级
 * electronAPI 直调在此归零）。展示/匹配口径仍走 caseOptionDisplay（唯一出口）。 */
const casesStore = useCasesStore();
const caseOptions = ref<CaseOptionRow[]>([]);
async function loadCaseOptions(): Promise<void> {
  await casesStore.loadCaseSelectRows(300);
  caseOptions.value = casesStore.caseSelectRows;
}

/* 表格勾选与 store.selectedIds 必须同进退：Element Plus 带 row-key 时会按 id
 * 保留勾选，只置 selectedIds 会造成“看起来没选、下次批量丢弃却作用在旧行上”。
 * 行集一变（翻页/改筛选/批量后刷新）就清一次视觉勾选，单一入口盖住所有路径。 */
watch(
  () => store.rows,
  () => tableRef.value?.clearSelection?.(),
);

/* 录制时长计时：仅在录制中跑 */
let tickWatchStop: (() => void) | null = null;
function ensureTick(): void {
  tickWatchStop?.();
  tickWatchStop = watch(
    () => store.isRecording,
    (on) => {
      if (on && !tickTimer) tickTimer = setInterval(() => (now.value = Date.now()), 1000);
      if (!on && tickTimer) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
    },
    { immediate: true },
  );
}

onBeforeUnmount(() => {
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = null;
  tickWatchStop?.();
  tickWatchStop = null;
});

function onFilterChange() {
  store.page = 1;
  store.load();
}

/* ---- 统计条可点项（⑩a §3）：先清全部筛选再置该项预设，与统计数字同口径 ---- */

function filterAll() {
  store.resetFilters();
  void store.load();
}

/** 「今日」= 今天 00:00–24:00（走既有 range 字段，buildOpts 产 fromMs/toMs；
 *  统计数字 today 只有下界无上界——点出的行数 ≤ 数字属预期，未来时间的脏行不混入） */
function filterToday() {
  store.resetFilters();
  const day = formatDateDay(Date.now());
  filters.range = [day, day];
  void store.load();
}

function pendingFilter() {
  store.showPending();
}

function filterKept() {
  store.resetFilters();
  filters.decision = 'kept';
  void store.load();
}

function filterAsrFailed() {
  store.resetFilters();
  filters.asrStatus = 'failed';
  void store.load();
}

async function doTranscribe(row: CallRecordingRow) {
  const r = await store.transcribe(row.id);
  if (r.ok) ElMessage.success('已加入转写队列');
  else ElMessage.warning(r.error || '无法转写');
}

async function doKeep(row: CallRecordingRow) {
  if (row.case_id == null) {
    try {
      await ElMessageBox.confirm('该录音尚未归入任何案件。作为证据管理，建议先选择案件。仍要直接标记保存吗？', '未归案', {
        distinguishCancelAndClose: true, confirmButtonText: '直接保存', cancelButtonText: '去归案',
      });
      const r = await store.confirm(row.id, { keep: true });
      if (r.ok) ElMessage.success('已保存');
    } catch {
      openCaseAssign(row);
    }
    return;
  }
  const r = await store.confirm(row.id, { keep: true });
  if (r.ok) ElMessage.success('已保存');
}

async function doDiscard(row: CallRecordingRow) {
  try {
    await ElMessageBox.confirm('标记丢弃后仅从待处理列表移出，音频文件仍按保留策略存留到期清理，可随时撤销为保存。', '确认丢弃', { type: 'warning' });
  } catch {
    return;
  }
  const r = await store.confirm(row.id, { keep: false });
  if (r.ok) ElMessage.success('已标记丢弃');
}

/* ---- 归案对话框（⑩a §4）----
 * 旧归案流程 = ElMessageBox.prompt(案号自由文本) + 本地 300 行缓存逐字全等匹配：
 * 大库搜不到、未命中还提示「请先在案件页创建」（断链）。现收敛到 CaseAssignDialog
 * （远程搜索优先 / 就地新建次之 / 清空=移出案件），写路径不变：对话框内部走
 * store.assignCase(id, caseId|null)。 */
const assignVisible = ref(false);
const assignRow = ref<CallRecordingRow | null>(null);
const assignCurrentRow = computed<CaseOptionRow | null>(() => {
  const id = assignRow.value?.case_id;
  if (id == null) return null;
  return caseOptions.value.find((c) => c.id === id) ?? null;
});

function openCaseAssign(row: CallRecordingRow) {
  assignRow.value = row;
  assignVisible.value = true;
}

async function onRowCommand(row: CallRecordingRow, cmd: string) {
  if (cmd === 'file') return void (await store.openFile(row.id, 'file'));
  if (cmd === 'folder') return void (await store.openFile(row.id, 'folder'));
  if (cmd === 'case') return void openCaseAssign(row);
  if (cmd === 'uncase') {
    const r = await store.assignCase(row.id, null);
    if (r.ok) ElMessage.success('已移出案件');
  }
}

async function doBatch(kind: 'transcribe' | 'assign' | 'keep' | 'discard') {
  batching.value = true;
  try {
    let res: any;
    if (kind === 'transcribe') res = await store.batchTranscribe();
    else if (kind === 'assign') res = await store.batchAssign(batchCaseId.value);
    else if (kind === 'keep') res = await store.batchKeep(true);
    else res = await store.batchKeep(false);
    const failed = res?.failed?.length ?? 0;
    if (failed) ElMessage.warning(`成功 ${res.done} 条，失败 ${failed} 条（详见列表状态）`);
    else ElMessage.success(`已处理 ${res?.done ?? 0} 条`);
    store.selectedIds = [];
    batchCaseId.value = null;
  } finally {
    batching.value = false;
  }
}

function onSelectionChange(list: CallRecordingRow[]) {
  store.selectedIds = list.map((r) => r.id);
}

function isBusy(id: number) {
  return store.busyIds.includes(id);
}

function toggleExpand(row: CallRecordingRow) {
  tableRef.value?.toggleRowExpansion?.(row);
}

/** 可播判据：已封存 + 有主档 + 未被标丢弃（与后端 isPlayable 保持同一套条件，
 *  否则会出现“展开行能播、「打开文件」被拒”这种互相打脸的观感） */
function canPlay(row: CallRecordingRow) {
  return (row.status === 'finalized' || row.status === 'ready') && !!row.master_path && row.keep_decision !== 0;
}

function audioSrc(row: CallRecordingRow) {
  // 单一来源：appmedia://recording/<id>（mediaProtocol.ts 查库拿路径 + 可播门禁；dev/prod 同路）
  return recordingMediaUrl(row.id);
}

/** 行内播放失败标记（audio error 事件）；行集变化（src 随之变化）即整体复位 */
const audioFailed = reactive<Record<number, boolean>>({});
watch(
  () => store.rows,
  () => {
    for (const k of Object.keys(audioFailed)) delete audioFailed[Number(k)];
  },
);

function labelOf(serial: string) {
  // T9b：显示名单一出处 = devices store labelFor，纯转发（历史行 device_name 快照级已删；
  // 未注册键走 display.ts labelForDevice 既有语义：canonical 形态给短显、未知键原样返回）
  return devicesStore.labelFor(serial);
}

function caseNoOf(caseId: number | null) {
  // ③b：旧 `#${id}` 显示兜底废除（id 不是用户口径）；找不到行（超出 300 行窗口）返回空不显示。
  if (caseId == null) return '';
  const hit = caseOptions.value.find((c) => c.id === caseId);
  return hit ? caseNumberCellLabel(hit) : '';
}

function parseIntegrity(row: CallRecordingRow) {
  return store.parseIntegrity(row);
}

/** D7-6①：多段拼接徽标（null＝不出徽标——单段/无 splice 旗标/全空 failed 行；判据全在纯函数） */
function spliceOf(row: CallRecordingRow) {
  return spliceDisplayOf(row.integrity_json);
}

/** D7-6④：在采一路的实时徽标（盲区/已续录；正常单路 null。文案与判据在 spliceDisplay） */
function liveHint(a: CallAudioActiveInfo) {
  return store.activeLiveHint(a);
}

const now = ref(Date.now());
let tickTimer: ReturnType<typeof setInterval> | null = null;
// T15c 收编：fmtMs→formatDateTime、elapsed→formatElapsedMmSs、mb→formatMb（单一出处在 rendererUtil/format）
const fmtMs = formatDateTime;
function elapsed(startMs: number) {
  return formatElapsedMmSs(startMs, now.value);
}

const sec = (v: number | null | undefined) => (v == null ? '—' : String(Math.round(v)));
const sec1 = (v: number | null | undefined) => (v == null ? '—' : v.toFixed(1));
const mb = formatMb;
const kb = (v: number | null | undefined) => (v ? Math.round(v / 1024) : 0);

async function copySha(sha: string | null) {
  if (!sha) return;
  try {
    await navigator.clipboard.writeText(sha);
    ElMessage.success('SHA-256 已复制（随录音一并归档可证文件未被改）');
  } catch {
    ElMessage.info(sha);
  }
}

const dirLabel = (d: string | null) => (({ in: '来电', out: '去电', missed: '未接', incoming: '来电', outgoing: '去电' } as Record<string, string>)[d || ''] || d || '—');
const dirTag = (d: string | null) => (({ missed: 'danger', in: 'success', incoming: 'success', out: '', outgoing: '' } as Record<string, any>)[d || ''] || 'info');
const statusLabel = (s: string) => (({ capturing: '录制中', captured: '待封存', finalized: '已封存', ready: '可用', aborted: '中途中断', failed: '失败', discarded: '已丢弃' } as Record<string, string>)[s] || s);
const asrLabel = (s: string) => (({ none: '未转写', skipped: '未开启', queued: '排队中', running: '转写中', done: '已完成', failed: '失败' } as Record<string, string>)[s] || s);
const asrTag = (s: string) => (({ done: 'success', running: 'warning', queued: 'warning', failed: 'danger', skipped: 'info' } as Record<string, any>)[s] || 'info');
</script>

<style scoped>
.cr-toolbar {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.cr-banner {
  margin-bottom: 10px;
  background: #fef0f0;
  border-color: #fde2e2;
}
.cr-rec-dot {
  display: inline-block;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: #f56c6c;
  margin-right: 6px;
  animation: cr-blink 1.1s infinite;
}
@keyframes cr-blink {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.25; }
}
.cr-rec-item {
  margin-right: 14px;
  color: #c45656;
}
/* D7-6：横幅里的实时徽标与重启结局行。徽标文案可能是整句（「采集盲区（设备失联）：等待设备重连」），
   与 .cr-sub 同族必须能换行，否则会撑破横幅。 */
.cr-live-tag {
  white-space: normal;
  height: auto;
  line-height: 1.4;
  padding: 1px 6px;
  margin-left: 4px;
}
.cr-restart-line {
  margin-top: 4px;
}
.cr-alert {
  margin-bottom: 10px;
}
.cr-stats {
  margin-bottom: 10px;
  font-size: 13px;
}
.cr-stats :deep(.el-card__body) {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
}
.cr-batch {
  margin-bottom: 8px;
  font-size: 13px;
  display: flex;
  gap: 8px;
  align-items: center;
}
.cr-expand {
  display: flex;
  gap: 20px;
  padding: 8px 16px;
  flex-wrap: wrap;
}
.cr-expand-col {
  flex: 1 1 380px;
  min-width: 320px;
}
.cr-label {
  font-size: 12px;
  color: #909399;
  margin-bottom: 4px;
}
.cr-audio {
  width: 100%;
  height: 32px;
}
.cr-text {
  white-space: pre-wrap;
  max-height: 220px;
  overflow: auto;
  background: #f8f9fb;
  padding: 8px;
  border-radius: 4px;
  font-size: 13px;
  line-height: 1.7;
}
.cr-err {
  color: #f56c6c;
  font-size: 13px;
}
.cr-meta,
.cr-sub {
  font-size: 11px;
  color: #909399;
}
/* 「录到了谁」徽标现在是一句完整口径（例：仅对端通道，检测到疑似我方串音），
   必须能换行：el-tag 默认 nowrap，长句会撑破列宽造成横向溢出。 */
.cr-sub :deep(.el-tag) {
  white-space: normal;
  height: auto;
  line-height: 1.4;
  padding: 1px 6px;
  margin-top: 2px;
}
/* 转写摘要：单行省略，全文在 title 提示与展开行/复核弹窗里 */
.cr-text-brief {
  max-width: 250px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cr-integrity pre {
  font-size: 11px;
  color: #909399;
  background: #f8f9fb;
  padding: 6px;
  border-radius: 4px;
  max-height: 140px;
  overflow: auto;
}
.cr-warn-time {
  color: #e6a23c;
  font-weight: 600;
}
/* 拼接徽标（D7-6①）：时长列下的独立一行；文案形如「已拼接（2 段·缺 12.3s）」，140px 列内必须可换行 */
.cr-splice-cell {
  margin-top: 2px;
}
.cr-splice-tag {
  white-space: normal;
  height: auto;
  line-height: 1.4;
  padding: 1px 6px;
  max-width: 100%;
}
.cr-dim {
  color: #a8abb2;
}
.cr-footer {
  margin-top: 10px;
  font-size: 12px;
  color: #606266;
  display: flex;
  gap: 10px;
  align-items: center;
}
</style>
