<template>
  <el-container class="app-container">
    <!-- Sidebar -->
    <el-aside width="200px" class="app-aside">
      <div class="app-logo">
        <h3>Android Monitor</h3>
      </div>
      <el-menu :default-active="activeTab" @select="onMenuSelect" class="app-menu" :default-openeds="settingsOpen">
        <el-menu-item index="dashboard">
          <span>🏠 首页</span>
        </el-menu-item>
        <el-menu-item index="calls">
          <span>📞 通话记录</span>
        </el-menu-item>
        <el-menu-item index="call-recordings">
          <span>🎙️ 通话录音</span>
        </el-menu-item>
        <el-menu-item index="sms">
          <span>💬 短信记录</span>
        </el-menu-item>
        <el-menu-item index="mms">
          <span>📷 彩信记录</span>
        </el-menu-item>
        <el-menu-item index="court-docs">
          <span>⚖️ 法院文书</span>
        </el-menu-item>
        <el-menu-item index="cases">
          <span>📁 案件</span>
        </el-menu-item>
        <el-menu-item index="batch-download">
          <span>📥 批量下载</span>
        </el-menu-item>
        <el-menu-item index="court-calendar">
          <span>📅 开庭日历</span>
        </el-menu-item>
        <el-sub-menu index="settings-group">
          <template #title><span>⚙️ 设置</span></template>
          <el-menu-item index="devices"><span>📱 设备管理</span></el-menu-item>
          <el-menu-item index="rules"><span>📋 转发规则</span></el-menu-item>
          <el-menu-item index="settings"><span>⚙️ 推送设置</span></el-menu-item>
          <el-menu-item index="ai-config"><span>🤖 AI配置</span></el-menu-item>
          <el-menu-item index="call-audio-settings"><span>🎙️ 录音设置</span></el-menu-item>
        </el-sub-menu>
      </el-menu>
    </el-aside>

    <!-- Main Content -->
    <el-main class="app-main">

      <!-- ===== 首页仪表盘 ===== -->
      <div v-show="activeTab === 'dashboard'">
        <div class="page-header">
          <h2>仪表盘</h2>
          <span style="color:#909399;font-size:13px;">{{ todayStr }}</span>
        </div>

        <!-- 统计卡片 -->
        <div class="dash-stats">
          <el-card class="dash-stat" shadow="hover" body-style="padding:16px;" @click="activeTab = 'calls'">
            <div class="dash-stat-icon" style="background:#ecf5ff;color:#409eff;">📞</div>
            <div class="dash-stat-body">
              <div class="dash-stat-value">{{ dash.calls }}</div>
              <div class="dash-stat-label">通话记录</div>
            </div>
          </el-card>
          <el-card class="dash-stat" shadow="hover" body-style="padding:16px;" @click="activeTab = 'sms'">
            <div class="dash-stat-icon" style="background:#f0f9eb;color:#67c23a;">💬</div>
            <div class="dash-stat-body">
              <div class="dash-stat-value">{{ dash.sms }}</div>
              <div class="dash-stat-label">短信记录</div>
            </div>
          </el-card>
          <el-card class="dash-stat" shadow="hover" body-style="padding:16px;" @click="activeTab = 'mms'">
            <div class="dash-stat-icon" style="background:#fdf6ec;color:#e6a23c;">📷</div>
            <div class="dash-stat-body">
              <div class="dash-stat-value">{{ dash.mms }}</div>
              <div class="dash-stat-label">彩信记录</div>
            </div>
          </el-card>
          <el-card class="dash-stat" shadow="hover" body-style="padding:16px;" @click="activeTab = 'court-docs'">
            <div class="dash-stat-icon" style="background:#f4f4f5;color:#909399;">⚖️</div>
            <div class="dash-stat-body">
              <div class="dash-stat-value">{{ dash.docs }}</div>
              <div class="dash-stat-label">法院文书</div>
            </div>
          </el-card>
          <el-card class="dash-stat" shadow="hover" body-style="padding:16px;" @click="activeTab = 'court-calendar'">
            <div class="dash-stat-icon" style="background:#fef0f0;color:#f56c6c;">📅</div>
            <div class="dash-stat-body">
              <div class="dash-stat-value">{{ dash.hearings }}</div>
              <div class="dash-stat-label">开庭安排</div>
            </div>
          </el-card>
        </div>

        <!-- 通话录音待处理卡（数据与动作全在组件/store 内，此处只挂载与跳转） -->
        <CallRecordingHomeCard
          :visible="activeTab === 'dashboard'"
          @navigate="activeTab = 'call-recordings'"
          @settings="activeTab = 'call-audio-settings'"
        />

        <!-- 主内容区 -->
        <div style="display:flex;gap:16px;margin-top:16px;align-items:flex-start;">
          <div style="flex:1.4;min-width:0;">
            <el-card shadow="never">
              <template #header>
                <div class="dash-card-header">
                  <span>近期开庭</span>
                  <el-button size="small" link type="primary" @click="activeTab = 'court-calendar'">查看全部 →</el-button>
                </div>
              </template>
              <div v-if="dash.upcomingHearings.length === 0" style="color:#909399;text-align:center;padding:24px 0;">
                近期暂无开庭安排
              </div>
              <div v-for="h in dash.upcomingHearings" :key="h.id" class="dash-hearing-item">
                <div class="dash-hearing-date">
                  <div class="dash-hearing-month">{{ hearingMonthDay(h.hearing_time) }}</div>
                  <div class="dash-hearing-week">{{ hearingWeekday(h.hearing_time) }}</div>
                </div>
                <div class="dash-hearing-main">
                  <div class="dash-hearing-title">{{ h.court_name }} · {{ h.case_number }}</div>
                  <div class="dash-hearing-sub">📍 {{ h.hearing_location || '地点待定' }} · {{ hearingClock(h.hearing_time) }}</div>
                </div>
                <el-tag size="small" :type="hearingDaysUntil(h.hearing_time) <= 1 ? 'danger' : 'warning'">
                  {{ hearingDaysLabel(h.hearing_time) }}
                </el-tag>
              </div>
            </el-card>

            <el-card shadow="never" style="margin-top:16px;">
              <template #header>
                <div class="dash-card-header">
                  <span>最近下载的法院文书</span>
                  <el-button size="small" link type="primary" @click="activeTab = 'court-docs'">查看全部 →</el-button>
                </div>
              </template>
              <div v-if="dash.recentDocs.length === 0" style="color:#909399;text-align:center;padding:24px 0;">
                暂无下载记录
              </div>
              <div v-for="d in dash.recentDocs" :key="d.id" class="dash-doc-item">
                <div class="dash-doc-icon">📄</div>
                <div class="dash-doc-main">
                  <div class="dash-doc-name">{{ d.document_name }}</div>
                  <div class="dash-doc-sub">{{ d.case_number || '未识别案号' }} · {{ (d.file_size / 1024).toFixed(1) }} KB · {{ formatTime(d.download_time) }}</div>
                </div>
                <el-button size="small" @click="openCourtDocFile(d)">打开</el-button>
              </div>
            </el-card>
          </div>

          <div style="flex:1;min-width:0;">
            <el-card shadow="never">
              <template #header><span>设备状态</span></template>
              <!-- T4：仪表盘按物理设备折叠（一台一行），与设置页 DeviceListPanel 同一 store/口径 -->
              <!-- 与 DeviceListPanel 同口径：首拉/刷新 loading 中不闪“未连接任何设备”，给识别中文案 -->
              <div v-if="physicalDevices.loading" style="color:#909399;text-align:center;padding:24px 0;">
                识别中…
              </div>
              <div v-else-if="physicalDevices.devices.length === 0 && physicalDevices.pending.length === 0" style="color:#909399;text-align:center;padding:24px 0;">
                未连接任何设备
              </div>
              <div v-for="row in physicalDevices.devices" :key="row.canonicalId" class="dash-device-item">
                <el-tag size="small" :type="row.online ? 'success' : 'danger'">{{ row.online ? '已连接' : '离线' }}</el-tag>
                <div class="dash-device-main">
                  <div class="dash-device-name">
                    {{ row.displayName || shortCanonicalLabel(row.canonicalId) }}
                    <el-tag
                      v-if="confidenceLabel(row.confidence)"
                      size="small"
                      class="dash-device-confidence"
                      :type="confidenceTagType(row.confidence)"
                    >{{ confidenceLabel(row.confidence) }}</el-tag>
                  </div>
                  <div class="dash-device-sub">{{ physicalChannelSummary(row) }} · {{ monitoredLabel(isPhysicalMonitored(row)) }}</div>
                </div>
                <el-switch
                  :model-value="isPhysicalMonitored(row)"
                  @change="(v) => togglePhysicalMonitoring(row, v)"
                  size="small"
                  :disabled="!row.online"
                />
                <el-button size="small" link type="primary" @click="activeTab = 'devices'">管理</el-button>
              </div>
              <!-- 待授权/识别中/身份冲突：仪表盘只显示一行灰态，细节到设备管理页看 -->
              <div
                v-if="physicalDevices.pending.length > 0"
                class="dash-device-item dash-device-pending"
              >
                <el-tag size="small" type="warning">{{ pendingReasonShortLabel(physicalDevices.pending[0].reason) }}</el-tag>
                <div class="dash-device-main">
                  <div class="dash-device-name">待处理设备（{{ physicalDevices.pending.length }}）</div>
                  <div class="dash-device-sub">{{ transportKindLabel(physicalDevices.pending[0].kind) }}</div>
                </div>
                <el-button size="small" link type="primary" @click="activeTab = 'devices'">管理</el-button>
              </div>
            </el-card>

            <el-card shadow="never" style="margin-top:16px;">
              <template #header><span>快捷操作</span></template>
              <div style="display:flex;flex-wrap:wrap;gap:8px;">
                <el-button size="small" @click="activeTab = 'devices'">📱 设备管理</el-button>
                <el-button size="small" @click="activeTab = 'batch-download'">📥 批量下载</el-button>
                <el-button size="small" type="primary" @click="openAddHearing">📅 新建开庭</el-button>
                <el-button size="small" type="warning" @click="pushAllHearings" :loading="pushingAll">🔄 同步开庭到企业微信</el-button>
              </div>
            </el-card>
          </div>
        </div>
      </div>

      <!-- ===== 设备管理 ===== -->
      <div v-show="activeTab === 'devices'">
        <div class="page-header">
          <h2>设备管理</h2>
          <div>
            <el-button size="small" @click="getDevices">刷新原始列表</el-button>
            <el-button size="small" @click="showConnectDialog = true">添加设备</el-button>
          </div>
        </div>

        <!-- T4：物理设备折叠视图（主视图，自动识别；监控仍手动，D6） -->
        <DeviceListPanel />

        <!-- 旧裸 transport 列表保留（D4：旧 IPC 数据共存一版，调试/过渡期用） -->
        <el-table :data="deviceList" stripe size="small" style="width: 100%">
          <el-table-column prop="serial" label="设备序列号" min-width="200"></el-table-column>
          <el-table-column prop="state" label="连接状态" width="100">
            <template #default="{ row }">
              <el-tag size="small" :type="row.state === 'device' ? 'success' : 'danger'">{{ row.state }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="显示名称" width="150">
            <template #default="{ row }">
              <!-- 此列语义是"备注/别名"：优先别名（labelFor 未命中会裸返回 serial，
                   那种情况不该显示 serial —— 回退旧 deviceNames 快照，再无则 '-'） -->
              <span>{{ physicalDevices.labelFor(row.serial) !== row.serial ? physicalDevices.labelFor(row.serial) : (deviceNames[row.serial] || '-') }}</span>
            </template>
          </el-table-column>
          <el-table-column label="监控" width="80" align="center">
            <template #default="{ row }">
              <el-switch :model-value="monitoredDevices.has(row.serial)" @change="toggleMonitoring(row.serial)" size="small" />
            </template>
          </el-table-column>
          <el-table-column label="操作" width="380" align="center">
            <template #default="{ row }">
              <el-button size="small" @click="getPhoneNumber(row.serial)">手机号</el-button>
              <el-button size="small" @click="editDeviceName(row.serial)">命名</el-button>
              <el-button size="small" type="success" :loading="syncingDevices.has(row.serial)" @click="startSyncDevice(row.serial)">同步历史</el-button>
              <el-button size="small" type="danger" @click="disconnectDev(row.serial)">断开</el-button>
            </template>
          </el-table-column>
        </el-table>

        <div v-if="phoneNumber" style="margin-top: 12px;">
          <el-alert :title="`设备手机号: ${phoneNumber}`" type="success" :closable="true" @close="phoneNumber = ''" />
        </div>

        <!-- iPhone 备份导入 -->
        <div style="margin-top: 20px;">
          <div class="page-header">
            <h3>📱 iPhone 备份导入</h3>
            <el-button type="primary" size="small" @click="openIosWizard">添加 iPhone 备份</el-button>
          </div>
          <el-table v-if="iosDevices.length > 0" :data="iosDevices" stripe size="small" style="width: 100%">
            <el-table-column label="设备" width="180">
              <template #default="{ row }">
                <span v-if="!renamingIosUdid || renamingIosUdid !== row.udid">{{ deviceNames[row.udid] || row.device_name || row.udid.slice(0, 12) + '…' }}</span>
                <el-input v-else v-model="renamingIosName" size="small" @keyup.enter="saveIosRename(row)" @blur="saveIosRename(row)" />
              </template>
            </el-table-column>
            <el-table-column label="iOS 版本" width="90">
              <template #default="{ row }">{{ row.ios_version || '-' }}</template>
            </el-table-column>
            <el-table-column label="上次导入" width="160">
              <template #default="{ row }">{{ formatTime(row.last_import_at) }}</template>
            </el-table-column>
            <el-table-column label="短信 / 通话" width="110">
              <template #default="{ row }">{{ row.last_sms_count ?? '-' }} / {{ row.last_call_count ?? '-' }}</template>
            </el-table-column>
            <el-table-column label="操作" min-width="280" align="center">
              <template #default="{ row }">
                <el-button size="small" type="primary" :loading="iosImportingUdid === row.udid" @click="openIosWizardForDevice(row)">导入备份</el-button>
                <el-button size="small" v-if="renamingIosUdid !== row.udid" @click="startIosRename(row)">改名</el-button>
                <el-button size="small" type="danger" @click="removeIosDevice(row)">移除</el-button>
              </template>
            </el-table-column>
          </el-table>
          <div v-else style="color:#909399;font-size:13px;padding:8px 0;">
            尚未添加 iPhone 备份。iPhone 不支持实时监听，请在电脑上用 Finder/iTunes 完成备份后，在这里导入。
          </div>
        </div>

        <!-- 事件日志 -->
        <div style="margin-top: 20px;">
          <div class="page-header">
            <h3>实时事件</h3>
            <el-button size="small" @click="events = []" v-if="events.length">清空</el-button>
          </div>
          <el-table :data="events" stripe size="small" max-height="250" style="width: 100%">
            <el-table-column prop="time" label="时间" width="170" />
            <el-table-column prop="type" label="类型" width="110">
              <template #default="{ row }">
                <el-tag size="small" :type="eventTagType(row.type)">{{ row.type }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column label="设备" width="160">
              <template #default="{ row }">{{ physicalDevices.labelFor(row.serial) }}</template>
            </el-table-column>
            <el-table-column prop="data" label="数据" show-overflow-tooltip />
          </el-table>
        </div>
      </div>

      <!-- ===== 通话记录 ===== -->
      <div v-show="activeTab === 'calls'">
        <div class="page-header">
          <h2>通话记录</h2>
          <el-button type="primary" size="small" @click="loadCalls">刷新</el-button>
        </div>
        <el-table :data="calls" stripe size="small" style="width: 100%" v-if="calls.length > 0">
          <el-table-column prop="time" label="时间" width="180">
            <template #default="{ row }">{{ formatTime(row.time) }}</template>
          </el-table-column>
          <el-table-column prop="direction" label="方向" width="80">
            <template #default="{ row }">
              <el-tag size="small" :type="directionTagType(row.direction)">{{ row.direction }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column prop="number" label="号码" width="150" />
          <el-table-column prop="duration" label="时长" width="100" />
          <el-table-column label="设备" width="160">
            <template #default="{ row }">{{ physicalDevices.labelFor(row.device_id) }}</template>
          </el-table-column>
        </el-table>
        <el-empty v-else description="暂无通话记录" />
        <div v-if="callsTotal > PAGE_SIZE" style="margin-top:12px;display:flex;justify-content:center;">
          <el-pagination
            v-model:current-page="callsPage"
            :page-size="PAGE_SIZE"
            :total="callsTotal"
            layout="prev, pager, next, total"
            @current-change="loadCallsPage"
            size="small"
          />
        </div>
      </div>

      <!-- ===== 短信记录 ===== -->
      <div v-show="activeTab === 'sms'">
        <div class="page-header">
          <h2>短信记录</h2>
          <div style="display:flex;gap:8px;">
            <el-input
              v-model="smsSearch"
              placeholder="搜索短信内容 / 号码..."
              clearable
              style="width:260px;"
              size="small"
              @keyup.enter="doSmsSearch"
              @clear="backFromSmsSearch"
            />
            <el-button type="primary" size="small" @click="doSmsSearch">搜索</el-button>
            <el-button size="small" @click="backFromSmsSearch">刷新</el-button>
          </div>
        </div>

        <!-- 搜索结果视图 -->
        <template v-if="smsSearching">
          <el-table :data="smsSearchResults" stripe size="small" style="width:100%" v-if="smsSearchResults.length > 0">
            <el-table-column prop="time" label="时间" width="170">
              <template #default="{ row }">{{ formatTime(row.time) }}</template>
            </el-table-column>
            <el-table-column prop="number" label="号码" width="150">
              <template #default="{ row }">
                <el-button size="small" link type="primary" @click="openSmsSearchResult(row)">{{ row.number }}</el-button>
              </template>
            </el-table-column>
            <el-table-column prop="direction" label="方向" width="80">
              <template #default="{ row }">
                <el-tag size="small" :type="row.direction === '接收' ? 'success' : 'warning'">{{ row.direction }}</el-tag>
              </template>
            </el-table-column>
            <el-table-column prop="content" label="内容" min-width="200" show-overflow-tooltip />
            <el-table-column label="设备" width="150">
              <template #default="{ row }">{{ physicalDevices.labelFor(row.device_id) }}</template>
            </el-table-column>
          </el-table>
          <el-empty v-else description="未找到匹配的短信" />
        </template>

        <!-- 分组会话视图 -->
        <template v-else>
          <div class="sms-conversation" v-if="smsGroups.length > 0">
          <!-- 左侧：号码分组列表 -->
          <div class="sms-group-list">
            <div
              v-for="g in smsGroups"
              :key="g.number"
              class="sms-group-item"
              :class="{ active: currentSmsGroup === g.number }"
              @click="selectSmsGroup(g)"
            >
              <div class="sms-group-avatar">{{ g.number.slice(-4) }}</div>
              <div class="sms-group-info">
                <div class="sms-group-top">
                  <span class="sms-group-number">
                    <span v-if="g.pinned_at" class="sms-pin-mark" title="已置顶">📌</span>
                    {{ g.number }}
                  </span>
                  <span class="sms-group-time">{{ formatSmsTime(g.last_time) }}</span>
                </div>
                <div class="sms-group-preview">
                  <span class="sms-group-direction" :class="g.last_direction === '接收' ? 'in' : 'out'">
                    {{ g.last_direction === '接收' ? '收' : '发' }}
                  </span>
                  {{ g.last_content || '（无内容）' }}
                </div>
              </div>
              <div class="sms-group-actions">
                <el-badge :value="g.count" :max="99" class="sms-group-badge" />
                <el-button
                  size="small"
                  link
                  class="sms-pin-btn"
                  :class="{ pinned: !!g.pinned_at }"
                  :title="g.pinned_at ? '取消置顶' : '置顶'"
                  @click.stop="togglePinSms(g)"
                >
                  📌
                </el-button>
              </div>
            </div>
            <div v-if="smsGroupsTotal > SMS_GROUP_PAGE_SIZE" style="padding:10px;display:flex;justify-content:center;">
              <el-pagination
                v-model:current-page="smsGroupsPage"
                :page-size="SMS_GROUP_PAGE_SIZE"
                :total="smsGroupsTotal"
                layout="prev, pager, next"
                @current-change="loadSmsGroupsPage"
                size="small"
              />
            </div>
          </div>

          <!-- 右侧：选中号码的消息 -->
          <div class="sms-message-panel">
            <div v-if="currentSmsGroup" class="sms-message-header">
              <div>
                <span style="font-weight:600;font-size:14px;">{{ currentSmsGroup }}</span>
                <el-tag v-if="currentSmsMessages.length" size="small" type="info" style="margin-left:8px;">
                  {{ currentSmsMessages.length }} 条
                </el-tag>
              </div>
              <el-button size="small" @click="loadSmsMessages(currentSmsGroup)">刷新</el-button>
            </div>
            <div class="sms-messages" v-if="currentSmsGroup">
              <div
                v-for="m in currentSmsMessages"
                :key="m.id"
                class="sms-bubble-row"
                :class="m.direction === '接收' ? 'in' : 'out'"
              >
                <div class="sms-bubble" :class="m.direction === '接收' ? 'in' : 'out'">
                  <div class="sms-bubble-time">{{ formatSmsTime(m.time) }}</div>
                  <div class="sms-bubble-content">{{ m.content }}</div>
                  <div v-if="courtDocCounts[m.id] > 0" class="sms-bubble-docs">
                    <el-button size="small" link type="primary" @click="showCourtDocsForSms(m)">
                      📄 {{ courtDocCounts[m.id] }} 个法院文书
                    </el-button>
                  </div>
                </div>
              </div>
            </div>
            <div v-else class="sms-message-empty">
              选择左侧号码查看短信对话
            </div>
          </div>
          </div>
          <el-empty v-else description="暂无短信记录" />
        </template>
      </div>

      <!-- ===== 彩信记录 ===== -->
      <div v-show="activeTab === 'mms'">
        <div class="page-header">
          <h2>彩信记录</h2>
          <el-button type="primary" size="small" @click="loadMms">刷新</el-button>
        </div>
        <el-table :data="mmsList" stripe size="small" style="width: 100%" v-if="mmsList.length > 0">
          <el-table-column prop="time" label="时间" width="180">
            <template #default="{ row }">{{ formatTime(row.time) }}</template>
          </el-table-column>
          <el-table-column prop="direction" label="方向" width="70">
            <template #default="{ row }">
              <el-tag size="small" :type="row.direction === '接收' ? 'success' : 'warning'">{{ row.direction }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column prop="number" label="号码" width="140" />
          <el-table-column prop="subject" label="主题" width="120" show-overflow-tooltip />
          <el-table-column prop="content" label="内容" min-width="150" show-overflow-tooltip />
          <el-table-column prop="attachment_count" label="附件" width="80" align="center">
            <template #default="{ row }">
              <span v-if="row.attachment_count > 0">
                <el-tag size="small" type="info">{{ row.attachment_count }}</el-tag>
                <el-button size="small" link type="primary" @click="showMmsAttachments(row)">查看</el-button>
              </span>
              <span v-else>-</span>
            </template>
          </el-table-column>
          <el-table-column label="设备" width="150">
            <template #default="{ row }">{{ physicalDevices.labelFor(row.device_id) }}</template>
          </el-table-column>
        </el-table>
        <el-empty v-else description="暂无彩信记录" />
        <div v-if="mmsTotal > PAGE_SIZE" style="margin-top:12px;display:flex;justify-content:center;">
          <el-pagination
            v-model:current-page="mmsPage"
            :page-size="PAGE_SIZE"
            :total="mmsTotal"
            layout="prev, pager, next, total"
            @current-change="loadMmsPage"
            size="small"
          />
        </div>
      </div>

      <!-- ===== 法院文书 ===== -->
      <div v-show="activeTab === 'court-docs'">
        <div class="page-header">
          <h2>法院文书下载记录</h2>
          <div style="display:flex;gap:8px;">
            <el-input
              v-model="courtDocSearch"
              placeholder="按案号 / 文件名搜索..."
              clearable
              style="width:260px;"
              size="small"
              @keyup.enter="searchCourtDocs"
              @clear="backFromSearch"
            />
            <el-button type="primary" size="small" @click="searchCourtDocs">搜索</el-button>
            <el-button size="small" @click="backFromSearch">刷新</el-button>
            <el-button size="small" :loading="verifyingDocPaths" @click="verifyDocPaths">校验文件位置</el-button>
          </div>
        </div>

        <!-- 手动上传区：拖拽 + 选择文件 -->
        <el-card class="legal-doc-uploader" :body-style="{ padding: '16px' }" shadow="never">
          <div
            class="legal-doc-dropzone"
            :class="{ 'is-dragover': isLegalDocDragging }"
            @dragenter.prevent.stop="onLegalDocDragEnter"
            @dragover.prevent.stop="onLegalDocDragOver"
            @dragleave.prevent.stop="onLegalDocDragLeave"
            @drop.prevent.stop="onLegalDocDrop"
          >
            <div class="legal-doc-dropzone-icon">📑</div>
            <div class="legal-doc-dropzone-title">手动上传法律文书</div>
            <div class="legal-doc-dropzone-sub">
              支持 PDF / 图片 / Word / Excel / TXT — 上传后会自动识别案号并归类到对应文件夹；含“传票”的文件会自动提取开庭信息并添加到开庭日历。
            </div>
            <div class="legal-doc-dropzone-hint" v-if="legalDocDetectedCaseNumber">
              最近一次检测到案号：<b>{{ legalDocDetectedCaseNumber }}</b>
            </div>
            <div style="margin-top:12px;display:flex;justify-content:center;gap:8px;">
              <el-button type="primary" :loading="legalDocUploading" @click="pickAndUploadLegalDocs">
                {{ legalDocUploading ? '上传中...' : '选择文件上传' }}
              </el-button>
              <el-button v-if="legalDocPendingFiles.length > 0" plain @click="clearLegalDocPending">清空待上传 ({{ legalDocPendingFiles.length }})</el-button>
            </div>
          </div>

          <!-- 待上传文件列表：允许手动调整案号 / 文件名 -->
          <div v-if="legalDocPendingFiles.length > 0" class="legal-doc-pending">
            <h4 style="margin:12px 0 8px;">待上传（{{ legalDocPendingFiles.length }}）</h4>
            <el-table :data="legalDocPendingFiles" stripe size="small" max-height="240" :row-class-name="legalDocPendingRowClass">
              <el-table-column label="原文件名" min-width="220">
                <template #default="{ row }">
                  <span :title="row.sourcePath">{{ row.displayName }}</span>
                </template>
              </el-table-column>
              <el-table-column label="自动识别案号" width="200">
                <template #default="{ row }">
                  <span :class="row.autoCaseNumber ? 'legal-doc-case-ok' : 'legal-doc-case-miss'">
                    {{ row.autoCaseNumber || '未识别' }}
                  </span>
                </template>
              </el-table-column>
              <el-table-column label="最终案号" width="280">
                <template #default="{ row }">
                  <el-select
                    v-model="row.caseNumber"
                    filterable
                    allow-create
                    default-first-option
                    placeholder="选择已有案号，或输入新案号"
                    size="small"
                    style="width:100%;"
                  >
                    <el-option v-for="cn in allCaseNumbers" :key="cn" :label="cn" :value="cn" />
                  </el-select>
                </template>
              </el-table-column>
              <el-table-column label="文件名" min-width="200">
                <template #default="{ row }">
                  <el-input v-model="row.displayName" size="small" />
                </template>
              </el-table-column>
              <el-table-column label="是否传票" width="100" align="center">
                <template #default="{ row }">
                  <el-tag v-if="row.isSubpoena" type="warning" size="small">传票</el-tag>
                  <span v-else style="color:#c0c4cc;">—</span>
                </template>
              </el-table-column>
              <el-table-column label="操作" width="80" align="center">
                <template #default="{ $index }">
                  <el-button size="small" type="danger" link @click="legalDocPendingFiles.splice($index, 1)">移除</el-button>
                </template>
              </el-table-column>
            </el-table>
            <div style="margin-top:12px;text-align:right;">
              <el-button type="primary" :loading="legalDocUploading" @click="confirmUploadLegalDocs">
                确认上传
              </el-button>
            </div>
          </div>
        </el-card>

        <!-- 搜索结果视图（卡片） -->
        <template v-if="courtDocSearching">
          <div class="court-doc-cards" v-if="courtDocSearchResults.length > 0">
            <el-card v-for="d in courtDocSearchResults" :key="d.id" class="court-doc-card" shadow="hover">
              <div class="court-doc-card-top">
                <span class="court-doc-type">📄</span>
                <el-tag size="small" :type="d.status === 'completed' ? 'success' : 'danger'">{{ d.status }}</el-tag>
              </div>
              <div class="court-doc-name" :title="d.document_name">{{ d.doc_title || d.document_name }}<el-tag v-if="d.doc_type_label" size="small" style="margin-left:6px;">{{ d.doc_type_label }}</el-tag></div>
              <div class="court-doc-meta">案号：{{ d.case_number || '未识别' }}</div>
              <div class="court-doc-meta">{{ (d.file_size / 1024).toFixed(1) }} KB · {{ formatTime(d.download_time) }}</div>
              <div class="court-doc-actions">
                <el-button size="small" @click="openCourtDocFile(d)">打开</el-button>
                <el-button size="small" @click="openCourtDocFolder(d)">所在文件夹</el-button>
                <el-button size="small" @click="openCourtDocEditDialog(d)">编辑</el-button>
                <el-button size="small" type="danger" @click="confirmDeleteCourtDoc(d)">删除</el-button>
              </div>
            </el-card>
          </div>
          <el-empty v-else description="未找到匹配的文书" />
        </template>

        <!-- 按案号分组视图（卡片） -->
        <template v-else>
          <el-tabs v-model="courtDocTab" @tab-change="onCourtDocTabChange">
            <el-tab-pane label="全部案号" name="all">
              <div v-if="visibleCourtDocGroups.length > 0">
                <el-card v-for="g in visibleCourtDocGroups" :key="g.case_number" class="court-case-card" shadow="hover">
                  <div class="court-case-header" @click="toggleCaseExpand(g.case_number)">
                    <div class="court-case-title">
                      <span class="court-case-arrow" :class="{ expanded: isCaseExpanded(g.case_number) }">▸</span>
                      <span class="court-case-number">⚖️ {{ g.case_number }}</span>
                      <el-tag size="small" type="info">{{ g.count }} 份</el-tag>
                    </div>
                    <div class="court-case-last">
                      <span class="court-case-last-label">最近文书：</span>
                      <span class="court-case-last-name">{{ lastDocName(g.case_number) }}</span>
                    </div>
                    <div class="court-case-actions" @click.stop>
                      <el-button size="small" @click="openCaseFolder(g.case_number)">所在文件夹</el-button>
                    </div>
                  </div>
                  <el-collapse-transition>
                    <div v-show="isCaseExpanded(g.case_number)" class="court-case-details" v-loading="!!groupDocsLoading[g.case_number]">
                      <div v-for="d in groupDocs[g.case_number] || []" :key="d.id" class="court-case-doc-row">
                        <span class="court-case-doc-icon">📄</span>
                        <div class="court-case-doc-info">
                          <div class="court-case-doc-name">{{ d.document_name }}</div>
                          <div class="court-case-doc-meta">{{ (d.file_size / 1024).toFixed(1) }} KB · {{ formatTime(d.download_time) }} · {{ d.status }}</div>
                        </div>
                        <div class="court-case-doc-actions">
                          <el-button size="small" @click="openCourtDocFile(d)">打开</el-button>
                          <el-button size="small" @click="openCourtDocFolder(d)">所在文件夹</el-button>
                          <el-button size="small" @click="openCourtDocEditDialog(d)">编辑</el-button>
                          <el-button size="small" type="danger" @click="confirmDeleteCourtDoc(d)">删除</el-button>
                        </div>
                      </div>
                    </div>
                  </el-collapse-transition>
                </el-card>
              </div>
              <el-empty v-else description="暂无法院文书记录" />
            </el-tab-pane>

            <el-tab-pane :label="`未识别案号${unassignedDocs.length ? ' (' + unassignedDocs.length + ')' : ''}`" name="unassigned">
              <div class="court-doc-cards" v-if="unassignedDocs.length > 0">
                <el-card v-for="d in unassignedDocs" :key="d.id" class="court-doc-card" shadow="hover">
                  <div class="court-doc-card-top">
                    <span class="court-doc-type">📄</span>
                    <el-tag size="small" type="warning">未识别</el-tag>
                  </div>
                  <div class="court-doc-name" :title="d.document_name">{{ d.doc_title || d.document_name }}<el-tag v-if="d.doc_type_label" size="small" style="margin-left:6px;">{{ d.doc_type_label }}</el-tag></div>
                  <div class="court-doc-meta">{{ (d.file_size / 1024).toFixed(1) }} KB · {{ formatTime(d.download_time) }}</div>
                  <div class="court-doc-actions">
                    <el-button size="small" @click="openCourtDocFile(d)">打开</el-button>
                    <el-button size="small" @click="openCourtDocFolder(d)">所在文件夹</el-button>
                    <el-button size="small" type="primary" :loading="autoArchivingId === d.id" @click="autoArchiveDoc(d)">{{ autoArchivingId === d.id ? '识别中...' : '自动归档' }}</el-button>
                    <el-button size="small" @click="openAssignDialog(d)">手动归类</el-button>
                    <el-button size="small" @click="openCourtDocEditDialog(d)">编辑</el-button>
                    <el-button size="small" type="danger" @click="confirmDeleteCourtDoc(d)">删除</el-button>
                  </div>
                </el-card>
              </div>
              <el-empty v-else description="没有未识别案号的文书" />
            </el-tab-pane>
          </el-tabs>
        </template>
      </div>

      <!-- ===== 案件（文书卷宗 / 时间线 / 一键归档）===== -->
      <div v-show="activeTab === 'cases'">
        <CasesPage />
      </div>

      <!-- ===== 通话录音（ADB 采集 + 云端转写 + 人工归案）===== -->
      <!-- ===== 录音设置 ===== -->
      <div v-show="activeTab === 'call-audio-settings'">
        <CallRecordingSettings />
      </div>

      <div v-show="activeTab === 'call-recordings'">
        <CallRecordingsPage />
      </div>

      <!-- ===== 批量下载法院文书 ===== -->
      <div v-show="activeTab === 'batch-download'">
        <div class="page-header">
          <h2>批量下载法院文书</h2>
        </div>

        <el-card style="margin-bottom:16px;">
          <template #header>
            <span>将短信内容粘贴到下方文本框，点击按钮自动提取案号和链接并下载PDF</span>
          </template>
          <el-input
            v-model="batchText"
            type="textarea"
            :rows="10"
            placeholder="在此粘贴一条或多条短信内容...&#10;&#10;示例：&#10;【福贡县人民法院】宗昕，请点击链接查阅：https://zxfw.court.gov.cn/zxfw/#/....&#10;【弥勒市人民法院】向宗昕发送了:（2026）云2504民初1928号案件相关文书..."
          />
          <div style="margin-top:12px;display:flex;align-items:center;gap:12px;">
            <el-button type="primary" @click="doBatchDownload" :loading="batchDownloading" :disabled="!batchText.trim()">
              提取并下载
            </el-button>
            <el-tag v-if="batchResult" :type="batchResult.success ? 'success' : 'danger'" size="small">
              {{ batchResult.success ? `成功下载 ${batchResult.pdfCount} 个PDF` : batchResult.message }}
            </el-tag>
          </div>
        </el-card>

        <!-- Results -->
        <el-card v-if="batchResult?.success">
          <template #header>
            <span>下载结果</span>
          </template>
          <el-descriptions :column="2" border size="small" style="margin-bottom:16px;">
            <el-descriptions-item label="识别链接数">{{ batchResult.urlCount }}</el-descriptions-item>
            <el-descriptions-item label="下载PDF数">{{ batchResult.pdfCount }}</el-descriptions-item>
            <el-descriptions-item label="案号">{{ batchResult.caseNumber || '未识别' }}</el-descriptions-item>
            <el-descriptions-item label="保存位置">{{ downloadDir || '(默认)' }}</el-descriptions-item>
          </el-descriptions>
          <el-table :data="batchResult.files" stripe size="small" style="width:100%" v-if="batchResult.files?.length > 0">
            <el-table-column prop="name" label="文件名" min-width="250" show-overflow-tooltip />
            <el-table-column label="大小" width="100">
              <template #default="{ row }">{{ (row.size / 1024).toFixed(1) }} KB</template>
            </el-table-column>
            <el-table-column label="操作" width="80" align="center">
              <template #default="{ row }">
                <el-button size="small" @click="openBatchFilePath(row.path)">打开</el-button>
              </template>
            </el-table-column>
          </el-table>
          <div v-if="batchResult.errors?.length" style="margin-top:12px;">
            <el-alert v-for="(err, i) in batchResult.errors" :key="i"
              :title="`下载失败: ${err.url}`" :description="err.error"
              type="warning" :closable="false" show-icon style="margin-bottom:4px;" />
          </div>
        </el-card>

        <el-empty v-if="!batchResult && !batchDownloading" description="粘贴短信内容后点击「提取并下载」" />
      </div>

      <!-- ===== 开庭日历 ===== -->
      <div v-show="activeTab === 'court-calendar'">
        <div class="page-header">
          <h2>开庭日历</h2>
          <div style="display:flex;gap:8px;">
            <el-button size="small" @click="openPdfImport" :loading="aiExtracting">从 PDF 导入</el-button>
            <el-button size="small" @click="pushAllHearings" :loading="pushingAll" type="warning">同步到企业微信</el-button>
            <el-button type="primary" size="small" @click="openAddHearing">新建开庭</el-button>
          </div>
        </div>

        <div style="display:flex;gap:16px;height:calc(100vh - 140px);overflow:hidden;">
          <!-- Calendar Panel -->
          <div style="flex:1 1 0;min-width:0;overflow-y:auto;">
            <el-calendar v-model="calendarDate" @change="onCalendarMonthChange">
              <template #date-cell="{ data }">
                <div @click.stop="onCalendarDateClick(data)" style="cursor:pointer;position:relative;">
                  <span>{{ data.day.split('-').slice(2).join('-') }}</span>
                  <span v-if="hearingDates.has(data.day)" style="position:absolute;bottom:2px;left:50%;transform:translateX(-50%);width:6px;height:6px;border-radius:50%;background:#409eff;display:inline-block;"></span>
                </div>
              </template>
            </el-calendar>
          </div>

          <!-- Hearing List Panel -->
          <div style="flex:1 1 0;min-width:0;overflow-y:auto;border-left:1px solid #ebeef5;padding-left:16px;">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
              <h3 style="margin:0;">
                {{ hearingFilter === 'upcoming' ? '近期开庭' : hearingFilter === 'date' ? '当日开庭' : '全部开庭' }}
                <el-tag size="small" type="info" style="margin-left:6px;">{{ filteredHearings.length }}</el-tag>
              </h3>
              <el-button-group size="small">
                <el-button :type="hearingFilter === 'upcoming' ? 'primary' : ''" @click="setHearingFilter('upcoming')">即将开庭</el-button>
                <el-button :type="hearingFilter === 'all' ? 'primary' : ''" @click="setHearingFilter('all')">全部</el-button>
              </el-button-group>
            </div>

            <el-empty v-if="filteredHearings.length === 0" description="暂无开庭安排" />

            <div v-for="h in filteredHearings" :key="h.id" style="margin-bottom:10px;">
              <el-card shadow="hover" :body-style="{ padding: '12px 16px' }">
                <div style="display:flex;justify-content:space-between;align-items:flex-start;">
                  <div style="flex:1;">
                    <div style="font-weight:bold;font-size:15px;margin-bottom:4px;">{{ h.court_name }}</div>
                    <div style="color:#409eff;font-size:13px;margin-bottom:4px;">{{ h.case_number }}</div>
                    <div style="font-size:13px;color:#303133;margin-bottom:2px;">
                      🕐 {{ formatHearingTime(h.hearing_time) }}
                    </div>
                    <div v-if="h.hearing_location" style="font-size:13px;color:#606266;">
                      📍 {{ h.hearing_location }}
                    </div>
                    <div v-if="h.notes" style="font-size:12px;color:#909399;margin-top:4px;">{{ h.notes }}</div>
                    <div v-if="h.source_type !== 'manual'" style="font-size:11px;color:#c0c4cc;margin-top:4px;">
                      来源: {{ h.source_type === 'pdf_ai' ? 'AI提取' : 'OCR提取' }}
                    </div>
                    <div v-if="hearingSubpoenaDocs(h).length > 0 || h.source_pdf_path" style="margin-top:6px;display:flex;flex-wrap:wrap;gap:6px;">
                      <el-tag
                        v-for="d in hearingSubpoenaDocs(h)"
                        :key="d.id"
                        size="small"
                        type="warning"
                        style="cursor:pointer;"
                        @click="openCourtDocFile(d)"
                      >
                        📄 传票 · {{ docFileName(d.file_path) }}
                      </el-tag>
                      <el-tag
                        v-if="h.source_pdf_path"
                        size="small"
                        type="danger"
                        style="cursor:pointer;"
                        @click="openFilePath(h.source_pdf_path)"
                      >
                        📎 关联PDF · {{ docFileName(h.source_pdf_path) }}
                      </el-tag>
                    </div>
                  </div>
                  <div style="display:flex;flex-direction:column;gap:4px;margin-left:12px;">
                    <el-button size="small" @click="editHearing(h)">编辑</el-button>
                    <el-button size="small" type="danger" @click="deleteHearing(h.id)">删除</el-button>
                  </div>
                </div>
              </el-card>
            </div>
          </div>
        </div>
      </div>

      <!-- ===== 转发规则 ===== -->
      <div v-show="activeTab === 'rules'">
        <div class="page-header">
          <h2>短信转发规则</h2>
          <el-button type="primary" size="small" @click="openAddRule">添加规则</el-button>
        </div>
        <el-table :data="rules" stripe size="small" style="width: 100%" v-if="rules.length > 0">
          <el-table-column label="设备" width="160">
            <!-- 存储键不动：NULL（全部设备语义）此前渲染为空，保持一致不过 labelFor -->
            <template #default="{ row }">{{ row.device_serial ? physicalDevices.labelFor(row.device_serial) : '' }}</template>
          </el-table-column>
          <el-table-column prop="sender_number" label="发件人" width="140" />
          <el-table-column prop="wecom_name" label="应用名称" width="120" />
          <el-table-column prop="wecom_agentid" label="AgentID" width="100" />
          <el-table-column prop="wecom_users" label="接收人" width="120" />
          <el-table-column label="操作" width="180" align="center">
            <template #default="{ row }">
              <el-button size="small" @click="editRule(row)">编辑</el-button>
              <el-button size="small" type="danger" @click="removeRule(row.id)">删除</el-button>
            </template>
          </el-table-column>
        </el-table>
        <el-empty v-else description="暂无转发规则" />
      </div>

      <!-- ===== 设置 ===== -->
      <div v-show="activeTab === 'settings'">
        <div class="page-header">
          <h2>推送设置</h2>
        </div>

        <el-form label-width="140px" style="max-width: 600px;" size="small">
          <!-- Local notification toggle -->
          <el-form-item label="本地桌面通知">
            <div style="display:flex;align-items:center;gap:8px;">
              <el-switch v-model="settingsForm.local_notification_enabled" active-value="true" inactive-value="false" />
              <span style="font-size:12px;color:#909399;">收到新的通话/短信时弹出 Windows 通知</span>
            </div>
          </el-form-item>
          <el-form-item>
            <el-button size="small" @click="testLocalNotify">测试本地通知</el-button>
          </el-form-item>

          <el-divider />

          <el-form-item label="远程推送方式">
            <el-select v-model="settingsForm.notification_type">
              <el-option label="企业微信 (WeCom)" value="WeCom" />
              <el-option label="Telegram Bot" value="Telegram" />
            </el-select>
          </el-form-item>

          <!-- WeCom -->
          <template v-if="settingsForm.notification_type !== 'Telegram'">
            <el-form-item label="Webhook URL">
              <el-input v-model="settingsForm.wecom_webhook" placeholder="https://qyapi.weixin.qq.com/..." />
            </el-form-item>
            <el-form-item>
              <el-button size="small" @click="testWecom">测试 WeCom 推送</el-button>
            </el-form-item>
          </template>

          <!-- Telegram -->
          <template v-else>
            <el-form-item label="Bot Token">
              <el-input v-model="settingsForm.tg_bot_token" placeholder="123456:ABC-DEF..." />
            </el-form-item>
            <el-form-item label="Chat ID">
              <el-input v-model="settingsForm.tg_chat_id" placeholder="12345678" />
            </el-form-item>
            <el-form-item>
              <el-button size="small" @click="testTelegram">测试 Telegram 推送</el-button>
            </el-form-item>
          </template>

          <el-divider />

          <div class="page-header">
            <h2>法院文书 PDF 设置</h2>
          </div>

          <el-form-item label="启用法院文书下载">
            <el-switch v-model="settingsForm.court_enabled" active-value="true" inactive-value="false" />
          </el-form-item>
          <el-form-item label="下载目录">
            <div style="display:flex;gap:8px;width:100%;">
              <el-input v-model="settingsForm.court_download_dir" placeholder="默认为应用数据目录/court_downloads" style="flex:1;" />
              <el-button size="small" @click="browseCourtDownloadDir">选择目录</el-button>
            </div>
          </el-form-item>
          <el-form-item label="测试下载">
            <div style="display:flex;flex-direction:column;gap:8px;width:100%;">
              <el-input v-model="testCourtUrl" placeholder="输入法院 URL 测试下载" />
              <el-button size="small" type="primary" @click="testCourtDownload" :loading="courtTesting">测试下载</el-button>
            </div>
          </el-form-item>
          <el-form-item label="修复历史文件">
            <div style="display:flex;flex-direction:column;gap:8px;width:100%;">
              <div style="font-size:12px;color:#909399;line-height:1.5;">
                从 12368 短信重新下载数据库中“文件丢失”的法院文书到当前下载目录。
                <br>适用于：修改过下载目录、文件被移动到其他位置等场景。
              </div>
              <el-button size="small" type="warning" @click="repairMissingCourtDocs" :loading="courtRepairing">
                重新下载丢失的法院文书
              </el-button>
              <div v-if="courtRepairResult" class="court-repair-result">
                <div>扫描: <b>{{ courtRepairResult.count }}</b>　成功: <b style="color:#67c23a">{{ courtRepairResult.downloaded }}</b>　失败: <b style="color:#f56c6c">{{ courtRepairResult.failed }}</b></div>
                <div v-if="courtRepairResult.verifyResult">路径已修复: <b>{{ courtRepairResult.verifyResult.repaired }}</b>　仍缺失: <b style="color:#e6a23c">{{ courtRepairResult.verifyResult.missing }}</b></div>
                <el-button v-if="courtRepairResult.results && courtRepairResult.results.length" size="mini" type="text" @click="showRepairDetail = !showRepairDetail">
                  {{ showRepairDetail ? '收起' : '查看' }}详情
                </el-button>
                <div v-if="showRepairDetail" class="court-repair-detail">
                  <div v-for="(r, idx) in courtRepairResult.results" :key="idx" class="court-repair-row">
                    <el-tag size="mini" :type="r.status === 'ok' ? 'success' : (r.status === 'no-files' ? 'warning' : 'danger')">
                      {{ r.status }}
                    </el-tag>
                    <span class="court-repair-name">{{ r.document_name }}</span>
                    <span v-if="r.reason" class="court-repair-reason">{{ r.reason }}</span>
                    <span v-if="r.error" class="court-repair-reason">{{ r.error }}</span>
                    <span v-if="r.files && r.files.length" class="court-repair-files">→ {{ r.files.length }}个文件</span>
                  </div>
                </div>
              </div>
            </div>
          </el-form-item>

          <el-divider />

          <el-form-item>
            <el-button type="primary" @click="saveAllSettings">保存设置</el-button>
          </el-form-item>
        </el-form>
      </div>

      <!-- ===== AI配置 ===== -->
      <div v-show="activeTab === 'ai-config'">
        <div class="page-header">
          <h2>AI 配置</h2>
        </div>
        <el-form label-width="120px" style="max-width: 600px;" size="small">
          <el-form-item label="接口地址">
            <el-input v-model="aiConfigForm.api_url" placeholder="https://ark.cn-beijing.volces.com/api/v3/chat/completions" />
          </el-form-item>
          <el-form-item label="API Key">
            <el-input v-model="aiConfigForm.api_key" type="password" show-password placeholder="火山引擎 API Key" />
          </el-form-item>
          <el-form-item label="模型名称">
            <el-input v-model="aiConfigForm.model" placeholder="doubao-vision-pro-32k" />
          </el-form-item>
          <el-form-item label="智能表格 webhook">
            <el-input v-model="settingsForm.wecom_smartsheet_webhook" placeholder="企微智能表格 webhook（开庭记录推送用，仅本机保存）" />
          </el-form-item>
          <el-form-item label="提示词说明">
            <span style="font-size:12px;color:#909399;">
              AI 将自动解析传票 PDF 图片，提取：法院名称、案号、开庭时间、开庭地点。<br/>
              使用火山引擎豆包视觉模型，需先在火山引擎控制台开通模型服务并获取 API Key。
            </span>
          </el-form-item>
          <el-form-item>
            <el-button type="primary" @click="saveAiConfig">保存 AI 配置</el-button>
          </el-form-item>
        </el-form>
      </div>

    </el-main>

    <!-- 连接设备对话框 -->
    <el-dialog v-model="showConnectDialog" title="添加设备" width="450px">
      <el-form label-width="100px" size="small">
        <el-divider content-position="left">直接连接</el-divider>
        <el-form-item label="IP 地址">
          <el-input v-model="connectForm.ip" placeholder="192.168.1.xxx" />
        </el-form-item>
        <el-form-item label="连接端口">
          <el-input v-model="connectForm.port" placeholder="5555" />
        </el-form-item>
        <el-form-item>
          <el-button type="primary" @click="connectDev" :loading="connecting">连接</el-button>
        </el-form-item>

        <el-divider content-position="left">无线配对</el-divider>
        <el-form-item label="配对端口">
          <el-input v-model="connectForm.pairPort" placeholder="xxxxx" />
        </el-form-item>
        <el-form-item label="配对码">
          <el-input v-model="connectForm.pairCode" placeholder="xxxxxx" />
        </el-form-item>
        <el-form-item>
          <el-button type="primary" @click="pairAndConnect" :loading="connecting">配对并连接</el-button>
        </el-form-item>
      </el-form>
    </el-dialog>

    <!-- iPhone 备份导入向导 -->
    <el-dialog v-model="showIosWizard" title="导入 iPhone 备份" width="640px" :close-on-click-modal="false">
      <el-steps :active="iosStep" finish-status="success" simple style="margin-bottom:18px;">
        <el-step title="定位备份" />
        <el-step title="确认范围" />
        <el-step title="导入进度" />
      </el-steps>

      <div v-if="iosStep === 0">
        <el-form label-width="110px">
          <el-form-item label="备份位置">
            <el-select v-model="iosBackupDir" filterable placeholder="从扫描结果选择，或手动选择文件夹" style="width:100%;">
              <el-option v-for="opt in iosBackupOptions" :key="opt.dir" :label="opt.label" :value="opt.dir" />
            </el-select>
          </el-form-item>
          <el-form-item label="扫描">
            <el-button size="small" :loading="iosScanning" @click="loadIosBackupOptions">重新扫描默认目录</el-button>
            <el-button size="small" @click="selectIosBackupDir">手动选择文件夹…</el-button>
          </el-form-item>
          <el-form-item v-if="!iosBackupOptions.length && !iosBackupDir" label="找不到备份？">
            <div style="color:#909399;font-size:12px;line-height:1.8;">
              1) 先用 <b>Finder（macOS）/ iTunes 或 Windows 资源管理器</b> 对 iPhone 做一次备份（建议加密备份）；<br />
              2) 备份默认在 <b>%LOCALAPPDATA%\Apple\MobileSync\Backup</b>，每个 40 位十六进制文件夹是一台设备的备份；<br />
              3) 点“手动选择文件夹”选中那个 40 位设备码文件夹（里面有 Manifest.plist）。
            </div>
          </el-form-item>
          <el-form-item label="备份密码">
            <el-input v-model="iosPassword" type="password" show-password placeholder="加密备份时设置的密码" style="width:260px;" />
            <el-checkbox v-model="iosRememberPw" style="margin-left:12px;">记住密码</el-checkbox>
          </el-form-item>
        </el-form>
        <el-alert v-if="iosVerifyError" :title="iosVerifyError" type="error" :closable="false" style="margin-bottom:8px;" />
        <el-alert v-if="iosVerifyInfo" :title="iosVerifyInfo" type="success" :closable="false" style="margin-bottom:8px;" />
      </div>

      <div v-if="iosStep === 1">
        <el-descriptions :column="1" size="small" border style="margin-bottom:16px;">
          <el-descriptions-item label="备份目录">{{ iosBackupDir }}</el-descriptions-item>
          <el-descriptions-item v-if="iosVerifyInfo" label="数据预览">{{ iosVerifyInfo }}</el-descriptions-item>
        </el-descriptions>
        <el-checkbox v-model="iosOpts.importSms">导入短信 / iMessage（含 MMS 附件）</el-checkbox>
        <div style="height:8px;" />
        <el-checkbox v-model="iosOpts.importCalls">导入通话记录</el-checkbox>
        <div style="height:8px;" />
        <el-checkbox v-model="iosOpts.processCourtLinks">处理短信中的法院文书链接（下载 PDF、识别案号、开庭提醒）</el-checkbox>
        <div style="color:#909399;font-size:12px;margin-top:14px;line-height:1.7;">
          重复数据会自动跳过（按 GUID + 设备去重），可随吋对同一备份重复导入实现增量补导。
        </div>
      </div>

      <div v-if="iosStep === 2">
        <div v-if="!iosReport">
          <el-progress :percentage="iosProgressPct" />
          <div style="color:#909399;font-size:13px;margin-top:10px;">{{ iosProgressText }}</div>
          <el-button type="danger" size="small" style="margin-top:14px;" @click="cancelIosImport">取消导入</el-button>
        </div>
        <div v-else>
          <el-descriptions :column="1" size="small" border>
            <el-descriptions-item label="新导入通话">{{ iosReport.calls.inserted }} 条（跳过重复 {{ iosReport.calls.skipped }}）</el-descriptions-item>
            <el-descriptions-item label="新导入短信">{{ iosReport.sms.inserted }} 条（跳过重复 {{ iosReport.sms.skipped }}）</el-descriptions-item>
            <el-descriptions-item label="新导入 MMS">{{ iosReport.mms.inserted }} 条（附件 {{ iosReport.mms.attachments }} 个）</el-descriptions-item>
            <el-descriptions-item v-if="iosReport.cancelled" label="状态">已取消（部分数据已导入）</el-descriptions-item>
            <el-descriptions-item v-if="iosReport.errors && iosReport.errors.length" label="问题">
              <div v-for="(e, i) in iosReport.errors" :key="i" style="color:#f56c6c;">{{ e }}</div>
            </el-descriptions-item>
          </el-descriptions>
        </div>
      </div>

      <template #footer>
        <el-button v-if="iosStep === 1" @click="iosStep = 0">上一步</el-button>
        <el-button v-if="iosStep === 0" type="primary" :disabled="!iosBackupDir || !iosPassword" :loading="iosVerifying" @click="verifyIosBackup">验证并继续</el-button>
        <el-button v-if="iosStep === 1" type="primary" @click="startIosImport">开始导入</el-button>
        <el-button v-if="iosStep === 2 && iosReport" type="primary" @click="closeIosWizard">完成</el-button>
      </template>
    </el-dialog>

    <!-- 添加/编辑转发规则对话框 -->
    <el-dialog v-model="showRuleDialog" :title="editingRuleId ? '编辑转发规则' : '添加转发规则'" width="500px" @close="editingRuleId = null; resetRuleForm()">
      <el-form label-width="100px" size="small" @submit.prevent>
        <el-form-item label="设备序列号">
          <el-select v-model="ruleForm.device_serial" placeholder="选择设备" style="width: 100%">
            <el-option v-for="d in deviceList" :key="d.serial" :label="physicalDevices.labelFor(d.serial)" :value="d.serial" />
          </el-select>
        </el-form-item>
        <el-form-item label="发件人号码">
          <el-input v-model="ruleForm.sender_number" placeholder="留空匹配所有号码" />
        </el-form-item>
        <el-form-item label="AgentID">
          <el-input v-model="ruleForm.wecom_agentid" />
        </el-form-item>
        <el-form-item label="Secret">
          <el-input v-model="ruleForm.wecom_secret" />
        </el-form-item>
        <el-form-item label="应用名称">
          <el-input v-model="ruleForm.wecom_name" />
        </el-form-item>
        <el-form-item label="CorpID">
          <el-input v-model="ruleForm.wecom_corpid" />
        </el-form-item>
        <el-form-item label="接收人">
          <el-input v-model="ruleForm.wecom_users" placeholder="用户ID,多个逗号分隔" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showRuleDialog = false">取消</el-button>
        <el-button type="primary" @click="submitRule">{{ editingRuleId ? '保存' : '确定' }}</el-button>
      </template>
    </el-dialog>

    <!-- 法院文书查看对话框 -->
    <el-dialog v-model="showCourtDocsDialog" title="法院文书" width="650px">
      <el-table :data="currentSmsCourtDocs" stripe size="small" style="width: 100%" v-if="currentSmsCourtDocs.length > 0">
        <el-table-column prop="document_name" label="文档名称" min-width="200" />
        <el-table-column prop="file_size" label="大小" width="100">
          <template #default="{ row }">{{ (row.file_size / 1024).toFixed(1) }} KB</template>
        </el-table-column>
        <el-table-column prop="download_time" label="下载时间" width="180">
          <template #default="{ row }">{{ formatTime(row.download_time) }}</template>
        </el-table-column>
        <el-table-column label="操作" width="80" align="center">
          <template #default="{ row }">
            <el-button size="small" @click="openCourtDocFile(row)">打开</el-button>
          </template>
        </el-table-column>
      </el-table>
      <el-empty v-else description="暂无法院文书" />
      <template #footer>
        <el-button @click="showCourtDocsDialog = false">关闭</el-button>
      </template>
    </el-dialog>

    <!-- 文书案号归类对话框 -->
    <el-dialog v-model="showAssignDialog" title="归类文书案号" width="480px">
      <div style="margin-bottom:12px;font-size:13px;color:#606266;">
        当前文件：<b>{{ assignDoc?.document_name }}</b>
      </div>
      <el-form label-width="70px" size="small">
        <el-form-item label="案号">
          <el-select
            v-model="assignTargetCaseNumber"
            filterable
            allow-create
            default-first-option
            placeholder="选择已有案号，或输入新案号"
            style="width:100%;"
          >
            <el-option v-for="cn in allCaseNumbers" :key="cn" :label="cn" :value="cn" />
          </el-select>
        </el-form-item>
        <el-form-item label="说明">
          <span style="font-size:12px;color:#909399;">可从下拉选择已有案号；没有合适案号时，直接输入新案号即可创建并归类。</span>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showAssignDialog = false">取消</el-button>
        <el-button type="primary" :disabled="!assignTargetCaseNumber.trim()" @click="confirmAssignDoc">确定归类</el-button>
      </template>
    </el-dialog>

    <!-- 缺失文件清单对话框 -->
    <el-dialog v-model="showMissingDocsDialog" title="文件缺失清单" width="640px">
      <el-alert
        type="warning"
        :closable="false"
        show-icon
        title="以下文书在本地未找到对应文件，可手动将文件移回法院文书下载目录后再次点击「校验文件位置」"
        style="margin-bottom:12px;"
      />
      <el-table :data="missingDocs" stripe size="small" style="width:100%" max-height="360">
        <el-table-column prop="document_name" label="文档名称" min-width="180" show-overflow-tooltip />
        <el-table-column prop="file_path" label="记录中的路径" min-width="240" show-overflow-tooltip />
      </el-table>
      <template #footer>
        <el-button @click="showMissingDocsDialog = false">关闭</el-button>
      </template>
    </el-dialog>

    <!-- 历史同步进度对话框 -->
    <el-dialog v-model="showSyncDialog" :title="`同步历史记录 - ${physicalDevices.labelFor(currentSyncSerial)}`" width="480px" :close-on-click-modal="false">
      <div v-if="syncProgress[currentSyncSerial]">
        <!-- 通话记录 -->
        <div style="margin-bottom: 12px;">
          <div style="display:flex;align-items:center;gap:8px;">
            <span>📞 通话记录:</span>
            <span>{{ syncProgress[currentSyncSerial].calls?.current || 0 }} / {{ syncProgress[currentSyncSerial].calls?.total || 0 }}</span>
            <el-tag v-if="syncProgress[currentSyncSerial].calls?.total > 0 && syncProgress[currentSyncSerial].calls?.current >= syncProgress[currentSyncSerial].calls?.total" size="small" type="success">✓</el-tag>
            <el-tag v-else-if="syncProgress[currentSyncSerial].phase === 'calls'" size="small" type="warning">⏳</el-tag>
          </div>
        </div>

        <!-- 短信记录 -->
        <div style="margin-bottom: 12px;">
          <div style="display:flex;align-items:center;gap:8px;">
            <span>💬 短信记录:</span>
            <span>{{ syncProgress[currentSyncSerial].sms?.current || 0 }} / {{ syncProgress[currentSyncSerial].sms?.total || 0 }}</span>
            <el-tag v-if="syncProgress[currentSyncSerial].sms?.total > 0 && syncProgress[currentSyncSerial].sms?.current >= syncProgress[currentSyncSerial].sms?.total" size="small" type="success">✓</el-tag>
            <el-tag v-else-if="syncProgress[currentSyncSerial].phase === 'sms'" size="small" type="warning">⏳</el-tag>
          </div>
          <div v-if="(syncProgress[currentSyncSerial].pdfCount || 0) > 0" style="margin-left: 28px; font-size: 12px; color: #909399;">
            └ 法院PDF: {{ syncProgress[currentSyncSerial].pdfCount }} 个已下载
          </div>
        </div>

        <!-- 彩信记录 -->
        <div style="margin-bottom: 16px;">
          <div style="display:flex;align-items:center;gap:8px;">
            <span>📷 彩信记录:</span>
            <span>{{ syncProgress[currentSyncSerial].mms?.current || 0 }} / {{ syncProgress[currentSyncSerial].mms?.total || 0 }}</span>
            <el-tag v-if="syncProgress[currentSyncSerial].mms?.total > 0 && syncProgress[currentSyncSerial].mms?.current >= syncProgress[currentSyncSerial].mms?.total" size="small" type="success">✓</el-tag>
            <el-tag v-else-if="syncProgress[currentSyncSerial].phase === 'mms'" size="small" type="warning">⏳</el-tag>
          </div>
        </div>

        <!-- 总体进度条 -->
        <div v-if="syncProgress[currentSyncSerial].phase !== 'completed'">
          <el-progress :percentage="syncOverallPercentage" :stroke-width="16" :text-inside="true" />
        </div>

        <!-- 完成汇总 -->
        <el-alert v-if="syncProgress[currentSyncSerial].phase === 'completed'"
          :title="`同步完成：通话${syncProgress[currentSyncSerial].completed?.calls?.inserted || 0}条，短信${syncProgress[currentSyncSerial].completed?.sms?.inserted || 0}条，彩信${syncProgress[currentSyncSerial].completed?.mms?.inserted || 0}条`"
          type="success" :closable="false" show-icon />
        <el-alert v-if="syncProgress[currentSyncSerial].phase === 'completed' && syncProgress[currentSyncSerial].completed?.cancelled"
          title="同步已被取消" type="warning" :closable="false" show-icon style="margin-top:8px;" />
        <el-alert v-if="syncProgress[currentSyncSerial].phase === 'error'"
          :title="`同步出错: ${syncProgress[currentSyncSerial].error || '未知错误'}`"
          type="error" :closable="false" show-icon />
      </div>
      <div v-else style="text-align:center;padding:40px;color:#909399;">
        正在准备同步...
      </div>

      <template #footer>
        <el-button v-if="syncProgress[currentSyncSerial]?.phase !== 'completed' && syncProgress[currentSyncSerial]?.phase !== 'error'"
          @click="cancelSyncDevice(currentSyncSerial)">取消同步</el-button>
        <el-button @click="closeSyncDialog">关闭</el-button>
      </template>
    </el-dialog>

    <!-- 彩信附件查看对话框 -->
    <el-dialog v-model="showAttachmentDialog" title="彩信附件" width="600px">
      <div v-if="currentMmsAttachments.length === 0" style="text-align:center;padding:20px;color:#999;">
        暂无附件信息
      </div>
      <div v-else style="display:flex;flex-wrap:wrap;gap:12px;">
        <div v-for="att in currentMmsAttachments" :key="att.id" class="attachment-card">
          <div v-if="att.content_type && att.content_type.startsWith('image/') && att.filepath">
            <img :src="filePathToUrl(att.filepath)" style="max-width:200px;max-height:200px;border-radius:4px;" />
          </div>
          <div v-else class="attachment-icon">
            📄
          </div>
          <div class="attachment-info">
            <div class="attachment-name">{{ att.filename || '未知文件' }}</div>
            <div class="attachment-meta">{{ att.content_type }}</div>
            <div class="attachment-meta" v-if="att.file_size > 0">{{ (att.file_size / 1024).toFixed(1) }} KB</div>
            <div class="attachment-meta" v-if="!att.filepath" style="color:#999;">(未下载)</div>
          </div>
        </div>
      </div>
      <template #footer>
        <el-button @click="showAttachmentDialog = false">关闭</el-button>
      </template>
    </el-dialog>

    <!-- 新建/编辑开庭对话框 -->
    <el-dialog v-model="showHearingDialog" :title="editingHearingId ? '编辑开庭' : '新建开庭'" width="500px" @close="resetHearingForm()">
      <el-form label-width="90px" size="small" @submit.prevent>
        <el-form-item label="法院名称" required>
          <el-input v-model="hearingForm.court_name" placeholder="如：宣威市人民法院" />
        </el-form-item>
        <el-form-item label="案号" required>
          <el-input v-model="hearingForm.case_number" placeholder="如：（2026）云0381民初3259号" />
        </el-form-item>
        <el-form-item label="开庭时间" required>
          <el-date-picker v-model="hearingForm.hearing_time" type="datetime" placeholder="选择开庭时间" format="YYYY-MM-DD HH:mm" value-format="YYYY-MM-DD HH:mm:ss" style="width:100%;" />
        </el-form-item>
        <el-form-item label="开庭地点">
          <el-input v-model="hearingForm.hearing_location" placeholder="如：第十审判法庭" />
        </el-form-item>
        <el-form-item label="备注">
          <el-input v-model="hearingForm.notes" type="textarea" :rows="2" placeholder="备注信息" />
        </el-form-item>
        <el-form-item label="关联传票">
          <div style="display:flex;gap:8px;width:100%;align-items:center;">
            <el-input v-model="hearingForm.source_pdf_path" placeholder="选择传票 PDF 文件" readonly style="flex:1;" />
            <el-button size="small" @click="pickSubpoenaPdf">选择 PDF</el-button>
            <el-button v-if="hearingForm.source_pdf_path" size="small" type="danger" @click="hearingForm.source_pdf_path = ''">清除</el-button>
          </div>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showHearingDialog = false">取消</el-button>
        <el-button type="primary" @click="submitHearing">{{ editingHearingId ? '保存' : '确定' }}</el-button>
      </template>
    </el-dialog>

    <!-- 编辑法院文书对话框（重命名 / 改案号） -->
    <el-dialog v-model="showCourtDocEditDialog" title="编辑法院文书" width="480px" @close="courtDocEditForm.id = null">
      <el-form label-width="80px" size="small" @submit.prevent>
        <el-form-item label="文件名">
          <el-input v-model="courtDocEditForm.document_name" />
        </el-form-item>
        <el-form-item label="案号">
          <el-select
            v-model="courtDocEditForm.case_number"
            filterable
            allow-create
            default-first-option
            placeholder="选择已有案号，或输入新案号"
            style="width:100%;"
          >
            <el-option v-for="cn in allCaseNumbers" :key="cn" :label="cn" :value="cn" />
          </el-select>
        </el-form-item>
        <el-form-item label="路径">
          <span style="font-size:12px;color:#909399;word-break:break-all;">{{ courtDocEditForm.file_path }}</span>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showCourtDocEditDialog = false">取消</el-button>
        <el-button type="primary" @click="saveCourtDocEdit">保存</el-button>
      </template>
    </el-dialog>
  </el-container>
</template>

<script setup>
import { ref, reactive, computed, onMounted, onBeforeUnmount } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import DeviceListPanel from './components/DeviceListPanel.vue'
import CasesPage from './components/CasesPage.vue'
import CallRecordingsPage from './components/CallRecordingsPage.vue'
import CallRecordingHomeCard from './components/CallRecordingHomeCard.vue'
import CallRecordingSettings from './components/CallRecordingSettings.vue'
import { useCallRecordingsStore } from './stores/callRecordings'
import { useDevicesStore } from './stores/devices'
import {
  confidenceLabel,
  confidenceTagType,
  monitoredLabel,
  pendingReasonShortLabel,
  physicalChannelSummary,
  shortCanonicalLabel,
  transportKindLabel,
} from './deviceIdentity/display'

// --- State ---
const activeTab = ref('dashboard')
const callRecordings = useCallRecordingsStore()
// T4 物理设备折叠视图（仪表盘 + DeviceListPanel 共享 store 与同一份事件订阅）
const physicalDevices = useDevicesStore()
const devices = ref({})
const deviceNames = ref({})
const phoneNumber = ref('')
const monitoredDevices = reactive(new Set())
const events = ref([])
const calls = ref([])
const smsList = ref([])
const smsGroups = ref([])
const smsGroupsTotal = ref(0)
const smsGroupsPage = ref(1)
const SMS_GROUP_PAGE_SIZE = 20
const currentSmsGroup = ref(null)
const currentSmsMessages = ref([])
const smsSearch = ref('')
const smsSearching = ref(false)
const smsSearchResults = ref([])
const mmsList = ref([])
const rules = ref([])

// Pagination state
const PAGE_SIZE = 20
const callsPage = ref(1)
const callsTotal = ref(0)
const smsPage = ref(1)
const smsTotal = ref(0)
const mmsPage = ref(1)
const mmsTotal = ref(0)
const showAttachmentDialog = ref(false)
const currentMmsAttachments = ref([])
const courtDocs = ref([])
const courtDocGroups = ref([])
const courtDocExpanded = ref([])
const groupDocs = reactive({})
const groupDocsLoading = reactive({})
const courtDocSearch = ref('')
const courtDocSearching = ref(false)
const courtDocSearchResults = ref([])
const courtDocTab = ref('all')
const expandedCases = reactive({})
const autoArchivingId = ref(null)
const verifyingDocPaths = ref(false)
const showMissingDocsDialog = ref(false)
const missingDocs = ref([])
const unassignedDocs = ref([])
const allCaseNumbers = ref([])
const showAssignDialog = ref(false)
const assignDoc = ref(null)
const assignTargetCaseNumber = ref('')
const showCourtDocEditDialog = ref(false)
const courtDocEditForm = reactive({ id: null, document_name: '', case_number: '', file_path: '' })
const courtDocCounts = ref({})
const showCourtDocsDialog = ref(false)
const currentSmsCourtDocs = ref([])
const testCourtUrl = ref('')
const courtTesting = ref(false)
const courtRepairing = ref(false)
const courtRepairResult = ref(null)
const showRepairDetail = ref(false)

// Dashboard (仪表盘) state
const dash = reactive({
  calls: 0,
  sms: 0,
  mms: 0,
  docs: 0,
  hearings: 0,
  upcomingHearings: [],
  recentDocs: [],
})

// Court hearing (开庭日历) state
const calendarDate = ref(new Date())
const hearings = ref([])
const hearingDates = ref(new Set())
const showHearingDialog = ref(false)
const editingHearingId = ref(null)
const hearingFilter = ref('upcoming')
const selectedDate = ref(null)
const pushingAll = ref(false)
const hearingSubpoenas = reactive({})
const hearingForm = reactive({
  court_name: '',
  case_number: '',
  hearing_time: '',
  hearing_location: '',
  notes: '',
  source_type: 'manual',
  source_sms_id: null,
  source_pdf_path: '',
})

// Batch download state
const batchText = ref('')
const batchDownloading = ref(false)
const batchResult = ref(null)
const downloadDir = ref('')

// Legal document (法律文书) state — manual upload module (integrated into
// the 法院文书 page). Each item in `legalDocPendingFiles` represents a file
// the user has chosen but not yet committed. The user can override the case
// number and the display name before the actual copy + DB insert happens.
const isLegalDocDragging = ref(false)
const legalDocUploading = ref(false)
const legalDocPendingFiles = ref([])
const legalDocDetectedCaseNumber = ref('')

// Sync state
const syncProgress = ref({})       // { [serial]: { phase, calls, sms, mms, pdfCount, completed, error } }
const showSyncDialog = ref(false)
const currentSyncSerial = ref('')
const syncingDevices = computed(() => new Set(
  Object.keys(syncProgress.value).filter(k => {
    const p = syncProgress.value[k];
    return p && p.phase !== 'completed' && p.phase !== 'error';
  })
))
const syncOverallPercentage = computed(() => {
  const s = syncProgress.value[currentSyncSerial.value];
  if (!s) return 0;
  // Each phase contributes 33% (calls, sms, mms)
  let pct = 0;
  const phases = ['calls', 'sms', 'mms'];
  let totalWeight = 0;
  for (const ph of phases) {
    const phaseData = s[ph];
    if (phaseData && phaseData.total > 0) {
      pct += (phaseData.current / phaseData.total) * (1 / 3);
    }
    totalWeight += 1 / 3;
  }
  // If no phases have data yet, but a phase is in progress
  if (pct === 0 && s.phase) {
    return 5; // Show initial progress
  }
  return Math.min(Math.round(pct * 100), 99);
})

const showConnectDialog = ref(false)

// ===== iPhone 备份导入状态 =====
const showIosWizard = ref(false)
const iosStep = ref(0)
const iosScanning = ref(false)
const iosVerifying = ref(false)
const iosBackupOptions = ref([])
const iosBackupDir = ref('')
const iosUdid = ref('')
const iosPassword = ref('')
const iosRememberPw = ref(false)
const iosVerifyInfo = ref('')
const iosVerifyError = ref('')
const iosOpts = reactive({ importSms: true, importCalls: true, processCourtLinks: true })
const iosImportingUdid = ref('')
const iosProgressPct = ref(0)
const iosProgressText = ref('')
const iosReport = ref(null)
const iosDevices = ref([])
const renamingIosUdid = ref('')
const renamingIosName = ref('')

function resetIosWizard() {
  iosStep.value = 0
  iosBackupDir.value = ''
  iosUdid.value = ''
  iosPassword.value = ''
  iosRememberPw.value = false
  iosVerifyInfo.value = ''
  iosVerifyError.value = ''
  iosReport.value = null
  iosProgressPct.value = 0
  iosProgressText.value = ''
  iosOpts.importSms = true
  iosOpts.importCalls = true
  iosOpts.processCourtLinks = true
}

async function openIosWizard() {
  resetIosWizard()
  showIosWizard.value = true
  await loadIosBackupOptions()
}

async function openIosWizardForDevice(row) {
  resetIosWizard()
  showIosWizard.value = true
  iosBackupDir.value = row.backup_dir || ''
  iosUdid.value = row.udid
  const stored = await window.electronAPI.iosGetStoredPassword(row.udid).catch(() => '')
  if (stored) {
    iosPassword.value = stored
    iosVerifyInfo.value = '已找到记住的密码，点“验证并继续”即可。'
  }
  if (!row.backup_dir) await loadIosBackupOptions()
}

async function loadIosBackupOptions() {
  iosScanning.value = true
  try {
    const roots = await window.electronAPI.iosListBackupRoots()
    const opts = []
    for (const r of roots || []) {
      if (!r.exists) continue
      for (const d of r.devices || []) {
        opts.push({ dir: d.path, label: `${d.udid.slice(0, 8)}…（${d.path}）` })
      }
    }
    iosBackupOptions.value = opts
  } finally {
    iosScanning.value = false
  }
}

async function selectIosBackupDir() {
  const dir = await window.electronAPI.iosSelectBackupDir()
  if (!dir) return
  const udid = dir.split(/[\\/]/).pop() || ''
  iosBackupDir.value = dir
  iosUdid.value = udid
}

async function verifyIosBackup() {
  iosVerifying.value = true
  iosVerifyError.value = ''
  iosVerifyInfo.value = ''
  try {
    const r = await window.electronAPI.iosVerifyBackup(iosBackupDir.value, iosPassword.value)
    if (r.ok) {
      if (!iosUdid.value) iosUdid.value = iosBackupDir.value.split(/[\\/]/).pop() || ''
      const ver = r.iosVersion ? `，iOS ${r.iosVersion}` : ''
      iosVerifyInfo.value = `验证成功：短信 ${r.smsCount} 条、通话 ${r.callCount} 条${ver}`
      iosStep.value = 1
    } else {
      iosVerifyError.value = r.error || '验证失败'
    }
  } catch (e) {
    iosVerifyError.value = String(e.message || e)
  } finally {
    iosVerifying.value = false
  }
}

async function startIosImport() {
  iosStep.value = 2
  iosReport.value = null
  iosProgressPct.value = 0
  iosProgressText.value = '准备中…'
  iosImportingUdid.value = iosUdid.value
  try {
    const res = await window.electronAPI.iosImport({
      backupDir: iosBackupDir.value,
      udid: iosUdid.value,
      password: iosPassword.value,
      options: { ...iosOpts },
      rememberPassword: iosRememberPw.value,
    })
    if (res.success) {
      iosReport.value = res.report
      iosProgressPct.value = 100
      iosProgressText.value = '导入完成'
      loadIosDevices()
      loadDashboard()
    } else {
      iosReport.value = { errors: [res.error || '导入失败'], calls: { inserted: 0, skipped: 0 }, sms: { inserted: 0, skipped: 0 }, mms: { inserted: 0, skipped: 0, attachments: 0 } }
      iosProgressText.value = '导入失败'
    }
  } catch (e) {
    iosReport.value = { errors: [String(e.message || e)], calls: { inserted: 0, skipped: 0 }, sms: { inserted: 0, skipped: 0 }, mms: { inserted: 0, skipped: 0, attachments: 0 } }
    iosProgressText.value = '导入失败'
  } finally {
    iosImportingUdid.value = ''
  }
}

function cancelIosImport() {
  if (iosUdid.value) window.electronAPI.iosCancelImport(iosUdid.value)
}

function onIosImportProgress(p) {
  if (p.udid !== iosUdid.value) return
  const total = p.total || 1
  const done = p.done || 0
  iosProgressPct.value = Math.min(99, Math.round((done / total) * 100))
  const names = { sms: '正在导入短信', mms: '正在处理 MMS 附件', calls: '正在导入通话记录', court: '正在处理法院文书链接' }
  iosProgressText.value = `${names[p.phase] || p.phase} ${done}/${total}`
}

function closeIosWizard() {
  showIosWizard.value = false
  iosReport.value = null
}

async function loadIosDevices() {
  iosDevices.value = (await window.electronAPI.iosGetDevices().catch(() => [])) || []
}

function startIosRename(row) {
  renamingIosUdid.value = row.udid
  renamingIosName.value = deviceNames.value[row.udid] || row.device_name || ''
}

async function saveIosRename(row) {
  if (renamingIosUdid.value !== row.udid) return
  renamingIosUdid.value = ''
  const name = (renamingIosName.value || '').trim()
  if (!name || name === row.device_name) return
  await window.electronAPI.setDeviceName(row.udid, name)
  deviceNames.value[row.udid] = name
  loadIosDevices()
}

async function removeIosDevice(row) {
  try {
    await ElMessageBox.confirm(
      `确定移除 iPhone 设备 ${row.device_name || row.udid.slice(0, 12) + '…'}？已导入的通话/短信数据不会被删除。`,
      '移除设备', { type: 'warning' })
  } catch { return }
  await window.electronAPI.iosRemoveDevice(row.udid)
  loadIosDevices()
}
const showRuleDialog = ref(false)
const editingRuleId = ref(null)
const connecting = ref(false)

const connectForm = reactive({ ip: '', port: '5555', pairPort: '', pairCode: '' })
const ruleForm = reactive({ device_serial: '', sender_number: '', wecom_agentid: '', wecom_secret: '', wecom_name: '', wecom_corpid: '', wecom_users: '' })
const settingsForm = reactive({ local_notification_enabled: 'true', notification_type: 'WeCom', wecom_webhook: '', tg_bot_token: '', tg_chat_id: '', court_enabled: 'false', court_download_dir: '', wecom_smartsheet_webhook: '' })
const aiConfigForm = reactive({ api_url: 'https://ark.cn-beijing.volces.com/api/v3/chat/completions', api_key: '', model: 'doubao-vision-pro-32k' })

// --- Computed ---
const deviceList = computed(() => {
  return Object.keys(devices.value).map(serial => ({
    serial,
    state: devices.value[serial]
  }))
})

// ---- 仪表盘时钟：NTP 同步 + 写死东八区 ----
const nowEpochMs = ref(Date.now())
const ntpSource = ref('local')
let clockTimer = null
let ntpRefreshTimer = null

// 将 epoch 毫秒按东八区（Asia/Shanghai）格式化为 年月日 星期 时分秒
const formatCstDateTime = (epochMs) => {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    weekday: 'long',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(new Date(epochMs))
  const map = {}
  for (const p of parts) map[p.type] = p.value
  return `${map.year}年${map.month}月${map.day}日 ${map.weekday} ${map.hour}:${map.minute}:${map.second}`
}

const todayStr = computed(() => formatCstDateTime(nowEpochMs.value))

// Use the same (NTP-synchronised) East-8 date for all day-based calculations.
// Keeping the date as YYYY-MM-DD also avoids browser timezone/DST differences
// when hearing_time is stored as a local date-time string.
const cstDateKey = (epochMs) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(epochMs))
  const map = {}
  for (const p of parts) map[p.type] = p.value
  return `${map.year}-${map.month}-${map.day}`
}

