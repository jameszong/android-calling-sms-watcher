<template>
  <el-dialog
    :model-value="modelValue"
    title="设备录音校准向导"
    width="760px"
    :close-on-click-modal="false"
    :close-on-press-escape="!busy"
    append-to-body
    @update:model-value="onVisibleChange"
  >
    <div v-if="device" class="cwd">
      <div class="cwd-device">
        <span class="cwd-device-label">{{ device.label }}</span>
        <span v-if="device.model" class="cwd-device-model">{{ device.model }}</span>
        <code class="cwd-canonical">{{ device.canonicalId }}</code>
      </div>

      <el-steps :active="stage" simple finish-status="success" class="cwd-steps">
        <el-step v-for="s in STAGES" :key="s.key" :title="s.title" />
      </el-steps>

      <!-- ==================== 阶段 0：前置清单 ==================== -->
      <template v-if="stage === 0">
        <el-alert
          type="info"
          show-icon
          :closable="false"
          class="cwd-alert"
          title="校准会按采集源逐段试录，以下任何一项没关都可能在探针里留下假阴性——先逐条确认再开始。"
        />
        <el-checkbox
          v-for="item in CHECKLIST"
          :key="item.key"
          v-model="checks[item.key]"
          class="cwd-check"
        >
          {{ item.label }}
        </el-checkbox>
        <div v-if="deviceBusyGuard" class="cwd-danger cwd-guard-line">{{ deviceBusyGuard }}</div>
        <div v-if="deviceOffline" class="cwd-danger cwd-guard-line">设备离线（无可达 serial），探针无法进行——请先接入设备。</div>
        <div class="cwd-foot">
          <el-button
            type="primary"
            :disabled="!allChecked || !!deviceBusyGuard || deviceOffline || busy"
            @click="startCalibration"
          >
            {{ allChecked && !deviceBusyGuard && !deviceOffline ? '确认清单，开始探针' : '请先完成上方条件' }}
          </el-button>
        </div>
      </template>

      <!-- ==================== 阶段 1：静态探针（P3 已接入，无通话） ==================== -->
      <template v-else-if="stage === 1">
        <el-alert
          type="success"
          show-icon
          :closable="false"
          class="cwd-alert"
          title="静态探针（自动，无需通话）"
          description="静默检测 scrcpy 版本、设备型号与 Android 版本门槛、HAL 通路存在性（dumpsys media.audio_policy）。每项独立超时，未取到只标该项，不阻断后续。"
        />
        <div v-if="probing" class="cwd-hint cwd-probing">正在探测…</div>
        <el-table :data="staticRows" size="small" class="cwd-table">
          <el-table-column prop="label" label="检测项" min-width="180" />
          <el-table-column label="结果" min-width="220">
            <template #default="{ row }">
              <span v-if="row.value">{{ row.value }}</span>
              <span v-else class="cwd-tbd">—（未取到）</span>
            </template>
          </el-table-column>
        </el-table>
      </template>

      <!-- ==================== 阶段 2：干跑探针（P3 已接入，无通话，逐源串行） ==================== -->
      <template v-else-if="stage === 2">
        <el-alert
          type="success"
          show-icon
          :closable="false"
          class="cwd-alert"
          title="干跑探针（无通话，约 30 秒）"
          description="逐源试采：mic 8 秒（请对手机连续说话，采我方声纹作声道归属基准）、voice-call / voice-call-downlink 各 5 秒（无通话时预期零字节，只验证通路能打开）。逐源串行、间隔 ≥3 秒（并发采集红线）。"
        />
        <div v-if="probing && bigHint" class="cwd-hint cwd-big">{{ bigHint }}</div>
        <el-table :data="dryrunRows" size="small" class="cwd-table" row-class-name="dryrun-row">
          <el-table-column label="采集源" min-width="200">
            <template #default="{ row }">
              <span :class="{ 'cwd-probing': row.probing }">{{ row.label }}<el-tag v-if="row.probing" size="small" type="warning" class="cwd-probing-tag">探测中</el-tag></span>
            </template>
          </el-table-column>
          <el-table-column prop="plan" label="计划" min-width="220" />
          <el-table-column label="open 状态" min-width="200">
            <template #default="{ row }">
              <span :class="row.open.startsWith('打不开') ? 'cwd-danger' : ''">{{ row.open }}</span>
            </template>
          </el-table-column>
          <el-table-column label="警告" min-width="180">
            <template #default="{ row }">
              <el-tag v-if="row.conflict" size="small" type="danger" effect="plain">并发污染</el-tag>
              <el-tag v-if="row.warning" size="small" type="warning" effect="plain" class="cwd-warn-tag">{{ row.warning?.slice(0, 20) }}…</el-tag>
              <span v-if="!row.conflict && !row.warning" class="cwd-ok">—</span>
            </template>
          </el-table-column>
        </el-table>
        <!-- 卡③（2026-10-19 取证）：干跑警告详情 -->
        <el-alert
          v-for="row in dryrunRows.filter((r) => r.warning)"
          :key="row.source"
          type="warning"
          :closable="false"
          show-icon
          class="cwd-warn-alert"
          :title="`干跑异常：${row.label}`"
          :description="row.warning"
        />
        <div class="cwd-foot">
          <el-button @click="enterStage(1)" :disabled="probing">重跑静态+干跑</el-button>
          <el-button size="small" :disabled="probing" @click="enterStage(4)">跳过真通话，直接打分</el-button>
        </div>
      </template>

      <!-- ==================== 阶段 3：真通话探针（P3 已接入，用户拨 IVR） ==================== -->
      <template v-else-if="stage === 3">
        <el-alert
          type="warning"
          show-icon
          :closable="false"
          class="cwd-alert"
          title="真通话探针（全程 2–3 分钟）"
          description="请先用该手机拨通 10086 / 12368 等 IVR 号码并保持通话，再点「开始真通话探针」——按采集源串行试录，每源 20 秒、间隔 ≥3 秒，全程不时说几句话。意外挂断时已完成源保留、未完成源标未跑。"
        />
        <div v-if="probing && bigHint" class="cwd-hint cwd-big">{{ bigHint }}</div>
        <el-table :data="callRows" size="small" class="cwd-table">
          <el-table-column label="采集源" min-width="220">
            <template #default="{ row }">
              <span :class="{ 'cwd-probing': row.probing }">{{ row.label }}<el-tag v-if="row.probing" size="small" type="warning" class="cwd-probing-tag">探测中</el-tag></span>
            </template>
          </el-table-column>
          <el-table-column prop="hint" label="通话中的动作" min-width="220" />
          <el-table-column label="结果" min-width="200">
            <template #default="{ row }">
              <span :class="row.outcome.startsWith('打不开') ? 'cwd-danger' : ''">{{ row.outcome }}</span>
            </template>
          </el-table-column>
          <el-table-column label="并发" width="80" align="center">
            <template #default="{ row }">
              <el-tag v-if="row.conflict" size="small" type="danger" effect="plain">污染</el-tag>
              <span v-else class="cwd-ok">—</span>
            </template>
          </el-table-column>
        </el-table>
        <div class="cwd-foot">
          <el-button @click="enterStage(2)" :disabled="probing">返回干跑</el-button>
          <el-button :disabled="probing || deviceOffline" :loading="probing" @click="startCallProbe">开始真通话探针</el-button>
          <el-button type="primary" :disabled="probing" @click="enterStage(4)">进入打分</el-button>
        </div>
      </template>

      <!-- ==================== 阶段 4：打分推荐（P3 已接入，实测证据评分） ==================== -->
      <template v-else-if="stage === 4">
        <el-alert
          :type="recommendation && recommendation.score > 0 ? 'success' : 'warning'"
          show-icon
          :closable="false"
          class="cwd-alert"
          :title="recommendation && recommendation.score > 0 ? '打分推荐（基于真通话实测）' : '打分推荐（证据不足，未产生实测推荐）'"
          description="按实测打分矩阵（separable/duplicated/peer-only/silent/open-failed…）对各源评分。coverage/verdict 逐文件实测，本档案只决定下一起采集的源与 MIC 伴生。"
        />
        <el-table v-if="scoreRows.length" :data="scoreRows" size="small" class="cwd-table">
          <el-table-column label="采集源" min-width="180">
            <template #default="{ row }">{{ row.label }}</template>
          </el-table-column>
          <el-table-column prop="verdict" label="verdict" width="120" />
          <el-table-column prop="coverage" label="coverage" width="120" />
          <el-table-column prop="voicedSec" label="有声秒" width="90" />
          <el-table-column prop="score" label="得分" width="80" />
        </el-table>
        <div v-else class="cwd-note">本阶段无真通话评分证据（未跑真通话探针）——下表为无实测时的预填，不出假评分。</div>
        <div class="cwd-reco">
          <span class="cwd-reco-title">{{ recommendation && recommendation.score > 0 ? '实测推荐（可改选）' : '当前预填（非实测推荐）' }}</span>
          <div class="cwd-reco-body">
            采集源：<b>{{ audioSourceLabel(recommendation ? recommendation.recommended : selection.source) }}</b>
            <el-divider direction="vertical" />
            MIC 兜底：<b>{{ (recommendation ? recommendation.micFallback : effectiveMic) ? '开' : '关' }}</b>
            <span v-if="!recommendation || recommendation.score <= 0" class="cwd-tip">来源：{{ basisLabel }}</span>
          </div>
          <div v-if="recommendation && recommendation.allSilent" class="cwd-danger cwd-reco-all">
            全部源均采不到内容：建议核对阶段 0 清单（尤其 WiFi calling）后重校准，或确认 scrcpy ≥3.3；如实告知——此机型经该通路可能不支持通话录音。
          </div>
          <div class="cwd-note">{{ recommendation ? recommendation.reason : saveNote }}</div>
        </div>
        <div class="cwd-foot">
          <el-button @click="enterStage(3)">返回上一步</el-button>
          <el-button type="primary" @click="enterStage(5)">采用并去确认保存</el-button>
        </div>
      </template>

      <!-- ==================== 阶段 5：确认保存 ==================== -->
      <template v-else>
        <el-alert
          type="info"
          show-icon
          :closable="false"
          class="cwd-alert"
          title="即将为该设备落库的采集配置"
          :description="saveNote"
        />
        <el-form label-width="120px" label-position="left">
          <el-form-item label="设备">
            {{ device.label }}
            <span v-if="device.model" class="cwd-tip">{{ device.model }}</span>
            <code class="cwd-canonical">{{ device.canonicalId }}</code>
          </el-form-item>
          <el-form-item label="采集源">
            <el-select v-model="selection.source" style="width: 300px">
              <el-option v-for="s in AUDIO_SOURCES" :key="s" :label="audioSourceLabel(s)" :value="s" />
            </el-select>
          </el-form-item>
          <el-form-item label="MIC 兜底">
            <el-switch v-model="selection.micFallback" :disabled="micGuarded" />
            <span v-if="micGuarded" class="cwd-tip">{{ micDisabledReason(selection.source) }}</span>
          </el-form-item>
        </el-form>
        <div class="cwd-note">
          保存 = 该设备下一起通话按此配置采集（覆盖全局设置，仅对本设备生效）；可随时回到本页「重新校准」或改手动配置。
        </div>
        <div class="cwd-foot">
          <el-button @click="enterStage(4)">返回上一步</el-button>
          <el-button type="primary" :loading="busy" @click="save">保存配置</el-button>
        </div>
      </template>
    </div>

    <template #footer>
      <div class="cwd-dlg-foot">
        <el-button v-if="stage !== 0" text :disabled="busy" @click="enterStage(0)">回到第 1 步</el-button>
        <el-button :disabled="busy" @click="close">关闭</el-button>
      </div>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue';
