<!--
  通话录音 · 人工复核工作区（D8-1，2026-09-24：用户真机反馈驱动，替换 CallRecordingReviewDialog 弹窗载体）

  职责不变（契约 §5.3）：一条已封存的录音 → 试听 → 校订转写 → 决定保存/丢弃 → 归入案件。
  载体改为**全页三段式**（验收基准 docs/设计原型-录音转写时间轴-2026-09-22.html）：
    A 顶栏＝行身份（对方/方向/设备/本机/卡槽/通话时间/案号）+ 状态/转写/拼接徽标 + 导出双钮 + 侧栏折叠 + 关闭返回；
    B+C 主体＝CallTranscriptTimeline **全高渲染**（笔录正文是页面主体本身——用户核心痛点
      「转写的文字区域没有地方显示」；工具栏搜索/筛选/对轨/校验/迷你图/**打印**/逐句校对/占位行/缺口面
      全部内建保留，audio 属主仍是时间轴，本组件零 <audio> 元素）；
    D 底部播放条＝时间轴自带播放条（主体列贴底），原件 D 区控件逐一对应（播放/暂停、进度、
      当前/总时长、上一处/下一处重叠）；
    侧栏（右，可折叠 380px）＝纪要（五态+重新生成+复制+人工编辑 D9-1+按指令调整 D9-2）/
      完整性与证据固定（SHA/打开件/完整度）/
      采集分段诊断 / 完整性原始账（F-6 找回的折叠区，单源=store.parseIntegrity，打印不上纸）/
      整片校对（仅无分段老录音）/ 归案 / 备注 / 转写状态智能单钮（降位）/ 保存·丢弃决策面。
  打印按钮**不在顶栏重复**：打印的 hasTurns 门禁与 doPrint 会话（body.print-timeline 施加/摘除、
  T2-2 竞态处置）唯一出处在时间轴工具栏（与原型同位：原型顶栏动作簇＝本组件工具栏行），
  顶栏再挂一颗要么抄门禁谓词（违「一件事只允许一个出处」）要么跨组件 ref 掏状态（脆），故不出。

  载体模式与「案件→案件详情」同构：可见性在 store（reviewVisible/reviewId，
  openReviewWorkspace 置位 → 本页 v-if 挂载 → 本组件 onMounted 发起取数）；关闭单一门
  closeReviewWorkspace（返回列表 / 保存·丢弃成功都走它），不存在「弹窗还开着但状态已关」的旁路。

  三条不可让渡的正确性约束（承自旧弹窗，来源 docs/通话录音实测记录-2026-09-11.md）：
   1. 只有 store.currentPlayable 为真才有播放器（判定权威在主进程 isPlayable）；
   2. captured_sec ≤ 话单时长是"静音期不出包"的正常结果，但差值过大或 truncated 时必须红条警示；
   3. 丢弃是软删（keep_decision=0），文件按 rawKeepDays 到期才清理，界面上必须写明。

  D7-3B 校对面分工不变（用户拍板①）：有分段＝逐句内联校对（时间轴双击行，草稿经
  corrections-payload 事件上报，随「确认保存/标记丢弃」提交）；无分段老录音＝侧栏整片
  textarea 唯一校对面。每行恒一个有效写路径。

  D9-1 纪要人工编辑是一条**独立于草稿的即时写路径**（保存即直写库、不经 LLM），与
  「确认保存/标记丢弃」那条一次提交的路径互不重叠：因此编辑期间锁住行级决策（否则关载体
  静默弃草稿）与重新转写（否则重生成的纪要会被旧草稿覆盖）。编辑态只活在组件里，
  正文真源仍是行字段（写后回读）。

  D9-2 纪要按指令调整（LLM 校订）＝第二条改纪要的路径，与人工编辑并排在同一个动作组里，
  但落到独立 SFC SummaryRefineDialog.vue：本组件只持一个可见性开关（指令草稿与在途态归
  对话框自己，宿主不留无人消费的态），取数与落库同样经 store 单门，宿主零 IPC 直调。
  校订**不写行状态**（F-1：失败/未配 key 都保 done + 旧正文），行上不会有 running 可用 ⇒
  在途面只剩对话框自己的在途态，而它是模态遮罩（工作区此时本就不可点）；本组件的
  summaryGenerating 只反映泵的生成链（行状态 queued/running），宿主不另造第二份在途口径，
  同一行的二次校订由后端 refining Set 单点挡。

  watch 纪律：全部原始值源（多源数组的每一项都是原始值 getter）。旧弹窗那条
  `watch(() => [id, asr, note, case_id])`（getter 返新数组，架构审计 §381 点名 P1 未清）
  在此拆为 watch([...四个原始 getter])——Vue 按位比较，不自触发。