const todayDateKey = computed(() => cstDateKey(nowEpochMs.value))

const syncNtpTime = async () => {
  try {
    const res = await window.electronAPI.getNtpTime()
    if (res && res.epochMs) {
      nowEpochMs.value = res.epochMs
      ntpSource.value = res.source || 'local'
    }
  } catch (e) { console.error(e) }
}

const initClock = () => {
  syncNtpTime()
  if (clockTimer) clearInterval(clockTimer)
  clockTimer = setInterval(() => { nowEpochMs.value += 1000 }, 1000)
  // 每 10 分钟重新与 NTP 校准，防止漂移
  if (ntpRefreshTimer) clearInterval(ntpRefreshTimer)
  ntpRefreshTimer = setInterval(syncNtpTime, 600000)
}

// Auto-expand settings sub-menu when activeTab is a settings child
const settingsOpen = computed(() => {
  const settingsChildren = ['devices', 'rules', 'settings', 'ai-config', 'call-audio-settings']
  return settingsChildren.includes(activeTab.value) ? ['settings-group'] : []
})

// Filtered hearings based on current filter
const filteredHearings = computed(() => {
  if (hearingFilter.value === 'upcoming') {
    // Include today and all future dates (compare date-only strings, local time)
    const today = formatTodayStr()
    return hearings.value.filter(h => h.hearing_time >= today)
  }
  if (hearingFilter.value === 'date' && selectedDate.value) {
    // selectedDate.value is already "YYYY-MM-DD" string from calendar data.day
    const dateStr = selectedDate.value
    return hearings.value.filter(h => h.hearing_time.startsWith(dateStr))
  }
  return hearings.value
})

