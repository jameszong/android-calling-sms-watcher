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
        <div class="cwd-foot">
          <el-button type="primary" :disabled="!allChecked || !!deviceBusyGuard" @click="enterStage(1)">
            {{ allChecked && !deviceBusyGuard ? '确认清单，开始探针' : '请勾选全部项后继续' }}
          </el-button>
        </div>
      </template>

      <!-- ==================== 阶段 1：静态探针（P3 接线，占位节拍 2s） ==================== -->
      <template v-else-if="stage === 1">
        <el-alert
          type="warning"
          show-icon
          :closable="false"
          class="cwd-alert"
          title="静态探针将在 P3 接入"
          description="本阶段将静默检测：scrcpy 版本、设备型号与 Android 版本门槛、HAL 通路存在性、残留采集进程清场。当前为向导框架，展示占位节拍后自动进入下一阶段。"
        />
        <el-table :data="STATIC_ROWS" size="small" class="cwd-table">
          <el-table-column prop="name" label="检测项" min-width="180" />
          <el-table-column label="结果" min-width="220">
            <template #default="{ row }">
              <span v-if="row.known">{{ row.known }}</span>
              <span v-else class="cwd-tbd">—（P3 接入）</span>
            </template>
          </el-table-column>
        </el-table>
        <el-progress :percentage="placeholderPct" :stroke-width="6" class="cwd-progress" />
        <div class="cwd-foot">
          <span class="cwd-tip">{{ countdownText }}（占位节拍；真实探测约 2 秒且无需人工动作）</span>
        </div>
      </template>

      <!-- ==================== 阶段 2：干跑探针（P3 接线，占位节拍） ==================== -->
      <template v-else-if="stage === 2">
        <el-alert
          type="warning"
          show-icon
          :closable="false"
          class="cwd-alert"
          title="干跑探针将在 P3 接入（无需通话，约 30 秒）"
          description="本阶段将逐源试采：mic 8 秒（请对手机连续说话，采我方声纹作声道归属基准）、voice-call 5 秒、voice-call-downlink 5 秒（无通话时预期零字节，只验证通路能打开）。P2 为占位框架：不产生任何实测证据。"
        />
        <el-table :data="dryrunRows" size="small" class="cwd-table">
          <el-table-column label="采集源" min-width="200">
            <template #default="{ row }">{{ row.label }}</template>
          </el-table-column>
          <el-table-column prop="plan" label="计划" min-width="220" />
          <el-table-column label="open 状态" width="140">
            <template #default>
              <span class="cwd-tbd">—（待 P3）</span>
            </template>
          </el-table-column>
        </el-table>
        <el-progress :percentage="placeholderPct" :stroke-width="6" class="cwd-progress" />
        <div class="cwd-foot">
          <span class="cwd-tip">{{ countdownText }}（占位节拍已压缩；P3 接入后本阶段按计划时长实跑）</span>
          <el-button size="small" @click="enterStage(3)">跳过占位阶段</el-button>
        </div>
      </template>

      <!-- ==================== 阶段 3：真通话探针（P3 接线，用户操作） ==================== -->
      <template v-else-if="stage === 3">
        <el-alert
          type="warning"
          show-icon
          :closable="false"
          class="cwd-alert"
          title="真通话探针将在 P3 接入（全程 2–3 分钟）"
          description="P3 流程：拨通 10086 / 12368 等 IVR 号码并保持通话，服务侧等待接通后按采集源串行试录——每源 20 秒、间隔 ≥3 秒（并发政策红线），全程不时说几句话；意外挂断时已完成源保留、未完成标 not-probed。"
        />
        <el-table :data="callRows" size="small" class="cwd-table">
          <el-table-column label="采集源" min-width="220">
            <template #default="{ row }">{{ row.label }}</template>
          </el-table-column>
          <el-table-column prop="hint" label="通话中的动作" min-width="240" />
          <el-table-column label="结果" width="140">
            <template #default>
              <span class="cwd-tbd">—（待 P3）</span>
            </template>
          </el-table-column>
        </el-table>
        <div class="cwd-foot">
          <el-button @click="enterStage(1)">返回上一步</el-button>
          <el-button type="primary" @click="enterStage(4)">占位阶段已览，进入打分</el-button>
        </div>
      </template>

      <!-- ==================== 阶段 4：打分推荐（占位：无实测数据不产假评分） ==================== -->
      <template v-else-if="stage === 4">
        <el-alert
          type="warning"
          show-icon
          :closable="false"
          class="cwd-alert"
          title="打分推荐将在 P3 接入"
          description="P3 将按实测打分矩阵（separable/duplicated/peer-only/silent/open-failed…）对各源评分并给推荐与原因。本次未运行任何探针，下表不出假评分。"
        />
        <el-table :data="scoreRows" size="small" class="cwd-table">
          <el-table-column label="采集源" min-width="200">
            <template #default="{ row }">{{ row.label }}</template>
          </el-table-column>
          <el-table-column label="verdict" width="110"><template #default><span class="cwd-tbd">—</span></template></el-table-column>
          <el-table-column label="coverage" width="110"><template #default><span class="cwd-tbd">—</span></template></el-table-column>
          <el-table-column label="有声秒" width="90"><template #default><span class="cwd-tbd">—</span></template></el-table-column>
          <el-table-column label="得分" width="80"><template #default><span class="cwd-tbd">—</span></template></el-table-column>
        </el-table>
        <div class="cwd-reco">
          <span class="cwd-reco-title">当前预填（非实测推荐）</span>
          <div class="cwd-reco-body">
            采集源：<b>{{ audioSourceLabel(selection.source) }}</b>
            <el-divider direction="vertical" />
            MIC 兜底：<b>{{ effectiveMic ? '开' : '关' }}</b>
            <span class="cwd-tip">来源：{{ basisLabel }}</span>
          </div>
          <div class="cwd-note">{{ placeholderNote }}</div>
        </div>
        <div class="cwd-foot">
          <el-button @click="enterStage(3)">返回上一步</el-button>
          <el-button type="primary" @click="enterStage(5)">去确认保存</el-button>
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
          :description="placeholderNote"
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
  type AudioSource,
  type DeviceRecordingProfile,
} from '../callAudio/deviceProfile';
import {
  CALIBRATION_CHECKLIST,
  CALIBRATION_STAGES,
  CALL_SOURCES,
  DRYRUN_SOURCES,
  CALIBRATION_BUSY_GUARD,
  audioSourceLabel,
  buildManualProfile,
  globalConfigFromSettings,
  micDisabledReason,
  prefillBasisLabel,
  wizardPlaceholderNote,
  type CalibrationTarget,
} from '../callAudio/deviceProfileDisplay';