import { ElMessage } from 'element-plus';
import { useCallRecordingsStore } from '../stores/callRecordings';
import {
  AUDIO_SOURCES,
  matchBuiltinProfile,
  resolveCaptureConfig,
  scoreAndRecommend,
  type AudioSource,
  type DeviceRecordingProfile,
  type Recommendation,
} from '../callAudio/deviceProfile';
import type { CallProbeResult, DryRunProbeResult, StaticProbeResult } from '../callAudio/deviceProbe';
import {
  CALIBRATION_CHECKLIST,
  CALIBRATION_STAGES,
  CALL_SOURCES,
  DRYRUN_SOURCES,
  CALIBRATION_BUSY_GUARD,
  audioSourceLabel,
  buildStaticProbeRows,
  buildManualProfile,
  calibratedSaveNote,
  callProbeOutcomeLabel,
  dryRunOpenLabel,
  globalConfigFromSettings,
  micDisabledReason,
  prefillBasisLabel,
  wizardPlaceholderNote,
  type CalibrationTarget,
} from '../callAudio/deviceProfileDisplay';

/**
 * 设备录音校准向导（D10-2 / P2 → P3 接线）。
 *
 * **P3 现状**：阶段 1–3 已接真探针（静态 / 干跑 / 真通话），全部复用 `callAudio:testCapture`
 *  的同一测量入口（自检口径＝封存口径同源）；阶段 4 打分直接用共享纯函数 scoreAndRecommend
 *  （零 IPC，dialogue.ts 先例）；阶段 5 保存走 finishCalibration（后端会话收口 + 归一闸落库）。
 * 诚实态（延续 P2）：探针没跑/未取到一律显示占位，**绝不用假值填满表格**。
 *  - 若用户跳过真通话（无 callProbes），保存仍可用，但证据面如实为空（confidence 据是否改选判定）。
 * arm 暂停：进入阶段 1 前 pauseArm，保存成功/关闭/卸载一律 resumeArm（配对，内存态、重启即消）。
 * 预填优先级（无证据时）：本设备现有档案 > 内置先验命中 > 全局配置生效值（同一 resolveCaptureConfig）。
 */
