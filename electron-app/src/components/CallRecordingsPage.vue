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
        <!-- 投影模式：单实例镜像，与录音并存（镜像不带音频，不抢采集通路） -->
        <el-select v-model="mirrorSerial" size="small" style="width: 190px" placeholder="投影目标设备">
          <el-option v-for="d in store.deviceOptions" :key="d.serial" :label="d.label" :value="d.serial" />
        </el-select>
        <el-tooltip :content="mirrorTip" placement="bottom">
          <el-button
            size="small"
            :type="mirrorRunning ? 'warning' : 'default'"
            :loading="store.mirrorBusy"
            :disabled="!mirrorTarget"
            @click="onMirrorClick"
          >
            {{ mirrorRunning ? '■ 收起投影' : '▶ 投影模式' }}
          </el-button>
        </el-tooltip>
        <el-tag v-if="mirrorState !== 'off'" size="small" :type="mirrorState === 'running' ? 'success' : (mirrorState === 'error' ? 'danger' : 'info')" effect="plain">
          投影：{{ mirrorStateText }}
        </el-tag>
      </div>
    </div>

    <!-- 录制中横幅：多手机逐路列出 -->
    <el-card v-if="store.isRecording" shadow="never" class="cr-banner">
      <span class="cr-rec-dot" />
      <b>正在录制 {{ store.activeList.length }} 路：</b>
      <span v-for="a in store.activeList" :key="a.serial" class="cr-rec-item">
        {{ labelOf(a.serial) }} {{ a.preArmed ? '(振铃预启动)' : '' }} ({{ elapsed(a.startedAt) }})
      </span>
    </el-card>

    <el-alert v-if="store.conflictSuspect" type="warning" show-icon :closable="false" class="cr-alert"
      title="检测到其它 scrcpy 会话"
      description="Android 的并发音频捕获策略可能把本工具的采集静音（表现为录音文件存在但无人声）。这类会话指**你自己另外开的** scrcpy（带音频的镜像尤其危险）；本工具自己的投影模式不带音频，不在告警范围内。" />

    <el-alert v-if="store.unavailable" type="error" show-icon :closable="false" class="cr-alert"
      :title="`采集能力不可用：${store.unavailable}`"
      description="把 scrcpy 放到 应用目录/resources/scrcpy/scrcpy.exe，或在设置里指定其路径。注意不要附带 adb.exe，否则 scrcpy 会重启 adb server 打断本应用连接。" />

    <el-alert v-if="store.notice" :type="store.notice.level === 'error' ? 'error' : 'warning'" show-icon class="cr-alert"
      :closable="true" :title="store.notice.text" @close="store.clearNotice()" />

    <!-- 统计条 -->
    <el-card shadow="never" class="cr-stats">
      <span>总计 <b>{{ store.stats?.total ?? 0 }}</b></span>
      <el-divider direction="vertical" />
      <span>今日 <b>{{ store.stats?.today ?? 0 }}</b></span>
      <el-divider direction="vertical" />
      <el-link type="primary" :underline="false" @click="pendingFilter">待确认 <b>{{ store.pendingCount }}</b></el-link>
      <el-divider direction="vertical" />
      <span>已保存 <b>{{ store.stats?.kept ?? 0 }}</b></span>
      <el-divider direction="vertical" />
      <span>转写中/排队 <b>{{ store.asrBusy }}</b></span>
      <el-divider direction="vertical" />
      <span>失败 <b>{{ store.stats?.asrFailed ?? 0 }}</b></span>
      <el-divider direction="vertical" />
      <span>占用 <b>{{ mb(store.storage?.masterBytes) }}</b> MB
        <em class="cr-dim">（原始件 {{ mb(store.storage?.rawBytes) }} MB / {{ store.storage?.rawFiles ?? 0 }} 个，到期自动清理）</em>
      </span>
      <el-divider direction="vertical" />
      <el-switch
        v-model="enabledSw"
        size="small"
        active-text="录音总开关"
        :loading="toggling"
        @change="toggleEnabled"
      />
    </el-card>

    <!-- 批量操作 -->
    <div v-if="store.selectedIds.length" class="cr-batch">
      已选 <b>{{ store.selectedIds.length }}</b> 条：
      <el-button size="small" :loading="batching" @click="doBatch('transcribe')">批量转写</el-button>
      <el-button size="small" :loading="batching" @click="doBatch('keep')">批量确认保存</el-button>
      <el-button size="small" :loading="batching" @click="doBatch('discard')">批量丢弃</el-button>
      <el-select v-model="batchCaseId" size="small" style="width: 220px" placeholder="批量归入案件" clearable filterable
        @change="(v: number | null) => v != null && doBatch('assign')">
        <el-option v-for="c in caseOptions" :key="c.id" :label="c.case_number" :value="c.id" />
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
              <audio v-if="canPlay(row)" :src="audioSrc(row)" controls preload="none" class="cr-audio" />
              <div v-else class="cr-dim">
                {{ row.status === 'capturing' ? '录制中，尚未封存，不可播放' : `当前状态（${statusLabel(row.status)}）不可播放` }}
              </div>
              <div class="cr-meta">
                采样 {{ row.sample_rate || '—' }}Hz / {{ row.channels || '—' }}ch ·
                源 {{ row.audio_source || '—' }} ·
                主档 {{ kb(row.master_size) }} KB ·
                <el-link :underline="false" @click="copySha(row.master_sha256)">主档 SHA-256</el-link>
              </div>
            </div>
            <div class="cr-expand-col">
              <div class="cr-label">转写文本</div>
              <div v-if="row.asr_text" class="cr-text">{{ row.asr_text }}</div>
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
          <div>{{ row.device_name || labelOf(row.device_serial) }}</div>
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
        </template>
      </el-table-column>

      <el-table-column label="转写" width="260">
        <template #default="{ row }">
          <el-tag size="small" :type="asrTag(row.asr_status)">{{ asrLabel(row.asr_status) }}</el-tag>
          <!-- 转写文本此前只在展开行里，列表上看不到（真机反馈“转录成功但找不到文本”） -->
          <div v-if="row.asr_text" class="cr-sub cr-text-brief" :title="row.asr_text">
            {{ row.asr_text.slice(0, 60) }}{{ row.asr_text.length > 60 ? '…' : '' }}
          </div>
          <div v-else-if="row.asr_status === 'failed'" class="cr-sub cr-err">{{ row.asr_error || '转写失败' }}</div>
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
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { useCallRecordingsStore, toAudioUrl } from '../stores/callRecordings';
import CallRecordingReviewDialog from './CallRecordingReviewDialog.vue';
import type { CallRecordingRow } from '../db/types';

