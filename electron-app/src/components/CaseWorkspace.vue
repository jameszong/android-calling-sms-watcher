<template>
  <div v-loading="store.workspaceLoading" class="ws">
    <!-- ==================== 顶栏（屏 3：整屏替代旧抽屉） ==================== -->
    <div class="ws-topbar">
      <el-button size="small" @click="store.closeWorkspace()">← 案件列表</el-button>
      <span class="crumb">案件 / <b>{{ store.workspace?.case.title || '未命名案件' }}</b></span>
      <div class="spacer"></div>
      <el-button size="small" @click="libraryVisible = true">👤 主体库</el-button>
      <el-button size="small" type="primary" plain :disabled="!numbers.length" @click="openArchivePick">
        📦 生成卷宗
      </el-button>
      <el-button size="small" @click="openFolder">打开文件夹</el-button>
      <el-button v-if="isActive" size="small" type="warning" plain @click="closeDlg.visible = true">结案</el-button>
      <el-button v-else size="small" plain @click="reopenCase">恢复在办</el-button>
    </div>

    <el-alert
      v-if="store.workspaceError"
      type="error"
      :closable="false"
      show-icon
      class="ws-alert"
      :title="store.workspaceError"
    >
      <el-button size="small" type="danger" plain :loading="store.workspaceLoading" @click="store.refreshWorkspace()">
        重试
      </el-button>
    </el-alert>

    <template v-if="store.workspace">
      <!-- ==================== 头部卡（屏 3 注 1：案件与案号分离，三组编辑） ==================== -->
      <el-card shadow="never" class="ws-hdr">
        <div class="hdr-line">
          <!-- 案件名：查看态 / 编辑态（D11-3） -->
          <template v-if="editingField === 'title'">
            <el-input v-model="form.title" size="small" class="hdr-title" @keyup.enter="saveEdit('title')" />
            <el-button size="small" :icon="Check" type="success" link @click="saveEdit('title')" />
            <el-button size="small" :icon="Close" type="danger" link @click="cancelEdit" />
          </template>
          <template v-else>
            <span class="hdr-title-text">{{ form.title || '未命名案件' }}</span>
            <el-button size="small" :icon="EditPen" link @click="startEdit('title')" title="编辑" />
          </template>
          <el-tag size="small" :type="isActive ? 'success' : 'info'">{{ isActive ? '在办' : '已结' }}</el-tag>
          <el-tag v-if="store.workspace.case.close_method" size="small" type="info" effect="plain">
            {{ store.workspace.case.close_method }}结案
          </el-tag>
          <el-tag size="small" type="primary" effect="plain">{{ stageLabel(store.workspace.case.current_stage) }}</el-tag>
        </div>

        <!-- 别名（D12-4：案件名下方灰色小字，可编辑） -->
        <div class="alias-line">
          <template v-if="editingField === 'alias'">
            <el-input v-model="form.alias" size="small" style="flex:1;max-width:300px" placeholder="输入别名" @keyup.enter="saveEdit('alias')" />
            <el-button size="small" :icon="Check" type="success" link @click="saveEdit('alias')" />
            <el-button size="small" :icon="Close" type="danger" link @click="cancelEdit" />
          </template>
          <template v-else>
            <span v-if="form.alias" class="alias-text">{{ form.alias }}</span>
            <el-button size="small" :icon="EditPen" link @click="startEdit('alias')" :title="form.alias ? '编辑别名' : '添加别名'" />
          </template>
        </div>

        <!-- 程序案号区 -->
        <div class="hdr-line">
          <span class="lbl">程序案号：</span>
          <el-tag
            v-for="n in numbers"
            :key="n.id"
            size="small"
            :type="n.is_primary === 1 ? 'primary' : 'info'"
            :effect="n.is_primary === 1 ? 'dark' : 'plain'"
            class="num-tag"
            @click="onNumberTagClick(n)"
          >
            {{ numberTagLabel(n) }}
          </el-tag>
          <el-tag v-if="!numbers.length" size="small" type="info" effect="plain">诉前案件·暂无案号</el-tag>
          <el-button size="small" plain @click="openAddNumber">＋ 添加案号</el-button>
          <el-button size="small" plain :disabled="!numbers.length" @click="openReassign">归属调整</el-button>
        </div>

        <!-- 审理法院区（屏 3 注 3） -->
        <div class="hdr-line">
          <span class="lbl">审理法院：</span>
          <el-tag v-if="currentCourt" size="small">{{ currentCourt.court_name || '—' }}</el-tag>
          <el-tag v-else size="small" type="info" effect="plain">未关联</el-tag>
          <el-tag v-if="currentCourt?.proceeding" size="small" type="info" effect="plain">
            {{ currentCourt.proceeding }}
          </el-tag>
          <span v-if="historyCourts.length" class="mini muted">
            历史：{{ historyCourts.map((c) => c.court_name).join(' → ') }}（移转留痕）
          </span>
          <el-button size="small" plain @click="openCourtDialog">＋ 新建 / 关联法院</el-button>
        </div>

        <!-- 法院电话区（D14-5）：自动提取 + 手动添加的部门电话；未核实橙色提示 -->
        <div class="hdr-line" v-if="currentCourt">
          <span class="lbl">法院电话：</span>
          <template v-if="courtPhones.length">
            <el-tag
              v-for="phone in courtPhones"
              :key="phone.id"
              size="small"
              :type="phoneTagType(phone.verified)"
            >
              {{ phone.normalized_number }}<span v-if="phone.department">{{ phoneDepartmentText(phone.department) }}</span>
              <el-tooltip v-if="!phone.verified" :content="UNVERIFIED_PHONE_TOOLTIP" placement="top">
                <el-icon class="phone-warn"><Warning /></el-icon>
              </el-tooltip>
            </el-tag>
          </template>
          <el-tag v-else size="small" type="info" effect="plain">暂无电话</el-tag>
          <el-button
            v-if="hasUnverifiedPhone(courtPhones)"
            link
            type="warning"
            size="small"
            @click="phoneDlgVisible = true"
          >
            {{ unverifiedCountText(courtPhones) }}
          </el-button>
          <el-button size="small" plain @click="phoneDlgVisible = true">管理电话</el-button>
        </div>

        <!-- 案由 / 我方 / 标的额 / 阶段 双态编辑（D11-3） -->
        <div class="hdr-line form-line">
          <!-- 案由 -->
          <span class="lbl">案由</span>
          <template v-if="editingField === 'cause'">
            <el-input v-model="form.cause" size="small" class="w160" @keyup.enter="saveEdit('cause')" />
            <el-button size="small" :icon="Check" type="success" link @click="saveEdit('cause')" />
            <el-button size="small" :icon="Close" type="danger" link @click="cancelEdit" />
          </template>
          <template v-else>
            <span class="field-val">{{ form.cause || '—' }}</span>
            <el-button size="small" :icon="EditPen" link @click="startEdit('cause')" title="编辑" />
          </template>
          <!-- 我方 -->
          <span class="lbl">我方</span>
          <template v-if="editingField === 'ourRole'">
            <el-input v-model="form.ourRole" size="small" class="w120" @keyup.enter="saveEdit('ourRole')" />
            <el-button size="small" :icon="Check" type="success" link @click="saveEdit('ourRole')" />
            <el-button size="small" :icon="Close" type="danger" link @click="cancelEdit" />
          </template>
          <template v-else>
            <span class="field-val">{{ form.ourRole || '—' }}</span>
            <el-button size="small" :icon="EditPen" link @click="startEdit('ourRole')" title="编辑" />
          </template>
          <!-- 标的额 -->
          <span class="lbl">标的额(元)</span>
          <template v-if="editingField === 'subjectAmount'">
            <el-input-number v-model="form.subjectAmount" size="small" :min="0" :controls="false" class="w120" />
            <el-button size="small" :icon="Check" type="success" link @click="saveEdit('subjectAmount')" />
            <el-button size="small" :icon="Close" type="danger" link @click="cancelEdit" />
          </template>
          <template v-else>
            <span class="field-val">{{ form.subjectAmount != null ? form.subjectAmount : '—' }}</span>
            <el-button size="small" :icon="EditPen" link @click="startEdit('subjectAmount')" title="编辑" />
          </template>
          <!-- 当前阶段 -->
          <span class="lbl">阶段</span>
          <template v-if="editingField === 'stage'">
            <el-select v-model="form.stage" size="small" class="w120">
              <el-option v-for="s in STAGE_OPTIONS" :key="s.value" :label="s.label" :value="s.value" />
            </el-select>
            <el-button size="small" :icon="Check" type="success" link @click="saveEdit('stage')" />
            <el-button size="small" :icon="Close" type="danger" link @click="cancelEdit" />
          </template>
          <template v-else>
            <span class="field-val">{{ stageLabel(ws?.case.current_stage || '') || '—' }}</span>
            <el-button size="small" :icon="EditPen" link @click="startEdit('stage')" title="编辑" />
          </template>
          <el-tooltip content="阶段默认由主案号类型派生；此处手工改过即为你裁定值（换主案号会重新派生）">
            <span class="mini muted">D5 可调</span>
          </el-tooltip>
        </div>
      </el-card>

      <div class="ws-body">
        <!-- ==================== 左列：当事人三组卡 + 卷宗清单卡 ==================== -->
        <div class="ws-left">
          <el-card v-for="grp in partyGroups" :key="grp.side" shadow="never" class="party-card">
            <template #header>
              <div class="pc-head">
                <b>{{ grp.title }}</b>
                <div class="spacer"></div>
                <el-button v-if="grp.side !== 'third_party'" size="small" plain @click="openPartyAdd(grp.side, null)">
                  {{ grp.addLabel }}
                </el-button>
                <template v-else>
                  <el-button size="small" plain @click="openPartyAdd('third_party', 'with_independent_claim')">
                    ＋有独三
                  </el-button>
                  <el-button size="small" plain @click="openPartyAdd('third_party', 'without_independent_claim')">
                    ＋无独三
                  </el-button>
                </template>
              </div>
            </template>
            <div v-if="!grp.rows.length" class="mini muted">暂无——点上方按钮挂载当事人</div>
            <div v-for="m in grp.rows" :key="m.membership_id" class="party-row">
              <div class="pr-line">
                <el-tag size="small" :type="grp.tagType" effect="plain">
                  {{ sideBadgeLabel(m.side, m.third_party_kind, m.side_index) }}
                </el-tag>
                <b class="pr-name">{{ m.party.name }}</b>
                <el-tag v-if="m.party.kind" size="small" type="info" effect="plain">
                  {{ partyKindLabel(m.party.kind) }}
                </el-tag>
                <el-tag v-if="m.exit_status" size="small" type="warning" effect="plain">{{ exitLabel(m.exit_status) }}</el-tag>
                <el-tag v-if="m.sealed === 1" size="small" effect="plain">追加锁定</el-tag>
                <el-tag v-if="m.party.verified" size="small" type="success" effect="plain">已验证</el-tag>
                <el-button v-else size="small" link type="warning" @click="openPartyEdit(m)">补证件号</el-button>
                <div class="spacer"></div>
                <el-button size="small" link type="primary" @click="openPartyEdit(m)">编辑</el-button>
                <el-dropdown v-if="!m.exit_status" trigger="click" @command="(c: string) => exitParty(m, c)">
                  <el-button size="small" link>退出⋯</el-button>
                  <template #dropdown>
                    <el-dropdown-menu>
                      <el-dropdown-item command="withdrawn">标记已退出</el-dropdown-item>
                      <el-dropdown-item command="dismissed">标记被驳回</el-dropdown-item>
                    </el-dropdown-menu>
                  </template>
                </el-dropdown>
              </div>
              <div class="mini pr-contacts">
                <span
                  v-for="c in m.contacts"
                  :key="c.contact_id"
                  class="contact-chip"
                  :class="{ dead: !!c.valid_to }"
                  :title="`${c.label || ''}${c.valid_from ? ' 起 ' + fmtMin(c.valid_from) : ''}${c.valid_to ? ' 止 ' + fmtMin(c.valid_to) : ''}`"
                >
                  ☎ {{ c.number }}<template v-if="c.valid_to">（已失效）</template>
                </span>
                <span v-if="!m.contacts.length" class="muted">未绑号码</span>
              </div>
              <div v-if="m.agents.length" class="mini pr-agents">
                代理人：<span v-for="(a, i) in m.agents" :key="a.party_id">
                  {{ i ? '、' : '' }}{{ a.name }}<template v-if="a.phone">（{{ a.phone }}）</template
                  ><template v-if="a.scope">·{{ agentScopeLabel(a.scope) }}</template>
                </span>
              </div>
              <div v-if="m.party.org_name || m.party.legal_representative" class="mini muted">
                <template v-if="m.party.org_name">主体：{{ m.party.org_name }}</template>
                <template v-if="m.party.legal_representative">· 法定代表人：{{ m.party.legal_representative }}</template>
              </div>
            </div>
          </el-card>

          <!-- 卷宗清单卡（p01–p10 单一出处=主进程 archiveChecklist；✓/缺 = docGroupsByCase 当前选号） -->
          <el-card shadow="never" class="checklist-card">
            <template #header>
              <b>卷宗清单</b>
              <span class="mini muted">（{{ currentNumberLabel || '无案号' }} · 实用版）</span>
            </template>
            <div v-if="!store.currentNumberStr" class="mini muted">诉前案件暂无案号——文书按案号归组，添加案号后显示</div>
            <template v-else>
              <div v-for="it in listItems" :key="it.code" class="cl-row">
                <span class="cl-name" :title="it.code">{{ it.name }}</span>
                <div class="spacer"></div>
                <el-tag v-if="groupCodes.has(it.code)" size="small" type="success" effect="plain">✓ 已有</el-tag>
                <el-tag v-else-if="it.required" size="small" type="danger" effect="plain">缺</el-tag>
                <el-tag v-else size="small" type="info" effect="plain">—</el-tag>
              </div>
            </template>
          </el-card>

          <!-- 本案下一步卡（切片②b）：与工作台「待办与下一步」同一口径两份投影——
               数据取 stores/workbench 的 todo 流，过滤走 workbenchDisplay.todosForCase/suggestionsForCase
               （唯一实现两处共用，不重写一遍）；标题/理由文案随行自带（todoRules 模板），组件零自造。 -->
          <el-card shadow="never" class="next-card">
            <template #header>
              <b>本案下一步</b>
              <span class="mini muted">（{{ caseTodos.length + caseSugs.length }}）</span>
              <div class="spacer"></div>
              <el-button size="small" link type="primary" @click="showNextTodo = true">＋ 新建待办</el-button>
            </template>
            <div v-if="wb.todoError" class="mini" style="color:#f56c6c;">
              待办读取失败：{{ wb.todoError }}
              <el-button size="small" link type="primary" @click="wb.loadTodos()">重试</el-button>
            </div>
            <div v-else-if="!wb.todoLoaded" class="mini muted">加载中…</div>
            <div v-else-if="caseTodos.length + caseSugs.length === 0" class="mini muted">本案暂无待办与建议</div>
            <template v-else>
              <div v-for="t in caseTodos" :key="t.todoKey" class="nx-row">
                <div class="nx-main">
                  <div class="nx-title">
                    {{ t.title }}
                    <el-tag v-if="t.source === 'manual'" size="small" type="info" effect="plain">手动</el-tag>
                    <!-- 防御性分支（②b 收口注记 Tom P2-4）：todo:list 只回 status='open' 行，
                         该徽标与「回到待办」按钮目前不可达；契约若变可直接显示 -->
                    <el-tag v-if="t.status === 'deferred'" size="small" type="warning" effect="plain">已延后</el-tag>
                  </div>
                  <div class="mini muted">
                    <span v-if="t.dueAt" style="color:#e6a23c;">期限 {{ t.dueAt.slice(0, 16) }}</span>
                    <span v-if="t.detail"> {{ t.detail }}</span>
                  </div>
                </div>
                <div class="nx-acts">
                  <el-button v-if="t.source === 'manual' && t.status === 'open'" size="small" type="success" link @click="nextComplete(t)">{{ ACT.complete }}</el-button>
                  <el-button v-if="t.status === 'deferred'" size="small" link @click="nextRestore(t)">{{ ACT.undo }}</el-button>
                  <el-button v-if="t.status === 'open'" size="small" link @click="nextDefer(t)">{{ ACT.defer }}</el-button>
                  <el-button v-if="t.status === 'open'" size="small" link type="info" @click="nextDismiss(t)">{{ ACT.dismiss }}</el-button>
                  <el-button v-if="t.source === 'manual'" size="small" link type="danger" @click="nextDelete(t)">{{ ACT.delete }}</el-button>
                </div>
              </div>
              <div v-for="s in caseSugs" :key="'s' + s.id" class="nx-row">
                <div class="nx-main">
                  <div class="nx-title">
                    <el-tag size="small" type="warning" effect="plain">建议</el-tag>
                    <el-tag size="small" effect="plain">{{ suggestionSubjectLabel(s.subjectKind) }}</el-tag>
                    {{ s.subjectTitle || '（无标题）' }}
                  </div>
                  <div class="mini muted">{{ s.reasons[0] || '' }}</div>
                </div>
                <div class="nx-acts">
                  <el-button size="small" type="primary" link @click="nextAccept(s)">{{ nextNeedsPick(s) ? ACT.pickCase : ACT.accept }}</el-button>
                  <el-button size="small" link type="info" @click="nextDismissSug(s)">{{ ACT.dismiss }}</el-button>
                </div>
              </div>
            </template>
          </el-card>
        </div>

        <!-- ==================== 右列：四标签 ==================== -->
        <div class="ws-right">
          <el-tabs v-model="store.activeTab" class="ws-tabs" @tab-change="onTabChange">
            <el-tab-pane name="timeline">
              <template #label>时间线 <span class="tab-n">{{ store.timeline.length }}</span></template>
              <div class="flt-line">
                <el-radio-group :model-value="store.timelineKind" size="small" @change="onTimelineKind">
                  <el-radio-button v-for="(label, k) in TIMELINE_KIND_LABELS" :key="k" :value="k">{{ label }}</el-radio-button>
                </el-radio-group>
                <el-select
                  :model-value="store.timelineNumber"
                  size="small"
                  class="w170"
                  @change="onTimelineNumber"
                >
                  <el-option label="案号：全部" value="all" />
                  <el-option label="诉前材料（无案号）" value="pre" />
                  <el-option v-for="n in numbers" :key="n.id" :label="numberTagLabel(n)" :value="n.id" />
                </el-select>
              </div>
              <el-timeline v-loading="store.timelineLoading" style="margin-top: 10px">
                <el-timeline-item
                  v-for="(e, i) in store.timeline"
                  :key="`${e.kind}-${e.ref_id}-${i}`"
                  :timestamp="e.at ? fmtMin(e.at) : '未载时间'"
                  :type="timelineKindType(e.kind)"
                  size="normal"
                  hollow
                >
                  <div
                    class="tl-text"
                    :class="{ 'tl-rec': e.kind === 'recording', 'tl-discarded': isTimelineDiscarded(e) }"
                    @click="onTimelineClick(e)"
                  >
                    {{ TIMELINE_KIND_ICONS[e.kind] }} {{ e.text }}
                    <template v-if="e.kind === 'recording'">
                      <el-tag v-if="e.direction" size="small" effect="plain">{{ commDirectionLabel(e.direction) }}</el-tag>
                      <span class="tl-dur">{{ fmtDurationSec(e.bill_duration_sec) }}</span>
                      <el-tag v-if="isTimelineDiscarded(e)" size="small" type="info" effect="plain">已丢弃</el-tag>
                    </template>
                    <el-tag size="small" :effect="e.case_number_id == null ? 'plain' : 'light'" type="info">
                      {{ e.case_number_label }}
                    </el-tag>
                    <el-tag v-if="e.court_name" size="small" effect="plain">{{ e.court_name }}</el-tag>
                    <span v-if="e.kind === 'recording'" class="tl-go">查看 →</span>
                  </div>
                </el-timeline-item>
              </el-timeline>
              <el-alert
                v-if="store.timelineError"
                :title="store.timelineError"
                type="error"
                :closable="false"
                style="margin-top: 10px"
              />
              <el-empty
                v-if="!store.timeline.length && !store.timelineLoading && !store.timelineError"
                description="暂无时间线事件"
                :image-size="60"
              />
            </el-tab-pane>

            <el-tab-pane name="docs">
              <template #label>文书 <span class="tab-n">{{ docTotal }}</span></template>
              <el-empty v-if="!store.currentNumberStr" :image-size="60" description="本案暂无案号——文书按案号归组，先添加案号" />
              <template v-else>
                <!-- D11-4：上传入口（按钮 + 拖拽区） -->
                <div class="doc-upload-bar">
                  <el-button size="small" type="primary" :icon="Upload" @click="pickAndUpload">上传文书</el-button>
                  <span class="mini muted">或将文件拖拽到下方区域</span>
                </div>
                <div
                  class="doc-dropzone"
                  :class="{ 'is-dragover': isDocDragging }"
                  @dragenter.prevent.stop="onDocDragEnter"
                  @dragover.prevent.stop="onDocDragOver"
                  @dragleave.prevent.stop="onDocDragLeave"
                  @drop.prevent.stop="onDocDrop"
                >
                  <span v-if="!isDocDragging">📥 拖拽文件到此处上传（自动关联案号：{{ store.currentNumberStr }}）</span>
                  <span v-else style="color: var(--el-color-primary); font-weight: 600;">松开鼠标上传文件</span>
                </div>
                <el-empty v-if="!store.groups.length && !store.groupsLoading" :image-size="60" description="该案号下暂无文书" />
                <el-collapse v-else v-loading="store.groupsLoading">
                  <el-collapse-item v-for="g in store.groups" :key="g.itemCode" :title="`${g.itemName}（${g.docs.length}）`">
                    <div v-for="d in g.docs" :key="d.id" class="doc-row">
                      <span class="doc-name" :title="d.document_name || ''">📄 {{ d.doc_title || d.document_name }}</span>
                      <el-select
                        :model-value="g.itemCode"
                        size="small"
                        style="width: 170px"
                        @change="(code: string) => onReclassify(d.id, code)"
                      >
                        <el-option v-for="it in listItems" :key="it.code" :label="it.name" :value="it.code" />
                      </el-select>
                      <el-button size="small" link type="primary" @click="locateDoc(d.file_path)">定位</el-button>
                    </div>
                  </el-collapse-item>
                </el-collapse>
              </template>
            </el-tab-pane>

            <el-tab-pane name="comms">
              <template #label>通信 <span class="tab-n">{{ commsTotal }}</span></template>
              <div v-loading="store.commsLoading" class="comms-wrap">
                <template v-if="store.comms">
                  <h4 class="sec-h">通话（{{ store.comms.calls.length }}）</h4>
                  <div v-if="!store.comms.calls.length" class="mini muted">暂无通话记录（绑号/经录音/经法院归案）</div>
                  <div v-for="(r, i) in store.comms.calls" :key="`c${i}`" class="comm-row">
                    <span class="comm-time">{{ fmtMin(str(r, 'time')) }}</span>
                    <span>{{ commDirectionLabel(r.direction) }}</span>
                    <span class="muted">{{ str(r, 'number') }}</span>
                    <span>{{ fmtDurationSec(r.duration) }}</span>
                    <span class="spacer"></span>
                    <!-- ⑩cB：归属徽标序列单一出处 commCallBadges（先判 via_recording、
                         再落 party 空态——派生行出「经录音」不出空徽标/「未绑定」） -->
                    <el-tag v-for="(b, bi) in commCallBadges(r)" :key="bi" size="small" :type="b.type" effect="plain">{{
                      b.text }}</el-tag>
                  </div>

                  <h4 class="sec-h">通话录音（{{ store.comms.recordings.length }}）</h4>
                  <div v-if="!store.comms.recordings.length" class="mini muted">当事人绑号无录音</div>
                  <div v-for="(r, i) in store.comms.recordings" :key="`r${i}`" class="comm-col">
                    <div class="comm-row">
                      <span class="comm-time">{{ epochMsToText(r.call_start_ms) }}</span>
                      <span>{{ commDirectionLabel(r.direction) }}</span>
                      <span class="muted">{{ str(r, 'number') }}</span>
                      <span>{{ fmtDurationSec(r.bill_duration_sec) }}</span>
                      <span class="spacer"></span>
                      <!-- D15-5：经关联引擎归入本案、但号码不在当事人绑号里的录音（法院号码径）。
                           这类行后端不给 party_name（号码不属当事人），故不能沿用下面那颗
                           party tag（会渲染成空标签=假元件），改出「经法院关联」来源标。 -->
                      <el-tag v-if="str(r, 'via_match') === 'true'" size="small" type="primary" effect="plain">
                        经法院关联
                      </el-tag>
                      <el-tag v-else size="small" type="success" effect="plain">{{ str(r, 'party_name') }}</el-tag>
                      <audio
                        v-if="playable(r)"
                        :src="audioSrc(r)"
                        controls
                        preload="none"
                        class="rec-audio"
                        @error="commsAudioFailed[num(r, 'id')] = true"
                      ></audio>
                      <span v-if="!playable(r)" class="mini muted">未封存，不可播</span>
                      <!-- appmedia 404/文件缺失的兜底：点了没反应至少要让人看见原因 -->
                      <span v-else-if="commsAudioFailed[num(r, 'id')]" class="mini muted">播放失败（文件不可读或已移动）</span>
                      <el-button
                        v-if="str(r, 'asr_status') === 'done'"
                        size="small"
                        link
                        type="primary"
                        @click="toggleAsr(num(r, 'id'))"
                      >
                        {{ openedAsr.includes(num(r, 'id')) ? '收起转写' : '查看转写' }}
                      </el-button>
                      <el-button
                        v-else
                        size="small"
                        link
                        type="primary"
                        :disabled="str(r, 'asr_status') === 'queued' || str(r, 'asr_status') === 'running'"
                        :loading="transcribing === num(r, 'id')"
                        @click="doTranscribe(r)"
                      >
                        {{ asrActionLabel(r.asr_status) }}
                      </el-button>
                    </div>
                    <div v-if="str(r, 'asr_status') === 'done' && openedAsr.includes(num(r, 'id'))" class="asr-text">
                      {{ asrTextOf(r) || '（转写为空）' }}
                    </div>
                  </div>

                  <h4 class="sec-h">短信（{{ store.comms.sms.length }}）</h4>
                  <div v-if="!store.comms.sms.length" class="mini muted">无相关短信</div>
                  <div v-for="(r, i) in store.comms.sms" :key="`s${i}`" class="comm-row">
                    <span class="comm-time">{{ fmtMin(str(r, 'time')) }}</span>
                    <span class="muted">{{ str(r, 'number') }}</span>
                    <span class="sms-content" :title="str(r, 'content')">{{ str(r, 'content') }}</span>
                    <span class="spacer"></span>
                    <!-- ⑩c-1B 收口 C-1：法院窗独占行显「经法院（法院名）」（判定唯一出口
                         commRowViaCourt，===true 严判防 str() 串化 false 陷阱）；其余原形态逐字 -->
                    <el-tag size="small" :type="commRowViaCourt(r) ? 'primary' : str(r, 'party_name') ? 'success' : 'info'" effect="plain">
                      {{ commRowViaCourt(r) ? viaCourtLabel(str(r, 'courtName')) : str(r, 'party_name') || '未绑定' }}
                    </el-tag>
                  </div>

                  <h4 class="sec-h">彩信（{{ store.comms.mms.length }}）</h4>
                  <div v-if="!store.comms.mms.length" class="mini muted">无相关彩信</div>
                  <div v-for="(r, i) in store.comms.mms" :key="`m${i}`" class="comm-row">
                    <span class="comm-time">{{ fmtMin(str(r, 'time')) }}</span>
                    <span class="muted">{{ str(r, 'number') }}</span>
                    <span>{{ str(r, 'subject') || '（无标题）' }}</span>
                    <span class="mini muted">附件 {{ num(r, 'attachment_count') }}</span>
                    <span class="spacer"></span>
                    <!-- ⑩c-1B 收口 C-1：同短信段（commRowViaCourt 唯一判定出口） -->
                    <el-tag size="small" :type="commRowViaCourt(r) ? 'primary' : str(r, 'party_name') ? 'success' : 'info'" effect="plain">
                      {{ commRowViaCourt(r) ? viaCourtLabel(str(r, 'courtName')) : str(r, 'party_name') || '未绑定' }}
                    </el-tag>
                  </div>
                </template>
                <el-empty v-else-if="!store.commsLoading" description="通信读取失败" :image-size="60">
                  <el-button size="small" @click="store.loadComms()">重试</el-button>
                </el-empty>
              </div>
            </el-tab-pane>

            <el-tab-pane name="hearings">
              <template #label>开庭 <span class="tab-n">{{ store.hearings.length }}</span></template>
              <div v-loading="store.hearingsLoading">
                <el-empty v-if="!store.hearings.length" description="暂无开庭记录" :image-size="60" />
                <el-card v-for="(h, i) in store.hearings" :key="`h${i}`" shadow="never" class="hearing-card">
                  <div class="comm-row">
                    <b>🕐 {{ h.hearing_time ? fmtMin(String(h.hearing_time)) : '时间待补' }}</b>
                    <span>{{ String(h.court_name ?? '') }}</span>
                    <span class="muted">{{ String(h.hearing_location ?? '') || '地点未知' }}</span>
                    <span class="spacer"></span>
                    <el-tag size="small" effect="plain">{{ hearingNumLabel(h) }}</el-tag>
                    <el-tag v-if="h.source_type" size="small" type="info" effect="plain">
                      {{ String(h.source_type) === 'ai' ? 'AI 识别' : String(h.source_type) === 'manual' ? '手动' : String(h.source_type) }}
                    </el-tag>
                  </div>
                  <div v-if="h.notes" class="mini muted">{{ String(h.notes) }}</div>
                </el-card>
              </div>
            </el-tab-pane>
          </el-tabs>
        </div>
      </div>
    </template>

    <!-- ==================== 对话框 ==================== -->

    <!-- 添加案号（输入→四要素解析预览→冲突/法院待确认提示） -->
    <el-dialog v-model="addNum.visible" title="添加程序案号" width="460px" append-to-body>
      <el-input v-model="addNum.raw" size="small" placeholder="如：（2026）京0105民初2841号" @input="addNum.err = ''" />
      <div v-if="numPreview?.matched" class="parse-prev">
        解析：〔{{ numPreview.year }}〕{{ numPreview.courtCode }} · {{ numPreview.typeCode }} · 第 {{ numPreview.seqNo }} 号
      </div>
      <div v-else-if="numPreview" class="parse-prev bad">未识别为规范案号，确认后会被主进程拒绝</div>
      <el-alert v-if="addNum.err" type="error" :closable="false" show-icon :title="addNum.err" style="margin-top: 8px">
        <el-button v-if="addNum.conflictCaseId != null" size="small" type="danger" plain @click="gotoReassignForConflict">
          打开归属调整
        </el-button>
      </el-alert>
      <template #footer>
        <el-button size="small" @click="addNum.visible = false">取消</el-button>
        <el-button type="primary" size="small" :loading="addNum.busy" @click="submitAddNumber">添加</el-button>
      </template>
    </el-dialog>

    <!-- 案号归属调整（迁他案，写审计） -->
    <el-dialog v-model="reassign.visible" title="案号归属调整" width="520px" append-to-body>
      <el-alert
        type="info"
        :closable="false"
        show-icon
        title="把本案某个程序案号迁到另一案件：迁出/迁入两侧的阶段不自动改，操作写入合并审计日志，可回溯"
        style="margin-bottom: 12px"
      />
      <el-form label-width="86px" size="small">
        <el-form-item label="迁出案号">
          <el-select v-model="reassign.numberId" style="width: 100%" placeholder="选本案案号">
            <el-option v-for="n in numbers" :key="n.id" :label="n.case_number" :value="n.id" />
          </el-select>
        </el-form-item>
        <el-form-item label="目标案件">
          <el-select
            v-model="reassign.targetId"
            filterable
            remote
            reserve-keyword
            :remote-method="searchTarget"
            :loading="reassign.searching"
            placeholder="搜案件名 / 案号 / 法院"
            style="width: 100%"
          >
            <el-option v-for="c in reassign.results" :key="c.id" :label="`${c.title || '未命名'}（#${c.id}）`" :value="c.id">
              <span>{{ c.title || '未命名' }}</span>
              <span class="mini muted" style="margin-left: 8px">
                {{ c.case_numbers[0] ? c.case_numbers[0].case_number : '无案号' }} · 当事人 {{ c.party_summary.plaintiff + c.party_summary.defendant }}
              </span>
            </el-option>
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button size="small" @click="reassign.visible = false">取消</el-button>
        <el-button type="primary" size="small" :loading="reassign.busy" @click="submitReassign">迁移</el-button>
      </template>
    </el-dialog>

    <!-- 新建/关联法院（court:list 搜索 + 行内新建，屏 3 注 3） -->
    <el-dialog v-model="courtDlg.visible" title="变更审理法院（移转留痕，旧法院进历史）" width="520px" append-to-body>
      <el-input v-model="courtDlg.kw" size="small" placeholder="搜索法院名称 / 代字 / 别名" clearable />
      <el-scrollbar max-height="200px" style="margin: 8px 0">
        <div
          v-for="c in courtOptions"
          :key="c.id"
          class="court-pick"
          :class="{ picked: courtDlg.selectedId === c.id }"
          @click="courtDlg.selectedId = c.id"
        >
          <span>{{ c.name }}</span>
          <span class="mini muted">{{ [c.level, c.standard_code, c.region].filter(Boolean).join(' · ') || '—' }}</span>
        </div>
        <div v-if="!courtOptions.length" class="mini muted" style="padding: 8px">
          无匹配法院——下方就地新建
        </div>
      </el-scrollbar>
      <el-divider content-position="left">
        <span class="mini">就地新建</span>
      </el-divider>
      <el-form label-width="70px" size="small" :inline="false">
        <el-form-item label="名称">
          <el-input v-model="courtDlg.newName" placeholder="法院全称" />
        </el-form-item>
        <el-form-item label="级别">
          <el-input v-model="courtDlg.newLevel" placeholder="自由文本（如 基层/中级），可留空" />
        </el-form-item>
        <el-form-item label="代字">
          <el-input v-model="courtDlg.newCode" placeholder="如 京0105（案号〔〕后括号内代码），可留空" />
        </el-form-item>
        <el-form-item label="本次程序">
          <el-input v-model="courtDlg.proceeding" placeholder="如 一审 / 执行，可留空" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button size="small" @click="courtDlg.visible = false">取消</el-button>
        <el-button v-if="courtDlg.selectedId != null" type="primary" size="small" :loading="courtDlg.busy" @click="submitCourtSet">
          关联所选
        </el-button>
        <el-button v-else type="primary" size="small" :loading="courtDlg.busy" @click="submitCourtCreateAndSet">
          新建并关联
        </el-button>
      </template>
    </el-dialog>

    <!-- 结案（选方式） -->
    <el-dialog v-model="closeDlg.visible" title="结案" width="380px" append-to-body>
      <el-form label-width="80px" size="small">
        <el-form-item label="结案方式">
          <el-select v-model="closeDlg.method" style="width: 160px" clearable placeholder="不指定">
            <el-option v-for="m in CLOSE_METHODS" :key="m" :label="m" :value="m" />
          </el-select>
        </el-form-item>
      </el-form>
      <div class="mini muted">结案后仍可「恢复在办」；阶段与案号归属不受影响。</div>
      <template #footer>
        <el-button size="small" @click="closeDlg.visible = false">取消</el-button>
        <el-button type="warning" size="small" @click="submitClose">确认结案</el-button>
      </template>
    </el-dialog>

    <!-- 生成卷宗选号（屏 3 注 2：按案号分别生成） -->
    <el-dialog v-model="archivePick.visible" title="生成卷宗——选程序案号" width="420px" append-to-body>
      <el-select v-model="archivePick.numberId" size="small" style="width: 100%">
        <el-option v-for="n in numbers" :key="n.id" :label="n.case_number" :value="n.id" />
      </el-select>
      <div class="mini muted" style="margin-top: 8px">卷宗材料按该案号归组的文书合并；封面/登记表同口径。</div>
      <template #footer>
        <el-button size="small" @click="archivePick.visible = false">取消</el-button>
        <el-button type="primary" size="small" @click="confirmArchivePick">下一步：清单与生成</el-button>
      </template>
    </el-dialog>

    <ArchiveDialog v-model="showArchive" :case-number="archiveNumber" />
    <CourtPhoneManager
      v-model="phoneDlgVisible"
      :court-id="currentCourt?.court_id ?? null"
      :court-name="currentCourt?.court_name ?? null"
    />
    <CasePartyDialog
      v-model="partyDlg.visible"
      :side="partyDlg.side"
      :third-party-kind="partyDlg.thirdKind"
      :membership="partyDlg.membership"
    />
    <PartyLibraryDialog v-model="libraryVisible" />

    <!-- 本案下一步：新建 / 采纳对话框（与工作台共用组件，两份投影一套实现） -->
    <WorkbenchTodoDialog
      v-model="showNextTodo"
      :preset-case-id="store.currentCaseId"
      :preset-case-title="ws?.case.title ?? null"
    />
    <!-- owner=workbench：本案下一步的建议流取自 wb.suggestions（:636），直采路径亦走 wb.acceptSuggestion -->
    <WorkbenchAcceptDialog v-model="nextAcceptVisible" :suggestion-id="nextAcceptId" owner="workbench" />
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { EditPen, Check, Close, Upload, Warning } from '@element-plus/icons-vue';
import { useCasesStore } from '../stores/cases';
import { useCallRecordingsStore } from '../stores/callRecordings';
import { useDocumentsStore } from '../stores/documents';
// appmedia 协议化（2026-09-22）：URL 形态唯一出处 rendererUtil/mediaUrl，只传 id
import { recordingMediaUrl } from '../rendererUtil/mediaUrl';
// 第五红线：组件不得 import ../db/*（M2 形状由 src/types.d.ts declare global 别名提供，唯一出处 caseDomain/caseNumber）
import type { ChecklistItem } from '../classifier/checklist';
import type { Side } from './caseDisplay';
import {
  CLOSE_METHODS,
  STAGE_OPTIONS,
  agentScopeLabel,
  asrActionLabel,
  commCallBadges,
  commDirectionLabel,
  commRowViaCourt,
  epochMsToText,
  exitLabel,
  fmtDurationSec,
  fmtMin,
  numberTagLabel,
  partyKindLabel,
  recordingPlayable,
  sideBadgeLabel,
  stageLabel,
  TIMELINE_KIND_ICONS,
  TIMELINE_KIND_LABELS,
  timelineKindType,
  viaCourtLabel,
} from './caseDisplay';
import CasePartyDialog from './CasePartyDialog.vue';
import CourtPhoneManager from './CourtPhoneManager.vue';
import {
  UNVERIFIED_PHONE_TOOLTIP,
  hasUnverifiedPhone,
  phoneDepartmentText,
  phoneTagType,
  unverifiedCountText,
} from './courtPhoneDisplay';
import PartyLibraryDialog from './PartyLibraryDialog.vue';
import ArchiveDialog from './ArchiveDialog.vue';
import WorkbenchTodoDialog from './WorkbenchTodoDialog.vue';
import WorkbenchAcceptDialog from './WorkbenchAcceptDialog.vue';
import { useWorkbenchStore } from '../stores/workbench';
import {
  ACT,
  isMultiCandidate,
  suggestionSubjectLabel,
  suggestionsForCase,
  todosForCase,
  type WorkbenchNav,
} from './workbenchDisplay';

