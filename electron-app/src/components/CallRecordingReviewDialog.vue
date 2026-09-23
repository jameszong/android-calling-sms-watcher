<!--
  通话录音 · 人工复核弹窗（契约 §5.3）

  职责：一条已封存的录音 → 试听 → 校订转写 → 决定保存/丢弃 → 归入案件。
  D7-3B 校对面分工（用户拍板①）：**有分段**＝逐句内联校对（时间轴双击行，草稿经
  corrections-payload 事件上报，随本弹窗「确认保存/标记丢弃」提交），整片 textarea 隐藏；
  **无分段**老录音＝textarea 唯一校对面，行为零变更。每行恒一个有效写路径。
  三条不可让渡的正确性约束（均来自 docs/通话录音实测记录-2026-09-11.md）：
   1. 只有 store.currentPlayable 为真才有播放器。未 finalize 的 WAV 长度字段是占位值，
      播放器会"不报错也不发声"，绝不能让它出现在可播状态。
      （D7-1 起：audio 属主 = 右栏 CallTranscriptTimeline 的播放条，本弹窗零 audio 元素，
      可播门禁仍由本弹窗转发 store.currentPlayable，判定权威在主进程 isPlayable。）
   2. captured_sec ≤ 话单时长是"静音期不出包"的正常结果，但差值过大或 truncated
      时必须红条警示——律师拿半截录音当证据是事故。
   3. 丢弃是软删（keep_decision=0），文件按 rawKeepDays 到期才清理，弹窗内必须写明。

  ⑩a §4：选案块（远程搜索 + 就地建案）收敛进共用组件 CasePickerField——
  本组件不再自带一份案件查询状态；该组件只经 cases store 薄转发做只读搜索，
  不触碰「案件」页 store 持有的 keyword/rows/current 状态，污染顾虑同样不存在。
