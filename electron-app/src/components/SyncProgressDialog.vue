<template>
  <!-- 历史同步进度对话框（收尾卡 §2-I：展示层自 App.vue :210-270 逐字搬入；
       编排五态三函数留 App——L 裁决。X/遮罩关闭只回写 visible（与原 v-model 语义
       一致，不触发五域兜底重读）；页脚「关闭」上抛 close 由 App 走 closeSyncDialog） -->
  <el-dialog
    :model-value="visible"
    :title="`同步历史记录 - ${label}`"
    width="480px"
    :close-on-click-modal="false"
    @update:model-value="(v: boolean) => emit('update:visible', v)"
  >
    <div v-if="progress">
      <!-- 通话记录 -->
      <div style="margin-bottom: 12px;">
        <div style="display:flex;align-items:center;gap:8px;">
          <span>📞 通话记录:</span>
          <span>{{ progress.calls?.current || 0 }} / {{ progress.calls?.total || 0 }}</span>
          <el-tag v-if="(progress.calls?.total ?? 0) > 0 && (progress.calls?.current ?? 0) >= (progress.calls?.total ?? 0)" size="small" type="success">✓</el-tag>
          <el-tag v-else-if="progress.phase === 'calls'" size="small" type="warning">⏳</el-tag>
        </div>
      </div>

      <!-- 短信记录 -->
      <div style="margin-bottom: 12px;">
        <div style="display:flex;align-items:center;gap:8px;">
          <span>💬 短信记录:</span>
          <span>{{ progress.sms?.current || 0 }} / {{ progress.sms?.total || 0 }}</span>
          <el-tag v-if="(progress.sms?.total ?? 0) > 0 && (progress.sms?.current ?? 0) >= (progress.sms?.total ?? 0)" size="small" type="success">✓</el-tag>
          <el-tag v-else-if="progress.phase === 'sms'" size="small" type="warning">⏳</el-tag>
        </div>
        <div v-if="(progress.pdfCount || 0) > 0" style="margin-left: 28px; font-size: 12px; color: #909399;">
          └ 法院PDF: {{ progress.pdfCount }} 个已下载
        </div>
      </div>

      <!-- 彩信记录 -->
      <div style="margin-bottom: 16px;">
        <div style="display:flex;align-items:center;gap:8px;">
          <span>📷 彩信记录:</span>
          <span>{{ progress.mms?.current || 0 }} / {{ progress.mms?.total || 0 }}</span>
          <el-tag v-if="(progress.mms?.total ?? 0) > 0 && (progress.mms?.current ?? 0) >= (progress.mms?.total ?? 0)" size="small" type="success">✓</el-tag>
          <el-tag v-else-if="progress.phase === 'mms'" size="small" type="warning">⏳</el-tag>
        </div>
      </div>

      <!-- 总体进度条 -->
      <div v-if="progress.phase !== 'completed'">
        <el-progress :percentage="overallPercentage" :stroke-width="16" :text-inside="true" />
      </div>

      <!-- 完成汇总 -->
      <el-alert v-if="progress.phase === 'completed'"
        :title="`同步完成：通话${progress.completed?.calls?.inserted || 0}条，短信${progress.completed?.sms?.inserted || 0}条，彩信${progress.completed?.mms?.inserted || 0}条`"
        type="success" :closable="false" show-icon />
      <el-alert v-if="progress.phase === 'completed' && progress.completed?.cancelled"
        title="同步已被取消" type="warning" :closable="false" show-icon style="margin-top:8px;" />
      <el-alert v-if="progress.phase === 'error'"
        :title="`同步出错: ${progress.error || '未知错误'}`"
        type="error" :closable="false" show-icon />
    </div>
    <div v-else style="text-align:center;padding:40px;color:#909399;">
      正在准备同步...
    </div>

    <template #footer>
      <el-button v-if="progress?.phase !== 'completed' && progress?.phase !== 'error'"
        @click="emit('cancel')">取消同步</el-button>
      <el-button @click="emit('close')">关闭</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
// 收尾卡 §2-I：纯展示组件——进度记录源在 stores/devices（T11a 唯一写入口），
// 百分比算术为 devices store 纯导出（§2-J）；开关/取消/关窗后重读全部留 App 编排。
// 注：三处 el-tag 的 `?.total > 0 && ?.current >= ?.total` 写作 `(?.. ?? 0)` 等价形——
// 原模板在 App.vue 内不受 vue-tsc 覆盖；truth table 已核（undefined 比较恒 false ≡ ?? 0
// 在 total>0 为真时另一侧必有值），渲染行为零变化。
import type { SyncProgressEntry } from '../deviceIdentity/syncProgress';

defineProps<{
  visible: boolean;
  /** 目标设备展示名（App 经 devices store labelFor 解析后传入） */
  label: string;
  /** 当前同步目标的进度记录（无首帧时 undefined → 「正在准备同步...」态） */
  progress: SyncProgressEntry | undefined;
  /** 总体进度百分比（syncOverallPercentage 纯导出计算，App 单行转发） */
  overallPercentage: number;
}>();

const emit = defineEmits<{
  (e: 'update:visible', v: boolean): void;
  /** 页脚「取消同步」：App 编排 cancelSyncDevice(currentSyncTarget) */
  (e: 'cancel'): void;
  /** 页脚「关闭」：App 编排 closeSyncDialog（含五域兜底重读） */
  (e: 'close'): void;
}>();
</script>