// N1：时间线「查看录音」经 CasesPage 冒泡到 App 的导航链（与 DocumentsPage/SmsPage 同形态）
const emit = defineEmits<{ (e: 'navigate', nav: WorkbenchNav): void }>();

const store = useCasesStore();
const recStore = useCallRecordingsStore();
const docStore = useDocumentsStore();
const wb = useWorkbenchStore();

/* ==================== 本案下一步（切片②b：与工作台同口径两份投影，过滤/文案零重写） ==================== */

const caseTodos = computed(() => (store.currentCaseId != null ? todosForCase(wb.todos, store.currentCaseId) : []));
const caseSugs = computed(() => (store.currentCaseId != null ? suggestionsForCase(wb.suggestions, store.currentCaseId) : []));

/** watch 源=原始值 currentCaseId；todo 流仅在未加载过时补拉（工作台可见时已拉则复用，无轮询） */
watch(
  () => store.currentCaseId,
  (id) => {
    if (id != null) void wb.ensureTodos();
  },
  { immediate: true },
);

const showNextTodo = ref(false);
const nextAcceptVisible = ref(false);
const nextAcceptId = ref(0);

function nextGuard(res: { ok: boolean; error?: string }): void {
  if (!res.ok) ElMessage.error(res.error || '操作失败');
}
function nextNeedsPick(s: SuggestionRow): boolean {
  return s.subjectKind === 'court_document' ? isMultiCandidate(s) : s.suggestedCourtId == null;
}
async function nextAccept(s: SuggestionRow): Promise<void> {
  if (nextNeedsPick(s)) {
    nextAcceptId.value = s.id;
    nextAcceptVisible.value = true;
    return;
  }
  nextGuard(await wb.acceptSuggestion(s.id));
}
async function nextDismissSug(s: SuggestionRow): Promise<void> {
  nextGuard(await wb.dismissSuggestion(s.id));
}
async function nextComplete(t: TodoRow): Promise<void> {
  nextGuard(await wb.setTodoStatus(t.todoKey, 'done'));
}
async function nextDefer(t: TodoRow): Promise<void> {
  nextGuard(await wb.setTodoStatus(t.todoKey, 'deferred'));
}
async function nextRestore(t: TodoRow): Promise<void> {
  nextGuard(await wb.setTodoStatus(t.todoKey, 'open'));
}
async function nextDismiss(t: TodoRow): Promise<void> {
  nextGuard(await wb.setTodoStatus(t.todoKey, 'dismissed'));
}
async function nextDelete(t: TodoRow): Promise<void> {
  try {
    await ElMessageBox.confirm(`删除待办「${t.title}」？`, '删除手动待办', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
    });
  } catch {
    return;
  }
  nextGuard(await wb.deleteManual(t.todoKey));
}