const store = useCallRecordingsStore();
const filters = store.filters;
const enabledSw = ref(false);
const toggling = ref(false);
const batching = ref(false);
const batchCaseId = ref<number | null>(null);
const tableRef = ref<any>(null);

/* ===================== 投影模式（单实例镜像 + 录音并存）===================== */

/** 人选的目标设备；没选时默认跟设备筛选器/列表里的第一台 */
const mirrorSerial = ref('');
const mirrorTarget = computed<string>(() => mirrorSerial.value || filters.deviceSerial || store.deviceOptions[0]?.serial || '');
const mirrorState = computed(() => store.mirror.status);
const mirrorRunning = computed(() => store.mirror.status === 'running');
const mirrorStateText = computed(() => {
  const m = store.mirror;
  if (m.status === 'running') return `${m.deviceName || m.serial}（pid ${m.pid}）`;
  if (m.status === 'starting') return `正在打开 ${m.serial ?? ''}…`;
  if (m.status === 'error') return `失败：${m.error ?? '未知原因'}`;
  // off 也分两种：用户自己收起，还是窗口/进程自己没了（看门狗到点、被关、崩）
  if (m.endedReason) return m.endedReason;
  return '未开启';
});
const mirrorTip = computed(() => {
  if (mirrorRunning.value) {
    return '收起的只可能是本工具自己开的窗口；你自己另外开的 scrcpy 不会被碰。';
  }
  return (
    '全应用最多一个投影窗口（单实例）：换设备会先收旧窗口再开新的。' +
    '镜像不带音频（--no-audio），所以不会和录音抢采集通路，通话录音照旧自动进行。' +
    `窗口最迟 ${Math.round(store.mirror.watchdogSec / 3600)} 小时后自动收尾（防孤儿进程）。`
  );
});

async function onMirrorClick(): Promise<void> {
  if (mirrorRunning.value) {
    const r = await store.mirrorStop();
    if (!r.ok) ElMessage.error(r.error || '收起投影失败');
    else ElMessage.success('投影窗口已收起');
    return;
  }
  if (!mirrorTarget.value) {
    ElMessage.warning('没有可选设备：先接上手机并开始监控');
    return;
  }
  const r = await store.mirrorStart(mirrorTarget.value);
  if (!r.ok) {
    ElMessage.error(r.error || '投影启动失败');
    return;
  }
  ElMessage.success(r.alreadyRunning ? '该设备已在投影中（没开第二个窗口）' : '投影窗口已打开，录音不受影响');
}

