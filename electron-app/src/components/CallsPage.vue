<script setup lang="ts">
/**
 * 通话记录页（切片④b · 自 App.vue 通信段搬家）
 *
 * 单表（时间/方向/号码/时长/设备）+ 分页（call:query，PAGE_SIZE=20）。
 * 组件零直调 IPC：取数走 stores/calls；设备显示名走 devices store labelFor（T11-C 口径）。
 * T15a：attach/detach 在本页 onMounted/onBeforeUnmount；App 的事件流 UI 副作用
 * （addEvent「通话状态」）经 eventHooks prop 注入回调承接。本页无 watch。
 */
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { useCallsStore, type CallsEventOptions } from '../stores/calls';
import { useDevicesStore } from '../stores/devices';
import { formatLocaleDateTime } from '../rendererUtil/format';
import { callDirectionTag } from './commDisplay';
import NumberBindDialog from './NumberBindDialog.vue';

const props = defineProps<{ eventHooks?: CallsEventOptions }>();

const store = useCallsStore();
const devices = useDevicesStore();

/** 归案弹窗：非 null = 打开并绑定该号（原始值源，不是对象） */
const bindNumber = ref<string | null>(null);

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
      <el-table-column prop="direction" label="方向" width="80">
        <template #default="{ row }">
          <el-tag size="small" :type="callDirectionTag(row.direction)">{{ row.direction }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column prop="number" label="号码" width="180">
        <template #default="{ row }">
          {{ row.number }}
          <el-button size="small" link type="primary" @click="bindNumber = row.number || null">归案</el-button>
        </template>
      </el-table-column>
      <el-table-column prop="duration" label="时长" width="100" />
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
</style>
