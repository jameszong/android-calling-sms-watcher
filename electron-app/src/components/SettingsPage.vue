<!--
  SettingsPage（⑤b，原型屏 9「设置，域分仓」）：左分仓导航 **5 仓** + 右侧
  **v-show 常驻**（v-if 即 P0，②b 教训）；每仓独立「保存本仓」（不变量 2：
  各域键集互不牵连，test/stores.settingsForms.test.ts 钉死）。

  仓归属裁决：通知与推送=I/H/J/K；短信转发规则=F（forwardRules store，
  逗号串⇄array 唯一出处在 store）；AI 模型与识别=G（smartsheet 搬入本仓）；
  通话录音采集=B（CallRecordingSettings 原样嵌入，组件本体零改=不变量 9）；
  文书下载与存储=自旧推送设置页搬来。模型与智能体=E 二期不建；数据与备份=D
  不建；法院库=C 保持独立子菜单，不进本页。

  组件零直调 IPC（不变量 12）；文案/判定逻辑不在此发明（掩码口径在主进程
  settingsService；「全部设备」显示是唯一组件层措辞，§5.1.1 允许）。
-->
<template>
  <div class="settings-page">
    <div class="page-header">
      <h2>设置</h2>
    </div>
    <div class="settings-layout">
      <!-- 左分仓导航（原始值 activeRepo，非新对象源） -->
      <div class="repo-nav">
        <div
          v-for="repo in REPOS"
          :key="repo.key"
          class="repo-nav-item"
          :class="{ 'is-active': activeRepo === repo.key }"
          @click="activeRepo = repo.key"
        >
          {{ repo.icon }} {{ repo.label }}
        </div>
      </div>

      <div class="repo-body">
        <!-- ===== 仓 1：通知与推送 ===== -->
        <div v-show="activeRepo === 'notify'">
          <div class="page-header"><h3>通知与推送</h3></div>
          <el-form label-width="140px" style="max-width: 600px;" size="small">
            <el-form-item label="本地桌面通知">
              <div style="display:flex;align-items:center;gap:8px;">
                <el-switch v-model="pushForm.local_notification_enabled" active-value="true" inactive-value="false" />
                <span style="font-size:12px;color:#909399;">收到新的通话/短信时弹出 Windows 通知</span>
              </div>
            </el-form-item>
            <el-form-item>
              <el-button size="small" @click="onTestLocalNotify">测试本地通知</el-button>
            </el-form-item>

            <el-divider />

            <el-form-item label="远程推送方式">
              <el-select v-model="pushForm.notification_type" style="width:100%;">
                <!-- F-5：'' = 未设定（init 缺失态不虚构 'WeCom'）；收口 C-2 起保存恒写，
                     空态显式落 ''（pusher 对 ''/缺失行为相同=B-1 零扰动），「未设定」可持久 -->
                <el-option label="未设定（默认全推已配置渠道）" value="" />
                <el-option label="企业微信 (WeCom)" value="WeCom" />
                <el-option label="Telegram Bot" value="Telegram" />
                <el-option label="关闭（不远程推送）" value="None" />
              </el-select>
            </el-form-item>

            <!-- WeCom（含未设定态：沿用旧「非 Telegram 即见企微字段」结构） -->
            <template v-if="pushForm.notification_type !== 'Telegram'">
              <el-form-item label="Webhook URL">
                <el-input v-model="pushForm.wecom_webhook" placeholder="https://qyapi.weixin.qq.com/..." />
              </el-form-item>
              <el-form-item>
                <el-button size="small" @click="onTestWecom">测试 WeCom 推送</el-button>
              </el-form-item>
            </template>

            <!-- Telegram -->
            <template v-else>
              <el-form-item label="Bot Token">
                <el-input v-model="pushForm.tg_bot_token" placeholder="123456:ABC-DEF..." />
              </el-form-item>
              <el-form-item label="Chat ID">
                <el-input v-model="pushForm.tg_chat_id" placeholder="12345678" />
              </el-form-item>
              <el-form-item>
                <el-button size="small" @click="onTestTelegram">测试 Telegram 推送</el-button>
              </el-form-item>
            </template>

            <el-divider />

            <el-form-item label="开庭提醒">
              <div style="display:flex;align-items:center;gap:8px;">
                <el-switch v-model="pushForm.hearing_reminder_enabled" active-value="true" inactive-value="false" />
                <span style="font-size:12px;color:#909399;">开庭当日 08:30 自动推送当日开庭到企微（每天至多一次）</span>
              </div>
            </el-form-item>
            <el-form-item>
              <el-button size="small" type="warning" :loading="pushingAll" @click="onPushNow">
                立即同步全部开庭到企微
              </el-button>
            </el-form-item>

            <el-form-item>
              <span class="masked-hint">
                密钥/webhook 按白名单原值回显（settings:get masked 口径，白名单外一律掩码）；仅本仓「保存本仓」会写入这些键。
              </span>
            </el-form-item>
            <el-form-item>
              <el-button type="primary" @click="onSavePush">保存本仓</el-button>
            </el-form-item>
          </el-form>
        </div>

        <!-- ===== 仓 2：短信转发规则 ===== -->
        <div v-show="activeRepo === 'rules'">
          <div class="page-header">
            <h3>短信转发规则</h3>
            <el-button type="primary" size="small" @click="openAddRule">添加规则</el-button>
          </div>
          <el-table :data="ruleStore.rules" stripe size="small" style="width: 100%" v-if="ruleStore.rules.length > 0" v-loading="ruleStore.loading">
            <el-table-column label="设备" width="160">
              <!-- 显示逻辑在组件层（§5.1.1）：null/''（含旧库 '' 态）→「全部设备」 -->
              <template #default="{ row }">
                {{ row.device_serial ? devicesStore.labelFor(row.device_serial) : '全部设备' }}
              </template>
            </el-table-column>
            <el-table-column prop="sender_number" label="发件人" width="140" />
            <el-table-column prop="wecom_name" label="应用名称" width="120" />
            <el-table-column prop="wecom_agentid" label="AgentID" width="100" />
            <el-table-column label="接收人" width="120">
              <template #default="{ row }">{{ listToUsersText(row.wecom_users) }}</template>
            </el-table-column>
            <el-table-column label="操作" width="180" align="center">
              <template #default="{ row }">
                <el-button size="small" @click="openEditFor(row)">编辑</el-button>
                <el-button size="small" type="danger" @click="onRemoveRule(row.id)">删除</el-button>
              </template>
            </el-table-column>
          </el-table>
          <el-empty v-else-if="!ruleStore.loading" description="暂无转发规则" />
          <div class="masked-hint" style="margin-top:8px;">
            规则命中后按发件人号码将短信转发到企业微信应用消息；「全部设备」对任何被监控设备生效。
          </div>
        </div>

        <!-- ===== 仓 3：AI 模型与识别 ===== -->
        <div v-show="activeRepo === 'ai'">
          <div class="page-header"><h3>AI 模型与识别</h3></div>
          <el-form label-width="140px" style="max-width: 600px;" size="small">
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
              <el-input v-model="aiConfigForm.wecom_smartsheet_webhook" placeholder="企微智能表格 webhook（开庭记录推送用，仅本机保存）" />
            </el-form-item>
            <el-form-item label="提示词说明">
              <span style="font-size:12px;color:#909399;">
                AI 将自动解析传票 PDF 图片，提取：法院名称、案号、开庭时间、开庭地点。<br/>
                使用火山引擎豆包视觉模型，需先在火山引擎控制台开通模型服务并获取 API Key。
              </span>
            </el-form-item>
            <el-form-item>
              <el-button type="primary" @click="onSaveAi">保存本仓</el-button>
            </el-form-item>
          </el-form>
        </div>

        <!-- ===== 仓 4：通话录音采集（B 裁决：组件原样嵌入，本体零改） ===== -->
        <div v-show="activeRepo === 'callAudio'">
          <CallRecordingSettings />
        </div>

        <!-- ===== 仓 5：文书下载与存储 ===== -->
        <div v-show="activeRepo === 'court'">
          <div class="page-header"><h3>文书下载与存储</h3></div>
          <el-form label-width="140px" style="max-width: 600px;" size="small">
            <el-form-item label="启用法院文书下载">
              <el-switch v-model="courtForm.court_enabled" active-value="true" inactive-value="false" />
            </el-form-item>
            <el-form-item label="下载后向法院确认">
              <div style="display:flex;align-items:center;gap:8px;">
                <el-switch v-model="courtForm.court_receipt_enabled" active-value="true" inactive-value="false" />
                <span style="font-size:12px;color:#909399;">
                  全部文书下载成功后，自动向法院送达系统标记已查阅（等同打开短信链接）；仅实时接收的短信自动执行；需要身份核验时将用本机号码后 4 位。
                </span>
              </div>
            </el-form-item>
            <el-form-item label="下载目录">
              <div style="display:flex;gap:8px;width:100%;">
                <el-input v-model="courtForm.court_download_dir" placeholder="默认为应用数据目录/court_downloads" style="flex:1;" />
                <el-button size="small" @click="onBrowseCourtDir">选择目录</el-button>
              </div>
            </el-form-item>
            <el-form-item label="测试下载">
              <div style="display:flex;flex-direction:column;gap:8px;width:100%;">
                <el-input v-model="testCourtUrl" placeholder="输入法院 URL 测试下载" />
                <el-button size="small" type="primary" @click="onTestCourtDownload" :loading="courtTesting">测试下载</el-button>
              </div>
            </el-form-item>
            <el-form-item label="补签收">
              <div style="display:flex;flex-direction:column;gap:8px;width:100%;">
                <div style="font-size:12px;color:#909399;line-height:1.5;">
                  粘贴法院短信链接，对已下载的送达批次手动标记已查阅/已签收（等同打开短信链接）。
                  用于历史批次、验收与失败重试；dxqm 签字确认链接不支持。
                </div>
                <el-input v-model="receiptUrl" placeholder="法院短信链接" />
                <el-button size="small" type="warning" :loading="receiptSending" @click="onReceiptSend">
                  补签收（仅对已下载文书）
                </el-button>
                <div v-if="receiptResult" class="receipt-result" :class="{ 'is-error': !receiptResult.ok }">
                  <div v-if="receiptResult.status">状态: <b>{{ receiptResult.status }}</b></div>
                  <div v-if="receiptResult.verify">核验: <b>{{ receiptResult.verify }}</b></div>
                  <div>{{ receiptResult.message || receiptResult.error }}</div>
                </div>
              </div>
            </el-form-item>
            <el-form-item label="修复历史文件">
              <div style="display:flex;flex-direction:column;gap:8px;width:100%;">
                <div style="font-size:12px;color:#909399;line-height:1.5;">
                  从 12368 短信重新下载数据库中“文件丢失”的法院文书到当前下载目录。
                  <br>适用于：修改过下载目录、文件被移动到其他位置等场景。
                </div>
                <el-button size="small" type="warning" @click="onRepairMissing" :loading="courtRepairing">
                  重新下载丢失的法院文书
                </el-button>
                <div v-if="courtRepairResult" class="court-repair-result">
                  <!-- 原文用全角空格（U+3000）作分隔；新组件受 no-irregular-whitespace
                       约束（旧 App.vue 豁免 ESLint），换等价宽度实体 &emsp;，渲染视觉不变 -->
                  <div>扫描: <b>{{ courtRepairResult.count }}</b>&emsp;成功: <b style="color:#67c23a">{{ courtRepairResult.downloaded }}</b>&emsp;失败: <b style="color:#f56c6c">{{ courtRepairResult.failed }}</b></div>
                  <div v-if="courtRepairResult.verifyResult">路径已修复: <b>{{ courtRepairResult.verifyResult.repaired }}</b>&emsp;仍缺失: <b style="color:#e6a23c">{{ courtRepairResult.verifyResult.missing }}</b></div>
                  <el-button v-if="courtRepairResult.results && courtRepairResult.results.length" size="small" type="primary" link @click="showRepairDetail = !showRepairDetail">
                    {{ showRepairDetail ? '收起' : '查看' }}详情
                  </el-button>
                  <div v-if="showRepairDetail" class="court-repair-detail">
                    <div v-for="(r, idx) in courtRepairResult.results" :key="idx" class="court-repair-row">
                      <el-tag size="small" :type="r.status === 'ok' ? 'success' : (r.status === 'no-files' ? 'warning' : 'danger')">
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
            <el-form-item>
              <el-button type="primary" @click="onSaveCourt">保存本仓</el-button>
            </el-form-item>
          </el-form>
        </div>
      </div>
    </div>

    <!-- ===== 添加/编辑转发规则对话框（迁自 App.vue :569-600） ===== -->
    <el-dialog v-model="showRuleDialog" :title="ruleStore.editingId != null ? '编辑转发规则' : '添加转发规则'" width="500px" @close="ruleStore.openAdd()">
      <el-form label-width="100px" size="small" @submit.prevent>
        <el-form-item label="设备">
          <el-select v-model="ruleStore.draft.device_serial" placeholder="选择设备（留空=全部设备）" clearable style="width: 100%">
            <el-option v-for="d in ruleDeviceOptions" :key="d.serial" :label="d.label" :value="d.serial" />
          </el-select>
        </el-form-item>
        <el-form-item label="发件人号码">
          <el-input v-model="ruleStore.draft.sender_number" placeholder="留空匹配所有号码" />
        </el-form-item>
        <el-form-item label="AgentID">
          <el-input v-model="ruleStore.draft.wecom_agentid" />
        </el-form-item>
        <el-form-item label="Secret">
          <el-input v-model="ruleStore.draft.wecom_secret" />
        </el-form-item>
        <el-form-item label="应用名称">
          <el-input v-model="ruleStore.draft.wecom_name" />
        </el-form-item>
        <el-form-item label="CorpID">
          <el-input v-model="ruleStore.draft.wecom_corpid" />
        </el-form-item>
        <el-form-item label="接收人">
          <el-input v-model="ruleUsersText" placeholder="用户ID,多个逗号分隔" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showRuleDialog = false">取消</el-button>
        <el-button type="primary" @click="submitRule">{{ ruleStore.editingId != null ? '保存' : '确定' }}</el-button>
      </template>
    </el-dialog>

    <!-- 版本底行（常显；文案单源 formatAppVersionLine，零字面量） -->
    <div class="app-version-footer">{{ appVersionLine }}</div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import CallRecordingSettings from './CallRecordingSettings.vue';