// --- Helpers ---
const onMenuSelect = (index) => {
  activeTab.value = index
  if (index === 'dashboard') {
    // Refresh the dashboard when it becomes visible instead of keeping the
    // snapshot from the previous visit.
    loadHearings()
    loadDashboard()
  } else if (index === 'court-docs') {
    // Refresh the grouping + assign-dropdown when the page becomes visible
    // (covers manual uploads done from other pages / devices).
    loadCourtDocGroups()
    window.electronAPI.getAllCaseNumbers(1000).then(v => { allCaseNumbers.value = v || [] }).catch(() => {})
  }
}

const formatTime = (t) => {
  if (!t) return '-'
  try {
    return new Date(t).toLocaleString()
  } catch { return t }
}

const eventTagType = (type) => {
  if (type.includes('短信') || type.includes('SMS')) return 'success'
  if (type.includes('通话') || type.includes('Call')) return 'warning'
  if (type.includes('错误')) return 'danger'
  return 'info'
}

const directionTagType = (d) => {
  if (d === '呼入') return 'success'
  if (d === '呼出') return 'warning'
  if (d === '未接' || d === '拒接') return 'danger'
  return 'info'
}

// Convert Windows file path to valid file:// URL
// E.g. C:\Users\...\image.jpg → file:///C:/Users/.../image.jpg
const filePathToUrl = (fp) => {
  if (!fp) return ''
  return 'file:///' + fp.replace(/\\/g, '/').replace(/^[a-zA-Z]:\//, (m) => m) // Keep drive letter
}

const addEvent = (type, serial, data) => {
  events.value.unshift({
    time: new Date().toLocaleString(),
    type, serial,
    data: typeof data === 'string' ? data : JSON.stringify(data)
  })
  if (events.value.length > 100) events.value.length = 100
}

// --- Device Management ---
const getDevices = async () => {
  try {
    devices.value = await window.electronAPI.getDevices()
    deviceNames.value = await window.electronAPI.getAllDeviceNames()
  } catch (e) { console.error(e) }
}

const getPhoneNumber = async (serial) => {
  try {
    phoneNumber.value = await window.electronAPI.getDevicePhoneNumber(serial)
  } catch (e) { console.error(e) }
}

// --- T4 物理设备视图辅助（口径函数全在 deviceIdentity/display.ts，这里不写文案判定）---
const isPhysicalMonitored = (row) => {
  // T5b2：监控灯按物理设备记账（保活态 active 为 null 也保持亮）
  return physicalDevices.monitoredPhysical.has(row.canonicalId)
}

// 监控开关：与 DeviceListPanel.toggleMonitor 同一语义（canonical id 启停，监控态由 store 回读）
const togglePhysicalMonitoring = async (row, enabled) => {
  if (enabled) {
    const r = await physicalDevices.startMonitoring(row.canonicalId)
    if (!r.ok) { ElMessage.error(r.error || '启动监控失败'); return }
  } else {
    // T5b2：保活态 activeTransportSerial 为 null 也必须能停（按 canonicalId 停）
    await physicalDevices.stopMonitoring(row.canonicalId)
  }
}

const toggleMonitoring = async (serial) => {
  try {
    if (monitoredDevices.has(serial)) {
      await window.electronAPI.stopMonitoring(serial)
      monitoredDevices.delete(serial)
      addEvent('监控停止', serial, '')
    } else {
      await window.electronAPI.startMonitoring(serial)
      monitoredDevices.add(serial)
      addEvent('监控开始', serial, '')
    }
  } catch (e) { console.error(e) }
}

const editDeviceName = async (serial) => {
  const { ElMessageBox } = await import('element-plus')
  try {
    const { value } = await ElMessageBox.prompt('输入设备显示名称', '命名设备', {
      inputValue: deviceNames.value[serial] || '',
      confirmButtonText: '保存',
      cancelButtonText: '取消'
    })
    await window.electronAPI.setDeviceName(serial, value)
    deviceNames.value[serial] = value
    ElMessage.success('已保存')
  } catch { /* cancelled */ }
}

const disconnectDev = async (serial) => {
  try {
    await window.electronAPI.disconnectDevice(serial)
    ElMessage.success('已断开')
    getDevices()
  } catch (e) { console.error(e) }
}

const connectDev = async () => {
  connecting.value = true
  try {
    const target = `${connectForm.ip}:${connectForm.port}`
    const res = await window.electronAPI.connectDevice(target)
    if (res.success && res.output.toLowerCase().includes('connected') && !res.output.toLowerCase().includes('failed')) {
      ElMessage.success('连接成功')
      showConnectDialog.value = false
      getDevices()
    } else {
      ElMessage.error(`连接失败: ${res.output}`)
    }
  } catch (e) { ElMessage.error(e.message) }
  connecting.value = false
}

const pairAndConnect = async () => {
  connecting.value = true
  try {
    const pairRes = await window.electronAPI.pairDevice(connectForm.ip, connectForm.pairPort, connectForm.pairCode)
    if (pairRes.success && pairRes.output.includes('Successfully paired')) {
      const target = `${connectForm.ip}:${connectForm.port}`
      const connRes = await window.electronAPI.connectDevice(target)
      if (connRes.success) {
        ElMessage.success('配对并连接成功')
        showConnectDialog.value = false
        getDevices()
      } else {
        ElMessage.warning(`配对成功但连接失败: ${connRes.output}`)
      }
    } else {
      ElMessage.error(`配对失败: ${pairRes.output}`)
    }
  } catch (e) { ElMessage.error(e.message) }
  connecting.value = false
}

// --- Data Loading ---
const loadCalls = async () => {
  try {
    const offset = (callsPage.value - 1) * PAGE_SIZE
    calls.value = await window.electronAPI.getCalls(PAGE_SIZE, offset)
    callsTotal.value = await window.electronAPI.getCallsCount()
  } catch (e) { console.error(e) }
}
const loadCallsPage = (page) => { callsPage.value = page; loadCalls() }

const loadSms = async () => {
  try {
    const offset = (smsPage.value - 1) * PAGE_SIZE
    smsList.value = await window.electronAPI.getSms(PAGE_SIZE, offset)
    smsTotal.value = await window.electronAPI.getSmsCount()
    const smsIds = smsList.value.map(s => s.id).filter(Boolean)
    if (smsIds.length > 0) {
      courtDocCounts.value = await window.electronAPI.getCourtDocCountsBySms(smsIds)
    }
  } catch (e) { console.error(e) }
}
const loadSmsPage = (page) => { smsPage.value = page; loadSms() }

const loadSmsGroups = async () => {
  try {
    const offset = (smsGroupsPage.value - 1) * SMS_GROUP_PAGE_SIZE
    smsGroups.value = await window.electronAPI.getSmsGroups(SMS_GROUP_PAGE_SIZE, offset)
    smsGroupsTotal.value = await window.electronAPI.getSmsGroupsCount()
  } catch (e) { console.error(e) }
}

const loadSmsGroupsPage = (page) => { smsGroupsPage.value = page; loadSmsGroups() }

const loadSmsMessages = async (number) => {
  try {
    currentSmsMessages.value = await window.electronAPI.getSmsByNumber(number, 500)
    const smsIds = currentSmsMessages.value.map(s => s.id).filter(Boolean)
    if (smsIds.length > 0) {
      courtDocCounts.value = await window.electronAPI.getCourtDocCountsBySms(smsIds)
    }
  } catch (e) { console.error(e) }
}

const selectSmsGroup = (g) => {
  currentSmsGroup.value = g.number
  loadSmsMessages(g.number)
}

const togglePinSms = async (g) => {
  try {
    if (g.pinned_at) {
      await window.electronAPI.unpinSmsNumber(g.number)
      ElMessage.success(`已取消置顶：${g.number}`)
    } else {
      await window.electronAPI.pinSmsNumber(g.number)
      ElMessage.success(`已置顶：${g.number}`)
    }
    loadSmsGroups()
  } catch (e) { console.error(e) }
}

const doSmsSearch = async () => {
  const kw = smsSearch.value.trim()
  if (!kw) { backFromSmsSearch(); return }
  smsSearching.value = true
  try {
    smsSearchResults.value = await window.electronAPI.searchSms(kw, 500)
  } catch (e) { console.error(e) }
}

const backFromSmsSearch = () => {
  smsSearching.value = false
  smsSearchResults.value = []
  loadSmsGroups()
}

const openSmsSearchResult = (row) => {
  smsSearch.value = ''
  smsSearching.value = false
  smsSearchResults.value = []
  selectSmsGroup({ number: row.number })
}

const formatSmsTime = (t) => {
  if (!t) return ''
  try {
    const d = new Date(t)
    const now = new Date()
    if (d.toDateString() === now.toDateString()) {
      return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
    }
    return d.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
  } catch { return t }
}

const loadMms = async () => {
  try {
    const offset = (mmsPage.value - 1) * PAGE_SIZE
    mmsList.value = await window.electronAPI.getMms(PAGE_SIZE, offset)
    mmsTotal.value = await window.electronAPI.getMmsCount()
  } catch (e) { console.error(e) }
}
const loadMmsPage = (page) => { mmsPage.value = page; loadMms() }

const showMmsAttachments = async (row) => {
  try {
    const atts = await window.electronAPI.getMmsAttachments(row.id)
    currentMmsAttachments.value = atts || []
    showAttachmentDialog.value = true
  } catch (e) { console.error(e) }
}

const loadRules = async () => {
  try { rules.value = await window.electronAPI.getRules() } catch (e) { console.error(e) }
}

// --- Rules ---
const addNewRule = async () => {
  try {
    const usersStr = JSON.stringify(ruleForm.wecom_users.split(',').map(s => s.trim()).filter(Boolean))
    await window.electronAPI.addRule({ ...ruleForm, wecom_users: usersStr })
    ElMessage.success('规则已添加')
    showRuleDialog.value = false
    editingRuleId.value = null
    resetRuleForm()
    loadRules()
  } catch (e) { ElMessage.error(e.message) }
}

const openAddRule = () => {
  editingRuleId.value = null
  resetRuleForm()
  showRuleDialog.value = true
}

const editRule = (row) => {
  editingRuleId.value = row.id
  ruleForm.device_serial = row.device_serial
  ruleForm.sender_number = row.sender_number
  ruleForm.wecom_agentid = row.wecom_agentid
  ruleForm.wecom_secret = row.wecom_secret
  ruleForm.wecom_name = row.wecom_name
  ruleForm.wecom_corpid = row.wecom_corpid
  // Convert JSON array back to comma-separated string for editing
  try {
    const users = JSON.parse(row.wecom_users)
    ruleForm.wecom_users = Array.isArray(users) ? users.join(',') : row.wecom_users
  } catch {
    ruleForm.wecom_users = row.wecom_users
  }
  showRuleDialog.value = true
}

const saveRule = async () => {
  try {
    const usersStr = JSON.stringify(ruleForm.wecom_users.split(',').map(s => s.trim()).filter(Boolean))
    await window.electronAPI.updateRule(editingRuleId.value, { ...ruleForm, wecom_users: usersStr })
    ElMessage.success('规则已更新')
    showRuleDialog.value = false
    editingRuleId.value = null
    resetRuleForm()
    loadRules()
  } catch (e) { ElMessage.error(e.message) }
}

const submitRule = () => {
  if (editingRuleId.value) {
    saveRule()
  } else {
    addNewRule()
  }
}

const resetRuleForm = () => {
  Object.assign(ruleForm, { device_serial: '', sender_number: '', wecom_agentid: '', wecom_secret: '', wecom_name: '', wecom_corpid: '', wecom_users: '' })
}

const removeRule = async (id) => {
  try {
    await window.electronAPI.deleteRule(id)
    ElMessage.success('已删除')
    loadRules()
  } catch (e) { ElMessage.error(e.message) }
}

// --- Court Hearings (开庭日历) ---
const formatTodayStr = () => todayDateKey.value

const formatDateStr = (d) => {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

const formatHearingTime = (t) => {
  if (!t) return '-'
  try {
    const d = new Date(t)
    return d.toLocaleString('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', weekday: 'short' })
  } catch { return t }
}

const hearingMonthDay = (t) => {
  if (!t) return '-'
  try {
    const d = new Date(t)
    return `${d.getMonth() + 1}月${d.getDate()}日`
  } catch { return '-' }
}

const hearingWeekday = (t) => {
  if (!t) return ''
  try {
    return new Date(t).toLocaleDateString('zh-CN', { weekday: 'short' })
  } catch { return '' }
}

const hearingClock = (t) => {
  if (!t) return ''
  try {
    return new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  } catch { return '' }
}

const hearingDateKey = (t) => {
  if (!t) return ''
  const match = String(t).match(/^(\d{4}-\d{2}-\d{2})/)
  return match ? match[1] : ''
}

const hearingDaysUntil = (t) => {
  const targetKey = hearingDateKey(t)
  if (!targetKey) return 999

  // Access the computed clock date so Vue re-evaluates this value when the
  // date changes while the dashboard remains open.
  const todayKey = todayDateKey.value
  const target = Date.parse(`${targetKey}T00:00:00Z`)
  const today = Date.parse(`${todayKey}T00:00:00Z`)
  if (!Number.isFinite(target) || !Number.isFinite(today)) return 999
  return Math.round((target - today) / 86400000)
}

const hearingDaysLabel = (t) => {
  const days = hearingDaysUntil(t)
  if (days < 0) return '已过期'
  if (days === 0) return '今天'
  if (days === 1) return '明天'
  return `${days} 天后`
}

const loadDashboard = async () => {
  try {
    const [calls, sms, mms, docs, hearings, upcoming, recent] = await Promise.all([
      window.electronAPI.getCallsCount(),
      window.electronAPI.getSmsCount(),
      window.electronAPI.getMmsCount(),
      window.electronAPI.getCourtDocumentsCount(),
      window.electronAPI.getCourtHearingsCount(),
      window.electronAPI.getUpcomingHearings(6),
      window.electronAPI.getCourtDocuments(5),
    ])
    dash.calls = calls
    dash.sms = sms
    dash.mms = mms
    dash.docs = docs
    dash.hearings = hearings
    dash.upcomingHearings = upcoming || []
    dash.recentDocs = recent || []
  } catch (e) { console.error(e) }
}

const loadHearings = async () => {
  try {
    const [list, upcoming, total] = await Promise.all([
      window.electronAPI.getCourtHearings(200, 0),
      window.electronAPI.getUpcomingHearings(6),
      window.electronAPI.getCourtHearingsCount(),
    ])
    hearings.value = list || []

    // Keep the dashboard's hearing section backed by the same fresh calendar
    // query. This is important after editing/deleting a hearing on the
    // calendar page, and when returning from the tray.
    dash.hearings = total
    dash.upcomingHearings = upcoming || []

    await loadHearingSubpoenas()
    // Build set of dates that have hearings for calendar indicators
    const dates = new Set()
    hearings.value.forEach(h => {
      if (h.hearing_time) dates.add(h.hearing_time.substring(0, 10))
    })
    hearingDates.value = dates
  } catch (e) { console.error(e) }
}

const loadHearingSubpoenas = async () => {
  try {
    const caseNumbers = [...new Set(hearings.value.map(h => h.case_number).filter(Boolean))]
    await Promise.all(caseNumbers.map(async (cn) => {
      const docs = await window.electronAPI.getSubpoenaDocumentsByCaseNumber(cn, 20)
      hearingSubpoenas[cn] = docs || []
    }))
  } catch (e) { console.error(e) }
}

const hearingSubpoenaDocs = (h) => {
  return (h && h.case_number && hearingSubpoenas[h.case_number]) || []
}

const docFileName = (fp) => {
  if (!fp) return ''
  return String(fp).split(/[\\/]/).pop()
}

const pickSubpoenaPdf = async () => {
  try {
    const filePath = await window.electronAPI.openPdfPicker()
    if (filePath) hearingForm.source_pdf_path = filePath
  } catch (e) { console.error(e) }
}

const onCalendarMonthChange = () => {
  // Calendar month changed - reload hearings for new month if needed
  loadHearings()
}

const onCalendarDateClick = (data) => {
  selectedDate.value = data.day
  hearingFilter.value = 'date'
}

const setHearingFilter = (filter) => {
  hearingFilter.value = filter
  if (filter !== 'date') selectedDate.value = null
}

const resetHearingForm = () => {
  editingHearingId.value = null
  Object.assign(hearingForm, {
    court_name: '',
    case_number: '',
    hearing_time: '',
    hearing_location: '',
    notes: '',
    source_type: 'manual',
    source_sms_id: null,
    source_pdf_path: '',
  })
}

const openAddHearing = () => {
  resetHearingForm()
  showHearingDialog.value = true
}

// Normalize hearing_time to YYYY-MM-DD HH:mm:ss for date-picker and DB
const normalizeHearingTime = (ht) => {
  if (!ht) return ''
  let t = ht.replace('T', ' ')
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(t)) t += ':00'
  return t
}