-->
<template>
  <div class="crw">
    <!-- ============ A 顶栏（行身份 + 徽标 + 动作） ============ -->
    <header class="crw-top">
      <!-- 编辑中两个 back 钮同锁（与保存/丢弃同一条「写后关载体、未保存草稿会静默消失」的理由）：
           编辑态的载体在，草稿才在；关掉工作区＝草稿随之蒸发，故先要求「保存」或「取消」。 -->
      <el-button size="small" :disabled="isEditing" :title="editingDecideTitle" @click="back">← 通话录音列表</el-button>
      <h1 class="crw-title">通话录音复核</h1>
      <template v-if="row">
        <span class="crw-strong">{{ whoText }}</span>
        <span v-if="row.contact_name && row.number" class="crw-sub">{{ row.number }}</span>
        <el-tag size="small" :type="row.direction === 'in' ? 'success' : 'info'">{{ directionLabel }}</el-tag>
        <span class="crw-sub">设备 {{ deviceDisplay(row) }}</span>
        <span v-if="row.phone_number_owner" class="crw-sub">本机 {{ row.phone_number_owner }}</span>
        <span v-if="row.sim_slot != null" class="crw-sub">卡{{ row.sim_slot + 1 }}</span>
        <span class="crw-sub">{{ fmtTime(row.call_start_ms) }}</span>
        <span class="crw-sub">案号 {{ caseText }}</span>
        <el-tag size="small" :type="statusTag">{{ statusLabel }}</el-tag>
        <el-tag size="small" :type="asrTag">{{ asrLabel }}</el-tag>
        <!-- 多段拼接徽标：与列表行同源同文案（唯一出处 callAudio/spliceDisplay）。
             与顶部「不完整」红条**正交**：红条讲尾部完整性，徽标讲中段缺口，可并存各成一面。 -->
        <el-tooltip v-if="spliceInfo" :content="spliceInfo.note" placement="top">
          <el-tag size="small" :type="spliceInfo.type" class="crw-splice-tag">{{ spliceInfo.text }}</el-tag>
        </el-tooltip>
      </template>
      <div class="crw-actions">
        <!-- 导出是次要动作：降 default 型；F-3′ gate 与 D7-4B 双格式钮纪律原样随迁——
             导出主进程按**已落库** corrections 投影出件，有未保存载荷（≠null）即禁点 +
             title 诚实指路；保存成功⇒等价抑制⇒payload 回 null⇒自动恢复（零新状态）。
             loading 按格式分挂：只有正在出件的那一颗转圈，另一颗不冒充进度。 -->
        <el-button
          size="small"
          :loading="exportingFormat === 'txt'"
          :disabled="exportDisabled"
          :title="exportDirtyTitle"
          @click="doExport('txt')"
        >导出转写 .txt</el-button>
        <el-button
          size="small"
          :loading="exportingFormat === 'srt'"
          :disabled="exportDisabled"
          :title="exportDirtyTitle"
          @click="doExport('srt')"
        >导出转写 .srt</el-button>
        <!-- F-7/N-6：空态/加载失败态（row=null）侧栏不存在，折叠钮是 no-op 控件 ⇒ 不渲染 -->
        <el-button v-if="row" size="small" @click="sideCollapsed = !sideCollapsed">
          {{ sideCollapsed ? '展开侧栏' : '收起侧栏' }}
        </el-button>
        <el-button size="small" :disabled="isEditing" :title="editingDecideTitle" @click="back">关闭返回</el-button>
      </div>
    </header>

    <!-- ============ 完整性红条（横贯主体上方，全页宽度比弹窗更显眼） ============ -->
    <el-alert
      v-if="incomplete"
      class="crw-alert"
      type="error"
      :closable="false"
      show-icon
      title="该录音可能不完整，不建议直接作为证据提交"
      :description="incompleteDetail"
    />

    <!-- ============ B+C 主体（左＝时间轴全高，右＝侧栏） ============ -->
    <div v-loading="store.detailLoading" class="crw-body">
      <div class="crw-main">
        <div v-if="!row && !store.detailLoading" class="crw-empty">
          <el-empty description="没有可复核的记录" />
        </div>
        <template v-else-if="row">
          <!-- B5 无对轨说明（对轨区文案单源 miuiNoDualTrackNote；转写区仍由时间轴
               单声道提示句负责，两句各管各面、不叠放）。非导入件恒不显示本行。 -->
          <div v-if="isMiuiRow" class="crw-nodual">{{ miuiNoDualTrackNote() }}</div>
          <!-- 时间轴主视图：笔录/对轨两态 + 证据条 + 工具栏（搜索/筛选/校验/迷你图/打印）+
               逐句校对 + 占位行 + 缺口面 + 播放条（audio 属主，本组件不得有第二个 audio）。 -->
          <CallTranscriptTimeline
            class="crw-timeline"
            :row="row"
            :playable="store.currentPlayable"
            :case-number="timelineCaseNumber"
            @corrections-payload="correctionsPayload = $event"
          />
        </template>
      </div>

      <!-- ============ 侧栏（可折叠；判据/文案零新造，全部转发单一出处模块） ============ -->
      <aside v-if="row" class="crw-side" :class="{ 'is-collapsed': sideCollapsed }">
        <!-- 通话纪要：转写完成后异步生成（两供应商都产，D-SUM 裁决 2；状态变化经 summary-event 分级刷新） -->
        <div class="crw-summary">
          <div class="crw-row-between">
            <h4>通话纪要</h4>
            <div class="crw-summary-head-actions">
              <el-tag size="small" :type="summaryTagType">{{ summaryLabel }}</el-tag>
              <!-- D9-1 纪要编辑：编辑态的**动作组整组换**（不是并存一排灰按钮）——编辑/重试/复制在
                   编辑中不渲染，保存/取消取而代之。这组里没有一个是「按下去必被拒」的：判据
                   canEdit（done ∧ ¬编辑中 ∧ 无在途写/生成/转写）＝UI 侧唯一门；后端不按状态拦
                   （已知边界，见 callRecordingService.updateSummaryText JSDoc），非 done 行连
                   「编辑纪要」都不出现（与 canRegenerateSummary 同一纪律：宁可藏，不给假入口）。 -->
              <template v-if="!isEditing">
                <el-button
                  v-if="canEdit"
                  size="small"
                  type="primary"
                  link
                  @click="startEdit"
                >编辑纪要</el-button>
                <!-- D9-2 按指令调整（LLM 校订）：与「编辑纪要」并排的两条改纪要路径，判据
                     canRefineSummary（已生成 ∧ 有正文 ∧ 无在途写/生成/转写）＝不给按下去必被拒
                     的入口——非 done 行不渲染。**编辑态的排除由外层 v-if="!isEditing" 承担**
                     （单一门，判据里不复读第二份 isEditing）。落点是独立 SFC，点开才挂草稿。 -->
                <el-button
                  v-if="canRefineSummary"
                  size="small"
                  type="primary"
                  link
                  @click="openRefineDialog"
                >调整纪要</el-button>
                <!-- 手动生成入口（评审 F-1 必修）：skipped/none 行按新谓词**永不自动生成**，
                     没有这个按钮，「配好 key 后可手动生成」的承诺就是假话 -->
                <el-button
                  v-if="canRegenerateSummary"
                  size="small"
                  type="primary"
                  link
                  :loading="summaryRetrying"
                  :disabled="busy"
                  @click="doRetrySummary"
                >{{ row.summary_status === 'failed' ? '重试纪要' : '重新生成纪要' }}</el-button>
                <!-- 复制纪要（D7-4B）：复用 SHA 复制的 copy() 剪贴板先例（唯一剪贴板逻辑出处）；
                     只读操作不绑写路径 busy gate。诚实态＝与正文同一 v-if 模式（done 且文本非空才渲染）。 -->
                <el-button
                  v-if="row.summary_status === 'done' && row.summary_text"
                  size="small"
                  type="primary"
                  link
                  @click="copy(row.summary_text)"
                >复制纪要</el-button>
              </template>
              <!-- 编辑态：只有这两个出口。isSaving 期间双钮都锁（保存中再点取消=让在途写把草稿
                   提交掉、界面却已退出编辑，语义矛盾），loading 只挂「保存」那颗。 -->
              <template v-else>
                <el-button size="small" type="primary" :loading="isSaving" @click="saveEdit">保存</el-button>
                <el-button size="small" :disabled="isSaving" @click="cancelEdit">取消</el-button>
              </template>
            </div>
          </div>
          <!-- 编辑面（D9-1）：**唯一**的人工写路径＝保存时 store.updateSummaryText（直写库，不经 LLM）。
               取消＝只弃草稿，正文回落 row.summary_text（本地从不改行数据，见 startEdit/cancelEdit）。
               排版走 el-input textarea，与侧栏另两处文本面同族（不新造裸 textarea 词汇）；
               min/max-height 与 resize 见样式块 .crw-summary-edit。 -->
          <div v-if="isEditing" class="crw-summary-edit">
            <el-input v-model="editText" type="textarea" :rows="8" resize="vertical" placeholder="输入纪要内容..." />
            <div class="crw-summary-hint">直接编辑纪要文本，保存后立即生效</div>
          </div>
          <div v-else-if="row.summary_status === 'done'" class="crw-summary-text">{{ row.summary_text }}</div>
          <div v-else-if="(row.summary_status === 'queued' || row.summary_status === 'running') && summaryFeatureEnabled" class="crw-sub">
            正在生成纪要（串行队列，完成后本区块自动更新）…
          </div>
          <div v-else-if="row.summary_status === 'failed'" class="crw-summary-fail">
            {{ row.summary_error || '纪要生成失败' }}
          </div>
          <div v-else-if="row.summary_status === 'skipped'" class="crw-summary-skipped">
            {{ row.summary_error || '未配置火山引擎 API Key，无法生成纪要（转写文本未上传）；配好后可点右上「重新生成纪要」' }}
          </div>
          <div v-else class="crw-sub">{{ summaryNoneHint }}</div>
        </div>

        <!-- 证据固定信息（原左栏） -->
        <h4 class="crw-h4">完整性与证据固定</h4>
        <el-descriptions :column="1" size="small" border class="crw-desc">
          <el-descriptions-item label="话单时长">{{ secText(row.bill_duration_sec) }}</el-descriptions-item>
          <el-descriptions-item label="实收音频">{{ secText(row.captured_sec) }}</el-descriptions-item>
          <el-descriptions-item label="完整度">
            <span :class="mismatchClass">{{ completenessText }}</span>
          </el-descriptions-item>
          <el-descriptions-item label="采集参数">
            {{ row.sample_rate || '?' }}Hz · {{ row.channels || '?' }}声道 · {{ row.audio_source || '?' }}
          </el-descriptions-item>
          <el-descriptions-item label="录到了谁">
            <!-- L-C：MIUI 导入件不套 coverage 声道口径（声道分离实测管线只属于 scrcpy 直采件；
                 导入件恒单声道，套任何 coverage 标签都是谎）。判据/文案单源 deviceCompatDisplay。 -->
            <template v-if="miuiSrcView">
              <el-tag size="small" :type="miuiSrcView.type">{{ miuiSrcView.text }}</el-tag>
              <div class="crw-cov-note">{{ miuiWorkspaceNote(row, rowProbeFailed) }}</div>
            </template>
            <template v-else>
              <el-tag size="small" :type="store.coverageLabel(row).type">{{ store.coverageLabel(row).text }}</el-tag>
              <div class="crw-cov-note">{{ store.coverageNote(row) }}</div>
            </template>
          </el-descriptions-item>
        </el-descriptions>

        <div v-for="f in hashFields" :key="f.label" class="crw-hash">
          <div class="crw-hash-head">
            <span>{{ f.label }}</span>
            <span class="crw-sub">{{ f.size ? fmtBytes(f.size) : '—' }}</span>
          </div>
          <div class="crw-hash-row">
            <code class="crw-sha">{{ f.sha || '未生成' }}</code>
            <el-button v-if="f.sha" link type="primary" size="small" @click="copy(f.sha)">复制</el-button>
          </div>
          <div v-if="f.path" class="crw-sub crw-path" :title="f.path">{{ f.path }}</div>
        </div>
        <div class="crw-actions-block">
          <el-button size="small" @click="openEvidence('file')">打开文件</el-button>
          <el-button size="small" @click="openEvidence('folder')">打开所在目录</el-button>
        </div>
        <div v-if="rawExpiresText" class="crw-sub">{{ rawExpiresText }}</div>

        <!-- 采集分段诊断（D7-6③ 折叠区；判据与逐格文案全在 callAudio/spliceDisplay，本块零判定）：
             非拼接件与全空 failed 行 spliceLedger 为 null ⇒ 整块不渲染；splice 真但账缺失/损坏
             ⇒ 显式空态（SPLICE_LEDGER_UNREADABLE_NOTE，说清哪几项不可核验）。
             本块在侧栏，打印出件面（body.print-timeline）侧栏整列不出件；出件件里缺口事实由
             时间轴的「采集缺口」分隔行与打印头缺口行承担（见 CallTranscriptTimeline）。 -->
        <details v-if="spliceLedger" class="crw-splice">
          <summary>
            采集分段诊断
            <span v-if="spliceInfo" class="crw-sub">{{ spliceInfo.text }}</span>
          </summary>
          <!-- 空态整句引 spliceDisplay 常量（F-1：不手写第二份） -->
          <div v-if="!spliceLedger.ledgerReadable" class="crw-splice-empty">
            {{ SPLICE_LEDGER_UNREADABLE_NOTE }}
          </div>
          <table v-else class="crw-splice-table">
            <thead>
              <tr>
                <th>段</th>
                <th>段件</th>
                <th>音频</th>
                <th>墙钟</th>
                <th>有声</th>
                <th>段后缺口</th>
                <th>结束原因</th>
              </tr>
            </thead>
            <tbody>
              <!-- 行 key＝**位置键**（F-8）：脏账（重复段号）会撞 key，而 parseSpliceLedger
                   只补缺失段号、不去重（不在这里改数据，只保证渲染稳定） -->
              <tr v-for="(s, si) in spliceLedger.segments" :key="segKey(si)">
                <td>{{ s.index }}</td>
                <td class="crw-splice-file" :title="s.rawPath || '该段没有产出文件（rawPath 未记账）'">
                  {{ s.rawName || '未产出' }}
                </td>
                <td>{{ segmentAudioCellText(s) }}</td>
                <td>{{ segmentWallCellText(s) }}</td>
                <td>{{ segmentVoicedCellText(s) }}</td>
                <td>{{ segmentGapCellText(s, si === spliceLedger.segments.length - 1) }}</td>
                <td>{{ s.endReason }}</td>
              </tr>
            </tbody>
          </table>
          <div class="crw-splice-note">{{ SPLICE_FORENSIC_NOTE }}</div>
        </details>

        <!-- 完整性原始账（N-5 找回：旧弹窗的原始 integrity 折叠区，首轮随载体退役删除未迁移）：
             单源＝store.parseIntegrity（行 integrity_json 的唯一解析出口），本块只格式化呈现、
             零新判定零二次解析；行无 integrity 或账不可解析 ⇒ null ⇒ 整块不渲染（不渲染空槽）。
             打印不上纸：本块在侧栏 .crw-side 整列隐藏之下，打印块另点名一层双保险——
             原始账是排障取证面，出件的结构化事实由诊断区/时间轴缺口面承担。 -->
        <details v-if="integrityRaw" class="crw-integrity-raw">
          <summary>完整性原始账</summary>
          <pre>{{ integrityRaw }}</pre>
        </details>

        <!-- 转写（状态智能单钮，用户点名降位——列表行不再放，收这里；链路=store.transcribe 既有） -->
        <h4 class="crw-h4">转写</h4>
        <div class="crw-row-between">
          <div class="crw-sub">{{ asrLabel }}<span v-if="row.asr_chunks"> · 分片 {{ row.asr_chunks }}</span></div>
          <el-button
            size="small"
            :loading="busy"
            :disabled="!canTranscribe || isEditing"
            :title="transcribeTitle"
            @click="doTranscribe"
          >
            {{ row.asr_status === 'done' ? '重新转写' : row.asr_status === 'failed' ? '重试' : '转写' }}
          </el-button>
        </div>

        <!-- 无分段老录音：整片 textarea 是唯一校对面（用户拍板①，行为零变更）；
             有分段时**不渲染**（内联校对＝唯一校订写路径，灭双写覆盖分叉陷阱）。 -->
        <details v-if="!hasDialogue" class="crw-edit">
          <summary>校对 / 编辑整片文本</summary>
          <el-input
            v-model="text"
            type="textarea"
            :rows="10"
            resize="vertical"
            :placeholder="asrPlaceholder"
          />
        </details>
        <div class="crw-sub crw-asrmeta">
          <span v-if="textDirty" class="crw-dirty">已编辑 · 保存后记为「人工校订转写」</span>
          <span v-if="correctionsPayload !== null" class="crw-dirty">有未保存的逐句校订 · 随「确认保存」落库</span>
          <span v-if="row.asr_seconds">计费 {{ row.asr_seconds }}s</span>
          <span v-if="row.asr_model">{{ row.asr_model }}</span>
          <!-- P0-5：实际生效语种（auto/zh/en → label；null/未知 → 「未记录」） -->
          <span>语种 {{ asrLanguageLabel(row.asr_language) }}</span>
          <!-- P2-6 + Tom P2：本条记录的语种/供应商与当前设置不同 → 非阻断提示
               （判定与文案单源 asrSettingsMismatchNotice；相等或行值为 null/历史 wire 串（zh-CN 等）
               → 不显示，legacy 由既有 forceResubmit 确认承担） -->
          <span v-if="languageMismatchNotice" class="crw-sub">{{ languageMismatchNotice }}</span>
          <span v-if="row.asr_status === 'failed' && row.asr_error" class="crw-err">
            {{ row.asr_error }}
          </span>
          <span v-if="row.asr_status === 'skipped'">
            {{ asrErrorDisplay(row.asr_error) || ASR_SKIPPED_HINT }}
          </span>
        </div>

        <h4 class="crw-h4">归入案件</h4>
        <!-- ⑩a §4：选案块共用组件（远程搜索/就地建案/清空语义逐条保留），零新取数：
             已绑案件行取自 cases store 既有全量读（宿主页 onMounted 已加载，T-5 口径）。 -->
        <CasePickerField v-model="caseId" :current-row="pickerCurrentRow" />

        <h4 class="crw-h4">备注</h4>
        <el-input v-model="note" type="textarea" :rows="3" resize="none" placeholder="例：对方承认欠款事实，出现在第 3 分钟" />

        <!-- 决策面（保存/丢弃随草稿：整片校订 + 逐句载荷 + 归案 + 备注一次提交） -->
        <div class="crw-decide">
          <div class="crw-sub">{{ discardHint }}</div>
          <div class="crw-actions-block">
            <el-button type="warning" size="small" :loading="busy" :disabled="!row || isEditing" :title="editingDecideTitle" @click="discard">标记丢弃</el-button>
            <el-button type="success" size="small" :loading="busy" :disabled="!row || isEditing" :title="editingDecideTitle" @click="save">确认保存</el-button>
          </div>
        </div>
      </aside>
    </div>

    <!-- D9-2 纪要按指令调整对话框（独立 SFC；teleport 到 body，与工作区三段式布局无关）。
         宿主只持可见性一个开关；指令草稿/在途态在组件内，预览回显＝当前行正文
         row.summary_text（只读）。无行时 recordingId=null ⇒ 组件内提交禁用；入口钮
         （canRefineSummary 要求 done ∧ 有正文）也不会出现。 -->
    <SummaryRefineDialog
      v-model="showRefineDialog"
      :recording-id="row?.id ?? null"
      :current-summary="row?.summary_text || ''"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { parseDialogue } from '../callAudio/dialogue';