/* ==================== 派生读态 ==================== */

const ws = computed(() => store.workspace);
const numbers = computed(() => ws.value?.case_numbers ?? []);
const isActive = computed(() => ws.value?.case.status === 'active');
const currentCourt = computed(() => ws.value?.case_courts.find((c) => c.is_current === 1) ?? null);
const historyCourts = computed(() => (ws.value?.case_courts ?? []).filter((c) => c.is_current !== 1));
const currentNumberLabel = computed(() => {
  const n = numbers.value.find((x) => x.id === store.currentNumberId);
  return n ? numberTagLabel(n) : '';
});

type NumberRow = NonNullable<typeof ws.value>['case_numbers'][number];

/* ==================== 法院电话（D14-5） ==================== */

const phoneDlgVisible = ref(false);
/** 当前法院电话：读 store 缓存（与「管理电话」弹窗、法院库表格同一份，避免三面口径分叉） */
const courtPhones = computed<CourtNumberRow[]>(() => {
  const id = currentCourt.value?.court_id;
  return id == null ? [] : store.courtPhonesByCourt[id] ?? [];
});

/**
 * 法院变化（含切案件、换审理法院）→ 取该法院电话。
 * watch 源＝原始值 court_id（非数组/对象），回调只写 store 缓存不清本组件状态（CLAUDE.md watch 纪律）。
 * immediate：工作区刷新完成后首屏即带电话。
 */