// Checks if all required fields for a hearing are present
const hasAllHearingFields = (data) => {
  return !!(data.court_name && data.case_number && data.hearing_time)
}

// Concurrency lock: process PDFs one-at-a-time to prevent
// API rate limits and DB write conflicts from multiple subpoena files
const aiProcessingLock = ref(false)
const aiPendingQueue = ref([])

const openPdfImport = async () => {
  try {
    const filePath = await window.electronAPI.openPdfPicker()
    if (filePath) {
      await doAiExtractAndFill(filePath)
    }
  } catch (e) { console.error(e) }
}

// Shared function: run AI extraction on a PDF.
// If all fields extracted → auto-save directly (no dialog).
// If fields missing → open dialog for manual completion.
const aiExtracting = ref(false)
const doAiExtractAndFill = async (pdfPath) => {
  // If already processing another PDF, enqueue this one
  if (aiProcessingLock.value) {
    return new Promise((resolve) => {
      aiPendingQueue.value.push({ pdfPath, resolve })
    })
  }

  aiProcessingLock.value = true
  aiExtracting.value = true

  try {
    const result = await window.electronAPI.extractHearingFromPdf(pdfPath)

    if (result.success && result.data) {
      const data = result.data
      data.hearing_time = normalizeHearingTime(data.hearing_time)

      if (hasAllHearingFields(data)) {
        // All fields present → auto-save, skip dialog
        const result = await window.electronAPI.addCourtHearing({
          court_name: data.court_name,
          case_number: data.case_number,
          hearing_time: data.hearing_time,
          hearing_location: data.hearing_location || '',
          notes: '',
          source_type: 'pdf_ai',
          source_sms_id: null,
          source_pdf_path: pdfPath,
        })
        ElMessage.success(`已自动创建开庭: ${data.court_name} — ${data.hearing_time}`)
        // 推送到企业微信智能表格
        const pushRes = await pushSingleHearing(data)
        if (pushRes.success) {
          ElMessage.success('已同步到企业微信')
        } else {
          ElMessage.warning('推送企业微信失败：' + (pushRes.message || '未知错误'))
        }
        loadHearings()
      } else {
        // Missing fields → open dialog for manual completion
        resetHearingForm()
        hearingForm.source_pdf_path = pdfPath
        hearingForm.source_type = 'pdf_ai'
        hearingForm.court_name = data.court_name || ''
        hearingForm.case_number = data.case_number || ''
        hearingForm.hearing_time = data.hearing_time
        hearingForm.hearing_location = data.hearing_location || ''
        ElMessage.warning('部分信息未能识别，请手动补全')
        showHearingDialog.value = true
      }
    } else {
      // API extraction failed → open empty dialog
      ElMessage.warning(result.error || 'AI 提取失败，请手动填写')
      resetHearingForm()
      hearingForm.source_pdf_path = pdfPath
      hearingForm.source_type = 'pdf_ai'
      showHearingDialog.value = true
    }
  } catch (e) {
    ElMessage.error('AI 提取出错: ' + (e.message || '未知错误'))
  } finally {
    aiExtracting.value = false
    aiProcessingLock.value = false

    // Process next queued PDF
    if (aiPendingQueue.value.length > 0) {
      const next = aiPendingQueue.value.shift()
      doAiExtractAndFill(next.pdfPath).then(next.resolve)
    }
  }
}