import { useDevicesStore } from '../stores/devices';
import { useSettingsFormsStore } from '../stores/settingsForms';
import { useForwardRulesStore, listToUsersText, usersTextToList } from '../stores/forwardRules';
import { useDocumentsStore } from '../stores/documents';
import { useSmsStore } from '../stores/sms';
import { pushNowOutcome } from '../rendererUtil/hearingPushDisplay';
import { formatAppVersionLine } from '../rendererUtil/appInfoDisplay';

// 左导航：键为原始值字符串（watch 源纪律——本页不设 watcher，仅 activeRepo 切换 v-show）
type RepoKey = 'notify' | 'rules' | 'ai' | 'callAudio' | 'court';
const REPOS: ReadonlyArray<{ key: RepoKey; icon: string; label: string }> = [
  { key: 'notify', icon: '🔔', label: '通知与推送' },
  { key: 'rules', icon: '📋', label: '短信转发规则' },
  { key: 'ai', icon: '🤖', label: 'AI 模型与识别' },
  { key: 'callAudio', icon: '🎙️', label: '通话录音采集' },
  { key: 'court', icon: '🏛️', label: '文书下载与存储' },
];
const activeRepo = ref<RepoKey>('notify');

const settingsStore = useSettingsFormsStore();
const ruleStore = useForwardRulesStore();
const devicesStore = useDevicesStore();
const documentsStore = useDocumentsStore();
const smsStore = useSmsStore();

