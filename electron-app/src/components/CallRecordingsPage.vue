<!--
  通话录音列表页。D8-1 起「复核」不再是弹窗：点复核 = store.openReviewWorkspace(id)
  置位 → 本组件 v-if 挂载 CallRecordingWorkspace（全页三段式，CasesPage→CaseWorkspace
  同构），列表整体让位（v-show）。**一切播放在工作区**（列表零 audio：旧「试听」钮与
  行内展开播放器已删净，audio 属主唯一 = 工作区内的 CallTranscriptTimeline）。
  行操作精简（用户点名）：复核（主动作）+ 保存 + 丢弃 + 更多（打开件/归案/重跑匹配/手动补号）；
  「转写」收进工作区侧栏状态智能单钮（降位），列表不再摆。批量工具栏不动。
-->
<template>
  <div class="cr-page">
    <!-- 工作区打开时列表整体让位（v-show 保状态：筛选/分页/勾选原样留着） -->
    <div v-show="!store.reviewVisible">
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
        <!-- D15-5：手动触发关联引擎一轮（第一层号码匹配 + 第二层 LLM）。
             loading 直接吃 store.matchBusy（防连点＝第二层会逐条烧 LLM 额度；
             组件不再自持第二份布尔，否则两处各判一次必然分叉）。 -->
        <el-button size="small" :loading="store.matchBusy" :disabled="store.loading" @click="runMatchCourtPhones">
          匹配法院关联
        </el-button>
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

    <!-- L-C 能力门禁常驻告警：'unsupported' 事件台账（每 serial 一条，reason 为后端原文
         零改写——判定唯一在后端能力层，这里复述反而会造出第二套口径）。
         notice 会一闪即散，本条常驻：录不了直采是本服务生命周期内持续为真的事实。 -->
    <el-alert v-if="unsupportedLines.length > 0" type="warning" show-icon :closable="false" class="cr-alert">
      <template #title>以下设备的通话录音直采不可用（系统限制，工具侧无法开通）</template>
      <div v-for="(line, ui) in unsupportedLines" :key="ui">{{ line }}</div>
      <div class="cr-sub">{{ unsupportedPagePointer() }}</div>
    </el-alert>

    <!-- 统计条（D13-4：假tab→el-radio-group 正式筛选组件，activeFilter 同步当前选中） -->
    <el-card shadow="never" class="cr-stats">
      <el-radio-group v-model="activeFilter" size="small" @change="onStatsFilterChange">
        <el-radio-button value="all">总计 <b>{{ store.stats?.total ?? 0 }}</b></el-radio-button>
        <el-radio-button value="today">今日 <b>{{ store.stats?.today ?? 0 }}</b></el-radio-button>
        <el-radio-button value="pending">待确认 <b>{{ store.pendingCount }}</b></el-radio-button>
        <el-radio-button value="kept">已保存 <b>{{ store.stats?.kept ?? 0 }}</b></el-radio-button>
        <!-- 2026-11-06「已丢弃=回收箱」：丢弃件从「总计」等活动视图分离，独立 tab 呈现；
             discarded 计数后端单源（statsCallRecordings），不计入 total/today/asrFailed -->
        <el-radio-button value="discarded">已丢弃 <b>{{ store.stats?.discarded ?? 0 }}</b></el-radio-button>
        <el-radio-button value="failed">失败 <b>{{ store.stats?.asrFailed ?? 0 }}</b></el-radio-button>
      </el-radio-group>
      <span class="cr-stat-readonly">转写中/排队 <b>{{ store.asrBusy }}</b></span>
      <el-divider direction="vertical" />
      <span class="cr-stat-readonly">占用 <b>{{ mb(store.storage?.masterBytes) }}</b> MB
        <em class="cr-dim">（原始件 {{ mb(store.storage?.rawBytes) }} MB / {{ store.storage?.rawFiles ?? 0 }} 个，到期自动清理）</em>
      </span>
      <!-- ⑩-0B：旧全局开关面已删，录音改为每设备一个，入口在首页「采集状态」设备行 -->
    </el-card>

    <!-- 批量操作 -->
    <div v-if="store.selectedIds.length" class="cr-batch">
      已选 <b>{{ store.selectedIds.length }}</b> 条：
      <!-- L-C：全为 MIUI 导入件时禁用（点了必被后端拒＝必败请求不发），
           title 给出与后端等价的禁用原因；混选保持可点（其余照常转），行内说明导入件会被跳 -->
      <el-button
        size="small"
        :loading="batching"
        :disabled="batchTranscribeAllMiui"
        :title="batchTranscribeAllMiui ? miuiTranscribeDisabledReason() : '把选中录音提交云端转写'"
        @click="doBatch('transcribe')"
      >批量转写</el-button>
      <span v-if="selectedMiuiCount > 0 && !batchTranscribeAllMiui" class="cr-sub">{{ miuiBatchTranscribeNote(selectedMiuiCount) }}</span>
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
          <!-- L-C：MIUI 导入件走来源徽标（判据/文案单源 deviceCompatDisplay），
               **不进 coverage 声道徽标**——声道分离实测管线只属于 scrcpy 直采件，
               导入件是单声道系统录音，套 coverage 口径必谎（「仅对端通道」也是谎）。 -->
          <div v-if="miuiViewOf(row)" class="cr-sub">
            <el-tooltip :content="miuiViewOf(row)!.tip" placement="top">
              <el-tag size="small" :type="miuiViewOf(row)!.type">{{ miuiViewOf(row)!.text }}</el-tag>
            </el-tooltip>
            <div v-if="miuiViewOf(row)!.evidenceLine" class="cr-dim">{{ miuiViewOf(row)!.evidenceLine }}</div>
          </div>
          <div v-else class="cr-sub">
            <el-tooltip :content="store.coverageNote(row)" placement="top">
              <el-tag size="small" :type="store.coverageLabel(row).type">{{ store.coverageLabel(row).text }}</el-tag>
            </el-tooltip>
          </div>
          <!-- R1/R4 回收（重跑匹配/手动补号）D8-1 起归「更多」下拉（操作区精简，用户点名）；
               关联没对上时的行内提示保留在此：不给“死”的未知，指路去更多（只看不背锅：重跑不成会告知） -->
          <div v-if="!row.call_id || !row.number" class="cr-sub cr-dim">未关联话单/号码 → 「更多」里可重跑匹配或手动补号</div>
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
          <!-- 列表给单行摘要（真机反馈“转录成功但找不到文本”的兜底）；全文与逐句在复核工作区。
               任务 D：列表投影不再带 asr_text，后端只给 substr(…,1,120) 的 asr_brief
               （全文走 callAudio:getAsrText / 详情行，本列永不当全文用）。 -->
          <div v-if="row.asr_brief" class="cr-sub cr-text-brief" :title="row.asr_brief">
            {{ row.asr_brief.slice(0, 60) }}{{ row.asr_brief.length > 60 ? '…' : '' }}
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

      <el-table-column label="法院关联" width="150">
        <template #default="{ row }">
          <!-- D15-5：三态判定唯一出处＝courtMatchDisplay.courtMatchState（零依赖纯函数，
               与后端 resolved 逐条同构 + 漂移钉看住阈值）。案号不在此列重复——
               右边「决策 / 案件」列已经在显示它；这里只说「关联到什么程度」。 -->
          <el-tooltip :content="matchReasonText(row.court_match_reason) || '未参与关联匹配'" placement="top">
            <el-tag size="small" :type="COURT_MATCH_STATE_TAG[courtMatchState(row)]">
              {{ COURT_MATCH_STATE_TEXT[courtMatchState(row)] }}
            </el-tag>
          </el-tooltip>
          <el-button
            v-if="courtMatchState(row) === 'pending'"
            size="small"
            link
            type="primary"
            :disabled="row.status === 'capturing'"
            @click="openMatchSuggestion(row)"
          >
            查看建议
          </el-button>
        </template>
      </el-table-column>

      <el-table-column label="操作" width="170" fixed="right">
        <template #default="{ row }">
          <!-- D8-1：行操作＝复核（主动作，进全页工作区）+ 保存 + 丢弃 + 更多。
               「试听」删（一切播放在工作区，弹窗合并=用户裁决③）；「转写」删（收工作区
               侧栏状态智能单钮，用户裁决④「重新转写按钮冗余」）。 -->
          <el-button link type="primary" size="small" :disabled="row.status === 'capturing'"
            @click="store.openReviewWorkspace(row.id)">复核</el-button>
          <el-button link type="success" size="small" :disabled="row.status === 'capturing' || row.keep_decision === 1"
            @click="doKeep(row)">保存</el-button>
          <el-button link type="danger" size="small" :disabled="row.status === 'capturing' || row.keep_decision === 0"
            @click="doDiscard(row)">丢弃</el-button>
          <el-dropdown trigger="click" @command="(cmd: any) => onRowCommand(row, cmd)">
            <el-button link size="small">更多</el-button>
            <template #dropdown>
              <el-dropdown-menu>
                <el-dropdown-item command="file" :disabled="!canPlay(row)">打开文件</el-dropdown-item>
                <!-- L-C：失败导入件（status='failed'/probeFailed）文件按证据保留，
                     「打开所在目录」是这条真值出口 ⇒ 可达性宽于可播判据（有本地文件路径即可）；
                     「打开文件」仍走 canPlay（格式未识别的文件不值得直开）。 -->
                <el-dropdown-item command="folder" :disabled="!folderReachable(row)">打开所在目录</el-dropdown-item>
                <el-dropdown-item command="case" divided>归入案件…</el-dropdown-item>
                <el-dropdown-item command="uncase" :disabled="row.case_id == null">移出案件</el-dropdown-item>
                <!-- R1/R4 回收入口（原「对方」列行内链接，D8-1 降进更多；条件与旧行内一致 -->
                <el-dropdown-item v-if="!row.call_id || !row.number" command="relink" :disabled="isBusy(row.id)" divided>重跑匹配</el-dropdown-item>
                <el-dropdown-item v-if="!row.call_id || !row.number" command="setnumber" :disabled="isBusy(row.id)">手动补号…</el-dropdown-item>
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
    </div><!-- /v-show 列表让位块 -->

    <!-- 人工复核工作区（D8-1 全页三段式；旧 CallRecordingReviewDialog 弹窗退役删除，
         能力零丢失迁入：试听/校订/导出/纪要/证据/诊断/归案/备注/保存·丢弃/打印） -->
    <CallRecordingWorkspace v-if="store.reviewVisible" />

    <!-- 归案对话框（⑩a §4）：保存→「去归案」 与 更多→「归入案件…」 两入口共用 -->
    <CaseAssignDialog
      v-model="assignVisible"
      :recording-id="assignRow?.id ?? null"
      :current-case-id="assignRow?.case_id ?? null"
      :current-row="assignCurrentRow"
    />

    <!-- D15-5：关联建议对话框（「待确认」行的唯一人工兜底口）
         数据面：row 三列（判定） + callAudio:getMatchSuggestion（置信度/理由权威读）。
         `ambiguous` 行 caseId 恒为 null（该法院下多起在办案件，后端不替你挑），
         所以"建议关联到 X"只在 LLM 低置信形态出现，其余形态让用户自己选案——
         选案走既有 CasePickerField（远程搜索 + 就地建档），不新开第二套选案 UI。 -->
    <el-dialog
      v-model="matchDlgVisible"
      title="关联建议"
      width="520px"
      append-to-body
      :close-on-click-modal="false"
    >
      <div v-loading="store.suggestionLoading" class="cm-body">
        <template v-if="matchSuggestion">
          <!-- 有指向：LLM 低置信形态（case_id 已落库但不达自动阈值） -->
          <template v-if="matchSuggestion.caseId != null">
            <p class="cm-line">
              建议关联到：
              <el-tag v-if="caseNoOf(matchSuggestion.caseId)" size="small" type="primary">{{ caseNoOf(matchSuggestion.caseId) }}</el-tag>
              <!-- 案号落在 300 行窗口外：不给 #id 兜底（id 不是用户口径），如实说取不到 -->
              <span v-else class="cr-dim">案号不在本地窗口，请在下方按案号搜索</span>
            </p>
            <p class="cm-line">
              置信度：<b>{{ matchConfidenceText(matchSuggestion.confidence) }}</b>
              <span class="cr-dim">（未达自动关联阈值，需你确认）</span>
            </p>
          </template>
          <template v-else>
            <p class="cm-line">该号码所属法院下有多起在办案件，请选定具体案件：</p>
            <p class="cm-line">
              置信度：<b>{{ matchConfidenceText(matchSuggestion.confidence) }}</b>
            </p>
          </template>
          <p v-if="matchReasonText(matchSuggestion.reason)" class="cm-line cr-dim">
            {{ matchReasonText(matchSuggestion.reason) }}
          </p>
          <p class="cm-line" v-if="matchDlgRow">
            通话：{{ fmtMs(matchDlgRow.call_start_ms) }} · {{ matchDlgRow.number || '未知号码' }}
          </p>
          <div class="cm-pick">
            <span class="cm-pick-label">关联到案件</span>
            <CasePickerField v-model="pickedCaseId" :current-row="pickedCaseRow" />
          </div>
        </template>
        <el-empty v-else-if="!store.suggestionLoading" description="暂无关联建议" :image-size="60" />
      </div>
      <template #footer>
        <el-button size="small" @click="matchDlgVisible = false">取消</el-button>
        <el-button
          size="small"
          type="primary"
          :loading="matchConfirming"
          :disabled="!matchSuggestion || pickedCaseId == null"
          @click="confirmMatchSuggestion"
        >
          确认关联
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { useCallRecordingsStore, type CallAudioActiveInfo } from '../stores/callRecordings';
import { useCasesStore } from '../stores/cases';
import { useDevicesStore } from '../stores/devices';
import CallRecordingWorkspace from './CallRecordingWorkspace.vue';
import CaseAssignDialog from './CaseAssignDialog.vue';
import CasePickerField from './CasePickerField.vue';
import MirrorModeControl from './MirrorModeControl.vue';
import {
  caseNumberCellLabel,
  type CaseOptionRow,
} from './caseOptionDisplay';
// D15-5：三态判定与文案唯一出处（零依赖纯函数；与后端 resolved 逐条同构，阈值有漂移钉看住）
import {
  COURT_MATCH_STATE_TAG,
  COURT_MATCH_STATE_TEXT,
  courtMatchState,
  matchConfidenceText,
  matchReasonText,
} from './courtMatchDisplay';
// T15c：#15 点名手抄口径收编进 rendererUtil/format（本组件只转发）
import { formatDateTime, formatElapsedMmSs, formatDateDay, formatMb, ASR_SKIPPED_HINT } from '../rendererUtil/format';
// 2026-11-06 跨页刷新唯一编排口：录音决策/归案写库后重取已打开的案件工作区（时间轴+通信）
import { refreshOpenCaseWorkspace } from '../rendererUtil/refreshOpenCaseWorkspace';
// D7-6：分段拼接/缺口/在采实时态的**判据与文案唯一出处**（零依赖纯函数，表驱动单测钉；
// 与后端 callAudioService 的拼接记账同源形状——见 spliceDisplay.ts 头注三条口径纪律）
import { spliceDisplayOf } from '../callAudio/spliceDisplay';
// L-C：老机型兼容呈现面（能力/导入件/失败证据的判据与文案唯一出处）
import {
  isMiuiImportedRow,
  miuiRowSourceView,
  miuiRecordingSingleChannelNote,
  failedEvidenceRowText,
  failedEvidenceRowLine,
  miuiTranscribeDisabledReason,
  miuiBatchTranscribeNote,
  unsupportedPagePointer,
} from '../rendererUtil/deviceCompatDisplay';
import type { CallRecordingRow } from '../db/types';