/**
 * 设备录音校准向导（D10-2 / P2）。
 *
 * **P2 边界（诚实态）**：阶段 1–4 的真实探针由 P3（静态探针 + 干跑 + 真通话 + arm 暂停）
 * 接入，本组件先把六阶段框架、逐源表、预填与落库链做完整：
 *  - 探针阶段展示「待 P3」占位 + 压缩节拍，不出任何假实测值；
 *  - 阶段 5 保存走 `buildManualProfile`（confidence='manual'，**不写** calibratedAt/probe）——
 *    没跑探针就记「已校准」是假档案；P3 有证据后这里才升级到 'calibrated' 形状。
 * 预填优先级：本设备现有档案 > 内置先验命中（matchBuiltinProfile）> 全局配置生效值
 * （与采集决策同一纯函数 resolveCaptureConfig，判定零分叉）。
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
/** 前置清单勾选（每次打开重置——勾过的项不得冒充本次确认过） */
const checks = reactive<Record<string, boolean>>({});
const allChecked = computed(() => CHECKLIST.every((c) => checks[c.key] === true));

/** 选定的配置草稿（阶段 4 展示、阶段 5 可改后保存） */
const selection = reactive<{ source: string; micFallback: boolean }>({ source: 'voice-call', micFallback: false });

/** 预填来源人话（阶段 4/5 展示「推荐来自哪」；文案单源 deviceProfileDisplay） */
const basisLabel = ref('');
const placeholderNote = computed(() => wizardPlaceholderNote(basisLabel.value));

/** 主路=mic 时 MIC 兜底被决策层强制关（resolveCaptureConfig 折叠守卫的 UI 镜像；后端同款） */
const micGuarded = computed(() => selection.source === 'mic');
const effectiveMic = computed(() => !micGuarded.value && selection.micFallback);

/** 目标设备正在采集时不发起校准（P3 才有 arm 暂停；本期先挡住明显互踩） */
const deviceBusyGuard = computed<string | null>(() => {
  const d = props.device;
  if (!d || !d.serial) return null;
  return store.activeList.some((a) => a.serial === d.serial) ? CALIBRATION_BUSY_GUARD : null;
});

/* ---------- 占位节拍（阶段 1/2；P3 换成真实探针进度事件） ----------
 * 定时器句柄单点管理：阶段推进/关闭/卸载三处都走 clearTick，
 * 防止「跳过占位后定时器仍写旧阶段」竞态（D7-2 T2-2 同款教训的轻量版）。 */