// P0-5：ASR 语种域单一出处（label 查询/legacy 判定/无效提示全在 asrLanguage）
// Tom P2-1/P2-3：行 label 与「本条 vs 当前设置」差异文案也收编为模块纯函数，组件零本地映射零拼串
import {
  asrLanguageLabel,
  asrSettingsMismatchNotice,
  isAsrLanguageSetting,
} from '../callAudio/asrLanguage';
import { billGapWarns } from '../callAudio/wavUtil';
// 采集分段（拼接徽标 / 逐段诊断 / 取证提示）的判据与文案唯一出处（零依赖纯函数）
import {
  SPLICE_FORENSIC_NOTE,
  SPLICE_LEDGER_UNREADABLE_NOTE,
  parseSpliceLedger,
  segmentAudioCellText,
  segmentGapCellText,
  segmentVoicedCellText,
  segmentWallCellText,
  spliceDisplay,
  type SpliceDisplay,
  type SpliceLedger,
} from '../callAudio/spliceDisplay';
import { useCallRecordingsStore } from '../stores/callRecordings';
import { useCasesStore } from '../stores/cases';
import { useDevicesStore } from '../stores/devices';
import CallTranscriptTimeline from './CallTranscriptTimeline.vue';
import CasePickerField from './CasePickerField.vue';
// D9-2：纪要按指令调整对话框（独立 SFC，宿主只持一个可见性开关）
import SummaryRefineDialog from './SummaryRefineDialog.vue';
import { caseNumberCellLabel, type CaseOptionRow } from './caseOptionDisplay';
// 方向词表单一出处：caseDisplay.commDirectionLabel（本组件只转发，不保留本地映射表）
import { commDirectionLabel } from './caseDisplay';
// 展示文案走纯函数出口：skipped 兜底文案唯一出处 rendererUtil/format；日期格式化同（不手抄）
import { ASR_SKIPPED_HINT, asrErrorDisplay, formatDateTime } from '../rendererUtil/format';
// 2026-11-06 跨页刷新唯一编排口：保存/丢弃成功后重取已打开的案件工作区（时间轴+通信）
import { refreshOpenCaseWorkspace } from '../rendererUtil/refreshOpenCaseWorkspace';
// L-C：老机型兼容呈现面（MIUI 导入件判据与文案唯一出处；本组件零本地措辞零本地判定。
// M2 转写解禁后消费面＝来源徽标/来源标签/单声道注/无对轨说明（B5 横幅），「禁用原因」文案族已随 display 退役）
import {
  isMiuiImportedRow,
  miuiNoDualTrackNote,
  miuiRowSourceView,
  miuiRecordingSourceLabel,
  miuiWorkspaceNote,
} from '../rendererUtil/deviceCompatDisplay';
import type { CallRecordingRow } from '../db/types';