const store = useCallRecordingsStore();
// T11-C：设备显示名单一出处 = devices store 的 labelFor（本组件只转发，不建映射）
const devicesStore = useDevicesStore();
const filters = store.filters;
const batching = ref(false);
const batchCaseId = ref<number | null>(null);
const tableRef = ref<any>(null);

/* 复核载体（D8-1）：可见性与目标行在 store（openReviewWorkspace/closeReviewWorkspace），
   列表让位与挂载都钉 store.reviewVisible——旧 reviewVisible/reviewId 组件级双状态随弹窗退役。 */

/* R1：重跑话单匹配 / R4：手动补号（D8-1 起入口在「更多」下拉；处理逻辑逐字未动） */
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

/** 未开启 / 缺能力时的空态文案：必须给下一步动作，不只是"暂无数据" */
const emptyText = computed(() => {
  if (store.loading) return '加载中…';
  if (store.unavailable) return '未找到 scrcpy —— 放好 resources/scrcpy/scrcpy.exe 或在设置里指定路径';
  // ⑩-0B：录音开关改为「每设备一个」（首页采集状态区），旧全局总开关面已删
  if (!store.enabled) return '通话录音未开启 —— 请到首页「采集状态」为该设备开启「录音」开关，开启后每通蜂窝通话会自动录制通话音频（默认仅对端）并异步转写';
  return '暂无录音 —— 功能已开启，接通下一通电话后会自动出现在这里';
});

