<script setup lang="ts">
import { computed } from 'vue';
import type { MaterialTaskView } from '@luma/shared';
import LumaIcon from './LumaIcon.vue';
import { studyPreview } from '@/utils/study-content';
const props = defineProps<{ task: MaterialTaskView; busy?: boolean; retrying?: boolean; canStop?: boolean }>();
defineEmits<{ open: []; retry: []; stop: [] }>();
const pending = computed(() => ['queued', 'running'].includes(props.task.status));
const loadingStage = computed(() => {
  if (props.task.status === 'queued') return '已收到请求，等待开始';
  const step = props.task.step ?? '';
  if (/绘制|渲染|排版|图片/.test(step)) return '正在绘制与排版';
  if (/检查|修正|校验/.test(step)) return '正在检查内容与图示';
  return props.task.type === 'lesson' ? '正在组织讲解与图示' : props.task.type === 'summary_card' ? '正在整理这次学会的内容' : '正在准备练习题';
});
const readable = computed(() => props.task.status === 'succeeded' && !!props.task.artifactId);
const kind = computed(() => props.task.type === 'lesson' ? '图文讲解' : props.task.type === 'summary_card' ? '知识手记' : '配套练习');
const state = computed(() => props.task.historical ? '历史版本' : ({ queued: '排队中', running: '生成中', succeeded: '已生成', failed: '暂未完成', cancelled: '已停止', superseded: '题目已更新' })[props.task.status]);
</script>

<template>
  <view class="material-card" :class="{ pending, failed: task.status === 'failed' }">
    <view v-if="pending" class="material-loading">
      <view class="loading-orbit" aria-hidden="true"><view class="loading-ring" /><text class="loading-mark">✳</text></view>
      <view class="loading-copy"><text class="loading-title">{{ kind }}正在准备中</text><text class="loading-label">{{ loadingStage }}</text></view>
      <button v-if="canStop" class="loading-stop" aria-label="停止本次生成" @tap="$emit('stop')"><LumaIcon name="close" :size="12" /></button>
    </view>
    <view v-if="pending" class="loading-preview" aria-hidden="true"><view class="preview-line long" /><view class="preview-line" /><view class="preview-line short" /></view>
    <text v-if="pending" class="loading-hint">你可以继续提问，完成后会在这里显示</text>
    <button v-else-if="readable" class="material-main" :aria-label="`查看${kind}：${studyPreview(task.title)}`" @tap="$emit('open')">
      <view class="material-meta"><text>{{ kind }}</text><text class="material-state">{{ state }}</text></view>
      <text class="material-title">{{ studyPreview(task.title) }}</text>
      <text v-if="task.summary && readable" class="material-summary">{{ studyPreview(task.summary) }}</text>
      <view v-if="readable" class="material-entry"><text>{{ task.type === 'lesson' ? '查看讲解' : task.type === 'summary_card' ? '查看手记' : '查看练习' }}</text><LumaIcon name="arrow-diagonal" :size="13" /></view>
    </button>
    <view v-else class="material-status"><text>{{ kind }}</text><text class="material-state">{{ state }}</text></view>
    <view v-if="task.status === 'failed'" class="material-detail"><text class="detail-label">{{ task.error?.message || '这次未能完成生成，原对话已保留' }}</text><button v-if="task.jobId && !task.historical && task.error?.retryable" class="material-retry" :class="{ muted: busy || retrying }" :disabled="busy || retrying" @tap="$emit('retry')">{{ retrying ? '正在重试…' : '重试' }}</button></view>
  </view>
</template>

<style scoped>
.material-card { margin:0 0 32rpx 68rpx; border:1rpx solid #dce4d3; border-radius:22rpx; background:#f1f4eb; overflow:hidden; }
.material-main,.material-retry,.loading-stop { margin:0; border:0; background:transparent; font-weight:400; line-height:1.6; }
.material-main::after,.material-retry::after,.loading-stop::after { border:0; }
.material-card .material-main { display:block; width:100%; padding:26rpx 28rpx 24rpx; text-align:left; color:#40543e; }
.material-status { display:flex; gap:16rpx; padding:24rpx 28rpx 18rpx; color:#7b8e6d; font-size:22rpx; }
.material-loading { display:flex; align-items:center; gap:20rpx; padding:26rpx 26rpx 12rpx; }
.loading-orbit { position:relative; display:flex; align-items:center; justify-content:center; width:64rpx; height:64rpx; flex-shrink:0; color:#789064; }
.loading-mark { font-size:30rpx; }
.loading-copy { flex:1; min-width:0; }
.loading-title { display:block; color:#526b47; font-size:27rpx; line-height:1.6; }
.loading-label { display:block; color:#819376; font-size:22rpx; line-height:1.7; }
.loading-ring { position:absolute; box-sizing:border-box; width:64rpx; height:64rpx; border:3rpx solid #dde5d4; border-top-color:#849b72; border-radius:50%; animation:material-spin 1.6s linear infinite; }
.loading-preview { padding:8rpx 28rpx 0; }
.preview-line { width:77%; height:12rpx; margin:13rpx 0; border-radius:8rpx; background:linear-gradient(90deg,#e1e8d9 25%,#f4f7ef 50%,#e1e8d9 75%); background-size:200% 100%; animation:material-shimmer 2s ease-in-out infinite; }
.preview-line.long { width:94%; }
.preview-line.short { width:54%; }
.loading-hint { display:block; padding:8rpx 28rpx 26rpx; color:#8a9780; font-size:21rpx; line-height:1.6; }
@keyframes material-shimmer { from { background-position:200% 0; } to { background-position:-200% 0; } }
.material-card .loading-stop { display:flex; align-items:center; justify-content:center; flex-shrink:0; width:60rpx; height:60rpx; padding:0; }
@keyframes material-spin { to { transform:rotate(360deg); } }
.material-meta { display:flex; align-items:center; gap:16rpx; color:#7b8e6d; font-size:20rpx; }
.material-state { color:#96a189; }
.material-title { display:block; margin-top:14rpx; color:#405b3e; font-size:29rpx; line-height:1.65; overflow-wrap:anywhere; }
.material-summary { display:block; margin-top:10rpx; color:#8a9780; font-size:22rpx; line-height:1.7; }
.material-entry { display:flex; align-items:center; justify-content:space-between; margin-top:24rpx; color:#607c52; font-size:23rpx; }
.material-detail { display:flex; align-items:center; gap:14rpx; margin:0 28rpx; padding:18rpx 0 22rpx; border-top:1rpx solid #e0e6d8; color:#8e9b82; font-size:22rpx; line-height:1.7; }
.detail-label { flex:1; min-width:0; }
.material-card .material-retry { flex-shrink:0; padding:8rpx 0 8rpx 20rpx; font-size:23rpx; color:#617b55; }
.muted { opacity:.45; }
.failed { background:#f6f3ec; border-color:#e7e1d5; }
</style>