const editHearing = (h) => {
  editingHearingId.value = h.id
  Object.assign(hearingForm, {
    court_name: h.court_name,
    case_number: h.case_number,
    hearing_time: h.hearing_time,
    hearing_location: h.hearing_location || '',
    notes: h.notes || '',
    source_type: h.source_type || 'manual',
    source_sms_id: h.source_sms_id || null,
    source_pdf_path: h.source_pdf_path || '',
  })
  showHearingDialog.value = true
}

const submitHearing = async () => {
  if (!hearingForm.court_name || !hearingForm.case_number || !hearingForm.hearing_time) {
    ElMessage.warning('请填写法院名称、案号和开庭时间')
    return
  }
  try {
    if (editingHearingId.value) {
      await window.electronAPI.updateCourtHearing(editingHearingId.value, { ...hearingForm })
      ElMessage.success('已更新')
    } else {
      const result = await window.electronAPI.addCourtHearing({ ...hearingForm })
      ElMessage.success('已添加')
      // 推送到企业微信智能表格
      const pushRes = await pushSingleHearing({
        court_name: hearingForm.court_name,
        case_number: hearingForm.case_number,
        hearing_time: hearingForm.hearing_time,
        hearing_location: hearingForm.hearing_location,
        notes: hearingForm.notes,
      })
      if (pushRes.success) {
        ElMessage.success('已同步到企业微信')
      } else {
        ElMessage.warning('推送企业微信失败：' + (pushRes.message || '未知错误'))
      }
    }
    showHearingDialog.value = false
    resetHearingForm()
    loadHearings()
  } catch (e) { ElMessage.error(e.message) }
}

