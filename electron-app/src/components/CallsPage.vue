<script setup lang="ts">
/**
 * 通话记录页（切片④b · 自 App.vue 通信段搬家）
 *
 * 单表（时间/方向/号码/时长/录音/设备）+ 分页（call:query，PAGE_SIZE=20）。
 * 组件零直调 IPC：取数走 stores/calls；设备显示名走 devices store labelFor（T11-C 口径）。
 * T15a：attach/detach 在本页 onMounted/onBeforeUnmount；App 的事件流 UI 副作用
 * （addEvent「通话状态」）经 eventHooks prop 注入回调承接。
 * N1（2026-10-28）：watch(store.rows 引用) 按当前页话单批量反查录音关联（callRecordings
 * store），行内「查看录音」经 navigate 冒泡到 App 直达复核工作区。
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useCallsStore, type CallsEventOptions } from '../stores/calls';
import { useCallRecordingsStore, type CallRecordingLinkRow } from '../stores/callRecordings';
import { useDevicesStore } from '../stores/devices';
import { formatLocaleDateTime } from '../rendererUtil/format';
import { callRowDirectionTag, callStatusView } from '../rendererUtil/callStatusDisplay';
import { recordingLinkDisplay } from './caseDisplay';
import type { WorkbenchNav } from './workbenchDisplay';
import NumberBindDialog from './NumberBindDialog.vue';

const props = defineProps<{ eventHooks?: CallsEventOptions }>();
const emit = defineEmits<{ (e: 'navigate', nav: WorkbenchNav): void }>();

const store = useCallsStore();
// N1：话单→录音关联走 callRecordings store（组件零直调 IPC；形状/信封解包单一出处）
const recStore = useCallRecordingsStore();
const devices = useDevicesStore();

/** 归案弹窗：非 null = 打开并绑定该号（原始值源，不是对象） */
const bindNumber = ref<string | null>(null);

/** call_id → 该通话的录音行（仅最小投影）；无键 = 该话单没有录音 */
const linksByCallId = ref<Record<number, CallRecordingLinkRow[]>>({});
/** 请求序号：翻页连点时丢弃旧页响应（与 calls store reqSeq 同口径） */
let linkSeq = 0;

async function loadLinks(): Promise<void> {
  const ids = store.rows.map((r) => r.id).filter((id) => Number.isInteger(id));
  if (!ids.length) {
    linksByCallId.value = {};
    return;
  }
  const seq = ++linkSeq;
  const links = await recStore.loadLinksByCallIds(ids);
  if (seq !== linkSeq) return;
  const map: Record<number, CallRecordingLinkRow[]> = {};
  for (const link of links) {
    if (link.call_id == null) continue;
    (map[link.call_id] ??= []).push(link);
  }
  linksByCallId.value = map;
}

/**
 * 翻页/刷新后同步重取：watch 源是 store.rows 的**数组引用**（load 成功时整体替换），
 * getter 不新建数组 ⇒ 不会自触发（CLAUDE.md watch 红线）。onMounted 的首次 load 同样命中。
 */
watch(
  () => store.rows,
  () => {
    void loadLinks();
  },
);

/**
 * 行内录音链接派生（`capturing` 剔除 / 计数文案 / 首条）唯一出处＝caseDisplay.recordingLinkDisplay。
 * 本页只转发：不得在此重写筛选或文案（P2-3 起由纯函数表驱动测试钉住）。
 */
function linkDisplayFor(callId: number) {
  return recordingLinkDisplay(linksByCallId.value[callId]);
}

/** 多条时打开最近一条（后端默认 call_start_ms DESC，取首条）；不在此处猜测业务优先级 */
function openRecording(callId: number): void {
  const firstId = linkDisplayFor(callId).firstId;
  if (firstId == null) return;
  emit('navigate', { tab: 'call-recordings', recordingId: firstId });
}

onMounted(() => {
  store.attach(props.eventHooks);
  void store.load();
});
onBeforeUnmount(() => {
  store.detach();
});
</script>

<template>
  <div>
    <div class="page-header">
      <h2>通话记录</h2>
      <el-button type="primary" size="small" @click="store.refresh()">刷新</el-button>
    </div>
    <el-table :data="store.rows" stripe size="small" style="width: 100%" v-if="store.rows.length > 0">
      <el-table-column prop="time" label="时间" width="180">
        <template #default="{ row }">{{ formatLocaleDateTime(row.time) }}</template>
      </el-table-column>
      <!-- P2 修复（三栏化卡评审）：方向列配色唯一出处 callRowDirectionTag——
           EC20 未接通行（rejected/missed/failed/busy/no_answer）绝不染绿装
           已接通（事故 id 28408）；ADB 行/已接通态照旧 direction 配色。 -->
      <el-table-column prop="direction" label="方向" width="80">
        <template #default="{ row }">
          <el-tag size="small" :type="callRowDirectionTag(row)">{{ row.direction }}</el-tag>
        </template>
      </el-table-column>
      <!-- EC20 三栏化卡：通话结果列（唯一出处 callStatusView）——EC20 行如实显示
           已拒接/未接/未接通/对方忙/无应答/已接通/通话中/呼叫中；ADB 行 call_status
           为空返回 null，只显方向列（生产事故钉：rejected 行不得再染绿装已接通）。 -->
      <el-table-column label="状态" width="90">
        <template #default="{ row }">
          <el-tag v-if="callStatusView(row)" size="small" :type="callStatusView(row)!.tagType">
            {{ callStatusView(row)!.label }}
          </el-tag>
          <span v-else class="no-rec">—</span>
        </template>
      </el-table-column>
      <el-table-column prop="number" label="号码" width="180">
        <template #default="{ row }">
          {{ row.number }}
          <el-button size="small" link type="primary" @click="bindNumber = row.number || null">归案</el-button>
        </template>
      </el-table-column>
      <el-table-column prop="duration" label="时长" width="100" />
      <el-table-column label="录音" width="110">
        <template #default="{ row }">
          <el-button
            v-if="linkDisplayFor(row.id).firstId != null"
            size="small"
            link
            type="primary"
            @click="openRecording(row.id)"
          >
            {{ linkDisplayFor(row.id).label }}
          </el-button>
          <span v-else class="no-rec">—</span>
        </template>
      </el-table-column>
      <el-table-column label="设备" width="160">
        <template #default="{ row }">{{ devices.labelFor(row.device_id ?? '') }}</template>
      </el-table-column>
    </el-table>
    <el-empty v-else description="暂无通话记录" />
    <div v-if="store.total > store.pageSize" style="margin-top:12px;display:flex;justify-content:center;">
      <el-pagination
        :current-page="store.page"
        :page-size="store.pageSize"
        :total="store.total"
        layout="prev, pager, next, total"
        @current-change="(p: number) => store.setPage(p)"
        size="small"
      />
    </div>
    <el-alert v-if="store.error" type="error" :closable="false" show-icon :title="store.error" style="margin-top:8px;" />

    <NumberBindDialog
      :model-value="bindNumber != null"
      :raw-number="bindNumber ?? ''"
      @update:model-value="(v: boolean) => { if (!v) bindNumber = null }"
    />
  </div>
</template>

<style scoped>
.page-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
}
.page-header h2 {
  margin: 0;
  font-size: 18px;
}
.no-rec {
  color: var(--el-text-color-placeholder);
}
</style>
