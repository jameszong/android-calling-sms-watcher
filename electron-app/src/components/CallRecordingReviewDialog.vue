<!--
  通话录音 · 人工复核弹窗（契约 §5.3）

  职责：一条已封存的录音 → 试听 → 校订转写 → 决定保存/丢弃 → 归入案件。
  三条不可让渡的正确性约束（均来自 docs/通话录音实测记录-2026-09-11.md）：
   1. 只有 store.currentPlayable 为真才渲染 <audio controls>。未 finalize 的 WAV
      长度字段是占位值，播放器会"不报错也不发声"，绝不能让它出现在可播状态。
   2. captured_sec ≤ 话单时长是"静音期不出包"的正常结果，但差值过大或 truncated
      时必须红条警示——律师拿半截录音当证据是事故。
   3. 丢弃是软删（keep_decision=0），文件按 rawKeepDays 到期才清理，弹窗内必须写明。

  案件数据不借用 stores/cases：那个 store 持有「案件」页的 keyword/rows/current
  状态，在这里改它会污染别的页面，故本组件自带一份只读查询状态。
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
      </div>

      <div v-if="!row && !store.detailLoading" class="crd-empty">
        <el-empty description="没有可复核的记录" />
      </div>

      <div v-if="row" class="crd-body">
        <!-- 左栏：音频 + 证据固定信息 -->
        <section class="crd-left">
          <h4>试听</h4>
          <audio
            v-if="store.currentPlayable && audioUrl"
            ref="audioEl"
            :src="audioUrl"
            controls
            preload="none"
            class="crd-audio"
          />
          <div v-else class="crd-noplay">
            尚未封存，不可播放（当前状态：<code>{{ row.status }}</code
            >{{ row.status === 'capturing' ? '，采集进行中' : '' }}）。封存完成后此处才会出现播放器。
          </div>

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
          </div>
          <div v-if="rawExpiresText" class="crd-sub">{{ rawExpiresText }}</div>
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
          <!-- 对话视图：分左右声道、按发言时序，点气泡跳到那句话（无对话结构时会说清原因） -->
          <CallTranscriptDialogue
            class="crd-dialogue"
            :dialogue-json="row.asr_dialogue_json"
            :text="row.asr_text"
            :asr-status="row.asr_status"
            empty-text="转写完成后，这里会出现按左右声道分开的对话文本"
            @seek="onSeek"
          />

          <details class="crd-edit">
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
          <div class="crd-case">
            <el-select
              v-model="caseId"
              filterable
              clearable
              remote
              reserve-keyword
              placeholder="按案号搜索（如 (2026)沪01民初1234号）"
              :remote-method="searchCases"
              :loading="caseLoading"
              class="crd-case-select"
            >
              <el-option
                v-for="c in caseOptions"
                :key="c.id"
                :label="caseLabel(c)"
                :value="c.id"
              />
            </el-select>
            <el-button size="small" @click="createVisible = !createVisible">新建</el-button>
          </div>
          <div v-if="createVisible" class="crd-create">
            <el-input v-model="newCaseNumber" size="small" placeholder="输入完整案号后自动建案并归档" @keyup.enter="ensureCase" />
            <el-button size="small" type="primary" :loading="creating" @click="ensureCase">建案并选中</el-button>
          </div>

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
import { computed, ref, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { useCallRecordingsStore, toAudioUrl } from '../stores/callRecordings';
import { useDevicesStore } from '../stores/devices';
import CallTranscriptDialogue from './CallTranscriptDialogue.vue';
import { caseOptionFullLabel, type CaseOptionRow } from './caseOptionDisplay';
// T15c：skipped 兜底文案收编进 rendererUtil/format（与 CallRecordingsPage 曾是逐字同的两份）
import { ASR_SKIPPED_HINT } from '../rendererUtil/format';
import type { CallRecordingRow } from '../db/types';

/** 案件下拉行（③b 换源 case:listV2）：最小形状与标签/匹配口径唯一出处在 caseOptionDisplay，
 *  与录音页共用，不在此另写一份（旧 CaseOption.case_number/court_name 单列随 case:list 退役） */
type CaseOption = CaseOptionRow;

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
const audioEl = ref<HTMLAudioElement | null>(null);
const text = ref('');
const note = ref('');
const caseId = ref<number | null>(null);
const originalText = ref('');
const busy = ref(false);

const row = computed<CallRecordingRow | null>(() => store.current);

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
    audioEl.value?.pause?.();
    // 关闭即释放快照：否则 current 滞留上一条，重开同一行会拿到过期快照
    // 覆盖刚完成的转写。
    store.closeDetail();
    draftFor.value = null;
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

/* ---------- 左栏 ---------- */
const audioUrl = computed(() => (store.currentPlayable ? toAudioUrl(store.currentPath ?? row.value?.master_path) : ''));
const textDirty = computed(() => !!row.value && text.value !== (row.value.asr_text ?? ''));
const mismatch = computed(() => (row.value ? store.mismatchSec(row.value) : null));
/** 实收比话单少 3 秒以上视为需要人工留意的缺口 */
const bigGap = computed(() => mismatch.value != null && mismatch.value > 3);
const incomplete = computed(() => !!row.value && (row.value.truncated === 1 || bigGap.value));
const incompleteDetail = computed(() => {
  const r = row.value;
  if (!r) return '';
  const hints = store.integrityHints(r);
  const parts: string[] = [];
  if (bigGap.value) parts.push(`实收音频比话单少 ${(mismatch.value ?? 0).toFixed(0)} 秒`);
  parts.push(...hints);
  parts.push('（静音期不出包属正常，少量差值不代表丢内容）');
  return parts.join('；');
});
const completenessText = computed(() => {
  const r = row.value;
  if (!r) return '—';
  const m = mismatch.value;
  if (m == null) return '话单时长或实收时长未知，无法比对';
  return `差 ${m.toFixed(1)} 秒${m > 3 ? '（偏大）' : '（正常范围）'}`;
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

/* ---------- 案件选择 ---------- */
const caseOptions = ref<CaseOption[]>([]);
const caseLoading = ref(false);
const createVisible = ref(false);
const newCaseNumber = ref('');
const creating = ref(false);

function api(): any {
  return (window as any).electronAPI;
}

function caseLabel(c: CaseOption): string {
  // ③b：标签口径转发唯一出口（主案号/「诉前」/court→current_court_name），本组件不再自拼
  return caseOptionFullLabel(c);
}

const selectedCase = computed<CaseOption | undefined>(() =>
  caseOptions.value.find((c) => c.id === caseId.value),
);

async function searchCases(kw: string): Promise<void> {
  caseLoading.value = true;
  try {
    // ③b：换源 case:listV2（旧 case:list 随本卡摘除）。api() 是 any 桥，
    // DomainError 显式判错（按失败处理清空，与录音页同口径），不再裸取 res.rows。
    const res = await api().caseListV2({ keyword: kw || undefined, limit: 30 });
    const list: CaseOption[] = res && !('error' in res) ? (res.rows ?? []) : [];
    // 已归入的案件即使不在搜索结果里也要留在选项中，否则下拉会显示空 ID
    const cur = caseId.value;
    if (cur != null && !list.some((c) => c.id === cur) && selectedCase.value) {
      list.unshift(selectedCase.value);
    }
    caseOptions.value = list;
  } finally {
    caseLoading.value = false;
  }
}

async function ensureCase(): Promise<void> {
  const num = newCaseNumber.value.trim();
  if (!num) {
    ElMessage.warning('请输入完整案号');
    return;
  }
  creating.value = true;
  try {
    const created = await api().caseEnsureByNumber(num);
    if (!created?.id) throw new Error(created?.error || '建案失败');
    // ③b：caseEnsureByNumber 仍回旧 CaseRow 形状，不合成 V2 行——新案必命中
    // 「按案号搜索」，用远程刷新把它带进选项。搜索失败只让下拉暂缺行（案件已建成，
    // 保存仍按 id 生效），不得误报「建案失败」，caseId 赋值必须照跑（③b 收口 D-5）。
    if (!caseOptions.value.some((c) => c.id === created.id)) {
      try {
        await searchCases(num);
      } catch { /* 下拉暂缺行：不影响建案结果 */ }
    }
    caseId.value = created.id;
    newCaseNumber.value = '';
    createVisible.value = false;
    ElMessage.success(`已建案：${created.case_number}`);
  } catch (e: any) {
    ElMessage.error(`建案失败：${e?.message || e}`);
  } finally {
    creating.value = false;
  }
}

/* ---------- 决策 ---------- */
function finalNote(): string | undefined {
  const user = note.value.trim();
  // 后端逻辑：note 缺省时若检测到文本变化会自动写「人工校订转写」。
  // 用户自己写了备注时，把校订标记并进去，避免这个证据信号被静默覆盖。
  if (!user) return undefined;
  return textDirty.value ? `${user}｜人工校订转写` : user;
}

async function save(): Promise<void> {
  const r = row.value;
  if (!r) return;
  busy.value = true;
  try {
    const res = await store.confirm(r.id, {
      keep: true,
      caseId: caseId.value,
      // 未动手改过就不上传（null=未提供）：避免用过期快照静默销毁刚跑完的转写
      asrText: textDirty.value ? text.value : null,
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
function onSeek(sec: number): void {
  const el = audioEl.value as HTMLAudioElement | null;
  if (!el) {
    ElMessage.info("本条没有可播的主档（未封存或已丢弃），无法定位试听");
    return;
  }
  try {
    el.currentTime = Math.max(0, sec);
    void el.play?.();
  } catch {
    /* 播放器还没就绪：忽略，用户再点一次即可 */
  }
}

function onVisibleChange(v: boolean): void {
  if (!v) audioEl.value?.pause?.();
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

void searchCases('');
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
.crd-audio {
  width: 100%;
  height: 36px;
}
.crd-noplay {
  padding: 12px;
  border: 1px dashed var(--el-border-color);
  border-radius: 4px;
  background: var(--el-fill-color-lighter);
  font-size: 12px;
  line-height: 1.7;
  color: var(--el-text-color-regular);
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
.crd-case {
  display: flex;
  gap: 8px;
  align-items: center;
}
.crd-case-select {
  flex: 1;
}
.crd-create {
  display: flex;
  gap: 8px;
  margin-top: 8px;
}
.crd-empty {
  padding: 30px 0;
}
.crd-foot {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
}
.crd-dialogue {
  margin-bottom: 10px;
  max-height: 46vh;
  overflow-y: auto;
  padding: 10px;
  background: #fcfcfd;
  border: 1px solid #ebeef5;
  border-radius: 6px;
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
</style>