const props = defineProps<{
  modelValue: boolean;
  device: CalibrationTarget | null;
}>();
const emit = defineEmits<{
  'update:modelValue': [boolean];
  /** 保存成功（回显=归一后落库形；调用方刷新展示） */
  saved: [DeviceRecordingProfile];
}>();

const store = useCallRecordingsStore();

const STAGES = CALIBRATION_STAGES;
const CHECKLIST = CALIBRATION_CHECKLIST;

const stage = ref(0);
const busy = ref(false);
/** 探针在途（阶段 1/2/3 的异步链未结束）——关闭/回退都要能中断显示 */
const probing = ref(false);
/** 大字提示（干跑 mic / 真通话持续说话引导） */
const bigHint = ref('');
/** 本会话是否已成功 pauseArm（决定 close 时要不要 resumeArm，避免给未暂停的设备乱解） */
const pausedHere = ref(false);

/** 前置清单勾选（每次打开重置——勾过的项不得冒充本次确认过） */
const checks = reactive<Record<string, boolean>>({});
const allChecked = computed(() => CHECKLIST.every((c) => checks[c.key] === true));

/* ---------- 探针结果（组件持有，喂 scoreAndRecommend 直算；键 = AudioSource） ---------- */
const staticProbe = ref<StaticProbeResult | null>(null);
const dryRunBySource = reactive<Record<string, DryRunProbeResult | null>>({});
const callBySource = reactive<Record<string, CallProbeResult | null>>({});
const recommendation = ref<Recommendation | null>(null);