// store 表单稳定引用（v-model 直绑 store 状态对象；④ 守卫 grep 本文件 v-model 键名）
const pushForm = settingsStore.pushForm;
const courtForm = settingsStore.courtForm;
const aiConfigForm = settingsStore.aiConfigForm;

// ===== 保存（envelope {ok,error}，失败不抛；成功文案与拆分前一致） =====
async function onSavePush(): Promise<void> {
  const r = await settingsStore.savePushForm();
  r.ok ? ElMessage.success('设置已保存') : ElMessage.error(r.error || '保存失败');
}
async function onSaveCourt(): Promise<void> {
  const r = await settingsStore.saveCourtForm();
  r.ok ? ElMessage.success('设置已保存') : ElMessage.error(r.error || '保存失败');
}
async function onSaveAi(): Promise<void> {
  const r = await settingsStore.saveAiConfigForm();
  r.ok ? ElMessage.success('AI 配置已保存') : ElMessage.error(r.error || '保存失败');
}

// ===== 测试动作（不变量 3：用输入框当前值；提示留组件层） =====
async function onTestLocalNotify(): Promise<void> {
  const r = await settingsStore.testLocalNotification();
  r.ok
    ? ElMessage.success('已发送本地通知，请查看屏幕右下角')
    : ElMessage.error(r.error || '本地通知发送失败');
}
async function onTestWecom(): Promise<void> {
  const r = await settingsStore.testWecom();
  r.ok ? ElMessage.success('推送成功') : ElMessage.error(`推送失败: ${r.error}`);
}
async function onTestTelegram(): Promise<void> {
  const r = await settingsStore.testTelegram();
  r.ok ? ElMessage.success('推送成功') : ElMessage.error(`推送失败: ${r.error}`);
}