watch(
  () => currentCourt.value?.court_id ?? null,
  (id) => {
    if (id != null) void store.loadCourtPhones(id);
  },
  { immediate: true },
);

/* ==================== 头部内联编辑（D5 阶段覆盖等；保存一律走 store.updateFields→refreshWorkspace） ==================== */

const form = reactive({ title: '', alias: '', cause: '', ourRole: '', subjectAmount: null as number | null, stage: '' });

function syncForm(): void {
  const c = ws.value?.case;
  if (!c) return;
  form.title = c.title ?? '';
  form.alias = c.alias ?? '';
  form.cause = c.cause ?? '';
  form.ourRole = c.our_role ?? '';
  form.subjectAmount = c.subject_amount ?? null;
  form.stage = c.current_stage ?? '';
}

// 源用原始值（caseId）；写回后的同步在 each save 成功后显式 syncForm()（不 watch 新对象——死循环教训）
watch(() => ws.value?.case.id ?? 0, syncForm, { immediate: true });

async function patchAnd(field: Parameters<typeof store.updateFields>[0], okMsg: string): Promise<void> {
  let r: { ok: boolean; error?: string };
  try {
    r = await store.updateFields(field);
  } catch (e) {
    // IPC reject（主进程异常）不得变无反馈的 unhandled rejection（①b 评审 P2）
    r = { ok: false, error: e instanceof Error && e.message ? e.message : '保存失败' };
  }
  if (r.ok) ElMessage.success(okMsg);
  else ElMessage.error(r.error || '保存失败');
  syncForm();
}