let tickTimer: ReturnType<typeof setInterval> | null = null;
let totalMs = 0;
let elapsedMs = 0;
const placeholderPct = ref(0);
const countdownSec = ref(0);
const countdownText = computed(() => `占位节拍 ${countdownSec.value}s / ${(totalMs / 1000).toFixed(0)}s`);

function clearTick(): void {
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

function runPlaceholder(ms: number, onDone: () => void): void {
  clearTick();
  totalMs = ms;
  elapsedMs = 0;
  placeholderPct.value = 0;
  countdownSec.value = Math.ceil(ms / 1000);
  tickTimer = setInterval(() => {
    elapsedMs += 100;
    placeholderPct.value = Math.min(Math.round((elapsedMs / totalMs) * 100), 100);
    countdownSec.value = Math.max(Math.ceil((totalMs - elapsedMs) / 1000), 0);
    if (elapsedMs >= totalMs) {
      clearTick();
      onDone();
    }
  }, 100);
}

/* ---------- 阶段导航 ---------- */

function enterStage(n: number): void {
  clearTick();
  stage.value = n;
  // 静态探针：2s 占位（规格即 ~2s，节拍可不压缩）
  if (n === 1) runPlaceholder(2000, () => enterStage(2));
  // 干跑探针：真实 30s 在 P3；占位压到 3s，别让人对着假进度条干等
  if (n === 2) runPlaceholder(3000, () => enterStage(3));
  // 打分推荐：1.5s 展示后自动进确认（阶段表 mode=auto）
  if (n === 4) runPlaceholder(1500, () => enterStage(5));
}

/* ---------- 打开时重置 + 预填 ---------- */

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
 * 源用原始值（派单/CLAUDE.md 硬规：watch 源不得返回新建对象——本弹窗历史上栽过自触发死循环）。
 * 开弹窗即重置全部内部态。
 */
watch(
  () => props.modelValue,
  (open) => {
    if (open) {
      clearTick();
      stage.value = 0;
      for (const c of CHECKLIST) checks[c.key] = false;
      prefill();
    } else {
      clearTick();
    }
  },
);

/* ---------- 落库 ---------- */

async function save(): Promise<void> {
  const d = props.device;
  if (!d) return;
  busy.value = true;
  try {
    const draft = buildManualProfile({
      canonicalId: d.canonicalId,
      deviceModel: d.model,
      audioSource: selection.source as AudioSource,
      micFallback: selection.micFallback,
    });
    const res = await store.setDeviceProfile(draft);
    if (res.ok) {
      // 回显=归一后落库形（可能与入参不同形），后续以它为准
      ElMessage.success(`已为「${d.label}」保存录音配置`);
      emit('saved', res.profile ?? draft);
      close();
    } else {
      // 失败不关窗、不乐观回显：错误信封原样上浮，展示由写后回读决定
      ElMessage.error(res.error || '档案未能落库');
    }
  } finally {
    busy.value = false;
  }
}

function close(): void {
  clearTick();
  emit('update:modelValue', false);
}

function onVisibleChange(v: boolean): void {
  if (!v && busy.value) return; // 落库在途不允许遮罩关闭（:close-on-click-modal 已挡，双保险）
  emit('update:modelValue', v);
}

/* ---------- 占位表数据（只依赖 props/display 常量，打开期间设备切换不会串表） ---------- */

const STATIC_ROWS = [
  { name: 'scrcpy 版本（需 ≥3.3 音频采集）', known: null as string | null },
  { name: 'Android 版本门槛（API ≥31 才有通话音频 API）', known: null as string | null },
  { name: 'HAL 通话下行通路存在性（dumpsys 可读性）', known: null as string | null },
  { name: '残留外部采集进程清场结果', known: null as string | null },
];

const dryrunRows = computed(() =>
  DRYRUN_SOURCES.map((s) => ({
    label: audioSourceLabel(s),
    plan: s === 'mic' ? '8s，请对手机连续说话（采我方声纹基准）' : '5s，无通话时预期零字节（只验证 open）',
  })),
);

const callRows = computed(() =>
  CALL_SOURCES.map((s) => ({
    label: audioSourceLabel(s),
    hint:
      s === 'voice-call-uplink'
        ? '本段请持续说话（采我方上行）'
        : s === 'voice-performance'
          ? '保持 IVR 语音播放（该源可跳过）'
          : '保持通话，不时说几句话',
  })),
);

const scoreRows = computed(() =>
  [...CALL_SOURCES.map((s) => ({ source: s })), { source: 'mic' as AudioSource }].map((r) => ({
    label: audioSourceLabel(r.source),
  })),
);

onBeforeUnmount(clearTick);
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
.cwd-dlg-foot {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 10px;
}
</style>