/** 选定/改选的配置草稿（阶段 4 预填自推荐、阶段 5 可改后保存） */
const selection = reactive<{ source: string; micFallback: boolean }>({ source: 'voice-call', micFallback: false });

/** 预填来源人话（无实测推荐时阶段 4/5 展示「推荐来自哪」） */
const basisLabel = ref('');

/** 主路=mic 时 MIC 兜底被决策层强制关（resolveCaptureConfig 折叠守卫的 UI 镜像；后端同款） */
const micGuarded = computed(() => selection.source === 'mic');
const effectiveMic = computed(() => !micGuarded.value && selection.micFallback);

/** 目标设备正在采集时不发起校准（arm 暂停只挡后续起录、不打断在途——故采集未结束先挡住） */
const deviceBusyGuard = computed<string | null>(() => {
  const d = props.device;
  if (!d || !d.serial) return null;
  return store.activeList.some((a) => a.serial === d.serial) ? CALIBRATION_BUSY_GUARD : null;
});

/** 设备离线（无 serial）不能跑探针 */
const deviceOffline = computed(() => !props.device?.serial);

const hasAnyProbe = computed(() =>
  !!staticProbe.value || Object.keys(dryRunBySource).length > 0 || Object.keys(callBySource).length > 0,
);

/** 阶段 5 note：跑过探针用 calibratedSaveNote（含推荐依据），没跑保留 P2 占位句（诚实态） */
const saveNote = computed(() =>
  hasAnyProbe.value ? calibratedSaveNote(recommendation.value?.reason ?? '') : wizardPlaceholderNote(basisLabel.value),
);