// ===== 立即同步全部开庭到企微（K 裁决 hearing:pushNow；三态文案唯一出口
// rendererUtil/hearingPushDisplay——与日历页「同步到企业微信」按钮共用） =====
const pushingAll = ref(false);
async function onPushNow(): Promise<void> {
  pushingAll.value = true;
  const out = pushNowOutcome(await settingsStore.pushNow());
  out.type === 'success' ? ElMessage.success(out.message) : ElMessage.warning(out.message);
  pushingAll.value = false;
}

// ===== 转发规则 =====
const showRuleDialog = ref(false);

/** 接收人输入 ⇄ 草稿数组：转换唯一出处 = forwardRules store 纯函数（模板零 split/join） */
const ruleUsersText = computed<string>({
  get: () => listToUsersText(ruleStore.draft.wecom_users),
  set: (text) => {
    ruleStore.draft.wecom_users = usersTextToList(text);
  },
});

/**
 * 规则设备下拉：物理设备折叠视图的全部 transport serial（含当前 active 与
 * 已登记的 ip:port 端点 serial；canonical 视图无裸 serial 之外的键）。
 * 旧下拉源=getDevices 裸表——⑤b 随主视图换源（偏差 4：新选值=transport serial，
 * 旧存量行值仍是 serial 字符串，行为零变）。
 */