const store = useCallRecordingsStore();
// T11-C：别名映射单一出处，本组件只转发
const devicesStore = useDevicesStore();
// T-5（⑩cB 附项）：已绑案件行取自 cases store 的全量选案读（宿主页 onMounted 已加载过该列表
// ——本组件零新取数、零新 IPC），让远程搜索窗口外的当前案件在下拉里保持可读标签而非裸 id。
// 列表未加载或案件落在 300 行窗外 → null，下拉行为与旧弹窗一致（诚实降级不谎报）。
const casesStore = useCasesStore();

/** T9b：设备显示名单一出处 = devices store labelFor（未注册 serial 原样返回） */
function deviceDisplay(r: CallRecordingRow): string {
  return devicesStore.labelFor(r.device_serial);
}

const row = computed<CallRecordingRow | null>(() => store.current);

/* ---------- 编辑草稿（随「确认保存/标记丢弃」一次提交） ---------- */
const text = ref('');
const note = ref('');
const caseId = ref<number | null>(null);
const originalText = ref('');
const busy = ref(false);
/** 侧栏折叠（纯呈现态，不影响任何判据与数据） */
const sideCollapsed = ref(false);
/**
 * 时间轴内联校对的 confirm 载荷（null=未提供/未动过，COALESCE 保留存量；
 * ''=真清空；非空=全量替换 JSON）。构造唯一出处 = CallTranscriptTimeline 的
 * corrections-payload 事件（底层 timelineLayout.correctionsPayloadOf，Y-A 三规则），
 * 本组件只存储与转发，绝不自行序列化。
 */
const correctionsPayload = ref<string | null>(null);

/**
 * 拼接账与其徽标。**一次解析两处消费**（顶栏徽标 + 侧栏诊断区），
 * 判据（splice===true ∧ 账目确有音频）与文案全在 callAudio/spliceDisplay：
 * 非拼接件、全空 failed 行、在途半成品账 ⇒ null ⇒ 徽标与诊断区都不出现。
 */
const spliceLedger = computed<SpliceLedger | null>(() =>
  row.value ? parseSpliceLedger(row.value.integrity_json) : null,
);
const spliceInfo = computed<SpliceDisplay | null>(() =>
  spliceLedger.value ? spliceDisplay(spliceLedger.value) : null,
);

/**
 * 完整性原始账文本（F-6/N-5 找回旧弹窗折叠区）。解析单源＝store.parseIntegrity
 * （不在此 JSON.parse 第二份）；stringify 缩进只是格式化排版、不产生新口径。
 * row 不存在 / 无 integrity / 解析失败 ⇒ '' ⇒ 模板整块隐藏（渲染层零判定）。
 */
const integrityRaw = computed<string>(() => {
  const parsed = row.value ? store.parseIntegrity(row.value.integrity_json) : null;
  return parsed ? JSON.stringify(parsed, null, 2) : '';
});

/** 诊断表行 key＝**位置键**。段号是脏数据可控字段（重复段号 ⇒ key 撞车），
 *  而位置在账内唯一且稳定；本组件不改数据（只保证渲染不因脏账错位）。 */
function segKey(i: number): string {
  return `seg-${i}`;
}

const pickerCurrentRow = computed<CaseOptionRow | null>(() => {
  const id = row.value?.case_id;
  if (id == null) return null;
  return casesStore.caseSelectRows.find((c) => c.id === id) ?? null;
});

/* ---------- 打开时取数，并把行数据同步进编辑区 ---------- */
/**
 * 挂载即取数（v-if 挂载模型：可见性由 openReviewWorkspace 置位，目标行=store.reviewId）。
 * 旧弹窗的 openKey watch（含死循环事故注记）随载体退役移除；watch 死循环红线仍以
 * **源全原始值**满足（见下方两个同步 watcher）。关闭单门=closeReviewWorkspace
 * （内部 closeDetail 释放快照），不存在「还开着但状态已关」旁路，故无需卸载钩子。
 */
onMounted(() => {
  const id = store.reviewId;
  if (id == null) {
    ElMessage.error('没有要复核的记录（入口异常），请返回列表重新点「复核」');
    return;
  }
  void loadDetail(id);
});

/** 取数 + 把快照装进编辑区。失败要说得清，不能留一个空页面让人以为在转圈 */
async function loadDetail(id: number): Promise<void> {
  const res = await store.openDetail(id);
  if (res && res.ok === false) {
    ElMessage.error(`读取该条录音失败：${res.error || '未知原因'}`);
    return;
  }
  const r = store.current;
  if (r && r.id !== draftFor.value) {
    draftFor.value = r.id;
    text.value = r.asr_text ?? '';
    originalText.value = r.asr_text ?? '';
    note.value = r.note ?? '';
    caseId.value = r.case_id ?? null;
    // D7-3B：换行即清载荷，保存前时间轴会以基线（通常 null）重报；残留会把上一行的校订写进这一行
    correctionsPayload.value = null;
  }
}

/** 当前草稿归属行（服务端回推与本地草稿的配对锚） */
const draftFor = ref<number | null>(null);

// 工作区开着的时候后端回推了新的行数据（纪要/转写完成经 openDetail 重取），重新装一次草稿。
// 源=四个**原始值** getter（旧弹窗同款 watch 的源返回新数组，架构审计点名 P1，此拆分清偿；
// 关键不变：这个 watch 不反回去取数，不会和取数路径形成自触发环）。
watch(
  [
    () => store.current?.id ?? null,
    () => store.current?.asr_text ?? null,
    () => store.current?.note ?? null,
    () => store.current?.case_id ?? null,
  ] as const,
  ([id, asr, nt, cs]) => {
    if (id == null) return;
    if (id !== draftFor.value) {
      draftFor.value = id;
      text.value = asr ?? '';
      originalText.value = asr ?? '';
      note.value = nt ?? '';
      caseId.value = cs ?? null;
      return;
    }
    // 已经在编辑这一条：只在不冲掉用户未保存修改的前提下跟新服务端值
    if (!textDirty.value && asr != null && asr !== text.value) {
      text.value = asr;
      originalText.value = asr;
    }
  },
);

/* D7-3B 修复轮 F-2（链 b）：整片缓冲随「识别身份」复位。
   断链病根＝无分段行整片改过（textDirty 真）→ 重新转写 → 该行有分段 → textarea 被 v-if 隐藏，
   但缓冲仍持旧整片草稿、textDirty 恒真 → 保存走 asrText 路径 ⇒ **陈旧整片文本覆盖刚生成的转写**
   （静默写坏证据）。源=原始值字符串（watch 死循环红线合规）；触发面=分段结构本身
   （asr_dialogue_json）：重新转写完成或换行 ⇒ 缓冲装回新 asr_text。
   textDirty 是派生值不是状态——缓冲与行值同值后自动归假。
   correctionsPayload 一并清零防残留（时间轴会经自身身份 watch 重报基线，双保险互不矛盾）。 */
watch(
  () => row.value?.asr_dialogue_json ?? '',
  () => {
    const asr = row.value?.asr_text ?? '';
    text.value = asr;
    originalText.value = asr;
    correctionsPayload.value = null;
  },
);

/* ---------- 顶栏 / 侧栏派生 ---------- */
const whoText = computed(() => row.value?.contact_name || row.value?.number || '未知号码');
/** 案号：已归案且案件行在已加载读面内才给号，否则 null→显示「—」（诚实降级，同 T-5 口径）；
 *  同一入参喂顶栏文案与时间轴（打印头同源，两出处不得各推一遍） */
const timelineCaseNumber = computed<string | null>(() => {
  const r = row.value;
  if (!r || r.case_id == null) return null;
  return pickerCurrentRow.value ? caseNumberCellLabel(pickerCurrentRow.value) : null;
});
/** 顶栏案号显示（timelineCaseNumber 的「—」兜底投影，非第二判定源） */
const caseText = computed(() => timelineCaseNumber.value || '—');