/* ---------- 表数据（只依赖探针结果 + display 常量，打开期间设备切换不会串表） ---------- */

const staticRows = computed(() => buildStaticProbeRows(staticProbe.value));

/** 当前正在探测的源（UI 进度指示用） */
const currentProbingSource = ref<AudioSource | null>(null);

const dryrunRows = computed(() =>
  DRYRUN_SOURCES.map((s) => {
    const res = dryRunBySource[s] ?? null;
    const row: { source: AudioSource; label: string; plan: string; open: string; warning?: string; conflict?: boolean; probing?: boolean } = {
      source: s,
      label: audioSourceLabel(s),
      plan: s === 'mic' ? '8s，请对手机连续说话（采我方声纹基准）' : '5s，无通话时预期零字节（只验证 open）',
      open: dryRunOpenLabel(res),
    };
    // 卡③（2026-10-19 取证）：干跑「应无声」校验警告
    if (res?.dryRunUnexpectedVoice) row.warning = res.dryRunUnexpectedVoice;
    // 卡②（2026-10-19 取证）：并发污染旗标
    if (res?.conflictSuspected) row.conflict = true;
    // 子步骤进度指示
    if (probing.value && currentProbingSource.value === s) row.probing = true;
    return row;
  }),
);

const callRows = computed(() =>
  CALL_SOURCES.map((s) => {
    const res = callBySource[s] ?? null;
    const row: { source: AudioSource; label: string; hint: string; outcome: string; conflict?: boolean; probing?: boolean } = {
      source: s,
      label: audioSourceLabel(s),
      hint:
        s === 'voice-call-uplink'
          ? '本段请持续说话（采我方上行）'
          : s === 'voice-performance'
            ? '保持 IVR 语音播放（该源可跳过）'
            : '保持通话，不时说几句话',
      outcome: callProbeOutcomeLabel(res),
    };
    // 卡②（2026-10-19 取证）：并发污染旗标
    if (res?.conflictSuspected) row.conflict = true;
    // 子步骤进度指示
    if (probing.value && currentProbingSource.value === s) row.probing = true;
    return row;
  }),
);

const scoreRows = computed(() => {
  if (!recommendation.value) return [];
  return recommendation.value.perSource.map((p) => ({
    label: audioSourceLabel(p.source),
    verdict: p.verdict,
    coverage: p.coverage,
    voicedSec: p.voicedSec.toFixed(1),
    score: p.score,
  }));
});