/* ==================== 字段双态编辑（D11-3：查看态↔编辑态，同一时刻最多一个字段编辑中） ==================== */

const editingField = ref<string | null>(null);

function startEdit(field: string): void {
  // 将当前值拷入 form（已有 syncForm 维护），切到编辑态
  editingField.value = field;
}
function cancelEdit(): void {
  // 丢弃草稿，恢复原值
  syncForm();
  editingField.value = null;
}
async function saveEdit(field: string): Promise<void> {
  const fieldMap: Record<string, { key: string; label: string }> = {
    title: { key: 'title', label: '案件名已保存' },
    alias: { key: 'alias', label: '别名已保存' },
    cause: { key: 'cause', label: '案由已保存' },
    ourRole: { key: 'our_role', label: '已保存' },
    subjectAmount: { key: 'subject_amount', label: '标的额已保存' },
    stage: { key: 'current_stage', label: '阶段已按你的裁定覆盖（D5）' },
  };
  const cfg = fieldMap[field];
  if (!cfg) return;

  let value: string | number | null;
  switch (field) {
    case 'title': value = form.title.trim() || null; break;
    case 'alias': value = form.alias.trim() || null; break;
    case 'cause': value = form.cause.trim() || null; break;
    case 'ourRole': value = form.ourRole.trim() || null; break;
    case 'subjectAmount': value = typeof form.subjectAmount === 'number' ? form.subjectAmount : null; break;
    case 'stage': value = form.stage || null; break;
    default: return;
  }

  // 值无变化也关闭编辑态
  const cur = (ws.value?.case as Record<string, unknown>)?.[cfg.key] ?? null;
  if (cur === value || (cur === '' && value === null)) {
    editingField.value = null;
    return;
  }

  await patchAnd({ [cfg.key]: value } as Parameters<typeof store.updateFields>[0], cfg.label);
  editingField.value = null;
}