const textDirty = computed(() => !!row.value && text.value !== (row.value.asr_text ?? ''));
const mismatch = computed(() => (row.value ? store.mismatchSec(row.value) : null));
/** 缺口判定/缺口句唯一出处 callAudio/wavUtil（D7-1 评审 P1-1，勿在此重抄阈值） */
const bigGap = computed(() => billGapWarns(mismatch.value));
const incomplete = computed(() => !!row.value && (row.value.truncated === 1 || bigGap.value));
const incompleteDetail = computed(() => {
  const r = row.value;
  if (!r) return '';
  const hints = store.integrityHints(r);
  const parts: string[] = [];
  // 缺口句不再本地重推：integrityHints 已含同一句（billGapSentence 单源，重推=复读）
  parts.push(...hints);
  parts.push('（静音期不出包属正常，少量差值不代表丢内容）');
  return parts.join('；');
});
const completenessText = computed(() => {
  const r = row.value;
  if (!r) return '—';
  const m = mismatch.value;
  if (m == null) return '话单时长或实收时长未知，无法比对';
  return `差 ${m.toFixed(1)} 秒${billGapWarns(m) ? '（偏大）' : '（正常范围）'}`;
});
const mismatchClass = computed(() => (bigGap.value || row.value?.truncated ? 'crw-warn' : ''));
const hashFields = computed(() => {
  const r = row.value;
  if (!r) return [];
  return [
    { label: '原始件 SHA-256（scrcpy 直写件，到期清理后哈希仍留档）', sha: r.raw_sha256, size: r.raw_size, path: r.raw_path },
    // 取证留痕位置不得写死声道/覆盖范围承诺（评审 P1-3）：一律取实测字段。
    {
      // L-C：导入件用来源标签顶替 coverage 措辞（声道实测口径只属于直采件），
      // 措辞唯一出处仍是 deviceCompatDisplay。
      // L-C 评审 P2-6：导入件分支不再前置 `${channels}Hz 单声道·`——「（单声道）」已在
      // 来源标签里，两处并排＝同一事实写两遍（曾产「声道词前后各一遍」的双写病串，见守卫钉）。
      label: `主档 SHA-256（${r.sample_rate ?? '?'}Hz ${isMiuiImportedRow(r) ? miuiRecordingSourceLabel() : `${r.channels === 2 ? '立体声' : '单声道'}·${store.coverageLabel(r).text}`}，长期保留）`,
      sha: r.master_sha256,
      size: r.master_size,
      path: r.master_path,
    },
  ];
});
const rawExpiresText = computed(() => {
  const r = row.value;
  if (!r?.raw_expires_ms) return '';
  const left = r.raw_expires_ms - Date.now();
  return left > 0
    ? `原始件将在 ${Math.ceil(left / 86400000)} 天后由清理任务删除（主档长期保留）`
    : '原始件已按保留策略清理，SHA-256 仍留档可比对';
});
const statusLabel = computed(() => {
  const map: Record<string, string> = {
    capturing: '录制中', captured: '待封存', finalized: '已封存',
    ready: '可复核', aborted: '中断恢复', failed: '失败', discarded: '已丢弃',
  };
  return map[row.value?.status ?? ''] ?? row.value?.status ?? '';
});
const statusTag = computed(() => {
  const s = row.value?.status;
  if (s === 'ready' || s === 'finalized') return 'success';
  if (s === 'failed' || s === 'aborted') return 'danger';
  if (s === 'capturing' || s === 'captured') return 'warning';
  return 'info';
});
const directionLabel = computed(() => commDirectionLabel(row.value?.direction));
const asrLabel = computed(() => {
  const map: Record<string, string> = {
    none: '未转写', skipped: '已跳过', queued: '排队中', running: '转写中', done: '已完成', failed: '失败',
  };
  return map[row.value?.asr_status ?? 'none'] ?? row.value?.asr_status ?? '';
});
const asrTag = computed(() => {
  const s = row.value?.asr_status;
  return s === 'done' ? 'success' : s === 'failed' ? 'danger' : s === 'skipped' ? 'info' : 'warning';
});
const asrPlaceholder = computed(() =>
  row.value?.asr_status === 'done' ? '' : '尚无转写结果。可在上方「转写」区点「转写」立即送云端识别（音频将上传至你自配的服务）。',
);

/**
 * P2-6 + Tom P2-1/P2-3/P2-5：本条记录 vs 当前设置的差异提示（**computed 比较，
 * 不用 watch**，源全是原始值——红线合规）。判定与文案唯一出处 =
 * callAudio/asrLanguage.asrSettingsMismatchNotice（语种+供应商两维，组件零本地拼串）。
 *  - settings 未加载（store.state?.settings 为空）⇒ 不比较 ⇒ null——禁止 `?? 'auto'`
 *    兜底：那会把「设置未知」谎报成「与 auto 不同」（Tom P2-5）；
 *  - 行上 asr_language / asr_provider 的过滤（wire 串/未知值 ⇒ 不参与该维比较）
 *    与提示措辞全在纯函数内；legacy 行仍由既有 forceResubmit 确认承担。
 */
const languageMismatchNotice = computed<string | null>(() => {
  const r = row.value;
  const s = store.state?.settings;
  if (!r || !s) return null;
  return asrSettingsMismatchNotice({
    rowLanguage: r.asr_language,
    rowProvider: r.asr_provider,
    currentLanguage: s.asrLanguage,
    currentProvider: s.asrProvider,
  });
});
const canTranscribe = computed(() => {
  const r = row.value;
  // M2（2026-11-13）：MIUI 导入件已接通 MP3 帧切片转写（asrQueue 按 audio_source 分派），
  // L-C 时代的「导入件必被后端拒⇒前端不发必败请求」禁用闸随之后端撤销而退役；
  // 保留的闸只有既有三条：采集未封存不转、queued/running 在途不重复提交。
  return (
    !!r &&
    r.status !== 'capturing' &&
    r.status !== 'captured' &&
    r.asr_status !== 'running' &&
    r.asr_status !== 'queued'
  );
});

/* ===== L-C MIUI 导入件呈现（判据/文案全在 deviceCompatDisplay，此处只组装） ===== */

/** 该行 integrity.probeFailed（读面单源 store.parseIntegrity；导入件 failed ⇔ probeFailed 同一条账） */
const rowProbeFailed = computed(() => {
  const r = row.value;
  return r ? store.parseIntegrity(r.integrity_json)?.probeFailed === true : false;
});

/** 导入件来源徽标（非导入件 ⇒ null ⇒ 模板落回 coverage 分支） */
const miuiSrcView = computed(() => (row.value ? miuiRowSourceView(row.value, rowProbeFailed.value) : null));

/**
 * B5：该行是否 MIUI 导入件（判据单源 isMiuiImportedRow，组件零本地字符串比较）。
 * 真 ⇒ 时间轴上方挂「无对轨」说明横幅（文案单源 miuiNoDualTrackNote）；
 * 对轨钮/声道筛选的假控件拦截在时间轴内部同判据完成，本组件不复写第二份。
 */
const isMiuiRow = computed(() => isMiuiImportedRow(row.value));

const discardHint = computed(() => {
  const days = store.state?.settings?.rawKeepDays ?? 7;
  return `「标记丢弃」只是软删：仅从待处理列表移出，文件仍保留 ${days} 天后才清理，可随时改回保存`;
});

/**
 * 是否有分段结构（非空 segments）＝内联校对与导出共同的谓词（单一出处 parseDialogue）：
 *  - 真 → 时间轴逐句可编辑，**整片 textarea 不渲染**（用户拍板①：每行恒一个有效写路径）；
 *  - 假 → textarea 保留为唯一校对面（无分段老录音）；导出按钮禁用（无分句可导）。
 *  判据是「segments 非空」而非「DialogueTranscript 非空」（D7-3B）：合法 JSON 但零段的行
 *  没有可编辑的笔录行，textarea 不能跟着消失。
 */
const hasDialogue = computed(() => {
  const r = row.value;
  return (parseDialogue(r?.asr_dialogue_json ?? null)?.segments.length ?? 0) > 0;
});

/* ---------- 通话纪要（状态口径的权威在行字段；文案真源见各行内注释） ---------- */
/** 纪要功能开关（设置页 summaryEnabled）。关掉后主侧队列泵直接 break——手动按钮点了也不会有
 *  任何状态变化，所以此时**藏按钮**而不是给一个假入口，状态牌也如实改口「已中止」。 */
const summaryFeatureEnabled = computed(() => store.state?.settings?.summaryEnabled !== false);
/** 进行中的两个相位：生成中禁点导出/重试（串行队列，重复提交没有第二语义） */
const summaryGenerating = computed(
  () => row.value?.summary_status === 'queued' || row.value?.summary_status === 'running',
);
/**
 * 手动生成/重试入口的可见性，与主侧 callAudioRetrySummary 的前置**同谓词**
 * （asr_status 必须 done，否则拒绝「转写尚未完成」）：不给按下去必被拒的按钮。
 * 覆盖 failed（重试）与 skipped/none（重新生成——这两态按 D-SUM 新谓词永不自动生成，
 * 本按钮是兑现「配好 key 后可手动生成」承诺的唯一入口，评审 F-1）。
 */