const ruleDeviceOptions = computed(() => {
  const seen = new Set<string>();
  const out: Array<{ serial: string; label: string }> = [];
  for (const dev of devicesStore.devices) {
    const serials: string[] = [];
    if (dev.activeTransportSerial) serials.push(dev.activeTransportSerial);
    for (const t of dev.transports) serials.push(t.serial);
    for (const s of serials) {
      if (seen.has(s)) continue;
      seen.add(s);
      out.push({ serial: s, label: `${devicesStore.labelFor(s)}（${s}）` });
    }
  }
  return out;
});

function openAddRule(): void {
  ruleStore.openAdd();
  showRuleDialog.value = true;
}

/** C-1（NEW-1 P0 收口）：回填草稿后必须开对话框——基线 App.vue:1266 editRule 尾部
 *  有 showRuleDialog=true，⑤b 迁移丢失致「编辑」零响应。与 openAddRule 同形态，
 *  不动 store；对话框 @close="ruleStore.openAdd()" 的草稿重置语义不变。 */
function openEditFor(row: ForwardRuleView): void {
  ruleStore.openEdit(row);
  showRuleDialog.value = true;
}

async function submitRule(): Promise<void> {
  const r = ruleStore.editingId != null ? await ruleStore.update() : await ruleStore.add();
  if (!r.ok) {
    ElMessage.error(r.error || '保存规则失败');
    return;
  }
  ElMessage.success(ruleStore.editingId != null ? '规则已更新' : '规则已添加');
  showRuleDialog.value = false;
  ruleStore.openAdd(); // 清草稿与 editingId
}