/* ==================== 案号区 ==================== */

async function onNumberTagClick(n: NumberRow): Promise<void> {
  if (n.is_primary === 1) {
    // 已是主案号：点它 = 切文书/清单口径（无写操作）
    await store.selectNumber(n.id);
    return;
  }
  try {
    await ElMessageBox.confirm(
      `将「${n.case_number}」设为主案号？当前阶段会按该案号类型重新派生（你手工改过的阶段值会被覆盖）。`,
      '设为主案号',
      { type: 'warning', confirmButtonText: '设为主案号', cancelButtonText: '取消' },
    );
  } catch {
    return;
  }
  const r = await store.setPrimary(n.id);
  if (r.ok) {
    ElMessage.success('主案号已切换');
    syncForm();
  } else {
    ElMessage.error(r.error || '设置失败');
  }
}

const addNum = reactive({
  visible: false,
  raw: '',
  err: '',
  conflictCaseId: null as number | null,
  busy: false,
});
const numPreview = ref<CaseNumberParts | null>(null);
let parseSeq = 0;
// 解析预览走主进程唯一出处（IPC 由 store 转发，组件零直调）；序号防快速输入竞态
watch(
  () => addNum.raw.trim(),
  async (t) => {
    const seq = ++parseSeq;
    if (!t) {
      numPreview.value = null;
      return;
    }
    try {
      const p = await store.parseNumberPreview(t);
      if (seq === parseSeq) numPreview.value = p;
    } catch {
      // 解析 IPC reject 时预览置空（提交时 addNumber 会给出真实错误）（①b 评审 P2）
      if (seq === parseSeq) numPreview.value = null;
    }
  },
);
function openAddNumber(): void {
  addNum.raw = '';
  numPreview.value = null;
  addNum.err = '';
  addNum.conflictCaseId = null;
  addNum.visible = true;
}

async function submitAddNumber(): Promise<void> {
  const raw = addNum.raw.trim();
  if (!raw) return;
  addNum.busy = true;
  try {
    const r = await store.addNumber(raw);
    if (!r.ok) {
      addNum.err = r.error || '添加失败';
      addNum.conflictCaseId = r.conflictCaseId ?? null;
      return;
    }
    addNum.visible = false;
    ElMessage.success('案号已添加');
    if (r.courtPending) {
      ElMessage.info('该案号法院代字未在主数据中识别——请在「审理法院」区确认/关联法院');
    }
    syncForm();
  } finally {
    addNum.busy = false;
  }
}

function gotoReassignForConflict(): void {
  addNum.visible = false;
  openReassign();
}

const reassign = reactive({
  visible: false,
  numberId: null as number | null,
  targetId: null as number | null,
  results: [] as CaseListRowV2[],
  searching: false,
  busy: false,
});

function openReassign(): void {
  reassign.numberId = numbers.value.find((n) => n.is_primary === 1)?.id ?? numbers.value[0]?.id ?? null;
  reassign.targetId = null;
  reassign.results = [];
  reassign.visible = true;
  void searchTarget('');
}

async function searchTarget(kw: string): Promise<void> {
  reassign.searching = true;
  try {
    reassign.results = await store.searchCasesForReassign(kw);
  } finally {
    reassign.searching = false;
  }
}

async function submitReassign(): Promise<void> {
  if (reassign.numberId == null || reassign.targetId == null) {
    ElMessage.warning('请同时选择迁出案号与目标案件');
    return;
  }
  try {
    await ElMessageBox.confirm('案号将迁往目标案件并写入审计日志，本案如失去主案号会回到「诉前」状态。确认迁移？', '归属调整', {
      type: 'warning',
    });
  } catch {
    return;
  }
  reassign.busy = true;
  try {
    const r = await store.reassignNumber(reassign.numberId, reassign.targetId);
    if (r.ok) {
      ElMessage.success('案号已迁移');
      reassign.visible = false;
      syncForm();
    } else {
      ElMessage.error(r.error || '迁移失败');
    }
  } finally {
    reassign.busy = false;
  }
}

/* ==================== 法院区（屏 3 注 3） ==================== */

const courtDlg = reactive({
  visible: false,
  kw: '',
  selectedId: null as number | null,
  proceeding: '',
  newName: '',
  newLevel: '',
  newCode: '',
  busy: false,
});
const courtOptions = computed(() => {
  const kw = courtDlg.kw.trim();
  const list = store.courts;
  if (!kw) return list.slice(0, 30);
  return list.filter((c) => c.name.includes(kw) || c.aliases.includes(kw) || (c.standard_code || '').includes(kw)).slice(0, 30);
});

async function openCourtDialog(): Promise<void> {
  courtDlg.kw = '';
  courtDlg.selectedId = null;
  courtDlg.proceeding = '';
  courtDlg.newName = '';
  courtDlg.newLevel = '';
  courtDlg.newCode = '';
  courtDlg.visible = true;
  await store.loadCourts();
}

async function submitCourtSet(): Promise<void> {
  if (courtDlg.selectedId == null) return;
  courtDlg.busy = true;
  try {
    const r = await store.courtSet(courtDlg.selectedId, courtDlg.proceeding.trim() || null);
    finishCourt(r.ok, r.error);
  } finally {
    courtDlg.busy = false;
  }
}

async function submitCourtCreateAndSet(): Promise<void> {
  const name = courtDlg.newName.trim();
  if (!name) {
    ElMessage.warning('请填写法院名称');
    return;
  }
  courtDlg.busy = true;
  try {
    const saved = await store.courtSave({
      name,
      level: courtDlg.newLevel.trim() || null,
      standardCode: courtDlg.newCode.trim() || null,
    });
    if (!saved.ok || saved.courtId == null) {
      ElMessage.error(saved.error || '新建法院失败');
      return;
    }
    const r = await store.courtSet(saved.courtId, courtDlg.proceeding.trim() || null);
    finishCourt(r.ok, r.error);
  } finally {
    courtDlg.busy = false;
  }
}