/* ---------- 探针编排（异步，逐源串行；后端已含 ≥3s 间隔） ---------- */

async function runStaticPhase(): Promise<void> {
  const d = props.device;
  if (!d?.serial) return;
  probing.value = true;
  bigHint.value = '';
  try {
    const res = await store.runStaticProbe(d.canonicalId, d.serial);
    staticProbe.value = res.result;
    if (!res.ok) ElMessage.warning(res.error || '静态探针未取全（各失败项显「未取到」，不阻断）');
  } finally {
    probing.value = false;
  }
}

async function runDryRunPhase(): Promise<void> {
  const d = props.device;
  if (!d?.serial) return;
  probing.value = true;
  try {
    for (const s of DRYRUN_SOURCES) {
      currentProbingSource.value = s;
      bigHint.value = s === 'mic' ? '请对着手机连续说话（采我方声纹作声道归属基准）…' : `正在干跑 ${audioSourceLabel(s)}（无通话时零字节属正常）…`;
      const res = await store.runDryRunProbe(d.canonicalId, d.serial, s);
      dryRunBySource[s] = res.result;
      if (!res.ok) dryRunBySource[s] = null;
      // 卡③（2026-10-19 取证）：干跑「应无声」校验——警告用户
      if (res.result?.dryRunUnexpectedVoice) {
        ElMessage.warning({ message: res.result.dryRunUnexpectedVoice, duration: 8000 });
      }
    }
  } finally {
    bigHint.value = '';
    probing.value = false;
    currentProbingSource.value = null;
  }
}

async function runCallPhase(): Promise<void> {
  const d = props.device;
  if (!d?.serial) return;
  probing.value = true;
  try {
    for (const s of CALL_SOURCES) {
      currentProbingSource.value = s;
      bigHint.value = `真通话探针：${audioSourceLabel(s)}（20 秒）——保持通话、不时说话`;
      const res = await store.runCallProbe(d.canonicalId, d.serial, s);
      callBySource[s] = res.result;
      if (!res.ok) callBySource[s] = null;
    }
  } finally {
    bigHint.value = '';
    probing.value = false;
    currentProbingSource.value = null;
  }
}

/** 打分推荐（客户端直算共享纯函数；与后端 finishCalibration 同一 scoreAndRecommend，判定零分叉） */
function computeRecommendation(): void {
  const dry = DRYRUN_SOURCES.map((s) => dryRunBySource[s]).filter((x): x is DryRunProbeResult => !!x);
  const calls = CALL_SOURCES.map((s) => callBySource[s]).filter((x): x is CallProbeResult => !!x);
  const rec = scoreAndRecommend(staticProbe.value, dry, calls);
  recommendation.value = rec;
  // 预填 = 推荐（无 callProbes 时 recommended 落默认 voice-call、score 0，如实反映证据不足）
  selection.source = rec.recommended;
  selection.micFallback = rec.micFallback;
}

/* ---------- 阶段导航 ---------- */

/** 自动阶段链：静态(1)→干跑(2) 无人工动作连跑，跑完停在真通话(3)等用户拨号 */
async function runAutoPhases(): Promise<void> {
  stage.value = 1;
  await runStaticPhase();
  stage.value = 2;
  await runDryRunPhase();
  stage.value = 3;
}

/** 导航入口：回阶段 1 = 重跑自动链；进阶段 4 = 客户端直算打分 */
function enterStage(n: number): void {
  if (n === 1) {
    void runAutoPhases();
    return;
  }
  stage.value = n;
  if (n === 4) computeRecommendation();
}

/** 阶段 0 → 1：先暂停该设备自动 arm（内存态），再进静态→干跑自动链 */
async function startCalibration(): Promise<void> {
  const d = props.device;
  if (!d?.serial) {
    ElMessage.error('设备离线，无法探针（请接入设备后重试）');
    return;
  }
  busy.value = true;
  try {
    const r = await store.pauseArm(d.serial);
    if (r.ok) pausedHere.value = true;
    else ElMessage.warning(`暂停自动录音失败（仍可继续，但校准与录音可能互踩）：${r.error ?? ''}`);
  } finally {
    busy.value = false;
  }
  void runAutoPhases();
}