const canRegenerateSummary = computed(() => {
  const r = row.value;
  if (!r || !summaryFeatureEnabled.value || summaryGenerating.value) return false;
  return (
    r.asr_status === 'done' &&
    (r.summary_status === 'failed' || r.summary_status === 'skipped' || r.summary_status === 'none')
  );
});
const summaryLabel = computed(() => {
  const st = row.value?.summary_status;
  if (st === 'done') return '已生成';
  // queued/running 合并为用户视角的「进行中」（D-UI：queued 不得显示「待生成」类等待反话）；
  // 功能已关时残留 queued = 不会再被泵处理，如实显示「已中止」而不是继续谎称在排队。
  if (st === 'queued' || st === 'running') return summaryFeatureEnabled.value ? '生成中' : '已中止';
  if (st === 'failed') return '失败';
  // skipped ≠ 待生成：它按新谓词永不自动生成（D-SUM 裁决 4），文案必须能解释「为什么没有」
  if (st === 'skipped') return '已跳过';
  return '未生成';
});
const summaryTagType = computed(() => {
  const st = row.value?.summary_status;
  if (st === 'done') return 'success';
  if (st === 'failed') return 'danger';
  if (st === 'queued' || st === 'running') return summaryFeatureEnabled.value ? 'warning' : 'info';
  return 'info';
});
/** none 行的诚实引导：没入队的原因不同，下一步动作也不同；唯一说谎的是「将自动生成」用于 done 之后 */
const summaryNoneHint = computed(() => {
  const r = row.value;
  if (!summaryFeatureEnabled.value) return '通话纪要在「设置 → 云端转写」中是关闭状态。';
  if (r && r.asr_status !== 'done') return '转写完成后将自动生成（不超过 200 字）。';
  return '本条未入队纪要生成（早于该功能的存量、或入队时纪要开关是关闭的），不会自动上传；可点右上「重新生成纪要」手动生成。';
});

/**
 * 正在出件的格式（null=空闲）。两按钮共享互斥：一颗在途时另一颗的点击同样被 doExport 前置挡掉
 * （后端串行落盘，重复提交没有第二语义），但 loading 只挂在在途那颗上——不冒充进度。 */
const exportingFormat = ref<'txt' | 'srt' | null>(null);
const summaryRetrying = ref(false);
/**
 * D9-1 纪要编辑态（组件局部，纯界面态——**不落 store、不写行快照**）：
 * isEditing 是模板上编辑面/显示面的唯一开关，editText 是草稿（取消即弃、正文回落库值）。
 */
const isEditing = ref(false);
const editText = ref('');
const isSaving = ref(false);

/**
 * D9-2 按指令调整对话框的可见性（**宿主唯一的机器态**）：指令草稿与在途态归对话框组件
 * （唯一消费者），宿主不持第二份转发态。关闭走 v-model 单向 + 组件内 emit（取消/提交成功）。
 */
const showRefineDialog = ref(false);

/**
 * 导出 gate 单一出处（txt/srt 两钮共用，F-3′ 同挂两格式的依据：主进程**有效读单点**
 * 按已落库 corrections 投影出件，对两格式同样成立，见 callAudio/bootstrap JSDoc）：
 * 无分段结构不可导 / 任一写操作在途 / 纪要生成中（串行队列）/ 有未保存逐句校订。
 */
const exportDisabled = computed(
  () => !hasDialogue.value || busy.value || summaryGenerating.value || correctionsPayload.value !== null,
);
/** 被未保存校订挡住时的指路文案（format 中立措辞，两钮共用一个字符串出处） */
const exportDirtyTitle = computed(() =>
  correctionsPayload.value !== null
    ? '当前有未保存的逐句校订：导出按已落库状态出件，请先「确认保存」再导出'
    : null,
);

async function doExport(format: 'txt' | 'srt'): Promise<void> {
  const r = row.value;
  if (!r || exportingFormat.value !== null || busy.value || summaryGenerating.value) return;
  exportingFormat.value = format;
  try {
    const res = await store.saveTranscript(r.id, format);
    if (res.ok) ElMessage.success(`已导出：${res.path}`);
    else ElMessage.error(res.error || '导出失败');
  } finally {
    exportingFormat.value = null;
  }
}

async function doRetrySummary(): Promise<void> {
  const r = row.value;
  if (!r || summaryRetrying.value || busy.value || summaryGenerating.value) return;
  summaryRetrying.value = true;
  try {
    const res = await store.retrySummary(r.id);
    if (!res.ok) ElMessage.error(res.error || '重试失败');
    else ElMessage.success('已重新提交纪要生成');
  } finally {
    summaryRetrying.value = false;
  }
}

/* ---------- 通话纪要 · 按指令调整（D9-2：LLM 校订，落点在独立 SFC） ----------
   放在 LLM 生成族（重新生成/重试）旁边：它同样是「一次真实调用 + 结果经行字段回流」的路径；
   紧接其后的 D9-1 人工编辑是纯持久化写（不经 LLM），两族各成一段，顺序不表优先级。 */
/**
 * 「调整纪要」入口的可见性（单源，模板入口钮同挂它）：已生成且**有正文**才是可调整的对象；
 * 无在途写（busy＝转发/重试/决策等写活在飞）、无生成中（summaryGenerating＝行状态
 * queued/running，**只反映泵的生成链**——D9-2 校订不写 running（F-1），校订在途面只剩
 * 对话框自己的 isRefining，同一行二次校订由后端 refining Set 挡）、无转写在途（ASR 重跑会
 * 重新生成纪要，此刻发出的调整会被随后的新纪要覆盖＝静默丢失，与 canEdit 同一条链）。
 *
 * **编辑态（isEditing）不在本判据里**：入口钮所在动作组的外层 `v-if="!isEditing"` 已是那道门
 * ——同一条件只留一个出处，判据里不复读第二份。非 done 行连按钮都不渲染（宁可藏，不给按下去
 * 必被拒的入口，与 canEdit/canRegenerateSummary 同一纪律）。
 */
const canRefineSummary = computed(
  () => row.value?.summary_status === 'done' && !!row.value?.summary_text && !busy.value
    && !summaryGenerating.value && row.value?.asr_status !== 'queued' && row.value?.asr_status !== 'running',
);

/**
 * 打开调整对话框：宿主唯一动作是置位可见性（指令草稿在对话框组件内，开窗即空）。
 * 不改任何行数据、不预取数——对话框自己经 store 单门提交。
 */
function openRefineDialog(): void {
  showRefineDialog.value = true;
}

/* ---------- 通话纪要 · 人工编辑（D9-1：直接改文本、直写库、不经 LLM） ---------- */
/**
 * 可编辑判据（单源，模板编辑钮同挂它）：只有**已生成**（done）的纪要有正文可编辑，
 * 且编辑中不重复进入、无三处在途（busy＝转发/重试/决策等写活在飞、summaryGenerating＝
 * 纪要生成中、asr_status 为 queued/running＝转写在途）。**转写在途必须入判据**：转写在途时
 * summary_status 仍是 done（生成链路还没落新状态），放进来就会出现
 * 「ASR 完成⇒新纪要落到行上，手里还是旧文本⇒保存即覆盖刚生成的纪要」
 * ——与重新转写钮被编辑态锁住的是同一条链（见 editingDecideTitle 的 JSDoc）。
 * 非 done 行（生成中/失败/跳过/未生成）连「编辑纪要」按钮都不渲染
 * ——与 canRegenerateSummary 同一纪律：不给按下去必被拒的入口。
 *
 * **UI 侧唯一门**；后端不按状态拦（已知边界，见 callRecordingService.updateSummaryText JSDoc）：
 * 直连 IPC 可在生成途中写入，本判据不改变服务端语义，只保证界面不提供这条路径。
 */
const canEdit = computed(
  () => row.value?.summary_status === 'done' && !isEditing.value && !busy.value && !summaryGenerating.value
    && row.value?.asr_status !== 'queued' && row.value?.asr_status !== 'running',
);

/**
 * 编辑中锁住其余出口的理由（**各说各的事**，不是同一口径的两份复制）：
 *  - 关载体族（行级决策两钮 + 顶栏两个 back 钮，故共用 editingDecideTitle）：确认保存/标记
 *    丢弃成功都会关掉工作区（closeReviewWorkspace），back 本身就是关载体，
 *    未保存的纪要草稿会随载体一起**静默消失**；
 *  - 重新转写：一次成功转写会经 asrQueue 端口 enqueueSummary 重新生成纪要，
 *    新纪要落到行上时手里还是旧文本 ⇒ 保存即静默覆盖刚生成的纪要（D7-3B 链 b 同类病）。
 * 都只是「编辑窗口内」的门，不改变按钮本来的可见性谓词。
 */