const deleteHearing = async (id) => {
  try {
    await window.electronAPI.deleteCourtHearing(id)
    ElMessage.success('已删除')
    loadHearings()
  } catch (e) { ElMessage.error(e.message) }
}

const pushSingleHearing = async (hearingData) => {
  try {
    const res = await window.electronAPI.pushCourtHearingToWecom(hearingData)
    return res
  } catch (e) {
    return { success: false, message: e.message }
  }
}

const pushAllHearings = async () => {
  pushingAll.value = true
  try {
    const res = await window.electronAPI.pushAllHearingsToWecom()
    if (res.success) {
      ElMessage.success(`全部推送成功（${res.succeeded} 条）`)
    } else {
      ElMessage.warning(`推送完成：成功 ${res.succeeded} 条，失败 ${res.failed} 条`)
    }
    console.log('[WeCom Push All] Results:', res)
  } catch (e) {
    ElMessage.error('推送失败：' + e.message)
  }
  pushingAll.value = false
}

// --- Settings ---
const loadSettings = async () => {
  try {
    const s = await window.electronAPI.getSettings()
    settingsForm.local_notification_enabled = s.local_notification_enabled || 'true'
    settingsForm.notification_type = s.notification_type || 'WeCom'
    settingsForm.wecom_webhook = s.wecom_webhook || ''
    settingsForm.tg_bot_token = s.tg_bot_token || ''
    settingsForm.tg_chat_id = s.tg_chat_id || ''
    settingsForm.court_enabled = s.court_enabled || 'false'
    settingsForm.court_download_dir = s.court_download_dir || ''
    settingsForm.wecom_smartsheet_webhook = s.wecom_smartsheet_webhook || ''
    downloadDir.value = s.court_download_dir || ''
    // AI config: migrate old DeepSeek defaults to Volcano Engine
    const oldDeepSeekUrl = 'https://api.deepseek.com/v1/chat/completions'
    const oldDeepSeekModel = 'deepseek-chat'
    const newVolcanoUrl = 'https://ark.cn-beijing.volces.com/api/v3/chat/completions'
    const newVolcanoModel = 'doubao-vision-pro-32k'

    let aiUrl = s.ai_api_url || newVolcanoUrl
    let aiModel = s.ai_model || newVolcanoModel

    // Auto-migrate: if user hasn't customized (still using old DeepSeek defaults),
    // replace with Volcano Engine defaults
    if (aiUrl === oldDeepSeekUrl) aiUrl = newVolcanoUrl
    if (aiModel === oldDeepSeekModel) aiModel = newVolcanoModel

    aiConfigForm.api_url = aiUrl
    aiConfigForm.api_key = s.ai_api_key || ''
    aiConfigForm.model = aiModel
  } catch (e) { console.error(e) }
}

const saveAllSettings = async () => {
  try {
    await window.electronAPI.saveSettings({ ...settingsForm })
    ElMessage.success('设置已保存')
  } catch (e) { ElMessage.error(e.message) }
}

const saveAiConfig = async () => {
  try {
    await window.electronAPI.saveSettings({
      ai_api_url: aiConfigForm.api_url,
      ai_api_key: aiConfigForm.api_key,
      ai_model: aiConfigForm.model,
    })
    ElMessage.success('AI 配置已保存')
  } catch (e) { ElMessage.error(e.message) }
}

const testLocalNotify = async () => {
  try {
    await window.electronAPI.testLocalNotification()
    ElMessage.success('已发送本地通知，请查看屏幕右下角')
  } catch (e) { ElMessage.error(e.message) }
}