function finishCourt(ok: boolean, error?: string): void {
  if (ok) {
    ElMessage.success('审理法院已移转（旧法院留在历史）');
    courtDlg.visible = false;
  } else {
    ElMessage.error(error || '操作失败');
  }
}

/* ==================== 案件级操作 ==================== */

const closeDlg = reactive({ visible: false, method: '判决' });

async function submitClose(): Promise<void> {
  const r = await store.closeWithMethod(closeDlg.method || null);
  if (r.ok) {
    ElMessage.success('已结案');
    closeDlg.visible = false;
    syncForm();
  } else {
    ElMessage.error(r.error || '操作失败');
  }
}

async function reopenCase(): Promise<void> {
  const r = await store.reopen();
  if (r.ok) {
    ElMessage.success('已恢复在办');
    syncForm();
  } else {
    ElMessage.error(r.error || '操作失败');
  }
}

async function openFolder(): Promise<void> {
  const p = ws.value?.case.folder_path;
  if (p) {
    const r = await store.openLocalFolder(p);
    if (r && !r.success) ElMessage.warning(r.error || '打开失败');
  } else {
    await store.openDownloadDir();
  }
}

const archivePick = reactive({ visible: false, numberId: null as number | null });
const showArchive = ref(false);
const archiveNumber = ref('');

function openArchivePick(): void {
  // 卡 §6.1：默认当前筛选（currentNumberId），缺省回退主案号（①b 评审 P2）
  archivePick.numberId =
    store.currentNumberId ?? numbers.value.find((n) => n.is_primary === 1)?.id ?? numbers.value[0]?.id ?? null;
  archivePick.visible = true;
}

function confirmArchivePick(): void {
  const n = numbers.value.find((x) => x.id === archivePick.numberId);
  if (!n) {
    ElMessage.warning('请选择案号');
    return;
  }
  archiveNumber.value = n.case_number;
  archivePick.visible = false;
  showArchive.value = true;
}

/* ==================== 当事人三组卡 ==================== */

interface PartyGroup {
  side: Side;
  title: string;
  addLabel: string;
  tagType: 'primary' | 'danger' | 'warning';
  rows: PartyMembershipRow[];
}

const partyGroups = computed<PartyGroup[]>(() => {
  const p = ws.value?.parties;
  return [
    { side: 'plaintiff', title: '原告方', addLabel: '＋原告', tagType: 'primary', rows: p?.plaintiff ?? [] },
    { side: 'defendant', title: '被告方', addLabel: '＋追加被告', tagType: 'danger', rows: p?.defendant ?? [] },
    { side: 'third_party', title: '第三人', addLabel: '＋第三人', tagType: 'warning', rows: p?.third_party ?? [] },
  ];
});

const libraryVisible = ref(false);

const partyDlg = reactive({
  visible: false,
  side: 'plaintiff' as Side,
  thirdKind: null as string | null,
  membership: null as PartyMembershipRow | null,
});

function openPartyAdd(side: Side, thirdKind: string | null): void {
  partyDlg.side = side;
  partyDlg.thirdKind = thirdKind;
  partyDlg.membership = null;
  partyDlg.visible = true;
}

function openPartyEdit(m: PartyMembershipRow): void {
  partyDlg.side = m.side as Side;
  partyDlg.thirdKind = m.third_party_kind;
  partyDlg.membership = m;
  partyDlg.visible = true;
}

async function exitParty(m: PartyMembershipRow, cmd: string | number | object): Promise<void> {
  const status = String(cmd) === 'dismissed' ? 'dismissed' : 'withdrawn';
  const r = await store.partyExit(m.membership_id, status);
  if (r.ok) ElMessage.success('已标记' + (status === 'withdrawn' ? '退出' : '被驳回'));
  else ElMessage.error(r.error || '操作失败');
}

/* ==================== 卷宗清单卡 / 文书 tab ==================== */

const checklistAll = ref<ChecklistItem[]>([]);
const listItems = computed(() => checklistAll.value.filter((c) => !c.generated));
const groupCodes = computed(() => new Set(store.groups.map((g) => g.itemCode)));
const docTotal = computed(() => store.groups.reduce((s, g) => s + g.docs.length, 0));

store.loadChecklist('practical').then((l) => {
  checklistAll.value = l;
});

async function onReclassify(docId: number, code: string): Promise<void> {
  await store.reclassify(docId, code);
  ElMessage.success('已记住此分类规则，下次同类文件自动归对');
}

async function locateDoc(p: string | null): Promise<void> {
  if (!p) {
    ElMessage.warning('该记录无文件路径');
    return;
  }
  await store.openLocalFile(p);
}

/* ==================== D11-4：文书上传（拖拽 + 文件选择器） ==================== */

const isDocDragging = ref(false);
const docUploadBusy = ref(false);

function onDocDragEnter(): void { isDocDragging.value = true; }
function onDocDragOver(): void { isDocDragging.value = true; }
function onDocDragLeave(e: DragEvent): void {
  if (!e.currentTarget || !(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node | null)) {
    isDocDragging.value = false;
  }
}
async function onDocDrop(e: DragEvent): Promise<void> {
  isDocDragging.value = false;
  const files = Array.from(e.dataTransfer?.files || []);
  if (files.length === 0) return;
  const paths = files.map((f) => (f as unknown as { path?: string }).path || '').filter(Boolean);
  if (paths.length === 0) {
    ElMessage.warning('拖拽上传失败：未能读取文件路径');
    return;
  }
  await doUpload(paths);
}
async function pickAndUpload(): Promise<void> {
  const r = await docStore.pickFiles();
  if (r.error) { ElMessage.error(r.error); return; }
  if (!r.paths || r.paths.length === 0) return;
  await doUpload(r.paths);
}
async function doUpload(paths: string[]): Promise<void> {
  if (docUploadBusy.value) return;
  docUploadBusy.value = true;
  try {
    const items = paths.map((p) => ({ sourcePath: p, caseNumber: store.currentNumberStr }));
    const r = await docStore.upload(items);
    if (!r.ok) {
      ElMessage.error(r.error || '上传失败');
      return;
    }
    ElMessage.success(`已上传 ${paths.length} 个文件`);
    await store.loadGroups(); // 刷新文书列表
  } finally {
    docUploadBusy.value = false;
  }
}

/* ==================== 时间线筛选 ==================== */

function onTimelineKind(v: string | number | boolean | undefined): void {
  void store.setTimelineKind(
    (v ?? '') as '' | 'document' | 'hearing' | 'sms' | 'court_phone' | 'recording' | 'case_created',
  );
}

/** recording 事实仍上轴，仅呈现弱化（不过滤）；判据与时间线契约同源（status/keep_decision） */
function isTimelineDiscarded(e: TimelineEventV2): boolean {
  return e.recording_status === 'discarded' || e.keep_decision === 0;
}

/** 仅 recording 可点（其它 kind 无导航目的地＝不造死链；无指针样式＝无可点外观） */
function onTimelineClick(e: TimelineEventV2): void {
  if (e.kind !== 'recording') return;
  emit('navigate', { tab: 'call-recordings', recordingId: e.ref_id });
}
function onTimelineNumber(v: unknown): void {
  void store.setTimelineNumber(v as 'all' | 'pre' | number);
}

/* ==================== 通信 tab ==================== */

const commsTotal = computed(() => {
  const c = store.comms;
  return c ? c.calls.length + c.sms.length + c.mms.length + c.recordings.length : 0;
});

const str = (r: Record<string, unknown>, k: string): string => String(r[k] ?? '');
const num = (r: Record<string, unknown>, k: string): number => Number(r[k] ?? 0);
const playable = (r: Record<string, unknown>): boolean => recordingPlayable(r);
const audioSrc = (r: Record<string, unknown>): string => recordingMediaUrl(num(r, 'id'));

/** 行内播放失败标记（audio error 事件）；comms 重载（src 随之变化）即整体复位 */
const commsAudioFailed = reactive<Record<number, boolean>>({});
watch(
  () => store.comms,
  () => {
    for (const k of Object.keys(commsAudioFailed)) delete commsAudioFailed[Number(k)];
  },
);

const openedAsr = ref<number[]>([]);
const transcribing = ref(0);
/**
 * 展开行的转写全文（任务 D：`callAudio:list` 投影不再带 asr_text，
 * 经 D15-5 归并进来的录音行只有投影字段）。
 *
 * 取数单源＝store.loadAsrText（`callAudio:getAsrText`）；本表只缓存已展开过的行，
 * 折叠不清（同一行反复展开不重复请求）。来自 `getCaseComms` 绑号窗的行**自带**
 * asr_text（那是后端 comms 投影，不走列表通道），故优先用行内值、缺失才补读——
 * 两条来源同一呈现位，不产生第二套判定。
 */