/** 阶段 3 手动触发真通话链（用户在手机上拨好 IVR 并保持通话后点） */
async function startCallProbe(): Promise<void> {
  await runCallPhase();
}

/* ---------- 打开时重置 + 预填 ---------- */

function resetSession(): void {
  staticProbe.value = null;
  for (const k of Object.keys(dryRunBySource)) delete dryRunBySource[k];
  for (const k of Object.keys(callBySource)) delete callBySource[k];
  recommendation.value = null;
  probing.value = false;
  bigHint.value = '';
}

function prefill(): void {
  const d = props.device;
  if (!d) return;
  const settings = store.state?.settings;
  const globalCfg = settings
    ? globalConfigFromSettings({ source: settings.source, uplinkMode: settings.uplinkMode })
    : { audioSource: 'voice-call' as AudioSource, micFallback: false };
  const profile = store.deviceProfileMap[d.canonicalId] ?? null;
  const builtin = matchBuiltinProfile(d.model ?? d.label);
  if (profile) {
    selection.source = profile.audioSource;
    selection.micFallback = profile.micFallback;
    basisLabel.value = prefillBasisLabel({ hasProfile: true, builtinHint: false, provenance: 'profile' });
  } else if (builtin) {
    selection.source = builtin.audioSource;
    selection.micFallback = builtin.micFallback;
    basisLabel.value = prefillBasisLabel({ hasProfile: false, builtinHint: true, provenance: resolveCaptureConfig(globalCfg, null).provenance });
  } else {
    const resolved = resolveCaptureConfig(globalCfg, null);
    selection.source = resolved.source;
    selection.micFallback = resolved.micFallback;
    basisLabel.value = prefillBasisLabel({ hasProfile: false, builtinHint: false, provenance: resolved.provenance });
  }
}

/**
 * 源用原始值（CLAUDE.md 硬规：watch 源不得返回新建对象——本弹窗历史上栽过自触发死循环）。
 * 开弹窗即重置全部内部态（含探针会话，杜绝上次结果串到本次）。
 */
watch(
  () => props.modelValue,
  (open) => {
    if (open) {
      resetSession();
      stage.value = 0;
      for (const c of CHECKLIST) checks[c.key] = false;
      prefill();
    } else {
      probing.value = false;
    }
  },
);

/* ---------- 落库（阶段 5；跑过探针→finishCalibration 校准档案，没跑→退回 manual 建档） ---------- */

async function finishArm(): Promise<void> {
  const d = props.device;
  if (pausedHere.value && d?.serial) {
    await store.resumeArm(d.serial);
    pausedHere.value = false;
  }
}

async function save(): Promise<void> {
  const d = props.device;
  if (!d) return;
  busy.value = true;
  try {
    const chosen = { audioSource: selection.source as AudioSource, micFallback: effectiveMic.value };
    let res: { ok: boolean; error?: string; profile: DeviceRecordingProfile | null };
    if (hasAnyProbe.value) {
      // 真探针路径：后端会话收口（含证据），confidence 据 chosen 是否偏离推荐自动落 calibrated/manual
      res = await store.finishCalibration(d.canonicalId, chosen);
    } else {
      // 未跑任何探针（纯手动）：退回 P2 的 manual 建档，杜绝「无证据却记已校准」
      const draft = buildManualProfile({
        canonicalId: d.canonicalId,
        deviceModel: d.model,
        audioSource: chosen.audioSource,
        micFallback: chosen.micFallback,
      });
      const r = await store.setDeviceProfile(draft);
      res = { ok: r.ok, error: r.error, profile: r.profile ?? null };
    }
    if (res.ok) {
      // 回显=归一后落库形（可能与入参不同形），后续以它为准
      ElMessage.success(`已为「${d.label}」保存录音配置`);
      emit('saved', res.profile ?? { ...chosen, version: 1, canonicalId: d.canonicalId, confidence: 'manual' } as DeviceRecordingProfile);
      await finishArm();
      close();
    } else {
      // 失败不关窗、不乐观回显：错误信封原样上浮，展示由写后回读决定
      ElMessage.error(res.error || '档案未能落库');
    }
  } finally {
    busy.value = false;
  }
}