async function onRemoveRule(id: number): Promise<void> {
  const r = await ruleStore.remove(id);
  r.ok ? ElMessage.success('已删除') : ElMessage.error(r.error || '删除失败');
}

// ===== 文书下载与存储（旧 App court 段迁移；刷新编排在组件层：动作可能新增文书） =====
const testCourtUrl = ref('');
const courtTesting = ref(false);
const courtRepairing = ref(false);
const courtRepairResult = ref<Awaited<ReturnType<typeof settingsStore.repairMissingCourtDocuments>>['result'] | null>(null);
const showRepairDetail = ref(false);

// ===== 补签收（2026-12-01 法院签收回执卡：手动补签已下载送达批次） =====
const receiptUrl = ref('');
const receiptSending = ref(false);
const receiptResult = ref<{ ok: boolean; status?: string; verify?: string; message?: string; error?: string } | null>(null);

async function onReceiptSend(): Promise<void> {
  const url = receiptUrl.value.trim();
  if (!url) {
    ElMessage.warning('请输入法院短信链接');
    return;
  }
  try {
    await ElMessageBox.confirm(
      '将向法院侧标记该送达批次为已查阅/已签收，等同打开短信链接。\n\n请确认文书已下载，且仅对已下载的送达批次操作。\n是否继续？',
      '补签收确认',
      { confirmButtonText: '确认补签收', cancelButtonText: '取消', type: 'warning' },
    );
  } catch {
    return; // user cancelled — 不发请求
  }
  receiptSending.value = true;
  receiptResult.value = null;
  const r = await settingsStore.receiptSend(url);
  receiptResult.value = r;
  if (r.ok) {
    ElMessage.success(r.message || '签收成功');
  } else {
    ElMessage.error(r.message || r.error || '签收失败');
  }
  receiptSending.value = false;
}

async function onBrowseCourtDir(): Promise<void> {
  const r = await settingsStore.selectCourtDownloadDir();
  if (!r.ok && r.error) ElMessage.error(r.error);
}

async function onTestCourtDownload(): Promise<void> {
  const url = testCourtUrl.value.trim();
  if (!url) {
    ElMessage.warning('请输入法院 URL 链接');
    return;
  }
  courtTesting.value = true;
  const r = await settingsStore.testCourtDownload(url);
  if (r.ok) {
    ElMessage.success(`成功下载 ${r.count} 个 PDF 文件`);
    void documentsStore.refreshPage(); // ③b：文书读面唯一在 documents store
    void smsStore.refresh(); // ④b：新文书改变短信「本案文书」角标
  } else {
    ElMessage.error(`下载失败: ${r.error}`);
  }
  courtTesting.value = false;
}