const asrFullText = reactive<Record<number, string>>({});

function asrTextOf(r: Record<string, unknown>): string {
  const id = num(r, 'id');
  const inline = r.asr_text;
  if (typeof inline === 'string' && inline) return inline;
  return asrFullText[id] ?? '';
}

function toggleAsr(id: number): void {
  const i = openedAsr.value.indexOf(id);
  if (i >= 0) {
    openedAsr.value.splice(i, 1);
    return;
  }
  openedAsr.value.push(id);
  // 首次展开才补读全文（列表投影无 asr_text）；失败静默——呈现为「转写为空」，
  // 与真正空转写同一空态，不额外造错误面。
  if (asrFullText[id] === undefined) {
    void recStore.loadAsrText(id).then((res) => {
      asrFullText[id] = res.ok ? res.asrText : '';
    });
  }
}

async function doTranscribe(r: Record<string, unknown>): Promise<void> {
  const id = num(r, 'id');
  transcribing.value = id;
  try {
    const res = await recStore.transcribe(id, { now: true });
    // 转写完成后旧缓存必然过期：删键 ⇒ 下次展开重新补读（不在这里预取，
    // 展开动作才是「要全文」的唯一触发点）。
    delete asrFullText[id];
    if (res.ok) {
      ElMessage.success('转写完成');
      if (!openedAsr.value.includes(id)) openedAsr.value.push(id);
      await store.loadComms();
      // 转写完成即已展开：补读一次，否则展开态停在空文本上
      const after = await recStore.loadAsrText(id);
      asrFullText[id] = after.ok ? after.asrText : '';
    } else {
      ElMessage.error(res.error || '转写失败');
      await store.loadComms(); // 拉回最新 asr_status（排队/失败都有状态）
    }
  } finally {
    transcribing.value = 0;
  }
}

/* ==================== 开庭 tab ==================== */

function hearingNumLabel(h: Record<string, unknown>): string {
  const cnid = h.case_number_id;
  if (typeof cnid === 'number') {
    const n = numbers.value.find((x) => x.id === cnid);
    if (n) return numberTagLabel(n);
  }
  const s = String(h.case_number ?? '').trim();
  return s || '诉前';
}

/* ==================== 标签页取数 ==================== */

// 切 tab 由 el-tabs @tab-change 显式驱动（仅用户交互触发）；openWorkspace 的显式加载保留——
// 同 tab 复用重开（关窗前 activeTab 已停在 comms/hearings）时本事件不触发，靠显式加载防上一案件旧数据
// （①b 评审 P2：原 watch 与 openWorkspace 显式加载对同一数据双取一次 IPC）
function onTabChange(t: string | number): void {
  if (t === 'comms') void store.loadComms();
  if (t === 'hearings') void store.loadHearings();
}
</script>

<style scoped>
/* D11-3: 字段查看态文本样式 */
.hdr-title-text {
  font-size: 15px;
  font-weight: 600;
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* D12-4: 别名（案件名下方灰色小字） */
.alias-line {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 2px;
  margin-bottom: 4px;
}
.alias-text {
  font-size: 12px;
  color: #909399;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 400px;
}
.field-val {
  font-size: 13px;
  color: #303133;
  min-width: 40px;
}
.form-line .field-val {
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* D11-4: 文书上传区样式 */
.doc-upload-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 8px;
}
.doc-dropzone {
  border: 2px dashed #dcdfe6;
  border-radius: 6px;
  padding: 12px;
  text-align: center;
  color: #909399;
  font-size: 13px;
  margin-bottom: 12px;
  transition: border-color 0.15s, background 0.15s;
}
.doc-dropzone.is-dragover {
  border-color: #409eff;
  background: #ecf5ff;
}

.ws-topbar {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
}
.crumb {
  font-size: 13px;
  color: #606266;
}
.ws-alert {
  margin-bottom: 10px;
}
.ws-hdr {
  margin-bottom: 12px;
}
.hdr-line {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.hdr-line:last-child {
  margin-bottom: 0;
}
.hdr-title {
  width: 320px;
  font-weight: 600;
}
.hdr-title :deep(input) {
  font-weight: 600;
  font-size: 15px;
}
.lbl {
  font-size: 12px;
  color: #909399;
  white-space: nowrap;
}
/* D14-5：未核实电话的警示图标（el-tag 内行内图标与文字基线对齐） */
.phone-warn {
  margin-left: 4px;
  vertical-align: -2px;
  color: #e6a23c;
  cursor: help;
}
.form-line {
  border-top: 1px dashed #ebeef5;
  padding-top: 8px;
}
.w120 {
  width: 120px;
}
.w160 {
  width: 160px;
}
.w170 {
  width: 170px;
}
.num-tag {
  cursor: pointer;
}
.spacer {
  flex: 1;
}
.ws-body {
  display: flex;
  gap: 12px;
  align-items: flex-start;
}
.ws-left {
  width: 380px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.ws-right {
  flex: 1;
  min-width: 0;
}
.party-card :deep(.el-card__header) {
  padding: 8px 12px;
}
.party-card :deep(.el-card__body) {
  padding: 8px 12px;
}
.pc-head {
  display: flex;
  align-items: center;
  gap: 8px;
}
.party-row {
  padding: 6px 0;
  border-bottom: 1px dashed #f0f0f0;
}
.party-row:last-child {
  border-bottom: none;
}
.pr-line {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.pr-name {
  font-size: 13px;
}
.pr-contacts,
.pr-agents {
  margin-top: 3px;
}
.contact-chip {
  margin-right: 8px;
}
.contact-chip.dead {
  text-decoration: line-through;
  color: #c0c4cc;
}
.cl-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 3px 0;
  font-size: 13px;
}
/* 本案下一步卡（②b） */
.next-card :deep(.el-card__header) {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.nx-row {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 8px;
  padding: 6px 0;
  border-bottom: 1px dashed #f0f0f0;
}
.nx-row:last-child {
  border-bottom: none;
}
.nx-main {
  min-width: 0;
  flex: 1;
}
.nx-title {
  font-size: 13px;
  color: #303133;
}
.nx-acts {
  white-space: nowrap;
  display: flex;
  align-items: center;
}
.cl-name {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ws-tabs {
  background: #fff;
  padding: 0 12px 12px;
  border: 1px solid #ebeef5;
  border-radius: 4px;
}
.tab-n {
  color: #909399;
  font-size: 11px;
}
.flt-line {
  display: flex;
  gap: 10px;
  align-items: center;
  flex-wrap: wrap;
}
.tl-text {
  display: flex;
  gap: 6px;
  align-items: center;
  flex-wrap: wrap;
  font-size: 13px;
}
/* N1：仅 recording 行可点（其它 kind 不加此类=无可点外观） */
.tl-text.tl-rec {
  cursor: pointer;
}
.tl-text.tl-rec:hover {
  color: var(--el-color-primary);
}
/* discarded / keep_decision=0：事实仍上轴，呈现收敛弱化 */
.tl-text.tl-discarded {
  opacity: 0.55;
}
.tl-dur {
  color: var(--el-text-color-secondary);
}
.tl-go {
  color: var(--el-color-primary);
  white-space: nowrap;
}
.doc-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 0;
}
.doc-name {
  flex: 1;
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.comms-wrap {
  min-height: 120px;
}
.sec-h {
  margin: 14px 0 6px;
  font-size: 13px;
  color: #303133;
}
.comm-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  padding: 3px 0;
  border-bottom: 1px dashed #f5f5f5;
  flex-wrap: wrap;
}
.comm-col {
  border-bottom: 1px dashed #f5f5f5;
}
.comm-time {
  color: #909399;
  white-space: nowrap;
}
.sms-content {
  flex: 1;
  min-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.rec-audio {
  height: 28px;
  width: 260px;
}
.asr-text {
  font-size: 12px;
  color: #606266;
  background: #fafafa;
  border-radius: 4px;
  padding: 6px 8px;
  margin: 2px 0 6px;
  white-space: pre-wrap;
}
.hearing-card {
  margin-bottom: 8px;
}
.hearing-card :deep(.el-card__body) {
  padding: 8px 12px;
}
.parse-prev {
  margin-top: 8px;
  font-size: 12px;
  color: #67c23a;
}
.parse-prev.bad {
  color: #f56c6c;
}
.warn-text {
  color: #e6a23c;
}
.court-pick {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  padding: 6px 8px;
  cursor: pointer;
  font-size: 13px;
  border-radius: 4px;
}
.court-pick:hover {
  background: #f5f7fa;
}
.court-pick.picked {
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary);
}
.mini {
  font-size: 12px;
}
.muted {
  color: #909399;
}
@media (max-width: 1100px) {
  .ws-body {
    flex-direction: column;
  }
  .ws-left {
    width: 100%;
  }
}
</style>