-->
<template>
  <el-dialog
    :model-value="modelValue"
    title="通话录音复核"
    width="1000px"
    :close-on-click-modal="false"
    destroy-on-close
    class="crd-dialog"
    @update:model-value="onVisibleChange"
  >
    <div v-loading="store.detailLoading" class="crd-wrap">
      <el-alert
        v-if="incomplete"
        class="crd-alert"
        type="error"
        :closable="false"
        show-icon
        title="该录音可能不完整，不建议直接作为证据提交"
        :description="incompleteDetail"
      />

      <div v-if="row" class="crd-meta">
        <span class="crd-strong">{{ row.contact_name || row.number || '未知号码' }}</span>
        <el-tag size="small" :type="row.direction === 'in' ? 'success' : 'info'">
          {{ directionLabel }}
        </el-tag>
        <span>{{ deviceDisplay(row) }}</span>
        <span v-if="row.phone_number_owner" class="crd-sub">本机 {{ row.phone_number_owner }}</span>
        <span v-if="row.sim_slot != null" class="crd-sub">卡{{ row.sim_slot + 1 }}</span>
        <span>{{ fmtTime(row.call_start_ms) }}</span>
        <el-tag size="small" :type="statusTag">{{ statusLabel }}</el-tag>
        <!-- D7-6① 多段拼接徽标：与列表行同源同文案（唯一出处 callAudio/spliceDisplay）。
             与本弹窗顶部那条「不完整」红条**正交**：红条讲尾部完整性（截断/缺口偏大），
             本徽标讲中段缺口（中断期间无音频、不补静音）——两者可并存，故各成一面不混串。
             判据在纯函数：非拼接件、全空 failed 行（无主档无音频）一律 null ⇒ 不出徽标。 -->
        <el-tooltip v-if="spliceInfo" :content="spliceInfo.note" placement="top">
          <el-tag size="small" :type="spliceInfo.type">{{ spliceInfo.text }}</el-tag>
        </el-tooltip>
      </div>

      <div v-if="!row && !store.detailLoading" class="crd-empty">
        <el-empty description="没有可复核的记录" />
      </div>

      <div v-if="row" class="crd-body">
        <!-- 左栏：证据固定信息（D7-1 起音频属主移交右栏 CallTranscriptTimeline，
             弹窗内不得有第二个 audio 元素；可播门禁仍是 store.currentPlayable） -->
        <section class="crd-left">
          <el-descriptions :column="1" size="small" border class="crd-desc">
            <el-descriptions-item label="话单时长">{{ secText(row.bill_duration_sec) }}</el-descriptions-item>
            <el-descriptions-item label="实收音频">{{ secText(row.captured_sec) }}</el-descriptions-item>
            <el-descriptions-item label="完整度">
              <span :class="mismatchClass">{{ completenessText }}</span>
            </el-descriptions-item>
            <el-descriptions-item label="采集参数">
              {{ row.sample_rate || '?' }}Hz · {{ row.channels || '?' }}声道 · {{ row.audio_source || '?' }}
            </el-descriptions-item>
            <el-descriptions-item label="录到了谁">
              <el-tag size="small" :type="store.coverageLabel(row).type">{{ store.coverageLabel(row).text }}</el-tag>
              <div class="crd-cov-note">{{ store.coverageNote(row) }}</div>
            </el-descriptions-item>
          </el-descriptions>

          <h4 class="crd-h4">证据固定</h4>
          <div v-for="f in hashFields" :key="f.label" class="crd-hash">
            <div class="crd-hash-head">
              <span>{{ f.label }}</span>
              <span class="crd-sub">{{ f.size ? fmtBytes(f.size) : '—' }}</span>
            </div>
            <div class="crd-hash-row">
              <code class="crd-sha">{{ f.sha || '未生成' }}</code>
              <el-button v-if="f.sha" link type="primary" size="small" @click="copy(f.sha)">复制</el-button>
            </div>
            <div v-if="f.path" class="crd-sub crd-path" :title="f.path">{{ f.path }}</div>
          </div>
          <div class="crd-actions">
            <el-button size="small" @click="store.openFile(row.id, 'file')">打开文件</el-button>
            <el-button size="small" @click="store.openFile(row.id, 'folder')">打开所在目录</el-button>
            <!-- 导出是次要动作：降 default 型；纪要生成中/任一写操作进行中禁点（busy guard）。
                 F-3（修复轮 2，Tom P2-2）：导出主进程按**已落库** corrections 投影出件，草稿未保存
                 ⇒ 屏幕与出件两口径；有未保存载荷（≠null）即禁点+title 诚实指路。保存成功⇒等价抑制
                 ⇒ payload 回 null⇒自动恢复（零新状态）。打印不 gate（WYSIWYG：屏幕即草稿）。
                 D7-4B：txt/srt 双按钮（按钮文案＝出件文件名，零隐藏状态）；主进程有效读单点
                 对两格式同样成立 ⇒ 同一组 gate（exportDisabled/exportDirtyTitle 两个 computed
                 单源共用，措辞不得在按钮上各写一遍）。loading 按格式分挂：只有正在出件的
                 那一颗转圈，另一颗不冒充进度。 -->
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
          </div>
          <div v-if="rawExpiresText" class="crd-sub">{{ rawExpiresText }}</div>

          <!-- D7-6③ 采集分段诊断（折叠区，就落在完整度/证据固定旁边——同属「这份音频到底怎么来的」）：
               逐段 index/段件/音频秒/墙钟秒/有声秒/段后缺口/结束原因（中文七值单源）+ 拼接取证提示。
               **判据与逐格文案全在 callAudio/spliceDisplay**（本块零判定）：非拼接件与全空 failed 行
               spliceLedger 为 null ⇒ 整块不渲染（不给一个永远空着的诊断区）；splice 旗标为真但段账
               缺失/损坏 ⇒ 显式空态（说清哪几项不可核验 + 取证改走哪里），不给空表。
               提示：本块在 .crd-left 内，打印出件面（body.print-timeline）整列不出件；出件件里
               缺口事实由时间轴的「采集缺口」分隔行与打印头的缺口行承担（见 CallTranscriptTimeline）。 -->
          <details v-if="spliceLedger" class="crd-splice">
            <summary>
              采集分段诊断
              <span v-if="spliceInfo" class="crd-sub">{{ spliceInfo.text }}</span>
            </summary>
            <!-- F-1：空态整句引 spliceDisplay 常量（此前是手写第二份：首句抄自模块、后半句已漂移） -->
            <div v-if="!spliceLedger.ledgerReadable" class="crd-splice-empty">
              {{ SPLICE_LEDGER_UNREADABLE_NOTE }}
            </div>
            <table v-else class="crd-splice-table">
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
                <!-- F-8：key 用**位置键**，不用 s.index——脏账（重复段号）会撞 key，
                     而 parseSpliceLedger 只补缺失段号、不去重（不在这里改数据，只保证渲染稳定） -->
                <tr v-for="(s, si) in spliceLedger.segments" :key="segKey(si)">
                  <td>{{ s.index }}</td>
                  <td class="crd-splice-file" :title="s.rawPath || '该段没有产出文件（rawPath 未记账）'">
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
            <div class="crd-splice-note">{{ SPLICE_FORENSIC_NOTE }}</div>
          </details>
        </section>

        <!-- 右栏：转写 + 归案 + 决策 -->
        <section class="crd-right">
          <div class="crd-row-between">
            <h4>转写文本</h4>
            <div>
              <el-tag size="small" :type="asrTag">{{ asrLabel }}</el-tag>
              <el-button
                size="small"
                type="primary"
                link
                :loading="busy"
                :disabled="!canTranscribe"
                @click="doTranscribe"
              >
                {{ row.asr_status === 'done' ? '重新转写' : row.asr_status === 'failed' ? '重试' : '转写' }}
              </el-button>
            </div>
          </div>
          <!-- 时间轴主视图（D7-1）：笔录/对轨两态 + 证据条 + 播放器属主（audio 在本 SFC 内，
               弹窗不再自带第二个）。无分句结构时它会说清原因（降级理由与气泡视图同一出处）。 -->
          <CallTranscriptTimeline
            class="crd-timeline"
            :row="row"
            :playable="store.currentPlayable"
            :case-number="timelineCaseNumber"
            @corrections-payload="correctionsPayload = $event"
          />

          <!-- 通话纪要：转写完成后异步生成（两供应商都产，D-SUM 裁决 2；状态变化经 summary-event 分级刷新） -->
          <div class="crd-summary">
            <div class="crd-row-between">
              <h4>通话纪要</h4>
              <div class="crd-summary-head-actions">
                <el-tag size="small" :type="summaryTagType">{{ summaryLabel }}</el-tag>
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
                <!-- D7-4B 复制纪要：复用 SHA 复制的 copy() 剪贴板先例（唯一剪贴板逻辑出处，不新造第二份）；
                     只读操作不绑写路径 busy gate。诚实态＝与正文同一 v-if 模式（done 且文本非空才渲染），
                     没有纪要时此按钮不存在——状态牌/正文已各自解释「为什么没有」，不给永远复制空串的假按钮。 -->
                <el-button
                  v-if="row.summary_status === 'done' && row.summary_text"
                  size="small"
                  type="primary"
                  link
                  @click="copy(row.summary_text)"
                >复制纪要</el-button>
              </div>
            </div>
            <div v-if="row.summary_status === 'done'" class="crd-summary-text">{{ row.summary_text }}</div>
            <div v-else-if="(row.summary_status === 'queued' || row.summary_status === 'running') && summaryFeatureEnabled" class="crd-sub">
              正在生成纪要（串行队列，完成后本区块自动更新）…
            </div>
            <div v-else-if="row.summary_status === 'failed'" class="crd-summary-fail">
              {{ row.summary_error || '纪要生成失败' }}
            </div>
            <div v-else-if="row.summary_status === 'skipped'" class="crd-summary-skipped">
              {{ row.summary_error || '未配置火山引擎 API Key，无法生成纪要（转写文本未上传）；配好后可点右上「重新生成纪要」' }}
            </div>
            <div v-else class="crd-sub">{{ summaryNoneHint }}</div>
          </div>

          <!-- D7-3B 用户拍板①：分段行隐藏整片 textarea（内联校对＝唯一校订写路径，灭双写覆盖+
               「改整片、出件却没改」分叉陷阱）；无分段老录音保留 textarea 为唯一校对面。
               每行恒一个有效写路径。 -->
          <details v-if="!hasDialogue" class="crd-edit">
            <summary>校对 / 编辑整片文本</summary>
            <el-input
              v-model="text"
              type="textarea"
              :rows="12"
              resize="vertical"
              :placeholder="asrPlaceholder"
            />
          </details>
          <div class="crd-sub crd-asrmeta">
            <span v-if="textDirty" class="crd-dirty">已编辑 · 保存后记为「人工校订转写」</span>
            <span v-if="correctionsPayload !== null" class="crd-dirty">有未保存的逐句校订 · 随「确认保存」落库</span>
            <span v-if="row.asr_chunks">分片 {{ row.asr_chunks }}</span>
            <span v-if="row.asr_seconds">计费 {{ row.asr_seconds }}s</span>
            <span v-if="row.asr_model">{{ row.asr_model }}</span>
            <span v-if="row.asr_status === 'failed' && row.asr_error" class="crd-err">
              {{ row.asr_error }}
            </span>
            <span v-if="row.asr_status === 'skipped'">
              {{ row.asr_error || ASR_SKIPPED_HINT }}
            </span>
          </div>

          <h4 class="crd-h4">归入案件</h4>
          <!-- ⑩a §4：选案块收敛进共用组件（远程搜索/就地建案/清空语义逐条保留），
               本组件不再内联第二份案件远程搜索块（P4 一个出处） -->
          <CasePickerField v-model="caseId" :current-row="pickerCurrentRow" />

          <h4 class="crd-h4">备注</h4>
          <el-input v-model="note" type="textarea" :rows="3" resize="none" placeholder="例：对方承认欠款事实，出现在第 3 分钟" />
        </section>
      </div>
    </div>

    <template #footer>
      <div class="crd-foot">
        <span class="crd-sub">{{ discardHint }}</span>
        <div>
          <el-button @click="close">关闭</el-button>
          <el-button type="warning" :loading="busy" :disabled="!row" @click="discard">标记丢弃</el-button>
          <el-button type="success" :loading="busy" :disabled="!row" @click="save">确认保存</el-button>
        </div>
      </div>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { parseDialogue } from '../callAudio/dialogue';