const testWecom = async () => {
  try {
    const res = await window.electronAPI.testWecomWebhook(settingsForm.wecom_webhook)
    res.success ? ElMessage.success('推送成功') : ElMessage.error(`推送失败: ${res.message}`)
  } catch (e) { ElMessage.error(e.message) }
}

const testTelegram = async () => {
  try {
    const res = await window.electronAPI.testTelegram(settingsForm.tg_bot_token, settingsForm.tg_chat_id)
    res.success ? ElMessage.success('推送成功') : ElMessage.error(`推送失败: ${res.message}`)
  } catch (e) { ElMessage.error(e.message) }
}

// --- Court PDF ---
const loadCourtDocs = async () => {
  try {
    courtDocs.value = await window.electronAPI.getCourtDocuments(200)
    await loadCourtDocGroups()
  } catch (e) { console.error(e) }
}

const loadCourtDocGroups = async () => {
  try {
    courtDocGroups.value = await window.electronAPI.getCourtDocumentGroups(200)
    courtDocExpanded.value = courtDocGroups.value.map(g => g.case_number)
    for (const g of courtDocGroups.value) {
      loadGroupDocs(g.case_number)
    }
    // 默认展开第一个有案号的卡片
    const first = visibleCourtDocGroups.value[0]
    if (first) expandedCases[first.case_number] = true
    loadUnassignedDocs()
  } catch (e) { console.error(e) }
}

// 主视图只显示已识别案号（未识别案号集中在独立 tab）
const visibleCourtDocGroups = computed(() =>
  courtDocGroups.value.filter(g => g.case_number !== '未识别案号')
)

const isCaseExpanded = (caseNumber) => !!expandedCases[caseNumber]

const toggleCaseExpand = (caseNumber) => {
  expandedCases[caseNumber] = !expandedCases[caseNumber]
}

const lastDocName = (caseNumber) => {
  const docs = groupDocs[caseNumber] || []
  return docs.length > 0 ? docs[0].document_name : '-'
}

const dirOf = (fp) => {
  if (!fp) return ''
  return String(fp).replace(/[\\/][^\\/]*$/, '')
}

const openCaseFolder = (caseNumber) => {
  const docs = groupDocs[caseNumber] || []
  if (docs.length === 0) return
  const dir = dirOf(docs[0].file_path)
  if (dir) window.electronAPI.openFilePath(dir)
}

const autoArchiveDoc = async (d) => {
  autoArchivingId.value = d.id
  ElMessage.info(`正在OCR识别案号：${d.document_name || d.file_path}，请稍候...`)
  try {
    const res = await window.electronAPI.autoArchiveCourtDocument(d.id, d.file_path)
    if (res.success) {
      ElMessage.success(`已自动归档到案号：${res.caseNumber}`)
      loadCourtDocGroups()
      loadHearingSubpoenas()
    } else {
      ElMessage.warning(res.message || '未识别到案号，可手动归类')
    }
  } catch (e) {
    ElMessage.error('自动归档出错：' + (e.message || '未知错误'))
  }
  autoArchivingId.value = null
}

const verifyDocPaths = async () => {
  verifyingDocPaths.value = true
  try {
    const res = await window.electronAPI.verifyCourtDocumentPaths()
    if (res.repaired && res.repaired.length > 0) {
      ElMessage.success(`文件校验完成：修复了 ${res.repaired.length} 条记录的位置`)
    } else {
      ElMessage.success(`文件校验完成：共 ${res.total || 0} 条记录，均有效`)
    }
    if (res.missing && res.missing.length > 0) {
      missingDocs.value = res.missing
      showMissingDocsDialog.value = true
    }
    loadCourtDocGroups()
    loadHearingSubpoenas()
  } catch (e) {
    ElMessage.error('文件校验出错：' + (e.message || '未知错误'))
  }
  verifyingDocPaths.value = false
}

const loadUnassignedDocs = async () => {
  try {
    unassignedDocs.value = await window.electronAPI.getCourtDocumentsByCaseNumber('未识别案号', 500)
    allCaseNumbers.value = await window.electronAPI.getAllCaseNumbers(1000)
  } catch (e) { console.error(e) }
}

const onCourtDocTabChange = (name) => {
  if (name === 'unassigned') loadUnassignedDocs()
}

const openAssignDialog = (doc) => {
  assignDoc.value = doc
  assignTargetCaseNumber.value = ''
  showAssignDialog.value = true
}

const confirmAssignDoc = async () => {
  const cn = (assignTargetCaseNumber.value || '').trim()
  if (!cn) { ElMessage.warning('请输入或选择案号'); return }
  try {
    await window.electronAPI.updateCourtDocumentCaseNumber(assignDoc.value.id, cn)
    ElMessage.success(`已归入案号：${cn}`)
    showAssignDialog.value = false
    assignDoc.value = null
    loadCourtDocGroups()
    loadHearingSubpoenas()
  } catch (e) { ElMessage.error(e.message) }
}

const openCourtDocEditDialog = (d) => {
  courtDocEditForm.id = d.id
  courtDocEditForm.document_name = d.document_name
  courtDocEditForm.case_number = d.case_number || ''
  courtDocEditForm.file_path = d.file_path
  showCourtDocEditDialog.value = true
}

const saveCourtDocEdit = async () => {
  if (!courtDocEditForm.id) return
  try {
    await window.electronAPI.updateLegalDocument(courtDocEditForm.id, {
      document_name: courtDocEditForm.document_name,
      case_number: courtDocEditForm.case_number || null,
    })
    ElMessage.success('已保存')
    showCourtDocEditDialog.value = false
    loadCourtDocGroups()
    loadHearingSubpoenas()
    loadDashboard()
  } catch (e) {
    ElMessage.error(e.message)
  }
}

const confirmDeleteCourtDoc = async (d) => {
  try {
    const { ElMessageBox } = await import('element-plus')
    await ElMessageBox.confirm(
      `确定删除「${d.document_name}」吗？\n默认同时删除磁盘上的文件。`,
      '删除确认',
      { confirmButtonText: '删除', cancelButtonText: '取消', type: 'warning' }
    )
  } catch { return }
  try {
    const res = await window.electronAPI.deleteLegalDocument(d.id, true)
    if (res) {
      ElMessage.success(res.removed_file ? '已删除文件与记录' : '已删除记录')
    }
    loadCourtDocGroups()
    loadHearingSubpoenas()
    loadDashboard()
  } catch (e) {
    ElMessage.error(e.message)
  }
}

const loadGroupDocs = async (caseNumber) => {
  try {
    groupDocsLoading[caseNumber] = true
    groupDocs[caseNumber] = await window.electronAPI.getCourtDocumentsByCaseNumber(caseNumber, 200)
  } catch (e) { console.error(e) }
  groupDocsLoading[caseNumber] = false
}

const searchCourtDocs = async () => {
  const kw = courtDocSearch.value.trim()
  if (!kw) { backFromSearch(); return }
  courtDocSearching.value = true
  try {
    courtDocSearchResults.value = await window.electronAPI.searchCourtDocumentsByCaseNumber(kw, 500)
  } catch (e) { console.error(e) }
}

const backFromSearch = () => {
  courtDocSearching.value = false
  courtDocSearchResults.value = []
  loadCourtDocGroups()
}

const showCourtDocsForSms = async (row) => {
  try {
    currentSmsCourtDocs.value = await window.electronAPI.getCourtDocumentsBySms(row.id)
    showCourtDocsDialog.value = true
  } catch (e) { console.error(e) }
}

const openCourtDocFile = async (row) => {
  const res = await window.electronAPI.openFilePath(row.file_path)
  if (res && !res.success) ElMessage.error('打开失败：' + (res.error || '未知错误'))
}

const openCourtDocFolder = async (row) => {
  const res = await window.electronAPI.openFilePathInFolder(row.file_path)
  if (res && !res.success) ElMessage.error('无法定位文件：' + (res.error || '未知错误'))
}

const openFilePath = async (fp) => {
  if (!fp) return
  const res = await window.electronAPI.openFilePath(fp)
  if (res && !res.success) ElMessage.error('打开失败：' + (res.error || '未知错误'))
}

// --- Batch Download ---
const doBatchDownload = async () => {
  if (!batchText.value.trim()) return
  batchDownloading.value = true
  batchResult.value = null
  try {
    const res = await window.electronAPI.batchDownloadCourtPdfs(batchText.value)
    batchResult.value = res
    if (res.success) {
      ElMessage.success(`成功下载 ${res.pdfCount} 个PDF文件`)
      loadCourtDocs()
    } else {
      ElMessage.warning(res.message)
    }
  } catch (e) {
    batchResult.value = { success: false, message: e.message }
    ElMessage.error(e.message)
  }
  batchDownloading.value = false
}

const openBatchFilePath = async (filePath) => {
  const res = await window.electronAPI.openFilePath(filePath)
  if (res && !res.success) ElMessage.error('打开失败：' + (res.error || '未知错误'))
}

const browseCourtDownloadDir = async () => {
  try {
    const dir = await window.electronAPI.openCourtDownloadDir()
    if (dir) {
      settingsForm.court_download_dir = dir
    }
  } catch (e) { console.error(e) }
}

// --- Legal Documents (法律文书手动上传) ---
// The manual-upload feature lives inside the 法院文书 page (source_type =
// 'manual_upload' rows are shown in the same grouped view). Only the upload
// helpers below are kept; the standalone legal-doc list/edit/search UI was
// merged into the 法院文书 module.

// Quick client-side check matching the main process's `isSubpoenaFile`. We
// re-implement it here so the UI can highlight 传票 rows without a round-trip.
const isSubpoenaName = (name) => {
  if (!name) return false
  return /传票/.test(String(name))
}

// --- Upload (drag/drop + button) ---

// Stage files for upload: detect case number from filename, default the
// display name, set the user-editable case number to whatever was detected.
// Multiple calls accumulate into `legalDocPendingFiles` so the user can fix
// the case number on one and then drop more files in the same session.
const stageLegalDocFiles = (filePaths) => {
  if (!filePaths || filePaths.length === 0) return
  for (const fp of filePaths) {
    const base = String(fp).split(/[\\/]/).pop() || fp
    const parent = String(fp).split(/[\\/]/).slice(-2, -1)[0] || ''
    // Mirror the main process detection as closely as possible from the renderer.
    // The exact case-number regex is in the main process; here we use a lightweight
    // string check that catches the common shape and let the user override.
    const CASE_RE = /[（(]\d{4}[）)][京津沪渝蒙晋冀辽吉黑苏浙皖闽赣鲁豫鄂湘粤桂琼川黔云滇藏陕甘宁青新]\d{4}[民行刑执][初终申再撤赔恢保异]{0,2}\d+号/
    const fromName = base.match(CASE_RE)?.[0] || null
    const fromDir = parent.match(CASE_RE)?.[0] || null
    const autoCase = fromName || fromDir || null
    legalDocPendingFiles.value.push({
      sourcePath: fp,
      displayName: base,
      autoCaseNumber: autoCase,
      caseNumber: autoCase || '',
      isSubpoena: isSubpoenaName(base),
    })
    if (autoCase) legalDocDetectedCaseNumber.value = autoCase
  }
  ElMessage.success(`已添加 ${filePaths.length} 个文件到待上传列表，请检查案号后确认上传。`)
}

const pickAndUploadLegalDocs = async () => {
  try {
    const paths = await window.electronAPI.pickLegalDocFiles()
    if (paths && paths.length > 0) stageLegalDocFiles(paths)
  } catch (e) {
    ElMessage.error(e.message)
  }
}

const clearLegalDocPending = () => {
  legalDocPendingFiles.value = []
}

const legalDocPendingRowClass = ({ row }) => {
  // Highlight rows whose case number is missing or different from auto-detected
  if (!row.caseNumber && row.autoCaseNumber) return 'legal-doc-row-warn'
  return ''
}

const confirmUploadLegalDocs = async () => {
  if (legalDocPendingFiles.value.length === 0) return
  legalDocUploading.value = true
  try {
    const items = legalDocPendingFiles.value.map(f => ({
      sourcePath: f.sourcePath,
      displayName: f.displayName,
      caseNumber: f.caseNumber || null,
    }))
    const res = await window.electronAPI.uploadLegalDocuments(items)
    if (res.uploaded.length > 0) {
      let msg = `成功上传 ${res.uploaded.length} 份法律文书`
      if (res.subpoenas.length > 0) {
        msg += `（含 ${res.subpoenas.length} 份传票）`
      }
      ElMessage.success(msg)
    }
    if (res.failed.length > 0) {
      ElMessage.warning(`${res.failed.length} 个文件上传失败，请查看日志。`)
      console.warn('[LegalDocUpload] failures:', res.failed)
    }
    // Clear staging and refresh
    legalDocPendingFiles.value = []
    legalDocDetectedCaseNumber.value = ''
    await loadCourtDocGroups()
    loadDashboard()

    // Subpoena files → auto-extract hearing info into the 开庭日历.
    // This mirrors the behaviour of auto-downloaded 传票: run AI extraction,
    // auto-save when all fields are present, else open the manual dialog.
    if (res.subpoenas.length > 0) {
      const names = res.subpoenas.map(s => s.document_name || s.file_path || '').filter(Boolean)
      ElMessage.info(`检测到 ${res.subpoenas.length} 份传票，正在用 AI 提取开庭信息...`)
      // Sequential processing avoids API rate limits / DB write conflicts.
      for (const sp of res.subpoenas) {
        if (!sp.file_path) continue
        try {
          await doAiExtractAndFill(sp.file_path)
        } catch (e) {
          console.error('[LegalDocUpload] AI extract failed for', sp.file_path, e)
        }
      }
    }
  } catch (e) {
    ElMessage.error(e.message)
  }
  legalDocUploading.value = false
}

// Drag & drop handlers. We only flip a CSS class for visual feedback — the
// actual ingest is triggered by the drop event so the user always has a
// chance to review the staged list.
const onLegalDocDragEnter = () => { isLegalDocDragging.value = true }
const onLegalDocDragOver = () => { isLegalDocDragging.value = true }
const onLegalDocDragLeave = (e) => {
  // dragleave fires for child elements too; only flip off when leaving the
  // dropzone itself. We compare currentTarget with relatedTarget to detect
  // the genuine leave.
  if (!e.currentTarget.contains(e.relatedTarget)) {
    isLegalDocDragging.value = false
  }
}
const onLegalDocDrop = (e) => {
  isLegalDocDragging.value = false
  // Electron exposes the absolute path on File.path (not part of the standard
  // web File API, but consistent in Chromium-based renderers).
  const files = Array.from(e.dataTransfer?.files || [])
  if (files.length === 0) return
  const paths = files.map(f => f.path).filter(Boolean)
  if (paths.length === 0) {
    ElMessage.warning('拖拽上传失败：未能读取文件路径。请改用“选择文件上传”按钮。')
    return
  }
  stageLegalDocFiles(paths)
}

// --- Sync Operations ---
const startSyncDevice = async (serial) => {
  try {
    const res = await window.electronAPI.startSync(serial)
    if (res.success) {
      // T5c-1r1（P1-1 修法 A）：startSync IPC 现在等同步完成后才 resolve，而
      // syncManager 在返回前就已 emit syncCompleted/syncError —— 此刻该 serial
      // 多半已是终态。只有无记录/进行中才初始化进度，否则会把 completed/error
      // 覆写成 'starting'，syncingDevices 永判 in-progress（按钮 :loading 卡死、
      // 完成统计被抹）。终态统计以事件写入为准，res.summary 不反向覆盖。
      const cur = syncProgress.value[serial]
      if (!cur || (cur.phase !== 'completed' && cur.phase !== 'error')) {
        syncProgress.value[serial] = { phase: 'starting', calls: { current: 0, total: 0 }, sms: { current: 0, total: 0 }, mms: { current: 0, total: 0 } }
      }
      // 两种情况都要打开对话框：快速同步已完成时用户应看到完成态，而非无反馈。
      currentSyncSerial.value = serial
      showSyncDialog.value = true
    } else {
      ElMessage.warning(res.message || '启动同步失败')
    }
  } catch (e) {
    ElMessage.error(e.message)
  }
}

const cancelSyncDevice = async (serial) => {
  try {
    await window.electronAPI.cancelSync(serial)
    ElMessage.info('正在取消同步...')
  } catch (e) {
    ElMessage.error(e.message)
  }
}

const closeSyncDialog = () => {
  showSyncDialog.value = false
  // Refresh data after sync dialog closes
  loadCalls()
  loadSmsGroups()
  loadMms()
  loadCourtDocs()
  loadHearings()
  loadDashboard()
}

const testCourtDownload = async () => {
  const url = testCourtUrl.value.trim()
  if (!url) {
    ElMessage.warning('请输入法院 URL 链接')
    return
  }
  courtTesting.value = true
  try {
    const res = await window.electronAPI.testCourtDownload(url)
    if (res.success) {
      ElMessage.success(`成功下载 ${res.count} 个 PDF 文件`)
      loadCourtDocs()
      loadSmsGroups()
    } else {
      ElMessage.error(`下载失败: ${res.message}`)
    }
  } catch (e) {
    ElMessage.error(e.message)
  }
  courtTesting.value = false
}

const repairMissingCourtDocs = async () => {
  if (courtRepairing.value) return
  try {
    await ElMessageBox.confirm(
      '将扫描数据库中所有“文件不存在”的法院文书记录，从对应的 12368 短信中重新下载到当前下载目录。\n\n下载完成后会自动更新数据库中的文件路径。\n链接可能已过期。是否继续？',
      '修复历史法院文书',
      { confirmButtonText: '开始修复', cancelButtonText: '取消', type: 'warning' }
    )
  } catch {
    return  // user cancelled
  }
  courtRepairing.value = true
  courtRepairResult.value = null
  showRepairDetail.value = false
  try {
    const res = await window.electronAPI.repairMissingCourtDocuments()
    courtRepairResult.value = res
    if (res.success) {
      if (res.count === 0) {
        ElMessage.info('未发现文件丢失的记录')
      } else {
        ElMessage.success(`修复完成: ${res.downloaded}/${res.count} 成功下载，${res.failed} 失败`)
        loadCourtDocs()
        loadSmsGroups()
      }
    } else {
      ElMessage.error(res.error || '修复失败')
    }
  } catch (e) {
    ElMessage.error(e.message)
  }
  courtRepairing.value = false
}