async function close(): Promise<void> {
  await finishArm();
  const d = props.device;
  if (d && hasAnyProbe.value) void store.cancelCalibration(d.canonicalId);
  emit('update:modelValue', false);
}

async function onVisibleChange(v: boolean): Promise<void> {
  if (!v && busy.value) return; // 落库在途不允许遮罩关闭（:close-on-click-modal 已挡，双保险）
  if (!v) {
    await close();
    return;
  }
  emit('update:modelValue', v);
}

// 卸载兜底：只要本会话暂停过，离开即解除（探针 Promise 无法强杀，但 arm 不得泄漏）
onBeforeUnmount(() => {
  const d = props.device;
  if (pausedHere.value && d?.serial) void store.resumeArm(d.serial);
});
</script>

<style scoped>
.cwd {
  display: block;
}
.cwd-device {
  display: flex;
  align-items: baseline;
  gap: 10px;
  margin-bottom: 10px;
}
.cwd-device-label {
  font-weight: 600;
  font-size: 14px;
}
.cwd-device-model {
  color: #606266;
  font-size: 12px;
}
.cwd-canonical {
  color: #909399;
  font-size: 11px;
  background: #f5f7fa;
  padding: 1px 6px;
  border-radius: 3px;
}
.cwd-steps {
  margin-bottom: 14px;
}
.cwd-alert {
  margin-bottom: 12px;
}
.cwd-check {
  display: flex;
  height: 30px;
}
.cwd-table {
  margin-top: 4px;
}
.cwd-progress {
  margin-top: 12px;
}
.cwd-tip {
  margin-left: 8px;
  color: #909399;
  font-size: 12px;
}
.cwd-tbd {
  color: #c0c4cc;
  font-size: 12px;
}
.cwd-note {
  color: #909399;
  font-size: 12px;
  line-height: 1.6;
  margin-top: 6px;
}
.cwd-reco {
  margin-top: 12px;
  padding: 10px 12px;
  border: 1px solid #e4e7ed;
  border-radius: 4px;
}
.cwd-reco-title {
  font-size: 12px;
  color: #909399;
}
.cwd-reco-body {
  margin-top: 4px;
  font-size: 13px;
}
.cwd-foot {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 14px;
}
.cwd-danger {
  color: #f56c6c;
  font-size: 12px;
}
.cwd-guard-line {
  margin-top: 10px;
}
.cwd-hint {
  margin: 8px 0 4px;
  font-size: 13px;
  color: #606266;
}
.cwd-probing {
  color: #e6a23c;
  font-weight: 600;
}
.cwd-probing-tag {
  margin-left: 6px;
  animation: cwd-pulse 1.5s ease-in-out infinite;
}
@keyframes cwd-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.5; }
}
.cwd-warn-tag {
  margin-left: 4px;
}
.cwd-warn-alert {
  margin-top: 8px;
}
.cwd-ok {
  color: #67c23a;
  font-size: 12px;
}
/* 探针大字引导（干跑 mic「请说话」/ 真通话逐源）——需要比正文更显眼 */
.cwd-big {
  font-size: 16px;
  font-weight: 600;
  color: #303133;
  text-align: center;
  padding: 10px;
  background: #fdf6ec;
  border-radius: 4px;
}
.cwd-reco-all {
  margin-top: 8px;
}
.cwd-dlg-foot {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 10px;
}
</style>