// 目标设备变化时不把已收的状态牌留在旧设备上
watch(mirrorTarget, (v) => {
  if (v && !mirrorSerial.value) mirrorSerial.value = v;
});

/** 人工复核弹窗：弹窗内部用 store.openDetail 拉单条详情，这里只管开关与目标 id */
const reviewVisible = ref(false);
const reviewId = ref<number | null>(null);
/** R1：重跑话单匹配 */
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
  if (!store.enabled) return '通话录音未开启 —— 打开右上角「录音总开关」后，每通蜂窝通话会自动录制通话音频（默认仅对端）并异步转写';
  return '暂无录音 —— 功能已开启，接通下一通电话后会自动出现在这里';
});

onMounted(async () => {
  ensureTick(); // 只在真的有录音在跑时才起 1s 计时器（本组件是 v-show 常驻）
  await Promise.all([store.refresh(), loadCaseOptions()]);
  enabledSw.value = store.enabled;
});

/** 案件号映射：自己取一份无 keyword 的列表，不用 casesStore.rows——
 * 后者带的是「案件页」上次的搜索/状态过滤，会让批量归案的下拉被无关页面掉空。 */
const caseOptions = ref<Array<{ id: number; case_number: string }>>([]);
async function loadCaseOptions(): Promise<void> {
  try {
    const res = await window.electronAPI.caseList({ limit: 300 });
    caseOptions.value = (res?.rows ?? []).map((c) => ({ id: c.id, case_number: c.case_number }));
  } catch {
    caseOptions.value = [];
  }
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

function pendingFilter() {
  store.showPending();
}

async function toggleEnabled(v: any) {
  toggling.value = true;
  try {
    const r = await store.updateSettings({ enabled: Boolean(v) });
    if (!r.ok) {
      enabledSw.value = !v;
      ElMessage.error(r.error || '切换失败');
      return;
    }
    ElMessage.success(v ? '已开启：每通通话自动录制' : '已关闭：不再录制新通话');
    await store.refresh();
  } finally {
    toggling.value = false;
  }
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
      openCasePicker(row);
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

async function openCasePicker(row: CallRecordingRow) {
  try {
    const { value } = await ElMessageBox.prompt('输入案号（可留空以移出案件）', `归入案件 · #${row.id}`, {
      inputPlaceholder: caseOptions.value[0]?.case_number || '(2024)沪0110民初1234号',
      inputValue: row.case_id != null ? caseNoOf(row.case_id) : '',
    });
    const hit = caseOptions.value.find((c) => c.case_number === (value || '').trim());
    if (!hit) {
      ElMessage.warning(value ? '未找到该案号的案件，请先在「案件」页创建' : '已取消归案');
      return;
    }
    const r = await store.assignCase(row.id, hit.id);
    if (r.ok) ElMessage.success(`已归入 ${hit.case_number}`);
  } catch {
    /* 用户取消 */
  }
}

async function onRowCommand(row: CallRecordingRow, cmd: string) {
  if (cmd === 'file') return void (await store.openFile(row.id, 'file'));
  if (cmd === 'folder') return void (await store.openFile(row.id, 'folder'));
  if (cmd === 'case') return void openCasePicker(row);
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
  // 单一来源：见 stores/callRecordings.ts toAudioUrl（盘符不能整体编码）
  return toAudioUrl(row.master_path);
}

function labelOf(serial: string) {
  const named = store.rows.find((r) => r.device_serial === serial)?.device_name;
  return named || serial;
}

function caseNoOf(caseId: number | null) {
  if (caseId == null) return '';
  return caseOptions.value.find((c) => c.id === caseId)?.case_number || `#${caseId}`;
}

function parseIntegrity(row: CallRecordingRow) {
  return store.parseIntegrity(row);
}

function fmtMs(ms: number) {
  if (!ms) return '—';
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const now = ref(Date.now());
let tickTimer: ReturnType<typeof setInterval> | null = null;
function elapsed(startMs: number) {
  const s = Math.max(0, Math.floor((now.value - startMs) / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

const sec = (v: number | null | undefined) => (v == null ? '—' : String(Math.round(v)));
const sec1 = (v: number | null | undefined) => (v == null ? '—' : v.toFixed(1));
const mb = (v: number | undefined) => (v ? (v / 1024 / 1024).toFixed(1) : '0.0');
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