// --- Event Listeners ---
onMounted(() => {
  // 通话录音：主进程事件走 store 订阅，页面只做展示（卸载时解除）
  callRecordings.attach()
  loadIosDevices()
  window.electronAPI.onIosImportProgress((data) => onIosImportProgress(data))
  // BrowserWindow.hide()/show() is used by the system tray. Reload the
  // calendar and dashboard on every show so edits made while hidden are
  // reflected immediately.
  window.electronAPI.onWindowShown(() => {
    // Re-sync the clock as well: renderer timers may be throttled while the
    // window is hidden, otherwise the day counter could keep an old date.
    syncNtpTime()
    loadHearings()
    loadDashboard()
  })

  window.electronAPI.onCallStateChanged((data) => {
    addEvent('通话状态', data.serial, data.state === 0 ? '挂断' : data.state === 1 ? '通话中' : `状态${data.state}`)
    if (data.state === 0) loadCalls()
  })

  window.electronAPI.onSmsArrived((data) => {
    addEvent('短信到达', data.serial, '')
    loadSmsGroups()
    if (currentSmsGroup.value) loadSmsMessages(currentSmsGroup.value)
  })

  window.electronAPI.onMmsArrived((data) => {
    const summary = data.number ? `${data.number}${data.subject ? ' ['+data.subject+']' : ''}` : ''
    addEvent('彩信到达', data.serial, summary || (data.attachmentCount ? `${data.attachmentCount}个附件` : ''))
    loadMms()
  })

  window.electronAPI.onDeviceError((data) => {
    addEvent('设备错误', data.serial, data.error)
  })

  window.electronAPI.onCourtDocsArrived((data) => {
    addEvent('法院文书', data.serial, `下载了 ${data.count} 个PDF`)
    loadSmsGroups()
    loadCourtDocs()
    loadHearingSubpoenas()
  })

  // Sync events
  window.electronAPI.onSyncProgress((data) => {
    const { serial, phase, current, total, pdfCount } = data
    if (!syncProgress.value[serial]) {
      syncProgress.value[serial] = { phase: 'starting', calls: { current: 0, total: 0 }, sms: { current: 0, total: 0 }, mms: { current: 0, total: 0 } }
    }
    syncProgress.value[serial].phase = phase
    if (phase === 'calls') {
      syncProgress.value[serial].calls = { current, total }
    } else if (phase === 'sms') {
      syncProgress.value[serial].sms = { current, total }
      if (pdfCount !== undefined) syncProgress.value[serial].pdfCount = pdfCount
    } else if (phase === 'mms') {
      syncProgress.value[serial].mms = { current, total }
    }
    // Auto-open dialog when sync starts if not already open
    if (!showSyncDialog.value && phase !== 'completed' && phase !== 'error') {
      currentSyncSerial.value = serial
      showSyncDialog.value = true
    }
  })

  window.electronAPI.onSyncCompleted((data) => {
    const { serial, calls, sms, mms, cancelled } = data
    if (!syncProgress.value[serial]) {
      syncProgress.value[serial] = {}
    }
    syncProgress.value[serial].phase = 'completed'
    syncProgress.value[serial].completed = { calls, sms, mms, cancelled }
    addEvent('同步完成', serial, `通话${calls?.inserted || 0} 短信${sms?.inserted || 0} 彩信${mms?.inserted || 0}`)
    loadCalls()
    loadSmsGroups()
    loadMms()
    loadCourtDocs()
    loadHearings()
    loadDashboard()
  })

  window.electronAPI.onSyncError((data) => {
    const { serial, error } = data
    if (!syncProgress.value[serial]) {
      syncProgress.value[serial] = {}
    }
    syncProgress.value[serial].phase = 'error'
    syncProgress.value[serial].error = error
    addEvent('同步错误', serial, error)
    ElMessage.error(`设备 ${physicalDevices.labelFor(serial)} 同步出错: ${error}`)
  })

  // Subpoena downloaded event — auto-extract using AI
  window.electronAPI.onSubpoenaDownloaded(async (data) => {
    if (data?.files && data.files.length > 0) {
      const names = data.files.map(f => f.name).join('、')
      ElMessage.info(`检测到 ${data.files.length} 个传票文件: ${names}，正在使用 AI 提取...`)
      // Process files sequentially — avoids API rate limits and DB write conflicts
      for (const file of data.files) {
        await doAiExtractAndFill(file.filePath)
      }
    }
  })

  // Manual legal-doc upload completed. Refresh the court-doc page and the
  // dashboard. Subpoena extraction into the hearing calendar is handled by
  // `confirmUploadLegalDocs` (renderer side), so here we just refresh data.
  window.electronAPI.onLegalDocsUploaded((data) => {
    loadCourtDocs()
    loadDashboard()
  })

  // T4：首拉物理设备折叠视图 + registry 事件订阅（引用计数，DeviceListPanel 共享同一份）
  physicalDevices.init()

  // Initial load
  getDevices()
  loadCalls()
  loadSmsGroups()
  loadMms()
  loadCourtDocs()
  loadRules()
  loadSettings()
  loadHearings()
  loadDashboard()
  initClock()
})

onBeforeUnmount(() => {
  callRecordings.detach()
  physicalDevices.release()
  if (clockTimer) clearInterval(clockTimer)
  if (ntpRefreshTimer) clearInterval(ntpRefreshTimer)
})
</script>

<style>
html, body {
  margin: 0;
  padding: 0;
  height: 100%;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif;
}
#app {
  height: 100vh;
}
</style>

<style scoped>
.app-container {
  height: 100vh;
}
.app-aside {
  background: #304156;
  color: #fff;
  overflow-y: auto;
}
.app-logo {
  padding: 16px;
  text-align: center;
  border-bottom: 1px solid #3e4c5e;
}
.app-logo h3 {
  margin: 0;
  color: #eee;
  font-size: 16px;
}
.app-menu {
  border-right: none;
  background: transparent;
}
.app-menu :deep(.el-menu-item) {
  color: #bfcbd9;
}
.app-menu :deep(.el-menu-item:hover),
.app-menu :deep(.el-menu-item.is-active) {
  background-color: #263445;
  color: #409eff;
}
/* Sub-menu (设置) — match same style as top-level items */
.app-menu :deep(.el-sub-menu__title) {
  color: #bfcbd9;
  background: transparent;
}
.app-menu :deep(.el-sub-menu__title:hover) {
  background-color: #263445;
  color: #409eff;
}
/* Sub-menu inline child items */
.app-menu :deep(.el-menu--inline) {
  background: rgba(0, 0, 0, 0.15);
}
.app-menu :deep(.el-menu--inline .el-menu-item) {
  padding-left: 56px;
  background-color: transparent;
  color: #bfcbd9;
}
.app-menu :deep(.el-menu--inline .el-menu-item:hover),
.app-menu :deep(.el-menu--inline .el-menu-item.is-active) {
  background-color: #263445;
  color: #409eff;
}
.app-main {
  background: #f5f7fa;
  padding: 20px;
  overflow-y: auto;
}
.page-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 16px;
}
.page-header h2, .page-header h3 {
  margin: 0;
  color: #303133;
}

/* ===== 仪表盘 ===== */
.dash-stats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 14px;
}
.dash-stat {
  cursor: pointer;
  border-radius: 8px;
  transition: transform .15s ease, box-shadow .15s ease;
}
.dash-stat:hover {
  transform: translateY(-2px);
  box-shadow: 0 6px 16px rgba(0, 0, 0, 0.08);
}
.dash-stat :deep(.el-card__body) {
  display: flex;
  align-items: center;
  gap: 12px;
}
.dash-stat-icon {
  width: 46px;
  height: 46px;
  border-radius: 10px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 22px;
  flex-shrink: 0;
}
.dash-stat-value {
  font-size: 22px;
  font-weight: 700;
  color: #303133;
  line-height: 1.1;
}
.dash-stat-label {
  font-size: 12px;
  color: #909399;
  margin-top: 2px;
}
.dash-card-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.dash-hearing-item {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 4px;
  border-bottom: 1px solid #f0f0f0;
}
.dash-hearing-item:last-child {
  border-bottom: none;
}
.dash-hearing-date {
  min-width: 54px;
  text-align: center;
  background: #ecf5ff;
  color: #409eff;
  border-radius: 8px;
  padding: 6px 4px;
  flex-shrink: 0;
}
.dash-hearing-month {
  font-size: 13px;
  font-weight: 700;
}
.dash-hearing-week {
  font-size: 11px;
  opacity: .8;
}
.dash-hearing-main {
  flex: 1;
  min-width: 0;
}
.dash-hearing-title {
  font-size: 13px;
  font-weight: 600;
  color: #303133;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dash-hearing-sub {
  font-size: 12px;
  color: #909399;
  margin-top: 2px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dash-doc-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 4px;
  border-bottom: 1px solid #f0f0f0;
}
.dash-doc-item:last-child {
  border-bottom: none;
}
.dash-doc-icon {
  font-size: 20px;
  flex-shrink: 0;
}
.dash-doc-main {
  flex: 1;
  min-width: 0;
}
.dash-doc-name {
  font-size: 13px;
  color: #303133;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dash-doc-sub {
  font-size: 12px;
  color: #909399;
  margin-top: 2px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dash-device-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 4px;
  border-bottom: 1px solid #f0f0f0;
}
.dash-device-item:last-child {
  border-bottom: none;
}
.dash-device-pending {
  opacity: 0.85;
}
.dash-device-confidence {
  margin-left: 6px;
  font-weight: 400;
}
.dash-device-main {
  flex: 1;
  min-width: 0;
}
.dash-device-name {
  font-size: 13px;
  font-weight: 600;
  color: #303133;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dash-device-sub {
  font-size: 12px;
  color: #909399;
}

/* ===== 短信会话视图 ===== */
.sms-conversation {
  display: flex;
  height: calc(100vh - 160px);
  border: 1px solid #ebeef5;
  border-radius: 8px;
  overflow: hidden;
  background: #fff;
}
.sms-group-list {
  width: 300px;
  flex-shrink: 0;
  border-right: 1px solid #ebeef5;
  overflow-y: auto;
  background: #fafafa;
}
.sms-group-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 12px;
  cursor: pointer;
  border-bottom: 1px solid #f0f0f0;
  transition: background .15s;
}
.sms-group-item:hover {
  background: #f0f2f5;
}
.sms-group-item.active {
  background: #ecf5ff;
}
.sms-group-avatar {
  width: 38px;
  height: 38px;
  border-radius: 50%;
  background: #409eff;
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  font-weight: 600;
  flex-shrink: 0;
}
.sms-group-info {
  flex: 1;
  min-width: 0;
}
.sms-group-top {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px;
}
.sms-group-number {
  font-size: 13px;
  font-weight: 600;
  color: #303133;
}
.sms-group-time {
  font-size: 11px;
  color: #c0c4cc;
  flex-shrink: 0;
}
.sms-group-preview {
  font-size: 12px;
  color: #909399;
  margin-top: 3px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sms-group-direction {
  display: inline-block;
  width: 14px;
  height: 14px;
  border-radius: 3px;
  font-size: 10px;
  text-align: center;
  line-height: 14px;
  margin-right: 4px;
  vertical-align: middle;
}
.sms-group-direction.in {
  background: #e1f3d8;
  color: #67c23a;
}
.sms-group-direction.out {
  background: #ecf5ff;
  color: #409eff;
}
.sms-group-badge {
  flex-shrink: 0;
}
.sms-message-panel {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: #f5f7fa;
}
.sms-message-header {
  padding: 10px 16px;
  border-bottom: 1px solid #ebeef5;
  background: #fff;
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.sms-messages {
  flex: 1;
  overflow-y: auto;
  padding: 16px;
}
.sms-bubble-row {
  display: flex;
  margin-bottom: 10px;
}
.sms-bubble-row.in {
  justify-content: flex-start;
}
.sms-bubble-row.out {
  justify-content: flex-end;
}
.sms-bubble {
  max-width: 72%;
  padding: 8px 12px;
  border-radius: 10px;
  font-size: 13px;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.05);
}
.sms-bubble.in {
  background: #fff;
  border: 1px solid #ebeef5;
}
.sms-bubble.out {
  background: #409eff;
  color: #fff;
}
.sms-bubble-time {
  font-size: 10px;
  color: #c0c4cc;
  margin-bottom: 3px;
}
.sms-bubble.out .sms-bubble-time {
  color: rgba(255, 255, 255, 0.75);
  text-align: right;
}
.sms-bubble-content {
  white-space: pre-wrap;
  word-break: break-all;
}
.sms-bubble-docs {
  margin-top: 4px;
}
.sms-bubble.out .sms-bubble-docs :deep(.el-button) {
  color: #fff;
}
.sms-message-empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #909399;
}
.sms-pin-mark {
  margin-right: 2px;
}
.sms-group-actions {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}
.sms-pin-btn {
  font-size: 13px;
  color: #c0c4cc;
  padding: 0;
}
.sms-pin-btn.pinned {
  color: #e6a23c;
}

/* ===== 法院文书卡片 ===== */
.court-doc-cards {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
  gap: 12px;
}
.court-doc-card {
  border-radius: 8px;
}
.court-doc-card :deep(.el-card__body) {
  padding: 14px;
  display: flex;
  flex-direction: column;
}
.court-doc-card-top {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 8px;
}
.court-doc-type {
  font-size: 20px;
}
.court-doc-name {
  font-size: 13px;
  font-weight: 600;
  color: #303133;
  margin-bottom: 6px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.court-doc-meta {
  font-size: 12px;
  color: #909399;
  margin-bottom: 3px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.court-doc-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}
.court-group-header {
  display: flex;
  align-items: center;
  gap: 10px;
  font-weight: 600;
  margin-bottom: 10px;
}

/* 一案号一卡片（可展开） */
.court-case-card {
  margin-bottom: 12px;
  border-radius: 8px;
}
.court-case-card :deep(.el-card__body) {
  padding: 0;
}
.court-case-header {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 14px 16px;
  cursor: pointer;
  border-radius: 8px;
}
.court-case-header:hover {
  background: #f5f7fa;
}
.court-case-title {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 240px;
}
.court-case-arrow {
  display: inline-block;
  color: #c0c4cc;
  transition: transform .2s;
  font-size: 12px;
}
.court-case-arrow.expanded {
  transform: rotate(90deg);
  color: #409eff;
}
.court-case-number {
  font-weight: 600;
  color: #303133;
}
.court-case-last {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  overflow: hidden;
}
.court-case-last-label {
  font-size: 12px;
  color: #909399;
  flex-shrink: 0;
}
.court-case-last-name {
  font-size: 13px;
  color: #303133;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.court-case-actions {
  flex-shrink: 0;
}
.court-case-details {
  border-top: 1px solid #ebeef5;
  padding: 6px 16px;
  background: #fafbfc;
}
.court-case-doc-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 4px;
  border-bottom: 1px solid #f0f2f5;
}
.court-case-doc-row:last-child {
  border-bottom: none;
}
.court-case-doc-icon {
  font-size: 16px;
  flex-shrink: 0;
}
.court-case-doc-info {
  flex: 1;
  min-width: 0;
}
.court-case-doc-name {
  font-size: 13px;
  color: #303133;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.court-case-doc-meta {
  font-size: 12px;
  color: #909399;
  margin-top: 2px;
}
.court-case-doc-actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}

.attachment-card {
  border: 1px solid #e0e0e0;
  border-radius: 6px;
  padding: 10px;
  width: 220px;
  text-align: center;
  background: #fafafa;
}
.attachment-icon {
  font-size: 48px;
  padding: 20px;
}
.attachment-info {
  margin-top: 6px;
}
.attachment-name {
  font-size: 13px;
  font-weight: 600;
  word-break: break-all;
}
.attachment-meta {
  font-size: 11px;
  color: #888;
  margin-top: 2px;
}

/* Prevent el-calendar table overflow */
:deep(.el-calendar-table) {
  table-layout: fixed;
}
:deep(.el-calendar-table .el-calendar-day) {
  overflow: hidden;
}

/* ===== 法律文书手动上传页 ===== */
.legal-doc-uploader {
  margin-bottom: 16px;
}
.legal-doc-dropzone {
  border: 2px dashed #d4dbe5;
  border-radius: 8px;
  background: #fafbfc;
  padding: 28px 16px;
  text-align: center;
  transition: border-color .15s ease, background .15s ease, transform .15s ease;
}
.legal-doc-dropzone.is-dragover {
  border-color: #409eff;
  background: #ecf5ff;
  transform: scale(1.005);
}
.legal-doc-dropzone-icon {
  font-size: 36px;
  margin-bottom: 8px;
}
.legal-doc-dropzone-title {
  font-size: 15px;
  font-weight: 600;
  color: #303133;
  margin-bottom: 4px;
}
.legal-doc-dropzone-sub {
  font-size: 12px;
  color: #909399;
  max-width: 460px;
  margin: 0 auto;
  line-height: 1.6;
}
.legal-doc-dropzone-hint {
  font-size: 12px;
  color: #67c23a;
  margin-top: 8px;
}
.legal-doc-pending {
  margin-top: 4px;
  border-top: 1px dashed #ebeef5;
  padding-top: 8px;
}
.legal-doc-case-ok {
  color: #67c23a;
  font-weight: 600;
}
.legal-doc-case-miss {
  color: #e6a23c;
}
:deep(.legal-doc-row-warn) {
  background: #fdf6ec;
}

/* ===== 修复历史法院文书 结果面板 ===== */
.court-repair-result {
  background: #f5f7fa;
  border: 1px solid #e4e7ed;
  border-radius: 4px;
  padding: 10px 12px;
  font-size: 13px;
  line-height: 1.8;
  color: #606266;
  width: 100%;
}
.court-repair-detail {
  margin-top: 8px;
  max-height: 240px;
  overflow-y: auto;
  border-top: 1px solid #e4e7ed;
  padding-top: 6px;
}
.court-repair-row {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 3px 0;
  font-size: 12px;
}
.court-repair-name {
  flex: 1;
  color: #303133;
  word-break: break-all;
}
.court-repair-reason {
  color: #909399;
  font-size: 11px;
  max-width: 220px;
  text-align: right;
}
.court-repair-files {
  color: #67c23a;
  font-size: 11px;
  white-space: nowrap;
}
</style>
