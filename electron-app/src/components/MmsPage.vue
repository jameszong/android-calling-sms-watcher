<script setup lang="ts">
/**
 * 彩信记录页（切片④b · 自 App.vue 通信段搬家）
 *
 * 单表 + 「查看附件」dialog（mms:attachments 新契约，'error' in res 判别在 store 内）。
 * 附件图片渲染唯一走 rendererUtil/mediaUrl（appmedia://attachment/<id>；file:// 在 dev 模式
 * 被 Chromium 跨源静默拦截——图空白无报错，2026-09-22 协议化，见 src/mediaProtocol.ts）。
 * 组件零直调 IPC：取数走 stores/mms；设备显示名走 devices store。
 * T15a：attach/detach 在本页；App「彩信到达」事件流 UI 经 eventHooks 承接。本页无 watch。
 * MmsAttachmentRow 为全局形状别名（types.d.ts declare global，第五红线：零 ../db/* import）。
 */
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { useMmsStore, type MmsEventOptions } from '../stores/mms';
import { useDevicesStore } from '../stores/devices';
import { formatLocaleDateTime, formatFileSizeKb } from '../rendererUtil/format';
import { attachmentMediaUrl } from '../rendererUtil/mediaUrl';
import { smsDirectionTag } from './commDisplay';
import NumberBindDialog from './NumberBindDialog.vue';

const props = defineProps<{ eventHooks?: MmsEventOptions }>();

const store = useMmsStore();
const devices = useDevicesStore();

// 附件 dialog（原 App showAttachmentDialog/currentMmsAttachments 搬家）
const attachmentVisible = ref(false);
const attachments = ref<MmsAttachmentRow[]>([]);

async function showAttachments(mmsId: number): Promise<void> {
  const res = await store.loadAttachments(mmsId);
  if (!res.ok) {
    ElMessage.error(res.error);
    return;
  }
  attachments.value = res.rows;
  attachmentVisible.value = true;
}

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
      <h2>彩信记录</h2>
      <el-button type="primary" size="small" @click="store.refresh()">刷新</el-button>
    </div>
    <el-table :data="store.rows" stripe size="small" style="width: 100%" v-if="store.rows.length > 0">
      <el-table-column prop="time" label="时间" width="180">
        <template #default="{ row }">{{ formatLocaleDateTime(row.time) }}</template>
      </el-table-column>
      <el-table-column prop="direction" label="方向" width="70">
        <template #default="{ row }">
          <el-tag size="small" :type="smsDirectionTag(row.direction)">{{ row.direction }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column prop="number" label="号码" width="170">
        <template #default="{ row }">
          {{ row.number }}
          <el-button size="small" link type="primary" @click="bindNumber = row.number || null">归案</el-button>
        </template>
      </el-table-column>
      <el-table-column prop="subject" label="主题" width="120" show-overflow-tooltip />
      <el-table-column prop="content" label="内容" min-width="150" show-overflow-tooltip />
      <el-table-column prop="attachment_count" label="附件" width="80" align="center">
        <template #default="{ row }">
          <span v-if="(row.attachment_count ?? 0) > 0">
            <el-tag size="small" type="info">{{ row.attachment_count }}</el-tag>
            <el-button size="small" link type="primary" @click="showAttachments(row.id)">查看</el-button>
          </span>
          <span v-else>-</span>
        </template>
      </el-table-column>
      <el-table-column label="设备" width="150">
        <template #default="{ row }">{{ devices.labelFor(row.device_id ?? '') }}</template>
      </el-table-column>
    </el-table>
    <el-empty v-else description="暂无彩信记录" />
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

    <!-- 彩信附件查看对话框（自 App 搬家；KB 口径与 file:// 拼接均走 rendererUtil 唯一出口） -->
    <el-dialog v-model="attachmentVisible" title="彩信附件" width="600px">
      <div v-if="attachments.length === 0" style="text-align:center;padding:20px;color:#999;">
        暂无附件信息
      </div>
      <div v-else style="display:flex;flex-wrap:wrap;gap:12px;">
        <div v-for="att in attachments" :key="att.id" class="attachment-card">
          <div v-if="att.content_type && att.content_type.startsWith('image/') && att.filepath">
            <img :src="attachmentMediaUrl(att.id)" style="max-width:200px;max-height:200px;border-radius:4px;" />
          </div>
          <div v-else class="attachment-icon">
            📄
          </div>
          <div class="attachment-info">
            <div class="attachment-name">{{ att.filename || '未知文件' }}</div>
            <div class="attachment-meta">{{ att.content_type }}</div>
            <div class="attachment-meta" v-if="(att.file_size ?? 0) > 0">{{ formatFileSizeKb(att.file_size) }}</div>
            <div class="attachment-meta" v-if="!att.filepath" style="color:#999;">(未下载)</div>
          </div>
        </div>
      </div>
      <template #footer>
        <el-button @click="attachmentVisible = false">关闭</el-button>
      </template>
    </el-dialog>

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
/* 以下自 App.vue .attachment-* 段逐字搬家 */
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
</style>