onMounted(async () => {
  ensureTick(); // 只在真的有录音在跑时才起 1s 计时器（本组件挂载后常驻，v-show 只切显隐）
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

const activeFilter = ref('all');

function onStatsFilterChange(value: string | number | boolean | undefined) {
  switch (value) {
    case 'all': filterAll(); break;
    case 'today': filterToday(); break;
    case 'pending': pendingFilter(); break;
    case 'kept': filterKept(); break;
    case 'discarded': filterDiscarded(); break;
    case 'failed': filterAsrFailed(); break;
  }
}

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

/** 2026-11-06「已丢弃=回收箱」：唯一能列出丢弃行的视图（buildOpts 对活动视图
 *  一律 excludeDiscarded；decision='discarded' 时放开——谓词单源在后端）。 */
function filterDiscarded() {
  store.resetFilters();
  filters.decision = 'discarded';
  void store.load();
}

function filterAsrFailed() {
  store.resetFilters();
  filters.asrStatus = 'failed';
  void store.load();
}

/* 单条「转写」钮已随 D8-1 收进复核工作区侧栏（用户裁决④：列表行操作区冗余）。
   批量转写仍在批量工具栏（store.batchTranscribe，不经此页任何本地函数）。 */

async function doKeep(row: CallRecordingRow) {
  if (row.case_id == null) {
    try {
      await ElMessageBox.confirm('该录音尚未归入任何案件。作为证据管理，建议先选择案件。仍要直接标记保存吗？', '未归案', {
        distinguishCancelAndClose: true, confirmButtonText: '直接保存', cancelButtonText: '去归案',
      });
      const r = await store.confirm(row.id, { keep: true });
      if (r.ok) {
        ElMessage.success('已保存');
        // 2026-11-06 跨页刷新：保存=决策落库（含丢弃撤销恢复 finalized），开着的工作区时间轴要跟上
        await refreshOpenCaseWorkspace();
      }
    } catch {
      openCaseAssign(row);
    }
    return;
  }
  const r = await store.confirm(row.id, { keep: true });
  if (r.ok) {
    ElMessage.success('已保存');
    await refreshOpenCaseWorkspace();
  }
}

async function doDiscard(row: CallRecordingRow) {
  try {
    await ElMessageBox.confirm('标记丢弃后仅从待处理列表移出，音频文件仍按保留策略存留到期清理，可随时撤销为保存。', '确认丢弃', { type: 'warning' });
  } catch {
    return;
  }
  const r = await store.confirm(row.id, { keep: false });
  if (r.ok) {
    ElMessage.success('已标记丢弃');
    // 丢弃行进回收箱：时间轴「已丢弃」灰显/录音事件增减随决策变化，跨页写后一律重取
    await refreshOpenCaseWorkspace();
  }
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
  // L-C 评审 P1-1：openFile 返回 {ok,error} 信封，失败不得静默（后端拒绝=行状态/路径事实）。
  // folder 对 failed+master_path 导入件已放行（证据出口），file 仍拒——两态都兜错误文案。
  if (cmd === 'file' || cmd === 'folder') {
    const r = await store.openFile(row.id, cmd);
    if (!r.ok) ElMessage.error(r.error || '打开失败');
    return;
  }
  if (cmd === 'case') return void openCaseAssign(row);
  if (cmd === 'uncase') {
    const r = await store.assignCase(row.id, null);
    if (r.ok) {
      ElMessage.success('已移出案件');
      // 移出与对话框的「移出」是同一写路径（2026-11-06 跨页刷新覆盖到下拉入口，见报告偏差①）
      await refreshOpenCaseWorkspace();
    }
  }
  // D8-1：R1/R4 回收入口从「对方」列行内链接降进本下拉（动作函数逐字未动）
  if (cmd === 'relink') return void (await onRelink(row));
  if (cmd === 'setnumber') return void (await onSetNumber(row));
}

/* ==================== D15-5：法院关联 ==================== */

/** 手动触发关联引擎一轮。结果三件事分开说（自动关联 / 待确认 / 没配 key），
 *  绝不把「没配 key」说成失败——那是宪法①下的正常态（一条请求都没发）。 */
async function runMatchCourtPhones(): Promise<void> {
  const r = await store.matchCourtPhones();
  if (!r.ok) {
    ElMessage.error(r.error === '匹配进行中' ? '匹配正在进行，请稍候' : r.error || '匹配失败');
    return;
  }
  const base = `匹配完成：关联 ${r.matched} 条，待确认 ${r.ambiguous} 条`;
  if (r.llmQueued > 0 && r.llmSkippedNoKey) {
    ElMessage.warning(`${base}。未配置 AI Key，跳过内容判断（只做了号码匹配）`);
  } else if (r.llmQueued > 0) {
    ElMessage.success(`${base}（其中 ${r.llmQueued} 条经 AI 判断）`);
  } else if (r.matched === 0 && r.ambiguous === 0) {
    ElMessage.info('没有新的可关联录音（已关联的不会重算）');
  } else {
    ElMessage.success(base);
  }
  // F-1（2026-11-06 评审轮）：matched>0＝关联引擎实写了 case_id（自动/低置信直落），
  // 开着的工作区时间轴/通信 tab 必须重取；ambiguous 只产建议不写 case_id、不产生新时间轴
  // 事件故不刷。放 toast 之后：反馈先落屏，刷新 IPC 往返不拖慢用户看到的完成提示。
  if (r.matched > 0) await refreshOpenCaseWorkspace();
}

/* 建议对话框：目标行 + 后端建议（权威读） + 用户选案草稿。
   watch 源用原始标量（开关 + 行 id），不返回对象/数组——CLAUDE.md 强制规范 2
   （getter 返新对象时 Vue 只能按引用比较，回调写任一依赖就自触发）。 */
const matchDlgVisible = ref(false);
const matchDlgRow = ref<CallRecordingRow | null>(null);
const matchSuggestion = ref<MatchSuggestion | null>(null);
const pickedCaseId = ref<number | null>(null);
const matchConfirming = ref(false);

/** 草稿对应的案件展示行（可能落在 300 行窗口外；取不到时 CasePickerField 靠远程搜索补） */
const pickedCaseRow = computed<CaseOptionRow | null>(() => {
  const id = pickedCaseId.value;
  if (id == null) return null;
  return caseOptions.value.find((c) => c.id === id) ?? null;
});

async function openMatchSuggestion(row: CallRecordingRow): Promise<void> {
  matchDlgRow.value = row;
  matchSuggestion.value = null;
  // 预填：LLM 低置信形态后端已落 case_id（建议目标）；ambiguous 形态为 null 让用户选
  pickedCaseId.value = row.case_id ?? null;
  matchDlgVisible.value = true;
  const r = await store.loadMatchSuggestion(row.id);
  // 请求可能在对话框关掉/换目标之后才回来：只回填仍属当前目标的结果
  if (!matchDlgVisible.value || matchDlgRow.value?.id !== row.id) return;
  if (!r.ok) {
    ElMessage.error(r.error || '读取关联建议失败');
    return;
  }
  matchSuggestion.value = r.suggestion;
  if (r.suggestion?.caseId != null) pickedCaseId.value = r.suggestion.caseId;
}

async function confirmMatchSuggestion(): Promise<void> {
  const row = matchDlgRow.value;
  const caseId = pickedCaseId.value;
  if (!row || caseId == null) return;
  matchConfirming.value = true;
  try {
    const r = await store.confirmMatch(row.id, caseId);
    if (!r.ok) {
      ElMessage.error(r.error || '关联失败');
      return;
    }
    ElMessage.success('已关联到案件');
    matchDlgVisible.value = false;
    // 列表由 store.confirmMatch 刷新（内部 load）；案号列读现成的 caseOptions 映射即时更新
    // F-1（2026-11-06 评审轮）：确认关联=写 case_id 的跨域写，开着的工作区时间轴/通信 tab 必须重取
    await refreshOpenCaseWorkspace();
  } finally {
    matchConfirming.value = false;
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
    // 2026-11-06 跨页刷新：批量归案/批量 keep/discard 都写案件侧投影，done>0 才重取
    // （全失败＝库未变，不发无谓取数；批量 assign 是用户报修主场景，必须覆盖）
    if ((res?.done ?? 0) > 0) await refreshOpenCaseWorkspace();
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

/** 可播判据：已封存 + 有主档 + 未被标丢弃（与后端 isPlayable 保持同一套条件，
 *  否则会出现「工作区能播、「打开文件」被拒」这种互相打脸的观感）。
 *  D8-1：列表不再自放音频（试听并入工作区，audio 属主唯一=CallTranscriptTimeline），
 *  本判据只剩「更多」下拉的打开文件/目录两钮在用。 */
function canPlay(row: CallRecordingRow) {
  return (row.status === 'finalized' || row.status === 'ready') && !!row.master_path && row.keep_decision !== 0;
}

function labelOf(serial: string) {
  // T9b：显示名单一出处 = devices store labelFor，纯转发（历史行 device_name 快照级已删；
  // 未注册键走 display.ts labelForDevice 既有语义：canonical 形态给短显、未知键原样返回）
  return devicesStore.labelFor(serial);
}

/* ==================== L-C：MIUI 导入件与能力门禁呈现（判据全在 deviceCompatDisplay） ==================== */

/** 该行 integrity.probeFailed（读面统一走 store.parseIntegrity 单源缓存，不自行 JSON.parse） */
function rowProbeFailed(row: CallRecordingRow): boolean {
  return store.parseIntegrity(row.integrity_json)?.probeFailed === true;
}

/**
 * MIUI 导入件的来源徽标视图；非导入件返回 null ⇒ 模板落回 coverage 声道徽标分支。
 * tip：正常件说单声道事实，失败件说「格式未识别已保留证据」（两者都是后端账上事实）。
 */
function miuiViewOf(row: CallRecordingRow): { text: string; type: 'success' | 'warning' | 'danger' | 'info'; tip: string; evidenceLine: string | null } | null {
  if (!isMiuiImportedRow(row)) return null;
  const pf = rowProbeFailed(row);
  const src = miuiRowSourceView(row, pf);
  if (!src) return null;
  return {
    text: src.text,
    type: src.type,
    tip: failedEvidenceRowText(row, pf) ?? miuiRecordingSingleChannelNote(),
    evidenceLine: failedEvidenceRowLine(row, pf),
  };
}

/** 常驻告警逐设备行：显示名走 labelOf 单源，reason 用后端原文（零改写=零第二口径） */
const unsupportedLines = computed(() =>
  [...store.unsupportedSerials.entries()].map(([serial, reason]) => `${labelOf(serial)}：${reason}`),
);

/** 选中集里的 MIUI 导入件数（行集与勾选同源：当前页 rows ∩ selectedIds） */
const selectedMiuiCount = computed(
  () => store.rows.filter((r) => store.selectedIds.includes(r.id) && isMiuiImportedRow(r)).length,
);
/** 全为导入件 ⇒ 批量转写必被后端逐条拒 ⇒ 按钮禁用（不发必败请求） */
const batchTranscribeAllMiui = computed(
  () => store.selectedIds.length > 0 && selectedMiuiCount.value === store.selectedIds.length,
);

/**
 * 「打开所在目录」可达性：可播件照旧；失败导入件因**本地副本按证据保留**也可达
 * （判据与徽标行同源 failedEvidenceRowText，两处不会互相打脸）。
 */
function folderReachable(row: CallRecordingRow): boolean {
  if (canPlay(row)) return true;
  return isMiuiImportedRow(row) && !!row.master_path && failedEvidenceRowText(row, rowProbeFailed(row)) !== null;
}

function caseNoOf(caseId: number | null) {
  // ③b：旧 `#${id}` 显示兜底废除（id 不是用户口径）；找不到行（超出 300 行窗口）返回空不显示。
  if (caseId == null) return '';
  const hit = caseOptions.value.find((c) => c.id === caseId);
  return hit ? caseNumberCellLabel(hit) : '';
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

/* 状态中文映射随展开行退役删净（statusLabel/asrLabel 两份全页零消费者）：
   列表列文案权威在 store.asrStateText（skipped 双因区分）；录音状态中文的呈现面归复核工作区。 */
const dirLabel = (d: string | null) => (({ in: '来电', out: '去电', missed: '未接', incoming: '来电', outgoing: '去电' } as Record<string, string>)[d || ''] || d || '—');
const dirTag = (d: string | null) => (({ missed: 'danger', in: 'success', incoming: 'success', out: '', outgoing: '' } as Record<string, any>)[d || ''] || 'info');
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
  gap: 12px;
}
.cr-stat-readonly {
  white-space: nowrap;
}
.cr-batch {
  margin-bottom: 8px;
  font-size: 13px;
  display: flex;
  gap: 8px;
  align-items: center;
}
/* 行内展开播放器一族样式（cr-expand、cr-label、cr-audio、cr-text、cr-meta、cr-integrity）
   随「试听并入复核工作区」（D8-1）整族删净——列表零 audio。 */
.cr-err {
  color: #f56c6c;
  font-size: 13px;
}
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
/* 转写摘要：单行省略，全文在 title 提示与复核工作区（时间轴/整片校对面）里 */
.cr-text-brief {
  max-width: 250px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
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
/* D15-5 关联建议对话框：行距收紧（信息少，不要空荡），选案块与说明分行 */
.cm-body {
  min-height: 80px;
}
.cm-line {
  margin: 6px 0;
  font-size: 13px;
  line-height: 1.6;
}
.cm-pick {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--el-border-color-lighter);
}
.cm-pick-label {
  flex: none;
  padding-top: 6px;
  font-size: 13px;
  color: var(--el-text-color-secondary);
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