import { billGapWarns } from '../callAudio/wavUtil';
// D7-6：采集分段（拼接徽标 / 逐段诊断 / 取证提示）的判据与文案唯一出处（零依赖纯函数）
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
import { computed, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { useCallRecordingsStore } from '../stores/callRecordings';
import { useCasesStore } from '../stores/cases';
import { useDevicesStore } from '../stores/devices';
import CallTranscriptTimeline from './CallTranscriptTimeline.vue';
import CasePickerField from './CasePickerField.vue';
import { caseNumberCellLabel, type CaseOptionRow } from './caseOptionDisplay';
// T15c：skipped 兜底文案收编进 rendererUtil/format（与 CallRecordingsPage 曾是逐字同的两份）
import { ASR_SKIPPED_HINT } from '../rendererUtil/format';
import type { CallRecordingRow } from '../db/types';

const props = withDefaults(
  defineProps<{ modelValue: boolean; id?: number | null }>(),
  { id: null },
);
const emit = defineEmits<{ (e: 'update:modelValue', v: boolean): void }>();

const store = useCallRecordingsStore();
// T11-C：别名映射单一出处，本组件只转发
const devicesStore = useDevicesStore();

/** T9b：设备显示名单一出处 = devices store labelFor（行内 device_name 旧名快照级已删；未注册 serial 原样返回） */
function deviceDisplay(r: CallRecordingRow): string {
  return devicesStore.labelFor(r.device_serial);
}
const text = ref('');
const note = ref('');
const caseId = ref<number | null>(null);
const originalText = ref('');
const busy = ref(false);
/**
 * D7-3B：时间轴内联校对的 confirm 载荷（null=未提供/未动过，COALESCE 保留存量；
 * ''=真清空；非空=全量替换 JSON）。构造唯一出处 = CallTranscriptTimeline 的
 * corrections-payload 事件（底层 timelineLayout.correctionsPayloadOf，Y-A 三规则），
 * 本组件只存储与转发，绝不自行序列化。
 */
const correctionsPayload = ref<string | null>(null);

const row = computed<CallRecordingRow | null>(() => store.current);

/**
 * D7-6：拼接账与其徽标。**一次解析两处消费**（头部徽标 + 折叠诊断区），
 * 判据（splice===true ∧ 账目确有音频）与文案全在 callAudio/spliceDisplay：
 * 非拼接件、全空 failed 行、在途半成品账 ⇒ null ⇒ 徽标与诊断区都不出现。
 */
const spliceLedger = computed<SpliceLedger | null>(() =>
  row.value ? parseSpliceLedger(row.value.integrity_json) : null,
);
const spliceInfo = computed<SpliceDisplay | null>(() =>
  spliceLedger.value ? spliceDisplay(spliceLedger.value) : null,
);

/** F-8：诊断表行 key＝**位置键**。段号是脏数据可控字段（重复段号 ⇒ key 撞车），
 *  而位置在账内唯一且稳定；本组件不改数据（只保证渲染不因脏账错位）。 */
function segKey(i: number): string {
  return `seg-${i}`;
}

/* T-5（⑩cB 附项，廉价路径）：已绑案件行取自 cases store 的全量选案读（宿主录音页
   onMounted 已加载过该列表——本组件零新取数、零新 IPC），让远程搜索窗口外的
   当前案件在下拉里保持可读标签而非裸 id（CaseAssignDialog 的 currentRow 同法）。
   列表未加载或案件落在 300 行窗外 → null，下拉行为与改动前一致（诚实降级不谎报）。 */
const casesStore = useCasesStore();
const pickerCurrentRow = computed<CaseOptionRow | null>(() => {
  const id = row.value?.case_id;
  if (id == null) return null;
  return casesStore.caseSelectRows.find((c) => c.id === id) ?? null;
});

/* ---------- 打开时取数，并把行数据同步进编辑区 ---------- */
/**
 * 真机缺陷修复（用户报“点复核只看到一个转圈”）：原来这个 watch 的源是
 * `() => [props.modelValue, props.id, store.current?.id]` —— **getter 返回新数组时
 * Vue 只能按引用比较**，所以只要 `store.current` 一变就重跑回调；而回调里的
 * `openDetail()` 又会写 `store.current` ⇒ 取数完成立刻再次触发取数，
 * **无限自我循环**，detailLoading 几乎常真 ⇒ 看起来就是“只有 loading”。
 * 改法：源只放“打开哪一行”这个原始值（openKey），取数结果不再参与触发。
 */
const openKey = computed(() => (props.modelValue && props.id != null ? String(props.id) : ''));
const draftFor = ref<number | null>(null);

watch(openKey, async (key, prev) => {
  if (!key) {
    // 关闭即释放快照：否则 current 滞留上一条，重开同一行会拿到过期快照
    // 覆盖刚完成的转写。（audio 属主在时间轴组件，快照释放→组件卸载即停声，无需在此 pause）
    store.closeDetail();
    draftFor.value = null;
    correctionsPayload.value = null; // D7-3B：卸载的时间轴不会再报基线，防残留载荷污染下一次保存
    return;
  }
  // 同一行重开（先关后开）也要重取：key 经空串过渡过，prev 不相等就会走这里
  if (prev && prev === key && store.current) return;
  await loadDetail(Number(key));
}, { immediate: true });

/** 取数 + 把快照装进编辑区。失败要说得清，不能留一个空弹窗让人以为在转圈 */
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

// 弹窗开着的时候后端回推了新的转写（asr 完成/人工改过），重新装一次草稿；
// 关键：这个 watch 不反回去取数，所以不会和上面形成长辈套子循环。
watch(
  () => [store.current?.id, store.current?.asr_text, store.current?.note, store.current?.case_id] as const,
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

/* D7-3B 修复轮 F-2（链 b，与 Timeline 复位源扩识别身份同根）：整片缓冲随「识别身份」复位。
   旧断链＝无分段行整片改过（textDirty 真）→ 重新转写 → 该行有分段 → textarea 被 v-if 隐藏，
   但 text 仍持旧整片草稿、textDirty 恒真 → 保存走 asrText 路径（载荷 null 不触发后端条款 1 重生成）
   ⇒ **陈旧整片文本覆盖刚生成的转写**（静默写坏证据）。
   源=原始值字符串（watch 死循环红线合规）；触发面=分段结构本身（asr_dialogue_json）：
   重新转写完成或换行 ⇒ 缓冲装回新 asr_text。textDirty 是派生值不是状态——缓冲与行值同值后自动归假。
   correctionsPayload 一并清零防残留（时间轴会经自身身份 watch 重报基线，双保险互不矛盾）。
   与 loadDetail/上方回推 watch 的双写无害（幂等同值）。 */
watch(
  () => row.value?.asr_dialogue_json ?? '',
  () => {
    const asr = row.value?.asr_text ?? '';
    text.value = asr;
    originalText.value = asr;
    correctionsPayload.value = null;
  },
);

/* ---------- 左栏 ---------- */
// D7-1：媒体 URL 与播放失败提示随 audio 一并移交 CallTranscriptTimeline
// （URL 形态唯一出处仍是 rendererUtil/mediaUrl 的 recordingMediaUrl，只传 id）。

/** 时间轴顶栏案号：已归案且案件行在已加载读面内才给号，否则 null→组件显「—」（诚实降级，同 T-5 口径） */
const timelineCaseNumber = computed<string | null>(() => {
  const r = row.value;
  if (!r || r.case_id == null) return null;
  return pickerCurrentRow.value ? caseNumberCellLabel(pickerCurrentRow.value) : null;
});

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
const mismatchClass = computed(() => (bigGap.value || row.value?.truncated ? 'crd-warn' : ''));
const hashFields = computed(() => {
  const r = row.value;
  if (!r) return [];
  return [
    { label: '原始件 SHA-256（scrcpy 直写件，到期清理后哈希仍留档）', sha: r.raw_sha256, size: r.raw_size, path: r.raw_path },
    // 取证留痕位罙不得写死声道/覆盖范围承诺（评审 P1-3）：本机 HAL 的 VOICE_CALL
    // 实测只回吏对端，写「立体声 L=我方/R=对方」就是假描述。一律取实测字段。
    {
      label: `主档 SHA-256（${r.sample_rate ?? '?'}Hz ${r.channels === 2 ? '立体声' : '单声道'}·${store.coverageLabel(r).text}，长期保留）`,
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
const directionLabel = computed(() => {
  const d = row.value?.direction;
  return d === 'in' ? '来电' : d === 'out' ? '去电' : d === 'missed' ? '未接' : d || '未知';
});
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
  row.value?.asr_status === 'done' ? '' : '尚无转写结果。可点右上「转写」立即送云端识别（音频将上传至你自配的服务）。',
);
const canTranscribe = computed(() => {
  const r = row.value;
  return !!r && r.status !== 'capturing' && r.status !== 'captured' && r.asr_status !== 'running' && r.asr_status !== 'queued';
});
const discardHint = computed(() => {
  const days = store.state?.settings?.rawKeepDays ?? 7;
  return `「标记丢弃」只是软删：仅从待处理列表移出，文件仍保留 ${days} 天后才清理，可随时改回保存`;
});

/* 案件选择：⑩a §4 起为 CasePickerField（其内部经 cases store 薄转发；
   口径与行为——远程搜索/就地建案/清空/③b D-5「搜索失败≠建案失败」——逐条保留在组件内）。
   caseId 仍是本弹窗的归案草稿，随 save/discard 经 store.confirm 写回。 */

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
      close();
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
      close();
    } else ElMessage.error(res.error || '操作失败');
  } finally {
    busy.value = false;
  }
}

async function doTranscribe(): Promise<void> {
  const r = row.value;
  if (!r) return;
  busy.value = true;
  try {
    const res = await store.transcribe(r.id, { now: true });
    if (!res.ok) ElMessage.error(res.error || '转写失败');
    else ElMessage.success('已提交转写，完成后本弹窗会自动刷新');
    const after = store.current;
    if (after && after.asr_text) {
      text.value = after.asr_text;
      originalText.value = after.asr_text;
    }
  } finally {
    busy.value = false;
  }
}

/* 转写异步完成时，若用户还没手改，就把结果填进编辑区 */
watch(
  () => store.current?.asr_text,
  (v) => {
    if (v == null) return;
    if (!textDirty.value) {
      text.value = v;
      originalText.value = v;
    }
  },
);

function close(): void {
  emit('update:modelValue', false);
}
/** 点气泡跳到那句话：主档与气泡用同一个时间基准（切片位置） */
/**
 * 是否有分段结构（非空 segments）＝内联校对与导出共同的谓词（单一出处 parseDialogue）：
 *  - 真 → 时间轴逐句可编辑，**整片 textarea 隐藏**（用户拍板①：每行恒一个有效写路径）；
 *  - 假 → textarea 保留为唯一校对面（无分段老录音）；导出按钮禁用（无分句可导）。
 *  D7-3B 起判据从「DialogueTranscript 非空」收紧为「segments 非空」：
 *  合法 JSON 但零段的行没有可编辑的笔录行，textarea 不能跟着消失。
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

/** 正在出件的格式（null=空闲）。两按钮共享互斥：一颗在途时另一颗的点击同样被 doExport 前置挡掉
 *  （后端串行落盘，重复提交没有第二语义），但 loading 只挂在在途那颗上——不冒充进度。 */
const exportingFormat = ref<'txt' | 'srt' | null>(null);
const summaryRetrying = ref(false);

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

function onVisibleChange(v: boolean): void {
  // 关闭时 audio 随时间轴组件卸载自然停声（destroy-on-close），无需再手动 pause
  emit('update:modelValue', v);
}

/* ---------- 小工具 ---------- */
function fmtTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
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
.crd-dialog :deep(.el-dialog__body) {
  padding-top: 12px;
}
.crd-wrap {
  min-height: 240px;
}
.crd-alert {
  margin-bottom: 12px;
}
.crd-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--el-border-color-lighter);
  font-size: 13px;
}
.crd-strong {
  font-weight: 600;
  font-size: 15px;
}
.crd-sub {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
.crd-body {
  display: flex;
  gap: 20px;
  align-items: flex-start;
}
.crd-left {
  width: 42%;
  min-width: 340px;
}
.crd-right {
  flex: 1;
  min-width: 0;
}
.crd-left h4,
.crd-right h4 {
  margin: 14px 0 8px;
  font-size: 13px;
  color: var(--el-text-color-primary);
}
.crd-h4 {
  border-left: 3px solid var(--el-color-primary);
  padding-left: 6px;
}
.crd-desc {
  margin-top: 12px;
}
.crd-warn {
  color: var(--el-color-danger);
  font-weight: 600;
}
.crd-hash {
  margin-bottom: 10px;
  padding: 8px 10px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 4px;
}
.crd-hash-head {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  margin-bottom: 4px;
}
.crd-hash-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.crd-sha {
  font-family: Consolas, Menlo, monospace;
  font-size: 11px;
  word-break: break-all;
  color: var(--el-text-color-regular);
}
.crd-path {
  margin-top: 4px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.crd-actions {
  display: flex;
  gap: 8px;
  margin-top: 6px;
}
.crd-row-between {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.crd-row-between h4 {
  margin-top: 0;
}
.crd-asrmeta {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: 6px;
}
.crd-dirty {
  color: var(--el-color-warning);
  font-weight: 600;
}
.crd-err {
  color: var(--el-color-danger);
  word-break: break-all;
}
.crd-empty {
  padding: 30px 0;
}
/* 通话纪要卡片（视觉语言对照三栏原型中栏纪要卡：标题行+状态徽标+正文，D7 时间轴卡沿用同一族类名） */
.crd-summary {
  margin: 12px 0;
  padding: 10px 12px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
  background: var(--el-fill-color-blank);
}
.crd-summary .crd-row-between h4 {
  margin: 0;
}
.crd-summary-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.crd-summary-text {
  margin-top: 8px;
  font-size: 13px;
  line-height: 1.7;
  color: var(--el-text-color-primary);
  /* 纪要可能含换行（模型输出），像原型那样按段呈现而不是挤成一行 */
  white-space: pre-wrap;
  word-break: break-word;
}
.crd-summary-fail {
  margin-top: 8px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--el-color-danger);
  word-break: break-all;
}
.crd-summary-skipped {
  margin-top: 8px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--el-text-color-secondary);
}
.crd-foot {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
}
/* 时间轴主视图槽位（D7-1）：内部自管滚动与播放条，宿主只给高度 */
.crd-timeline {
  height: 62vh;
  min-height: 420px;
  margin-bottom: 10px;
}
.crd-edit {
  margin-bottom: 8px;
}
.crd-edit > summary {
  cursor: pointer;
  font-size: 12px;
  color: #909399;
  margin-bottom: 6px;
}

/* ---------- 采集分段诊断（D7-6③，折叠区） ---------- */
.crd-splice {
  margin-top: 10px;
  font-size: 12px;
}
.crd-splice > summary {
  cursor: pointer;
  font-size: 12px;
  color: var(--el-text-color-regular);
  margin-bottom: 6px;
}
.crd-splice-empty {
  padding: 6px 8px;
  border: 1px dashed var(--el-border-color);
  border-radius: 4px;
  font-size: 11.5px;
  line-height: 1.7;
  color: var(--el-text-color-secondary);
}
.crd-splice-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11px;
  table-layout: fixed;
}
.crd-splice-table th,
.crd-splice-table td {
  border: 1px solid var(--el-border-color-lighter);
  padding: 2px 4px;
  text-align: left;
  vertical-align: top;
  word-break: break-word;
}
.crd-splice-table th {
  background: var(--el-fill-color-light);
  font-weight: 600;
  color: var(--el-text-color-regular);
}
/* 段件文件名可长：本格省略、全路径在 title（诊断区是「哪一段」的索引，不是路径枚举） */
.crd-splice-file {
  max-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.crd-splice-note {
  margin-top: 6px;
  font-size: 11px;
  line-height: 1.7;
  color: var(--el-text-color-secondary);
}
</style>

<!--
  打印出件 · 宿主层（D7-2 评审 T2-1）。**非 scoped**，门控沿用 `body.print-timeline` 类——
  该类由 CallTranscriptTimeline 的 doPrint 施加、printDone 摘除（打印会话唯一标记，施加/摘除
  单点在 Timeline）；本组件只负责**自己子树**的打印几何，Timeline 不得隔空点名 crd-* 类
  （出处纪律：crd-* 归本文件所有，覆写也归本文件）。

  病根：屏显布局 `.crd-wrap > .crd-body(flex 行) > [.crd-left(42%) | .crd-right] >
  .crd-timeline(62vh 定高)`，visibility 技巧保留几何 ⇒ 出件被压进右栏 ~58% 宽、左列整页纯白、
  定高盒截断无限长正文、时间轴后续兄弟（纪要/校对/归案/备注）保留高度造成整页级空白。
-->
<style>
@media print {
  /* 双栏改单列全宽：flex 行布局解除 */
  body.print-timeline .crd-body {
    display: block !important;
  }
  /* 非时间轴兄弟全部不出件（对照模板 v-if 分支逐一枚举；:not(.crd-timeline) 兜底新增块） */
  body.print-timeline .crd-alert,
  body.print-timeline .crd-meta,
  body.print-timeline .crd-empty,
  body.print-timeline .crd-left,
  body.print-timeline .crd-foot,
  body.print-timeline .crd-right > :not(.crd-timeline),
  body.print-timeline .crd-wrap .el-loading-mask {
    display: none !important;
  }
  /* 定高视口盒释放：正文多长页面就多长，交给 Timeline 层的话轮分页规则 */
  body.print-timeline .crd-timeline {
    height: auto !important;
    min-height: 0 !important;
    margin-bottom: 0 !important;
  }
  body.print-timeline .crd-wrap {
    min-height: 0 !important;
  }
  /* 修复轮 2 F-1 ⑥：删空占位行不上纸（ttl-* 类名归 Timeline 子树，但打印出件面的 CSS
     统一归本宿主非 scoped 块——T2-1 出处纪律：出件整面的显隐规则单点；屏显形态归 scoped）。 */
  body.print-timeline .ttl-tomb {
    display: none !important;
  }
}
</style>