const editingDecideTitle = computed(() =>
  isEditing.value ? '纪要正在编辑中：请先「保存」或「取消」，避免未保存的纪要编辑被丢弃' : null);
const editingTranscribeTitle = computed(() =>
  isEditing.value ? '纪要正在编辑中：重新转写会重新生成纪要，可能覆盖你正在编辑的内容' : null);

/**
 * 转写钮 title：只剩「纪要编辑中」一种理由（重新转写会重新生成纪要，可能覆盖在编内容）。
 * M2（2026-11-13）：MIUI 导入件禁用原因退役——导入件转写照常成败，按钮对它不再禁用；
 * 存量 skipped 行（迁移在 boot 已完成，理论瞬时态）的行内细句由后端 asr_error 原文呈现。
 */
const transcribeTitle = computed(() => {
  if (isEditing.value) return editingTranscribeTitle.value;
  return null;
});

/** 进入编辑：草稿＝当前正文快照（本地从不改行数据，取消即回落这个库值） */
function startEdit(): void {
  editText.value = row.value?.summary_text || '';
  isEditing.value = true;
}

/**
 * 保存：唯一写路径＝store.updateSummaryText（组件不直调 IPC）。
 * **空内容/不存在/trim 归一的口径全在后端单点**（本层不复读第二份校验、不动手 trim：
 * 界面回显真源是 store 写后回读的行，与库内同一串）。失败原因原样上浮给用户，
 * 异常也收敛成同一种提示（不静默吞错）。保存成功才退出编辑态。
 */