async function onRepairMissing(): Promise<void> {
  if (courtRepairing.value) return;
  try {
    await ElMessageBox.confirm(
      '将扫描数据库中所有“文件不存在”的法院文书记录，从对应的 12368 短信中重新下载到当前下载目录。\n\n下载完成后会自动更新数据库中的文件路径。\n链接可能已过期。是否继续？',
      '修复历史法院文书',
      { confirmButtonText: '开始修复', cancelButtonText: '取消', type: 'warning' },
    );
  } catch {
    return; // user cancelled
  }
  courtRepairing.value = true;
  courtRepairResult.value = null;
  showRepairDetail.value = false;
  const r = await settingsStore.repairMissingCourtDocuments();
  courtRepairResult.value = r.result ?? null;
  if (r.ok && r.result) {
    if (r.result.count === 0) {
      ElMessage.info('未发现文件丢失的记录');
    } else {
      ElMessage.success(`修复完成: ${r.result.downloaded}/${r.result.count} 成功下载，${r.result.failed} 失败`);
      void documentsStore.refreshPage(); // ③b
      void smsStore.refresh(); // ④b
    }
  } else if (!r.ok) {
    ElMessage.error(r.error || '修复失败');
  }
  courtRepairing.value = false;
}

// 内部版本行：envelope → formatAppVersionLine（未读=「读取中…」；组件零字面量）
const appVersionLine = computed(() => formatAppVersionLine(settingsStore.appInfo));

onMounted(() => {
  devicesStore.init(); // 引用计数：规则设备下拉依赖 registry 列表（与 DevicePage 共存一份订阅）
  void settingsStore.loadAppInfo(); // 内部版本底行（envelope 落 appInfo，失败不抛）
  void settingsStore.init().then((r) => {
    if (!r.ok) ElMessage.warning(`读取设置失败，表单为默认值：${r.error || ''}`);
  });
  void ruleStore.load().then((r) => {
    if (!r.ok) ElMessage.error(`读取转发规则失败：${r.error || ''}`);
  });
});

onBeforeUnmount(() => {
  devicesStore.release();
});
</script>

<style scoped>
/* 与 App.vue 壳同口径的页头（App 的 .page-header 是 scoped，不会漏进来；此处自带一份） */
.page-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 16px;
}
.page-header h2,
.page-header h3 {
  margin: 0;
  color: #303133;
}
.settings-layout {
  display: flex;
  gap: 16px;
  align-items: flex-start;
}
.repo-nav {
  width: 160px;
  flex: none;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 4px;
  background: #fff;
  overflow: hidden;
}
.repo-nav-item {
  padding: 10px 12px;
  font-size: 13px;
  color: #606266;
  cursor: pointer;
  border-bottom: 1px solid var(--el-border-color-lighter);
}
.repo-nav-item:last-child {
  border-bottom: none;
}
.repo-nav-item:hover {
  background: var(--el-fill-color-light);
}
.repo-nav-item.is-active {
  color: #409eff;
  background: var(--el-color-primary-light-9);
  font-weight: 600;
}
.repo-body {
  flex: 1;
  min-width: 0;
}
.masked-hint {
  font-size: 12px;
  color: #909399;
  line-height: 1.6;
}

/* ===== 修复历史法院文书 结果面板（自 App.vue :1987-2027 逐字搬入；类名不改） ===== */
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

/* ===== 补签收结果（2026-12-01） ===== */
.receipt-result {
  background: #f5f7fa;
  border: 1px solid #e4e7ed;
  border-radius: 4px;
  padding: 8px 12px;
  font-size: 12px;
  line-height: 1.6;
  color: #606266;
}
.receipt-result.is-error {
  border-color: #f56c6c;
  background: #fef0f0;
}

/* ===== 内部版本底行（小号灰字，常显） ===== */
.app-version-footer {
  margin-top: 16px;
  font-size: 12px;
  color: #909399;
  text-align: right;
}
</style>