async function saveEdit(): Promise<void> {
  const r = row.value;
  if (!r || isSaving.value) return;
  isSaving.value = true;
  try {
    const res = await store.updateSummaryText(r.id, editText.value);
    if (res.ok) {
      isEditing.value = false;
      editText.value = '';
      ElMessage.success('纪要已保存');
    } else {
      ElMessage.error(res.error || '保存失败');
    }
  } catch (e) {
    ElMessage.error(`保存失败：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    isSaving.value = false;
  }
}

/** 取消：只弃草稿（正文未被本地改动过，回到的就是库值本身） */
function cancelEdit(): void {
  isEditing.value = false;
  editText.value = '';
}

/* ---------- 决策 ---------- */
function finalNote(): string | undefined {
  const user = note.value.trim();
  // 后端逻辑：note 缺省时若检测到文本变化会自动写「人工校订转写」。
  // 用户自己写了备注时，把校订标记并进去，避免这个证据信号被静默覆盖。
  // D7-3B：逐句内联校对（correctionsPayload 非 null=有实际变更，等价抑制在构造点）同属校订信号。
  if (!user) return undefined;
  return textDirty.value || correctionsPayload.value !== null ? `${user}｜人工校订转写` : user;
}

async function save(): Promise<void> {
  const r = row.value;
  if (!r) return;
  busy.value = true;
  try {
    const res = await store.confirm(r.id, {
      keep: true,
      caseId: caseId.value,
      // 未动手改过就不上传（null=未提供）：避免用过期快照静默销毁刚跑完的转写。
      // D7-3A 契约条款 1：correctionsJson 提供且本行有分段时 asrText 让位（后端从有效读重生成）。
      asrText: textDirty.value ? text.value : null,
      // D7-3B：内联校对草稿载荷（Y-A 三规则在构造点已定形；null=未动过，COALESCE 保留存量）
      correctionsJson: correctionsPayload.value,
      note: finalNote(),
    });
    if (res.ok) {
      ElMessage.success(caseId.value ? '已保存并归入案件' : '已保存（未归案）');
      back();
      // 2026-11-06 跨页刷新：保存=keep 确认（含回收箱恢复 discarded→finalized）+ 归案/清案，
      // 案件侧时间轴与通信 tab 都要跟；放 back() 之后＝先回列表（观感不卡），再重取已打开工作区。
      await refreshOpenCaseWorkspace();
    } else ElMessage.error(res.error || '保存失败');
  } finally {
    busy.value = false;
  }
}

async function discard(): Promise<void> {
  const r = row.value;
  if (!r) return;
  try {
    await ElMessageBox.confirm(
      `${discardHint.value}。丢弃后仍可随时在列表里改回「保存」。`,
      '确认标记丢弃',
      { type: 'warning', confirmButtonText: '标记丢弃', cancelButtonText: '再想想' },
    );
  } catch {
    return;
  }
  busy.value = true;
  try {
    const res = await store.confirm(r.id, {
      keep: false,
      caseId: caseId.value,
      asrText: textDirty.value ? text.value : null,
      // 与保存同构：软删不改内容语义，改过的校订照样落库（行仍可改回「保存」）
      correctionsJson: correctionsPayload.value,
      note: finalNote(),
    });
    if (res.ok) {
      ElMessage.success('已标记丢弃');
      back();
      // 2026-11-06 跨页刷新：丢弃行进回收箱，案件时间轴上该录音事件随 keep=0 灰显/出窗，
      // 与 save 同一编排口、同一时序（back 之后重取）。
      await refreshOpenCaseWorkspace();
    } else ElMessage.error(res.error || '操作失败');
  } finally {
    busy.value = false;
  }
}

async function doTranscribe(): Promise<void> {
  const r = row.value;
  if (!r) return;
  // P0-5：legacy 行（有 task_id 但 asr_language 为 null/未知）手动重新转写时，
  // 先确认「将清除旧任务号并按当前设置重新提交，可能产生额外费用」；
  // known mismatch（语种不同但已知）由后端 loadJob 自动清号重排，前端不额外确认。
  const isLegacy = !!r.asr_task_id && !isAsrLanguageSetting(r.asr_language);
  if (isLegacy) {
    try {
      await ElMessageBox.confirm(
        '本条转写任务的语种记录已丢失或无效。将清除旧任务号并按当前设置重新提交，可能产生额外费用。是否继续？',
        '重新转写确认',
        { type: 'warning', confirmButtonText: '重新提交', cancelButtonText: '取消' },
      );
    } catch {
      return; // 用户取消
    }
  }
  busy.value = true;
  try {
    const res = await store.transcribe(r.id, { now: true, forceResubmit: isLegacy });
    if (!res.ok) ElMessage.error(res.error || '转写失败');
    else ElMessage.success('已提交转写，完成后本页会自动刷新');
    const after = store.current;
    if (after && after.asr_text) {
      text.value = after.asr_text;
      originalText.value = after.asr_text;
    }
  } finally {
    busy.value = false;
  }
}

/** 关闭工作区返回列表（保存/丢弃成功也走这里；快照释放由 store 单门负责） */
function back(): void {
  store.closeReviewWorkspace();
}

/**
 * 证据区「打开文件/所在目录」（L-C 评审 P1-1）：openFile 的 {ok,error} 信封不得丢弃——
 * 后端对 failed 行拒 file 放 folder（master_path 证据出口），拒绝原因必须到用户眼前，
 * 与列表页「更多」下拉同口径兜错。
 */
async function openEvidence(mode: 'file' | 'folder'): Promise<void> {
  const r = row.value;
  if (!r) return;
  const res = await store.openFile(r.id, mode);
  if (!res.ok) ElMessage.error(res.error || '打开失败');
}

/* ---------- 小工具（日期格式化走共享 util；secText/fmtBytes 随旧弹窗原样迁移，
   提升进 rendererUtil/format 归后续卫生卡——见报告挂账） ---------- */
function fmtTime(ms: number): string {
  return formatDateTime(ms);
}
function secText(v: number | null | undefined): string {
  if (v == null) return '未知';
  return v >= 60 ? `${Math.floor(v / 60)} 分 ${Math.round(v % 60)} 秒` : `${Math.round(v)} 秒`;
}
function fmtBytes(n: number): string {
  if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${n} B`;
}
async function copy(s: string | null): Promise<void> {
  if (!s) return;
  try {
    await navigator.clipboard.writeText(s);
    ElMessage.success('已复制');
  } catch {
    ElMessage.warning('复制失败，请手动选中');
  }
}
</script>

<style scoped>
/* ===== 全页三段式骨架（原型 .app{grid rows auto 1fr auto} 的等价 flex 实现：
   顶栏/红条固定高，主体吃掉余量；播放条贴主体列底部由时间轴内部实现） ===== */
.crw {
  display: flex;
  flex-direction: column;
  /* app-main 上下各 20px padding（App.vue 恒定），工作区吃满视口剩余高度 */
  height: calc(100vh - 40px);
  min-height: 600px;
}
.crw-top {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 12px;
  background: #fff;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
  font-size: 13px;
}
.crw-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
}
.crw-strong {
  font-weight: 600;
  font-size: 15px;
}
.crw-sub {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
.crw-actions {
  margin-left: auto;
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.crw-splice-tag {
  white-space: normal;
  height: auto;
  line-height: 1.4;
  padding: 1px 6px;
  max-width: 240px;
}
.crw-alert {
  flex: 0 0 auto;
  margin-top: 10px;
}
.crw-body {
  flex: 1;
  min-height: 0;
  display: flex;
  gap: 10px;
  margin-top: 10px;
}
.crw-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.crw-timeline {
  flex: 1;
  min-height: 0;
}
/* B5 无对轨说明横幅（对轨区唯一说明面；导入件恒单声道，非导入件不渲染本行） */
.crw-nodual {
  flex: none;
  margin: 0 0 6px;
  padding: 6px 10px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-light);
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 4px;
}
.crw-empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #fff;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
}
.crw-side {
  flex: 0 0 380px;
  min-width: 380px;
  overflow-y: auto;
  background: #fff;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
  padding: 10px 12px 14px;
  font-size: 13px;
}
.crw-side.is-collapsed {
  display: none;
}
.crw-side h4 {
  margin: 0;
  font-size: 13px;
  color: var(--el-text-color-primary);
}
.crw-h4 {
  border-left: 3px solid var(--el-color-primary);
  padding-left: 6px;
  margin: 14px 0 8px !important;
  font-size: 13px;
  color: var(--el-text-color-primary);
}
.crw-warn {
  color: var(--el-color-danger);
  font-weight: 600;
}
.crw-desc {
  margin-top: 6px;
}
.crw-hash {
  margin-top: 10px;
  padding: 8px 10px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 4px;
}
.crw-hash-head {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  margin-bottom: 4px;
}
.crw-hash-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.crw-sha {
  font-family: Consolas, Menlo, monospace;
  font-size: 11px;
  word-break: break-all;
  color: var(--el-text-color-regular);
}
.crw-path {
  margin-top: 4px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.crw-cov-note {
  color: var(--el-text-color-secondary);
  font-size: 11px;
  margin-top: 2px;
}
.crw-actions-block {
  display: flex;
  gap: 8px;
  margin-top: 8px;
  flex-wrap: wrap;
}
.crw-row-between {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}
.crw-asrmeta {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: 6px;
}
.crw-dirty {
  color: var(--el-color-warning);
  font-weight: 600;
}
.crw-err {
  color: var(--el-color-danger);
  word-break: break-all;
}
/* 通话纪要卡片（视觉语言承旧弹窗 .crd-summary 一族） */
.crw-summary {
  margin: 4px 0 0;
  padding: 10px 12px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
  background: var(--el-fill-color-blank);
}
.crw-summary-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.crw-summary-text {
  margin-top: 8px;
  font-size: 13px;
  line-height: 1.7;
  color: var(--el-text-color-primary);
  /* 纪要可能含换行（模型输出），按段呈现而不是挤成一行 */
  white-space: pre-wrap;
  word-break: break-word;
}
/* 纪要编辑面（D9-1）：文本域尺寸纪律＝矮可读、高不失控。纵向拖拽由 el-input 的
   resize="vertical" 给（与侧栏另两处文本面同参数），这里只补 min/max 与同族排版。 */
.crw-summary-edit {
  margin-top: 8px;
}
.crw-summary-edit :deep(.el-textarea__inner) {
  min-height: 100px;
  max-height: 300px;
  font-family: inherit;
  font-size: 13px;
  line-height: 1.7;
}
.crw-summary-hint {
  margin-top: 4px;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
.crw-summary-fail {
  margin-top: 8px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--el-color-danger);
  word-break: break-all;
}
.crw-summary-skipped {
  margin-top: 8px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--el-text-color-secondary);
}
.crw-edit {
  margin: 8px 0;
}
.crw-edit > summary {
  cursor: pointer;
  font-size: 12px;
  color: #909399;
  margin-bottom: 6px;
}
/* ---------- 采集分段诊断（折叠区；类族随 .crd-splice* 原样迁移改名） ---------- */
.crw-splice {
  margin-top: 10px;
  font-size: 12px;
}
.crw-splice > summary {
  cursor: pointer;
  font-size: 12px;
  color: var(--el-text-color-regular);
  margin-bottom: 6px;
}
.crw-splice-empty {
  padding: 6px 8px;
  border: 1px dashed var(--el-border-color);
  border-radius: 4px;
  font-size: 11.5px;
  line-height: 1.7;
  color: var(--el-text-color-secondary);
}
.crw-splice-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11px;
  table-layout: fixed;
}
.crw-splice-table th,
.crw-splice-table td {
  border: 1px solid var(--el-border-color-lighter);
  padding: 2px 4px;
  text-align: left;
  vertical-align: top;
  word-break: break-word;
}
.crw-splice-table th {
  background: var(--el-fill-color-light);
  font-weight: 600;
  color: var(--el-text-color-regular);
}
/* 段件文件名可长：本格省略、全路径在 title（诊断区是「哪一段」的索引，不是路径枚举） */
.crw-splice-file {
  max-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.crw-splice-note {
  margin-top: 6px;
  font-size: 11px;
  line-height: 1.7;
  color: var(--el-text-color-secondary);
}
/* ---------- 完整性原始账（F-6 折叠区；pre 几何承自 F-3 删净的旧 .cr-integrity pre 死样式，活消费者在此） ---------- */
.crw-integrity-raw {
  margin-top: 10px;
  font-size: 12px;
}
.crw-integrity-raw > summary {
  cursor: pointer;
  font-size: 12px;
  color: var(--el-text-color-regular);
  margin-bottom: 6px;
}
.crw-integrity-raw pre {
  font-size: 11px;
  color: #909399;
  background: #f8f9fb;
  padding: 6px;
  border-radius: 4px;
  max-height: 140px;
  overflow: auto;
  /* 侧栏 380px 窄列：长路径/号码折行比横向滚动条可读（原始账是排障面，字节值本身不改） */
  white-space: pre-wrap;
  word-break: break-all;
}
.crw-decide {
  margin-top: 16px;
  padding-top: 10px;
  border-top: 1px solid var(--el-border-color-lighter);
}
</style>

<!--
  打印出件 · 宿主层（D8-1：T2-1「谁持布局类谁管打印块」纪律随载体迁到这里——
  crw-* 布局链归本文件所有，覆写也归本文件；时间轴不得隔空点名 crw-*）。
  门控沿用 `body.print-timeline` 类：由 CallTranscriptTimeline 的 doPrint 施加、
  printDone 摘除（打印会话唯一标记，施加/摘除单点在 Timeline）。

  与旧弹窗宿主块的差异只有祖先链：旧载体是 el-dialog（teleport 到 body，Timeline 层
  自己释放 overlay 链）；新载体是全页，App 布局链（el-container/el-aside/el-main）
  的 100vh+overflow 裁剪必须由**宿主**（即本块）释放——同一条病，换一个祖先串。
  出件整面的显隐规则仍单点在本块：顶栏/红条/侧栏全部不上纸，正文交还 Timeline 分页规则。
-->
<style>
@media print {
  /* App 布局链释放：100vh 定高与 overflow 滚动容器改文档流，侧栏菜单不上纸
     （EP 结构类点名＝与旧宿主块点名 el-overlay/el-dialog 同一先例口径） */
  body.print-timeline .el-container {
    display: block !important;
    height: auto !important;
    overflow: visible !important;
  }
  body.print-timeline .el-aside {
    display: none !important;
  }
  body.print-timeline .el-main {
    display: block !important;
    height: auto !important;
    overflow: visible !important;
    padding: 0 !important;
  }
  /* 工作区自身几何：三段式改文档流，侧栏整列不出件 */
  body.print-timeline .crw {
    display: block !important;
    height: auto !important;
    min-height: 0 !important;
  }
  body.print-timeline .crw-body {
    display: block !important;
  }
  body.print-timeline .crw-main {
    display: block !important;
    min-height: 0 !important;
  }
  body.print-timeline .crw-top,
  body.print-timeline .crw-alert,
  body.print-timeline .crw-side,
  body.print-timeline .crw-empty,
  /* B5 无对轨横幅＝屏显说明面，不上纸（与完整性原始账同族点名双保险） */
  body.print-timeline .crw-nodual,
  /* 完整性原始账（F-6）打印点名双保险：现居侧栏整列之下本已不上纸，
     显式点名防未来块移出侧栏时悄悄上纸（出件走结构化诊断面即可） */
  body.print-timeline .crw-integrity-raw,
  body.print-timeline .el-loading-mask {
    display: none !important;
  }
  /* 时间轴全高盒释放：正文多长页面就多长，交给 Timeline 层的话轮分页规则 */
  body.print-timeline .crw-timeline {
    height: auto !important;
    min-height: 0 !important;
  }
  /* 删空占位行不上纸（ttl-tomb 类名归 Timeline 子树，但打印出件面的 CSS 统一归本宿主
     非 scoped 块——T2-1 出处纪律：出件整面的显隐规则单点；屏显形态归 scoped）。 */
  body.print-timeline .ttl-tomb {
    display: none !important;
  }
}
</style>
